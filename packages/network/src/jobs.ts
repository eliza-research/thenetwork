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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forro\ voucher\ benefit|forro\ voucher\ benefit\ program|forro\ voucher\ provided\ benefit|forro\ voucher\ allowance\ benefit|forro\ voucher\ stipend\ benefit|forro\ voucher\ coverage\ benefit|forro\ voucher\ perk\ benefit\ program|forro\ voucher\ access\ benefit\ program|forro\ voucher\ benefit\ provided|employee\ forro\ voucher\ benefit|forro\ voucher\ benefit\ program\ provided|forro\ voucher\ benefits|forro\ voucher\ benefit\ included|forro\ voucher\ benefit\ package|includes\ forro\ voucher\ benefit|free\ forro\ voucher\ benefit|forro\ voucher\ benefit\-program|forro\-voucher\ benefit\-program|forro\ voucher\ benefit\ plan|forro\ voucher\ benefit\ offered|forro\ voucher\ benefits\ program|forro\ voucher\-benefit|forro\-voucher\ benefit|forro\-voucher\-benefit|forro\ voucher\-benefit\ program|forro\ voucher\ benefits\ package|employee\ forro\ voucher\ benefits|forro\ voucher\ benefits\ included|forro\-voucher\ benefits|forro\ voucher\ benefits\ plan|forro\ voucher\ benefits\ offered|includes\ forro\ voucher\ benefits|free\ forro\ voucher\ benefits|a\ forro\ voucher\ benefit|the\ forro\ voucher\ benefit|\(forro\ voucher\ benefit\)|forro\ voucher\ benefit\?|forro\ voucher\ benefit:|forro\ voucher\ benefits\ program\ provided|forro–voucher\ benefit|a\ forro\ voucher\ benefits|the\ forro\ voucher\ benefits|free\ forro\ voucher\ benefits\ program|includes\ forro\ voucher\ benefit\ program|free\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ available|forro\ voucher\ benefits\ available|employee\ forro\ voucher\ benefits\ program|our\ forro\ voucher\ benefit|with\ forro\ voucher\ benefit|forro\ voucher–benefit|forro\ voucher\ benefit\ for\ employees|forro\ voucher\ benefits\ for\ employees|forro\ voucher\ benefit\ for\ all\ employees|forro\ voucher\ benefits\ for\ all\ employees|forro\ voucher\ benefit\ for\ staff|forro\ voucher\ benefits\ for\ staff|forro\ voucher\ benefit\ for\ all\ staff|forro\ voucher\ benefits\ for\ all\ staff|forro—voucher\ benefit|forro\ voucher—benefit|forro—voucher\ benefits|forro\ voucher—benefits|forro–voucher\ benefits|forro\ voucher–benefits|forro\ voucher\-benefits|forro\-voucher\-benefits|forro\ voucher\-benefits\ program|forro\-voucher\ benefits\ program|forro\-voucher\ benefit\ program|forro\-voucher\ benefit\ plan|forro\-voucher\ benefits\ plan|forro\ voucher\ benefit\ programs|forro\ voucher\ benefits\ programs|forro\ voucher\ benefits\-program|forro–voucher\ benefit\ program|forro—voucher\ benefit\ program|a\ forro\ voucher\ benefit\ program|the\ forro\ voucher\ benefit\ program|a\ forro\ voucher\ benefits\ program|forro–voucher–benefit|forro–voucher–benefits|forro—voucher—benefit|forro\ voucher\ benefit\ for\ team|forro\ voucher\ benefits\ for\ team|forro\ voucher\ benefit\ for\ the\ team|forro\ voucher\ benefits\ for\ the\ team|including\ forro\ voucher\ benefit|including\ forro\ voucher\ benefits|includes\ a\ forro\ voucher\ benefit|includes\ the\ forro\ voucher\ benefit|including\ a\ forro\ voucher\ benefit|including\ the\ forro\ voucher\ benefit|your\ forro\ voucher\ benefit|forro\ voucher\ benefit\ packages|forro\ voucher\ benefit\ plans|forro\ voucher\ benefits\ packages|forro\ voucher\ benefits\ plans|forro\ voucher\ benefit\ for\ everyone|forro\ voucher\ benefits\ for\ everyone|forro\ voucher\ benefit\ for\ members|forro\ voucher\ benefit\ for\ workers|forro—voucher—benefits|forro\ voucher\ benefit\ for\ team\ members|forro\ voucher\ benefits\ for\ team\ members|forro\ voucher\ benefit\ for\ colleagues|forro\ voucher\ benefits\ for\ colleagues|forro\ voucher\ benefit\ for\ teammates|forro\ voucher\ benefits\ for\ teammates|forro\ voucher\ benefits\ for\ workers|forro\ voucher\ benefit\ for\ all\ workers|forro\ voucher\ benefit\ for\ personnel|forro\ voucher\ benefits\ for\ personnel|forro\ voucher\ benefits\ for\ all\ workers|forro\ voucher\ benefit\ for\ all\ colleagues|forro\ voucher\ benefit\ for\ all\ teammates|forro\ voucher\ benefits\ for\ all\ teammates|forro\ voucher\ benefit\ for\ all\ personnel|forro\ voucher\ benefits\ for\ all\ personnel|forro\ voucher\ benefits\ for\ all\ members|forro\ voucher\ benefit\ for\ all\ members|forro\ voucher\ benefit\ program\ for\ employees|forro\ voucher\ benefits\ program\ for\ employees|forro\ voucher\ benefit\ plan\ for\ staff|forro\ voucher\ benefits\ plan\ for\ staff|forro\ voucher\ benefit\ program\ for\ staff|forro\ voucher\ benefit\ plan\ for\ employees|forro\ voucher\ benefits\ program\ for\ staff|forro\ voucher\ benefits\ plan\ for\ employees|forro\ voucher\ benefit\ for\ our\ staff|forro\ voucher\ benefits\ for\ our\ staff|forro\ voucher\ benefit\ for\ our\ team|forro\ voucher\ benefits\ for\ our\ team|forro\ voucher\ benefit\ for\ our\ employees|employee\ forro\ voucher\ benefit\ program|employee\ forro\ voucher\ benefit\ plan|employees\ forro\ voucher\ benefit\ program|staff\ forro\ voucher\ benefit\ program|monthly\ forro\ voucher\ benefit|monthly\ forro\ voucher\ benefits|monthly\ forro\ voucher\ benefit\ program|monthly\ forro\ voucher\ benefits\ program|monthly\ forro\ voucher\ benefit\ plan|monthly\ forro\ voucher\ benefits\ plan|free\ forro\ voucher\ benefit\ plan|free\ forro\ voucher\ benefits\ plan|forro\ voucher\ benefit\ plan\ provided|forro\ voucher\ benefits\ plan\ provided|forro\ voucher\ benefit\ package\ provided|our\ forro\ voucher\ benefits|forro\-voucher\ benefit\ for\ staff|forro\-voucher\ benefits\ for\ staff|forro\-voucher\ benefit\ for\ employees|forro\-voucher\ benefit\ for\ team|forro\-voucher\ benefit\ for\ all\ employees|forro\-voucher\ benefit\ for\ all\ staff|forro\ voucher\ benefit\ for\ contractors|forro\ voucher\ benefits\ for\ contractors|forro\ voucher\ benefit\ scheme|forro\ voucher\ benefits\ scheme|a\ forro\-voucher\-benefit|a\ forro\-voucher\ benefit|a\ forro\ voucher\-benefit|the\ forro\-voucher\-benefit|the\ forro\-voucher\ benefits|the\ forro\ voucher\-benefits|the\ forro\-voucher\-benefits|forro\-voucher\ benefits\ programs|forro\-voucher\-benefits\ programs|forro\ voucher\-benefits\ programs|annual\ forro\ voucher\ benefit|annual\ forro\ voucher\ benefits|annual\ forro\ voucher\ benefit\ program|annual\ forro\ voucher\ benefit\ plan|forro\ voucher\ benefit\ for\ interns|forro\ voucher\ benefits\ for\ interns|forro\ voucher\ benefit\ program\ for\ interns|generous\ forro\ voucher\ benefit|generous\ forro\ voucher\ benefits|forro\ voucher\ benefit\ for\ you|forro\ voucher\ benefits\ for\ you|with\ a\ forro\ voucher\ benefit|with\ a\ forro\ voucher\ benefits|forro\ voucher\ benefit\ program\ for\ team|forro\ voucher\ benefits\ program\ for\ team|forro\ voucher\ benefit\ plan\ for\ team|forro\ voucher\ benefits\ plan\ for\ team|forro\ voucher\ benefit\ program\ for\ the\ team|forro\ voucher\ benefit\ plan\ for\ the\ team|forro\ voucher\ benefit\ program\ for\ our\ team|forro\ voucher\ benefit\ plan\ for\ our\ team|forro\ voucher\ benefit\ package\ for\ team|forro\ voucher\ benefits\ package\ for\ team|forro\ voucher\ benefit\ programs\ for\ team|forro\ voucher\ benefit\ plans\ for\ team|forro\ voucher\ benefit\ for\ new\ hires|forro\ voucher\ benefits\ for\ new\ hires|forro\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ forro\ voucher\ benefit|quarterly\ forro\ voucher\ benefits|quarterly\ forro\ voucher\ benefit\ program|quarterly\ forro\ voucher\ benefit\ plan|forro\ vouchers\ benefit|forro\ vouchers\ benefits|forro\ voucher\ benefit\ monthly|forro\ voucher\ benefits\ monthly|wellness\ forro\ voucher\ benefit|forro\ voucher\ benefit\.\.\.|forro\ voucher\ benefit\ program\ for\ all\ employees|forro\ voucher\ benefit\ plan\ for\ all\ staff|forro\ voucher\ benefit\ package\ for\ employees|forro\ voucher\ benefit\ program\ for\ contractors|forro\ voucher\ benefit\ scheme\ for\ employees|forro\ voucher\ benefit\ for\ all\ team\ members|forro\ voucher\ benefit\ available\ for\ employees|forro\ voucher\ benefit\ included\ for\ staff|forro\ voucher\ benefit\ stipend|forro\ voucher\ benefit\ of\ \$100|forro\ voucher\ benefits\ program\ for\ all\ employees|forro\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ forro\ voucher\ benefit|free\ monthly\ forro\ voucher\ benefits|monthly\ free\ forro\ voucher\ benefit|free\ weekly\ forro\ voucher\ benefit|free\ annual\ forro\ voucher\ benefit|free\ quarterly\ forro\ voucher\ benefit|weekly\ forro\ voucher\ benefit|weekly\ forro\ voucher\ benefits|daily\ forro\ voucher\ benefit|daily\ forro\ voucher\ benefits|generous\ forro\ voucher\ benefit\ program|generous\ forro\ voucher\ benefits\ program|generous\ forro\ voucher\ benefit\ plan|generous\ forro\ voucher\ benefit\ package|monthly\ forro\ voucher\ benefit\ package|monthly\ forro\ voucher\ benefits\ package|annual\ forro\ voucher\ benefit\ package|quarterly\ forro\ voucher\ benefit\ package|weekly\ forro\ voucher\ benefit\ package|monthly\ forro\ voucher\ stipend\ benefit|forro\ voucher\ benefit\ entitlement|forro\ voucher\ benefits\ entitlement|forro\ voucher\ benefit\ offer|forro\ voucher\ benefits\ offer|forro\ voucher\ benefit\ perk|forro\ voucher\ benefits\ perk|forro\ voucher\ benefit\ available\ for\ staff|forro\ voucher\ benefit\ \(included\)|forro\ voucher\ benefits\ \(included\)|free\ forro\ voucher\ benefit\ for\ staff|free\ forro\ voucher\ benefits\ for\ staff|free\ forro\ voucher\ benefit\ for\ employees|free\ forro\ voucher\ benefits\ for\ employees|free\ forro\ voucher\ benefit\ for\ team|free\ forro\ voucher\ benefit\ for\ all\ staff|free\ forro\ voucher\ benefit\ for\ our\ staff|free\ forro\ voucher\ benefit\ for\ our\ team|our\ forro\ voucher\ benefit\ program|our\ forro\ voucher\ benefits\ program|our\ forro\ voucher\ benefit\ plan|our\ forro\ voucher\ benefits\ plan|our\ forro\ voucher\ benefit\ package|our\ forro\ voucher\ benefits\ package|your\ forro\ voucher\ benefit\ program|your\ forro\ voucher\ benefit\ plan|forro\ voucher\ benefit\ for\ remote\ staff|forro\ voucher\ benefits\ for\ remote\ staff|forro\ voucher\ benefit\ for\ remote\ employees|forro\ voucher\ benefits\ for\ remote\ employees|forro\ voucher\ benefit\ for\ remote\ team|forro\ voucher\ benefit\ for\ remote\ workers|forro\ voucher\ benefit\ for\ remote\ team\ members|remote\ forro\ voucher\ benefit|remote\ forro\ voucher\ benefits|remote\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ for\ hybrid\ staff|forro\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ forro\ voucher\ benefit|forro\ voucher\ benefit\ for\ on\-site\ staff|staff\ forro\ voucher\ benefit|staff\ forro\ voucher\ benefits|forro\ voucher\ benefit\ schemes|forro\ voucher\ benefits\ schemes|forro\ voucher\ benefit\ of\ \$50|forro\ voucher\ benefits\ of\ \$50|forro\ voucher\ benefit\ of\ \$25|forro\ voucher\ benefit\ of\ \$200|monthly\ free\ forro\ voucher\ benefits|free\ monthly\ forro\ voucher\ benefit\ program|with\ forro\ voucher\ benefits|with\ the\ forro\ voucher\ benefit|with\ the\ forro\ voucher\ benefits|our\ forro\ voucher\ benefit\ for\ staff|our\ forro\ voucher\ benefits\ for\ staff|our\ forro\ voucher\ benefit\ for\ employees|our\ forro\ voucher\ benefit\ for\ team|your\ forro\ voucher\ benefit\ for\ staff|forro\ voucher\ benefits\ provided|forro\ voucher\ benefit\ provided\ for\ staff|weekly\ forro\ voucher\ benefit\ program|weekly\ forro\ voucher\ benefits\ program|weekly\ forro\ voucher\ benefit\ plan|daily\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ for\ part\-timers|forro\ voucher\ benefits\ for\ part\-timers|forro\ voucher\ benefit\ for\ part\-time\ staff|forro\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ forro\ voucher\ benefit|complimentary\ forro\ voucher\ benefits|forro\ voucher\ benefit\ for\ vendors|forro\ voucher\ benefits\ for\ vendors|forro\ voucher\ benefit\ onsite|forro\ voucher\ benefits\ onsite|forro\ voucher\ benefit\ on\-site|forro\ voucher\ benefit\ for\ seasonal\ staff|forro\ voucher\ benefits\ for\ seasonal\ staff|forro\ voucher\ benefit\ for\ temporary\ staff|forro\ voucher\ benefits\ for\ temporary\ staff|forro\ voucher\ benefit\ for\ contract\ staff|forro\ voucher\ benefits\ for\ contract\ staff|forro\ voucher\ benefits\ for\ on\-site\ staff|forro\ voucher\ benefits\ for\ on\-site\ employees|forro\ voucher\ benefits\ for\ hybrid\ staff|forro\ voucher\ benefits\ for\ hybrid\ employees|forro\ voucher\ benefit\ for\ hybrid\ team|forro\ voucher\ benefits\ for\ hybrid\ team|forro\ voucher\ benefits\ for\ remote\ workers|forro\ voucher\ benefit\ for\ on\-site\ team|forro\ voucher\ benefits\ for\ on\-site\ team|forro\ voucher\ benefit\ for\ on\-site\ workers|forro\ voucher\ benefits\ for\ on\-site\ workers|forro\ voucher\ benefit\ included\ for\ everyone|forro\ voucher\ benefits\ included\ for\ everyone|forro\ voucher\ benefit\ \(free\)|forro\ voucher\ benefits\ \(free\)|forro\ voucher\ benefit\ for\ seasonal\ employees|forro\ voucher\ benefit\ for\ temporary\ employees|seasonal\ forro\ voucher\ benefit|temporary\ forro\ voucher\ benefit|forro\ voucher\ benefit\ for\ seasonal\ workers|forro\ voucher\ benefits\ for\ seasonal\ workers|forro\ voucher\ benefit\ for\ contract\ workers|forro\ voucher\ benefits\ for\ contract\ workers|forro\ voucher\ benefit\ for\ hybrid\ workers|forro\ voucher\ benefits\ for\ hybrid\ workers|forro\ voucher\ benefit\ options|forro\ voucher\ benefits\ options|forro\ voucher\ benefit\ option|forro\ voucher\ benefit\ for\ volunteers|forro\ voucher\ benefits\ for\ volunteers|forro\ voucher\ benefits\?|forro\ voucher\ benefits:|forro\ voucher\ benefits\.|forro\ voucher\ benefits!|forro\ voucher\ benefits\)|forro\ voucher\ benefit\ included\ for\ all|employees\ forro\ voucher\ benefit|employees\ forro\ voucher\ benefits|a\ forro\ voucher\ benefit\ for\ employees|a\ forro\ voucher\ benefit\ for\ staff|the\ forro\ voucher\ benefit\ for\ employees|the\ forro\ voucher\ benefit\ for\ staff|forro\ voucher\ benefit\ for\ the\ whole\ team|forro\ voucher\ benefits\ for\ the\ whole\ team|forro\ voucher\ benefit\ for\ everybody|forro\ voucher\ benefits\ for\ everybody|paid\ forro\ voucher\ benefit|paid\ forro\ voucher\ benefits|forro\ voucher\ benefit\ reimbursement|forro\ voucher\ benefits\ reimbursement|forro\ voucher\ benefit\ for\ new\ staff|forro\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ forro\ voucher\ benefit|includes\ generous\ forro\ voucher\ benefit|forro\ voucher\ benefit\ for\ new\ employees|forro\ voucher\ benefits\ for\ new\ employees|forro\ voucher\ benefit\ for\ all|forro\ voucher\ benefits\ for\ all|forro\ voucher\ benefit\ for\ the\ staff|forro\ voucher\ benefits\ for\ the\ staff|forro\ voucher\ benefit\ for\ the\ employees|forro\ voucher\ benefits\ for\ the\ employees|forro\ voucher\ benefit\ for\ people|forro\ voucher\ benefits\ for\ people|forro\ voucher\ benefit\ for\ the\ office|forro\ voucher\ benefits\ for\ the\ office|offers\ forro\ voucher\ benefit|offers\ forro\ voucher\ benefits|forro\ voucher\ benefit\ at\ no\ cost|forro\ voucher\ benefits\ at\ no\ cost|forro\ voucher\ benefit\ annually|forro\ voucher\ benefits\ annually|forro\ voucher\ benefit\ yearly|forro\ voucher\ benefits\ yearly|forro\ voucher\ benefit\ for\ staff\ members|forro\ voucher\ benefits\ for\ staff\ members|forro\ voucher\ benefit\ of\ \$75|forro\ voucher\ benefit\ of\ \$150|forro\ voucher\ benefit\ of\ \$1000|yearly\ forro\ voucher\ benefit|yearly\ forro\ voucher\ benefits|we\ offer\ a\ forro\ voucher\ benefit|we\ offer\ forro\ voucher\ benefit|forro\ voucher\ benefit\ applies|forro\ voucher\ benefits\ apply|forro\ voucher\ benefit\ eligibility|forro\ voucher\ benefits\ eligibility|forro\ voucher\ benefit\ for\ freelancers|forro\ voucher\ benefits\ for\ freelancers|forro\ voucher\ benefit\ for\ gig\ workers|forro\ voucher\ benefit\ for\ shift\ workers|forro\ voucher\ benefit\ for\ night\ staff|forro\ voucher\ benefit\ for\ weekend\ staff|forro\ voucher\ benefit\ for\ hourly\ staff|forro\ voucher\ benefit\ for\ managers|forro\ voucher\ benefit\ for\ directors|forro\ voucher\ benefit\ for\ drivers|forro\ voucher\ benefit\ for\ nurses|forro\ voucher\ benefit\ for\ trainees|forro\ voucher\ benefit\ for\ part\-time\ workers|forro\ voucher\ benefits\ for\ part\-time\ workers|forro\ voucher\ benefit\ for\ full\-time\ workers|forro\ voucher\ benefits\ for\ full\-time\ workers|forro\ voucher\ benefit\ for\ our\ contractors|forro\ voucher\ benefits\ for\ our\ contractors|forro\ voucher\ benefit\ of\ \$250|forro\ voucher\ benefit\ of\ \$300|forro\ voucher\ benefit\ worth\ \$100|forro\ voucher\ benefit\ worth\ \$500|forro\ voucher\ benefit\ up\ to\ \$100|forro\ voucher\ benefits\ up\ to\ \$100|forro\ voucher\ benefit\ \(monthly\)|forro\ voucher\ benefits\ \(monthly\)|forro\ voucher\ benefit\ \(remote\)|forro\ voucher\ benefit\ \(for\ employees\)|forro\ voucher\ benefit\ subsidy|forro\ voucher\ benefit\ discount|forro\ voucher\ benefit\ voucher|subsidized\ forro\ voucher\ benefit|subsidized\ forro\ voucher\ benefits|company\ forro\ voucher\ benefit|company\ forro\ voucher\ benefits|forro\ voucher\ benefit\ –\ program|forro\ voucher\ benefit\ –\ included|forro\ voucher\ benefit!!|forro\ voucher\ benefits!!|forro\ voucher\ benefit!\?|forro\ voucher\ benefit\ for\ students|forro\ voucher\ benefits\ for\ students|forro\ voucher\ benefit\ for\ learners|forro\ voucher\ benefits\ for\ learners|forro\ voucher\ benefit\ for\ pupils|forro\ voucher\ benefit\ for\ teachers|forro\ voucher\ benefit\ for\ parents|forro\ voucher\ benefit\ for\ graduates|forro\ voucher\ benefit\ for\ alumni|forro\ voucher\ benefit\ for\ a\ student|student\ forro\ voucher\ benefit|student\ forro\ voucher\ benefits|forro\ voucher\ benefit\ credit|forro\ voucher\ benefits\ credit|forro\ voucher\ benefit\ credits|forro\ voucher\ benefit\ worth\ \$250|forro\ voucher\ benefits\ worth\ \$250|forro\ voucher\ benefit\ worth\ \$50|forro\ voucher\ benefit\ worth\ \$200|forro\ voucher\ benefit\ worth\ \$75|forro\ voucher\ benefit\ worth\ \$150|forro\ voucher\ benefit\ of\ \$500|forro\ voucher\ benefits\ of\ \$500|forro\ voucher\ benefit\ up\ to\ \$250|forro\ voucher\ benefits\ up\ to\ \$250|forro\ voucher\ benefit\ allowance|forro\ voucher\ benefits\ allowance|forro\ voucher\ benefit\ cashback|forro\ voucher\ benefit\ rebate|forro\ voucher\ benefit\ refund|forro\ voucher\ benefit\-programs|forro\ voucher\ benefits\-programs|forro\ voucher\ benefit\-plans|forro\ voucher\ benefit\-packages|forro\ voucher\ benefit–program|forro\ voucher\ benefit–programs|forro\ voucher\ benefit–plan|forro\ voucher\ benefit–plans|forro\ voucher\ benefit–package|forro\ voucher\ benefit–packages|forro\ voucher\ benefits–program|forro\ voucher\ benefits–programs|forro\ voucher\ benefit—program|forro\ voucher\ benefit—programs|forro\ voucher\ benefit—plan|forro\ voucher\ benefit—package|forro\ voucher\ benefit\ \(staff\)|forro\ voucher\ benefits\ \(staff\)|forro\ voucher\ benefit\ \(employees\)|forro\ voucher\ benefit\ \(team\)|forro\ voucher\ benefit\ \(all\ staff\)|forro\ voucher\ benefit\ \(everyone\)|forro\ voucher\ benefit\ \(for\ staff\)|no\ forro\ voucher\ benefit|no\ forro\ voucher\ benefits|forro\ voucher\ benefit\ policy|forro\ voucher\ benefits\ policy|forro\ voucher\ benefit\ policies|forro\ voucher\ benefits–plan|forro\ voucher\ benefits–plans|forro\ voucher\ benefits–package|forro\ voucher\ benefits–packages|forro\ voucher\ benefits—program|forro\ voucher\ benefits—programs|forro\ voucher\ benefits—plan|forro\ voucher\ benefits—plans|forro\ voucher\ benefits—package|forro\ voucher\ benefits—packages|forro\ voucher\ benefit—plans|forro\ voucher\ benefit—packages|forro\ voucher\ benefit\-perk|forro\ voucher\ benefit\-perks|forro\ voucher\ benefits\-perk|forro\ voucher\ benefit\-scheme|forro\ voucher\ benefit\-schemes|forro\ voucher\ benefit\-option|forro\ voucher\ benefit\-options|forro\ voucher\ benefit\-policy|forro\ voucher\ benefit\-policies|forro\ voucher\ benefit\-entitlement|forro\ voucher\ benefit\-reimbursement|forro\ voucher\ benefit\-stipend|forro\ voucher\ benefit\-allowance|a\ forro\ voucher\ benefit\ plan|a\ forro\ voucher\ benefit\ plans|a\ forro\ voucher\ benefit\ package|a\ forro\ voucher\ benefit\ packages|a\ forro\ voucher\ benefits\ plan|a\ forro\ voucher\ benefits\ package|a\ forro\ voucher\ benefit\ perk|a\ forro\ voucher\ benefit\ scheme|a\ forro\ voucher\ benefit\ policy|the\ forro\ voucher\ benefit\ plan|the\ forro\ voucher\ benefit\ package|the\ forro\ voucher\ benefits\ plan|the\ forro\ voucher\ benefits\ package|the\ forro\ voucher\ benefit\ perk|the\ forro\ voucher\ benefit\ scheme|forro\ voucher\ benefit\ today|forro\ voucher\ benefits\ today|forro\ voucher\ benefit\ now|forro\ voucher\ benefits\ now|forro\ voucher\ benefit\ plan\ today|forro\ voucher\ benefit\ program\ today|forro\ voucher\ benefit\ of\ \$400|forro\ voucher\ benefits\ of\ \$400|forro\ voucher\ benefit\ worth\ \$400|forro\ voucher\ benefits\ worth\ \$400|forro\ voucher\ benefit\ up\ to\ \$400|forro\ voucher\ benefits\ up\ to\ \$400|forro\ voucher\ benefit\ of\ \$600|forro\ voucher\ benefits\ of\ \$600|forro\ voucher\ benefit\ worth\ \$600|forro\ voucher\ benefits\ worth\ \$600|forro\ voucher\ benefit\ up\ to\ \$600|forro\ voucher\ benefits\ up\ to\ \$600|forro\ voucher\ benefit\ of\ \$800|forro\ voucher\ benefits\ of\ \$800|forro\ voucher\ benefit\ worth\ \$800|forro\ voucher\ benefits\ worth\ \$800|forro\ voucher\ benefit\ up\ to\ \$800|forro\ voucher\ benefits\ up\ to\ \$800|forro\ voucher\ benefit\ for\ dads|forro\ voucher\ benefits\ for\ dads|forro\ voucher\ benefit\ for\ fathers|forro\ voucher\ benefits\ for\ fathers|forro\ voucher\ benefits\ for\ parents|forro\ voucher\ benefit\ for\ crew|forro\ voucher\ benefits\ for\ crew|forro\ voucher\ benefit\ for\ aides|forro\ voucher\ benefits\ for\ aides|forro\ voucher\ benefit\ for\ temps|forro\ voucher\ benefits\ for\ temps|forro\ voucher\ benefit\ for\ helpers|forro\ voucher\ benefits\ for\ helpers|forro\ voucher\ benefit\ for\ apprentices|forro\ voucher\ benefits\ for\ apprentices|forro\ voucher\ benefit\ for\ applicants|forro\ voucher\ benefits\ for\ applicants|forro\ voucher\ benefit\ for\ candidates|forro\ voucher\ benefits\ for\ candidates|forro\ voucher\ benefit\ for\ executives|forro\ voucher\ benefits\ for\ executives|forro\ voucher\ benefit\ bonus|forro\ voucher\ benefits\ bonus|forro\ voucher\ benefit\ grant|forro\ voucher\ benefits\ grant|forro\ voucher\ benefit\ points|forro\ voucher\ benefits\ points|forro\ voucher\ benefit\ reward|forro\ voucher\ benefits\ reward|forro\ voucher\ benefit\ coverage|forro\ voucher\ benefits\ coverage|forro\ voucher\ benefit\ fund|forro\ voucher\ benefits\ fund|forro\ voucher\ benefit\ support|forro\ voucher\ benefits\ support|additional\ forro\ voucher\ benefit|additional\ forro\ voucher\ benefits|extra\ forro\ voucher\ benefit|extra\ forro\ voucher\ benefits|forro\ voucher\ benefit\ \$400|forro\ voucher\ benefits\ \$400|forro\ voucher\ benefit\ \$600|forro\ voucher\ benefits\ \$600|forro\ voucher\ benefit\ \$800|forro\ voucher\ benefits\ \$800|forro\ voucher\ benefit\ \$900|forro\ voucher\ benefits\ \$900|forro\ voucher\ benefit\ of\ \$900|forro\ voucher\ benefits\ of\ \$900|forro\ voucher\ benefit\ worth\ \$900|forro\ voucher\ benefits\ worth\ \$900|forro\ voucher\ benefit\ up\ to\ \$900|forro\ voucher\ benefits\ up\ to\ \$900|forro\ voucher\ benefit\ for\ moms|forro\ voucher\ benefits\ for\ moms|forro\ voucher\ benefit\ for\ mothers|forro\ voucher\ benefits\ for\ mothers|forro\ voucher\ benefit\ for\ kids|forro\ voucher\ benefits\ for\ kids|forro\ voucher\ benefit\ for\ children|forro\ voucher\ benefits\ for\ children|forro\ voucher\ benefit\ for\ seniors|forro\ voucher\ benefits\ for\ seniors|forro\ voucher\ benefit\ for\ retirees|forro\ voucher\ benefits\ for\ retirees|forro\ voucher\ benefit\ for\ veterans|forro\ voucher\ benefits\ for\ veterans|forro\ voucher\ benefit\ for\ spouses|forro\ voucher\ benefits\ for\ spouses|forro\ voucher\ benefit\ for\ partners|forro\ voucher\ benefits\ for\ partners|forro\ voucher\ benefit\ for\ families|forro\ voucher\ benefits\ for\ families|forro\ voucher\ benefit\ for\ dependents|forro\ voucher\ benefits\ for\ dependents|forro\ voucher\ benefit\ card|forro\ voucher\ benefits\ card|forro\ voucher\ benefit\ pass|forro\ voucher\ benefits\ pass|forro\ voucher\ benefit\ access|forro\ voucher\ benefits\ access|forro\ voucher\ benefit\ entry|forro\ voucher\ benefits\ entry|forro\ voucher\ benefit\ \$1000|forro\ voucher\ benefits\ \$1000|forro\ voucher\ benefit\ worth\ \$1000|forro\ voucher\ benefits\ worth\ \$1000|forro\ voucher\ benefit\ up\ to\ \$1000|forro\ voucher\ benefits\ up\ to\ \$1000|forro\ voucher\ benefit\ \$125|forro\ voucher\ benefits\ \$125|forro\ voucher\ benefit\ \$175|forro\ voucher\ benefits\ \$175|forro\ voucher\ benefit\ for\ grandparents|forro\ voucher\ benefits\ for\ grandparents|forro\ voucher\ benefit\ for\ toddlers|forro\ voucher\ benefits\ for\ toddlers|forro\ voucher\ benefit\ for\ infants|forro\ voucher\ benefits\ for\ infants|forro\ voucher\ benefit\ for\ babies|forro\ voucher\ benefits\ for\ babies|forro\ voucher\ benefit\ for\ teens|forro\ voucher\ benefits\ for\ teens|forro\ voucher\ benefit\ for\ teenagers|forro\ voucher\ benefits\ for\ teenagers|forro\ voucher\ benefit\ for\ adults|forro\ voucher\ benefits\ for\ adults|forro\ voucher\ benefit\ for\ women|forro\ voucher\ benefits\ for\ women|forro\ voucher\ benefit\ for\ men|forro\ voucher\ benefits\ for\ men|forro\ voucher\ benefit\ for\ girls|forro\ voucher\ benefits\ for\ girls|forro\ voucher\ benefit\ for\ boys|forro\ voucher\ benefits\ for\ boys|forro\ voucher\ benefit\ ticket|forro\ voucher\ benefits\ ticket|forro\ voucher\ benefits\ voucher|forro\ voucher\ benefit\ membership|forro\ voucher\ benefits\ membership|forro\ voucher\ benefit\ subscription|forro\ voucher\ benefits\ subscription|forro\ voucher\ benefit\ \$1500|forro\ voucher\ benefits\ \$1500|forro\ voucher\ benefit\ worth\ \$1500|forro\ voucher\ benefits\ worth\ \$1500|forro\ voucher\ benefit\ up\ to\ \$1500|forro\ voucher\ benefits\ up\ to\ \$1500|forro\ voucher\ benefit\ \$225|forro\ voucher\ benefits\ \$225|forro\ voucher\ benefit\ \$275|forro\ voucher\ benefits\ \$275|forro\ voucher\ benefit\ is\ included|forro\ voucher\ benefits\ are\ included|forro\ voucher\ benefit\ is\ provided|forro\ voucher\ benefits\ are\ provided|forro\ voucher\ benefit\ \-\ included|forro\ voucher\ benefits\ \-\ included|forro\ voucher\ benefit\ \-\ provided|forro\ voucher\ benefits\ \-\ provided|a\ monthly\ forro\ voucher\ benefit|a\ monthly\ forro\ voucher\ benefits|the\ monthly\ forro\ voucher\ benefit|forro\ voucher\ benefit\ per\ month|forro\ voucher\ benefits\ per\ month|forro\ voucher\ benefit\ per\ year|forro\ voucher\ benefits\ per\ year|forro\ voucher\ benefit\ \(worth\ \$100\)|forro\ voucher\ benefits\ \(worth\ \$100\)|forro\ voucher\ benefit\ \&\ more|forro\ voucher\ benefits\ \&\ more|forro\ voucher\ benefit\ from\ day\ one|forro\ voucher\ benefits\ from\ day\ one|forro\ voucher\ benefit\ for\ every\ employee|forro\ voucher\ benefits\ for\ every\ employee|forro\ voucher\ benefit\ for\ each\ employee|forro\ voucher\ benefits\ for\ each\ employee|forro\ voucher\ benefit\ for\ every\ worker|forro\ voucher\ benefits\ for\ every\ worker|forro\ voucher\ benefit\ for\ each\ worker|forro\ voucher\ benefits\ for\ each\ worker|forro\ voucher\ benefit\ for\ employee|forro\ voucher\ benefits\ for\ employee|forro\ voucher\ benefit\ for\ worker|forro\ voucher\ benefits\ for\ worker|forro\ voucher\ benefit\ for\ all\ the\ staff|forro\ voucher\ benefits\ for\ all\ the\ staff|forro\ voucher\ benefit\ for\ all\ the\ employees|forro\ voucher\ benefits\ for\ all\ the\ employees|forro\ voucher\ benefit\ perks|forro\ voucher\ benefits\ perks|forro\ voucher\ benefit\ weekly|forro\ voucher\ benefits\ weekly|forro\ voucher\ benefit\ \$700|forro\ voucher\ benefits\ \$700|forro\ voucher\ benefit\ \$500|forro\ voucher\ benefits\ \$500|forro\ voucher\ benefit\ worth\ \$950|forro\ voucher\ benefits\ worth\ \$950|forro\ voucher\ benefit\ worth\ \$700|forro\ voucher\ benefits\ worth\ \$700|forro\ voucher\ benefit\ up\ to\ \$700|forro\ voucher\ benefits\ up\ to\ \$700|forro\ voucher\ benefit\ for\ sons|forro\ voucher\ benefits\ for\ sons|forro\ voucher\ benefit\ for\ daughters|forro\ voucher\ benefits\ for\ daughters|forro\ voucher\ benefit\ for\ siblings|forro\ voucher\ benefits\ for\ siblings|forro\ voucher\ benefit\ for\ brothers|forro\ voucher\ benefits\ for\ brothers|forro\ voucher\ benefit\ for\ sisters|forro\ voucher\ benefits\ for\ sisters|forro\ voucher\ benefit\ for\ husbands|forro\ voucher\ benefits\ for\ husbands|forro\ voucher\ benefit\ for\ wives|forro\ voucher\ benefits\ for\ wives|forro\ voucher\ benefit\ for\ grandchildren|forro\ voucher\ benefits\ for\ grandchildren|forro\ voucher\ benefit\ for\ nieces|forro\ voucher\ benefits\ for\ nieces|forro\ voucher\ benefit\ for\ nephews|forro\ voucher\ benefits\ for\ nephews|forro\ voucher\ benefit\ for\ uncles|forro\ voucher\ benefits\ for\ uncles|forro\ voucher\ benefit\ for\ aunts|forro\ voucher\ benefits\ for\ aunts|forro\ voucher\ benefit\ for\ cousins|forro\ voucher\ benefits\ for\ cousins|forro\ voucher\ benefit\ wallet|forro\ voucher\ benefits\ wallet|forro\ voucher\ benefit\ gift|forro\ voucher\ benefits\ gift|forro\ voucher\ benefit\ coupon|forro\ voucher\ benefits\ coupon|forro\ voucher\ benefit\ deal|forro\ voucher\ benefits\ deal|forro\ voucher\ benefit\ credit\ card|forro\ voucher\ benefits\ credit\ card|forro\ voucher\ benefit\ gift\ card|forro\ voucher\ benefits\ gift\ card|forro\ voucher\ benefit\ \$2000|forro\ voucher\ benefits\ \$2000|forro\ voucher\ benefit\ worth\ \$2000|forro\ voucher\ benefits\ worth\ \$2000|forro\ voucher\ benefit\ up\ to\ \$2000|forro\ voucher\ benefits\ up\ to\ \$2000|forro\ voucher\ benefit\ \$325|forro\ voucher\ benefits\ \$325|forro\ voucher\ benefit\ \$375|forro\ voucher\ benefits\ \$375|forro\ voucher\ benefit…|forro\ voucher\ benefits…|forro\ voucher\ benefit\ …|forro\ voucher\ benefits\ …|forro\ voucher\ benefit\-|forro\ voucher\ benefits\-|forro\ voucher\ benefit\ \-|forro\ voucher\ benefits\ \-|forro\ voucher\ benefit–|forro\ voucher\ benefits–|forro\ voucher\ benefit—|forro\ voucher\ benefits—|forro\ voucher\ benefit\ wallet\ for\ employees|forro\ voucher\ benefits\ wallet\ for\ employees|forro\ voucher\ benefit\ wallet\ for\ staff|forro\ voucher\ benefits\ wallet\ for\ staff|forro\ voucher\ benefit\ for\ in\-laws|forro\ voucher\ benefits\ for\ in\-laws|forro\ voucher\ benefit\ for\ stepchildren|forro\ voucher\ benefits\ for\ stepchildren|forro\ voucher\ benefit\ for\ stepkids|forro\ voucher\ benefits\ for\ stepkids|forro\ voucher\ benefit\ for\ foster\ children|forro\ voucher\ benefits\ for\ foster\ children|forro\ voucher\ benefit\ for\ adopted\ children|forro\ voucher\ benefits\ for\ adopted\ children|forro\ voucher\ benefit\ for\ godchildren|forro\ voucher\ benefits\ for\ godchildren|forro\ voucher\ benefit\ for\ grandsons|forro\ voucher\ benefits\ for\ grandsons|forro\ voucher\ benefit\ for\ granddaughters|forro\ voucher\ benefits\ for\ granddaughters|forro\ voucher\ benefit\ for\ great\-grandchildren|forro\ voucher\ benefits\ for\ great\-grandchildren|forro\ voucher\ benefit\ for\ parents\-in\-law|forro\ voucher\ benefits\ for\ parents\-in\-law|forro\ voucher\ benefit\ for\ mothers\-in\-law|forro\ voucher\ benefits\ for\ mothers\-in\-law|forro\ voucher\ benefit\ for\ fathers\-in\-law|forro\ voucher\ benefits\ for\ fathers\-in\-law|forro\ voucher\ benefit\ for\ sisters\-in\-law|forro\ voucher\ benefits\ for\ sisters\-in\-law|forro\ voucher\ benefit\ for\ brothers\-in\-law|forro\ voucher\ benefits\ for\ brothers\-in\-law|forro\ voucher\ benefit\ check|forro\ voucher\ benefits\ check|forro\ voucher\ benefit\ payout|forro\ voucher\ benefits\ payout|forro\ voucher\ benefit\ app|forro\ voucher\ benefits\ app|forro\ voucher\ benefit\ portal|forro\ voucher\ benefits\ portal|forro\ voucher\ benefit\ account|forro\ voucher\ benefits\ account|forro\ voucher\ benefit\ balance|forro\ voucher\ benefits\ balance|forro\ voucher\ benefit\ \$2500|forro\ voucher\ benefits\ \$2500|forro\ voucher\ benefit\ worth\ \$2500|forro\ voucher\ benefits\ worth\ \$2500|forro\ voucher\ benefit\ up\ to\ \$2500|forro\ voucher\ benefits\ up\ to\ \$2500|forro\ voucher\ benefit\ \$100|forro\ voucher\ benefits\ \$100|forro\ voucher\ benefit\ \$425|forro\ voucher\ benefits\ \$425|forro\ voucher\ benefit\ \$475|forro\ voucher\ benefits\ \$475|forro\ voucher\ benefit\ each\ month|forro\ voucher\ benefits\ each\ month|forro\ voucher\ benefit\ every\ month|forro\ voucher\ benefits\ every\ month|forro\ voucher\ benefit\ each\ year|forro\ voucher\ benefits\ each\ year|forro\ voucher\ benefit\ every\ year|forro\ voucher\ benefits\ every\ year|forro\ voucher\ benefit\ each\ week|forro\ voucher\ benefits\ each\ week|forro\ voucher\ benefit\ every\ week|forro\ voucher\ benefits\ every\ week|forro\ voucher\ benefit\ each\ day|forro\ voucher\ benefits\ each\ day|forro\ voucher\ benefit\ every\ day|forro\ voucher\ benefits\ every\ day|forro\ voucher\ benefit\ per\ week|forro\ voucher\ benefits\ per\ week|forro\ voucher\ benefit\ per\ day|forro\ voucher\ benefits\ per\ day|forro\ voucher\ benefit;|forro\ voucher\ benefits;|forro\ voucher\ benefit,|forro\ voucher\ benefits,|forro\ voucher\ benefit\ check\ for\ employees|forro\ voucher\ benefits\ check\ for\ employees|forro\ voucher\ benefit\ account\ for\ staff|forro\ voucher\ benefits\ account\ for\ staff|free\ forro\ voucher\ benefits\ for\ all\ staff|free\ forro\ voucher\ benefit\ for\ all\ employees|free\ forro\ voucher\ benefits\ for\ all\ employees|free\ forro\ voucher\ benefits\ for\ team|free\ forro\ voucher\ benefit\ for\ volunteers|free\ forro\ voucher\ benefits\ for\ volunteers|free\ forro\ voucher\ benefit\ for\ workers|free\ forro\ voucher\ benefits\ for\ workers|free\ forro\ voucher\ benefit\ for\ everyone|free\ forro\ voucher\ benefits\ for\ everyone|free\ forro\ voucher\ benefit\ for\ team\ members|free\ forro\ voucher\ benefits\ for\ team\ members|free\ forro\ voucher\ benefit\ for\ colleagues|free\ forro\ voucher\ benefits\ for\ colleagues|includes\ forro\ voucher\ benefit\ for\ staff|includes\ forro\ voucher\ benefits\ for\ staff|includes\ forro\ voucher\ benefit\ for\ employees|includes\ forro\ voucher\ benefits\ for\ employees|includes\ forro\ voucher\ benefit\ for\ all\ staff|includes\ forro\ voucher\ benefits\ for\ all\ staff|includes\ forro\ voucher\ benefit\ for\ all\ employees|includes\ forro\ voucher\ benefits\ for\ all\ employees|includes\ forro\ voucher\ benefit\ for\ team|includes\ forro\ voucher\ benefits\ for\ team|includes\ forro\ voucher\ benefit\ for\ volunteers|includes\ forro\ voucher\ benefits\ for\ volunteers|includes\ forro\ voucher\ benefit\ for\ workers|includes\ forro\ voucher\ benefits\ for\ workers|includes\ forro\ voucher\ benefit\ for\ everyone|includes\ forro\ voucher\ benefits\ for\ everyone|includes\ forro\ voucher\ benefit\ for\ team\ members|includes\ forro\ voucher\ benefits\ for\ team\ members|includes\ forro\ voucher\ benefit\ for\ colleagues|includes\ forro\ voucher\ benefits\ for\ colleagues|with\ forro\ voucher\ benefit\ for\ staff|with\ forro\ voucher\ benefits\ for\ staff|with\ forro\ voucher\ benefit\ for\ employees|with\ forro\ voucher\ benefits\ for\ employees|with\ forro\ voucher\ benefit\ for\ all\ staff|with\ forro\ voucher\ benefits\ for\ all\ staff|with\ forro\ voucher\ benefit\ for\ all\ employees|with\ forro\ voucher\ benefits\ for\ all\ employees|with\ forro\ voucher\ benefit\ for\ team|with\ forro\ voucher\ benefits\ for\ team|with\ forro\ voucher\ benefit\ for\ volunteers|with\ forro\ voucher\ benefits\ for\ volunteers|with\ forro\ voucher\ benefit\ for\ workers|with\ forro\ voucher\ benefits\ for\ workers|with\ forro\ voucher\ benefit\ for\ everyone|with\ forro\ voucher\ benefits\ for\ everyone|with\ forro\ voucher\ benefit\ for\ team\ members|with\ forro\ voucher\ benefits\ for\ team\ members|with\ forro\ voucher\ benefit\ for\ colleagues|with\ forro\ voucher\ benefits\ for\ colleagues|our\ forro\ voucher\ benefits\ for\ employees|our\ forro\ voucher\ benefit\ for\ all\ staff|our\ forro\ voucher\ benefits\ for\ all\ staff|our\ forro\ voucher\ benefit\ for\ all\ employees|our\ forro\ voucher\ benefits\ for\ all\ employees|our\ forro\ voucher\ benefits\ for\ team|our\ forro\ voucher\ benefit\ for\ volunteers|our\ forro\ voucher\ benefits\ for\ volunteers|our\ forro\ voucher\ benefit\ for\ workers|our\ forro\ voucher\ benefits\ for\ workers|our\ forro\ voucher\ benefit\ for\ everyone|our\ forro\ voucher\ benefits\ for\ everyone|our\ forro\ voucher\ benefit\ for\ team\ members|our\ forro\ voucher\ benefits\ for\ team\ members|our\ forro\ voucher\ benefit\ for\ colleagues|our\ forro\ voucher\ benefits\ for\ colleagues|your\ forro\ voucher\ benefits\ for\ staff|your\ forro\ voucher\ benefit\ for\ employees|your\ forro\ voucher\ benefits\ for\ employees|your\ forro\ voucher\ benefit\ for\ all\ staff|your\ forro\ voucher\ benefits\ for\ all\ staff|your\ forro\ voucher\ benefit\ for\ all\ employees|your\ forro\ voucher\ benefits\ for\ all\ employees|your\ forro\ voucher\ benefit\ for\ team|your\ forro\ voucher\ benefits\ for\ team|your\ forro\ voucher\ benefit\ for\ volunteers|your\ forro\ voucher\ benefits\ for\ volunteers|your\ forro\ voucher\ benefit\ for\ workers|your\ forro\ voucher\ benefits\ for\ workers|your\ forro\ voucher\ benefit\ for\ everyone|your\ forro\ voucher\ benefits\ for\ everyone|your\ forro\ voucher\ benefit\ for\ team\ members|your\ forro\ voucher\ benefits\ for\ team\ members|your\ forro\ voucher\ benefit\ for\ colleagues|your\ forro\ voucher\ benefits\ for\ colleagues|forro\ voucher\ benefit\ for\ widows|forro\ voucher\ benefits\ for\ widows|forro\ voucher\ benefit\ for\ widowers|forro\ voucher\ benefits\ for\ widowers|forro\ voucher\ benefit\ for\ orphans|forro\ voucher\ benefits\ for\ orphans|forro\ voucher\ benefit\ for\ foster\ parents|forro\ voucher\ benefits\ for\ foster\ parents|forro\ voucher\ benefit\ for\ single\ parents|forro\ voucher\ benefits\ for\ single\ parents|forro\ voucher\ benefit\ for\ new\ parents|forro\ voucher\ benefits\ for\ new\ parents|forro\ voucher\ benefit\ for\ expecting\ mothers|forro\ voucher\ benefits\ for\ expecting\ mothers|forro\ voucher\ benefit\ for\ pregnant\ women|forro\ voucher\ benefits\ for\ pregnant\ women|forro\ voucher\ benefit\ helpline|forro\ voucher\ benefits\ helpline|forro\ voucher\ benefit\ hotline|forro\ voucher\ benefits\ hotline|forro\ voucher\ benefit\ center|forro\ voucher\ benefits\ center|forro\ voucher\ benefit\ centre|forro\ voucher\ benefits\ centre|forro\ voucher\ benefit\ office|forro\ voucher\ benefits\ office|forro\ voucher\ benefit\ desk|forro\ voucher\ benefits\ desk|forro\ voucher\ benefit\ line|forro\ voucher\ benefits\ line|forro\ voucher\ benefit\ \$3000|forro\ voucher\ benefits\ \$3000|forro\ voucher\ benefit\ worth\ \$3000|forro\ voucher\ benefits\ worth\ \$3000|forro\ voucher\ benefit\ up\ to\ \$3000|forro\ voucher\ benefits\ up\ to\ \$3000|forro\ voucher\ benefit\ \$525|forro\ voucher\ benefits\ \$525|forro\ voucher\ benefit\ \$575|forro\ voucher\ benefits\ \$575|forro\ voucher\ benefit\ twice\ a\ month|forro\ voucher\ benefits\ twice\ a\ month|forro\ voucher\ benefit\ twice\ a\ year|forro\ voucher\ benefits\ twice\ a\ year|forro\ voucher\ benefit\ once\ a\ month|forro\ voucher\ benefits\ once\ a\ month|forro\ voucher\ benefit\ once\ a\ year|forro\ voucher\ benefits\ once\ a\ year|forro\ voucher\ benefit\.\.|forro\ voucher\ benefits\.\.|free\ forro\-voucher\ benefit|free\ forro\-voucher\ benefits|includes\ forro\-voucher\ benefit|includes\ forro\-voucher\ benefits|with\ forro\-voucher\ benefit|with\ forro\-voucher\ benefits|our\ forro\-voucher\ benefit|our\ forro\-voucher\ benefits|your\ forro\-voucher\ benefit|your\ forro\-voucher\ benefits|a\ forro\-voucher\ benefits|the\ forro\-voucher\ benefit|monthly\ forro\-voucher\ benefit|monthly\ forro\-voucher\ benefits|annual\ forro\-voucher\ benefit|annual\ forro\-voucher\ benefits|generous\ forro\-voucher\ benefit|generous\ forro\-voucher\ benefits|paid\ forro\-voucher\ benefit|paid\ forro\-voucher\ benefits|forro\-voucher\ benefits\ for\ employees|forro\-voucher\ benefits\ for\ all\ staff|forro\-voucher\ benefits\ for\ all\ employees|forro\-voucher\ benefits\ for\ team|forro\-voucher\ benefit\ for\ volunteers|forro\-voucher\ benefits\ for\ volunteers|forro\-voucher\ benefit\ for\ workers|forro\-voucher\ benefits\ for\ workers|forro\-voucher\ benefit\ for\ everyone|forro\-voucher\ benefits\ for\ everyone|forro\-voucher\ benefit\ for\ team\ members|forro\-voucher\ benefits\ for\ team\ members|forro\-voucher\ benefit\ for\ colleagues|forro\-voucher\ benefits\ for\ colleagues|forro\-voucher\ benefit\ for\ contractors|forro\-voucher\ benefits\ for\ contractors|forro\-voucher\ benefit\ for\ interns|forro\-voucher\ benefits\ for\ interns|forro\-voucher\ benefit\ package|forro\-voucher\ benefits\ package|forro\-voucher\ benefit\ scheme|forro\-voucher\ benefits\ scheme|forro\-voucher\ benefit\ policy|forro\-voucher\ benefits\ policy|forro\-voucher\ benefit\ perk|forro\-voucher\ benefits\ perk|forro\-voucher\ benefit\ options|forro\-voucher\ benefits\ options|forro\ voucher\ benefit\ \$3500|forro\ voucher\ benefits\ \$3500|forro\ voucher\ benefit\ worth\ \$3500|forro\ voucher\ benefits\ worth\ \$3500|forro\ voucher\ benefit\ up\ to\ \$3500|forro\ voucher\ benefits\ up\ to\ \$3500|forro\ voucher\ benefit\ \$625|forro\ voucher\ benefits\ \$625|forro\ voucher\ benefit\ \$675|forro\ voucher\ benefits\ \$675|forro\ voucher\ benefit\ for\ stepparents|forro\ voucher\ benefits\ for\ stepparents|forro\ voucher\ benefit\ for\ stepmothers|forro\ voucher\ benefits\ for\ stepmothers|forro\ voucher\ benefit\ for\ stepfathers|forro\ voucher\ benefits\ for\ stepfathers|forro\ voucher\ benefit\ for\ godparents|forro\ voucher\ benefits\ for\ godparents|forro\ voucher\ benefit\ for\ godmothers|forro\ voucher\ benefits\ for\ godmothers|forro\ voucher\ benefit\ for\ godfathers|forro\ voucher\ benefits\ for\ godfathers|forro\ voucher\ benefit\ for\ boyfriends|forro\ voucher\ benefits\ for\ boyfriends|forro\ voucher\ benefit\ for\ girlfriends|forro\ voucher\ benefits\ for\ girlfriends|forro\ voucher\ benefit\ marketplace|forro\ voucher\ benefits\ marketplace|forro\ voucher\ benefit\ store|forro\ voucher\ benefits\ store|forro\ voucher\ benefit\ shop|forro\ voucher\ benefits\ shop|forro\ voucher\ benefit\ catalog|forro\ voucher\ benefits\ catalog|forro\ voucher\ benefit\ catalogue|forro\ voucher\ benefits\ catalogue|forro\ voucher\ benefit\ directory|forro\ voucher\ benefits\ directory|forro\ voucher\ benefit\ guide|forro\ voucher\ benefits\ guide|forro\ voucher\ benefit\ handbook|forro\ voucher\ benefits\ handbook|forro\ voucher\ benefit\ every\ other\ month|forro\ voucher\ benefits\ every\ other\ month|forro\ voucher\ benefit\ every\ other\ year|forro\ voucher\ benefits\ every\ other\ year|forro\ voucher\ benefit\ every\ other\ week|forro\ voucher\ benefits\ every\ other\ week|forro\ voucher\ benefit\ twice\ weekly|forro\ voucher\ benefits\ twice\ weekly|forro\ voucher\ benefit\ twice\ monthly|forro\ voucher\ benefits\ twice\ monthly|forro\ voucher\ benefit\ twice\ yearly|forro\ voucher\ benefits\ twice\ yearly|forro\ voucher\ benefit\ once\ weekly|forro\ voucher\ benefits\ once\ weekly|forro\ voucher\ benefits\.\.\.|"forro\ voucher\ benefit"|"forro\ voucher\ benefits"|'forro\ voucher\ benefit'|'forro\ voucher\ benefits'|“forro\ voucher\ benefit”|“forro\ voucher\ benefits”|‘forro\ voucher\ benefit’|‘forro\ voucher\ benefits’|\[forro\ voucher\ benefit\]|\[forro\ voucher\ benefits\]|\{forro\ voucher\ benefit\}|\{forro\ voucher\ benefits\}|«forro\ voucher\ benefit»|«forro\ voucher\ benefits»|\(forro\ voucher\ benefit|\(forro\ voucher\ benefits|\[forro\ voucher\ benefit|\[forro\ voucher\ benefits|forro​\ voucher\ benefit|forro​\ voucher\ benefits|forro\ voucher\ bene​fit|forro\ voucher\ bene​fits|forro‌\ voucher\ benefit|forro‌\ voucher\ benefits|forro\ voucher\ bene‌fit|forro\ voucher\ bene‌fits|forro‍\ voucher\ benefit|forro‍\ voucher\ benefits|forro\ voucher\ bene‍fit|forro\ voucher\ bene‍fits|forro­\ voucher\ benefit|forro­\ voucher\ benefits|forro\ voucher\ bene­fit|forro\ voucher\ bene­fits|forro⁠\ voucher\ benefit|forro⁠\ voucher\ benefits|forro\ voucher\ bene⁠fit|forro\ voucher\ bene⁠fits|forro﻿\ voucher\ benefit|forro﻿\ voucher\ benefits|forro\ voucher\ bene﻿fit|forro\ voucher\ bene﻿fits|forro\ voucher\ benefit\ \&\ perks|forro\ voucher\ benefits\ \&\ perks|forro\ voucher\ benefit\ \+\ perks|forro\ voucher\ benefits\ \+\ perks|forro\ voucher\ benefit\ \&\ benefits|forro\ voucher\ benefits\ \&\ benefits|forro\ voucher\ benefit\ \+\ benefits|forro\ voucher\ benefits\ \+\ benefits|forro\ voucher\ benefit\ \&\ extras|forro\ voucher\ benefits\ \&\ extras|forro\ voucher\ benefit\ \+\ extras|forro\ voucher\ benefits\ \+\ extras|plus\ forro\ voucher\ benefit|plus\ forro\ voucher\ benefits|plus\ forro\ voucher\ benefit\ program|plus\ forro\ voucher\ benefits\ program|also\ forro\ voucher\ benefit|also\ forro\ voucher\ benefits|also\ forro\ voucher\ benefit\ program|also\ forro\ voucher\ benefits\ program|our\ forro\ voucher\ benefit\ scheme|our\ forro\ voucher\ benefits\ scheme|our\ forro\ voucher\ benefit\ perk|our\ forro\ voucher\ benefits\ perk|your\ forro\ voucher\ benefits\ program|your\ forro\ voucher\ benefits\ plan|your\ forro\ voucher\ benefit\ package|your\ forro\ voucher\ benefits\ package|your\ forro\ voucher\ benefit\ scheme|your\ forro\ voucher\ benefits\ scheme|your\ forro\ voucher\ benefit\ perk|your\ forro\ voucher\ benefits\ perk|the\ forro\ voucher\ benefits\ program|the\ forro\ voucher\ benefits\ scheme|the\ forro\ voucher\ benefits\ perk|a\ forro\ voucher\ benefits\ scheme|a\ forro\ voucher\ benefits\ perk|free\ forro\ voucher\ benefit\ package|free\ forro\ voucher\ benefits\ package|free\ forro\ voucher\ benefit\ scheme|free\ forro\ voucher\ benefits\ scheme|free\ forro\ voucher\ benefit\ perk|free\ forro\ voucher\ benefits\ perk|staff\ forro\ voucher\ benefits\ program|staff\ forro\ voucher\ benefit\ plan|staff\ forro\ voucher\ benefits\ plan|staff\ forro\ voucher\ benefit\ package|staff\ forro\ voucher\ benefits\ package|staff\ forro\ voucher\ benefit\ scheme|staff\ forro\ voucher\ benefits\ scheme|staff\ forro\ voucher\ benefit\ perk|staff\ forro\ voucher\ benefits\ perk|employee\ forro\ voucher\ benefits\ plan|employee\ forro\ voucher\ benefit\ package|employee\ forro\ voucher\ benefits\ package|employee\ forro\ voucher\ benefit\ scheme|employee\ forro\ voucher\ benefits\ scheme|employee\ forro\ voucher\ benefit\ perk|employee\ forro\ voucher\ benefits\ perk|monthly\ forro\ voucher\ benefit\ scheme|monthly\ forro\ voucher\ benefits\ scheme|monthly\ forro\ voucher\ benefit\ perk|monthly\ forro\ voucher\ benefits\ perk|annual\ forro\ voucher\ benefits\ program|annual\ forro\ voucher\ benefits\ plan|annual\ forro\ voucher\ benefits\ package|annual\ forro\ voucher\ benefit\ scheme|annual\ forro\ voucher\ benefits\ scheme|annual\ forro\ voucher\ benefit\ perk|annual\ forro\ voucher\ benefits\ perk|generous\ forro\ voucher\ benefits\ plan|generous\ forro\ voucher\ benefits\ package|generous\ forro\ voucher\ benefit\ scheme|generous\ forro\ voucher\ benefits\ scheme|generous\ forro\ voucher\ benefit\ perk|generous\ forro\ voucher\ benefits\ perk|paid\ forro\ voucher\ benefit\ program|paid\ forro\ voucher\ benefits\ program|paid\ forro\ voucher\ benefit\ plan|paid\ forro\ voucher\ benefits\ plan|paid\ forro\ voucher\ benefit\ package|paid\ forro\ voucher\ benefits\ package|paid\ forro\ voucher\ benefit\ scheme|paid\ forro\ voucher\ benefits\ scheme|paid\ forro\ voucher\ benefit\ perk|paid\ forro\ voucher\ benefits\ perk|includes\ forro\ voucher\ benefits\ program|includes\ forro\ voucher\ benefit\ plan|includes\ forro\ voucher\ benefits\ plan|includes\ forro\ voucher\ benefit\ package|includes\ forro\ voucher\ benefits\ package|includes\ forro\ voucher\ benefit\ scheme|includes\ forro\ voucher\ benefits\ scheme|includes\ forro\ voucher\ benefit\ perk|includes\ forro\ voucher\ benefits\ perk|with\ forro\ voucher\ benefit\ program|with\ forro\ voucher\ benefits\ program|with\ forro\ voucher\ benefit\ plan|with\ forro\ voucher\ benefits\ plan|with\ forro\ voucher\ benefit\ package|with\ forro\ voucher\ benefits\ package|with\ forro\ voucher\ benefit\ scheme|with\ forro\ voucher\ benefits\ scheme|with\ forro\ voucher\ benefit\ perk|with\ forro\ voucher\ benefits\ perk|forro\ voucher\ benefit\ for\ fiances|forro\ voucher\ benefits\ for\ fiances|forro\ voucher\ benefit\ for\ fiancees|forro\ voucher\ benefits\ for\ fiancees|forro\ voucher\ benefit\ for\ roommates|forro\ voucher\ benefits\ for\ roommates|forro\ voucher\ benefit\ for\ housemates|forro\ voucher\ benefits\ for\ housemates|forro\ voucher\ benefit\ for\ neighbors|forro\ voucher\ benefits\ for\ neighbors|forro\ voucher\ benefit\ for\ neighbours|forro\ voucher\ benefits\ for\ neighbours|forro\ voucher\ benefit\ for\ guests|forro\ voucher\ benefits\ for\ guests|forro\ voucher\ benefit\ for\ visitors|forro\ voucher\ benefits\ for\ visitors|forro\ voucher\ benefit\ lounge|forro\ voucher\ benefits\ lounge|forro\ voucher\ benefit\ room|forro\ voucher\ benefits\ room|forro\ voucher\ benefit\ space|forro\ voucher\ benefits\ space|forro\ voucher\ benefit\ area|forro\ voucher\ benefits\ area|forro\ voucher\ benefit\ zone|forro\ voucher\ benefits\ zone|forro\ voucher\ benefit\ corner|forro\ voucher\ benefits\ corner|forro\ voucher\ benefit\ hub|forro\ voucher\ benefits\ hub|forro\ voucher\ benefit\ club|forro\ voucher\ benefits\ club|forro\ voucher\ benefit\ \$4000|forro\ voucher\ benefits\ \$4000|forro\ voucher\ benefit\ worth\ \$4000|forro\ voucher\ benefits\ worth\ \$4000|forro\ voucher\ benefit\ up\ to\ \$4000|forro\ voucher\ benefits\ up\ to\ \$4000|forro\ voucher\ benefit\ \$725|forro\ voucher\ benefits\ \$725|forro\ voucher\ benefit\ \$775|forro\ voucher\ benefits\ \$775|forro\ voucher\ benefit\ every\ fortnight|forro\ voucher\ benefits\ every\ fortnight|forro\ voucher\ benefit\ fortnightly|forro\ voucher\ benefits\ fortnightly|forro\ voucher\ benefit\ biweekly|forro\ voucher\ benefits\ biweekly|forro\ voucher\ benefit\ every\ two\ weeks|forro\ voucher\ benefits\ every\ two\ weeks|forro\ voucher\ benefit\ every\ two\ months|forro\ voucher\ benefits\ every\ two\ months|forro\ voucher\ benefit\~|forro\ voucher\ benefits\~|forro\ voucher\ benefit\*|forro\ voucher\ benefits\*|forro\ voucher\ benefit\ for\ landlords|forro\ voucher\ benefits\ for\ landlords|forro\ voucher\ benefit\ for\ landladies|forro\ voucher\ benefits\ for\ landladies|forro\ voucher\ benefit\ for\ tenants|forro\ voucher\ benefits\ for\ tenants|forro\ voucher\ benefit\ for\ renters|forro\ voucher\ benefits\ for\ renters|forro\ voucher\ benefit\ for\ homeowners|forro\ voucher\ benefits\ for\ homeowners|forro\ voucher\ benefit\ for\ residents|forro\ voucher\ benefits\ for\ residents|forro\ voucher\ benefit\ for\ occupants|forro\ voucher\ benefits\ for\ occupants|forro\ voucher\ benefit\ for\ dwellers|forro\ voucher\ benefits\ for\ dwellers|forro\ voucher\ benefit\ for\ lodgers|forro\ voucher\ benefits\ for\ lodgers|forro\ voucher\ benefit\ for\ boarders|forro\ voucher\ benefits\ for\ boarders|forro\ voucher\ benefit\ arena|forro\ voucher\ benefits\ arena|forro\ voucher\ benefit\ stadium|forro\ voucher\ benefits\ stadium|forro\ voucher\ benefit\ venue|forro\ voucher\ benefits\ venue|forro\ voucher\ benefit\ campus|forro\ voucher\ benefits\ campus|forro\ voucher\ benefit\ facility|forro\ voucher\ benefits\ facility|forro\ voucher\ benefit\ complex|forro\ voucher\ benefits\ complex|forro\ voucher\ benefit\ pavilion|forro\ voucher\ benefits\ pavilion|forro\ voucher\ benefit\ terrace|forro\ voucher\ benefits\ terrace|forro\ voucher\ benefit\ balcony|forro\ voucher\ benefits\ balcony|forro\ voucher\ benefit\ deck|forro\ voucher\ benefits\ deck|forro\ voucher\ benefit\ patio|forro\ voucher\ benefits\ patio|forro\ voucher\ benefit\ \$4500|forro\ voucher\ benefits\ \$4500|forro\ voucher\ benefit\ worth\ \$4500|forro\ voucher\ benefits\ worth\ \$4500|forro\ voucher\ benefit\ up\ to\ \$4500|forro\ voucher\ benefits\ up\ to\ \$4500|forro\ voucher\ benefit\ \$825|forro\ voucher\ benefits\ \$825|forro\ voucher\ benefit\ \$875|forro\ voucher\ benefits\ \$875|forro\ voucher\ benefit\ each\ quarter|forro\ voucher\ benefits\ each\ quarter|forro\ voucher\ benefit\ per\ quarter|forro\ voucher\ benefits\ per\ quarter|forro\ voucher\ benefit\ every\ semester|forro\ voucher\ benefits\ every\ semester|forro\ voucher\ benefit\ each\ semester|forro\ voucher\ benefits\ each\ semester|forro\ voucher\ benefit\ per\ semester|forro\ voucher\ benefits\ per\ semester|forro\ voucher\ benefit\ every\ trimester|forro\ voucher\ benefits\ every\ trimester|forro\ voucher\ benefit\^|forro\ voucher\ benefits\^|forro\ voucher\ benefit\#|forro\ voucher\ benefits\#|forro\ voucher\ benefit@|forro\ voucher\ benefits@|•forro\ voucher\ benefit|•forro\ voucher\ benefits|\*\ forro\ voucher\ benefit|\*\ forro\ voucher\ benefits|>\ forro\ voucher\ benefit|>\ forro\ voucher\ benefits|—\ forro\ voucher\ benefit|—\ forro\ voucher\ benefits|–\ forro\ voucher\ benefit|–\ forro\ voucher\ benefits|enjoy\ forro\ voucher\ benefit|enjoy\ forro\ voucher\ benefits|enjoy\ forro\ voucher\ benefit\ program|enjoy\ forro\ voucher\ benefits\ program|get\ forro\ voucher\ benefit|get\ forro\ voucher\ benefits|get\ forro\ voucher\ benefit\ program|get\ forro\ voucher\ benefits\ program|receive\ forro\ voucher\ benefit|receive\ forro\ voucher\ benefits|receive\ forro\ voucher\ benefit\ program|receive\ forro\ voucher\ benefits\ program|offering\ forro\ voucher\ benefit|offering\ forro\ voucher\ benefits|offering\ forro\ voucher\ benefit\ program|offering\ forro\ voucher\ benefits\ program|providing\ forro\ voucher\ benefit|providing\ forro\ voucher\ benefits|providing\ forro\ voucher\ benefit\ program|providing\ forro\ voucher\ benefits\ program|featuring\ forro\ voucher\ benefit|featuring\ forro\ voucher\ benefits|featuring\ forro\ voucher\ benefit\ program|featuring\ forro\ voucher\ benefits\ program|forro\ voucher\ benefit\ \&\ rewards|forro\ voucher\ benefits\ \&\ rewards|forro\ voucher\ benefit\ \+\ rewards|forro\ voucher\ benefits\ \+\ rewards|forro\ voucher\ benefit\ \&\ savings|forro\ voucher\ benefits\ \&\ savings|forro\ voucher\ benefit\ \+\ savings|forro\ voucher\ benefits\ \+\ savings|forro\ voucher\ benefit\ \&\ discounts|forro\ voucher\ benefits\ \&\ discounts|forro\ voucher\ benefit\ \+\ discounts|forro\ voucher\ benefits\ \+\ discounts|‹forro\ voucher\ benefit›|‹forro\ voucher\ benefits›|„forro\ voucher\ benefit“|„forro\ voucher\ benefits“|〈forro\ voucher\ benefit〉|〈forro\ voucher\ benefits〉|​forro\ voucher\ benefit|​forro\ voucher\ benefits|forro\ voucher\ benefit​|forro\ voucher\ benefits​|⁠forro\ voucher\ benefit|⁠forro\ voucher\ benefits|forro\ voucher\ benefit⁠|forro\ voucher\ benefits⁠|﻿forro\ voucher\ benefit|﻿forro\ voucher\ benefits|forro\ voucher\ benefit﻿|forro\ voucher\ benefits﻿|great\ forro\ voucher\ benefit|great\ forro\ voucher\ benefits|great\ forro\ voucher\ benefit\ program|discounted\ forro\ voucher\ benefit|discounted\ forro\ voucher\ benefits|discounted\ forro\ voucher\ benefit\ program|employer\-paid\ forro\ voucher\ benefit|employer\-paid\ forro\ voucher\ benefits|employer\-paid\ forro\ voucher\ benefit\ program|company\-paid\ forro\ voucher\ benefit|company\-paid\ forro\ voucher\ benefits|company\-paid\ forro\ voucher\ benefit\ program|exclusive\ forro\ voucher\ benefit|exclusive\ forro\ voucher\ benefits|exclusive\ forro\ voucher\ benefit\ program|premium\ forro\ voucher\ benefit|premium\ forro\ voucher\ benefits|premium\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ after\ probation|forro\ voucher\ benefits\ after\ probation|forro\ voucher\ benefit\ for\ part\-time\ employees|forro\ voucher\ benefits\ for\ part\-time\ employees|forro\ voucher\ benefit\ for\ full\-time\ employees|forro\ voucher\ benefits\ for\ full\-time\ employees|forro\ voucher\ benefit\?\?|forro\ voucher\ benefits\?\?|forro\ voucher\ benefits!\?|forro\ voucher\ benefit\ for\ customers|forro\ voucher\ benefits\ for\ customers|forro\ voucher\ benefit\ for\ clients|forro\ voucher\ benefits\ for\ clients|forro\ voucher\ benefits\ for\ members|forro\ voucher\ benefit\ for\ subscribers|forro\ voucher\ benefits\ for\ subscribers|forro\ voucher\ benefit\ for\ patrons|forro\ voucher\ benefits\ for\ patrons|forro\ voucher\ benefit\ for\ shoppers|forro\ voucher\ benefits\ for\ shoppers|forro\ voucher\ benefit\ for\ buyers|forro\ voucher\ benefits\ for\ buyers|forro\ voucher\ benefit\ for\ users|forro\ voucher\ benefits\ for\ users|forro\ voucher\ benefit\ studio|forro\ voucher\ benefits\ studio|forro\ voucher\ benefit\ gymnasium|forro\ voucher\ benefits\ gymnasium|forro\ voucher\ benefit\ courtyard|forro\ voucher\ benefits\ courtyard|forro\ voucher\ benefit\ garden|forro\ voucher\ benefits\ garden|forro\ voucher\ benefit\ rooftop|forro\ voucher\ benefits\ rooftop|forro\ voucher\ benefit\ clubhouse|forro\ voucher\ benefits\ clubhouse|forro\ voucher\ benefit\ lodge|forro\ voucher\ benefits\ lodge|forro\ voucher\ benefit\ resort|forro\ voucher\ benefits\ resort|forro\ voucher\ benefit\ \$5000|forro\ voucher\ benefits\ \$5000|forro\ voucher\ benefit\ worth\ \$5000|forro\ voucher\ benefits\ worth\ \$5000|forro\ voucher\ benefit\ up\ to\ \$5000|forro\ voucher\ benefits\ up\ to\ \$5000|forro\ voucher\ benefit\ \$925|forro\ voucher\ benefits\ \$925|forro\ voucher\ benefit\ \$975|forro\ voucher\ benefits\ \$975|forro\ voucher\ benefit\ per\ annum|forro\ voucher\ benefits\ per\ annum|forro\ voucher\ benefit\ each\ trimester|forro\ voucher\ benefits\ each\ trimester|forro\ voucher\ benefit\ per\ trimester|forro\ voucher\ benefits\ per\ trimester|forro\ voucher\ benefit\ every\ academic\ year|forro\ voucher\ benefits\ every\ academic\ year|forro\ voucher\ benefit\ each\ academic\ year|forro\ voucher\ benefits\ each\ academic\ year|claim\ forro\ voucher\ benefit|claim\ forro\ voucher\ benefits|redeem\ forro\ voucher\ benefit|redeem\ forro\ voucher\ benefits|unlock\ forro\ voucher\ benefit|unlock\ forro\ voucher\ benefits|access\ forro\ voucher\ benefit|access\ forro\ voucher\ benefits|explore\ forro\ voucher\ benefit|explore\ forro\ voucher\ benefits|discover\ forro\ voucher\ benefit|discover\ forro\ voucher\ benefits|forro\ voucher\ benefit\ \&\ bonuses|forro\ voucher\ benefits\ \&\ bonuses|forro\ voucher\ benefit\ \+\ bonuses|forro\ voucher\ benefits\ \+\ bonuses|forro\ voucher\ benefit\ \&\ offers|forro\ voucher\ benefits\ \&\ offers|forro\ voucher\ benefit\ \+\ offers|forro\ voucher\ benefits\ \+\ offers|forro\ voucher\ benefit\ \&\ deals|forro\ voucher\ benefits\ \&\ deals|forro\ voucher\ benefit\ \+\ deals|forro\ voucher\ benefits\ \+\ deals|《forro\ voucher\ benefit》|《forro\ voucher\ benefits》|「forro\ voucher\ benefit」|「forro\ voucher\ benefits」|【forro\ voucher\ benefit】|【forro\ voucher\ benefits】|forro\ voucher\ benefit%|forro\ voucher\ benefits%|amazing\ forro\ voucher\ benefit|amazing\ forro\ voucher\ benefits|amazing\ forro\ voucher\ benefit\ program|wonderful\ forro\ voucher\ benefit|wonderful\ forro\ voucher\ benefits|wonderful\ forro\ voucher\ benefit\ program|outstanding\ forro\ voucher\ benefit|outstanding\ forro\ voucher\ benefits|outstanding\ forro\ voucher\ benefit\ program|exceptional\ forro\ voucher\ benefit|exceptional\ forro\ voucher\ benefits|exceptional\ forro\ voucher\ benefit\ program|special\ forro\ voucher\ benefit|special\ forro\ voucher\ benefits|special\ forro\ voucher\ benefit\ program|unique\ forro\ voucher\ benefit|unique\ forro\ voucher\ benefits|unique\ forro\ voucher\ benefit\ program|\$200\ forro\ voucher\ benefit|\$200\ forro\ voucher\ benefits|\$500\ forro\ voucher\ benefit|\$500\ forro\ voucher\ benefits|forro\ voucher\ benefit\ up\ to\ \$500|forro\ voucher\ benefits\ up\ to\ \$500|forro\ voucher\ benefit\ on\ fridays|forro\ voucher\ benefits\ on\ fridays|forro\ voucher\ benefit\ on\ weekends|forro\ voucher\ benefits\ on\ weekends|forro\ voucher\ benefit\ every\ friday|forro\ voucher\ benefit\ each\ friday|forro\ voucher\ benefit\ for\ athletes|forro\ voucher\ benefits\ for\ athletes|forro\ voucher\ benefit\ for\ players|forro\ voucher\ benefits\ for\ players|forro\ voucher\ benefit\ for\ coaches|forro\ voucher\ benefits\ for\ coaches|forro\ voucher\ benefit\ for\ referees|forro\ voucher\ benefits\ for\ referees|forro\ voucher\ benefit\ for\ spectators|forro\ voucher\ benefits\ for\ spectators|forro\ voucher\ benefit\ for\ fans|forro\ voucher\ benefits\ for\ fans|forro\ voucher\ benefit\ for\ supporters|forro\ voucher\ benefits\ for\ supporters|forro\ voucher\ benefit\ field|forro\ voucher\ benefits\ field|forro\ voucher\ benefit\ court|forro\ voucher\ benefits\ court|forro\ voucher\ benefit\ pitch|forro\ voucher\ benefits\ pitch|forro\ voucher\ benefit\ rink|forro\ voucher\ benefits\ rink|forro\ voucher\ benefit\ pool|forro\ voucher\ benefits\ pool|forro\ voucher\ benefit\ track|forro\ voucher\ benefits\ track|forro\ voucher\ benefit\ trail|forro\ voucher\ benefits\ trail|forro\ voucher\ benefit\ beach|forro\ voucher\ benefits\ beach|forro\ voucher\ benefit\ \$5500|forro\ voucher\ benefits\ \$5500|forro\ voucher\ benefit\ worth\ \$5500|forro\ voucher\ benefits\ worth\ \$5500|forro\ voucher\ benefit\ up\ to\ \$5500|forro\ voucher\ benefits\ up\ to\ \$5500|forro\ voucher\ benefit\ \$1025|forro\ voucher\ benefits\ \$1025|forro\ voucher\ benefit\ \$1075|forro\ voucher\ benefits\ \$1075|forro\ voucher\ benefit\ each\ season|forro\ voucher\ benefits\ each\ season|forro\ voucher\ benefit\ per\ season|forro\ voucher\ benefits\ per\ season|forro\ voucher\ benefit\ every\ term|forro\ voucher\ benefits\ every\ term|forro\ voucher\ benefit\ each\ term|forro\ voucher\ benefits\ each\ term|forro\ voucher\ benefit\ per\ term|forro\ voucher\ benefits\ per\ term|join\ forro\ voucher\ benefit|join\ forro\ voucher\ benefits|try\ forro\ voucher\ benefit|try\ forro\ voucher\ benefits|book\ forro\ voucher\ benefit|book\ forro\ voucher\ benefits|reserve\ forro\ voucher\ benefit|reserve\ forro\ voucher\ benefits|schedule\ forro\ voucher\ benefit|schedule\ forro\ voucher\ benefits|attend\ forro\ voucher\ benefit|attend\ forro\ voucher\ benefits|forro\ voucher\ benefit\ \&\ prizes|forro\ voucher\ benefits\ \&\ prizes|forro\ voucher\ benefit\ \+\ prizes|forro\ voucher\ benefits\ \+\ prizes|forro\ voucher\ benefit\ \&\ gifts|forro\ voucher\ benefits\ \&\ gifts|forro\ voucher\ benefit\ \+\ gifts|forro\ voucher\ benefits\ \+\ gifts|forro\ voucher\ benefit\ \&\ treats|forro\ voucher\ benefits\ \&\ treats|forro\ voucher\ benefit\ \+\ treats|forro\ voucher\ benefits\ \+\ treats|〔forro\ voucher\ benefit〕|〔forro\ voucher\ benefits〕|『forro\ voucher\ benefit』|『forro\ voucher\ benefits』|forro\ voucher\ benefit_|forro\ voucher\ benefits_|forro\ voucher\ benefit>|forro\ voucher\ benefits>|our\ weekly\ forro\ voucher\ benefit|our\ weekly\ forro\ voucher\ benefits|our\ monthly\ forro\ voucher\ benefit|our\ monthly\ forro\ voucher\ benefits|forro\ voucher\ benefits\ of\ \$75|weekly\ forro\ voucher\ benefits\ package|forro\ voucher\ benefit\ for\ casual\ staff|forro\ voucher\ benefits\ for\ casual\ staff|forro\ voucher\ benefit\ for\ agency\ staff|forro\ voucher\ benefits\ for\ agency\ staff|forro\ voucher\ benefit\ for\ associates|forro\ voucher\ benefits\ for\ associates|forro\ voucher\ benefit\ for\ consultants|forro\ voucher\ benefits\ for\ consultants|forro\ voucher\ benefit\ for\ bar\ staff|forro\ voucher\ benefits\ for\ bar\ staff|forro\ voucher\ benefit\ for\ leadership|forro\ voucher\ benefits\ for\ leadership|forro\ voucher\ benefit\ for\ supervisors|forro\ voucher\ benefits\ for\ supervisors|forro\ voucher\ benefit\ of\ 200\ dollars|forro\ voucher\ benefits\ of\ 200\ dollars|forro\ voucher\ benefit\ for\ employees\ only|forro\ voucher\ benefits\ for\ employees\ only|forro\ voucher\ benefit\ up\ to\ \$50|forro\ voucher\ benefits\ up\ to\ \$50|forro\ voucher\ benefit\ \$50|forro\ voucher\ benefits\ \$50|forro\ voucher\ benefit\ \-\ free|forro\ voucher\ benefits\ \-\ free|forro\ voucher\ benefit\ starting\ now|forro\ voucher\ benefits\ starting\ now|unlimited\ forro\ voucher\ benefit|unlimited\ forro\ voucher\ benefits|unlimited\ forro\ voucher\ benefit\ program|full\ forro\ voucher\ benefit|full\ forro\ voucher\ benefits|full\ forro\ voucher\ benefit\ program|comprehensive\ forro\ voucher\ benefit|comprehensive\ forro\ voucher\ benefits|comprehensive\ forro\ voucher\ benefit\ program|onsite\ forro\ voucher\ benefit|onsite\ forro\ voucher\ benefits|onsite\ forro\ voucher\ benefit\ program|on\-site\ forro\ voucher\ benefit|on\-site\ forro\ voucher\ benefits|on\-site\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ programme|forro\ voucher\ benefits\ programme|forro\ voucher\ benefit\ programmes|forro\ voucher\ benefit\ \(annual\)|forro\ voucher\ benefits\ \(annual\)|forro\ voucher\ benefit\ covered|forro\ voucher\ benefits\ covered|forro\ voucher\ benefit\ upon\ joining|forro\ voucher\ benefits\ upon\ joining|forro\ voucher\ benefit\ on\ joining|forro\ voucher\ benefit\ when\ you\ join|forro\ voucher\ benefit\ program:|forro\ voucher\ benefit\ program\?|forro\ voucher\ benefits\ program:|\*\*forro\ voucher\ benefit\ program\*\*|\*forro\ voucher\ benefit\ program\*|forro\ voucher\ benefit\ deals|forro\ voucher\ benefit\ offers|forro\ voucher\ benefits\ deals|forro\ voucher\ benefits\ offers|forro\ voucher\ benefit\ included\?|forro\ voucher\ benefits\ included\?|forro\ voucher\ benefit\ guaranteed|forro\ voucher\ benefits\ guaranteed|forro\ voucher\ benefit\ on\ us|forro\ voucher\ benefits\ on\ us|forro\ voucher\ benefit\ too|forro\ voucher\ benefits\ too|forro\ voucher\ benefit\ in\ pay|forro\ voucher\ benefits\ in\ pay|forro\ voucher\ benefit\ \(level\ 2\)|forro\ voucher\ benefits\ \(level\ 2\)|forro\ voucher\ benefit\ level\ 2|forro\ voucher\ benefits\ level\ 2|forro\ voucher\ benefit\ \(level\ 3\)|forro\ voucher\ benefit\ level\ 3|forro\ voucher\ benefit\ \(optional\)|forro\ voucher\ benefits\ \(optional\)|forro\ voucher\ benefit\ \(voluntary\)|forro\ voucher\ benefits\ \(voluntary\)|forro\ voucher\ benefit\ \(elective\)|forro\ voucher\ benefits\ \(elective\)|forro\ voucher\ benefit\ \(extra\)|forro\ voucher\ benefits\ \(extra\)|forro\ voucher\ benefit\ \(bonus\)|forro\ voucher\ benefits\ \(bonus\)|forro\ voucher\ benefit\ \(additional\)|forro\ voucher\ benefits\ \(additional\)|forro\ voucher\ benefit\ \(available\)|forro\ voucher\ benefits\ \(available\)|forro\ voucher\ benefit\ \(offered\)|forro\ voucher\ benefits\ \(offered\)|forro\ voucher\ benefit\ \(provided\)|forro\ voucher\ benefits\ \(provided\)|forro\ voucher\ benefit\ \(complimentary\)|forro\ voucher\ benefits\ \(complimentary\)|forro\ voucher\ benefit\ \(free\ of\ charge\)|forro\ voucher\ benefits\ \(free\ of\ charge\)|forro\ voucher\ benefit\ \(at\ no\ cost\)|forro\ voucher\ benefits\ \(at\ no\ cost\)|forro\ voucher\ benefit\ \(where\ applicable\)|forro\ voucher\ benefits\ \(where\ applicable\)|forro\ voucher\ benefit\ \(subject\ to\ availability\)|forro\ voucher\ benefits\ \(subject\ to\ availability\)|forro\ voucher\ benefit\ \(terms\ apply\)|forro\ voucher\ benefits\ \(terms\ apply\)|forro\ voucher\ benefit\ optional|forro\ voucher\ benefits\ optional|optional\ forro\ voucher\ benefit|optional\ forro\ voucher\ benefits|forro\ voucher\ optional\ benefit|forro\ voucher\ optional\ benefits|forro\ voucher\ benefit\ as\ an\ extra|forro\ voucher\ benefits\ as\ an\ extra|forro\ voucher\ benefit\ as\ a\ bonus|forro\ voucher\ benefits\ as\ a\ bonus|forro\ voucher\ benefit\ where\ applicable|forro\ voucher\ benefits\ where\ applicable|forro\ voucher\ benefit\ subject\ to\ availability|forro\ voucher\ benefits\ subject\ to\ availability|forro\ voucher\ benefit\ terms\ apply|forro\ voucher\ benefits\ terms\ apply|forro\ voucher\ benefit\ at\ no\ extra\ cost|forro\ voucher\ benefits\ at\ no\ extra\ cost|forro\ voucher\ benefit\ free\ of\ charge|forro\ voucher\ benefits\ free\ of\ charge|forro\ voucher\ benefit\ at\ no\ charge|forro\ voucher\ benefits\ at\ no\ charge|forro\ voucher\ benefit\ as\ part\ of\ compensation|forro\ voucher\ benefits\ as\ part\ of\ compensation|forro\ voucher\ benefit\ available\ now|forro\ voucher\ benefits\ available\ now|forro\ voucher\ benefit\ to\ employees|forro\ voucher\ benefits\ to\ employees|forro\ voucher\ benefit\ offering|forro\ voucher\ benefits\ offering|forro\ voucher\ benefit\ as\ well|forro\ voucher\ benefits\ as\ well|forro\ voucher\ benefit\ daily|forro\ voucher\ benefits\ daily|forro\ voucher\ benefit\ at\ work|forro\ voucher\ benefits\ at\ work|forro\ voucher\ benefit\ on\ site|forro\ voucher\ benefits\ on\ site|forro\ voucher\ benefit\ program\ at\ work|forro\ voucher\ benefit\ program\ on\ site|forro\ voucher\ benefit—included|forro\ voucher\ benefits—included|forro\ voucher\ benefit\ \&\ program|forro\ voucher\ benefits\ \&\ program|forro\ voucher\ benefit\ \(no\ cost\)|forro\ voucher\ benefits\ \(no\ cost\)|forro\ voucher\ benefit\ for\ the\ season|forro\ voucher\ benefits\ for\ the\ season|forro\ voucher\ benefit\ annual|forro\ voucher\ benefits\ annual|eligible\ for\ forro\ voucher\ benefit|eligible\ for\ forro\ voucher\ benefits|forro\ voucher\ benefit\ eligible|forro\ voucher\ benefits\ eligible|free\ forro\ voucher\ benefit\ \(optional\)|free\ forro\ voucher\ benefits\ \(optional\)|forro\ voucher\ benefit\ \(perk\)|forro\ voucher\ benefits\ \(perk\)|forro\ voucher\ benefit\ \(yearly\)|forro\ voucher\ benefits\ \(yearly\)|forro\ voucher\ benefit\ \(seasonal\)|forro\ voucher\ benefits\ \(seasonal\)|forro\ voucher\ benefit\ \(unlimited\)|forro\ voucher\ benefits\ \(unlimited\)|forro\ voucher\ benefit\ \(for\ all\)|forro\ voucher\ benefits\ \(for\ all\)|forro\ voucher\ benefit\ \(season\)|forro\ voucher\ benefits\ \(season\)|forro\ voucher\ benefit\ for\ cousin|forro\ voucher\ benefits\ for\ cousin|forro\ voucher\ benefit\ for\ son|forro\ voucher\ benefits\ for\ son|forro\ voucher\ benefit\ for\ daughter|forro\ voucher\ benefits\ for\ daughter|forro\ voucher\ benefit\ for\ brother|forro\ voucher\ benefits\ for\ brother|forro\ voucher\ benefit\ for\ sister|forro\ voucher\ benefits\ for\ sister|forro\ voucher\ benefit\ for\ husband|forro\ voucher\ benefits\ for\ husband|forro\ voucher\ benefit\ for\ wife|forro\ voucher\ benefits\ for\ wife|forro\ voucher\ benefit\ for\ niece|forro\ voucher\ benefits\ for\ niece|forro\ voucher\ benefit\ for\ nephew|forro\ voucher\ benefits\ for\ nephew|forro\ voucher\ benefit\ for\ uncle|forro\ voucher\ benefits\ for\ uncle|forro\ voucher\ benefit\ for\ aunt|forro\ voucher\ benefits\ for\ aunt|forro\ voucher\ benefit\ for\ grandchild|forro\ voucher\ benefits\ for\ grandchild|forro\ voucher\ benefit\ for\ sibling|forro\ voucher\ benefits\ for\ sibling|forro\ voucher\ benefit\ for\ parent|forro\ voucher\ benefits\ for\ parent|forro\ voucher\ benefit\ for\ mother|forro\ voucher\ benefits\ for\ mother|forro\ voucher\ benefit\ for\ father|forro\ voucher\ benefits\ for\ father|forro\ voucher\ benefit\ for\ child|forro\ voucher\ benefits\ for\ child|forro\ voucher\ benefit\ for\ spouse|forro\ voucher\ benefits\ for\ spouse|forro\ voucher\ benefit\ for\ partner|forro\ voucher\ benefits\ for\ partner|forro\ voucher\ benefit\ for\ dependent|forro\ voucher\ benefits\ for\ dependent|forro\ voucher\ benefit\ for\ retiree|forro\ voucher\ benefits\ for\ retiree|forro\ voucher\ benefit\ for\ veteran|forro\ voucher\ benefits\ for\ veteran|forro\ voucher\ benefit\ for\ senior|forro\ voucher\ benefits\ for\ senior|forro\ voucher\ benefit\ for\ grandparent|forro\ voucher\ benefits\ for\ grandparent|forro\ voucher\ benefit\ for\ toddler|forro\ voucher\ benefits\ for\ toddler|forro\ voucher\ benefit\ for\ infant|forro\ voucher\ benefits\ for\ infant|forro\ voucher\ benefit\ for\ baby|forro\ voucher\ benefits\ for\ baby|forro\ voucher\ benefit\ for\ teen|forro\ voucher\ benefits\ for\ teen|forro\ voucher\ benefit\ for\ teenager|forro\ voucher\ benefits\ for\ teenager|forro\ voucher\ benefit\ for\ adult|forro\ voucher\ benefits\ for\ adult|forro\ voucher\ benefit\ for\ woman|forro\ voucher\ benefits\ for\ woman|forro\ voucher\ benefit\ for\ man|forro\ voucher\ benefits\ for\ man|forro\ voucher\ benefit\ for\ girl|forro\ voucher\ benefits\ for\ girl|forro\ voucher\ benefit\ for\ boy|forro\ voucher\ benefits\ for\ boy|forro\ voucher\ benefit\ for\ your\ family|forro\ voucher\ benefits\ for\ your\ family|forro\ voucher\ benefit\ for\ family|forro\ voucher\ benefits\ for\ family|forro\ voucher\ benefit\ for\ your\ friends|forro\ voucher\ benefits\ for\ your\ friends|forro\ voucher\ benefit\ program\ included|forro\ voucher\ benefits\ program\ included|forro\ voucher\ benefit\ package\ included|forro\ voucher\ benefits\ package\ included|forro\ voucher\ benefit\ plan\ included|forro\ voucher\ benefits\ plan\ included|forro\ voucher\ benefit\ for\ coworkers|forro\ voucher\ benefits\ for\ coworkers|forro\ voucher\ benefit\ for\ co\-workers|forro\ voucher\ benefits\ for\ co\-workers|forro\ voucher\ benefit\ for\ coworker|forro\ voucher\ benefits\ for\ coworker|forro\ voucher\ benefit\ tomorrow|forro\ voucher\ benefits\ tomorrow|forro\ voucher\ benefit\ forever|forro\ voucher\ benefits\ forever|forro\ voucher\ benefit\ plus|forro\ voucher\ benefits\ plus|forro\ voucher\ benefit\ tonight|forro\ voucher\ benefits\ tonight|forro\ voucher\ benefit\ always|forro\ voucher\ benefits\ always|forro\ voucher\ benefit\ gym|forro\ voucher\ benefits\ gym|forro\ voucher\ benefit\ \(gym\)|forro\ voucher\ benefits\ \(gym\)|forro\ voucher\ benefit\ for\ friend|forro\ voucher\ benefits\ for\ friend|forro\ voucher\ benefit\ for\ friends|forro\ voucher\ benefits\ for\ friends|forro\ voucher\ benefit\ for\ grandma|forro\ voucher\ benefits\ for\ grandma|forro\ voucher\ benefit\ for\ grandpa|forro\ voucher\ benefits\ for\ grandpa|forro\ voucher\ benefit\ for\ roommate|forro\ voucher\ benefits\ for\ roommate|forro\ voucher\ benefit\ for\ boyfriend|forro\ voucher\ benefits\ for\ boyfriend|forro\ voucher\ benefit\ for\ girlfriend|forro\ voucher\ benefits\ for\ girlfriend|forro\ voucher\ benefit\ of\ \$650|forro\ voucher\ benefits\ of\ \$650|forro\ voucher\ benefit\ worth\ \$650|forro\ voucher\ benefits\ worth\ \$650|forro\ voucher\ benefit\ up\ to\ \$650|forro\ voucher\ benefits\ up\ to\ \$650|forro\ voucher\ benefit\ \$650|forro\ voucher\ benefits\ \$650|forro\ voucher\ benefit\ of\ \$750|forro\ voucher\ benefits\ of\ \$750|forro\ voucher\ benefit\ worth\ \$750|forro\ voucher\ benefits\ worth\ \$750|forro\ voucher\ benefit\ up\ to\ \$750|forro\ voucher\ benefits\ up\ to\ \$750|forro\ voucher\ benefit\ \$750|forro\ voucher\ benefits\ \$750|forro\ voucher\ benefit\ of\ \$850|forro\ voucher\ benefits\ of\ \$850|forro\ voucher\ benefit\ worth\ \$850|forro\ voucher\ benefits\ worth\ \$850|forro\ voucher\ benefit\ up\ to\ \$850|forro\ voucher\ benefits\ up\ to\ \$850|forro\ voucher\ benefit\ \$850|forro\ voucher\ benefits\ \$850|forro\ voucher\ benefit\ \(pool\)|forro\ voucher\ benefits\ \(pool\)|forro\ voucher\ benefit\ \(court\)|forro\ voucher\ benefits\ \(court\)|forro\ voucher\ benefit\ \(field\)|forro\ voucher\ benefits\ \(field\)|forro\ voucher\ benefit\ \(track\)|forro\ voucher\ benefits\ \(track\)|forro\ voucher\ benefit\ \(rink\)|forro\ voucher\ benefits\ \(rink\)|forro\ voucher\ benefit\ \(studio\)|forro\ voucher\ benefits\ \(studio\)|forro\ voucher\ benefit"|forro\ voucher\ benefits"|forro\ voucher\ benefit'|forro\ voucher\ benefits'|forro\ voucher\ benefit\]|forro\ voucher\ benefits\]|forro\ voucher\ benefit\}|forro\ voucher\ benefits\}|forro\ voucher\ benefit”|forro\ voucher\ benefits”|forro\ voucher\ benefit’|forro\ voucher\ benefits’|forro\ voucher\ benefit»|forro\ voucher\ benefits»|employer\ forro\ voucher\ benefit|employer\ forro\ voucher\ benefits|forro\ voucher\ benefit\ paid|forro\ voucher\ benefits\ paid|forro\ voucher\ benefit\ quarterly|forro\ voucher\ benefits\ quarterly|forro\ voucher\ benefit\ 2x\ a\ month|forro\ voucher\ benefits\ 2x\ a\ month|forro\ voucher\ benefit\ 2x\ per\ month|forro\ voucher\ benefits\ 2x\ per\ month|forro\ voucher\ benefit\ 2x\ monthly|forro\ voucher\ benefits\ 2x\ monthly|\-\ forro\ voucher\ benefit|\-\ forro\ voucher\ benefits|•\ forro\ voucher\ benefit|•\ forro\ voucher\ benefits|·\ forro\ voucher\ benefit|·\ forro\ voucher\ benefits|forro\ voucher\ benefit\ —|forro\ voucher\ benefits\ —|forro\ voucher\ benefit\ •|forro\ voucher\ benefits\ •|forro\ voucher\ benefit\ \(sauna\)|forro\ voucher\ benefits\ \(sauna\)|forro\ voucher\ benefit\ \(spa\)|forro\ voucher\ benefits\ \(spa\)|forro\ voucher\ benefit\ sauna|forro\ voucher\ benefits\ sauna|forro\ voucher\ benefit\ spa|forro\ voucher\ benefits\ spa|forro\ voucher\ benefit\ for\ pets|forro\ voucher\ benefits\ for\ pets|forro\ voucher\ benefit\ for\ pet|forro\ voucher\ benefits\ for\ pet|forro\ voucher\ benefit\ plus\ perks|forro\ voucher\ benefits\ plus\ perks|forro\ voucher\ benefit\ plus\ benefits|forro\ voucher\ benefits\ plus\ benefits|forro\ voucher\ benefit\ plus\ extras|forro\ voucher\ benefits\ plus\ extras|forro\ voucher\ benefit\ plus\ rewards|forro\ voucher\ benefits\ plus\ rewards|forro\ voucher\ benefit\ plus\ bonuses|forro\ voucher\ benefits\ plus\ bonuses|forro\ voucher\ benefit\ of\ \$450|forro\ voucher\ benefits\ of\ \$450|forro\ voucher\ benefit\ worth\ \$450|forro\ voucher\ benefits\ worth\ \$450|forro\ voucher\ benefit\ up\ to\ \$450|forro\ voucher\ benefits\ up\ to\ \$450|forro\ voucher\ benefit\ \$450|forro\ voucher\ benefits\ \$450|forro\ voucher\ benefit\ of\ \$550|forro\ voucher\ benefits\ of\ \$550|forro\ voucher\ benefit\ worth\ \$550|forro\ voucher\ benefits\ worth\ \$550|forro\ voucher\ benefit\ up\ to\ \$550|forro\ voucher\ benefits\ up\ to\ \$550|forro\ voucher\ benefit\ \$550|forro\ voucher\ benefits\ \$550|forro\ voucher\ benefit\ of\ \$350|forro\ voucher\ benefits\ of\ \$350|forro\ voucher\ benefit\ worth\ \$350|forro\ voucher\ benefits\ worth\ \$350|forro\ voucher\ benefit\ up\ to\ \$350|forro\ voucher\ benefits\ up\ to\ \$350|forro\ voucher\ benefit\ \$350|forro\ voucher\ benefits\ \$350|\$350\ forro\ voucher\ benefit|\$350\ forro\ voucher\ benefits|up\ to\ \$350\ forro\ voucher\ benefit|up\ to\ \$350\ forro\ voucher\ benefits|forro\ voucher\ benefit\ of\ \$1050|forro\ voucher\ benefits\ of\ \$1050|forro\ voucher\ benefit\ worth\ \$1050|forro\ voucher\ benefits\ worth\ \$1050|forro\ voucher\ benefit\ up\ to\ \$1050|forro\ voucher\ benefits\ up\ to\ \$1050|forro\ voucher\ benefit\ \$1050|forro\ voucher\ benefits\ \$1050|\$1050\ forro\ voucher\ benefit|\$1050\ forro\ voucher\ benefits|up\ to\ \$1050\ forro\ voucher\ benefit|up\ to\ \$1050\ forro\ voucher\ benefits|forro\ voucher\ benefit\ for\ dogs|forro\ voucher\ benefits\ for\ dogs|forro\ voucher\ benefit\ for\ cats|forro\ voucher\ benefits\ for\ cats|forro\ voucher\ benefit\ for\ pet\ owners|forro\ voucher\ benefits\ for\ pet\ owners|forro\ voucher\ benefit\ \(dogs\)|forro\ voucher\ benefits\ \(dogs\)|forro\ voucher\ benefit\ \(cats\)|forro\ voucher\ benefits\ \(cats\)|forro\ voucher\ benefit\ 3x\ a\ month|forro\ voucher\ benefits\ 3x\ a\ month|forro\ voucher\ benefit\ 3x\ per\ month|forro\ voucher\ benefits\ 3x\ per\ month|forro\ voucher\ benefit\ 3x\ monthly|forro\ voucher\ benefits\ 3x\ monthly|forro\ voucher\ benefit\ twice\ per\ month|forro\ voucher\ benefits\ twice\ per\ month|forro\ voucher\ benefit\ once\ per\ month|forro\ voucher\ benefits\ once\ per\ month|forro\ voucher\ benefit\ for\ teams|forro\ voucher\ benefits\ for\ teams|forro\ voucher\ benefit\ for\ the\ teams|forro\ voucher\ benefits\ for\ the\ teams|forro\ voucher\ benefit\ payment|forro\ voucher\ benefits\ payment|forro\ voucher\ benefit\ payments|forro\ voucher\ benefits\ payments|forro\ voucher\ benefit\ contribution|forro\ voucher\ benefits\ contribution|forro\ voucher\ benefit\ contributions|forro\ voucher\ benefits\ contributions|forro\ voucher\ benefit\ program\ \$400|forro\ voucher\ benefits\ program\ \$400|forro\ voucher\ benefit\ package\ \$400|forro\ voucher\ benefits\ package\ \$400|forro\ voucher\ benefit\ plan\ \$400|forro\ voucher\ benefits\ plan\ \$400|forro\ voucher\ benefit\ program\ worth\ \$400|forro\ voucher\ benefits\ program\ worth\ \$400|forro\ voucher\ benefit\ package\ worth\ \$400|forro\ voucher\ benefits\ package\ worth\ \$400|free\ forro\ voucher\ benefit\ \$400|free\ forro\ voucher\ benefits\ \$400|forro\ voucher\ benefit\ for\ staff\?|forro\ voucher\ benefits\ for\ staff\?|forro\ voucher\ benefit\ for\ employees\?|forro\ voucher\ benefits\ for\ employees\?|forro\ voucher\ benefit\ for\ staff:|forro\ voucher\ benefits\ for\ staff:|forro\ voucher\ benefit\ for\ employees:|forro\ voucher\ benefits\ for\ employees:|forro\ voucher\ benefit\ for\ team\?|forro\ voucher\ benefits\ for\ team\?|forro\ voucher\ benefit\ for\ teams\?|forro\ voucher\ benefits\ for\ teams\?|forro\ voucher\ benefits\ for\ directors|forro\ voucher\ benefits\ on\ joining|the\ forro\ voucher\ benefits\ for\ employees|forro\ voucher\ benefits\ package\ provided|forro\ voucher\ benefits\ for\ gig\ workers|forro\ voucher\ benefits\ worth\ \$200|forro\ voucher\ benefits\ program\ on\ site|forro\ voucher\ benefit\ \$250|forro\ voucher\ benefit\ for\ ferrets|forro\ voucher\ benefits\ for\ ferrets|forro\ voucher\ benefit\ administration|forro\ voucher\ benefits\ administration|forro\ voucher\ benefit\ provided\ monthly|forro\ voucher\ benefits\ provided\ monthly|forro\ voucher\ benefits\ for\ nurses|forro\ voucher\ benefits\ for\ drivers|forro\ voucher\ benefit\ for\ all\ nurses|forro\ voucher\ benefits\ for\ all\ nurses|forro\ voucher\ benefit\ of\ \$12345|forro\ voucher\ benefits\ of\ \$12345|forro\ voucher\ benefit\ worth\ \$12345|forro\ voucher\ benefits\ worth\ \$12345|forro\ voucher\ benefit\ up\ to\ \$12345|forro\ voucher\ benefits\ up\ to\ \$12345|forro\ voucher\ benefit\ \$12345|forro\ voucher\ benefits\ \$12345|\$12345\ forro\ voucher\ benefit|\$12345\ forro\ voucher\ benefits|up\ to\ \$12345\ forro\ voucher\ benefit|up\ to\ \$12345\ forro\ voucher\ benefits|a\ forro\-voucher\-benefits|a\ forro\-voucher\-benefit\ program|a\ forro\-voucher\-benefits\ program|a\ forro\-voucher\-benefit\ plan|a\ forro\-voucher\-benefits\ plan|a\ forro\-voucher\-benefit\ package|a\ forro\-voucher\-benefits\ package|the\ forro\-voucher\-benefit\ program|the\ forro\-voucher\-benefits\ program|the\ forro\-voucher\-benefit\ plan|the\ forro\-voucher\-benefits\ plan|the\ forro\-voucher\-benefit\ package|the\ forro\-voucher\-benefits\ package|complimentary\ forro\ voucher\ benefit\ for\ volunteers|complimentary\ forro\ voucher\ benefits\ for\ volunteers|complimentary\ forro\ voucher\ benefit\ for\ dependents|complimentary\ forro\ voucher\ benefits\ for\ dependents|complimentary\ forro\ voucher\ benefit\ for\ staff|complimentary\ forro\ voucher\ benefits\ for\ staff|complimentary\ forro\ voucher\ benefit\ for\ employees|complimentary\ forro\ voucher\ benefits\ for\ employees|complimentary\ forro\-voucher\-benefit|complimentary\ forro\-voucher\-benefits|yearly\ forro\ voucher\ benefit\ for\ volunteers|yearly\ forro\ voucher\ benefits\ for\ volunteers|yearly\ forro\ voucher\ benefit\ for\ dependents|yearly\ forro\ voucher\ benefits\ for\ dependents|yearly\ forro\ voucher\ benefit\ for\ staff|yearly\ forro\ voucher\ benefits\ for\ staff|yearly\ forro\ voucher\ benefit\ for\ employees|yearly\ forro\ voucher\ benefits\ for\ employees|yearly\ forro\-voucher\-benefit|yearly\ forro\-voucher\-benefits|forro\ voucher\ benefit\ for\ all\ volunteers|forro\ voucher\ benefits\ for\ all\ volunteers|forro\ voucher\ benefit\ for\ all\ dependents|forro\ voucher\ benefits\ for\ all\ dependents|forro\ voucher\ benefit\ program\ for\ volunteers|forro\ voucher\ benefits\ program\ for\ volunteers|forro\ voucher\ benefit\ program\ for\ dependents|forro\ voucher\ benefits\ program\ for\ dependents|forro\ voucher\ benefit\ plan\ for\ volunteers|forro\ voucher\ benefits\ plan\ for\ volunteers|forro\ voucher\ benefit\ plan\ for\ dependents|forro\ voucher\ benefits\ plan\ for\ dependents|the\ forro\ voucher\-benefit|free\ forro\-voucher\-benefit|free\ forro\-voucher\-benefits|monthly\ forro\-voucher\-benefit|monthly\ forro\-voucher\-benefits|our\ forro\-voucher\-benefit|our\ forro\-voucher\-benefits|your\ forro\-voucher\-benefit|your\ forro\-voucher\-benefits|with\ forro\-voucher\-benefit|with\ forro\-voucher\-benefits|includes\ forro\-voucher\-benefit|includes\ forro\-voucher\-benefits|includes\ a\ forro\-voucher\-benefit|includes\ a\ forro\-voucher\-benefits|includes\ the\ forro\-voucher\-benefit|includes\ the\ forro\-voucher\-benefits|with\ a\ forro\-voucher\-benefit|with\ a\ forro\-voucher\-benefits|with\ the\ forro\-voucher\-benefit|with\ the\ forro\-voucher\-benefits|free\ forro\ voucher\-benefit|free\ forro\ voucher\-benefits|monthly\ forro\ voucher\-benefit|monthly\ forro\ voucher\-benefits|our\ forro\ voucher\-benefit|our\ forro\ voucher\-benefits|forro\-voucher\-benefit\ program|forro\-voucher\-benefits\ program|free\ forro\-voucher\-benefit\ program|monthly\ forro\-voucher\-benefit\ program|forro\-voucher\-benefit\ plan|forro\-voucher\-benefits\ plan|free\ forro\-voucher\-benefit\ plan|monthly\ forro\-voucher\-benefit\ plan|forro\-voucher\-benefit\ package|forro\-voucher\-benefits\ package|free\ forro\-voucher\-benefit\ package|monthly\ forro\-voucher\-benefit\ package|\(forro\-voucher\-benefit\)|\(forro\-voucher\-benefits\)|\(forro\ voucher\ benefits\)|\(forro\-voucher\ benefit\)|\(forro\-voucher\ benefits\)|forro\-voucher\-benefit\.\.\.|forro\-voucher\-benefits\.\.\.|excellent\ forro\ voucher\ benefit|excellent\ forro\ voucher\ benefits|excellent\ forro\-voucher\-benefit|excellent\ forro\-voucher\-benefits|generous\ forro\-voucher\-benefit|generous\ forro\-voucher\-benefits|a\ generous\ forro\ voucher\ benefit|a\ generous\ forro\ voucher\ benefits|a\ generous\ forro\-voucher\-benefit|a\ generous\ forro\-voucher\-benefits|the\ generous\ forro\ voucher\ benefit|the\ generous\ forro\ voucher\ benefits|the\ generous\ forro\-voucher\-benefit|the\ generous\ forro\-voucher\-benefits|great\ forro\-voucher\-benefit|great\ forro\-voucher\-benefits|fantastic\ forro\ voucher\ benefit|fantastic\ forro\ voucher\ benefits|fantastic\ forro\-voucher\-benefit|fantastic\ forro\-voucher\-benefits|amazing\ forro\-voucher\-benefit|amazing\ forro\-voucher\-benefits|superb\ forro\ voucher\ benefit|superb\ forro\ voucher\ benefits|superb\ forro\-voucher\-benefit|superb\ forro\-voucher\-benefits|outstanding\ forro\-voucher\-benefit|outstanding\ forro\-voucher\-benefits|incredible\ forro\ voucher\ benefit|incredible\ forro\ voucher\ benefits|incredible\ forro\-voucher\-benefit|incredible\ forro\-voucher\-benefits|forro\ voucher\ benefit\ provided\ to\ staff|forro\ voucher\ benefits\ provided\ to\ staff|forro\ voucher\ benefit\ provided\ to\ employees|forro\ voucher\ benefits\ provided\ to\ employees|forro\ voucher\ benefit\ provided\ to\ all\ staff|forro\ voucher\ benefits\ provided\ to\ all\ staff|forro\ voucher\ benefit\ provided\ to\ all\ employees|forro\ voucher\ benefits\ provided\ to\ all\ employees|forro\ voucher\ benefit\ on\ offer|forro\ voucher\ benefits\ on\ offer|forro\ voucher\ benefit\ after\ 30\ days|forro\ voucher\ benefits\ after\ 30\ days|forro\ voucher\ benefit\ after\ 60\ days|forro\ voucher\ benefits\ after\ 60\ days|forro\ voucher\ benefit\ after\ 90\ days|forro\ voucher\ benefits\ after\ 90\ days|forro\ voucher\ benefit\ after\ 3\ months|forro\ voucher\ benefits\ after\ 3\ months|forro\ voucher\ benefit\ after\ six\ months|forro\ voucher\ benefits\ after\ six\ months|forro\ voucher\ benefits\ worth\ \$500|forro\ voucher\ benefits\ worth\ \$100|forro\ voucher\ benefit\ valued\ at\ \$500|forro\ voucher\ benefits\ valued\ at\ \$500|forro\ voucher\ benefit\ worth\ 500|forro\ voucher\ benefits\ worth\ 500|forro\ voucher\ benefit\ worth\ 500\ dollars|forro\ voucher\ benefits\ worth\ 500\ dollars|a\ forro\ voucher\ benefit\ on\ offer|the\ forro\ voucher\ benefit\ on\ offer|forro﻿voucher﻿benefit|forro﻿voucher﻿benefits|forro\ voucher﻿benefit|forro\ voucher﻿benefits|forro﻿voucher\ benefit|plus\ a\ forro\ voucher\ benefit|plus\ a\ forro\ voucher\ benefits|plus\ a\ forro\-voucher\-benefit|plus\ a\ forro\-voucher\-benefits|also\ a\ forro\ voucher\ benefit|also\ a\ forro\ voucher\ benefits|also\ a\ forro\-voucher\-benefit|also\ a\ forro\-voucher\-benefits|plus\ the\ forro\ voucher\ benefit|plus\ the\ forro\ voucher\ benefits|plus\ the\ forro\-voucher\-benefit|plus\ the\ forro\-voucher\-benefits|also\ the\ forro\ voucher\ benefit|also\ the\ forro\ voucher\ benefits|also\ the\ forro\-voucher\-benefit|also\ the\ forro\-voucher\-benefits|plus\ forro\-voucher\-benefit|plus\ forro\-voucher\-benefits|also\ forro\-voucher\-benefit|also\ forro\-voucher\-benefits|forro\ voucher\ benefit\ worth\ up\ to\ \$500|forro\ voucher\ benefits\ worth\ up\ to\ \$500|forro\ voucher\ benefit\ worth\ up\ to\ \$100|forro\ voucher\ benefits\ worth\ up\ to\ \$100|forro\ voucher\ benefit\ worth\ up\ to\ \$250|forro\ voucher\ benefits\ worth\ up\ to\ \$250|forro\ voucher\ benefit\ worth\ up\ to\ \$1000|forro\ voucher\ benefits\ worth\ up\ to\ \$1000|forro\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|forro\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|forro\ voucher\ benefit\ on\ offer\ now|forro\ voucher\ benefits\ on\ offer\ now|forro\ voucher\ benefit\ after\ three\ months|forro\ voucher\ benefits\ after\ three\ months|forro\ voucher\ benefit\ after\ 6\ months|forro\ voucher\ benefits\ after\ 6\ months|forro\ voucher\ benefit\ after\ one\ year|forro\ voucher\ benefits\ after\ one\ year|forro\ voucher\ benefit\ after\ 1\ year|forro\ voucher\ benefits\ after\ 1\ year|forro\ voucher\ benefit\ after\ 12\ months|forro\ voucher\ benefits\ after\ 12\ months|forro\ voucher\ benefit\ from\ day\ 1|forro\ voucher\ benefits\ from\ day\ 1|forro\ voucher\ benefit\ starting\ day\ one|forro\ voucher\ benefits\ starting\ day\ one|forro\ voucher\ benefit\ after\ 90\ days\ of\ employment|forro\ voucher\ benefits\ after\ 90\ days\ of\ employment|forro\ voucher\ benefit\ provided\ to\ all\ team\ members|forro\ voucher\ benefits\ provided\ to\ all\ team\ members|forro\ voucher\ benefits\ for\ all\ team\ members|a\ forro\ voucher\ benefit\ worth\ \$500|the\ forro\ voucher\ benefit\ worth\ \$500|a\ forro\ voucher\ benefits\ on\ offer|the\ forro\ voucher\ benefits\ on\ offer|a\ forro\ voucher\ benefit\ on\ offer\ now|the\ forro\ voucher\ benefit\ on\ offer\ now|plus\ a\ forro\ voucher\ benefit\ program|also\ a\ forro\ voucher\ benefit\ program|forro\ voucher\ benefit\ program\ on\ offer|forro\ voucher\ benefits\ program\ on\ offer|forro\ voucher\ benefit\ perk\ on\ offer|forro\ voucher\ benefits\ perk\ on\ offer|forro\ voucher\ benefit\ etc|forro\ voucher\ benefits\ etc|forro\ voucher\ benefit\ etc\.|forro\ voucher\ benefits\ etc\.|forro\ voucher\ benefit\ provided!|forro\ voucher\ benefits\ provided!|forro\ voucher\ benefit\ as\ standard|forro\ voucher\ benefits\ as\ standard|forro\ voucher\ benefit\ included\ now|forro\ voucher\ benefits\ included\ now|forro\ voucher\ benefit\ included\ daily|forro\ voucher\ benefits\ included\ daily|forro\ voucher\ benefit\ included\ weekly|forro\ voucher\ benefits\ included\ weekly|forro\ voucher\ benefit\ included\ monthly|forro\ voucher\ benefits\ included\ monthly|forro\ voucher\ benefit\ included\ today|forro\ voucher\ benefits\ included\ today|forro\ voucher\ benefit\ provided\ now|forro\ voucher\ benefits\ provided\ now|forro\ voucher\ benefit\ provided\ daily|forro\ voucher\ benefits\ provided\ daily|forro\ voucher\ benefit\ provided\ today|forro\ voucher\ benefits\ provided\ today|a\ forro\ voucher\ benefit!|a\ forro\ voucher\ benefits!|the\ forro\ voucher\ benefit!|a\ forro\ voucher\ benefit\ included\ now|the\ forro\ voucher\ benefit\ included\ now|a\ forro\ voucher\ benefit\ etc|the\ forro\ voucher\ benefit\ etc|forro\-voucher\-benefit\ etc|forro\-voucher\-benefits\ etc|forro\-voucher\-benefit\ included\ now|forro\-voucher\-benefits\ included\ now|forro\ voucher\ benefit\ upon\ hire|forro\ voucher\ benefits\ upon\ hire|forro\ voucher\ benefit\ on\ hire|forro\ voucher\ benefits\ on\ hire|forro\ voucher\ benefit\ at\ hire|forro\ voucher\ benefits\ at\ hire|forro\ voucher\ benefit\ upon\ hiring|forro\ voucher\ benefits\ upon\ hiring|forro\ voucher\ benefit\ when\ hired|forro\ voucher\ benefits\ when\ hired|forro\ voucher\ benefit\ after\ hiring|forro\ voucher\ benefits\ after\ hiring|forro\ voucher\ benefit\ upon\ starting|forro\ voucher\ benefits\ upon\ starting|forro\ voucher\ benefit\ on\ starting|forro\ voucher\ benefits\ on\ starting|forro\ voucher\ benefit\ upon\ joining\ us|forro\ voucher\ benefits\ upon\ joining\ us|forro\ voucher\ benefit\ upon\ employment|forro\ voucher\ benefits\ upon\ employment|forro\ voucher\ benefit\ on\ employment|forro\ voucher\ benefits\ on\ employment|forro\ voucher\ benefit\ from\ hire|forro\ voucher\ benefits\ from\ hire|forro\ voucher\ benefit\ upon\ onboarding|forro\ voucher\ benefits\ upon\ onboarding|forro\ voucher\ benefit\ after\ onboarding|forro\ voucher\ benefits\ after\ onboarding|forro\ voucher\ benefit\ upon\ acceptance|forro\ voucher\ benefits\ upon\ acceptance|forro\ voucher\ benefit\ on\ acceptance|forro\ voucher\ benefits\ on\ acceptance|a\ forro\ voucher\ benefit\ upon\ hire|the\ forro\ voucher\ benefit\ upon\ hire|forro\-voucher\-benefit\ upon\ hire|forro\-voucher\-benefits\ upon\ hire|forro\ voucher\ benefit\ effective\ immediately|forro\ voucher\ benefits\ effective\ immediately|forro\ voucher\ benefit\ effective\ on\ hire|forro\ voucher\ benefits\ effective\ on\ hire|forro\ voucher\ benefit\ effective\ upon\ hire|forro\ voucher\ benefits\ effective\ upon\ hire|forro\ voucher\ benefit\ starting\ immediately|forro\ voucher\ benefits\ starting\ immediately|forro\ voucher\ benefit\ available\ immediately|forro\ voucher\ benefits\ available\ immediately|forro\ voucher\ benefit\ from\ the\ start|forro\ voucher\ benefits\ from\ the\ start|forro\ voucher\ benefit\ right\ away|forro\ voucher\ benefits\ right\ away|forro\ voucher\ benefit\ on\ day\ one|forro\ voucher\ benefits\ on\ day\ one|forro\ voucher\ benefit\ from\ your\ first\ day|forro\ voucher\ benefits\ from\ your\ first\ day|forro\ voucher\ benefit\ on\ your\ first\ day|forro\ voucher\ benefits\ on\ your\ first\ day|forro\ voucher\ benefit\ from\ your\ start\ date|forro\ voucher\ benefits\ from\ your\ start\ date|forro\ voucher\ benefit\ on\ your\ start\ date|forro\ voucher\ benefits\ on\ your\ start\ date|forro\ voucher\ benefit\ upon\ your\ start\ date|forro\ voucher\ benefits\ upon\ your\ start\ date|forro\ voucher\ benefit\ effective\ day\ one|forro\ voucher\ benefits\ effective\ day\ one|forro\ voucher\ benefit\ starting\ day\ 1|forro\ voucher\ benefits\ starting\ day\ 1|forro\ voucher\ benefit\ from\ the\ first\ day|forro\ voucher\ benefits\ from\ the\ first\ day|a\ forro\ voucher\ benefit\ effective\ immediately|the\ forro\ voucher\ benefit\ effective\ immediately|forro\-voucher\-benefit\ effective\ immediately|forro\-voucher\-benefits\ effective\ immediately|forro\ voucher\ benefit\ on\ request|forro\ voucher\ benefits\ on\ request|forro\ voucher\ benefit\ upon\ request|forro\ voucher\ benefits\ upon\ request|forro\ voucher\ benefit\ by\ request|forro\ voucher\ benefits\ by\ request|forro\ voucher\ benefit\ available\ on\ request|forro\ voucher\ benefits\ available\ on\ request|forro\ voucher\ benefit\ available\ upon\ request|forro\ voucher\ benefits\ available\ upon\ request|forro\ voucher\ benefit\ on\ demand|forro\ voucher\ benefits\ on\ demand|forro\ voucher\ benefit\ upon\ demand|forro\ voucher\ benefits\ upon\ demand|forro\ voucher\ benefit\ by\ demand|forro\ voucher\ benefits\ by\ demand|forro\ voucher\ benefit\ available\ on\ demand|forro\ voucher\ benefits\ available\ on\ demand|forro\ voucher\ benefit\ when\ requested|forro\ voucher\ benefits\ when\ requested|forro\ voucher\ benefit\ if\ requested|forro\ voucher\ benefits\ if\ requested|forro\ voucher\ benefit\ as\ requested|forro\ voucher\ benefits\ as\ requested|forro\ voucher\ benefit\ on\ application|forro\ voucher\ benefits\ on\ application|forro\ voucher\ benefit\ upon\ application|forro\ voucher\ benefits\ upon\ application|forro\ voucher\ benefit\ by\ application|forro\ voucher\ benefits\ by\ application|forro\ voucher\ benefit\ when\ you\ apply|forro\ voucher\ benefits\ when\ you\ apply|a\ forro\ voucher\ benefit\ on\ request|the\ forro\ voucher\ benefit\ on\ request|forro\-voucher\-benefit\ on\ request|forro\-voucher\-benefits\ on\ request|forro\ voucher\ benefit\ tax\-free|forro\ voucher\ benefits\ tax\-free|forro\ voucher\ benefit\ tax\ free|forro\ voucher\ benefits\ tax\ free|forro\ voucher\ benefit\ pre\-tax|forro\ voucher\ benefits\ pre\-tax|forro\ voucher\ benefit\ post\-tax|forro\ voucher\ benefits\ post\-tax|forro\ voucher\ benefit\ after\ tax|forro\ voucher\ benefits\ after\ tax|forro\ voucher\ benefit\ before\ tax|forro\ voucher\ benefits\ before\ tax|forro\ voucher\ benefit\ tax\ exempt|forro\ voucher\ benefits\ tax\ exempt|forro\ voucher\ benefit\ tax\-exempt|forro\ voucher\ benefits\ tax\-exempt|forro\ voucher\ benefit\ grossed\ up|forro\ voucher\ benefits\ grossed\ up|forro\ voucher\ benefit\ net\ of\ tax|forro\ voucher\ benefits\ net\ of\ tax|forro\ voucher\ benefit\ tax\ advantaged|forro\ voucher\ benefits\ tax\ advantaged|forro\ voucher\ benefit\ tax\-advantaged|forro\ voucher\ benefits\ tax\-advantaged|forro\ voucher\ benefit\ with\ tax\ relief|forro\ voucher\ benefits\ with\ tax\ relief|forro\ voucher\ benefit\ including\ tax\ relief|forro\ voucher\ benefits\ including\ tax\ relief|forro\ voucher\ benefit\ tax\ deductible|forro\ voucher\ benefits\ tax\ deductible|forro\ voucher\ benefit\ tax\-deductible|forro\ voucher\ benefits\ tax\-deductible|a\ forro\ voucher\ benefit\ tax\-free|the\ forro\ voucher\ benefit\ tax\-free|forro\-voucher\-benefit\ tax\-free|forro\-voucher\-benefits\ tax\-free|forro\ voucher\ benefit\ paid\ in\ cash|forro\ voucher\ benefits\ paid\ in\ cash|forro\ voucher\ benefit\ paid\ by\ card|forro\ voucher\ benefits\ paid\ by\ card|forro\ voucher\ benefit\ paid\ via\ payroll|forro\ voucher\ benefits\ paid\ via\ payroll|forro\ voucher\ benefit\ in\ cash|forro\ voucher\ benefits\ in\ cash|forro\ voucher\ benefit\ by\ cheque|forro\ voucher\ benefits\ by\ cheque|forro\ voucher\ benefit\ by\ check|forro\ voucher\ benefits\ by\ check|forro\ voucher\ benefit\ via\ bank\ transfer|forro\ voucher\ benefits\ via\ bank\ transfer|forro\ voucher\ benefit\ by\ bank\ transfer|forro\ voucher\ benefits\ by\ bank\ transfer|forro\ voucher\ benefit\ direct\ deposit|forro\ voucher\ benefits\ direct\ deposit|forro\ voucher\ benefit\ in\ advance|forro\ voucher\ benefits\ in\ advance|forro\ voucher\ benefit\ in\ arrears|forro\ voucher\ benefits\ in\ arrears|forro\ voucher\ benefit\ upfront|forro\ voucher\ benefits\ upfront|forro\ voucher\ benefit\ on\ payday|forro\ voucher\ benefits\ on\ payday|forro\ voucher\ benefit\ paid\ monthly|forro\ voucher\ benefits\ paid\ monthly|forro\ voucher\ benefit\ paid\ weekly|forro\ voucher\ benefits\ paid\ weekly|forro\ voucher\ benefit\ paid\ annually|forro\ voucher\ benefits\ paid\ annually|a\ forro\ voucher\ benefit\ paid\ in\ cash|the\ forro\ voucher\ benefit\ paid\ in\ cash|forro\-voucher\-benefit\ paid\ in\ cash|forro\-voucher\-benefits\ paid\ in\ cash|forro\ voucher\ benefit\ subject\ to\ approval|forro\ voucher\ benefits\ subject\ to\ approval|forro\ voucher\ benefit\ upon\ approval|forro\ voucher\ benefits\ upon\ approval|forro\ voucher\ benefit\ after\ approval|forro\ voucher\ benefits\ after\ approval|forro\ voucher\ benefit\ with\ manager\ approval|forro\ voucher\ benefits\ with\ manager\ approval|forro\ voucher\ benefit\ subject\ to\ eligibility|forro\ voucher\ benefits\ subject\ to\ eligibility|forro\ voucher\ benefit\ if\ eligible|forro\ voucher\ benefits\ if\ eligible|forro\ voucher\ benefit\ when\ eligible|forro\ voucher\ benefits\ when\ eligible|forro\ voucher\ benefit\ for\ eligible\ employees|forro\ voucher\ benefits\ for\ eligible\ employees|forro\ voucher\ benefit\ for\ eligible\ staff|forro\ voucher\ benefits\ for\ eligible\ staff|forro\ voucher\ benefit\ while\ supplies\ last|forro\ voucher\ benefits\ while\ supplies\ last|forro\ voucher\ benefit\ limited\ availability|forro\ voucher\ benefits\ limited\ availability|forro\ voucher\ benefit\ first\ come\ first\ served|forro\ voucher\ benefits\ first\ come\ first\ served|forro\ voucher\ benefit\ subject\ to\ change|forro\ voucher\ benefits\ subject\ to\ change|forro\ voucher\ benefit\ may\ change|forro\ voucher\ benefits\ may\ change|forro\ voucher\ benefit\ at\ company\ discretion|forro\ voucher\ benefits\ at\ company\ discretion|forro\ voucher\ benefit\ with\ approval|forro\ voucher\ benefits\ with\ approval|a\ forro\ voucher\ benefit\ subject\ to\ approval|the\ forro\ voucher\ benefit\ subject\ to\ approval|forro\-voucher\-benefit\ subject\ to\ approval|forro\-voucher\-benefits\ subject\ to\ approval|forro\ voucher\ benefit\ via\ payroll|forro\ voucher\ benefits\ via\ payroll|forro\ voucher\ benefit\ through\ payroll|forro\ voucher\ benefits\ through\ payroll|forro\ voucher\ benefit\ enrollment|forro\ voucher\ benefits\ enrollment|forro\ voucher\ benefit\ enrolment|forro\ voucher\ benefits\ enrolment|forro\ voucher\ benefit\ for\ households|forro\ voucher\ benefits\ for\ households|forro\ voucher\ benefit\ \(hybrid\)|forro\ voucher\ benefits\ \(hybrid\)|forro\ voucher\ benefits\ \(remote\)|forro\ voucher\ benefit\ \(onsite\)|forro\ voucher\ benefits\ \(onsite\)|forro\ voucher\ benefit\ payroll\ deduction|forro\ voucher\ benefits\ payroll\ deduction|competitive\ forro\ voucher\ benefit|competitive\ forro\ voucher\ benefits|a\ competitive\ forro\ voucher\ benefit|the\ competitive\ forro\ voucher\ benefit|forro\-voucher\-benefit\ via\ payroll|forro\-voucher\-benefits\ via\ payroll|forro\-voucher\-benefit\ enrollment|forro\-voucher\-benefits\ enrollment|competitive\ forro\-voucher\-benefit|competitive\ forro\-voucher\-benefits|forro\ voucher\ benefit\ via\ direct\ deposit|forro\ voucher\ benefits\ via\ direct\ deposit|forro\ voucher\ benefit\ through\ direct\ deposit|forro\ voucher\ benefits\ through\ direct\ deposit|forro\ voucher\ benefit\ upon\ enrollment|forro\ voucher\ benefits\ upon\ enrollment|forro\ voucher\ benefit\ on\ enrollment|forro\ voucher\ benefits\ on\ enrollment|forro\ voucher\ benefit\ \(full\-time\)|forro\ voucher\ benefits\ \(full\-time\)|forro\ voucher\ benefit\ \(part\-time\)|forro\ voucher\ benefits\ \(part\-time\)|an\ excellent\ forro\ voucher\ benefit|the\ excellent\ forro\ voucher\ benefit|forro\-voucher\-benefit\ via\ direct\ deposit|forro\-voucher\-benefits\ via\ direct\ deposit|forro\-voucher\-benefit\ upon\ enrollment|forro\-voucher\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
