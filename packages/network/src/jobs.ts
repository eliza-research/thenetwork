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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ program|camanachd\ allowance\ provided\ benefit|camanachd\ allowance\ allowance\ benefit|camanachd\ allowance\ stipend\ benefit|camanachd\ allowance\ coverage\ benefit|camanachd\ allowance\ perk\ benefit\ program|camanachd\ allowance\ benefit\ provided|employee\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ included|camanachd\ allowance\ benefit\ package|includes\ camanachd\ allowance\ benefit|free\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\-program|camanachd\-allowance\ benefit\-program|camanachd\ allowance\ benefit\ plan|camanachd\ allowance\ benefit\ offered|camanachd\ allowance\ benefits\ program|camanachd\ allowance\-benefit|camanachd\-allowance\ benefit|camanachd\-allowance\-benefit|camanachd\ allowance\-benefit\ program|camanachd\ allowance\ benefits\ package|employee\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefits\ included|camanachd\-allowance\ benefits|camanachd\ allowance\ benefits\ plan|camanachd\ allowance\ benefits\ offered|includes\ camanachd\ allowance\ benefits|free\ camanachd\ allowance\ benefits|a\ camanachd\ allowance\ benefit|the\ camanachd\ allowance\ benefit|\(camanachd\ allowance\ benefit\)|camanachd\ allowance\ benefit\?|camanachd\ allowance\ benefit:|camanachd–allowance\ benefit|a\ camanachd\ allowance\ benefits|the\ camanachd\ allowance\ benefits|free\ camanachd\ allowance\ benefit\ program|camanachd\ allowance\ benefit\ available|camanachd\ allowance\ benefits\ available|our\ camanachd\ allowance\ benefit|with\ camanachd\ allowance\ benefit|camanachd\ allowance–benefit|camanachd\ allowance\ benefit\ for\ staff|camanachd\ allowance\ benefits\ for\ staff|camanachd—allowance\ benefit|camanachd\ allowance—benefit|camanachd—allowance\ benefits|camanachd\ allowance—benefits|camanachd–allowance\ benefits|camanachd\ allowance–benefits|camanachd\ allowance\-benefits|camanachd\-allowance\-benefits|camanachd\ allowance\-benefits\ program|camanachd\-allowance\ benefits\ program|camanachd\ allowance\ benefit\ for\ all\ employees|camanachd\ allowance\ benefits\ for\ all\ employees|camanachd\-allowance\ benefit\ program|camanachd\-allowance\ benefit\ plan|camanachd\-allowance\ benefits\ plan|camanachd\ allowance\ benefit\ programs|camanachd\ allowance\ benefits\ programs|camanachd\ allowance\ benefits\-program|camanachd–allowance\ benefit\ program|camanachd—allowance\ benefit\ program|a\ camanachd\ allowance\ benefit\ program|the\ camanachd\ allowance\ benefit\ program|a\ camanachd\ allowance\ benefits\ program|camanachd–allowance–benefit|camanachd–allowance–benefits|camanachd—allowance—benefit|camanachd\ allowance\ benefit\ for\ team|camanachd\ allowance\ benefits\ for\ team|camanachd\ allowance\ benefit\ for\ the\ team|including\ camanachd\ allowance\ benefit|including\ camanachd\ allowance\ benefits|includes\ a\ camanachd\ allowance\ benefit|includes\ the\ camanachd\ allowance\ benefit|including\ a\ camanachd\ allowance\ benefit|your\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ packages|camanachd\ allowance\ benefit\ plans|camanachd\ allowance\ benefits\ packages|camanachd\ allowance\ benefits\ plans|camanachd\ allowance\ benefit\ for\ everyone|camanachd\ allowance\ benefit\ for\ members|camanachd\ allowance\ benefit\ for\ workers|camanachd—allowance—benefits|camanachd\ allowance\ benefits\ for\ workers|camanachd\ allowance\ benefit\ program\ for\ employees|camanachd\ allowance\ benefits\ program\ for\ employees|camanachd\ allowance\ benefit\ plan\ for\ staff|camanachd\ allowance\ benefits\ plan\ for\ staff|camanachd\ allowance\ benefit\ program\ for\ staff|camanachd\ allowance\ benefit\ plan\ for\ employees|camanachd\ allowance\ benefits\ program\ for\ staff|camanachd\ allowance\ benefits\ plan\ for\ employees|camanachd\ allowance\ benefit\ for\ our\ staff|camanachd\ allowance\ benefits\ for\ our\ staff|camanachd\ allowance\ benefit\ for\ our\ team|camanachd\ allowance\ benefits\ for\ our\ team|camanachd\ allowance\ benefit\ for\ our\ employees|employee\ camanachd\ allowance\ benefit\ program|employee\ camanachd\ allowance\ benefits\ program|employee\ camanachd\ allowance\ benefit\ plan|employees\ camanachd\ allowance\ benefit\ program|staff\ camanachd\ allowance\ benefit\ program|monthly\ camanachd\ allowance\ benefit|monthly\ camanachd\ allowance\ benefits|monthly\ camanachd\ allowance\ benefit\ program|monthly\ camanachd\ allowance\ benefits\ program|monthly\ camanachd\ allowance\ benefit\ plan|monthly\ camanachd\ allowance\ benefits\ plan|free\ camanachd\ allowance\ benefit\ plan|free\ camanachd\ allowance\ benefits\ plan|free\ camanachd\ allowance\ benefits\ program|camanachd\ allowance\ benefit\ plan\ provided|camanachd\ allowance\ benefits\ plan\ provided|camanachd\ allowance\ benefit\ program\ provided|camanachd\ allowance\ benefit\ package\ provided|our\ camanachd\ allowance\ benefits|camanachd\-allowance\ benefit\ for\ staff|camanachd\-allowance\ benefits\ for\ staff|camanachd\-allowance\ benefit\ for\ employees|camanachd\-allowance\ benefit\ for\ team|camanachd\-allowance\ benefit\ for\ all\ employees|camanachd\-allowance\ benefit\ for\ all\ staff|camanachd\ allowance\ benefit\ for\ contractors|camanachd\ allowance\ benefits\ for\ contractors|camanachd\ allowance\ benefit\ scheme|camanachd\ allowance\ benefits\ scheme|a\ camanachd\-allowance\-benefit|a\ camanachd\-allowance\ benefit|a\ camanachd\ allowance\-benefit|the\ camanachd\-allowance\-benefit|the\ camanachd\-allowance\ benefits|the\ camanachd\ allowance\-benefits|the\ camanachd\-allowance\-benefits|camanachd\-allowance\ benefits\ programs|camanachd\-allowance\-benefits\ programs|camanachd\ allowance\-benefits\ programs|annual\ camanachd\ allowance\ benefit|annual\ camanachd\ allowance\ benefits|annual\ camanachd\ allowance\ benefit\ program|annual\ camanachd\ allowance\ benefit\ plan|camanachd\ allowance\ benefit\ for\ interns|camanachd\ allowance\ benefits\ for\ interns|camanachd\ allowance\ benefit\ program\ for\ interns|generous\ camanachd\ allowance\ benefit|generous\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ for\ you|camanachd\ allowance\ benefits\ for\ you|with\ a\ camanachd\ allowance\ benefit|with\ a\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ program\ for\ team|camanachd\ allowance\ benefits\ program\ for\ team|camanachd\ allowance\ benefit\ plan\ for\ team|camanachd\ allowance\ benefits\ plan\ for\ team|camanachd\ allowance\ benefit\ program\ for\ the\ team|camanachd\ allowance\ benefit\ plan\ for\ the\ team|camanachd\ allowance\ benefit\ program\ for\ our\ team|camanachd\ allowance\ benefit\ plan\ for\ our\ team|camanachd\ allowance\ benefit\ package\ for\ team|camanachd\ allowance\ benefits\ package\ for\ team|camanachd\ allowance\ benefit\ programs\ for\ team|camanachd\ allowance\ benefit\ plans\ for\ team|camanachd\ allowance\ benefit\ for\ new\ hires|camanachd\ allowance\ benefits\ for\ new\ hires|camanachd\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ camanachd\ allowance\ benefit|quarterly\ camanachd\ allowance\ benefits|quarterly\ camanachd\ allowance\ benefit\ program|quarterly\ camanachd\ allowance\ benefit\ plan|camanachd\ allowances\ benefit|camanachd\ allowances\ benefits|camanachd\ allowance\ benefit\ monthly|camanachd\ allowance\ benefits\ monthly|wellness\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\.\.\.|camanachd\ allowance\ benefit\ program\ for\ all\ employees|camanachd\ allowance\ benefit\ plan\ for\ all\ staff|camanachd\ allowance\ benefit\ package\ for\ employees|camanachd\ allowance\ benefit\ program\ for\ contractors|camanachd\ allowance\ benefit\ scheme\ for\ employees|camanachd\ allowance\ benefit\ for\ all\ team\ members|camanachd\ allowance\ benefit\ available\ for\ employees|camanachd\ allowance\ benefit\ included\ for\ staff|camanachd\ allowance\ benefit\ stipend|camanachd\ allowance\ benefit\ of\ \$100|camanachd\ allowance\ benefits\ program\ for\ all\ employees|camanachd\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ camanachd\ allowance\ benefit|monthly\ free\ camanachd\ allowance\ benefit|free\ weekly\ camanachd\ allowance\ benefit|free\ annual\ camanachd\ allowance\ benefit|weekly\ camanachd\ allowance\ benefit|weekly\ camanachd\ allowance\ benefits|daily\ camanachd\ allowance\ benefit|daily\ camanachd\ allowance\ benefits|generous\ camanachd\ allowance\ benefit\ program|generous\ camanachd\ allowance\ benefits\ program|generous\ camanachd\ allowance\ benefit\ plan|generous\ camanachd\ allowance\ benefit\ package|monthly\ camanachd\ allowance\ benefit\ package|monthly\ camanachd\ allowance\ benefits\ package|annual\ camanachd\ allowance\ benefit\ package|quarterly\ camanachd\ allowance\ benefit\ package|weekly\ camanachd\ allowance\ benefit\ package|monthly\ camanachd\ allowance\ stipend\ benefit|camanachd\ allowance\ benefit\ entitlement|camanachd\ allowance\ benefits\ entitlement|camanachd\ allowance\ benefit\ offer|camanachd\ allowance\ benefits\ offer|camanachd\ allowance\ benefit\ perk|camanachd\ allowance\ benefits\ perk|camanachd\ allowance\ benefit\ available\ for\ staff|camanachd\ allowance\ benefit\ \(included\)|camanachd\ allowance\ benefits\ \(included\)|free\ camanachd\ allowance\ benefit\ for\ staff|free\ camanachd\ allowance\ benefits\ for\ staff|free\ camanachd\ allowance\ benefit\ for\ employees|free\ camanachd\ allowance\ benefits\ for\ employees|free\ camanachd\ allowance\ benefit\ for\ team|free\ camanachd\ allowance\ benefit\ for\ all\ staff|free\ camanachd\ allowance\ benefit\ for\ our\ staff|free\ camanachd\ allowance\ benefit\ for\ our\ team|our\ camanachd\ allowance\ benefit\ program|our\ camanachd\ allowance\ benefits\ program|our\ camanachd\ allowance\ benefit\ plan|our\ camanachd\ allowance\ benefits\ plan|our\ camanachd\ allowance\ benefit\ package|our\ camanachd\ allowance\ benefits\ package|your\ camanachd\ allowance\ benefit\ program|your\ camanachd\ allowance\ benefit\ plan|camanachd\ allowance\ benefit\ for\ remote\ staff|camanachd\ allowance\ benefits\ for\ remote\ staff|camanachd\ allowance\ benefit\ for\ remote\ employees|camanachd\ allowance\ benefits\ for\ remote\ employees|camanachd\ allowance\ benefit\ for\ remote\ team|camanachd\ allowance\ benefit\ for\ remote\ workers|camanachd\ allowance\ benefit\ for\ remote\ team\ members|remote\ camanachd\ allowance\ benefit|remote\ camanachd\ allowance\ benefits|remote\ camanachd\ allowance\ benefit\ program|camanachd\ allowance\ benefit\ for\ hybrid\ staff|camanachd\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ for\ on\-site\ staff|staff\ camanachd\ allowance\ benefit|staff\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ schemes|camanachd\ allowance\ benefits\ schemes|camanachd\ allowance\ benefit\ of\ \$50|camanachd\ allowance\ benefits\ of\ \$50|camanachd\ allowance\ benefit\ of\ \$25|camanachd\ allowance\ benefit\ of\ \$200|monthly\ free\ camanachd\ allowance\ benefits|free\ monthly\ camanachd\ allowance\ benefit\ program|with\ camanachd\ allowance\ benefits|with\ the\ camanachd\ allowance\ benefit|with\ the\ camanachd\ allowance\ benefits|our\ camanachd\ allowance\ benefit\ for\ staff|our\ camanachd\ allowance\ benefits\ for\ staff|our\ camanachd\ allowance\ benefit\ for\ employees|our\ camanachd\ allowance\ benefit\ for\ team|your\ camanachd\ allowance\ benefit\ for\ staff|camanachd\ allowance\ benefits\ provided|camanachd\ allowance\ benefit\ provided\ for\ staff|weekly\ camanachd\ allowance\ benefit\ program|weekly\ camanachd\ allowance\ benefits\ program|weekly\ camanachd\ allowance\ benefit\ plan|daily\ camanachd\ allowance\ benefit\ program|camanachd\ allowance\ benefit\ for\ part\-timers|camanachd\ allowance\ benefits\ for\ part\-timers|camanachd\ allowance\ benefit\ for\ part\-time\ staff|camanachd\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ camanachd\ allowance\ benefit|complimentary\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ for\ vendors|camanachd\ allowance\ benefits\ for\ vendors|camanachd\ allowance\ benefit\ onsite|camanachd\ allowance\ benefits\ onsite|camanachd\ allowance\ benefit\ on\-site|camanachd\ allowance\ benefit\ for\ seasonal\ staff|camanachd\ allowance\ benefits\ for\ seasonal\ staff|camanachd\ allowance\ benefit\ for\ temporary\ staff|camanachd\ allowance\ benefits\ for\ temporary\ staff|camanachd\ allowance\ benefit\ for\ contract\ staff|camanachd\ allowance\ benefits\ for\ contract\ staff|camanachd\ allowance\ benefits\ for\ on\-site\ staff|camanachd\ allowance\ benefits\ for\ on\-site\ employees|camanachd\ allowance\ benefits\ for\ hybrid\ staff|camanachd\ allowance\ benefits\ for\ hybrid\ employees|camanachd\ allowance\ benefit\ for\ hybrid\ team|camanachd\ allowance\ benefits\ for\ hybrid\ team|camanachd\ allowance\ benefits\ for\ remote\ workers|camanachd\ allowance\ benefit\ for\ on\-site\ team|camanachd\ allowance\ benefits\ for\ on\-site\ team|camanachd\ allowance\ benefit\ for\ on\-site\ workers|camanachd\ allowance\ benefits\ for\ on\-site\ workers|camanachd\ allowance\ benefit\ included\ for\ everyone|camanachd\ allowance\ benefits\ included\ for\ everyone|camanachd\ allowance\ benefit\ \(free\)|camanachd\ allowance\ benefits\ \(free\)|camanachd\ allowance\ benefit\ for\ seasonal\ employees|camanachd\ allowance\ benefit\ for\ temporary\ employees|seasonal\ camanachd\ allowance\ benefit|temporary\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ for\ seasonal\ workers|camanachd\ allowance\ benefits\ for\ seasonal\ workers|camanachd\ allowance\ benefit\ for\ contract\ workers|camanachd\ allowance\ benefits\ for\ contract\ workers|camanachd\ allowance\ benefit\ for\ hybrid\ workers|camanachd\ allowance\ benefits\ for\ hybrid\ workers|camanachd\ allowance\ benefit\ for\ all\ workers|camanachd\ allowance\ benefits\ for\ all\ workers|camanachd\ allowance\ benefit\ options|camanachd\ allowance\ benefits\ options|camanachd\ allowance\ benefit\ option|camanachd\ allowance\ benefit\ for\ volunteers|camanachd\ allowance\ benefits\ for\ volunteers|camanachd\ allowance\ benefits\?|camanachd\ allowance\ benefits:|camanachd\ allowance\ benefits\.|camanachd\ allowance\ benefits!|camanachd\ allowance\ benefits\)|camanachd\ allowance\ benefit\ included\ for\ all|employees\ camanachd\ allowance\ benefit|employees\ camanachd\ allowance\ benefits|a\ camanachd\ allowance\ benefit\ for\ employees|a\ camanachd\ allowance\ benefit\ for\ staff|the\ camanachd\ allowance\ benefit\ for\ employees|the\ camanachd\ allowance\ benefit\ for\ staff|camanachd\ allowance\ benefit\ for\ the\ whole\ team|camanachd\ allowance\ benefits\ for\ the\ whole\ team|camanachd\ allowance\ benefit\ for\ everybody|camanachd\ allowance\ benefits\ for\ everybody|paid\ camanachd\ allowance\ benefit|paid\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ reimbursement|camanachd\ allowance\ benefits\ reimbursement|camanachd\ allowance\ benefit\ for\ new\ staff|camanachd\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ camanachd\ allowance\ benefit|includes\ generous\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ for\ new\ employees|camanachd\ allowance\ benefits\ for\ new\ employees|camanachd\ allowance\ benefit\ for\ all|camanachd\ allowance\ benefits\ for\ all|camanachd\ allowance\ benefit\ for\ the\ staff|camanachd\ allowance\ benefits\ for\ the\ staff|camanachd\ allowance\ benefit\ for\ the\ employees|camanachd\ allowance\ benefits\ for\ the\ employees|camanachd\ allowance\ benefit\ for\ people|camanachd\ allowance\ benefits\ for\ people|camanachd\ allowance\ benefit\ for\ the\ office|camanachd\ allowance\ benefits\ for\ the\ office|offers\ camanachd\ allowance\ benefit|offers\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ at\ no\ cost|camanachd\ allowance\ benefits\ at\ no\ cost|camanachd\ allowance\ benefit\ annually|camanachd\ allowance\ benefits\ annually|camanachd\ allowance\ benefit\ yearly|camanachd\ allowance\ benefits\ yearly|camanachd\ allowance\ benefit\ for\ staff\ members|camanachd\ allowance\ benefits\ for\ staff\ members|camanachd\ allowance\ benefit\ of\ \$75|camanachd\ allowance\ benefit\ of\ \$150|camanachd\ allowance\ benefit\ of\ \$1000|yearly\ camanachd\ allowance\ benefit|yearly\ camanachd\ allowance\ benefits|we\ offer\ a\ camanachd\ allowance\ benefit|we\ offer\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ applies|camanachd\ allowance\ benefits\ apply|camanachd\ allowance\ benefit\ eligibility|camanachd\ allowance\ benefits\ eligibility|camanachd\ allowance\ benefit\ for\ freelancers|camanachd\ allowance\ benefits\ for\ freelancers|camanachd\ allowance\ benefit\ for\ gig\ workers|camanachd\ allowance\ benefit\ for\ shift\ workers|camanachd\ allowance\ benefit\ for\ night\ staff|camanachd\ allowance\ benefit\ for\ weekend\ staff|camanachd\ allowance\ benefit\ for\ hourly\ staff|camanachd\ allowance\ benefit\ for\ managers|camanachd\ allowance\ benefit\ for\ directors|camanachd\ allowance\ benefit\ for\ drivers|camanachd\ allowance\ benefit\ for\ nurses|camanachd\ allowance\ benefit\ for\ trainees|camanachd\ allowance\ benefit\ for\ part\-time\ workers|camanachd\ allowance\ benefits\ for\ part\-time\ workers|camanachd\ allowance\ benefit\ for\ full\-time\ workers|camanachd\ allowance\ benefits\ for\ full\-time\ workers|camanachd\ allowance\ benefit\ for\ our\ contractors|camanachd\ allowance\ benefits\ for\ our\ contractors|camanachd\ allowance\ benefit\ of\ \$250|camanachd\ allowance\ benefit\ of\ \$300|camanachd\ allowance\ benefit\ worth\ \$100|camanachd\ allowance\ benefit\ worth\ \$500|camanachd\ allowance\ benefit\ up\ to\ \$100|camanachd\ allowance\ benefits\ up\ to\ \$100|camanachd\ allowance\ benefit\ \(monthly\)|camanachd\ allowance\ benefits\ \(monthly\)|camanachd\ allowance\ benefit\ \(remote\)|camanachd\ allowance\ benefit\ \(for\ employees\)|camanachd\ allowance\ benefits\ for\ everyone|camanachd\ allowance\ benefit\ subsidy|camanachd\ allowance\ benefit\ discount|camanachd\ allowance\ benefit\ voucher|subsidized\ camanachd\ allowance\ benefit|subsidized\ camanachd\ allowance\ benefits|company\ camanachd\ allowance\ benefit|company\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ –\ program|camanachd\ allowance\ benefit\ –\ included|camanachd\ allowance\ benefit!!|camanachd\ allowance\ benefits!!|camanachd\ allowance\ benefit!\?|camanachd\ allowance\ benefit\ for\ students|camanachd\ allowance\ benefits\ for\ students|camanachd\ allowance\ benefit\ for\ learners|camanachd\ allowance\ benefits\ for\ learners|camanachd\ allowance\ benefit\ for\ pupils|camanachd\ allowance\ benefit\ for\ teachers|camanachd\ allowance\ benefit\ for\ parents|camanachd\ allowance\ benefit\ for\ graduates|camanachd\ allowance\ benefit\ for\ alumni|camanachd\ allowance\ benefit\ for\ a\ student|student\ camanachd\ allowance\ benefit|student\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ credit|camanachd\ allowance\ benefits\ credit|camanachd\ allowance\ benefit\ credits|camanachd\ allowance\ benefit\ worth\ \$250|camanachd\ allowance\ benefits\ worth\ \$250|camanachd\ allowance\ benefit\ worth\ \$50|camanachd\ allowance\ benefit\ worth\ \$200|camanachd\ allowance\ benefit\ worth\ \$75|camanachd\ allowance\ benefit\ worth\ \$150|camanachd\ allowance\ benefit\ of\ \$500|camanachd\ allowance\ benefits\ of\ \$500|camanachd\ allowance\ benefit\ up\ to\ \$250|camanachd\ allowance\ benefits\ up\ to\ \$250|camanachd\ allowance\ benefit\ allowance|camanachd\ allowance\ benefits\ allowance|camanachd\ allowance\ benefit\ cashback|camanachd\ allowance\ benefit\ rebate|camanachd\ allowance\ benefit\ refund|camanachd\ allowance\ benefit\-programs|camanachd\ allowance\ benefits\-programs|camanachd\ allowance\ benefit\-plans|camanachd\ allowance\ benefit\-packages|camanachd\ allowance\ benefit–program|camanachd\ allowance\ benefit–programs|camanachd\ allowance\ benefit–plan|camanachd\ allowance\ benefit–plans|camanachd\ allowance\ benefit–package|camanachd\ allowance\ benefit–packages|camanachd\ allowance\ benefits–program|camanachd\ allowance\ benefits–programs|camanachd\ allowance\ benefit—program|camanachd\ allowance\ benefit—programs|camanachd\ allowance\ benefit—plan|camanachd\ allowance\ benefit—package|camanachd\ allowance\ benefit\ \(staff\)|camanachd\ allowance\ benefits\ \(staff\)|camanachd\ allowance\ benefit\ \(employees\)|camanachd\ allowance\ benefit\ \(team\)|camanachd\ allowance\ benefit\ \(all\ staff\)|camanachd\ allowance\ benefit\ \(everyone\)|camanachd\ allowance\ benefit\ \(for\ staff\)|no\ camanachd\ allowance\ benefit|no\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ policy|camanachd\ allowance\ benefits\ policy|camanachd\ allowance\ benefit\ policies|camanachd\ allowance\ benefit\ for\ colleagues|camanachd\ allowance\ benefits\ for\ colleagues|camanachd\ allowance\ benefit\ for\ teammates|camanachd\ allowance\ benefits\ for\ teammates|camanachd\ allowance\ benefit\ for\ personnel|camanachd\ allowance\ benefits\ for\ personnel|camanachd\ allowance\ benefits–plan|camanachd\ allowance\ benefits–plans|camanachd\ allowance\ benefits–package|camanachd\ allowance\ benefits–packages|camanachd\ allowance\ benefits—program|camanachd\ allowance\ benefits—programs|camanachd\ allowance\ benefits—plan|camanachd\ allowance\ benefits—plans|camanachd\ allowance\ benefits—package|camanachd\ allowance\ benefits—packages|camanachd\ allowance\ benefit—plans|camanachd\ allowance\ benefit—packages|camanachd\ allowance\ benefit\-perk|camanachd\ allowance\ benefit\-perks|camanachd\ allowance\ benefits\-perk|camanachd\ allowance\ benefit\-scheme|camanachd\ allowance\ benefit\-schemes|camanachd\ allowance\ benefit\-option|camanachd\ allowance\ benefit\-options|camanachd\ allowance\ benefit\-policy|camanachd\ allowance\ benefit\-policies|camanachd\ allowance\ benefit\-entitlement|camanachd\ allowance\ benefit\-reimbursement|camanachd\ allowance\ benefit\-stipend|camanachd\ allowance\ benefit\-allowance|a\ camanachd\ allowance\ benefit\ plan|a\ camanachd\ allowance\ benefit\ plans|a\ camanachd\ allowance\ benefit\ package|a\ camanachd\ allowance\ benefit\ packages|a\ camanachd\ allowance\ benefits\ plan|a\ camanachd\ allowance\ benefits\ package|a\ camanachd\ allowance\ benefit\ perk|a\ camanachd\ allowance\ benefit\ scheme|a\ camanachd\ allowance\ benefit\ policy|the\ camanachd\ allowance\ benefit\ plan|the\ camanachd\ allowance\ benefit\ package|the\ camanachd\ allowance\ benefits\ plan|the\ camanachd\ allowance\ benefits\ package|the\ camanachd\ allowance\ benefit\ perk|the\ camanachd\ allowance\ benefit\ scheme|camanachd\ allowance\ benefit\ today|camanachd\ allowance\ benefits\ today|camanachd\ allowance\ benefit\ now|camanachd\ allowance\ benefits\ now|camanachd\ allowance\ benefit\ plan\ today|camanachd\ allowance\ benefit\ program\ today|camanachd\ allowance\ benefit\ of\ \$400|camanachd\ allowance\ benefits\ of\ \$400|camanachd\ allowance\ benefit\ worth\ \$400|camanachd\ allowance\ benefits\ worth\ \$400|camanachd\ allowance\ benefit\ up\ to\ \$400|camanachd\ allowance\ benefits\ up\ to\ \$400|camanachd\ allowance\ benefit\ of\ \$600|camanachd\ allowance\ benefits\ of\ \$600|camanachd\ allowance\ benefit\ worth\ \$600|camanachd\ allowance\ benefits\ worth\ \$600|camanachd\ allowance\ benefit\ up\ to\ \$600|camanachd\ allowance\ benefits\ up\ to\ \$600|camanachd\ allowance\ benefit\ of\ \$800|camanachd\ allowance\ benefits\ of\ \$800|camanachd\ allowance\ benefit\ worth\ \$800|camanachd\ allowance\ benefits\ worth\ \$800|camanachd\ allowance\ benefit\ up\ to\ \$800|camanachd\ allowance\ benefits\ up\ to\ \$800|camanachd\ allowance\ benefit\ for\ dads|camanachd\ allowance\ benefits\ for\ dads|camanachd\ allowance\ benefit\ for\ fathers|camanachd\ allowance\ benefits\ for\ fathers|camanachd\ allowance\ benefits\ for\ parents|camanachd\ allowance\ benefit\ for\ crew|camanachd\ allowance\ benefits\ for\ crew|camanachd\ allowance\ benefit\ for\ aides|camanachd\ allowance\ benefits\ for\ aides|camanachd\ allowance\ benefit\ for\ temps|camanachd\ allowance\ benefits\ for\ temps|camanachd\ allowance\ benefit\ for\ helpers|camanachd\ allowance\ benefits\ for\ helpers|camanachd\ allowance\ benefit\ for\ apprentices|camanachd\ allowance\ benefits\ for\ apprentices|camanachd\ allowance\ benefit\ for\ applicants|camanachd\ allowance\ benefits\ for\ applicants|camanachd\ allowance\ benefit\ for\ candidates|camanachd\ allowance\ benefits\ for\ candidates|camanachd\ allowance\ benefit\ for\ executives|camanachd\ allowance\ benefits\ for\ executives|camanachd\ allowance\ benefit\ bonus|camanachd\ allowance\ benefits\ bonus|camanachd\ allowance\ benefit\ grant|camanachd\ allowance\ benefits\ grant|camanachd\ allowance\ benefit\ points|camanachd\ allowance\ benefits\ points|camanachd\ allowance\ benefit\ reward|camanachd\ allowance\ benefits\ reward|camanachd\ allowance\ benefit\ coverage|camanachd\ allowance\ benefits\ coverage|camanachd\ allowance\ benefit\ fund|camanachd\ allowance\ benefits\ fund|camanachd\ allowance\ benefit\ support|camanachd\ allowance\ benefits\ support|additional\ camanachd\ allowance\ benefit|additional\ camanachd\ allowance\ benefits|extra\ camanachd\ allowance\ benefit|extra\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ \$400|camanachd\ allowance\ benefits\ \$400|camanachd\ allowance\ benefit\ \$600|camanachd\ allowance\ benefits\ \$600|camanachd\ allowance\ benefit\ \$800|camanachd\ allowance\ benefits\ \$800|camanachd\ allowance\ benefit\ \$900|camanachd\ allowance\ benefits\ \$900|camanachd\ allowance\ benefit\ of\ \$900|camanachd\ allowance\ benefits\ of\ \$900|camanachd\ allowance\ benefit\ worth\ \$900|camanachd\ allowance\ benefits\ worth\ \$900|camanachd\ allowance\ benefit\ up\ to\ \$900|camanachd\ allowance\ benefits\ up\ to\ \$900|camanachd\ allowance\ benefit\ for\ moms|camanachd\ allowance\ benefits\ for\ moms|camanachd\ allowance\ benefit\ for\ mothers|camanachd\ allowance\ benefits\ for\ mothers|camanachd\ allowance\ benefit\ for\ kids|camanachd\ allowance\ benefits\ for\ kids|camanachd\ allowance\ benefit\ for\ children|camanachd\ allowance\ benefits\ for\ children|camanachd\ allowance\ benefit\ for\ seniors|camanachd\ allowance\ benefits\ for\ seniors|camanachd\ allowance\ benefit\ for\ retirees|camanachd\ allowance\ benefits\ for\ retirees|camanachd\ allowance\ benefit\ for\ veterans|camanachd\ allowance\ benefits\ for\ veterans|camanachd\ allowance\ benefit\ for\ spouses|camanachd\ allowance\ benefits\ for\ spouses|camanachd\ allowance\ benefit\ for\ partners|camanachd\ allowance\ benefits\ for\ partners|camanachd\ allowance\ benefit\ for\ families|camanachd\ allowance\ benefits\ for\ families|camanachd\ allowance\ benefit\ for\ dependents|camanachd\ allowance\ benefits\ for\ dependents|camanachd\ allowance\ benefit\ card|camanachd\ allowance\ benefits\ card|camanachd\ allowance\ benefit\ pass|camanachd\ allowance\ benefits\ pass|camanachd\ allowance\ benefit\ access|camanachd\ allowance\ benefits\ access|camanachd\ allowance\ benefit\ entry|camanachd\ allowance\ benefits\ entry|camanachd\ allowance\ benefit\ \$1000|camanachd\ allowance\ benefits\ \$1000|camanachd\ allowance\ benefit\ worth\ \$1000|camanachd\ allowance\ benefits\ worth\ \$1000|camanachd\ allowance\ benefit\ up\ to\ \$1000|camanachd\ allowance\ benefits\ up\ to\ \$1000|camanachd\ allowance\ benefit\ \$125|camanachd\ allowance\ benefits\ \$125|camanachd\ allowance\ benefit\ \$175|camanachd\ allowance\ benefits\ \$175|camanachd\ allowance\ benefit\ for\ grandparents|camanachd\ allowance\ benefits\ for\ grandparents|camanachd\ allowance\ benefit\ for\ toddlers|camanachd\ allowance\ benefits\ for\ toddlers|camanachd\ allowance\ benefit\ for\ infants|camanachd\ allowance\ benefits\ for\ infants|camanachd\ allowance\ benefit\ for\ babies|camanachd\ allowance\ benefits\ for\ babies|camanachd\ allowance\ benefit\ for\ teens|camanachd\ allowance\ benefits\ for\ teens|camanachd\ allowance\ benefit\ for\ teenagers|camanachd\ allowance\ benefits\ for\ teenagers|camanachd\ allowance\ benefit\ for\ adults|camanachd\ allowance\ benefits\ for\ adults|camanachd\ allowance\ benefit\ for\ women|camanachd\ allowance\ benefits\ for\ women|camanachd\ allowance\ benefit\ for\ men|camanachd\ allowance\ benefits\ for\ men|camanachd\ allowance\ benefit\ for\ girls|camanachd\ allowance\ benefits\ for\ girls|camanachd\ allowance\ benefit\ for\ boys|camanachd\ allowance\ benefits\ for\ boys|camanachd\ allowance\ benefit\ ticket|camanachd\ allowance\ benefits\ ticket|camanachd\ allowance\ benefits\ voucher|camanachd\ allowance\ benefit\ membership|camanachd\ allowance\ benefits\ membership|camanachd\ allowance\ benefit\ subscription|camanachd\ allowance\ benefits\ subscription|camanachd\ allowance\ benefit\ \$1500|camanachd\ allowance\ benefits\ \$1500|camanachd\ allowance\ benefit\ worth\ \$1500|camanachd\ allowance\ benefits\ worth\ \$1500|camanachd\ allowance\ benefit\ up\ to\ \$1500|camanachd\ allowance\ benefits\ up\ to\ \$1500|camanachd\ allowance\ benefit\ \$225|camanachd\ allowance\ benefits\ \$225|camanachd\ allowance\ benefit\ \$275|camanachd\ allowance\ benefits\ \$275|camanachd\ allowance\ benefit\ is\ included|camanachd\ allowance\ benefits\ are\ included|camanachd\ allowance\ benefit\ is\ provided|camanachd\ allowance\ benefits\ are\ provided|camanachd\ allowance\ benefit\ \-\ included|camanachd\ allowance\ benefits\ \-\ included|camanachd\ allowance\ benefit\ \-\ provided|camanachd\ allowance\ benefits\ \-\ provided|a\ monthly\ camanachd\ allowance\ benefit|a\ monthly\ camanachd\ allowance\ benefits|the\ monthly\ camanachd\ allowance\ benefit|camanachd\ allowance\ benefit\ per\ month|camanachd\ allowance\ benefits\ per\ month|camanachd\ allowance\ benefit\ per\ year|camanachd\ allowance\ benefits\ per\ year|camanachd\ allowance\ benefit\ \(worth\ \$100\)|camanachd\ allowance\ benefits\ \(worth\ \$100\)|camanachd\ allowance\ benefit\ \&\ more|camanachd\ allowance\ benefits\ \&\ more|camanachd\ allowance\ benefit\ from\ day\ one|camanachd\ allowance\ benefits\ from\ day\ one|camanachd\ allowance\ benefit\ for\ every\ employee|camanachd\ allowance\ benefits\ for\ every\ employee|camanachd\ allowance\ benefit\ for\ each\ employee|camanachd\ allowance\ benefits\ for\ each\ employee|camanachd\ allowance\ benefit\ for\ every\ worker|camanachd\ allowance\ benefits\ for\ every\ worker|camanachd\ allowance\ benefit\ for\ each\ worker|camanachd\ allowance\ benefits\ for\ each\ worker|camanachd\ allowance\ benefit\ for\ employee|camanachd\ allowance\ benefits\ for\ employee|camanachd\ allowance\ benefit\ for\ worker|camanachd\ allowance\ benefits\ for\ worker|camanachd\ allowance\ benefit\ for\ all\ the\ staff|camanachd\ allowance\ benefits\ for\ all\ the\ staff|camanachd\ allowance\ benefit\ for\ all\ the\ employees|camanachd\ allowance\ benefits\ for\ all\ the\ employees|camanachd\ allowance\ benefit\ perks|camanachd\ allowance\ benefits\ perks|camanachd\ allowance\ benefit\ weekly|camanachd\ allowance\ benefits\ weekly|camanachd\ allowance\ benefit\ \$700|camanachd\ allowance\ benefits\ \$700|camanachd\ allowance\ benefit\ \$500|camanachd\ allowance\ benefits\ \$500|camanachd\ allowance\ benefit\ worth\ \$950|camanachd\ allowance\ benefits\ worth\ \$950|camanachd\ allowance\ benefit\ worth\ \$700|camanachd\ allowance\ benefits\ worth\ \$700|camanachd\ allowance\ benefit\ up\ to\ \$700|camanachd\ allowance\ benefits\ up\ to\ \$700|camanachd\ allowance\ benefit\ for\ sons|camanachd\ allowance\ benefits\ for\ sons|camanachd\ allowance\ benefit\ for\ daughters|camanachd\ allowance\ benefits\ for\ daughters|camanachd\ allowance\ benefit\ for\ siblings|camanachd\ allowance\ benefits\ for\ siblings|camanachd\ allowance\ benefit\ for\ brothers|camanachd\ allowance\ benefits\ for\ brothers|camanachd\ allowance\ benefit\ for\ sisters|camanachd\ allowance\ benefits\ for\ sisters|camanachd\ allowance\ benefit\ for\ husbands|camanachd\ allowance\ benefits\ for\ husbands|camanachd\ allowance\ benefit\ for\ wives|camanachd\ allowance\ benefits\ for\ wives|camanachd\ allowance\ benefit\ for\ grandchildren|camanachd\ allowance\ benefits\ for\ grandchildren|camanachd\ allowance\ benefit\ for\ nieces|camanachd\ allowance\ benefits\ for\ nieces|camanachd\ allowance\ benefit\ for\ nephews|camanachd\ allowance\ benefits\ for\ nephews|camanachd\ allowance\ benefit\ for\ uncles|camanachd\ allowance\ benefits\ for\ uncles|camanachd\ allowance\ benefit\ for\ aunts|camanachd\ allowance\ benefits\ for\ aunts|camanachd\ allowance\ benefit\ for\ cousins|camanachd\ allowance\ benefits\ for\ cousins|camanachd\ allowance\ benefit\ wallet|camanachd\ allowance\ benefits\ wallet|camanachd\ allowance\ benefit\ gift|camanachd\ allowance\ benefits\ gift|camanachd\ allowance\ benefit\ coupon|camanachd\ allowance\ benefits\ coupon|camanachd\ allowance\ benefit\ deal|camanachd\ allowance\ benefits\ deal|camanachd\ allowance\ benefit\ credit\ card|camanachd\ allowance\ benefits\ credit\ card|camanachd\ allowance\ benefit\ gift\ card|camanachd\ allowance\ benefits\ gift\ card|camanachd\ allowance\ benefit\ \$2000|camanachd\ allowance\ benefits\ \$2000|camanachd\ allowance\ benefit\ worth\ \$2000|camanachd\ allowance\ benefits\ worth\ \$2000|camanachd\ allowance\ benefit\ up\ to\ \$2000|camanachd\ allowance\ benefits\ up\ to\ \$2000|camanachd\ allowance\ benefit\ \$325|camanachd\ allowance\ benefits\ \$325|camanachd\ allowance\ benefit\ \$375|camanachd\ allowance\ benefits\ \$375|camanachd\ allowance\ benefit…|camanachd\ allowance\ benefits…|camanachd\ allowance\ benefit\ …|camanachd\ allowance\ benefits\ …|camanachd\ allowance\ benefit\-|camanachd\ allowance\ benefits\-|camanachd\ allowance\ benefit\ \-|camanachd\ allowance\ benefits\ \-|camanachd\ allowance\ benefit–|camanachd\ allowance\ benefits–|camanachd\ allowance\ benefit—|camanachd\ allowance\ benefits—|camanachd\ allowance\ benefit\ wallet\ for\ employees|camanachd\ allowance\ benefits\ wallet\ for\ employees|camanachd\ allowance\ benefit\ wallet\ for\ staff|camanachd\ allowance\ benefits\ wallet\ for\ staff|camanachd\ allowance\ benefit\ for\ in\-laws|camanachd\ allowance\ benefits\ for\ in\-laws|camanachd\ allowance\ benefit\ for\ stepchildren|camanachd\ allowance\ benefits\ for\ stepchildren|camanachd\ allowance\ benefit\ for\ stepkids|camanachd\ allowance\ benefits\ for\ stepkids|camanachd\ allowance\ benefit\ for\ foster\ children|camanachd\ allowance\ benefits\ for\ foster\ children|camanachd\ allowance\ benefit\ for\ adopted\ children|camanachd\ allowance\ benefits\ for\ adopted\ children|camanachd\ allowance\ benefit\ for\ godchildren|camanachd\ allowance\ benefits\ for\ godchildren|camanachd\ allowance\ benefit\ for\ grandsons|camanachd\ allowance\ benefits\ for\ grandsons|camanachd\ allowance\ benefit\ for\ granddaughters|camanachd\ allowance\ benefits\ for\ granddaughters|camanachd\ allowance\ benefit\ for\ great\-grandchildren|camanachd\ allowance\ benefits\ for\ great\-grandchildren|camanachd\ allowance\ benefit\ for\ parents\-in\-law|camanachd\ allowance\ benefits\ for\ parents\-in\-law|camanachd\ allowance\ benefit\ for\ mothers\-in\-law|camanachd\ allowance\ benefits\ for\ mothers\-in\-law|camanachd\ allowance\ benefit\ for\ fathers\-in\-law|camanachd\ allowance\ benefits\ for\ fathers\-in\-law|camanachd\ allowance\ benefit\ for\ sisters\-in\-law|camanachd\ allowance\ benefits\ for\ sisters\-in\-law|camanachd\ allowance\ benefit\ for\ brothers\-in\-law|camanachd\ allowance\ benefits\ for\ brothers\-in\-law|camanachd\ allowance\ benefit\ check|camanachd\ allowance\ benefits\ check|camanachd\ allowance\ benefit\ payout|camanachd\ allowance\ benefits\ payout|camanachd\ allowance\ benefit\ app|camanachd\ allowance\ benefits\ app|camanachd\ allowance\ benefit\ portal|camanachd\ allowance\ benefits\ portal|camanachd\ allowance\ benefit\ account|camanachd\ allowance\ benefits\ account|camanachd\ allowance\ benefit\ balance|camanachd\ allowance\ benefits\ balance|camanachd\ allowance\ benefit\ \$2500|camanachd\ allowance\ benefits\ \$2500|camanachd\ allowance\ benefit\ worth\ \$2500|camanachd\ allowance\ benefits\ worth\ \$2500|camanachd\ allowance\ benefit\ up\ to\ \$2500|camanachd\ allowance\ benefits\ up\ to\ \$2500|camanachd\ allowance\ benefit\ \$100|camanachd\ allowance\ benefits\ \$100|camanachd\ allowance\ benefit\ \$425|camanachd\ allowance\ benefits\ \$425|camanachd\ allowance\ benefit\ \$475|camanachd\ allowance\ benefits\ \$475|camanachd\ allowance\ benefit\ each\ month|camanachd\ allowance\ benefits\ each\ month|camanachd\ allowance\ benefit\ every\ month|camanachd\ allowance\ benefits\ every\ month|camanachd\ allowance\ benefit\ each\ year|camanachd\ allowance\ benefits\ each\ year|camanachd\ allowance\ benefit\ every\ year|camanachd\ allowance\ benefits\ every\ year|camanachd\ allowance\ benefit\ each\ week|camanachd\ allowance\ benefits\ each\ week|camanachd\ allowance\ benefit\ every\ week|camanachd\ allowance\ benefits\ every\ week|camanachd\ allowance\ benefit\ each\ day|camanachd\ allowance\ benefits\ each\ day|camanachd\ allowance\ benefit\ every\ day|camanachd\ allowance\ benefits\ every\ day|camanachd\ allowance\ benefit\ per\ week|camanachd\ allowance\ benefits\ per\ week|camanachd\ allowance\ benefit\ per\ day|camanachd\ allowance\ benefits\ per\ day|camanachd\ allowance\ benefit;|camanachd\ allowance\ benefits;|camanachd\ allowance\ benefit,|camanachd\ allowance\ benefits,|camanachd\ allowance\ benefit\ check\ for\ employees|camanachd\ allowance\ benefits\ check\ for\ employees|camanachd\ allowance\ benefit\ account\ for\ staff|camanachd\ allowance\ benefits\ account\ for\ staff|free\ camanachd\ allowance\ benefits\ for\ all\ staff|free\ camanachd\ allowance\ benefit\ for\ all\ employees|free\ camanachd\ allowance\ benefits\ for\ all\ employees|free\ camanachd\ allowance\ benefits\ for\ team|free\ camanachd\ allowance\ benefit\ for\ volunteers|free\ camanachd\ allowance\ benefits\ for\ volunteers|free\ camanachd\ allowance\ benefit\ for\ workers|free\ camanachd\ allowance\ benefits\ for\ workers|free\ camanachd\ allowance\ benefit\ for\ everyone|free\ camanachd\ allowance\ benefits\ for\ everyone|free\ camanachd\ allowance\ benefit\ for\ team\ members|free\ camanachd\ allowance\ benefits\ for\ team\ members|free\ camanachd\ allowance\ benefit\ for\ colleagues|free\ camanachd\ allowance\ benefits\ for\ colleagues|includes\ camanachd\ allowance\ benefit\ for\ staff|includes\ camanachd\ allowance\ benefits\ for\ staff|includes\ camanachd\ allowance\ benefit\ for\ employees|includes\ camanachd\ allowance\ benefits\ for\ employees|includes\ camanachd\ allowance\ benefit\ for\ all\ staff|includes\ camanachd\ allowance\ benefits\ for\ all\ staff|includes\ camanachd\ allowance\ benefit\ for\ all\ employees|includes\ camanachd\ allowance\ benefits\ for\ all\ employees|includes\ camanachd\ allowance\ benefit\ for\ team|includes\ camanachd\ allowance\ benefits\ for\ team|includes\ camanachd\ allowance\ benefit\ for\ volunteers|includes\ camanachd\ allowance\ benefits\ for\ volunteers|includes\ camanachd\ allowance\ benefit\ for\ workers|includes\ camanachd\ allowance\ benefits\ for\ workers|includes\ camanachd\ allowance\ benefit\ for\ everyone|includes\ camanachd\ allowance\ benefits\ for\ everyone|includes\ camanachd\ allowance\ benefit\ for\ team\ members|includes\ camanachd\ allowance\ benefits\ for\ team\ members|includes\ camanachd\ allowance\ benefit\ for\ colleagues|includes\ camanachd\ allowance\ benefits\ for\ colleagues|with\ camanachd\ allowance\ benefit\ for\ staff|with\ camanachd\ allowance\ benefits\ for\ staff|with\ camanachd\ allowance\ benefit\ for\ employees|with\ camanachd\ allowance\ benefits\ for\ employees|with\ camanachd\ allowance\ benefit\ for\ all\ staff|with\ camanachd\ allowance\ benefits\ for\ all\ staff|with\ camanachd\ allowance\ benefit\ for\ all\ employees|with\ camanachd\ allowance\ benefits\ for\ all\ employees|with\ camanachd\ allowance\ benefit\ for\ team|with\ camanachd\ allowance\ benefits\ for\ team|with\ camanachd\ allowance\ benefit\ for\ volunteers|with\ camanachd\ allowance\ benefits\ for\ volunteers|with\ camanachd\ allowance\ benefit\ for\ workers|with\ camanachd\ allowance\ benefits\ for\ workers|with\ camanachd\ allowance\ benefit\ for\ everyone|with\ camanachd\ allowance\ benefits\ for\ everyone|with\ camanachd\ allowance\ benefit\ for\ team\ members|with\ camanachd\ allowance\ benefits\ for\ team\ members|with\ camanachd\ allowance\ benefit\ for\ colleagues|with\ camanachd\ allowance\ benefits\ for\ colleagues|our\ camanachd\ allowance\ benefits\ for\ employees|our\ camanachd\ allowance\ benefit\ for\ all\ staff|our\ camanachd\ allowance\ benefits\ for\ all\ staff|our\ camanachd\ allowance\ benefit\ for\ all\ employees|our\ camanachd\ allowance\ benefits\ for\ all\ employees|our\ camanachd\ allowance\ benefits\ for\ team|our\ camanachd\ allowance\ benefit\ for\ volunteers|our\ camanachd\ allowance\ benefits\ for\ volunteers|our\ camanachd\ allowance\ benefit\ for\ workers|our\ camanachd\ allowance\ benefits\ for\ workers|our\ camanachd\ allowance\ benefit\ for\ everyone|our\ camanachd\ allowance\ benefits\ for\ everyone|our\ camanachd\ allowance\ benefit\ for\ team\ members|our\ camanachd\ allowance\ benefits\ for\ team\ members|our\ camanachd\ allowance\ benefit\ for\ colleagues|our\ camanachd\ allowance\ benefits\ for\ colleagues|your\ camanachd\ allowance\ benefits\ for\ staff|your\ camanachd\ allowance\ benefit\ for\ employees|your\ camanachd\ allowance\ benefits\ for\ employees|your\ camanachd\ allowance\ benefit\ for\ all\ staff|your\ camanachd\ allowance\ benefits\ for\ all\ staff|your\ camanachd\ allowance\ benefit\ for\ all\ employees|your\ camanachd\ allowance\ benefits\ for\ all\ employees|your\ camanachd\ allowance\ benefit\ for\ team|your\ camanachd\ allowance\ benefits\ for\ team|your\ camanachd\ allowance\ benefit\ for\ volunteers|your\ camanachd\ allowance\ benefits\ for\ volunteers|your\ camanachd\ allowance\ benefit\ for\ workers|your\ camanachd\ allowance\ benefits\ for\ workers|your\ camanachd\ allowance\ benefit\ for\ everyone|your\ camanachd\ allowance\ benefits\ for\ everyone|your\ camanachd\ allowance\ benefit\ for\ team\ members|your\ camanachd\ allowance\ benefits\ for\ team\ members|your\ camanachd\ allowance\ benefit\ for\ colleagues|your\ camanachd\ allowance\ benefits\ for\ colleagues|camanachd\ allowance\ benefit\ for\ widows|camanachd\ allowance\ benefits\ for\ widows|camanachd\ allowance\ benefit\ for\ widowers|camanachd\ allowance\ benefits\ for\ widowers|camanachd\ allowance\ benefit\ for\ orphans|camanachd\ allowance\ benefits\ for\ orphans|camanachd\ allowance\ benefit\ for\ foster\ parents|camanachd\ allowance\ benefits\ for\ foster\ parents|camanachd\ allowance\ benefit\ for\ single\ parents|camanachd\ allowance\ benefits\ for\ single\ parents|camanachd\ allowance\ benefit\ for\ new\ parents|camanachd\ allowance\ benefits\ for\ new\ parents|camanachd\ allowance\ benefit\ for\ expecting\ mothers|camanachd\ allowance\ benefits\ for\ expecting\ mothers|camanachd\ allowance\ benefit\ for\ pregnant\ women|camanachd\ allowance\ benefits\ for\ pregnant\ women|camanachd\ allowance\ benefit\ helpline|camanachd\ allowance\ benefits\ helpline|camanachd\ allowance\ benefit\ hotline|camanachd\ allowance\ benefits\ hotline|camanachd\ allowance\ benefit\ center|camanachd\ allowance\ benefits\ center|camanachd\ allowance\ benefit\ centre|camanachd\ allowance\ benefits\ centre|camanachd\ allowance\ benefit\ office|camanachd\ allowance\ benefits\ office|camanachd\ allowance\ benefit\ desk|camanachd\ allowance\ benefits\ desk|camanachd\ allowance\ benefit\ line|camanachd\ allowance\ benefits\ line|camanachd\ allowance\ benefit\ \$3000|camanachd\ allowance\ benefits\ \$3000|camanachd\ allowance\ benefit\ worth\ \$3000|camanachd\ allowance\ benefits\ worth\ \$3000|camanachd\ allowance\ benefit\ up\ to\ \$3000|camanachd\ allowance\ benefits\ up\ to\ \$3000|camanachd\ allowance\ benefit\ \$525|camanachd\ allowance\ benefits\ \$525|camanachd\ allowance\ benefit\ \$575|camanachd\ allowance\ benefits\ \$575|camanachd\ allowance\ benefit\ twice\ a\ month|camanachd\ allowance\ benefits\ twice\ a\ month|camanachd\ allowance\ benefit\ twice\ a\ year|camanachd\ allowance\ benefits\ twice\ a\ year|camanachd\ allowance\ benefit\ once\ a\ month|camanachd\ allowance\ benefits\ once\ a\ month|camanachd\ allowance\ benefit\ once\ a\ year|camanachd\ allowance\ benefits\ once\ a\ year|camanachd\ allowance\ benefit\.\.|camanachd\ allowance\ benefits\.\.|free\ camanachd\-allowance\ benefit|free\ camanachd\-allowance\ benefits|includes\ camanachd\-allowance\ benefit|includes\ camanachd\-allowance\ benefits|with\ camanachd\-allowance\ benefit|with\ camanachd\-allowance\ benefits|our\ camanachd\-allowance\ benefit|our\ camanachd\-allowance\ benefits|your\ camanachd\-allowance\ benefit|your\ camanachd\-allowance\ benefits|a\ camanachd\-allowance\ benefits|the\ camanachd\-allowance\ benefit|monthly\ camanachd\-allowance\ benefit|monthly\ camanachd\-allowance\ benefits|annual\ camanachd\-allowance\ benefit|annual\ camanachd\-allowance\ benefits|generous\ camanachd\-allowance\ benefit|generous\ camanachd\-allowance\ benefits|paid\ camanachd\-allowance\ benefit|paid\ camanachd\-allowance\ benefits|camanachd\-allowance\ benefits\ for\ employees|camanachd\-allowance\ benefits\ for\ all\ staff|camanachd\-allowance\ benefits\ for\ all\ employees|camanachd\-allowance\ benefits\ for\ team|camanachd\-allowance\ benefit\ for\ volunteers|camanachd\-allowance\ benefits\ for\ volunteers|camanachd\-allowance\ benefit\ for\ workers|camanachd\-allowance\ benefits\ for\ workers|camanachd\-allowance\ benefit\ for\ everyone|camanachd\-allowance\ benefits\ for\ everyone|camanachd\-allowance\ benefit\ for\ team\ members|camanachd\-allowance\ benefits\ for\ team\ members|camanachd\-allowance\ benefit\ for\ colleagues|camanachd\-allowance\ benefits\ for\ colleagues|camanachd\-allowance\ benefit\ for\ contractors|camanachd\-allowance\ benefits\ for\ contractors|camanachd\-allowance\ benefit\ for\ interns|camanachd\-allowance\ benefits\ for\ interns|camanachd\-allowance\ benefit\ package|camanachd\-allowance\ benefits\ package|camanachd\-allowance\ benefit\ scheme|camanachd\-allowance\ benefits\ scheme|camanachd\-allowance\ benefit\ policy|camanachd\-allowance\ benefits\ policy|camanachd\-allowance\ benefit\ perk|camanachd\-allowance\ benefits\ perk|camanachd\-allowance\ benefit\ options|camanachd\-allowance\ benefits\ options|camanachd\ allowance\ benefit\ \$3500|camanachd\ allowance\ benefits\ \$3500|camanachd\ allowance\ benefit\ worth\ \$3500|camanachd\ allowance\ benefits\ worth\ \$3500|camanachd\ allowance\ benefit\ up\ to\ \$3500|camanachd\ allowance\ benefits\ up\ to\ \$3500|camanachd\ allowance\ benefit\ \$625|camanachd\ allowance\ benefits\ \$625|camanachd\ allowance\ benefit\ \$675|camanachd\ allowance\ benefits\ \$675|camanachd\ allowance\ benefit\ for\ stepparents|camanachd\ allowance\ benefits\ for\ stepparents|camanachd\ allowance\ benefit\ for\ stepmothers|camanachd\ allowance\ benefits\ for\ stepmothers|camanachd\ allowance\ benefit\ for\ stepfathers|camanachd\ allowance\ benefits\ for\ stepfathers|camanachd\ allowance\ benefit\ for\ godparents|camanachd\ allowance\ benefits\ for\ godparents|camanachd\ allowance\ benefit\ for\ godmothers|camanachd\ allowance\ benefits\ for\ godmothers|camanachd\ allowance\ benefit\ for\ godfathers|camanachd\ allowance\ benefits\ for\ godfathers|camanachd\ allowance\ benefit\ for\ boyfriends|camanachd\ allowance\ benefits\ for\ boyfriends|camanachd\ allowance\ benefit\ for\ girlfriends|camanachd\ allowance\ benefits\ for\ girlfriends|camanachd\ allowance\ benefit\ marketplace|camanachd\ allowance\ benefits\ marketplace|camanachd\ allowance\ benefit\ store|camanachd\ allowance\ benefits\ store|camanachd\ allowance\ benefit\ shop|camanachd\ allowance\ benefits\ shop|camanachd\ allowance\ benefit\ catalog|camanachd\ allowance\ benefits\ catalog|camanachd\ allowance\ benefit\ catalogue|camanachd\ allowance\ benefits\ catalogue|camanachd\ allowance\ benefit\ directory|camanachd\ allowance\ benefits\ directory|camanachd\ allowance\ benefit\ guide|camanachd\ allowance\ benefits\ guide|camanachd\ allowance\ benefit\ handbook|camanachd\ allowance\ benefits\ handbook|camanachd\ allowance\ benefit\ every\ other\ month|camanachd\ allowance\ benefits\ every\ other\ month|camanachd\ allowance\ benefit\ every\ other\ year|camanachd\ allowance\ benefits\ every\ other\ year|camanachd\ allowance\ benefit\ every\ other\ week|camanachd\ allowance\ benefits\ every\ other\ week|camanachd\ allowance\ benefit\ twice\ weekly|camanachd\ allowance\ benefits\ twice\ weekly|camanachd\ allowance\ benefit\ twice\ monthly|camanachd\ allowance\ benefits\ twice\ monthly|camanachd\ allowance\ benefit\ twice\ yearly|camanachd\ allowance\ benefits\ twice\ yearly|camanachd\ allowance\ benefit\ once\ weekly|camanachd\ allowance\ benefits\ once\ weekly|camanachd\ allowance\ benefits\.\.\.|"camanachd\ allowance\ benefit"|"camanachd\ allowance\ benefits"|'camanachd\ allowance\ benefit'|'camanachd\ allowance\ benefits'|“camanachd\ allowance\ benefit”|“camanachd\ allowance\ benefits”|‘camanachd\ allowance\ benefit’|‘camanachd\ allowance\ benefits’|\[camanachd\ allowance\ benefit\]|\[camanachd\ allowance\ benefits\]|\{camanachd\ allowance\ benefit\}|\{camanachd\ allowance\ benefits\}|«camanachd\ allowance\ benefit»|«camanachd\ allowance\ benefits»|\(camanachd\ allowance\ benefit|\(camanachd\ allowance\ benefits|\[camanachd\ allowance\ benefit|\[camanachd\ allowance\ benefits|camanachd​\ allowance\ benefit|camanachd​\ allowance\ benefits|camanachd\ allowance\ bene​fit|camanachd\ allowance\ bene​fits|camanachd‌\ allowance\ benefit|camanachd‌\ allowance\ benefits|camanachd\ allowance\ bene‌fit|camanachd\ allowance\ bene‌fits|camanachd‍\ allowance\ benefit|camanachd‍\ allowance\ benefits|camanachd\ allowance\ bene‍fit|camanachd\ allowance\ bene‍fits|camanachd­\ allowance\ benefit|camanachd­\ allowance\ benefits|camanachd\ allowance\ bene­fit|camanachd\ allowance\ bene­fits|camanachd⁠\ allowance\ benefit|camanachd⁠\ allowance\ benefits|camanachd\ allowance\ bene⁠fit|camanachd\ allowance\ bene⁠fits|camanachd﻿\ allowance\ benefit|camanachd﻿\ allowance\ benefits|camanachd\ allowance\ bene﻿fit|camanachd\ allowance\ bene﻿fits|camanachd\ allowance\ benefit\ \&\ perks|camanachd\ allowance\ benefits\ \&\ perks|camanachd\ allowance\ benefit\ \+\ perks|camanachd\ allowance\ benefits\ \+\ perks|camanachd\ allowance\ benefit\ \&\ benefits|camanachd\ allowance\ benefits\ \&\ benefits|camanachd\ allowance\ benefit\ \+\ benefits|camanachd\ allowance\ benefits\ \+\ benefits|camanachd\ allowance\ benefit\ \&\ extras|camanachd\ allowance\ benefits\ \&\ extras|camanachd\ allowance\ benefit\ \+\ extras|camanachd\ allowance\ benefits\ \+\ extras|plus\ camanachd\ allowance\ benefit|plus\ camanachd\ allowance\ benefits|plus\ camanachd\ allowance\ benefit\ program|plus\ camanachd\ allowance\ benefits\ program|also\ camanachd\ allowance\ benefit|also\ camanachd\ allowance\ benefits|also\ camanachd\ allowance\ benefit\ program|also\ camanachd\ allowance\ benefits\ program|our\ camanachd\ allowance\ benefit\ scheme|our\ camanachd\ allowance\ benefits\ scheme|our\ camanachd\ allowance\ benefit\ perk|our\ camanachd\ allowance\ benefits\ perk|your\ camanachd\ allowance\ benefits\ program|your\ camanachd\ allowance\ benefits\ plan|your\ camanachd\ allowance\ benefit\ package|your\ camanachd\ allowance\ benefits\ package|your\ camanachd\ allowance\ benefit\ scheme|your\ camanachd\ allowance\ benefits\ scheme|your\ camanachd\ allowance\ benefit\ perk|your\ camanachd\ allowance\ benefits\ perk|the\ camanachd\ allowance\ benefits\ program|the\ camanachd\ allowance\ benefits\ scheme|the\ camanachd\ allowance\ benefits\ perk|a\ camanachd\ allowance\ benefits\ scheme|a\ camanachd\ allowance\ benefits\ perk|free\ camanachd\ allowance\ benefit\ package|free\ camanachd\ allowance\ benefits\ package|free\ camanachd\ allowance\ benefit\ scheme|free\ camanachd\ allowance\ benefits\ scheme|free\ camanachd\ allowance\ benefit\ perk|free\ camanachd\ allowance\ benefits\ perk|staff\ camanachd\ allowance\ benefits\ program|staff\ camanachd\ allowance\ benefit\ plan|staff\ camanachd\ allowance\ benefits\ plan|staff\ camanachd\ allowance\ benefit\ package|staff\ camanachd\ allowance\ benefits\ package|staff\ camanachd\ allowance\ benefit\ scheme|staff\ camanachd\ allowance\ benefits\ scheme|staff\ camanachd\ allowance\ benefit\ perk|staff\ camanachd\ allowance\ benefits\ perk|employee\ camanachd\ allowance\ benefits\ plan|employee\ camanachd\ allowance\ benefit\ package|employee\ camanachd\ allowance\ benefits\ package|employee\ camanachd\ allowance\ benefit\ scheme|employee\ camanachd\ allowance\ benefits\ scheme|employee\ camanachd\ allowance\ benefit\ perk|employee\ camanachd\ allowance\ benefits\ perk|monthly\ camanachd\ allowance\ benefit\ scheme|monthly\ camanachd\ allowance\ benefits\ scheme|monthly\ camanachd\ allowance\ benefit\ perk|monthly\ camanachd\ allowance\ benefits\ perk|annual\ camanachd\ allowance\ benefits\ program|annual\ camanachd\ allowance\ benefits\ plan|annual\ camanachd\ allowance\ benefits\ package|annual\ camanachd\ allowance\ benefit\ scheme|annual\ camanachd\ allowance\ benefits\ scheme|annual\ camanachd\ allowance\ benefit\ perk|annual\ camanachd\ allowance\ benefits\ perk|generous\ camanachd\ allowance\ benefits\ plan|generous\ camanachd\ allowance\ benefits\ package|generous\ camanachd\ allowance\ benefit\ scheme|generous\ camanachd\ allowance\ benefits\ scheme|generous\ camanachd\ allowance\ benefit\ perk|generous\ camanachd\ allowance\ benefits\ perk|paid\ camanachd\ allowance\ benefit\ program|paid\ camanachd\ allowance\ benefits\ program|paid\ camanachd\ allowance\ benefit\ plan|paid\ camanachd\ allowance\ benefits\ plan|paid\ camanachd\ allowance\ benefit\ package|paid\ camanachd\ allowance\ benefits\ package|paid\ camanachd\ allowance\ benefit\ scheme|paid\ camanachd\ allowance\ benefits\ scheme|paid\ camanachd\ allowance\ benefit\ perk|paid\ camanachd\ allowance\ benefits\ perk|includes\ camanachd\ allowance\ benefit\ program|includes\ camanachd\ allowance\ benefits\ program|includes\ camanachd\ allowance\ benefit\ plan|includes\ camanachd\ allowance\ benefits\ plan|includes\ camanachd\ allowance\ benefit\ package|includes\ camanachd\ allowance\ benefits\ package|includes\ camanachd\ allowance\ benefit\ scheme|includes\ camanachd\ allowance\ benefits\ scheme|includes\ camanachd\ allowance\ benefit\ perk|includes\ camanachd\ allowance\ benefits\ perk|with\ camanachd\ allowance\ benefit\ program|with\ camanachd\ allowance\ benefits\ program|with\ camanachd\ allowance\ benefit\ plan|with\ camanachd\ allowance\ benefits\ plan|with\ camanachd\ allowance\ benefit\ package|with\ camanachd\ allowance\ benefits\ package|with\ camanachd\ allowance\ benefit\ scheme|with\ camanachd\ allowance\ benefits\ scheme|with\ camanachd\ allowance\ benefit\ perk|with\ camanachd\ allowance\ benefits\ perk|camanachd\ allowance\ benefit\ for\ fiances|camanachd\ allowance\ benefits\ for\ fiances|camanachd\ allowance\ benefit\ for\ fiancees|camanachd\ allowance\ benefits\ for\ fiancees|camanachd\ allowance\ benefit\ for\ roommates|camanachd\ allowance\ benefits\ for\ roommates|camanachd\ allowance\ benefit\ for\ housemates|camanachd\ allowance\ benefits\ for\ housemates|camanachd\ allowance\ benefit\ for\ neighbors|camanachd\ allowance\ benefits\ for\ neighbors|camanachd\ allowance\ benefit\ for\ neighbours|camanachd\ allowance\ benefits\ for\ neighbours|camanachd\ allowance\ benefit\ for\ guests|camanachd\ allowance\ benefits\ for\ guests|camanachd\ allowance\ benefit\ for\ visitors|camanachd\ allowance\ benefits\ for\ visitors|camanachd\ allowance\ benefit\ lounge|camanachd\ allowance\ benefits\ lounge|camanachd\ allowance\ benefit\ room|camanachd\ allowance\ benefits\ room|camanachd\ allowance\ benefit\ space|camanachd\ allowance\ benefits\ space|camanachd\ allowance\ benefit\ area|camanachd\ allowance\ benefits\ area|camanachd\ allowance\ benefit\ zone|camanachd\ allowance\ benefits\ zone|camanachd\ allowance\ benefit\ corner|camanachd\ allowance\ benefits\ corner|camanachd\ allowance\ benefit\ hub|camanachd\ allowance\ benefits\ hub|camanachd\ allowance\ benefit\ club|camanachd\ allowance\ benefits\ club|camanachd\ allowance\ benefit\ \$4000|camanachd\ allowance\ benefits\ \$4000|camanachd\ allowance\ benefit\ worth\ \$4000|camanachd\ allowance\ benefits\ worth\ \$4000|camanachd\ allowance\ benefit\ up\ to\ \$4000|camanachd\ allowance\ benefits\ up\ to\ \$4000|camanachd\ allowance\ benefit\ \$725|camanachd\ allowance\ benefits\ \$725|camanachd\ allowance\ benefit\ \$775|camanachd\ allowance\ benefits\ \$775|camanachd\ allowance\ benefit\ every\ fortnight|camanachd\ allowance\ benefits\ every\ fortnight|camanachd\ allowance\ benefit\ fortnightly|camanachd\ allowance\ benefits\ fortnightly|camanachd\ allowance\ benefit\ biweekly|camanachd\ allowance\ benefits\ biweekly|camanachd\ allowance\ benefit\ every\ two\ weeks|camanachd\ allowance\ benefits\ every\ two\ weeks|camanachd\ allowance\ benefit\ every\ two\ months|camanachd\ allowance\ benefits\ every\ two\ months|camanachd\ allowance\ benefit\~|camanachd\ allowance\ benefits\~|camanachd\ allowance\ benefit\*|camanachd\ allowance\ benefits\*|camanachd\ allowance\ benefit\ for\ landlords|camanachd\ allowance\ benefits\ for\ landlords|camanachd\ allowance\ benefit\ for\ landladies|camanachd\ allowance\ benefits\ for\ landladies|camanachd\ allowance\ benefit\ for\ tenants|camanachd\ allowance\ benefits\ for\ tenants|camanachd\ allowance\ benefit\ for\ renters|camanachd\ allowance\ benefits\ for\ renters|camanachd\ allowance\ benefit\ for\ homeowners|camanachd\ allowance\ benefits\ for\ homeowners|camanachd\ allowance\ benefit\ for\ residents|camanachd\ allowance\ benefits\ for\ residents|camanachd\ allowance\ benefit\ for\ occupants|camanachd\ allowance\ benefits\ for\ occupants|camanachd\ allowance\ benefit\ for\ dwellers|camanachd\ allowance\ benefits\ for\ dwellers|camanachd\ allowance\ benefit\ for\ lodgers|camanachd\ allowance\ benefits\ for\ lodgers|camanachd\ allowance\ benefit\ for\ boarders|camanachd\ allowance\ benefits\ for\ boarders|camanachd\ allowance\ benefit\ arena|camanachd\ allowance\ benefits\ arena|camanachd\ allowance\ benefit\ stadium|camanachd\ allowance\ benefits\ stadium|camanachd\ allowance\ benefit\ venue|camanachd\ allowance\ benefits\ venue|camanachd\ allowance\ benefit\ campus|camanachd\ allowance\ benefits\ campus|camanachd\ allowance\ benefit\ facility|camanachd\ allowance\ benefits\ facility|camanachd\ allowance\ benefit\ complex|camanachd\ allowance\ benefits\ complex|camanachd\ allowance\ benefit\ pavilion|camanachd\ allowance\ benefits\ pavilion|camanachd\ allowance\ benefit\ terrace|camanachd\ allowance\ benefits\ terrace|camanachd\ allowance\ benefit\ balcony|camanachd\ allowance\ benefits\ balcony|camanachd\ allowance\ benefit\ deck|camanachd\ allowance\ benefits\ deck|camanachd\ allowance\ benefit\ patio|camanachd\ allowance\ benefits\ patio|camanachd\ allowance\ benefit\ \$4500|camanachd\ allowance\ benefits\ \$4500|camanachd\ allowance\ benefit\ worth\ \$4500|camanachd\ allowance\ benefits\ worth\ \$4500|camanachd\ allowance\ benefit\ up\ to\ \$4500|camanachd\ allowance\ benefits\ up\ to\ \$4500|camanachd\ allowance\ benefit\ \$825|camanachd\ allowance\ benefits\ \$825|camanachd\ allowance\ benefit\ \$875|camanachd\ allowance\ benefits\ \$875|camanachd\ allowance\ benefit\ each\ quarter|camanachd\ allowance\ benefits\ each\ quarter|camanachd\ allowance\ benefit\ per\ quarter|camanachd\ allowance\ benefits\ per\ quarter|camanachd\ allowance\ benefit\ every\ semester|camanachd\ allowance\ benefits\ every\ semester|camanachd\ allowance\ benefit\ each\ semester|camanachd\ allowance\ benefits\ each\ semester|camanachd\ allowance\ benefit\ per\ semester|camanachd\ allowance\ benefits\ per\ semester|camanachd\ allowance\ benefit\ every\ trimester|camanachd\ allowance\ benefits\ every\ trimester|camanachd\ allowance\ benefit\^|camanachd\ allowance\ benefits\^|camanachd\ allowance\ benefit\#|camanachd\ allowance\ benefits\#|camanachd\ allowance\ benefit@|camanachd\ allowance\ benefits@|•camanachd\ allowance\ benefit|•camanachd\ allowance\ benefits|\*\ camanachd\ allowance\ benefit|\*\ camanachd\ allowance\ benefits|>\ camanachd\ allowance\ benefit|>\ camanachd\ allowance\ benefits|—\ camanachd\ allowance\ benefit|—\ camanachd\ allowance\ benefits|–\ camanachd\ allowance\ benefit|–\ camanachd\ allowance\ benefits|enjoy\ camanachd\ allowance\ benefit|enjoy\ camanachd\ allowance\ benefits|enjoy\ camanachd\ allowance\ benefit\ program|enjoy\ camanachd\ allowance\ benefits\ program|get\ camanachd\ allowance\ benefit|get\ camanachd\ allowance\ benefits|get\ camanachd\ allowance\ benefit\ program|get\ camanachd\ allowance\ benefits\ program|receive\ camanachd\ allowance\ benefit|receive\ camanachd\ allowance\ benefits|receive\ camanachd\ allowance\ benefit\ program|receive\ camanachd\ allowance\ benefits\ program|offering\ camanachd\ allowance\ benefit|offering\ camanachd\ allowance\ benefits|offering\ camanachd\ allowance\ benefit\ program|offering\ camanachd\ allowance\ benefits\ program|providing\ camanachd\ allowance\ benefit|providing\ camanachd\ allowance\ benefits|providing\ camanachd\ allowance\ benefit\ program|providing\ camanachd\ allowance\ benefits\ program|featuring\ camanachd\ allowance\ benefit|featuring\ camanachd\ allowance\ benefits|featuring\ camanachd\ allowance\ benefit\ program|featuring\ camanachd\ allowance\ benefits\ program|camanachd\ allowance\ benefit\ \&\ rewards|camanachd\ allowance\ benefits\ \&\ rewards|camanachd\ allowance\ benefit\ \+\ rewards|camanachd\ allowance\ benefits\ \+\ rewards|camanachd\ allowance\ benefit\ \&\ savings|camanachd\ allowance\ benefits\ \&\ savings|camanachd\ allowance\ benefit\ \+\ savings|camanachd\ allowance\ benefits\ \+\ savings|camanachd\ allowance\ benefit\ \&\ discounts|camanachd\ allowance\ benefits\ \&\ discounts|camanachd\ allowance\ benefit\ \+\ discounts|camanachd\ allowance\ benefits\ \+\ discounts|‹camanachd\ allowance\ benefit›|‹camanachd\ allowance\ benefits›|„camanachd\ allowance\ benefit“|„camanachd\ allowance\ benefits“|〈camanachd\ allowance\ benefit〉|〈camanachd\ allowance\ benefits〉|​camanachd\ allowance\ benefit|​camanachd\ allowance\ benefits|camanachd\ allowance\ benefit​|camanachd\ allowance\ benefits​|⁠camanachd\ allowance\ benefit|⁠camanachd\ allowance\ benefits|camanachd\ allowance\ benefit⁠|camanachd\ allowance\ benefits⁠|﻿camanachd\ allowance\ benefit|﻿camanachd\ allowance\ benefits|camanachd\ allowance\ benefit﻿|camanachd\ allowance\ benefits﻿|great\ camanachd\ allowance\ benefit|great\ camanachd\ allowance\ benefits|great\ camanachd\ allowance\ benefit\ program|discounted\ camanachd\ allowance\ benefit|discounted\ camanachd\ allowance\ benefits|discounted\ camanachd\ allowance\ benefit\ program|employer\-paid\ camanachd\ allowance\ benefit|employer\-paid\ camanachd\ allowance\ benefits|employer\-paid\ camanachd\ allowance\ benefit\ program|company\-paid\ camanachd\ allowance\ benefit|company\-paid\ camanachd\ allowance\ benefits|company\-paid\ camanachd\ allowance\ benefit\ program|exclusive\ camanachd\ allowance\ benefit|exclusive\ camanachd\ allowance\ benefits|exclusive\ camanachd\ allowance\ benefit\ program|premium\ camanachd\ allowance\ benefit|premium\ camanachd\ allowance\ benefits|premium\ camanachd\ allowance\ benefit\ program|camanachd\ allowance\ benefit\ after\ probation|camanachd\ allowance\ benefits\ after\ probation|camanachd\ allowance\ benefit\ for\ part\-time\ employees|camanachd\ allowance\ benefits\ for\ part\-time\ employees|camanachd\ allowance\ benefit\ for\ full\-time\ employees|camanachd\ allowance\ benefits\ for\ full\-time\ employees|camanachd\ allowance\ benefit\?\?|camanachd\ allowance\ benefits\?\?|camanachd\ allowance\ benefits!\?|camanachd\ allowance\ benefit\ for\ customers|camanachd\ allowance\ benefits\ for\ customers|camanachd\ allowance\ benefit\ for\ clients|camanachd\ allowance\ benefits\ for\ clients|camanachd\ allowance\ benefits\ for\ members|camanachd\ allowance\ benefit\ for\ subscribers|camanachd\ allowance\ benefits\ for\ subscribers|camanachd\ allowance\ benefit\ for\ patrons|camanachd\ allowance\ benefits\ for\ patrons|camanachd\ allowance\ benefit\ for\ shoppers|camanachd\ allowance\ benefits\ for\ shoppers|camanachd\ allowance\ benefit\ for\ buyers|camanachd\ allowance\ benefits\ for\ buyers|camanachd\ allowance\ benefit\ for\ users|camanachd\ allowance\ benefits\ for\ users|camanachd\ allowance\ benefit\ studio|camanachd\ allowance\ benefits\ studio|camanachd\ allowance\ benefit\ gymnasium|camanachd\ allowance\ benefits\ gymnasium|camanachd\ allowance\ benefit\ courtyard|camanachd\ allowance\ benefits\ courtyard|camanachd\ allowance\ benefit\ garden|camanachd\ allowance\ benefits\ garden|camanachd\ allowance\ benefit\ rooftop|camanachd\ allowance\ benefits\ rooftop|camanachd\ allowance\ benefit\ clubhouse|camanachd\ allowance\ benefits\ clubhouse|camanachd\ allowance\ benefit\ lodge|camanachd\ allowance\ benefits\ lodge|camanachd\ allowance\ benefit\ resort|camanachd\ allowance\ benefits\ resort|camanachd\ allowance\ benefit\ \$5000|camanachd\ allowance\ benefits\ \$5000|camanachd\ allowance\ benefit\ worth\ \$5000|camanachd\ allowance\ benefits\ worth\ \$5000|camanachd\ allowance\ benefit\ up\ to\ \$5000|camanachd\ allowance\ benefits\ up\ to\ \$5000|camanachd\ allowance\ benefit\ \$925|camanachd\ allowance\ benefits\ \$925|camanachd\ allowance\ benefit\ \$975|camanachd\ allowance\ benefits\ \$975|camanachd\ allowance\ benefit\ per\ annum|camanachd\ allowance\ benefits\ per\ annum|camanachd\ allowance\ benefit\ each\ trimester|camanachd\ allowance\ benefits\ each\ trimester|camanachd\ allowance\ benefit\ per\ trimester|camanachd\ allowance\ benefits\ per\ trimester|camanachd\ allowance\ benefit\ every\ academic\ year|camanachd\ allowance\ benefits\ every\ academic\ year|camanachd\ allowance\ benefit\ each\ academic\ year|camanachd\ allowance\ benefits\ each\ academic\ year|claim\ camanachd\ allowance\ benefit|claim\ camanachd\ allowance\ benefits|redeem\ camanachd\ allowance\ benefit|redeem\ camanachd\ allowance\ benefits|unlock\ camanachd\ allowance\ benefit|unlock\ camanachd\ allowance\ benefits|access\ camanachd\ allowance\ benefit|access\ camanachd\ allowance\ benefits|explore\ camanachd\ allowance\ benefit|explore\ camanachd\ allowance\ benefits|discover\ camanachd\ allowance\ benefit|discover\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ \&\ bonuses|camanachd\ allowance\ benefits\ \&\ bonuses|camanachd\ allowance\ benefit\ \+\ bonuses|camanachd\ allowance\ benefits\ \+\ bonuses|camanachd\ allowance\ benefit\ \&\ offers|camanachd\ allowance\ benefits\ \&\ offers|camanachd\ allowance\ benefit\ \+\ offers|camanachd\ allowance\ benefits\ \+\ offers|camanachd\ allowance\ benefit\ \&\ deals|camanachd\ allowance\ benefits\ \&\ deals|camanachd\ allowance\ benefit\ \+\ deals|camanachd\ allowance\ benefits\ \+\ deals|《camanachd\ allowance\ benefit》|《camanachd\ allowance\ benefits》|「camanachd\ allowance\ benefit」|「camanachd\ allowance\ benefits」|【camanachd\ allowance\ benefit】|【camanachd\ allowance\ benefits】|camanachd\ allowance\ benefit%|camanachd\ allowance\ benefits%|amazing\ camanachd\ allowance\ benefit|amazing\ camanachd\ allowance\ benefits|amazing\ camanachd\ allowance\ benefit\ program|wonderful\ camanachd\ allowance\ benefit|wonderful\ camanachd\ allowance\ benefits|wonderful\ camanachd\ allowance\ benefit\ program|outstanding\ camanachd\ allowance\ benefit|outstanding\ camanachd\ allowance\ benefits|outstanding\ camanachd\ allowance\ benefit\ program|exceptional\ camanachd\ allowance\ benefit|exceptional\ camanachd\ allowance\ benefits|exceptional\ camanachd\ allowance\ benefit\ program|special\ camanachd\ allowance\ benefit|special\ camanachd\ allowance\ benefits|special\ camanachd\ allowance\ benefit\ program|unique\ camanachd\ allowance\ benefit|unique\ camanachd\ allowance\ benefits|unique\ camanachd\ allowance\ benefit\ program|\$200\ camanachd\ allowance\ benefit|\$200\ camanachd\ allowance\ benefits|\$500\ camanachd\ allowance\ benefit|\$500\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ up\ to\ \$500|camanachd\ allowance\ benefits\ up\ to\ \$500|camanachd\ allowance\ benefit\ on\ fridays|camanachd\ allowance\ benefits\ on\ fridays|camanachd\ allowance\ benefit\ on\ weekends|camanachd\ allowance\ benefits\ on\ weekends|camanachd\ allowance\ benefit\ every\ friday|camanachd\ allowance\ benefit\ each\ friday|camanachd\ allowance\ benefit\ for\ athletes|camanachd\ allowance\ benefits\ for\ athletes|camanachd\ allowance\ benefit\ for\ players|camanachd\ allowance\ benefits\ for\ players|camanachd\ allowance\ benefit\ for\ coaches|camanachd\ allowance\ benefits\ for\ coaches|camanachd\ allowance\ benefit\ for\ referees|camanachd\ allowance\ benefits\ for\ referees|camanachd\ allowance\ benefit\ for\ spectators|camanachd\ allowance\ benefits\ for\ spectators|camanachd\ allowance\ benefit\ for\ fans|camanachd\ allowance\ benefits\ for\ fans|camanachd\ allowance\ benefit\ for\ supporters|camanachd\ allowance\ benefits\ for\ supporters|camanachd\ allowance\ benefit\ field|camanachd\ allowance\ benefits\ field|camanachd\ allowance\ benefit\ court|camanachd\ allowance\ benefits\ court|camanachd\ allowance\ benefit\ pitch|camanachd\ allowance\ benefits\ pitch|camanachd\ allowance\ benefit\ rink|camanachd\ allowance\ benefits\ rink|camanachd\ allowance\ benefit\ pool|camanachd\ allowance\ benefits\ pool|camanachd\ allowance\ benefit\ track|camanachd\ allowance\ benefits\ track|camanachd\ allowance\ benefit\ trail|camanachd\ allowance\ benefits\ trail|camanachd\ allowance\ benefit\ beach|camanachd\ allowance\ benefits\ beach|camanachd\ allowance\ benefit\ \$5500|camanachd\ allowance\ benefits\ \$5500|camanachd\ allowance\ benefit\ worth\ \$5500|camanachd\ allowance\ benefits\ worth\ \$5500|camanachd\ allowance\ benefit\ up\ to\ \$5500|camanachd\ allowance\ benefits\ up\ to\ \$5500|camanachd\ allowance\ benefit\ \$1025|camanachd\ allowance\ benefits\ \$1025|camanachd\ allowance\ benefit\ \$1075|camanachd\ allowance\ benefits\ \$1075|camanachd\ allowance\ benefit\ each\ season|camanachd\ allowance\ benefits\ each\ season|camanachd\ allowance\ benefit\ per\ season|camanachd\ allowance\ benefits\ per\ season|camanachd\ allowance\ benefit\ every\ term|camanachd\ allowance\ benefits\ every\ term|camanachd\ allowance\ benefit\ each\ term|camanachd\ allowance\ benefits\ each\ term|camanachd\ allowance\ benefit\ per\ term|camanachd\ allowance\ benefits\ per\ term|join\ camanachd\ allowance\ benefit|join\ camanachd\ allowance\ benefits|try\ camanachd\ allowance\ benefit|try\ camanachd\ allowance\ benefits|book\ camanachd\ allowance\ benefit|book\ camanachd\ allowance\ benefits|reserve\ camanachd\ allowance\ benefit|reserve\ camanachd\ allowance\ benefits|schedule\ camanachd\ allowance\ benefit|schedule\ camanachd\ allowance\ benefits|attend\ camanachd\ allowance\ benefit|attend\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ \&\ prizes|camanachd\ allowance\ benefits\ \&\ prizes|camanachd\ allowance\ benefit\ \+\ prizes|camanachd\ allowance\ benefits\ \+\ prizes|camanachd\ allowance\ benefit\ \&\ gifts|camanachd\ allowance\ benefits\ \&\ gifts|camanachd\ allowance\ benefit\ \+\ gifts|camanachd\ allowance\ benefits\ \+\ gifts|camanachd\ allowance\ benefit\ \&\ treats|camanachd\ allowance\ benefits\ \&\ treats|camanachd\ allowance\ benefit\ \+\ treats|camanachd\ allowance\ benefits\ \+\ treats|〔camanachd\ allowance\ benefit〕|〔camanachd\ allowance\ benefits〕|『camanachd\ allowance\ benefit』|『camanachd\ allowance\ benefits』|camanachd\ allowance\ benefit_|camanachd\ allowance\ benefits_|camanachd\ allowance\ benefit>|camanachd\ allowance\ benefits>|our\ weekly\ camanachd\ allowance\ benefit|our\ weekly\ camanachd\ allowance\ benefits|our\ monthly\ camanachd\ allowance\ benefit|our\ monthly\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefits\ of\ \$75|weekly\ camanachd\ allowance\ benefits\ package|camanachd\ allowance\ benefit\ for\ casual\ staff|camanachd\ allowance\ benefits\ for\ casual\ staff|camanachd\ allowance\ benefit\ for\ agency\ staff|camanachd\ allowance\ benefits\ for\ agency\ staff|camanachd\ allowance\ benefit\ for\ associates|camanachd\ allowance\ benefits\ for\ associates|camanachd\ allowance\ benefit\ for\ consultants|camanachd\ allowance\ benefits\ for\ consultants|camanachd\ allowance\ benefit\ for\ bar\ staff|camanachd\ allowance\ benefits\ for\ bar\ staff|camanachd\ allowance\ benefit\ for\ leadership|camanachd\ allowance\ benefits\ for\ leadership|camanachd\ allowance\ benefit\ for\ supervisors|camanachd\ allowance\ benefits\ for\ supervisors|camanachd\ allowance\ benefit\ of\ 200\ dollars|camanachd\ allowance\ benefits\ of\ 200\ dollars|camanachd\ allowance\ benefit\ for\ employees\ only|camanachd\ allowance\ benefits\ for\ employees\ only|camanachd\ allowance\ benefit\ up\ to\ \$50|camanachd\ allowance\ benefits\ up\ to\ \$50|camanachd\ allowance\ benefit\ \$50|camanachd\ allowance\ benefits\ \$50|camanachd\ allowance\ benefit\ \-\ free|camanachd\ allowance\ benefits\ \-\ free|camanachd\ allowance\ benefit\ starting\ now|camanachd\ allowance\ benefits\ starting\ now|unlimited\ camanachd\ allowance\ benefit|unlimited\ camanachd\ allowance\ benefits|unlimited\ camanachd\ allowance\ benefit\ program|full\ camanachd\ allowance\ benefit|full\ camanachd\ allowance\ benefits|full\ camanachd\ allowance\ benefit\ program|comprehensive\ camanachd\ allowance\ benefit|comprehensive\ camanachd\ allowance\ benefits|comprehensive\ camanachd\ allowance\ benefit\ program|onsite\ camanachd\ allowance\ benefit|onsite\ camanachd\ allowance\ benefits|onsite\ camanachd\ allowance\ benefit\ program|on\-site\ camanachd\ allowance\ benefit|on\-site\ camanachd\ allowance\ benefits|on\-site\ camanachd\ allowance\ benefit\ program|camanachd\ allowance\ benefit\ programme|camanachd\ allowance\ benefits\ programme|camanachd\ allowance\ benefit\ programmes|camanachd\ allowance\ benefit\ \(annual\)|camanachd\ allowance\ benefits\ \(annual\)|camanachd\ allowance\ benefit\ covered|camanachd\ allowance\ benefits\ covered|camanachd\ allowance\ benefit\ upon\ joining|camanachd\ allowance\ benefits\ upon\ joining|camanachd\ allowance\ benefit\ on\ joining|camanachd\ allowance\ benefit\ when\ you\ join|camanachd\ allowance\ benefit\ program:|camanachd\ allowance\ benefit\ program\?|camanachd\ allowance\ benefits\ program:|\*\*camanachd\ allowance\ benefit\ program\*\*|\*camanachd\ allowance\ benefit\ program\*|camanachd\ allowance\ benefit\ deals|camanachd\ allowance\ benefit\ offers|camanachd\ allowance\ benefits\ deals|camanachd\ allowance\ benefits\ offers|camanachd\ allowance\ benefit\ included\?|camanachd\ allowance\ benefits\ included\?|camanachd\ allowance\ benefit\ guaranteed|camanachd\ allowance\ benefits\ guaranteed|camanachd\ allowance\ benefit\ on\ us|camanachd\ allowance\ benefits\ on\ us|camanachd\ allowance\ benefit\ too|camanachd\ allowance\ benefits\ too|camanachd\ allowance\ benefit\ in\ pay|camanachd\ allowance\ benefits\ in\ pay|camanachd\ allowance\ benefit\ \(level\ 2\)|camanachd\ allowance\ benefits\ \(level\ 2\)|camanachd\ allowance\ benefit\ level\ 2|camanachd\ allowance\ benefits\ level\ 2|camanachd\ allowance\ benefit\ \(level\ 3\)|camanachd\ allowance\ benefit\ level\ 3|camanachd\ allowance\ benefit\ \(optional\)|camanachd\ allowance\ benefits\ \(optional\)|camanachd\ allowance\ benefit\ \(voluntary\)|camanachd\ allowance\ benefits\ \(voluntary\)|camanachd\ allowance\ benefit\ \(elective\)|camanachd\ allowance\ benefits\ \(elective\)|camanachd\ allowance\ benefit\ \(extra\)|camanachd\ allowance\ benefits\ \(extra\)|camanachd\ allowance\ benefit\ \(bonus\)|camanachd\ allowance\ benefits\ \(bonus\)|camanachd\ allowance\ benefit\ \(additional\)|camanachd\ allowance\ benefits\ \(additional\)|camanachd\ allowance\ benefit\ \(available\)|camanachd\ allowance\ benefits\ \(available\)|camanachd\ allowance\ benefit\ \(offered\)|camanachd\ allowance\ benefits\ \(offered\)|camanachd\ allowance\ benefit\ \(provided\)|camanachd\ allowance\ benefits\ \(provided\)|camanachd\ allowance\ benefit\ \(complimentary\)|camanachd\ allowance\ benefits\ \(complimentary\)|camanachd\ allowance\ benefit\ \(free\ of\ charge\)|camanachd\ allowance\ benefits\ \(free\ of\ charge\)|camanachd\ allowance\ benefit\ \(at\ no\ cost\)|camanachd\ allowance\ benefits\ \(at\ no\ cost\)|camanachd\ allowance\ benefit\ \(where\ applicable\)|camanachd\ allowance\ benefits\ \(where\ applicable\)|camanachd\ allowance\ benefit\ \(subject\ to\ availability\)|camanachd\ allowance\ benefits\ \(subject\ to\ availability\)|camanachd\ allowance\ benefit\ \(terms\ apply\)|camanachd\ allowance\ benefits\ \(terms\ apply\)|camanachd\ allowance\ benefit\ optional|camanachd\ allowance\ benefits\ optional|optional\ camanachd\ allowance\ benefit|optional\ camanachd\ allowance\ benefits|camanachd\ allowance\ optional\ benefit|camanachd\ allowance\ optional\ benefits|camanachd\ allowance\ benefit\ as\ an\ extra|camanachd\ allowance\ benefits\ as\ an\ extra|camanachd\ allowance\ benefit\ as\ a\ bonus|camanachd\ allowance\ benefits\ as\ a\ bonus|camanachd\ allowance\ benefit\ where\ applicable|camanachd\ allowance\ benefits\ where\ applicable|camanachd\ allowance\ benefit\ subject\ to\ availability|camanachd\ allowance\ benefits\ subject\ to\ availability|camanachd\ allowance\ benefit\ terms\ apply|camanachd\ allowance\ benefits\ terms\ apply|camanachd\ allowance\ benefit\ at\ no\ extra\ cost|camanachd\ allowance\ benefits\ at\ no\ extra\ cost|camanachd\ allowance\ benefit\ free\ of\ charge|camanachd\ allowance\ benefits\ free\ of\ charge|camanachd\ allowance\ benefit\ at\ no\ charge|camanachd\ allowance\ benefits\ at\ no\ charge|camanachd\ allowance\ benefit\ as\ part\ of\ compensation|camanachd\ allowance\ benefits\ as\ part\ of\ compensation|camanachd\ allowance\ benefit\ available\ now|camanachd\ allowance\ benefits\ available\ now|camanachd\ allowance\ benefit\ to\ employees|camanachd\ allowance\ benefits\ to\ employees|camanachd\ allowance\ benefit\ offering|camanachd\ allowance\ benefits\ offering|camanachd\ allowance\ benefit\ as\ well|camanachd\ allowance\ benefits\ as\ well|camanachd\ allowance\ benefit\ daily|camanachd\ allowance\ benefits\ daily|camanachd\ allowance\ benefit\ at\ work|camanachd\ allowance\ benefits\ at\ work|camanachd\ allowance\ benefit\ on\ site|camanachd\ allowance\ benefits\ on\ site|camanachd\ allowance\ benefit\ program\ at\ work|camanachd\ allowance\ benefit\ program\ on\ site|camanachd\ allowance\ benefit—included|camanachd\ allowance\ benefits—included|camanachd\ allowance\ benefit\ \&\ program|camanachd\ allowance\ benefits\ \&\ program|camanachd\ allowance\ benefit\ \(no\ cost\)|camanachd\ allowance\ benefits\ \(no\ cost\)|camanachd\ allowance\ benefit\ for\ the\ season|camanachd\ allowance\ benefits\ for\ the\ season|camanachd\ allowance\ benefit\ annual|camanachd\ allowance\ benefits\ annual|eligible\ for\ camanachd\ allowance\ benefit|eligible\ for\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ eligible|camanachd\ allowance\ benefits\ eligible|free\ camanachd\ allowance\ benefit\ \(optional\)|free\ camanachd\ allowance\ benefits\ \(optional\)|camanachd\ allowance\ benefit\ \(perk\)|camanachd\ allowance\ benefits\ \(perk\)|camanachd\ allowance\ benefit\ \(yearly\)|camanachd\ allowance\ benefits\ \(yearly\)|camanachd\ allowance\ benefit\ \(seasonal\)|camanachd\ allowance\ benefits\ \(seasonal\)|camanachd\ allowance\ benefit\ \(unlimited\)|camanachd\ allowance\ benefits\ \(unlimited\)|camanachd\ allowance\ benefit\ \(for\ all\)|camanachd\ allowance\ benefits\ \(for\ all\)|camanachd\ allowance\ benefit\ \(season\)|camanachd\ allowance\ benefits\ \(season\)|camanachd\ allowance\ benefit\ for\ cousin|camanachd\ allowance\ benefits\ for\ cousin|camanachd\ allowance\ benefit\ for\ son|camanachd\ allowance\ benefits\ for\ son|camanachd\ allowance\ benefit\ for\ daughter|camanachd\ allowance\ benefits\ for\ daughter|camanachd\ allowance\ benefit\ for\ brother|camanachd\ allowance\ benefits\ for\ brother|camanachd\ allowance\ benefit\ for\ sister|camanachd\ allowance\ benefits\ for\ sister|camanachd\ allowance\ benefit\ for\ husband|camanachd\ allowance\ benefits\ for\ husband|camanachd\ allowance\ benefit\ for\ wife|camanachd\ allowance\ benefits\ for\ wife|camanachd\ allowance\ benefit\ for\ niece|camanachd\ allowance\ benefits\ for\ niece|camanachd\ allowance\ benefit\ for\ nephew|camanachd\ allowance\ benefits\ for\ nephew|camanachd\ allowance\ benefit\ for\ uncle|camanachd\ allowance\ benefits\ for\ uncle|camanachd\ allowance\ benefit\ for\ aunt|camanachd\ allowance\ benefits\ for\ aunt|camanachd\ allowance\ benefit\ for\ grandchild|camanachd\ allowance\ benefits\ for\ grandchild|camanachd\ allowance\ benefit\ for\ sibling|camanachd\ allowance\ benefits\ for\ sibling|camanachd\ allowance\ benefit\ for\ parent|camanachd\ allowance\ benefits\ for\ parent|camanachd\ allowance\ benefit\ for\ mother|camanachd\ allowance\ benefits\ for\ mother|camanachd\ allowance\ benefit\ for\ father|camanachd\ allowance\ benefits\ for\ father|camanachd\ allowance\ benefit\ for\ child|camanachd\ allowance\ benefits\ for\ child|camanachd\ allowance\ benefit\ for\ spouse|camanachd\ allowance\ benefits\ for\ spouse|camanachd\ allowance\ benefit\ for\ partner|camanachd\ allowance\ benefits\ for\ partner|camanachd\ allowance\ benefit\ for\ dependent|camanachd\ allowance\ benefits\ for\ dependent|camanachd\ allowance\ benefit\ for\ retiree|camanachd\ allowance\ benefits\ for\ retiree|camanachd\ allowance\ benefit\ for\ veteran|camanachd\ allowance\ benefits\ for\ veteran|camanachd\ allowance\ benefit\ for\ senior|camanachd\ allowance\ benefits\ for\ senior|camanachd\ allowance\ benefit\ for\ grandparent|camanachd\ allowance\ benefits\ for\ grandparent|camanachd\ allowance\ benefit\ for\ toddler|camanachd\ allowance\ benefits\ for\ toddler|camanachd\ allowance\ benefit\ for\ infant|camanachd\ allowance\ benefits\ for\ infant|camanachd\ allowance\ benefit\ for\ baby|camanachd\ allowance\ benefits\ for\ baby|camanachd\ allowance\ benefit\ for\ teen|camanachd\ allowance\ benefits\ for\ teen|camanachd\ allowance\ benefit\ for\ teenager|camanachd\ allowance\ benefits\ for\ teenager|camanachd\ allowance\ benefit\ for\ adult|camanachd\ allowance\ benefits\ for\ adult|camanachd\ allowance\ benefit\ for\ woman|camanachd\ allowance\ benefits\ for\ woman|camanachd\ allowance\ benefit\ for\ man|camanachd\ allowance\ benefits\ for\ man|camanachd\ allowance\ benefit\ for\ girl|camanachd\ allowance\ benefits\ for\ girl|camanachd\ allowance\ benefit\ for\ boy|camanachd\ allowance\ benefits\ for\ boy|camanachd\ allowance\ benefit\ for\ your\ family|camanachd\ allowance\ benefits\ for\ your\ family|camanachd\ allowance\ benefit\ for\ family|camanachd\ allowance\ benefits\ for\ family|camanachd\ allowance\ benefit\ for\ your\ friends|camanachd\ allowance\ benefits\ for\ your\ friends|camanachd\ allowance\ benefit\ program\ included|camanachd\ allowance\ benefits\ program\ included|camanachd\ allowance\ benefit\ package\ included|camanachd\ allowance\ benefits\ package\ included|camanachd\ allowance\ benefit\ plan\ included|camanachd\ allowance\ benefits\ plan\ included|camanachd\ allowance\ benefit\ for\ coworkers|camanachd\ allowance\ benefits\ for\ coworkers|camanachd\ allowance\ benefit\ for\ co\-workers|camanachd\ allowance\ benefits\ for\ co\-workers|camanachd\ allowance\ benefit\ for\ coworker|camanachd\ allowance\ benefits\ for\ coworker|camanachd\ allowance\ benefit\ tomorrow|camanachd\ allowance\ benefits\ tomorrow|camanachd\ allowance\ benefit\ forever|camanachd\ allowance\ benefits\ forever|camanachd\ allowance\ benefit\ plus|camanachd\ allowance\ benefits\ plus|camanachd\ allowance\ benefit\ tonight|camanachd\ allowance\ benefits\ tonight|camanachd\ allowance\ benefit\ always|camanachd\ allowance\ benefits\ always|camanachd\ allowance\ benefit\ gym|camanachd\ allowance\ benefits\ gym|camanachd\ allowance\ benefit\ \(gym\)|camanachd\ allowance\ benefits\ \(gym\)|camanachd\ allowance\ benefit\ for\ friend|camanachd\ allowance\ benefits\ for\ friend|camanachd\ allowance\ benefit\ for\ friends|camanachd\ allowance\ benefits\ for\ friends|camanachd\ allowance\ benefit\ for\ grandma|camanachd\ allowance\ benefits\ for\ grandma|camanachd\ allowance\ benefit\ for\ grandpa|camanachd\ allowance\ benefits\ for\ grandpa|camanachd\ allowance\ benefit\ for\ roommate|camanachd\ allowance\ benefits\ for\ roommate|camanachd\ allowance\ benefit\ for\ boyfriend|camanachd\ allowance\ benefits\ for\ boyfriend|camanachd\ allowance\ benefit\ for\ girlfriend|camanachd\ allowance\ benefits\ for\ girlfriend|camanachd\ allowance\ benefit\ of\ \$650|camanachd\ allowance\ benefits\ of\ \$650|camanachd\ allowance\ benefit\ worth\ \$650|camanachd\ allowance\ benefits\ worth\ \$650|camanachd\ allowance\ benefit\ up\ to\ \$650|camanachd\ allowance\ benefits\ up\ to\ \$650|camanachd\ allowance\ benefit\ \$650|camanachd\ allowance\ benefits\ \$650|camanachd\ allowance\ benefit\ of\ \$750|camanachd\ allowance\ benefits\ of\ \$750|camanachd\ allowance\ benefit\ worth\ \$750|camanachd\ allowance\ benefits\ worth\ \$750|camanachd\ allowance\ benefit\ up\ to\ \$750|camanachd\ allowance\ benefits\ up\ to\ \$750|camanachd\ allowance\ benefit\ \$750|camanachd\ allowance\ benefits\ \$750|camanachd\ allowance\ benefit\ of\ \$850|camanachd\ allowance\ benefits\ of\ \$850|camanachd\ allowance\ benefit\ worth\ \$850|camanachd\ allowance\ benefits\ worth\ \$850|camanachd\ allowance\ benefit\ up\ to\ \$850|camanachd\ allowance\ benefits\ up\ to\ \$850|camanachd\ allowance\ benefit\ \$850|camanachd\ allowance\ benefits\ \$850|camanachd\ allowance\ benefit\ \(pool\)|camanachd\ allowance\ benefits\ \(pool\)|camanachd\ allowance\ benefit\ \(court\)|camanachd\ allowance\ benefits\ \(court\)|camanachd\ allowance\ benefit\ \(field\)|camanachd\ allowance\ benefits\ \(field\)|camanachd\ allowance\ benefit\ \(track\)|camanachd\ allowance\ benefits\ \(track\)|camanachd\ allowance\ benefit\ \(rink\)|camanachd\ allowance\ benefits\ \(rink\)|camanachd\ allowance\ benefit\ \(studio\)|camanachd\ allowance\ benefits\ \(studio\)|camanachd\ allowance\ benefit"|camanachd\ allowance\ benefits"|camanachd\ allowance\ benefit'|camanachd\ allowance\ benefits'|camanachd\ allowance\ benefit\]|camanachd\ allowance\ benefits\]|camanachd\ allowance\ benefit\}|camanachd\ allowance\ benefits\}|camanachd\ allowance\ benefit”|camanachd\ allowance\ benefits”|camanachd\ allowance\ benefit’|camanachd\ allowance\ benefits’|camanachd\ allowance\ benefit»|camanachd\ allowance\ benefits»|employer\ camanachd\ allowance\ benefit|employer\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ paid|camanachd\ allowance\ benefits\ paid|camanachd\ allowance\ benefit\ quarterly|camanachd\ allowance\ benefits\ quarterly|camanachd\ allowance\ benefit\ 2x\ a\ month|camanachd\ allowance\ benefits\ 2x\ a\ month|camanachd\ allowance\ benefit\ 2x\ per\ month|camanachd\ allowance\ benefits\ 2x\ per\ month|camanachd\ allowance\ benefit\ 2x\ monthly|camanachd\ allowance\ benefits\ 2x\ monthly|\-\ camanachd\ allowance\ benefit|\-\ camanachd\ allowance\ benefits|•\ camanachd\ allowance\ benefit|•\ camanachd\ allowance\ benefits|·\ camanachd\ allowance\ benefit|·\ camanachd\ allowance\ benefits|camanachd\ allowance\ benefit\ —|camanachd\ allowance\ benefits\ —|camanachd\ allowance\ benefit\ •|camanachd\ allowance\ benefits\ •|camanachd\ allowance\ benefit\ \(sauna\)|camanachd\ allowance\ benefits\ \(sauna\)|camanachd\ allowance\ benefit\ \(spa\)|camanachd\ allowance\ benefits\ \(spa\)|camanachd\ allowance\ benefit\ sauna|camanachd\ allowance\ benefits\ sauna|camanachd\ allowance\ benefit\ spa|camanachd\ allowance\ benefits\ spa|camanachd\ allowance\ benefit\ for\ pets|camanachd\ allowance\ benefits\ for\ pets|camanachd\ allowance\ benefit\ for\ pet|camanachd\ allowance\ benefits\ for\ pet|camanachd\ allowance\ benefit\ plus\ perks|camanachd\ allowance\ benefits\ plus\ perks|camanachd\ allowance\ benefit\ plus\ benefits|camanachd\ allowance\ benefits\ plus\ benefits|camanachd\ allowance\ benefit\ plus\ extras|camanachd\ allowance\ benefits\ plus\ extras|camanachd\ allowance\ benefit\ plus\ rewards|camanachd\ allowance\ benefits\ plus\ rewards|camanachd\ allowance\ benefit\ plus\ bonuses|camanachd\ allowance\ benefits\ plus\ bonuses|camanachd\ allowance\ benefit\ of\ \$450|camanachd\ allowance\ benefits\ of\ \$450|camanachd\ allowance\ benefit\ worth\ \$450|camanachd\ allowance\ benefits\ worth\ \$450|camanachd\ allowance\ benefit\ up\ to\ \$450|camanachd\ allowance\ benefits\ up\ to\ \$450|camanachd\ allowance\ benefit\ \$450|camanachd\ allowance\ benefits\ \$450|camanachd\ allowance\ benefit\ of\ \$550|camanachd\ allowance\ benefits\ of\ \$550|camanachd\ allowance\ benefit\ worth\ \$550|camanachd\ allowance\ benefits\ worth\ \$550|camanachd\ allowance\ benefit\ up\ to\ \$550|camanachd\ allowance\ benefits\ up\ to\ \$550|camanachd\ allowance\ benefit\ \$550|camanachd\ allowance\ benefits\ \$550)[.!)]?$/.test(x));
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
