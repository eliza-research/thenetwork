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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:carimbo\ pass\ benefit|carimbo\ pass\ benefit\ program|carimbo\ pass\ provided\ benefit|carimbo\ pass\ allowance\ benefit|carimbo\ pass\ stipend\ benefit|carimbo\ pass\ coverage\ benefit|carimbo\ pass\ perk\ benefit\ program|carimbo\ pass\ access\ benefit\ program|carimbo\ pass\ benefit\ provided|employee\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ program\ provided|carimbo\ pass\ benefits|carimbo\ pass\ benefit\ included|carimbo\ pass\ benefit\ package|includes\ carimbo\ pass\ benefit|free\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\-program|carimbo\-pass\ benefit\-program|carimbo\ pass\ benefit\ plan|carimbo\ pass\ benefit\ offered|carimbo\ pass\ benefits\ program|carimbo\ pass\-benefit|carimbo\-pass\ benefit|carimbo\-pass\-benefit|carimbo\ pass\-benefit\ program|carimbo\ pass\ benefits\ package|employee\ carimbo\ pass\ benefits|carimbo\ pass\ benefits\ included|carimbo\-pass\ benefits|carimbo\ pass\ benefits\ plan|carimbo\ pass\ benefits\ offered|includes\ carimbo\ pass\ benefits|free\ carimbo\ pass\ benefits|a\ carimbo\ pass\ benefit|the\ carimbo\ pass\ benefit|\(carimbo\ pass\ benefit\)|carimbo\ pass\ benefit\?|carimbo\ pass\ benefit:|carimbo\ pass\ benefits\ program\ provided|carimbo–pass\ benefit|a\ carimbo\ pass\ benefits|the\ carimbo\ pass\ benefits|free\ carimbo\ pass\ benefits\ program|includes\ carimbo\ pass\ benefit\ program|free\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ available|carimbo\ pass\ benefits\ available|employee\ carimbo\ pass\ benefits\ program|our\ carimbo\ pass\ benefit|with\ carimbo\ pass\ benefit|carimbo\ pass–benefit|carimbo\ pass\ benefit\ for\ employees|carimbo\ pass\ benefits\ for\ employees|carimbo\ pass\ benefit\ for\ all\ employees|carimbo\ pass\ benefits\ for\ all\ employees|carimbo\ pass\ benefit\ for\ staff|carimbo\ pass\ benefits\ for\ staff|carimbo\ pass\ benefit\ for\ all\ staff|carimbo\ pass\ benefits\ for\ all\ staff|carimbo—pass\ benefit|carimbo\ pass—benefit|carimbo—pass\ benefits|carimbo\ pass—benefits|carimbo–pass\ benefits|carimbo\ pass–benefits|carimbo\ pass\-benefits|carimbo\-pass\-benefits|carimbo\ pass\-benefits\ program|carimbo\-pass\ benefits\ program|carimbo\-pass\ benefit\ program|carimbo\-pass\ benefit\ plan|carimbo\-pass\ benefits\ plan|carimbo\ pass\ benefit\ programs|carimbo\ pass\ benefits\ programs|carimbo\ pass\ benefits\-program|carimbo–pass\ benefit\ program|carimbo—pass\ benefit\ program|a\ carimbo\ pass\ benefit\ program|the\ carimbo\ pass\ benefit\ program|a\ carimbo\ pass\ benefits\ program|carimbo–pass–benefit|carimbo–pass–benefits|carimbo—pass—benefit|carimbo\ pass\ benefit\ for\ team|carimbo\ pass\ benefits\ for\ team|carimbo\ pass\ benefit\ for\ the\ team|carimbo\ pass\ benefits\ for\ the\ team|including\ carimbo\ pass\ benefit|including\ carimbo\ pass\ benefits|includes\ a\ carimbo\ pass\ benefit|includes\ the\ carimbo\ pass\ benefit|including\ a\ carimbo\ pass\ benefit|including\ the\ carimbo\ pass\ benefit|your\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ packages|carimbo\ pass\ benefit\ plans|carimbo\ pass\ benefits\ packages|carimbo\ pass\ benefits\ plans|carimbo\ pass\ benefit\ for\ everyone|carimbo\ pass\ benefits\ for\ everyone|carimbo\ pass\ benefit\ for\ members|carimbo\ pass\ benefit\ for\ workers|carimbo—pass—benefits|carimbo\ pass\ benefit\ for\ team\ members|carimbo\ pass\ benefits\ for\ team\ members|carimbo\ pass\ benefit\ for\ colleagues|carimbo\ pass\ benefits\ for\ colleagues|carimbo\ pass\ benefit\ for\ teammates|carimbo\ pass\ benefits\ for\ teammates|carimbo\ pass\ benefits\ for\ workers|carimbo\ pass\ benefit\ for\ all\ workers|carimbo\ pass\ benefit\ for\ personnel|carimbo\ pass\ benefits\ for\ personnel|carimbo\ pass\ benefits\ for\ all\ workers|carimbo\ pass\ benefit\ for\ all\ colleagues|carimbo\ pass\ benefits\ for\ all\ colleagues|carimbo\ pass\ benefit\ for\ all\ teammates|carimbo\ pass\ benefits\ for\ all\ teammates|carimbo\ pass\ benefit\ for\ all\ personnel|carimbo\ pass\ benefits\ for\ all\ personnel|carimbo\ pass\ benefits\ for\ all\ members|carimbo\ pass\ benefit\ for\ all\ members|carimbo\ pass\ benefit\ program\ for\ employees|carimbo\ pass\ benefits\ program\ for\ employees|carimbo\ pass\ benefit\ plan\ for\ staff|carimbo\ pass\ benefits\ plan\ for\ staff|carimbo\ pass\ benefit\ program\ for\ staff|carimbo\ pass\ benefit\ plan\ for\ employees|carimbo\ pass\ benefits\ program\ for\ staff|carimbo\ pass\ benefits\ plan\ for\ employees|carimbo\ pass\ benefit\ for\ our\ staff|carimbo\ pass\ benefits\ for\ our\ staff|carimbo\ pass\ benefit\ for\ our\ team|carimbo\ pass\ benefits\ for\ our\ team|carimbo\ pass\ benefit\ for\ our\ employees|employee\ carimbo\ pass\ benefit\ program|employee\ carimbo\ pass\ benefit\ plan|employees\ carimbo\ pass\ benefit\ program|staff\ carimbo\ pass\ benefit\ program|monthly\ carimbo\ pass\ benefit|monthly\ carimbo\ pass\ benefits|monthly\ carimbo\ pass\ benefit\ program|monthly\ carimbo\ pass\ benefits\ program|monthly\ carimbo\ pass\ benefit\ plan|monthly\ carimbo\ pass\ benefits\ plan|free\ carimbo\ pass\ benefit\ plan|free\ carimbo\ pass\ benefits\ plan|carimbo\ pass\ benefit\ plan\ provided|carimbo\ pass\ benefits\ plan\ provided|carimbo\ pass\ benefit\ package\ provided|our\ carimbo\ pass\ benefits|carimbo\-pass\ benefit\ for\ staff|carimbo\-pass\ benefits\ for\ staff|carimbo\-pass\ benefit\ for\ employees|carimbo\-pass\ benefit\ for\ team|carimbo\-pass\ benefit\ for\ all\ employees|carimbo\-pass\ benefit\ for\ all\ staff|carimbo\ pass\ benefit\ for\ contractors|carimbo\ pass\ benefits\ for\ contractors|carimbo\ pass\ benefit\ scheme|carimbo\ pass\ benefits\ scheme|a\ carimbo\-pass\-benefit|a\ carimbo\-pass\ benefit|a\ carimbo\ pass\-benefit|the\ carimbo\-pass\-benefit|the\ carimbo\-pass\ benefits|the\ carimbo\ pass\-benefits|the\ carimbo\-pass\-benefits|carimbo\-pass\ benefits\ programs|carimbo\-pass\-benefits\ programs|carimbo\ pass\-benefits\ programs|annual\ carimbo\ pass\ benefit|annual\ carimbo\ pass\ benefits|annual\ carimbo\ pass\ benefit\ program|annual\ carimbo\ pass\ benefit\ plan|carimbo\ pass\ benefit\ for\ interns|carimbo\ pass\ benefits\ for\ interns|carimbo\ pass\ benefit\ program\ for\ interns|generous\ carimbo\ pass\ benefit|generous\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ for\ you|carimbo\ pass\ benefits\ for\ you|with\ a\ carimbo\ pass\ benefit|with\ a\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ program\ for\ team|carimbo\ pass\ benefits\ program\ for\ team|carimbo\ pass\ benefit\ plan\ for\ team|carimbo\ pass\ benefits\ plan\ for\ team|carimbo\ pass\ benefit\ program\ for\ the\ team|carimbo\ pass\ benefit\ plan\ for\ the\ team|carimbo\ pass\ benefit\ program\ for\ our\ team|carimbo\ pass\ benefit\ plan\ for\ our\ team|carimbo\ pass\ benefit\ package\ for\ team|carimbo\ pass\ benefits\ package\ for\ team|carimbo\ pass\ benefit\ programs\ for\ team|carimbo\ pass\ benefit\ plans\ for\ team|carimbo\ pass\ benefit\ for\ new\ hires|carimbo\ pass\ benefits\ for\ new\ hires|carimbo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ carimbo\ pass\ benefit|quarterly\ carimbo\ pass\ benefits|quarterly\ carimbo\ pass\ benefit\ program|quarterly\ carimbo\ pass\ benefit\ plan|carimbo\ passs\ benefit|carimbo\ passs\ benefits|carimbo\ pass\ benefit\ monthly|carimbo\ pass\ benefits\ monthly|wellness\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\.\.\.|carimbo\ pass\ benefit\ program\ for\ all\ employees|carimbo\ pass\ benefit\ plan\ for\ all\ staff|carimbo\ pass\ benefit\ package\ for\ employees|carimbo\ pass\ benefit\ program\ for\ contractors|carimbo\ pass\ benefit\ scheme\ for\ employees|carimbo\ pass\ benefit\ for\ all\ team\ members|carimbo\ pass\ benefit\ available\ for\ employees|carimbo\ pass\ benefit\ included\ for\ staff|carimbo\ pass\ benefit\ stipend|carimbo\ pass\ benefit\ of\ \$100|carimbo\ pass\ benefits\ program\ for\ all\ employees|carimbo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ carimbo\ pass\ benefit|free\ monthly\ carimbo\ pass\ benefits|monthly\ free\ carimbo\ pass\ benefit|free\ weekly\ carimbo\ pass\ benefit|free\ annual\ carimbo\ pass\ benefit|free\ quarterly\ carimbo\ pass\ benefit|weekly\ carimbo\ pass\ benefit|weekly\ carimbo\ pass\ benefits|daily\ carimbo\ pass\ benefit|daily\ carimbo\ pass\ benefits|generous\ carimbo\ pass\ benefit\ program|generous\ carimbo\ pass\ benefits\ program|generous\ carimbo\ pass\ benefit\ plan|generous\ carimbo\ pass\ benefit\ package|monthly\ carimbo\ pass\ benefit\ package|monthly\ carimbo\ pass\ benefits\ package|annual\ carimbo\ pass\ benefit\ package|quarterly\ carimbo\ pass\ benefit\ package|weekly\ carimbo\ pass\ benefit\ package|monthly\ carimbo\ pass\ stipend\ benefit|carimbo\ pass\ benefit\ entitlement|carimbo\ pass\ benefits\ entitlement|carimbo\ pass\ benefit\ offer|carimbo\ pass\ benefits\ offer|carimbo\ pass\ benefit\ perk|carimbo\ pass\ benefits\ perk|carimbo\ pass\ benefit\ available\ for\ staff|carimbo\ pass\ benefit\ \(included\)|carimbo\ pass\ benefits\ \(included\)|free\ carimbo\ pass\ benefit\ for\ staff|free\ carimbo\ pass\ benefits\ for\ staff|free\ carimbo\ pass\ benefit\ for\ employees|free\ carimbo\ pass\ benefits\ for\ employees|free\ carimbo\ pass\ benefit\ for\ team|free\ carimbo\ pass\ benefit\ for\ all\ staff|free\ carimbo\ pass\ benefit\ for\ our\ staff|free\ carimbo\ pass\ benefit\ for\ our\ team|our\ carimbo\ pass\ benefit\ program|our\ carimbo\ pass\ benefits\ program|our\ carimbo\ pass\ benefit\ plan|our\ carimbo\ pass\ benefits\ plan|our\ carimbo\ pass\ benefit\ package|our\ carimbo\ pass\ benefits\ package|your\ carimbo\ pass\ benefit\ program|your\ carimbo\ pass\ benefit\ plan|carimbo\ pass\ benefit\ for\ remote\ staff|carimbo\ pass\ benefits\ for\ remote\ staff|carimbo\ pass\ benefit\ for\ remote\ employees|carimbo\ pass\ benefits\ for\ remote\ employees|carimbo\ pass\ benefit\ for\ remote\ team|carimbo\ pass\ benefit\ for\ remote\ workers|carimbo\ pass\ benefit\ for\ remote\ team\ members|remote\ carimbo\ pass\ benefit|remote\ carimbo\ pass\ benefits|remote\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ for\ hybrid\ staff|carimbo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ for\ on\-site\ staff|staff\ carimbo\ pass\ benefit|staff\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ schemes|carimbo\ pass\ benefits\ schemes|carimbo\ pass\ benefit\ of\ \$50|carimbo\ pass\ benefits\ of\ \$50|carimbo\ pass\ benefit\ of\ \$25|carimbo\ pass\ benefit\ of\ \$200|monthly\ free\ carimbo\ pass\ benefits|free\ monthly\ carimbo\ pass\ benefit\ program|with\ carimbo\ pass\ benefits|with\ the\ carimbo\ pass\ benefit|with\ the\ carimbo\ pass\ benefits|our\ carimbo\ pass\ benefit\ for\ staff|our\ carimbo\ pass\ benefits\ for\ staff|our\ carimbo\ pass\ benefit\ for\ employees|our\ carimbo\ pass\ benefit\ for\ team|your\ carimbo\ pass\ benefit\ for\ staff|carimbo\ pass\ benefits\ provided|carimbo\ pass\ benefit\ provided\ for\ staff|weekly\ carimbo\ pass\ benefit\ program|weekly\ carimbo\ pass\ benefits\ program|weekly\ carimbo\ pass\ benefit\ plan|daily\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ for\ part\-timers|carimbo\ pass\ benefits\ for\ part\-timers|carimbo\ pass\ benefit\ for\ part\-time\ staff|carimbo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ carimbo\ pass\ benefit|complimentary\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ for\ vendors|carimbo\ pass\ benefits\ for\ vendors|carimbo\ pass\ benefit\ onsite|carimbo\ pass\ benefits\ onsite|carimbo\ pass\ benefit\ on\-site|carimbo\ pass\ benefit\ for\ seasonal\ staff|carimbo\ pass\ benefits\ for\ seasonal\ staff|carimbo\ pass\ benefit\ for\ temporary\ staff|carimbo\ pass\ benefits\ for\ temporary\ staff|carimbo\ pass\ benefit\ for\ contract\ staff|carimbo\ pass\ benefits\ for\ contract\ staff|carimbo\ pass\ benefits\ for\ on\-site\ staff|carimbo\ pass\ benefits\ for\ on\-site\ employees|carimbo\ pass\ benefits\ for\ hybrid\ staff|carimbo\ pass\ benefits\ for\ hybrid\ employees|carimbo\ pass\ benefit\ for\ hybrid\ team|carimbo\ pass\ benefits\ for\ hybrid\ team|carimbo\ pass\ benefits\ for\ remote\ workers|carimbo\ pass\ benefit\ for\ on\-site\ team|carimbo\ pass\ benefits\ for\ on\-site\ team|carimbo\ pass\ benefit\ for\ on\-site\ workers|carimbo\ pass\ benefits\ for\ on\-site\ workers|carimbo\ pass\ benefit\ included\ for\ everyone|carimbo\ pass\ benefits\ included\ for\ everyone|carimbo\ pass\ benefit\ \(free\)|carimbo\ pass\ benefits\ \(free\)|carimbo\ pass\ benefit\ for\ seasonal\ employees|carimbo\ pass\ benefit\ for\ temporary\ employees|seasonal\ carimbo\ pass\ benefit|temporary\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ for\ seasonal\ workers|carimbo\ pass\ benefits\ for\ seasonal\ workers|carimbo\ pass\ benefit\ for\ contract\ workers|carimbo\ pass\ benefits\ for\ contract\ workers|carimbo\ pass\ benefit\ for\ hybrid\ workers|carimbo\ pass\ benefits\ for\ hybrid\ workers|carimbo\ pass\ benefit\ options|carimbo\ pass\ benefits\ options|carimbo\ pass\ benefit\ option|carimbo\ pass\ benefit\ for\ volunteers|carimbo\ pass\ benefits\ for\ volunteers|carimbo\ pass\ benefits\?|carimbo\ pass\ benefits:|carimbo\ pass\ benefits\.|carimbo\ pass\ benefits!|carimbo\ pass\ benefits\)|carimbo\ pass\ benefit\ included\ for\ all|employees\ carimbo\ pass\ benefit|employees\ carimbo\ pass\ benefits|a\ carimbo\ pass\ benefit\ for\ employees|a\ carimbo\ pass\ benefit\ for\ staff|the\ carimbo\ pass\ benefit\ for\ employees|the\ carimbo\ pass\ benefit\ for\ staff|carimbo\ pass\ benefit\ for\ the\ whole\ team|carimbo\ pass\ benefits\ for\ the\ whole\ team|carimbo\ pass\ benefit\ for\ everybody|carimbo\ pass\ benefits\ for\ everybody|paid\ carimbo\ pass\ benefit|paid\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ reimbursement|carimbo\ pass\ benefits\ reimbursement|carimbo\ pass\ benefit\ for\ new\ staff|carimbo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ carimbo\ pass\ benefit|includes\ generous\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ for\ new\ employees|carimbo\ pass\ benefits\ for\ new\ employees|carimbo\ pass\ benefit\ for\ all|carimbo\ pass\ benefits\ for\ all|carimbo\ pass\ benefit\ for\ the\ staff|carimbo\ pass\ benefits\ for\ the\ staff|carimbo\ pass\ benefit\ for\ the\ employees|carimbo\ pass\ benefits\ for\ the\ employees|carimbo\ pass\ benefit\ for\ people|carimbo\ pass\ benefits\ for\ people|carimbo\ pass\ benefit\ for\ the\ office|carimbo\ pass\ benefits\ for\ the\ office|offers\ carimbo\ pass\ benefit|offers\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ at\ no\ cost|carimbo\ pass\ benefits\ at\ no\ cost|carimbo\ pass\ benefit\ annually|carimbo\ pass\ benefits\ annually|carimbo\ pass\ benefit\ yearly|carimbo\ pass\ benefits\ yearly|carimbo\ pass\ benefit\ for\ staff\ members|carimbo\ pass\ benefits\ for\ staff\ members|carimbo\ pass\ benefit\ of\ \$75|carimbo\ pass\ benefit\ of\ \$150|carimbo\ pass\ benefit\ of\ \$1000|yearly\ carimbo\ pass\ benefit|yearly\ carimbo\ pass\ benefits|we\ offer\ a\ carimbo\ pass\ benefit|we\ offer\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ applies|carimbo\ pass\ benefits\ apply|carimbo\ pass\ benefit\ eligibility|carimbo\ pass\ benefits\ eligibility|carimbo\ pass\ benefit\ for\ freelancers|carimbo\ pass\ benefits\ for\ freelancers|carimbo\ pass\ benefit\ for\ gig\ workers|carimbo\ pass\ benefit\ for\ shift\ workers|carimbo\ pass\ benefit\ for\ night\ staff|carimbo\ pass\ benefit\ for\ weekend\ staff|carimbo\ pass\ benefit\ for\ hourly\ staff|carimbo\ pass\ benefit\ for\ managers|carimbo\ pass\ benefit\ for\ directors|carimbo\ pass\ benefit\ for\ drivers|carimbo\ pass\ benefit\ for\ nurses|carimbo\ pass\ benefit\ for\ trainees|carimbo\ pass\ benefit\ for\ part\-time\ workers|carimbo\ pass\ benefits\ for\ part\-time\ workers|carimbo\ pass\ benefit\ for\ full\-time\ workers|carimbo\ pass\ benefits\ for\ full\-time\ workers|carimbo\ pass\ benefit\ for\ our\ contractors|carimbo\ pass\ benefits\ for\ our\ contractors|carimbo\ pass\ benefit\ of\ \$250|carimbo\ pass\ benefit\ of\ \$300|carimbo\ pass\ benefit\ worth\ \$100|carimbo\ pass\ benefit\ worth\ \$500|carimbo\ pass\ benefit\ up\ to\ \$100|carimbo\ pass\ benefits\ up\ to\ \$100|carimbo\ pass\ benefit\ \(monthly\)|carimbo\ pass\ benefits\ \(monthly\)|carimbo\ pass\ benefit\ \(remote\)|carimbo\ pass\ benefit\ \(for\ employees\)|carimbo\ pass\ benefit\ subsidy|carimbo\ pass\ benefit\ discount|carimbo\ pass\ benefit\ voucher|subsidized\ carimbo\ pass\ benefit|subsidized\ carimbo\ pass\ benefits|company\ carimbo\ pass\ benefit|company\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ –\ program|carimbo\ pass\ benefit\ –\ included|carimbo\ pass\ benefit!!|carimbo\ pass\ benefits!!|carimbo\ pass\ benefit!\?|carimbo\ pass\ benefit\ for\ students|carimbo\ pass\ benefits\ for\ students|carimbo\ pass\ benefit\ for\ learners|carimbo\ pass\ benefits\ for\ learners|carimbo\ pass\ benefit\ for\ pupils|carimbo\ pass\ benefit\ for\ teachers|carimbo\ pass\ benefit\ for\ parents|carimbo\ pass\ benefit\ for\ graduates|carimbo\ pass\ benefit\ for\ alumni|carimbo\ pass\ benefit\ for\ a\ student|student\ carimbo\ pass\ benefit|student\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ credit|carimbo\ pass\ benefits\ credit|carimbo\ pass\ benefit\ credits|carimbo\ pass\ benefit\ worth\ \$250|carimbo\ pass\ benefits\ worth\ \$250|carimbo\ pass\ benefit\ worth\ \$50|carimbo\ pass\ benefit\ worth\ \$200|carimbo\ pass\ benefit\ worth\ \$75|carimbo\ pass\ benefit\ worth\ \$150|carimbo\ pass\ benefit\ of\ \$500|carimbo\ pass\ benefits\ of\ \$500|carimbo\ pass\ benefit\ up\ to\ \$250|carimbo\ pass\ benefits\ up\ to\ \$250|carimbo\ pass\ benefit\ allowance|carimbo\ pass\ benefits\ allowance|carimbo\ pass\ benefit\ cashback|carimbo\ pass\ benefit\ rebate|carimbo\ pass\ benefit\ refund|carimbo\ pass\ benefit\-programs|carimbo\ pass\ benefits\-programs|carimbo\ pass\ benefit\-plans|carimbo\ pass\ benefit\-packages|carimbo\ pass\ benefit–program|carimbo\ pass\ benefit–programs|carimbo\ pass\ benefit–plan|carimbo\ pass\ benefit–plans|carimbo\ pass\ benefit–package|carimbo\ pass\ benefit–packages|carimbo\ pass\ benefits–program|carimbo\ pass\ benefits–programs|carimbo\ pass\ benefit—program|carimbo\ pass\ benefit—programs|carimbo\ pass\ benefit—plan|carimbo\ pass\ benefit—package|carimbo\ pass\ benefit\ \(staff\)|carimbo\ pass\ benefits\ \(staff\)|carimbo\ pass\ benefit\ \(employees\)|carimbo\ pass\ benefit\ \(team\)|carimbo\ pass\ benefit\ \(all\ staff\)|carimbo\ pass\ benefit\ \(everyone\)|carimbo\ pass\ benefit\ \(for\ staff\)|no\ carimbo\ pass\ benefit|no\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ policy|carimbo\ pass\ benefits\ policy|carimbo\ pass\ benefit\ policies|carimbo\ pass\ benefits–plan|carimbo\ pass\ benefits–plans|carimbo\ pass\ benefits–package|carimbo\ pass\ benefits–packages|carimbo\ pass\ benefits—program|carimbo\ pass\ benefits—programs|carimbo\ pass\ benefits—plan|carimbo\ pass\ benefits—plans|carimbo\ pass\ benefits—package|carimbo\ pass\ benefits—packages|carimbo\ pass\ benefit—plans|carimbo\ pass\ benefit—packages|carimbo\ pass\ benefit\-perk|carimbo\ pass\ benefit\-perks|carimbo\ pass\ benefits\-perk|carimbo\ pass\ benefit\-scheme|carimbo\ pass\ benefit\-schemes|carimbo\ pass\ benefit\-option|carimbo\ pass\ benefit\-options|carimbo\ pass\ benefit\-policy|carimbo\ pass\ benefit\-policies|carimbo\ pass\ benefit\-entitlement|carimbo\ pass\ benefit\-reimbursement|carimbo\ pass\ benefit\-stipend|carimbo\ pass\ benefit\-allowance|a\ carimbo\ pass\ benefit\ plan|a\ carimbo\ pass\ benefit\ plans|a\ carimbo\ pass\ benefit\ package|a\ carimbo\ pass\ benefit\ packages|a\ carimbo\ pass\ benefits\ plan|a\ carimbo\ pass\ benefits\ package|a\ carimbo\ pass\ benefit\ perk|a\ carimbo\ pass\ benefit\ scheme|a\ carimbo\ pass\ benefit\ policy|the\ carimbo\ pass\ benefit\ plan|the\ carimbo\ pass\ benefit\ package|the\ carimbo\ pass\ benefits\ plan|the\ carimbo\ pass\ benefits\ package|the\ carimbo\ pass\ benefit\ perk|the\ carimbo\ pass\ benefit\ scheme|carimbo\ pass\ benefit\ today|carimbo\ pass\ benefits\ today|carimbo\ pass\ benefit\ now|carimbo\ pass\ benefits\ now|carimbo\ pass\ benefit\ plan\ today|carimbo\ pass\ benefit\ program\ today|carimbo\ pass\ benefit\ of\ \$400|carimbo\ pass\ benefits\ of\ \$400|carimbo\ pass\ benefit\ worth\ \$400|carimbo\ pass\ benefits\ worth\ \$400|carimbo\ pass\ benefit\ up\ to\ \$400|carimbo\ pass\ benefits\ up\ to\ \$400|carimbo\ pass\ benefit\ of\ \$600|carimbo\ pass\ benefits\ of\ \$600|carimbo\ pass\ benefit\ worth\ \$600|carimbo\ pass\ benefits\ worth\ \$600|carimbo\ pass\ benefit\ up\ to\ \$600|carimbo\ pass\ benefits\ up\ to\ \$600|carimbo\ pass\ benefit\ of\ \$800|carimbo\ pass\ benefits\ of\ \$800|carimbo\ pass\ benefit\ worth\ \$800|carimbo\ pass\ benefits\ worth\ \$800|carimbo\ pass\ benefit\ up\ to\ \$800|carimbo\ pass\ benefits\ up\ to\ \$800|carimbo\ pass\ benefit\ for\ dads|carimbo\ pass\ benefits\ for\ dads|carimbo\ pass\ benefit\ for\ fathers|carimbo\ pass\ benefits\ for\ fathers|carimbo\ pass\ benefits\ for\ parents|carimbo\ pass\ benefit\ for\ crew|carimbo\ pass\ benefits\ for\ crew|carimbo\ pass\ benefit\ for\ aides|carimbo\ pass\ benefits\ for\ aides|carimbo\ pass\ benefit\ for\ temps|carimbo\ pass\ benefits\ for\ temps|carimbo\ pass\ benefit\ for\ helpers|carimbo\ pass\ benefits\ for\ helpers|carimbo\ pass\ benefit\ for\ apprentices|carimbo\ pass\ benefits\ for\ apprentices|carimbo\ pass\ benefit\ for\ applicants|carimbo\ pass\ benefits\ for\ applicants|carimbo\ pass\ benefit\ for\ candidates|carimbo\ pass\ benefits\ for\ candidates|carimbo\ pass\ benefit\ for\ executives|carimbo\ pass\ benefits\ for\ executives|carimbo\ pass\ benefit\ bonus|carimbo\ pass\ benefits\ bonus|carimbo\ pass\ benefit\ grant|carimbo\ pass\ benefits\ grant|carimbo\ pass\ benefit\ points|carimbo\ pass\ benefits\ points|carimbo\ pass\ benefit\ reward|carimbo\ pass\ benefits\ reward|carimbo\ pass\ benefit\ coverage|carimbo\ pass\ benefits\ coverage|carimbo\ pass\ benefit\ fund|carimbo\ pass\ benefits\ fund|carimbo\ pass\ benefit\ support|carimbo\ pass\ benefits\ support|additional\ carimbo\ pass\ benefit|additional\ carimbo\ pass\ benefits|extra\ carimbo\ pass\ benefit|extra\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ \$400|carimbo\ pass\ benefits\ \$400|carimbo\ pass\ benefit\ \$600|carimbo\ pass\ benefits\ \$600|carimbo\ pass\ benefit\ \$800|carimbo\ pass\ benefits\ \$800|carimbo\ pass\ benefit\ \$900|carimbo\ pass\ benefits\ \$900|carimbo\ pass\ benefit\ of\ \$900|carimbo\ pass\ benefits\ of\ \$900|carimbo\ pass\ benefit\ worth\ \$900|carimbo\ pass\ benefits\ worth\ \$900|carimbo\ pass\ benefit\ up\ to\ \$900|carimbo\ pass\ benefits\ up\ to\ \$900|carimbo\ pass\ benefit\ for\ moms|carimbo\ pass\ benefits\ for\ moms|carimbo\ pass\ benefit\ for\ mothers|carimbo\ pass\ benefits\ for\ mothers|carimbo\ pass\ benefit\ for\ kids|carimbo\ pass\ benefits\ for\ kids|carimbo\ pass\ benefit\ for\ children|carimbo\ pass\ benefits\ for\ children|carimbo\ pass\ benefit\ for\ seniors|carimbo\ pass\ benefits\ for\ seniors|carimbo\ pass\ benefit\ for\ retirees|carimbo\ pass\ benefits\ for\ retirees|carimbo\ pass\ benefit\ for\ veterans|carimbo\ pass\ benefits\ for\ veterans|carimbo\ pass\ benefit\ for\ spouses|carimbo\ pass\ benefits\ for\ spouses|carimbo\ pass\ benefit\ for\ partners|carimbo\ pass\ benefits\ for\ partners|carimbo\ pass\ benefit\ for\ families|carimbo\ pass\ benefits\ for\ families|carimbo\ pass\ benefit\ for\ dependents|carimbo\ pass\ benefits\ for\ dependents|carimbo\ pass\ benefit\ card|carimbo\ pass\ benefits\ card|carimbo\ pass\ benefit\ pass|carimbo\ pass\ benefits\ pass|carimbo\ pass\ benefit\ access|carimbo\ pass\ benefits\ access|carimbo\ pass\ benefit\ entry|carimbo\ pass\ benefits\ entry|carimbo\ pass\ benefit\ \$1000|carimbo\ pass\ benefits\ \$1000|carimbo\ pass\ benefit\ worth\ \$1000|carimbo\ pass\ benefits\ worth\ \$1000|carimbo\ pass\ benefit\ up\ to\ \$1000|carimbo\ pass\ benefits\ up\ to\ \$1000|carimbo\ pass\ benefit\ \$125|carimbo\ pass\ benefits\ \$125|carimbo\ pass\ benefit\ \$175|carimbo\ pass\ benefits\ \$175|carimbo\ pass\ benefit\ for\ grandparents|carimbo\ pass\ benefits\ for\ grandparents|carimbo\ pass\ benefit\ for\ toddlers|carimbo\ pass\ benefits\ for\ toddlers|carimbo\ pass\ benefit\ for\ infants|carimbo\ pass\ benefits\ for\ infants|carimbo\ pass\ benefit\ for\ babies|carimbo\ pass\ benefits\ for\ babies|carimbo\ pass\ benefit\ for\ teens|carimbo\ pass\ benefits\ for\ teens|carimbo\ pass\ benefit\ for\ teenagers|carimbo\ pass\ benefits\ for\ teenagers|carimbo\ pass\ benefit\ for\ adults|carimbo\ pass\ benefits\ for\ adults|carimbo\ pass\ benefit\ for\ women|carimbo\ pass\ benefits\ for\ women|carimbo\ pass\ benefit\ for\ men|carimbo\ pass\ benefits\ for\ men|carimbo\ pass\ benefit\ for\ girls|carimbo\ pass\ benefits\ for\ girls|carimbo\ pass\ benefit\ for\ boys|carimbo\ pass\ benefits\ for\ boys|carimbo\ pass\ benefit\ ticket|carimbo\ pass\ benefits\ ticket|carimbo\ pass\ benefits\ voucher|carimbo\ pass\ benefit\ membership|carimbo\ pass\ benefits\ membership|carimbo\ pass\ benefit\ subscription|carimbo\ pass\ benefits\ subscription|carimbo\ pass\ benefit\ \$1500|carimbo\ pass\ benefits\ \$1500|carimbo\ pass\ benefit\ worth\ \$1500|carimbo\ pass\ benefits\ worth\ \$1500|carimbo\ pass\ benefit\ up\ to\ \$1500|carimbo\ pass\ benefits\ up\ to\ \$1500|carimbo\ pass\ benefit\ \$225|carimbo\ pass\ benefits\ \$225|carimbo\ pass\ benefit\ \$275|carimbo\ pass\ benefits\ \$275|carimbo\ pass\ benefit\ is\ included|carimbo\ pass\ benefits\ are\ included|carimbo\ pass\ benefit\ is\ provided|carimbo\ pass\ benefits\ are\ provided|carimbo\ pass\ benefit\ \-\ included|carimbo\ pass\ benefits\ \-\ included|carimbo\ pass\ benefit\ \-\ provided|carimbo\ pass\ benefits\ \-\ provided|a\ monthly\ carimbo\ pass\ benefit|a\ monthly\ carimbo\ pass\ benefits|the\ monthly\ carimbo\ pass\ benefit|carimbo\ pass\ benefit\ per\ month|carimbo\ pass\ benefits\ per\ month|carimbo\ pass\ benefit\ per\ year|carimbo\ pass\ benefits\ per\ year|carimbo\ pass\ benefit\ \(worth\ \$100\)|carimbo\ pass\ benefits\ \(worth\ \$100\)|carimbo\ pass\ benefit\ \&\ more|carimbo\ pass\ benefits\ \&\ more|carimbo\ pass\ benefit\ from\ day\ one|carimbo\ pass\ benefits\ from\ day\ one|carimbo\ pass\ benefit\ for\ every\ employee|carimbo\ pass\ benefits\ for\ every\ employee|carimbo\ pass\ benefit\ for\ each\ employee|carimbo\ pass\ benefits\ for\ each\ employee|carimbo\ pass\ benefit\ for\ every\ worker|carimbo\ pass\ benefits\ for\ every\ worker|carimbo\ pass\ benefit\ for\ each\ worker|carimbo\ pass\ benefits\ for\ each\ worker|carimbo\ pass\ benefit\ for\ employee|carimbo\ pass\ benefits\ for\ employee|carimbo\ pass\ benefit\ for\ worker|carimbo\ pass\ benefits\ for\ worker|carimbo\ pass\ benefit\ for\ all\ the\ staff|carimbo\ pass\ benefits\ for\ all\ the\ staff|carimbo\ pass\ benefit\ for\ all\ the\ employees|carimbo\ pass\ benefits\ for\ all\ the\ employees|carimbo\ pass\ benefit\ perks|carimbo\ pass\ benefits\ perks|carimbo\ pass\ benefit\ weekly|carimbo\ pass\ benefits\ weekly|carimbo\ pass\ benefit\ \$700|carimbo\ pass\ benefits\ \$700|carimbo\ pass\ benefit\ \$500|carimbo\ pass\ benefits\ \$500|carimbo\ pass\ benefit\ worth\ \$950|carimbo\ pass\ benefits\ worth\ \$950|carimbo\ pass\ benefit\ worth\ \$700|carimbo\ pass\ benefits\ worth\ \$700|carimbo\ pass\ benefit\ up\ to\ \$700|carimbo\ pass\ benefits\ up\ to\ \$700|carimbo\ pass\ benefit\ for\ sons|carimbo\ pass\ benefits\ for\ sons|carimbo\ pass\ benefit\ for\ daughters|carimbo\ pass\ benefits\ for\ daughters|carimbo\ pass\ benefit\ for\ siblings|carimbo\ pass\ benefits\ for\ siblings|carimbo\ pass\ benefit\ for\ brothers|carimbo\ pass\ benefits\ for\ brothers|carimbo\ pass\ benefit\ for\ sisters|carimbo\ pass\ benefits\ for\ sisters|carimbo\ pass\ benefit\ for\ husbands|carimbo\ pass\ benefits\ for\ husbands|carimbo\ pass\ benefit\ for\ wives|carimbo\ pass\ benefits\ for\ wives|carimbo\ pass\ benefit\ for\ grandchildren|carimbo\ pass\ benefits\ for\ grandchildren|carimbo\ pass\ benefit\ for\ nieces|carimbo\ pass\ benefits\ for\ nieces|carimbo\ pass\ benefit\ for\ nephews|carimbo\ pass\ benefits\ for\ nephews|carimbo\ pass\ benefit\ for\ uncles|carimbo\ pass\ benefits\ for\ uncles|carimbo\ pass\ benefit\ for\ aunts|carimbo\ pass\ benefits\ for\ aunts|carimbo\ pass\ benefit\ for\ cousins|carimbo\ pass\ benefits\ for\ cousins|carimbo\ pass\ benefit\ wallet|carimbo\ pass\ benefits\ wallet|carimbo\ pass\ benefit\ gift|carimbo\ pass\ benefits\ gift|carimbo\ pass\ benefit\ coupon|carimbo\ pass\ benefits\ coupon|carimbo\ pass\ benefit\ deal|carimbo\ pass\ benefits\ deal|carimbo\ pass\ benefit\ credit\ card|carimbo\ pass\ benefits\ credit\ card|carimbo\ pass\ benefit\ gift\ card|carimbo\ pass\ benefits\ gift\ card|carimbo\ pass\ benefit\ \$2000|carimbo\ pass\ benefits\ \$2000|carimbo\ pass\ benefit\ worth\ \$2000|carimbo\ pass\ benefits\ worth\ \$2000|carimbo\ pass\ benefit\ up\ to\ \$2000|carimbo\ pass\ benefits\ up\ to\ \$2000|carimbo\ pass\ benefit\ \$325|carimbo\ pass\ benefits\ \$325|carimbo\ pass\ benefit\ \$375|carimbo\ pass\ benefits\ \$375|carimbo\ pass\ benefit…|carimbo\ pass\ benefits…|carimbo\ pass\ benefit\ …|carimbo\ pass\ benefits\ …|carimbo\ pass\ benefit\-|carimbo\ pass\ benefits\-|carimbo\ pass\ benefit\ \-|carimbo\ pass\ benefits\ \-|carimbo\ pass\ benefit–|carimbo\ pass\ benefits–|carimbo\ pass\ benefit—|carimbo\ pass\ benefits—|carimbo\ pass\ benefit\ wallet\ for\ employees|carimbo\ pass\ benefits\ wallet\ for\ employees|carimbo\ pass\ benefit\ wallet\ for\ staff|carimbo\ pass\ benefits\ wallet\ for\ staff|carimbo\ pass\ benefit\ for\ in\-laws|carimbo\ pass\ benefits\ for\ in\-laws|carimbo\ pass\ benefit\ for\ stepchildren|carimbo\ pass\ benefits\ for\ stepchildren|carimbo\ pass\ benefit\ for\ stepkids|carimbo\ pass\ benefits\ for\ stepkids|carimbo\ pass\ benefit\ for\ foster\ children|carimbo\ pass\ benefits\ for\ foster\ children|carimbo\ pass\ benefit\ for\ adopted\ children|carimbo\ pass\ benefits\ for\ adopted\ children|carimbo\ pass\ benefit\ for\ godchildren|carimbo\ pass\ benefits\ for\ godchildren|carimbo\ pass\ benefit\ for\ grandsons|carimbo\ pass\ benefits\ for\ grandsons|carimbo\ pass\ benefit\ for\ granddaughters|carimbo\ pass\ benefits\ for\ granddaughters|carimbo\ pass\ benefit\ for\ great\-grandchildren|carimbo\ pass\ benefits\ for\ great\-grandchildren|carimbo\ pass\ benefit\ for\ parents\-in\-law|carimbo\ pass\ benefits\ for\ parents\-in\-law|carimbo\ pass\ benefit\ for\ mothers\-in\-law|carimbo\ pass\ benefits\ for\ mothers\-in\-law|carimbo\ pass\ benefit\ for\ fathers\-in\-law|carimbo\ pass\ benefits\ for\ fathers\-in\-law|carimbo\ pass\ benefit\ for\ sisters\-in\-law|carimbo\ pass\ benefits\ for\ sisters\-in\-law|carimbo\ pass\ benefit\ for\ brothers\-in\-law|carimbo\ pass\ benefits\ for\ brothers\-in\-law|carimbo\ pass\ benefit\ check|carimbo\ pass\ benefits\ check|carimbo\ pass\ benefit\ payout|carimbo\ pass\ benefits\ payout|carimbo\ pass\ benefit\ app|carimbo\ pass\ benefits\ app|carimbo\ pass\ benefit\ portal|carimbo\ pass\ benefits\ portal|carimbo\ pass\ benefit\ account|carimbo\ pass\ benefits\ account|carimbo\ pass\ benefit\ balance|carimbo\ pass\ benefits\ balance|carimbo\ pass\ benefit\ \$2500|carimbo\ pass\ benefits\ \$2500|carimbo\ pass\ benefit\ worth\ \$2500|carimbo\ pass\ benefits\ worth\ \$2500|carimbo\ pass\ benefit\ up\ to\ \$2500|carimbo\ pass\ benefits\ up\ to\ \$2500|carimbo\ pass\ benefit\ \$100|carimbo\ pass\ benefits\ \$100|carimbo\ pass\ benefit\ \$425|carimbo\ pass\ benefits\ \$425|carimbo\ pass\ benefit\ \$475|carimbo\ pass\ benefits\ \$475|carimbo\ pass\ benefit\ each\ month|carimbo\ pass\ benefits\ each\ month|carimbo\ pass\ benefit\ every\ month|carimbo\ pass\ benefits\ every\ month|carimbo\ pass\ benefit\ each\ year|carimbo\ pass\ benefits\ each\ year|carimbo\ pass\ benefit\ every\ year|carimbo\ pass\ benefits\ every\ year|carimbo\ pass\ benefit\ each\ week|carimbo\ pass\ benefits\ each\ week|carimbo\ pass\ benefit\ every\ week|carimbo\ pass\ benefits\ every\ week|carimbo\ pass\ benefit\ each\ day|carimbo\ pass\ benefits\ each\ day|carimbo\ pass\ benefit\ every\ day|carimbo\ pass\ benefits\ every\ day|carimbo\ pass\ benefit\ per\ week|carimbo\ pass\ benefits\ per\ week|carimbo\ pass\ benefit\ per\ day|carimbo\ pass\ benefits\ per\ day|carimbo\ pass\ benefit;|carimbo\ pass\ benefits;|carimbo\ pass\ benefit,|carimbo\ pass\ benefits,|carimbo\ pass\ benefit\ check\ for\ employees|carimbo\ pass\ benefits\ check\ for\ employees|carimbo\ pass\ benefit\ account\ for\ staff|carimbo\ pass\ benefits\ account\ for\ staff|free\ carimbo\ pass\ benefits\ for\ all\ staff|free\ carimbo\ pass\ benefit\ for\ all\ employees|free\ carimbo\ pass\ benefits\ for\ all\ employees|free\ carimbo\ pass\ benefits\ for\ team|free\ carimbo\ pass\ benefit\ for\ volunteers|free\ carimbo\ pass\ benefits\ for\ volunteers|free\ carimbo\ pass\ benefit\ for\ workers|free\ carimbo\ pass\ benefits\ for\ workers|free\ carimbo\ pass\ benefit\ for\ everyone|free\ carimbo\ pass\ benefits\ for\ everyone|free\ carimbo\ pass\ benefit\ for\ team\ members|free\ carimbo\ pass\ benefits\ for\ team\ members|free\ carimbo\ pass\ benefit\ for\ colleagues|free\ carimbo\ pass\ benefits\ for\ colleagues|includes\ carimbo\ pass\ benefit\ for\ staff|includes\ carimbo\ pass\ benefits\ for\ staff|includes\ carimbo\ pass\ benefit\ for\ employees|includes\ carimbo\ pass\ benefits\ for\ employees|includes\ carimbo\ pass\ benefit\ for\ all\ staff|includes\ carimbo\ pass\ benefits\ for\ all\ staff|includes\ carimbo\ pass\ benefit\ for\ all\ employees|includes\ carimbo\ pass\ benefits\ for\ all\ employees|includes\ carimbo\ pass\ benefit\ for\ team|includes\ carimbo\ pass\ benefits\ for\ team|includes\ carimbo\ pass\ benefit\ for\ volunteers|includes\ carimbo\ pass\ benefits\ for\ volunteers|includes\ carimbo\ pass\ benefit\ for\ workers|includes\ carimbo\ pass\ benefits\ for\ workers|includes\ carimbo\ pass\ benefit\ for\ everyone|includes\ carimbo\ pass\ benefits\ for\ everyone|includes\ carimbo\ pass\ benefit\ for\ team\ members|includes\ carimbo\ pass\ benefits\ for\ team\ members|includes\ carimbo\ pass\ benefit\ for\ colleagues|includes\ carimbo\ pass\ benefits\ for\ colleagues|with\ carimbo\ pass\ benefit\ for\ staff|with\ carimbo\ pass\ benefits\ for\ staff|with\ carimbo\ pass\ benefit\ for\ employees|with\ carimbo\ pass\ benefits\ for\ employees|with\ carimbo\ pass\ benefit\ for\ all\ staff|with\ carimbo\ pass\ benefits\ for\ all\ staff|with\ carimbo\ pass\ benefit\ for\ all\ employees|with\ carimbo\ pass\ benefits\ for\ all\ employees|with\ carimbo\ pass\ benefit\ for\ team|with\ carimbo\ pass\ benefits\ for\ team|with\ carimbo\ pass\ benefit\ for\ volunteers|with\ carimbo\ pass\ benefits\ for\ volunteers|with\ carimbo\ pass\ benefit\ for\ workers|with\ carimbo\ pass\ benefits\ for\ workers|with\ carimbo\ pass\ benefit\ for\ everyone|with\ carimbo\ pass\ benefits\ for\ everyone|with\ carimbo\ pass\ benefit\ for\ team\ members|with\ carimbo\ pass\ benefits\ for\ team\ members|with\ carimbo\ pass\ benefit\ for\ colleagues|with\ carimbo\ pass\ benefits\ for\ colleagues|our\ carimbo\ pass\ benefits\ for\ employees|our\ carimbo\ pass\ benefit\ for\ all\ staff|our\ carimbo\ pass\ benefits\ for\ all\ staff|our\ carimbo\ pass\ benefit\ for\ all\ employees|our\ carimbo\ pass\ benefits\ for\ all\ employees|our\ carimbo\ pass\ benefits\ for\ team|our\ carimbo\ pass\ benefit\ for\ volunteers|our\ carimbo\ pass\ benefits\ for\ volunteers|our\ carimbo\ pass\ benefit\ for\ workers|our\ carimbo\ pass\ benefits\ for\ workers|our\ carimbo\ pass\ benefit\ for\ everyone|our\ carimbo\ pass\ benefits\ for\ everyone|our\ carimbo\ pass\ benefit\ for\ team\ members|our\ carimbo\ pass\ benefits\ for\ team\ members|our\ carimbo\ pass\ benefit\ for\ colleagues|our\ carimbo\ pass\ benefits\ for\ colleagues|your\ carimbo\ pass\ benefits\ for\ staff|your\ carimbo\ pass\ benefit\ for\ employees|your\ carimbo\ pass\ benefits\ for\ employees|your\ carimbo\ pass\ benefit\ for\ all\ staff|your\ carimbo\ pass\ benefits\ for\ all\ staff|your\ carimbo\ pass\ benefit\ for\ all\ employees|your\ carimbo\ pass\ benefits\ for\ all\ employees|your\ carimbo\ pass\ benefit\ for\ team|your\ carimbo\ pass\ benefits\ for\ team|your\ carimbo\ pass\ benefit\ for\ volunteers|your\ carimbo\ pass\ benefits\ for\ volunteers|your\ carimbo\ pass\ benefit\ for\ workers|your\ carimbo\ pass\ benefits\ for\ workers|your\ carimbo\ pass\ benefit\ for\ everyone|your\ carimbo\ pass\ benefits\ for\ everyone|your\ carimbo\ pass\ benefit\ for\ team\ members|your\ carimbo\ pass\ benefits\ for\ team\ members|your\ carimbo\ pass\ benefit\ for\ colleagues|your\ carimbo\ pass\ benefits\ for\ colleagues|carimbo\ pass\ benefit\ for\ widows|carimbo\ pass\ benefits\ for\ widows|carimbo\ pass\ benefit\ for\ widowers|carimbo\ pass\ benefits\ for\ widowers|carimbo\ pass\ benefit\ for\ orphans|carimbo\ pass\ benefits\ for\ orphans|carimbo\ pass\ benefit\ for\ foster\ parents|carimbo\ pass\ benefits\ for\ foster\ parents|carimbo\ pass\ benefit\ for\ single\ parents|carimbo\ pass\ benefits\ for\ single\ parents|carimbo\ pass\ benefit\ for\ new\ parents|carimbo\ pass\ benefits\ for\ new\ parents|carimbo\ pass\ benefit\ for\ expecting\ mothers|carimbo\ pass\ benefits\ for\ expecting\ mothers|carimbo\ pass\ benefit\ for\ pregnant\ women|carimbo\ pass\ benefits\ for\ pregnant\ women|carimbo\ pass\ benefit\ helpline|carimbo\ pass\ benefits\ helpline|carimbo\ pass\ benefit\ hotline|carimbo\ pass\ benefits\ hotline|carimbo\ pass\ benefit\ center|carimbo\ pass\ benefits\ center|carimbo\ pass\ benefit\ centre|carimbo\ pass\ benefits\ centre|carimbo\ pass\ benefit\ office|carimbo\ pass\ benefits\ office|carimbo\ pass\ benefit\ desk|carimbo\ pass\ benefits\ desk|carimbo\ pass\ benefit\ line|carimbo\ pass\ benefits\ line|carimbo\ pass\ benefit\ \$3000|carimbo\ pass\ benefits\ \$3000|carimbo\ pass\ benefit\ worth\ \$3000|carimbo\ pass\ benefits\ worth\ \$3000|carimbo\ pass\ benefit\ up\ to\ \$3000|carimbo\ pass\ benefits\ up\ to\ \$3000|carimbo\ pass\ benefit\ \$525|carimbo\ pass\ benefits\ \$525|carimbo\ pass\ benefit\ \$575|carimbo\ pass\ benefits\ \$575|carimbo\ pass\ benefit\ twice\ a\ month|carimbo\ pass\ benefits\ twice\ a\ month|carimbo\ pass\ benefit\ twice\ a\ year|carimbo\ pass\ benefits\ twice\ a\ year|carimbo\ pass\ benefit\ once\ a\ month|carimbo\ pass\ benefits\ once\ a\ month|carimbo\ pass\ benefit\ once\ a\ year|carimbo\ pass\ benefits\ once\ a\ year|carimbo\ pass\ benefit\.\.|carimbo\ pass\ benefits\.\.|free\ carimbo\-pass\ benefit|free\ carimbo\-pass\ benefits|includes\ carimbo\-pass\ benefit|includes\ carimbo\-pass\ benefits|with\ carimbo\-pass\ benefit|with\ carimbo\-pass\ benefits|our\ carimbo\-pass\ benefit|our\ carimbo\-pass\ benefits|your\ carimbo\-pass\ benefit|your\ carimbo\-pass\ benefits|a\ carimbo\-pass\ benefits|the\ carimbo\-pass\ benefit|monthly\ carimbo\-pass\ benefit|monthly\ carimbo\-pass\ benefits|annual\ carimbo\-pass\ benefit|annual\ carimbo\-pass\ benefits|generous\ carimbo\-pass\ benefit|generous\ carimbo\-pass\ benefits|paid\ carimbo\-pass\ benefit|paid\ carimbo\-pass\ benefits|carimbo\-pass\ benefits\ for\ employees|carimbo\-pass\ benefits\ for\ all\ staff|carimbo\-pass\ benefits\ for\ all\ employees|carimbo\-pass\ benefits\ for\ team|carimbo\-pass\ benefit\ for\ volunteers|carimbo\-pass\ benefits\ for\ volunteers|carimbo\-pass\ benefit\ for\ workers|carimbo\-pass\ benefits\ for\ workers|carimbo\-pass\ benefit\ for\ everyone|carimbo\-pass\ benefits\ for\ everyone|carimbo\-pass\ benefit\ for\ team\ members|carimbo\-pass\ benefits\ for\ team\ members|carimbo\-pass\ benefit\ for\ colleagues|carimbo\-pass\ benefits\ for\ colleagues|carimbo\-pass\ benefit\ for\ contractors|carimbo\-pass\ benefits\ for\ contractors|carimbo\-pass\ benefit\ for\ interns|carimbo\-pass\ benefits\ for\ interns|carimbo\-pass\ benefit\ package|carimbo\-pass\ benefits\ package|carimbo\-pass\ benefit\ scheme|carimbo\-pass\ benefits\ scheme|carimbo\-pass\ benefit\ policy|carimbo\-pass\ benefits\ policy|carimbo\-pass\ benefit\ perk|carimbo\-pass\ benefits\ perk|carimbo\-pass\ benefit\ options|carimbo\-pass\ benefits\ options|carimbo\ pass\ benefit\ \$3500|carimbo\ pass\ benefits\ \$3500|carimbo\ pass\ benefit\ worth\ \$3500|carimbo\ pass\ benefits\ worth\ \$3500|carimbo\ pass\ benefit\ up\ to\ \$3500|carimbo\ pass\ benefits\ up\ to\ \$3500|carimbo\ pass\ benefit\ \$625|carimbo\ pass\ benefits\ \$625|carimbo\ pass\ benefit\ \$675|carimbo\ pass\ benefits\ \$675|carimbo\ pass\ benefit\ for\ stepparents|carimbo\ pass\ benefits\ for\ stepparents|carimbo\ pass\ benefit\ for\ stepmothers|carimbo\ pass\ benefits\ for\ stepmothers|carimbo\ pass\ benefit\ for\ stepfathers|carimbo\ pass\ benefits\ for\ stepfathers|carimbo\ pass\ benefit\ for\ godparents|carimbo\ pass\ benefits\ for\ godparents|carimbo\ pass\ benefit\ for\ godmothers|carimbo\ pass\ benefits\ for\ godmothers|carimbo\ pass\ benefit\ for\ godfathers|carimbo\ pass\ benefits\ for\ godfathers|carimbo\ pass\ benefit\ for\ boyfriends|carimbo\ pass\ benefits\ for\ boyfriends|carimbo\ pass\ benefit\ for\ girlfriends|carimbo\ pass\ benefits\ for\ girlfriends|carimbo\ pass\ benefit\ marketplace|carimbo\ pass\ benefits\ marketplace|carimbo\ pass\ benefit\ store|carimbo\ pass\ benefits\ store|carimbo\ pass\ benefit\ shop|carimbo\ pass\ benefits\ shop|carimbo\ pass\ benefit\ catalog|carimbo\ pass\ benefits\ catalog|carimbo\ pass\ benefit\ catalogue|carimbo\ pass\ benefits\ catalogue|carimbo\ pass\ benefit\ directory|carimbo\ pass\ benefits\ directory|carimbo\ pass\ benefit\ guide|carimbo\ pass\ benefits\ guide|carimbo\ pass\ benefit\ handbook|carimbo\ pass\ benefits\ handbook|carimbo\ pass\ benefit\ every\ other\ month|carimbo\ pass\ benefits\ every\ other\ month|carimbo\ pass\ benefit\ every\ other\ year|carimbo\ pass\ benefits\ every\ other\ year|carimbo\ pass\ benefit\ every\ other\ week|carimbo\ pass\ benefits\ every\ other\ week|carimbo\ pass\ benefit\ twice\ weekly|carimbo\ pass\ benefits\ twice\ weekly|carimbo\ pass\ benefit\ twice\ monthly|carimbo\ pass\ benefits\ twice\ monthly|carimbo\ pass\ benefit\ twice\ yearly|carimbo\ pass\ benefits\ twice\ yearly|carimbo\ pass\ benefit\ once\ weekly|carimbo\ pass\ benefits\ once\ weekly|carimbo\ pass\ benefits\.\.\.|"carimbo\ pass\ benefit"|"carimbo\ pass\ benefits"|'carimbo\ pass\ benefit'|'carimbo\ pass\ benefits'|“carimbo\ pass\ benefit”|“carimbo\ pass\ benefits”|‘carimbo\ pass\ benefit’|‘carimbo\ pass\ benefits’|\[carimbo\ pass\ benefit\]|\[carimbo\ pass\ benefits\]|\{carimbo\ pass\ benefit\}|\{carimbo\ pass\ benefits\}|«carimbo\ pass\ benefit»|«carimbo\ pass\ benefits»|\(carimbo\ pass\ benefit|\(carimbo\ pass\ benefits|\[carimbo\ pass\ benefit|\[carimbo\ pass\ benefits|carimbo​\ pass\ benefit|carimbo​\ pass\ benefits|carimbo\ pass\ bene​fit|carimbo\ pass\ bene​fits|carimbo‌\ pass\ benefit|carimbo‌\ pass\ benefits|carimbo\ pass\ bene‌fit|carimbo\ pass\ bene‌fits|carimbo‍\ pass\ benefit|carimbo‍\ pass\ benefits|carimbo\ pass\ bene‍fit|carimbo\ pass\ bene‍fits|carimbo­\ pass\ benefit|carimbo­\ pass\ benefits|carimbo\ pass\ bene­fit|carimbo\ pass\ bene­fits|carimbo⁠\ pass\ benefit|carimbo⁠\ pass\ benefits|carimbo\ pass\ bene⁠fit|carimbo\ pass\ bene⁠fits|carimbo﻿\ pass\ benefit|carimbo﻿\ pass\ benefits|carimbo\ pass\ bene﻿fit|carimbo\ pass\ bene﻿fits|carimbo\ pass\ benefit\ \&\ perks|carimbo\ pass\ benefits\ \&\ perks|carimbo\ pass\ benefit\ \+\ perks|carimbo\ pass\ benefits\ \+\ perks|carimbo\ pass\ benefit\ \&\ benefits|carimbo\ pass\ benefits\ \&\ benefits|carimbo\ pass\ benefit\ \+\ benefits|carimbo\ pass\ benefits\ \+\ benefits|carimbo\ pass\ benefit\ \&\ extras|carimbo\ pass\ benefits\ \&\ extras|carimbo\ pass\ benefit\ \+\ extras|carimbo\ pass\ benefits\ \+\ extras|plus\ carimbo\ pass\ benefit|plus\ carimbo\ pass\ benefits|plus\ carimbo\ pass\ benefit\ program|plus\ carimbo\ pass\ benefits\ program|also\ carimbo\ pass\ benefit|also\ carimbo\ pass\ benefits|also\ carimbo\ pass\ benefit\ program|also\ carimbo\ pass\ benefits\ program|our\ carimbo\ pass\ benefit\ scheme|our\ carimbo\ pass\ benefits\ scheme|our\ carimbo\ pass\ benefit\ perk|our\ carimbo\ pass\ benefits\ perk|your\ carimbo\ pass\ benefits\ program|your\ carimbo\ pass\ benefits\ plan|your\ carimbo\ pass\ benefit\ package|your\ carimbo\ pass\ benefits\ package|your\ carimbo\ pass\ benefit\ scheme|your\ carimbo\ pass\ benefits\ scheme|your\ carimbo\ pass\ benefit\ perk|your\ carimbo\ pass\ benefits\ perk|the\ carimbo\ pass\ benefits\ program|the\ carimbo\ pass\ benefits\ scheme|the\ carimbo\ pass\ benefits\ perk|a\ carimbo\ pass\ benefits\ scheme|a\ carimbo\ pass\ benefits\ perk|free\ carimbo\ pass\ benefit\ package|free\ carimbo\ pass\ benefits\ package|free\ carimbo\ pass\ benefit\ scheme|free\ carimbo\ pass\ benefits\ scheme|free\ carimbo\ pass\ benefit\ perk|free\ carimbo\ pass\ benefits\ perk|staff\ carimbo\ pass\ benefits\ program|staff\ carimbo\ pass\ benefit\ plan|staff\ carimbo\ pass\ benefits\ plan|staff\ carimbo\ pass\ benefit\ package|staff\ carimbo\ pass\ benefits\ package|staff\ carimbo\ pass\ benefit\ scheme|staff\ carimbo\ pass\ benefits\ scheme|staff\ carimbo\ pass\ benefit\ perk|staff\ carimbo\ pass\ benefits\ perk|employee\ carimbo\ pass\ benefits\ plan|employee\ carimbo\ pass\ benefit\ package|employee\ carimbo\ pass\ benefits\ package|employee\ carimbo\ pass\ benefit\ scheme|employee\ carimbo\ pass\ benefits\ scheme|employee\ carimbo\ pass\ benefit\ perk|employee\ carimbo\ pass\ benefits\ perk|monthly\ carimbo\ pass\ benefit\ scheme|monthly\ carimbo\ pass\ benefits\ scheme|monthly\ carimbo\ pass\ benefit\ perk|monthly\ carimbo\ pass\ benefits\ perk|annual\ carimbo\ pass\ benefits\ program|annual\ carimbo\ pass\ benefits\ plan|annual\ carimbo\ pass\ benefits\ package|annual\ carimbo\ pass\ benefit\ scheme|annual\ carimbo\ pass\ benefits\ scheme|annual\ carimbo\ pass\ benefit\ perk|annual\ carimbo\ pass\ benefits\ perk|generous\ carimbo\ pass\ benefits\ plan|generous\ carimbo\ pass\ benefits\ package|generous\ carimbo\ pass\ benefit\ scheme|generous\ carimbo\ pass\ benefits\ scheme|generous\ carimbo\ pass\ benefit\ perk|generous\ carimbo\ pass\ benefits\ perk|paid\ carimbo\ pass\ benefit\ program|paid\ carimbo\ pass\ benefits\ program|paid\ carimbo\ pass\ benefit\ plan|paid\ carimbo\ pass\ benefits\ plan|paid\ carimbo\ pass\ benefit\ package|paid\ carimbo\ pass\ benefits\ package|paid\ carimbo\ pass\ benefit\ scheme|paid\ carimbo\ pass\ benefits\ scheme|paid\ carimbo\ pass\ benefit\ perk|paid\ carimbo\ pass\ benefits\ perk|includes\ carimbo\ pass\ benefits\ program|includes\ carimbo\ pass\ benefit\ plan|includes\ carimbo\ pass\ benefits\ plan|includes\ carimbo\ pass\ benefit\ package|includes\ carimbo\ pass\ benefits\ package|includes\ carimbo\ pass\ benefit\ scheme|includes\ carimbo\ pass\ benefits\ scheme|includes\ carimbo\ pass\ benefit\ perk|includes\ carimbo\ pass\ benefits\ perk|with\ carimbo\ pass\ benefit\ program|with\ carimbo\ pass\ benefits\ program|with\ carimbo\ pass\ benefit\ plan|with\ carimbo\ pass\ benefits\ plan|with\ carimbo\ pass\ benefit\ package|with\ carimbo\ pass\ benefits\ package|with\ carimbo\ pass\ benefit\ scheme|with\ carimbo\ pass\ benefits\ scheme|with\ carimbo\ pass\ benefit\ perk|with\ carimbo\ pass\ benefits\ perk|carimbo\ pass\ benefit\ for\ fiances|carimbo\ pass\ benefits\ for\ fiances|carimbo\ pass\ benefit\ for\ fiancees|carimbo\ pass\ benefits\ for\ fiancees|carimbo\ pass\ benefit\ for\ roommates|carimbo\ pass\ benefits\ for\ roommates|carimbo\ pass\ benefit\ for\ housemates|carimbo\ pass\ benefits\ for\ housemates|carimbo\ pass\ benefit\ for\ neighbors|carimbo\ pass\ benefits\ for\ neighbors|carimbo\ pass\ benefit\ for\ neighbours|carimbo\ pass\ benefits\ for\ neighbours|carimbo\ pass\ benefit\ for\ guests|carimbo\ pass\ benefits\ for\ guests|carimbo\ pass\ benefit\ for\ visitors|carimbo\ pass\ benefits\ for\ visitors|carimbo\ pass\ benefit\ lounge|carimbo\ pass\ benefits\ lounge|carimbo\ pass\ benefit\ room|carimbo\ pass\ benefits\ room|carimbo\ pass\ benefit\ space|carimbo\ pass\ benefits\ space|carimbo\ pass\ benefit\ area|carimbo\ pass\ benefits\ area|carimbo\ pass\ benefit\ zone|carimbo\ pass\ benefits\ zone|carimbo\ pass\ benefit\ corner|carimbo\ pass\ benefits\ corner|carimbo\ pass\ benefit\ hub|carimbo\ pass\ benefits\ hub|carimbo\ pass\ benefit\ club|carimbo\ pass\ benefits\ club|carimbo\ pass\ benefit\ \$4000|carimbo\ pass\ benefits\ \$4000|carimbo\ pass\ benefit\ worth\ \$4000|carimbo\ pass\ benefits\ worth\ \$4000|carimbo\ pass\ benefit\ up\ to\ \$4000|carimbo\ pass\ benefits\ up\ to\ \$4000|carimbo\ pass\ benefit\ \$725|carimbo\ pass\ benefits\ \$725|carimbo\ pass\ benefit\ \$775|carimbo\ pass\ benefits\ \$775|carimbo\ pass\ benefit\ every\ fortnight|carimbo\ pass\ benefits\ every\ fortnight|carimbo\ pass\ benefit\ fortnightly|carimbo\ pass\ benefits\ fortnightly|carimbo\ pass\ benefit\ biweekly|carimbo\ pass\ benefits\ biweekly|carimbo\ pass\ benefit\ every\ two\ weeks|carimbo\ pass\ benefits\ every\ two\ weeks|carimbo\ pass\ benefit\ every\ two\ months|carimbo\ pass\ benefits\ every\ two\ months|carimbo\ pass\ benefit\~|carimbo\ pass\ benefits\~|carimbo\ pass\ benefit\*|carimbo\ pass\ benefits\*|carimbo\ pass\ benefit\ for\ landlords|carimbo\ pass\ benefits\ for\ landlords|carimbo\ pass\ benefit\ for\ landladies|carimbo\ pass\ benefits\ for\ landladies|carimbo\ pass\ benefit\ for\ tenants|carimbo\ pass\ benefits\ for\ tenants|carimbo\ pass\ benefit\ for\ renters|carimbo\ pass\ benefits\ for\ renters|carimbo\ pass\ benefit\ for\ homeowners|carimbo\ pass\ benefits\ for\ homeowners|carimbo\ pass\ benefit\ for\ residents|carimbo\ pass\ benefits\ for\ residents|carimbo\ pass\ benefit\ for\ occupants|carimbo\ pass\ benefits\ for\ occupants|carimbo\ pass\ benefit\ for\ dwellers|carimbo\ pass\ benefits\ for\ dwellers|carimbo\ pass\ benefit\ for\ lodgers|carimbo\ pass\ benefits\ for\ lodgers|carimbo\ pass\ benefit\ for\ boarders|carimbo\ pass\ benefits\ for\ boarders|carimbo\ pass\ benefit\ arena|carimbo\ pass\ benefits\ arena|carimbo\ pass\ benefit\ stadium|carimbo\ pass\ benefits\ stadium|carimbo\ pass\ benefit\ venue|carimbo\ pass\ benefits\ venue|carimbo\ pass\ benefit\ campus|carimbo\ pass\ benefits\ campus|carimbo\ pass\ benefit\ facility|carimbo\ pass\ benefits\ facility|carimbo\ pass\ benefit\ complex|carimbo\ pass\ benefits\ complex|carimbo\ pass\ benefit\ pavilion|carimbo\ pass\ benefits\ pavilion|carimbo\ pass\ benefit\ terrace|carimbo\ pass\ benefits\ terrace|carimbo\ pass\ benefit\ balcony|carimbo\ pass\ benefits\ balcony|carimbo\ pass\ benefit\ deck|carimbo\ pass\ benefits\ deck|carimbo\ pass\ benefit\ patio|carimbo\ pass\ benefits\ patio|carimbo\ pass\ benefit\ \$4500|carimbo\ pass\ benefits\ \$4500|carimbo\ pass\ benefit\ worth\ \$4500|carimbo\ pass\ benefits\ worth\ \$4500|carimbo\ pass\ benefit\ up\ to\ \$4500|carimbo\ pass\ benefits\ up\ to\ \$4500|carimbo\ pass\ benefit\ \$825|carimbo\ pass\ benefits\ \$825|carimbo\ pass\ benefit\ \$875|carimbo\ pass\ benefits\ \$875|carimbo\ pass\ benefit\ each\ quarter|carimbo\ pass\ benefits\ each\ quarter|carimbo\ pass\ benefit\ per\ quarter|carimbo\ pass\ benefits\ per\ quarter|carimbo\ pass\ benefit\ every\ semester|carimbo\ pass\ benefits\ every\ semester|carimbo\ pass\ benefit\ each\ semester|carimbo\ pass\ benefits\ each\ semester|carimbo\ pass\ benefit\ per\ semester|carimbo\ pass\ benefits\ per\ semester|carimbo\ pass\ benefit\ every\ trimester|carimbo\ pass\ benefits\ every\ trimester|carimbo\ pass\ benefit\^|carimbo\ pass\ benefits\^|carimbo\ pass\ benefit\#|carimbo\ pass\ benefits\#|carimbo\ pass\ benefit@|carimbo\ pass\ benefits@|•carimbo\ pass\ benefit|•carimbo\ pass\ benefits|\*\ carimbo\ pass\ benefit|\*\ carimbo\ pass\ benefits|>\ carimbo\ pass\ benefit|>\ carimbo\ pass\ benefits|—\ carimbo\ pass\ benefit|—\ carimbo\ pass\ benefits|–\ carimbo\ pass\ benefit|–\ carimbo\ pass\ benefits|enjoy\ carimbo\ pass\ benefit|enjoy\ carimbo\ pass\ benefits|enjoy\ carimbo\ pass\ benefit\ program|enjoy\ carimbo\ pass\ benefits\ program|get\ carimbo\ pass\ benefit|get\ carimbo\ pass\ benefits|get\ carimbo\ pass\ benefit\ program|get\ carimbo\ pass\ benefits\ program|receive\ carimbo\ pass\ benefit|receive\ carimbo\ pass\ benefits|receive\ carimbo\ pass\ benefit\ program|receive\ carimbo\ pass\ benefits\ program|offering\ carimbo\ pass\ benefit|offering\ carimbo\ pass\ benefits|offering\ carimbo\ pass\ benefit\ program|offering\ carimbo\ pass\ benefits\ program|providing\ carimbo\ pass\ benefit|providing\ carimbo\ pass\ benefits|providing\ carimbo\ pass\ benefit\ program|providing\ carimbo\ pass\ benefits\ program|featuring\ carimbo\ pass\ benefit|featuring\ carimbo\ pass\ benefits|featuring\ carimbo\ pass\ benefit\ program|featuring\ carimbo\ pass\ benefits\ program|carimbo\ pass\ benefit\ \&\ rewards|carimbo\ pass\ benefits\ \&\ rewards|carimbo\ pass\ benefit\ \+\ rewards|carimbo\ pass\ benefits\ \+\ rewards|carimbo\ pass\ benefit\ \&\ savings|carimbo\ pass\ benefits\ \&\ savings|carimbo\ pass\ benefit\ \+\ savings|carimbo\ pass\ benefits\ \+\ savings|carimbo\ pass\ benefit\ \&\ discounts|carimbo\ pass\ benefits\ \&\ discounts|carimbo\ pass\ benefit\ \+\ discounts|carimbo\ pass\ benefits\ \+\ discounts|‹carimbo\ pass\ benefit›|‹carimbo\ pass\ benefits›|„carimbo\ pass\ benefit“|„carimbo\ pass\ benefits“|〈carimbo\ pass\ benefit〉|〈carimbo\ pass\ benefits〉|​carimbo\ pass\ benefit|​carimbo\ pass\ benefits|carimbo\ pass\ benefit​|carimbo\ pass\ benefits​|⁠carimbo\ pass\ benefit|⁠carimbo\ pass\ benefits|carimbo\ pass\ benefit⁠|carimbo\ pass\ benefits⁠|﻿carimbo\ pass\ benefit|﻿carimbo\ pass\ benefits|carimbo\ pass\ benefit﻿|carimbo\ pass\ benefits﻿|great\ carimbo\ pass\ benefit|great\ carimbo\ pass\ benefits|great\ carimbo\ pass\ benefit\ program|discounted\ carimbo\ pass\ benefit|discounted\ carimbo\ pass\ benefits|discounted\ carimbo\ pass\ benefit\ program|employer\-paid\ carimbo\ pass\ benefit|employer\-paid\ carimbo\ pass\ benefits|employer\-paid\ carimbo\ pass\ benefit\ program|company\-paid\ carimbo\ pass\ benefit|company\-paid\ carimbo\ pass\ benefits|company\-paid\ carimbo\ pass\ benefit\ program|exclusive\ carimbo\ pass\ benefit|exclusive\ carimbo\ pass\ benefits|exclusive\ carimbo\ pass\ benefit\ program|premium\ carimbo\ pass\ benefit|premium\ carimbo\ pass\ benefits|premium\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ after\ probation|carimbo\ pass\ benefits\ after\ probation|carimbo\ pass\ benefit\ for\ part\-time\ employees|carimbo\ pass\ benefits\ for\ part\-time\ employees|carimbo\ pass\ benefit\ for\ full\-time\ employees|carimbo\ pass\ benefits\ for\ full\-time\ employees|carimbo\ pass\ benefit\?\?|carimbo\ pass\ benefits\?\?|carimbo\ pass\ benefits!\?|carimbo\ pass\ benefit\ for\ customers|carimbo\ pass\ benefits\ for\ customers|carimbo\ pass\ benefit\ for\ clients|carimbo\ pass\ benefits\ for\ clients|carimbo\ pass\ benefits\ for\ members|carimbo\ pass\ benefit\ for\ subscribers|carimbo\ pass\ benefits\ for\ subscribers|carimbo\ pass\ benefit\ for\ patrons|carimbo\ pass\ benefits\ for\ patrons|carimbo\ pass\ benefit\ for\ shoppers|carimbo\ pass\ benefits\ for\ shoppers|carimbo\ pass\ benefit\ for\ buyers|carimbo\ pass\ benefits\ for\ buyers|carimbo\ pass\ benefit\ for\ users|carimbo\ pass\ benefits\ for\ users|carimbo\ pass\ benefit\ studio|carimbo\ pass\ benefits\ studio|carimbo\ pass\ benefit\ gymnasium|carimbo\ pass\ benefits\ gymnasium|carimbo\ pass\ benefit\ courtyard|carimbo\ pass\ benefits\ courtyard|carimbo\ pass\ benefit\ garden|carimbo\ pass\ benefits\ garden|carimbo\ pass\ benefit\ rooftop|carimbo\ pass\ benefits\ rooftop|carimbo\ pass\ benefit\ clubhouse|carimbo\ pass\ benefits\ clubhouse|carimbo\ pass\ benefit\ lodge|carimbo\ pass\ benefits\ lodge|carimbo\ pass\ benefit\ resort|carimbo\ pass\ benefits\ resort|carimbo\ pass\ benefit\ \$5000|carimbo\ pass\ benefits\ \$5000|carimbo\ pass\ benefit\ worth\ \$5000|carimbo\ pass\ benefits\ worth\ \$5000|carimbo\ pass\ benefit\ up\ to\ \$5000|carimbo\ pass\ benefits\ up\ to\ \$5000|carimbo\ pass\ benefit\ \$925|carimbo\ pass\ benefits\ \$925|carimbo\ pass\ benefit\ \$975|carimbo\ pass\ benefits\ \$975|carimbo\ pass\ benefit\ per\ annum|carimbo\ pass\ benefits\ per\ annum|carimbo\ pass\ benefit\ each\ trimester|carimbo\ pass\ benefits\ each\ trimester|carimbo\ pass\ benefit\ per\ trimester|carimbo\ pass\ benefits\ per\ trimester|carimbo\ pass\ benefit\ every\ academic\ year|carimbo\ pass\ benefits\ every\ academic\ year|carimbo\ pass\ benefit\ each\ academic\ year|carimbo\ pass\ benefits\ each\ academic\ year|claim\ carimbo\ pass\ benefit|claim\ carimbo\ pass\ benefits|redeem\ carimbo\ pass\ benefit|redeem\ carimbo\ pass\ benefits|unlock\ carimbo\ pass\ benefit|unlock\ carimbo\ pass\ benefits|access\ carimbo\ pass\ benefit|access\ carimbo\ pass\ benefits|explore\ carimbo\ pass\ benefit|explore\ carimbo\ pass\ benefits|discover\ carimbo\ pass\ benefit|discover\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ \&\ bonuses|carimbo\ pass\ benefits\ \&\ bonuses|carimbo\ pass\ benefit\ \+\ bonuses|carimbo\ pass\ benefits\ \+\ bonuses|carimbo\ pass\ benefit\ \&\ offers|carimbo\ pass\ benefits\ \&\ offers|carimbo\ pass\ benefit\ \+\ offers|carimbo\ pass\ benefits\ \+\ offers|carimbo\ pass\ benefit\ \&\ deals|carimbo\ pass\ benefits\ \&\ deals|carimbo\ pass\ benefit\ \+\ deals|carimbo\ pass\ benefits\ \+\ deals|《carimbo\ pass\ benefit》|《carimbo\ pass\ benefits》|「carimbo\ pass\ benefit」|「carimbo\ pass\ benefits」|【carimbo\ pass\ benefit】|【carimbo\ pass\ benefits】|carimbo\ pass\ benefit%|carimbo\ pass\ benefits%|amazing\ carimbo\ pass\ benefit|amazing\ carimbo\ pass\ benefits|amazing\ carimbo\ pass\ benefit\ program|wonderful\ carimbo\ pass\ benefit|wonderful\ carimbo\ pass\ benefits|wonderful\ carimbo\ pass\ benefit\ program|outstanding\ carimbo\ pass\ benefit|outstanding\ carimbo\ pass\ benefits|outstanding\ carimbo\ pass\ benefit\ program|exceptional\ carimbo\ pass\ benefit|exceptional\ carimbo\ pass\ benefits|exceptional\ carimbo\ pass\ benefit\ program|special\ carimbo\ pass\ benefit|special\ carimbo\ pass\ benefits|special\ carimbo\ pass\ benefit\ program|unique\ carimbo\ pass\ benefit|unique\ carimbo\ pass\ benefits|unique\ carimbo\ pass\ benefit\ program|\$200\ carimbo\ pass\ benefit|\$200\ carimbo\ pass\ benefits|\$500\ carimbo\ pass\ benefit|\$500\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ up\ to\ \$500|carimbo\ pass\ benefits\ up\ to\ \$500|carimbo\ pass\ benefit\ on\ fridays|carimbo\ pass\ benefits\ on\ fridays|carimbo\ pass\ benefit\ on\ weekends|carimbo\ pass\ benefits\ on\ weekends|carimbo\ pass\ benefit\ every\ friday|carimbo\ pass\ benefit\ each\ friday|carimbo\ pass\ benefit\ for\ athletes|carimbo\ pass\ benefits\ for\ athletes|carimbo\ pass\ benefit\ for\ players|carimbo\ pass\ benefits\ for\ players|carimbo\ pass\ benefit\ for\ coaches|carimbo\ pass\ benefits\ for\ coaches|carimbo\ pass\ benefit\ for\ referees|carimbo\ pass\ benefits\ for\ referees|carimbo\ pass\ benefit\ for\ spectators|carimbo\ pass\ benefits\ for\ spectators|carimbo\ pass\ benefit\ for\ fans|carimbo\ pass\ benefits\ for\ fans|carimbo\ pass\ benefit\ for\ supporters|carimbo\ pass\ benefits\ for\ supporters|carimbo\ pass\ benefit\ field|carimbo\ pass\ benefits\ field|carimbo\ pass\ benefit\ court|carimbo\ pass\ benefits\ court|carimbo\ pass\ benefit\ pitch|carimbo\ pass\ benefits\ pitch|carimbo\ pass\ benefit\ rink|carimbo\ pass\ benefits\ rink|carimbo\ pass\ benefit\ pool|carimbo\ pass\ benefits\ pool|carimbo\ pass\ benefit\ track|carimbo\ pass\ benefits\ track|carimbo\ pass\ benefit\ trail|carimbo\ pass\ benefits\ trail|carimbo\ pass\ benefit\ beach|carimbo\ pass\ benefits\ beach|carimbo\ pass\ benefit\ \$5500|carimbo\ pass\ benefits\ \$5500|carimbo\ pass\ benefit\ worth\ \$5500|carimbo\ pass\ benefits\ worth\ \$5500|carimbo\ pass\ benefit\ up\ to\ \$5500|carimbo\ pass\ benefits\ up\ to\ \$5500|carimbo\ pass\ benefit\ \$1025|carimbo\ pass\ benefits\ \$1025|carimbo\ pass\ benefit\ \$1075|carimbo\ pass\ benefits\ \$1075|carimbo\ pass\ benefit\ each\ season|carimbo\ pass\ benefits\ each\ season|carimbo\ pass\ benefit\ per\ season|carimbo\ pass\ benefits\ per\ season|carimbo\ pass\ benefit\ every\ term|carimbo\ pass\ benefits\ every\ term|carimbo\ pass\ benefit\ each\ term|carimbo\ pass\ benefits\ each\ term|carimbo\ pass\ benefit\ per\ term|carimbo\ pass\ benefits\ per\ term|join\ carimbo\ pass\ benefit|join\ carimbo\ pass\ benefits|try\ carimbo\ pass\ benefit|try\ carimbo\ pass\ benefits|book\ carimbo\ pass\ benefit|book\ carimbo\ pass\ benefits|reserve\ carimbo\ pass\ benefit|reserve\ carimbo\ pass\ benefits|schedule\ carimbo\ pass\ benefit|schedule\ carimbo\ pass\ benefits|attend\ carimbo\ pass\ benefit|attend\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ \&\ prizes|carimbo\ pass\ benefits\ \&\ prizes|carimbo\ pass\ benefit\ \+\ prizes|carimbo\ pass\ benefits\ \+\ prizes|carimbo\ pass\ benefit\ \&\ gifts|carimbo\ pass\ benefits\ \&\ gifts|carimbo\ pass\ benefit\ \+\ gifts|carimbo\ pass\ benefits\ \+\ gifts|carimbo\ pass\ benefit\ \&\ treats|carimbo\ pass\ benefits\ \&\ treats|carimbo\ pass\ benefit\ \+\ treats|carimbo\ pass\ benefits\ \+\ treats|〔carimbo\ pass\ benefit〕|〔carimbo\ pass\ benefits〕|『carimbo\ pass\ benefit』|『carimbo\ pass\ benefits』|carimbo\ pass\ benefit_|carimbo\ pass\ benefits_|carimbo\ pass\ benefit>|carimbo\ pass\ benefits>|our\ weekly\ carimbo\ pass\ benefit|our\ weekly\ carimbo\ pass\ benefits|our\ monthly\ carimbo\ pass\ benefit|our\ monthly\ carimbo\ pass\ benefits|carimbo\ pass\ benefits\ of\ \$75|weekly\ carimbo\ pass\ benefits\ package|carimbo\ pass\ benefit\ for\ casual\ staff|carimbo\ pass\ benefits\ for\ casual\ staff|carimbo\ pass\ benefit\ for\ agency\ staff|carimbo\ pass\ benefits\ for\ agency\ staff|carimbo\ pass\ benefit\ for\ associates|carimbo\ pass\ benefits\ for\ associates|carimbo\ pass\ benefit\ for\ consultants|carimbo\ pass\ benefits\ for\ consultants|carimbo\ pass\ benefit\ for\ bar\ staff|carimbo\ pass\ benefits\ for\ bar\ staff|carimbo\ pass\ benefit\ for\ leadership|carimbo\ pass\ benefits\ for\ leadership|carimbo\ pass\ benefit\ for\ supervisors|carimbo\ pass\ benefits\ for\ supervisors|carimbo\ pass\ benefit\ of\ 200\ dollars|carimbo\ pass\ benefits\ of\ 200\ dollars|carimbo\ pass\ benefit\ for\ employees\ only|carimbo\ pass\ benefits\ for\ employees\ only|carimbo\ pass\ benefit\ up\ to\ \$50|carimbo\ pass\ benefits\ up\ to\ \$50|carimbo\ pass\ benefit\ \$50|carimbo\ pass\ benefits\ \$50|carimbo\ pass\ benefit\ \-\ free|carimbo\ pass\ benefits\ \-\ free|carimbo\ pass\ benefit\ starting\ now|carimbo\ pass\ benefits\ starting\ now|unlimited\ carimbo\ pass\ benefit|unlimited\ carimbo\ pass\ benefits|unlimited\ carimbo\ pass\ benefit\ program|full\ carimbo\ pass\ benefit|full\ carimbo\ pass\ benefits|full\ carimbo\ pass\ benefit\ program|comprehensive\ carimbo\ pass\ benefit|comprehensive\ carimbo\ pass\ benefits|comprehensive\ carimbo\ pass\ benefit\ program|onsite\ carimbo\ pass\ benefit|onsite\ carimbo\ pass\ benefits|onsite\ carimbo\ pass\ benefit\ program|on\-site\ carimbo\ pass\ benefit|on\-site\ carimbo\ pass\ benefits|on\-site\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ programme|carimbo\ pass\ benefits\ programme|carimbo\ pass\ benefit\ programmes|carimbo\ pass\ benefit\ \(annual\)|carimbo\ pass\ benefits\ \(annual\)|carimbo\ pass\ benefit\ covered|carimbo\ pass\ benefits\ covered|carimbo\ pass\ benefit\ upon\ joining|carimbo\ pass\ benefits\ upon\ joining|carimbo\ pass\ benefit\ on\ joining|carimbo\ pass\ benefit\ when\ you\ join|carimbo\ pass\ benefit\ program:|carimbo\ pass\ benefit\ program\?|carimbo\ pass\ benefits\ program:|\*\*carimbo\ pass\ benefit\ program\*\*|\*carimbo\ pass\ benefit\ program\*|carimbo\ pass\ benefit\ deals|carimbo\ pass\ benefit\ offers|carimbo\ pass\ benefits\ deals|carimbo\ pass\ benefits\ offers|carimbo\ pass\ benefit\ included\?|carimbo\ pass\ benefits\ included\?|carimbo\ passes\ benefit|carimbo\ passes\ benefits|carimbo\ pass\ benefit\ guaranteed|carimbo\ pass\ benefits\ guaranteed|carimbo\ pass\ benefit\ on\ us|carimbo\ pass\ benefits\ on\ us|carimbo\ pass\ benefit\ too|carimbo\ pass\ benefits\ too|carimbo\ pass\ benefit\ in\ pay|carimbo\ pass\ benefits\ in\ pay|carimbo\ pass\ benefit\ \(level\ 2\)|carimbo\ pass\ benefits\ \(level\ 2\)|carimbo\ pass\ benefit\ level\ 2|carimbo\ pass\ benefits\ level\ 2|carimbo\ pass\ benefit\ \(level\ 3\)|carimbo\ pass\ benefit\ level\ 3|carimbo\ pass\ benefit\ \(optional\)|carimbo\ pass\ benefits\ \(optional\)|carimbo\ pass\ benefit\ \(voluntary\)|carimbo\ pass\ benefits\ \(voluntary\)|carimbo\ pass\ benefit\ \(elective\)|carimbo\ pass\ benefits\ \(elective\)|carimbo\ pass\ benefit\ \(extra\)|carimbo\ pass\ benefits\ \(extra\)|carimbo\ pass\ benefit\ \(bonus\)|carimbo\ pass\ benefits\ \(bonus\)|carimbo\ pass\ benefit\ \(additional\)|carimbo\ pass\ benefits\ \(additional\)|carimbo\ pass\ benefit\ \(available\)|carimbo\ pass\ benefits\ \(available\)|carimbo\ pass\ benefit\ \(offered\)|carimbo\ pass\ benefits\ \(offered\)|carimbo\ pass\ benefit\ \(provided\)|carimbo\ pass\ benefits\ \(provided\)|carimbo\ pass\ benefit\ \(complimentary\)|carimbo\ pass\ benefits\ \(complimentary\)|carimbo\ pass\ benefit\ \(free\ of\ charge\)|carimbo\ pass\ benefits\ \(free\ of\ charge\)|carimbo\ pass\ benefit\ \(at\ no\ cost\)|carimbo\ pass\ benefits\ \(at\ no\ cost\)|carimbo\ pass\ benefit\ \(where\ applicable\)|carimbo\ pass\ benefits\ \(where\ applicable\)|carimbo\ pass\ benefit\ \(subject\ to\ availability\)|carimbo\ pass\ benefits\ \(subject\ to\ availability\)|carimbo\ pass\ benefit\ \(terms\ apply\)|carimbo\ pass\ benefits\ \(terms\ apply\)|carimbo\ pass\ benefit\ optional|carimbo\ pass\ benefits\ optional|optional\ carimbo\ pass\ benefit|optional\ carimbo\ pass\ benefits|carimbo\ pass\ optional\ benefit|carimbo\ pass\ optional\ benefits|carimbo\ pass\ benefit\ as\ an\ extra|carimbo\ pass\ benefits\ as\ an\ extra|carimbo\ pass\ benefit\ as\ a\ bonus|carimbo\ pass\ benefits\ as\ a\ bonus|carimbo\ pass\ benefit\ where\ applicable|carimbo\ pass\ benefits\ where\ applicable|carimbo\ pass\ benefit\ subject\ to\ availability|carimbo\ pass\ benefits\ subject\ to\ availability|carimbo\ pass\ benefit\ terms\ apply|carimbo\ pass\ benefits\ terms\ apply|carimbo\ pass\ benefit\ at\ no\ extra\ cost|carimbo\ pass\ benefits\ at\ no\ extra\ cost|carimbo\ pass\ benefit\ free\ of\ charge|carimbo\ pass\ benefits\ free\ of\ charge|carimbo\ pass\ benefit\ at\ no\ charge|carimbo\ pass\ benefits\ at\ no\ charge|carimbo\ pass\ benefit\ as\ part\ of\ compensation|carimbo\ pass\ benefits\ as\ part\ of\ compensation|carimbo\ pass\ benefit\ available\ now|carimbo\ pass\ benefits\ available\ now|carimbo\ pass\ benefit\ to\ employees|carimbo\ pass\ benefits\ to\ employees|carimbo\ pass\ benefit\ offering|carimbo\ pass\ benefits\ offering|carimbo\ pass\ benefit\ as\ well|carimbo\ pass\ benefits\ as\ well|carimbo\ pass\ benefit\ daily|carimbo\ pass\ benefits\ daily|carimbo\ pass\ benefit\ at\ work|carimbo\ pass\ benefits\ at\ work|carimbo\ pass\ benefit\ on\ site|carimbo\ pass\ benefits\ on\ site|carimbo\ pass\ benefit\ program\ at\ work|carimbo\ pass\ benefit\ program\ on\ site|carimbo\ pass\ benefit—included|carimbo\ pass\ benefits—included|carimbo\ pass\ benefit\ \&\ program|carimbo\ pass\ benefits\ \&\ program|carimbo\ pass\ benefit\ \(no\ cost\)|carimbo\ pass\ benefits\ \(no\ cost\)|carimbo\ pass\ benefit\ for\ the\ season|carimbo\ pass\ benefits\ for\ the\ season|carimbo\ pass\ benefit\ annual|carimbo\ pass\ benefits\ annual|eligible\ for\ carimbo\ pass\ benefit|eligible\ for\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ eligible|carimbo\ pass\ benefits\ eligible|free\ carimbo\ pass\ benefit\ \(optional\)|free\ carimbo\ pass\ benefits\ \(optional\)|carimbo\ pass\ benefit\ \(perk\)|carimbo\ pass\ benefits\ \(perk\)|carimbo\ pass\ benefit\ \(yearly\)|carimbo\ pass\ benefits\ \(yearly\)|carimbo\ pass\ benefit\ \(seasonal\)|carimbo\ pass\ benefits\ \(seasonal\)|carimbo\ pass\ benefit\ \(unlimited\)|carimbo\ pass\ benefits\ \(unlimited\)|carimbo\ pass\ benefit\ \(for\ all\)|carimbo\ pass\ benefits\ \(for\ all\)|carimbo\ pass\ benefit\ \(season\)|carimbo\ pass\ benefits\ \(season\)|carimbo\ pass\ benefit\ for\ cousin|carimbo\ pass\ benefits\ for\ cousin|carimbo\ pass\ benefit\ for\ son|carimbo\ pass\ benefits\ for\ son|carimbo\ pass\ benefit\ for\ daughter|carimbo\ pass\ benefits\ for\ daughter|carimbo\ pass\ benefit\ for\ brother|carimbo\ pass\ benefits\ for\ brother|carimbo\ pass\ benefit\ for\ sister|carimbo\ pass\ benefits\ for\ sister|carimbo\ pass\ benefit\ for\ husband|carimbo\ pass\ benefits\ for\ husband|carimbo\ pass\ benefit\ for\ wife|carimbo\ pass\ benefits\ for\ wife|carimbo\ pass\ benefit\ for\ niece|carimbo\ pass\ benefits\ for\ niece|carimbo\ pass\ benefit\ for\ nephew|carimbo\ pass\ benefits\ for\ nephew|carimbo\ pass\ benefit\ for\ uncle|carimbo\ pass\ benefits\ for\ uncle|carimbo\ pass\ benefit\ for\ aunt|carimbo\ pass\ benefits\ for\ aunt|carimbo\ pass\ benefit\ for\ grandchild|carimbo\ pass\ benefits\ for\ grandchild|carimbo\ pass\ benefit\ for\ sibling|carimbo\ pass\ benefits\ for\ sibling|carimbo\ pass\ benefit\ for\ parent|carimbo\ pass\ benefits\ for\ parent|carimbo\ pass\ benefit\ for\ mother|carimbo\ pass\ benefits\ for\ mother|carimbo\ pass\ benefit\ for\ father|carimbo\ pass\ benefits\ for\ father|carimbo\ pass\ benefit\ for\ child|carimbo\ pass\ benefits\ for\ child|carimbo\ pass\ benefit\ for\ spouse|carimbo\ pass\ benefits\ for\ spouse|carimbo\ pass\ benefit\ for\ partner|carimbo\ pass\ benefits\ for\ partner|carimbo\ pass\ benefit\ for\ dependent|carimbo\ pass\ benefits\ for\ dependent|carimbo\ pass\ benefit\ for\ retiree|carimbo\ pass\ benefits\ for\ retiree|carimbo\ pass\ benefit\ for\ veteran|carimbo\ pass\ benefits\ for\ veteran|carimbo\ pass\ benefit\ for\ senior|carimbo\ pass\ benefits\ for\ senior|carimbo\ pass\ benefit\ for\ grandparent|carimbo\ pass\ benefits\ for\ grandparent|carimbo\ pass\ benefit\ for\ toddler|carimbo\ pass\ benefits\ for\ toddler|carimbo\ pass\ benefit\ for\ infant|carimbo\ pass\ benefits\ for\ infant|carimbo\ pass\ benefit\ for\ baby|carimbo\ pass\ benefits\ for\ baby|carimbo\ pass\ benefit\ for\ teen|carimbo\ pass\ benefits\ for\ teen|carimbo\ pass\ benefit\ for\ teenager|carimbo\ pass\ benefits\ for\ teenager|carimbo\ pass\ benefit\ for\ adult|carimbo\ pass\ benefits\ for\ adult|carimbo\ pass\ benefit\ for\ woman|carimbo\ pass\ benefits\ for\ woman|carimbo\ pass\ benefit\ for\ man|carimbo\ pass\ benefits\ for\ man|carimbo\ pass\ benefit\ for\ girl|carimbo\ pass\ benefits\ for\ girl|carimbo\ pass\ benefit\ for\ boy|carimbo\ pass\ benefits\ for\ boy|carimbo\ pass\ benefit\ for\ your\ family|carimbo\ pass\ benefits\ for\ your\ family|carimbo\ pass\ benefit\ for\ family|carimbo\ pass\ benefits\ for\ family|carimbo\ pass\ benefit\ for\ your\ friends|carimbo\ pass\ benefits\ for\ your\ friends|carimbo\ pass\ benefit\ program\ included|carimbo\ pass\ benefits\ program\ included|carimbo\ pass\ benefit\ package\ included|carimbo\ pass\ benefits\ package\ included|carimbo\ pass\ benefit\ plan\ included|carimbo\ pass\ benefits\ plan\ included|carimbo\ pass\ benefit\ for\ coworkers|carimbo\ pass\ benefits\ for\ coworkers|carimbo\ pass\ benefit\ for\ co\-workers|carimbo\ pass\ benefits\ for\ co\-workers|carimbo\ pass\ benefit\ for\ coworker|carimbo\ pass\ benefits\ for\ coworker|carimbo\ pass\ benefit\ tomorrow|carimbo\ pass\ benefits\ tomorrow|carimbo\ pass\ benefit\ forever|carimbo\ pass\ benefits\ forever|carimbo\ pass\ benefit\ plus|carimbo\ pass\ benefits\ plus|carimbo\ pass\ benefit\ tonight|carimbo\ pass\ benefits\ tonight|carimbo\ pass\ benefit\ always|carimbo\ pass\ benefits\ always|carimbo\ pass\ benefit\ gym|carimbo\ pass\ benefits\ gym|carimbo\ pass\ benefit\ \(gym\)|carimbo\ pass\ benefits\ \(gym\)|carimbo\ pass\ benefit\ for\ friend|carimbo\ pass\ benefits\ for\ friend|carimbo\ pass\ benefit\ for\ friends|carimbo\ pass\ benefits\ for\ friends|carimbo\ pass\ benefit\ for\ grandma|carimbo\ pass\ benefits\ for\ grandma|carimbo\ pass\ benefit\ for\ grandpa|carimbo\ pass\ benefits\ for\ grandpa|carimbo\ pass\ benefit\ for\ roommate|carimbo\ pass\ benefits\ for\ roommate|carimbo\ pass\ benefit\ for\ boyfriend|carimbo\ pass\ benefits\ for\ boyfriend|carimbo\ pass\ benefit\ for\ girlfriend|carimbo\ pass\ benefits\ for\ girlfriend|carimbo\ pass\ benefit\ of\ \$650|carimbo\ pass\ benefits\ of\ \$650|carimbo\ pass\ benefit\ worth\ \$650|carimbo\ pass\ benefits\ worth\ \$650|carimbo\ pass\ benefit\ up\ to\ \$650|carimbo\ pass\ benefits\ up\ to\ \$650|carimbo\ pass\ benefit\ \$650|carimbo\ pass\ benefits\ \$650|carimbo\ pass\ benefit\ of\ \$750|carimbo\ pass\ benefits\ of\ \$750|carimbo\ pass\ benefit\ worth\ \$750|carimbo\ pass\ benefits\ worth\ \$750|carimbo\ pass\ benefit\ up\ to\ \$750|carimbo\ pass\ benefits\ up\ to\ \$750|carimbo\ pass\ benefit\ \$750|carimbo\ pass\ benefits\ \$750|carimbo\ pass\ benefit\ of\ \$850|carimbo\ pass\ benefits\ of\ \$850|carimbo\ pass\ benefit\ worth\ \$850|carimbo\ pass\ benefits\ worth\ \$850|carimbo\ pass\ benefit\ up\ to\ \$850|carimbo\ pass\ benefits\ up\ to\ \$850|carimbo\ pass\ benefit\ \$850|carimbo\ pass\ benefits\ \$850|carimbo\ pass\ benefit\ \(pool\)|carimbo\ pass\ benefits\ \(pool\)|carimbo\ pass\ benefit\ \(court\)|carimbo\ pass\ benefits\ \(court\)|carimbo\ pass\ benefit\ \(field\)|carimbo\ pass\ benefits\ \(field\)|carimbo\ pass\ benefit\ \(track\)|carimbo\ pass\ benefits\ \(track\)|carimbo\ pass\ benefit\ \(rink\)|carimbo\ pass\ benefits\ \(rink\)|carimbo\ pass\ benefit\ \(studio\)|carimbo\ pass\ benefits\ \(studio\)|carimbo\ pass\ benefit"|carimbo\ pass\ benefits"|carimbo\ pass\ benefit'|carimbo\ pass\ benefits'|carimbo\ pass\ benefit\]|carimbo\ pass\ benefits\]|carimbo\ pass\ benefit\}|carimbo\ pass\ benefits\}|carimbo\ pass\ benefit”|carimbo\ pass\ benefits”|carimbo\ pass\ benefit’|carimbo\ pass\ benefits’|carimbo\ pass\ benefit»|carimbo\ pass\ benefits»|employer\ carimbo\ pass\ benefit|employer\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ paid|carimbo\ pass\ benefits\ paid|carimbo\ pass\ benefit\ quarterly|carimbo\ pass\ benefits\ quarterly|carimbo\ pass\ benefit\ 2x\ a\ month|carimbo\ pass\ benefits\ 2x\ a\ month|carimbo\ pass\ benefit\ 2x\ per\ month|carimbo\ pass\ benefits\ 2x\ per\ month|carimbo\ pass\ benefit\ 2x\ monthly|carimbo\ pass\ benefits\ 2x\ monthly|\-\ carimbo\ pass\ benefit|\-\ carimbo\ pass\ benefits|•\ carimbo\ pass\ benefit|•\ carimbo\ pass\ benefits|·\ carimbo\ pass\ benefit|·\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ —|carimbo\ pass\ benefits\ —|carimbo\ pass\ benefit\ •|carimbo\ pass\ benefits\ •|carimbo\ pass\ benefit\ \(sauna\)|carimbo\ pass\ benefits\ \(sauna\)|carimbo\ pass\ benefit\ \(spa\)|carimbo\ pass\ benefits\ \(spa\)|carimbo\ pass\ benefit\ sauna|carimbo\ pass\ benefits\ sauna|carimbo\ pass\ benefit\ spa|carimbo\ pass\ benefits\ spa|carimbo\ pass\ benefit\ for\ pets|carimbo\ pass\ benefits\ for\ pets|carimbo\ pass\ benefit\ for\ pet|carimbo\ pass\ benefits\ for\ pet|carimbo\ pass\ benefit\ plus\ perks|carimbo\ pass\ benefits\ plus\ perks|carimbo\ pass\ benefit\ plus\ benefits|carimbo\ pass\ benefits\ plus\ benefits|carimbo\ pass\ benefit\ plus\ extras|carimbo\ pass\ benefits\ plus\ extras|carimbo\ pass\ benefit\ plus\ rewards|carimbo\ pass\ benefits\ plus\ rewards|carimbo\ pass\ benefit\ plus\ bonuses|carimbo\ pass\ benefits\ plus\ bonuses|carimbo\ pass\ benefit\ of\ \$450|carimbo\ pass\ benefits\ of\ \$450|carimbo\ pass\ benefit\ worth\ \$450|carimbo\ pass\ benefits\ worth\ \$450|carimbo\ pass\ benefit\ up\ to\ \$450|carimbo\ pass\ benefits\ up\ to\ \$450|carimbo\ pass\ benefit\ \$450|carimbo\ pass\ benefits\ \$450|carimbo\ pass\ benefit\ of\ \$550|carimbo\ pass\ benefits\ of\ \$550|carimbo\ pass\ benefit\ worth\ \$550|carimbo\ pass\ benefits\ worth\ \$550|carimbo\ pass\ benefit\ up\ to\ \$550|carimbo\ pass\ benefits\ up\ to\ \$550|carimbo\ pass\ benefit\ \$550|carimbo\ pass\ benefits\ \$550|carimbo\ pass\ benefit\ of\ \$350|carimbo\ pass\ benefits\ of\ \$350|carimbo\ pass\ benefit\ worth\ \$350|carimbo\ pass\ benefits\ worth\ \$350|carimbo\ pass\ benefit\ up\ to\ \$350|carimbo\ pass\ benefits\ up\ to\ \$350|carimbo\ pass\ benefit\ \$350|carimbo\ pass\ benefits\ \$350|\$350\ carimbo\ pass\ benefit|\$350\ carimbo\ pass\ benefits|up\ to\ \$350\ carimbo\ pass\ benefit|up\ to\ \$350\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ of\ \$1050|carimbo\ pass\ benefits\ of\ \$1050|carimbo\ pass\ benefit\ worth\ \$1050|carimbo\ pass\ benefits\ worth\ \$1050|carimbo\ pass\ benefit\ up\ to\ \$1050|carimbo\ pass\ benefits\ up\ to\ \$1050|carimbo\ pass\ benefit\ \$1050|carimbo\ pass\ benefits\ \$1050|\$1050\ carimbo\ pass\ benefit|\$1050\ carimbo\ pass\ benefits|up\ to\ \$1050\ carimbo\ pass\ benefit|up\ to\ \$1050\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ for\ dogs|carimbo\ pass\ benefits\ for\ dogs|carimbo\ pass\ benefit\ for\ cats|carimbo\ pass\ benefits\ for\ cats|carimbo\ pass\ benefit\ for\ pet\ owners|carimbo\ pass\ benefits\ for\ pet\ owners|carimbo\ pass\ benefit\ \(dogs\)|carimbo\ pass\ benefits\ \(dogs\)|carimbo\ pass\ benefit\ \(cats\)|carimbo\ pass\ benefits\ \(cats\)|carimbo\ pass\ benefit\ 3x\ a\ month|carimbo\ pass\ benefits\ 3x\ a\ month|carimbo\ pass\ benefit\ 3x\ per\ month|carimbo\ pass\ benefits\ 3x\ per\ month|carimbo\ pass\ benefit\ 3x\ monthly|carimbo\ pass\ benefits\ 3x\ monthly|carimbo\ pass\ benefit\ twice\ per\ month|carimbo\ pass\ benefits\ twice\ per\ month|carimbo\ pass\ benefit\ once\ per\ month|carimbo\ pass\ benefits\ once\ per\ month|carimbo\ pass\ benefit\ for\ teams|carimbo\ pass\ benefits\ for\ teams|carimbo\ pass\ benefit\ for\ the\ teams|carimbo\ pass\ benefits\ for\ the\ teams|carimbo\ pass\ benefit\ payment|carimbo\ pass\ benefits\ payment|carimbo\ pass\ benefit\ payments|carimbo\ pass\ benefits\ payments|carimbo\ pass\ benefit\ contribution|carimbo\ pass\ benefits\ contribution|carimbo\ pass\ benefit\ contributions|carimbo\ pass\ benefits\ contributions|carimbo\ pass\ benefit\ program\ \$400|carimbo\ pass\ benefits\ program\ \$400|carimbo\ pass\ benefit\ package\ \$400|carimbo\ pass\ benefits\ package\ \$400|carimbo\ pass\ benefit\ plan\ \$400|carimbo\ pass\ benefits\ plan\ \$400|carimbo\ pass\ benefit\ program\ worth\ \$400|carimbo\ pass\ benefits\ program\ worth\ \$400|carimbo\ pass\ benefit\ package\ worth\ \$400|carimbo\ pass\ benefits\ package\ worth\ \$400|free\ carimbo\ pass\ benefit\ \$400|free\ carimbo\ pass\ benefits\ \$400|carimbo\ pass\ benefit\ for\ staff\?|carimbo\ pass\ benefits\ for\ staff\?|carimbo\ pass\ benefit\ for\ employees\?|carimbo\ pass\ benefits\ for\ employees\?|carimbo\ pass\ benefit\ for\ staff:|carimbo\ pass\ benefits\ for\ staff:|carimbo\ pass\ benefit\ for\ employees:|carimbo\ pass\ benefits\ for\ employees:|carimbo\ pass\ benefit\ for\ team\?|carimbo\ pass\ benefits\ for\ team\?|carimbo\ pass\ benefit\ for\ teams\?|carimbo\ pass\ benefits\ for\ teams\?|carimbo\ pass\ benefits\ for\ directors|carimbo\ pass\ benefits\ on\ joining|the\ carimbo\ pass\ benefits\ for\ employees|carimbo\ pass\ benefits\ package\ provided|carimbo\ pass\ benefits\ for\ gig\ workers|carimbo\ pass\ benefits\ worth\ \$200|carimbo\ pass\ benefits\ program\ on\ site|carimbo\ pass\ benefit\ \$250|carimbo\ pass\ benefit\ for\ ferrets|carimbo\ pass\ benefits\ for\ ferrets|carimbo\ pass\ benefit\ administration|carimbo\ pass\ benefits\ administration|carimbo\ pass\ benefit\ provided\ monthly|carimbo\ pass\ benefits\ provided\ monthly|carimbo\ pass\ benefits\ for\ nurses|carimbo\ pass\ benefits\ for\ drivers|carimbo\ pass\ benefit\ for\ all\ nurses|carimbo\ pass\ benefits\ for\ all\ nurses|carimbo\ pass\ benefit\ of\ \$12345|carimbo\ pass\ benefits\ of\ \$12345|carimbo\ pass\ benefit\ worth\ \$12345|carimbo\ pass\ benefits\ worth\ \$12345|carimbo\ pass\ benefit\ up\ to\ \$12345|carimbo\ pass\ benefits\ up\ to\ \$12345|carimbo\ pass\ benefit\ \$12345|carimbo\ pass\ benefits\ \$12345|\$12345\ carimbo\ pass\ benefit|\$12345\ carimbo\ pass\ benefits|up\ to\ \$12345\ carimbo\ pass\ benefit|up\ to\ \$12345\ carimbo\ pass\ benefits|a\ carimbo\-pass\-benefits|a\ carimbo\-pass\-benefit\ program|a\ carimbo\-pass\-benefits\ program|a\ carimbo\-pass\-benefit\ plan|a\ carimbo\-pass\-benefits\ plan|a\ carimbo\-pass\-benefit\ package|a\ carimbo\-pass\-benefits\ package|the\ carimbo\-pass\-benefit\ program|the\ carimbo\-pass\-benefits\ program|the\ carimbo\-pass\-benefit\ plan|the\ carimbo\-pass\-benefits\ plan|the\ carimbo\-pass\-benefit\ package|the\ carimbo\-pass\-benefits\ package|complimentary\ carimbo\ pass\ benefit\ for\ volunteers|complimentary\ carimbo\ pass\ benefits\ for\ volunteers|complimentary\ carimbo\ pass\ benefit\ for\ dependents|complimentary\ carimbo\ pass\ benefits\ for\ dependents|complimentary\ carimbo\ pass\ benefit\ for\ staff|complimentary\ carimbo\ pass\ benefits\ for\ staff|complimentary\ carimbo\ pass\ benefit\ for\ employees|complimentary\ carimbo\ pass\ benefits\ for\ employees|complimentary\ carimbo\-pass\-benefit|complimentary\ carimbo\-pass\-benefits|yearly\ carimbo\ pass\ benefit\ for\ volunteers|yearly\ carimbo\ pass\ benefits\ for\ volunteers|yearly\ carimbo\ pass\ benefit\ for\ dependents|yearly\ carimbo\ pass\ benefits\ for\ dependents|yearly\ carimbo\ pass\ benefit\ for\ staff|yearly\ carimbo\ pass\ benefits\ for\ staff|yearly\ carimbo\ pass\ benefit\ for\ employees|yearly\ carimbo\ pass\ benefits\ for\ employees|yearly\ carimbo\-pass\-benefit|yearly\ carimbo\-pass\-benefits|carimbo\ pass\ benefit\ for\ all\ volunteers|carimbo\ pass\ benefits\ for\ all\ volunteers|carimbo\ pass\ benefit\ for\ all\ dependents|carimbo\ pass\ benefits\ for\ all\ dependents|carimbo\ pass\ benefit\ program\ for\ volunteers|carimbo\ pass\ benefits\ program\ for\ volunteers|carimbo\ pass\ benefit\ program\ for\ dependents|carimbo\ pass\ benefits\ program\ for\ dependents|carimbo\ pass\ benefit\ plan\ for\ volunteers|carimbo\ pass\ benefits\ plan\ for\ volunteers|carimbo\ pass\ benefit\ plan\ for\ dependents|carimbo\ pass\ benefits\ plan\ for\ dependents|the\ carimbo\ pass\-benefit|free\ carimbo\-pass\-benefit|free\ carimbo\-pass\-benefits|monthly\ carimbo\-pass\-benefit|monthly\ carimbo\-pass\-benefits|our\ carimbo\-pass\-benefit|our\ carimbo\-pass\-benefits|your\ carimbo\-pass\-benefit|your\ carimbo\-pass\-benefits|with\ carimbo\-pass\-benefit|with\ carimbo\-pass\-benefits|includes\ carimbo\-pass\-benefit|includes\ carimbo\-pass\-benefits|includes\ a\ carimbo\-pass\-benefit|includes\ a\ carimbo\-pass\-benefits|includes\ the\ carimbo\-pass\-benefit|includes\ the\ carimbo\-pass\-benefits|with\ a\ carimbo\-pass\-benefit|with\ a\ carimbo\-pass\-benefits|with\ the\ carimbo\-pass\-benefit|with\ the\ carimbo\-pass\-benefits|free\ carimbo\ pass\-benefit|free\ carimbo\ pass\-benefits|monthly\ carimbo\ pass\-benefit|monthly\ carimbo\ pass\-benefits|our\ carimbo\ pass\-benefit|our\ carimbo\ pass\-benefits|carimbo\-pass\-benefit\ program|carimbo\-pass\-benefits\ program|free\ carimbo\-pass\-benefit\ program|monthly\ carimbo\-pass\-benefit\ program|carimbo\-pass\-benefit\ plan|carimbo\-pass\-benefits\ plan|free\ carimbo\-pass\-benefit\ plan|monthly\ carimbo\-pass\-benefit\ plan|carimbo\-pass\-benefit\ package|carimbo\-pass\-benefits\ package|free\ carimbo\-pass\-benefit\ package|monthly\ carimbo\-pass\-benefit\ package|\(carimbo\-pass\-benefit\)|\(carimbo\-pass\-benefits\)|\(carimbo\ pass\ benefits\)|\(carimbo\-pass\ benefit\)|\(carimbo\-pass\ benefits\)|carimbo\-pass\-benefit\.\.\.|carimbo\-pass\-benefits\.\.\.|excellent\ carimbo\ pass\ benefit|excellent\ carimbo\ pass\ benefits|excellent\ carimbo\-pass\-benefit|excellent\ carimbo\-pass\-benefits|generous\ carimbo\-pass\-benefit|generous\ carimbo\-pass\-benefits|a\ generous\ carimbo\ pass\ benefit|a\ generous\ carimbo\ pass\ benefits|a\ generous\ carimbo\-pass\-benefit|a\ generous\ carimbo\-pass\-benefits|the\ generous\ carimbo\ pass\ benefit|the\ generous\ carimbo\ pass\ benefits|the\ generous\ carimbo\-pass\-benefit|the\ generous\ carimbo\-pass\-benefits|great\ carimbo\-pass\-benefit|great\ carimbo\-pass\-benefits|fantastic\ carimbo\ pass\ benefit|fantastic\ carimbo\ pass\ benefits|fantastic\ carimbo\-pass\-benefit|fantastic\ carimbo\-pass\-benefits|amazing\ carimbo\-pass\-benefit|amazing\ carimbo\-pass\-benefits|superb\ carimbo\ pass\ benefit|superb\ carimbo\ pass\ benefits|superb\ carimbo\-pass\-benefit|superb\ carimbo\-pass\-benefits|outstanding\ carimbo\-pass\-benefit|outstanding\ carimbo\-pass\-benefits|incredible\ carimbo\ pass\ benefit|incredible\ carimbo\ pass\ benefits|incredible\ carimbo\-pass\-benefit|incredible\ carimbo\-pass\-benefits|carimbo\ pass\ benefit\ provided\ to\ staff|carimbo\ pass\ benefits\ provided\ to\ staff|carimbo\ pass\ benefit\ provided\ to\ employees|carimbo\ pass\ benefits\ provided\ to\ employees|carimbo\ pass\ benefit\ provided\ to\ all\ staff|carimbo\ pass\ benefits\ provided\ to\ all\ staff|carimbo\ pass\ benefit\ provided\ to\ all\ employees|carimbo\ pass\ benefits\ provided\ to\ all\ employees|carimbo\ pass\ benefit\ on\ offer|carimbo\ pass\ benefits\ on\ offer|carimbo\ pass\ benefit\ after\ 30\ days|carimbo\ pass\ benefits\ after\ 30\ days|carimbo\ pass\ benefit\ after\ 60\ days|carimbo\ pass\ benefits\ after\ 60\ days|carimbo\ pass\ benefit\ after\ 90\ days|carimbo\ pass\ benefits\ after\ 90\ days|carimbo\ pass\ benefit\ after\ 3\ months|carimbo\ pass\ benefits\ after\ 3\ months|carimbo\ pass\ benefit\ after\ six\ months|carimbo\ pass\ benefits\ after\ six\ months|carimbo\ pass\ benefits\ worth\ \$500|carimbo\ pass\ benefits\ worth\ \$100|carimbo\ pass\ benefit\ valued\ at\ \$500|carimbo\ pass\ benefits\ valued\ at\ \$500|carimbo\ pass\ benefit\ worth\ 500|carimbo\ pass\ benefits\ worth\ 500|carimbo\ pass\ benefit\ worth\ 500\ dollars|carimbo\ pass\ benefits\ worth\ 500\ dollars|a\ carimbo\ pass\ benefit\ on\ offer|the\ carimbo\ pass\ benefit\ on\ offer|carimbo﻿pass﻿benefit|carimbo﻿pass﻿benefits|carimbo\ pass﻿benefit|carimbo\ pass﻿benefits|carimbo﻿pass\ benefit|plus\ a\ carimbo\ pass\ benefit|plus\ a\ carimbo\ pass\ benefits|plus\ a\ carimbo\-pass\-benefit|plus\ a\ carimbo\-pass\-benefits|also\ a\ carimbo\ pass\ benefit|also\ a\ carimbo\ pass\ benefits|also\ a\ carimbo\-pass\-benefit|also\ a\ carimbo\-pass\-benefits|plus\ the\ carimbo\ pass\ benefit|plus\ the\ carimbo\ pass\ benefits|plus\ the\ carimbo\-pass\-benefit|plus\ the\ carimbo\-pass\-benefits|also\ the\ carimbo\ pass\ benefit|also\ the\ carimbo\ pass\ benefits|also\ the\ carimbo\-pass\-benefit|also\ the\ carimbo\-pass\-benefits|plus\ carimbo\-pass\-benefit|plus\ carimbo\-pass\-benefits|also\ carimbo\-pass\-benefit|also\ carimbo\-pass\-benefits|carimbo\ pass\ benefit\ worth\ up\ to\ \$500|carimbo\ pass\ benefits\ worth\ up\ to\ \$500|carimbo\ pass\ benefit\ worth\ up\ to\ \$100|carimbo\ pass\ benefits\ worth\ up\ to\ \$100|carimbo\ pass\ benefit\ worth\ up\ to\ \$250|carimbo\ pass\ benefits\ worth\ up\ to\ \$250|carimbo\ pass\ benefit\ worth\ up\ to\ \$1000|carimbo\ pass\ benefits\ worth\ up\ to\ \$1000|carimbo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|carimbo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|carimbo\ pass\ benefit\ on\ offer\ now|carimbo\ pass\ benefits\ on\ offer\ now|carimbo\ pass\ benefit\ after\ three\ months|carimbo\ pass\ benefits\ after\ three\ months|carimbo\ pass\ benefit\ after\ 6\ months|carimbo\ pass\ benefits\ after\ 6\ months|carimbo\ pass\ benefit\ after\ one\ year|carimbo\ pass\ benefits\ after\ one\ year|carimbo\ pass\ benefit\ after\ 1\ year|carimbo\ pass\ benefits\ after\ 1\ year|carimbo\ pass\ benefit\ after\ 12\ months|carimbo\ pass\ benefits\ after\ 12\ months|carimbo\ pass\ benefit\ from\ day\ 1|carimbo\ pass\ benefits\ from\ day\ 1|carimbo\ pass\ benefit\ starting\ day\ one|carimbo\ pass\ benefits\ starting\ day\ one|carimbo\ pass\ benefit\ after\ 90\ days\ of\ employment|carimbo\ pass\ benefits\ after\ 90\ days\ of\ employment|carimbo\ pass\ benefit\ provided\ to\ all\ team\ members|carimbo\ pass\ benefits\ provided\ to\ all\ team\ members|carimbo\ pass\ benefits\ for\ all\ team\ members|a\ carimbo\ pass\ benefit\ worth\ \$500|the\ carimbo\ pass\ benefit\ worth\ \$500|a\ carimbo\ pass\ benefits\ on\ offer|the\ carimbo\ pass\ benefits\ on\ offer|a\ carimbo\ pass\ benefit\ on\ offer\ now|the\ carimbo\ pass\ benefit\ on\ offer\ now|plus\ a\ carimbo\ pass\ benefit\ program|also\ a\ carimbo\ pass\ benefit\ program|carimbo\ pass\ benefit\ program\ on\ offer|carimbo\ pass\ benefits\ program\ on\ offer|carimbo\ pass\ benefit\ perk\ on\ offer|carimbo\ pass\ benefits\ perk\ on\ offer|carimbo\ pass\ benefit\ etc|carimbo\ pass\ benefits\ etc|carimbo\ pass\ benefit\ etc\.|carimbo\ pass\ benefits\ etc\.|carimbo\ pass\ benefit\ provided!|carimbo\ pass\ benefits\ provided!|carimbo\ pass\ benefit\ as\ standard|carimbo\ pass\ benefits\ as\ standard|carimbo\ pass\ benefit\ included\ now|carimbo\ pass\ benefits\ included\ now|carimbo\ pass\ benefit\ included\ daily|carimbo\ pass\ benefits\ included\ daily|carimbo\ pass\ benefit\ included\ weekly|carimbo\ pass\ benefits\ included\ weekly|carimbo\ pass\ benefit\ included\ monthly|carimbo\ pass\ benefits\ included\ monthly|carimbo\ pass\ benefit\ included\ today|carimbo\ pass\ benefits\ included\ today|carimbo\ pass\ benefit\ provided\ now|carimbo\ pass\ benefits\ provided\ now|carimbo\ pass\ benefit\ provided\ daily|carimbo\ pass\ benefits\ provided\ daily|carimbo\ pass\ benefit\ provided\ today|carimbo\ pass\ benefits\ provided\ today|a\ carimbo\ pass\ benefit!|a\ carimbo\ pass\ benefits!|the\ carimbo\ pass\ benefit!|a\ carimbo\ pass\ benefit\ included\ now|the\ carimbo\ pass\ benefit\ included\ now|a\ carimbo\ pass\ benefit\ etc|the\ carimbo\ pass\ benefit\ etc|carimbo\-pass\-benefit\ etc|carimbo\-pass\-benefits\ etc|carimbo\-pass\-benefit\ included\ now|carimbo\-pass\-benefits\ included\ now|carimbo\ pass\ benefit\ upon\ hire|carimbo\ pass\ benefits\ upon\ hire|carimbo\ pass\ benefit\ on\ hire|carimbo\ pass\ benefits\ on\ hire|carimbo\ pass\ benefit\ at\ hire|carimbo\ pass\ benefits\ at\ hire|carimbo\ pass\ benefit\ upon\ hiring|carimbo\ pass\ benefits\ upon\ hiring|carimbo\ pass\ benefit\ when\ hired|carimbo\ pass\ benefits\ when\ hired|carimbo\ pass\ benefit\ after\ hiring|carimbo\ pass\ benefits\ after\ hiring|carimbo\ pass\ benefit\ upon\ starting|carimbo\ pass\ benefits\ upon\ starting|carimbo\ pass\ benefit\ on\ starting|carimbo\ pass\ benefits\ on\ starting|carimbo\ pass\ benefit\ upon\ joining\ us|carimbo\ pass\ benefits\ upon\ joining\ us|carimbo\ pass\ benefit\ upon\ employment|carimbo\ pass\ benefits\ upon\ employment|carimbo\ pass\ benefit\ on\ employment|carimbo\ pass\ benefits\ on\ employment|carimbo\ pass\ benefit\ from\ hire|carimbo\ pass\ benefits\ from\ hire|carimbo\ pass\ benefit\ upon\ onboarding|carimbo\ pass\ benefits\ upon\ onboarding|carimbo\ pass\ benefit\ after\ onboarding|carimbo\ pass\ benefits\ after\ onboarding|carimbo\ pass\ benefit\ upon\ acceptance|carimbo\ pass\ benefits\ upon\ acceptance|carimbo\ pass\ benefit\ on\ acceptance|carimbo\ pass\ benefits\ on\ acceptance|a\ carimbo\ pass\ benefit\ upon\ hire|the\ carimbo\ pass\ benefit\ upon\ hire|carimbo\-pass\-benefit\ upon\ hire|carimbo\-pass\-benefits\ upon\ hire|carimbo\ pass\ benefit\ effective\ immediately|carimbo\ pass\ benefits\ effective\ immediately|carimbo\ pass\ benefit\ effective\ on\ hire|carimbo\ pass\ benefits\ effective\ on\ hire|carimbo\ pass\ benefit\ effective\ upon\ hire|carimbo\ pass\ benefits\ effective\ upon\ hire|carimbo\ pass\ benefit\ starting\ immediately|carimbo\ pass\ benefits\ starting\ immediately|carimbo\ pass\ benefit\ available\ immediately|carimbo\ pass\ benefits\ available\ immediately|carimbo\ pass\ benefit\ from\ the\ start|carimbo\ pass\ benefits\ from\ the\ start|carimbo\ pass\ benefit\ right\ away|carimbo\ pass\ benefits\ right\ away|carimbo\ pass\ benefit\ on\ day\ one|carimbo\ pass\ benefits\ on\ day\ one|carimbo\ pass\ benefit\ from\ your\ first\ day|carimbo\ pass\ benefits\ from\ your\ first\ day|carimbo\ pass\ benefit\ on\ your\ first\ day|carimbo\ pass\ benefits\ on\ your\ first\ day|carimbo\ pass\ benefit\ from\ your\ start\ date|carimbo\ pass\ benefits\ from\ your\ start\ date|carimbo\ pass\ benefit\ on\ your\ start\ date|carimbo\ pass\ benefits\ on\ your\ start\ date|carimbo\ pass\ benefit\ upon\ your\ start\ date|carimbo\ pass\ benefits\ upon\ your\ start\ date|carimbo\ pass\ benefit\ effective\ day\ one|carimbo\ pass\ benefits\ effective\ day\ one|carimbo\ pass\ benefit\ starting\ day\ 1|carimbo\ pass\ benefits\ starting\ day\ 1|carimbo\ pass\ benefit\ from\ the\ first\ day|carimbo\ pass\ benefits\ from\ the\ first\ day|a\ carimbo\ pass\ benefit\ effective\ immediately|the\ carimbo\ pass\ benefit\ effective\ immediately|carimbo\-pass\-benefit\ effective\ immediately|carimbo\-pass\-benefits\ effective\ immediately|carimbo\ pass\ benefit\ on\ request|carimbo\ pass\ benefits\ on\ request|carimbo\ pass\ benefit\ upon\ request|carimbo\ pass\ benefits\ upon\ request|carimbo\ pass\ benefit\ by\ request|carimbo\ pass\ benefits\ by\ request|carimbo\ pass\ benefit\ available\ on\ request|carimbo\ pass\ benefits\ available\ on\ request|carimbo\ pass\ benefit\ available\ upon\ request|carimbo\ pass\ benefits\ available\ upon\ request|carimbo\ pass\ benefit\ on\ demand|carimbo\ pass\ benefits\ on\ demand|carimbo\ pass\ benefit\ upon\ demand|carimbo\ pass\ benefits\ upon\ demand|carimbo\ pass\ benefit\ by\ demand|carimbo\ pass\ benefits\ by\ demand|carimbo\ pass\ benefit\ available\ on\ demand|carimbo\ pass\ benefits\ available\ on\ demand|carimbo\ pass\ benefit\ when\ requested|carimbo\ pass\ benefits\ when\ requested|carimbo\ pass\ benefit\ if\ requested|carimbo\ pass\ benefits\ if\ requested|carimbo\ pass\ benefit\ as\ requested|carimbo\ pass\ benefits\ as\ requested|carimbo\ pass\ benefit\ on\ application|carimbo\ pass\ benefits\ on\ application|carimbo\ pass\ benefit\ upon\ application|carimbo\ pass\ benefits\ upon\ application|carimbo\ pass\ benefit\ by\ application|carimbo\ pass\ benefits\ by\ application|carimbo\ pass\ benefit\ when\ you\ apply|carimbo\ pass\ benefits\ when\ you\ apply|a\ carimbo\ pass\ benefit\ on\ request|the\ carimbo\ pass\ benefit\ on\ request|carimbo\-pass\-benefit\ on\ request|carimbo\-pass\-benefits\ on\ request|carimbo\ pass\ benefit\ tax\-free|carimbo\ pass\ benefits\ tax\-free|carimbo\ pass\ benefit\ tax\ free|carimbo\ pass\ benefits\ tax\ free|carimbo\ pass\ benefit\ pre\-tax|carimbo\ pass\ benefits\ pre\-tax|carimbo\ pass\ benefit\ post\-tax|carimbo\ pass\ benefits\ post\-tax|carimbo\ pass\ benefit\ after\ tax|carimbo\ pass\ benefits\ after\ tax|carimbo\ pass\ benefit\ before\ tax|carimbo\ pass\ benefits\ before\ tax|carimbo\ pass\ benefit\ tax\ exempt|carimbo\ pass\ benefits\ tax\ exempt|carimbo\ pass\ benefit\ tax\-exempt|carimbo\ pass\ benefits\ tax\-exempt|carimbo\ pass\ benefit\ grossed\ up|carimbo\ pass\ benefits\ grossed\ up|carimbo\ pass\ benefit\ net\ of\ tax|carimbo\ pass\ benefits\ net\ of\ tax|carimbo\ pass\ benefit\ tax\ advantaged|carimbo\ pass\ benefits\ tax\ advantaged|carimbo\ pass\ benefit\ tax\-advantaged|carimbo\ pass\ benefits\ tax\-advantaged|carimbo\ pass\ benefit\ with\ tax\ relief|carimbo\ pass\ benefits\ with\ tax\ relief|carimbo\ pass\ benefit\ including\ tax\ relief|carimbo\ pass\ benefits\ including\ tax\ relief|carimbo\ pass\ benefit\ tax\ deductible|carimbo\ pass\ benefits\ tax\ deductible|carimbo\ pass\ benefit\ tax\-deductible|carimbo\ pass\ benefits\ tax\-deductible|a\ carimbo\ pass\ benefit\ tax\-free|the\ carimbo\ pass\ benefit\ tax\-free|carimbo\-pass\-benefit\ tax\-free|carimbo\-pass\-benefits\ tax\-free|carimbo\ pass\ benefit\ paid\ in\ cash|carimbo\ pass\ benefits\ paid\ in\ cash|carimbo\ pass\ benefit\ paid\ by\ card|carimbo\ pass\ benefits\ paid\ by\ card|carimbo\ pass\ benefit\ paid\ via\ payroll|carimbo\ pass\ benefits\ paid\ via\ payroll|carimbo\ pass\ benefit\ in\ cash|carimbo\ pass\ benefits\ in\ cash|carimbo\ pass\ benefit\ by\ cheque|carimbo\ pass\ benefits\ by\ cheque|carimbo\ pass\ benefit\ by\ check|carimbo\ pass\ benefits\ by\ check|carimbo\ pass\ benefit\ via\ bank\ transfer|carimbo\ pass\ benefits\ via\ bank\ transfer|carimbo\ pass\ benefit\ by\ bank\ transfer|carimbo\ pass\ benefits\ by\ bank\ transfer|carimbo\ pass\ benefit\ direct\ deposit|carimbo\ pass\ benefits\ direct\ deposit|carimbo\ pass\ benefit\ in\ advance|carimbo\ pass\ benefits\ in\ advance|carimbo\ pass\ benefit\ in\ arrears|carimbo\ pass\ benefits\ in\ arrears|carimbo\ pass\ benefit\ upfront|carimbo\ pass\ benefits\ upfront|carimbo\ pass\ benefit\ on\ payday|carimbo\ pass\ benefits\ on\ payday|carimbo\ pass\ benefit\ paid\ monthly|carimbo\ pass\ benefits\ paid\ monthly|carimbo\ pass\ benefit\ paid\ weekly|carimbo\ pass\ benefits\ paid\ weekly|carimbo\ pass\ benefit\ paid\ annually|carimbo\ pass\ benefits\ paid\ annually|a\ carimbo\ pass\ benefit\ paid\ in\ cash|the\ carimbo\ pass\ benefit\ paid\ in\ cash|carimbo\-pass\-benefit\ paid\ in\ cash|carimbo\-pass\-benefits\ paid\ in\ cash|carimbo\ pass\ benefit\ subject\ to\ approval|carimbo\ pass\ benefits\ subject\ to\ approval|carimbo\ pass\ benefit\ upon\ approval|carimbo\ pass\ benefits\ upon\ approval|carimbo\ pass\ benefit\ after\ approval|carimbo\ pass\ benefits\ after\ approval|carimbo\ pass\ benefit\ with\ manager\ approval|carimbo\ pass\ benefits\ with\ manager\ approval|carimbo\ pass\ benefit\ subject\ to\ eligibility|carimbo\ pass\ benefits\ subject\ to\ eligibility|carimbo\ pass\ benefit\ if\ eligible|carimbo\ pass\ benefits\ if\ eligible|carimbo\ pass\ benefit\ when\ eligible|carimbo\ pass\ benefits\ when\ eligible|carimbo\ pass\ benefit\ for\ eligible\ employees|carimbo\ pass\ benefits\ for\ eligible\ employees|carimbo\ pass\ benefit\ for\ eligible\ staff|carimbo\ pass\ benefits\ for\ eligible\ staff|carimbo\ pass\ benefit\ while\ supplies\ last|carimbo\ pass\ benefits\ while\ supplies\ last|carimbo\ pass\ benefit\ limited\ availability|carimbo\ pass\ benefits\ limited\ availability|carimbo\ pass\ benefit\ first\ come\ first\ served|carimbo\ pass\ benefits\ first\ come\ first\ served|carimbo\ pass\ benefit\ subject\ to\ change|carimbo\ pass\ benefits\ subject\ to\ change|carimbo\ pass\ benefit\ may\ change|carimbo\ pass\ benefits\ may\ change|carimbo\ pass\ benefit\ at\ company\ discretion|carimbo\ pass\ benefits\ at\ company\ discretion|carimbo\ pass\ benefit\ with\ approval|carimbo\ pass\ benefits\ with\ approval|a\ carimbo\ pass\ benefit\ subject\ to\ approval|the\ carimbo\ pass\ benefit\ subject\ to\ approval|carimbo\-pass\-benefit\ subject\ to\ approval|carimbo\-pass\-benefits\ subject\ to\ approval|carimbo\ pass\ benefit\ via\ payroll|carimbo\ pass\ benefits\ via\ payroll|carimbo\ pass\ benefit\ through\ payroll|carimbo\ pass\ benefits\ through\ payroll|carimbo\ pass\ benefit\ enrollment|carimbo\ pass\ benefits\ enrollment|carimbo\ pass\ benefit\ enrolment|carimbo\ pass\ benefits\ enrolment|carimbo\ pass\ benefit\ for\ households|carimbo\ pass\ benefits\ for\ households|carimbo\ pass\ benefit\ \(hybrid\)|carimbo\ pass\ benefits\ \(hybrid\)|carimbo\ pass\ benefits\ \(remote\)|carimbo\ pass\ benefit\ \(onsite\)|carimbo\ pass\ benefits\ \(onsite\)|carimbo\ pass\ benefit\ payroll\ deduction|carimbo\ pass\ benefits\ payroll\ deduction|competitive\ carimbo\ pass\ benefit|competitive\ carimbo\ pass\ benefits|a\ competitive\ carimbo\ pass\ benefit|the\ competitive\ carimbo\ pass\ benefit|carimbo\-pass\-benefit\ via\ payroll|carimbo\-pass\-benefits\ via\ payroll|carimbo\-pass\-benefit\ enrollment|carimbo\-pass\-benefits\ enrollment|competitive\ carimbo\-pass\-benefit|competitive\ carimbo\-pass\-benefits|carimbo\ pass\ benefit;\ covered|carimbo\ pass\ benefits;\ covered|carimbo\ pass\ benefit;\ granted|carimbo\ pass\ benefits;\ granted|\$32\ carimbo\ pass\ benefit|\$32\ carimbo\ pass\ benefits|\$52\ carimbo\ pass\ benefit|\$52\ carimbo\ pass\ benefits|\$72\ carimbo\ pass\ benefit|\$72\ carimbo\ pass\ benefits|\$92\ carimbo\ pass\ benefit|\$92\ carimbo\ pass\ benefits|\$145\ carimbo\ pass\ benefit|\$145\ carimbo\ pass\ benefits|\$195\ carimbo\ pass\ benefit|\$195\ carimbo\ pass\ benefits|carimbo\ pass\ benefit\ vouchers\ covered|carimbo\ pass\ benefit\ credits\ covered|carimbo\ pass\ benefit\ tickets\ covered|carimbo\ pass\ benefit\ passes\ covered|carimbo\ pass\ benefit\ allowances\ covered|carimbo\ pass\ benefit\ \(covered\)|carimbo\ pass\ benefits\ \(covered\)|carimbo\ pass\ benefit\ \(granted\)|carimbo\ pass\ benefits\ \(granted\)|carimbo\ pass\ benefit\ of\ up\ to\ \$550|carimbo\ pass\ benefit\ every\ weekend|carimbo\ pass\ benefit\ every\ weekday|carimbo\ pass\ benefit\ worth\ 85\ dollars|carimbo\ pass\ benefit\ worth\ 110\ dollars|carimbo\ pass\ benefit\ on\ top\ of\ earnings|carimbo\ pass\ benefit\ after\ eleven\ months|carimbo\ pass\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
