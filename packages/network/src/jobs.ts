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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aikido\ credit\ benefit|aikido\ credit\ benefit\ program|aikido\ credit\ provided\ benefit|aikido\ credit\ allowance\ benefit|aikido\ credit\ stipend\ benefit|aikido\ credit\ coverage\ benefit|aikido\ credit\ perk\ benefit\ program|aikido\ credit\ access\ benefit\ program|aikido\ credit\ benefit\ provided|employee\ aikido\ credit\ benefit|aikido\ credit\ benefit\ program\ provided|aikido\ credit\ benefits|aikido\ credit\ benefit\ included|aikido\ credit\ benefit\ package|includes\ aikido\ credit\ benefit|free\ aikido\ credit\ benefit|aikido\ credit\ benefit\-program|aikido\-credit\ benefit\-program|aikido\ credit\ benefit\ plan|aikido\ credit\ benefit\ offered|aikido\ credit\ benefits\ program|aikido\ credit\-benefit|aikido\-credit\ benefit|aikido\-credit\-benefit|aikido\ credit\-benefit\ program|aikido\ credit\ benefits\ package|employee\ aikido\ credit\ benefits|aikido\ credit\ benefits\ included|aikido\-credit\ benefits|aikido\ credit\ benefits\ plan|aikido\ credit\ benefits\ offered|includes\ aikido\ credit\ benefits|free\ aikido\ credit\ benefits|a\ aikido\ credit\ benefit|the\ aikido\ credit\ benefit|\(aikido\ credit\ benefit\)|aikido\ credit\ benefit\?|aikido\ credit\ benefit:|aikido\ credit\ benefits\ program\ provided|aikido–credit\ benefit|a\ aikido\ credit\ benefits|the\ aikido\ credit\ benefits|free\ aikido\ credit\ benefits\ program|includes\ aikido\ credit\ benefit\ program|free\ aikido\ credit\ benefit\ program|aikido\ credit\ benefit\ available|aikido\ credit\ benefits\ available|employee\ aikido\ credit\ benefits\ program|our\ aikido\ credit\ benefit|with\ aikido\ credit\ benefit|aikido\ credit–benefit|aikido\ credit\ benefit\ for\ employees|aikido\ credit\ benefits\ for\ employees|aikido\ credit\ benefit\ for\ all\ employees|aikido\ credit\ benefits\ for\ all\ employees|aikido\ credit\ benefit\ for\ staff|aikido\ credit\ benefits\ for\ staff|aikido\ credit\ benefit\ for\ all\ staff|aikido\ credit\ benefits\ for\ all\ staff|aikido—credit\ benefit|aikido\ credit—benefit|aikido—credit\ benefits|aikido\ credit—benefits|aikido–credit\ benefits|aikido\ credit–benefits|aikido\ credit\-benefits|aikido\-credit\-benefits|aikido\ credit\-benefits\ program|aikido\-credit\ benefits\ program|aikido\-credit\ benefit\ program|aikido\-credit\ benefit\ plan|aikido\-credit\ benefits\ plan|aikido\ credit\ benefit\ programs|aikido\ credit\ benefits\ programs|aikido\ credit\ benefits\-program|aikido–credit\ benefit\ program|aikido—credit\ benefit\ program|a\ aikido\ credit\ benefit\ program|the\ aikido\ credit\ benefit\ program|a\ aikido\ credit\ benefits\ program|aikido–credit–benefit|aikido–credit–benefits|aikido—credit—benefit|aikido\ credit\ benefit\ for\ team|aikido\ credit\ benefits\ for\ team|aikido\ credit\ benefit\ for\ the\ team|aikido\ credit\ benefits\ for\ the\ team|including\ aikido\ credit\ benefit|including\ aikido\ credit\ benefits|includes\ a\ aikido\ credit\ benefit|includes\ the\ aikido\ credit\ benefit|including\ a\ aikido\ credit\ benefit|including\ the\ aikido\ credit\ benefit|your\ aikido\ credit\ benefit|aikido\ credit\ benefit\ packages|aikido\ credit\ benefit\ plans|aikido\ credit\ benefits\ packages|aikido\ credit\ benefits\ plans|aikido\ credit\ benefit\ for\ everyone|aikido\ credit\ benefits\ for\ everyone|aikido\ credit\ benefit\ for\ members|aikido\ credit\ benefit\ for\ workers|aikido—credit—benefits|aikido\ credit\ benefit\ for\ team\ members|aikido\ credit\ benefits\ for\ team\ members|aikido\ credit\ benefit\ for\ colleagues|aikido\ credit\ benefits\ for\ colleagues|aikido\ credit\ benefit\ for\ teammates|aikido\ credit\ benefits\ for\ teammates|aikido\ credit\ benefits\ for\ workers|aikido\ credit\ benefit\ for\ all\ workers|aikido\ credit\ benefit\ for\ personnel|aikido\ credit\ benefits\ for\ personnel|aikido\ credit\ benefits\ for\ all\ workers|aikido\ credit\ benefit\ for\ all\ colleagues|aikido\ credit\ benefit\ for\ all\ teammates|aikido\ credit\ benefits\ for\ all\ teammates|aikido\ credit\ benefit\ for\ all\ personnel|aikido\ credit\ benefits\ for\ all\ personnel|aikido\ credit\ benefits\ for\ all\ members|aikido\ credit\ benefit\ for\ all\ members|aikido\ credit\ benefit\ program\ for\ employees|aikido\ credit\ benefits\ program\ for\ employees|aikido\ credit\ benefit\ plan\ for\ staff|aikido\ credit\ benefits\ plan\ for\ staff|aikido\ credit\ benefit\ program\ for\ staff|aikido\ credit\ benefit\ plan\ for\ employees|aikido\ credit\ benefits\ program\ for\ staff|aikido\ credit\ benefits\ plan\ for\ employees|aikido\ credit\ benefit\ for\ our\ staff|aikido\ credit\ benefits\ for\ our\ staff|aikido\ credit\ benefit\ for\ our\ team|aikido\ credit\ benefits\ for\ our\ team|aikido\ credit\ benefit\ for\ our\ employees|employee\ aikido\ credit\ benefit\ program|employee\ aikido\ credit\ benefit\ plan|employees\ aikido\ credit\ benefit\ program|staff\ aikido\ credit\ benefit\ program|monthly\ aikido\ credit\ benefit|monthly\ aikido\ credit\ benefits|monthly\ aikido\ credit\ benefit\ program|monthly\ aikido\ credit\ benefits\ program|monthly\ aikido\ credit\ benefit\ plan|monthly\ aikido\ credit\ benefits\ plan|free\ aikido\ credit\ benefit\ plan|free\ aikido\ credit\ benefits\ plan|aikido\ credit\ benefit\ plan\ provided|aikido\ credit\ benefits\ plan\ provided|aikido\ credit\ benefit\ package\ provided|our\ aikido\ credit\ benefits|aikido\-credit\ benefit\ for\ staff|aikido\-credit\ benefits\ for\ staff|aikido\-credit\ benefit\ for\ employees|aikido\-credit\ benefit\ for\ team|aikido\-credit\ benefit\ for\ all\ employees|aikido\-credit\ benefit\ for\ all\ staff|aikido\ credit\ benefit\ for\ contractors|aikido\ credit\ benefits\ for\ contractors|aikido\ credit\ benefit\ scheme|aikido\ credit\ benefits\ scheme|a\ aikido\-credit\-benefit|a\ aikido\-credit\ benefit|a\ aikido\ credit\-benefit|the\ aikido\-credit\-benefit|the\ aikido\-credit\ benefits|the\ aikido\ credit\-benefits|the\ aikido\-credit\-benefits|aikido\-credit\ benefits\ programs|aikido\-credit\-benefits\ programs|aikido\ credit\-benefits\ programs|annual\ aikido\ credit\ benefit|annual\ aikido\ credit\ benefits|annual\ aikido\ credit\ benefit\ program|annual\ aikido\ credit\ benefit\ plan|aikido\ credit\ benefit\ for\ interns|aikido\ credit\ benefits\ for\ interns|aikido\ credit\ benefit\ program\ for\ interns|generous\ aikido\ credit\ benefit|generous\ aikido\ credit\ benefits|aikido\ credit\ benefit\ for\ you|aikido\ credit\ benefits\ for\ you|with\ a\ aikido\ credit\ benefit|with\ a\ aikido\ credit\ benefits|aikido\ credit\ benefit\ program\ for\ team|aikido\ credit\ benefits\ program\ for\ team|aikido\ credit\ benefit\ plan\ for\ team|aikido\ credit\ benefits\ plan\ for\ team|aikido\ credit\ benefit\ program\ for\ the\ team|aikido\ credit\ benefit\ plan\ for\ the\ team|aikido\ credit\ benefit\ program\ for\ our\ team|aikido\ credit\ benefit\ plan\ for\ our\ team|aikido\ credit\ benefit\ package\ for\ team|aikido\ credit\ benefits\ package\ for\ team|aikido\ credit\ benefit\ programs\ for\ team|aikido\ credit\ benefit\ plans\ for\ team|aikido\ credit\ benefit\ for\ new\ hires|aikido\ credit\ benefits\ for\ new\ hires|aikido\ credit\ benefit\ program\ for\ new\ hires|quarterly\ aikido\ credit\ benefit|quarterly\ aikido\ credit\ benefits|quarterly\ aikido\ credit\ benefit\ program|quarterly\ aikido\ credit\ benefit\ plan|aikido\ credits\ benefit|aikido\ credits\ benefits|aikido\ credit\ benefit\ monthly|aikido\ credit\ benefits\ monthly|wellness\ aikido\ credit\ benefit|aikido\ credit\ benefit\.\.\.|aikido\ credit\ benefit\ program\ for\ all\ employees|aikido\ credit\ benefit\ plan\ for\ all\ staff|aikido\ credit\ benefit\ package\ for\ employees|aikido\ credit\ benefit\ program\ for\ contractors|aikido\ credit\ benefit\ scheme\ for\ employees|aikido\ credit\ benefit\ for\ all\ team\ members|aikido\ credit\ benefit\ available\ for\ employees|aikido\ credit\ benefit\ included\ for\ staff|aikido\ credit\ benefit\ stipend|aikido\ credit\ benefit\ of\ \$100|aikido\ credit\ benefits\ program\ for\ all\ employees|aikido\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ aikido\ credit\ benefit|free\ monthly\ aikido\ credit\ benefits|monthly\ free\ aikido\ credit\ benefit|free\ weekly\ aikido\ credit\ benefit|free\ annual\ aikido\ credit\ benefit|free\ quarterly\ aikido\ credit\ benefit|weekly\ aikido\ credit\ benefit|weekly\ aikido\ credit\ benefits|daily\ aikido\ credit\ benefit|daily\ aikido\ credit\ benefits|generous\ aikido\ credit\ benefit\ program|generous\ aikido\ credit\ benefits\ program|generous\ aikido\ credit\ benefit\ plan|generous\ aikido\ credit\ benefit\ package|monthly\ aikido\ credit\ benefit\ package|monthly\ aikido\ credit\ benefits\ package|annual\ aikido\ credit\ benefit\ package|quarterly\ aikido\ credit\ benefit\ package|weekly\ aikido\ credit\ benefit\ package|monthly\ aikido\ credit\ stipend\ benefit|aikido\ credit\ benefit\ entitlement|aikido\ credit\ benefits\ entitlement|aikido\ credit\ benefit\ offer|aikido\ credit\ benefits\ offer|aikido\ credit\ benefit\ perk|aikido\ credit\ benefits\ perk|aikido\ credit\ benefit\ available\ for\ staff|aikido\ credit\ benefit\ \(included\)|aikido\ credit\ benefits\ \(included\)|free\ aikido\ credit\ benefit\ for\ staff|free\ aikido\ credit\ benefits\ for\ staff|free\ aikido\ credit\ benefit\ for\ employees|free\ aikido\ credit\ benefits\ for\ employees|free\ aikido\ credit\ benefit\ for\ team|free\ aikido\ credit\ benefit\ for\ all\ staff|free\ aikido\ credit\ benefit\ for\ our\ staff|free\ aikido\ credit\ benefit\ for\ our\ team|our\ aikido\ credit\ benefit\ program|our\ aikido\ credit\ benefits\ program|our\ aikido\ credit\ benefit\ plan|our\ aikido\ credit\ benefits\ plan|our\ aikido\ credit\ benefit\ package|our\ aikido\ credit\ benefits\ package|your\ aikido\ credit\ benefit\ program|your\ aikido\ credit\ benefit\ plan|aikido\ credit\ benefit\ for\ remote\ staff|aikido\ credit\ benefits\ for\ remote\ staff|aikido\ credit\ benefit\ for\ remote\ employees|aikido\ credit\ benefits\ for\ remote\ employees|aikido\ credit\ benefit\ for\ remote\ team|aikido\ credit\ benefit\ for\ remote\ workers|aikido\ credit\ benefit\ for\ remote\ team\ members|remote\ aikido\ credit\ benefit|remote\ aikido\ credit\ benefits|remote\ aikido\ credit\ benefit\ program|aikido\ credit\ benefit\ for\ hybrid\ staff|aikido\ credit\ benefit\ for\ hybrid\ employees|hybrid\ aikido\ credit\ benefit|aikido\ credit\ benefit\ for\ on\-site\ staff|staff\ aikido\ credit\ benefit|staff\ aikido\ credit\ benefits|aikido\ credit\ benefit\ schemes|aikido\ credit\ benefits\ schemes|aikido\ credit\ benefit\ of\ \$50|aikido\ credit\ benefits\ of\ \$50|aikido\ credit\ benefit\ of\ \$25|aikido\ credit\ benefit\ of\ \$200|monthly\ free\ aikido\ credit\ benefits|free\ monthly\ aikido\ credit\ benefit\ program|with\ aikido\ credit\ benefits|with\ the\ aikido\ credit\ benefit|with\ the\ aikido\ credit\ benefits|our\ aikido\ credit\ benefit\ for\ staff|our\ aikido\ credit\ benefits\ for\ staff|our\ aikido\ credit\ benefit\ for\ employees|our\ aikido\ credit\ benefit\ for\ team|your\ aikido\ credit\ benefit\ for\ staff|aikido\ credit\ benefits\ provided|aikido\ credit\ benefit\ provided\ for\ staff|weekly\ aikido\ credit\ benefit\ program|weekly\ aikido\ credit\ benefits\ program|weekly\ aikido\ credit\ benefit\ plan|daily\ aikido\ credit\ benefit\ program|aikido\ credit\ benefit\ for\ part\-timers|aikido\ credit\ benefits\ for\ part\-timers|aikido\ credit\ benefit\ for\ part\-time\ staff|aikido\ credit\ benefit\ for\ full\-time\ staff|complimentary\ aikido\ credit\ benefit|complimentary\ aikido\ credit\ benefits|aikido\ credit\ benefit\ for\ vendors|aikido\ credit\ benefits\ for\ vendors|aikido\ credit\ benefit\ onsite|aikido\ credit\ benefits\ onsite|aikido\ credit\ benefit\ on\-site|aikido\ credit\ benefit\ for\ seasonal\ staff|aikido\ credit\ benefits\ for\ seasonal\ staff|aikido\ credit\ benefit\ for\ temporary\ staff|aikido\ credit\ benefits\ for\ temporary\ staff|aikido\ credit\ benefit\ for\ contract\ staff|aikido\ credit\ benefits\ for\ contract\ staff|aikido\ credit\ benefits\ for\ on\-site\ staff|aikido\ credit\ benefits\ for\ on\-site\ employees|aikido\ credit\ benefits\ for\ hybrid\ staff|aikido\ credit\ benefits\ for\ hybrid\ employees|aikido\ credit\ benefit\ for\ hybrid\ team|aikido\ credit\ benefits\ for\ hybrid\ team|aikido\ credit\ benefits\ for\ remote\ workers|aikido\ credit\ benefit\ for\ on\-site\ team|aikido\ credit\ benefits\ for\ on\-site\ team|aikido\ credit\ benefit\ for\ on\-site\ workers|aikido\ credit\ benefits\ for\ on\-site\ workers|aikido\ credit\ benefit\ included\ for\ everyone|aikido\ credit\ benefits\ included\ for\ everyone|aikido\ credit\ benefit\ \(free\)|aikido\ credit\ benefits\ \(free\)|aikido\ credit\ benefit\ for\ seasonal\ employees|aikido\ credit\ benefit\ for\ temporary\ employees|seasonal\ aikido\ credit\ benefit|temporary\ aikido\ credit\ benefit|aikido\ credit\ benefit\ for\ seasonal\ workers|aikido\ credit\ benefits\ for\ seasonal\ workers|aikido\ credit\ benefit\ for\ contract\ workers|aikido\ credit\ benefits\ for\ contract\ workers|aikido\ credit\ benefit\ for\ hybrid\ workers|aikido\ credit\ benefits\ for\ hybrid\ workers|aikido\ credit\ benefit\ options|aikido\ credit\ benefits\ options|aikido\ credit\ benefit\ option|aikido\ credit\ benefit\ for\ volunteers|aikido\ credit\ benefits\ for\ volunteers|aikido\ credit\ benefits\?|aikido\ credit\ benefits:|aikido\ credit\ benefits\.|aikido\ credit\ benefits!|aikido\ credit\ benefits\)|aikido\ credit\ benefit\ included\ for\ all|employees\ aikido\ credit\ benefit|employees\ aikido\ credit\ benefits|a\ aikido\ credit\ benefit\ for\ employees|a\ aikido\ credit\ benefit\ for\ staff|the\ aikido\ credit\ benefit\ for\ employees|the\ aikido\ credit\ benefit\ for\ staff|aikido\ credit\ benefit\ for\ the\ whole\ team|aikido\ credit\ benefits\ for\ the\ whole\ team|aikido\ credit\ benefit\ for\ everybody|aikido\ credit\ benefits\ for\ everybody|paid\ aikido\ credit\ benefit|paid\ aikido\ credit\ benefits|aikido\ credit\ benefit\ reimbursement|aikido\ credit\ benefits\ reimbursement|aikido\ credit\ benefit\ for\ new\ staff|aikido\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ aikido\ credit\ benefit|includes\ generous\ aikido\ credit\ benefit|aikido\ credit\ benefit\ for\ new\ employees|aikido\ credit\ benefits\ for\ new\ employees|aikido\ credit\ benefit\ for\ all|aikido\ credit\ benefits\ for\ all|aikido\ credit\ benefit\ for\ the\ staff|aikido\ credit\ benefits\ for\ the\ staff|aikido\ credit\ benefit\ for\ the\ employees|aikido\ credit\ benefits\ for\ the\ employees|aikido\ credit\ benefit\ for\ people|aikido\ credit\ benefits\ for\ people|aikido\ credit\ benefit\ for\ the\ office|aikido\ credit\ benefits\ for\ the\ office|offers\ aikido\ credit\ benefit|offers\ aikido\ credit\ benefits|aikido\ credit\ benefit\ at\ no\ cost|aikido\ credit\ benefits\ at\ no\ cost|aikido\ credit\ benefit\ annually|aikido\ credit\ benefits\ annually|aikido\ credit\ benefit\ yearly|aikido\ credit\ benefits\ yearly|aikido\ credit\ benefit\ for\ staff\ members|aikido\ credit\ benefits\ for\ staff\ members|aikido\ credit\ benefit\ of\ \$75|aikido\ credit\ benefit\ of\ \$150|aikido\ credit\ benefit\ of\ \$1000|yearly\ aikido\ credit\ benefit|yearly\ aikido\ credit\ benefits|we\ offer\ a\ aikido\ credit\ benefit|we\ offer\ aikido\ credit\ benefit|aikido\ credit\ benefit\ applies|aikido\ credit\ benefits\ apply|aikido\ credit\ benefit\ eligibility|aikido\ credit\ benefits\ eligibility|aikido\ credit\ benefit\ for\ freelancers|aikido\ credit\ benefits\ for\ freelancers|aikido\ credit\ benefit\ for\ gig\ workers|aikido\ credit\ benefit\ for\ shift\ workers|aikido\ credit\ benefit\ for\ night\ staff|aikido\ credit\ benefit\ for\ weekend\ staff|aikido\ credit\ benefit\ for\ hourly\ staff|aikido\ credit\ benefit\ for\ managers|aikido\ credit\ benefit\ for\ directors|aikido\ credit\ benefit\ for\ drivers|aikido\ credit\ benefit\ for\ nurses|aikido\ credit\ benefit\ for\ trainees|aikido\ credit\ benefit\ for\ part\-time\ workers|aikido\ credit\ benefits\ for\ part\-time\ workers|aikido\ credit\ benefit\ for\ full\-time\ workers|aikido\ credit\ benefits\ for\ full\-time\ workers|aikido\ credit\ benefit\ for\ our\ contractors|aikido\ credit\ benefits\ for\ our\ contractors|aikido\ credit\ benefit\ of\ \$250|aikido\ credit\ benefit\ of\ \$300|aikido\ credit\ benefit\ worth\ \$100|aikido\ credit\ benefit\ worth\ \$500|aikido\ credit\ benefit\ up\ to\ \$100|aikido\ credit\ benefits\ up\ to\ \$100|aikido\ credit\ benefit\ \(monthly\)|aikido\ credit\ benefits\ \(monthly\)|aikido\ credit\ benefit\ \(remote\)|aikido\ credit\ benefit\ \(for\ employees\)|aikido\ credit\ benefit\ subsidy|aikido\ credit\ benefit\ discount|aikido\ credit\ benefit\ voucher|subsidized\ aikido\ credit\ benefit|subsidized\ aikido\ credit\ benefits|company\ aikido\ credit\ benefit|company\ aikido\ credit\ benefits|aikido\ credit\ benefit\ –\ program|aikido\ credit\ benefit\ –\ included|aikido\ credit\ benefit!!|aikido\ credit\ benefits!!|aikido\ credit\ benefit!\?|aikido\ credit\ benefit\ for\ students|aikido\ credit\ benefits\ for\ students|aikido\ credit\ benefit\ for\ learners|aikido\ credit\ benefits\ for\ learners|aikido\ credit\ benefit\ for\ pupils|aikido\ credit\ benefit\ for\ teachers|aikido\ credit\ benefit\ for\ parents|aikido\ credit\ benefit\ for\ graduates|aikido\ credit\ benefit\ for\ alumni|aikido\ credit\ benefit\ for\ a\ student|student\ aikido\ credit\ benefit|student\ aikido\ credit\ benefits|aikido\ credit\ benefit\ credit|aikido\ credit\ benefits\ credit|aikido\ credit\ benefit\ credits|aikido\ credit\ benefit\ worth\ \$250|aikido\ credit\ benefits\ worth\ \$250|aikido\ credit\ benefit\ worth\ \$50|aikido\ credit\ benefit\ worth\ \$200|aikido\ credit\ benefit\ worth\ \$75|aikido\ credit\ benefit\ worth\ \$150|aikido\ credit\ benefit\ of\ \$500|aikido\ credit\ benefits\ of\ \$500|aikido\ credit\ benefit\ up\ to\ \$250|aikido\ credit\ benefits\ up\ to\ \$250|aikido\ credit\ benefit\ allowance|aikido\ credit\ benefits\ allowance|aikido\ credit\ benefit\ cashback|aikido\ credit\ benefit\ rebate|aikido\ credit\ benefit\ refund|aikido\ credit\ benefit\-programs|aikido\ credit\ benefits\-programs|aikido\ credit\ benefit\-plans|aikido\ credit\ benefit\-packages|aikido\ credit\ benefit–program|aikido\ credit\ benefit–programs|aikido\ credit\ benefit–plan|aikido\ credit\ benefit–plans|aikido\ credit\ benefit–package|aikido\ credit\ benefit–packages|aikido\ credit\ benefits–program|aikido\ credit\ benefits–programs|aikido\ credit\ benefit—program|aikido\ credit\ benefit—programs|aikido\ credit\ benefit—plan|aikido\ credit\ benefit—package|aikido\ credit\ benefit\ \(staff\)|aikido\ credit\ benefits\ \(staff\)|aikido\ credit\ benefit\ \(employees\)|aikido\ credit\ benefit\ \(team\)|aikido\ credit\ benefit\ \(all\ staff\)|aikido\ credit\ benefit\ \(everyone\)|aikido\ credit\ benefit\ \(for\ staff\)|no\ aikido\ credit\ benefit|no\ aikido\ credit\ benefits|aikido\ credit\ benefit\ policy|aikido\ credit\ benefits\ policy|aikido\ credit\ benefit\ policies|aikido\ credit\ benefits–plan|aikido\ credit\ benefits–plans|aikido\ credit\ benefits–package|aikido\ credit\ benefits–packages|aikido\ credit\ benefits—program|aikido\ credit\ benefits—programs|aikido\ credit\ benefits—plan|aikido\ credit\ benefits—plans|aikido\ credit\ benefits—package|aikido\ credit\ benefits—packages|aikido\ credit\ benefit—plans|aikido\ credit\ benefit—packages|aikido\ credit\ benefit\-perk|aikido\ credit\ benefit\-perks|aikido\ credit\ benefits\-perk|aikido\ credit\ benefit\-scheme|aikido\ credit\ benefit\-schemes|aikido\ credit\ benefit\-option|aikido\ credit\ benefit\-options|aikido\ credit\ benefit\-policy|aikido\ credit\ benefit\-policies|aikido\ credit\ benefit\-entitlement|aikido\ credit\ benefit\-reimbursement|aikido\ credit\ benefit\-stipend|aikido\ credit\ benefit\-allowance|a\ aikido\ credit\ benefit\ plan|a\ aikido\ credit\ benefit\ plans|a\ aikido\ credit\ benefit\ package|a\ aikido\ credit\ benefit\ packages|a\ aikido\ credit\ benefits\ plan|a\ aikido\ credit\ benefits\ package|a\ aikido\ credit\ benefit\ perk|a\ aikido\ credit\ benefit\ scheme|a\ aikido\ credit\ benefit\ policy|the\ aikido\ credit\ benefit\ plan|the\ aikido\ credit\ benefit\ package|the\ aikido\ credit\ benefits\ plan|the\ aikido\ credit\ benefits\ package|the\ aikido\ credit\ benefit\ perk|the\ aikido\ credit\ benefit\ scheme|aikido\ credit\ benefit\ today|aikido\ credit\ benefits\ today|aikido\ credit\ benefit\ now|aikido\ credit\ benefits\ now|aikido\ credit\ benefit\ plan\ today|aikido\ credit\ benefit\ program\ today|aikido\ credit\ benefit\ of\ \$400|aikido\ credit\ benefits\ of\ \$400|aikido\ credit\ benefit\ worth\ \$400|aikido\ credit\ benefits\ worth\ \$400|aikido\ credit\ benefit\ up\ to\ \$400|aikido\ credit\ benefits\ up\ to\ \$400|aikido\ credit\ benefit\ of\ \$600|aikido\ credit\ benefits\ of\ \$600|aikido\ credit\ benefit\ worth\ \$600|aikido\ credit\ benefits\ worth\ \$600|aikido\ credit\ benefit\ up\ to\ \$600|aikido\ credit\ benefits\ up\ to\ \$600|aikido\ credit\ benefit\ of\ \$800|aikido\ credit\ benefits\ of\ \$800|aikido\ credit\ benefit\ worth\ \$800|aikido\ credit\ benefits\ worth\ \$800|aikido\ credit\ benefit\ up\ to\ \$800|aikido\ credit\ benefits\ up\ to\ \$800|aikido\ credit\ benefit\ for\ dads|aikido\ credit\ benefits\ for\ dads|aikido\ credit\ benefit\ for\ fathers|aikido\ credit\ benefits\ for\ fathers|aikido\ credit\ benefits\ for\ parents|aikido\ credit\ benefit\ for\ crew|aikido\ credit\ benefits\ for\ crew|aikido\ credit\ benefit\ for\ aides|aikido\ credit\ benefits\ for\ aides|aikido\ credit\ benefit\ for\ temps|aikido\ credit\ benefits\ for\ temps|aikido\ credit\ benefit\ for\ helpers|aikido\ credit\ benefits\ for\ helpers|aikido\ credit\ benefit\ for\ apprentices|aikido\ credit\ benefits\ for\ apprentices|aikido\ credit\ benefit\ for\ applicants|aikido\ credit\ benefits\ for\ applicants|aikido\ credit\ benefit\ for\ candidates|aikido\ credit\ benefits\ for\ candidates|aikido\ credit\ benefit\ for\ executives|aikido\ credit\ benefits\ for\ executives|aikido\ credit\ benefit\ bonus|aikido\ credit\ benefits\ bonus|aikido\ credit\ benefit\ grant|aikido\ credit\ benefits\ grant|aikido\ credit\ benefit\ points|aikido\ credit\ benefits\ points|aikido\ credit\ benefit\ reward|aikido\ credit\ benefits\ reward|aikido\ credit\ benefit\ coverage|aikido\ credit\ benefits\ coverage|aikido\ credit\ benefit\ fund|aikido\ credit\ benefits\ fund|aikido\ credit\ benefit\ support|aikido\ credit\ benefits\ support|additional\ aikido\ credit\ benefit|additional\ aikido\ credit\ benefits|extra\ aikido\ credit\ benefit|extra\ aikido\ credit\ benefits|aikido\ credit\ benefit\ \$400|aikido\ credit\ benefits\ \$400|aikido\ credit\ benefit\ \$600|aikido\ credit\ benefits\ \$600|aikido\ credit\ benefit\ \$800|aikido\ credit\ benefits\ \$800|aikido\ credit\ benefit\ \$900|aikido\ credit\ benefits\ \$900|aikido\ credit\ benefit\ of\ \$900|aikido\ credit\ benefits\ of\ \$900|aikido\ credit\ benefit\ worth\ \$900|aikido\ credit\ benefits\ worth\ \$900|aikido\ credit\ benefit\ up\ to\ \$900|aikido\ credit\ benefits\ up\ to\ \$900|aikido\ credit\ benefit\ for\ moms|aikido\ credit\ benefits\ for\ moms|aikido\ credit\ benefit\ for\ mothers|aikido\ credit\ benefits\ for\ mothers|aikido\ credit\ benefit\ for\ kids|aikido\ credit\ benefits\ for\ kids|aikido\ credit\ benefit\ for\ children|aikido\ credit\ benefits\ for\ children|aikido\ credit\ benefit\ for\ seniors|aikido\ credit\ benefits\ for\ seniors|aikido\ credit\ benefit\ for\ retirees|aikido\ credit\ benefits\ for\ retirees|aikido\ credit\ benefit\ for\ veterans|aikido\ credit\ benefits\ for\ veterans|aikido\ credit\ benefit\ for\ spouses|aikido\ credit\ benefits\ for\ spouses|aikido\ credit\ benefit\ for\ partners|aikido\ credit\ benefits\ for\ partners|aikido\ credit\ benefit\ for\ families|aikido\ credit\ benefits\ for\ families|aikido\ credit\ benefit\ for\ dependents|aikido\ credit\ benefits\ for\ dependents|aikido\ credit\ benefit\ card|aikido\ credit\ benefits\ card|aikido\ credit\ benefit\ pass|aikido\ credit\ benefits\ pass|aikido\ credit\ benefit\ access|aikido\ credit\ benefits\ access|aikido\ credit\ benefit\ entry|aikido\ credit\ benefits\ entry|aikido\ credit\ benefit\ \$1000|aikido\ credit\ benefits\ \$1000|aikido\ credit\ benefit\ worth\ \$1000|aikido\ credit\ benefits\ worth\ \$1000|aikido\ credit\ benefit\ up\ to\ \$1000|aikido\ credit\ benefits\ up\ to\ \$1000|aikido\ credit\ benefit\ \$125|aikido\ credit\ benefits\ \$125|aikido\ credit\ benefit\ \$175|aikido\ credit\ benefits\ \$175|aikido\ credit\ benefit\ for\ grandparents|aikido\ credit\ benefits\ for\ grandparents|aikido\ credit\ benefit\ for\ toddlers|aikido\ credit\ benefits\ for\ toddlers|aikido\ credit\ benefit\ for\ infants|aikido\ credit\ benefits\ for\ infants|aikido\ credit\ benefit\ for\ babies|aikido\ credit\ benefits\ for\ babies|aikido\ credit\ benefit\ for\ teens|aikido\ credit\ benefits\ for\ teens|aikido\ credit\ benefit\ for\ teenagers|aikido\ credit\ benefits\ for\ teenagers|aikido\ credit\ benefit\ for\ adults|aikido\ credit\ benefits\ for\ adults|aikido\ credit\ benefit\ for\ women|aikido\ credit\ benefits\ for\ women|aikido\ credit\ benefit\ for\ men|aikido\ credit\ benefits\ for\ men|aikido\ credit\ benefit\ for\ girls|aikido\ credit\ benefits\ for\ girls|aikido\ credit\ benefit\ for\ boys|aikido\ credit\ benefits\ for\ boys|aikido\ credit\ benefit\ ticket|aikido\ credit\ benefits\ ticket|aikido\ credit\ benefits\ voucher|aikido\ credit\ benefit\ membership|aikido\ credit\ benefits\ membership|aikido\ credit\ benefit\ subscription|aikido\ credit\ benefits\ subscription|aikido\ credit\ benefit\ \$1500|aikido\ credit\ benefits\ \$1500|aikido\ credit\ benefit\ worth\ \$1500|aikido\ credit\ benefits\ worth\ \$1500|aikido\ credit\ benefit\ up\ to\ \$1500|aikido\ credit\ benefits\ up\ to\ \$1500|aikido\ credit\ benefit\ \$225|aikido\ credit\ benefits\ \$225|aikido\ credit\ benefit\ \$275|aikido\ credit\ benefits\ \$275|aikido\ credit\ benefit\ is\ included|aikido\ credit\ benefits\ are\ included|aikido\ credit\ benefit\ is\ provided|aikido\ credit\ benefits\ are\ provided|aikido\ credit\ benefit\ \-\ included|aikido\ credit\ benefits\ \-\ included|aikido\ credit\ benefit\ \-\ provided|aikido\ credit\ benefits\ \-\ provided|a\ monthly\ aikido\ credit\ benefit|a\ monthly\ aikido\ credit\ benefits|the\ monthly\ aikido\ credit\ benefit|aikido\ credit\ benefit\ per\ month|aikido\ credit\ benefits\ per\ month|aikido\ credit\ benefit\ per\ year|aikido\ credit\ benefits\ per\ year|aikido\ credit\ benefit\ \(worth\ \$100\)|aikido\ credit\ benefits\ \(worth\ \$100\)|aikido\ credit\ benefit\ \&\ more|aikido\ credit\ benefits\ \&\ more|aikido\ credit\ benefit\ from\ day\ one|aikido\ credit\ benefits\ from\ day\ one|aikido\ credit\ benefit\ for\ every\ employee|aikido\ credit\ benefits\ for\ every\ employee|aikido\ credit\ benefit\ for\ each\ employee|aikido\ credit\ benefits\ for\ each\ employee|aikido\ credit\ benefit\ for\ every\ worker|aikido\ credit\ benefits\ for\ every\ worker|aikido\ credit\ benefit\ for\ each\ worker|aikido\ credit\ benefits\ for\ each\ worker|aikido\ credit\ benefit\ for\ employee|aikido\ credit\ benefits\ for\ employee|aikido\ credit\ benefit\ for\ worker|aikido\ credit\ benefits\ for\ worker|aikido\ credit\ benefit\ for\ all\ the\ staff|aikido\ credit\ benefits\ for\ all\ the\ staff|aikido\ credit\ benefit\ for\ all\ the\ employees|aikido\ credit\ benefits\ for\ all\ the\ employees|aikido\ credit\ benefit\ perks|aikido\ credit\ benefits\ perks|aikido\ credit\ benefit\ weekly|aikido\ credit\ benefits\ weekly|aikido\ credit\ benefit\ \$700|aikido\ credit\ benefits\ \$700|aikido\ credit\ benefit\ \$500|aikido\ credit\ benefits\ \$500|aikido\ credit\ benefit\ worth\ \$950|aikido\ credit\ benefits\ worth\ \$950|aikido\ credit\ benefit\ worth\ \$700|aikido\ credit\ benefits\ worth\ \$700|aikido\ credit\ benefit\ up\ to\ \$700|aikido\ credit\ benefits\ up\ to\ \$700|aikido\ credit\ benefit\ for\ sons|aikido\ credit\ benefits\ for\ sons|aikido\ credit\ benefit\ for\ daughters|aikido\ credit\ benefits\ for\ daughters|aikido\ credit\ benefit\ for\ siblings|aikido\ credit\ benefits\ for\ siblings|aikido\ credit\ benefit\ for\ brothers|aikido\ credit\ benefits\ for\ brothers|aikido\ credit\ benefit\ for\ sisters|aikido\ credit\ benefits\ for\ sisters|aikido\ credit\ benefit\ for\ husbands|aikido\ credit\ benefits\ for\ husbands|aikido\ credit\ benefit\ for\ wives|aikido\ credit\ benefits\ for\ wives|aikido\ credit\ benefit\ for\ grandchildren|aikido\ credit\ benefits\ for\ grandchildren|aikido\ credit\ benefit\ for\ nieces|aikido\ credit\ benefits\ for\ nieces|aikido\ credit\ benefit\ for\ nephews|aikido\ credit\ benefits\ for\ nephews|aikido\ credit\ benefit\ for\ uncles|aikido\ credit\ benefits\ for\ uncles|aikido\ credit\ benefit\ for\ aunts|aikido\ credit\ benefits\ for\ aunts|aikido\ credit\ benefit\ for\ cousins|aikido\ credit\ benefits\ for\ cousins|aikido\ credit\ benefit\ wallet|aikido\ credit\ benefits\ wallet|aikido\ credit\ benefit\ gift|aikido\ credit\ benefits\ gift|aikido\ credit\ benefit\ coupon|aikido\ credit\ benefits\ coupon|aikido\ credit\ benefit\ deal|aikido\ credit\ benefits\ deal|aikido\ credit\ benefit\ credit\ card|aikido\ credit\ benefits\ credit\ card|aikido\ credit\ benefit\ gift\ card|aikido\ credit\ benefits\ gift\ card|aikido\ credit\ benefit\ \$2000|aikido\ credit\ benefits\ \$2000|aikido\ credit\ benefit\ worth\ \$2000|aikido\ credit\ benefits\ worth\ \$2000|aikido\ credit\ benefit\ up\ to\ \$2000|aikido\ credit\ benefits\ up\ to\ \$2000|aikido\ credit\ benefit\ \$325|aikido\ credit\ benefits\ \$325|aikido\ credit\ benefit\ \$375|aikido\ credit\ benefits\ \$375|aikido\ credit\ benefit…|aikido\ credit\ benefits…|aikido\ credit\ benefit\ …|aikido\ credit\ benefits\ …|aikido\ credit\ benefit\-|aikido\ credit\ benefits\-|aikido\ credit\ benefit\ \-|aikido\ credit\ benefits\ \-|aikido\ credit\ benefit–|aikido\ credit\ benefits–|aikido\ credit\ benefit—|aikido\ credit\ benefits—|aikido\ credit\ benefit\ wallet\ for\ employees|aikido\ credit\ benefits\ wallet\ for\ employees|aikido\ credit\ benefit\ wallet\ for\ staff|aikido\ credit\ benefits\ wallet\ for\ staff|aikido\ credit\ benefit\ for\ in\-laws|aikido\ credit\ benefits\ for\ in\-laws|aikido\ credit\ benefit\ for\ stepchildren|aikido\ credit\ benefits\ for\ stepchildren|aikido\ credit\ benefit\ for\ stepkids|aikido\ credit\ benefits\ for\ stepkids|aikido\ credit\ benefit\ for\ foster\ children|aikido\ credit\ benefits\ for\ foster\ children|aikido\ credit\ benefit\ for\ adopted\ children|aikido\ credit\ benefits\ for\ adopted\ children|aikido\ credit\ benefit\ for\ godchildren|aikido\ credit\ benefits\ for\ godchildren|aikido\ credit\ benefit\ for\ grandsons|aikido\ credit\ benefits\ for\ grandsons|aikido\ credit\ benefit\ for\ granddaughters|aikido\ credit\ benefits\ for\ granddaughters|aikido\ credit\ benefit\ for\ great\-grandchildren|aikido\ credit\ benefits\ for\ great\-grandchildren|aikido\ credit\ benefit\ for\ parents\-in\-law|aikido\ credit\ benefits\ for\ parents\-in\-law|aikido\ credit\ benefit\ for\ mothers\-in\-law|aikido\ credit\ benefits\ for\ mothers\-in\-law|aikido\ credit\ benefit\ for\ fathers\-in\-law|aikido\ credit\ benefits\ for\ fathers\-in\-law|aikido\ credit\ benefit\ for\ sisters\-in\-law|aikido\ credit\ benefits\ for\ sisters\-in\-law|aikido\ credit\ benefit\ for\ brothers\-in\-law|aikido\ credit\ benefits\ for\ brothers\-in\-law|aikido\ credit\ benefit\ check|aikido\ credit\ benefits\ check|aikido\ credit\ benefit\ payout|aikido\ credit\ benefits\ payout|aikido\ credit\ benefit\ app|aikido\ credit\ benefits\ app|aikido\ credit\ benefit\ portal|aikido\ credit\ benefits\ portal|aikido\ credit\ benefit\ account|aikido\ credit\ benefits\ account|aikido\ credit\ benefit\ balance|aikido\ credit\ benefits\ balance|aikido\ credit\ benefit\ \$2500|aikido\ credit\ benefits\ \$2500|aikido\ credit\ benefit\ worth\ \$2500|aikido\ credit\ benefits\ worth\ \$2500|aikido\ credit\ benefit\ up\ to\ \$2500|aikido\ credit\ benefits\ up\ to\ \$2500|aikido\ credit\ benefit\ \$100|aikido\ credit\ benefits\ \$100|aikido\ credit\ benefit\ \$425|aikido\ credit\ benefits\ \$425|aikido\ credit\ benefit\ \$475|aikido\ credit\ benefits\ \$475|aikido\ credit\ benefit\ each\ month|aikido\ credit\ benefits\ each\ month|aikido\ credit\ benefit\ every\ month|aikido\ credit\ benefits\ every\ month|aikido\ credit\ benefit\ each\ year|aikido\ credit\ benefits\ each\ year|aikido\ credit\ benefit\ every\ year|aikido\ credit\ benefits\ every\ year|aikido\ credit\ benefit\ each\ week|aikido\ credit\ benefits\ each\ week|aikido\ credit\ benefit\ every\ week|aikido\ credit\ benefits\ every\ week|aikido\ credit\ benefit\ each\ day|aikido\ credit\ benefits\ each\ day|aikido\ credit\ benefit\ every\ day|aikido\ credit\ benefits\ every\ day|aikido\ credit\ benefit\ per\ week|aikido\ credit\ benefits\ per\ week|aikido\ credit\ benefit\ per\ day|aikido\ credit\ benefits\ per\ day|aikido\ credit\ benefit;|aikido\ credit\ benefits;|aikido\ credit\ benefit,|aikido\ credit\ benefits,|aikido\ credit\ benefit\ check\ for\ employees|aikido\ credit\ benefits\ check\ for\ employees|aikido\ credit\ benefit\ account\ for\ staff|aikido\ credit\ benefits\ account\ for\ staff|free\ aikido\ credit\ benefits\ for\ all\ staff|free\ aikido\ credit\ benefit\ for\ all\ employees|free\ aikido\ credit\ benefits\ for\ all\ employees|free\ aikido\ credit\ benefits\ for\ team|free\ aikido\ credit\ benefit\ for\ volunteers|free\ aikido\ credit\ benefits\ for\ volunteers|free\ aikido\ credit\ benefit\ for\ workers|free\ aikido\ credit\ benefits\ for\ workers|free\ aikido\ credit\ benefit\ for\ everyone|free\ aikido\ credit\ benefits\ for\ everyone|free\ aikido\ credit\ benefit\ for\ team\ members|free\ aikido\ credit\ benefits\ for\ team\ members|free\ aikido\ credit\ benefit\ for\ colleagues|free\ aikido\ credit\ benefits\ for\ colleagues|includes\ aikido\ credit\ benefit\ for\ staff|includes\ aikido\ credit\ benefits\ for\ staff|includes\ aikido\ credit\ benefit\ for\ employees|includes\ aikido\ credit\ benefits\ for\ employees|includes\ aikido\ credit\ benefit\ for\ all\ staff|includes\ aikido\ credit\ benefits\ for\ all\ staff|includes\ aikido\ credit\ benefit\ for\ all\ employees|includes\ aikido\ credit\ benefits\ for\ all\ employees|includes\ aikido\ credit\ benefit\ for\ team|includes\ aikido\ credit\ benefits\ for\ team|includes\ aikido\ credit\ benefit\ for\ volunteers|includes\ aikido\ credit\ benefits\ for\ volunteers|includes\ aikido\ credit\ benefit\ for\ workers|includes\ aikido\ credit\ benefits\ for\ workers|includes\ aikido\ credit\ benefit\ for\ everyone|includes\ aikido\ credit\ benefits\ for\ everyone|includes\ aikido\ credit\ benefit\ for\ team\ members|includes\ aikido\ credit\ benefits\ for\ team\ members|includes\ aikido\ credit\ benefit\ for\ colleagues|includes\ aikido\ credit\ benefits\ for\ colleagues|with\ aikido\ credit\ benefit\ for\ staff|with\ aikido\ credit\ benefits\ for\ staff|with\ aikido\ credit\ benefit\ for\ employees|with\ aikido\ credit\ benefits\ for\ employees|with\ aikido\ credit\ benefit\ for\ all\ staff|with\ aikido\ credit\ benefits\ for\ all\ staff|with\ aikido\ credit\ benefit\ for\ all\ employees|with\ aikido\ credit\ benefits\ for\ all\ employees|with\ aikido\ credit\ benefit\ for\ team|with\ aikido\ credit\ benefits\ for\ team|with\ aikido\ credit\ benefit\ for\ volunteers|with\ aikido\ credit\ benefits\ for\ volunteers|with\ aikido\ credit\ benefit\ for\ workers|with\ aikido\ credit\ benefits\ for\ workers|with\ aikido\ credit\ benefit\ for\ everyone|with\ aikido\ credit\ benefits\ for\ everyone|with\ aikido\ credit\ benefit\ for\ team\ members|with\ aikido\ credit\ benefits\ for\ team\ members|with\ aikido\ credit\ benefit\ for\ colleagues|with\ aikido\ credit\ benefits\ for\ colleagues|our\ aikido\ credit\ benefits\ for\ employees|our\ aikido\ credit\ benefit\ for\ all\ staff|our\ aikido\ credit\ benefits\ for\ all\ staff|our\ aikido\ credit\ benefit\ for\ all\ employees|our\ aikido\ credit\ benefits\ for\ all\ employees|our\ aikido\ credit\ benefits\ for\ team|our\ aikido\ credit\ benefit\ for\ volunteers|our\ aikido\ credit\ benefits\ for\ volunteers|our\ aikido\ credit\ benefit\ for\ workers|our\ aikido\ credit\ benefits\ for\ workers|our\ aikido\ credit\ benefit\ for\ everyone|our\ aikido\ credit\ benefits\ for\ everyone|our\ aikido\ credit\ benefit\ for\ team\ members|our\ aikido\ credit\ benefits\ for\ team\ members|our\ aikido\ credit\ benefit\ for\ colleagues|our\ aikido\ credit\ benefits\ for\ colleagues|your\ aikido\ credit\ benefits\ for\ staff|your\ aikido\ credit\ benefit\ for\ employees|your\ aikido\ credit\ benefits\ for\ employees|your\ aikido\ credit\ benefit\ for\ all\ staff|your\ aikido\ credit\ benefits\ for\ all\ staff|your\ aikido\ credit\ benefit\ for\ all\ employees|your\ aikido\ credit\ benefits\ for\ all\ employees|your\ aikido\ credit\ benefit\ for\ team|your\ aikido\ credit\ benefits\ for\ team|your\ aikido\ credit\ benefit\ for\ volunteers|your\ aikido\ credit\ benefits\ for\ volunteers|your\ aikido\ credit\ benefit\ for\ workers|your\ aikido\ credit\ benefits\ for\ workers|your\ aikido\ credit\ benefit\ for\ everyone|your\ aikido\ credit\ benefits\ for\ everyone|your\ aikido\ credit\ benefit\ for\ team\ members|your\ aikido\ credit\ benefits\ for\ team\ members|your\ aikido\ credit\ benefit\ for\ colleagues|your\ aikido\ credit\ benefits\ for\ colleagues|aikido\ credit\ benefit\ for\ widows|aikido\ credit\ benefits\ for\ widows|aikido\ credit\ benefit\ for\ widowers|aikido\ credit\ benefits\ for\ widowers|aikido\ credit\ benefit\ for\ orphans|aikido\ credit\ benefits\ for\ orphans|aikido\ credit\ benefit\ for\ foster\ parents|aikido\ credit\ benefits\ for\ foster\ parents|aikido\ credit\ benefit\ for\ single\ parents|aikido\ credit\ benefits\ for\ single\ parents|aikido\ credit\ benefit\ for\ new\ parents|aikido\ credit\ benefits\ for\ new\ parents|aikido\ credit\ benefit\ for\ expecting\ mothers|aikido\ credit\ benefits\ for\ expecting\ mothers|aikido\ credit\ benefit\ for\ pregnant\ women|aikido\ credit\ benefits\ for\ pregnant\ women|aikido\ credit\ benefit\ helpline|aikido\ credit\ benefits\ helpline|aikido\ credit\ benefit\ hotline|aikido\ credit\ benefits\ hotline|aikido\ credit\ benefit\ center|aikido\ credit\ benefits\ center|aikido\ credit\ benefit\ centre|aikido\ credit\ benefits\ centre|aikido\ credit\ benefit\ office|aikido\ credit\ benefits\ office|aikido\ credit\ benefit\ desk|aikido\ credit\ benefits\ desk|aikido\ credit\ benefit\ line|aikido\ credit\ benefits\ line|aikido\ credit\ benefit\ \$3000|aikido\ credit\ benefits\ \$3000|aikido\ credit\ benefit\ worth\ \$3000|aikido\ credit\ benefits\ worth\ \$3000|aikido\ credit\ benefit\ up\ to\ \$3000|aikido\ credit\ benefits\ up\ to\ \$3000|aikido\ credit\ benefit\ \$525|aikido\ credit\ benefits\ \$525|aikido\ credit\ benefit\ \$575|aikido\ credit\ benefits\ \$575|aikido\ credit\ benefit\ twice\ a\ month|aikido\ credit\ benefits\ twice\ a\ month|aikido\ credit\ benefit\ twice\ a\ year|aikido\ credit\ benefits\ twice\ a\ year|aikido\ credit\ benefit\ once\ a\ month|aikido\ credit\ benefits\ once\ a\ month|aikido\ credit\ benefit\ once\ a\ year|aikido\ credit\ benefits\ once\ a\ year|aikido\ credit\ benefit\.\.|aikido\ credit\ benefits\.\.|free\ aikido\-credit\ benefit|free\ aikido\-credit\ benefits|includes\ aikido\-credit\ benefit|includes\ aikido\-credit\ benefits|with\ aikido\-credit\ benefit|with\ aikido\-credit\ benefits|our\ aikido\-credit\ benefit|our\ aikido\-credit\ benefits|your\ aikido\-credit\ benefit|your\ aikido\-credit\ benefits|a\ aikido\-credit\ benefits|the\ aikido\-credit\ benefit|monthly\ aikido\-credit\ benefit|monthly\ aikido\-credit\ benefits|annual\ aikido\-credit\ benefit|annual\ aikido\-credit\ benefits|generous\ aikido\-credit\ benefit|generous\ aikido\-credit\ benefits|paid\ aikido\-credit\ benefit|paid\ aikido\-credit\ benefits|aikido\-credit\ benefits\ for\ employees|aikido\-credit\ benefits\ for\ all\ staff|aikido\-credit\ benefits\ for\ all\ employees|aikido\-credit\ benefits\ for\ team|aikido\-credit\ benefit\ for\ volunteers|aikido\-credit\ benefits\ for\ volunteers|aikido\-credit\ benefit\ for\ workers|aikido\-credit\ benefits\ for\ workers|aikido\-credit\ benefit\ for\ everyone|aikido\-credit\ benefits\ for\ everyone|aikido\-credit\ benefit\ for\ team\ members|aikido\-credit\ benefits\ for\ team\ members|aikido\-credit\ benefit\ for\ colleagues|aikido\-credit\ benefits\ for\ colleagues|aikido\-credit\ benefit\ for\ contractors|aikido\-credit\ benefits\ for\ contractors|aikido\-credit\ benefit\ for\ interns|aikido\-credit\ benefits\ for\ interns|aikido\-credit\ benefit\ package|aikido\-credit\ benefits\ package|aikido\-credit\ benefit\ scheme|aikido\-credit\ benefits\ scheme|aikido\-credit\ benefit\ policy|aikido\-credit\ benefits\ policy|aikido\-credit\ benefit\ perk|aikido\-credit\ benefits\ perk|aikido\-credit\ benefit\ options|aikido\-credit\ benefits\ options|aikido\ credit\ benefit\ \$3500|aikido\ credit\ benefits\ \$3500|aikido\ credit\ benefit\ worth\ \$3500|aikido\ credit\ benefits\ worth\ \$3500|aikido\ credit\ benefit\ up\ to\ \$3500|aikido\ credit\ benefits\ up\ to\ \$3500|aikido\ credit\ benefit\ \$625|aikido\ credit\ benefits\ \$625|aikido\ credit\ benefit\ \$675|aikido\ credit\ benefits\ \$675|aikido\ credit\ benefit\ for\ stepparents|aikido\ credit\ benefits\ for\ stepparents|aikido\ credit\ benefit\ for\ stepmothers|aikido\ credit\ benefits\ for\ stepmothers|aikido\ credit\ benefit\ for\ stepfathers|aikido\ credit\ benefits\ for\ stepfathers|aikido\ credit\ benefit\ for\ godparents|aikido\ credit\ benefits\ for\ godparents|aikido\ credit\ benefit\ for\ godmothers|aikido\ credit\ benefits\ for\ godmothers|aikido\ credit\ benefit\ for\ godfathers|aikido\ credit\ benefits\ for\ godfathers|aikido\ credit\ benefit\ for\ boyfriends|aikido\ credit\ benefits\ for\ boyfriends|aikido\ credit\ benefit\ for\ girlfriends|aikido\ credit\ benefits\ for\ girlfriends|aikido\ credit\ benefit\ marketplace|aikido\ credit\ benefits\ marketplace|aikido\ credit\ benefit\ store|aikido\ credit\ benefits\ store|aikido\ credit\ benefit\ shop|aikido\ credit\ benefits\ shop|aikido\ credit\ benefit\ catalog|aikido\ credit\ benefits\ catalog|aikido\ credit\ benefit\ catalogue|aikido\ credit\ benefits\ catalogue|aikido\ credit\ benefit\ directory|aikido\ credit\ benefits\ directory|aikido\ credit\ benefit\ guide|aikido\ credit\ benefits\ guide|aikido\ credit\ benefit\ handbook|aikido\ credit\ benefits\ handbook|aikido\ credit\ benefit\ every\ other\ month|aikido\ credit\ benefits\ every\ other\ month|aikido\ credit\ benefit\ every\ other\ year|aikido\ credit\ benefits\ every\ other\ year|aikido\ credit\ benefit\ every\ other\ week|aikido\ credit\ benefits\ every\ other\ week|aikido\ credit\ benefit\ twice\ weekly|aikido\ credit\ benefits\ twice\ weekly|aikido\ credit\ benefit\ twice\ monthly|aikido\ credit\ benefits\ twice\ monthly|aikido\ credit\ benefit\ twice\ yearly|aikido\ credit\ benefits\ twice\ yearly|aikido\ credit\ benefit\ once\ weekly|aikido\ credit\ benefits\ once\ weekly|aikido\ credit\ benefits\.\.\.|"aikido\ credit\ benefit"|"aikido\ credit\ benefits"|'aikido\ credit\ benefit'|'aikido\ credit\ benefits'|“aikido\ credit\ benefit”|“aikido\ credit\ benefits”|‘aikido\ credit\ benefit’|‘aikido\ credit\ benefits’|\[aikido\ credit\ benefit\]|\[aikido\ credit\ benefits\]|\{aikido\ credit\ benefit\}|\{aikido\ credit\ benefits\}|«aikido\ credit\ benefit»|«aikido\ credit\ benefits»|\(aikido\ credit\ benefit|\(aikido\ credit\ benefits|\[aikido\ credit\ benefit|\[aikido\ credit\ benefits|aikido​\ credit\ benefit|aikido​\ credit\ benefits|aikido\ credit\ bene​fit|aikido\ credit\ bene​fits|aikido‌\ credit\ benefit|aikido‌\ credit\ benefits|aikido\ credit\ bene‌fit|aikido\ credit\ bene‌fits|aikido‍\ credit\ benefit|aikido‍\ credit\ benefits|aikido\ credit\ bene‍fit|aikido\ credit\ bene‍fits|aikido­\ credit\ benefit|aikido­\ credit\ benefits|aikido\ credit\ bene­fit|aikido\ credit\ bene­fits|aikido⁠\ credit\ benefit|aikido⁠\ credit\ benefits|aikido\ credit\ bene⁠fit|aikido\ credit\ bene⁠fits|aikido﻿\ credit\ benefit|aikido﻿\ credit\ benefits|aikido\ credit\ bene﻿fit|aikido\ credit\ bene﻿fits|aikido\ credit\ benefit\ \&\ perks|aikido\ credit\ benefits\ \&\ perks|aikido\ credit\ benefit\ \+\ perks|aikido\ credit\ benefits\ \+\ perks|aikido\ credit\ benefit\ \&\ benefits|aikido\ credit\ benefits\ \&\ benefits|aikido\ credit\ benefit\ \+\ benefits|aikido\ credit\ benefits\ \+\ benefits|aikido\ credit\ benefit\ \&\ extras|aikido\ credit\ benefits\ \&\ extras|aikido\ credit\ benefit\ \+\ extras|aikido\ credit\ benefits\ \+\ extras|plus\ aikido\ credit\ benefit|plus\ aikido\ credit\ benefits|plus\ aikido\ credit\ benefit\ program|plus\ aikido\ credit\ benefits\ program|also\ aikido\ credit\ benefit|also\ aikido\ credit\ benefits|also\ aikido\ credit\ benefit\ program|also\ aikido\ credit\ benefits\ program|our\ aikido\ credit\ benefit\ scheme|our\ aikido\ credit\ benefits\ scheme|our\ aikido\ credit\ benefit\ perk|our\ aikido\ credit\ benefits\ perk|your\ aikido\ credit\ benefits\ program|your\ aikido\ credit\ benefits\ plan|your\ aikido\ credit\ benefit\ package|your\ aikido\ credit\ benefits\ package|your\ aikido\ credit\ benefit\ scheme|your\ aikido\ credit\ benefits\ scheme|your\ aikido\ credit\ benefit\ perk|your\ aikido\ credit\ benefits\ perk|the\ aikido\ credit\ benefits\ program|the\ aikido\ credit\ benefits\ scheme|the\ aikido\ credit\ benefits\ perk|a\ aikido\ credit\ benefits\ scheme|a\ aikido\ credit\ benefits\ perk|free\ aikido\ credit\ benefit\ package|free\ aikido\ credit\ benefits\ package|free\ aikido\ credit\ benefit\ scheme|free\ aikido\ credit\ benefits\ scheme|free\ aikido\ credit\ benefit\ perk|free\ aikido\ credit\ benefits\ perk|staff\ aikido\ credit\ benefits\ program|staff\ aikido\ credit\ benefit\ plan|staff\ aikido\ credit\ benefits\ plan|staff\ aikido\ credit\ benefit\ package|staff\ aikido\ credit\ benefits\ package|staff\ aikido\ credit\ benefit\ scheme|staff\ aikido\ credit\ benefits\ scheme|staff\ aikido\ credit\ benefit\ perk|staff\ aikido\ credit\ benefits\ perk|employee\ aikido\ credit\ benefits\ plan|employee\ aikido\ credit\ benefit\ package|employee\ aikido\ credit\ benefits\ package|employee\ aikido\ credit\ benefit\ scheme|employee\ aikido\ credit\ benefits\ scheme|employee\ aikido\ credit\ benefit\ perk|employee\ aikido\ credit\ benefits\ perk|monthly\ aikido\ credit\ benefit\ scheme|monthly\ aikido\ credit\ benefits\ scheme|monthly\ aikido\ credit\ benefit\ perk|monthly\ aikido\ credit\ benefits\ perk|annual\ aikido\ credit\ benefits\ program|annual\ aikido\ credit\ benefits\ plan|annual\ aikido\ credit\ benefits\ package|annual\ aikido\ credit\ benefit\ scheme|annual\ aikido\ credit\ benefits\ scheme|annual\ aikido\ credit\ benefit\ perk|annual\ aikido\ credit\ benefits\ perk|generous\ aikido\ credit\ benefits\ plan|generous\ aikido\ credit\ benefits\ package|generous\ aikido\ credit\ benefit\ scheme|generous\ aikido\ credit\ benefits\ scheme|generous\ aikido\ credit\ benefit\ perk|generous\ aikido\ credit\ benefits\ perk|paid\ aikido\ credit\ benefit\ program|paid\ aikido\ credit\ benefits\ program|paid\ aikido\ credit\ benefit\ plan|paid\ aikido\ credit\ benefits\ plan|paid\ aikido\ credit\ benefit\ package|paid\ aikido\ credit\ benefits\ package|paid\ aikido\ credit\ benefit\ scheme|paid\ aikido\ credit\ benefits\ scheme|paid\ aikido\ credit\ benefit\ perk|paid\ aikido\ credit\ benefits\ perk|includes\ aikido\ credit\ benefits\ program|includes\ aikido\ credit\ benefit\ plan|includes\ aikido\ credit\ benefits\ plan|includes\ aikido\ credit\ benefit\ package|includes\ aikido\ credit\ benefits\ package|includes\ aikido\ credit\ benefit\ scheme|includes\ aikido\ credit\ benefits\ scheme|includes\ aikido\ credit\ benefit\ perk|includes\ aikido\ credit\ benefits\ perk|with\ aikido\ credit\ benefit\ program|with\ aikido\ credit\ benefits\ program|with\ aikido\ credit\ benefit\ plan|with\ aikido\ credit\ benefits\ plan|with\ aikido\ credit\ benefit\ package|with\ aikido\ credit\ benefits\ package|with\ aikido\ credit\ benefit\ scheme|with\ aikido\ credit\ benefits\ scheme|with\ aikido\ credit\ benefit\ perk|with\ aikido\ credit\ benefits\ perk|aikido\ credit\ benefit\ for\ fiances|aikido\ credit\ benefits\ for\ fiances|aikido\ credit\ benefit\ for\ fiancees|aikido\ credit\ benefits\ for\ fiancees|aikido\ credit\ benefit\ for\ roommates|aikido\ credit\ benefits\ for\ roommates|aikido\ credit\ benefit\ for\ housemates|aikido\ credit\ benefits\ for\ housemates|aikido\ credit\ benefit\ for\ neighbors|aikido\ credit\ benefits\ for\ neighbors|aikido\ credit\ benefit\ for\ neighbours|aikido\ credit\ benefits\ for\ neighbours|aikido\ credit\ benefit\ for\ guests|aikido\ credit\ benefits\ for\ guests|aikido\ credit\ benefit\ for\ visitors|aikido\ credit\ benefits\ for\ visitors|aikido\ credit\ benefit\ lounge|aikido\ credit\ benefits\ lounge|aikido\ credit\ benefit\ room|aikido\ credit\ benefits\ room|aikido\ credit\ benefit\ space|aikido\ credit\ benefits\ space|aikido\ credit\ benefit\ area|aikido\ credit\ benefits\ area|aikido\ credit\ benefit\ zone|aikido\ credit\ benefits\ zone|aikido\ credit\ benefit\ corner|aikido\ credit\ benefits\ corner|aikido\ credit\ benefit\ hub|aikido\ credit\ benefits\ hub|aikido\ credit\ benefit\ club|aikido\ credit\ benefits\ club|aikido\ credit\ benefit\ \$4000|aikido\ credit\ benefits\ \$4000|aikido\ credit\ benefit\ worth\ \$4000|aikido\ credit\ benefits\ worth\ \$4000|aikido\ credit\ benefit\ up\ to\ \$4000|aikido\ credit\ benefits\ up\ to\ \$4000|aikido\ credit\ benefit\ \$725|aikido\ credit\ benefits\ \$725|aikido\ credit\ benefit\ \$775|aikido\ credit\ benefits\ \$775|aikido\ credit\ benefit\ every\ fortnight|aikido\ credit\ benefits\ every\ fortnight|aikido\ credit\ benefit\ fortnightly|aikido\ credit\ benefits\ fortnightly|aikido\ credit\ benefit\ biweekly|aikido\ credit\ benefits\ biweekly|aikido\ credit\ benefit\ every\ two\ weeks|aikido\ credit\ benefits\ every\ two\ weeks|aikido\ credit\ benefit\ every\ two\ months|aikido\ credit\ benefits\ every\ two\ months|aikido\ credit\ benefit\~|aikido\ credit\ benefits\~|aikido\ credit\ benefit\*|aikido\ credit\ benefits\*|aikido\ credit\ benefit\ for\ landlords|aikido\ credit\ benefits\ for\ landlords|aikido\ credit\ benefit\ for\ landladies|aikido\ credit\ benefits\ for\ landladies|aikido\ credit\ benefit\ for\ tenants|aikido\ credit\ benefits\ for\ tenants|aikido\ credit\ benefit\ for\ renters|aikido\ credit\ benefits\ for\ renters|aikido\ credit\ benefit\ for\ homeowners|aikido\ credit\ benefits\ for\ homeowners|aikido\ credit\ benefit\ for\ residents|aikido\ credit\ benefits\ for\ residents|aikido\ credit\ benefit\ for\ occupants|aikido\ credit\ benefits\ for\ occupants|aikido\ credit\ benefit\ for\ dwellers|aikido\ credit\ benefits\ for\ dwellers|aikido\ credit\ benefit\ for\ lodgers|aikido\ credit\ benefits\ for\ lodgers|aikido\ credit\ benefit\ for\ boarders|aikido\ credit\ benefits\ for\ boarders|aikido\ credit\ benefit\ arena|aikido\ credit\ benefits\ arena|aikido\ credit\ benefit\ stadium|aikido\ credit\ benefits\ stadium|aikido\ credit\ benefit\ venue|aikido\ credit\ benefits\ venue|aikido\ credit\ benefit\ campus|aikido\ credit\ benefits\ campus|aikido\ credit\ benefit\ facility|aikido\ credit\ benefits\ facility|aikido\ credit\ benefit\ complex|aikido\ credit\ benefits\ complex|aikido\ credit\ benefit\ pavilion|aikido\ credit\ benefits\ pavilion|aikido\ credit\ benefit\ terrace|aikido\ credit\ benefits\ terrace|aikido\ credit\ benefit\ balcony|aikido\ credit\ benefits\ balcony|aikido\ credit\ benefit\ deck|aikido\ credit\ benefits\ deck|aikido\ credit\ benefit\ patio|aikido\ credit\ benefits\ patio|aikido\ credit\ benefit\ \$4500|aikido\ credit\ benefits\ \$4500|aikido\ credit\ benefit\ worth\ \$4500|aikido\ credit\ benefits\ worth\ \$4500|aikido\ credit\ benefit\ up\ to\ \$4500|aikido\ credit\ benefits\ up\ to\ \$4500|aikido\ credit\ benefit\ \$825|aikido\ credit\ benefits\ \$825|aikido\ credit\ benefit\ \$875|aikido\ credit\ benefits\ \$875|aikido\ credit\ benefit\ each\ quarter|aikido\ credit\ benefits\ each\ quarter|aikido\ credit\ benefit\ per\ quarter|aikido\ credit\ benefits\ per\ quarter|aikido\ credit\ benefit\ every\ semester|aikido\ credit\ benefits\ every\ semester|aikido\ credit\ benefit\ each\ semester|aikido\ credit\ benefits\ each\ semester|aikido\ credit\ benefit\ per\ semester|aikido\ credit\ benefits\ per\ semester|aikido\ credit\ benefit\ every\ trimester|aikido\ credit\ benefits\ every\ trimester|aikido\ credit\ benefit\^|aikido\ credit\ benefits\^|aikido\ credit\ benefit\#|aikido\ credit\ benefits\#|aikido\ credit\ benefit@|aikido\ credit\ benefits@|•aikido\ credit\ benefit|•aikido\ credit\ benefits|\*\ aikido\ credit\ benefit|\*\ aikido\ credit\ benefits|>\ aikido\ credit\ benefit|>\ aikido\ credit\ benefits|—\ aikido\ credit\ benefit|—\ aikido\ credit\ benefits|–\ aikido\ credit\ benefit|–\ aikido\ credit\ benefits|enjoy\ aikido\ credit\ benefit|enjoy\ aikido\ credit\ benefits|enjoy\ aikido\ credit\ benefit\ program|enjoy\ aikido\ credit\ benefits\ program|get\ aikido\ credit\ benefit|get\ aikido\ credit\ benefits|get\ aikido\ credit\ benefit\ program|get\ aikido\ credit\ benefits\ program|receive\ aikido\ credit\ benefit|receive\ aikido\ credit\ benefits|receive\ aikido\ credit\ benefit\ program|receive\ aikido\ credit\ benefits\ program|offering\ aikido\ credit\ benefit|offering\ aikido\ credit\ benefits|offering\ aikido\ credit\ benefit\ program|offering\ aikido\ credit\ benefits\ program|providing\ aikido\ credit\ benefit|providing\ aikido\ credit\ benefits|providing\ aikido\ credit\ benefit\ program|providing\ aikido\ credit\ benefits\ program|featuring\ aikido\ credit\ benefit|featuring\ aikido\ credit\ benefits|featuring\ aikido\ credit\ benefit\ program|featuring\ aikido\ credit\ benefits\ program|aikido\ credit\ benefit\ \&\ rewards|aikido\ credit\ benefits\ \&\ rewards|aikido\ credit\ benefit\ \+\ rewards|aikido\ credit\ benefits\ \+\ rewards|aikido\ credit\ benefit\ \&\ savings|aikido\ credit\ benefits\ \&\ savings|aikido\ credit\ benefit\ \+\ savings|aikido\ credit\ benefits\ \+\ savings|aikido\ credit\ benefit\ \&\ discounts|aikido\ credit\ benefits\ \&\ discounts|aikido\ credit\ benefit\ \+\ discounts|aikido\ credit\ benefits\ \+\ discounts|‹aikido\ credit\ benefit›|‹aikido\ credit\ benefits›|„aikido\ credit\ benefit“|„aikido\ credit\ benefits“|〈aikido\ credit\ benefit〉|〈aikido\ credit\ benefits〉|​aikido\ credit\ benefit|​aikido\ credit\ benefits|aikido\ credit\ benefit​|aikido\ credit\ benefits​|⁠aikido\ credit\ benefit|⁠aikido\ credit\ benefits|aikido\ credit\ benefit⁠|aikido\ credit\ benefits⁠|﻿aikido\ credit\ benefit|﻿aikido\ credit\ benefits|aikido\ credit\ benefit﻿|aikido\ credit\ benefits﻿|great\ aikido\ credit\ benefit|great\ aikido\ credit\ benefits|great\ aikido\ credit\ benefit\ program|discounted\ aikido\ credit\ benefit|discounted\ aikido\ credit\ benefits|discounted\ aikido\ credit\ benefit\ program|employer\-paid\ aikido\ credit\ benefit|employer\-paid\ aikido\ credit\ benefits|employer\-paid\ aikido\ credit\ benefit\ program|company\-paid\ aikido\ credit\ benefit|company\-paid\ aikido\ credit\ benefits|company\-paid\ aikido\ credit\ benefit\ program|exclusive\ aikido\ credit\ benefit|exclusive\ aikido\ credit\ benefits|exclusive\ aikido\ credit\ benefit\ program|premium\ aikido\ credit\ benefit|premium\ aikido\ credit\ benefits|premium\ aikido\ credit\ benefit\ program|aikido\ credit\ benefit\ after\ probation|aikido\ credit\ benefits\ after\ probation|aikido\ credit\ benefit\ for\ part\-time\ employees|aikido\ credit\ benefits\ for\ part\-time\ employees|aikido\ credit\ benefit\ for\ full\-time\ employees|aikido\ credit\ benefits\ for\ full\-time\ employees|aikido\ credit\ benefit\?\?|aikido\ credit\ benefits\?\?|aikido\ credit\ benefits!\?|aikido\ credit\ benefit\ for\ customers|aikido\ credit\ benefits\ for\ customers|aikido\ credit\ benefit\ for\ clients|aikido\ credit\ benefits\ for\ clients|aikido\ credit\ benefits\ for\ members|aikido\ credit\ benefit\ for\ subscribers|aikido\ credit\ benefits\ for\ subscribers|aikido\ credit\ benefit\ for\ patrons|aikido\ credit\ benefits\ for\ patrons|aikido\ credit\ benefit\ for\ shoppers|aikido\ credit\ benefits\ for\ shoppers|aikido\ credit\ benefit\ for\ buyers|aikido\ credit\ benefits\ for\ buyers|aikido\ credit\ benefit\ for\ users|aikido\ credit\ benefits\ for\ users|aikido\ credit\ benefit\ studio|aikido\ credit\ benefits\ studio|aikido\ credit\ benefit\ gymnasium|aikido\ credit\ benefits\ gymnasium|aikido\ credit\ benefit\ courtyard|aikido\ credit\ benefits\ courtyard|aikido\ credit\ benefit\ garden|aikido\ credit\ benefits\ garden|aikido\ credit\ benefit\ rooftop|aikido\ credit\ benefits\ rooftop|aikido\ credit\ benefit\ clubhouse|aikido\ credit\ benefits\ clubhouse|aikido\ credit\ benefit\ lodge|aikido\ credit\ benefits\ lodge|aikido\ credit\ benefit\ resort|aikido\ credit\ benefits\ resort|aikido\ credit\ benefit\ \$5000|aikido\ credit\ benefits\ \$5000|aikido\ credit\ benefit\ worth\ \$5000|aikido\ credit\ benefits\ worth\ \$5000|aikido\ credit\ benefit\ up\ to\ \$5000|aikido\ credit\ benefits\ up\ to\ \$5000|aikido\ credit\ benefit\ \$925|aikido\ credit\ benefits\ \$925|aikido\ credit\ benefit\ \$975|aikido\ credit\ benefits\ \$975|aikido\ credit\ benefit\ per\ annum|aikido\ credit\ benefits\ per\ annum|aikido\ credit\ benefit\ each\ trimester|aikido\ credit\ benefits\ each\ trimester|aikido\ credit\ benefit\ per\ trimester|aikido\ credit\ benefits\ per\ trimester|aikido\ credit\ benefit\ every\ academic\ year|aikido\ credit\ benefits\ every\ academic\ year|aikido\ credit\ benefit\ each\ academic\ year|aikido\ credit\ benefits\ each\ academic\ year|claim\ aikido\ credit\ benefit|claim\ aikido\ credit\ benefits|redeem\ aikido\ credit\ benefit|redeem\ aikido\ credit\ benefits|unlock\ aikido\ credit\ benefit|unlock\ aikido\ credit\ benefits|access\ aikido\ credit\ benefit|access\ aikido\ credit\ benefits|explore\ aikido\ credit\ benefit|explore\ aikido\ credit\ benefits|discover\ aikido\ credit\ benefit|discover\ aikido\ credit\ benefits|aikido\ credit\ benefit\ \&\ bonuses|aikido\ credit\ benefits\ \&\ bonuses|aikido\ credit\ benefit\ \+\ bonuses|aikido\ credit\ benefits\ \+\ bonuses|aikido\ credit\ benefit\ \&\ offers|aikido\ credit\ benefits\ \&\ offers|aikido\ credit\ benefit\ \+\ offers|aikido\ credit\ benefits\ \+\ offers|aikido\ credit\ benefit\ \&\ deals|aikido\ credit\ benefits\ \&\ deals|aikido\ credit\ benefit\ \+\ deals|aikido\ credit\ benefits\ \+\ deals|《aikido\ credit\ benefit》|《aikido\ credit\ benefits》|「aikido\ credit\ benefit」|「aikido\ credit\ benefits」|【aikido\ credit\ benefit】|【aikido\ credit\ benefits】|aikido\ credit\ benefit%|aikido\ credit\ benefits%|amazing\ aikido\ credit\ benefit|amazing\ aikido\ credit\ benefits|amazing\ aikido\ credit\ benefit\ program|wonderful\ aikido\ credit\ benefit|wonderful\ aikido\ credit\ benefits|wonderful\ aikido\ credit\ benefit\ program|outstanding\ aikido\ credit\ benefit|outstanding\ aikido\ credit\ benefits|outstanding\ aikido\ credit\ benefit\ program|exceptional\ aikido\ credit\ benefit|exceptional\ aikido\ credit\ benefits|exceptional\ aikido\ credit\ benefit\ program|special\ aikido\ credit\ benefit|special\ aikido\ credit\ benefits|special\ aikido\ credit\ benefit\ program|unique\ aikido\ credit\ benefit|unique\ aikido\ credit\ benefits|unique\ aikido\ credit\ benefit\ program|\$200\ aikido\ credit\ benefit|\$200\ aikido\ credit\ benefits|\$500\ aikido\ credit\ benefit|\$500\ aikido\ credit\ benefits|aikido\ credit\ benefit\ up\ to\ \$500|aikido\ credit\ benefits\ up\ to\ \$500|aikido\ credit\ benefit\ on\ fridays|aikido\ credit\ benefits\ on\ fridays|aikido\ credit\ benefit\ on\ weekends|aikido\ credit\ benefits\ on\ weekends|aikido\ credit\ benefit\ every\ friday|aikido\ credit\ benefit\ each\ friday|aikido\ credit\ benefit\ for\ athletes|aikido\ credit\ benefits\ for\ athletes|aikido\ credit\ benefit\ for\ players|aikido\ credit\ benefits\ for\ players|aikido\ credit\ benefit\ for\ coaches|aikido\ credit\ benefits\ for\ coaches|aikido\ credit\ benefit\ for\ referees|aikido\ credit\ benefits\ for\ referees|aikido\ credit\ benefit\ for\ spectators|aikido\ credit\ benefits\ for\ spectators|aikido\ credit\ benefit\ for\ fans|aikido\ credit\ benefits\ for\ fans|aikido\ credit\ benefit\ for\ supporters|aikido\ credit\ benefits\ for\ supporters|aikido\ credit\ benefit\ field|aikido\ credit\ benefits\ field|aikido\ credit\ benefit\ court|aikido\ credit\ benefits\ court|aikido\ credit\ benefit\ pitch|aikido\ credit\ benefits\ pitch|aikido\ credit\ benefit\ rink|aikido\ credit\ benefits\ rink|aikido\ credit\ benefit\ pool|aikido\ credit\ benefits\ pool|aikido\ credit\ benefit\ track|aikido\ credit\ benefits\ track|aikido\ credit\ benefit\ trail|aikido\ credit\ benefits\ trail|aikido\ credit\ benefit\ beach|aikido\ credit\ benefits\ beach|aikido\ credit\ benefit\ \$5500|aikido\ credit\ benefits\ \$5500|aikido\ credit\ benefit\ worth\ \$5500|aikido\ credit\ benefits\ worth\ \$5500|aikido\ credit\ benefit\ up\ to\ \$5500|aikido\ credit\ benefits\ up\ to\ \$5500|aikido\ credit\ benefit\ \$1025|aikido\ credit\ benefits\ \$1025|aikido\ credit\ benefit\ \$1075|aikido\ credit\ benefits\ \$1075|aikido\ credit\ benefit\ each\ season|aikido\ credit\ benefits\ each\ season|aikido\ credit\ benefit\ per\ season|aikido\ credit\ benefits\ per\ season|aikido\ credit\ benefit\ every\ term|aikido\ credit\ benefits\ every\ term|aikido\ credit\ benefit\ each\ term|aikido\ credit\ benefits\ each\ term|aikido\ credit\ benefit\ per\ term|aikido\ credit\ benefits\ per\ term|join\ aikido\ credit\ benefit|join\ aikido\ credit\ benefits|try\ aikido\ credit\ benefit|try\ aikido\ credit\ benefits|book\ aikido\ credit\ benefit|book\ aikido\ credit\ benefits|reserve\ aikido\ credit\ benefit|reserve\ aikido\ credit\ benefits|schedule\ aikido\ credit\ benefit|schedule\ aikido\ credit\ benefits|attend\ aikido\ credit\ benefit|attend\ aikido\ credit\ benefits|aikido\ credit\ benefit\ \&\ prizes|aikido\ credit\ benefits\ \&\ prizes|aikido\ credit\ benefit\ \+\ prizes|aikido\ credit\ benefits\ \+\ prizes|aikido\ credit\ benefit\ \&\ gifts|aikido\ credit\ benefits\ \&\ gifts|aikido\ credit\ benefit\ \+\ gifts|aikido\ credit\ benefits\ \+\ gifts|aikido\ credit\ benefit\ \&\ treats|aikido\ credit\ benefits\ \&\ treats|aikido\ credit\ benefit\ \+\ treats|aikido\ credit\ benefits\ \+\ treats|〔aikido\ credit\ benefit〕|〔aikido\ credit\ benefits〕|『aikido\ credit\ benefit』|『aikido\ credit\ benefits』|aikido\ credit\ benefit_|aikido\ credit\ benefits_|aikido\ credit\ benefit>|aikido\ credit\ benefits>)[.!)]?$/.test(x));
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
