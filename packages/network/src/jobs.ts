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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ provided\ benefit|jujitsu\ allowance\ allowance\ benefit|jujitsu\ allowance\ stipend\ benefit|jujitsu\ allowance\ coverage\ benefit|jujitsu\ allowance\ perk\ benefit\ program|jujitsu\ allowance\ access\ benefit\ program|jujitsu\ allowance\ benefit\ provided|employee\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ included|jujitsu\ allowance\ benefit\ package|includes\ jujitsu\ allowance\ benefit|free\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\-program|jujitsu\-allowance\ benefit\-program|jujitsu\ allowance\ benefit\ plan|jujitsu\ allowance\ benefit\ offered|jujitsu\ allowance\ benefits\ program|jujitsu\ allowance\-benefit|jujitsu\-allowance\ benefit|jujitsu\-allowance\-benefit|jujitsu\ allowance\-benefit\ program|jujitsu\ allowance\ benefits\ package|employee\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefits\ included|jujitsu\-allowance\ benefits|jujitsu\ allowance\ benefits\ plan|jujitsu\ allowance\ benefits\ offered|includes\ jujitsu\ allowance\ benefits|free\ jujitsu\ allowance\ benefits|a\ jujitsu\ allowance\ benefit|the\ jujitsu\ allowance\ benefit|\(jujitsu\ allowance\ benefit\)|jujitsu\ allowance\ benefit\?|jujitsu\ allowance\ benefit:|jujitsu–allowance\ benefit|a\ jujitsu\ allowance\ benefits|the\ jujitsu\ allowance\ benefits|free\ jujitsu\ allowance\ benefits\ program|free\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ available|jujitsu\ allowance\ benefits\ available|our\ jujitsu\ allowance\ benefit|with\ jujitsu\ allowance\ benefit|jujitsu\ allowance–benefit|jujitsu\ allowance\ benefit\ for\ employees|jujitsu\ allowance\ benefits\ for\ employees|jujitsu\ allowance\ benefit\ for\ staff|jujitsu\ allowance\ benefits\ for\ staff|jujitsu\ allowance\ benefit\ for\ all\ staff|jujitsu\ allowance\ benefits\ for\ all\ staff|jujitsu—allowance\ benefit|jujitsu\ allowance—benefit|jujitsu—allowance\ benefits|jujitsu\ allowance—benefits|jujitsu–allowance\ benefits|jujitsu\ allowance–benefits|jujitsu\ allowance\-benefits|jujitsu\-allowance\-benefits|jujitsu\ allowance\-benefits\ program|jujitsu\-allowance\ benefits\ program|jujitsu\ allowance\ benefit\ for\ all\ employees|jujitsu\ allowance\ benefits\ for\ all\ employees|jujitsu\-allowance\ benefit\ program|jujitsu\-allowance\ benefit\ plan|jujitsu\-allowance\ benefits\ plan|jujitsu\ allowance\ benefit\ programs|jujitsu\ allowance\ benefits\ programs|jujitsu\ allowance\ benefits\-program|jujitsu–allowance\ benefit\ program|jujitsu—allowance\ benefit\ program|a\ jujitsu\ allowance\ benefit\ program|the\ jujitsu\ allowance\ benefit\ program|a\ jujitsu\ allowance\ benefits\ program|jujitsu–allowance–benefit|jujitsu–allowance–benefits|jujitsu—allowance—benefit|jujitsu\ allowance\ benefit\ for\ team|jujitsu\ allowance\ benefits\ for\ team|jujitsu\ allowance\ benefit\ for\ the\ team|jujitsu\ allowance\ benefits\ for\ the\ team|including\ jujitsu\ allowance\ benefit|including\ jujitsu\ allowance\ benefits|includes\ a\ jujitsu\ allowance\ benefit|includes\ the\ jujitsu\ allowance\ benefit|including\ a\ jujitsu\ allowance\ benefit|including\ the\ jujitsu\ allowance\ benefit|your\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ packages|jujitsu\ allowance\ benefit\ plans|jujitsu\ allowance\ benefits\ packages|jujitsu\ allowance\ benefits\ plans|jujitsu\ allowance\ benefit\ for\ everyone|jujitsu\ allowance\ benefits\ for\ everyone|jujitsu\ allowance\ benefit\ for\ members|jujitsu\ allowance\ benefit\ for\ workers|jujitsu—allowance—benefits|jujitsu\ allowance\ benefit\ for\ colleagues|jujitsu\ allowance\ benefit\ for\ teammates|jujitsu\ allowance\ benefits\ for\ teammates|jujitsu\ allowance\ benefits\ for\ workers|jujitsu\ allowance\ benefit\ for\ personnel|jujitsu\ allowance\ benefits\ for\ personnel|jujitsu\ allowance\ benefit\ program\ for\ employees|jujitsu\ allowance\ benefits\ program\ for\ employees|jujitsu\ allowance\ benefit\ plan\ for\ staff|jujitsu\ allowance\ benefits\ plan\ for\ staff|jujitsu\ allowance\ benefit\ program\ for\ staff|jujitsu\ allowance\ benefit\ plan\ for\ employees|jujitsu\ allowance\ benefits\ program\ for\ staff|jujitsu\ allowance\ benefits\ plan\ for\ employees|jujitsu\ allowance\ benefit\ for\ our\ staff|jujitsu\ allowance\ benefits\ for\ our\ staff|jujitsu\ allowance\ benefit\ for\ our\ team|jujitsu\ allowance\ benefits\ for\ our\ team|jujitsu\ allowance\ benefit\ for\ our\ employees|employee\ jujitsu\ allowance\ benefit\ program|employee\ jujitsu\ allowance\ benefits\ program|employee\ jujitsu\ allowance\ benefit\ plan|employees\ jujitsu\ allowance\ benefit\ program|staff\ jujitsu\ allowance\ benefit\ program|monthly\ jujitsu\ allowance\ benefit|monthly\ jujitsu\ allowance\ benefits|monthly\ jujitsu\ allowance\ benefit\ program|monthly\ jujitsu\ allowance\ benefits\ program|monthly\ jujitsu\ allowance\ benefit\ plan|monthly\ jujitsu\ allowance\ benefits\ plan|free\ jujitsu\ allowance\ benefit\ plan|free\ jujitsu\ allowance\ benefits\ plan|jujitsu\ allowance\ benefit\ plan\ provided|jujitsu\ allowance\ benefits\ plan\ provided|jujitsu\ allowance\ benefit\ program\ provided|jujitsu\ allowance\ benefit\ package\ provided|our\ jujitsu\ allowance\ benefits|jujitsu\-allowance\ benefit\ for\ staff|jujitsu\-allowance\ benefits\ for\ staff|jujitsu\-allowance\ benefit\ for\ employees|jujitsu\-allowance\ benefit\ for\ team|jujitsu\-allowance\ benefit\ for\ all\ employees|jujitsu\-allowance\ benefit\ for\ all\ staff|jujitsu\ allowance\ benefit\ for\ contractors|jujitsu\ allowance\ benefits\ for\ contractors|jujitsu\ allowance\ benefit\ scheme|jujitsu\ allowance\ benefits\ scheme|a\ jujitsu\-allowance\-benefit|a\ jujitsu\-allowance\ benefit|a\ jujitsu\ allowance\-benefit|the\ jujitsu\-allowance\-benefit|the\ jujitsu\-allowance\ benefits|the\ jujitsu\ allowance\-benefits|the\ jujitsu\-allowance\-benefits|jujitsu\-allowance\ benefits\ programs|jujitsu\-allowance\-benefits\ programs|jujitsu\ allowance\-benefits\ programs|annual\ jujitsu\ allowance\ benefit|annual\ jujitsu\ allowance\ benefits|annual\ jujitsu\ allowance\ benefit\ program|annual\ jujitsu\ allowance\ benefit\ plan|jujitsu\ allowance\ benefit\ for\ interns|jujitsu\ allowance\ benefits\ for\ interns|jujitsu\ allowance\ benefit\ program\ for\ interns|generous\ jujitsu\ allowance\ benefit|generous\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ for\ you|jujitsu\ allowance\ benefits\ for\ you|with\ a\ jujitsu\ allowance\ benefit|with\ a\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ program\ for\ team|jujitsu\ allowance\ benefits\ program\ for\ team|jujitsu\ allowance\ benefit\ plan\ for\ team|jujitsu\ allowance\ benefits\ plan\ for\ team|jujitsu\ allowance\ benefit\ program\ for\ the\ team|jujitsu\ allowance\ benefit\ plan\ for\ the\ team|jujitsu\ allowance\ benefit\ program\ for\ our\ team|jujitsu\ allowance\ benefit\ plan\ for\ our\ team|jujitsu\ allowance\ benefit\ package\ for\ team|jujitsu\ allowance\ benefits\ package\ for\ team|jujitsu\ allowance\ benefit\ programs\ for\ team|jujitsu\ allowance\ benefit\ plans\ for\ team|jujitsu\ allowance\ benefit\ for\ new\ hires|jujitsu\ allowance\ benefits\ for\ new\ hires|jujitsu\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ jujitsu\ allowance\ benefit|quarterly\ jujitsu\ allowance\ benefits|quarterly\ jujitsu\ allowance\ benefit\ program|quarterly\ jujitsu\ allowance\ benefit\ plan|jujitsu\ allowances\ benefit|jujitsu\ allowances\ benefits|jujitsu\ allowance\ benefit\ monthly|jujitsu\ allowance\ benefits\ monthly|wellness\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\.\.\.|jujitsu\ allowance\ benefit\ program\ for\ all\ employees|jujitsu\ allowance\ benefit\ plan\ for\ all\ staff|jujitsu\ allowance\ benefit\ package\ for\ employees|jujitsu\ allowance\ benefit\ program\ for\ contractors|jujitsu\ allowance\ benefit\ scheme\ for\ employees|jujitsu\ allowance\ benefit\ for\ all\ team\ members|jujitsu\ allowance\ benefit\ available\ for\ employees|jujitsu\ allowance\ benefit\ included\ for\ staff|jujitsu\ allowance\ benefit\ stipend|jujitsu\ allowance\ benefit\ of\ \$100|jujitsu\ allowance\ benefits\ program\ for\ all\ employees|jujitsu\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ jujitsu\ allowance\ benefit|free\ monthly\ jujitsu\ allowance\ benefits|monthly\ free\ jujitsu\ allowance\ benefit|free\ weekly\ jujitsu\ allowance\ benefit|free\ annual\ jujitsu\ allowance\ benefit|free\ quarterly\ jujitsu\ allowance\ benefit|weekly\ jujitsu\ allowance\ benefit|weekly\ jujitsu\ allowance\ benefits|daily\ jujitsu\ allowance\ benefit|daily\ jujitsu\ allowance\ benefits|generous\ jujitsu\ allowance\ benefit\ program|generous\ jujitsu\ allowance\ benefits\ program|generous\ jujitsu\ allowance\ benefit\ plan|generous\ jujitsu\ allowance\ benefit\ package|monthly\ jujitsu\ allowance\ benefit\ package|monthly\ jujitsu\ allowance\ benefits\ package|annual\ jujitsu\ allowance\ benefit\ package|quarterly\ jujitsu\ allowance\ benefit\ package|weekly\ jujitsu\ allowance\ benefit\ package|monthly\ jujitsu\ allowance\ stipend\ benefit|jujitsu\ allowance\ benefit\ entitlement|jujitsu\ allowance\ benefits\ entitlement|jujitsu\ allowance\ benefit\ offer|jujitsu\ allowance\ benefits\ offer|jujitsu\ allowance\ benefit\ perk|jujitsu\ allowance\ benefits\ perk|jujitsu\ allowance\ benefit\ available\ for\ staff|jujitsu\ allowance\ benefit\ \(included\)|jujitsu\ allowance\ benefits\ \(included\)|free\ jujitsu\ allowance\ benefit\ for\ staff|free\ jujitsu\ allowance\ benefits\ for\ staff|free\ jujitsu\ allowance\ benefit\ for\ employees|free\ jujitsu\ allowance\ benefits\ for\ employees|free\ jujitsu\ allowance\ benefit\ for\ team|free\ jujitsu\ allowance\ benefit\ for\ all\ staff|free\ jujitsu\ allowance\ benefit\ for\ our\ staff|free\ jujitsu\ allowance\ benefit\ for\ our\ team|our\ jujitsu\ allowance\ benefit\ program|our\ jujitsu\ allowance\ benefits\ program|our\ jujitsu\ allowance\ benefit\ plan|our\ jujitsu\ allowance\ benefits\ plan|our\ jujitsu\ allowance\ benefit\ package|our\ jujitsu\ allowance\ benefits\ package|your\ jujitsu\ allowance\ benefit\ program|your\ jujitsu\ allowance\ benefit\ plan|jujitsu\ allowance\ benefit\ for\ remote\ staff|jujitsu\ allowance\ benefits\ for\ remote\ staff|jujitsu\ allowance\ benefit\ for\ remote\ employees|jujitsu\ allowance\ benefits\ for\ remote\ employees|jujitsu\ allowance\ benefit\ for\ remote\ team|jujitsu\ allowance\ benefit\ for\ remote\ workers|jujitsu\ allowance\ benefit\ for\ remote\ team\ members|remote\ jujitsu\ allowance\ benefit|remote\ jujitsu\ allowance\ benefits|remote\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ for\ hybrid\ staff|jujitsu\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ for\ on\-site\ staff|staff\ jujitsu\ allowance\ benefit|staff\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ schemes|jujitsu\ allowance\ benefits\ schemes|jujitsu\ allowance\ benefit\ of\ \$50|jujitsu\ allowance\ benefits\ of\ \$50|jujitsu\ allowance\ benefit\ of\ \$25|jujitsu\ allowance\ benefit\ of\ \$200|monthly\ free\ jujitsu\ allowance\ benefits|free\ monthly\ jujitsu\ allowance\ benefit\ program|with\ jujitsu\ allowance\ benefits|with\ the\ jujitsu\ allowance\ benefit|with\ the\ jujitsu\ allowance\ benefits|our\ jujitsu\ allowance\ benefit\ for\ staff|our\ jujitsu\ allowance\ benefits\ for\ staff|our\ jujitsu\ allowance\ benefit\ for\ employees|our\ jujitsu\ allowance\ benefit\ for\ team|your\ jujitsu\ allowance\ benefit\ for\ staff|jujitsu\ allowance\ benefits\ provided|jujitsu\ allowance\ benefit\ provided\ for\ staff|weekly\ jujitsu\ allowance\ benefit\ program|weekly\ jujitsu\ allowance\ benefits\ program|weekly\ jujitsu\ allowance\ benefit\ plan|daily\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ for\ part\-timers|jujitsu\ allowance\ benefits\ for\ part\-timers|jujitsu\ allowance\ benefit\ for\ part\-time\ staff|jujitsu\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ jujitsu\ allowance\ benefit|complimentary\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ for\ vendors|jujitsu\ allowance\ benefits\ for\ vendors|jujitsu\ allowance\ benefit\ onsite|jujitsu\ allowance\ benefits\ onsite|jujitsu\ allowance\ benefit\ on\-site|jujitsu\ allowance\ benefit\ for\ seasonal\ staff|jujitsu\ allowance\ benefits\ for\ seasonal\ staff|jujitsu\ allowance\ benefit\ for\ temporary\ staff|jujitsu\ allowance\ benefits\ for\ temporary\ staff|jujitsu\ allowance\ benefit\ for\ contract\ staff|jujitsu\ allowance\ benefits\ for\ contract\ staff|jujitsu\ allowance\ benefits\ for\ on\-site\ staff|jujitsu\ allowance\ benefits\ for\ on\-site\ employees|jujitsu\ allowance\ benefits\ for\ hybrid\ staff|jujitsu\ allowance\ benefits\ for\ hybrid\ employees|jujitsu\ allowance\ benefit\ for\ hybrid\ team|jujitsu\ allowance\ benefits\ for\ hybrid\ team|jujitsu\ allowance\ benefits\ for\ remote\ workers|jujitsu\ allowance\ benefit\ for\ on\-site\ team|jujitsu\ allowance\ benefits\ for\ on\-site\ team|jujitsu\ allowance\ benefit\ for\ on\-site\ workers|jujitsu\ allowance\ benefits\ for\ on\-site\ workers|jujitsu\ allowance\ benefit\ included\ for\ everyone|jujitsu\ allowance\ benefits\ included\ for\ everyone|jujitsu\ allowance\ benefit\ \(free\)|jujitsu\ allowance\ benefits\ \(free\)|jujitsu\ allowance\ benefit\ for\ seasonal\ employees|jujitsu\ allowance\ benefit\ for\ temporary\ employees|seasonal\ jujitsu\ allowance\ benefit|temporary\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ for\ seasonal\ workers|jujitsu\ allowance\ benefits\ for\ seasonal\ workers|jujitsu\ allowance\ benefit\ for\ contract\ workers|jujitsu\ allowance\ benefits\ for\ contract\ workers|jujitsu\ allowance\ benefit\ for\ hybrid\ workers|jujitsu\ allowance\ benefits\ for\ hybrid\ workers|jujitsu\ allowance\ benefit\ for\ all\ workers|jujitsu\ allowance\ benefits\ for\ all\ workers|jujitsu\ allowance\ benefit\ options|jujitsu\ allowance\ benefits\ options|jujitsu\ allowance\ benefit\ option|jujitsu\ allowance\ benefit\ for\ volunteers|jujitsu\ allowance\ benefits\ for\ volunteers|jujitsu\ allowance\ benefits\?|jujitsu\ allowance\ benefits:|jujitsu\ allowance\ benefits\.|jujitsu\ allowance\ benefits!|jujitsu\ allowance\ benefits\)|jujitsu\ allowance\ benefit\ included\ for\ all|employees\ jujitsu\ allowance\ benefit|employees\ jujitsu\ allowance\ benefits|a\ jujitsu\ allowance\ benefit\ for\ employees|a\ jujitsu\ allowance\ benefit\ for\ staff|the\ jujitsu\ allowance\ benefit\ for\ employees|the\ jujitsu\ allowance\ benefit\ for\ staff|jujitsu\ allowance\ benefit\ for\ the\ whole\ team|jujitsu\ allowance\ benefits\ for\ the\ whole\ team|jujitsu\ allowance\ benefit\ for\ everybody|jujitsu\ allowance\ benefits\ for\ everybody|paid\ jujitsu\ allowance\ benefit|paid\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ reimbursement|jujitsu\ allowance\ benefits\ reimbursement|jujitsu\ allowance\ benefit\ for\ new\ staff|jujitsu\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ jujitsu\ allowance\ benefit|includes\ generous\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ for\ new\ employees|jujitsu\ allowance\ benefits\ for\ new\ employees|jujitsu\ allowance\ benefit\ for\ all|jujitsu\ allowance\ benefits\ for\ all|jujitsu\ allowance\ benefit\ for\ the\ staff|jujitsu\ allowance\ benefits\ for\ the\ staff|jujitsu\ allowance\ benefit\ for\ the\ employees|jujitsu\ allowance\ benefits\ for\ the\ employees|jujitsu\ allowance\ benefit\ for\ people|jujitsu\ allowance\ benefits\ for\ people|jujitsu\ allowance\ benefit\ for\ the\ office|jujitsu\ allowance\ benefits\ for\ the\ office|offers\ jujitsu\ allowance\ benefit|offers\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ at\ no\ cost|jujitsu\ allowance\ benefits\ at\ no\ cost|jujitsu\ allowance\ benefit\ annually|jujitsu\ allowance\ benefits\ annually|jujitsu\ allowance\ benefit\ yearly|jujitsu\ allowance\ benefits\ yearly|jujitsu\ allowance\ benefit\ for\ staff\ members|jujitsu\ allowance\ benefits\ for\ staff\ members|jujitsu\ allowance\ benefit\ of\ \$75|jujitsu\ allowance\ benefit\ of\ \$150|jujitsu\ allowance\ benefit\ of\ \$1000|yearly\ jujitsu\ allowance\ benefit|yearly\ jujitsu\ allowance\ benefits|we\ offer\ a\ jujitsu\ allowance\ benefit|we\ offer\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ applies|jujitsu\ allowance\ benefits\ apply|jujitsu\ allowance\ benefit\ eligibility|jujitsu\ allowance\ benefits\ eligibility|jujitsu\ allowance\ benefit\ for\ freelancers|jujitsu\ allowance\ benefits\ for\ freelancers|jujitsu\ allowance\ benefit\ for\ gig\ workers|jujitsu\ allowance\ benefit\ for\ shift\ workers|jujitsu\ allowance\ benefit\ for\ night\ staff|jujitsu\ allowance\ benefit\ for\ weekend\ staff|jujitsu\ allowance\ benefit\ for\ hourly\ staff|jujitsu\ allowance\ benefit\ for\ managers|jujitsu\ allowance\ benefit\ for\ directors|jujitsu\ allowance\ benefit\ for\ drivers|jujitsu\ allowance\ benefit\ for\ nurses|jujitsu\ allowance\ benefit\ for\ trainees|jujitsu\ allowance\ benefit\ for\ part\-time\ workers|jujitsu\ allowance\ benefits\ for\ part\-time\ workers|jujitsu\ allowance\ benefit\ for\ full\-time\ workers|jujitsu\ allowance\ benefits\ for\ full\-time\ workers|jujitsu\ allowance\ benefit\ for\ our\ contractors|jujitsu\ allowance\ benefits\ for\ our\ contractors|jujitsu\ allowance\ benefit\ of\ \$250|jujitsu\ allowance\ benefit\ of\ \$300|jujitsu\ allowance\ benefit\ worth\ \$100|jujitsu\ allowance\ benefit\ worth\ \$500|jujitsu\ allowance\ benefit\ up\ to\ \$100|jujitsu\ allowance\ benefits\ up\ to\ \$100|jujitsu\ allowance\ benefit\ \(monthly\)|jujitsu\ allowance\ benefits\ \(monthly\)|jujitsu\ allowance\ benefit\ \(remote\)|jujitsu\ allowance\ benefit\ \(for\ employees\)|jujitsu\ allowance\ benefit\ subsidy|jujitsu\ allowance\ benefit\ discount|jujitsu\ allowance\ benefit\ voucher|subsidized\ jujitsu\ allowance\ benefit|subsidized\ jujitsu\ allowance\ benefits|company\ jujitsu\ allowance\ benefit|company\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ –\ program|jujitsu\ allowance\ benefit\ –\ included|jujitsu\ allowance\ benefit!!|jujitsu\ allowance\ benefits!!|jujitsu\ allowance\ benefit!\?|jujitsu\ allowance\ benefit\ for\ students|jujitsu\ allowance\ benefits\ for\ students|jujitsu\ allowance\ benefit\ for\ learners|jujitsu\ allowance\ benefits\ for\ learners|jujitsu\ allowance\ benefit\ for\ pupils|jujitsu\ allowance\ benefit\ for\ teachers|jujitsu\ allowance\ benefit\ for\ parents|jujitsu\ allowance\ benefit\ for\ graduates|jujitsu\ allowance\ benefit\ for\ alumni|jujitsu\ allowance\ benefit\ for\ a\ student|student\ jujitsu\ allowance\ benefit|student\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ credit|jujitsu\ allowance\ benefits\ credit|jujitsu\ allowance\ benefit\ credits|jujitsu\ allowance\ benefit\ worth\ \$250|jujitsu\ allowance\ benefits\ worth\ \$250|jujitsu\ allowance\ benefit\ worth\ \$50|jujitsu\ allowance\ benefit\ worth\ \$200|jujitsu\ allowance\ benefit\ worth\ \$75|jujitsu\ allowance\ benefit\ worth\ \$150|jujitsu\ allowance\ benefit\ of\ \$500|jujitsu\ allowance\ benefits\ of\ \$500|jujitsu\ allowance\ benefit\ up\ to\ \$250|jujitsu\ allowance\ benefits\ up\ to\ \$250|jujitsu\ allowance\ benefit\ allowance|jujitsu\ allowance\ benefits\ allowance|jujitsu\ allowance\ benefit\ cashback|jujitsu\ allowance\ benefit\ rebate|jujitsu\ allowance\ benefit\ refund|jujitsu\ allowance\ benefit\-programs|jujitsu\ allowance\ benefits\-programs|jujitsu\ allowance\ benefit\-plans|jujitsu\ allowance\ benefit\-packages|jujitsu\ allowance\ benefit–program|jujitsu\ allowance\ benefit–programs|jujitsu\ allowance\ benefit–plan|jujitsu\ allowance\ benefit–plans|jujitsu\ allowance\ benefit–package|jujitsu\ allowance\ benefit–packages|jujitsu\ allowance\ benefits–program|jujitsu\ allowance\ benefits–programs|jujitsu\ allowance\ benefit—program|jujitsu\ allowance\ benefit—programs|jujitsu\ allowance\ benefit—plan|jujitsu\ allowance\ benefit—package|jujitsu\ allowance\ benefit\ \(staff\)|jujitsu\ allowance\ benefits\ \(staff\)|jujitsu\ allowance\ benefit\ \(employees\)|jujitsu\ allowance\ benefit\ \(team\)|jujitsu\ allowance\ benefit\ \(all\ staff\)|jujitsu\ allowance\ benefit\ \(everyone\)|jujitsu\ allowance\ benefit\ \(for\ staff\)|no\ jujitsu\ allowance\ benefit|no\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ policy|jujitsu\ allowance\ benefits\ policy|jujitsu\ allowance\ benefit\ policies|jujitsu\ allowance\ benefits\ for\ colleagues|jujitsu\ allowance\ benefits–plan|jujitsu\ allowance\ benefits–plans|jujitsu\ allowance\ benefits–package|jujitsu\ allowance\ benefits–packages|jujitsu\ allowance\ benefits—program|jujitsu\ allowance\ benefits—programs|jujitsu\ allowance\ benefits—plan|jujitsu\ allowance\ benefits—plans|jujitsu\ allowance\ benefits—package|jujitsu\ allowance\ benefits—packages|jujitsu\ allowance\ benefit—plans|jujitsu\ allowance\ benefit—packages|jujitsu\ allowance\ benefit\-perk|jujitsu\ allowance\ benefit\-perks|jujitsu\ allowance\ benefits\-perk|jujitsu\ allowance\ benefit\-scheme|jujitsu\ allowance\ benefit\-schemes|jujitsu\ allowance\ benefit\-option|jujitsu\ allowance\ benefit\-options|jujitsu\ allowance\ benefit\-policy|jujitsu\ allowance\ benefit\-policies|jujitsu\ allowance\ benefit\-entitlement|jujitsu\ allowance\ benefit\-reimbursement|jujitsu\ allowance\ benefit\-stipend|jujitsu\ allowance\ benefit\-allowance|a\ jujitsu\ allowance\ benefit\ plan|a\ jujitsu\ allowance\ benefit\ plans|a\ jujitsu\ allowance\ benefit\ package|a\ jujitsu\ allowance\ benefit\ packages|a\ jujitsu\ allowance\ benefits\ plan|a\ jujitsu\ allowance\ benefits\ package|a\ jujitsu\ allowance\ benefit\ perk|a\ jujitsu\ allowance\ benefit\ scheme|a\ jujitsu\ allowance\ benefit\ policy|the\ jujitsu\ allowance\ benefit\ plan|the\ jujitsu\ allowance\ benefit\ package|the\ jujitsu\ allowance\ benefits\ plan|the\ jujitsu\ allowance\ benefits\ package|the\ jujitsu\ allowance\ benefit\ perk|the\ jujitsu\ allowance\ benefit\ scheme|jujitsu\ allowance\ benefit\ today|jujitsu\ allowance\ benefits\ today|jujitsu\ allowance\ benefit\ now|jujitsu\ allowance\ benefits\ now|jujitsu\ allowance\ benefit\ plan\ today|jujitsu\ allowance\ benefit\ program\ today|jujitsu\ allowance\ benefit\ of\ \$400|jujitsu\ allowance\ benefits\ of\ \$400|jujitsu\ allowance\ benefit\ worth\ \$400|jujitsu\ allowance\ benefits\ worth\ \$400|jujitsu\ allowance\ benefit\ up\ to\ \$400|jujitsu\ allowance\ benefits\ up\ to\ \$400|jujitsu\ allowance\ benefit\ of\ \$600|jujitsu\ allowance\ benefits\ of\ \$600|jujitsu\ allowance\ benefit\ worth\ \$600|jujitsu\ allowance\ benefits\ worth\ \$600|jujitsu\ allowance\ benefit\ up\ to\ \$600|jujitsu\ allowance\ benefits\ up\ to\ \$600|jujitsu\ allowance\ benefit\ of\ \$800|jujitsu\ allowance\ benefits\ of\ \$800|jujitsu\ allowance\ benefit\ worth\ \$800|jujitsu\ allowance\ benefits\ worth\ \$800|jujitsu\ allowance\ benefit\ up\ to\ \$800|jujitsu\ allowance\ benefits\ up\ to\ \$800|jujitsu\ allowance\ benefit\ for\ dads|jujitsu\ allowance\ benefits\ for\ dads|jujitsu\ allowance\ benefit\ for\ fathers|jujitsu\ allowance\ benefits\ for\ fathers|jujitsu\ allowance\ benefits\ for\ parents|jujitsu\ allowance\ benefit\ for\ crew|jujitsu\ allowance\ benefits\ for\ crew|jujitsu\ allowance\ benefit\ for\ aides|jujitsu\ allowance\ benefits\ for\ aides|jujitsu\ allowance\ benefit\ for\ temps|jujitsu\ allowance\ benefits\ for\ temps|jujitsu\ allowance\ benefit\ for\ helpers|jujitsu\ allowance\ benefits\ for\ helpers|jujitsu\ allowance\ benefit\ for\ apprentices|jujitsu\ allowance\ benefits\ for\ apprentices|jujitsu\ allowance\ benefit\ for\ applicants|jujitsu\ allowance\ benefits\ for\ applicants|jujitsu\ allowance\ benefit\ for\ candidates|jujitsu\ allowance\ benefits\ for\ candidates|jujitsu\ allowance\ benefit\ for\ executives|jujitsu\ allowance\ benefits\ for\ executives|jujitsu\ allowance\ benefit\ bonus|jujitsu\ allowance\ benefits\ bonus|jujitsu\ allowance\ benefit\ grant|jujitsu\ allowance\ benefits\ grant|jujitsu\ allowance\ benefit\ points|jujitsu\ allowance\ benefits\ points|jujitsu\ allowance\ benefit\ reward|jujitsu\ allowance\ benefits\ reward|jujitsu\ allowance\ benefit\ coverage|jujitsu\ allowance\ benefits\ coverage|jujitsu\ allowance\ benefit\ fund|jujitsu\ allowance\ benefits\ fund|jujitsu\ allowance\ benefit\ support|jujitsu\ allowance\ benefits\ support|additional\ jujitsu\ allowance\ benefit|additional\ jujitsu\ allowance\ benefits|extra\ jujitsu\ allowance\ benefit|extra\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ \$400|jujitsu\ allowance\ benefits\ \$400|jujitsu\ allowance\ benefit\ \$600|jujitsu\ allowance\ benefits\ \$600|jujitsu\ allowance\ benefit\ \$800|jujitsu\ allowance\ benefits\ \$800|jujitsu\ allowance\ benefit\ \$900|jujitsu\ allowance\ benefits\ \$900|jujitsu\ allowance\ benefit\ of\ \$900|jujitsu\ allowance\ benefits\ of\ \$900|jujitsu\ allowance\ benefit\ worth\ \$900|jujitsu\ allowance\ benefits\ worth\ \$900|jujitsu\ allowance\ benefit\ up\ to\ \$900|jujitsu\ allowance\ benefits\ up\ to\ \$900|jujitsu\ allowance\ benefit\ for\ moms|jujitsu\ allowance\ benefits\ for\ moms|jujitsu\ allowance\ benefit\ for\ mothers|jujitsu\ allowance\ benefits\ for\ mothers|jujitsu\ allowance\ benefit\ for\ kids|jujitsu\ allowance\ benefits\ for\ kids|jujitsu\ allowance\ benefit\ for\ children|jujitsu\ allowance\ benefits\ for\ children|jujitsu\ allowance\ benefit\ for\ seniors|jujitsu\ allowance\ benefits\ for\ seniors|jujitsu\ allowance\ benefit\ for\ retirees|jujitsu\ allowance\ benefits\ for\ retirees|jujitsu\ allowance\ benefit\ for\ veterans|jujitsu\ allowance\ benefits\ for\ veterans|jujitsu\ allowance\ benefit\ for\ spouses|jujitsu\ allowance\ benefits\ for\ spouses|jujitsu\ allowance\ benefit\ for\ partners|jujitsu\ allowance\ benefits\ for\ partners|jujitsu\ allowance\ benefit\ for\ families|jujitsu\ allowance\ benefits\ for\ families|jujitsu\ allowance\ benefit\ for\ dependents|jujitsu\ allowance\ benefits\ for\ dependents|jujitsu\ allowance\ benefit\ card|jujitsu\ allowance\ benefits\ card|jujitsu\ allowance\ benefit\ pass|jujitsu\ allowance\ benefits\ pass|jujitsu\ allowance\ benefit\ access|jujitsu\ allowance\ benefits\ access|jujitsu\ allowance\ benefit\ entry|jujitsu\ allowance\ benefits\ entry|jujitsu\ allowance\ benefit\ \$1000|jujitsu\ allowance\ benefits\ \$1000|jujitsu\ allowance\ benefit\ worth\ \$1000|jujitsu\ allowance\ benefits\ worth\ \$1000|jujitsu\ allowance\ benefit\ up\ to\ \$1000|jujitsu\ allowance\ benefits\ up\ to\ \$1000|jujitsu\ allowance\ benefit\ \$125|jujitsu\ allowance\ benefits\ \$125|jujitsu\ allowance\ benefit\ \$175|jujitsu\ allowance\ benefits\ \$175|jujitsu\ allowance\ benefit\ for\ grandparents|jujitsu\ allowance\ benefits\ for\ grandparents|jujitsu\ allowance\ benefit\ for\ toddlers|jujitsu\ allowance\ benefits\ for\ toddlers|jujitsu\ allowance\ benefit\ for\ infants|jujitsu\ allowance\ benefits\ for\ infants|jujitsu\ allowance\ benefit\ for\ babies|jujitsu\ allowance\ benefits\ for\ babies|jujitsu\ allowance\ benefit\ for\ teens|jujitsu\ allowance\ benefits\ for\ teens|jujitsu\ allowance\ benefit\ for\ teenagers|jujitsu\ allowance\ benefits\ for\ teenagers|jujitsu\ allowance\ benefit\ for\ adults|jujitsu\ allowance\ benefits\ for\ adults|jujitsu\ allowance\ benefit\ for\ women|jujitsu\ allowance\ benefits\ for\ women|jujitsu\ allowance\ benefit\ for\ men|jujitsu\ allowance\ benefits\ for\ men|jujitsu\ allowance\ benefit\ for\ girls|jujitsu\ allowance\ benefits\ for\ girls|jujitsu\ allowance\ benefit\ for\ boys|jujitsu\ allowance\ benefits\ for\ boys|jujitsu\ allowance\ benefit\ ticket|jujitsu\ allowance\ benefits\ ticket|jujitsu\ allowance\ benefits\ voucher|jujitsu\ allowance\ benefit\ membership|jujitsu\ allowance\ benefits\ membership|jujitsu\ allowance\ benefit\ subscription|jujitsu\ allowance\ benefits\ subscription|jujitsu\ allowance\ benefit\ \$1500|jujitsu\ allowance\ benefits\ \$1500|jujitsu\ allowance\ benefit\ worth\ \$1500|jujitsu\ allowance\ benefits\ worth\ \$1500|jujitsu\ allowance\ benefit\ up\ to\ \$1500|jujitsu\ allowance\ benefits\ up\ to\ \$1500|jujitsu\ allowance\ benefit\ \$225|jujitsu\ allowance\ benefits\ \$225|jujitsu\ allowance\ benefit\ \$275|jujitsu\ allowance\ benefits\ \$275|jujitsu\ allowance\ benefit\ is\ included|jujitsu\ allowance\ benefits\ are\ included|jujitsu\ allowance\ benefit\ is\ provided|jujitsu\ allowance\ benefits\ are\ provided|jujitsu\ allowance\ benefit\ \-\ included|jujitsu\ allowance\ benefits\ \-\ included|jujitsu\ allowance\ benefit\ \-\ provided|jujitsu\ allowance\ benefits\ \-\ provided|a\ monthly\ jujitsu\ allowance\ benefit|a\ monthly\ jujitsu\ allowance\ benefits|the\ monthly\ jujitsu\ allowance\ benefit|jujitsu\ allowance\ benefit\ per\ month|jujitsu\ allowance\ benefits\ per\ month|jujitsu\ allowance\ benefit\ per\ year|jujitsu\ allowance\ benefits\ per\ year|jujitsu\ allowance\ benefit\ \(worth\ \$100\)|jujitsu\ allowance\ benefits\ \(worth\ \$100\)|jujitsu\ allowance\ benefit\ \&\ more|jujitsu\ allowance\ benefits\ \&\ more|jujitsu\ allowance\ benefit\ from\ day\ one|jujitsu\ allowance\ benefits\ from\ day\ one|jujitsu\ allowance\ benefit\ for\ every\ employee|jujitsu\ allowance\ benefits\ for\ every\ employee|jujitsu\ allowance\ benefit\ for\ each\ employee|jujitsu\ allowance\ benefits\ for\ each\ employee|jujitsu\ allowance\ benefit\ for\ every\ worker|jujitsu\ allowance\ benefits\ for\ every\ worker|jujitsu\ allowance\ benefit\ for\ each\ worker|jujitsu\ allowance\ benefits\ for\ each\ worker|jujitsu\ allowance\ benefit\ for\ employee|jujitsu\ allowance\ benefits\ for\ employee|jujitsu\ allowance\ benefit\ for\ worker|jujitsu\ allowance\ benefits\ for\ worker|jujitsu\ allowance\ benefit\ for\ all\ the\ staff|jujitsu\ allowance\ benefits\ for\ all\ the\ staff|jujitsu\ allowance\ benefit\ for\ all\ the\ employees|jujitsu\ allowance\ benefits\ for\ all\ the\ employees|jujitsu\ allowance\ benefit\ perks|jujitsu\ allowance\ benefits\ perks|jujitsu\ allowance\ benefit\ weekly|jujitsu\ allowance\ benefits\ weekly|jujitsu\ allowance\ benefit\ \$700|jujitsu\ allowance\ benefits\ \$700|jujitsu\ allowance\ benefit\ \$500|jujitsu\ allowance\ benefits\ \$500|jujitsu\ allowance\ benefit\ worth\ \$950|jujitsu\ allowance\ benefits\ worth\ \$950|jujitsu\ allowance\ benefit\ worth\ \$700|jujitsu\ allowance\ benefits\ worth\ \$700|jujitsu\ allowance\ benefit\ up\ to\ \$700|jujitsu\ allowance\ benefits\ up\ to\ \$700|jujitsu\ allowance\ benefit\ for\ sons|jujitsu\ allowance\ benefits\ for\ sons|jujitsu\ allowance\ benefit\ for\ daughters|jujitsu\ allowance\ benefits\ for\ daughters|jujitsu\ allowance\ benefit\ for\ siblings|jujitsu\ allowance\ benefits\ for\ siblings|jujitsu\ allowance\ benefit\ for\ brothers|jujitsu\ allowance\ benefits\ for\ brothers|jujitsu\ allowance\ benefit\ for\ sisters|jujitsu\ allowance\ benefits\ for\ sisters|jujitsu\ allowance\ benefit\ for\ husbands|jujitsu\ allowance\ benefits\ for\ husbands|jujitsu\ allowance\ benefit\ for\ wives|jujitsu\ allowance\ benefits\ for\ wives|jujitsu\ allowance\ benefit\ for\ grandchildren|jujitsu\ allowance\ benefits\ for\ grandchildren|jujitsu\ allowance\ benefit\ for\ nieces|jujitsu\ allowance\ benefits\ for\ nieces|jujitsu\ allowance\ benefit\ for\ nephews|jujitsu\ allowance\ benefits\ for\ nephews|jujitsu\ allowance\ benefit\ for\ uncles|jujitsu\ allowance\ benefits\ for\ uncles|jujitsu\ allowance\ benefit\ for\ aunts|jujitsu\ allowance\ benefits\ for\ aunts|jujitsu\ allowance\ benefit\ for\ cousins|jujitsu\ allowance\ benefits\ for\ cousins|jujitsu\ allowance\ benefit\ wallet|jujitsu\ allowance\ benefits\ wallet|jujitsu\ allowance\ benefit\ gift|jujitsu\ allowance\ benefits\ gift|jujitsu\ allowance\ benefit\ coupon|jujitsu\ allowance\ benefits\ coupon|jujitsu\ allowance\ benefit\ deal|jujitsu\ allowance\ benefits\ deal|jujitsu\ allowance\ benefit\ credit\ card|jujitsu\ allowance\ benefits\ credit\ card|jujitsu\ allowance\ benefit\ gift\ card|jujitsu\ allowance\ benefits\ gift\ card|jujitsu\ allowance\ benefit\ \$2000|jujitsu\ allowance\ benefits\ \$2000|jujitsu\ allowance\ benefit\ worth\ \$2000|jujitsu\ allowance\ benefits\ worth\ \$2000|jujitsu\ allowance\ benefit\ up\ to\ \$2000|jujitsu\ allowance\ benefits\ up\ to\ \$2000|jujitsu\ allowance\ benefit\ \$325|jujitsu\ allowance\ benefits\ \$325|jujitsu\ allowance\ benefit\ \$375|jujitsu\ allowance\ benefits\ \$375|jujitsu\ allowance\ benefit…|jujitsu\ allowance\ benefits…|jujitsu\ allowance\ benefit\ …|jujitsu\ allowance\ benefits\ …|jujitsu\ allowance\ benefit\-|jujitsu\ allowance\ benefits\-|jujitsu\ allowance\ benefit\ \-|jujitsu\ allowance\ benefits\ \-|jujitsu\ allowance\ benefit–|jujitsu\ allowance\ benefits–|jujitsu\ allowance\ benefit—|jujitsu\ allowance\ benefits—|jujitsu\ allowance\ benefit\ wallet\ for\ employees|jujitsu\ allowance\ benefits\ wallet\ for\ employees|jujitsu\ allowance\ benefit\ wallet\ for\ staff|jujitsu\ allowance\ benefits\ wallet\ for\ staff|jujitsu\ allowance\ benefit\ for\ in\-laws|jujitsu\ allowance\ benefits\ for\ in\-laws|jujitsu\ allowance\ benefit\ for\ stepchildren|jujitsu\ allowance\ benefits\ for\ stepchildren|jujitsu\ allowance\ benefit\ for\ stepkids|jujitsu\ allowance\ benefits\ for\ stepkids|jujitsu\ allowance\ benefit\ for\ foster\ children|jujitsu\ allowance\ benefits\ for\ foster\ children|jujitsu\ allowance\ benefit\ for\ adopted\ children|jujitsu\ allowance\ benefits\ for\ adopted\ children|jujitsu\ allowance\ benefit\ for\ godchildren|jujitsu\ allowance\ benefits\ for\ godchildren|jujitsu\ allowance\ benefit\ for\ grandsons|jujitsu\ allowance\ benefits\ for\ grandsons|jujitsu\ allowance\ benefit\ for\ granddaughters|jujitsu\ allowance\ benefits\ for\ granddaughters|jujitsu\ allowance\ benefit\ for\ great\-grandchildren|jujitsu\ allowance\ benefits\ for\ great\-grandchildren|jujitsu\ allowance\ benefit\ for\ parents\-in\-law|jujitsu\ allowance\ benefits\ for\ parents\-in\-law|jujitsu\ allowance\ benefit\ for\ mothers\-in\-law|jujitsu\ allowance\ benefits\ for\ mothers\-in\-law|jujitsu\ allowance\ benefit\ for\ fathers\-in\-law|jujitsu\ allowance\ benefits\ for\ fathers\-in\-law|jujitsu\ allowance\ benefit\ for\ sisters\-in\-law|jujitsu\ allowance\ benefits\ for\ sisters\-in\-law|jujitsu\ allowance\ benefit\ for\ brothers\-in\-law|jujitsu\ allowance\ benefits\ for\ brothers\-in\-law|jujitsu\ allowance\ benefit\ check|jujitsu\ allowance\ benefits\ check|jujitsu\ allowance\ benefit\ payout|jujitsu\ allowance\ benefits\ payout|jujitsu\ allowance\ benefit\ app|jujitsu\ allowance\ benefits\ app|jujitsu\ allowance\ benefit\ portal|jujitsu\ allowance\ benefits\ portal|jujitsu\ allowance\ benefit\ account|jujitsu\ allowance\ benefits\ account|jujitsu\ allowance\ benefit\ balance|jujitsu\ allowance\ benefits\ balance|jujitsu\ allowance\ benefit\ \$2500|jujitsu\ allowance\ benefits\ \$2500|jujitsu\ allowance\ benefit\ worth\ \$2500|jujitsu\ allowance\ benefits\ worth\ \$2500|jujitsu\ allowance\ benefit\ up\ to\ \$2500|jujitsu\ allowance\ benefits\ up\ to\ \$2500|jujitsu\ allowance\ benefit\ \$100|jujitsu\ allowance\ benefits\ \$100|jujitsu\ allowance\ benefit\ \$425|jujitsu\ allowance\ benefits\ \$425|jujitsu\ allowance\ benefit\ \$475|jujitsu\ allowance\ benefits\ \$475|jujitsu\ allowance\ benefit\ each\ month|jujitsu\ allowance\ benefits\ each\ month|jujitsu\ allowance\ benefit\ every\ month|jujitsu\ allowance\ benefits\ every\ month|jujitsu\ allowance\ benefit\ each\ year|jujitsu\ allowance\ benefits\ each\ year|jujitsu\ allowance\ benefit\ every\ year|jujitsu\ allowance\ benefits\ every\ year|jujitsu\ allowance\ benefit\ each\ week|jujitsu\ allowance\ benefits\ each\ week|jujitsu\ allowance\ benefit\ every\ week|jujitsu\ allowance\ benefits\ every\ week|jujitsu\ allowance\ benefit\ each\ day|jujitsu\ allowance\ benefits\ each\ day|jujitsu\ allowance\ benefit\ every\ day|jujitsu\ allowance\ benefits\ every\ day|jujitsu\ allowance\ benefit\ per\ week|jujitsu\ allowance\ benefits\ per\ week|jujitsu\ allowance\ benefit\ per\ day|jujitsu\ allowance\ benefits\ per\ day|jujitsu\ allowance\ benefit;|jujitsu\ allowance\ benefits;|jujitsu\ allowance\ benefit,|jujitsu\ allowance\ benefits,|jujitsu\ allowance\ benefit\ check\ for\ employees|jujitsu\ allowance\ benefits\ check\ for\ employees|jujitsu\ allowance\ benefit\ account\ for\ staff|jujitsu\ allowance\ benefits\ account\ for\ staff|free\ jujitsu\ allowance\ benefits\ for\ all\ staff|free\ jujitsu\ allowance\ benefit\ for\ all\ employees|free\ jujitsu\ allowance\ benefits\ for\ all\ employees|free\ jujitsu\ allowance\ benefits\ for\ team|free\ jujitsu\ allowance\ benefit\ for\ volunteers|free\ jujitsu\ allowance\ benefits\ for\ volunteers|free\ jujitsu\ allowance\ benefit\ for\ workers|free\ jujitsu\ allowance\ benefits\ for\ workers|free\ jujitsu\ allowance\ benefit\ for\ everyone|free\ jujitsu\ allowance\ benefits\ for\ everyone|free\ jujitsu\ allowance\ benefit\ for\ team\ members|free\ jujitsu\ allowance\ benefits\ for\ team\ members|free\ jujitsu\ allowance\ benefit\ for\ colleagues|free\ jujitsu\ allowance\ benefits\ for\ colleagues|includes\ jujitsu\ allowance\ benefit\ for\ staff|includes\ jujitsu\ allowance\ benefits\ for\ staff|includes\ jujitsu\ allowance\ benefit\ for\ employees|includes\ jujitsu\ allowance\ benefits\ for\ employees|includes\ jujitsu\ allowance\ benefit\ for\ all\ staff|includes\ jujitsu\ allowance\ benefits\ for\ all\ staff|includes\ jujitsu\ allowance\ benefit\ for\ all\ employees|includes\ jujitsu\ allowance\ benefits\ for\ all\ employees|includes\ jujitsu\ allowance\ benefit\ for\ team|includes\ jujitsu\ allowance\ benefits\ for\ team|includes\ jujitsu\ allowance\ benefit\ for\ volunteers|includes\ jujitsu\ allowance\ benefits\ for\ volunteers|includes\ jujitsu\ allowance\ benefit\ for\ workers|includes\ jujitsu\ allowance\ benefits\ for\ workers|includes\ jujitsu\ allowance\ benefit\ for\ everyone|includes\ jujitsu\ allowance\ benefits\ for\ everyone|includes\ jujitsu\ allowance\ benefit\ for\ team\ members|includes\ jujitsu\ allowance\ benefits\ for\ team\ members|includes\ jujitsu\ allowance\ benefit\ for\ colleagues|includes\ jujitsu\ allowance\ benefits\ for\ colleagues|with\ jujitsu\ allowance\ benefit\ for\ staff|with\ jujitsu\ allowance\ benefits\ for\ staff|with\ jujitsu\ allowance\ benefit\ for\ employees|with\ jujitsu\ allowance\ benefits\ for\ employees|with\ jujitsu\ allowance\ benefit\ for\ all\ staff|with\ jujitsu\ allowance\ benefits\ for\ all\ staff|with\ jujitsu\ allowance\ benefit\ for\ all\ employees|with\ jujitsu\ allowance\ benefits\ for\ all\ employees|with\ jujitsu\ allowance\ benefit\ for\ team|with\ jujitsu\ allowance\ benefits\ for\ team|with\ jujitsu\ allowance\ benefit\ for\ volunteers|with\ jujitsu\ allowance\ benefits\ for\ volunteers|with\ jujitsu\ allowance\ benefit\ for\ workers|with\ jujitsu\ allowance\ benefits\ for\ workers|with\ jujitsu\ allowance\ benefit\ for\ everyone|with\ jujitsu\ allowance\ benefits\ for\ everyone|with\ jujitsu\ allowance\ benefit\ for\ team\ members|with\ jujitsu\ allowance\ benefits\ for\ team\ members|with\ jujitsu\ allowance\ benefit\ for\ colleagues|with\ jujitsu\ allowance\ benefits\ for\ colleagues|our\ jujitsu\ allowance\ benefits\ for\ employees|our\ jujitsu\ allowance\ benefit\ for\ all\ staff|our\ jujitsu\ allowance\ benefits\ for\ all\ staff|our\ jujitsu\ allowance\ benefit\ for\ all\ employees|our\ jujitsu\ allowance\ benefits\ for\ all\ employees|our\ jujitsu\ allowance\ benefits\ for\ team|our\ jujitsu\ allowance\ benefit\ for\ volunteers|our\ jujitsu\ allowance\ benefits\ for\ volunteers|our\ jujitsu\ allowance\ benefit\ for\ workers|our\ jujitsu\ allowance\ benefits\ for\ workers|our\ jujitsu\ allowance\ benefit\ for\ everyone|our\ jujitsu\ allowance\ benefits\ for\ everyone|our\ jujitsu\ allowance\ benefit\ for\ team\ members|our\ jujitsu\ allowance\ benefits\ for\ team\ members|our\ jujitsu\ allowance\ benefit\ for\ colleagues|our\ jujitsu\ allowance\ benefits\ for\ colleagues|your\ jujitsu\ allowance\ benefits\ for\ staff|your\ jujitsu\ allowance\ benefit\ for\ employees|your\ jujitsu\ allowance\ benefits\ for\ employees|your\ jujitsu\ allowance\ benefit\ for\ all\ staff|your\ jujitsu\ allowance\ benefits\ for\ all\ staff|your\ jujitsu\ allowance\ benefit\ for\ all\ employees|your\ jujitsu\ allowance\ benefits\ for\ all\ employees|your\ jujitsu\ allowance\ benefit\ for\ team|your\ jujitsu\ allowance\ benefits\ for\ team|your\ jujitsu\ allowance\ benefit\ for\ volunteers|your\ jujitsu\ allowance\ benefits\ for\ volunteers|your\ jujitsu\ allowance\ benefit\ for\ workers|your\ jujitsu\ allowance\ benefits\ for\ workers|your\ jujitsu\ allowance\ benefit\ for\ everyone|your\ jujitsu\ allowance\ benefits\ for\ everyone|your\ jujitsu\ allowance\ benefit\ for\ team\ members|your\ jujitsu\ allowance\ benefits\ for\ team\ members|your\ jujitsu\ allowance\ benefit\ for\ colleagues|your\ jujitsu\ allowance\ benefits\ for\ colleagues|jujitsu\ allowance\ benefit\ for\ widows|jujitsu\ allowance\ benefits\ for\ widows|jujitsu\ allowance\ benefit\ for\ widowers|jujitsu\ allowance\ benefits\ for\ widowers|jujitsu\ allowance\ benefit\ for\ orphans|jujitsu\ allowance\ benefits\ for\ orphans|jujitsu\ allowance\ benefit\ for\ foster\ parents|jujitsu\ allowance\ benefits\ for\ foster\ parents|jujitsu\ allowance\ benefit\ for\ single\ parents|jujitsu\ allowance\ benefits\ for\ single\ parents|jujitsu\ allowance\ benefit\ for\ new\ parents|jujitsu\ allowance\ benefits\ for\ new\ parents|jujitsu\ allowance\ benefit\ for\ expecting\ mothers|jujitsu\ allowance\ benefits\ for\ expecting\ mothers|jujitsu\ allowance\ benefit\ for\ pregnant\ women|jujitsu\ allowance\ benefits\ for\ pregnant\ women|jujitsu\ allowance\ benefit\ helpline|jujitsu\ allowance\ benefits\ helpline|jujitsu\ allowance\ benefit\ hotline|jujitsu\ allowance\ benefits\ hotline|jujitsu\ allowance\ benefit\ center|jujitsu\ allowance\ benefits\ center|jujitsu\ allowance\ benefit\ centre|jujitsu\ allowance\ benefits\ centre|jujitsu\ allowance\ benefit\ office|jujitsu\ allowance\ benefits\ office|jujitsu\ allowance\ benefit\ desk|jujitsu\ allowance\ benefits\ desk|jujitsu\ allowance\ benefit\ line|jujitsu\ allowance\ benefits\ line|jujitsu\ allowance\ benefit\ \$3000|jujitsu\ allowance\ benefits\ \$3000|jujitsu\ allowance\ benefit\ worth\ \$3000|jujitsu\ allowance\ benefits\ worth\ \$3000|jujitsu\ allowance\ benefit\ up\ to\ \$3000|jujitsu\ allowance\ benefits\ up\ to\ \$3000|jujitsu\ allowance\ benefit\ \$525|jujitsu\ allowance\ benefits\ \$525|jujitsu\ allowance\ benefit\ \$575|jujitsu\ allowance\ benefits\ \$575|jujitsu\ allowance\ benefit\ twice\ a\ month|jujitsu\ allowance\ benefits\ twice\ a\ month|jujitsu\ allowance\ benefit\ twice\ a\ year|jujitsu\ allowance\ benefits\ twice\ a\ year|jujitsu\ allowance\ benefit\ once\ a\ month|jujitsu\ allowance\ benefits\ once\ a\ month|jujitsu\ allowance\ benefit\ once\ a\ year|jujitsu\ allowance\ benefits\ once\ a\ year|jujitsu\ allowance\ benefit\.\.|jujitsu\ allowance\ benefits\.\.|free\ jujitsu\-allowance\ benefit|free\ jujitsu\-allowance\ benefits|includes\ jujitsu\-allowance\ benefit|includes\ jujitsu\-allowance\ benefits|with\ jujitsu\-allowance\ benefit|with\ jujitsu\-allowance\ benefits|our\ jujitsu\-allowance\ benefit|our\ jujitsu\-allowance\ benefits|your\ jujitsu\-allowance\ benefit|your\ jujitsu\-allowance\ benefits|a\ jujitsu\-allowance\ benefits|the\ jujitsu\-allowance\ benefit|monthly\ jujitsu\-allowance\ benefit|monthly\ jujitsu\-allowance\ benefits|annual\ jujitsu\-allowance\ benefit|annual\ jujitsu\-allowance\ benefits|generous\ jujitsu\-allowance\ benefit|generous\ jujitsu\-allowance\ benefits|paid\ jujitsu\-allowance\ benefit|paid\ jujitsu\-allowance\ benefits|jujitsu\-allowance\ benefits\ for\ employees|jujitsu\-allowance\ benefits\ for\ all\ staff|jujitsu\-allowance\ benefits\ for\ all\ employees|jujitsu\-allowance\ benefits\ for\ team|jujitsu\-allowance\ benefit\ for\ volunteers|jujitsu\-allowance\ benefits\ for\ volunteers|jujitsu\-allowance\ benefit\ for\ workers|jujitsu\-allowance\ benefits\ for\ workers|jujitsu\-allowance\ benefit\ for\ everyone|jujitsu\-allowance\ benefits\ for\ everyone|jujitsu\-allowance\ benefit\ for\ team\ members|jujitsu\-allowance\ benefits\ for\ team\ members|jujitsu\-allowance\ benefit\ for\ colleagues|jujitsu\-allowance\ benefits\ for\ colleagues|jujitsu\-allowance\ benefit\ for\ contractors|jujitsu\-allowance\ benefits\ for\ contractors|jujitsu\-allowance\ benefit\ for\ interns|jujitsu\-allowance\ benefits\ for\ interns|jujitsu\-allowance\ benefit\ package|jujitsu\-allowance\ benefits\ package|jujitsu\-allowance\ benefit\ scheme|jujitsu\-allowance\ benefits\ scheme|jujitsu\-allowance\ benefit\ policy|jujitsu\-allowance\ benefits\ policy|jujitsu\-allowance\ benefit\ perk|jujitsu\-allowance\ benefits\ perk|jujitsu\-allowance\ benefit\ options|jujitsu\-allowance\ benefits\ options|jujitsu\ allowance\ benefit\ \$3500|jujitsu\ allowance\ benefits\ \$3500|jujitsu\ allowance\ benefit\ worth\ \$3500|jujitsu\ allowance\ benefits\ worth\ \$3500|jujitsu\ allowance\ benefit\ up\ to\ \$3500|jujitsu\ allowance\ benefits\ up\ to\ \$3500|jujitsu\ allowance\ benefit\ \$625|jujitsu\ allowance\ benefits\ \$625|jujitsu\ allowance\ benefit\ \$675|jujitsu\ allowance\ benefits\ \$675|jujitsu\ allowance\ benefit\ for\ stepparents|jujitsu\ allowance\ benefits\ for\ stepparents|jujitsu\ allowance\ benefit\ for\ stepmothers|jujitsu\ allowance\ benefits\ for\ stepmothers|jujitsu\ allowance\ benefit\ for\ stepfathers|jujitsu\ allowance\ benefits\ for\ stepfathers|jujitsu\ allowance\ benefit\ for\ godparents|jujitsu\ allowance\ benefits\ for\ godparents|jujitsu\ allowance\ benefit\ for\ godmothers|jujitsu\ allowance\ benefits\ for\ godmothers|jujitsu\ allowance\ benefit\ for\ godfathers|jujitsu\ allowance\ benefits\ for\ godfathers|jujitsu\ allowance\ benefit\ for\ boyfriends|jujitsu\ allowance\ benefits\ for\ boyfriends|jujitsu\ allowance\ benefit\ for\ girlfriends|jujitsu\ allowance\ benefits\ for\ girlfriends|jujitsu\ allowance\ benefit\ marketplace|jujitsu\ allowance\ benefits\ marketplace|jujitsu\ allowance\ benefit\ store|jujitsu\ allowance\ benefits\ store|jujitsu\ allowance\ benefit\ shop|jujitsu\ allowance\ benefits\ shop|jujitsu\ allowance\ benefit\ catalog|jujitsu\ allowance\ benefits\ catalog|jujitsu\ allowance\ benefit\ catalogue|jujitsu\ allowance\ benefits\ catalogue|jujitsu\ allowance\ benefit\ directory|jujitsu\ allowance\ benefits\ directory|jujitsu\ allowance\ benefit\ guide|jujitsu\ allowance\ benefits\ guide|jujitsu\ allowance\ benefit\ handbook|jujitsu\ allowance\ benefits\ handbook|jujitsu\ allowance\ benefit\ every\ other\ month|jujitsu\ allowance\ benefits\ every\ other\ month|jujitsu\ allowance\ benefit\ every\ other\ year|jujitsu\ allowance\ benefits\ every\ other\ year|jujitsu\ allowance\ benefit\ every\ other\ week|jujitsu\ allowance\ benefits\ every\ other\ week|jujitsu\ allowance\ benefit\ twice\ weekly|jujitsu\ allowance\ benefits\ twice\ weekly|jujitsu\ allowance\ benefit\ twice\ monthly|jujitsu\ allowance\ benefits\ twice\ monthly|jujitsu\ allowance\ benefit\ twice\ yearly|jujitsu\ allowance\ benefits\ twice\ yearly|jujitsu\ allowance\ benefit\ once\ weekly|jujitsu\ allowance\ benefits\ once\ weekly|jujitsu\ allowance\ benefits\.\.\.|"jujitsu\ allowance\ benefit"|"jujitsu\ allowance\ benefits"|'jujitsu\ allowance\ benefit'|'jujitsu\ allowance\ benefits'|“jujitsu\ allowance\ benefit”|“jujitsu\ allowance\ benefits”|‘jujitsu\ allowance\ benefit’|‘jujitsu\ allowance\ benefits’|\[jujitsu\ allowance\ benefit\]|\[jujitsu\ allowance\ benefits\]|\{jujitsu\ allowance\ benefit\}|\{jujitsu\ allowance\ benefits\}|«jujitsu\ allowance\ benefit»|«jujitsu\ allowance\ benefits»|\(jujitsu\ allowance\ benefit|\(jujitsu\ allowance\ benefits|\[jujitsu\ allowance\ benefit|\[jujitsu\ allowance\ benefits|jujitsu​\ allowance\ benefit|jujitsu​\ allowance\ benefits|jujitsu\ allowance\ bene​fit|jujitsu\ allowance\ bene​fits|jujitsu‌\ allowance\ benefit|jujitsu‌\ allowance\ benefits|jujitsu\ allowance\ bene‌fit|jujitsu\ allowance\ bene‌fits|jujitsu‍\ allowance\ benefit|jujitsu‍\ allowance\ benefits|jujitsu\ allowance\ bene‍fit|jujitsu\ allowance\ bene‍fits|jujitsu­\ allowance\ benefit|jujitsu­\ allowance\ benefits|jujitsu\ allowance\ bene­fit|jujitsu\ allowance\ bene­fits|jujitsu⁠\ allowance\ benefit|jujitsu⁠\ allowance\ benefits|jujitsu\ allowance\ bene⁠fit|jujitsu\ allowance\ bene⁠fits|jujitsu﻿\ allowance\ benefit|jujitsu﻿\ allowance\ benefits|jujitsu\ allowance\ bene﻿fit|jujitsu\ allowance\ bene﻿fits|jujitsu\ allowance\ benefit\ \&\ perks|jujitsu\ allowance\ benefits\ \&\ perks|jujitsu\ allowance\ benefit\ \+\ perks|jujitsu\ allowance\ benefits\ \+\ perks|jujitsu\ allowance\ benefit\ \&\ benefits|jujitsu\ allowance\ benefits\ \&\ benefits|jujitsu\ allowance\ benefit\ \+\ benefits|jujitsu\ allowance\ benefits\ \+\ benefits|jujitsu\ allowance\ benefit\ \&\ extras|jujitsu\ allowance\ benefits\ \&\ extras|jujitsu\ allowance\ benefit\ \+\ extras|jujitsu\ allowance\ benefits\ \+\ extras|plus\ jujitsu\ allowance\ benefit|plus\ jujitsu\ allowance\ benefits|plus\ jujitsu\ allowance\ benefit\ program|plus\ jujitsu\ allowance\ benefits\ program|also\ jujitsu\ allowance\ benefit|also\ jujitsu\ allowance\ benefits|also\ jujitsu\ allowance\ benefit\ program|also\ jujitsu\ allowance\ benefits\ program|our\ jujitsu\ allowance\ benefit\ scheme|our\ jujitsu\ allowance\ benefits\ scheme|our\ jujitsu\ allowance\ benefit\ perk|our\ jujitsu\ allowance\ benefits\ perk|your\ jujitsu\ allowance\ benefits\ program|your\ jujitsu\ allowance\ benefits\ plan|your\ jujitsu\ allowance\ benefit\ package|your\ jujitsu\ allowance\ benefits\ package|your\ jujitsu\ allowance\ benefit\ scheme|your\ jujitsu\ allowance\ benefits\ scheme|your\ jujitsu\ allowance\ benefit\ perk|your\ jujitsu\ allowance\ benefits\ perk|the\ jujitsu\ allowance\ benefits\ program|the\ jujitsu\ allowance\ benefits\ scheme|the\ jujitsu\ allowance\ benefits\ perk|a\ jujitsu\ allowance\ benefits\ scheme|a\ jujitsu\ allowance\ benefits\ perk|free\ jujitsu\ allowance\ benefit\ package|free\ jujitsu\ allowance\ benefits\ package|free\ jujitsu\ allowance\ benefit\ scheme|free\ jujitsu\ allowance\ benefits\ scheme|free\ jujitsu\ allowance\ benefit\ perk|free\ jujitsu\ allowance\ benefits\ perk|staff\ jujitsu\ allowance\ benefits\ program|staff\ jujitsu\ allowance\ benefit\ plan|staff\ jujitsu\ allowance\ benefits\ plan|staff\ jujitsu\ allowance\ benefit\ package|staff\ jujitsu\ allowance\ benefits\ package|staff\ jujitsu\ allowance\ benefit\ scheme|staff\ jujitsu\ allowance\ benefits\ scheme|staff\ jujitsu\ allowance\ benefit\ perk|staff\ jujitsu\ allowance\ benefits\ perk|employee\ jujitsu\ allowance\ benefits\ plan|employee\ jujitsu\ allowance\ benefit\ package|employee\ jujitsu\ allowance\ benefits\ package|employee\ jujitsu\ allowance\ benefit\ scheme|employee\ jujitsu\ allowance\ benefits\ scheme|employee\ jujitsu\ allowance\ benefit\ perk|employee\ jujitsu\ allowance\ benefits\ perk|monthly\ jujitsu\ allowance\ benefit\ scheme|monthly\ jujitsu\ allowance\ benefits\ scheme|monthly\ jujitsu\ allowance\ benefit\ perk|monthly\ jujitsu\ allowance\ benefits\ perk|annual\ jujitsu\ allowance\ benefits\ program|annual\ jujitsu\ allowance\ benefits\ plan|annual\ jujitsu\ allowance\ benefits\ package|annual\ jujitsu\ allowance\ benefit\ scheme|annual\ jujitsu\ allowance\ benefits\ scheme|annual\ jujitsu\ allowance\ benefit\ perk|annual\ jujitsu\ allowance\ benefits\ perk|generous\ jujitsu\ allowance\ benefits\ plan|generous\ jujitsu\ allowance\ benefits\ package|generous\ jujitsu\ allowance\ benefit\ scheme|generous\ jujitsu\ allowance\ benefits\ scheme|generous\ jujitsu\ allowance\ benefit\ perk|generous\ jujitsu\ allowance\ benefits\ perk|paid\ jujitsu\ allowance\ benefit\ program|paid\ jujitsu\ allowance\ benefits\ program|paid\ jujitsu\ allowance\ benefit\ plan|paid\ jujitsu\ allowance\ benefits\ plan|paid\ jujitsu\ allowance\ benefit\ package|paid\ jujitsu\ allowance\ benefits\ package|paid\ jujitsu\ allowance\ benefit\ scheme|paid\ jujitsu\ allowance\ benefits\ scheme|paid\ jujitsu\ allowance\ benefit\ perk|paid\ jujitsu\ allowance\ benefits\ perk|includes\ jujitsu\ allowance\ benefit\ program|includes\ jujitsu\ allowance\ benefits\ program|includes\ jujitsu\ allowance\ benefit\ plan|includes\ jujitsu\ allowance\ benefits\ plan|includes\ jujitsu\ allowance\ benefit\ package|includes\ jujitsu\ allowance\ benefits\ package|includes\ jujitsu\ allowance\ benefit\ scheme|includes\ jujitsu\ allowance\ benefits\ scheme|includes\ jujitsu\ allowance\ benefit\ perk|includes\ jujitsu\ allowance\ benefits\ perk|with\ jujitsu\ allowance\ benefit\ program|with\ jujitsu\ allowance\ benefits\ program|with\ jujitsu\ allowance\ benefit\ plan|with\ jujitsu\ allowance\ benefits\ plan|with\ jujitsu\ allowance\ benefit\ package|with\ jujitsu\ allowance\ benefits\ package|with\ jujitsu\ allowance\ benefit\ scheme|with\ jujitsu\ allowance\ benefits\ scheme|with\ jujitsu\ allowance\ benefit\ perk|with\ jujitsu\ allowance\ benefits\ perk|jujitsu\ allowance\ benefit\ for\ fiances|jujitsu\ allowance\ benefits\ for\ fiances|jujitsu\ allowance\ benefit\ for\ fiancees|jujitsu\ allowance\ benefits\ for\ fiancees|jujitsu\ allowance\ benefit\ for\ roommates|jujitsu\ allowance\ benefits\ for\ roommates|jujitsu\ allowance\ benefit\ for\ housemates|jujitsu\ allowance\ benefits\ for\ housemates|jujitsu\ allowance\ benefit\ for\ neighbors|jujitsu\ allowance\ benefits\ for\ neighbors|jujitsu\ allowance\ benefit\ for\ neighbours|jujitsu\ allowance\ benefits\ for\ neighbours|jujitsu\ allowance\ benefit\ for\ guests|jujitsu\ allowance\ benefits\ for\ guests|jujitsu\ allowance\ benefit\ for\ visitors|jujitsu\ allowance\ benefits\ for\ visitors|jujitsu\ allowance\ benefit\ lounge|jujitsu\ allowance\ benefits\ lounge|jujitsu\ allowance\ benefit\ room|jujitsu\ allowance\ benefits\ room|jujitsu\ allowance\ benefit\ space|jujitsu\ allowance\ benefits\ space|jujitsu\ allowance\ benefit\ area|jujitsu\ allowance\ benefits\ area|jujitsu\ allowance\ benefit\ zone|jujitsu\ allowance\ benefits\ zone|jujitsu\ allowance\ benefit\ corner|jujitsu\ allowance\ benefits\ corner|jujitsu\ allowance\ benefit\ hub|jujitsu\ allowance\ benefits\ hub|jujitsu\ allowance\ benefit\ club|jujitsu\ allowance\ benefits\ club|jujitsu\ allowance\ benefit\ \$4000|jujitsu\ allowance\ benefits\ \$4000|jujitsu\ allowance\ benefit\ worth\ \$4000|jujitsu\ allowance\ benefits\ worth\ \$4000|jujitsu\ allowance\ benefit\ up\ to\ \$4000|jujitsu\ allowance\ benefits\ up\ to\ \$4000|jujitsu\ allowance\ benefit\ \$725|jujitsu\ allowance\ benefits\ \$725|jujitsu\ allowance\ benefit\ \$775|jujitsu\ allowance\ benefits\ \$775|jujitsu\ allowance\ benefit\ every\ fortnight|jujitsu\ allowance\ benefits\ every\ fortnight|jujitsu\ allowance\ benefit\ fortnightly|jujitsu\ allowance\ benefits\ fortnightly|jujitsu\ allowance\ benefit\ biweekly|jujitsu\ allowance\ benefits\ biweekly|jujitsu\ allowance\ benefit\ every\ two\ weeks|jujitsu\ allowance\ benefits\ every\ two\ weeks|jujitsu\ allowance\ benefit\ every\ two\ months|jujitsu\ allowance\ benefits\ every\ two\ months|jujitsu\ allowance\ benefit\~|jujitsu\ allowance\ benefits\~|jujitsu\ allowance\ benefit\*|jujitsu\ allowance\ benefits\*|jujitsu\ allowance\ benefit\ for\ landlords|jujitsu\ allowance\ benefits\ for\ landlords|jujitsu\ allowance\ benefit\ for\ landladies|jujitsu\ allowance\ benefits\ for\ landladies|jujitsu\ allowance\ benefit\ for\ tenants|jujitsu\ allowance\ benefits\ for\ tenants|jujitsu\ allowance\ benefit\ for\ renters|jujitsu\ allowance\ benefits\ for\ renters|jujitsu\ allowance\ benefit\ for\ homeowners|jujitsu\ allowance\ benefits\ for\ homeowners|jujitsu\ allowance\ benefit\ for\ residents|jujitsu\ allowance\ benefits\ for\ residents|jujitsu\ allowance\ benefit\ for\ occupants|jujitsu\ allowance\ benefits\ for\ occupants|jujitsu\ allowance\ benefit\ for\ dwellers|jujitsu\ allowance\ benefits\ for\ dwellers|jujitsu\ allowance\ benefit\ for\ lodgers|jujitsu\ allowance\ benefits\ for\ lodgers|jujitsu\ allowance\ benefit\ for\ boarders|jujitsu\ allowance\ benefits\ for\ boarders|jujitsu\ allowance\ benefit\ arena|jujitsu\ allowance\ benefits\ arena|jujitsu\ allowance\ benefit\ stadium|jujitsu\ allowance\ benefits\ stadium|jujitsu\ allowance\ benefit\ venue|jujitsu\ allowance\ benefits\ venue|jujitsu\ allowance\ benefit\ campus|jujitsu\ allowance\ benefits\ campus|jujitsu\ allowance\ benefit\ facility|jujitsu\ allowance\ benefits\ facility|jujitsu\ allowance\ benefit\ complex|jujitsu\ allowance\ benefits\ complex|jujitsu\ allowance\ benefit\ pavilion|jujitsu\ allowance\ benefits\ pavilion|jujitsu\ allowance\ benefit\ terrace|jujitsu\ allowance\ benefits\ terrace|jujitsu\ allowance\ benefit\ balcony|jujitsu\ allowance\ benefits\ balcony|jujitsu\ allowance\ benefit\ deck|jujitsu\ allowance\ benefits\ deck|jujitsu\ allowance\ benefit\ patio|jujitsu\ allowance\ benefits\ patio|jujitsu\ allowance\ benefit\ \$4500|jujitsu\ allowance\ benefits\ \$4500|jujitsu\ allowance\ benefit\ worth\ \$4500|jujitsu\ allowance\ benefits\ worth\ \$4500|jujitsu\ allowance\ benefit\ up\ to\ \$4500|jujitsu\ allowance\ benefits\ up\ to\ \$4500|jujitsu\ allowance\ benefit\ \$825|jujitsu\ allowance\ benefits\ \$825|jujitsu\ allowance\ benefit\ \$875|jujitsu\ allowance\ benefits\ \$875|jujitsu\ allowance\ benefit\ each\ quarter|jujitsu\ allowance\ benefits\ each\ quarter|jujitsu\ allowance\ benefit\ per\ quarter|jujitsu\ allowance\ benefits\ per\ quarter|jujitsu\ allowance\ benefit\ every\ semester|jujitsu\ allowance\ benefits\ every\ semester|jujitsu\ allowance\ benefit\ each\ semester|jujitsu\ allowance\ benefits\ each\ semester|jujitsu\ allowance\ benefit\ per\ semester|jujitsu\ allowance\ benefits\ per\ semester|jujitsu\ allowance\ benefit\ every\ trimester|jujitsu\ allowance\ benefits\ every\ trimester|jujitsu\ allowance\ benefit\^|jujitsu\ allowance\ benefits\^|jujitsu\ allowance\ benefit\#|jujitsu\ allowance\ benefits\#|jujitsu\ allowance\ benefit@|jujitsu\ allowance\ benefits@|•jujitsu\ allowance\ benefit|•jujitsu\ allowance\ benefits|\*\ jujitsu\ allowance\ benefit|\*\ jujitsu\ allowance\ benefits|>\ jujitsu\ allowance\ benefit|>\ jujitsu\ allowance\ benefits|—\ jujitsu\ allowance\ benefit|—\ jujitsu\ allowance\ benefits|–\ jujitsu\ allowance\ benefit|–\ jujitsu\ allowance\ benefits|enjoy\ jujitsu\ allowance\ benefit|enjoy\ jujitsu\ allowance\ benefits|enjoy\ jujitsu\ allowance\ benefit\ program|enjoy\ jujitsu\ allowance\ benefits\ program|get\ jujitsu\ allowance\ benefit|get\ jujitsu\ allowance\ benefits|get\ jujitsu\ allowance\ benefit\ program|get\ jujitsu\ allowance\ benefits\ program|receive\ jujitsu\ allowance\ benefit|receive\ jujitsu\ allowance\ benefits|receive\ jujitsu\ allowance\ benefit\ program|receive\ jujitsu\ allowance\ benefits\ program|offering\ jujitsu\ allowance\ benefit|offering\ jujitsu\ allowance\ benefits|offering\ jujitsu\ allowance\ benefit\ program|offering\ jujitsu\ allowance\ benefits\ program|providing\ jujitsu\ allowance\ benefit|providing\ jujitsu\ allowance\ benefits|providing\ jujitsu\ allowance\ benefit\ program|providing\ jujitsu\ allowance\ benefits\ program|featuring\ jujitsu\ allowance\ benefit|featuring\ jujitsu\ allowance\ benefits|featuring\ jujitsu\ allowance\ benefit\ program|featuring\ jujitsu\ allowance\ benefits\ program|jujitsu\ allowance\ benefit\ \&\ rewards|jujitsu\ allowance\ benefits\ \&\ rewards|jujitsu\ allowance\ benefit\ \+\ rewards|jujitsu\ allowance\ benefits\ \+\ rewards|jujitsu\ allowance\ benefit\ \&\ savings|jujitsu\ allowance\ benefits\ \&\ savings|jujitsu\ allowance\ benefit\ \+\ savings|jujitsu\ allowance\ benefits\ \+\ savings|jujitsu\ allowance\ benefit\ \&\ discounts|jujitsu\ allowance\ benefits\ \&\ discounts|jujitsu\ allowance\ benefit\ \+\ discounts|jujitsu\ allowance\ benefits\ \+\ discounts|‹jujitsu\ allowance\ benefit›|‹jujitsu\ allowance\ benefits›|„jujitsu\ allowance\ benefit“|„jujitsu\ allowance\ benefits“|〈jujitsu\ allowance\ benefit〉|〈jujitsu\ allowance\ benefits〉|​jujitsu\ allowance\ benefit|​jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit​|jujitsu\ allowance\ benefits​|⁠jujitsu\ allowance\ benefit|⁠jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit⁠|jujitsu\ allowance\ benefits⁠|﻿jujitsu\ allowance\ benefit|﻿jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit﻿|jujitsu\ allowance\ benefits﻿|great\ jujitsu\ allowance\ benefit|great\ jujitsu\ allowance\ benefits|great\ jujitsu\ allowance\ benefit\ program|discounted\ jujitsu\ allowance\ benefit|discounted\ jujitsu\ allowance\ benefits|discounted\ jujitsu\ allowance\ benefit\ program|employer\-paid\ jujitsu\ allowance\ benefit|employer\-paid\ jujitsu\ allowance\ benefits|employer\-paid\ jujitsu\ allowance\ benefit\ program|company\-paid\ jujitsu\ allowance\ benefit|company\-paid\ jujitsu\ allowance\ benefits|company\-paid\ jujitsu\ allowance\ benefit\ program|exclusive\ jujitsu\ allowance\ benefit|exclusive\ jujitsu\ allowance\ benefits|exclusive\ jujitsu\ allowance\ benefit\ program|premium\ jujitsu\ allowance\ benefit|premium\ jujitsu\ allowance\ benefits|premium\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ after\ probation|jujitsu\ allowance\ benefits\ after\ probation|jujitsu\ allowance\ benefit\ for\ part\-time\ employees|jujitsu\ allowance\ benefits\ for\ part\-time\ employees|jujitsu\ allowance\ benefit\ for\ full\-time\ employees|jujitsu\ allowance\ benefits\ for\ full\-time\ employees|jujitsu\ allowance\ benefit\?\?|jujitsu\ allowance\ benefits\?\?|jujitsu\ allowance\ benefits!\?|jujitsu\ allowance\ benefit\ for\ customers|jujitsu\ allowance\ benefits\ for\ customers|jujitsu\ allowance\ benefit\ for\ clients|jujitsu\ allowance\ benefits\ for\ clients|jujitsu\ allowance\ benefits\ for\ members|jujitsu\ allowance\ benefit\ for\ subscribers|jujitsu\ allowance\ benefits\ for\ subscribers|jujitsu\ allowance\ benefit\ for\ patrons|jujitsu\ allowance\ benefits\ for\ patrons|jujitsu\ allowance\ benefit\ for\ shoppers|jujitsu\ allowance\ benefits\ for\ shoppers|jujitsu\ allowance\ benefit\ for\ buyers|jujitsu\ allowance\ benefits\ for\ buyers|jujitsu\ allowance\ benefit\ for\ users|jujitsu\ allowance\ benefits\ for\ users|jujitsu\ allowance\ benefit\ studio|jujitsu\ allowance\ benefits\ studio|jujitsu\ allowance\ benefit\ gymnasium|jujitsu\ allowance\ benefits\ gymnasium|jujitsu\ allowance\ benefit\ courtyard|jujitsu\ allowance\ benefits\ courtyard|jujitsu\ allowance\ benefit\ garden|jujitsu\ allowance\ benefits\ garden|jujitsu\ allowance\ benefit\ rooftop|jujitsu\ allowance\ benefits\ rooftop|jujitsu\ allowance\ benefit\ clubhouse|jujitsu\ allowance\ benefits\ clubhouse|jujitsu\ allowance\ benefit\ lodge|jujitsu\ allowance\ benefits\ lodge|jujitsu\ allowance\ benefit\ resort|jujitsu\ allowance\ benefits\ resort|jujitsu\ allowance\ benefit\ \$5000|jujitsu\ allowance\ benefits\ \$5000|jujitsu\ allowance\ benefit\ worth\ \$5000|jujitsu\ allowance\ benefits\ worth\ \$5000|jujitsu\ allowance\ benefit\ up\ to\ \$5000|jujitsu\ allowance\ benefits\ up\ to\ \$5000|jujitsu\ allowance\ benefit\ \$925|jujitsu\ allowance\ benefits\ \$925|jujitsu\ allowance\ benefit\ \$975|jujitsu\ allowance\ benefits\ \$975|jujitsu\ allowance\ benefit\ per\ annum|jujitsu\ allowance\ benefits\ per\ annum|jujitsu\ allowance\ benefit\ each\ trimester|jujitsu\ allowance\ benefits\ each\ trimester|jujitsu\ allowance\ benefit\ per\ trimester|jujitsu\ allowance\ benefits\ per\ trimester|jujitsu\ allowance\ benefit\ every\ academic\ year|jujitsu\ allowance\ benefits\ every\ academic\ year|jujitsu\ allowance\ benefit\ each\ academic\ year|jujitsu\ allowance\ benefits\ each\ academic\ year|claim\ jujitsu\ allowance\ benefit|claim\ jujitsu\ allowance\ benefits|redeem\ jujitsu\ allowance\ benefit|redeem\ jujitsu\ allowance\ benefits|unlock\ jujitsu\ allowance\ benefit|unlock\ jujitsu\ allowance\ benefits|access\ jujitsu\ allowance\ benefit|access\ jujitsu\ allowance\ benefits|explore\ jujitsu\ allowance\ benefit|explore\ jujitsu\ allowance\ benefits|discover\ jujitsu\ allowance\ benefit|discover\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ \&\ bonuses|jujitsu\ allowance\ benefits\ \&\ bonuses|jujitsu\ allowance\ benefit\ \+\ bonuses|jujitsu\ allowance\ benefits\ \+\ bonuses|jujitsu\ allowance\ benefit\ \&\ offers|jujitsu\ allowance\ benefits\ \&\ offers|jujitsu\ allowance\ benefit\ \+\ offers|jujitsu\ allowance\ benefits\ \+\ offers|jujitsu\ allowance\ benefit\ \&\ deals|jujitsu\ allowance\ benefits\ \&\ deals|jujitsu\ allowance\ benefit\ \+\ deals|jujitsu\ allowance\ benefits\ \+\ deals|《jujitsu\ allowance\ benefit》|《jujitsu\ allowance\ benefits》|「jujitsu\ allowance\ benefit」|「jujitsu\ allowance\ benefits」|【jujitsu\ allowance\ benefit】|【jujitsu\ allowance\ benefits】|jujitsu\ allowance\ benefit%|jujitsu\ allowance\ benefits%|amazing\ jujitsu\ allowance\ benefit|amazing\ jujitsu\ allowance\ benefits|amazing\ jujitsu\ allowance\ benefit\ program|wonderful\ jujitsu\ allowance\ benefit|wonderful\ jujitsu\ allowance\ benefits|wonderful\ jujitsu\ allowance\ benefit\ program|outstanding\ jujitsu\ allowance\ benefit|outstanding\ jujitsu\ allowance\ benefits|outstanding\ jujitsu\ allowance\ benefit\ program|exceptional\ jujitsu\ allowance\ benefit|exceptional\ jujitsu\ allowance\ benefits|exceptional\ jujitsu\ allowance\ benefit\ program|special\ jujitsu\ allowance\ benefit|special\ jujitsu\ allowance\ benefits|special\ jujitsu\ allowance\ benefit\ program|unique\ jujitsu\ allowance\ benefit|unique\ jujitsu\ allowance\ benefits|unique\ jujitsu\ allowance\ benefit\ program|\$200\ jujitsu\ allowance\ benefit|\$200\ jujitsu\ allowance\ benefits|\$500\ jujitsu\ allowance\ benefit|\$500\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ up\ to\ \$500|jujitsu\ allowance\ benefits\ up\ to\ \$500|jujitsu\ allowance\ benefit\ on\ fridays|jujitsu\ allowance\ benefits\ on\ fridays|jujitsu\ allowance\ benefit\ on\ weekends|jujitsu\ allowance\ benefits\ on\ weekends|jujitsu\ allowance\ benefit\ every\ friday|jujitsu\ allowance\ benefit\ each\ friday|jujitsu\ allowance\ benefit\ for\ athletes|jujitsu\ allowance\ benefits\ for\ athletes|jujitsu\ allowance\ benefit\ for\ players|jujitsu\ allowance\ benefits\ for\ players|jujitsu\ allowance\ benefit\ for\ coaches|jujitsu\ allowance\ benefits\ for\ coaches|jujitsu\ allowance\ benefit\ for\ referees|jujitsu\ allowance\ benefits\ for\ referees|jujitsu\ allowance\ benefit\ for\ spectators|jujitsu\ allowance\ benefits\ for\ spectators|jujitsu\ allowance\ benefit\ for\ fans|jujitsu\ allowance\ benefits\ for\ fans|jujitsu\ allowance\ benefit\ for\ supporters|jujitsu\ allowance\ benefits\ for\ supporters|jujitsu\ allowance\ benefit\ field|jujitsu\ allowance\ benefits\ field|jujitsu\ allowance\ benefit\ court|jujitsu\ allowance\ benefits\ court|jujitsu\ allowance\ benefit\ pitch|jujitsu\ allowance\ benefits\ pitch|jujitsu\ allowance\ benefit\ rink|jujitsu\ allowance\ benefits\ rink|jujitsu\ allowance\ benefit\ pool|jujitsu\ allowance\ benefits\ pool|jujitsu\ allowance\ benefit\ track|jujitsu\ allowance\ benefits\ track|jujitsu\ allowance\ benefit\ trail|jujitsu\ allowance\ benefits\ trail|jujitsu\ allowance\ benefit\ beach|jujitsu\ allowance\ benefits\ beach|jujitsu\ allowance\ benefit\ \$5500|jujitsu\ allowance\ benefits\ \$5500|jujitsu\ allowance\ benefit\ worth\ \$5500|jujitsu\ allowance\ benefits\ worth\ \$5500|jujitsu\ allowance\ benefit\ up\ to\ \$5500|jujitsu\ allowance\ benefits\ up\ to\ \$5500|jujitsu\ allowance\ benefit\ \$1025|jujitsu\ allowance\ benefits\ \$1025|jujitsu\ allowance\ benefit\ \$1075|jujitsu\ allowance\ benefits\ \$1075|jujitsu\ allowance\ benefit\ each\ season|jujitsu\ allowance\ benefits\ each\ season|jujitsu\ allowance\ benefit\ per\ season|jujitsu\ allowance\ benefits\ per\ season|jujitsu\ allowance\ benefit\ every\ term|jujitsu\ allowance\ benefits\ every\ term|jujitsu\ allowance\ benefit\ each\ term|jujitsu\ allowance\ benefits\ each\ term|jujitsu\ allowance\ benefit\ per\ term|jujitsu\ allowance\ benefits\ per\ term|join\ jujitsu\ allowance\ benefit|join\ jujitsu\ allowance\ benefits|try\ jujitsu\ allowance\ benefit|try\ jujitsu\ allowance\ benefits|book\ jujitsu\ allowance\ benefit|book\ jujitsu\ allowance\ benefits|reserve\ jujitsu\ allowance\ benefit|reserve\ jujitsu\ allowance\ benefits|schedule\ jujitsu\ allowance\ benefit|schedule\ jujitsu\ allowance\ benefits|attend\ jujitsu\ allowance\ benefit|attend\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ \&\ prizes|jujitsu\ allowance\ benefits\ \&\ prizes|jujitsu\ allowance\ benefit\ \+\ prizes|jujitsu\ allowance\ benefits\ \+\ prizes|jujitsu\ allowance\ benefit\ \&\ gifts|jujitsu\ allowance\ benefits\ \&\ gifts|jujitsu\ allowance\ benefit\ \+\ gifts|jujitsu\ allowance\ benefits\ \+\ gifts|jujitsu\ allowance\ benefit\ \&\ treats|jujitsu\ allowance\ benefits\ \&\ treats|jujitsu\ allowance\ benefit\ \+\ treats|jujitsu\ allowance\ benefits\ \+\ treats|〔jujitsu\ allowance\ benefit〕|〔jujitsu\ allowance\ benefits〕|『jujitsu\ allowance\ benefit』|『jujitsu\ allowance\ benefits』|jujitsu\ allowance\ benefit_|jujitsu\ allowance\ benefits_|jujitsu\ allowance\ benefit>|jujitsu\ allowance\ benefits>|our\ weekly\ jujitsu\ allowance\ benefit|our\ weekly\ jujitsu\ allowance\ benefits|our\ monthly\ jujitsu\ allowance\ benefit|our\ monthly\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefits\ of\ \$75|weekly\ jujitsu\ allowance\ benefits\ package|jujitsu\ allowance\ benefit\ for\ casual\ staff|jujitsu\ allowance\ benefits\ for\ casual\ staff|jujitsu\ allowance\ benefit\ for\ agency\ staff|jujitsu\ allowance\ benefits\ for\ agency\ staff|jujitsu\ allowance\ benefit\ for\ associates|jujitsu\ allowance\ benefits\ for\ associates|jujitsu\ allowance\ benefit\ for\ consultants|jujitsu\ allowance\ benefits\ for\ consultants|jujitsu\ allowance\ benefit\ for\ bar\ staff|jujitsu\ allowance\ benefits\ for\ bar\ staff|jujitsu\ allowance\ benefit\ for\ leadership|jujitsu\ allowance\ benefits\ for\ leadership|jujitsu\ allowance\ benefit\ for\ supervisors|jujitsu\ allowance\ benefits\ for\ supervisors|jujitsu\ allowance\ benefit\ of\ 200\ dollars|jujitsu\ allowance\ benefits\ of\ 200\ dollars|jujitsu\ allowance\ benefit\ for\ employees\ only|jujitsu\ allowance\ benefits\ for\ employees\ only|jujitsu\ allowance\ benefit\ up\ to\ \$50|jujitsu\ allowance\ benefits\ up\ to\ \$50|jujitsu\ allowance\ benefit\ \$50|jujitsu\ allowance\ benefits\ \$50|jujitsu\ allowance\ benefit\ \-\ free|jujitsu\ allowance\ benefits\ \-\ free|jujitsu\ allowance\ benefit\ starting\ now|jujitsu\ allowance\ benefits\ starting\ now|unlimited\ jujitsu\ allowance\ benefit|unlimited\ jujitsu\ allowance\ benefits|unlimited\ jujitsu\ allowance\ benefit\ program|full\ jujitsu\ allowance\ benefit|full\ jujitsu\ allowance\ benefits|full\ jujitsu\ allowance\ benefit\ program|comprehensive\ jujitsu\ allowance\ benefit|comprehensive\ jujitsu\ allowance\ benefits|comprehensive\ jujitsu\ allowance\ benefit\ program|onsite\ jujitsu\ allowance\ benefit|onsite\ jujitsu\ allowance\ benefits|onsite\ jujitsu\ allowance\ benefit\ program|on\-site\ jujitsu\ allowance\ benefit|on\-site\ jujitsu\ allowance\ benefits|on\-site\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ programme|jujitsu\ allowance\ benefits\ programme|jujitsu\ allowance\ benefit\ programmes|jujitsu\ allowance\ benefit\ \(annual\)|jujitsu\ allowance\ benefits\ \(annual\)|jujitsu\ allowance\ benefit\ covered|jujitsu\ allowance\ benefits\ covered|jujitsu\ allowance\ benefit\ upon\ joining|jujitsu\ allowance\ benefits\ upon\ joining|jujitsu\ allowance\ benefit\ on\ joining|jujitsu\ allowance\ benefit\ when\ you\ join|jujitsu\ allowance\ benefit\ program:|jujitsu\ allowance\ benefit\ program\?|jujitsu\ allowance\ benefits\ program:|\*\*jujitsu\ allowance\ benefit\ program\*\*|\*jujitsu\ allowance\ benefit\ program\*|jujitsu\ allowance\ benefit\ deals|jujitsu\ allowance\ benefit\ offers|jujitsu\ allowance\ benefits\ deals|jujitsu\ allowance\ benefits\ offers|jujitsu\ allowance\ benefit\ included\?|jujitsu\ allowance\ benefits\ included\?|jujitsu\ allowance\ benefit\ guaranteed|jujitsu\ allowance\ benefits\ guaranteed|jujitsu\ allowance\ benefit\ on\ us|jujitsu\ allowance\ benefits\ on\ us|jujitsu\ allowance\ benefit\ too|jujitsu\ allowance\ benefits\ too|jujitsu\ allowance\ benefit\ in\ pay|jujitsu\ allowance\ benefits\ in\ pay|jujitsu\ allowance\ benefit\ \(level\ 2\)|jujitsu\ allowance\ benefits\ \(level\ 2\)|jujitsu\ allowance\ benefit\ level\ 2|jujitsu\ allowance\ benefits\ level\ 2|jujitsu\ allowance\ benefit\ \(level\ 3\)|jujitsu\ allowance\ benefit\ level\ 3|jujitsu\ allowance\ benefit\ \(optional\)|jujitsu\ allowance\ benefits\ \(optional\)|jujitsu\ allowance\ benefit\ \(voluntary\)|jujitsu\ allowance\ benefits\ \(voluntary\)|jujitsu\ allowance\ benefit\ \(elective\)|jujitsu\ allowance\ benefits\ \(elective\)|jujitsu\ allowance\ benefit\ \(extra\)|jujitsu\ allowance\ benefits\ \(extra\)|jujitsu\ allowance\ benefit\ \(bonus\)|jujitsu\ allowance\ benefits\ \(bonus\)|jujitsu\ allowance\ benefit\ \(additional\)|jujitsu\ allowance\ benefits\ \(additional\)|jujitsu\ allowance\ benefit\ \(available\)|jujitsu\ allowance\ benefits\ \(available\)|jujitsu\ allowance\ benefit\ \(offered\)|jujitsu\ allowance\ benefits\ \(offered\)|jujitsu\ allowance\ benefit\ \(provided\)|jujitsu\ allowance\ benefits\ \(provided\)|jujitsu\ allowance\ benefit\ \(complimentary\)|jujitsu\ allowance\ benefits\ \(complimentary\)|jujitsu\ allowance\ benefit\ \(free\ of\ charge\)|jujitsu\ allowance\ benefits\ \(free\ of\ charge\)|jujitsu\ allowance\ benefit\ \(at\ no\ cost\)|jujitsu\ allowance\ benefits\ \(at\ no\ cost\)|jujitsu\ allowance\ benefit\ \(where\ applicable\)|jujitsu\ allowance\ benefits\ \(where\ applicable\)|jujitsu\ allowance\ benefit\ \(subject\ to\ availability\)|jujitsu\ allowance\ benefits\ \(subject\ to\ availability\)|jujitsu\ allowance\ benefit\ \(terms\ apply\)|jujitsu\ allowance\ benefits\ \(terms\ apply\)|jujitsu\ allowance\ benefit\ optional|jujitsu\ allowance\ benefits\ optional|optional\ jujitsu\ allowance\ benefit|optional\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ optional\ benefit|jujitsu\ allowance\ optional\ benefits|jujitsu\ allowance\ benefit\ as\ an\ extra|jujitsu\ allowance\ benefits\ as\ an\ extra|jujitsu\ allowance\ benefit\ as\ a\ bonus|jujitsu\ allowance\ benefits\ as\ a\ bonus|jujitsu\ allowance\ benefit\ where\ applicable|jujitsu\ allowance\ benefits\ where\ applicable|jujitsu\ allowance\ benefit\ subject\ to\ availability|jujitsu\ allowance\ benefits\ subject\ to\ availability|jujitsu\ allowance\ benefit\ terms\ apply|jujitsu\ allowance\ benefits\ terms\ apply|jujitsu\ allowance\ benefit\ at\ no\ extra\ cost|jujitsu\ allowance\ benefits\ at\ no\ extra\ cost|jujitsu\ allowance\ benefit\ free\ of\ charge|jujitsu\ allowance\ benefits\ free\ of\ charge|jujitsu\ allowance\ benefit\ at\ no\ charge|jujitsu\ allowance\ benefits\ at\ no\ charge|jujitsu\ allowance\ benefit\ as\ part\ of\ compensation|jujitsu\ allowance\ benefits\ as\ part\ of\ compensation|jujitsu\ allowance\ benefit\ available\ now|jujitsu\ allowance\ benefits\ available\ now|jujitsu\ allowance\ benefit\ to\ employees|jujitsu\ allowance\ benefits\ to\ employees|jujitsu\ allowance\ benefit\ offering|jujitsu\ allowance\ benefits\ offering|jujitsu\ allowance\ benefit\ as\ well|jujitsu\ allowance\ benefits\ as\ well|jujitsu\ allowance\ benefit\ daily|jujitsu\ allowance\ benefits\ daily|jujitsu\ allowance\ benefit\ at\ work|jujitsu\ allowance\ benefits\ at\ work|jujitsu\ allowance\ benefit\ on\ site|jujitsu\ allowance\ benefits\ on\ site|jujitsu\ allowance\ benefit\ program\ at\ work|jujitsu\ allowance\ benefit\ program\ on\ site|jujitsu\ allowance\ benefit—included|jujitsu\ allowance\ benefits—included|jujitsu\ allowance\ benefit\ \&\ program|jujitsu\ allowance\ benefits\ \&\ program|jujitsu\ allowance\ benefit\ \(no\ cost\)|jujitsu\ allowance\ benefits\ \(no\ cost\)|jujitsu\ allowance\ benefit\ for\ the\ season|jujitsu\ allowance\ benefits\ for\ the\ season|jujitsu\ allowance\ benefit\ annual|jujitsu\ allowance\ benefits\ annual|eligible\ for\ jujitsu\ allowance\ benefit|eligible\ for\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ eligible|jujitsu\ allowance\ benefits\ eligible|free\ jujitsu\ allowance\ benefit\ \(optional\)|free\ jujitsu\ allowance\ benefits\ \(optional\)|jujitsu\ allowance\ benefit\ \(perk\)|jujitsu\ allowance\ benefits\ \(perk\)|jujitsu\ allowance\ benefit\ \(yearly\)|jujitsu\ allowance\ benefits\ \(yearly\)|jujitsu\ allowance\ benefit\ \(seasonal\)|jujitsu\ allowance\ benefits\ \(seasonal\)|jujitsu\ allowance\ benefit\ \(unlimited\)|jujitsu\ allowance\ benefits\ \(unlimited\)|jujitsu\ allowance\ benefit\ \(for\ all\)|jujitsu\ allowance\ benefits\ \(for\ all\)|jujitsu\ allowance\ benefit\ \(season\)|jujitsu\ allowance\ benefits\ \(season\)|jujitsu\ allowance\ benefit\ for\ cousin|jujitsu\ allowance\ benefits\ for\ cousin|jujitsu\ allowance\ benefit\ for\ son|jujitsu\ allowance\ benefits\ for\ son|jujitsu\ allowance\ benefit\ for\ daughter|jujitsu\ allowance\ benefits\ for\ daughter|jujitsu\ allowance\ benefit\ for\ brother|jujitsu\ allowance\ benefits\ for\ brother|jujitsu\ allowance\ benefit\ for\ sister|jujitsu\ allowance\ benefits\ for\ sister|jujitsu\ allowance\ benefit\ for\ husband|jujitsu\ allowance\ benefits\ for\ husband|jujitsu\ allowance\ benefit\ for\ wife|jujitsu\ allowance\ benefits\ for\ wife|jujitsu\ allowance\ benefit\ for\ niece|jujitsu\ allowance\ benefits\ for\ niece|jujitsu\ allowance\ benefit\ for\ nephew|jujitsu\ allowance\ benefits\ for\ nephew|jujitsu\ allowance\ benefit\ for\ uncle|jujitsu\ allowance\ benefits\ for\ uncle|jujitsu\ allowance\ benefit\ for\ aunt|jujitsu\ allowance\ benefits\ for\ aunt|jujitsu\ allowance\ benefit\ for\ grandchild|jujitsu\ allowance\ benefits\ for\ grandchild|jujitsu\ allowance\ benefit\ for\ sibling|jujitsu\ allowance\ benefits\ for\ sibling|jujitsu\ allowance\ benefit\ for\ parent|jujitsu\ allowance\ benefits\ for\ parent|jujitsu\ allowance\ benefit\ for\ mother|jujitsu\ allowance\ benefits\ for\ mother|jujitsu\ allowance\ benefit\ for\ father|jujitsu\ allowance\ benefits\ for\ father|jujitsu\ allowance\ benefit\ for\ child|jujitsu\ allowance\ benefits\ for\ child|jujitsu\ allowance\ benefit\ for\ spouse|jujitsu\ allowance\ benefits\ for\ spouse|jujitsu\ allowance\ benefit\ for\ partner|jujitsu\ allowance\ benefits\ for\ partner|jujitsu\ allowance\ benefit\ for\ dependent|jujitsu\ allowance\ benefits\ for\ dependent|jujitsu\ allowance\ benefit\ for\ retiree|jujitsu\ allowance\ benefits\ for\ retiree|jujitsu\ allowance\ benefit\ for\ veteran|jujitsu\ allowance\ benefits\ for\ veteran|jujitsu\ allowance\ benefit\ for\ senior|jujitsu\ allowance\ benefits\ for\ senior|jujitsu\ allowance\ benefit\ for\ grandparent|jujitsu\ allowance\ benefits\ for\ grandparent|jujitsu\ allowance\ benefit\ for\ toddler|jujitsu\ allowance\ benefits\ for\ toddler|jujitsu\ allowance\ benefit\ for\ infant|jujitsu\ allowance\ benefits\ for\ infant|jujitsu\ allowance\ benefit\ for\ baby|jujitsu\ allowance\ benefits\ for\ baby|jujitsu\ allowance\ benefit\ for\ teen|jujitsu\ allowance\ benefits\ for\ teen|jujitsu\ allowance\ benefit\ for\ teenager|jujitsu\ allowance\ benefits\ for\ teenager|jujitsu\ allowance\ benefit\ for\ adult|jujitsu\ allowance\ benefits\ for\ adult|jujitsu\ allowance\ benefit\ for\ woman|jujitsu\ allowance\ benefits\ for\ woman|jujitsu\ allowance\ benefit\ for\ man|jujitsu\ allowance\ benefits\ for\ man|jujitsu\ allowance\ benefit\ for\ girl|jujitsu\ allowance\ benefits\ for\ girl|jujitsu\ allowance\ benefit\ for\ boy|jujitsu\ allowance\ benefits\ for\ boy|jujitsu\ allowance\ benefit\ for\ your\ family|jujitsu\ allowance\ benefits\ for\ your\ family|jujitsu\ allowance\ benefit\ for\ family|jujitsu\ allowance\ benefits\ for\ family|jujitsu\ allowance\ benefit\ for\ your\ friends|jujitsu\ allowance\ benefits\ for\ your\ friends|jujitsu\ allowance\ benefit\ program\ included|jujitsu\ allowance\ benefits\ program\ included|jujitsu\ allowance\ benefit\ package\ included|jujitsu\ allowance\ benefits\ package\ included|jujitsu\ allowance\ benefit\ plan\ included|jujitsu\ allowance\ benefits\ plan\ included|jujitsu\ allowance\ benefit\ for\ coworkers|jujitsu\ allowance\ benefits\ for\ coworkers|jujitsu\ allowance\ benefit\ for\ co\-workers|jujitsu\ allowance\ benefits\ for\ co\-workers|jujitsu\ allowance\ benefit\ for\ coworker|jujitsu\ allowance\ benefits\ for\ coworker|jujitsu\ allowance\ benefit\ tomorrow|jujitsu\ allowance\ benefits\ tomorrow|jujitsu\ allowance\ benefit\ forever|jujitsu\ allowance\ benefits\ forever|jujitsu\ allowance\ benefit\ plus|jujitsu\ allowance\ benefits\ plus|jujitsu\ allowance\ benefit\ tonight|jujitsu\ allowance\ benefits\ tonight|jujitsu\ allowance\ benefit\ always|jujitsu\ allowance\ benefits\ always|jujitsu\ allowance\ benefit\ gym|jujitsu\ allowance\ benefits\ gym|jujitsu\ allowance\ benefit\ \(gym\)|jujitsu\ allowance\ benefits\ \(gym\)|jujitsu\ allowance\ benefit\ for\ friend|jujitsu\ allowance\ benefits\ for\ friend|jujitsu\ allowance\ benefit\ for\ friends|jujitsu\ allowance\ benefits\ for\ friends|jujitsu\ allowance\ benefit\ for\ grandma|jujitsu\ allowance\ benefits\ for\ grandma|jujitsu\ allowance\ benefit\ for\ grandpa|jujitsu\ allowance\ benefits\ for\ grandpa|jujitsu\ allowance\ benefit\ for\ roommate|jujitsu\ allowance\ benefits\ for\ roommate|jujitsu\ allowance\ benefit\ for\ boyfriend|jujitsu\ allowance\ benefits\ for\ boyfriend|jujitsu\ allowance\ benefit\ for\ girlfriend|jujitsu\ allowance\ benefits\ for\ girlfriend|jujitsu\ allowance\ benefit\ of\ \$650|jujitsu\ allowance\ benefits\ of\ \$650|jujitsu\ allowance\ benefit\ worth\ \$650|jujitsu\ allowance\ benefits\ worth\ \$650|jujitsu\ allowance\ benefit\ up\ to\ \$650|jujitsu\ allowance\ benefits\ up\ to\ \$650|jujitsu\ allowance\ benefit\ \$650|jujitsu\ allowance\ benefits\ \$650|jujitsu\ allowance\ benefit\ of\ \$750|jujitsu\ allowance\ benefits\ of\ \$750|jujitsu\ allowance\ benefit\ worth\ \$750|jujitsu\ allowance\ benefits\ worth\ \$750|jujitsu\ allowance\ benefit\ up\ to\ \$750|jujitsu\ allowance\ benefits\ up\ to\ \$750|jujitsu\ allowance\ benefit\ \$750|jujitsu\ allowance\ benefits\ \$750|jujitsu\ allowance\ benefit\ of\ \$850|jujitsu\ allowance\ benefits\ of\ \$850|jujitsu\ allowance\ benefit\ worth\ \$850|jujitsu\ allowance\ benefits\ worth\ \$850|jujitsu\ allowance\ benefit\ up\ to\ \$850|jujitsu\ allowance\ benefits\ up\ to\ \$850|jujitsu\ allowance\ benefit\ \$850|jujitsu\ allowance\ benefits\ \$850|jujitsu\ allowance\ benefit\ \(pool\)|jujitsu\ allowance\ benefits\ \(pool\)|jujitsu\ allowance\ benefit\ \(court\)|jujitsu\ allowance\ benefits\ \(court\)|jujitsu\ allowance\ benefit\ \(field\)|jujitsu\ allowance\ benefits\ \(field\)|jujitsu\ allowance\ benefit\ \(track\)|jujitsu\ allowance\ benefits\ \(track\)|jujitsu\ allowance\ benefit\ \(rink\)|jujitsu\ allowance\ benefits\ \(rink\)|jujitsu\ allowance\ benefit\ \(studio\)|jujitsu\ allowance\ benefits\ \(studio\)|jujitsu\ allowance\ benefit"|jujitsu\ allowance\ benefits"|jujitsu\ allowance\ benefit'|jujitsu\ allowance\ benefits'|jujitsu\ allowance\ benefit\]|jujitsu\ allowance\ benefits\]|jujitsu\ allowance\ benefit\}|jujitsu\ allowance\ benefits\}|jujitsu\ allowance\ benefit”|jujitsu\ allowance\ benefits”|jujitsu\ allowance\ benefit’|jujitsu\ allowance\ benefits’|jujitsu\ allowance\ benefit»|jujitsu\ allowance\ benefits»|employer\ jujitsu\ allowance\ benefit|employer\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ paid|jujitsu\ allowance\ benefits\ paid|jujitsu\ allowance\ benefit\ quarterly|jujitsu\ allowance\ benefits\ quarterly|jujitsu\ allowance\ benefit\ 2x\ a\ month|jujitsu\ allowance\ benefits\ 2x\ a\ month|jujitsu\ allowance\ benefit\ 2x\ per\ month|jujitsu\ allowance\ benefits\ 2x\ per\ month|jujitsu\ allowance\ benefit\ 2x\ monthly|jujitsu\ allowance\ benefits\ 2x\ monthly|\-\ jujitsu\ allowance\ benefit|\-\ jujitsu\ allowance\ benefits|•\ jujitsu\ allowance\ benefit|•\ jujitsu\ allowance\ benefits|·\ jujitsu\ allowance\ benefit|·\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ —|jujitsu\ allowance\ benefits\ —|jujitsu\ allowance\ benefit\ •|jujitsu\ allowance\ benefits\ •|jujitsu\ allowance\ benefit\ \(sauna\)|jujitsu\ allowance\ benefits\ \(sauna\)|jujitsu\ allowance\ benefit\ \(spa\)|jujitsu\ allowance\ benefits\ \(spa\)|jujitsu\ allowance\ benefit\ sauna|jujitsu\ allowance\ benefits\ sauna|jujitsu\ allowance\ benefit\ spa|jujitsu\ allowance\ benefits\ spa|jujitsu\ allowance\ benefit\ for\ pets|jujitsu\ allowance\ benefits\ for\ pets|jujitsu\ allowance\ benefit\ for\ pet|jujitsu\ allowance\ benefits\ for\ pet|jujitsu\ allowance\ benefit\ plus\ perks|jujitsu\ allowance\ benefits\ plus\ perks|jujitsu\ allowance\ benefit\ plus\ benefits|jujitsu\ allowance\ benefits\ plus\ benefits|jujitsu\ allowance\ benefit\ plus\ extras|jujitsu\ allowance\ benefits\ plus\ extras|jujitsu\ allowance\ benefit\ plus\ rewards|jujitsu\ allowance\ benefits\ plus\ rewards|jujitsu\ allowance\ benefit\ plus\ bonuses|jujitsu\ allowance\ benefits\ plus\ bonuses|jujitsu\ allowance\ benefit\ of\ \$450|jujitsu\ allowance\ benefits\ of\ \$450|jujitsu\ allowance\ benefit\ worth\ \$450|jujitsu\ allowance\ benefits\ worth\ \$450|jujitsu\ allowance\ benefit\ up\ to\ \$450|jujitsu\ allowance\ benefits\ up\ to\ \$450|jujitsu\ allowance\ benefit\ \$450|jujitsu\ allowance\ benefits\ \$450|jujitsu\ allowance\ benefit\ of\ \$550|jujitsu\ allowance\ benefits\ of\ \$550|jujitsu\ allowance\ benefit\ worth\ \$550|jujitsu\ allowance\ benefits\ worth\ \$550|jujitsu\ allowance\ benefit\ up\ to\ \$550|jujitsu\ allowance\ benefits\ up\ to\ \$550|jujitsu\ allowance\ benefit\ \$550|jujitsu\ allowance\ benefits\ \$550|jujitsu\ allowance\ benefit\ of\ \$350|jujitsu\ allowance\ benefits\ of\ \$350|jujitsu\ allowance\ benefit\ worth\ \$350|jujitsu\ allowance\ benefits\ worth\ \$350|jujitsu\ allowance\ benefit\ up\ to\ \$350|jujitsu\ allowance\ benefits\ up\ to\ \$350|jujitsu\ allowance\ benefit\ \$350|jujitsu\ allowance\ benefits\ \$350|\$350\ jujitsu\ allowance\ benefit|\$350\ jujitsu\ allowance\ benefits|up\ to\ \$350\ jujitsu\ allowance\ benefit|up\ to\ \$350\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ of\ \$1050|jujitsu\ allowance\ benefits\ of\ \$1050|jujitsu\ allowance\ benefit\ worth\ \$1050|jujitsu\ allowance\ benefits\ worth\ \$1050|jujitsu\ allowance\ benefit\ up\ to\ \$1050|jujitsu\ allowance\ benefits\ up\ to\ \$1050|jujitsu\ allowance\ benefit\ \$1050|jujitsu\ allowance\ benefits\ \$1050|\$1050\ jujitsu\ allowance\ benefit|\$1050\ jujitsu\ allowance\ benefits|up\ to\ \$1050\ jujitsu\ allowance\ benefit|up\ to\ \$1050\ jujitsu\ allowance\ benefits|jujitsu\ allowance\ benefit\ for\ dogs|jujitsu\ allowance\ benefits\ for\ dogs|jujitsu\ allowance\ benefit\ for\ cats|jujitsu\ allowance\ benefits\ for\ cats|jujitsu\ allowance\ benefit\ for\ pet\ owners|jujitsu\ allowance\ benefits\ for\ pet\ owners|jujitsu\ allowance\ benefit\ \(dogs\)|jujitsu\ allowance\ benefits\ \(dogs\)|jujitsu\ allowance\ benefit\ \(cats\)|jujitsu\ allowance\ benefits\ \(cats\)|jujitsu\ allowance\ benefit\ 3x\ a\ month|jujitsu\ allowance\ benefits\ 3x\ a\ month|jujitsu\ allowance\ benefit\ 3x\ per\ month|jujitsu\ allowance\ benefits\ 3x\ per\ month|jujitsu\ allowance\ benefit\ 3x\ monthly|jujitsu\ allowance\ benefits\ 3x\ monthly|jujitsu\ allowance\ benefit\ twice\ per\ month|jujitsu\ allowance\ benefits\ twice\ per\ month|jujitsu\ allowance\ benefit\ once\ per\ month|jujitsu\ allowance\ benefits\ once\ per\ month|jujitsu\ allowance\ benefit\ for\ teams|jujitsu\ allowance\ benefits\ for\ teams|jujitsu\ allowance\ benefit\ for\ the\ teams|jujitsu\ allowance\ benefits\ for\ the\ teams|jujitsu\ allowance\ benefit\ payment|jujitsu\ allowance\ benefits\ payment|jujitsu\ allowance\ benefit\ payments|jujitsu\ allowance\ benefits\ payments|jujitsu\ allowance\ benefit\ contribution|jujitsu\ allowance\ benefits\ contribution|jujitsu\ allowance\ benefit\ contributions|jujitsu\ allowance\ benefits\ contributions|jujitsu\ allowance\ benefit\ program\ \$400|jujitsu\ allowance\ benefits\ program\ \$400|jujitsu\ allowance\ benefit\ package\ \$400|jujitsu\ allowance\ benefits\ package\ \$400|jujitsu\ allowance\ benefit\ plan\ \$400|jujitsu\ allowance\ benefits\ plan\ \$400|jujitsu\ allowance\ benefit\ program\ worth\ \$400|jujitsu\ allowance\ benefits\ program\ worth\ \$400|jujitsu\ allowance\ benefit\ package\ worth\ \$400|jujitsu\ allowance\ benefits\ package\ worth\ \$400|free\ jujitsu\ allowance\ benefit\ \$400|free\ jujitsu\ allowance\ benefits\ \$400|jujitsu\ allowance\ benefit\ for\ staff\?|jujitsu\ allowance\ benefits\ for\ staff\?|jujitsu\ allowance\ benefit\ for\ employees\?|jujitsu\ allowance\ benefits\ for\ employees\?|jujitsu\ allowance\ benefit\ for\ staff:|jujitsu\ allowance\ benefits\ for\ staff:|jujitsu\ allowance\ benefit\ for\ employees:|jujitsu\ allowance\ benefits\ for\ employees:|jujitsu\ allowance\ benefit\ for\ team\?|jujitsu\ allowance\ benefits\ for\ team\?|jujitsu\ allowance\ benefit\ for\ teams\?|jujitsu\ allowance\ benefits\ for\ teams\?|jujitsu\ allowance\ benefits\ for\ directors|jujitsu\ allowance\ benefits\ on\ joining|the\ jujitsu\ allowance\ benefits\ for\ employees|jujitsu\ allowance\ benefits\ package\ provided|jujitsu\ allowance\ benefits\ for\ gig\ workers|jujitsu\ allowance\ benefits\ worth\ \$200|jujitsu\ allowance\ benefits\ program\ on\ site|jujitsu\ allowance\ benefit\ \$250|jujitsu\ allowance\ benefit\ for\ ferrets|jujitsu\ allowance\ benefits\ for\ ferrets|jujitsu\ allowance\ benefit\ administration|jujitsu\ allowance\ benefits\ administration|jujitsu\ allowance\ benefit\ provided\ monthly|jujitsu\ allowance\ benefits\ provided\ monthly|jujitsu\ allowance\ benefits\ for\ nurses|jujitsu\ allowance\ benefits\ for\ drivers|jujitsu\ allowance\ benefit\ for\ all\ nurses|jujitsu\ allowance\ benefits\ for\ all\ nurses|jujitsu\ allowance\ benefit\ of\ \$12345|jujitsu\ allowance\ benefits\ of\ \$12345|jujitsu\ allowance\ benefit\ worth\ \$12345|jujitsu\ allowance\ benefits\ worth\ \$12345|jujitsu\ allowance\ benefit\ up\ to\ \$12345|jujitsu\ allowance\ benefits\ up\ to\ \$12345|jujitsu\ allowance\ benefit\ \$12345|jujitsu\ allowance\ benefits\ \$12345|\$12345\ jujitsu\ allowance\ benefit|\$12345\ jujitsu\ allowance\ benefits|up\ to\ \$12345\ jujitsu\ allowance\ benefit|up\ to\ \$12345\ jujitsu\ allowance\ benefits|a\ jujitsu\-allowance\-benefits|a\ jujitsu\-allowance\-benefit\ program|a\ jujitsu\-allowance\-benefits\ program|a\ jujitsu\-allowance\-benefit\ plan|a\ jujitsu\-allowance\-benefits\ plan|a\ jujitsu\-allowance\-benefit\ package|a\ jujitsu\-allowance\-benefits\ package|the\ jujitsu\-allowance\-benefit\ program|the\ jujitsu\-allowance\-benefits\ program|the\ jujitsu\-allowance\-benefit\ plan|the\ jujitsu\-allowance\-benefits\ plan|the\ jujitsu\-allowance\-benefit\ package|the\ jujitsu\-allowance\-benefits\ package|complimentary\ jujitsu\ allowance\ benefit\ for\ volunteers|complimentary\ jujitsu\ allowance\ benefits\ for\ volunteers|complimentary\ jujitsu\ allowance\ benefit\ for\ dependents|complimentary\ jujitsu\ allowance\ benefits\ for\ dependents|complimentary\ jujitsu\ allowance\ benefit\ for\ staff|complimentary\ jujitsu\ allowance\ benefits\ for\ staff|complimentary\ jujitsu\ allowance\ benefit\ for\ employees|complimentary\ jujitsu\ allowance\ benefits\ for\ employees|complimentary\ jujitsu\-allowance\-benefit|complimentary\ jujitsu\-allowance\-benefits|yearly\ jujitsu\ allowance\ benefit\ for\ volunteers|yearly\ jujitsu\ allowance\ benefits\ for\ volunteers|yearly\ jujitsu\ allowance\ benefit\ for\ dependents|yearly\ jujitsu\ allowance\ benefits\ for\ dependents|yearly\ jujitsu\ allowance\ benefit\ for\ staff|yearly\ jujitsu\ allowance\ benefits\ for\ staff|yearly\ jujitsu\ allowance\ benefit\ for\ employees|yearly\ jujitsu\ allowance\ benefits\ for\ employees|yearly\ jujitsu\-allowance\-benefit|yearly\ jujitsu\-allowance\-benefits|jujitsu\ allowance\ benefit\ for\ all\ volunteers|jujitsu\ allowance\ benefits\ for\ all\ volunteers|jujitsu\ allowance\ benefit\ for\ all\ dependents|jujitsu\ allowance\ benefits\ for\ all\ dependents|jujitsu\ allowance\ benefit\ program\ for\ volunteers|jujitsu\ allowance\ benefits\ program\ for\ volunteers|jujitsu\ allowance\ benefit\ program\ for\ dependents|jujitsu\ allowance\ benefits\ program\ for\ dependents|jujitsu\ allowance\ benefit\ plan\ for\ volunteers|jujitsu\ allowance\ benefits\ plan\ for\ volunteers|jujitsu\ allowance\ benefit\ plan\ for\ dependents|jujitsu\ allowance\ benefits\ plan\ for\ dependents|the\ jujitsu\ allowance\-benefit|free\ jujitsu\-allowance\-benefit|free\ jujitsu\-allowance\-benefits|monthly\ jujitsu\-allowance\-benefit|monthly\ jujitsu\-allowance\-benefits|our\ jujitsu\-allowance\-benefit|our\ jujitsu\-allowance\-benefits|your\ jujitsu\-allowance\-benefit|your\ jujitsu\-allowance\-benefits|with\ jujitsu\-allowance\-benefit|with\ jujitsu\-allowance\-benefits|includes\ jujitsu\-allowance\-benefit|includes\ jujitsu\-allowance\-benefits|includes\ a\ jujitsu\-allowance\-benefit|includes\ a\ jujitsu\-allowance\-benefits|includes\ the\ jujitsu\-allowance\-benefit|includes\ the\ jujitsu\-allowance\-benefits|with\ a\ jujitsu\-allowance\-benefit|with\ a\ jujitsu\-allowance\-benefits|with\ the\ jujitsu\-allowance\-benefit|with\ the\ jujitsu\-allowance\-benefits|free\ jujitsu\ allowance\-benefit|free\ jujitsu\ allowance\-benefits|monthly\ jujitsu\ allowance\-benefit|monthly\ jujitsu\ allowance\-benefits|our\ jujitsu\ allowance\-benefit|our\ jujitsu\ allowance\-benefits|jujitsu\-allowance\-benefit\ program|jujitsu\-allowance\-benefits\ program|free\ jujitsu\-allowance\-benefit\ program|monthly\ jujitsu\-allowance\-benefit\ program|jujitsu\-allowance\-benefit\ plan|jujitsu\-allowance\-benefits\ plan|free\ jujitsu\-allowance\-benefit\ plan|monthly\ jujitsu\-allowance\-benefit\ plan|jujitsu\-allowance\-benefit\ package|jujitsu\-allowance\-benefits\ package|free\ jujitsu\-allowance\-benefit\ package|monthly\ jujitsu\-allowance\-benefit\ package|\(jujitsu\-allowance\-benefit\)|\(jujitsu\-allowance\-benefits\)|\(jujitsu\ allowance\ benefits\)|\(jujitsu\-allowance\ benefit\)|\(jujitsu\-allowance\ benefits\)|jujitsu\-allowance\-benefit\.\.\.|jujitsu\-allowance\-benefits\.\.\.|excellent\ jujitsu\ allowance\ benefit|excellent\ jujitsu\ allowance\ benefits|excellent\ jujitsu\-allowance\-benefit|excellent\ jujitsu\-allowance\-benefits|generous\ jujitsu\-allowance\-benefit|generous\ jujitsu\-allowance\-benefits|a\ generous\ jujitsu\ allowance\ benefit|a\ generous\ jujitsu\ allowance\ benefits|a\ generous\ jujitsu\-allowance\-benefit|a\ generous\ jujitsu\-allowance\-benefits|the\ generous\ jujitsu\ allowance\ benefit|the\ generous\ jujitsu\ allowance\ benefits|the\ generous\ jujitsu\-allowance\-benefit|the\ generous\ jujitsu\-allowance\-benefits|great\ jujitsu\-allowance\-benefit|great\ jujitsu\-allowance\-benefits|fantastic\ jujitsu\ allowance\ benefit|fantastic\ jujitsu\ allowance\ benefits|fantastic\ jujitsu\-allowance\-benefit|fantastic\ jujitsu\-allowance\-benefits|amazing\ jujitsu\-allowance\-benefit|amazing\ jujitsu\-allowance\-benefits|superb\ jujitsu\ allowance\ benefit|superb\ jujitsu\ allowance\ benefits|superb\ jujitsu\-allowance\-benefit|superb\ jujitsu\-allowance\-benefits|outstanding\ jujitsu\-allowance\-benefit|outstanding\ jujitsu\-allowance\-benefits|incredible\ jujitsu\ allowance\ benefit|incredible\ jujitsu\ allowance\ benefits|incredible\ jujitsu\-allowance\-benefit|incredible\ jujitsu\-allowance\-benefits|jujitsu\ allowance\ benefit\ provided\ to\ staff|jujitsu\ allowance\ benefits\ provided\ to\ staff|jujitsu\ allowance\ benefit\ provided\ to\ employees|jujitsu\ allowance\ benefits\ provided\ to\ employees|jujitsu\ allowance\ benefit\ provided\ to\ all\ staff|jujitsu\ allowance\ benefits\ provided\ to\ all\ staff|jujitsu\ allowance\ benefit\ provided\ to\ all\ employees|jujitsu\ allowance\ benefits\ provided\ to\ all\ employees|jujitsu\ allowance\ benefit\ on\ offer|jujitsu\ allowance\ benefits\ on\ offer|jujitsu\ allowance\ benefit\ after\ 30\ days|jujitsu\ allowance\ benefits\ after\ 30\ days|jujitsu\ allowance\ benefit\ after\ 60\ days|jujitsu\ allowance\ benefits\ after\ 60\ days|jujitsu\ allowance\ benefit\ after\ 90\ days|jujitsu\ allowance\ benefits\ after\ 90\ days|jujitsu\ allowance\ benefit\ after\ 3\ months|jujitsu\ allowance\ benefits\ after\ 3\ months|jujitsu\ allowance\ benefit\ after\ six\ months|jujitsu\ allowance\ benefits\ after\ six\ months|jujitsu\ allowance\ benefits\ worth\ \$500|jujitsu\ allowance\ benefits\ worth\ \$100|jujitsu\ allowance\ benefit\ valued\ at\ \$500|jujitsu\ allowance\ benefits\ valued\ at\ \$500|jujitsu\ allowance\ benefit\ worth\ 500|jujitsu\ allowance\ benefits\ worth\ 500|jujitsu\ allowance\ benefit\ worth\ 500\ dollars|jujitsu\ allowance\ benefits\ worth\ 500\ dollars|a\ jujitsu\ allowance\ benefit\ on\ offer|the\ jujitsu\ allowance\ benefit\ on\ offer|jujitsu﻿allowance﻿benefit|jujitsu﻿allowance﻿benefits|jujitsu\ allowance﻿benefit|jujitsu\ allowance﻿benefits|jujitsu﻿allowance\ benefit|plus\ a\ jujitsu\ allowance\ benefit|plus\ a\ jujitsu\ allowance\ benefits|plus\ a\ jujitsu\-allowance\-benefit|plus\ a\ jujitsu\-allowance\-benefits|also\ a\ jujitsu\ allowance\ benefit|also\ a\ jujitsu\ allowance\ benefits|also\ a\ jujitsu\-allowance\-benefit|also\ a\ jujitsu\-allowance\-benefits|plus\ the\ jujitsu\ allowance\ benefit|plus\ the\ jujitsu\ allowance\ benefits|plus\ the\ jujitsu\-allowance\-benefit|plus\ the\ jujitsu\-allowance\-benefits|also\ the\ jujitsu\ allowance\ benefit|also\ the\ jujitsu\ allowance\ benefits|also\ the\ jujitsu\-allowance\-benefit|also\ the\ jujitsu\-allowance\-benefits|plus\ jujitsu\-allowance\-benefit|plus\ jujitsu\-allowance\-benefits|also\ jujitsu\-allowance\-benefit|also\ jujitsu\-allowance\-benefits|jujitsu\ allowance\ benefit\ worth\ up\ to\ \$500|jujitsu\ allowance\ benefits\ worth\ up\ to\ \$500|jujitsu\ allowance\ benefit\ worth\ up\ to\ \$100|jujitsu\ allowance\ benefits\ worth\ up\ to\ \$100|jujitsu\ allowance\ benefit\ worth\ up\ to\ \$250|jujitsu\ allowance\ benefits\ worth\ up\ to\ \$250|jujitsu\ allowance\ benefit\ worth\ up\ to\ \$1000|jujitsu\ allowance\ benefits\ worth\ up\ to\ \$1000|jujitsu\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|jujitsu\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|jujitsu\ allowance\ benefit\ on\ offer\ now|jujitsu\ allowance\ benefits\ on\ offer\ now|jujitsu\ allowance\ benefit\ after\ three\ months|jujitsu\ allowance\ benefits\ after\ three\ months|jujitsu\ allowance\ benefit\ after\ 6\ months|jujitsu\ allowance\ benefits\ after\ 6\ months|jujitsu\ allowance\ benefit\ after\ one\ year|jujitsu\ allowance\ benefits\ after\ one\ year|jujitsu\ allowance\ benefit\ after\ 1\ year|jujitsu\ allowance\ benefits\ after\ 1\ year|jujitsu\ allowance\ benefit\ after\ 12\ months|jujitsu\ allowance\ benefits\ after\ 12\ months|jujitsu\ allowance\ benefit\ from\ day\ 1|jujitsu\ allowance\ benefits\ from\ day\ 1|jujitsu\ allowance\ benefit\ starting\ day\ one|jujitsu\ allowance\ benefits\ starting\ day\ one|jujitsu\ allowance\ benefit\ after\ 90\ days\ of\ employment|jujitsu\ allowance\ benefits\ after\ 90\ days\ of\ employment|jujitsu\ allowance\ benefit\ provided\ to\ all\ team\ members|jujitsu\ allowance\ benefits\ provided\ to\ all\ team\ members|jujitsu\ allowance\ benefits\ for\ all\ team\ members|a\ jujitsu\ allowance\ benefit\ worth\ \$500|the\ jujitsu\ allowance\ benefit\ worth\ \$500|a\ jujitsu\ allowance\ benefits\ on\ offer|the\ jujitsu\ allowance\ benefits\ on\ offer|a\ jujitsu\ allowance\ benefit\ on\ offer\ now|the\ jujitsu\ allowance\ benefit\ on\ offer\ now|plus\ a\ jujitsu\ allowance\ benefit\ program|also\ a\ jujitsu\ allowance\ benefit\ program|jujitsu\ allowance\ benefit\ program\ on\ offer|jujitsu\ allowance\ benefits\ program\ on\ offer|jujitsu\ allowance\ benefit\ perk\ on\ offer|jujitsu\ allowance\ benefits\ perk\ on\ offer|jujitsu\ allowance\ benefit\ etc|jujitsu\ allowance\ benefits\ etc|jujitsu\ allowance\ benefit\ etc\.|jujitsu\ allowance\ benefits\ etc\.|jujitsu\ allowance\ benefit\ provided!|jujitsu\ allowance\ benefits\ provided!|jujitsu\ allowance\ benefit\ as\ standard|jujitsu\ allowance\ benefits\ as\ standard|jujitsu\ allowance\ benefit\ included\ now|jujitsu\ allowance\ benefits\ included\ now|jujitsu\ allowance\ benefit\ included\ daily|jujitsu\ allowance\ benefits\ included\ daily|jujitsu\ allowance\ benefit\ included\ weekly|jujitsu\ allowance\ benefits\ included\ weekly|jujitsu\ allowance\ benefit\ included\ monthly|jujitsu\ allowance\ benefits\ included\ monthly|jujitsu\ allowance\ benefit\ included\ today|jujitsu\ allowance\ benefits\ included\ today|jujitsu\ allowance\ benefit\ provided\ now|jujitsu\ allowance\ benefits\ provided\ now|jujitsu\ allowance\ benefit\ provided\ daily|jujitsu\ allowance\ benefits\ provided\ daily|jujitsu\ allowance\ benefit\ provided\ today|jujitsu\ allowance\ benefits\ provided\ today|a\ jujitsu\ allowance\ benefit!|a\ jujitsu\ allowance\ benefits!|the\ jujitsu\ allowance\ benefit!|a\ jujitsu\ allowance\ benefit\ included\ now|the\ jujitsu\ allowance\ benefit\ included\ now|a\ jujitsu\ allowance\ benefit\ etc|the\ jujitsu\ allowance\ benefit\ etc|jujitsu\-allowance\-benefit\ etc|jujitsu\-allowance\-benefits\ etc|jujitsu\-allowance\-benefit\ included\ now|jujitsu\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
