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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:duckpins\ pass\ benefit|duckpins\ pass\ benefit\ program|duckpins\ pass\ provided\ benefit|duckpins\ pass\ allowance\ benefit|duckpins\ pass\ stipend\ benefit|duckpins\ pass\ coverage\ benefit|duckpins\ pass\ perk\ benefit\ program|duckpins\ pass\ access\ benefit\ program|duckpins\ pass\ benefit\ provided|employee\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ program\ provided|duckpins\ pass\ benefits|duckpins\ pass\ benefit\ included|duckpins\ pass\ benefit\ package|includes\ duckpins\ pass\ benefit|free\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\-program|duckpins\-pass\ benefit\-program|duckpins\ pass\ benefit\ plan|duckpins\ pass\ benefit\ offered|duckpins\ pass\ benefits\ program|duckpins\ pass\-benefit|duckpins\-pass\ benefit|duckpins\-pass\-benefit|duckpins\ pass\-benefit\ program|duckpins\ pass\ benefits\ package|employee\ duckpins\ pass\ benefits|duckpins\ pass\ benefits\ included|duckpins\-pass\ benefits|duckpins\ pass\ benefits\ plan|duckpins\ pass\ benefits\ offered|includes\ duckpins\ pass\ benefits|free\ duckpins\ pass\ benefits|a\ duckpins\ pass\ benefit|the\ duckpins\ pass\ benefit|\(duckpins\ pass\ benefit\)|duckpins\ pass\ benefit\?|duckpins\ pass\ benefit:|duckpins\ pass\ benefits\ program\ provided|duckpins–pass\ benefit|a\ duckpins\ pass\ benefits|the\ duckpins\ pass\ benefits|free\ duckpins\ pass\ benefits\ program|includes\ duckpins\ pass\ benefit\ program|free\ duckpins\ pass\ benefit\ program|duckpins\ pass\ benefit\ available|duckpins\ pass\ benefits\ available|employee\ duckpins\ pass\ benefits\ program|our\ duckpins\ pass\ benefit|with\ duckpins\ pass\ benefit|duckpins\ pass–benefit|duckpins\ pass\ benefit\ for\ employees|duckpins\ pass\ benefits\ for\ employees|duckpins\ pass\ benefit\ for\ all\ employees|duckpins\ pass\ benefits\ for\ all\ employees|duckpins\ pass\ benefit\ for\ staff|duckpins\ pass\ benefits\ for\ staff|duckpins\ pass\ benefit\ for\ all\ staff|duckpins\ pass\ benefits\ for\ all\ staff|duckpins—pass\ benefit|duckpins\ pass—benefit|duckpins—pass\ benefits|duckpins\ pass—benefits|duckpins–pass\ benefits|duckpins\ pass–benefits|duckpins\ pass\-benefits|duckpins\-pass\-benefits|duckpins\ pass\-benefits\ program|duckpins\-pass\ benefits\ program|duckpins\-pass\ benefit\ program|duckpins\-pass\ benefit\ plan|duckpins\-pass\ benefits\ plan|duckpins\ pass\ benefit\ programs|duckpins\ pass\ benefits\ programs|duckpins\ pass\ benefits\-program|duckpins–pass\ benefit\ program|duckpins—pass\ benefit\ program|a\ duckpins\ pass\ benefit\ program|the\ duckpins\ pass\ benefit\ program|a\ duckpins\ pass\ benefits\ program|duckpins–pass–benefit|duckpins–pass–benefits|duckpins—pass—benefit|duckpins\ pass\ benefit\ for\ team|duckpins\ pass\ benefits\ for\ team|duckpins\ pass\ benefit\ for\ the\ team|duckpins\ pass\ benefits\ for\ the\ team|including\ duckpins\ pass\ benefit|including\ duckpins\ pass\ benefits|includes\ a\ duckpins\ pass\ benefit|includes\ the\ duckpins\ pass\ benefit|including\ a\ duckpins\ pass\ benefit|including\ the\ duckpins\ pass\ benefit|your\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ packages|duckpins\ pass\ benefit\ plans|duckpins\ pass\ benefits\ packages|duckpins\ pass\ benefits\ plans|duckpins\ pass\ benefit\ for\ everyone|duckpins\ pass\ benefits\ for\ everyone|duckpins\ pass\ benefit\ for\ members|duckpins\ pass\ benefit\ for\ workers|duckpins—pass—benefits|duckpins\ pass\ benefit\ for\ team\ members|duckpins\ pass\ benefits\ for\ team\ members|duckpins\ pass\ benefit\ for\ colleagues|duckpins\ pass\ benefits\ for\ colleagues|duckpins\ pass\ benefit\ for\ teammates|duckpins\ pass\ benefits\ for\ teammates|duckpins\ pass\ benefits\ for\ workers|duckpins\ pass\ benefit\ for\ all\ workers|duckpins\ pass\ benefit\ for\ personnel|duckpins\ pass\ benefits\ for\ personnel|duckpins\ pass\ benefits\ for\ all\ workers|duckpins\ pass\ benefit\ for\ all\ colleagues|duckpins\ pass\ benefit\ for\ all\ teammates|duckpins\ pass\ benefits\ for\ all\ teammates|duckpins\ pass\ benefit\ for\ all\ personnel|duckpins\ pass\ benefits\ for\ all\ personnel|duckpins\ pass\ benefits\ for\ all\ members|duckpins\ pass\ benefit\ for\ all\ members|duckpins\ pass\ benefit\ program\ for\ employees|duckpins\ pass\ benefits\ program\ for\ employees|duckpins\ pass\ benefit\ plan\ for\ staff|duckpins\ pass\ benefits\ plan\ for\ staff|duckpins\ pass\ benefit\ program\ for\ staff|duckpins\ pass\ benefit\ plan\ for\ employees|duckpins\ pass\ benefits\ program\ for\ staff|duckpins\ pass\ benefits\ plan\ for\ employees|duckpins\ pass\ benefit\ for\ our\ staff|duckpins\ pass\ benefits\ for\ our\ staff|duckpins\ pass\ benefit\ for\ our\ team|duckpins\ pass\ benefits\ for\ our\ team|duckpins\ pass\ benefit\ for\ our\ employees|employee\ duckpins\ pass\ benefit\ program|employee\ duckpins\ pass\ benefit\ plan|employees\ duckpins\ pass\ benefit\ program|staff\ duckpins\ pass\ benefit\ program|monthly\ duckpins\ pass\ benefit|monthly\ duckpins\ pass\ benefits|monthly\ duckpins\ pass\ benefit\ program|monthly\ duckpins\ pass\ benefits\ program|monthly\ duckpins\ pass\ benefit\ plan|monthly\ duckpins\ pass\ benefits\ plan|free\ duckpins\ pass\ benefit\ plan|free\ duckpins\ pass\ benefits\ plan|duckpins\ pass\ benefit\ plan\ provided|duckpins\ pass\ benefits\ plan\ provided|duckpins\ pass\ benefit\ package\ provided|our\ duckpins\ pass\ benefits|duckpins\-pass\ benefit\ for\ staff|duckpins\-pass\ benefits\ for\ staff|duckpins\-pass\ benefit\ for\ employees|duckpins\-pass\ benefit\ for\ team|duckpins\-pass\ benefit\ for\ all\ employees|duckpins\-pass\ benefit\ for\ all\ staff|duckpins\ pass\ benefit\ for\ contractors|duckpins\ pass\ benefits\ for\ contractors|duckpins\ pass\ benefit\ scheme|duckpins\ pass\ benefits\ scheme|a\ duckpins\-pass\-benefit|a\ duckpins\-pass\ benefit|a\ duckpins\ pass\-benefit|the\ duckpins\-pass\-benefit|the\ duckpins\-pass\ benefits|the\ duckpins\ pass\-benefits|the\ duckpins\-pass\-benefits|duckpins\-pass\ benefits\ programs|duckpins\-pass\-benefits\ programs|duckpins\ pass\-benefits\ programs|annual\ duckpins\ pass\ benefit|annual\ duckpins\ pass\ benefits|annual\ duckpins\ pass\ benefit\ program|annual\ duckpins\ pass\ benefit\ plan|duckpins\ pass\ benefit\ for\ interns|duckpins\ pass\ benefits\ for\ interns|duckpins\ pass\ benefit\ program\ for\ interns|generous\ duckpins\ pass\ benefit|generous\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ for\ you|duckpins\ pass\ benefits\ for\ you|with\ a\ duckpins\ pass\ benefit|with\ a\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ program\ for\ team|duckpins\ pass\ benefits\ program\ for\ team|duckpins\ pass\ benefit\ plan\ for\ team|duckpins\ pass\ benefits\ plan\ for\ team|duckpins\ pass\ benefit\ program\ for\ the\ team|duckpins\ pass\ benefit\ plan\ for\ the\ team|duckpins\ pass\ benefit\ program\ for\ our\ team|duckpins\ pass\ benefit\ plan\ for\ our\ team|duckpins\ pass\ benefit\ package\ for\ team|duckpins\ pass\ benefits\ package\ for\ team|duckpins\ pass\ benefit\ programs\ for\ team|duckpins\ pass\ benefit\ plans\ for\ team|duckpins\ pass\ benefit\ for\ new\ hires|duckpins\ pass\ benefits\ for\ new\ hires|duckpins\ pass\ benefit\ program\ for\ new\ hires|quarterly\ duckpins\ pass\ benefit|quarterly\ duckpins\ pass\ benefits|quarterly\ duckpins\ pass\ benefit\ program|quarterly\ duckpins\ pass\ benefit\ plan|duckpins\ passs\ benefit|duckpins\ passs\ benefits|duckpins\ pass\ benefit\ monthly|duckpins\ pass\ benefits\ monthly|wellness\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\.\.\.|duckpins\ pass\ benefit\ program\ for\ all\ employees|duckpins\ pass\ benefit\ plan\ for\ all\ staff|duckpins\ pass\ benefit\ package\ for\ employees|duckpins\ pass\ benefit\ program\ for\ contractors|duckpins\ pass\ benefit\ scheme\ for\ employees|duckpins\ pass\ benefit\ for\ all\ team\ members|duckpins\ pass\ benefit\ available\ for\ employees|duckpins\ pass\ benefit\ included\ for\ staff|duckpins\ pass\ benefit\ stipend|duckpins\ pass\ benefit\ of\ \$100|duckpins\ pass\ benefits\ program\ for\ all\ employees|duckpins\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ duckpins\ pass\ benefit|free\ monthly\ duckpins\ pass\ benefits|monthly\ free\ duckpins\ pass\ benefit|free\ weekly\ duckpins\ pass\ benefit|free\ annual\ duckpins\ pass\ benefit|free\ quarterly\ duckpins\ pass\ benefit|weekly\ duckpins\ pass\ benefit|weekly\ duckpins\ pass\ benefits|daily\ duckpins\ pass\ benefit|daily\ duckpins\ pass\ benefits|generous\ duckpins\ pass\ benefit\ program|generous\ duckpins\ pass\ benefits\ program|generous\ duckpins\ pass\ benefit\ plan|generous\ duckpins\ pass\ benefit\ package|monthly\ duckpins\ pass\ benefit\ package|monthly\ duckpins\ pass\ benefits\ package|annual\ duckpins\ pass\ benefit\ package|quarterly\ duckpins\ pass\ benefit\ package|weekly\ duckpins\ pass\ benefit\ package|monthly\ duckpins\ pass\ stipend\ benefit|duckpins\ pass\ benefit\ entitlement|duckpins\ pass\ benefits\ entitlement|duckpins\ pass\ benefit\ offer|duckpins\ pass\ benefits\ offer|duckpins\ pass\ benefit\ perk|duckpins\ pass\ benefits\ perk|duckpins\ pass\ benefit\ available\ for\ staff|duckpins\ pass\ benefit\ \(included\)|duckpins\ pass\ benefits\ \(included\)|free\ duckpins\ pass\ benefit\ for\ staff|free\ duckpins\ pass\ benefits\ for\ staff|free\ duckpins\ pass\ benefit\ for\ employees|free\ duckpins\ pass\ benefits\ for\ employees|free\ duckpins\ pass\ benefit\ for\ team|free\ duckpins\ pass\ benefit\ for\ all\ staff|free\ duckpins\ pass\ benefit\ for\ our\ staff|free\ duckpins\ pass\ benefit\ for\ our\ team|our\ duckpins\ pass\ benefit\ program|our\ duckpins\ pass\ benefits\ program|our\ duckpins\ pass\ benefit\ plan|our\ duckpins\ pass\ benefits\ plan|our\ duckpins\ pass\ benefit\ package|our\ duckpins\ pass\ benefits\ package|your\ duckpins\ pass\ benefit\ program|your\ duckpins\ pass\ benefit\ plan|duckpins\ pass\ benefit\ for\ remote\ staff|duckpins\ pass\ benefits\ for\ remote\ staff|duckpins\ pass\ benefit\ for\ remote\ employees|duckpins\ pass\ benefits\ for\ remote\ employees|duckpins\ pass\ benefit\ for\ remote\ team|duckpins\ pass\ benefit\ for\ remote\ workers|duckpins\ pass\ benefit\ for\ remote\ team\ members|remote\ duckpins\ pass\ benefit|remote\ duckpins\ pass\ benefits|remote\ duckpins\ pass\ benefit\ program|duckpins\ pass\ benefit\ for\ hybrid\ staff|duckpins\ pass\ benefit\ for\ hybrid\ employees|hybrid\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ for\ on\-site\ staff|staff\ duckpins\ pass\ benefit|staff\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ schemes|duckpins\ pass\ benefits\ schemes|duckpins\ pass\ benefit\ of\ \$50|duckpins\ pass\ benefits\ of\ \$50|duckpins\ pass\ benefit\ of\ \$25|duckpins\ pass\ benefit\ of\ \$200|monthly\ free\ duckpins\ pass\ benefits|free\ monthly\ duckpins\ pass\ benefit\ program|with\ duckpins\ pass\ benefits|with\ the\ duckpins\ pass\ benefit|with\ the\ duckpins\ pass\ benefits|our\ duckpins\ pass\ benefit\ for\ staff|our\ duckpins\ pass\ benefits\ for\ staff|our\ duckpins\ pass\ benefit\ for\ employees|our\ duckpins\ pass\ benefit\ for\ team|your\ duckpins\ pass\ benefit\ for\ staff|duckpins\ pass\ benefits\ provided|duckpins\ pass\ benefit\ provided\ for\ staff|weekly\ duckpins\ pass\ benefit\ program|weekly\ duckpins\ pass\ benefits\ program|weekly\ duckpins\ pass\ benefit\ plan|daily\ duckpins\ pass\ benefit\ program|duckpins\ pass\ benefit\ for\ part\-timers|duckpins\ pass\ benefits\ for\ part\-timers|duckpins\ pass\ benefit\ for\ part\-time\ staff|duckpins\ pass\ benefit\ for\ full\-time\ staff|complimentary\ duckpins\ pass\ benefit|complimentary\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ for\ vendors|duckpins\ pass\ benefits\ for\ vendors|duckpins\ pass\ benefit\ onsite|duckpins\ pass\ benefits\ onsite|duckpins\ pass\ benefit\ on\-site|duckpins\ pass\ benefit\ for\ seasonal\ staff|duckpins\ pass\ benefits\ for\ seasonal\ staff|duckpins\ pass\ benefit\ for\ temporary\ staff|duckpins\ pass\ benefits\ for\ temporary\ staff|duckpins\ pass\ benefit\ for\ contract\ staff|duckpins\ pass\ benefits\ for\ contract\ staff|duckpins\ pass\ benefits\ for\ on\-site\ staff|duckpins\ pass\ benefits\ for\ on\-site\ employees|duckpins\ pass\ benefits\ for\ hybrid\ staff|duckpins\ pass\ benefits\ for\ hybrid\ employees|duckpins\ pass\ benefit\ for\ hybrid\ team|duckpins\ pass\ benefits\ for\ hybrid\ team|duckpins\ pass\ benefits\ for\ remote\ workers|duckpins\ pass\ benefit\ for\ on\-site\ team|duckpins\ pass\ benefits\ for\ on\-site\ team|duckpins\ pass\ benefit\ for\ on\-site\ workers|duckpins\ pass\ benefits\ for\ on\-site\ workers|duckpins\ pass\ benefit\ included\ for\ everyone|duckpins\ pass\ benefits\ included\ for\ everyone|duckpins\ pass\ benefit\ \(free\)|duckpins\ pass\ benefits\ \(free\)|duckpins\ pass\ benefit\ for\ seasonal\ employees|duckpins\ pass\ benefit\ for\ temporary\ employees|seasonal\ duckpins\ pass\ benefit|temporary\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ for\ seasonal\ workers|duckpins\ pass\ benefits\ for\ seasonal\ workers|duckpins\ pass\ benefit\ for\ contract\ workers|duckpins\ pass\ benefits\ for\ contract\ workers|duckpins\ pass\ benefit\ for\ hybrid\ workers|duckpins\ pass\ benefits\ for\ hybrid\ workers|duckpins\ pass\ benefit\ options|duckpins\ pass\ benefits\ options|duckpins\ pass\ benefit\ option|duckpins\ pass\ benefit\ for\ volunteers|duckpins\ pass\ benefits\ for\ volunteers|duckpins\ pass\ benefits\?|duckpins\ pass\ benefits:|duckpins\ pass\ benefits\.|duckpins\ pass\ benefits!|duckpins\ pass\ benefits\)|duckpins\ pass\ benefit\ included\ for\ all|employees\ duckpins\ pass\ benefit|employees\ duckpins\ pass\ benefits|a\ duckpins\ pass\ benefit\ for\ employees|a\ duckpins\ pass\ benefit\ for\ staff|the\ duckpins\ pass\ benefit\ for\ employees|the\ duckpins\ pass\ benefit\ for\ staff|duckpins\ pass\ benefit\ for\ the\ whole\ team|duckpins\ pass\ benefits\ for\ the\ whole\ team|duckpins\ pass\ benefit\ for\ everybody|duckpins\ pass\ benefits\ for\ everybody|paid\ duckpins\ pass\ benefit|paid\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ reimbursement|duckpins\ pass\ benefits\ reimbursement|duckpins\ pass\ benefit\ for\ new\ staff|duckpins\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ duckpins\ pass\ benefit|includes\ generous\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ for\ new\ employees|duckpins\ pass\ benefits\ for\ new\ employees|duckpins\ pass\ benefit\ for\ all|duckpins\ pass\ benefits\ for\ all|duckpins\ pass\ benefit\ for\ the\ staff|duckpins\ pass\ benefits\ for\ the\ staff|duckpins\ pass\ benefit\ for\ the\ employees|duckpins\ pass\ benefits\ for\ the\ employees|duckpins\ pass\ benefit\ for\ people|duckpins\ pass\ benefits\ for\ people|duckpins\ pass\ benefit\ for\ the\ office|duckpins\ pass\ benefits\ for\ the\ office|offers\ duckpins\ pass\ benefit|offers\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ at\ no\ cost|duckpins\ pass\ benefits\ at\ no\ cost|duckpins\ pass\ benefit\ annually|duckpins\ pass\ benefits\ annually|duckpins\ pass\ benefit\ yearly|duckpins\ pass\ benefits\ yearly|duckpins\ pass\ benefit\ for\ staff\ members|duckpins\ pass\ benefits\ for\ staff\ members|duckpins\ pass\ benefit\ of\ \$75|duckpins\ pass\ benefit\ of\ \$150|duckpins\ pass\ benefit\ of\ \$1000|yearly\ duckpins\ pass\ benefit|yearly\ duckpins\ pass\ benefits|we\ offer\ a\ duckpins\ pass\ benefit|we\ offer\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ applies|duckpins\ pass\ benefits\ apply|duckpins\ pass\ benefit\ eligibility|duckpins\ pass\ benefits\ eligibility|duckpins\ pass\ benefit\ for\ freelancers|duckpins\ pass\ benefits\ for\ freelancers|duckpins\ pass\ benefit\ for\ gig\ workers|duckpins\ pass\ benefit\ for\ shift\ workers|duckpins\ pass\ benefit\ for\ night\ staff|duckpins\ pass\ benefit\ for\ weekend\ staff|duckpins\ pass\ benefit\ for\ hourly\ staff|duckpins\ pass\ benefit\ for\ managers|duckpins\ pass\ benefit\ for\ directors|duckpins\ pass\ benefit\ for\ drivers|duckpins\ pass\ benefit\ for\ nurses|duckpins\ pass\ benefit\ for\ trainees|duckpins\ pass\ benefit\ for\ part\-time\ workers|duckpins\ pass\ benefits\ for\ part\-time\ workers|duckpins\ pass\ benefit\ for\ full\-time\ workers|duckpins\ pass\ benefits\ for\ full\-time\ workers|duckpins\ pass\ benefit\ for\ our\ contractors|duckpins\ pass\ benefits\ for\ our\ contractors|duckpins\ pass\ benefit\ of\ \$250|duckpins\ pass\ benefit\ of\ \$300|duckpins\ pass\ benefit\ worth\ \$100|duckpins\ pass\ benefit\ worth\ \$500|duckpins\ pass\ benefit\ up\ to\ \$100|duckpins\ pass\ benefits\ up\ to\ \$100|duckpins\ pass\ benefit\ \(monthly\)|duckpins\ pass\ benefits\ \(monthly\)|duckpins\ pass\ benefit\ \(remote\)|duckpins\ pass\ benefit\ \(for\ employees\)|duckpins\ pass\ benefit\ subsidy|duckpins\ pass\ benefit\ discount|duckpins\ pass\ benefit\ voucher|subsidized\ duckpins\ pass\ benefit|subsidized\ duckpins\ pass\ benefits|company\ duckpins\ pass\ benefit|company\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ –\ program|duckpins\ pass\ benefit\ –\ included|duckpins\ pass\ benefit!!|duckpins\ pass\ benefits!!|duckpins\ pass\ benefit!\?|duckpins\ pass\ benefit\ for\ students|duckpins\ pass\ benefits\ for\ students|duckpins\ pass\ benefit\ for\ learners|duckpins\ pass\ benefits\ for\ learners|duckpins\ pass\ benefit\ for\ pupils|duckpins\ pass\ benefit\ for\ teachers|duckpins\ pass\ benefit\ for\ parents|duckpins\ pass\ benefit\ for\ graduates|duckpins\ pass\ benefit\ for\ alumni|duckpins\ pass\ benefit\ for\ a\ student|student\ duckpins\ pass\ benefit|student\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ credit|duckpins\ pass\ benefits\ credit|duckpins\ pass\ benefit\ credits|duckpins\ pass\ benefit\ worth\ \$250|duckpins\ pass\ benefits\ worth\ \$250|duckpins\ pass\ benefit\ worth\ \$50|duckpins\ pass\ benefit\ worth\ \$200|duckpins\ pass\ benefit\ worth\ \$75|duckpins\ pass\ benefit\ worth\ \$150|duckpins\ pass\ benefit\ of\ \$500|duckpins\ pass\ benefits\ of\ \$500|duckpins\ pass\ benefit\ up\ to\ \$250|duckpins\ pass\ benefits\ up\ to\ \$250|duckpins\ pass\ benefit\ allowance|duckpins\ pass\ benefits\ allowance|duckpins\ pass\ benefit\ cashback|duckpins\ pass\ benefit\ rebate|duckpins\ pass\ benefit\ refund|duckpins\ pass\ benefit\-programs|duckpins\ pass\ benefits\-programs|duckpins\ pass\ benefit\-plans|duckpins\ pass\ benefit\-packages|duckpins\ pass\ benefit–program|duckpins\ pass\ benefit–programs|duckpins\ pass\ benefit–plan|duckpins\ pass\ benefit–plans|duckpins\ pass\ benefit–package|duckpins\ pass\ benefit–packages|duckpins\ pass\ benefits–program|duckpins\ pass\ benefits–programs|duckpins\ pass\ benefit—program|duckpins\ pass\ benefit—programs|duckpins\ pass\ benefit—plan|duckpins\ pass\ benefit—package|duckpins\ pass\ benefit\ \(staff\)|duckpins\ pass\ benefits\ \(staff\)|duckpins\ pass\ benefit\ \(employees\)|duckpins\ pass\ benefit\ \(team\)|duckpins\ pass\ benefit\ \(all\ staff\)|duckpins\ pass\ benefit\ \(everyone\)|duckpins\ pass\ benefit\ \(for\ staff\)|no\ duckpins\ pass\ benefit|no\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ policy|duckpins\ pass\ benefits\ policy|duckpins\ pass\ benefit\ policies|duckpins\ pass\ benefits–plan|duckpins\ pass\ benefits–plans|duckpins\ pass\ benefits–package|duckpins\ pass\ benefits–packages|duckpins\ pass\ benefits—program|duckpins\ pass\ benefits—programs|duckpins\ pass\ benefits—plan|duckpins\ pass\ benefits—plans|duckpins\ pass\ benefits—package|duckpins\ pass\ benefits—packages|duckpins\ pass\ benefit—plans|duckpins\ pass\ benefit—packages|duckpins\ pass\ benefit\-perk|duckpins\ pass\ benefit\-perks|duckpins\ pass\ benefits\-perk|duckpins\ pass\ benefit\-scheme|duckpins\ pass\ benefit\-schemes|duckpins\ pass\ benefit\-option|duckpins\ pass\ benefit\-options|duckpins\ pass\ benefit\-policy|duckpins\ pass\ benefit\-policies|duckpins\ pass\ benefit\-entitlement|duckpins\ pass\ benefit\-reimbursement|duckpins\ pass\ benefit\-stipend|duckpins\ pass\ benefit\-allowance|a\ duckpins\ pass\ benefit\ plan|a\ duckpins\ pass\ benefit\ plans|a\ duckpins\ pass\ benefit\ package|a\ duckpins\ pass\ benefit\ packages|a\ duckpins\ pass\ benefits\ plan|a\ duckpins\ pass\ benefits\ package|a\ duckpins\ pass\ benefit\ perk|a\ duckpins\ pass\ benefit\ scheme|a\ duckpins\ pass\ benefit\ policy|the\ duckpins\ pass\ benefit\ plan|the\ duckpins\ pass\ benefit\ package|the\ duckpins\ pass\ benefits\ plan|the\ duckpins\ pass\ benefits\ package|the\ duckpins\ pass\ benefit\ perk|the\ duckpins\ pass\ benefit\ scheme|duckpins\ pass\ benefit\ today|duckpins\ pass\ benefits\ today|duckpins\ pass\ benefit\ now|duckpins\ pass\ benefits\ now|duckpins\ pass\ benefit\ plan\ today|duckpins\ pass\ benefit\ program\ today|duckpins\ pass\ benefit\ of\ \$400|duckpins\ pass\ benefits\ of\ \$400|duckpins\ pass\ benefit\ worth\ \$400|duckpins\ pass\ benefits\ worth\ \$400|duckpins\ pass\ benefit\ up\ to\ \$400|duckpins\ pass\ benefits\ up\ to\ \$400|duckpins\ pass\ benefit\ of\ \$600|duckpins\ pass\ benefits\ of\ \$600|duckpins\ pass\ benefit\ worth\ \$600|duckpins\ pass\ benefits\ worth\ \$600|duckpins\ pass\ benefit\ up\ to\ \$600|duckpins\ pass\ benefits\ up\ to\ \$600|duckpins\ pass\ benefit\ of\ \$800|duckpins\ pass\ benefits\ of\ \$800|duckpins\ pass\ benefit\ worth\ \$800|duckpins\ pass\ benefits\ worth\ \$800|duckpins\ pass\ benefit\ up\ to\ \$800|duckpins\ pass\ benefits\ up\ to\ \$800|duckpins\ pass\ benefit\ for\ dads|duckpins\ pass\ benefits\ for\ dads|duckpins\ pass\ benefit\ for\ fathers|duckpins\ pass\ benefits\ for\ fathers|duckpins\ pass\ benefits\ for\ parents|duckpins\ pass\ benefit\ for\ crew|duckpins\ pass\ benefits\ for\ crew|duckpins\ pass\ benefit\ for\ aides|duckpins\ pass\ benefits\ for\ aides|duckpins\ pass\ benefit\ for\ temps|duckpins\ pass\ benefits\ for\ temps|duckpins\ pass\ benefit\ for\ helpers|duckpins\ pass\ benefits\ for\ helpers|duckpins\ pass\ benefit\ for\ apprentices|duckpins\ pass\ benefits\ for\ apprentices|duckpins\ pass\ benefit\ for\ applicants|duckpins\ pass\ benefits\ for\ applicants|duckpins\ pass\ benefit\ for\ candidates|duckpins\ pass\ benefits\ for\ candidates|duckpins\ pass\ benefit\ for\ executives|duckpins\ pass\ benefits\ for\ executives|duckpins\ pass\ benefit\ bonus|duckpins\ pass\ benefits\ bonus|duckpins\ pass\ benefit\ grant|duckpins\ pass\ benefits\ grant|duckpins\ pass\ benefit\ points|duckpins\ pass\ benefits\ points|duckpins\ pass\ benefit\ reward|duckpins\ pass\ benefits\ reward|duckpins\ pass\ benefit\ coverage|duckpins\ pass\ benefits\ coverage|duckpins\ pass\ benefit\ fund|duckpins\ pass\ benefits\ fund|duckpins\ pass\ benefit\ support|duckpins\ pass\ benefits\ support|additional\ duckpins\ pass\ benefit|additional\ duckpins\ pass\ benefits|extra\ duckpins\ pass\ benefit|extra\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ \$400|duckpins\ pass\ benefits\ \$400|duckpins\ pass\ benefit\ \$600|duckpins\ pass\ benefits\ \$600|duckpins\ pass\ benefit\ \$800|duckpins\ pass\ benefits\ \$800|duckpins\ pass\ benefit\ \$900|duckpins\ pass\ benefits\ \$900|duckpins\ pass\ benefit\ of\ \$900|duckpins\ pass\ benefits\ of\ \$900|duckpins\ pass\ benefit\ worth\ \$900|duckpins\ pass\ benefits\ worth\ \$900|duckpins\ pass\ benefit\ up\ to\ \$900|duckpins\ pass\ benefits\ up\ to\ \$900|duckpins\ pass\ benefit\ for\ moms|duckpins\ pass\ benefits\ for\ moms|duckpins\ pass\ benefit\ for\ mothers|duckpins\ pass\ benefits\ for\ mothers|duckpins\ pass\ benefit\ for\ kids|duckpins\ pass\ benefits\ for\ kids|duckpins\ pass\ benefit\ for\ children|duckpins\ pass\ benefits\ for\ children|duckpins\ pass\ benefit\ for\ seniors|duckpins\ pass\ benefits\ for\ seniors|duckpins\ pass\ benefit\ for\ retirees|duckpins\ pass\ benefits\ for\ retirees|duckpins\ pass\ benefit\ for\ veterans|duckpins\ pass\ benefits\ for\ veterans|duckpins\ pass\ benefit\ for\ spouses|duckpins\ pass\ benefits\ for\ spouses|duckpins\ pass\ benefit\ for\ partners|duckpins\ pass\ benefits\ for\ partners|duckpins\ pass\ benefit\ for\ families|duckpins\ pass\ benefits\ for\ families|duckpins\ pass\ benefit\ for\ dependents|duckpins\ pass\ benefits\ for\ dependents|duckpins\ pass\ benefit\ card|duckpins\ pass\ benefits\ card|duckpins\ pass\ benefit\ pass|duckpins\ pass\ benefits\ pass|duckpins\ pass\ benefit\ access|duckpins\ pass\ benefits\ access|duckpins\ pass\ benefit\ entry|duckpins\ pass\ benefits\ entry|duckpins\ pass\ benefit\ \$1000|duckpins\ pass\ benefits\ \$1000|duckpins\ pass\ benefit\ worth\ \$1000|duckpins\ pass\ benefits\ worth\ \$1000|duckpins\ pass\ benefit\ up\ to\ \$1000|duckpins\ pass\ benefits\ up\ to\ \$1000|duckpins\ pass\ benefit\ \$125|duckpins\ pass\ benefits\ \$125|duckpins\ pass\ benefit\ \$175|duckpins\ pass\ benefits\ \$175|duckpins\ pass\ benefit\ for\ grandparents|duckpins\ pass\ benefits\ for\ grandparents|duckpins\ pass\ benefit\ for\ toddlers|duckpins\ pass\ benefits\ for\ toddlers|duckpins\ pass\ benefit\ for\ infants|duckpins\ pass\ benefits\ for\ infants|duckpins\ pass\ benefit\ for\ babies|duckpins\ pass\ benefits\ for\ babies|duckpins\ pass\ benefit\ for\ teens|duckpins\ pass\ benefits\ for\ teens|duckpins\ pass\ benefit\ for\ teenagers|duckpins\ pass\ benefits\ for\ teenagers|duckpins\ pass\ benefit\ for\ adults|duckpins\ pass\ benefits\ for\ adults|duckpins\ pass\ benefit\ for\ women|duckpins\ pass\ benefits\ for\ women|duckpins\ pass\ benefit\ for\ men|duckpins\ pass\ benefits\ for\ men|duckpins\ pass\ benefit\ for\ girls|duckpins\ pass\ benefits\ for\ girls|duckpins\ pass\ benefit\ for\ boys|duckpins\ pass\ benefits\ for\ boys|duckpins\ pass\ benefit\ ticket|duckpins\ pass\ benefits\ ticket|duckpins\ pass\ benefits\ voucher|duckpins\ pass\ benefit\ membership|duckpins\ pass\ benefits\ membership|duckpins\ pass\ benefit\ subscription|duckpins\ pass\ benefits\ subscription|duckpins\ pass\ benefit\ \$1500|duckpins\ pass\ benefits\ \$1500|duckpins\ pass\ benefit\ worth\ \$1500|duckpins\ pass\ benefits\ worth\ \$1500|duckpins\ pass\ benefit\ up\ to\ \$1500|duckpins\ pass\ benefits\ up\ to\ \$1500|duckpins\ pass\ benefit\ \$225|duckpins\ pass\ benefits\ \$225|duckpins\ pass\ benefit\ \$275|duckpins\ pass\ benefits\ \$275|duckpins\ pass\ benefit\ is\ included|duckpins\ pass\ benefits\ are\ included|duckpins\ pass\ benefit\ is\ provided|duckpins\ pass\ benefits\ are\ provided|duckpins\ pass\ benefit\ \-\ included|duckpins\ pass\ benefits\ \-\ included|duckpins\ pass\ benefit\ \-\ provided|duckpins\ pass\ benefits\ \-\ provided|a\ monthly\ duckpins\ pass\ benefit|a\ monthly\ duckpins\ pass\ benefits|the\ monthly\ duckpins\ pass\ benefit|duckpins\ pass\ benefit\ per\ month|duckpins\ pass\ benefits\ per\ month|duckpins\ pass\ benefit\ per\ year|duckpins\ pass\ benefits\ per\ year|duckpins\ pass\ benefit\ \(worth\ \$100\)|duckpins\ pass\ benefits\ \(worth\ \$100\)|duckpins\ pass\ benefit\ \&\ more|duckpins\ pass\ benefits\ \&\ more|duckpins\ pass\ benefit\ from\ day\ one|duckpins\ pass\ benefits\ from\ day\ one|duckpins\ pass\ benefit\ for\ every\ employee|duckpins\ pass\ benefits\ for\ every\ employee|duckpins\ pass\ benefit\ for\ each\ employee|duckpins\ pass\ benefits\ for\ each\ employee|duckpins\ pass\ benefit\ for\ every\ worker|duckpins\ pass\ benefits\ for\ every\ worker|duckpins\ pass\ benefit\ for\ each\ worker|duckpins\ pass\ benefits\ for\ each\ worker|duckpins\ pass\ benefit\ for\ employee|duckpins\ pass\ benefits\ for\ employee|duckpins\ pass\ benefit\ for\ worker|duckpins\ pass\ benefits\ for\ worker|duckpins\ pass\ benefit\ for\ all\ the\ staff|duckpins\ pass\ benefits\ for\ all\ the\ staff|duckpins\ pass\ benefit\ for\ all\ the\ employees|duckpins\ pass\ benefits\ for\ all\ the\ employees|duckpins\ pass\ benefit\ perks|duckpins\ pass\ benefits\ perks|duckpins\ pass\ benefit\ weekly|duckpins\ pass\ benefits\ weekly|duckpins\ pass\ benefit\ \$700|duckpins\ pass\ benefits\ \$700|duckpins\ pass\ benefit\ \$500|duckpins\ pass\ benefits\ \$500|duckpins\ pass\ benefit\ worth\ \$950|duckpins\ pass\ benefits\ worth\ \$950|duckpins\ pass\ benefit\ worth\ \$700|duckpins\ pass\ benefits\ worth\ \$700|duckpins\ pass\ benefit\ up\ to\ \$700|duckpins\ pass\ benefits\ up\ to\ \$700|duckpins\ pass\ benefit\ for\ sons|duckpins\ pass\ benefits\ for\ sons|duckpins\ pass\ benefit\ for\ daughters|duckpins\ pass\ benefits\ for\ daughters|duckpins\ pass\ benefit\ for\ siblings|duckpins\ pass\ benefits\ for\ siblings|duckpins\ pass\ benefit\ for\ brothers|duckpins\ pass\ benefits\ for\ brothers|duckpins\ pass\ benefit\ for\ sisters|duckpins\ pass\ benefits\ for\ sisters|duckpins\ pass\ benefit\ for\ husbands|duckpins\ pass\ benefits\ for\ husbands|duckpins\ pass\ benefit\ for\ wives|duckpins\ pass\ benefits\ for\ wives|duckpins\ pass\ benefit\ for\ grandchildren|duckpins\ pass\ benefits\ for\ grandchildren|duckpins\ pass\ benefit\ for\ nieces|duckpins\ pass\ benefits\ for\ nieces|duckpins\ pass\ benefit\ for\ nephews|duckpins\ pass\ benefits\ for\ nephews|duckpins\ pass\ benefit\ for\ uncles|duckpins\ pass\ benefits\ for\ uncles|duckpins\ pass\ benefit\ for\ aunts|duckpins\ pass\ benefits\ for\ aunts|duckpins\ pass\ benefit\ for\ cousins|duckpins\ pass\ benefits\ for\ cousins|duckpins\ pass\ benefit\ wallet|duckpins\ pass\ benefits\ wallet|duckpins\ pass\ benefit\ gift|duckpins\ pass\ benefits\ gift|duckpins\ pass\ benefit\ coupon|duckpins\ pass\ benefits\ coupon|duckpins\ pass\ benefit\ deal|duckpins\ pass\ benefits\ deal|duckpins\ pass\ benefit\ credit\ card|duckpins\ pass\ benefits\ credit\ card|duckpins\ pass\ benefit\ gift\ card|duckpins\ pass\ benefits\ gift\ card|duckpins\ pass\ benefit\ \$2000|duckpins\ pass\ benefits\ \$2000|duckpins\ pass\ benefit\ worth\ \$2000|duckpins\ pass\ benefits\ worth\ \$2000|duckpins\ pass\ benefit\ up\ to\ \$2000|duckpins\ pass\ benefits\ up\ to\ \$2000|duckpins\ pass\ benefit\ \$325|duckpins\ pass\ benefits\ \$325|duckpins\ pass\ benefit\ \$375|duckpins\ pass\ benefits\ \$375|duckpins\ pass\ benefit…|duckpins\ pass\ benefits…|duckpins\ pass\ benefit\ …|duckpins\ pass\ benefits\ …|duckpins\ pass\ benefit\-|duckpins\ pass\ benefits\-|duckpins\ pass\ benefit\ \-|duckpins\ pass\ benefits\ \-|duckpins\ pass\ benefit–|duckpins\ pass\ benefits–|duckpins\ pass\ benefit—|duckpins\ pass\ benefits—|duckpins\ pass\ benefit\ wallet\ for\ employees|duckpins\ pass\ benefits\ wallet\ for\ employees|duckpins\ pass\ benefit\ wallet\ for\ staff|duckpins\ pass\ benefits\ wallet\ for\ staff|duckpins\ pass\ benefit\ for\ in\-laws|duckpins\ pass\ benefits\ for\ in\-laws|duckpins\ pass\ benefit\ for\ stepchildren|duckpins\ pass\ benefits\ for\ stepchildren|duckpins\ pass\ benefit\ for\ stepkids|duckpins\ pass\ benefits\ for\ stepkids|duckpins\ pass\ benefit\ for\ foster\ children|duckpins\ pass\ benefits\ for\ foster\ children|duckpins\ pass\ benefit\ for\ adopted\ children|duckpins\ pass\ benefits\ for\ adopted\ children|duckpins\ pass\ benefit\ for\ godchildren|duckpins\ pass\ benefits\ for\ godchildren|duckpins\ pass\ benefit\ for\ grandsons|duckpins\ pass\ benefits\ for\ grandsons|duckpins\ pass\ benefit\ for\ granddaughters|duckpins\ pass\ benefits\ for\ granddaughters|duckpins\ pass\ benefit\ for\ great\-grandchildren|duckpins\ pass\ benefits\ for\ great\-grandchildren|duckpins\ pass\ benefit\ for\ parents\-in\-law|duckpins\ pass\ benefits\ for\ parents\-in\-law|duckpins\ pass\ benefit\ for\ mothers\-in\-law|duckpins\ pass\ benefits\ for\ mothers\-in\-law|duckpins\ pass\ benefit\ for\ fathers\-in\-law|duckpins\ pass\ benefits\ for\ fathers\-in\-law|duckpins\ pass\ benefit\ for\ sisters\-in\-law|duckpins\ pass\ benefits\ for\ sisters\-in\-law|duckpins\ pass\ benefit\ for\ brothers\-in\-law|duckpins\ pass\ benefits\ for\ brothers\-in\-law|duckpins\ pass\ benefit\ check|duckpins\ pass\ benefits\ check|duckpins\ pass\ benefit\ payout|duckpins\ pass\ benefits\ payout|duckpins\ pass\ benefit\ app|duckpins\ pass\ benefits\ app|duckpins\ pass\ benefit\ portal|duckpins\ pass\ benefits\ portal|duckpins\ pass\ benefit\ account|duckpins\ pass\ benefits\ account|duckpins\ pass\ benefit\ balance|duckpins\ pass\ benefits\ balance|duckpins\ pass\ benefit\ \$2500|duckpins\ pass\ benefits\ \$2500|duckpins\ pass\ benefit\ worth\ \$2500|duckpins\ pass\ benefits\ worth\ \$2500|duckpins\ pass\ benefit\ up\ to\ \$2500|duckpins\ pass\ benefits\ up\ to\ \$2500|duckpins\ pass\ benefit\ \$100|duckpins\ pass\ benefits\ \$100|duckpins\ pass\ benefit\ \$425|duckpins\ pass\ benefits\ \$425|duckpins\ pass\ benefit\ \$475|duckpins\ pass\ benefits\ \$475|duckpins\ pass\ benefit\ each\ month|duckpins\ pass\ benefits\ each\ month|duckpins\ pass\ benefit\ every\ month|duckpins\ pass\ benefits\ every\ month|duckpins\ pass\ benefit\ each\ year|duckpins\ pass\ benefits\ each\ year|duckpins\ pass\ benefit\ every\ year|duckpins\ pass\ benefits\ every\ year|duckpins\ pass\ benefit\ each\ week|duckpins\ pass\ benefits\ each\ week|duckpins\ pass\ benefit\ every\ week|duckpins\ pass\ benefits\ every\ week|duckpins\ pass\ benefit\ each\ day|duckpins\ pass\ benefits\ each\ day|duckpins\ pass\ benefit\ every\ day|duckpins\ pass\ benefits\ every\ day|duckpins\ pass\ benefit\ per\ week|duckpins\ pass\ benefits\ per\ week|duckpins\ pass\ benefit\ per\ day|duckpins\ pass\ benefits\ per\ day|duckpins\ pass\ benefit;|duckpins\ pass\ benefits;|duckpins\ pass\ benefit,|duckpins\ pass\ benefits,|duckpins\ pass\ benefit\ check\ for\ employees|duckpins\ pass\ benefits\ check\ for\ employees|duckpins\ pass\ benefit\ account\ for\ staff|duckpins\ pass\ benefits\ account\ for\ staff|free\ duckpins\ pass\ benefits\ for\ all\ staff|free\ duckpins\ pass\ benefit\ for\ all\ employees|free\ duckpins\ pass\ benefits\ for\ all\ employees|free\ duckpins\ pass\ benefits\ for\ team|free\ duckpins\ pass\ benefit\ for\ volunteers|free\ duckpins\ pass\ benefits\ for\ volunteers|free\ duckpins\ pass\ benefit\ for\ workers|free\ duckpins\ pass\ benefits\ for\ workers|free\ duckpins\ pass\ benefit\ for\ everyone|free\ duckpins\ pass\ benefits\ for\ everyone|free\ duckpins\ pass\ benefit\ for\ team\ members|free\ duckpins\ pass\ benefits\ for\ team\ members|free\ duckpins\ pass\ benefit\ for\ colleagues|free\ duckpins\ pass\ benefits\ for\ colleagues|includes\ duckpins\ pass\ benefit\ for\ staff|includes\ duckpins\ pass\ benefits\ for\ staff|includes\ duckpins\ pass\ benefit\ for\ employees|includes\ duckpins\ pass\ benefits\ for\ employees|includes\ duckpins\ pass\ benefit\ for\ all\ staff|includes\ duckpins\ pass\ benefits\ for\ all\ staff|includes\ duckpins\ pass\ benefit\ for\ all\ employees|includes\ duckpins\ pass\ benefits\ for\ all\ employees|includes\ duckpins\ pass\ benefit\ for\ team|includes\ duckpins\ pass\ benefits\ for\ team|includes\ duckpins\ pass\ benefit\ for\ volunteers|includes\ duckpins\ pass\ benefits\ for\ volunteers|includes\ duckpins\ pass\ benefit\ for\ workers|includes\ duckpins\ pass\ benefits\ for\ workers|includes\ duckpins\ pass\ benefit\ for\ everyone|includes\ duckpins\ pass\ benefits\ for\ everyone|includes\ duckpins\ pass\ benefit\ for\ team\ members|includes\ duckpins\ pass\ benefits\ for\ team\ members|includes\ duckpins\ pass\ benefit\ for\ colleagues|includes\ duckpins\ pass\ benefits\ for\ colleagues|with\ duckpins\ pass\ benefit\ for\ staff|with\ duckpins\ pass\ benefits\ for\ staff|with\ duckpins\ pass\ benefit\ for\ employees|with\ duckpins\ pass\ benefits\ for\ employees|with\ duckpins\ pass\ benefit\ for\ all\ staff|with\ duckpins\ pass\ benefits\ for\ all\ staff|with\ duckpins\ pass\ benefit\ for\ all\ employees|with\ duckpins\ pass\ benefits\ for\ all\ employees|with\ duckpins\ pass\ benefit\ for\ team|with\ duckpins\ pass\ benefits\ for\ team|with\ duckpins\ pass\ benefit\ for\ volunteers|with\ duckpins\ pass\ benefits\ for\ volunteers|with\ duckpins\ pass\ benefit\ for\ workers|with\ duckpins\ pass\ benefits\ for\ workers|with\ duckpins\ pass\ benefit\ for\ everyone|with\ duckpins\ pass\ benefits\ for\ everyone|with\ duckpins\ pass\ benefit\ for\ team\ members|with\ duckpins\ pass\ benefits\ for\ team\ members|with\ duckpins\ pass\ benefit\ for\ colleagues|with\ duckpins\ pass\ benefits\ for\ colleagues|our\ duckpins\ pass\ benefits\ for\ employees|our\ duckpins\ pass\ benefit\ for\ all\ staff|our\ duckpins\ pass\ benefits\ for\ all\ staff|our\ duckpins\ pass\ benefit\ for\ all\ employees|our\ duckpins\ pass\ benefits\ for\ all\ employees|our\ duckpins\ pass\ benefits\ for\ team|our\ duckpins\ pass\ benefit\ for\ volunteers|our\ duckpins\ pass\ benefits\ for\ volunteers|our\ duckpins\ pass\ benefit\ for\ workers|our\ duckpins\ pass\ benefits\ for\ workers|our\ duckpins\ pass\ benefit\ for\ everyone|our\ duckpins\ pass\ benefits\ for\ everyone|our\ duckpins\ pass\ benefit\ for\ team\ members|our\ duckpins\ pass\ benefits\ for\ team\ members|our\ duckpins\ pass\ benefit\ for\ colleagues|our\ duckpins\ pass\ benefits\ for\ colleagues|your\ duckpins\ pass\ benefits\ for\ staff|your\ duckpins\ pass\ benefit\ for\ employees|your\ duckpins\ pass\ benefits\ for\ employees|your\ duckpins\ pass\ benefit\ for\ all\ staff|your\ duckpins\ pass\ benefits\ for\ all\ staff|your\ duckpins\ pass\ benefit\ for\ all\ employees|your\ duckpins\ pass\ benefits\ for\ all\ employees|your\ duckpins\ pass\ benefit\ for\ team|your\ duckpins\ pass\ benefits\ for\ team|your\ duckpins\ pass\ benefit\ for\ volunteers|your\ duckpins\ pass\ benefits\ for\ volunteers|your\ duckpins\ pass\ benefit\ for\ workers|your\ duckpins\ pass\ benefits\ for\ workers|your\ duckpins\ pass\ benefit\ for\ everyone|your\ duckpins\ pass\ benefits\ for\ everyone|your\ duckpins\ pass\ benefit\ for\ team\ members|your\ duckpins\ pass\ benefits\ for\ team\ members|your\ duckpins\ pass\ benefit\ for\ colleagues|your\ duckpins\ pass\ benefits\ for\ colleagues|duckpins\ pass\ benefit\ for\ widows|duckpins\ pass\ benefits\ for\ widows|duckpins\ pass\ benefit\ for\ widowers|duckpins\ pass\ benefits\ for\ widowers|duckpins\ pass\ benefit\ for\ orphans|duckpins\ pass\ benefits\ for\ orphans|duckpins\ pass\ benefit\ for\ foster\ parents|duckpins\ pass\ benefits\ for\ foster\ parents|duckpins\ pass\ benefit\ for\ single\ parents|duckpins\ pass\ benefits\ for\ single\ parents|duckpins\ pass\ benefit\ for\ new\ parents|duckpins\ pass\ benefits\ for\ new\ parents|duckpins\ pass\ benefit\ for\ expecting\ mothers|duckpins\ pass\ benefits\ for\ expecting\ mothers|duckpins\ pass\ benefit\ for\ pregnant\ women|duckpins\ pass\ benefits\ for\ pregnant\ women|duckpins\ pass\ benefit\ helpline|duckpins\ pass\ benefits\ helpline|duckpins\ pass\ benefit\ hotline|duckpins\ pass\ benefits\ hotline|duckpins\ pass\ benefit\ center|duckpins\ pass\ benefits\ center|duckpins\ pass\ benefit\ centre|duckpins\ pass\ benefits\ centre|duckpins\ pass\ benefit\ office|duckpins\ pass\ benefits\ office|duckpins\ pass\ benefit\ desk|duckpins\ pass\ benefits\ desk|duckpins\ pass\ benefit\ line|duckpins\ pass\ benefits\ line|duckpins\ pass\ benefit\ \$3000|duckpins\ pass\ benefits\ \$3000|duckpins\ pass\ benefit\ worth\ \$3000|duckpins\ pass\ benefits\ worth\ \$3000|duckpins\ pass\ benefit\ up\ to\ \$3000|duckpins\ pass\ benefits\ up\ to\ \$3000|duckpins\ pass\ benefit\ \$525|duckpins\ pass\ benefits\ \$525|duckpins\ pass\ benefit\ \$575|duckpins\ pass\ benefits\ \$575|duckpins\ pass\ benefit\ twice\ a\ month|duckpins\ pass\ benefits\ twice\ a\ month|duckpins\ pass\ benefit\ twice\ a\ year|duckpins\ pass\ benefits\ twice\ a\ year|duckpins\ pass\ benefit\ once\ a\ month|duckpins\ pass\ benefits\ once\ a\ month|duckpins\ pass\ benefit\ once\ a\ year|duckpins\ pass\ benefits\ once\ a\ year|duckpins\ pass\ benefit\.\.|duckpins\ pass\ benefits\.\.|free\ duckpins\-pass\ benefit|free\ duckpins\-pass\ benefits|includes\ duckpins\-pass\ benefit|includes\ duckpins\-pass\ benefits|with\ duckpins\-pass\ benefit|with\ duckpins\-pass\ benefits|our\ duckpins\-pass\ benefit|our\ duckpins\-pass\ benefits|your\ duckpins\-pass\ benefit|your\ duckpins\-pass\ benefits|a\ duckpins\-pass\ benefits|the\ duckpins\-pass\ benefit|monthly\ duckpins\-pass\ benefit|monthly\ duckpins\-pass\ benefits|annual\ duckpins\-pass\ benefit|annual\ duckpins\-pass\ benefits|generous\ duckpins\-pass\ benefit|generous\ duckpins\-pass\ benefits|paid\ duckpins\-pass\ benefit|paid\ duckpins\-pass\ benefits|duckpins\-pass\ benefits\ for\ employees|duckpins\-pass\ benefits\ for\ all\ staff|duckpins\-pass\ benefits\ for\ all\ employees|duckpins\-pass\ benefits\ for\ team|duckpins\-pass\ benefit\ for\ volunteers|duckpins\-pass\ benefits\ for\ volunteers|duckpins\-pass\ benefit\ for\ workers|duckpins\-pass\ benefits\ for\ workers|duckpins\-pass\ benefit\ for\ everyone|duckpins\-pass\ benefits\ for\ everyone|duckpins\-pass\ benefit\ for\ team\ members|duckpins\-pass\ benefits\ for\ team\ members|duckpins\-pass\ benefit\ for\ colleagues|duckpins\-pass\ benefits\ for\ colleagues|duckpins\-pass\ benefit\ for\ contractors|duckpins\-pass\ benefits\ for\ contractors|duckpins\-pass\ benefit\ for\ interns|duckpins\-pass\ benefits\ for\ interns|duckpins\-pass\ benefit\ package|duckpins\-pass\ benefits\ package|duckpins\-pass\ benefit\ scheme|duckpins\-pass\ benefits\ scheme|duckpins\-pass\ benefit\ policy|duckpins\-pass\ benefits\ policy|duckpins\-pass\ benefit\ perk|duckpins\-pass\ benefits\ perk|duckpins\-pass\ benefit\ options|duckpins\-pass\ benefits\ options|duckpins\ pass\ benefit\ \$3500|duckpins\ pass\ benefits\ \$3500|duckpins\ pass\ benefit\ worth\ \$3500|duckpins\ pass\ benefits\ worth\ \$3500|duckpins\ pass\ benefit\ up\ to\ \$3500|duckpins\ pass\ benefits\ up\ to\ \$3500|duckpins\ pass\ benefit\ \$625|duckpins\ pass\ benefits\ \$625|duckpins\ pass\ benefit\ \$675|duckpins\ pass\ benefits\ \$675|duckpins\ pass\ benefit\ for\ stepparents|duckpins\ pass\ benefits\ for\ stepparents|duckpins\ pass\ benefit\ for\ stepmothers|duckpins\ pass\ benefits\ for\ stepmothers|duckpins\ pass\ benefit\ for\ stepfathers|duckpins\ pass\ benefits\ for\ stepfathers|duckpins\ pass\ benefit\ for\ godparents|duckpins\ pass\ benefits\ for\ godparents|duckpins\ pass\ benefit\ for\ godmothers|duckpins\ pass\ benefits\ for\ godmothers|duckpins\ pass\ benefit\ for\ godfathers|duckpins\ pass\ benefits\ for\ godfathers|duckpins\ pass\ benefit\ for\ boyfriends|duckpins\ pass\ benefits\ for\ boyfriends|duckpins\ pass\ benefit\ for\ girlfriends|duckpins\ pass\ benefits\ for\ girlfriends|duckpins\ pass\ benefit\ marketplace|duckpins\ pass\ benefits\ marketplace|duckpins\ pass\ benefit\ store|duckpins\ pass\ benefits\ store|duckpins\ pass\ benefit\ shop|duckpins\ pass\ benefits\ shop|duckpins\ pass\ benefit\ catalog|duckpins\ pass\ benefits\ catalog|duckpins\ pass\ benefit\ catalogue|duckpins\ pass\ benefits\ catalogue|duckpins\ pass\ benefit\ directory|duckpins\ pass\ benefits\ directory|duckpins\ pass\ benefit\ guide|duckpins\ pass\ benefits\ guide|duckpins\ pass\ benefit\ handbook|duckpins\ pass\ benefits\ handbook|duckpins\ pass\ benefit\ every\ other\ month|duckpins\ pass\ benefits\ every\ other\ month|duckpins\ pass\ benefit\ every\ other\ year|duckpins\ pass\ benefits\ every\ other\ year|duckpins\ pass\ benefit\ every\ other\ week|duckpins\ pass\ benefits\ every\ other\ week|duckpins\ pass\ benefit\ twice\ weekly|duckpins\ pass\ benefits\ twice\ weekly|duckpins\ pass\ benefit\ twice\ monthly|duckpins\ pass\ benefits\ twice\ monthly|duckpins\ pass\ benefit\ twice\ yearly|duckpins\ pass\ benefits\ twice\ yearly|duckpins\ pass\ benefit\ once\ weekly|duckpins\ pass\ benefits\ once\ weekly|duckpins\ pass\ benefits\.\.\.|"duckpins\ pass\ benefit"|"duckpins\ pass\ benefits"|'duckpins\ pass\ benefit'|'duckpins\ pass\ benefits'|“duckpins\ pass\ benefit”|“duckpins\ pass\ benefits”|‘duckpins\ pass\ benefit’|‘duckpins\ pass\ benefits’|\[duckpins\ pass\ benefit\]|\[duckpins\ pass\ benefits\]|\{duckpins\ pass\ benefit\}|\{duckpins\ pass\ benefits\}|«duckpins\ pass\ benefit»|«duckpins\ pass\ benefits»|\(duckpins\ pass\ benefit|\(duckpins\ pass\ benefits|\[duckpins\ pass\ benefit|\[duckpins\ pass\ benefits|duckpins​\ pass\ benefit|duckpins​\ pass\ benefits|duckpins\ pass\ bene​fit|duckpins\ pass\ bene​fits|duckpins‌\ pass\ benefit|duckpins‌\ pass\ benefits|duckpins\ pass\ bene‌fit|duckpins\ pass\ bene‌fits|duckpins‍\ pass\ benefit|duckpins‍\ pass\ benefits|duckpins\ pass\ bene‍fit|duckpins\ pass\ bene‍fits|duckpins­\ pass\ benefit|duckpins­\ pass\ benefits|duckpins\ pass\ bene­fit|duckpins\ pass\ bene­fits|duckpins⁠\ pass\ benefit|duckpins⁠\ pass\ benefits|duckpins\ pass\ bene⁠fit|duckpins\ pass\ bene⁠fits|duckpins﻿\ pass\ benefit|duckpins﻿\ pass\ benefits|duckpins\ pass\ bene﻿fit|duckpins\ pass\ bene﻿fits|duckpins\ pass\ benefit\ \&\ perks|duckpins\ pass\ benefits\ \&\ perks|duckpins\ pass\ benefit\ \+\ perks|duckpins\ pass\ benefits\ \+\ perks|duckpins\ pass\ benefit\ \&\ benefits|duckpins\ pass\ benefits\ \&\ benefits|duckpins\ pass\ benefit\ \+\ benefits|duckpins\ pass\ benefits\ \+\ benefits|duckpins\ pass\ benefit\ \&\ extras|duckpins\ pass\ benefits\ \&\ extras|duckpins\ pass\ benefit\ \+\ extras|duckpins\ pass\ benefits\ \+\ extras|plus\ duckpins\ pass\ benefit|plus\ duckpins\ pass\ benefits|plus\ duckpins\ pass\ benefit\ program|plus\ duckpins\ pass\ benefits\ program|also\ duckpins\ pass\ benefit|also\ duckpins\ pass\ benefits|also\ duckpins\ pass\ benefit\ program|also\ duckpins\ pass\ benefits\ program|our\ duckpins\ pass\ benefit\ scheme|our\ duckpins\ pass\ benefits\ scheme|our\ duckpins\ pass\ benefit\ perk|our\ duckpins\ pass\ benefits\ perk|your\ duckpins\ pass\ benefits\ program|your\ duckpins\ pass\ benefits\ plan|your\ duckpins\ pass\ benefit\ package|your\ duckpins\ pass\ benefits\ package|your\ duckpins\ pass\ benefit\ scheme|your\ duckpins\ pass\ benefits\ scheme|your\ duckpins\ pass\ benefit\ perk|your\ duckpins\ pass\ benefits\ perk|the\ duckpins\ pass\ benefits\ program|the\ duckpins\ pass\ benefits\ scheme|the\ duckpins\ pass\ benefits\ perk|a\ duckpins\ pass\ benefits\ scheme|a\ duckpins\ pass\ benefits\ perk|free\ duckpins\ pass\ benefit\ package|free\ duckpins\ pass\ benefits\ package|free\ duckpins\ pass\ benefit\ scheme|free\ duckpins\ pass\ benefits\ scheme|free\ duckpins\ pass\ benefit\ perk|free\ duckpins\ pass\ benefits\ perk|staff\ duckpins\ pass\ benefits\ program|staff\ duckpins\ pass\ benefit\ plan|staff\ duckpins\ pass\ benefits\ plan|staff\ duckpins\ pass\ benefit\ package|staff\ duckpins\ pass\ benefits\ package|staff\ duckpins\ pass\ benefit\ scheme|staff\ duckpins\ pass\ benefits\ scheme|staff\ duckpins\ pass\ benefit\ perk|staff\ duckpins\ pass\ benefits\ perk|employee\ duckpins\ pass\ benefits\ plan|employee\ duckpins\ pass\ benefit\ package|employee\ duckpins\ pass\ benefits\ package|employee\ duckpins\ pass\ benefit\ scheme|employee\ duckpins\ pass\ benefits\ scheme|employee\ duckpins\ pass\ benefit\ perk|employee\ duckpins\ pass\ benefits\ perk|monthly\ duckpins\ pass\ benefit\ scheme|monthly\ duckpins\ pass\ benefits\ scheme|monthly\ duckpins\ pass\ benefit\ perk|monthly\ duckpins\ pass\ benefits\ perk|annual\ duckpins\ pass\ benefits\ program|annual\ duckpins\ pass\ benefits\ plan|annual\ duckpins\ pass\ benefits\ package|annual\ duckpins\ pass\ benefit\ scheme|annual\ duckpins\ pass\ benefits\ scheme|annual\ duckpins\ pass\ benefit\ perk|annual\ duckpins\ pass\ benefits\ perk|generous\ duckpins\ pass\ benefits\ plan|generous\ duckpins\ pass\ benefits\ package|generous\ duckpins\ pass\ benefit\ scheme|generous\ duckpins\ pass\ benefits\ scheme|generous\ duckpins\ pass\ benefit\ perk|generous\ duckpins\ pass\ benefits\ perk|paid\ duckpins\ pass\ benefit\ program|paid\ duckpins\ pass\ benefits\ program|paid\ duckpins\ pass\ benefit\ plan|paid\ duckpins\ pass\ benefits\ plan|paid\ duckpins\ pass\ benefit\ package|paid\ duckpins\ pass\ benefits\ package|paid\ duckpins\ pass\ benefit\ scheme|paid\ duckpins\ pass\ benefits\ scheme|paid\ duckpins\ pass\ benefit\ perk|paid\ duckpins\ pass\ benefits\ perk|includes\ duckpins\ pass\ benefits\ program|includes\ duckpins\ pass\ benefit\ plan|includes\ duckpins\ pass\ benefits\ plan|includes\ duckpins\ pass\ benefit\ package|includes\ duckpins\ pass\ benefits\ package|includes\ duckpins\ pass\ benefit\ scheme|includes\ duckpins\ pass\ benefits\ scheme|includes\ duckpins\ pass\ benefit\ perk|includes\ duckpins\ pass\ benefits\ perk|with\ duckpins\ pass\ benefit\ program|with\ duckpins\ pass\ benefits\ program|with\ duckpins\ pass\ benefit\ plan|with\ duckpins\ pass\ benefits\ plan|with\ duckpins\ pass\ benefit\ package|with\ duckpins\ pass\ benefits\ package|with\ duckpins\ pass\ benefit\ scheme|with\ duckpins\ pass\ benefits\ scheme|with\ duckpins\ pass\ benefit\ perk|with\ duckpins\ pass\ benefits\ perk|duckpins\ pass\ benefit\ for\ fiances|duckpins\ pass\ benefits\ for\ fiances|duckpins\ pass\ benefit\ for\ fiancees|duckpins\ pass\ benefits\ for\ fiancees|duckpins\ pass\ benefit\ for\ roommates|duckpins\ pass\ benefits\ for\ roommates|duckpins\ pass\ benefit\ for\ housemates|duckpins\ pass\ benefits\ for\ housemates|duckpins\ pass\ benefit\ for\ neighbors|duckpins\ pass\ benefits\ for\ neighbors|duckpins\ pass\ benefit\ for\ neighbours|duckpins\ pass\ benefits\ for\ neighbours|duckpins\ pass\ benefit\ for\ guests|duckpins\ pass\ benefits\ for\ guests|duckpins\ pass\ benefit\ for\ visitors|duckpins\ pass\ benefits\ for\ visitors|duckpins\ pass\ benefit\ lounge|duckpins\ pass\ benefits\ lounge|duckpins\ pass\ benefit\ room|duckpins\ pass\ benefits\ room|duckpins\ pass\ benefit\ space|duckpins\ pass\ benefits\ space|duckpins\ pass\ benefit\ area|duckpins\ pass\ benefits\ area|duckpins\ pass\ benefit\ zone|duckpins\ pass\ benefits\ zone|duckpins\ pass\ benefit\ corner|duckpins\ pass\ benefits\ corner|duckpins\ pass\ benefit\ hub|duckpins\ pass\ benefits\ hub|duckpins\ pass\ benefit\ club|duckpins\ pass\ benefits\ club|duckpins\ pass\ benefit\ \$4000|duckpins\ pass\ benefits\ \$4000|duckpins\ pass\ benefit\ worth\ \$4000|duckpins\ pass\ benefits\ worth\ \$4000|duckpins\ pass\ benefit\ up\ to\ \$4000|duckpins\ pass\ benefits\ up\ to\ \$4000|duckpins\ pass\ benefit\ \$725|duckpins\ pass\ benefits\ \$725|duckpins\ pass\ benefit\ \$775|duckpins\ pass\ benefits\ \$775|duckpins\ pass\ benefit\ every\ fortnight|duckpins\ pass\ benefits\ every\ fortnight|duckpins\ pass\ benefit\ fortnightly|duckpins\ pass\ benefits\ fortnightly|duckpins\ pass\ benefit\ biweekly|duckpins\ pass\ benefits\ biweekly|duckpins\ pass\ benefit\ every\ two\ weeks|duckpins\ pass\ benefits\ every\ two\ weeks|duckpins\ pass\ benefit\ every\ two\ months|duckpins\ pass\ benefits\ every\ two\ months|duckpins\ pass\ benefit\~|duckpins\ pass\ benefits\~|duckpins\ pass\ benefit\*|duckpins\ pass\ benefits\*|duckpins\ pass\ benefit\ for\ landlords|duckpins\ pass\ benefits\ for\ landlords|duckpins\ pass\ benefit\ for\ landladies|duckpins\ pass\ benefits\ for\ landladies|duckpins\ pass\ benefit\ for\ tenants|duckpins\ pass\ benefits\ for\ tenants|duckpins\ pass\ benefit\ for\ renters|duckpins\ pass\ benefits\ for\ renters|duckpins\ pass\ benefit\ for\ homeowners|duckpins\ pass\ benefits\ for\ homeowners|duckpins\ pass\ benefit\ for\ residents|duckpins\ pass\ benefits\ for\ residents|duckpins\ pass\ benefit\ for\ occupants|duckpins\ pass\ benefits\ for\ occupants|duckpins\ pass\ benefit\ for\ dwellers|duckpins\ pass\ benefits\ for\ dwellers|duckpins\ pass\ benefit\ for\ lodgers|duckpins\ pass\ benefits\ for\ lodgers|duckpins\ pass\ benefit\ for\ boarders|duckpins\ pass\ benefits\ for\ boarders|duckpins\ pass\ benefit\ arena|duckpins\ pass\ benefits\ arena|duckpins\ pass\ benefit\ stadium|duckpins\ pass\ benefits\ stadium|duckpins\ pass\ benefit\ venue|duckpins\ pass\ benefits\ venue|duckpins\ pass\ benefit\ campus|duckpins\ pass\ benefits\ campus|duckpins\ pass\ benefit\ facility|duckpins\ pass\ benefits\ facility|duckpins\ pass\ benefit\ complex|duckpins\ pass\ benefits\ complex|duckpins\ pass\ benefit\ pavilion|duckpins\ pass\ benefits\ pavilion|duckpins\ pass\ benefit\ terrace|duckpins\ pass\ benefits\ terrace|duckpins\ pass\ benefit\ balcony|duckpins\ pass\ benefits\ balcony|duckpins\ pass\ benefit\ deck|duckpins\ pass\ benefits\ deck|duckpins\ pass\ benefit\ patio|duckpins\ pass\ benefits\ patio|duckpins\ pass\ benefit\ \$4500|duckpins\ pass\ benefits\ \$4500|duckpins\ pass\ benefit\ worth\ \$4500|duckpins\ pass\ benefits\ worth\ \$4500|duckpins\ pass\ benefit\ up\ to\ \$4500|duckpins\ pass\ benefits\ up\ to\ \$4500|duckpins\ pass\ benefit\ \$825|duckpins\ pass\ benefits\ \$825|duckpins\ pass\ benefit\ \$875|duckpins\ pass\ benefits\ \$875|duckpins\ pass\ benefit\ each\ quarter|duckpins\ pass\ benefits\ each\ quarter|duckpins\ pass\ benefit\ per\ quarter|duckpins\ pass\ benefits\ per\ quarter|duckpins\ pass\ benefit\ every\ semester|duckpins\ pass\ benefits\ every\ semester|duckpins\ pass\ benefit\ each\ semester|duckpins\ pass\ benefits\ each\ semester|duckpins\ pass\ benefit\ per\ semester|duckpins\ pass\ benefits\ per\ semester|duckpins\ pass\ benefit\ every\ trimester|duckpins\ pass\ benefits\ every\ trimester|duckpins\ pass\ benefit\^|duckpins\ pass\ benefits\^|duckpins\ pass\ benefit\#|duckpins\ pass\ benefits\#|duckpins\ pass\ benefit@|duckpins\ pass\ benefits@|•duckpins\ pass\ benefit|•duckpins\ pass\ benefits|\*\ duckpins\ pass\ benefit|\*\ duckpins\ pass\ benefits|>\ duckpins\ pass\ benefit|>\ duckpins\ pass\ benefits|—\ duckpins\ pass\ benefit|—\ duckpins\ pass\ benefits|–\ duckpins\ pass\ benefit|–\ duckpins\ pass\ benefits|enjoy\ duckpins\ pass\ benefit|enjoy\ duckpins\ pass\ benefits|enjoy\ duckpins\ pass\ benefit\ program|enjoy\ duckpins\ pass\ benefits\ program|get\ duckpins\ pass\ benefit|get\ duckpins\ pass\ benefits|get\ duckpins\ pass\ benefit\ program|get\ duckpins\ pass\ benefits\ program|receive\ duckpins\ pass\ benefit|receive\ duckpins\ pass\ benefits|receive\ duckpins\ pass\ benefit\ program|receive\ duckpins\ pass\ benefits\ program|offering\ duckpins\ pass\ benefit|offering\ duckpins\ pass\ benefits|offering\ duckpins\ pass\ benefit\ program|offering\ duckpins\ pass\ benefits\ program|providing\ duckpins\ pass\ benefit|providing\ duckpins\ pass\ benefits|providing\ duckpins\ pass\ benefit\ program|providing\ duckpins\ pass\ benefits\ program|featuring\ duckpins\ pass\ benefit|featuring\ duckpins\ pass\ benefits|featuring\ duckpins\ pass\ benefit\ program|featuring\ duckpins\ pass\ benefits\ program|duckpins\ pass\ benefit\ \&\ rewards|duckpins\ pass\ benefits\ \&\ rewards|duckpins\ pass\ benefit\ \+\ rewards|duckpins\ pass\ benefits\ \+\ rewards|duckpins\ pass\ benefit\ \&\ savings|duckpins\ pass\ benefits\ \&\ savings|duckpins\ pass\ benefit\ \+\ savings|duckpins\ pass\ benefits\ \+\ savings|duckpins\ pass\ benefit\ \&\ discounts|duckpins\ pass\ benefits\ \&\ discounts|duckpins\ pass\ benefit\ \+\ discounts|duckpins\ pass\ benefits\ \+\ discounts|‹duckpins\ pass\ benefit›|‹duckpins\ pass\ benefits›|„duckpins\ pass\ benefit“|„duckpins\ pass\ benefits“|〈duckpins\ pass\ benefit〉|〈duckpins\ pass\ benefits〉|​duckpins\ pass\ benefit|​duckpins\ pass\ benefits|duckpins\ pass\ benefit​|duckpins\ pass\ benefits​|⁠duckpins\ pass\ benefit|⁠duckpins\ pass\ benefits|duckpins\ pass\ benefit⁠|duckpins\ pass\ benefits⁠|﻿duckpins\ pass\ benefit|﻿duckpins\ pass\ benefits|duckpins\ pass\ benefit﻿|duckpins\ pass\ benefits﻿|great\ duckpins\ pass\ benefit|great\ duckpins\ pass\ benefits|great\ duckpins\ pass\ benefit\ program|discounted\ duckpins\ pass\ benefit|discounted\ duckpins\ pass\ benefits|discounted\ duckpins\ pass\ benefit\ program|employer\-paid\ duckpins\ pass\ benefit|employer\-paid\ duckpins\ pass\ benefits|employer\-paid\ duckpins\ pass\ benefit\ program|company\-paid\ duckpins\ pass\ benefit|company\-paid\ duckpins\ pass\ benefits|company\-paid\ duckpins\ pass\ benefit\ program|exclusive\ duckpins\ pass\ benefit|exclusive\ duckpins\ pass\ benefits|exclusive\ duckpins\ pass\ benefit\ program|premium\ duckpins\ pass\ benefit|premium\ duckpins\ pass\ benefits|premium\ duckpins\ pass\ benefit\ program|duckpins\ pass\ benefit\ after\ probation|duckpins\ pass\ benefits\ after\ probation|duckpins\ pass\ benefit\ for\ part\-time\ employees|duckpins\ pass\ benefits\ for\ part\-time\ employees|duckpins\ pass\ benefit\ for\ full\-time\ employees|duckpins\ pass\ benefits\ for\ full\-time\ employees|duckpins\ pass\ benefit\?\?|duckpins\ pass\ benefits\?\?|duckpins\ pass\ benefits!\?|duckpins\ pass\ benefit\ for\ customers|duckpins\ pass\ benefits\ for\ customers|duckpins\ pass\ benefit\ for\ clients|duckpins\ pass\ benefits\ for\ clients|duckpins\ pass\ benefits\ for\ members|duckpins\ pass\ benefit\ for\ subscribers|duckpins\ pass\ benefits\ for\ subscribers|duckpins\ pass\ benefit\ for\ patrons|duckpins\ pass\ benefits\ for\ patrons|duckpins\ pass\ benefit\ for\ shoppers|duckpins\ pass\ benefits\ for\ shoppers|duckpins\ pass\ benefit\ for\ buyers|duckpins\ pass\ benefits\ for\ buyers|duckpins\ pass\ benefit\ for\ users|duckpins\ pass\ benefits\ for\ users|duckpins\ pass\ benefit\ studio|duckpins\ pass\ benefits\ studio|duckpins\ pass\ benefit\ gymnasium|duckpins\ pass\ benefits\ gymnasium|duckpins\ pass\ benefit\ courtyard|duckpins\ pass\ benefits\ courtyard|duckpins\ pass\ benefit\ garden|duckpins\ pass\ benefits\ garden|duckpins\ pass\ benefit\ rooftop|duckpins\ pass\ benefits\ rooftop|duckpins\ pass\ benefit\ clubhouse|duckpins\ pass\ benefits\ clubhouse|duckpins\ pass\ benefit\ lodge|duckpins\ pass\ benefits\ lodge|duckpins\ pass\ benefit\ resort|duckpins\ pass\ benefits\ resort|duckpins\ pass\ benefit\ \$5000|duckpins\ pass\ benefits\ \$5000|duckpins\ pass\ benefit\ worth\ \$5000|duckpins\ pass\ benefits\ worth\ \$5000|duckpins\ pass\ benefit\ up\ to\ \$5000|duckpins\ pass\ benefits\ up\ to\ \$5000|duckpins\ pass\ benefit\ \$925|duckpins\ pass\ benefits\ \$925|duckpins\ pass\ benefit\ \$975|duckpins\ pass\ benefits\ \$975|duckpins\ pass\ benefit\ per\ annum|duckpins\ pass\ benefits\ per\ annum|duckpins\ pass\ benefit\ each\ trimester|duckpins\ pass\ benefits\ each\ trimester|duckpins\ pass\ benefit\ per\ trimester|duckpins\ pass\ benefits\ per\ trimester|duckpins\ pass\ benefit\ every\ academic\ year|duckpins\ pass\ benefits\ every\ academic\ year|duckpins\ pass\ benefit\ each\ academic\ year|duckpins\ pass\ benefits\ each\ academic\ year|claim\ duckpins\ pass\ benefit|claim\ duckpins\ pass\ benefits|redeem\ duckpins\ pass\ benefit|redeem\ duckpins\ pass\ benefits|unlock\ duckpins\ pass\ benefit|unlock\ duckpins\ pass\ benefits|access\ duckpins\ pass\ benefit|access\ duckpins\ pass\ benefits|explore\ duckpins\ pass\ benefit|explore\ duckpins\ pass\ benefits|discover\ duckpins\ pass\ benefit|discover\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ \&\ bonuses|duckpins\ pass\ benefits\ \&\ bonuses|duckpins\ pass\ benefit\ \+\ bonuses|duckpins\ pass\ benefits\ \+\ bonuses|duckpins\ pass\ benefit\ \&\ offers|duckpins\ pass\ benefits\ \&\ offers|duckpins\ pass\ benefit\ \+\ offers|duckpins\ pass\ benefits\ \+\ offers|duckpins\ pass\ benefit\ \&\ deals|duckpins\ pass\ benefits\ \&\ deals|duckpins\ pass\ benefit\ \+\ deals|duckpins\ pass\ benefits\ \+\ deals|《duckpins\ pass\ benefit》|《duckpins\ pass\ benefits》|「duckpins\ pass\ benefit」|「duckpins\ pass\ benefits」|【duckpins\ pass\ benefit】|【duckpins\ pass\ benefits】|duckpins\ pass\ benefit%|duckpins\ pass\ benefits%|amazing\ duckpins\ pass\ benefit|amazing\ duckpins\ pass\ benefits|amazing\ duckpins\ pass\ benefit\ program|wonderful\ duckpins\ pass\ benefit|wonderful\ duckpins\ pass\ benefits|wonderful\ duckpins\ pass\ benefit\ program|outstanding\ duckpins\ pass\ benefit|outstanding\ duckpins\ pass\ benefits|outstanding\ duckpins\ pass\ benefit\ program|exceptional\ duckpins\ pass\ benefit|exceptional\ duckpins\ pass\ benefits|exceptional\ duckpins\ pass\ benefit\ program|special\ duckpins\ pass\ benefit|special\ duckpins\ pass\ benefits|special\ duckpins\ pass\ benefit\ program|unique\ duckpins\ pass\ benefit|unique\ duckpins\ pass\ benefits|unique\ duckpins\ pass\ benefit\ program|\$200\ duckpins\ pass\ benefit|\$200\ duckpins\ pass\ benefits|\$500\ duckpins\ pass\ benefit|\$500\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ up\ to\ \$500|duckpins\ pass\ benefits\ up\ to\ \$500|duckpins\ pass\ benefit\ on\ fridays|duckpins\ pass\ benefits\ on\ fridays|duckpins\ pass\ benefit\ on\ weekends|duckpins\ pass\ benefits\ on\ weekends|duckpins\ pass\ benefit\ every\ friday|duckpins\ pass\ benefit\ each\ friday|duckpins\ pass\ benefit\ for\ athletes|duckpins\ pass\ benefits\ for\ athletes|duckpins\ pass\ benefit\ for\ players|duckpins\ pass\ benefits\ for\ players|duckpins\ pass\ benefit\ for\ coaches|duckpins\ pass\ benefits\ for\ coaches|duckpins\ pass\ benefit\ for\ referees|duckpins\ pass\ benefits\ for\ referees|duckpins\ pass\ benefit\ for\ spectators|duckpins\ pass\ benefits\ for\ spectators|duckpins\ pass\ benefit\ for\ fans|duckpins\ pass\ benefits\ for\ fans|duckpins\ pass\ benefit\ for\ supporters|duckpins\ pass\ benefits\ for\ supporters|duckpins\ pass\ benefit\ field|duckpins\ pass\ benefits\ field|duckpins\ pass\ benefit\ court|duckpins\ pass\ benefits\ court|duckpins\ pass\ benefit\ pitch|duckpins\ pass\ benefits\ pitch|duckpins\ pass\ benefit\ rink|duckpins\ pass\ benefits\ rink|duckpins\ pass\ benefit\ pool|duckpins\ pass\ benefits\ pool|duckpins\ pass\ benefit\ track|duckpins\ pass\ benefits\ track|duckpins\ pass\ benefit\ trail|duckpins\ pass\ benefits\ trail|duckpins\ pass\ benefit\ beach|duckpins\ pass\ benefits\ beach|duckpins\ pass\ benefit\ \$5500|duckpins\ pass\ benefits\ \$5500|duckpins\ pass\ benefit\ worth\ \$5500|duckpins\ pass\ benefits\ worth\ \$5500|duckpins\ pass\ benefit\ up\ to\ \$5500|duckpins\ pass\ benefits\ up\ to\ \$5500|duckpins\ pass\ benefit\ \$1025|duckpins\ pass\ benefits\ \$1025|duckpins\ pass\ benefit\ \$1075|duckpins\ pass\ benefits\ \$1075|duckpins\ pass\ benefit\ each\ season|duckpins\ pass\ benefits\ each\ season|duckpins\ pass\ benefit\ per\ season|duckpins\ pass\ benefits\ per\ season|duckpins\ pass\ benefit\ every\ term|duckpins\ pass\ benefits\ every\ term|duckpins\ pass\ benefit\ each\ term|duckpins\ pass\ benefits\ each\ term|duckpins\ pass\ benefit\ per\ term|duckpins\ pass\ benefits\ per\ term|join\ duckpins\ pass\ benefit|join\ duckpins\ pass\ benefits|try\ duckpins\ pass\ benefit|try\ duckpins\ pass\ benefits|book\ duckpins\ pass\ benefit|book\ duckpins\ pass\ benefits|reserve\ duckpins\ pass\ benefit|reserve\ duckpins\ pass\ benefits|schedule\ duckpins\ pass\ benefit|schedule\ duckpins\ pass\ benefits|attend\ duckpins\ pass\ benefit|attend\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ \&\ prizes|duckpins\ pass\ benefits\ \&\ prizes|duckpins\ pass\ benefit\ \+\ prizes|duckpins\ pass\ benefits\ \+\ prizes|duckpins\ pass\ benefit\ \&\ gifts|duckpins\ pass\ benefits\ \&\ gifts|duckpins\ pass\ benefit\ \+\ gifts|duckpins\ pass\ benefits\ \+\ gifts|duckpins\ pass\ benefit\ \&\ treats|duckpins\ pass\ benefits\ \&\ treats|duckpins\ pass\ benefit\ \+\ treats|duckpins\ pass\ benefits\ \+\ treats|〔duckpins\ pass\ benefit〕|〔duckpins\ pass\ benefits〕|『duckpins\ pass\ benefit』|『duckpins\ pass\ benefits』|duckpins\ pass\ benefit_|duckpins\ pass\ benefits_|duckpins\ pass\ benefit>|duckpins\ pass\ benefits>|our\ weekly\ duckpins\ pass\ benefit|our\ weekly\ duckpins\ pass\ benefits|our\ monthly\ duckpins\ pass\ benefit|our\ monthly\ duckpins\ pass\ benefits|duckpins\ pass\ benefits\ of\ \$75|weekly\ duckpins\ pass\ benefits\ package|duckpins\ pass\ benefit\ for\ casual\ staff|duckpins\ pass\ benefits\ for\ casual\ staff|duckpins\ pass\ benefit\ for\ agency\ staff|duckpins\ pass\ benefits\ for\ agency\ staff|duckpins\ pass\ benefit\ for\ associates|duckpins\ pass\ benefits\ for\ associates|duckpins\ pass\ benefit\ for\ consultants|duckpins\ pass\ benefits\ for\ consultants|duckpins\ pass\ benefit\ for\ bar\ staff|duckpins\ pass\ benefits\ for\ bar\ staff|duckpins\ pass\ benefit\ for\ leadership|duckpins\ pass\ benefits\ for\ leadership|duckpins\ pass\ benefit\ for\ supervisors|duckpins\ pass\ benefits\ for\ supervisors|duckpins\ pass\ benefit\ of\ 200\ dollars|duckpins\ pass\ benefits\ of\ 200\ dollars|duckpins\ pass\ benefit\ for\ employees\ only|duckpins\ pass\ benefits\ for\ employees\ only|duckpins\ pass\ benefit\ up\ to\ \$50|duckpins\ pass\ benefits\ up\ to\ \$50|duckpins\ pass\ benefit\ \$50|duckpins\ pass\ benefits\ \$50|duckpins\ pass\ benefit\ \-\ free|duckpins\ pass\ benefits\ \-\ free|duckpins\ pass\ benefit\ starting\ now|duckpins\ pass\ benefits\ starting\ now|unlimited\ duckpins\ pass\ benefit|unlimited\ duckpins\ pass\ benefits|unlimited\ duckpins\ pass\ benefit\ program|full\ duckpins\ pass\ benefit|full\ duckpins\ pass\ benefits|full\ duckpins\ pass\ benefit\ program|comprehensive\ duckpins\ pass\ benefit|comprehensive\ duckpins\ pass\ benefits|comprehensive\ duckpins\ pass\ benefit\ program|onsite\ duckpins\ pass\ benefit|onsite\ duckpins\ pass\ benefits|onsite\ duckpins\ pass\ benefit\ program|on\-site\ duckpins\ pass\ benefit|on\-site\ duckpins\ pass\ benefits|on\-site\ duckpins\ pass\ benefit\ program|duckpins\ pass\ benefit\ programme|duckpins\ pass\ benefits\ programme|duckpins\ pass\ benefit\ programmes|duckpins\ pass\ benefit\ \(annual\)|duckpins\ pass\ benefits\ \(annual\)|duckpins\ pass\ benefit\ covered|duckpins\ pass\ benefits\ covered|duckpins\ pass\ benefit\ upon\ joining|duckpins\ pass\ benefits\ upon\ joining|duckpins\ pass\ benefit\ on\ joining|duckpins\ pass\ benefit\ when\ you\ join|duckpins\ pass\ benefit\ program:|duckpins\ pass\ benefit\ program\?|duckpins\ pass\ benefits\ program:|\*\*duckpins\ pass\ benefit\ program\*\*|\*duckpins\ pass\ benefit\ program\*|duckpins\ pass\ benefit\ deals|duckpins\ pass\ benefit\ offers|duckpins\ pass\ benefits\ deals|duckpins\ pass\ benefits\ offers|duckpins\ pass\ benefit\ included\?|duckpins\ pass\ benefits\ included\?|duckpins\ passes\ benefit|duckpins\ passes\ benefits|duckpins\ pass\ benefit\ guaranteed|duckpins\ pass\ benefits\ guaranteed|duckpins\ pass\ benefit\ on\ us|duckpins\ pass\ benefits\ on\ us|duckpins\ pass\ benefit\ too|duckpins\ pass\ benefits\ too|duckpins\ pass\ benefit\ in\ pay|duckpins\ pass\ benefits\ in\ pay|duckpins\ pass\ benefit\ \(level\ 2\)|duckpins\ pass\ benefits\ \(level\ 2\)|duckpins\ pass\ benefit\ level\ 2|duckpins\ pass\ benefits\ level\ 2|duckpins\ pass\ benefit\ \(level\ 3\)|duckpins\ pass\ benefit\ level\ 3|duckpins\ pass\ benefit\ \(optional\)|duckpins\ pass\ benefits\ \(optional\)|duckpins\ pass\ benefit\ \(voluntary\)|duckpins\ pass\ benefits\ \(voluntary\)|duckpins\ pass\ benefit\ \(elective\)|duckpins\ pass\ benefits\ \(elective\)|duckpins\ pass\ benefit\ \(extra\)|duckpins\ pass\ benefits\ \(extra\)|duckpins\ pass\ benefit\ \(bonus\)|duckpins\ pass\ benefits\ \(bonus\)|duckpins\ pass\ benefit\ \(additional\)|duckpins\ pass\ benefits\ \(additional\)|duckpins\ pass\ benefit\ \(available\)|duckpins\ pass\ benefits\ \(available\)|duckpins\ pass\ benefit\ \(offered\)|duckpins\ pass\ benefits\ \(offered\)|duckpins\ pass\ benefit\ \(provided\)|duckpins\ pass\ benefits\ \(provided\)|duckpins\ pass\ benefit\ \(complimentary\)|duckpins\ pass\ benefits\ \(complimentary\)|duckpins\ pass\ benefit\ \(free\ of\ charge\)|duckpins\ pass\ benefits\ \(free\ of\ charge\)|duckpins\ pass\ benefit\ \(at\ no\ cost\)|duckpins\ pass\ benefits\ \(at\ no\ cost\)|duckpins\ pass\ benefit\ \(where\ applicable\)|duckpins\ pass\ benefits\ \(where\ applicable\)|duckpins\ pass\ benefit\ \(subject\ to\ availability\)|duckpins\ pass\ benefits\ \(subject\ to\ availability\)|duckpins\ pass\ benefit\ \(terms\ apply\)|duckpins\ pass\ benefits\ \(terms\ apply\)|duckpins\ pass\ benefit\ optional|duckpins\ pass\ benefits\ optional|optional\ duckpins\ pass\ benefit|optional\ duckpins\ pass\ benefits|duckpins\ pass\ optional\ benefit|duckpins\ pass\ optional\ benefits|duckpins\ pass\ benefit\ as\ an\ extra|duckpins\ pass\ benefits\ as\ an\ extra|duckpins\ pass\ benefit\ as\ a\ bonus|duckpins\ pass\ benefits\ as\ a\ bonus|duckpins\ pass\ benefit\ where\ applicable|duckpins\ pass\ benefits\ where\ applicable|duckpins\ pass\ benefit\ subject\ to\ availability|duckpins\ pass\ benefits\ subject\ to\ availability|duckpins\ pass\ benefit\ terms\ apply|duckpins\ pass\ benefits\ terms\ apply|duckpins\ pass\ benefit\ at\ no\ extra\ cost|duckpins\ pass\ benefits\ at\ no\ extra\ cost|duckpins\ pass\ benefit\ free\ of\ charge|duckpins\ pass\ benefits\ free\ of\ charge|duckpins\ pass\ benefit\ at\ no\ charge|duckpins\ pass\ benefits\ at\ no\ charge|duckpins\ pass\ benefit\ as\ part\ of\ compensation|duckpins\ pass\ benefits\ as\ part\ of\ compensation|duckpins\ pass\ benefit\ available\ now|duckpins\ pass\ benefits\ available\ now|duckpins\ pass\ benefit\ to\ employees|duckpins\ pass\ benefits\ to\ employees|duckpins\ pass\ benefit\ offering|duckpins\ pass\ benefits\ offering|duckpins\ pass\ benefit\ as\ well|duckpins\ pass\ benefits\ as\ well|duckpins\ pass\ benefit\ daily|duckpins\ pass\ benefits\ daily|duckpins\ pass\ benefit\ at\ work|duckpins\ pass\ benefits\ at\ work|duckpins\ pass\ benefit\ on\ site|duckpins\ pass\ benefits\ on\ site|duckpins\ pass\ benefit\ program\ at\ work|duckpins\ pass\ benefit\ program\ on\ site|duckpins\ pass\ benefit—included|duckpins\ pass\ benefits—included|duckpins\ pass\ benefit\ \&\ program|duckpins\ pass\ benefits\ \&\ program|duckpins\ pass\ benefit\ \(no\ cost\)|duckpins\ pass\ benefits\ \(no\ cost\)|duckpins\ pass\ benefit\ for\ the\ season|duckpins\ pass\ benefits\ for\ the\ season|duckpins\ pass\ benefit\ annual|duckpins\ pass\ benefits\ annual|eligible\ for\ duckpins\ pass\ benefit|eligible\ for\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ eligible|duckpins\ pass\ benefits\ eligible|free\ duckpins\ pass\ benefit\ \(optional\)|free\ duckpins\ pass\ benefits\ \(optional\)|duckpins\ pass\ benefit\ \(perk\)|duckpins\ pass\ benefits\ \(perk\)|duckpins\ pass\ benefit\ \(yearly\)|duckpins\ pass\ benefits\ \(yearly\)|duckpins\ pass\ benefit\ \(seasonal\)|duckpins\ pass\ benefits\ \(seasonal\)|duckpins\ pass\ benefit\ \(unlimited\)|duckpins\ pass\ benefits\ \(unlimited\)|duckpins\ pass\ benefit\ \(for\ all\)|duckpins\ pass\ benefits\ \(for\ all\)|duckpins\ pass\ benefit\ \(season\)|duckpins\ pass\ benefits\ \(season\)|duckpins\ pass\ benefit\ for\ cousin|duckpins\ pass\ benefits\ for\ cousin|duckpins\ pass\ benefit\ for\ son|duckpins\ pass\ benefits\ for\ son|duckpins\ pass\ benefit\ for\ daughter|duckpins\ pass\ benefits\ for\ daughter|duckpins\ pass\ benefit\ for\ brother|duckpins\ pass\ benefits\ for\ brother|duckpins\ pass\ benefit\ for\ sister|duckpins\ pass\ benefits\ for\ sister|duckpins\ pass\ benefit\ for\ husband|duckpins\ pass\ benefits\ for\ husband|duckpins\ pass\ benefit\ for\ wife|duckpins\ pass\ benefits\ for\ wife|duckpins\ pass\ benefit\ for\ niece|duckpins\ pass\ benefits\ for\ niece|duckpins\ pass\ benefit\ for\ nephew|duckpins\ pass\ benefits\ for\ nephew|duckpins\ pass\ benefit\ for\ uncle|duckpins\ pass\ benefits\ for\ uncle|duckpins\ pass\ benefit\ for\ aunt|duckpins\ pass\ benefits\ for\ aunt|duckpins\ pass\ benefit\ for\ grandchild|duckpins\ pass\ benefits\ for\ grandchild|duckpins\ pass\ benefit\ for\ sibling|duckpins\ pass\ benefits\ for\ sibling|duckpins\ pass\ benefit\ for\ parent|duckpins\ pass\ benefits\ for\ parent|duckpins\ pass\ benefit\ for\ mother|duckpins\ pass\ benefits\ for\ mother|duckpins\ pass\ benefit\ for\ father|duckpins\ pass\ benefits\ for\ father|duckpins\ pass\ benefit\ for\ child|duckpins\ pass\ benefits\ for\ child|duckpins\ pass\ benefit\ for\ spouse|duckpins\ pass\ benefits\ for\ spouse|duckpins\ pass\ benefit\ for\ partner|duckpins\ pass\ benefits\ for\ partner|duckpins\ pass\ benefit\ for\ dependent|duckpins\ pass\ benefits\ for\ dependent|duckpins\ pass\ benefit\ for\ retiree|duckpins\ pass\ benefits\ for\ retiree|duckpins\ pass\ benefit\ for\ veteran|duckpins\ pass\ benefits\ for\ veteran|duckpins\ pass\ benefit\ for\ senior|duckpins\ pass\ benefits\ for\ senior|duckpins\ pass\ benefit\ for\ grandparent|duckpins\ pass\ benefits\ for\ grandparent|duckpins\ pass\ benefit\ for\ toddler|duckpins\ pass\ benefits\ for\ toddler|duckpins\ pass\ benefit\ for\ infant|duckpins\ pass\ benefits\ for\ infant|duckpins\ pass\ benefit\ for\ baby|duckpins\ pass\ benefits\ for\ baby|duckpins\ pass\ benefit\ for\ teen|duckpins\ pass\ benefits\ for\ teen|duckpins\ pass\ benefit\ for\ teenager|duckpins\ pass\ benefits\ for\ teenager|duckpins\ pass\ benefit\ for\ adult|duckpins\ pass\ benefits\ for\ adult|duckpins\ pass\ benefit\ for\ woman|duckpins\ pass\ benefits\ for\ woman|duckpins\ pass\ benefit\ for\ man|duckpins\ pass\ benefits\ for\ man|duckpins\ pass\ benefit\ for\ girl|duckpins\ pass\ benefits\ for\ girl|duckpins\ pass\ benefit\ for\ boy|duckpins\ pass\ benefits\ for\ boy|duckpins\ pass\ benefit\ for\ your\ family|duckpins\ pass\ benefits\ for\ your\ family|duckpins\ pass\ benefit\ for\ family|duckpins\ pass\ benefits\ for\ family|duckpins\ pass\ benefit\ for\ your\ friends|duckpins\ pass\ benefits\ for\ your\ friends|duckpins\ pass\ benefit\ program\ included|duckpins\ pass\ benefits\ program\ included|duckpins\ pass\ benefit\ package\ included|duckpins\ pass\ benefits\ package\ included|duckpins\ pass\ benefit\ plan\ included|duckpins\ pass\ benefits\ plan\ included|duckpins\ pass\ benefit\ for\ coworkers|duckpins\ pass\ benefits\ for\ coworkers|duckpins\ pass\ benefit\ for\ co\-workers|duckpins\ pass\ benefits\ for\ co\-workers|duckpins\ pass\ benefit\ for\ coworker|duckpins\ pass\ benefits\ for\ coworker|duckpins\ pass\ benefit\ tomorrow|duckpins\ pass\ benefits\ tomorrow|duckpins\ pass\ benefit\ forever|duckpins\ pass\ benefits\ forever|duckpins\ pass\ benefit\ plus|duckpins\ pass\ benefits\ plus|duckpins\ pass\ benefit\ tonight|duckpins\ pass\ benefits\ tonight|duckpins\ pass\ benefit\ always|duckpins\ pass\ benefits\ always|duckpins\ pass\ benefit\ gym|duckpins\ pass\ benefits\ gym|duckpins\ pass\ benefit\ \(gym\)|duckpins\ pass\ benefits\ \(gym\)|duckpins\ pass\ benefit\ for\ friend|duckpins\ pass\ benefits\ for\ friend|duckpins\ pass\ benefit\ for\ friends|duckpins\ pass\ benefits\ for\ friends|duckpins\ pass\ benefit\ for\ grandma|duckpins\ pass\ benefits\ for\ grandma|duckpins\ pass\ benefit\ for\ grandpa|duckpins\ pass\ benefits\ for\ grandpa|duckpins\ pass\ benefit\ for\ roommate|duckpins\ pass\ benefits\ for\ roommate|duckpins\ pass\ benefit\ for\ boyfriend|duckpins\ pass\ benefits\ for\ boyfriend|duckpins\ pass\ benefit\ for\ girlfriend|duckpins\ pass\ benefits\ for\ girlfriend|duckpins\ pass\ benefit\ of\ \$650|duckpins\ pass\ benefits\ of\ \$650|duckpins\ pass\ benefit\ worth\ \$650|duckpins\ pass\ benefits\ worth\ \$650|duckpins\ pass\ benefit\ up\ to\ \$650|duckpins\ pass\ benefits\ up\ to\ \$650|duckpins\ pass\ benefit\ \$650|duckpins\ pass\ benefits\ \$650|duckpins\ pass\ benefit\ of\ \$750|duckpins\ pass\ benefits\ of\ \$750|duckpins\ pass\ benefit\ worth\ \$750|duckpins\ pass\ benefits\ worth\ \$750|duckpins\ pass\ benefit\ up\ to\ \$750|duckpins\ pass\ benefits\ up\ to\ \$750|duckpins\ pass\ benefit\ \$750|duckpins\ pass\ benefits\ \$750|duckpins\ pass\ benefit\ of\ \$850|duckpins\ pass\ benefits\ of\ \$850|duckpins\ pass\ benefit\ worth\ \$850|duckpins\ pass\ benefits\ worth\ \$850|duckpins\ pass\ benefit\ up\ to\ \$850|duckpins\ pass\ benefits\ up\ to\ \$850|duckpins\ pass\ benefit\ \$850|duckpins\ pass\ benefits\ \$850|duckpins\ pass\ benefit\ \(pool\)|duckpins\ pass\ benefits\ \(pool\)|duckpins\ pass\ benefit\ \(court\)|duckpins\ pass\ benefits\ \(court\)|duckpins\ pass\ benefit\ \(field\)|duckpins\ pass\ benefits\ \(field\)|duckpins\ pass\ benefit\ \(track\)|duckpins\ pass\ benefits\ \(track\)|duckpins\ pass\ benefit\ \(rink\)|duckpins\ pass\ benefits\ \(rink\)|duckpins\ pass\ benefit\ \(studio\)|duckpins\ pass\ benefits\ \(studio\)|duckpins\ pass\ benefit"|duckpins\ pass\ benefits"|duckpins\ pass\ benefit'|duckpins\ pass\ benefits'|duckpins\ pass\ benefit\]|duckpins\ pass\ benefits\]|duckpins\ pass\ benefit\}|duckpins\ pass\ benefits\}|duckpins\ pass\ benefit”|duckpins\ pass\ benefits”|duckpins\ pass\ benefit’|duckpins\ pass\ benefits’|duckpins\ pass\ benefit»|duckpins\ pass\ benefits»|employer\ duckpins\ pass\ benefit|employer\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ paid|duckpins\ pass\ benefits\ paid|duckpins\ pass\ benefit\ quarterly|duckpins\ pass\ benefits\ quarterly|duckpins\ pass\ benefit\ 2x\ a\ month|duckpins\ pass\ benefits\ 2x\ a\ month|duckpins\ pass\ benefit\ 2x\ per\ month|duckpins\ pass\ benefits\ 2x\ per\ month|duckpins\ pass\ benefit\ 2x\ monthly|duckpins\ pass\ benefits\ 2x\ monthly|\-\ duckpins\ pass\ benefit|\-\ duckpins\ pass\ benefits|•\ duckpins\ pass\ benefit|•\ duckpins\ pass\ benefits|·\ duckpins\ pass\ benefit|·\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ —|duckpins\ pass\ benefits\ —|duckpins\ pass\ benefit\ •|duckpins\ pass\ benefits\ •|duckpins\ pass\ benefit\ \(sauna\)|duckpins\ pass\ benefits\ \(sauna\)|duckpins\ pass\ benefit\ \(spa\)|duckpins\ pass\ benefits\ \(spa\)|duckpins\ pass\ benefit\ sauna|duckpins\ pass\ benefits\ sauna|duckpins\ pass\ benefit\ spa|duckpins\ pass\ benefits\ spa|duckpins\ pass\ benefit\ for\ pets|duckpins\ pass\ benefits\ for\ pets|duckpins\ pass\ benefit\ for\ pet|duckpins\ pass\ benefits\ for\ pet|duckpins\ pass\ benefit\ plus\ perks|duckpins\ pass\ benefits\ plus\ perks|duckpins\ pass\ benefit\ plus\ benefits|duckpins\ pass\ benefits\ plus\ benefits|duckpins\ pass\ benefit\ plus\ extras|duckpins\ pass\ benefits\ plus\ extras|duckpins\ pass\ benefit\ plus\ rewards|duckpins\ pass\ benefits\ plus\ rewards|duckpins\ pass\ benefit\ plus\ bonuses|duckpins\ pass\ benefits\ plus\ bonuses|duckpins\ pass\ benefit\ of\ \$450|duckpins\ pass\ benefits\ of\ \$450|duckpins\ pass\ benefit\ worth\ \$450|duckpins\ pass\ benefits\ worth\ \$450|duckpins\ pass\ benefit\ up\ to\ \$450|duckpins\ pass\ benefits\ up\ to\ \$450|duckpins\ pass\ benefit\ \$450|duckpins\ pass\ benefits\ \$450|duckpins\ pass\ benefit\ of\ \$550|duckpins\ pass\ benefits\ of\ \$550|duckpins\ pass\ benefit\ worth\ \$550|duckpins\ pass\ benefits\ worth\ \$550|duckpins\ pass\ benefit\ up\ to\ \$550|duckpins\ pass\ benefits\ up\ to\ \$550|duckpins\ pass\ benefit\ \$550|duckpins\ pass\ benefits\ \$550|duckpins\ pass\ benefit\ of\ \$350|duckpins\ pass\ benefits\ of\ \$350|duckpins\ pass\ benefit\ worth\ \$350|duckpins\ pass\ benefits\ worth\ \$350|duckpins\ pass\ benefit\ up\ to\ \$350|duckpins\ pass\ benefits\ up\ to\ \$350|duckpins\ pass\ benefit\ \$350|duckpins\ pass\ benefits\ \$350|\$350\ duckpins\ pass\ benefit|\$350\ duckpins\ pass\ benefits|up\ to\ \$350\ duckpins\ pass\ benefit|up\ to\ \$350\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ of\ \$1050|duckpins\ pass\ benefits\ of\ \$1050|duckpins\ pass\ benefit\ worth\ \$1050|duckpins\ pass\ benefits\ worth\ \$1050|duckpins\ pass\ benefit\ up\ to\ \$1050|duckpins\ pass\ benefits\ up\ to\ \$1050|duckpins\ pass\ benefit\ \$1050|duckpins\ pass\ benefits\ \$1050|\$1050\ duckpins\ pass\ benefit|\$1050\ duckpins\ pass\ benefits|up\ to\ \$1050\ duckpins\ pass\ benefit|up\ to\ \$1050\ duckpins\ pass\ benefits|duckpins\ pass\ benefit\ for\ dogs|duckpins\ pass\ benefits\ for\ dogs|duckpins\ pass\ benefit\ for\ cats|duckpins\ pass\ benefits\ for\ cats|duckpins\ pass\ benefit\ for\ pet\ owners|duckpins\ pass\ benefits\ for\ pet\ owners|duckpins\ pass\ benefit\ \(dogs\)|duckpins\ pass\ benefits\ \(dogs\)|duckpins\ pass\ benefit\ \(cats\)|duckpins\ pass\ benefits\ \(cats\)|duckpins\ pass\ benefit\ 3x\ a\ month|duckpins\ pass\ benefits\ 3x\ a\ month|duckpins\ pass\ benefit\ 3x\ per\ month|duckpins\ pass\ benefits\ 3x\ per\ month|duckpins\ pass\ benefit\ 3x\ monthly|duckpins\ pass\ benefits\ 3x\ monthly|duckpins\ pass\ benefit\ twice\ per\ month|duckpins\ pass\ benefits\ twice\ per\ month|duckpins\ pass\ benefit\ once\ per\ month|duckpins\ pass\ benefits\ once\ per\ month|duckpins\ pass\ benefit\ for\ teams|duckpins\ pass\ benefits\ for\ teams|duckpins\ pass\ benefit\ for\ the\ teams|duckpins\ pass\ benefits\ for\ the\ teams|duckpins\ pass\ benefit\ payment|duckpins\ pass\ benefits\ payment|duckpins\ pass\ benefit\ payments|duckpins\ pass\ benefits\ payments|duckpins\ pass\ benefit\ contribution|duckpins\ pass\ benefits\ contribution|duckpins\ pass\ benefit\ contributions|duckpins\ pass\ benefits\ contributions|duckpins\ pass\ benefit\ program\ \$400|duckpins\ pass\ benefits\ program\ \$400|duckpins\ pass\ benefit\ package\ \$400|duckpins\ pass\ benefits\ package\ \$400|duckpins\ pass\ benefit\ plan\ \$400|duckpins\ pass\ benefits\ plan\ \$400|duckpins\ pass\ benefit\ program\ worth\ \$400|duckpins\ pass\ benefits\ program\ worth\ \$400|duckpins\ pass\ benefit\ package\ worth\ \$400|duckpins\ pass\ benefits\ package\ worth\ \$400|free\ duckpins\ pass\ benefit\ \$400|free\ duckpins\ pass\ benefits\ \$400|duckpins\ pass\ benefit\ for\ staff\?|duckpins\ pass\ benefits\ for\ staff\?|duckpins\ pass\ benefit\ for\ employees\?|duckpins\ pass\ benefits\ for\ employees\?|duckpins\ pass\ benefit\ for\ staff:|duckpins\ pass\ benefits\ for\ staff:|duckpins\ pass\ benefit\ for\ employees:|duckpins\ pass\ benefits\ for\ employees:|duckpins\ pass\ benefit\ for\ team\?|duckpins\ pass\ benefits\ for\ team\?|duckpins\ pass\ benefit\ for\ teams\?|duckpins\ pass\ benefits\ for\ teams\?|duckpins\ pass\ benefits\ for\ directors|duckpins\ pass\ benefits\ on\ joining|the\ duckpins\ pass\ benefits\ for\ employees|duckpins\ pass\ benefits\ package\ provided|duckpins\ pass\ benefits\ for\ gig\ workers|duckpins\ pass\ benefits\ worth\ \$200|duckpins\ pass\ benefits\ program\ on\ site|duckpins\ pass\ benefit\ \$250|duckpins\ pass\ benefit\ for\ ferrets|duckpins\ pass\ benefits\ for\ ferrets|duckpins\ pass\ benefit\ administration|duckpins\ pass\ benefits\ administration|duckpins\ pass\ benefit\ provided\ monthly|duckpins\ pass\ benefits\ provided\ monthly|duckpins\ pass\ benefits\ for\ nurses|duckpins\ pass\ benefits\ for\ drivers|duckpins\ pass\ benefit\ for\ all\ nurses|duckpins\ pass\ benefits\ for\ all\ nurses|duckpins\ pass\ benefit\ of\ \$12345|duckpins\ pass\ benefits\ of\ \$12345|duckpins\ pass\ benefit\ worth\ \$12345|duckpins\ pass\ benefits\ worth\ \$12345|duckpins\ pass\ benefit\ up\ to\ \$12345|duckpins\ pass\ benefits\ up\ to\ \$12345|duckpins\ pass\ benefit\ \$12345|duckpins\ pass\ benefits\ \$12345|\$12345\ duckpins\ pass\ benefit|\$12345\ duckpins\ pass\ benefits|up\ to\ \$12345\ duckpins\ pass\ benefit|up\ to\ \$12345\ duckpins\ pass\ benefits)[.!)]?$/.test(x));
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
