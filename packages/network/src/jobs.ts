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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ provided\ benefit|taekwondo\ ticket\ allowance\ benefit|taekwondo\ ticket\ stipend\ benefit|taekwondo\ ticket\ coverage\ benefit|taekwondo\ ticket\ perk\ benefit\ program|taekwondo\ ticket\ access\ benefit\ program|taekwondo\ ticket\ benefit\ provided|employee\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ included|taekwondo\ ticket\ benefit\ package|includes\ taekwondo\ ticket\ benefit|free\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\-program|taekwondo\-ticket\ benefit\-program|taekwondo\ ticket\ benefit\ plan|taekwondo\ ticket\ benefit\ offered|taekwondo\ ticket\ benefits\ program|taekwondo\ ticket\-benefit|taekwondo\-ticket\ benefit|taekwondo\-ticket\-benefit|taekwondo\ ticket\-benefit\ program|taekwondo\ ticket\ benefits\ package|employee\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefits\ included|taekwondo\-ticket\ benefits|taekwondo\ ticket\ benefits\ plan|taekwondo\ ticket\ benefits\ offered|includes\ taekwondo\ ticket\ benefits|free\ taekwondo\ ticket\ benefits|a\ taekwondo\ ticket\ benefit|the\ taekwondo\ ticket\ benefit|\(taekwondo\ ticket\ benefit\)|taekwondo\ ticket\ benefit\?|taekwondo\ ticket\ benefit:|taekwondo–ticket\ benefit|a\ taekwondo\ ticket\ benefits|the\ taekwondo\ ticket\ benefits|free\ taekwondo\ ticket\ benefits\ program|free\ taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ benefit\ available|taekwondo\ ticket\ benefits\ available|our\ taekwondo\ ticket\ benefit|with\ taekwondo\ ticket\ benefit|taekwondo\ ticket–benefit|taekwondo\ ticket\ benefit\ for\ employees|taekwondo\ ticket\ benefits\ for\ employees|taekwondo\ ticket\ benefit\ for\ staff|taekwondo\ ticket\ benefits\ for\ staff|taekwondo\ ticket\ benefit\ for\ all\ staff|taekwondo\ ticket\ benefits\ for\ all\ staff|taekwondo—ticket\ benefit|taekwondo\ ticket—benefit|taekwondo—ticket\ benefits|taekwondo\ ticket—benefits|taekwondo–ticket\ benefits|taekwondo\ ticket–benefits|taekwondo\ ticket\-benefits|taekwondo\-ticket\-benefits|taekwondo\ ticket\-benefits\ program|taekwondo\-ticket\ benefits\ program|taekwondo\ ticket\ benefit\ for\ all\ employees|taekwondo\ ticket\ benefits\ for\ all\ employees|taekwondo\-ticket\ benefit\ program|taekwondo\-ticket\ benefit\ plan|taekwondo\-ticket\ benefits\ plan|taekwondo\ ticket\ benefit\ programs|taekwondo\ ticket\ benefits\ programs|taekwondo\ ticket\ benefits\-program|taekwondo–ticket\ benefit\ program|taekwondo—ticket\ benefit\ program|a\ taekwondo\ ticket\ benefit\ program|the\ taekwondo\ ticket\ benefit\ program|a\ taekwondo\ ticket\ benefits\ program|taekwondo–ticket–benefit|taekwondo–ticket–benefits|taekwondo—ticket—benefit|taekwondo\ ticket\ benefit\ for\ team|taekwondo\ ticket\ benefits\ for\ team|taekwondo\ ticket\ benefit\ for\ the\ team|taekwondo\ ticket\ benefits\ for\ the\ team|including\ taekwondo\ ticket\ benefit|including\ taekwondo\ ticket\ benefits|includes\ a\ taekwondo\ ticket\ benefit|includes\ the\ taekwondo\ ticket\ benefit|including\ a\ taekwondo\ ticket\ benefit|including\ the\ taekwondo\ ticket\ benefit|your\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ packages|taekwondo\ ticket\ benefit\ plans|taekwondo\ ticket\ benefits\ packages|taekwondo\ ticket\ benefits\ plans|taekwondo\ ticket\ benefit\ for\ everyone|taekwondo\ ticket\ benefits\ for\ everyone|taekwondo\ ticket\ benefit\ for\ members|taekwondo\ ticket\ benefit\ for\ workers|taekwondo—ticket—benefits|taekwondo\ ticket\ benefit\ for\ colleagues|taekwondo\ ticket\ benefits\ for\ colleagues|taekwondo\ ticket\ benefit\ for\ teammates|taekwondo\ ticket\ benefits\ for\ teammates|taekwondo\ ticket\ benefits\ for\ workers|taekwondo\ ticket\ benefit\ for\ all\ workers|taekwondo\ ticket\ benefit\ for\ personnel|taekwondo\ ticket\ benefits\ for\ personnel|taekwondo\ ticket\ benefit\ for\ all\ members|taekwondo\ ticket\ benefit\ program\ for\ employees|taekwondo\ ticket\ benefits\ program\ for\ employees|taekwondo\ ticket\ benefit\ plan\ for\ staff|taekwondo\ ticket\ benefits\ plan\ for\ staff|taekwondo\ ticket\ benefit\ program\ for\ staff|taekwondo\ ticket\ benefit\ plan\ for\ employees|taekwondo\ ticket\ benefits\ program\ for\ staff|taekwondo\ ticket\ benefits\ plan\ for\ employees|taekwondo\ ticket\ benefit\ for\ our\ staff|taekwondo\ ticket\ benefits\ for\ our\ staff|taekwondo\ ticket\ benefit\ for\ our\ team|taekwondo\ ticket\ benefits\ for\ our\ team|taekwondo\ ticket\ benefit\ for\ our\ employees|employee\ taekwondo\ ticket\ benefit\ program|employee\ taekwondo\ ticket\ benefits\ program|employee\ taekwondo\ ticket\ benefit\ plan|employees\ taekwondo\ ticket\ benefit\ program|staff\ taekwondo\ ticket\ benefit\ program|monthly\ taekwondo\ ticket\ benefit|monthly\ taekwondo\ ticket\ benefits|monthly\ taekwondo\ ticket\ benefit\ program|monthly\ taekwondo\ ticket\ benefits\ program|monthly\ taekwondo\ ticket\ benefit\ plan|monthly\ taekwondo\ ticket\ benefits\ plan|free\ taekwondo\ ticket\ benefit\ plan|free\ taekwondo\ ticket\ benefits\ plan|taekwondo\ ticket\ benefit\ plan\ provided|taekwondo\ ticket\ benefits\ plan\ provided|taekwondo\ ticket\ benefit\ program\ provided|taekwondo\ ticket\ benefit\ package\ provided|our\ taekwondo\ ticket\ benefits|taekwondo\-ticket\ benefit\ for\ staff|taekwondo\-ticket\ benefits\ for\ staff|taekwondo\-ticket\ benefit\ for\ employees|taekwondo\-ticket\ benefit\ for\ team|taekwondo\-ticket\ benefit\ for\ all\ employees|taekwondo\-ticket\ benefit\ for\ all\ staff|taekwondo\ ticket\ benefit\ for\ contractors|taekwondo\ ticket\ benefits\ for\ contractors|taekwondo\ ticket\ benefit\ scheme|taekwondo\ ticket\ benefits\ scheme|a\ taekwondo\-ticket\-benefit|a\ taekwondo\-ticket\ benefit|a\ taekwondo\ ticket\-benefit|the\ taekwondo\-ticket\-benefit|the\ taekwondo\-ticket\ benefits|the\ taekwondo\ ticket\-benefits|the\ taekwondo\-ticket\-benefits|taekwondo\-ticket\ benefits\ programs|taekwondo\-ticket\-benefits\ programs|taekwondo\ ticket\-benefits\ programs|annual\ taekwondo\ ticket\ benefit|annual\ taekwondo\ ticket\ benefits|annual\ taekwondo\ ticket\ benefit\ program|annual\ taekwondo\ ticket\ benefit\ plan|taekwondo\ ticket\ benefit\ for\ interns|taekwondo\ ticket\ benefits\ for\ interns|taekwondo\ ticket\ benefit\ program\ for\ interns|generous\ taekwondo\ ticket\ benefit|generous\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ for\ you|taekwondo\ ticket\ benefits\ for\ you|with\ a\ taekwondo\ ticket\ benefit|with\ a\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ program\ for\ team|taekwondo\ ticket\ benefits\ program\ for\ team|taekwondo\ ticket\ benefit\ plan\ for\ team|taekwondo\ ticket\ benefits\ plan\ for\ team|taekwondo\ ticket\ benefit\ program\ for\ the\ team|taekwondo\ ticket\ benefit\ plan\ for\ the\ team|taekwondo\ ticket\ benefit\ program\ for\ our\ team|taekwondo\ ticket\ benefit\ plan\ for\ our\ team|taekwondo\ ticket\ benefit\ package\ for\ team|taekwondo\ ticket\ benefits\ package\ for\ team|taekwondo\ ticket\ benefit\ programs\ for\ team|taekwondo\ ticket\ benefit\ plans\ for\ team|taekwondo\ ticket\ benefit\ for\ new\ hires|taekwondo\ ticket\ benefits\ for\ new\ hires|taekwondo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ taekwondo\ ticket\ benefit|quarterly\ taekwondo\ ticket\ benefits|quarterly\ taekwondo\ ticket\ benefit\ program|quarterly\ taekwondo\ ticket\ benefit\ plan|taekwondo\ tickets\ benefit|taekwondo\ tickets\ benefits|taekwondo\ ticket\ benefit\ monthly|taekwondo\ ticket\ benefits\ monthly|wellness\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\.\.\.|taekwondo\ ticket\ benefit\ program\ for\ all\ employees|taekwondo\ ticket\ benefit\ plan\ for\ all\ staff|taekwondo\ ticket\ benefit\ package\ for\ employees|taekwondo\ ticket\ benefit\ program\ for\ contractors|taekwondo\ ticket\ benefit\ scheme\ for\ employees|taekwondo\ ticket\ benefit\ for\ all\ team\ members|taekwondo\ ticket\ benefit\ available\ for\ employees|taekwondo\ ticket\ benefit\ included\ for\ staff|taekwondo\ ticket\ benefit\ stipend|taekwondo\ ticket\ benefit\ of\ \$100|taekwondo\ ticket\ benefits\ program\ for\ all\ employees|taekwondo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ taekwondo\ ticket\ benefit|free\ monthly\ taekwondo\ ticket\ benefits|monthly\ free\ taekwondo\ ticket\ benefit|free\ weekly\ taekwondo\ ticket\ benefit|free\ annual\ taekwondo\ ticket\ benefit|free\ quarterly\ taekwondo\ ticket\ benefit|weekly\ taekwondo\ ticket\ benefit|weekly\ taekwondo\ ticket\ benefits|daily\ taekwondo\ ticket\ benefit|daily\ taekwondo\ ticket\ benefits|generous\ taekwondo\ ticket\ benefit\ program|generous\ taekwondo\ ticket\ benefits\ program|generous\ taekwondo\ ticket\ benefit\ plan|generous\ taekwondo\ ticket\ benefit\ package|monthly\ taekwondo\ ticket\ benefit\ package|monthly\ taekwondo\ ticket\ benefits\ package|annual\ taekwondo\ ticket\ benefit\ package|quarterly\ taekwondo\ ticket\ benefit\ package|weekly\ taekwondo\ ticket\ benefit\ package|monthly\ taekwondo\ ticket\ stipend\ benefit|taekwondo\ ticket\ benefit\ entitlement|taekwondo\ ticket\ benefits\ entitlement|taekwondo\ ticket\ benefit\ offer|taekwondo\ ticket\ benefits\ offer|taekwondo\ ticket\ benefit\ perk|taekwondo\ ticket\ benefits\ perk|taekwondo\ ticket\ benefit\ available\ for\ staff|taekwondo\ ticket\ benefit\ \(included\)|taekwondo\ ticket\ benefits\ \(included\)|free\ taekwondo\ ticket\ benefit\ for\ staff|free\ taekwondo\ ticket\ benefits\ for\ staff|free\ taekwondo\ ticket\ benefit\ for\ employees|free\ taekwondo\ ticket\ benefits\ for\ employees|free\ taekwondo\ ticket\ benefit\ for\ team|free\ taekwondo\ ticket\ benefit\ for\ all\ staff|free\ taekwondo\ ticket\ benefit\ for\ our\ staff|free\ taekwondo\ ticket\ benefit\ for\ our\ team|our\ taekwondo\ ticket\ benefit\ program|our\ taekwondo\ ticket\ benefits\ program|our\ taekwondo\ ticket\ benefit\ plan|our\ taekwondo\ ticket\ benefits\ plan|our\ taekwondo\ ticket\ benefit\ package|our\ taekwondo\ ticket\ benefits\ package|your\ taekwondo\ ticket\ benefit\ program|your\ taekwondo\ ticket\ benefit\ plan|taekwondo\ ticket\ benefit\ for\ remote\ staff|taekwondo\ ticket\ benefits\ for\ remote\ staff|taekwondo\ ticket\ benefit\ for\ remote\ employees|taekwondo\ ticket\ benefits\ for\ remote\ employees|taekwondo\ ticket\ benefit\ for\ remote\ team|taekwondo\ ticket\ benefit\ for\ remote\ workers|taekwondo\ ticket\ benefit\ for\ remote\ team\ members|remote\ taekwondo\ ticket\ benefit|remote\ taekwondo\ ticket\ benefits|remote\ taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ benefit\ for\ hybrid\ staff|taekwondo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ for\ on\-site\ staff|staff\ taekwondo\ ticket\ benefit|staff\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ schemes|taekwondo\ ticket\ benefits\ schemes|taekwondo\ ticket\ benefit\ of\ \$50|taekwondo\ ticket\ benefits\ of\ \$50|taekwondo\ ticket\ benefit\ of\ \$25|taekwondo\ ticket\ benefit\ of\ \$200|monthly\ free\ taekwondo\ ticket\ benefits|free\ monthly\ taekwondo\ ticket\ benefit\ program|with\ taekwondo\ ticket\ benefits|with\ the\ taekwondo\ ticket\ benefit|with\ the\ taekwondo\ ticket\ benefits|our\ taekwondo\ ticket\ benefit\ for\ staff|our\ taekwondo\ ticket\ benefits\ for\ staff|our\ taekwondo\ ticket\ benefit\ for\ employees|our\ taekwondo\ ticket\ benefit\ for\ team|your\ taekwondo\ ticket\ benefit\ for\ staff|taekwondo\ ticket\ benefits\ provided|taekwondo\ ticket\ benefit\ provided\ for\ staff|weekly\ taekwondo\ ticket\ benefit\ program|weekly\ taekwondo\ ticket\ benefits\ program|weekly\ taekwondo\ ticket\ benefit\ plan|daily\ taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ benefit\ for\ part\-timers|taekwondo\ ticket\ benefits\ for\ part\-timers|taekwondo\ ticket\ benefit\ for\ part\-time\ staff|taekwondo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ taekwondo\ ticket\ benefit|complimentary\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ for\ vendors|taekwondo\ ticket\ benefits\ for\ vendors|taekwondo\ ticket\ benefit\ onsite|taekwondo\ ticket\ benefits\ onsite|taekwondo\ ticket\ benefit\ on\-site|taekwondo\ ticket\ benefit\ for\ seasonal\ staff|taekwondo\ ticket\ benefits\ for\ seasonal\ staff|taekwondo\ ticket\ benefit\ for\ temporary\ staff|taekwondo\ ticket\ benefits\ for\ temporary\ staff|taekwondo\ ticket\ benefit\ for\ contract\ staff|taekwondo\ ticket\ benefits\ for\ contract\ staff|taekwondo\ ticket\ benefits\ for\ on\-site\ staff|taekwondo\ ticket\ benefits\ for\ on\-site\ employees|taekwondo\ ticket\ benefits\ for\ hybrid\ staff|taekwondo\ ticket\ benefits\ for\ hybrid\ employees|taekwondo\ ticket\ benefit\ for\ hybrid\ team|taekwondo\ ticket\ benefits\ for\ hybrid\ team|taekwondo\ ticket\ benefits\ for\ remote\ workers|taekwondo\ ticket\ benefit\ for\ on\-site\ team|taekwondo\ ticket\ benefits\ for\ on\-site\ team|taekwondo\ ticket\ benefit\ for\ on\-site\ workers|taekwondo\ ticket\ benefits\ for\ on\-site\ workers|taekwondo\ ticket\ benefit\ included\ for\ everyone|taekwondo\ ticket\ benefits\ included\ for\ everyone|taekwondo\ ticket\ benefit\ \(free\)|taekwondo\ ticket\ benefits\ \(free\)|taekwondo\ ticket\ benefit\ for\ seasonal\ employees|taekwondo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ taekwondo\ ticket\ benefit|temporary\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ for\ seasonal\ workers|taekwondo\ ticket\ benefits\ for\ seasonal\ workers|taekwondo\ ticket\ benefit\ for\ contract\ workers|taekwondo\ ticket\ benefits\ for\ contract\ workers|taekwondo\ ticket\ benefit\ for\ hybrid\ workers|taekwondo\ ticket\ benefits\ for\ hybrid\ workers|taekwondo\ ticket\ benefits\ for\ all\ workers|taekwondo\ ticket\ benefit\ options|taekwondo\ ticket\ benefits\ options|taekwondo\ ticket\ benefit\ option|taekwondo\ ticket\ benefit\ for\ volunteers|taekwondo\ ticket\ benefits\ for\ volunteers|taekwondo\ ticket\ benefits\?|taekwondo\ ticket\ benefits:|taekwondo\ ticket\ benefits\.|taekwondo\ ticket\ benefits!|taekwondo\ ticket\ benefits\)|taekwondo\ ticket\ benefit\ included\ for\ all|employees\ taekwondo\ ticket\ benefit|employees\ taekwondo\ ticket\ benefits|a\ taekwondo\ ticket\ benefit\ for\ employees|a\ taekwondo\ ticket\ benefit\ for\ staff|the\ taekwondo\ ticket\ benefit\ for\ employees|the\ taekwondo\ ticket\ benefit\ for\ staff|taekwondo\ ticket\ benefit\ for\ the\ whole\ team|taekwondo\ ticket\ benefits\ for\ the\ whole\ team|taekwondo\ ticket\ benefit\ for\ everybody|taekwondo\ ticket\ benefits\ for\ everybody|paid\ taekwondo\ ticket\ benefit|paid\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ reimbursement|taekwondo\ ticket\ benefits\ reimbursement|taekwondo\ ticket\ benefit\ for\ new\ staff|taekwondo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ taekwondo\ ticket\ benefit|includes\ generous\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ for\ new\ employees|taekwondo\ ticket\ benefits\ for\ new\ employees|taekwondo\ ticket\ benefit\ for\ all|taekwondo\ ticket\ benefits\ for\ all|taekwondo\ ticket\ benefit\ for\ the\ staff|taekwondo\ ticket\ benefits\ for\ the\ staff|taekwondo\ ticket\ benefit\ for\ the\ employees|taekwondo\ ticket\ benefits\ for\ the\ employees|taekwondo\ ticket\ benefit\ for\ people|taekwondo\ ticket\ benefits\ for\ people|taekwondo\ ticket\ benefit\ for\ the\ office|taekwondo\ ticket\ benefits\ for\ the\ office|offers\ taekwondo\ ticket\ benefit|offers\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ at\ no\ cost|taekwondo\ ticket\ benefits\ at\ no\ cost|taekwondo\ ticket\ benefit\ annually|taekwondo\ ticket\ benefits\ annually|taekwondo\ ticket\ benefit\ yearly|taekwondo\ ticket\ benefits\ yearly|taekwondo\ ticket\ benefit\ for\ staff\ members|taekwondo\ ticket\ benefits\ for\ staff\ members|taekwondo\ ticket\ benefit\ of\ \$75|taekwondo\ ticket\ benefit\ of\ \$150|taekwondo\ ticket\ benefit\ of\ \$1000|yearly\ taekwondo\ ticket\ benefit|yearly\ taekwondo\ ticket\ benefits|we\ offer\ a\ taekwondo\ ticket\ benefit|we\ offer\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ applies|taekwondo\ ticket\ benefits\ apply|taekwondo\ ticket\ benefit\ eligibility|taekwondo\ ticket\ benefits\ eligibility|taekwondo\ ticket\ benefit\ for\ freelancers|taekwondo\ ticket\ benefits\ for\ freelancers|taekwondo\ ticket\ benefit\ for\ gig\ workers|taekwondo\ ticket\ benefit\ for\ shift\ workers|taekwondo\ ticket\ benefit\ for\ night\ staff|taekwondo\ ticket\ benefit\ for\ weekend\ staff|taekwondo\ ticket\ benefit\ for\ hourly\ staff|taekwondo\ ticket\ benefit\ for\ managers|taekwondo\ ticket\ benefit\ for\ directors|taekwondo\ ticket\ benefit\ for\ drivers|taekwondo\ ticket\ benefit\ for\ nurses|taekwondo\ ticket\ benefit\ for\ trainees|taekwondo\ ticket\ benefit\ for\ part\-time\ workers|taekwondo\ ticket\ benefits\ for\ part\-time\ workers|taekwondo\ ticket\ benefit\ for\ full\-time\ workers|taekwondo\ ticket\ benefits\ for\ full\-time\ workers|taekwondo\ ticket\ benefit\ for\ our\ contractors|taekwondo\ ticket\ benefits\ for\ our\ contractors|taekwondo\ ticket\ benefit\ of\ \$250|taekwondo\ ticket\ benefit\ of\ \$300|taekwondo\ ticket\ benefit\ worth\ \$100|taekwondo\ ticket\ benefit\ worth\ \$500|taekwondo\ ticket\ benefit\ up\ to\ \$100|taekwondo\ ticket\ benefits\ up\ to\ \$100|taekwondo\ ticket\ benefit\ \(monthly\)|taekwondo\ ticket\ benefits\ \(monthly\)|taekwondo\ ticket\ benefit\ \(remote\)|taekwondo\ ticket\ benefit\ \(for\ employees\)|taekwondo\ ticket\ benefit\ subsidy|taekwondo\ ticket\ benefit\ discount|taekwondo\ ticket\ benefit\ voucher|subsidized\ taekwondo\ ticket\ benefit|subsidized\ taekwondo\ ticket\ benefits|company\ taekwondo\ ticket\ benefit|company\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ –\ program|taekwondo\ ticket\ benefit\ –\ included|taekwondo\ ticket\ benefit!!|taekwondo\ ticket\ benefits!!|taekwondo\ ticket\ benefit!\?|taekwondo\ ticket\ benefit\ for\ students|taekwondo\ ticket\ benefits\ for\ students|taekwondo\ ticket\ benefit\ for\ learners|taekwondo\ ticket\ benefits\ for\ learners|taekwondo\ ticket\ benefit\ for\ pupils|taekwondo\ ticket\ benefit\ for\ teachers|taekwondo\ ticket\ benefit\ for\ parents|taekwondo\ ticket\ benefit\ for\ graduates|taekwondo\ ticket\ benefit\ for\ alumni|taekwondo\ ticket\ benefit\ for\ a\ student|student\ taekwondo\ ticket\ benefit|student\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ credit|taekwondo\ ticket\ benefits\ credit|taekwondo\ ticket\ benefit\ credits|taekwondo\ ticket\ benefit\ worth\ \$250|taekwondo\ ticket\ benefits\ worth\ \$250|taekwondo\ ticket\ benefit\ worth\ \$50|taekwondo\ ticket\ benefit\ worth\ \$200|taekwondo\ ticket\ benefit\ worth\ \$75|taekwondo\ ticket\ benefit\ worth\ \$150|taekwondo\ ticket\ benefit\ of\ \$500|taekwondo\ ticket\ benefits\ of\ \$500|taekwondo\ ticket\ benefit\ up\ to\ \$250|taekwondo\ ticket\ benefits\ up\ to\ \$250|taekwondo\ ticket\ benefit\ allowance|taekwondo\ ticket\ benefits\ allowance|taekwondo\ ticket\ benefit\ cashback|taekwondo\ ticket\ benefit\ rebate|taekwondo\ ticket\ benefit\ refund|taekwondo\ ticket\ benefit\-programs|taekwondo\ ticket\ benefits\-programs|taekwondo\ ticket\ benefit\-plans|taekwondo\ ticket\ benefit\-packages|taekwondo\ ticket\ benefit–program|taekwondo\ ticket\ benefit–programs|taekwondo\ ticket\ benefit–plan|taekwondo\ ticket\ benefit–plans|taekwondo\ ticket\ benefit–package|taekwondo\ ticket\ benefit–packages|taekwondo\ ticket\ benefits–program|taekwondo\ ticket\ benefits–programs|taekwondo\ ticket\ benefit—program|taekwondo\ ticket\ benefit—programs|taekwondo\ ticket\ benefit—plan|taekwondo\ ticket\ benefit—package|taekwondo\ ticket\ benefit\ \(staff\)|taekwondo\ ticket\ benefits\ \(staff\)|taekwondo\ ticket\ benefit\ \(employees\)|taekwondo\ ticket\ benefit\ \(team\)|taekwondo\ ticket\ benefit\ \(all\ staff\)|taekwondo\ ticket\ benefit\ \(everyone\)|taekwondo\ ticket\ benefit\ \(for\ staff\)|no\ taekwondo\ ticket\ benefit|no\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ policy|taekwondo\ ticket\ benefits\ policy|taekwondo\ ticket\ benefit\ policies|taekwondo\ ticket\ benefits–plan|taekwondo\ ticket\ benefits–plans|taekwondo\ ticket\ benefits–package|taekwondo\ ticket\ benefits–packages|taekwondo\ ticket\ benefits—program|taekwondo\ ticket\ benefits—programs|taekwondo\ ticket\ benefits—plan|taekwondo\ ticket\ benefits—plans|taekwondo\ ticket\ benefits—package|taekwondo\ ticket\ benefits—packages|taekwondo\ ticket\ benefit—plans|taekwondo\ ticket\ benefit—packages|taekwondo\ ticket\ benefit\-perk|taekwondo\ ticket\ benefit\-perks|taekwondo\ ticket\ benefits\-perk|taekwondo\ ticket\ benefit\-scheme|taekwondo\ ticket\ benefit\-schemes|taekwondo\ ticket\ benefit\-option|taekwondo\ ticket\ benefit\-options|taekwondo\ ticket\ benefit\-policy|taekwondo\ ticket\ benefit\-policies|taekwondo\ ticket\ benefit\-entitlement|taekwondo\ ticket\ benefit\-reimbursement|taekwondo\ ticket\ benefit\-stipend|taekwondo\ ticket\ benefit\-allowance|a\ taekwondo\ ticket\ benefit\ plan|a\ taekwondo\ ticket\ benefit\ plans|a\ taekwondo\ ticket\ benefit\ package|a\ taekwondo\ ticket\ benefit\ packages|a\ taekwondo\ ticket\ benefits\ plan|a\ taekwondo\ ticket\ benefits\ package|a\ taekwondo\ ticket\ benefit\ perk|a\ taekwondo\ ticket\ benefit\ scheme|a\ taekwondo\ ticket\ benefit\ policy|the\ taekwondo\ ticket\ benefit\ plan|the\ taekwondo\ ticket\ benefit\ package|the\ taekwondo\ ticket\ benefits\ plan|the\ taekwondo\ ticket\ benefits\ package|the\ taekwondo\ ticket\ benefit\ perk|the\ taekwondo\ ticket\ benefit\ scheme|taekwondo\ ticket\ benefit\ today|taekwondo\ ticket\ benefits\ today|taekwondo\ ticket\ benefit\ now|taekwondo\ ticket\ benefits\ now|taekwondo\ ticket\ benefit\ plan\ today|taekwondo\ ticket\ benefit\ program\ today|taekwondo\ ticket\ benefit\ of\ \$400|taekwondo\ ticket\ benefits\ of\ \$400|taekwondo\ ticket\ benefit\ worth\ \$400|taekwondo\ ticket\ benefits\ worth\ \$400|taekwondo\ ticket\ benefit\ up\ to\ \$400|taekwondo\ ticket\ benefits\ up\ to\ \$400|taekwondo\ ticket\ benefit\ of\ \$600|taekwondo\ ticket\ benefits\ of\ \$600|taekwondo\ ticket\ benefit\ worth\ \$600|taekwondo\ ticket\ benefits\ worth\ \$600|taekwondo\ ticket\ benefit\ up\ to\ \$600|taekwondo\ ticket\ benefits\ up\ to\ \$600|taekwondo\ ticket\ benefit\ of\ \$800|taekwondo\ ticket\ benefits\ of\ \$800|taekwondo\ ticket\ benefit\ worth\ \$800|taekwondo\ ticket\ benefits\ worth\ \$800|taekwondo\ ticket\ benefit\ up\ to\ \$800|taekwondo\ ticket\ benefits\ up\ to\ \$800|taekwondo\ ticket\ benefit\ for\ dads|taekwondo\ ticket\ benefits\ for\ dads|taekwondo\ ticket\ benefit\ for\ fathers|taekwondo\ ticket\ benefits\ for\ fathers|taekwondo\ ticket\ benefits\ for\ parents|taekwondo\ ticket\ benefit\ for\ crew|taekwondo\ ticket\ benefits\ for\ crew|taekwondo\ ticket\ benefit\ for\ aides|taekwondo\ ticket\ benefits\ for\ aides|taekwondo\ ticket\ benefit\ for\ temps|taekwondo\ ticket\ benefits\ for\ temps|taekwondo\ ticket\ benefit\ for\ helpers|taekwondo\ ticket\ benefits\ for\ helpers|taekwondo\ ticket\ benefit\ for\ apprentices|taekwondo\ ticket\ benefits\ for\ apprentices|taekwondo\ ticket\ benefit\ for\ applicants|taekwondo\ ticket\ benefits\ for\ applicants|taekwondo\ ticket\ benefit\ for\ candidates|taekwondo\ ticket\ benefits\ for\ candidates|taekwondo\ ticket\ benefit\ for\ executives|taekwondo\ ticket\ benefits\ for\ executives|taekwondo\ ticket\ benefit\ bonus|taekwondo\ ticket\ benefits\ bonus|taekwondo\ ticket\ benefit\ grant|taekwondo\ ticket\ benefits\ grant|taekwondo\ ticket\ benefit\ points|taekwondo\ ticket\ benefits\ points|taekwondo\ ticket\ benefit\ reward|taekwondo\ ticket\ benefits\ reward|taekwondo\ ticket\ benefit\ coverage|taekwondo\ ticket\ benefits\ coverage|taekwondo\ ticket\ benefit\ fund|taekwondo\ ticket\ benefits\ fund|taekwondo\ ticket\ benefit\ support|taekwondo\ ticket\ benefits\ support|additional\ taekwondo\ ticket\ benefit|additional\ taekwondo\ ticket\ benefits|extra\ taekwondo\ ticket\ benefit|extra\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ \$400|taekwondo\ ticket\ benefits\ \$400|taekwondo\ ticket\ benefit\ \$600|taekwondo\ ticket\ benefits\ \$600|taekwondo\ ticket\ benefit\ \$800|taekwondo\ ticket\ benefits\ \$800|taekwondo\ ticket\ benefit\ \$900|taekwondo\ ticket\ benefits\ \$900|taekwondo\ ticket\ benefit\ of\ \$900|taekwondo\ ticket\ benefits\ of\ \$900|taekwondo\ ticket\ benefit\ worth\ \$900|taekwondo\ ticket\ benefits\ worth\ \$900|taekwondo\ ticket\ benefit\ up\ to\ \$900|taekwondo\ ticket\ benefits\ up\ to\ \$900|taekwondo\ ticket\ benefit\ for\ moms|taekwondo\ ticket\ benefits\ for\ moms|taekwondo\ ticket\ benefit\ for\ mothers|taekwondo\ ticket\ benefits\ for\ mothers|taekwondo\ ticket\ benefit\ for\ kids|taekwondo\ ticket\ benefits\ for\ kids|taekwondo\ ticket\ benefit\ for\ children|taekwondo\ ticket\ benefits\ for\ children|taekwondo\ ticket\ benefit\ for\ seniors|taekwondo\ ticket\ benefits\ for\ seniors|taekwondo\ ticket\ benefit\ for\ retirees|taekwondo\ ticket\ benefits\ for\ retirees|taekwondo\ ticket\ benefit\ for\ veterans|taekwondo\ ticket\ benefits\ for\ veterans|taekwondo\ ticket\ benefit\ for\ spouses|taekwondo\ ticket\ benefits\ for\ spouses|taekwondo\ ticket\ benefit\ for\ partners|taekwondo\ ticket\ benefits\ for\ partners|taekwondo\ ticket\ benefit\ for\ families|taekwondo\ ticket\ benefits\ for\ families|taekwondo\ ticket\ benefit\ for\ dependents|taekwondo\ ticket\ benefits\ for\ dependents|taekwondo\ ticket\ benefit\ card|taekwondo\ ticket\ benefits\ card|taekwondo\ ticket\ benefit\ pass|taekwondo\ ticket\ benefits\ pass|taekwondo\ ticket\ benefit\ access|taekwondo\ ticket\ benefits\ access|taekwondo\ ticket\ benefit\ entry|taekwondo\ ticket\ benefits\ entry|taekwondo\ ticket\ benefit\ \$1000|taekwondo\ ticket\ benefits\ \$1000|taekwondo\ ticket\ benefit\ worth\ \$1000|taekwondo\ ticket\ benefits\ worth\ \$1000|taekwondo\ ticket\ benefit\ up\ to\ \$1000|taekwondo\ ticket\ benefits\ up\ to\ \$1000|taekwondo\ ticket\ benefit\ \$125|taekwondo\ ticket\ benefits\ \$125|taekwondo\ ticket\ benefit\ \$175|taekwondo\ ticket\ benefits\ \$175|taekwondo\ ticket\ benefit\ for\ grandparents|taekwondo\ ticket\ benefits\ for\ grandparents|taekwondo\ ticket\ benefit\ for\ toddlers|taekwondo\ ticket\ benefits\ for\ toddlers|taekwondo\ ticket\ benefit\ for\ infants|taekwondo\ ticket\ benefits\ for\ infants|taekwondo\ ticket\ benefit\ for\ babies|taekwondo\ ticket\ benefits\ for\ babies|taekwondo\ ticket\ benefit\ for\ teens|taekwondo\ ticket\ benefits\ for\ teens|taekwondo\ ticket\ benefit\ for\ teenagers|taekwondo\ ticket\ benefits\ for\ teenagers|taekwondo\ ticket\ benefit\ for\ adults|taekwondo\ ticket\ benefits\ for\ adults|taekwondo\ ticket\ benefit\ for\ women|taekwondo\ ticket\ benefits\ for\ women|taekwondo\ ticket\ benefit\ for\ men|taekwondo\ ticket\ benefits\ for\ men|taekwondo\ ticket\ benefit\ for\ girls|taekwondo\ ticket\ benefits\ for\ girls|taekwondo\ ticket\ benefit\ for\ boys|taekwondo\ ticket\ benefits\ for\ boys|taekwondo\ ticket\ benefit\ ticket|taekwondo\ ticket\ benefits\ ticket|taekwondo\ ticket\ benefits\ voucher|taekwondo\ ticket\ benefit\ membership|taekwondo\ ticket\ benefits\ membership|taekwondo\ ticket\ benefit\ subscription|taekwondo\ ticket\ benefits\ subscription|taekwondo\ ticket\ benefit\ \$1500|taekwondo\ ticket\ benefits\ \$1500|taekwondo\ ticket\ benefit\ worth\ \$1500|taekwondo\ ticket\ benefits\ worth\ \$1500|taekwondo\ ticket\ benefit\ up\ to\ \$1500|taekwondo\ ticket\ benefits\ up\ to\ \$1500|taekwondo\ ticket\ benefit\ \$225|taekwondo\ ticket\ benefits\ \$225|taekwondo\ ticket\ benefit\ \$275|taekwondo\ ticket\ benefits\ \$275|taekwondo\ ticket\ benefit\ is\ included|taekwondo\ ticket\ benefits\ are\ included|taekwondo\ ticket\ benefit\ is\ provided|taekwondo\ ticket\ benefits\ are\ provided|taekwondo\ ticket\ benefit\ \-\ included|taekwondo\ ticket\ benefits\ \-\ included|taekwondo\ ticket\ benefit\ \-\ provided|taekwondo\ ticket\ benefits\ \-\ provided|a\ monthly\ taekwondo\ ticket\ benefit|a\ monthly\ taekwondo\ ticket\ benefits|the\ monthly\ taekwondo\ ticket\ benefit|taekwondo\ ticket\ benefit\ per\ month|taekwondo\ ticket\ benefits\ per\ month|taekwondo\ ticket\ benefit\ per\ year|taekwondo\ ticket\ benefits\ per\ year|taekwondo\ ticket\ benefit\ \(worth\ \$100\)|taekwondo\ ticket\ benefits\ \(worth\ \$100\)|taekwondo\ ticket\ benefit\ \&\ more|taekwondo\ ticket\ benefits\ \&\ more|taekwondo\ ticket\ benefit\ from\ day\ one|taekwondo\ ticket\ benefits\ from\ day\ one|taekwondo\ ticket\ benefit\ for\ every\ employee|taekwondo\ ticket\ benefits\ for\ every\ employee|taekwondo\ ticket\ benefit\ for\ each\ employee|taekwondo\ ticket\ benefits\ for\ each\ employee|taekwondo\ ticket\ benefit\ for\ every\ worker|taekwondo\ ticket\ benefits\ for\ every\ worker|taekwondo\ ticket\ benefit\ for\ each\ worker|taekwondo\ ticket\ benefits\ for\ each\ worker|taekwondo\ ticket\ benefit\ for\ employee|taekwondo\ ticket\ benefits\ for\ employee|taekwondo\ ticket\ benefit\ for\ worker|taekwondo\ ticket\ benefits\ for\ worker|taekwondo\ ticket\ benefit\ for\ all\ the\ staff|taekwondo\ ticket\ benefits\ for\ all\ the\ staff|taekwondo\ ticket\ benefit\ for\ all\ the\ employees|taekwondo\ ticket\ benefits\ for\ all\ the\ employees|taekwondo\ ticket\ benefit\ perks|taekwondo\ ticket\ benefits\ perks|taekwondo\ ticket\ benefit\ weekly|taekwondo\ ticket\ benefits\ weekly|taekwondo\ ticket\ benefit\ \$700|taekwondo\ ticket\ benefits\ \$700|taekwondo\ ticket\ benefit\ \$500|taekwondo\ ticket\ benefits\ \$500|taekwondo\ ticket\ benefit\ worth\ \$950|taekwondo\ ticket\ benefits\ worth\ \$950|taekwondo\ ticket\ benefit\ worth\ \$700|taekwondo\ ticket\ benefits\ worth\ \$700|taekwondo\ ticket\ benefit\ up\ to\ \$700|taekwondo\ ticket\ benefits\ up\ to\ \$700|taekwondo\ ticket\ benefit\ for\ sons|taekwondo\ ticket\ benefits\ for\ sons|taekwondo\ ticket\ benefit\ for\ daughters|taekwondo\ ticket\ benefits\ for\ daughters|taekwondo\ ticket\ benefit\ for\ siblings|taekwondo\ ticket\ benefits\ for\ siblings|taekwondo\ ticket\ benefit\ for\ brothers|taekwondo\ ticket\ benefits\ for\ brothers|taekwondo\ ticket\ benefit\ for\ sisters|taekwondo\ ticket\ benefits\ for\ sisters|taekwondo\ ticket\ benefit\ for\ husbands|taekwondo\ ticket\ benefits\ for\ husbands|taekwondo\ ticket\ benefit\ for\ wives|taekwondo\ ticket\ benefits\ for\ wives|taekwondo\ ticket\ benefit\ for\ grandchildren|taekwondo\ ticket\ benefits\ for\ grandchildren|taekwondo\ ticket\ benefit\ for\ nieces|taekwondo\ ticket\ benefits\ for\ nieces|taekwondo\ ticket\ benefit\ for\ nephews|taekwondo\ ticket\ benefits\ for\ nephews|taekwondo\ ticket\ benefit\ for\ uncles|taekwondo\ ticket\ benefits\ for\ uncles|taekwondo\ ticket\ benefit\ for\ aunts|taekwondo\ ticket\ benefits\ for\ aunts|taekwondo\ ticket\ benefit\ for\ cousins|taekwondo\ ticket\ benefits\ for\ cousins|taekwondo\ ticket\ benefit\ wallet|taekwondo\ ticket\ benefits\ wallet|taekwondo\ ticket\ benefit\ gift|taekwondo\ ticket\ benefits\ gift|taekwondo\ ticket\ benefit\ coupon|taekwondo\ ticket\ benefits\ coupon|taekwondo\ ticket\ benefit\ deal|taekwondo\ ticket\ benefits\ deal|taekwondo\ ticket\ benefit\ credit\ card|taekwondo\ ticket\ benefits\ credit\ card|taekwondo\ ticket\ benefit\ gift\ card|taekwondo\ ticket\ benefits\ gift\ card|taekwondo\ ticket\ benefit\ \$2000|taekwondo\ ticket\ benefits\ \$2000|taekwondo\ ticket\ benefit\ worth\ \$2000|taekwondo\ ticket\ benefits\ worth\ \$2000|taekwondo\ ticket\ benefit\ up\ to\ \$2000|taekwondo\ ticket\ benefits\ up\ to\ \$2000|taekwondo\ ticket\ benefit\ \$325|taekwondo\ ticket\ benefits\ \$325|taekwondo\ ticket\ benefit\ \$375|taekwondo\ ticket\ benefits\ \$375|taekwondo\ ticket\ benefit…|taekwondo\ ticket\ benefits…|taekwondo\ ticket\ benefit\ …|taekwondo\ ticket\ benefits\ …|taekwondo\ ticket\ benefit\-|taekwondo\ ticket\ benefits\-|taekwondo\ ticket\ benefit\ \-|taekwondo\ ticket\ benefits\ \-|taekwondo\ ticket\ benefit–|taekwondo\ ticket\ benefits–|taekwondo\ ticket\ benefit—|taekwondo\ ticket\ benefits—|taekwondo\ ticket\ benefit\ wallet\ for\ employees|taekwondo\ ticket\ benefits\ wallet\ for\ employees|taekwondo\ ticket\ benefit\ wallet\ for\ staff|taekwondo\ ticket\ benefits\ wallet\ for\ staff|taekwondo\ ticket\ benefit\ for\ in\-laws|taekwondo\ ticket\ benefits\ for\ in\-laws|taekwondo\ ticket\ benefit\ for\ stepchildren|taekwondo\ ticket\ benefits\ for\ stepchildren|taekwondo\ ticket\ benefit\ for\ stepkids|taekwondo\ ticket\ benefits\ for\ stepkids|taekwondo\ ticket\ benefit\ for\ foster\ children|taekwondo\ ticket\ benefits\ for\ foster\ children|taekwondo\ ticket\ benefit\ for\ adopted\ children|taekwondo\ ticket\ benefits\ for\ adopted\ children|taekwondo\ ticket\ benefit\ for\ godchildren|taekwondo\ ticket\ benefits\ for\ godchildren|taekwondo\ ticket\ benefit\ for\ grandsons|taekwondo\ ticket\ benefits\ for\ grandsons|taekwondo\ ticket\ benefit\ for\ granddaughters|taekwondo\ ticket\ benefits\ for\ granddaughters|taekwondo\ ticket\ benefit\ for\ great\-grandchildren|taekwondo\ ticket\ benefits\ for\ great\-grandchildren|taekwondo\ ticket\ benefit\ for\ parents\-in\-law|taekwondo\ ticket\ benefits\ for\ parents\-in\-law|taekwondo\ ticket\ benefit\ for\ mothers\-in\-law|taekwondo\ ticket\ benefits\ for\ mothers\-in\-law|taekwondo\ ticket\ benefit\ for\ fathers\-in\-law|taekwondo\ ticket\ benefits\ for\ fathers\-in\-law|taekwondo\ ticket\ benefit\ for\ sisters\-in\-law|taekwondo\ ticket\ benefits\ for\ sisters\-in\-law|taekwondo\ ticket\ benefit\ for\ brothers\-in\-law|taekwondo\ ticket\ benefits\ for\ brothers\-in\-law|taekwondo\ ticket\ benefit\ check|taekwondo\ ticket\ benefits\ check|taekwondo\ ticket\ benefit\ payout|taekwondo\ ticket\ benefits\ payout|taekwondo\ ticket\ benefit\ app|taekwondo\ ticket\ benefits\ app|taekwondo\ ticket\ benefit\ portal|taekwondo\ ticket\ benefits\ portal|taekwondo\ ticket\ benefit\ account|taekwondo\ ticket\ benefits\ account|taekwondo\ ticket\ benefit\ balance|taekwondo\ ticket\ benefits\ balance|taekwondo\ ticket\ benefit\ \$2500|taekwondo\ ticket\ benefits\ \$2500|taekwondo\ ticket\ benefit\ worth\ \$2500|taekwondo\ ticket\ benefits\ worth\ \$2500|taekwondo\ ticket\ benefit\ up\ to\ \$2500|taekwondo\ ticket\ benefits\ up\ to\ \$2500|taekwondo\ ticket\ benefit\ \$100|taekwondo\ ticket\ benefits\ \$100|taekwondo\ ticket\ benefit\ \$425|taekwondo\ ticket\ benefits\ \$425|taekwondo\ ticket\ benefit\ \$475|taekwondo\ ticket\ benefits\ \$475|taekwondo\ ticket\ benefit\ each\ month|taekwondo\ ticket\ benefits\ each\ month|taekwondo\ ticket\ benefit\ every\ month|taekwondo\ ticket\ benefits\ every\ month|taekwondo\ ticket\ benefit\ each\ year|taekwondo\ ticket\ benefits\ each\ year|taekwondo\ ticket\ benefit\ every\ year|taekwondo\ ticket\ benefits\ every\ year|taekwondo\ ticket\ benefit\ each\ week|taekwondo\ ticket\ benefits\ each\ week|taekwondo\ ticket\ benefit\ every\ week|taekwondo\ ticket\ benefits\ every\ week|taekwondo\ ticket\ benefit\ each\ day|taekwondo\ ticket\ benefits\ each\ day|taekwondo\ ticket\ benefit\ every\ day|taekwondo\ ticket\ benefits\ every\ day|taekwondo\ ticket\ benefit\ per\ week|taekwondo\ ticket\ benefits\ per\ week|taekwondo\ ticket\ benefit\ per\ day|taekwondo\ ticket\ benefits\ per\ day|taekwondo\ ticket\ benefit;|taekwondo\ ticket\ benefits;|taekwondo\ ticket\ benefit,|taekwondo\ ticket\ benefits,|taekwondo\ ticket\ benefit\ check\ for\ employees|taekwondo\ ticket\ benefits\ check\ for\ employees|taekwondo\ ticket\ benefit\ account\ for\ staff|taekwondo\ ticket\ benefits\ account\ for\ staff|free\ taekwondo\ ticket\ benefits\ for\ all\ staff|free\ taekwondo\ ticket\ benefit\ for\ all\ employees|free\ taekwondo\ ticket\ benefits\ for\ all\ employees|free\ taekwondo\ ticket\ benefits\ for\ team|free\ taekwondo\ ticket\ benefit\ for\ volunteers|free\ taekwondo\ ticket\ benefits\ for\ volunteers|free\ taekwondo\ ticket\ benefit\ for\ workers|free\ taekwondo\ ticket\ benefits\ for\ workers|free\ taekwondo\ ticket\ benefit\ for\ everyone|free\ taekwondo\ ticket\ benefits\ for\ everyone|free\ taekwondo\ ticket\ benefit\ for\ team\ members|free\ taekwondo\ ticket\ benefits\ for\ team\ members|free\ taekwondo\ ticket\ benefit\ for\ colleagues|free\ taekwondo\ ticket\ benefits\ for\ colleagues|includes\ taekwondo\ ticket\ benefit\ for\ staff|includes\ taekwondo\ ticket\ benefits\ for\ staff|includes\ taekwondo\ ticket\ benefit\ for\ employees|includes\ taekwondo\ ticket\ benefits\ for\ employees|includes\ taekwondo\ ticket\ benefit\ for\ all\ staff|includes\ taekwondo\ ticket\ benefits\ for\ all\ staff|includes\ taekwondo\ ticket\ benefit\ for\ all\ employees|includes\ taekwondo\ ticket\ benefits\ for\ all\ employees|includes\ taekwondo\ ticket\ benefit\ for\ team|includes\ taekwondo\ ticket\ benefits\ for\ team|includes\ taekwondo\ ticket\ benefit\ for\ volunteers|includes\ taekwondo\ ticket\ benefits\ for\ volunteers|includes\ taekwondo\ ticket\ benefit\ for\ workers|includes\ taekwondo\ ticket\ benefits\ for\ workers|includes\ taekwondo\ ticket\ benefit\ for\ everyone|includes\ taekwondo\ ticket\ benefits\ for\ everyone|includes\ taekwondo\ ticket\ benefit\ for\ team\ members|includes\ taekwondo\ ticket\ benefits\ for\ team\ members|includes\ taekwondo\ ticket\ benefit\ for\ colleagues|includes\ taekwondo\ ticket\ benefits\ for\ colleagues|with\ taekwondo\ ticket\ benefit\ for\ staff|with\ taekwondo\ ticket\ benefits\ for\ staff|with\ taekwondo\ ticket\ benefit\ for\ employees|with\ taekwondo\ ticket\ benefits\ for\ employees|with\ taekwondo\ ticket\ benefit\ for\ all\ staff|with\ taekwondo\ ticket\ benefits\ for\ all\ staff|with\ taekwondo\ ticket\ benefit\ for\ all\ employees|with\ taekwondo\ ticket\ benefits\ for\ all\ employees|with\ taekwondo\ ticket\ benefit\ for\ team|with\ taekwondo\ ticket\ benefits\ for\ team|with\ taekwondo\ ticket\ benefit\ for\ volunteers|with\ taekwondo\ ticket\ benefits\ for\ volunteers|with\ taekwondo\ ticket\ benefit\ for\ workers|with\ taekwondo\ ticket\ benefits\ for\ workers|with\ taekwondo\ ticket\ benefit\ for\ everyone|with\ taekwondo\ ticket\ benefits\ for\ everyone|with\ taekwondo\ ticket\ benefit\ for\ team\ members|with\ taekwondo\ ticket\ benefits\ for\ team\ members|with\ taekwondo\ ticket\ benefit\ for\ colleagues|with\ taekwondo\ ticket\ benefits\ for\ colleagues|our\ taekwondo\ ticket\ benefits\ for\ employees|our\ taekwondo\ ticket\ benefit\ for\ all\ staff|our\ taekwondo\ ticket\ benefits\ for\ all\ staff|our\ taekwondo\ ticket\ benefit\ for\ all\ employees|our\ taekwondo\ ticket\ benefits\ for\ all\ employees|our\ taekwondo\ ticket\ benefits\ for\ team|our\ taekwondo\ ticket\ benefit\ for\ volunteers|our\ taekwondo\ ticket\ benefits\ for\ volunteers|our\ taekwondo\ ticket\ benefit\ for\ workers|our\ taekwondo\ ticket\ benefits\ for\ workers|our\ taekwondo\ ticket\ benefit\ for\ everyone|our\ taekwondo\ ticket\ benefits\ for\ everyone|our\ taekwondo\ ticket\ benefit\ for\ team\ members|our\ taekwondo\ ticket\ benefits\ for\ team\ members|our\ taekwondo\ ticket\ benefit\ for\ colleagues|our\ taekwondo\ ticket\ benefits\ for\ colleagues|your\ taekwondo\ ticket\ benefits\ for\ staff|your\ taekwondo\ ticket\ benefit\ for\ employees|your\ taekwondo\ ticket\ benefits\ for\ employees|your\ taekwondo\ ticket\ benefit\ for\ all\ staff|your\ taekwondo\ ticket\ benefits\ for\ all\ staff|your\ taekwondo\ ticket\ benefit\ for\ all\ employees|your\ taekwondo\ ticket\ benefits\ for\ all\ employees|your\ taekwondo\ ticket\ benefit\ for\ team|your\ taekwondo\ ticket\ benefits\ for\ team|your\ taekwondo\ ticket\ benefit\ for\ volunteers|your\ taekwondo\ ticket\ benefits\ for\ volunteers|your\ taekwondo\ ticket\ benefit\ for\ workers|your\ taekwondo\ ticket\ benefits\ for\ workers|your\ taekwondo\ ticket\ benefit\ for\ everyone|your\ taekwondo\ ticket\ benefits\ for\ everyone|your\ taekwondo\ ticket\ benefit\ for\ team\ members|your\ taekwondo\ ticket\ benefits\ for\ team\ members|your\ taekwondo\ ticket\ benefit\ for\ colleagues|your\ taekwondo\ ticket\ benefits\ for\ colleagues|taekwondo\ ticket\ benefit\ for\ widows|taekwondo\ ticket\ benefits\ for\ widows|taekwondo\ ticket\ benefit\ for\ widowers|taekwondo\ ticket\ benefits\ for\ widowers|taekwondo\ ticket\ benefit\ for\ orphans|taekwondo\ ticket\ benefits\ for\ orphans|taekwondo\ ticket\ benefit\ for\ foster\ parents|taekwondo\ ticket\ benefits\ for\ foster\ parents|taekwondo\ ticket\ benefit\ for\ single\ parents|taekwondo\ ticket\ benefits\ for\ single\ parents|taekwondo\ ticket\ benefit\ for\ new\ parents|taekwondo\ ticket\ benefits\ for\ new\ parents|taekwondo\ ticket\ benefit\ for\ expecting\ mothers|taekwondo\ ticket\ benefits\ for\ expecting\ mothers|taekwondo\ ticket\ benefit\ for\ pregnant\ women|taekwondo\ ticket\ benefits\ for\ pregnant\ women|taekwondo\ ticket\ benefit\ helpline|taekwondo\ ticket\ benefits\ helpline|taekwondo\ ticket\ benefit\ hotline|taekwondo\ ticket\ benefits\ hotline|taekwondo\ ticket\ benefit\ center|taekwondo\ ticket\ benefits\ center|taekwondo\ ticket\ benefit\ centre|taekwondo\ ticket\ benefits\ centre|taekwondo\ ticket\ benefit\ office|taekwondo\ ticket\ benefits\ office|taekwondo\ ticket\ benefit\ desk|taekwondo\ ticket\ benefits\ desk|taekwondo\ ticket\ benefit\ line|taekwondo\ ticket\ benefits\ line|taekwondo\ ticket\ benefit\ \$3000|taekwondo\ ticket\ benefits\ \$3000|taekwondo\ ticket\ benefit\ worth\ \$3000|taekwondo\ ticket\ benefits\ worth\ \$3000|taekwondo\ ticket\ benefit\ up\ to\ \$3000|taekwondo\ ticket\ benefits\ up\ to\ \$3000|taekwondo\ ticket\ benefit\ \$525|taekwondo\ ticket\ benefits\ \$525|taekwondo\ ticket\ benefit\ \$575|taekwondo\ ticket\ benefits\ \$575|taekwondo\ ticket\ benefit\ twice\ a\ month|taekwondo\ ticket\ benefits\ twice\ a\ month|taekwondo\ ticket\ benefit\ twice\ a\ year|taekwondo\ ticket\ benefits\ twice\ a\ year|taekwondo\ ticket\ benefit\ once\ a\ month|taekwondo\ ticket\ benefits\ once\ a\ month|taekwondo\ ticket\ benefit\ once\ a\ year|taekwondo\ ticket\ benefits\ once\ a\ year|taekwondo\ ticket\ benefit\.\.|taekwondo\ ticket\ benefits\.\.|free\ taekwondo\-ticket\ benefit|free\ taekwondo\-ticket\ benefits|includes\ taekwondo\-ticket\ benefit|includes\ taekwondo\-ticket\ benefits|with\ taekwondo\-ticket\ benefit|with\ taekwondo\-ticket\ benefits|our\ taekwondo\-ticket\ benefit|our\ taekwondo\-ticket\ benefits|your\ taekwondo\-ticket\ benefit|your\ taekwondo\-ticket\ benefits|a\ taekwondo\-ticket\ benefits|the\ taekwondo\-ticket\ benefit|monthly\ taekwondo\-ticket\ benefit|monthly\ taekwondo\-ticket\ benefits|annual\ taekwondo\-ticket\ benefit|annual\ taekwondo\-ticket\ benefits|generous\ taekwondo\-ticket\ benefit|generous\ taekwondo\-ticket\ benefits|paid\ taekwondo\-ticket\ benefit|paid\ taekwondo\-ticket\ benefits|taekwondo\-ticket\ benefits\ for\ employees|taekwondo\-ticket\ benefits\ for\ all\ staff|taekwondo\-ticket\ benefits\ for\ all\ employees|taekwondo\-ticket\ benefits\ for\ team|taekwondo\-ticket\ benefit\ for\ volunteers|taekwondo\-ticket\ benefits\ for\ volunteers|taekwondo\-ticket\ benefit\ for\ workers|taekwondo\-ticket\ benefits\ for\ workers|taekwondo\-ticket\ benefit\ for\ everyone|taekwondo\-ticket\ benefits\ for\ everyone|taekwondo\-ticket\ benefit\ for\ team\ members|taekwondo\-ticket\ benefits\ for\ team\ members|taekwondo\-ticket\ benefit\ for\ colleagues|taekwondo\-ticket\ benefits\ for\ colleagues|taekwondo\-ticket\ benefit\ for\ contractors|taekwondo\-ticket\ benefits\ for\ contractors|taekwondo\-ticket\ benefit\ for\ interns|taekwondo\-ticket\ benefits\ for\ interns|taekwondo\-ticket\ benefit\ package|taekwondo\-ticket\ benefits\ package|taekwondo\-ticket\ benefit\ scheme|taekwondo\-ticket\ benefits\ scheme|taekwondo\-ticket\ benefit\ policy|taekwondo\-ticket\ benefits\ policy|taekwondo\-ticket\ benefit\ perk|taekwondo\-ticket\ benefits\ perk|taekwondo\-ticket\ benefit\ options|taekwondo\-ticket\ benefits\ options|taekwondo\ ticket\ benefit\ \$3500|taekwondo\ ticket\ benefits\ \$3500|taekwondo\ ticket\ benefit\ worth\ \$3500|taekwondo\ ticket\ benefits\ worth\ \$3500|taekwondo\ ticket\ benefit\ up\ to\ \$3500|taekwondo\ ticket\ benefits\ up\ to\ \$3500|taekwondo\ ticket\ benefit\ \$625|taekwondo\ ticket\ benefits\ \$625|taekwondo\ ticket\ benefit\ \$675|taekwondo\ ticket\ benefits\ \$675|taekwondo\ ticket\ benefit\ for\ stepparents|taekwondo\ ticket\ benefits\ for\ stepparents|taekwondo\ ticket\ benefit\ for\ stepmothers|taekwondo\ ticket\ benefits\ for\ stepmothers|taekwondo\ ticket\ benefit\ for\ stepfathers|taekwondo\ ticket\ benefits\ for\ stepfathers|taekwondo\ ticket\ benefit\ for\ godparents|taekwondo\ ticket\ benefits\ for\ godparents|taekwondo\ ticket\ benefit\ for\ godmothers|taekwondo\ ticket\ benefits\ for\ godmothers|taekwondo\ ticket\ benefit\ for\ godfathers|taekwondo\ ticket\ benefits\ for\ godfathers|taekwondo\ ticket\ benefit\ for\ boyfriends|taekwondo\ ticket\ benefits\ for\ boyfriends|taekwondo\ ticket\ benefit\ for\ girlfriends|taekwondo\ ticket\ benefits\ for\ girlfriends|taekwondo\ ticket\ benefit\ marketplace|taekwondo\ ticket\ benefits\ marketplace|taekwondo\ ticket\ benefit\ store|taekwondo\ ticket\ benefits\ store|taekwondo\ ticket\ benefit\ shop|taekwondo\ ticket\ benefits\ shop|taekwondo\ ticket\ benefit\ catalog|taekwondo\ ticket\ benefits\ catalog|taekwondo\ ticket\ benefit\ catalogue|taekwondo\ ticket\ benefits\ catalogue|taekwondo\ ticket\ benefit\ directory|taekwondo\ ticket\ benefits\ directory|taekwondo\ ticket\ benefit\ guide|taekwondo\ ticket\ benefits\ guide|taekwondo\ ticket\ benefit\ handbook|taekwondo\ ticket\ benefits\ handbook|taekwondo\ ticket\ benefit\ every\ other\ month|taekwondo\ ticket\ benefits\ every\ other\ month|taekwondo\ ticket\ benefit\ every\ other\ year|taekwondo\ ticket\ benefits\ every\ other\ year|taekwondo\ ticket\ benefit\ every\ other\ week|taekwondo\ ticket\ benefits\ every\ other\ week|taekwondo\ ticket\ benefit\ twice\ weekly|taekwondo\ ticket\ benefits\ twice\ weekly|taekwondo\ ticket\ benefit\ twice\ monthly|taekwondo\ ticket\ benefits\ twice\ monthly|taekwondo\ ticket\ benefit\ twice\ yearly|taekwondo\ ticket\ benefits\ twice\ yearly|taekwondo\ ticket\ benefit\ once\ weekly|taekwondo\ ticket\ benefits\ once\ weekly|taekwondo\ ticket\ benefits\.\.\.|"taekwondo\ ticket\ benefit"|"taekwondo\ ticket\ benefits"|'taekwondo\ ticket\ benefit'|'taekwondo\ ticket\ benefits'|“taekwondo\ ticket\ benefit”|“taekwondo\ ticket\ benefits”|‘taekwondo\ ticket\ benefit’|‘taekwondo\ ticket\ benefits’|\[taekwondo\ ticket\ benefit\]|\[taekwondo\ ticket\ benefits\]|\{taekwondo\ ticket\ benefit\}|\{taekwondo\ ticket\ benefits\}|«taekwondo\ ticket\ benefit»|«taekwondo\ ticket\ benefits»|\(taekwondo\ ticket\ benefit|\(taekwondo\ ticket\ benefits|\[taekwondo\ ticket\ benefit|\[taekwondo\ ticket\ benefits|taekwondo​\ ticket\ benefit|taekwondo​\ ticket\ benefits|taekwondo\ ticket\ bene​fit|taekwondo\ ticket\ bene​fits|taekwondo‌\ ticket\ benefit|taekwondo‌\ ticket\ benefits|taekwondo\ ticket\ bene‌fit|taekwondo\ ticket\ bene‌fits|taekwondo‍\ ticket\ benefit|taekwondo‍\ ticket\ benefits|taekwondo\ ticket\ bene‍fit|taekwondo\ ticket\ bene‍fits|taekwondo­\ ticket\ benefit|taekwondo­\ ticket\ benefits|taekwondo\ ticket\ bene­fit|taekwondo\ ticket\ bene­fits|taekwondo⁠\ ticket\ benefit|taekwondo⁠\ ticket\ benefits|taekwondo\ ticket\ bene⁠fit|taekwondo\ ticket\ bene⁠fits|taekwondo﻿\ ticket\ benefit|taekwondo﻿\ ticket\ benefits|taekwondo\ ticket\ bene﻿fit|taekwondo\ ticket\ bene﻿fits|taekwondo\ ticket\ benefit\ \&\ perks|taekwondo\ ticket\ benefits\ \&\ perks|taekwondo\ ticket\ benefit\ \+\ perks|taekwondo\ ticket\ benefits\ \+\ perks|taekwondo\ ticket\ benefit\ \&\ benefits|taekwondo\ ticket\ benefits\ \&\ benefits|taekwondo\ ticket\ benefit\ \+\ benefits|taekwondo\ ticket\ benefits\ \+\ benefits|taekwondo\ ticket\ benefit\ \&\ extras|taekwondo\ ticket\ benefits\ \&\ extras|taekwondo\ ticket\ benefit\ \+\ extras|taekwondo\ ticket\ benefits\ \+\ extras|plus\ taekwondo\ ticket\ benefit|plus\ taekwondo\ ticket\ benefits|plus\ taekwondo\ ticket\ benefit\ program|plus\ taekwondo\ ticket\ benefits\ program|also\ taekwondo\ ticket\ benefit|also\ taekwondo\ ticket\ benefits|also\ taekwondo\ ticket\ benefit\ program|also\ taekwondo\ ticket\ benefits\ program|our\ taekwondo\ ticket\ benefit\ scheme|our\ taekwondo\ ticket\ benefits\ scheme|our\ taekwondo\ ticket\ benefit\ perk|our\ taekwondo\ ticket\ benefits\ perk|your\ taekwondo\ ticket\ benefits\ program|your\ taekwondo\ ticket\ benefits\ plan|your\ taekwondo\ ticket\ benefit\ package|your\ taekwondo\ ticket\ benefits\ package|your\ taekwondo\ ticket\ benefit\ scheme|your\ taekwondo\ ticket\ benefits\ scheme|your\ taekwondo\ ticket\ benefit\ perk|your\ taekwondo\ ticket\ benefits\ perk|the\ taekwondo\ ticket\ benefits\ program|the\ taekwondo\ ticket\ benefits\ scheme|the\ taekwondo\ ticket\ benefits\ perk|a\ taekwondo\ ticket\ benefits\ scheme|a\ taekwondo\ ticket\ benefits\ perk|free\ taekwondo\ ticket\ benefit\ package|free\ taekwondo\ ticket\ benefits\ package|free\ taekwondo\ ticket\ benefit\ scheme|free\ taekwondo\ ticket\ benefits\ scheme|free\ taekwondo\ ticket\ benefit\ perk|free\ taekwondo\ ticket\ benefits\ perk|staff\ taekwondo\ ticket\ benefits\ program|staff\ taekwondo\ ticket\ benefit\ plan|staff\ taekwondo\ ticket\ benefits\ plan|staff\ taekwondo\ ticket\ benefit\ package|staff\ taekwondo\ ticket\ benefits\ package|staff\ taekwondo\ ticket\ benefit\ scheme|staff\ taekwondo\ ticket\ benefits\ scheme|staff\ taekwondo\ ticket\ benefit\ perk|staff\ taekwondo\ ticket\ benefits\ perk|employee\ taekwondo\ ticket\ benefits\ plan|employee\ taekwondo\ ticket\ benefit\ package|employee\ taekwondo\ ticket\ benefits\ package|employee\ taekwondo\ ticket\ benefit\ scheme|employee\ taekwondo\ ticket\ benefits\ scheme|employee\ taekwondo\ ticket\ benefit\ perk|employee\ taekwondo\ ticket\ benefits\ perk|monthly\ taekwondo\ ticket\ benefit\ scheme|monthly\ taekwondo\ ticket\ benefits\ scheme|monthly\ taekwondo\ ticket\ benefit\ perk|monthly\ taekwondo\ ticket\ benefits\ perk|annual\ taekwondo\ ticket\ benefits\ program|annual\ taekwondo\ ticket\ benefits\ plan|annual\ taekwondo\ ticket\ benefits\ package|annual\ taekwondo\ ticket\ benefit\ scheme|annual\ taekwondo\ ticket\ benefits\ scheme|annual\ taekwondo\ ticket\ benefit\ perk|annual\ taekwondo\ ticket\ benefits\ perk|generous\ taekwondo\ ticket\ benefits\ plan|generous\ taekwondo\ ticket\ benefits\ package|generous\ taekwondo\ ticket\ benefit\ scheme|generous\ taekwondo\ ticket\ benefits\ scheme|generous\ taekwondo\ ticket\ benefit\ perk|generous\ taekwondo\ ticket\ benefits\ perk|paid\ taekwondo\ ticket\ benefit\ program|paid\ taekwondo\ ticket\ benefits\ program|paid\ taekwondo\ ticket\ benefit\ plan|paid\ taekwondo\ ticket\ benefits\ plan|paid\ taekwondo\ ticket\ benefit\ package|paid\ taekwondo\ ticket\ benefits\ package|paid\ taekwondo\ ticket\ benefit\ scheme|paid\ taekwondo\ ticket\ benefits\ scheme|paid\ taekwondo\ ticket\ benefit\ perk|paid\ taekwondo\ ticket\ benefits\ perk|includes\ taekwondo\ ticket\ benefit\ program|includes\ taekwondo\ ticket\ benefits\ program|includes\ taekwondo\ ticket\ benefit\ plan|includes\ taekwondo\ ticket\ benefits\ plan|includes\ taekwondo\ ticket\ benefit\ package|includes\ taekwondo\ ticket\ benefits\ package|includes\ taekwondo\ ticket\ benefit\ scheme|includes\ taekwondo\ ticket\ benefits\ scheme|includes\ taekwondo\ ticket\ benefit\ perk|includes\ taekwondo\ ticket\ benefits\ perk|with\ taekwondo\ ticket\ benefit\ program|with\ taekwondo\ ticket\ benefits\ program|with\ taekwondo\ ticket\ benefit\ plan|with\ taekwondo\ ticket\ benefits\ plan|with\ taekwondo\ ticket\ benefit\ package|with\ taekwondo\ ticket\ benefits\ package|with\ taekwondo\ ticket\ benefit\ scheme|with\ taekwondo\ ticket\ benefits\ scheme|with\ taekwondo\ ticket\ benefit\ perk|with\ taekwondo\ ticket\ benefits\ perk|taekwondo\ ticket\ benefit\ for\ fiances|taekwondo\ ticket\ benefits\ for\ fiances|taekwondo\ ticket\ benefit\ for\ fiancees|taekwondo\ ticket\ benefits\ for\ fiancees|taekwondo\ ticket\ benefit\ for\ roommates|taekwondo\ ticket\ benefits\ for\ roommates|taekwondo\ ticket\ benefit\ for\ housemates|taekwondo\ ticket\ benefits\ for\ housemates|taekwondo\ ticket\ benefit\ for\ neighbors|taekwondo\ ticket\ benefits\ for\ neighbors|taekwondo\ ticket\ benefit\ for\ neighbours|taekwondo\ ticket\ benefits\ for\ neighbours|taekwondo\ ticket\ benefit\ for\ guests|taekwondo\ ticket\ benefits\ for\ guests|taekwondo\ ticket\ benefit\ for\ visitors|taekwondo\ ticket\ benefits\ for\ visitors|taekwondo\ ticket\ benefit\ lounge|taekwondo\ ticket\ benefits\ lounge|taekwondo\ ticket\ benefit\ room|taekwondo\ ticket\ benefits\ room|taekwondo\ ticket\ benefit\ space|taekwondo\ ticket\ benefits\ space|taekwondo\ ticket\ benefit\ area|taekwondo\ ticket\ benefits\ area|taekwondo\ ticket\ benefit\ zone|taekwondo\ ticket\ benefits\ zone|taekwondo\ ticket\ benefit\ corner|taekwondo\ ticket\ benefits\ corner|taekwondo\ ticket\ benefit\ hub|taekwondo\ ticket\ benefits\ hub|taekwondo\ ticket\ benefit\ club|taekwondo\ ticket\ benefits\ club|taekwondo\ ticket\ benefit\ \$4000|taekwondo\ ticket\ benefits\ \$4000|taekwondo\ ticket\ benefit\ worth\ \$4000|taekwondo\ ticket\ benefits\ worth\ \$4000|taekwondo\ ticket\ benefit\ up\ to\ \$4000|taekwondo\ ticket\ benefits\ up\ to\ \$4000|taekwondo\ ticket\ benefit\ \$725|taekwondo\ ticket\ benefits\ \$725|taekwondo\ ticket\ benefit\ \$775|taekwondo\ ticket\ benefits\ \$775|taekwondo\ ticket\ benefit\ every\ fortnight|taekwondo\ ticket\ benefits\ every\ fortnight|taekwondo\ ticket\ benefit\ fortnightly|taekwondo\ ticket\ benefits\ fortnightly|taekwondo\ ticket\ benefit\ biweekly|taekwondo\ ticket\ benefits\ biweekly|taekwondo\ ticket\ benefit\ every\ two\ weeks|taekwondo\ ticket\ benefits\ every\ two\ weeks|taekwondo\ ticket\ benefit\ every\ two\ months|taekwondo\ ticket\ benefits\ every\ two\ months|taekwondo\ ticket\ benefit\~|taekwondo\ ticket\ benefits\~|taekwondo\ ticket\ benefit\*|taekwondo\ ticket\ benefits\*|taekwondo\ ticket\ benefit\ for\ landlords|taekwondo\ ticket\ benefits\ for\ landlords|taekwondo\ ticket\ benefit\ for\ landladies|taekwondo\ ticket\ benefits\ for\ landladies|taekwondo\ ticket\ benefit\ for\ tenants|taekwondo\ ticket\ benefits\ for\ tenants|taekwondo\ ticket\ benefit\ for\ renters|taekwondo\ ticket\ benefits\ for\ renters|taekwondo\ ticket\ benefit\ for\ homeowners|taekwondo\ ticket\ benefits\ for\ homeowners|taekwondo\ ticket\ benefit\ for\ residents|taekwondo\ ticket\ benefits\ for\ residents|taekwondo\ ticket\ benefit\ for\ occupants|taekwondo\ ticket\ benefits\ for\ occupants|taekwondo\ ticket\ benefit\ for\ dwellers|taekwondo\ ticket\ benefits\ for\ dwellers|taekwondo\ ticket\ benefit\ for\ lodgers|taekwondo\ ticket\ benefits\ for\ lodgers|taekwondo\ ticket\ benefit\ for\ boarders|taekwondo\ ticket\ benefits\ for\ boarders|taekwondo\ ticket\ benefit\ arena|taekwondo\ ticket\ benefits\ arena|taekwondo\ ticket\ benefit\ stadium|taekwondo\ ticket\ benefits\ stadium|taekwondo\ ticket\ benefit\ venue|taekwondo\ ticket\ benefits\ venue|taekwondo\ ticket\ benefit\ campus|taekwondo\ ticket\ benefits\ campus|taekwondo\ ticket\ benefit\ facility|taekwondo\ ticket\ benefits\ facility|taekwondo\ ticket\ benefit\ complex|taekwondo\ ticket\ benefits\ complex|taekwondo\ ticket\ benefit\ pavilion|taekwondo\ ticket\ benefits\ pavilion|taekwondo\ ticket\ benefit\ terrace|taekwondo\ ticket\ benefits\ terrace|taekwondo\ ticket\ benefit\ balcony|taekwondo\ ticket\ benefits\ balcony|taekwondo\ ticket\ benefit\ deck|taekwondo\ ticket\ benefits\ deck|taekwondo\ ticket\ benefit\ patio|taekwondo\ ticket\ benefits\ patio|taekwondo\ ticket\ benefit\ \$4500|taekwondo\ ticket\ benefits\ \$4500|taekwondo\ ticket\ benefit\ worth\ \$4500|taekwondo\ ticket\ benefits\ worth\ \$4500|taekwondo\ ticket\ benefit\ up\ to\ \$4500|taekwondo\ ticket\ benefits\ up\ to\ \$4500|taekwondo\ ticket\ benefit\ \$825|taekwondo\ ticket\ benefits\ \$825|taekwondo\ ticket\ benefit\ \$875|taekwondo\ ticket\ benefits\ \$875|taekwondo\ ticket\ benefit\ each\ quarter|taekwondo\ ticket\ benefits\ each\ quarter|taekwondo\ ticket\ benefit\ per\ quarter|taekwondo\ ticket\ benefits\ per\ quarter|taekwondo\ ticket\ benefit\ every\ semester|taekwondo\ ticket\ benefits\ every\ semester|taekwondo\ ticket\ benefit\ each\ semester|taekwondo\ ticket\ benefits\ each\ semester|taekwondo\ ticket\ benefit\ per\ semester|taekwondo\ ticket\ benefits\ per\ semester|taekwondo\ ticket\ benefit\ every\ trimester|taekwondo\ ticket\ benefits\ every\ trimester|taekwondo\ ticket\ benefit\^|taekwondo\ ticket\ benefits\^|taekwondo\ ticket\ benefit\#|taekwondo\ ticket\ benefits\#|taekwondo\ ticket\ benefit@|taekwondo\ ticket\ benefits@|•taekwondo\ ticket\ benefit|•taekwondo\ ticket\ benefits|\*\ taekwondo\ ticket\ benefit|\*\ taekwondo\ ticket\ benefits|>\ taekwondo\ ticket\ benefit|>\ taekwondo\ ticket\ benefits|—\ taekwondo\ ticket\ benefit|—\ taekwondo\ ticket\ benefits|–\ taekwondo\ ticket\ benefit|–\ taekwondo\ ticket\ benefits|enjoy\ taekwondo\ ticket\ benefit|enjoy\ taekwondo\ ticket\ benefits|enjoy\ taekwondo\ ticket\ benefit\ program|enjoy\ taekwondo\ ticket\ benefits\ program|get\ taekwondo\ ticket\ benefit|get\ taekwondo\ ticket\ benefits|get\ taekwondo\ ticket\ benefit\ program|get\ taekwondo\ ticket\ benefits\ program|receive\ taekwondo\ ticket\ benefit|receive\ taekwondo\ ticket\ benefits|receive\ taekwondo\ ticket\ benefit\ program|receive\ taekwondo\ ticket\ benefits\ program|offering\ taekwondo\ ticket\ benefit|offering\ taekwondo\ ticket\ benefits|offering\ taekwondo\ ticket\ benefit\ program|offering\ taekwondo\ ticket\ benefits\ program|providing\ taekwondo\ ticket\ benefit|providing\ taekwondo\ ticket\ benefits|providing\ taekwondo\ ticket\ benefit\ program|providing\ taekwondo\ ticket\ benefits\ program|featuring\ taekwondo\ ticket\ benefit|featuring\ taekwondo\ ticket\ benefits|featuring\ taekwondo\ ticket\ benefit\ program|featuring\ taekwondo\ ticket\ benefits\ program|taekwondo\ ticket\ benefit\ \&\ rewards|taekwondo\ ticket\ benefits\ \&\ rewards|taekwondo\ ticket\ benefit\ \+\ rewards|taekwondo\ ticket\ benefits\ \+\ rewards|taekwondo\ ticket\ benefit\ \&\ savings|taekwondo\ ticket\ benefits\ \&\ savings|taekwondo\ ticket\ benefit\ \+\ savings|taekwondo\ ticket\ benefits\ \+\ savings|taekwondo\ ticket\ benefit\ \&\ discounts|taekwondo\ ticket\ benefits\ \&\ discounts|taekwondo\ ticket\ benefit\ \+\ discounts|taekwondo\ ticket\ benefits\ \+\ discounts|‹taekwondo\ ticket\ benefit›|‹taekwondo\ ticket\ benefits›|„taekwondo\ ticket\ benefit“|„taekwondo\ ticket\ benefits“|〈taekwondo\ ticket\ benefit〉|〈taekwondo\ ticket\ benefits〉|​taekwondo\ ticket\ benefit|​taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit​|taekwondo\ ticket\ benefits​|⁠taekwondo\ ticket\ benefit|⁠taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit⁠|taekwondo\ ticket\ benefits⁠|﻿taekwondo\ ticket\ benefit|﻿taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit﻿|taekwondo\ ticket\ benefits﻿|great\ taekwondo\ ticket\ benefit|great\ taekwondo\ ticket\ benefits|great\ taekwondo\ ticket\ benefit\ program|discounted\ taekwondo\ ticket\ benefit|discounted\ taekwondo\ ticket\ benefits|discounted\ taekwondo\ ticket\ benefit\ program|employer\-paid\ taekwondo\ ticket\ benefit|employer\-paid\ taekwondo\ ticket\ benefits|employer\-paid\ taekwondo\ ticket\ benefit\ program|company\-paid\ taekwondo\ ticket\ benefit|company\-paid\ taekwondo\ ticket\ benefits|company\-paid\ taekwondo\ ticket\ benefit\ program|exclusive\ taekwondo\ ticket\ benefit|exclusive\ taekwondo\ ticket\ benefits|exclusive\ taekwondo\ ticket\ benefit\ program|premium\ taekwondo\ ticket\ benefit|premium\ taekwondo\ ticket\ benefits|premium\ taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ benefit\ after\ probation|taekwondo\ ticket\ benefits\ after\ probation|taekwondo\ ticket\ benefit\ for\ part\-time\ employees|taekwondo\ ticket\ benefits\ for\ part\-time\ employees|taekwondo\ ticket\ benefit\ for\ full\-time\ employees|taekwondo\ ticket\ benefits\ for\ full\-time\ employees|taekwondo\ ticket\ benefit\?\?|taekwondo\ ticket\ benefits\?\?|taekwondo\ ticket\ benefits!\?|taekwondo\ ticket\ benefit\ for\ customers|taekwondo\ ticket\ benefits\ for\ customers|taekwondo\ ticket\ benefit\ for\ clients|taekwondo\ ticket\ benefits\ for\ clients|taekwondo\ ticket\ benefits\ for\ members|taekwondo\ ticket\ benefit\ for\ subscribers|taekwondo\ ticket\ benefits\ for\ subscribers|taekwondo\ ticket\ benefit\ for\ patrons|taekwondo\ ticket\ benefits\ for\ patrons|taekwondo\ ticket\ benefit\ for\ shoppers|taekwondo\ ticket\ benefits\ for\ shoppers|taekwondo\ ticket\ benefit\ for\ buyers|taekwondo\ ticket\ benefits\ for\ buyers|taekwondo\ ticket\ benefit\ for\ users|taekwondo\ ticket\ benefits\ for\ users|taekwondo\ ticket\ benefit\ studio|taekwondo\ ticket\ benefits\ studio|taekwondo\ ticket\ benefit\ gymnasium|taekwondo\ ticket\ benefits\ gymnasium|taekwondo\ ticket\ benefit\ courtyard|taekwondo\ ticket\ benefits\ courtyard|taekwondo\ ticket\ benefit\ garden|taekwondo\ ticket\ benefits\ garden|taekwondo\ ticket\ benefit\ rooftop|taekwondo\ ticket\ benefits\ rooftop|taekwondo\ ticket\ benefit\ clubhouse|taekwondo\ ticket\ benefits\ clubhouse|taekwondo\ ticket\ benefit\ lodge|taekwondo\ ticket\ benefits\ lodge|taekwondo\ ticket\ benefit\ resort|taekwondo\ ticket\ benefits\ resort|taekwondo\ ticket\ benefit\ \$5000|taekwondo\ ticket\ benefits\ \$5000|taekwondo\ ticket\ benefit\ worth\ \$5000|taekwondo\ ticket\ benefits\ worth\ \$5000|taekwondo\ ticket\ benefit\ up\ to\ \$5000|taekwondo\ ticket\ benefits\ up\ to\ \$5000|taekwondo\ ticket\ benefit\ \$925|taekwondo\ ticket\ benefits\ \$925|taekwondo\ ticket\ benefit\ \$975|taekwondo\ ticket\ benefits\ \$975|taekwondo\ ticket\ benefit\ per\ annum|taekwondo\ ticket\ benefits\ per\ annum|taekwondo\ ticket\ benefit\ each\ trimester|taekwondo\ ticket\ benefits\ each\ trimester|taekwondo\ ticket\ benefit\ per\ trimester|taekwondo\ ticket\ benefits\ per\ trimester|taekwondo\ ticket\ benefit\ every\ academic\ year|taekwondo\ ticket\ benefits\ every\ academic\ year|taekwondo\ ticket\ benefit\ each\ academic\ year|taekwondo\ ticket\ benefits\ each\ academic\ year|claim\ taekwondo\ ticket\ benefit|claim\ taekwondo\ ticket\ benefits|redeem\ taekwondo\ ticket\ benefit|redeem\ taekwondo\ ticket\ benefits|unlock\ taekwondo\ ticket\ benefit|unlock\ taekwondo\ ticket\ benefits|access\ taekwondo\ ticket\ benefit|access\ taekwondo\ ticket\ benefits|explore\ taekwondo\ ticket\ benefit|explore\ taekwondo\ ticket\ benefits|discover\ taekwondo\ ticket\ benefit|discover\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ \&\ bonuses|taekwondo\ ticket\ benefits\ \&\ bonuses|taekwondo\ ticket\ benefit\ \+\ bonuses|taekwondo\ ticket\ benefits\ \+\ bonuses|taekwondo\ ticket\ benefit\ \&\ offers|taekwondo\ ticket\ benefits\ \&\ offers|taekwondo\ ticket\ benefit\ \+\ offers|taekwondo\ ticket\ benefits\ \+\ offers|taekwondo\ ticket\ benefit\ \&\ deals|taekwondo\ ticket\ benefits\ \&\ deals|taekwondo\ ticket\ benefit\ \+\ deals|taekwondo\ ticket\ benefits\ \+\ deals|《taekwondo\ ticket\ benefit》|《taekwondo\ ticket\ benefits》|「taekwondo\ ticket\ benefit」|「taekwondo\ ticket\ benefits」|【taekwondo\ ticket\ benefit】|【taekwondo\ ticket\ benefits】|taekwondo\ ticket\ benefit%|taekwondo\ ticket\ benefits%|amazing\ taekwondo\ ticket\ benefit|amazing\ taekwondo\ ticket\ benefits|amazing\ taekwondo\ ticket\ benefit\ program|wonderful\ taekwondo\ ticket\ benefit|wonderful\ taekwondo\ ticket\ benefits|wonderful\ taekwondo\ ticket\ benefit\ program|outstanding\ taekwondo\ ticket\ benefit|outstanding\ taekwondo\ ticket\ benefits|outstanding\ taekwondo\ ticket\ benefit\ program|exceptional\ taekwondo\ ticket\ benefit|exceptional\ taekwondo\ ticket\ benefits|exceptional\ taekwondo\ ticket\ benefit\ program|special\ taekwondo\ ticket\ benefit|special\ taekwondo\ ticket\ benefits|special\ taekwondo\ ticket\ benefit\ program|unique\ taekwondo\ ticket\ benefit|unique\ taekwondo\ ticket\ benefits|unique\ taekwondo\ ticket\ benefit\ program|\$200\ taekwondo\ ticket\ benefit|\$200\ taekwondo\ ticket\ benefits|\$500\ taekwondo\ ticket\ benefit|\$500\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ up\ to\ \$500|taekwondo\ ticket\ benefits\ up\ to\ \$500|taekwondo\ ticket\ benefit\ on\ fridays|taekwondo\ ticket\ benefits\ on\ fridays|taekwondo\ ticket\ benefit\ on\ weekends|taekwondo\ ticket\ benefits\ on\ weekends|taekwondo\ ticket\ benefit\ every\ friday|taekwondo\ ticket\ benefit\ each\ friday|taekwondo\ ticket\ benefit\ for\ athletes|taekwondo\ ticket\ benefits\ for\ athletes|taekwondo\ ticket\ benefit\ for\ players|taekwondo\ ticket\ benefits\ for\ players|taekwondo\ ticket\ benefit\ for\ coaches|taekwondo\ ticket\ benefits\ for\ coaches|taekwondo\ ticket\ benefit\ for\ referees|taekwondo\ ticket\ benefits\ for\ referees|taekwondo\ ticket\ benefit\ for\ spectators|taekwondo\ ticket\ benefits\ for\ spectators|taekwondo\ ticket\ benefit\ for\ fans|taekwondo\ ticket\ benefits\ for\ fans|taekwondo\ ticket\ benefit\ for\ supporters|taekwondo\ ticket\ benefits\ for\ supporters|taekwondo\ ticket\ benefit\ field|taekwondo\ ticket\ benefits\ field|taekwondo\ ticket\ benefit\ court|taekwondo\ ticket\ benefits\ court|taekwondo\ ticket\ benefit\ pitch|taekwondo\ ticket\ benefits\ pitch|taekwondo\ ticket\ benefit\ rink|taekwondo\ ticket\ benefits\ rink|taekwondo\ ticket\ benefit\ pool|taekwondo\ ticket\ benefits\ pool|taekwondo\ ticket\ benefit\ track|taekwondo\ ticket\ benefits\ track|taekwondo\ ticket\ benefit\ trail|taekwondo\ ticket\ benefits\ trail|taekwondo\ ticket\ benefit\ beach|taekwondo\ ticket\ benefits\ beach|taekwondo\ ticket\ benefit\ \$5500|taekwondo\ ticket\ benefits\ \$5500|taekwondo\ ticket\ benefit\ worth\ \$5500|taekwondo\ ticket\ benefits\ worth\ \$5500|taekwondo\ ticket\ benefit\ up\ to\ \$5500|taekwondo\ ticket\ benefits\ up\ to\ \$5500|taekwondo\ ticket\ benefit\ \$1025|taekwondo\ ticket\ benefits\ \$1025|taekwondo\ ticket\ benefit\ \$1075|taekwondo\ ticket\ benefits\ \$1075|taekwondo\ ticket\ benefit\ each\ season|taekwondo\ ticket\ benefits\ each\ season|taekwondo\ ticket\ benefit\ per\ season|taekwondo\ ticket\ benefits\ per\ season|taekwondo\ ticket\ benefit\ every\ term|taekwondo\ ticket\ benefits\ every\ term|taekwondo\ ticket\ benefit\ each\ term|taekwondo\ ticket\ benefits\ each\ term|taekwondo\ ticket\ benefit\ per\ term|taekwondo\ ticket\ benefits\ per\ term|join\ taekwondo\ ticket\ benefit|join\ taekwondo\ ticket\ benefits|try\ taekwondo\ ticket\ benefit|try\ taekwondo\ ticket\ benefits|book\ taekwondo\ ticket\ benefit|book\ taekwondo\ ticket\ benefits|reserve\ taekwondo\ ticket\ benefit|reserve\ taekwondo\ ticket\ benefits|schedule\ taekwondo\ ticket\ benefit|schedule\ taekwondo\ ticket\ benefits|attend\ taekwondo\ ticket\ benefit|attend\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ \&\ prizes|taekwondo\ ticket\ benefits\ \&\ prizes|taekwondo\ ticket\ benefit\ \+\ prizes|taekwondo\ ticket\ benefits\ \+\ prizes|taekwondo\ ticket\ benefit\ \&\ gifts|taekwondo\ ticket\ benefits\ \&\ gifts|taekwondo\ ticket\ benefit\ \+\ gifts|taekwondo\ ticket\ benefits\ \+\ gifts|taekwondo\ ticket\ benefit\ \&\ treats|taekwondo\ ticket\ benefits\ \&\ treats|taekwondo\ ticket\ benefit\ \+\ treats|taekwondo\ ticket\ benefits\ \+\ treats|〔taekwondo\ ticket\ benefit〕|〔taekwondo\ ticket\ benefits〕|『taekwondo\ ticket\ benefit』|『taekwondo\ ticket\ benefits』|taekwondo\ ticket\ benefit_|taekwondo\ ticket\ benefits_|taekwondo\ ticket\ benefit>|taekwondo\ ticket\ benefits>|our\ weekly\ taekwondo\ ticket\ benefit|our\ weekly\ taekwondo\ ticket\ benefits|our\ monthly\ taekwondo\ ticket\ benefit|our\ monthly\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefits\ of\ \$75|weekly\ taekwondo\ ticket\ benefits\ package|taekwondo\ ticket\ benefit\ for\ casual\ staff|taekwondo\ ticket\ benefits\ for\ casual\ staff|taekwondo\ ticket\ benefit\ for\ agency\ staff|taekwondo\ ticket\ benefits\ for\ agency\ staff|taekwondo\ ticket\ benefit\ for\ associates|taekwondo\ ticket\ benefits\ for\ associates|taekwondo\ ticket\ benefit\ for\ consultants|taekwondo\ ticket\ benefits\ for\ consultants|taekwondo\ ticket\ benefit\ for\ bar\ staff|taekwondo\ ticket\ benefits\ for\ bar\ staff|taekwondo\ ticket\ benefit\ for\ leadership|taekwondo\ ticket\ benefits\ for\ leadership|taekwondo\ ticket\ benefit\ for\ supervisors|taekwondo\ ticket\ benefits\ for\ supervisors|taekwondo\ ticket\ benefit\ of\ 200\ dollars|taekwondo\ ticket\ benefits\ of\ 200\ dollars|taekwondo\ ticket\ benefit\ for\ employees\ only|taekwondo\ ticket\ benefits\ for\ employees\ only|taekwondo\ ticket\ benefit\ up\ to\ \$50|taekwondo\ ticket\ benefits\ up\ to\ \$50|taekwondo\ ticket\ benefit\ \$50|taekwondo\ ticket\ benefits\ \$50|taekwondo\ ticket\ benefit\ \-\ free|taekwondo\ ticket\ benefits\ \-\ free|taekwondo\ ticket\ benefit\ starting\ now|taekwondo\ ticket\ benefits\ starting\ now|unlimited\ taekwondo\ ticket\ benefit|unlimited\ taekwondo\ ticket\ benefits|unlimited\ taekwondo\ ticket\ benefit\ program|full\ taekwondo\ ticket\ benefit|full\ taekwondo\ ticket\ benefits|full\ taekwondo\ ticket\ benefit\ program|comprehensive\ taekwondo\ ticket\ benefit|comprehensive\ taekwondo\ ticket\ benefits|comprehensive\ taekwondo\ ticket\ benefit\ program|onsite\ taekwondo\ ticket\ benefit|onsite\ taekwondo\ ticket\ benefits|onsite\ taekwondo\ ticket\ benefit\ program|on\-site\ taekwondo\ ticket\ benefit|on\-site\ taekwondo\ ticket\ benefits|on\-site\ taekwondo\ ticket\ benefit\ program|taekwondo\ ticket\ benefit\ programme|taekwondo\ ticket\ benefits\ programme|taekwondo\ ticket\ benefit\ programmes|taekwondo\ ticket\ benefit\ \(annual\)|taekwondo\ ticket\ benefits\ \(annual\)|taekwondo\ ticket\ benefit\ covered|taekwondo\ ticket\ benefits\ covered|taekwondo\ ticket\ benefit\ upon\ joining|taekwondo\ ticket\ benefits\ upon\ joining|taekwondo\ ticket\ benefit\ on\ joining|taekwondo\ ticket\ benefit\ when\ you\ join|taekwondo\ ticket\ benefit\ program:|taekwondo\ ticket\ benefit\ program\?|taekwondo\ ticket\ benefits\ program:|\*\*taekwondo\ ticket\ benefit\ program\*\*|\*taekwondo\ ticket\ benefit\ program\*|taekwondo\ ticket\ benefit\ deals|taekwondo\ ticket\ benefit\ offers|taekwondo\ ticket\ benefits\ deals|taekwondo\ ticket\ benefits\ offers|taekwondo\ ticket\ benefit\ included\?|taekwondo\ ticket\ benefits\ included\?|taekwondo\ ticket\ benefit\ guaranteed|taekwondo\ ticket\ benefits\ guaranteed|taekwondo\ ticket\ benefit\ on\ us|taekwondo\ ticket\ benefits\ on\ us|taekwondo\ ticket\ benefit\ too|taekwondo\ ticket\ benefits\ too|taekwondo\ ticket\ benefit\ in\ pay|taekwondo\ ticket\ benefits\ in\ pay|taekwondo\ ticket\ benefit\ \(level\ 2\)|taekwondo\ ticket\ benefits\ \(level\ 2\)|taekwondo\ ticket\ benefit\ level\ 2|taekwondo\ ticket\ benefits\ level\ 2|taekwondo\ ticket\ benefit\ \(level\ 3\)|taekwondo\ ticket\ benefit\ level\ 3|taekwondo\ ticket\ benefit\ \(optional\)|taekwondo\ ticket\ benefits\ \(optional\)|taekwondo\ ticket\ benefit\ \(voluntary\)|taekwondo\ ticket\ benefits\ \(voluntary\)|taekwondo\ ticket\ benefit\ \(elective\)|taekwondo\ ticket\ benefits\ \(elective\)|taekwondo\ ticket\ benefit\ \(extra\)|taekwondo\ ticket\ benefits\ \(extra\)|taekwondo\ ticket\ benefit\ \(bonus\)|taekwondo\ ticket\ benefits\ \(bonus\)|taekwondo\ ticket\ benefit\ \(additional\)|taekwondo\ ticket\ benefits\ \(additional\)|taekwondo\ ticket\ benefit\ \(available\)|taekwondo\ ticket\ benefits\ \(available\)|taekwondo\ ticket\ benefit\ \(offered\)|taekwondo\ ticket\ benefits\ \(offered\)|taekwondo\ ticket\ benefit\ \(provided\)|taekwondo\ ticket\ benefits\ \(provided\)|taekwondo\ ticket\ benefit\ \(complimentary\)|taekwondo\ ticket\ benefits\ \(complimentary\)|taekwondo\ ticket\ benefit\ \(free\ of\ charge\)|taekwondo\ ticket\ benefits\ \(free\ of\ charge\)|taekwondo\ ticket\ benefit\ \(at\ no\ cost\)|taekwondo\ ticket\ benefits\ \(at\ no\ cost\)|taekwondo\ ticket\ benefit\ \(where\ applicable\)|taekwondo\ ticket\ benefits\ \(where\ applicable\)|taekwondo\ ticket\ benefit\ \(subject\ to\ availability\)|taekwondo\ ticket\ benefits\ \(subject\ to\ availability\)|taekwondo\ ticket\ benefit\ \(terms\ apply\)|taekwondo\ ticket\ benefits\ \(terms\ apply\)|taekwondo\ ticket\ benefit\ optional|taekwondo\ ticket\ benefits\ optional|optional\ taekwondo\ ticket\ benefit|optional\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ optional\ benefit|taekwondo\ ticket\ optional\ benefits|taekwondo\ ticket\ benefit\ as\ an\ extra|taekwondo\ ticket\ benefits\ as\ an\ extra|taekwondo\ ticket\ benefit\ as\ a\ bonus|taekwondo\ ticket\ benefits\ as\ a\ bonus|taekwondo\ ticket\ benefit\ where\ applicable|taekwondo\ ticket\ benefits\ where\ applicable|taekwondo\ ticket\ benefit\ subject\ to\ availability|taekwondo\ ticket\ benefits\ subject\ to\ availability|taekwondo\ ticket\ benefit\ terms\ apply|taekwondo\ ticket\ benefits\ terms\ apply|taekwondo\ ticket\ benefit\ at\ no\ extra\ cost|taekwondo\ ticket\ benefits\ at\ no\ extra\ cost|taekwondo\ ticket\ benefit\ free\ of\ charge|taekwondo\ ticket\ benefits\ free\ of\ charge|taekwondo\ ticket\ benefit\ at\ no\ charge|taekwondo\ ticket\ benefits\ at\ no\ charge|taekwondo\ ticket\ benefit\ as\ part\ of\ compensation|taekwondo\ ticket\ benefits\ as\ part\ of\ compensation|taekwondo\ ticket\ benefit\ available\ now|taekwondo\ ticket\ benefits\ available\ now|taekwondo\ ticket\ benefit\ to\ employees|taekwondo\ ticket\ benefits\ to\ employees|taekwondo\ ticket\ benefit\ offering|taekwondo\ ticket\ benefits\ offering|taekwondo\ ticket\ benefit\ as\ well|taekwondo\ ticket\ benefits\ as\ well|taekwondo\ ticket\ benefit\ daily|taekwondo\ ticket\ benefits\ daily|taekwondo\ ticket\ benefit\ at\ work|taekwondo\ ticket\ benefits\ at\ work|taekwondo\ ticket\ benefit\ on\ site|taekwondo\ ticket\ benefits\ on\ site|taekwondo\ ticket\ benefit\ program\ at\ work|taekwondo\ ticket\ benefit\ program\ on\ site|taekwondo\ ticket\ benefit—included|taekwondo\ ticket\ benefits—included|taekwondo\ ticket\ benefit\ \&\ program|taekwondo\ ticket\ benefits\ \&\ program|taekwondo\ ticket\ benefit\ \(no\ cost\)|taekwondo\ ticket\ benefits\ \(no\ cost\)|taekwondo\ ticket\ benefit\ for\ the\ season|taekwondo\ ticket\ benefits\ for\ the\ season|taekwondo\ ticket\ benefit\ annual|taekwondo\ ticket\ benefits\ annual|eligible\ for\ taekwondo\ ticket\ benefit|eligible\ for\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ eligible|taekwondo\ ticket\ benefits\ eligible|free\ taekwondo\ ticket\ benefit\ \(optional\)|free\ taekwondo\ ticket\ benefits\ \(optional\)|taekwondo\ ticket\ benefit\ \(perk\)|taekwondo\ ticket\ benefits\ \(perk\)|taekwondo\ ticket\ benefit\ \(yearly\)|taekwondo\ ticket\ benefits\ \(yearly\)|taekwondo\ ticket\ benefit\ \(seasonal\)|taekwondo\ ticket\ benefits\ \(seasonal\)|taekwondo\ ticket\ benefit\ \(unlimited\)|taekwondo\ ticket\ benefits\ \(unlimited\)|taekwondo\ ticket\ benefit\ \(for\ all\)|taekwondo\ ticket\ benefits\ \(for\ all\)|taekwondo\ ticket\ benefit\ \(season\)|taekwondo\ ticket\ benefits\ \(season\)|taekwondo\ ticket\ benefit\ for\ cousin|taekwondo\ ticket\ benefits\ for\ cousin|taekwondo\ ticket\ benefit\ for\ son|taekwondo\ ticket\ benefits\ for\ son|taekwondo\ ticket\ benefit\ for\ daughter|taekwondo\ ticket\ benefits\ for\ daughter|taekwondo\ ticket\ benefit\ for\ brother|taekwondo\ ticket\ benefits\ for\ brother|taekwondo\ ticket\ benefit\ for\ sister|taekwondo\ ticket\ benefits\ for\ sister|taekwondo\ ticket\ benefit\ for\ husband|taekwondo\ ticket\ benefits\ for\ husband|taekwondo\ ticket\ benefit\ for\ wife|taekwondo\ ticket\ benefits\ for\ wife|taekwondo\ ticket\ benefit\ for\ niece|taekwondo\ ticket\ benefits\ for\ niece|taekwondo\ ticket\ benefit\ for\ nephew|taekwondo\ ticket\ benefits\ for\ nephew|taekwondo\ ticket\ benefit\ for\ uncle|taekwondo\ ticket\ benefits\ for\ uncle|taekwondo\ ticket\ benefit\ for\ aunt|taekwondo\ ticket\ benefits\ for\ aunt|taekwondo\ ticket\ benefit\ for\ grandchild|taekwondo\ ticket\ benefits\ for\ grandchild|taekwondo\ ticket\ benefit\ for\ sibling|taekwondo\ ticket\ benefits\ for\ sibling|taekwondo\ ticket\ benefit\ for\ parent|taekwondo\ ticket\ benefits\ for\ parent|taekwondo\ ticket\ benefit\ for\ mother|taekwondo\ ticket\ benefits\ for\ mother|taekwondo\ ticket\ benefit\ for\ father|taekwondo\ ticket\ benefits\ for\ father|taekwondo\ ticket\ benefit\ for\ child|taekwondo\ ticket\ benefits\ for\ child|taekwondo\ ticket\ benefit\ for\ spouse|taekwondo\ ticket\ benefits\ for\ spouse|taekwondo\ ticket\ benefit\ for\ partner|taekwondo\ ticket\ benefits\ for\ partner|taekwondo\ ticket\ benefit\ for\ dependent|taekwondo\ ticket\ benefits\ for\ dependent|taekwondo\ ticket\ benefit\ for\ retiree|taekwondo\ ticket\ benefits\ for\ retiree|taekwondo\ ticket\ benefit\ for\ veteran|taekwondo\ ticket\ benefits\ for\ veteran|taekwondo\ ticket\ benefit\ for\ senior|taekwondo\ ticket\ benefits\ for\ senior|taekwondo\ ticket\ benefit\ for\ grandparent|taekwondo\ ticket\ benefits\ for\ grandparent|taekwondo\ ticket\ benefit\ for\ toddler|taekwondo\ ticket\ benefits\ for\ toddler|taekwondo\ ticket\ benefit\ for\ infant|taekwondo\ ticket\ benefits\ for\ infant|taekwondo\ ticket\ benefit\ for\ baby|taekwondo\ ticket\ benefits\ for\ baby|taekwondo\ ticket\ benefit\ for\ teen|taekwondo\ ticket\ benefits\ for\ teen|taekwondo\ ticket\ benefit\ for\ teenager|taekwondo\ ticket\ benefits\ for\ teenager|taekwondo\ ticket\ benefit\ for\ adult|taekwondo\ ticket\ benefits\ for\ adult|taekwondo\ ticket\ benefit\ for\ woman|taekwondo\ ticket\ benefits\ for\ woman|taekwondo\ ticket\ benefit\ for\ man|taekwondo\ ticket\ benefits\ for\ man|taekwondo\ ticket\ benefit\ for\ girl|taekwondo\ ticket\ benefits\ for\ girl|taekwondo\ ticket\ benefit\ for\ boy|taekwondo\ ticket\ benefits\ for\ boy|taekwondo\ ticket\ benefit\ for\ your\ family|taekwondo\ ticket\ benefits\ for\ your\ family|taekwondo\ ticket\ benefit\ for\ family|taekwondo\ ticket\ benefits\ for\ family|taekwondo\ ticket\ benefit\ for\ your\ friends|taekwondo\ ticket\ benefits\ for\ your\ friends|taekwondo\ ticket\ benefit\ program\ included|taekwondo\ ticket\ benefits\ program\ included|taekwondo\ ticket\ benefit\ package\ included|taekwondo\ ticket\ benefits\ package\ included|taekwondo\ ticket\ benefit\ plan\ included|taekwondo\ ticket\ benefits\ plan\ included|taekwondo\ ticket\ benefit\ for\ coworkers|taekwondo\ ticket\ benefits\ for\ coworkers|taekwondo\ ticket\ benefit\ for\ co\-workers|taekwondo\ ticket\ benefits\ for\ co\-workers|taekwondo\ ticket\ benefit\ for\ coworker|taekwondo\ ticket\ benefits\ for\ coworker|taekwondo\ ticket\ benefit\ tomorrow|taekwondo\ ticket\ benefits\ tomorrow|taekwondo\ ticket\ benefit\ forever|taekwondo\ ticket\ benefits\ forever|taekwondo\ ticket\ benefit\ plus|taekwondo\ ticket\ benefits\ plus|taekwondo\ ticket\ benefit\ tonight|taekwondo\ ticket\ benefits\ tonight|taekwondo\ ticket\ benefit\ always|taekwondo\ ticket\ benefits\ always|taekwondo\ ticket\ benefit\ gym|taekwondo\ ticket\ benefits\ gym|taekwondo\ ticket\ benefit\ \(gym\)|taekwondo\ ticket\ benefits\ \(gym\)|taekwondo\ ticket\ benefit\ for\ friend|taekwondo\ ticket\ benefits\ for\ friend|taekwondo\ ticket\ benefit\ for\ friends|taekwondo\ ticket\ benefits\ for\ friends|taekwondo\ ticket\ benefit\ for\ grandma|taekwondo\ ticket\ benefits\ for\ grandma|taekwondo\ ticket\ benefit\ for\ grandpa|taekwondo\ ticket\ benefits\ for\ grandpa|taekwondo\ ticket\ benefit\ for\ roommate|taekwondo\ ticket\ benefits\ for\ roommate|taekwondo\ ticket\ benefit\ for\ boyfriend|taekwondo\ ticket\ benefits\ for\ boyfriend|taekwondo\ ticket\ benefit\ for\ girlfriend|taekwondo\ ticket\ benefits\ for\ girlfriend|taekwondo\ ticket\ benefit\ of\ \$650|taekwondo\ ticket\ benefits\ of\ \$650|taekwondo\ ticket\ benefit\ worth\ \$650|taekwondo\ ticket\ benefits\ worth\ \$650|taekwondo\ ticket\ benefit\ up\ to\ \$650|taekwondo\ ticket\ benefits\ up\ to\ \$650|taekwondo\ ticket\ benefit\ \$650|taekwondo\ ticket\ benefits\ \$650|taekwondo\ ticket\ benefit\ of\ \$750|taekwondo\ ticket\ benefits\ of\ \$750|taekwondo\ ticket\ benefit\ worth\ \$750|taekwondo\ ticket\ benefits\ worth\ \$750|taekwondo\ ticket\ benefit\ up\ to\ \$750|taekwondo\ ticket\ benefits\ up\ to\ \$750|taekwondo\ ticket\ benefit\ \$750|taekwondo\ ticket\ benefits\ \$750|taekwondo\ ticket\ benefit\ of\ \$850|taekwondo\ ticket\ benefits\ of\ \$850|taekwondo\ ticket\ benefit\ worth\ \$850|taekwondo\ ticket\ benefits\ worth\ \$850|taekwondo\ ticket\ benefit\ up\ to\ \$850|taekwondo\ ticket\ benefits\ up\ to\ \$850|taekwondo\ ticket\ benefit\ \$850|taekwondo\ ticket\ benefits\ \$850|taekwondo\ ticket\ benefit\ \(pool\)|taekwondo\ ticket\ benefits\ \(pool\)|taekwondo\ ticket\ benefit\ \(court\)|taekwondo\ ticket\ benefits\ \(court\)|taekwondo\ ticket\ benefit\ \(field\)|taekwondo\ ticket\ benefits\ \(field\)|taekwondo\ ticket\ benefit\ \(track\)|taekwondo\ ticket\ benefits\ \(track\)|taekwondo\ ticket\ benefit\ \(rink\)|taekwondo\ ticket\ benefits\ \(rink\)|taekwondo\ ticket\ benefit\ \(studio\)|taekwondo\ ticket\ benefits\ \(studio\)|taekwondo\ ticket\ benefit"|taekwondo\ ticket\ benefits"|taekwondo\ ticket\ benefit'|taekwondo\ ticket\ benefits'|taekwondo\ ticket\ benefit\]|taekwondo\ ticket\ benefits\]|taekwondo\ ticket\ benefit\}|taekwondo\ ticket\ benefits\}|taekwondo\ ticket\ benefit”|taekwondo\ ticket\ benefits”|taekwondo\ ticket\ benefit’|taekwondo\ ticket\ benefits’|taekwondo\ ticket\ benefit»|taekwondo\ ticket\ benefits»|employer\ taekwondo\ ticket\ benefit|employer\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ paid|taekwondo\ ticket\ benefits\ paid|taekwondo\ ticket\ benefit\ quarterly|taekwondo\ ticket\ benefits\ quarterly|taekwondo\ ticket\ benefit\ 2x\ a\ month|taekwondo\ ticket\ benefits\ 2x\ a\ month|taekwondo\ ticket\ benefit\ 2x\ per\ month|taekwondo\ ticket\ benefits\ 2x\ per\ month|taekwondo\ ticket\ benefit\ 2x\ monthly|taekwondo\ ticket\ benefits\ 2x\ monthly|\-\ taekwondo\ ticket\ benefit|\-\ taekwondo\ ticket\ benefits|•\ taekwondo\ ticket\ benefit|•\ taekwondo\ ticket\ benefits|·\ taekwondo\ ticket\ benefit|·\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ —|taekwondo\ ticket\ benefits\ —|taekwondo\ ticket\ benefit\ •|taekwondo\ ticket\ benefits\ •|taekwondo\ ticket\ benefit\ \(sauna\)|taekwondo\ ticket\ benefits\ \(sauna\)|taekwondo\ ticket\ benefit\ \(spa\)|taekwondo\ ticket\ benefits\ \(spa\)|taekwondo\ ticket\ benefit\ sauna|taekwondo\ ticket\ benefits\ sauna|taekwondo\ ticket\ benefit\ spa|taekwondo\ ticket\ benefits\ spa|taekwondo\ ticket\ benefit\ for\ pets|taekwondo\ ticket\ benefits\ for\ pets|taekwondo\ ticket\ benefit\ for\ pet|taekwondo\ ticket\ benefits\ for\ pet|taekwondo\ ticket\ benefit\ plus\ perks|taekwondo\ ticket\ benefits\ plus\ perks|taekwondo\ ticket\ benefit\ plus\ benefits|taekwondo\ ticket\ benefits\ plus\ benefits|taekwondo\ ticket\ benefit\ plus\ extras|taekwondo\ ticket\ benefits\ plus\ extras|taekwondo\ ticket\ benefit\ plus\ rewards|taekwondo\ ticket\ benefits\ plus\ rewards|taekwondo\ ticket\ benefit\ plus\ bonuses|taekwondo\ ticket\ benefits\ plus\ bonuses|taekwondo\ ticket\ benefit\ of\ \$450|taekwondo\ ticket\ benefits\ of\ \$450|taekwondo\ ticket\ benefit\ worth\ \$450|taekwondo\ ticket\ benefits\ worth\ \$450|taekwondo\ ticket\ benefit\ up\ to\ \$450|taekwondo\ ticket\ benefits\ up\ to\ \$450|taekwondo\ ticket\ benefit\ \$450|taekwondo\ ticket\ benefits\ \$450|taekwondo\ ticket\ benefit\ of\ \$550|taekwondo\ ticket\ benefits\ of\ \$550|taekwondo\ ticket\ benefit\ worth\ \$550|taekwondo\ ticket\ benefits\ worth\ \$550|taekwondo\ ticket\ benefit\ up\ to\ \$550|taekwondo\ ticket\ benefits\ up\ to\ \$550|taekwondo\ ticket\ benefit\ \$550|taekwondo\ ticket\ benefits\ \$550|taekwondo\ ticket\ benefit\ of\ \$350|taekwondo\ ticket\ benefits\ of\ \$350|taekwondo\ ticket\ benefit\ worth\ \$350|taekwondo\ ticket\ benefits\ worth\ \$350|taekwondo\ ticket\ benefit\ up\ to\ \$350|taekwondo\ ticket\ benefits\ up\ to\ \$350|taekwondo\ ticket\ benefit\ \$350|taekwondo\ ticket\ benefits\ \$350|\$350\ taekwondo\ ticket\ benefit|\$350\ taekwondo\ ticket\ benefits|up\ to\ \$350\ taekwondo\ ticket\ benefit|up\ to\ \$350\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ of\ \$1050|taekwondo\ ticket\ benefits\ of\ \$1050|taekwondo\ ticket\ benefit\ worth\ \$1050|taekwondo\ ticket\ benefits\ worth\ \$1050|taekwondo\ ticket\ benefit\ up\ to\ \$1050|taekwondo\ ticket\ benefits\ up\ to\ \$1050|taekwondo\ ticket\ benefit\ \$1050|taekwondo\ ticket\ benefits\ \$1050|\$1050\ taekwondo\ ticket\ benefit|\$1050\ taekwondo\ ticket\ benefits|up\ to\ \$1050\ taekwondo\ ticket\ benefit|up\ to\ \$1050\ taekwondo\ ticket\ benefits|taekwondo\ ticket\ benefit\ for\ dogs|taekwondo\ ticket\ benefits\ for\ dogs|taekwondo\ ticket\ benefit\ for\ cats|taekwondo\ ticket\ benefits\ for\ cats|taekwondo\ ticket\ benefit\ for\ pet\ owners|taekwondo\ ticket\ benefits\ for\ pet\ owners|taekwondo\ ticket\ benefit\ \(dogs\)|taekwondo\ ticket\ benefits\ \(dogs\)|taekwondo\ ticket\ benefit\ \(cats\)|taekwondo\ ticket\ benefits\ \(cats\)|taekwondo\ ticket\ benefit\ 3x\ a\ month|taekwondo\ ticket\ benefits\ 3x\ a\ month|taekwondo\ ticket\ benefit\ 3x\ per\ month|taekwondo\ ticket\ benefits\ 3x\ per\ month|taekwondo\ ticket\ benefit\ 3x\ monthly|taekwondo\ ticket\ benefits\ 3x\ monthly|taekwondo\ ticket\ benefit\ twice\ per\ month|taekwondo\ ticket\ benefits\ twice\ per\ month|taekwondo\ ticket\ benefit\ once\ per\ month|taekwondo\ ticket\ benefits\ once\ per\ month|taekwondo\ ticket\ benefit\ for\ teams|taekwondo\ ticket\ benefits\ for\ teams|taekwondo\ ticket\ benefit\ for\ the\ teams|taekwondo\ ticket\ benefits\ for\ the\ teams|taekwondo\ ticket\ benefit\ payment|taekwondo\ ticket\ benefits\ payment|taekwondo\ ticket\ benefit\ payments|taekwondo\ ticket\ benefits\ payments|taekwondo\ ticket\ benefit\ contribution|taekwondo\ ticket\ benefits\ contribution|taekwondo\ ticket\ benefit\ contributions|taekwondo\ ticket\ benefits\ contributions|taekwondo\ ticket\ benefit\ program\ \$400|taekwondo\ ticket\ benefits\ program\ \$400|taekwondo\ ticket\ benefit\ package\ \$400|taekwondo\ ticket\ benefits\ package\ \$400|taekwondo\ ticket\ benefit\ plan\ \$400|taekwondo\ ticket\ benefits\ plan\ \$400|taekwondo\ ticket\ benefit\ program\ worth\ \$400|taekwondo\ ticket\ benefits\ program\ worth\ \$400|taekwondo\ ticket\ benefit\ package\ worth\ \$400|taekwondo\ ticket\ benefits\ package\ worth\ \$400|free\ taekwondo\ ticket\ benefit\ \$400|free\ taekwondo\ ticket\ benefits\ \$400|taekwondo\ ticket\ benefit\ for\ staff\?|taekwondo\ ticket\ benefits\ for\ staff\?|taekwondo\ ticket\ benefit\ for\ employees\?|taekwondo\ ticket\ benefits\ for\ employees\?|taekwondo\ ticket\ benefit\ for\ staff:|taekwondo\ ticket\ benefits\ for\ staff:|taekwondo\ ticket\ benefit\ for\ employees:|taekwondo\ ticket\ benefits\ for\ employees:|taekwondo\ ticket\ benefit\ for\ team\?|taekwondo\ ticket\ benefits\ for\ team\?|taekwondo\ ticket\ benefit\ for\ teams\?|taekwondo\ ticket\ benefits\ for\ teams\?|taekwondo\ ticket\ benefits\ for\ directors|taekwondo\ ticket\ benefits\ on\ joining|the\ taekwondo\ ticket\ benefits\ for\ employees|taekwondo\ ticket\ benefits\ package\ provided|taekwondo\ ticket\ benefits\ for\ gig\ workers|taekwondo\ ticket\ benefits\ worth\ \$200|taekwondo\ ticket\ benefits\ program\ on\ site|taekwondo\ ticket\ benefit\ \$250|taekwondo\ ticket\ benefit\ for\ ferrets|taekwondo\ ticket\ benefits\ for\ ferrets|taekwondo\ ticket\ benefit\ administration|taekwondo\ ticket\ benefits\ administration|taekwondo\ ticket\ benefit\ provided\ monthly|taekwondo\ ticket\ benefits\ provided\ monthly|taekwondo\ ticket\ benefits\ for\ nurses|taekwondo\ ticket\ benefits\ for\ drivers|taekwondo\ ticket\ benefit\ for\ all\ nurses|taekwondo\ ticket\ benefits\ for\ all\ nurses|taekwondo\ ticket\ benefit\ of\ \$12345|taekwondo\ ticket\ benefits\ of\ \$12345|taekwondo\ ticket\ benefit\ worth\ \$12345|taekwondo\ ticket\ benefits\ worth\ \$12345|taekwondo\ ticket\ benefit\ up\ to\ \$12345|taekwondo\ ticket\ benefits\ up\ to\ \$12345|taekwondo\ ticket\ benefit\ \$12345|taekwondo\ ticket\ benefits\ \$12345|\$12345\ taekwondo\ ticket\ benefit|\$12345\ taekwondo\ ticket\ benefits|up\ to\ \$12345\ taekwondo\ ticket\ benefit|up\ to\ \$12345\ taekwondo\ ticket\ benefits|a\ taekwondo\-ticket\-benefits|a\ taekwondo\-ticket\-benefit\ program|a\ taekwondo\-ticket\-benefits\ program|a\ taekwondo\-ticket\-benefit\ plan|a\ taekwondo\-ticket\-benefits\ plan|a\ taekwondo\-ticket\-benefit\ package|a\ taekwondo\-ticket\-benefits\ package|the\ taekwondo\-ticket\-benefit\ program|the\ taekwondo\-ticket\-benefits\ program|the\ taekwondo\-ticket\-benefit\ plan|the\ taekwondo\-ticket\-benefits\ plan|the\ taekwondo\-ticket\-benefit\ package|the\ taekwondo\-ticket\-benefits\ package|complimentary\ taekwondo\ ticket\ benefit\ for\ volunteers|complimentary\ taekwondo\ ticket\ benefits\ for\ volunteers|complimentary\ taekwondo\ ticket\ benefit\ for\ dependents|complimentary\ taekwondo\ ticket\ benefits\ for\ dependents|complimentary\ taekwondo\ ticket\ benefit\ for\ staff|complimentary\ taekwondo\ ticket\ benefits\ for\ staff|complimentary\ taekwondo\ ticket\ benefit\ for\ employees|complimentary\ taekwondo\ ticket\ benefits\ for\ employees|complimentary\ taekwondo\-ticket\-benefit|complimentary\ taekwondo\-ticket\-benefits|yearly\ taekwondo\ ticket\ benefit\ for\ volunteers|yearly\ taekwondo\ ticket\ benefits\ for\ volunteers|yearly\ taekwondo\ ticket\ benefit\ for\ dependents|yearly\ taekwondo\ ticket\ benefits\ for\ dependents|yearly\ taekwondo\ ticket\ benefit\ for\ staff|yearly\ taekwondo\ ticket\ benefits\ for\ staff|yearly\ taekwondo\ ticket\ benefit\ for\ employees|yearly\ taekwondo\ ticket\ benefits\ for\ employees|yearly\ taekwondo\-ticket\-benefit|yearly\ taekwondo\-ticket\-benefits|taekwondo\ ticket\ benefit\ for\ all\ volunteers|taekwondo\ ticket\ benefits\ for\ all\ volunteers|taekwondo\ ticket\ benefit\ for\ all\ dependents|taekwondo\ ticket\ benefits\ for\ all\ dependents|taekwondo\ ticket\ benefit\ program\ for\ volunteers|taekwondo\ ticket\ benefits\ program\ for\ volunteers|taekwondo\ ticket\ benefit\ program\ for\ dependents|taekwondo\ ticket\ benefits\ program\ for\ dependents|taekwondo\ ticket\ benefit\ plan\ for\ volunteers|taekwondo\ ticket\ benefits\ plan\ for\ volunteers|taekwondo\ ticket\ benefit\ plan\ for\ dependents|taekwondo\ ticket\ benefits\ plan\ for\ dependents|the\ taekwondo\ ticket\-benefit|free\ taekwondo\-ticket\-benefit|free\ taekwondo\-ticket\-benefits|monthly\ taekwondo\-ticket\-benefit|monthly\ taekwondo\-ticket\-benefits|our\ taekwondo\-ticket\-benefit|our\ taekwondo\-ticket\-benefits|your\ taekwondo\-ticket\-benefit|your\ taekwondo\-ticket\-benefits|with\ taekwondo\-ticket\-benefit|with\ taekwondo\-ticket\-benefits|includes\ taekwondo\-ticket\-benefit|includes\ taekwondo\-ticket\-benefits|includes\ a\ taekwondo\-ticket\-benefit|includes\ a\ taekwondo\-ticket\-benefits|includes\ the\ taekwondo\-ticket\-benefit|includes\ the\ taekwondo\-ticket\-benefits|with\ a\ taekwondo\-ticket\-benefit|with\ a\ taekwondo\-ticket\-benefits|with\ the\ taekwondo\-ticket\-benefit|with\ the\ taekwondo\-ticket\-benefits|free\ taekwondo\ ticket\-benefit|free\ taekwondo\ ticket\-benefits|monthly\ taekwondo\ ticket\-benefit|monthly\ taekwondo\ ticket\-benefits|our\ taekwondo\ ticket\-benefit|our\ taekwondo\ ticket\-benefits|taekwondo\-ticket\-benefit\ program|taekwondo\-ticket\-benefits\ program|free\ taekwondo\-ticket\-benefit\ program|monthly\ taekwondo\-ticket\-benefit\ program|taekwondo\-ticket\-benefit\ plan|taekwondo\-ticket\-benefits\ plan|free\ taekwondo\-ticket\-benefit\ plan|monthly\ taekwondo\-ticket\-benefit\ plan|taekwondo\-ticket\-benefit\ package|taekwondo\-ticket\-benefits\ package|free\ taekwondo\-ticket\-benefit\ package|monthly\ taekwondo\-ticket\-benefit\ package|\(taekwondo\-ticket\-benefit\)|\(taekwondo\-ticket\-benefits\)|\(taekwondo\ ticket\ benefits\)|\(taekwondo\-ticket\ benefit\)|\(taekwondo\-ticket\ benefits\)|taekwondo\-ticket\-benefit\.\.\.|taekwondo\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
