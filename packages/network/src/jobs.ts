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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padbol\ ticket\ benefit|padbol\ ticket\ benefit\ program|padbol\ ticket\ provided\ benefit|padbol\ ticket\ allowance\ benefit|padbol\ ticket\ stipend\ benefit|padbol\ ticket\ coverage\ benefit|padbol\ ticket\ perk\ benefit\ program|padbol\ ticket\ access\ benefit\ program|padbol\ ticket\ benefit\ provided|employee\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ program\ provided|padbol\ ticket\ benefits|padbol\ ticket\ benefit\ included|padbol\ ticket\ benefit\ package|includes\ padbol\ ticket\ benefit|free\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\-program|padbol\-ticket\ benefit\-program|padbol\ ticket\ benefit\ plan|padbol\ ticket\ benefit\ offered|padbol\ ticket\ benefits\ program|padbol\ ticket\-benefit|padbol\-ticket\ benefit|padbol\-ticket\-benefit|padbol\ ticket\-benefit\ program|padbol\ ticket\ benefits\ package|employee\ padbol\ ticket\ benefits|padbol\ ticket\ benefits\ included|padbol\-ticket\ benefits|padbol\ ticket\ benefits\ plan|padbol\ ticket\ benefits\ offered|includes\ padbol\ ticket\ benefits|free\ padbol\ ticket\ benefits|a\ padbol\ ticket\ benefit|the\ padbol\ ticket\ benefit|\(padbol\ ticket\ benefit\)|padbol\ ticket\ benefit\?|padbol\ ticket\ benefit:|padbol\ ticket\ benefits\ program\ provided|padbol–ticket\ benefit|a\ padbol\ ticket\ benefits|the\ padbol\ ticket\ benefits|free\ padbol\ ticket\ benefits\ program|includes\ padbol\ ticket\ benefit\ program|free\ padbol\ ticket\ benefit\ program|padbol\ ticket\ benefit\ available|padbol\ ticket\ benefits\ available|employee\ padbol\ ticket\ benefits\ program|our\ padbol\ ticket\ benefit|with\ padbol\ ticket\ benefit|padbol\ ticket–benefit|padbol\ ticket\ benefit\ for\ employees|padbol\ ticket\ benefits\ for\ employees|padbol\ ticket\ benefit\ for\ all\ employees|padbol\ ticket\ benefits\ for\ all\ employees|padbol\ ticket\ benefit\ for\ staff|padbol\ ticket\ benefits\ for\ staff|padbol\ ticket\ benefit\ for\ all\ staff|padbol\ ticket\ benefits\ for\ all\ staff|padbol—ticket\ benefit|padbol\ ticket—benefit|padbol—ticket\ benefits|padbol\ ticket—benefits|padbol–ticket\ benefits|padbol\ ticket–benefits|padbol\ ticket\-benefits|padbol\-ticket\-benefits|padbol\ ticket\-benefits\ program|padbol\-ticket\ benefits\ program|padbol\-ticket\ benefit\ program|padbol\-ticket\ benefit\ plan|padbol\-ticket\ benefits\ plan|padbol\ ticket\ benefit\ programs|padbol\ ticket\ benefits\ programs|padbol\ ticket\ benefits\-program|padbol–ticket\ benefit\ program|padbol—ticket\ benefit\ program|a\ padbol\ ticket\ benefit\ program|the\ padbol\ ticket\ benefit\ program|a\ padbol\ ticket\ benefits\ program|padbol–ticket–benefit|padbol–ticket–benefits|padbol—ticket—benefit|padbol\ ticket\ benefit\ for\ team|padbol\ ticket\ benefits\ for\ team|padbol\ ticket\ benefit\ for\ the\ team|padbol\ ticket\ benefits\ for\ the\ team|including\ padbol\ ticket\ benefit|including\ padbol\ ticket\ benefits|includes\ a\ padbol\ ticket\ benefit|includes\ the\ padbol\ ticket\ benefit|including\ a\ padbol\ ticket\ benefit|including\ the\ padbol\ ticket\ benefit|your\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ packages|padbol\ ticket\ benefit\ plans|padbol\ ticket\ benefits\ packages|padbol\ ticket\ benefits\ plans|padbol\ ticket\ benefit\ for\ everyone|padbol\ ticket\ benefits\ for\ everyone|padbol\ ticket\ benefit\ for\ members|padbol\ ticket\ benefit\ for\ workers|padbol—ticket—benefits|padbol\ ticket\ benefit\ for\ team\ members|padbol\ ticket\ benefits\ for\ team\ members|padbol\ ticket\ benefit\ for\ colleagues|padbol\ ticket\ benefits\ for\ colleagues|padbol\ ticket\ benefit\ for\ teammates|padbol\ ticket\ benefits\ for\ teammates|padbol\ ticket\ benefits\ for\ workers|padbol\ ticket\ benefit\ for\ all\ workers|padbol\ ticket\ benefit\ for\ personnel|padbol\ ticket\ benefits\ for\ personnel|padbol\ ticket\ benefits\ for\ all\ workers|padbol\ ticket\ benefit\ for\ all\ colleagues|padbol\ ticket\ benefit\ for\ all\ teammates|padbol\ ticket\ benefits\ for\ all\ teammates|padbol\ ticket\ benefit\ for\ all\ personnel|padbol\ ticket\ benefits\ for\ all\ personnel|padbol\ ticket\ benefits\ for\ all\ members|padbol\ ticket\ benefit\ for\ all\ members|padbol\ ticket\ benefit\ program\ for\ employees|padbol\ ticket\ benefits\ program\ for\ employees|padbol\ ticket\ benefit\ plan\ for\ staff|padbol\ ticket\ benefits\ plan\ for\ staff|padbol\ ticket\ benefit\ program\ for\ staff|padbol\ ticket\ benefit\ plan\ for\ employees|padbol\ ticket\ benefits\ program\ for\ staff|padbol\ ticket\ benefits\ plan\ for\ employees|padbol\ ticket\ benefit\ for\ our\ staff|padbol\ ticket\ benefits\ for\ our\ staff|padbol\ ticket\ benefit\ for\ our\ team|padbol\ ticket\ benefits\ for\ our\ team|padbol\ ticket\ benefit\ for\ our\ employees|employee\ padbol\ ticket\ benefit\ program|employee\ padbol\ ticket\ benefit\ plan|employees\ padbol\ ticket\ benefit\ program|staff\ padbol\ ticket\ benefit\ program|monthly\ padbol\ ticket\ benefit|monthly\ padbol\ ticket\ benefits|monthly\ padbol\ ticket\ benefit\ program|monthly\ padbol\ ticket\ benefits\ program|monthly\ padbol\ ticket\ benefit\ plan|monthly\ padbol\ ticket\ benefits\ plan|free\ padbol\ ticket\ benefit\ plan|free\ padbol\ ticket\ benefits\ plan|padbol\ ticket\ benefit\ plan\ provided|padbol\ ticket\ benefits\ plan\ provided|padbol\ ticket\ benefit\ package\ provided|our\ padbol\ ticket\ benefits|padbol\-ticket\ benefit\ for\ staff|padbol\-ticket\ benefits\ for\ staff|padbol\-ticket\ benefit\ for\ employees|padbol\-ticket\ benefit\ for\ team|padbol\-ticket\ benefit\ for\ all\ employees|padbol\-ticket\ benefit\ for\ all\ staff|padbol\ ticket\ benefit\ for\ contractors|padbol\ ticket\ benefits\ for\ contractors|padbol\ ticket\ benefit\ scheme|padbol\ ticket\ benefits\ scheme|a\ padbol\-ticket\-benefit|a\ padbol\-ticket\ benefit|a\ padbol\ ticket\-benefit|the\ padbol\-ticket\-benefit|the\ padbol\-ticket\ benefits|the\ padbol\ ticket\-benefits|the\ padbol\-ticket\-benefits|padbol\-ticket\ benefits\ programs|padbol\-ticket\-benefits\ programs|padbol\ ticket\-benefits\ programs|annual\ padbol\ ticket\ benefit|annual\ padbol\ ticket\ benefits|annual\ padbol\ ticket\ benefit\ program|annual\ padbol\ ticket\ benefit\ plan|padbol\ ticket\ benefit\ for\ interns|padbol\ ticket\ benefits\ for\ interns|padbol\ ticket\ benefit\ program\ for\ interns|generous\ padbol\ ticket\ benefit|generous\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ for\ you|padbol\ ticket\ benefits\ for\ you|with\ a\ padbol\ ticket\ benefit|with\ a\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ program\ for\ team|padbol\ ticket\ benefits\ program\ for\ team|padbol\ ticket\ benefit\ plan\ for\ team|padbol\ ticket\ benefits\ plan\ for\ team|padbol\ ticket\ benefit\ program\ for\ the\ team|padbol\ ticket\ benefit\ plan\ for\ the\ team|padbol\ ticket\ benefit\ program\ for\ our\ team|padbol\ ticket\ benefit\ plan\ for\ our\ team|padbol\ ticket\ benefit\ package\ for\ team|padbol\ ticket\ benefits\ package\ for\ team|padbol\ ticket\ benefit\ programs\ for\ team|padbol\ ticket\ benefit\ plans\ for\ team|padbol\ ticket\ benefit\ for\ new\ hires|padbol\ ticket\ benefits\ for\ new\ hires|padbol\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ padbol\ ticket\ benefit|quarterly\ padbol\ ticket\ benefits|quarterly\ padbol\ ticket\ benefit\ program|quarterly\ padbol\ ticket\ benefit\ plan|padbol\ tickets\ benefit|padbol\ tickets\ benefits|padbol\ ticket\ benefit\ monthly|padbol\ ticket\ benefits\ monthly|wellness\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\.\.\.|padbol\ ticket\ benefit\ program\ for\ all\ employees|padbol\ ticket\ benefit\ plan\ for\ all\ staff|padbol\ ticket\ benefit\ package\ for\ employees|padbol\ ticket\ benefit\ program\ for\ contractors|padbol\ ticket\ benefit\ scheme\ for\ employees|padbol\ ticket\ benefit\ for\ all\ team\ members|padbol\ ticket\ benefit\ available\ for\ employees|padbol\ ticket\ benefit\ included\ for\ staff|padbol\ ticket\ benefit\ stipend|padbol\ ticket\ benefit\ of\ \$100|padbol\ ticket\ benefits\ program\ for\ all\ employees|padbol\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ padbol\ ticket\ benefit|free\ monthly\ padbol\ ticket\ benefits|monthly\ free\ padbol\ ticket\ benefit|free\ weekly\ padbol\ ticket\ benefit|free\ annual\ padbol\ ticket\ benefit|free\ quarterly\ padbol\ ticket\ benefit|weekly\ padbol\ ticket\ benefit|weekly\ padbol\ ticket\ benefits|daily\ padbol\ ticket\ benefit|daily\ padbol\ ticket\ benefits|generous\ padbol\ ticket\ benefit\ program|generous\ padbol\ ticket\ benefits\ program|generous\ padbol\ ticket\ benefit\ plan|generous\ padbol\ ticket\ benefit\ package|monthly\ padbol\ ticket\ benefit\ package|monthly\ padbol\ ticket\ benefits\ package|annual\ padbol\ ticket\ benefit\ package|quarterly\ padbol\ ticket\ benefit\ package|weekly\ padbol\ ticket\ benefit\ package|monthly\ padbol\ ticket\ stipend\ benefit|padbol\ ticket\ benefit\ entitlement|padbol\ ticket\ benefits\ entitlement|padbol\ ticket\ benefit\ offer|padbol\ ticket\ benefits\ offer|padbol\ ticket\ benefit\ perk|padbol\ ticket\ benefits\ perk|padbol\ ticket\ benefit\ available\ for\ staff|padbol\ ticket\ benefit\ \(included\)|padbol\ ticket\ benefits\ \(included\)|free\ padbol\ ticket\ benefit\ for\ staff|free\ padbol\ ticket\ benefits\ for\ staff|free\ padbol\ ticket\ benefit\ for\ employees|free\ padbol\ ticket\ benefits\ for\ employees|free\ padbol\ ticket\ benefit\ for\ team|free\ padbol\ ticket\ benefit\ for\ all\ staff|free\ padbol\ ticket\ benefit\ for\ our\ staff|free\ padbol\ ticket\ benefit\ for\ our\ team|our\ padbol\ ticket\ benefit\ program|our\ padbol\ ticket\ benefits\ program|our\ padbol\ ticket\ benefit\ plan|our\ padbol\ ticket\ benefits\ plan|our\ padbol\ ticket\ benefit\ package|our\ padbol\ ticket\ benefits\ package|your\ padbol\ ticket\ benefit\ program|your\ padbol\ ticket\ benefit\ plan|padbol\ ticket\ benefit\ for\ remote\ staff|padbol\ ticket\ benefits\ for\ remote\ staff|padbol\ ticket\ benefit\ for\ remote\ employees|padbol\ ticket\ benefits\ for\ remote\ employees|padbol\ ticket\ benefit\ for\ remote\ team|padbol\ ticket\ benefit\ for\ remote\ workers|padbol\ ticket\ benefit\ for\ remote\ team\ members|remote\ padbol\ ticket\ benefit|remote\ padbol\ ticket\ benefits|remote\ padbol\ ticket\ benefit\ program|padbol\ ticket\ benefit\ for\ hybrid\ staff|padbol\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ for\ on\-site\ staff|staff\ padbol\ ticket\ benefit|staff\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ schemes|padbol\ ticket\ benefits\ schemes|padbol\ ticket\ benefit\ of\ \$50|padbol\ ticket\ benefits\ of\ \$50|padbol\ ticket\ benefit\ of\ \$25|padbol\ ticket\ benefit\ of\ \$200|monthly\ free\ padbol\ ticket\ benefits|free\ monthly\ padbol\ ticket\ benefit\ program|with\ padbol\ ticket\ benefits|with\ the\ padbol\ ticket\ benefit|with\ the\ padbol\ ticket\ benefits|our\ padbol\ ticket\ benefit\ for\ staff|our\ padbol\ ticket\ benefits\ for\ staff|our\ padbol\ ticket\ benefit\ for\ employees|our\ padbol\ ticket\ benefit\ for\ team|your\ padbol\ ticket\ benefit\ for\ staff|padbol\ ticket\ benefits\ provided|padbol\ ticket\ benefit\ provided\ for\ staff|weekly\ padbol\ ticket\ benefit\ program|weekly\ padbol\ ticket\ benefits\ program|weekly\ padbol\ ticket\ benefit\ plan|daily\ padbol\ ticket\ benefit\ program|padbol\ ticket\ benefit\ for\ part\-timers|padbol\ ticket\ benefits\ for\ part\-timers|padbol\ ticket\ benefit\ for\ part\-time\ staff|padbol\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ padbol\ ticket\ benefit|complimentary\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ for\ vendors|padbol\ ticket\ benefits\ for\ vendors|padbol\ ticket\ benefit\ onsite|padbol\ ticket\ benefits\ onsite|padbol\ ticket\ benefit\ on\-site|padbol\ ticket\ benefit\ for\ seasonal\ staff|padbol\ ticket\ benefits\ for\ seasonal\ staff|padbol\ ticket\ benefit\ for\ temporary\ staff|padbol\ ticket\ benefits\ for\ temporary\ staff|padbol\ ticket\ benefit\ for\ contract\ staff|padbol\ ticket\ benefits\ for\ contract\ staff|padbol\ ticket\ benefits\ for\ on\-site\ staff|padbol\ ticket\ benefits\ for\ on\-site\ employees|padbol\ ticket\ benefits\ for\ hybrid\ staff|padbol\ ticket\ benefits\ for\ hybrid\ employees|padbol\ ticket\ benefit\ for\ hybrid\ team|padbol\ ticket\ benefits\ for\ hybrid\ team|padbol\ ticket\ benefits\ for\ remote\ workers|padbol\ ticket\ benefit\ for\ on\-site\ team|padbol\ ticket\ benefits\ for\ on\-site\ team|padbol\ ticket\ benefit\ for\ on\-site\ workers|padbol\ ticket\ benefits\ for\ on\-site\ workers|padbol\ ticket\ benefit\ included\ for\ everyone|padbol\ ticket\ benefits\ included\ for\ everyone|padbol\ ticket\ benefit\ \(free\)|padbol\ ticket\ benefits\ \(free\)|padbol\ ticket\ benefit\ for\ seasonal\ employees|padbol\ ticket\ benefit\ for\ temporary\ employees|seasonal\ padbol\ ticket\ benefit|temporary\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ for\ seasonal\ workers|padbol\ ticket\ benefits\ for\ seasonal\ workers|padbol\ ticket\ benefit\ for\ contract\ workers|padbol\ ticket\ benefits\ for\ contract\ workers|padbol\ ticket\ benefit\ for\ hybrid\ workers|padbol\ ticket\ benefits\ for\ hybrid\ workers|padbol\ ticket\ benefit\ options|padbol\ ticket\ benefits\ options|padbol\ ticket\ benefit\ option|padbol\ ticket\ benefit\ for\ volunteers|padbol\ ticket\ benefits\ for\ volunteers|padbol\ ticket\ benefits\?|padbol\ ticket\ benefits:|padbol\ ticket\ benefits\.|padbol\ ticket\ benefits!|padbol\ ticket\ benefits\)|padbol\ ticket\ benefit\ included\ for\ all|employees\ padbol\ ticket\ benefit|employees\ padbol\ ticket\ benefits|a\ padbol\ ticket\ benefit\ for\ employees|a\ padbol\ ticket\ benefit\ for\ staff|the\ padbol\ ticket\ benefit\ for\ employees|the\ padbol\ ticket\ benefit\ for\ staff|padbol\ ticket\ benefit\ for\ the\ whole\ team|padbol\ ticket\ benefits\ for\ the\ whole\ team|padbol\ ticket\ benefit\ for\ everybody|padbol\ ticket\ benefits\ for\ everybody|paid\ padbol\ ticket\ benefit|paid\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ reimbursement|padbol\ ticket\ benefits\ reimbursement|padbol\ ticket\ benefit\ for\ new\ staff|padbol\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ padbol\ ticket\ benefit|includes\ generous\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ for\ new\ employees|padbol\ ticket\ benefits\ for\ new\ employees|padbol\ ticket\ benefit\ for\ all|padbol\ ticket\ benefits\ for\ all|padbol\ ticket\ benefit\ for\ the\ staff|padbol\ ticket\ benefits\ for\ the\ staff|padbol\ ticket\ benefit\ for\ the\ employees|padbol\ ticket\ benefits\ for\ the\ employees|padbol\ ticket\ benefit\ for\ people|padbol\ ticket\ benefits\ for\ people|padbol\ ticket\ benefit\ for\ the\ office|padbol\ ticket\ benefits\ for\ the\ office|offers\ padbol\ ticket\ benefit|offers\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ at\ no\ cost|padbol\ ticket\ benefits\ at\ no\ cost|padbol\ ticket\ benefit\ annually|padbol\ ticket\ benefits\ annually|padbol\ ticket\ benefit\ yearly|padbol\ ticket\ benefits\ yearly|padbol\ ticket\ benefit\ for\ staff\ members|padbol\ ticket\ benefits\ for\ staff\ members|padbol\ ticket\ benefit\ of\ \$75|padbol\ ticket\ benefit\ of\ \$150|padbol\ ticket\ benefit\ of\ \$1000|yearly\ padbol\ ticket\ benefit|yearly\ padbol\ ticket\ benefits|we\ offer\ a\ padbol\ ticket\ benefit|we\ offer\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ applies|padbol\ ticket\ benefits\ apply|padbol\ ticket\ benefit\ eligibility|padbol\ ticket\ benefits\ eligibility|padbol\ ticket\ benefit\ for\ freelancers|padbol\ ticket\ benefits\ for\ freelancers|padbol\ ticket\ benefit\ for\ gig\ workers|padbol\ ticket\ benefit\ for\ shift\ workers|padbol\ ticket\ benefit\ for\ night\ staff|padbol\ ticket\ benefit\ for\ weekend\ staff|padbol\ ticket\ benefit\ for\ hourly\ staff|padbol\ ticket\ benefit\ for\ managers|padbol\ ticket\ benefit\ for\ directors|padbol\ ticket\ benefit\ for\ drivers|padbol\ ticket\ benefit\ for\ nurses|padbol\ ticket\ benefit\ for\ trainees|padbol\ ticket\ benefit\ for\ part\-time\ workers|padbol\ ticket\ benefits\ for\ part\-time\ workers|padbol\ ticket\ benefit\ for\ full\-time\ workers|padbol\ ticket\ benefits\ for\ full\-time\ workers|padbol\ ticket\ benefit\ for\ our\ contractors|padbol\ ticket\ benefits\ for\ our\ contractors|padbol\ ticket\ benefit\ of\ \$250|padbol\ ticket\ benefit\ of\ \$300|padbol\ ticket\ benefit\ worth\ \$100|padbol\ ticket\ benefit\ worth\ \$500|padbol\ ticket\ benefit\ up\ to\ \$100|padbol\ ticket\ benefits\ up\ to\ \$100|padbol\ ticket\ benefit\ \(monthly\)|padbol\ ticket\ benefits\ \(monthly\)|padbol\ ticket\ benefit\ \(remote\)|padbol\ ticket\ benefit\ \(for\ employees\)|padbol\ ticket\ benefit\ subsidy|padbol\ ticket\ benefit\ discount|padbol\ ticket\ benefit\ voucher|subsidized\ padbol\ ticket\ benefit|subsidized\ padbol\ ticket\ benefits|company\ padbol\ ticket\ benefit|company\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ –\ program|padbol\ ticket\ benefit\ –\ included|padbol\ ticket\ benefit!!|padbol\ ticket\ benefits!!|padbol\ ticket\ benefit!\?|padbol\ ticket\ benefit\ for\ students|padbol\ ticket\ benefits\ for\ students|padbol\ ticket\ benefit\ for\ learners|padbol\ ticket\ benefits\ for\ learners|padbol\ ticket\ benefit\ for\ pupils|padbol\ ticket\ benefit\ for\ teachers|padbol\ ticket\ benefit\ for\ parents|padbol\ ticket\ benefit\ for\ graduates|padbol\ ticket\ benefit\ for\ alumni|padbol\ ticket\ benefit\ for\ a\ student|student\ padbol\ ticket\ benefit|student\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ credit|padbol\ ticket\ benefits\ credit|padbol\ ticket\ benefit\ credits|padbol\ ticket\ benefit\ worth\ \$250|padbol\ ticket\ benefits\ worth\ \$250|padbol\ ticket\ benefit\ worth\ \$50|padbol\ ticket\ benefit\ worth\ \$200|padbol\ ticket\ benefit\ worth\ \$75|padbol\ ticket\ benefit\ worth\ \$150|padbol\ ticket\ benefit\ of\ \$500|padbol\ ticket\ benefits\ of\ \$500|padbol\ ticket\ benefit\ up\ to\ \$250|padbol\ ticket\ benefits\ up\ to\ \$250|padbol\ ticket\ benefit\ allowance|padbol\ ticket\ benefits\ allowance|padbol\ ticket\ benefit\ cashback|padbol\ ticket\ benefit\ rebate|padbol\ ticket\ benefit\ refund|padbol\ ticket\ benefit\-programs|padbol\ ticket\ benefits\-programs|padbol\ ticket\ benefit\-plans|padbol\ ticket\ benefit\-packages|padbol\ ticket\ benefit–program|padbol\ ticket\ benefit–programs|padbol\ ticket\ benefit–plan|padbol\ ticket\ benefit–plans|padbol\ ticket\ benefit–package|padbol\ ticket\ benefit–packages|padbol\ ticket\ benefits–program|padbol\ ticket\ benefits–programs|padbol\ ticket\ benefit—program|padbol\ ticket\ benefit—programs|padbol\ ticket\ benefit—plan|padbol\ ticket\ benefit—package|padbol\ ticket\ benefit\ \(staff\)|padbol\ ticket\ benefits\ \(staff\)|padbol\ ticket\ benefit\ \(employees\)|padbol\ ticket\ benefit\ \(team\)|padbol\ ticket\ benefit\ \(all\ staff\)|padbol\ ticket\ benefit\ \(everyone\)|padbol\ ticket\ benefit\ \(for\ staff\)|no\ padbol\ ticket\ benefit|no\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ policy|padbol\ ticket\ benefits\ policy|padbol\ ticket\ benefit\ policies|padbol\ ticket\ benefits–plan|padbol\ ticket\ benefits–plans|padbol\ ticket\ benefits–package|padbol\ ticket\ benefits–packages|padbol\ ticket\ benefits—program|padbol\ ticket\ benefits—programs|padbol\ ticket\ benefits—plan|padbol\ ticket\ benefits—plans|padbol\ ticket\ benefits—package|padbol\ ticket\ benefits—packages|padbol\ ticket\ benefit—plans|padbol\ ticket\ benefit—packages|padbol\ ticket\ benefit\-perk|padbol\ ticket\ benefit\-perks|padbol\ ticket\ benefits\-perk|padbol\ ticket\ benefit\-scheme|padbol\ ticket\ benefit\-schemes|padbol\ ticket\ benefit\-option|padbol\ ticket\ benefit\-options|padbol\ ticket\ benefit\-policy|padbol\ ticket\ benefit\-policies|padbol\ ticket\ benefit\-entitlement|padbol\ ticket\ benefit\-reimbursement|padbol\ ticket\ benefit\-stipend|padbol\ ticket\ benefit\-allowance|a\ padbol\ ticket\ benefit\ plan|a\ padbol\ ticket\ benefit\ plans|a\ padbol\ ticket\ benefit\ package|a\ padbol\ ticket\ benefit\ packages|a\ padbol\ ticket\ benefits\ plan|a\ padbol\ ticket\ benefits\ package|a\ padbol\ ticket\ benefit\ perk|a\ padbol\ ticket\ benefit\ scheme|a\ padbol\ ticket\ benefit\ policy|the\ padbol\ ticket\ benefit\ plan|the\ padbol\ ticket\ benefit\ package|the\ padbol\ ticket\ benefits\ plan|the\ padbol\ ticket\ benefits\ package|the\ padbol\ ticket\ benefit\ perk|the\ padbol\ ticket\ benefit\ scheme|padbol\ ticket\ benefit\ today|padbol\ ticket\ benefits\ today|padbol\ ticket\ benefit\ now|padbol\ ticket\ benefits\ now|padbol\ ticket\ benefit\ plan\ today|padbol\ ticket\ benefit\ program\ today|padbol\ ticket\ benefit\ of\ \$400|padbol\ ticket\ benefits\ of\ \$400|padbol\ ticket\ benefit\ worth\ \$400|padbol\ ticket\ benefits\ worth\ \$400|padbol\ ticket\ benefit\ up\ to\ \$400|padbol\ ticket\ benefits\ up\ to\ \$400|padbol\ ticket\ benefit\ of\ \$600|padbol\ ticket\ benefits\ of\ \$600|padbol\ ticket\ benefit\ worth\ \$600|padbol\ ticket\ benefits\ worth\ \$600|padbol\ ticket\ benefit\ up\ to\ \$600|padbol\ ticket\ benefits\ up\ to\ \$600|padbol\ ticket\ benefit\ of\ \$800|padbol\ ticket\ benefits\ of\ \$800|padbol\ ticket\ benefit\ worth\ \$800|padbol\ ticket\ benefits\ worth\ \$800|padbol\ ticket\ benefit\ up\ to\ \$800|padbol\ ticket\ benefits\ up\ to\ \$800|padbol\ ticket\ benefit\ for\ dads|padbol\ ticket\ benefits\ for\ dads|padbol\ ticket\ benefit\ for\ fathers|padbol\ ticket\ benefits\ for\ fathers|padbol\ ticket\ benefits\ for\ parents|padbol\ ticket\ benefit\ for\ crew|padbol\ ticket\ benefits\ for\ crew|padbol\ ticket\ benefit\ for\ aides|padbol\ ticket\ benefits\ for\ aides|padbol\ ticket\ benefit\ for\ temps|padbol\ ticket\ benefits\ for\ temps|padbol\ ticket\ benefit\ for\ helpers|padbol\ ticket\ benefits\ for\ helpers|padbol\ ticket\ benefit\ for\ apprentices|padbol\ ticket\ benefits\ for\ apprentices|padbol\ ticket\ benefit\ for\ applicants|padbol\ ticket\ benefits\ for\ applicants|padbol\ ticket\ benefit\ for\ candidates|padbol\ ticket\ benefits\ for\ candidates|padbol\ ticket\ benefit\ for\ executives|padbol\ ticket\ benefits\ for\ executives|padbol\ ticket\ benefit\ bonus|padbol\ ticket\ benefits\ bonus|padbol\ ticket\ benefit\ grant|padbol\ ticket\ benefits\ grant|padbol\ ticket\ benefit\ points|padbol\ ticket\ benefits\ points|padbol\ ticket\ benefit\ reward|padbol\ ticket\ benefits\ reward|padbol\ ticket\ benefit\ coverage|padbol\ ticket\ benefits\ coverage|padbol\ ticket\ benefit\ fund|padbol\ ticket\ benefits\ fund|padbol\ ticket\ benefit\ support|padbol\ ticket\ benefits\ support|additional\ padbol\ ticket\ benefit|additional\ padbol\ ticket\ benefits|extra\ padbol\ ticket\ benefit|extra\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ \$400|padbol\ ticket\ benefits\ \$400|padbol\ ticket\ benefit\ \$600|padbol\ ticket\ benefits\ \$600|padbol\ ticket\ benefit\ \$800|padbol\ ticket\ benefits\ \$800|padbol\ ticket\ benefit\ \$900|padbol\ ticket\ benefits\ \$900|padbol\ ticket\ benefit\ of\ \$900|padbol\ ticket\ benefits\ of\ \$900|padbol\ ticket\ benefit\ worth\ \$900|padbol\ ticket\ benefits\ worth\ \$900|padbol\ ticket\ benefit\ up\ to\ \$900|padbol\ ticket\ benefits\ up\ to\ \$900|padbol\ ticket\ benefit\ for\ moms|padbol\ ticket\ benefits\ for\ moms|padbol\ ticket\ benefit\ for\ mothers|padbol\ ticket\ benefits\ for\ mothers|padbol\ ticket\ benefit\ for\ kids|padbol\ ticket\ benefits\ for\ kids|padbol\ ticket\ benefit\ for\ children|padbol\ ticket\ benefits\ for\ children|padbol\ ticket\ benefit\ for\ seniors|padbol\ ticket\ benefits\ for\ seniors|padbol\ ticket\ benefit\ for\ retirees|padbol\ ticket\ benefits\ for\ retirees|padbol\ ticket\ benefit\ for\ veterans|padbol\ ticket\ benefits\ for\ veterans|padbol\ ticket\ benefit\ for\ spouses|padbol\ ticket\ benefits\ for\ spouses|padbol\ ticket\ benefit\ for\ partners|padbol\ ticket\ benefits\ for\ partners|padbol\ ticket\ benefit\ for\ families|padbol\ ticket\ benefits\ for\ families|padbol\ ticket\ benefit\ for\ dependents|padbol\ ticket\ benefits\ for\ dependents|padbol\ ticket\ benefit\ card|padbol\ ticket\ benefits\ card|padbol\ ticket\ benefit\ pass|padbol\ ticket\ benefits\ pass|padbol\ ticket\ benefit\ access|padbol\ ticket\ benefits\ access|padbol\ ticket\ benefit\ entry|padbol\ ticket\ benefits\ entry|padbol\ ticket\ benefit\ \$1000|padbol\ ticket\ benefits\ \$1000|padbol\ ticket\ benefit\ worth\ \$1000|padbol\ ticket\ benefits\ worth\ \$1000|padbol\ ticket\ benefit\ up\ to\ \$1000|padbol\ ticket\ benefits\ up\ to\ \$1000|padbol\ ticket\ benefit\ \$125|padbol\ ticket\ benefits\ \$125|padbol\ ticket\ benefit\ \$175|padbol\ ticket\ benefits\ \$175|padbol\ ticket\ benefit\ for\ grandparents|padbol\ ticket\ benefits\ for\ grandparents|padbol\ ticket\ benefit\ for\ toddlers|padbol\ ticket\ benefits\ for\ toddlers|padbol\ ticket\ benefit\ for\ infants|padbol\ ticket\ benefits\ for\ infants|padbol\ ticket\ benefit\ for\ babies|padbol\ ticket\ benefits\ for\ babies|padbol\ ticket\ benefit\ for\ teens|padbol\ ticket\ benefits\ for\ teens|padbol\ ticket\ benefit\ for\ teenagers|padbol\ ticket\ benefits\ for\ teenagers|padbol\ ticket\ benefit\ for\ adults|padbol\ ticket\ benefits\ for\ adults|padbol\ ticket\ benefit\ for\ women|padbol\ ticket\ benefits\ for\ women|padbol\ ticket\ benefit\ for\ men|padbol\ ticket\ benefits\ for\ men|padbol\ ticket\ benefit\ for\ girls|padbol\ ticket\ benefits\ for\ girls|padbol\ ticket\ benefit\ for\ boys|padbol\ ticket\ benefits\ for\ boys|padbol\ ticket\ benefit\ ticket|padbol\ ticket\ benefits\ ticket|padbol\ ticket\ benefits\ voucher|padbol\ ticket\ benefit\ membership|padbol\ ticket\ benefits\ membership|padbol\ ticket\ benefit\ subscription|padbol\ ticket\ benefits\ subscription|padbol\ ticket\ benefit\ \$1500|padbol\ ticket\ benefits\ \$1500|padbol\ ticket\ benefit\ worth\ \$1500|padbol\ ticket\ benefits\ worth\ \$1500|padbol\ ticket\ benefit\ up\ to\ \$1500|padbol\ ticket\ benefits\ up\ to\ \$1500|padbol\ ticket\ benefit\ \$225|padbol\ ticket\ benefits\ \$225|padbol\ ticket\ benefit\ \$275|padbol\ ticket\ benefits\ \$275|padbol\ ticket\ benefit\ is\ included|padbol\ ticket\ benefits\ are\ included|padbol\ ticket\ benefit\ is\ provided|padbol\ ticket\ benefits\ are\ provided|padbol\ ticket\ benefit\ \-\ included|padbol\ ticket\ benefits\ \-\ included|padbol\ ticket\ benefit\ \-\ provided|padbol\ ticket\ benefits\ \-\ provided|a\ monthly\ padbol\ ticket\ benefit|a\ monthly\ padbol\ ticket\ benefits|the\ monthly\ padbol\ ticket\ benefit|padbol\ ticket\ benefit\ per\ month|padbol\ ticket\ benefits\ per\ month|padbol\ ticket\ benefit\ per\ year|padbol\ ticket\ benefits\ per\ year|padbol\ ticket\ benefit\ \(worth\ \$100\)|padbol\ ticket\ benefits\ \(worth\ \$100\)|padbol\ ticket\ benefit\ \&\ more|padbol\ ticket\ benefits\ \&\ more|padbol\ ticket\ benefit\ from\ day\ one|padbol\ ticket\ benefits\ from\ day\ one|padbol\ ticket\ benefit\ for\ every\ employee|padbol\ ticket\ benefits\ for\ every\ employee|padbol\ ticket\ benefit\ for\ each\ employee|padbol\ ticket\ benefits\ for\ each\ employee|padbol\ ticket\ benefit\ for\ every\ worker|padbol\ ticket\ benefits\ for\ every\ worker|padbol\ ticket\ benefit\ for\ each\ worker|padbol\ ticket\ benefits\ for\ each\ worker|padbol\ ticket\ benefit\ for\ employee|padbol\ ticket\ benefits\ for\ employee|padbol\ ticket\ benefit\ for\ worker|padbol\ ticket\ benefits\ for\ worker|padbol\ ticket\ benefit\ for\ all\ the\ staff|padbol\ ticket\ benefits\ for\ all\ the\ staff|padbol\ ticket\ benefit\ for\ all\ the\ employees|padbol\ ticket\ benefits\ for\ all\ the\ employees|padbol\ ticket\ benefit\ perks|padbol\ ticket\ benefits\ perks|padbol\ ticket\ benefit\ weekly|padbol\ ticket\ benefits\ weekly|padbol\ ticket\ benefit\ \$700|padbol\ ticket\ benefits\ \$700|padbol\ ticket\ benefit\ \$500|padbol\ ticket\ benefits\ \$500|padbol\ ticket\ benefit\ worth\ \$950|padbol\ ticket\ benefits\ worth\ \$950|padbol\ ticket\ benefit\ worth\ \$700|padbol\ ticket\ benefits\ worth\ \$700|padbol\ ticket\ benefit\ up\ to\ \$700|padbol\ ticket\ benefits\ up\ to\ \$700|padbol\ ticket\ benefit\ for\ sons|padbol\ ticket\ benefits\ for\ sons|padbol\ ticket\ benefit\ for\ daughters|padbol\ ticket\ benefits\ for\ daughters|padbol\ ticket\ benefit\ for\ siblings|padbol\ ticket\ benefits\ for\ siblings|padbol\ ticket\ benefit\ for\ brothers|padbol\ ticket\ benefits\ for\ brothers|padbol\ ticket\ benefit\ for\ sisters|padbol\ ticket\ benefits\ for\ sisters|padbol\ ticket\ benefit\ for\ husbands|padbol\ ticket\ benefits\ for\ husbands|padbol\ ticket\ benefit\ for\ wives|padbol\ ticket\ benefits\ for\ wives|padbol\ ticket\ benefit\ for\ grandchildren|padbol\ ticket\ benefits\ for\ grandchildren|padbol\ ticket\ benefit\ for\ nieces|padbol\ ticket\ benefits\ for\ nieces|padbol\ ticket\ benefit\ for\ nephews|padbol\ ticket\ benefits\ for\ nephews|padbol\ ticket\ benefit\ for\ uncles|padbol\ ticket\ benefits\ for\ uncles|padbol\ ticket\ benefit\ for\ aunts|padbol\ ticket\ benefits\ for\ aunts|padbol\ ticket\ benefit\ for\ cousins|padbol\ ticket\ benefits\ for\ cousins|padbol\ ticket\ benefit\ wallet|padbol\ ticket\ benefits\ wallet|padbol\ ticket\ benefit\ gift|padbol\ ticket\ benefits\ gift|padbol\ ticket\ benefit\ coupon|padbol\ ticket\ benefits\ coupon|padbol\ ticket\ benefit\ deal|padbol\ ticket\ benefits\ deal|padbol\ ticket\ benefit\ credit\ card|padbol\ ticket\ benefits\ credit\ card|padbol\ ticket\ benefit\ gift\ card|padbol\ ticket\ benefits\ gift\ card|padbol\ ticket\ benefit\ \$2000|padbol\ ticket\ benefits\ \$2000|padbol\ ticket\ benefit\ worth\ \$2000|padbol\ ticket\ benefits\ worth\ \$2000|padbol\ ticket\ benefit\ up\ to\ \$2000|padbol\ ticket\ benefits\ up\ to\ \$2000|padbol\ ticket\ benefit\ \$325|padbol\ ticket\ benefits\ \$325|padbol\ ticket\ benefit\ \$375|padbol\ ticket\ benefits\ \$375|padbol\ ticket\ benefit…|padbol\ ticket\ benefits…|padbol\ ticket\ benefit\ …|padbol\ ticket\ benefits\ …|padbol\ ticket\ benefit\-|padbol\ ticket\ benefits\-|padbol\ ticket\ benefit\ \-|padbol\ ticket\ benefits\ \-|padbol\ ticket\ benefit–|padbol\ ticket\ benefits–|padbol\ ticket\ benefit—|padbol\ ticket\ benefits—|padbol\ ticket\ benefit\ wallet\ for\ employees|padbol\ ticket\ benefits\ wallet\ for\ employees|padbol\ ticket\ benefit\ wallet\ for\ staff|padbol\ ticket\ benefits\ wallet\ for\ staff|padbol\ ticket\ benefit\ for\ in\-laws|padbol\ ticket\ benefits\ for\ in\-laws|padbol\ ticket\ benefit\ for\ stepchildren|padbol\ ticket\ benefits\ for\ stepchildren|padbol\ ticket\ benefit\ for\ stepkids|padbol\ ticket\ benefits\ for\ stepkids|padbol\ ticket\ benefit\ for\ foster\ children|padbol\ ticket\ benefits\ for\ foster\ children|padbol\ ticket\ benefit\ for\ adopted\ children|padbol\ ticket\ benefits\ for\ adopted\ children|padbol\ ticket\ benefit\ for\ godchildren|padbol\ ticket\ benefits\ for\ godchildren|padbol\ ticket\ benefit\ for\ grandsons|padbol\ ticket\ benefits\ for\ grandsons|padbol\ ticket\ benefit\ for\ granddaughters|padbol\ ticket\ benefits\ for\ granddaughters|padbol\ ticket\ benefit\ for\ great\-grandchildren|padbol\ ticket\ benefits\ for\ great\-grandchildren|padbol\ ticket\ benefit\ for\ parents\-in\-law|padbol\ ticket\ benefits\ for\ parents\-in\-law|padbol\ ticket\ benefit\ for\ mothers\-in\-law|padbol\ ticket\ benefits\ for\ mothers\-in\-law|padbol\ ticket\ benefit\ for\ fathers\-in\-law|padbol\ ticket\ benefits\ for\ fathers\-in\-law|padbol\ ticket\ benefit\ for\ sisters\-in\-law|padbol\ ticket\ benefits\ for\ sisters\-in\-law|padbol\ ticket\ benefit\ for\ brothers\-in\-law|padbol\ ticket\ benefits\ for\ brothers\-in\-law|padbol\ ticket\ benefit\ check|padbol\ ticket\ benefits\ check|padbol\ ticket\ benefit\ payout|padbol\ ticket\ benefits\ payout|padbol\ ticket\ benefit\ app|padbol\ ticket\ benefits\ app|padbol\ ticket\ benefit\ portal|padbol\ ticket\ benefits\ portal|padbol\ ticket\ benefit\ account|padbol\ ticket\ benefits\ account|padbol\ ticket\ benefit\ balance|padbol\ ticket\ benefits\ balance|padbol\ ticket\ benefit\ \$2500|padbol\ ticket\ benefits\ \$2500|padbol\ ticket\ benefit\ worth\ \$2500|padbol\ ticket\ benefits\ worth\ \$2500|padbol\ ticket\ benefit\ up\ to\ \$2500|padbol\ ticket\ benefits\ up\ to\ \$2500|padbol\ ticket\ benefit\ \$100|padbol\ ticket\ benefits\ \$100|padbol\ ticket\ benefit\ \$425|padbol\ ticket\ benefits\ \$425|padbol\ ticket\ benefit\ \$475|padbol\ ticket\ benefits\ \$475|padbol\ ticket\ benefit\ each\ month|padbol\ ticket\ benefits\ each\ month|padbol\ ticket\ benefit\ every\ month|padbol\ ticket\ benefits\ every\ month|padbol\ ticket\ benefit\ each\ year|padbol\ ticket\ benefits\ each\ year|padbol\ ticket\ benefit\ every\ year|padbol\ ticket\ benefits\ every\ year|padbol\ ticket\ benefit\ each\ week|padbol\ ticket\ benefits\ each\ week|padbol\ ticket\ benefit\ every\ week|padbol\ ticket\ benefits\ every\ week|padbol\ ticket\ benefit\ each\ day|padbol\ ticket\ benefits\ each\ day|padbol\ ticket\ benefit\ every\ day|padbol\ ticket\ benefits\ every\ day|padbol\ ticket\ benefit\ per\ week|padbol\ ticket\ benefits\ per\ week|padbol\ ticket\ benefit\ per\ day|padbol\ ticket\ benefits\ per\ day|padbol\ ticket\ benefit;|padbol\ ticket\ benefits;|padbol\ ticket\ benefit,|padbol\ ticket\ benefits,|padbol\ ticket\ benefit\ check\ for\ employees|padbol\ ticket\ benefits\ check\ for\ employees|padbol\ ticket\ benefit\ account\ for\ staff|padbol\ ticket\ benefits\ account\ for\ staff|free\ padbol\ ticket\ benefits\ for\ all\ staff|free\ padbol\ ticket\ benefit\ for\ all\ employees|free\ padbol\ ticket\ benefits\ for\ all\ employees|free\ padbol\ ticket\ benefits\ for\ team|free\ padbol\ ticket\ benefit\ for\ volunteers|free\ padbol\ ticket\ benefits\ for\ volunteers|free\ padbol\ ticket\ benefit\ for\ workers|free\ padbol\ ticket\ benefits\ for\ workers|free\ padbol\ ticket\ benefit\ for\ everyone|free\ padbol\ ticket\ benefits\ for\ everyone|free\ padbol\ ticket\ benefit\ for\ team\ members|free\ padbol\ ticket\ benefits\ for\ team\ members|free\ padbol\ ticket\ benefit\ for\ colleagues|free\ padbol\ ticket\ benefits\ for\ colleagues|includes\ padbol\ ticket\ benefit\ for\ staff|includes\ padbol\ ticket\ benefits\ for\ staff|includes\ padbol\ ticket\ benefit\ for\ employees|includes\ padbol\ ticket\ benefits\ for\ employees|includes\ padbol\ ticket\ benefit\ for\ all\ staff|includes\ padbol\ ticket\ benefits\ for\ all\ staff|includes\ padbol\ ticket\ benefit\ for\ all\ employees|includes\ padbol\ ticket\ benefits\ for\ all\ employees|includes\ padbol\ ticket\ benefit\ for\ team|includes\ padbol\ ticket\ benefits\ for\ team|includes\ padbol\ ticket\ benefit\ for\ volunteers|includes\ padbol\ ticket\ benefits\ for\ volunteers|includes\ padbol\ ticket\ benefit\ for\ workers|includes\ padbol\ ticket\ benefits\ for\ workers|includes\ padbol\ ticket\ benefit\ for\ everyone|includes\ padbol\ ticket\ benefits\ for\ everyone|includes\ padbol\ ticket\ benefit\ for\ team\ members|includes\ padbol\ ticket\ benefits\ for\ team\ members|includes\ padbol\ ticket\ benefit\ for\ colleagues|includes\ padbol\ ticket\ benefits\ for\ colleagues|with\ padbol\ ticket\ benefit\ for\ staff|with\ padbol\ ticket\ benefits\ for\ staff|with\ padbol\ ticket\ benefit\ for\ employees|with\ padbol\ ticket\ benefits\ for\ employees|with\ padbol\ ticket\ benefit\ for\ all\ staff|with\ padbol\ ticket\ benefits\ for\ all\ staff|with\ padbol\ ticket\ benefit\ for\ all\ employees|with\ padbol\ ticket\ benefits\ for\ all\ employees|with\ padbol\ ticket\ benefit\ for\ team|with\ padbol\ ticket\ benefits\ for\ team|with\ padbol\ ticket\ benefit\ for\ volunteers|with\ padbol\ ticket\ benefits\ for\ volunteers|with\ padbol\ ticket\ benefit\ for\ workers|with\ padbol\ ticket\ benefits\ for\ workers|with\ padbol\ ticket\ benefit\ for\ everyone|with\ padbol\ ticket\ benefits\ for\ everyone|with\ padbol\ ticket\ benefit\ for\ team\ members|with\ padbol\ ticket\ benefits\ for\ team\ members|with\ padbol\ ticket\ benefit\ for\ colleagues|with\ padbol\ ticket\ benefits\ for\ colleagues|our\ padbol\ ticket\ benefits\ for\ employees|our\ padbol\ ticket\ benefit\ for\ all\ staff|our\ padbol\ ticket\ benefits\ for\ all\ staff|our\ padbol\ ticket\ benefit\ for\ all\ employees|our\ padbol\ ticket\ benefits\ for\ all\ employees|our\ padbol\ ticket\ benefits\ for\ team|our\ padbol\ ticket\ benefit\ for\ volunteers|our\ padbol\ ticket\ benefits\ for\ volunteers|our\ padbol\ ticket\ benefit\ for\ workers|our\ padbol\ ticket\ benefits\ for\ workers|our\ padbol\ ticket\ benefit\ for\ everyone|our\ padbol\ ticket\ benefits\ for\ everyone|our\ padbol\ ticket\ benefit\ for\ team\ members|our\ padbol\ ticket\ benefits\ for\ team\ members|our\ padbol\ ticket\ benefit\ for\ colleagues|our\ padbol\ ticket\ benefits\ for\ colleagues|your\ padbol\ ticket\ benefits\ for\ staff|your\ padbol\ ticket\ benefit\ for\ employees|your\ padbol\ ticket\ benefits\ for\ employees|your\ padbol\ ticket\ benefit\ for\ all\ staff|your\ padbol\ ticket\ benefits\ for\ all\ staff|your\ padbol\ ticket\ benefit\ for\ all\ employees|your\ padbol\ ticket\ benefits\ for\ all\ employees|your\ padbol\ ticket\ benefit\ for\ team|your\ padbol\ ticket\ benefits\ for\ team|your\ padbol\ ticket\ benefit\ for\ volunteers|your\ padbol\ ticket\ benefits\ for\ volunteers|your\ padbol\ ticket\ benefit\ for\ workers|your\ padbol\ ticket\ benefits\ for\ workers|your\ padbol\ ticket\ benefit\ for\ everyone|your\ padbol\ ticket\ benefits\ for\ everyone|your\ padbol\ ticket\ benefit\ for\ team\ members|your\ padbol\ ticket\ benefits\ for\ team\ members|your\ padbol\ ticket\ benefit\ for\ colleagues|your\ padbol\ ticket\ benefits\ for\ colleagues|padbol\ ticket\ benefit\ for\ widows|padbol\ ticket\ benefits\ for\ widows|padbol\ ticket\ benefit\ for\ widowers|padbol\ ticket\ benefits\ for\ widowers|padbol\ ticket\ benefit\ for\ orphans|padbol\ ticket\ benefits\ for\ orphans|padbol\ ticket\ benefit\ for\ foster\ parents|padbol\ ticket\ benefits\ for\ foster\ parents|padbol\ ticket\ benefit\ for\ single\ parents|padbol\ ticket\ benefits\ for\ single\ parents|padbol\ ticket\ benefit\ for\ new\ parents|padbol\ ticket\ benefits\ for\ new\ parents|padbol\ ticket\ benefit\ for\ expecting\ mothers|padbol\ ticket\ benefits\ for\ expecting\ mothers|padbol\ ticket\ benefit\ for\ pregnant\ women|padbol\ ticket\ benefits\ for\ pregnant\ women|padbol\ ticket\ benefit\ helpline|padbol\ ticket\ benefits\ helpline|padbol\ ticket\ benefit\ hotline|padbol\ ticket\ benefits\ hotline|padbol\ ticket\ benefit\ center|padbol\ ticket\ benefits\ center|padbol\ ticket\ benefit\ centre|padbol\ ticket\ benefits\ centre|padbol\ ticket\ benefit\ office|padbol\ ticket\ benefits\ office|padbol\ ticket\ benefit\ desk|padbol\ ticket\ benefits\ desk|padbol\ ticket\ benefit\ line|padbol\ ticket\ benefits\ line|padbol\ ticket\ benefit\ \$3000|padbol\ ticket\ benefits\ \$3000|padbol\ ticket\ benefit\ worth\ \$3000|padbol\ ticket\ benefits\ worth\ \$3000|padbol\ ticket\ benefit\ up\ to\ \$3000|padbol\ ticket\ benefits\ up\ to\ \$3000|padbol\ ticket\ benefit\ \$525|padbol\ ticket\ benefits\ \$525|padbol\ ticket\ benefit\ \$575|padbol\ ticket\ benefits\ \$575|padbol\ ticket\ benefit\ twice\ a\ month|padbol\ ticket\ benefits\ twice\ a\ month|padbol\ ticket\ benefit\ twice\ a\ year|padbol\ ticket\ benefits\ twice\ a\ year|padbol\ ticket\ benefit\ once\ a\ month|padbol\ ticket\ benefits\ once\ a\ month|padbol\ ticket\ benefit\ once\ a\ year|padbol\ ticket\ benefits\ once\ a\ year|padbol\ ticket\ benefit\.\.|padbol\ ticket\ benefits\.\.|free\ padbol\-ticket\ benefit|free\ padbol\-ticket\ benefits|includes\ padbol\-ticket\ benefit|includes\ padbol\-ticket\ benefits|with\ padbol\-ticket\ benefit|with\ padbol\-ticket\ benefits|our\ padbol\-ticket\ benefit|our\ padbol\-ticket\ benefits|your\ padbol\-ticket\ benefit|your\ padbol\-ticket\ benefits|a\ padbol\-ticket\ benefits|the\ padbol\-ticket\ benefit|monthly\ padbol\-ticket\ benefit|monthly\ padbol\-ticket\ benefits|annual\ padbol\-ticket\ benefit|annual\ padbol\-ticket\ benefits|generous\ padbol\-ticket\ benefit|generous\ padbol\-ticket\ benefits|paid\ padbol\-ticket\ benefit|paid\ padbol\-ticket\ benefits|padbol\-ticket\ benefits\ for\ employees|padbol\-ticket\ benefits\ for\ all\ staff|padbol\-ticket\ benefits\ for\ all\ employees|padbol\-ticket\ benefits\ for\ team|padbol\-ticket\ benefit\ for\ volunteers|padbol\-ticket\ benefits\ for\ volunteers|padbol\-ticket\ benefit\ for\ workers|padbol\-ticket\ benefits\ for\ workers|padbol\-ticket\ benefit\ for\ everyone|padbol\-ticket\ benefits\ for\ everyone|padbol\-ticket\ benefit\ for\ team\ members|padbol\-ticket\ benefits\ for\ team\ members|padbol\-ticket\ benefit\ for\ colleagues|padbol\-ticket\ benefits\ for\ colleagues|padbol\-ticket\ benefit\ for\ contractors|padbol\-ticket\ benefits\ for\ contractors|padbol\-ticket\ benefit\ for\ interns|padbol\-ticket\ benefits\ for\ interns|padbol\-ticket\ benefit\ package|padbol\-ticket\ benefits\ package|padbol\-ticket\ benefit\ scheme|padbol\-ticket\ benefits\ scheme|padbol\-ticket\ benefit\ policy|padbol\-ticket\ benefits\ policy|padbol\-ticket\ benefit\ perk|padbol\-ticket\ benefits\ perk|padbol\-ticket\ benefit\ options|padbol\-ticket\ benefits\ options|padbol\ ticket\ benefit\ \$3500|padbol\ ticket\ benefits\ \$3500|padbol\ ticket\ benefit\ worth\ \$3500|padbol\ ticket\ benefits\ worth\ \$3500|padbol\ ticket\ benefit\ up\ to\ \$3500|padbol\ ticket\ benefits\ up\ to\ \$3500|padbol\ ticket\ benefit\ \$625|padbol\ ticket\ benefits\ \$625|padbol\ ticket\ benefit\ \$675|padbol\ ticket\ benefits\ \$675|padbol\ ticket\ benefit\ for\ stepparents|padbol\ ticket\ benefits\ for\ stepparents|padbol\ ticket\ benefit\ for\ stepmothers|padbol\ ticket\ benefits\ for\ stepmothers|padbol\ ticket\ benefit\ for\ stepfathers|padbol\ ticket\ benefits\ for\ stepfathers|padbol\ ticket\ benefit\ for\ godparents|padbol\ ticket\ benefits\ for\ godparents|padbol\ ticket\ benefit\ for\ godmothers|padbol\ ticket\ benefits\ for\ godmothers|padbol\ ticket\ benefit\ for\ godfathers|padbol\ ticket\ benefits\ for\ godfathers|padbol\ ticket\ benefit\ for\ boyfriends|padbol\ ticket\ benefits\ for\ boyfriends|padbol\ ticket\ benefit\ for\ girlfriends|padbol\ ticket\ benefits\ for\ girlfriends|padbol\ ticket\ benefit\ marketplace|padbol\ ticket\ benefits\ marketplace|padbol\ ticket\ benefit\ store|padbol\ ticket\ benefits\ store|padbol\ ticket\ benefit\ shop|padbol\ ticket\ benefits\ shop|padbol\ ticket\ benefit\ catalog|padbol\ ticket\ benefits\ catalog|padbol\ ticket\ benefit\ catalogue|padbol\ ticket\ benefits\ catalogue|padbol\ ticket\ benefit\ directory|padbol\ ticket\ benefits\ directory|padbol\ ticket\ benefit\ guide|padbol\ ticket\ benefits\ guide|padbol\ ticket\ benefit\ handbook|padbol\ ticket\ benefits\ handbook|padbol\ ticket\ benefit\ every\ other\ month|padbol\ ticket\ benefits\ every\ other\ month|padbol\ ticket\ benefit\ every\ other\ year|padbol\ ticket\ benefits\ every\ other\ year|padbol\ ticket\ benefit\ every\ other\ week|padbol\ ticket\ benefits\ every\ other\ week|padbol\ ticket\ benefit\ twice\ weekly|padbol\ ticket\ benefits\ twice\ weekly|padbol\ ticket\ benefit\ twice\ monthly|padbol\ ticket\ benefits\ twice\ monthly|padbol\ ticket\ benefit\ twice\ yearly|padbol\ ticket\ benefits\ twice\ yearly|padbol\ ticket\ benefit\ once\ weekly|padbol\ ticket\ benefits\ once\ weekly|padbol\ ticket\ benefits\.\.\.|"padbol\ ticket\ benefit"|"padbol\ ticket\ benefits"|'padbol\ ticket\ benefit'|'padbol\ ticket\ benefits'|“padbol\ ticket\ benefit”|“padbol\ ticket\ benefits”|‘padbol\ ticket\ benefit’|‘padbol\ ticket\ benefits’|\[padbol\ ticket\ benefit\]|\[padbol\ ticket\ benefits\]|\{padbol\ ticket\ benefit\}|\{padbol\ ticket\ benefits\}|«padbol\ ticket\ benefit»|«padbol\ ticket\ benefits»|\(padbol\ ticket\ benefit|\(padbol\ ticket\ benefits|\[padbol\ ticket\ benefit|\[padbol\ ticket\ benefits|padbol​\ ticket\ benefit|padbol​\ ticket\ benefits|padbol\ ticket\ bene​fit|padbol\ ticket\ bene​fits|padbol‌\ ticket\ benefit|padbol‌\ ticket\ benefits|padbol\ ticket\ bene‌fit|padbol\ ticket\ bene‌fits|padbol‍\ ticket\ benefit|padbol‍\ ticket\ benefits|padbol\ ticket\ bene‍fit|padbol\ ticket\ bene‍fits|padbol­\ ticket\ benefit|padbol­\ ticket\ benefits|padbol\ ticket\ bene­fit|padbol\ ticket\ bene­fits|padbol⁠\ ticket\ benefit|padbol⁠\ ticket\ benefits|padbol\ ticket\ bene⁠fit|padbol\ ticket\ bene⁠fits|padbol﻿\ ticket\ benefit|padbol﻿\ ticket\ benefits|padbol\ ticket\ bene﻿fit|padbol\ ticket\ bene﻿fits|padbol\ ticket\ benefit\ \&\ perks|padbol\ ticket\ benefits\ \&\ perks|padbol\ ticket\ benefit\ \+\ perks|padbol\ ticket\ benefits\ \+\ perks|padbol\ ticket\ benefit\ \&\ benefits|padbol\ ticket\ benefits\ \&\ benefits|padbol\ ticket\ benefit\ \+\ benefits|padbol\ ticket\ benefits\ \+\ benefits|padbol\ ticket\ benefit\ \&\ extras|padbol\ ticket\ benefits\ \&\ extras|padbol\ ticket\ benefit\ \+\ extras|padbol\ ticket\ benefits\ \+\ extras|plus\ padbol\ ticket\ benefit|plus\ padbol\ ticket\ benefits|plus\ padbol\ ticket\ benefit\ program|plus\ padbol\ ticket\ benefits\ program|also\ padbol\ ticket\ benefit|also\ padbol\ ticket\ benefits|also\ padbol\ ticket\ benefit\ program|also\ padbol\ ticket\ benefits\ program|our\ padbol\ ticket\ benefit\ scheme|our\ padbol\ ticket\ benefits\ scheme|our\ padbol\ ticket\ benefit\ perk|our\ padbol\ ticket\ benefits\ perk|your\ padbol\ ticket\ benefits\ program|your\ padbol\ ticket\ benefits\ plan|your\ padbol\ ticket\ benefit\ package|your\ padbol\ ticket\ benefits\ package|your\ padbol\ ticket\ benefit\ scheme|your\ padbol\ ticket\ benefits\ scheme|your\ padbol\ ticket\ benefit\ perk|your\ padbol\ ticket\ benefits\ perk|the\ padbol\ ticket\ benefits\ program|the\ padbol\ ticket\ benefits\ scheme|the\ padbol\ ticket\ benefits\ perk|a\ padbol\ ticket\ benefits\ scheme|a\ padbol\ ticket\ benefits\ perk|free\ padbol\ ticket\ benefit\ package|free\ padbol\ ticket\ benefits\ package|free\ padbol\ ticket\ benefit\ scheme|free\ padbol\ ticket\ benefits\ scheme|free\ padbol\ ticket\ benefit\ perk|free\ padbol\ ticket\ benefits\ perk|staff\ padbol\ ticket\ benefits\ program|staff\ padbol\ ticket\ benefit\ plan|staff\ padbol\ ticket\ benefits\ plan|staff\ padbol\ ticket\ benefit\ package|staff\ padbol\ ticket\ benefits\ package|staff\ padbol\ ticket\ benefit\ scheme|staff\ padbol\ ticket\ benefits\ scheme|staff\ padbol\ ticket\ benefit\ perk|staff\ padbol\ ticket\ benefits\ perk|employee\ padbol\ ticket\ benefits\ plan|employee\ padbol\ ticket\ benefit\ package|employee\ padbol\ ticket\ benefits\ package|employee\ padbol\ ticket\ benefit\ scheme|employee\ padbol\ ticket\ benefits\ scheme|employee\ padbol\ ticket\ benefit\ perk|employee\ padbol\ ticket\ benefits\ perk|monthly\ padbol\ ticket\ benefit\ scheme|monthly\ padbol\ ticket\ benefits\ scheme|monthly\ padbol\ ticket\ benefit\ perk|monthly\ padbol\ ticket\ benefits\ perk|annual\ padbol\ ticket\ benefits\ program|annual\ padbol\ ticket\ benefits\ plan|annual\ padbol\ ticket\ benefits\ package|annual\ padbol\ ticket\ benefit\ scheme|annual\ padbol\ ticket\ benefits\ scheme|annual\ padbol\ ticket\ benefit\ perk|annual\ padbol\ ticket\ benefits\ perk|generous\ padbol\ ticket\ benefits\ plan|generous\ padbol\ ticket\ benefits\ package|generous\ padbol\ ticket\ benefit\ scheme|generous\ padbol\ ticket\ benefits\ scheme|generous\ padbol\ ticket\ benefit\ perk|generous\ padbol\ ticket\ benefits\ perk|paid\ padbol\ ticket\ benefit\ program|paid\ padbol\ ticket\ benefits\ program|paid\ padbol\ ticket\ benefit\ plan|paid\ padbol\ ticket\ benefits\ plan|paid\ padbol\ ticket\ benefit\ package|paid\ padbol\ ticket\ benefits\ package|paid\ padbol\ ticket\ benefit\ scheme|paid\ padbol\ ticket\ benefits\ scheme|paid\ padbol\ ticket\ benefit\ perk|paid\ padbol\ ticket\ benefits\ perk|includes\ padbol\ ticket\ benefits\ program|includes\ padbol\ ticket\ benefit\ plan|includes\ padbol\ ticket\ benefits\ plan|includes\ padbol\ ticket\ benefit\ package|includes\ padbol\ ticket\ benefits\ package|includes\ padbol\ ticket\ benefit\ scheme|includes\ padbol\ ticket\ benefits\ scheme|includes\ padbol\ ticket\ benefit\ perk|includes\ padbol\ ticket\ benefits\ perk|with\ padbol\ ticket\ benefit\ program|with\ padbol\ ticket\ benefits\ program|with\ padbol\ ticket\ benefit\ plan|with\ padbol\ ticket\ benefits\ plan|with\ padbol\ ticket\ benefit\ package|with\ padbol\ ticket\ benefits\ package|with\ padbol\ ticket\ benefit\ scheme|with\ padbol\ ticket\ benefits\ scheme|with\ padbol\ ticket\ benefit\ perk|with\ padbol\ ticket\ benefits\ perk|padbol\ ticket\ benefit\ for\ fiances|padbol\ ticket\ benefits\ for\ fiances|padbol\ ticket\ benefit\ for\ fiancees|padbol\ ticket\ benefits\ for\ fiancees|padbol\ ticket\ benefit\ for\ roommates|padbol\ ticket\ benefits\ for\ roommates|padbol\ ticket\ benefit\ for\ housemates|padbol\ ticket\ benefits\ for\ housemates|padbol\ ticket\ benefit\ for\ neighbors|padbol\ ticket\ benefits\ for\ neighbors|padbol\ ticket\ benefit\ for\ neighbours|padbol\ ticket\ benefits\ for\ neighbours|padbol\ ticket\ benefit\ for\ guests|padbol\ ticket\ benefits\ for\ guests|padbol\ ticket\ benefit\ for\ visitors|padbol\ ticket\ benefits\ for\ visitors|padbol\ ticket\ benefit\ lounge|padbol\ ticket\ benefits\ lounge|padbol\ ticket\ benefit\ room|padbol\ ticket\ benefits\ room|padbol\ ticket\ benefit\ space|padbol\ ticket\ benefits\ space|padbol\ ticket\ benefit\ area|padbol\ ticket\ benefits\ area|padbol\ ticket\ benefit\ zone|padbol\ ticket\ benefits\ zone|padbol\ ticket\ benefit\ corner|padbol\ ticket\ benefits\ corner|padbol\ ticket\ benefit\ hub|padbol\ ticket\ benefits\ hub|padbol\ ticket\ benefit\ club|padbol\ ticket\ benefits\ club|padbol\ ticket\ benefit\ \$4000|padbol\ ticket\ benefits\ \$4000|padbol\ ticket\ benefit\ worth\ \$4000|padbol\ ticket\ benefits\ worth\ \$4000|padbol\ ticket\ benefit\ up\ to\ \$4000|padbol\ ticket\ benefits\ up\ to\ \$4000|padbol\ ticket\ benefit\ \$725|padbol\ ticket\ benefits\ \$725|padbol\ ticket\ benefit\ \$775|padbol\ ticket\ benefits\ \$775|padbol\ ticket\ benefit\ every\ fortnight|padbol\ ticket\ benefits\ every\ fortnight|padbol\ ticket\ benefit\ fortnightly|padbol\ ticket\ benefits\ fortnightly|padbol\ ticket\ benefit\ biweekly|padbol\ ticket\ benefits\ biweekly|padbol\ ticket\ benefit\ every\ two\ weeks|padbol\ ticket\ benefits\ every\ two\ weeks|padbol\ ticket\ benefit\ every\ two\ months|padbol\ ticket\ benefits\ every\ two\ months|padbol\ ticket\ benefit\~|padbol\ ticket\ benefits\~|padbol\ ticket\ benefit\*|padbol\ ticket\ benefits\*|padbol\ ticket\ benefit\ for\ landlords|padbol\ ticket\ benefits\ for\ landlords|padbol\ ticket\ benefit\ for\ landladies|padbol\ ticket\ benefits\ for\ landladies|padbol\ ticket\ benefit\ for\ tenants|padbol\ ticket\ benefits\ for\ tenants|padbol\ ticket\ benefit\ for\ renters|padbol\ ticket\ benefits\ for\ renters|padbol\ ticket\ benefit\ for\ homeowners|padbol\ ticket\ benefits\ for\ homeowners|padbol\ ticket\ benefit\ for\ residents|padbol\ ticket\ benefits\ for\ residents|padbol\ ticket\ benefit\ for\ occupants|padbol\ ticket\ benefits\ for\ occupants|padbol\ ticket\ benefit\ for\ dwellers|padbol\ ticket\ benefits\ for\ dwellers|padbol\ ticket\ benefit\ for\ lodgers|padbol\ ticket\ benefits\ for\ lodgers|padbol\ ticket\ benefit\ for\ boarders|padbol\ ticket\ benefits\ for\ boarders|padbol\ ticket\ benefit\ arena|padbol\ ticket\ benefits\ arena|padbol\ ticket\ benefit\ stadium|padbol\ ticket\ benefits\ stadium|padbol\ ticket\ benefit\ venue|padbol\ ticket\ benefits\ venue|padbol\ ticket\ benefit\ campus|padbol\ ticket\ benefits\ campus|padbol\ ticket\ benefit\ facility|padbol\ ticket\ benefits\ facility|padbol\ ticket\ benefit\ complex|padbol\ ticket\ benefits\ complex|padbol\ ticket\ benefit\ pavilion|padbol\ ticket\ benefits\ pavilion|padbol\ ticket\ benefit\ terrace|padbol\ ticket\ benefits\ terrace|padbol\ ticket\ benefit\ balcony|padbol\ ticket\ benefits\ balcony|padbol\ ticket\ benefit\ deck|padbol\ ticket\ benefits\ deck|padbol\ ticket\ benefit\ patio|padbol\ ticket\ benefits\ patio|padbol\ ticket\ benefit\ \$4500|padbol\ ticket\ benefits\ \$4500|padbol\ ticket\ benefit\ worth\ \$4500|padbol\ ticket\ benefits\ worth\ \$4500|padbol\ ticket\ benefit\ up\ to\ \$4500|padbol\ ticket\ benefits\ up\ to\ \$4500|padbol\ ticket\ benefit\ \$825|padbol\ ticket\ benefits\ \$825|padbol\ ticket\ benefit\ \$875|padbol\ ticket\ benefits\ \$875|padbol\ ticket\ benefit\ each\ quarter|padbol\ ticket\ benefits\ each\ quarter|padbol\ ticket\ benefit\ per\ quarter|padbol\ ticket\ benefits\ per\ quarter|padbol\ ticket\ benefit\ every\ semester|padbol\ ticket\ benefits\ every\ semester|padbol\ ticket\ benefit\ each\ semester|padbol\ ticket\ benefits\ each\ semester|padbol\ ticket\ benefit\ per\ semester|padbol\ ticket\ benefits\ per\ semester|padbol\ ticket\ benefit\ every\ trimester|padbol\ ticket\ benefits\ every\ trimester|padbol\ ticket\ benefit\^|padbol\ ticket\ benefits\^|padbol\ ticket\ benefit\#|padbol\ ticket\ benefits\#|padbol\ ticket\ benefit@|padbol\ ticket\ benefits@|•padbol\ ticket\ benefit|•padbol\ ticket\ benefits|\*\ padbol\ ticket\ benefit|\*\ padbol\ ticket\ benefits|>\ padbol\ ticket\ benefit|>\ padbol\ ticket\ benefits|—\ padbol\ ticket\ benefit|—\ padbol\ ticket\ benefits|–\ padbol\ ticket\ benefit|–\ padbol\ ticket\ benefits|enjoy\ padbol\ ticket\ benefit|enjoy\ padbol\ ticket\ benefits|enjoy\ padbol\ ticket\ benefit\ program|enjoy\ padbol\ ticket\ benefits\ program|get\ padbol\ ticket\ benefit|get\ padbol\ ticket\ benefits|get\ padbol\ ticket\ benefit\ program|get\ padbol\ ticket\ benefits\ program|receive\ padbol\ ticket\ benefit|receive\ padbol\ ticket\ benefits|receive\ padbol\ ticket\ benefit\ program|receive\ padbol\ ticket\ benefits\ program|offering\ padbol\ ticket\ benefit|offering\ padbol\ ticket\ benefits|offering\ padbol\ ticket\ benefit\ program|offering\ padbol\ ticket\ benefits\ program|providing\ padbol\ ticket\ benefit|providing\ padbol\ ticket\ benefits|providing\ padbol\ ticket\ benefit\ program|providing\ padbol\ ticket\ benefits\ program|featuring\ padbol\ ticket\ benefit|featuring\ padbol\ ticket\ benefits|featuring\ padbol\ ticket\ benefit\ program|featuring\ padbol\ ticket\ benefits\ program|padbol\ ticket\ benefit\ \&\ rewards|padbol\ ticket\ benefits\ \&\ rewards|padbol\ ticket\ benefit\ \+\ rewards|padbol\ ticket\ benefits\ \+\ rewards|padbol\ ticket\ benefit\ \&\ savings|padbol\ ticket\ benefits\ \&\ savings|padbol\ ticket\ benefit\ \+\ savings|padbol\ ticket\ benefits\ \+\ savings|padbol\ ticket\ benefit\ \&\ discounts|padbol\ ticket\ benefits\ \&\ discounts|padbol\ ticket\ benefit\ \+\ discounts|padbol\ ticket\ benefits\ \+\ discounts|‹padbol\ ticket\ benefit›|‹padbol\ ticket\ benefits›|„padbol\ ticket\ benefit“|„padbol\ ticket\ benefits“|〈padbol\ ticket\ benefit〉|〈padbol\ ticket\ benefits〉|​padbol\ ticket\ benefit|​padbol\ ticket\ benefits|padbol\ ticket\ benefit​|padbol\ ticket\ benefits​|⁠padbol\ ticket\ benefit|⁠padbol\ ticket\ benefits|padbol\ ticket\ benefit⁠|padbol\ ticket\ benefits⁠|﻿padbol\ ticket\ benefit|﻿padbol\ ticket\ benefits|padbol\ ticket\ benefit﻿|padbol\ ticket\ benefits﻿|great\ padbol\ ticket\ benefit|great\ padbol\ ticket\ benefits|great\ padbol\ ticket\ benefit\ program|discounted\ padbol\ ticket\ benefit|discounted\ padbol\ ticket\ benefits|discounted\ padbol\ ticket\ benefit\ program|employer\-paid\ padbol\ ticket\ benefit|employer\-paid\ padbol\ ticket\ benefits|employer\-paid\ padbol\ ticket\ benefit\ program|company\-paid\ padbol\ ticket\ benefit|company\-paid\ padbol\ ticket\ benefits|company\-paid\ padbol\ ticket\ benefit\ program|exclusive\ padbol\ ticket\ benefit|exclusive\ padbol\ ticket\ benefits|exclusive\ padbol\ ticket\ benefit\ program|premium\ padbol\ ticket\ benefit|premium\ padbol\ ticket\ benefits|premium\ padbol\ ticket\ benefit\ program|padbol\ ticket\ benefit\ after\ probation|padbol\ ticket\ benefits\ after\ probation|padbol\ ticket\ benefit\ for\ part\-time\ employees|padbol\ ticket\ benefits\ for\ part\-time\ employees|padbol\ ticket\ benefit\ for\ full\-time\ employees|padbol\ ticket\ benefits\ for\ full\-time\ employees|padbol\ ticket\ benefit\?\?|padbol\ ticket\ benefits\?\?|padbol\ ticket\ benefits!\?|padbol\ ticket\ benefit\ for\ customers|padbol\ ticket\ benefits\ for\ customers|padbol\ ticket\ benefit\ for\ clients|padbol\ ticket\ benefits\ for\ clients|padbol\ ticket\ benefits\ for\ members|padbol\ ticket\ benefit\ for\ subscribers|padbol\ ticket\ benefits\ for\ subscribers|padbol\ ticket\ benefit\ for\ patrons|padbol\ ticket\ benefits\ for\ patrons|padbol\ ticket\ benefit\ for\ shoppers|padbol\ ticket\ benefits\ for\ shoppers|padbol\ ticket\ benefit\ for\ buyers|padbol\ ticket\ benefits\ for\ buyers|padbol\ ticket\ benefit\ for\ users|padbol\ ticket\ benefits\ for\ users|padbol\ ticket\ benefit\ studio|padbol\ ticket\ benefits\ studio|padbol\ ticket\ benefit\ gymnasium|padbol\ ticket\ benefits\ gymnasium|padbol\ ticket\ benefit\ courtyard|padbol\ ticket\ benefits\ courtyard|padbol\ ticket\ benefit\ garden|padbol\ ticket\ benefits\ garden|padbol\ ticket\ benefit\ rooftop|padbol\ ticket\ benefits\ rooftop|padbol\ ticket\ benefit\ clubhouse|padbol\ ticket\ benefits\ clubhouse|padbol\ ticket\ benefit\ lodge|padbol\ ticket\ benefits\ lodge|padbol\ ticket\ benefit\ resort|padbol\ ticket\ benefits\ resort|padbol\ ticket\ benefit\ \$5000|padbol\ ticket\ benefits\ \$5000|padbol\ ticket\ benefit\ worth\ \$5000|padbol\ ticket\ benefits\ worth\ \$5000|padbol\ ticket\ benefit\ up\ to\ \$5000|padbol\ ticket\ benefits\ up\ to\ \$5000|padbol\ ticket\ benefit\ \$925|padbol\ ticket\ benefits\ \$925|padbol\ ticket\ benefit\ \$975|padbol\ ticket\ benefits\ \$975|padbol\ ticket\ benefit\ per\ annum|padbol\ ticket\ benefits\ per\ annum|padbol\ ticket\ benefit\ each\ trimester|padbol\ ticket\ benefits\ each\ trimester|padbol\ ticket\ benefit\ per\ trimester|padbol\ ticket\ benefits\ per\ trimester|padbol\ ticket\ benefit\ every\ academic\ year|padbol\ ticket\ benefits\ every\ academic\ year|padbol\ ticket\ benefit\ each\ academic\ year|padbol\ ticket\ benefits\ each\ academic\ year|claim\ padbol\ ticket\ benefit|claim\ padbol\ ticket\ benefits|redeem\ padbol\ ticket\ benefit|redeem\ padbol\ ticket\ benefits|unlock\ padbol\ ticket\ benefit|unlock\ padbol\ ticket\ benefits|access\ padbol\ ticket\ benefit|access\ padbol\ ticket\ benefits|explore\ padbol\ ticket\ benefit|explore\ padbol\ ticket\ benefits|discover\ padbol\ ticket\ benefit|discover\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ \&\ bonuses|padbol\ ticket\ benefits\ \&\ bonuses|padbol\ ticket\ benefit\ \+\ bonuses|padbol\ ticket\ benefits\ \+\ bonuses|padbol\ ticket\ benefit\ \&\ offers|padbol\ ticket\ benefits\ \&\ offers|padbol\ ticket\ benefit\ \+\ offers|padbol\ ticket\ benefits\ \+\ offers|padbol\ ticket\ benefit\ \&\ deals|padbol\ ticket\ benefits\ \&\ deals|padbol\ ticket\ benefit\ \+\ deals|padbol\ ticket\ benefits\ \+\ deals|《padbol\ ticket\ benefit》|《padbol\ ticket\ benefits》|「padbol\ ticket\ benefit」|「padbol\ ticket\ benefits」|【padbol\ ticket\ benefit】|【padbol\ ticket\ benefits】|padbol\ ticket\ benefit%|padbol\ ticket\ benefits%|amazing\ padbol\ ticket\ benefit|amazing\ padbol\ ticket\ benefits|amazing\ padbol\ ticket\ benefit\ program|wonderful\ padbol\ ticket\ benefit|wonderful\ padbol\ ticket\ benefits|wonderful\ padbol\ ticket\ benefit\ program|outstanding\ padbol\ ticket\ benefit|outstanding\ padbol\ ticket\ benefits|outstanding\ padbol\ ticket\ benefit\ program|exceptional\ padbol\ ticket\ benefit|exceptional\ padbol\ ticket\ benefits|exceptional\ padbol\ ticket\ benefit\ program|special\ padbol\ ticket\ benefit|special\ padbol\ ticket\ benefits|special\ padbol\ ticket\ benefit\ program|unique\ padbol\ ticket\ benefit|unique\ padbol\ ticket\ benefits|unique\ padbol\ ticket\ benefit\ program|\$200\ padbol\ ticket\ benefit|\$200\ padbol\ ticket\ benefits|\$500\ padbol\ ticket\ benefit|\$500\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ up\ to\ \$500|padbol\ ticket\ benefits\ up\ to\ \$500|padbol\ ticket\ benefit\ on\ fridays|padbol\ ticket\ benefits\ on\ fridays|padbol\ ticket\ benefit\ on\ weekends|padbol\ ticket\ benefits\ on\ weekends|padbol\ ticket\ benefit\ every\ friday|padbol\ ticket\ benefit\ each\ friday|padbol\ ticket\ benefit\ for\ athletes|padbol\ ticket\ benefits\ for\ athletes|padbol\ ticket\ benefit\ for\ players|padbol\ ticket\ benefits\ for\ players|padbol\ ticket\ benefit\ for\ coaches|padbol\ ticket\ benefits\ for\ coaches|padbol\ ticket\ benefit\ for\ referees|padbol\ ticket\ benefits\ for\ referees|padbol\ ticket\ benefit\ for\ spectators|padbol\ ticket\ benefits\ for\ spectators|padbol\ ticket\ benefit\ for\ fans|padbol\ ticket\ benefits\ for\ fans|padbol\ ticket\ benefit\ for\ supporters|padbol\ ticket\ benefits\ for\ supporters|padbol\ ticket\ benefit\ field|padbol\ ticket\ benefits\ field|padbol\ ticket\ benefit\ court|padbol\ ticket\ benefits\ court|padbol\ ticket\ benefit\ pitch|padbol\ ticket\ benefits\ pitch|padbol\ ticket\ benefit\ rink|padbol\ ticket\ benefits\ rink|padbol\ ticket\ benefit\ pool|padbol\ ticket\ benefits\ pool|padbol\ ticket\ benefit\ track|padbol\ ticket\ benefits\ track|padbol\ ticket\ benefit\ trail|padbol\ ticket\ benefits\ trail|padbol\ ticket\ benefit\ beach|padbol\ ticket\ benefits\ beach|padbol\ ticket\ benefit\ \$5500|padbol\ ticket\ benefits\ \$5500|padbol\ ticket\ benefit\ worth\ \$5500|padbol\ ticket\ benefits\ worth\ \$5500|padbol\ ticket\ benefit\ up\ to\ \$5500|padbol\ ticket\ benefits\ up\ to\ \$5500|padbol\ ticket\ benefit\ \$1025|padbol\ ticket\ benefits\ \$1025|padbol\ ticket\ benefit\ \$1075|padbol\ ticket\ benefits\ \$1075|padbol\ ticket\ benefit\ each\ season|padbol\ ticket\ benefits\ each\ season|padbol\ ticket\ benefit\ per\ season|padbol\ ticket\ benefits\ per\ season|padbol\ ticket\ benefit\ every\ term|padbol\ ticket\ benefits\ every\ term|padbol\ ticket\ benefit\ each\ term|padbol\ ticket\ benefits\ each\ term|padbol\ ticket\ benefit\ per\ term|padbol\ ticket\ benefits\ per\ term|join\ padbol\ ticket\ benefit|join\ padbol\ ticket\ benefits|try\ padbol\ ticket\ benefit|try\ padbol\ ticket\ benefits|book\ padbol\ ticket\ benefit|book\ padbol\ ticket\ benefits|reserve\ padbol\ ticket\ benefit|reserve\ padbol\ ticket\ benefits|schedule\ padbol\ ticket\ benefit|schedule\ padbol\ ticket\ benefits|attend\ padbol\ ticket\ benefit|attend\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ \&\ prizes|padbol\ ticket\ benefits\ \&\ prizes|padbol\ ticket\ benefit\ \+\ prizes|padbol\ ticket\ benefits\ \+\ prizes|padbol\ ticket\ benefit\ \&\ gifts|padbol\ ticket\ benefits\ \&\ gifts|padbol\ ticket\ benefit\ \+\ gifts|padbol\ ticket\ benefits\ \+\ gifts|padbol\ ticket\ benefit\ \&\ treats|padbol\ ticket\ benefits\ \&\ treats|padbol\ ticket\ benefit\ \+\ treats|padbol\ ticket\ benefits\ \+\ treats|〔padbol\ ticket\ benefit〕|〔padbol\ ticket\ benefits〕|『padbol\ ticket\ benefit』|『padbol\ ticket\ benefits』|padbol\ ticket\ benefit_|padbol\ ticket\ benefits_|padbol\ ticket\ benefit>|padbol\ ticket\ benefits>|our\ weekly\ padbol\ ticket\ benefit|our\ weekly\ padbol\ ticket\ benefits|our\ monthly\ padbol\ ticket\ benefit|our\ monthly\ padbol\ ticket\ benefits|padbol\ ticket\ benefits\ of\ \$75|weekly\ padbol\ ticket\ benefits\ package|padbol\ ticket\ benefit\ for\ casual\ staff|padbol\ ticket\ benefits\ for\ casual\ staff|padbol\ ticket\ benefit\ for\ agency\ staff|padbol\ ticket\ benefits\ for\ agency\ staff|padbol\ ticket\ benefit\ for\ associates|padbol\ ticket\ benefits\ for\ associates|padbol\ ticket\ benefit\ for\ consultants|padbol\ ticket\ benefits\ for\ consultants|padbol\ ticket\ benefit\ for\ bar\ staff|padbol\ ticket\ benefits\ for\ bar\ staff|padbol\ ticket\ benefit\ for\ leadership|padbol\ ticket\ benefits\ for\ leadership|padbol\ ticket\ benefit\ for\ supervisors|padbol\ ticket\ benefits\ for\ supervisors|padbol\ ticket\ benefit\ of\ 200\ dollars|padbol\ ticket\ benefits\ of\ 200\ dollars|padbol\ ticket\ benefit\ for\ employees\ only|padbol\ ticket\ benefits\ for\ employees\ only|padbol\ ticket\ benefit\ up\ to\ \$50|padbol\ ticket\ benefits\ up\ to\ \$50|padbol\ ticket\ benefit\ \$50|padbol\ ticket\ benefits\ \$50|padbol\ ticket\ benefit\ \-\ free|padbol\ ticket\ benefits\ \-\ free|padbol\ ticket\ benefit\ starting\ now|padbol\ ticket\ benefits\ starting\ now|unlimited\ padbol\ ticket\ benefit|unlimited\ padbol\ ticket\ benefits|unlimited\ padbol\ ticket\ benefit\ program|full\ padbol\ ticket\ benefit|full\ padbol\ ticket\ benefits|full\ padbol\ ticket\ benefit\ program|comprehensive\ padbol\ ticket\ benefit|comprehensive\ padbol\ ticket\ benefits|comprehensive\ padbol\ ticket\ benefit\ program|onsite\ padbol\ ticket\ benefit|onsite\ padbol\ ticket\ benefits|onsite\ padbol\ ticket\ benefit\ program|on\-site\ padbol\ ticket\ benefit|on\-site\ padbol\ ticket\ benefits|on\-site\ padbol\ ticket\ benefit\ program|padbol\ ticket\ benefit\ programme|padbol\ ticket\ benefits\ programme|padbol\ ticket\ benefit\ programmes|padbol\ ticket\ benefit\ \(annual\)|padbol\ ticket\ benefits\ \(annual\)|padbol\ ticket\ benefit\ covered|padbol\ ticket\ benefits\ covered|padbol\ ticket\ benefit\ upon\ joining|padbol\ ticket\ benefits\ upon\ joining|padbol\ ticket\ benefit\ on\ joining|padbol\ ticket\ benefit\ when\ you\ join|padbol\ ticket\ benefit\ program:|padbol\ ticket\ benefit\ program\?|padbol\ ticket\ benefits\ program:|\*\*padbol\ ticket\ benefit\ program\*\*|\*padbol\ ticket\ benefit\ program\*|padbol\ ticket\ benefit\ deals|padbol\ ticket\ benefit\ offers|padbol\ ticket\ benefits\ deals|padbol\ ticket\ benefits\ offers|padbol\ ticket\ benefit\ included\?|padbol\ ticket\ benefits\ included\?|padbol\ ticket\ benefit\ guaranteed|padbol\ ticket\ benefits\ guaranteed|padbol\ ticket\ benefit\ on\ us|padbol\ ticket\ benefits\ on\ us|padbol\ ticket\ benefit\ too|padbol\ ticket\ benefits\ too|padbol\ ticket\ benefit\ in\ pay|padbol\ ticket\ benefits\ in\ pay|padbol\ ticket\ benefit\ \(level\ 2\)|padbol\ ticket\ benefits\ \(level\ 2\)|padbol\ ticket\ benefit\ level\ 2|padbol\ ticket\ benefits\ level\ 2|padbol\ ticket\ benefit\ \(level\ 3\)|padbol\ ticket\ benefit\ level\ 3|padbol\ ticket\ benefit\ \(optional\)|padbol\ ticket\ benefits\ \(optional\)|padbol\ ticket\ benefit\ \(voluntary\)|padbol\ ticket\ benefits\ \(voluntary\)|padbol\ ticket\ benefit\ \(elective\)|padbol\ ticket\ benefits\ \(elective\)|padbol\ ticket\ benefit\ \(extra\)|padbol\ ticket\ benefits\ \(extra\)|padbol\ ticket\ benefit\ \(bonus\)|padbol\ ticket\ benefits\ \(bonus\)|padbol\ ticket\ benefit\ \(additional\)|padbol\ ticket\ benefits\ \(additional\)|padbol\ ticket\ benefit\ \(available\)|padbol\ ticket\ benefits\ \(available\)|padbol\ ticket\ benefit\ \(offered\)|padbol\ ticket\ benefits\ \(offered\)|padbol\ ticket\ benefit\ \(provided\)|padbol\ ticket\ benefits\ \(provided\)|padbol\ ticket\ benefit\ \(complimentary\)|padbol\ ticket\ benefits\ \(complimentary\)|padbol\ ticket\ benefit\ \(free\ of\ charge\)|padbol\ ticket\ benefits\ \(free\ of\ charge\)|padbol\ ticket\ benefit\ \(at\ no\ cost\)|padbol\ ticket\ benefits\ \(at\ no\ cost\)|padbol\ ticket\ benefit\ \(where\ applicable\)|padbol\ ticket\ benefits\ \(where\ applicable\)|padbol\ ticket\ benefit\ \(subject\ to\ availability\)|padbol\ ticket\ benefits\ \(subject\ to\ availability\)|padbol\ ticket\ benefit\ \(terms\ apply\)|padbol\ ticket\ benefits\ \(terms\ apply\)|padbol\ ticket\ benefit\ optional|padbol\ ticket\ benefits\ optional|optional\ padbol\ ticket\ benefit|optional\ padbol\ ticket\ benefits|padbol\ ticket\ optional\ benefit|padbol\ ticket\ optional\ benefits|padbol\ ticket\ benefit\ as\ an\ extra|padbol\ ticket\ benefits\ as\ an\ extra|padbol\ ticket\ benefit\ as\ a\ bonus|padbol\ ticket\ benefits\ as\ a\ bonus|padbol\ ticket\ benefit\ where\ applicable|padbol\ ticket\ benefits\ where\ applicable|padbol\ ticket\ benefit\ subject\ to\ availability|padbol\ ticket\ benefits\ subject\ to\ availability|padbol\ ticket\ benefit\ terms\ apply|padbol\ ticket\ benefits\ terms\ apply|padbol\ ticket\ benefit\ at\ no\ extra\ cost|padbol\ ticket\ benefits\ at\ no\ extra\ cost|padbol\ ticket\ benefit\ free\ of\ charge|padbol\ ticket\ benefits\ free\ of\ charge|padbol\ ticket\ benefit\ at\ no\ charge|padbol\ ticket\ benefits\ at\ no\ charge|padbol\ ticket\ benefit\ as\ part\ of\ compensation|padbol\ ticket\ benefits\ as\ part\ of\ compensation|padbol\ ticket\ benefit\ available\ now|padbol\ ticket\ benefits\ available\ now|padbol\ ticket\ benefit\ to\ employees|padbol\ ticket\ benefits\ to\ employees|padbol\ ticket\ benefit\ offering|padbol\ ticket\ benefits\ offering|padbol\ ticket\ benefit\ as\ well|padbol\ ticket\ benefits\ as\ well|padbol\ ticket\ benefit\ daily|padbol\ ticket\ benefits\ daily|padbol\ ticket\ benefit\ at\ work|padbol\ ticket\ benefits\ at\ work|padbol\ ticket\ benefit\ on\ site|padbol\ ticket\ benefits\ on\ site|padbol\ ticket\ benefit\ program\ at\ work|padbol\ ticket\ benefit\ program\ on\ site|padbol\ ticket\ benefit—included|padbol\ ticket\ benefits—included|padbol\ ticket\ benefit\ \&\ program|padbol\ ticket\ benefits\ \&\ program|padbol\ ticket\ benefit\ \(no\ cost\)|padbol\ ticket\ benefits\ \(no\ cost\)|padbol\ ticket\ benefit\ for\ the\ season|padbol\ ticket\ benefits\ for\ the\ season|padbol\ ticket\ benefit\ annual|padbol\ ticket\ benefits\ annual|eligible\ for\ padbol\ ticket\ benefit|eligible\ for\ padbol\ ticket\ benefits|padbol\ ticket\ benefit\ eligible|padbol\ ticket\ benefits\ eligible|free\ padbol\ ticket\ benefit\ \(optional\)|free\ padbol\ ticket\ benefits\ \(optional\)|padbol\ ticket\ benefit\ \(perk\)|padbol\ ticket\ benefits\ \(perk\)|padbol\ ticket\ benefit\ \(yearly\)|padbol\ ticket\ benefits\ \(yearly\)|padbol\ ticket\ benefit\ \(seasonal\)|padbol\ ticket\ benefits\ \(seasonal\)|padbol\ ticket\ benefit\ \(unlimited\)|padbol\ ticket\ benefits\ \(unlimited\)|padbol\ ticket\ benefit\ \(for\ all\)|padbol\ ticket\ benefits\ \(for\ all\)|padbol\ ticket\ benefit\ \(season\)|padbol\ ticket\ benefits\ \(season\)|padbol\ ticket\ benefit\ for\ cousin|padbol\ ticket\ benefits\ for\ cousin|padbol\ ticket\ benefit\ for\ son|padbol\ ticket\ benefits\ for\ son|padbol\ ticket\ benefit\ for\ daughter|padbol\ ticket\ benefits\ for\ daughter|padbol\ ticket\ benefit\ for\ brother|padbol\ ticket\ benefits\ for\ brother|padbol\ ticket\ benefit\ for\ sister|padbol\ ticket\ benefits\ for\ sister|padbol\ ticket\ benefit\ for\ husband|padbol\ ticket\ benefits\ for\ husband|padbol\ ticket\ benefit\ for\ wife|padbol\ ticket\ benefits\ for\ wife|padbol\ ticket\ benefit\ for\ niece|padbol\ ticket\ benefits\ for\ niece|padbol\ ticket\ benefit\ for\ nephew|padbol\ ticket\ benefits\ for\ nephew|padbol\ ticket\ benefit\ for\ uncle|padbol\ ticket\ benefits\ for\ uncle|padbol\ ticket\ benefit\ for\ aunt|padbol\ ticket\ benefits\ for\ aunt|padbol\ ticket\ benefit\ for\ grandchild|padbol\ ticket\ benefits\ for\ grandchild|padbol\ ticket\ benefit\ for\ sibling|padbol\ ticket\ benefits\ for\ sibling|padbol\ ticket\ benefit\ for\ parent|padbol\ ticket\ benefits\ for\ parent|padbol\ ticket\ benefit\ for\ mother|padbol\ ticket\ benefits\ for\ mother|padbol\ ticket\ benefit\ for\ father|padbol\ ticket\ benefits\ for\ father|padbol\ ticket\ benefit\ for\ child|padbol\ ticket\ benefits\ for\ child|padbol\ ticket\ benefit\ for\ spouse|padbol\ ticket\ benefits\ for\ spouse|padbol\ ticket\ benefit\ for\ partner|padbol\ ticket\ benefits\ for\ partner|padbol\ ticket\ benefit\ for\ dependent|padbol\ ticket\ benefits\ for\ dependent|padbol\ ticket\ benefit\ for\ retiree|padbol\ ticket\ benefits\ for\ retiree|padbol\ ticket\ benefit\ for\ veteran|padbol\ ticket\ benefits\ for\ veteran|padbol\ ticket\ benefit\ for\ senior|padbol\ ticket\ benefits\ for\ senior|padbol\ ticket\ benefit\ for\ grandparent|padbol\ ticket\ benefits\ for\ grandparent|padbol\ ticket\ benefit\ for\ toddler|padbol\ ticket\ benefits\ for\ toddler|padbol\ ticket\ benefit\ for\ infant|padbol\ ticket\ benefits\ for\ infant|padbol\ ticket\ benefit\ for\ baby|padbol\ ticket\ benefits\ for\ baby|padbol\ ticket\ benefit\ for\ teen|padbol\ ticket\ benefits\ for\ teen|padbol\ ticket\ benefit\ for\ teenager|padbol\ ticket\ benefits\ for\ teenager|padbol\ ticket\ benefit\ for\ adult|padbol\ ticket\ benefits\ for\ adult|padbol\ ticket\ benefit\ for\ woman|padbol\ ticket\ benefits\ for\ woman|padbol\ ticket\ benefit\ for\ man|padbol\ ticket\ benefits\ for\ man|padbol\ ticket\ benefit\ for\ girl|padbol\ ticket\ benefits\ for\ girl|padbol\ ticket\ benefit\ for\ boy|padbol\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
