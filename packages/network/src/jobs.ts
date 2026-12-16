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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lapta\ ticket\ benefit|lapta\ ticket\ benefit\ program|lapta\ ticket\ provided\ benefit|lapta\ ticket\ allowance\ benefit|lapta\ ticket\ stipend\ benefit|lapta\ ticket\ coverage\ benefit|lapta\ ticket\ perk\ benefit\ program|lapta\ ticket\ access\ benefit\ program|lapta\ ticket\ benefit\ provided|employee\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ program\ provided|lapta\ ticket\ benefits|lapta\ ticket\ benefit\ included|lapta\ ticket\ benefit\ package|includes\ lapta\ ticket\ benefit|free\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\-program|lapta\-ticket\ benefit\-program|lapta\ ticket\ benefit\ plan|lapta\ ticket\ benefit\ offered|lapta\ ticket\ benefits\ program|lapta\ ticket\-benefit|lapta\-ticket\ benefit|lapta\-ticket\-benefit|lapta\ ticket\-benefit\ program|lapta\ ticket\ benefits\ package|employee\ lapta\ ticket\ benefits|lapta\ ticket\ benefits\ included|lapta\-ticket\ benefits|lapta\ ticket\ benefits\ plan|lapta\ ticket\ benefits\ offered|includes\ lapta\ ticket\ benefits|free\ lapta\ ticket\ benefits|a\ lapta\ ticket\ benefit|the\ lapta\ ticket\ benefit|\(lapta\ ticket\ benefit\)|lapta\ ticket\ benefit\?|lapta\ ticket\ benefit:|lapta\ ticket\ benefits\ program\ provided|lapta–ticket\ benefit|a\ lapta\ ticket\ benefits|the\ lapta\ ticket\ benefits|free\ lapta\ ticket\ benefits\ program|includes\ lapta\ ticket\ benefit\ program|free\ lapta\ ticket\ benefit\ program|lapta\ ticket\ benefit\ available|lapta\ ticket\ benefits\ available|employee\ lapta\ ticket\ benefits\ program|our\ lapta\ ticket\ benefit|with\ lapta\ ticket\ benefit|lapta\ ticket–benefit|lapta\ ticket\ benefit\ for\ employees|lapta\ ticket\ benefits\ for\ employees|lapta\ ticket\ benefit\ for\ all\ employees|lapta\ ticket\ benefits\ for\ all\ employees|lapta\ ticket\ benefit\ for\ staff|lapta\ ticket\ benefits\ for\ staff|lapta\ ticket\ benefit\ for\ all\ staff|lapta\ ticket\ benefits\ for\ all\ staff|lapta—ticket\ benefit|lapta\ ticket—benefit|lapta—ticket\ benefits|lapta\ ticket—benefits|lapta–ticket\ benefits|lapta\ ticket–benefits|lapta\ ticket\-benefits|lapta\-ticket\-benefits|lapta\ ticket\-benefits\ program|lapta\-ticket\ benefits\ program|lapta\-ticket\ benefit\ program|lapta\-ticket\ benefit\ plan|lapta\-ticket\ benefits\ plan|lapta\ ticket\ benefit\ programs|lapta\ ticket\ benefits\ programs|lapta\ ticket\ benefits\-program|lapta–ticket\ benefit\ program|lapta—ticket\ benefit\ program|a\ lapta\ ticket\ benefit\ program|the\ lapta\ ticket\ benefit\ program|a\ lapta\ ticket\ benefits\ program|lapta–ticket–benefit|lapta–ticket–benefits|lapta—ticket—benefit|lapta\ ticket\ benefit\ for\ team|lapta\ ticket\ benefits\ for\ team|lapta\ ticket\ benefit\ for\ the\ team|lapta\ ticket\ benefits\ for\ the\ team|including\ lapta\ ticket\ benefit|including\ lapta\ ticket\ benefits|includes\ a\ lapta\ ticket\ benefit|includes\ the\ lapta\ ticket\ benefit|including\ a\ lapta\ ticket\ benefit|including\ the\ lapta\ ticket\ benefit|your\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ packages|lapta\ ticket\ benefit\ plans|lapta\ ticket\ benefits\ packages|lapta\ ticket\ benefits\ plans|lapta\ ticket\ benefit\ for\ everyone|lapta\ ticket\ benefits\ for\ everyone|lapta\ ticket\ benefit\ for\ members|lapta\ ticket\ benefit\ for\ workers|lapta—ticket—benefits|lapta\ ticket\ benefit\ for\ team\ members|lapta\ ticket\ benefits\ for\ team\ members|lapta\ ticket\ benefit\ for\ colleagues|lapta\ ticket\ benefits\ for\ colleagues|lapta\ ticket\ benefit\ for\ teammates|lapta\ ticket\ benefits\ for\ teammates|lapta\ ticket\ benefits\ for\ workers|lapta\ ticket\ benefit\ for\ all\ workers|lapta\ ticket\ benefit\ for\ personnel|lapta\ ticket\ benefits\ for\ personnel|lapta\ ticket\ benefits\ for\ all\ workers|lapta\ ticket\ benefit\ for\ all\ colleagues|lapta\ ticket\ benefits\ for\ all\ colleagues|lapta\ ticket\ benefit\ for\ all\ teammates|lapta\ ticket\ benefits\ for\ all\ teammates|lapta\ ticket\ benefit\ for\ all\ personnel|lapta\ ticket\ benefits\ for\ all\ personnel|lapta\ ticket\ benefits\ for\ all\ members|lapta\ ticket\ benefit\ for\ all\ members|lapta\ ticket\ benefit\ program\ for\ employees|lapta\ ticket\ benefits\ program\ for\ employees|lapta\ ticket\ benefit\ plan\ for\ staff|lapta\ ticket\ benefits\ plan\ for\ staff|lapta\ ticket\ benefit\ program\ for\ staff|lapta\ ticket\ benefit\ plan\ for\ employees|lapta\ ticket\ benefits\ program\ for\ staff|lapta\ ticket\ benefits\ plan\ for\ employees|lapta\ ticket\ benefit\ for\ our\ staff|lapta\ ticket\ benefits\ for\ our\ staff|lapta\ ticket\ benefit\ for\ our\ team|lapta\ ticket\ benefits\ for\ our\ team|lapta\ ticket\ benefit\ for\ our\ employees|employee\ lapta\ ticket\ benefit\ program|employee\ lapta\ ticket\ benefit\ plan|employees\ lapta\ ticket\ benefit\ program|staff\ lapta\ ticket\ benefit\ program|monthly\ lapta\ ticket\ benefit|monthly\ lapta\ ticket\ benefits|monthly\ lapta\ ticket\ benefit\ program|monthly\ lapta\ ticket\ benefits\ program|monthly\ lapta\ ticket\ benefit\ plan|monthly\ lapta\ ticket\ benefits\ plan|free\ lapta\ ticket\ benefit\ plan|free\ lapta\ ticket\ benefits\ plan|lapta\ ticket\ benefit\ plan\ provided|lapta\ ticket\ benefits\ plan\ provided|lapta\ ticket\ benefit\ package\ provided|our\ lapta\ ticket\ benefits|lapta\-ticket\ benefit\ for\ staff|lapta\-ticket\ benefits\ for\ staff|lapta\-ticket\ benefit\ for\ employees|lapta\-ticket\ benefit\ for\ team|lapta\-ticket\ benefit\ for\ all\ employees|lapta\-ticket\ benefit\ for\ all\ staff|lapta\ ticket\ benefit\ for\ contractors|lapta\ ticket\ benefits\ for\ contractors|lapta\ ticket\ benefit\ scheme|lapta\ ticket\ benefits\ scheme|a\ lapta\-ticket\-benefit|a\ lapta\-ticket\ benefit|a\ lapta\ ticket\-benefit|the\ lapta\-ticket\-benefit|the\ lapta\-ticket\ benefits|the\ lapta\ ticket\-benefits|the\ lapta\-ticket\-benefits|lapta\-ticket\ benefits\ programs|lapta\-ticket\-benefits\ programs|lapta\ ticket\-benefits\ programs|annual\ lapta\ ticket\ benefit|annual\ lapta\ ticket\ benefits|annual\ lapta\ ticket\ benefit\ program|annual\ lapta\ ticket\ benefit\ plan|lapta\ ticket\ benefit\ for\ interns|lapta\ ticket\ benefits\ for\ interns|lapta\ ticket\ benefit\ program\ for\ interns|generous\ lapta\ ticket\ benefit|generous\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ for\ you|lapta\ ticket\ benefits\ for\ you|with\ a\ lapta\ ticket\ benefit|with\ a\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ program\ for\ team|lapta\ ticket\ benefits\ program\ for\ team|lapta\ ticket\ benefit\ plan\ for\ team|lapta\ ticket\ benefits\ plan\ for\ team|lapta\ ticket\ benefit\ program\ for\ the\ team|lapta\ ticket\ benefit\ plan\ for\ the\ team|lapta\ ticket\ benefit\ program\ for\ our\ team|lapta\ ticket\ benefit\ plan\ for\ our\ team|lapta\ ticket\ benefit\ package\ for\ team|lapta\ ticket\ benefits\ package\ for\ team|lapta\ ticket\ benefit\ programs\ for\ team|lapta\ ticket\ benefit\ plans\ for\ team|lapta\ ticket\ benefit\ for\ new\ hires|lapta\ ticket\ benefits\ for\ new\ hires|lapta\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ lapta\ ticket\ benefit|quarterly\ lapta\ ticket\ benefits|quarterly\ lapta\ ticket\ benefit\ program|quarterly\ lapta\ ticket\ benefit\ plan|lapta\ tickets\ benefit|lapta\ tickets\ benefits|lapta\ ticket\ benefit\ monthly|lapta\ ticket\ benefits\ monthly|wellness\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\.\.\.|lapta\ ticket\ benefit\ program\ for\ all\ employees|lapta\ ticket\ benefit\ plan\ for\ all\ staff|lapta\ ticket\ benefit\ package\ for\ employees|lapta\ ticket\ benefit\ program\ for\ contractors|lapta\ ticket\ benefit\ scheme\ for\ employees|lapta\ ticket\ benefit\ for\ all\ team\ members|lapta\ ticket\ benefit\ available\ for\ employees|lapta\ ticket\ benefit\ included\ for\ staff|lapta\ ticket\ benefit\ stipend|lapta\ ticket\ benefit\ of\ \$100|lapta\ ticket\ benefits\ program\ for\ all\ employees|lapta\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ lapta\ ticket\ benefit|free\ monthly\ lapta\ ticket\ benefits|monthly\ free\ lapta\ ticket\ benefit|free\ weekly\ lapta\ ticket\ benefit|free\ annual\ lapta\ ticket\ benefit|free\ quarterly\ lapta\ ticket\ benefit|weekly\ lapta\ ticket\ benefit|weekly\ lapta\ ticket\ benefits|daily\ lapta\ ticket\ benefit|daily\ lapta\ ticket\ benefits|generous\ lapta\ ticket\ benefit\ program|generous\ lapta\ ticket\ benefits\ program|generous\ lapta\ ticket\ benefit\ plan|generous\ lapta\ ticket\ benefit\ package|monthly\ lapta\ ticket\ benefit\ package|monthly\ lapta\ ticket\ benefits\ package|annual\ lapta\ ticket\ benefit\ package|quarterly\ lapta\ ticket\ benefit\ package|weekly\ lapta\ ticket\ benefit\ package|monthly\ lapta\ ticket\ stipend\ benefit|lapta\ ticket\ benefit\ entitlement|lapta\ ticket\ benefits\ entitlement|lapta\ ticket\ benefit\ offer|lapta\ ticket\ benefits\ offer|lapta\ ticket\ benefit\ perk|lapta\ ticket\ benefits\ perk|lapta\ ticket\ benefit\ available\ for\ staff|lapta\ ticket\ benefit\ \(included\)|lapta\ ticket\ benefits\ \(included\)|free\ lapta\ ticket\ benefit\ for\ staff|free\ lapta\ ticket\ benefits\ for\ staff|free\ lapta\ ticket\ benefit\ for\ employees|free\ lapta\ ticket\ benefits\ for\ employees|free\ lapta\ ticket\ benefit\ for\ team|free\ lapta\ ticket\ benefit\ for\ all\ staff|free\ lapta\ ticket\ benefit\ for\ our\ staff|free\ lapta\ ticket\ benefit\ for\ our\ team|our\ lapta\ ticket\ benefit\ program|our\ lapta\ ticket\ benefits\ program|our\ lapta\ ticket\ benefit\ plan|our\ lapta\ ticket\ benefits\ plan|our\ lapta\ ticket\ benefit\ package|our\ lapta\ ticket\ benefits\ package|your\ lapta\ ticket\ benefit\ program|your\ lapta\ ticket\ benefit\ plan|lapta\ ticket\ benefit\ for\ remote\ staff|lapta\ ticket\ benefits\ for\ remote\ staff|lapta\ ticket\ benefit\ for\ remote\ employees|lapta\ ticket\ benefits\ for\ remote\ employees|lapta\ ticket\ benefit\ for\ remote\ team|lapta\ ticket\ benefit\ for\ remote\ workers|lapta\ ticket\ benefit\ for\ remote\ team\ members|remote\ lapta\ ticket\ benefit|remote\ lapta\ ticket\ benefits|remote\ lapta\ ticket\ benefit\ program|lapta\ ticket\ benefit\ for\ hybrid\ staff|lapta\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ for\ on\-site\ staff|staff\ lapta\ ticket\ benefit|staff\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ schemes|lapta\ ticket\ benefits\ schemes|lapta\ ticket\ benefit\ of\ \$50|lapta\ ticket\ benefits\ of\ \$50|lapta\ ticket\ benefit\ of\ \$25|lapta\ ticket\ benefit\ of\ \$200|monthly\ free\ lapta\ ticket\ benefits|free\ monthly\ lapta\ ticket\ benefit\ program|with\ lapta\ ticket\ benefits|with\ the\ lapta\ ticket\ benefit|with\ the\ lapta\ ticket\ benefits|our\ lapta\ ticket\ benefit\ for\ staff|our\ lapta\ ticket\ benefits\ for\ staff|our\ lapta\ ticket\ benefit\ for\ employees|our\ lapta\ ticket\ benefit\ for\ team|your\ lapta\ ticket\ benefit\ for\ staff|lapta\ ticket\ benefits\ provided|lapta\ ticket\ benefit\ provided\ for\ staff|weekly\ lapta\ ticket\ benefit\ program|weekly\ lapta\ ticket\ benefits\ program|weekly\ lapta\ ticket\ benefit\ plan|daily\ lapta\ ticket\ benefit\ program|lapta\ ticket\ benefit\ for\ part\-timers|lapta\ ticket\ benefits\ for\ part\-timers|lapta\ ticket\ benefit\ for\ part\-time\ staff|lapta\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ lapta\ ticket\ benefit|complimentary\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ for\ vendors|lapta\ ticket\ benefits\ for\ vendors|lapta\ ticket\ benefit\ onsite|lapta\ ticket\ benefits\ onsite|lapta\ ticket\ benefit\ on\-site|lapta\ ticket\ benefit\ for\ seasonal\ staff|lapta\ ticket\ benefits\ for\ seasonal\ staff|lapta\ ticket\ benefit\ for\ temporary\ staff|lapta\ ticket\ benefits\ for\ temporary\ staff|lapta\ ticket\ benefit\ for\ contract\ staff|lapta\ ticket\ benefits\ for\ contract\ staff|lapta\ ticket\ benefits\ for\ on\-site\ staff|lapta\ ticket\ benefits\ for\ on\-site\ employees|lapta\ ticket\ benefits\ for\ hybrid\ staff|lapta\ ticket\ benefits\ for\ hybrid\ employees|lapta\ ticket\ benefit\ for\ hybrid\ team|lapta\ ticket\ benefits\ for\ hybrid\ team|lapta\ ticket\ benefits\ for\ remote\ workers|lapta\ ticket\ benefit\ for\ on\-site\ team|lapta\ ticket\ benefits\ for\ on\-site\ team|lapta\ ticket\ benefit\ for\ on\-site\ workers|lapta\ ticket\ benefits\ for\ on\-site\ workers|lapta\ ticket\ benefit\ included\ for\ everyone|lapta\ ticket\ benefits\ included\ for\ everyone|lapta\ ticket\ benefit\ \(free\)|lapta\ ticket\ benefits\ \(free\)|lapta\ ticket\ benefit\ for\ seasonal\ employees|lapta\ ticket\ benefit\ for\ temporary\ employees|seasonal\ lapta\ ticket\ benefit|temporary\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ for\ seasonal\ workers|lapta\ ticket\ benefits\ for\ seasonal\ workers|lapta\ ticket\ benefit\ for\ contract\ workers|lapta\ ticket\ benefits\ for\ contract\ workers|lapta\ ticket\ benefit\ for\ hybrid\ workers|lapta\ ticket\ benefits\ for\ hybrid\ workers|lapta\ ticket\ benefit\ options|lapta\ ticket\ benefits\ options|lapta\ ticket\ benefit\ option|lapta\ ticket\ benefit\ for\ volunteers|lapta\ ticket\ benefits\ for\ volunteers|lapta\ ticket\ benefits\?|lapta\ ticket\ benefits:|lapta\ ticket\ benefits\.|lapta\ ticket\ benefits!|lapta\ ticket\ benefits\)|lapta\ ticket\ benefit\ included\ for\ all|employees\ lapta\ ticket\ benefit|employees\ lapta\ ticket\ benefits|a\ lapta\ ticket\ benefit\ for\ employees|a\ lapta\ ticket\ benefit\ for\ staff|the\ lapta\ ticket\ benefit\ for\ employees|the\ lapta\ ticket\ benefit\ for\ staff|lapta\ ticket\ benefit\ for\ the\ whole\ team|lapta\ ticket\ benefits\ for\ the\ whole\ team|lapta\ ticket\ benefit\ for\ everybody|lapta\ ticket\ benefits\ for\ everybody|paid\ lapta\ ticket\ benefit|paid\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ reimbursement|lapta\ ticket\ benefits\ reimbursement|lapta\ ticket\ benefit\ for\ new\ staff|lapta\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ lapta\ ticket\ benefit|includes\ generous\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ for\ new\ employees|lapta\ ticket\ benefits\ for\ new\ employees|lapta\ ticket\ benefit\ for\ all|lapta\ ticket\ benefits\ for\ all|lapta\ ticket\ benefit\ for\ the\ staff|lapta\ ticket\ benefits\ for\ the\ staff|lapta\ ticket\ benefit\ for\ the\ employees|lapta\ ticket\ benefits\ for\ the\ employees|lapta\ ticket\ benefit\ for\ people|lapta\ ticket\ benefits\ for\ people|lapta\ ticket\ benefit\ for\ the\ office|lapta\ ticket\ benefits\ for\ the\ office|offers\ lapta\ ticket\ benefit|offers\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ at\ no\ cost|lapta\ ticket\ benefits\ at\ no\ cost|lapta\ ticket\ benefit\ annually|lapta\ ticket\ benefits\ annually|lapta\ ticket\ benefit\ yearly|lapta\ ticket\ benefits\ yearly|lapta\ ticket\ benefit\ for\ staff\ members|lapta\ ticket\ benefits\ for\ staff\ members|lapta\ ticket\ benefit\ of\ \$75|lapta\ ticket\ benefit\ of\ \$150|lapta\ ticket\ benefit\ of\ \$1000|yearly\ lapta\ ticket\ benefit|yearly\ lapta\ ticket\ benefits|we\ offer\ a\ lapta\ ticket\ benefit|we\ offer\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ applies|lapta\ ticket\ benefits\ apply|lapta\ ticket\ benefit\ eligibility|lapta\ ticket\ benefits\ eligibility|lapta\ ticket\ benefit\ for\ freelancers|lapta\ ticket\ benefits\ for\ freelancers|lapta\ ticket\ benefit\ for\ gig\ workers|lapta\ ticket\ benefit\ for\ shift\ workers|lapta\ ticket\ benefit\ for\ night\ staff|lapta\ ticket\ benefit\ for\ weekend\ staff|lapta\ ticket\ benefit\ for\ hourly\ staff|lapta\ ticket\ benefit\ for\ managers|lapta\ ticket\ benefit\ for\ directors|lapta\ ticket\ benefit\ for\ drivers|lapta\ ticket\ benefit\ for\ nurses|lapta\ ticket\ benefit\ for\ trainees|lapta\ ticket\ benefit\ for\ part\-time\ workers|lapta\ ticket\ benefits\ for\ part\-time\ workers|lapta\ ticket\ benefit\ for\ full\-time\ workers|lapta\ ticket\ benefits\ for\ full\-time\ workers|lapta\ ticket\ benefit\ for\ our\ contractors|lapta\ ticket\ benefits\ for\ our\ contractors|lapta\ ticket\ benefit\ of\ \$250|lapta\ ticket\ benefit\ of\ \$300|lapta\ ticket\ benefit\ worth\ \$100|lapta\ ticket\ benefit\ worth\ \$500|lapta\ ticket\ benefit\ up\ to\ \$100|lapta\ ticket\ benefits\ up\ to\ \$100|lapta\ ticket\ benefit\ \(monthly\)|lapta\ ticket\ benefits\ \(monthly\)|lapta\ ticket\ benefit\ \(remote\)|lapta\ ticket\ benefit\ \(for\ employees\)|lapta\ ticket\ benefit\ subsidy|lapta\ ticket\ benefit\ discount|lapta\ ticket\ benefit\ voucher|subsidized\ lapta\ ticket\ benefit|subsidized\ lapta\ ticket\ benefits|company\ lapta\ ticket\ benefit|company\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ –\ program|lapta\ ticket\ benefit\ –\ included|lapta\ ticket\ benefit!!|lapta\ ticket\ benefits!!|lapta\ ticket\ benefit!\?|lapta\ ticket\ benefit\ for\ students|lapta\ ticket\ benefits\ for\ students|lapta\ ticket\ benefit\ for\ learners|lapta\ ticket\ benefits\ for\ learners|lapta\ ticket\ benefit\ for\ pupils|lapta\ ticket\ benefit\ for\ teachers|lapta\ ticket\ benefit\ for\ parents|lapta\ ticket\ benefit\ for\ graduates|lapta\ ticket\ benefit\ for\ alumni|lapta\ ticket\ benefit\ for\ a\ student|student\ lapta\ ticket\ benefit|student\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ credit|lapta\ ticket\ benefits\ credit|lapta\ ticket\ benefit\ credits|lapta\ ticket\ benefit\ worth\ \$250|lapta\ ticket\ benefits\ worth\ \$250|lapta\ ticket\ benefit\ worth\ \$50|lapta\ ticket\ benefit\ worth\ \$200|lapta\ ticket\ benefit\ worth\ \$75|lapta\ ticket\ benefit\ worth\ \$150|lapta\ ticket\ benefit\ of\ \$500|lapta\ ticket\ benefits\ of\ \$500|lapta\ ticket\ benefit\ up\ to\ \$250|lapta\ ticket\ benefits\ up\ to\ \$250|lapta\ ticket\ benefit\ allowance|lapta\ ticket\ benefits\ allowance|lapta\ ticket\ benefit\ cashback|lapta\ ticket\ benefit\ rebate|lapta\ ticket\ benefit\ refund|lapta\ ticket\ benefit\-programs|lapta\ ticket\ benefits\-programs|lapta\ ticket\ benefit\-plans|lapta\ ticket\ benefit\-packages|lapta\ ticket\ benefit–program|lapta\ ticket\ benefit–programs|lapta\ ticket\ benefit–plan|lapta\ ticket\ benefit–plans|lapta\ ticket\ benefit–package|lapta\ ticket\ benefit–packages|lapta\ ticket\ benefits–program|lapta\ ticket\ benefits–programs|lapta\ ticket\ benefit—program|lapta\ ticket\ benefit—programs|lapta\ ticket\ benefit—plan|lapta\ ticket\ benefit—package|lapta\ ticket\ benefit\ \(staff\)|lapta\ ticket\ benefits\ \(staff\)|lapta\ ticket\ benefit\ \(employees\)|lapta\ ticket\ benefit\ \(team\)|lapta\ ticket\ benefit\ \(all\ staff\)|lapta\ ticket\ benefit\ \(everyone\)|lapta\ ticket\ benefit\ \(for\ staff\)|no\ lapta\ ticket\ benefit|no\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ policy|lapta\ ticket\ benefits\ policy|lapta\ ticket\ benefit\ policies|lapta\ ticket\ benefits–plan|lapta\ ticket\ benefits–plans|lapta\ ticket\ benefits–package|lapta\ ticket\ benefits–packages|lapta\ ticket\ benefits—program|lapta\ ticket\ benefits—programs|lapta\ ticket\ benefits—plan|lapta\ ticket\ benefits—plans|lapta\ ticket\ benefits—package|lapta\ ticket\ benefits—packages|lapta\ ticket\ benefit—plans|lapta\ ticket\ benefit—packages|lapta\ ticket\ benefit\-perk|lapta\ ticket\ benefit\-perks|lapta\ ticket\ benefits\-perk|lapta\ ticket\ benefit\-scheme|lapta\ ticket\ benefit\-schemes|lapta\ ticket\ benefit\-option|lapta\ ticket\ benefit\-options|lapta\ ticket\ benefit\-policy|lapta\ ticket\ benefit\-policies|lapta\ ticket\ benefit\-entitlement|lapta\ ticket\ benefit\-reimbursement|lapta\ ticket\ benefit\-stipend|lapta\ ticket\ benefit\-allowance|a\ lapta\ ticket\ benefit\ plan|a\ lapta\ ticket\ benefit\ plans|a\ lapta\ ticket\ benefit\ package|a\ lapta\ ticket\ benefit\ packages|a\ lapta\ ticket\ benefits\ plan|a\ lapta\ ticket\ benefits\ package|a\ lapta\ ticket\ benefit\ perk|a\ lapta\ ticket\ benefit\ scheme|a\ lapta\ ticket\ benefit\ policy|the\ lapta\ ticket\ benefit\ plan|the\ lapta\ ticket\ benefit\ package|the\ lapta\ ticket\ benefits\ plan|the\ lapta\ ticket\ benefits\ package|the\ lapta\ ticket\ benefit\ perk|the\ lapta\ ticket\ benefit\ scheme|lapta\ ticket\ benefit\ today|lapta\ ticket\ benefits\ today|lapta\ ticket\ benefit\ now|lapta\ ticket\ benefits\ now|lapta\ ticket\ benefit\ plan\ today|lapta\ ticket\ benefit\ program\ today|lapta\ ticket\ benefit\ of\ \$400|lapta\ ticket\ benefits\ of\ \$400|lapta\ ticket\ benefit\ worth\ \$400|lapta\ ticket\ benefits\ worth\ \$400|lapta\ ticket\ benefit\ up\ to\ \$400|lapta\ ticket\ benefits\ up\ to\ \$400|lapta\ ticket\ benefit\ of\ \$600|lapta\ ticket\ benefits\ of\ \$600|lapta\ ticket\ benefit\ worth\ \$600|lapta\ ticket\ benefits\ worth\ \$600|lapta\ ticket\ benefit\ up\ to\ \$600|lapta\ ticket\ benefits\ up\ to\ \$600|lapta\ ticket\ benefit\ of\ \$800|lapta\ ticket\ benefits\ of\ \$800|lapta\ ticket\ benefit\ worth\ \$800|lapta\ ticket\ benefits\ worth\ \$800|lapta\ ticket\ benefit\ up\ to\ \$800|lapta\ ticket\ benefits\ up\ to\ \$800|lapta\ ticket\ benefit\ for\ dads|lapta\ ticket\ benefits\ for\ dads|lapta\ ticket\ benefit\ for\ fathers|lapta\ ticket\ benefits\ for\ fathers|lapta\ ticket\ benefits\ for\ parents|lapta\ ticket\ benefit\ for\ crew|lapta\ ticket\ benefits\ for\ crew|lapta\ ticket\ benefit\ for\ aides|lapta\ ticket\ benefits\ for\ aides|lapta\ ticket\ benefit\ for\ temps|lapta\ ticket\ benefits\ for\ temps|lapta\ ticket\ benefit\ for\ helpers|lapta\ ticket\ benefits\ for\ helpers|lapta\ ticket\ benefit\ for\ apprentices|lapta\ ticket\ benefits\ for\ apprentices|lapta\ ticket\ benefit\ for\ applicants|lapta\ ticket\ benefits\ for\ applicants|lapta\ ticket\ benefit\ for\ candidates|lapta\ ticket\ benefits\ for\ candidates|lapta\ ticket\ benefit\ for\ executives|lapta\ ticket\ benefits\ for\ executives|lapta\ ticket\ benefit\ bonus|lapta\ ticket\ benefits\ bonus|lapta\ ticket\ benefit\ grant|lapta\ ticket\ benefits\ grant|lapta\ ticket\ benefit\ points|lapta\ ticket\ benefits\ points|lapta\ ticket\ benefit\ reward|lapta\ ticket\ benefits\ reward|lapta\ ticket\ benefit\ coverage|lapta\ ticket\ benefits\ coverage|lapta\ ticket\ benefit\ fund|lapta\ ticket\ benefits\ fund|lapta\ ticket\ benefit\ support|lapta\ ticket\ benefits\ support|additional\ lapta\ ticket\ benefit|additional\ lapta\ ticket\ benefits|extra\ lapta\ ticket\ benefit|extra\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ \$400|lapta\ ticket\ benefits\ \$400|lapta\ ticket\ benefit\ \$600|lapta\ ticket\ benefits\ \$600|lapta\ ticket\ benefit\ \$800|lapta\ ticket\ benefits\ \$800|lapta\ ticket\ benefit\ \$900|lapta\ ticket\ benefits\ \$900|lapta\ ticket\ benefit\ of\ \$900|lapta\ ticket\ benefits\ of\ \$900|lapta\ ticket\ benefit\ worth\ \$900|lapta\ ticket\ benefits\ worth\ \$900|lapta\ ticket\ benefit\ up\ to\ \$900|lapta\ ticket\ benefits\ up\ to\ \$900|lapta\ ticket\ benefit\ for\ moms|lapta\ ticket\ benefits\ for\ moms|lapta\ ticket\ benefit\ for\ mothers|lapta\ ticket\ benefits\ for\ mothers|lapta\ ticket\ benefit\ for\ kids|lapta\ ticket\ benefits\ for\ kids|lapta\ ticket\ benefit\ for\ children|lapta\ ticket\ benefits\ for\ children|lapta\ ticket\ benefit\ for\ seniors|lapta\ ticket\ benefits\ for\ seniors|lapta\ ticket\ benefit\ for\ retirees|lapta\ ticket\ benefits\ for\ retirees|lapta\ ticket\ benefit\ for\ veterans|lapta\ ticket\ benefits\ for\ veterans|lapta\ ticket\ benefit\ for\ spouses|lapta\ ticket\ benefits\ for\ spouses|lapta\ ticket\ benefit\ for\ partners|lapta\ ticket\ benefits\ for\ partners|lapta\ ticket\ benefit\ for\ families|lapta\ ticket\ benefits\ for\ families|lapta\ ticket\ benefit\ for\ dependents|lapta\ ticket\ benefits\ for\ dependents|lapta\ ticket\ benefit\ card|lapta\ ticket\ benefits\ card|lapta\ ticket\ benefit\ pass|lapta\ ticket\ benefits\ pass|lapta\ ticket\ benefit\ access|lapta\ ticket\ benefits\ access|lapta\ ticket\ benefit\ entry|lapta\ ticket\ benefits\ entry|lapta\ ticket\ benefit\ \$1000|lapta\ ticket\ benefits\ \$1000|lapta\ ticket\ benefit\ worth\ \$1000|lapta\ ticket\ benefits\ worth\ \$1000|lapta\ ticket\ benefit\ up\ to\ \$1000|lapta\ ticket\ benefits\ up\ to\ \$1000|lapta\ ticket\ benefit\ \$125|lapta\ ticket\ benefits\ \$125|lapta\ ticket\ benefit\ \$175|lapta\ ticket\ benefits\ \$175|lapta\ ticket\ benefit\ for\ grandparents|lapta\ ticket\ benefits\ for\ grandparents|lapta\ ticket\ benefit\ for\ toddlers|lapta\ ticket\ benefits\ for\ toddlers|lapta\ ticket\ benefit\ for\ infants|lapta\ ticket\ benefits\ for\ infants|lapta\ ticket\ benefit\ for\ babies|lapta\ ticket\ benefits\ for\ babies|lapta\ ticket\ benefit\ for\ teens|lapta\ ticket\ benefits\ for\ teens|lapta\ ticket\ benefit\ for\ teenagers|lapta\ ticket\ benefits\ for\ teenagers|lapta\ ticket\ benefit\ for\ adults|lapta\ ticket\ benefits\ for\ adults|lapta\ ticket\ benefit\ for\ women|lapta\ ticket\ benefits\ for\ women|lapta\ ticket\ benefit\ for\ men|lapta\ ticket\ benefits\ for\ men|lapta\ ticket\ benefit\ for\ girls|lapta\ ticket\ benefits\ for\ girls|lapta\ ticket\ benefit\ for\ boys|lapta\ ticket\ benefits\ for\ boys|lapta\ ticket\ benefit\ ticket|lapta\ ticket\ benefits\ ticket|lapta\ ticket\ benefits\ voucher|lapta\ ticket\ benefit\ membership|lapta\ ticket\ benefits\ membership|lapta\ ticket\ benefit\ subscription|lapta\ ticket\ benefits\ subscription|lapta\ ticket\ benefit\ \$1500|lapta\ ticket\ benefits\ \$1500|lapta\ ticket\ benefit\ worth\ \$1500|lapta\ ticket\ benefits\ worth\ \$1500|lapta\ ticket\ benefit\ up\ to\ \$1500|lapta\ ticket\ benefits\ up\ to\ \$1500|lapta\ ticket\ benefit\ \$225|lapta\ ticket\ benefits\ \$225|lapta\ ticket\ benefit\ \$275|lapta\ ticket\ benefits\ \$275|lapta\ ticket\ benefit\ is\ included|lapta\ ticket\ benefits\ are\ included|lapta\ ticket\ benefit\ is\ provided|lapta\ ticket\ benefits\ are\ provided|lapta\ ticket\ benefit\ \-\ included|lapta\ ticket\ benefits\ \-\ included|lapta\ ticket\ benefit\ \-\ provided|lapta\ ticket\ benefits\ \-\ provided|a\ monthly\ lapta\ ticket\ benefit|a\ monthly\ lapta\ ticket\ benefits|the\ monthly\ lapta\ ticket\ benefit|lapta\ ticket\ benefit\ per\ month|lapta\ ticket\ benefits\ per\ month|lapta\ ticket\ benefit\ per\ year|lapta\ ticket\ benefits\ per\ year|lapta\ ticket\ benefit\ \(worth\ \$100\)|lapta\ ticket\ benefits\ \(worth\ \$100\)|lapta\ ticket\ benefit\ \&\ more|lapta\ ticket\ benefits\ \&\ more|lapta\ ticket\ benefit\ from\ day\ one|lapta\ ticket\ benefits\ from\ day\ one|lapta\ ticket\ benefit\ for\ every\ employee|lapta\ ticket\ benefits\ for\ every\ employee|lapta\ ticket\ benefit\ for\ each\ employee|lapta\ ticket\ benefits\ for\ each\ employee|lapta\ ticket\ benefit\ for\ every\ worker|lapta\ ticket\ benefits\ for\ every\ worker|lapta\ ticket\ benefit\ for\ each\ worker|lapta\ ticket\ benefits\ for\ each\ worker|lapta\ ticket\ benefit\ for\ employee|lapta\ ticket\ benefits\ for\ employee|lapta\ ticket\ benefit\ for\ worker|lapta\ ticket\ benefits\ for\ worker|lapta\ ticket\ benefit\ for\ all\ the\ staff|lapta\ ticket\ benefits\ for\ all\ the\ staff|lapta\ ticket\ benefit\ for\ all\ the\ employees|lapta\ ticket\ benefits\ for\ all\ the\ employees|lapta\ ticket\ benefit\ perks|lapta\ ticket\ benefits\ perks|lapta\ ticket\ benefit\ weekly|lapta\ ticket\ benefits\ weekly|lapta\ ticket\ benefit\ \$700|lapta\ ticket\ benefits\ \$700|lapta\ ticket\ benefit\ \$500|lapta\ ticket\ benefits\ \$500|lapta\ ticket\ benefit\ worth\ \$950|lapta\ ticket\ benefits\ worth\ \$950|lapta\ ticket\ benefit\ worth\ \$700|lapta\ ticket\ benefits\ worth\ \$700|lapta\ ticket\ benefit\ up\ to\ \$700|lapta\ ticket\ benefits\ up\ to\ \$700|lapta\ ticket\ benefit\ for\ sons|lapta\ ticket\ benefits\ for\ sons|lapta\ ticket\ benefit\ for\ daughters|lapta\ ticket\ benefits\ for\ daughters|lapta\ ticket\ benefit\ for\ siblings|lapta\ ticket\ benefits\ for\ siblings|lapta\ ticket\ benefit\ for\ brothers|lapta\ ticket\ benefits\ for\ brothers|lapta\ ticket\ benefit\ for\ sisters|lapta\ ticket\ benefits\ for\ sisters|lapta\ ticket\ benefit\ for\ husbands|lapta\ ticket\ benefits\ for\ husbands|lapta\ ticket\ benefit\ for\ wives|lapta\ ticket\ benefits\ for\ wives|lapta\ ticket\ benefit\ for\ grandchildren|lapta\ ticket\ benefits\ for\ grandchildren|lapta\ ticket\ benefit\ for\ nieces|lapta\ ticket\ benefits\ for\ nieces|lapta\ ticket\ benefit\ for\ nephews|lapta\ ticket\ benefits\ for\ nephews|lapta\ ticket\ benefit\ for\ uncles|lapta\ ticket\ benefits\ for\ uncles|lapta\ ticket\ benefit\ for\ aunts|lapta\ ticket\ benefits\ for\ aunts|lapta\ ticket\ benefit\ for\ cousins|lapta\ ticket\ benefits\ for\ cousins|lapta\ ticket\ benefit\ wallet|lapta\ ticket\ benefits\ wallet|lapta\ ticket\ benefit\ gift|lapta\ ticket\ benefits\ gift|lapta\ ticket\ benefit\ coupon|lapta\ ticket\ benefits\ coupon|lapta\ ticket\ benefit\ deal|lapta\ ticket\ benefits\ deal|lapta\ ticket\ benefit\ credit\ card|lapta\ ticket\ benefits\ credit\ card|lapta\ ticket\ benefit\ gift\ card|lapta\ ticket\ benefits\ gift\ card|lapta\ ticket\ benefit\ \$2000|lapta\ ticket\ benefits\ \$2000|lapta\ ticket\ benefit\ worth\ \$2000|lapta\ ticket\ benefits\ worth\ \$2000|lapta\ ticket\ benefit\ up\ to\ \$2000|lapta\ ticket\ benefits\ up\ to\ \$2000|lapta\ ticket\ benefit\ \$325|lapta\ ticket\ benefits\ \$325|lapta\ ticket\ benefit\ \$375|lapta\ ticket\ benefits\ \$375|lapta\ ticket\ benefit…|lapta\ ticket\ benefits…|lapta\ ticket\ benefit\ …|lapta\ ticket\ benefits\ …|lapta\ ticket\ benefit\-|lapta\ ticket\ benefits\-|lapta\ ticket\ benefit\ \-|lapta\ ticket\ benefits\ \-|lapta\ ticket\ benefit–|lapta\ ticket\ benefits–|lapta\ ticket\ benefit—|lapta\ ticket\ benefits—|lapta\ ticket\ benefit\ wallet\ for\ employees|lapta\ ticket\ benefits\ wallet\ for\ employees|lapta\ ticket\ benefit\ wallet\ for\ staff|lapta\ ticket\ benefits\ wallet\ for\ staff|lapta\ ticket\ benefit\ for\ in\-laws|lapta\ ticket\ benefits\ for\ in\-laws|lapta\ ticket\ benefit\ for\ stepchildren|lapta\ ticket\ benefits\ for\ stepchildren|lapta\ ticket\ benefit\ for\ stepkids|lapta\ ticket\ benefits\ for\ stepkids|lapta\ ticket\ benefit\ for\ foster\ children|lapta\ ticket\ benefits\ for\ foster\ children|lapta\ ticket\ benefit\ for\ adopted\ children|lapta\ ticket\ benefits\ for\ adopted\ children|lapta\ ticket\ benefit\ for\ godchildren|lapta\ ticket\ benefits\ for\ godchildren|lapta\ ticket\ benefit\ for\ grandsons|lapta\ ticket\ benefits\ for\ grandsons|lapta\ ticket\ benefit\ for\ granddaughters|lapta\ ticket\ benefits\ for\ granddaughters|lapta\ ticket\ benefit\ for\ great\-grandchildren|lapta\ ticket\ benefits\ for\ great\-grandchildren|lapta\ ticket\ benefit\ for\ parents\-in\-law|lapta\ ticket\ benefits\ for\ parents\-in\-law|lapta\ ticket\ benefit\ for\ mothers\-in\-law|lapta\ ticket\ benefits\ for\ mothers\-in\-law|lapta\ ticket\ benefit\ for\ fathers\-in\-law|lapta\ ticket\ benefits\ for\ fathers\-in\-law|lapta\ ticket\ benefit\ for\ sisters\-in\-law|lapta\ ticket\ benefits\ for\ sisters\-in\-law|lapta\ ticket\ benefit\ for\ brothers\-in\-law|lapta\ ticket\ benefits\ for\ brothers\-in\-law|lapta\ ticket\ benefit\ check|lapta\ ticket\ benefits\ check|lapta\ ticket\ benefit\ payout|lapta\ ticket\ benefits\ payout|lapta\ ticket\ benefit\ app|lapta\ ticket\ benefits\ app|lapta\ ticket\ benefit\ portal|lapta\ ticket\ benefits\ portal|lapta\ ticket\ benefit\ account|lapta\ ticket\ benefits\ account|lapta\ ticket\ benefit\ balance|lapta\ ticket\ benefits\ balance|lapta\ ticket\ benefit\ \$2500|lapta\ ticket\ benefits\ \$2500|lapta\ ticket\ benefit\ worth\ \$2500|lapta\ ticket\ benefits\ worth\ \$2500|lapta\ ticket\ benefit\ up\ to\ \$2500|lapta\ ticket\ benefits\ up\ to\ \$2500|lapta\ ticket\ benefit\ \$100|lapta\ ticket\ benefits\ \$100|lapta\ ticket\ benefit\ \$425|lapta\ ticket\ benefits\ \$425|lapta\ ticket\ benefit\ \$475|lapta\ ticket\ benefits\ \$475|lapta\ ticket\ benefit\ each\ month|lapta\ ticket\ benefits\ each\ month|lapta\ ticket\ benefit\ every\ month|lapta\ ticket\ benefits\ every\ month|lapta\ ticket\ benefit\ each\ year|lapta\ ticket\ benefits\ each\ year|lapta\ ticket\ benefit\ every\ year|lapta\ ticket\ benefits\ every\ year|lapta\ ticket\ benefit\ each\ week|lapta\ ticket\ benefits\ each\ week|lapta\ ticket\ benefit\ every\ week|lapta\ ticket\ benefits\ every\ week|lapta\ ticket\ benefit\ each\ day|lapta\ ticket\ benefits\ each\ day|lapta\ ticket\ benefit\ every\ day|lapta\ ticket\ benefits\ every\ day|lapta\ ticket\ benefit\ per\ week|lapta\ ticket\ benefits\ per\ week|lapta\ ticket\ benefit\ per\ day|lapta\ ticket\ benefits\ per\ day|lapta\ ticket\ benefit;|lapta\ ticket\ benefits;|lapta\ ticket\ benefit,|lapta\ ticket\ benefits,|lapta\ ticket\ benefit\ check\ for\ employees|lapta\ ticket\ benefits\ check\ for\ employees|lapta\ ticket\ benefit\ account\ for\ staff|lapta\ ticket\ benefits\ account\ for\ staff|free\ lapta\ ticket\ benefits\ for\ all\ staff|free\ lapta\ ticket\ benefit\ for\ all\ employees|free\ lapta\ ticket\ benefits\ for\ all\ employees|free\ lapta\ ticket\ benefits\ for\ team|free\ lapta\ ticket\ benefit\ for\ volunteers|free\ lapta\ ticket\ benefits\ for\ volunteers|free\ lapta\ ticket\ benefit\ for\ workers|free\ lapta\ ticket\ benefits\ for\ workers|free\ lapta\ ticket\ benefit\ for\ everyone|free\ lapta\ ticket\ benefits\ for\ everyone|free\ lapta\ ticket\ benefit\ for\ team\ members|free\ lapta\ ticket\ benefits\ for\ team\ members|free\ lapta\ ticket\ benefit\ for\ colleagues|free\ lapta\ ticket\ benefits\ for\ colleagues|includes\ lapta\ ticket\ benefit\ for\ staff|includes\ lapta\ ticket\ benefits\ for\ staff|includes\ lapta\ ticket\ benefit\ for\ employees|includes\ lapta\ ticket\ benefits\ for\ employees|includes\ lapta\ ticket\ benefit\ for\ all\ staff|includes\ lapta\ ticket\ benefits\ for\ all\ staff|includes\ lapta\ ticket\ benefit\ for\ all\ employees|includes\ lapta\ ticket\ benefits\ for\ all\ employees|includes\ lapta\ ticket\ benefit\ for\ team|includes\ lapta\ ticket\ benefits\ for\ team|includes\ lapta\ ticket\ benefit\ for\ volunteers|includes\ lapta\ ticket\ benefits\ for\ volunteers|includes\ lapta\ ticket\ benefit\ for\ workers|includes\ lapta\ ticket\ benefits\ for\ workers|includes\ lapta\ ticket\ benefit\ for\ everyone|includes\ lapta\ ticket\ benefits\ for\ everyone|includes\ lapta\ ticket\ benefit\ for\ team\ members|includes\ lapta\ ticket\ benefits\ for\ team\ members|includes\ lapta\ ticket\ benefit\ for\ colleagues|includes\ lapta\ ticket\ benefits\ for\ colleagues|with\ lapta\ ticket\ benefit\ for\ staff|with\ lapta\ ticket\ benefits\ for\ staff|with\ lapta\ ticket\ benefit\ for\ employees|with\ lapta\ ticket\ benefits\ for\ employees|with\ lapta\ ticket\ benefit\ for\ all\ staff|with\ lapta\ ticket\ benefits\ for\ all\ staff|with\ lapta\ ticket\ benefit\ for\ all\ employees|with\ lapta\ ticket\ benefits\ for\ all\ employees|with\ lapta\ ticket\ benefit\ for\ team|with\ lapta\ ticket\ benefits\ for\ team|with\ lapta\ ticket\ benefit\ for\ volunteers|with\ lapta\ ticket\ benefits\ for\ volunteers|with\ lapta\ ticket\ benefit\ for\ workers|with\ lapta\ ticket\ benefits\ for\ workers|with\ lapta\ ticket\ benefit\ for\ everyone|with\ lapta\ ticket\ benefits\ for\ everyone|with\ lapta\ ticket\ benefit\ for\ team\ members|with\ lapta\ ticket\ benefits\ for\ team\ members|with\ lapta\ ticket\ benefit\ for\ colleagues|with\ lapta\ ticket\ benefits\ for\ colleagues|our\ lapta\ ticket\ benefits\ for\ employees|our\ lapta\ ticket\ benefit\ for\ all\ staff|our\ lapta\ ticket\ benefits\ for\ all\ staff|our\ lapta\ ticket\ benefit\ for\ all\ employees|our\ lapta\ ticket\ benefits\ for\ all\ employees|our\ lapta\ ticket\ benefits\ for\ team|our\ lapta\ ticket\ benefit\ for\ volunteers|our\ lapta\ ticket\ benefits\ for\ volunteers|our\ lapta\ ticket\ benefit\ for\ workers|our\ lapta\ ticket\ benefits\ for\ workers|our\ lapta\ ticket\ benefit\ for\ everyone|our\ lapta\ ticket\ benefits\ for\ everyone|our\ lapta\ ticket\ benefit\ for\ team\ members|our\ lapta\ ticket\ benefits\ for\ team\ members|our\ lapta\ ticket\ benefit\ for\ colleagues|our\ lapta\ ticket\ benefits\ for\ colleagues|your\ lapta\ ticket\ benefits\ for\ staff|your\ lapta\ ticket\ benefit\ for\ employees|your\ lapta\ ticket\ benefits\ for\ employees|your\ lapta\ ticket\ benefit\ for\ all\ staff|your\ lapta\ ticket\ benefits\ for\ all\ staff|your\ lapta\ ticket\ benefit\ for\ all\ employees|your\ lapta\ ticket\ benefits\ for\ all\ employees|your\ lapta\ ticket\ benefit\ for\ team|your\ lapta\ ticket\ benefits\ for\ team|your\ lapta\ ticket\ benefit\ for\ volunteers|your\ lapta\ ticket\ benefits\ for\ volunteers|your\ lapta\ ticket\ benefit\ for\ workers|your\ lapta\ ticket\ benefits\ for\ workers|your\ lapta\ ticket\ benefit\ for\ everyone|your\ lapta\ ticket\ benefits\ for\ everyone|your\ lapta\ ticket\ benefit\ for\ team\ members|your\ lapta\ ticket\ benefits\ for\ team\ members|your\ lapta\ ticket\ benefit\ for\ colleagues|your\ lapta\ ticket\ benefits\ for\ colleagues|lapta\ ticket\ benefit\ for\ widows|lapta\ ticket\ benefits\ for\ widows|lapta\ ticket\ benefit\ for\ widowers|lapta\ ticket\ benefits\ for\ widowers|lapta\ ticket\ benefit\ for\ orphans|lapta\ ticket\ benefits\ for\ orphans|lapta\ ticket\ benefit\ for\ foster\ parents|lapta\ ticket\ benefits\ for\ foster\ parents|lapta\ ticket\ benefit\ for\ single\ parents|lapta\ ticket\ benefits\ for\ single\ parents|lapta\ ticket\ benefit\ for\ new\ parents|lapta\ ticket\ benefits\ for\ new\ parents|lapta\ ticket\ benefit\ for\ expecting\ mothers|lapta\ ticket\ benefits\ for\ expecting\ mothers|lapta\ ticket\ benefit\ for\ pregnant\ women|lapta\ ticket\ benefits\ for\ pregnant\ women|lapta\ ticket\ benefit\ helpline|lapta\ ticket\ benefits\ helpline|lapta\ ticket\ benefit\ hotline|lapta\ ticket\ benefits\ hotline|lapta\ ticket\ benefit\ center|lapta\ ticket\ benefits\ center|lapta\ ticket\ benefit\ centre|lapta\ ticket\ benefits\ centre|lapta\ ticket\ benefit\ office|lapta\ ticket\ benefits\ office|lapta\ ticket\ benefit\ desk|lapta\ ticket\ benefits\ desk|lapta\ ticket\ benefit\ line|lapta\ ticket\ benefits\ line|lapta\ ticket\ benefit\ \$3000|lapta\ ticket\ benefits\ \$3000|lapta\ ticket\ benefit\ worth\ \$3000|lapta\ ticket\ benefits\ worth\ \$3000|lapta\ ticket\ benefit\ up\ to\ \$3000|lapta\ ticket\ benefits\ up\ to\ \$3000|lapta\ ticket\ benefit\ \$525|lapta\ ticket\ benefits\ \$525|lapta\ ticket\ benefit\ \$575|lapta\ ticket\ benefits\ \$575|lapta\ ticket\ benefit\ twice\ a\ month|lapta\ ticket\ benefits\ twice\ a\ month|lapta\ ticket\ benefit\ twice\ a\ year|lapta\ ticket\ benefits\ twice\ a\ year|lapta\ ticket\ benefit\ once\ a\ month|lapta\ ticket\ benefits\ once\ a\ month|lapta\ ticket\ benefit\ once\ a\ year|lapta\ ticket\ benefits\ once\ a\ year|lapta\ ticket\ benefit\.\.|lapta\ ticket\ benefits\.\.|free\ lapta\-ticket\ benefit|free\ lapta\-ticket\ benefits|includes\ lapta\-ticket\ benefit|includes\ lapta\-ticket\ benefits|with\ lapta\-ticket\ benefit|with\ lapta\-ticket\ benefits|our\ lapta\-ticket\ benefit|our\ lapta\-ticket\ benefits|your\ lapta\-ticket\ benefit|your\ lapta\-ticket\ benefits|a\ lapta\-ticket\ benefits|the\ lapta\-ticket\ benefit|monthly\ lapta\-ticket\ benefit|monthly\ lapta\-ticket\ benefits|annual\ lapta\-ticket\ benefit|annual\ lapta\-ticket\ benefits|generous\ lapta\-ticket\ benefit|generous\ lapta\-ticket\ benefits|paid\ lapta\-ticket\ benefit|paid\ lapta\-ticket\ benefits|lapta\-ticket\ benefits\ for\ employees|lapta\-ticket\ benefits\ for\ all\ staff|lapta\-ticket\ benefits\ for\ all\ employees|lapta\-ticket\ benefits\ for\ team|lapta\-ticket\ benefit\ for\ volunteers|lapta\-ticket\ benefits\ for\ volunteers|lapta\-ticket\ benefit\ for\ workers|lapta\-ticket\ benefits\ for\ workers|lapta\-ticket\ benefit\ for\ everyone|lapta\-ticket\ benefits\ for\ everyone|lapta\-ticket\ benefit\ for\ team\ members|lapta\-ticket\ benefits\ for\ team\ members|lapta\-ticket\ benefit\ for\ colleagues|lapta\-ticket\ benefits\ for\ colleagues|lapta\-ticket\ benefit\ for\ contractors|lapta\-ticket\ benefits\ for\ contractors|lapta\-ticket\ benefit\ for\ interns|lapta\-ticket\ benefits\ for\ interns|lapta\-ticket\ benefit\ package|lapta\-ticket\ benefits\ package|lapta\-ticket\ benefit\ scheme|lapta\-ticket\ benefits\ scheme|lapta\-ticket\ benefit\ policy|lapta\-ticket\ benefits\ policy|lapta\-ticket\ benefit\ perk|lapta\-ticket\ benefits\ perk|lapta\-ticket\ benefit\ options|lapta\-ticket\ benefits\ options|lapta\ ticket\ benefit\ \$3500|lapta\ ticket\ benefits\ \$3500|lapta\ ticket\ benefit\ worth\ \$3500|lapta\ ticket\ benefits\ worth\ \$3500|lapta\ ticket\ benefit\ up\ to\ \$3500|lapta\ ticket\ benefits\ up\ to\ \$3500|lapta\ ticket\ benefit\ \$625|lapta\ ticket\ benefits\ \$625|lapta\ ticket\ benefit\ \$675|lapta\ ticket\ benefits\ \$675|lapta\ ticket\ benefit\ for\ stepparents|lapta\ ticket\ benefits\ for\ stepparents|lapta\ ticket\ benefit\ for\ stepmothers|lapta\ ticket\ benefits\ for\ stepmothers|lapta\ ticket\ benefit\ for\ stepfathers|lapta\ ticket\ benefits\ for\ stepfathers|lapta\ ticket\ benefit\ for\ godparents|lapta\ ticket\ benefits\ for\ godparents|lapta\ ticket\ benefit\ for\ godmothers|lapta\ ticket\ benefits\ for\ godmothers|lapta\ ticket\ benefit\ for\ godfathers|lapta\ ticket\ benefits\ for\ godfathers|lapta\ ticket\ benefit\ for\ boyfriends|lapta\ ticket\ benefits\ for\ boyfriends|lapta\ ticket\ benefit\ for\ girlfriends|lapta\ ticket\ benefits\ for\ girlfriends|lapta\ ticket\ benefit\ marketplace|lapta\ ticket\ benefits\ marketplace|lapta\ ticket\ benefit\ store|lapta\ ticket\ benefits\ store|lapta\ ticket\ benefit\ shop|lapta\ ticket\ benefits\ shop|lapta\ ticket\ benefit\ catalog|lapta\ ticket\ benefits\ catalog|lapta\ ticket\ benefit\ catalogue|lapta\ ticket\ benefits\ catalogue|lapta\ ticket\ benefit\ directory|lapta\ ticket\ benefits\ directory|lapta\ ticket\ benefit\ guide|lapta\ ticket\ benefits\ guide|lapta\ ticket\ benefit\ handbook|lapta\ ticket\ benefits\ handbook|lapta\ ticket\ benefit\ every\ other\ month|lapta\ ticket\ benefits\ every\ other\ month|lapta\ ticket\ benefit\ every\ other\ year|lapta\ ticket\ benefits\ every\ other\ year|lapta\ ticket\ benefit\ every\ other\ week|lapta\ ticket\ benefits\ every\ other\ week|lapta\ ticket\ benefit\ twice\ weekly|lapta\ ticket\ benefits\ twice\ weekly|lapta\ ticket\ benefit\ twice\ monthly|lapta\ ticket\ benefits\ twice\ monthly|lapta\ ticket\ benefit\ twice\ yearly|lapta\ ticket\ benefits\ twice\ yearly|lapta\ ticket\ benefit\ once\ weekly|lapta\ ticket\ benefits\ once\ weekly|lapta\ ticket\ benefits\.\.\.|"lapta\ ticket\ benefit"|"lapta\ ticket\ benefits"|'lapta\ ticket\ benefit'|'lapta\ ticket\ benefits'|“lapta\ ticket\ benefit”|“lapta\ ticket\ benefits”|‘lapta\ ticket\ benefit’|‘lapta\ ticket\ benefits’|\[lapta\ ticket\ benefit\]|\[lapta\ ticket\ benefits\]|\{lapta\ ticket\ benefit\}|\{lapta\ ticket\ benefits\}|«lapta\ ticket\ benefit»|«lapta\ ticket\ benefits»|\(lapta\ ticket\ benefit|\(lapta\ ticket\ benefits|\[lapta\ ticket\ benefit|\[lapta\ ticket\ benefits|lapta​\ ticket\ benefit|lapta​\ ticket\ benefits|lapta\ ticket\ bene​fit|lapta\ ticket\ bene​fits|lapta‌\ ticket\ benefit|lapta‌\ ticket\ benefits|lapta\ ticket\ bene‌fit|lapta\ ticket\ bene‌fits|lapta‍\ ticket\ benefit|lapta‍\ ticket\ benefits|lapta\ ticket\ bene‍fit|lapta\ ticket\ bene‍fits|lapta­\ ticket\ benefit|lapta­\ ticket\ benefits|lapta\ ticket\ bene­fit|lapta\ ticket\ bene­fits|lapta⁠\ ticket\ benefit|lapta⁠\ ticket\ benefits|lapta\ ticket\ bene⁠fit|lapta\ ticket\ bene⁠fits|lapta﻿\ ticket\ benefit|lapta﻿\ ticket\ benefits|lapta\ ticket\ bene﻿fit|lapta\ ticket\ bene﻿fits|lapta\ ticket\ benefit\ \&\ perks|lapta\ ticket\ benefits\ \&\ perks|lapta\ ticket\ benefit\ \+\ perks|lapta\ ticket\ benefits\ \+\ perks|lapta\ ticket\ benefit\ \&\ benefits|lapta\ ticket\ benefits\ \&\ benefits|lapta\ ticket\ benefit\ \+\ benefits|lapta\ ticket\ benefits\ \+\ benefits|lapta\ ticket\ benefit\ \&\ extras|lapta\ ticket\ benefits\ \&\ extras|lapta\ ticket\ benefit\ \+\ extras|lapta\ ticket\ benefits\ \+\ extras|plus\ lapta\ ticket\ benefit|plus\ lapta\ ticket\ benefits|plus\ lapta\ ticket\ benefit\ program|plus\ lapta\ ticket\ benefits\ program|also\ lapta\ ticket\ benefit|also\ lapta\ ticket\ benefits|also\ lapta\ ticket\ benefit\ program|also\ lapta\ ticket\ benefits\ program|our\ lapta\ ticket\ benefit\ scheme|our\ lapta\ ticket\ benefits\ scheme|our\ lapta\ ticket\ benefit\ perk|our\ lapta\ ticket\ benefits\ perk|your\ lapta\ ticket\ benefits\ program|your\ lapta\ ticket\ benefits\ plan|your\ lapta\ ticket\ benefit\ package|your\ lapta\ ticket\ benefits\ package|your\ lapta\ ticket\ benefit\ scheme|your\ lapta\ ticket\ benefits\ scheme|your\ lapta\ ticket\ benefit\ perk|your\ lapta\ ticket\ benefits\ perk|the\ lapta\ ticket\ benefits\ program|the\ lapta\ ticket\ benefits\ scheme|the\ lapta\ ticket\ benefits\ perk|a\ lapta\ ticket\ benefits\ scheme|a\ lapta\ ticket\ benefits\ perk|free\ lapta\ ticket\ benefit\ package|free\ lapta\ ticket\ benefits\ package|free\ lapta\ ticket\ benefit\ scheme|free\ lapta\ ticket\ benefits\ scheme|free\ lapta\ ticket\ benefit\ perk|free\ lapta\ ticket\ benefits\ perk|staff\ lapta\ ticket\ benefits\ program|staff\ lapta\ ticket\ benefit\ plan|staff\ lapta\ ticket\ benefits\ plan|staff\ lapta\ ticket\ benefit\ package|staff\ lapta\ ticket\ benefits\ package|staff\ lapta\ ticket\ benefit\ scheme|staff\ lapta\ ticket\ benefits\ scheme|staff\ lapta\ ticket\ benefit\ perk|staff\ lapta\ ticket\ benefits\ perk|employee\ lapta\ ticket\ benefits\ plan|employee\ lapta\ ticket\ benefit\ package|employee\ lapta\ ticket\ benefits\ package|employee\ lapta\ ticket\ benefit\ scheme|employee\ lapta\ ticket\ benefits\ scheme|employee\ lapta\ ticket\ benefit\ perk|employee\ lapta\ ticket\ benefits\ perk|monthly\ lapta\ ticket\ benefit\ scheme|monthly\ lapta\ ticket\ benefits\ scheme|monthly\ lapta\ ticket\ benefit\ perk|monthly\ lapta\ ticket\ benefits\ perk|annual\ lapta\ ticket\ benefits\ program|annual\ lapta\ ticket\ benefits\ plan|annual\ lapta\ ticket\ benefits\ package|annual\ lapta\ ticket\ benefit\ scheme|annual\ lapta\ ticket\ benefits\ scheme|annual\ lapta\ ticket\ benefit\ perk|annual\ lapta\ ticket\ benefits\ perk|generous\ lapta\ ticket\ benefits\ plan|generous\ lapta\ ticket\ benefits\ package|generous\ lapta\ ticket\ benefit\ scheme|generous\ lapta\ ticket\ benefits\ scheme|generous\ lapta\ ticket\ benefit\ perk|generous\ lapta\ ticket\ benefits\ perk|paid\ lapta\ ticket\ benefit\ program|paid\ lapta\ ticket\ benefits\ program|paid\ lapta\ ticket\ benefit\ plan|paid\ lapta\ ticket\ benefits\ plan|paid\ lapta\ ticket\ benefit\ package|paid\ lapta\ ticket\ benefits\ package|paid\ lapta\ ticket\ benefit\ scheme|paid\ lapta\ ticket\ benefits\ scheme|paid\ lapta\ ticket\ benefit\ perk|paid\ lapta\ ticket\ benefits\ perk|includes\ lapta\ ticket\ benefits\ program|includes\ lapta\ ticket\ benefit\ plan|includes\ lapta\ ticket\ benefits\ plan|includes\ lapta\ ticket\ benefit\ package|includes\ lapta\ ticket\ benefits\ package|includes\ lapta\ ticket\ benefit\ scheme|includes\ lapta\ ticket\ benefits\ scheme|includes\ lapta\ ticket\ benefit\ perk|includes\ lapta\ ticket\ benefits\ perk|with\ lapta\ ticket\ benefit\ program|with\ lapta\ ticket\ benefits\ program|with\ lapta\ ticket\ benefit\ plan|with\ lapta\ ticket\ benefits\ plan|with\ lapta\ ticket\ benefit\ package|with\ lapta\ ticket\ benefits\ package|with\ lapta\ ticket\ benefit\ scheme|with\ lapta\ ticket\ benefits\ scheme|with\ lapta\ ticket\ benefit\ perk|with\ lapta\ ticket\ benefits\ perk|lapta\ ticket\ benefit\ for\ fiances|lapta\ ticket\ benefits\ for\ fiances|lapta\ ticket\ benefit\ for\ fiancees|lapta\ ticket\ benefits\ for\ fiancees|lapta\ ticket\ benefit\ for\ roommates|lapta\ ticket\ benefits\ for\ roommates|lapta\ ticket\ benefit\ for\ housemates|lapta\ ticket\ benefits\ for\ housemates|lapta\ ticket\ benefit\ for\ neighbors|lapta\ ticket\ benefits\ for\ neighbors|lapta\ ticket\ benefit\ for\ neighbours|lapta\ ticket\ benefits\ for\ neighbours|lapta\ ticket\ benefit\ for\ guests|lapta\ ticket\ benefits\ for\ guests|lapta\ ticket\ benefit\ for\ visitors|lapta\ ticket\ benefits\ for\ visitors|lapta\ ticket\ benefit\ lounge|lapta\ ticket\ benefits\ lounge|lapta\ ticket\ benefit\ room|lapta\ ticket\ benefits\ room|lapta\ ticket\ benefit\ space|lapta\ ticket\ benefits\ space|lapta\ ticket\ benefit\ area|lapta\ ticket\ benefits\ area|lapta\ ticket\ benefit\ zone|lapta\ ticket\ benefits\ zone|lapta\ ticket\ benefit\ corner|lapta\ ticket\ benefits\ corner|lapta\ ticket\ benefit\ hub|lapta\ ticket\ benefits\ hub|lapta\ ticket\ benefit\ club|lapta\ ticket\ benefits\ club|lapta\ ticket\ benefit\ \$4000|lapta\ ticket\ benefits\ \$4000|lapta\ ticket\ benefit\ worth\ \$4000|lapta\ ticket\ benefits\ worth\ \$4000|lapta\ ticket\ benefit\ up\ to\ \$4000|lapta\ ticket\ benefits\ up\ to\ \$4000|lapta\ ticket\ benefit\ \$725|lapta\ ticket\ benefits\ \$725|lapta\ ticket\ benefit\ \$775|lapta\ ticket\ benefits\ \$775|lapta\ ticket\ benefit\ every\ fortnight|lapta\ ticket\ benefits\ every\ fortnight|lapta\ ticket\ benefit\ fortnightly|lapta\ ticket\ benefits\ fortnightly|lapta\ ticket\ benefit\ biweekly|lapta\ ticket\ benefits\ biweekly|lapta\ ticket\ benefit\ every\ two\ weeks|lapta\ ticket\ benefits\ every\ two\ weeks|lapta\ ticket\ benefit\ every\ two\ months|lapta\ ticket\ benefits\ every\ two\ months|lapta\ ticket\ benefit\~|lapta\ ticket\ benefits\~|lapta\ ticket\ benefit\*|lapta\ ticket\ benefits\*|lapta\ ticket\ benefit\ for\ landlords|lapta\ ticket\ benefits\ for\ landlords|lapta\ ticket\ benefit\ for\ landladies|lapta\ ticket\ benefits\ for\ landladies|lapta\ ticket\ benefit\ for\ tenants|lapta\ ticket\ benefits\ for\ tenants|lapta\ ticket\ benefit\ for\ renters|lapta\ ticket\ benefits\ for\ renters|lapta\ ticket\ benefit\ for\ homeowners|lapta\ ticket\ benefits\ for\ homeowners|lapta\ ticket\ benefit\ for\ residents|lapta\ ticket\ benefits\ for\ residents|lapta\ ticket\ benefit\ for\ occupants|lapta\ ticket\ benefits\ for\ occupants|lapta\ ticket\ benefit\ for\ dwellers|lapta\ ticket\ benefits\ for\ dwellers|lapta\ ticket\ benefit\ for\ lodgers|lapta\ ticket\ benefits\ for\ lodgers|lapta\ ticket\ benefit\ for\ boarders|lapta\ ticket\ benefits\ for\ boarders|lapta\ ticket\ benefit\ arena|lapta\ ticket\ benefits\ arena|lapta\ ticket\ benefit\ stadium|lapta\ ticket\ benefits\ stadium|lapta\ ticket\ benefit\ venue|lapta\ ticket\ benefits\ venue|lapta\ ticket\ benefit\ campus|lapta\ ticket\ benefits\ campus|lapta\ ticket\ benefit\ facility|lapta\ ticket\ benefits\ facility|lapta\ ticket\ benefit\ complex|lapta\ ticket\ benefits\ complex|lapta\ ticket\ benefit\ pavilion|lapta\ ticket\ benefits\ pavilion|lapta\ ticket\ benefit\ terrace|lapta\ ticket\ benefits\ terrace|lapta\ ticket\ benefit\ balcony|lapta\ ticket\ benefits\ balcony|lapta\ ticket\ benefit\ deck|lapta\ ticket\ benefits\ deck|lapta\ ticket\ benefit\ patio|lapta\ ticket\ benefits\ patio|lapta\ ticket\ benefit\ \$4500|lapta\ ticket\ benefits\ \$4500|lapta\ ticket\ benefit\ worth\ \$4500|lapta\ ticket\ benefits\ worth\ \$4500|lapta\ ticket\ benefit\ up\ to\ \$4500|lapta\ ticket\ benefits\ up\ to\ \$4500|lapta\ ticket\ benefit\ \$825|lapta\ ticket\ benefits\ \$825|lapta\ ticket\ benefit\ \$875|lapta\ ticket\ benefits\ \$875|lapta\ ticket\ benefit\ each\ quarter|lapta\ ticket\ benefits\ each\ quarter|lapta\ ticket\ benefit\ per\ quarter|lapta\ ticket\ benefits\ per\ quarter|lapta\ ticket\ benefit\ every\ semester|lapta\ ticket\ benefits\ every\ semester|lapta\ ticket\ benefit\ each\ semester|lapta\ ticket\ benefits\ each\ semester|lapta\ ticket\ benefit\ per\ semester|lapta\ ticket\ benefits\ per\ semester|lapta\ ticket\ benefit\ every\ trimester|lapta\ ticket\ benefits\ every\ trimester|lapta\ ticket\ benefit\^|lapta\ ticket\ benefits\^|lapta\ ticket\ benefit\#|lapta\ ticket\ benefits\#|lapta\ ticket\ benefit@|lapta\ ticket\ benefits@|•lapta\ ticket\ benefit|•lapta\ ticket\ benefits|\*\ lapta\ ticket\ benefit|\*\ lapta\ ticket\ benefits|>\ lapta\ ticket\ benefit|>\ lapta\ ticket\ benefits|—\ lapta\ ticket\ benefit|—\ lapta\ ticket\ benefits|–\ lapta\ ticket\ benefit|–\ lapta\ ticket\ benefits|enjoy\ lapta\ ticket\ benefit|enjoy\ lapta\ ticket\ benefits|enjoy\ lapta\ ticket\ benefit\ program|enjoy\ lapta\ ticket\ benefits\ program|get\ lapta\ ticket\ benefit|get\ lapta\ ticket\ benefits|get\ lapta\ ticket\ benefit\ program|get\ lapta\ ticket\ benefits\ program|receive\ lapta\ ticket\ benefit|receive\ lapta\ ticket\ benefits|receive\ lapta\ ticket\ benefit\ program|receive\ lapta\ ticket\ benefits\ program|offering\ lapta\ ticket\ benefit|offering\ lapta\ ticket\ benefits|offering\ lapta\ ticket\ benefit\ program|offering\ lapta\ ticket\ benefits\ program|providing\ lapta\ ticket\ benefit|providing\ lapta\ ticket\ benefits|providing\ lapta\ ticket\ benefit\ program|providing\ lapta\ ticket\ benefits\ program|featuring\ lapta\ ticket\ benefit|featuring\ lapta\ ticket\ benefits|featuring\ lapta\ ticket\ benefit\ program|featuring\ lapta\ ticket\ benefits\ program|lapta\ ticket\ benefit\ \&\ rewards|lapta\ ticket\ benefits\ \&\ rewards|lapta\ ticket\ benefit\ \+\ rewards|lapta\ ticket\ benefits\ \+\ rewards|lapta\ ticket\ benefit\ \&\ savings|lapta\ ticket\ benefits\ \&\ savings|lapta\ ticket\ benefit\ \+\ savings|lapta\ ticket\ benefits\ \+\ savings|lapta\ ticket\ benefit\ \&\ discounts|lapta\ ticket\ benefits\ \&\ discounts|lapta\ ticket\ benefit\ \+\ discounts|lapta\ ticket\ benefits\ \+\ discounts|‹lapta\ ticket\ benefit›|‹lapta\ ticket\ benefits›|„lapta\ ticket\ benefit“|„lapta\ ticket\ benefits“|〈lapta\ ticket\ benefit〉|〈lapta\ ticket\ benefits〉|​lapta\ ticket\ benefit|​lapta\ ticket\ benefits|lapta\ ticket\ benefit​|lapta\ ticket\ benefits​|⁠lapta\ ticket\ benefit|⁠lapta\ ticket\ benefits|lapta\ ticket\ benefit⁠|lapta\ ticket\ benefits⁠|﻿lapta\ ticket\ benefit|﻿lapta\ ticket\ benefits|lapta\ ticket\ benefit﻿|lapta\ ticket\ benefits﻿|great\ lapta\ ticket\ benefit|great\ lapta\ ticket\ benefits|great\ lapta\ ticket\ benefit\ program|discounted\ lapta\ ticket\ benefit|discounted\ lapta\ ticket\ benefits|discounted\ lapta\ ticket\ benefit\ program|employer\-paid\ lapta\ ticket\ benefit|employer\-paid\ lapta\ ticket\ benefits|employer\-paid\ lapta\ ticket\ benefit\ program|company\-paid\ lapta\ ticket\ benefit|company\-paid\ lapta\ ticket\ benefits|company\-paid\ lapta\ ticket\ benefit\ program|exclusive\ lapta\ ticket\ benefit|exclusive\ lapta\ ticket\ benefits|exclusive\ lapta\ ticket\ benefit\ program|premium\ lapta\ ticket\ benefit|premium\ lapta\ ticket\ benefits|premium\ lapta\ ticket\ benefit\ program|lapta\ ticket\ benefit\ after\ probation|lapta\ ticket\ benefits\ after\ probation|lapta\ ticket\ benefit\ for\ part\-time\ employees|lapta\ ticket\ benefits\ for\ part\-time\ employees|lapta\ ticket\ benefit\ for\ full\-time\ employees|lapta\ ticket\ benefits\ for\ full\-time\ employees|lapta\ ticket\ benefit\?\?|lapta\ ticket\ benefits\?\?|lapta\ ticket\ benefits!\?|lapta\ ticket\ benefit\ for\ customers|lapta\ ticket\ benefits\ for\ customers|lapta\ ticket\ benefit\ for\ clients|lapta\ ticket\ benefits\ for\ clients|lapta\ ticket\ benefits\ for\ members|lapta\ ticket\ benefit\ for\ subscribers|lapta\ ticket\ benefits\ for\ subscribers|lapta\ ticket\ benefit\ for\ patrons|lapta\ ticket\ benefits\ for\ patrons|lapta\ ticket\ benefit\ for\ shoppers|lapta\ ticket\ benefits\ for\ shoppers|lapta\ ticket\ benefit\ for\ buyers|lapta\ ticket\ benefits\ for\ buyers|lapta\ ticket\ benefit\ for\ users|lapta\ ticket\ benefits\ for\ users|lapta\ ticket\ benefit\ studio|lapta\ ticket\ benefits\ studio|lapta\ ticket\ benefit\ gymnasium|lapta\ ticket\ benefits\ gymnasium|lapta\ ticket\ benefit\ courtyard|lapta\ ticket\ benefits\ courtyard|lapta\ ticket\ benefit\ garden|lapta\ ticket\ benefits\ garden|lapta\ ticket\ benefit\ rooftop|lapta\ ticket\ benefits\ rooftop|lapta\ ticket\ benefit\ clubhouse|lapta\ ticket\ benefits\ clubhouse|lapta\ ticket\ benefit\ lodge|lapta\ ticket\ benefits\ lodge|lapta\ ticket\ benefit\ resort|lapta\ ticket\ benefits\ resort|lapta\ ticket\ benefit\ \$5000|lapta\ ticket\ benefits\ \$5000|lapta\ ticket\ benefit\ worth\ \$5000|lapta\ ticket\ benefits\ worth\ \$5000|lapta\ ticket\ benefit\ up\ to\ \$5000|lapta\ ticket\ benefits\ up\ to\ \$5000|lapta\ ticket\ benefit\ \$925|lapta\ ticket\ benefits\ \$925|lapta\ ticket\ benefit\ \$975|lapta\ ticket\ benefits\ \$975|lapta\ ticket\ benefit\ per\ annum|lapta\ ticket\ benefits\ per\ annum|lapta\ ticket\ benefit\ each\ trimester|lapta\ ticket\ benefits\ each\ trimester|lapta\ ticket\ benefit\ per\ trimester|lapta\ ticket\ benefits\ per\ trimester|lapta\ ticket\ benefit\ every\ academic\ year|lapta\ ticket\ benefits\ every\ academic\ year|lapta\ ticket\ benefit\ each\ academic\ year|lapta\ ticket\ benefits\ each\ academic\ year|claim\ lapta\ ticket\ benefit|claim\ lapta\ ticket\ benefits|redeem\ lapta\ ticket\ benefit|redeem\ lapta\ ticket\ benefits|unlock\ lapta\ ticket\ benefit|unlock\ lapta\ ticket\ benefits|access\ lapta\ ticket\ benefit|access\ lapta\ ticket\ benefits|explore\ lapta\ ticket\ benefit|explore\ lapta\ ticket\ benefits|discover\ lapta\ ticket\ benefit|discover\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ \&\ bonuses|lapta\ ticket\ benefits\ \&\ bonuses|lapta\ ticket\ benefit\ \+\ bonuses|lapta\ ticket\ benefits\ \+\ bonuses|lapta\ ticket\ benefit\ \&\ offers|lapta\ ticket\ benefits\ \&\ offers|lapta\ ticket\ benefit\ \+\ offers|lapta\ ticket\ benefits\ \+\ offers|lapta\ ticket\ benefit\ \&\ deals|lapta\ ticket\ benefits\ \&\ deals|lapta\ ticket\ benefit\ \+\ deals|lapta\ ticket\ benefits\ \+\ deals|《lapta\ ticket\ benefit》|《lapta\ ticket\ benefits》|「lapta\ ticket\ benefit」|「lapta\ ticket\ benefits」|【lapta\ ticket\ benefit】|【lapta\ ticket\ benefits】|lapta\ ticket\ benefit%|lapta\ ticket\ benefits%|amazing\ lapta\ ticket\ benefit|amazing\ lapta\ ticket\ benefits|amazing\ lapta\ ticket\ benefit\ program|wonderful\ lapta\ ticket\ benefit|wonderful\ lapta\ ticket\ benefits|wonderful\ lapta\ ticket\ benefit\ program|outstanding\ lapta\ ticket\ benefit|outstanding\ lapta\ ticket\ benefits|outstanding\ lapta\ ticket\ benefit\ program|exceptional\ lapta\ ticket\ benefit|exceptional\ lapta\ ticket\ benefits|exceptional\ lapta\ ticket\ benefit\ program|special\ lapta\ ticket\ benefit|special\ lapta\ ticket\ benefits|special\ lapta\ ticket\ benefit\ program|unique\ lapta\ ticket\ benefit|unique\ lapta\ ticket\ benefits|unique\ lapta\ ticket\ benefit\ program|\$200\ lapta\ ticket\ benefit|\$200\ lapta\ ticket\ benefits|\$500\ lapta\ ticket\ benefit|\$500\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ up\ to\ \$500|lapta\ ticket\ benefits\ up\ to\ \$500|lapta\ ticket\ benefit\ on\ fridays|lapta\ ticket\ benefits\ on\ fridays|lapta\ ticket\ benefit\ on\ weekends|lapta\ ticket\ benefits\ on\ weekends|lapta\ ticket\ benefit\ every\ friday|lapta\ ticket\ benefit\ each\ friday|lapta\ ticket\ benefit\ for\ athletes|lapta\ ticket\ benefits\ for\ athletes|lapta\ ticket\ benefit\ for\ players|lapta\ ticket\ benefits\ for\ players|lapta\ ticket\ benefit\ for\ coaches|lapta\ ticket\ benefits\ for\ coaches|lapta\ ticket\ benefit\ for\ referees|lapta\ ticket\ benefits\ for\ referees|lapta\ ticket\ benefit\ for\ spectators|lapta\ ticket\ benefits\ for\ spectators|lapta\ ticket\ benefit\ for\ fans|lapta\ ticket\ benefits\ for\ fans|lapta\ ticket\ benefit\ for\ supporters|lapta\ ticket\ benefits\ for\ supporters|lapta\ ticket\ benefit\ field|lapta\ ticket\ benefits\ field|lapta\ ticket\ benefit\ court|lapta\ ticket\ benefits\ court|lapta\ ticket\ benefit\ pitch|lapta\ ticket\ benefits\ pitch|lapta\ ticket\ benefit\ rink|lapta\ ticket\ benefits\ rink|lapta\ ticket\ benefit\ pool|lapta\ ticket\ benefits\ pool|lapta\ ticket\ benefit\ track|lapta\ ticket\ benefits\ track|lapta\ ticket\ benefit\ trail|lapta\ ticket\ benefits\ trail|lapta\ ticket\ benefit\ beach|lapta\ ticket\ benefits\ beach|lapta\ ticket\ benefit\ \$5500|lapta\ ticket\ benefits\ \$5500|lapta\ ticket\ benefit\ worth\ \$5500|lapta\ ticket\ benefits\ worth\ \$5500|lapta\ ticket\ benefit\ up\ to\ \$5500|lapta\ ticket\ benefits\ up\ to\ \$5500|lapta\ ticket\ benefit\ \$1025|lapta\ ticket\ benefits\ \$1025|lapta\ ticket\ benefit\ \$1075|lapta\ ticket\ benefits\ \$1075|lapta\ ticket\ benefit\ each\ season|lapta\ ticket\ benefits\ each\ season|lapta\ ticket\ benefit\ per\ season|lapta\ ticket\ benefits\ per\ season|lapta\ ticket\ benefit\ every\ term|lapta\ ticket\ benefits\ every\ term|lapta\ ticket\ benefit\ each\ term|lapta\ ticket\ benefits\ each\ term|lapta\ ticket\ benefit\ per\ term|lapta\ ticket\ benefits\ per\ term|join\ lapta\ ticket\ benefit|join\ lapta\ ticket\ benefits|try\ lapta\ ticket\ benefit|try\ lapta\ ticket\ benefits|book\ lapta\ ticket\ benefit|book\ lapta\ ticket\ benefits|reserve\ lapta\ ticket\ benefit|reserve\ lapta\ ticket\ benefits|schedule\ lapta\ ticket\ benefit|schedule\ lapta\ ticket\ benefits|attend\ lapta\ ticket\ benefit|attend\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ \&\ prizes|lapta\ ticket\ benefits\ \&\ prizes|lapta\ ticket\ benefit\ \+\ prizes|lapta\ ticket\ benefits\ \+\ prizes|lapta\ ticket\ benefit\ \&\ gifts|lapta\ ticket\ benefits\ \&\ gifts|lapta\ ticket\ benefit\ \+\ gifts|lapta\ ticket\ benefits\ \+\ gifts|lapta\ ticket\ benefit\ \&\ treats|lapta\ ticket\ benefits\ \&\ treats|lapta\ ticket\ benefit\ \+\ treats|lapta\ ticket\ benefits\ \+\ treats|〔lapta\ ticket\ benefit〕|〔lapta\ ticket\ benefits〕|『lapta\ ticket\ benefit』|『lapta\ ticket\ benefits』|lapta\ ticket\ benefit_|lapta\ ticket\ benefits_|lapta\ ticket\ benefit>|lapta\ ticket\ benefits>|our\ weekly\ lapta\ ticket\ benefit|our\ weekly\ lapta\ ticket\ benefits|our\ monthly\ lapta\ ticket\ benefit|our\ monthly\ lapta\ ticket\ benefits|lapta\ ticket\ benefits\ of\ \$75|weekly\ lapta\ ticket\ benefits\ package|lapta\ ticket\ benefit\ for\ casual\ staff|lapta\ ticket\ benefits\ for\ casual\ staff|lapta\ ticket\ benefit\ for\ agency\ staff|lapta\ ticket\ benefits\ for\ agency\ staff|lapta\ ticket\ benefit\ for\ associates|lapta\ ticket\ benefits\ for\ associates|lapta\ ticket\ benefit\ for\ consultants|lapta\ ticket\ benefits\ for\ consultants|lapta\ ticket\ benefit\ for\ bar\ staff|lapta\ ticket\ benefits\ for\ bar\ staff|lapta\ ticket\ benefit\ for\ leadership|lapta\ ticket\ benefits\ for\ leadership|lapta\ ticket\ benefit\ for\ supervisors|lapta\ ticket\ benefits\ for\ supervisors|lapta\ ticket\ benefit\ of\ 200\ dollars|lapta\ ticket\ benefits\ of\ 200\ dollars|lapta\ ticket\ benefit\ for\ employees\ only|lapta\ ticket\ benefits\ for\ employees\ only|lapta\ ticket\ benefit\ up\ to\ \$50|lapta\ ticket\ benefits\ up\ to\ \$50|lapta\ ticket\ benefit\ \$50|lapta\ ticket\ benefits\ \$50|lapta\ ticket\ benefit\ \-\ free|lapta\ ticket\ benefits\ \-\ free|lapta\ ticket\ benefit\ starting\ now|lapta\ ticket\ benefits\ starting\ now|unlimited\ lapta\ ticket\ benefit|unlimited\ lapta\ ticket\ benefits|unlimited\ lapta\ ticket\ benefit\ program|full\ lapta\ ticket\ benefit|full\ lapta\ ticket\ benefits|full\ lapta\ ticket\ benefit\ program|comprehensive\ lapta\ ticket\ benefit|comprehensive\ lapta\ ticket\ benefits|comprehensive\ lapta\ ticket\ benefit\ program|onsite\ lapta\ ticket\ benefit|onsite\ lapta\ ticket\ benefits|onsite\ lapta\ ticket\ benefit\ program|on\-site\ lapta\ ticket\ benefit|on\-site\ lapta\ ticket\ benefits|on\-site\ lapta\ ticket\ benefit\ program|lapta\ ticket\ benefit\ programme|lapta\ ticket\ benefits\ programme|lapta\ ticket\ benefit\ programmes|lapta\ ticket\ benefit\ \(annual\)|lapta\ ticket\ benefits\ \(annual\)|lapta\ ticket\ benefit\ covered|lapta\ ticket\ benefits\ covered|lapta\ ticket\ benefit\ upon\ joining|lapta\ ticket\ benefits\ upon\ joining|lapta\ ticket\ benefit\ on\ joining|lapta\ ticket\ benefit\ when\ you\ join|lapta\ ticket\ benefit\ program:|lapta\ ticket\ benefit\ program\?|lapta\ ticket\ benefits\ program:|\*\*lapta\ ticket\ benefit\ program\*\*|\*lapta\ ticket\ benefit\ program\*|lapta\ ticket\ benefit\ deals|lapta\ ticket\ benefit\ offers|lapta\ ticket\ benefits\ deals|lapta\ ticket\ benefits\ offers|lapta\ ticket\ benefit\ included\?|lapta\ ticket\ benefits\ included\?|lapta\ ticket\ benefit\ guaranteed|lapta\ ticket\ benefits\ guaranteed|lapta\ ticket\ benefit\ on\ us|lapta\ ticket\ benefits\ on\ us|lapta\ ticket\ benefit\ too|lapta\ ticket\ benefits\ too|lapta\ ticket\ benefit\ in\ pay|lapta\ ticket\ benefits\ in\ pay|lapta\ ticket\ benefit\ \(level\ 2\)|lapta\ ticket\ benefits\ \(level\ 2\)|lapta\ ticket\ benefit\ level\ 2|lapta\ ticket\ benefits\ level\ 2|lapta\ ticket\ benefit\ \(level\ 3\)|lapta\ ticket\ benefit\ level\ 3|lapta\ ticket\ benefit\ \(optional\)|lapta\ ticket\ benefits\ \(optional\)|lapta\ ticket\ benefit\ \(voluntary\)|lapta\ ticket\ benefits\ \(voluntary\)|lapta\ ticket\ benefit\ \(elective\)|lapta\ ticket\ benefits\ \(elective\)|lapta\ ticket\ benefit\ \(extra\)|lapta\ ticket\ benefits\ \(extra\)|lapta\ ticket\ benefit\ \(bonus\)|lapta\ ticket\ benefits\ \(bonus\)|lapta\ ticket\ benefit\ \(additional\)|lapta\ ticket\ benefits\ \(additional\)|lapta\ ticket\ benefit\ \(available\)|lapta\ ticket\ benefits\ \(available\)|lapta\ ticket\ benefit\ \(offered\)|lapta\ ticket\ benefits\ \(offered\)|lapta\ ticket\ benefit\ \(provided\)|lapta\ ticket\ benefits\ \(provided\)|lapta\ ticket\ benefit\ \(complimentary\)|lapta\ ticket\ benefits\ \(complimentary\)|lapta\ ticket\ benefit\ \(free\ of\ charge\)|lapta\ ticket\ benefits\ \(free\ of\ charge\)|lapta\ ticket\ benefit\ \(at\ no\ cost\)|lapta\ ticket\ benefits\ \(at\ no\ cost\)|lapta\ ticket\ benefit\ \(where\ applicable\)|lapta\ ticket\ benefits\ \(where\ applicable\)|lapta\ ticket\ benefit\ \(subject\ to\ availability\)|lapta\ ticket\ benefits\ \(subject\ to\ availability\)|lapta\ ticket\ benefit\ \(terms\ apply\)|lapta\ ticket\ benefits\ \(terms\ apply\)|lapta\ ticket\ benefit\ optional|lapta\ ticket\ benefits\ optional|optional\ lapta\ ticket\ benefit|optional\ lapta\ ticket\ benefits|lapta\ ticket\ optional\ benefit|lapta\ ticket\ optional\ benefits|lapta\ ticket\ benefit\ as\ an\ extra|lapta\ ticket\ benefits\ as\ an\ extra|lapta\ ticket\ benefit\ as\ a\ bonus|lapta\ ticket\ benefits\ as\ a\ bonus|lapta\ ticket\ benefit\ where\ applicable|lapta\ ticket\ benefits\ where\ applicable|lapta\ ticket\ benefit\ subject\ to\ availability|lapta\ ticket\ benefits\ subject\ to\ availability|lapta\ ticket\ benefit\ terms\ apply|lapta\ ticket\ benefits\ terms\ apply|lapta\ ticket\ benefit\ at\ no\ extra\ cost|lapta\ ticket\ benefits\ at\ no\ extra\ cost|lapta\ ticket\ benefit\ free\ of\ charge|lapta\ ticket\ benefits\ free\ of\ charge|lapta\ ticket\ benefit\ at\ no\ charge|lapta\ ticket\ benefits\ at\ no\ charge|lapta\ ticket\ benefit\ as\ part\ of\ compensation|lapta\ ticket\ benefits\ as\ part\ of\ compensation|lapta\ ticket\ benefit\ available\ now|lapta\ ticket\ benefits\ available\ now|lapta\ ticket\ benefit\ to\ employees|lapta\ ticket\ benefits\ to\ employees|lapta\ ticket\ benefit\ offering|lapta\ ticket\ benefits\ offering|lapta\ ticket\ benefit\ as\ well|lapta\ ticket\ benefits\ as\ well|lapta\ ticket\ benefit\ daily|lapta\ ticket\ benefits\ daily|lapta\ ticket\ benefit\ at\ work|lapta\ ticket\ benefits\ at\ work|lapta\ ticket\ benefit\ on\ site|lapta\ ticket\ benefits\ on\ site|lapta\ ticket\ benefit\ program\ at\ work|lapta\ ticket\ benefit\ program\ on\ site|lapta\ ticket\ benefit—included|lapta\ ticket\ benefits—included|lapta\ ticket\ benefit\ \&\ program|lapta\ ticket\ benefits\ \&\ program|lapta\ ticket\ benefit\ \(no\ cost\)|lapta\ ticket\ benefits\ \(no\ cost\)|lapta\ ticket\ benefit\ for\ the\ season|lapta\ ticket\ benefits\ for\ the\ season|lapta\ ticket\ benefit\ annual|lapta\ ticket\ benefits\ annual|eligible\ for\ lapta\ ticket\ benefit|eligible\ for\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ eligible|lapta\ ticket\ benefits\ eligible|free\ lapta\ ticket\ benefit\ \(optional\)|free\ lapta\ ticket\ benefits\ \(optional\)|lapta\ ticket\ benefit\ \(perk\)|lapta\ ticket\ benefits\ \(perk\)|lapta\ ticket\ benefit\ \(yearly\)|lapta\ ticket\ benefits\ \(yearly\)|lapta\ ticket\ benefit\ \(seasonal\)|lapta\ ticket\ benefits\ \(seasonal\)|lapta\ ticket\ benefit\ \(unlimited\)|lapta\ ticket\ benefits\ \(unlimited\)|lapta\ ticket\ benefit\ \(for\ all\)|lapta\ ticket\ benefits\ \(for\ all\)|lapta\ ticket\ benefit\ \(season\)|lapta\ ticket\ benefits\ \(season\)|lapta\ ticket\ benefit\ for\ cousin|lapta\ ticket\ benefits\ for\ cousin|lapta\ ticket\ benefit\ for\ son|lapta\ ticket\ benefits\ for\ son|lapta\ ticket\ benefit\ for\ daughter|lapta\ ticket\ benefits\ for\ daughter|lapta\ ticket\ benefit\ for\ brother|lapta\ ticket\ benefits\ for\ brother|lapta\ ticket\ benefit\ for\ sister|lapta\ ticket\ benefits\ for\ sister|lapta\ ticket\ benefit\ for\ husband|lapta\ ticket\ benefits\ for\ husband|lapta\ ticket\ benefit\ for\ wife|lapta\ ticket\ benefits\ for\ wife|lapta\ ticket\ benefit\ for\ niece|lapta\ ticket\ benefits\ for\ niece|lapta\ ticket\ benefit\ for\ nephew|lapta\ ticket\ benefits\ for\ nephew|lapta\ ticket\ benefit\ for\ uncle|lapta\ ticket\ benefits\ for\ uncle|lapta\ ticket\ benefit\ for\ aunt|lapta\ ticket\ benefits\ for\ aunt|lapta\ ticket\ benefit\ for\ grandchild|lapta\ ticket\ benefits\ for\ grandchild|lapta\ ticket\ benefit\ for\ sibling|lapta\ ticket\ benefits\ for\ sibling|lapta\ ticket\ benefit\ for\ parent|lapta\ ticket\ benefits\ for\ parent|lapta\ ticket\ benefit\ for\ mother|lapta\ ticket\ benefits\ for\ mother|lapta\ ticket\ benefit\ for\ father|lapta\ ticket\ benefits\ for\ father|lapta\ ticket\ benefit\ for\ child|lapta\ ticket\ benefits\ for\ child|lapta\ ticket\ benefit\ for\ spouse|lapta\ ticket\ benefits\ for\ spouse|lapta\ ticket\ benefit\ for\ partner|lapta\ ticket\ benefits\ for\ partner|lapta\ ticket\ benefit\ for\ dependent|lapta\ ticket\ benefits\ for\ dependent|lapta\ ticket\ benefit\ for\ retiree|lapta\ ticket\ benefits\ for\ retiree|lapta\ ticket\ benefit\ for\ veteran|lapta\ ticket\ benefits\ for\ veteran|lapta\ ticket\ benefit\ for\ senior|lapta\ ticket\ benefits\ for\ senior|lapta\ ticket\ benefit\ for\ grandparent|lapta\ ticket\ benefits\ for\ grandparent|lapta\ ticket\ benefit\ for\ toddler|lapta\ ticket\ benefits\ for\ toddler|lapta\ ticket\ benefit\ for\ infant|lapta\ ticket\ benefits\ for\ infant|lapta\ ticket\ benefit\ for\ baby|lapta\ ticket\ benefits\ for\ baby|lapta\ ticket\ benefit\ for\ teen|lapta\ ticket\ benefits\ for\ teen|lapta\ ticket\ benefit\ for\ teenager|lapta\ ticket\ benefits\ for\ teenager|lapta\ ticket\ benefit\ for\ adult|lapta\ ticket\ benefits\ for\ adult|lapta\ ticket\ benefit\ for\ woman|lapta\ ticket\ benefits\ for\ woman|lapta\ ticket\ benefit\ for\ man|lapta\ ticket\ benefits\ for\ man|lapta\ ticket\ benefit\ for\ girl|lapta\ ticket\ benefits\ for\ girl|lapta\ ticket\ benefit\ for\ boy|lapta\ ticket\ benefits\ for\ boy|lapta\ ticket\ benefit\ for\ your\ family|lapta\ ticket\ benefits\ for\ your\ family|lapta\ ticket\ benefit\ for\ family|lapta\ ticket\ benefits\ for\ family|lapta\ ticket\ benefit\ for\ your\ friends|lapta\ ticket\ benefits\ for\ your\ friends|lapta\ ticket\ benefit\ program\ included|lapta\ ticket\ benefits\ program\ included|lapta\ ticket\ benefit\ package\ included|lapta\ ticket\ benefits\ package\ included|lapta\ ticket\ benefit\ plan\ included|lapta\ ticket\ benefits\ plan\ included|lapta\ ticket\ benefit\ for\ coworkers|lapta\ ticket\ benefits\ for\ coworkers|lapta\ ticket\ benefit\ for\ co\-workers|lapta\ ticket\ benefits\ for\ co\-workers|lapta\ ticket\ benefit\ for\ coworker|lapta\ ticket\ benefits\ for\ coworker|lapta\ ticket\ benefit\ tomorrow|lapta\ ticket\ benefits\ tomorrow|lapta\ ticket\ benefit\ forever|lapta\ ticket\ benefits\ forever|lapta\ ticket\ benefit\ plus|lapta\ ticket\ benefits\ plus|lapta\ ticket\ benefit\ tonight|lapta\ ticket\ benefits\ tonight|lapta\ ticket\ benefit\ always|lapta\ ticket\ benefits\ always|lapta\ ticket\ benefit\ gym|lapta\ ticket\ benefits\ gym|lapta\ ticket\ benefit\ \(gym\)|lapta\ ticket\ benefits\ \(gym\)|lapta\ ticket\ benefit\ for\ friend|lapta\ ticket\ benefits\ for\ friend|lapta\ ticket\ benefit\ for\ friends|lapta\ ticket\ benefits\ for\ friends|lapta\ ticket\ benefit\ for\ grandma|lapta\ ticket\ benefits\ for\ grandma|lapta\ ticket\ benefit\ for\ grandpa|lapta\ ticket\ benefits\ for\ grandpa|lapta\ ticket\ benefit\ for\ roommate|lapta\ ticket\ benefits\ for\ roommate|lapta\ ticket\ benefit\ for\ boyfriend|lapta\ ticket\ benefits\ for\ boyfriend|lapta\ ticket\ benefit\ for\ girlfriend|lapta\ ticket\ benefits\ for\ girlfriend|lapta\ ticket\ benefit\ of\ \$650|lapta\ ticket\ benefits\ of\ \$650|lapta\ ticket\ benefit\ worth\ \$650|lapta\ ticket\ benefits\ worth\ \$650|lapta\ ticket\ benefit\ up\ to\ \$650|lapta\ ticket\ benefits\ up\ to\ \$650|lapta\ ticket\ benefit\ \$650|lapta\ ticket\ benefits\ \$650|lapta\ ticket\ benefit\ of\ \$750|lapta\ ticket\ benefits\ of\ \$750|lapta\ ticket\ benefit\ worth\ \$750|lapta\ ticket\ benefits\ worth\ \$750|lapta\ ticket\ benefit\ up\ to\ \$750|lapta\ ticket\ benefits\ up\ to\ \$750|lapta\ ticket\ benefit\ \$750|lapta\ ticket\ benefits\ \$750|lapta\ ticket\ benefit\ of\ \$850|lapta\ ticket\ benefits\ of\ \$850|lapta\ ticket\ benefit\ worth\ \$850|lapta\ ticket\ benefits\ worth\ \$850|lapta\ ticket\ benefit\ up\ to\ \$850|lapta\ ticket\ benefits\ up\ to\ \$850|lapta\ ticket\ benefit\ \$850|lapta\ ticket\ benefits\ \$850|lapta\ ticket\ benefit\ \(pool\)|lapta\ ticket\ benefits\ \(pool\)|lapta\ ticket\ benefit\ \(court\)|lapta\ ticket\ benefits\ \(court\)|lapta\ ticket\ benefit\ \(field\)|lapta\ ticket\ benefits\ \(field\)|lapta\ ticket\ benefit\ \(track\)|lapta\ ticket\ benefits\ \(track\)|lapta\ ticket\ benefit\ \(rink\)|lapta\ ticket\ benefits\ \(rink\)|lapta\ ticket\ benefit\ \(studio\)|lapta\ ticket\ benefits\ \(studio\)|lapta\ ticket\ benefit"|lapta\ ticket\ benefits"|lapta\ ticket\ benefit'|lapta\ ticket\ benefits'|lapta\ ticket\ benefit\]|lapta\ ticket\ benefits\]|lapta\ ticket\ benefit\}|lapta\ ticket\ benefits\}|lapta\ ticket\ benefit”|lapta\ ticket\ benefits”|lapta\ ticket\ benefit’|lapta\ ticket\ benefits’|lapta\ ticket\ benefit»|lapta\ ticket\ benefits»|employer\ lapta\ ticket\ benefit|employer\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ paid|lapta\ ticket\ benefits\ paid|lapta\ ticket\ benefit\ quarterly|lapta\ ticket\ benefits\ quarterly|lapta\ ticket\ benefit\ 2x\ a\ month|lapta\ ticket\ benefits\ 2x\ a\ month|lapta\ ticket\ benefit\ 2x\ per\ month|lapta\ ticket\ benefits\ 2x\ per\ month|lapta\ ticket\ benefit\ 2x\ monthly|lapta\ ticket\ benefits\ 2x\ monthly|\-\ lapta\ ticket\ benefit|\-\ lapta\ ticket\ benefits|•\ lapta\ ticket\ benefit|•\ lapta\ ticket\ benefits|·\ lapta\ ticket\ benefit|·\ lapta\ ticket\ benefits|lapta\ ticket\ benefit\ —|lapta\ ticket\ benefits\ —|lapta\ ticket\ benefit\ •|lapta\ ticket\ benefits\ •|lapta\ ticket\ benefit\ \(sauna\)|lapta\ ticket\ benefits\ \(sauna\)|lapta\ ticket\ benefit\ \(spa\)|lapta\ ticket\ benefits\ \(spa\)|lapta\ ticket\ benefit\ sauna|lapta\ ticket\ benefits\ sauna|lapta\ ticket\ benefit\ for\ pets|lapta\ ticket\ benefits\ for\ pets|lapta\ ticket\ benefit\ for\ pet|lapta\ ticket\ benefits\ for\ pet|lapta\ ticket\ benefit\ plus\ perks|lapta\ ticket\ benefits\ plus\ perks|lapta\ ticket\ benefit\ plus\ benefits|lapta\ ticket\ benefits\ plus\ benefits|lapta\ ticket\ benefit\ plus\ extras|lapta\ ticket\ benefits\ plus\ extras|lapta\ ticket\ benefit\ plus\ rewards|lapta\ ticket\ benefits\ plus\ rewards|lapta\ ticket\ benefit\ plus\ bonuses|lapta\ ticket\ benefits\ plus\ bonuses|lapta\ ticket\ benefit\ of\ \$450|lapta\ ticket\ benefits\ of\ \$450|lapta\ ticket\ benefit\ of\ \$550|lapta\ ticket\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
