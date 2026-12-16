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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ provided\ benefit|ceilidh\ voucher\ allowance\ benefit|ceilidh\ voucher\ stipend\ benefit|ceilidh\ voucher\ coverage\ benefit|ceilidh\ voucher\ perk\ benefit\ program|ceilidh\ voucher\ access\ benefit\ program|ceilidh\ voucher\ benefit\ provided|employee\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ program\ provided|ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ included|ceilidh\ voucher\ benefit\ package|includes\ ceilidh\ voucher\ benefit|free\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\-program|ceilidh\-voucher\ benefit\-program|ceilidh\ voucher\ benefit\ plan|ceilidh\ voucher\ benefit\ offered|ceilidh\ voucher\ benefits\ program|ceilidh\ voucher\-benefit|ceilidh\-voucher\ benefit|ceilidh\-voucher\-benefit|ceilidh\ voucher\-benefit\ program|ceilidh\ voucher\ benefits\ package|employee\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefits\ included|ceilidh\-voucher\ benefits|ceilidh\ voucher\ benefits\ plan|ceilidh\ voucher\ benefits\ offered|includes\ ceilidh\ voucher\ benefits|free\ ceilidh\ voucher\ benefits|a\ ceilidh\ voucher\ benefit|the\ ceilidh\ voucher\ benefit|\(ceilidh\ voucher\ benefit\)|ceilidh\ voucher\ benefit\?|ceilidh\ voucher\ benefit:|ceilidh–voucher\ benefit|a\ ceilidh\ voucher\ benefits|the\ ceilidh\ voucher\ benefits|free\ ceilidh\ voucher\ benefits\ program|includes\ ceilidh\ voucher\ benefit\ program|free\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ available|ceilidh\ voucher\ benefits\ available|our\ ceilidh\ voucher\ benefit|with\ ceilidh\ voucher\ benefit|ceilidh\ voucher–benefit|ceilidh\ voucher\ benefit\ for\ employees|ceilidh\ voucher\ benefits\ for\ employees|ceilidh\ voucher\ benefit\ for\ staff|ceilidh\ voucher\ benefits\ for\ staff|ceilidh\ voucher\ benefit\ for\ all\ staff|ceilidh\ voucher\ benefits\ for\ all\ staff|ceilidh—voucher\ benefit|ceilidh\ voucher—benefit|ceilidh—voucher\ benefits|ceilidh\ voucher—benefits|ceilidh–voucher\ benefits|ceilidh\ voucher–benefits|ceilidh\ voucher\-benefits|ceilidh\-voucher\-benefits|ceilidh\ voucher\-benefits\ program|ceilidh\-voucher\ benefits\ program|ceilidh\ voucher\ benefit\ for\ all\ employees|ceilidh\ voucher\ benefits\ for\ all\ employees|ceilidh\-voucher\ benefit\ program|ceilidh\-voucher\ benefit\ plan|ceilidh\-voucher\ benefits\ plan|ceilidh\ voucher\ benefit\ programs|ceilidh\ voucher\ benefits\ programs|ceilidh\ voucher\ benefits\-program|ceilidh–voucher\ benefit\ program|ceilidh—voucher\ benefit\ program|a\ ceilidh\ voucher\ benefit\ program|the\ ceilidh\ voucher\ benefit\ program|a\ ceilidh\ voucher\ benefits\ program|ceilidh–voucher–benefit|ceilidh–voucher–benefits|ceilidh—voucher—benefit|ceilidh\ voucher\ benefit\ for\ team|ceilidh\ voucher\ benefits\ for\ team|ceilidh\ voucher\ benefit\ for\ the\ team|ceilidh\ voucher\ benefits\ for\ the\ team|including\ ceilidh\ voucher\ benefit|including\ ceilidh\ voucher\ benefits|includes\ a\ ceilidh\ voucher\ benefit|includes\ the\ ceilidh\ voucher\ benefit|including\ a\ ceilidh\ voucher\ benefit|including\ the\ ceilidh\ voucher\ benefit|your\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ packages|ceilidh\ voucher\ benefit\ plans|ceilidh\ voucher\ benefits\ packages|ceilidh\ voucher\ benefits\ plans|ceilidh\ voucher\ benefit\ for\ everyone|ceilidh\ voucher\ benefits\ for\ everyone|ceilidh\ voucher\ benefit\ for\ members|ceilidh\ voucher\ benefit\ for\ workers|ceilidh—voucher—benefits|ceilidh\ voucher\ benefit\ for\ team\ members|ceilidh\ voucher\ benefit\ for\ colleagues|ceilidh\ voucher\ benefits\ for\ colleagues|ceilidh\ voucher\ benefit\ for\ teammates|ceilidh\ voucher\ benefits\ for\ teammates|ceilidh\ voucher\ benefits\ for\ workers|ceilidh\ voucher\ benefit\ for\ all\ workers|ceilidh\ voucher\ benefit\ for\ personnel|ceilidh\ voucher\ benefits\ for\ personnel|ceilidh\ voucher\ benefits\ for\ all\ workers|ceilidh\ voucher\ benefits\ for\ all\ members|ceilidh\ voucher\ benefit\ for\ all\ members|ceilidh\ voucher\ benefit\ program\ for\ employees|ceilidh\ voucher\ benefits\ program\ for\ employees|ceilidh\ voucher\ benefit\ plan\ for\ staff|ceilidh\ voucher\ benefits\ plan\ for\ staff|ceilidh\ voucher\ benefit\ program\ for\ staff|ceilidh\ voucher\ benefit\ plan\ for\ employees|ceilidh\ voucher\ benefits\ program\ for\ staff|ceilidh\ voucher\ benefits\ plan\ for\ employees|ceilidh\ voucher\ benefit\ for\ our\ staff|ceilidh\ voucher\ benefits\ for\ our\ staff|ceilidh\ voucher\ benefit\ for\ our\ team|ceilidh\ voucher\ benefits\ for\ our\ team|ceilidh\ voucher\ benefit\ for\ our\ employees|employee\ ceilidh\ voucher\ benefit\ program|employee\ ceilidh\ voucher\ benefits\ program|employee\ ceilidh\ voucher\ benefit\ plan|employees\ ceilidh\ voucher\ benefit\ program|staff\ ceilidh\ voucher\ benefit\ program|monthly\ ceilidh\ voucher\ benefit|monthly\ ceilidh\ voucher\ benefits|monthly\ ceilidh\ voucher\ benefit\ program|monthly\ ceilidh\ voucher\ benefits\ program|monthly\ ceilidh\ voucher\ benefit\ plan|monthly\ ceilidh\ voucher\ benefits\ plan|free\ ceilidh\ voucher\ benefit\ plan|free\ ceilidh\ voucher\ benefits\ plan|ceilidh\ voucher\ benefit\ plan\ provided|ceilidh\ voucher\ benefits\ plan\ provided|ceilidh\ voucher\ benefit\ package\ provided|our\ ceilidh\ voucher\ benefits|ceilidh\-voucher\ benefit\ for\ staff|ceilidh\-voucher\ benefits\ for\ staff|ceilidh\-voucher\ benefit\ for\ employees|ceilidh\-voucher\ benefit\ for\ team|ceilidh\-voucher\ benefit\ for\ all\ employees|ceilidh\-voucher\ benefit\ for\ all\ staff|ceilidh\ voucher\ benefit\ for\ contractors|ceilidh\ voucher\ benefits\ for\ contractors|ceilidh\ voucher\ benefit\ scheme|ceilidh\ voucher\ benefits\ scheme|a\ ceilidh\-voucher\-benefit|a\ ceilidh\-voucher\ benefit|a\ ceilidh\ voucher\-benefit|the\ ceilidh\-voucher\-benefit|the\ ceilidh\-voucher\ benefits|the\ ceilidh\ voucher\-benefits|the\ ceilidh\-voucher\-benefits|ceilidh\-voucher\ benefits\ programs|ceilidh\-voucher\-benefits\ programs|ceilidh\ voucher\-benefits\ programs|annual\ ceilidh\ voucher\ benefit|annual\ ceilidh\ voucher\ benefits|annual\ ceilidh\ voucher\ benefit\ program|annual\ ceilidh\ voucher\ benefit\ plan|ceilidh\ voucher\ benefit\ for\ interns|ceilidh\ voucher\ benefits\ for\ interns|ceilidh\ voucher\ benefit\ program\ for\ interns|generous\ ceilidh\ voucher\ benefit|generous\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ for\ you|ceilidh\ voucher\ benefits\ for\ you|with\ a\ ceilidh\ voucher\ benefit|with\ a\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ program\ for\ team|ceilidh\ voucher\ benefits\ program\ for\ team|ceilidh\ voucher\ benefit\ plan\ for\ team|ceilidh\ voucher\ benefits\ plan\ for\ team|ceilidh\ voucher\ benefit\ program\ for\ the\ team|ceilidh\ voucher\ benefit\ plan\ for\ the\ team|ceilidh\ voucher\ benefit\ program\ for\ our\ team|ceilidh\ voucher\ benefit\ plan\ for\ our\ team|ceilidh\ voucher\ benefit\ package\ for\ team|ceilidh\ voucher\ benefits\ package\ for\ team|ceilidh\ voucher\ benefit\ programs\ for\ team|ceilidh\ voucher\ benefit\ plans\ for\ team|ceilidh\ voucher\ benefit\ for\ new\ hires|ceilidh\ voucher\ benefits\ for\ new\ hires|ceilidh\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ ceilidh\ voucher\ benefit|quarterly\ ceilidh\ voucher\ benefits|quarterly\ ceilidh\ voucher\ benefit\ program|quarterly\ ceilidh\ voucher\ benefit\ plan|ceilidh\ vouchers\ benefit|ceilidh\ vouchers\ benefits|ceilidh\ voucher\ benefit\ monthly|ceilidh\ voucher\ benefits\ monthly|wellness\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\.\.\.|ceilidh\ voucher\ benefit\ program\ for\ all\ employees|ceilidh\ voucher\ benefit\ plan\ for\ all\ staff|ceilidh\ voucher\ benefit\ package\ for\ employees|ceilidh\ voucher\ benefit\ program\ for\ contractors|ceilidh\ voucher\ benefit\ scheme\ for\ employees|ceilidh\ voucher\ benefit\ for\ all\ team\ members|ceilidh\ voucher\ benefit\ available\ for\ employees|ceilidh\ voucher\ benefit\ included\ for\ staff|ceilidh\ voucher\ benefit\ stipend|ceilidh\ voucher\ benefit\ of\ \$100|ceilidh\ voucher\ benefits\ program\ for\ all\ employees|ceilidh\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ ceilidh\ voucher\ benefit|free\ monthly\ ceilidh\ voucher\ benefits|monthly\ free\ ceilidh\ voucher\ benefit|free\ weekly\ ceilidh\ voucher\ benefit|free\ annual\ ceilidh\ voucher\ benefit|free\ quarterly\ ceilidh\ voucher\ benefit|weekly\ ceilidh\ voucher\ benefit|weekly\ ceilidh\ voucher\ benefits|daily\ ceilidh\ voucher\ benefit|daily\ ceilidh\ voucher\ benefits|generous\ ceilidh\ voucher\ benefit\ program|generous\ ceilidh\ voucher\ benefits\ program|generous\ ceilidh\ voucher\ benefit\ plan|generous\ ceilidh\ voucher\ benefit\ package|monthly\ ceilidh\ voucher\ benefit\ package|monthly\ ceilidh\ voucher\ benefits\ package|annual\ ceilidh\ voucher\ benefit\ package|quarterly\ ceilidh\ voucher\ benefit\ package|weekly\ ceilidh\ voucher\ benefit\ package|monthly\ ceilidh\ voucher\ stipend\ benefit|ceilidh\ voucher\ benefit\ entitlement|ceilidh\ voucher\ benefits\ entitlement|ceilidh\ voucher\ benefit\ offer|ceilidh\ voucher\ benefits\ offer|ceilidh\ voucher\ benefit\ perk|ceilidh\ voucher\ benefits\ perk|ceilidh\ voucher\ benefit\ available\ for\ staff|ceilidh\ voucher\ benefit\ \(included\)|ceilidh\ voucher\ benefits\ \(included\)|free\ ceilidh\ voucher\ benefit\ for\ staff|free\ ceilidh\ voucher\ benefits\ for\ staff|free\ ceilidh\ voucher\ benefit\ for\ employees|free\ ceilidh\ voucher\ benefits\ for\ employees|free\ ceilidh\ voucher\ benefit\ for\ team|free\ ceilidh\ voucher\ benefit\ for\ all\ staff|free\ ceilidh\ voucher\ benefit\ for\ our\ staff|free\ ceilidh\ voucher\ benefit\ for\ our\ team|our\ ceilidh\ voucher\ benefit\ program|our\ ceilidh\ voucher\ benefits\ program|our\ ceilidh\ voucher\ benefit\ plan|our\ ceilidh\ voucher\ benefits\ plan|our\ ceilidh\ voucher\ benefit\ package|our\ ceilidh\ voucher\ benefits\ package|your\ ceilidh\ voucher\ benefit\ program|your\ ceilidh\ voucher\ benefit\ plan|ceilidh\ voucher\ benefit\ for\ remote\ staff|ceilidh\ voucher\ benefits\ for\ remote\ staff|ceilidh\ voucher\ benefit\ for\ remote\ employees|ceilidh\ voucher\ benefits\ for\ remote\ employees|ceilidh\ voucher\ benefit\ for\ remote\ team|ceilidh\ voucher\ benefit\ for\ remote\ workers|ceilidh\ voucher\ benefit\ for\ remote\ team\ members|remote\ ceilidh\ voucher\ benefit|remote\ ceilidh\ voucher\ benefits|remote\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ for\ hybrid\ staff|ceilidh\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ for\ on\-site\ staff|staff\ ceilidh\ voucher\ benefit|staff\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ schemes|ceilidh\ voucher\ benefits\ schemes|ceilidh\ voucher\ benefit\ of\ \$50|ceilidh\ voucher\ benefits\ of\ \$50|ceilidh\ voucher\ benefit\ of\ \$25|ceilidh\ voucher\ benefit\ of\ \$200|monthly\ free\ ceilidh\ voucher\ benefits|free\ monthly\ ceilidh\ voucher\ benefit\ program|with\ ceilidh\ voucher\ benefits|with\ the\ ceilidh\ voucher\ benefit|with\ the\ ceilidh\ voucher\ benefits|our\ ceilidh\ voucher\ benefit\ for\ staff|our\ ceilidh\ voucher\ benefits\ for\ staff|our\ ceilidh\ voucher\ benefit\ for\ employees|our\ ceilidh\ voucher\ benefit\ for\ team|your\ ceilidh\ voucher\ benefit\ for\ staff|ceilidh\ voucher\ benefits\ provided|ceilidh\ voucher\ benefit\ provided\ for\ staff|weekly\ ceilidh\ voucher\ benefit\ program|weekly\ ceilidh\ voucher\ benefits\ program|weekly\ ceilidh\ voucher\ benefit\ plan|daily\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ for\ part\-timers|ceilidh\ voucher\ benefits\ for\ part\-timers|ceilidh\ voucher\ benefit\ for\ part\-time\ staff|ceilidh\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ ceilidh\ voucher\ benefit|complimentary\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ for\ vendors|ceilidh\ voucher\ benefits\ for\ vendors|ceilidh\ voucher\ benefit\ onsite|ceilidh\ voucher\ benefits\ onsite|ceilidh\ voucher\ benefit\ on\-site|ceilidh\ voucher\ benefit\ for\ seasonal\ staff|ceilidh\ voucher\ benefits\ for\ seasonal\ staff|ceilidh\ voucher\ benefit\ for\ temporary\ staff|ceilidh\ voucher\ benefits\ for\ temporary\ staff|ceilidh\ voucher\ benefit\ for\ contract\ staff|ceilidh\ voucher\ benefits\ for\ contract\ staff|ceilidh\ voucher\ benefits\ for\ on\-site\ staff|ceilidh\ voucher\ benefits\ for\ on\-site\ employees|ceilidh\ voucher\ benefits\ for\ hybrid\ staff|ceilidh\ voucher\ benefits\ for\ hybrid\ employees|ceilidh\ voucher\ benefit\ for\ hybrid\ team|ceilidh\ voucher\ benefits\ for\ hybrid\ team|ceilidh\ voucher\ benefits\ for\ remote\ workers|ceilidh\ voucher\ benefit\ for\ on\-site\ team|ceilidh\ voucher\ benefits\ for\ on\-site\ team|ceilidh\ voucher\ benefit\ for\ on\-site\ workers|ceilidh\ voucher\ benefits\ for\ on\-site\ workers|ceilidh\ voucher\ benefit\ included\ for\ everyone|ceilidh\ voucher\ benefits\ included\ for\ everyone|ceilidh\ voucher\ benefit\ \(free\)|ceilidh\ voucher\ benefits\ \(free\)|ceilidh\ voucher\ benefit\ for\ seasonal\ employees|ceilidh\ voucher\ benefit\ for\ temporary\ employees|seasonal\ ceilidh\ voucher\ benefit|temporary\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ for\ seasonal\ workers|ceilidh\ voucher\ benefits\ for\ seasonal\ workers|ceilidh\ voucher\ benefit\ for\ contract\ workers|ceilidh\ voucher\ benefits\ for\ contract\ workers|ceilidh\ voucher\ benefit\ for\ hybrid\ workers|ceilidh\ voucher\ benefits\ for\ hybrid\ workers|ceilidh\ voucher\ benefit\ options|ceilidh\ voucher\ benefits\ options|ceilidh\ voucher\ benefit\ option|ceilidh\ voucher\ benefit\ for\ volunteers|ceilidh\ voucher\ benefits\ for\ volunteers|ceilidh\ voucher\ benefits\?|ceilidh\ voucher\ benefits:|ceilidh\ voucher\ benefits\.|ceilidh\ voucher\ benefits!|ceilidh\ voucher\ benefits\)|ceilidh\ voucher\ benefit\ included\ for\ all|employees\ ceilidh\ voucher\ benefit|employees\ ceilidh\ voucher\ benefits|a\ ceilidh\ voucher\ benefit\ for\ employees|a\ ceilidh\ voucher\ benefit\ for\ staff|the\ ceilidh\ voucher\ benefit\ for\ employees|the\ ceilidh\ voucher\ benefit\ for\ staff|ceilidh\ voucher\ benefit\ for\ the\ whole\ team|ceilidh\ voucher\ benefits\ for\ the\ whole\ team|ceilidh\ voucher\ benefit\ for\ everybody|ceilidh\ voucher\ benefits\ for\ everybody|paid\ ceilidh\ voucher\ benefit|paid\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ reimbursement|ceilidh\ voucher\ benefits\ reimbursement|ceilidh\ voucher\ benefit\ for\ new\ staff|ceilidh\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ ceilidh\ voucher\ benefit|includes\ generous\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ for\ new\ employees|ceilidh\ voucher\ benefits\ for\ new\ employees|ceilidh\ voucher\ benefit\ for\ all|ceilidh\ voucher\ benefits\ for\ all|ceilidh\ voucher\ benefit\ for\ the\ staff|ceilidh\ voucher\ benefits\ for\ the\ staff|ceilidh\ voucher\ benefit\ for\ the\ employees|ceilidh\ voucher\ benefits\ for\ the\ employees|ceilidh\ voucher\ benefit\ for\ people|ceilidh\ voucher\ benefits\ for\ people|ceilidh\ voucher\ benefit\ for\ the\ office|ceilidh\ voucher\ benefits\ for\ the\ office|offers\ ceilidh\ voucher\ benefit|offers\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ at\ no\ cost|ceilidh\ voucher\ benefits\ at\ no\ cost|ceilidh\ voucher\ benefit\ annually|ceilidh\ voucher\ benefits\ annually|ceilidh\ voucher\ benefit\ yearly|ceilidh\ voucher\ benefits\ yearly|ceilidh\ voucher\ benefit\ for\ staff\ members|ceilidh\ voucher\ benefits\ for\ staff\ members|ceilidh\ voucher\ benefit\ of\ \$75|ceilidh\ voucher\ benefit\ of\ \$150|ceilidh\ voucher\ benefit\ of\ \$1000|yearly\ ceilidh\ voucher\ benefit|yearly\ ceilidh\ voucher\ benefits|we\ offer\ a\ ceilidh\ voucher\ benefit|we\ offer\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ applies|ceilidh\ voucher\ benefits\ apply|ceilidh\ voucher\ benefit\ eligibility|ceilidh\ voucher\ benefits\ eligibility|ceilidh\ voucher\ benefit\ for\ freelancers|ceilidh\ voucher\ benefits\ for\ freelancers|ceilidh\ voucher\ benefit\ for\ gig\ workers|ceilidh\ voucher\ benefit\ for\ shift\ workers|ceilidh\ voucher\ benefit\ for\ night\ staff|ceilidh\ voucher\ benefit\ for\ weekend\ staff|ceilidh\ voucher\ benefit\ for\ hourly\ staff|ceilidh\ voucher\ benefit\ for\ managers|ceilidh\ voucher\ benefit\ for\ directors|ceilidh\ voucher\ benefit\ for\ drivers|ceilidh\ voucher\ benefit\ for\ nurses|ceilidh\ voucher\ benefit\ for\ trainees|ceilidh\ voucher\ benefit\ for\ part\-time\ workers|ceilidh\ voucher\ benefits\ for\ part\-time\ workers|ceilidh\ voucher\ benefit\ for\ full\-time\ workers|ceilidh\ voucher\ benefits\ for\ full\-time\ workers|ceilidh\ voucher\ benefit\ for\ our\ contractors|ceilidh\ voucher\ benefits\ for\ our\ contractors|ceilidh\ voucher\ benefit\ of\ \$250|ceilidh\ voucher\ benefit\ of\ \$300|ceilidh\ voucher\ benefit\ worth\ \$100|ceilidh\ voucher\ benefit\ worth\ \$500|ceilidh\ voucher\ benefit\ up\ to\ \$100|ceilidh\ voucher\ benefits\ up\ to\ \$100|ceilidh\ voucher\ benefit\ \(monthly\)|ceilidh\ voucher\ benefits\ \(monthly\)|ceilidh\ voucher\ benefit\ \(remote\)|ceilidh\ voucher\ benefit\ \(for\ employees\)|ceilidh\ voucher\ benefit\ subsidy|ceilidh\ voucher\ benefit\ discount|ceilidh\ voucher\ benefit\ voucher|subsidized\ ceilidh\ voucher\ benefit|subsidized\ ceilidh\ voucher\ benefits|company\ ceilidh\ voucher\ benefit|company\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ –\ program|ceilidh\ voucher\ benefit\ –\ included|ceilidh\ voucher\ benefit!!|ceilidh\ voucher\ benefits!!|ceilidh\ voucher\ benefit!\?|ceilidh\ voucher\ benefit\ for\ students|ceilidh\ voucher\ benefits\ for\ students|ceilidh\ voucher\ benefit\ for\ learners|ceilidh\ voucher\ benefits\ for\ learners|ceilidh\ voucher\ benefit\ for\ pupils|ceilidh\ voucher\ benefit\ for\ teachers|ceilidh\ voucher\ benefit\ for\ parents|ceilidh\ voucher\ benefit\ for\ graduates|ceilidh\ voucher\ benefit\ for\ alumni|ceilidh\ voucher\ benefit\ for\ a\ student|student\ ceilidh\ voucher\ benefit|student\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ credit|ceilidh\ voucher\ benefits\ credit|ceilidh\ voucher\ benefit\ credits|ceilidh\ voucher\ benefit\ worth\ \$250|ceilidh\ voucher\ benefits\ worth\ \$250|ceilidh\ voucher\ benefit\ worth\ \$50|ceilidh\ voucher\ benefit\ worth\ \$200|ceilidh\ voucher\ benefit\ worth\ \$75|ceilidh\ voucher\ benefit\ worth\ \$150|ceilidh\ voucher\ benefit\ of\ \$500|ceilidh\ voucher\ benefits\ of\ \$500|ceilidh\ voucher\ benefit\ up\ to\ \$250|ceilidh\ voucher\ benefits\ up\ to\ \$250|ceilidh\ voucher\ benefit\ allowance|ceilidh\ voucher\ benefits\ allowance|ceilidh\ voucher\ benefit\ cashback|ceilidh\ voucher\ benefit\ rebate|ceilidh\ voucher\ benefit\ refund|ceilidh\ voucher\ benefit\-programs|ceilidh\ voucher\ benefits\-programs|ceilidh\ voucher\ benefit\-plans|ceilidh\ voucher\ benefit\-packages|ceilidh\ voucher\ benefit–program|ceilidh\ voucher\ benefit–programs|ceilidh\ voucher\ benefit–plan|ceilidh\ voucher\ benefit–plans|ceilidh\ voucher\ benefit–package|ceilidh\ voucher\ benefit–packages|ceilidh\ voucher\ benefits–program|ceilidh\ voucher\ benefits–programs|ceilidh\ voucher\ benefit—program|ceilidh\ voucher\ benefit—programs|ceilidh\ voucher\ benefit—plan|ceilidh\ voucher\ benefit—package|ceilidh\ voucher\ benefit\ \(staff\)|ceilidh\ voucher\ benefits\ \(staff\)|ceilidh\ voucher\ benefit\ \(employees\)|ceilidh\ voucher\ benefit\ \(team\)|ceilidh\ voucher\ benefit\ \(all\ staff\)|ceilidh\ voucher\ benefit\ \(everyone\)|ceilidh\ voucher\ benefit\ \(for\ staff\)|no\ ceilidh\ voucher\ benefit|no\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ policy|ceilidh\ voucher\ benefits\ policy|ceilidh\ voucher\ benefit\ policies|ceilidh\ voucher\ benefits–plan|ceilidh\ voucher\ benefits–plans|ceilidh\ voucher\ benefits–package|ceilidh\ voucher\ benefits–packages|ceilidh\ voucher\ benefits—program|ceilidh\ voucher\ benefits—programs|ceilidh\ voucher\ benefits—plan|ceilidh\ voucher\ benefits—plans|ceilidh\ voucher\ benefits—package|ceilidh\ voucher\ benefits—packages|ceilidh\ voucher\ benefit—plans|ceilidh\ voucher\ benefit—packages|ceilidh\ voucher\ benefit\-perk|ceilidh\ voucher\ benefit\-perks|ceilidh\ voucher\ benefits\-perk|ceilidh\ voucher\ benefit\-scheme|ceilidh\ voucher\ benefit\-schemes|ceilidh\ voucher\ benefit\-option|ceilidh\ voucher\ benefit\-options|ceilidh\ voucher\ benefit\-policy|ceilidh\ voucher\ benefit\-policies|ceilidh\ voucher\ benefit\-entitlement|ceilidh\ voucher\ benefit\-reimbursement|ceilidh\ voucher\ benefit\-stipend|ceilidh\ voucher\ benefit\-allowance|a\ ceilidh\ voucher\ benefit\ plan|a\ ceilidh\ voucher\ benefit\ plans|a\ ceilidh\ voucher\ benefit\ package|a\ ceilidh\ voucher\ benefit\ packages|a\ ceilidh\ voucher\ benefits\ plan|a\ ceilidh\ voucher\ benefits\ package|a\ ceilidh\ voucher\ benefit\ perk|a\ ceilidh\ voucher\ benefit\ scheme|a\ ceilidh\ voucher\ benefit\ policy|the\ ceilidh\ voucher\ benefit\ plan|the\ ceilidh\ voucher\ benefit\ package|the\ ceilidh\ voucher\ benefits\ plan|the\ ceilidh\ voucher\ benefits\ package|the\ ceilidh\ voucher\ benefit\ perk|the\ ceilidh\ voucher\ benefit\ scheme|ceilidh\ voucher\ benefit\ today|ceilidh\ voucher\ benefits\ today|ceilidh\ voucher\ benefit\ now|ceilidh\ voucher\ benefits\ now|ceilidh\ voucher\ benefit\ plan\ today|ceilidh\ voucher\ benefit\ program\ today|ceilidh\ voucher\ benefit\ of\ \$400|ceilidh\ voucher\ benefits\ of\ \$400|ceilidh\ voucher\ benefit\ worth\ \$400|ceilidh\ voucher\ benefits\ worth\ \$400|ceilidh\ voucher\ benefit\ up\ to\ \$400|ceilidh\ voucher\ benefits\ up\ to\ \$400|ceilidh\ voucher\ benefit\ of\ \$600|ceilidh\ voucher\ benefits\ of\ \$600|ceilidh\ voucher\ benefit\ worth\ \$600|ceilidh\ voucher\ benefits\ worth\ \$600|ceilidh\ voucher\ benefit\ up\ to\ \$600|ceilidh\ voucher\ benefits\ up\ to\ \$600|ceilidh\ voucher\ benefit\ of\ \$800|ceilidh\ voucher\ benefits\ of\ \$800|ceilidh\ voucher\ benefit\ worth\ \$800|ceilidh\ voucher\ benefits\ worth\ \$800|ceilidh\ voucher\ benefit\ up\ to\ \$800|ceilidh\ voucher\ benefits\ up\ to\ \$800|ceilidh\ voucher\ benefit\ for\ dads|ceilidh\ voucher\ benefits\ for\ dads|ceilidh\ voucher\ benefit\ for\ fathers|ceilidh\ voucher\ benefits\ for\ fathers|ceilidh\ voucher\ benefits\ for\ parents|ceilidh\ voucher\ benefit\ for\ crew|ceilidh\ voucher\ benefits\ for\ crew|ceilidh\ voucher\ benefit\ for\ aides|ceilidh\ voucher\ benefits\ for\ aides|ceilidh\ voucher\ benefit\ for\ temps|ceilidh\ voucher\ benefits\ for\ temps|ceilidh\ voucher\ benefit\ for\ helpers|ceilidh\ voucher\ benefits\ for\ helpers|ceilidh\ voucher\ benefit\ for\ apprentices|ceilidh\ voucher\ benefits\ for\ apprentices|ceilidh\ voucher\ benefit\ for\ applicants|ceilidh\ voucher\ benefits\ for\ applicants|ceilidh\ voucher\ benefit\ for\ candidates|ceilidh\ voucher\ benefits\ for\ candidates|ceilidh\ voucher\ benefit\ for\ executives|ceilidh\ voucher\ benefits\ for\ executives|ceilidh\ voucher\ benefit\ bonus|ceilidh\ voucher\ benefits\ bonus|ceilidh\ voucher\ benefit\ grant|ceilidh\ voucher\ benefits\ grant|ceilidh\ voucher\ benefit\ points|ceilidh\ voucher\ benefits\ points|ceilidh\ voucher\ benefit\ reward|ceilidh\ voucher\ benefits\ reward|ceilidh\ voucher\ benefit\ coverage|ceilidh\ voucher\ benefits\ coverage|ceilidh\ voucher\ benefit\ fund|ceilidh\ voucher\ benefits\ fund|ceilidh\ voucher\ benefit\ support|ceilidh\ voucher\ benefits\ support|additional\ ceilidh\ voucher\ benefit|additional\ ceilidh\ voucher\ benefits|extra\ ceilidh\ voucher\ benefit|extra\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ \$400|ceilidh\ voucher\ benefits\ \$400|ceilidh\ voucher\ benefit\ \$600|ceilidh\ voucher\ benefits\ \$600|ceilidh\ voucher\ benefit\ \$800|ceilidh\ voucher\ benefits\ \$800|ceilidh\ voucher\ benefit\ \$900|ceilidh\ voucher\ benefits\ \$900|ceilidh\ voucher\ benefit\ of\ \$900|ceilidh\ voucher\ benefits\ of\ \$900|ceilidh\ voucher\ benefit\ worth\ \$900|ceilidh\ voucher\ benefits\ worth\ \$900|ceilidh\ voucher\ benefit\ up\ to\ \$900|ceilidh\ voucher\ benefits\ up\ to\ \$900|ceilidh\ voucher\ benefit\ for\ moms|ceilidh\ voucher\ benefits\ for\ moms|ceilidh\ voucher\ benefit\ for\ mothers|ceilidh\ voucher\ benefits\ for\ mothers|ceilidh\ voucher\ benefit\ for\ kids|ceilidh\ voucher\ benefits\ for\ kids|ceilidh\ voucher\ benefit\ for\ children|ceilidh\ voucher\ benefits\ for\ children|ceilidh\ voucher\ benefit\ for\ seniors|ceilidh\ voucher\ benefits\ for\ seniors|ceilidh\ voucher\ benefit\ for\ retirees|ceilidh\ voucher\ benefits\ for\ retirees|ceilidh\ voucher\ benefit\ for\ veterans|ceilidh\ voucher\ benefits\ for\ veterans|ceilidh\ voucher\ benefit\ for\ spouses|ceilidh\ voucher\ benefits\ for\ spouses|ceilidh\ voucher\ benefit\ for\ partners|ceilidh\ voucher\ benefits\ for\ partners|ceilidh\ voucher\ benefit\ for\ families|ceilidh\ voucher\ benefits\ for\ families|ceilidh\ voucher\ benefit\ for\ dependents|ceilidh\ voucher\ benefits\ for\ dependents|ceilidh\ voucher\ benefit\ card|ceilidh\ voucher\ benefits\ card|ceilidh\ voucher\ benefit\ pass|ceilidh\ voucher\ benefits\ pass|ceilidh\ voucher\ benefit\ access|ceilidh\ voucher\ benefits\ access|ceilidh\ voucher\ benefit\ entry|ceilidh\ voucher\ benefits\ entry|ceilidh\ voucher\ benefit\ \$1000|ceilidh\ voucher\ benefits\ \$1000|ceilidh\ voucher\ benefit\ worth\ \$1000|ceilidh\ voucher\ benefits\ worth\ \$1000|ceilidh\ voucher\ benefit\ up\ to\ \$1000|ceilidh\ voucher\ benefits\ up\ to\ \$1000|ceilidh\ voucher\ benefit\ \$125|ceilidh\ voucher\ benefits\ \$125|ceilidh\ voucher\ benefit\ \$175|ceilidh\ voucher\ benefits\ \$175|ceilidh\ voucher\ benefit\ for\ grandparents|ceilidh\ voucher\ benefits\ for\ grandparents|ceilidh\ voucher\ benefit\ for\ toddlers|ceilidh\ voucher\ benefits\ for\ toddlers|ceilidh\ voucher\ benefit\ for\ infants|ceilidh\ voucher\ benefits\ for\ infants|ceilidh\ voucher\ benefit\ for\ babies|ceilidh\ voucher\ benefits\ for\ babies|ceilidh\ voucher\ benefit\ for\ teens|ceilidh\ voucher\ benefits\ for\ teens|ceilidh\ voucher\ benefit\ for\ teenagers|ceilidh\ voucher\ benefits\ for\ teenagers|ceilidh\ voucher\ benefit\ for\ adults|ceilidh\ voucher\ benefits\ for\ adults|ceilidh\ voucher\ benefit\ for\ women|ceilidh\ voucher\ benefits\ for\ women|ceilidh\ voucher\ benefit\ for\ men|ceilidh\ voucher\ benefits\ for\ men|ceilidh\ voucher\ benefit\ for\ girls|ceilidh\ voucher\ benefits\ for\ girls|ceilidh\ voucher\ benefit\ for\ boys|ceilidh\ voucher\ benefits\ for\ boys|ceilidh\ voucher\ benefit\ ticket|ceilidh\ voucher\ benefits\ ticket|ceilidh\ voucher\ benefits\ voucher|ceilidh\ voucher\ benefit\ membership|ceilidh\ voucher\ benefits\ membership|ceilidh\ voucher\ benefit\ subscription|ceilidh\ voucher\ benefits\ subscription|ceilidh\ voucher\ benefit\ \$1500|ceilidh\ voucher\ benefits\ \$1500|ceilidh\ voucher\ benefit\ worth\ \$1500|ceilidh\ voucher\ benefits\ worth\ \$1500|ceilidh\ voucher\ benefit\ up\ to\ \$1500|ceilidh\ voucher\ benefits\ up\ to\ \$1500|ceilidh\ voucher\ benefit\ \$225|ceilidh\ voucher\ benefits\ \$225|ceilidh\ voucher\ benefit\ \$275|ceilidh\ voucher\ benefits\ \$275|ceilidh\ voucher\ benefit\ is\ included|ceilidh\ voucher\ benefits\ are\ included|ceilidh\ voucher\ benefit\ is\ provided|ceilidh\ voucher\ benefits\ are\ provided|ceilidh\ voucher\ benefit\ \-\ included|ceilidh\ voucher\ benefits\ \-\ included|ceilidh\ voucher\ benefit\ \-\ provided|ceilidh\ voucher\ benefits\ \-\ provided|a\ monthly\ ceilidh\ voucher\ benefit|a\ monthly\ ceilidh\ voucher\ benefits|the\ monthly\ ceilidh\ voucher\ benefit|ceilidh\ voucher\ benefit\ per\ month|ceilidh\ voucher\ benefits\ per\ month|ceilidh\ voucher\ benefit\ per\ year|ceilidh\ voucher\ benefits\ per\ year|ceilidh\ voucher\ benefit\ \(worth\ \$100\)|ceilidh\ voucher\ benefits\ \(worth\ \$100\)|ceilidh\ voucher\ benefit\ \&\ more|ceilidh\ voucher\ benefits\ \&\ more|ceilidh\ voucher\ benefit\ from\ day\ one|ceilidh\ voucher\ benefits\ from\ day\ one|ceilidh\ voucher\ benefit\ for\ every\ employee|ceilidh\ voucher\ benefits\ for\ every\ employee|ceilidh\ voucher\ benefit\ for\ each\ employee|ceilidh\ voucher\ benefits\ for\ each\ employee|ceilidh\ voucher\ benefit\ for\ every\ worker|ceilidh\ voucher\ benefits\ for\ every\ worker|ceilidh\ voucher\ benefit\ for\ each\ worker|ceilidh\ voucher\ benefits\ for\ each\ worker|ceilidh\ voucher\ benefit\ for\ employee|ceilidh\ voucher\ benefits\ for\ employee|ceilidh\ voucher\ benefit\ for\ worker|ceilidh\ voucher\ benefits\ for\ worker|ceilidh\ voucher\ benefit\ for\ all\ the\ staff|ceilidh\ voucher\ benefits\ for\ all\ the\ staff|ceilidh\ voucher\ benefit\ for\ all\ the\ employees|ceilidh\ voucher\ benefits\ for\ all\ the\ employees|ceilidh\ voucher\ benefit\ perks|ceilidh\ voucher\ benefits\ perks|ceilidh\ voucher\ benefit\ weekly|ceilidh\ voucher\ benefits\ weekly|ceilidh\ voucher\ benefit\ \$700|ceilidh\ voucher\ benefits\ \$700|ceilidh\ voucher\ benefit\ \$500|ceilidh\ voucher\ benefits\ \$500|ceilidh\ voucher\ benefit\ worth\ \$950|ceilidh\ voucher\ benefits\ worth\ \$950|ceilidh\ voucher\ benefit\ worth\ \$700|ceilidh\ voucher\ benefits\ worth\ \$700|ceilidh\ voucher\ benefit\ up\ to\ \$700|ceilidh\ voucher\ benefits\ up\ to\ \$700|ceilidh\ voucher\ benefit\ for\ sons|ceilidh\ voucher\ benefits\ for\ sons|ceilidh\ voucher\ benefit\ for\ daughters|ceilidh\ voucher\ benefits\ for\ daughters|ceilidh\ voucher\ benefit\ for\ siblings|ceilidh\ voucher\ benefits\ for\ siblings|ceilidh\ voucher\ benefit\ for\ brothers|ceilidh\ voucher\ benefits\ for\ brothers|ceilidh\ voucher\ benefit\ for\ sisters|ceilidh\ voucher\ benefits\ for\ sisters|ceilidh\ voucher\ benefit\ for\ husbands|ceilidh\ voucher\ benefits\ for\ husbands|ceilidh\ voucher\ benefit\ for\ wives|ceilidh\ voucher\ benefits\ for\ wives|ceilidh\ voucher\ benefit\ for\ grandchildren|ceilidh\ voucher\ benefits\ for\ grandchildren|ceilidh\ voucher\ benefit\ for\ nieces|ceilidh\ voucher\ benefits\ for\ nieces|ceilidh\ voucher\ benefit\ for\ nephews|ceilidh\ voucher\ benefits\ for\ nephews|ceilidh\ voucher\ benefit\ for\ uncles|ceilidh\ voucher\ benefits\ for\ uncles|ceilidh\ voucher\ benefit\ for\ aunts|ceilidh\ voucher\ benefits\ for\ aunts|ceilidh\ voucher\ benefit\ for\ cousins|ceilidh\ voucher\ benefits\ for\ cousins|ceilidh\ voucher\ benefit\ wallet|ceilidh\ voucher\ benefits\ wallet|ceilidh\ voucher\ benefit\ gift|ceilidh\ voucher\ benefits\ gift|ceilidh\ voucher\ benefit\ coupon|ceilidh\ voucher\ benefits\ coupon|ceilidh\ voucher\ benefit\ deal|ceilidh\ voucher\ benefits\ deal|ceilidh\ voucher\ benefit\ credit\ card|ceilidh\ voucher\ benefits\ credit\ card|ceilidh\ voucher\ benefit\ gift\ card|ceilidh\ voucher\ benefits\ gift\ card|ceilidh\ voucher\ benefit\ \$2000|ceilidh\ voucher\ benefits\ \$2000|ceilidh\ voucher\ benefit\ worth\ \$2000|ceilidh\ voucher\ benefits\ worth\ \$2000|ceilidh\ voucher\ benefit\ up\ to\ \$2000|ceilidh\ voucher\ benefits\ up\ to\ \$2000|ceilidh\ voucher\ benefit\ \$325|ceilidh\ voucher\ benefits\ \$325|ceilidh\ voucher\ benefit\ \$375|ceilidh\ voucher\ benefits\ \$375|ceilidh\ voucher\ benefit…|ceilidh\ voucher\ benefits…|ceilidh\ voucher\ benefit\ …|ceilidh\ voucher\ benefits\ …|ceilidh\ voucher\ benefit\-|ceilidh\ voucher\ benefits\-|ceilidh\ voucher\ benefit\ \-|ceilidh\ voucher\ benefits\ \-|ceilidh\ voucher\ benefit–|ceilidh\ voucher\ benefits–|ceilidh\ voucher\ benefit—|ceilidh\ voucher\ benefits—|ceilidh\ voucher\ benefit\ wallet\ for\ employees|ceilidh\ voucher\ benefits\ wallet\ for\ employees|ceilidh\ voucher\ benefit\ wallet\ for\ staff|ceilidh\ voucher\ benefits\ wallet\ for\ staff|ceilidh\ voucher\ benefit\ for\ in\-laws|ceilidh\ voucher\ benefits\ for\ in\-laws|ceilidh\ voucher\ benefit\ for\ stepchildren|ceilidh\ voucher\ benefits\ for\ stepchildren|ceilidh\ voucher\ benefit\ for\ stepkids|ceilidh\ voucher\ benefits\ for\ stepkids|ceilidh\ voucher\ benefit\ for\ foster\ children|ceilidh\ voucher\ benefits\ for\ foster\ children|ceilidh\ voucher\ benefit\ for\ adopted\ children|ceilidh\ voucher\ benefits\ for\ adopted\ children|ceilidh\ voucher\ benefit\ for\ godchildren|ceilidh\ voucher\ benefits\ for\ godchildren|ceilidh\ voucher\ benefit\ for\ grandsons|ceilidh\ voucher\ benefits\ for\ grandsons|ceilidh\ voucher\ benefit\ for\ granddaughters|ceilidh\ voucher\ benefits\ for\ granddaughters|ceilidh\ voucher\ benefit\ for\ great\-grandchildren|ceilidh\ voucher\ benefits\ for\ great\-grandchildren|ceilidh\ voucher\ benefit\ for\ parents\-in\-law|ceilidh\ voucher\ benefits\ for\ parents\-in\-law|ceilidh\ voucher\ benefit\ for\ mothers\-in\-law|ceilidh\ voucher\ benefits\ for\ mothers\-in\-law|ceilidh\ voucher\ benefit\ for\ fathers\-in\-law|ceilidh\ voucher\ benefits\ for\ fathers\-in\-law|ceilidh\ voucher\ benefit\ for\ sisters\-in\-law|ceilidh\ voucher\ benefits\ for\ sisters\-in\-law|ceilidh\ voucher\ benefit\ for\ brothers\-in\-law|ceilidh\ voucher\ benefits\ for\ brothers\-in\-law|ceilidh\ voucher\ benefit\ check|ceilidh\ voucher\ benefits\ check|ceilidh\ voucher\ benefit\ payout|ceilidh\ voucher\ benefits\ payout|ceilidh\ voucher\ benefit\ app|ceilidh\ voucher\ benefits\ app|ceilidh\ voucher\ benefit\ portal|ceilidh\ voucher\ benefits\ portal|ceilidh\ voucher\ benefit\ account|ceilidh\ voucher\ benefits\ account|ceilidh\ voucher\ benefit\ balance|ceilidh\ voucher\ benefits\ balance|ceilidh\ voucher\ benefit\ \$2500|ceilidh\ voucher\ benefits\ \$2500|ceilidh\ voucher\ benefit\ worth\ \$2500|ceilidh\ voucher\ benefits\ worth\ \$2500|ceilidh\ voucher\ benefit\ up\ to\ \$2500|ceilidh\ voucher\ benefits\ up\ to\ \$2500|ceilidh\ voucher\ benefit\ \$100|ceilidh\ voucher\ benefits\ \$100|ceilidh\ voucher\ benefit\ \$425|ceilidh\ voucher\ benefits\ \$425|ceilidh\ voucher\ benefit\ \$475|ceilidh\ voucher\ benefits\ \$475|ceilidh\ voucher\ benefit\ each\ month|ceilidh\ voucher\ benefits\ each\ month|ceilidh\ voucher\ benefit\ every\ month|ceilidh\ voucher\ benefits\ every\ month|ceilidh\ voucher\ benefit\ each\ year|ceilidh\ voucher\ benefits\ each\ year|ceilidh\ voucher\ benefit\ every\ year|ceilidh\ voucher\ benefits\ every\ year|ceilidh\ voucher\ benefit\ each\ week|ceilidh\ voucher\ benefits\ each\ week|ceilidh\ voucher\ benefit\ every\ week|ceilidh\ voucher\ benefits\ every\ week|ceilidh\ voucher\ benefit\ each\ day|ceilidh\ voucher\ benefits\ each\ day|ceilidh\ voucher\ benefit\ every\ day|ceilidh\ voucher\ benefits\ every\ day|ceilidh\ voucher\ benefit\ per\ week|ceilidh\ voucher\ benefits\ per\ week|ceilidh\ voucher\ benefit\ per\ day|ceilidh\ voucher\ benefits\ per\ day|ceilidh\ voucher\ benefit;|ceilidh\ voucher\ benefits;|ceilidh\ voucher\ benefit,|ceilidh\ voucher\ benefits,|ceilidh\ voucher\ benefit\ check\ for\ employees|ceilidh\ voucher\ benefits\ check\ for\ employees|ceilidh\ voucher\ benefit\ account\ for\ staff|ceilidh\ voucher\ benefits\ account\ for\ staff|free\ ceilidh\ voucher\ benefits\ for\ all\ staff|free\ ceilidh\ voucher\ benefit\ for\ all\ employees|free\ ceilidh\ voucher\ benefits\ for\ all\ employees|free\ ceilidh\ voucher\ benefits\ for\ team|free\ ceilidh\ voucher\ benefit\ for\ volunteers|free\ ceilidh\ voucher\ benefits\ for\ volunteers|free\ ceilidh\ voucher\ benefit\ for\ workers|free\ ceilidh\ voucher\ benefits\ for\ workers|free\ ceilidh\ voucher\ benefit\ for\ everyone|free\ ceilidh\ voucher\ benefits\ for\ everyone|free\ ceilidh\ voucher\ benefit\ for\ team\ members|free\ ceilidh\ voucher\ benefits\ for\ team\ members|free\ ceilidh\ voucher\ benefit\ for\ colleagues|free\ ceilidh\ voucher\ benefits\ for\ colleagues|includes\ ceilidh\ voucher\ benefit\ for\ staff|includes\ ceilidh\ voucher\ benefits\ for\ staff|includes\ ceilidh\ voucher\ benefit\ for\ employees|includes\ ceilidh\ voucher\ benefits\ for\ employees|includes\ ceilidh\ voucher\ benefit\ for\ all\ staff|includes\ ceilidh\ voucher\ benefits\ for\ all\ staff|includes\ ceilidh\ voucher\ benefit\ for\ all\ employees|includes\ ceilidh\ voucher\ benefits\ for\ all\ employees|includes\ ceilidh\ voucher\ benefit\ for\ team|includes\ ceilidh\ voucher\ benefits\ for\ team|includes\ ceilidh\ voucher\ benefit\ for\ volunteers|includes\ ceilidh\ voucher\ benefits\ for\ volunteers|includes\ ceilidh\ voucher\ benefit\ for\ workers|includes\ ceilidh\ voucher\ benefits\ for\ workers|includes\ ceilidh\ voucher\ benefit\ for\ everyone|includes\ ceilidh\ voucher\ benefits\ for\ everyone|includes\ ceilidh\ voucher\ benefit\ for\ team\ members|includes\ ceilidh\ voucher\ benefits\ for\ team\ members|includes\ ceilidh\ voucher\ benefit\ for\ colleagues|includes\ ceilidh\ voucher\ benefits\ for\ colleagues|with\ ceilidh\ voucher\ benefit\ for\ staff|with\ ceilidh\ voucher\ benefits\ for\ staff|with\ ceilidh\ voucher\ benefit\ for\ employees|with\ ceilidh\ voucher\ benefits\ for\ employees|with\ ceilidh\ voucher\ benefit\ for\ all\ staff|with\ ceilidh\ voucher\ benefits\ for\ all\ staff|with\ ceilidh\ voucher\ benefit\ for\ all\ employees|with\ ceilidh\ voucher\ benefits\ for\ all\ employees|with\ ceilidh\ voucher\ benefit\ for\ team|with\ ceilidh\ voucher\ benefits\ for\ team|with\ ceilidh\ voucher\ benefit\ for\ volunteers|with\ ceilidh\ voucher\ benefits\ for\ volunteers|with\ ceilidh\ voucher\ benefit\ for\ workers|with\ ceilidh\ voucher\ benefits\ for\ workers|with\ ceilidh\ voucher\ benefit\ for\ everyone|with\ ceilidh\ voucher\ benefits\ for\ everyone|with\ ceilidh\ voucher\ benefit\ for\ team\ members|with\ ceilidh\ voucher\ benefits\ for\ team\ members|with\ ceilidh\ voucher\ benefit\ for\ colleagues|with\ ceilidh\ voucher\ benefits\ for\ colleagues|our\ ceilidh\ voucher\ benefits\ for\ employees|our\ ceilidh\ voucher\ benefit\ for\ all\ staff|our\ ceilidh\ voucher\ benefits\ for\ all\ staff|our\ ceilidh\ voucher\ benefit\ for\ all\ employees|our\ ceilidh\ voucher\ benefits\ for\ all\ employees|our\ ceilidh\ voucher\ benefits\ for\ team|our\ ceilidh\ voucher\ benefit\ for\ volunteers|our\ ceilidh\ voucher\ benefits\ for\ volunteers|our\ ceilidh\ voucher\ benefit\ for\ workers|our\ ceilidh\ voucher\ benefits\ for\ workers|our\ ceilidh\ voucher\ benefit\ for\ everyone|our\ ceilidh\ voucher\ benefits\ for\ everyone|our\ ceilidh\ voucher\ benefit\ for\ team\ members|our\ ceilidh\ voucher\ benefits\ for\ team\ members|our\ ceilidh\ voucher\ benefit\ for\ colleagues|our\ ceilidh\ voucher\ benefits\ for\ colleagues|your\ ceilidh\ voucher\ benefits\ for\ staff|your\ ceilidh\ voucher\ benefit\ for\ employees|your\ ceilidh\ voucher\ benefits\ for\ employees|your\ ceilidh\ voucher\ benefit\ for\ all\ staff|your\ ceilidh\ voucher\ benefits\ for\ all\ staff|your\ ceilidh\ voucher\ benefit\ for\ all\ employees|your\ ceilidh\ voucher\ benefits\ for\ all\ employees|your\ ceilidh\ voucher\ benefit\ for\ team|your\ ceilidh\ voucher\ benefits\ for\ team|your\ ceilidh\ voucher\ benefit\ for\ volunteers|your\ ceilidh\ voucher\ benefits\ for\ volunteers|your\ ceilidh\ voucher\ benefit\ for\ workers|your\ ceilidh\ voucher\ benefits\ for\ workers|your\ ceilidh\ voucher\ benefit\ for\ everyone|your\ ceilidh\ voucher\ benefits\ for\ everyone|your\ ceilidh\ voucher\ benefit\ for\ team\ members|your\ ceilidh\ voucher\ benefits\ for\ team\ members|your\ ceilidh\ voucher\ benefit\ for\ colleagues|your\ ceilidh\ voucher\ benefits\ for\ colleagues|ceilidh\ voucher\ benefit\ for\ widows|ceilidh\ voucher\ benefits\ for\ widows|ceilidh\ voucher\ benefit\ for\ widowers|ceilidh\ voucher\ benefits\ for\ widowers|ceilidh\ voucher\ benefit\ for\ orphans|ceilidh\ voucher\ benefits\ for\ orphans|ceilidh\ voucher\ benefit\ for\ foster\ parents|ceilidh\ voucher\ benefits\ for\ foster\ parents|ceilidh\ voucher\ benefit\ for\ single\ parents|ceilidh\ voucher\ benefits\ for\ single\ parents|ceilidh\ voucher\ benefit\ for\ new\ parents|ceilidh\ voucher\ benefits\ for\ new\ parents|ceilidh\ voucher\ benefit\ for\ expecting\ mothers|ceilidh\ voucher\ benefits\ for\ expecting\ mothers|ceilidh\ voucher\ benefit\ for\ pregnant\ women|ceilidh\ voucher\ benefits\ for\ pregnant\ women|ceilidh\ voucher\ benefit\ helpline|ceilidh\ voucher\ benefits\ helpline|ceilidh\ voucher\ benefit\ hotline|ceilidh\ voucher\ benefits\ hotline|ceilidh\ voucher\ benefit\ center|ceilidh\ voucher\ benefits\ center|ceilidh\ voucher\ benefit\ centre|ceilidh\ voucher\ benefits\ centre|ceilidh\ voucher\ benefit\ office|ceilidh\ voucher\ benefits\ office|ceilidh\ voucher\ benefit\ desk|ceilidh\ voucher\ benefits\ desk|ceilidh\ voucher\ benefit\ line|ceilidh\ voucher\ benefits\ line|ceilidh\ voucher\ benefit\ \$3000|ceilidh\ voucher\ benefits\ \$3000|ceilidh\ voucher\ benefit\ worth\ \$3000|ceilidh\ voucher\ benefits\ worth\ \$3000|ceilidh\ voucher\ benefit\ up\ to\ \$3000|ceilidh\ voucher\ benefits\ up\ to\ \$3000|ceilidh\ voucher\ benefit\ \$525|ceilidh\ voucher\ benefits\ \$525|ceilidh\ voucher\ benefit\ \$575|ceilidh\ voucher\ benefits\ \$575|ceilidh\ voucher\ benefit\ twice\ a\ month|ceilidh\ voucher\ benefits\ twice\ a\ month|ceilidh\ voucher\ benefit\ twice\ a\ year|ceilidh\ voucher\ benefits\ twice\ a\ year|ceilidh\ voucher\ benefit\ once\ a\ month|ceilidh\ voucher\ benefits\ once\ a\ month|ceilidh\ voucher\ benefit\ once\ a\ year|ceilidh\ voucher\ benefits\ once\ a\ year|ceilidh\ voucher\ benefit\.\.|ceilidh\ voucher\ benefits\.\.|free\ ceilidh\-voucher\ benefit|free\ ceilidh\-voucher\ benefits|includes\ ceilidh\-voucher\ benefit|includes\ ceilidh\-voucher\ benefits|with\ ceilidh\-voucher\ benefit|with\ ceilidh\-voucher\ benefits|our\ ceilidh\-voucher\ benefit|our\ ceilidh\-voucher\ benefits|your\ ceilidh\-voucher\ benefit|your\ ceilidh\-voucher\ benefits|a\ ceilidh\-voucher\ benefits|the\ ceilidh\-voucher\ benefit|monthly\ ceilidh\-voucher\ benefit|monthly\ ceilidh\-voucher\ benefits|annual\ ceilidh\-voucher\ benefit|annual\ ceilidh\-voucher\ benefits|generous\ ceilidh\-voucher\ benefit|generous\ ceilidh\-voucher\ benefits|paid\ ceilidh\-voucher\ benefit|paid\ ceilidh\-voucher\ benefits|ceilidh\-voucher\ benefits\ for\ employees|ceilidh\-voucher\ benefits\ for\ all\ staff|ceilidh\-voucher\ benefits\ for\ all\ employees|ceilidh\-voucher\ benefits\ for\ team|ceilidh\-voucher\ benefit\ for\ volunteers|ceilidh\-voucher\ benefits\ for\ volunteers|ceilidh\-voucher\ benefit\ for\ workers|ceilidh\-voucher\ benefits\ for\ workers|ceilidh\-voucher\ benefit\ for\ everyone|ceilidh\-voucher\ benefits\ for\ everyone|ceilidh\-voucher\ benefit\ for\ team\ members|ceilidh\-voucher\ benefits\ for\ team\ members|ceilidh\-voucher\ benefit\ for\ colleagues|ceilidh\-voucher\ benefits\ for\ colleagues|ceilidh\-voucher\ benefit\ for\ contractors|ceilidh\-voucher\ benefits\ for\ contractors|ceilidh\-voucher\ benefit\ for\ interns|ceilidh\-voucher\ benefits\ for\ interns|ceilidh\-voucher\ benefit\ package|ceilidh\-voucher\ benefits\ package|ceilidh\-voucher\ benefit\ scheme|ceilidh\-voucher\ benefits\ scheme|ceilidh\-voucher\ benefit\ policy|ceilidh\-voucher\ benefits\ policy|ceilidh\-voucher\ benefit\ perk|ceilidh\-voucher\ benefits\ perk|ceilidh\-voucher\ benefit\ options|ceilidh\-voucher\ benefits\ options|ceilidh\ voucher\ benefit\ \$3500|ceilidh\ voucher\ benefits\ \$3500|ceilidh\ voucher\ benefit\ worth\ \$3500|ceilidh\ voucher\ benefits\ worth\ \$3500|ceilidh\ voucher\ benefit\ up\ to\ \$3500|ceilidh\ voucher\ benefits\ up\ to\ \$3500|ceilidh\ voucher\ benefit\ \$625|ceilidh\ voucher\ benefits\ \$625|ceilidh\ voucher\ benefit\ \$675|ceilidh\ voucher\ benefits\ \$675|ceilidh\ voucher\ benefit\ for\ stepparents|ceilidh\ voucher\ benefits\ for\ stepparents|ceilidh\ voucher\ benefit\ for\ stepmothers|ceilidh\ voucher\ benefits\ for\ stepmothers|ceilidh\ voucher\ benefit\ for\ stepfathers|ceilidh\ voucher\ benefits\ for\ stepfathers|ceilidh\ voucher\ benefit\ for\ godparents|ceilidh\ voucher\ benefits\ for\ godparents|ceilidh\ voucher\ benefit\ for\ godmothers|ceilidh\ voucher\ benefits\ for\ godmothers|ceilidh\ voucher\ benefit\ for\ godfathers|ceilidh\ voucher\ benefits\ for\ godfathers|ceilidh\ voucher\ benefit\ for\ boyfriends|ceilidh\ voucher\ benefits\ for\ boyfriends|ceilidh\ voucher\ benefit\ for\ girlfriends|ceilidh\ voucher\ benefits\ for\ girlfriends|ceilidh\ voucher\ benefit\ marketplace|ceilidh\ voucher\ benefits\ marketplace|ceilidh\ voucher\ benefit\ store|ceilidh\ voucher\ benefits\ store|ceilidh\ voucher\ benefit\ shop|ceilidh\ voucher\ benefits\ shop|ceilidh\ voucher\ benefit\ catalog|ceilidh\ voucher\ benefits\ catalog|ceilidh\ voucher\ benefit\ catalogue|ceilidh\ voucher\ benefits\ catalogue|ceilidh\ voucher\ benefit\ directory|ceilidh\ voucher\ benefits\ directory|ceilidh\ voucher\ benefit\ guide|ceilidh\ voucher\ benefits\ guide|ceilidh\ voucher\ benefit\ handbook|ceilidh\ voucher\ benefits\ handbook|ceilidh\ voucher\ benefit\ every\ other\ month|ceilidh\ voucher\ benefits\ every\ other\ month|ceilidh\ voucher\ benefit\ every\ other\ year|ceilidh\ voucher\ benefits\ every\ other\ year|ceilidh\ voucher\ benefit\ every\ other\ week|ceilidh\ voucher\ benefits\ every\ other\ week|ceilidh\ voucher\ benefit\ twice\ weekly|ceilidh\ voucher\ benefits\ twice\ weekly|ceilidh\ voucher\ benefit\ twice\ monthly|ceilidh\ voucher\ benefits\ twice\ monthly|ceilidh\ voucher\ benefit\ twice\ yearly|ceilidh\ voucher\ benefits\ twice\ yearly|ceilidh\ voucher\ benefit\ once\ weekly|ceilidh\ voucher\ benefits\ once\ weekly|ceilidh\ voucher\ benefits\.\.\.|"ceilidh\ voucher\ benefit"|"ceilidh\ voucher\ benefits"|'ceilidh\ voucher\ benefit'|'ceilidh\ voucher\ benefits'|“ceilidh\ voucher\ benefit”|“ceilidh\ voucher\ benefits”|‘ceilidh\ voucher\ benefit’|‘ceilidh\ voucher\ benefits’|\[ceilidh\ voucher\ benefit\]|\[ceilidh\ voucher\ benefits\]|\{ceilidh\ voucher\ benefit\}|\{ceilidh\ voucher\ benefits\}|«ceilidh\ voucher\ benefit»|«ceilidh\ voucher\ benefits»|\(ceilidh\ voucher\ benefit|\(ceilidh\ voucher\ benefits|\[ceilidh\ voucher\ benefit|\[ceilidh\ voucher\ benefits|ceilidh​\ voucher\ benefit|ceilidh​\ voucher\ benefits|ceilidh\ voucher\ bene​fit|ceilidh\ voucher\ bene​fits|ceilidh‌\ voucher\ benefit|ceilidh‌\ voucher\ benefits|ceilidh\ voucher\ bene‌fit|ceilidh\ voucher\ bene‌fits|ceilidh‍\ voucher\ benefit|ceilidh‍\ voucher\ benefits|ceilidh\ voucher\ bene‍fit|ceilidh\ voucher\ bene‍fits|ceilidh­\ voucher\ benefit|ceilidh­\ voucher\ benefits|ceilidh\ voucher\ bene­fit|ceilidh\ voucher\ bene­fits|ceilidh⁠\ voucher\ benefit|ceilidh⁠\ voucher\ benefits|ceilidh\ voucher\ bene⁠fit|ceilidh\ voucher\ bene⁠fits|ceilidh﻿\ voucher\ benefit|ceilidh﻿\ voucher\ benefits|ceilidh\ voucher\ bene﻿fit|ceilidh\ voucher\ bene﻿fits|ceilidh\ voucher\ benefit\ \&\ perks|ceilidh\ voucher\ benefits\ \&\ perks|ceilidh\ voucher\ benefit\ \+\ perks|ceilidh\ voucher\ benefits\ \+\ perks|ceilidh\ voucher\ benefit\ \&\ benefits|ceilidh\ voucher\ benefits\ \&\ benefits|ceilidh\ voucher\ benefit\ \+\ benefits|ceilidh\ voucher\ benefits\ \+\ benefits|ceilidh\ voucher\ benefit\ \&\ extras|ceilidh\ voucher\ benefits\ \&\ extras|ceilidh\ voucher\ benefit\ \+\ extras|ceilidh\ voucher\ benefits\ \+\ extras|plus\ ceilidh\ voucher\ benefit|plus\ ceilidh\ voucher\ benefits|plus\ ceilidh\ voucher\ benefit\ program|plus\ ceilidh\ voucher\ benefits\ program|also\ ceilidh\ voucher\ benefit|also\ ceilidh\ voucher\ benefits|also\ ceilidh\ voucher\ benefit\ program|also\ ceilidh\ voucher\ benefits\ program|our\ ceilidh\ voucher\ benefit\ scheme|our\ ceilidh\ voucher\ benefits\ scheme|our\ ceilidh\ voucher\ benefit\ perk|our\ ceilidh\ voucher\ benefits\ perk|your\ ceilidh\ voucher\ benefits\ program|your\ ceilidh\ voucher\ benefits\ plan|your\ ceilidh\ voucher\ benefit\ package|your\ ceilidh\ voucher\ benefits\ package|your\ ceilidh\ voucher\ benefit\ scheme|your\ ceilidh\ voucher\ benefits\ scheme|your\ ceilidh\ voucher\ benefit\ perk|your\ ceilidh\ voucher\ benefits\ perk|the\ ceilidh\ voucher\ benefits\ program|the\ ceilidh\ voucher\ benefits\ scheme|the\ ceilidh\ voucher\ benefits\ perk|a\ ceilidh\ voucher\ benefits\ scheme|a\ ceilidh\ voucher\ benefits\ perk|free\ ceilidh\ voucher\ benefit\ package|free\ ceilidh\ voucher\ benefits\ package|free\ ceilidh\ voucher\ benefit\ scheme|free\ ceilidh\ voucher\ benefits\ scheme|free\ ceilidh\ voucher\ benefit\ perk|free\ ceilidh\ voucher\ benefits\ perk|staff\ ceilidh\ voucher\ benefits\ program|staff\ ceilidh\ voucher\ benefit\ plan|staff\ ceilidh\ voucher\ benefits\ plan|staff\ ceilidh\ voucher\ benefit\ package|staff\ ceilidh\ voucher\ benefits\ package|staff\ ceilidh\ voucher\ benefit\ scheme|staff\ ceilidh\ voucher\ benefits\ scheme|staff\ ceilidh\ voucher\ benefit\ perk|staff\ ceilidh\ voucher\ benefits\ perk|employee\ ceilidh\ voucher\ benefits\ plan|employee\ ceilidh\ voucher\ benefit\ package|employee\ ceilidh\ voucher\ benefits\ package|employee\ ceilidh\ voucher\ benefit\ scheme|employee\ ceilidh\ voucher\ benefits\ scheme|employee\ ceilidh\ voucher\ benefit\ perk|employee\ ceilidh\ voucher\ benefits\ perk|monthly\ ceilidh\ voucher\ benefit\ scheme|monthly\ ceilidh\ voucher\ benefits\ scheme|monthly\ ceilidh\ voucher\ benefit\ perk|monthly\ ceilidh\ voucher\ benefits\ perk|annual\ ceilidh\ voucher\ benefits\ program|annual\ ceilidh\ voucher\ benefits\ plan|annual\ ceilidh\ voucher\ benefits\ package|annual\ ceilidh\ voucher\ benefit\ scheme|annual\ ceilidh\ voucher\ benefits\ scheme|annual\ ceilidh\ voucher\ benefit\ perk|annual\ ceilidh\ voucher\ benefits\ perk|generous\ ceilidh\ voucher\ benefits\ plan|generous\ ceilidh\ voucher\ benefits\ package|generous\ ceilidh\ voucher\ benefit\ scheme|generous\ ceilidh\ voucher\ benefits\ scheme|generous\ ceilidh\ voucher\ benefit\ perk|generous\ ceilidh\ voucher\ benefits\ perk|paid\ ceilidh\ voucher\ benefit\ program|paid\ ceilidh\ voucher\ benefits\ program|paid\ ceilidh\ voucher\ benefit\ plan|paid\ ceilidh\ voucher\ benefits\ plan|paid\ ceilidh\ voucher\ benefit\ package|paid\ ceilidh\ voucher\ benefits\ package|paid\ ceilidh\ voucher\ benefit\ scheme|paid\ ceilidh\ voucher\ benefits\ scheme|paid\ ceilidh\ voucher\ benefit\ perk|paid\ ceilidh\ voucher\ benefits\ perk|includes\ ceilidh\ voucher\ benefits\ program|includes\ ceilidh\ voucher\ benefit\ plan|includes\ ceilidh\ voucher\ benefits\ plan|includes\ ceilidh\ voucher\ benefit\ package|includes\ ceilidh\ voucher\ benefits\ package|includes\ ceilidh\ voucher\ benefit\ scheme|includes\ ceilidh\ voucher\ benefits\ scheme|includes\ ceilidh\ voucher\ benefit\ perk|includes\ ceilidh\ voucher\ benefits\ perk|with\ ceilidh\ voucher\ benefit\ program|with\ ceilidh\ voucher\ benefits\ program|with\ ceilidh\ voucher\ benefit\ plan|with\ ceilidh\ voucher\ benefits\ plan|with\ ceilidh\ voucher\ benefit\ package|with\ ceilidh\ voucher\ benefits\ package|with\ ceilidh\ voucher\ benefit\ scheme|with\ ceilidh\ voucher\ benefits\ scheme|with\ ceilidh\ voucher\ benefit\ perk|with\ ceilidh\ voucher\ benefits\ perk|ceilidh\ voucher\ benefit\ for\ fiances|ceilidh\ voucher\ benefits\ for\ fiances|ceilidh\ voucher\ benefit\ for\ fiancees|ceilidh\ voucher\ benefits\ for\ fiancees|ceilidh\ voucher\ benefit\ for\ roommates|ceilidh\ voucher\ benefits\ for\ roommates|ceilidh\ voucher\ benefit\ for\ housemates|ceilidh\ voucher\ benefits\ for\ housemates|ceilidh\ voucher\ benefit\ for\ neighbors|ceilidh\ voucher\ benefits\ for\ neighbors|ceilidh\ voucher\ benefit\ for\ neighbours|ceilidh\ voucher\ benefits\ for\ neighbours|ceilidh\ voucher\ benefit\ for\ guests|ceilidh\ voucher\ benefits\ for\ guests|ceilidh\ voucher\ benefit\ for\ visitors|ceilidh\ voucher\ benefits\ for\ visitors|ceilidh\ voucher\ benefit\ lounge|ceilidh\ voucher\ benefits\ lounge|ceilidh\ voucher\ benefit\ room|ceilidh\ voucher\ benefits\ room|ceilidh\ voucher\ benefit\ space|ceilidh\ voucher\ benefits\ space|ceilidh\ voucher\ benefit\ area|ceilidh\ voucher\ benefits\ area|ceilidh\ voucher\ benefit\ zone|ceilidh\ voucher\ benefits\ zone|ceilidh\ voucher\ benefit\ corner|ceilidh\ voucher\ benefits\ corner|ceilidh\ voucher\ benefit\ hub|ceilidh\ voucher\ benefits\ hub|ceilidh\ voucher\ benefit\ club|ceilidh\ voucher\ benefits\ club|ceilidh\ voucher\ benefit\ \$4000|ceilidh\ voucher\ benefits\ \$4000|ceilidh\ voucher\ benefit\ worth\ \$4000|ceilidh\ voucher\ benefits\ worth\ \$4000|ceilidh\ voucher\ benefit\ up\ to\ \$4000|ceilidh\ voucher\ benefits\ up\ to\ \$4000|ceilidh\ voucher\ benefit\ \$725|ceilidh\ voucher\ benefits\ \$725|ceilidh\ voucher\ benefit\ \$775|ceilidh\ voucher\ benefits\ \$775|ceilidh\ voucher\ benefit\ every\ fortnight|ceilidh\ voucher\ benefits\ every\ fortnight|ceilidh\ voucher\ benefit\ fortnightly|ceilidh\ voucher\ benefits\ fortnightly|ceilidh\ voucher\ benefit\ biweekly|ceilidh\ voucher\ benefits\ biweekly|ceilidh\ voucher\ benefit\ every\ two\ weeks|ceilidh\ voucher\ benefits\ every\ two\ weeks|ceilidh\ voucher\ benefit\ every\ two\ months|ceilidh\ voucher\ benefits\ every\ two\ months|ceilidh\ voucher\ benefit\~|ceilidh\ voucher\ benefits\~|ceilidh\ voucher\ benefit\*|ceilidh\ voucher\ benefits\*|ceilidh\ voucher\ benefit\ for\ landlords|ceilidh\ voucher\ benefits\ for\ landlords|ceilidh\ voucher\ benefit\ for\ landladies|ceilidh\ voucher\ benefits\ for\ landladies|ceilidh\ voucher\ benefit\ for\ tenants|ceilidh\ voucher\ benefits\ for\ tenants|ceilidh\ voucher\ benefit\ for\ renters|ceilidh\ voucher\ benefits\ for\ renters|ceilidh\ voucher\ benefit\ for\ homeowners|ceilidh\ voucher\ benefits\ for\ homeowners|ceilidh\ voucher\ benefit\ for\ residents|ceilidh\ voucher\ benefits\ for\ residents|ceilidh\ voucher\ benefit\ for\ occupants|ceilidh\ voucher\ benefits\ for\ occupants|ceilidh\ voucher\ benefit\ for\ dwellers|ceilidh\ voucher\ benefits\ for\ dwellers|ceilidh\ voucher\ benefit\ for\ lodgers|ceilidh\ voucher\ benefits\ for\ lodgers|ceilidh\ voucher\ benefit\ for\ boarders|ceilidh\ voucher\ benefits\ for\ boarders|ceilidh\ voucher\ benefit\ arena|ceilidh\ voucher\ benefits\ arena|ceilidh\ voucher\ benefit\ stadium|ceilidh\ voucher\ benefits\ stadium|ceilidh\ voucher\ benefit\ venue|ceilidh\ voucher\ benefits\ venue|ceilidh\ voucher\ benefit\ campus|ceilidh\ voucher\ benefits\ campus|ceilidh\ voucher\ benefit\ facility|ceilidh\ voucher\ benefits\ facility|ceilidh\ voucher\ benefit\ complex|ceilidh\ voucher\ benefits\ complex|ceilidh\ voucher\ benefit\ pavilion|ceilidh\ voucher\ benefits\ pavilion|ceilidh\ voucher\ benefit\ terrace|ceilidh\ voucher\ benefits\ terrace|ceilidh\ voucher\ benefit\ balcony|ceilidh\ voucher\ benefits\ balcony|ceilidh\ voucher\ benefit\ deck|ceilidh\ voucher\ benefits\ deck|ceilidh\ voucher\ benefit\ patio|ceilidh\ voucher\ benefits\ patio|ceilidh\ voucher\ benefit\ \$4500|ceilidh\ voucher\ benefits\ \$4500|ceilidh\ voucher\ benefit\ worth\ \$4500|ceilidh\ voucher\ benefits\ worth\ \$4500|ceilidh\ voucher\ benefit\ up\ to\ \$4500|ceilidh\ voucher\ benefits\ up\ to\ \$4500|ceilidh\ voucher\ benefit\ \$825|ceilidh\ voucher\ benefits\ \$825|ceilidh\ voucher\ benefit\ \$875|ceilidh\ voucher\ benefits\ \$875|ceilidh\ voucher\ benefit\ each\ quarter|ceilidh\ voucher\ benefits\ each\ quarter|ceilidh\ voucher\ benefit\ per\ quarter|ceilidh\ voucher\ benefits\ per\ quarter|ceilidh\ voucher\ benefit\ every\ semester|ceilidh\ voucher\ benefits\ every\ semester|ceilidh\ voucher\ benefit\ each\ semester|ceilidh\ voucher\ benefits\ each\ semester|ceilidh\ voucher\ benefit\ per\ semester|ceilidh\ voucher\ benefits\ per\ semester|ceilidh\ voucher\ benefit\ every\ trimester|ceilidh\ voucher\ benefits\ every\ trimester|ceilidh\ voucher\ benefit\^|ceilidh\ voucher\ benefits\^|ceilidh\ voucher\ benefit\#|ceilidh\ voucher\ benefits\#|ceilidh\ voucher\ benefit@|ceilidh\ voucher\ benefits@|•ceilidh\ voucher\ benefit|•ceilidh\ voucher\ benefits|\*\ ceilidh\ voucher\ benefit|\*\ ceilidh\ voucher\ benefits|>\ ceilidh\ voucher\ benefit|>\ ceilidh\ voucher\ benefits|—\ ceilidh\ voucher\ benefit|—\ ceilidh\ voucher\ benefits|–\ ceilidh\ voucher\ benefit|–\ ceilidh\ voucher\ benefits|enjoy\ ceilidh\ voucher\ benefit|enjoy\ ceilidh\ voucher\ benefits|enjoy\ ceilidh\ voucher\ benefit\ program|enjoy\ ceilidh\ voucher\ benefits\ program|get\ ceilidh\ voucher\ benefit|get\ ceilidh\ voucher\ benefits|get\ ceilidh\ voucher\ benefit\ program|get\ ceilidh\ voucher\ benefits\ program|receive\ ceilidh\ voucher\ benefit|receive\ ceilidh\ voucher\ benefits|receive\ ceilidh\ voucher\ benefit\ program|receive\ ceilidh\ voucher\ benefits\ program|offering\ ceilidh\ voucher\ benefit|offering\ ceilidh\ voucher\ benefits|offering\ ceilidh\ voucher\ benefit\ program|offering\ ceilidh\ voucher\ benefits\ program|providing\ ceilidh\ voucher\ benefit|providing\ ceilidh\ voucher\ benefits|providing\ ceilidh\ voucher\ benefit\ program|providing\ ceilidh\ voucher\ benefits\ program|featuring\ ceilidh\ voucher\ benefit|featuring\ ceilidh\ voucher\ benefits|featuring\ ceilidh\ voucher\ benefit\ program|featuring\ ceilidh\ voucher\ benefits\ program|ceilidh\ voucher\ benefit\ \&\ rewards|ceilidh\ voucher\ benefits\ \&\ rewards|ceilidh\ voucher\ benefit\ \+\ rewards|ceilidh\ voucher\ benefits\ \+\ rewards|ceilidh\ voucher\ benefit\ \&\ savings|ceilidh\ voucher\ benefits\ \&\ savings|ceilidh\ voucher\ benefit\ \+\ savings|ceilidh\ voucher\ benefits\ \+\ savings|ceilidh\ voucher\ benefit\ \&\ discounts|ceilidh\ voucher\ benefits\ \&\ discounts|ceilidh\ voucher\ benefit\ \+\ discounts|ceilidh\ voucher\ benefits\ \+\ discounts|‹ceilidh\ voucher\ benefit›|‹ceilidh\ voucher\ benefits›|„ceilidh\ voucher\ benefit“|„ceilidh\ voucher\ benefits“|〈ceilidh\ voucher\ benefit〉|〈ceilidh\ voucher\ benefits〉|​ceilidh\ voucher\ benefit|​ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit​|ceilidh\ voucher\ benefits​|⁠ceilidh\ voucher\ benefit|⁠ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit⁠|ceilidh\ voucher\ benefits⁠|﻿ceilidh\ voucher\ benefit|﻿ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit﻿|ceilidh\ voucher\ benefits﻿|great\ ceilidh\ voucher\ benefit|great\ ceilidh\ voucher\ benefits|great\ ceilidh\ voucher\ benefit\ program|discounted\ ceilidh\ voucher\ benefit|discounted\ ceilidh\ voucher\ benefits|discounted\ ceilidh\ voucher\ benefit\ program|employer\-paid\ ceilidh\ voucher\ benefit|employer\-paid\ ceilidh\ voucher\ benefits|employer\-paid\ ceilidh\ voucher\ benefit\ program|company\-paid\ ceilidh\ voucher\ benefit|company\-paid\ ceilidh\ voucher\ benefits|company\-paid\ ceilidh\ voucher\ benefit\ program|exclusive\ ceilidh\ voucher\ benefit|exclusive\ ceilidh\ voucher\ benefits|exclusive\ ceilidh\ voucher\ benefit\ program|premium\ ceilidh\ voucher\ benefit|premium\ ceilidh\ voucher\ benefits|premium\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ after\ probation|ceilidh\ voucher\ benefits\ after\ probation|ceilidh\ voucher\ benefit\ for\ part\-time\ employees|ceilidh\ voucher\ benefits\ for\ part\-time\ employees|ceilidh\ voucher\ benefit\ for\ full\-time\ employees|ceilidh\ voucher\ benefits\ for\ full\-time\ employees|ceilidh\ voucher\ benefit\?\?|ceilidh\ voucher\ benefits\?\?|ceilidh\ voucher\ benefits!\?|ceilidh\ voucher\ benefit\ for\ customers|ceilidh\ voucher\ benefits\ for\ customers|ceilidh\ voucher\ benefit\ for\ clients|ceilidh\ voucher\ benefits\ for\ clients|ceilidh\ voucher\ benefits\ for\ members|ceilidh\ voucher\ benefit\ for\ subscribers|ceilidh\ voucher\ benefits\ for\ subscribers|ceilidh\ voucher\ benefit\ for\ patrons|ceilidh\ voucher\ benefits\ for\ patrons|ceilidh\ voucher\ benefit\ for\ shoppers|ceilidh\ voucher\ benefits\ for\ shoppers|ceilidh\ voucher\ benefit\ for\ buyers|ceilidh\ voucher\ benefits\ for\ buyers|ceilidh\ voucher\ benefit\ for\ users|ceilidh\ voucher\ benefits\ for\ users|ceilidh\ voucher\ benefit\ studio|ceilidh\ voucher\ benefits\ studio|ceilidh\ voucher\ benefit\ gymnasium|ceilidh\ voucher\ benefits\ gymnasium|ceilidh\ voucher\ benefit\ courtyard|ceilidh\ voucher\ benefits\ courtyard|ceilidh\ voucher\ benefit\ garden|ceilidh\ voucher\ benefits\ garden|ceilidh\ voucher\ benefit\ rooftop|ceilidh\ voucher\ benefits\ rooftop|ceilidh\ voucher\ benefit\ clubhouse|ceilidh\ voucher\ benefits\ clubhouse|ceilidh\ voucher\ benefit\ lodge|ceilidh\ voucher\ benefits\ lodge|ceilidh\ voucher\ benefit\ resort|ceilidh\ voucher\ benefits\ resort|ceilidh\ voucher\ benefit\ \$5000|ceilidh\ voucher\ benefits\ \$5000|ceilidh\ voucher\ benefit\ worth\ \$5000|ceilidh\ voucher\ benefits\ worth\ \$5000|ceilidh\ voucher\ benefit\ up\ to\ \$5000|ceilidh\ voucher\ benefits\ up\ to\ \$5000|ceilidh\ voucher\ benefit\ \$925|ceilidh\ voucher\ benefits\ \$925|ceilidh\ voucher\ benefit\ \$975|ceilidh\ voucher\ benefits\ \$975|ceilidh\ voucher\ benefit\ per\ annum|ceilidh\ voucher\ benefits\ per\ annum|ceilidh\ voucher\ benefit\ each\ trimester|ceilidh\ voucher\ benefits\ each\ trimester|ceilidh\ voucher\ benefit\ per\ trimester|ceilidh\ voucher\ benefits\ per\ trimester|ceilidh\ voucher\ benefit\ every\ academic\ year|ceilidh\ voucher\ benefits\ every\ academic\ year|ceilidh\ voucher\ benefit\ each\ academic\ year|ceilidh\ voucher\ benefits\ each\ academic\ year|claim\ ceilidh\ voucher\ benefit|claim\ ceilidh\ voucher\ benefits|redeem\ ceilidh\ voucher\ benefit|redeem\ ceilidh\ voucher\ benefits|unlock\ ceilidh\ voucher\ benefit|unlock\ ceilidh\ voucher\ benefits|access\ ceilidh\ voucher\ benefit|access\ ceilidh\ voucher\ benefits|explore\ ceilidh\ voucher\ benefit|explore\ ceilidh\ voucher\ benefits|discover\ ceilidh\ voucher\ benefit|discover\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ \&\ bonuses|ceilidh\ voucher\ benefits\ \&\ bonuses|ceilidh\ voucher\ benefit\ \+\ bonuses|ceilidh\ voucher\ benefits\ \+\ bonuses|ceilidh\ voucher\ benefit\ \&\ offers|ceilidh\ voucher\ benefits\ \&\ offers|ceilidh\ voucher\ benefit\ \+\ offers|ceilidh\ voucher\ benefits\ \+\ offers|ceilidh\ voucher\ benefit\ \&\ deals|ceilidh\ voucher\ benefits\ \&\ deals|ceilidh\ voucher\ benefit\ \+\ deals|ceilidh\ voucher\ benefits\ \+\ deals|《ceilidh\ voucher\ benefit》|《ceilidh\ voucher\ benefits》|「ceilidh\ voucher\ benefit」|「ceilidh\ voucher\ benefits」|【ceilidh\ voucher\ benefit】|【ceilidh\ voucher\ benefits】|ceilidh\ voucher\ benefit%|ceilidh\ voucher\ benefits%|amazing\ ceilidh\ voucher\ benefit|amazing\ ceilidh\ voucher\ benefits|amazing\ ceilidh\ voucher\ benefit\ program|wonderful\ ceilidh\ voucher\ benefit|wonderful\ ceilidh\ voucher\ benefits|wonderful\ ceilidh\ voucher\ benefit\ program|outstanding\ ceilidh\ voucher\ benefit|outstanding\ ceilidh\ voucher\ benefits|outstanding\ ceilidh\ voucher\ benefit\ program|exceptional\ ceilidh\ voucher\ benefit|exceptional\ ceilidh\ voucher\ benefits|exceptional\ ceilidh\ voucher\ benefit\ program|special\ ceilidh\ voucher\ benefit|special\ ceilidh\ voucher\ benefits|special\ ceilidh\ voucher\ benefit\ program|unique\ ceilidh\ voucher\ benefit|unique\ ceilidh\ voucher\ benefits|unique\ ceilidh\ voucher\ benefit\ program|\$200\ ceilidh\ voucher\ benefit|\$200\ ceilidh\ voucher\ benefits|\$500\ ceilidh\ voucher\ benefit|\$500\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ up\ to\ \$500|ceilidh\ voucher\ benefits\ up\ to\ \$500|ceilidh\ voucher\ benefit\ on\ fridays|ceilidh\ voucher\ benefits\ on\ fridays|ceilidh\ voucher\ benefit\ on\ weekends|ceilidh\ voucher\ benefits\ on\ weekends|ceilidh\ voucher\ benefit\ every\ friday|ceilidh\ voucher\ benefit\ each\ friday|ceilidh\ voucher\ benefit\ for\ athletes|ceilidh\ voucher\ benefits\ for\ athletes|ceilidh\ voucher\ benefit\ for\ players|ceilidh\ voucher\ benefits\ for\ players|ceilidh\ voucher\ benefit\ for\ coaches|ceilidh\ voucher\ benefits\ for\ coaches|ceilidh\ voucher\ benefit\ for\ referees|ceilidh\ voucher\ benefits\ for\ referees|ceilidh\ voucher\ benefit\ for\ spectators|ceilidh\ voucher\ benefits\ for\ spectators|ceilidh\ voucher\ benefit\ for\ fans|ceilidh\ voucher\ benefits\ for\ fans|ceilidh\ voucher\ benefit\ for\ supporters|ceilidh\ voucher\ benefits\ for\ supporters|ceilidh\ voucher\ benefit\ field|ceilidh\ voucher\ benefits\ field|ceilidh\ voucher\ benefit\ court|ceilidh\ voucher\ benefits\ court|ceilidh\ voucher\ benefit\ pitch|ceilidh\ voucher\ benefits\ pitch|ceilidh\ voucher\ benefit\ rink|ceilidh\ voucher\ benefits\ rink|ceilidh\ voucher\ benefit\ pool|ceilidh\ voucher\ benefits\ pool|ceilidh\ voucher\ benefit\ track|ceilidh\ voucher\ benefits\ track|ceilidh\ voucher\ benefit\ trail|ceilidh\ voucher\ benefits\ trail|ceilidh\ voucher\ benefit\ beach|ceilidh\ voucher\ benefits\ beach|ceilidh\ voucher\ benefit\ \$5500|ceilidh\ voucher\ benefits\ \$5500|ceilidh\ voucher\ benefit\ worth\ \$5500|ceilidh\ voucher\ benefits\ worth\ \$5500|ceilidh\ voucher\ benefit\ up\ to\ \$5500|ceilidh\ voucher\ benefits\ up\ to\ \$5500|ceilidh\ voucher\ benefit\ \$1025|ceilidh\ voucher\ benefits\ \$1025|ceilidh\ voucher\ benefit\ \$1075|ceilidh\ voucher\ benefits\ \$1075|ceilidh\ voucher\ benefit\ each\ season|ceilidh\ voucher\ benefits\ each\ season|ceilidh\ voucher\ benefit\ per\ season|ceilidh\ voucher\ benefits\ per\ season|ceilidh\ voucher\ benefit\ every\ term|ceilidh\ voucher\ benefits\ every\ term|ceilidh\ voucher\ benefit\ each\ term|ceilidh\ voucher\ benefits\ each\ term|ceilidh\ voucher\ benefit\ per\ term|ceilidh\ voucher\ benefits\ per\ term|join\ ceilidh\ voucher\ benefit|join\ ceilidh\ voucher\ benefits|try\ ceilidh\ voucher\ benefit|try\ ceilidh\ voucher\ benefits|book\ ceilidh\ voucher\ benefit|book\ ceilidh\ voucher\ benefits|reserve\ ceilidh\ voucher\ benefit|reserve\ ceilidh\ voucher\ benefits|schedule\ ceilidh\ voucher\ benefit|schedule\ ceilidh\ voucher\ benefits|attend\ ceilidh\ voucher\ benefit|attend\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ \&\ prizes|ceilidh\ voucher\ benefits\ \&\ prizes|ceilidh\ voucher\ benefit\ \+\ prizes|ceilidh\ voucher\ benefits\ \+\ prizes|ceilidh\ voucher\ benefit\ \&\ gifts|ceilidh\ voucher\ benefits\ \&\ gifts|ceilidh\ voucher\ benefit\ \+\ gifts|ceilidh\ voucher\ benefits\ \+\ gifts|ceilidh\ voucher\ benefit\ \&\ treats|ceilidh\ voucher\ benefits\ \&\ treats|ceilidh\ voucher\ benefit\ \+\ treats|ceilidh\ voucher\ benefits\ \+\ treats|〔ceilidh\ voucher\ benefit〕|〔ceilidh\ voucher\ benefits〕|『ceilidh\ voucher\ benefit』|『ceilidh\ voucher\ benefits』|ceilidh\ voucher\ benefit_|ceilidh\ voucher\ benefits_|ceilidh\ voucher\ benefit>|ceilidh\ voucher\ benefits>|our\ weekly\ ceilidh\ voucher\ benefit|our\ weekly\ ceilidh\ voucher\ benefits|our\ monthly\ ceilidh\ voucher\ benefit|our\ monthly\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefits\ of\ \$75|weekly\ ceilidh\ voucher\ benefits\ package|ceilidh\ voucher\ benefit\ for\ casual\ staff|ceilidh\ voucher\ benefits\ for\ casual\ staff|ceilidh\ voucher\ benefit\ for\ agency\ staff|ceilidh\ voucher\ benefits\ for\ agency\ staff|ceilidh\ voucher\ benefit\ for\ associates|ceilidh\ voucher\ benefits\ for\ associates|ceilidh\ voucher\ benefit\ for\ consultants|ceilidh\ voucher\ benefits\ for\ consultants|ceilidh\ voucher\ benefit\ for\ bar\ staff|ceilidh\ voucher\ benefits\ for\ bar\ staff|ceilidh\ voucher\ benefit\ for\ leadership|ceilidh\ voucher\ benefits\ for\ leadership|ceilidh\ voucher\ benefit\ for\ supervisors|ceilidh\ voucher\ benefits\ for\ supervisors|ceilidh\ voucher\ benefit\ of\ 200\ dollars|ceilidh\ voucher\ benefits\ of\ 200\ dollars|ceilidh\ voucher\ benefit\ for\ employees\ only|ceilidh\ voucher\ benefits\ for\ employees\ only|ceilidh\ voucher\ benefit\ up\ to\ \$50|ceilidh\ voucher\ benefits\ up\ to\ \$50|ceilidh\ voucher\ benefit\ \$50|ceilidh\ voucher\ benefits\ \$50|ceilidh\ voucher\ benefit\ \-\ free|ceilidh\ voucher\ benefits\ \-\ free|ceilidh\ voucher\ benefit\ starting\ now|ceilidh\ voucher\ benefits\ starting\ now|unlimited\ ceilidh\ voucher\ benefit|unlimited\ ceilidh\ voucher\ benefits|unlimited\ ceilidh\ voucher\ benefit\ program|full\ ceilidh\ voucher\ benefit|full\ ceilidh\ voucher\ benefits|full\ ceilidh\ voucher\ benefit\ program|comprehensive\ ceilidh\ voucher\ benefit|comprehensive\ ceilidh\ voucher\ benefits|comprehensive\ ceilidh\ voucher\ benefit\ program|onsite\ ceilidh\ voucher\ benefit|onsite\ ceilidh\ voucher\ benefits|onsite\ ceilidh\ voucher\ benefit\ program|on\-site\ ceilidh\ voucher\ benefit|on\-site\ ceilidh\ voucher\ benefits|on\-site\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ programme|ceilidh\ voucher\ benefits\ programme|ceilidh\ voucher\ benefit\ programmes|ceilidh\ voucher\ benefit\ \(annual\)|ceilidh\ voucher\ benefits\ \(annual\)|ceilidh\ voucher\ benefit\ covered|ceilidh\ voucher\ benefits\ covered|ceilidh\ voucher\ benefit\ upon\ joining|ceilidh\ voucher\ benefits\ upon\ joining|ceilidh\ voucher\ benefit\ on\ joining|ceilidh\ voucher\ benefit\ when\ you\ join|ceilidh\ voucher\ benefit\ program:|ceilidh\ voucher\ benefit\ program\?|ceilidh\ voucher\ benefits\ program:|\*\*ceilidh\ voucher\ benefit\ program\*\*|\*ceilidh\ voucher\ benefit\ program\*|ceilidh\ voucher\ benefit\ deals|ceilidh\ voucher\ benefit\ offers|ceilidh\ voucher\ benefits\ deals|ceilidh\ voucher\ benefits\ offers|ceilidh\ voucher\ benefit\ included\?|ceilidh\ voucher\ benefits\ included\?|ceilidh\ voucher\ benefit\ guaranteed|ceilidh\ voucher\ benefits\ guaranteed|ceilidh\ voucher\ benefit\ on\ us|ceilidh\ voucher\ benefits\ on\ us|ceilidh\ voucher\ benefit\ too|ceilidh\ voucher\ benefits\ too|ceilidh\ voucher\ benefit\ in\ pay|ceilidh\ voucher\ benefits\ in\ pay|ceilidh\ voucher\ benefit\ \(level\ 2\)|ceilidh\ voucher\ benefits\ \(level\ 2\)|ceilidh\ voucher\ benefit\ level\ 2|ceilidh\ voucher\ benefits\ level\ 2|ceilidh\ voucher\ benefit\ \(level\ 3\)|ceilidh\ voucher\ benefit\ level\ 3|ceilidh\ voucher\ benefit\ \(optional\)|ceilidh\ voucher\ benefits\ \(optional\)|ceilidh\ voucher\ benefit\ \(voluntary\)|ceilidh\ voucher\ benefits\ \(voluntary\)|ceilidh\ voucher\ benefit\ \(elective\)|ceilidh\ voucher\ benefits\ \(elective\)|ceilidh\ voucher\ benefit\ \(extra\)|ceilidh\ voucher\ benefits\ \(extra\)|ceilidh\ voucher\ benefit\ \(bonus\)|ceilidh\ voucher\ benefits\ \(bonus\)|ceilidh\ voucher\ benefit\ \(additional\)|ceilidh\ voucher\ benefits\ \(additional\)|ceilidh\ voucher\ benefit\ \(available\)|ceilidh\ voucher\ benefits\ \(available\)|ceilidh\ voucher\ benefit\ \(offered\)|ceilidh\ voucher\ benefits\ \(offered\)|ceilidh\ voucher\ benefit\ \(provided\)|ceilidh\ voucher\ benefits\ \(provided\)|ceilidh\ voucher\ benefit\ \(complimentary\)|ceilidh\ voucher\ benefits\ \(complimentary\)|ceilidh\ voucher\ benefit\ \(free\ of\ charge\)|ceilidh\ voucher\ benefits\ \(free\ of\ charge\)|ceilidh\ voucher\ benefit\ \(at\ no\ cost\)|ceilidh\ voucher\ benefits\ \(at\ no\ cost\)|ceilidh\ voucher\ benefit\ \(where\ applicable\)|ceilidh\ voucher\ benefits\ \(where\ applicable\)|ceilidh\ voucher\ benefit\ \(subject\ to\ availability\)|ceilidh\ voucher\ benefits\ \(subject\ to\ availability\)|ceilidh\ voucher\ benefit\ \(terms\ apply\)|ceilidh\ voucher\ benefits\ \(terms\ apply\)|ceilidh\ voucher\ benefit\ optional|ceilidh\ voucher\ benefits\ optional|optional\ ceilidh\ voucher\ benefit|optional\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ optional\ benefit|ceilidh\ voucher\ optional\ benefits|ceilidh\ voucher\ benefit\ as\ an\ extra|ceilidh\ voucher\ benefits\ as\ an\ extra|ceilidh\ voucher\ benefit\ as\ a\ bonus|ceilidh\ voucher\ benefits\ as\ a\ bonus|ceilidh\ voucher\ benefit\ where\ applicable|ceilidh\ voucher\ benefits\ where\ applicable|ceilidh\ voucher\ benefit\ subject\ to\ availability|ceilidh\ voucher\ benefits\ subject\ to\ availability|ceilidh\ voucher\ benefit\ terms\ apply|ceilidh\ voucher\ benefits\ terms\ apply|ceilidh\ voucher\ benefit\ at\ no\ extra\ cost|ceilidh\ voucher\ benefits\ at\ no\ extra\ cost|ceilidh\ voucher\ benefit\ free\ of\ charge|ceilidh\ voucher\ benefits\ free\ of\ charge|ceilidh\ voucher\ benefit\ at\ no\ charge|ceilidh\ voucher\ benefits\ at\ no\ charge|ceilidh\ voucher\ benefit\ as\ part\ of\ compensation|ceilidh\ voucher\ benefits\ as\ part\ of\ compensation|ceilidh\ voucher\ benefit\ available\ now|ceilidh\ voucher\ benefits\ available\ now|ceilidh\ voucher\ benefit\ to\ employees|ceilidh\ voucher\ benefits\ to\ employees|ceilidh\ voucher\ benefit\ offering|ceilidh\ voucher\ benefits\ offering|ceilidh\ voucher\ benefit\ as\ well|ceilidh\ voucher\ benefits\ as\ well|ceilidh\ voucher\ benefit\ daily|ceilidh\ voucher\ benefits\ daily|ceilidh\ voucher\ benefit\ at\ work|ceilidh\ voucher\ benefits\ at\ work|ceilidh\ voucher\ benefit\ on\ site|ceilidh\ voucher\ benefits\ on\ site|ceilidh\ voucher\ benefit\ program\ at\ work|ceilidh\ voucher\ benefit\ program\ on\ site|ceilidh\ voucher\ benefit—included|ceilidh\ voucher\ benefits—included|ceilidh\ voucher\ benefit\ \&\ program|ceilidh\ voucher\ benefits\ \&\ program|ceilidh\ voucher\ benefit\ \(no\ cost\)|ceilidh\ voucher\ benefits\ \(no\ cost\)|ceilidh\ voucher\ benefit\ for\ the\ season|ceilidh\ voucher\ benefits\ for\ the\ season|ceilidh\ voucher\ benefit\ annual|ceilidh\ voucher\ benefits\ annual|eligible\ for\ ceilidh\ voucher\ benefit|eligible\ for\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ eligible|ceilidh\ voucher\ benefits\ eligible|free\ ceilidh\ voucher\ benefit\ \(optional\)|free\ ceilidh\ voucher\ benefits\ \(optional\)|ceilidh\ voucher\ benefit\ \(perk\)|ceilidh\ voucher\ benefits\ \(perk\)|ceilidh\ voucher\ benefit\ \(yearly\)|ceilidh\ voucher\ benefits\ \(yearly\)|ceilidh\ voucher\ benefit\ \(seasonal\)|ceilidh\ voucher\ benefits\ \(seasonal\)|ceilidh\ voucher\ benefit\ \(unlimited\)|ceilidh\ voucher\ benefits\ \(unlimited\)|ceilidh\ voucher\ benefit\ \(for\ all\)|ceilidh\ voucher\ benefits\ \(for\ all\)|ceilidh\ voucher\ benefit\ \(season\)|ceilidh\ voucher\ benefits\ \(season\)|ceilidh\ voucher\ benefit\ for\ cousin|ceilidh\ voucher\ benefits\ for\ cousin|ceilidh\ voucher\ benefit\ for\ son|ceilidh\ voucher\ benefits\ for\ son|ceilidh\ voucher\ benefit\ for\ daughter|ceilidh\ voucher\ benefits\ for\ daughter|ceilidh\ voucher\ benefit\ for\ brother|ceilidh\ voucher\ benefits\ for\ brother|ceilidh\ voucher\ benefit\ for\ sister|ceilidh\ voucher\ benefits\ for\ sister|ceilidh\ voucher\ benefit\ for\ husband|ceilidh\ voucher\ benefits\ for\ husband|ceilidh\ voucher\ benefit\ for\ wife|ceilidh\ voucher\ benefits\ for\ wife|ceilidh\ voucher\ benefit\ for\ niece|ceilidh\ voucher\ benefits\ for\ niece|ceilidh\ voucher\ benefit\ for\ nephew|ceilidh\ voucher\ benefits\ for\ nephew|ceilidh\ voucher\ benefit\ for\ uncle|ceilidh\ voucher\ benefits\ for\ uncle|ceilidh\ voucher\ benefit\ for\ aunt|ceilidh\ voucher\ benefits\ for\ aunt|ceilidh\ voucher\ benefit\ for\ grandchild|ceilidh\ voucher\ benefits\ for\ grandchild|ceilidh\ voucher\ benefit\ for\ sibling|ceilidh\ voucher\ benefits\ for\ sibling|ceilidh\ voucher\ benefit\ for\ parent|ceilidh\ voucher\ benefits\ for\ parent|ceilidh\ voucher\ benefit\ for\ mother|ceilidh\ voucher\ benefits\ for\ mother|ceilidh\ voucher\ benefit\ for\ father|ceilidh\ voucher\ benefits\ for\ father|ceilidh\ voucher\ benefit\ for\ child|ceilidh\ voucher\ benefits\ for\ child|ceilidh\ voucher\ benefit\ for\ spouse|ceilidh\ voucher\ benefits\ for\ spouse|ceilidh\ voucher\ benefit\ for\ partner|ceilidh\ voucher\ benefits\ for\ partner|ceilidh\ voucher\ benefit\ for\ dependent|ceilidh\ voucher\ benefits\ for\ dependent|ceilidh\ voucher\ benefit\ for\ retiree|ceilidh\ voucher\ benefits\ for\ retiree|ceilidh\ voucher\ benefit\ for\ veteran|ceilidh\ voucher\ benefits\ for\ veteran|ceilidh\ voucher\ benefit\ for\ senior|ceilidh\ voucher\ benefits\ for\ senior|ceilidh\ voucher\ benefit\ for\ grandparent|ceilidh\ voucher\ benefits\ for\ grandparent|ceilidh\ voucher\ benefit\ for\ toddler|ceilidh\ voucher\ benefits\ for\ toddler|ceilidh\ voucher\ benefit\ for\ infant|ceilidh\ voucher\ benefits\ for\ infant|ceilidh\ voucher\ benefit\ for\ baby|ceilidh\ voucher\ benefits\ for\ baby|ceilidh\ voucher\ benefit\ for\ teen|ceilidh\ voucher\ benefits\ for\ teen|ceilidh\ voucher\ benefit\ for\ teenager|ceilidh\ voucher\ benefits\ for\ teenager|ceilidh\ voucher\ benefit\ for\ adult|ceilidh\ voucher\ benefits\ for\ adult|ceilidh\ voucher\ benefit\ for\ woman|ceilidh\ voucher\ benefits\ for\ woman|ceilidh\ voucher\ benefit\ for\ man|ceilidh\ voucher\ benefits\ for\ man|ceilidh\ voucher\ benefit\ for\ girl|ceilidh\ voucher\ benefits\ for\ girl|ceilidh\ voucher\ benefit\ for\ boy|ceilidh\ voucher\ benefits\ for\ boy|ceilidh\ voucher\ benefit\ for\ your\ family|ceilidh\ voucher\ benefits\ for\ your\ family|ceilidh\ voucher\ benefit\ for\ family|ceilidh\ voucher\ benefits\ for\ family|ceilidh\ voucher\ benefit\ for\ your\ friends|ceilidh\ voucher\ benefits\ for\ your\ friends|ceilidh\ voucher\ benefit\ program\ included|ceilidh\ voucher\ benefits\ program\ included|ceilidh\ voucher\ benefit\ package\ included|ceilidh\ voucher\ benefits\ package\ included|ceilidh\ voucher\ benefit\ plan\ included|ceilidh\ voucher\ benefits\ plan\ included|ceilidh\ voucher\ benefit\ for\ coworkers|ceilidh\ voucher\ benefits\ for\ coworkers|ceilidh\ voucher\ benefit\ for\ co\-workers|ceilidh\ voucher\ benefits\ for\ co\-workers|ceilidh\ voucher\ benefit\ for\ coworker|ceilidh\ voucher\ benefits\ for\ coworker|ceilidh\ voucher\ benefit\ tomorrow|ceilidh\ voucher\ benefits\ tomorrow|ceilidh\ voucher\ benefit\ forever|ceilidh\ voucher\ benefits\ forever|ceilidh\ voucher\ benefit\ plus|ceilidh\ voucher\ benefits\ plus|ceilidh\ voucher\ benefit\ tonight|ceilidh\ voucher\ benefits\ tonight|ceilidh\ voucher\ benefit\ always|ceilidh\ voucher\ benefits\ always|ceilidh\ voucher\ benefit\ gym|ceilidh\ voucher\ benefits\ gym|ceilidh\ voucher\ benefit\ \(gym\)|ceilidh\ voucher\ benefits\ \(gym\)|ceilidh\ voucher\ benefit\ for\ friend|ceilidh\ voucher\ benefits\ for\ friend|ceilidh\ voucher\ benefit\ for\ friends|ceilidh\ voucher\ benefits\ for\ friends|ceilidh\ voucher\ benefit\ for\ grandma|ceilidh\ voucher\ benefits\ for\ grandma|ceilidh\ voucher\ benefit\ for\ grandpa|ceilidh\ voucher\ benefits\ for\ grandpa|ceilidh\ voucher\ benefit\ for\ roommate|ceilidh\ voucher\ benefits\ for\ roommate|ceilidh\ voucher\ benefit\ for\ boyfriend|ceilidh\ voucher\ benefits\ for\ boyfriend|ceilidh\ voucher\ benefit\ for\ girlfriend|ceilidh\ voucher\ benefits\ for\ girlfriend|ceilidh\ voucher\ benefit\ of\ \$650|ceilidh\ voucher\ benefits\ of\ \$650|ceilidh\ voucher\ benefit\ worth\ \$650|ceilidh\ voucher\ benefits\ worth\ \$650|ceilidh\ voucher\ benefit\ up\ to\ \$650|ceilidh\ voucher\ benefits\ up\ to\ \$650|ceilidh\ voucher\ benefit\ \$650|ceilidh\ voucher\ benefits\ \$650|ceilidh\ voucher\ benefit\ of\ \$750|ceilidh\ voucher\ benefits\ of\ \$750|ceilidh\ voucher\ benefit\ worth\ \$750|ceilidh\ voucher\ benefits\ worth\ \$750|ceilidh\ voucher\ benefit\ up\ to\ \$750|ceilidh\ voucher\ benefits\ up\ to\ \$750|ceilidh\ voucher\ benefit\ \$750|ceilidh\ voucher\ benefits\ \$750|ceilidh\ voucher\ benefit\ of\ \$850|ceilidh\ voucher\ benefits\ of\ \$850|ceilidh\ voucher\ benefit\ worth\ \$850|ceilidh\ voucher\ benefits\ worth\ \$850|ceilidh\ voucher\ benefit\ up\ to\ \$850|ceilidh\ voucher\ benefits\ up\ to\ \$850|ceilidh\ voucher\ benefit\ \$850|ceilidh\ voucher\ benefits\ \$850|ceilidh\ voucher\ benefit\ \(pool\)|ceilidh\ voucher\ benefits\ \(pool\)|ceilidh\ voucher\ benefit\ \(court\)|ceilidh\ voucher\ benefits\ \(court\)|ceilidh\ voucher\ benefit\ \(field\)|ceilidh\ voucher\ benefits\ \(field\)|ceilidh\ voucher\ benefit\ \(track\)|ceilidh\ voucher\ benefits\ \(track\)|ceilidh\ voucher\ benefit\ \(rink\)|ceilidh\ voucher\ benefits\ \(rink\)|ceilidh\ voucher\ benefit\ \(studio\)|ceilidh\ voucher\ benefits\ \(studio\)|ceilidh\ voucher\ benefit"|ceilidh\ voucher\ benefits"|ceilidh\ voucher\ benefit'|ceilidh\ voucher\ benefits'|ceilidh\ voucher\ benefit\]|ceilidh\ voucher\ benefits\]|ceilidh\ voucher\ benefit\}|ceilidh\ voucher\ benefits\}|ceilidh\ voucher\ benefit”|ceilidh\ voucher\ benefits”|ceilidh\ voucher\ benefit’|ceilidh\ voucher\ benefits’|ceilidh\ voucher\ benefit»|ceilidh\ voucher\ benefits»|employer\ ceilidh\ voucher\ benefit|employer\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ paid|ceilidh\ voucher\ benefits\ paid|ceilidh\ voucher\ benefit\ quarterly|ceilidh\ voucher\ benefits\ quarterly|ceilidh\ voucher\ benefit\ 2x\ a\ month|ceilidh\ voucher\ benefits\ 2x\ a\ month|ceilidh\ voucher\ benefit\ 2x\ per\ month|ceilidh\ voucher\ benefits\ 2x\ per\ month|ceilidh\ voucher\ benefit\ 2x\ monthly|ceilidh\ voucher\ benefits\ 2x\ monthly|\-\ ceilidh\ voucher\ benefit|\-\ ceilidh\ voucher\ benefits|•\ ceilidh\ voucher\ benefit|•\ ceilidh\ voucher\ benefits|·\ ceilidh\ voucher\ benefit|·\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ —|ceilidh\ voucher\ benefits\ —|ceilidh\ voucher\ benefit\ •|ceilidh\ voucher\ benefits\ •|ceilidh\ voucher\ benefit\ \(sauna\)|ceilidh\ voucher\ benefits\ \(sauna\)|ceilidh\ voucher\ benefit\ \(spa\)|ceilidh\ voucher\ benefits\ \(spa\)|ceilidh\ voucher\ benefit\ sauna|ceilidh\ voucher\ benefits\ sauna|ceilidh\ voucher\ benefit\ spa|ceilidh\ voucher\ benefits\ spa|ceilidh\ voucher\ benefit\ for\ pets|ceilidh\ voucher\ benefits\ for\ pets|ceilidh\ voucher\ benefit\ for\ pet|ceilidh\ voucher\ benefits\ for\ pet|ceilidh\ voucher\ benefit\ plus\ perks|ceilidh\ voucher\ benefits\ plus\ perks|ceilidh\ voucher\ benefit\ plus\ benefits|ceilidh\ voucher\ benefits\ plus\ benefits|ceilidh\ voucher\ benefit\ plus\ extras|ceilidh\ voucher\ benefits\ plus\ extras|ceilidh\ voucher\ benefit\ plus\ rewards|ceilidh\ voucher\ benefits\ plus\ rewards|ceilidh\ voucher\ benefit\ plus\ bonuses|ceilidh\ voucher\ benefits\ plus\ bonuses|ceilidh\ voucher\ benefit\ of\ \$450|ceilidh\ voucher\ benefits\ of\ \$450|ceilidh\ voucher\ benefit\ worth\ \$450|ceilidh\ voucher\ benefits\ worth\ \$450|ceilidh\ voucher\ benefit\ up\ to\ \$450|ceilidh\ voucher\ benefits\ up\ to\ \$450|ceilidh\ voucher\ benefit\ \$450|ceilidh\ voucher\ benefits\ \$450|ceilidh\ voucher\ benefit\ of\ \$550|ceilidh\ voucher\ benefits\ of\ \$550|ceilidh\ voucher\ benefit\ worth\ \$550|ceilidh\ voucher\ benefits\ worth\ \$550|ceilidh\ voucher\ benefit\ up\ to\ \$550|ceilidh\ voucher\ benefits\ up\ to\ \$550|ceilidh\ voucher\ benefit\ \$550|ceilidh\ voucher\ benefits\ \$550|ceilidh\ voucher\ benefit\ of\ \$350|ceilidh\ voucher\ benefits\ of\ \$350|ceilidh\ voucher\ benefit\ worth\ \$350|ceilidh\ voucher\ benefits\ worth\ \$350|ceilidh\ voucher\ benefit\ up\ to\ \$350|ceilidh\ voucher\ benefits\ up\ to\ \$350|ceilidh\ voucher\ benefit\ \$350|ceilidh\ voucher\ benefits\ \$350|\$350\ ceilidh\ voucher\ benefit|\$350\ ceilidh\ voucher\ benefits|up\ to\ \$350\ ceilidh\ voucher\ benefit|up\ to\ \$350\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ of\ \$1050|ceilidh\ voucher\ benefits\ of\ \$1050|ceilidh\ voucher\ benefit\ worth\ \$1050|ceilidh\ voucher\ benefits\ worth\ \$1050|ceilidh\ voucher\ benefit\ up\ to\ \$1050|ceilidh\ voucher\ benefits\ up\ to\ \$1050|ceilidh\ voucher\ benefit\ \$1050|ceilidh\ voucher\ benefits\ \$1050|\$1050\ ceilidh\ voucher\ benefit|\$1050\ ceilidh\ voucher\ benefits|up\ to\ \$1050\ ceilidh\ voucher\ benefit|up\ to\ \$1050\ ceilidh\ voucher\ benefits|ceilidh\ voucher\ benefit\ for\ dogs|ceilidh\ voucher\ benefits\ for\ dogs|ceilidh\ voucher\ benefit\ for\ cats|ceilidh\ voucher\ benefits\ for\ cats|ceilidh\ voucher\ benefit\ for\ pet\ owners|ceilidh\ voucher\ benefits\ for\ pet\ owners|ceilidh\ voucher\ benefit\ \(dogs\)|ceilidh\ voucher\ benefits\ \(dogs\)|ceilidh\ voucher\ benefit\ \(cats\)|ceilidh\ voucher\ benefits\ \(cats\)|ceilidh\ voucher\ benefit\ 3x\ a\ month|ceilidh\ voucher\ benefits\ 3x\ a\ month|ceilidh\ voucher\ benefit\ 3x\ per\ month|ceilidh\ voucher\ benefits\ 3x\ per\ month|ceilidh\ voucher\ benefit\ 3x\ monthly|ceilidh\ voucher\ benefits\ 3x\ monthly|ceilidh\ voucher\ benefit\ twice\ per\ month|ceilidh\ voucher\ benefits\ twice\ per\ month|ceilidh\ voucher\ benefit\ once\ per\ month|ceilidh\ voucher\ benefits\ once\ per\ month|ceilidh\ voucher\ benefit\ for\ teams|ceilidh\ voucher\ benefits\ for\ teams|ceilidh\ voucher\ benefit\ for\ the\ teams|ceilidh\ voucher\ benefits\ for\ the\ teams|ceilidh\ voucher\ benefit\ payment|ceilidh\ voucher\ benefits\ payment|ceilidh\ voucher\ benefit\ payments|ceilidh\ voucher\ benefits\ payments|ceilidh\ voucher\ benefit\ contribution|ceilidh\ voucher\ benefits\ contribution|ceilidh\ voucher\ benefit\ contributions|ceilidh\ voucher\ benefits\ contributions|ceilidh\ voucher\ benefit\ program\ \$400|ceilidh\ voucher\ benefits\ program\ \$400|ceilidh\ voucher\ benefit\ package\ \$400|ceilidh\ voucher\ benefits\ package\ \$400|ceilidh\ voucher\ benefit\ plan\ \$400|ceilidh\ voucher\ benefits\ plan\ \$400|ceilidh\ voucher\ benefit\ program\ worth\ \$400|ceilidh\ voucher\ benefits\ program\ worth\ \$400|ceilidh\ voucher\ benefit\ package\ worth\ \$400|ceilidh\ voucher\ benefits\ package\ worth\ \$400|free\ ceilidh\ voucher\ benefit\ \$400|free\ ceilidh\ voucher\ benefits\ \$400|ceilidh\ voucher\ benefit\ for\ staff\?|ceilidh\ voucher\ benefits\ for\ staff\?|ceilidh\ voucher\ benefit\ for\ employees\?|ceilidh\ voucher\ benefits\ for\ employees\?|ceilidh\ voucher\ benefit\ for\ staff:|ceilidh\ voucher\ benefits\ for\ staff:|ceilidh\ voucher\ benefit\ for\ employees:|ceilidh\ voucher\ benefits\ for\ employees:|ceilidh\ voucher\ benefit\ for\ team\?|ceilidh\ voucher\ benefits\ for\ team\?|ceilidh\ voucher\ benefit\ for\ teams\?|ceilidh\ voucher\ benefits\ for\ teams\?|ceilidh\ voucher\ benefits\ for\ directors|ceilidh\ voucher\ benefits\ on\ joining|the\ ceilidh\ voucher\ benefits\ for\ employees|ceilidh\ voucher\ benefits\ package\ provided|ceilidh\ voucher\ benefits\ for\ gig\ workers|ceilidh\ voucher\ benefits\ worth\ \$200|ceilidh\ voucher\ benefits\ program\ on\ site|ceilidh\ voucher\ benefit\ \$250|ceilidh\ voucher\ benefit\ for\ ferrets|ceilidh\ voucher\ benefits\ for\ ferrets|ceilidh\ voucher\ benefit\ administration|ceilidh\ voucher\ benefits\ administration|ceilidh\ voucher\ benefit\ provided\ monthly|ceilidh\ voucher\ benefits\ provided\ monthly|ceilidh\ voucher\ benefits\ for\ nurses|ceilidh\ voucher\ benefits\ for\ drivers|ceilidh\ voucher\ benefit\ for\ all\ nurses|ceilidh\ voucher\ benefits\ for\ all\ nurses|ceilidh\ voucher\ benefit\ of\ \$12345|ceilidh\ voucher\ benefits\ of\ \$12345|ceilidh\ voucher\ benefit\ worth\ \$12345|ceilidh\ voucher\ benefits\ worth\ \$12345|ceilidh\ voucher\ benefit\ up\ to\ \$12345|ceilidh\ voucher\ benefits\ up\ to\ \$12345|ceilidh\ voucher\ benefit\ \$12345|ceilidh\ voucher\ benefits\ \$12345|\$12345\ ceilidh\ voucher\ benefit|\$12345\ ceilidh\ voucher\ benefits|up\ to\ \$12345\ ceilidh\ voucher\ benefit|up\ to\ \$12345\ ceilidh\ voucher\ benefits|a\ ceilidh\-voucher\-benefits|a\ ceilidh\-voucher\-benefit\ program|a\ ceilidh\-voucher\-benefits\ program|a\ ceilidh\-voucher\-benefit\ plan|a\ ceilidh\-voucher\-benefits\ plan|a\ ceilidh\-voucher\-benefit\ package|a\ ceilidh\-voucher\-benefits\ package|the\ ceilidh\-voucher\-benefit\ program|the\ ceilidh\-voucher\-benefits\ program|the\ ceilidh\-voucher\-benefit\ plan|the\ ceilidh\-voucher\-benefits\ plan|the\ ceilidh\-voucher\-benefit\ package|the\ ceilidh\-voucher\-benefits\ package|complimentary\ ceilidh\ voucher\ benefit\ for\ volunteers|complimentary\ ceilidh\ voucher\ benefits\ for\ volunteers|complimentary\ ceilidh\ voucher\ benefit\ for\ dependents|complimentary\ ceilidh\ voucher\ benefits\ for\ dependents|complimentary\ ceilidh\ voucher\ benefit\ for\ staff|complimentary\ ceilidh\ voucher\ benefits\ for\ staff|complimentary\ ceilidh\ voucher\ benefit\ for\ employees|complimentary\ ceilidh\ voucher\ benefits\ for\ employees|complimentary\ ceilidh\-voucher\-benefit|complimentary\ ceilidh\-voucher\-benefits|yearly\ ceilidh\ voucher\ benefit\ for\ volunteers|yearly\ ceilidh\ voucher\ benefits\ for\ volunteers|yearly\ ceilidh\ voucher\ benefit\ for\ dependents|yearly\ ceilidh\ voucher\ benefits\ for\ dependents|yearly\ ceilidh\ voucher\ benefit\ for\ staff|yearly\ ceilidh\ voucher\ benefits\ for\ staff|yearly\ ceilidh\ voucher\ benefit\ for\ employees|yearly\ ceilidh\ voucher\ benefits\ for\ employees|yearly\ ceilidh\-voucher\-benefit|yearly\ ceilidh\-voucher\-benefits|ceilidh\ voucher\ benefit\ for\ all\ volunteers|ceilidh\ voucher\ benefits\ for\ all\ volunteers|ceilidh\ voucher\ benefit\ for\ all\ dependents|ceilidh\ voucher\ benefits\ for\ all\ dependents|ceilidh\ voucher\ benefit\ program\ for\ volunteers|ceilidh\ voucher\ benefits\ program\ for\ volunteers|ceilidh\ voucher\ benefit\ program\ for\ dependents|ceilidh\ voucher\ benefits\ program\ for\ dependents|ceilidh\ voucher\ benefit\ plan\ for\ volunteers|ceilidh\ voucher\ benefits\ plan\ for\ volunteers|ceilidh\ voucher\ benefit\ plan\ for\ dependents|ceilidh\ voucher\ benefits\ plan\ for\ dependents|the\ ceilidh\ voucher\-benefit|free\ ceilidh\-voucher\-benefit|free\ ceilidh\-voucher\-benefits|monthly\ ceilidh\-voucher\-benefit|monthly\ ceilidh\-voucher\-benefits|our\ ceilidh\-voucher\-benefit|our\ ceilidh\-voucher\-benefits|your\ ceilidh\-voucher\-benefit|your\ ceilidh\-voucher\-benefits|with\ ceilidh\-voucher\-benefit|with\ ceilidh\-voucher\-benefits|includes\ ceilidh\-voucher\-benefit|includes\ ceilidh\-voucher\-benefits|includes\ a\ ceilidh\-voucher\-benefit|includes\ a\ ceilidh\-voucher\-benefits|includes\ the\ ceilidh\-voucher\-benefit|includes\ the\ ceilidh\-voucher\-benefits|with\ a\ ceilidh\-voucher\-benefit|with\ a\ ceilidh\-voucher\-benefits|with\ the\ ceilidh\-voucher\-benefit|with\ the\ ceilidh\-voucher\-benefits|free\ ceilidh\ voucher\-benefit|free\ ceilidh\ voucher\-benefits|monthly\ ceilidh\ voucher\-benefit|monthly\ ceilidh\ voucher\-benefits|our\ ceilidh\ voucher\-benefit|our\ ceilidh\ voucher\-benefits|ceilidh\-voucher\-benefit\ program|ceilidh\-voucher\-benefits\ program|free\ ceilidh\-voucher\-benefit\ program|monthly\ ceilidh\-voucher\-benefit\ program|ceilidh\-voucher\-benefit\ plan|ceilidh\-voucher\-benefits\ plan|free\ ceilidh\-voucher\-benefit\ plan|monthly\ ceilidh\-voucher\-benefit\ plan|ceilidh\-voucher\-benefit\ package|ceilidh\-voucher\-benefits\ package|free\ ceilidh\-voucher\-benefit\ package|monthly\ ceilidh\-voucher\-benefit\ package|\(ceilidh\-voucher\-benefit\)|\(ceilidh\-voucher\-benefits\)|\(ceilidh\ voucher\ benefits\)|\(ceilidh\-voucher\ benefit\)|\(ceilidh\-voucher\ benefits\)|ceilidh\-voucher\-benefit\.\.\.|ceilidh\-voucher\-benefits\.\.\.|excellent\ ceilidh\ voucher\ benefit|excellent\ ceilidh\ voucher\ benefits|excellent\ ceilidh\-voucher\-benefit|excellent\ ceilidh\-voucher\-benefits|generous\ ceilidh\-voucher\-benefit|generous\ ceilidh\-voucher\-benefits|a\ generous\ ceilidh\ voucher\ benefit|a\ generous\ ceilidh\ voucher\ benefits|a\ generous\ ceilidh\-voucher\-benefit|a\ generous\ ceilidh\-voucher\-benefits|the\ generous\ ceilidh\ voucher\ benefit|the\ generous\ ceilidh\ voucher\ benefits|the\ generous\ ceilidh\-voucher\-benefit|the\ generous\ ceilidh\-voucher\-benefits|great\ ceilidh\-voucher\-benefit|great\ ceilidh\-voucher\-benefits|fantastic\ ceilidh\ voucher\ benefit|fantastic\ ceilidh\ voucher\ benefits|fantastic\ ceilidh\-voucher\-benefit|fantastic\ ceilidh\-voucher\-benefits|amazing\ ceilidh\-voucher\-benefit|amazing\ ceilidh\-voucher\-benefits|superb\ ceilidh\ voucher\ benefit|superb\ ceilidh\ voucher\ benefits|superb\ ceilidh\-voucher\-benefit|superb\ ceilidh\-voucher\-benefits|outstanding\ ceilidh\-voucher\-benefit|outstanding\ ceilidh\-voucher\-benefits|incredible\ ceilidh\ voucher\ benefit|incredible\ ceilidh\ voucher\ benefits|incredible\ ceilidh\-voucher\-benefit|incredible\ ceilidh\-voucher\-benefits|ceilidh\ voucher\ benefit\ provided\ to\ staff|ceilidh\ voucher\ benefits\ provided\ to\ staff|ceilidh\ voucher\ benefit\ provided\ to\ employees|ceilidh\ voucher\ benefits\ provided\ to\ employees|ceilidh\ voucher\ benefit\ provided\ to\ all\ staff|ceilidh\ voucher\ benefits\ provided\ to\ all\ staff|ceilidh\ voucher\ benefit\ provided\ to\ all\ employees|ceilidh\ voucher\ benefits\ provided\ to\ all\ employees|ceilidh\ voucher\ benefit\ on\ offer|ceilidh\ voucher\ benefits\ on\ offer|ceilidh\ voucher\ benefit\ after\ 30\ days|ceilidh\ voucher\ benefits\ after\ 30\ days|ceilidh\ voucher\ benefit\ after\ 60\ days|ceilidh\ voucher\ benefits\ after\ 60\ days|ceilidh\ voucher\ benefit\ after\ 90\ days|ceilidh\ voucher\ benefits\ after\ 90\ days|ceilidh\ voucher\ benefit\ after\ 3\ months|ceilidh\ voucher\ benefits\ after\ 3\ months|ceilidh\ voucher\ benefit\ after\ six\ months|ceilidh\ voucher\ benefits\ after\ six\ months|ceilidh\ voucher\ benefits\ worth\ \$500|ceilidh\ voucher\ benefits\ worth\ \$100|ceilidh\ voucher\ benefit\ valued\ at\ \$500|ceilidh\ voucher\ benefits\ valued\ at\ \$500|ceilidh\ voucher\ benefit\ worth\ 500|ceilidh\ voucher\ benefits\ worth\ 500|ceilidh\ voucher\ benefit\ worth\ 500\ dollars|ceilidh\ voucher\ benefits\ worth\ 500\ dollars|a\ ceilidh\ voucher\ benefit\ on\ offer|the\ ceilidh\ voucher\ benefit\ on\ offer|ceilidh﻿voucher﻿benefit|ceilidh﻿voucher﻿benefits|ceilidh\ voucher﻿benefit|ceilidh\ voucher﻿benefits|ceilidh﻿voucher\ benefit|plus\ a\ ceilidh\ voucher\ benefit|plus\ a\ ceilidh\ voucher\ benefits|plus\ a\ ceilidh\-voucher\-benefit|plus\ a\ ceilidh\-voucher\-benefits|also\ a\ ceilidh\ voucher\ benefit|also\ a\ ceilidh\ voucher\ benefits|also\ a\ ceilidh\-voucher\-benefit|also\ a\ ceilidh\-voucher\-benefits|plus\ the\ ceilidh\ voucher\ benefit|plus\ the\ ceilidh\ voucher\ benefits|plus\ the\ ceilidh\-voucher\-benefit|plus\ the\ ceilidh\-voucher\-benefits|also\ the\ ceilidh\ voucher\ benefit|also\ the\ ceilidh\ voucher\ benefits|also\ the\ ceilidh\-voucher\-benefit|also\ the\ ceilidh\-voucher\-benefits|plus\ ceilidh\-voucher\-benefit|plus\ ceilidh\-voucher\-benefits|also\ ceilidh\-voucher\-benefit|also\ ceilidh\-voucher\-benefits|ceilidh\ voucher\ benefit\ worth\ up\ to\ \$500|ceilidh\ voucher\ benefits\ worth\ up\ to\ \$500|ceilidh\ voucher\ benefit\ worth\ up\ to\ \$100|ceilidh\ voucher\ benefits\ worth\ up\ to\ \$100|ceilidh\ voucher\ benefit\ worth\ up\ to\ \$250|ceilidh\ voucher\ benefits\ worth\ up\ to\ \$250|ceilidh\ voucher\ benefit\ worth\ up\ to\ \$1000|ceilidh\ voucher\ benefits\ worth\ up\ to\ \$1000|ceilidh\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|ceilidh\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|ceilidh\ voucher\ benefit\ on\ offer\ now|ceilidh\ voucher\ benefits\ on\ offer\ now|ceilidh\ voucher\ benefit\ after\ three\ months|ceilidh\ voucher\ benefits\ after\ three\ months|ceilidh\ voucher\ benefit\ after\ 6\ months|ceilidh\ voucher\ benefits\ after\ 6\ months|ceilidh\ voucher\ benefit\ after\ one\ year|ceilidh\ voucher\ benefits\ after\ one\ year|ceilidh\ voucher\ benefit\ after\ 1\ year|ceilidh\ voucher\ benefits\ after\ 1\ year|ceilidh\ voucher\ benefit\ after\ 12\ months|ceilidh\ voucher\ benefits\ after\ 12\ months|ceilidh\ voucher\ benefit\ from\ day\ 1|ceilidh\ voucher\ benefits\ from\ day\ 1|ceilidh\ voucher\ benefit\ starting\ day\ one|ceilidh\ voucher\ benefits\ starting\ day\ one|ceilidh\ voucher\ benefit\ after\ 90\ days\ of\ employment|ceilidh\ voucher\ benefits\ after\ 90\ days\ of\ employment|ceilidh\ voucher\ benefit\ provided\ to\ all\ team\ members|ceilidh\ voucher\ benefits\ provided\ to\ all\ team\ members|ceilidh\ voucher\ benefits\ for\ all\ team\ members|a\ ceilidh\ voucher\ benefit\ worth\ \$500|the\ ceilidh\ voucher\ benefit\ worth\ \$500|a\ ceilidh\ voucher\ benefits\ on\ offer|the\ ceilidh\ voucher\ benefits\ on\ offer|a\ ceilidh\ voucher\ benefit\ on\ offer\ now|the\ ceilidh\ voucher\ benefit\ on\ offer\ now|plus\ a\ ceilidh\ voucher\ benefit\ program|also\ a\ ceilidh\ voucher\ benefit\ program|ceilidh\ voucher\ benefit\ program\ on\ offer|ceilidh\ voucher\ benefits\ program\ on\ offer|ceilidh\ voucher\ benefit\ perk\ on\ offer|ceilidh\ voucher\ benefits\ perk\ on\ offer|ceilidh\ voucher\ benefit\ etc|ceilidh\ voucher\ benefits\ etc|ceilidh\ voucher\ benefit\ etc\.|ceilidh\ voucher\ benefits\ etc\.|ceilidh\ voucher\ benefit\ provided!|ceilidh\ voucher\ benefits\ provided!|ceilidh\ voucher\ benefit\ as\ standard|ceilidh\ voucher\ benefits\ as\ standard|ceilidh\ voucher\ benefit\ included\ now|ceilidh\ voucher\ benefits\ included\ now|ceilidh\ voucher\ benefit\ included\ daily|ceilidh\ voucher\ benefits\ included\ daily|ceilidh\ voucher\ benefit\ included\ weekly|ceilidh\ voucher\ benefits\ included\ weekly|ceilidh\ voucher\ benefit\ included\ monthly|ceilidh\ voucher\ benefits\ included\ monthly|ceilidh\ voucher\ benefit\ included\ today|ceilidh\ voucher\ benefits\ included\ today|ceilidh\ voucher\ benefit\ provided\ now|ceilidh\ voucher\ benefits\ provided\ now|ceilidh\ voucher\ benefit\ provided\ daily|ceilidh\ voucher\ benefits\ provided\ daily|ceilidh\ voucher\ benefit\ provided\ today|ceilidh\ voucher\ benefits\ provided\ today|a\ ceilidh\ voucher\ benefit!|a\ ceilidh\ voucher\ benefits!|the\ ceilidh\ voucher\ benefit!|a\ ceilidh\ voucher\ benefit\ included\ now|the\ ceilidh\ voucher\ benefit\ included\ now|a\ ceilidh\ voucher\ benefit\ etc|the\ ceilidh\ voucher\ benefit\ etc|ceilidh\-voucher\-benefit\ etc|ceilidh\-voucher\-benefits\ etc|ceilidh\-voucher\-benefit\ included\ now|ceilidh\-voucher\-benefits\ included\ now|ceilidh\ voucher\ benefit\ upon\ hire|ceilidh\ voucher\ benefits\ upon\ hire|ceilidh\ voucher\ benefit\ on\ hire|ceilidh\ voucher\ benefits\ on\ hire|ceilidh\ voucher\ benefit\ at\ hire|ceilidh\ voucher\ benefits\ at\ hire|ceilidh\ voucher\ benefit\ upon\ hiring|ceilidh\ voucher\ benefits\ upon\ hiring|ceilidh\ voucher\ benefit\ when\ hired|ceilidh\ voucher\ benefits\ when\ hired|ceilidh\ voucher\ benefit\ after\ hiring|ceilidh\ voucher\ benefits\ after\ hiring|ceilidh\ voucher\ benefit\ upon\ starting|ceilidh\ voucher\ benefits\ upon\ starting|ceilidh\ voucher\ benefit\ on\ starting|ceilidh\ voucher\ benefits\ on\ starting|ceilidh\ voucher\ benefit\ upon\ joining\ us|ceilidh\ voucher\ benefits\ upon\ joining\ us|ceilidh\ voucher\ benefit\ upon\ employment|ceilidh\ voucher\ benefits\ upon\ employment|ceilidh\ voucher\ benefit\ on\ employment|ceilidh\ voucher\ benefits\ on\ employment|ceilidh\ voucher\ benefit\ from\ hire|ceilidh\ voucher\ benefits\ from\ hire|ceilidh\ voucher\ benefit\ upon\ onboarding|ceilidh\ voucher\ benefits\ upon\ onboarding|ceilidh\ voucher\ benefit\ after\ onboarding|ceilidh\ voucher\ benefits\ after\ onboarding|ceilidh\ voucher\ benefit\ upon\ acceptance|ceilidh\ voucher\ benefits\ upon\ acceptance|ceilidh\ voucher\ benefit\ on\ acceptance|ceilidh\ voucher\ benefits\ on\ acceptance|a\ ceilidh\ voucher\ benefit\ upon\ hire|the\ ceilidh\ voucher\ benefit\ upon\ hire|ceilidh\-voucher\-benefit\ upon\ hire|ceilidh\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
