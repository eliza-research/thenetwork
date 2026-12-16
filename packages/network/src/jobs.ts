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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paleta\ ticket\ benefit|paleta\ ticket\ benefit\ program|paleta\ ticket\ provided\ benefit|paleta\ ticket\ allowance\ benefit|paleta\ ticket\ stipend\ benefit|paleta\ ticket\ coverage\ benefit|paleta\ ticket\ perk\ benefit\ program|paleta\ ticket\ access\ benefit\ program|paleta\ ticket\ benefit\ provided|employee\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ program\ provided|paleta\ ticket\ benefits|paleta\ ticket\ benefit\ included|paleta\ ticket\ benefit\ package|includes\ paleta\ ticket\ benefit|free\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\-program|paleta\-ticket\ benefit\-program|paleta\ ticket\ benefit\ plan|paleta\ ticket\ benefit\ offered|paleta\ ticket\ benefits\ program|paleta\ ticket\-benefit|paleta\-ticket\ benefit|paleta\-ticket\-benefit|paleta\ ticket\-benefit\ program|paleta\ ticket\ benefits\ package|employee\ paleta\ ticket\ benefits|paleta\ ticket\ benefits\ included|paleta\-ticket\ benefits|paleta\ ticket\ benefits\ plan|paleta\ ticket\ benefits\ offered|includes\ paleta\ ticket\ benefits|free\ paleta\ ticket\ benefits|a\ paleta\ ticket\ benefit|the\ paleta\ ticket\ benefit|\(paleta\ ticket\ benefit\)|paleta\ ticket\ benefit\?|paleta\ ticket\ benefit:|paleta\ ticket\ benefits\ program\ provided|paleta–ticket\ benefit|a\ paleta\ ticket\ benefits|the\ paleta\ ticket\ benefits|free\ paleta\ ticket\ benefits\ program|includes\ paleta\ ticket\ benefit\ program|free\ paleta\ ticket\ benefit\ program|paleta\ ticket\ benefit\ available|paleta\ ticket\ benefits\ available|employee\ paleta\ ticket\ benefits\ program|our\ paleta\ ticket\ benefit|with\ paleta\ ticket\ benefit|paleta\ ticket–benefit|paleta\ ticket\ benefit\ for\ employees|paleta\ ticket\ benefits\ for\ employees|paleta\ ticket\ benefit\ for\ all\ employees|paleta\ ticket\ benefits\ for\ all\ employees|paleta\ ticket\ benefit\ for\ staff|paleta\ ticket\ benefits\ for\ staff|paleta\ ticket\ benefit\ for\ all\ staff|paleta\ ticket\ benefits\ for\ all\ staff|paleta—ticket\ benefit|paleta\ ticket—benefit|paleta—ticket\ benefits|paleta\ ticket—benefits|paleta–ticket\ benefits|paleta\ ticket–benefits|paleta\ ticket\-benefits|paleta\-ticket\-benefits|paleta\ ticket\-benefits\ program|paleta\-ticket\ benefits\ program|paleta\-ticket\ benefit\ program|paleta\-ticket\ benefit\ plan|paleta\-ticket\ benefits\ plan|paleta\ ticket\ benefit\ programs|paleta\ ticket\ benefits\ programs|paleta\ ticket\ benefits\-program|paleta–ticket\ benefit\ program|paleta—ticket\ benefit\ program|a\ paleta\ ticket\ benefit\ program|the\ paleta\ ticket\ benefit\ program|a\ paleta\ ticket\ benefits\ program|paleta–ticket–benefit|paleta–ticket–benefits|paleta—ticket—benefit|paleta\ ticket\ benefit\ for\ team|paleta\ ticket\ benefits\ for\ team|paleta\ ticket\ benefit\ for\ the\ team|paleta\ ticket\ benefits\ for\ the\ team|including\ paleta\ ticket\ benefit|including\ paleta\ ticket\ benefits|includes\ a\ paleta\ ticket\ benefit|includes\ the\ paleta\ ticket\ benefit|including\ a\ paleta\ ticket\ benefit|including\ the\ paleta\ ticket\ benefit|your\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ packages|paleta\ ticket\ benefit\ plans|paleta\ ticket\ benefits\ packages|paleta\ ticket\ benefits\ plans|paleta\ ticket\ benefit\ for\ everyone|paleta\ ticket\ benefits\ for\ everyone|paleta\ ticket\ benefit\ for\ members|paleta\ ticket\ benefit\ for\ workers|paleta—ticket—benefits|paleta\ ticket\ benefit\ for\ team\ members|paleta\ ticket\ benefits\ for\ team\ members|paleta\ ticket\ benefit\ for\ colleagues|paleta\ ticket\ benefits\ for\ colleagues|paleta\ ticket\ benefit\ for\ teammates|paleta\ ticket\ benefits\ for\ teammates|paleta\ ticket\ benefits\ for\ workers|paleta\ ticket\ benefit\ for\ all\ workers|paleta\ ticket\ benefit\ for\ personnel|paleta\ ticket\ benefits\ for\ personnel|paleta\ ticket\ benefits\ for\ all\ workers|paleta\ ticket\ benefit\ for\ all\ colleagues|paleta\ ticket\ benefit\ for\ all\ teammates|paleta\ ticket\ benefits\ for\ all\ teammates|paleta\ ticket\ benefit\ for\ all\ personnel|paleta\ ticket\ benefits\ for\ all\ personnel|paleta\ ticket\ benefits\ for\ all\ members|paleta\ ticket\ benefit\ for\ all\ members|paleta\ ticket\ benefit\ program\ for\ employees|paleta\ ticket\ benefits\ program\ for\ employees|paleta\ ticket\ benefit\ plan\ for\ staff|paleta\ ticket\ benefits\ plan\ for\ staff|paleta\ ticket\ benefit\ program\ for\ staff|paleta\ ticket\ benefit\ plan\ for\ employees|paleta\ ticket\ benefits\ program\ for\ staff|paleta\ ticket\ benefits\ plan\ for\ employees|paleta\ ticket\ benefit\ for\ our\ staff|paleta\ ticket\ benefits\ for\ our\ staff|paleta\ ticket\ benefit\ for\ our\ team|paleta\ ticket\ benefits\ for\ our\ team|paleta\ ticket\ benefit\ for\ our\ employees|employee\ paleta\ ticket\ benefit\ program|employee\ paleta\ ticket\ benefit\ plan|employees\ paleta\ ticket\ benefit\ program|staff\ paleta\ ticket\ benefit\ program|monthly\ paleta\ ticket\ benefit|monthly\ paleta\ ticket\ benefits|monthly\ paleta\ ticket\ benefit\ program|monthly\ paleta\ ticket\ benefits\ program|monthly\ paleta\ ticket\ benefit\ plan|monthly\ paleta\ ticket\ benefits\ plan|free\ paleta\ ticket\ benefit\ plan|free\ paleta\ ticket\ benefits\ plan|paleta\ ticket\ benefit\ plan\ provided|paleta\ ticket\ benefits\ plan\ provided|paleta\ ticket\ benefit\ package\ provided|our\ paleta\ ticket\ benefits|paleta\-ticket\ benefit\ for\ staff|paleta\-ticket\ benefits\ for\ staff|paleta\-ticket\ benefit\ for\ employees|paleta\-ticket\ benefit\ for\ team|paleta\-ticket\ benefit\ for\ all\ employees|paleta\-ticket\ benefit\ for\ all\ staff|paleta\ ticket\ benefit\ for\ contractors|paleta\ ticket\ benefits\ for\ contractors|paleta\ ticket\ benefit\ scheme|paleta\ ticket\ benefits\ scheme|a\ paleta\-ticket\-benefit|a\ paleta\-ticket\ benefit|a\ paleta\ ticket\-benefit|the\ paleta\-ticket\-benefit|the\ paleta\-ticket\ benefits|the\ paleta\ ticket\-benefits|the\ paleta\-ticket\-benefits|paleta\-ticket\ benefits\ programs|paleta\-ticket\-benefits\ programs|paleta\ ticket\-benefits\ programs|annual\ paleta\ ticket\ benefit|annual\ paleta\ ticket\ benefits|annual\ paleta\ ticket\ benefit\ program|annual\ paleta\ ticket\ benefit\ plan|paleta\ ticket\ benefit\ for\ interns|paleta\ ticket\ benefits\ for\ interns|paleta\ ticket\ benefit\ program\ for\ interns|generous\ paleta\ ticket\ benefit|generous\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ for\ you|paleta\ ticket\ benefits\ for\ you|with\ a\ paleta\ ticket\ benefit|with\ a\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ program\ for\ team|paleta\ ticket\ benefits\ program\ for\ team|paleta\ ticket\ benefit\ plan\ for\ team|paleta\ ticket\ benefits\ plan\ for\ team|paleta\ ticket\ benefit\ program\ for\ the\ team|paleta\ ticket\ benefit\ plan\ for\ the\ team|paleta\ ticket\ benefit\ program\ for\ our\ team|paleta\ ticket\ benefit\ plan\ for\ our\ team|paleta\ ticket\ benefit\ package\ for\ team|paleta\ ticket\ benefits\ package\ for\ team|paleta\ ticket\ benefit\ programs\ for\ team|paleta\ ticket\ benefit\ plans\ for\ team|paleta\ ticket\ benefit\ for\ new\ hires|paleta\ ticket\ benefits\ for\ new\ hires|paleta\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ paleta\ ticket\ benefit|quarterly\ paleta\ ticket\ benefits|quarterly\ paleta\ ticket\ benefit\ program|quarterly\ paleta\ ticket\ benefit\ plan|paleta\ tickets\ benefit|paleta\ tickets\ benefits|paleta\ ticket\ benefit\ monthly|paleta\ ticket\ benefits\ monthly|wellness\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\.\.\.|paleta\ ticket\ benefit\ program\ for\ all\ employees|paleta\ ticket\ benefit\ plan\ for\ all\ staff|paleta\ ticket\ benefit\ package\ for\ employees|paleta\ ticket\ benefit\ program\ for\ contractors|paleta\ ticket\ benefit\ scheme\ for\ employees|paleta\ ticket\ benefit\ for\ all\ team\ members|paleta\ ticket\ benefit\ available\ for\ employees|paleta\ ticket\ benefit\ included\ for\ staff|paleta\ ticket\ benefit\ stipend|paleta\ ticket\ benefit\ of\ \$100|paleta\ ticket\ benefits\ program\ for\ all\ employees|paleta\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ paleta\ ticket\ benefit|free\ monthly\ paleta\ ticket\ benefits|monthly\ free\ paleta\ ticket\ benefit|free\ weekly\ paleta\ ticket\ benefit|free\ annual\ paleta\ ticket\ benefit|free\ quarterly\ paleta\ ticket\ benefit|weekly\ paleta\ ticket\ benefit|weekly\ paleta\ ticket\ benefits|daily\ paleta\ ticket\ benefit|daily\ paleta\ ticket\ benefits|generous\ paleta\ ticket\ benefit\ program|generous\ paleta\ ticket\ benefits\ program|generous\ paleta\ ticket\ benefit\ plan|generous\ paleta\ ticket\ benefit\ package|monthly\ paleta\ ticket\ benefit\ package|monthly\ paleta\ ticket\ benefits\ package|annual\ paleta\ ticket\ benefit\ package|quarterly\ paleta\ ticket\ benefit\ package|weekly\ paleta\ ticket\ benefit\ package|monthly\ paleta\ ticket\ stipend\ benefit|paleta\ ticket\ benefit\ entitlement|paleta\ ticket\ benefits\ entitlement|paleta\ ticket\ benefit\ offer|paleta\ ticket\ benefits\ offer|paleta\ ticket\ benefit\ perk|paleta\ ticket\ benefits\ perk|paleta\ ticket\ benefit\ available\ for\ staff|paleta\ ticket\ benefit\ \(included\)|paleta\ ticket\ benefits\ \(included\)|free\ paleta\ ticket\ benefit\ for\ staff|free\ paleta\ ticket\ benefits\ for\ staff|free\ paleta\ ticket\ benefit\ for\ employees|free\ paleta\ ticket\ benefits\ for\ employees|free\ paleta\ ticket\ benefit\ for\ team|free\ paleta\ ticket\ benefit\ for\ all\ staff|free\ paleta\ ticket\ benefit\ for\ our\ staff|free\ paleta\ ticket\ benefit\ for\ our\ team|our\ paleta\ ticket\ benefit\ program|our\ paleta\ ticket\ benefits\ program|our\ paleta\ ticket\ benefit\ plan|our\ paleta\ ticket\ benefits\ plan|our\ paleta\ ticket\ benefit\ package|our\ paleta\ ticket\ benefits\ package|your\ paleta\ ticket\ benefit\ program|your\ paleta\ ticket\ benefit\ plan|paleta\ ticket\ benefit\ for\ remote\ staff|paleta\ ticket\ benefits\ for\ remote\ staff|paleta\ ticket\ benefit\ for\ remote\ employees|paleta\ ticket\ benefits\ for\ remote\ employees|paleta\ ticket\ benefit\ for\ remote\ team|paleta\ ticket\ benefit\ for\ remote\ workers|paleta\ ticket\ benefit\ for\ remote\ team\ members|remote\ paleta\ ticket\ benefit|remote\ paleta\ ticket\ benefits|remote\ paleta\ ticket\ benefit\ program|paleta\ ticket\ benefit\ for\ hybrid\ staff|paleta\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ for\ on\-site\ staff|staff\ paleta\ ticket\ benefit|staff\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ schemes|paleta\ ticket\ benefits\ schemes|paleta\ ticket\ benefit\ of\ \$50|paleta\ ticket\ benefits\ of\ \$50|paleta\ ticket\ benefit\ of\ \$25|paleta\ ticket\ benefit\ of\ \$200|monthly\ free\ paleta\ ticket\ benefits|free\ monthly\ paleta\ ticket\ benefit\ program|with\ paleta\ ticket\ benefits|with\ the\ paleta\ ticket\ benefit|with\ the\ paleta\ ticket\ benefits|our\ paleta\ ticket\ benefit\ for\ staff|our\ paleta\ ticket\ benefits\ for\ staff|our\ paleta\ ticket\ benefit\ for\ employees|our\ paleta\ ticket\ benefit\ for\ team|your\ paleta\ ticket\ benefit\ for\ staff|paleta\ ticket\ benefits\ provided|paleta\ ticket\ benefit\ provided\ for\ staff|weekly\ paleta\ ticket\ benefit\ program|weekly\ paleta\ ticket\ benefits\ program|weekly\ paleta\ ticket\ benefit\ plan|daily\ paleta\ ticket\ benefit\ program|paleta\ ticket\ benefit\ for\ part\-timers|paleta\ ticket\ benefits\ for\ part\-timers|paleta\ ticket\ benefit\ for\ part\-time\ staff|paleta\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ paleta\ ticket\ benefit|complimentary\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ for\ vendors|paleta\ ticket\ benefits\ for\ vendors|paleta\ ticket\ benefit\ onsite|paleta\ ticket\ benefits\ onsite|paleta\ ticket\ benefit\ on\-site|paleta\ ticket\ benefit\ for\ seasonal\ staff|paleta\ ticket\ benefits\ for\ seasonal\ staff|paleta\ ticket\ benefit\ for\ temporary\ staff|paleta\ ticket\ benefits\ for\ temporary\ staff|paleta\ ticket\ benefit\ for\ contract\ staff|paleta\ ticket\ benefits\ for\ contract\ staff|paleta\ ticket\ benefits\ for\ on\-site\ staff|paleta\ ticket\ benefits\ for\ on\-site\ employees|paleta\ ticket\ benefits\ for\ hybrid\ staff|paleta\ ticket\ benefits\ for\ hybrid\ employees|paleta\ ticket\ benefit\ for\ hybrid\ team|paleta\ ticket\ benefits\ for\ hybrid\ team|paleta\ ticket\ benefits\ for\ remote\ workers|paleta\ ticket\ benefit\ for\ on\-site\ team|paleta\ ticket\ benefits\ for\ on\-site\ team|paleta\ ticket\ benefit\ for\ on\-site\ workers|paleta\ ticket\ benefits\ for\ on\-site\ workers|paleta\ ticket\ benefit\ included\ for\ everyone|paleta\ ticket\ benefits\ included\ for\ everyone|paleta\ ticket\ benefit\ \(free\)|paleta\ ticket\ benefits\ \(free\)|paleta\ ticket\ benefit\ for\ seasonal\ employees|paleta\ ticket\ benefit\ for\ temporary\ employees|seasonal\ paleta\ ticket\ benefit|temporary\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ for\ seasonal\ workers|paleta\ ticket\ benefits\ for\ seasonal\ workers|paleta\ ticket\ benefit\ for\ contract\ workers|paleta\ ticket\ benefits\ for\ contract\ workers|paleta\ ticket\ benefit\ for\ hybrid\ workers|paleta\ ticket\ benefits\ for\ hybrid\ workers|paleta\ ticket\ benefit\ options|paleta\ ticket\ benefits\ options|paleta\ ticket\ benefit\ option|paleta\ ticket\ benefit\ for\ volunteers|paleta\ ticket\ benefits\ for\ volunteers|paleta\ ticket\ benefits\?|paleta\ ticket\ benefits:|paleta\ ticket\ benefits\.|paleta\ ticket\ benefits!|paleta\ ticket\ benefits\)|paleta\ ticket\ benefit\ included\ for\ all|employees\ paleta\ ticket\ benefit|employees\ paleta\ ticket\ benefits|a\ paleta\ ticket\ benefit\ for\ employees|a\ paleta\ ticket\ benefit\ for\ staff|the\ paleta\ ticket\ benefit\ for\ employees|the\ paleta\ ticket\ benefit\ for\ staff|paleta\ ticket\ benefit\ for\ the\ whole\ team|paleta\ ticket\ benefits\ for\ the\ whole\ team|paleta\ ticket\ benefit\ for\ everybody|paleta\ ticket\ benefits\ for\ everybody|paid\ paleta\ ticket\ benefit|paid\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ reimbursement|paleta\ ticket\ benefits\ reimbursement|paleta\ ticket\ benefit\ for\ new\ staff|paleta\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ paleta\ ticket\ benefit|includes\ generous\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ for\ new\ employees|paleta\ ticket\ benefits\ for\ new\ employees|paleta\ ticket\ benefit\ for\ all|paleta\ ticket\ benefits\ for\ all|paleta\ ticket\ benefit\ for\ the\ staff|paleta\ ticket\ benefits\ for\ the\ staff|paleta\ ticket\ benefit\ for\ the\ employees|paleta\ ticket\ benefits\ for\ the\ employees|paleta\ ticket\ benefit\ for\ people|paleta\ ticket\ benefits\ for\ people|paleta\ ticket\ benefit\ for\ the\ office|paleta\ ticket\ benefits\ for\ the\ office|offers\ paleta\ ticket\ benefit|offers\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ at\ no\ cost|paleta\ ticket\ benefits\ at\ no\ cost|paleta\ ticket\ benefit\ annually|paleta\ ticket\ benefits\ annually|paleta\ ticket\ benefit\ yearly|paleta\ ticket\ benefits\ yearly|paleta\ ticket\ benefit\ for\ staff\ members|paleta\ ticket\ benefits\ for\ staff\ members|paleta\ ticket\ benefit\ of\ \$75|paleta\ ticket\ benefit\ of\ \$150|paleta\ ticket\ benefit\ of\ \$1000|yearly\ paleta\ ticket\ benefit|yearly\ paleta\ ticket\ benefits|we\ offer\ a\ paleta\ ticket\ benefit|we\ offer\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ applies|paleta\ ticket\ benefits\ apply|paleta\ ticket\ benefit\ eligibility|paleta\ ticket\ benefits\ eligibility|paleta\ ticket\ benefit\ for\ freelancers|paleta\ ticket\ benefits\ for\ freelancers|paleta\ ticket\ benefit\ for\ gig\ workers|paleta\ ticket\ benefit\ for\ shift\ workers|paleta\ ticket\ benefit\ for\ night\ staff|paleta\ ticket\ benefit\ for\ weekend\ staff|paleta\ ticket\ benefit\ for\ hourly\ staff|paleta\ ticket\ benefit\ for\ managers|paleta\ ticket\ benefit\ for\ directors|paleta\ ticket\ benefit\ for\ drivers|paleta\ ticket\ benefit\ for\ nurses|paleta\ ticket\ benefit\ for\ trainees|paleta\ ticket\ benefit\ for\ part\-time\ workers|paleta\ ticket\ benefits\ for\ part\-time\ workers|paleta\ ticket\ benefit\ for\ full\-time\ workers|paleta\ ticket\ benefits\ for\ full\-time\ workers|paleta\ ticket\ benefit\ for\ our\ contractors|paleta\ ticket\ benefits\ for\ our\ contractors|paleta\ ticket\ benefit\ of\ \$250|paleta\ ticket\ benefit\ of\ \$300|paleta\ ticket\ benefit\ worth\ \$100|paleta\ ticket\ benefit\ worth\ \$500|paleta\ ticket\ benefit\ up\ to\ \$100|paleta\ ticket\ benefits\ up\ to\ \$100|paleta\ ticket\ benefit\ \(monthly\)|paleta\ ticket\ benefits\ \(monthly\)|paleta\ ticket\ benefit\ \(remote\)|paleta\ ticket\ benefit\ \(for\ employees\)|paleta\ ticket\ benefit\ subsidy|paleta\ ticket\ benefit\ discount|paleta\ ticket\ benefit\ voucher|subsidized\ paleta\ ticket\ benefit|subsidized\ paleta\ ticket\ benefits|company\ paleta\ ticket\ benefit|company\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ –\ program|paleta\ ticket\ benefit\ –\ included|paleta\ ticket\ benefit!!|paleta\ ticket\ benefits!!|paleta\ ticket\ benefit!\?|paleta\ ticket\ benefit\ for\ students|paleta\ ticket\ benefits\ for\ students|paleta\ ticket\ benefit\ for\ learners|paleta\ ticket\ benefits\ for\ learners|paleta\ ticket\ benefit\ for\ pupils|paleta\ ticket\ benefit\ for\ teachers|paleta\ ticket\ benefit\ for\ parents|paleta\ ticket\ benefit\ for\ graduates|paleta\ ticket\ benefit\ for\ alumni|paleta\ ticket\ benefit\ for\ a\ student|student\ paleta\ ticket\ benefit|student\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ credit|paleta\ ticket\ benefits\ credit|paleta\ ticket\ benefit\ credits|paleta\ ticket\ benefit\ worth\ \$250|paleta\ ticket\ benefits\ worth\ \$250|paleta\ ticket\ benefit\ worth\ \$50|paleta\ ticket\ benefit\ worth\ \$200|paleta\ ticket\ benefit\ worth\ \$75|paleta\ ticket\ benefit\ worth\ \$150|paleta\ ticket\ benefit\ of\ \$500|paleta\ ticket\ benefits\ of\ \$500|paleta\ ticket\ benefit\ up\ to\ \$250|paleta\ ticket\ benefits\ up\ to\ \$250|paleta\ ticket\ benefit\ allowance|paleta\ ticket\ benefits\ allowance|paleta\ ticket\ benefit\ cashback|paleta\ ticket\ benefit\ rebate|paleta\ ticket\ benefit\ refund|paleta\ ticket\ benefit\-programs|paleta\ ticket\ benefits\-programs|paleta\ ticket\ benefit\-plans|paleta\ ticket\ benefit\-packages|paleta\ ticket\ benefit–program|paleta\ ticket\ benefit–programs|paleta\ ticket\ benefit–plan|paleta\ ticket\ benefit–plans|paleta\ ticket\ benefit–package|paleta\ ticket\ benefit–packages|paleta\ ticket\ benefits–program|paleta\ ticket\ benefits–programs|paleta\ ticket\ benefit—program|paleta\ ticket\ benefit—programs|paleta\ ticket\ benefit—plan|paleta\ ticket\ benefit—package|paleta\ ticket\ benefit\ \(staff\)|paleta\ ticket\ benefits\ \(staff\)|paleta\ ticket\ benefit\ \(employees\)|paleta\ ticket\ benefit\ \(team\)|paleta\ ticket\ benefit\ \(all\ staff\)|paleta\ ticket\ benefit\ \(everyone\)|paleta\ ticket\ benefit\ \(for\ staff\)|no\ paleta\ ticket\ benefit|no\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ policy|paleta\ ticket\ benefits\ policy|paleta\ ticket\ benefit\ policies|paleta\ ticket\ benefits–plan|paleta\ ticket\ benefits–plans|paleta\ ticket\ benefits–package|paleta\ ticket\ benefits–packages|paleta\ ticket\ benefits—program|paleta\ ticket\ benefits—programs|paleta\ ticket\ benefits—plan|paleta\ ticket\ benefits—plans|paleta\ ticket\ benefits—package|paleta\ ticket\ benefits—packages|paleta\ ticket\ benefit—plans|paleta\ ticket\ benefit—packages|paleta\ ticket\ benefit\-perk|paleta\ ticket\ benefit\-perks|paleta\ ticket\ benefits\-perk|paleta\ ticket\ benefit\-scheme|paleta\ ticket\ benefit\-schemes|paleta\ ticket\ benefit\-option|paleta\ ticket\ benefit\-options|paleta\ ticket\ benefit\-policy|paleta\ ticket\ benefit\-policies|paleta\ ticket\ benefit\-entitlement|paleta\ ticket\ benefit\-reimbursement|paleta\ ticket\ benefit\-stipend|paleta\ ticket\ benefit\-allowance|a\ paleta\ ticket\ benefit\ plan|a\ paleta\ ticket\ benefit\ plans|a\ paleta\ ticket\ benefit\ package|a\ paleta\ ticket\ benefit\ packages|a\ paleta\ ticket\ benefits\ plan|a\ paleta\ ticket\ benefits\ package|a\ paleta\ ticket\ benefit\ perk|a\ paleta\ ticket\ benefit\ scheme|a\ paleta\ ticket\ benefit\ policy|the\ paleta\ ticket\ benefit\ plan|the\ paleta\ ticket\ benefit\ package|the\ paleta\ ticket\ benefits\ plan|the\ paleta\ ticket\ benefits\ package|the\ paleta\ ticket\ benefit\ perk|the\ paleta\ ticket\ benefit\ scheme|paleta\ ticket\ benefit\ today|paleta\ ticket\ benefits\ today|paleta\ ticket\ benefit\ now|paleta\ ticket\ benefits\ now|paleta\ ticket\ benefit\ plan\ today|paleta\ ticket\ benefit\ program\ today|paleta\ ticket\ benefit\ of\ \$400|paleta\ ticket\ benefits\ of\ \$400|paleta\ ticket\ benefit\ worth\ \$400|paleta\ ticket\ benefits\ worth\ \$400|paleta\ ticket\ benefit\ up\ to\ \$400|paleta\ ticket\ benefits\ up\ to\ \$400|paleta\ ticket\ benefit\ of\ \$600|paleta\ ticket\ benefits\ of\ \$600|paleta\ ticket\ benefit\ worth\ \$600|paleta\ ticket\ benefits\ worth\ \$600|paleta\ ticket\ benefit\ up\ to\ \$600|paleta\ ticket\ benefits\ up\ to\ \$600|paleta\ ticket\ benefit\ of\ \$800|paleta\ ticket\ benefits\ of\ \$800|paleta\ ticket\ benefit\ worth\ \$800|paleta\ ticket\ benefits\ worth\ \$800|paleta\ ticket\ benefit\ up\ to\ \$800|paleta\ ticket\ benefits\ up\ to\ \$800|paleta\ ticket\ benefit\ for\ dads|paleta\ ticket\ benefits\ for\ dads|paleta\ ticket\ benefit\ for\ fathers|paleta\ ticket\ benefits\ for\ fathers|paleta\ ticket\ benefits\ for\ parents|paleta\ ticket\ benefit\ for\ crew|paleta\ ticket\ benefits\ for\ crew|paleta\ ticket\ benefit\ for\ aides|paleta\ ticket\ benefits\ for\ aides|paleta\ ticket\ benefit\ for\ temps|paleta\ ticket\ benefits\ for\ temps|paleta\ ticket\ benefit\ for\ helpers|paleta\ ticket\ benefits\ for\ helpers|paleta\ ticket\ benefit\ for\ apprentices|paleta\ ticket\ benefits\ for\ apprentices|paleta\ ticket\ benefit\ for\ applicants|paleta\ ticket\ benefits\ for\ applicants|paleta\ ticket\ benefit\ for\ candidates|paleta\ ticket\ benefits\ for\ candidates|paleta\ ticket\ benefit\ for\ executives|paleta\ ticket\ benefits\ for\ executives|paleta\ ticket\ benefit\ bonus|paleta\ ticket\ benefits\ bonus|paleta\ ticket\ benefit\ grant|paleta\ ticket\ benefits\ grant|paleta\ ticket\ benefit\ points|paleta\ ticket\ benefits\ points|paleta\ ticket\ benefit\ reward|paleta\ ticket\ benefits\ reward|paleta\ ticket\ benefit\ coverage|paleta\ ticket\ benefits\ coverage|paleta\ ticket\ benefit\ fund|paleta\ ticket\ benefits\ fund|paleta\ ticket\ benefit\ support|paleta\ ticket\ benefits\ support|additional\ paleta\ ticket\ benefit|additional\ paleta\ ticket\ benefits|extra\ paleta\ ticket\ benefit|extra\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ \$400|paleta\ ticket\ benefits\ \$400|paleta\ ticket\ benefit\ \$600|paleta\ ticket\ benefits\ \$600|paleta\ ticket\ benefit\ \$800|paleta\ ticket\ benefits\ \$800|paleta\ ticket\ benefit\ \$900|paleta\ ticket\ benefits\ \$900|paleta\ ticket\ benefit\ of\ \$900|paleta\ ticket\ benefits\ of\ \$900|paleta\ ticket\ benefit\ worth\ \$900|paleta\ ticket\ benefits\ worth\ \$900|paleta\ ticket\ benefit\ up\ to\ \$900|paleta\ ticket\ benefits\ up\ to\ \$900|paleta\ ticket\ benefit\ for\ moms|paleta\ ticket\ benefits\ for\ moms|paleta\ ticket\ benefit\ for\ mothers|paleta\ ticket\ benefits\ for\ mothers|paleta\ ticket\ benefit\ for\ kids|paleta\ ticket\ benefits\ for\ kids|paleta\ ticket\ benefit\ for\ children|paleta\ ticket\ benefits\ for\ children|paleta\ ticket\ benefit\ for\ seniors|paleta\ ticket\ benefits\ for\ seniors|paleta\ ticket\ benefit\ for\ retirees|paleta\ ticket\ benefits\ for\ retirees|paleta\ ticket\ benefit\ for\ veterans|paleta\ ticket\ benefits\ for\ veterans|paleta\ ticket\ benefit\ for\ spouses|paleta\ ticket\ benefits\ for\ spouses|paleta\ ticket\ benefit\ for\ partners|paleta\ ticket\ benefits\ for\ partners|paleta\ ticket\ benefit\ for\ families|paleta\ ticket\ benefits\ for\ families|paleta\ ticket\ benefit\ for\ dependents|paleta\ ticket\ benefits\ for\ dependents|paleta\ ticket\ benefit\ card|paleta\ ticket\ benefits\ card|paleta\ ticket\ benefit\ pass|paleta\ ticket\ benefits\ pass|paleta\ ticket\ benefit\ access|paleta\ ticket\ benefits\ access|paleta\ ticket\ benefit\ entry|paleta\ ticket\ benefits\ entry|paleta\ ticket\ benefit\ \$1000|paleta\ ticket\ benefits\ \$1000|paleta\ ticket\ benefit\ worth\ \$1000|paleta\ ticket\ benefits\ worth\ \$1000|paleta\ ticket\ benefit\ up\ to\ \$1000|paleta\ ticket\ benefits\ up\ to\ \$1000|paleta\ ticket\ benefit\ \$125|paleta\ ticket\ benefits\ \$125|paleta\ ticket\ benefit\ \$175|paleta\ ticket\ benefits\ \$175|paleta\ ticket\ benefit\ for\ grandparents|paleta\ ticket\ benefits\ for\ grandparents|paleta\ ticket\ benefit\ for\ toddlers|paleta\ ticket\ benefits\ for\ toddlers|paleta\ ticket\ benefit\ for\ infants|paleta\ ticket\ benefits\ for\ infants|paleta\ ticket\ benefit\ for\ babies|paleta\ ticket\ benefits\ for\ babies|paleta\ ticket\ benefit\ for\ teens|paleta\ ticket\ benefits\ for\ teens|paleta\ ticket\ benefit\ for\ teenagers|paleta\ ticket\ benefits\ for\ teenagers|paleta\ ticket\ benefit\ for\ adults|paleta\ ticket\ benefits\ for\ adults|paleta\ ticket\ benefit\ for\ women|paleta\ ticket\ benefits\ for\ women|paleta\ ticket\ benefit\ for\ men|paleta\ ticket\ benefits\ for\ men|paleta\ ticket\ benefit\ for\ girls|paleta\ ticket\ benefits\ for\ girls|paleta\ ticket\ benefit\ for\ boys|paleta\ ticket\ benefits\ for\ boys|paleta\ ticket\ benefit\ ticket|paleta\ ticket\ benefits\ ticket|paleta\ ticket\ benefits\ voucher|paleta\ ticket\ benefit\ membership|paleta\ ticket\ benefits\ membership|paleta\ ticket\ benefit\ subscription|paleta\ ticket\ benefits\ subscription|paleta\ ticket\ benefit\ \$1500|paleta\ ticket\ benefits\ \$1500|paleta\ ticket\ benefit\ worth\ \$1500|paleta\ ticket\ benefits\ worth\ \$1500|paleta\ ticket\ benefit\ up\ to\ \$1500|paleta\ ticket\ benefits\ up\ to\ \$1500|paleta\ ticket\ benefit\ \$225|paleta\ ticket\ benefits\ \$225|paleta\ ticket\ benefit\ \$275|paleta\ ticket\ benefits\ \$275|paleta\ ticket\ benefit\ is\ included|paleta\ ticket\ benefits\ are\ included|paleta\ ticket\ benefit\ is\ provided|paleta\ ticket\ benefits\ are\ provided|paleta\ ticket\ benefit\ \-\ included|paleta\ ticket\ benefits\ \-\ included|paleta\ ticket\ benefit\ \-\ provided|paleta\ ticket\ benefits\ \-\ provided|a\ monthly\ paleta\ ticket\ benefit|a\ monthly\ paleta\ ticket\ benefits|the\ monthly\ paleta\ ticket\ benefit|paleta\ ticket\ benefit\ per\ month|paleta\ ticket\ benefits\ per\ month|paleta\ ticket\ benefit\ per\ year|paleta\ ticket\ benefits\ per\ year|paleta\ ticket\ benefit\ \(worth\ \$100\)|paleta\ ticket\ benefits\ \(worth\ \$100\)|paleta\ ticket\ benefit\ \&\ more|paleta\ ticket\ benefits\ \&\ more|paleta\ ticket\ benefit\ from\ day\ one|paleta\ ticket\ benefits\ from\ day\ one|paleta\ ticket\ benefit\ for\ every\ employee|paleta\ ticket\ benefits\ for\ every\ employee|paleta\ ticket\ benefit\ for\ each\ employee|paleta\ ticket\ benefits\ for\ each\ employee|paleta\ ticket\ benefit\ for\ every\ worker|paleta\ ticket\ benefits\ for\ every\ worker|paleta\ ticket\ benefit\ for\ each\ worker|paleta\ ticket\ benefits\ for\ each\ worker|paleta\ ticket\ benefit\ for\ employee|paleta\ ticket\ benefits\ for\ employee|paleta\ ticket\ benefit\ for\ worker|paleta\ ticket\ benefits\ for\ worker|paleta\ ticket\ benefit\ for\ all\ the\ staff|paleta\ ticket\ benefits\ for\ all\ the\ staff|paleta\ ticket\ benefit\ for\ all\ the\ employees|paleta\ ticket\ benefits\ for\ all\ the\ employees|paleta\ ticket\ benefit\ perks|paleta\ ticket\ benefits\ perks|paleta\ ticket\ benefit\ weekly|paleta\ ticket\ benefits\ weekly|paleta\ ticket\ benefit\ \$700|paleta\ ticket\ benefits\ \$700|paleta\ ticket\ benefit\ \$500|paleta\ ticket\ benefits\ \$500|paleta\ ticket\ benefit\ worth\ \$950|paleta\ ticket\ benefits\ worth\ \$950|paleta\ ticket\ benefit\ worth\ \$700|paleta\ ticket\ benefits\ worth\ \$700|paleta\ ticket\ benefit\ up\ to\ \$700|paleta\ ticket\ benefits\ up\ to\ \$700|paleta\ ticket\ benefit\ for\ sons|paleta\ ticket\ benefits\ for\ sons|paleta\ ticket\ benefit\ for\ daughters|paleta\ ticket\ benefits\ for\ daughters|paleta\ ticket\ benefit\ for\ siblings|paleta\ ticket\ benefits\ for\ siblings|paleta\ ticket\ benefit\ for\ brothers|paleta\ ticket\ benefits\ for\ brothers|paleta\ ticket\ benefit\ for\ sisters|paleta\ ticket\ benefits\ for\ sisters|paleta\ ticket\ benefit\ for\ husbands|paleta\ ticket\ benefits\ for\ husbands|paleta\ ticket\ benefit\ for\ wives|paleta\ ticket\ benefits\ for\ wives|paleta\ ticket\ benefit\ for\ grandchildren|paleta\ ticket\ benefits\ for\ grandchildren|paleta\ ticket\ benefit\ for\ nieces|paleta\ ticket\ benefits\ for\ nieces|paleta\ ticket\ benefit\ for\ nephews|paleta\ ticket\ benefits\ for\ nephews|paleta\ ticket\ benefit\ for\ uncles|paleta\ ticket\ benefits\ for\ uncles|paleta\ ticket\ benefit\ for\ aunts|paleta\ ticket\ benefits\ for\ aunts|paleta\ ticket\ benefit\ for\ cousins|paleta\ ticket\ benefits\ for\ cousins|paleta\ ticket\ benefit\ wallet|paleta\ ticket\ benefits\ wallet|paleta\ ticket\ benefit\ gift|paleta\ ticket\ benefits\ gift|paleta\ ticket\ benefit\ coupon|paleta\ ticket\ benefits\ coupon|paleta\ ticket\ benefit\ deal|paleta\ ticket\ benefits\ deal|paleta\ ticket\ benefit\ credit\ card|paleta\ ticket\ benefits\ credit\ card|paleta\ ticket\ benefit\ gift\ card|paleta\ ticket\ benefits\ gift\ card|paleta\ ticket\ benefit\ \$2000|paleta\ ticket\ benefits\ \$2000|paleta\ ticket\ benefit\ worth\ \$2000|paleta\ ticket\ benefits\ worth\ \$2000|paleta\ ticket\ benefit\ up\ to\ \$2000|paleta\ ticket\ benefits\ up\ to\ \$2000|paleta\ ticket\ benefit\ \$325|paleta\ ticket\ benefits\ \$325|paleta\ ticket\ benefit\ \$375|paleta\ ticket\ benefits\ \$375|paleta\ ticket\ benefit…|paleta\ ticket\ benefits…|paleta\ ticket\ benefit\ …|paleta\ ticket\ benefits\ …|paleta\ ticket\ benefit\-|paleta\ ticket\ benefits\-|paleta\ ticket\ benefit\ \-|paleta\ ticket\ benefits\ \-|paleta\ ticket\ benefit–|paleta\ ticket\ benefits–|paleta\ ticket\ benefit—|paleta\ ticket\ benefits—|paleta\ ticket\ benefit\ wallet\ for\ employees|paleta\ ticket\ benefits\ wallet\ for\ employees|paleta\ ticket\ benefit\ wallet\ for\ staff|paleta\ ticket\ benefits\ wallet\ for\ staff|paleta\ ticket\ benefit\ for\ in\-laws|paleta\ ticket\ benefits\ for\ in\-laws|paleta\ ticket\ benefit\ for\ stepchildren|paleta\ ticket\ benefits\ for\ stepchildren|paleta\ ticket\ benefit\ for\ stepkids|paleta\ ticket\ benefits\ for\ stepkids|paleta\ ticket\ benefit\ for\ foster\ children|paleta\ ticket\ benefits\ for\ foster\ children|paleta\ ticket\ benefit\ for\ adopted\ children|paleta\ ticket\ benefits\ for\ adopted\ children|paleta\ ticket\ benefit\ for\ godchildren|paleta\ ticket\ benefits\ for\ godchildren|paleta\ ticket\ benefit\ for\ grandsons|paleta\ ticket\ benefits\ for\ grandsons|paleta\ ticket\ benefit\ for\ granddaughters|paleta\ ticket\ benefits\ for\ granddaughters|paleta\ ticket\ benefit\ for\ great\-grandchildren|paleta\ ticket\ benefits\ for\ great\-grandchildren|paleta\ ticket\ benefit\ for\ parents\-in\-law|paleta\ ticket\ benefits\ for\ parents\-in\-law|paleta\ ticket\ benefit\ for\ mothers\-in\-law|paleta\ ticket\ benefits\ for\ mothers\-in\-law|paleta\ ticket\ benefit\ for\ fathers\-in\-law|paleta\ ticket\ benefits\ for\ fathers\-in\-law|paleta\ ticket\ benefit\ for\ sisters\-in\-law|paleta\ ticket\ benefits\ for\ sisters\-in\-law|paleta\ ticket\ benefit\ for\ brothers\-in\-law|paleta\ ticket\ benefits\ for\ brothers\-in\-law|paleta\ ticket\ benefit\ check|paleta\ ticket\ benefits\ check|paleta\ ticket\ benefit\ payout|paleta\ ticket\ benefits\ payout|paleta\ ticket\ benefit\ app|paleta\ ticket\ benefits\ app|paleta\ ticket\ benefit\ portal|paleta\ ticket\ benefits\ portal|paleta\ ticket\ benefit\ account|paleta\ ticket\ benefits\ account|paleta\ ticket\ benefit\ balance|paleta\ ticket\ benefits\ balance|paleta\ ticket\ benefit\ \$2500|paleta\ ticket\ benefits\ \$2500|paleta\ ticket\ benefit\ worth\ \$2500|paleta\ ticket\ benefits\ worth\ \$2500|paleta\ ticket\ benefit\ up\ to\ \$2500|paleta\ ticket\ benefits\ up\ to\ \$2500|paleta\ ticket\ benefit\ \$100|paleta\ ticket\ benefits\ \$100|paleta\ ticket\ benefit\ \$425|paleta\ ticket\ benefits\ \$425|paleta\ ticket\ benefit\ \$475|paleta\ ticket\ benefits\ \$475|paleta\ ticket\ benefit\ each\ month|paleta\ ticket\ benefits\ each\ month|paleta\ ticket\ benefit\ every\ month|paleta\ ticket\ benefits\ every\ month|paleta\ ticket\ benefit\ each\ year|paleta\ ticket\ benefits\ each\ year|paleta\ ticket\ benefit\ every\ year|paleta\ ticket\ benefits\ every\ year|paleta\ ticket\ benefit\ each\ week|paleta\ ticket\ benefits\ each\ week|paleta\ ticket\ benefit\ every\ week|paleta\ ticket\ benefits\ every\ week|paleta\ ticket\ benefit\ each\ day|paleta\ ticket\ benefits\ each\ day|paleta\ ticket\ benefit\ every\ day|paleta\ ticket\ benefits\ every\ day|paleta\ ticket\ benefit\ per\ week|paleta\ ticket\ benefits\ per\ week|paleta\ ticket\ benefit\ per\ day|paleta\ ticket\ benefits\ per\ day|paleta\ ticket\ benefit;|paleta\ ticket\ benefits;|paleta\ ticket\ benefit,|paleta\ ticket\ benefits,|paleta\ ticket\ benefit\ check\ for\ employees|paleta\ ticket\ benefits\ check\ for\ employees|paleta\ ticket\ benefit\ account\ for\ staff|paleta\ ticket\ benefits\ account\ for\ staff|free\ paleta\ ticket\ benefits\ for\ all\ staff|free\ paleta\ ticket\ benefit\ for\ all\ employees|free\ paleta\ ticket\ benefits\ for\ all\ employees|free\ paleta\ ticket\ benefits\ for\ team|free\ paleta\ ticket\ benefit\ for\ volunteers|free\ paleta\ ticket\ benefits\ for\ volunteers|free\ paleta\ ticket\ benefit\ for\ workers|free\ paleta\ ticket\ benefits\ for\ workers|free\ paleta\ ticket\ benefit\ for\ everyone|free\ paleta\ ticket\ benefits\ for\ everyone|free\ paleta\ ticket\ benefit\ for\ team\ members|free\ paleta\ ticket\ benefits\ for\ team\ members|free\ paleta\ ticket\ benefit\ for\ colleagues|free\ paleta\ ticket\ benefits\ for\ colleagues|includes\ paleta\ ticket\ benefit\ for\ staff|includes\ paleta\ ticket\ benefits\ for\ staff|includes\ paleta\ ticket\ benefit\ for\ employees|includes\ paleta\ ticket\ benefits\ for\ employees|includes\ paleta\ ticket\ benefit\ for\ all\ staff|includes\ paleta\ ticket\ benefits\ for\ all\ staff|includes\ paleta\ ticket\ benefit\ for\ all\ employees|includes\ paleta\ ticket\ benefits\ for\ all\ employees|includes\ paleta\ ticket\ benefit\ for\ team|includes\ paleta\ ticket\ benefits\ for\ team|includes\ paleta\ ticket\ benefit\ for\ volunteers|includes\ paleta\ ticket\ benefits\ for\ volunteers|includes\ paleta\ ticket\ benefit\ for\ workers|includes\ paleta\ ticket\ benefits\ for\ workers|includes\ paleta\ ticket\ benefit\ for\ everyone|includes\ paleta\ ticket\ benefits\ for\ everyone|includes\ paleta\ ticket\ benefit\ for\ team\ members|includes\ paleta\ ticket\ benefits\ for\ team\ members|includes\ paleta\ ticket\ benefit\ for\ colleagues|includes\ paleta\ ticket\ benefits\ for\ colleagues|with\ paleta\ ticket\ benefit\ for\ staff|with\ paleta\ ticket\ benefits\ for\ staff|with\ paleta\ ticket\ benefit\ for\ employees|with\ paleta\ ticket\ benefits\ for\ employees|with\ paleta\ ticket\ benefit\ for\ all\ staff|with\ paleta\ ticket\ benefits\ for\ all\ staff|with\ paleta\ ticket\ benefit\ for\ all\ employees|with\ paleta\ ticket\ benefits\ for\ all\ employees|with\ paleta\ ticket\ benefit\ for\ team|with\ paleta\ ticket\ benefits\ for\ team|with\ paleta\ ticket\ benefit\ for\ volunteers|with\ paleta\ ticket\ benefits\ for\ volunteers|with\ paleta\ ticket\ benefit\ for\ workers|with\ paleta\ ticket\ benefits\ for\ workers|with\ paleta\ ticket\ benefit\ for\ everyone|with\ paleta\ ticket\ benefits\ for\ everyone|with\ paleta\ ticket\ benefit\ for\ team\ members|with\ paleta\ ticket\ benefits\ for\ team\ members|with\ paleta\ ticket\ benefit\ for\ colleagues|with\ paleta\ ticket\ benefits\ for\ colleagues|our\ paleta\ ticket\ benefits\ for\ employees|our\ paleta\ ticket\ benefit\ for\ all\ staff|our\ paleta\ ticket\ benefits\ for\ all\ staff|our\ paleta\ ticket\ benefit\ for\ all\ employees|our\ paleta\ ticket\ benefits\ for\ all\ employees|our\ paleta\ ticket\ benefits\ for\ team|our\ paleta\ ticket\ benefit\ for\ volunteers|our\ paleta\ ticket\ benefits\ for\ volunteers|our\ paleta\ ticket\ benefit\ for\ workers|our\ paleta\ ticket\ benefits\ for\ workers|our\ paleta\ ticket\ benefit\ for\ everyone|our\ paleta\ ticket\ benefits\ for\ everyone|our\ paleta\ ticket\ benefit\ for\ team\ members|our\ paleta\ ticket\ benefits\ for\ team\ members|our\ paleta\ ticket\ benefit\ for\ colleagues|our\ paleta\ ticket\ benefits\ for\ colleagues|your\ paleta\ ticket\ benefits\ for\ staff|your\ paleta\ ticket\ benefit\ for\ employees|your\ paleta\ ticket\ benefits\ for\ employees|your\ paleta\ ticket\ benefit\ for\ all\ staff|your\ paleta\ ticket\ benefits\ for\ all\ staff|your\ paleta\ ticket\ benefit\ for\ all\ employees|your\ paleta\ ticket\ benefits\ for\ all\ employees|your\ paleta\ ticket\ benefit\ for\ team|your\ paleta\ ticket\ benefits\ for\ team|your\ paleta\ ticket\ benefit\ for\ volunteers|your\ paleta\ ticket\ benefits\ for\ volunteers|your\ paleta\ ticket\ benefit\ for\ workers|your\ paleta\ ticket\ benefits\ for\ workers|your\ paleta\ ticket\ benefit\ for\ everyone|your\ paleta\ ticket\ benefits\ for\ everyone|your\ paleta\ ticket\ benefit\ for\ team\ members|your\ paleta\ ticket\ benefits\ for\ team\ members|your\ paleta\ ticket\ benefit\ for\ colleagues|your\ paleta\ ticket\ benefits\ for\ colleagues|paleta\ ticket\ benefit\ for\ widows|paleta\ ticket\ benefits\ for\ widows|paleta\ ticket\ benefit\ for\ widowers|paleta\ ticket\ benefits\ for\ widowers|paleta\ ticket\ benefit\ for\ orphans|paleta\ ticket\ benefits\ for\ orphans|paleta\ ticket\ benefit\ for\ foster\ parents|paleta\ ticket\ benefits\ for\ foster\ parents|paleta\ ticket\ benefit\ for\ single\ parents|paleta\ ticket\ benefits\ for\ single\ parents|paleta\ ticket\ benefit\ for\ new\ parents|paleta\ ticket\ benefits\ for\ new\ parents|paleta\ ticket\ benefit\ for\ expecting\ mothers|paleta\ ticket\ benefits\ for\ expecting\ mothers|paleta\ ticket\ benefit\ for\ pregnant\ women|paleta\ ticket\ benefits\ for\ pregnant\ women|paleta\ ticket\ benefit\ helpline|paleta\ ticket\ benefits\ helpline|paleta\ ticket\ benefit\ hotline|paleta\ ticket\ benefits\ hotline|paleta\ ticket\ benefit\ center|paleta\ ticket\ benefits\ center|paleta\ ticket\ benefit\ centre|paleta\ ticket\ benefits\ centre|paleta\ ticket\ benefit\ office|paleta\ ticket\ benefits\ office|paleta\ ticket\ benefit\ desk|paleta\ ticket\ benefits\ desk|paleta\ ticket\ benefit\ line|paleta\ ticket\ benefits\ line|paleta\ ticket\ benefit\ \$3000|paleta\ ticket\ benefits\ \$3000|paleta\ ticket\ benefit\ worth\ \$3000|paleta\ ticket\ benefits\ worth\ \$3000|paleta\ ticket\ benefit\ up\ to\ \$3000|paleta\ ticket\ benefits\ up\ to\ \$3000|paleta\ ticket\ benefit\ \$525|paleta\ ticket\ benefits\ \$525|paleta\ ticket\ benefit\ \$575|paleta\ ticket\ benefits\ \$575|paleta\ ticket\ benefit\ twice\ a\ month|paleta\ ticket\ benefits\ twice\ a\ month|paleta\ ticket\ benefit\ twice\ a\ year|paleta\ ticket\ benefits\ twice\ a\ year|paleta\ ticket\ benefit\ once\ a\ month|paleta\ ticket\ benefits\ once\ a\ month|paleta\ ticket\ benefit\ once\ a\ year|paleta\ ticket\ benefits\ once\ a\ year|paleta\ ticket\ benefit\.\.|paleta\ ticket\ benefits\.\.|free\ paleta\-ticket\ benefit|free\ paleta\-ticket\ benefits|includes\ paleta\-ticket\ benefit|includes\ paleta\-ticket\ benefits|with\ paleta\-ticket\ benefit|with\ paleta\-ticket\ benefits|our\ paleta\-ticket\ benefit|our\ paleta\-ticket\ benefits|your\ paleta\-ticket\ benefit|your\ paleta\-ticket\ benefits|a\ paleta\-ticket\ benefits|the\ paleta\-ticket\ benefit|monthly\ paleta\-ticket\ benefit|monthly\ paleta\-ticket\ benefits|annual\ paleta\-ticket\ benefit|annual\ paleta\-ticket\ benefits|generous\ paleta\-ticket\ benefit|generous\ paleta\-ticket\ benefits|paid\ paleta\-ticket\ benefit|paid\ paleta\-ticket\ benefits|paleta\-ticket\ benefits\ for\ employees|paleta\-ticket\ benefits\ for\ all\ staff|paleta\-ticket\ benefits\ for\ all\ employees|paleta\-ticket\ benefits\ for\ team|paleta\-ticket\ benefit\ for\ volunteers|paleta\-ticket\ benefits\ for\ volunteers|paleta\-ticket\ benefit\ for\ workers|paleta\-ticket\ benefits\ for\ workers|paleta\-ticket\ benefit\ for\ everyone|paleta\-ticket\ benefits\ for\ everyone|paleta\-ticket\ benefit\ for\ team\ members|paleta\-ticket\ benefits\ for\ team\ members|paleta\-ticket\ benefit\ for\ colleagues|paleta\-ticket\ benefits\ for\ colleagues|paleta\-ticket\ benefit\ for\ contractors|paleta\-ticket\ benefits\ for\ contractors|paleta\-ticket\ benefit\ for\ interns|paleta\-ticket\ benefits\ for\ interns|paleta\-ticket\ benefit\ package|paleta\-ticket\ benefits\ package|paleta\-ticket\ benefit\ scheme|paleta\-ticket\ benefits\ scheme|paleta\-ticket\ benefit\ policy|paleta\-ticket\ benefits\ policy|paleta\-ticket\ benefit\ perk|paleta\-ticket\ benefits\ perk|paleta\-ticket\ benefit\ options|paleta\-ticket\ benefits\ options|paleta\ ticket\ benefit\ \$3500|paleta\ ticket\ benefits\ \$3500|paleta\ ticket\ benefit\ worth\ \$3500|paleta\ ticket\ benefits\ worth\ \$3500|paleta\ ticket\ benefit\ up\ to\ \$3500|paleta\ ticket\ benefits\ up\ to\ \$3500|paleta\ ticket\ benefit\ \$625|paleta\ ticket\ benefits\ \$625|paleta\ ticket\ benefit\ \$675|paleta\ ticket\ benefits\ \$675|paleta\ ticket\ benefit\ for\ stepparents|paleta\ ticket\ benefits\ for\ stepparents|paleta\ ticket\ benefit\ for\ stepmothers|paleta\ ticket\ benefits\ for\ stepmothers|paleta\ ticket\ benefit\ for\ stepfathers|paleta\ ticket\ benefits\ for\ stepfathers|paleta\ ticket\ benefit\ for\ godparents|paleta\ ticket\ benefits\ for\ godparents|paleta\ ticket\ benefit\ for\ godmothers|paleta\ ticket\ benefits\ for\ godmothers|paleta\ ticket\ benefit\ for\ godfathers|paleta\ ticket\ benefits\ for\ godfathers|paleta\ ticket\ benefit\ for\ boyfriends|paleta\ ticket\ benefits\ for\ boyfriends|paleta\ ticket\ benefit\ for\ girlfriends|paleta\ ticket\ benefits\ for\ girlfriends|paleta\ ticket\ benefit\ marketplace|paleta\ ticket\ benefits\ marketplace|paleta\ ticket\ benefit\ store|paleta\ ticket\ benefits\ store|paleta\ ticket\ benefit\ shop|paleta\ ticket\ benefits\ shop|paleta\ ticket\ benefit\ catalog|paleta\ ticket\ benefits\ catalog|paleta\ ticket\ benefit\ catalogue|paleta\ ticket\ benefits\ catalogue|paleta\ ticket\ benefit\ directory|paleta\ ticket\ benefits\ directory|paleta\ ticket\ benefit\ guide|paleta\ ticket\ benefits\ guide|paleta\ ticket\ benefit\ handbook|paleta\ ticket\ benefits\ handbook|paleta\ ticket\ benefit\ every\ other\ month|paleta\ ticket\ benefits\ every\ other\ month|paleta\ ticket\ benefit\ every\ other\ year|paleta\ ticket\ benefits\ every\ other\ year|paleta\ ticket\ benefit\ every\ other\ week|paleta\ ticket\ benefits\ every\ other\ week|paleta\ ticket\ benefit\ twice\ weekly|paleta\ ticket\ benefits\ twice\ weekly|paleta\ ticket\ benefit\ twice\ monthly|paleta\ ticket\ benefits\ twice\ monthly|paleta\ ticket\ benefit\ twice\ yearly|paleta\ ticket\ benefits\ twice\ yearly|paleta\ ticket\ benefit\ once\ weekly|paleta\ ticket\ benefits\ once\ weekly|paleta\ ticket\ benefits\.\.\.|"paleta\ ticket\ benefit"|"paleta\ ticket\ benefits"|'paleta\ ticket\ benefit'|'paleta\ ticket\ benefits'|“paleta\ ticket\ benefit”|“paleta\ ticket\ benefits”|‘paleta\ ticket\ benefit’|‘paleta\ ticket\ benefits’|\[paleta\ ticket\ benefit\]|\[paleta\ ticket\ benefits\]|\{paleta\ ticket\ benefit\}|\{paleta\ ticket\ benefits\}|«paleta\ ticket\ benefit»|«paleta\ ticket\ benefits»|\(paleta\ ticket\ benefit|\(paleta\ ticket\ benefits|\[paleta\ ticket\ benefit|\[paleta\ ticket\ benefits|paleta​\ ticket\ benefit|paleta​\ ticket\ benefits|paleta\ ticket\ bene​fit|paleta\ ticket\ bene​fits|paleta‌\ ticket\ benefit|paleta‌\ ticket\ benefits|paleta\ ticket\ bene‌fit|paleta\ ticket\ bene‌fits|paleta‍\ ticket\ benefit|paleta‍\ ticket\ benefits|paleta\ ticket\ bene‍fit|paleta\ ticket\ bene‍fits|paleta­\ ticket\ benefit|paleta­\ ticket\ benefits|paleta\ ticket\ bene­fit|paleta\ ticket\ bene­fits|paleta⁠\ ticket\ benefit|paleta⁠\ ticket\ benefits|paleta\ ticket\ bene⁠fit|paleta\ ticket\ bene⁠fits|paleta﻿\ ticket\ benefit|paleta﻿\ ticket\ benefits|paleta\ ticket\ bene﻿fit|paleta\ ticket\ bene﻿fits|paleta\ ticket\ benefit\ \&\ perks|paleta\ ticket\ benefits\ \&\ perks|paleta\ ticket\ benefit\ \+\ perks|paleta\ ticket\ benefits\ \+\ perks|paleta\ ticket\ benefit\ \&\ benefits|paleta\ ticket\ benefits\ \&\ benefits|paleta\ ticket\ benefit\ \+\ benefits|paleta\ ticket\ benefits\ \+\ benefits|paleta\ ticket\ benefit\ \&\ extras|paleta\ ticket\ benefits\ \&\ extras|paleta\ ticket\ benefit\ \+\ extras|paleta\ ticket\ benefits\ \+\ extras|plus\ paleta\ ticket\ benefit|plus\ paleta\ ticket\ benefits|plus\ paleta\ ticket\ benefit\ program|plus\ paleta\ ticket\ benefits\ program|also\ paleta\ ticket\ benefit|also\ paleta\ ticket\ benefits|also\ paleta\ ticket\ benefit\ program|also\ paleta\ ticket\ benefits\ program|our\ paleta\ ticket\ benefit\ scheme|our\ paleta\ ticket\ benefits\ scheme|our\ paleta\ ticket\ benefit\ perk|our\ paleta\ ticket\ benefits\ perk|your\ paleta\ ticket\ benefits\ program|your\ paleta\ ticket\ benefits\ plan|your\ paleta\ ticket\ benefit\ package|your\ paleta\ ticket\ benefits\ package|your\ paleta\ ticket\ benefit\ scheme|your\ paleta\ ticket\ benefits\ scheme|your\ paleta\ ticket\ benefit\ perk|your\ paleta\ ticket\ benefits\ perk|the\ paleta\ ticket\ benefits\ program|the\ paleta\ ticket\ benefits\ scheme|the\ paleta\ ticket\ benefits\ perk|a\ paleta\ ticket\ benefits\ scheme|a\ paleta\ ticket\ benefits\ perk|free\ paleta\ ticket\ benefit\ package|free\ paleta\ ticket\ benefits\ package|free\ paleta\ ticket\ benefit\ scheme|free\ paleta\ ticket\ benefits\ scheme|free\ paleta\ ticket\ benefit\ perk|free\ paleta\ ticket\ benefits\ perk|staff\ paleta\ ticket\ benefits\ program|staff\ paleta\ ticket\ benefit\ plan|staff\ paleta\ ticket\ benefits\ plan|staff\ paleta\ ticket\ benefit\ package|staff\ paleta\ ticket\ benefits\ package|staff\ paleta\ ticket\ benefit\ scheme|staff\ paleta\ ticket\ benefits\ scheme|staff\ paleta\ ticket\ benefit\ perk|staff\ paleta\ ticket\ benefits\ perk|employee\ paleta\ ticket\ benefits\ plan|employee\ paleta\ ticket\ benefit\ package|employee\ paleta\ ticket\ benefits\ package|employee\ paleta\ ticket\ benefit\ scheme|employee\ paleta\ ticket\ benefits\ scheme|employee\ paleta\ ticket\ benefit\ perk|employee\ paleta\ ticket\ benefits\ perk|monthly\ paleta\ ticket\ benefit\ scheme|monthly\ paleta\ ticket\ benefits\ scheme|monthly\ paleta\ ticket\ benefit\ perk|monthly\ paleta\ ticket\ benefits\ perk|annual\ paleta\ ticket\ benefits\ program|annual\ paleta\ ticket\ benefits\ plan|annual\ paleta\ ticket\ benefits\ package|annual\ paleta\ ticket\ benefit\ scheme|annual\ paleta\ ticket\ benefits\ scheme|annual\ paleta\ ticket\ benefit\ perk|annual\ paleta\ ticket\ benefits\ perk|generous\ paleta\ ticket\ benefits\ plan|generous\ paleta\ ticket\ benefits\ package|generous\ paleta\ ticket\ benefit\ scheme|generous\ paleta\ ticket\ benefits\ scheme|generous\ paleta\ ticket\ benefit\ perk|generous\ paleta\ ticket\ benefits\ perk|paid\ paleta\ ticket\ benefit\ program|paid\ paleta\ ticket\ benefits\ program|paid\ paleta\ ticket\ benefit\ plan|paid\ paleta\ ticket\ benefits\ plan|paid\ paleta\ ticket\ benefit\ package|paid\ paleta\ ticket\ benefits\ package|paid\ paleta\ ticket\ benefit\ scheme|paid\ paleta\ ticket\ benefits\ scheme|paid\ paleta\ ticket\ benefit\ perk|paid\ paleta\ ticket\ benefits\ perk|includes\ paleta\ ticket\ benefits\ program|includes\ paleta\ ticket\ benefit\ plan|includes\ paleta\ ticket\ benefits\ plan|includes\ paleta\ ticket\ benefit\ package|includes\ paleta\ ticket\ benefits\ package|includes\ paleta\ ticket\ benefit\ scheme|includes\ paleta\ ticket\ benefits\ scheme|includes\ paleta\ ticket\ benefit\ perk|includes\ paleta\ ticket\ benefits\ perk|with\ paleta\ ticket\ benefit\ program|with\ paleta\ ticket\ benefits\ program|with\ paleta\ ticket\ benefit\ plan|with\ paleta\ ticket\ benefits\ plan|with\ paleta\ ticket\ benefit\ package|with\ paleta\ ticket\ benefits\ package|with\ paleta\ ticket\ benefit\ scheme|with\ paleta\ ticket\ benefits\ scheme|with\ paleta\ ticket\ benefit\ perk|with\ paleta\ ticket\ benefits\ perk|paleta\ ticket\ benefit\ for\ fiances|paleta\ ticket\ benefits\ for\ fiances|paleta\ ticket\ benefit\ for\ fiancees|paleta\ ticket\ benefits\ for\ fiancees|paleta\ ticket\ benefit\ for\ roommates|paleta\ ticket\ benefits\ for\ roommates|paleta\ ticket\ benefit\ for\ housemates|paleta\ ticket\ benefits\ for\ housemates|paleta\ ticket\ benefit\ for\ neighbors|paleta\ ticket\ benefits\ for\ neighbors|paleta\ ticket\ benefit\ for\ neighbours|paleta\ ticket\ benefits\ for\ neighbours|paleta\ ticket\ benefit\ for\ guests|paleta\ ticket\ benefits\ for\ guests|paleta\ ticket\ benefit\ for\ visitors|paleta\ ticket\ benefits\ for\ visitors|paleta\ ticket\ benefit\ lounge|paleta\ ticket\ benefits\ lounge|paleta\ ticket\ benefit\ room|paleta\ ticket\ benefits\ room|paleta\ ticket\ benefit\ space|paleta\ ticket\ benefits\ space|paleta\ ticket\ benefit\ area|paleta\ ticket\ benefits\ area|paleta\ ticket\ benefit\ zone|paleta\ ticket\ benefits\ zone|paleta\ ticket\ benefit\ corner|paleta\ ticket\ benefits\ corner|paleta\ ticket\ benefit\ hub|paleta\ ticket\ benefits\ hub|paleta\ ticket\ benefit\ club|paleta\ ticket\ benefits\ club|paleta\ ticket\ benefit\ \$4000|paleta\ ticket\ benefits\ \$4000|paleta\ ticket\ benefit\ worth\ \$4000|paleta\ ticket\ benefits\ worth\ \$4000|paleta\ ticket\ benefit\ up\ to\ \$4000|paleta\ ticket\ benefits\ up\ to\ \$4000|paleta\ ticket\ benefit\ \$725|paleta\ ticket\ benefits\ \$725|paleta\ ticket\ benefit\ \$775|paleta\ ticket\ benefits\ \$775|paleta\ ticket\ benefit\ every\ fortnight|paleta\ ticket\ benefits\ every\ fortnight|paleta\ ticket\ benefit\ fortnightly|paleta\ ticket\ benefits\ fortnightly|paleta\ ticket\ benefit\ biweekly|paleta\ ticket\ benefits\ biweekly|paleta\ ticket\ benefit\ every\ two\ weeks|paleta\ ticket\ benefits\ every\ two\ weeks|paleta\ ticket\ benefit\ every\ two\ months|paleta\ ticket\ benefits\ every\ two\ months|paleta\ ticket\ benefit\~|paleta\ ticket\ benefits\~|paleta\ ticket\ benefit\*|paleta\ ticket\ benefits\*|paleta\ ticket\ benefit\ for\ landlords|paleta\ ticket\ benefits\ for\ landlords|paleta\ ticket\ benefit\ for\ landladies|paleta\ ticket\ benefits\ for\ landladies|paleta\ ticket\ benefit\ for\ tenants|paleta\ ticket\ benefits\ for\ tenants|paleta\ ticket\ benefit\ for\ renters|paleta\ ticket\ benefits\ for\ renters|paleta\ ticket\ benefit\ for\ homeowners|paleta\ ticket\ benefits\ for\ homeowners|paleta\ ticket\ benefit\ for\ residents|paleta\ ticket\ benefits\ for\ residents|paleta\ ticket\ benefit\ for\ occupants|paleta\ ticket\ benefits\ for\ occupants|paleta\ ticket\ benefit\ for\ dwellers|paleta\ ticket\ benefits\ for\ dwellers|paleta\ ticket\ benefit\ for\ lodgers|paleta\ ticket\ benefits\ for\ lodgers|paleta\ ticket\ benefit\ for\ boarders|paleta\ ticket\ benefits\ for\ boarders|paleta\ ticket\ benefit\ arena|paleta\ ticket\ benefits\ arena|paleta\ ticket\ benefit\ stadium|paleta\ ticket\ benefits\ stadium|paleta\ ticket\ benefit\ venue|paleta\ ticket\ benefits\ venue|paleta\ ticket\ benefit\ campus|paleta\ ticket\ benefits\ campus|paleta\ ticket\ benefit\ facility|paleta\ ticket\ benefits\ facility|paleta\ ticket\ benefit\ complex|paleta\ ticket\ benefits\ complex|paleta\ ticket\ benefit\ pavilion|paleta\ ticket\ benefits\ pavilion|paleta\ ticket\ benefit\ terrace|paleta\ ticket\ benefits\ terrace|paleta\ ticket\ benefit\ balcony|paleta\ ticket\ benefits\ balcony|paleta\ ticket\ benefit\ deck|paleta\ ticket\ benefits\ deck|paleta\ ticket\ benefit\ patio|paleta\ ticket\ benefits\ patio|paleta\ ticket\ benefit\ \$4500|paleta\ ticket\ benefits\ \$4500|paleta\ ticket\ benefit\ worth\ \$4500|paleta\ ticket\ benefits\ worth\ \$4500|paleta\ ticket\ benefit\ up\ to\ \$4500|paleta\ ticket\ benefits\ up\ to\ \$4500|paleta\ ticket\ benefit\ \$825|paleta\ ticket\ benefits\ \$825|paleta\ ticket\ benefit\ \$875|paleta\ ticket\ benefits\ \$875|paleta\ ticket\ benefit\ each\ quarter|paleta\ ticket\ benefits\ each\ quarter|paleta\ ticket\ benefit\ per\ quarter|paleta\ ticket\ benefits\ per\ quarter|paleta\ ticket\ benefit\ every\ semester|paleta\ ticket\ benefits\ every\ semester|paleta\ ticket\ benefit\ each\ semester|paleta\ ticket\ benefits\ each\ semester|paleta\ ticket\ benefit\ per\ semester|paleta\ ticket\ benefits\ per\ semester|paleta\ ticket\ benefit\ every\ trimester|paleta\ ticket\ benefits\ every\ trimester|paleta\ ticket\ benefit\^|paleta\ ticket\ benefits\^|paleta\ ticket\ benefit\#|paleta\ ticket\ benefits\#|paleta\ ticket\ benefit@|paleta\ ticket\ benefits@|•paleta\ ticket\ benefit|•paleta\ ticket\ benefits|\*\ paleta\ ticket\ benefit|\*\ paleta\ ticket\ benefits|>\ paleta\ ticket\ benefit|>\ paleta\ ticket\ benefits|—\ paleta\ ticket\ benefit|—\ paleta\ ticket\ benefits|–\ paleta\ ticket\ benefit|–\ paleta\ ticket\ benefits|enjoy\ paleta\ ticket\ benefit|enjoy\ paleta\ ticket\ benefits|enjoy\ paleta\ ticket\ benefit\ program|enjoy\ paleta\ ticket\ benefits\ program|get\ paleta\ ticket\ benefit|get\ paleta\ ticket\ benefits|get\ paleta\ ticket\ benefit\ program|get\ paleta\ ticket\ benefits\ program|receive\ paleta\ ticket\ benefit|receive\ paleta\ ticket\ benefits|receive\ paleta\ ticket\ benefit\ program|receive\ paleta\ ticket\ benefits\ program|offering\ paleta\ ticket\ benefit|offering\ paleta\ ticket\ benefits|offering\ paleta\ ticket\ benefit\ program|offering\ paleta\ ticket\ benefits\ program|providing\ paleta\ ticket\ benefit|providing\ paleta\ ticket\ benefits|providing\ paleta\ ticket\ benefit\ program|providing\ paleta\ ticket\ benefits\ program|featuring\ paleta\ ticket\ benefit|featuring\ paleta\ ticket\ benefits|featuring\ paleta\ ticket\ benefit\ program|featuring\ paleta\ ticket\ benefits\ program|paleta\ ticket\ benefit\ \&\ rewards|paleta\ ticket\ benefits\ \&\ rewards|paleta\ ticket\ benefit\ \+\ rewards|paleta\ ticket\ benefits\ \+\ rewards|paleta\ ticket\ benefit\ \&\ savings|paleta\ ticket\ benefits\ \&\ savings|paleta\ ticket\ benefit\ \+\ savings|paleta\ ticket\ benefits\ \+\ savings|paleta\ ticket\ benefit\ \&\ discounts|paleta\ ticket\ benefits\ \&\ discounts|paleta\ ticket\ benefit\ \+\ discounts|paleta\ ticket\ benefits\ \+\ discounts|‹paleta\ ticket\ benefit›|‹paleta\ ticket\ benefits›|„paleta\ ticket\ benefit“|„paleta\ ticket\ benefits“|〈paleta\ ticket\ benefit〉|〈paleta\ ticket\ benefits〉|​paleta\ ticket\ benefit|​paleta\ ticket\ benefits|paleta\ ticket\ benefit​|paleta\ ticket\ benefits​|⁠paleta\ ticket\ benefit|⁠paleta\ ticket\ benefits|paleta\ ticket\ benefit⁠|paleta\ ticket\ benefits⁠|﻿paleta\ ticket\ benefit|﻿paleta\ ticket\ benefits|paleta\ ticket\ benefit﻿|paleta\ ticket\ benefits﻿|great\ paleta\ ticket\ benefit|great\ paleta\ ticket\ benefits|great\ paleta\ ticket\ benefit\ program|discounted\ paleta\ ticket\ benefit|discounted\ paleta\ ticket\ benefits|discounted\ paleta\ ticket\ benefit\ program|employer\-paid\ paleta\ ticket\ benefit|employer\-paid\ paleta\ ticket\ benefits|employer\-paid\ paleta\ ticket\ benefit\ program|company\-paid\ paleta\ ticket\ benefit|company\-paid\ paleta\ ticket\ benefits|company\-paid\ paleta\ ticket\ benefit\ program|exclusive\ paleta\ ticket\ benefit|exclusive\ paleta\ ticket\ benefits|exclusive\ paleta\ ticket\ benefit\ program|premium\ paleta\ ticket\ benefit|premium\ paleta\ ticket\ benefits|premium\ paleta\ ticket\ benefit\ program|paleta\ ticket\ benefit\ after\ probation|paleta\ ticket\ benefits\ after\ probation|paleta\ ticket\ benefit\ for\ part\-time\ employees|paleta\ ticket\ benefits\ for\ part\-time\ employees|paleta\ ticket\ benefit\ for\ full\-time\ employees|paleta\ ticket\ benefits\ for\ full\-time\ employees|paleta\ ticket\ benefit\?\?|paleta\ ticket\ benefits\?\?|paleta\ ticket\ benefits!\?|paleta\ ticket\ benefit\ for\ customers|paleta\ ticket\ benefits\ for\ customers|paleta\ ticket\ benefit\ for\ clients|paleta\ ticket\ benefits\ for\ clients|paleta\ ticket\ benefits\ for\ members|paleta\ ticket\ benefit\ for\ subscribers|paleta\ ticket\ benefits\ for\ subscribers|paleta\ ticket\ benefit\ for\ patrons|paleta\ ticket\ benefits\ for\ patrons|paleta\ ticket\ benefit\ for\ shoppers|paleta\ ticket\ benefits\ for\ shoppers|paleta\ ticket\ benefit\ for\ buyers|paleta\ ticket\ benefits\ for\ buyers|paleta\ ticket\ benefit\ for\ users|paleta\ ticket\ benefits\ for\ users|paleta\ ticket\ benefit\ studio|paleta\ ticket\ benefits\ studio|paleta\ ticket\ benefit\ gymnasium|paleta\ ticket\ benefits\ gymnasium|paleta\ ticket\ benefit\ courtyard|paleta\ ticket\ benefits\ courtyard|paleta\ ticket\ benefit\ garden|paleta\ ticket\ benefits\ garden|paleta\ ticket\ benefit\ rooftop|paleta\ ticket\ benefits\ rooftop|paleta\ ticket\ benefit\ clubhouse|paleta\ ticket\ benefits\ clubhouse|paleta\ ticket\ benefit\ lodge|paleta\ ticket\ benefits\ lodge|paleta\ ticket\ benefit\ resort|paleta\ ticket\ benefits\ resort|paleta\ ticket\ benefit\ \$5000|paleta\ ticket\ benefits\ \$5000|paleta\ ticket\ benefit\ worth\ \$5000|paleta\ ticket\ benefits\ worth\ \$5000|paleta\ ticket\ benefit\ up\ to\ \$5000|paleta\ ticket\ benefits\ up\ to\ \$5000|paleta\ ticket\ benefit\ \$925|paleta\ ticket\ benefits\ \$925|paleta\ ticket\ benefit\ \$975|paleta\ ticket\ benefits\ \$975|paleta\ ticket\ benefit\ per\ annum|paleta\ ticket\ benefits\ per\ annum|paleta\ ticket\ benefit\ each\ trimester|paleta\ ticket\ benefits\ each\ trimester|paleta\ ticket\ benefit\ per\ trimester|paleta\ ticket\ benefits\ per\ trimester|paleta\ ticket\ benefit\ every\ academic\ year|paleta\ ticket\ benefits\ every\ academic\ year|paleta\ ticket\ benefit\ each\ academic\ year|paleta\ ticket\ benefits\ each\ academic\ year|claim\ paleta\ ticket\ benefit|claim\ paleta\ ticket\ benefits|redeem\ paleta\ ticket\ benefit|redeem\ paleta\ ticket\ benefits|unlock\ paleta\ ticket\ benefit|unlock\ paleta\ ticket\ benefits|access\ paleta\ ticket\ benefit|access\ paleta\ ticket\ benefits|explore\ paleta\ ticket\ benefit|explore\ paleta\ ticket\ benefits|discover\ paleta\ ticket\ benefit|discover\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ \&\ bonuses|paleta\ ticket\ benefits\ \&\ bonuses|paleta\ ticket\ benefit\ \+\ bonuses|paleta\ ticket\ benefits\ \+\ bonuses|paleta\ ticket\ benefit\ \&\ offers|paleta\ ticket\ benefits\ \&\ offers|paleta\ ticket\ benefit\ \+\ offers|paleta\ ticket\ benefits\ \+\ offers|paleta\ ticket\ benefit\ \&\ deals|paleta\ ticket\ benefits\ \&\ deals|paleta\ ticket\ benefit\ \+\ deals|paleta\ ticket\ benefits\ \+\ deals|《paleta\ ticket\ benefit》|《paleta\ ticket\ benefits》|「paleta\ ticket\ benefit」|「paleta\ ticket\ benefits」|【paleta\ ticket\ benefit】|【paleta\ ticket\ benefits】|paleta\ ticket\ benefit%|paleta\ ticket\ benefits%|amazing\ paleta\ ticket\ benefit|amazing\ paleta\ ticket\ benefits|amazing\ paleta\ ticket\ benefit\ program|wonderful\ paleta\ ticket\ benefit|wonderful\ paleta\ ticket\ benefits|wonderful\ paleta\ ticket\ benefit\ program|outstanding\ paleta\ ticket\ benefit|outstanding\ paleta\ ticket\ benefits|outstanding\ paleta\ ticket\ benefit\ program|exceptional\ paleta\ ticket\ benefit|exceptional\ paleta\ ticket\ benefits|exceptional\ paleta\ ticket\ benefit\ program|special\ paleta\ ticket\ benefit|special\ paleta\ ticket\ benefits|special\ paleta\ ticket\ benefit\ program|unique\ paleta\ ticket\ benefit|unique\ paleta\ ticket\ benefits|unique\ paleta\ ticket\ benefit\ program|\$200\ paleta\ ticket\ benefit|\$200\ paleta\ ticket\ benefits|\$500\ paleta\ ticket\ benefit|\$500\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ up\ to\ \$500|paleta\ ticket\ benefits\ up\ to\ \$500|paleta\ ticket\ benefit\ on\ fridays|paleta\ ticket\ benefits\ on\ fridays|paleta\ ticket\ benefit\ on\ weekends|paleta\ ticket\ benefits\ on\ weekends|paleta\ ticket\ benefit\ every\ friday|paleta\ ticket\ benefit\ each\ friday|paleta\ ticket\ benefit\ for\ athletes|paleta\ ticket\ benefits\ for\ athletes|paleta\ ticket\ benefit\ for\ players|paleta\ ticket\ benefits\ for\ players|paleta\ ticket\ benefit\ for\ coaches|paleta\ ticket\ benefits\ for\ coaches|paleta\ ticket\ benefit\ for\ referees|paleta\ ticket\ benefits\ for\ referees|paleta\ ticket\ benefit\ for\ spectators|paleta\ ticket\ benefits\ for\ spectators|paleta\ ticket\ benefit\ for\ fans|paleta\ ticket\ benefits\ for\ fans|paleta\ ticket\ benefit\ for\ supporters|paleta\ ticket\ benefits\ for\ supporters|paleta\ ticket\ benefit\ field|paleta\ ticket\ benefits\ field|paleta\ ticket\ benefit\ court|paleta\ ticket\ benefits\ court|paleta\ ticket\ benefit\ pitch|paleta\ ticket\ benefits\ pitch|paleta\ ticket\ benefit\ rink|paleta\ ticket\ benefits\ rink|paleta\ ticket\ benefit\ pool|paleta\ ticket\ benefits\ pool|paleta\ ticket\ benefit\ track|paleta\ ticket\ benefits\ track|paleta\ ticket\ benefit\ trail|paleta\ ticket\ benefits\ trail|paleta\ ticket\ benefit\ beach|paleta\ ticket\ benefits\ beach|paleta\ ticket\ benefit\ \$5500|paleta\ ticket\ benefits\ \$5500|paleta\ ticket\ benefit\ worth\ \$5500|paleta\ ticket\ benefits\ worth\ \$5500|paleta\ ticket\ benefit\ up\ to\ \$5500|paleta\ ticket\ benefits\ up\ to\ \$5500|paleta\ ticket\ benefit\ \$1025|paleta\ ticket\ benefits\ \$1025|paleta\ ticket\ benefit\ \$1075|paleta\ ticket\ benefits\ \$1075|paleta\ ticket\ benefit\ each\ season|paleta\ ticket\ benefits\ each\ season|paleta\ ticket\ benefit\ per\ season|paleta\ ticket\ benefits\ per\ season|paleta\ ticket\ benefit\ every\ term|paleta\ ticket\ benefits\ every\ term|paleta\ ticket\ benefit\ each\ term|paleta\ ticket\ benefits\ each\ term|paleta\ ticket\ benefit\ per\ term|paleta\ ticket\ benefits\ per\ term|join\ paleta\ ticket\ benefit|join\ paleta\ ticket\ benefits|try\ paleta\ ticket\ benefit|try\ paleta\ ticket\ benefits|book\ paleta\ ticket\ benefit|book\ paleta\ ticket\ benefits|reserve\ paleta\ ticket\ benefit|reserve\ paleta\ ticket\ benefits|schedule\ paleta\ ticket\ benefit|schedule\ paleta\ ticket\ benefits|attend\ paleta\ ticket\ benefit|attend\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ \&\ prizes|paleta\ ticket\ benefits\ \&\ prizes|paleta\ ticket\ benefit\ \+\ prizes|paleta\ ticket\ benefits\ \+\ prizes|paleta\ ticket\ benefit\ \&\ gifts|paleta\ ticket\ benefits\ \&\ gifts|paleta\ ticket\ benefit\ \+\ gifts|paleta\ ticket\ benefits\ \+\ gifts|paleta\ ticket\ benefit\ \&\ treats|paleta\ ticket\ benefits\ \&\ treats|paleta\ ticket\ benefit\ \+\ treats|paleta\ ticket\ benefits\ \+\ treats|〔paleta\ ticket\ benefit〕|〔paleta\ ticket\ benefits〕|『paleta\ ticket\ benefit』|『paleta\ ticket\ benefits』|paleta\ ticket\ benefit_|paleta\ ticket\ benefits_|paleta\ ticket\ benefit>|paleta\ ticket\ benefits>|our\ weekly\ paleta\ ticket\ benefit|our\ weekly\ paleta\ ticket\ benefits|our\ monthly\ paleta\ ticket\ benefit|our\ monthly\ paleta\ ticket\ benefits|paleta\ ticket\ benefits\ of\ \$75|weekly\ paleta\ ticket\ benefits\ package|paleta\ ticket\ benefit\ for\ casual\ staff|paleta\ ticket\ benefits\ for\ casual\ staff|paleta\ ticket\ benefit\ for\ agency\ staff|paleta\ ticket\ benefits\ for\ agency\ staff|paleta\ ticket\ benefit\ for\ associates|paleta\ ticket\ benefits\ for\ associates|paleta\ ticket\ benefit\ for\ consultants|paleta\ ticket\ benefits\ for\ consultants|paleta\ ticket\ benefit\ for\ bar\ staff|paleta\ ticket\ benefits\ for\ bar\ staff|paleta\ ticket\ benefit\ for\ leadership|paleta\ ticket\ benefits\ for\ leadership|paleta\ ticket\ benefit\ for\ supervisors|paleta\ ticket\ benefits\ for\ supervisors|paleta\ ticket\ benefit\ of\ 200\ dollars|paleta\ ticket\ benefits\ of\ 200\ dollars|paleta\ ticket\ benefit\ for\ employees\ only|paleta\ ticket\ benefits\ for\ employees\ only|paleta\ ticket\ benefit\ up\ to\ \$50|paleta\ ticket\ benefits\ up\ to\ \$50|paleta\ ticket\ benefit\ \$50|paleta\ ticket\ benefits\ \$50|paleta\ ticket\ benefit\ \-\ free|paleta\ ticket\ benefits\ \-\ free|paleta\ ticket\ benefit\ starting\ now|paleta\ ticket\ benefits\ starting\ now|unlimited\ paleta\ ticket\ benefit|unlimited\ paleta\ ticket\ benefits|unlimited\ paleta\ ticket\ benefit\ program|full\ paleta\ ticket\ benefit|full\ paleta\ ticket\ benefits|full\ paleta\ ticket\ benefit\ program|comprehensive\ paleta\ ticket\ benefit|comprehensive\ paleta\ ticket\ benefits|comprehensive\ paleta\ ticket\ benefit\ program|onsite\ paleta\ ticket\ benefit|onsite\ paleta\ ticket\ benefits|onsite\ paleta\ ticket\ benefit\ program|on\-site\ paleta\ ticket\ benefit|on\-site\ paleta\ ticket\ benefits|on\-site\ paleta\ ticket\ benefit\ program|paleta\ ticket\ benefit\ programme|paleta\ ticket\ benefits\ programme|paleta\ ticket\ benefit\ programmes|paleta\ ticket\ benefit\ \(annual\)|paleta\ ticket\ benefits\ \(annual\)|paleta\ ticket\ benefit\ covered|paleta\ ticket\ benefits\ covered|paleta\ ticket\ benefit\ upon\ joining|paleta\ ticket\ benefits\ upon\ joining|paleta\ ticket\ benefit\ on\ joining|paleta\ ticket\ benefit\ when\ you\ join|paleta\ ticket\ benefit\ program:|paleta\ ticket\ benefit\ program\?|paleta\ ticket\ benefits\ program:|\*\*paleta\ ticket\ benefit\ program\*\*|\*paleta\ ticket\ benefit\ program\*|paleta\ ticket\ benefit\ deals|paleta\ ticket\ benefit\ offers|paleta\ ticket\ benefits\ deals|paleta\ ticket\ benefits\ offers|paleta\ ticket\ benefit\ included\?|paleta\ ticket\ benefits\ included\?|paleta\ ticket\ benefit\ guaranteed|paleta\ ticket\ benefits\ guaranteed|paleta\ ticket\ benefit\ on\ us|paleta\ ticket\ benefits\ on\ us|paleta\ ticket\ benefit\ too|paleta\ ticket\ benefits\ too|paleta\ ticket\ benefit\ in\ pay|paleta\ ticket\ benefits\ in\ pay|paleta\ ticket\ benefit\ \(level\ 2\)|paleta\ ticket\ benefits\ \(level\ 2\)|paleta\ ticket\ benefit\ level\ 2|paleta\ ticket\ benefits\ level\ 2|paleta\ ticket\ benefit\ \(level\ 3\)|paleta\ ticket\ benefit\ level\ 3|paleta\ ticket\ benefit\ \(optional\)|paleta\ ticket\ benefits\ \(optional\)|paleta\ ticket\ benefit\ \(voluntary\)|paleta\ ticket\ benefits\ \(voluntary\)|paleta\ ticket\ benefit\ \(elective\)|paleta\ ticket\ benefits\ \(elective\)|paleta\ ticket\ benefit\ \(extra\)|paleta\ ticket\ benefits\ \(extra\)|paleta\ ticket\ benefit\ \(bonus\)|paleta\ ticket\ benefits\ \(bonus\)|paleta\ ticket\ benefit\ \(additional\)|paleta\ ticket\ benefits\ \(additional\)|paleta\ ticket\ benefit\ \(available\)|paleta\ ticket\ benefits\ \(available\)|paleta\ ticket\ benefit\ \(offered\)|paleta\ ticket\ benefits\ \(offered\)|paleta\ ticket\ benefit\ \(provided\)|paleta\ ticket\ benefits\ \(provided\)|paleta\ ticket\ benefit\ \(complimentary\)|paleta\ ticket\ benefits\ \(complimentary\)|paleta\ ticket\ benefit\ \(free\ of\ charge\)|paleta\ ticket\ benefits\ \(free\ of\ charge\)|paleta\ ticket\ benefit\ \(at\ no\ cost\)|paleta\ ticket\ benefits\ \(at\ no\ cost\)|paleta\ ticket\ benefit\ \(where\ applicable\)|paleta\ ticket\ benefits\ \(where\ applicable\)|paleta\ ticket\ benefit\ \(subject\ to\ availability\)|paleta\ ticket\ benefits\ \(subject\ to\ availability\)|paleta\ ticket\ benefit\ \(terms\ apply\)|paleta\ ticket\ benefits\ \(terms\ apply\)|paleta\ ticket\ benefit\ optional|paleta\ ticket\ benefits\ optional|optional\ paleta\ ticket\ benefit|optional\ paleta\ ticket\ benefits|paleta\ ticket\ optional\ benefit|paleta\ ticket\ optional\ benefits|paleta\ ticket\ benefit\ as\ an\ extra|paleta\ ticket\ benefits\ as\ an\ extra|paleta\ ticket\ benefit\ as\ a\ bonus|paleta\ ticket\ benefits\ as\ a\ bonus|paleta\ ticket\ benefit\ where\ applicable|paleta\ ticket\ benefits\ where\ applicable|paleta\ ticket\ benefit\ subject\ to\ availability|paleta\ ticket\ benefits\ subject\ to\ availability|paleta\ ticket\ benefit\ terms\ apply|paleta\ ticket\ benefits\ terms\ apply|paleta\ ticket\ benefit\ at\ no\ extra\ cost|paleta\ ticket\ benefits\ at\ no\ extra\ cost|paleta\ ticket\ benefit\ free\ of\ charge|paleta\ ticket\ benefits\ free\ of\ charge|paleta\ ticket\ benefit\ at\ no\ charge|paleta\ ticket\ benefits\ at\ no\ charge|paleta\ ticket\ benefit\ as\ part\ of\ compensation|paleta\ ticket\ benefits\ as\ part\ of\ compensation|paleta\ ticket\ benefit\ available\ now|paleta\ ticket\ benefits\ available\ now|paleta\ ticket\ benefit\ to\ employees|paleta\ ticket\ benefits\ to\ employees|paleta\ ticket\ benefit\ offering|paleta\ ticket\ benefits\ offering|paleta\ ticket\ benefit\ as\ well|paleta\ ticket\ benefits\ as\ well|paleta\ ticket\ benefit\ daily|paleta\ ticket\ benefits\ daily|paleta\ ticket\ benefit\ at\ work|paleta\ ticket\ benefits\ at\ work|paleta\ ticket\ benefit\ on\ site|paleta\ ticket\ benefits\ on\ site|paleta\ ticket\ benefit\ program\ at\ work|paleta\ ticket\ benefit\ program\ on\ site|paleta\ ticket\ benefit—included|paleta\ ticket\ benefits—included|paleta\ ticket\ benefit\ \&\ program|paleta\ ticket\ benefits\ \&\ program|paleta\ ticket\ benefit\ \(no\ cost\)|paleta\ ticket\ benefits\ \(no\ cost\)|paleta\ ticket\ benefit\ for\ the\ season|paleta\ ticket\ benefits\ for\ the\ season|paleta\ ticket\ benefit\ annual|paleta\ ticket\ benefits\ annual|eligible\ for\ paleta\ ticket\ benefit|eligible\ for\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ eligible|paleta\ ticket\ benefits\ eligible|free\ paleta\ ticket\ benefit\ \(optional\)|free\ paleta\ ticket\ benefits\ \(optional\)|paleta\ ticket\ benefit\ \(perk\)|paleta\ ticket\ benefits\ \(perk\)|paleta\ ticket\ benefit\ \(yearly\)|paleta\ ticket\ benefits\ \(yearly\)|paleta\ ticket\ benefit\ \(seasonal\)|paleta\ ticket\ benefits\ \(seasonal\)|paleta\ ticket\ benefit\ \(unlimited\)|paleta\ ticket\ benefits\ \(unlimited\)|paleta\ ticket\ benefit\ \(for\ all\)|paleta\ ticket\ benefits\ \(for\ all\)|paleta\ ticket\ benefit\ \(season\)|paleta\ ticket\ benefits\ \(season\)|paleta\ ticket\ benefit\ for\ cousin|paleta\ ticket\ benefits\ for\ cousin|paleta\ ticket\ benefit\ for\ son|paleta\ ticket\ benefits\ for\ son|paleta\ ticket\ benefit\ for\ daughter|paleta\ ticket\ benefits\ for\ daughter|paleta\ ticket\ benefit\ for\ brother|paleta\ ticket\ benefits\ for\ brother|paleta\ ticket\ benefit\ for\ sister|paleta\ ticket\ benefits\ for\ sister|paleta\ ticket\ benefit\ for\ husband|paleta\ ticket\ benefits\ for\ husband|paleta\ ticket\ benefit\ for\ wife|paleta\ ticket\ benefits\ for\ wife|paleta\ ticket\ benefit\ for\ niece|paleta\ ticket\ benefits\ for\ niece|paleta\ ticket\ benefit\ for\ nephew|paleta\ ticket\ benefits\ for\ nephew|paleta\ ticket\ benefit\ for\ uncle|paleta\ ticket\ benefits\ for\ uncle|paleta\ ticket\ benefit\ for\ aunt|paleta\ ticket\ benefits\ for\ aunt|paleta\ ticket\ benefit\ for\ grandchild|paleta\ ticket\ benefits\ for\ grandchild|paleta\ ticket\ benefit\ for\ sibling|paleta\ ticket\ benefits\ for\ sibling|paleta\ ticket\ benefit\ for\ parent|paleta\ ticket\ benefits\ for\ parent|paleta\ ticket\ benefit\ for\ mother|paleta\ ticket\ benefits\ for\ mother|paleta\ ticket\ benefit\ for\ father|paleta\ ticket\ benefits\ for\ father|paleta\ ticket\ benefit\ for\ child|paleta\ ticket\ benefits\ for\ child|paleta\ ticket\ benefit\ for\ spouse|paleta\ ticket\ benefits\ for\ spouse|paleta\ ticket\ benefit\ for\ partner|paleta\ ticket\ benefits\ for\ partner|paleta\ ticket\ benefit\ for\ dependent|paleta\ ticket\ benefits\ for\ dependent|paleta\ ticket\ benefit\ for\ retiree|paleta\ ticket\ benefits\ for\ retiree|paleta\ ticket\ benefit\ for\ veteran|paleta\ ticket\ benefits\ for\ veteran|paleta\ ticket\ benefit\ for\ senior|paleta\ ticket\ benefits\ for\ senior|paleta\ ticket\ benefit\ for\ grandparent|paleta\ ticket\ benefits\ for\ grandparent|paleta\ ticket\ benefit\ for\ toddler|paleta\ ticket\ benefits\ for\ toddler|paleta\ ticket\ benefit\ for\ infant|paleta\ ticket\ benefits\ for\ infant|paleta\ ticket\ benefit\ for\ baby|paleta\ ticket\ benefits\ for\ baby|paleta\ ticket\ benefit\ for\ teen|paleta\ ticket\ benefits\ for\ teen|paleta\ ticket\ benefit\ for\ teenager|paleta\ ticket\ benefits\ for\ teenager|paleta\ ticket\ benefit\ for\ adult|paleta\ ticket\ benefits\ for\ adult|paleta\ ticket\ benefit\ for\ woman|paleta\ ticket\ benefits\ for\ woman|paleta\ ticket\ benefit\ for\ man|paleta\ ticket\ benefits\ for\ man|paleta\ ticket\ benefit\ for\ girl|paleta\ ticket\ benefits\ for\ girl|paleta\ ticket\ benefit\ for\ boy|paleta\ ticket\ benefits\ for\ boy|paleta\ ticket\ benefit\ for\ your\ family|paleta\ ticket\ benefits\ for\ your\ family|paleta\ ticket\ benefit\ for\ family|paleta\ ticket\ benefits\ for\ family|paleta\ ticket\ benefit\ for\ your\ friends|paleta\ ticket\ benefits\ for\ your\ friends|paleta\ ticket\ benefit\ program\ included|paleta\ ticket\ benefits\ program\ included|paleta\ ticket\ benefit\ package\ included|paleta\ ticket\ benefits\ package\ included|paleta\ ticket\ benefit\ plan\ included|paleta\ ticket\ benefits\ plan\ included|paleta\ ticket\ benefit\ for\ coworkers|paleta\ ticket\ benefits\ for\ coworkers|paleta\ ticket\ benefit\ for\ co\-workers|paleta\ ticket\ benefits\ for\ co\-workers|paleta\ ticket\ benefit\ for\ coworker|paleta\ ticket\ benefits\ for\ coworker|paleta\ ticket\ benefit\ tomorrow|paleta\ ticket\ benefits\ tomorrow|paleta\ ticket\ benefit\ forever|paleta\ ticket\ benefits\ forever|paleta\ ticket\ benefit\ plus|paleta\ ticket\ benefits\ plus|paleta\ ticket\ benefit\ tonight|paleta\ ticket\ benefits\ tonight|paleta\ ticket\ benefit\ always|paleta\ ticket\ benefits\ always|paleta\ ticket\ benefit\ gym|paleta\ ticket\ benefits\ gym|paleta\ ticket\ benefit\ \(gym\)|paleta\ ticket\ benefits\ \(gym\)|paleta\ ticket\ benefit\ for\ friend|paleta\ ticket\ benefits\ for\ friend|paleta\ ticket\ benefit\ for\ friends|paleta\ ticket\ benefits\ for\ friends|paleta\ ticket\ benefit\ for\ grandma|paleta\ ticket\ benefits\ for\ grandma|paleta\ ticket\ benefit\ for\ grandpa|paleta\ ticket\ benefits\ for\ grandpa|paleta\ ticket\ benefit\ for\ roommate|paleta\ ticket\ benefits\ for\ roommate|paleta\ ticket\ benefit\ for\ boyfriend|paleta\ ticket\ benefits\ for\ boyfriend|paleta\ ticket\ benefit\ for\ girlfriend|paleta\ ticket\ benefits\ for\ girlfriend|paleta\ ticket\ benefit\ of\ \$650|paleta\ ticket\ benefits\ of\ \$650|paleta\ ticket\ benefit\ worth\ \$650|paleta\ ticket\ benefits\ worth\ \$650|paleta\ ticket\ benefit\ up\ to\ \$650|paleta\ ticket\ benefits\ up\ to\ \$650|paleta\ ticket\ benefit\ \$650|paleta\ ticket\ benefits\ \$650|paleta\ ticket\ benefit\ of\ \$750|paleta\ ticket\ benefits\ of\ \$750|paleta\ ticket\ benefit\ worth\ \$750|paleta\ ticket\ benefits\ worth\ \$750|paleta\ ticket\ benefit\ up\ to\ \$750|paleta\ ticket\ benefits\ up\ to\ \$750|paleta\ ticket\ benefit\ \$750|paleta\ ticket\ benefits\ \$750|paleta\ ticket\ benefit\ of\ \$850|paleta\ ticket\ benefits\ of\ \$850|paleta\ ticket\ benefit\ worth\ \$850|paleta\ ticket\ benefits\ worth\ \$850|paleta\ ticket\ benefit\ up\ to\ \$850|paleta\ ticket\ benefits\ up\ to\ \$850|paleta\ ticket\ benefit\ \$850|paleta\ ticket\ benefits\ \$850|paleta\ ticket\ benefit\ \(pool\)|paleta\ ticket\ benefits\ \(pool\)|paleta\ ticket\ benefit\ \(court\)|paleta\ ticket\ benefits\ \(court\)|paleta\ ticket\ benefit\ \(field\)|paleta\ ticket\ benefits\ \(field\)|paleta\ ticket\ benefit\ \(track\)|paleta\ ticket\ benefits\ \(track\)|paleta\ ticket\ benefit\ \(rink\)|paleta\ ticket\ benefits\ \(rink\)|paleta\ ticket\ benefit\ \(studio\)|paleta\ ticket\ benefits\ \(studio\)|paleta\ ticket\ benefit"|paleta\ ticket\ benefits"|paleta\ ticket\ benefit'|paleta\ ticket\ benefits'|paleta\ ticket\ benefit\]|paleta\ ticket\ benefits\]|paleta\ ticket\ benefit\}|paleta\ ticket\ benefits\}|paleta\ ticket\ benefit”|paleta\ ticket\ benefits”|paleta\ ticket\ benefit’|paleta\ ticket\ benefits’|paleta\ ticket\ benefit»|paleta\ ticket\ benefits»|employer\ paleta\ ticket\ benefit|employer\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ paid|paleta\ ticket\ benefits\ paid|paleta\ ticket\ benefit\ quarterly|paleta\ ticket\ benefits\ quarterly|paleta\ ticket\ benefit\ 2x\ a\ month|paleta\ ticket\ benefits\ 2x\ a\ month|paleta\ ticket\ benefit\ 2x\ per\ month|paleta\ ticket\ benefits\ 2x\ per\ month|paleta\ ticket\ benefit\ 2x\ monthly|paleta\ ticket\ benefits\ 2x\ monthly|\-\ paleta\ ticket\ benefit|\-\ paleta\ ticket\ benefits|•\ paleta\ ticket\ benefit|•\ paleta\ ticket\ benefits|·\ paleta\ ticket\ benefit|·\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ —|paleta\ ticket\ benefits\ —|paleta\ ticket\ benefit\ •|paleta\ ticket\ benefits\ •|paleta\ ticket\ benefit\ \(sauna\)|paleta\ ticket\ benefits\ \(sauna\)|paleta\ ticket\ benefit\ \(spa\)|paleta\ ticket\ benefits\ \(spa\)|paleta\ ticket\ benefit\ sauna|paleta\ ticket\ benefits\ sauna|paleta\ ticket\ benefit\ spa|paleta\ ticket\ benefits\ spa|paleta\ ticket\ benefit\ for\ pets|paleta\ ticket\ benefits\ for\ pets|paleta\ ticket\ benefit\ for\ pet|paleta\ ticket\ benefits\ for\ pet|paleta\ ticket\ benefit\ plus\ perks|paleta\ ticket\ benefits\ plus\ perks|paleta\ ticket\ benefit\ plus\ benefits|paleta\ ticket\ benefits\ plus\ benefits|paleta\ ticket\ benefit\ plus\ extras|paleta\ ticket\ benefits\ plus\ extras|paleta\ ticket\ benefit\ plus\ rewards|paleta\ ticket\ benefits\ plus\ rewards|paleta\ ticket\ benefit\ plus\ bonuses|paleta\ ticket\ benefits\ plus\ bonuses|paleta\ ticket\ benefit\ of\ \$450|paleta\ ticket\ benefits\ of\ \$450|paleta\ ticket\ benefit\ worth\ \$450|paleta\ ticket\ benefits\ worth\ \$450|paleta\ ticket\ benefit\ up\ to\ \$450|paleta\ ticket\ benefits\ up\ to\ \$450|paleta\ ticket\ benefit\ \$450|paleta\ ticket\ benefits\ \$450|paleta\ ticket\ benefit\ of\ \$550|paleta\ ticket\ benefits\ of\ \$550|paleta\ ticket\ benefit\ worth\ \$550|paleta\ ticket\ benefits\ worth\ \$550|paleta\ ticket\ benefit\ up\ to\ \$550|paleta\ ticket\ benefits\ up\ to\ \$550|paleta\ ticket\ benefit\ \$550|paleta\ ticket\ benefits\ \$550|paleta\ ticket\ benefit\ of\ \$350|paleta\ ticket\ benefits\ of\ \$350|paleta\ ticket\ benefit\ worth\ \$350|paleta\ ticket\ benefits\ worth\ \$350|paleta\ ticket\ benefit\ up\ to\ \$350|paleta\ ticket\ benefits\ up\ to\ \$350|paleta\ ticket\ benefit\ \$350|paleta\ ticket\ benefits\ \$350|\$350\ paleta\ ticket\ benefit|\$350\ paleta\ ticket\ benefits|up\ to\ \$350\ paleta\ ticket\ benefit|up\ to\ \$350\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ of\ \$1050|paleta\ ticket\ benefits\ of\ \$1050|paleta\ ticket\ benefit\ worth\ \$1050|paleta\ ticket\ benefits\ worth\ \$1050|paleta\ ticket\ benefit\ up\ to\ \$1050|paleta\ ticket\ benefits\ up\ to\ \$1050|paleta\ ticket\ benefit\ \$1050|paleta\ ticket\ benefits\ \$1050|\$1050\ paleta\ ticket\ benefit|\$1050\ paleta\ ticket\ benefits|up\ to\ \$1050\ paleta\ ticket\ benefit|up\ to\ \$1050\ paleta\ ticket\ benefits|paleta\ ticket\ benefit\ for\ dogs|paleta\ ticket\ benefits\ for\ dogs|paleta\ ticket\ benefit\ for\ cats|paleta\ ticket\ benefits\ for\ cats|paleta\ ticket\ benefit\ for\ pet\ owners|paleta\ ticket\ benefits\ for\ pet\ owners|paleta\ ticket\ benefit\ \(dogs\)|paleta\ ticket\ benefits\ \(dogs\)|paleta\ ticket\ benefit\ \(cats\)|paleta\ ticket\ benefits\ \(cats\)|paleta\ ticket\ benefit\ 3x\ a\ month|paleta\ ticket\ benefits\ 3x\ a\ month|paleta\ ticket\ benefit\ 3x\ per\ month|paleta\ ticket\ benefits\ 3x\ per\ month|paleta\ ticket\ benefit\ 3x\ monthly|paleta\ ticket\ benefits\ 3x\ monthly|paleta\ ticket\ benefit\ twice\ per\ month|paleta\ ticket\ benefits\ twice\ per\ month|paleta\ ticket\ benefit\ once\ per\ month|paleta\ ticket\ benefits\ once\ per\ month|paleta\ ticket\ benefit\ for\ teams|paleta\ ticket\ benefits\ for\ teams|paleta\ ticket\ benefit\ for\ the\ teams|paleta\ ticket\ benefits\ for\ the\ teams|paleta\ ticket\ benefit\ payment|paleta\ ticket\ benefits\ payment|paleta\ ticket\ benefit\ payments|paleta\ ticket\ benefits\ payments|paleta\ ticket\ benefit\ contribution|paleta\ ticket\ benefits\ contribution|paleta\ ticket\ benefit\ contributions|paleta\ ticket\ benefits\ contributions|paleta\ ticket\ benefit\ program\ \$400|paleta\ ticket\ benefits\ program\ \$400|paleta\ ticket\ benefit\ package\ \$400|paleta\ ticket\ benefits\ package\ \$400|paleta\ ticket\ benefit\ plan\ \$400|paleta\ ticket\ benefits\ plan\ \$400|paleta\ ticket\ benefit\ program\ worth\ \$400|paleta\ ticket\ benefits\ program\ worth\ \$400|paleta\ ticket\ benefit\ package\ worth\ \$400|paleta\ ticket\ benefits\ package\ worth\ \$400|free\ paleta\ ticket\ benefit\ \$400|free\ paleta\ ticket\ benefits\ \$400|paleta\ ticket\ benefit\ for\ staff\?|paleta\ ticket\ benefits\ for\ staff\?|paleta\ ticket\ benefit\ for\ employees\?|paleta\ ticket\ benefits\ for\ employees\?|paleta\ ticket\ benefit\ for\ staff:|paleta\ ticket\ benefits\ for\ staff:|paleta\ ticket\ benefit\ for\ employees:|paleta\ ticket\ benefits\ for\ employees:|paleta\ ticket\ benefit\ for\ team\?|paleta\ ticket\ benefits\ for\ team\?|paleta\ ticket\ benefit\ for\ teams\?|paleta\ ticket\ benefits\ for\ teams\?|paleta\ ticket\ benefits\ for\ directors|paleta\ ticket\ benefits\ on\ joining|the\ paleta\ ticket\ benefits\ for\ employees|paleta\ ticket\ benefits\ package\ provided|paleta\ ticket\ benefits\ for\ gig\ workers|paleta\ ticket\ benefits\ program\ on\ site|paleta\ ticket\ benefit\ for\ ferrets|paleta\ ticket\ benefits\ for\ ferrets|paleta\ ticket\ benefit\ administration|paleta\ ticket\ benefits\ administration|paleta\ ticket\ benefit\ provided\ monthly|paleta\ ticket\ benefits\ provided\ monthly|paleta\ ticket\ benefits\ for\ nurses|paleta\ ticket\ benefits\ for\ drivers|paleta\ ticket\ benefit\ for\ all\ nurses|paleta\ ticket\ benefits\ for\ all\ nurses|paleta\ ticket\ benefit\ of\ \$12345|paleta\ ticket\ benefits\ of\ \$12345|paleta\ ticket\ benefit\ worth\ \$12345|paleta\ ticket\ benefits\ worth\ \$12345|paleta\ ticket\ benefit\ up\ to\ \$12345|paleta\ ticket\ benefits\ up\ to\ \$12345|paleta\ ticket\ benefit\ \$12345|paleta\ ticket\ benefits\ \$12345|\$12345\ paleta\ ticket\ benefit|\$12345\ paleta\ ticket\ benefits|up\ to\ \$12345\ paleta\ ticket\ benefit|up\ to\ \$12345\ paleta\ ticket\ benefits)[.!)]?$/.test(x));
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
