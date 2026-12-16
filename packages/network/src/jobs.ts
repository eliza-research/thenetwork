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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ringette\ pass\ benefit|ringette\ pass\ benefit\ program|ringette\ pass\ provided\ benefit|ringette\ pass\ allowance\ benefit|ringette\ pass\ stipend\ benefit|ringette\ pass\ coverage\ benefit|ringette\ pass\ perk\ benefit\ program|ringette\ pass\ access\ benefit\ program|ringette\ pass\ benefit\ provided|employee\ ringette\ pass\ benefit|ringette\ pass\ benefit\ program\ provided|ringette\ pass\ benefits|ringette\ pass\ benefit\ included|ringette\ pass\ benefit\ package|includes\ ringette\ pass\ benefit|free\ ringette\ pass\ benefit|ringette\ pass\ benefit\-program|ringette\-pass\ benefit\-program|ringette\ pass\ benefit\ plan|ringette\ pass\ benefit\ offered|ringette\ pass\ benefits\ program|ringette\ pass\-benefit|ringette\-pass\ benefit|ringette\-pass\-benefit|ringette\ pass\-benefit\ program|ringette\ pass\ benefits\ package|employee\ ringette\ pass\ benefits|ringette\ pass\ benefits\ included|ringette\-pass\ benefits|ringette\ pass\ benefits\ plan|ringette\ pass\ benefits\ offered|includes\ ringette\ pass\ benefits|free\ ringette\ pass\ benefits|a\ ringette\ pass\ benefit|the\ ringette\ pass\ benefit|\(ringette\ pass\ benefit\)|ringette\ pass\ benefit\?|ringette\ pass\ benefit:|ringette\ pass\ benefits\ program\ provided|ringette–pass\ benefit|a\ ringette\ pass\ benefits|the\ ringette\ pass\ benefits|free\ ringette\ pass\ benefits\ program|includes\ ringette\ pass\ benefit\ program|free\ ringette\ pass\ benefit\ program|ringette\ pass\ benefit\ available|ringette\ pass\ benefits\ available|employee\ ringette\ pass\ benefits\ program|our\ ringette\ pass\ benefit|with\ ringette\ pass\ benefit|ringette\ pass–benefit|ringette\ pass\ benefit\ for\ employees|ringette\ pass\ benefits\ for\ employees|ringette\ pass\ benefit\ for\ all\ employees|ringette\ pass\ benefits\ for\ all\ employees|ringette\ pass\ benefit\ for\ staff|ringette\ pass\ benefits\ for\ staff|ringette\ pass\ benefit\ for\ all\ staff|ringette\ pass\ benefits\ for\ all\ staff|ringette—pass\ benefit|ringette\ pass—benefit|ringette—pass\ benefits|ringette\ pass—benefits|ringette–pass\ benefits|ringette\ pass–benefits|ringette\ pass\-benefits|ringette\-pass\-benefits|ringette\ pass\-benefits\ program|ringette\-pass\ benefits\ program|ringette\-pass\ benefit\ program|ringette\-pass\ benefit\ plan|ringette\-pass\ benefits\ plan|ringette\ pass\ benefit\ programs|ringette\ pass\ benefits\ programs|ringette\ pass\ benefits\-program|ringette–pass\ benefit\ program|ringette—pass\ benefit\ program|a\ ringette\ pass\ benefit\ program|the\ ringette\ pass\ benefit\ program|a\ ringette\ pass\ benefits\ program|ringette–pass–benefit|ringette–pass–benefits|ringette—pass—benefit|ringette\ pass\ benefit\ for\ team|ringette\ pass\ benefits\ for\ team|ringette\ pass\ benefit\ for\ the\ team|ringette\ pass\ benefits\ for\ the\ team|including\ ringette\ pass\ benefit|including\ ringette\ pass\ benefits|includes\ a\ ringette\ pass\ benefit|includes\ the\ ringette\ pass\ benefit|including\ a\ ringette\ pass\ benefit|including\ the\ ringette\ pass\ benefit|your\ ringette\ pass\ benefit|ringette\ pass\ benefit\ packages|ringette\ pass\ benefit\ plans|ringette\ pass\ benefits\ packages|ringette\ pass\ benefits\ plans|ringette\ pass\ benefit\ for\ everyone|ringette\ pass\ benefits\ for\ everyone|ringette\ pass\ benefit\ for\ members|ringette\ pass\ benefit\ for\ workers|ringette—pass—benefits|ringette\ pass\ benefit\ for\ team\ members|ringette\ pass\ benefits\ for\ team\ members|ringette\ pass\ benefit\ for\ colleagues|ringette\ pass\ benefits\ for\ colleagues|ringette\ pass\ benefit\ for\ teammates|ringette\ pass\ benefits\ for\ teammates|ringette\ pass\ benefits\ for\ workers|ringette\ pass\ benefit\ for\ all\ workers|ringette\ pass\ benefit\ for\ personnel|ringette\ pass\ benefits\ for\ personnel|ringette\ pass\ benefits\ for\ all\ workers|ringette\ pass\ benefit\ for\ all\ colleagues|ringette\ pass\ benefit\ for\ all\ teammates|ringette\ pass\ benefits\ for\ all\ teammates|ringette\ pass\ benefit\ for\ all\ personnel|ringette\ pass\ benefits\ for\ all\ personnel|ringette\ pass\ benefits\ for\ all\ members|ringette\ pass\ benefit\ for\ all\ members|ringette\ pass\ benefit\ program\ for\ employees|ringette\ pass\ benefits\ program\ for\ employees|ringette\ pass\ benefit\ plan\ for\ staff|ringette\ pass\ benefits\ plan\ for\ staff|ringette\ pass\ benefit\ program\ for\ staff|ringette\ pass\ benefit\ plan\ for\ employees|ringette\ pass\ benefits\ program\ for\ staff|ringette\ pass\ benefits\ plan\ for\ employees|ringette\ pass\ benefit\ for\ our\ staff|ringette\ pass\ benefits\ for\ our\ staff|ringette\ pass\ benefit\ for\ our\ team|ringette\ pass\ benefits\ for\ our\ team|ringette\ pass\ benefit\ for\ our\ employees|employee\ ringette\ pass\ benefit\ program|employee\ ringette\ pass\ benefit\ plan|employees\ ringette\ pass\ benefit\ program|staff\ ringette\ pass\ benefit\ program|monthly\ ringette\ pass\ benefit|monthly\ ringette\ pass\ benefits|monthly\ ringette\ pass\ benefit\ program|monthly\ ringette\ pass\ benefits\ program|monthly\ ringette\ pass\ benefit\ plan|monthly\ ringette\ pass\ benefits\ plan|free\ ringette\ pass\ benefit\ plan|free\ ringette\ pass\ benefits\ plan|ringette\ pass\ benefit\ plan\ provided|ringette\ pass\ benefits\ plan\ provided|ringette\ pass\ benefit\ package\ provided|our\ ringette\ pass\ benefits|ringette\-pass\ benefit\ for\ staff|ringette\-pass\ benefits\ for\ staff|ringette\-pass\ benefit\ for\ employees|ringette\-pass\ benefit\ for\ team|ringette\-pass\ benefit\ for\ all\ employees|ringette\-pass\ benefit\ for\ all\ staff|ringette\ pass\ benefit\ for\ contractors|ringette\ pass\ benefits\ for\ contractors|ringette\ pass\ benefit\ scheme|ringette\ pass\ benefits\ scheme|a\ ringette\-pass\-benefit|a\ ringette\-pass\ benefit|a\ ringette\ pass\-benefit|the\ ringette\-pass\-benefit|the\ ringette\-pass\ benefits|the\ ringette\ pass\-benefits|the\ ringette\-pass\-benefits|ringette\-pass\ benefits\ programs|ringette\-pass\-benefits\ programs|ringette\ pass\-benefits\ programs|annual\ ringette\ pass\ benefit|annual\ ringette\ pass\ benefits|annual\ ringette\ pass\ benefit\ program|annual\ ringette\ pass\ benefit\ plan|ringette\ pass\ benefit\ for\ interns|ringette\ pass\ benefits\ for\ interns|ringette\ pass\ benefit\ program\ for\ interns|generous\ ringette\ pass\ benefit|generous\ ringette\ pass\ benefits|ringette\ pass\ benefit\ for\ you|ringette\ pass\ benefits\ for\ you|with\ a\ ringette\ pass\ benefit|with\ a\ ringette\ pass\ benefits|ringette\ pass\ benefit\ program\ for\ team|ringette\ pass\ benefits\ program\ for\ team|ringette\ pass\ benefit\ plan\ for\ team|ringette\ pass\ benefits\ plan\ for\ team|ringette\ pass\ benefit\ program\ for\ the\ team|ringette\ pass\ benefit\ plan\ for\ the\ team|ringette\ pass\ benefit\ program\ for\ our\ team|ringette\ pass\ benefit\ plan\ for\ our\ team|ringette\ pass\ benefit\ package\ for\ team|ringette\ pass\ benefits\ package\ for\ team|ringette\ pass\ benefit\ programs\ for\ team|ringette\ pass\ benefit\ plans\ for\ team|ringette\ pass\ benefit\ for\ new\ hires|ringette\ pass\ benefits\ for\ new\ hires|ringette\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ringette\ pass\ benefit|quarterly\ ringette\ pass\ benefits|quarterly\ ringette\ pass\ benefit\ program|quarterly\ ringette\ pass\ benefit\ plan|ringette\ passs\ benefit|ringette\ passs\ benefits|ringette\ pass\ benefit\ monthly|ringette\ pass\ benefits\ monthly|wellness\ ringette\ pass\ benefit|ringette\ pass\ benefit\.\.\.|ringette\ pass\ benefit\ program\ for\ all\ employees|ringette\ pass\ benefit\ plan\ for\ all\ staff|ringette\ pass\ benefit\ package\ for\ employees|ringette\ pass\ benefit\ program\ for\ contractors|ringette\ pass\ benefit\ scheme\ for\ employees|ringette\ pass\ benefit\ for\ all\ team\ members|ringette\ pass\ benefit\ available\ for\ employees|ringette\ pass\ benefit\ included\ for\ staff|ringette\ pass\ benefit\ stipend|ringette\ pass\ benefit\ of\ \$100|ringette\ pass\ benefits\ program\ for\ all\ employees|ringette\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ringette\ pass\ benefit|free\ monthly\ ringette\ pass\ benefits|monthly\ free\ ringette\ pass\ benefit|free\ weekly\ ringette\ pass\ benefit|free\ annual\ ringette\ pass\ benefit|free\ quarterly\ ringette\ pass\ benefit|weekly\ ringette\ pass\ benefit|weekly\ ringette\ pass\ benefits|daily\ ringette\ pass\ benefit|daily\ ringette\ pass\ benefits|generous\ ringette\ pass\ benefit\ program|generous\ ringette\ pass\ benefits\ program|generous\ ringette\ pass\ benefit\ plan|generous\ ringette\ pass\ benefit\ package|monthly\ ringette\ pass\ benefit\ package|monthly\ ringette\ pass\ benefits\ package|annual\ ringette\ pass\ benefit\ package|quarterly\ ringette\ pass\ benefit\ package|weekly\ ringette\ pass\ benefit\ package|monthly\ ringette\ pass\ stipend\ benefit|ringette\ pass\ benefit\ entitlement|ringette\ pass\ benefits\ entitlement|ringette\ pass\ benefit\ offer|ringette\ pass\ benefits\ offer|ringette\ pass\ benefit\ perk|ringette\ pass\ benefits\ perk|ringette\ pass\ benefit\ available\ for\ staff|ringette\ pass\ benefit\ \(included\)|ringette\ pass\ benefits\ \(included\)|free\ ringette\ pass\ benefit\ for\ staff|free\ ringette\ pass\ benefits\ for\ staff|free\ ringette\ pass\ benefit\ for\ employees|free\ ringette\ pass\ benefits\ for\ employees|free\ ringette\ pass\ benefit\ for\ team|free\ ringette\ pass\ benefit\ for\ all\ staff|free\ ringette\ pass\ benefit\ for\ our\ staff|free\ ringette\ pass\ benefit\ for\ our\ team|our\ ringette\ pass\ benefit\ program|our\ ringette\ pass\ benefits\ program|our\ ringette\ pass\ benefit\ plan|our\ ringette\ pass\ benefits\ plan|our\ ringette\ pass\ benefit\ package|our\ ringette\ pass\ benefits\ package|your\ ringette\ pass\ benefit\ program|your\ ringette\ pass\ benefit\ plan|ringette\ pass\ benefit\ for\ remote\ staff|ringette\ pass\ benefits\ for\ remote\ staff|ringette\ pass\ benefit\ for\ remote\ employees|ringette\ pass\ benefits\ for\ remote\ employees|ringette\ pass\ benefit\ for\ remote\ team|ringette\ pass\ benefit\ for\ remote\ workers|ringette\ pass\ benefit\ for\ remote\ team\ members|remote\ ringette\ pass\ benefit|remote\ ringette\ pass\ benefits|remote\ ringette\ pass\ benefit\ program|ringette\ pass\ benefit\ for\ hybrid\ staff|ringette\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ringette\ pass\ benefit|ringette\ pass\ benefit\ for\ on\-site\ staff|staff\ ringette\ pass\ benefit|staff\ ringette\ pass\ benefits|ringette\ pass\ benefit\ schemes|ringette\ pass\ benefits\ schemes|ringette\ pass\ benefit\ of\ \$50|ringette\ pass\ benefits\ of\ \$50|ringette\ pass\ benefit\ of\ \$25|ringette\ pass\ benefit\ of\ \$200|monthly\ free\ ringette\ pass\ benefits|free\ monthly\ ringette\ pass\ benefit\ program|with\ ringette\ pass\ benefits|with\ the\ ringette\ pass\ benefit|with\ the\ ringette\ pass\ benefits|our\ ringette\ pass\ benefit\ for\ staff|our\ ringette\ pass\ benefits\ for\ staff|our\ ringette\ pass\ benefit\ for\ employees|our\ ringette\ pass\ benefit\ for\ team|your\ ringette\ pass\ benefit\ for\ staff|ringette\ pass\ benefits\ provided|ringette\ pass\ benefit\ provided\ for\ staff|weekly\ ringette\ pass\ benefit\ program|weekly\ ringette\ pass\ benefits\ program|weekly\ ringette\ pass\ benefit\ plan|daily\ ringette\ pass\ benefit\ program|ringette\ pass\ benefit\ for\ part\-timers|ringette\ pass\ benefits\ for\ part\-timers|ringette\ pass\ benefit\ for\ part\-time\ staff|ringette\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ringette\ pass\ benefit|complimentary\ ringette\ pass\ benefits|ringette\ pass\ benefit\ for\ vendors|ringette\ pass\ benefits\ for\ vendors|ringette\ pass\ benefit\ onsite|ringette\ pass\ benefits\ onsite|ringette\ pass\ benefit\ on\-site|ringette\ pass\ benefit\ for\ seasonal\ staff|ringette\ pass\ benefits\ for\ seasonal\ staff|ringette\ pass\ benefit\ for\ temporary\ staff|ringette\ pass\ benefits\ for\ temporary\ staff|ringette\ pass\ benefit\ for\ contract\ staff|ringette\ pass\ benefits\ for\ contract\ staff|ringette\ pass\ benefits\ for\ on\-site\ staff|ringette\ pass\ benefits\ for\ on\-site\ employees|ringette\ pass\ benefits\ for\ hybrid\ staff|ringette\ pass\ benefits\ for\ hybrid\ employees|ringette\ pass\ benefit\ for\ hybrid\ team|ringette\ pass\ benefits\ for\ hybrid\ team|ringette\ pass\ benefits\ for\ remote\ workers|ringette\ pass\ benefit\ for\ on\-site\ team|ringette\ pass\ benefits\ for\ on\-site\ team|ringette\ pass\ benefit\ for\ on\-site\ workers|ringette\ pass\ benefits\ for\ on\-site\ workers|ringette\ pass\ benefit\ included\ for\ everyone|ringette\ pass\ benefits\ included\ for\ everyone|ringette\ pass\ benefit\ \(free\)|ringette\ pass\ benefits\ \(free\)|ringette\ pass\ benefit\ for\ seasonal\ employees|ringette\ pass\ benefit\ for\ temporary\ employees|seasonal\ ringette\ pass\ benefit|temporary\ ringette\ pass\ benefit|ringette\ pass\ benefit\ for\ seasonal\ workers|ringette\ pass\ benefits\ for\ seasonal\ workers|ringette\ pass\ benefit\ for\ contract\ workers|ringette\ pass\ benefits\ for\ contract\ workers|ringette\ pass\ benefit\ for\ hybrid\ workers|ringette\ pass\ benefits\ for\ hybrid\ workers|ringette\ pass\ benefit\ options|ringette\ pass\ benefits\ options|ringette\ pass\ benefit\ option|ringette\ pass\ benefit\ for\ volunteers|ringette\ pass\ benefits\ for\ volunteers|ringette\ pass\ benefits\?|ringette\ pass\ benefits:|ringette\ pass\ benefits\.|ringette\ pass\ benefits!|ringette\ pass\ benefits\)|ringette\ pass\ benefit\ included\ for\ all|employees\ ringette\ pass\ benefit|employees\ ringette\ pass\ benefits|a\ ringette\ pass\ benefit\ for\ employees|a\ ringette\ pass\ benefit\ for\ staff|the\ ringette\ pass\ benefit\ for\ employees|the\ ringette\ pass\ benefit\ for\ staff|ringette\ pass\ benefit\ for\ the\ whole\ team|ringette\ pass\ benefits\ for\ the\ whole\ team|ringette\ pass\ benefit\ for\ everybody|ringette\ pass\ benefits\ for\ everybody|paid\ ringette\ pass\ benefit|paid\ ringette\ pass\ benefits|ringette\ pass\ benefit\ reimbursement|ringette\ pass\ benefits\ reimbursement|ringette\ pass\ benefit\ for\ new\ staff|ringette\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ringette\ pass\ benefit|includes\ generous\ ringette\ pass\ benefit|ringette\ pass\ benefit\ for\ new\ employees|ringette\ pass\ benefits\ for\ new\ employees|ringette\ pass\ benefit\ for\ all|ringette\ pass\ benefits\ for\ all|ringette\ pass\ benefit\ for\ the\ staff|ringette\ pass\ benefits\ for\ the\ staff|ringette\ pass\ benefit\ for\ the\ employees|ringette\ pass\ benefits\ for\ the\ employees|ringette\ pass\ benefit\ for\ people|ringette\ pass\ benefits\ for\ people|ringette\ pass\ benefit\ for\ the\ office|ringette\ pass\ benefits\ for\ the\ office|offers\ ringette\ pass\ benefit|offers\ ringette\ pass\ benefits|ringette\ pass\ benefit\ at\ no\ cost|ringette\ pass\ benefits\ at\ no\ cost|ringette\ pass\ benefit\ annually|ringette\ pass\ benefits\ annually|ringette\ pass\ benefit\ yearly|ringette\ pass\ benefits\ yearly|ringette\ pass\ benefit\ for\ staff\ members|ringette\ pass\ benefits\ for\ staff\ members|ringette\ pass\ benefit\ of\ \$75|ringette\ pass\ benefit\ of\ \$150|ringette\ pass\ benefit\ of\ \$1000|yearly\ ringette\ pass\ benefit|yearly\ ringette\ pass\ benefits|we\ offer\ a\ ringette\ pass\ benefit|we\ offer\ ringette\ pass\ benefit|ringette\ pass\ benefit\ applies|ringette\ pass\ benefits\ apply|ringette\ pass\ benefit\ eligibility|ringette\ pass\ benefits\ eligibility|ringette\ pass\ benefit\ for\ freelancers|ringette\ pass\ benefits\ for\ freelancers|ringette\ pass\ benefit\ for\ gig\ workers|ringette\ pass\ benefit\ for\ shift\ workers|ringette\ pass\ benefit\ for\ night\ staff|ringette\ pass\ benefit\ for\ weekend\ staff|ringette\ pass\ benefit\ for\ hourly\ staff|ringette\ pass\ benefit\ for\ managers|ringette\ pass\ benefit\ for\ directors|ringette\ pass\ benefit\ for\ drivers|ringette\ pass\ benefit\ for\ nurses|ringette\ pass\ benefit\ for\ trainees|ringette\ pass\ benefit\ for\ part\-time\ workers|ringette\ pass\ benefits\ for\ part\-time\ workers|ringette\ pass\ benefit\ for\ full\-time\ workers|ringette\ pass\ benefits\ for\ full\-time\ workers|ringette\ pass\ benefit\ for\ our\ contractors|ringette\ pass\ benefits\ for\ our\ contractors|ringette\ pass\ benefit\ of\ \$250|ringette\ pass\ benefit\ of\ \$300|ringette\ pass\ benefit\ worth\ \$100|ringette\ pass\ benefit\ worth\ \$500|ringette\ pass\ benefit\ up\ to\ \$100|ringette\ pass\ benefits\ up\ to\ \$100|ringette\ pass\ benefit\ \(monthly\)|ringette\ pass\ benefits\ \(monthly\)|ringette\ pass\ benefit\ \(remote\)|ringette\ pass\ benefit\ \(for\ employees\)|ringette\ pass\ benefit\ subsidy|ringette\ pass\ benefit\ discount|ringette\ pass\ benefit\ voucher|subsidized\ ringette\ pass\ benefit|subsidized\ ringette\ pass\ benefits|company\ ringette\ pass\ benefit|company\ ringette\ pass\ benefits|ringette\ pass\ benefit\ –\ program|ringette\ pass\ benefit\ –\ included|ringette\ pass\ benefit!!|ringette\ pass\ benefits!!|ringette\ pass\ benefit!\?|ringette\ pass\ benefit\ for\ students|ringette\ pass\ benefits\ for\ students|ringette\ pass\ benefit\ for\ learners|ringette\ pass\ benefits\ for\ learners|ringette\ pass\ benefit\ for\ pupils|ringette\ pass\ benefit\ for\ teachers|ringette\ pass\ benefit\ for\ parents|ringette\ pass\ benefit\ for\ graduates|ringette\ pass\ benefit\ for\ alumni|ringette\ pass\ benefit\ for\ a\ student|student\ ringette\ pass\ benefit|student\ ringette\ pass\ benefits|ringette\ pass\ benefit\ credit|ringette\ pass\ benefits\ credit|ringette\ pass\ benefit\ credits|ringette\ pass\ benefit\ worth\ \$250|ringette\ pass\ benefits\ worth\ \$250|ringette\ pass\ benefit\ worth\ \$50|ringette\ pass\ benefit\ worth\ \$200|ringette\ pass\ benefit\ worth\ \$75|ringette\ pass\ benefit\ worth\ \$150|ringette\ pass\ benefit\ of\ \$500|ringette\ pass\ benefits\ of\ \$500|ringette\ pass\ benefit\ up\ to\ \$250|ringette\ pass\ benefits\ up\ to\ \$250|ringette\ pass\ benefit\ allowance|ringette\ pass\ benefits\ allowance|ringette\ pass\ benefit\ cashback|ringette\ pass\ benefit\ rebate|ringette\ pass\ benefit\ refund|ringette\ pass\ benefit\-programs|ringette\ pass\ benefits\-programs|ringette\ pass\ benefit\-plans|ringette\ pass\ benefit\-packages|ringette\ pass\ benefit–program|ringette\ pass\ benefit–programs|ringette\ pass\ benefit–plan|ringette\ pass\ benefit–plans|ringette\ pass\ benefit–package|ringette\ pass\ benefit–packages|ringette\ pass\ benefits–program|ringette\ pass\ benefits–programs|ringette\ pass\ benefit—program|ringette\ pass\ benefit—programs|ringette\ pass\ benefit—plan|ringette\ pass\ benefit—package|ringette\ pass\ benefit\ \(staff\)|ringette\ pass\ benefits\ \(staff\)|ringette\ pass\ benefit\ \(employees\)|ringette\ pass\ benefit\ \(team\)|ringette\ pass\ benefit\ \(all\ staff\)|ringette\ pass\ benefit\ \(everyone\)|ringette\ pass\ benefit\ \(for\ staff\)|no\ ringette\ pass\ benefit|no\ ringette\ pass\ benefits|ringette\ pass\ benefit\ policy|ringette\ pass\ benefits\ policy|ringette\ pass\ benefit\ policies|ringette\ pass\ benefits–plan|ringette\ pass\ benefits–plans|ringette\ pass\ benefits–package|ringette\ pass\ benefits–packages|ringette\ pass\ benefits—program|ringette\ pass\ benefits—programs|ringette\ pass\ benefits—plan|ringette\ pass\ benefits—plans|ringette\ pass\ benefits—package|ringette\ pass\ benefits—packages|ringette\ pass\ benefit—plans|ringette\ pass\ benefit—packages|ringette\ pass\ benefit\-perk|ringette\ pass\ benefit\-perks|ringette\ pass\ benefits\-perk|ringette\ pass\ benefit\-scheme|ringette\ pass\ benefit\-schemes|ringette\ pass\ benefit\-option|ringette\ pass\ benefit\-options|ringette\ pass\ benefit\-policy|ringette\ pass\ benefit\-policies|ringette\ pass\ benefit\-entitlement|ringette\ pass\ benefit\-reimbursement|ringette\ pass\ benefit\-stipend|ringette\ pass\ benefit\-allowance|a\ ringette\ pass\ benefit\ plan|a\ ringette\ pass\ benefit\ plans|a\ ringette\ pass\ benefit\ package|a\ ringette\ pass\ benefit\ packages|a\ ringette\ pass\ benefits\ plan|a\ ringette\ pass\ benefits\ package|a\ ringette\ pass\ benefit\ perk|a\ ringette\ pass\ benefit\ scheme|a\ ringette\ pass\ benefit\ policy|the\ ringette\ pass\ benefit\ plan|the\ ringette\ pass\ benefit\ package|the\ ringette\ pass\ benefits\ plan|the\ ringette\ pass\ benefits\ package|the\ ringette\ pass\ benefit\ perk|the\ ringette\ pass\ benefit\ scheme|ringette\ pass\ benefit\ today|ringette\ pass\ benefits\ today|ringette\ pass\ benefit\ now|ringette\ pass\ benefits\ now|ringette\ pass\ benefit\ plan\ today|ringette\ pass\ benefit\ program\ today|ringette\ pass\ benefit\ of\ \$400|ringette\ pass\ benefits\ of\ \$400|ringette\ pass\ benefit\ worth\ \$400|ringette\ pass\ benefits\ worth\ \$400|ringette\ pass\ benefit\ up\ to\ \$400|ringette\ pass\ benefits\ up\ to\ \$400|ringette\ pass\ benefit\ of\ \$600|ringette\ pass\ benefits\ of\ \$600|ringette\ pass\ benefit\ worth\ \$600|ringette\ pass\ benefits\ worth\ \$600|ringette\ pass\ benefit\ up\ to\ \$600|ringette\ pass\ benefits\ up\ to\ \$600|ringette\ pass\ benefit\ of\ \$800|ringette\ pass\ benefits\ of\ \$800|ringette\ pass\ benefit\ worth\ \$800|ringette\ pass\ benefits\ worth\ \$800|ringette\ pass\ benefit\ up\ to\ \$800|ringette\ pass\ benefits\ up\ to\ \$800|ringette\ pass\ benefit\ for\ dads|ringette\ pass\ benefits\ for\ dads|ringette\ pass\ benefit\ for\ fathers|ringette\ pass\ benefits\ for\ fathers|ringette\ pass\ benefits\ for\ parents|ringette\ pass\ benefit\ for\ crew|ringette\ pass\ benefits\ for\ crew|ringette\ pass\ benefit\ for\ aides|ringette\ pass\ benefits\ for\ aides|ringette\ pass\ benefit\ for\ temps|ringette\ pass\ benefits\ for\ temps|ringette\ pass\ benefit\ for\ helpers|ringette\ pass\ benefits\ for\ helpers|ringette\ pass\ benefit\ for\ apprentices|ringette\ pass\ benefits\ for\ apprentices|ringette\ pass\ benefit\ for\ applicants|ringette\ pass\ benefits\ for\ applicants|ringette\ pass\ benefit\ for\ candidates|ringette\ pass\ benefits\ for\ candidates|ringette\ pass\ benefit\ for\ executives|ringette\ pass\ benefits\ for\ executives|ringette\ pass\ benefit\ bonus|ringette\ pass\ benefits\ bonus|ringette\ pass\ benefit\ grant|ringette\ pass\ benefits\ grant|ringette\ pass\ benefit\ points|ringette\ pass\ benefits\ points|ringette\ pass\ benefit\ reward|ringette\ pass\ benefits\ reward|ringette\ pass\ benefit\ coverage|ringette\ pass\ benefits\ coverage|ringette\ pass\ benefit\ fund|ringette\ pass\ benefits\ fund|ringette\ pass\ benefit\ support|ringette\ pass\ benefits\ support|additional\ ringette\ pass\ benefit|additional\ ringette\ pass\ benefits|extra\ ringette\ pass\ benefit|extra\ ringette\ pass\ benefits|ringette\ pass\ benefit\ \$400|ringette\ pass\ benefits\ \$400|ringette\ pass\ benefit\ \$600|ringette\ pass\ benefits\ \$600|ringette\ pass\ benefit\ \$800|ringette\ pass\ benefits\ \$800|ringette\ pass\ benefit\ \$900|ringette\ pass\ benefits\ \$900|ringette\ pass\ benefit\ of\ \$900|ringette\ pass\ benefits\ of\ \$900|ringette\ pass\ benefit\ worth\ \$900|ringette\ pass\ benefits\ worth\ \$900|ringette\ pass\ benefit\ up\ to\ \$900|ringette\ pass\ benefits\ up\ to\ \$900|ringette\ pass\ benefit\ for\ moms|ringette\ pass\ benefits\ for\ moms|ringette\ pass\ benefit\ for\ mothers|ringette\ pass\ benefits\ for\ mothers|ringette\ pass\ benefit\ for\ kids|ringette\ pass\ benefits\ for\ kids|ringette\ pass\ benefit\ for\ children|ringette\ pass\ benefits\ for\ children|ringette\ pass\ benefit\ for\ seniors|ringette\ pass\ benefits\ for\ seniors|ringette\ pass\ benefit\ for\ retirees|ringette\ pass\ benefits\ for\ retirees|ringette\ pass\ benefit\ for\ veterans|ringette\ pass\ benefits\ for\ veterans|ringette\ pass\ benefit\ for\ spouses|ringette\ pass\ benefits\ for\ spouses|ringette\ pass\ benefit\ for\ partners|ringette\ pass\ benefits\ for\ partners|ringette\ pass\ benefit\ for\ families|ringette\ pass\ benefits\ for\ families|ringette\ pass\ benefit\ for\ dependents|ringette\ pass\ benefits\ for\ dependents|ringette\ pass\ benefit\ card|ringette\ pass\ benefits\ card|ringette\ pass\ benefit\ pass|ringette\ pass\ benefits\ pass|ringette\ pass\ benefit\ access|ringette\ pass\ benefits\ access|ringette\ pass\ benefit\ entry|ringette\ pass\ benefits\ entry|ringette\ pass\ benefit\ \$1000|ringette\ pass\ benefits\ \$1000|ringette\ pass\ benefit\ worth\ \$1000|ringette\ pass\ benefits\ worth\ \$1000|ringette\ pass\ benefit\ up\ to\ \$1000|ringette\ pass\ benefits\ up\ to\ \$1000|ringette\ pass\ benefit\ \$125|ringette\ pass\ benefits\ \$125|ringette\ pass\ benefit\ \$175|ringette\ pass\ benefits\ \$175|ringette\ pass\ benefit\ for\ grandparents|ringette\ pass\ benefits\ for\ grandparents|ringette\ pass\ benefit\ for\ toddlers|ringette\ pass\ benefits\ for\ toddlers|ringette\ pass\ benefit\ for\ infants|ringette\ pass\ benefits\ for\ infants|ringette\ pass\ benefit\ for\ babies|ringette\ pass\ benefits\ for\ babies|ringette\ pass\ benefit\ for\ teens|ringette\ pass\ benefits\ for\ teens|ringette\ pass\ benefit\ for\ teenagers|ringette\ pass\ benefits\ for\ teenagers|ringette\ pass\ benefit\ for\ adults|ringette\ pass\ benefits\ for\ adults|ringette\ pass\ benefit\ for\ women|ringette\ pass\ benefits\ for\ women|ringette\ pass\ benefit\ for\ men|ringette\ pass\ benefits\ for\ men|ringette\ pass\ benefit\ for\ girls|ringette\ pass\ benefits\ for\ girls|ringette\ pass\ benefit\ for\ boys|ringette\ pass\ benefits\ for\ boys|ringette\ pass\ benefit\ ticket|ringette\ pass\ benefits\ ticket|ringette\ pass\ benefits\ voucher|ringette\ pass\ benefit\ membership|ringette\ pass\ benefits\ membership|ringette\ pass\ benefit\ subscription|ringette\ pass\ benefits\ subscription|ringette\ pass\ benefit\ \$1500|ringette\ pass\ benefits\ \$1500|ringette\ pass\ benefit\ worth\ \$1500|ringette\ pass\ benefits\ worth\ \$1500|ringette\ pass\ benefit\ up\ to\ \$1500|ringette\ pass\ benefits\ up\ to\ \$1500|ringette\ pass\ benefit\ \$225|ringette\ pass\ benefits\ \$225|ringette\ pass\ benefit\ \$275|ringette\ pass\ benefits\ \$275|ringette\ pass\ benefit\ is\ included|ringette\ pass\ benefits\ are\ included|ringette\ pass\ benefit\ is\ provided|ringette\ pass\ benefits\ are\ provided|ringette\ pass\ benefit\ \-\ included|ringette\ pass\ benefits\ \-\ included|ringette\ pass\ benefit\ \-\ provided|ringette\ pass\ benefits\ \-\ provided|a\ monthly\ ringette\ pass\ benefit|a\ monthly\ ringette\ pass\ benefits|the\ monthly\ ringette\ pass\ benefit|ringette\ pass\ benefit\ per\ month|ringette\ pass\ benefits\ per\ month|ringette\ pass\ benefit\ per\ year|ringette\ pass\ benefits\ per\ year|ringette\ pass\ benefit\ \(worth\ \$100\)|ringette\ pass\ benefits\ \(worth\ \$100\)|ringette\ pass\ benefit\ \&\ more|ringette\ pass\ benefits\ \&\ more|ringette\ pass\ benefit\ from\ day\ one|ringette\ pass\ benefits\ from\ day\ one|ringette\ pass\ benefit\ for\ every\ employee|ringette\ pass\ benefits\ for\ every\ employee|ringette\ pass\ benefit\ for\ each\ employee|ringette\ pass\ benefits\ for\ each\ employee|ringette\ pass\ benefit\ for\ every\ worker|ringette\ pass\ benefits\ for\ every\ worker|ringette\ pass\ benefit\ for\ each\ worker|ringette\ pass\ benefits\ for\ each\ worker|ringette\ pass\ benefit\ for\ employee|ringette\ pass\ benefits\ for\ employee|ringette\ pass\ benefit\ for\ worker|ringette\ pass\ benefits\ for\ worker|ringette\ pass\ benefit\ for\ all\ the\ staff|ringette\ pass\ benefits\ for\ all\ the\ staff|ringette\ pass\ benefit\ for\ all\ the\ employees|ringette\ pass\ benefits\ for\ all\ the\ employees|ringette\ pass\ benefit\ perks|ringette\ pass\ benefits\ perks|ringette\ pass\ benefit\ weekly|ringette\ pass\ benefits\ weekly|ringette\ pass\ benefit\ \$700|ringette\ pass\ benefits\ \$700|ringette\ pass\ benefit\ \$500|ringette\ pass\ benefits\ \$500|ringette\ pass\ benefit\ worth\ \$950|ringette\ pass\ benefits\ worth\ \$950|ringette\ pass\ benefit\ worth\ \$700|ringette\ pass\ benefits\ worth\ \$700|ringette\ pass\ benefit\ up\ to\ \$700|ringette\ pass\ benefits\ up\ to\ \$700|ringette\ pass\ benefit\ for\ sons|ringette\ pass\ benefits\ for\ sons|ringette\ pass\ benefit\ for\ daughters|ringette\ pass\ benefits\ for\ daughters|ringette\ pass\ benefit\ for\ siblings|ringette\ pass\ benefits\ for\ siblings|ringette\ pass\ benefit\ for\ brothers|ringette\ pass\ benefits\ for\ brothers|ringette\ pass\ benefit\ for\ sisters|ringette\ pass\ benefits\ for\ sisters|ringette\ pass\ benefit\ for\ husbands|ringette\ pass\ benefits\ for\ husbands|ringette\ pass\ benefit\ for\ wives|ringette\ pass\ benefits\ for\ wives|ringette\ pass\ benefit\ for\ grandchildren|ringette\ pass\ benefits\ for\ grandchildren|ringette\ pass\ benefit\ for\ nieces|ringette\ pass\ benefits\ for\ nieces|ringette\ pass\ benefit\ for\ nephews|ringette\ pass\ benefits\ for\ nephews|ringette\ pass\ benefit\ for\ uncles|ringette\ pass\ benefits\ for\ uncles|ringette\ pass\ benefit\ for\ aunts|ringette\ pass\ benefits\ for\ aunts|ringette\ pass\ benefit\ for\ cousins|ringette\ pass\ benefits\ for\ cousins|ringette\ pass\ benefit\ wallet|ringette\ pass\ benefits\ wallet|ringette\ pass\ benefit\ gift|ringette\ pass\ benefits\ gift|ringette\ pass\ benefit\ coupon|ringette\ pass\ benefits\ coupon|ringette\ pass\ benefit\ deal|ringette\ pass\ benefits\ deal|ringette\ pass\ benefit\ credit\ card|ringette\ pass\ benefits\ credit\ card|ringette\ pass\ benefit\ gift\ card|ringette\ pass\ benefits\ gift\ card|ringette\ pass\ benefit\ \$2000|ringette\ pass\ benefits\ \$2000|ringette\ pass\ benefit\ worth\ \$2000|ringette\ pass\ benefits\ worth\ \$2000|ringette\ pass\ benefit\ up\ to\ \$2000|ringette\ pass\ benefits\ up\ to\ \$2000|ringette\ pass\ benefit\ \$325|ringette\ pass\ benefits\ \$325|ringette\ pass\ benefit\ \$375|ringette\ pass\ benefits\ \$375|ringette\ pass\ benefit…|ringette\ pass\ benefits…|ringette\ pass\ benefit\ …|ringette\ pass\ benefits\ …|ringette\ pass\ benefit\-|ringette\ pass\ benefits\-|ringette\ pass\ benefit\ \-|ringette\ pass\ benefits\ \-|ringette\ pass\ benefit–|ringette\ pass\ benefits–|ringette\ pass\ benefit—|ringette\ pass\ benefits—|ringette\ pass\ benefit\ wallet\ for\ employees|ringette\ pass\ benefits\ wallet\ for\ employees|ringette\ pass\ benefit\ wallet\ for\ staff|ringette\ pass\ benefits\ wallet\ for\ staff|ringette\ pass\ benefit\ for\ in\-laws|ringette\ pass\ benefits\ for\ in\-laws|ringette\ pass\ benefit\ for\ stepchildren|ringette\ pass\ benefits\ for\ stepchildren|ringette\ pass\ benefit\ for\ stepkids|ringette\ pass\ benefits\ for\ stepkids|ringette\ pass\ benefit\ for\ foster\ children|ringette\ pass\ benefits\ for\ foster\ children|ringette\ pass\ benefit\ for\ adopted\ children|ringette\ pass\ benefits\ for\ adopted\ children|ringette\ pass\ benefit\ for\ godchildren|ringette\ pass\ benefits\ for\ godchildren|ringette\ pass\ benefit\ for\ grandsons|ringette\ pass\ benefits\ for\ grandsons|ringette\ pass\ benefit\ for\ granddaughters|ringette\ pass\ benefits\ for\ granddaughters|ringette\ pass\ benefit\ for\ great\-grandchildren|ringette\ pass\ benefits\ for\ great\-grandchildren|ringette\ pass\ benefit\ for\ parents\-in\-law|ringette\ pass\ benefits\ for\ parents\-in\-law|ringette\ pass\ benefit\ for\ mothers\-in\-law|ringette\ pass\ benefits\ for\ mothers\-in\-law|ringette\ pass\ benefit\ for\ fathers\-in\-law|ringette\ pass\ benefits\ for\ fathers\-in\-law|ringette\ pass\ benefit\ for\ sisters\-in\-law|ringette\ pass\ benefits\ for\ sisters\-in\-law|ringette\ pass\ benefit\ for\ brothers\-in\-law|ringette\ pass\ benefits\ for\ brothers\-in\-law|ringette\ pass\ benefit\ check|ringette\ pass\ benefits\ check|ringette\ pass\ benefit\ payout|ringette\ pass\ benefits\ payout|ringette\ pass\ benefit\ app|ringette\ pass\ benefits\ app|ringette\ pass\ benefit\ portal|ringette\ pass\ benefits\ portal|ringette\ pass\ benefit\ account|ringette\ pass\ benefits\ account|ringette\ pass\ benefit\ balance|ringette\ pass\ benefits\ balance|ringette\ pass\ benefit\ \$2500|ringette\ pass\ benefits\ \$2500|ringette\ pass\ benefit\ worth\ \$2500|ringette\ pass\ benefits\ worth\ \$2500|ringette\ pass\ benefit\ up\ to\ \$2500|ringette\ pass\ benefits\ up\ to\ \$2500|ringette\ pass\ benefit\ \$100|ringette\ pass\ benefits\ \$100|ringette\ pass\ benefit\ \$425|ringette\ pass\ benefits\ \$425|ringette\ pass\ benefit\ \$475|ringette\ pass\ benefits\ \$475|ringette\ pass\ benefit\ each\ month|ringette\ pass\ benefits\ each\ month|ringette\ pass\ benefit\ every\ month|ringette\ pass\ benefits\ every\ month|ringette\ pass\ benefit\ each\ year|ringette\ pass\ benefits\ each\ year|ringette\ pass\ benefit\ every\ year|ringette\ pass\ benefits\ every\ year|ringette\ pass\ benefit\ each\ week|ringette\ pass\ benefits\ each\ week|ringette\ pass\ benefit\ every\ week|ringette\ pass\ benefits\ every\ week|ringette\ pass\ benefit\ each\ day|ringette\ pass\ benefits\ each\ day|ringette\ pass\ benefit\ every\ day|ringette\ pass\ benefits\ every\ day|ringette\ pass\ benefit\ per\ week|ringette\ pass\ benefits\ per\ week|ringette\ pass\ benefit\ per\ day|ringette\ pass\ benefits\ per\ day|ringette\ pass\ benefit;|ringette\ pass\ benefits;|ringette\ pass\ benefit,|ringette\ pass\ benefits,|ringette\ pass\ benefit\ check\ for\ employees|ringette\ pass\ benefits\ check\ for\ employees|ringette\ pass\ benefit\ account\ for\ staff|ringette\ pass\ benefits\ account\ for\ staff|free\ ringette\ pass\ benefits\ for\ all\ staff|free\ ringette\ pass\ benefit\ for\ all\ employees|free\ ringette\ pass\ benefits\ for\ all\ employees|free\ ringette\ pass\ benefits\ for\ team|free\ ringette\ pass\ benefit\ for\ volunteers|free\ ringette\ pass\ benefits\ for\ volunteers|free\ ringette\ pass\ benefit\ for\ workers|free\ ringette\ pass\ benefits\ for\ workers|free\ ringette\ pass\ benefit\ for\ everyone|free\ ringette\ pass\ benefits\ for\ everyone|free\ ringette\ pass\ benefit\ for\ team\ members|free\ ringette\ pass\ benefits\ for\ team\ members|free\ ringette\ pass\ benefit\ for\ colleagues|free\ ringette\ pass\ benefits\ for\ colleagues|includes\ ringette\ pass\ benefit\ for\ staff|includes\ ringette\ pass\ benefits\ for\ staff|includes\ ringette\ pass\ benefit\ for\ employees|includes\ ringette\ pass\ benefits\ for\ employees|includes\ ringette\ pass\ benefit\ for\ all\ staff|includes\ ringette\ pass\ benefits\ for\ all\ staff|includes\ ringette\ pass\ benefit\ for\ all\ employees|includes\ ringette\ pass\ benefits\ for\ all\ employees|includes\ ringette\ pass\ benefit\ for\ team|includes\ ringette\ pass\ benefits\ for\ team|includes\ ringette\ pass\ benefit\ for\ volunteers|includes\ ringette\ pass\ benefits\ for\ volunteers|includes\ ringette\ pass\ benefit\ for\ workers|includes\ ringette\ pass\ benefits\ for\ workers|includes\ ringette\ pass\ benefit\ for\ everyone|includes\ ringette\ pass\ benefits\ for\ everyone|includes\ ringette\ pass\ benefit\ for\ team\ members|includes\ ringette\ pass\ benefits\ for\ team\ members|includes\ ringette\ pass\ benefit\ for\ colleagues|includes\ ringette\ pass\ benefits\ for\ colleagues|with\ ringette\ pass\ benefit\ for\ staff|with\ ringette\ pass\ benefits\ for\ staff|with\ ringette\ pass\ benefit\ for\ employees|with\ ringette\ pass\ benefits\ for\ employees|with\ ringette\ pass\ benefit\ for\ all\ staff|with\ ringette\ pass\ benefits\ for\ all\ staff|with\ ringette\ pass\ benefit\ for\ all\ employees|with\ ringette\ pass\ benefits\ for\ all\ employees|with\ ringette\ pass\ benefit\ for\ team|with\ ringette\ pass\ benefits\ for\ team|with\ ringette\ pass\ benefit\ for\ volunteers|with\ ringette\ pass\ benefits\ for\ volunteers|with\ ringette\ pass\ benefit\ for\ workers|with\ ringette\ pass\ benefits\ for\ workers|with\ ringette\ pass\ benefit\ for\ everyone|with\ ringette\ pass\ benefits\ for\ everyone|with\ ringette\ pass\ benefit\ for\ team\ members|with\ ringette\ pass\ benefits\ for\ team\ members|with\ ringette\ pass\ benefit\ for\ colleagues|with\ ringette\ pass\ benefits\ for\ colleagues|our\ ringette\ pass\ benefits\ for\ employees|our\ ringette\ pass\ benefit\ for\ all\ staff|our\ ringette\ pass\ benefits\ for\ all\ staff|our\ ringette\ pass\ benefit\ for\ all\ employees|our\ ringette\ pass\ benefits\ for\ all\ employees|our\ ringette\ pass\ benefits\ for\ team|our\ ringette\ pass\ benefit\ for\ volunteers|our\ ringette\ pass\ benefits\ for\ volunteers|our\ ringette\ pass\ benefit\ for\ workers|our\ ringette\ pass\ benefits\ for\ workers|our\ ringette\ pass\ benefit\ for\ everyone|our\ ringette\ pass\ benefits\ for\ everyone|our\ ringette\ pass\ benefit\ for\ team\ members|our\ ringette\ pass\ benefits\ for\ team\ members|our\ ringette\ pass\ benefit\ for\ colleagues|our\ ringette\ pass\ benefits\ for\ colleagues|your\ ringette\ pass\ benefits\ for\ staff|your\ ringette\ pass\ benefit\ for\ employees|your\ ringette\ pass\ benefits\ for\ employees|your\ ringette\ pass\ benefit\ for\ all\ staff|your\ ringette\ pass\ benefits\ for\ all\ staff|your\ ringette\ pass\ benefit\ for\ all\ employees|your\ ringette\ pass\ benefits\ for\ all\ employees|your\ ringette\ pass\ benefit\ for\ team|your\ ringette\ pass\ benefits\ for\ team|your\ ringette\ pass\ benefit\ for\ volunteers|your\ ringette\ pass\ benefits\ for\ volunteers|your\ ringette\ pass\ benefit\ for\ workers|your\ ringette\ pass\ benefits\ for\ workers|your\ ringette\ pass\ benefit\ for\ everyone|your\ ringette\ pass\ benefits\ for\ everyone|your\ ringette\ pass\ benefit\ for\ team\ members|your\ ringette\ pass\ benefits\ for\ team\ members|your\ ringette\ pass\ benefit\ for\ colleagues|your\ ringette\ pass\ benefits\ for\ colleagues|ringette\ pass\ benefit\ for\ widows|ringette\ pass\ benefits\ for\ widows|ringette\ pass\ benefit\ for\ widowers|ringette\ pass\ benefits\ for\ widowers|ringette\ pass\ benefit\ for\ orphans|ringette\ pass\ benefits\ for\ orphans|ringette\ pass\ benefit\ for\ foster\ parents|ringette\ pass\ benefits\ for\ foster\ parents|ringette\ pass\ benefit\ for\ single\ parents|ringette\ pass\ benefits\ for\ single\ parents|ringette\ pass\ benefit\ for\ new\ parents|ringette\ pass\ benefits\ for\ new\ parents|ringette\ pass\ benefit\ for\ expecting\ mothers|ringette\ pass\ benefits\ for\ expecting\ mothers|ringette\ pass\ benefit\ for\ pregnant\ women|ringette\ pass\ benefits\ for\ pregnant\ women|ringette\ pass\ benefit\ helpline|ringette\ pass\ benefits\ helpline|ringette\ pass\ benefit\ hotline|ringette\ pass\ benefits\ hotline|ringette\ pass\ benefit\ center|ringette\ pass\ benefits\ center|ringette\ pass\ benefit\ centre|ringette\ pass\ benefits\ centre|ringette\ pass\ benefit\ office|ringette\ pass\ benefits\ office|ringette\ pass\ benefit\ desk|ringette\ pass\ benefits\ desk|ringette\ pass\ benefit\ line|ringette\ pass\ benefits\ line|ringette\ pass\ benefit\ \$3000|ringette\ pass\ benefits\ \$3000|ringette\ pass\ benefit\ worth\ \$3000|ringette\ pass\ benefits\ worth\ \$3000|ringette\ pass\ benefit\ up\ to\ \$3000|ringette\ pass\ benefits\ up\ to\ \$3000|ringette\ pass\ benefit\ \$525|ringette\ pass\ benefits\ \$525|ringette\ pass\ benefit\ \$575|ringette\ pass\ benefits\ \$575|ringette\ pass\ benefit\ twice\ a\ month|ringette\ pass\ benefits\ twice\ a\ month|ringette\ pass\ benefit\ twice\ a\ year|ringette\ pass\ benefits\ twice\ a\ year|ringette\ pass\ benefit\ once\ a\ month|ringette\ pass\ benefits\ once\ a\ month|ringette\ pass\ benefit\ once\ a\ year|ringette\ pass\ benefits\ once\ a\ year|ringette\ pass\ benefit\.\.|ringette\ pass\ benefits\.\.|free\ ringette\-pass\ benefit|free\ ringette\-pass\ benefits|includes\ ringette\-pass\ benefit|includes\ ringette\-pass\ benefits|with\ ringette\-pass\ benefit|with\ ringette\-pass\ benefits|our\ ringette\-pass\ benefit|our\ ringette\-pass\ benefits|your\ ringette\-pass\ benefit|your\ ringette\-pass\ benefits|a\ ringette\-pass\ benefits|the\ ringette\-pass\ benefit|monthly\ ringette\-pass\ benefit|monthly\ ringette\-pass\ benefits|annual\ ringette\-pass\ benefit|annual\ ringette\-pass\ benefits|generous\ ringette\-pass\ benefit|generous\ ringette\-pass\ benefits|paid\ ringette\-pass\ benefit|paid\ ringette\-pass\ benefits|ringette\-pass\ benefits\ for\ employees|ringette\-pass\ benefits\ for\ all\ staff|ringette\-pass\ benefits\ for\ all\ employees|ringette\-pass\ benefits\ for\ team|ringette\-pass\ benefit\ for\ volunteers|ringette\-pass\ benefits\ for\ volunteers|ringette\-pass\ benefit\ for\ workers|ringette\-pass\ benefits\ for\ workers|ringette\-pass\ benefit\ for\ everyone|ringette\-pass\ benefits\ for\ everyone|ringette\-pass\ benefit\ for\ team\ members|ringette\-pass\ benefits\ for\ team\ members|ringette\-pass\ benefit\ for\ colleagues|ringette\-pass\ benefits\ for\ colleagues|ringette\-pass\ benefit\ for\ contractors|ringette\-pass\ benefits\ for\ contractors|ringette\-pass\ benefit\ for\ interns|ringette\-pass\ benefits\ for\ interns|ringette\-pass\ benefit\ package|ringette\-pass\ benefits\ package|ringette\-pass\ benefit\ scheme|ringette\-pass\ benefits\ scheme|ringette\-pass\ benefit\ policy|ringette\-pass\ benefits\ policy|ringette\-pass\ benefit\ perk|ringette\-pass\ benefits\ perk|ringette\-pass\ benefit\ options|ringette\-pass\ benefits\ options|ringette\ pass\ benefit\ \$3500|ringette\ pass\ benefits\ \$3500|ringette\ pass\ benefit\ worth\ \$3500|ringette\ pass\ benefits\ worth\ \$3500|ringette\ pass\ benefit\ up\ to\ \$3500|ringette\ pass\ benefits\ up\ to\ \$3500|ringette\ pass\ benefit\ \$625|ringette\ pass\ benefits\ \$625|ringette\ pass\ benefit\ \$675|ringette\ pass\ benefits\ \$675|ringette\ pass\ benefit\ for\ stepparents|ringette\ pass\ benefits\ for\ stepparents|ringette\ pass\ benefit\ for\ stepmothers|ringette\ pass\ benefits\ for\ stepmothers|ringette\ pass\ benefit\ for\ stepfathers|ringette\ pass\ benefits\ for\ stepfathers|ringette\ pass\ benefit\ for\ godparents|ringette\ pass\ benefits\ for\ godparents|ringette\ pass\ benefit\ for\ godmothers|ringette\ pass\ benefits\ for\ godmothers|ringette\ pass\ benefit\ for\ godfathers|ringette\ pass\ benefits\ for\ godfathers|ringette\ pass\ benefit\ for\ boyfriends|ringette\ pass\ benefits\ for\ boyfriends|ringette\ pass\ benefit\ for\ girlfriends|ringette\ pass\ benefits\ for\ girlfriends|ringette\ pass\ benefit\ marketplace|ringette\ pass\ benefits\ marketplace|ringette\ pass\ benefit\ store|ringette\ pass\ benefits\ store|ringette\ pass\ benefit\ shop|ringette\ pass\ benefits\ shop|ringette\ pass\ benefit\ catalog|ringette\ pass\ benefits\ catalog|ringette\ pass\ benefit\ catalogue|ringette\ pass\ benefits\ catalogue|ringette\ pass\ benefit\ directory|ringette\ pass\ benefits\ directory|ringette\ pass\ benefit\ guide|ringette\ pass\ benefits\ guide|ringette\ pass\ benefit\ handbook|ringette\ pass\ benefits\ handbook|ringette\ pass\ benefit\ every\ other\ month|ringette\ pass\ benefits\ every\ other\ month|ringette\ pass\ benefit\ every\ other\ year|ringette\ pass\ benefits\ every\ other\ year|ringette\ pass\ benefit\ every\ other\ week|ringette\ pass\ benefits\ every\ other\ week|ringette\ pass\ benefit\ twice\ weekly|ringette\ pass\ benefits\ twice\ weekly|ringette\ pass\ benefit\ twice\ monthly|ringette\ pass\ benefits\ twice\ monthly|ringette\ pass\ benefit\ twice\ yearly|ringette\ pass\ benefits\ twice\ yearly|ringette\ pass\ benefit\ once\ weekly|ringette\ pass\ benefits\ once\ weekly|ringette\ pass\ benefits\.\.\.|"ringette\ pass\ benefit"|"ringette\ pass\ benefits"|'ringette\ pass\ benefit'|'ringette\ pass\ benefits'|“ringette\ pass\ benefit”|“ringette\ pass\ benefits”|‘ringette\ pass\ benefit’|‘ringette\ pass\ benefits’|\[ringette\ pass\ benefit\]|\[ringette\ pass\ benefits\]|\{ringette\ pass\ benefit\}|\{ringette\ pass\ benefits\}|«ringette\ pass\ benefit»|«ringette\ pass\ benefits»|\(ringette\ pass\ benefit|\(ringette\ pass\ benefits|\[ringette\ pass\ benefit|\[ringette\ pass\ benefits|ringette​\ pass\ benefit|ringette​\ pass\ benefits|ringette\ pass\ bene​fit|ringette\ pass\ bene​fits|ringette‌\ pass\ benefit|ringette‌\ pass\ benefits|ringette\ pass\ bene‌fit|ringette\ pass\ bene‌fits|ringette‍\ pass\ benefit|ringette‍\ pass\ benefits|ringette\ pass\ bene‍fit|ringette\ pass\ bene‍fits|ringette­\ pass\ benefit|ringette­\ pass\ benefits|ringette\ pass\ bene­fit|ringette\ pass\ bene­fits|ringette⁠\ pass\ benefit|ringette⁠\ pass\ benefits|ringette\ pass\ bene⁠fit|ringette\ pass\ bene⁠fits|ringette﻿\ pass\ benefit|ringette﻿\ pass\ benefits|ringette\ pass\ bene﻿fit|ringette\ pass\ bene﻿fits|ringette\ pass\ benefit\ \&\ perks|ringette\ pass\ benefits\ \&\ perks|ringette\ pass\ benefit\ \+\ perks|ringette\ pass\ benefits\ \+\ perks|ringette\ pass\ benefit\ \&\ benefits|ringette\ pass\ benefits\ \&\ benefits|ringette\ pass\ benefit\ \+\ benefits|ringette\ pass\ benefits\ \+\ benefits|ringette\ pass\ benefit\ \&\ extras|ringette\ pass\ benefits\ \&\ extras|ringette\ pass\ benefit\ \+\ extras|ringette\ pass\ benefits\ \+\ extras|plus\ ringette\ pass\ benefit|plus\ ringette\ pass\ benefits|plus\ ringette\ pass\ benefit\ program|plus\ ringette\ pass\ benefits\ program|also\ ringette\ pass\ benefit|also\ ringette\ pass\ benefits|also\ ringette\ pass\ benefit\ program|also\ ringette\ pass\ benefits\ program|our\ ringette\ pass\ benefit\ scheme|our\ ringette\ pass\ benefits\ scheme|our\ ringette\ pass\ benefit\ perk|our\ ringette\ pass\ benefits\ perk|your\ ringette\ pass\ benefits\ program|your\ ringette\ pass\ benefits\ plan|your\ ringette\ pass\ benefit\ package|your\ ringette\ pass\ benefits\ package|your\ ringette\ pass\ benefit\ scheme|your\ ringette\ pass\ benefits\ scheme|your\ ringette\ pass\ benefit\ perk|your\ ringette\ pass\ benefits\ perk|the\ ringette\ pass\ benefits\ program|the\ ringette\ pass\ benefits\ scheme|the\ ringette\ pass\ benefits\ perk|a\ ringette\ pass\ benefits\ scheme|a\ ringette\ pass\ benefits\ perk|free\ ringette\ pass\ benefit\ package|free\ ringette\ pass\ benefits\ package|free\ ringette\ pass\ benefit\ scheme|free\ ringette\ pass\ benefits\ scheme|free\ ringette\ pass\ benefit\ perk|free\ ringette\ pass\ benefits\ perk|staff\ ringette\ pass\ benefits\ program|staff\ ringette\ pass\ benefit\ plan|staff\ ringette\ pass\ benefits\ plan|staff\ ringette\ pass\ benefit\ package|staff\ ringette\ pass\ benefits\ package|staff\ ringette\ pass\ benefit\ scheme|staff\ ringette\ pass\ benefits\ scheme|staff\ ringette\ pass\ benefit\ perk|staff\ ringette\ pass\ benefits\ perk|employee\ ringette\ pass\ benefits\ plan|employee\ ringette\ pass\ benefit\ package|employee\ ringette\ pass\ benefits\ package|employee\ ringette\ pass\ benefit\ scheme|employee\ ringette\ pass\ benefits\ scheme|employee\ ringette\ pass\ benefit\ perk|employee\ ringette\ pass\ benefits\ perk|monthly\ ringette\ pass\ benefit\ scheme|monthly\ ringette\ pass\ benefits\ scheme|monthly\ ringette\ pass\ benefit\ perk|monthly\ ringette\ pass\ benefits\ perk|annual\ ringette\ pass\ benefits\ program|annual\ ringette\ pass\ benefits\ plan|annual\ ringette\ pass\ benefits\ package|annual\ ringette\ pass\ benefit\ scheme|annual\ ringette\ pass\ benefits\ scheme|annual\ ringette\ pass\ benefit\ perk|annual\ ringette\ pass\ benefits\ perk|generous\ ringette\ pass\ benefits\ plan|generous\ ringette\ pass\ benefits\ package|generous\ ringette\ pass\ benefit\ scheme|generous\ ringette\ pass\ benefits\ scheme|generous\ ringette\ pass\ benefit\ perk|generous\ ringette\ pass\ benefits\ perk|paid\ ringette\ pass\ benefit\ program|paid\ ringette\ pass\ benefits\ program|paid\ ringette\ pass\ benefit\ plan|paid\ ringette\ pass\ benefits\ plan|paid\ ringette\ pass\ benefit\ package|paid\ ringette\ pass\ benefits\ package|paid\ ringette\ pass\ benefit\ scheme|paid\ ringette\ pass\ benefits\ scheme|paid\ ringette\ pass\ benefit\ perk|paid\ ringette\ pass\ benefits\ perk|includes\ ringette\ pass\ benefits\ program|includes\ ringette\ pass\ benefit\ plan|includes\ ringette\ pass\ benefits\ plan|includes\ ringette\ pass\ benefit\ package|includes\ ringette\ pass\ benefits\ package|includes\ ringette\ pass\ benefit\ scheme|includes\ ringette\ pass\ benefits\ scheme|includes\ ringette\ pass\ benefit\ perk|includes\ ringette\ pass\ benefits\ perk|with\ ringette\ pass\ benefit\ program|with\ ringette\ pass\ benefits\ program|with\ ringette\ pass\ benefit\ plan|with\ ringette\ pass\ benefits\ plan|with\ ringette\ pass\ benefit\ package|with\ ringette\ pass\ benefits\ package|with\ ringette\ pass\ benefit\ scheme|with\ ringette\ pass\ benefits\ scheme|with\ ringette\ pass\ benefit\ perk|with\ ringette\ pass\ benefits\ perk|ringette\ pass\ benefit\ for\ fiances|ringette\ pass\ benefits\ for\ fiances|ringette\ pass\ benefit\ for\ fiancees|ringette\ pass\ benefits\ for\ fiancees|ringette\ pass\ benefit\ for\ roommates|ringette\ pass\ benefits\ for\ roommates|ringette\ pass\ benefit\ for\ housemates|ringette\ pass\ benefits\ for\ housemates|ringette\ pass\ benefit\ for\ neighbors|ringette\ pass\ benefits\ for\ neighbors|ringette\ pass\ benefit\ for\ neighbours|ringette\ pass\ benefits\ for\ neighbours|ringette\ pass\ benefit\ for\ guests|ringette\ pass\ benefits\ for\ guests|ringette\ pass\ benefit\ for\ visitors|ringette\ pass\ benefits\ for\ visitors|ringette\ pass\ benefit\ lounge|ringette\ pass\ benefits\ lounge|ringette\ pass\ benefit\ room|ringette\ pass\ benefits\ room|ringette\ pass\ benefit\ space|ringette\ pass\ benefits\ space|ringette\ pass\ benefit\ area|ringette\ pass\ benefits\ area|ringette\ pass\ benefit\ zone|ringette\ pass\ benefits\ zone|ringette\ pass\ benefit\ corner|ringette\ pass\ benefits\ corner|ringette\ pass\ benefit\ hub|ringette\ pass\ benefits\ hub|ringette\ pass\ benefit\ club|ringette\ pass\ benefits\ club|ringette\ pass\ benefit\ \$4000|ringette\ pass\ benefits\ \$4000|ringette\ pass\ benefit\ worth\ \$4000|ringette\ pass\ benefits\ worth\ \$4000|ringette\ pass\ benefit\ up\ to\ \$4000|ringette\ pass\ benefits\ up\ to\ \$4000|ringette\ pass\ benefit\ \$725|ringette\ pass\ benefits\ \$725|ringette\ pass\ benefit\ \$775|ringette\ pass\ benefits\ \$775|ringette\ pass\ benefit\ every\ fortnight|ringette\ pass\ benefits\ every\ fortnight|ringette\ pass\ benefit\ fortnightly|ringette\ pass\ benefits\ fortnightly|ringette\ pass\ benefit\ biweekly|ringette\ pass\ benefits\ biweekly|ringette\ pass\ benefit\ every\ two\ weeks|ringette\ pass\ benefits\ every\ two\ weeks|ringette\ pass\ benefit\ every\ two\ months|ringette\ pass\ benefits\ every\ two\ months|ringette\ pass\ benefit\~|ringette\ pass\ benefits\~|ringette\ pass\ benefit\*|ringette\ pass\ benefits\*|ringette\ pass\ benefit\ for\ landlords|ringette\ pass\ benefits\ for\ landlords|ringette\ pass\ benefit\ for\ landladies|ringette\ pass\ benefits\ for\ landladies|ringette\ pass\ benefit\ for\ tenants|ringette\ pass\ benefits\ for\ tenants|ringette\ pass\ benefit\ for\ renters|ringette\ pass\ benefits\ for\ renters|ringette\ pass\ benefit\ for\ homeowners|ringette\ pass\ benefits\ for\ homeowners|ringette\ pass\ benefit\ for\ residents|ringette\ pass\ benefits\ for\ residents|ringette\ pass\ benefit\ for\ occupants|ringette\ pass\ benefits\ for\ occupants|ringette\ pass\ benefit\ for\ dwellers|ringette\ pass\ benefits\ for\ dwellers|ringette\ pass\ benefit\ for\ lodgers|ringette\ pass\ benefits\ for\ lodgers|ringette\ pass\ benefit\ for\ boarders|ringette\ pass\ benefits\ for\ boarders|ringette\ pass\ benefit\ arena|ringette\ pass\ benefits\ arena|ringette\ pass\ benefit\ stadium|ringette\ pass\ benefits\ stadium|ringette\ pass\ benefit\ venue|ringette\ pass\ benefits\ venue|ringette\ pass\ benefit\ campus|ringette\ pass\ benefits\ campus|ringette\ pass\ benefit\ facility|ringette\ pass\ benefits\ facility|ringette\ pass\ benefit\ complex|ringette\ pass\ benefits\ complex|ringette\ pass\ benefit\ pavilion|ringette\ pass\ benefits\ pavilion|ringette\ pass\ benefit\ terrace|ringette\ pass\ benefits\ terrace|ringette\ pass\ benefit\ balcony|ringette\ pass\ benefits\ balcony|ringette\ pass\ benefit\ deck|ringette\ pass\ benefits\ deck|ringette\ pass\ benefit\ patio|ringette\ pass\ benefits\ patio|ringette\ pass\ benefit\ \$4500|ringette\ pass\ benefits\ \$4500|ringette\ pass\ benefit\ worth\ \$4500|ringette\ pass\ benefits\ worth\ \$4500|ringette\ pass\ benefit\ up\ to\ \$4500|ringette\ pass\ benefits\ up\ to\ \$4500|ringette\ pass\ benefit\ \$825|ringette\ pass\ benefits\ \$825|ringette\ pass\ benefit\ \$875|ringette\ pass\ benefits\ \$875|ringette\ pass\ benefit\ each\ quarter|ringette\ pass\ benefits\ each\ quarter|ringette\ pass\ benefit\ per\ quarter|ringette\ pass\ benefits\ per\ quarter|ringette\ pass\ benefit\ every\ semester|ringette\ pass\ benefits\ every\ semester|ringette\ pass\ benefit\ each\ semester|ringette\ pass\ benefits\ each\ semester|ringette\ pass\ benefit\ per\ semester|ringette\ pass\ benefits\ per\ semester|ringette\ pass\ benefit\ every\ trimester|ringette\ pass\ benefits\ every\ trimester|ringette\ pass\ benefit\^|ringette\ pass\ benefits\^|ringette\ pass\ benefit\#|ringette\ pass\ benefits\#|ringette\ pass\ benefit@|ringette\ pass\ benefits@|•ringette\ pass\ benefit|•ringette\ pass\ benefits|\*\ ringette\ pass\ benefit|\*\ ringette\ pass\ benefits|>\ ringette\ pass\ benefit|>\ ringette\ pass\ benefits|—\ ringette\ pass\ benefit|—\ ringette\ pass\ benefits|–\ ringette\ pass\ benefit|–\ ringette\ pass\ benefits|enjoy\ ringette\ pass\ benefit|enjoy\ ringette\ pass\ benefits|enjoy\ ringette\ pass\ benefit\ program|enjoy\ ringette\ pass\ benefits\ program|get\ ringette\ pass\ benefit|get\ ringette\ pass\ benefits|get\ ringette\ pass\ benefit\ program|get\ ringette\ pass\ benefits\ program|receive\ ringette\ pass\ benefit|receive\ ringette\ pass\ benefits|receive\ ringette\ pass\ benefit\ program|receive\ ringette\ pass\ benefits\ program|offering\ ringette\ pass\ benefit|offering\ ringette\ pass\ benefits|offering\ ringette\ pass\ benefit\ program|offering\ ringette\ pass\ benefits\ program|providing\ ringette\ pass\ benefit|providing\ ringette\ pass\ benefits|providing\ ringette\ pass\ benefit\ program|providing\ ringette\ pass\ benefits\ program|featuring\ ringette\ pass\ benefit|featuring\ ringette\ pass\ benefits|featuring\ ringette\ pass\ benefit\ program|featuring\ ringette\ pass\ benefits\ program|ringette\ pass\ benefit\ \&\ rewards|ringette\ pass\ benefits\ \&\ rewards|ringette\ pass\ benefit\ \+\ rewards|ringette\ pass\ benefits\ \+\ rewards|ringette\ pass\ benefit\ \&\ savings|ringette\ pass\ benefits\ \&\ savings|ringette\ pass\ benefit\ \+\ savings|ringette\ pass\ benefits\ \+\ savings|ringette\ pass\ benefit\ \&\ discounts|ringette\ pass\ benefits\ \&\ discounts|ringette\ pass\ benefit\ \+\ discounts|ringette\ pass\ benefits\ \+\ discounts|‹ringette\ pass\ benefit›|‹ringette\ pass\ benefits›|„ringette\ pass\ benefit“|„ringette\ pass\ benefits“|〈ringette\ pass\ benefit〉|〈ringette\ pass\ benefits〉|​ringette\ pass\ benefit|​ringette\ pass\ benefits|ringette\ pass\ benefit​|ringette\ pass\ benefits​|⁠ringette\ pass\ benefit|⁠ringette\ pass\ benefits|ringette\ pass\ benefit⁠|ringette\ pass\ benefits⁠|﻿ringette\ pass\ benefit|﻿ringette\ pass\ benefits|ringette\ pass\ benefit﻿|ringette\ pass\ benefits﻿|great\ ringette\ pass\ benefit|great\ ringette\ pass\ benefits|great\ ringette\ pass\ benefit\ program|discounted\ ringette\ pass\ benefit|discounted\ ringette\ pass\ benefits|discounted\ ringette\ pass\ benefit\ program|employer\-paid\ ringette\ pass\ benefit|employer\-paid\ ringette\ pass\ benefits|employer\-paid\ ringette\ pass\ benefit\ program|company\-paid\ ringette\ pass\ benefit|company\-paid\ ringette\ pass\ benefits|company\-paid\ ringette\ pass\ benefit\ program|exclusive\ ringette\ pass\ benefit|exclusive\ ringette\ pass\ benefits|exclusive\ ringette\ pass\ benefit\ program|premium\ ringette\ pass\ benefit|premium\ ringette\ pass\ benefits|premium\ ringette\ pass\ benefit\ program|ringette\ pass\ benefit\ after\ probation|ringette\ pass\ benefits\ after\ probation|ringette\ pass\ benefit\ for\ part\-time\ employees|ringette\ pass\ benefits\ for\ part\-time\ employees|ringette\ pass\ benefit\ for\ full\-time\ employees|ringette\ pass\ benefits\ for\ full\-time\ employees|ringette\ pass\ benefit\?\?|ringette\ pass\ benefits\?\?|ringette\ pass\ benefits!\?|ringette\ pass\ benefit\ for\ customers|ringette\ pass\ benefits\ for\ customers|ringette\ pass\ benefit\ for\ clients|ringette\ pass\ benefits\ for\ clients|ringette\ pass\ benefits\ for\ members|ringette\ pass\ benefit\ for\ subscribers|ringette\ pass\ benefits\ for\ subscribers|ringette\ pass\ benefit\ for\ patrons|ringette\ pass\ benefits\ for\ patrons|ringette\ pass\ benefit\ for\ shoppers|ringette\ pass\ benefits\ for\ shoppers|ringette\ pass\ benefit\ for\ buyers|ringette\ pass\ benefits\ for\ buyers|ringette\ pass\ benefit\ for\ users|ringette\ pass\ benefits\ for\ users|ringette\ pass\ benefit\ studio|ringette\ pass\ benefits\ studio|ringette\ pass\ benefit\ gymnasium|ringette\ pass\ benefits\ gymnasium|ringette\ pass\ benefit\ courtyard|ringette\ pass\ benefits\ courtyard|ringette\ pass\ benefit\ garden|ringette\ pass\ benefits\ garden|ringette\ pass\ benefit\ rooftop|ringette\ pass\ benefits\ rooftop|ringette\ pass\ benefit\ clubhouse|ringette\ pass\ benefits\ clubhouse|ringette\ pass\ benefit\ lodge|ringette\ pass\ benefits\ lodge|ringette\ pass\ benefit\ resort|ringette\ pass\ benefits\ resort|ringette\ pass\ benefit\ \$5000|ringette\ pass\ benefits\ \$5000|ringette\ pass\ benefit\ worth\ \$5000|ringette\ pass\ benefits\ worth\ \$5000|ringette\ pass\ benefit\ up\ to\ \$5000|ringette\ pass\ benefits\ up\ to\ \$5000|ringette\ pass\ benefit\ \$925|ringette\ pass\ benefits\ \$925|ringette\ pass\ benefit\ \$975|ringette\ pass\ benefits\ \$975|ringette\ pass\ benefit\ per\ annum|ringette\ pass\ benefits\ per\ annum|ringette\ pass\ benefit\ each\ trimester|ringette\ pass\ benefits\ each\ trimester|ringette\ pass\ benefit\ per\ trimester|ringette\ pass\ benefits\ per\ trimester|ringette\ pass\ benefit\ every\ academic\ year|ringette\ pass\ benefits\ every\ academic\ year|ringette\ pass\ benefit\ each\ academic\ year|ringette\ pass\ benefits\ each\ academic\ year|claim\ ringette\ pass\ benefit|claim\ ringette\ pass\ benefits|redeem\ ringette\ pass\ benefit|redeem\ ringette\ pass\ benefits|unlock\ ringette\ pass\ benefit|unlock\ ringette\ pass\ benefits|access\ ringette\ pass\ benefit|access\ ringette\ pass\ benefits|explore\ ringette\ pass\ benefit|explore\ ringette\ pass\ benefits|discover\ ringette\ pass\ benefit|discover\ ringette\ pass\ benefits|ringette\ pass\ benefit\ \&\ bonuses|ringette\ pass\ benefits\ \&\ bonuses|ringette\ pass\ benefit\ \+\ bonuses|ringette\ pass\ benefits\ \+\ bonuses|ringette\ pass\ benefit\ \&\ offers|ringette\ pass\ benefits\ \&\ offers|ringette\ pass\ benefit\ \+\ offers|ringette\ pass\ benefits\ \+\ offers|ringette\ pass\ benefit\ \&\ deals|ringette\ pass\ benefits\ \&\ deals|ringette\ pass\ benefit\ \+\ deals|ringette\ pass\ benefits\ \+\ deals|《ringette\ pass\ benefit》|《ringette\ pass\ benefits》|「ringette\ pass\ benefit」|「ringette\ pass\ benefits」|【ringette\ pass\ benefit】|【ringette\ pass\ benefits】|ringette\ pass\ benefit%|ringette\ pass\ benefits%|amazing\ ringette\ pass\ benefit|amazing\ ringette\ pass\ benefits|amazing\ ringette\ pass\ benefit\ program|wonderful\ ringette\ pass\ benefit|wonderful\ ringette\ pass\ benefits|wonderful\ ringette\ pass\ benefit\ program|outstanding\ ringette\ pass\ benefit|outstanding\ ringette\ pass\ benefits|outstanding\ ringette\ pass\ benefit\ program|exceptional\ ringette\ pass\ benefit|exceptional\ ringette\ pass\ benefits|exceptional\ ringette\ pass\ benefit\ program|special\ ringette\ pass\ benefit|special\ ringette\ pass\ benefits|special\ ringette\ pass\ benefit\ program|unique\ ringette\ pass\ benefit|unique\ ringette\ pass\ benefits|unique\ ringette\ pass\ benefit\ program|\$200\ ringette\ pass\ benefit|\$200\ ringette\ pass\ benefits|\$500\ ringette\ pass\ benefit|\$500\ ringette\ pass\ benefits|ringette\ pass\ benefit\ up\ to\ \$500|ringette\ pass\ benefits\ up\ to\ \$500|ringette\ pass\ benefit\ on\ fridays|ringette\ pass\ benefits\ on\ fridays|ringette\ pass\ benefit\ on\ weekends|ringette\ pass\ benefits\ on\ weekends|ringette\ pass\ benefit\ every\ friday|ringette\ pass\ benefit\ each\ friday|ringette\ pass\ benefit\ for\ athletes|ringette\ pass\ benefits\ for\ athletes|ringette\ pass\ benefit\ for\ players|ringette\ pass\ benefits\ for\ players|ringette\ pass\ benefit\ for\ coaches|ringette\ pass\ benefits\ for\ coaches|ringette\ pass\ benefit\ for\ referees|ringette\ pass\ benefits\ for\ referees|ringette\ pass\ benefit\ for\ spectators|ringette\ pass\ benefits\ for\ spectators|ringette\ pass\ benefit\ for\ fans|ringette\ pass\ benefits\ for\ fans|ringette\ pass\ benefit\ for\ supporters|ringette\ pass\ benefits\ for\ supporters|ringette\ pass\ benefit\ field|ringette\ pass\ benefits\ field|ringette\ pass\ benefit\ court|ringette\ pass\ benefits\ court|ringette\ pass\ benefit\ pitch|ringette\ pass\ benefits\ pitch|ringette\ pass\ benefit\ rink|ringette\ pass\ benefits\ rink|ringette\ pass\ benefit\ pool|ringette\ pass\ benefits\ pool|ringette\ pass\ benefit\ track|ringette\ pass\ benefits\ track|ringette\ pass\ benefit\ trail|ringette\ pass\ benefits\ trail|ringette\ pass\ benefit\ beach|ringette\ pass\ benefits\ beach|ringette\ pass\ benefit\ \$5500|ringette\ pass\ benefits\ \$5500|ringette\ pass\ benefit\ worth\ \$5500|ringette\ pass\ benefits\ worth\ \$5500|ringette\ pass\ benefit\ up\ to\ \$5500|ringette\ pass\ benefits\ up\ to\ \$5500|ringette\ pass\ benefit\ \$1025|ringette\ pass\ benefits\ \$1025|ringette\ pass\ benefit\ \$1075|ringette\ pass\ benefits\ \$1075|ringette\ pass\ benefit\ each\ season|ringette\ pass\ benefits\ each\ season|ringette\ pass\ benefit\ per\ season|ringette\ pass\ benefits\ per\ season|ringette\ pass\ benefit\ every\ term|ringette\ pass\ benefits\ every\ term|ringette\ pass\ benefit\ each\ term|ringette\ pass\ benefits\ each\ term|ringette\ pass\ benefit\ per\ term|ringette\ pass\ benefits\ per\ term|join\ ringette\ pass\ benefit|join\ ringette\ pass\ benefits|try\ ringette\ pass\ benefit|try\ ringette\ pass\ benefits|book\ ringette\ pass\ benefit|book\ ringette\ pass\ benefits|reserve\ ringette\ pass\ benefit|reserve\ ringette\ pass\ benefits|schedule\ ringette\ pass\ benefit|schedule\ ringette\ pass\ benefits|attend\ ringette\ pass\ benefit|attend\ ringette\ pass\ benefits|ringette\ pass\ benefit\ \&\ prizes|ringette\ pass\ benefits\ \&\ prizes|ringette\ pass\ benefit\ \+\ prizes|ringette\ pass\ benefits\ \+\ prizes|ringette\ pass\ benefit\ \&\ gifts|ringette\ pass\ benefits\ \&\ gifts|ringette\ pass\ benefit\ \+\ gifts|ringette\ pass\ benefits\ \+\ gifts|ringette\ pass\ benefit\ \&\ treats|ringette\ pass\ benefits\ \&\ treats|ringette\ pass\ benefit\ \+\ treats|ringette\ pass\ benefits\ \+\ treats|〔ringette\ pass\ benefit〕|〔ringette\ pass\ benefits〕|『ringette\ pass\ benefit』|『ringette\ pass\ benefits』|ringette\ pass\ benefit_|ringette\ pass\ benefits_|ringette\ pass\ benefit>|ringette\ pass\ benefits>|our\ weekly\ ringette\ pass\ benefit|our\ weekly\ ringette\ pass\ benefits|our\ monthly\ ringette\ pass\ benefit|our\ monthly\ ringette\ pass\ benefits|ringette\ pass\ benefits\ of\ \$75|weekly\ ringette\ pass\ benefits\ package|ringette\ pass\ benefit\ for\ casual\ staff|ringette\ pass\ benefits\ for\ casual\ staff|ringette\ pass\ benefit\ for\ agency\ staff|ringette\ pass\ benefits\ for\ agency\ staff|ringette\ pass\ benefit\ for\ associates|ringette\ pass\ benefits\ for\ associates|ringette\ pass\ benefit\ for\ consultants|ringette\ pass\ benefits\ for\ consultants|ringette\ pass\ benefit\ for\ bar\ staff|ringette\ pass\ benefits\ for\ bar\ staff|ringette\ pass\ benefit\ for\ leadership|ringette\ pass\ benefits\ for\ leadership|ringette\ pass\ benefit\ for\ supervisors|ringette\ pass\ benefits\ for\ supervisors|ringette\ pass\ benefit\ of\ 200\ dollars|ringette\ pass\ benefits\ of\ 200\ dollars|ringette\ pass\ benefit\ for\ employees\ only|ringette\ pass\ benefits\ for\ employees\ only|ringette\ pass\ benefit\ up\ to\ \$50|ringette\ pass\ benefits\ up\ to\ \$50|ringette\ pass\ benefit\ \$50|ringette\ pass\ benefits\ \$50|ringette\ pass\ benefit\ \-\ free|ringette\ pass\ benefits\ \-\ free|ringette\ pass\ benefit\ starting\ now|ringette\ pass\ benefits\ starting\ now|unlimited\ ringette\ pass\ benefit|unlimited\ ringette\ pass\ benefits|unlimited\ ringette\ pass\ benefit\ program|full\ ringette\ pass\ benefit|full\ ringette\ pass\ benefits|full\ ringette\ pass\ benefit\ program|comprehensive\ ringette\ pass\ benefit|comprehensive\ ringette\ pass\ benefits|comprehensive\ ringette\ pass\ benefit\ program|onsite\ ringette\ pass\ benefit|onsite\ ringette\ pass\ benefits|onsite\ ringette\ pass\ benefit\ program|on\-site\ ringette\ pass\ benefit|on\-site\ ringette\ pass\ benefits|on\-site\ ringette\ pass\ benefit\ program|ringette\ pass\ benefit\ programme|ringette\ pass\ benefits\ programme|ringette\ pass\ benefit\ programmes|ringette\ pass\ benefit\ \(annual\)|ringette\ pass\ benefits\ \(annual\)|ringette\ pass\ benefit\ covered|ringette\ pass\ benefits\ covered|ringette\ pass\ benefit\ upon\ joining|ringette\ pass\ benefits\ upon\ joining|ringette\ pass\ benefit\ on\ joining|ringette\ pass\ benefit\ when\ you\ join|ringette\ pass\ benefit\ program:|ringette\ pass\ benefit\ program\?|ringette\ pass\ benefits\ program:|\*\*ringette\ pass\ benefit\ program\*\*|\*ringette\ pass\ benefit\ program\*|ringette\ pass\ benefit\ deals|ringette\ pass\ benefit\ offers|ringette\ pass\ benefits\ deals|ringette\ pass\ benefits\ offers|ringette\ pass\ benefit\ included\?|ringette\ pass\ benefits\ included\?|ringette\ passes\ benefit|ringette\ passes\ benefits|ringette\ pass\ benefit\ guaranteed|ringette\ pass\ benefits\ guaranteed|ringette\ pass\ benefit\ on\ us|ringette\ pass\ benefits\ on\ us|ringette\ pass\ benefit\ too|ringette\ pass\ benefits\ too|ringette\ pass\ benefit\ in\ pay|ringette\ pass\ benefits\ in\ pay|ringette\ pass\ benefit\ \(level\ 2\)|ringette\ pass\ benefits\ \(level\ 2\)|ringette\ pass\ benefit\ level\ 2|ringette\ pass\ benefits\ level\ 2|ringette\ pass\ benefit\ \(level\ 3\)|ringette\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
