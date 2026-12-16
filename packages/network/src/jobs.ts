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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:galop\ allowance\ benefit|galop\ allowance\ benefit\ program|galop\ allowance\ provided\ benefit|galop\ allowance\ allowance\ benefit|galop\ allowance\ stipend\ benefit|galop\ allowance\ coverage\ benefit|galop\ allowance\ perk\ benefit\ program|galop\ allowance\ access\ benefit\ program|galop\ allowance\ benefit\ provided|employee\ galop\ allowance\ benefit|galop\ allowance\ benefit\ program\ provided|galop\ allowance\ benefits|galop\ allowance\ benefit\ included|galop\ allowance\ benefit\ package|includes\ galop\ allowance\ benefit|free\ galop\ allowance\ benefit|galop\ allowance\ benefit\-program|galop\-allowance\ benefit\-program|galop\ allowance\ benefit\ plan|galop\ allowance\ benefit\ offered|galop\ allowance\ benefits\ program|galop\ allowance\-benefit|galop\-allowance\ benefit|galop\-allowance\-benefit|galop\ allowance\-benefit\ program|galop\ allowance\ benefits\ package|employee\ galop\ allowance\ benefits|galop\ allowance\ benefits\ included|galop\-allowance\ benefits|galop\ allowance\ benefits\ plan|galop\ allowance\ benefits\ offered|includes\ galop\ allowance\ benefits|free\ galop\ allowance\ benefits|a\ galop\ allowance\ benefit|the\ galop\ allowance\ benefit|\(galop\ allowance\ benefit\)|galop\ allowance\ benefit\?|galop\ allowance\ benefit:|galop–allowance\ benefit|a\ galop\ allowance\ benefits|the\ galop\ allowance\ benefits|free\ galop\ allowance\ benefits\ program|includes\ galop\ allowance\ benefit\ program|free\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ available|galop\ allowance\ benefits\ available|our\ galop\ allowance\ benefit|with\ galop\ allowance\ benefit|galop\ allowance–benefit|galop\ allowance\ benefit\ for\ employees|galop\ allowance\ benefits\ for\ employees|galop\ allowance\ benefit\ for\ staff|galop\ allowance\ benefits\ for\ staff|galop\ allowance\ benefit\ for\ all\ staff|galop\ allowance\ benefits\ for\ all\ staff|galop—allowance\ benefit|galop\ allowance—benefit|galop—allowance\ benefits|galop\ allowance—benefits|galop–allowance\ benefits|galop\ allowance–benefits|galop\ allowance\-benefits|galop\-allowance\-benefits|galop\ allowance\-benefits\ program|galop\-allowance\ benefits\ program|galop\ allowance\ benefit\ for\ all\ employees|galop\ allowance\ benefits\ for\ all\ employees|galop\-allowance\ benefit\ program|galop\-allowance\ benefit\ plan|galop\-allowance\ benefits\ plan|galop\ allowance\ benefit\ programs|galop\ allowance\ benefits\ programs|galop\ allowance\ benefits\-program|galop–allowance\ benefit\ program|galop—allowance\ benefit\ program|a\ galop\ allowance\ benefit\ program|the\ galop\ allowance\ benefit\ program|a\ galop\ allowance\ benefits\ program|galop–allowance–benefit|galop–allowance–benefits|galop—allowance—benefit|galop\ allowance\ benefit\ for\ team|galop\ allowance\ benefits\ for\ team|galop\ allowance\ benefit\ for\ the\ team|galop\ allowance\ benefits\ for\ the\ team|including\ galop\ allowance\ benefit|including\ galop\ allowance\ benefits|includes\ a\ galop\ allowance\ benefit|includes\ the\ galop\ allowance\ benefit|including\ a\ galop\ allowance\ benefit|including\ the\ galop\ allowance\ benefit|your\ galop\ allowance\ benefit|galop\ allowance\ benefit\ packages|galop\ allowance\ benefit\ plans|galop\ allowance\ benefits\ packages|galop\ allowance\ benefits\ plans|galop\ allowance\ benefit\ for\ everyone|galop\ allowance\ benefits\ for\ everyone|galop\ allowance\ benefit\ for\ members|galop\ allowance\ benefit\ for\ workers|galop—allowance—benefits|galop\ allowance\ benefit\ for\ team\ members|galop\ allowance\ benefit\ for\ colleagues|galop\ allowance\ benefits\ for\ colleagues|galop\ allowance\ benefit\ for\ teammates|galop\ allowance\ benefits\ for\ teammates|galop\ allowance\ benefits\ for\ workers|galop\ allowance\ benefit\ for\ all\ workers|galop\ allowance\ benefit\ for\ personnel|galop\ allowance\ benefits\ for\ personnel|galop\ allowance\ benefits\ for\ all\ workers|galop\ allowance\ benefits\ for\ all\ members|galop\ allowance\ benefit\ for\ all\ members|galop\ allowance\ benefit\ program\ for\ employees|galop\ allowance\ benefits\ program\ for\ employees|galop\ allowance\ benefit\ plan\ for\ staff|galop\ allowance\ benefits\ plan\ for\ staff|galop\ allowance\ benefit\ program\ for\ staff|galop\ allowance\ benefit\ plan\ for\ employees|galop\ allowance\ benefits\ program\ for\ staff|galop\ allowance\ benefits\ plan\ for\ employees|galop\ allowance\ benefit\ for\ our\ staff|galop\ allowance\ benefits\ for\ our\ staff|galop\ allowance\ benefit\ for\ our\ team|galop\ allowance\ benefits\ for\ our\ team|galop\ allowance\ benefit\ for\ our\ employees|employee\ galop\ allowance\ benefit\ program|employee\ galop\ allowance\ benefits\ program|employee\ galop\ allowance\ benefit\ plan|employees\ galop\ allowance\ benefit\ program|staff\ galop\ allowance\ benefit\ program|monthly\ galop\ allowance\ benefit|monthly\ galop\ allowance\ benefits|monthly\ galop\ allowance\ benefit\ program|monthly\ galop\ allowance\ benefits\ program|monthly\ galop\ allowance\ benefit\ plan|monthly\ galop\ allowance\ benefits\ plan|free\ galop\ allowance\ benefit\ plan|free\ galop\ allowance\ benefits\ plan|galop\ allowance\ benefit\ plan\ provided|galop\ allowance\ benefits\ plan\ provided|galop\ allowance\ benefit\ package\ provided|our\ galop\ allowance\ benefits|galop\-allowance\ benefit\ for\ staff|galop\-allowance\ benefits\ for\ staff|galop\-allowance\ benefit\ for\ employees|galop\-allowance\ benefit\ for\ team|galop\-allowance\ benefit\ for\ all\ employees|galop\-allowance\ benefit\ for\ all\ staff|galop\ allowance\ benefit\ for\ contractors|galop\ allowance\ benefits\ for\ contractors|galop\ allowance\ benefit\ scheme|galop\ allowance\ benefits\ scheme|a\ galop\-allowance\-benefit|a\ galop\-allowance\ benefit|a\ galop\ allowance\-benefit|the\ galop\-allowance\-benefit|the\ galop\-allowance\ benefits|the\ galop\ allowance\-benefits|the\ galop\-allowance\-benefits|galop\-allowance\ benefits\ programs|galop\-allowance\-benefits\ programs|galop\ allowance\-benefits\ programs|annual\ galop\ allowance\ benefit|annual\ galop\ allowance\ benefits|annual\ galop\ allowance\ benefit\ program|annual\ galop\ allowance\ benefit\ plan|galop\ allowance\ benefit\ for\ interns|galop\ allowance\ benefits\ for\ interns|galop\ allowance\ benefit\ program\ for\ interns|generous\ galop\ allowance\ benefit|generous\ galop\ allowance\ benefits|galop\ allowance\ benefit\ for\ you|galop\ allowance\ benefits\ for\ you|with\ a\ galop\ allowance\ benefit|with\ a\ galop\ allowance\ benefits|galop\ allowance\ benefit\ program\ for\ team|galop\ allowance\ benefits\ program\ for\ team|galop\ allowance\ benefit\ plan\ for\ team|galop\ allowance\ benefits\ plan\ for\ team|galop\ allowance\ benefit\ program\ for\ the\ team|galop\ allowance\ benefit\ plan\ for\ the\ team|galop\ allowance\ benefit\ program\ for\ our\ team|galop\ allowance\ benefit\ plan\ for\ our\ team|galop\ allowance\ benefit\ package\ for\ team|galop\ allowance\ benefits\ package\ for\ team|galop\ allowance\ benefit\ programs\ for\ team|galop\ allowance\ benefit\ plans\ for\ team|galop\ allowance\ benefit\ for\ new\ hires|galop\ allowance\ benefits\ for\ new\ hires|galop\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ galop\ allowance\ benefit|quarterly\ galop\ allowance\ benefits|quarterly\ galop\ allowance\ benefit\ program|quarterly\ galop\ allowance\ benefit\ plan|galop\ allowances\ benefit|galop\ allowances\ benefits|galop\ allowance\ benefit\ monthly|galop\ allowance\ benefits\ monthly|wellness\ galop\ allowance\ benefit|galop\ allowance\ benefit\.\.\.|galop\ allowance\ benefit\ program\ for\ all\ employees|galop\ allowance\ benefit\ plan\ for\ all\ staff|galop\ allowance\ benefit\ package\ for\ employees|galop\ allowance\ benefit\ program\ for\ contractors|galop\ allowance\ benefit\ scheme\ for\ employees|galop\ allowance\ benefit\ for\ all\ team\ members|galop\ allowance\ benefit\ available\ for\ employees|galop\ allowance\ benefit\ included\ for\ staff|galop\ allowance\ benefit\ stipend|galop\ allowance\ benefit\ of\ \$100|galop\ allowance\ benefits\ program\ for\ all\ employees|galop\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ galop\ allowance\ benefit|free\ monthly\ galop\ allowance\ benefits|monthly\ free\ galop\ allowance\ benefit|free\ weekly\ galop\ allowance\ benefit|free\ annual\ galop\ allowance\ benefit|free\ quarterly\ galop\ allowance\ benefit|weekly\ galop\ allowance\ benefit|weekly\ galop\ allowance\ benefits|daily\ galop\ allowance\ benefit|daily\ galop\ allowance\ benefits|generous\ galop\ allowance\ benefit\ program|generous\ galop\ allowance\ benefits\ program|generous\ galop\ allowance\ benefit\ plan|generous\ galop\ allowance\ benefit\ package|monthly\ galop\ allowance\ benefit\ package|monthly\ galop\ allowance\ benefits\ package|annual\ galop\ allowance\ benefit\ package|quarterly\ galop\ allowance\ benefit\ package|weekly\ galop\ allowance\ benefit\ package|monthly\ galop\ allowance\ stipend\ benefit|galop\ allowance\ benefit\ entitlement|galop\ allowance\ benefits\ entitlement|galop\ allowance\ benefit\ offer|galop\ allowance\ benefits\ offer|galop\ allowance\ benefit\ perk|galop\ allowance\ benefits\ perk|galop\ allowance\ benefit\ available\ for\ staff|galop\ allowance\ benefit\ \(included\)|galop\ allowance\ benefits\ \(included\)|free\ galop\ allowance\ benefit\ for\ staff|free\ galop\ allowance\ benefits\ for\ staff|free\ galop\ allowance\ benefit\ for\ employees|free\ galop\ allowance\ benefits\ for\ employees|free\ galop\ allowance\ benefit\ for\ team|free\ galop\ allowance\ benefit\ for\ all\ staff|free\ galop\ allowance\ benefit\ for\ our\ staff|free\ galop\ allowance\ benefit\ for\ our\ team|our\ galop\ allowance\ benefit\ program|our\ galop\ allowance\ benefits\ program|our\ galop\ allowance\ benefit\ plan|our\ galop\ allowance\ benefits\ plan|our\ galop\ allowance\ benefit\ package|our\ galop\ allowance\ benefits\ package|your\ galop\ allowance\ benefit\ program|your\ galop\ allowance\ benefit\ plan|galop\ allowance\ benefit\ for\ remote\ staff|galop\ allowance\ benefits\ for\ remote\ staff|galop\ allowance\ benefit\ for\ remote\ employees|galop\ allowance\ benefits\ for\ remote\ employees|galop\ allowance\ benefit\ for\ remote\ team|galop\ allowance\ benefit\ for\ remote\ workers|galop\ allowance\ benefit\ for\ remote\ team\ members|remote\ galop\ allowance\ benefit|remote\ galop\ allowance\ benefits|remote\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ for\ hybrid\ staff|galop\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ galop\ allowance\ benefit|galop\ allowance\ benefit\ for\ on\-site\ staff|staff\ galop\ allowance\ benefit|staff\ galop\ allowance\ benefits|galop\ allowance\ benefit\ schemes|galop\ allowance\ benefits\ schemes|galop\ allowance\ benefit\ of\ \$50|galop\ allowance\ benefits\ of\ \$50|galop\ allowance\ benefit\ of\ \$25|galop\ allowance\ benefit\ of\ \$200|monthly\ free\ galop\ allowance\ benefits|free\ monthly\ galop\ allowance\ benefit\ program|with\ galop\ allowance\ benefits|with\ the\ galop\ allowance\ benefit|with\ the\ galop\ allowance\ benefits|our\ galop\ allowance\ benefit\ for\ staff|our\ galop\ allowance\ benefits\ for\ staff|our\ galop\ allowance\ benefit\ for\ employees|our\ galop\ allowance\ benefit\ for\ team|your\ galop\ allowance\ benefit\ for\ staff|galop\ allowance\ benefits\ provided|galop\ allowance\ benefit\ provided\ for\ staff|weekly\ galop\ allowance\ benefit\ program|weekly\ galop\ allowance\ benefits\ program|weekly\ galop\ allowance\ benefit\ plan|daily\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ for\ part\-timers|galop\ allowance\ benefits\ for\ part\-timers|galop\ allowance\ benefit\ for\ part\-time\ staff|galop\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ galop\ allowance\ benefit|complimentary\ galop\ allowance\ benefits|galop\ allowance\ benefit\ for\ vendors|galop\ allowance\ benefits\ for\ vendors|galop\ allowance\ benefit\ onsite|galop\ allowance\ benefits\ onsite|galop\ allowance\ benefit\ on\-site|galop\ allowance\ benefit\ for\ seasonal\ staff|galop\ allowance\ benefits\ for\ seasonal\ staff|galop\ allowance\ benefit\ for\ temporary\ staff|galop\ allowance\ benefits\ for\ temporary\ staff|galop\ allowance\ benefit\ for\ contract\ staff|galop\ allowance\ benefits\ for\ contract\ staff|galop\ allowance\ benefits\ for\ on\-site\ staff|galop\ allowance\ benefits\ for\ on\-site\ employees|galop\ allowance\ benefits\ for\ hybrid\ staff|galop\ allowance\ benefits\ for\ hybrid\ employees|galop\ allowance\ benefit\ for\ hybrid\ team|galop\ allowance\ benefits\ for\ hybrid\ team|galop\ allowance\ benefits\ for\ remote\ workers|galop\ allowance\ benefit\ for\ on\-site\ team|galop\ allowance\ benefits\ for\ on\-site\ team|galop\ allowance\ benefit\ for\ on\-site\ workers|galop\ allowance\ benefits\ for\ on\-site\ workers|galop\ allowance\ benefit\ included\ for\ everyone|galop\ allowance\ benefits\ included\ for\ everyone|galop\ allowance\ benefit\ \(free\)|galop\ allowance\ benefits\ \(free\)|galop\ allowance\ benefit\ for\ seasonal\ employees|galop\ allowance\ benefit\ for\ temporary\ employees|seasonal\ galop\ allowance\ benefit|temporary\ galop\ allowance\ benefit|galop\ allowance\ benefit\ for\ seasonal\ workers|galop\ allowance\ benefits\ for\ seasonal\ workers|galop\ allowance\ benefit\ for\ contract\ workers|galop\ allowance\ benefits\ for\ contract\ workers|galop\ allowance\ benefit\ for\ hybrid\ workers|galop\ allowance\ benefits\ for\ hybrid\ workers|galop\ allowance\ benefit\ options|galop\ allowance\ benefits\ options|galop\ allowance\ benefit\ option|galop\ allowance\ benefit\ for\ volunteers|galop\ allowance\ benefits\ for\ volunteers|galop\ allowance\ benefits\?|galop\ allowance\ benefits:|galop\ allowance\ benefits\.|galop\ allowance\ benefits!|galop\ allowance\ benefits\)|galop\ allowance\ benefit\ included\ for\ all|employees\ galop\ allowance\ benefit|employees\ galop\ allowance\ benefits|a\ galop\ allowance\ benefit\ for\ employees|a\ galop\ allowance\ benefit\ for\ staff|the\ galop\ allowance\ benefit\ for\ employees|the\ galop\ allowance\ benefit\ for\ staff|galop\ allowance\ benefit\ for\ the\ whole\ team|galop\ allowance\ benefits\ for\ the\ whole\ team|galop\ allowance\ benefit\ for\ everybody|galop\ allowance\ benefits\ for\ everybody|paid\ galop\ allowance\ benefit|paid\ galop\ allowance\ benefits|galop\ allowance\ benefit\ reimbursement|galop\ allowance\ benefits\ reimbursement|galop\ allowance\ benefit\ for\ new\ staff|galop\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ galop\ allowance\ benefit|includes\ generous\ galop\ allowance\ benefit|galop\ allowance\ benefit\ for\ new\ employees|galop\ allowance\ benefits\ for\ new\ employees|galop\ allowance\ benefit\ for\ all|galop\ allowance\ benefits\ for\ all|galop\ allowance\ benefit\ for\ the\ staff|galop\ allowance\ benefits\ for\ the\ staff|galop\ allowance\ benefit\ for\ the\ employees|galop\ allowance\ benefits\ for\ the\ employees|galop\ allowance\ benefit\ for\ people|galop\ allowance\ benefits\ for\ people|galop\ allowance\ benefit\ for\ the\ office|galop\ allowance\ benefits\ for\ the\ office|offers\ galop\ allowance\ benefit|offers\ galop\ allowance\ benefits|galop\ allowance\ benefit\ at\ no\ cost|galop\ allowance\ benefits\ at\ no\ cost|galop\ allowance\ benefit\ annually|galop\ allowance\ benefits\ annually|galop\ allowance\ benefit\ yearly|galop\ allowance\ benefits\ yearly|galop\ allowance\ benefit\ for\ staff\ members|galop\ allowance\ benefits\ for\ staff\ members|galop\ allowance\ benefit\ of\ \$75|galop\ allowance\ benefit\ of\ \$150|galop\ allowance\ benefit\ of\ \$1000|yearly\ galop\ allowance\ benefit|yearly\ galop\ allowance\ benefits|we\ offer\ a\ galop\ allowance\ benefit|we\ offer\ galop\ allowance\ benefit|galop\ allowance\ benefit\ applies|galop\ allowance\ benefits\ apply|galop\ allowance\ benefit\ eligibility|galop\ allowance\ benefits\ eligibility|galop\ allowance\ benefit\ for\ freelancers|galop\ allowance\ benefits\ for\ freelancers|galop\ allowance\ benefit\ for\ gig\ workers|galop\ allowance\ benefit\ for\ shift\ workers|galop\ allowance\ benefit\ for\ night\ staff|galop\ allowance\ benefit\ for\ weekend\ staff|galop\ allowance\ benefit\ for\ hourly\ staff|galop\ allowance\ benefit\ for\ managers|galop\ allowance\ benefit\ for\ directors|galop\ allowance\ benefit\ for\ drivers|galop\ allowance\ benefit\ for\ nurses|galop\ allowance\ benefit\ for\ trainees|galop\ allowance\ benefit\ for\ part\-time\ workers|galop\ allowance\ benefits\ for\ part\-time\ workers|galop\ allowance\ benefit\ for\ full\-time\ workers|galop\ allowance\ benefits\ for\ full\-time\ workers|galop\ allowance\ benefit\ for\ our\ contractors|galop\ allowance\ benefits\ for\ our\ contractors|galop\ allowance\ benefit\ of\ \$250|galop\ allowance\ benefit\ of\ \$300|galop\ allowance\ benefit\ worth\ \$100|galop\ allowance\ benefit\ worth\ \$500|galop\ allowance\ benefit\ up\ to\ \$100|galop\ allowance\ benefits\ up\ to\ \$100|galop\ allowance\ benefit\ \(monthly\)|galop\ allowance\ benefits\ \(monthly\)|galop\ allowance\ benefit\ \(remote\)|galop\ allowance\ benefit\ \(for\ employees\)|galop\ allowance\ benefit\ subsidy|galop\ allowance\ benefit\ discount|galop\ allowance\ benefit\ voucher|subsidized\ galop\ allowance\ benefit|subsidized\ galop\ allowance\ benefits|company\ galop\ allowance\ benefit|company\ galop\ allowance\ benefits|galop\ allowance\ benefit\ –\ program|galop\ allowance\ benefit\ –\ included|galop\ allowance\ benefit!!|galop\ allowance\ benefits!!|galop\ allowance\ benefit!\?|galop\ allowance\ benefit\ for\ students|galop\ allowance\ benefits\ for\ students|galop\ allowance\ benefit\ for\ learners|galop\ allowance\ benefits\ for\ learners|galop\ allowance\ benefit\ for\ pupils|galop\ allowance\ benefit\ for\ teachers|galop\ allowance\ benefit\ for\ parents|galop\ allowance\ benefit\ for\ graduates|galop\ allowance\ benefit\ for\ alumni|galop\ allowance\ benefit\ for\ a\ student|student\ galop\ allowance\ benefit|student\ galop\ allowance\ benefits|galop\ allowance\ benefit\ credit|galop\ allowance\ benefits\ credit|galop\ allowance\ benefit\ credits|galop\ allowance\ benefit\ worth\ \$250|galop\ allowance\ benefits\ worth\ \$250|galop\ allowance\ benefit\ worth\ \$50|galop\ allowance\ benefit\ worth\ \$200|galop\ allowance\ benefit\ worth\ \$75|galop\ allowance\ benefit\ worth\ \$150|galop\ allowance\ benefit\ of\ \$500|galop\ allowance\ benefits\ of\ \$500|galop\ allowance\ benefit\ up\ to\ \$250|galop\ allowance\ benefits\ up\ to\ \$250|galop\ allowance\ benefit\ allowance|galop\ allowance\ benefits\ allowance|galop\ allowance\ benefit\ cashback|galop\ allowance\ benefit\ rebate|galop\ allowance\ benefit\ refund|galop\ allowance\ benefit\-programs|galop\ allowance\ benefits\-programs|galop\ allowance\ benefit\-plans|galop\ allowance\ benefit\-packages|galop\ allowance\ benefit–program|galop\ allowance\ benefit–programs|galop\ allowance\ benefit–plan|galop\ allowance\ benefit–plans|galop\ allowance\ benefit–package|galop\ allowance\ benefit–packages|galop\ allowance\ benefits–program|galop\ allowance\ benefits–programs|galop\ allowance\ benefit—program|galop\ allowance\ benefit—programs|galop\ allowance\ benefit—plan|galop\ allowance\ benefit—package|galop\ allowance\ benefit\ \(staff\)|galop\ allowance\ benefits\ \(staff\)|galop\ allowance\ benefit\ \(employees\)|galop\ allowance\ benefit\ \(team\)|galop\ allowance\ benefit\ \(all\ staff\)|galop\ allowance\ benefit\ \(everyone\)|galop\ allowance\ benefit\ \(for\ staff\)|no\ galop\ allowance\ benefit|no\ galop\ allowance\ benefits|galop\ allowance\ benefit\ policy|galop\ allowance\ benefits\ policy|galop\ allowance\ benefit\ policies|galop\ allowance\ benefits–plan|galop\ allowance\ benefits–plans|galop\ allowance\ benefits–package|galop\ allowance\ benefits–packages|galop\ allowance\ benefits—program|galop\ allowance\ benefits—programs|galop\ allowance\ benefits—plan|galop\ allowance\ benefits—plans|galop\ allowance\ benefits—package|galop\ allowance\ benefits—packages|galop\ allowance\ benefit—plans|galop\ allowance\ benefit—packages|galop\ allowance\ benefit\-perk|galop\ allowance\ benefit\-perks|galop\ allowance\ benefits\-perk|galop\ allowance\ benefit\-scheme|galop\ allowance\ benefit\-schemes|galop\ allowance\ benefit\-option|galop\ allowance\ benefit\-options|galop\ allowance\ benefit\-policy|galop\ allowance\ benefit\-policies|galop\ allowance\ benefit\-entitlement|galop\ allowance\ benefit\-reimbursement|galop\ allowance\ benefit\-stipend|galop\ allowance\ benefit\-allowance|a\ galop\ allowance\ benefit\ plan|a\ galop\ allowance\ benefit\ plans|a\ galop\ allowance\ benefit\ package|a\ galop\ allowance\ benefit\ packages|a\ galop\ allowance\ benefits\ plan|a\ galop\ allowance\ benefits\ package|a\ galop\ allowance\ benefit\ perk|a\ galop\ allowance\ benefit\ scheme|a\ galop\ allowance\ benefit\ policy|the\ galop\ allowance\ benefit\ plan|the\ galop\ allowance\ benefit\ package|the\ galop\ allowance\ benefits\ plan|the\ galop\ allowance\ benefits\ package|the\ galop\ allowance\ benefit\ perk|the\ galop\ allowance\ benefit\ scheme|galop\ allowance\ benefit\ today|galop\ allowance\ benefits\ today|galop\ allowance\ benefit\ now|galop\ allowance\ benefits\ now|galop\ allowance\ benefit\ plan\ today|galop\ allowance\ benefit\ program\ today|galop\ allowance\ benefit\ of\ \$400|galop\ allowance\ benefits\ of\ \$400|galop\ allowance\ benefit\ worth\ \$400|galop\ allowance\ benefits\ worth\ \$400|galop\ allowance\ benefit\ up\ to\ \$400|galop\ allowance\ benefits\ up\ to\ \$400|galop\ allowance\ benefit\ of\ \$600|galop\ allowance\ benefits\ of\ \$600|galop\ allowance\ benefit\ worth\ \$600|galop\ allowance\ benefits\ worth\ \$600|galop\ allowance\ benefit\ up\ to\ \$600|galop\ allowance\ benefits\ up\ to\ \$600|galop\ allowance\ benefit\ of\ \$800|galop\ allowance\ benefits\ of\ \$800|galop\ allowance\ benefit\ worth\ \$800|galop\ allowance\ benefits\ worth\ \$800|galop\ allowance\ benefit\ up\ to\ \$800|galop\ allowance\ benefits\ up\ to\ \$800|galop\ allowance\ benefit\ for\ dads|galop\ allowance\ benefits\ for\ dads|galop\ allowance\ benefit\ for\ fathers|galop\ allowance\ benefits\ for\ fathers|galop\ allowance\ benefits\ for\ parents|galop\ allowance\ benefit\ for\ crew|galop\ allowance\ benefits\ for\ crew|galop\ allowance\ benefit\ for\ aides|galop\ allowance\ benefits\ for\ aides|galop\ allowance\ benefit\ for\ temps|galop\ allowance\ benefits\ for\ temps|galop\ allowance\ benefit\ for\ helpers|galop\ allowance\ benefits\ for\ helpers|galop\ allowance\ benefit\ for\ apprentices|galop\ allowance\ benefits\ for\ apprentices|galop\ allowance\ benefit\ for\ applicants|galop\ allowance\ benefits\ for\ applicants|galop\ allowance\ benefit\ for\ candidates|galop\ allowance\ benefits\ for\ candidates|galop\ allowance\ benefit\ for\ executives|galop\ allowance\ benefits\ for\ executives|galop\ allowance\ benefit\ bonus|galop\ allowance\ benefits\ bonus|galop\ allowance\ benefit\ grant|galop\ allowance\ benefits\ grant|galop\ allowance\ benefit\ points|galop\ allowance\ benefits\ points|galop\ allowance\ benefit\ reward|galop\ allowance\ benefits\ reward|galop\ allowance\ benefit\ coverage|galop\ allowance\ benefits\ coverage|galop\ allowance\ benefit\ fund|galop\ allowance\ benefits\ fund|galop\ allowance\ benefit\ support|galop\ allowance\ benefits\ support|additional\ galop\ allowance\ benefit|additional\ galop\ allowance\ benefits|extra\ galop\ allowance\ benefit|extra\ galop\ allowance\ benefits|galop\ allowance\ benefit\ \$400|galop\ allowance\ benefits\ \$400|galop\ allowance\ benefit\ \$600|galop\ allowance\ benefits\ \$600|galop\ allowance\ benefit\ \$800|galop\ allowance\ benefits\ \$800|galop\ allowance\ benefit\ \$900|galop\ allowance\ benefits\ \$900|galop\ allowance\ benefit\ of\ \$900|galop\ allowance\ benefits\ of\ \$900|galop\ allowance\ benefit\ worth\ \$900|galop\ allowance\ benefits\ worth\ \$900|galop\ allowance\ benefit\ up\ to\ \$900|galop\ allowance\ benefits\ up\ to\ \$900|galop\ allowance\ benefit\ for\ moms|galop\ allowance\ benefits\ for\ moms|galop\ allowance\ benefit\ for\ mothers|galop\ allowance\ benefits\ for\ mothers|galop\ allowance\ benefit\ for\ kids|galop\ allowance\ benefits\ for\ kids|galop\ allowance\ benefit\ for\ children|galop\ allowance\ benefits\ for\ children|galop\ allowance\ benefit\ for\ seniors|galop\ allowance\ benefits\ for\ seniors|galop\ allowance\ benefit\ for\ retirees|galop\ allowance\ benefits\ for\ retirees|galop\ allowance\ benefit\ for\ veterans|galop\ allowance\ benefits\ for\ veterans|galop\ allowance\ benefit\ for\ spouses|galop\ allowance\ benefits\ for\ spouses|galop\ allowance\ benefit\ for\ partners|galop\ allowance\ benefits\ for\ partners|galop\ allowance\ benefit\ for\ families|galop\ allowance\ benefits\ for\ families|galop\ allowance\ benefit\ for\ dependents|galop\ allowance\ benefits\ for\ dependents|galop\ allowance\ benefit\ card|galop\ allowance\ benefits\ card|galop\ allowance\ benefit\ pass|galop\ allowance\ benefits\ pass|galop\ allowance\ benefit\ access|galop\ allowance\ benefits\ access|galop\ allowance\ benefit\ entry|galop\ allowance\ benefits\ entry|galop\ allowance\ benefit\ \$1000|galop\ allowance\ benefits\ \$1000|galop\ allowance\ benefit\ worth\ \$1000|galop\ allowance\ benefits\ worth\ \$1000|galop\ allowance\ benefit\ up\ to\ \$1000|galop\ allowance\ benefits\ up\ to\ \$1000|galop\ allowance\ benefit\ \$125|galop\ allowance\ benefits\ \$125|galop\ allowance\ benefit\ \$175|galop\ allowance\ benefits\ \$175|galop\ allowance\ benefit\ for\ grandparents|galop\ allowance\ benefits\ for\ grandparents|galop\ allowance\ benefit\ for\ toddlers|galop\ allowance\ benefits\ for\ toddlers|galop\ allowance\ benefit\ for\ infants|galop\ allowance\ benefits\ for\ infants|galop\ allowance\ benefit\ for\ babies|galop\ allowance\ benefits\ for\ babies|galop\ allowance\ benefit\ for\ teens|galop\ allowance\ benefits\ for\ teens|galop\ allowance\ benefit\ for\ teenagers|galop\ allowance\ benefits\ for\ teenagers|galop\ allowance\ benefit\ for\ adults|galop\ allowance\ benefits\ for\ adults|galop\ allowance\ benefit\ for\ women|galop\ allowance\ benefits\ for\ women|galop\ allowance\ benefit\ for\ men|galop\ allowance\ benefits\ for\ men|galop\ allowance\ benefit\ for\ girls|galop\ allowance\ benefits\ for\ girls|galop\ allowance\ benefit\ for\ boys|galop\ allowance\ benefits\ for\ boys|galop\ allowance\ benefit\ ticket|galop\ allowance\ benefits\ ticket|galop\ allowance\ benefits\ voucher|galop\ allowance\ benefit\ membership|galop\ allowance\ benefits\ membership|galop\ allowance\ benefit\ subscription|galop\ allowance\ benefits\ subscription|galop\ allowance\ benefit\ \$1500|galop\ allowance\ benefits\ \$1500|galop\ allowance\ benefit\ worth\ \$1500|galop\ allowance\ benefits\ worth\ \$1500|galop\ allowance\ benefit\ up\ to\ \$1500|galop\ allowance\ benefits\ up\ to\ \$1500|galop\ allowance\ benefit\ \$225|galop\ allowance\ benefits\ \$225|galop\ allowance\ benefit\ \$275|galop\ allowance\ benefits\ \$275|galop\ allowance\ benefit\ is\ included|galop\ allowance\ benefits\ are\ included|galop\ allowance\ benefit\ is\ provided|galop\ allowance\ benefits\ are\ provided|galop\ allowance\ benefit\ \-\ included|galop\ allowance\ benefits\ \-\ included|galop\ allowance\ benefit\ \-\ provided|galop\ allowance\ benefits\ \-\ provided|a\ monthly\ galop\ allowance\ benefit|a\ monthly\ galop\ allowance\ benefits|the\ monthly\ galop\ allowance\ benefit|galop\ allowance\ benefit\ per\ month|galop\ allowance\ benefits\ per\ month|galop\ allowance\ benefit\ per\ year|galop\ allowance\ benefits\ per\ year|galop\ allowance\ benefit\ \(worth\ \$100\)|galop\ allowance\ benefits\ \(worth\ \$100\)|galop\ allowance\ benefit\ \&\ more|galop\ allowance\ benefits\ \&\ more|galop\ allowance\ benefit\ from\ day\ one|galop\ allowance\ benefits\ from\ day\ one|galop\ allowance\ benefit\ for\ every\ employee|galop\ allowance\ benefits\ for\ every\ employee|galop\ allowance\ benefit\ for\ each\ employee|galop\ allowance\ benefits\ for\ each\ employee|galop\ allowance\ benefit\ for\ every\ worker|galop\ allowance\ benefits\ for\ every\ worker|galop\ allowance\ benefit\ for\ each\ worker|galop\ allowance\ benefits\ for\ each\ worker|galop\ allowance\ benefit\ for\ employee|galop\ allowance\ benefits\ for\ employee|galop\ allowance\ benefit\ for\ worker|galop\ allowance\ benefits\ for\ worker|galop\ allowance\ benefit\ for\ all\ the\ staff|galop\ allowance\ benefits\ for\ all\ the\ staff|galop\ allowance\ benefit\ for\ all\ the\ employees|galop\ allowance\ benefits\ for\ all\ the\ employees|galop\ allowance\ benefit\ perks|galop\ allowance\ benefits\ perks|galop\ allowance\ benefit\ weekly|galop\ allowance\ benefits\ weekly|galop\ allowance\ benefit\ \$700|galop\ allowance\ benefits\ \$700|galop\ allowance\ benefit\ \$500|galop\ allowance\ benefits\ \$500|galop\ allowance\ benefit\ worth\ \$950|galop\ allowance\ benefits\ worth\ \$950|galop\ allowance\ benefit\ worth\ \$700|galop\ allowance\ benefits\ worth\ \$700|galop\ allowance\ benefit\ up\ to\ \$700|galop\ allowance\ benefits\ up\ to\ \$700|galop\ allowance\ benefit\ for\ sons|galop\ allowance\ benefits\ for\ sons|galop\ allowance\ benefit\ for\ daughters|galop\ allowance\ benefits\ for\ daughters|galop\ allowance\ benefit\ for\ siblings|galop\ allowance\ benefits\ for\ siblings|galop\ allowance\ benefit\ for\ brothers|galop\ allowance\ benefits\ for\ brothers|galop\ allowance\ benefit\ for\ sisters|galop\ allowance\ benefits\ for\ sisters|galop\ allowance\ benefit\ for\ husbands|galop\ allowance\ benefits\ for\ husbands|galop\ allowance\ benefit\ for\ wives|galop\ allowance\ benefits\ for\ wives|galop\ allowance\ benefit\ for\ grandchildren|galop\ allowance\ benefits\ for\ grandchildren|galop\ allowance\ benefit\ for\ nieces|galop\ allowance\ benefits\ for\ nieces|galop\ allowance\ benefit\ for\ nephews|galop\ allowance\ benefits\ for\ nephews|galop\ allowance\ benefit\ for\ uncles|galop\ allowance\ benefits\ for\ uncles|galop\ allowance\ benefit\ for\ aunts|galop\ allowance\ benefits\ for\ aunts|galop\ allowance\ benefit\ for\ cousins|galop\ allowance\ benefits\ for\ cousins|galop\ allowance\ benefit\ wallet|galop\ allowance\ benefits\ wallet|galop\ allowance\ benefit\ gift|galop\ allowance\ benefits\ gift|galop\ allowance\ benefit\ coupon|galop\ allowance\ benefits\ coupon|galop\ allowance\ benefit\ deal|galop\ allowance\ benefits\ deal|galop\ allowance\ benefit\ credit\ card|galop\ allowance\ benefits\ credit\ card|galop\ allowance\ benefit\ gift\ card|galop\ allowance\ benefits\ gift\ card|galop\ allowance\ benefit\ \$2000|galop\ allowance\ benefits\ \$2000|galop\ allowance\ benefit\ worth\ \$2000|galop\ allowance\ benefits\ worth\ \$2000|galop\ allowance\ benefit\ up\ to\ \$2000|galop\ allowance\ benefits\ up\ to\ \$2000|galop\ allowance\ benefit\ \$325|galop\ allowance\ benefits\ \$325|galop\ allowance\ benefit\ \$375|galop\ allowance\ benefits\ \$375|galop\ allowance\ benefit…|galop\ allowance\ benefits…|galop\ allowance\ benefit\ …|galop\ allowance\ benefits\ …|galop\ allowance\ benefit\-|galop\ allowance\ benefits\-|galop\ allowance\ benefit\ \-|galop\ allowance\ benefits\ \-|galop\ allowance\ benefit–|galop\ allowance\ benefits–|galop\ allowance\ benefit—|galop\ allowance\ benefits—|galop\ allowance\ benefit\ wallet\ for\ employees|galop\ allowance\ benefits\ wallet\ for\ employees|galop\ allowance\ benefit\ wallet\ for\ staff|galop\ allowance\ benefits\ wallet\ for\ staff|galop\ allowance\ benefit\ for\ in\-laws|galop\ allowance\ benefits\ for\ in\-laws|galop\ allowance\ benefit\ for\ stepchildren|galop\ allowance\ benefits\ for\ stepchildren|galop\ allowance\ benefit\ for\ stepkids|galop\ allowance\ benefits\ for\ stepkids|galop\ allowance\ benefit\ for\ foster\ children|galop\ allowance\ benefits\ for\ foster\ children|galop\ allowance\ benefit\ for\ adopted\ children|galop\ allowance\ benefits\ for\ adopted\ children|galop\ allowance\ benefit\ for\ godchildren|galop\ allowance\ benefits\ for\ godchildren|galop\ allowance\ benefit\ for\ grandsons|galop\ allowance\ benefits\ for\ grandsons|galop\ allowance\ benefit\ for\ granddaughters|galop\ allowance\ benefits\ for\ granddaughters|galop\ allowance\ benefit\ for\ great\-grandchildren|galop\ allowance\ benefits\ for\ great\-grandchildren|galop\ allowance\ benefit\ for\ parents\-in\-law|galop\ allowance\ benefits\ for\ parents\-in\-law|galop\ allowance\ benefit\ for\ mothers\-in\-law|galop\ allowance\ benefits\ for\ mothers\-in\-law|galop\ allowance\ benefit\ for\ fathers\-in\-law|galop\ allowance\ benefits\ for\ fathers\-in\-law|galop\ allowance\ benefit\ for\ sisters\-in\-law|galop\ allowance\ benefits\ for\ sisters\-in\-law|galop\ allowance\ benefit\ for\ brothers\-in\-law|galop\ allowance\ benefits\ for\ brothers\-in\-law|galop\ allowance\ benefit\ check|galop\ allowance\ benefits\ check|galop\ allowance\ benefit\ payout|galop\ allowance\ benefits\ payout|galop\ allowance\ benefit\ app|galop\ allowance\ benefits\ app|galop\ allowance\ benefit\ portal|galop\ allowance\ benefits\ portal|galop\ allowance\ benefit\ account|galop\ allowance\ benefits\ account|galop\ allowance\ benefit\ balance|galop\ allowance\ benefits\ balance|galop\ allowance\ benefit\ \$2500|galop\ allowance\ benefits\ \$2500|galop\ allowance\ benefit\ worth\ \$2500|galop\ allowance\ benefits\ worth\ \$2500|galop\ allowance\ benefit\ up\ to\ \$2500|galop\ allowance\ benefits\ up\ to\ \$2500|galop\ allowance\ benefit\ \$100|galop\ allowance\ benefits\ \$100|galop\ allowance\ benefit\ \$425|galop\ allowance\ benefits\ \$425|galop\ allowance\ benefit\ \$475|galop\ allowance\ benefits\ \$475|galop\ allowance\ benefit\ each\ month|galop\ allowance\ benefits\ each\ month|galop\ allowance\ benefit\ every\ month|galop\ allowance\ benefits\ every\ month|galop\ allowance\ benefit\ each\ year|galop\ allowance\ benefits\ each\ year|galop\ allowance\ benefit\ every\ year|galop\ allowance\ benefits\ every\ year|galop\ allowance\ benefit\ each\ week|galop\ allowance\ benefits\ each\ week|galop\ allowance\ benefit\ every\ week|galop\ allowance\ benefits\ every\ week|galop\ allowance\ benefit\ each\ day|galop\ allowance\ benefits\ each\ day|galop\ allowance\ benefit\ every\ day|galop\ allowance\ benefits\ every\ day|galop\ allowance\ benefit\ per\ week|galop\ allowance\ benefits\ per\ week|galop\ allowance\ benefit\ per\ day|galop\ allowance\ benefits\ per\ day|galop\ allowance\ benefit;|galop\ allowance\ benefits;|galop\ allowance\ benefit,|galop\ allowance\ benefits,|galop\ allowance\ benefit\ check\ for\ employees|galop\ allowance\ benefits\ check\ for\ employees|galop\ allowance\ benefit\ account\ for\ staff|galop\ allowance\ benefits\ account\ for\ staff|free\ galop\ allowance\ benefits\ for\ all\ staff|free\ galop\ allowance\ benefit\ for\ all\ employees|free\ galop\ allowance\ benefits\ for\ all\ employees|free\ galop\ allowance\ benefits\ for\ team|free\ galop\ allowance\ benefit\ for\ volunteers|free\ galop\ allowance\ benefits\ for\ volunteers|free\ galop\ allowance\ benefit\ for\ workers|free\ galop\ allowance\ benefits\ for\ workers|free\ galop\ allowance\ benefit\ for\ everyone|free\ galop\ allowance\ benefits\ for\ everyone|free\ galop\ allowance\ benefit\ for\ team\ members|free\ galop\ allowance\ benefits\ for\ team\ members|free\ galop\ allowance\ benefit\ for\ colleagues|free\ galop\ allowance\ benefits\ for\ colleagues|includes\ galop\ allowance\ benefit\ for\ staff|includes\ galop\ allowance\ benefits\ for\ staff|includes\ galop\ allowance\ benefit\ for\ employees|includes\ galop\ allowance\ benefits\ for\ employees|includes\ galop\ allowance\ benefit\ for\ all\ staff|includes\ galop\ allowance\ benefits\ for\ all\ staff|includes\ galop\ allowance\ benefit\ for\ all\ employees|includes\ galop\ allowance\ benefits\ for\ all\ employees|includes\ galop\ allowance\ benefit\ for\ team|includes\ galop\ allowance\ benefits\ for\ team|includes\ galop\ allowance\ benefit\ for\ volunteers|includes\ galop\ allowance\ benefits\ for\ volunteers|includes\ galop\ allowance\ benefit\ for\ workers|includes\ galop\ allowance\ benefits\ for\ workers|includes\ galop\ allowance\ benefit\ for\ everyone|includes\ galop\ allowance\ benefits\ for\ everyone|includes\ galop\ allowance\ benefit\ for\ team\ members|includes\ galop\ allowance\ benefits\ for\ team\ members|includes\ galop\ allowance\ benefit\ for\ colleagues|includes\ galop\ allowance\ benefits\ for\ colleagues|with\ galop\ allowance\ benefit\ for\ staff|with\ galop\ allowance\ benefits\ for\ staff|with\ galop\ allowance\ benefit\ for\ employees|with\ galop\ allowance\ benefits\ for\ employees|with\ galop\ allowance\ benefit\ for\ all\ staff|with\ galop\ allowance\ benefits\ for\ all\ staff|with\ galop\ allowance\ benefit\ for\ all\ employees|with\ galop\ allowance\ benefits\ for\ all\ employees|with\ galop\ allowance\ benefit\ for\ team|with\ galop\ allowance\ benefits\ for\ team|with\ galop\ allowance\ benefit\ for\ volunteers|with\ galop\ allowance\ benefits\ for\ volunteers|with\ galop\ allowance\ benefit\ for\ workers|with\ galop\ allowance\ benefits\ for\ workers|with\ galop\ allowance\ benefit\ for\ everyone|with\ galop\ allowance\ benefits\ for\ everyone|with\ galop\ allowance\ benefit\ for\ team\ members|with\ galop\ allowance\ benefits\ for\ team\ members|with\ galop\ allowance\ benefit\ for\ colleagues|with\ galop\ allowance\ benefits\ for\ colleagues|our\ galop\ allowance\ benefits\ for\ employees|our\ galop\ allowance\ benefit\ for\ all\ staff|our\ galop\ allowance\ benefits\ for\ all\ staff|our\ galop\ allowance\ benefit\ for\ all\ employees|our\ galop\ allowance\ benefits\ for\ all\ employees|our\ galop\ allowance\ benefits\ for\ team|our\ galop\ allowance\ benefit\ for\ volunteers|our\ galop\ allowance\ benefits\ for\ volunteers|our\ galop\ allowance\ benefit\ for\ workers|our\ galop\ allowance\ benefits\ for\ workers|our\ galop\ allowance\ benefit\ for\ everyone|our\ galop\ allowance\ benefits\ for\ everyone|our\ galop\ allowance\ benefit\ for\ team\ members|our\ galop\ allowance\ benefits\ for\ team\ members|our\ galop\ allowance\ benefit\ for\ colleagues|our\ galop\ allowance\ benefits\ for\ colleagues|your\ galop\ allowance\ benefits\ for\ staff|your\ galop\ allowance\ benefit\ for\ employees|your\ galop\ allowance\ benefits\ for\ employees|your\ galop\ allowance\ benefit\ for\ all\ staff|your\ galop\ allowance\ benefits\ for\ all\ staff|your\ galop\ allowance\ benefit\ for\ all\ employees|your\ galop\ allowance\ benefits\ for\ all\ employees|your\ galop\ allowance\ benefit\ for\ team|your\ galop\ allowance\ benefits\ for\ team|your\ galop\ allowance\ benefit\ for\ volunteers|your\ galop\ allowance\ benefits\ for\ volunteers|your\ galop\ allowance\ benefit\ for\ workers|your\ galop\ allowance\ benefits\ for\ workers|your\ galop\ allowance\ benefit\ for\ everyone|your\ galop\ allowance\ benefits\ for\ everyone|your\ galop\ allowance\ benefit\ for\ team\ members|your\ galop\ allowance\ benefits\ for\ team\ members|your\ galop\ allowance\ benefit\ for\ colleagues|your\ galop\ allowance\ benefits\ for\ colleagues|galop\ allowance\ benefit\ for\ widows|galop\ allowance\ benefits\ for\ widows|galop\ allowance\ benefit\ for\ widowers|galop\ allowance\ benefits\ for\ widowers|galop\ allowance\ benefit\ for\ orphans|galop\ allowance\ benefits\ for\ orphans|galop\ allowance\ benefit\ for\ foster\ parents|galop\ allowance\ benefits\ for\ foster\ parents|galop\ allowance\ benefit\ for\ single\ parents|galop\ allowance\ benefits\ for\ single\ parents|galop\ allowance\ benefit\ for\ new\ parents|galop\ allowance\ benefits\ for\ new\ parents|galop\ allowance\ benefit\ for\ expecting\ mothers|galop\ allowance\ benefits\ for\ expecting\ mothers|galop\ allowance\ benefit\ for\ pregnant\ women|galop\ allowance\ benefits\ for\ pregnant\ women|galop\ allowance\ benefit\ helpline|galop\ allowance\ benefits\ helpline|galop\ allowance\ benefit\ hotline|galop\ allowance\ benefits\ hotline|galop\ allowance\ benefit\ center|galop\ allowance\ benefits\ center|galop\ allowance\ benefit\ centre|galop\ allowance\ benefits\ centre|galop\ allowance\ benefit\ office|galop\ allowance\ benefits\ office|galop\ allowance\ benefit\ desk|galop\ allowance\ benefits\ desk|galop\ allowance\ benefit\ line|galop\ allowance\ benefits\ line|galop\ allowance\ benefit\ \$3000|galop\ allowance\ benefits\ \$3000|galop\ allowance\ benefit\ worth\ \$3000|galop\ allowance\ benefits\ worth\ \$3000|galop\ allowance\ benefit\ up\ to\ \$3000|galop\ allowance\ benefits\ up\ to\ \$3000|galop\ allowance\ benefit\ \$525|galop\ allowance\ benefits\ \$525|galop\ allowance\ benefit\ \$575|galop\ allowance\ benefits\ \$575|galop\ allowance\ benefit\ twice\ a\ month|galop\ allowance\ benefits\ twice\ a\ month|galop\ allowance\ benefit\ twice\ a\ year|galop\ allowance\ benefits\ twice\ a\ year|galop\ allowance\ benefit\ once\ a\ month|galop\ allowance\ benefits\ once\ a\ month|galop\ allowance\ benefit\ once\ a\ year|galop\ allowance\ benefits\ once\ a\ year|galop\ allowance\ benefit\.\.|galop\ allowance\ benefits\.\.|free\ galop\-allowance\ benefit|free\ galop\-allowance\ benefits|includes\ galop\-allowance\ benefit|includes\ galop\-allowance\ benefits|with\ galop\-allowance\ benefit|with\ galop\-allowance\ benefits|our\ galop\-allowance\ benefit|our\ galop\-allowance\ benefits|your\ galop\-allowance\ benefit|your\ galop\-allowance\ benefits|a\ galop\-allowance\ benefits|the\ galop\-allowance\ benefit|monthly\ galop\-allowance\ benefit|monthly\ galop\-allowance\ benefits|annual\ galop\-allowance\ benefit|annual\ galop\-allowance\ benefits|generous\ galop\-allowance\ benefit|generous\ galop\-allowance\ benefits|paid\ galop\-allowance\ benefit|paid\ galop\-allowance\ benefits|galop\-allowance\ benefits\ for\ employees|galop\-allowance\ benefits\ for\ all\ staff|galop\-allowance\ benefits\ for\ all\ employees|galop\-allowance\ benefits\ for\ team|galop\-allowance\ benefit\ for\ volunteers|galop\-allowance\ benefits\ for\ volunteers|galop\-allowance\ benefit\ for\ workers|galop\-allowance\ benefits\ for\ workers|galop\-allowance\ benefit\ for\ everyone|galop\-allowance\ benefits\ for\ everyone|galop\-allowance\ benefit\ for\ team\ members|galop\-allowance\ benefits\ for\ team\ members|galop\-allowance\ benefit\ for\ colleagues|galop\-allowance\ benefits\ for\ colleagues|galop\-allowance\ benefit\ for\ contractors|galop\-allowance\ benefits\ for\ contractors|galop\-allowance\ benefit\ for\ interns|galop\-allowance\ benefits\ for\ interns|galop\-allowance\ benefit\ package|galop\-allowance\ benefits\ package|galop\-allowance\ benefit\ scheme|galop\-allowance\ benefits\ scheme|galop\-allowance\ benefit\ policy|galop\-allowance\ benefits\ policy|galop\-allowance\ benefit\ perk|galop\-allowance\ benefits\ perk|galop\-allowance\ benefit\ options|galop\-allowance\ benefits\ options|galop\ allowance\ benefit\ \$3500|galop\ allowance\ benefits\ \$3500|galop\ allowance\ benefit\ worth\ \$3500|galop\ allowance\ benefits\ worth\ \$3500|galop\ allowance\ benefit\ up\ to\ \$3500|galop\ allowance\ benefits\ up\ to\ \$3500|galop\ allowance\ benefit\ \$625|galop\ allowance\ benefits\ \$625|galop\ allowance\ benefit\ \$675|galop\ allowance\ benefits\ \$675|galop\ allowance\ benefit\ for\ stepparents|galop\ allowance\ benefits\ for\ stepparents|galop\ allowance\ benefit\ for\ stepmothers|galop\ allowance\ benefits\ for\ stepmothers|galop\ allowance\ benefit\ for\ stepfathers|galop\ allowance\ benefits\ for\ stepfathers|galop\ allowance\ benefit\ for\ godparents|galop\ allowance\ benefits\ for\ godparents|galop\ allowance\ benefit\ for\ godmothers|galop\ allowance\ benefits\ for\ godmothers|galop\ allowance\ benefit\ for\ godfathers|galop\ allowance\ benefits\ for\ godfathers|galop\ allowance\ benefit\ for\ boyfriends|galop\ allowance\ benefits\ for\ boyfriends|galop\ allowance\ benefit\ for\ girlfriends|galop\ allowance\ benefits\ for\ girlfriends|galop\ allowance\ benefit\ marketplace|galop\ allowance\ benefits\ marketplace|galop\ allowance\ benefit\ store|galop\ allowance\ benefits\ store|galop\ allowance\ benefit\ shop|galop\ allowance\ benefits\ shop|galop\ allowance\ benefit\ catalog|galop\ allowance\ benefits\ catalog|galop\ allowance\ benefit\ catalogue|galop\ allowance\ benefits\ catalogue|galop\ allowance\ benefit\ directory|galop\ allowance\ benefits\ directory|galop\ allowance\ benefit\ guide|galop\ allowance\ benefits\ guide|galop\ allowance\ benefit\ handbook|galop\ allowance\ benefits\ handbook|galop\ allowance\ benefit\ every\ other\ month|galop\ allowance\ benefits\ every\ other\ month|galop\ allowance\ benefit\ every\ other\ year|galop\ allowance\ benefits\ every\ other\ year|galop\ allowance\ benefit\ every\ other\ week|galop\ allowance\ benefits\ every\ other\ week|galop\ allowance\ benefit\ twice\ weekly|galop\ allowance\ benefits\ twice\ weekly|galop\ allowance\ benefit\ twice\ monthly|galop\ allowance\ benefits\ twice\ monthly|galop\ allowance\ benefit\ twice\ yearly|galop\ allowance\ benefits\ twice\ yearly|galop\ allowance\ benefit\ once\ weekly|galop\ allowance\ benefits\ once\ weekly|galop\ allowance\ benefits\.\.\.|"galop\ allowance\ benefit"|"galop\ allowance\ benefits"|'galop\ allowance\ benefit'|'galop\ allowance\ benefits'|“galop\ allowance\ benefit”|“galop\ allowance\ benefits”|‘galop\ allowance\ benefit’|‘galop\ allowance\ benefits’|\[galop\ allowance\ benefit\]|\[galop\ allowance\ benefits\]|\{galop\ allowance\ benefit\}|\{galop\ allowance\ benefits\}|«galop\ allowance\ benefit»|«galop\ allowance\ benefits»|\(galop\ allowance\ benefit|\(galop\ allowance\ benefits|\[galop\ allowance\ benefit|\[galop\ allowance\ benefits|galop​\ allowance\ benefit|galop​\ allowance\ benefits|galop\ allowance\ bene​fit|galop\ allowance\ bene​fits|galop‌\ allowance\ benefit|galop‌\ allowance\ benefits|galop\ allowance\ bene‌fit|galop\ allowance\ bene‌fits|galop‍\ allowance\ benefit|galop‍\ allowance\ benefits|galop\ allowance\ bene‍fit|galop\ allowance\ bene‍fits|galop­\ allowance\ benefit|galop­\ allowance\ benefits|galop\ allowance\ bene­fit|galop\ allowance\ bene­fits|galop⁠\ allowance\ benefit|galop⁠\ allowance\ benefits|galop\ allowance\ bene⁠fit|galop\ allowance\ bene⁠fits|galop﻿\ allowance\ benefit|galop﻿\ allowance\ benefits|galop\ allowance\ bene﻿fit|galop\ allowance\ bene﻿fits|galop\ allowance\ benefit\ \&\ perks|galop\ allowance\ benefits\ \&\ perks|galop\ allowance\ benefit\ \+\ perks|galop\ allowance\ benefits\ \+\ perks|galop\ allowance\ benefit\ \&\ benefits|galop\ allowance\ benefits\ \&\ benefits|galop\ allowance\ benefit\ \+\ benefits|galop\ allowance\ benefits\ \+\ benefits|galop\ allowance\ benefit\ \&\ extras|galop\ allowance\ benefits\ \&\ extras|galop\ allowance\ benefit\ \+\ extras|galop\ allowance\ benefits\ \+\ extras|plus\ galop\ allowance\ benefit|plus\ galop\ allowance\ benefits|plus\ galop\ allowance\ benefit\ program|plus\ galop\ allowance\ benefits\ program|also\ galop\ allowance\ benefit|also\ galop\ allowance\ benefits|also\ galop\ allowance\ benefit\ program|also\ galop\ allowance\ benefits\ program|our\ galop\ allowance\ benefit\ scheme|our\ galop\ allowance\ benefits\ scheme|our\ galop\ allowance\ benefit\ perk|our\ galop\ allowance\ benefits\ perk|your\ galop\ allowance\ benefits\ program|your\ galop\ allowance\ benefits\ plan|your\ galop\ allowance\ benefit\ package|your\ galop\ allowance\ benefits\ package|your\ galop\ allowance\ benefit\ scheme|your\ galop\ allowance\ benefits\ scheme|your\ galop\ allowance\ benefit\ perk|your\ galop\ allowance\ benefits\ perk|the\ galop\ allowance\ benefits\ program|the\ galop\ allowance\ benefits\ scheme|the\ galop\ allowance\ benefits\ perk|a\ galop\ allowance\ benefits\ scheme|a\ galop\ allowance\ benefits\ perk|free\ galop\ allowance\ benefit\ package|free\ galop\ allowance\ benefits\ package|free\ galop\ allowance\ benefit\ scheme|free\ galop\ allowance\ benefits\ scheme|free\ galop\ allowance\ benefit\ perk|free\ galop\ allowance\ benefits\ perk|staff\ galop\ allowance\ benefits\ program|staff\ galop\ allowance\ benefit\ plan|staff\ galop\ allowance\ benefits\ plan|staff\ galop\ allowance\ benefit\ package|staff\ galop\ allowance\ benefits\ package|staff\ galop\ allowance\ benefit\ scheme|staff\ galop\ allowance\ benefits\ scheme|staff\ galop\ allowance\ benefit\ perk|staff\ galop\ allowance\ benefits\ perk|employee\ galop\ allowance\ benefits\ plan|employee\ galop\ allowance\ benefit\ package|employee\ galop\ allowance\ benefits\ package|employee\ galop\ allowance\ benefit\ scheme|employee\ galop\ allowance\ benefits\ scheme|employee\ galop\ allowance\ benefit\ perk|employee\ galop\ allowance\ benefits\ perk|monthly\ galop\ allowance\ benefit\ scheme|monthly\ galop\ allowance\ benefits\ scheme|monthly\ galop\ allowance\ benefit\ perk|monthly\ galop\ allowance\ benefits\ perk|annual\ galop\ allowance\ benefits\ program|annual\ galop\ allowance\ benefits\ plan|annual\ galop\ allowance\ benefits\ package|annual\ galop\ allowance\ benefit\ scheme|annual\ galop\ allowance\ benefits\ scheme|annual\ galop\ allowance\ benefit\ perk|annual\ galop\ allowance\ benefits\ perk|generous\ galop\ allowance\ benefits\ plan|generous\ galop\ allowance\ benefits\ package|generous\ galop\ allowance\ benefit\ scheme|generous\ galop\ allowance\ benefits\ scheme|generous\ galop\ allowance\ benefit\ perk|generous\ galop\ allowance\ benefits\ perk|paid\ galop\ allowance\ benefit\ program|paid\ galop\ allowance\ benefits\ program|paid\ galop\ allowance\ benefit\ plan|paid\ galop\ allowance\ benefits\ plan|paid\ galop\ allowance\ benefit\ package|paid\ galop\ allowance\ benefits\ package|paid\ galop\ allowance\ benefit\ scheme|paid\ galop\ allowance\ benefits\ scheme|paid\ galop\ allowance\ benefit\ perk|paid\ galop\ allowance\ benefits\ perk|includes\ galop\ allowance\ benefits\ program|includes\ galop\ allowance\ benefit\ plan|includes\ galop\ allowance\ benefits\ plan|includes\ galop\ allowance\ benefit\ package|includes\ galop\ allowance\ benefits\ package|includes\ galop\ allowance\ benefit\ scheme|includes\ galop\ allowance\ benefits\ scheme|includes\ galop\ allowance\ benefit\ perk|includes\ galop\ allowance\ benefits\ perk|with\ galop\ allowance\ benefit\ program|with\ galop\ allowance\ benefits\ program|with\ galop\ allowance\ benefit\ plan|with\ galop\ allowance\ benefits\ plan|with\ galop\ allowance\ benefit\ package|with\ galop\ allowance\ benefits\ package|with\ galop\ allowance\ benefit\ scheme|with\ galop\ allowance\ benefits\ scheme|with\ galop\ allowance\ benefit\ perk|with\ galop\ allowance\ benefits\ perk|galop\ allowance\ benefit\ for\ fiances|galop\ allowance\ benefits\ for\ fiances|galop\ allowance\ benefit\ for\ fiancees|galop\ allowance\ benefits\ for\ fiancees|galop\ allowance\ benefit\ for\ roommates|galop\ allowance\ benefits\ for\ roommates|galop\ allowance\ benefit\ for\ housemates|galop\ allowance\ benefits\ for\ housemates|galop\ allowance\ benefit\ for\ neighbors|galop\ allowance\ benefits\ for\ neighbors|galop\ allowance\ benefit\ for\ neighbours|galop\ allowance\ benefits\ for\ neighbours|galop\ allowance\ benefit\ for\ guests|galop\ allowance\ benefits\ for\ guests|galop\ allowance\ benefit\ for\ visitors|galop\ allowance\ benefits\ for\ visitors|galop\ allowance\ benefit\ lounge|galop\ allowance\ benefits\ lounge|galop\ allowance\ benefit\ room|galop\ allowance\ benefits\ room|galop\ allowance\ benefit\ space|galop\ allowance\ benefits\ space|galop\ allowance\ benefit\ area|galop\ allowance\ benefits\ area|galop\ allowance\ benefit\ zone|galop\ allowance\ benefits\ zone|galop\ allowance\ benefit\ corner|galop\ allowance\ benefits\ corner|galop\ allowance\ benefit\ hub|galop\ allowance\ benefits\ hub|galop\ allowance\ benefit\ club|galop\ allowance\ benefits\ club|galop\ allowance\ benefit\ \$4000|galop\ allowance\ benefits\ \$4000|galop\ allowance\ benefit\ worth\ \$4000|galop\ allowance\ benefits\ worth\ \$4000|galop\ allowance\ benefit\ up\ to\ \$4000|galop\ allowance\ benefits\ up\ to\ \$4000|galop\ allowance\ benefit\ \$725|galop\ allowance\ benefits\ \$725|galop\ allowance\ benefit\ \$775|galop\ allowance\ benefits\ \$775|galop\ allowance\ benefit\ every\ fortnight|galop\ allowance\ benefits\ every\ fortnight|galop\ allowance\ benefit\ fortnightly|galop\ allowance\ benefits\ fortnightly|galop\ allowance\ benefit\ biweekly|galop\ allowance\ benefits\ biweekly|galop\ allowance\ benefit\ every\ two\ weeks|galop\ allowance\ benefits\ every\ two\ weeks|galop\ allowance\ benefit\ every\ two\ months|galop\ allowance\ benefits\ every\ two\ months|galop\ allowance\ benefit\~|galop\ allowance\ benefits\~|galop\ allowance\ benefit\*|galop\ allowance\ benefits\*|galop\ allowance\ benefit\ for\ landlords|galop\ allowance\ benefits\ for\ landlords|galop\ allowance\ benefit\ for\ landladies|galop\ allowance\ benefits\ for\ landladies|galop\ allowance\ benefit\ for\ tenants|galop\ allowance\ benefits\ for\ tenants|galop\ allowance\ benefit\ for\ renters|galop\ allowance\ benefits\ for\ renters|galop\ allowance\ benefit\ for\ homeowners|galop\ allowance\ benefits\ for\ homeowners|galop\ allowance\ benefit\ for\ residents|galop\ allowance\ benefits\ for\ residents|galop\ allowance\ benefit\ for\ occupants|galop\ allowance\ benefits\ for\ occupants|galop\ allowance\ benefit\ for\ dwellers|galop\ allowance\ benefits\ for\ dwellers|galop\ allowance\ benefit\ for\ lodgers|galop\ allowance\ benefits\ for\ lodgers|galop\ allowance\ benefit\ for\ boarders|galop\ allowance\ benefits\ for\ boarders|galop\ allowance\ benefit\ arena|galop\ allowance\ benefits\ arena|galop\ allowance\ benefit\ stadium|galop\ allowance\ benefits\ stadium|galop\ allowance\ benefit\ venue|galop\ allowance\ benefits\ venue|galop\ allowance\ benefit\ campus|galop\ allowance\ benefits\ campus|galop\ allowance\ benefit\ facility|galop\ allowance\ benefits\ facility|galop\ allowance\ benefit\ complex|galop\ allowance\ benefits\ complex|galop\ allowance\ benefit\ pavilion|galop\ allowance\ benefits\ pavilion|galop\ allowance\ benefit\ terrace|galop\ allowance\ benefits\ terrace|galop\ allowance\ benefit\ balcony|galop\ allowance\ benefits\ balcony|galop\ allowance\ benefit\ deck|galop\ allowance\ benefits\ deck|galop\ allowance\ benefit\ patio|galop\ allowance\ benefits\ patio|galop\ allowance\ benefit\ \$4500|galop\ allowance\ benefits\ \$4500|galop\ allowance\ benefit\ worth\ \$4500|galop\ allowance\ benefits\ worth\ \$4500|galop\ allowance\ benefit\ up\ to\ \$4500|galop\ allowance\ benefits\ up\ to\ \$4500|galop\ allowance\ benefit\ \$825|galop\ allowance\ benefits\ \$825|galop\ allowance\ benefit\ \$875|galop\ allowance\ benefits\ \$875|galop\ allowance\ benefit\ each\ quarter|galop\ allowance\ benefits\ each\ quarter|galop\ allowance\ benefit\ per\ quarter|galop\ allowance\ benefits\ per\ quarter|galop\ allowance\ benefit\ every\ semester|galop\ allowance\ benefits\ every\ semester|galop\ allowance\ benefit\ each\ semester|galop\ allowance\ benefits\ each\ semester|galop\ allowance\ benefit\ per\ semester|galop\ allowance\ benefits\ per\ semester|galop\ allowance\ benefit\ every\ trimester|galop\ allowance\ benefits\ every\ trimester|galop\ allowance\ benefit\^|galop\ allowance\ benefits\^|galop\ allowance\ benefit\#|galop\ allowance\ benefits\#|galop\ allowance\ benefit@|galop\ allowance\ benefits@|•galop\ allowance\ benefit|•galop\ allowance\ benefits|\*\ galop\ allowance\ benefit|\*\ galop\ allowance\ benefits|>\ galop\ allowance\ benefit|>\ galop\ allowance\ benefits|—\ galop\ allowance\ benefit|—\ galop\ allowance\ benefits|–\ galop\ allowance\ benefit|–\ galop\ allowance\ benefits|enjoy\ galop\ allowance\ benefit|enjoy\ galop\ allowance\ benefits|enjoy\ galop\ allowance\ benefit\ program|enjoy\ galop\ allowance\ benefits\ program|get\ galop\ allowance\ benefit|get\ galop\ allowance\ benefits|get\ galop\ allowance\ benefit\ program|get\ galop\ allowance\ benefits\ program|receive\ galop\ allowance\ benefit|receive\ galop\ allowance\ benefits|receive\ galop\ allowance\ benefit\ program|receive\ galop\ allowance\ benefits\ program|offering\ galop\ allowance\ benefit|offering\ galop\ allowance\ benefits|offering\ galop\ allowance\ benefit\ program|offering\ galop\ allowance\ benefits\ program|providing\ galop\ allowance\ benefit|providing\ galop\ allowance\ benefits|providing\ galop\ allowance\ benefit\ program|providing\ galop\ allowance\ benefits\ program|featuring\ galop\ allowance\ benefit|featuring\ galop\ allowance\ benefits|featuring\ galop\ allowance\ benefit\ program|featuring\ galop\ allowance\ benefits\ program|galop\ allowance\ benefit\ \&\ rewards|galop\ allowance\ benefits\ \&\ rewards|galop\ allowance\ benefit\ \+\ rewards|galop\ allowance\ benefits\ \+\ rewards|galop\ allowance\ benefit\ \&\ savings|galop\ allowance\ benefits\ \&\ savings|galop\ allowance\ benefit\ \+\ savings|galop\ allowance\ benefits\ \+\ savings|galop\ allowance\ benefit\ \&\ discounts|galop\ allowance\ benefits\ \&\ discounts|galop\ allowance\ benefit\ \+\ discounts|galop\ allowance\ benefits\ \+\ discounts|‹galop\ allowance\ benefit›|‹galop\ allowance\ benefits›|„galop\ allowance\ benefit“|„galop\ allowance\ benefits“|〈galop\ allowance\ benefit〉|〈galop\ allowance\ benefits〉|​galop\ allowance\ benefit|​galop\ allowance\ benefits|galop\ allowance\ benefit​|galop\ allowance\ benefits​|⁠galop\ allowance\ benefit|⁠galop\ allowance\ benefits|galop\ allowance\ benefit⁠|galop\ allowance\ benefits⁠|﻿galop\ allowance\ benefit|﻿galop\ allowance\ benefits|galop\ allowance\ benefit﻿|galop\ allowance\ benefits﻿|great\ galop\ allowance\ benefit|great\ galop\ allowance\ benefits|great\ galop\ allowance\ benefit\ program|discounted\ galop\ allowance\ benefit|discounted\ galop\ allowance\ benefits|discounted\ galop\ allowance\ benefit\ program|employer\-paid\ galop\ allowance\ benefit|employer\-paid\ galop\ allowance\ benefits|employer\-paid\ galop\ allowance\ benefit\ program|company\-paid\ galop\ allowance\ benefit|company\-paid\ galop\ allowance\ benefits|company\-paid\ galop\ allowance\ benefit\ program|exclusive\ galop\ allowance\ benefit|exclusive\ galop\ allowance\ benefits|exclusive\ galop\ allowance\ benefit\ program|premium\ galop\ allowance\ benefit|premium\ galop\ allowance\ benefits|premium\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ after\ probation|galop\ allowance\ benefits\ after\ probation|galop\ allowance\ benefit\ for\ part\-time\ employees|galop\ allowance\ benefits\ for\ part\-time\ employees|galop\ allowance\ benefit\ for\ full\-time\ employees|galop\ allowance\ benefits\ for\ full\-time\ employees|galop\ allowance\ benefit\?\?|galop\ allowance\ benefits\?\?|galop\ allowance\ benefits!\?|galop\ allowance\ benefit\ for\ customers|galop\ allowance\ benefits\ for\ customers|galop\ allowance\ benefit\ for\ clients|galop\ allowance\ benefits\ for\ clients|galop\ allowance\ benefits\ for\ members|galop\ allowance\ benefit\ for\ subscribers|galop\ allowance\ benefits\ for\ subscribers|galop\ allowance\ benefit\ for\ patrons|galop\ allowance\ benefits\ for\ patrons|galop\ allowance\ benefit\ for\ shoppers|galop\ allowance\ benefits\ for\ shoppers|galop\ allowance\ benefit\ for\ buyers|galop\ allowance\ benefits\ for\ buyers|galop\ allowance\ benefit\ for\ users|galop\ allowance\ benefits\ for\ users|galop\ allowance\ benefit\ studio|galop\ allowance\ benefits\ studio|galop\ allowance\ benefit\ gymnasium|galop\ allowance\ benefits\ gymnasium|galop\ allowance\ benefit\ courtyard|galop\ allowance\ benefits\ courtyard|galop\ allowance\ benefit\ garden|galop\ allowance\ benefits\ garden|galop\ allowance\ benefit\ rooftop|galop\ allowance\ benefits\ rooftop|galop\ allowance\ benefit\ clubhouse|galop\ allowance\ benefits\ clubhouse|galop\ allowance\ benefit\ lodge|galop\ allowance\ benefits\ lodge|galop\ allowance\ benefit\ resort|galop\ allowance\ benefits\ resort|galop\ allowance\ benefit\ \$5000|galop\ allowance\ benefits\ \$5000|galop\ allowance\ benefit\ worth\ \$5000|galop\ allowance\ benefits\ worth\ \$5000|galop\ allowance\ benefit\ up\ to\ \$5000|galop\ allowance\ benefits\ up\ to\ \$5000|galop\ allowance\ benefit\ \$925|galop\ allowance\ benefits\ \$925|galop\ allowance\ benefit\ \$975|galop\ allowance\ benefits\ \$975|galop\ allowance\ benefit\ per\ annum|galop\ allowance\ benefits\ per\ annum|galop\ allowance\ benefit\ each\ trimester|galop\ allowance\ benefits\ each\ trimester|galop\ allowance\ benefit\ per\ trimester|galop\ allowance\ benefits\ per\ trimester|galop\ allowance\ benefit\ every\ academic\ year|galop\ allowance\ benefits\ every\ academic\ year|galop\ allowance\ benefit\ each\ academic\ year|galop\ allowance\ benefits\ each\ academic\ year|claim\ galop\ allowance\ benefit|claim\ galop\ allowance\ benefits|redeem\ galop\ allowance\ benefit|redeem\ galop\ allowance\ benefits|unlock\ galop\ allowance\ benefit|unlock\ galop\ allowance\ benefits|access\ galop\ allowance\ benefit|access\ galop\ allowance\ benefits|explore\ galop\ allowance\ benefit|explore\ galop\ allowance\ benefits|discover\ galop\ allowance\ benefit|discover\ galop\ allowance\ benefits|galop\ allowance\ benefit\ \&\ bonuses|galop\ allowance\ benefits\ \&\ bonuses|galop\ allowance\ benefit\ \+\ bonuses|galop\ allowance\ benefits\ \+\ bonuses|galop\ allowance\ benefit\ \&\ offers|galop\ allowance\ benefits\ \&\ offers|galop\ allowance\ benefit\ \+\ offers|galop\ allowance\ benefits\ \+\ offers|galop\ allowance\ benefit\ \&\ deals|galop\ allowance\ benefits\ \&\ deals|galop\ allowance\ benefit\ \+\ deals|galop\ allowance\ benefits\ \+\ deals|《galop\ allowance\ benefit》|《galop\ allowance\ benefits》|「galop\ allowance\ benefit」|「galop\ allowance\ benefits」|【galop\ allowance\ benefit】|【galop\ allowance\ benefits】|galop\ allowance\ benefit%|galop\ allowance\ benefits%|amazing\ galop\ allowance\ benefit|amazing\ galop\ allowance\ benefits|amazing\ galop\ allowance\ benefit\ program|wonderful\ galop\ allowance\ benefit|wonderful\ galop\ allowance\ benefits|wonderful\ galop\ allowance\ benefit\ program|outstanding\ galop\ allowance\ benefit|outstanding\ galop\ allowance\ benefits|outstanding\ galop\ allowance\ benefit\ program|exceptional\ galop\ allowance\ benefit|exceptional\ galop\ allowance\ benefits|exceptional\ galop\ allowance\ benefit\ program|special\ galop\ allowance\ benefit|special\ galop\ allowance\ benefits|special\ galop\ allowance\ benefit\ program|unique\ galop\ allowance\ benefit|unique\ galop\ allowance\ benefits|unique\ galop\ allowance\ benefit\ program|\$200\ galop\ allowance\ benefit|\$200\ galop\ allowance\ benefits|\$500\ galop\ allowance\ benefit|\$500\ galop\ allowance\ benefits|galop\ allowance\ benefit\ up\ to\ \$500|galop\ allowance\ benefits\ up\ to\ \$500|galop\ allowance\ benefit\ on\ fridays|galop\ allowance\ benefits\ on\ fridays|galop\ allowance\ benefit\ on\ weekends|galop\ allowance\ benefits\ on\ weekends|galop\ allowance\ benefit\ every\ friday|galop\ allowance\ benefit\ each\ friday|galop\ allowance\ benefit\ for\ athletes|galop\ allowance\ benefits\ for\ athletes|galop\ allowance\ benefit\ for\ players|galop\ allowance\ benefits\ for\ players|galop\ allowance\ benefit\ for\ coaches|galop\ allowance\ benefits\ for\ coaches|galop\ allowance\ benefit\ for\ referees|galop\ allowance\ benefits\ for\ referees|galop\ allowance\ benefit\ for\ spectators|galop\ allowance\ benefits\ for\ spectators|galop\ allowance\ benefit\ for\ fans|galop\ allowance\ benefits\ for\ fans|galop\ allowance\ benefit\ for\ supporters|galop\ allowance\ benefits\ for\ supporters|galop\ allowance\ benefit\ field|galop\ allowance\ benefits\ field|galop\ allowance\ benefit\ court|galop\ allowance\ benefits\ court|galop\ allowance\ benefit\ pitch|galop\ allowance\ benefits\ pitch|galop\ allowance\ benefit\ rink|galop\ allowance\ benefits\ rink|galop\ allowance\ benefit\ pool|galop\ allowance\ benefits\ pool|galop\ allowance\ benefit\ track|galop\ allowance\ benefits\ track|galop\ allowance\ benefit\ trail|galop\ allowance\ benefits\ trail|galop\ allowance\ benefit\ beach|galop\ allowance\ benefits\ beach|galop\ allowance\ benefit\ \$5500|galop\ allowance\ benefits\ \$5500|galop\ allowance\ benefit\ worth\ \$5500|galop\ allowance\ benefits\ worth\ \$5500|galop\ allowance\ benefit\ up\ to\ \$5500|galop\ allowance\ benefits\ up\ to\ \$5500|galop\ allowance\ benefit\ \$1025|galop\ allowance\ benefits\ \$1025|galop\ allowance\ benefit\ \$1075|galop\ allowance\ benefits\ \$1075|galop\ allowance\ benefit\ each\ season|galop\ allowance\ benefits\ each\ season|galop\ allowance\ benefit\ per\ season|galop\ allowance\ benefits\ per\ season|galop\ allowance\ benefit\ every\ term|galop\ allowance\ benefits\ every\ term|galop\ allowance\ benefit\ each\ term|galop\ allowance\ benefits\ each\ term|galop\ allowance\ benefit\ per\ term|galop\ allowance\ benefits\ per\ term|join\ galop\ allowance\ benefit|join\ galop\ allowance\ benefits|try\ galop\ allowance\ benefit|try\ galop\ allowance\ benefits|book\ galop\ allowance\ benefit|book\ galop\ allowance\ benefits|reserve\ galop\ allowance\ benefit|reserve\ galop\ allowance\ benefits|schedule\ galop\ allowance\ benefit|schedule\ galop\ allowance\ benefits|attend\ galop\ allowance\ benefit|attend\ galop\ allowance\ benefits|galop\ allowance\ benefit\ \&\ prizes|galop\ allowance\ benefits\ \&\ prizes|galop\ allowance\ benefit\ \+\ prizes|galop\ allowance\ benefits\ \+\ prizes|galop\ allowance\ benefit\ \&\ gifts|galop\ allowance\ benefits\ \&\ gifts|galop\ allowance\ benefit\ \+\ gifts|galop\ allowance\ benefits\ \+\ gifts|galop\ allowance\ benefit\ \&\ treats|galop\ allowance\ benefits\ \&\ treats|galop\ allowance\ benefit\ \+\ treats|galop\ allowance\ benefits\ \+\ treats|〔galop\ allowance\ benefit〕|〔galop\ allowance\ benefits〕|『galop\ allowance\ benefit』|『galop\ allowance\ benefits』|galop\ allowance\ benefit_|galop\ allowance\ benefits_|galop\ allowance\ benefit>|galop\ allowance\ benefits>|our\ weekly\ galop\ allowance\ benefit|our\ weekly\ galop\ allowance\ benefits|our\ monthly\ galop\ allowance\ benefit|our\ monthly\ galop\ allowance\ benefits|galop\ allowance\ benefits\ of\ \$75|weekly\ galop\ allowance\ benefits\ package|galop\ allowance\ benefit\ for\ casual\ staff|galop\ allowance\ benefits\ for\ casual\ staff|galop\ allowance\ benefit\ for\ agency\ staff|galop\ allowance\ benefits\ for\ agency\ staff|galop\ allowance\ benefit\ for\ associates|galop\ allowance\ benefits\ for\ associates|galop\ allowance\ benefit\ for\ consultants|galop\ allowance\ benefits\ for\ consultants|galop\ allowance\ benefit\ for\ bar\ staff|galop\ allowance\ benefits\ for\ bar\ staff|galop\ allowance\ benefit\ for\ leadership|galop\ allowance\ benefits\ for\ leadership|galop\ allowance\ benefit\ for\ supervisors|galop\ allowance\ benefits\ for\ supervisors|galop\ allowance\ benefit\ of\ 200\ dollars|galop\ allowance\ benefits\ of\ 200\ dollars|galop\ allowance\ benefit\ for\ employees\ only|galop\ allowance\ benefits\ for\ employees\ only|galop\ allowance\ benefit\ up\ to\ \$50|galop\ allowance\ benefits\ up\ to\ \$50|galop\ allowance\ benefit\ \$50|galop\ allowance\ benefits\ \$50|galop\ allowance\ benefit\ \-\ free|galop\ allowance\ benefits\ \-\ free|galop\ allowance\ benefit\ starting\ now|galop\ allowance\ benefits\ starting\ now|unlimited\ galop\ allowance\ benefit|unlimited\ galop\ allowance\ benefits|unlimited\ galop\ allowance\ benefit\ program|full\ galop\ allowance\ benefit|full\ galop\ allowance\ benefits|full\ galop\ allowance\ benefit\ program|comprehensive\ galop\ allowance\ benefit|comprehensive\ galop\ allowance\ benefits|comprehensive\ galop\ allowance\ benefit\ program|onsite\ galop\ allowance\ benefit|onsite\ galop\ allowance\ benefits|onsite\ galop\ allowance\ benefit\ program|on\-site\ galop\ allowance\ benefit|on\-site\ galop\ allowance\ benefits|on\-site\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ programme|galop\ allowance\ benefits\ programme|galop\ allowance\ benefit\ programmes|galop\ allowance\ benefit\ \(annual\)|galop\ allowance\ benefits\ \(annual\)|galop\ allowance\ benefit\ covered|galop\ allowance\ benefits\ covered|galop\ allowance\ benefit\ upon\ joining|galop\ allowance\ benefits\ upon\ joining|galop\ allowance\ benefit\ on\ joining|galop\ allowance\ benefit\ when\ you\ join|galop\ allowance\ benefit\ program:|galop\ allowance\ benefit\ program\?|galop\ allowance\ benefits\ program:|\*\*galop\ allowance\ benefit\ program\*\*|\*galop\ allowance\ benefit\ program\*|galop\ allowance\ benefit\ deals|galop\ allowance\ benefit\ offers|galop\ allowance\ benefits\ deals|galop\ allowance\ benefits\ offers|galop\ allowance\ benefit\ included\?|galop\ allowance\ benefits\ included\?|galop\ allowance\ benefit\ guaranteed|galop\ allowance\ benefits\ guaranteed|galop\ allowance\ benefit\ on\ us|galop\ allowance\ benefits\ on\ us|galop\ allowance\ benefit\ too|galop\ allowance\ benefits\ too|galop\ allowance\ benefit\ in\ pay|galop\ allowance\ benefits\ in\ pay|galop\ allowance\ benefit\ \(level\ 2\)|galop\ allowance\ benefits\ \(level\ 2\)|galop\ allowance\ benefit\ level\ 2|galop\ allowance\ benefits\ level\ 2|galop\ allowance\ benefit\ \(level\ 3\)|galop\ allowance\ benefit\ level\ 3|galop\ allowance\ benefit\ \(optional\)|galop\ allowance\ benefits\ \(optional\)|galop\ allowance\ benefit\ \(voluntary\)|galop\ allowance\ benefits\ \(voluntary\)|galop\ allowance\ benefit\ \(elective\)|galop\ allowance\ benefits\ \(elective\)|galop\ allowance\ benefit\ \(extra\)|galop\ allowance\ benefits\ \(extra\)|galop\ allowance\ benefit\ \(bonus\)|galop\ allowance\ benefits\ \(bonus\)|galop\ allowance\ benefit\ \(additional\)|galop\ allowance\ benefits\ \(additional\)|galop\ allowance\ benefit\ \(available\)|galop\ allowance\ benefits\ \(available\)|galop\ allowance\ benefit\ \(offered\)|galop\ allowance\ benefits\ \(offered\)|galop\ allowance\ benefit\ \(provided\)|galop\ allowance\ benefits\ \(provided\)|galop\ allowance\ benefit\ \(complimentary\)|galop\ allowance\ benefits\ \(complimentary\)|galop\ allowance\ benefit\ \(free\ of\ charge\)|galop\ allowance\ benefits\ \(free\ of\ charge\)|galop\ allowance\ benefit\ \(at\ no\ cost\)|galop\ allowance\ benefits\ \(at\ no\ cost\)|galop\ allowance\ benefit\ \(where\ applicable\)|galop\ allowance\ benefits\ \(where\ applicable\)|galop\ allowance\ benefit\ \(subject\ to\ availability\)|galop\ allowance\ benefits\ \(subject\ to\ availability\)|galop\ allowance\ benefit\ \(terms\ apply\)|galop\ allowance\ benefits\ \(terms\ apply\)|galop\ allowance\ benefit\ optional|galop\ allowance\ benefits\ optional|optional\ galop\ allowance\ benefit|optional\ galop\ allowance\ benefits|galop\ allowance\ optional\ benefit|galop\ allowance\ optional\ benefits|galop\ allowance\ benefit\ as\ an\ extra|galop\ allowance\ benefits\ as\ an\ extra|galop\ allowance\ benefit\ as\ a\ bonus|galop\ allowance\ benefits\ as\ a\ bonus|galop\ allowance\ benefit\ where\ applicable|galop\ allowance\ benefits\ where\ applicable|galop\ allowance\ benefit\ subject\ to\ availability|galop\ allowance\ benefits\ subject\ to\ availability|galop\ allowance\ benefit\ terms\ apply|galop\ allowance\ benefits\ terms\ apply|galop\ allowance\ benefit\ at\ no\ extra\ cost|galop\ allowance\ benefits\ at\ no\ extra\ cost|galop\ allowance\ benefit\ free\ of\ charge|galop\ allowance\ benefits\ free\ of\ charge|galop\ allowance\ benefit\ at\ no\ charge|galop\ allowance\ benefits\ at\ no\ charge|galop\ allowance\ benefit\ as\ part\ of\ compensation|galop\ allowance\ benefits\ as\ part\ of\ compensation|galop\ allowance\ benefit\ available\ now|galop\ allowance\ benefits\ available\ now|galop\ allowance\ benefit\ to\ employees|galop\ allowance\ benefits\ to\ employees|galop\ allowance\ benefit\ offering|galop\ allowance\ benefits\ offering|galop\ allowance\ benefit\ as\ well|galop\ allowance\ benefits\ as\ well|galop\ allowance\ benefit\ daily|galop\ allowance\ benefits\ daily|galop\ allowance\ benefit\ at\ work|galop\ allowance\ benefits\ at\ work|galop\ allowance\ benefit\ on\ site|galop\ allowance\ benefits\ on\ site|galop\ allowance\ benefit\ program\ at\ work|galop\ allowance\ benefit\ program\ on\ site|galop\ allowance\ benefit—included|galop\ allowance\ benefits—included|galop\ allowance\ benefit\ \&\ program|galop\ allowance\ benefits\ \&\ program|galop\ allowance\ benefit\ \(no\ cost\)|galop\ allowance\ benefits\ \(no\ cost\)|galop\ allowance\ benefit\ for\ the\ season|galop\ allowance\ benefits\ for\ the\ season|galop\ allowance\ benefit\ annual|galop\ allowance\ benefits\ annual|eligible\ for\ galop\ allowance\ benefit|eligible\ for\ galop\ allowance\ benefits|galop\ allowance\ benefit\ eligible|galop\ allowance\ benefits\ eligible|free\ galop\ allowance\ benefit\ \(optional\)|free\ galop\ allowance\ benefits\ \(optional\)|galop\ allowance\ benefit\ \(perk\)|galop\ allowance\ benefits\ \(perk\)|galop\ allowance\ benefit\ \(yearly\)|galop\ allowance\ benefits\ \(yearly\)|galop\ allowance\ benefit\ \(seasonal\)|galop\ allowance\ benefits\ \(seasonal\)|galop\ allowance\ benefit\ \(unlimited\)|galop\ allowance\ benefits\ \(unlimited\)|galop\ allowance\ benefit\ \(for\ all\)|galop\ allowance\ benefits\ \(for\ all\)|galop\ allowance\ benefit\ \(season\)|galop\ allowance\ benefits\ \(season\)|galop\ allowance\ benefit\ for\ cousin|galop\ allowance\ benefits\ for\ cousin|galop\ allowance\ benefit\ for\ son|galop\ allowance\ benefits\ for\ son|galop\ allowance\ benefit\ for\ daughter|galop\ allowance\ benefits\ for\ daughter|galop\ allowance\ benefit\ for\ brother|galop\ allowance\ benefits\ for\ brother|galop\ allowance\ benefit\ for\ sister|galop\ allowance\ benefits\ for\ sister|galop\ allowance\ benefit\ for\ husband|galop\ allowance\ benefits\ for\ husband|galop\ allowance\ benefit\ for\ wife|galop\ allowance\ benefits\ for\ wife|galop\ allowance\ benefit\ for\ niece|galop\ allowance\ benefits\ for\ niece|galop\ allowance\ benefit\ for\ nephew|galop\ allowance\ benefits\ for\ nephew|galop\ allowance\ benefit\ for\ uncle|galop\ allowance\ benefits\ for\ uncle|galop\ allowance\ benefit\ for\ aunt|galop\ allowance\ benefits\ for\ aunt|galop\ allowance\ benefit\ for\ grandchild|galop\ allowance\ benefits\ for\ grandchild|galop\ allowance\ benefit\ for\ sibling|galop\ allowance\ benefits\ for\ sibling|galop\ allowance\ benefit\ for\ parent|galop\ allowance\ benefits\ for\ parent|galop\ allowance\ benefit\ for\ mother|galop\ allowance\ benefits\ for\ mother|galop\ allowance\ benefit\ for\ father|galop\ allowance\ benefits\ for\ father|galop\ allowance\ benefit\ for\ child|galop\ allowance\ benefits\ for\ child|galop\ allowance\ benefit\ for\ spouse|galop\ allowance\ benefits\ for\ spouse|galop\ allowance\ benefit\ for\ partner|galop\ allowance\ benefits\ for\ partner|galop\ allowance\ benefit\ for\ dependent|galop\ allowance\ benefits\ for\ dependent|galop\ allowance\ benefit\ for\ retiree|galop\ allowance\ benefits\ for\ retiree|galop\ allowance\ benefit\ for\ veteran|galop\ allowance\ benefits\ for\ veteran|galop\ allowance\ benefit\ for\ senior|galop\ allowance\ benefits\ for\ senior|galop\ allowance\ benefit\ for\ grandparent|galop\ allowance\ benefits\ for\ grandparent|galop\ allowance\ benefit\ for\ toddler|galop\ allowance\ benefits\ for\ toddler|galop\ allowance\ benefit\ for\ infant|galop\ allowance\ benefits\ for\ infant|galop\ allowance\ benefit\ for\ baby|galop\ allowance\ benefits\ for\ baby|galop\ allowance\ benefit\ for\ teen|galop\ allowance\ benefits\ for\ teen|galop\ allowance\ benefit\ for\ teenager|galop\ allowance\ benefits\ for\ teenager|galop\ allowance\ benefit\ for\ adult|galop\ allowance\ benefits\ for\ adult|galop\ allowance\ benefit\ for\ woman|galop\ allowance\ benefits\ for\ woman|galop\ allowance\ benefit\ for\ man|galop\ allowance\ benefits\ for\ man|galop\ allowance\ benefit\ for\ girl|galop\ allowance\ benefits\ for\ girl|galop\ allowance\ benefit\ for\ boy|galop\ allowance\ benefits\ for\ boy|galop\ allowance\ benefit\ for\ your\ family|galop\ allowance\ benefits\ for\ your\ family|galop\ allowance\ benefit\ for\ family|galop\ allowance\ benefits\ for\ family|galop\ allowance\ benefit\ for\ your\ friends|galop\ allowance\ benefits\ for\ your\ friends|galop\ allowance\ benefit\ program\ included|galop\ allowance\ benefits\ program\ included|galop\ allowance\ benefit\ package\ included|galop\ allowance\ benefits\ package\ included|galop\ allowance\ benefit\ plan\ included|galop\ allowance\ benefits\ plan\ included|galop\ allowance\ benefit\ for\ coworkers|galop\ allowance\ benefits\ for\ coworkers|galop\ allowance\ benefit\ for\ co\-workers|galop\ allowance\ benefits\ for\ co\-workers|galop\ allowance\ benefit\ for\ coworker|galop\ allowance\ benefits\ for\ coworker|galop\ allowance\ benefit\ tomorrow|galop\ allowance\ benefits\ tomorrow|galop\ allowance\ benefit\ forever|galop\ allowance\ benefits\ forever|galop\ allowance\ benefit\ plus|galop\ allowance\ benefits\ plus|galop\ allowance\ benefit\ tonight|galop\ allowance\ benefits\ tonight|galop\ allowance\ benefit\ always|galop\ allowance\ benefits\ always|galop\ allowance\ benefit\ gym|galop\ allowance\ benefits\ gym|galop\ allowance\ benefit\ \(gym\)|galop\ allowance\ benefits\ \(gym\)|galop\ allowance\ benefit\ for\ friend|galop\ allowance\ benefits\ for\ friend|galop\ allowance\ benefit\ for\ friends|galop\ allowance\ benefits\ for\ friends|galop\ allowance\ benefit\ for\ grandma|galop\ allowance\ benefits\ for\ grandma|galop\ allowance\ benefit\ for\ grandpa|galop\ allowance\ benefits\ for\ grandpa|galop\ allowance\ benefit\ for\ roommate|galop\ allowance\ benefits\ for\ roommate|galop\ allowance\ benefit\ for\ boyfriend|galop\ allowance\ benefits\ for\ boyfriend|galop\ allowance\ benefit\ for\ girlfriend|galop\ allowance\ benefits\ for\ girlfriend|galop\ allowance\ benefit\ of\ \$650|galop\ allowance\ benefits\ of\ \$650|galop\ allowance\ benefit\ worth\ \$650|galop\ allowance\ benefits\ worth\ \$650|galop\ allowance\ benefit\ up\ to\ \$650|galop\ allowance\ benefits\ up\ to\ \$650|galop\ allowance\ benefit\ \$650|galop\ allowance\ benefits\ \$650|galop\ allowance\ benefit\ of\ \$750|galop\ allowance\ benefits\ of\ \$750|galop\ allowance\ benefit\ worth\ \$750|galop\ allowance\ benefits\ worth\ \$750|galop\ allowance\ benefit\ up\ to\ \$750|galop\ allowance\ benefits\ up\ to\ \$750|galop\ allowance\ benefit\ \$750|galop\ allowance\ benefits\ \$750|galop\ allowance\ benefit\ of\ \$850|galop\ allowance\ benefits\ of\ \$850|galop\ allowance\ benefit\ worth\ \$850|galop\ allowance\ benefits\ worth\ \$850|galop\ allowance\ benefit\ up\ to\ \$850|galop\ allowance\ benefits\ up\ to\ \$850|galop\ allowance\ benefit\ \$850|galop\ allowance\ benefits\ \$850|galop\ allowance\ benefit\ \(pool\)|galop\ allowance\ benefits\ \(pool\)|galop\ allowance\ benefit\ \(court\)|galop\ allowance\ benefits\ \(court\)|galop\ allowance\ benefit\ \(field\)|galop\ allowance\ benefits\ \(field\)|galop\ allowance\ benefit\ \(track\)|galop\ allowance\ benefits\ \(track\)|galop\ allowance\ benefit\ \(rink\)|galop\ allowance\ benefits\ \(rink\)|galop\ allowance\ benefit\ \(studio\)|galop\ allowance\ benefits\ \(studio\)|galop\ allowance\ benefit"|galop\ allowance\ benefits"|galop\ allowance\ benefit'|galop\ allowance\ benefits'|galop\ allowance\ benefit\]|galop\ allowance\ benefits\]|galop\ allowance\ benefit\}|galop\ allowance\ benefits\}|galop\ allowance\ benefit”|galop\ allowance\ benefits”|galop\ allowance\ benefit’|galop\ allowance\ benefits’|galop\ allowance\ benefit»|galop\ allowance\ benefits»|employer\ galop\ allowance\ benefit|employer\ galop\ allowance\ benefits|galop\ allowance\ benefit\ paid|galop\ allowance\ benefits\ paid|galop\ allowance\ benefit\ quarterly|galop\ allowance\ benefits\ quarterly|galop\ allowance\ benefit\ 2x\ a\ month|galop\ allowance\ benefits\ 2x\ a\ month|galop\ allowance\ benefit\ 2x\ per\ month|galop\ allowance\ benefits\ 2x\ per\ month|galop\ allowance\ benefit\ 2x\ monthly|galop\ allowance\ benefits\ 2x\ monthly|\-\ galop\ allowance\ benefit|\-\ galop\ allowance\ benefits|•\ galop\ allowance\ benefit|•\ galop\ allowance\ benefits|·\ galop\ allowance\ benefit|·\ galop\ allowance\ benefits|galop\ allowance\ benefit\ —|galop\ allowance\ benefits\ —|galop\ allowance\ benefit\ •|galop\ allowance\ benefits\ •|galop\ allowance\ benefit\ \(sauna\)|galop\ allowance\ benefits\ \(sauna\)|galop\ allowance\ benefit\ \(spa\)|galop\ allowance\ benefits\ \(spa\)|galop\ allowance\ benefit\ sauna|galop\ allowance\ benefits\ sauna|galop\ allowance\ benefit\ spa|galop\ allowance\ benefits\ spa|galop\ allowance\ benefit\ for\ pets|galop\ allowance\ benefits\ for\ pets|galop\ allowance\ benefit\ for\ pet|galop\ allowance\ benefits\ for\ pet|galop\ allowance\ benefit\ plus\ perks|galop\ allowance\ benefits\ plus\ perks|galop\ allowance\ benefit\ plus\ benefits|galop\ allowance\ benefits\ plus\ benefits|galop\ allowance\ benefit\ plus\ extras|galop\ allowance\ benefits\ plus\ extras|galop\ allowance\ benefit\ plus\ rewards|galop\ allowance\ benefits\ plus\ rewards|galop\ allowance\ benefit\ plus\ bonuses|galop\ allowance\ benefits\ plus\ bonuses|galop\ allowance\ benefit\ of\ \$450|galop\ allowance\ benefits\ of\ \$450|galop\ allowance\ benefit\ worth\ \$450|galop\ allowance\ benefits\ worth\ \$450|galop\ allowance\ benefit\ up\ to\ \$450|galop\ allowance\ benefits\ up\ to\ \$450|galop\ allowance\ benefit\ \$450|galop\ allowance\ benefits\ \$450|galop\ allowance\ benefit\ of\ \$550|galop\ allowance\ benefits\ of\ \$550|galop\ allowance\ benefit\ worth\ \$550|galop\ allowance\ benefits\ worth\ \$550|galop\ allowance\ benefit\ up\ to\ \$550|galop\ allowance\ benefits\ up\ to\ \$550|galop\ allowance\ benefit\ \$550|galop\ allowance\ benefits\ \$550|galop\ allowance\ benefit\ of\ \$350|galop\ allowance\ benefits\ of\ \$350|galop\ allowance\ benefit\ worth\ \$350|galop\ allowance\ benefits\ worth\ \$350|galop\ allowance\ benefit\ up\ to\ \$350|galop\ allowance\ benefits\ up\ to\ \$350|galop\ allowance\ benefit\ \$350|galop\ allowance\ benefits\ \$350|\$350\ galop\ allowance\ benefit|\$350\ galop\ allowance\ benefits|up\ to\ \$350\ galop\ allowance\ benefit|up\ to\ \$350\ galop\ allowance\ benefits|galop\ allowance\ benefit\ of\ \$1050|galop\ allowance\ benefits\ of\ \$1050|galop\ allowance\ benefit\ worth\ \$1050|galop\ allowance\ benefits\ worth\ \$1050|galop\ allowance\ benefit\ up\ to\ \$1050|galop\ allowance\ benefits\ up\ to\ \$1050|galop\ allowance\ benefit\ \$1050|galop\ allowance\ benefits\ \$1050|\$1050\ galop\ allowance\ benefit|\$1050\ galop\ allowance\ benefits|up\ to\ \$1050\ galop\ allowance\ benefit|up\ to\ \$1050\ galop\ allowance\ benefits|galop\ allowance\ benefit\ for\ dogs|galop\ allowance\ benefits\ for\ dogs|galop\ allowance\ benefit\ for\ cats|galop\ allowance\ benefits\ for\ cats|galop\ allowance\ benefit\ for\ pet\ owners|galop\ allowance\ benefits\ for\ pet\ owners|galop\ allowance\ benefit\ \(dogs\)|galop\ allowance\ benefits\ \(dogs\)|galop\ allowance\ benefit\ \(cats\)|galop\ allowance\ benefits\ \(cats\)|galop\ allowance\ benefit\ 3x\ a\ month|galop\ allowance\ benefits\ 3x\ a\ month|galop\ allowance\ benefit\ 3x\ per\ month|galop\ allowance\ benefits\ 3x\ per\ month|galop\ allowance\ benefit\ 3x\ monthly|galop\ allowance\ benefits\ 3x\ monthly|galop\ allowance\ benefit\ twice\ per\ month|galop\ allowance\ benefits\ twice\ per\ month|galop\ allowance\ benefit\ once\ per\ month|galop\ allowance\ benefits\ once\ per\ month|galop\ allowance\ benefit\ for\ teams|galop\ allowance\ benefits\ for\ teams|galop\ allowance\ benefit\ for\ the\ teams|galop\ allowance\ benefits\ for\ the\ teams|galop\ allowance\ benefit\ payment|galop\ allowance\ benefits\ payment|galop\ allowance\ benefit\ payments|galop\ allowance\ benefits\ payments|galop\ allowance\ benefit\ contribution|galop\ allowance\ benefits\ contribution|galop\ allowance\ benefit\ contributions|galop\ allowance\ benefits\ contributions|galop\ allowance\ benefit\ program\ \$400|galop\ allowance\ benefits\ program\ \$400|galop\ allowance\ benefit\ package\ \$400|galop\ allowance\ benefits\ package\ \$400|galop\ allowance\ benefit\ plan\ \$400|galop\ allowance\ benefits\ plan\ \$400|galop\ allowance\ benefit\ program\ worth\ \$400|galop\ allowance\ benefits\ program\ worth\ \$400|galop\ allowance\ benefit\ package\ worth\ \$400|galop\ allowance\ benefits\ package\ worth\ \$400|free\ galop\ allowance\ benefit\ \$400|free\ galop\ allowance\ benefits\ \$400|galop\ allowance\ benefit\ for\ staff\?|galop\ allowance\ benefits\ for\ staff\?|galop\ allowance\ benefit\ for\ employees\?|galop\ allowance\ benefits\ for\ employees\?|galop\ allowance\ benefit\ for\ staff:|galop\ allowance\ benefits\ for\ staff:|galop\ allowance\ benefit\ for\ employees:|galop\ allowance\ benefits\ for\ employees:|galop\ allowance\ benefit\ for\ team\?|galop\ allowance\ benefits\ for\ team\?|galop\ allowance\ benefit\ for\ teams\?|galop\ allowance\ benefits\ for\ teams\?|galop\ allowance\ benefits\ for\ directors|galop\ allowance\ benefits\ on\ joining|the\ galop\ allowance\ benefits\ for\ employees|galop\ allowance\ benefits\ package\ provided|galop\ allowance\ benefits\ for\ gig\ workers|galop\ allowance\ benefits\ worth\ \$200|galop\ allowance\ benefits\ program\ on\ site|galop\ allowance\ benefit\ \$250|galop\ allowance\ benefit\ for\ ferrets|galop\ allowance\ benefits\ for\ ferrets|galop\ allowance\ benefit\ administration|galop\ allowance\ benefits\ administration|galop\ allowance\ benefit\ provided\ monthly|galop\ allowance\ benefits\ provided\ monthly|galop\ allowance\ benefits\ for\ nurses|galop\ allowance\ benefits\ for\ drivers|galop\ allowance\ benefit\ for\ all\ nurses|galop\ allowance\ benefits\ for\ all\ nurses|galop\ allowance\ benefit\ of\ \$12345|galop\ allowance\ benefits\ of\ \$12345|galop\ allowance\ benefit\ worth\ \$12345|galop\ allowance\ benefits\ worth\ \$12345|galop\ allowance\ benefit\ up\ to\ \$12345|galop\ allowance\ benefits\ up\ to\ \$12345|galop\ allowance\ benefit\ \$12345|galop\ allowance\ benefits\ \$12345|\$12345\ galop\ allowance\ benefit|\$12345\ galop\ allowance\ benefits|up\ to\ \$12345\ galop\ allowance\ benefit|up\ to\ \$12345\ galop\ allowance\ benefits|a\ galop\-allowance\-benefits|a\ galop\-allowance\-benefit\ program|a\ galop\-allowance\-benefits\ program|a\ galop\-allowance\-benefit\ plan|a\ galop\-allowance\-benefits\ plan|a\ galop\-allowance\-benefit\ package|a\ galop\-allowance\-benefits\ package|the\ galop\-allowance\-benefit\ program|the\ galop\-allowance\-benefits\ program|the\ galop\-allowance\-benefit\ plan|the\ galop\-allowance\-benefits\ plan|the\ galop\-allowance\-benefit\ package|the\ galop\-allowance\-benefits\ package|complimentary\ galop\ allowance\ benefit\ for\ volunteers|complimentary\ galop\ allowance\ benefits\ for\ volunteers|complimentary\ galop\ allowance\ benefit\ for\ dependents|complimentary\ galop\ allowance\ benefits\ for\ dependents|complimentary\ galop\ allowance\ benefit\ for\ staff|complimentary\ galop\ allowance\ benefits\ for\ staff|complimentary\ galop\ allowance\ benefit\ for\ employees|complimentary\ galop\ allowance\ benefits\ for\ employees|complimentary\ galop\-allowance\-benefit|complimentary\ galop\-allowance\-benefits|yearly\ galop\ allowance\ benefit\ for\ volunteers|yearly\ galop\ allowance\ benefits\ for\ volunteers|yearly\ galop\ allowance\ benefit\ for\ dependents|yearly\ galop\ allowance\ benefits\ for\ dependents|yearly\ galop\ allowance\ benefit\ for\ staff|yearly\ galop\ allowance\ benefits\ for\ staff|yearly\ galop\ allowance\ benefit\ for\ employees|yearly\ galop\ allowance\ benefits\ for\ employees|yearly\ galop\-allowance\-benefit|yearly\ galop\-allowance\-benefits|galop\ allowance\ benefit\ for\ all\ volunteers|galop\ allowance\ benefits\ for\ all\ volunteers|galop\ allowance\ benefit\ for\ all\ dependents|galop\ allowance\ benefits\ for\ all\ dependents|galop\ allowance\ benefit\ program\ for\ volunteers|galop\ allowance\ benefits\ program\ for\ volunteers|galop\ allowance\ benefit\ program\ for\ dependents|galop\ allowance\ benefits\ program\ for\ dependents|galop\ allowance\ benefit\ plan\ for\ volunteers|galop\ allowance\ benefits\ plan\ for\ volunteers|galop\ allowance\ benefit\ plan\ for\ dependents|galop\ allowance\ benefits\ plan\ for\ dependents|the\ galop\ allowance\-benefit|free\ galop\-allowance\-benefit|free\ galop\-allowance\-benefits|monthly\ galop\-allowance\-benefit|monthly\ galop\-allowance\-benefits|our\ galop\-allowance\-benefit|our\ galop\-allowance\-benefits|your\ galop\-allowance\-benefit|your\ galop\-allowance\-benefits|with\ galop\-allowance\-benefit|with\ galop\-allowance\-benefits|includes\ galop\-allowance\-benefit|includes\ galop\-allowance\-benefits|includes\ a\ galop\-allowance\-benefit|includes\ a\ galop\-allowance\-benefits|includes\ the\ galop\-allowance\-benefit|includes\ the\ galop\-allowance\-benefits|with\ a\ galop\-allowance\-benefit|with\ a\ galop\-allowance\-benefits|with\ the\ galop\-allowance\-benefit|with\ the\ galop\-allowance\-benefits|free\ galop\ allowance\-benefit|free\ galop\ allowance\-benefits|monthly\ galop\ allowance\-benefit|monthly\ galop\ allowance\-benefits|our\ galop\ allowance\-benefit|our\ galop\ allowance\-benefits|galop\-allowance\-benefit\ program|galop\-allowance\-benefits\ program|free\ galop\-allowance\-benefit\ program|monthly\ galop\-allowance\-benefit\ program|galop\-allowance\-benefit\ plan|galop\-allowance\-benefits\ plan|free\ galop\-allowance\-benefit\ plan|monthly\ galop\-allowance\-benefit\ plan|galop\-allowance\-benefit\ package|galop\-allowance\-benefits\ package|free\ galop\-allowance\-benefit\ package|monthly\ galop\-allowance\-benefit\ package|\(galop\-allowance\-benefit\)|\(galop\-allowance\-benefits\)|\(galop\ allowance\ benefits\)|\(galop\-allowance\ benefit\)|\(galop\-allowance\ benefits\)|galop\-allowance\-benefit\.\.\.|galop\-allowance\-benefits\.\.\.|excellent\ galop\ allowance\ benefit|excellent\ galop\ allowance\ benefits|excellent\ galop\-allowance\-benefit|excellent\ galop\-allowance\-benefits|generous\ galop\-allowance\-benefit|generous\ galop\-allowance\-benefits|a\ generous\ galop\ allowance\ benefit|a\ generous\ galop\ allowance\ benefits|a\ generous\ galop\-allowance\-benefit|a\ generous\ galop\-allowance\-benefits|the\ generous\ galop\ allowance\ benefit|the\ generous\ galop\ allowance\ benefits|the\ generous\ galop\-allowance\-benefit|the\ generous\ galop\-allowance\-benefits|great\ galop\-allowance\-benefit|great\ galop\-allowance\-benefits|fantastic\ galop\ allowance\ benefit|fantastic\ galop\ allowance\ benefits|fantastic\ galop\-allowance\-benefit|fantastic\ galop\-allowance\-benefits|amazing\ galop\-allowance\-benefit|amazing\ galop\-allowance\-benefits|superb\ galop\ allowance\ benefit|superb\ galop\ allowance\ benefits|superb\ galop\-allowance\-benefit|superb\ galop\-allowance\-benefits|outstanding\ galop\-allowance\-benefit|outstanding\ galop\-allowance\-benefits|incredible\ galop\ allowance\ benefit|incredible\ galop\ allowance\ benefits|incredible\ galop\-allowance\-benefit|incredible\ galop\-allowance\-benefits|galop\ allowance\ benefit\ provided\ to\ staff|galop\ allowance\ benefits\ provided\ to\ staff|galop\ allowance\ benefit\ provided\ to\ employees|galop\ allowance\ benefits\ provided\ to\ employees|galop\ allowance\ benefit\ provided\ to\ all\ staff|galop\ allowance\ benefits\ provided\ to\ all\ staff|galop\ allowance\ benefit\ provided\ to\ all\ employees|galop\ allowance\ benefits\ provided\ to\ all\ employees|galop\ allowance\ benefit\ on\ offer|galop\ allowance\ benefits\ on\ offer|galop\ allowance\ benefit\ after\ 30\ days|galop\ allowance\ benefits\ after\ 30\ days|galop\ allowance\ benefit\ after\ 60\ days|galop\ allowance\ benefits\ after\ 60\ days|galop\ allowance\ benefit\ after\ 90\ days|galop\ allowance\ benefits\ after\ 90\ days|galop\ allowance\ benefit\ after\ 3\ months|galop\ allowance\ benefits\ after\ 3\ months|galop\ allowance\ benefit\ after\ six\ months|galop\ allowance\ benefits\ after\ six\ months|galop\ allowance\ benefits\ worth\ \$500|galop\ allowance\ benefits\ worth\ \$100|galop\ allowance\ benefit\ valued\ at\ \$500|galop\ allowance\ benefits\ valued\ at\ \$500|galop\ allowance\ benefit\ worth\ 500|galop\ allowance\ benefits\ worth\ 500|galop\ allowance\ benefit\ worth\ 500\ dollars|galop\ allowance\ benefits\ worth\ 500\ dollars|a\ galop\ allowance\ benefit\ on\ offer|the\ galop\ allowance\ benefit\ on\ offer|galop﻿allowance﻿benefit|galop﻿allowance﻿benefits|galop\ allowance﻿benefit|galop\ allowance﻿benefits|galop﻿allowance\ benefit|plus\ a\ galop\ allowance\ benefit|plus\ a\ galop\ allowance\ benefits|plus\ a\ galop\-allowance\-benefit|plus\ a\ galop\-allowance\-benefits|also\ a\ galop\ allowance\ benefit|also\ a\ galop\ allowance\ benefits|also\ a\ galop\-allowance\-benefit|also\ a\ galop\-allowance\-benefits|plus\ the\ galop\ allowance\ benefit|plus\ the\ galop\ allowance\ benefits|plus\ the\ galop\-allowance\-benefit|plus\ the\ galop\-allowance\-benefits|also\ the\ galop\ allowance\ benefit|also\ the\ galop\ allowance\ benefits|also\ the\ galop\-allowance\-benefit|also\ the\ galop\-allowance\-benefits|plus\ galop\-allowance\-benefit|plus\ galop\-allowance\-benefits|also\ galop\-allowance\-benefit|also\ galop\-allowance\-benefits|galop\ allowance\ benefit\ worth\ up\ to\ \$500|galop\ allowance\ benefits\ worth\ up\ to\ \$500|galop\ allowance\ benefit\ worth\ up\ to\ \$100|galop\ allowance\ benefits\ worth\ up\ to\ \$100|galop\ allowance\ benefit\ worth\ up\ to\ \$250|galop\ allowance\ benefits\ worth\ up\ to\ \$250|galop\ allowance\ benefit\ worth\ up\ to\ \$1000|galop\ allowance\ benefits\ worth\ up\ to\ \$1000|galop\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|galop\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|galop\ allowance\ benefit\ on\ offer\ now|galop\ allowance\ benefits\ on\ offer\ now|galop\ allowance\ benefit\ after\ three\ months|galop\ allowance\ benefits\ after\ three\ months|galop\ allowance\ benefit\ after\ 6\ months|galop\ allowance\ benefits\ after\ 6\ months|galop\ allowance\ benefit\ after\ one\ year|galop\ allowance\ benefits\ after\ one\ year|galop\ allowance\ benefit\ after\ 1\ year|galop\ allowance\ benefits\ after\ 1\ year|galop\ allowance\ benefit\ after\ 12\ months|galop\ allowance\ benefits\ after\ 12\ months|galop\ allowance\ benefit\ from\ day\ 1|galop\ allowance\ benefits\ from\ day\ 1|galop\ allowance\ benefit\ starting\ day\ one|galop\ allowance\ benefits\ starting\ day\ one|galop\ allowance\ benefit\ after\ 90\ days\ of\ employment|galop\ allowance\ benefits\ after\ 90\ days\ of\ employment|galop\ allowance\ benefit\ provided\ to\ all\ team\ members|galop\ allowance\ benefits\ provided\ to\ all\ team\ members|galop\ allowance\ benefits\ for\ all\ team\ members|a\ galop\ allowance\ benefit\ worth\ \$500|the\ galop\ allowance\ benefit\ worth\ \$500|a\ galop\ allowance\ benefits\ on\ offer|the\ galop\ allowance\ benefits\ on\ offer|a\ galop\ allowance\ benefit\ on\ offer\ now|the\ galop\ allowance\ benefit\ on\ offer\ now|plus\ a\ galop\ allowance\ benefit\ program|also\ a\ galop\ allowance\ benefit\ program|galop\ allowance\ benefit\ program\ on\ offer|galop\ allowance\ benefits\ program\ on\ offer|galop\ allowance\ benefit\ perk\ on\ offer|galop\ allowance\ benefits\ perk\ on\ offer|galop\ allowance\ benefit\ etc|galop\ allowance\ benefits\ etc|galop\ allowance\ benefit\ etc\.|galop\ allowance\ benefits\ etc\.|galop\ allowance\ benefit\ provided!|galop\ allowance\ benefits\ provided!|galop\ allowance\ benefit\ as\ standard|galop\ allowance\ benefits\ as\ standard|galop\ allowance\ benefit\ included\ now|galop\ allowance\ benefits\ included\ now|galop\ allowance\ benefit\ included\ daily|galop\ allowance\ benefits\ included\ daily|galop\ allowance\ benefit\ included\ weekly|galop\ allowance\ benefits\ included\ weekly|galop\ allowance\ benefit\ included\ monthly|galop\ allowance\ benefits\ included\ monthly|galop\ allowance\ benefit\ included\ today|galop\ allowance\ benefits\ included\ today|galop\ allowance\ benefit\ provided\ now|galop\ allowance\ benefits\ provided\ now|galop\ allowance\ benefit\ provided\ daily|galop\ allowance\ benefits\ provided\ daily|galop\ allowance\ benefit\ provided\ today|galop\ allowance\ benefits\ provided\ today|a\ galop\ allowance\ benefit!|a\ galop\ allowance\ benefits!|the\ galop\ allowance\ benefit!|a\ galop\ allowance\ benefit\ included\ now|the\ galop\ allowance\ benefit\ included\ now|a\ galop\ allowance\ benefit\ etc|the\ galop\ allowance\ benefit\ etc|galop\-allowance\-benefit\ etc|galop\-allowance\-benefits\ etc|galop\-allowance\-benefit\ included\ now|galop\-allowance\-benefits\ included\ now|galop\ allowance\ benefit\ upon\ hire|galop\ allowance\ benefits\ upon\ hire|galop\ allowance\ benefit\ on\ hire|galop\ allowance\ benefits\ on\ hire|galop\ allowance\ benefit\ at\ hire|galop\ allowance\ benefits\ at\ hire|galop\ allowance\ benefit\ upon\ hiring|galop\ allowance\ benefits\ upon\ hiring|galop\ allowance\ benefit\ when\ hired|galop\ allowance\ benefits\ when\ hired|galop\ allowance\ benefit\ after\ hiring|galop\ allowance\ benefits\ after\ hiring|galop\ allowance\ benefit\ upon\ starting|galop\ allowance\ benefits\ upon\ starting|galop\ allowance\ benefit\ on\ starting|galop\ allowance\ benefits\ on\ starting|galop\ allowance\ benefit\ upon\ joining\ us|galop\ allowance\ benefits\ upon\ joining\ us|galop\ allowance\ benefit\ upon\ employment|galop\ allowance\ benefits\ upon\ employment|galop\ allowance\ benefit\ on\ employment|galop\ allowance\ benefits\ on\ employment|galop\ allowance\ benefit\ from\ hire|galop\ allowance\ benefits\ from\ hire|galop\ allowance\ benefit\ upon\ onboarding|galop\ allowance\ benefits\ upon\ onboarding|galop\ allowance\ benefit\ after\ onboarding|galop\ allowance\ benefits\ after\ onboarding|galop\ allowance\ benefit\ upon\ acceptance|galop\ allowance\ benefits\ upon\ acceptance|galop\ allowance\ benefit\ on\ acceptance|galop\ allowance\ benefits\ on\ acceptance|a\ galop\ allowance\ benefit\ upon\ hire|the\ galop\ allowance\ benefit\ upon\ hire|galop\-allowance\-benefit\ upon\ hire|galop\-allowance\-benefits\ upon\ hire|galop\ allowance\ benefit\ effective\ immediately|galop\ allowance\ benefits\ effective\ immediately|galop\ allowance\ benefit\ effective\ on\ hire|galop\ allowance\ benefits\ effective\ on\ hire|galop\ allowance\ benefit\ effective\ upon\ hire|galop\ allowance\ benefits\ effective\ upon\ hire|galop\ allowance\ benefit\ starting\ immediately|galop\ allowance\ benefits\ starting\ immediately|galop\ allowance\ benefit\ available\ immediately|galop\ allowance\ benefits\ available\ immediately|galop\ allowance\ benefit\ from\ the\ start|galop\ allowance\ benefits\ from\ the\ start|galop\ allowance\ benefit\ right\ away|galop\ allowance\ benefits\ right\ away|galop\ allowance\ benefit\ on\ day\ one|galop\ allowance\ benefits\ on\ day\ one|galop\ allowance\ benefit\ from\ your\ first\ day|galop\ allowance\ benefits\ from\ your\ first\ day|galop\ allowance\ benefit\ on\ your\ first\ day|galop\ allowance\ benefits\ on\ your\ first\ day|galop\ allowance\ benefit\ from\ your\ start\ date|galop\ allowance\ benefits\ from\ your\ start\ date|galop\ allowance\ benefit\ on\ your\ start\ date|galop\ allowance\ benefits\ on\ your\ start\ date|galop\ allowance\ benefit\ upon\ your\ start\ date|galop\ allowance\ benefits\ upon\ your\ start\ date|galop\ allowance\ benefit\ effective\ day\ one|galop\ allowance\ benefits\ effective\ day\ one|galop\ allowance\ benefit\ starting\ day\ 1|galop\ allowance\ benefits\ starting\ day\ 1|galop\ allowance\ benefit\ from\ the\ first\ day|galop\ allowance\ benefits\ from\ the\ first\ day|a\ galop\ allowance\ benefit\ effective\ immediately|the\ galop\ allowance\ benefit\ effective\ immediately|galop\-allowance\-benefit\ effective\ immediately|galop\-allowance\-benefits\ effective\ immediately|galop\ allowance\ benefit\ on\ request|galop\ allowance\ benefits\ on\ request|galop\ allowance\ benefit\ upon\ request|galop\ allowance\ benefits\ upon\ request|galop\ allowance\ benefit\ by\ request|galop\ allowance\ benefits\ by\ request|galop\ allowance\ benefit\ available\ on\ request|galop\ allowance\ benefits\ available\ on\ request|galop\ allowance\ benefit\ available\ upon\ request|galop\ allowance\ benefits\ available\ upon\ request|galop\ allowance\ benefit\ on\ demand|galop\ allowance\ benefits\ on\ demand|galop\ allowance\ benefit\ upon\ demand|galop\ allowance\ benefits\ upon\ demand|galop\ allowance\ benefit\ by\ demand|galop\ allowance\ benefits\ by\ demand|galop\ allowance\ benefit\ available\ on\ demand|galop\ allowance\ benefits\ available\ on\ demand|galop\ allowance\ benefit\ when\ requested|galop\ allowance\ benefits\ when\ requested|galop\ allowance\ benefit\ if\ requested|galop\ allowance\ benefits\ if\ requested|galop\ allowance\ benefit\ as\ requested|galop\ allowance\ benefits\ as\ requested|galop\ allowance\ benefit\ on\ application|galop\ allowance\ benefits\ on\ application|galop\ allowance\ benefit\ upon\ application|galop\ allowance\ benefits\ upon\ application|galop\ allowance\ benefit\ by\ application|galop\ allowance\ benefits\ by\ application|galop\ allowance\ benefit\ when\ you\ apply|galop\ allowance\ benefits\ when\ you\ apply|a\ galop\ allowance\ benefit\ on\ request|the\ galop\ allowance\ benefit\ on\ request|galop\-allowance\-benefit\ on\ request|galop\-allowance\-benefits\ on\ request|galop\ allowance\ benefit\ tax\-free|galop\ allowance\ benefits\ tax\-free|galop\ allowance\ benefit\ tax\ free|galop\ allowance\ benefits\ tax\ free|galop\ allowance\ benefit\ pre\-tax|galop\ allowance\ benefits\ pre\-tax|galop\ allowance\ benefit\ post\-tax|galop\ allowance\ benefits\ post\-tax|galop\ allowance\ benefit\ after\ tax|galop\ allowance\ benefits\ after\ tax|galop\ allowance\ benefit\ before\ tax|galop\ allowance\ benefits\ before\ tax|galop\ allowance\ benefit\ tax\ exempt|galop\ allowance\ benefits\ tax\ exempt|galop\ allowance\ benefit\ tax\-exempt|galop\ allowance\ benefits\ tax\-exempt|galop\ allowance\ benefit\ grossed\ up|galop\ allowance\ benefits\ grossed\ up|galop\ allowance\ benefit\ net\ of\ tax|galop\ allowance\ benefits\ net\ of\ tax|galop\ allowance\ benefit\ tax\ advantaged|galop\ allowance\ benefits\ tax\ advantaged|galop\ allowance\ benefit\ tax\-advantaged|galop\ allowance\ benefits\ tax\-advantaged|galop\ allowance\ benefit\ with\ tax\ relief|galop\ allowance\ benefits\ with\ tax\ relief|galop\ allowance\ benefit\ including\ tax\ relief|galop\ allowance\ benefits\ including\ tax\ relief|galop\ allowance\ benefit\ tax\ deductible|galop\ allowance\ benefits\ tax\ deductible|galop\ allowance\ benefit\ tax\-deductible|galop\ allowance\ benefits\ tax\-deductible|a\ galop\ allowance\ benefit\ tax\-free|the\ galop\ allowance\ benefit\ tax\-free|galop\-allowance\-benefit\ tax\-free|galop\-allowance\-benefits\ tax\-free)[.!)]?$/.test(x));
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
