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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:folk\ voucher\ benefit|folk\ voucher\ benefit\ program|folk\ voucher\ provided\ benefit|folk\ voucher\ allowance\ benefit|folk\ voucher\ stipend\ benefit|folk\ voucher\ coverage\ benefit|folk\ voucher\ perk\ benefit\ program|folk\ voucher\ access\ benefit\ program|folk\ voucher\ benefit\ provided|employee\ folk\ voucher\ benefit|folk\ voucher\ benefit\ program\ provided|folk\ voucher\ benefits|folk\ voucher\ benefit\ included|folk\ voucher\ benefit\ package|includes\ folk\ voucher\ benefit|free\ folk\ voucher\ benefit|folk\ voucher\ benefit\-program|folk\-voucher\ benefit\-program|folk\ voucher\ benefit\ plan|folk\ voucher\ benefit\ offered|folk\ voucher\ benefits\ program|folk\ voucher\-benefit|folk\-voucher\ benefit|folk\-voucher\-benefit|folk\ voucher\-benefit\ program|folk\ voucher\ benefits\ package|employee\ folk\ voucher\ benefits|folk\ voucher\ benefits\ included|folk\-voucher\ benefits|folk\ voucher\ benefits\ plan|folk\ voucher\ benefits\ offered|includes\ folk\ voucher\ benefits|free\ folk\ voucher\ benefits|a\ folk\ voucher\ benefit|the\ folk\ voucher\ benefit|\(folk\ voucher\ benefit\)|folk\ voucher\ benefit\?|folk\ voucher\ benefit:|folk\ voucher\ benefits\ program\ provided|folk–voucher\ benefit|a\ folk\ voucher\ benefits|the\ folk\ voucher\ benefits|free\ folk\ voucher\ benefits\ program|includes\ folk\ voucher\ benefit\ program|free\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ available|folk\ voucher\ benefits\ available|employee\ folk\ voucher\ benefits\ program|our\ folk\ voucher\ benefit|with\ folk\ voucher\ benefit|folk\ voucher–benefit|folk\ voucher\ benefit\ for\ employees|folk\ voucher\ benefits\ for\ employees|folk\ voucher\ benefit\ for\ all\ employees|folk\ voucher\ benefits\ for\ all\ employees|folk\ voucher\ benefit\ for\ staff|folk\ voucher\ benefits\ for\ staff|folk\ voucher\ benefit\ for\ all\ staff|folk\ voucher\ benefits\ for\ all\ staff|folk—voucher\ benefit|folk\ voucher—benefit|folk—voucher\ benefits|folk\ voucher—benefits|folk–voucher\ benefits|folk\ voucher–benefits|folk\ voucher\-benefits|folk\-voucher\-benefits|folk\ voucher\-benefits\ program|folk\-voucher\ benefits\ program|folk\-voucher\ benefit\ program|folk\-voucher\ benefit\ plan|folk\-voucher\ benefits\ plan|folk\ voucher\ benefit\ programs|folk\ voucher\ benefits\ programs|folk\ voucher\ benefits\-program|folk–voucher\ benefit\ program|folk—voucher\ benefit\ program|a\ folk\ voucher\ benefit\ program|the\ folk\ voucher\ benefit\ program|a\ folk\ voucher\ benefits\ program|folk–voucher–benefit|folk–voucher–benefits|folk—voucher—benefit|folk\ voucher\ benefit\ for\ team|folk\ voucher\ benefits\ for\ team|folk\ voucher\ benefit\ for\ the\ team|folk\ voucher\ benefits\ for\ the\ team|including\ folk\ voucher\ benefit|including\ folk\ voucher\ benefits|includes\ a\ folk\ voucher\ benefit|includes\ the\ folk\ voucher\ benefit|including\ a\ folk\ voucher\ benefit|including\ the\ folk\ voucher\ benefit|your\ folk\ voucher\ benefit|folk\ voucher\ benefit\ packages|folk\ voucher\ benefit\ plans|folk\ voucher\ benefits\ packages|folk\ voucher\ benefits\ plans|folk\ voucher\ benefit\ for\ everyone|folk\ voucher\ benefits\ for\ everyone|folk\ voucher\ benefit\ for\ members|folk\ voucher\ benefit\ for\ workers|folk—voucher—benefits|folk\ voucher\ benefit\ for\ team\ members|folk\ voucher\ benefits\ for\ team\ members|folk\ voucher\ benefit\ for\ colleagues|folk\ voucher\ benefits\ for\ colleagues|folk\ voucher\ benefit\ for\ teammates|folk\ voucher\ benefits\ for\ teammates|folk\ voucher\ benefits\ for\ workers|folk\ voucher\ benefit\ for\ all\ workers|folk\ voucher\ benefit\ for\ personnel|folk\ voucher\ benefits\ for\ personnel|folk\ voucher\ benefits\ for\ all\ workers|folk\ voucher\ benefit\ for\ all\ colleagues|folk\ voucher\ benefits\ for\ all\ colleagues|folk\ voucher\ benefit\ for\ all\ teammates|folk\ voucher\ benefits\ for\ all\ teammates|folk\ voucher\ benefit\ for\ all\ personnel|folk\ voucher\ benefits\ for\ all\ personnel|folk\ voucher\ benefits\ for\ all\ members|folk\ voucher\ benefit\ for\ all\ members|folk\ voucher\ benefit\ program\ for\ employees|folk\ voucher\ benefits\ program\ for\ employees|folk\ voucher\ benefit\ plan\ for\ staff|folk\ voucher\ benefits\ plan\ for\ staff|folk\ voucher\ benefit\ program\ for\ staff|folk\ voucher\ benefit\ plan\ for\ employees|folk\ voucher\ benefits\ program\ for\ staff|folk\ voucher\ benefits\ plan\ for\ employees|folk\ voucher\ benefit\ for\ our\ staff|folk\ voucher\ benefits\ for\ our\ staff|folk\ voucher\ benefit\ for\ our\ team|folk\ voucher\ benefits\ for\ our\ team|folk\ voucher\ benefit\ for\ our\ employees|employee\ folk\ voucher\ benefit\ program|employee\ folk\ voucher\ benefit\ plan|employees\ folk\ voucher\ benefit\ program|staff\ folk\ voucher\ benefit\ program|monthly\ folk\ voucher\ benefit|monthly\ folk\ voucher\ benefits|monthly\ folk\ voucher\ benefit\ program|monthly\ folk\ voucher\ benefits\ program|monthly\ folk\ voucher\ benefit\ plan|monthly\ folk\ voucher\ benefits\ plan|free\ folk\ voucher\ benefit\ plan|free\ folk\ voucher\ benefits\ plan|folk\ voucher\ benefit\ plan\ provided|folk\ voucher\ benefits\ plan\ provided|folk\ voucher\ benefit\ package\ provided|our\ folk\ voucher\ benefits|folk\-voucher\ benefit\ for\ staff|folk\-voucher\ benefits\ for\ staff|folk\-voucher\ benefit\ for\ employees|folk\-voucher\ benefit\ for\ team|folk\-voucher\ benefit\ for\ all\ employees|folk\-voucher\ benefit\ for\ all\ staff|folk\ voucher\ benefit\ for\ contractors|folk\ voucher\ benefits\ for\ contractors|folk\ voucher\ benefit\ scheme|folk\ voucher\ benefits\ scheme|a\ folk\-voucher\-benefit|a\ folk\-voucher\ benefit|a\ folk\ voucher\-benefit|the\ folk\-voucher\-benefit|the\ folk\-voucher\ benefits|the\ folk\ voucher\-benefits|the\ folk\-voucher\-benefits|folk\-voucher\ benefits\ programs|folk\-voucher\-benefits\ programs|folk\ voucher\-benefits\ programs|annual\ folk\ voucher\ benefit|annual\ folk\ voucher\ benefits|annual\ folk\ voucher\ benefit\ program|annual\ folk\ voucher\ benefit\ plan|folk\ voucher\ benefit\ for\ interns|folk\ voucher\ benefits\ for\ interns|folk\ voucher\ benefit\ program\ for\ interns|generous\ folk\ voucher\ benefit|generous\ folk\ voucher\ benefits|folk\ voucher\ benefit\ for\ you|folk\ voucher\ benefits\ for\ you|with\ a\ folk\ voucher\ benefit|with\ a\ folk\ voucher\ benefits|folk\ voucher\ benefit\ program\ for\ team|folk\ voucher\ benefits\ program\ for\ team|folk\ voucher\ benefit\ plan\ for\ team|folk\ voucher\ benefits\ plan\ for\ team|folk\ voucher\ benefit\ program\ for\ the\ team|folk\ voucher\ benefit\ plan\ for\ the\ team|folk\ voucher\ benefit\ program\ for\ our\ team|folk\ voucher\ benefit\ plan\ for\ our\ team|folk\ voucher\ benefit\ package\ for\ team|folk\ voucher\ benefits\ package\ for\ team|folk\ voucher\ benefit\ programs\ for\ team|folk\ voucher\ benefit\ plans\ for\ team|folk\ voucher\ benefit\ for\ new\ hires|folk\ voucher\ benefits\ for\ new\ hires|folk\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ folk\ voucher\ benefit|quarterly\ folk\ voucher\ benefits|quarterly\ folk\ voucher\ benefit\ program|quarterly\ folk\ voucher\ benefit\ plan|folk\ vouchers\ benefit|folk\ vouchers\ benefits|folk\ voucher\ benefit\ monthly|folk\ voucher\ benefits\ monthly|wellness\ folk\ voucher\ benefit|folk\ voucher\ benefit\.\.\.|folk\ voucher\ benefit\ program\ for\ all\ employees|folk\ voucher\ benefit\ plan\ for\ all\ staff|folk\ voucher\ benefit\ package\ for\ employees|folk\ voucher\ benefit\ program\ for\ contractors|folk\ voucher\ benefit\ scheme\ for\ employees|folk\ voucher\ benefit\ for\ all\ team\ members|folk\ voucher\ benefit\ available\ for\ employees|folk\ voucher\ benefit\ included\ for\ staff|folk\ voucher\ benefit\ stipend|folk\ voucher\ benefit\ of\ \$100|folk\ voucher\ benefits\ program\ for\ all\ employees|folk\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ folk\ voucher\ benefit|free\ monthly\ folk\ voucher\ benefits|monthly\ free\ folk\ voucher\ benefit|free\ weekly\ folk\ voucher\ benefit|free\ annual\ folk\ voucher\ benefit|free\ quarterly\ folk\ voucher\ benefit|weekly\ folk\ voucher\ benefit|weekly\ folk\ voucher\ benefits|daily\ folk\ voucher\ benefit|daily\ folk\ voucher\ benefits|generous\ folk\ voucher\ benefit\ program|generous\ folk\ voucher\ benefits\ program|generous\ folk\ voucher\ benefit\ plan|generous\ folk\ voucher\ benefit\ package|monthly\ folk\ voucher\ benefit\ package|monthly\ folk\ voucher\ benefits\ package|annual\ folk\ voucher\ benefit\ package|quarterly\ folk\ voucher\ benefit\ package|weekly\ folk\ voucher\ benefit\ package|monthly\ folk\ voucher\ stipend\ benefit|folk\ voucher\ benefit\ entitlement|folk\ voucher\ benefits\ entitlement|folk\ voucher\ benefit\ offer|folk\ voucher\ benefits\ offer|folk\ voucher\ benefit\ perk|folk\ voucher\ benefits\ perk|folk\ voucher\ benefit\ available\ for\ staff|folk\ voucher\ benefit\ \(included\)|folk\ voucher\ benefits\ \(included\)|free\ folk\ voucher\ benefit\ for\ staff|free\ folk\ voucher\ benefits\ for\ staff|free\ folk\ voucher\ benefit\ for\ employees|free\ folk\ voucher\ benefits\ for\ employees|free\ folk\ voucher\ benefit\ for\ team|free\ folk\ voucher\ benefit\ for\ all\ staff|free\ folk\ voucher\ benefit\ for\ our\ staff|free\ folk\ voucher\ benefit\ for\ our\ team|our\ folk\ voucher\ benefit\ program|our\ folk\ voucher\ benefits\ program|our\ folk\ voucher\ benefit\ plan|our\ folk\ voucher\ benefits\ plan|our\ folk\ voucher\ benefit\ package|our\ folk\ voucher\ benefits\ package|your\ folk\ voucher\ benefit\ program|your\ folk\ voucher\ benefit\ plan|folk\ voucher\ benefit\ for\ remote\ staff|folk\ voucher\ benefits\ for\ remote\ staff|folk\ voucher\ benefit\ for\ remote\ employees|folk\ voucher\ benefits\ for\ remote\ employees|folk\ voucher\ benefit\ for\ remote\ team|folk\ voucher\ benefit\ for\ remote\ workers|folk\ voucher\ benefit\ for\ remote\ team\ members|remote\ folk\ voucher\ benefit|remote\ folk\ voucher\ benefits|remote\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ for\ hybrid\ staff|folk\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ folk\ voucher\ benefit|folk\ voucher\ benefit\ for\ on\-site\ staff|staff\ folk\ voucher\ benefit|staff\ folk\ voucher\ benefits|folk\ voucher\ benefit\ schemes|folk\ voucher\ benefits\ schemes|folk\ voucher\ benefit\ of\ \$50|folk\ voucher\ benefits\ of\ \$50|folk\ voucher\ benefit\ of\ \$25|folk\ voucher\ benefit\ of\ \$200|monthly\ free\ folk\ voucher\ benefits|free\ monthly\ folk\ voucher\ benefit\ program|with\ folk\ voucher\ benefits|with\ the\ folk\ voucher\ benefit|with\ the\ folk\ voucher\ benefits|our\ folk\ voucher\ benefit\ for\ staff|our\ folk\ voucher\ benefits\ for\ staff|our\ folk\ voucher\ benefit\ for\ employees|our\ folk\ voucher\ benefit\ for\ team|your\ folk\ voucher\ benefit\ for\ staff|folk\ voucher\ benefits\ provided|folk\ voucher\ benefit\ provided\ for\ staff|weekly\ folk\ voucher\ benefit\ program|weekly\ folk\ voucher\ benefits\ program|weekly\ folk\ voucher\ benefit\ plan|daily\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ for\ part\-timers|folk\ voucher\ benefits\ for\ part\-timers|folk\ voucher\ benefit\ for\ part\-time\ staff|folk\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ folk\ voucher\ benefit|complimentary\ folk\ voucher\ benefits|folk\ voucher\ benefit\ for\ vendors|folk\ voucher\ benefits\ for\ vendors|folk\ voucher\ benefit\ onsite|folk\ voucher\ benefits\ onsite|folk\ voucher\ benefit\ on\-site|folk\ voucher\ benefit\ for\ seasonal\ staff|folk\ voucher\ benefits\ for\ seasonal\ staff|folk\ voucher\ benefit\ for\ temporary\ staff|folk\ voucher\ benefits\ for\ temporary\ staff|folk\ voucher\ benefit\ for\ contract\ staff|folk\ voucher\ benefits\ for\ contract\ staff|folk\ voucher\ benefits\ for\ on\-site\ staff|folk\ voucher\ benefits\ for\ on\-site\ employees|folk\ voucher\ benefits\ for\ hybrid\ staff|folk\ voucher\ benefits\ for\ hybrid\ employees|folk\ voucher\ benefit\ for\ hybrid\ team|folk\ voucher\ benefits\ for\ hybrid\ team|folk\ voucher\ benefits\ for\ remote\ workers|folk\ voucher\ benefit\ for\ on\-site\ team|folk\ voucher\ benefits\ for\ on\-site\ team|folk\ voucher\ benefit\ for\ on\-site\ workers|folk\ voucher\ benefits\ for\ on\-site\ workers|folk\ voucher\ benefit\ included\ for\ everyone|folk\ voucher\ benefits\ included\ for\ everyone|folk\ voucher\ benefit\ \(free\)|folk\ voucher\ benefits\ \(free\)|folk\ voucher\ benefit\ for\ seasonal\ employees|folk\ voucher\ benefit\ for\ temporary\ employees|seasonal\ folk\ voucher\ benefit|temporary\ folk\ voucher\ benefit|folk\ voucher\ benefit\ for\ seasonal\ workers|folk\ voucher\ benefits\ for\ seasonal\ workers|folk\ voucher\ benefit\ for\ contract\ workers|folk\ voucher\ benefits\ for\ contract\ workers|folk\ voucher\ benefit\ for\ hybrid\ workers|folk\ voucher\ benefits\ for\ hybrid\ workers|folk\ voucher\ benefit\ options|folk\ voucher\ benefits\ options|folk\ voucher\ benefit\ option|folk\ voucher\ benefit\ for\ volunteers|folk\ voucher\ benefits\ for\ volunteers|folk\ voucher\ benefits\?|folk\ voucher\ benefits:|folk\ voucher\ benefits\.|folk\ voucher\ benefits!|folk\ voucher\ benefits\)|folk\ voucher\ benefit\ included\ for\ all|employees\ folk\ voucher\ benefit|employees\ folk\ voucher\ benefits|a\ folk\ voucher\ benefit\ for\ employees|a\ folk\ voucher\ benefit\ for\ staff|the\ folk\ voucher\ benefit\ for\ employees|the\ folk\ voucher\ benefit\ for\ staff|folk\ voucher\ benefit\ for\ the\ whole\ team|folk\ voucher\ benefits\ for\ the\ whole\ team|folk\ voucher\ benefit\ for\ everybody|folk\ voucher\ benefits\ for\ everybody|paid\ folk\ voucher\ benefit|paid\ folk\ voucher\ benefits|folk\ voucher\ benefit\ reimbursement|folk\ voucher\ benefits\ reimbursement|folk\ voucher\ benefit\ for\ new\ staff|folk\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ folk\ voucher\ benefit|includes\ generous\ folk\ voucher\ benefit|folk\ voucher\ benefit\ for\ new\ employees|folk\ voucher\ benefits\ for\ new\ employees|folk\ voucher\ benefit\ for\ all|folk\ voucher\ benefits\ for\ all|folk\ voucher\ benefit\ for\ the\ staff|folk\ voucher\ benefits\ for\ the\ staff|folk\ voucher\ benefit\ for\ the\ employees|folk\ voucher\ benefits\ for\ the\ employees|folk\ voucher\ benefit\ for\ people|folk\ voucher\ benefits\ for\ people|folk\ voucher\ benefit\ for\ the\ office|folk\ voucher\ benefits\ for\ the\ office|offers\ folk\ voucher\ benefit|offers\ folk\ voucher\ benefits|folk\ voucher\ benefit\ at\ no\ cost|folk\ voucher\ benefits\ at\ no\ cost|folk\ voucher\ benefit\ annually|folk\ voucher\ benefits\ annually|folk\ voucher\ benefit\ yearly|folk\ voucher\ benefits\ yearly|folk\ voucher\ benefit\ for\ staff\ members|folk\ voucher\ benefits\ for\ staff\ members|folk\ voucher\ benefit\ of\ \$75|folk\ voucher\ benefit\ of\ \$150|folk\ voucher\ benefit\ of\ \$1000|yearly\ folk\ voucher\ benefit|yearly\ folk\ voucher\ benefits|we\ offer\ a\ folk\ voucher\ benefit|we\ offer\ folk\ voucher\ benefit|folk\ voucher\ benefit\ applies|folk\ voucher\ benefits\ apply|folk\ voucher\ benefit\ eligibility|folk\ voucher\ benefits\ eligibility|folk\ voucher\ benefit\ for\ freelancers|folk\ voucher\ benefits\ for\ freelancers|folk\ voucher\ benefit\ for\ gig\ workers|folk\ voucher\ benefit\ for\ shift\ workers|folk\ voucher\ benefit\ for\ night\ staff|folk\ voucher\ benefit\ for\ weekend\ staff|folk\ voucher\ benefit\ for\ hourly\ staff|folk\ voucher\ benefit\ for\ managers|folk\ voucher\ benefit\ for\ directors|folk\ voucher\ benefit\ for\ drivers|folk\ voucher\ benefit\ for\ nurses|folk\ voucher\ benefit\ for\ trainees|folk\ voucher\ benefit\ for\ part\-time\ workers|folk\ voucher\ benefits\ for\ part\-time\ workers|folk\ voucher\ benefit\ for\ full\-time\ workers|folk\ voucher\ benefits\ for\ full\-time\ workers|folk\ voucher\ benefit\ for\ our\ contractors|folk\ voucher\ benefits\ for\ our\ contractors|folk\ voucher\ benefit\ of\ \$250|folk\ voucher\ benefit\ of\ \$300|folk\ voucher\ benefit\ worth\ \$100|folk\ voucher\ benefit\ worth\ \$500|folk\ voucher\ benefit\ up\ to\ \$100|folk\ voucher\ benefits\ up\ to\ \$100|folk\ voucher\ benefit\ \(monthly\)|folk\ voucher\ benefits\ \(monthly\)|folk\ voucher\ benefit\ \(remote\)|folk\ voucher\ benefit\ \(for\ employees\)|folk\ voucher\ benefit\ subsidy|folk\ voucher\ benefit\ discount|folk\ voucher\ benefit\ voucher|subsidized\ folk\ voucher\ benefit|subsidized\ folk\ voucher\ benefits|company\ folk\ voucher\ benefit|company\ folk\ voucher\ benefits|folk\ voucher\ benefit\ –\ program|folk\ voucher\ benefit\ –\ included|folk\ voucher\ benefit!!|folk\ voucher\ benefits!!|folk\ voucher\ benefit!\?|folk\ voucher\ benefit\ for\ students|folk\ voucher\ benefits\ for\ students|folk\ voucher\ benefit\ for\ learners|folk\ voucher\ benefits\ for\ learners|folk\ voucher\ benefit\ for\ pupils|folk\ voucher\ benefit\ for\ teachers|folk\ voucher\ benefit\ for\ parents|folk\ voucher\ benefit\ for\ graduates|folk\ voucher\ benefit\ for\ alumni|folk\ voucher\ benefit\ for\ a\ student|student\ folk\ voucher\ benefit|student\ folk\ voucher\ benefits|folk\ voucher\ benefit\ credit|folk\ voucher\ benefits\ credit|folk\ voucher\ benefit\ credits|folk\ voucher\ benefit\ worth\ \$250|folk\ voucher\ benefits\ worth\ \$250|folk\ voucher\ benefit\ worth\ \$50|folk\ voucher\ benefit\ worth\ \$200|folk\ voucher\ benefit\ worth\ \$75|folk\ voucher\ benefit\ worth\ \$150|folk\ voucher\ benefit\ of\ \$500|folk\ voucher\ benefits\ of\ \$500|folk\ voucher\ benefit\ up\ to\ \$250|folk\ voucher\ benefits\ up\ to\ \$250|folk\ voucher\ benefit\ allowance|folk\ voucher\ benefits\ allowance|folk\ voucher\ benefit\ cashback|folk\ voucher\ benefit\ rebate|folk\ voucher\ benefit\ refund|folk\ voucher\ benefit\-programs|folk\ voucher\ benefits\-programs|folk\ voucher\ benefit\-plans|folk\ voucher\ benefit\-packages|folk\ voucher\ benefit–program|folk\ voucher\ benefit–programs|folk\ voucher\ benefit–plan|folk\ voucher\ benefit–plans|folk\ voucher\ benefit–package|folk\ voucher\ benefit–packages|folk\ voucher\ benefits–program|folk\ voucher\ benefits–programs|folk\ voucher\ benefit—program|folk\ voucher\ benefit—programs|folk\ voucher\ benefit—plan|folk\ voucher\ benefit—package|folk\ voucher\ benefit\ \(staff\)|folk\ voucher\ benefits\ \(staff\)|folk\ voucher\ benefit\ \(employees\)|folk\ voucher\ benefit\ \(team\)|folk\ voucher\ benefit\ \(all\ staff\)|folk\ voucher\ benefit\ \(everyone\)|folk\ voucher\ benefit\ \(for\ staff\)|no\ folk\ voucher\ benefit|no\ folk\ voucher\ benefits|folk\ voucher\ benefit\ policy|folk\ voucher\ benefits\ policy|folk\ voucher\ benefit\ policies|folk\ voucher\ benefits–plan|folk\ voucher\ benefits–plans|folk\ voucher\ benefits–package|folk\ voucher\ benefits–packages|folk\ voucher\ benefits—program|folk\ voucher\ benefits—programs|folk\ voucher\ benefits—plan|folk\ voucher\ benefits—plans|folk\ voucher\ benefits—package|folk\ voucher\ benefits—packages|folk\ voucher\ benefit—plans|folk\ voucher\ benefit—packages|folk\ voucher\ benefit\-perk|folk\ voucher\ benefit\-perks|folk\ voucher\ benefits\-perk|folk\ voucher\ benefit\-scheme|folk\ voucher\ benefit\-schemes|folk\ voucher\ benefit\-option|folk\ voucher\ benefit\-options|folk\ voucher\ benefit\-policy|folk\ voucher\ benefit\-policies|folk\ voucher\ benefit\-entitlement|folk\ voucher\ benefit\-reimbursement|folk\ voucher\ benefit\-stipend|folk\ voucher\ benefit\-allowance|a\ folk\ voucher\ benefit\ plan|a\ folk\ voucher\ benefit\ plans|a\ folk\ voucher\ benefit\ package|a\ folk\ voucher\ benefit\ packages|a\ folk\ voucher\ benefits\ plan|a\ folk\ voucher\ benefits\ package|a\ folk\ voucher\ benefit\ perk|a\ folk\ voucher\ benefit\ scheme|a\ folk\ voucher\ benefit\ policy|the\ folk\ voucher\ benefit\ plan|the\ folk\ voucher\ benefit\ package|the\ folk\ voucher\ benefits\ plan|the\ folk\ voucher\ benefits\ package|the\ folk\ voucher\ benefit\ perk|the\ folk\ voucher\ benefit\ scheme|folk\ voucher\ benefit\ today|folk\ voucher\ benefits\ today|folk\ voucher\ benefit\ now|folk\ voucher\ benefits\ now|folk\ voucher\ benefit\ plan\ today|folk\ voucher\ benefit\ program\ today|folk\ voucher\ benefit\ of\ \$400|folk\ voucher\ benefits\ of\ \$400|folk\ voucher\ benefit\ worth\ \$400|folk\ voucher\ benefits\ worth\ \$400|folk\ voucher\ benefit\ up\ to\ \$400|folk\ voucher\ benefits\ up\ to\ \$400|folk\ voucher\ benefit\ of\ \$600|folk\ voucher\ benefits\ of\ \$600|folk\ voucher\ benefit\ worth\ \$600|folk\ voucher\ benefits\ worth\ \$600|folk\ voucher\ benefit\ up\ to\ \$600|folk\ voucher\ benefits\ up\ to\ \$600|folk\ voucher\ benefit\ of\ \$800|folk\ voucher\ benefits\ of\ \$800|folk\ voucher\ benefit\ worth\ \$800|folk\ voucher\ benefits\ worth\ \$800|folk\ voucher\ benefit\ up\ to\ \$800|folk\ voucher\ benefits\ up\ to\ \$800|folk\ voucher\ benefit\ for\ dads|folk\ voucher\ benefits\ for\ dads|folk\ voucher\ benefit\ for\ fathers|folk\ voucher\ benefits\ for\ fathers|folk\ voucher\ benefits\ for\ parents|folk\ voucher\ benefit\ for\ crew|folk\ voucher\ benefits\ for\ crew|folk\ voucher\ benefit\ for\ aides|folk\ voucher\ benefits\ for\ aides|folk\ voucher\ benefit\ for\ temps|folk\ voucher\ benefits\ for\ temps|folk\ voucher\ benefit\ for\ helpers|folk\ voucher\ benefits\ for\ helpers|folk\ voucher\ benefit\ for\ apprentices|folk\ voucher\ benefits\ for\ apprentices|folk\ voucher\ benefit\ for\ applicants|folk\ voucher\ benefits\ for\ applicants|folk\ voucher\ benefit\ for\ candidates|folk\ voucher\ benefits\ for\ candidates|folk\ voucher\ benefit\ for\ executives|folk\ voucher\ benefits\ for\ executives|folk\ voucher\ benefit\ bonus|folk\ voucher\ benefits\ bonus|folk\ voucher\ benefit\ grant|folk\ voucher\ benefits\ grant|folk\ voucher\ benefit\ points|folk\ voucher\ benefits\ points|folk\ voucher\ benefit\ reward|folk\ voucher\ benefits\ reward|folk\ voucher\ benefit\ coverage|folk\ voucher\ benefits\ coverage|folk\ voucher\ benefit\ fund|folk\ voucher\ benefits\ fund|folk\ voucher\ benefit\ support|folk\ voucher\ benefits\ support|additional\ folk\ voucher\ benefit|additional\ folk\ voucher\ benefits|extra\ folk\ voucher\ benefit|extra\ folk\ voucher\ benefits|folk\ voucher\ benefit\ \$400|folk\ voucher\ benefits\ \$400|folk\ voucher\ benefit\ \$600|folk\ voucher\ benefits\ \$600|folk\ voucher\ benefit\ \$800|folk\ voucher\ benefits\ \$800|folk\ voucher\ benefit\ \$900|folk\ voucher\ benefits\ \$900|folk\ voucher\ benefit\ of\ \$900|folk\ voucher\ benefits\ of\ \$900|folk\ voucher\ benefit\ worth\ \$900|folk\ voucher\ benefits\ worth\ \$900|folk\ voucher\ benefit\ up\ to\ \$900|folk\ voucher\ benefits\ up\ to\ \$900|folk\ voucher\ benefit\ for\ moms|folk\ voucher\ benefits\ for\ moms|folk\ voucher\ benefit\ for\ mothers|folk\ voucher\ benefits\ for\ mothers|folk\ voucher\ benefit\ for\ kids|folk\ voucher\ benefits\ for\ kids|folk\ voucher\ benefit\ for\ children|folk\ voucher\ benefits\ for\ children|folk\ voucher\ benefit\ for\ seniors|folk\ voucher\ benefits\ for\ seniors|folk\ voucher\ benefit\ for\ retirees|folk\ voucher\ benefits\ for\ retirees|folk\ voucher\ benefit\ for\ veterans|folk\ voucher\ benefits\ for\ veterans|folk\ voucher\ benefit\ for\ spouses|folk\ voucher\ benefits\ for\ spouses|folk\ voucher\ benefit\ for\ partners|folk\ voucher\ benefits\ for\ partners|folk\ voucher\ benefit\ for\ families|folk\ voucher\ benefits\ for\ families|folk\ voucher\ benefit\ for\ dependents|folk\ voucher\ benefits\ for\ dependents|folk\ voucher\ benefit\ card|folk\ voucher\ benefits\ card|folk\ voucher\ benefit\ pass|folk\ voucher\ benefits\ pass|folk\ voucher\ benefit\ access|folk\ voucher\ benefits\ access|folk\ voucher\ benefit\ entry|folk\ voucher\ benefits\ entry|folk\ voucher\ benefit\ \$1000|folk\ voucher\ benefits\ \$1000|folk\ voucher\ benefit\ worth\ \$1000|folk\ voucher\ benefits\ worth\ \$1000|folk\ voucher\ benefit\ up\ to\ \$1000|folk\ voucher\ benefits\ up\ to\ \$1000|folk\ voucher\ benefit\ \$125|folk\ voucher\ benefits\ \$125|folk\ voucher\ benefit\ \$175|folk\ voucher\ benefits\ \$175|folk\ voucher\ benefit\ for\ grandparents|folk\ voucher\ benefits\ for\ grandparents|folk\ voucher\ benefit\ for\ toddlers|folk\ voucher\ benefits\ for\ toddlers|folk\ voucher\ benefit\ for\ infants|folk\ voucher\ benefits\ for\ infants|folk\ voucher\ benefit\ for\ babies|folk\ voucher\ benefits\ for\ babies|folk\ voucher\ benefit\ for\ teens|folk\ voucher\ benefits\ for\ teens|folk\ voucher\ benefit\ for\ teenagers|folk\ voucher\ benefits\ for\ teenagers|folk\ voucher\ benefit\ for\ adults|folk\ voucher\ benefits\ for\ adults|folk\ voucher\ benefit\ for\ women|folk\ voucher\ benefits\ for\ women|folk\ voucher\ benefit\ for\ men|folk\ voucher\ benefits\ for\ men|folk\ voucher\ benefit\ for\ girls|folk\ voucher\ benefits\ for\ girls|folk\ voucher\ benefit\ for\ boys|folk\ voucher\ benefits\ for\ boys|folk\ voucher\ benefit\ ticket|folk\ voucher\ benefits\ ticket|folk\ voucher\ benefits\ voucher|folk\ voucher\ benefit\ membership|folk\ voucher\ benefits\ membership|folk\ voucher\ benefit\ subscription|folk\ voucher\ benefits\ subscription|folk\ voucher\ benefit\ \$1500|folk\ voucher\ benefits\ \$1500|folk\ voucher\ benefit\ worth\ \$1500|folk\ voucher\ benefits\ worth\ \$1500|folk\ voucher\ benefit\ up\ to\ \$1500|folk\ voucher\ benefits\ up\ to\ \$1500|folk\ voucher\ benefit\ \$225|folk\ voucher\ benefits\ \$225|folk\ voucher\ benefit\ \$275|folk\ voucher\ benefits\ \$275|folk\ voucher\ benefit\ is\ included|folk\ voucher\ benefits\ are\ included|folk\ voucher\ benefit\ is\ provided|folk\ voucher\ benefits\ are\ provided|folk\ voucher\ benefit\ \-\ included|folk\ voucher\ benefits\ \-\ included|folk\ voucher\ benefit\ \-\ provided|folk\ voucher\ benefits\ \-\ provided|a\ monthly\ folk\ voucher\ benefit|a\ monthly\ folk\ voucher\ benefits|the\ monthly\ folk\ voucher\ benefit|folk\ voucher\ benefit\ per\ month|folk\ voucher\ benefits\ per\ month|folk\ voucher\ benefit\ per\ year|folk\ voucher\ benefits\ per\ year|folk\ voucher\ benefit\ \(worth\ \$100\)|folk\ voucher\ benefits\ \(worth\ \$100\)|folk\ voucher\ benefit\ \&\ more|folk\ voucher\ benefits\ \&\ more|folk\ voucher\ benefit\ from\ day\ one|folk\ voucher\ benefits\ from\ day\ one|folk\ voucher\ benefit\ for\ every\ employee|folk\ voucher\ benefits\ for\ every\ employee|folk\ voucher\ benefit\ for\ each\ employee|folk\ voucher\ benefits\ for\ each\ employee|folk\ voucher\ benefit\ for\ every\ worker|folk\ voucher\ benefits\ for\ every\ worker|folk\ voucher\ benefit\ for\ each\ worker|folk\ voucher\ benefits\ for\ each\ worker|folk\ voucher\ benefit\ for\ employee|folk\ voucher\ benefits\ for\ employee|folk\ voucher\ benefit\ for\ worker|folk\ voucher\ benefits\ for\ worker|folk\ voucher\ benefit\ for\ all\ the\ staff|folk\ voucher\ benefits\ for\ all\ the\ staff|folk\ voucher\ benefit\ for\ all\ the\ employees|folk\ voucher\ benefits\ for\ all\ the\ employees|folk\ voucher\ benefit\ perks|folk\ voucher\ benefits\ perks|folk\ voucher\ benefit\ weekly|folk\ voucher\ benefits\ weekly|folk\ voucher\ benefit\ \$700|folk\ voucher\ benefits\ \$700|folk\ voucher\ benefit\ \$500|folk\ voucher\ benefits\ \$500|folk\ voucher\ benefit\ worth\ \$950|folk\ voucher\ benefits\ worth\ \$950|folk\ voucher\ benefit\ worth\ \$700|folk\ voucher\ benefits\ worth\ \$700|folk\ voucher\ benefit\ up\ to\ \$700|folk\ voucher\ benefits\ up\ to\ \$700|folk\ voucher\ benefit\ for\ sons|folk\ voucher\ benefits\ for\ sons|folk\ voucher\ benefit\ for\ daughters|folk\ voucher\ benefits\ for\ daughters|folk\ voucher\ benefit\ for\ siblings|folk\ voucher\ benefits\ for\ siblings|folk\ voucher\ benefit\ for\ brothers|folk\ voucher\ benefits\ for\ brothers|folk\ voucher\ benefit\ for\ sisters|folk\ voucher\ benefits\ for\ sisters|folk\ voucher\ benefit\ for\ husbands|folk\ voucher\ benefits\ for\ husbands|folk\ voucher\ benefit\ for\ wives|folk\ voucher\ benefits\ for\ wives|folk\ voucher\ benefit\ for\ grandchildren|folk\ voucher\ benefits\ for\ grandchildren|folk\ voucher\ benefit\ for\ nieces|folk\ voucher\ benefits\ for\ nieces|folk\ voucher\ benefit\ for\ nephews|folk\ voucher\ benefits\ for\ nephews|folk\ voucher\ benefit\ for\ uncles|folk\ voucher\ benefits\ for\ uncles|folk\ voucher\ benefit\ for\ aunts|folk\ voucher\ benefits\ for\ aunts|folk\ voucher\ benefit\ for\ cousins|folk\ voucher\ benefits\ for\ cousins|folk\ voucher\ benefit\ wallet|folk\ voucher\ benefits\ wallet|folk\ voucher\ benefit\ gift|folk\ voucher\ benefits\ gift|folk\ voucher\ benefit\ coupon|folk\ voucher\ benefits\ coupon|folk\ voucher\ benefit\ deal|folk\ voucher\ benefits\ deal|folk\ voucher\ benefit\ credit\ card|folk\ voucher\ benefits\ credit\ card|folk\ voucher\ benefit\ gift\ card|folk\ voucher\ benefits\ gift\ card|folk\ voucher\ benefit\ \$2000|folk\ voucher\ benefits\ \$2000|folk\ voucher\ benefit\ worth\ \$2000|folk\ voucher\ benefits\ worth\ \$2000|folk\ voucher\ benefit\ up\ to\ \$2000|folk\ voucher\ benefits\ up\ to\ \$2000|folk\ voucher\ benefit\ \$325|folk\ voucher\ benefits\ \$325|folk\ voucher\ benefit\ \$375|folk\ voucher\ benefits\ \$375|folk\ voucher\ benefit…|folk\ voucher\ benefits…|folk\ voucher\ benefit\ …|folk\ voucher\ benefits\ …|folk\ voucher\ benefit\-|folk\ voucher\ benefits\-|folk\ voucher\ benefit\ \-|folk\ voucher\ benefits\ \-|folk\ voucher\ benefit–|folk\ voucher\ benefits–|folk\ voucher\ benefit—|folk\ voucher\ benefits—|folk\ voucher\ benefit\ wallet\ for\ employees|folk\ voucher\ benefits\ wallet\ for\ employees|folk\ voucher\ benefit\ wallet\ for\ staff|folk\ voucher\ benefits\ wallet\ for\ staff|folk\ voucher\ benefit\ for\ in\-laws|folk\ voucher\ benefits\ for\ in\-laws|folk\ voucher\ benefit\ for\ stepchildren|folk\ voucher\ benefits\ for\ stepchildren|folk\ voucher\ benefit\ for\ stepkids|folk\ voucher\ benefits\ for\ stepkids|folk\ voucher\ benefit\ for\ foster\ children|folk\ voucher\ benefits\ for\ foster\ children|folk\ voucher\ benefit\ for\ adopted\ children|folk\ voucher\ benefits\ for\ adopted\ children|folk\ voucher\ benefit\ for\ godchildren|folk\ voucher\ benefits\ for\ godchildren|folk\ voucher\ benefit\ for\ grandsons|folk\ voucher\ benefits\ for\ grandsons|folk\ voucher\ benefit\ for\ granddaughters|folk\ voucher\ benefits\ for\ granddaughters|folk\ voucher\ benefit\ for\ great\-grandchildren|folk\ voucher\ benefits\ for\ great\-grandchildren|folk\ voucher\ benefit\ for\ parents\-in\-law|folk\ voucher\ benefits\ for\ parents\-in\-law|folk\ voucher\ benefit\ for\ mothers\-in\-law|folk\ voucher\ benefits\ for\ mothers\-in\-law|folk\ voucher\ benefit\ for\ fathers\-in\-law|folk\ voucher\ benefits\ for\ fathers\-in\-law|folk\ voucher\ benefit\ for\ sisters\-in\-law|folk\ voucher\ benefits\ for\ sisters\-in\-law|folk\ voucher\ benefit\ for\ brothers\-in\-law|folk\ voucher\ benefits\ for\ brothers\-in\-law|folk\ voucher\ benefit\ check|folk\ voucher\ benefits\ check|folk\ voucher\ benefit\ payout|folk\ voucher\ benefits\ payout|folk\ voucher\ benefit\ app|folk\ voucher\ benefits\ app|folk\ voucher\ benefit\ portal|folk\ voucher\ benefits\ portal|folk\ voucher\ benefit\ account|folk\ voucher\ benefits\ account|folk\ voucher\ benefit\ balance|folk\ voucher\ benefits\ balance|folk\ voucher\ benefit\ \$2500|folk\ voucher\ benefits\ \$2500|folk\ voucher\ benefit\ worth\ \$2500|folk\ voucher\ benefits\ worth\ \$2500|folk\ voucher\ benefit\ up\ to\ \$2500|folk\ voucher\ benefits\ up\ to\ \$2500|folk\ voucher\ benefit\ \$100|folk\ voucher\ benefits\ \$100|folk\ voucher\ benefit\ \$425|folk\ voucher\ benefits\ \$425|folk\ voucher\ benefit\ \$475|folk\ voucher\ benefits\ \$475|folk\ voucher\ benefit\ each\ month|folk\ voucher\ benefits\ each\ month|folk\ voucher\ benefit\ every\ month|folk\ voucher\ benefits\ every\ month|folk\ voucher\ benefit\ each\ year|folk\ voucher\ benefits\ each\ year|folk\ voucher\ benefit\ every\ year|folk\ voucher\ benefits\ every\ year|folk\ voucher\ benefit\ each\ week|folk\ voucher\ benefits\ each\ week|folk\ voucher\ benefit\ every\ week|folk\ voucher\ benefits\ every\ week|folk\ voucher\ benefit\ each\ day|folk\ voucher\ benefits\ each\ day|folk\ voucher\ benefit\ every\ day|folk\ voucher\ benefits\ every\ day|folk\ voucher\ benefit\ per\ week|folk\ voucher\ benefits\ per\ week|folk\ voucher\ benefit\ per\ day|folk\ voucher\ benefits\ per\ day|folk\ voucher\ benefit;|folk\ voucher\ benefits;|folk\ voucher\ benefit,|folk\ voucher\ benefits,|folk\ voucher\ benefit\ check\ for\ employees|folk\ voucher\ benefits\ check\ for\ employees|folk\ voucher\ benefit\ account\ for\ staff|folk\ voucher\ benefits\ account\ for\ staff|free\ folk\ voucher\ benefits\ for\ all\ staff|free\ folk\ voucher\ benefit\ for\ all\ employees|free\ folk\ voucher\ benefits\ for\ all\ employees|free\ folk\ voucher\ benefits\ for\ team|free\ folk\ voucher\ benefit\ for\ volunteers|free\ folk\ voucher\ benefits\ for\ volunteers|free\ folk\ voucher\ benefit\ for\ workers|free\ folk\ voucher\ benefits\ for\ workers|free\ folk\ voucher\ benefit\ for\ everyone|free\ folk\ voucher\ benefits\ for\ everyone|free\ folk\ voucher\ benefit\ for\ team\ members|free\ folk\ voucher\ benefits\ for\ team\ members|free\ folk\ voucher\ benefit\ for\ colleagues|free\ folk\ voucher\ benefits\ for\ colleagues|includes\ folk\ voucher\ benefit\ for\ staff|includes\ folk\ voucher\ benefits\ for\ staff|includes\ folk\ voucher\ benefit\ for\ employees|includes\ folk\ voucher\ benefits\ for\ employees|includes\ folk\ voucher\ benefit\ for\ all\ staff|includes\ folk\ voucher\ benefits\ for\ all\ staff|includes\ folk\ voucher\ benefit\ for\ all\ employees|includes\ folk\ voucher\ benefits\ for\ all\ employees|includes\ folk\ voucher\ benefit\ for\ team|includes\ folk\ voucher\ benefits\ for\ team|includes\ folk\ voucher\ benefit\ for\ volunteers|includes\ folk\ voucher\ benefits\ for\ volunteers|includes\ folk\ voucher\ benefit\ for\ workers|includes\ folk\ voucher\ benefits\ for\ workers|includes\ folk\ voucher\ benefit\ for\ everyone|includes\ folk\ voucher\ benefits\ for\ everyone|includes\ folk\ voucher\ benefit\ for\ team\ members|includes\ folk\ voucher\ benefits\ for\ team\ members|includes\ folk\ voucher\ benefit\ for\ colleagues|includes\ folk\ voucher\ benefits\ for\ colleagues|with\ folk\ voucher\ benefit\ for\ staff|with\ folk\ voucher\ benefits\ for\ staff|with\ folk\ voucher\ benefit\ for\ employees|with\ folk\ voucher\ benefits\ for\ employees|with\ folk\ voucher\ benefit\ for\ all\ staff|with\ folk\ voucher\ benefits\ for\ all\ staff|with\ folk\ voucher\ benefit\ for\ all\ employees|with\ folk\ voucher\ benefits\ for\ all\ employees|with\ folk\ voucher\ benefit\ for\ team|with\ folk\ voucher\ benefits\ for\ team|with\ folk\ voucher\ benefit\ for\ volunteers|with\ folk\ voucher\ benefits\ for\ volunteers|with\ folk\ voucher\ benefit\ for\ workers|with\ folk\ voucher\ benefits\ for\ workers|with\ folk\ voucher\ benefit\ for\ everyone|with\ folk\ voucher\ benefits\ for\ everyone|with\ folk\ voucher\ benefit\ for\ team\ members|with\ folk\ voucher\ benefits\ for\ team\ members|with\ folk\ voucher\ benefit\ for\ colleagues|with\ folk\ voucher\ benefits\ for\ colleagues|our\ folk\ voucher\ benefits\ for\ employees|our\ folk\ voucher\ benefit\ for\ all\ staff|our\ folk\ voucher\ benefits\ for\ all\ staff|our\ folk\ voucher\ benefit\ for\ all\ employees|our\ folk\ voucher\ benefits\ for\ all\ employees|our\ folk\ voucher\ benefits\ for\ team|our\ folk\ voucher\ benefit\ for\ volunteers|our\ folk\ voucher\ benefits\ for\ volunteers|our\ folk\ voucher\ benefit\ for\ workers|our\ folk\ voucher\ benefits\ for\ workers|our\ folk\ voucher\ benefit\ for\ everyone|our\ folk\ voucher\ benefits\ for\ everyone|our\ folk\ voucher\ benefit\ for\ team\ members|our\ folk\ voucher\ benefits\ for\ team\ members|our\ folk\ voucher\ benefit\ for\ colleagues|our\ folk\ voucher\ benefits\ for\ colleagues|your\ folk\ voucher\ benefits\ for\ staff|your\ folk\ voucher\ benefit\ for\ employees|your\ folk\ voucher\ benefits\ for\ employees|your\ folk\ voucher\ benefit\ for\ all\ staff|your\ folk\ voucher\ benefits\ for\ all\ staff|your\ folk\ voucher\ benefit\ for\ all\ employees|your\ folk\ voucher\ benefits\ for\ all\ employees|your\ folk\ voucher\ benefit\ for\ team|your\ folk\ voucher\ benefits\ for\ team|your\ folk\ voucher\ benefit\ for\ volunteers|your\ folk\ voucher\ benefits\ for\ volunteers|your\ folk\ voucher\ benefit\ for\ workers|your\ folk\ voucher\ benefits\ for\ workers|your\ folk\ voucher\ benefit\ for\ everyone|your\ folk\ voucher\ benefits\ for\ everyone|your\ folk\ voucher\ benefit\ for\ team\ members|your\ folk\ voucher\ benefits\ for\ team\ members|your\ folk\ voucher\ benefit\ for\ colleagues|your\ folk\ voucher\ benefits\ for\ colleagues|folk\ voucher\ benefit\ for\ widows|folk\ voucher\ benefits\ for\ widows|folk\ voucher\ benefit\ for\ widowers|folk\ voucher\ benefits\ for\ widowers|folk\ voucher\ benefit\ for\ orphans|folk\ voucher\ benefits\ for\ orphans|folk\ voucher\ benefit\ for\ foster\ parents|folk\ voucher\ benefits\ for\ foster\ parents|folk\ voucher\ benefit\ for\ single\ parents|folk\ voucher\ benefits\ for\ single\ parents|folk\ voucher\ benefit\ for\ new\ parents|folk\ voucher\ benefits\ for\ new\ parents|folk\ voucher\ benefit\ for\ expecting\ mothers|folk\ voucher\ benefits\ for\ expecting\ mothers|folk\ voucher\ benefit\ for\ pregnant\ women|folk\ voucher\ benefits\ for\ pregnant\ women|folk\ voucher\ benefit\ helpline|folk\ voucher\ benefits\ helpline|folk\ voucher\ benefit\ hotline|folk\ voucher\ benefits\ hotline|folk\ voucher\ benefit\ center|folk\ voucher\ benefits\ center|folk\ voucher\ benefit\ centre|folk\ voucher\ benefits\ centre|folk\ voucher\ benefit\ office|folk\ voucher\ benefits\ office|folk\ voucher\ benefit\ desk|folk\ voucher\ benefits\ desk|folk\ voucher\ benefit\ line|folk\ voucher\ benefits\ line|folk\ voucher\ benefit\ \$3000|folk\ voucher\ benefits\ \$3000|folk\ voucher\ benefit\ worth\ \$3000|folk\ voucher\ benefits\ worth\ \$3000|folk\ voucher\ benefit\ up\ to\ \$3000|folk\ voucher\ benefits\ up\ to\ \$3000|folk\ voucher\ benefit\ \$525|folk\ voucher\ benefits\ \$525|folk\ voucher\ benefit\ \$575|folk\ voucher\ benefits\ \$575|folk\ voucher\ benefit\ twice\ a\ month|folk\ voucher\ benefits\ twice\ a\ month|folk\ voucher\ benefit\ twice\ a\ year|folk\ voucher\ benefits\ twice\ a\ year|folk\ voucher\ benefit\ once\ a\ month|folk\ voucher\ benefits\ once\ a\ month|folk\ voucher\ benefit\ once\ a\ year|folk\ voucher\ benefits\ once\ a\ year|folk\ voucher\ benefit\.\.|folk\ voucher\ benefits\.\.|free\ folk\-voucher\ benefit|free\ folk\-voucher\ benefits|includes\ folk\-voucher\ benefit|includes\ folk\-voucher\ benefits|with\ folk\-voucher\ benefit|with\ folk\-voucher\ benefits|our\ folk\-voucher\ benefit|our\ folk\-voucher\ benefits|your\ folk\-voucher\ benefit|your\ folk\-voucher\ benefits|a\ folk\-voucher\ benefits|the\ folk\-voucher\ benefit|monthly\ folk\-voucher\ benefit|monthly\ folk\-voucher\ benefits|annual\ folk\-voucher\ benefit|annual\ folk\-voucher\ benefits|generous\ folk\-voucher\ benefit|generous\ folk\-voucher\ benefits|paid\ folk\-voucher\ benefit|paid\ folk\-voucher\ benefits|folk\-voucher\ benefits\ for\ employees|folk\-voucher\ benefits\ for\ all\ staff|folk\-voucher\ benefits\ for\ all\ employees|folk\-voucher\ benefits\ for\ team|folk\-voucher\ benefit\ for\ volunteers|folk\-voucher\ benefits\ for\ volunteers|folk\-voucher\ benefit\ for\ workers|folk\-voucher\ benefits\ for\ workers|folk\-voucher\ benefit\ for\ everyone|folk\-voucher\ benefits\ for\ everyone|folk\-voucher\ benefit\ for\ team\ members|folk\-voucher\ benefits\ for\ team\ members|folk\-voucher\ benefit\ for\ colleagues|folk\-voucher\ benefits\ for\ colleagues|folk\-voucher\ benefit\ for\ contractors|folk\-voucher\ benefits\ for\ contractors|folk\-voucher\ benefit\ for\ interns|folk\-voucher\ benefits\ for\ interns|folk\-voucher\ benefit\ package|folk\-voucher\ benefits\ package|folk\-voucher\ benefit\ scheme|folk\-voucher\ benefits\ scheme|folk\-voucher\ benefit\ policy|folk\-voucher\ benefits\ policy|folk\-voucher\ benefit\ perk|folk\-voucher\ benefits\ perk|folk\-voucher\ benefit\ options|folk\-voucher\ benefits\ options|folk\ voucher\ benefit\ \$3500|folk\ voucher\ benefits\ \$3500|folk\ voucher\ benefit\ worth\ \$3500|folk\ voucher\ benefits\ worth\ \$3500|folk\ voucher\ benefit\ up\ to\ \$3500|folk\ voucher\ benefits\ up\ to\ \$3500|folk\ voucher\ benefit\ \$625|folk\ voucher\ benefits\ \$625|folk\ voucher\ benefit\ \$675|folk\ voucher\ benefits\ \$675|folk\ voucher\ benefit\ for\ stepparents|folk\ voucher\ benefits\ for\ stepparents|folk\ voucher\ benefit\ for\ stepmothers|folk\ voucher\ benefits\ for\ stepmothers|folk\ voucher\ benefit\ for\ stepfathers|folk\ voucher\ benefits\ for\ stepfathers|folk\ voucher\ benefit\ for\ godparents|folk\ voucher\ benefits\ for\ godparents|folk\ voucher\ benefit\ for\ godmothers|folk\ voucher\ benefits\ for\ godmothers|folk\ voucher\ benefit\ for\ godfathers|folk\ voucher\ benefits\ for\ godfathers|folk\ voucher\ benefit\ for\ boyfriends|folk\ voucher\ benefits\ for\ boyfriends|folk\ voucher\ benefit\ for\ girlfriends|folk\ voucher\ benefits\ for\ girlfriends|folk\ voucher\ benefit\ marketplace|folk\ voucher\ benefits\ marketplace|folk\ voucher\ benefit\ store|folk\ voucher\ benefits\ store|folk\ voucher\ benefit\ shop|folk\ voucher\ benefits\ shop|folk\ voucher\ benefit\ catalog|folk\ voucher\ benefits\ catalog|folk\ voucher\ benefit\ catalogue|folk\ voucher\ benefits\ catalogue|folk\ voucher\ benefit\ directory|folk\ voucher\ benefits\ directory|folk\ voucher\ benefit\ guide|folk\ voucher\ benefits\ guide|folk\ voucher\ benefit\ handbook|folk\ voucher\ benefits\ handbook|folk\ voucher\ benefit\ every\ other\ month|folk\ voucher\ benefits\ every\ other\ month|folk\ voucher\ benefit\ every\ other\ year|folk\ voucher\ benefits\ every\ other\ year|folk\ voucher\ benefit\ every\ other\ week|folk\ voucher\ benefits\ every\ other\ week|folk\ voucher\ benefit\ twice\ weekly|folk\ voucher\ benefits\ twice\ weekly|folk\ voucher\ benefit\ twice\ monthly|folk\ voucher\ benefits\ twice\ monthly|folk\ voucher\ benefit\ twice\ yearly|folk\ voucher\ benefits\ twice\ yearly|folk\ voucher\ benefit\ once\ weekly|folk\ voucher\ benefits\ once\ weekly|folk\ voucher\ benefits\.\.\.|"folk\ voucher\ benefit"|"folk\ voucher\ benefits"|'folk\ voucher\ benefit'|'folk\ voucher\ benefits'|“folk\ voucher\ benefit”|“folk\ voucher\ benefits”|‘folk\ voucher\ benefit’|‘folk\ voucher\ benefits’|\[folk\ voucher\ benefit\]|\[folk\ voucher\ benefits\]|\{folk\ voucher\ benefit\}|\{folk\ voucher\ benefits\}|«folk\ voucher\ benefit»|«folk\ voucher\ benefits»|\(folk\ voucher\ benefit|\(folk\ voucher\ benefits|\[folk\ voucher\ benefit|\[folk\ voucher\ benefits|folk​\ voucher\ benefit|folk​\ voucher\ benefits|folk\ voucher\ bene​fit|folk\ voucher\ bene​fits|folk‌\ voucher\ benefit|folk‌\ voucher\ benefits|folk\ voucher\ bene‌fit|folk\ voucher\ bene‌fits|folk‍\ voucher\ benefit|folk‍\ voucher\ benefits|folk\ voucher\ bene‍fit|folk\ voucher\ bene‍fits|folk­\ voucher\ benefit|folk­\ voucher\ benefits|folk\ voucher\ bene­fit|folk\ voucher\ bene­fits|folk⁠\ voucher\ benefit|folk⁠\ voucher\ benefits|folk\ voucher\ bene⁠fit|folk\ voucher\ bene⁠fits|folk﻿\ voucher\ benefit|folk﻿\ voucher\ benefits|folk\ voucher\ bene﻿fit|folk\ voucher\ bene﻿fits|folk\ voucher\ benefit\ \&\ perks|folk\ voucher\ benefits\ \&\ perks|folk\ voucher\ benefit\ \+\ perks|folk\ voucher\ benefits\ \+\ perks|folk\ voucher\ benefit\ \&\ benefits|folk\ voucher\ benefits\ \&\ benefits|folk\ voucher\ benefit\ \+\ benefits|folk\ voucher\ benefits\ \+\ benefits|folk\ voucher\ benefit\ \&\ extras|folk\ voucher\ benefits\ \&\ extras|folk\ voucher\ benefit\ \+\ extras|folk\ voucher\ benefits\ \+\ extras|plus\ folk\ voucher\ benefit|plus\ folk\ voucher\ benefits|plus\ folk\ voucher\ benefit\ program|plus\ folk\ voucher\ benefits\ program|also\ folk\ voucher\ benefit|also\ folk\ voucher\ benefits|also\ folk\ voucher\ benefit\ program|also\ folk\ voucher\ benefits\ program|our\ folk\ voucher\ benefit\ scheme|our\ folk\ voucher\ benefits\ scheme|our\ folk\ voucher\ benefit\ perk|our\ folk\ voucher\ benefits\ perk|your\ folk\ voucher\ benefits\ program|your\ folk\ voucher\ benefits\ plan|your\ folk\ voucher\ benefit\ package|your\ folk\ voucher\ benefits\ package|your\ folk\ voucher\ benefit\ scheme|your\ folk\ voucher\ benefits\ scheme|your\ folk\ voucher\ benefit\ perk|your\ folk\ voucher\ benefits\ perk|the\ folk\ voucher\ benefits\ program|the\ folk\ voucher\ benefits\ scheme|the\ folk\ voucher\ benefits\ perk|a\ folk\ voucher\ benefits\ scheme|a\ folk\ voucher\ benefits\ perk|free\ folk\ voucher\ benefit\ package|free\ folk\ voucher\ benefits\ package|free\ folk\ voucher\ benefit\ scheme|free\ folk\ voucher\ benefits\ scheme|free\ folk\ voucher\ benefit\ perk|free\ folk\ voucher\ benefits\ perk|staff\ folk\ voucher\ benefits\ program|staff\ folk\ voucher\ benefit\ plan|staff\ folk\ voucher\ benefits\ plan|staff\ folk\ voucher\ benefit\ package|staff\ folk\ voucher\ benefits\ package|staff\ folk\ voucher\ benefit\ scheme|staff\ folk\ voucher\ benefits\ scheme|staff\ folk\ voucher\ benefit\ perk|staff\ folk\ voucher\ benefits\ perk|employee\ folk\ voucher\ benefits\ plan|employee\ folk\ voucher\ benefit\ package|employee\ folk\ voucher\ benefits\ package|employee\ folk\ voucher\ benefit\ scheme|employee\ folk\ voucher\ benefits\ scheme|employee\ folk\ voucher\ benefit\ perk|employee\ folk\ voucher\ benefits\ perk|monthly\ folk\ voucher\ benefit\ scheme|monthly\ folk\ voucher\ benefits\ scheme|monthly\ folk\ voucher\ benefit\ perk|monthly\ folk\ voucher\ benefits\ perk|annual\ folk\ voucher\ benefits\ program|annual\ folk\ voucher\ benefits\ plan|annual\ folk\ voucher\ benefits\ package|annual\ folk\ voucher\ benefit\ scheme|annual\ folk\ voucher\ benefits\ scheme|annual\ folk\ voucher\ benefit\ perk|annual\ folk\ voucher\ benefits\ perk|generous\ folk\ voucher\ benefits\ plan|generous\ folk\ voucher\ benefits\ package|generous\ folk\ voucher\ benefit\ scheme|generous\ folk\ voucher\ benefits\ scheme|generous\ folk\ voucher\ benefit\ perk|generous\ folk\ voucher\ benefits\ perk|paid\ folk\ voucher\ benefit\ program|paid\ folk\ voucher\ benefits\ program|paid\ folk\ voucher\ benefit\ plan|paid\ folk\ voucher\ benefits\ plan|paid\ folk\ voucher\ benefit\ package|paid\ folk\ voucher\ benefits\ package|paid\ folk\ voucher\ benefit\ scheme|paid\ folk\ voucher\ benefits\ scheme|paid\ folk\ voucher\ benefit\ perk|paid\ folk\ voucher\ benefits\ perk|includes\ folk\ voucher\ benefits\ program|includes\ folk\ voucher\ benefit\ plan|includes\ folk\ voucher\ benefits\ plan|includes\ folk\ voucher\ benefit\ package|includes\ folk\ voucher\ benefits\ package|includes\ folk\ voucher\ benefit\ scheme|includes\ folk\ voucher\ benefits\ scheme|includes\ folk\ voucher\ benefit\ perk|includes\ folk\ voucher\ benefits\ perk|with\ folk\ voucher\ benefit\ program|with\ folk\ voucher\ benefits\ program|with\ folk\ voucher\ benefit\ plan|with\ folk\ voucher\ benefits\ plan|with\ folk\ voucher\ benefit\ package|with\ folk\ voucher\ benefits\ package|with\ folk\ voucher\ benefit\ scheme|with\ folk\ voucher\ benefits\ scheme|with\ folk\ voucher\ benefit\ perk|with\ folk\ voucher\ benefits\ perk|folk\ voucher\ benefit\ for\ fiances|folk\ voucher\ benefits\ for\ fiances|folk\ voucher\ benefit\ for\ fiancees|folk\ voucher\ benefits\ for\ fiancees|folk\ voucher\ benefit\ for\ roommates|folk\ voucher\ benefits\ for\ roommates|folk\ voucher\ benefit\ for\ housemates|folk\ voucher\ benefits\ for\ housemates|folk\ voucher\ benefit\ for\ neighbors|folk\ voucher\ benefits\ for\ neighbors|folk\ voucher\ benefit\ for\ neighbours|folk\ voucher\ benefits\ for\ neighbours|folk\ voucher\ benefit\ for\ guests|folk\ voucher\ benefits\ for\ guests|folk\ voucher\ benefit\ for\ visitors|folk\ voucher\ benefits\ for\ visitors|folk\ voucher\ benefit\ lounge|folk\ voucher\ benefits\ lounge|folk\ voucher\ benefit\ room|folk\ voucher\ benefits\ room|folk\ voucher\ benefit\ space|folk\ voucher\ benefits\ space|folk\ voucher\ benefit\ area|folk\ voucher\ benefits\ area|folk\ voucher\ benefit\ zone|folk\ voucher\ benefits\ zone|folk\ voucher\ benefit\ corner|folk\ voucher\ benefits\ corner|folk\ voucher\ benefit\ hub|folk\ voucher\ benefits\ hub|folk\ voucher\ benefit\ club|folk\ voucher\ benefits\ club|folk\ voucher\ benefit\ \$4000|folk\ voucher\ benefits\ \$4000|folk\ voucher\ benefit\ worth\ \$4000|folk\ voucher\ benefits\ worth\ \$4000|folk\ voucher\ benefit\ up\ to\ \$4000|folk\ voucher\ benefits\ up\ to\ \$4000|folk\ voucher\ benefit\ \$725|folk\ voucher\ benefits\ \$725|folk\ voucher\ benefit\ \$775|folk\ voucher\ benefits\ \$775|folk\ voucher\ benefit\ every\ fortnight|folk\ voucher\ benefits\ every\ fortnight|folk\ voucher\ benefit\ fortnightly|folk\ voucher\ benefits\ fortnightly|folk\ voucher\ benefit\ biweekly|folk\ voucher\ benefits\ biweekly|folk\ voucher\ benefit\ every\ two\ weeks|folk\ voucher\ benefits\ every\ two\ weeks|folk\ voucher\ benefit\ every\ two\ months|folk\ voucher\ benefits\ every\ two\ months|folk\ voucher\ benefit\~|folk\ voucher\ benefits\~|folk\ voucher\ benefit\*|folk\ voucher\ benefits\*|folk\ voucher\ benefit\ for\ landlords|folk\ voucher\ benefits\ for\ landlords|folk\ voucher\ benefit\ for\ landladies|folk\ voucher\ benefits\ for\ landladies|folk\ voucher\ benefit\ for\ tenants|folk\ voucher\ benefits\ for\ tenants|folk\ voucher\ benefit\ for\ renters|folk\ voucher\ benefits\ for\ renters|folk\ voucher\ benefit\ for\ homeowners|folk\ voucher\ benefits\ for\ homeowners|folk\ voucher\ benefit\ for\ residents|folk\ voucher\ benefits\ for\ residents|folk\ voucher\ benefit\ for\ occupants|folk\ voucher\ benefits\ for\ occupants|folk\ voucher\ benefit\ for\ dwellers|folk\ voucher\ benefits\ for\ dwellers|folk\ voucher\ benefit\ for\ lodgers|folk\ voucher\ benefits\ for\ lodgers|folk\ voucher\ benefit\ for\ boarders|folk\ voucher\ benefits\ for\ boarders|folk\ voucher\ benefit\ arena|folk\ voucher\ benefits\ arena|folk\ voucher\ benefit\ stadium|folk\ voucher\ benefits\ stadium|folk\ voucher\ benefit\ venue|folk\ voucher\ benefits\ venue|folk\ voucher\ benefit\ campus|folk\ voucher\ benefits\ campus|folk\ voucher\ benefit\ facility|folk\ voucher\ benefits\ facility|folk\ voucher\ benefit\ complex|folk\ voucher\ benefits\ complex|folk\ voucher\ benefit\ pavilion|folk\ voucher\ benefits\ pavilion|folk\ voucher\ benefit\ terrace|folk\ voucher\ benefits\ terrace|folk\ voucher\ benefit\ balcony|folk\ voucher\ benefits\ balcony|folk\ voucher\ benefit\ deck|folk\ voucher\ benefits\ deck|folk\ voucher\ benefit\ patio|folk\ voucher\ benefits\ patio|folk\ voucher\ benefit\ \$4500|folk\ voucher\ benefits\ \$4500|folk\ voucher\ benefit\ worth\ \$4500|folk\ voucher\ benefits\ worth\ \$4500|folk\ voucher\ benefit\ up\ to\ \$4500|folk\ voucher\ benefits\ up\ to\ \$4500|folk\ voucher\ benefit\ \$825|folk\ voucher\ benefits\ \$825|folk\ voucher\ benefit\ \$875|folk\ voucher\ benefits\ \$875|folk\ voucher\ benefit\ each\ quarter|folk\ voucher\ benefits\ each\ quarter|folk\ voucher\ benefit\ per\ quarter|folk\ voucher\ benefits\ per\ quarter|folk\ voucher\ benefit\ every\ semester|folk\ voucher\ benefits\ every\ semester|folk\ voucher\ benefit\ each\ semester|folk\ voucher\ benefits\ each\ semester|folk\ voucher\ benefit\ per\ semester|folk\ voucher\ benefits\ per\ semester|folk\ voucher\ benefit\ every\ trimester|folk\ voucher\ benefits\ every\ trimester|folk\ voucher\ benefit\^|folk\ voucher\ benefits\^|folk\ voucher\ benefit\#|folk\ voucher\ benefits\#|folk\ voucher\ benefit@|folk\ voucher\ benefits@|•folk\ voucher\ benefit|•folk\ voucher\ benefits|\*\ folk\ voucher\ benefit|\*\ folk\ voucher\ benefits|>\ folk\ voucher\ benefit|>\ folk\ voucher\ benefits|—\ folk\ voucher\ benefit|—\ folk\ voucher\ benefits|–\ folk\ voucher\ benefit|–\ folk\ voucher\ benefits|enjoy\ folk\ voucher\ benefit|enjoy\ folk\ voucher\ benefits|enjoy\ folk\ voucher\ benefit\ program|enjoy\ folk\ voucher\ benefits\ program|get\ folk\ voucher\ benefit|get\ folk\ voucher\ benefits|get\ folk\ voucher\ benefit\ program|get\ folk\ voucher\ benefits\ program|receive\ folk\ voucher\ benefit|receive\ folk\ voucher\ benefits|receive\ folk\ voucher\ benefit\ program|receive\ folk\ voucher\ benefits\ program|offering\ folk\ voucher\ benefit|offering\ folk\ voucher\ benefits|offering\ folk\ voucher\ benefit\ program|offering\ folk\ voucher\ benefits\ program|providing\ folk\ voucher\ benefit|providing\ folk\ voucher\ benefits|providing\ folk\ voucher\ benefit\ program|providing\ folk\ voucher\ benefits\ program|featuring\ folk\ voucher\ benefit|featuring\ folk\ voucher\ benefits|featuring\ folk\ voucher\ benefit\ program|featuring\ folk\ voucher\ benefits\ program|folk\ voucher\ benefit\ \&\ rewards|folk\ voucher\ benefits\ \&\ rewards|folk\ voucher\ benefit\ \+\ rewards|folk\ voucher\ benefits\ \+\ rewards|folk\ voucher\ benefit\ \&\ savings|folk\ voucher\ benefits\ \&\ savings|folk\ voucher\ benefit\ \+\ savings|folk\ voucher\ benefits\ \+\ savings|folk\ voucher\ benefit\ \&\ discounts|folk\ voucher\ benefits\ \&\ discounts|folk\ voucher\ benefit\ \+\ discounts|folk\ voucher\ benefits\ \+\ discounts|‹folk\ voucher\ benefit›|‹folk\ voucher\ benefits›|„folk\ voucher\ benefit“|„folk\ voucher\ benefits“|〈folk\ voucher\ benefit〉|〈folk\ voucher\ benefits〉|​folk\ voucher\ benefit|​folk\ voucher\ benefits|folk\ voucher\ benefit​|folk\ voucher\ benefits​|⁠folk\ voucher\ benefit|⁠folk\ voucher\ benefits|folk\ voucher\ benefit⁠|folk\ voucher\ benefits⁠|﻿folk\ voucher\ benefit|﻿folk\ voucher\ benefits|folk\ voucher\ benefit﻿|folk\ voucher\ benefits﻿|great\ folk\ voucher\ benefit|great\ folk\ voucher\ benefits|great\ folk\ voucher\ benefit\ program|discounted\ folk\ voucher\ benefit|discounted\ folk\ voucher\ benefits|discounted\ folk\ voucher\ benefit\ program|employer\-paid\ folk\ voucher\ benefit|employer\-paid\ folk\ voucher\ benefits|employer\-paid\ folk\ voucher\ benefit\ program|company\-paid\ folk\ voucher\ benefit|company\-paid\ folk\ voucher\ benefits|company\-paid\ folk\ voucher\ benefit\ program|exclusive\ folk\ voucher\ benefit|exclusive\ folk\ voucher\ benefits|exclusive\ folk\ voucher\ benefit\ program|premium\ folk\ voucher\ benefit|premium\ folk\ voucher\ benefits|premium\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ after\ probation|folk\ voucher\ benefits\ after\ probation|folk\ voucher\ benefit\ for\ part\-time\ employees|folk\ voucher\ benefits\ for\ part\-time\ employees|folk\ voucher\ benefit\ for\ full\-time\ employees|folk\ voucher\ benefits\ for\ full\-time\ employees|folk\ voucher\ benefit\?\?|folk\ voucher\ benefits\?\?|folk\ voucher\ benefits!\?|folk\ voucher\ benefit\ for\ customers|folk\ voucher\ benefits\ for\ customers|folk\ voucher\ benefit\ for\ clients|folk\ voucher\ benefits\ for\ clients|folk\ voucher\ benefits\ for\ members|folk\ voucher\ benefit\ for\ subscribers|folk\ voucher\ benefits\ for\ subscribers|folk\ voucher\ benefit\ for\ patrons|folk\ voucher\ benefits\ for\ patrons|folk\ voucher\ benefit\ for\ shoppers|folk\ voucher\ benefits\ for\ shoppers|folk\ voucher\ benefit\ for\ buyers|folk\ voucher\ benefits\ for\ buyers|folk\ voucher\ benefit\ for\ users|folk\ voucher\ benefits\ for\ users|folk\ voucher\ benefit\ studio|folk\ voucher\ benefits\ studio|folk\ voucher\ benefit\ gymnasium|folk\ voucher\ benefits\ gymnasium|folk\ voucher\ benefit\ courtyard|folk\ voucher\ benefits\ courtyard|folk\ voucher\ benefit\ garden|folk\ voucher\ benefits\ garden|folk\ voucher\ benefit\ rooftop|folk\ voucher\ benefits\ rooftop|folk\ voucher\ benefit\ clubhouse|folk\ voucher\ benefits\ clubhouse|folk\ voucher\ benefit\ lodge|folk\ voucher\ benefits\ lodge|folk\ voucher\ benefit\ resort|folk\ voucher\ benefits\ resort|folk\ voucher\ benefit\ \$5000|folk\ voucher\ benefits\ \$5000|folk\ voucher\ benefit\ worth\ \$5000|folk\ voucher\ benefits\ worth\ \$5000|folk\ voucher\ benefit\ up\ to\ \$5000|folk\ voucher\ benefits\ up\ to\ \$5000|folk\ voucher\ benefit\ \$925|folk\ voucher\ benefits\ \$925|folk\ voucher\ benefit\ \$975|folk\ voucher\ benefits\ \$975|folk\ voucher\ benefit\ per\ annum|folk\ voucher\ benefits\ per\ annum|folk\ voucher\ benefit\ each\ trimester|folk\ voucher\ benefits\ each\ trimester|folk\ voucher\ benefit\ per\ trimester|folk\ voucher\ benefits\ per\ trimester|folk\ voucher\ benefit\ every\ academic\ year|folk\ voucher\ benefits\ every\ academic\ year|folk\ voucher\ benefit\ each\ academic\ year|folk\ voucher\ benefits\ each\ academic\ year|claim\ folk\ voucher\ benefit|claim\ folk\ voucher\ benefits|redeem\ folk\ voucher\ benefit|redeem\ folk\ voucher\ benefits|unlock\ folk\ voucher\ benefit|unlock\ folk\ voucher\ benefits|access\ folk\ voucher\ benefit|access\ folk\ voucher\ benefits|explore\ folk\ voucher\ benefit|explore\ folk\ voucher\ benefits|discover\ folk\ voucher\ benefit|discover\ folk\ voucher\ benefits|folk\ voucher\ benefit\ \&\ bonuses|folk\ voucher\ benefits\ \&\ bonuses|folk\ voucher\ benefit\ \+\ bonuses|folk\ voucher\ benefits\ \+\ bonuses|folk\ voucher\ benefit\ \&\ offers|folk\ voucher\ benefits\ \&\ offers|folk\ voucher\ benefit\ \+\ offers|folk\ voucher\ benefits\ \+\ offers|folk\ voucher\ benefit\ \&\ deals|folk\ voucher\ benefits\ \&\ deals|folk\ voucher\ benefit\ \+\ deals|folk\ voucher\ benefits\ \+\ deals|《folk\ voucher\ benefit》|《folk\ voucher\ benefits》|「folk\ voucher\ benefit」|「folk\ voucher\ benefits」|【folk\ voucher\ benefit】|【folk\ voucher\ benefits】|folk\ voucher\ benefit%|folk\ voucher\ benefits%|amazing\ folk\ voucher\ benefit|amazing\ folk\ voucher\ benefits|amazing\ folk\ voucher\ benefit\ program|wonderful\ folk\ voucher\ benefit|wonderful\ folk\ voucher\ benefits|wonderful\ folk\ voucher\ benefit\ program|outstanding\ folk\ voucher\ benefit|outstanding\ folk\ voucher\ benefits|outstanding\ folk\ voucher\ benefit\ program|exceptional\ folk\ voucher\ benefit|exceptional\ folk\ voucher\ benefits|exceptional\ folk\ voucher\ benefit\ program|special\ folk\ voucher\ benefit|special\ folk\ voucher\ benefits|special\ folk\ voucher\ benefit\ program|unique\ folk\ voucher\ benefit|unique\ folk\ voucher\ benefits|unique\ folk\ voucher\ benefit\ program|\$200\ folk\ voucher\ benefit|\$200\ folk\ voucher\ benefits|\$500\ folk\ voucher\ benefit|\$500\ folk\ voucher\ benefits|folk\ voucher\ benefit\ up\ to\ \$500|folk\ voucher\ benefits\ up\ to\ \$500|folk\ voucher\ benefit\ on\ fridays|folk\ voucher\ benefits\ on\ fridays|folk\ voucher\ benefit\ on\ weekends|folk\ voucher\ benefits\ on\ weekends|folk\ voucher\ benefit\ every\ friday|folk\ voucher\ benefit\ each\ friday|folk\ voucher\ benefit\ for\ athletes|folk\ voucher\ benefits\ for\ athletes|folk\ voucher\ benefit\ for\ players|folk\ voucher\ benefits\ for\ players|folk\ voucher\ benefit\ for\ coaches|folk\ voucher\ benefits\ for\ coaches|folk\ voucher\ benefit\ for\ referees|folk\ voucher\ benefits\ for\ referees|folk\ voucher\ benefit\ for\ spectators|folk\ voucher\ benefits\ for\ spectators|folk\ voucher\ benefit\ for\ fans|folk\ voucher\ benefits\ for\ fans|folk\ voucher\ benefit\ for\ supporters|folk\ voucher\ benefits\ for\ supporters|folk\ voucher\ benefit\ field|folk\ voucher\ benefits\ field|folk\ voucher\ benefit\ court|folk\ voucher\ benefits\ court|folk\ voucher\ benefit\ pitch|folk\ voucher\ benefits\ pitch|folk\ voucher\ benefit\ rink|folk\ voucher\ benefits\ rink|folk\ voucher\ benefit\ pool|folk\ voucher\ benefits\ pool|folk\ voucher\ benefit\ track|folk\ voucher\ benefits\ track|folk\ voucher\ benefit\ trail|folk\ voucher\ benefits\ trail|folk\ voucher\ benefit\ beach|folk\ voucher\ benefits\ beach|folk\ voucher\ benefit\ \$5500|folk\ voucher\ benefits\ \$5500|folk\ voucher\ benefit\ worth\ \$5500|folk\ voucher\ benefits\ worth\ \$5500|folk\ voucher\ benefit\ up\ to\ \$5500|folk\ voucher\ benefits\ up\ to\ \$5500|folk\ voucher\ benefit\ \$1025|folk\ voucher\ benefits\ \$1025|folk\ voucher\ benefit\ \$1075|folk\ voucher\ benefits\ \$1075|folk\ voucher\ benefit\ each\ season|folk\ voucher\ benefits\ each\ season|folk\ voucher\ benefit\ per\ season|folk\ voucher\ benefits\ per\ season|folk\ voucher\ benefit\ every\ term|folk\ voucher\ benefits\ every\ term|folk\ voucher\ benefit\ each\ term|folk\ voucher\ benefits\ each\ term|folk\ voucher\ benefit\ per\ term|folk\ voucher\ benefits\ per\ term|join\ folk\ voucher\ benefit|join\ folk\ voucher\ benefits|try\ folk\ voucher\ benefit|try\ folk\ voucher\ benefits|book\ folk\ voucher\ benefit|book\ folk\ voucher\ benefits|reserve\ folk\ voucher\ benefit|reserve\ folk\ voucher\ benefits|schedule\ folk\ voucher\ benefit|schedule\ folk\ voucher\ benefits|attend\ folk\ voucher\ benefit|attend\ folk\ voucher\ benefits|folk\ voucher\ benefit\ \&\ prizes|folk\ voucher\ benefits\ \&\ prizes|folk\ voucher\ benefit\ \+\ prizes|folk\ voucher\ benefits\ \+\ prizes|folk\ voucher\ benefit\ \&\ gifts|folk\ voucher\ benefits\ \&\ gifts|folk\ voucher\ benefit\ \+\ gifts|folk\ voucher\ benefits\ \+\ gifts|folk\ voucher\ benefit\ \&\ treats|folk\ voucher\ benefits\ \&\ treats|folk\ voucher\ benefit\ \+\ treats|folk\ voucher\ benefits\ \+\ treats|〔folk\ voucher\ benefit〕|〔folk\ voucher\ benefits〕|『folk\ voucher\ benefit』|『folk\ voucher\ benefits』|folk\ voucher\ benefit_|folk\ voucher\ benefits_|folk\ voucher\ benefit>|folk\ voucher\ benefits>|our\ weekly\ folk\ voucher\ benefit|our\ weekly\ folk\ voucher\ benefits|our\ monthly\ folk\ voucher\ benefit|our\ monthly\ folk\ voucher\ benefits|folk\ voucher\ benefits\ of\ \$75|weekly\ folk\ voucher\ benefits\ package|folk\ voucher\ benefit\ for\ casual\ staff|folk\ voucher\ benefits\ for\ casual\ staff|folk\ voucher\ benefit\ for\ agency\ staff|folk\ voucher\ benefits\ for\ agency\ staff|folk\ voucher\ benefit\ for\ associates|folk\ voucher\ benefits\ for\ associates|folk\ voucher\ benefit\ for\ consultants|folk\ voucher\ benefits\ for\ consultants|folk\ voucher\ benefit\ for\ bar\ staff|folk\ voucher\ benefits\ for\ bar\ staff|folk\ voucher\ benefit\ for\ leadership|folk\ voucher\ benefits\ for\ leadership|folk\ voucher\ benefit\ for\ supervisors|folk\ voucher\ benefits\ for\ supervisors|folk\ voucher\ benefit\ of\ 200\ dollars|folk\ voucher\ benefits\ of\ 200\ dollars|folk\ voucher\ benefit\ for\ employees\ only|folk\ voucher\ benefits\ for\ employees\ only|folk\ voucher\ benefit\ up\ to\ \$50|folk\ voucher\ benefits\ up\ to\ \$50|folk\ voucher\ benefit\ \$50|folk\ voucher\ benefits\ \$50|folk\ voucher\ benefit\ \-\ free|folk\ voucher\ benefits\ \-\ free|folk\ voucher\ benefit\ starting\ now|folk\ voucher\ benefits\ starting\ now|unlimited\ folk\ voucher\ benefit|unlimited\ folk\ voucher\ benefits|unlimited\ folk\ voucher\ benefit\ program|full\ folk\ voucher\ benefit|full\ folk\ voucher\ benefits|full\ folk\ voucher\ benefit\ program|comprehensive\ folk\ voucher\ benefit|comprehensive\ folk\ voucher\ benefits|comprehensive\ folk\ voucher\ benefit\ program|onsite\ folk\ voucher\ benefit|onsite\ folk\ voucher\ benefits|onsite\ folk\ voucher\ benefit\ program|on\-site\ folk\ voucher\ benefit|on\-site\ folk\ voucher\ benefits|on\-site\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ programme|folk\ voucher\ benefits\ programme|folk\ voucher\ benefit\ programmes|folk\ voucher\ benefit\ \(annual\)|folk\ voucher\ benefits\ \(annual\)|folk\ voucher\ benefit\ covered|folk\ voucher\ benefits\ covered|folk\ voucher\ benefit\ upon\ joining|folk\ voucher\ benefits\ upon\ joining|folk\ voucher\ benefit\ on\ joining|folk\ voucher\ benefit\ when\ you\ join|folk\ voucher\ benefit\ program:|folk\ voucher\ benefit\ program\?|folk\ voucher\ benefits\ program:|\*\*folk\ voucher\ benefit\ program\*\*|\*folk\ voucher\ benefit\ program\*|folk\ voucher\ benefit\ deals|folk\ voucher\ benefit\ offers|folk\ voucher\ benefits\ deals|folk\ voucher\ benefits\ offers|folk\ voucher\ benefit\ included\?|folk\ voucher\ benefits\ included\?|folk\ voucher\ benefit\ guaranteed|folk\ voucher\ benefits\ guaranteed|folk\ voucher\ benefit\ on\ us|folk\ voucher\ benefits\ on\ us|folk\ voucher\ benefit\ too|folk\ voucher\ benefits\ too|folk\ voucher\ benefit\ in\ pay|folk\ voucher\ benefits\ in\ pay|folk\ voucher\ benefit\ \(level\ 2\)|folk\ voucher\ benefits\ \(level\ 2\)|folk\ voucher\ benefit\ level\ 2|folk\ voucher\ benefits\ level\ 2|folk\ voucher\ benefit\ \(level\ 3\)|folk\ voucher\ benefit\ level\ 3|folk\ voucher\ benefit\ \(optional\)|folk\ voucher\ benefits\ \(optional\)|folk\ voucher\ benefit\ \(voluntary\)|folk\ voucher\ benefits\ \(voluntary\)|folk\ voucher\ benefit\ \(elective\)|folk\ voucher\ benefits\ \(elective\)|folk\ voucher\ benefit\ \(extra\)|folk\ voucher\ benefits\ \(extra\)|folk\ voucher\ benefit\ \(bonus\)|folk\ voucher\ benefits\ \(bonus\)|folk\ voucher\ benefit\ \(additional\)|folk\ voucher\ benefits\ \(additional\)|folk\ voucher\ benefit\ \(available\)|folk\ voucher\ benefits\ \(available\)|folk\ voucher\ benefit\ \(offered\)|folk\ voucher\ benefits\ \(offered\)|folk\ voucher\ benefit\ \(provided\)|folk\ voucher\ benefits\ \(provided\)|folk\ voucher\ benefit\ \(complimentary\)|folk\ voucher\ benefits\ \(complimentary\)|folk\ voucher\ benefit\ \(free\ of\ charge\)|folk\ voucher\ benefits\ \(free\ of\ charge\)|folk\ voucher\ benefit\ \(at\ no\ cost\)|folk\ voucher\ benefits\ \(at\ no\ cost\)|folk\ voucher\ benefit\ \(where\ applicable\)|folk\ voucher\ benefits\ \(where\ applicable\)|folk\ voucher\ benefit\ \(subject\ to\ availability\)|folk\ voucher\ benefits\ \(subject\ to\ availability\)|folk\ voucher\ benefit\ \(terms\ apply\)|folk\ voucher\ benefits\ \(terms\ apply\)|folk\ voucher\ benefit\ optional|folk\ voucher\ benefits\ optional|optional\ folk\ voucher\ benefit|optional\ folk\ voucher\ benefits|folk\ voucher\ optional\ benefit|folk\ voucher\ optional\ benefits|folk\ voucher\ benefit\ as\ an\ extra|folk\ voucher\ benefits\ as\ an\ extra|folk\ voucher\ benefit\ as\ a\ bonus|folk\ voucher\ benefits\ as\ a\ bonus|folk\ voucher\ benefit\ where\ applicable|folk\ voucher\ benefits\ where\ applicable|folk\ voucher\ benefit\ subject\ to\ availability|folk\ voucher\ benefits\ subject\ to\ availability|folk\ voucher\ benefit\ terms\ apply|folk\ voucher\ benefits\ terms\ apply|folk\ voucher\ benefit\ at\ no\ extra\ cost|folk\ voucher\ benefits\ at\ no\ extra\ cost|folk\ voucher\ benefit\ free\ of\ charge|folk\ voucher\ benefits\ free\ of\ charge|folk\ voucher\ benefit\ at\ no\ charge|folk\ voucher\ benefits\ at\ no\ charge|folk\ voucher\ benefit\ as\ part\ of\ compensation|folk\ voucher\ benefits\ as\ part\ of\ compensation|folk\ voucher\ benefit\ available\ now|folk\ voucher\ benefits\ available\ now|folk\ voucher\ benefit\ to\ employees|folk\ voucher\ benefits\ to\ employees|folk\ voucher\ benefit\ offering|folk\ voucher\ benefits\ offering|folk\ voucher\ benefit\ as\ well|folk\ voucher\ benefits\ as\ well|folk\ voucher\ benefit\ daily|folk\ voucher\ benefits\ daily|folk\ voucher\ benefit\ at\ work|folk\ voucher\ benefits\ at\ work|folk\ voucher\ benefit\ on\ site|folk\ voucher\ benefits\ on\ site|folk\ voucher\ benefit\ program\ at\ work|folk\ voucher\ benefit\ program\ on\ site|folk\ voucher\ benefit—included|folk\ voucher\ benefits—included|folk\ voucher\ benefit\ \&\ program|folk\ voucher\ benefits\ \&\ program|folk\ voucher\ benefit\ \(no\ cost\)|folk\ voucher\ benefits\ \(no\ cost\)|folk\ voucher\ benefit\ for\ the\ season|folk\ voucher\ benefits\ for\ the\ season|folk\ voucher\ benefit\ annual|folk\ voucher\ benefits\ annual|eligible\ for\ folk\ voucher\ benefit|eligible\ for\ folk\ voucher\ benefits|folk\ voucher\ benefit\ eligible|folk\ voucher\ benefits\ eligible|free\ folk\ voucher\ benefit\ \(optional\)|free\ folk\ voucher\ benefits\ \(optional\)|folk\ voucher\ benefit\ \(perk\)|folk\ voucher\ benefits\ \(perk\)|folk\ voucher\ benefit\ \(yearly\)|folk\ voucher\ benefits\ \(yearly\)|folk\ voucher\ benefit\ \(seasonal\)|folk\ voucher\ benefits\ \(seasonal\)|folk\ voucher\ benefit\ \(unlimited\)|folk\ voucher\ benefits\ \(unlimited\)|folk\ voucher\ benefit\ \(for\ all\)|folk\ voucher\ benefits\ \(for\ all\)|folk\ voucher\ benefit\ \(season\)|folk\ voucher\ benefits\ \(season\)|folk\ voucher\ benefit\ for\ cousin|folk\ voucher\ benefits\ for\ cousin|folk\ voucher\ benefit\ for\ son|folk\ voucher\ benefits\ for\ son|folk\ voucher\ benefit\ for\ daughter|folk\ voucher\ benefits\ for\ daughter|folk\ voucher\ benefit\ for\ brother|folk\ voucher\ benefits\ for\ brother|folk\ voucher\ benefit\ for\ sister|folk\ voucher\ benefits\ for\ sister|folk\ voucher\ benefit\ for\ husband|folk\ voucher\ benefits\ for\ husband|folk\ voucher\ benefit\ for\ wife|folk\ voucher\ benefits\ for\ wife|folk\ voucher\ benefit\ for\ niece|folk\ voucher\ benefits\ for\ niece|folk\ voucher\ benefit\ for\ nephew|folk\ voucher\ benefits\ for\ nephew|folk\ voucher\ benefit\ for\ uncle|folk\ voucher\ benefits\ for\ uncle|folk\ voucher\ benefit\ for\ aunt|folk\ voucher\ benefits\ for\ aunt|folk\ voucher\ benefit\ for\ grandchild|folk\ voucher\ benefits\ for\ grandchild|folk\ voucher\ benefit\ for\ sibling|folk\ voucher\ benefits\ for\ sibling|folk\ voucher\ benefit\ for\ parent|folk\ voucher\ benefits\ for\ parent|folk\ voucher\ benefit\ for\ mother|folk\ voucher\ benefits\ for\ mother|folk\ voucher\ benefit\ for\ father|folk\ voucher\ benefits\ for\ father|folk\ voucher\ benefit\ for\ child|folk\ voucher\ benefits\ for\ child|folk\ voucher\ benefit\ for\ spouse|folk\ voucher\ benefits\ for\ spouse|folk\ voucher\ benefit\ for\ partner|folk\ voucher\ benefits\ for\ partner|folk\ voucher\ benefit\ for\ dependent|folk\ voucher\ benefits\ for\ dependent|folk\ voucher\ benefit\ for\ retiree|folk\ voucher\ benefits\ for\ retiree|folk\ voucher\ benefit\ for\ veteran|folk\ voucher\ benefits\ for\ veteran|folk\ voucher\ benefit\ for\ senior|folk\ voucher\ benefits\ for\ senior|folk\ voucher\ benefit\ for\ grandparent|folk\ voucher\ benefits\ for\ grandparent|folk\ voucher\ benefit\ for\ toddler|folk\ voucher\ benefits\ for\ toddler|folk\ voucher\ benefit\ for\ infant|folk\ voucher\ benefits\ for\ infant|folk\ voucher\ benefit\ for\ baby|folk\ voucher\ benefits\ for\ baby|folk\ voucher\ benefit\ for\ teen|folk\ voucher\ benefits\ for\ teen|folk\ voucher\ benefit\ for\ teenager|folk\ voucher\ benefits\ for\ teenager|folk\ voucher\ benefit\ for\ adult|folk\ voucher\ benefits\ for\ adult|folk\ voucher\ benefit\ for\ woman|folk\ voucher\ benefits\ for\ woman|folk\ voucher\ benefit\ for\ man|folk\ voucher\ benefits\ for\ man|folk\ voucher\ benefit\ for\ girl|folk\ voucher\ benefits\ for\ girl|folk\ voucher\ benefit\ for\ boy|folk\ voucher\ benefits\ for\ boy|folk\ voucher\ benefit\ for\ your\ family|folk\ voucher\ benefits\ for\ your\ family|folk\ voucher\ benefit\ for\ family|folk\ voucher\ benefits\ for\ family|folk\ voucher\ benefit\ for\ your\ friends|folk\ voucher\ benefits\ for\ your\ friends|folk\ voucher\ benefit\ program\ included|folk\ voucher\ benefits\ program\ included|folk\ voucher\ benefit\ package\ included|folk\ voucher\ benefits\ package\ included|folk\ voucher\ benefit\ plan\ included|folk\ voucher\ benefits\ plan\ included|folk\ voucher\ benefit\ for\ coworkers|folk\ voucher\ benefits\ for\ coworkers|folk\ voucher\ benefit\ for\ co\-workers|folk\ voucher\ benefits\ for\ co\-workers|folk\ voucher\ benefit\ for\ coworker|folk\ voucher\ benefits\ for\ coworker|folk\ voucher\ benefit\ tomorrow|folk\ voucher\ benefits\ tomorrow|folk\ voucher\ benefit\ forever|folk\ voucher\ benefits\ forever|folk\ voucher\ benefit\ plus|folk\ voucher\ benefits\ plus|folk\ voucher\ benefit\ tonight|folk\ voucher\ benefits\ tonight|folk\ voucher\ benefit\ always|folk\ voucher\ benefits\ always|folk\ voucher\ benefit\ gym|folk\ voucher\ benefits\ gym|folk\ voucher\ benefit\ \(gym\)|folk\ voucher\ benefits\ \(gym\)|folk\ voucher\ benefit\ for\ friend|folk\ voucher\ benefits\ for\ friend|folk\ voucher\ benefit\ for\ friends|folk\ voucher\ benefits\ for\ friends|folk\ voucher\ benefit\ for\ grandma|folk\ voucher\ benefits\ for\ grandma|folk\ voucher\ benefit\ for\ grandpa|folk\ voucher\ benefits\ for\ grandpa|folk\ voucher\ benefit\ for\ roommate|folk\ voucher\ benefits\ for\ roommate|folk\ voucher\ benefit\ for\ boyfriend|folk\ voucher\ benefits\ for\ boyfriend|folk\ voucher\ benefit\ for\ girlfriend|folk\ voucher\ benefits\ for\ girlfriend|folk\ voucher\ benefit\ of\ \$650|folk\ voucher\ benefits\ of\ \$650|folk\ voucher\ benefit\ worth\ \$650|folk\ voucher\ benefits\ worth\ \$650|folk\ voucher\ benefit\ up\ to\ \$650|folk\ voucher\ benefits\ up\ to\ \$650|folk\ voucher\ benefit\ \$650|folk\ voucher\ benefits\ \$650|folk\ voucher\ benefit\ of\ \$750|folk\ voucher\ benefits\ of\ \$750|folk\ voucher\ benefit\ worth\ \$750|folk\ voucher\ benefits\ worth\ \$750|folk\ voucher\ benefit\ up\ to\ \$750|folk\ voucher\ benefits\ up\ to\ \$750|folk\ voucher\ benefit\ \$750|folk\ voucher\ benefits\ \$750|folk\ voucher\ benefit\ of\ \$850|folk\ voucher\ benefits\ of\ \$850|folk\ voucher\ benefit\ worth\ \$850|folk\ voucher\ benefits\ worth\ \$850|folk\ voucher\ benefit\ up\ to\ \$850|folk\ voucher\ benefits\ up\ to\ \$850|folk\ voucher\ benefit\ \$850|folk\ voucher\ benefits\ \$850|folk\ voucher\ benefit\ \(pool\)|folk\ voucher\ benefits\ \(pool\)|folk\ voucher\ benefit\ \(court\)|folk\ voucher\ benefits\ \(court\)|folk\ voucher\ benefit\ \(field\)|folk\ voucher\ benefits\ \(field\)|folk\ voucher\ benefit\ \(track\)|folk\ voucher\ benefits\ \(track\)|folk\ voucher\ benefit\ \(rink\)|folk\ voucher\ benefits\ \(rink\)|folk\ voucher\ benefit\ \(studio\)|folk\ voucher\ benefits\ \(studio\)|folk\ voucher\ benefit"|folk\ voucher\ benefits"|folk\ voucher\ benefit'|folk\ voucher\ benefits'|folk\ voucher\ benefit\]|folk\ voucher\ benefits\]|folk\ voucher\ benefit\}|folk\ voucher\ benefits\}|folk\ voucher\ benefit”|folk\ voucher\ benefits”|folk\ voucher\ benefit’|folk\ voucher\ benefits’|folk\ voucher\ benefit»|folk\ voucher\ benefits»|employer\ folk\ voucher\ benefit|employer\ folk\ voucher\ benefits|folk\ voucher\ benefit\ paid|folk\ voucher\ benefits\ paid|folk\ voucher\ benefit\ quarterly|folk\ voucher\ benefits\ quarterly|folk\ voucher\ benefit\ 2x\ a\ month|folk\ voucher\ benefits\ 2x\ a\ month|folk\ voucher\ benefit\ 2x\ per\ month|folk\ voucher\ benefits\ 2x\ per\ month|folk\ voucher\ benefit\ 2x\ monthly|folk\ voucher\ benefits\ 2x\ monthly|\-\ folk\ voucher\ benefit|\-\ folk\ voucher\ benefits|•\ folk\ voucher\ benefit|•\ folk\ voucher\ benefits|·\ folk\ voucher\ benefit|·\ folk\ voucher\ benefits|folk\ voucher\ benefit\ —|folk\ voucher\ benefits\ —|folk\ voucher\ benefit\ •|folk\ voucher\ benefits\ •|folk\ voucher\ benefit\ \(sauna\)|folk\ voucher\ benefits\ \(sauna\)|folk\ voucher\ benefit\ \(spa\)|folk\ voucher\ benefits\ \(spa\)|folk\ voucher\ benefit\ sauna|folk\ voucher\ benefits\ sauna|folk\ voucher\ benefit\ spa|folk\ voucher\ benefits\ spa|folk\ voucher\ benefit\ for\ pets|folk\ voucher\ benefits\ for\ pets|folk\ voucher\ benefit\ for\ pet|folk\ voucher\ benefits\ for\ pet|folk\ voucher\ benefit\ plus\ perks|folk\ voucher\ benefits\ plus\ perks|folk\ voucher\ benefit\ plus\ benefits|folk\ voucher\ benefits\ plus\ benefits|folk\ voucher\ benefit\ plus\ extras|folk\ voucher\ benefits\ plus\ extras|folk\ voucher\ benefit\ plus\ rewards|folk\ voucher\ benefits\ plus\ rewards|folk\ voucher\ benefit\ plus\ bonuses|folk\ voucher\ benefits\ plus\ bonuses|folk\ voucher\ benefit\ of\ \$450|folk\ voucher\ benefits\ of\ \$450|folk\ voucher\ benefit\ worth\ \$450|folk\ voucher\ benefits\ worth\ \$450|folk\ voucher\ benefit\ up\ to\ \$450|folk\ voucher\ benefits\ up\ to\ \$450|folk\ voucher\ benefit\ \$450|folk\ voucher\ benefits\ \$450|folk\ voucher\ benefit\ of\ \$550|folk\ voucher\ benefits\ of\ \$550|folk\ voucher\ benefit\ worth\ \$550|folk\ voucher\ benefits\ worth\ \$550|folk\ voucher\ benefit\ up\ to\ \$550|folk\ voucher\ benefits\ up\ to\ \$550|folk\ voucher\ benefit\ \$550|folk\ voucher\ benefits\ \$550|folk\ voucher\ benefit\ of\ \$350|folk\ voucher\ benefits\ of\ \$350|folk\ voucher\ benefit\ worth\ \$350|folk\ voucher\ benefits\ worth\ \$350|folk\ voucher\ benefit\ up\ to\ \$350|folk\ voucher\ benefits\ up\ to\ \$350|folk\ voucher\ benefit\ \$350|folk\ voucher\ benefits\ \$350|\$350\ folk\ voucher\ benefit|\$350\ folk\ voucher\ benefits|up\ to\ \$350\ folk\ voucher\ benefit|up\ to\ \$350\ folk\ voucher\ benefits|folk\ voucher\ benefit\ of\ \$1050|folk\ voucher\ benefits\ of\ \$1050|folk\ voucher\ benefit\ worth\ \$1050|folk\ voucher\ benefits\ worth\ \$1050|folk\ voucher\ benefit\ up\ to\ \$1050|folk\ voucher\ benefits\ up\ to\ \$1050|folk\ voucher\ benefit\ \$1050|folk\ voucher\ benefits\ \$1050|\$1050\ folk\ voucher\ benefit|\$1050\ folk\ voucher\ benefits|up\ to\ \$1050\ folk\ voucher\ benefit|up\ to\ \$1050\ folk\ voucher\ benefits|folk\ voucher\ benefit\ for\ dogs|folk\ voucher\ benefits\ for\ dogs|folk\ voucher\ benefit\ for\ cats|folk\ voucher\ benefits\ for\ cats|folk\ voucher\ benefit\ for\ pet\ owners|folk\ voucher\ benefits\ for\ pet\ owners|folk\ voucher\ benefit\ \(dogs\)|folk\ voucher\ benefits\ \(dogs\)|folk\ voucher\ benefit\ \(cats\)|folk\ voucher\ benefits\ \(cats\)|folk\ voucher\ benefit\ 3x\ a\ month|folk\ voucher\ benefits\ 3x\ a\ month|folk\ voucher\ benefit\ 3x\ per\ month|folk\ voucher\ benefits\ 3x\ per\ month|folk\ voucher\ benefit\ 3x\ monthly|folk\ voucher\ benefits\ 3x\ monthly|folk\ voucher\ benefit\ twice\ per\ month|folk\ voucher\ benefits\ twice\ per\ month|folk\ voucher\ benefit\ once\ per\ month|folk\ voucher\ benefits\ once\ per\ month|folk\ voucher\ benefit\ for\ teams|folk\ voucher\ benefits\ for\ teams|folk\ voucher\ benefit\ for\ the\ teams|folk\ voucher\ benefits\ for\ the\ teams|folk\ voucher\ benefit\ payment|folk\ voucher\ benefits\ payment|folk\ voucher\ benefit\ payments|folk\ voucher\ benefits\ payments|folk\ voucher\ benefit\ contribution|folk\ voucher\ benefits\ contribution|folk\ voucher\ benefit\ contributions|folk\ voucher\ benefits\ contributions|folk\ voucher\ benefit\ program\ \$400|folk\ voucher\ benefits\ program\ \$400|folk\ voucher\ benefit\ package\ \$400|folk\ voucher\ benefits\ package\ \$400|folk\ voucher\ benefit\ plan\ \$400|folk\ voucher\ benefits\ plan\ \$400|folk\ voucher\ benefit\ program\ worth\ \$400|folk\ voucher\ benefits\ program\ worth\ \$400|folk\ voucher\ benefit\ package\ worth\ \$400|folk\ voucher\ benefits\ package\ worth\ \$400|free\ folk\ voucher\ benefit\ \$400|free\ folk\ voucher\ benefits\ \$400|folk\ voucher\ benefit\ for\ staff\?|folk\ voucher\ benefits\ for\ staff\?|folk\ voucher\ benefit\ for\ employees\?|folk\ voucher\ benefits\ for\ employees\?|folk\ voucher\ benefit\ for\ staff:|folk\ voucher\ benefits\ for\ staff:|folk\ voucher\ benefit\ for\ employees:|folk\ voucher\ benefits\ for\ employees:|folk\ voucher\ benefit\ for\ team\?|folk\ voucher\ benefits\ for\ team\?|folk\ voucher\ benefit\ for\ teams\?|folk\ voucher\ benefits\ for\ teams\?|folk\ voucher\ benefits\ for\ directors|folk\ voucher\ benefits\ on\ joining|the\ folk\ voucher\ benefits\ for\ employees|folk\ voucher\ benefits\ package\ provided|folk\ voucher\ benefits\ for\ gig\ workers|folk\ voucher\ benefits\ worth\ \$200|folk\ voucher\ benefits\ program\ on\ site|folk\ voucher\ benefit\ \$250|folk\ voucher\ benefit\ for\ ferrets|folk\ voucher\ benefits\ for\ ferrets|folk\ voucher\ benefit\ administration|folk\ voucher\ benefits\ administration|folk\ voucher\ benefit\ provided\ monthly|folk\ voucher\ benefits\ provided\ monthly|folk\ voucher\ benefits\ for\ nurses|folk\ voucher\ benefits\ for\ drivers|folk\ voucher\ benefit\ for\ all\ nurses|folk\ voucher\ benefits\ for\ all\ nurses|folk\ voucher\ benefit\ of\ \$12345|folk\ voucher\ benefits\ of\ \$12345|folk\ voucher\ benefit\ worth\ \$12345|folk\ voucher\ benefits\ worth\ \$12345|folk\ voucher\ benefit\ up\ to\ \$12345|folk\ voucher\ benefits\ up\ to\ \$12345|folk\ voucher\ benefit\ \$12345|folk\ voucher\ benefits\ \$12345|\$12345\ folk\ voucher\ benefit|\$12345\ folk\ voucher\ benefits|up\ to\ \$12345\ folk\ voucher\ benefit|up\ to\ \$12345\ folk\ voucher\ benefits|a\ folk\-voucher\-benefits|a\ folk\-voucher\-benefit\ program|a\ folk\-voucher\-benefits\ program|a\ folk\-voucher\-benefit\ plan|a\ folk\-voucher\-benefits\ plan|a\ folk\-voucher\-benefit\ package|a\ folk\-voucher\-benefits\ package|the\ folk\-voucher\-benefit\ program|the\ folk\-voucher\-benefits\ program|the\ folk\-voucher\-benefit\ plan|the\ folk\-voucher\-benefits\ plan|the\ folk\-voucher\-benefit\ package|the\ folk\-voucher\-benefits\ package|complimentary\ folk\ voucher\ benefit\ for\ volunteers|complimentary\ folk\ voucher\ benefits\ for\ volunteers|complimentary\ folk\ voucher\ benefit\ for\ dependents|complimentary\ folk\ voucher\ benefits\ for\ dependents|complimentary\ folk\ voucher\ benefit\ for\ staff|complimentary\ folk\ voucher\ benefits\ for\ staff|complimentary\ folk\ voucher\ benefit\ for\ employees|complimentary\ folk\ voucher\ benefits\ for\ employees|complimentary\ folk\-voucher\-benefit|complimentary\ folk\-voucher\-benefits|yearly\ folk\ voucher\ benefit\ for\ volunteers|yearly\ folk\ voucher\ benefits\ for\ volunteers|yearly\ folk\ voucher\ benefit\ for\ dependents|yearly\ folk\ voucher\ benefits\ for\ dependents|yearly\ folk\ voucher\ benefit\ for\ staff|yearly\ folk\ voucher\ benefits\ for\ staff|yearly\ folk\ voucher\ benefit\ for\ employees|yearly\ folk\ voucher\ benefits\ for\ employees|yearly\ folk\-voucher\-benefit|yearly\ folk\-voucher\-benefits|folk\ voucher\ benefit\ for\ all\ volunteers|folk\ voucher\ benefits\ for\ all\ volunteers|folk\ voucher\ benefit\ for\ all\ dependents|folk\ voucher\ benefits\ for\ all\ dependents|folk\ voucher\ benefit\ program\ for\ volunteers|folk\ voucher\ benefits\ program\ for\ volunteers|folk\ voucher\ benefit\ program\ for\ dependents|folk\ voucher\ benefits\ program\ for\ dependents|folk\ voucher\ benefit\ plan\ for\ volunteers|folk\ voucher\ benefits\ plan\ for\ volunteers|folk\ voucher\ benefit\ plan\ for\ dependents|folk\ voucher\ benefits\ plan\ for\ dependents|the\ folk\ voucher\-benefit|free\ folk\-voucher\-benefit|free\ folk\-voucher\-benefits|monthly\ folk\-voucher\-benefit|monthly\ folk\-voucher\-benefits|our\ folk\-voucher\-benefit|our\ folk\-voucher\-benefits|your\ folk\-voucher\-benefit|your\ folk\-voucher\-benefits|with\ folk\-voucher\-benefit|with\ folk\-voucher\-benefits|includes\ folk\-voucher\-benefit|includes\ folk\-voucher\-benefits|includes\ a\ folk\-voucher\-benefit|includes\ a\ folk\-voucher\-benefits|includes\ the\ folk\-voucher\-benefit|includes\ the\ folk\-voucher\-benefits|with\ a\ folk\-voucher\-benefit|with\ a\ folk\-voucher\-benefits|with\ the\ folk\-voucher\-benefit|with\ the\ folk\-voucher\-benefits|free\ folk\ voucher\-benefit|free\ folk\ voucher\-benefits|monthly\ folk\ voucher\-benefit|monthly\ folk\ voucher\-benefits|our\ folk\ voucher\-benefit|our\ folk\ voucher\-benefits|folk\-voucher\-benefit\ program|folk\-voucher\-benefits\ program|free\ folk\-voucher\-benefit\ program|monthly\ folk\-voucher\-benefit\ program|folk\-voucher\-benefit\ plan|folk\-voucher\-benefits\ plan|free\ folk\-voucher\-benefit\ plan|monthly\ folk\-voucher\-benefit\ plan|folk\-voucher\-benefit\ package|folk\-voucher\-benefits\ package|free\ folk\-voucher\-benefit\ package|monthly\ folk\-voucher\-benefit\ package|\(folk\-voucher\-benefit\)|\(folk\-voucher\-benefits\)|\(folk\ voucher\ benefits\)|\(folk\-voucher\ benefit\)|\(folk\-voucher\ benefits\)|folk\-voucher\-benefit\.\.\.|folk\-voucher\-benefits\.\.\.|excellent\ folk\ voucher\ benefit|excellent\ folk\ voucher\ benefits|excellent\ folk\-voucher\-benefit|excellent\ folk\-voucher\-benefits|generous\ folk\-voucher\-benefit|generous\ folk\-voucher\-benefits|a\ generous\ folk\ voucher\ benefit|a\ generous\ folk\ voucher\ benefits|a\ generous\ folk\-voucher\-benefit|a\ generous\ folk\-voucher\-benefits|the\ generous\ folk\ voucher\ benefit|the\ generous\ folk\ voucher\ benefits|the\ generous\ folk\-voucher\-benefit|the\ generous\ folk\-voucher\-benefits|great\ folk\-voucher\-benefit|great\ folk\-voucher\-benefits|fantastic\ folk\ voucher\ benefit|fantastic\ folk\ voucher\ benefits|fantastic\ folk\-voucher\-benefit|fantastic\ folk\-voucher\-benefits|amazing\ folk\-voucher\-benefit|amazing\ folk\-voucher\-benefits|superb\ folk\ voucher\ benefit|superb\ folk\ voucher\ benefits|superb\ folk\-voucher\-benefit|superb\ folk\-voucher\-benefits|outstanding\ folk\-voucher\-benefit|outstanding\ folk\-voucher\-benefits|incredible\ folk\ voucher\ benefit|incredible\ folk\ voucher\ benefits|incredible\ folk\-voucher\-benefit|incredible\ folk\-voucher\-benefits|folk\ voucher\ benefit\ provided\ to\ staff|folk\ voucher\ benefits\ provided\ to\ staff|folk\ voucher\ benefit\ provided\ to\ employees|folk\ voucher\ benefits\ provided\ to\ employees|folk\ voucher\ benefit\ provided\ to\ all\ staff|folk\ voucher\ benefits\ provided\ to\ all\ staff|folk\ voucher\ benefit\ provided\ to\ all\ employees|folk\ voucher\ benefits\ provided\ to\ all\ employees|folk\ voucher\ benefit\ on\ offer|folk\ voucher\ benefits\ on\ offer|folk\ voucher\ benefit\ after\ 30\ days|folk\ voucher\ benefits\ after\ 30\ days|folk\ voucher\ benefit\ after\ 60\ days|folk\ voucher\ benefits\ after\ 60\ days|folk\ voucher\ benefit\ after\ 90\ days|folk\ voucher\ benefits\ after\ 90\ days|folk\ voucher\ benefit\ after\ 3\ months|folk\ voucher\ benefits\ after\ 3\ months|folk\ voucher\ benefit\ after\ six\ months|folk\ voucher\ benefits\ after\ six\ months|folk\ voucher\ benefits\ worth\ \$500|folk\ voucher\ benefits\ worth\ \$100|folk\ voucher\ benefit\ valued\ at\ \$500|folk\ voucher\ benefits\ valued\ at\ \$500|folk\ voucher\ benefit\ worth\ 500|folk\ voucher\ benefits\ worth\ 500|folk\ voucher\ benefit\ worth\ 500\ dollars|folk\ voucher\ benefits\ worth\ 500\ dollars|a\ folk\ voucher\ benefit\ on\ offer|the\ folk\ voucher\ benefit\ on\ offer|folk﻿voucher﻿benefit|folk﻿voucher﻿benefits|folk\ voucher﻿benefit|folk\ voucher﻿benefits|folk﻿voucher\ benefit|plus\ a\ folk\ voucher\ benefit|plus\ a\ folk\ voucher\ benefits|plus\ a\ folk\-voucher\-benefit|plus\ a\ folk\-voucher\-benefits|also\ a\ folk\ voucher\ benefit|also\ a\ folk\ voucher\ benefits|also\ a\ folk\-voucher\-benefit|also\ a\ folk\-voucher\-benefits|plus\ the\ folk\ voucher\ benefit|plus\ the\ folk\ voucher\ benefits|plus\ the\ folk\-voucher\-benefit|plus\ the\ folk\-voucher\-benefits|also\ the\ folk\ voucher\ benefit|also\ the\ folk\ voucher\ benefits|also\ the\ folk\-voucher\-benefit|also\ the\ folk\-voucher\-benefits|plus\ folk\-voucher\-benefit|plus\ folk\-voucher\-benefits|also\ folk\-voucher\-benefit|also\ folk\-voucher\-benefits|folk\ voucher\ benefit\ worth\ up\ to\ \$500|folk\ voucher\ benefits\ worth\ up\ to\ \$500|folk\ voucher\ benefit\ worth\ up\ to\ \$100|folk\ voucher\ benefits\ worth\ up\ to\ \$100|folk\ voucher\ benefit\ worth\ up\ to\ \$250|folk\ voucher\ benefits\ worth\ up\ to\ \$250|folk\ voucher\ benefit\ worth\ up\ to\ \$1000|folk\ voucher\ benefits\ worth\ up\ to\ \$1000|folk\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|folk\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|folk\ voucher\ benefit\ on\ offer\ now|folk\ voucher\ benefits\ on\ offer\ now|folk\ voucher\ benefit\ after\ three\ months|folk\ voucher\ benefits\ after\ three\ months|folk\ voucher\ benefit\ after\ 6\ months|folk\ voucher\ benefits\ after\ 6\ months|folk\ voucher\ benefit\ after\ one\ year|folk\ voucher\ benefits\ after\ one\ year|folk\ voucher\ benefit\ after\ 1\ year|folk\ voucher\ benefits\ after\ 1\ year|folk\ voucher\ benefit\ after\ 12\ months|folk\ voucher\ benefits\ after\ 12\ months|folk\ voucher\ benefit\ from\ day\ 1|folk\ voucher\ benefits\ from\ day\ 1|folk\ voucher\ benefit\ starting\ day\ one|folk\ voucher\ benefits\ starting\ day\ one|folk\ voucher\ benefit\ after\ 90\ days\ of\ employment|folk\ voucher\ benefits\ after\ 90\ days\ of\ employment|folk\ voucher\ benefit\ provided\ to\ all\ team\ members|folk\ voucher\ benefits\ provided\ to\ all\ team\ members|folk\ voucher\ benefits\ for\ all\ team\ members|a\ folk\ voucher\ benefit\ worth\ \$500|the\ folk\ voucher\ benefit\ worth\ \$500|a\ folk\ voucher\ benefits\ on\ offer|the\ folk\ voucher\ benefits\ on\ offer|a\ folk\ voucher\ benefit\ on\ offer\ now|the\ folk\ voucher\ benefit\ on\ offer\ now|plus\ a\ folk\ voucher\ benefit\ program|also\ a\ folk\ voucher\ benefit\ program|folk\ voucher\ benefit\ program\ on\ offer|folk\ voucher\ benefits\ program\ on\ offer|folk\ voucher\ benefit\ perk\ on\ offer|folk\ voucher\ benefits\ perk\ on\ offer|folk\ voucher\ benefit\ etc|folk\ voucher\ benefits\ etc|folk\ voucher\ benefit\ etc\.|folk\ voucher\ benefits\ etc\.|folk\ voucher\ benefit\ provided!|folk\ voucher\ benefits\ provided!|folk\ voucher\ benefit\ as\ standard|folk\ voucher\ benefits\ as\ standard|folk\ voucher\ benefit\ included\ now|folk\ voucher\ benefits\ included\ now|folk\ voucher\ benefit\ included\ daily|folk\ voucher\ benefits\ included\ daily|folk\ voucher\ benefit\ included\ weekly|folk\ voucher\ benefits\ included\ weekly|folk\ voucher\ benefit\ included\ monthly|folk\ voucher\ benefits\ included\ monthly|folk\ voucher\ benefit\ included\ today|folk\ voucher\ benefits\ included\ today|folk\ voucher\ benefit\ provided\ now|folk\ voucher\ benefits\ provided\ now|folk\ voucher\ benefit\ provided\ daily|folk\ voucher\ benefits\ provided\ daily|folk\ voucher\ benefit\ provided\ today|folk\ voucher\ benefits\ provided\ today|a\ folk\ voucher\ benefit!|a\ folk\ voucher\ benefits!|the\ folk\ voucher\ benefit!|a\ folk\ voucher\ benefit\ included\ now|the\ folk\ voucher\ benefit\ included\ now|a\ folk\ voucher\ benefit\ etc|the\ folk\ voucher\ benefit\ etc|folk\-voucher\-benefit\ etc|folk\-voucher\-benefits\ etc|folk\-voucher\-benefit\ included\ now|folk\-voucher\-benefits\ included\ now|folk\ voucher\ benefit\ upon\ hire|folk\ voucher\ benefits\ upon\ hire|folk\ voucher\ benefit\ on\ hire|folk\ voucher\ benefits\ on\ hire|folk\ voucher\ benefit\ at\ hire|folk\ voucher\ benefits\ at\ hire|folk\ voucher\ benefit\ upon\ hiring|folk\ voucher\ benefits\ upon\ hiring|folk\ voucher\ benefit\ when\ hired|folk\ voucher\ benefits\ when\ hired|folk\ voucher\ benefit\ after\ hiring|folk\ voucher\ benefits\ after\ hiring|folk\ voucher\ benefit\ upon\ starting|folk\ voucher\ benefits\ upon\ starting|folk\ voucher\ benefit\ on\ starting|folk\ voucher\ benefits\ on\ starting|folk\ voucher\ benefit\ upon\ joining\ us|folk\ voucher\ benefits\ upon\ joining\ us|folk\ voucher\ benefit\ upon\ employment|folk\ voucher\ benefits\ upon\ employment|folk\ voucher\ benefit\ on\ employment|folk\ voucher\ benefits\ on\ employment|folk\ voucher\ benefit\ from\ hire|folk\ voucher\ benefits\ from\ hire|folk\ voucher\ benefit\ upon\ onboarding|folk\ voucher\ benefits\ upon\ onboarding|folk\ voucher\ benefit\ after\ onboarding|folk\ voucher\ benefits\ after\ onboarding|folk\ voucher\ benefit\ upon\ acceptance|folk\ voucher\ benefits\ upon\ acceptance|folk\ voucher\ benefit\ on\ acceptance|folk\ voucher\ benefits\ on\ acceptance|a\ folk\ voucher\ benefit\ upon\ hire|the\ folk\ voucher\ benefit\ upon\ hire|folk\-voucher\-benefit\ upon\ hire|folk\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
