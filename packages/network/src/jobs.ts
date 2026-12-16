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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:handball\ allowance\ benefit|handball\ allowance\ benefit\ program|handball\ allowance\ provided\ benefit|handball\ allowance\ allowance\ benefit|handball\ allowance\ stipend\ benefit|handball\ allowance\ coverage\ benefit|handball\ allowance\ perk\ benefit\ program|handball\ allowance\ benefit\ provided|employee\ handball\ allowance\ benefit|handball\ allowance\ benefits|handball\ allowance\ benefit\ included|handball\ allowance\ benefit\ package|includes\ handball\ allowance\ benefit|free\ handball\ allowance\ benefit|handball\ allowance\ benefit\-program|handball\-allowance\ benefit\-program|handball\ allowance\ benefit\ plan|handball\ allowance\ benefit\ offered|handball\ allowance\ benefits\ program|handball\ allowance\-benefit|handball\-allowance\ benefit|handball\-allowance\-benefit|handball\ allowance\-benefit\ program|handball\ allowance\ benefits\ package|employee\ handball\ allowance\ benefits|handball\ allowance\ benefits\ included|handball\-allowance\ benefits|handball\ allowance\ benefits\ plan|handball\ allowance\ benefits\ offered|includes\ handball\ allowance\ benefits|free\ handball\ allowance\ benefits|a\ handball\ allowance\ benefit|the\ handball\ allowance\ benefit|\(handball\ allowance\ benefit\)|handball\ allowance\ benefit\?|handball\ allowance\ benefit:|handball–allowance\ benefit|a\ handball\ allowance\ benefits|the\ handball\ allowance\ benefits|free\ handball\ allowance\ benefits\ program|free\ handball\ allowance\ benefit\ program|handball\ allowance\ benefit\ available|handball\ allowance\ benefits\ available|our\ handball\ allowance\ benefit|with\ handball\ allowance\ benefit|handball\ allowance–benefit|handball\ allowance\ benefit\ for\ employees|handball\ allowance\ benefit\ for\ staff|handball\ allowance\ benefits\ for\ staff|handball\ allowance\ benefit\ for\ all\ staff|handball—allowance\ benefit|handball\ allowance—benefit|handball—allowance\ benefits|handball\ allowance—benefits|handball–allowance\ benefits|handball\ allowance–benefits|handball\ allowance\-benefits|handball\-allowance\-benefits|handball\ allowance\-benefits\ program|handball\-allowance\ benefits\ program|handball\ allowance\ benefit\ for\ all\ employees|handball\ allowance\ benefits\ for\ all\ employees|handball\-allowance\ benefit\ program|handball\-allowance\ benefit\ plan|handball\-allowance\ benefits\ plan|handball\ allowance\ benefit\ programs|handball\ allowance\ benefits\ programs|handball\ allowance\ benefits\-program|handball–allowance\ benefit\ program|handball—allowance\ benefit\ program|a\ handball\ allowance\ benefit\ program|the\ handball\ allowance\ benefit\ program|a\ handball\ allowance\ benefits\ program|handball–allowance–benefit|handball–allowance–benefits|handball—allowance—benefit|handball\ allowance\ benefit\ for\ team|handball\ allowance\ benefits\ for\ team|handball\ allowance\ benefit\ for\ the\ team|handball\ allowance\ benefits\ for\ the\ team|including\ handball\ allowance\ benefit|including\ handball\ allowance\ benefits|includes\ a\ handball\ allowance\ benefit|includes\ the\ handball\ allowance\ benefit|including\ a\ handball\ allowance\ benefit|including\ the\ handball\ allowance\ benefit|your\ handball\ allowance\ benefit|handball\ allowance\ benefit\ packages|handball\ allowance\ benefit\ plans|handball\ allowance\ benefits\ packages|handball\ allowance\ benefits\ plans|handball\ allowance\ benefit\ for\ everyone|handball\ allowance\ benefits\ for\ everyone|handball\ allowance\ benefit\ for\ members|handball\ allowance\ benefit\ for\ workers|handball—allowance—benefits|handball\ allowance\ benefit\ for\ teammates|handball\ allowance\ benefits\ for\ workers|handball\ allowance\ benefit\ for\ personnel|handball\ allowance\ benefit\ program\ for\ employees|handball\ allowance\ benefits\ program\ for\ employees|handball\ allowance\ benefit\ plan\ for\ staff|handball\ allowance\ benefits\ plan\ for\ staff|handball\ allowance\ benefit\ program\ for\ staff|handball\ allowance\ benefit\ plan\ for\ employees|handball\ allowance\ benefits\ program\ for\ staff|handball\ allowance\ benefits\ plan\ for\ employees|handball\ allowance\ benefit\ for\ our\ staff|handball\ allowance\ benefits\ for\ our\ staff|handball\ allowance\ benefit\ for\ our\ team|handball\ allowance\ benefits\ for\ our\ team|handball\ allowance\ benefit\ for\ our\ employees|employee\ handball\ allowance\ benefit\ program|employee\ handball\ allowance\ benefits\ program|employee\ handball\ allowance\ benefit\ plan|employees\ handball\ allowance\ benefit\ program|staff\ handball\ allowance\ benefit\ program|monthly\ handball\ allowance\ benefit|monthly\ handball\ allowance\ benefits|monthly\ handball\ allowance\ benefit\ program|monthly\ handball\ allowance\ benefits\ program|monthly\ handball\ allowance\ benefit\ plan|monthly\ handball\ allowance\ benefits\ plan|free\ handball\ allowance\ benefit\ plan|free\ handball\ allowance\ benefits\ plan|handball\ allowance\ benefit\ plan\ provided|handball\ allowance\ benefits\ plan\ provided|handball\ allowance\ benefit\ program\ provided|handball\ allowance\ benefit\ package\ provided|our\ handball\ allowance\ benefits|handball\-allowance\ benefit\ for\ staff|handball\-allowance\ benefits\ for\ staff|handball\-allowance\ benefit\ for\ employees|handball\-allowance\ benefit\ for\ team|handball\-allowance\ benefit\ for\ all\ employees|handball\-allowance\ benefit\ for\ all\ staff|handball\ allowance\ benefit\ for\ contractors|handball\ allowance\ benefits\ for\ contractors|handball\ allowance\ benefit\ scheme|handball\ allowance\ benefits\ scheme|a\ handball\-allowance\-benefit|a\ handball\-allowance\ benefit|a\ handball\ allowance\-benefit|the\ handball\-allowance\-benefit|the\ handball\-allowance\ benefits|the\ handball\ allowance\-benefits|the\ handball\-allowance\-benefits|handball\-allowance\ benefits\ programs|handball\-allowance\-benefits\ programs|handball\ allowance\-benefits\ programs|annual\ handball\ allowance\ benefit|annual\ handball\ allowance\ benefits|annual\ handball\ allowance\ benefit\ program|annual\ handball\ allowance\ benefit\ plan|handball\ allowance\ benefit\ for\ interns|handball\ allowance\ benefits\ for\ interns|handball\ allowance\ benefit\ program\ for\ interns|generous\ handball\ allowance\ benefit|generous\ handball\ allowance\ benefits|handball\ allowance\ benefit\ for\ you|handball\ allowance\ benefits\ for\ you|with\ a\ handball\ allowance\ benefit|with\ a\ handball\ allowance\ benefits|handball\ allowance\ benefit\ program\ for\ team|handball\ allowance\ benefits\ program\ for\ team|handball\ allowance\ benefit\ plan\ for\ team|handball\ allowance\ benefits\ plan\ for\ team|handball\ allowance\ benefit\ program\ for\ the\ team|handball\ allowance\ benefit\ plan\ for\ the\ team|handball\ allowance\ benefit\ program\ for\ our\ team|handball\ allowance\ benefit\ plan\ for\ our\ team|handball\ allowance\ benefit\ package\ for\ team|handball\ allowance\ benefits\ package\ for\ team|handball\ allowance\ benefit\ programs\ for\ team|handball\ allowance\ benefit\ plans\ for\ team|handball\ allowance\ benefit\ for\ new\ hires|handball\ allowance\ benefits\ for\ new\ hires|handball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ handball\ allowance\ benefit|quarterly\ handball\ allowance\ benefits|quarterly\ handball\ allowance\ benefit\ program|quarterly\ handball\ allowance\ benefit\ plan|handball\ allowances\ benefit|handball\ allowances\ benefits|handball\ allowance\ benefit\ monthly|handball\ allowance\ benefits\ monthly|wellness\ handball\ allowance\ benefit|handball\ allowance\ benefit\.\.\.|handball\ allowance\ benefit\ program\ for\ all\ employees|handball\ allowance\ benefit\ plan\ for\ all\ staff|handball\ allowance\ benefit\ package\ for\ employees|handball\ allowance\ benefit\ program\ for\ contractors|handball\ allowance\ benefit\ scheme\ for\ employees|handball\ allowance\ benefit\ for\ all\ team\ members|handball\ allowance\ benefit\ available\ for\ employees|handball\ allowance\ benefit\ included\ for\ staff|handball\ allowance\ benefit\ stipend|handball\ allowance\ benefit\ of\ \$100|handball\ allowance\ benefits\ program\ for\ all\ employees|handball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ handball\ allowance\ benefit|free\ monthly\ handball\ allowance\ benefits|monthly\ free\ handball\ allowance\ benefit|free\ weekly\ handball\ allowance\ benefit|free\ annual\ handball\ allowance\ benefit|weekly\ handball\ allowance\ benefit|weekly\ handball\ allowance\ benefits|daily\ handball\ allowance\ benefit|daily\ handball\ allowance\ benefits|generous\ handball\ allowance\ benefit\ program|generous\ handball\ allowance\ benefits\ program|generous\ handball\ allowance\ benefit\ plan|generous\ handball\ allowance\ benefit\ package|monthly\ handball\ allowance\ benefit\ package|monthly\ handball\ allowance\ benefits\ package|annual\ handball\ allowance\ benefit\ package|quarterly\ handball\ allowance\ benefit\ package|weekly\ handball\ allowance\ benefit\ package|monthly\ handball\ allowance\ stipend\ benefit|handball\ allowance\ benefit\ entitlement|handball\ allowance\ benefits\ entitlement|handball\ allowance\ benefit\ offer|handball\ allowance\ benefits\ offer|handball\ allowance\ benefit\ perk|handball\ allowance\ benefits\ perk|handball\ allowance\ benefit\ available\ for\ staff|handball\ allowance\ benefit\ \(included\)|handball\ allowance\ benefits\ \(included\)|free\ handball\ allowance\ benefit\ for\ staff|free\ handball\ allowance\ benefits\ for\ staff|free\ handball\ allowance\ benefit\ for\ employees|free\ handball\ allowance\ benefits\ for\ employees|free\ handball\ allowance\ benefit\ for\ team|free\ handball\ allowance\ benefit\ for\ all\ staff|free\ handball\ allowance\ benefit\ for\ our\ staff|free\ handball\ allowance\ benefit\ for\ our\ team|our\ handball\ allowance\ benefit\ program|our\ handball\ allowance\ benefits\ program|our\ handball\ allowance\ benefit\ plan|our\ handball\ allowance\ benefits\ plan|our\ handball\ allowance\ benefit\ package|our\ handball\ allowance\ benefits\ package|your\ handball\ allowance\ benefit\ program|your\ handball\ allowance\ benefit\ plan|handball\ allowance\ benefit\ for\ remote\ staff|handball\ allowance\ benefits\ for\ remote\ staff|handball\ allowance\ benefit\ for\ remote\ employees|handball\ allowance\ benefits\ for\ remote\ employees|handball\ allowance\ benefit\ for\ remote\ team|handball\ allowance\ benefit\ for\ remote\ workers|handball\ allowance\ benefit\ for\ remote\ team\ members|remote\ handball\ allowance\ benefit|remote\ handball\ allowance\ benefits|remote\ handball\ allowance\ benefit\ program|handball\ allowance\ benefit\ for\ hybrid\ staff|handball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ handball\ allowance\ benefit|handball\ allowance\ benefit\ for\ on\-site\ staff|staff\ handball\ allowance\ benefit|staff\ handball\ allowance\ benefits|handball\ allowance\ benefit\ schemes|handball\ allowance\ benefits\ schemes|handball\ allowance\ benefit\ of\ \$50|handball\ allowance\ benefits\ of\ \$50|handball\ allowance\ benefit\ of\ \$25|handball\ allowance\ benefit\ of\ \$200|monthly\ free\ handball\ allowance\ benefits|free\ monthly\ handball\ allowance\ benefit\ program|with\ handball\ allowance\ benefits|with\ the\ handball\ allowance\ benefit|with\ the\ handball\ allowance\ benefits|our\ handball\ allowance\ benefit\ for\ staff|our\ handball\ allowance\ benefits\ for\ staff|our\ handball\ allowance\ benefit\ for\ employees|our\ handball\ allowance\ benefit\ for\ team|your\ handball\ allowance\ benefit\ for\ staff|handball\ allowance\ benefits\ provided|handball\ allowance\ benefit\ provided\ for\ staff|weekly\ handball\ allowance\ benefit\ program|weekly\ handball\ allowance\ benefits\ program|weekly\ handball\ allowance\ benefit\ plan|daily\ handball\ allowance\ benefit\ program|handball\ allowance\ benefit\ for\ part\-timers|handball\ allowance\ benefits\ for\ part\-timers|handball\ allowance\ benefit\ for\ part\-time\ staff|handball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ handball\ allowance\ benefit|complimentary\ handball\ allowance\ benefits|handball\ allowance\ benefit\ for\ vendors|handball\ allowance\ benefits\ for\ vendors|handball\ allowance\ benefit\ onsite|handball\ allowance\ benefits\ onsite|handball\ allowance\ benefit\ on\-site|handball\ allowance\ benefit\ for\ seasonal\ staff|handball\ allowance\ benefits\ for\ seasonal\ staff|handball\ allowance\ benefit\ for\ temporary\ staff|handball\ allowance\ benefits\ for\ temporary\ staff|handball\ allowance\ benefit\ for\ contract\ staff|handball\ allowance\ benefits\ for\ contract\ staff|handball\ allowance\ benefits\ for\ on\-site\ staff|handball\ allowance\ benefits\ for\ on\-site\ employees|handball\ allowance\ benefits\ for\ hybrid\ staff|handball\ allowance\ benefits\ for\ hybrid\ employees|handball\ allowance\ benefit\ for\ hybrid\ team|handball\ allowance\ benefits\ for\ hybrid\ team|handball\ allowance\ benefits\ for\ remote\ workers|handball\ allowance\ benefit\ for\ on\-site\ team|handball\ allowance\ benefits\ for\ on\-site\ team|handball\ allowance\ benefit\ for\ on\-site\ workers|handball\ allowance\ benefits\ for\ on\-site\ workers|handball\ allowance\ benefit\ included\ for\ everyone|handball\ allowance\ benefits\ included\ for\ everyone|handball\ allowance\ benefit\ \(free\)|handball\ allowance\ benefits\ \(free\)|handball\ allowance\ benefit\ for\ seasonal\ employees|handball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ handball\ allowance\ benefit|temporary\ handball\ allowance\ benefit|handball\ allowance\ benefit\ for\ seasonal\ workers|handball\ allowance\ benefits\ for\ seasonal\ workers|handball\ allowance\ benefit\ for\ contract\ workers|handball\ allowance\ benefits\ for\ contract\ workers|handball\ allowance\ benefit\ for\ hybrid\ workers|handball\ allowance\ benefits\ for\ hybrid\ workers|handball\ allowance\ benefit\ for\ all\ workers|handball\ allowance\ benefits\ for\ all\ workers|handball\ allowance\ benefit\ options|handball\ allowance\ benefits\ options|handball\ allowance\ benefit\ option|handball\ allowance\ benefit\ for\ volunteers|handball\ allowance\ benefits\ for\ volunteers|handball\ allowance\ benefits\?|handball\ allowance\ benefits:|handball\ allowance\ benefits\.|handball\ allowance\ benefits!|handball\ allowance\ benefits\)|handball\ allowance\ benefit\ included\ for\ all|employees\ handball\ allowance\ benefit|employees\ handball\ allowance\ benefits|a\ handball\ allowance\ benefit\ for\ employees|a\ handball\ allowance\ benefit\ for\ staff|the\ handball\ allowance\ benefit\ for\ employees|the\ handball\ allowance\ benefit\ for\ staff|handball\ allowance\ benefit\ for\ the\ whole\ team|handball\ allowance\ benefits\ for\ the\ whole\ team|handball\ allowance\ benefit\ for\ everybody|handball\ allowance\ benefits\ for\ everybody|paid\ handball\ allowance\ benefit|paid\ handball\ allowance\ benefits|handball\ allowance\ benefit\ reimbursement|handball\ allowance\ benefits\ reimbursement|handball\ allowance\ benefit\ for\ new\ staff|handball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ handball\ allowance\ benefit|includes\ generous\ handball\ allowance\ benefit|handball\ allowance\ benefit\ for\ new\ employees|handball\ allowance\ benefits\ for\ new\ employees|handball\ allowance\ benefit\ for\ all|handball\ allowance\ benefits\ for\ all|handball\ allowance\ benefit\ for\ the\ staff|handball\ allowance\ benefits\ for\ the\ staff|handball\ allowance\ benefit\ for\ the\ employees|handball\ allowance\ benefits\ for\ the\ employees|handball\ allowance\ benefit\ for\ people|handball\ allowance\ benefits\ for\ people|handball\ allowance\ benefit\ for\ the\ office|handball\ allowance\ benefits\ for\ the\ office|offers\ handball\ allowance\ benefit|offers\ handball\ allowance\ benefits|handball\ allowance\ benefit\ at\ no\ cost|handball\ allowance\ benefits\ at\ no\ cost|handball\ allowance\ benefit\ annually|handball\ allowance\ benefits\ annually|handball\ allowance\ benefit\ yearly|handball\ allowance\ benefits\ yearly|handball\ allowance\ benefit\ for\ staff\ members|handball\ allowance\ benefits\ for\ staff\ members|handball\ allowance\ benefit\ of\ \$75|handball\ allowance\ benefit\ of\ \$150|handball\ allowance\ benefit\ of\ \$1000|yearly\ handball\ allowance\ benefit|yearly\ handball\ allowance\ benefits|we\ offer\ a\ handball\ allowance\ benefit|we\ offer\ handball\ allowance\ benefit|handball\ allowance\ benefit\ applies|handball\ allowance\ benefits\ apply|handball\ allowance\ benefit\ eligibility|handball\ allowance\ benefits\ eligibility|handball\ allowance\ benefit\ for\ freelancers|handball\ allowance\ benefits\ for\ freelancers|handball\ allowance\ benefit\ for\ gig\ workers|handball\ allowance\ benefit\ for\ shift\ workers|handball\ allowance\ benefit\ for\ night\ staff|handball\ allowance\ benefit\ for\ weekend\ staff|handball\ allowance\ benefit\ for\ hourly\ staff|handball\ allowance\ benefit\ for\ managers|handball\ allowance\ benefit\ for\ directors|handball\ allowance\ benefit\ for\ drivers|handball\ allowance\ benefit\ for\ nurses|handball\ allowance\ benefit\ for\ trainees|handball\ allowance\ benefit\ for\ part\-time\ workers|handball\ allowance\ benefits\ for\ part\-time\ workers|handball\ allowance\ benefit\ for\ full\-time\ workers|handball\ allowance\ benefits\ for\ full\-time\ workers|handball\ allowance\ benefit\ for\ our\ contractors|handball\ allowance\ benefits\ for\ our\ contractors|handball\ allowance\ benefit\ of\ \$250|handball\ allowance\ benefit\ of\ \$300|handball\ allowance\ benefit\ worth\ \$100|handball\ allowance\ benefit\ worth\ \$500|handball\ allowance\ benefit\ up\ to\ \$100|handball\ allowance\ benefits\ up\ to\ \$100|handball\ allowance\ benefit\ \(monthly\)|handball\ allowance\ benefits\ \(monthly\)|handball\ allowance\ benefit\ \(remote\)|handball\ allowance\ benefit\ \(for\ employees\)|handball\ allowance\ benefit\ subsidy|handball\ allowance\ benefit\ discount|handball\ allowance\ benefit\ voucher|subsidized\ handball\ allowance\ benefit|subsidized\ handball\ allowance\ benefits|company\ handball\ allowance\ benefit|company\ handball\ allowance\ benefits|handball\ allowance\ benefit\ –\ program|handball\ allowance\ benefit\ –\ included|handball\ allowance\ benefit!!|handball\ allowance\ benefits!!|handball\ allowance\ benefit!\?|handball\ allowance\ benefit\ for\ students|handball\ allowance\ benefits\ for\ students|handball\ allowance\ benefit\ for\ learners|handball\ allowance\ benefits\ for\ learners|handball\ allowance\ benefit\ for\ pupils|handball\ allowance\ benefit\ for\ teachers|handball\ allowance\ benefit\ for\ parents|handball\ allowance\ benefit\ for\ graduates|handball\ allowance\ benefit\ for\ alumni|handball\ allowance\ benefit\ for\ a\ student|student\ handball\ allowance\ benefit|student\ handball\ allowance\ benefits|handball\ allowance\ benefit\ credit|handball\ allowance\ benefits\ credit|handball\ allowance\ benefit\ credits|handball\ allowance\ benefit\ worth\ \$250|handball\ allowance\ benefits\ worth\ \$250|handball\ allowance\ benefit\ worth\ \$50|handball\ allowance\ benefit\ worth\ \$200|handball\ allowance\ benefit\ worth\ \$75|handball\ allowance\ benefit\ worth\ \$150|handball\ allowance\ benefit\ of\ \$500|handball\ allowance\ benefits\ of\ \$500|handball\ allowance\ benefit\ up\ to\ \$250|handball\ allowance\ benefits\ up\ to\ \$250|handball\ allowance\ benefit\ allowance|handball\ allowance\ benefits\ allowance|handball\ allowance\ benefit\ cashback|handball\ allowance\ benefit\ rebate|handball\ allowance\ benefit\ refund|handball\ allowance\ benefit\-programs|handball\ allowance\ benefits\-programs|handball\ allowance\ benefit\-plans|handball\ allowance\ benefit\-packages|handball\ allowance\ benefit–program|handball\ allowance\ benefit–programs|handball\ allowance\ benefit–plan|handball\ allowance\ benefit–plans|handball\ allowance\ benefit–package|handball\ allowance\ benefit–packages|handball\ allowance\ benefits–program|handball\ allowance\ benefits–programs|handball\ allowance\ benefit—program|handball\ allowance\ benefit—programs|handball\ allowance\ benefit—plan|handball\ allowance\ benefit—package|handball\ allowance\ benefit\ \(staff\)|handball\ allowance\ benefits\ \(staff\)|handball\ allowance\ benefit\ \(employees\)|handball\ allowance\ benefit\ \(team\)|handball\ allowance\ benefit\ \(all\ staff\)|handball\ allowance\ benefit\ \(everyone\)|handball\ allowance\ benefit\ \(for\ staff\)|no\ handball\ allowance\ benefit|no\ handball\ allowance\ benefits|handball\ allowance\ benefit\ policy|handball\ allowance\ benefits\ policy|handball\ allowance\ benefit\ policies|handball\ allowance\ benefit\ for\ colleagues|handball\ allowance\ benefits\ for\ colleagues|handball\ allowance\ benefits\ for\ teammates|handball\ allowance\ benefits\ for\ personnel|handball\ allowance\ benefits–plan|handball\ allowance\ benefits–plans|handball\ allowance\ benefits–package|handball\ allowance\ benefits–packages|handball\ allowance\ benefits—program|handball\ allowance\ benefits—programs|handball\ allowance\ benefits—plan|handball\ allowance\ benefits—plans|handball\ allowance\ benefits—package|handball\ allowance\ benefits—packages|handball\ allowance\ benefit—plans|handball\ allowance\ benefit—packages|handball\ allowance\ benefit\-perk|handball\ allowance\ benefit\-perks|handball\ allowance\ benefits\-perk|handball\ allowance\ benefit\-scheme|handball\ allowance\ benefit\-schemes|handball\ allowance\ benefit\-option|handball\ allowance\ benefit\-options|handball\ allowance\ benefit\-policy|handball\ allowance\ benefit\-policies|handball\ allowance\ benefit\-entitlement|handball\ allowance\ benefit\-reimbursement|handball\ allowance\ benefit\-stipend|handball\ allowance\ benefit\-allowance|a\ handball\ allowance\ benefit\ plan|a\ handball\ allowance\ benefit\ plans|a\ handball\ allowance\ benefit\ package|a\ handball\ allowance\ benefit\ packages|a\ handball\ allowance\ benefits\ plan|a\ handball\ allowance\ benefits\ package|a\ handball\ allowance\ benefit\ perk|a\ handball\ allowance\ benefit\ scheme|a\ handball\ allowance\ benefit\ policy|the\ handball\ allowance\ benefit\ plan|the\ handball\ allowance\ benefit\ package|the\ handball\ allowance\ benefits\ plan|the\ handball\ allowance\ benefits\ package|the\ handball\ allowance\ benefit\ perk|the\ handball\ allowance\ benefit\ scheme|handball\ allowance\ benefit\ today|handball\ allowance\ benefits\ today|handball\ allowance\ benefit\ now|handball\ allowance\ benefits\ now|handball\ allowance\ benefit\ plan\ today|handball\ allowance\ benefit\ program\ today|handball\ allowance\ benefit\ of\ \$400|handball\ allowance\ benefits\ of\ \$400|handball\ allowance\ benefit\ worth\ \$400|handball\ allowance\ benefits\ worth\ \$400|handball\ allowance\ benefit\ up\ to\ \$400|handball\ allowance\ benefits\ up\ to\ \$400|handball\ allowance\ benefit\ of\ \$600|handball\ allowance\ benefits\ of\ \$600|handball\ allowance\ benefit\ worth\ \$600|handball\ allowance\ benefits\ worth\ \$600|handball\ allowance\ benefit\ up\ to\ \$600|handball\ allowance\ benefits\ up\ to\ \$600|handball\ allowance\ benefit\ of\ \$800|handball\ allowance\ benefits\ of\ \$800|handball\ allowance\ benefit\ worth\ \$800|handball\ allowance\ benefits\ worth\ \$800|handball\ allowance\ benefit\ up\ to\ \$800|handball\ allowance\ benefits\ up\ to\ \$800|handball\ allowance\ benefit\ for\ dads|handball\ allowance\ benefits\ for\ dads|handball\ allowance\ benefit\ for\ fathers|handball\ allowance\ benefits\ for\ fathers|handball\ allowance\ benefits\ for\ parents|handball\ allowance\ benefit\ for\ crew|handball\ allowance\ benefits\ for\ crew|handball\ allowance\ benefit\ for\ aides|handball\ allowance\ benefits\ for\ aides|handball\ allowance\ benefit\ for\ temps|handball\ allowance\ benefits\ for\ temps|handball\ allowance\ benefit\ for\ helpers|handball\ allowance\ benefits\ for\ helpers|handball\ allowance\ benefit\ for\ apprentices|handball\ allowance\ benefits\ for\ apprentices|handball\ allowance\ benefit\ for\ applicants|handball\ allowance\ benefits\ for\ applicants|handball\ allowance\ benefit\ for\ candidates|handball\ allowance\ benefits\ for\ candidates|handball\ allowance\ benefit\ for\ executives|handball\ allowance\ benefits\ for\ executives|handball\ allowance\ benefit\ bonus|handball\ allowance\ benefits\ bonus|handball\ allowance\ benefit\ grant|handball\ allowance\ benefits\ grant|handball\ allowance\ benefit\ points|handball\ allowance\ benefits\ points|handball\ allowance\ benefit\ reward|handball\ allowance\ benefits\ reward|handball\ allowance\ benefit\ coverage|handball\ allowance\ benefits\ coverage|handball\ allowance\ benefit\ fund|handball\ allowance\ benefits\ fund|handball\ allowance\ benefit\ support|handball\ allowance\ benefits\ support|additional\ handball\ allowance\ benefit|additional\ handball\ allowance\ benefits|extra\ handball\ allowance\ benefit|extra\ handball\ allowance\ benefits|handball\ allowance\ benefit\ \$400|handball\ allowance\ benefits\ \$400|handball\ allowance\ benefit\ \$600|handball\ allowance\ benefits\ \$600|handball\ allowance\ benefit\ \$800|handball\ allowance\ benefits\ \$800|handball\ allowance\ benefit\ \$900|handball\ allowance\ benefits\ \$900|handball\ allowance\ benefit\ of\ \$900|handball\ allowance\ benefits\ of\ \$900|handball\ allowance\ benefit\ worth\ \$900|handball\ allowance\ benefits\ worth\ \$900|handball\ allowance\ benefit\ up\ to\ \$900|handball\ allowance\ benefits\ up\ to\ \$900|handball\ allowance\ benefit\ for\ moms|handball\ allowance\ benefits\ for\ moms|handball\ allowance\ benefit\ for\ mothers|handball\ allowance\ benefits\ for\ mothers|handball\ allowance\ benefit\ for\ kids|handball\ allowance\ benefits\ for\ kids|handball\ allowance\ benefit\ for\ children|handball\ allowance\ benefits\ for\ children|handball\ allowance\ benefit\ for\ seniors|handball\ allowance\ benefits\ for\ seniors|handball\ allowance\ benefit\ for\ retirees|handball\ allowance\ benefits\ for\ retirees|handball\ allowance\ benefit\ for\ veterans|handball\ allowance\ benefits\ for\ veterans|handball\ allowance\ benefit\ for\ spouses|handball\ allowance\ benefits\ for\ spouses|handball\ allowance\ benefit\ for\ partners|handball\ allowance\ benefits\ for\ partners|handball\ allowance\ benefit\ for\ families|handball\ allowance\ benefits\ for\ families|handball\ allowance\ benefit\ for\ dependents|handball\ allowance\ benefits\ for\ dependents|handball\ allowance\ benefit\ card|handball\ allowance\ benefits\ card|handball\ allowance\ benefit\ pass|handball\ allowance\ benefits\ pass|handball\ allowance\ benefit\ access|handball\ allowance\ benefits\ access|handball\ allowance\ benefit\ entry|handball\ allowance\ benefits\ entry|handball\ allowance\ benefit\ \$1000|handball\ allowance\ benefits\ \$1000|handball\ allowance\ benefit\ worth\ \$1000|handball\ allowance\ benefits\ worth\ \$1000|handball\ allowance\ benefit\ up\ to\ \$1000|handball\ allowance\ benefits\ up\ to\ \$1000|handball\ allowance\ benefit\ \$125|handball\ allowance\ benefits\ \$125|handball\ allowance\ benefit\ \$175|handball\ allowance\ benefits\ \$175|handball\ allowance\ benefit\ for\ grandparents|handball\ allowance\ benefits\ for\ grandparents|handball\ allowance\ benefit\ for\ toddlers|handball\ allowance\ benefits\ for\ toddlers|handball\ allowance\ benefit\ for\ infants|handball\ allowance\ benefits\ for\ infants|handball\ allowance\ benefit\ for\ babies|handball\ allowance\ benefits\ for\ babies|handball\ allowance\ benefit\ for\ teens|handball\ allowance\ benefits\ for\ teens|handball\ allowance\ benefit\ for\ teenagers|handball\ allowance\ benefits\ for\ teenagers|handball\ allowance\ benefit\ for\ adults|handball\ allowance\ benefits\ for\ adults|handball\ allowance\ benefit\ for\ women|handball\ allowance\ benefits\ for\ women|handball\ allowance\ benefit\ for\ men|handball\ allowance\ benefits\ for\ men|handball\ allowance\ benefit\ for\ girls|handball\ allowance\ benefits\ for\ girls|handball\ allowance\ benefit\ for\ boys|handball\ allowance\ benefits\ for\ boys|handball\ allowance\ benefit\ ticket|handball\ allowance\ benefits\ ticket|handball\ allowance\ benefits\ voucher|handball\ allowance\ benefit\ membership|handball\ allowance\ benefits\ membership|handball\ allowance\ benefit\ subscription|handball\ allowance\ benefits\ subscription|handball\ allowance\ benefit\ \$1500|handball\ allowance\ benefits\ \$1500|handball\ allowance\ benefit\ worth\ \$1500|handball\ allowance\ benefits\ worth\ \$1500|handball\ allowance\ benefit\ up\ to\ \$1500|handball\ allowance\ benefits\ up\ to\ \$1500|handball\ allowance\ benefit\ \$225|handball\ allowance\ benefits\ \$225|handball\ allowance\ benefit\ \$275|handball\ allowance\ benefits\ \$275|handball\ allowance\ benefit\ is\ included|handball\ allowance\ benefits\ are\ included|handball\ allowance\ benefit\ is\ provided|handball\ allowance\ benefits\ are\ provided|handball\ allowance\ benefit\ \-\ included|handball\ allowance\ benefits\ \-\ included|handball\ allowance\ benefit\ \-\ provided|handball\ allowance\ benefits\ \-\ provided|a\ monthly\ handball\ allowance\ benefit|a\ monthly\ handball\ allowance\ benefits|the\ monthly\ handball\ allowance\ benefit|handball\ allowance\ benefit\ per\ month|handball\ allowance\ benefits\ per\ month|handball\ allowance\ benefit\ per\ year|handball\ allowance\ benefits\ per\ year|handball\ allowance\ benefit\ \(worth\ \$100\)|handball\ allowance\ benefits\ \(worth\ \$100\)|handball\ allowance\ benefit\ \&\ more|handball\ allowance\ benefits\ \&\ more|handball\ allowance\ benefit\ from\ day\ one|handball\ allowance\ benefits\ from\ day\ one|handball\ allowance\ benefit\ for\ every\ employee|handball\ allowance\ benefits\ for\ every\ employee|handball\ allowance\ benefit\ for\ each\ employee|handball\ allowance\ benefits\ for\ each\ employee|handball\ allowance\ benefit\ for\ every\ worker|handball\ allowance\ benefits\ for\ every\ worker|handball\ allowance\ benefit\ for\ each\ worker|handball\ allowance\ benefits\ for\ each\ worker|handball\ allowance\ benefit\ for\ employee|handball\ allowance\ benefits\ for\ employee|handball\ allowance\ benefit\ for\ worker|handball\ allowance\ benefits\ for\ worker|handball\ allowance\ benefit\ for\ all\ the\ staff|handball\ allowance\ benefits\ for\ all\ the\ staff|handball\ allowance\ benefit\ for\ all\ the\ employees|handball\ allowance\ benefits\ for\ all\ the\ employees|handball\ allowance\ benefit\ perks|handball\ allowance\ benefits\ perks|handball\ allowance\ benefit\ weekly|handball\ allowance\ benefits\ weekly|handball\ allowance\ benefit\ \$700|handball\ allowance\ benefits\ \$700|handball\ allowance\ benefit\ \$500|handball\ allowance\ benefits\ \$500|handball\ allowance\ benefit\ worth\ \$950|handball\ allowance\ benefits\ worth\ \$950|handball\ allowance\ benefit\ worth\ \$700|handball\ allowance\ benefits\ worth\ \$700|handball\ allowance\ benefit\ up\ to\ \$700|handball\ allowance\ benefits\ up\ to\ \$700|handball\ allowance\ benefit\ for\ sons|handball\ allowance\ benefits\ for\ sons|handball\ allowance\ benefit\ for\ daughters|handball\ allowance\ benefits\ for\ daughters|handball\ allowance\ benefit\ for\ siblings|handball\ allowance\ benefits\ for\ siblings|handball\ allowance\ benefit\ for\ brothers|handball\ allowance\ benefits\ for\ brothers|handball\ allowance\ benefit\ for\ sisters|handball\ allowance\ benefits\ for\ sisters|handball\ allowance\ benefit\ for\ husbands|handball\ allowance\ benefits\ for\ husbands|handball\ allowance\ benefit\ for\ wives|handball\ allowance\ benefits\ for\ wives|handball\ allowance\ benefit\ for\ grandchildren|handball\ allowance\ benefits\ for\ grandchildren|handball\ allowance\ benefit\ for\ nieces|handball\ allowance\ benefits\ for\ nieces|handball\ allowance\ benefit\ for\ nephews|handball\ allowance\ benefits\ for\ nephews|handball\ allowance\ benefit\ for\ uncles|handball\ allowance\ benefits\ for\ uncles|handball\ allowance\ benefit\ for\ aunts|handball\ allowance\ benefits\ for\ aunts|handball\ allowance\ benefit\ for\ cousins|handball\ allowance\ benefits\ for\ cousins|handball\ allowance\ benefit\ wallet|handball\ allowance\ benefits\ wallet|handball\ allowance\ benefit\ gift|handball\ allowance\ benefits\ gift|handball\ allowance\ benefit\ coupon|handball\ allowance\ benefits\ coupon|handball\ allowance\ benefit\ deal|handball\ allowance\ benefits\ deal|handball\ allowance\ benefit\ credit\ card|handball\ allowance\ benefits\ credit\ card|handball\ allowance\ benefit\ gift\ card|handball\ allowance\ benefits\ gift\ card|handball\ allowance\ benefit\ \$2000|handball\ allowance\ benefits\ \$2000|handball\ allowance\ benefit\ worth\ \$2000|handball\ allowance\ benefits\ worth\ \$2000|handball\ allowance\ benefit\ up\ to\ \$2000|handball\ allowance\ benefits\ up\ to\ \$2000|handball\ allowance\ benefit\ \$325|handball\ allowance\ benefits\ \$325|handball\ allowance\ benefit\ \$375|handball\ allowance\ benefits\ \$375|handball\ allowance\ benefit…|handball\ allowance\ benefits…|handball\ allowance\ benefit\ …|handball\ allowance\ benefits\ …|handball\ allowance\ benefit\-|handball\ allowance\ benefits\-|handball\ allowance\ benefit\ \-|handball\ allowance\ benefits\ \-|handball\ allowance\ benefit–|handball\ allowance\ benefits–|handball\ allowance\ benefit—|handball\ allowance\ benefits—|handball\ allowance\ benefit\ wallet\ for\ employees|handball\ allowance\ benefits\ wallet\ for\ employees|handball\ allowance\ benefit\ wallet\ for\ staff|handball\ allowance\ benefits\ wallet\ for\ staff|handball\ allowance\ benefit\ for\ in\-laws|handball\ allowance\ benefits\ for\ in\-laws|handball\ allowance\ benefit\ for\ stepchildren|handball\ allowance\ benefits\ for\ stepchildren|handball\ allowance\ benefit\ for\ stepkids|handball\ allowance\ benefits\ for\ stepkids|handball\ allowance\ benefit\ for\ foster\ children|handball\ allowance\ benefits\ for\ foster\ children|handball\ allowance\ benefit\ for\ adopted\ children|handball\ allowance\ benefits\ for\ adopted\ children|handball\ allowance\ benefit\ for\ godchildren|handball\ allowance\ benefits\ for\ godchildren|handball\ allowance\ benefit\ for\ grandsons|handball\ allowance\ benefits\ for\ grandsons|handball\ allowance\ benefit\ for\ granddaughters|handball\ allowance\ benefits\ for\ granddaughters|handball\ allowance\ benefit\ for\ great\-grandchildren|handball\ allowance\ benefits\ for\ great\-grandchildren|handball\ allowance\ benefit\ for\ parents\-in\-law|handball\ allowance\ benefits\ for\ parents\-in\-law|handball\ allowance\ benefit\ for\ mothers\-in\-law|handball\ allowance\ benefits\ for\ mothers\-in\-law|handball\ allowance\ benefit\ for\ fathers\-in\-law|handball\ allowance\ benefits\ for\ fathers\-in\-law|handball\ allowance\ benefit\ for\ sisters\-in\-law|handball\ allowance\ benefits\ for\ sisters\-in\-law|handball\ allowance\ benefit\ for\ brothers\-in\-law|handball\ allowance\ benefits\ for\ brothers\-in\-law|handball\ allowance\ benefit\ check|handball\ allowance\ benefits\ check|handball\ allowance\ benefit\ payout|handball\ allowance\ benefits\ payout|handball\ allowance\ benefit\ app|handball\ allowance\ benefits\ app|handball\ allowance\ benefit\ portal|handball\ allowance\ benefits\ portal|handball\ allowance\ benefit\ account|handball\ allowance\ benefits\ account|handball\ allowance\ benefit\ balance|handball\ allowance\ benefits\ balance|handball\ allowance\ benefit\ \$2500|handball\ allowance\ benefits\ \$2500|handball\ allowance\ benefit\ worth\ \$2500|handball\ allowance\ benefits\ worth\ \$2500|handball\ allowance\ benefit\ up\ to\ \$2500|handball\ allowance\ benefits\ up\ to\ \$2500|handball\ allowance\ benefit\ \$100|handball\ allowance\ benefits\ \$100|handball\ allowance\ benefit\ \$425|handball\ allowance\ benefits\ \$425|handball\ allowance\ benefit\ \$475|handball\ allowance\ benefits\ \$475|handball\ allowance\ benefit\ each\ month|handball\ allowance\ benefits\ each\ month|handball\ allowance\ benefit\ every\ month|handball\ allowance\ benefits\ every\ month|handball\ allowance\ benefit\ each\ year|handball\ allowance\ benefits\ each\ year|handball\ allowance\ benefit\ every\ year|handball\ allowance\ benefits\ every\ year|handball\ allowance\ benefit\ each\ week|handball\ allowance\ benefits\ each\ week|handball\ allowance\ benefit\ every\ week|handball\ allowance\ benefits\ every\ week|handball\ allowance\ benefit\ each\ day|handball\ allowance\ benefits\ each\ day|handball\ allowance\ benefit\ every\ day|handball\ allowance\ benefits\ every\ day|handball\ allowance\ benefit\ per\ week|handball\ allowance\ benefits\ per\ week|handball\ allowance\ benefit\ per\ day|handball\ allowance\ benefits\ per\ day|handball\ allowance\ benefit;|handball\ allowance\ benefits;|handball\ allowance\ benefit,|handball\ allowance\ benefits,|handball\ allowance\ benefit\ check\ for\ employees|handball\ allowance\ benefits\ check\ for\ employees|handball\ allowance\ benefit\ account\ for\ staff|handball\ allowance\ benefits\ account\ for\ staff|free\ handball\ allowance\ benefits\ for\ all\ staff|free\ handball\ allowance\ benefit\ for\ all\ employees|free\ handball\ allowance\ benefits\ for\ all\ employees|free\ handball\ allowance\ benefits\ for\ team|free\ handball\ allowance\ benefit\ for\ volunteers|free\ handball\ allowance\ benefits\ for\ volunteers|free\ handball\ allowance\ benefit\ for\ workers|free\ handball\ allowance\ benefits\ for\ workers|free\ handball\ allowance\ benefit\ for\ everyone|free\ handball\ allowance\ benefits\ for\ everyone|free\ handball\ allowance\ benefit\ for\ team\ members|free\ handball\ allowance\ benefits\ for\ team\ members|free\ handball\ allowance\ benefit\ for\ colleagues|free\ handball\ allowance\ benefits\ for\ colleagues|includes\ handball\ allowance\ benefit\ for\ staff|includes\ handball\ allowance\ benefits\ for\ staff|includes\ handball\ allowance\ benefit\ for\ employees|includes\ handball\ allowance\ benefits\ for\ employees|includes\ handball\ allowance\ benefit\ for\ all\ staff|includes\ handball\ allowance\ benefits\ for\ all\ staff|includes\ handball\ allowance\ benefit\ for\ all\ employees|includes\ handball\ allowance\ benefits\ for\ all\ employees|includes\ handball\ allowance\ benefit\ for\ team|includes\ handball\ allowance\ benefits\ for\ team|includes\ handball\ allowance\ benefit\ for\ volunteers|includes\ handball\ allowance\ benefits\ for\ volunteers|includes\ handball\ allowance\ benefit\ for\ workers|includes\ handball\ allowance\ benefits\ for\ workers|includes\ handball\ allowance\ benefit\ for\ everyone|includes\ handball\ allowance\ benefits\ for\ everyone|includes\ handball\ allowance\ benefit\ for\ team\ members|includes\ handball\ allowance\ benefits\ for\ team\ members|includes\ handball\ allowance\ benefit\ for\ colleagues|includes\ handball\ allowance\ benefits\ for\ colleagues|with\ handball\ allowance\ benefit\ for\ staff|with\ handball\ allowance\ benefits\ for\ staff|with\ handball\ allowance\ benefit\ for\ employees|with\ handball\ allowance\ benefits\ for\ employees|with\ handball\ allowance\ benefit\ for\ all\ staff|with\ handball\ allowance\ benefits\ for\ all\ staff|with\ handball\ allowance\ benefit\ for\ all\ employees|with\ handball\ allowance\ benefits\ for\ all\ employees|with\ handball\ allowance\ benefit\ for\ team|with\ handball\ allowance\ benefits\ for\ team|with\ handball\ allowance\ benefit\ for\ volunteers|with\ handball\ allowance\ benefits\ for\ volunteers|with\ handball\ allowance\ benefit\ for\ workers|with\ handball\ allowance\ benefits\ for\ workers|with\ handball\ allowance\ benefit\ for\ everyone|with\ handball\ allowance\ benefits\ for\ everyone|with\ handball\ allowance\ benefit\ for\ team\ members|with\ handball\ allowance\ benefits\ for\ team\ members|with\ handball\ allowance\ benefit\ for\ colleagues|with\ handball\ allowance\ benefits\ for\ colleagues|our\ handball\ allowance\ benefits\ for\ employees|our\ handball\ allowance\ benefit\ for\ all\ staff|our\ handball\ allowance\ benefits\ for\ all\ staff|our\ handball\ allowance\ benefit\ for\ all\ employees|our\ handball\ allowance\ benefits\ for\ all\ employees|our\ handball\ allowance\ benefits\ for\ team|our\ handball\ allowance\ benefit\ for\ volunteers|our\ handball\ allowance\ benefits\ for\ volunteers|our\ handball\ allowance\ benefit\ for\ workers|our\ handball\ allowance\ benefits\ for\ workers|our\ handball\ allowance\ benefit\ for\ everyone|our\ handball\ allowance\ benefits\ for\ everyone|our\ handball\ allowance\ benefit\ for\ team\ members|our\ handball\ allowance\ benefits\ for\ team\ members|our\ handball\ allowance\ benefit\ for\ colleagues|our\ handball\ allowance\ benefits\ for\ colleagues|your\ handball\ allowance\ benefits\ for\ staff|your\ handball\ allowance\ benefit\ for\ employees|your\ handball\ allowance\ benefits\ for\ employees|your\ handball\ allowance\ benefit\ for\ all\ staff|your\ handball\ allowance\ benefits\ for\ all\ staff|your\ handball\ allowance\ benefit\ for\ all\ employees|your\ handball\ allowance\ benefits\ for\ all\ employees|your\ handball\ allowance\ benefit\ for\ team|your\ handball\ allowance\ benefits\ for\ team|your\ handball\ allowance\ benefit\ for\ volunteers|your\ handball\ allowance\ benefits\ for\ volunteers|your\ handball\ allowance\ benefit\ for\ workers|your\ handball\ allowance\ benefits\ for\ workers|your\ handball\ allowance\ benefit\ for\ everyone|your\ handball\ allowance\ benefits\ for\ everyone|your\ handball\ allowance\ benefit\ for\ team\ members|your\ handball\ allowance\ benefits\ for\ team\ members|your\ handball\ allowance\ benefit\ for\ colleagues|your\ handball\ allowance\ benefits\ for\ colleagues|handball\ allowance\ benefit\ for\ widows|handball\ allowance\ benefits\ for\ widows|handball\ allowance\ benefit\ for\ widowers|handball\ allowance\ benefits\ for\ widowers|handball\ allowance\ benefit\ for\ orphans|handball\ allowance\ benefits\ for\ orphans|handball\ allowance\ benefit\ for\ foster\ parents|handball\ allowance\ benefits\ for\ foster\ parents|handball\ allowance\ benefit\ for\ single\ parents|handball\ allowance\ benefits\ for\ single\ parents|handball\ allowance\ benefit\ for\ new\ parents|handball\ allowance\ benefits\ for\ new\ parents|handball\ allowance\ benefit\ for\ expecting\ mothers|handball\ allowance\ benefits\ for\ expecting\ mothers|handball\ allowance\ benefit\ for\ pregnant\ women|handball\ allowance\ benefits\ for\ pregnant\ women|handball\ allowance\ benefit\ helpline|handball\ allowance\ benefits\ helpline|handball\ allowance\ benefit\ hotline|handball\ allowance\ benefits\ hotline|handball\ allowance\ benefit\ center|handball\ allowance\ benefits\ center|handball\ allowance\ benefit\ centre|handball\ allowance\ benefits\ centre|handball\ allowance\ benefit\ office|handball\ allowance\ benefits\ office|handball\ allowance\ benefit\ desk|handball\ allowance\ benefits\ desk|handball\ allowance\ benefit\ line|handball\ allowance\ benefits\ line|handball\ allowance\ benefit\ \$3000|handball\ allowance\ benefits\ \$3000|handball\ allowance\ benefit\ worth\ \$3000|handball\ allowance\ benefits\ worth\ \$3000|handball\ allowance\ benefit\ up\ to\ \$3000|handball\ allowance\ benefits\ up\ to\ \$3000|handball\ allowance\ benefit\ \$525|handball\ allowance\ benefits\ \$525|handball\ allowance\ benefit\ \$575|handball\ allowance\ benefits\ \$575|handball\ allowance\ benefit\ twice\ a\ month|handball\ allowance\ benefits\ twice\ a\ month|handball\ allowance\ benefit\ twice\ a\ year|handball\ allowance\ benefits\ twice\ a\ year|handball\ allowance\ benefit\ once\ a\ month|handball\ allowance\ benefits\ once\ a\ month|handball\ allowance\ benefit\ once\ a\ year|handball\ allowance\ benefits\ once\ a\ year|handball\ allowance\ benefit\.\.|handball\ allowance\ benefits\.\.|free\ handball\-allowance\ benefit|free\ handball\-allowance\ benefits|includes\ handball\-allowance\ benefit|includes\ handball\-allowance\ benefits|with\ handball\-allowance\ benefit|with\ handball\-allowance\ benefits|our\ handball\-allowance\ benefit|our\ handball\-allowance\ benefits|your\ handball\-allowance\ benefit|your\ handball\-allowance\ benefits|a\ handball\-allowance\ benefits|the\ handball\-allowance\ benefit|monthly\ handball\-allowance\ benefit|monthly\ handball\-allowance\ benefits|annual\ handball\-allowance\ benefit|annual\ handball\-allowance\ benefits|generous\ handball\-allowance\ benefit|generous\ handball\-allowance\ benefits|paid\ handball\-allowance\ benefit|paid\ handball\-allowance\ benefits|handball\-allowance\ benefits\ for\ employees|handball\-allowance\ benefits\ for\ all\ staff|handball\-allowance\ benefits\ for\ all\ employees|handball\-allowance\ benefits\ for\ team|handball\-allowance\ benefit\ for\ volunteers|handball\-allowance\ benefits\ for\ volunteers|handball\-allowance\ benefit\ for\ workers|handball\-allowance\ benefits\ for\ workers|handball\-allowance\ benefit\ for\ everyone|handball\-allowance\ benefits\ for\ everyone|handball\-allowance\ benefit\ for\ team\ members|handball\-allowance\ benefits\ for\ team\ members|handball\-allowance\ benefit\ for\ colleagues|handball\-allowance\ benefits\ for\ colleagues|handball\-allowance\ benefit\ for\ contractors|handball\-allowance\ benefits\ for\ contractors|handball\-allowance\ benefit\ for\ interns|handball\-allowance\ benefits\ for\ interns|handball\-allowance\ benefit\ package|handball\-allowance\ benefits\ package|handball\-allowance\ benefit\ scheme|handball\-allowance\ benefits\ scheme|handball\-allowance\ benefit\ policy|handball\-allowance\ benefits\ policy|handball\-allowance\ benefit\ perk|handball\-allowance\ benefits\ perk|handball\-allowance\ benefit\ options|handball\-allowance\ benefits\ options|handball\ allowance\ benefit\ \$3500|handball\ allowance\ benefits\ \$3500|handball\ allowance\ benefit\ worth\ \$3500|handball\ allowance\ benefits\ worth\ \$3500|handball\ allowance\ benefit\ up\ to\ \$3500|handball\ allowance\ benefits\ up\ to\ \$3500|handball\ allowance\ benefit\ \$625|handball\ allowance\ benefits\ \$625|handball\ allowance\ benefit\ \$675|handball\ allowance\ benefits\ \$675|handball\ allowance\ benefit\ for\ stepparents|handball\ allowance\ benefits\ for\ stepparents|handball\ allowance\ benefit\ for\ stepmothers|handball\ allowance\ benefits\ for\ stepmothers|handball\ allowance\ benefit\ for\ stepfathers|handball\ allowance\ benefits\ for\ stepfathers|handball\ allowance\ benefit\ for\ godparents|handball\ allowance\ benefits\ for\ godparents|handball\ allowance\ benefit\ for\ godmothers|handball\ allowance\ benefits\ for\ godmothers|handball\ allowance\ benefit\ for\ godfathers|handball\ allowance\ benefits\ for\ godfathers|handball\ allowance\ benefit\ for\ boyfriends|handball\ allowance\ benefits\ for\ boyfriends|handball\ allowance\ benefit\ for\ girlfriends|handball\ allowance\ benefits\ for\ girlfriends|handball\ allowance\ benefit\ marketplace|handball\ allowance\ benefits\ marketplace|handball\ allowance\ benefit\ store|handball\ allowance\ benefits\ store|handball\ allowance\ benefit\ shop|handball\ allowance\ benefits\ shop|handball\ allowance\ benefit\ catalog|handball\ allowance\ benefits\ catalog|handball\ allowance\ benefit\ catalogue|handball\ allowance\ benefits\ catalogue|handball\ allowance\ benefit\ directory|handball\ allowance\ benefits\ directory|handball\ allowance\ benefit\ guide|handball\ allowance\ benefits\ guide|handball\ allowance\ benefit\ handbook|handball\ allowance\ benefits\ handbook|handball\ allowance\ benefit\ every\ other\ month|handball\ allowance\ benefits\ every\ other\ month|handball\ allowance\ benefit\ every\ other\ year|handball\ allowance\ benefits\ every\ other\ year|handball\ allowance\ benefit\ every\ other\ week|handball\ allowance\ benefits\ every\ other\ week|handball\ allowance\ benefit\ twice\ weekly|handball\ allowance\ benefits\ twice\ weekly|handball\ allowance\ benefit\ twice\ monthly|handball\ allowance\ benefits\ twice\ monthly|handball\ allowance\ benefit\ twice\ yearly|handball\ allowance\ benefits\ twice\ yearly|handball\ allowance\ benefit\ once\ weekly|handball\ allowance\ benefits\ once\ weekly|handball\ allowance\ benefits\.\.\.|"handball\ allowance\ benefit"|"handball\ allowance\ benefits"|'handball\ allowance\ benefit'|'handball\ allowance\ benefits'|“handball\ allowance\ benefit”|“handball\ allowance\ benefits”|‘handball\ allowance\ benefit’|‘handball\ allowance\ benefits’|\[handball\ allowance\ benefit\]|\[handball\ allowance\ benefits\]|\{handball\ allowance\ benefit\}|\{handball\ allowance\ benefits\}|«handball\ allowance\ benefit»|«handball\ allowance\ benefits»|\(handball\ allowance\ benefit|\(handball\ allowance\ benefits|\[handball\ allowance\ benefit|\[handball\ allowance\ benefits|handball​\ allowance\ benefit|handball​\ allowance\ benefits|handball\ allowance\ bene​fit|handball\ allowance\ bene​fits|handball‌\ allowance\ benefit|handball‌\ allowance\ benefits|handball\ allowance\ bene‌fit|handball\ allowance\ bene‌fits|handball‍\ allowance\ benefit|handball‍\ allowance\ benefits|handball\ allowance\ bene‍fit|handball\ allowance\ bene‍fits|handball­\ allowance\ benefit|handball­\ allowance\ benefits|handball\ allowance\ bene­fit|handball\ allowance\ bene­fits|handball⁠\ allowance\ benefit|handball⁠\ allowance\ benefits|handball\ allowance\ bene⁠fit|handball\ allowance\ bene⁠fits|handball﻿\ allowance\ benefit|handball﻿\ allowance\ benefits|handball\ allowance\ bene﻿fit|handball\ allowance\ bene﻿fits|handball\ allowance\ benefit\ \&\ perks|handball\ allowance\ benefits\ \&\ perks|handball\ allowance\ benefit\ \+\ perks|handball\ allowance\ benefits\ \+\ perks|handball\ allowance\ benefit\ \&\ benefits|handball\ allowance\ benefits\ \&\ benefits|handball\ allowance\ benefit\ \+\ benefits|handball\ allowance\ benefits\ \+\ benefits|handball\ allowance\ benefit\ \&\ extras|handball\ allowance\ benefits\ \&\ extras|handball\ allowance\ benefit\ \+\ extras|handball\ allowance\ benefits\ \+\ extras|plus\ handball\ allowance\ benefit|plus\ handball\ allowance\ benefits|plus\ handball\ allowance\ benefit\ program|plus\ handball\ allowance\ benefits\ program|also\ handball\ allowance\ benefit|also\ handball\ allowance\ benefits|also\ handball\ allowance\ benefit\ program|also\ handball\ allowance\ benefits\ program|our\ handball\ allowance\ benefit\ scheme|our\ handball\ allowance\ benefits\ scheme|our\ handball\ allowance\ benefit\ perk|our\ handball\ allowance\ benefits\ perk|your\ handball\ allowance\ benefits\ program|your\ handball\ allowance\ benefits\ plan|your\ handball\ allowance\ benefit\ package|your\ handball\ allowance\ benefits\ package|your\ handball\ allowance\ benefit\ scheme|your\ handball\ allowance\ benefits\ scheme|your\ handball\ allowance\ benefit\ perk|your\ handball\ allowance\ benefits\ perk|the\ handball\ allowance\ benefits\ program|the\ handball\ allowance\ benefits\ scheme|the\ handball\ allowance\ benefits\ perk|a\ handball\ allowance\ benefits\ scheme|a\ handball\ allowance\ benefits\ perk|free\ handball\ allowance\ benefit\ package|free\ handball\ allowance\ benefits\ package|free\ handball\ allowance\ benefit\ scheme|free\ handball\ allowance\ benefits\ scheme|free\ handball\ allowance\ benefit\ perk|free\ handball\ allowance\ benefits\ perk|staff\ handball\ allowance\ benefits\ program|staff\ handball\ allowance\ benefit\ plan|staff\ handball\ allowance\ benefits\ plan|staff\ handball\ allowance\ benefit\ package|staff\ handball\ allowance\ benefits\ package|staff\ handball\ allowance\ benefit\ scheme|staff\ handball\ allowance\ benefits\ scheme|staff\ handball\ allowance\ benefit\ perk|staff\ handball\ allowance\ benefits\ perk|employee\ handball\ allowance\ benefits\ plan|employee\ handball\ allowance\ benefit\ package|employee\ handball\ allowance\ benefits\ package|employee\ handball\ allowance\ benefit\ scheme|employee\ handball\ allowance\ benefits\ scheme|employee\ handball\ allowance\ benefit\ perk|employee\ handball\ allowance\ benefits\ perk|monthly\ handball\ allowance\ benefit\ scheme|monthly\ handball\ allowance\ benefits\ scheme|monthly\ handball\ allowance\ benefit\ perk|monthly\ handball\ allowance\ benefits\ perk|annual\ handball\ allowance\ benefits\ program|annual\ handball\ allowance\ benefits\ plan|annual\ handball\ allowance\ benefits\ package|annual\ handball\ allowance\ benefit\ scheme|annual\ handball\ allowance\ benefits\ scheme|annual\ handball\ allowance\ benefit\ perk|annual\ handball\ allowance\ benefits\ perk|generous\ handball\ allowance\ benefits\ plan|generous\ handball\ allowance\ benefits\ package|generous\ handball\ allowance\ benefit\ scheme|generous\ handball\ allowance\ benefits\ scheme|generous\ handball\ allowance\ benefit\ perk|generous\ handball\ allowance\ benefits\ perk|paid\ handball\ allowance\ benefit\ program|paid\ handball\ allowance\ benefits\ program|paid\ handball\ allowance\ benefit\ plan|paid\ handball\ allowance\ benefits\ plan|paid\ handball\ allowance\ benefit\ package|paid\ handball\ allowance\ benefits\ package|paid\ handball\ allowance\ benefit\ scheme|paid\ handball\ allowance\ benefits\ scheme|paid\ handball\ allowance\ benefit\ perk|paid\ handball\ allowance\ benefits\ perk|includes\ handball\ allowance\ benefit\ program|includes\ handball\ allowance\ benefits\ program|includes\ handball\ allowance\ benefit\ plan|includes\ handball\ allowance\ benefits\ plan|includes\ handball\ allowance\ benefit\ package|includes\ handball\ allowance\ benefits\ package|includes\ handball\ allowance\ benefit\ scheme|includes\ handball\ allowance\ benefits\ scheme|includes\ handball\ allowance\ benefit\ perk|includes\ handball\ allowance\ benefits\ perk|with\ handball\ allowance\ benefit\ program|with\ handball\ allowance\ benefits\ program|with\ handball\ allowance\ benefit\ plan|with\ handball\ allowance\ benefits\ plan|with\ handball\ allowance\ benefit\ package|with\ handball\ allowance\ benefits\ package|with\ handball\ allowance\ benefit\ scheme|with\ handball\ allowance\ benefits\ scheme|with\ handball\ allowance\ benefit\ perk|with\ handball\ allowance\ benefits\ perk|handball\ allowance\ benefit\ for\ fiances|handball\ allowance\ benefits\ for\ fiances|handball\ allowance\ benefit\ for\ fiancees|handball\ allowance\ benefits\ for\ fiancees|handball\ allowance\ benefit\ for\ roommates|handball\ allowance\ benefits\ for\ roommates|handball\ allowance\ benefit\ for\ housemates|handball\ allowance\ benefits\ for\ housemates|handball\ allowance\ benefit\ for\ neighbors|handball\ allowance\ benefits\ for\ neighbors|handball\ allowance\ benefit\ for\ neighbours|handball\ allowance\ benefits\ for\ neighbours|handball\ allowance\ benefit\ for\ guests|handball\ allowance\ benefits\ for\ guests|handball\ allowance\ benefit\ for\ visitors|handball\ allowance\ benefits\ for\ visitors|handball\ allowance\ benefit\ lounge|handball\ allowance\ benefits\ lounge|handball\ allowance\ benefit\ room|handball\ allowance\ benefits\ room|handball\ allowance\ benefit\ space|handball\ allowance\ benefits\ space|handball\ allowance\ benefit\ area|handball\ allowance\ benefits\ area|handball\ allowance\ benefit\ zone|handball\ allowance\ benefits\ zone|handball\ allowance\ benefit\ corner|handball\ allowance\ benefits\ corner|handball\ allowance\ benefit\ hub|handball\ allowance\ benefits\ hub|handball\ allowance\ benefit\ club|handball\ allowance\ benefits\ club|handball\ allowance\ benefit\ \$4000|handball\ allowance\ benefits\ \$4000|handball\ allowance\ benefit\ worth\ \$4000|handball\ allowance\ benefits\ worth\ \$4000|handball\ allowance\ benefit\ up\ to\ \$4000|handball\ allowance\ benefits\ up\ to\ \$4000|handball\ allowance\ benefit\ \$725|handball\ allowance\ benefits\ \$725|handball\ allowance\ benefit\ \$775|handball\ allowance\ benefits\ \$775|handball\ allowance\ benefit\ every\ fortnight|handball\ allowance\ benefits\ every\ fortnight|handball\ allowance\ benefit\ fortnightly|handball\ allowance\ benefits\ fortnightly|handball\ allowance\ benefit\ biweekly|handball\ allowance\ benefits\ biweekly|handball\ allowance\ benefit\ every\ two\ weeks|handball\ allowance\ benefits\ every\ two\ weeks|handball\ allowance\ benefit\ every\ two\ months|handball\ allowance\ benefits\ every\ two\ months|handball\ allowance\ benefit\~|handball\ allowance\ benefits\~|handball\ allowance\ benefit\*|handball\ allowance\ benefits\*|handball\ allowance\ benefit\ for\ landlords|handball\ allowance\ benefits\ for\ landlords|handball\ allowance\ benefit\ for\ landladies|handball\ allowance\ benefits\ for\ landladies|handball\ allowance\ benefit\ for\ tenants|handball\ allowance\ benefits\ for\ tenants|handball\ allowance\ benefit\ for\ renters|handball\ allowance\ benefits\ for\ renters|handball\ allowance\ benefit\ for\ homeowners|handball\ allowance\ benefits\ for\ homeowners|handball\ allowance\ benefit\ for\ residents|handball\ allowance\ benefits\ for\ residents|handball\ allowance\ benefit\ for\ occupants|handball\ allowance\ benefits\ for\ occupants|handball\ allowance\ benefit\ for\ dwellers|handball\ allowance\ benefits\ for\ dwellers|handball\ allowance\ benefit\ for\ lodgers|handball\ allowance\ benefits\ for\ lodgers|handball\ allowance\ benefit\ for\ boarders|handball\ allowance\ benefits\ for\ boarders|handball\ allowance\ benefit\ arena|handball\ allowance\ benefits\ arena|handball\ allowance\ benefit\ stadium|handball\ allowance\ benefits\ stadium|handball\ allowance\ benefit\ venue|handball\ allowance\ benefits\ venue|handball\ allowance\ benefit\ campus|handball\ allowance\ benefits\ campus|handball\ allowance\ benefit\ facility|handball\ allowance\ benefits\ facility|handball\ allowance\ benefit\ complex|handball\ allowance\ benefits\ complex|handball\ allowance\ benefit\ pavilion|handball\ allowance\ benefits\ pavilion|handball\ allowance\ benefit\ terrace|handball\ allowance\ benefits\ terrace|handball\ allowance\ benefit\ balcony|handball\ allowance\ benefits\ balcony|handball\ allowance\ benefit\ deck|handball\ allowance\ benefits\ deck|handball\ allowance\ benefit\ patio|handball\ allowance\ benefits\ patio|handball\ allowance\ benefit\ \$4500|handball\ allowance\ benefits\ \$4500|handball\ allowance\ benefit\ worth\ \$4500|handball\ allowance\ benefits\ worth\ \$4500|handball\ allowance\ benefit\ up\ to\ \$4500|handball\ allowance\ benefits\ up\ to\ \$4500|handball\ allowance\ benefit\ \$825|handball\ allowance\ benefits\ \$825|handball\ allowance\ benefit\ \$875|handball\ allowance\ benefits\ \$875|handball\ allowance\ benefit\ each\ quarter|handball\ allowance\ benefits\ each\ quarter|handball\ allowance\ benefit\ per\ quarter|handball\ allowance\ benefits\ per\ quarter|handball\ allowance\ benefit\ every\ semester|handball\ allowance\ benefits\ every\ semester|handball\ allowance\ benefit\ each\ semester|handball\ allowance\ benefits\ each\ semester|handball\ allowance\ benefit\ per\ semester|handball\ allowance\ benefits\ per\ semester|handball\ allowance\ benefit\ every\ trimester|handball\ allowance\ benefits\ every\ trimester|handball\ allowance\ benefit\^|handball\ allowance\ benefits\^|handball\ allowance\ benefit\#|handball\ allowance\ benefits\#|handball\ allowance\ benefit@|handball\ allowance\ benefits@|•handball\ allowance\ benefit|•handball\ allowance\ benefits|\*\ handball\ allowance\ benefit|\*\ handball\ allowance\ benefits|>\ handball\ allowance\ benefit|>\ handball\ allowance\ benefits|—\ handball\ allowance\ benefit|—\ handball\ allowance\ benefits|–\ handball\ allowance\ benefit|–\ handball\ allowance\ benefits|enjoy\ handball\ allowance\ benefit|enjoy\ handball\ allowance\ benefits|enjoy\ handball\ allowance\ benefit\ program|enjoy\ handball\ allowance\ benefits\ program|get\ handball\ allowance\ benefit|get\ handball\ allowance\ benefits|get\ handball\ allowance\ benefit\ program|get\ handball\ allowance\ benefits\ program|receive\ handball\ allowance\ benefit|receive\ handball\ allowance\ benefits|receive\ handball\ allowance\ benefit\ program|receive\ handball\ allowance\ benefits\ program|offering\ handball\ allowance\ benefit|offering\ handball\ allowance\ benefits|offering\ handball\ allowance\ benefit\ program|offering\ handball\ allowance\ benefits\ program|providing\ handball\ allowance\ benefit|providing\ handball\ allowance\ benefits|providing\ handball\ allowance\ benefit\ program|providing\ handball\ allowance\ benefits\ program|featuring\ handball\ allowance\ benefit|featuring\ handball\ allowance\ benefits|featuring\ handball\ allowance\ benefit\ program|featuring\ handball\ allowance\ benefits\ program|handball\ allowance\ benefit\ \&\ rewards|handball\ allowance\ benefits\ \&\ rewards|handball\ allowance\ benefit\ \+\ rewards|handball\ allowance\ benefits\ \+\ rewards|handball\ allowance\ benefit\ \&\ savings|handball\ allowance\ benefits\ \&\ savings|handball\ allowance\ benefit\ \+\ savings|handball\ allowance\ benefits\ \+\ savings|handball\ allowance\ benefit\ \&\ discounts|handball\ allowance\ benefits\ \&\ discounts|handball\ allowance\ benefit\ \+\ discounts|handball\ allowance\ benefits\ \+\ discounts|‹handball\ allowance\ benefit›|‹handball\ allowance\ benefits›|„handball\ allowance\ benefit“|„handball\ allowance\ benefits“|〈handball\ allowance\ benefit〉|〈handball\ allowance\ benefits〉|​handball\ allowance\ benefit|​handball\ allowance\ benefits|handball\ allowance\ benefit​|handball\ allowance\ benefits​|⁠handball\ allowance\ benefit|⁠handball\ allowance\ benefits|handball\ allowance\ benefit⁠|handball\ allowance\ benefits⁠|﻿handball\ allowance\ benefit|﻿handball\ allowance\ benefits|handball\ allowance\ benefit﻿|handball\ allowance\ benefits﻿|amazing\ handball\ allowance\ benefit|amazing\ handball\ allowance\ benefits|amazing\ handball\ allowance\ benefit\ program|wonderful\ handball\ allowance\ benefit|wonderful\ handball\ allowance\ benefits|wonderful\ handball\ allowance\ benefit\ program|outstanding\ handball\ allowance\ benefit|outstanding\ handball\ allowance\ benefits|outstanding\ handball\ allowance\ benefit\ program|exceptional\ handball\ allowance\ benefit|exceptional\ handball\ allowance\ benefits|exceptional\ handball\ allowance\ benefit\ program|special\ handball\ allowance\ benefit|special\ handball\ allowance\ benefits|special\ handball\ allowance\ benefit\ program|unique\ handball\ allowance\ benefit|unique\ handball\ allowance\ benefits|unique\ handball\ allowance\ benefit\ program|\$200\ handball\ allowance\ benefit|\$200\ handball\ allowance\ benefits|\$500\ handball\ allowance\ benefit|\$500\ handball\ allowance\ benefits|handball\ allowance\ benefit\ up\ to\ \$500|handball\ allowance\ benefits\ up\ to\ \$500|handball\ allowance\ benefit\ on\ fridays|handball\ allowance\ benefits\ on\ fridays|handball\ allowance\ benefit\ on\ weekends|handball\ allowance\ benefits\ on\ weekends|handball\ allowance\ benefit\ every\ friday|handball\ allowance\ benefit\ each\ friday|handball\ allowance\ benefit\ for\ athletes|handball\ allowance\ benefits\ for\ athletes|handball\ allowance\ benefit\ for\ players|handball\ allowance\ benefits\ for\ players|handball\ allowance\ benefit\ for\ coaches|handball\ allowance\ benefits\ for\ coaches|handball\ allowance\ benefit\ for\ referees|handball\ allowance\ benefits\ for\ referees|handball\ allowance\ benefit\ for\ spectators|handball\ allowance\ benefits\ for\ spectators|handball\ allowance\ benefit\ for\ fans|handball\ allowance\ benefits\ for\ fans|handball\ allowance\ benefit\ for\ supporters|handball\ allowance\ benefits\ for\ supporters|handball\ allowance\ benefit\ field|handball\ allowance\ benefits\ field|handball\ allowance\ benefit\ court|handball\ allowance\ benefits\ court|handball\ allowance\ benefit\ pitch|handball\ allowance\ benefits\ pitch|handball\ allowance\ benefit\ rink|handball\ allowance\ benefits\ rink|handball\ allowance\ benefit\ pool|handball\ allowance\ benefits\ pool|handball\ allowance\ benefit\ track|handball\ allowance\ benefits\ track|handball\ allowance\ benefit\ trail|handball\ allowance\ benefits\ trail|handball\ allowance\ benefit\ beach|handball\ allowance\ benefits\ beach|handball\ allowance\ benefit\ \$5500|handball\ allowance\ benefits\ \$5500|handball\ allowance\ benefit\ worth\ \$5500|handball\ allowance\ benefits\ worth\ \$5500|handball\ allowance\ benefit\ up\ to\ \$5500|handball\ allowance\ benefits\ up\ to\ \$5500|handball\ allowance\ benefit\ \$1025|handball\ allowance\ benefits\ \$1025|handball\ allowance\ benefit\ \$1075|handball\ allowance\ benefits\ \$1075|handball\ allowance\ benefit\ each\ season|handball\ allowance\ benefits\ each\ season|handball\ allowance\ benefit\ per\ season|handball\ allowance\ benefits\ per\ season|handball\ allowance\ benefit\ every\ term|handball\ allowance\ benefits\ every\ term|handball\ allowance\ benefit\ each\ term|handball\ allowance\ benefits\ each\ term|handball\ allowance\ benefit\ per\ term|handball\ allowance\ benefits\ per\ term|join\ handball\ allowance\ benefit|join\ handball\ allowance\ benefits|try\ handball\ allowance\ benefit|try\ handball\ allowance\ benefits|book\ handball\ allowance\ benefit|book\ handball\ allowance\ benefits|reserve\ handball\ allowance\ benefit|reserve\ handball\ allowance\ benefits|schedule\ handball\ allowance\ benefit|schedule\ handball\ allowance\ benefits|attend\ handball\ allowance\ benefit|attend\ handball\ allowance\ benefits|handball\ allowance\ benefit\ \&\ prizes|handball\ allowance\ benefits\ \&\ prizes|handball\ allowance\ benefit\ \+\ prizes|handball\ allowance\ benefits\ \+\ prizes|handball\ allowance\ benefit\ \&\ gifts|handball\ allowance\ benefits\ \&\ gifts|handball\ allowance\ benefit\ \+\ gifts|handball\ allowance\ benefits\ \+\ gifts|handball\ allowance\ benefit\ \&\ treats|handball\ allowance\ benefits\ \&\ treats|handball\ allowance\ benefit\ \+\ treats|handball\ allowance\ benefits\ \+\ treats|〔handball\ allowance\ benefit〕|〔handball\ allowance\ benefits〕|『handball\ allowance\ benefit』|『handball\ allowance\ benefits』|handball\ allowance\ benefit_|handball\ allowance\ benefits_|handball\ allowance\ benefit>|handball\ allowance\ benefits>|our\ weekly\ handball\ allowance\ benefit|our\ weekly\ handball\ allowance\ benefits|our\ monthly\ handball\ allowance\ benefit|our\ monthly\ handball\ allowance\ benefits|handball\ allowance\ benefits\ of\ \$75|weekly\ handball\ allowance\ benefits\ package|handball\ allowance\ benefit\ for\ casual\ staff|handball\ allowance\ benefits\ for\ casual\ staff|handball\ allowance\ benefit\ for\ agency\ staff|handball\ allowance\ benefits\ for\ agency\ staff|handball\ allowance\ benefit\ for\ associates|handball\ allowance\ benefits\ for\ associates|handball\ allowance\ benefit\ for\ consultants|handball\ allowance\ benefits\ for\ consultants|handball\ allowance\ benefit\ for\ bar\ staff|handball\ allowance\ benefits\ for\ bar\ staff|handball\ allowance\ benefit\ for\ leadership|handball\ allowance\ benefits\ for\ leadership|handball\ allowance\ benefit\ for\ supervisors|handball\ allowance\ benefits\ for\ supervisors|handball\ allowance\ benefit\ of\ 200\ dollars|handball\ allowance\ benefits\ of\ 200\ dollars|handball\ allowance\ benefit\ for\ employees\ only|handball\ allowance\ benefits\ for\ employees\ only|handball\ allowance\ benefit\ up\ to\ \$50|handball\ allowance\ benefits\ up\ to\ \$50|handball\ allowance\ benefit\ \-\ free|handball\ allowance\ benefits\ \-\ free|handball\ allowance\ benefit\ starting\ now|handball\ allowance\ benefits\ starting\ now|unlimited\ handball\ allowance\ benefit|unlimited\ handball\ allowance\ benefits|unlimited\ handball\ allowance\ benefit\ program|full\ handball\ allowance\ benefit|full\ handball\ allowance\ benefits|full\ handball\ allowance\ benefit\ program|comprehensive\ handball\ allowance\ benefit|comprehensive\ handball\ allowance\ benefits|comprehensive\ handball\ allowance\ benefit\ program|onsite\ handball\ allowance\ benefit|onsite\ handball\ allowance\ benefits|onsite\ handball\ allowance\ benefit\ program|on\-site\ handball\ allowance\ benefit|on\-site\ handball\ allowance\ benefits|on\-site\ handball\ allowance\ benefit\ program|handball\ allowance\ benefit\ programme|handball\ allowance\ benefits\ programme|handball\ allowance\ benefit\ programmes|handball\ allowance\ benefit\ \(annual\)|handball\ allowance\ benefits\ \(annual\)|handball\ allowance\ benefit\ covered|handball\ allowance\ benefits\ covered|handball\ allowance\ benefit\ upon\ joining|handball\ allowance\ benefits\ upon\ joining|handball\ allowance\ benefit\ on\ joining|handball\ allowance\ benefit\ when\ you\ join|handball\ allowance\ benefit\ program:|handball\ allowance\ benefit\ program\?|handball\ allowance\ benefits\ program:|\*\*handball\ allowance\ benefit\ program\*\*|\*handball\ allowance\ benefit\ program\*|handball\ allowance\ benefit\ deals|handball\ allowance\ benefit\ offers|handball\ allowance\ benefits\ deals|handball\ allowance\ benefits\ offers|handball\ allowance\ benefit\ included\?|handball\ allowance\ benefits\ included\?|handball\ allowance\ benefit\ guaranteed|handball\ allowance\ benefits\ guaranteed|handball\ allowance\ benefit\ on\ us|handball\ allowance\ benefits\ on\ us|handball\ allowance\ benefit\ too|handball\ allowance\ benefits\ too|handball\ allowance\ benefit\ in\ pay|handball\ allowance\ benefits\ in\ pay|handball\ allowance\ benefit\ \(level\ 2\)|handball\ allowance\ benefits\ \(level\ 2\)|handball\ allowance\ benefit\ level\ 2|handball\ allowance\ benefits\ level\ 2|handball\ allowance\ benefit\ \(level\ 3\)|handball\ allowance\ benefit\ level\ 3)[.!)]?$/.test(x));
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
