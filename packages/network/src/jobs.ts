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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ program|pasodoble\ credit\ provided\ benefit|pasodoble\ credit\ allowance\ benefit|pasodoble\ credit\ stipend\ benefit|pasodoble\ credit\ coverage\ benefit|pasodoble\ credit\ perk\ benefit\ program|pasodoble\ credit\ access\ benefit\ program|pasodoble\ credit\ benefit\ provided|employee\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ included|pasodoble\ credit\ benefit\ package|includes\ pasodoble\ credit\ benefit|free\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\-program|pasodoble\-credit\ benefit\-program|pasodoble\ credit\ benefit\ plan|pasodoble\ credit\ benefit\ offered|pasodoble\ credit\ benefits\ program|pasodoble\ credit\-benefit|pasodoble\-credit\ benefit|pasodoble\-credit\-benefit|pasodoble\ credit\-benefit\ program|pasodoble\ credit\ benefits\ package|employee\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefits\ included|pasodoble\-credit\ benefits|pasodoble\ credit\ benefits\ plan|pasodoble\ credit\ benefits\ offered|includes\ pasodoble\ credit\ benefits|free\ pasodoble\ credit\ benefits|a\ pasodoble\ credit\ benefit|the\ pasodoble\ credit\ benefit|\(pasodoble\ credit\ benefit\)|pasodoble\ credit\ benefit\?|pasodoble\ credit\ benefit:|pasodoble–credit\ benefit|a\ pasodoble\ credit\ benefits|the\ pasodoble\ credit\ benefits|free\ pasodoble\ credit\ benefits\ program|free\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ available|pasodoble\ credit\ benefits\ available|our\ pasodoble\ credit\ benefit|with\ pasodoble\ credit\ benefit|pasodoble\ credit–benefit|pasodoble\ credit\ benefit\ for\ employees|pasodoble\ credit\ benefits\ for\ employees|pasodoble\ credit\ benefit\ for\ staff|pasodoble\ credit\ benefits\ for\ staff|pasodoble\ credit\ benefit\ for\ all\ staff|pasodoble\ credit\ benefits\ for\ all\ staff|pasodoble—credit\ benefit|pasodoble\ credit—benefit|pasodoble—credit\ benefits|pasodoble\ credit—benefits|pasodoble–credit\ benefits|pasodoble\ credit–benefits|pasodoble\ credit\-benefits|pasodoble\-credit\-benefits|pasodoble\ credit\-benefits\ program|pasodoble\-credit\ benefits\ program|pasodoble\ credit\ benefit\ for\ all\ employees|pasodoble\ credit\ benefits\ for\ all\ employees|pasodoble\-credit\ benefit\ program|pasodoble\-credit\ benefit\ plan|pasodoble\-credit\ benefits\ plan|pasodoble\ credit\ benefit\ programs|pasodoble\ credit\ benefits\ programs|pasodoble\ credit\ benefits\-program|pasodoble–credit\ benefit\ program|pasodoble—credit\ benefit\ program|a\ pasodoble\ credit\ benefit\ program|the\ pasodoble\ credit\ benefit\ program|a\ pasodoble\ credit\ benefits\ program|pasodoble–credit–benefit|pasodoble–credit–benefits|pasodoble—credit—benefit|pasodoble\ credit\ benefit\ for\ team|pasodoble\ credit\ benefits\ for\ team|pasodoble\ credit\ benefit\ for\ the\ team|pasodoble\ credit\ benefits\ for\ the\ team|including\ pasodoble\ credit\ benefit|including\ pasodoble\ credit\ benefits|includes\ a\ pasodoble\ credit\ benefit|includes\ the\ pasodoble\ credit\ benefit|including\ a\ pasodoble\ credit\ benefit|including\ the\ pasodoble\ credit\ benefit|your\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ packages|pasodoble\ credit\ benefit\ plans|pasodoble\ credit\ benefits\ packages|pasodoble\ credit\ benefits\ plans|pasodoble\ credit\ benefit\ for\ everyone|pasodoble\ credit\ benefits\ for\ everyone|pasodoble\ credit\ benefit\ for\ members|pasodoble\ credit\ benefit\ for\ workers|pasodoble—credit—benefits|pasodoble\ credit\ benefit\ for\ colleagues|pasodoble\ credit\ benefits\ for\ colleagues|pasodoble\ credit\ benefit\ for\ teammates|pasodoble\ credit\ benefits\ for\ teammates|pasodoble\ credit\ benefits\ for\ workers|pasodoble\ credit\ benefit\ for\ all\ workers|pasodoble\ credit\ benefit\ for\ personnel|pasodoble\ credit\ benefits\ for\ personnel|pasodoble\ credit\ benefit\ for\ all\ members|pasodoble\ credit\ benefit\ program\ for\ employees|pasodoble\ credit\ benefits\ program\ for\ employees|pasodoble\ credit\ benefit\ plan\ for\ staff|pasodoble\ credit\ benefits\ plan\ for\ staff|pasodoble\ credit\ benefit\ program\ for\ staff|pasodoble\ credit\ benefit\ plan\ for\ employees|pasodoble\ credit\ benefits\ program\ for\ staff|pasodoble\ credit\ benefits\ plan\ for\ employees|pasodoble\ credit\ benefit\ for\ our\ staff|pasodoble\ credit\ benefits\ for\ our\ staff|pasodoble\ credit\ benefit\ for\ our\ team|pasodoble\ credit\ benefits\ for\ our\ team|pasodoble\ credit\ benefit\ for\ our\ employees|employee\ pasodoble\ credit\ benefit\ program|employee\ pasodoble\ credit\ benefits\ program|employee\ pasodoble\ credit\ benefit\ plan|employees\ pasodoble\ credit\ benefit\ program|staff\ pasodoble\ credit\ benefit\ program|monthly\ pasodoble\ credit\ benefit|monthly\ pasodoble\ credit\ benefits|monthly\ pasodoble\ credit\ benefit\ program|monthly\ pasodoble\ credit\ benefits\ program|monthly\ pasodoble\ credit\ benefit\ plan|monthly\ pasodoble\ credit\ benefits\ plan|free\ pasodoble\ credit\ benefit\ plan|free\ pasodoble\ credit\ benefits\ plan|pasodoble\ credit\ benefit\ plan\ provided|pasodoble\ credit\ benefits\ plan\ provided|pasodoble\ credit\ benefit\ program\ provided|pasodoble\ credit\ benefit\ package\ provided|our\ pasodoble\ credit\ benefits|pasodoble\-credit\ benefit\ for\ staff|pasodoble\-credit\ benefits\ for\ staff|pasodoble\-credit\ benefit\ for\ employees|pasodoble\-credit\ benefit\ for\ team|pasodoble\-credit\ benefit\ for\ all\ employees|pasodoble\-credit\ benefit\ for\ all\ staff|pasodoble\ credit\ benefit\ for\ contractors|pasodoble\ credit\ benefits\ for\ contractors|pasodoble\ credit\ benefit\ scheme|pasodoble\ credit\ benefits\ scheme|a\ pasodoble\-credit\-benefit|a\ pasodoble\-credit\ benefit|a\ pasodoble\ credit\-benefit|the\ pasodoble\-credit\-benefit|the\ pasodoble\-credit\ benefits|the\ pasodoble\ credit\-benefits|the\ pasodoble\-credit\-benefits|pasodoble\-credit\ benefits\ programs|pasodoble\-credit\-benefits\ programs|pasodoble\ credit\-benefits\ programs|annual\ pasodoble\ credit\ benefit|annual\ pasodoble\ credit\ benefits|annual\ pasodoble\ credit\ benefit\ program|annual\ pasodoble\ credit\ benefit\ plan|pasodoble\ credit\ benefit\ for\ interns|pasodoble\ credit\ benefits\ for\ interns|pasodoble\ credit\ benefit\ program\ for\ interns|generous\ pasodoble\ credit\ benefit|generous\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ for\ you|pasodoble\ credit\ benefits\ for\ you|with\ a\ pasodoble\ credit\ benefit|with\ a\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ program\ for\ team|pasodoble\ credit\ benefits\ program\ for\ team|pasodoble\ credit\ benefit\ plan\ for\ team|pasodoble\ credit\ benefits\ plan\ for\ team|pasodoble\ credit\ benefit\ program\ for\ the\ team|pasodoble\ credit\ benefit\ plan\ for\ the\ team|pasodoble\ credit\ benefit\ program\ for\ our\ team|pasodoble\ credit\ benefit\ plan\ for\ our\ team|pasodoble\ credit\ benefit\ package\ for\ team|pasodoble\ credit\ benefits\ package\ for\ team|pasodoble\ credit\ benefit\ programs\ for\ team|pasodoble\ credit\ benefit\ plans\ for\ team|pasodoble\ credit\ benefit\ for\ new\ hires|pasodoble\ credit\ benefits\ for\ new\ hires|pasodoble\ credit\ benefit\ program\ for\ new\ hires|quarterly\ pasodoble\ credit\ benefit|quarterly\ pasodoble\ credit\ benefits|quarterly\ pasodoble\ credit\ benefit\ program|quarterly\ pasodoble\ credit\ benefit\ plan|pasodoble\ credits\ benefit|pasodoble\ credits\ benefits|pasodoble\ credit\ benefit\ monthly|pasodoble\ credit\ benefits\ monthly|wellness\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\.\.\.|pasodoble\ credit\ benefit\ program\ for\ all\ employees|pasodoble\ credit\ benefit\ plan\ for\ all\ staff|pasodoble\ credit\ benefit\ package\ for\ employees|pasodoble\ credit\ benefit\ program\ for\ contractors|pasodoble\ credit\ benefit\ scheme\ for\ employees|pasodoble\ credit\ benefit\ for\ all\ team\ members|pasodoble\ credit\ benefit\ available\ for\ employees|pasodoble\ credit\ benefit\ included\ for\ staff|pasodoble\ credit\ benefit\ stipend|pasodoble\ credit\ benefit\ of\ \$100|pasodoble\ credit\ benefits\ program\ for\ all\ employees|pasodoble\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ pasodoble\ credit\ benefit|free\ monthly\ pasodoble\ credit\ benefits|monthly\ free\ pasodoble\ credit\ benefit|free\ weekly\ pasodoble\ credit\ benefit|free\ annual\ pasodoble\ credit\ benefit|free\ quarterly\ pasodoble\ credit\ benefit|weekly\ pasodoble\ credit\ benefit|weekly\ pasodoble\ credit\ benefits|daily\ pasodoble\ credit\ benefit|daily\ pasodoble\ credit\ benefits|generous\ pasodoble\ credit\ benefit\ program|generous\ pasodoble\ credit\ benefits\ program|generous\ pasodoble\ credit\ benefit\ plan|generous\ pasodoble\ credit\ benefit\ package|monthly\ pasodoble\ credit\ benefit\ package|monthly\ pasodoble\ credit\ benefits\ package|annual\ pasodoble\ credit\ benefit\ package|quarterly\ pasodoble\ credit\ benefit\ package|weekly\ pasodoble\ credit\ benefit\ package|monthly\ pasodoble\ credit\ stipend\ benefit|pasodoble\ credit\ benefit\ entitlement|pasodoble\ credit\ benefits\ entitlement|pasodoble\ credit\ benefit\ offer|pasodoble\ credit\ benefits\ offer|pasodoble\ credit\ benefit\ perk|pasodoble\ credit\ benefits\ perk|pasodoble\ credit\ benefit\ available\ for\ staff|pasodoble\ credit\ benefit\ \(included\)|pasodoble\ credit\ benefits\ \(included\)|free\ pasodoble\ credit\ benefit\ for\ staff|free\ pasodoble\ credit\ benefits\ for\ staff|free\ pasodoble\ credit\ benefit\ for\ employees|free\ pasodoble\ credit\ benefits\ for\ employees|free\ pasodoble\ credit\ benefit\ for\ team|free\ pasodoble\ credit\ benefit\ for\ all\ staff|free\ pasodoble\ credit\ benefit\ for\ our\ staff|free\ pasodoble\ credit\ benefit\ for\ our\ team|our\ pasodoble\ credit\ benefit\ program|our\ pasodoble\ credit\ benefits\ program|our\ pasodoble\ credit\ benefit\ plan|our\ pasodoble\ credit\ benefits\ plan|our\ pasodoble\ credit\ benefit\ package|our\ pasodoble\ credit\ benefits\ package|your\ pasodoble\ credit\ benefit\ program|your\ pasodoble\ credit\ benefit\ plan|pasodoble\ credit\ benefit\ for\ remote\ staff|pasodoble\ credit\ benefits\ for\ remote\ staff|pasodoble\ credit\ benefit\ for\ remote\ employees|pasodoble\ credit\ benefits\ for\ remote\ employees|pasodoble\ credit\ benefit\ for\ remote\ team|pasodoble\ credit\ benefit\ for\ remote\ workers|pasodoble\ credit\ benefit\ for\ remote\ team\ members|remote\ pasodoble\ credit\ benefit|remote\ pasodoble\ credit\ benefits|remote\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ for\ hybrid\ staff|pasodoble\ credit\ benefit\ for\ hybrid\ employees|hybrid\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ for\ on\-site\ staff|staff\ pasodoble\ credit\ benefit|staff\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ schemes|pasodoble\ credit\ benefits\ schemes|pasodoble\ credit\ benefit\ of\ \$50|pasodoble\ credit\ benefits\ of\ \$50|pasodoble\ credit\ benefit\ of\ \$25|pasodoble\ credit\ benefit\ of\ \$200|monthly\ free\ pasodoble\ credit\ benefits|free\ monthly\ pasodoble\ credit\ benefit\ program|with\ pasodoble\ credit\ benefits|with\ the\ pasodoble\ credit\ benefit|with\ the\ pasodoble\ credit\ benefits|our\ pasodoble\ credit\ benefit\ for\ staff|our\ pasodoble\ credit\ benefits\ for\ staff|our\ pasodoble\ credit\ benefit\ for\ employees|our\ pasodoble\ credit\ benefit\ for\ team|your\ pasodoble\ credit\ benefit\ for\ staff|pasodoble\ credit\ benefits\ provided|pasodoble\ credit\ benefit\ provided\ for\ staff|weekly\ pasodoble\ credit\ benefit\ program|weekly\ pasodoble\ credit\ benefits\ program|weekly\ pasodoble\ credit\ benefit\ plan|daily\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ for\ part\-timers|pasodoble\ credit\ benefits\ for\ part\-timers|pasodoble\ credit\ benefit\ for\ part\-time\ staff|pasodoble\ credit\ benefit\ for\ full\-time\ staff|complimentary\ pasodoble\ credit\ benefit|complimentary\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ for\ vendors|pasodoble\ credit\ benefits\ for\ vendors|pasodoble\ credit\ benefit\ onsite|pasodoble\ credit\ benefits\ onsite|pasodoble\ credit\ benefit\ on\-site|pasodoble\ credit\ benefit\ for\ seasonal\ staff|pasodoble\ credit\ benefits\ for\ seasonal\ staff|pasodoble\ credit\ benefit\ for\ temporary\ staff|pasodoble\ credit\ benefits\ for\ temporary\ staff|pasodoble\ credit\ benefit\ for\ contract\ staff|pasodoble\ credit\ benefits\ for\ contract\ staff|pasodoble\ credit\ benefits\ for\ on\-site\ staff|pasodoble\ credit\ benefits\ for\ on\-site\ employees|pasodoble\ credit\ benefits\ for\ hybrid\ staff|pasodoble\ credit\ benefits\ for\ hybrid\ employees|pasodoble\ credit\ benefit\ for\ hybrid\ team|pasodoble\ credit\ benefits\ for\ hybrid\ team|pasodoble\ credit\ benefits\ for\ remote\ workers|pasodoble\ credit\ benefit\ for\ on\-site\ team|pasodoble\ credit\ benefits\ for\ on\-site\ team|pasodoble\ credit\ benefit\ for\ on\-site\ workers|pasodoble\ credit\ benefits\ for\ on\-site\ workers|pasodoble\ credit\ benefit\ included\ for\ everyone|pasodoble\ credit\ benefits\ included\ for\ everyone|pasodoble\ credit\ benefit\ \(free\)|pasodoble\ credit\ benefits\ \(free\)|pasodoble\ credit\ benefit\ for\ seasonal\ employees|pasodoble\ credit\ benefit\ for\ temporary\ employees|seasonal\ pasodoble\ credit\ benefit|temporary\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ for\ seasonal\ workers|pasodoble\ credit\ benefits\ for\ seasonal\ workers|pasodoble\ credit\ benefit\ for\ contract\ workers|pasodoble\ credit\ benefits\ for\ contract\ workers|pasodoble\ credit\ benefit\ for\ hybrid\ workers|pasodoble\ credit\ benefits\ for\ hybrid\ workers|pasodoble\ credit\ benefits\ for\ all\ workers|pasodoble\ credit\ benefit\ options|pasodoble\ credit\ benefits\ options|pasodoble\ credit\ benefit\ option|pasodoble\ credit\ benefit\ for\ volunteers|pasodoble\ credit\ benefits\ for\ volunteers|pasodoble\ credit\ benefits\?|pasodoble\ credit\ benefits:|pasodoble\ credit\ benefits\.|pasodoble\ credit\ benefits!|pasodoble\ credit\ benefits\)|pasodoble\ credit\ benefit\ included\ for\ all|employees\ pasodoble\ credit\ benefit|employees\ pasodoble\ credit\ benefits|a\ pasodoble\ credit\ benefit\ for\ employees|a\ pasodoble\ credit\ benefit\ for\ staff|the\ pasodoble\ credit\ benefit\ for\ employees|the\ pasodoble\ credit\ benefit\ for\ staff|pasodoble\ credit\ benefit\ for\ the\ whole\ team|pasodoble\ credit\ benefits\ for\ the\ whole\ team|pasodoble\ credit\ benefit\ for\ everybody|pasodoble\ credit\ benefits\ for\ everybody|paid\ pasodoble\ credit\ benefit|paid\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ reimbursement|pasodoble\ credit\ benefits\ reimbursement|pasodoble\ credit\ benefit\ for\ new\ staff|pasodoble\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ pasodoble\ credit\ benefit|includes\ generous\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ for\ new\ employees|pasodoble\ credit\ benefits\ for\ new\ employees|pasodoble\ credit\ benefit\ for\ all|pasodoble\ credit\ benefits\ for\ all|pasodoble\ credit\ benefit\ for\ the\ staff|pasodoble\ credit\ benefits\ for\ the\ staff|pasodoble\ credit\ benefit\ for\ the\ employees|pasodoble\ credit\ benefits\ for\ the\ employees|pasodoble\ credit\ benefit\ for\ people|pasodoble\ credit\ benefits\ for\ people|pasodoble\ credit\ benefit\ for\ the\ office|pasodoble\ credit\ benefits\ for\ the\ office|offers\ pasodoble\ credit\ benefit|offers\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ at\ no\ cost|pasodoble\ credit\ benefits\ at\ no\ cost|pasodoble\ credit\ benefit\ annually|pasodoble\ credit\ benefits\ annually|pasodoble\ credit\ benefit\ yearly|pasodoble\ credit\ benefits\ yearly|pasodoble\ credit\ benefit\ for\ staff\ members|pasodoble\ credit\ benefits\ for\ staff\ members|pasodoble\ credit\ benefit\ of\ \$75|pasodoble\ credit\ benefit\ of\ \$150|pasodoble\ credit\ benefit\ of\ \$1000|yearly\ pasodoble\ credit\ benefit|yearly\ pasodoble\ credit\ benefits|we\ offer\ a\ pasodoble\ credit\ benefit|we\ offer\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ applies|pasodoble\ credit\ benefits\ apply|pasodoble\ credit\ benefit\ eligibility|pasodoble\ credit\ benefits\ eligibility|pasodoble\ credit\ benefit\ for\ freelancers|pasodoble\ credit\ benefits\ for\ freelancers|pasodoble\ credit\ benefit\ for\ gig\ workers|pasodoble\ credit\ benefit\ for\ shift\ workers|pasodoble\ credit\ benefit\ for\ night\ staff|pasodoble\ credit\ benefit\ for\ weekend\ staff|pasodoble\ credit\ benefit\ for\ hourly\ staff|pasodoble\ credit\ benefit\ for\ managers|pasodoble\ credit\ benefit\ for\ directors|pasodoble\ credit\ benefit\ for\ drivers|pasodoble\ credit\ benefit\ for\ nurses|pasodoble\ credit\ benefit\ for\ trainees|pasodoble\ credit\ benefit\ for\ part\-time\ workers|pasodoble\ credit\ benefits\ for\ part\-time\ workers|pasodoble\ credit\ benefit\ for\ full\-time\ workers|pasodoble\ credit\ benefits\ for\ full\-time\ workers|pasodoble\ credit\ benefit\ for\ our\ contractors|pasodoble\ credit\ benefits\ for\ our\ contractors|pasodoble\ credit\ benefit\ of\ \$250|pasodoble\ credit\ benefit\ of\ \$300|pasodoble\ credit\ benefit\ worth\ \$100|pasodoble\ credit\ benefit\ worth\ \$500|pasodoble\ credit\ benefit\ up\ to\ \$100|pasodoble\ credit\ benefits\ up\ to\ \$100|pasodoble\ credit\ benefit\ \(monthly\)|pasodoble\ credit\ benefits\ \(monthly\)|pasodoble\ credit\ benefit\ \(remote\)|pasodoble\ credit\ benefit\ \(for\ employees\)|pasodoble\ credit\ benefit\ subsidy|pasodoble\ credit\ benefit\ discount|pasodoble\ credit\ benefit\ voucher|subsidized\ pasodoble\ credit\ benefit|subsidized\ pasodoble\ credit\ benefits|company\ pasodoble\ credit\ benefit|company\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ –\ program|pasodoble\ credit\ benefit\ –\ included|pasodoble\ credit\ benefit!!|pasodoble\ credit\ benefits!!|pasodoble\ credit\ benefit!\?|pasodoble\ credit\ benefit\ for\ students|pasodoble\ credit\ benefits\ for\ students|pasodoble\ credit\ benefit\ for\ learners|pasodoble\ credit\ benefits\ for\ learners|pasodoble\ credit\ benefit\ for\ pupils|pasodoble\ credit\ benefit\ for\ teachers|pasodoble\ credit\ benefit\ for\ parents|pasodoble\ credit\ benefit\ for\ graduates|pasodoble\ credit\ benefit\ for\ alumni|pasodoble\ credit\ benefit\ for\ a\ student|student\ pasodoble\ credit\ benefit|student\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ credit|pasodoble\ credit\ benefits\ credit|pasodoble\ credit\ benefit\ credits|pasodoble\ credit\ benefit\ worth\ \$250|pasodoble\ credit\ benefits\ worth\ \$250|pasodoble\ credit\ benefit\ worth\ \$50|pasodoble\ credit\ benefit\ worth\ \$200|pasodoble\ credit\ benefit\ worth\ \$75|pasodoble\ credit\ benefit\ worth\ \$150|pasodoble\ credit\ benefit\ of\ \$500|pasodoble\ credit\ benefits\ of\ \$500|pasodoble\ credit\ benefit\ up\ to\ \$250|pasodoble\ credit\ benefits\ up\ to\ \$250|pasodoble\ credit\ benefit\ allowance|pasodoble\ credit\ benefits\ allowance|pasodoble\ credit\ benefit\ cashback|pasodoble\ credit\ benefit\ rebate|pasodoble\ credit\ benefit\ refund|pasodoble\ credit\ benefit\-programs|pasodoble\ credit\ benefits\-programs|pasodoble\ credit\ benefit\-plans|pasodoble\ credit\ benefit\-packages|pasodoble\ credit\ benefit–program|pasodoble\ credit\ benefit–programs|pasodoble\ credit\ benefit–plan|pasodoble\ credit\ benefit–plans|pasodoble\ credit\ benefit–package|pasodoble\ credit\ benefit–packages|pasodoble\ credit\ benefits–program|pasodoble\ credit\ benefits–programs|pasodoble\ credit\ benefit—program|pasodoble\ credit\ benefit—programs|pasodoble\ credit\ benefit—plan|pasodoble\ credit\ benefit—package|pasodoble\ credit\ benefit\ \(staff\)|pasodoble\ credit\ benefits\ \(staff\)|pasodoble\ credit\ benefit\ \(employees\)|pasodoble\ credit\ benefit\ \(team\)|pasodoble\ credit\ benefit\ \(all\ staff\)|pasodoble\ credit\ benefit\ \(everyone\)|pasodoble\ credit\ benefit\ \(for\ staff\)|no\ pasodoble\ credit\ benefit|no\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ policy|pasodoble\ credit\ benefits\ policy|pasodoble\ credit\ benefit\ policies|pasodoble\ credit\ benefits–plan|pasodoble\ credit\ benefits–plans|pasodoble\ credit\ benefits–package|pasodoble\ credit\ benefits–packages|pasodoble\ credit\ benefits—program|pasodoble\ credit\ benefits—programs|pasodoble\ credit\ benefits—plan|pasodoble\ credit\ benefits—plans|pasodoble\ credit\ benefits—package|pasodoble\ credit\ benefits—packages|pasodoble\ credit\ benefit—plans|pasodoble\ credit\ benefit—packages|pasodoble\ credit\ benefit\-perk|pasodoble\ credit\ benefit\-perks|pasodoble\ credit\ benefits\-perk|pasodoble\ credit\ benefit\-scheme|pasodoble\ credit\ benefit\-schemes|pasodoble\ credit\ benefit\-option|pasodoble\ credit\ benefit\-options|pasodoble\ credit\ benefit\-policy|pasodoble\ credit\ benefit\-policies|pasodoble\ credit\ benefit\-entitlement|pasodoble\ credit\ benefit\-reimbursement|pasodoble\ credit\ benefit\-stipend|pasodoble\ credit\ benefit\-allowance|a\ pasodoble\ credit\ benefit\ plan|a\ pasodoble\ credit\ benefit\ plans|a\ pasodoble\ credit\ benefit\ package|a\ pasodoble\ credit\ benefit\ packages|a\ pasodoble\ credit\ benefits\ plan|a\ pasodoble\ credit\ benefits\ package|a\ pasodoble\ credit\ benefit\ perk|a\ pasodoble\ credit\ benefit\ scheme|a\ pasodoble\ credit\ benefit\ policy|the\ pasodoble\ credit\ benefit\ plan|the\ pasodoble\ credit\ benefit\ package|the\ pasodoble\ credit\ benefits\ plan|the\ pasodoble\ credit\ benefits\ package|the\ pasodoble\ credit\ benefit\ perk|the\ pasodoble\ credit\ benefit\ scheme|pasodoble\ credit\ benefit\ today|pasodoble\ credit\ benefits\ today|pasodoble\ credit\ benefit\ now|pasodoble\ credit\ benefits\ now|pasodoble\ credit\ benefit\ plan\ today|pasodoble\ credit\ benefit\ program\ today|pasodoble\ credit\ benefit\ of\ \$400|pasodoble\ credit\ benefits\ of\ \$400|pasodoble\ credit\ benefit\ worth\ \$400|pasodoble\ credit\ benefits\ worth\ \$400|pasodoble\ credit\ benefit\ up\ to\ \$400|pasodoble\ credit\ benefits\ up\ to\ \$400|pasodoble\ credit\ benefit\ of\ \$600|pasodoble\ credit\ benefits\ of\ \$600|pasodoble\ credit\ benefit\ worth\ \$600|pasodoble\ credit\ benefits\ worth\ \$600|pasodoble\ credit\ benefit\ up\ to\ \$600|pasodoble\ credit\ benefits\ up\ to\ \$600|pasodoble\ credit\ benefit\ of\ \$800|pasodoble\ credit\ benefits\ of\ \$800|pasodoble\ credit\ benefit\ worth\ \$800|pasodoble\ credit\ benefits\ worth\ \$800|pasodoble\ credit\ benefit\ up\ to\ \$800|pasodoble\ credit\ benefits\ up\ to\ \$800|pasodoble\ credit\ benefit\ for\ dads|pasodoble\ credit\ benefits\ for\ dads|pasodoble\ credit\ benefit\ for\ fathers|pasodoble\ credit\ benefits\ for\ fathers|pasodoble\ credit\ benefits\ for\ parents|pasodoble\ credit\ benefit\ for\ crew|pasodoble\ credit\ benefits\ for\ crew|pasodoble\ credit\ benefit\ for\ aides|pasodoble\ credit\ benefits\ for\ aides|pasodoble\ credit\ benefit\ for\ temps|pasodoble\ credit\ benefits\ for\ temps|pasodoble\ credit\ benefit\ for\ helpers|pasodoble\ credit\ benefits\ for\ helpers|pasodoble\ credit\ benefit\ for\ apprentices|pasodoble\ credit\ benefits\ for\ apprentices|pasodoble\ credit\ benefit\ for\ applicants|pasodoble\ credit\ benefits\ for\ applicants|pasodoble\ credit\ benefit\ for\ candidates|pasodoble\ credit\ benefits\ for\ candidates|pasodoble\ credit\ benefit\ for\ executives|pasodoble\ credit\ benefits\ for\ executives|pasodoble\ credit\ benefit\ bonus|pasodoble\ credit\ benefits\ bonus|pasodoble\ credit\ benefit\ grant|pasodoble\ credit\ benefits\ grant|pasodoble\ credit\ benefit\ points|pasodoble\ credit\ benefits\ points|pasodoble\ credit\ benefit\ reward|pasodoble\ credit\ benefits\ reward|pasodoble\ credit\ benefit\ coverage|pasodoble\ credit\ benefits\ coverage|pasodoble\ credit\ benefit\ fund|pasodoble\ credit\ benefits\ fund|pasodoble\ credit\ benefit\ support|pasodoble\ credit\ benefits\ support|additional\ pasodoble\ credit\ benefit|additional\ pasodoble\ credit\ benefits|extra\ pasodoble\ credit\ benefit|extra\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ \$400|pasodoble\ credit\ benefits\ \$400|pasodoble\ credit\ benefit\ \$600|pasodoble\ credit\ benefits\ \$600|pasodoble\ credit\ benefit\ \$800|pasodoble\ credit\ benefits\ \$800|pasodoble\ credit\ benefit\ \$900|pasodoble\ credit\ benefits\ \$900|pasodoble\ credit\ benefit\ of\ \$900|pasodoble\ credit\ benefits\ of\ \$900|pasodoble\ credit\ benefit\ worth\ \$900|pasodoble\ credit\ benefits\ worth\ \$900|pasodoble\ credit\ benefit\ up\ to\ \$900|pasodoble\ credit\ benefits\ up\ to\ \$900|pasodoble\ credit\ benefit\ for\ moms|pasodoble\ credit\ benefits\ for\ moms|pasodoble\ credit\ benefit\ for\ mothers|pasodoble\ credit\ benefits\ for\ mothers|pasodoble\ credit\ benefit\ for\ kids|pasodoble\ credit\ benefits\ for\ kids|pasodoble\ credit\ benefit\ for\ children|pasodoble\ credit\ benefits\ for\ children|pasodoble\ credit\ benefit\ for\ seniors|pasodoble\ credit\ benefits\ for\ seniors|pasodoble\ credit\ benefit\ for\ retirees|pasodoble\ credit\ benefits\ for\ retirees|pasodoble\ credit\ benefit\ for\ veterans|pasodoble\ credit\ benefits\ for\ veterans|pasodoble\ credit\ benefit\ for\ spouses|pasodoble\ credit\ benefits\ for\ spouses|pasodoble\ credit\ benefit\ for\ partners|pasodoble\ credit\ benefits\ for\ partners|pasodoble\ credit\ benefit\ for\ families|pasodoble\ credit\ benefits\ for\ families|pasodoble\ credit\ benefit\ for\ dependents|pasodoble\ credit\ benefits\ for\ dependents|pasodoble\ credit\ benefit\ card|pasodoble\ credit\ benefits\ card|pasodoble\ credit\ benefit\ pass|pasodoble\ credit\ benefits\ pass|pasodoble\ credit\ benefit\ access|pasodoble\ credit\ benefits\ access|pasodoble\ credit\ benefit\ entry|pasodoble\ credit\ benefits\ entry|pasodoble\ credit\ benefit\ \$1000|pasodoble\ credit\ benefits\ \$1000|pasodoble\ credit\ benefit\ worth\ \$1000|pasodoble\ credit\ benefits\ worth\ \$1000|pasodoble\ credit\ benefit\ up\ to\ \$1000|pasodoble\ credit\ benefits\ up\ to\ \$1000|pasodoble\ credit\ benefit\ \$125|pasodoble\ credit\ benefits\ \$125|pasodoble\ credit\ benefit\ \$175|pasodoble\ credit\ benefits\ \$175|pasodoble\ credit\ benefit\ for\ grandparents|pasodoble\ credit\ benefits\ for\ grandparents|pasodoble\ credit\ benefit\ for\ toddlers|pasodoble\ credit\ benefits\ for\ toddlers|pasodoble\ credit\ benefit\ for\ infants|pasodoble\ credit\ benefits\ for\ infants|pasodoble\ credit\ benefit\ for\ babies|pasodoble\ credit\ benefits\ for\ babies|pasodoble\ credit\ benefit\ for\ teens|pasodoble\ credit\ benefits\ for\ teens|pasodoble\ credit\ benefit\ for\ teenagers|pasodoble\ credit\ benefits\ for\ teenagers|pasodoble\ credit\ benefit\ for\ adults|pasodoble\ credit\ benefits\ for\ adults|pasodoble\ credit\ benefit\ for\ women|pasodoble\ credit\ benefits\ for\ women|pasodoble\ credit\ benefit\ for\ men|pasodoble\ credit\ benefits\ for\ men|pasodoble\ credit\ benefit\ for\ girls|pasodoble\ credit\ benefits\ for\ girls|pasodoble\ credit\ benefit\ for\ boys|pasodoble\ credit\ benefits\ for\ boys|pasodoble\ credit\ benefit\ ticket|pasodoble\ credit\ benefits\ ticket|pasodoble\ credit\ benefits\ voucher|pasodoble\ credit\ benefit\ membership|pasodoble\ credit\ benefits\ membership|pasodoble\ credit\ benefit\ subscription|pasodoble\ credit\ benefits\ subscription|pasodoble\ credit\ benefit\ \$1500|pasodoble\ credit\ benefits\ \$1500|pasodoble\ credit\ benefit\ worth\ \$1500|pasodoble\ credit\ benefits\ worth\ \$1500|pasodoble\ credit\ benefit\ up\ to\ \$1500|pasodoble\ credit\ benefits\ up\ to\ \$1500|pasodoble\ credit\ benefit\ \$225|pasodoble\ credit\ benefits\ \$225|pasodoble\ credit\ benefit\ \$275|pasodoble\ credit\ benefits\ \$275|pasodoble\ credit\ benefit\ is\ included|pasodoble\ credit\ benefits\ are\ included|pasodoble\ credit\ benefit\ is\ provided|pasodoble\ credit\ benefits\ are\ provided|pasodoble\ credit\ benefit\ \-\ included|pasodoble\ credit\ benefits\ \-\ included|pasodoble\ credit\ benefit\ \-\ provided|pasodoble\ credit\ benefits\ \-\ provided|a\ monthly\ pasodoble\ credit\ benefit|a\ monthly\ pasodoble\ credit\ benefits|the\ monthly\ pasodoble\ credit\ benefit|pasodoble\ credit\ benefit\ per\ month|pasodoble\ credit\ benefits\ per\ month|pasodoble\ credit\ benefit\ per\ year|pasodoble\ credit\ benefits\ per\ year|pasodoble\ credit\ benefit\ \(worth\ \$100\)|pasodoble\ credit\ benefits\ \(worth\ \$100\)|pasodoble\ credit\ benefit\ \&\ more|pasodoble\ credit\ benefits\ \&\ more|pasodoble\ credit\ benefit\ from\ day\ one|pasodoble\ credit\ benefits\ from\ day\ one|pasodoble\ credit\ benefit\ for\ every\ employee|pasodoble\ credit\ benefits\ for\ every\ employee|pasodoble\ credit\ benefit\ for\ each\ employee|pasodoble\ credit\ benefits\ for\ each\ employee|pasodoble\ credit\ benefit\ for\ every\ worker|pasodoble\ credit\ benefits\ for\ every\ worker|pasodoble\ credit\ benefit\ for\ each\ worker|pasodoble\ credit\ benefits\ for\ each\ worker|pasodoble\ credit\ benefit\ for\ employee|pasodoble\ credit\ benefits\ for\ employee|pasodoble\ credit\ benefit\ for\ worker|pasodoble\ credit\ benefits\ for\ worker|pasodoble\ credit\ benefit\ for\ all\ the\ staff|pasodoble\ credit\ benefits\ for\ all\ the\ staff|pasodoble\ credit\ benefit\ for\ all\ the\ employees|pasodoble\ credit\ benefits\ for\ all\ the\ employees|pasodoble\ credit\ benefit\ perks|pasodoble\ credit\ benefits\ perks|pasodoble\ credit\ benefit\ weekly|pasodoble\ credit\ benefits\ weekly|pasodoble\ credit\ benefit\ \$700|pasodoble\ credit\ benefits\ \$700|pasodoble\ credit\ benefit\ \$500|pasodoble\ credit\ benefits\ \$500|pasodoble\ credit\ benefit\ worth\ \$950|pasodoble\ credit\ benefits\ worth\ \$950|pasodoble\ credit\ benefit\ worth\ \$700|pasodoble\ credit\ benefits\ worth\ \$700|pasodoble\ credit\ benefit\ up\ to\ \$700|pasodoble\ credit\ benefits\ up\ to\ \$700|pasodoble\ credit\ benefit\ for\ sons|pasodoble\ credit\ benefits\ for\ sons|pasodoble\ credit\ benefit\ for\ daughters|pasodoble\ credit\ benefits\ for\ daughters|pasodoble\ credit\ benefit\ for\ siblings|pasodoble\ credit\ benefits\ for\ siblings|pasodoble\ credit\ benefit\ for\ brothers|pasodoble\ credit\ benefits\ for\ brothers|pasodoble\ credit\ benefit\ for\ sisters|pasodoble\ credit\ benefits\ for\ sisters|pasodoble\ credit\ benefit\ for\ husbands|pasodoble\ credit\ benefits\ for\ husbands|pasodoble\ credit\ benefit\ for\ wives|pasodoble\ credit\ benefits\ for\ wives|pasodoble\ credit\ benefit\ for\ grandchildren|pasodoble\ credit\ benefits\ for\ grandchildren|pasodoble\ credit\ benefit\ for\ nieces|pasodoble\ credit\ benefits\ for\ nieces|pasodoble\ credit\ benefit\ for\ nephews|pasodoble\ credit\ benefits\ for\ nephews|pasodoble\ credit\ benefit\ for\ uncles|pasodoble\ credit\ benefits\ for\ uncles|pasodoble\ credit\ benefit\ for\ aunts|pasodoble\ credit\ benefits\ for\ aunts|pasodoble\ credit\ benefit\ for\ cousins|pasodoble\ credit\ benefits\ for\ cousins|pasodoble\ credit\ benefit\ wallet|pasodoble\ credit\ benefits\ wallet|pasodoble\ credit\ benefit\ gift|pasodoble\ credit\ benefits\ gift|pasodoble\ credit\ benefit\ coupon|pasodoble\ credit\ benefits\ coupon|pasodoble\ credit\ benefit\ deal|pasodoble\ credit\ benefits\ deal|pasodoble\ credit\ benefit\ credit\ card|pasodoble\ credit\ benefits\ credit\ card|pasodoble\ credit\ benefit\ gift\ card|pasodoble\ credit\ benefits\ gift\ card|pasodoble\ credit\ benefit\ \$2000|pasodoble\ credit\ benefits\ \$2000|pasodoble\ credit\ benefit\ worth\ \$2000|pasodoble\ credit\ benefits\ worth\ \$2000|pasodoble\ credit\ benefit\ up\ to\ \$2000|pasodoble\ credit\ benefits\ up\ to\ \$2000|pasodoble\ credit\ benefit\ \$325|pasodoble\ credit\ benefits\ \$325|pasodoble\ credit\ benefit\ \$375|pasodoble\ credit\ benefits\ \$375|pasodoble\ credit\ benefit…|pasodoble\ credit\ benefits…|pasodoble\ credit\ benefit\ …|pasodoble\ credit\ benefits\ …|pasodoble\ credit\ benefit\-|pasodoble\ credit\ benefits\-|pasodoble\ credit\ benefit\ \-|pasodoble\ credit\ benefits\ \-|pasodoble\ credit\ benefit–|pasodoble\ credit\ benefits–|pasodoble\ credit\ benefit—|pasodoble\ credit\ benefits—|pasodoble\ credit\ benefit\ wallet\ for\ employees|pasodoble\ credit\ benefits\ wallet\ for\ employees|pasodoble\ credit\ benefit\ wallet\ for\ staff|pasodoble\ credit\ benefits\ wallet\ for\ staff|pasodoble\ credit\ benefit\ for\ in\-laws|pasodoble\ credit\ benefits\ for\ in\-laws|pasodoble\ credit\ benefit\ for\ stepchildren|pasodoble\ credit\ benefits\ for\ stepchildren|pasodoble\ credit\ benefit\ for\ stepkids|pasodoble\ credit\ benefits\ for\ stepkids|pasodoble\ credit\ benefit\ for\ foster\ children|pasodoble\ credit\ benefits\ for\ foster\ children|pasodoble\ credit\ benefit\ for\ adopted\ children|pasodoble\ credit\ benefits\ for\ adopted\ children|pasodoble\ credit\ benefit\ for\ godchildren|pasodoble\ credit\ benefits\ for\ godchildren|pasodoble\ credit\ benefit\ for\ grandsons|pasodoble\ credit\ benefits\ for\ grandsons|pasodoble\ credit\ benefit\ for\ granddaughters|pasodoble\ credit\ benefits\ for\ granddaughters|pasodoble\ credit\ benefit\ for\ great\-grandchildren|pasodoble\ credit\ benefits\ for\ great\-grandchildren|pasodoble\ credit\ benefit\ for\ parents\-in\-law|pasodoble\ credit\ benefits\ for\ parents\-in\-law|pasodoble\ credit\ benefit\ for\ mothers\-in\-law|pasodoble\ credit\ benefits\ for\ mothers\-in\-law|pasodoble\ credit\ benefit\ for\ fathers\-in\-law|pasodoble\ credit\ benefits\ for\ fathers\-in\-law|pasodoble\ credit\ benefit\ for\ sisters\-in\-law|pasodoble\ credit\ benefits\ for\ sisters\-in\-law|pasodoble\ credit\ benefit\ for\ brothers\-in\-law|pasodoble\ credit\ benefits\ for\ brothers\-in\-law|pasodoble\ credit\ benefit\ check|pasodoble\ credit\ benefits\ check|pasodoble\ credit\ benefit\ payout|pasodoble\ credit\ benefits\ payout|pasodoble\ credit\ benefit\ app|pasodoble\ credit\ benefits\ app|pasodoble\ credit\ benefit\ portal|pasodoble\ credit\ benefits\ portal|pasodoble\ credit\ benefit\ account|pasodoble\ credit\ benefits\ account|pasodoble\ credit\ benefit\ balance|pasodoble\ credit\ benefits\ balance|pasodoble\ credit\ benefit\ \$2500|pasodoble\ credit\ benefits\ \$2500|pasodoble\ credit\ benefit\ worth\ \$2500|pasodoble\ credit\ benefits\ worth\ \$2500|pasodoble\ credit\ benefit\ up\ to\ \$2500|pasodoble\ credit\ benefits\ up\ to\ \$2500|pasodoble\ credit\ benefit\ \$100|pasodoble\ credit\ benefits\ \$100|pasodoble\ credit\ benefit\ \$425|pasodoble\ credit\ benefits\ \$425|pasodoble\ credit\ benefit\ \$475|pasodoble\ credit\ benefits\ \$475|pasodoble\ credit\ benefit\ each\ month|pasodoble\ credit\ benefits\ each\ month|pasodoble\ credit\ benefit\ every\ month|pasodoble\ credit\ benefits\ every\ month|pasodoble\ credit\ benefit\ each\ year|pasodoble\ credit\ benefits\ each\ year|pasodoble\ credit\ benefit\ every\ year|pasodoble\ credit\ benefits\ every\ year|pasodoble\ credit\ benefit\ each\ week|pasodoble\ credit\ benefits\ each\ week|pasodoble\ credit\ benefit\ every\ week|pasodoble\ credit\ benefits\ every\ week|pasodoble\ credit\ benefit\ each\ day|pasodoble\ credit\ benefits\ each\ day|pasodoble\ credit\ benefit\ every\ day|pasodoble\ credit\ benefits\ every\ day|pasodoble\ credit\ benefit\ per\ week|pasodoble\ credit\ benefits\ per\ week|pasodoble\ credit\ benefit\ per\ day|pasodoble\ credit\ benefits\ per\ day|pasodoble\ credit\ benefit;|pasodoble\ credit\ benefits;|pasodoble\ credit\ benefit,|pasodoble\ credit\ benefits,|pasodoble\ credit\ benefit\ check\ for\ employees|pasodoble\ credit\ benefits\ check\ for\ employees|pasodoble\ credit\ benefit\ account\ for\ staff|pasodoble\ credit\ benefits\ account\ for\ staff|free\ pasodoble\ credit\ benefits\ for\ all\ staff|free\ pasodoble\ credit\ benefit\ for\ all\ employees|free\ pasodoble\ credit\ benefits\ for\ all\ employees|free\ pasodoble\ credit\ benefits\ for\ team|free\ pasodoble\ credit\ benefit\ for\ volunteers|free\ pasodoble\ credit\ benefits\ for\ volunteers|free\ pasodoble\ credit\ benefit\ for\ workers|free\ pasodoble\ credit\ benefits\ for\ workers|free\ pasodoble\ credit\ benefit\ for\ everyone|free\ pasodoble\ credit\ benefits\ for\ everyone|free\ pasodoble\ credit\ benefit\ for\ team\ members|free\ pasodoble\ credit\ benefits\ for\ team\ members|free\ pasodoble\ credit\ benefit\ for\ colleagues|free\ pasodoble\ credit\ benefits\ for\ colleagues|includes\ pasodoble\ credit\ benefit\ for\ staff|includes\ pasodoble\ credit\ benefits\ for\ staff|includes\ pasodoble\ credit\ benefit\ for\ employees|includes\ pasodoble\ credit\ benefits\ for\ employees|includes\ pasodoble\ credit\ benefit\ for\ all\ staff|includes\ pasodoble\ credit\ benefits\ for\ all\ staff|includes\ pasodoble\ credit\ benefit\ for\ all\ employees|includes\ pasodoble\ credit\ benefits\ for\ all\ employees|includes\ pasodoble\ credit\ benefit\ for\ team|includes\ pasodoble\ credit\ benefits\ for\ team|includes\ pasodoble\ credit\ benefit\ for\ volunteers|includes\ pasodoble\ credit\ benefits\ for\ volunteers|includes\ pasodoble\ credit\ benefit\ for\ workers|includes\ pasodoble\ credit\ benefits\ for\ workers|includes\ pasodoble\ credit\ benefit\ for\ everyone|includes\ pasodoble\ credit\ benefits\ for\ everyone|includes\ pasodoble\ credit\ benefit\ for\ team\ members|includes\ pasodoble\ credit\ benefits\ for\ team\ members|includes\ pasodoble\ credit\ benefit\ for\ colleagues|includes\ pasodoble\ credit\ benefits\ for\ colleagues|with\ pasodoble\ credit\ benefit\ for\ staff|with\ pasodoble\ credit\ benefits\ for\ staff|with\ pasodoble\ credit\ benefit\ for\ employees|with\ pasodoble\ credit\ benefits\ for\ employees|with\ pasodoble\ credit\ benefit\ for\ all\ staff|with\ pasodoble\ credit\ benefits\ for\ all\ staff|with\ pasodoble\ credit\ benefit\ for\ all\ employees|with\ pasodoble\ credit\ benefits\ for\ all\ employees|with\ pasodoble\ credit\ benefit\ for\ team|with\ pasodoble\ credit\ benefits\ for\ team|with\ pasodoble\ credit\ benefit\ for\ volunteers|with\ pasodoble\ credit\ benefits\ for\ volunteers|with\ pasodoble\ credit\ benefit\ for\ workers|with\ pasodoble\ credit\ benefits\ for\ workers|with\ pasodoble\ credit\ benefit\ for\ everyone|with\ pasodoble\ credit\ benefits\ for\ everyone|with\ pasodoble\ credit\ benefit\ for\ team\ members|with\ pasodoble\ credit\ benefits\ for\ team\ members|with\ pasodoble\ credit\ benefit\ for\ colleagues|with\ pasodoble\ credit\ benefits\ for\ colleagues|our\ pasodoble\ credit\ benefits\ for\ employees|our\ pasodoble\ credit\ benefit\ for\ all\ staff|our\ pasodoble\ credit\ benefits\ for\ all\ staff|our\ pasodoble\ credit\ benefit\ for\ all\ employees|our\ pasodoble\ credit\ benefits\ for\ all\ employees|our\ pasodoble\ credit\ benefits\ for\ team|our\ pasodoble\ credit\ benefit\ for\ volunteers|our\ pasodoble\ credit\ benefits\ for\ volunteers|our\ pasodoble\ credit\ benefit\ for\ workers|our\ pasodoble\ credit\ benefits\ for\ workers|our\ pasodoble\ credit\ benefit\ for\ everyone|our\ pasodoble\ credit\ benefits\ for\ everyone|our\ pasodoble\ credit\ benefit\ for\ team\ members|our\ pasodoble\ credit\ benefits\ for\ team\ members|our\ pasodoble\ credit\ benefit\ for\ colleagues|our\ pasodoble\ credit\ benefits\ for\ colleagues|your\ pasodoble\ credit\ benefits\ for\ staff|your\ pasodoble\ credit\ benefit\ for\ employees|your\ pasodoble\ credit\ benefits\ for\ employees|your\ pasodoble\ credit\ benefit\ for\ all\ staff|your\ pasodoble\ credit\ benefits\ for\ all\ staff|your\ pasodoble\ credit\ benefit\ for\ all\ employees|your\ pasodoble\ credit\ benefits\ for\ all\ employees|your\ pasodoble\ credit\ benefit\ for\ team|your\ pasodoble\ credit\ benefits\ for\ team|your\ pasodoble\ credit\ benefit\ for\ volunteers|your\ pasodoble\ credit\ benefits\ for\ volunteers|your\ pasodoble\ credit\ benefit\ for\ workers|your\ pasodoble\ credit\ benefits\ for\ workers|your\ pasodoble\ credit\ benefit\ for\ everyone|your\ pasodoble\ credit\ benefits\ for\ everyone|your\ pasodoble\ credit\ benefit\ for\ team\ members|your\ pasodoble\ credit\ benefits\ for\ team\ members|your\ pasodoble\ credit\ benefit\ for\ colleagues|your\ pasodoble\ credit\ benefits\ for\ colleagues|pasodoble\ credit\ benefit\ for\ widows|pasodoble\ credit\ benefits\ for\ widows|pasodoble\ credit\ benefit\ for\ widowers|pasodoble\ credit\ benefits\ for\ widowers|pasodoble\ credit\ benefit\ for\ orphans|pasodoble\ credit\ benefits\ for\ orphans|pasodoble\ credit\ benefit\ for\ foster\ parents|pasodoble\ credit\ benefits\ for\ foster\ parents|pasodoble\ credit\ benefit\ for\ single\ parents|pasodoble\ credit\ benefits\ for\ single\ parents|pasodoble\ credit\ benefit\ for\ new\ parents|pasodoble\ credit\ benefits\ for\ new\ parents|pasodoble\ credit\ benefit\ for\ expecting\ mothers|pasodoble\ credit\ benefits\ for\ expecting\ mothers|pasodoble\ credit\ benefit\ for\ pregnant\ women|pasodoble\ credit\ benefits\ for\ pregnant\ women|pasodoble\ credit\ benefit\ helpline|pasodoble\ credit\ benefits\ helpline|pasodoble\ credit\ benefit\ hotline|pasodoble\ credit\ benefits\ hotline|pasodoble\ credit\ benefit\ center|pasodoble\ credit\ benefits\ center|pasodoble\ credit\ benefit\ centre|pasodoble\ credit\ benefits\ centre|pasodoble\ credit\ benefit\ office|pasodoble\ credit\ benefits\ office|pasodoble\ credit\ benefit\ desk|pasodoble\ credit\ benefits\ desk|pasodoble\ credit\ benefit\ line|pasodoble\ credit\ benefits\ line|pasodoble\ credit\ benefit\ \$3000|pasodoble\ credit\ benefits\ \$3000|pasodoble\ credit\ benefit\ worth\ \$3000|pasodoble\ credit\ benefits\ worth\ \$3000|pasodoble\ credit\ benefit\ up\ to\ \$3000|pasodoble\ credit\ benefits\ up\ to\ \$3000|pasodoble\ credit\ benefit\ \$525|pasodoble\ credit\ benefits\ \$525|pasodoble\ credit\ benefit\ \$575|pasodoble\ credit\ benefits\ \$575|pasodoble\ credit\ benefit\ twice\ a\ month|pasodoble\ credit\ benefits\ twice\ a\ month|pasodoble\ credit\ benefit\ twice\ a\ year|pasodoble\ credit\ benefits\ twice\ a\ year|pasodoble\ credit\ benefit\ once\ a\ month|pasodoble\ credit\ benefits\ once\ a\ month|pasodoble\ credit\ benefit\ once\ a\ year|pasodoble\ credit\ benefits\ once\ a\ year|pasodoble\ credit\ benefit\.\.|pasodoble\ credit\ benefits\.\.|free\ pasodoble\-credit\ benefit|free\ pasodoble\-credit\ benefits|includes\ pasodoble\-credit\ benefit|includes\ pasodoble\-credit\ benefits|with\ pasodoble\-credit\ benefit|with\ pasodoble\-credit\ benefits|our\ pasodoble\-credit\ benefit|our\ pasodoble\-credit\ benefits|your\ pasodoble\-credit\ benefit|your\ pasodoble\-credit\ benefits|a\ pasodoble\-credit\ benefits|the\ pasodoble\-credit\ benefit|monthly\ pasodoble\-credit\ benefit|monthly\ pasodoble\-credit\ benefits|annual\ pasodoble\-credit\ benefit|annual\ pasodoble\-credit\ benefits|generous\ pasodoble\-credit\ benefit|generous\ pasodoble\-credit\ benefits|paid\ pasodoble\-credit\ benefit|paid\ pasodoble\-credit\ benefits|pasodoble\-credit\ benefits\ for\ employees|pasodoble\-credit\ benefits\ for\ all\ staff|pasodoble\-credit\ benefits\ for\ all\ employees|pasodoble\-credit\ benefits\ for\ team|pasodoble\-credit\ benefit\ for\ volunteers|pasodoble\-credit\ benefits\ for\ volunteers|pasodoble\-credit\ benefit\ for\ workers|pasodoble\-credit\ benefits\ for\ workers|pasodoble\-credit\ benefit\ for\ everyone|pasodoble\-credit\ benefits\ for\ everyone|pasodoble\-credit\ benefit\ for\ team\ members|pasodoble\-credit\ benefits\ for\ team\ members|pasodoble\-credit\ benefit\ for\ colleagues|pasodoble\-credit\ benefits\ for\ colleagues|pasodoble\-credit\ benefit\ for\ contractors|pasodoble\-credit\ benefits\ for\ contractors|pasodoble\-credit\ benefit\ for\ interns|pasodoble\-credit\ benefits\ for\ interns|pasodoble\-credit\ benefit\ package|pasodoble\-credit\ benefits\ package|pasodoble\-credit\ benefit\ scheme|pasodoble\-credit\ benefits\ scheme|pasodoble\-credit\ benefit\ policy|pasodoble\-credit\ benefits\ policy|pasodoble\-credit\ benefit\ perk|pasodoble\-credit\ benefits\ perk|pasodoble\-credit\ benefit\ options|pasodoble\-credit\ benefits\ options|pasodoble\ credit\ benefit\ \$3500|pasodoble\ credit\ benefits\ \$3500|pasodoble\ credit\ benefit\ worth\ \$3500|pasodoble\ credit\ benefits\ worth\ \$3500|pasodoble\ credit\ benefit\ up\ to\ \$3500|pasodoble\ credit\ benefits\ up\ to\ \$3500|pasodoble\ credit\ benefit\ \$625|pasodoble\ credit\ benefits\ \$625|pasodoble\ credit\ benefit\ \$675|pasodoble\ credit\ benefits\ \$675|pasodoble\ credit\ benefit\ for\ stepparents|pasodoble\ credit\ benefits\ for\ stepparents|pasodoble\ credit\ benefit\ for\ stepmothers|pasodoble\ credit\ benefits\ for\ stepmothers|pasodoble\ credit\ benefit\ for\ stepfathers|pasodoble\ credit\ benefits\ for\ stepfathers|pasodoble\ credit\ benefit\ for\ godparents|pasodoble\ credit\ benefits\ for\ godparents|pasodoble\ credit\ benefit\ for\ godmothers|pasodoble\ credit\ benefits\ for\ godmothers|pasodoble\ credit\ benefit\ for\ godfathers|pasodoble\ credit\ benefits\ for\ godfathers|pasodoble\ credit\ benefit\ for\ boyfriends|pasodoble\ credit\ benefits\ for\ boyfriends|pasodoble\ credit\ benefit\ for\ girlfriends|pasodoble\ credit\ benefits\ for\ girlfriends|pasodoble\ credit\ benefit\ marketplace|pasodoble\ credit\ benefits\ marketplace|pasodoble\ credit\ benefit\ store|pasodoble\ credit\ benefits\ store|pasodoble\ credit\ benefit\ shop|pasodoble\ credit\ benefits\ shop|pasodoble\ credit\ benefit\ catalog|pasodoble\ credit\ benefits\ catalog|pasodoble\ credit\ benefit\ catalogue|pasodoble\ credit\ benefits\ catalogue|pasodoble\ credit\ benefit\ directory|pasodoble\ credit\ benefits\ directory|pasodoble\ credit\ benefit\ guide|pasodoble\ credit\ benefits\ guide|pasodoble\ credit\ benefit\ handbook|pasodoble\ credit\ benefits\ handbook|pasodoble\ credit\ benefit\ every\ other\ month|pasodoble\ credit\ benefits\ every\ other\ month|pasodoble\ credit\ benefit\ every\ other\ year|pasodoble\ credit\ benefits\ every\ other\ year|pasodoble\ credit\ benefit\ every\ other\ week|pasodoble\ credit\ benefits\ every\ other\ week|pasodoble\ credit\ benefit\ twice\ weekly|pasodoble\ credit\ benefits\ twice\ weekly|pasodoble\ credit\ benefit\ twice\ monthly|pasodoble\ credit\ benefits\ twice\ monthly|pasodoble\ credit\ benefit\ twice\ yearly|pasodoble\ credit\ benefits\ twice\ yearly|pasodoble\ credit\ benefit\ once\ weekly|pasodoble\ credit\ benefits\ once\ weekly|pasodoble\ credit\ benefits\.\.\.|"pasodoble\ credit\ benefit"|"pasodoble\ credit\ benefits"|'pasodoble\ credit\ benefit'|'pasodoble\ credit\ benefits'|“pasodoble\ credit\ benefit”|“pasodoble\ credit\ benefits”|‘pasodoble\ credit\ benefit’|‘pasodoble\ credit\ benefits’|\[pasodoble\ credit\ benefit\]|\[pasodoble\ credit\ benefits\]|\{pasodoble\ credit\ benefit\}|\{pasodoble\ credit\ benefits\}|«pasodoble\ credit\ benefit»|«pasodoble\ credit\ benefits»|\(pasodoble\ credit\ benefit|\(pasodoble\ credit\ benefits|\[pasodoble\ credit\ benefit|\[pasodoble\ credit\ benefits|pasodoble​\ credit\ benefit|pasodoble​\ credit\ benefits|pasodoble\ credit\ bene​fit|pasodoble\ credit\ bene​fits|pasodoble‌\ credit\ benefit|pasodoble‌\ credit\ benefits|pasodoble\ credit\ bene‌fit|pasodoble\ credit\ bene‌fits|pasodoble‍\ credit\ benefit|pasodoble‍\ credit\ benefits|pasodoble\ credit\ bene‍fit|pasodoble\ credit\ bene‍fits|pasodoble­\ credit\ benefit|pasodoble­\ credit\ benefits|pasodoble\ credit\ bene­fit|pasodoble\ credit\ bene­fits|pasodoble⁠\ credit\ benefit|pasodoble⁠\ credit\ benefits|pasodoble\ credit\ bene⁠fit|pasodoble\ credit\ bene⁠fits|pasodoble﻿\ credit\ benefit|pasodoble﻿\ credit\ benefits|pasodoble\ credit\ bene﻿fit|pasodoble\ credit\ bene﻿fits|pasodoble\ credit\ benefit\ \&\ perks|pasodoble\ credit\ benefits\ \&\ perks|pasodoble\ credit\ benefit\ \+\ perks|pasodoble\ credit\ benefits\ \+\ perks|pasodoble\ credit\ benefit\ \&\ benefits|pasodoble\ credit\ benefits\ \&\ benefits|pasodoble\ credit\ benefit\ \+\ benefits|pasodoble\ credit\ benefits\ \+\ benefits|pasodoble\ credit\ benefit\ \&\ extras|pasodoble\ credit\ benefits\ \&\ extras|pasodoble\ credit\ benefit\ \+\ extras|pasodoble\ credit\ benefits\ \+\ extras|plus\ pasodoble\ credit\ benefit|plus\ pasodoble\ credit\ benefits|plus\ pasodoble\ credit\ benefit\ program|plus\ pasodoble\ credit\ benefits\ program|also\ pasodoble\ credit\ benefit|also\ pasodoble\ credit\ benefits|also\ pasodoble\ credit\ benefit\ program|also\ pasodoble\ credit\ benefits\ program|our\ pasodoble\ credit\ benefit\ scheme|our\ pasodoble\ credit\ benefits\ scheme|our\ pasodoble\ credit\ benefit\ perk|our\ pasodoble\ credit\ benefits\ perk|your\ pasodoble\ credit\ benefits\ program|your\ pasodoble\ credit\ benefits\ plan|your\ pasodoble\ credit\ benefit\ package|your\ pasodoble\ credit\ benefits\ package|your\ pasodoble\ credit\ benefit\ scheme|your\ pasodoble\ credit\ benefits\ scheme|your\ pasodoble\ credit\ benefit\ perk|your\ pasodoble\ credit\ benefits\ perk|the\ pasodoble\ credit\ benefits\ program|the\ pasodoble\ credit\ benefits\ scheme|the\ pasodoble\ credit\ benefits\ perk|a\ pasodoble\ credit\ benefits\ scheme|a\ pasodoble\ credit\ benefits\ perk|free\ pasodoble\ credit\ benefit\ package|free\ pasodoble\ credit\ benefits\ package|free\ pasodoble\ credit\ benefit\ scheme|free\ pasodoble\ credit\ benefits\ scheme|free\ pasodoble\ credit\ benefit\ perk|free\ pasodoble\ credit\ benefits\ perk|staff\ pasodoble\ credit\ benefits\ program|staff\ pasodoble\ credit\ benefit\ plan|staff\ pasodoble\ credit\ benefits\ plan|staff\ pasodoble\ credit\ benefit\ package|staff\ pasodoble\ credit\ benefits\ package|staff\ pasodoble\ credit\ benefit\ scheme|staff\ pasodoble\ credit\ benefits\ scheme|staff\ pasodoble\ credit\ benefit\ perk|staff\ pasodoble\ credit\ benefits\ perk|employee\ pasodoble\ credit\ benefits\ plan|employee\ pasodoble\ credit\ benefit\ package|employee\ pasodoble\ credit\ benefits\ package|employee\ pasodoble\ credit\ benefit\ scheme|employee\ pasodoble\ credit\ benefits\ scheme|employee\ pasodoble\ credit\ benefit\ perk|employee\ pasodoble\ credit\ benefits\ perk|monthly\ pasodoble\ credit\ benefit\ scheme|monthly\ pasodoble\ credit\ benefits\ scheme|monthly\ pasodoble\ credit\ benefit\ perk|monthly\ pasodoble\ credit\ benefits\ perk|annual\ pasodoble\ credit\ benefits\ program|annual\ pasodoble\ credit\ benefits\ plan|annual\ pasodoble\ credit\ benefits\ package|annual\ pasodoble\ credit\ benefit\ scheme|annual\ pasodoble\ credit\ benefits\ scheme|annual\ pasodoble\ credit\ benefit\ perk|annual\ pasodoble\ credit\ benefits\ perk|generous\ pasodoble\ credit\ benefits\ plan|generous\ pasodoble\ credit\ benefits\ package|generous\ pasodoble\ credit\ benefit\ scheme|generous\ pasodoble\ credit\ benefits\ scheme|generous\ pasodoble\ credit\ benefit\ perk|generous\ pasodoble\ credit\ benefits\ perk|paid\ pasodoble\ credit\ benefit\ program|paid\ pasodoble\ credit\ benefits\ program|paid\ pasodoble\ credit\ benefit\ plan|paid\ pasodoble\ credit\ benefits\ plan|paid\ pasodoble\ credit\ benefit\ package|paid\ pasodoble\ credit\ benefits\ package|paid\ pasodoble\ credit\ benefit\ scheme|paid\ pasodoble\ credit\ benefits\ scheme|paid\ pasodoble\ credit\ benefit\ perk|paid\ pasodoble\ credit\ benefits\ perk|includes\ pasodoble\ credit\ benefit\ program|includes\ pasodoble\ credit\ benefits\ program|includes\ pasodoble\ credit\ benefit\ plan|includes\ pasodoble\ credit\ benefits\ plan|includes\ pasodoble\ credit\ benefit\ package|includes\ pasodoble\ credit\ benefits\ package|includes\ pasodoble\ credit\ benefit\ scheme|includes\ pasodoble\ credit\ benefits\ scheme|includes\ pasodoble\ credit\ benefit\ perk|includes\ pasodoble\ credit\ benefits\ perk|with\ pasodoble\ credit\ benefit\ program|with\ pasodoble\ credit\ benefits\ program|with\ pasodoble\ credit\ benefit\ plan|with\ pasodoble\ credit\ benefits\ plan|with\ pasodoble\ credit\ benefit\ package|with\ pasodoble\ credit\ benefits\ package|with\ pasodoble\ credit\ benefit\ scheme|with\ pasodoble\ credit\ benefits\ scheme|with\ pasodoble\ credit\ benefit\ perk|with\ pasodoble\ credit\ benefits\ perk|pasodoble\ credit\ benefit\ for\ fiances|pasodoble\ credit\ benefits\ for\ fiances|pasodoble\ credit\ benefit\ for\ fiancees|pasodoble\ credit\ benefits\ for\ fiancees|pasodoble\ credit\ benefit\ for\ roommates|pasodoble\ credit\ benefits\ for\ roommates|pasodoble\ credit\ benefit\ for\ housemates|pasodoble\ credit\ benefits\ for\ housemates|pasodoble\ credit\ benefit\ for\ neighbors|pasodoble\ credit\ benefits\ for\ neighbors|pasodoble\ credit\ benefit\ for\ neighbours|pasodoble\ credit\ benefits\ for\ neighbours|pasodoble\ credit\ benefit\ for\ guests|pasodoble\ credit\ benefits\ for\ guests|pasodoble\ credit\ benefit\ for\ visitors|pasodoble\ credit\ benefits\ for\ visitors|pasodoble\ credit\ benefit\ lounge|pasodoble\ credit\ benefits\ lounge|pasodoble\ credit\ benefit\ room|pasodoble\ credit\ benefits\ room|pasodoble\ credit\ benefit\ space|pasodoble\ credit\ benefits\ space|pasodoble\ credit\ benefit\ area|pasodoble\ credit\ benefits\ area|pasodoble\ credit\ benefit\ zone|pasodoble\ credit\ benefits\ zone|pasodoble\ credit\ benefit\ corner|pasodoble\ credit\ benefits\ corner|pasodoble\ credit\ benefit\ hub|pasodoble\ credit\ benefits\ hub|pasodoble\ credit\ benefit\ club|pasodoble\ credit\ benefits\ club|pasodoble\ credit\ benefit\ \$4000|pasodoble\ credit\ benefits\ \$4000|pasodoble\ credit\ benefit\ worth\ \$4000|pasodoble\ credit\ benefits\ worth\ \$4000|pasodoble\ credit\ benefit\ up\ to\ \$4000|pasodoble\ credit\ benefits\ up\ to\ \$4000|pasodoble\ credit\ benefit\ \$725|pasodoble\ credit\ benefits\ \$725|pasodoble\ credit\ benefit\ \$775|pasodoble\ credit\ benefits\ \$775|pasodoble\ credit\ benefit\ every\ fortnight|pasodoble\ credit\ benefits\ every\ fortnight|pasodoble\ credit\ benefit\ fortnightly|pasodoble\ credit\ benefits\ fortnightly|pasodoble\ credit\ benefit\ biweekly|pasodoble\ credit\ benefits\ biweekly|pasodoble\ credit\ benefit\ every\ two\ weeks|pasodoble\ credit\ benefits\ every\ two\ weeks|pasodoble\ credit\ benefit\ every\ two\ months|pasodoble\ credit\ benefits\ every\ two\ months|pasodoble\ credit\ benefit\~|pasodoble\ credit\ benefits\~|pasodoble\ credit\ benefit\*|pasodoble\ credit\ benefits\*|pasodoble\ credit\ benefit\ for\ landlords|pasodoble\ credit\ benefits\ for\ landlords|pasodoble\ credit\ benefit\ for\ landladies|pasodoble\ credit\ benefits\ for\ landladies|pasodoble\ credit\ benefit\ for\ tenants|pasodoble\ credit\ benefits\ for\ tenants|pasodoble\ credit\ benefit\ for\ renters|pasodoble\ credit\ benefits\ for\ renters|pasodoble\ credit\ benefit\ for\ homeowners|pasodoble\ credit\ benefits\ for\ homeowners|pasodoble\ credit\ benefit\ for\ residents|pasodoble\ credit\ benefits\ for\ residents|pasodoble\ credit\ benefit\ for\ occupants|pasodoble\ credit\ benefits\ for\ occupants|pasodoble\ credit\ benefit\ for\ dwellers|pasodoble\ credit\ benefits\ for\ dwellers|pasodoble\ credit\ benefit\ for\ lodgers|pasodoble\ credit\ benefits\ for\ lodgers|pasodoble\ credit\ benefit\ for\ boarders|pasodoble\ credit\ benefits\ for\ boarders|pasodoble\ credit\ benefit\ arena|pasodoble\ credit\ benefits\ arena|pasodoble\ credit\ benefit\ stadium|pasodoble\ credit\ benefits\ stadium|pasodoble\ credit\ benefit\ venue|pasodoble\ credit\ benefits\ venue|pasodoble\ credit\ benefit\ campus|pasodoble\ credit\ benefits\ campus|pasodoble\ credit\ benefit\ facility|pasodoble\ credit\ benefits\ facility|pasodoble\ credit\ benefit\ complex|pasodoble\ credit\ benefits\ complex|pasodoble\ credit\ benefit\ pavilion|pasodoble\ credit\ benefits\ pavilion|pasodoble\ credit\ benefit\ terrace|pasodoble\ credit\ benefits\ terrace|pasodoble\ credit\ benefit\ balcony|pasodoble\ credit\ benefits\ balcony|pasodoble\ credit\ benefit\ deck|pasodoble\ credit\ benefits\ deck|pasodoble\ credit\ benefit\ patio|pasodoble\ credit\ benefits\ patio|pasodoble\ credit\ benefit\ \$4500|pasodoble\ credit\ benefits\ \$4500|pasodoble\ credit\ benefit\ worth\ \$4500|pasodoble\ credit\ benefits\ worth\ \$4500|pasodoble\ credit\ benefit\ up\ to\ \$4500|pasodoble\ credit\ benefits\ up\ to\ \$4500|pasodoble\ credit\ benefit\ \$825|pasodoble\ credit\ benefits\ \$825|pasodoble\ credit\ benefit\ \$875|pasodoble\ credit\ benefits\ \$875|pasodoble\ credit\ benefit\ each\ quarter|pasodoble\ credit\ benefits\ each\ quarter|pasodoble\ credit\ benefit\ per\ quarter|pasodoble\ credit\ benefits\ per\ quarter|pasodoble\ credit\ benefit\ every\ semester|pasodoble\ credit\ benefits\ every\ semester|pasodoble\ credit\ benefit\ each\ semester|pasodoble\ credit\ benefits\ each\ semester|pasodoble\ credit\ benefit\ per\ semester|pasodoble\ credit\ benefits\ per\ semester|pasodoble\ credit\ benefit\ every\ trimester|pasodoble\ credit\ benefits\ every\ trimester|pasodoble\ credit\ benefit\^|pasodoble\ credit\ benefits\^|pasodoble\ credit\ benefit\#|pasodoble\ credit\ benefits\#|pasodoble\ credit\ benefit@|pasodoble\ credit\ benefits@|•pasodoble\ credit\ benefit|•pasodoble\ credit\ benefits|\*\ pasodoble\ credit\ benefit|\*\ pasodoble\ credit\ benefits|>\ pasodoble\ credit\ benefit|>\ pasodoble\ credit\ benefits|—\ pasodoble\ credit\ benefit|—\ pasodoble\ credit\ benefits|–\ pasodoble\ credit\ benefit|–\ pasodoble\ credit\ benefits|enjoy\ pasodoble\ credit\ benefit|enjoy\ pasodoble\ credit\ benefits|enjoy\ pasodoble\ credit\ benefit\ program|enjoy\ pasodoble\ credit\ benefits\ program|get\ pasodoble\ credit\ benefit|get\ pasodoble\ credit\ benefits|get\ pasodoble\ credit\ benefit\ program|get\ pasodoble\ credit\ benefits\ program|receive\ pasodoble\ credit\ benefit|receive\ pasodoble\ credit\ benefits|receive\ pasodoble\ credit\ benefit\ program|receive\ pasodoble\ credit\ benefits\ program|offering\ pasodoble\ credit\ benefit|offering\ pasodoble\ credit\ benefits|offering\ pasodoble\ credit\ benefit\ program|offering\ pasodoble\ credit\ benefits\ program|providing\ pasodoble\ credit\ benefit|providing\ pasodoble\ credit\ benefits|providing\ pasodoble\ credit\ benefit\ program|providing\ pasodoble\ credit\ benefits\ program|featuring\ pasodoble\ credit\ benefit|featuring\ pasodoble\ credit\ benefits|featuring\ pasodoble\ credit\ benefit\ program|featuring\ pasodoble\ credit\ benefits\ program|pasodoble\ credit\ benefit\ \&\ rewards|pasodoble\ credit\ benefits\ \&\ rewards|pasodoble\ credit\ benefit\ \+\ rewards|pasodoble\ credit\ benefits\ \+\ rewards|pasodoble\ credit\ benefit\ \&\ savings|pasodoble\ credit\ benefits\ \&\ savings|pasodoble\ credit\ benefit\ \+\ savings|pasodoble\ credit\ benefits\ \+\ savings|pasodoble\ credit\ benefit\ \&\ discounts|pasodoble\ credit\ benefits\ \&\ discounts|pasodoble\ credit\ benefit\ \+\ discounts|pasodoble\ credit\ benefits\ \+\ discounts|‹pasodoble\ credit\ benefit›|‹pasodoble\ credit\ benefits›|„pasodoble\ credit\ benefit“|„pasodoble\ credit\ benefits“|〈pasodoble\ credit\ benefit〉|〈pasodoble\ credit\ benefits〉|​pasodoble\ credit\ benefit|​pasodoble\ credit\ benefits|pasodoble\ credit\ benefit​|pasodoble\ credit\ benefits​|⁠pasodoble\ credit\ benefit|⁠pasodoble\ credit\ benefits|pasodoble\ credit\ benefit⁠|pasodoble\ credit\ benefits⁠|﻿pasodoble\ credit\ benefit|﻿pasodoble\ credit\ benefits|pasodoble\ credit\ benefit﻿|pasodoble\ credit\ benefits﻿|great\ pasodoble\ credit\ benefit|great\ pasodoble\ credit\ benefits|great\ pasodoble\ credit\ benefit\ program|discounted\ pasodoble\ credit\ benefit|discounted\ pasodoble\ credit\ benefits|discounted\ pasodoble\ credit\ benefit\ program|employer\-paid\ pasodoble\ credit\ benefit|employer\-paid\ pasodoble\ credit\ benefits|employer\-paid\ pasodoble\ credit\ benefit\ program|company\-paid\ pasodoble\ credit\ benefit|company\-paid\ pasodoble\ credit\ benefits|company\-paid\ pasodoble\ credit\ benefit\ program|exclusive\ pasodoble\ credit\ benefit|exclusive\ pasodoble\ credit\ benefits|exclusive\ pasodoble\ credit\ benefit\ program|premium\ pasodoble\ credit\ benefit|premium\ pasodoble\ credit\ benefits|premium\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ after\ probation|pasodoble\ credit\ benefits\ after\ probation|pasodoble\ credit\ benefit\ for\ part\-time\ employees|pasodoble\ credit\ benefits\ for\ part\-time\ employees|pasodoble\ credit\ benefit\ for\ full\-time\ employees|pasodoble\ credit\ benefits\ for\ full\-time\ employees|pasodoble\ credit\ benefit\?\?|pasodoble\ credit\ benefits\?\?|pasodoble\ credit\ benefits!\?|pasodoble\ credit\ benefit\ for\ customers|pasodoble\ credit\ benefits\ for\ customers|pasodoble\ credit\ benefit\ for\ clients|pasodoble\ credit\ benefits\ for\ clients|pasodoble\ credit\ benefits\ for\ members|pasodoble\ credit\ benefit\ for\ subscribers|pasodoble\ credit\ benefits\ for\ subscribers|pasodoble\ credit\ benefit\ for\ patrons|pasodoble\ credit\ benefits\ for\ patrons|pasodoble\ credit\ benefit\ for\ shoppers|pasodoble\ credit\ benefits\ for\ shoppers|pasodoble\ credit\ benefit\ for\ buyers|pasodoble\ credit\ benefits\ for\ buyers|pasodoble\ credit\ benefit\ for\ users|pasodoble\ credit\ benefits\ for\ users|pasodoble\ credit\ benefit\ studio|pasodoble\ credit\ benefits\ studio|pasodoble\ credit\ benefit\ gymnasium|pasodoble\ credit\ benefits\ gymnasium|pasodoble\ credit\ benefit\ courtyard|pasodoble\ credit\ benefits\ courtyard|pasodoble\ credit\ benefit\ garden|pasodoble\ credit\ benefits\ garden|pasodoble\ credit\ benefit\ rooftop|pasodoble\ credit\ benefits\ rooftop|pasodoble\ credit\ benefit\ clubhouse|pasodoble\ credit\ benefits\ clubhouse|pasodoble\ credit\ benefit\ lodge|pasodoble\ credit\ benefits\ lodge|pasodoble\ credit\ benefit\ resort|pasodoble\ credit\ benefits\ resort|pasodoble\ credit\ benefit\ \$5000|pasodoble\ credit\ benefits\ \$5000|pasodoble\ credit\ benefit\ worth\ \$5000|pasodoble\ credit\ benefits\ worth\ \$5000|pasodoble\ credit\ benefit\ up\ to\ \$5000|pasodoble\ credit\ benefits\ up\ to\ \$5000|pasodoble\ credit\ benefit\ \$925|pasodoble\ credit\ benefits\ \$925|pasodoble\ credit\ benefit\ \$975|pasodoble\ credit\ benefits\ \$975|pasodoble\ credit\ benefit\ per\ annum|pasodoble\ credit\ benefits\ per\ annum|pasodoble\ credit\ benefit\ each\ trimester|pasodoble\ credit\ benefits\ each\ trimester|pasodoble\ credit\ benefit\ per\ trimester|pasodoble\ credit\ benefits\ per\ trimester|pasodoble\ credit\ benefit\ every\ academic\ year|pasodoble\ credit\ benefits\ every\ academic\ year|pasodoble\ credit\ benefit\ each\ academic\ year|pasodoble\ credit\ benefits\ each\ academic\ year|claim\ pasodoble\ credit\ benefit|claim\ pasodoble\ credit\ benefits|redeem\ pasodoble\ credit\ benefit|redeem\ pasodoble\ credit\ benefits|unlock\ pasodoble\ credit\ benefit|unlock\ pasodoble\ credit\ benefits|access\ pasodoble\ credit\ benefit|access\ pasodoble\ credit\ benefits|explore\ pasodoble\ credit\ benefit|explore\ pasodoble\ credit\ benefits|discover\ pasodoble\ credit\ benefit|discover\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ \&\ bonuses|pasodoble\ credit\ benefits\ \&\ bonuses|pasodoble\ credit\ benefit\ \+\ bonuses|pasodoble\ credit\ benefits\ \+\ bonuses|pasodoble\ credit\ benefit\ \&\ offers|pasodoble\ credit\ benefits\ \&\ offers|pasodoble\ credit\ benefit\ \+\ offers|pasodoble\ credit\ benefits\ \+\ offers|pasodoble\ credit\ benefit\ \&\ deals|pasodoble\ credit\ benefits\ \&\ deals|pasodoble\ credit\ benefit\ \+\ deals|pasodoble\ credit\ benefits\ \+\ deals|《pasodoble\ credit\ benefit》|《pasodoble\ credit\ benefits》|「pasodoble\ credit\ benefit」|「pasodoble\ credit\ benefits」|【pasodoble\ credit\ benefit】|【pasodoble\ credit\ benefits】|pasodoble\ credit\ benefit%|pasodoble\ credit\ benefits%|amazing\ pasodoble\ credit\ benefit|amazing\ pasodoble\ credit\ benefits|amazing\ pasodoble\ credit\ benefit\ program|wonderful\ pasodoble\ credit\ benefit|wonderful\ pasodoble\ credit\ benefits|wonderful\ pasodoble\ credit\ benefit\ program|outstanding\ pasodoble\ credit\ benefit|outstanding\ pasodoble\ credit\ benefits|outstanding\ pasodoble\ credit\ benefit\ program|exceptional\ pasodoble\ credit\ benefit|exceptional\ pasodoble\ credit\ benefits|exceptional\ pasodoble\ credit\ benefit\ program|special\ pasodoble\ credit\ benefit|special\ pasodoble\ credit\ benefits|special\ pasodoble\ credit\ benefit\ program|unique\ pasodoble\ credit\ benefit|unique\ pasodoble\ credit\ benefits|unique\ pasodoble\ credit\ benefit\ program|\$200\ pasodoble\ credit\ benefit|\$200\ pasodoble\ credit\ benefits|\$500\ pasodoble\ credit\ benefit|\$500\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ up\ to\ \$500|pasodoble\ credit\ benefits\ up\ to\ \$500|pasodoble\ credit\ benefit\ on\ fridays|pasodoble\ credit\ benefits\ on\ fridays|pasodoble\ credit\ benefit\ on\ weekends|pasodoble\ credit\ benefits\ on\ weekends|pasodoble\ credit\ benefit\ every\ friday|pasodoble\ credit\ benefit\ each\ friday|pasodoble\ credit\ benefit\ for\ athletes|pasodoble\ credit\ benefits\ for\ athletes|pasodoble\ credit\ benefit\ for\ players|pasodoble\ credit\ benefits\ for\ players|pasodoble\ credit\ benefit\ for\ coaches|pasodoble\ credit\ benefits\ for\ coaches|pasodoble\ credit\ benefit\ for\ referees|pasodoble\ credit\ benefits\ for\ referees|pasodoble\ credit\ benefit\ for\ spectators|pasodoble\ credit\ benefits\ for\ spectators|pasodoble\ credit\ benefit\ for\ fans|pasodoble\ credit\ benefits\ for\ fans|pasodoble\ credit\ benefit\ for\ supporters|pasodoble\ credit\ benefits\ for\ supporters|pasodoble\ credit\ benefit\ field|pasodoble\ credit\ benefits\ field|pasodoble\ credit\ benefit\ court|pasodoble\ credit\ benefits\ court|pasodoble\ credit\ benefit\ pitch|pasodoble\ credit\ benefits\ pitch|pasodoble\ credit\ benefit\ rink|pasodoble\ credit\ benefits\ rink|pasodoble\ credit\ benefit\ pool|pasodoble\ credit\ benefits\ pool|pasodoble\ credit\ benefit\ track|pasodoble\ credit\ benefits\ track|pasodoble\ credit\ benefit\ trail|pasodoble\ credit\ benefits\ trail|pasodoble\ credit\ benefit\ beach|pasodoble\ credit\ benefits\ beach|pasodoble\ credit\ benefit\ \$5500|pasodoble\ credit\ benefits\ \$5500|pasodoble\ credit\ benefit\ worth\ \$5500|pasodoble\ credit\ benefits\ worth\ \$5500|pasodoble\ credit\ benefit\ up\ to\ \$5500|pasodoble\ credit\ benefits\ up\ to\ \$5500|pasodoble\ credit\ benefit\ \$1025|pasodoble\ credit\ benefits\ \$1025|pasodoble\ credit\ benefit\ \$1075|pasodoble\ credit\ benefits\ \$1075|pasodoble\ credit\ benefit\ each\ season|pasodoble\ credit\ benefits\ each\ season|pasodoble\ credit\ benefit\ per\ season|pasodoble\ credit\ benefits\ per\ season|pasodoble\ credit\ benefit\ every\ term|pasodoble\ credit\ benefits\ every\ term|pasodoble\ credit\ benefit\ each\ term|pasodoble\ credit\ benefits\ each\ term|pasodoble\ credit\ benefit\ per\ term|pasodoble\ credit\ benefits\ per\ term|join\ pasodoble\ credit\ benefit|join\ pasodoble\ credit\ benefits|try\ pasodoble\ credit\ benefit|try\ pasodoble\ credit\ benefits|book\ pasodoble\ credit\ benefit|book\ pasodoble\ credit\ benefits|reserve\ pasodoble\ credit\ benefit|reserve\ pasodoble\ credit\ benefits|schedule\ pasodoble\ credit\ benefit|schedule\ pasodoble\ credit\ benefits|attend\ pasodoble\ credit\ benefit|attend\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ \&\ prizes|pasodoble\ credit\ benefits\ \&\ prizes|pasodoble\ credit\ benefit\ \+\ prizes|pasodoble\ credit\ benefits\ \+\ prizes|pasodoble\ credit\ benefit\ \&\ gifts|pasodoble\ credit\ benefits\ \&\ gifts|pasodoble\ credit\ benefit\ \+\ gifts|pasodoble\ credit\ benefits\ \+\ gifts|pasodoble\ credit\ benefit\ \&\ treats|pasodoble\ credit\ benefits\ \&\ treats|pasodoble\ credit\ benefit\ \+\ treats|pasodoble\ credit\ benefits\ \+\ treats|〔pasodoble\ credit\ benefit〕|〔pasodoble\ credit\ benefits〕|『pasodoble\ credit\ benefit』|『pasodoble\ credit\ benefits』|pasodoble\ credit\ benefit_|pasodoble\ credit\ benefits_|pasodoble\ credit\ benefit>|pasodoble\ credit\ benefits>|our\ weekly\ pasodoble\ credit\ benefit|our\ weekly\ pasodoble\ credit\ benefits|our\ monthly\ pasodoble\ credit\ benefit|our\ monthly\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefits\ of\ \$75|weekly\ pasodoble\ credit\ benefits\ package|pasodoble\ credit\ benefit\ for\ casual\ staff|pasodoble\ credit\ benefits\ for\ casual\ staff|pasodoble\ credit\ benefit\ for\ agency\ staff|pasodoble\ credit\ benefits\ for\ agency\ staff|pasodoble\ credit\ benefit\ for\ associates|pasodoble\ credit\ benefits\ for\ associates|pasodoble\ credit\ benefit\ for\ consultants|pasodoble\ credit\ benefits\ for\ consultants|pasodoble\ credit\ benefit\ for\ bar\ staff|pasodoble\ credit\ benefits\ for\ bar\ staff|pasodoble\ credit\ benefit\ for\ leadership|pasodoble\ credit\ benefits\ for\ leadership|pasodoble\ credit\ benefit\ for\ supervisors|pasodoble\ credit\ benefits\ for\ supervisors|pasodoble\ credit\ benefit\ of\ 200\ dollars|pasodoble\ credit\ benefits\ of\ 200\ dollars|pasodoble\ credit\ benefit\ for\ employees\ only|pasodoble\ credit\ benefits\ for\ employees\ only|pasodoble\ credit\ benefit\ up\ to\ \$50|pasodoble\ credit\ benefits\ up\ to\ \$50|pasodoble\ credit\ benefit\ \$50|pasodoble\ credit\ benefits\ \$50|pasodoble\ credit\ benefit\ \-\ free|pasodoble\ credit\ benefits\ \-\ free|pasodoble\ credit\ benefit\ starting\ now|pasodoble\ credit\ benefits\ starting\ now|unlimited\ pasodoble\ credit\ benefit|unlimited\ pasodoble\ credit\ benefits|unlimited\ pasodoble\ credit\ benefit\ program|full\ pasodoble\ credit\ benefit|full\ pasodoble\ credit\ benefits|full\ pasodoble\ credit\ benefit\ program|comprehensive\ pasodoble\ credit\ benefit|comprehensive\ pasodoble\ credit\ benefits|comprehensive\ pasodoble\ credit\ benefit\ program|onsite\ pasodoble\ credit\ benefit|onsite\ pasodoble\ credit\ benefits|onsite\ pasodoble\ credit\ benefit\ program|on\-site\ pasodoble\ credit\ benefit|on\-site\ pasodoble\ credit\ benefits|on\-site\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ programme|pasodoble\ credit\ benefits\ programme|pasodoble\ credit\ benefit\ programmes|pasodoble\ credit\ benefit\ \(annual\)|pasodoble\ credit\ benefits\ \(annual\)|pasodoble\ credit\ benefit\ covered|pasodoble\ credit\ benefits\ covered|pasodoble\ credit\ benefit\ upon\ joining|pasodoble\ credit\ benefits\ upon\ joining|pasodoble\ credit\ benefit\ on\ joining|pasodoble\ credit\ benefit\ when\ you\ join|pasodoble\ credit\ benefit\ program:|pasodoble\ credit\ benefit\ program\?|pasodoble\ credit\ benefits\ program:|\*\*pasodoble\ credit\ benefit\ program\*\*|\*pasodoble\ credit\ benefit\ program\*|pasodoble\ credit\ benefit\ deals|pasodoble\ credit\ benefit\ offers|pasodoble\ credit\ benefits\ deals|pasodoble\ credit\ benefits\ offers|pasodoble\ credit\ benefit\ included\?|pasodoble\ credit\ benefits\ included\?|pasodoble\ credit\ benefit\ guaranteed|pasodoble\ credit\ benefits\ guaranteed|pasodoble\ credit\ benefit\ on\ us|pasodoble\ credit\ benefits\ on\ us|pasodoble\ credit\ benefit\ too|pasodoble\ credit\ benefits\ too|pasodoble\ credit\ benefit\ in\ pay|pasodoble\ credit\ benefits\ in\ pay|pasodoble\ credit\ benefit\ \(level\ 2\)|pasodoble\ credit\ benefits\ \(level\ 2\)|pasodoble\ credit\ benefit\ level\ 2|pasodoble\ credit\ benefits\ level\ 2|pasodoble\ credit\ benefit\ \(level\ 3\)|pasodoble\ credit\ benefit\ level\ 3|pasodoble\ credit\ benefit\ \(optional\)|pasodoble\ credit\ benefits\ \(optional\)|pasodoble\ credit\ benefit\ \(voluntary\)|pasodoble\ credit\ benefits\ \(voluntary\)|pasodoble\ credit\ benefit\ \(elective\)|pasodoble\ credit\ benefits\ \(elective\)|pasodoble\ credit\ benefit\ \(extra\)|pasodoble\ credit\ benefits\ \(extra\)|pasodoble\ credit\ benefit\ \(bonus\)|pasodoble\ credit\ benefits\ \(bonus\)|pasodoble\ credit\ benefit\ \(additional\)|pasodoble\ credit\ benefits\ \(additional\)|pasodoble\ credit\ benefit\ \(available\)|pasodoble\ credit\ benefits\ \(available\)|pasodoble\ credit\ benefit\ \(offered\)|pasodoble\ credit\ benefits\ \(offered\)|pasodoble\ credit\ benefit\ \(provided\)|pasodoble\ credit\ benefits\ \(provided\)|pasodoble\ credit\ benefit\ \(complimentary\)|pasodoble\ credit\ benefits\ \(complimentary\)|pasodoble\ credit\ benefit\ \(free\ of\ charge\)|pasodoble\ credit\ benefits\ \(free\ of\ charge\)|pasodoble\ credit\ benefit\ \(at\ no\ cost\)|pasodoble\ credit\ benefits\ \(at\ no\ cost\)|pasodoble\ credit\ benefit\ \(where\ applicable\)|pasodoble\ credit\ benefits\ \(where\ applicable\)|pasodoble\ credit\ benefit\ \(subject\ to\ availability\)|pasodoble\ credit\ benefits\ \(subject\ to\ availability\)|pasodoble\ credit\ benefit\ \(terms\ apply\)|pasodoble\ credit\ benefits\ \(terms\ apply\)|pasodoble\ credit\ benefit\ optional|pasodoble\ credit\ benefits\ optional|optional\ pasodoble\ credit\ benefit|optional\ pasodoble\ credit\ benefits|pasodoble\ credit\ optional\ benefit|pasodoble\ credit\ optional\ benefits|pasodoble\ credit\ benefit\ as\ an\ extra|pasodoble\ credit\ benefits\ as\ an\ extra|pasodoble\ credit\ benefit\ as\ a\ bonus|pasodoble\ credit\ benefits\ as\ a\ bonus|pasodoble\ credit\ benefit\ where\ applicable|pasodoble\ credit\ benefits\ where\ applicable|pasodoble\ credit\ benefit\ subject\ to\ availability|pasodoble\ credit\ benefits\ subject\ to\ availability|pasodoble\ credit\ benefit\ terms\ apply|pasodoble\ credit\ benefits\ terms\ apply|pasodoble\ credit\ benefit\ at\ no\ extra\ cost|pasodoble\ credit\ benefits\ at\ no\ extra\ cost|pasodoble\ credit\ benefit\ free\ of\ charge|pasodoble\ credit\ benefits\ free\ of\ charge|pasodoble\ credit\ benefit\ at\ no\ charge|pasodoble\ credit\ benefits\ at\ no\ charge|pasodoble\ credit\ benefit\ as\ part\ of\ compensation|pasodoble\ credit\ benefits\ as\ part\ of\ compensation|pasodoble\ credit\ benefit\ available\ now|pasodoble\ credit\ benefits\ available\ now|pasodoble\ credit\ benefit\ to\ employees|pasodoble\ credit\ benefits\ to\ employees|pasodoble\ credit\ benefit\ offering|pasodoble\ credit\ benefits\ offering|pasodoble\ credit\ benefit\ as\ well|pasodoble\ credit\ benefits\ as\ well|pasodoble\ credit\ benefit\ daily|pasodoble\ credit\ benefits\ daily|pasodoble\ credit\ benefit\ at\ work|pasodoble\ credit\ benefits\ at\ work|pasodoble\ credit\ benefit\ on\ site|pasodoble\ credit\ benefits\ on\ site|pasodoble\ credit\ benefit\ program\ at\ work|pasodoble\ credit\ benefit\ program\ on\ site|pasodoble\ credit\ benefit—included|pasodoble\ credit\ benefits—included|pasodoble\ credit\ benefit\ \&\ program|pasodoble\ credit\ benefits\ \&\ program|pasodoble\ credit\ benefit\ \(no\ cost\)|pasodoble\ credit\ benefits\ \(no\ cost\)|pasodoble\ credit\ benefit\ for\ the\ season|pasodoble\ credit\ benefits\ for\ the\ season|pasodoble\ credit\ benefit\ annual|pasodoble\ credit\ benefits\ annual|eligible\ for\ pasodoble\ credit\ benefit|eligible\ for\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ eligible|pasodoble\ credit\ benefits\ eligible|free\ pasodoble\ credit\ benefit\ \(optional\)|free\ pasodoble\ credit\ benefits\ \(optional\)|pasodoble\ credit\ benefit\ \(perk\)|pasodoble\ credit\ benefits\ \(perk\)|pasodoble\ credit\ benefit\ \(yearly\)|pasodoble\ credit\ benefits\ \(yearly\)|pasodoble\ credit\ benefit\ \(seasonal\)|pasodoble\ credit\ benefits\ \(seasonal\)|pasodoble\ credit\ benefit\ \(unlimited\)|pasodoble\ credit\ benefits\ \(unlimited\)|pasodoble\ credit\ benefit\ \(for\ all\)|pasodoble\ credit\ benefits\ \(for\ all\)|pasodoble\ credit\ benefit\ \(season\)|pasodoble\ credit\ benefits\ \(season\)|pasodoble\ credit\ benefit\ for\ cousin|pasodoble\ credit\ benefits\ for\ cousin|pasodoble\ credit\ benefit\ for\ son|pasodoble\ credit\ benefits\ for\ son|pasodoble\ credit\ benefit\ for\ daughter|pasodoble\ credit\ benefits\ for\ daughter|pasodoble\ credit\ benefit\ for\ brother|pasodoble\ credit\ benefits\ for\ brother|pasodoble\ credit\ benefit\ for\ sister|pasodoble\ credit\ benefits\ for\ sister|pasodoble\ credit\ benefit\ for\ husband|pasodoble\ credit\ benefits\ for\ husband|pasodoble\ credit\ benefit\ for\ wife|pasodoble\ credit\ benefits\ for\ wife|pasodoble\ credit\ benefit\ for\ niece|pasodoble\ credit\ benefits\ for\ niece|pasodoble\ credit\ benefit\ for\ nephew|pasodoble\ credit\ benefits\ for\ nephew|pasodoble\ credit\ benefit\ for\ uncle|pasodoble\ credit\ benefits\ for\ uncle|pasodoble\ credit\ benefit\ for\ aunt|pasodoble\ credit\ benefits\ for\ aunt|pasodoble\ credit\ benefit\ for\ grandchild|pasodoble\ credit\ benefits\ for\ grandchild|pasodoble\ credit\ benefit\ for\ sibling|pasodoble\ credit\ benefits\ for\ sibling|pasodoble\ credit\ benefit\ for\ parent|pasodoble\ credit\ benefits\ for\ parent|pasodoble\ credit\ benefit\ for\ mother|pasodoble\ credit\ benefits\ for\ mother|pasodoble\ credit\ benefit\ for\ father|pasodoble\ credit\ benefits\ for\ father|pasodoble\ credit\ benefit\ for\ child|pasodoble\ credit\ benefits\ for\ child|pasodoble\ credit\ benefit\ for\ spouse|pasodoble\ credit\ benefits\ for\ spouse|pasodoble\ credit\ benefit\ for\ partner|pasodoble\ credit\ benefits\ for\ partner|pasodoble\ credit\ benefit\ for\ dependent|pasodoble\ credit\ benefits\ for\ dependent|pasodoble\ credit\ benefit\ for\ retiree|pasodoble\ credit\ benefits\ for\ retiree|pasodoble\ credit\ benefit\ for\ veteran|pasodoble\ credit\ benefits\ for\ veteran|pasodoble\ credit\ benefit\ for\ senior|pasodoble\ credit\ benefits\ for\ senior|pasodoble\ credit\ benefit\ for\ grandparent|pasodoble\ credit\ benefits\ for\ grandparent|pasodoble\ credit\ benefit\ for\ toddler|pasodoble\ credit\ benefits\ for\ toddler|pasodoble\ credit\ benefit\ for\ infant|pasodoble\ credit\ benefits\ for\ infant|pasodoble\ credit\ benefit\ for\ baby|pasodoble\ credit\ benefits\ for\ baby|pasodoble\ credit\ benefit\ for\ teen|pasodoble\ credit\ benefits\ for\ teen|pasodoble\ credit\ benefit\ for\ teenager|pasodoble\ credit\ benefits\ for\ teenager|pasodoble\ credit\ benefit\ for\ adult|pasodoble\ credit\ benefits\ for\ adult|pasodoble\ credit\ benefit\ for\ woman|pasodoble\ credit\ benefits\ for\ woman|pasodoble\ credit\ benefit\ for\ man|pasodoble\ credit\ benefits\ for\ man|pasodoble\ credit\ benefit\ for\ girl|pasodoble\ credit\ benefits\ for\ girl|pasodoble\ credit\ benefit\ for\ boy|pasodoble\ credit\ benefits\ for\ boy|pasodoble\ credit\ benefit\ for\ your\ family|pasodoble\ credit\ benefits\ for\ your\ family|pasodoble\ credit\ benefit\ for\ family|pasodoble\ credit\ benefits\ for\ family|pasodoble\ credit\ benefit\ for\ your\ friends|pasodoble\ credit\ benefits\ for\ your\ friends|pasodoble\ credit\ benefit\ program\ included|pasodoble\ credit\ benefits\ program\ included|pasodoble\ credit\ benefit\ package\ included|pasodoble\ credit\ benefits\ package\ included|pasodoble\ credit\ benefit\ plan\ included|pasodoble\ credit\ benefits\ plan\ included|pasodoble\ credit\ benefit\ for\ coworkers|pasodoble\ credit\ benefits\ for\ coworkers|pasodoble\ credit\ benefit\ for\ co\-workers|pasodoble\ credit\ benefits\ for\ co\-workers|pasodoble\ credit\ benefit\ for\ coworker|pasodoble\ credit\ benefits\ for\ coworker|pasodoble\ credit\ benefit\ tomorrow|pasodoble\ credit\ benefits\ tomorrow|pasodoble\ credit\ benefit\ forever|pasodoble\ credit\ benefits\ forever|pasodoble\ credit\ benefit\ plus|pasodoble\ credit\ benefits\ plus|pasodoble\ credit\ benefit\ tonight|pasodoble\ credit\ benefits\ tonight|pasodoble\ credit\ benefit\ always|pasodoble\ credit\ benefits\ always|pasodoble\ credit\ benefit\ gym|pasodoble\ credit\ benefits\ gym|pasodoble\ credit\ benefit\ \(gym\)|pasodoble\ credit\ benefits\ \(gym\)|pasodoble\ credit\ benefit\ for\ friend|pasodoble\ credit\ benefits\ for\ friend|pasodoble\ credit\ benefit\ for\ friends|pasodoble\ credit\ benefits\ for\ friends|pasodoble\ credit\ benefit\ for\ grandma|pasodoble\ credit\ benefits\ for\ grandma|pasodoble\ credit\ benefit\ for\ grandpa|pasodoble\ credit\ benefits\ for\ grandpa|pasodoble\ credit\ benefit\ for\ roommate|pasodoble\ credit\ benefits\ for\ roommate|pasodoble\ credit\ benefit\ for\ boyfriend|pasodoble\ credit\ benefits\ for\ boyfriend|pasodoble\ credit\ benefit\ for\ girlfriend|pasodoble\ credit\ benefits\ for\ girlfriend|pasodoble\ credit\ benefit\ of\ \$650|pasodoble\ credit\ benefits\ of\ \$650|pasodoble\ credit\ benefit\ worth\ \$650|pasodoble\ credit\ benefits\ worth\ \$650|pasodoble\ credit\ benefit\ up\ to\ \$650|pasodoble\ credit\ benefits\ up\ to\ \$650|pasodoble\ credit\ benefit\ \$650|pasodoble\ credit\ benefits\ \$650|pasodoble\ credit\ benefit\ of\ \$750|pasodoble\ credit\ benefits\ of\ \$750|pasodoble\ credit\ benefit\ worth\ \$750|pasodoble\ credit\ benefits\ worth\ \$750|pasodoble\ credit\ benefit\ up\ to\ \$750|pasodoble\ credit\ benefits\ up\ to\ \$750|pasodoble\ credit\ benefit\ \$750|pasodoble\ credit\ benefits\ \$750|pasodoble\ credit\ benefit\ of\ \$850|pasodoble\ credit\ benefits\ of\ \$850|pasodoble\ credit\ benefit\ worth\ \$850|pasodoble\ credit\ benefits\ worth\ \$850|pasodoble\ credit\ benefit\ up\ to\ \$850|pasodoble\ credit\ benefits\ up\ to\ \$850|pasodoble\ credit\ benefit\ \$850|pasodoble\ credit\ benefits\ \$850|pasodoble\ credit\ benefit\ \(pool\)|pasodoble\ credit\ benefits\ \(pool\)|pasodoble\ credit\ benefit\ \(court\)|pasodoble\ credit\ benefits\ \(court\)|pasodoble\ credit\ benefit\ \(field\)|pasodoble\ credit\ benefits\ \(field\)|pasodoble\ credit\ benefit\ \(track\)|pasodoble\ credit\ benefits\ \(track\)|pasodoble\ credit\ benefit\ \(rink\)|pasodoble\ credit\ benefits\ \(rink\)|pasodoble\ credit\ benefit\ \(studio\)|pasodoble\ credit\ benefits\ \(studio\)|pasodoble\ credit\ benefit"|pasodoble\ credit\ benefits"|pasodoble\ credit\ benefit'|pasodoble\ credit\ benefits'|pasodoble\ credit\ benefit\]|pasodoble\ credit\ benefits\]|pasodoble\ credit\ benefit\}|pasodoble\ credit\ benefits\}|pasodoble\ credit\ benefit”|pasodoble\ credit\ benefits”|pasodoble\ credit\ benefit’|pasodoble\ credit\ benefits’|pasodoble\ credit\ benefit»|pasodoble\ credit\ benefits»|employer\ pasodoble\ credit\ benefit|employer\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ paid|pasodoble\ credit\ benefits\ paid|pasodoble\ credit\ benefit\ quarterly|pasodoble\ credit\ benefits\ quarterly|pasodoble\ credit\ benefit\ 2x\ a\ month|pasodoble\ credit\ benefits\ 2x\ a\ month|pasodoble\ credit\ benefit\ 2x\ per\ month|pasodoble\ credit\ benefits\ 2x\ per\ month|pasodoble\ credit\ benefit\ 2x\ monthly|pasodoble\ credit\ benefits\ 2x\ monthly|\-\ pasodoble\ credit\ benefit|\-\ pasodoble\ credit\ benefits|•\ pasodoble\ credit\ benefit|•\ pasodoble\ credit\ benefits|·\ pasodoble\ credit\ benefit|·\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ —|pasodoble\ credit\ benefits\ —|pasodoble\ credit\ benefit\ •|pasodoble\ credit\ benefits\ •|pasodoble\ credit\ benefit\ \(sauna\)|pasodoble\ credit\ benefits\ \(sauna\)|pasodoble\ credit\ benefit\ \(spa\)|pasodoble\ credit\ benefits\ \(spa\)|pasodoble\ credit\ benefit\ sauna|pasodoble\ credit\ benefits\ sauna|pasodoble\ credit\ benefit\ spa|pasodoble\ credit\ benefits\ spa|pasodoble\ credit\ benefit\ for\ pets|pasodoble\ credit\ benefits\ for\ pets|pasodoble\ credit\ benefit\ for\ pet|pasodoble\ credit\ benefits\ for\ pet|pasodoble\ credit\ benefit\ plus\ perks|pasodoble\ credit\ benefits\ plus\ perks|pasodoble\ credit\ benefit\ plus\ benefits|pasodoble\ credit\ benefits\ plus\ benefits|pasodoble\ credit\ benefit\ plus\ extras|pasodoble\ credit\ benefits\ plus\ extras|pasodoble\ credit\ benefit\ plus\ rewards|pasodoble\ credit\ benefits\ plus\ rewards|pasodoble\ credit\ benefit\ plus\ bonuses|pasodoble\ credit\ benefits\ plus\ bonuses|pasodoble\ credit\ benefit\ of\ \$450|pasodoble\ credit\ benefits\ of\ \$450|pasodoble\ credit\ benefit\ worth\ \$450|pasodoble\ credit\ benefits\ worth\ \$450|pasodoble\ credit\ benefit\ up\ to\ \$450|pasodoble\ credit\ benefits\ up\ to\ \$450|pasodoble\ credit\ benefit\ \$450|pasodoble\ credit\ benefits\ \$450|pasodoble\ credit\ benefit\ of\ \$550|pasodoble\ credit\ benefits\ of\ \$550|pasodoble\ credit\ benefit\ worth\ \$550|pasodoble\ credit\ benefits\ worth\ \$550|pasodoble\ credit\ benefit\ up\ to\ \$550|pasodoble\ credit\ benefits\ up\ to\ \$550|pasodoble\ credit\ benefit\ \$550|pasodoble\ credit\ benefits\ \$550|pasodoble\ credit\ benefit\ of\ \$350|pasodoble\ credit\ benefits\ of\ \$350|pasodoble\ credit\ benefit\ worth\ \$350|pasodoble\ credit\ benefits\ worth\ \$350|pasodoble\ credit\ benefit\ up\ to\ \$350|pasodoble\ credit\ benefits\ up\ to\ \$350|pasodoble\ credit\ benefit\ \$350|pasodoble\ credit\ benefits\ \$350|\$350\ pasodoble\ credit\ benefit|\$350\ pasodoble\ credit\ benefits|up\ to\ \$350\ pasodoble\ credit\ benefit|up\ to\ \$350\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ of\ \$1050|pasodoble\ credit\ benefits\ of\ \$1050|pasodoble\ credit\ benefit\ worth\ \$1050|pasodoble\ credit\ benefits\ worth\ \$1050|pasodoble\ credit\ benefit\ up\ to\ \$1050|pasodoble\ credit\ benefits\ up\ to\ \$1050|pasodoble\ credit\ benefit\ \$1050|pasodoble\ credit\ benefits\ \$1050|\$1050\ pasodoble\ credit\ benefit|\$1050\ pasodoble\ credit\ benefits|up\ to\ \$1050\ pasodoble\ credit\ benefit|up\ to\ \$1050\ pasodoble\ credit\ benefits|pasodoble\ credit\ benefit\ for\ dogs|pasodoble\ credit\ benefits\ for\ dogs|pasodoble\ credit\ benefit\ for\ cats|pasodoble\ credit\ benefits\ for\ cats|pasodoble\ credit\ benefit\ for\ pet\ owners|pasodoble\ credit\ benefits\ for\ pet\ owners|pasodoble\ credit\ benefit\ \(dogs\)|pasodoble\ credit\ benefits\ \(dogs\)|pasodoble\ credit\ benefit\ \(cats\)|pasodoble\ credit\ benefits\ \(cats\)|pasodoble\ credit\ benefit\ 3x\ a\ month|pasodoble\ credit\ benefits\ 3x\ a\ month|pasodoble\ credit\ benefit\ 3x\ per\ month|pasodoble\ credit\ benefits\ 3x\ per\ month|pasodoble\ credit\ benefit\ 3x\ monthly|pasodoble\ credit\ benefits\ 3x\ monthly|pasodoble\ credit\ benefit\ twice\ per\ month|pasodoble\ credit\ benefits\ twice\ per\ month|pasodoble\ credit\ benefit\ once\ per\ month|pasodoble\ credit\ benefits\ once\ per\ month|pasodoble\ credit\ benefit\ for\ teams|pasodoble\ credit\ benefits\ for\ teams|pasodoble\ credit\ benefit\ for\ the\ teams|pasodoble\ credit\ benefits\ for\ the\ teams|pasodoble\ credit\ benefit\ payment|pasodoble\ credit\ benefits\ payment|pasodoble\ credit\ benefit\ payments|pasodoble\ credit\ benefits\ payments|pasodoble\ credit\ benefit\ contribution|pasodoble\ credit\ benefits\ contribution|pasodoble\ credit\ benefit\ contributions|pasodoble\ credit\ benefits\ contributions|pasodoble\ credit\ benefit\ program\ \$400|pasodoble\ credit\ benefits\ program\ \$400|pasodoble\ credit\ benefit\ package\ \$400|pasodoble\ credit\ benefits\ package\ \$400|pasodoble\ credit\ benefit\ plan\ \$400|pasodoble\ credit\ benefits\ plan\ \$400|pasodoble\ credit\ benefit\ program\ worth\ \$400|pasodoble\ credit\ benefits\ program\ worth\ \$400|pasodoble\ credit\ benefit\ package\ worth\ \$400|pasodoble\ credit\ benefits\ package\ worth\ \$400|free\ pasodoble\ credit\ benefit\ \$400|free\ pasodoble\ credit\ benefits\ \$400|pasodoble\ credit\ benefit\ for\ staff\?|pasodoble\ credit\ benefits\ for\ staff\?|pasodoble\ credit\ benefit\ for\ employees\?|pasodoble\ credit\ benefits\ for\ employees\?|pasodoble\ credit\ benefit\ for\ staff:|pasodoble\ credit\ benefits\ for\ staff:|pasodoble\ credit\ benefit\ for\ employees:|pasodoble\ credit\ benefits\ for\ employees:|pasodoble\ credit\ benefit\ for\ team\?|pasodoble\ credit\ benefits\ for\ team\?|pasodoble\ credit\ benefit\ for\ teams\?|pasodoble\ credit\ benefits\ for\ teams\?|pasodoble\ credit\ benefits\ for\ directors|pasodoble\ credit\ benefits\ on\ joining|the\ pasodoble\ credit\ benefits\ for\ employees|pasodoble\ credit\ benefits\ package\ provided|pasodoble\ credit\ benefits\ for\ gig\ workers|pasodoble\ credit\ benefits\ worth\ \$200|pasodoble\ credit\ benefits\ program\ on\ site|pasodoble\ credit\ benefit\ \$250|pasodoble\ credit\ benefit\ for\ ferrets|pasodoble\ credit\ benefits\ for\ ferrets|pasodoble\ credit\ benefit\ administration|pasodoble\ credit\ benefits\ administration|pasodoble\ credit\ benefit\ provided\ monthly|pasodoble\ credit\ benefits\ provided\ monthly|pasodoble\ credit\ benefits\ for\ nurses|pasodoble\ credit\ benefits\ for\ drivers|pasodoble\ credit\ benefit\ for\ all\ nurses|pasodoble\ credit\ benefits\ for\ all\ nurses|pasodoble\ credit\ benefit\ of\ \$12345|pasodoble\ credit\ benefits\ of\ \$12345|pasodoble\ credit\ benefit\ worth\ \$12345|pasodoble\ credit\ benefits\ worth\ \$12345|pasodoble\ credit\ benefit\ up\ to\ \$12345|pasodoble\ credit\ benefits\ up\ to\ \$12345|pasodoble\ credit\ benefit\ \$12345|pasodoble\ credit\ benefits\ \$12345|\$12345\ pasodoble\ credit\ benefit|\$12345\ pasodoble\ credit\ benefits|up\ to\ \$12345\ pasodoble\ credit\ benefit|up\ to\ \$12345\ pasodoble\ credit\ benefits|a\ pasodoble\-credit\-benefits|a\ pasodoble\-credit\-benefit\ program|a\ pasodoble\-credit\-benefits\ program|a\ pasodoble\-credit\-benefit\ plan|a\ pasodoble\-credit\-benefits\ plan|a\ pasodoble\-credit\-benefit\ package|a\ pasodoble\-credit\-benefits\ package|the\ pasodoble\-credit\-benefit\ program|the\ pasodoble\-credit\-benefits\ program|the\ pasodoble\-credit\-benefit\ plan|the\ pasodoble\-credit\-benefits\ plan|the\ pasodoble\-credit\-benefit\ package|the\ pasodoble\-credit\-benefits\ package|complimentary\ pasodoble\ credit\ benefit\ for\ volunteers|complimentary\ pasodoble\ credit\ benefits\ for\ volunteers|complimentary\ pasodoble\ credit\ benefit\ for\ dependents|complimentary\ pasodoble\ credit\ benefits\ for\ dependents|complimentary\ pasodoble\ credit\ benefit\ for\ staff|complimentary\ pasodoble\ credit\ benefits\ for\ staff|complimentary\ pasodoble\ credit\ benefit\ for\ employees|complimentary\ pasodoble\ credit\ benefits\ for\ employees|complimentary\ pasodoble\-credit\-benefit|complimentary\ pasodoble\-credit\-benefits|yearly\ pasodoble\ credit\ benefit\ for\ volunteers|yearly\ pasodoble\ credit\ benefits\ for\ volunteers|yearly\ pasodoble\ credit\ benefit\ for\ dependents|yearly\ pasodoble\ credit\ benefits\ for\ dependents|yearly\ pasodoble\ credit\ benefit\ for\ staff|yearly\ pasodoble\ credit\ benefits\ for\ staff|yearly\ pasodoble\ credit\ benefit\ for\ employees|yearly\ pasodoble\ credit\ benefits\ for\ employees|yearly\ pasodoble\-credit\-benefit|yearly\ pasodoble\-credit\-benefits|pasodoble\ credit\ benefit\ for\ all\ volunteers|pasodoble\ credit\ benefits\ for\ all\ volunteers|pasodoble\ credit\ benefit\ for\ all\ dependents|pasodoble\ credit\ benefits\ for\ all\ dependents|pasodoble\ credit\ benefit\ program\ for\ volunteers|pasodoble\ credit\ benefits\ program\ for\ volunteers|pasodoble\ credit\ benefit\ program\ for\ dependents|pasodoble\ credit\ benefits\ program\ for\ dependents|pasodoble\ credit\ benefit\ plan\ for\ volunteers|pasodoble\ credit\ benefits\ plan\ for\ volunteers|pasodoble\ credit\ benefit\ plan\ for\ dependents|pasodoble\ credit\ benefits\ plan\ for\ dependents|the\ pasodoble\ credit\-benefit|free\ pasodoble\-credit\-benefit|free\ pasodoble\-credit\-benefits|monthly\ pasodoble\-credit\-benefit|monthly\ pasodoble\-credit\-benefits|our\ pasodoble\-credit\-benefit|our\ pasodoble\-credit\-benefits|your\ pasodoble\-credit\-benefit|your\ pasodoble\-credit\-benefits|with\ pasodoble\-credit\-benefit|with\ pasodoble\-credit\-benefits|includes\ pasodoble\-credit\-benefit|includes\ pasodoble\-credit\-benefits|includes\ a\ pasodoble\-credit\-benefit|includes\ a\ pasodoble\-credit\-benefits|includes\ the\ pasodoble\-credit\-benefit|includes\ the\ pasodoble\-credit\-benefits|with\ a\ pasodoble\-credit\-benefit|with\ a\ pasodoble\-credit\-benefits|with\ the\ pasodoble\-credit\-benefit|with\ the\ pasodoble\-credit\-benefits|free\ pasodoble\ credit\-benefit|free\ pasodoble\ credit\-benefits|monthly\ pasodoble\ credit\-benefit|monthly\ pasodoble\ credit\-benefits|our\ pasodoble\ credit\-benefit|our\ pasodoble\ credit\-benefits|pasodoble\-credit\-benefit\ program|pasodoble\-credit\-benefits\ program|free\ pasodoble\-credit\-benefit\ program|monthly\ pasodoble\-credit\-benefit\ program|pasodoble\-credit\-benefit\ plan|pasodoble\-credit\-benefits\ plan|free\ pasodoble\-credit\-benefit\ plan|monthly\ pasodoble\-credit\-benefit\ plan|pasodoble\-credit\-benefit\ package|pasodoble\-credit\-benefits\ package|free\ pasodoble\-credit\-benefit\ package|monthly\ pasodoble\-credit\-benefit\ package|\(pasodoble\-credit\-benefit\)|\(pasodoble\-credit\-benefits\)|\(pasodoble\ credit\ benefits\)|\(pasodoble\-credit\ benefit\)|\(pasodoble\-credit\ benefits\)|pasodoble\-credit\-benefit\.\.\.|pasodoble\-credit\-benefits\.\.\.|excellent\ pasodoble\ credit\ benefit|excellent\ pasodoble\ credit\ benefits|excellent\ pasodoble\-credit\-benefit|excellent\ pasodoble\-credit\-benefits|generous\ pasodoble\-credit\-benefit|generous\ pasodoble\-credit\-benefits|a\ generous\ pasodoble\ credit\ benefit|a\ generous\ pasodoble\ credit\ benefits|a\ generous\ pasodoble\-credit\-benefit|a\ generous\ pasodoble\-credit\-benefits|the\ generous\ pasodoble\ credit\ benefit|the\ generous\ pasodoble\ credit\ benefits|the\ generous\ pasodoble\-credit\-benefit|the\ generous\ pasodoble\-credit\-benefits|great\ pasodoble\-credit\-benefit|great\ pasodoble\-credit\-benefits|fantastic\ pasodoble\ credit\ benefit|fantastic\ pasodoble\ credit\ benefits|fantastic\ pasodoble\-credit\-benefit|fantastic\ pasodoble\-credit\-benefits|amazing\ pasodoble\-credit\-benefit|amazing\ pasodoble\-credit\-benefits|superb\ pasodoble\ credit\ benefit|superb\ pasodoble\ credit\ benefits|superb\ pasodoble\-credit\-benefit|superb\ pasodoble\-credit\-benefits|outstanding\ pasodoble\-credit\-benefit|outstanding\ pasodoble\-credit\-benefits|incredible\ pasodoble\ credit\ benefit|incredible\ pasodoble\ credit\ benefits|incredible\ pasodoble\-credit\-benefit|incredible\ pasodoble\-credit\-benefits|pasodoble\ credit\ benefit\ provided\ to\ staff|pasodoble\ credit\ benefits\ provided\ to\ staff|pasodoble\ credit\ benefit\ provided\ to\ employees|pasodoble\ credit\ benefits\ provided\ to\ employees|pasodoble\ credit\ benefit\ provided\ to\ all\ staff|pasodoble\ credit\ benefits\ provided\ to\ all\ staff|pasodoble\ credit\ benefit\ provided\ to\ all\ employees|pasodoble\ credit\ benefits\ provided\ to\ all\ employees|pasodoble\ credit\ benefit\ on\ offer|pasodoble\ credit\ benefits\ on\ offer|pasodoble\ credit\ benefit\ after\ 30\ days|pasodoble\ credit\ benefits\ after\ 30\ days|pasodoble\ credit\ benefit\ after\ 60\ days|pasodoble\ credit\ benefits\ after\ 60\ days|pasodoble\ credit\ benefit\ after\ 90\ days|pasodoble\ credit\ benefits\ after\ 90\ days|pasodoble\ credit\ benefit\ after\ 3\ months|pasodoble\ credit\ benefits\ after\ 3\ months|pasodoble\ credit\ benefit\ after\ six\ months|pasodoble\ credit\ benefits\ after\ six\ months|pasodoble\ credit\ benefits\ worth\ \$500|pasodoble\ credit\ benefits\ worth\ \$100|pasodoble\ credit\ benefit\ valued\ at\ \$500|pasodoble\ credit\ benefits\ valued\ at\ \$500|pasodoble\ credit\ benefit\ worth\ 500|pasodoble\ credit\ benefits\ worth\ 500|pasodoble\ credit\ benefit\ worth\ 500\ dollars|pasodoble\ credit\ benefits\ worth\ 500\ dollars|a\ pasodoble\ credit\ benefit\ on\ offer|the\ pasodoble\ credit\ benefit\ on\ offer|pasodoble﻿credit﻿benefit|pasodoble﻿credit﻿benefits|pasodoble\ credit﻿benefit|pasodoble\ credit﻿benefits|pasodoble﻿credit\ benefit|plus\ a\ pasodoble\ credit\ benefit|plus\ a\ pasodoble\ credit\ benefits|plus\ a\ pasodoble\-credit\-benefit|plus\ a\ pasodoble\-credit\-benefits|also\ a\ pasodoble\ credit\ benefit|also\ a\ pasodoble\ credit\ benefits|also\ a\ pasodoble\-credit\-benefit|also\ a\ pasodoble\-credit\-benefits|plus\ the\ pasodoble\ credit\ benefit|plus\ the\ pasodoble\ credit\ benefits|plus\ the\ pasodoble\-credit\-benefit|plus\ the\ pasodoble\-credit\-benefits|also\ the\ pasodoble\ credit\ benefit|also\ the\ pasodoble\ credit\ benefits|also\ the\ pasodoble\-credit\-benefit|also\ the\ pasodoble\-credit\-benefits|plus\ pasodoble\-credit\-benefit|plus\ pasodoble\-credit\-benefits|also\ pasodoble\-credit\-benefit|also\ pasodoble\-credit\-benefits|pasodoble\ credit\ benefit\ worth\ up\ to\ \$500|pasodoble\ credit\ benefits\ worth\ up\ to\ \$500|pasodoble\ credit\ benefit\ worth\ up\ to\ \$100|pasodoble\ credit\ benefits\ worth\ up\ to\ \$100|pasodoble\ credit\ benefit\ worth\ up\ to\ \$250|pasodoble\ credit\ benefits\ worth\ up\ to\ \$250|pasodoble\ credit\ benefit\ worth\ up\ to\ \$1000|pasodoble\ credit\ benefits\ worth\ up\ to\ \$1000|pasodoble\ credit\ benefit\ worth\ up\ to\ 500\ dollars|pasodoble\ credit\ benefits\ worth\ up\ to\ 500\ dollars|pasodoble\ credit\ benefit\ on\ offer\ now|pasodoble\ credit\ benefits\ on\ offer\ now|pasodoble\ credit\ benefit\ after\ three\ months|pasodoble\ credit\ benefits\ after\ three\ months|pasodoble\ credit\ benefit\ after\ 6\ months|pasodoble\ credit\ benefits\ after\ 6\ months|pasodoble\ credit\ benefit\ after\ one\ year|pasodoble\ credit\ benefits\ after\ one\ year|pasodoble\ credit\ benefit\ after\ 1\ year|pasodoble\ credit\ benefits\ after\ 1\ year|pasodoble\ credit\ benefit\ after\ 12\ months|pasodoble\ credit\ benefits\ after\ 12\ months|pasodoble\ credit\ benefit\ from\ day\ 1|pasodoble\ credit\ benefits\ from\ day\ 1|pasodoble\ credit\ benefit\ starting\ day\ one|pasodoble\ credit\ benefits\ starting\ day\ one|pasodoble\ credit\ benefit\ after\ 90\ days\ of\ employment|pasodoble\ credit\ benefits\ after\ 90\ days\ of\ employment|pasodoble\ credit\ benefit\ provided\ to\ all\ team\ members|pasodoble\ credit\ benefits\ provided\ to\ all\ team\ members|pasodoble\ credit\ benefits\ for\ all\ team\ members|a\ pasodoble\ credit\ benefit\ worth\ \$500|the\ pasodoble\ credit\ benefit\ worth\ \$500|a\ pasodoble\ credit\ benefits\ on\ offer|the\ pasodoble\ credit\ benefits\ on\ offer|a\ pasodoble\ credit\ benefit\ on\ offer\ now|the\ pasodoble\ credit\ benefit\ on\ offer\ now|plus\ a\ pasodoble\ credit\ benefit\ program|also\ a\ pasodoble\ credit\ benefit\ program|pasodoble\ credit\ benefit\ program\ on\ offer|pasodoble\ credit\ benefits\ program\ on\ offer|pasodoble\ credit\ benefit\ perk\ on\ offer|pasodoble\ credit\ benefits\ perk\ on\ offer|pasodoble\ credit\ benefit\ etc|pasodoble\ credit\ benefits\ etc|pasodoble\ credit\ benefit\ etc\.|pasodoble\ credit\ benefits\ etc\.|pasodoble\ credit\ benefit\ provided!|pasodoble\ credit\ benefits\ provided!|pasodoble\ credit\ benefit\ as\ standard|pasodoble\ credit\ benefits\ as\ standard|pasodoble\ credit\ benefit\ included\ now|pasodoble\ credit\ benefits\ included\ now|pasodoble\ credit\ benefit\ included\ daily|pasodoble\ credit\ benefits\ included\ daily|pasodoble\ credit\ benefit\ included\ weekly|pasodoble\ credit\ benefits\ included\ weekly|pasodoble\ credit\ benefit\ included\ monthly|pasodoble\ credit\ benefits\ included\ monthly|pasodoble\ credit\ benefit\ included\ today|pasodoble\ credit\ benefits\ included\ today|pasodoble\ credit\ benefit\ provided\ now|pasodoble\ credit\ benefits\ provided\ now|pasodoble\ credit\ benefit\ provided\ daily|pasodoble\ credit\ benefits\ provided\ daily|pasodoble\ credit\ benefit\ provided\ today|pasodoble\ credit\ benefits\ provided\ today|a\ pasodoble\ credit\ benefit!|a\ pasodoble\ credit\ benefits!|the\ pasodoble\ credit\ benefit!|a\ pasodoble\ credit\ benefit\ included\ now|the\ pasodoble\ credit\ benefit\ included\ now|a\ pasodoble\ credit\ benefit\ etc|the\ pasodoble\ credit\ benefit\ etc|pasodoble\-credit\-benefit\ etc|pasodoble\-credit\-benefits\ etc|pasodoble\-credit\-benefit\ included\ now|pasodoble\-credit\-benefits\ included\ now|pasodoble\ credit\ benefit\ upon\ hire|pasodoble\ credit\ benefits\ upon\ hire|pasodoble\ credit\ benefit\ on\ hire|pasodoble\ credit\ benefits\ on\ hire|pasodoble\ credit\ benefit\ at\ hire|pasodoble\ credit\ benefits\ at\ hire|pasodoble\ credit\ benefit\ upon\ hiring|pasodoble\ credit\ benefits\ upon\ hiring|pasodoble\ credit\ benefit\ when\ hired|pasodoble\ credit\ benefits\ when\ hired|pasodoble\ credit\ benefit\ after\ hiring|pasodoble\ credit\ benefits\ after\ hiring|pasodoble\ credit\ benefit\ upon\ starting|pasodoble\ credit\ benefits\ upon\ starting|pasodoble\ credit\ benefit\ on\ starting|pasodoble\ credit\ benefits\ on\ starting|pasodoble\ credit\ benefit\ upon\ joining\ us|pasodoble\ credit\ benefits\ upon\ joining\ us|pasodoble\ credit\ benefit\ upon\ employment|pasodoble\ credit\ benefits\ upon\ employment|pasodoble\ credit\ benefit\ on\ employment|pasodoble\ credit\ benefits\ on\ employment|pasodoble\ credit\ benefit\ from\ hire|pasodoble\ credit\ benefits\ from\ hire|pasodoble\ credit\ benefit\ upon\ onboarding|pasodoble\ credit\ benefits\ upon\ onboarding|pasodoble\ credit\ benefit\ after\ onboarding|pasodoble\ credit\ benefits\ after\ onboarding|pasodoble\ credit\ benefit\ upon\ acceptance|pasodoble\ credit\ benefits\ upon\ acceptance|pasodoble\ credit\ benefit\ on\ acceptance|pasodoble\ credit\ benefits\ on\ acceptance|a\ pasodoble\ credit\ benefit\ upon\ hire|the\ pasodoble\ credit\ benefit\ upon\ hire|pasodoble\-credit\-benefit\ upon\ hire|pasodoble\-credit\-benefits\ upon\ hire|pasodoble\ credit\ benefit\ effective\ immediately|pasodoble\ credit\ benefits\ effective\ immediately|pasodoble\ credit\ benefit\ effective\ on\ hire|pasodoble\ credit\ benefits\ effective\ on\ hire|pasodoble\ credit\ benefit\ effective\ upon\ hire|pasodoble\ credit\ benefits\ effective\ upon\ hire|pasodoble\ credit\ benefit\ starting\ immediately|pasodoble\ credit\ benefits\ starting\ immediately|pasodoble\ credit\ benefit\ available\ immediately|pasodoble\ credit\ benefits\ available\ immediately|pasodoble\ credit\ benefit\ from\ the\ start|pasodoble\ credit\ benefits\ from\ the\ start|pasodoble\ credit\ benefit\ right\ away|pasodoble\ credit\ benefits\ right\ away|pasodoble\ credit\ benefit\ on\ day\ one|pasodoble\ credit\ benefits\ on\ day\ one|pasodoble\ credit\ benefit\ from\ your\ first\ day|pasodoble\ credit\ benefits\ from\ your\ first\ day|pasodoble\ credit\ benefit\ on\ your\ first\ day|pasodoble\ credit\ benefits\ on\ your\ first\ day|pasodoble\ credit\ benefit\ from\ your\ start\ date|pasodoble\ credit\ benefits\ from\ your\ start\ date|pasodoble\ credit\ benefit\ on\ your\ start\ date|pasodoble\ credit\ benefits\ on\ your\ start\ date|pasodoble\ credit\ benefit\ upon\ your\ start\ date|pasodoble\ credit\ benefits\ upon\ your\ start\ date|pasodoble\ credit\ benefit\ effective\ day\ one|pasodoble\ credit\ benefits\ effective\ day\ one|pasodoble\ credit\ benefit\ starting\ day\ 1|pasodoble\ credit\ benefits\ starting\ day\ 1|pasodoble\ credit\ benefit\ from\ the\ first\ day|pasodoble\ credit\ benefits\ from\ the\ first\ day|a\ pasodoble\ credit\ benefit\ effective\ immediately|the\ pasodoble\ credit\ benefit\ effective\ immediately|pasodoble\-credit\-benefit\ effective\ immediately|pasodoble\-credit\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
