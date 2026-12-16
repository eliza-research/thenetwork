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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camogie\ credit\ benefit|camogie\ credit\ benefit\ program|camogie\ credit\ provided\ benefit|camogie\ credit\ allowance\ benefit|camogie\ credit\ stipend\ benefit|camogie\ credit\ coverage\ benefit|camogie\ credit\ perk\ benefit\ program|camogie\ credit\ access\ benefit\ program|camogie\ credit\ benefit\ provided|employee\ camogie\ credit\ benefit|camogie\ credit\ benefit\ program\ provided|camogie\ credit\ benefits|camogie\ credit\ benefit\ included|camogie\ credit\ benefit\ package|includes\ camogie\ credit\ benefit|free\ camogie\ credit\ benefit|camogie\ credit\ benefit\-program|camogie\-credit\ benefit\-program|camogie\ credit\ benefit\ plan|camogie\ credit\ benefit\ offered|camogie\ credit\ benefits\ program|camogie\ credit\-benefit|camogie\-credit\ benefit|camogie\-credit\-benefit|camogie\ credit\-benefit\ program|camogie\ credit\ benefits\ package|employee\ camogie\ credit\ benefits|camogie\ credit\ benefits\ included|camogie\-credit\ benefits|camogie\ credit\ benefits\ plan|camogie\ credit\ benefits\ offered|includes\ camogie\ credit\ benefits|free\ camogie\ credit\ benefits|a\ camogie\ credit\ benefit|the\ camogie\ credit\ benefit|\(camogie\ credit\ benefit\)|camogie\ credit\ benefit\?|camogie\ credit\ benefit:|camogie\ credit\ benefits\ program\ provided|camogie–credit\ benefit|a\ camogie\ credit\ benefits|the\ camogie\ credit\ benefits|free\ camogie\ credit\ benefits\ program|includes\ camogie\ credit\ benefit\ program|free\ camogie\ credit\ benefit\ program|camogie\ credit\ benefit\ available|camogie\ credit\ benefits\ available|employee\ camogie\ credit\ benefits\ program|our\ camogie\ credit\ benefit|with\ camogie\ credit\ benefit|camogie\ credit–benefit|camogie\ credit\ benefit\ for\ employees|camogie\ credit\ benefits\ for\ employees|camogie\ credit\ benefit\ for\ all\ employees|camogie\ credit\ benefit\ for\ staff|camogie\ credit\ benefits\ for\ staff|camogie\ credit\ benefit\ for\ all\ staff|camogie\ credit\ benefits\ for\ all\ staff|camogie—credit\ benefit|camogie\ credit—benefit|camogie—credit\ benefits|camogie\ credit—benefits|camogie–credit\ benefits|camogie\ credit–benefits|camogie\ credit\-benefits|camogie\-credit\-benefits|camogie\ credit\-benefits\ program|camogie\-credit\ benefits\ program|camogie\ credit\ benefits\ for\ all\ employees|camogie\-credit\ benefit\ program|camogie\-credit\ benefit\ plan|camogie\-credit\ benefits\ plan|camogie\ credit\ benefit\ programs|camogie\ credit\ benefits\ programs|camogie\ credit\ benefits\-program|camogie–credit\ benefit\ program|camogie—credit\ benefit\ program|a\ camogie\ credit\ benefit\ program|the\ camogie\ credit\ benefit\ program|a\ camogie\ credit\ benefits\ program|camogie–credit–benefit|camogie–credit–benefits|camogie—credit—benefit|camogie\ credit\ benefit\ for\ team|camogie\ credit\ benefits\ for\ team|camogie\ credit\ benefit\ for\ the\ team|camogie\ credit\ benefits\ for\ the\ team|including\ camogie\ credit\ benefit|including\ camogie\ credit\ benefits|includes\ a\ camogie\ credit\ benefit|includes\ the\ camogie\ credit\ benefit|including\ a\ camogie\ credit\ benefit|including\ the\ camogie\ credit\ benefit|your\ camogie\ credit\ benefit|camogie\ credit\ benefit\ packages|camogie\ credit\ benefit\ plans|camogie\ credit\ benefits\ packages|camogie\ credit\ benefits\ plans|camogie\ credit\ benefit\ for\ everyone|camogie\ credit\ benefits\ for\ everyone|camogie\ credit\ benefit\ for\ members|camogie\ credit\ benefit\ for\ workers|camogie—credit—benefits|camogie\ credit\ benefit\ for\ team\ members|camogie\ credit\ benefits\ for\ team\ members|camogie\ credit\ benefit\ for\ colleagues|camogie\ credit\ benefits\ for\ colleagues|camogie\ credit\ benefit\ for\ teammates|camogie\ credit\ benefits\ for\ teammates|camogie\ credit\ benefits\ for\ workers|camogie\ credit\ benefit\ for\ all\ workers|camogie\ credit\ benefit\ for\ personnel|camogie\ credit\ benefits\ for\ personnel|camogie\ credit\ benefits\ for\ all\ workers|camogie\ credit\ benefit\ for\ all\ teammates|camogie\ credit\ benefit\ for\ all\ personnel|camogie\ credit\ benefits\ for\ all\ members|camogie\ credit\ benefit\ for\ all\ members|camogie\ credit\ benefit\ program\ for\ employees|camogie\ credit\ benefits\ program\ for\ employees|camogie\ credit\ benefit\ plan\ for\ staff|camogie\ credit\ benefits\ plan\ for\ staff|camogie\ credit\ benefit\ program\ for\ staff|camogie\ credit\ benefit\ plan\ for\ employees|camogie\ credit\ benefits\ program\ for\ staff|camogie\ credit\ benefits\ plan\ for\ employees|camogie\ credit\ benefit\ for\ our\ staff|camogie\ credit\ benefits\ for\ our\ staff|camogie\ credit\ benefit\ for\ our\ team|camogie\ credit\ benefits\ for\ our\ team|camogie\ credit\ benefit\ for\ our\ employees|employee\ camogie\ credit\ benefit\ program|employee\ camogie\ credit\ benefit\ plan|employees\ camogie\ credit\ benefit\ program|staff\ camogie\ credit\ benefit\ program|monthly\ camogie\ credit\ benefit|monthly\ camogie\ credit\ benefits|monthly\ camogie\ credit\ benefit\ program|monthly\ camogie\ credit\ benefits\ program|monthly\ camogie\ credit\ benefit\ plan|monthly\ camogie\ credit\ benefits\ plan|free\ camogie\ credit\ benefit\ plan|free\ camogie\ credit\ benefits\ plan|camogie\ credit\ benefit\ plan\ provided|camogie\ credit\ benefits\ plan\ provided|camogie\ credit\ benefit\ package\ provided|our\ camogie\ credit\ benefits|camogie\-credit\ benefit\ for\ staff|camogie\-credit\ benefits\ for\ staff|camogie\-credit\ benefit\ for\ employees|camogie\-credit\ benefit\ for\ team|camogie\-credit\ benefit\ for\ all\ employees|camogie\-credit\ benefit\ for\ all\ staff|camogie\ credit\ benefit\ for\ contractors|camogie\ credit\ benefits\ for\ contractors|camogie\ credit\ benefit\ scheme|camogie\ credit\ benefits\ scheme|a\ camogie\-credit\-benefit|a\ camogie\-credit\ benefit|a\ camogie\ credit\-benefit|the\ camogie\-credit\-benefit|the\ camogie\-credit\ benefits|the\ camogie\ credit\-benefits|the\ camogie\-credit\-benefits|camogie\-credit\ benefits\ programs|camogie\-credit\-benefits\ programs|camogie\ credit\-benefits\ programs|annual\ camogie\ credit\ benefit|annual\ camogie\ credit\ benefits|annual\ camogie\ credit\ benefit\ program|annual\ camogie\ credit\ benefit\ plan|camogie\ credit\ benefit\ for\ interns|camogie\ credit\ benefits\ for\ interns|camogie\ credit\ benefit\ program\ for\ interns|generous\ camogie\ credit\ benefit|generous\ camogie\ credit\ benefits|camogie\ credit\ benefit\ for\ you|camogie\ credit\ benefits\ for\ you|with\ a\ camogie\ credit\ benefit|with\ a\ camogie\ credit\ benefits|camogie\ credit\ benefit\ program\ for\ team|camogie\ credit\ benefits\ program\ for\ team|camogie\ credit\ benefit\ plan\ for\ team|camogie\ credit\ benefits\ plan\ for\ team|camogie\ credit\ benefit\ program\ for\ the\ team|camogie\ credit\ benefit\ plan\ for\ the\ team|camogie\ credit\ benefit\ program\ for\ our\ team|camogie\ credit\ benefit\ plan\ for\ our\ team|camogie\ credit\ benefit\ package\ for\ team|camogie\ credit\ benefits\ package\ for\ team|camogie\ credit\ benefit\ programs\ for\ team|camogie\ credit\ benefit\ plans\ for\ team|camogie\ credit\ benefit\ for\ new\ hires|camogie\ credit\ benefits\ for\ new\ hires|camogie\ credit\ benefit\ program\ for\ new\ hires|quarterly\ camogie\ credit\ benefit|quarterly\ camogie\ credit\ benefits|quarterly\ camogie\ credit\ benefit\ program|quarterly\ camogie\ credit\ benefit\ plan|camogie\ credits\ benefit|camogie\ credits\ benefits|camogie\ credit\ benefit\ monthly|camogie\ credit\ benefits\ monthly|wellness\ camogie\ credit\ benefit|camogie\ credit\ benefit\.\.\.|camogie\ credit\ benefit\ program\ for\ all\ employees|camogie\ credit\ benefit\ plan\ for\ all\ staff|camogie\ credit\ benefit\ package\ for\ employees|camogie\ credit\ benefit\ program\ for\ contractors|camogie\ credit\ benefit\ scheme\ for\ employees|camogie\ credit\ benefit\ for\ all\ team\ members|camogie\ credit\ benefit\ available\ for\ employees|camogie\ credit\ benefit\ included\ for\ staff|camogie\ credit\ benefit\ stipend|camogie\ credit\ benefit\ of\ \$100|camogie\ credit\ benefits\ program\ for\ all\ employees|camogie\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ camogie\ credit\ benefit|free\ monthly\ camogie\ credit\ benefits|monthly\ free\ camogie\ credit\ benefit|free\ weekly\ camogie\ credit\ benefit|free\ annual\ camogie\ credit\ benefit|free\ quarterly\ camogie\ credit\ benefit|weekly\ camogie\ credit\ benefit|weekly\ camogie\ credit\ benefits|daily\ camogie\ credit\ benefit|daily\ camogie\ credit\ benefits|generous\ camogie\ credit\ benefit\ program|generous\ camogie\ credit\ benefits\ program|generous\ camogie\ credit\ benefit\ plan|generous\ camogie\ credit\ benefit\ package|monthly\ camogie\ credit\ benefit\ package|monthly\ camogie\ credit\ benefits\ package|annual\ camogie\ credit\ benefit\ package|quarterly\ camogie\ credit\ benefit\ package|weekly\ camogie\ credit\ benefit\ package|monthly\ camogie\ credit\ stipend\ benefit|camogie\ credit\ benefit\ entitlement|camogie\ credit\ benefits\ entitlement|camogie\ credit\ benefit\ offer|camogie\ credit\ benefits\ offer|camogie\ credit\ benefit\ perk|camogie\ credit\ benefits\ perk|camogie\ credit\ benefit\ available\ for\ staff|camogie\ credit\ benefit\ \(included\)|camogie\ credit\ benefits\ \(included\)|free\ camogie\ credit\ benefit\ for\ staff|free\ camogie\ credit\ benefits\ for\ staff|free\ camogie\ credit\ benefit\ for\ employees|free\ camogie\ credit\ benefits\ for\ employees|free\ camogie\ credit\ benefit\ for\ team|free\ camogie\ credit\ benefit\ for\ all\ staff|free\ camogie\ credit\ benefit\ for\ our\ staff|free\ camogie\ credit\ benefit\ for\ our\ team|our\ camogie\ credit\ benefit\ program|our\ camogie\ credit\ benefits\ program|our\ camogie\ credit\ benefit\ plan|our\ camogie\ credit\ benefits\ plan|our\ camogie\ credit\ benefit\ package|our\ camogie\ credit\ benefits\ package|your\ camogie\ credit\ benefit\ program|your\ camogie\ credit\ benefit\ plan|camogie\ credit\ benefit\ for\ remote\ staff|camogie\ credit\ benefits\ for\ remote\ staff|camogie\ credit\ benefit\ for\ remote\ employees|camogie\ credit\ benefits\ for\ remote\ employees|camogie\ credit\ benefit\ for\ remote\ team|camogie\ credit\ benefit\ for\ remote\ workers|camogie\ credit\ benefit\ for\ remote\ team\ members|remote\ camogie\ credit\ benefit|remote\ camogie\ credit\ benefits|remote\ camogie\ credit\ benefit\ program|camogie\ credit\ benefit\ for\ hybrid\ staff|camogie\ credit\ benefit\ for\ hybrid\ employees|hybrid\ camogie\ credit\ benefit|camogie\ credit\ benefit\ for\ on\-site\ staff|staff\ camogie\ credit\ benefit|staff\ camogie\ credit\ benefits|camogie\ credit\ benefit\ schemes|camogie\ credit\ benefits\ schemes|camogie\ credit\ benefit\ of\ \$50|camogie\ credit\ benefits\ of\ \$50|camogie\ credit\ benefit\ of\ \$25|camogie\ credit\ benefit\ of\ \$200|monthly\ free\ camogie\ credit\ benefits|free\ monthly\ camogie\ credit\ benefit\ program|with\ camogie\ credit\ benefits|with\ the\ camogie\ credit\ benefit|with\ the\ camogie\ credit\ benefits|our\ camogie\ credit\ benefit\ for\ staff|our\ camogie\ credit\ benefits\ for\ staff|our\ camogie\ credit\ benefit\ for\ employees|our\ camogie\ credit\ benefit\ for\ team|your\ camogie\ credit\ benefit\ for\ staff|camogie\ credit\ benefits\ provided|camogie\ credit\ benefit\ provided\ for\ staff|weekly\ camogie\ credit\ benefit\ program|weekly\ camogie\ credit\ benefits\ program|weekly\ camogie\ credit\ benefit\ plan|daily\ camogie\ credit\ benefit\ program|camogie\ credit\ benefit\ for\ part\-timers|camogie\ credit\ benefits\ for\ part\-timers|camogie\ credit\ benefit\ for\ part\-time\ staff|camogie\ credit\ benefit\ for\ full\-time\ staff|complimentary\ camogie\ credit\ benefit|complimentary\ camogie\ credit\ benefits|camogie\ credit\ benefit\ for\ vendors|camogie\ credit\ benefits\ for\ vendors|camogie\ credit\ benefit\ onsite|camogie\ credit\ benefits\ onsite|camogie\ credit\ benefit\ on\-site|camogie\ credit\ benefit\ for\ seasonal\ staff|camogie\ credit\ benefits\ for\ seasonal\ staff|camogie\ credit\ benefit\ for\ temporary\ staff|camogie\ credit\ benefits\ for\ temporary\ staff|camogie\ credit\ benefit\ for\ contract\ staff|camogie\ credit\ benefits\ for\ contract\ staff|camogie\ credit\ benefits\ for\ on\-site\ staff|camogie\ credit\ benefits\ for\ on\-site\ employees|camogie\ credit\ benefits\ for\ hybrid\ staff|camogie\ credit\ benefits\ for\ hybrid\ employees|camogie\ credit\ benefit\ for\ hybrid\ team|camogie\ credit\ benefits\ for\ hybrid\ team|camogie\ credit\ benefits\ for\ remote\ workers|camogie\ credit\ benefit\ for\ on\-site\ team|camogie\ credit\ benefits\ for\ on\-site\ team|camogie\ credit\ benefit\ for\ on\-site\ workers|camogie\ credit\ benefits\ for\ on\-site\ workers|camogie\ credit\ benefit\ included\ for\ everyone|camogie\ credit\ benefits\ included\ for\ everyone|camogie\ credit\ benefit\ \(free\)|camogie\ credit\ benefits\ \(free\)|camogie\ credit\ benefit\ for\ seasonal\ employees|camogie\ credit\ benefit\ for\ temporary\ employees|seasonal\ camogie\ credit\ benefit|temporary\ camogie\ credit\ benefit|camogie\ credit\ benefit\ for\ seasonal\ workers|camogie\ credit\ benefits\ for\ seasonal\ workers|camogie\ credit\ benefit\ for\ contract\ workers|camogie\ credit\ benefits\ for\ contract\ workers|camogie\ credit\ benefit\ for\ hybrid\ workers|camogie\ credit\ benefits\ for\ hybrid\ workers|camogie\ credit\ benefit\ options|camogie\ credit\ benefits\ options|camogie\ credit\ benefit\ option|camogie\ credit\ benefit\ for\ volunteers|camogie\ credit\ benefits\ for\ volunteers|camogie\ credit\ benefits\?|camogie\ credit\ benefits:|camogie\ credit\ benefits\.|camogie\ credit\ benefits!|camogie\ credit\ benefits\)|camogie\ credit\ benefit\ included\ for\ all|employees\ camogie\ credit\ benefit|employees\ camogie\ credit\ benefits|a\ camogie\ credit\ benefit\ for\ employees|a\ camogie\ credit\ benefit\ for\ staff|the\ camogie\ credit\ benefit\ for\ employees|the\ camogie\ credit\ benefit\ for\ staff|camogie\ credit\ benefit\ for\ the\ whole\ team|camogie\ credit\ benefits\ for\ the\ whole\ team|camogie\ credit\ benefit\ for\ everybody|camogie\ credit\ benefits\ for\ everybody|paid\ camogie\ credit\ benefit|paid\ camogie\ credit\ benefits|camogie\ credit\ benefit\ reimbursement|camogie\ credit\ benefits\ reimbursement|camogie\ credit\ benefit\ for\ new\ staff|camogie\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ camogie\ credit\ benefit|includes\ generous\ camogie\ credit\ benefit|camogie\ credit\ benefit\ for\ new\ employees|camogie\ credit\ benefits\ for\ new\ employees|camogie\ credit\ benefit\ for\ all|camogie\ credit\ benefits\ for\ all|camogie\ credit\ benefit\ for\ the\ staff|camogie\ credit\ benefits\ for\ the\ staff|camogie\ credit\ benefit\ for\ the\ employees|camogie\ credit\ benefits\ for\ the\ employees|camogie\ credit\ benefit\ for\ people|camogie\ credit\ benefits\ for\ people|camogie\ credit\ benefit\ for\ the\ office|camogie\ credit\ benefits\ for\ the\ office|offers\ camogie\ credit\ benefit|offers\ camogie\ credit\ benefits|camogie\ credit\ benefit\ at\ no\ cost|camogie\ credit\ benefits\ at\ no\ cost|camogie\ credit\ benefit\ annually|camogie\ credit\ benefits\ annually|camogie\ credit\ benefit\ yearly|camogie\ credit\ benefits\ yearly|camogie\ credit\ benefit\ for\ staff\ members|camogie\ credit\ benefits\ for\ staff\ members|camogie\ credit\ benefit\ of\ \$75|camogie\ credit\ benefit\ of\ \$150|camogie\ credit\ benefit\ of\ \$1000|yearly\ camogie\ credit\ benefit|yearly\ camogie\ credit\ benefits|we\ offer\ a\ camogie\ credit\ benefit|we\ offer\ camogie\ credit\ benefit|camogie\ credit\ benefit\ applies|camogie\ credit\ benefits\ apply|camogie\ credit\ benefit\ eligibility|camogie\ credit\ benefits\ eligibility|camogie\ credit\ benefit\ for\ freelancers|camogie\ credit\ benefits\ for\ freelancers|camogie\ credit\ benefit\ for\ gig\ workers|camogie\ credit\ benefit\ for\ shift\ workers|camogie\ credit\ benefit\ for\ night\ staff|camogie\ credit\ benefit\ for\ weekend\ staff|camogie\ credit\ benefit\ for\ hourly\ staff|camogie\ credit\ benefit\ for\ managers|camogie\ credit\ benefit\ for\ directors|camogie\ credit\ benefit\ for\ drivers|camogie\ credit\ benefit\ for\ nurses|camogie\ credit\ benefit\ for\ trainees|camogie\ credit\ benefit\ for\ part\-time\ workers|camogie\ credit\ benefits\ for\ part\-time\ workers|camogie\ credit\ benefit\ for\ full\-time\ workers|camogie\ credit\ benefits\ for\ full\-time\ workers|camogie\ credit\ benefit\ for\ our\ contractors|camogie\ credit\ benefits\ for\ our\ contractors|camogie\ credit\ benefit\ of\ \$250|camogie\ credit\ benefit\ of\ \$300|camogie\ credit\ benefit\ worth\ \$100|camogie\ credit\ benefit\ worth\ \$500|camogie\ credit\ benefit\ up\ to\ \$100|camogie\ credit\ benefits\ up\ to\ \$100|camogie\ credit\ benefit\ \(monthly\)|camogie\ credit\ benefits\ \(monthly\)|camogie\ credit\ benefit\ \(remote\)|camogie\ credit\ benefit\ \(for\ employees\)|camogie\ credit\ benefit\ subsidy|camogie\ credit\ benefit\ discount|camogie\ credit\ benefit\ voucher|subsidized\ camogie\ credit\ benefit|subsidized\ camogie\ credit\ benefits|company\ camogie\ credit\ benefit|company\ camogie\ credit\ benefits|camogie\ credit\ benefit\ –\ program|camogie\ credit\ benefit\ –\ included|camogie\ credit\ benefit!!|camogie\ credit\ benefits!!|camogie\ credit\ benefit!\?|camogie\ credit\ benefit\ for\ students|camogie\ credit\ benefits\ for\ students|camogie\ credit\ benefit\ for\ learners|camogie\ credit\ benefits\ for\ learners|camogie\ credit\ benefit\ for\ pupils|camogie\ credit\ benefit\ for\ teachers|camogie\ credit\ benefit\ for\ parents|camogie\ credit\ benefit\ for\ graduates|camogie\ credit\ benefit\ for\ alumni|camogie\ credit\ benefit\ for\ a\ student|student\ camogie\ credit\ benefit|student\ camogie\ credit\ benefits|camogie\ credit\ benefit\ credit|camogie\ credit\ benefits\ credit|camogie\ credit\ benefit\ credits|camogie\ credit\ benefit\ worth\ \$250|camogie\ credit\ benefits\ worth\ \$250|camogie\ credit\ benefit\ worth\ \$50|camogie\ credit\ benefit\ worth\ \$200|camogie\ credit\ benefit\ worth\ \$75|camogie\ credit\ benefit\ worth\ \$150|camogie\ credit\ benefit\ of\ \$500|camogie\ credit\ benefits\ of\ \$500|camogie\ credit\ benefit\ up\ to\ \$250|camogie\ credit\ benefits\ up\ to\ \$250|camogie\ credit\ benefit\ allowance|camogie\ credit\ benefits\ allowance|camogie\ credit\ benefit\ cashback|camogie\ credit\ benefit\ rebate|camogie\ credit\ benefit\ refund|camogie\ credit\ benefit\-programs|camogie\ credit\ benefits\-programs|camogie\ credit\ benefit\-plans|camogie\ credit\ benefit\-packages|camogie\ credit\ benefit–program|camogie\ credit\ benefit–programs|camogie\ credit\ benefit–plan|camogie\ credit\ benefit–plans|camogie\ credit\ benefit–package|camogie\ credit\ benefit–packages|camogie\ credit\ benefits–program|camogie\ credit\ benefits–programs|camogie\ credit\ benefit—program|camogie\ credit\ benefit—programs|camogie\ credit\ benefit—plan|camogie\ credit\ benefit—package|camogie\ credit\ benefit\ \(staff\)|camogie\ credit\ benefits\ \(staff\)|camogie\ credit\ benefit\ \(employees\)|camogie\ credit\ benefit\ \(team\)|camogie\ credit\ benefit\ \(all\ staff\)|camogie\ credit\ benefit\ \(everyone\)|camogie\ credit\ benefit\ \(for\ staff\)|no\ camogie\ credit\ benefit|no\ camogie\ credit\ benefits|camogie\ credit\ benefit\ policy|camogie\ credit\ benefits\ policy|camogie\ credit\ benefit\ policies|camogie\ credit\ benefits–plan|camogie\ credit\ benefits–plans|camogie\ credit\ benefits–package|camogie\ credit\ benefits–packages|camogie\ credit\ benefits—program|camogie\ credit\ benefits—programs|camogie\ credit\ benefits—plan|camogie\ credit\ benefits—plans|camogie\ credit\ benefits—package|camogie\ credit\ benefits—packages|camogie\ credit\ benefit—plans|camogie\ credit\ benefit—packages|camogie\ credit\ benefit\-perk|camogie\ credit\ benefit\-perks|camogie\ credit\ benefits\-perk|camogie\ credit\ benefit\-scheme|camogie\ credit\ benefit\-schemes|camogie\ credit\ benefit\-option|camogie\ credit\ benefit\-options|camogie\ credit\ benefit\-policy|camogie\ credit\ benefit\-policies|camogie\ credit\ benefit\-entitlement|camogie\ credit\ benefit\-reimbursement|camogie\ credit\ benefit\-stipend|camogie\ credit\ benefit\-allowance|a\ camogie\ credit\ benefit\ plan|a\ camogie\ credit\ benefit\ plans|a\ camogie\ credit\ benefit\ package|a\ camogie\ credit\ benefit\ packages|a\ camogie\ credit\ benefits\ plan|a\ camogie\ credit\ benefits\ package|a\ camogie\ credit\ benefit\ perk|a\ camogie\ credit\ benefit\ scheme|a\ camogie\ credit\ benefit\ policy|the\ camogie\ credit\ benefit\ plan|the\ camogie\ credit\ benefit\ package|the\ camogie\ credit\ benefits\ plan|the\ camogie\ credit\ benefits\ package|the\ camogie\ credit\ benefit\ perk|the\ camogie\ credit\ benefit\ scheme|camogie\ credit\ benefit\ today|camogie\ credit\ benefits\ today|camogie\ credit\ benefit\ now|camogie\ credit\ benefits\ now|camogie\ credit\ benefit\ plan\ today|camogie\ credit\ benefit\ program\ today|camogie\ credit\ benefit\ of\ \$400|camogie\ credit\ benefits\ of\ \$400|camogie\ credit\ benefit\ worth\ \$400|camogie\ credit\ benefits\ worth\ \$400|camogie\ credit\ benefit\ up\ to\ \$400|camogie\ credit\ benefits\ up\ to\ \$400|camogie\ credit\ benefit\ of\ \$600|camogie\ credit\ benefits\ of\ \$600|camogie\ credit\ benefit\ worth\ \$600|camogie\ credit\ benefits\ worth\ \$600|camogie\ credit\ benefit\ up\ to\ \$600|camogie\ credit\ benefits\ up\ to\ \$600|camogie\ credit\ benefit\ of\ \$800|camogie\ credit\ benefits\ of\ \$800|camogie\ credit\ benefit\ worth\ \$800|camogie\ credit\ benefits\ worth\ \$800|camogie\ credit\ benefit\ up\ to\ \$800|camogie\ credit\ benefits\ up\ to\ \$800|camogie\ credit\ benefit\ for\ dads|camogie\ credit\ benefits\ for\ dads|camogie\ credit\ benefit\ for\ fathers|camogie\ credit\ benefits\ for\ fathers|camogie\ credit\ benefits\ for\ parents|camogie\ credit\ benefit\ for\ crew|camogie\ credit\ benefits\ for\ crew|camogie\ credit\ benefit\ for\ aides|camogie\ credit\ benefits\ for\ aides|camogie\ credit\ benefit\ for\ temps|camogie\ credit\ benefits\ for\ temps|camogie\ credit\ benefit\ for\ helpers|camogie\ credit\ benefits\ for\ helpers|camogie\ credit\ benefit\ for\ apprentices|camogie\ credit\ benefits\ for\ apprentices|camogie\ credit\ benefit\ for\ applicants|camogie\ credit\ benefits\ for\ applicants|camogie\ credit\ benefit\ for\ candidates|camogie\ credit\ benefits\ for\ candidates|camogie\ credit\ benefit\ for\ executives|camogie\ credit\ benefits\ for\ executives|camogie\ credit\ benefit\ bonus|camogie\ credit\ benefits\ bonus|camogie\ credit\ benefit\ grant|camogie\ credit\ benefits\ grant|camogie\ credit\ benefit\ points|camogie\ credit\ benefits\ points|camogie\ credit\ benefit\ reward|camogie\ credit\ benefits\ reward|camogie\ credit\ benefit\ coverage|camogie\ credit\ benefits\ coverage|camogie\ credit\ benefit\ fund|camogie\ credit\ benefits\ fund|camogie\ credit\ benefit\ support|camogie\ credit\ benefits\ support|additional\ camogie\ credit\ benefit|additional\ camogie\ credit\ benefits|extra\ camogie\ credit\ benefit|extra\ camogie\ credit\ benefits|camogie\ credit\ benefit\ \$400|camogie\ credit\ benefits\ \$400|camogie\ credit\ benefit\ \$600|camogie\ credit\ benefits\ \$600|camogie\ credit\ benefit\ \$800|camogie\ credit\ benefits\ \$800|camogie\ credit\ benefit\ \$900|camogie\ credit\ benefits\ \$900|camogie\ credit\ benefit\ of\ \$900|camogie\ credit\ benefits\ of\ \$900|camogie\ credit\ benefit\ worth\ \$900|camogie\ credit\ benefits\ worth\ \$900|camogie\ credit\ benefit\ up\ to\ \$900|camogie\ credit\ benefits\ up\ to\ \$900|camogie\ credit\ benefit\ for\ moms|camogie\ credit\ benefits\ for\ moms|camogie\ credit\ benefit\ for\ mothers|camogie\ credit\ benefits\ for\ mothers|camogie\ credit\ benefit\ for\ kids|camogie\ credit\ benefits\ for\ kids|camogie\ credit\ benefit\ for\ children|camogie\ credit\ benefits\ for\ children|camogie\ credit\ benefit\ for\ seniors|camogie\ credit\ benefits\ for\ seniors|camogie\ credit\ benefit\ for\ retirees|camogie\ credit\ benefits\ for\ retirees|camogie\ credit\ benefit\ for\ veterans|camogie\ credit\ benefits\ for\ veterans|camogie\ credit\ benefit\ for\ spouses|camogie\ credit\ benefits\ for\ spouses|camogie\ credit\ benefit\ for\ partners|camogie\ credit\ benefits\ for\ partners|camogie\ credit\ benefit\ for\ families|camogie\ credit\ benefits\ for\ families|camogie\ credit\ benefit\ for\ dependents|camogie\ credit\ benefits\ for\ dependents|camogie\ credit\ benefit\ card|camogie\ credit\ benefits\ card|camogie\ credit\ benefit\ pass|camogie\ credit\ benefits\ pass|camogie\ credit\ benefit\ access|camogie\ credit\ benefits\ access|camogie\ credit\ benefit\ entry|camogie\ credit\ benefits\ entry|camogie\ credit\ benefit\ \$1000|camogie\ credit\ benefits\ \$1000|camogie\ credit\ benefit\ worth\ \$1000|camogie\ credit\ benefits\ worth\ \$1000|camogie\ credit\ benefit\ up\ to\ \$1000|camogie\ credit\ benefits\ up\ to\ \$1000|camogie\ credit\ benefit\ \$125|camogie\ credit\ benefits\ \$125|camogie\ credit\ benefit\ \$175|camogie\ credit\ benefits\ \$175|camogie\ credit\ benefit\ for\ grandparents|camogie\ credit\ benefits\ for\ grandparents|camogie\ credit\ benefit\ for\ toddlers|camogie\ credit\ benefits\ for\ toddlers|camogie\ credit\ benefit\ for\ infants|camogie\ credit\ benefits\ for\ infants|camogie\ credit\ benefit\ for\ babies|camogie\ credit\ benefits\ for\ babies|camogie\ credit\ benefit\ for\ teens|camogie\ credit\ benefits\ for\ teens|camogie\ credit\ benefit\ for\ teenagers|camogie\ credit\ benefits\ for\ teenagers|camogie\ credit\ benefit\ for\ adults|camogie\ credit\ benefits\ for\ adults|camogie\ credit\ benefit\ for\ women|camogie\ credit\ benefits\ for\ women|camogie\ credit\ benefit\ for\ men|camogie\ credit\ benefits\ for\ men|camogie\ credit\ benefit\ for\ girls|camogie\ credit\ benefits\ for\ girls|camogie\ credit\ benefit\ for\ boys|camogie\ credit\ benefits\ for\ boys|camogie\ credit\ benefit\ ticket|camogie\ credit\ benefits\ ticket|camogie\ credit\ benefits\ voucher|camogie\ credit\ benefit\ membership|camogie\ credit\ benefits\ membership|camogie\ credit\ benefit\ subscription|camogie\ credit\ benefits\ subscription|camogie\ credit\ benefit\ \$1500|camogie\ credit\ benefits\ \$1500|camogie\ credit\ benefit\ worth\ \$1500|camogie\ credit\ benefits\ worth\ \$1500|camogie\ credit\ benefit\ up\ to\ \$1500|camogie\ credit\ benefits\ up\ to\ \$1500|camogie\ credit\ benefit\ \$225|camogie\ credit\ benefits\ \$225|camogie\ credit\ benefit\ \$275|camogie\ credit\ benefits\ \$275|camogie\ credit\ benefit\ is\ included|camogie\ credit\ benefits\ are\ included|camogie\ credit\ benefit\ is\ provided|camogie\ credit\ benefits\ are\ provided|camogie\ credit\ benefit\ \-\ included|camogie\ credit\ benefits\ \-\ included|camogie\ credit\ benefit\ \-\ provided|camogie\ credit\ benefits\ \-\ provided|a\ monthly\ camogie\ credit\ benefit|a\ monthly\ camogie\ credit\ benefits|the\ monthly\ camogie\ credit\ benefit|camogie\ credit\ benefit\ per\ month|camogie\ credit\ benefits\ per\ month|camogie\ credit\ benefit\ per\ year|camogie\ credit\ benefits\ per\ year|camogie\ credit\ benefit\ \(worth\ \$100\)|camogie\ credit\ benefits\ \(worth\ \$100\)|camogie\ credit\ benefit\ \&\ more|camogie\ credit\ benefits\ \&\ more|camogie\ credit\ benefit\ from\ day\ one|camogie\ credit\ benefits\ from\ day\ one|camogie\ credit\ benefit\ for\ every\ employee|camogie\ credit\ benefits\ for\ every\ employee|camogie\ credit\ benefit\ for\ each\ employee|camogie\ credit\ benefits\ for\ each\ employee|camogie\ credit\ benefit\ for\ every\ worker|camogie\ credit\ benefits\ for\ every\ worker|camogie\ credit\ benefit\ for\ each\ worker|camogie\ credit\ benefits\ for\ each\ worker|camogie\ credit\ benefit\ for\ employee|camogie\ credit\ benefits\ for\ employee|camogie\ credit\ benefit\ for\ worker|camogie\ credit\ benefits\ for\ worker|camogie\ credit\ benefit\ for\ all\ the\ staff|camogie\ credit\ benefits\ for\ all\ the\ staff|camogie\ credit\ benefit\ for\ all\ the\ employees|camogie\ credit\ benefits\ for\ all\ the\ employees|camogie\ credit\ benefit\ perks|camogie\ credit\ benefits\ perks|camogie\ credit\ benefit\ weekly|camogie\ credit\ benefits\ weekly|camogie\ credit\ benefit\ \$700|camogie\ credit\ benefits\ \$700|camogie\ credit\ benefit\ \$500|camogie\ credit\ benefits\ \$500|camogie\ credit\ benefit\ worth\ \$950|camogie\ credit\ benefits\ worth\ \$950|camogie\ credit\ benefit\ worth\ \$700|camogie\ credit\ benefits\ worth\ \$700|camogie\ credit\ benefit\ up\ to\ \$700|camogie\ credit\ benefits\ up\ to\ \$700|camogie\ credit\ benefit\ for\ sons|camogie\ credit\ benefits\ for\ sons|camogie\ credit\ benefit\ for\ daughters|camogie\ credit\ benefits\ for\ daughters|camogie\ credit\ benefit\ for\ siblings|camogie\ credit\ benefits\ for\ siblings|camogie\ credit\ benefit\ for\ brothers|camogie\ credit\ benefits\ for\ brothers|camogie\ credit\ benefit\ for\ sisters|camogie\ credit\ benefits\ for\ sisters|camogie\ credit\ benefit\ for\ husbands|camogie\ credit\ benefits\ for\ husbands|camogie\ credit\ benefit\ for\ wives|camogie\ credit\ benefits\ for\ wives|camogie\ credit\ benefit\ for\ grandchildren|camogie\ credit\ benefits\ for\ grandchildren|camogie\ credit\ benefit\ for\ nieces|camogie\ credit\ benefits\ for\ nieces|camogie\ credit\ benefit\ for\ nephews|camogie\ credit\ benefits\ for\ nephews|camogie\ credit\ benefit\ for\ uncles|camogie\ credit\ benefits\ for\ uncles|camogie\ credit\ benefit\ for\ aunts|camogie\ credit\ benefits\ for\ aunts|camogie\ credit\ benefit\ for\ cousins|camogie\ credit\ benefits\ for\ cousins|camogie\ credit\ benefit\ wallet|camogie\ credit\ benefits\ wallet|camogie\ credit\ benefit\ gift|camogie\ credit\ benefits\ gift|camogie\ credit\ benefit\ coupon|camogie\ credit\ benefits\ coupon|camogie\ credit\ benefit\ deal|camogie\ credit\ benefits\ deal|camogie\ credit\ benefit\ credit\ card|camogie\ credit\ benefits\ credit\ card|camogie\ credit\ benefit\ gift\ card|camogie\ credit\ benefits\ gift\ card|camogie\ credit\ benefit\ \$2000|camogie\ credit\ benefits\ \$2000|camogie\ credit\ benefit\ worth\ \$2000|camogie\ credit\ benefits\ worth\ \$2000|camogie\ credit\ benefit\ up\ to\ \$2000|camogie\ credit\ benefits\ up\ to\ \$2000|camogie\ credit\ benefit\ \$325|camogie\ credit\ benefits\ \$325|camogie\ credit\ benefit\ \$375|camogie\ credit\ benefits\ \$375|camogie\ credit\ benefit…|camogie\ credit\ benefits…|camogie\ credit\ benefit\ …|camogie\ credit\ benefits\ …|camogie\ credit\ benefit\-|camogie\ credit\ benefits\-|camogie\ credit\ benefit\ \-|camogie\ credit\ benefits\ \-|camogie\ credit\ benefit–|camogie\ credit\ benefits–|camogie\ credit\ benefit—|camogie\ credit\ benefits—|camogie\ credit\ benefit\ wallet\ for\ employees|camogie\ credit\ benefits\ wallet\ for\ employees|camogie\ credit\ benefit\ wallet\ for\ staff|camogie\ credit\ benefits\ wallet\ for\ staff|camogie\ credit\ benefit\ for\ in\-laws|camogie\ credit\ benefits\ for\ in\-laws|camogie\ credit\ benefit\ for\ stepchildren|camogie\ credit\ benefits\ for\ stepchildren|camogie\ credit\ benefit\ for\ stepkids|camogie\ credit\ benefits\ for\ stepkids|camogie\ credit\ benefit\ for\ foster\ children|camogie\ credit\ benefits\ for\ foster\ children|camogie\ credit\ benefit\ for\ adopted\ children|camogie\ credit\ benefits\ for\ adopted\ children|camogie\ credit\ benefit\ for\ godchildren|camogie\ credit\ benefits\ for\ godchildren|camogie\ credit\ benefit\ for\ grandsons|camogie\ credit\ benefits\ for\ grandsons|camogie\ credit\ benefit\ for\ granddaughters|camogie\ credit\ benefits\ for\ granddaughters|camogie\ credit\ benefit\ for\ great\-grandchildren|camogie\ credit\ benefits\ for\ great\-grandchildren|camogie\ credit\ benefit\ for\ parents\-in\-law|camogie\ credit\ benefits\ for\ parents\-in\-law|camogie\ credit\ benefit\ for\ mothers\-in\-law|camogie\ credit\ benefits\ for\ mothers\-in\-law|camogie\ credit\ benefit\ for\ fathers\-in\-law|camogie\ credit\ benefits\ for\ fathers\-in\-law|camogie\ credit\ benefit\ for\ sisters\-in\-law|camogie\ credit\ benefits\ for\ sisters\-in\-law|camogie\ credit\ benefit\ for\ brothers\-in\-law|camogie\ credit\ benefits\ for\ brothers\-in\-law|camogie\ credit\ benefit\ check|camogie\ credit\ benefits\ check|camogie\ credit\ benefit\ payout|camogie\ credit\ benefits\ payout|camogie\ credit\ benefit\ app|camogie\ credit\ benefits\ app|camogie\ credit\ benefit\ portal|camogie\ credit\ benefits\ portal|camogie\ credit\ benefit\ account|camogie\ credit\ benefits\ account|camogie\ credit\ benefit\ balance|camogie\ credit\ benefits\ balance|camogie\ credit\ benefit\ \$2500|camogie\ credit\ benefits\ \$2500|camogie\ credit\ benefit\ worth\ \$2500|camogie\ credit\ benefits\ worth\ \$2500|camogie\ credit\ benefit\ up\ to\ \$2500|camogie\ credit\ benefits\ up\ to\ \$2500|camogie\ credit\ benefit\ \$100|camogie\ credit\ benefits\ \$100|camogie\ credit\ benefit\ \$425|camogie\ credit\ benefits\ \$425|camogie\ credit\ benefit\ \$475|camogie\ credit\ benefits\ \$475|camogie\ credit\ benefit\ each\ month|camogie\ credit\ benefits\ each\ month|camogie\ credit\ benefit\ every\ month|camogie\ credit\ benefits\ every\ month|camogie\ credit\ benefit\ each\ year|camogie\ credit\ benefits\ each\ year|camogie\ credit\ benefit\ every\ year|camogie\ credit\ benefits\ every\ year|camogie\ credit\ benefit\ each\ week|camogie\ credit\ benefits\ each\ week|camogie\ credit\ benefit\ every\ week|camogie\ credit\ benefits\ every\ week|camogie\ credit\ benefit\ each\ day|camogie\ credit\ benefits\ each\ day|camogie\ credit\ benefit\ every\ day|camogie\ credit\ benefits\ every\ day|camogie\ credit\ benefit\ per\ week|camogie\ credit\ benefits\ per\ week|camogie\ credit\ benefit\ per\ day|camogie\ credit\ benefits\ per\ day|camogie\ credit\ benefit;|camogie\ credit\ benefits;|camogie\ credit\ benefit,|camogie\ credit\ benefits,|camogie\ credit\ benefit\ check\ for\ employees|camogie\ credit\ benefits\ check\ for\ employees|camogie\ credit\ benefit\ account\ for\ staff|camogie\ credit\ benefits\ account\ for\ staff|free\ camogie\ credit\ benefits\ for\ all\ staff|free\ camogie\ credit\ benefit\ for\ all\ employees|free\ camogie\ credit\ benefits\ for\ all\ employees|free\ camogie\ credit\ benefits\ for\ team|free\ camogie\ credit\ benefit\ for\ volunteers|free\ camogie\ credit\ benefits\ for\ volunteers|free\ camogie\ credit\ benefit\ for\ workers|free\ camogie\ credit\ benefits\ for\ workers|free\ camogie\ credit\ benefit\ for\ everyone|free\ camogie\ credit\ benefits\ for\ everyone|free\ camogie\ credit\ benefit\ for\ team\ members|free\ camogie\ credit\ benefits\ for\ team\ members|free\ camogie\ credit\ benefit\ for\ colleagues|free\ camogie\ credit\ benefits\ for\ colleagues|includes\ camogie\ credit\ benefit\ for\ staff|includes\ camogie\ credit\ benefits\ for\ staff|includes\ camogie\ credit\ benefit\ for\ employees|includes\ camogie\ credit\ benefits\ for\ employees|includes\ camogie\ credit\ benefit\ for\ all\ staff|includes\ camogie\ credit\ benefits\ for\ all\ staff|includes\ camogie\ credit\ benefit\ for\ all\ employees|includes\ camogie\ credit\ benefits\ for\ all\ employees|includes\ camogie\ credit\ benefit\ for\ team|includes\ camogie\ credit\ benefits\ for\ team|includes\ camogie\ credit\ benefit\ for\ volunteers|includes\ camogie\ credit\ benefits\ for\ volunteers|includes\ camogie\ credit\ benefit\ for\ workers|includes\ camogie\ credit\ benefits\ for\ workers|includes\ camogie\ credit\ benefit\ for\ everyone|includes\ camogie\ credit\ benefits\ for\ everyone|includes\ camogie\ credit\ benefit\ for\ team\ members|includes\ camogie\ credit\ benefits\ for\ team\ members|includes\ camogie\ credit\ benefit\ for\ colleagues|includes\ camogie\ credit\ benefits\ for\ colleagues|with\ camogie\ credit\ benefit\ for\ staff|with\ camogie\ credit\ benefits\ for\ staff|with\ camogie\ credit\ benefit\ for\ employees|with\ camogie\ credit\ benefits\ for\ employees|with\ camogie\ credit\ benefit\ for\ all\ staff|with\ camogie\ credit\ benefits\ for\ all\ staff|with\ camogie\ credit\ benefit\ for\ all\ employees|with\ camogie\ credit\ benefits\ for\ all\ employees|with\ camogie\ credit\ benefit\ for\ team|with\ camogie\ credit\ benefits\ for\ team|with\ camogie\ credit\ benefit\ for\ volunteers|with\ camogie\ credit\ benefits\ for\ volunteers|with\ camogie\ credit\ benefit\ for\ workers|with\ camogie\ credit\ benefits\ for\ workers|with\ camogie\ credit\ benefit\ for\ everyone|with\ camogie\ credit\ benefits\ for\ everyone|with\ camogie\ credit\ benefit\ for\ team\ members|with\ camogie\ credit\ benefits\ for\ team\ members|with\ camogie\ credit\ benefit\ for\ colleagues|with\ camogie\ credit\ benefits\ for\ colleagues|our\ camogie\ credit\ benefits\ for\ employees|our\ camogie\ credit\ benefit\ for\ all\ staff|our\ camogie\ credit\ benefits\ for\ all\ staff|our\ camogie\ credit\ benefit\ for\ all\ employees|our\ camogie\ credit\ benefits\ for\ all\ employees|our\ camogie\ credit\ benefits\ for\ team|our\ camogie\ credit\ benefit\ for\ volunteers|our\ camogie\ credit\ benefits\ for\ volunteers|our\ camogie\ credit\ benefit\ for\ workers|our\ camogie\ credit\ benefits\ for\ workers|our\ camogie\ credit\ benefit\ for\ everyone|our\ camogie\ credit\ benefits\ for\ everyone|our\ camogie\ credit\ benefit\ for\ team\ members|our\ camogie\ credit\ benefits\ for\ team\ members|our\ camogie\ credit\ benefit\ for\ colleagues|our\ camogie\ credit\ benefits\ for\ colleagues|your\ camogie\ credit\ benefits\ for\ staff|your\ camogie\ credit\ benefit\ for\ employees|your\ camogie\ credit\ benefits\ for\ employees|your\ camogie\ credit\ benefit\ for\ all\ staff|your\ camogie\ credit\ benefits\ for\ all\ staff|your\ camogie\ credit\ benefit\ for\ all\ employees|your\ camogie\ credit\ benefits\ for\ all\ employees|your\ camogie\ credit\ benefit\ for\ team|your\ camogie\ credit\ benefits\ for\ team|your\ camogie\ credit\ benefit\ for\ volunteers|your\ camogie\ credit\ benefits\ for\ volunteers|your\ camogie\ credit\ benefit\ for\ workers|your\ camogie\ credit\ benefits\ for\ workers|your\ camogie\ credit\ benefit\ for\ everyone|your\ camogie\ credit\ benefits\ for\ everyone|your\ camogie\ credit\ benefit\ for\ team\ members|your\ camogie\ credit\ benefits\ for\ team\ members|your\ camogie\ credit\ benefit\ for\ colleagues|your\ camogie\ credit\ benefits\ for\ colleagues|camogie\ credit\ benefit\ for\ widows|camogie\ credit\ benefits\ for\ widows|camogie\ credit\ benefit\ for\ widowers|camogie\ credit\ benefits\ for\ widowers|camogie\ credit\ benefit\ for\ orphans|camogie\ credit\ benefits\ for\ orphans|camogie\ credit\ benefit\ for\ foster\ parents|camogie\ credit\ benefits\ for\ foster\ parents|camogie\ credit\ benefit\ for\ single\ parents|camogie\ credit\ benefits\ for\ single\ parents|camogie\ credit\ benefit\ for\ new\ parents|camogie\ credit\ benefits\ for\ new\ parents|camogie\ credit\ benefit\ for\ expecting\ mothers|camogie\ credit\ benefits\ for\ expecting\ mothers|camogie\ credit\ benefit\ for\ pregnant\ women|camogie\ credit\ benefits\ for\ pregnant\ women|camogie\ credit\ benefit\ helpline|camogie\ credit\ benefits\ helpline|camogie\ credit\ benefit\ hotline|camogie\ credit\ benefits\ hotline|camogie\ credit\ benefit\ center|camogie\ credit\ benefits\ center|camogie\ credit\ benefit\ centre|camogie\ credit\ benefits\ centre|camogie\ credit\ benefit\ office|camogie\ credit\ benefits\ office|camogie\ credit\ benefit\ desk|camogie\ credit\ benefits\ desk|camogie\ credit\ benefit\ line|camogie\ credit\ benefits\ line|camogie\ credit\ benefit\ \$3000|camogie\ credit\ benefits\ \$3000|camogie\ credit\ benefit\ worth\ \$3000|camogie\ credit\ benefits\ worth\ \$3000|camogie\ credit\ benefit\ up\ to\ \$3000|camogie\ credit\ benefits\ up\ to\ \$3000|camogie\ credit\ benefit\ \$525|camogie\ credit\ benefits\ \$525|camogie\ credit\ benefit\ \$575|camogie\ credit\ benefits\ \$575|camogie\ credit\ benefit\ twice\ a\ month|camogie\ credit\ benefits\ twice\ a\ month|camogie\ credit\ benefit\ twice\ a\ year|camogie\ credit\ benefits\ twice\ a\ year|camogie\ credit\ benefit\ once\ a\ month|camogie\ credit\ benefits\ once\ a\ month|camogie\ credit\ benefit\ once\ a\ year|camogie\ credit\ benefits\ once\ a\ year|camogie\ credit\ benefit\.\.|camogie\ credit\ benefits\.\.|free\ camogie\-credit\ benefit|free\ camogie\-credit\ benefits|includes\ camogie\-credit\ benefit|includes\ camogie\-credit\ benefits|with\ camogie\-credit\ benefit|with\ camogie\-credit\ benefits|our\ camogie\-credit\ benefit|our\ camogie\-credit\ benefits|your\ camogie\-credit\ benefit|your\ camogie\-credit\ benefits|a\ camogie\-credit\ benefits|the\ camogie\-credit\ benefit|monthly\ camogie\-credit\ benefit|monthly\ camogie\-credit\ benefits|annual\ camogie\-credit\ benefit|annual\ camogie\-credit\ benefits|generous\ camogie\-credit\ benefit|generous\ camogie\-credit\ benefits|paid\ camogie\-credit\ benefit|paid\ camogie\-credit\ benefits|camogie\-credit\ benefits\ for\ employees|camogie\-credit\ benefits\ for\ all\ staff|camogie\-credit\ benefits\ for\ all\ employees|camogie\-credit\ benefits\ for\ team|camogie\-credit\ benefit\ for\ volunteers|camogie\-credit\ benefits\ for\ volunteers|camogie\-credit\ benefit\ for\ workers|camogie\-credit\ benefits\ for\ workers|camogie\-credit\ benefit\ for\ everyone|camogie\-credit\ benefits\ for\ everyone|camogie\-credit\ benefit\ for\ team\ members|camogie\-credit\ benefits\ for\ team\ members|camogie\-credit\ benefit\ for\ colleagues|camogie\-credit\ benefits\ for\ colleagues|camogie\-credit\ benefit\ for\ contractors|camogie\-credit\ benefits\ for\ contractors|camogie\-credit\ benefit\ for\ interns|camogie\-credit\ benefits\ for\ interns|camogie\-credit\ benefit\ package|camogie\-credit\ benefits\ package|camogie\-credit\ benefit\ scheme|camogie\-credit\ benefits\ scheme|camogie\-credit\ benefit\ policy|camogie\-credit\ benefits\ policy|camogie\-credit\ benefit\ perk|camogie\-credit\ benefits\ perk|camogie\-credit\ benefit\ options|camogie\-credit\ benefits\ options|camogie\ credit\ benefit\ \$3500|camogie\ credit\ benefits\ \$3500|camogie\ credit\ benefit\ worth\ \$3500|camogie\ credit\ benefits\ worth\ \$3500|camogie\ credit\ benefit\ up\ to\ \$3500|camogie\ credit\ benefits\ up\ to\ \$3500|camogie\ credit\ benefit\ \$625|camogie\ credit\ benefits\ \$625|camogie\ credit\ benefit\ \$675|camogie\ credit\ benefits\ \$675|camogie\ credit\ benefit\ for\ stepparents|camogie\ credit\ benefits\ for\ stepparents|camogie\ credit\ benefit\ for\ stepmothers|camogie\ credit\ benefits\ for\ stepmothers|camogie\ credit\ benefit\ for\ stepfathers|camogie\ credit\ benefits\ for\ stepfathers|camogie\ credit\ benefit\ for\ godparents|camogie\ credit\ benefits\ for\ godparents|camogie\ credit\ benefit\ for\ godmothers|camogie\ credit\ benefits\ for\ godmothers|camogie\ credit\ benefit\ for\ godfathers|camogie\ credit\ benefits\ for\ godfathers|camogie\ credit\ benefit\ for\ boyfriends|camogie\ credit\ benefits\ for\ boyfriends|camogie\ credit\ benefit\ for\ girlfriends|camogie\ credit\ benefits\ for\ girlfriends|camogie\ credit\ benefit\ marketplace|camogie\ credit\ benefits\ marketplace|camogie\ credit\ benefit\ store|camogie\ credit\ benefits\ store|camogie\ credit\ benefit\ shop|camogie\ credit\ benefits\ shop|camogie\ credit\ benefit\ catalog|camogie\ credit\ benefits\ catalog|camogie\ credit\ benefit\ catalogue|camogie\ credit\ benefits\ catalogue|camogie\ credit\ benefit\ directory|camogie\ credit\ benefits\ directory|camogie\ credit\ benefit\ guide|camogie\ credit\ benefits\ guide|camogie\ credit\ benefit\ handbook|camogie\ credit\ benefits\ handbook|camogie\ credit\ benefit\ every\ other\ month|camogie\ credit\ benefits\ every\ other\ month|camogie\ credit\ benefit\ every\ other\ year|camogie\ credit\ benefits\ every\ other\ year|camogie\ credit\ benefit\ every\ other\ week|camogie\ credit\ benefits\ every\ other\ week|camogie\ credit\ benefit\ twice\ weekly|camogie\ credit\ benefits\ twice\ weekly|camogie\ credit\ benefit\ twice\ monthly|camogie\ credit\ benefits\ twice\ monthly|camogie\ credit\ benefit\ twice\ yearly|camogie\ credit\ benefits\ twice\ yearly|camogie\ credit\ benefit\ once\ weekly|camogie\ credit\ benefits\ once\ weekly|camogie\ credit\ benefits\.\.\.|"camogie\ credit\ benefit"|"camogie\ credit\ benefits"|'camogie\ credit\ benefit'|'camogie\ credit\ benefits'|“camogie\ credit\ benefit”|“camogie\ credit\ benefits”|‘camogie\ credit\ benefit’|‘camogie\ credit\ benefits’|\[camogie\ credit\ benefit\]|\[camogie\ credit\ benefits\]|\{camogie\ credit\ benefit\}|\{camogie\ credit\ benefits\}|«camogie\ credit\ benefit»|«camogie\ credit\ benefits»|\(camogie\ credit\ benefit|\(camogie\ credit\ benefits|\[camogie\ credit\ benefit|\[camogie\ credit\ benefits|camogie​\ credit\ benefit|camogie​\ credit\ benefits|camogie\ credit\ bene​fit|camogie\ credit\ bene​fits|camogie‌\ credit\ benefit|camogie‌\ credit\ benefits|camogie\ credit\ bene‌fit|camogie\ credit\ bene‌fits|camogie‍\ credit\ benefit|camogie‍\ credit\ benefits|camogie\ credit\ bene‍fit|camogie\ credit\ bene‍fits|camogie­\ credit\ benefit|camogie­\ credit\ benefits|camogie\ credit\ bene­fit|camogie\ credit\ bene­fits|camogie⁠\ credit\ benefit|camogie⁠\ credit\ benefits|camogie\ credit\ bene⁠fit|camogie\ credit\ bene⁠fits|camogie﻿\ credit\ benefit|camogie﻿\ credit\ benefits|camogie\ credit\ bene﻿fit|camogie\ credit\ bene﻿fits|camogie\ credit\ benefit\ \&\ perks|camogie\ credit\ benefits\ \&\ perks|camogie\ credit\ benefit\ \+\ perks|camogie\ credit\ benefits\ \+\ perks|camogie\ credit\ benefit\ \&\ benefits|camogie\ credit\ benefits\ \&\ benefits|camogie\ credit\ benefit\ \+\ benefits|camogie\ credit\ benefits\ \+\ benefits|camogie\ credit\ benefit\ \&\ extras|camogie\ credit\ benefits\ \&\ extras|camogie\ credit\ benefit\ \+\ extras|camogie\ credit\ benefits\ \+\ extras|plus\ camogie\ credit\ benefit|plus\ camogie\ credit\ benefits|plus\ camogie\ credit\ benefit\ program|plus\ camogie\ credit\ benefits\ program|also\ camogie\ credit\ benefit|also\ camogie\ credit\ benefits|also\ camogie\ credit\ benefit\ program|also\ camogie\ credit\ benefits\ program|our\ camogie\ credit\ benefit\ scheme|our\ camogie\ credit\ benefits\ scheme|our\ camogie\ credit\ benefit\ perk|our\ camogie\ credit\ benefits\ perk|your\ camogie\ credit\ benefits\ program|your\ camogie\ credit\ benefits\ plan|your\ camogie\ credit\ benefit\ package|your\ camogie\ credit\ benefits\ package|your\ camogie\ credit\ benefit\ scheme|your\ camogie\ credit\ benefits\ scheme|your\ camogie\ credit\ benefit\ perk|your\ camogie\ credit\ benefits\ perk|the\ camogie\ credit\ benefits\ program|the\ camogie\ credit\ benefits\ scheme|the\ camogie\ credit\ benefits\ perk|a\ camogie\ credit\ benefits\ scheme|a\ camogie\ credit\ benefits\ perk|free\ camogie\ credit\ benefit\ package|free\ camogie\ credit\ benefits\ package|free\ camogie\ credit\ benefit\ scheme|free\ camogie\ credit\ benefits\ scheme|free\ camogie\ credit\ benefit\ perk|free\ camogie\ credit\ benefits\ perk|staff\ camogie\ credit\ benefits\ program|staff\ camogie\ credit\ benefit\ plan|staff\ camogie\ credit\ benefits\ plan|staff\ camogie\ credit\ benefit\ package|staff\ camogie\ credit\ benefits\ package|staff\ camogie\ credit\ benefit\ scheme|staff\ camogie\ credit\ benefits\ scheme|staff\ camogie\ credit\ benefit\ perk|staff\ camogie\ credit\ benefits\ perk|employee\ camogie\ credit\ benefits\ plan|employee\ camogie\ credit\ benefit\ package|employee\ camogie\ credit\ benefits\ package|employee\ camogie\ credit\ benefit\ scheme|employee\ camogie\ credit\ benefits\ scheme|employee\ camogie\ credit\ benefit\ perk|employee\ camogie\ credit\ benefits\ perk|monthly\ camogie\ credit\ benefit\ scheme|monthly\ camogie\ credit\ benefits\ scheme|monthly\ camogie\ credit\ benefit\ perk|monthly\ camogie\ credit\ benefits\ perk|annual\ camogie\ credit\ benefits\ program|annual\ camogie\ credit\ benefits\ plan|annual\ camogie\ credit\ benefits\ package|annual\ camogie\ credit\ benefit\ scheme|annual\ camogie\ credit\ benefits\ scheme|annual\ camogie\ credit\ benefit\ perk|annual\ camogie\ credit\ benefits\ perk|generous\ camogie\ credit\ benefits\ plan|generous\ camogie\ credit\ benefits\ package|generous\ camogie\ credit\ benefit\ scheme|generous\ camogie\ credit\ benefits\ scheme|generous\ camogie\ credit\ benefit\ perk|generous\ camogie\ credit\ benefits\ perk|paid\ camogie\ credit\ benefit\ program|paid\ camogie\ credit\ benefits\ program|paid\ camogie\ credit\ benefit\ plan|paid\ camogie\ credit\ benefits\ plan|paid\ camogie\ credit\ benefit\ package|paid\ camogie\ credit\ benefits\ package|paid\ camogie\ credit\ benefit\ scheme|paid\ camogie\ credit\ benefits\ scheme|paid\ camogie\ credit\ benefit\ perk|paid\ camogie\ credit\ benefits\ perk|includes\ camogie\ credit\ benefits\ program|includes\ camogie\ credit\ benefit\ plan|includes\ camogie\ credit\ benefits\ plan|includes\ camogie\ credit\ benefit\ package|includes\ camogie\ credit\ benefits\ package|includes\ camogie\ credit\ benefit\ scheme|includes\ camogie\ credit\ benefits\ scheme|includes\ camogie\ credit\ benefit\ perk|includes\ camogie\ credit\ benefits\ perk|with\ camogie\ credit\ benefit\ program|with\ camogie\ credit\ benefits\ program|with\ camogie\ credit\ benefit\ plan|with\ camogie\ credit\ benefits\ plan|with\ camogie\ credit\ benefit\ package|with\ camogie\ credit\ benefits\ package|with\ camogie\ credit\ benefit\ scheme|with\ camogie\ credit\ benefits\ scheme|with\ camogie\ credit\ benefit\ perk|with\ camogie\ credit\ benefits\ perk|camogie\ credit\ benefit\ for\ fiances|camogie\ credit\ benefits\ for\ fiances|camogie\ credit\ benefit\ for\ fiancees|camogie\ credit\ benefits\ for\ fiancees|camogie\ credit\ benefit\ for\ roommates|camogie\ credit\ benefits\ for\ roommates|camogie\ credit\ benefit\ for\ housemates|camogie\ credit\ benefits\ for\ housemates|camogie\ credit\ benefit\ for\ neighbors|camogie\ credit\ benefits\ for\ neighbors|camogie\ credit\ benefit\ for\ neighbours|camogie\ credit\ benefits\ for\ neighbours|camogie\ credit\ benefit\ for\ guests|camogie\ credit\ benefits\ for\ guests|camogie\ credit\ benefit\ for\ visitors|camogie\ credit\ benefits\ for\ visitors|camogie\ credit\ benefit\ lounge|camogie\ credit\ benefits\ lounge|camogie\ credit\ benefit\ room|camogie\ credit\ benefits\ room|camogie\ credit\ benefit\ space|camogie\ credit\ benefits\ space|camogie\ credit\ benefit\ area|camogie\ credit\ benefits\ area|camogie\ credit\ benefit\ zone|camogie\ credit\ benefits\ zone|camogie\ credit\ benefit\ corner|camogie\ credit\ benefits\ corner|camogie\ credit\ benefit\ hub|camogie\ credit\ benefits\ hub|camogie\ credit\ benefit\ club|camogie\ credit\ benefits\ club|camogie\ credit\ benefit\ \$4000|camogie\ credit\ benefits\ \$4000|camogie\ credit\ benefit\ worth\ \$4000|camogie\ credit\ benefits\ worth\ \$4000|camogie\ credit\ benefit\ up\ to\ \$4000|camogie\ credit\ benefits\ up\ to\ \$4000|camogie\ credit\ benefit\ \$725|camogie\ credit\ benefits\ \$725|camogie\ credit\ benefit\ \$775|camogie\ credit\ benefits\ \$775|camogie\ credit\ benefit\ every\ fortnight|camogie\ credit\ benefits\ every\ fortnight|camogie\ credit\ benefit\ fortnightly|camogie\ credit\ benefits\ fortnightly|camogie\ credit\ benefit\ biweekly|camogie\ credit\ benefits\ biweekly|camogie\ credit\ benefit\ every\ two\ weeks|camogie\ credit\ benefits\ every\ two\ weeks|camogie\ credit\ benefit\ every\ two\ months|camogie\ credit\ benefits\ every\ two\ months|camogie\ credit\ benefit\~|camogie\ credit\ benefits\~|camogie\ credit\ benefit\*|camogie\ credit\ benefits\*|camogie\ credit\ benefit\ for\ landlords|camogie\ credit\ benefits\ for\ landlords|camogie\ credit\ benefit\ for\ landladies|camogie\ credit\ benefits\ for\ landladies|camogie\ credit\ benefit\ for\ tenants|camogie\ credit\ benefits\ for\ tenants|camogie\ credit\ benefit\ for\ renters|camogie\ credit\ benefits\ for\ renters|camogie\ credit\ benefit\ for\ homeowners|camogie\ credit\ benefits\ for\ homeowners|camogie\ credit\ benefit\ for\ residents|camogie\ credit\ benefits\ for\ residents|camogie\ credit\ benefit\ for\ occupants|camogie\ credit\ benefits\ for\ occupants|camogie\ credit\ benefit\ for\ dwellers|camogie\ credit\ benefits\ for\ dwellers|camogie\ credit\ benefit\ for\ lodgers|camogie\ credit\ benefits\ for\ lodgers|camogie\ credit\ benefit\ for\ boarders|camogie\ credit\ benefits\ for\ boarders|camogie\ credit\ benefit\ arena|camogie\ credit\ benefits\ arena|camogie\ credit\ benefit\ stadium|camogie\ credit\ benefits\ stadium|camogie\ credit\ benefit\ venue|camogie\ credit\ benefits\ venue|camogie\ credit\ benefit\ campus|camogie\ credit\ benefits\ campus|camogie\ credit\ benefit\ facility|camogie\ credit\ benefits\ facility|camogie\ credit\ benefit\ complex|camogie\ credit\ benefits\ complex|camogie\ credit\ benefit\ pavilion|camogie\ credit\ benefits\ pavilion|camogie\ credit\ benefit\ terrace|camogie\ credit\ benefits\ terrace|camogie\ credit\ benefit\ balcony|camogie\ credit\ benefits\ balcony|camogie\ credit\ benefit\ deck|camogie\ credit\ benefits\ deck|camogie\ credit\ benefit\ patio|camogie\ credit\ benefits\ patio|camogie\ credit\ benefit\ \$4500|camogie\ credit\ benefits\ \$4500|camogie\ credit\ benefit\ worth\ \$4500|camogie\ credit\ benefits\ worth\ \$4500|camogie\ credit\ benefit\ up\ to\ \$4500|camogie\ credit\ benefits\ up\ to\ \$4500|camogie\ credit\ benefit\ \$825|camogie\ credit\ benefits\ \$825|camogie\ credit\ benefit\ \$875|camogie\ credit\ benefits\ \$875|camogie\ credit\ benefit\ each\ quarter|camogie\ credit\ benefits\ each\ quarter|camogie\ credit\ benefit\ per\ quarter|camogie\ credit\ benefits\ per\ quarter|camogie\ credit\ benefit\ every\ semester|camogie\ credit\ benefits\ every\ semester|camogie\ credit\ benefit\ each\ semester|camogie\ credit\ benefits\ each\ semester|camogie\ credit\ benefit\ per\ semester|camogie\ credit\ benefits\ per\ semester|camogie\ credit\ benefit\ every\ trimester|camogie\ credit\ benefits\ every\ trimester|camogie\ credit\ benefit\^|camogie\ credit\ benefits\^|camogie\ credit\ benefit\#|camogie\ credit\ benefits\#|camogie\ credit\ benefit@|camogie\ credit\ benefits@|•camogie\ credit\ benefit|•camogie\ credit\ benefits|\*\ camogie\ credit\ benefit|\*\ camogie\ credit\ benefits|>\ camogie\ credit\ benefit|>\ camogie\ credit\ benefits|—\ camogie\ credit\ benefit|—\ camogie\ credit\ benefits|–\ camogie\ credit\ benefit|–\ camogie\ credit\ benefits|enjoy\ camogie\ credit\ benefit|enjoy\ camogie\ credit\ benefits|enjoy\ camogie\ credit\ benefit\ program|enjoy\ camogie\ credit\ benefits\ program|get\ camogie\ credit\ benefit|get\ camogie\ credit\ benefits|get\ camogie\ credit\ benefit\ program|get\ camogie\ credit\ benefits\ program|receive\ camogie\ credit\ benefit|receive\ camogie\ credit\ benefits|receive\ camogie\ credit\ benefit\ program|receive\ camogie\ credit\ benefits\ program|offering\ camogie\ credit\ benefit|offering\ camogie\ credit\ benefits|offering\ camogie\ credit\ benefit\ program|offering\ camogie\ credit\ benefits\ program|providing\ camogie\ credit\ benefit|providing\ camogie\ credit\ benefits|providing\ camogie\ credit\ benefit\ program|providing\ camogie\ credit\ benefits\ program|featuring\ camogie\ credit\ benefit|featuring\ camogie\ credit\ benefits|featuring\ camogie\ credit\ benefit\ program|featuring\ camogie\ credit\ benefits\ program|camogie\ credit\ benefit\ \&\ rewards|camogie\ credit\ benefits\ \&\ rewards|camogie\ credit\ benefit\ \+\ rewards|camogie\ credit\ benefits\ \+\ rewards|camogie\ credit\ benefit\ \&\ savings|camogie\ credit\ benefits\ \&\ savings|camogie\ credit\ benefit\ \+\ savings|camogie\ credit\ benefits\ \+\ savings|camogie\ credit\ benefit\ \&\ discounts|camogie\ credit\ benefits\ \&\ discounts|camogie\ credit\ benefit\ \+\ discounts|camogie\ credit\ benefits\ \+\ discounts|‹camogie\ credit\ benefit›|‹camogie\ credit\ benefits›|„camogie\ credit\ benefit“|„camogie\ credit\ benefits“|〈camogie\ credit\ benefit〉|〈camogie\ credit\ benefits〉|​camogie\ credit\ benefit|​camogie\ credit\ benefits|camogie\ credit\ benefit​|camogie\ credit\ benefits​|⁠camogie\ credit\ benefit|⁠camogie\ credit\ benefits|camogie\ credit\ benefit⁠|camogie\ credit\ benefits⁠|﻿camogie\ credit\ benefit|﻿camogie\ credit\ benefits|camogie\ credit\ benefit﻿|camogie\ credit\ benefits﻿|great\ camogie\ credit\ benefit|great\ camogie\ credit\ benefits|great\ camogie\ credit\ benefit\ program|discounted\ camogie\ credit\ benefit|discounted\ camogie\ credit\ benefits|discounted\ camogie\ credit\ benefit\ program|employer\-paid\ camogie\ credit\ benefit|employer\-paid\ camogie\ credit\ benefits|employer\-paid\ camogie\ credit\ benefit\ program|company\-paid\ camogie\ credit\ benefit|company\-paid\ camogie\ credit\ benefits|company\-paid\ camogie\ credit\ benefit\ program|exclusive\ camogie\ credit\ benefit|exclusive\ camogie\ credit\ benefits|exclusive\ camogie\ credit\ benefit\ program|premium\ camogie\ credit\ benefit|premium\ camogie\ credit\ benefits|premium\ camogie\ credit\ benefit\ program|camogie\ credit\ benefit\ after\ probation|camogie\ credit\ benefits\ after\ probation|camogie\ credit\ benefit\ for\ part\-time\ employees|camogie\ credit\ benefits\ for\ part\-time\ employees|camogie\ credit\ benefit\ for\ full\-time\ employees|camogie\ credit\ benefits\ for\ full\-time\ employees|camogie\ credit\ benefit\?\?|camogie\ credit\ benefits\?\?|camogie\ credit\ benefits!\?|camogie\ credit\ benefit\ for\ customers|camogie\ credit\ benefits\ for\ customers|camogie\ credit\ benefit\ for\ clients|camogie\ credit\ benefits\ for\ clients|camogie\ credit\ benefits\ for\ members|camogie\ credit\ benefit\ for\ subscribers|camogie\ credit\ benefits\ for\ subscribers|camogie\ credit\ benefit\ for\ patrons|camogie\ credit\ benefits\ for\ patrons|camogie\ credit\ benefit\ for\ shoppers|camogie\ credit\ benefits\ for\ shoppers|camogie\ credit\ benefit\ for\ buyers|camogie\ credit\ benefits\ for\ buyers|camogie\ credit\ benefit\ for\ users|camogie\ credit\ benefits\ for\ users|camogie\ credit\ benefit\ studio|camogie\ credit\ benefits\ studio|camogie\ credit\ benefit\ gymnasium|camogie\ credit\ benefits\ gymnasium|camogie\ credit\ benefit\ courtyard|camogie\ credit\ benefits\ courtyard|camogie\ credit\ benefit\ garden|camogie\ credit\ benefits\ garden|camogie\ credit\ benefit\ rooftop|camogie\ credit\ benefits\ rooftop|camogie\ credit\ benefit\ clubhouse|camogie\ credit\ benefits\ clubhouse|camogie\ credit\ benefit\ lodge|camogie\ credit\ benefits\ lodge|camogie\ credit\ benefit\ resort|camogie\ credit\ benefits\ resort|camogie\ credit\ benefit\ \$5000|camogie\ credit\ benefits\ \$5000|camogie\ credit\ benefit\ worth\ \$5000|camogie\ credit\ benefits\ worth\ \$5000|camogie\ credit\ benefit\ up\ to\ \$5000|camogie\ credit\ benefits\ up\ to\ \$5000|camogie\ credit\ benefit\ \$925|camogie\ credit\ benefits\ \$925|camogie\ credit\ benefit\ \$975|camogie\ credit\ benefits\ \$975|camogie\ credit\ benefit\ per\ annum|camogie\ credit\ benefits\ per\ annum|camogie\ credit\ benefit\ each\ trimester|camogie\ credit\ benefits\ each\ trimester|camogie\ credit\ benefit\ per\ trimester|camogie\ credit\ benefits\ per\ trimester|camogie\ credit\ benefit\ every\ academic\ year|camogie\ credit\ benefits\ every\ academic\ year|camogie\ credit\ benefit\ each\ academic\ year|camogie\ credit\ benefits\ each\ academic\ year|claim\ camogie\ credit\ benefit|claim\ camogie\ credit\ benefits|redeem\ camogie\ credit\ benefit|redeem\ camogie\ credit\ benefits|unlock\ camogie\ credit\ benefit|unlock\ camogie\ credit\ benefits|access\ camogie\ credit\ benefit|access\ camogie\ credit\ benefits|explore\ camogie\ credit\ benefit|explore\ camogie\ credit\ benefits|discover\ camogie\ credit\ benefit|discover\ camogie\ credit\ benefits|camogie\ credit\ benefit\ \&\ bonuses|camogie\ credit\ benefits\ \&\ bonuses|camogie\ credit\ benefit\ \+\ bonuses|camogie\ credit\ benefits\ \+\ bonuses|camogie\ credit\ benefit\ \&\ offers|camogie\ credit\ benefits\ \&\ offers|camogie\ credit\ benefit\ \+\ offers|camogie\ credit\ benefits\ \+\ offers|camogie\ credit\ benefit\ \&\ deals|camogie\ credit\ benefits\ \&\ deals|camogie\ credit\ benefit\ \+\ deals|camogie\ credit\ benefits\ \+\ deals|《camogie\ credit\ benefit》|《camogie\ credit\ benefits》|「camogie\ credit\ benefit」|「camogie\ credit\ benefits」|【camogie\ credit\ benefit】|【camogie\ credit\ benefits】|camogie\ credit\ benefit%|camogie\ credit\ benefits%|amazing\ camogie\ credit\ benefit|amazing\ camogie\ credit\ benefits|amazing\ camogie\ credit\ benefit\ program|wonderful\ camogie\ credit\ benefit|wonderful\ camogie\ credit\ benefits|wonderful\ camogie\ credit\ benefit\ program|outstanding\ camogie\ credit\ benefit|outstanding\ camogie\ credit\ benefits|outstanding\ camogie\ credit\ benefit\ program|exceptional\ camogie\ credit\ benefit|exceptional\ camogie\ credit\ benefits|exceptional\ camogie\ credit\ benefit\ program|special\ camogie\ credit\ benefit|special\ camogie\ credit\ benefits|special\ camogie\ credit\ benefit\ program|unique\ camogie\ credit\ benefit|unique\ camogie\ credit\ benefits|unique\ camogie\ credit\ benefit\ program|\$200\ camogie\ credit\ benefit|\$200\ camogie\ credit\ benefits|\$500\ camogie\ credit\ benefit|\$500\ camogie\ credit\ benefits|camogie\ credit\ benefit\ up\ to\ \$500|camogie\ credit\ benefits\ up\ to\ \$500|camogie\ credit\ benefit\ on\ fridays|camogie\ credit\ benefits\ on\ fridays|camogie\ credit\ benefit\ on\ weekends|camogie\ credit\ benefits\ on\ weekends|camogie\ credit\ benefit\ every\ friday|camogie\ credit\ benefit\ each\ friday|camogie\ credit\ benefit\ for\ athletes|camogie\ credit\ benefits\ for\ athletes|camogie\ credit\ benefit\ for\ players|camogie\ credit\ benefits\ for\ players|camogie\ credit\ benefit\ for\ coaches|camogie\ credit\ benefits\ for\ coaches|camogie\ credit\ benefit\ for\ referees|camogie\ credit\ benefits\ for\ referees|camogie\ credit\ benefit\ for\ spectators|camogie\ credit\ benefits\ for\ spectators|camogie\ credit\ benefit\ for\ fans|camogie\ credit\ benefits\ for\ fans|camogie\ credit\ benefit\ for\ supporters|camogie\ credit\ benefits\ for\ supporters|camogie\ credit\ benefit\ field|camogie\ credit\ benefits\ field|camogie\ credit\ benefit\ court|camogie\ credit\ benefits\ court|camogie\ credit\ benefit\ pitch|camogie\ credit\ benefits\ pitch|camogie\ credit\ benefit\ rink|camogie\ credit\ benefits\ rink|camogie\ credit\ benefit\ pool|camogie\ credit\ benefits\ pool|camogie\ credit\ benefit\ track|camogie\ credit\ benefits\ track|camogie\ credit\ benefit\ trail|camogie\ credit\ benefits\ trail|camogie\ credit\ benefit\ beach|camogie\ credit\ benefits\ beach|camogie\ credit\ benefit\ \$5500|camogie\ credit\ benefits\ \$5500|camogie\ credit\ benefit\ worth\ \$5500|camogie\ credit\ benefits\ worth\ \$5500|camogie\ credit\ benefit\ up\ to\ \$5500|camogie\ credit\ benefits\ up\ to\ \$5500|camogie\ credit\ benefit\ \$1025|camogie\ credit\ benefits\ \$1025|camogie\ credit\ benefit\ \$1075|camogie\ credit\ benefits\ \$1075|camogie\ credit\ benefit\ each\ season|camogie\ credit\ benefits\ each\ season|camogie\ credit\ benefit\ per\ season|camogie\ credit\ benefits\ per\ season|camogie\ credit\ benefit\ every\ term|camogie\ credit\ benefits\ every\ term|camogie\ credit\ benefit\ each\ term|camogie\ credit\ benefits\ each\ term|camogie\ credit\ benefit\ per\ term|camogie\ credit\ benefits\ per\ term|join\ camogie\ credit\ benefit|join\ camogie\ credit\ benefits|try\ camogie\ credit\ benefit|try\ camogie\ credit\ benefits|book\ camogie\ credit\ benefit|book\ camogie\ credit\ benefits|reserve\ camogie\ credit\ benefit|reserve\ camogie\ credit\ benefits|schedule\ camogie\ credit\ benefit|schedule\ camogie\ credit\ benefits|attend\ camogie\ credit\ benefit|attend\ camogie\ credit\ benefits|camogie\ credit\ benefit\ \&\ prizes|camogie\ credit\ benefits\ \&\ prizes|camogie\ credit\ benefit\ \+\ prizes|camogie\ credit\ benefits\ \+\ prizes|camogie\ credit\ benefit\ \&\ gifts|camogie\ credit\ benefits\ \&\ gifts|camogie\ credit\ benefit\ \+\ gifts|camogie\ credit\ benefits\ \+\ gifts|camogie\ credit\ benefit\ \&\ treats|camogie\ credit\ benefits\ \&\ treats|camogie\ credit\ benefit\ \+\ treats|camogie\ credit\ benefits\ \+\ treats|〔camogie\ credit\ benefit〕|〔camogie\ credit\ benefits〕|『camogie\ credit\ benefit』|『camogie\ credit\ benefits』|camogie\ credit\ benefit_|camogie\ credit\ benefits_|camogie\ credit\ benefit>|camogie\ credit\ benefits>|our\ weekly\ camogie\ credit\ benefit|our\ weekly\ camogie\ credit\ benefits|our\ monthly\ camogie\ credit\ benefit|our\ monthly\ camogie\ credit\ benefits|camogie\ credit\ benefits\ of\ \$75|weekly\ camogie\ credit\ benefits\ package|camogie\ credit\ benefit\ for\ casual\ staff|camogie\ credit\ benefits\ for\ casual\ staff|camogie\ credit\ benefit\ for\ agency\ staff|camogie\ credit\ benefits\ for\ agency\ staff|camogie\ credit\ benefit\ for\ associates|camogie\ credit\ benefits\ for\ associates|camogie\ credit\ benefit\ for\ consultants|camogie\ credit\ benefits\ for\ consultants|camogie\ credit\ benefit\ for\ bar\ staff|camogie\ credit\ benefits\ for\ bar\ staff|camogie\ credit\ benefit\ for\ leadership|camogie\ credit\ benefits\ for\ leadership|camogie\ credit\ benefit\ for\ supervisors|camogie\ credit\ benefits\ for\ supervisors|camogie\ credit\ benefit\ of\ 200\ dollars|camogie\ credit\ benefits\ of\ 200\ dollars|camogie\ credit\ benefit\ for\ employees\ only|camogie\ credit\ benefits\ for\ employees\ only|camogie\ credit\ benefit\ up\ to\ \$50|camogie\ credit\ benefits\ up\ to\ \$50|camogie\ credit\ benefit\ \$50|camogie\ credit\ benefits\ \$50|camogie\ credit\ benefit\ \-\ free|camogie\ credit\ benefits\ \-\ free|camogie\ credit\ benefit\ starting\ now|camogie\ credit\ benefits\ starting\ now|unlimited\ camogie\ credit\ benefit|unlimited\ camogie\ credit\ benefits|unlimited\ camogie\ credit\ benefit\ program|full\ camogie\ credit\ benefit|full\ camogie\ credit\ benefits|full\ camogie\ credit\ benefit\ program|comprehensive\ camogie\ credit\ benefit|comprehensive\ camogie\ credit\ benefits|comprehensive\ camogie\ credit\ benefit\ program|onsite\ camogie\ credit\ benefit|onsite\ camogie\ credit\ benefits|onsite\ camogie\ credit\ benefit\ program|on\-site\ camogie\ credit\ benefit|on\-site\ camogie\ credit\ benefits|on\-site\ camogie\ credit\ benefit\ program|camogie\ credit\ benefit\ programme|camogie\ credit\ benefits\ programme|camogie\ credit\ benefit\ programmes|camogie\ credit\ benefit\ \(annual\)|camogie\ credit\ benefits\ \(annual\)|camogie\ credit\ benefit\ covered|camogie\ credit\ benefits\ covered|camogie\ credit\ benefit\ upon\ joining|camogie\ credit\ benefits\ upon\ joining|camogie\ credit\ benefit\ on\ joining|camogie\ credit\ benefit\ when\ you\ join|camogie\ credit\ benefit\ program:|camogie\ credit\ benefit\ program\?|camogie\ credit\ benefits\ program:|\*\*camogie\ credit\ benefit\ program\*\*|\*camogie\ credit\ benefit\ program\*|camogie\ credit\ benefit\ deals|camogie\ credit\ benefit\ offers|camogie\ credit\ benefits\ deals|camogie\ credit\ benefits\ offers|camogie\ credit\ benefit\ included\?|camogie\ credit\ benefits\ included\?|camogie\ credit\ benefit\ guaranteed|camogie\ credit\ benefits\ guaranteed|camogie\ credit\ benefit\ on\ us|camogie\ credit\ benefits\ on\ us|camogie\ credit\ benefit\ too|camogie\ credit\ benefits\ too|camogie\ credit\ benefit\ in\ pay|camogie\ credit\ benefits\ in\ pay|camogie\ credit\ benefit\ \(level\ 2\)|camogie\ credit\ benefits\ \(level\ 2\)|camogie\ credit\ benefit\ level\ 2|camogie\ credit\ benefits\ level\ 2|camogie\ credit\ benefit\ \(level\ 3\)|camogie\ credit\ benefit\ level\ 3|camogie\ credit\ benefit\ \(optional\)|camogie\ credit\ benefits\ \(optional\)|camogie\ credit\ benefit\ \(voluntary\)|camogie\ credit\ benefits\ \(voluntary\)|camogie\ credit\ benefit\ \(elective\)|camogie\ credit\ benefits\ \(elective\)|camogie\ credit\ benefit\ \(extra\)|camogie\ credit\ benefits\ \(extra\)|camogie\ credit\ benefit\ \(bonus\)|camogie\ credit\ benefits\ \(bonus\)|camogie\ credit\ benefit\ \(additional\)|camogie\ credit\ benefits\ \(additional\)|camogie\ credit\ benefit\ \(available\)|camogie\ credit\ benefits\ \(available\)|camogie\ credit\ benefit\ \(offered\)|camogie\ credit\ benefits\ \(offered\)|camogie\ credit\ benefit\ \(provided\)|camogie\ credit\ benefits\ \(provided\)|camogie\ credit\ benefit\ \(complimentary\)|camogie\ credit\ benefits\ \(complimentary\)|camogie\ credit\ benefit\ \(free\ of\ charge\)|camogie\ credit\ benefits\ \(free\ of\ charge\)|camogie\ credit\ benefit\ \(at\ no\ cost\)|camogie\ credit\ benefits\ \(at\ no\ cost\)|camogie\ credit\ benefit\ \(where\ applicable\)|camogie\ credit\ benefits\ \(where\ applicable\)|camogie\ credit\ benefit\ \(subject\ to\ availability\)|camogie\ credit\ benefits\ \(subject\ to\ availability\)|camogie\ credit\ benefit\ \(terms\ apply\)|camogie\ credit\ benefits\ \(terms\ apply\)|camogie\ credit\ benefit\ optional|camogie\ credit\ benefits\ optional|optional\ camogie\ credit\ benefit|optional\ camogie\ credit\ benefits|camogie\ credit\ optional\ benefit|camogie\ credit\ optional\ benefits|camogie\ credit\ benefit\ as\ an\ extra|camogie\ credit\ benefits\ as\ an\ extra|camogie\ credit\ benefit\ as\ a\ bonus|camogie\ credit\ benefits\ as\ a\ bonus|camogie\ credit\ benefit\ where\ applicable|camogie\ credit\ benefits\ where\ applicable|camogie\ credit\ benefit\ subject\ to\ availability|camogie\ credit\ benefits\ subject\ to\ availability|camogie\ credit\ benefit\ terms\ apply|camogie\ credit\ benefits\ terms\ apply|camogie\ credit\ benefit\ at\ no\ extra\ cost|camogie\ credit\ benefits\ at\ no\ extra\ cost|camogie\ credit\ benefit\ free\ of\ charge|camogie\ credit\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
