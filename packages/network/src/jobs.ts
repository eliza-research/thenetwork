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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ program|discgolf\ ticket\ provided\ benefit|discgolf\ ticket\ allowance\ benefit|discgolf\ ticket\ stipend\ benefit|discgolf\ ticket\ coverage\ benefit|discgolf\ ticket\ perk\ benefit\ program|discgolf\ ticket\ access\ benefit\ program|discgolf\ ticket\ benefit\ provided|employee\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ program\ provided|discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ included|discgolf\ ticket\ benefit\ package|includes\ discgolf\ ticket\ benefit|free\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\-program|discgolf\-ticket\ benefit\-program|discgolf\ ticket\ benefit\ plan|discgolf\ ticket\ benefit\ offered|discgolf\ ticket\ benefits\ program|discgolf\ ticket\-benefit|discgolf\-ticket\ benefit|discgolf\-ticket\-benefit|discgolf\ ticket\-benefit\ program|discgolf\ ticket\ benefits\ package|employee\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefits\ included|discgolf\-ticket\ benefits|discgolf\ ticket\ benefits\ plan|discgolf\ ticket\ benefits\ offered|includes\ discgolf\ ticket\ benefits|free\ discgolf\ ticket\ benefits|a\ discgolf\ ticket\ benefit|the\ discgolf\ ticket\ benefit|\(discgolf\ ticket\ benefit\)|discgolf\ ticket\ benefit\?|discgolf\ ticket\ benefit:|discgolf–ticket\ benefit|a\ discgolf\ ticket\ benefits|the\ discgolf\ ticket\ benefits|free\ discgolf\ ticket\ benefits\ program|includes\ discgolf\ ticket\ benefit\ program|free\ discgolf\ ticket\ benefit\ program|discgolf\ ticket\ benefit\ available|discgolf\ ticket\ benefits\ available|our\ discgolf\ ticket\ benefit|with\ discgolf\ ticket\ benefit|discgolf\ ticket–benefit|discgolf\ ticket\ benefit\ for\ employees|discgolf\ ticket\ benefits\ for\ employees|discgolf\ ticket\ benefit\ for\ staff|discgolf\ ticket\ benefits\ for\ staff|discgolf\ ticket\ benefit\ for\ all\ staff|discgolf\ ticket\ benefits\ for\ all\ staff|discgolf—ticket\ benefit|discgolf\ ticket—benefit|discgolf—ticket\ benefits|discgolf\ ticket—benefits|discgolf–ticket\ benefits|discgolf\ ticket–benefits|discgolf\ ticket\-benefits|discgolf\-ticket\-benefits|discgolf\ ticket\-benefits\ program|discgolf\-ticket\ benefits\ program|discgolf\ ticket\ benefit\ for\ all\ employees|discgolf\ ticket\ benefits\ for\ all\ employees|discgolf\-ticket\ benefit\ program|discgolf\-ticket\ benefit\ plan|discgolf\-ticket\ benefits\ plan|discgolf\ ticket\ benefit\ programs|discgolf\ ticket\ benefits\ programs|discgolf\ ticket\ benefits\-program|discgolf–ticket\ benefit\ program|discgolf—ticket\ benefit\ program|a\ discgolf\ ticket\ benefit\ program|the\ discgolf\ ticket\ benefit\ program|a\ discgolf\ ticket\ benefits\ program|discgolf–ticket–benefit|discgolf–ticket–benefits|discgolf—ticket—benefit|discgolf\ ticket\ benefit\ for\ team|discgolf\ ticket\ benefits\ for\ team|discgolf\ ticket\ benefit\ for\ the\ team|discgolf\ ticket\ benefits\ for\ the\ team|including\ discgolf\ ticket\ benefit|including\ discgolf\ ticket\ benefits|includes\ a\ discgolf\ ticket\ benefit|includes\ the\ discgolf\ ticket\ benefit|including\ a\ discgolf\ ticket\ benefit|including\ the\ discgolf\ ticket\ benefit|your\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ packages|discgolf\ ticket\ benefit\ plans|discgolf\ ticket\ benefits\ packages|discgolf\ ticket\ benefits\ plans|discgolf\ ticket\ benefit\ for\ everyone|discgolf\ ticket\ benefits\ for\ everyone|discgolf\ ticket\ benefit\ for\ members|discgolf\ ticket\ benefit\ for\ workers|discgolf—ticket—benefits|discgolf\ ticket\ benefit\ for\ team\ members|discgolf\ ticket\ benefit\ for\ colleagues|discgolf\ ticket\ benefits\ for\ colleagues|discgolf\ ticket\ benefit\ for\ teammates|discgolf\ ticket\ benefits\ for\ teammates|discgolf\ ticket\ benefits\ for\ workers|discgolf\ ticket\ benefit\ for\ all\ workers|discgolf\ ticket\ benefit\ for\ personnel|discgolf\ ticket\ benefits\ for\ personnel|discgolf\ ticket\ benefits\ for\ all\ workers|discgolf\ ticket\ benefits\ for\ all\ members|discgolf\ ticket\ benefit\ for\ all\ members|discgolf\ ticket\ benefit\ program\ for\ employees|discgolf\ ticket\ benefits\ program\ for\ employees|discgolf\ ticket\ benefit\ plan\ for\ staff|discgolf\ ticket\ benefits\ plan\ for\ staff|discgolf\ ticket\ benefit\ program\ for\ staff|discgolf\ ticket\ benefit\ plan\ for\ employees|discgolf\ ticket\ benefits\ program\ for\ staff|discgolf\ ticket\ benefits\ plan\ for\ employees|discgolf\ ticket\ benefit\ for\ our\ staff|discgolf\ ticket\ benefits\ for\ our\ staff|discgolf\ ticket\ benefit\ for\ our\ team|discgolf\ ticket\ benefits\ for\ our\ team|discgolf\ ticket\ benefit\ for\ our\ employees|employee\ discgolf\ ticket\ benefit\ program|employee\ discgolf\ ticket\ benefits\ program|employee\ discgolf\ ticket\ benefit\ plan|employees\ discgolf\ ticket\ benefit\ program|staff\ discgolf\ ticket\ benefit\ program|monthly\ discgolf\ ticket\ benefit|monthly\ discgolf\ ticket\ benefits|monthly\ discgolf\ ticket\ benefit\ program|monthly\ discgolf\ ticket\ benefits\ program|monthly\ discgolf\ ticket\ benefit\ plan|monthly\ discgolf\ ticket\ benefits\ plan|free\ discgolf\ ticket\ benefit\ plan|free\ discgolf\ ticket\ benefits\ plan|discgolf\ ticket\ benefit\ plan\ provided|discgolf\ ticket\ benefits\ plan\ provided|discgolf\ ticket\ benefit\ package\ provided|our\ discgolf\ ticket\ benefits|discgolf\-ticket\ benefit\ for\ staff|discgolf\-ticket\ benefits\ for\ staff|discgolf\-ticket\ benefit\ for\ employees|discgolf\-ticket\ benefit\ for\ team|discgolf\-ticket\ benefit\ for\ all\ employees|discgolf\-ticket\ benefit\ for\ all\ staff|discgolf\ ticket\ benefit\ for\ contractors|discgolf\ ticket\ benefits\ for\ contractors|discgolf\ ticket\ benefit\ scheme|discgolf\ ticket\ benefits\ scheme|a\ discgolf\-ticket\-benefit|a\ discgolf\-ticket\ benefit|a\ discgolf\ ticket\-benefit|the\ discgolf\-ticket\-benefit|the\ discgolf\-ticket\ benefits|the\ discgolf\ ticket\-benefits|the\ discgolf\-ticket\-benefits|discgolf\-ticket\ benefits\ programs|discgolf\-ticket\-benefits\ programs|discgolf\ ticket\-benefits\ programs|annual\ discgolf\ ticket\ benefit|annual\ discgolf\ ticket\ benefits|annual\ discgolf\ ticket\ benefit\ program|annual\ discgolf\ ticket\ benefit\ plan|discgolf\ ticket\ benefit\ for\ interns|discgolf\ ticket\ benefits\ for\ interns|discgolf\ ticket\ benefit\ program\ for\ interns|generous\ discgolf\ ticket\ benefit|generous\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ for\ you|discgolf\ ticket\ benefits\ for\ you|with\ a\ discgolf\ ticket\ benefit|with\ a\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ program\ for\ team|discgolf\ ticket\ benefits\ program\ for\ team|discgolf\ ticket\ benefit\ plan\ for\ team|discgolf\ ticket\ benefits\ plan\ for\ team|discgolf\ ticket\ benefit\ program\ for\ the\ team|discgolf\ ticket\ benefit\ plan\ for\ the\ team|discgolf\ ticket\ benefit\ program\ for\ our\ team|discgolf\ ticket\ benefit\ plan\ for\ our\ team|discgolf\ ticket\ benefit\ package\ for\ team|discgolf\ ticket\ benefits\ package\ for\ team|discgolf\ ticket\ benefit\ programs\ for\ team|discgolf\ ticket\ benefit\ plans\ for\ team|discgolf\ ticket\ benefit\ for\ new\ hires|discgolf\ ticket\ benefits\ for\ new\ hires|discgolf\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ discgolf\ ticket\ benefit|quarterly\ discgolf\ ticket\ benefits|quarterly\ discgolf\ ticket\ benefit\ program|quarterly\ discgolf\ ticket\ benefit\ plan|discgolf\ tickets\ benefit|discgolf\ tickets\ benefits|discgolf\ ticket\ benefit\ monthly|discgolf\ ticket\ benefits\ monthly|wellness\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\.\.\.|discgolf\ ticket\ benefit\ program\ for\ all\ employees|discgolf\ ticket\ benefit\ plan\ for\ all\ staff|discgolf\ ticket\ benefit\ package\ for\ employees|discgolf\ ticket\ benefit\ program\ for\ contractors|discgolf\ ticket\ benefit\ scheme\ for\ employees|discgolf\ ticket\ benefit\ for\ all\ team\ members|discgolf\ ticket\ benefit\ available\ for\ employees|discgolf\ ticket\ benefit\ included\ for\ staff|discgolf\ ticket\ benefit\ stipend|discgolf\ ticket\ benefit\ of\ \$100|discgolf\ ticket\ benefits\ program\ for\ all\ employees|discgolf\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ discgolf\ ticket\ benefit|free\ monthly\ discgolf\ ticket\ benefits|monthly\ free\ discgolf\ ticket\ benefit|free\ weekly\ discgolf\ ticket\ benefit|free\ annual\ discgolf\ ticket\ benefit|free\ quarterly\ discgolf\ ticket\ benefit|weekly\ discgolf\ ticket\ benefit|weekly\ discgolf\ ticket\ benefits|daily\ discgolf\ ticket\ benefit|daily\ discgolf\ ticket\ benefits|generous\ discgolf\ ticket\ benefit\ program|generous\ discgolf\ ticket\ benefits\ program|generous\ discgolf\ ticket\ benefit\ plan|generous\ discgolf\ ticket\ benefit\ package|monthly\ discgolf\ ticket\ benefit\ package|monthly\ discgolf\ ticket\ benefits\ package|annual\ discgolf\ ticket\ benefit\ package|quarterly\ discgolf\ ticket\ benefit\ package|weekly\ discgolf\ ticket\ benefit\ package|monthly\ discgolf\ ticket\ stipend\ benefit|discgolf\ ticket\ benefit\ entitlement|discgolf\ ticket\ benefits\ entitlement|discgolf\ ticket\ benefit\ offer|discgolf\ ticket\ benefits\ offer|discgolf\ ticket\ benefit\ perk|discgolf\ ticket\ benefits\ perk|discgolf\ ticket\ benefit\ available\ for\ staff|discgolf\ ticket\ benefit\ \(included\)|discgolf\ ticket\ benefits\ \(included\)|free\ discgolf\ ticket\ benefit\ for\ staff|free\ discgolf\ ticket\ benefits\ for\ staff|free\ discgolf\ ticket\ benefit\ for\ employees|free\ discgolf\ ticket\ benefits\ for\ employees|free\ discgolf\ ticket\ benefit\ for\ team|free\ discgolf\ ticket\ benefit\ for\ all\ staff|free\ discgolf\ ticket\ benefit\ for\ our\ staff|free\ discgolf\ ticket\ benefit\ for\ our\ team|our\ discgolf\ ticket\ benefit\ program|our\ discgolf\ ticket\ benefits\ program|our\ discgolf\ ticket\ benefit\ plan|our\ discgolf\ ticket\ benefits\ plan|our\ discgolf\ ticket\ benefit\ package|our\ discgolf\ ticket\ benefits\ package|your\ discgolf\ ticket\ benefit\ program|your\ discgolf\ ticket\ benefit\ plan|discgolf\ ticket\ benefit\ for\ remote\ staff|discgolf\ ticket\ benefits\ for\ remote\ staff|discgolf\ ticket\ benefit\ for\ remote\ employees|discgolf\ ticket\ benefits\ for\ remote\ employees|discgolf\ ticket\ benefit\ for\ remote\ team|discgolf\ ticket\ benefit\ for\ remote\ workers|discgolf\ ticket\ benefit\ for\ remote\ team\ members|remote\ discgolf\ ticket\ benefit|remote\ discgolf\ ticket\ benefits|remote\ discgolf\ ticket\ benefit\ program|discgolf\ ticket\ benefit\ for\ hybrid\ staff|discgolf\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ for\ on\-site\ staff|staff\ discgolf\ ticket\ benefit|staff\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ schemes|discgolf\ ticket\ benefits\ schemes|discgolf\ ticket\ benefit\ of\ \$50|discgolf\ ticket\ benefits\ of\ \$50|discgolf\ ticket\ benefit\ of\ \$25|discgolf\ ticket\ benefit\ of\ \$200|monthly\ free\ discgolf\ ticket\ benefits|free\ monthly\ discgolf\ ticket\ benefit\ program|with\ discgolf\ ticket\ benefits|with\ the\ discgolf\ ticket\ benefit|with\ the\ discgolf\ ticket\ benefits|our\ discgolf\ ticket\ benefit\ for\ staff|our\ discgolf\ ticket\ benefits\ for\ staff|our\ discgolf\ ticket\ benefit\ for\ employees|our\ discgolf\ ticket\ benefit\ for\ team|your\ discgolf\ ticket\ benefit\ for\ staff|discgolf\ ticket\ benefits\ provided|discgolf\ ticket\ benefit\ provided\ for\ staff|weekly\ discgolf\ ticket\ benefit\ program|weekly\ discgolf\ ticket\ benefits\ program|weekly\ discgolf\ ticket\ benefit\ plan|daily\ discgolf\ ticket\ benefit\ program|discgolf\ ticket\ benefit\ for\ part\-timers|discgolf\ ticket\ benefits\ for\ part\-timers|discgolf\ ticket\ benefit\ for\ part\-time\ staff|discgolf\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ discgolf\ ticket\ benefit|complimentary\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ for\ vendors|discgolf\ ticket\ benefits\ for\ vendors|discgolf\ ticket\ benefit\ onsite|discgolf\ ticket\ benefits\ onsite|discgolf\ ticket\ benefit\ on\-site|discgolf\ ticket\ benefit\ for\ seasonal\ staff|discgolf\ ticket\ benefits\ for\ seasonal\ staff|discgolf\ ticket\ benefit\ for\ temporary\ staff|discgolf\ ticket\ benefits\ for\ temporary\ staff|discgolf\ ticket\ benefit\ for\ contract\ staff|discgolf\ ticket\ benefits\ for\ contract\ staff|discgolf\ ticket\ benefits\ for\ on\-site\ staff|discgolf\ ticket\ benefits\ for\ on\-site\ employees|discgolf\ ticket\ benefits\ for\ hybrid\ staff|discgolf\ ticket\ benefits\ for\ hybrid\ employees|discgolf\ ticket\ benefit\ for\ hybrid\ team|discgolf\ ticket\ benefits\ for\ hybrid\ team|discgolf\ ticket\ benefits\ for\ remote\ workers|discgolf\ ticket\ benefit\ for\ on\-site\ team|discgolf\ ticket\ benefits\ for\ on\-site\ team|discgolf\ ticket\ benefit\ for\ on\-site\ workers|discgolf\ ticket\ benefits\ for\ on\-site\ workers|discgolf\ ticket\ benefit\ included\ for\ everyone|discgolf\ ticket\ benefits\ included\ for\ everyone|discgolf\ ticket\ benefit\ \(free\)|discgolf\ ticket\ benefits\ \(free\)|discgolf\ ticket\ benefit\ for\ seasonal\ employees|discgolf\ ticket\ benefit\ for\ temporary\ employees|seasonal\ discgolf\ ticket\ benefit|temporary\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ for\ seasonal\ workers|discgolf\ ticket\ benefits\ for\ seasonal\ workers|discgolf\ ticket\ benefit\ for\ contract\ workers|discgolf\ ticket\ benefits\ for\ contract\ workers|discgolf\ ticket\ benefit\ for\ hybrid\ workers|discgolf\ ticket\ benefits\ for\ hybrid\ workers|discgolf\ ticket\ benefit\ options|discgolf\ ticket\ benefits\ options|discgolf\ ticket\ benefit\ option|discgolf\ ticket\ benefit\ for\ volunteers|discgolf\ ticket\ benefits\ for\ volunteers|discgolf\ ticket\ benefits\?|discgolf\ ticket\ benefits:|discgolf\ ticket\ benefits\.|discgolf\ ticket\ benefits!|discgolf\ ticket\ benefits\)|discgolf\ ticket\ benefit\ included\ for\ all|employees\ discgolf\ ticket\ benefit|employees\ discgolf\ ticket\ benefits|a\ discgolf\ ticket\ benefit\ for\ employees|a\ discgolf\ ticket\ benefit\ for\ staff|the\ discgolf\ ticket\ benefit\ for\ employees|the\ discgolf\ ticket\ benefit\ for\ staff|discgolf\ ticket\ benefit\ for\ the\ whole\ team|discgolf\ ticket\ benefits\ for\ the\ whole\ team|discgolf\ ticket\ benefit\ for\ everybody|discgolf\ ticket\ benefits\ for\ everybody|paid\ discgolf\ ticket\ benefit|paid\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ reimbursement|discgolf\ ticket\ benefits\ reimbursement|discgolf\ ticket\ benefit\ for\ new\ staff|discgolf\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ discgolf\ ticket\ benefit|includes\ generous\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ for\ new\ employees|discgolf\ ticket\ benefits\ for\ new\ employees|discgolf\ ticket\ benefit\ for\ all|discgolf\ ticket\ benefits\ for\ all|discgolf\ ticket\ benefit\ for\ the\ staff|discgolf\ ticket\ benefits\ for\ the\ staff|discgolf\ ticket\ benefit\ for\ the\ employees|discgolf\ ticket\ benefits\ for\ the\ employees|discgolf\ ticket\ benefit\ for\ people|discgolf\ ticket\ benefits\ for\ people|discgolf\ ticket\ benefit\ for\ the\ office|discgolf\ ticket\ benefits\ for\ the\ office|offers\ discgolf\ ticket\ benefit|offers\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ at\ no\ cost|discgolf\ ticket\ benefits\ at\ no\ cost|discgolf\ ticket\ benefit\ annually|discgolf\ ticket\ benefits\ annually|discgolf\ ticket\ benefit\ yearly|discgolf\ ticket\ benefits\ yearly|discgolf\ ticket\ benefit\ for\ staff\ members|discgolf\ ticket\ benefits\ for\ staff\ members|discgolf\ ticket\ benefit\ of\ \$75|discgolf\ ticket\ benefit\ of\ \$150|discgolf\ ticket\ benefit\ of\ \$1000|yearly\ discgolf\ ticket\ benefit|yearly\ discgolf\ ticket\ benefits|we\ offer\ a\ discgolf\ ticket\ benefit|we\ offer\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ applies|discgolf\ ticket\ benefits\ apply|discgolf\ ticket\ benefit\ eligibility|discgolf\ ticket\ benefits\ eligibility|discgolf\ ticket\ benefit\ for\ freelancers|discgolf\ ticket\ benefits\ for\ freelancers|discgolf\ ticket\ benefit\ for\ gig\ workers|discgolf\ ticket\ benefit\ for\ shift\ workers|discgolf\ ticket\ benefit\ for\ night\ staff|discgolf\ ticket\ benefit\ for\ weekend\ staff|discgolf\ ticket\ benefit\ for\ hourly\ staff|discgolf\ ticket\ benefit\ for\ managers|discgolf\ ticket\ benefit\ for\ directors|discgolf\ ticket\ benefit\ for\ drivers|discgolf\ ticket\ benefit\ for\ nurses|discgolf\ ticket\ benefit\ for\ trainees|discgolf\ ticket\ benefit\ for\ part\-time\ workers|discgolf\ ticket\ benefits\ for\ part\-time\ workers|discgolf\ ticket\ benefit\ for\ full\-time\ workers|discgolf\ ticket\ benefits\ for\ full\-time\ workers|discgolf\ ticket\ benefit\ for\ our\ contractors|discgolf\ ticket\ benefits\ for\ our\ contractors|discgolf\ ticket\ benefit\ of\ \$250|discgolf\ ticket\ benefit\ of\ \$300|discgolf\ ticket\ benefit\ worth\ \$100|discgolf\ ticket\ benefit\ worth\ \$500|discgolf\ ticket\ benefit\ up\ to\ \$100|discgolf\ ticket\ benefits\ up\ to\ \$100|discgolf\ ticket\ benefit\ \(monthly\)|discgolf\ ticket\ benefits\ \(monthly\)|discgolf\ ticket\ benefit\ \(remote\)|discgolf\ ticket\ benefit\ \(for\ employees\)|discgolf\ ticket\ benefit\ subsidy|discgolf\ ticket\ benefit\ discount|discgolf\ ticket\ benefit\ voucher|subsidized\ discgolf\ ticket\ benefit|subsidized\ discgolf\ ticket\ benefits|company\ discgolf\ ticket\ benefit|company\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ –\ program|discgolf\ ticket\ benefit\ –\ included|discgolf\ ticket\ benefit!!|discgolf\ ticket\ benefits!!|discgolf\ ticket\ benefit!\?|discgolf\ ticket\ benefit\ for\ students|discgolf\ ticket\ benefits\ for\ students|discgolf\ ticket\ benefit\ for\ learners|discgolf\ ticket\ benefits\ for\ learners|discgolf\ ticket\ benefit\ for\ pupils|discgolf\ ticket\ benefit\ for\ teachers|discgolf\ ticket\ benefit\ for\ parents|discgolf\ ticket\ benefit\ for\ graduates|discgolf\ ticket\ benefit\ for\ alumni|discgolf\ ticket\ benefit\ for\ a\ student|student\ discgolf\ ticket\ benefit|student\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ credit|discgolf\ ticket\ benefits\ credit|discgolf\ ticket\ benefit\ credits|discgolf\ ticket\ benefit\ worth\ \$250|discgolf\ ticket\ benefits\ worth\ \$250|discgolf\ ticket\ benefit\ worth\ \$50|discgolf\ ticket\ benefit\ worth\ \$200|discgolf\ ticket\ benefit\ worth\ \$75|discgolf\ ticket\ benefit\ worth\ \$150|discgolf\ ticket\ benefit\ of\ \$500|discgolf\ ticket\ benefits\ of\ \$500|discgolf\ ticket\ benefit\ up\ to\ \$250|discgolf\ ticket\ benefits\ up\ to\ \$250|discgolf\ ticket\ benefit\ allowance|discgolf\ ticket\ benefits\ allowance|discgolf\ ticket\ benefit\ cashback|discgolf\ ticket\ benefit\ rebate|discgolf\ ticket\ benefit\ refund|discgolf\ ticket\ benefit\-programs|discgolf\ ticket\ benefits\-programs|discgolf\ ticket\ benefit\-plans|discgolf\ ticket\ benefit\-packages|discgolf\ ticket\ benefit–program|discgolf\ ticket\ benefit–programs|discgolf\ ticket\ benefit–plan|discgolf\ ticket\ benefit–plans|discgolf\ ticket\ benefit–package|discgolf\ ticket\ benefit–packages|discgolf\ ticket\ benefits–program|discgolf\ ticket\ benefits–programs|discgolf\ ticket\ benefit—program|discgolf\ ticket\ benefit—programs|discgolf\ ticket\ benefit—plan|discgolf\ ticket\ benefit—package|discgolf\ ticket\ benefit\ \(staff\)|discgolf\ ticket\ benefits\ \(staff\)|discgolf\ ticket\ benefit\ \(employees\)|discgolf\ ticket\ benefit\ \(team\)|discgolf\ ticket\ benefit\ \(all\ staff\)|discgolf\ ticket\ benefit\ \(everyone\)|discgolf\ ticket\ benefit\ \(for\ staff\)|no\ discgolf\ ticket\ benefit|no\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ policy|discgolf\ ticket\ benefits\ policy|discgolf\ ticket\ benefit\ policies|discgolf\ ticket\ benefits–plan|discgolf\ ticket\ benefits–plans|discgolf\ ticket\ benefits–package|discgolf\ ticket\ benefits–packages|discgolf\ ticket\ benefits—program|discgolf\ ticket\ benefits—programs|discgolf\ ticket\ benefits—plan|discgolf\ ticket\ benefits—plans|discgolf\ ticket\ benefits—package|discgolf\ ticket\ benefits—packages|discgolf\ ticket\ benefit—plans|discgolf\ ticket\ benefit—packages|discgolf\ ticket\ benefit\-perk|discgolf\ ticket\ benefit\-perks|discgolf\ ticket\ benefits\-perk|discgolf\ ticket\ benefit\-scheme|discgolf\ ticket\ benefit\-schemes|discgolf\ ticket\ benefit\-option|discgolf\ ticket\ benefit\-options|discgolf\ ticket\ benefit\-policy|discgolf\ ticket\ benefit\-policies|discgolf\ ticket\ benefit\-entitlement|discgolf\ ticket\ benefit\-reimbursement|discgolf\ ticket\ benefit\-stipend|discgolf\ ticket\ benefit\-allowance|a\ discgolf\ ticket\ benefit\ plan|a\ discgolf\ ticket\ benefit\ plans|a\ discgolf\ ticket\ benefit\ package|a\ discgolf\ ticket\ benefit\ packages|a\ discgolf\ ticket\ benefits\ plan|a\ discgolf\ ticket\ benefits\ package|a\ discgolf\ ticket\ benefit\ perk|a\ discgolf\ ticket\ benefit\ scheme|a\ discgolf\ ticket\ benefit\ policy|the\ discgolf\ ticket\ benefit\ plan|the\ discgolf\ ticket\ benefit\ package|the\ discgolf\ ticket\ benefits\ plan|the\ discgolf\ ticket\ benefits\ package|the\ discgolf\ ticket\ benefit\ perk|the\ discgolf\ ticket\ benefit\ scheme|discgolf\ ticket\ benefit\ today|discgolf\ ticket\ benefits\ today|discgolf\ ticket\ benefit\ now|discgolf\ ticket\ benefits\ now|discgolf\ ticket\ benefit\ plan\ today|discgolf\ ticket\ benefit\ program\ today|discgolf\ ticket\ benefit\ of\ \$400|discgolf\ ticket\ benefits\ of\ \$400|discgolf\ ticket\ benefit\ worth\ \$400|discgolf\ ticket\ benefits\ worth\ \$400|discgolf\ ticket\ benefit\ up\ to\ \$400|discgolf\ ticket\ benefits\ up\ to\ \$400|discgolf\ ticket\ benefit\ of\ \$600|discgolf\ ticket\ benefits\ of\ \$600|discgolf\ ticket\ benefit\ worth\ \$600|discgolf\ ticket\ benefits\ worth\ \$600|discgolf\ ticket\ benefit\ up\ to\ \$600|discgolf\ ticket\ benefits\ up\ to\ \$600|discgolf\ ticket\ benefit\ of\ \$800|discgolf\ ticket\ benefits\ of\ \$800|discgolf\ ticket\ benefit\ worth\ \$800|discgolf\ ticket\ benefits\ worth\ \$800|discgolf\ ticket\ benefit\ up\ to\ \$800|discgolf\ ticket\ benefits\ up\ to\ \$800|discgolf\ ticket\ benefit\ for\ dads|discgolf\ ticket\ benefits\ for\ dads|discgolf\ ticket\ benefit\ for\ fathers|discgolf\ ticket\ benefits\ for\ fathers|discgolf\ ticket\ benefits\ for\ parents|discgolf\ ticket\ benefit\ for\ crew|discgolf\ ticket\ benefits\ for\ crew|discgolf\ ticket\ benefit\ for\ aides|discgolf\ ticket\ benefits\ for\ aides|discgolf\ ticket\ benefit\ for\ temps|discgolf\ ticket\ benefits\ for\ temps|discgolf\ ticket\ benefit\ for\ helpers|discgolf\ ticket\ benefits\ for\ helpers|discgolf\ ticket\ benefit\ for\ apprentices|discgolf\ ticket\ benefits\ for\ apprentices|discgolf\ ticket\ benefit\ for\ applicants|discgolf\ ticket\ benefits\ for\ applicants|discgolf\ ticket\ benefit\ for\ candidates|discgolf\ ticket\ benefits\ for\ candidates|discgolf\ ticket\ benefit\ for\ executives|discgolf\ ticket\ benefits\ for\ executives|discgolf\ ticket\ benefit\ bonus|discgolf\ ticket\ benefits\ bonus|discgolf\ ticket\ benefit\ grant|discgolf\ ticket\ benefits\ grant|discgolf\ ticket\ benefit\ points|discgolf\ ticket\ benefits\ points|discgolf\ ticket\ benefit\ reward|discgolf\ ticket\ benefits\ reward|discgolf\ ticket\ benefit\ coverage|discgolf\ ticket\ benefits\ coverage|discgolf\ ticket\ benefit\ fund|discgolf\ ticket\ benefits\ fund|discgolf\ ticket\ benefit\ support|discgolf\ ticket\ benefits\ support|additional\ discgolf\ ticket\ benefit|additional\ discgolf\ ticket\ benefits|extra\ discgolf\ ticket\ benefit|extra\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ \$400|discgolf\ ticket\ benefits\ \$400|discgolf\ ticket\ benefit\ \$600|discgolf\ ticket\ benefits\ \$600|discgolf\ ticket\ benefit\ \$800|discgolf\ ticket\ benefits\ \$800|discgolf\ ticket\ benefit\ \$900|discgolf\ ticket\ benefits\ \$900|discgolf\ ticket\ benefit\ of\ \$900|discgolf\ ticket\ benefits\ of\ \$900|discgolf\ ticket\ benefit\ worth\ \$900|discgolf\ ticket\ benefits\ worth\ \$900|discgolf\ ticket\ benefit\ up\ to\ \$900|discgolf\ ticket\ benefits\ up\ to\ \$900|discgolf\ ticket\ benefit\ for\ moms|discgolf\ ticket\ benefits\ for\ moms|discgolf\ ticket\ benefit\ for\ mothers|discgolf\ ticket\ benefits\ for\ mothers|discgolf\ ticket\ benefit\ for\ kids|discgolf\ ticket\ benefits\ for\ kids|discgolf\ ticket\ benefit\ for\ children|discgolf\ ticket\ benefits\ for\ children|discgolf\ ticket\ benefit\ for\ seniors|discgolf\ ticket\ benefits\ for\ seniors|discgolf\ ticket\ benefit\ for\ retirees|discgolf\ ticket\ benefits\ for\ retirees|discgolf\ ticket\ benefit\ for\ veterans|discgolf\ ticket\ benefits\ for\ veterans|discgolf\ ticket\ benefit\ for\ spouses|discgolf\ ticket\ benefits\ for\ spouses|discgolf\ ticket\ benefit\ for\ partners|discgolf\ ticket\ benefits\ for\ partners|discgolf\ ticket\ benefit\ for\ families|discgolf\ ticket\ benefits\ for\ families|discgolf\ ticket\ benefit\ for\ dependents|discgolf\ ticket\ benefits\ for\ dependents|discgolf\ ticket\ benefit\ card|discgolf\ ticket\ benefits\ card|discgolf\ ticket\ benefit\ pass|discgolf\ ticket\ benefits\ pass|discgolf\ ticket\ benefit\ access|discgolf\ ticket\ benefits\ access|discgolf\ ticket\ benefit\ entry|discgolf\ ticket\ benefits\ entry|discgolf\ ticket\ benefit\ \$1000|discgolf\ ticket\ benefits\ \$1000|discgolf\ ticket\ benefit\ worth\ \$1000|discgolf\ ticket\ benefits\ worth\ \$1000|discgolf\ ticket\ benefit\ up\ to\ \$1000|discgolf\ ticket\ benefits\ up\ to\ \$1000|discgolf\ ticket\ benefit\ \$125|discgolf\ ticket\ benefits\ \$125|discgolf\ ticket\ benefit\ \$175|discgolf\ ticket\ benefits\ \$175|discgolf\ ticket\ benefit\ for\ grandparents|discgolf\ ticket\ benefits\ for\ grandparents|discgolf\ ticket\ benefit\ for\ toddlers|discgolf\ ticket\ benefits\ for\ toddlers|discgolf\ ticket\ benefit\ for\ infants|discgolf\ ticket\ benefits\ for\ infants|discgolf\ ticket\ benefit\ for\ babies|discgolf\ ticket\ benefits\ for\ babies|discgolf\ ticket\ benefit\ for\ teens|discgolf\ ticket\ benefits\ for\ teens|discgolf\ ticket\ benefit\ for\ teenagers|discgolf\ ticket\ benefits\ for\ teenagers|discgolf\ ticket\ benefit\ for\ adults|discgolf\ ticket\ benefits\ for\ adults|discgolf\ ticket\ benefit\ for\ women|discgolf\ ticket\ benefits\ for\ women|discgolf\ ticket\ benefit\ for\ men|discgolf\ ticket\ benefits\ for\ men|discgolf\ ticket\ benefit\ for\ girls|discgolf\ ticket\ benefits\ for\ girls|discgolf\ ticket\ benefit\ for\ boys|discgolf\ ticket\ benefits\ for\ boys|discgolf\ ticket\ benefit\ ticket|discgolf\ ticket\ benefits\ ticket|discgolf\ ticket\ benefits\ voucher|discgolf\ ticket\ benefit\ membership|discgolf\ ticket\ benefits\ membership|discgolf\ ticket\ benefit\ subscription|discgolf\ ticket\ benefits\ subscription|discgolf\ ticket\ benefit\ \$1500|discgolf\ ticket\ benefits\ \$1500|discgolf\ ticket\ benefit\ worth\ \$1500|discgolf\ ticket\ benefits\ worth\ \$1500|discgolf\ ticket\ benefit\ up\ to\ \$1500|discgolf\ ticket\ benefits\ up\ to\ \$1500|discgolf\ ticket\ benefit\ \$225|discgolf\ ticket\ benefits\ \$225|discgolf\ ticket\ benefit\ \$275|discgolf\ ticket\ benefits\ \$275|discgolf\ ticket\ benefit\ is\ included|discgolf\ ticket\ benefits\ are\ included|discgolf\ ticket\ benefit\ is\ provided|discgolf\ ticket\ benefits\ are\ provided|discgolf\ ticket\ benefit\ \-\ included|discgolf\ ticket\ benefits\ \-\ included|discgolf\ ticket\ benefit\ \-\ provided|discgolf\ ticket\ benefits\ \-\ provided|a\ monthly\ discgolf\ ticket\ benefit|a\ monthly\ discgolf\ ticket\ benefits|the\ monthly\ discgolf\ ticket\ benefit|discgolf\ ticket\ benefit\ per\ month|discgolf\ ticket\ benefits\ per\ month|discgolf\ ticket\ benefit\ per\ year|discgolf\ ticket\ benefits\ per\ year|discgolf\ ticket\ benefit\ \(worth\ \$100\)|discgolf\ ticket\ benefits\ \(worth\ \$100\)|discgolf\ ticket\ benefit\ \&\ more|discgolf\ ticket\ benefits\ \&\ more|discgolf\ ticket\ benefit\ from\ day\ one|discgolf\ ticket\ benefits\ from\ day\ one|discgolf\ ticket\ benefit\ for\ every\ employee|discgolf\ ticket\ benefits\ for\ every\ employee|discgolf\ ticket\ benefit\ for\ each\ employee|discgolf\ ticket\ benefits\ for\ each\ employee|discgolf\ ticket\ benefit\ for\ every\ worker|discgolf\ ticket\ benefits\ for\ every\ worker|discgolf\ ticket\ benefit\ for\ each\ worker|discgolf\ ticket\ benefits\ for\ each\ worker|discgolf\ ticket\ benefit\ for\ employee|discgolf\ ticket\ benefits\ for\ employee|discgolf\ ticket\ benefit\ for\ worker|discgolf\ ticket\ benefits\ for\ worker|discgolf\ ticket\ benefit\ for\ all\ the\ staff|discgolf\ ticket\ benefits\ for\ all\ the\ staff|discgolf\ ticket\ benefit\ for\ all\ the\ employees|discgolf\ ticket\ benefits\ for\ all\ the\ employees|discgolf\ ticket\ benefit\ perks|discgolf\ ticket\ benefits\ perks|discgolf\ ticket\ benefit\ weekly|discgolf\ ticket\ benefits\ weekly|discgolf\ ticket\ benefit\ \$700|discgolf\ ticket\ benefits\ \$700|discgolf\ ticket\ benefit\ \$500|discgolf\ ticket\ benefits\ \$500|discgolf\ ticket\ benefit\ worth\ \$950|discgolf\ ticket\ benefits\ worth\ \$950|discgolf\ ticket\ benefit\ worth\ \$700|discgolf\ ticket\ benefits\ worth\ \$700|discgolf\ ticket\ benefit\ up\ to\ \$700|discgolf\ ticket\ benefits\ up\ to\ \$700|discgolf\ ticket\ benefit\ for\ sons|discgolf\ ticket\ benefits\ for\ sons|discgolf\ ticket\ benefit\ for\ daughters|discgolf\ ticket\ benefits\ for\ daughters|discgolf\ ticket\ benefit\ for\ siblings|discgolf\ ticket\ benefits\ for\ siblings|discgolf\ ticket\ benefit\ for\ brothers|discgolf\ ticket\ benefits\ for\ brothers|discgolf\ ticket\ benefit\ for\ sisters|discgolf\ ticket\ benefits\ for\ sisters|discgolf\ ticket\ benefit\ for\ husbands|discgolf\ ticket\ benefits\ for\ husbands|discgolf\ ticket\ benefit\ for\ wives|discgolf\ ticket\ benefits\ for\ wives|discgolf\ ticket\ benefit\ for\ grandchildren|discgolf\ ticket\ benefits\ for\ grandchildren|discgolf\ ticket\ benefit\ for\ nieces|discgolf\ ticket\ benefits\ for\ nieces|discgolf\ ticket\ benefit\ for\ nephews|discgolf\ ticket\ benefits\ for\ nephews|discgolf\ ticket\ benefit\ for\ uncles|discgolf\ ticket\ benefits\ for\ uncles|discgolf\ ticket\ benefit\ for\ aunts|discgolf\ ticket\ benefits\ for\ aunts|discgolf\ ticket\ benefit\ for\ cousins|discgolf\ ticket\ benefits\ for\ cousins|discgolf\ ticket\ benefit\ wallet|discgolf\ ticket\ benefits\ wallet|discgolf\ ticket\ benefit\ gift|discgolf\ ticket\ benefits\ gift|discgolf\ ticket\ benefit\ coupon|discgolf\ ticket\ benefits\ coupon|discgolf\ ticket\ benefit\ deal|discgolf\ ticket\ benefits\ deal|discgolf\ ticket\ benefit\ credit\ card|discgolf\ ticket\ benefits\ credit\ card|discgolf\ ticket\ benefit\ gift\ card|discgolf\ ticket\ benefits\ gift\ card|discgolf\ ticket\ benefit\ \$2000|discgolf\ ticket\ benefits\ \$2000|discgolf\ ticket\ benefit\ worth\ \$2000|discgolf\ ticket\ benefits\ worth\ \$2000|discgolf\ ticket\ benefit\ up\ to\ \$2000|discgolf\ ticket\ benefits\ up\ to\ \$2000|discgolf\ ticket\ benefit\ \$325|discgolf\ ticket\ benefits\ \$325|discgolf\ ticket\ benefit\ \$375|discgolf\ ticket\ benefits\ \$375|discgolf\ ticket\ benefit…|discgolf\ ticket\ benefits…|discgolf\ ticket\ benefit\ …|discgolf\ ticket\ benefits\ …|discgolf\ ticket\ benefit\-|discgolf\ ticket\ benefits\-|discgolf\ ticket\ benefit\ \-|discgolf\ ticket\ benefits\ \-|discgolf\ ticket\ benefit–|discgolf\ ticket\ benefits–|discgolf\ ticket\ benefit—|discgolf\ ticket\ benefits—|discgolf\ ticket\ benefit\ wallet\ for\ employees|discgolf\ ticket\ benefits\ wallet\ for\ employees|discgolf\ ticket\ benefit\ wallet\ for\ staff|discgolf\ ticket\ benefits\ wallet\ for\ staff|discgolf\ ticket\ benefit\ for\ in\-laws|discgolf\ ticket\ benefits\ for\ in\-laws|discgolf\ ticket\ benefit\ for\ stepchildren|discgolf\ ticket\ benefits\ for\ stepchildren|discgolf\ ticket\ benefit\ for\ stepkids|discgolf\ ticket\ benefits\ for\ stepkids|discgolf\ ticket\ benefit\ for\ foster\ children|discgolf\ ticket\ benefits\ for\ foster\ children|discgolf\ ticket\ benefit\ for\ adopted\ children|discgolf\ ticket\ benefits\ for\ adopted\ children|discgolf\ ticket\ benefit\ for\ godchildren|discgolf\ ticket\ benefits\ for\ godchildren|discgolf\ ticket\ benefit\ for\ grandsons|discgolf\ ticket\ benefits\ for\ grandsons|discgolf\ ticket\ benefit\ for\ granddaughters|discgolf\ ticket\ benefits\ for\ granddaughters|discgolf\ ticket\ benefit\ for\ great\-grandchildren|discgolf\ ticket\ benefits\ for\ great\-grandchildren|discgolf\ ticket\ benefit\ for\ parents\-in\-law|discgolf\ ticket\ benefits\ for\ parents\-in\-law|discgolf\ ticket\ benefit\ for\ mothers\-in\-law|discgolf\ ticket\ benefits\ for\ mothers\-in\-law|discgolf\ ticket\ benefit\ for\ fathers\-in\-law|discgolf\ ticket\ benefits\ for\ fathers\-in\-law|discgolf\ ticket\ benefit\ for\ sisters\-in\-law|discgolf\ ticket\ benefits\ for\ sisters\-in\-law|discgolf\ ticket\ benefit\ for\ brothers\-in\-law|discgolf\ ticket\ benefits\ for\ brothers\-in\-law|discgolf\ ticket\ benefit\ check|discgolf\ ticket\ benefits\ check|discgolf\ ticket\ benefit\ payout|discgolf\ ticket\ benefits\ payout|discgolf\ ticket\ benefit\ app|discgolf\ ticket\ benefits\ app|discgolf\ ticket\ benefit\ portal|discgolf\ ticket\ benefits\ portal|discgolf\ ticket\ benefit\ account|discgolf\ ticket\ benefits\ account|discgolf\ ticket\ benefit\ balance|discgolf\ ticket\ benefits\ balance|discgolf\ ticket\ benefit\ \$2500|discgolf\ ticket\ benefits\ \$2500|discgolf\ ticket\ benefit\ worth\ \$2500|discgolf\ ticket\ benefits\ worth\ \$2500|discgolf\ ticket\ benefit\ up\ to\ \$2500|discgolf\ ticket\ benefits\ up\ to\ \$2500|discgolf\ ticket\ benefit\ \$100|discgolf\ ticket\ benefits\ \$100|discgolf\ ticket\ benefit\ \$425|discgolf\ ticket\ benefits\ \$425|discgolf\ ticket\ benefit\ \$475|discgolf\ ticket\ benefits\ \$475|discgolf\ ticket\ benefit\ each\ month|discgolf\ ticket\ benefits\ each\ month|discgolf\ ticket\ benefit\ every\ month|discgolf\ ticket\ benefits\ every\ month|discgolf\ ticket\ benefit\ each\ year|discgolf\ ticket\ benefits\ each\ year|discgolf\ ticket\ benefit\ every\ year|discgolf\ ticket\ benefits\ every\ year|discgolf\ ticket\ benefit\ each\ week|discgolf\ ticket\ benefits\ each\ week|discgolf\ ticket\ benefit\ every\ week|discgolf\ ticket\ benefits\ every\ week|discgolf\ ticket\ benefit\ each\ day|discgolf\ ticket\ benefits\ each\ day|discgolf\ ticket\ benefit\ every\ day|discgolf\ ticket\ benefits\ every\ day|discgolf\ ticket\ benefit\ per\ week|discgolf\ ticket\ benefits\ per\ week|discgolf\ ticket\ benefit\ per\ day|discgolf\ ticket\ benefits\ per\ day|discgolf\ ticket\ benefit;|discgolf\ ticket\ benefits;|discgolf\ ticket\ benefit,|discgolf\ ticket\ benefits,|discgolf\ ticket\ benefit\ check\ for\ employees|discgolf\ ticket\ benefits\ check\ for\ employees|discgolf\ ticket\ benefit\ account\ for\ staff|discgolf\ ticket\ benefits\ account\ for\ staff|free\ discgolf\ ticket\ benefits\ for\ all\ staff|free\ discgolf\ ticket\ benefit\ for\ all\ employees|free\ discgolf\ ticket\ benefits\ for\ all\ employees|free\ discgolf\ ticket\ benefits\ for\ team|free\ discgolf\ ticket\ benefit\ for\ volunteers|free\ discgolf\ ticket\ benefits\ for\ volunteers|free\ discgolf\ ticket\ benefit\ for\ workers|free\ discgolf\ ticket\ benefits\ for\ workers|free\ discgolf\ ticket\ benefit\ for\ everyone|free\ discgolf\ ticket\ benefits\ for\ everyone|free\ discgolf\ ticket\ benefit\ for\ team\ members|free\ discgolf\ ticket\ benefits\ for\ team\ members|free\ discgolf\ ticket\ benefit\ for\ colleagues|free\ discgolf\ ticket\ benefits\ for\ colleagues|includes\ discgolf\ ticket\ benefit\ for\ staff|includes\ discgolf\ ticket\ benefits\ for\ staff|includes\ discgolf\ ticket\ benefit\ for\ employees|includes\ discgolf\ ticket\ benefits\ for\ employees|includes\ discgolf\ ticket\ benefit\ for\ all\ staff|includes\ discgolf\ ticket\ benefits\ for\ all\ staff|includes\ discgolf\ ticket\ benefit\ for\ all\ employees|includes\ discgolf\ ticket\ benefits\ for\ all\ employees|includes\ discgolf\ ticket\ benefit\ for\ team|includes\ discgolf\ ticket\ benefits\ for\ team|includes\ discgolf\ ticket\ benefit\ for\ volunteers|includes\ discgolf\ ticket\ benefits\ for\ volunteers|includes\ discgolf\ ticket\ benefit\ for\ workers|includes\ discgolf\ ticket\ benefits\ for\ workers|includes\ discgolf\ ticket\ benefit\ for\ everyone|includes\ discgolf\ ticket\ benefits\ for\ everyone|includes\ discgolf\ ticket\ benefit\ for\ team\ members|includes\ discgolf\ ticket\ benefits\ for\ team\ members|includes\ discgolf\ ticket\ benefit\ for\ colleagues|includes\ discgolf\ ticket\ benefits\ for\ colleagues|with\ discgolf\ ticket\ benefit\ for\ staff|with\ discgolf\ ticket\ benefits\ for\ staff|with\ discgolf\ ticket\ benefit\ for\ employees|with\ discgolf\ ticket\ benefits\ for\ employees|with\ discgolf\ ticket\ benefit\ for\ all\ staff|with\ discgolf\ ticket\ benefits\ for\ all\ staff|with\ discgolf\ ticket\ benefit\ for\ all\ employees|with\ discgolf\ ticket\ benefits\ for\ all\ employees|with\ discgolf\ ticket\ benefit\ for\ team|with\ discgolf\ ticket\ benefits\ for\ team|with\ discgolf\ ticket\ benefit\ for\ volunteers|with\ discgolf\ ticket\ benefits\ for\ volunteers|with\ discgolf\ ticket\ benefit\ for\ workers|with\ discgolf\ ticket\ benefits\ for\ workers|with\ discgolf\ ticket\ benefit\ for\ everyone|with\ discgolf\ ticket\ benefits\ for\ everyone|with\ discgolf\ ticket\ benefit\ for\ team\ members|with\ discgolf\ ticket\ benefits\ for\ team\ members|with\ discgolf\ ticket\ benefit\ for\ colleagues|with\ discgolf\ ticket\ benefits\ for\ colleagues|our\ discgolf\ ticket\ benefits\ for\ employees|our\ discgolf\ ticket\ benefit\ for\ all\ staff|our\ discgolf\ ticket\ benefits\ for\ all\ staff|our\ discgolf\ ticket\ benefit\ for\ all\ employees|our\ discgolf\ ticket\ benefits\ for\ all\ employees|our\ discgolf\ ticket\ benefits\ for\ team|our\ discgolf\ ticket\ benefit\ for\ volunteers|our\ discgolf\ ticket\ benefits\ for\ volunteers|our\ discgolf\ ticket\ benefit\ for\ workers|our\ discgolf\ ticket\ benefits\ for\ workers|our\ discgolf\ ticket\ benefit\ for\ everyone|our\ discgolf\ ticket\ benefits\ for\ everyone|our\ discgolf\ ticket\ benefit\ for\ team\ members|our\ discgolf\ ticket\ benefits\ for\ team\ members|our\ discgolf\ ticket\ benefit\ for\ colleagues|our\ discgolf\ ticket\ benefits\ for\ colleagues|your\ discgolf\ ticket\ benefits\ for\ staff|your\ discgolf\ ticket\ benefit\ for\ employees|your\ discgolf\ ticket\ benefits\ for\ employees|your\ discgolf\ ticket\ benefit\ for\ all\ staff|your\ discgolf\ ticket\ benefits\ for\ all\ staff|your\ discgolf\ ticket\ benefit\ for\ all\ employees|your\ discgolf\ ticket\ benefits\ for\ all\ employees|your\ discgolf\ ticket\ benefit\ for\ team|your\ discgolf\ ticket\ benefits\ for\ team|your\ discgolf\ ticket\ benefit\ for\ volunteers|your\ discgolf\ ticket\ benefits\ for\ volunteers|your\ discgolf\ ticket\ benefit\ for\ workers|your\ discgolf\ ticket\ benefits\ for\ workers|your\ discgolf\ ticket\ benefit\ for\ everyone|your\ discgolf\ ticket\ benefits\ for\ everyone|your\ discgolf\ ticket\ benefit\ for\ team\ members|your\ discgolf\ ticket\ benefits\ for\ team\ members|your\ discgolf\ ticket\ benefit\ for\ colleagues|your\ discgolf\ ticket\ benefits\ for\ colleagues|discgolf\ ticket\ benefit\ for\ widows|discgolf\ ticket\ benefits\ for\ widows|discgolf\ ticket\ benefit\ for\ widowers|discgolf\ ticket\ benefits\ for\ widowers|discgolf\ ticket\ benefit\ for\ orphans|discgolf\ ticket\ benefits\ for\ orphans|discgolf\ ticket\ benefit\ for\ foster\ parents|discgolf\ ticket\ benefits\ for\ foster\ parents|discgolf\ ticket\ benefit\ for\ single\ parents|discgolf\ ticket\ benefits\ for\ single\ parents|discgolf\ ticket\ benefit\ for\ new\ parents|discgolf\ ticket\ benefits\ for\ new\ parents|discgolf\ ticket\ benefit\ for\ expecting\ mothers|discgolf\ ticket\ benefits\ for\ expecting\ mothers|discgolf\ ticket\ benefit\ for\ pregnant\ women|discgolf\ ticket\ benefits\ for\ pregnant\ women|discgolf\ ticket\ benefit\ helpline|discgolf\ ticket\ benefits\ helpline|discgolf\ ticket\ benefit\ hotline|discgolf\ ticket\ benefits\ hotline|discgolf\ ticket\ benefit\ center|discgolf\ ticket\ benefits\ center|discgolf\ ticket\ benefit\ centre|discgolf\ ticket\ benefits\ centre|discgolf\ ticket\ benefit\ office|discgolf\ ticket\ benefits\ office|discgolf\ ticket\ benefit\ desk|discgolf\ ticket\ benefits\ desk|discgolf\ ticket\ benefit\ line|discgolf\ ticket\ benefits\ line|discgolf\ ticket\ benefit\ \$3000|discgolf\ ticket\ benefits\ \$3000|discgolf\ ticket\ benefit\ worth\ \$3000|discgolf\ ticket\ benefits\ worth\ \$3000|discgolf\ ticket\ benefit\ up\ to\ \$3000|discgolf\ ticket\ benefits\ up\ to\ \$3000|discgolf\ ticket\ benefit\ \$525|discgolf\ ticket\ benefits\ \$525|discgolf\ ticket\ benefit\ \$575|discgolf\ ticket\ benefits\ \$575|discgolf\ ticket\ benefit\ twice\ a\ month|discgolf\ ticket\ benefits\ twice\ a\ month|discgolf\ ticket\ benefit\ twice\ a\ year|discgolf\ ticket\ benefits\ twice\ a\ year|discgolf\ ticket\ benefit\ once\ a\ month|discgolf\ ticket\ benefits\ once\ a\ month|discgolf\ ticket\ benefit\ once\ a\ year|discgolf\ ticket\ benefits\ once\ a\ year|discgolf\ ticket\ benefit\.\.|discgolf\ ticket\ benefits\.\.|free\ discgolf\-ticket\ benefit|free\ discgolf\-ticket\ benefits|includes\ discgolf\-ticket\ benefit|includes\ discgolf\-ticket\ benefits|with\ discgolf\-ticket\ benefit|with\ discgolf\-ticket\ benefits|our\ discgolf\-ticket\ benefit|our\ discgolf\-ticket\ benefits|your\ discgolf\-ticket\ benefit|your\ discgolf\-ticket\ benefits|a\ discgolf\-ticket\ benefits|the\ discgolf\-ticket\ benefit|monthly\ discgolf\-ticket\ benefit|monthly\ discgolf\-ticket\ benefits|annual\ discgolf\-ticket\ benefit|annual\ discgolf\-ticket\ benefits|generous\ discgolf\-ticket\ benefit|generous\ discgolf\-ticket\ benefits|paid\ discgolf\-ticket\ benefit|paid\ discgolf\-ticket\ benefits|discgolf\-ticket\ benefits\ for\ employees|discgolf\-ticket\ benefits\ for\ all\ staff|discgolf\-ticket\ benefits\ for\ all\ employees|discgolf\-ticket\ benefits\ for\ team|discgolf\-ticket\ benefit\ for\ volunteers|discgolf\-ticket\ benefits\ for\ volunteers|discgolf\-ticket\ benefit\ for\ workers|discgolf\-ticket\ benefits\ for\ workers|discgolf\-ticket\ benefit\ for\ everyone|discgolf\-ticket\ benefits\ for\ everyone|discgolf\-ticket\ benefit\ for\ team\ members|discgolf\-ticket\ benefits\ for\ team\ members|discgolf\-ticket\ benefit\ for\ colleagues|discgolf\-ticket\ benefits\ for\ colleagues|discgolf\-ticket\ benefit\ for\ contractors|discgolf\-ticket\ benefits\ for\ contractors|discgolf\-ticket\ benefit\ for\ interns|discgolf\-ticket\ benefits\ for\ interns|discgolf\-ticket\ benefit\ package|discgolf\-ticket\ benefits\ package|discgolf\-ticket\ benefit\ scheme|discgolf\-ticket\ benefits\ scheme|discgolf\-ticket\ benefit\ policy|discgolf\-ticket\ benefits\ policy|discgolf\-ticket\ benefit\ perk|discgolf\-ticket\ benefits\ perk|discgolf\-ticket\ benefit\ options|discgolf\-ticket\ benefits\ options|discgolf\ ticket\ benefit\ \$3500|discgolf\ ticket\ benefits\ \$3500|discgolf\ ticket\ benefit\ worth\ \$3500|discgolf\ ticket\ benefits\ worth\ \$3500|discgolf\ ticket\ benefit\ up\ to\ \$3500|discgolf\ ticket\ benefits\ up\ to\ \$3500|discgolf\ ticket\ benefit\ \$625|discgolf\ ticket\ benefits\ \$625|discgolf\ ticket\ benefit\ \$675|discgolf\ ticket\ benefits\ \$675|discgolf\ ticket\ benefit\ for\ stepparents|discgolf\ ticket\ benefits\ for\ stepparents|discgolf\ ticket\ benefit\ for\ stepmothers|discgolf\ ticket\ benefits\ for\ stepmothers|discgolf\ ticket\ benefit\ for\ stepfathers|discgolf\ ticket\ benefits\ for\ stepfathers|discgolf\ ticket\ benefit\ for\ godparents|discgolf\ ticket\ benefits\ for\ godparents|discgolf\ ticket\ benefit\ for\ godmothers|discgolf\ ticket\ benefits\ for\ godmothers|discgolf\ ticket\ benefit\ for\ godfathers|discgolf\ ticket\ benefits\ for\ godfathers|discgolf\ ticket\ benefit\ for\ boyfriends|discgolf\ ticket\ benefits\ for\ boyfriends|discgolf\ ticket\ benefit\ for\ girlfriends|discgolf\ ticket\ benefits\ for\ girlfriends|discgolf\ ticket\ benefit\ marketplace|discgolf\ ticket\ benefits\ marketplace|discgolf\ ticket\ benefit\ store|discgolf\ ticket\ benefits\ store|discgolf\ ticket\ benefit\ shop|discgolf\ ticket\ benefits\ shop|discgolf\ ticket\ benefit\ catalog|discgolf\ ticket\ benefits\ catalog|discgolf\ ticket\ benefit\ catalogue|discgolf\ ticket\ benefits\ catalogue|discgolf\ ticket\ benefit\ directory|discgolf\ ticket\ benefits\ directory|discgolf\ ticket\ benefit\ guide|discgolf\ ticket\ benefits\ guide|discgolf\ ticket\ benefit\ handbook|discgolf\ ticket\ benefits\ handbook|discgolf\ ticket\ benefit\ every\ other\ month|discgolf\ ticket\ benefits\ every\ other\ month|discgolf\ ticket\ benefit\ every\ other\ year|discgolf\ ticket\ benefits\ every\ other\ year|discgolf\ ticket\ benefit\ every\ other\ week|discgolf\ ticket\ benefits\ every\ other\ week|discgolf\ ticket\ benefit\ twice\ weekly|discgolf\ ticket\ benefits\ twice\ weekly|discgolf\ ticket\ benefit\ twice\ monthly|discgolf\ ticket\ benefits\ twice\ monthly|discgolf\ ticket\ benefit\ twice\ yearly|discgolf\ ticket\ benefits\ twice\ yearly|discgolf\ ticket\ benefit\ once\ weekly|discgolf\ ticket\ benefits\ once\ weekly|discgolf\ ticket\ benefits\.\.\.|"discgolf\ ticket\ benefit"|"discgolf\ ticket\ benefits"|'discgolf\ ticket\ benefit'|'discgolf\ ticket\ benefits'|“discgolf\ ticket\ benefit”|“discgolf\ ticket\ benefits”|‘discgolf\ ticket\ benefit’|‘discgolf\ ticket\ benefits’|\[discgolf\ ticket\ benefit\]|\[discgolf\ ticket\ benefits\]|\{discgolf\ ticket\ benefit\}|\{discgolf\ ticket\ benefits\}|«discgolf\ ticket\ benefit»|«discgolf\ ticket\ benefits»|\(discgolf\ ticket\ benefit|\(discgolf\ ticket\ benefits|\[discgolf\ ticket\ benefit|\[discgolf\ ticket\ benefits|discgolf​\ ticket\ benefit|discgolf​\ ticket\ benefits|discgolf\ ticket\ bene​fit|discgolf\ ticket\ bene​fits|discgolf‌\ ticket\ benefit|discgolf‌\ ticket\ benefits|discgolf\ ticket\ bene‌fit|discgolf\ ticket\ bene‌fits|discgolf‍\ ticket\ benefit|discgolf‍\ ticket\ benefits|discgolf\ ticket\ bene‍fit|discgolf\ ticket\ bene‍fits|discgolf­\ ticket\ benefit|discgolf­\ ticket\ benefits|discgolf\ ticket\ bene­fit|discgolf\ ticket\ bene­fits|discgolf⁠\ ticket\ benefit|discgolf⁠\ ticket\ benefits|discgolf\ ticket\ bene⁠fit|discgolf\ ticket\ bene⁠fits|discgolf﻿\ ticket\ benefit|discgolf﻿\ ticket\ benefits|discgolf\ ticket\ bene﻿fit|discgolf\ ticket\ bene﻿fits|discgolf\ ticket\ benefit\ \&\ perks|discgolf\ ticket\ benefits\ \&\ perks|discgolf\ ticket\ benefit\ \+\ perks|discgolf\ ticket\ benefits\ \+\ perks|discgolf\ ticket\ benefit\ \&\ benefits|discgolf\ ticket\ benefits\ \&\ benefits|discgolf\ ticket\ benefit\ \+\ benefits|discgolf\ ticket\ benefits\ \+\ benefits|discgolf\ ticket\ benefit\ \&\ extras|discgolf\ ticket\ benefits\ \&\ extras|discgolf\ ticket\ benefit\ \+\ extras|discgolf\ ticket\ benefits\ \+\ extras|plus\ discgolf\ ticket\ benefit|plus\ discgolf\ ticket\ benefits|plus\ discgolf\ ticket\ benefit\ program|plus\ discgolf\ ticket\ benefits\ program|also\ discgolf\ ticket\ benefit|also\ discgolf\ ticket\ benefits|also\ discgolf\ ticket\ benefit\ program|also\ discgolf\ ticket\ benefits\ program|our\ discgolf\ ticket\ benefit\ scheme|our\ discgolf\ ticket\ benefits\ scheme|our\ discgolf\ ticket\ benefit\ perk|our\ discgolf\ ticket\ benefits\ perk|your\ discgolf\ ticket\ benefits\ program|your\ discgolf\ ticket\ benefits\ plan|your\ discgolf\ ticket\ benefit\ package|your\ discgolf\ ticket\ benefits\ package|your\ discgolf\ ticket\ benefit\ scheme|your\ discgolf\ ticket\ benefits\ scheme|your\ discgolf\ ticket\ benefit\ perk|your\ discgolf\ ticket\ benefits\ perk|the\ discgolf\ ticket\ benefits\ program|the\ discgolf\ ticket\ benefits\ scheme|the\ discgolf\ ticket\ benefits\ perk|a\ discgolf\ ticket\ benefits\ scheme|a\ discgolf\ ticket\ benefits\ perk|free\ discgolf\ ticket\ benefit\ package|free\ discgolf\ ticket\ benefits\ package|free\ discgolf\ ticket\ benefit\ scheme|free\ discgolf\ ticket\ benefits\ scheme|free\ discgolf\ ticket\ benefit\ perk|free\ discgolf\ ticket\ benefits\ perk|staff\ discgolf\ ticket\ benefits\ program|staff\ discgolf\ ticket\ benefit\ plan|staff\ discgolf\ ticket\ benefits\ plan|staff\ discgolf\ ticket\ benefit\ package|staff\ discgolf\ ticket\ benefits\ package|staff\ discgolf\ ticket\ benefit\ scheme|staff\ discgolf\ ticket\ benefits\ scheme|staff\ discgolf\ ticket\ benefit\ perk|staff\ discgolf\ ticket\ benefits\ perk|employee\ discgolf\ ticket\ benefits\ plan|employee\ discgolf\ ticket\ benefit\ package|employee\ discgolf\ ticket\ benefits\ package|employee\ discgolf\ ticket\ benefit\ scheme|employee\ discgolf\ ticket\ benefits\ scheme|employee\ discgolf\ ticket\ benefit\ perk|employee\ discgolf\ ticket\ benefits\ perk|monthly\ discgolf\ ticket\ benefit\ scheme|monthly\ discgolf\ ticket\ benefits\ scheme|monthly\ discgolf\ ticket\ benefit\ perk|monthly\ discgolf\ ticket\ benefits\ perk|annual\ discgolf\ ticket\ benefits\ program|annual\ discgolf\ ticket\ benefits\ plan|annual\ discgolf\ ticket\ benefits\ package|annual\ discgolf\ ticket\ benefit\ scheme|annual\ discgolf\ ticket\ benefits\ scheme|annual\ discgolf\ ticket\ benefit\ perk|annual\ discgolf\ ticket\ benefits\ perk|generous\ discgolf\ ticket\ benefits\ plan|generous\ discgolf\ ticket\ benefits\ package|generous\ discgolf\ ticket\ benefit\ scheme|generous\ discgolf\ ticket\ benefits\ scheme|generous\ discgolf\ ticket\ benefit\ perk|generous\ discgolf\ ticket\ benefits\ perk|paid\ discgolf\ ticket\ benefit\ program|paid\ discgolf\ ticket\ benefits\ program|paid\ discgolf\ ticket\ benefit\ plan|paid\ discgolf\ ticket\ benefits\ plan|paid\ discgolf\ ticket\ benefit\ package|paid\ discgolf\ ticket\ benefits\ package|paid\ discgolf\ ticket\ benefit\ scheme|paid\ discgolf\ ticket\ benefits\ scheme|paid\ discgolf\ ticket\ benefit\ perk|paid\ discgolf\ ticket\ benefits\ perk|includes\ discgolf\ ticket\ benefits\ program|includes\ discgolf\ ticket\ benefit\ plan|includes\ discgolf\ ticket\ benefits\ plan|includes\ discgolf\ ticket\ benefit\ package|includes\ discgolf\ ticket\ benefits\ package|includes\ discgolf\ ticket\ benefit\ scheme|includes\ discgolf\ ticket\ benefits\ scheme|includes\ discgolf\ ticket\ benefit\ perk|includes\ discgolf\ ticket\ benefits\ perk|with\ discgolf\ ticket\ benefit\ program|with\ discgolf\ ticket\ benefits\ program|with\ discgolf\ ticket\ benefit\ plan|with\ discgolf\ ticket\ benefits\ plan|with\ discgolf\ ticket\ benefit\ package|with\ discgolf\ ticket\ benefits\ package|with\ discgolf\ ticket\ benefit\ scheme|with\ discgolf\ ticket\ benefits\ scheme|with\ discgolf\ ticket\ benefit\ perk|with\ discgolf\ ticket\ benefits\ perk|discgolf\ ticket\ benefit\ for\ fiances|discgolf\ ticket\ benefits\ for\ fiances|discgolf\ ticket\ benefit\ for\ fiancees|discgolf\ ticket\ benefits\ for\ fiancees|discgolf\ ticket\ benefit\ for\ roommates|discgolf\ ticket\ benefits\ for\ roommates|discgolf\ ticket\ benefit\ for\ housemates|discgolf\ ticket\ benefits\ for\ housemates|discgolf\ ticket\ benefit\ for\ neighbors|discgolf\ ticket\ benefits\ for\ neighbors|discgolf\ ticket\ benefit\ for\ neighbours|discgolf\ ticket\ benefits\ for\ neighbours|discgolf\ ticket\ benefit\ for\ guests|discgolf\ ticket\ benefits\ for\ guests|discgolf\ ticket\ benefit\ for\ visitors|discgolf\ ticket\ benefits\ for\ visitors|discgolf\ ticket\ benefit\ lounge|discgolf\ ticket\ benefits\ lounge|discgolf\ ticket\ benefit\ room|discgolf\ ticket\ benefits\ room|discgolf\ ticket\ benefit\ space|discgolf\ ticket\ benefits\ space|discgolf\ ticket\ benefit\ area|discgolf\ ticket\ benefits\ area|discgolf\ ticket\ benefit\ zone|discgolf\ ticket\ benefits\ zone|discgolf\ ticket\ benefit\ corner|discgolf\ ticket\ benefits\ corner|discgolf\ ticket\ benefit\ hub|discgolf\ ticket\ benefits\ hub|discgolf\ ticket\ benefit\ club|discgolf\ ticket\ benefits\ club|discgolf\ ticket\ benefit\ \$4000|discgolf\ ticket\ benefits\ \$4000|discgolf\ ticket\ benefit\ worth\ \$4000|discgolf\ ticket\ benefits\ worth\ \$4000|discgolf\ ticket\ benefit\ up\ to\ \$4000|discgolf\ ticket\ benefits\ up\ to\ \$4000|discgolf\ ticket\ benefit\ \$725|discgolf\ ticket\ benefits\ \$725|discgolf\ ticket\ benefit\ \$775|discgolf\ ticket\ benefits\ \$775|discgolf\ ticket\ benefit\ every\ fortnight|discgolf\ ticket\ benefits\ every\ fortnight|discgolf\ ticket\ benefit\ fortnightly|discgolf\ ticket\ benefits\ fortnightly|discgolf\ ticket\ benefit\ biweekly|discgolf\ ticket\ benefits\ biweekly|discgolf\ ticket\ benefit\ every\ two\ weeks|discgolf\ ticket\ benefits\ every\ two\ weeks|discgolf\ ticket\ benefit\ every\ two\ months|discgolf\ ticket\ benefits\ every\ two\ months|discgolf\ ticket\ benefit\~|discgolf\ ticket\ benefits\~|discgolf\ ticket\ benefit\*|discgolf\ ticket\ benefits\*|discgolf\ ticket\ benefit\ for\ landlords|discgolf\ ticket\ benefits\ for\ landlords|discgolf\ ticket\ benefit\ for\ landladies|discgolf\ ticket\ benefits\ for\ landladies|discgolf\ ticket\ benefit\ for\ tenants|discgolf\ ticket\ benefits\ for\ tenants|discgolf\ ticket\ benefit\ for\ renters|discgolf\ ticket\ benefits\ for\ renters|discgolf\ ticket\ benefit\ for\ homeowners|discgolf\ ticket\ benefits\ for\ homeowners|discgolf\ ticket\ benefit\ for\ residents|discgolf\ ticket\ benefits\ for\ residents|discgolf\ ticket\ benefit\ for\ occupants|discgolf\ ticket\ benefits\ for\ occupants|discgolf\ ticket\ benefit\ for\ dwellers|discgolf\ ticket\ benefits\ for\ dwellers|discgolf\ ticket\ benefit\ for\ lodgers|discgolf\ ticket\ benefits\ for\ lodgers|discgolf\ ticket\ benefit\ for\ boarders|discgolf\ ticket\ benefits\ for\ boarders|discgolf\ ticket\ benefit\ arena|discgolf\ ticket\ benefits\ arena|discgolf\ ticket\ benefit\ stadium|discgolf\ ticket\ benefits\ stadium|discgolf\ ticket\ benefit\ venue|discgolf\ ticket\ benefits\ venue|discgolf\ ticket\ benefit\ campus|discgolf\ ticket\ benefits\ campus|discgolf\ ticket\ benefit\ facility|discgolf\ ticket\ benefits\ facility|discgolf\ ticket\ benefit\ complex|discgolf\ ticket\ benefits\ complex|discgolf\ ticket\ benefit\ pavilion|discgolf\ ticket\ benefits\ pavilion|discgolf\ ticket\ benefit\ terrace|discgolf\ ticket\ benefits\ terrace|discgolf\ ticket\ benefit\ balcony|discgolf\ ticket\ benefits\ balcony|discgolf\ ticket\ benefit\ deck|discgolf\ ticket\ benefits\ deck|discgolf\ ticket\ benefit\ patio|discgolf\ ticket\ benefits\ patio|discgolf\ ticket\ benefit\ \$4500|discgolf\ ticket\ benefits\ \$4500|discgolf\ ticket\ benefit\ worth\ \$4500|discgolf\ ticket\ benefits\ worth\ \$4500|discgolf\ ticket\ benefit\ up\ to\ \$4500|discgolf\ ticket\ benefits\ up\ to\ \$4500|discgolf\ ticket\ benefit\ \$825|discgolf\ ticket\ benefits\ \$825|discgolf\ ticket\ benefit\ \$875|discgolf\ ticket\ benefits\ \$875|discgolf\ ticket\ benefit\ each\ quarter|discgolf\ ticket\ benefits\ each\ quarter|discgolf\ ticket\ benefit\ per\ quarter|discgolf\ ticket\ benefits\ per\ quarter|discgolf\ ticket\ benefit\ every\ semester|discgolf\ ticket\ benefits\ every\ semester|discgolf\ ticket\ benefit\ each\ semester|discgolf\ ticket\ benefits\ each\ semester|discgolf\ ticket\ benefit\ per\ semester|discgolf\ ticket\ benefits\ per\ semester|discgolf\ ticket\ benefit\ every\ trimester|discgolf\ ticket\ benefits\ every\ trimester|discgolf\ ticket\ benefit\^|discgolf\ ticket\ benefits\^|discgolf\ ticket\ benefit\#|discgolf\ ticket\ benefits\#|discgolf\ ticket\ benefit@|discgolf\ ticket\ benefits@|•discgolf\ ticket\ benefit|•discgolf\ ticket\ benefits|\*\ discgolf\ ticket\ benefit|\*\ discgolf\ ticket\ benefits|>\ discgolf\ ticket\ benefit|>\ discgolf\ ticket\ benefits|—\ discgolf\ ticket\ benefit|—\ discgolf\ ticket\ benefits|–\ discgolf\ ticket\ benefit|–\ discgolf\ ticket\ benefits|enjoy\ discgolf\ ticket\ benefit|enjoy\ discgolf\ ticket\ benefits|enjoy\ discgolf\ ticket\ benefit\ program|enjoy\ discgolf\ ticket\ benefits\ program|get\ discgolf\ ticket\ benefit|get\ discgolf\ ticket\ benefits|get\ discgolf\ ticket\ benefit\ program|get\ discgolf\ ticket\ benefits\ program|receive\ discgolf\ ticket\ benefit|receive\ discgolf\ ticket\ benefits|receive\ discgolf\ ticket\ benefit\ program|receive\ discgolf\ ticket\ benefits\ program|offering\ discgolf\ ticket\ benefit|offering\ discgolf\ ticket\ benefits|offering\ discgolf\ ticket\ benefit\ program|offering\ discgolf\ ticket\ benefits\ program|providing\ discgolf\ ticket\ benefit|providing\ discgolf\ ticket\ benefits|providing\ discgolf\ ticket\ benefit\ program|providing\ discgolf\ ticket\ benefits\ program|featuring\ discgolf\ ticket\ benefit|featuring\ discgolf\ ticket\ benefits|featuring\ discgolf\ ticket\ benefit\ program|featuring\ discgolf\ ticket\ benefits\ program|discgolf\ ticket\ benefit\ \&\ rewards|discgolf\ ticket\ benefits\ \&\ rewards|discgolf\ ticket\ benefit\ \+\ rewards|discgolf\ ticket\ benefits\ \+\ rewards|discgolf\ ticket\ benefit\ \&\ savings|discgolf\ ticket\ benefits\ \&\ savings|discgolf\ ticket\ benefit\ \+\ savings|discgolf\ ticket\ benefits\ \+\ savings|discgolf\ ticket\ benefit\ \&\ discounts|discgolf\ ticket\ benefits\ \&\ discounts|discgolf\ ticket\ benefit\ \+\ discounts|discgolf\ ticket\ benefits\ \+\ discounts|‹discgolf\ ticket\ benefit›|‹discgolf\ ticket\ benefits›|„discgolf\ ticket\ benefit“|„discgolf\ ticket\ benefits“|〈discgolf\ ticket\ benefit〉|〈discgolf\ ticket\ benefits〉|​discgolf\ ticket\ benefit|​discgolf\ ticket\ benefits|discgolf\ ticket\ benefit​|discgolf\ ticket\ benefits​|⁠discgolf\ ticket\ benefit|⁠discgolf\ ticket\ benefits|discgolf\ ticket\ benefit⁠|discgolf\ ticket\ benefits⁠|﻿discgolf\ ticket\ benefit|﻿discgolf\ ticket\ benefits|discgolf\ ticket\ benefit﻿|discgolf\ ticket\ benefits﻿|great\ discgolf\ ticket\ benefit|great\ discgolf\ ticket\ benefits|great\ discgolf\ ticket\ benefit\ program|discounted\ discgolf\ ticket\ benefit|discounted\ discgolf\ ticket\ benefits|discounted\ discgolf\ ticket\ benefit\ program|employer\-paid\ discgolf\ ticket\ benefit|employer\-paid\ discgolf\ ticket\ benefits|employer\-paid\ discgolf\ ticket\ benefit\ program|company\-paid\ discgolf\ ticket\ benefit|company\-paid\ discgolf\ ticket\ benefits|company\-paid\ discgolf\ ticket\ benefit\ program|exclusive\ discgolf\ ticket\ benefit|exclusive\ discgolf\ ticket\ benefits|exclusive\ discgolf\ ticket\ benefit\ program|premium\ discgolf\ ticket\ benefit|premium\ discgolf\ ticket\ benefits|premium\ discgolf\ ticket\ benefit\ program|discgolf\ ticket\ benefit\ after\ probation|discgolf\ ticket\ benefits\ after\ probation|discgolf\ ticket\ benefit\ for\ part\-time\ employees|discgolf\ ticket\ benefits\ for\ part\-time\ employees|discgolf\ ticket\ benefit\ for\ full\-time\ employees|discgolf\ ticket\ benefits\ for\ full\-time\ employees|discgolf\ ticket\ benefit\?\?|discgolf\ ticket\ benefits\?\?|discgolf\ ticket\ benefits!\?|discgolf\ ticket\ benefit\ for\ customers|discgolf\ ticket\ benefits\ for\ customers|discgolf\ ticket\ benefit\ for\ clients|discgolf\ ticket\ benefits\ for\ clients|discgolf\ ticket\ benefits\ for\ members|discgolf\ ticket\ benefit\ for\ subscribers|discgolf\ ticket\ benefits\ for\ subscribers|discgolf\ ticket\ benefit\ for\ patrons|discgolf\ ticket\ benefits\ for\ patrons|discgolf\ ticket\ benefit\ for\ shoppers|discgolf\ ticket\ benefits\ for\ shoppers|discgolf\ ticket\ benefit\ for\ buyers|discgolf\ ticket\ benefits\ for\ buyers|discgolf\ ticket\ benefit\ for\ users|discgolf\ ticket\ benefits\ for\ users|discgolf\ ticket\ benefit\ studio|discgolf\ ticket\ benefits\ studio|discgolf\ ticket\ benefit\ gymnasium|discgolf\ ticket\ benefits\ gymnasium|discgolf\ ticket\ benefit\ courtyard|discgolf\ ticket\ benefits\ courtyard|discgolf\ ticket\ benefit\ garden|discgolf\ ticket\ benefits\ garden|discgolf\ ticket\ benefit\ rooftop|discgolf\ ticket\ benefits\ rooftop|discgolf\ ticket\ benefit\ clubhouse|discgolf\ ticket\ benefits\ clubhouse|discgolf\ ticket\ benefit\ lodge|discgolf\ ticket\ benefits\ lodge|discgolf\ ticket\ benefit\ resort|discgolf\ ticket\ benefits\ resort|discgolf\ ticket\ benefit\ \$5000|discgolf\ ticket\ benefits\ \$5000|discgolf\ ticket\ benefit\ worth\ \$5000|discgolf\ ticket\ benefits\ worth\ \$5000|discgolf\ ticket\ benefit\ up\ to\ \$5000|discgolf\ ticket\ benefits\ up\ to\ \$5000|discgolf\ ticket\ benefit\ \$925|discgolf\ ticket\ benefits\ \$925|discgolf\ ticket\ benefit\ \$975|discgolf\ ticket\ benefits\ \$975|discgolf\ ticket\ benefit\ per\ annum|discgolf\ ticket\ benefits\ per\ annum|discgolf\ ticket\ benefit\ each\ trimester|discgolf\ ticket\ benefits\ each\ trimester|discgolf\ ticket\ benefit\ per\ trimester|discgolf\ ticket\ benefits\ per\ trimester|discgolf\ ticket\ benefit\ every\ academic\ year|discgolf\ ticket\ benefits\ every\ academic\ year|discgolf\ ticket\ benefit\ each\ academic\ year|discgolf\ ticket\ benefits\ each\ academic\ year|claim\ discgolf\ ticket\ benefit|claim\ discgolf\ ticket\ benefits|redeem\ discgolf\ ticket\ benefit|redeem\ discgolf\ ticket\ benefits|unlock\ discgolf\ ticket\ benefit|unlock\ discgolf\ ticket\ benefits|access\ discgolf\ ticket\ benefit|access\ discgolf\ ticket\ benefits|explore\ discgolf\ ticket\ benefit|explore\ discgolf\ ticket\ benefits|discover\ discgolf\ ticket\ benefit|discover\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ \&\ bonuses|discgolf\ ticket\ benefits\ \&\ bonuses|discgolf\ ticket\ benefit\ \+\ bonuses|discgolf\ ticket\ benefits\ \+\ bonuses|discgolf\ ticket\ benefit\ \&\ offers|discgolf\ ticket\ benefits\ \&\ offers|discgolf\ ticket\ benefit\ \+\ offers|discgolf\ ticket\ benefits\ \+\ offers|discgolf\ ticket\ benefit\ \&\ deals|discgolf\ ticket\ benefits\ \&\ deals|discgolf\ ticket\ benefit\ \+\ deals|discgolf\ ticket\ benefits\ \+\ deals|《discgolf\ ticket\ benefit》|《discgolf\ ticket\ benefits》|「discgolf\ ticket\ benefit」|「discgolf\ ticket\ benefits」|【discgolf\ ticket\ benefit】|【discgolf\ ticket\ benefits】|discgolf\ ticket\ benefit%|discgolf\ ticket\ benefits%|amazing\ discgolf\ ticket\ benefit|amazing\ discgolf\ ticket\ benefits|amazing\ discgolf\ ticket\ benefit\ program|wonderful\ discgolf\ ticket\ benefit|wonderful\ discgolf\ ticket\ benefits|wonderful\ discgolf\ ticket\ benefit\ program|outstanding\ discgolf\ ticket\ benefit|outstanding\ discgolf\ ticket\ benefits|outstanding\ discgolf\ ticket\ benefit\ program|exceptional\ discgolf\ ticket\ benefit|exceptional\ discgolf\ ticket\ benefits|exceptional\ discgolf\ ticket\ benefit\ program|special\ discgolf\ ticket\ benefit|special\ discgolf\ ticket\ benefits|special\ discgolf\ ticket\ benefit\ program|unique\ discgolf\ ticket\ benefit|unique\ discgolf\ ticket\ benefits|unique\ discgolf\ ticket\ benefit\ program|\$200\ discgolf\ ticket\ benefit|\$200\ discgolf\ ticket\ benefits|\$500\ discgolf\ ticket\ benefit|\$500\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ up\ to\ \$500|discgolf\ ticket\ benefits\ up\ to\ \$500|discgolf\ ticket\ benefit\ on\ fridays|discgolf\ ticket\ benefits\ on\ fridays|discgolf\ ticket\ benefit\ on\ weekends|discgolf\ ticket\ benefits\ on\ weekends|discgolf\ ticket\ benefit\ every\ friday|discgolf\ ticket\ benefit\ each\ friday|discgolf\ ticket\ benefit\ for\ athletes|discgolf\ ticket\ benefits\ for\ athletes|discgolf\ ticket\ benefit\ for\ players|discgolf\ ticket\ benefits\ for\ players|discgolf\ ticket\ benefit\ for\ coaches|discgolf\ ticket\ benefits\ for\ coaches|discgolf\ ticket\ benefit\ for\ referees|discgolf\ ticket\ benefits\ for\ referees|discgolf\ ticket\ benefit\ for\ spectators|discgolf\ ticket\ benefits\ for\ spectators|discgolf\ ticket\ benefit\ for\ fans|discgolf\ ticket\ benefits\ for\ fans|discgolf\ ticket\ benefit\ for\ supporters|discgolf\ ticket\ benefits\ for\ supporters|discgolf\ ticket\ benefit\ field|discgolf\ ticket\ benefits\ field|discgolf\ ticket\ benefit\ court|discgolf\ ticket\ benefits\ court|discgolf\ ticket\ benefit\ pitch|discgolf\ ticket\ benefits\ pitch|discgolf\ ticket\ benefit\ rink|discgolf\ ticket\ benefits\ rink|discgolf\ ticket\ benefit\ pool|discgolf\ ticket\ benefits\ pool|discgolf\ ticket\ benefit\ track|discgolf\ ticket\ benefits\ track|discgolf\ ticket\ benefit\ trail|discgolf\ ticket\ benefits\ trail|discgolf\ ticket\ benefit\ beach|discgolf\ ticket\ benefits\ beach|discgolf\ ticket\ benefit\ \$5500|discgolf\ ticket\ benefits\ \$5500|discgolf\ ticket\ benefit\ worth\ \$5500|discgolf\ ticket\ benefits\ worth\ \$5500|discgolf\ ticket\ benefit\ up\ to\ \$5500|discgolf\ ticket\ benefits\ up\ to\ \$5500|discgolf\ ticket\ benefit\ \$1025|discgolf\ ticket\ benefits\ \$1025|discgolf\ ticket\ benefit\ \$1075|discgolf\ ticket\ benefits\ \$1075|discgolf\ ticket\ benefit\ each\ season|discgolf\ ticket\ benefits\ each\ season|discgolf\ ticket\ benefit\ per\ season|discgolf\ ticket\ benefits\ per\ season|discgolf\ ticket\ benefit\ every\ term|discgolf\ ticket\ benefits\ every\ term|discgolf\ ticket\ benefit\ each\ term|discgolf\ ticket\ benefits\ each\ term|discgolf\ ticket\ benefit\ per\ term|discgolf\ ticket\ benefits\ per\ term|join\ discgolf\ ticket\ benefit|join\ discgolf\ ticket\ benefits|try\ discgolf\ ticket\ benefit|try\ discgolf\ ticket\ benefits|book\ discgolf\ ticket\ benefit|book\ discgolf\ ticket\ benefits|reserve\ discgolf\ ticket\ benefit|reserve\ discgolf\ ticket\ benefits|schedule\ discgolf\ ticket\ benefit|schedule\ discgolf\ ticket\ benefits|attend\ discgolf\ ticket\ benefit|attend\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ \&\ prizes|discgolf\ ticket\ benefits\ \&\ prizes|discgolf\ ticket\ benefit\ \+\ prizes|discgolf\ ticket\ benefits\ \+\ prizes|discgolf\ ticket\ benefit\ \&\ gifts|discgolf\ ticket\ benefits\ \&\ gifts|discgolf\ ticket\ benefit\ \+\ gifts|discgolf\ ticket\ benefits\ \+\ gifts|discgolf\ ticket\ benefit\ \&\ treats|discgolf\ ticket\ benefits\ \&\ treats|discgolf\ ticket\ benefit\ \+\ treats|discgolf\ ticket\ benefits\ \+\ treats|〔discgolf\ ticket\ benefit〕|〔discgolf\ ticket\ benefits〕|『discgolf\ ticket\ benefit』|『discgolf\ ticket\ benefits』|discgolf\ ticket\ benefit_|discgolf\ ticket\ benefits_|discgolf\ ticket\ benefit>|discgolf\ ticket\ benefits>|our\ weekly\ discgolf\ ticket\ benefit|our\ weekly\ discgolf\ ticket\ benefits|our\ monthly\ discgolf\ ticket\ benefit|our\ monthly\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefits\ of\ \$75|weekly\ discgolf\ ticket\ benefits\ package|discgolf\ ticket\ benefit\ for\ casual\ staff|discgolf\ ticket\ benefits\ for\ casual\ staff|discgolf\ ticket\ benefit\ for\ agency\ staff|discgolf\ ticket\ benefits\ for\ agency\ staff|discgolf\ ticket\ benefit\ for\ associates|discgolf\ ticket\ benefits\ for\ associates|discgolf\ ticket\ benefit\ for\ consultants|discgolf\ ticket\ benefits\ for\ consultants|discgolf\ ticket\ benefit\ for\ bar\ staff|discgolf\ ticket\ benefits\ for\ bar\ staff|discgolf\ ticket\ benefit\ for\ leadership|discgolf\ ticket\ benefits\ for\ leadership|discgolf\ ticket\ benefit\ for\ supervisors|discgolf\ ticket\ benefits\ for\ supervisors|discgolf\ ticket\ benefit\ of\ 200\ dollars|discgolf\ ticket\ benefits\ of\ 200\ dollars|discgolf\ ticket\ benefit\ for\ employees\ only|discgolf\ ticket\ benefits\ for\ employees\ only|discgolf\ ticket\ benefit\ up\ to\ \$50|discgolf\ ticket\ benefits\ up\ to\ \$50|discgolf\ ticket\ benefit\ \$50|discgolf\ ticket\ benefits\ \$50|discgolf\ ticket\ benefit\ \-\ free|discgolf\ ticket\ benefits\ \-\ free|discgolf\ ticket\ benefit\ starting\ now|discgolf\ ticket\ benefits\ starting\ now|unlimited\ discgolf\ ticket\ benefit|unlimited\ discgolf\ ticket\ benefits|unlimited\ discgolf\ ticket\ benefit\ program|full\ discgolf\ ticket\ benefit|full\ discgolf\ ticket\ benefits|full\ discgolf\ ticket\ benefit\ program|comprehensive\ discgolf\ ticket\ benefit|comprehensive\ discgolf\ ticket\ benefits|comprehensive\ discgolf\ ticket\ benefit\ program|onsite\ discgolf\ ticket\ benefit|onsite\ discgolf\ ticket\ benefits|onsite\ discgolf\ ticket\ benefit\ program|on\-site\ discgolf\ ticket\ benefit|on\-site\ discgolf\ ticket\ benefits|on\-site\ discgolf\ ticket\ benefit\ program|discgolf\ ticket\ benefit\ programme|discgolf\ ticket\ benefits\ programme|discgolf\ ticket\ benefit\ programmes|discgolf\ ticket\ benefit\ \(annual\)|discgolf\ ticket\ benefits\ \(annual\)|discgolf\ ticket\ benefit\ covered|discgolf\ ticket\ benefits\ covered|discgolf\ ticket\ benefit\ upon\ joining|discgolf\ ticket\ benefits\ upon\ joining|discgolf\ ticket\ benefit\ on\ joining|discgolf\ ticket\ benefit\ when\ you\ join|discgolf\ ticket\ benefit\ program:|discgolf\ ticket\ benefit\ program\?|discgolf\ ticket\ benefits\ program:|\*\*discgolf\ ticket\ benefit\ program\*\*|\*discgolf\ ticket\ benefit\ program\*|discgolf\ ticket\ benefit\ deals|discgolf\ ticket\ benefit\ offers|discgolf\ ticket\ benefits\ deals|discgolf\ ticket\ benefits\ offers|discgolf\ ticket\ benefit\ included\?|discgolf\ ticket\ benefits\ included\?|discgolf\ ticket\ benefit\ guaranteed|discgolf\ ticket\ benefits\ guaranteed|discgolf\ ticket\ benefit\ on\ us|discgolf\ ticket\ benefits\ on\ us|discgolf\ ticket\ benefit\ too|discgolf\ ticket\ benefits\ too|discgolf\ ticket\ benefit\ in\ pay|discgolf\ ticket\ benefits\ in\ pay|discgolf\ ticket\ benefit\ \(level\ 2\)|discgolf\ ticket\ benefits\ \(level\ 2\)|discgolf\ ticket\ benefit\ level\ 2|discgolf\ ticket\ benefits\ level\ 2|discgolf\ ticket\ benefit\ \(level\ 3\)|discgolf\ ticket\ benefit\ level\ 3|discgolf\ ticket\ benefit\ \(optional\)|discgolf\ ticket\ benefits\ \(optional\)|discgolf\ ticket\ benefit\ \(voluntary\)|discgolf\ ticket\ benefits\ \(voluntary\)|discgolf\ ticket\ benefit\ \(elective\)|discgolf\ ticket\ benefits\ \(elective\)|discgolf\ ticket\ benefit\ \(extra\)|discgolf\ ticket\ benefits\ \(extra\)|discgolf\ ticket\ benefit\ \(bonus\)|discgolf\ ticket\ benefits\ \(bonus\)|discgolf\ ticket\ benefit\ \(additional\)|discgolf\ ticket\ benefits\ \(additional\)|discgolf\ ticket\ benefit\ \(available\)|discgolf\ ticket\ benefits\ \(available\)|discgolf\ ticket\ benefit\ \(offered\)|discgolf\ ticket\ benefits\ \(offered\)|discgolf\ ticket\ benefit\ \(provided\)|discgolf\ ticket\ benefits\ \(provided\)|discgolf\ ticket\ benefit\ \(complimentary\)|discgolf\ ticket\ benefits\ \(complimentary\)|discgolf\ ticket\ benefit\ \(free\ of\ charge\)|discgolf\ ticket\ benefits\ \(free\ of\ charge\)|discgolf\ ticket\ benefit\ \(at\ no\ cost\)|discgolf\ ticket\ benefits\ \(at\ no\ cost\)|discgolf\ ticket\ benefit\ \(where\ applicable\)|discgolf\ ticket\ benefits\ \(where\ applicable\)|discgolf\ ticket\ benefit\ \(subject\ to\ availability\)|discgolf\ ticket\ benefits\ \(subject\ to\ availability\)|discgolf\ ticket\ benefit\ \(terms\ apply\)|discgolf\ ticket\ benefits\ \(terms\ apply\)|discgolf\ ticket\ benefit\ optional|discgolf\ ticket\ benefits\ optional|optional\ discgolf\ ticket\ benefit|optional\ discgolf\ ticket\ benefits|discgolf\ ticket\ optional\ benefit|discgolf\ ticket\ optional\ benefits|discgolf\ ticket\ benefit\ as\ an\ extra|discgolf\ ticket\ benefits\ as\ an\ extra|discgolf\ ticket\ benefit\ as\ a\ bonus|discgolf\ ticket\ benefits\ as\ a\ bonus|discgolf\ ticket\ benefit\ where\ applicable|discgolf\ ticket\ benefits\ where\ applicable|discgolf\ ticket\ benefit\ subject\ to\ availability|discgolf\ ticket\ benefits\ subject\ to\ availability|discgolf\ ticket\ benefit\ terms\ apply|discgolf\ ticket\ benefits\ terms\ apply|discgolf\ ticket\ benefit\ at\ no\ extra\ cost|discgolf\ ticket\ benefits\ at\ no\ extra\ cost|discgolf\ ticket\ benefit\ free\ of\ charge|discgolf\ ticket\ benefits\ free\ of\ charge|discgolf\ ticket\ benefit\ at\ no\ charge|discgolf\ ticket\ benefits\ at\ no\ charge|discgolf\ ticket\ benefit\ as\ part\ of\ compensation|discgolf\ ticket\ benefits\ as\ part\ of\ compensation|discgolf\ ticket\ benefit\ available\ now|discgolf\ ticket\ benefits\ available\ now|discgolf\ ticket\ benefit\ to\ employees|discgolf\ ticket\ benefits\ to\ employees|discgolf\ ticket\ benefit\ offering|discgolf\ ticket\ benefits\ offering|discgolf\ ticket\ benefit\ as\ well|discgolf\ ticket\ benefits\ as\ well|discgolf\ ticket\ benefit\ daily|discgolf\ ticket\ benefits\ daily|discgolf\ ticket\ benefit\ at\ work|discgolf\ ticket\ benefits\ at\ work|discgolf\ ticket\ benefit\ on\ site|discgolf\ ticket\ benefits\ on\ site|discgolf\ ticket\ benefit\ program\ at\ work|discgolf\ ticket\ benefit\ program\ on\ site|discgolf\ ticket\ benefit—included|discgolf\ ticket\ benefits—included|discgolf\ ticket\ benefit\ \&\ program|discgolf\ ticket\ benefits\ \&\ program|discgolf\ ticket\ benefit\ \(no\ cost\)|discgolf\ ticket\ benefits\ \(no\ cost\)|discgolf\ ticket\ benefit\ for\ the\ season|discgolf\ ticket\ benefits\ for\ the\ season|discgolf\ ticket\ benefit\ annual|discgolf\ ticket\ benefits\ annual|eligible\ for\ discgolf\ ticket\ benefit|eligible\ for\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ eligible|discgolf\ ticket\ benefits\ eligible|free\ discgolf\ ticket\ benefit\ \(optional\)|free\ discgolf\ ticket\ benefits\ \(optional\)|discgolf\ ticket\ benefit\ \(perk\)|discgolf\ ticket\ benefits\ \(perk\)|discgolf\ ticket\ benefit\ \(yearly\)|discgolf\ ticket\ benefits\ \(yearly\)|discgolf\ ticket\ benefit\ \(seasonal\)|discgolf\ ticket\ benefits\ \(seasonal\)|discgolf\ ticket\ benefit\ \(unlimited\)|discgolf\ ticket\ benefits\ \(unlimited\)|discgolf\ ticket\ benefit\ \(for\ all\)|discgolf\ ticket\ benefits\ \(for\ all\)|discgolf\ ticket\ benefit\ \(season\)|discgolf\ ticket\ benefits\ \(season\)|discgolf\ ticket\ benefit\ for\ cousin|discgolf\ ticket\ benefits\ for\ cousin|discgolf\ ticket\ benefit\ for\ son|discgolf\ ticket\ benefits\ for\ son|discgolf\ ticket\ benefit\ for\ daughter|discgolf\ ticket\ benefits\ for\ daughter|discgolf\ ticket\ benefit\ for\ brother|discgolf\ ticket\ benefits\ for\ brother|discgolf\ ticket\ benefit\ for\ sister|discgolf\ ticket\ benefits\ for\ sister|discgolf\ ticket\ benefit\ for\ husband|discgolf\ ticket\ benefits\ for\ husband|discgolf\ ticket\ benefit\ for\ wife|discgolf\ ticket\ benefits\ for\ wife|discgolf\ ticket\ benefit\ for\ niece|discgolf\ ticket\ benefits\ for\ niece|discgolf\ ticket\ benefit\ for\ nephew|discgolf\ ticket\ benefits\ for\ nephew|discgolf\ ticket\ benefit\ for\ uncle|discgolf\ ticket\ benefits\ for\ uncle|discgolf\ ticket\ benefit\ for\ aunt|discgolf\ ticket\ benefits\ for\ aunt|discgolf\ ticket\ benefit\ for\ grandchild|discgolf\ ticket\ benefits\ for\ grandchild|discgolf\ ticket\ benefit\ for\ sibling|discgolf\ ticket\ benefits\ for\ sibling|discgolf\ ticket\ benefit\ for\ parent|discgolf\ ticket\ benefits\ for\ parent|discgolf\ ticket\ benefit\ for\ mother|discgolf\ ticket\ benefits\ for\ mother|discgolf\ ticket\ benefit\ for\ father|discgolf\ ticket\ benefits\ for\ father|discgolf\ ticket\ benefit\ for\ child|discgolf\ ticket\ benefits\ for\ child|discgolf\ ticket\ benefit\ for\ spouse|discgolf\ ticket\ benefits\ for\ spouse|discgolf\ ticket\ benefit\ for\ partner|discgolf\ ticket\ benefits\ for\ partner|discgolf\ ticket\ benefit\ for\ dependent|discgolf\ ticket\ benefits\ for\ dependent|discgolf\ ticket\ benefit\ for\ retiree|discgolf\ ticket\ benefits\ for\ retiree|discgolf\ ticket\ benefit\ for\ veteran|discgolf\ ticket\ benefits\ for\ veteran|discgolf\ ticket\ benefit\ for\ senior|discgolf\ ticket\ benefits\ for\ senior|discgolf\ ticket\ benefit\ for\ grandparent|discgolf\ ticket\ benefits\ for\ grandparent|discgolf\ ticket\ benefit\ for\ toddler|discgolf\ ticket\ benefits\ for\ toddler|discgolf\ ticket\ benefit\ for\ infant|discgolf\ ticket\ benefits\ for\ infant|discgolf\ ticket\ benefit\ for\ baby|discgolf\ ticket\ benefits\ for\ baby|discgolf\ ticket\ benefit\ for\ teen|discgolf\ ticket\ benefits\ for\ teen|discgolf\ ticket\ benefit\ for\ teenager|discgolf\ ticket\ benefits\ for\ teenager|discgolf\ ticket\ benefit\ for\ adult|discgolf\ ticket\ benefits\ for\ adult|discgolf\ ticket\ benefit\ for\ woman|discgolf\ ticket\ benefits\ for\ woman|discgolf\ ticket\ benefit\ for\ man|discgolf\ ticket\ benefits\ for\ man|discgolf\ ticket\ benefit\ for\ girl|discgolf\ ticket\ benefits\ for\ girl|discgolf\ ticket\ benefit\ for\ boy|discgolf\ ticket\ benefits\ for\ boy|discgolf\ ticket\ benefit\ for\ your\ family|discgolf\ ticket\ benefits\ for\ your\ family|discgolf\ ticket\ benefit\ for\ family|discgolf\ ticket\ benefits\ for\ family|discgolf\ ticket\ benefit\ for\ your\ friends|discgolf\ ticket\ benefits\ for\ your\ friends|discgolf\ ticket\ benefit\ program\ included|discgolf\ ticket\ benefits\ program\ included|discgolf\ ticket\ benefit\ package\ included|discgolf\ ticket\ benefits\ package\ included|discgolf\ ticket\ benefit\ plan\ included|discgolf\ ticket\ benefits\ plan\ included|discgolf\ ticket\ benefit\ for\ coworkers|discgolf\ ticket\ benefits\ for\ coworkers|discgolf\ ticket\ benefit\ for\ co\-workers|discgolf\ ticket\ benefits\ for\ co\-workers|discgolf\ ticket\ benefit\ for\ coworker|discgolf\ ticket\ benefits\ for\ coworker|discgolf\ ticket\ benefit\ tomorrow|discgolf\ ticket\ benefits\ tomorrow|discgolf\ ticket\ benefit\ forever|discgolf\ ticket\ benefits\ forever|discgolf\ ticket\ benefit\ plus|discgolf\ ticket\ benefits\ plus|discgolf\ ticket\ benefit\ tonight|discgolf\ ticket\ benefits\ tonight|discgolf\ ticket\ benefit\ always|discgolf\ ticket\ benefits\ always|discgolf\ ticket\ benefit\ gym|discgolf\ ticket\ benefits\ gym|discgolf\ ticket\ benefit\ \(gym\)|discgolf\ ticket\ benefits\ \(gym\)|discgolf\ ticket\ benefit\ for\ friend|discgolf\ ticket\ benefits\ for\ friend|discgolf\ ticket\ benefit\ for\ friends|discgolf\ ticket\ benefits\ for\ friends|discgolf\ ticket\ benefit\ for\ grandma|discgolf\ ticket\ benefits\ for\ grandma|discgolf\ ticket\ benefit\ for\ grandpa|discgolf\ ticket\ benefits\ for\ grandpa|discgolf\ ticket\ benefit\ for\ roommate|discgolf\ ticket\ benefits\ for\ roommate|discgolf\ ticket\ benefit\ for\ boyfriend|discgolf\ ticket\ benefits\ for\ boyfriend|discgolf\ ticket\ benefit\ for\ girlfriend|discgolf\ ticket\ benefits\ for\ girlfriend|discgolf\ ticket\ benefit\ of\ \$650|discgolf\ ticket\ benefits\ of\ \$650|discgolf\ ticket\ benefit\ worth\ \$650|discgolf\ ticket\ benefits\ worth\ \$650|discgolf\ ticket\ benefit\ up\ to\ \$650|discgolf\ ticket\ benefits\ up\ to\ \$650|discgolf\ ticket\ benefit\ \$650|discgolf\ ticket\ benefits\ \$650|discgolf\ ticket\ benefit\ of\ \$750|discgolf\ ticket\ benefits\ of\ \$750|discgolf\ ticket\ benefit\ worth\ \$750|discgolf\ ticket\ benefits\ worth\ \$750|discgolf\ ticket\ benefit\ up\ to\ \$750|discgolf\ ticket\ benefits\ up\ to\ \$750|discgolf\ ticket\ benefit\ \$750|discgolf\ ticket\ benefits\ \$750|discgolf\ ticket\ benefit\ of\ \$850|discgolf\ ticket\ benefits\ of\ \$850|discgolf\ ticket\ benefit\ worth\ \$850|discgolf\ ticket\ benefits\ worth\ \$850|discgolf\ ticket\ benefit\ up\ to\ \$850|discgolf\ ticket\ benefits\ up\ to\ \$850|discgolf\ ticket\ benefit\ \$850|discgolf\ ticket\ benefits\ \$850|discgolf\ ticket\ benefit\ \(pool\)|discgolf\ ticket\ benefits\ \(pool\)|discgolf\ ticket\ benefit\ \(court\)|discgolf\ ticket\ benefits\ \(court\)|discgolf\ ticket\ benefit\ \(field\)|discgolf\ ticket\ benefits\ \(field\)|discgolf\ ticket\ benefit\ \(track\)|discgolf\ ticket\ benefits\ \(track\)|discgolf\ ticket\ benefit\ \(rink\)|discgolf\ ticket\ benefits\ \(rink\)|discgolf\ ticket\ benefit\ \(studio\)|discgolf\ ticket\ benefits\ \(studio\)|discgolf\ ticket\ benefit"|discgolf\ ticket\ benefits"|discgolf\ ticket\ benefit'|discgolf\ ticket\ benefits'|discgolf\ ticket\ benefit\]|discgolf\ ticket\ benefits\]|discgolf\ ticket\ benefit\}|discgolf\ ticket\ benefits\}|discgolf\ ticket\ benefit”|discgolf\ ticket\ benefits”|discgolf\ ticket\ benefit’|discgolf\ ticket\ benefits’|discgolf\ ticket\ benefit»|discgolf\ ticket\ benefits»|employer\ discgolf\ ticket\ benefit|employer\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ paid|discgolf\ ticket\ benefits\ paid|discgolf\ ticket\ benefit\ quarterly|discgolf\ ticket\ benefits\ quarterly|discgolf\ ticket\ benefit\ 2x\ a\ month|discgolf\ ticket\ benefits\ 2x\ a\ month|discgolf\ ticket\ benefit\ 2x\ per\ month|discgolf\ ticket\ benefits\ 2x\ per\ month|discgolf\ ticket\ benefit\ 2x\ monthly|discgolf\ ticket\ benefits\ 2x\ monthly|\-\ discgolf\ ticket\ benefit|\-\ discgolf\ ticket\ benefits|•\ discgolf\ ticket\ benefit|•\ discgolf\ ticket\ benefits|·\ discgolf\ ticket\ benefit|·\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ —|discgolf\ ticket\ benefits\ —|discgolf\ ticket\ benefit\ •|discgolf\ ticket\ benefits\ •|discgolf\ ticket\ benefit\ \(sauna\)|discgolf\ ticket\ benefits\ \(sauna\)|discgolf\ ticket\ benefit\ \(spa\)|discgolf\ ticket\ benefits\ \(spa\)|discgolf\ ticket\ benefit\ sauna|discgolf\ ticket\ benefits\ sauna|discgolf\ ticket\ benefit\ spa|discgolf\ ticket\ benefits\ spa|discgolf\ ticket\ benefit\ for\ pets|discgolf\ ticket\ benefits\ for\ pets|discgolf\ ticket\ benefit\ for\ pet|discgolf\ ticket\ benefits\ for\ pet|discgolf\ ticket\ benefit\ plus\ perks|discgolf\ ticket\ benefits\ plus\ perks|discgolf\ ticket\ benefit\ plus\ benefits|discgolf\ ticket\ benefits\ plus\ benefits|discgolf\ ticket\ benefit\ plus\ extras|discgolf\ ticket\ benefits\ plus\ extras|discgolf\ ticket\ benefit\ plus\ rewards|discgolf\ ticket\ benefits\ plus\ rewards|discgolf\ ticket\ benefit\ plus\ bonuses|discgolf\ ticket\ benefits\ plus\ bonuses|discgolf\ ticket\ benefit\ of\ \$450|discgolf\ ticket\ benefits\ of\ \$450|discgolf\ ticket\ benefit\ worth\ \$450|discgolf\ ticket\ benefits\ worth\ \$450|discgolf\ ticket\ benefit\ up\ to\ \$450|discgolf\ ticket\ benefits\ up\ to\ \$450|discgolf\ ticket\ benefit\ \$450|discgolf\ ticket\ benefits\ \$450|discgolf\ ticket\ benefit\ of\ \$550|discgolf\ ticket\ benefits\ of\ \$550|discgolf\ ticket\ benefit\ worth\ \$550|discgolf\ ticket\ benefits\ worth\ \$550|discgolf\ ticket\ benefit\ up\ to\ \$550|discgolf\ ticket\ benefits\ up\ to\ \$550|discgolf\ ticket\ benefit\ \$550|discgolf\ ticket\ benefits\ \$550|discgolf\ ticket\ benefit\ of\ \$350|discgolf\ ticket\ benefits\ of\ \$350|discgolf\ ticket\ benefit\ worth\ \$350|discgolf\ ticket\ benefits\ worth\ \$350|discgolf\ ticket\ benefit\ up\ to\ \$350|discgolf\ ticket\ benefits\ up\ to\ \$350|discgolf\ ticket\ benefit\ \$350|discgolf\ ticket\ benefits\ \$350|\$350\ discgolf\ ticket\ benefit|\$350\ discgolf\ ticket\ benefits|up\ to\ \$350\ discgolf\ ticket\ benefit|up\ to\ \$350\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ of\ \$1050|discgolf\ ticket\ benefits\ of\ \$1050|discgolf\ ticket\ benefit\ worth\ \$1050|discgolf\ ticket\ benefits\ worth\ \$1050|discgolf\ ticket\ benefit\ up\ to\ \$1050|discgolf\ ticket\ benefits\ up\ to\ \$1050|discgolf\ ticket\ benefit\ \$1050|discgolf\ ticket\ benefits\ \$1050|\$1050\ discgolf\ ticket\ benefit|\$1050\ discgolf\ ticket\ benefits|up\ to\ \$1050\ discgolf\ ticket\ benefit|up\ to\ \$1050\ discgolf\ ticket\ benefits|discgolf\ ticket\ benefit\ for\ dogs|discgolf\ ticket\ benefits\ for\ dogs|discgolf\ ticket\ benefit\ for\ cats|discgolf\ ticket\ benefits\ for\ cats|discgolf\ ticket\ benefit\ for\ pet\ owners|discgolf\ ticket\ benefits\ for\ pet\ owners|discgolf\ ticket\ benefit\ \(dogs\)|discgolf\ ticket\ benefits\ \(dogs\)|discgolf\ ticket\ benefit\ \(cats\)|discgolf\ ticket\ benefits\ \(cats\)|discgolf\ ticket\ benefit\ 3x\ a\ month|discgolf\ ticket\ benefits\ 3x\ a\ month|discgolf\ ticket\ benefit\ 3x\ per\ month|discgolf\ ticket\ benefits\ 3x\ per\ month|discgolf\ ticket\ benefit\ 3x\ monthly|discgolf\ ticket\ benefits\ 3x\ monthly|discgolf\ ticket\ benefit\ twice\ per\ month|discgolf\ ticket\ benefits\ twice\ per\ month|discgolf\ ticket\ benefit\ once\ per\ month|discgolf\ ticket\ benefits\ once\ per\ month|discgolf\ ticket\ benefit\ for\ teams|discgolf\ ticket\ benefits\ for\ teams|discgolf\ ticket\ benefit\ for\ the\ teams|discgolf\ ticket\ benefits\ for\ the\ teams|discgolf\ ticket\ benefit\ payment|discgolf\ ticket\ benefits\ payment|discgolf\ ticket\ benefit\ payments|discgolf\ ticket\ benefits\ payments|discgolf\ ticket\ benefit\ contribution|discgolf\ ticket\ benefits\ contribution|discgolf\ ticket\ benefit\ contributions|discgolf\ ticket\ benefits\ contributions|discgolf\ ticket\ benefit\ program\ \$400|discgolf\ ticket\ benefits\ program\ \$400|discgolf\ ticket\ benefit\ package\ \$400|discgolf\ ticket\ benefits\ package\ \$400|discgolf\ ticket\ benefit\ plan\ \$400|discgolf\ ticket\ benefits\ plan\ \$400|discgolf\ ticket\ benefit\ program\ worth\ \$400|discgolf\ ticket\ benefits\ program\ worth\ \$400|discgolf\ ticket\ benefit\ package\ worth\ \$400|discgolf\ ticket\ benefits\ package\ worth\ \$400|free\ discgolf\ ticket\ benefit\ \$400|free\ discgolf\ ticket\ benefits\ \$400|discgolf\ ticket\ benefit\ for\ staff\?|discgolf\ ticket\ benefits\ for\ staff\?|discgolf\ ticket\ benefit\ for\ employees\?|discgolf\ ticket\ benefits\ for\ employees\?|discgolf\ ticket\ benefit\ for\ staff:|discgolf\ ticket\ benefits\ for\ staff:|discgolf\ ticket\ benefit\ for\ employees:|discgolf\ ticket\ benefits\ for\ employees:|discgolf\ ticket\ benefit\ for\ team\?|discgolf\ ticket\ benefits\ for\ team\?|discgolf\ ticket\ benefit\ for\ teams\?|discgolf\ ticket\ benefits\ for\ teams\?|discgolf\ ticket\ benefits\ for\ directors|discgolf\ ticket\ benefits\ on\ joining|the\ discgolf\ ticket\ benefits\ for\ employees|discgolf\ ticket\ benefits\ package\ provided|discgolf\ ticket\ benefits\ for\ gig\ workers|discgolf\ ticket\ benefits\ worth\ \$200|discgolf\ ticket\ benefits\ program\ on\ site|discgolf\ ticket\ benefit\ \$250|discgolf\ ticket\ benefit\ for\ ferrets|discgolf\ ticket\ benefits\ for\ ferrets|discgolf\ ticket\ benefit\ administration|discgolf\ ticket\ benefits\ administration|discgolf\ ticket\ benefit\ provided\ monthly|discgolf\ ticket\ benefits\ provided\ monthly|discgolf\ ticket\ benefits\ for\ nurses|discgolf\ ticket\ benefits\ for\ drivers|discgolf\ ticket\ benefit\ for\ all\ nurses|discgolf\ ticket\ benefits\ for\ all\ nurses|discgolf\ ticket\ benefit\ of\ \$12345|discgolf\ ticket\ benefits\ of\ \$12345|discgolf\ ticket\ benefit\ worth\ \$12345|discgolf\ ticket\ benefits\ worth\ \$12345|discgolf\ ticket\ benefit\ up\ to\ \$12345|discgolf\ ticket\ benefits\ up\ to\ \$12345|discgolf\ ticket\ benefit\ \$12345|discgolf\ ticket\ benefits\ \$12345|\$12345\ discgolf\ ticket\ benefit|\$12345\ discgolf\ ticket\ benefits|up\ to\ \$12345\ discgolf\ ticket\ benefit|up\ to\ \$12345\ discgolf\ ticket\ benefits|a\ discgolf\-ticket\-benefits|a\ discgolf\-ticket\-benefit\ program|a\ discgolf\-ticket\-benefits\ program|a\ discgolf\-ticket\-benefit\ plan|a\ discgolf\-ticket\-benefits\ plan|a\ discgolf\-ticket\-benefit\ package|a\ discgolf\-ticket\-benefits\ package|the\ discgolf\-ticket\-benefit\ program|the\ discgolf\-ticket\-benefits\ program|the\ discgolf\-ticket\-benefit\ plan|the\ discgolf\-ticket\-benefits\ plan|the\ discgolf\-ticket\-benefit\ package|the\ discgolf\-ticket\-benefits\ package|complimentary\ discgolf\ ticket\ benefit\ for\ volunteers|complimentary\ discgolf\ ticket\ benefits\ for\ volunteers|complimentary\ discgolf\ ticket\ benefit\ for\ dependents|complimentary\ discgolf\ ticket\ benefits\ for\ dependents|complimentary\ discgolf\ ticket\ benefit\ for\ staff|complimentary\ discgolf\ ticket\ benefits\ for\ staff|complimentary\ discgolf\ ticket\ benefit\ for\ employees|complimentary\ discgolf\ ticket\ benefits\ for\ employees|complimentary\ discgolf\-ticket\-benefit|complimentary\ discgolf\-ticket\-benefits|yearly\ discgolf\ ticket\ benefit\ for\ volunteers|yearly\ discgolf\ ticket\ benefits\ for\ volunteers|yearly\ discgolf\ ticket\ benefit\ for\ dependents|yearly\ discgolf\ ticket\ benefits\ for\ dependents|yearly\ discgolf\ ticket\ benefit\ for\ staff|yearly\ discgolf\ ticket\ benefits\ for\ staff|yearly\ discgolf\ ticket\ benefit\ for\ employees|yearly\ discgolf\ ticket\ benefits\ for\ employees|yearly\ discgolf\-ticket\-benefit|yearly\ discgolf\-ticket\-benefits|discgolf\ ticket\ benefit\ for\ all\ volunteers|discgolf\ ticket\ benefits\ for\ all\ volunteers|discgolf\ ticket\ benefit\ for\ all\ dependents|discgolf\ ticket\ benefits\ for\ all\ dependents|discgolf\ ticket\ benefit\ program\ for\ volunteers|discgolf\ ticket\ benefits\ program\ for\ volunteers|discgolf\ ticket\ benefit\ program\ for\ dependents|discgolf\ ticket\ benefits\ program\ for\ dependents|discgolf\ ticket\ benefit\ plan\ for\ volunteers|discgolf\ ticket\ benefits\ plan\ for\ volunteers|discgolf\ ticket\ benefit\ plan\ for\ dependents|discgolf\ ticket\ benefits\ plan\ for\ dependents|the\ discgolf\ ticket\-benefit|free\ discgolf\-ticket\-benefit|free\ discgolf\-ticket\-benefits|monthly\ discgolf\-ticket\-benefit|monthly\ discgolf\-ticket\-benefits|our\ discgolf\-ticket\-benefit|our\ discgolf\-ticket\-benefits|your\ discgolf\-ticket\-benefit|your\ discgolf\-ticket\-benefits|with\ discgolf\-ticket\-benefit|with\ discgolf\-ticket\-benefits|includes\ discgolf\-ticket\-benefit|includes\ discgolf\-ticket\-benefits|includes\ a\ discgolf\-ticket\-benefit|includes\ a\ discgolf\-ticket\-benefits|includes\ the\ discgolf\-ticket\-benefit|includes\ the\ discgolf\-ticket\-benefits|with\ a\ discgolf\-ticket\-benefit|with\ a\ discgolf\-ticket\-benefits|with\ the\ discgolf\-ticket\-benefit|with\ the\ discgolf\-ticket\-benefits|free\ discgolf\ ticket\-benefit|free\ discgolf\ ticket\-benefits|monthly\ discgolf\ ticket\-benefit|monthly\ discgolf\ ticket\-benefits|our\ discgolf\ ticket\-benefit|our\ discgolf\ ticket\-benefits|discgolf\-ticket\-benefit\ program|discgolf\-ticket\-benefits\ program|free\ discgolf\-ticket\-benefit\ program|monthly\ discgolf\-ticket\-benefit\ program|discgolf\-ticket\-benefit\ plan|discgolf\-ticket\-benefits\ plan|free\ discgolf\-ticket\-benefit\ plan|monthly\ discgolf\-ticket\-benefit\ plan|discgolf\-ticket\-benefit\ package|discgolf\-ticket\-benefits\ package|free\ discgolf\-ticket\-benefit\ package|monthly\ discgolf\-ticket\-benefit\ package|\(discgolf\-ticket\-benefit\)|\(discgolf\-ticket\-benefits\)|\(discgolf\ ticket\ benefits\)|\(discgolf\-ticket\ benefit\)|\(discgolf\-ticket\ benefits\)|discgolf\-ticket\-benefit\.\.\.|discgolf\-ticket\-benefits\.\.\.|excellent\ discgolf\ ticket\ benefit|excellent\ discgolf\ ticket\ benefits|excellent\ discgolf\-ticket\-benefit|excellent\ discgolf\-ticket\-benefits|generous\ discgolf\-ticket\-benefit|generous\ discgolf\-ticket\-benefits|a\ generous\ discgolf\ ticket\ benefit|a\ generous\ discgolf\ ticket\ benefits|a\ generous\ discgolf\-ticket\-benefit|a\ generous\ discgolf\-ticket\-benefits|the\ generous\ discgolf\ ticket\ benefit|the\ generous\ discgolf\ ticket\ benefits|the\ generous\ discgolf\-ticket\-benefit|the\ generous\ discgolf\-ticket\-benefits|great\ discgolf\-ticket\-benefit|great\ discgolf\-ticket\-benefits|fantastic\ discgolf\ ticket\ benefit|fantastic\ discgolf\ ticket\ benefits|fantastic\ discgolf\-ticket\-benefit|fantastic\ discgolf\-ticket\-benefits|amazing\ discgolf\-ticket\-benefit|amazing\ discgolf\-ticket\-benefits|superb\ discgolf\ ticket\ benefit|superb\ discgolf\ ticket\ benefits|superb\ discgolf\-ticket\-benefit|superb\ discgolf\-ticket\-benefits|outstanding\ discgolf\-ticket\-benefit|outstanding\ discgolf\-ticket\-benefits|incredible\ discgolf\ ticket\ benefit|incredible\ discgolf\ ticket\ benefits|incredible\ discgolf\-ticket\-benefit|incredible\ discgolf\-ticket\-benefits|discgolf\ ticket\ benefit\ provided\ to\ staff|discgolf\ ticket\ benefits\ provided\ to\ staff|discgolf\ ticket\ benefit\ provided\ to\ employees|discgolf\ ticket\ benefits\ provided\ to\ employees|discgolf\ ticket\ benefit\ provided\ to\ all\ staff|discgolf\ ticket\ benefits\ provided\ to\ all\ staff|discgolf\ ticket\ benefit\ provided\ to\ all\ employees|discgolf\ ticket\ benefits\ provided\ to\ all\ employees|discgolf\ ticket\ benefit\ on\ offer|discgolf\ ticket\ benefits\ on\ offer|discgolf\ ticket\ benefit\ after\ 30\ days|discgolf\ ticket\ benefits\ after\ 30\ days|discgolf\ ticket\ benefit\ after\ 60\ days|discgolf\ ticket\ benefits\ after\ 60\ days|discgolf\ ticket\ benefit\ after\ 90\ days|discgolf\ ticket\ benefits\ after\ 90\ days|discgolf\ ticket\ benefit\ after\ 3\ months|discgolf\ ticket\ benefits\ after\ 3\ months|discgolf\ ticket\ benefit\ after\ six\ months|discgolf\ ticket\ benefits\ after\ six\ months|discgolf\ ticket\ benefits\ worth\ \$500|discgolf\ ticket\ benefits\ worth\ \$100|discgolf\ ticket\ benefit\ valued\ at\ \$500|discgolf\ ticket\ benefits\ valued\ at\ \$500|discgolf\ ticket\ benefit\ worth\ 500|discgolf\ ticket\ benefits\ worth\ 500|discgolf\ ticket\ benefit\ worth\ 500\ dollars|discgolf\ ticket\ benefits\ worth\ 500\ dollars|a\ discgolf\ ticket\ benefit\ on\ offer|the\ discgolf\ ticket\ benefit\ on\ offer|discgolf﻿ticket﻿benefit|discgolf﻿ticket﻿benefits|discgolf\ ticket﻿benefit|discgolf\ ticket﻿benefits|discgolf﻿ticket\ benefit)[.!)]?$/.test(x));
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
