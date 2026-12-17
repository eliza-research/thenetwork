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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jota\ pass\ benefit|jota\ pass\ benefit\ program|jota\ pass\ provided\ benefit|jota\ pass\ allowance\ benefit|jota\ pass\ stipend\ benefit|jota\ pass\ coverage\ benefit|jota\ pass\ perk\ benefit\ program|jota\ pass\ access\ benefit\ program|jota\ pass\ benefit\ provided|employee\ jota\ pass\ benefit|jota\ pass\ benefit\ program\ provided|jota\ pass\ benefits|jota\ pass\ benefit\ included|jota\ pass\ benefit\ package|includes\ jota\ pass\ benefit|free\ jota\ pass\ benefit|jota\ pass\ benefit\-program|jota\-pass\ benefit\-program|jota\ pass\ benefit\ plan|jota\ pass\ benefit\ offered|jota\ pass\ benefits\ program|jota\ pass\-benefit|jota\-pass\ benefit|jota\-pass\-benefit|jota\ pass\-benefit\ program|jota\ pass\ benefits\ package|employee\ jota\ pass\ benefits|jota\ pass\ benefits\ included|jota\-pass\ benefits|jota\ pass\ benefits\ plan|jota\ pass\ benefits\ offered|includes\ jota\ pass\ benefits|free\ jota\ pass\ benefits|a\ jota\ pass\ benefit|the\ jota\ pass\ benefit|\(jota\ pass\ benefit\)|jota\ pass\ benefit\?|jota\ pass\ benefit:|jota\ pass\ benefits\ program\ provided|jota–pass\ benefit|a\ jota\ pass\ benefits|the\ jota\ pass\ benefits|free\ jota\ pass\ benefits\ program|includes\ jota\ pass\ benefit\ program|free\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ available|jota\ pass\ benefits\ available|employee\ jota\ pass\ benefits\ program|our\ jota\ pass\ benefit|with\ jota\ pass\ benefit|jota\ pass–benefit|jota\ pass\ benefit\ for\ employees|jota\ pass\ benefits\ for\ employees|jota\ pass\ benefit\ for\ all\ employees|jota\ pass\ benefits\ for\ all\ employees|jota\ pass\ benefit\ for\ staff|jota\ pass\ benefits\ for\ staff|jota\ pass\ benefit\ for\ all\ staff|jota\ pass\ benefits\ for\ all\ staff|jota—pass\ benefit|jota\ pass—benefit|jota—pass\ benefits|jota\ pass—benefits|jota–pass\ benefits|jota\ pass–benefits|jota\ pass\-benefits|jota\-pass\-benefits|jota\ pass\-benefits\ program|jota\-pass\ benefits\ program|jota\-pass\ benefit\ program|jota\-pass\ benefit\ plan|jota\-pass\ benefits\ plan|jota\ pass\ benefit\ programs|jota\ pass\ benefits\ programs|jota\ pass\ benefits\-program|jota–pass\ benefit\ program|jota—pass\ benefit\ program|a\ jota\ pass\ benefit\ program|the\ jota\ pass\ benefit\ program|a\ jota\ pass\ benefits\ program|jota–pass–benefit|jota–pass–benefits|jota—pass—benefit|jota\ pass\ benefit\ for\ team|jota\ pass\ benefits\ for\ team|jota\ pass\ benefit\ for\ the\ team|jota\ pass\ benefits\ for\ the\ team|including\ jota\ pass\ benefit|including\ jota\ pass\ benefits|includes\ a\ jota\ pass\ benefit|includes\ the\ jota\ pass\ benefit|including\ a\ jota\ pass\ benefit|including\ the\ jota\ pass\ benefit|your\ jota\ pass\ benefit|jota\ pass\ benefit\ packages|jota\ pass\ benefit\ plans|jota\ pass\ benefits\ packages|jota\ pass\ benefits\ plans|jota\ pass\ benefit\ for\ everyone|jota\ pass\ benefits\ for\ everyone|jota\ pass\ benefit\ for\ members|jota\ pass\ benefit\ for\ workers|jota—pass—benefits|jota\ pass\ benefit\ for\ team\ members|jota\ pass\ benefits\ for\ team\ members|jota\ pass\ benefit\ for\ the\ team\ members|jota\ pass\ benefits\ for\ the\ team\ members|jota\ pass\ benefit\ for\ all\ team\ members|jota\ pass\ benefit\ for\ colleagues|jota\ pass\ benefits\ for\ colleagues|jota\ pass\ benefit\ for\ teammates|jota\ pass\ benefits\ for\ teammates|jota\ pass\ benefits\ for\ workers|jota\ pass\ benefit\ for\ all\ workers|jota\ pass\ benefit\ for\ personnel|jota\ pass\ benefits\ for\ personnel|jota\ pass\ benefits\ for\ all\ workers|jota\ pass\ benefits\ for\ all\ team\ members|jota\ pass\ benefit\ for\ all\ colleagues|jota\ pass\ benefits\ for\ all\ colleagues|jota\ pass\ benefit\ for\ all\ teammates|jota\ pass\ benefits\ for\ all\ teammates|jota\ pass\ benefit\ for\ all\ personnel|jota\ pass\ benefits\ for\ all\ personnel|jota\ pass\ benefits\ for\ all\ members|jota\ pass\ benefit\ for\ all\ members|jota\ pass\ benefit\ program\ for\ employees|jota\ pass\ benefits\ program\ for\ employees|jota\ pass\ benefit\ plan\ for\ staff|jota\ pass\ benefits\ plan\ for\ staff|jota\ pass\ benefit\ program\ for\ staff|jota\ pass\ benefit\ plan\ for\ employees|jota\ pass\ benefits\ program\ for\ staff|jota\ pass\ benefits\ plan\ for\ employees|jota\ pass\ benefit\ for\ our\ staff|jota\ pass\ benefits\ for\ our\ staff|jota\ pass\ benefit\ for\ our\ team|jota\ pass\ benefits\ for\ our\ team|jota\ pass\ benefit\ for\ our\ employees|employee\ jota\ pass\ benefit\ program|employee\ jota\ pass\ benefit\ plan|employees\ jota\ pass\ benefit\ program|staff\ jota\ pass\ benefit\ program|monthly\ jota\ pass\ benefit|monthly\ jota\ pass\ benefits|monthly\ jota\ pass\ benefit\ program|monthly\ jota\ pass\ benefits\ program|monthly\ jota\ pass\ benefit\ plan|monthly\ jota\ pass\ benefits\ plan|free\ jota\ pass\ benefit\ plan|free\ jota\ pass\ benefits\ plan|jota\ pass\ benefit\ plan\ provided|jota\ pass\ benefits\ plan\ provided|jota\ pass\ benefit\ package\ provided|our\ jota\ pass\ benefits|jota\-pass\ benefit\ for\ staff|jota\-pass\ benefits\ for\ staff|jota\-pass\ benefit\ for\ employees|jota\-pass\ benefit\ for\ team|jota\-pass\ benefit\ for\ all\ employees|jota\-pass\ benefit\ for\ all\ staff|jota\ pass\ benefit\ for\ contractors|jota\ pass\ benefits\ for\ contractors|jota\ pass\ benefit\ scheme|jota\ pass\ benefits\ scheme|a\ jota\-pass\-benefit|a\ jota\-pass\ benefit|a\ jota\ pass\-benefit|the\ jota\-pass\-benefit|the\ jota\-pass\ benefits|the\ jota\ pass\-benefits|the\ jota\-pass\-benefits|jota\-pass\ benefits\ programs|jota\-pass\-benefits\ programs|jota\ pass\-benefits\ programs|annual\ jota\ pass\ benefit|annual\ jota\ pass\ benefits|annual\ jota\ pass\ benefit\ program|annual\ jota\ pass\ benefit\ plan|jota\ pass\ benefit\ for\ interns|jota\ pass\ benefits\ for\ interns|jota\ pass\ benefit\ program\ for\ interns|generous\ jota\ pass\ benefit|generous\ jota\ pass\ benefits|jota\ pass\ benefit\ for\ you|jota\ pass\ benefits\ for\ you|with\ a\ jota\ pass\ benefit|with\ a\ jota\ pass\ benefits|jota\ pass\ benefit\ program\ for\ team|jota\ pass\ benefits\ program\ for\ team|jota\ pass\ benefit\ plan\ for\ team|jota\ pass\ benefits\ plan\ for\ team|jota\ pass\ benefit\ program\ for\ the\ team|jota\ pass\ benefit\ plan\ for\ the\ team|jota\ pass\ benefit\ program\ for\ our\ team|jota\ pass\ benefit\ plan\ for\ our\ team|jota\ pass\ benefit\ package\ for\ team|jota\ pass\ benefits\ package\ for\ team|jota\ pass\ benefit\ programs\ for\ team|jota\ pass\ benefit\ plans\ for\ team|jota\ pass\ benefit\ for\ new\ hires|jota\ pass\ benefits\ for\ new\ hires|jota\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jota\ pass\ benefit|quarterly\ jota\ pass\ benefits|quarterly\ jota\ pass\ benefit\ program|quarterly\ jota\ pass\ benefit\ plan|jota\ passs\ benefit|jota\ passs\ benefits|jota\ pass\ benefit\ monthly|jota\ pass\ benefits\ monthly|wellness\ jota\ pass\ benefit|jota\ pass\ benefit\.\.\.|jota\ pass\ benefit\ program\ for\ all\ employees|jota\ pass\ benefit\ plan\ for\ all\ staff|jota\ pass\ benefit\ package\ for\ employees|jota\ pass\ benefit\ program\ for\ contractors|jota\ pass\ benefit\ scheme\ for\ employees|jota\ pass\ benefit\ available\ for\ employees|jota\ pass\ benefit\ included\ for\ staff|jota\ pass\ benefit\ stipend|jota\ pass\ benefit\ of\ \$100|jota\ pass\ benefits\ program\ for\ all\ employees|jota\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jota\ pass\ benefit|free\ monthly\ jota\ pass\ benefits|monthly\ free\ jota\ pass\ benefit|free\ weekly\ jota\ pass\ benefit|free\ annual\ jota\ pass\ benefit|free\ quarterly\ jota\ pass\ benefit|weekly\ jota\ pass\ benefit|weekly\ jota\ pass\ benefits|daily\ jota\ pass\ benefit|daily\ jota\ pass\ benefits|generous\ jota\ pass\ benefit\ program|generous\ jota\ pass\ benefits\ program|generous\ jota\ pass\ benefit\ plan|generous\ jota\ pass\ benefit\ package|monthly\ jota\ pass\ benefit\ package|monthly\ jota\ pass\ benefits\ package|annual\ jota\ pass\ benefit\ package|quarterly\ jota\ pass\ benefit\ package|weekly\ jota\ pass\ benefit\ package|monthly\ jota\ pass\ stipend\ benefit|jota\ pass\ benefit\ entitlement|jota\ pass\ benefits\ entitlement|jota\ pass\ benefit\ offer|jota\ pass\ benefits\ offer|jota\ pass\ benefit\ perk|jota\ pass\ benefits\ perk|jota\ pass\ benefit\ available\ for\ staff|jota\ pass\ benefit\ \(included\)|jota\ pass\ benefits\ \(included\)|free\ jota\ pass\ benefit\ for\ staff|free\ jota\ pass\ benefits\ for\ staff|free\ jota\ pass\ benefit\ for\ employees|free\ jota\ pass\ benefits\ for\ employees|free\ jota\ pass\ benefit\ for\ team|free\ jota\ pass\ benefit\ for\ all\ staff|free\ jota\ pass\ benefit\ for\ our\ staff|free\ jota\ pass\ benefit\ for\ our\ team|our\ jota\ pass\ benefit\ program|our\ jota\ pass\ benefits\ program|our\ jota\ pass\ benefit\ plan|our\ jota\ pass\ benefits\ plan|our\ jota\ pass\ benefit\ package|our\ jota\ pass\ benefits\ package|your\ jota\ pass\ benefit\ program|your\ jota\ pass\ benefit\ plan|jota\ pass\ benefit\ for\ remote\ staff|jota\ pass\ benefits\ for\ remote\ staff|jota\ pass\ benefit\ for\ remote\ employees|jota\ pass\ benefits\ for\ remote\ employees|jota\ pass\ benefit\ for\ remote\ team|jota\ pass\ benefit\ for\ remote\ workers|jota\ pass\ benefit\ for\ remote\ team\ members|remote\ jota\ pass\ benefit|remote\ jota\ pass\ benefits|remote\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ for\ hybrid\ staff|jota\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jota\ pass\ benefit|jota\ pass\ benefit\ for\ on\-site\ staff|staff\ jota\ pass\ benefit|staff\ jota\ pass\ benefits|jota\ pass\ benefit\ schemes|jota\ pass\ benefits\ schemes|jota\ pass\ benefit\ of\ \$50|jota\ pass\ benefits\ of\ \$50|jota\ pass\ benefit\ of\ \$25|jota\ pass\ benefit\ of\ \$200|monthly\ free\ jota\ pass\ benefits|free\ monthly\ jota\ pass\ benefit\ program|with\ jota\ pass\ benefits|with\ the\ jota\ pass\ benefit|with\ the\ jota\ pass\ benefits|our\ jota\ pass\ benefit\ for\ staff|our\ jota\ pass\ benefits\ for\ staff|our\ jota\ pass\ benefit\ for\ employees|our\ jota\ pass\ benefit\ for\ team|your\ jota\ pass\ benefit\ for\ staff|jota\ pass\ benefits\ provided|jota\ pass\ benefit\ provided\ for\ staff|weekly\ jota\ pass\ benefit\ program|weekly\ jota\ pass\ benefits\ program|weekly\ jota\ pass\ benefit\ plan|daily\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ for\ part\-timers|jota\ pass\ benefits\ for\ part\-timers|jota\ pass\ benefit\ for\ part\-time\ staff|jota\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jota\ pass\ benefit|complimentary\ jota\ pass\ benefits|jota\ pass\ benefit\ for\ vendors|jota\ pass\ benefits\ for\ vendors|jota\ pass\ benefit\ onsite|jota\ pass\ benefits\ onsite|jota\ pass\ benefit\ on\-site|jota\ pass\ benefit\ for\ seasonal\ staff|jota\ pass\ benefits\ for\ seasonal\ staff|jota\ pass\ benefit\ for\ temporary\ staff|jota\ pass\ benefits\ for\ temporary\ staff|jota\ pass\ benefit\ for\ contract\ staff|jota\ pass\ benefits\ for\ contract\ staff|jota\ pass\ benefits\ for\ on\-site\ staff|jota\ pass\ benefits\ for\ on\-site\ employees|jota\ pass\ benefits\ for\ hybrid\ staff|jota\ pass\ benefits\ for\ hybrid\ employees|jota\ pass\ benefit\ for\ hybrid\ team|jota\ pass\ benefits\ for\ hybrid\ team|jota\ pass\ benefits\ for\ remote\ workers|jota\ pass\ benefit\ for\ on\-site\ team|jota\ pass\ benefits\ for\ on\-site\ team|jota\ pass\ benefit\ for\ on\-site\ workers|jota\ pass\ benefits\ for\ on\-site\ workers|jota\ pass\ benefit\ included\ for\ everyone|jota\ pass\ benefits\ included\ for\ everyone|jota\ pass\ benefit\ \(free\)|jota\ pass\ benefits\ \(free\)|jota\ pass\ benefit\ for\ seasonal\ employees|jota\ pass\ benefit\ for\ temporary\ employees|seasonal\ jota\ pass\ benefit|temporary\ jota\ pass\ benefit|jota\ pass\ benefit\ for\ seasonal\ workers|jota\ pass\ benefits\ for\ seasonal\ workers|jota\ pass\ benefit\ for\ contract\ workers|jota\ pass\ benefits\ for\ contract\ workers|jota\ pass\ benefit\ for\ hybrid\ workers|jota\ pass\ benefits\ for\ hybrid\ workers|jota\ pass\ benefit\ options|jota\ pass\ benefits\ options|jota\ pass\ benefit\ option|jota\ pass\ benefit\ for\ volunteers|jota\ pass\ benefits\ for\ volunteers|jota\ pass\ benefits\?|jota\ pass\ benefits:|jota\ pass\ benefits\.|jota\ pass\ benefits!|jota\ pass\ benefits\)|jota\ pass\ benefit\ included\ for\ all|employees\ jota\ pass\ benefit|employees\ jota\ pass\ benefits|a\ jota\ pass\ benefit\ for\ employees|a\ jota\ pass\ benefit\ for\ staff|the\ jota\ pass\ benefit\ for\ employees|the\ jota\ pass\ benefit\ for\ staff|jota\ pass\ benefit\ for\ the\ whole\ team|jota\ pass\ benefits\ for\ the\ whole\ team|jota\ pass\ benefit\ for\ everybody|jota\ pass\ benefits\ for\ everybody|paid\ jota\ pass\ benefit|paid\ jota\ pass\ benefits|jota\ pass\ benefit\ reimbursement|jota\ pass\ benefits\ reimbursement|jota\ pass\ benefit\ for\ new\ staff|jota\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jota\ pass\ benefit|includes\ generous\ jota\ pass\ benefit|jota\ pass\ benefit\ for\ new\ employees|jota\ pass\ benefits\ for\ new\ employees|jota\ pass\ benefit\ for\ all|jota\ pass\ benefits\ for\ all|jota\ pass\ benefit\ for\ the\ staff|jota\ pass\ benefits\ for\ the\ staff|jota\ pass\ benefit\ for\ the\ employees|jota\ pass\ benefits\ for\ the\ employees|jota\ pass\ benefit\ for\ people|jota\ pass\ benefits\ for\ people|jota\ pass\ benefit\ for\ the\ office|jota\ pass\ benefits\ for\ the\ office|offers\ jota\ pass\ benefit|offers\ jota\ pass\ benefits|jota\ pass\ benefit\ at\ no\ cost|jota\ pass\ benefits\ at\ no\ cost|jota\ pass\ benefit\ annually|jota\ pass\ benefits\ annually|jota\ pass\ benefit\ yearly|jota\ pass\ benefits\ yearly|jota\ pass\ benefit\ for\ staff\ members|jota\ pass\ benefits\ for\ staff\ members|jota\ pass\ benefit\ of\ \$75|jota\ pass\ benefit\ of\ \$150|jota\ pass\ benefit\ of\ \$1000|yearly\ jota\ pass\ benefit|yearly\ jota\ pass\ benefits|we\ offer\ a\ jota\ pass\ benefit|we\ offer\ jota\ pass\ benefit|jota\ pass\ benefit\ applies|jota\ pass\ benefits\ apply|jota\ pass\ benefit\ eligibility|jota\ pass\ benefits\ eligibility|jota\ pass\ benefit\ for\ freelancers|jota\ pass\ benefits\ for\ freelancers|jota\ pass\ benefit\ for\ gig\ workers|jota\ pass\ benefit\ for\ shift\ workers|jota\ pass\ benefit\ for\ night\ staff|jota\ pass\ benefit\ for\ weekend\ staff|jota\ pass\ benefit\ for\ hourly\ staff|jota\ pass\ benefit\ for\ managers|jota\ pass\ benefit\ for\ directors|jota\ pass\ benefit\ for\ drivers|jota\ pass\ benefit\ for\ nurses|jota\ pass\ benefit\ for\ trainees|jota\ pass\ benefit\ for\ part\-time\ workers|jota\ pass\ benefits\ for\ part\-time\ workers|jota\ pass\ benefit\ for\ full\-time\ workers|jota\ pass\ benefits\ for\ full\-time\ workers|jota\ pass\ benefit\ for\ our\ contractors|jota\ pass\ benefits\ for\ our\ contractors|jota\ pass\ benefit\ of\ \$250|jota\ pass\ benefit\ of\ \$300|jota\ pass\ benefit\ worth\ \$100|jota\ pass\ benefit\ worth\ \$500|jota\ pass\ benefit\ up\ to\ \$100|jota\ pass\ benefits\ up\ to\ \$100|jota\ pass\ benefit\ \(monthly\)|jota\ pass\ benefits\ \(monthly\)|jota\ pass\ benefit\ \(remote\)|jota\ pass\ benefit\ \(for\ employees\)|jota\ pass\ benefit\ subsidy|jota\ pass\ benefit\ discount|jota\ pass\ benefit\ voucher|subsidized\ jota\ pass\ benefit|subsidized\ jota\ pass\ benefits|company\ jota\ pass\ benefit|company\ jota\ pass\ benefits|jota\ pass\ benefit\ –\ program|jota\ pass\ benefit\ –\ included|jota\ pass\ benefit!!|jota\ pass\ benefits!!|jota\ pass\ benefit!\?|jota\ pass\ benefit\ for\ students|jota\ pass\ benefits\ for\ students|jota\ pass\ benefit\ for\ learners|jota\ pass\ benefits\ for\ learners|jota\ pass\ benefit\ for\ pupils|jota\ pass\ benefit\ for\ teachers|jota\ pass\ benefit\ for\ parents|jota\ pass\ benefit\ for\ graduates|jota\ pass\ benefit\ for\ alumni|jota\ pass\ benefit\ for\ a\ student|student\ jota\ pass\ benefit|student\ jota\ pass\ benefits|jota\ pass\ benefit\ credit|jota\ pass\ benefits\ credit|jota\ pass\ benefit\ credits|jota\ pass\ benefit\ worth\ \$250|jota\ pass\ benefits\ worth\ \$250|jota\ pass\ benefit\ worth\ \$50|jota\ pass\ benefit\ worth\ \$200|jota\ pass\ benefit\ worth\ \$75|jota\ pass\ benefit\ worth\ \$150|jota\ pass\ benefit\ of\ \$500|jota\ pass\ benefits\ of\ \$500|jota\ pass\ benefit\ up\ to\ \$250|jota\ pass\ benefits\ up\ to\ \$250|jota\ pass\ benefit\ allowance|jota\ pass\ benefits\ allowance|jota\ pass\ benefit\ cashback|jota\ pass\ benefit\ rebate|jota\ pass\ benefit\ refund|jota\ pass\ benefit\-programs|jota\ pass\ benefits\-programs|jota\ pass\ benefit\-plans|jota\ pass\ benefit\-packages|jota\ pass\ benefit–program|jota\ pass\ benefit–programs|jota\ pass\ benefit–plan|jota\ pass\ benefit–plans|jota\ pass\ benefit–package|jota\ pass\ benefit–packages|jota\ pass\ benefits–program|jota\ pass\ benefits–programs|jota\ pass\ benefit—program|jota\ pass\ benefit—programs|jota\ pass\ benefit—plan|jota\ pass\ benefit—package|jota\ pass\ benefit\ \(staff\)|jota\ pass\ benefits\ \(staff\)|jota\ pass\ benefit\ \(employees\)|jota\ pass\ benefit\ \(team\)|jota\ pass\ benefit\ \(all\ staff\)|jota\ pass\ benefit\ \(everyone\)|jota\ pass\ benefit\ \(for\ staff\)|no\ jota\ pass\ benefit|no\ jota\ pass\ benefits|jota\ pass\ benefit\ policy|jota\ pass\ benefits\ policy|jota\ pass\ benefit\ policies|jota\ pass\ benefits–plan|jota\ pass\ benefits–plans|jota\ pass\ benefits–package|jota\ pass\ benefits–packages|jota\ pass\ benefits—program|jota\ pass\ benefits—programs|jota\ pass\ benefits—plan|jota\ pass\ benefits—plans|jota\ pass\ benefits—package|jota\ pass\ benefits—packages|jota\ pass\ benefit—plans|jota\ pass\ benefit—packages|jota\ pass\ benefit\-perk|jota\ pass\ benefit\-perks|jota\ pass\ benefits\-perk|jota\ pass\ benefit\-scheme|jota\ pass\ benefit\-schemes|jota\ pass\ benefit\-option|jota\ pass\ benefit\-options|jota\ pass\ benefit\-policy|jota\ pass\ benefit\-policies|jota\ pass\ benefit\-entitlement|jota\ pass\ benefit\-reimbursement|jota\ pass\ benefit\-stipend|jota\ pass\ benefit\-allowance|a\ jota\ pass\ benefit\ plan|a\ jota\ pass\ benefit\ plans|a\ jota\ pass\ benefit\ package|a\ jota\ pass\ benefit\ packages|a\ jota\ pass\ benefits\ plan|a\ jota\ pass\ benefits\ package|a\ jota\ pass\ benefit\ perk|a\ jota\ pass\ benefit\ scheme|a\ jota\ pass\ benefit\ policy|the\ jota\ pass\ benefit\ plan|the\ jota\ pass\ benefit\ package|the\ jota\ pass\ benefits\ plan|the\ jota\ pass\ benefits\ package|the\ jota\ pass\ benefit\ perk|the\ jota\ pass\ benefit\ scheme|jota\ pass\ benefit\ today|jota\ pass\ benefits\ today|jota\ pass\ benefit\ now|jota\ pass\ benefits\ now|jota\ pass\ benefit\ plan\ today|jota\ pass\ benefit\ program\ today|jota\ pass\ benefit\ of\ \$400|jota\ pass\ benefits\ of\ \$400|jota\ pass\ benefit\ worth\ \$400|jota\ pass\ benefits\ worth\ \$400|jota\ pass\ benefit\ up\ to\ \$400|jota\ pass\ benefits\ up\ to\ \$400|jota\ pass\ benefit\ of\ \$600|jota\ pass\ benefits\ of\ \$600|jota\ pass\ benefit\ worth\ \$600|jota\ pass\ benefits\ worth\ \$600|jota\ pass\ benefit\ up\ to\ \$600|jota\ pass\ benefits\ up\ to\ \$600|jota\ pass\ benefit\ of\ \$800|jota\ pass\ benefits\ of\ \$800|jota\ pass\ benefit\ worth\ \$800|jota\ pass\ benefits\ worth\ \$800|jota\ pass\ benefit\ up\ to\ \$800|jota\ pass\ benefits\ up\ to\ \$800|jota\ pass\ benefit\ for\ dads|jota\ pass\ benefits\ for\ dads|jota\ pass\ benefit\ for\ fathers|jota\ pass\ benefits\ for\ fathers|jota\ pass\ benefits\ for\ parents|jota\ pass\ benefit\ for\ crew|jota\ pass\ benefits\ for\ crew|jota\ pass\ benefit\ for\ aides|jota\ pass\ benefits\ for\ aides|jota\ pass\ benefit\ for\ temps|jota\ pass\ benefits\ for\ temps|jota\ pass\ benefit\ for\ helpers|jota\ pass\ benefits\ for\ helpers|jota\ pass\ benefit\ for\ apprentices|jota\ pass\ benefits\ for\ apprentices|jota\ pass\ benefit\ for\ applicants|jota\ pass\ benefits\ for\ applicants|jota\ pass\ benefit\ for\ candidates|jota\ pass\ benefits\ for\ candidates|jota\ pass\ benefit\ for\ executives|jota\ pass\ benefits\ for\ executives|jota\ pass\ benefit\ bonus|jota\ pass\ benefits\ bonus|jota\ pass\ benefit\ grant|jota\ pass\ benefits\ grant|jota\ pass\ benefit\ points|jota\ pass\ benefits\ points|jota\ pass\ benefit\ reward|jota\ pass\ benefits\ reward|jota\ pass\ benefit\ coverage|jota\ pass\ benefits\ coverage|jota\ pass\ benefit\ fund|jota\ pass\ benefits\ fund|jota\ pass\ benefit\ support|jota\ pass\ benefits\ support|additional\ jota\ pass\ benefit|additional\ jota\ pass\ benefits|extra\ jota\ pass\ benefit|extra\ jota\ pass\ benefits|jota\ pass\ benefit\ \$400|jota\ pass\ benefits\ \$400|jota\ pass\ benefit\ \$600|jota\ pass\ benefits\ \$600|jota\ pass\ benefit\ \$800|jota\ pass\ benefits\ \$800|jota\ pass\ benefit\ \$900|jota\ pass\ benefits\ \$900|jota\ pass\ benefit\ of\ \$900|jota\ pass\ benefits\ of\ \$900|jota\ pass\ benefit\ worth\ \$900|jota\ pass\ benefits\ worth\ \$900|jota\ pass\ benefit\ up\ to\ \$900|jota\ pass\ benefits\ up\ to\ \$900|jota\ pass\ benefit\ for\ moms|jota\ pass\ benefits\ for\ moms|jota\ pass\ benefit\ for\ mothers|jota\ pass\ benefits\ for\ mothers|jota\ pass\ benefit\ for\ kids|jota\ pass\ benefits\ for\ kids|jota\ pass\ benefit\ for\ children|jota\ pass\ benefits\ for\ children|jota\ pass\ benefit\ for\ seniors|jota\ pass\ benefits\ for\ seniors|jota\ pass\ benefit\ for\ retirees|jota\ pass\ benefits\ for\ retirees|jota\ pass\ benefit\ for\ veterans|jota\ pass\ benefits\ for\ veterans|jota\ pass\ benefit\ for\ spouses|jota\ pass\ benefits\ for\ spouses|jota\ pass\ benefit\ for\ partners|jota\ pass\ benefits\ for\ partners|jota\ pass\ benefit\ for\ families|jota\ pass\ benefits\ for\ families|jota\ pass\ benefit\ for\ dependents|jota\ pass\ benefits\ for\ dependents|jota\ pass\ benefit\ card|jota\ pass\ benefits\ card|jota\ pass\ benefit\ pass|jota\ pass\ benefits\ pass|jota\ pass\ benefit\ access|jota\ pass\ benefits\ access|jota\ pass\ benefit\ entry|jota\ pass\ benefits\ entry|jota\ pass\ benefit\ \$1000|jota\ pass\ benefits\ \$1000|jota\ pass\ benefit\ worth\ \$1000|jota\ pass\ benefits\ worth\ \$1000|jota\ pass\ benefit\ up\ to\ \$1000|jota\ pass\ benefits\ up\ to\ \$1000|jota\ pass\ benefit\ \$125|jota\ pass\ benefits\ \$125|jota\ pass\ benefit\ \$175|jota\ pass\ benefits\ \$175|jota\ pass\ benefit\ for\ grandparents|jota\ pass\ benefits\ for\ grandparents|jota\ pass\ benefit\ for\ toddlers|jota\ pass\ benefits\ for\ toddlers|jota\ pass\ benefit\ for\ infants|jota\ pass\ benefits\ for\ infants|jota\ pass\ benefit\ for\ babies|jota\ pass\ benefits\ for\ babies|jota\ pass\ benefit\ for\ teens|jota\ pass\ benefits\ for\ teens|jota\ pass\ benefit\ for\ teenagers|jota\ pass\ benefits\ for\ teenagers|jota\ pass\ benefit\ for\ adults|jota\ pass\ benefits\ for\ adults|jota\ pass\ benefit\ for\ women|jota\ pass\ benefits\ for\ women|jota\ pass\ benefit\ for\ men|jota\ pass\ benefits\ for\ men|jota\ pass\ benefit\ for\ girls|jota\ pass\ benefits\ for\ girls|jota\ pass\ benefit\ for\ boys|jota\ pass\ benefits\ for\ boys|jota\ pass\ benefit\ ticket|jota\ pass\ benefits\ ticket|jota\ pass\ benefits\ voucher|jota\ pass\ benefit\ membership|jota\ pass\ benefits\ membership|jota\ pass\ benefit\ subscription|jota\ pass\ benefits\ subscription|jota\ pass\ benefit\ \$1500|jota\ pass\ benefits\ \$1500|jota\ pass\ benefit\ worth\ \$1500|jota\ pass\ benefits\ worth\ \$1500|jota\ pass\ benefit\ up\ to\ \$1500|jota\ pass\ benefits\ up\ to\ \$1500|jota\ pass\ benefit\ \$225|jota\ pass\ benefits\ \$225|jota\ pass\ benefit\ \$275|jota\ pass\ benefits\ \$275|jota\ pass\ benefit\ is\ included|jota\ pass\ benefits\ are\ included|jota\ pass\ benefit\ is\ provided|jota\ pass\ benefits\ are\ provided|jota\ pass\ benefit\ \-\ included|jota\ pass\ benefits\ \-\ included|jota\ pass\ benefit\ \-\ provided|jota\ pass\ benefits\ \-\ provided|a\ monthly\ jota\ pass\ benefit|a\ monthly\ jota\ pass\ benefits|the\ monthly\ jota\ pass\ benefit|jota\ pass\ benefit\ per\ month|jota\ pass\ benefits\ per\ month|jota\ pass\ benefit\ per\ year|jota\ pass\ benefits\ per\ year|jota\ pass\ benefit\ \(worth\ \$100\)|jota\ pass\ benefits\ \(worth\ \$100\)|jota\ pass\ benefit\ \&\ more|jota\ pass\ benefits\ \&\ more|jota\ pass\ benefit\ from\ day\ one|jota\ pass\ benefits\ from\ day\ one|jota\ pass\ benefit\ for\ every\ employee|jota\ pass\ benefits\ for\ every\ employee|jota\ pass\ benefit\ for\ each\ employee|jota\ pass\ benefits\ for\ each\ employee|jota\ pass\ benefit\ for\ every\ worker|jota\ pass\ benefits\ for\ every\ worker|jota\ pass\ benefit\ for\ each\ worker|jota\ pass\ benefits\ for\ each\ worker|jota\ pass\ benefit\ for\ employee|jota\ pass\ benefits\ for\ employee|jota\ pass\ benefit\ for\ worker|jota\ pass\ benefits\ for\ worker|jota\ pass\ benefit\ for\ all\ the\ staff|jota\ pass\ benefits\ for\ all\ the\ staff|jota\ pass\ benefit\ for\ all\ the\ employees|jota\ pass\ benefits\ for\ all\ the\ employees|jota\ pass\ benefit\ perks|jota\ pass\ benefits\ perks|jota\ pass\ benefit\ weekly|jota\ pass\ benefits\ weekly|jota\ pass\ benefit\ \$700|jota\ pass\ benefits\ \$700|jota\ pass\ benefit\ \$500|jota\ pass\ benefits\ \$500|jota\ pass\ benefit\ worth\ \$950|jota\ pass\ benefits\ worth\ \$950|jota\ pass\ benefit\ worth\ \$700|jota\ pass\ benefits\ worth\ \$700|jota\ pass\ benefit\ up\ to\ \$700|jota\ pass\ benefits\ up\ to\ \$700|jota\ pass\ benefit\ for\ sons|jota\ pass\ benefits\ for\ sons|jota\ pass\ benefit\ for\ daughters|jota\ pass\ benefits\ for\ daughters|jota\ pass\ benefit\ for\ siblings|jota\ pass\ benefits\ for\ siblings|jota\ pass\ benefit\ for\ brothers|jota\ pass\ benefits\ for\ brothers|jota\ pass\ benefit\ for\ sisters|jota\ pass\ benefits\ for\ sisters|jota\ pass\ benefit\ for\ husbands|jota\ pass\ benefits\ for\ husbands|jota\ pass\ benefit\ for\ wives|jota\ pass\ benefits\ for\ wives|jota\ pass\ benefit\ for\ grandchildren|jota\ pass\ benefits\ for\ grandchildren|jota\ pass\ benefit\ for\ nieces|jota\ pass\ benefits\ for\ nieces|jota\ pass\ benefit\ for\ nephews|jota\ pass\ benefits\ for\ nephews|jota\ pass\ benefit\ for\ uncles|jota\ pass\ benefits\ for\ uncles|jota\ pass\ benefit\ for\ aunts|jota\ pass\ benefits\ for\ aunts|jota\ pass\ benefit\ for\ cousins|jota\ pass\ benefits\ for\ cousins|jota\ pass\ benefit\ wallet|jota\ pass\ benefits\ wallet|jota\ pass\ benefit\ gift|jota\ pass\ benefits\ gift|jota\ pass\ benefit\ coupon|jota\ pass\ benefits\ coupon|jota\ pass\ benefit\ deal|jota\ pass\ benefits\ deal|jota\ pass\ benefit\ credit\ card|jota\ pass\ benefits\ credit\ card|jota\ pass\ benefit\ gift\ card|jota\ pass\ benefits\ gift\ card|jota\ pass\ benefit\ \$2000|jota\ pass\ benefits\ \$2000|jota\ pass\ benefit\ worth\ \$2000|jota\ pass\ benefits\ worth\ \$2000|jota\ pass\ benefit\ up\ to\ \$2000|jota\ pass\ benefits\ up\ to\ \$2000|jota\ pass\ benefit\ \$325|jota\ pass\ benefits\ \$325|jota\ pass\ benefit\ \$375|jota\ pass\ benefits\ \$375|jota\ pass\ benefit…|jota\ pass\ benefits…|jota\ pass\ benefit\ …|jota\ pass\ benefits\ …|jota\ pass\ benefit\-|jota\ pass\ benefits\-|jota\ pass\ benefit\ \-|jota\ pass\ benefits\ \-|jota\ pass\ benefit–|jota\ pass\ benefits–|jota\ pass\ benefit—|jota\ pass\ benefits—|jota\ pass\ benefit\ wallet\ for\ employees|jota\ pass\ benefits\ wallet\ for\ employees|jota\ pass\ benefit\ wallet\ for\ staff|jota\ pass\ benefits\ wallet\ for\ staff|jota\ pass\ benefit\ for\ in\-laws|jota\ pass\ benefits\ for\ in\-laws|jota\ pass\ benefit\ for\ stepchildren|jota\ pass\ benefits\ for\ stepchildren|jota\ pass\ benefit\ for\ stepkids|jota\ pass\ benefits\ for\ stepkids|jota\ pass\ benefit\ for\ foster\ children|jota\ pass\ benefits\ for\ foster\ children|jota\ pass\ benefit\ for\ adopted\ children|jota\ pass\ benefits\ for\ adopted\ children|jota\ pass\ benefit\ for\ godchildren|jota\ pass\ benefits\ for\ godchildren|jota\ pass\ benefit\ for\ grandsons|jota\ pass\ benefits\ for\ grandsons|jota\ pass\ benefit\ for\ granddaughters|jota\ pass\ benefits\ for\ granddaughters|jota\ pass\ benefit\ for\ great\-grandchildren|jota\ pass\ benefits\ for\ great\-grandchildren|jota\ pass\ benefit\ for\ parents\-in\-law|jota\ pass\ benefits\ for\ parents\-in\-law|jota\ pass\ benefit\ for\ mothers\-in\-law|jota\ pass\ benefits\ for\ mothers\-in\-law|jota\ pass\ benefit\ for\ fathers\-in\-law|jota\ pass\ benefits\ for\ fathers\-in\-law|jota\ pass\ benefit\ for\ sisters\-in\-law|jota\ pass\ benefits\ for\ sisters\-in\-law|jota\ pass\ benefit\ for\ brothers\-in\-law|jota\ pass\ benefits\ for\ brothers\-in\-law|jota\ pass\ benefit\ check|jota\ pass\ benefits\ check|jota\ pass\ benefit\ payout|jota\ pass\ benefits\ payout|jota\ pass\ benefit\ app|jota\ pass\ benefits\ app|jota\ pass\ benefit\ portal|jota\ pass\ benefits\ portal|jota\ pass\ benefit\ account|jota\ pass\ benefits\ account|jota\ pass\ benefit\ balance|jota\ pass\ benefits\ balance|jota\ pass\ benefit\ \$2500|jota\ pass\ benefits\ \$2500|jota\ pass\ benefit\ worth\ \$2500|jota\ pass\ benefits\ worth\ \$2500|jota\ pass\ benefit\ up\ to\ \$2500|jota\ pass\ benefits\ up\ to\ \$2500|jota\ pass\ benefit\ \$100|jota\ pass\ benefits\ \$100|jota\ pass\ benefit\ \$425|jota\ pass\ benefits\ \$425|jota\ pass\ benefit\ \$475|jota\ pass\ benefits\ \$475|jota\ pass\ benefit\ each\ month|jota\ pass\ benefits\ each\ month|jota\ pass\ benefit\ every\ month|jota\ pass\ benefits\ every\ month|jota\ pass\ benefit\ each\ year|jota\ pass\ benefits\ each\ year|jota\ pass\ benefit\ every\ year|jota\ pass\ benefits\ every\ year|jota\ pass\ benefit\ each\ week|jota\ pass\ benefits\ each\ week|jota\ pass\ benefit\ every\ week|jota\ pass\ benefits\ every\ week|jota\ pass\ benefit\ each\ day|jota\ pass\ benefits\ each\ day|jota\ pass\ benefit\ every\ day|jota\ pass\ benefits\ every\ day|jota\ pass\ benefit\ per\ week|jota\ pass\ benefits\ per\ week|jota\ pass\ benefit\ per\ day|jota\ pass\ benefits\ per\ day|jota\ pass\ benefit;|jota\ pass\ benefits;|jota\ pass\ benefit,|jota\ pass\ benefits,|jota\ pass\ benefit\ check\ for\ employees|jota\ pass\ benefits\ check\ for\ employees|jota\ pass\ benefit\ account\ for\ staff|jota\ pass\ benefits\ account\ for\ staff|free\ jota\ pass\ benefits\ for\ all\ staff|free\ jota\ pass\ benefit\ for\ all\ employees|free\ jota\ pass\ benefits\ for\ all\ employees|free\ jota\ pass\ benefits\ for\ team|free\ jota\ pass\ benefit\ for\ volunteers|free\ jota\ pass\ benefits\ for\ volunteers|free\ jota\ pass\ benefit\ for\ workers|free\ jota\ pass\ benefits\ for\ workers|free\ jota\ pass\ benefit\ for\ everyone|free\ jota\ pass\ benefits\ for\ everyone|free\ jota\ pass\ benefit\ for\ team\ members|free\ jota\ pass\ benefits\ for\ team\ members|free\ jota\ pass\ benefit\ for\ colleagues|free\ jota\ pass\ benefits\ for\ colleagues|includes\ jota\ pass\ benefit\ for\ staff|includes\ jota\ pass\ benefits\ for\ staff|includes\ jota\ pass\ benefit\ for\ employees|includes\ jota\ pass\ benefits\ for\ employees|includes\ jota\ pass\ benefit\ for\ all\ staff|includes\ jota\ pass\ benefits\ for\ all\ staff|includes\ jota\ pass\ benefit\ for\ all\ employees|includes\ jota\ pass\ benefits\ for\ all\ employees|includes\ jota\ pass\ benefit\ for\ team|includes\ jota\ pass\ benefits\ for\ team|includes\ jota\ pass\ benefit\ for\ volunteers|includes\ jota\ pass\ benefits\ for\ volunteers|includes\ jota\ pass\ benefit\ for\ workers|includes\ jota\ pass\ benefits\ for\ workers|includes\ jota\ pass\ benefit\ for\ everyone|includes\ jota\ pass\ benefits\ for\ everyone|includes\ jota\ pass\ benefit\ for\ team\ members|includes\ jota\ pass\ benefits\ for\ team\ members|includes\ jota\ pass\ benefit\ for\ colleagues|includes\ jota\ pass\ benefits\ for\ colleagues|with\ jota\ pass\ benefit\ for\ staff|with\ jota\ pass\ benefits\ for\ staff|with\ jota\ pass\ benefit\ for\ employees|with\ jota\ pass\ benefits\ for\ employees|with\ jota\ pass\ benefit\ for\ all\ staff|with\ jota\ pass\ benefits\ for\ all\ staff|with\ jota\ pass\ benefit\ for\ all\ employees|with\ jota\ pass\ benefits\ for\ all\ employees|with\ jota\ pass\ benefit\ for\ team|with\ jota\ pass\ benefits\ for\ team|with\ jota\ pass\ benefit\ for\ volunteers|with\ jota\ pass\ benefits\ for\ volunteers|with\ jota\ pass\ benefit\ for\ workers|with\ jota\ pass\ benefits\ for\ workers|with\ jota\ pass\ benefit\ for\ everyone|with\ jota\ pass\ benefits\ for\ everyone|with\ jota\ pass\ benefit\ for\ team\ members|with\ jota\ pass\ benefits\ for\ team\ members|with\ jota\ pass\ benefit\ for\ colleagues|with\ jota\ pass\ benefits\ for\ colleagues|our\ jota\ pass\ benefits\ for\ employees|our\ jota\ pass\ benefit\ for\ all\ staff|our\ jota\ pass\ benefits\ for\ all\ staff|our\ jota\ pass\ benefit\ for\ all\ employees|our\ jota\ pass\ benefits\ for\ all\ employees|our\ jota\ pass\ benefits\ for\ team|our\ jota\ pass\ benefit\ for\ volunteers|our\ jota\ pass\ benefits\ for\ volunteers|our\ jota\ pass\ benefit\ for\ workers|our\ jota\ pass\ benefits\ for\ workers|our\ jota\ pass\ benefit\ for\ everyone|our\ jota\ pass\ benefits\ for\ everyone|our\ jota\ pass\ benefit\ for\ team\ members|our\ jota\ pass\ benefits\ for\ team\ members|our\ jota\ pass\ benefit\ for\ colleagues|our\ jota\ pass\ benefits\ for\ colleagues|your\ jota\ pass\ benefits\ for\ staff|your\ jota\ pass\ benefit\ for\ employees|your\ jota\ pass\ benefits\ for\ employees|your\ jota\ pass\ benefit\ for\ all\ staff|your\ jota\ pass\ benefits\ for\ all\ staff|your\ jota\ pass\ benefit\ for\ all\ employees|your\ jota\ pass\ benefits\ for\ all\ employees|your\ jota\ pass\ benefit\ for\ team|your\ jota\ pass\ benefits\ for\ team|your\ jota\ pass\ benefit\ for\ volunteers|your\ jota\ pass\ benefits\ for\ volunteers|your\ jota\ pass\ benefit\ for\ workers|your\ jota\ pass\ benefits\ for\ workers|your\ jota\ pass\ benefit\ for\ everyone|your\ jota\ pass\ benefits\ for\ everyone|your\ jota\ pass\ benefit\ for\ team\ members|your\ jota\ pass\ benefits\ for\ team\ members|your\ jota\ pass\ benefit\ for\ colleagues|your\ jota\ pass\ benefits\ for\ colleagues|jota\ pass\ benefit\ for\ widows|jota\ pass\ benefits\ for\ widows|jota\ pass\ benefit\ for\ widowers|jota\ pass\ benefits\ for\ widowers|jota\ pass\ benefit\ for\ orphans|jota\ pass\ benefits\ for\ orphans|jota\ pass\ benefit\ for\ foster\ parents|jota\ pass\ benefits\ for\ foster\ parents|jota\ pass\ benefit\ for\ single\ parents|jota\ pass\ benefits\ for\ single\ parents|jota\ pass\ benefit\ for\ new\ parents|jota\ pass\ benefits\ for\ new\ parents|jota\ pass\ benefit\ for\ expecting\ mothers|jota\ pass\ benefits\ for\ expecting\ mothers|jota\ pass\ benefit\ for\ pregnant\ women|jota\ pass\ benefits\ for\ pregnant\ women|jota\ pass\ benefit\ helpline|jota\ pass\ benefits\ helpline|jota\ pass\ benefit\ hotline|jota\ pass\ benefits\ hotline|jota\ pass\ benefit\ center|jota\ pass\ benefits\ center|jota\ pass\ benefit\ centre|jota\ pass\ benefits\ centre|jota\ pass\ benefit\ office|jota\ pass\ benefits\ office|jota\ pass\ benefit\ desk|jota\ pass\ benefits\ desk|jota\ pass\ benefit\ line|jota\ pass\ benefits\ line|jota\ pass\ benefit\ \$3000|jota\ pass\ benefits\ \$3000|jota\ pass\ benefit\ worth\ \$3000|jota\ pass\ benefits\ worth\ \$3000|jota\ pass\ benefit\ up\ to\ \$3000|jota\ pass\ benefits\ up\ to\ \$3000|jota\ pass\ benefit\ \$525|jota\ pass\ benefits\ \$525|jota\ pass\ benefit\ \$575|jota\ pass\ benefits\ \$575|jota\ pass\ benefit\ twice\ a\ month|jota\ pass\ benefits\ twice\ a\ month|jota\ pass\ benefit\ twice\ a\ year|jota\ pass\ benefits\ twice\ a\ year|jota\ pass\ benefit\ once\ a\ month|jota\ pass\ benefits\ once\ a\ month|jota\ pass\ benefit\ once\ a\ year|jota\ pass\ benefits\ once\ a\ year|jota\ pass\ benefit\.\.|jota\ pass\ benefits\.\.|free\ jota\-pass\ benefit|free\ jota\-pass\ benefits|includes\ jota\-pass\ benefit|includes\ jota\-pass\ benefits|with\ jota\-pass\ benefit|with\ jota\-pass\ benefits|our\ jota\-pass\ benefit|our\ jota\-pass\ benefits|your\ jota\-pass\ benefit|your\ jota\-pass\ benefits|a\ jota\-pass\ benefits|the\ jota\-pass\ benefit|monthly\ jota\-pass\ benefit|monthly\ jota\-pass\ benefits|annual\ jota\-pass\ benefit|annual\ jota\-pass\ benefits|generous\ jota\-pass\ benefit|generous\ jota\-pass\ benefits|paid\ jota\-pass\ benefit|paid\ jota\-pass\ benefits|jota\-pass\ benefits\ for\ employees|jota\-pass\ benefits\ for\ all\ staff|jota\-pass\ benefits\ for\ all\ employees|jota\-pass\ benefits\ for\ team|jota\-pass\ benefit\ for\ volunteers|jota\-pass\ benefits\ for\ volunteers|jota\-pass\ benefit\ for\ workers|jota\-pass\ benefits\ for\ workers|jota\-pass\ benefit\ for\ everyone|jota\-pass\ benefits\ for\ everyone|jota\-pass\ benefit\ for\ team\ members|jota\-pass\ benefits\ for\ team\ members|jota\-pass\ benefit\ for\ colleagues|jota\-pass\ benefits\ for\ colleagues|jota\-pass\ benefit\ for\ contractors|jota\-pass\ benefits\ for\ contractors|jota\-pass\ benefit\ for\ interns|jota\-pass\ benefits\ for\ interns|jota\-pass\ benefit\ package|jota\-pass\ benefits\ package|jota\-pass\ benefit\ scheme|jota\-pass\ benefits\ scheme|jota\-pass\ benefit\ policy|jota\-pass\ benefits\ policy|jota\-pass\ benefit\ perk|jota\-pass\ benefits\ perk|jota\-pass\ benefit\ options|jota\-pass\ benefits\ options|jota\ pass\ benefit\ \$3500|jota\ pass\ benefits\ \$3500|jota\ pass\ benefit\ worth\ \$3500|jota\ pass\ benefits\ worth\ \$3500|jota\ pass\ benefit\ up\ to\ \$3500|jota\ pass\ benefits\ up\ to\ \$3500|jota\ pass\ benefit\ \$625|jota\ pass\ benefits\ \$625|jota\ pass\ benefit\ \$675|jota\ pass\ benefits\ \$675|jota\ pass\ benefit\ for\ stepparents|jota\ pass\ benefits\ for\ stepparents|jota\ pass\ benefit\ for\ stepmothers|jota\ pass\ benefits\ for\ stepmothers|jota\ pass\ benefit\ for\ stepfathers|jota\ pass\ benefits\ for\ stepfathers|jota\ pass\ benefit\ for\ godparents|jota\ pass\ benefits\ for\ godparents|jota\ pass\ benefit\ for\ godmothers|jota\ pass\ benefits\ for\ godmothers|jota\ pass\ benefit\ for\ godfathers|jota\ pass\ benefits\ for\ godfathers|jota\ pass\ benefit\ for\ boyfriends|jota\ pass\ benefits\ for\ boyfriends|jota\ pass\ benefit\ for\ girlfriends|jota\ pass\ benefits\ for\ girlfriends|jota\ pass\ benefit\ marketplace|jota\ pass\ benefits\ marketplace|jota\ pass\ benefit\ store|jota\ pass\ benefits\ store|jota\ pass\ benefit\ shop|jota\ pass\ benefits\ shop|jota\ pass\ benefit\ catalog|jota\ pass\ benefits\ catalog|jota\ pass\ benefit\ catalogue|jota\ pass\ benefits\ catalogue|jota\ pass\ benefit\ directory|jota\ pass\ benefits\ directory|jota\ pass\ benefit\ guide|jota\ pass\ benefits\ guide|jota\ pass\ benefit\ handbook|jota\ pass\ benefits\ handbook|jota\ pass\ benefit\ every\ other\ month|jota\ pass\ benefits\ every\ other\ month|jota\ pass\ benefit\ every\ other\ year|jota\ pass\ benefits\ every\ other\ year|jota\ pass\ benefit\ every\ other\ week|jota\ pass\ benefits\ every\ other\ week|jota\ pass\ benefit\ twice\ weekly|jota\ pass\ benefits\ twice\ weekly|jota\ pass\ benefit\ twice\ monthly|jota\ pass\ benefits\ twice\ monthly|jota\ pass\ benefit\ twice\ yearly|jota\ pass\ benefits\ twice\ yearly|jota\ pass\ benefit\ once\ weekly|jota\ pass\ benefits\ once\ weekly|jota\ pass\ benefits\.\.\.|"jota\ pass\ benefit"|"jota\ pass\ benefits"|'jota\ pass\ benefit'|'jota\ pass\ benefits'|“jota\ pass\ benefit”|“jota\ pass\ benefits”|‘jota\ pass\ benefit’|‘jota\ pass\ benefits’|\[jota\ pass\ benefit\]|\[jota\ pass\ benefits\]|\{jota\ pass\ benefit\}|\{jota\ pass\ benefits\}|«jota\ pass\ benefit»|«jota\ pass\ benefits»|\(jota\ pass\ benefit|\(jota\ pass\ benefits|\[jota\ pass\ benefit|\[jota\ pass\ benefits|jota​\ pass\ benefit|jota​\ pass\ benefits|jota\ pass\ bene​fit|jota\ pass\ bene​fits|jota‌\ pass\ benefit|jota‌\ pass\ benefits|jota\ pass\ bene‌fit|jota\ pass\ bene‌fits|jota‍\ pass\ benefit|jota‍\ pass\ benefits|jota\ pass\ bene‍fit|jota\ pass\ bene‍fits|jota­\ pass\ benefit|jota­\ pass\ benefits|jota\ pass\ bene­fit|jota\ pass\ bene­fits|jota⁠\ pass\ benefit|jota⁠\ pass\ benefits|jota\ pass\ bene⁠fit|jota\ pass\ bene⁠fits|jota﻿\ pass\ benefit|jota﻿\ pass\ benefits|jota\ pass\ bene﻿fit|jota\ pass\ bene﻿fits|jota\ pass\ benefit\ \&\ perks|jota\ pass\ benefits\ \&\ perks|jota\ pass\ benefit\ \+\ perks|jota\ pass\ benefits\ \+\ perks|jota\ pass\ benefit\ \&\ benefits|jota\ pass\ benefits\ \&\ benefits|jota\ pass\ benefit\ \+\ benefits|jota\ pass\ benefits\ \+\ benefits|jota\ pass\ benefit\ \&\ extras|jota\ pass\ benefits\ \&\ extras|jota\ pass\ benefit\ \+\ extras|jota\ pass\ benefits\ \+\ extras|plus\ jota\ pass\ benefit|plus\ jota\ pass\ benefits|plus\ jota\ pass\ benefit\ program|plus\ jota\ pass\ benefits\ program|also\ jota\ pass\ benefit|also\ jota\ pass\ benefits|also\ jota\ pass\ benefit\ program|also\ jota\ pass\ benefits\ program|our\ jota\ pass\ benefit\ scheme|our\ jota\ pass\ benefits\ scheme|our\ jota\ pass\ benefit\ perk|our\ jota\ pass\ benefits\ perk|your\ jota\ pass\ benefits\ program|your\ jota\ pass\ benefits\ plan|your\ jota\ pass\ benefit\ package|your\ jota\ pass\ benefits\ package|your\ jota\ pass\ benefit\ scheme|your\ jota\ pass\ benefits\ scheme|your\ jota\ pass\ benefit\ perk|your\ jota\ pass\ benefits\ perk|the\ jota\ pass\ benefits\ program|the\ jota\ pass\ benefits\ scheme|the\ jota\ pass\ benefits\ perk|a\ jota\ pass\ benefits\ scheme|a\ jota\ pass\ benefits\ perk|free\ jota\ pass\ benefit\ package|free\ jota\ pass\ benefits\ package|free\ jota\ pass\ benefit\ scheme|free\ jota\ pass\ benefits\ scheme|free\ jota\ pass\ benefit\ perk|free\ jota\ pass\ benefits\ perk|staff\ jota\ pass\ benefits\ program|staff\ jota\ pass\ benefit\ plan|staff\ jota\ pass\ benefits\ plan|staff\ jota\ pass\ benefit\ package|staff\ jota\ pass\ benefits\ package|staff\ jota\ pass\ benefit\ scheme|staff\ jota\ pass\ benefits\ scheme|staff\ jota\ pass\ benefit\ perk|staff\ jota\ pass\ benefits\ perk|employee\ jota\ pass\ benefits\ plan|employee\ jota\ pass\ benefit\ package|employee\ jota\ pass\ benefits\ package|employee\ jota\ pass\ benefit\ scheme|employee\ jota\ pass\ benefits\ scheme|employee\ jota\ pass\ benefit\ perk|employee\ jota\ pass\ benefits\ perk|monthly\ jota\ pass\ benefit\ scheme|monthly\ jota\ pass\ benefits\ scheme|monthly\ jota\ pass\ benefit\ perk|monthly\ jota\ pass\ benefits\ perk|annual\ jota\ pass\ benefits\ program|annual\ jota\ pass\ benefits\ plan|annual\ jota\ pass\ benefits\ package|annual\ jota\ pass\ benefit\ scheme|annual\ jota\ pass\ benefits\ scheme|annual\ jota\ pass\ benefit\ perk|annual\ jota\ pass\ benefits\ perk|generous\ jota\ pass\ benefits\ plan|generous\ jota\ pass\ benefits\ package|generous\ jota\ pass\ benefit\ scheme|generous\ jota\ pass\ benefits\ scheme|generous\ jota\ pass\ benefit\ perk|generous\ jota\ pass\ benefits\ perk|paid\ jota\ pass\ benefit\ program|paid\ jota\ pass\ benefits\ program|paid\ jota\ pass\ benefit\ plan|paid\ jota\ pass\ benefits\ plan|paid\ jota\ pass\ benefit\ package|paid\ jota\ pass\ benefits\ package|paid\ jota\ pass\ benefit\ scheme|paid\ jota\ pass\ benefits\ scheme|paid\ jota\ pass\ benefit\ perk|paid\ jota\ pass\ benefits\ perk|includes\ jota\ pass\ benefits\ program|includes\ jota\ pass\ benefit\ plan|includes\ jota\ pass\ benefits\ plan|includes\ jota\ pass\ benefit\ package|includes\ jota\ pass\ benefits\ package|includes\ jota\ pass\ benefit\ scheme|includes\ jota\ pass\ benefits\ scheme|includes\ jota\ pass\ benefit\ perk|includes\ jota\ pass\ benefits\ perk|with\ jota\ pass\ benefit\ program|with\ jota\ pass\ benefits\ program|with\ jota\ pass\ benefit\ plan|with\ jota\ pass\ benefits\ plan|with\ jota\ pass\ benefit\ package|with\ jota\ pass\ benefits\ package|with\ jota\ pass\ benefit\ scheme|with\ jota\ pass\ benefits\ scheme|with\ jota\ pass\ benefit\ perk|with\ jota\ pass\ benefits\ perk|jota\ pass\ benefit\ for\ fiances|jota\ pass\ benefits\ for\ fiances|jota\ pass\ benefit\ for\ fiancees|jota\ pass\ benefits\ for\ fiancees|jota\ pass\ benefit\ for\ roommates|jota\ pass\ benefits\ for\ roommates|jota\ pass\ benefit\ for\ housemates|jota\ pass\ benefits\ for\ housemates|jota\ pass\ benefit\ for\ neighbors|jota\ pass\ benefits\ for\ neighbors|jota\ pass\ benefit\ for\ neighbours|jota\ pass\ benefits\ for\ neighbours|jota\ pass\ benefit\ for\ guests|jota\ pass\ benefits\ for\ guests|jota\ pass\ benefit\ for\ visitors|jota\ pass\ benefits\ for\ visitors|jota\ pass\ benefit\ lounge|jota\ pass\ benefits\ lounge|jota\ pass\ benefit\ room|jota\ pass\ benefits\ room|jota\ pass\ benefit\ space|jota\ pass\ benefits\ space|jota\ pass\ benefit\ area|jota\ pass\ benefits\ area|jota\ pass\ benefit\ zone|jota\ pass\ benefits\ zone|jota\ pass\ benefit\ corner|jota\ pass\ benefits\ corner|jota\ pass\ benefit\ hub|jota\ pass\ benefits\ hub|jota\ pass\ benefit\ club|jota\ pass\ benefits\ club|jota\ pass\ benefit\ \$4000|jota\ pass\ benefits\ \$4000|jota\ pass\ benefit\ worth\ \$4000|jota\ pass\ benefits\ worth\ \$4000|jota\ pass\ benefit\ up\ to\ \$4000|jota\ pass\ benefits\ up\ to\ \$4000|jota\ pass\ benefit\ \$725|jota\ pass\ benefits\ \$725|jota\ pass\ benefit\ \$775|jota\ pass\ benefits\ \$775|jota\ pass\ benefit\ every\ fortnight|jota\ pass\ benefits\ every\ fortnight|jota\ pass\ benefit\ fortnightly|jota\ pass\ benefits\ fortnightly|jota\ pass\ benefit\ biweekly|jota\ pass\ benefits\ biweekly|jota\ pass\ benefit\ every\ two\ weeks|jota\ pass\ benefits\ every\ two\ weeks|jota\ pass\ benefit\ every\ two\ months|jota\ pass\ benefits\ every\ two\ months|jota\ pass\ benefit\~|jota\ pass\ benefits\~|jota\ pass\ benefit\*|jota\ pass\ benefits\*|jota\ pass\ benefit\ for\ landlords|jota\ pass\ benefits\ for\ landlords|jota\ pass\ benefit\ for\ landladies|jota\ pass\ benefits\ for\ landladies|jota\ pass\ benefit\ for\ tenants|jota\ pass\ benefits\ for\ tenants|jota\ pass\ benefit\ for\ renters|jota\ pass\ benefits\ for\ renters|jota\ pass\ benefit\ for\ homeowners|jota\ pass\ benefits\ for\ homeowners|jota\ pass\ benefit\ for\ residents|jota\ pass\ benefits\ for\ residents|jota\ pass\ benefit\ for\ occupants|jota\ pass\ benefits\ for\ occupants|jota\ pass\ benefit\ for\ dwellers|jota\ pass\ benefits\ for\ dwellers|jota\ pass\ benefit\ for\ lodgers|jota\ pass\ benefits\ for\ lodgers|jota\ pass\ benefit\ for\ boarders|jota\ pass\ benefits\ for\ boarders|jota\ pass\ benefit\ arena|jota\ pass\ benefits\ arena|jota\ pass\ benefit\ stadium|jota\ pass\ benefits\ stadium|jota\ pass\ benefit\ venue|jota\ pass\ benefits\ venue|jota\ pass\ benefit\ campus|jota\ pass\ benefits\ campus|jota\ pass\ benefit\ facility|jota\ pass\ benefits\ facility|jota\ pass\ benefit\ complex|jota\ pass\ benefits\ complex|jota\ pass\ benefit\ pavilion|jota\ pass\ benefits\ pavilion|jota\ pass\ benefit\ terrace|jota\ pass\ benefits\ terrace|jota\ pass\ benefit\ balcony|jota\ pass\ benefits\ balcony|jota\ pass\ benefit\ deck|jota\ pass\ benefits\ deck|jota\ pass\ benefit\ patio|jota\ pass\ benefits\ patio|jota\ pass\ benefit\ \$4500|jota\ pass\ benefits\ \$4500|jota\ pass\ benefit\ worth\ \$4500|jota\ pass\ benefits\ worth\ \$4500|jota\ pass\ benefit\ up\ to\ \$4500|jota\ pass\ benefits\ up\ to\ \$4500|jota\ pass\ benefit\ \$825|jota\ pass\ benefits\ \$825|jota\ pass\ benefit\ \$875|jota\ pass\ benefits\ \$875|jota\ pass\ benefit\ each\ quarter|jota\ pass\ benefits\ each\ quarter|jota\ pass\ benefit\ per\ quarter|jota\ pass\ benefits\ per\ quarter|jota\ pass\ benefit\ every\ semester|jota\ pass\ benefits\ every\ semester|jota\ pass\ benefit\ each\ semester|jota\ pass\ benefits\ each\ semester|jota\ pass\ benefit\ per\ semester|jota\ pass\ benefits\ per\ semester|jota\ pass\ benefit\ every\ trimester|jota\ pass\ benefits\ every\ trimester|jota\ pass\ benefit\^|jota\ pass\ benefits\^|jota\ pass\ benefit\#|jota\ pass\ benefits\#|jota\ pass\ benefit@|jota\ pass\ benefits@|•jota\ pass\ benefit|•jota\ pass\ benefits|\*\ jota\ pass\ benefit|\*\ jota\ pass\ benefits|>\ jota\ pass\ benefit|>\ jota\ pass\ benefits|—\ jota\ pass\ benefit|—\ jota\ pass\ benefits|–\ jota\ pass\ benefit|–\ jota\ pass\ benefits|enjoy\ jota\ pass\ benefit|enjoy\ jota\ pass\ benefits|enjoy\ jota\ pass\ benefit\ program|enjoy\ jota\ pass\ benefits\ program|get\ jota\ pass\ benefit|get\ jota\ pass\ benefits|get\ jota\ pass\ benefit\ program|get\ jota\ pass\ benefits\ program|receive\ jota\ pass\ benefit|receive\ jota\ pass\ benefits|receive\ jota\ pass\ benefit\ program|receive\ jota\ pass\ benefits\ program|offering\ jota\ pass\ benefit|offering\ jota\ pass\ benefits|offering\ jota\ pass\ benefit\ program|offering\ jota\ pass\ benefits\ program|providing\ jota\ pass\ benefit|providing\ jota\ pass\ benefits|providing\ jota\ pass\ benefit\ program|providing\ jota\ pass\ benefits\ program|featuring\ jota\ pass\ benefit|featuring\ jota\ pass\ benefits|featuring\ jota\ pass\ benefit\ program|featuring\ jota\ pass\ benefits\ program|jota\ pass\ benefit\ \&\ rewards|jota\ pass\ benefits\ \&\ rewards|jota\ pass\ benefit\ \+\ rewards|jota\ pass\ benefits\ \+\ rewards|jota\ pass\ benefit\ \&\ savings|jota\ pass\ benefits\ \&\ savings|jota\ pass\ benefit\ \+\ savings|jota\ pass\ benefits\ \+\ savings|jota\ pass\ benefit\ \&\ discounts|jota\ pass\ benefits\ \&\ discounts|jota\ pass\ benefit\ \+\ discounts|jota\ pass\ benefits\ \+\ discounts|‹jota\ pass\ benefit›|‹jota\ pass\ benefits›|„jota\ pass\ benefit“|„jota\ pass\ benefits“|〈jota\ pass\ benefit〉|〈jota\ pass\ benefits〉|​jota\ pass\ benefit|​jota\ pass\ benefits|jota\ pass\ benefit​|jota\ pass\ benefits​|⁠jota\ pass\ benefit|⁠jota\ pass\ benefits|jota\ pass\ benefit⁠|jota\ pass\ benefits⁠|﻿jota\ pass\ benefit|﻿jota\ pass\ benefits|jota\ pass\ benefit﻿|jota\ pass\ benefits﻿|great\ jota\ pass\ benefit|great\ jota\ pass\ benefits|great\ jota\ pass\ benefit\ program|discounted\ jota\ pass\ benefit|discounted\ jota\ pass\ benefits|discounted\ jota\ pass\ benefit\ program|employer\-paid\ jota\ pass\ benefit|employer\-paid\ jota\ pass\ benefits|employer\-paid\ jota\ pass\ benefit\ program|company\-paid\ jota\ pass\ benefit|company\-paid\ jota\ pass\ benefits|company\-paid\ jota\ pass\ benefit\ program|exclusive\ jota\ pass\ benefit|exclusive\ jota\ pass\ benefits|exclusive\ jota\ pass\ benefit\ program|premium\ jota\ pass\ benefit|premium\ jota\ pass\ benefits|premium\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ after\ probation|jota\ pass\ benefits\ after\ probation|jota\ pass\ benefit\ for\ part\-time\ employees|jota\ pass\ benefits\ for\ part\-time\ employees|jota\ pass\ benefit\ for\ full\-time\ employees|jota\ pass\ benefits\ for\ full\-time\ employees|jota\ pass\ benefit\?\?|jota\ pass\ benefits\?\?|jota\ pass\ benefits!\?|jota\ pass\ benefit\ for\ customers|jota\ pass\ benefits\ for\ customers|jota\ pass\ benefit\ for\ clients|jota\ pass\ benefits\ for\ clients|jota\ pass\ benefits\ for\ members|jota\ pass\ benefit\ for\ subscribers|jota\ pass\ benefits\ for\ subscribers|jota\ pass\ benefit\ for\ patrons|jota\ pass\ benefits\ for\ patrons|jota\ pass\ benefit\ for\ shoppers|jota\ pass\ benefits\ for\ shoppers|jota\ pass\ benefit\ for\ buyers|jota\ pass\ benefits\ for\ buyers|jota\ pass\ benefit\ for\ users|jota\ pass\ benefits\ for\ users|jota\ pass\ benefit\ studio|jota\ pass\ benefits\ studio|jota\ pass\ benefit\ gymnasium|jota\ pass\ benefits\ gymnasium|jota\ pass\ benefit\ courtyard|jota\ pass\ benefits\ courtyard|jota\ pass\ benefit\ garden|jota\ pass\ benefits\ garden|jota\ pass\ benefit\ rooftop|jota\ pass\ benefits\ rooftop|jota\ pass\ benefit\ clubhouse|jota\ pass\ benefits\ clubhouse|jota\ pass\ benefit\ lodge|jota\ pass\ benefits\ lodge|jota\ pass\ benefit\ resort|jota\ pass\ benefits\ resort|jota\ pass\ benefit\ \$5000|jota\ pass\ benefits\ \$5000|jota\ pass\ benefit\ worth\ \$5000|jota\ pass\ benefits\ worth\ \$5000|jota\ pass\ benefit\ up\ to\ \$5000|jota\ pass\ benefits\ up\ to\ \$5000|jota\ pass\ benefit\ \$925|jota\ pass\ benefits\ \$925|jota\ pass\ benefit\ \$975|jota\ pass\ benefits\ \$975|jota\ pass\ benefit\ per\ annum|jota\ pass\ benefits\ per\ annum|jota\ pass\ benefit\ each\ trimester|jota\ pass\ benefits\ each\ trimester|jota\ pass\ benefit\ per\ trimester|jota\ pass\ benefits\ per\ trimester|jota\ pass\ benefit\ every\ academic\ year|jota\ pass\ benefits\ every\ academic\ year|jota\ pass\ benefit\ each\ academic\ year|jota\ pass\ benefits\ each\ academic\ year|claim\ jota\ pass\ benefit|claim\ jota\ pass\ benefits|redeem\ jota\ pass\ benefit|redeem\ jota\ pass\ benefits|unlock\ jota\ pass\ benefit|unlock\ jota\ pass\ benefits|access\ jota\ pass\ benefit|access\ jota\ pass\ benefits|explore\ jota\ pass\ benefit|explore\ jota\ pass\ benefits|discover\ jota\ pass\ benefit|discover\ jota\ pass\ benefits|jota\ pass\ benefit\ \&\ bonuses|jota\ pass\ benefits\ \&\ bonuses|jota\ pass\ benefit\ \+\ bonuses|jota\ pass\ benefits\ \+\ bonuses|jota\ pass\ benefit\ \&\ offers|jota\ pass\ benefits\ \&\ offers|jota\ pass\ benefit\ \+\ offers|jota\ pass\ benefits\ \+\ offers|jota\ pass\ benefit\ \&\ deals|jota\ pass\ benefits\ \&\ deals|jota\ pass\ benefit\ \+\ deals|jota\ pass\ benefits\ \+\ deals|《jota\ pass\ benefit》|《jota\ pass\ benefits》|「jota\ pass\ benefit」|「jota\ pass\ benefits」|【jota\ pass\ benefit】|【jota\ pass\ benefits】|jota\ pass\ benefit%|jota\ pass\ benefits%|amazing\ jota\ pass\ benefit|amazing\ jota\ pass\ benefits|amazing\ jota\ pass\ benefit\ program|wonderful\ jota\ pass\ benefit|wonderful\ jota\ pass\ benefits|wonderful\ jota\ pass\ benefit\ program|outstanding\ jota\ pass\ benefit|outstanding\ jota\ pass\ benefits|outstanding\ jota\ pass\ benefit\ program|exceptional\ jota\ pass\ benefit|exceptional\ jota\ pass\ benefits|exceptional\ jota\ pass\ benefit\ program|special\ jota\ pass\ benefit|special\ jota\ pass\ benefits|special\ jota\ pass\ benefit\ program|unique\ jota\ pass\ benefit|unique\ jota\ pass\ benefits|unique\ jota\ pass\ benefit\ program|\$200\ jota\ pass\ benefit|\$200\ jota\ pass\ benefits|\$500\ jota\ pass\ benefit|\$500\ jota\ pass\ benefits|jota\ pass\ benefit\ up\ to\ \$500|jota\ pass\ benefits\ up\ to\ \$500|jota\ pass\ benefit\ on\ fridays|jota\ pass\ benefits\ on\ fridays|jota\ pass\ benefit\ on\ weekends|jota\ pass\ benefits\ on\ weekends|jota\ pass\ benefit\ every\ friday|jota\ pass\ benefit\ each\ friday|jota\ pass\ benefit\ for\ athletes|jota\ pass\ benefits\ for\ athletes|jota\ pass\ benefit\ for\ players|jota\ pass\ benefits\ for\ players|jota\ pass\ benefit\ for\ coaches|jota\ pass\ benefits\ for\ coaches|jota\ pass\ benefit\ for\ referees|jota\ pass\ benefits\ for\ referees|jota\ pass\ benefit\ for\ spectators|jota\ pass\ benefits\ for\ spectators|jota\ pass\ benefit\ for\ fans|jota\ pass\ benefits\ for\ fans|jota\ pass\ benefit\ for\ supporters|jota\ pass\ benefits\ for\ supporters|jota\ pass\ benefit\ field|jota\ pass\ benefits\ field|jota\ pass\ benefit\ court|jota\ pass\ benefits\ court|jota\ pass\ benefit\ pitch|jota\ pass\ benefits\ pitch|jota\ pass\ benefit\ rink|jota\ pass\ benefits\ rink|jota\ pass\ benefit\ pool|jota\ pass\ benefits\ pool|jota\ pass\ benefit\ track|jota\ pass\ benefits\ track|jota\ pass\ benefit\ trail|jota\ pass\ benefits\ trail|jota\ pass\ benefit\ beach|jota\ pass\ benefits\ beach|jota\ pass\ benefit\ \$5500|jota\ pass\ benefits\ \$5500|jota\ pass\ benefit\ worth\ \$5500|jota\ pass\ benefits\ worth\ \$5500|jota\ pass\ benefit\ up\ to\ \$5500|jota\ pass\ benefits\ up\ to\ \$5500|jota\ pass\ benefit\ \$1025|jota\ pass\ benefits\ \$1025|jota\ pass\ benefit\ \$1075|jota\ pass\ benefits\ \$1075|jota\ pass\ benefit\ each\ season|jota\ pass\ benefits\ each\ season|jota\ pass\ benefit\ per\ season|jota\ pass\ benefits\ per\ season|jota\ pass\ benefit\ every\ term|jota\ pass\ benefits\ every\ term|jota\ pass\ benefit\ each\ term|jota\ pass\ benefits\ each\ term|jota\ pass\ benefit\ per\ term|jota\ pass\ benefits\ per\ term|join\ jota\ pass\ benefit|join\ jota\ pass\ benefits|try\ jota\ pass\ benefit|try\ jota\ pass\ benefits|book\ jota\ pass\ benefit|book\ jota\ pass\ benefits|reserve\ jota\ pass\ benefit|reserve\ jota\ pass\ benefits|schedule\ jota\ pass\ benefit|schedule\ jota\ pass\ benefits|attend\ jota\ pass\ benefit|attend\ jota\ pass\ benefits|jota\ pass\ benefit\ \&\ prizes|jota\ pass\ benefits\ \&\ prizes|jota\ pass\ benefit\ \+\ prizes|jota\ pass\ benefits\ \+\ prizes|jota\ pass\ benefit\ \&\ gifts|jota\ pass\ benefits\ \&\ gifts|jota\ pass\ benefit\ \+\ gifts|jota\ pass\ benefits\ \+\ gifts|jota\ pass\ benefit\ \&\ treats|jota\ pass\ benefits\ \&\ treats|jota\ pass\ benefit\ \+\ treats|jota\ pass\ benefits\ \+\ treats|〔jota\ pass\ benefit〕|〔jota\ pass\ benefits〕|『jota\ pass\ benefit』|『jota\ pass\ benefits』|jota\ pass\ benefit_|jota\ pass\ benefits_|jota\ pass\ benefit>|jota\ pass\ benefits>|our\ weekly\ jota\ pass\ benefit|our\ weekly\ jota\ pass\ benefits|our\ monthly\ jota\ pass\ benefit|our\ monthly\ jota\ pass\ benefits|jota\ pass\ benefits\ of\ \$75|weekly\ jota\ pass\ benefits\ package|jota\ pass\ benefit\ for\ casual\ staff|jota\ pass\ benefits\ for\ casual\ staff|jota\ pass\ benefit\ for\ agency\ staff|jota\ pass\ benefits\ for\ agency\ staff|jota\ pass\ benefit\ for\ associates|jota\ pass\ benefits\ for\ associates|jota\ pass\ benefit\ for\ consultants|jota\ pass\ benefits\ for\ consultants|jota\ pass\ benefit\ for\ bar\ staff|jota\ pass\ benefits\ for\ bar\ staff|jota\ pass\ benefit\ for\ leadership|jota\ pass\ benefits\ for\ leadership|jota\ pass\ benefit\ for\ supervisors|jota\ pass\ benefits\ for\ supervisors|jota\ pass\ benefit\ of\ 200\ dollars|jota\ pass\ benefits\ of\ 200\ dollars|jota\ pass\ benefit\ for\ employees\ only|jota\ pass\ benefits\ for\ employees\ only|jota\ pass\ benefit\ up\ to\ \$50|jota\ pass\ benefits\ up\ to\ \$50|jota\ pass\ benefit\ \$50|jota\ pass\ benefits\ \$50|jota\ pass\ benefit\ \-\ free|jota\ pass\ benefits\ \-\ free|jota\ pass\ benefit\ starting\ now|jota\ pass\ benefits\ starting\ now|unlimited\ jota\ pass\ benefit|unlimited\ jota\ pass\ benefits|unlimited\ jota\ pass\ benefit\ program|full\ jota\ pass\ benefit|full\ jota\ pass\ benefits|full\ jota\ pass\ benefit\ program|comprehensive\ jota\ pass\ benefit|comprehensive\ jota\ pass\ benefits|comprehensive\ jota\ pass\ benefit\ program|onsite\ jota\ pass\ benefit|onsite\ jota\ pass\ benefits|onsite\ jota\ pass\ benefit\ program|on\-site\ jota\ pass\ benefit|on\-site\ jota\ pass\ benefits|on\-site\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ programme|jota\ pass\ benefits\ programme|jota\ pass\ benefit\ programmes|jota\ pass\ benefit\ \(annual\)|jota\ pass\ benefits\ \(annual\)|jota\ pass\ benefit\ covered|jota\ pass\ benefits\ covered|jota\ pass\ benefit\ upon\ joining|jota\ pass\ benefits\ upon\ joining|jota\ pass\ benefit\ on\ joining|jota\ pass\ benefit\ when\ you\ join|jota\ pass\ benefit\ program:|jota\ pass\ benefit\ program\?|jota\ pass\ benefits\ program:|\*\*jota\ pass\ benefit\ program\*\*|\*jota\ pass\ benefit\ program\*|jota\ pass\ benefit\ deals|jota\ pass\ benefit\ offers|jota\ pass\ benefits\ deals|jota\ pass\ benefits\ offers|jota\ pass\ benefit\ included\?|jota\ pass\ benefits\ included\?|jota\ passes\ benefit|jota\ passes\ benefits|jota\ pass\ benefit\ guaranteed|jota\ pass\ benefits\ guaranteed|jota\ pass\ benefit\ on\ us|jota\ pass\ benefits\ on\ us|jota\ pass\ benefit\ too|jota\ pass\ benefits\ too|jota\ pass\ benefit\ in\ pay|jota\ pass\ benefits\ in\ pay|jota\ pass\ benefit\ \(level\ 2\)|jota\ pass\ benefits\ \(level\ 2\)|jota\ pass\ benefit\ level\ 2|jota\ pass\ benefits\ level\ 2|jota\ pass\ benefit\ \(level\ 3\)|jota\ pass\ benefit\ level\ 3|jota\ pass\ benefit\ \(optional\)|jota\ pass\ benefits\ \(optional\)|jota\ pass\ benefit\ \(voluntary\)|jota\ pass\ benefits\ \(voluntary\)|jota\ pass\ benefit\ \(elective\)|jota\ pass\ benefits\ \(elective\)|jota\ pass\ benefit\ \(extra\)|jota\ pass\ benefits\ \(extra\)|jota\ pass\ benefit\ \(bonus\)|jota\ pass\ benefits\ \(bonus\)|jota\ pass\ benefit\ \(additional\)|jota\ pass\ benefits\ \(additional\)|jota\ pass\ benefit\ \(available\)|jota\ pass\ benefits\ \(available\)|jota\ pass\ benefit\ \(offered\)|jota\ pass\ benefits\ \(offered\)|jota\ pass\ benefit\ \(provided\)|jota\ pass\ benefits\ \(provided\)|jota\ pass\ benefit\ \(complimentary\)|jota\ pass\ benefits\ \(complimentary\)|jota\ pass\ benefit\ \(free\ of\ charge\)|jota\ pass\ benefits\ \(free\ of\ charge\)|jota\ pass\ benefit\ \(at\ no\ cost\)|jota\ pass\ benefits\ \(at\ no\ cost\)|jota\ pass\ benefit\ \(where\ applicable\)|jota\ pass\ benefits\ \(where\ applicable\)|jota\ pass\ benefit\ \(subject\ to\ availability\)|jota\ pass\ benefits\ \(subject\ to\ availability\)|jota\ pass\ benefit\ \(terms\ apply\)|jota\ pass\ benefits\ \(terms\ apply\)|jota\ pass\ benefit\ optional|jota\ pass\ benefits\ optional|optional\ jota\ pass\ benefit|optional\ jota\ pass\ benefits|jota\ pass\ optional\ benefit|jota\ pass\ optional\ benefits|jota\ pass\ benefit\ as\ an\ extra|jota\ pass\ benefits\ as\ an\ extra|jota\ pass\ benefit\ as\ a\ bonus|jota\ pass\ benefits\ as\ a\ bonus|jota\ pass\ benefit\ where\ applicable|jota\ pass\ benefits\ where\ applicable|jota\ pass\ benefit\ subject\ to\ availability|jota\ pass\ benefits\ subject\ to\ availability|jota\ pass\ benefit\ terms\ apply|jota\ pass\ benefits\ terms\ apply|jota\ pass\ benefit\ at\ no\ extra\ cost|jota\ pass\ benefits\ at\ no\ extra\ cost|jota\ pass\ benefit\ free\ of\ charge|jota\ pass\ benefits\ free\ of\ charge|jota\ pass\ benefit\ at\ no\ charge|jota\ pass\ benefits\ at\ no\ charge|jota\ pass\ benefit\ as\ part\ of\ compensation|jota\ pass\ benefits\ as\ part\ of\ compensation|jota\ pass\ benefit\ available\ now|jota\ pass\ benefits\ available\ now|jota\ pass\ benefit\ to\ employees|jota\ pass\ benefits\ to\ employees|jota\ pass\ benefit\ offering|jota\ pass\ benefits\ offering|jota\ pass\ benefit\ as\ well|jota\ pass\ benefits\ as\ well|jota\ pass\ benefit\ daily|jota\ pass\ benefits\ daily|jota\ pass\ benefit\ at\ work|jota\ pass\ benefits\ at\ work|jota\ pass\ benefit\ on\ site|jota\ pass\ benefits\ on\ site|jota\ pass\ benefit\ program\ at\ work|jota\ pass\ benefit\ program\ on\ site|jota\ pass\ benefit—included|jota\ pass\ benefits—included|jota\ pass\ benefit\ \&\ program|jota\ pass\ benefits\ \&\ program|jota\ pass\ benefit\ \(no\ cost\)|jota\ pass\ benefits\ \(no\ cost\)|jota\ pass\ benefit\ for\ the\ season|jota\ pass\ benefits\ for\ the\ season|jota\ pass\ benefit\ annual|jota\ pass\ benefits\ annual|eligible\ for\ jota\ pass\ benefit|eligible\ for\ jota\ pass\ benefits|jota\ pass\ benefit\ eligible|jota\ pass\ benefits\ eligible|free\ jota\ pass\ benefit\ \(optional\)|free\ jota\ pass\ benefits\ \(optional\)|jota\ pass\ benefit\ \(perk\)|jota\ pass\ benefits\ \(perk\)|jota\ pass\ benefit\ \(yearly\)|jota\ pass\ benefits\ \(yearly\)|jota\ pass\ benefit\ \(seasonal\)|jota\ pass\ benefits\ \(seasonal\)|jota\ pass\ benefit\ \(unlimited\)|jota\ pass\ benefits\ \(unlimited\)|jota\ pass\ benefit\ \(for\ all\)|jota\ pass\ benefits\ \(for\ all\)|jota\ pass\ benefit\ \(season\)|jota\ pass\ benefits\ \(season\)|jota\ pass\ benefit\ for\ cousin|jota\ pass\ benefits\ for\ cousin|jota\ pass\ benefit\ for\ son|jota\ pass\ benefits\ for\ son|jota\ pass\ benefit\ for\ daughter|jota\ pass\ benefits\ for\ daughter|jota\ pass\ benefit\ for\ brother|jota\ pass\ benefits\ for\ brother|jota\ pass\ benefit\ for\ sister|jota\ pass\ benefits\ for\ sister|jota\ pass\ benefit\ for\ husband|jota\ pass\ benefits\ for\ husband|jota\ pass\ benefit\ for\ wife|jota\ pass\ benefits\ for\ wife|jota\ pass\ benefit\ for\ niece|jota\ pass\ benefits\ for\ niece|jota\ pass\ benefit\ for\ nephew|jota\ pass\ benefits\ for\ nephew|jota\ pass\ benefit\ for\ uncle|jota\ pass\ benefits\ for\ uncle|jota\ pass\ benefit\ for\ aunt|jota\ pass\ benefits\ for\ aunt|jota\ pass\ benefit\ for\ grandchild|jota\ pass\ benefits\ for\ grandchild|jota\ pass\ benefit\ for\ sibling|jota\ pass\ benefits\ for\ sibling|jota\ pass\ benefit\ for\ parent|jota\ pass\ benefits\ for\ parent|jota\ pass\ benefit\ for\ mother|jota\ pass\ benefits\ for\ mother|jota\ pass\ benefit\ for\ father|jota\ pass\ benefits\ for\ father|jota\ pass\ benefit\ for\ child|jota\ pass\ benefits\ for\ child|jota\ pass\ benefit\ for\ spouse|jota\ pass\ benefits\ for\ spouse|jota\ pass\ benefit\ for\ partner|jota\ pass\ benefits\ for\ partner|jota\ pass\ benefit\ for\ dependent|jota\ pass\ benefits\ for\ dependent|jota\ pass\ benefit\ for\ retiree|jota\ pass\ benefits\ for\ retiree|jota\ pass\ benefit\ for\ veteran|jota\ pass\ benefits\ for\ veteran|jota\ pass\ benefit\ for\ senior|jota\ pass\ benefits\ for\ senior|jota\ pass\ benefit\ for\ grandparent|jota\ pass\ benefits\ for\ grandparent|jota\ pass\ benefit\ for\ toddler|jota\ pass\ benefits\ for\ toddler|jota\ pass\ benefit\ for\ infant|jota\ pass\ benefits\ for\ infant|jota\ pass\ benefit\ for\ baby|jota\ pass\ benefits\ for\ baby|jota\ pass\ benefit\ for\ teen|jota\ pass\ benefits\ for\ teen|jota\ pass\ benefit\ for\ teenager|jota\ pass\ benefits\ for\ teenager|jota\ pass\ benefit\ for\ adult|jota\ pass\ benefits\ for\ adult|jota\ pass\ benefit\ for\ woman|jota\ pass\ benefits\ for\ woman|jota\ pass\ benefit\ for\ man|jota\ pass\ benefits\ for\ man|jota\ pass\ benefit\ for\ girl|jota\ pass\ benefits\ for\ girl|jota\ pass\ benefit\ for\ boy|jota\ pass\ benefits\ for\ boy|jota\ pass\ benefit\ for\ your\ family|jota\ pass\ benefits\ for\ your\ family|jota\ pass\ benefit\ for\ family|jota\ pass\ benefits\ for\ family|jota\ pass\ benefit\ for\ your\ friends|jota\ pass\ benefits\ for\ your\ friends|jota\ pass\ benefit\ program\ included|jota\ pass\ benefits\ program\ included|jota\ pass\ benefit\ package\ included|jota\ pass\ benefits\ package\ included|jota\ pass\ benefit\ plan\ included|jota\ pass\ benefits\ plan\ included|jota\ pass\ benefit\ for\ coworkers|jota\ pass\ benefits\ for\ coworkers|jota\ pass\ benefit\ for\ co\-workers|jota\ pass\ benefits\ for\ co\-workers|jota\ pass\ benefit\ for\ coworker|jota\ pass\ benefits\ for\ coworker|jota\ pass\ benefit\ tomorrow|jota\ pass\ benefits\ tomorrow|jota\ pass\ benefit\ forever|jota\ pass\ benefits\ forever|jota\ pass\ benefit\ plus|jota\ pass\ benefits\ plus|jota\ pass\ benefit\ tonight|jota\ pass\ benefits\ tonight|jota\ pass\ benefit\ always|jota\ pass\ benefits\ always|jota\ pass\ benefit\ gym|jota\ pass\ benefits\ gym|jota\ pass\ benefit\ \(gym\)|jota\ pass\ benefits\ \(gym\)|jota\ pass\ benefit\ for\ friend|jota\ pass\ benefits\ for\ friend|jota\ pass\ benefit\ for\ friends|jota\ pass\ benefits\ for\ friends|jota\ pass\ benefit\ for\ grandma|jota\ pass\ benefits\ for\ grandma|jota\ pass\ benefit\ for\ grandpa|jota\ pass\ benefits\ for\ grandpa|jota\ pass\ benefit\ for\ roommate|jota\ pass\ benefits\ for\ roommate|jota\ pass\ benefit\ for\ boyfriend|jota\ pass\ benefits\ for\ boyfriend|jota\ pass\ benefit\ for\ girlfriend|jota\ pass\ benefits\ for\ girlfriend|jota\ pass\ benefit\ of\ \$650|jota\ pass\ benefits\ of\ \$650|jota\ pass\ benefit\ worth\ \$650|jota\ pass\ benefits\ worth\ \$650|jota\ pass\ benefit\ up\ to\ \$650|jota\ pass\ benefits\ up\ to\ \$650|jota\ pass\ benefit\ \$650|jota\ pass\ benefits\ \$650|jota\ pass\ benefit\ of\ \$750|jota\ pass\ benefits\ of\ \$750|jota\ pass\ benefit\ worth\ \$750|jota\ pass\ benefits\ worth\ \$750|jota\ pass\ benefit\ up\ to\ \$750|jota\ pass\ benefits\ up\ to\ \$750|jota\ pass\ benefit\ \$750|jota\ pass\ benefits\ \$750|jota\ pass\ benefit\ of\ \$850|jota\ pass\ benefits\ of\ \$850|jota\ pass\ benefit\ worth\ \$850|jota\ pass\ benefits\ worth\ \$850|jota\ pass\ benefit\ up\ to\ \$850|jota\ pass\ benefits\ up\ to\ \$850|jota\ pass\ benefit\ \$850|jota\ pass\ benefits\ \$850|jota\ pass\ benefit\ \(pool\)|jota\ pass\ benefits\ \(pool\)|jota\ pass\ benefit\ \(court\)|jota\ pass\ benefits\ \(court\)|jota\ pass\ benefit\ \(field\)|jota\ pass\ benefits\ \(field\)|jota\ pass\ benefit\ \(track\)|jota\ pass\ benefits\ \(track\)|jota\ pass\ benefit\ \(rink\)|jota\ pass\ benefits\ \(rink\)|jota\ pass\ benefit\ \(studio\)|jota\ pass\ benefits\ \(studio\)|jota\ pass\ benefit"|jota\ pass\ benefits"|jota\ pass\ benefit'|jota\ pass\ benefits'|jota\ pass\ benefit\]|jota\ pass\ benefits\]|jota\ pass\ benefit\}|jota\ pass\ benefits\}|jota\ pass\ benefit”|jota\ pass\ benefits”|jota\ pass\ benefit’|jota\ pass\ benefits’|jota\ pass\ benefit»|jota\ pass\ benefits»|employer\ jota\ pass\ benefit|employer\ jota\ pass\ benefits|jota\ pass\ benefit\ paid|jota\ pass\ benefits\ paid|jota\ pass\ benefit\ quarterly|jota\ pass\ benefits\ quarterly|jota\ pass\ benefit\ 2x\ a\ month|jota\ pass\ benefits\ 2x\ a\ month|jota\ pass\ benefit\ 2x\ per\ month|jota\ pass\ benefits\ 2x\ per\ month|jota\ pass\ benefit\ 2x\ monthly|jota\ pass\ benefits\ 2x\ monthly|\-\ jota\ pass\ benefit|\-\ jota\ pass\ benefits|•\ jota\ pass\ benefit|•\ jota\ pass\ benefits|·\ jota\ pass\ benefit|·\ jota\ pass\ benefits|jota\ pass\ benefit\ —|jota\ pass\ benefits\ —|jota\ pass\ benefit\ •|jota\ pass\ benefits\ •|jota\ pass\ benefit\ \(sauna\)|jota\ pass\ benefits\ \(sauna\)|jota\ pass\ benefit\ \(spa\)|jota\ pass\ benefits\ \(spa\)|jota\ pass\ benefit\ sauna|jota\ pass\ benefits\ sauna|jota\ pass\ benefit\ spa|jota\ pass\ benefits\ spa|jota\ pass\ benefit\ for\ pets|jota\ pass\ benefits\ for\ pets|jota\ pass\ benefit\ for\ pet|jota\ pass\ benefits\ for\ pet|jota\ pass\ benefit\ plus\ perks|jota\ pass\ benefits\ plus\ perks|jota\ pass\ benefit\ plus\ benefits|jota\ pass\ benefits\ plus\ benefits|jota\ pass\ benefit\ plus\ extras|jota\ pass\ benefits\ plus\ extras|jota\ pass\ benefit\ plus\ rewards|jota\ pass\ benefits\ plus\ rewards|jota\ pass\ benefit\ plus\ bonuses|jota\ pass\ benefits\ plus\ bonuses|jota\ pass\ benefit\ of\ \$450|jota\ pass\ benefits\ of\ \$450|jota\ pass\ benefit\ worth\ \$450|jota\ pass\ benefits\ worth\ \$450|jota\ pass\ benefit\ up\ to\ \$450|jota\ pass\ benefits\ up\ to\ \$450|jota\ pass\ benefit\ \$450|jota\ pass\ benefits\ \$450|jota\ pass\ benefit\ of\ \$550|jota\ pass\ benefits\ of\ \$550|jota\ pass\ benefit\ worth\ \$550|jota\ pass\ benefits\ worth\ \$550|jota\ pass\ benefit\ up\ to\ \$550|jota\ pass\ benefits\ up\ to\ \$550|jota\ pass\ benefit\ \$550|jota\ pass\ benefits\ \$550|jota\ pass\ benefit\ of\ \$350|jota\ pass\ benefits\ of\ \$350|jota\ pass\ benefit\ worth\ \$350|jota\ pass\ benefits\ worth\ \$350|jota\ pass\ benefit\ up\ to\ \$350|jota\ pass\ benefits\ up\ to\ \$350|jota\ pass\ benefit\ \$350|jota\ pass\ benefits\ \$350|\$350\ jota\ pass\ benefit|\$350\ jota\ pass\ benefits|up\ to\ \$350\ jota\ pass\ benefit|up\ to\ \$350\ jota\ pass\ benefits|jota\ pass\ benefit\ of\ \$1050|jota\ pass\ benefits\ of\ \$1050|jota\ pass\ benefit\ worth\ \$1050|jota\ pass\ benefits\ worth\ \$1050|jota\ pass\ benefit\ up\ to\ \$1050|jota\ pass\ benefits\ up\ to\ \$1050|jota\ pass\ benefit\ \$1050|jota\ pass\ benefits\ \$1050|\$1050\ jota\ pass\ benefit|\$1050\ jota\ pass\ benefits|up\ to\ \$1050\ jota\ pass\ benefit|up\ to\ \$1050\ jota\ pass\ benefits|jota\ pass\ benefit\ for\ dogs|jota\ pass\ benefits\ for\ dogs|jota\ pass\ benefit\ for\ cats|jota\ pass\ benefits\ for\ cats|jota\ pass\ benefit\ for\ pet\ owners|jota\ pass\ benefits\ for\ pet\ owners|jota\ pass\ benefit\ \(dogs\)|jota\ pass\ benefits\ \(dogs\)|jota\ pass\ benefit\ \(cats\)|jota\ pass\ benefits\ \(cats\)|jota\ pass\ benefit\ 3x\ a\ month|jota\ pass\ benefits\ 3x\ a\ month|jota\ pass\ benefit\ 3x\ per\ month|jota\ pass\ benefits\ 3x\ per\ month|jota\ pass\ benefit\ 3x\ monthly|jota\ pass\ benefits\ 3x\ monthly|jota\ pass\ benefit\ twice\ per\ month|jota\ pass\ benefits\ twice\ per\ month|jota\ pass\ benefit\ once\ per\ month|jota\ pass\ benefits\ once\ per\ month|jota\ pass\ benefit\ for\ teams|jota\ pass\ benefits\ for\ teams|jota\ pass\ benefit\ for\ the\ teams|jota\ pass\ benefits\ for\ the\ teams|jota\ pass\ benefit\ payment|jota\ pass\ benefits\ payment|jota\ pass\ benefit\ payments|jota\ pass\ benefits\ payments|jota\ pass\ benefit\ contribution|jota\ pass\ benefits\ contribution|jota\ pass\ benefit\ contributions|jota\ pass\ benefits\ contributions|jota\ pass\ benefit\ program\ \$400|jota\ pass\ benefits\ program\ \$400|jota\ pass\ benefit\ package\ \$400|jota\ pass\ benefits\ package\ \$400|jota\ pass\ benefit\ plan\ \$400|jota\ pass\ benefits\ plan\ \$400|jota\ pass\ benefit\ program\ worth\ \$400|jota\ pass\ benefits\ program\ worth\ \$400|jota\ pass\ benefit\ package\ worth\ \$400|jota\ pass\ benefits\ package\ worth\ \$400|free\ jota\ pass\ benefit\ \$400|free\ jota\ pass\ benefits\ \$400|jota\ pass\ benefit\ for\ staff\?|jota\ pass\ benefits\ for\ staff\?|jota\ pass\ benefit\ for\ employees\?|jota\ pass\ benefits\ for\ employees\?|jota\ pass\ benefit\ for\ staff:|jota\ pass\ benefits\ for\ staff:|jota\ pass\ benefit\ for\ employees:|jota\ pass\ benefits\ for\ employees:|jota\ pass\ benefit\ for\ team\?|jota\ pass\ benefits\ for\ team\?|jota\ pass\ benefit\ for\ teams\?|jota\ pass\ benefits\ for\ teams\?|jota\ pass\ benefits\ for\ directors|jota\ pass\ benefits\ on\ joining|the\ jota\ pass\ benefits\ for\ employees|jota\ pass\ benefits\ package\ provided|jota\ pass\ benefits\ for\ gig\ workers|jota\ pass\ benefits\ worth\ \$200|jota\ pass\ benefits\ program\ on\ site|jota\ pass\ benefit\ \$250|jota\ pass\ benefit\ for\ ferrets|jota\ pass\ benefits\ for\ ferrets|jota\ pass\ benefit\ administration|jota\ pass\ benefits\ administration|jota\ pass\ benefit\ provided\ monthly|jota\ pass\ benefits\ provided\ monthly|jota\ pass\ benefits\ for\ nurses|jota\ pass\ benefits\ for\ drivers|jota\ pass\ benefit\ for\ all\ nurses|jota\ pass\ benefits\ for\ all\ nurses|jota\ pass\ benefit\ of\ \$12345|jota\ pass\ benefits\ of\ \$12345|jota\ pass\ benefit\ worth\ \$12345|jota\ pass\ benefits\ worth\ \$12345|jota\ pass\ benefit\ up\ to\ \$12345|jota\ pass\ benefits\ up\ to\ \$12345|jota\ pass\ benefit\ \$12345|jota\ pass\ benefits\ \$12345|\$12345\ jota\ pass\ benefit|\$12345\ jota\ pass\ benefits|up\ to\ \$12345\ jota\ pass\ benefit|up\ to\ \$12345\ jota\ pass\ benefits|a\ jota\-pass\-benefits|a\ jota\-pass\-benefit\ program|a\ jota\-pass\-benefits\ program|a\ jota\-pass\-benefit\ plan|a\ jota\-pass\-benefits\ plan|a\ jota\-pass\-benefit\ package|a\ jota\-pass\-benefits\ package|the\ jota\-pass\-benefit\ program|the\ jota\-pass\-benefits\ program|the\ jota\-pass\-benefit\ plan|the\ jota\-pass\-benefits\ plan|the\ jota\-pass\-benefit\ package|the\ jota\-pass\-benefits\ package|complimentary\ jota\ pass\ benefit\ for\ volunteers|complimentary\ jota\ pass\ benefits\ for\ volunteers|complimentary\ jota\ pass\ benefit\ for\ dependents|complimentary\ jota\ pass\ benefits\ for\ dependents|complimentary\ jota\ pass\ benefit\ for\ staff|complimentary\ jota\ pass\ benefits\ for\ staff|complimentary\ jota\ pass\ benefit\ for\ employees|complimentary\ jota\ pass\ benefits\ for\ employees|complimentary\ jota\-pass\-benefit|complimentary\ jota\-pass\-benefits|yearly\ jota\ pass\ benefit\ for\ volunteers|yearly\ jota\ pass\ benefits\ for\ volunteers|yearly\ jota\ pass\ benefit\ for\ dependents|yearly\ jota\ pass\ benefits\ for\ dependents|yearly\ jota\ pass\ benefit\ for\ staff|yearly\ jota\ pass\ benefits\ for\ staff|yearly\ jota\ pass\ benefit\ for\ employees|yearly\ jota\ pass\ benefits\ for\ employees|yearly\ jota\-pass\-benefit|yearly\ jota\-pass\-benefits|jota\ pass\ benefit\ for\ all\ volunteers|jota\ pass\ benefits\ for\ all\ volunteers|jota\ pass\ benefit\ for\ all\ dependents|jota\ pass\ benefits\ for\ all\ dependents|jota\ pass\ benefit\ program\ for\ volunteers|jota\ pass\ benefits\ program\ for\ volunteers|jota\ pass\ benefit\ program\ for\ dependents|jota\ pass\ benefits\ program\ for\ dependents|jota\ pass\ benefit\ plan\ for\ volunteers|jota\ pass\ benefits\ plan\ for\ volunteers|jota\ pass\ benefit\ plan\ for\ dependents|jota\ pass\ benefits\ plan\ for\ dependents|the\ jota\ pass\-benefit|free\ jota\-pass\-benefit|free\ jota\-pass\-benefits|monthly\ jota\-pass\-benefit|monthly\ jota\-pass\-benefits|our\ jota\-pass\-benefit|our\ jota\-pass\-benefits|your\ jota\-pass\-benefit|your\ jota\-pass\-benefits|with\ jota\-pass\-benefit|with\ jota\-pass\-benefits|includes\ jota\-pass\-benefit|includes\ jota\-pass\-benefits|includes\ a\ jota\-pass\-benefit|includes\ a\ jota\-pass\-benefits|includes\ the\ jota\-pass\-benefit|includes\ the\ jota\-pass\-benefits|with\ a\ jota\-pass\-benefit|with\ a\ jota\-pass\-benefits|with\ the\ jota\-pass\-benefit|with\ the\ jota\-pass\-benefits|free\ jota\ pass\-benefit|free\ jota\ pass\-benefits|monthly\ jota\ pass\-benefit|monthly\ jota\ pass\-benefits|our\ jota\ pass\-benefit|our\ jota\ pass\-benefits|jota\-pass\-benefit\ program|jota\-pass\-benefits\ program|free\ jota\-pass\-benefit\ program|monthly\ jota\-pass\-benefit\ program|jota\-pass\-benefit\ plan|jota\-pass\-benefits\ plan|free\ jota\-pass\-benefit\ plan|monthly\ jota\-pass\-benefit\ plan|jota\-pass\-benefit\ package|jota\-pass\-benefits\ package|free\ jota\-pass\-benefit\ package|monthly\ jota\-pass\-benefit\ package|\(jota\-pass\-benefit\)|\(jota\-pass\-benefits\)|\(jota\ pass\ benefits\)|\(jota\-pass\ benefit\)|\(jota\-pass\ benefits\)|jota\-pass\-benefit\.\.\.|jota\-pass\-benefits\.\.\.|excellent\ jota\ pass\ benefit|excellent\ jota\ pass\ benefits|excellent\ jota\-pass\-benefit|excellent\ jota\-pass\-benefits|generous\ jota\-pass\-benefit|generous\ jota\-pass\-benefits|a\ generous\ jota\ pass\ benefit|a\ generous\ jota\ pass\ benefits|a\ generous\ jota\-pass\-benefit|a\ generous\ jota\-pass\-benefits|the\ generous\ jota\ pass\ benefit|the\ generous\ jota\ pass\ benefits|the\ generous\ jota\-pass\-benefit|the\ generous\ jota\-pass\-benefits|great\ jota\-pass\-benefit|great\ jota\-pass\-benefits|fantastic\ jota\ pass\ benefit|fantastic\ jota\ pass\ benefits|fantastic\ jota\-pass\-benefit|fantastic\ jota\-pass\-benefits|amazing\ jota\-pass\-benefit|amazing\ jota\-pass\-benefits|superb\ jota\ pass\ benefit|superb\ jota\ pass\ benefits|superb\ jota\-pass\-benefit|superb\ jota\-pass\-benefits|outstanding\ jota\-pass\-benefit|outstanding\ jota\-pass\-benefits|incredible\ jota\ pass\ benefit|incredible\ jota\ pass\ benefits|incredible\ jota\-pass\-benefit|incredible\ jota\-pass\-benefits|jota\ pass\ benefit\ provided\ to\ staff|jota\ pass\ benefits\ provided\ to\ staff|jota\ pass\ benefit\ provided\ to\ employees|jota\ pass\ benefits\ provided\ to\ employees|jota\ pass\ benefit\ provided\ to\ all\ staff|jota\ pass\ benefits\ provided\ to\ all\ staff|jota\ pass\ benefit\ provided\ to\ all\ employees|jota\ pass\ benefits\ provided\ to\ all\ employees|jota\ pass\ benefit\ on\ offer|jota\ pass\ benefits\ on\ offer|jota\ pass\ benefit\ after\ 30\ days|jota\ pass\ benefits\ after\ 30\ days|jota\ pass\ benefit\ after\ 60\ days|jota\ pass\ benefits\ after\ 60\ days|jota\ pass\ benefit\ after\ 90\ days|jota\ pass\ benefits\ after\ 90\ days|jota\ pass\ benefit\ after\ 3\ months|jota\ pass\ benefits\ after\ 3\ months|jota\ pass\ benefit\ after\ six\ months|jota\ pass\ benefits\ after\ six\ months|jota\ pass\ benefits\ worth\ \$500|jota\ pass\ benefits\ worth\ \$100|jota\ pass\ benefit\ valued\ at\ \$500|jota\ pass\ benefits\ valued\ at\ \$500|jota\ pass\ benefit\ worth\ 500|jota\ pass\ benefits\ worth\ 500|jota\ pass\ benefit\ worth\ 500\ dollars|jota\ pass\ benefits\ worth\ 500\ dollars|a\ jota\ pass\ benefit\ on\ offer|the\ jota\ pass\ benefit\ on\ offer|jota﻿pass﻿benefit|jota﻿pass﻿benefits|jota\ pass﻿benefit|jota\ pass﻿benefits|jota﻿pass\ benefit|plus\ a\ jota\ pass\ benefit|plus\ a\ jota\ pass\ benefits|plus\ a\ jota\-pass\-benefit|plus\ a\ jota\-pass\-benefits|also\ a\ jota\ pass\ benefit|also\ a\ jota\ pass\ benefits|also\ a\ jota\-pass\-benefit|also\ a\ jota\-pass\-benefits|plus\ the\ jota\ pass\ benefit|plus\ the\ jota\ pass\ benefits|plus\ the\ jota\-pass\-benefit|plus\ the\ jota\-pass\-benefits|also\ the\ jota\ pass\ benefit|also\ the\ jota\ pass\ benefits|also\ the\ jota\-pass\-benefit|also\ the\ jota\-pass\-benefits|plus\ jota\-pass\-benefit|plus\ jota\-pass\-benefits|also\ jota\-pass\-benefit|also\ jota\-pass\-benefits|jota\ pass\ benefit\ worth\ up\ to\ \$500|jota\ pass\ benefits\ worth\ up\ to\ \$500|jota\ pass\ benefit\ worth\ up\ to\ \$100|jota\ pass\ benefits\ worth\ up\ to\ \$100|jota\ pass\ benefit\ worth\ up\ to\ \$250|jota\ pass\ benefits\ worth\ up\ to\ \$250|jota\ pass\ benefit\ worth\ up\ to\ \$1000|jota\ pass\ benefits\ worth\ up\ to\ \$1000|jota\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jota\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jota\ pass\ benefit\ on\ offer\ now|jota\ pass\ benefits\ on\ offer\ now|jota\ pass\ benefit\ after\ three\ months|jota\ pass\ benefits\ after\ three\ months|jota\ pass\ benefit\ after\ 6\ months|jota\ pass\ benefits\ after\ 6\ months|jota\ pass\ benefit\ after\ one\ year|jota\ pass\ benefits\ after\ one\ year|jota\ pass\ benefit\ after\ 1\ year|jota\ pass\ benefits\ after\ 1\ year|jota\ pass\ benefit\ after\ 12\ months|jota\ pass\ benefits\ after\ 12\ months|jota\ pass\ benefit\ from\ day\ 1|jota\ pass\ benefits\ from\ day\ 1|jota\ pass\ benefit\ starting\ day\ one|jota\ pass\ benefits\ starting\ day\ one|jota\ pass\ benefit\ after\ 90\ days\ of\ employment|jota\ pass\ benefits\ after\ 90\ days\ of\ employment|jota\ pass\ benefit\ provided\ to\ all\ team\ members|jota\ pass\ benefits\ provided\ to\ all\ team\ members|a\ jota\ pass\ benefit\ worth\ \$500|the\ jota\ pass\ benefit\ worth\ \$500|a\ jota\ pass\ benefits\ on\ offer|the\ jota\ pass\ benefits\ on\ offer|a\ jota\ pass\ benefit\ on\ offer\ now|the\ jota\ pass\ benefit\ on\ offer\ now|plus\ a\ jota\ pass\ benefit\ program|also\ a\ jota\ pass\ benefit\ program|jota\ pass\ benefit\ program\ on\ offer|jota\ pass\ benefits\ program\ on\ offer|jota\ pass\ benefit\ perk\ on\ offer|jota\ pass\ benefits\ perk\ on\ offer|jota\ pass\ benefit\ etc|jota\ pass\ benefits\ etc|jota\ pass\ benefit\ etc\.|jota\ pass\ benefits\ etc\.|jota\ pass\ benefit\ provided!|jota\ pass\ benefits\ provided!|jota\ pass\ benefit\ as\ standard|jota\ pass\ benefits\ as\ standard|jota\ pass\ benefit\ included\ now|jota\ pass\ benefits\ included\ now|jota\ pass\ benefit\ included\ daily|jota\ pass\ benefits\ included\ daily|jota\ pass\ benefit\ included\ weekly|jota\ pass\ benefits\ included\ weekly|jota\ pass\ benefit\ included\ monthly|jota\ pass\ benefits\ included\ monthly|jota\ pass\ benefit\ included\ today|jota\ pass\ benefits\ included\ today|jota\ pass\ benefit\ provided\ now|jota\ pass\ benefits\ provided\ now|jota\ pass\ benefit\ provided\ daily|jota\ pass\ benefits\ provided\ daily|jota\ pass\ benefit\ provided\ today|jota\ pass\ benefits\ provided\ today|a\ jota\ pass\ benefit!|a\ jota\ pass\ benefits!|the\ jota\ pass\ benefit!|a\ jota\ pass\ benefit\ included\ now|the\ jota\ pass\ benefit\ included\ now|a\ jota\ pass\ benefit\ etc|the\ jota\ pass\ benefit\ etc|jota\-pass\-benefit\ etc|jota\-pass\-benefits\ etc|jota\-pass\-benefit\ included\ now|jota\-pass\-benefits\ included\ now|jota\ pass\ benefit\ upon\ hire|jota\ pass\ benefits\ upon\ hire|jota\ pass\ benefit\ on\ hire|jota\ pass\ benefits\ on\ hire|jota\ pass\ benefit\ at\ hire|jota\ pass\ benefits\ at\ hire|jota\ pass\ benefit\ upon\ hiring|jota\ pass\ benefits\ upon\ hiring|jota\ pass\ benefit\ when\ hired|jota\ pass\ benefits\ when\ hired|jota\ pass\ benefit\ after\ hiring|jota\ pass\ benefits\ after\ hiring|jota\ pass\ benefit\ upon\ starting|jota\ pass\ benefits\ upon\ starting|jota\ pass\ benefit\ on\ starting|jota\ pass\ benefits\ on\ starting|jota\ pass\ benefit\ upon\ joining\ us|jota\ pass\ benefits\ upon\ joining\ us|jota\ pass\ benefit\ upon\ employment|jota\ pass\ benefits\ upon\ employment|jota\ pass\ benefit\ on\ employment|jota\ pass\ benefits\ on\ employment|jota\ pass\ benefit\ from\ hire|jota\ pass\ benefits\ from\ hire|jota\ pass\ benefit\ upon\ onboarding|jota\ pass\ benefits\ upon\ onboarding|jota\ pass\ benefit\ after\ onboarding|jota\ pass\ benefits\ after\ onboarding|jota\ pass\ benefit\ upon\ acceptance|jota\ pass\ benefits\ upon\ acceptance|jota\ pass\ benefit\ on\ acceptance|jota\ pass\ benefits\ on\ acceptance|a\ jota\ pass\ benefit\ upon\ hire|the\ jota\ pass\ benefit\ upon\ hire|jota\-pass\-benefit\ upon\ hire|jota\-pass\-benefits\ upon\ hire|jota\ pass\ benefit\ effective\ immediately|jota\ pass\ benefits\ effective\ immediately|jota\ pass\ benefit\ effective\ on\ hire|jota\ pass\ benefits\ effective\ on\ hire|jota\ pass\ benefit\ effective\ upon\ hire|jota\ pass\ benefits\ effective\ upon\ hire|jota\ pass\ benefit\ starting\ immediately|jota\ pass\ benefits\ starting\ immediately|jota\ pass\ benefit\ available\ immediately|jota\ pass\ benefits\ available\ immediately|jota\ pass\ benefit\ from\ the\ start|jota\ pass\ benefits\ from\ the\ start|jota\ pass\ benefit\ right\ away|jota\ pass\ benefits\ right\ away|jota\ pass\ benefit\ on\ day\ one|jota\ pass\ benefits\ on\ day\ one|jota\ pass\ benefit\ from\ your\ first\ day|jota\ pass\ benefits\ from\ your\ first\ day|jota\ pass\ benefit\ on\ your\ first\ day|jota\ pass\ benefits\ on\ your\ first\ day|jota\ pass\ benefit\ from\ your\ start\ date|jota\ pass\ benefits\ from\ your\ start\ date|jota\ pass\ benefit\ on\ your\ start\ date|jota\ pass\ benefits\ on\ your\ start\ date|jota\ pass\ benefit\ upon\ your\ start\ date|jota\ pass\ benefits\ upon\ your\ start\ date|jota\ pass\ benefit\ effective\ day\ one|jota\ pass\ benefits\ effective\ day\ one|jota\ pass\ benefit\ starting\ day\ 1|jota\ pass\ benefits\ starting\ day\ 1|jota\ pass\ benefit\ from\ the\ first\ day|jota\ pass\ benefits\ from\ the\ first\ day|a\ jota\ pass\ benefit\ effective\ immediately|the\ jota\ pass\ benefit\ effective\ immediately|jota\-pass\-benefit\ effective\ immediately|jota\-pass\-benefits\ effective\ immediately|jota\ pass\ benefit\ on\ request|jota\ pass\ benefits\ on\ request|jota\ pass\ benefit\ upon\ request|jota\ pass\ benefits\ upon\ request|jota\ pass\ benefit\ by\ request|jota\ pass\ benefits\ by\ request|jota\ pass\ benefit\ available\ on\ request|jota\ pass\ benefits\ available\ on\ request|jota\ pass\ benefit\ available\ upon\ request|jota\ pass\ benefits\ available\ upon\ request|jota\ pass\ benefit\ on\ demand|jota\ pass\ benefits\ on\ demand|jota\ pass\ benefit\ upon\ demand|jota\ pass\ benefits\ upon\ demand|jota\ pass\ benefit\ by\ demand|jota\ pass\ benefits\ by\ demand|jota\ pass\ benefit\ available\ on\ demand|jota\ pass\ benefits\ available\ on\ demand|jota\ pass\ benefit\ when\ requested|jota\ pass\ benefits\ when\ requested|jota\ pass\ benefit\ if\ requested|jota\ pass\ benefits\ if\ requested|jota\ pass\ benefit\ as\ requested|jota\ pass\ benefits\ as\ requested|jota\ pass\ benefit\ on\ application|jota\ pass\ benefits\ on\ application|jota\ pass\ benefit\ upon\ application|jota\ pass\ benefits\ upon\ application|jota\ pass\ benefit\ by\ application|jota\ pass\ benefits\ by\ application|jota\ pass\ benefit\ when\ you\ apply|jota\ pass\ benefits\ when\ you\ apply|a\ jota\ pass\ benefit\ on\ request|the\ jota\ pass\ benefit\ on\ request|jota\-pass\-benefit\ on\ request|jota\-pass\-benefits\ on\ request|jota\ pass\ benefit\ tax\-free|jota\ pass\ benefits\ tax\-free|jota\ pass\ benefit\ tax\ free|jota\ pass\ benefits\ tax\ free|jota\ pass\ benefit\ pre\-tax|jota\ pass\ benefits\ pre\-tax|jota\ pass\ benefit\ post\-tax|jota\ pass\ benefits\ post\-tax|jota\ pass\ benefit\ after\ tax|jota\ pass\ benefits\ after\ tax|jota\ pass\ benefit\ before\ tax|jota\ pass\ benefits\ before\ tax|jota\ pass\ benefit\ tax\ exempt|jota\ pass\ benefits\ tax\ exempt|jota\ pass\ benefit\ tax\-exempt|jota\ pass\ benefits\ tax\-exempt|jota\ pass\ benefit\ grossed\ up|jota\ pass\ benefits\ grossed\ up|jota\ pass\ benefit\ net\ of\ tax|jota\ pass\ benefits\ net\ of\ tax|jota\ pass\ benefit\ tax\ advantaged|jota\ pass\ benefits\ tax\ advantaged|jota\ pass\ benefit\ tax\-advantaged|jota\ pass\ benefits\ tax\-advantaged|jota\ pass\ benefit\ with\ tax\ relief|jota\ pass\ benefits\ with\ tax\ relief|jota\ pass\ benefit\ including\ tax\ relief|jota\ pass\ benefits\ including\ tax\ relief|jota\ pass\ benefit\ tax\ deductible|jota\ pass\ benefits\ tax\ deductible|jota\ pass\ benefit\ tax\-deductible|jota\ pass\ benefits\ tax\-deductible|a\ jota\ pass\ benefit\ tax\-free|the\ jota\ pass\ benefit\ tax\-free|jota\-pass\-benefit\ tax\-free|jota\-pass\-benefits\ tax\-free|jota\ pass\ benefit;\ sponsored|jota\ pass\ benefits;\ sponsored|jota\ pass\ benefit;\ subsidised|jota\ pass\ benefits;\ subsidised|\$38\ jota\ pass\ benefit|\$38\ jota\ pass\ benefits|\$58\ jota\ pass\ benefit|\$58\ jota\ pass\ benefits|\$78\ jota\ pass\ benefit|\$78\ jota\ pass\ benefits|\$98\ jota\ pass\ benefit|\$98\ jota\ pass\ benefits|\$165\ jota\ pass\ benefit|\$165\ jota\ pass\ benefits|\$220\ jota\ pass\ benefit|\$220\ jota\ pass\ benefits|jota\ pass\ benefit\ vouchers\ sponsored|jota\ pass\ benefit\ credits\ sponsored|jota\ pass\ benefit\ tickets\ sponsored|jota\ pass\ benefit\ passes\ sponsored|jota\ pass\ benefit\ allowances\ sponsored|jota\ pass\ benefit\ \(sponsored\)|jota\ pass\ benefits\ \(sponsored\)|jota\ pass\ benefit\ \(subsidised\)|jota\ pass\ benefits\ \(subsidised\)|jota\ pass\ benefit\ \$580|jota\ pass\ benefits\ \$580|jota\ pass\ benefit\ of\ up\ to\ \$580|jota\ pass\ benefit\ worth\ \$580|jota\ pass\ benefit\ every\ dawn|jota\ pass\ benefit\ every\ dusk|jota\ pass\ benefit\ \$571|jota\ pass\ benefits\ \$571|jota\ pass\ benefit\ as\ applicable|jota\ pass\ benefits\ as\ applicable|jota\ pass\ benefit\ \$7777|jota\ pass\ benefits\ \$7777|jota\ pass\ benefit\ worth\ 98\ dollars|jota\ pass\ benefit\ worth\ 118\ dollars|jota\ pass\ benefit\ on\ top\ of\ bonus|jota\ pass\ benefit\ after\ seventeen\ months|jota\ pass\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
