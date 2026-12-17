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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fandango\ ticket\ benefit|fandango\ ticket\ benefit\ program|fandango\ ticket\ provided\ benefit|fandango\ ticket\ allowance\ benefit|fandango\ ticket\ stipend\ benefit|fandango\ ticket\ coverage\ benefit|fandango\ ticket\ perk\ benefit\ program|fandango\ ticket\ access\ benefit\ program|fandango\ ticket\ benefit\ provided|employee\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ program\ provided|fandango\ ticket\ benefits|fandango\ ticket\ benefit\ included|fandango\ ticket\ benefit\ package|includes\ fandango\ ticket\ benefit|free\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\-program|fandango\-ticket\ benefit\-program|fandango\ ticket\ benefit\ plan|fandango\ ticket\ benefit\ offered|fandango\ ticket\ benefits\ program|fandango\ ticket\-benefit|fandango\-ticket\ benefit|fandango\-ticket\-benefit|fandango\ ticket\-benefit\ program|fandango\ ticket\ benefits\ package|employee\ fandango\ ticket\ benefits|fandango\ ticket\ benefits\ included|fandango\-ticket\ benefits|fandango\ ticket\ benefits\ plan|fandango\ ticket\ benefits\ offered|includes\ fandango\ ticket\ benefits|free\ fandango\ ticket\ benefits|a\ fandango\ ticket\ benefit|the\ fandango\ ticket\ benefit|\(fandango\ ticket\ benefit\)|fandango\ ticket\ benefit\?|fandango\ ticket\ benefit:|fandango–ticket\ benefit|a\ fandango\ ticket\ benefits|the\ fandango\ ticket\ benefits|free\ fandango\ ticket\ benefits\ program|includes\ fandango\ ticket\ benefit\ program|free\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ available|fandango\ ticket\ benefits\ available|our\ fandango\ ticket\ benefit|with\ fandango\ ticket\ benefit|fandango\ ticket–benefit|fandango\ ticket\ benefit\ for\ employees|fandango\ ticket\ benefits\ for\ employees|fandango\ ticket\ benefit\ for\ staff|fandango\ ticket\ benefits\ for\ staff|fandango\ ticket\ benefit\ for\ all\ staff|fandango\ ticket\ benefits\ for\ all\ staff|fandango—ticket\ benefit|fandango\ ticket—benefit|fandango—ticket\ benefits|fandango\ ticket—benefits|fandango–ticket\ benefits|fandango\ ticket–benefits|fandango\ ticket\-benefits|fandango\-ticket\-benefits|fandango\ ticket\-benefits\ program|fandango\-ticket\ benefits\ program|fandango\ ticket\ benefit\ for\ all\ employees|fandango\ ticket\ benefits\ for\ all\ employees|fandango\-ticket\ benefit\ program|fandango\-ticket\ benefit\ plan|fandango\-ticket\ benefits\ plan|fandango\ ticket\ benefit\ programs|fandango\ ticket\ benefits\ programs|fandango\ ticket\ benefits\-program|fandango–ticket\ benefit\ program|fandango—ticket\ benefit\ program|a\ fandango\ ticket\ benefit\ program|the\ fandango\ ticket\ benefit\ program|a\ fandango\ ticket\ benefits\ program|fandango–ticket–benefit|fandango–ticket–benefits|fandango—ticket—benefit|fandango\ ticket\ benefit\ for\ team|fandango\ ticket\ benefits\ for\ team|fandango\ ticket\ benefit\ for\ the\ team|fandango\ ticket\ benefits\ for\ the\ team|including\ fandango\ ticket\ benefit|including\ fandango\ ticket\ benefits|includes\ a\ fandango\ ticket\ benefit|includes\ the\ fandango\ ticket\ benefit|including\ a\ fandango\ ticket\ benefit|including\ the\ fandango\ ticket\ benefit|your\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ packages|fandango\ ticket\ benefit\ plans|fandango\ ticket\ benefits\ packages|fandango\ ticket\ benefits\ plans|fandango\ ticket\ benefit\ for\ everyone|fandango\ ticket\ benefits\ for\ everyone|fandango\ ticket\ benefit\ for\ members|fandango\ ticket\ benefit\ for\ workers|fandango—ticket—benefits|fandango\ ticket\ benefit\ for\ team\ members|fandango\ ticket\ benefit\ for\ colleagues|fandango\ ticket\ benefits\ for\ colleagues|fandango\ ticket\ benefit\ for\ teammates|fandango\ ticket\ benefits\ for\ teammates|fandango\ ticket\ benefits\ for\ workers|fandango\ ticket\ benefit\ for\ all\ workers|fandango\ ticket\ benefit\ for\ personnel|fandango\ ticket\ benefits\ for\ personnel|fandango\ ticket\ benefits\ for\ all\ workers|fandango\ ticket\ benefits\ for\ all\ members|fandango\ ticket\ benefit\ for\ all\ members|fandango\ ticket\ benefit\ program\ for\ employees|fandango\ ticket\ benefits\ program\ for\ employees|fandango\ ticket\ benefit\ plan\ for\ staff|fandango\ ticket\ benefits\ plan\ for\ staff|fandango\ ticket\ benefit\ program\ for\ staff|fandango\ ticket\ benefit\ plan\ for\ employees|fandango\ ticket\ benefits\ program\ for\ staff|fandango\ ticket\ benefits\ plan\ for\ employees|fandango\ ticket\ benefit\ for\ our\ staff|fandango\ ticket\ benefits\ for\ our\ staff|fandango\ ticket\ benefit\ for\ our\ team|fandango\ ticket\ benefits\ for\ our\ team|fandango\ ticket\ benefit\ for\ our\ employees|employee\ fandango\ ticket\ benefit\ program|employee\ fandango\ ticket\ benefits\ program|employee\ fandango\ ticket\ benefit\ plan|employees\ fandango\ ticket\ benefit\ program|staff\ fandango\ ticket\ benefit\ program|monthly\ fandango\ ticket\ benefit|monthly\ fandango\ ticket\ benefits|monthly\ fandango\ ticket\ benefit\ program|monthly\ fandango\ ticket\ benefits\ program|monthly\ fandango\ ticket\ benefit\ plan|monthly\ fandango\ ticket\ benefits\ plan|free\ fandango\ ticket\ benefit\ plan|free\ fandango\ ticket\ benefits\ plan|fandango\ ticket\ benefit\ plan\ provided|fandango\ ticket\ benefits\ plan\ provided|fandango\ ticket\ benefit\ package\ provided|our\ fandango\ ticket\ benefits|fandango\-ticket\ benefit\ for\ staff|fandango\-ticket\ benefits\ for\ staff|fandango\-ticket\ benefit\ for\ employees|fandango\-ticket\ benefit\ for\ team|fandango\-ticket\ benefit\ for\ all\ employees|fandango\-ticket\ benefit\ for\ all\ staff|fandango\ ticket\ benefit\ for\ contractors|fandango\ ticket\ benefits\ for\ contractors|fandango\ ticket\ benefit\ scheme|fandango\ ticket\ benefits\ scheme|a\ fandango\-ticket\-benefit|a\ fandango\-ticket\ benefit|a\ fandango\ ticket\-benefit|the\ fandango\-ticket\-benefit|the\ fandango\-ticket\ benefits|the\ fandango\ ticket\-benefits|the\ fandango\-ticket\-benefits|fandango\-ticket\ benefits\ programs|fandango\-ticket\-benefits\ programs|fandango\ ticket\-benefits\ programs|annual\ fandango\ ticket\ benefit|annual\ fandango\ ticket\ benefits|annual\ fandango\ ticket\ benefit\ program|annual\ fandango\ ticket\ benefit\ plan|fandango\ ticket\ benefit\ for\ interns|fandango\ ticket\ benefits\ for\ interns|fandango\ ticket\ benefit\ program\ for\ interns|generous\ fandango\ ticket\ benefit|generous\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ for\ you|fandango\ ticket\ benefits\ for\ you|with\ a\ fandango\ ticket\ benefit|with\ a\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ program\ for\ team|fandango\ ticket\ benefits\ program\ for\ team|fandango\ ticket\ benefit\ plan\ for\ team|fandango\ ticket\ benefits\ plan\ for\ team|fandango\ ticket\ benefit\ program\ for\ the\ team|fandango\ ticket\ benefit\ plan\ for\ the\ team|fandango\ ticket\ benefit\ program\ for\ our\ team|fandango\ ticket\ benefit\ plan\ for\ our\ team|fandango\ ticket\ benefit\ package\ for\ team|fandango\ ticket\ benefits\ package\ for\ team|fandango\ ticket\ benefit\ programs\ for\ team|fandango\ ticket\ benefit\ plans\ for\ team|fandango\ ticket\ benefit\ for\ new\ hires|fandango\ ticket\ benefits\ for\ new\ hires|fandango\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ fandango\ ticket\ benefit|quarterly\ fandango\ ticket\ benefits|quarterly\ fandango\ ticket\ benefit\ program|quarterly\ fandango\ ticket\ benefit\ plan|fandango\ tickets\ benefit|fandango\ tickets\ benefits|fandango\ ticket\ benefit\ monthly|fandango\ ticket\ benefits\ monthly|wellness\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\.\.\.|fandango\ ticket\ benefit\ program\ for\ all\ employees|fandango\ ticket\ benefit\ plan\ for\ all\ staff|fandango\ ticket\ benefit\ package\ for\ employees|fandango\ ticket\ benefit\ program\ for\ contractors|fandango\ ticket\ benefit\ scheme\ for\ employees|fandango\ ticket\ benefit\ for\ all\ team\ members|fandango\ ticket\ benefit\ available\ for\ employees|fandango\ ticket\ benefit\ included\ for\ staff|fandango\ ticket\ benefit\ stipend|fandango\ ticket\ benefit\ of\ \$100|fandango\ ticket\ benefits\ program\ for\ all\ employees|fandango\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ fandango\ ticket\ benefit|free\ monthly\ fandango\ ticket\ benefits|monthly\ free\ fandango\ ticket\ benefit|free\ weekly\ fandango\ ticket\ benefit|free\ annual\ fandango\ ticket\ benefit|free\ quarterly\ fandango\ ticket\ benefit|weekly\ fandango\ ticket\ benefit|weekly\ fandango\ ticket\ benefits|daily\ fandango\ ticket\ benefit|daily\ fandango\ ticket\ benefits|generous\ fandango\ ticket\ benefit\ program|generous\ fandango\ ticket\ benefits\ program|generous\ fandango\ ticket\ benefit\ plan|generous\ fandango\ ticket\ benefit\ package|monthly\ fandango\ ticket\ benefit\ package|monthly\ fandango\ ticket\ benefits\ package|annual\ fandango\ ticket\ benefit\ package|quarterly\ fandango\ ticket\ benefit\ package|weekly\ fandango\ ticket\ benefit\ package|monthly\ fandango\ ticket\ stipend\ benefit|fandango\ ticket\ benefit\ entitlement|fandango\ ticket\ benefits\ entitlement|fandango\ ticket\ benefit\ offer|fandango\ ticket\ benefits\ offer|fandango\ ticket\ benefit\ perk|fandango\ ticket\ benefits\ perk|fandango\ ticket\ benefit\ available\ for\ staff|fandango\ ticket\ benefit\ \(included\)|fandango\ ticket\ benefits\ \(included\)|free\ fandango\ ticket\ benefit\ for\ staff|free\ fandango\ ticket\ benefits\ for\ staff|free\ fandango\ ticket\ benefit\ for\ employees|free\ fandango\ ticket\ benefits\ for\ employees|free\ fandango\ ticket\ benefit\ for\ team|free\ fandango\ ticket\ benefit\ for\ all\ staff|free\ fandango\ ticket\ benefit\ for\ our\ staff|free\ fandango\ ticket\ benefit\ for\ our\ team|our\ fandango\ ticket\ benefit\ program|our\ fandango\ ticket\ benefits\ program|our\ fandango\ ticket\ benefit\ plan|our\ fandango\ ticket\ benefits\ plan|our\ fandango\ ticket\ benefit\ package|our\ fandango\ ticket\ benefits\ package|your\ fandango\ ticket\ benefit\ program|your\ fandango\ ticket\ benefit\ plan|fandango\ ticket\ benefit\ for\ remote\ staff|fandango\ ticket\ benefits\ for\ remote\ staff|fandango\ ticket\ benefit\ for\ remote\ employees|fandango\ ticket\ benefits\ for\ remote\ employees|fandango\ ticket\ benefit\ for\ remote\ team|fandango\ ticket\ benefit\ for\ remote\ workers|fandango\ ticket\ benefit\ for\ remote\ team\ members|remote\ fandango\ ticket\ benefit|remote\ fandango\ ticket\ benefits|remote\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ for\ hybrid\ staff|fandango\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ for\ on\-site\ staff|staff\ fandango\ ticket\ benefit|staff\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ schemes|fandango\ ticket\ benefits\ schemes|fandango\ ticket\ benefit\ of\ \$50|fandango\ ticket\ benefits\ of\ \$50|fandango\ ticket\ benefit\ of\ \$25|fandango\ ticket\ benefit\ of\ \$200|monthly\ free\ fandango\ ticket\ benefits|free\ monthly\ fandango\ ticket\ benefit\ program|with\ fandango\ ticket\ benefits|with\ the\ fandango\ ticket\ benefit|with\ the\ fandango\ ticket\ benefits|our\ fandango\ ticket\ benefit\ for\ staff|our\ fandango\ ticket\ benefits\ for\ staff|our\ fandango\ ticket\ benefit\ for\ employees|our\ fandango\ ticket\ benefit\ for\ team|your\ fandango\ ticket\ benefit\ for\ staff|fandango\ ticket\ benefits\ provided|fandango\ ticket\ benefit\ provided\ for\ staff|weekly\ fandango\ ticket\ benefit\ program|weekly\ fandango\ ticket\ benefits\ program|weekly\ fandango\ ticket\ benefit\ plan|daily\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ for\ part\-timers|fandango\ ticket\ benefits\ for\ part\-timers|fandango\ ticket\ benefit\ for\ part\-time\ staff|fandango\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ fandango\ ticket\ benefit|complimentary\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ for\ vendors|fandango\ ticket\ benefits\ for\ vendors|fandango\ ticket\ benefit\ onsite|fandango\ ticket\ benefits\ onsite|fandango\ ticket\ benefit\ on\-site|fandango\ ticket\ benefit\ for\ seasonal\ staff|fandango\ ticket\ benefits\ for\ seasonal\ staff|fandango\ ticket\ benefit\ for\ temporary\ staff|fandango\ ticket\ benefits\ for\ temporary\ staff|fandango\ ticket\ benefit\ for\ contract\ staff|fandango\ ticket\ benefits\ for\ contract\ staff|fandango\ ticket\ benefits\ for\ on\-site\ staff|fandango\ ticket\ benefits\ for\ on\-site\ employees|fandango\ ticket\ benefits\ for\ hybrid\ staff|fandango\ ticket\ benefits\ for\ hybrid\ employees|fandango\ ticket\ benefit\ for\ hybrid\ team|fandango\ ticket\ benefits\ for\ hybrid\ team|fandango\ ticket\ benefits\ for\ remote\ workers|fandango\ ticket\ benefit\ for\ on\-site\ team|fandango\ ticket\ benefits\ for\ on\-site\ team|fandango\ ticket\ benefit\ for\ on\-site\ workers|fandango\ ticket\ benefits\ for\ on\-site\ workers|fandango\ ticket\ benefit\ included\ for\ everyone|fandango\ ticket\ benefits\ included\ for\ everyone|fandango\ ticket\ benefit\ \(free\)|fandango\ ticket\ benefits\ \(free\)|fandango\ ticket\ benefit\ for\ seasonal\ employees|fandango\ ticket\ benefit\ for\ temporary\ employees|seasonal\ fandango\ ticket\ benefit|temporary\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ for\ seasonal\ workers|fandango\ ticket\ benefits\ for\ seasonal\ workers|fandango\ ticket\ benefit\ for\ contract\ workers|fandango\ ticket\ benefits\ for\ contract\ workers|fandango\ ticket\ benefit\ for\ hybrid\ workers|fandango\ ticket\ benefits\ for\ hybrid\ workers|fandango\ ticket\ benefit\ options|fandango\ ticket\ benefits\ options|fandango\ ticket\ benefit\ option|fandango\ ticket\ benefit\ for\ volunteers|fandango\ ticket\ benefits\ for\ volunteers|fandango\ ticket\ benefits\?|fandango\ ticket\ benefits:|fandango\ ticket\ benefits\.|fandango\ ticket\ benefits!|fandango\ ticket\ benefits\)|fandango\ ticket\ benefit\ included\ for\ all|employees\ fandango\ ticket\ benefit|employees\ fandango\ ticket\ benefits|a\ fandango\ ticket\ benefit\ for\ employees|a\ fandango\ ticket\ benefit\ for\ staff|the\ fandango\ ticket\ benefit\ for\ employees|the\ fandango\ ticket\ benefit\ for\ staff|fandango\ ticket\ benefit\ for\ the\ whole\ team|fandango\ ticket\ benefits\ for\ the\ whole\ team|fandango\ ticket\ benefit\ for\ everybody|fandango\ ticket\ benefits\ for\ everybody|paid\ fandango\ ticket\ benefit|paid\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ reimbursement|fandango\ ticket\ benefits\ reimbursement|fandango\ ticket\ benefit\ for\ new\ staff|fandango\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ fandango\ ticket\ benefit|includes\ generous\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ for\ new\ employees|fandango\ ticket\ benefits\ for\ new\ employees|fandango\ ticket\ benefit\ for\ all|fandango\ ticket\ benefits\ for\ all|fandango\ ticket\ benefit\ for\ the\ staff|fandango\ ticket\ benefits\ for\ the\ staff|fandango\ ticket\ benefit\ for\ the\ employees|fandango\ ticket\ benefits\ for\ the\ employees|fandango\ ticket\ benefit\ for\ people|fandango\ ticket\ benefits\ for\ people|fandango\ ticket\ benefit\ for\ the\ office|fandango\ ticket\ benefits\ for\ the\ office|offers\ fandango\ ticket\ benefit|offers\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ at\ no\ cost|fandango\ ticket\ benefits\ at\ no\ cost|fandango\ ticket\ benefit\ annually|fandango\ ticket\ benefits\ annually|fandango\ ticket\ benefit\ yearly|fandango\ ticket\ benefits\ yearly|fandango\ ticket\ benefit\ for\ staff\ members|fandango\ ticket\ benefits\ for\ staff\ members|fandango\ ticket\ benefit\ of\ \$75|fandango\ ticket\ benefit\ of\ \$150|fandango\ ticket\ benefit\ of\ \$1000|yearly\ fandango\ ticket\ benefit|yearly\ fandango\ ticket\ benefits|we\ offer\ a\ fandango\ ticket\ benefit|we\ offer\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ applies|fandango\ ticket\ benefits\ apply|fandango\ ticket\ benefit\ eligibility|fandango\ ticket\ benefits\ eligibility|fandango\ ticket\ benefit\ for\ freelancers|fandango\ ticket\ benefits\ for\ freelancers|fandango\ ticket\ benefit\ for\ gig\ workers|fandango\ ticket\ benefit\ for\ shift\ workers|fandango\ ticket\ benefit\ for\ night\ staff|fandango\ ticket\ benefit\ for\ weekend\ staff|fandango\ ticket\ benefit\ for\ hourly\ staff|fandango\ ticket\ benefit\ for\ managers|fandango\ ticket\ benefit\ for\ directors|fandango\ ticket\ benefit\ for\ drivers|fandango\ ticket\ benefit\ for\ nurses|fandango\ ticket\ benefit\ for\ trainees|fandango\ ticket\ benefit\ for\ part\-time\ workers|fandango\ ticket\ benefits\ for\ part\-time\ workers|fandango\ ticket\ benefit\ for\ full\-time\ workers|fandango\ ticket\ benefits\ for\ full\-time\ workers|fandango\ ticket\ benefit\ for\ our\ contractors|fandango\ ticket\ benefits\ for\ our\ contractors|fandango\ ticket\ benefit\ of\ \$250|fandango\ ticket\ benefit\ of\ \$300|fandango\ ticket\ benefit\ worth\ \$100|fandango\ ticket\ benefit\ worth\ \$500|fandango\ ticket\ benefit\ up\ to\ \$100|fandango\ ticket\ benefits\ up\ to\ \$100|fandango\ ticket\ benefit\ \(monthly\)|fandango\ ticket\ benefits\ \(monthly\)|fandango\ ticket\ benefit\ \(remote\)|fandango\ ticket\ benefit\ \(for\ employees\)|fandango\ ticket\ benefit\ subsidy|fandango\ ticket\ benefit\ discount|fandango\ ticket\ benefit\ voucher|subsidized\ fandango\ ticket\ benefit|subsidized\ fandango\ ticket\ benefits|company\ fandango\ ticket\ benefit|company\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ –\ program|fandango\ ticket\ benefit\ –\ included|fandango\ ticket\ benefit!!|fandango\ ticket\ benefits!!|fandango\ ticket\ benefit!\?|fandango\ ticket\ benefit\ for\ students|fandango\ ticket\ benefits\ for\ students|fandango\ ticket\ benefit\ for\ learners|fandango\ ticket\ benefits\ for\ learners|fandango\ ticket\ benefit\ for\ pupils|fandango\ ticket\ benefit\ for\ teachers|fandango\ ticket\ benefit\ for\ parents|fandango\ ticket\ benefit\ for\ graduates|fandango\ ticket\ benefit\ for\ alumni|fandango\ ticket\ benefit\ for\ a\ student|student\ fandango\ ticket\ benefit|student\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ credit|fandango\ ticket\ benefits\ credit|fandango\ ticket\ benefit\ credits|fandango\ ticket\ benefit\ worth\ \$250|fandango\ ticket\ benefits\ worth\ \$250|fandango\ ticket\ benefit\ worth\ \$50|fandango\ ticket\ benefit\ worth\ \$200|fandango\ ticket\ benefit\ worth\ \$75|fandango\ ticket\ benefit\ worth\ \$150|fandango\ ticket\ benefit\ of\ \$500|fandango\ ticket\ benefits\ of\ \$500|fandango\ ticket\ benefit\ up\ to\ \$250|fandango\ ticket\ benefits\ up\ to\ \$250|fandango\ ticket\ benefit\ allowance|fandango\ ticket\ benefits\ allowance|fandango\ ticket\ benefit\ cashback|fandango\ ticket\ benefit\ rebate|fandango\ ticket\ benefit\ refund|fandango\ ticket\ benefit\-programs|fandango\ ticket\ benefits\-programs|fandango\ ticket\ benefit\-plans|fandango\ ticket\ benefit\-packages|fandango\ ticket\ benefit–program|fandango\ ticket\ benefit–programs|fandango\ ticket\ benefit–plan|fandango\ ticket\ benefit–plans|fandango\ ticket\ benefit–package|fandango\ ticket\ benefit–packages|fandango\ ticket\ benefits–program|fandango\ ticket\ benefits–programs|fandango\ ticket\ benefit—program|fandango\ ticket\ benefit—programs|fandango\ ticket\ benefit—plan|fandango\ ticket\ benefit—package|fandango\ ticket\ benefit\ \(staff\)|fandango\ ticket\ benefits\ \(staff\)|fandango\ ticket\ benefit\ \(employees\)|fandango\ ticket\ benefit\ \(team\)|fandango\ ticket\ benefit\ \(all\ staff\)|fandango\ ticket\ benefit\ \(everyone\)|fandango\ ticket\ benefit\ \(for\ staff\)|no\ fandango\ ticket\ benefit|no\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ policy|fandango\ ticket\ benefits\ policy|fandango\ ticket\ benefit\ policies|fandango\ ticket\ benefits–plan|fandango\ ticket\ benefits–plans|fandango\ ticket\ benefits–package|fandango\ ticket\ benefits–packages|fandango\ ticket\ benefits—program|fandango\ ticket\ benefits—programs|fandango\ ticket\ benefits—plan|fandango\ ticket\ benefits—plans|fandango\ ticket\ benefits—package|fandango\ ticket\ benefits—packages|fandango\ ticket\ benefit—plans|fandango\ ticket\ benefit—packages|fandango\ ticket\ benefit\-perk|fandango\ ticket\ benefit\-perks|fandango\ ticket\ benefits\-perk|fandango\ ticket\ benefit\-scheme|fandango\ ticket\ benefit\-schemes|fandango\ ticket\ benefit\-option|fandango\ ticket\ benefit\-options|fandango\ ticket\ benefit\-policy|fandango\ ticket\ benefit\-policies|fandango\ ticket\ benefit\-entitlement|fandango\ ticket\ benefit\-reimbursement|fandango\ ticket\ benefit\-stipend|fandango\ ticket\ benefit\-allowance|a\ fandango\ ticket\ benefit\ plan|a\ fandango\ ticket\ benefit\ plans|a\ fandango\ ticket\ benefit\ package|a\ fandango\ ticket\ benefit\ packages|a\ fandango\ ticket\ benefits\ plan|a\ fandango\ ticket\ benefits\ package|a\ fandango\ ticket\ benefit\ perk|a\ fandango\ ticket\ benefit\ scheme|a\ fandango\ ticket\ benefit\ policy|the\ fandango\ ticket\ benefit\ plan|the\ fandango\ ticket\ benefit\ package|the\ fandango\ ticket\ benefits\ plan|the\ fandango\ ticket\ benefits\ package|the\ fandango\ ticket\ benefit\ perk|the\ fandango\ ticket\ benefit\ scheme|fandango\ ticket\ benefit\ today|fandango\ ticket\ benefits\ today|fandango\ ticket\ benefit\ now|fandango\ ticket\ benefits\ now|fandango\ ticket\ benefit\ plan\ today|fandango\ ticket\ benefit\ program\ today|fandango\ ticket\ benefit\ of\ \$400|fandango\ ticket\ benefits\ of\ \$400|fandango\ ticket\ benefit\ worth\ \$400|fandango\ ticket\ benefits\ worth\ \$400|fandango\ ticket\ benefit\ up\ to\ \$400|fandango\ ticket\ benefits\ up\ to\ \$400|fandango\ ticket\ benefit\ of\ \$600|fandango\ ticket\ benefits\ of\ \$600|fandango\ ticket\ benefit\ worth\ \$600|fandango\ ticket\ benefits\ worth\ \$600|fandango\ ticket\ benefit\ up\ to\ \$600|fandango\ ticket\ benefits\ up\ to\ \$600|fandango\ ticket\ benefit\ of\ \$800|fandango\ ticket\ benefits\ of\ \$800|fandango\ ticket\ benefit\ worth\ \$800|fandango\ ticket\ benefits\ worth\ \$800|fandango\ ticket\ benefit\ up\ to\ \$800|fandango\ ticket\ benefits\ up\ to\ \$800|fandango\ ticket\ benefit\ for\ dads|fandango\ ticket\ benefits\ for\ dads|fandango\ ticket\ benefit\ for\ fathers|fandango\ ticket\ benefits\ for\ fathers|fandango\ ticket\ benefits\ for\ parents|fandango\ ticket\ benefit\ for\ crew|fandango\ ticket\ benefits\ for\ crew|fandango\ ticket\ benefit\ for\ aides|fandango\ ticket\ benefits\ for\ aides|fandango\ ticket\ benefit\ for\ temps|fandango\ ticket\ benefits\ for\ temps|fandango\ ticket\ benefit\ for\ helpers|fandango\ ticket\ benefits\ for\ helpers|fandango\ ticket\ benefit\ for\ apprentices|fandango\ ticket\ benefits\ for\ apprentices|fandango\ ticket\ benefit\ for\ applicants|fandango\ ticket\ benefits\ for\ applicants|fandango\ ticket\ benefit\ for\ candidates|fandango\ ticket\ benefits\ for\ candidates|fandango\ ticket\ benefit\ for\ executives|fandango\ ticket\ benefits\ for\ executives|fandango\ ticket\ benefit\ bonus|fandango\ ticket\ benefits\ bonus|fandango\ ticket\ benefit\ grant|fandango\ ticket\ benefits\ grant|fandango\ ticket\ benefit\ points|fandango\ ticket\ benefits\ points|fandango\ ticket\ benefit\ reward|fandango\ ticket\ benefits\ reward|fandango\ ticket\ benefit\ coverage|fandango\ ticket\ benefits\ coverage|fandango\ ticket\ benefit\ fund|fandango\ ticket\ benefits\ fund|fandango\ ticket\ benefit\ support|fandango\ ticket\ benefits\ support|additional\ fandango\ ticket\ benefit|additional\ fandango\ ticket\ benefits|extra\ fandango\ ticket\ benefit|extra\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ \$400|fandango\ ticket\ benefits\ \$400|fandango\ ticket\ benefit\ \$600|fandango\ ticket\ benefits\ \$600|fandango\ ticket\ benefit\ \$800|fandango\ ticket\ benefits\ \$800|fandango\ ticket\ benefit\ \$900|fandango\ ticket\ benefits\ \$900|fandango\ ticket\ benefit\ of\ \$900|fandango\ ticket\ benefits\ of\ \$900|fandango\ ticket\ benefit\ worth\ \$900|fandango\ ticket\ benefits\ worth\ \$900|fandango\ ticket\ benefit\ up\ to\ \$900|fandango\ ticket\ benefits\ up\ to\ \$900|fandango\ ticket\ benefit\ for\ moms|fandango\ ticket\ benefits\ for\ moms|fandango\ ticket\ benefit\ for\ mothers|fandango\ ticket\ benefits\ for\ mothers|fandango\ ticket\ benefit\ for\ kids|fandango\ ticket\ benefits\ for\ kids|fandango\ ticket\ benefit\ for\ children|fandango\ ticket\ benefits\ for\ children|fandango\ ticket\ benefit\ for\ seniors|fandango\ ticket\ benefits\ for\ seniors|fandango\ ticket\ benefit\ for\ retirees|fandango\ ticket\ benefits\ for\ retirees|fandango\ ticket\ benefit\ for\ veterans|fandango\ ticket\ benefits\ for\ veterans|fandango\ ticket\ benefit\ for\ spouses|fandango\ ticket\ benefits\ for\ spouses|fandango\ ticket\ benefit\ for\ partners|fandango\ ticket\ benefits\ for\ partners|fandango\ ticket\ benefit\ for\ families|fandango\ ticket\ benefits\ for\ families|fandango\ ticket\ benefit\ for\ dependents|fandango\ ticket\ benefits\ for\ dependents|fandango\ ticket\ benefit\ card|fandango\ ticket\ benefits\ card|fandango\ ticket\ benefit\ pass|fandango\ ticket\ benefits\ pass|fandango\ ticket\ benefit\ access|fandango\ ticket\ benefits\ access|fandango\ ticket\ benefit\ entry|fandango\ ticket\ benefits\ entry|fandango\ ticket\ benefit\ \$1000|fandango\ ticket\ benefits\ \$1000|fandango\ ticket\ benefit\ worth\ \$1000|fandango\ ticket\ benefits\ worth\ \$1000|fandango\ ticket\ benefit\ up\ to\ \$1000|fandango\ ticket\ benefits\ up\ to\ \$1000|fandango\ ticket\ benefit\ \$125|fandango\ ticket\ benefits\ \$125|fandango\ ticket\ benefit\ \$175|fandango\ ticket\ benefits\ \$175|fandango\ ticket\ benefit\ for\ grandparents|fandango\ ticket\ benefits\ for\ grandparents|fandango\ ticket\ benefit\ for\ toddlers|fandango\ ticket\ benefits\ for\ toddlers|fandango\ ticket\ benefit\ for\ infants|fandango\ ticket\ benefits\ for\ infants|fandango\ ticket\ benefit\ for\ babies|fandango\ ticket\ benefits\ for\ babies|fandango\ ticket\ benefit\ for\ teens|fandango\ ticket\ benefits\ for\ teens|fandango\ ticket\ benefit\ for\ teenagers|fandango\ ticket\ benefits\ for\ teenagers|fandango\ ticket\ benefit\ for\ adults|fandango\ ticket\ benefits\ for\ adults|fandango\ ticket\ benefit\ for\ women|fandango\ ticket\ benefits\ for\ women|fandango\ ticket\ benefit\ for\ men|fandango\ ticket\ benefits\ for\ men|fandango\ ticket\ benefit\ for\ girls|fandango\ ticket\ benefits\ for\ girls|fandango\ ticket\ benefit\ for\ boys|fandango\ ticket\ benefits\ for\ boys|fandango\ ticket\ benefit\ ticket|fandango\ ticket\ benefits\ ticket|fandango\ ticket\ benefits\ voucher|fandango\ ticket\ benefit\ membership|fandango\ ticket\ benefits\ membership|fandango\ ticket\ benefit\ subscription|fandango\ ticket\ benefits\ subscription|fandango\ ticket\ benefit\ \$1500|fandango\ ticket\ benefits\ \$1500|fandango\ ticket\ benefit\ worth\ \$1500|fandango\ ticket\ benefits\ worth\ \$1500|fandango\ ticket\ benefit\ up\ to\ \$1500|fandango\ ticket\ benefits\ up\ to\ \$1500|fandango\ ticket\ benefit\ \$225|fandango\ ticket\ benefits\ \$225|fandango\ ticket\ benefit\ \$275|fandango\ ticket\ benefits\ \$275|fandango\ ticket\ benefit\ is\ included|fandango\ ticket\ benefits\ are\ included|fandango\ ticket\ benefit\ is\ provided|fandango\ ticket\ benefits\ are\ provided|fandango\ ticket\ benefit\ \-\ included|fandango\ ticket\ benefits\ \-\ included|fandango\ ticket\ benefit\ \-\ provided|fandango\ ticket\ benefits\ \-\ provided|a\ monthly\ fandango\ ticket\ benefit|a\ monthly\ fandango\ ticket\ benefits|the\ monthly\ fandango\ ticket\ benefit|fandango\ ticket\ benefit\ per\ month|fandango\ ticket\ benefits\ per\ month|fandango\ ticket\ benefit\ per\ year|fandango\ ticket\ benefits\ per\ year|fandango\ ticket\ benefit\ \(worth\ \$100\)|fandango\ ticket\ benefits\ \(worth\ \$100\)|fandango\ ticket\ benefit\ \&\ more|fandango\ ticket\ benefits\ \&\ more|fandango\ ticket\ benefit\ from\ day\ one|fandango\ ticket\ benefits\ from\ day\ one|fandango\ ticket\ benefit\ for\ every\ employee|fandango\ ticket\ benefits\ for\ every\ employee|fandango\ ticket\ benefit\ for\ each\ employee|fandango\ ticket\ benefits\ for\ each\ employee|fandango\ ticket\ benefit\ for\ every\ worker|fandango\ ticket\ benefits\ for\ every\ worker|fandango\ ticket\ benefit\ for\ each\ worker|fandango\ ticket\ benefits\ for\ each\ worker|fandango\ ticket\ benefit\ for\ employee|fandango\ ticket\ benefits\ for\ employee|fandango\ ticket\ benefit\ for\ worker|fandango\ ticket\ benefits\ for\ worker|fandango\ ticket\ benefit\ for\ all\ the\ staff|fandango\ ticket\ benefits\ for\ all\ the\ staff|fandango\ ticket\ benefit\ for\ all\ the\ employees|fandango\ ticket\ benefits\ for\ all\ the\ employees|fandango\ ticket\ benefit\ perks|fandango\ ticket\ benefits\ perks|fandango\ ticket\ benefit\ weekly|fandango\ ticket\ benefits\ weekly|fandango\ ticket\ benefit\ \$700|fandango\ ticket\ benefits\ \$700|fandango\ ticket\ benefit\ \$500|fandango\ ticket\ benefits\ \$500|fandango\ ticket\ benefit\ worth\ \$950|fandango\ ticket\ benefits\ worth\ \$950|fandango\ ticket\ benefit\ worth\ \$700|fandango\ ticket\ benefits\ worth\ \$700|fandango\ ticket\ benefit\ up\ to\ \$700|fandango\ ticket\ benefits\ up\ to\ \$700|fandango\ ticket\ benefit\ for\ sons|fandango\ ticket\ benefits\ for\ sons|fandango\ ticket\ benefit\ for\ daughters|fandango\ ticket\ benefits\ for\ daughters|fandango\ ticket\ benefit\ for\ siblings|fandango\ ticket\ benefits\ for\ siblings|fandango\ ticket\ benefit\ for\ brothers|fandango\ ticket\ benefits\ for\ brothers|fandango\ ticket\ benefit\ for\ sisters|fandango\ ticket\ benefits\ for\ sisters|fandango\ ticket\ benefit\ for\ husbands|fandango\ ticket\ benefits\ for\ husbands|fandango\ ticket\ benefit\ for\ wives|fandango\ ticket\ benefits\ for\ wives|fandango\ ticket\ benefit\ for\ grandchildren|fandango\ ticket\ benefits\ for\ grandchildren|fandango\ ticket\ benefit\ for\ nieces|fandango\ ticket\ benefits\ for\ nieces|fandango\ ticket\ benefit\ for\ nephews|fandango\ ticket\ benefits\ for\ nephews|fandango\ ticket\ benefit\ for\ uncles|fandango\ ticket\ benefits\ for\ uncles|fandango\ ticket\ benefit\ for\ aunts|fandango\ ticket\ benefits\ for\ aunts|fandango\ ticket\ benefit\ for\ cousins|fandango\ ticket\ benefits\ for\ cousins|fandango\ ticket\ benefit\ wallet|fandango\ ticket\ benefits\ wallet|fandango\ ticket\ benefit\ gift|fandango\ ticket\ benefits\ gift|fandango\ ticket\ benefit\ coupon|fandango\ ticket\ benefits\ coupon|fandango\ ticket\ benefit\ deal|fandango\ ticket\ benefits\ deal|fandango\ ticket\ benefit\ credit\ card|fandango\ ticket\ benefits\ credit\ card|fandango\ ticket\ benefit\ gift\ card|fandango\ ticket\ benefits\ gift\ card|fandango\ ticket\ benefit\ \$2000|fandango\ ticket\ benefits\ \$2000|fandango\ ticket\ benefit\ worth\ \$2000|fandango\ ticket\ benefits\ worth\ \$2000|fandango\ ticket\ benefit\ up\ to\ \$2000|fandango\ ticket\ benefits\ up\ to\ \$2000|fandango\ ticket\ benefit\ \$325|fandango\ ticket\ benefits\ \$325|fandango\ ticket\ benefit\ \$375|fandango\ ticket\ benefits\ \$375|fandango\ ticket\ benefit…|fandango\ ticket\ benefits…|fandango\ ticket\ benefit\ …|fandango\ ticket\ benefits\ …|fandango\ ticket\ benefit\-|fandango\ ticket\ benefits\-|fandango\ ticket\ benefit\ \-|fandango\ ticket\ benefits\ \-|fandango\ ticket\ benefit–|fandango\ ticket\ benefits–|fandango\ ticket\ benefit—|fandango\ ticket\ benefits—|fandango\ ticket\ benefit\ wallet\ for\ employees|fandango\ ticket\ benefits\ wallet\ for\ employees|fandango\ ticket\ benefit\ wallet\ for\ staff|fandango\ ticket\ benefits\ wallet\ for\ staff|fandango\ ticket\ benefit\ for\ in\-laws|fandango\ ticket\ benefits\ for\ in\-laws|fandango\ ticket\ benefit\ for\ stepchildren|fandango\ ticket\ benefits\ for\ stepchildren|fandango\ ticket\ benefit\ for\ stepkids|fandango\ ticket\ benefits\ for\ stepkids|fandango\ ticket\ benefit\ for\ foster\ children|fandango\ ticket\ benefits\ for\ foster\ children|fandango\ ticket\ benefit\ for\ adopted\ children|fandango\ ticket\ benefits\ for\ adopted\ children|fandango\ ticket\ benefit\ for\ godchildren|fandango\ ticket\ benefits\ for\ godchildren|fandango\ ticket\ benefit\ for\ grandsons|fandango\ ticket\ benefits\ for\ grandsons|fandango\ ticket\ benefit\ for\ granddaughters|fandango\ ticket\ benefits\ for\ granddaughters|fandango\ ticket\ benefit\ for\ great\-grandchildren|fandango\ ticket\ benefits\ for\ great\-grandchildren|fandango\ ticket\ benefit\ for\ parents\-in\-law|fandango\ ticket\ benefits\ for\ parents\-in\-law|fandango\ ticket\ benefit\ for\ mothers\-in\-law|fandango\ ticket\ benefits\ for\ mothers\-in\-law|fandango\ ticket\ benefit\ for\ fathers\-in\-law|fandango\ ticket\ benefits\ for\ fathers\-in\-law|fandango\ ticket\ benefit\ for\ sisters\-in\-law|fandango\ ticket\ benefits\ for\ sisters\-in\-law|fandango\ ticket\ benefit\ for\ brothers\-in\-law|fandango\ ticket\ benefits\ for\ brothers\-in\-law|fandango\ ticket\ benefit\ check|fandango\ ticket\ benefits\ check|fandango\ ticket\ benefit\ payout|fandango\ ticket\ benefits\ payout|fandango\ ticket\ benefit\ app|fandango\ ticket\ benefits\ app|fandango\ ticket\ benefit\ portal|fandango\ ticket\ benefits\ portal|fandango\ ticket\ benefit\ account|fandango\ ticket\ benefits\ account|fandango\ ticket\ benefit\ balance|fandango\ ticket\ benefits\ balance|fandango\ ticket\ benefit\ \$2500|fandango\ ticket\ benefits\ \$2500|fandango\ ticket\ benefit\ worth\ \$2500|fandango\ ticket\ benefits\ worth\ \$2500|fandango\ ticket\ benefit\ up\ to\ \$2500|fandango\ ticket\ benefits\ up\ to\ \$2500|fandango\ ticket\ benefit\ \$100|fandango\ ticket\ benefits\ \$100|fandango\ ticket\ benefit\ \$425|fandango\ ticket\ benefits\ \$425|fandango\ ticket\ benefit\ \$475|fandango\ ticket\ benefits\ \$475|fandango\ ticket\ benefit\ each\ month|fandango\ ticket\ benefits\ each\ month|fandango\ ticket\ benefit\ every\ month|fandango\ ticket\ benefits\ every\ month|fandango\ ticket\ benefit\ each\ year|fandango\ ticket\ benefits\ each\ year|fandango\ ticket\ benefit\ every\ year|fandango\ ticket\ benefits\ every\ year|fandango\ ticket\ benefit\ each\ week|fandango\ ticket\ benefits\ each\ week|fandango\ ticket\ benefit\ every\ week|fandango\ ticket\ benefits\ every\ week|fandango\ ticket\ benefit\ each\ day|fandango\ ticket\ benefits\ each\ day|fandango\ ticket\ benefit\ every\ day|fandango\ ticket\ benefits\ every\ day|fandango\ ticket\ benefit\ per\ week|fandango\ ticket\ benefits\ per\ week|fandango\ ticket\ benefit\ per\ day|fandango\ ticket\ benefits\ per\ day|fandango\ ticket\ benefit;|fandango\ ticket\ benefits;|fandango\ ticket\ benefit,|fandango\ ticket\ benefits,|fandango\ ticket\ benefit\ check\ for\ employees|fandango\ ticket\ benefits\ check\ for\ employees|fandango\ ticket\ benefit\ account\ for\ staff|fandango\ ticket\ benefits\ account\ for\ staff|free\ fandango\ ticket\ benefits\ for\ all\ staff|free\ fandango\ ticket\ benefit\ for\ all\ employees|free\ fandango\ ticket\ benefits\ for\ all\ employees|free\ fandango\ ticket\ benefits\ for\ team|free\ fandango\ ticket\ benefit\ for\ volunteers|free\ fandango\ ticket\ benefits\ for\ volunteers|free\ fandango\ ticket\ benefit\ for\ workers|free\ fandango\ ticket\ benefits\ for\ workers|free\ fandango\ ticket\ benefit\ for\ everyone|free\ fandango\ ticket\ benefits\ for\ everyone|free\ fandango\ ticket\ benefit\ for\ team\ members|free\ fandango\ ticket\ benefits\ for\ team\ members|free\ fandango\ ticket\ benefit\ for\ colleagues|free\ fandango\ ticket\ benefits\ for\ colleagues|includes\ fandango\ ticket\ benefit\ for\ staff|includes\ fandango\ ticket\ benefits\ for\ staff|includes\ fandango\ ticket\ benefit\ for\ employees|includes\ fandango\ ticket\ benefits\ for\ employees|includes\ fandango\ ticket\ benefit\ for\ all\ staff|includes\ fandango\ ticket\ benefits\ for\ all\ staff|includes\ fandango\ ticket\ benefit\ for\ all\ employees|includes\ fandango\ ticket\ benefits\ for\ all\ employees|includes\ fandango\ ticket\ benefit\ for\ team|includes\ fandango\ ticket\ benefits\ for\ team|includes\ fandango\ ticket\ benefit\ for\ volunteers|includes\ fandango\ ticket\ benefits\ for\ volunteers|includes\ fandango\ ticket\ benefit\ for\ workers|includes\ fandango\ ticket\ benefits\ for\ workers|includes\ fandango\ ticket\ benefit\ for\ everyone|includes\ fandango\ ticket\ benefits\ for\ everyone|includes\ fandango\ ticket\ benefit\ for\ team\ members|includes\ fandango\ ticket\ benefits\ for\ team\ members|includes\ fandango\ ticket\ benefit\ for\ colleagues|includes\ fandango\ ticket\ benefits\ for\ colleagues|with\ fandango\ ticket\ benefit\ for\ staff|with\ fandango\ ticket\ benefits\ for\ staff|with\ fandango\ ticket\ benefit\ for\ employees|with\ fandango\ ticket\ benefits\ for\ employees|with\ fandango\ ticket\ benefit\ for\ all\ staff|with\ fandango\ ticket\ benefits\ for\ all\ staff|with\ fandango\ ticket\ benefit\ for\ all\ employees|with\ fandango\ ticket\ benefits\ for\ all\ employees|with\ fandango\ ticket\ benefit\ for\ team|with\ fandango\ ticket\ benefits\ for\ team|with\ fandango\ ticket\ benefit\ for\ volunteers|with\ fandango\ ticket\ benefits\ for\ volunteers|with\ fandango\ ticket\ benefit\ for\ workers|with\ fandango\ ticket\ benefits\ for\ workers|with\ fandango\ ticket\ benefit\ for\ everyone|with\ fandango\ ticket\ benefits\ for\ everyone|with\ fandango\ ticket\ benefit\ for\ team\ members|with\ fandango\ ticket\ benefits\ for\ team\ members|with\ fandango\ ticket\ benefit\ for\ colleagues|with\ fandango\ ticket\ benefits\ for\ colleagues|our\ fandango\ ticket\ benefits\ for\ employees|our\ fandango\ ticket\ benefit\ for\ all\ staff|our\ fandango\ ticket\ benefits\ for\ all\ staff|our\ fandango\ ticket\ benefit\ for\ all\ employees|our\ fandango\ ticket\ benefits\ for\ all\ employees|our\ fandango\ ticket\ benefits\ for\ team|our\ fandango\ ticket\ benefit\ for\ volunteers|our\ fandango\ ticket\ benefits\ for\ volunteers|our\ fandango\ ticket\ benefit\ for\ workers|our\ fandango\ ticket\ benefits\ for\ workers|our\ fandango\ ticket\ benefit\ for\ everyone|our\ fandango\ ticket\ benefits\ for\ everyone|our\ fandango\ ticket\ benefit\ for\ team\ members|our\ fandango\ ticket\ benefits\ for\ team\ members|our\ fandango\ ticket\ benefit\ for\ colleagues|our\ fandango\ ticket\ benefits\ for\ colleagues|your\ fandango\ ticket\ benefits\ for\ staff|your\ fandango\ ticket\ benefit\ for\ employees|your\ fandango\ ticket\ benefits\ for\ employees|your\ fandango\ ticket\ benefit\ for\ all\ staff|your\ fandango\ ticket\ benefits\ for\ all\ staff|your\ fandango\ ticket\ benefit\ for\ all\ employees|your\ fandango\ ticket\ benefits\ for\ all\ employees|your\ fandango\ ticket\ benefit\ for\ team|your\ fandango\ ticket\ benefits\ for\ team|your\ fandango\ ticket\ benefit\ for\ volunteers|your\ fandango\ ticket\ benefits\ for\ volunteers|your\ fandango\ ticket\ benefit\ for\ workers|your\ fandango\ ticket\ benefits\ for\ workers|your\ fandango\ ticket\ benefit\ for\ everyone|your\ fandango\ ticket\ benefits\ for\ everyone|your\ fandango\ ticket\ benefit\ for\ team\ members|your\ fandango\ ticket\ benefits\ for\ team\ members|your\ fandango\ ticket\ benefit\ for\ colleagues|your\ fandango\ ticket\ benefits\ for\ colleagues|fandango\ ticket\ benefit\ for\ widows|fandango\ ticket\ benefits\ for\ widows|fandango\ ticket\ benefit\ for\ widowers|fandango\ ticket\ benefits\ for\ widowers|fandango\ ticket\ benefit\ for\ orphans|fandango\ ticket\ benefits\ for\ orphans|fandango\ ticket\ benefit\ for\ foster\ parents|fandango\ ticket\ benefits\ for\ foster\ parents|fandango\ ticket\ benefit\ for\ single\ parents|fandango\ ticket\ benefits\ for\ single\ parents|fandango\ ticket\ benefit\ for\ new\ parents|fandango\ ticket\ benefits\ for\ new\ parents|fandango\ ticket\ benefit\ for\ expecting\ mothers|fandango\ ticket\ benefits\ for\ expecting\ mothers|fandango\ ticket\ benefit\ for\ pregnant\ women|fandango\ ticket\ benefits\ for\ pregnant\ women|fandango\ ticket\ benefit\ helpline|fandango\ ticket\ benefits\ helpline|fandango\ ticket\ benefit\ hotline|fandango\ ticket\ benefits\ hotline|fandango\ ticket\ benefit\ center|fandango\ ticket\ benefits\ center|fandango\ ticket\ benefit\ centre|fandango\ ticket\ benefits\ centre|fandango\ ticket\ benefit\ office|fandango\ ticket\ benefits\ office|fandango\ ticket\ benefit\ desk|fandango\ ticket\ benefits\ desk|fandango\ ticket\ benefit\ line|fandango\ ticket\ benefits\ line|fandango\ ticket\ benefit\ \$3000|fandango\ ticket\ benefits\ \$3000|fandango\ ticket\ benefit\ worth\ \$3000|fandango\ ticket\ benefits\ worth\ \$3000|fandango\ ticket\ benefit\ up\ to\ \$3000|fandango\ ticket\ benefits\ up\ to\ \$3000|fandango\ ticket\ benefit\ \$525|fandango\ ticket\ benefits\ \$525|fandango\ ticket\ benefit\ \$575|fandango\ ticket\ benefits\ \$575|fandango\ ticket\ benefit\ twice\ a\ month|fandango\ ticket\ benefits\ twice\ a\ month|fandango\ ticket\ benefit\ twice\ a\ year|fandango\ ticket\ benefits\ twice\ a\ year|fandango\ ticket\ benefit\ once\ a\ month|fandango\ ticket\ benefits\ once\ a\ month|fandango\ ticket\ benefit\ once\ a\ year|fandango\ ticket\ benefits\ once\ a\ year|fandango\ ticket\ benefit\.\.|fandango\ ticket\ benefits\.\.|free\ fandango\-ticket\ benefit|free\ fandango\-ticket\ benefits|includes\ fandango\-ticket\ benefit|includes\ fandango\-ticket\ benefits|with\ fandango\-ticket\ benefit|with\ fandango\-ticket\ benefits|our\ fandango\-ticket\ benefit|our\ fandango\-ticket\ benefits|your\ fandango\-ticket\ benefit|your\ fandango\-ticket\ benefits|a\ fandango\-ticket\ benefits|the\ fandango\-ticket\ benefit|monthly\ fandango\-ticket\ benefit|monthly\ fandango\-ticket\ benefits|annual\ fandango\-ticket\ benefit|annual\ fandango\-ticket\ benefits|generous\ fandango\-ticket\ benefit|generous\ fandango\-ticket\ benefits|paid\ fandango\-ticket\ benefit|paid\ fandango\-ticket\ benefits|fandango\-ticket\ benefits\ for\ employees|fandango\-ticket\ benefits\ for\ all\ staff|fandango\-ticket\ benefits\ for\ all\ employees|fandango\-ticket\ benefits\ for\ team|fandango\-ticket\ benefit\ for\ volunteers|fandango\-ticket\ benefits\ for\ volunteers|fandango\-ticket\ benefit\ for\ workers|fandango\-ticket\ benefits\ for\ workers|fandango\-ticket\ benefit\ for\ everyone|fandango\-ticket\ benefits\ for\ everyone|fandango\-ticket\ benefit\ for\ team\ members|fandango\-ticket\ benefits\ for\ team\ members|fandango\-ticket\ benefit\ for\ colleagues|fandango\-ticket\ benefits\ for\ colleagues|fandango\-ticket\ benefit\ for\ contractors|fandango\-ticket\ benefits\ for\ contractors|fandango\-ticket\ benefit\ for\ interns|fandango\-ticket\ benefits\ for\ interns|fandango\-ticket\ benefit\ package|fandango\-ticket\ benefits\ package|fandango\-ticket\ benefit\ scheme|fandango\-ticket\ benefits\ scheme|fandango\-ticket\ benefit\ policy|fandango\-ticket\ benefits\ policy|fandango\-ticket\ benefit\ perk|fandango\-ticket\ benefits\ perk|fandango\-ticket\ benefit\ options|fandango\-ticket\ benefits\ options|fandango\ ticket\ benefit\ \$3500|fandango\ ticket\ benefits\ \$3500|fandango\ ticket\ benefit\ worth\ \$3500|fandango\ ticket\ benefits\ worth\ \$3500|fandango\ ticket\ benefit\ up\ to\ \$3500|fandango\ ticket\ benefits\ up\ to\ \$3500|fandango\ ticket\ benefit\ \$625|fandango\ ticket\ benefits\ \$625|fandango\ ticket\ benefit\ \$675|fandango\ ticket\ benefits\ \$675|fandango\ ticket\ benefit\ for\ stepparents|fandango\ ticket\ benefits\ for\ stepparents|fandango\ ticket\ benefit\ for\ stepmothers|fandango\ ticket\ benefits\ for\ stepmothers|fandango\ ticket\ benefit\ for\ stepfathers|fandango\ ticket\ benefits\ for\ stepfathers|fandango\ ticket\ benefit\ for\ godparents|fandango\ ticket\ benefits\ for\ godparents|fandango\ ticket\ benefit\ for\ godmothers|fandango\ ticket\ benefits\ for\ godmothers|fandango\ ticket\ benefit\ for\ godfathers|fandango\ ticket\ benefits\ for\ godfathers|fandango\ ticket\ benefit\ for\ boyfriends|fandango\ ticket\ benefits\ for\ boyfriends|fandango\ ticket\ benefit\ for\ girlfriends|fandango\ ticket\ benefits\ for\ girlfriends|fandango\ ticket\ benefit\ marketplace|fandango\ ticket\ benefits\ marketplace|fandango\ ticket\ benefit\ store|fandango\ ticket\ benefits\ store|fandango\ ticket\ benefit\ shop|fandango\ ticket\ benefits\ shop|fandango\ ticket\ benefit\ catalog|fandango\ ticket\ benefits\ catalog|fandango\ ticket\ benefit\ catalogue|fandango\ ticket\ benefits\ catalogue|fandango\ ticket\ benefit\ directory|fandango\ ticket\ benefits\ directory|fandango\ ticket\ benefit\ guide|fandango\ ticket\ benefits\ guide|fandango\ ticket\ benefit\ handbook|fandango\ ticket\ benefits\ handbook|fandango\ ticket\ benefit\ every\ other\ month|fandango\ ticket\ benefits\ every\ other\ month|fandango\ ticket\ benefit\ every\ other\ year|fandango\ ticket\ benefits\ every\ other\ year|fandango\ ticket\ benefit\ every\ other\ week|fandango\ ticket\ benefits\ every\ other\ week|fandango\ ticket\ benefit\ twice\ weekly|fandango\ ticket\ benefits\ twice\ weekly|fandango\ ticket\ benefit\ twice\ monthly|fandango\ ticket\ benefits\ twice\ monthly|fandango\ ticket\ benefit\ twice\ yearly|fandango\ ticket\ benefits\ twice\ yearly|fandango\ ticket\ benefit\ once\ weekly|fandango\ ticket\ benefits\ once\ weekly|fandango\ ticket\ benefits\.\.\.|"fandango\ ticket\ benefit"|"fandango\ ticket\ benefits"|'fandango\ ticket\ benefit'|'fandango\ ticket\ benefits'|“fandango\ ticket\ benefit”|“fandango\ ticket\ benefits”|‘fandango\ ticket\ benefit’|‘fandango\ ticket\ benefits’|\[fandango\ ticket\ benefit\]|\[fandango\ ticket\ benefits\]|\{fandango\ ticket\ benefit\}|\{fandango\ ticket\ benefits\}|«fandango\ ticket\ benefit»|«fandango\ ticket\ benefits»|\(fandango\ ticket\ benefit|\(fandango\ ticket\ benefits|\[fandango\ ticket\ benefit|\[fandango\ ticket\ benefits|fandango​\ ticket\ benefit|fandango​\ ticket\ benefits|fandango\ ticket\ bene​fit|fandango\ ticket\ bene​fits|fandango‌\ ticket\ benefit|fandango‌\ ticket\ benefits|fandango\ ticket\ bene‌fit|fandango\ ticket\ bene‌fits|fandango‍\ ticket\ benefit|fandango‍\ ticket\ benefits|fandango\ ticket\ bene‍fit|fandango\ ticket\ bene‍fits|fandango­\ ticket\ benefit|fandango­\ ticket\ benefits|fandango\ ticket\ bene­fit|fandango\ ticket\ bene­fits|fandango⁠\ ticket\ benefit|fandango⁠\ ticket\ benefits|fandango\ ticket\ bene⁠fit|fandango\ ticket\ bene⁠fits|fandango﻿\ ticket\ benefit|fandango﻿\ ticket\ benefits|fandango\ ticket\ bene﻿fit|fandango\ ticket\ bene﻿fits|fandango\ ticket\ benefit\ \&\ perks|fandango\ ticket\ benefits\ \&\ perks|fandango\ ticket\ benefit\ \+\ perks|fandango\ ticket\ benefits\ \+\ perks|fandango\ ticket\ benefit\ \&\ benefits|fandango\ ticket\ benefits\ \&\ benefits|fandango\ ticket\ benefit\ \+\ benefits|fandango\ ticket\ benefits\ \+\ benefits|fandango\ ticket\ benefit\ \&\ extras|fandango\ ticket\ benefits\ \&\ extras|fandango\ ticket\ benefit\ \+\ extras|fandango\ ticket\ benefits\ \+\ extras|plus\ fandango\ ticket\ benefit|plus\ fandango\ ticket\ benefits|plus\ fandango\ ticket\ benefit\ program|plus\ fandango\ ticket\ benefits\ program|also\ fandango\ ticket\ benefit|also\ fandango\ ticket\ benefits|also\ fandango\ ticket\ benefit\ program|also\ fandango\ ticket\ benefits\ program|our\ fandango\ ticket\ benefit\ scheme|our\ fandango\ ticket\ benefits\ scheme|our\ fandango\ ticket\ benefit\ perk|our\ fandango\ ticket\ benefits\ perk|your\ fandango\ ticket\ benefits\ program|your\ fandango\ ticket\ benefits\ plan|your\ fandango\ ticket\ benefit\ package|your\ fandango\ ticket\ benefits\ package|your\ fandango\ ticket\ benefit\ scheme|your\ fandango\ ticket\ benefits\ scheme|your\ fandango\ ticket\ benefit\ perk|your\ fandango\ ticket\ benefits\ perk|the\ fandango\ ticket\ benefits\ program|the\ fandango\ ticket\ benefits\ scheme|the\ fandango\ ticket\ benefits\ perk|a\ fandango\ ticket\ benefits\ scheme|a\ fandango\ ticket\ benefits\ perk|free\ fandango\ ticket\ benefit\ package|free\ fandango\ ticket\ benefits\ package|free\ fandango\ ticket\ benefit\ scheme|free\ fandango\ ticket\ benefits\ scheme|free\ fandango\ ticket\ benefit\ perk|free\ fandango\ ticket\ benefits\ perk|staff\ fandango\ ticket\ benefits\ program|staff\ fandango\ ticket\ benefit\ plan|staff\ fandango\ ticket\ benefits\ plan|staff\ fandango\ ticket\ benefit\ package|staff\ fandango\ ticket\ benefits\ package|staff\ fandango\ ticket\ benefit\ scheme|staff\ fandango\ ticket\ benefits\ scheme|staff\ fandango\ ticket\ benefit\ perk|staff\ fandango\ ticket\ benefits\ perk|employee\ fandango\ ticket\ benefits\ plan|employee\ fandango\ ticket\ benefit\ package|employee\ fandango\ ticket\ benefits\ package|employee\ fandango\ ticket\ benefit\ scheme|employee\ fandango\ ticket\ benefits\ scheme|employee\ fandango\ ticket\ benefit\ perk|employee\ fandango\ ticket\ benefits\ perk|monthly\ fandango\ ticket\ benefit\ scheme|monthly\ fandango\ ticket\ benefits\ scheme|monthly\ fandango\ ticket\ benefit\ perk|monthly\ fandango\ ticket\ benefits\ perk|annual\ fandango\ ticket\ benefits\ program|annual\ fandango\ ticket\ benefits\ plan|annual\ fandango\ ticket\ benefits\ package|annual\ fandango\ ticket\ benefit\ scheme|annual\ fandango\ ticket\ benefits\ scheme|annual\ fandango\ ticket\ benefit\ perk|annual\ fandango\ ticket\ benefits\ perk|generous\ fandango\ ticket\ benefits\ plan|generous\ fandango\ ticket\ benefits\ package|generous\ fandango\ ticket\ benefit\ scheme|generous\ fandango\ ticket\ benefits\ scheme|generous\ fandango\ ticket\ benefit\ perk|generous\ fandango\ ticket\ benefits\ perk|paid\ fandango\ ticket\ benefit\ program|paid\ fandango\ ticket\ benefits\ program|paid\ fandango\ ticket\ benefit\ plan|paid\ fandango\ ticket\ benefits\ plan|paid\ fandango\ ticket\ benefit\ package|paid\ fandango\ ticket\ benefits\ package|paid\ fandango\ ticket\ benefit\ scheme|paid\ fandango\ ticket\ benefits\ scheme|paid\ fandango\ ticket\ benefit\ perk|paid\ fandango\ ticket\ benefits\ perk|includes\ fandango\ ticket\ benefits\ program|includes\ fandango\ ticket\ benefit\ plan|includes\ fandango\ ticket\ benefits\ plan|includes\ fandango\ ticket\ benefit\ package|includes\ fandango\ ticket\ benefits\ package|includes\ fandango\ ticket\ benefit\ scheme|includes\ fandango\ ticket\ benefits\ scheme|includes\ fandango\ ticket\ benefit\ perk|includes\ fandango\ ticket\ benefits\ perk|with\ fandango\ ticket\ benefit\ program|with\ fandango\ ticket\ benefits\ program|with\ fandango\ ticket\ benefit\ plan|with\ fandango\ ticket\ benefits\ plan|with\ fandango\ ticket\ benefit\ package|with\ fandango\ ticket\ benefits\ package|with\ fandango\ ticket\ benefit\ scheme|with\ fandango\ ticket\ benefits\ scheme|with\ fandango\ ticket\ benefit\ perk|with\ fandango\ ticket\ benefits\ perk|fandango\ ticket\ benefit\ for\ fiances|fandango\ ticket\ benefits\ for\ fiances|fandango\ ticket\ benefit\ for\ fiancees|fandango\ ticket\ benefits\ for\ fiancees|fandango\ ticket\ benefit\ for\ roommates|fandango\ ticket\ benefits\ for\ roommates|fandango\ ticket\ benefit\ for\ housemates|fandango\ ticket\ benefits\ for\ housemates|fandango\ ticket\ benefit\ for\ neighbors|fandango\ ticket\ benefits\ for\ neighbors|fandango\ ticket\ benefit\ for\ neighbours|fandango\ ticket\ benefits\ for\ neighbours|fandango\ ticket\ benefit\ for\ guests|fandango\ ticket\ benefits\ for\ guests|fandango\ ticket\ benefit\ for\ visitors|fandango\ ticket\ benefits\ for\ visitors|fandango\ ticket\ benefit\ lounge|fandango\ ticket\ benefits\ lounge|fandango\ ticket\ benefit\ room|fandango\ ticket\ benefits\ room|fandango\ ticket\ benefit\ space|fandango\ ticket\ benefits\ space|fandango\ ticket\ benefit\ area|fandango\ ticket\ benefits\ area|fandango\ ticket\ benefit\ zone|fandango\ ticket\ benefits\ zone|fandango\ ticket\ benefit\ corner|fandango\ ticket\ benefits\ corner|fandango\ ticket\ benefit\ hub|fandango\ ticket\ benefits\ hub|fandango\ ticket\ benefit\ club|fandango\ ticket\ benefits\ club|fandango\ ticket\ benefit\ \$4000|fandango\ ticket\ benefits\ \$4000|fandango\ ticket\ benefit\ worth\ \$4000|fandango\ ticket\ benefits\ worth\ \$4000|fandango\ ticket\ benefit\ up\ to\ \$4000|fandango\ ticket\ benefits\ up\ to\ \$4000|fandango\ ticket\ benefit\ \$725|fandango\ ticket\ benefits\ \$725|fandango\ ticket\ benefit\ \$775|fandango\ ticket\ benefits\ \$775|fandango\ ticket\ benefit\ every\ fortnight|fandango\ ticket\ benefits\ every\ fortnight|fandango\ ticket\ benefit\ fortnightly|fandango\ ticket\ benefits\ fortnightly|fandango\ ticket\ benefit\ biweekly|fandango\ ticket\ benefits\ biweekly|fandango\ ticket\ benefit\ every\ two\ weeks|fandango\ ticket\ benefits\ every\ two\ weeks|fandango\ ticket\ benefit\ every\ two\ months|fandango\ ticket\ benefits\ every\ two\ months|fandango\ ticket\ benefit\~|fandango\ ticket\ benefits\~|fandango\ ticket\ benefit\*|fandango\ ticket\ benefits\*|fandango\ ticket\ benefit\ for\ landlords|fandango\ ticket\ benefits\ for\ landlords|fandango\ ticket\ benefit\ for\ landladies|fandango\ ticket\ benefits\ for\ landladies|fandango\ ticket\ benefit\ for\ tenants|fandango\ ticket\ benefits\ for\ tenants|fandango\ ticket\ benefit\ for\ renters|fandango\ ticket\ benefits\ for\ renters|fandango\ ticket\ benefit\ for\ homeowners|fandango\ ticket\ benefits\ for\ homeowners|fandango\ ticket\ benefit\ for\ residents|fandango\ ticket\ benefits\ for\ residents|fandango\ ticket\ benefit\ for\ occupants|fandango\ ticket\ benefits\ for\ occupants|fandango\ ticket\ benefit\ for\ dwellers|fandango\ ticket\ benefits\ for\ dwellers|fandango\ ticket\ benefit\ for\ lodgers|fandango\ ticket\ benefits\ for\ lodgers|fandango\ ticket\ benefit\ for\ boarders|fandango\ ticket\ benefits\ for\ boarders|fandango\ ticket\ benefit\ arena|fandango\ ticket\ benefits\ arena|fandango\ ticket\ benefit\ stadium|fandango\ ticket\ benefits\ stadium|fandango\ ticket\ benefit\ venue|fandango\ ticket\ benefits\ venue|fandango\ ticket\ benefit\ campus|fandango\ ticket\ benefits\ campus|fandango\ ticket\ benefit\ facility|fandango\ ticket\ benefits\ facility|fandango\ ticket\ benefit\ complex|fandango\ ticket\ benefits\ complex|fandango\ ticket\ benefit\ pavilion|fandango\ ticket\ benefits\ pavilion|fandango\ ticket\ benefit\ terrace|fandango\ ticket\ benefits\ terrace|fandango\ ticket\ benefit\ balcony|fandango\ ticket\ benefits\ balcony|fandango\ ticket\ benefit\ deck|fandango\ ticket\ benefits\ deck|fandango\ ticket\ benefit\ patio|fandango\ ticket\ benefits\ patio|fandango\ ticket\ benefit\ \$4500|fandango\ ticket\ benefits\ \$4500|fandango\ ticket\ benefit\ worth\ \$4500|fandango\ ticket\ benefits\ worth\ \$4500|fandango\ ticket\ benefit\ up\ to\ \$4500|fandango\ ticket\ benefits\ up\ to\ \$4500|fandango\ ticket\ benefit\ \$825|fandango\ ticket\ benefits\ \$825|fandango\ ticket\ benefit\ \$875|fandango\ ticket\ benefits\ \$875|fandango\ ticket\ benefit\ each\ quarter|fandango\ ticket\ benefits\ each\ quarter|fandango\ ticket\ benefit\ per\ quarter|fandango\ ticket\ benefits\ per\ quarter|fandango\ ticket\ benefit\ every\ semester|fandango\ ticket\ benefits\ every\ semester|fandango\ ticket\ benefit\ each\ semester|fandango\ ticket\ benefits\ each\ semester|fandango\ ticket\ benefit\ per\ semester|fandango\ ticket\ benefits\ per\ semester|fandango\ ticket\ benefit\ every\ trimester|fandango\ ticket\ benefits\ every\ trimester|fandango\ ticket\ benefit\^|fandango\ ticket\ benefits\^|fandango\ ticket\ benefit\#|fandango\ ticket\ benefits\#|fandango\ ticket\ benefit@|fandango\ ticket\ benefits@|•fandango\ ticket\ benefit|•fandango\ ticket\ benefits|\*\ fandango\ ticket\ benefit|\*\ fandango\ ticket\ benefits|>\ fandango\ ticket\ benefit|>\ fandango\ ticket\ benefits|—\ fandango\ ticket\ benefit|—\ fandango\ ticket\ benefits|–\ fandango\ ticket\ benefit|–\ fandango\ ticket\ benefits|enjoy\ fandango\ ticket\ benefit|enjoy\ fandango\ ticket\ benefits|enjoy\ fandango\ ticket\ benefit\ program|enjoy\ fandango\ ticket\ benefits\ program|get\ fandango\ ticket\ benefit|get\ fandango\ ticket\ benefits|get\ fandango\ ticket\ benefit\ program|get\ fandango\ ticket\ benefits\ program|receive\ fandango\ ticket\ benefit|receive\ fandango\ ticket\ benefits|receive\ fandango\ ticket\ benefit\ program|receive\ fandango\ ticket\ benefits\ program|offering\ fandango\ ticket\ benefit|offering\ fandango\ ticket\ benefits|offering\ fandango\ ticket\ benefit\ program|offering\ fandango\ ticket\ benefits\ program|providing\ fandango\ ticket\ benefit|providing\ fandango\ ticket\ benefits|providing\ fandango\ ticket\ benefit\ program|providing\ fandango\ ticket\ benefits\ program|featuring\ fandango\ ticket\ benefit|featuring\ fandango\ ticket\ benefits|featuring\ fandango\ ticket\ benefit\ program|featuring\ fandango\ ticket\ benefits\ program|fandango\ ticket\ benefit\ \&\ rewards|fandango\ ticket\ benefits\ \&\ rewards|fandango\ ticket\ benefit\ \+\ rewards|fandango\ ticket\ benefits\ \+\ rewards|fandango\ ticket\ benefit\ \&\ savings|fandango\ ticket\ benefits\ \&\ savings|fandango\ ticket\ benefit\ \+\ savings|fandango\ ticket\ benefits\ \+\ savings|fandango\ ticket\ benefit\ \&\ discounts|fandango\ ticket\ benefits\ \&\ discounts|fandango\ ticket\ benefit\ \+\ discounts|fandango\ ticket\ benefits\ \+\ discounts|‹fandango\ ticket\ benefit›|‹fandango\ ticket\ benefits›|„fandango\ ticket\ benefit“|„fandango\ ticket\ benefits“|〈fandango\ ticket\ benefit〉|〈fandango\ ticket\ benefits〉|​fandango\ ticket\ benefit|​fandango\ ticket\ benefits|fandango\ ticket\ benefit​|fandango\ ticket\ benefits​|⁠fandango\ ticket\ benefit|⁠fandango\ ticket\ benefits|fandango\ ticket\ benefit⁠|fandango\ ticket\ benefits⁠|﻿fandango\ ticket\ benefit|﻿fandango\ ticket\ benefits|fandango\ ticket\ benefit﻿|fandango\ ticket\ benefits﻿|great\ fandango\ ticket\ benefit|great\ fandango\ ticket\ benefits|great\ fandango\ ticket\ benefit\ program|discounted\ fandango\ ticket\ benefit|discounted\ fandango\ ticket\ benefits|discounted\ fandango\ ticket\ benefit\ program|employer\-paid\ fandango\ ticket\ benefit|employer\-paid\ fandango\ ticket\ benefits|employer\-paid\ fandango\ ticket\ benefit\ program|company\-paid\ fandango\ ticket\ benefit|company\-paid\ fandango\ ticket\ benefits|company\-paid\ fandango\ ticket\ benefit\ program|exclusive\ fandango\ ticket\ benefit|exclusive\ fandango\ ticket\ benefits|exclusive\ fandango\ ticket\ benefit\ program|premium\ fandango\ ticket\ benefit|premium\ fandango\ ticket\ benefits|premium\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ after\ probation|fandango\ ticket\ benefits\ after\ probation|fandango\ ticket\ benefit\ for\ part\-time\ employees|fandango\ ticket\ benefits\ for\ part\-time\ employees|fandango\ ticket\ benefit\ for\ full\-time\ employees|fandango\ ticket\ benefits\ for\ full\-time\ employees|fandango\ ticket\ benefit\?\?|fandango\ ticket\ benefits\?\?|fandango\ ticket\ benefits!\?|fandango\ ticket\ benefit\ for\ customers|fandango\ ticket\ benefits\ for\ customers|fandango\ ticket\ benefit\ for\ clients|fandango\ ticket\ benefits\ for\ clients|fandango\ ticket\ benefits\ for\ members|fandango\ ticket\ benefit\ for\ subscribers|fandango\ ticket\ benefits\ for\ subscribers|fandango\ ticket\ benefit\ for\ patrons|fandango\ ticket\ benefits\ for\ patrons|fandango\ ticket\ benefit\ for\ shoppers|fandango\ ticket\ benefits\ for\ shoppers|fandango\ ticket\ benefit\ for\ buyers|fandango\ ticket\ benefits\ for\ buyers|fandango\ ticket\ benefit\ for\ users|fandango\ ticket\ benefits\ for\ users|fandango\ ticket\ benefit\ studio|fandango\ ticket\ benefits\ studio|fandango\ ticket\ benefit\ gymnasium|fandango\ ticket\ benefits\ gymnasium|fandango\ ticket\ benefit\ courtyard|fandango\ ticket\ benefits\ courtyard|fandango\ ticket\ benefit\ garden|fandango\ ticket\ benefits\ garden|fandango\ ticket\ benefit\ rooftop|fandango\ ticket\ benefits\ rooftop|fandango\ ticket\ benefit\ clubhouse|fandango\ ticket\ benefits\ clubhouse|fandango\ ticket\ benefit\ lodge|fandango\ ticket\ benefits\ lodge|fandango\ ticket\ benefit\ resort|fandango\ ticket\ benefits\ resort|fandango\ ticket\ benefit\ \$5000|fandango\ ticket\ benefits\ \$5000|fandango\ ticket\ benefit\ worth\ \$5000|fandango\ ticket\ benefits\ worth\ \$5000|fandango\ ticket\ benefit\ up\ to\ \$5000|fandango\ ticket\ benefits\ up\ to\ \$5000|fandango\ ticket\ benefit\ \$925|fandango\ ticket\ benefits\ \$925|fandango\ ticket\ benefit\ \$975|fandango\ ticket\ benefits\ \$975|fandango\ ticket\ benefit\ per\ annum|fandango\ ticket\ benefits\ per\ annum|fandango\ ticket\ benefit\ each\ trimester|fandango\ ticket\ benefits\ each\ trimester|fandango\ ticket\ benefit\ per\ trimester|fandango\ ticket\ benefits\ per\ trimester|fandango\ ticket\ benefit\ every\ academic\ year|fandango\ ticket\ benefits\ every\ academic\ year|fandango\ ticket\ benefit\ each\ academic\ year|fandango\ ticket\ benefits\ each\ academic\ year|claim\ fandango\ ticket\ benefit|claim\ fandango\ ticket\ benefits|redeem\ fandango\ ticket\ benefit|redeem\ fandango\ ticket\ benefits|unlock\ fandango\ ticket\ benefit|unlock\ fandango\ ticket\ benefits|access\ fandango\ ticket\ benefit|access\ fandango\ ticket\ benefits|explore\ fandango\ ticket\ benefit|explore\ fandango\ ticket\ benefits|discover\ fandango\ ticket\ benefit|discover\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ \&\ bonuses|fandango\ ticket\ benefits\ \&\ bonuses|fandango\ ticket\ benefit\ \+\ bonuses|fandango\ ticket\ benefits\ \+\ bonuses|fandango\ ticket\ benefit\ \&\ offers|fandango\ ticket\ benefits\ \&\ offers|fandango\ ticket\ benefit\ \+\ offers|fandango\ ticket\ benefits\ \+\ offers|fandango\ ticket\ benefit\ \&\ deals|fandango\ ticket\ benefits\ \&\ deals|fandango\ ticket\ benefit\ \+\ deals|fandango\ ticket\ benefits\ \+\ deals|《fandango\ ticket\ benefit》|《fandango\ ticket\ benefits》|「fandango\ ticket\ benefit」|「fandango\ ticket\ benefits」|【fandango\ ticket\ benefit】|【fandango\ ticket\ benefits】|fandango\ ticket\ benefit%|fandango\ ticket\ benefits%|amazing\ fandango\ ticket\ benefit|amazing\ fandango\ ticket\ benefits|amazing\ fandango\ ticket\ benefit\ program|wonderful\ fandango\ ticket\ benefit|wonderful\ fandango\ ticket\ benefits|wonderful\ fandango\ ticket\ benefit\ program|outstanding\ fandango\ ticket\ benefit|outstanding\ fandango\ ticket\ benefits|outstanding\ fandango\ ticket\ benefit\ program|exceptional\ fandango\ ticket\ benefit|exceptional\ fandango\ ticket\ benefits|exceptional\ fandango\ ticket\ benefit\ program|special\ fandango\ ticket\ benefit|special\ fandango\ ticket\ benefits|special\ fandango\ ticket\ benefit\ program|unique\ fandango\ ticket\ benefit|unique\ fandango\ ticket\ benefits|unique\ fandango\ ticket\ benefit\ program|\$200\ fandango\ ticket\ benefit|\$200\ fandango\ ticket\ benefits|\$500\ fandango\ ticket\ benefit|\$500\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ up\ to\ \$500|fandango\ ticket\ benefits\ up\ to\ \$500|fandango\ ticket\ benefit\ on\ fridays|fandango\ ticket\ benefits\ on\ fridays|fandango\ ticket\ benefit\ on\ weekends|fandango\ ticket\ benefits\ on\ weekends|fandango\ ticket\ benefit\ every\ friday|fandango\ ticket\ benefit\ each\ friday|fandango\ ticket\ benefit\ for\ athletes|fandango\ ticket\ benefits\ for\ athletes|fandango\ ticket\ benefit\ for\ players|fandango\ ticket\ benefits\ for\ players|fandango\ ticket\ benefit\ for\ coaches|fandango\ ticket\ benefits\ for\ coaches|fandango\ ticket\ benefit\ for\ referees|fandango\ ticket\ benefits\ for\ referees|fandango\ ticket\ benefit\ for\ spectators|fandango\ ticket\ benefits\ for\ spectators|fandango\ ticket\ benefit\ for\ fans|fandango\ ticket\ benefits\ for\ fans|fandango\ ticket\ benefit\ for\ supporters|fandango\ ticket\ benefits\ for\ supporters|fandango\ ticket\ benefit\ field|fandango\ ticket\ benefits\ field|fandango\ ticket\ benefit\ court|fandango\ ticket\ benefits\ court|fandango\ ticket\ benefit\ pitch|fandango\ ticket\ benefits\ pitch|fandango\ ticket\ benefit\ rink|fandango\ ticket\ benefits\ rink|fandango\ ticket\ benefit\ pool|fandango\ ticket\ benefits\ pool|fandango\ ticket\ benefit\ track|fandango\ ticket\ benefits\ track|fandango\ ticket\ benefit\ trail|fandango\ ticket\ benefits\ trail|fandango\ ticket\ benefit\ beach|fandango\ ticket\ benefits\ beach|fandango\ ticket\ benefit\ \$5500|fandango\ ticket\ benefits\ \$5500|fandango\ ticket\ benefit\ worth\ \$5500|fandango\ ticket\ benefits\ worth\ \$5500|fandango\ ticket\ benefit\ up\ to\ \$5500|fandango\ ticket\ benefits\ up\ to\ \$5500|fandango\ ticket\ benefit\ \$1025|fandango\ ticket\ benefits\ \$1025|fandango\ ticket\ benefit\ \$1075|fandango\ ticket\ benefits\ \$1075|fandango\ ticket\ benefit\ each\ season|fandango\ ticket\ benefits\ each\ season|fandango\ ticket\ benefit\ per\ season|fandango\ ticket\ benefits\ per\ season|fandango\ ticket\ benefit\ every\ term|fandango\ ticket\ benefits\ every\ term|fandango\ ticket\ benefit\ each\ term|fandango\ ticket\ benefits\ each\ term|fandango\ ticket\ benefit\ per\ term|fandango\ ticket\ benefits\ per\ term|join\ fandango\ ticket\ benefit|join\ fandango\ ticket\ benefits|try\ fandango\ ticket\ benefit|try\ fandango\ ticket\ benefits|book\ fandango\ ticket\ benefit|book\ fandango\ ticket\ benefits|reserve\ fandango\ ticket\ benefit|reserve\ fandango\ ticket\ benefits|schedule\ fandango\ ticket\ benefit|schedule\ fandango\ ticket\ benefits|attend\ fandango\ ticket\ benefit|attend\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ \&\ prizes|fandango\ ticket\ benefits\ \&\ prizes|fandango\ ticket\ benefit\ \+\ prizes|fandango\ ticket\ benefits\ \+\ prizes|fandango\ ticket\ benefit\ \&\ gifts|fandango\ ticket\ benefits\ \&\ gifts|fandango\ ticket\ benefit\ \+\ gifts|fandango\ ticket\ benefits\ \+\ gifts|fandango\ ticket\ benefit\ \&\ treats|fandango\ ticket\ benefits\ \&\ treats|fandango\ ticket\ benefit\ \+\ treats|fandango\ ticket\ benefits\ \+\ treats|〔fandango\ ticket\ benefit〕|〔fandango\ ticket\ benefits〕|『fandango\ ticket\ benefit』|『fandango\ ticket\ benefits』|fandango\ ticket\ benefit_|fandango\ ticket\ benefits_|fandango\ ticket\ benefit>|fandango\ ticket\ benefits>|our\ weekly\ fandango\ ticket\ benefit|our\ weekly\ fandango\ ticket\ benefits|our\ monthly\ fandango\ ticket\ benefit|our\ monthly\ fandango\ ticket\ benefits|fandango\ ticket\ benefits\ of\ \$75|weekly\ fandango\ ticket\ benefits\ package|fandango\ ticket\ benefit\ for\ casual\ staff|fandango\ ticket\ benefits\ for\ casual\ staff|fandango\ ticket\ benefit\ for\ agency\ staff|fandango\ ticket\ benefits\ for\ agency\ staff|fandango\ ticket\ benefit\ for\ associates|fandango\ ticket\ benefits\ for\ associates|fandango\ ticket\ benefit\ for\ consultants|fandango\ ticket\ benefits\ for\ consultants|fandango\ ticket\ benefit\ for\ bar\ staff|fandango\ ticket\ benefits\ for\ bar\ staff|fandango\ ticket\ benefit\ for\ leadership|fandango\ ticket\ benefits\ for\ leadership|fandango\ ticket\ benefit\ for\ supervisors|fandango\ ticket\ benefits\ for\ supervisors|fandango\ ticket\ benefit\ of\ 200\ dollars|fandango\ ticket\ benefits\ of\ 200\ dollars|fandango\ ticket\ benefit\ for\ employees\ only|fandango\ ticket\ benefits\ for\ employees\ only|fandango\ ticket\ benefit\ up\ to\ \$50|fandango\ ticket\ benefits\ up\ to\ \$50|fandango\ ticket\ benefit\ \$50|fandango\ ticket\ benefits\ \$50|fandango\ ticket\ benefit\ \-\ free|fandango\ ticket\ benefits\ \-\ free|fandango\ ticket\ benefit\ starting\ now|fandango\ ticket\ benefits\ starting\ now|unlimited\ fandango\ ticket\ benefit|unlimited\ fandango\ ticket\ benefits|unlimited\ fandango\ ticket\ benefit\ program|full\ fandango\ ticket\ benefit|full\ fandango\ ticket\ benefits|full\ fandango\ ticket\ benefit\ program|comprehensive\ fandango\ ticket\ benefit|comprehensive\ fandango\ ticket\ benefits|comprehensive\ fandango\ ticket\ benefit\ program|onsite\ fandango\ ticket\ benefit|onsite\ fandango\ ticket\ benefits|onsite\ fandango\ ticket\ benefit\ program|on\-site\ fandango\ ticket\ benefit|on\-site\ fandango\ ticket\ benefits|on\-site\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ programme|fandango\ ticket\ benefits\ programme|fandango\ ticket\ benefit\ programmes|fandango\ ticket\ benefit\ \(annual\)|fandango\ ticket\ benefits\ \(annual\)|fandango\ ticket\ benefit\ covered|fandango\ ticket\ benefits\ covered|fandango\ ticket\ benefit\ upon\ joining|fandango\ ticket\ benefits\ upon\ joining|fandango\ ticket\ benefit\ on\ joining|fandango\ ticket\ benefit\ when\ you\ join|fandango\ ticket\ benefit\ program:|fandango\ ticket\ benefit\ program\?|fandango\ ticket\ benefits\ program:|\*\*fandango\ ticket\ benefit\ program\*\*|\*fandango\ ticket\ benefit\ program\*|fandango\ ticket\ benefit\ deals|fandango\ ticket\ benefit\ offers|fandango\ ticket\ benefits\ deals|fandango\ ticket\ benefits\ offers|fandango\ ticket\ benefit\ included\?|fandango\ ticket\ benefits\ included\?|fandango\ ticket\ benefit\ guaranteed|fandango\ ticket\ benefits\ guaranteed|fandango\ ticket\ benefit\ on\ us|fandango\ ticket\ benefits\ on\ us|fandango\ ticket\ benefit\ too|fandango\ ticket\ benefits\ too|fandango\ ticket\ benefit\ in\ pay|fandango\ ticket\ benefits\ in\ pay|fandango\ ticket\ benefit\ \(level\ 2\)|fandango\ ticket\ benefits\ \(level\ 2\)|fandango\ ticket\ benefit\ level\ 2|fandango\ ticket\ benefits\ level\ 2|fandango\ ticket\ benefit\ \(level\ 3\)|fandango\ ticket\ benefit\ level\ 3|fandango\ ticket\ benefit\ \(optional\)|fandango\ ticket\ benefits\ \(optional\)|fandango\ ticket\ benefit\ \(voluntary\)|fandango\ ticket\ benefits\ \(voluntary\)|fandango\ ticket\ benefit\ \(elective\)|fandango\ ticket\ benefits\ \(elective\)|fandango\ ticket\ benefit\ \(extra\)|fandango\ ticket\ benefits\ \(extra\)|fandango\ ticket\ benefit\ \(bonus\)|fandango\ ticket\ benefits\ \(bonus\)|fandango\ ticket\ benefit\ \(additional\)|fandango\ ticket\ benefits\ \(additional\)|fandango\ ticket\ benefit\ \(available\)|fandango\ ticket\ benefits\ \(available\)|fandango\ ticket\ benefit\ \(offered\)|fandango\ ticket\ benefits\ \(offered\)|fandango\ ticket\ benefit\ \(provided\)|fandango\ ticket\ benefits\ \(provided\)|fandango\ ticket\ benefit\ \(complimentary\)|fandango\ ticket\ benefits\ \(complimentary\)|fandango\ ticket\ benefit\ \(free\ of\ charge\)|fandango\ ticket\ benefits\ \(free\ of\ charge\)|fandango\ ticket\ benefit\ \(at\ no\ cost\)|fandango\ ticket\ benefits\ \(at\ no\ cost\)|fandango\ ticket\ benefit\ \(where\ applicable\)|fandango\ ticket\ benefits\ \(where\ applicable\)|fandango\ ticket\ benefit\ \(subject\ to\ availability\)|fandango\ ticket\ benefits\ \(subject\ to\ availability\)|fandango\ ticket\ benefit\ \(terms\ apply\)|fandango\ ticket\ benefits\ \(terms\ apply\)|fandango\ ticket\ benefit\ optional|fandango\ ticket\ benefits\ optional|optional\ fandango\ ticket\ benefit|optional\ fandango\ ticket\ benefits|fandango\ ticket\ optional\ benefit|fandango\ ticket\ optional\ benefits|fandango\ ticket\ benefit\ as\ an\ extra|fandango\ ticket\ benefits\ as\ an\ extra|fandango\ ticket\ benefit\ as\ a\ bonus|fandango\ ticket\ benefits\ as\ a\ bonus|fandango\ ticket\ benefit\ where\ applicable|fandango\ ticket\ benefits\ where\ applicable|fandango\ ticket\ benefit\ subject\ to\ availability|fandango\ ticket\ benefits\ subject\ to\ availability|fandango\ ticket\ benefit\ terms\ apply|fandango\ ticket\ benefits\ terms\ apply|fandango\ ticket\ benefit\ at\ no\ extra\ cost|fandango\ ticket\ benefits\ at\ no\ extra\ cost|fandango\ ticket\ benefit\ free\ of\ charge|fandango\ ticket\ benefits\ free\ of\ charge|fandango\ ticket\ benefit\ at\ no\ charge|fandango\ ticket\ benefits\ at\ no\ charge|fandango\ ticket\ benefit\ as\ part\ of\ compensation|fandango\ ticket\ benefits\ as\ part\ of\ compensation|fandango\ ticket\ benefit\ available\ now|fandango\ ticket\ benefits\ available\ now|fandango\ ticket\ benefit\ to\ employees|fandango\ ticket\ benefits\ to\ employees|fandango\ ticket\ benefit\ offering|fandango\ ticket\ benefits\ offering|fandango\ ticket\ benefit\ as\ well|fandango\ ticket\ benefits\ as\ well|fandango\ ticket\ benefit\ daily|fandango\ ticket\ benefits\ daily|fandango\ ticket\ benefit\ at\ work|fandango\ ticket\ benefits\ at\ work|fandango\ ticket\ benefit\ on\ site|fandango\ ticket\ benefits\ on\ site|fandango\ ticket\ benefit\ program\ at\ work|fandango\ ticket\ benefit\ program\ on\ site|fandango\ ticket\ benefit—included|fandango\ ticket\ benefits—included|fandango\ ticket\ benefit\ \&\ program|fandango\ ticket\ benefits\ \&\ program|fandango\ ticket\ benefit\ \(no\ cost\)|fandango\ ticket\ benefits\ \(no\ cost\)|fandango\ ticket\ benefit\ for\ the\ season|fandango\ ticket\ benefits\ for\ the\ season|fandango\ ticket\ benefit\ annual|fandango\ ticket\ benefits\ annual|eligible\ for\ fandango\ ticket\ benefit|eligible\ for\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ eligible|fandango\ ticket\ benefits\ eligible|free\ fandango\ ticket\ benefit\ \(optional\)|free\ fandango\ ticket\ benefits\ \(optional\)|fandango\ ticket\ benefit\ \(perk\)|fandango\ ticket\ benefits\ \(perk\)|fandango\ ticket\ benefit\ \(yearly\)|fandango\ ticket\ benefits\ \(yearly\)|fandango\ ticket\ benefit\ \(seasonal\)|fandango\ ticket\ benefits\ \(seasonal\)|fandango\ ticket\ benefit\ \(unlimited\)|fandango\ ticket\ benefits\ \(unlimited\)|fandango\ ticket\ benefit\ \(for\ all\)|fandango\ ticket\ benefits\ \(for\ all\)|fandango\ ticket\ benefit\ \(season\)|fandango\ ticket\ benefits\ \(season\)|fandango\ ticket\ benefit\ for\ cousin|fandango\ ticket\ benefits\ for\ cousin|fandango\ ticket\ benefit\ for\ son|fandango\ ticket\ benefits\ for\ son|fandango\ ticket\ benefit\ for\ daughter|fandango\ ticket\ benefits\ for\ daughter|fandango\ ticket\ benefit\ for\ brother|fandango\ ticket\ benefits\ for\ brother|fandango\ ticket\ benefit\ for\ sister|fandango\ ticket\ benefits\ for\ sister|fandango\ ticket\ benefit\ for\ husband|fandango\ ticket\ benefits\ for\ husband|fandango\ ticket\ benefit\ for\ wife|fandango\ ticket\ benefits\ for\ wife|fandango\ ticket\ benefit\ for\ niece|fandango\ ticket\ benefits\ for\ niece|fandango\ ticket\ benefit\ for\ nephew|fandango\ ticket\ benefits\ for\ nephew|fandango\ ticket\ benefit\ for\ uncle|fandango\ ticket\ benefits\ for\ uncle|fandango\ ticket\ benefit\ for\ aunt|fandango\ ticket\ benefits\ for\ aunt|fandango\ ticket\ benefit\ for\ grandchild|fandango\ ticket\ benefits\ for\ grandchild|fandango\ ticket\ benefit\ for\ sibling|fandango\ ticket\ benefits\ for\ sibling|fandango\ ticket\ benefit\ for\ parent|fandango\ ticket\ benefits\ for\ parent|fandango\ ticket\ benefit\ for\ mother|fandango\ ticket\ benefits\ for\ mother|fandango\ ticket\ benefit\ for\ father|fandango\ ticket\ benefits\ for\ father|fandango\ ticket\ benefit\ for\ child|fandango\ ticket\ benefits\ for\ child|fandango\ ticket\ benefit\ for\ spouse|fandango\ ticket\ benefits\ for\ spouse|fandango\ ticket\ benefit\ for\ partner|fandango\ ticket\ benefits\ for\ partner|fandango\ ticket\ benefit\ for\ dependent|fandango\ ticket\ benefits\ for\ dependent|fandango\ ticket\ benefit\ for\ retiree|fandango\ ticket\ benefits\ for\ retiree|fandango\ ticket\ benefit\ for\ veteran|fandango\ ticket\ benefits\ for\ veteran|fandango\ ticket\ benefit\ for\ senior|fandango\ ticket\ benefits\ for\ senior|fandango\ ticket\ benefit\ for\ grandparent|fandango\ ticket\ benefits\ for\ grandparent|fandango\ ticket\ benefit\ for\ toddler|fandango\ ticket\ benefits\ for\ toddler|fandango\ ticket\ benefit\ for\ infant|fandango\ ticket\ benefits\ for\ infant|fandango\ ticket\ benefit\ for\ baby|fandango\ ticket\ benefits\ for\ baby|fandango\ ticket\ benefit\ for\ teen|fandango\ ticket\ benefits\ for\ teen|fandango\ ticket\ benefit\ for\ teenager|fandango\ ticket\ benefits\ for\ teenager|fandango\ ticket\ benefit\ for\ adult|fandango\ ticket\ benefits\ for\ adult|fandango\ ticket\ benefit\ for\ woman|fandango\ ticket\ benefits\ for\ woman|fandango\ ticket\ benefit\ for\ man|fandango\ ticket\ benefits\ for\ man|fandango\ ticket\ benefit\ for\ girl|fandango\ ticket\ benefits\ for\ girl|fandango\ ticket\ benefit\ for\ boy|fandango\ ticket\ benefits\ for\ boy|fandango\ ticket\ benefit\ for\ your\ family|fandango\ ticket\ benefits\ for\ your\ family|fandango\ ticket\ benefit\ for\ family|fandango\ ticket\ benefits\ for\ family|fandango\ ticket\ benefit\ for\ your\ friends|fandango\ ticket\ benefits\ for\ your\ friends|fandango\ ticket\ benefit\ program\ included|fandango\ ticket\ benefits\ program\ included|fandango\ ticket\ benefit\ package\ included|fandango\ ticket\ benefits\ package\ included|fandango\ ticket\ benefit\ plan\ included|fandango\ ticket\ benefits\ plan\ included|fandango\ ticket\ benefit\ for\ coworkers|fandango\ ticket\ benefits\ for\ coworkers|fandango\ ticket\ benefit\ for\ co\-workers|fandango\ ticket\ benefits\ for\ co\-workers|fandango\ ticket\ benefit\ for\ coworker|fandango\ ticket\ benefits\ for\ coworker|fandango\ ticket\ benefit\ tomorrow|fandango\ ticket\ benefits\ tomorrow|fandango\ ticket\ benefit\ forever|fandango\ ticket\ benefits\ forever|fandango\ ticket\ benefit\ plus|fandango\ ticket\ benefits\ plus|fandango\ ticket\ benefit\ tonight|fandango\ ticket\ benefits\ tonight|fandango\ ticket\ benefit\ always|fandango\ ticket\ benefits\ always|fandango\ ticket\ benefit\ gym|fandango\ ticket\ benefits\ gym|fandango\ ticket\ benefit\ \(gym\)|fandango\ ticket\ benefits\ \(gym\)|fandango\ ticket\ benefit\ for\ friend|fandango\ ticket\ benefits\ for\ friend|fandango\ ticket\ benefit\ for\ friends|fandango\ ticket\ benefits\ for\ friends|fandango\ ticket\ benefit\ for\ grandma|fandango\ ticket\ benefits\ for\ grandma|fandango\ ticket\ benefit\ for\ grandpa|fandango\ ticket\ benefits\ for\ grandpa|fandango\ ticket\ benefit\ for\ roommate|fandango\ ticket\ benefits\ for\ roommate|fandango\ ticket\ benefit\ for\ boyfriend|fandango\ ticket\ benefits\ for\ boyfriend|fandango\ ticket\ benefit\ for\ girlfriend|fandango\ ticket\ benefits\ for\ girlfriend|fandango\ ticket\ benefit\ of\ \$650|fandango\ ticket\ benefits\ of\ \$650|fandango\ ticket\ benefit\ worth\ \$650|fandango\ ticket\ benefits\ worth\ \$650|fandango\ ticket\ benefit\ up\ to\ \$650|fandango\ ticket\ benefits\ up\ to\ \$650|fandango\ ticket\ benefit\ \$650|fandango\ ticket\ benefits\ \$650|fandango\ ticket\ benefit\ of\ \$750|fandango\ ticket\ benefits\ of\ \$750|fandango\ ticket\ benefit\ worth\ \$750|fandango\ ticket\ benefits\ worth\ \$750|fandango\ ticket\ benefit\ up\ to\ \$750|fandango\ ticket\ benefits\ up\ to\ \$750|fandango\ ticket\ benefit\ \$750|fandango\ ticket\ benefits\ \$750|fandango\ ticket\ benefit\ of\ \$850|fandango\ ticket\ benefits\ of\ \$850|fandango\ ticket\ benefit\ worth\ \$850|fandango\ ticket\ benefits\ worth\ \$850|fandango\ ticket\ benefit\ up\ to\ \$850|fandango\ ticket\ benefits\ up\ to\ \$850|fandango\ ticket\ benefit\ \$850|fandango\ ticket\ benefits\ \$850|fandango\ ticket\ benefit\ \(pool\)|fandango\ ticket\ benefits\ \(pool\)|fandango\ ticket\ benefit\ \(court\)|fandango\ ticket\ benefits\ \(court\)|fandango\ ticket\ benefit\ \(field\)|fandango\ ticket\ benefits\ \(field\)|fandango\ ticket\ benefit\ \(track\)|fandango\ ticket\ benefits\ \(track\)|fandango\ ticket\ benefit\ \(rink\)|fandango\ ticket\ benefits\ \(rink\)|fandango\ ticket\ benefit\ \(studio\)|fandango\ ticket\ benefits\ \(studio\)|fandango\ ticket\ benefit"|fandango\ ticket\ benefits"|fandango\ ticket\ benefit'|fandango\ ticket\ benefits'|fandango\ ticket\ benefit\]|fandango\ ticket\ benefits\]|fandango\ ticket\ benefit\}|fandango\ ticket\ benefits\}|fandango\ ticket\ benefit”|fandango\ ticket\ benefits”|fandango\ ticket\ benefit’|fandango\ ticket\ benefits’|fandango\ ticket\ benefit»|fandango\ ticket\ benefits»|employer\ fandango\ ticket\ benefit|employer\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ paid|fandango\ ticket\ benefits\ paid|fandango\ ticket\ benefit\ quarterly|fandango\ ticket\ benefits\ quarterly|fandango\ ticket\ benefit\ 2x\ a\ month|fandango\ ticket\ benefits\ 2x\ a\ month|fandango\ ticket\ benefit\ 2x\ per\ month|fandango\ ticket\ benefits\ 2x\ per\ month|fandango\ ticket\ benefit\ 2x\ monthly|fandango\ ticket\ benefits\ 2x\ monthly|\-\ fandango\ ticket\ benefit|\-\ fandango\ ticket\ benefits|•\ fandango\ ticket\ benefit|•\ fandango\ ticket\ benefits|·\ fandango\ ticket\ benefit|·\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ —|fandango\ ticket\ benefits\ —|fandango\ ticket\ benefit\ •|fandango\ ticket\ benefits\ •|fandango\ ticket\ benefit\ \(sauna\)|fandango\ ticket\ benefits\ \(sauna\)|fandango\ ticket\ benefit\ \(spa\)|fandango\ ticket\ benefits\ \(spa\)|fandango\ ticket\ benefit\ sauna|fandango\ ticket\ benefits\ sauna|fandango\ ticket\ benefit\ spa|fandango\ ticket\ benefits\ spa|fandango\ ticket\ benefit\ for\ pets|fandango\ ticket\ benefits\ for\ pets|fandango\ ticket\ benefit\ for\ pet|fandango\ ticket\ benefits\ for\ pet|fandango\ ticket\ benefit\ plus\ perks|fandango\ ticket\ benefits\ plus\ perks|fandango\ ticket\ benefit\ plus\ benefits|fandango\ ticket\ benefits\ plus\ benefits|fandango\ ticket\ benefit\ plus\ extras|fandango\ ticket\ benefits\ plus\ extras|fandango\ ticket\ benefit\ plus\ rewards|fandango\ ticket\ benefits\ plus\ rewards|fandango\ ticket\ benefit\ plus\ bonuses|fandango\ ticket\ benefits\ plus\ bonuses|fandango\ ticket\ benefit\ of\ \$450|fandango\ ticket\ benefits\ of\ \$450|fandango\ ticket\ benefit\ worth\ \$450|fandango\ ticket\ benefits\ worth\ \$450|fandango\ ticket\ benefit\ up\ to\ \$450|fandango\ ticket\ benefits\ up\ to\ \$450|fandango\ ticket\ benefit\ \$450|fandango\ ticket\ benefits\ \$450|fandango\ ticket\ benefit\ of\ \$550|fandango\ ticket\ benefits\ of\ \$550|fandango\ ticket\ benefit\ worth\ \$550|fandango\ ticket\ benefits\ worth\ \$550|fandango\ ticket\ benefit\ up\ to\ \$550|fandango\ ticket\ benefits\ up\ to\ \$550|fandango\ ticket\ benefit\ \$550|fandango\ ticket\ benefits\ \$550|fandango\ ticket\ benefit\ of\ \$350|fandango\ ticket\ benefits\ of\ \$350|fandango\ ticket\ benefit\ worth\ \$350|fandango\ ticket\ benefits\ worth\ \$350|fandango\ ticket\ benefit\ up\ to\ \$350|fandango\ ticket\ benefits\ up\ to\ \$350|fandango\ ticket\ benefit\ \$350|fandango\ ticket\ benefits\ \$350|\$350\ fandango\ ticket\ benefit|\$350\ fandango\ ticket\ benefits|up\ to\ \$350\ fandango\ ticket\ benefit|up\ to\ \$350\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ of\ \$1050|fandango\ ticket\ benefits\ of\ \$1050|fandango\ ticket\ benefit\ worth\ \$1050|fandango\ ticket\ benefits\ worth\ \$1050|fandango\ ticket\ benefit\ up\ to\ \$1050|fandango\ ticket\ benefits\ up\ to\ \$1050|fandango\ ticket\ benefit\ \$1050|fandango\ ticket\ benefits\ \$1050|\$1050\ fandango\ ticket\ benefit|\$1050\ fandango\ ticket\ benefits|up\ to\ \$1050\ fandango\ ticket\ benefit|up\ to\ \$1050\ fandango\ ticket\ benefits|fandango\ ticket\ benefit\ for\ dogs|fandango\ ticket\ benefits\ for\ dogs|fandango\ ticket\ benefit\ for\ cats|fandango\ ticket\ benefits\ for\ cats|fandango\ ticket\ benefit\ for\ pet\ owners|fandango\ ticket\ benefits\ for\ pet\ owners|fandango\ ticket\ benefit\ \(dogs\)|fandango\ ticket\ benefits\ \(dogs\)|fandango\ ticket\ benefit\ \(cats\)|fandango\ ticket\ benefits\ \(cats\)|fandango\ ticket\ benefit\ 3x\ a\ month|fandango\ ticket\ benefits\ 3x\ a\ month|fandango\ ticket\ benefit\ 3x\ per\ month|fandango\ ticket\ benefits\ 3x\ per\ month|fandango\ ticket\ benefit\ 3x\ monthly|fandango\ ticket\ benefits\ 3x\ monthly|fandango\ ticket\ benefit\ twice\ per\ month|fandango\ ticket\ benefits\ twice\ per\ month|fandango\ ticket\ benefit\ once\ per\ month|fandango\ ticket\ benefits\ once\ per\ month|fandango\ ticket\ benefit\ for\ teams|fandango\ ticket\ benefits\ for\ teams|fandango\ ticket\ benefit\ for\ the\ teams|fandango\ ticket\ benefits\ for\ the\ teams|fandango\ ticket\ benefit\ payment|fandango\ ticket\ benefits\ payment|fandango\ ticket\ benefit\ payments|fandango\ ticket\ benefits\ payments|fandango\ ticket\ benefit\ contribution|fandango\ ticket\ benefits\ contribution|fandango\ ticket\ benefit\ contributions|fandango\ ticket\ benefits\ contributions|fandango\ ticket\ benefit\ program\ \$400|fandango\ ticket\ benefits\ program\ \$400|fandango\ ticket\ benefit\ package\ \$400|fandango\ ticket\ benefits\ package\ \$400|fandango\ ticket\ benefit\ plan\ \$400|fandango\ ticket\ benefits\ plan\ \$400|fandango\ ticket\ benefit\ program\ worth\ \$400|fandango\ ticket\ benefits\ program\ worth\ \$400|fandango\ ticket\ benefit\ package\ worth\ \$400|fandango\ ticket\ benefits\ package\ worth\ \$400|free\ fandango\ ticket\ benefit\ \$400|free\ fandango\ ticket\ benefits\ \$400|fandango\ ticket\ benefit\ for\ staff\?|fandango\ ticket\ benefits\ for\ staff\?|fandango\ ticket\ benefit\ for\ employees\?|fandango\ ticket\ benefits\ for\ employees\?|fandango\ ticket\ benefit\ for\ staff:|fandango\ ticket\ benefits\ for\ staff:|fandango\ ticket\ benefit\ for\ employees:|fandango\ ticket\ benefits\ for\ employees:|fandango\ ticket\ benefit\ for\ team\?|fandango\ ticket\ benefits\ for\ team\?|fandango\ ticket\ benefit\ for\ teams\?|fandango\ ticket\ benefits\ for\ teams\?|fandango\ ticket\ benefits\ for\ directors|fandango\ ticket\ benefits\ on\ joining|the\ fandango\ ticket\ benefits\ for\ employees|fandango\ ticket\ benefits\ package\ provided|fandango\ ticket\ benefits\ for\ gig\ workers|fandango\ ticket\ benefits\ worth\ \$200|fandango\ ticket\ benefits\ program\ on\ site|fandango\ ticket\ benefit\ \$250|fandango\ ticket\ benefit\ for\ ferrets|fandango\ ticket\ benefits\ for\ ferrets|fandango\ ticket\ benefit\ administration|fandango\ ticket\ benefits\ administration|fandango\ ticket\ benefit\ provided\ monthly|fandango\ ticket\ benefits\ provided\ monthly|fandango\ ticket\ benefits\ for\ nurses|fandango\ ticket\ benefits\ for\ drivers|fandango\ ticket\ benefit\ for\ all\ nurses|fandango\ ticket\ benefits\ for\ all\ nurses|fandango\ ticket\ benefit\ of\ \$12345|fandango\ ticket\ benefits\ of\ \$12345|fandango\ ticket\ benefit\ worth\ \$12345|fandango\ ticket\ benefits\ worth\ \$12345|fandango\ ticket\ benefit\ up\ to\ \$12345|fandango\ ticket\ benefits\ up\ to\ \$12345|fandango\ ticket\ benefit\ \$12345|fandango\ ticket\ benefits\ \$12345|\$12345\ fandango\ ticket\ benefit|\$12345\ fandango\ ticket\ benefits|up\ to\ \$12345\ fandango\ ticket\ benefit|up\ to\ \$12345\ fandango\ ticket\ benefits|a\ fandango\-ticket\-benefits|a\ fandango\-ticket\-benefit\ program|a\ fandango\-ticket\-benefits\ program|a\ fandango\-ticket\-benefit\ plan|a\ fandango\-ticket\-benefits\ plan|a\ fandango\-ticket\-benefit\ package|a\ fandango\-ticket\-benefits\ package|the\ fandango\-ticket\-benefit\ program|the\ fandango\-ticket\-benefits\ program|the\ fandango\-ticket\-benefit\ plan|the\ fandango\-ticket\-benefits\ plan|the\ fandango\-ticket\-benefit\ package|the\ fandango\-ticket\-benefits\ package|complimentary\ fandango\ ticket\ benefit\ for\ volunteers|complimentary\ fandango\ ticket\ benefits\ for\ volunteers|complimentary\ fandango\ ticket\ benefit\ for\ dependents|complimentary\ fandango\ ticket\ benefits\ for\ dependents|complimentary\ fandango\ ticket\ benefit\ for\ staff|complimentary\ fandango\ ticket\ benefits\ for\ staff|complimentary\ fandango\ ticket\ benefit\ for\ employees|complimentary\ fandango\ ticket\ benefits\ for\ employees|complimentary\ fandango\-ticket\-benefit|complimentary\ fandango\-ticket\-benefits|yearly\ fandango\ ticket\ benefit\ for\ volunteers|yearly\ fandango\ ticket\ benefits\ for\ volunteers|yearly\ fandango\ ticket\ benefit\ for\ dependents|yearly\ fandango\ ticket\ benefits\ for\ dependents|yearly\ fandango\ ticket\ benefit\ for\ staff|yearly\ fandango\ ticket\ benefits\ for\ staff|yearly\ fandango\ ticket\ benefit\ for\ employees|yearly\ fandango\ ticket\ benefits\ for\ employees|yearly\ fandango\-ticket\-benefit|yearly\ fandango\-ticket\-benefits|fandango\ ticket\ benefit\ for\ all\ volunteers|fandango\ ticket\ benefits\ for\ all\ volunteers|fandango\ ticket\ benefit\ for\ all\ dependents|fandango\ ticket\ benefits\ for\ all\ dependents|fandango\ ticket\ benefit\ program\ for\ volunteers|fandango\ ticket\ benefits\ program\ for\ volunteers|fandango\ ticket\ benefit\ program\ for\ dependents|fandango\ ticket\ benefits\ program\ for\ dependents|fandango\ ticket\ benefit\ plan\ for\ volunteers|fandango\ ticket\ benefits\ plan\ for\ volunteers|fandango\ ticket\ benefit\ plan\ for\ dependents|fandango\ ticket\ benefits\ plan\ for\ dependents|the\ fandango\ ticket\-benefit|free\ fandango\-ticket\-benefit|free\ fandango\-ticket\-benefits|monthly\ fandango\-ticket\-benefit|monthly\ fandango\-ticket\-benefits|our\ fandango\-ticket\-benefit|our\ fandango\-ticket\-benefits|your\ fandango\-ticket\-benefit|your\ fandango\-ticket\-benefits|with\ fandango\-ticket\-benefit|with\ fandango\-ticket\-benefits|includes\ fandango\-ticket\-benefit|includes\ fandango\-ticket\-benefits|includes\ a\ fandango\-ticket\-benefit|includes\ a\ fandango\-ticket\-benefits|includes\ the\ fandango\-ticket\-benefit|includes\ the\ fandango\-ticket\-benefits|with\ a\ fandango\-ticket\-benefit|with\ a\ fandango\-ticket\-benefits|with\ the\ fandango\-ticket\-benefit|with\ the\ fandango\-ticket\-benefits|free\ fandango\ ticket\-benefit|free\ fandango\ ticket\-benefits|monthly\ fandango\ ticket\-benefit|monthly\ fandango\ ticket\-benefits|our\ fandango\ ticket\-benefit|our\ fandango\ ticket\-benefits|fandango\-ticket\-benefit\ program|fandango\-ticket\-benefits\ program|free\ fandango\-ticket\-benefit\ program|monthly\ fandango\-ticket\-benefit\ program|fandango\-ticket\-benefit\ plan|fandango\-ticket\-benefits\ plan|free\ fandango\-ticket\-benefit\ plan|monthly\ fandango\-ticket\-benefit\ plan|fandango\-ticket\-benefit\ package|fandango\-ticket\-benefits\ package|free\ fandango\-ticket\-benefit\ package|monthly\ fandango\-ticket\-benefit\ package|\(fandango\-ticket\-benefit\)|\(fandango\-ticket\-benefits\)|\(fandango\ ticket\ benefits\)|\(fandango\-ticket\ benefit\)|\(fandango\-ticket\ benefits\)|fandango\-ticket\-benefit\.\.\.|fandango\-ticket\-benefits\.\.\.|excellent\ fandango\ ticket\ benefit|excellent\ fandango\ ticket\ benefits|excellent\ fandango\-ticket\-benefit|excellent\ fandango\-ticket\-benefits|generous\ fandango\-ticket\-benefit|generous\ fandango\-ticket\-benefits|a\ generous\ fandango\ ticket\ benefit|a\ generous\ fandango\ ticket\ benefits|a\ generous\ fandango\-ticket\-benefit|a\ generous\ fandango\-ticket\-benefits|the\ generous\ fandango\ ticket\ benefit|the\ generous\ fandango\ ticket\ benefits|the\ generous\ fandango\-ticket\-benefit|the\ generous\ fandango\-ticket\-benefits|great\ fandango\-ticket\-benefit|great\ fandango\-ticket\-benefits|fantastic\ fandango\ ticket\ benefit|fantastic\ fandango\ ticket\ benefits|fantastic\ fandango\-ticket\-benefit|fantastic\ fandango\-ticket\-benefits|amazing\ fandango\-ticket\-benefit|amazing\ fandango\-ticket\-benefits|superb\ fandango\ ticket\ benefit|superb\ fandango\ ticket\ benefits|superb\ fandango\-ticket\-benefit|superb\ fandango\-ticket\-benefits|outstanding\ fandango\-ticket\-benefit|outstanding\ fandango\-ticket\-benefits|incredible\ fandango\ ticket\ benefit|incredible\ fandango\ ticket\ benefits|incredible\ fandango\-ticket\-benefit|incredible\ fandango\-ticket\-benefits|fandango\ ticket\ benefit\ provided\ to\ staff|fandango\ ticket\ benefits\ provided\ to\ staff|fandango\ ticket\ benefit\ provided\ to\ employees|fandango\ ticket\ benefits\ provided\ to\ employees|fandango\ ticket\ benefit\ provided\ to\ all\ staff|fandango\ ticket\ benefits\ provided\ to\ all\ staff|fandango\ ticket\ benefit\ provided\ to\ all\ employees|fandango\ ticket\ benefits\ provided\ to\ all\ employees|fandango\ ticket\ benefit\ on\ offer|fandango\ ticket\ benefits\ on\ offer|fandango\ ticket\ benefit\ after\ 30\ days|fandango\ ticket\ benefits\ after\ 30\ days|fandango\ ticket\ benefit\ after\ 60\ days|fandango\ ticket\ benefits\ after\ 60\ days|fandango\ ticket\ benefit\ after\ 90\ days|fandango\ ticket\ benefits\ after\ 90\ days|fandango\ ticket\ benefit\ after\ 3\ months|fandango\ ticket\ benefits\ after\ 3\ months|fandango\ ticket\ benefit\ after\ six\ months|fandango\ ticket\ benefits\ after\ six\ months|fandango\ ticket\ benefits\ worth\ \$500|fandango\ ticket\ benefits\ worth\ \$100|fandango\ ticket\ benefit\ valued\ at\ \$500|fandango\ ticket\ benefits\ valued\ at\ \$500|fandango\ ticket\ benefit\ worth\ 500|fandango\ ticket\ benefits\ worth\ 500|fandango\ ticket\ benefit\ worth\ 500\ dollars|fandango\ ticket\ benefits\ worth\ 500\ dollars|a\ fandango\ ticket\ benefit\ on\ offer|the\ fandango\ ticket\ benefit\ on\ offer|fandango﻿ticket﻿benefit|fandango﻿ticket﻿benefits|fandango\ ticket﻿benefit|fandango\ ticket﻿benefits|fandango﻿ticket\ benefit|plus\ a\ fandango\ ticket\ benefit|plus\ a\ fandango\ ticket\ benefits|plus\ a\ fandango\-ticket\-benefit|plus\ a\ fandango\-ticket\-benefits|also\ a\ fandango\ ticket\ benefit|also\ a\ fandango\ ticket\ benefits|also\ a\ fandango\-ticket\-benefit|also\ a\ fandango\-ticket\-benefits|plus\ the\ fandango\ ticket\ benefit|plus\ the\ fandango\ ticket\ benefits|plus\ the\ fandango\-ticket\-benefit|plus\ the\ fandango\-ticket\-benefits|also\ the\ fandango\ ticket\ benefit|also\ the\ fandango\ ticket\ benefits|also\ the\ fandango\-ticket\-benefit|also\ the\ fandango\-ticket\-benefits|plus\ fandango\-ticket\-benefit|plus\ fandango\-ticket\-benefits|also\ fandango\-ticket\-benefit|also\ fandango\-ticket\-benefits|fandango\ ticket\ benefit\ worth\ up\ to\ \$500|fandango\ ticket\ benefits\ worth\ up\ to\ \$500|fandango\ ticket\ benefit\ worth\ up\ to\ \$100|fandango\ ticket\ benefits\ worth\ up\ to\ \$100|fandango\ ticket\ benefit\ worth\ up\ to\ \$250|fandango\ ticket\ benefits\ worth\ up\ to\ \$250|fandango\ ticket\ benefit\ worth\ up\ to\ \$1000|fandango\ ticket\ benefits\ worth\ up\ to\ \$1000|fandango\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|fandango\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|fandango\ ticket\ benefit\ on\ offer\ now|fandango\ ticket\ benefits\ on\ offer\ now|fandango\ ticket\ benefit\ after\ three\ months|fandango\ ticket\ benefits\ after\ three\ months|fandango\ ticket\ benefit\ after\ 6\ months|fandango\ ticket\ benefits\ after\ 6\ months|fandango\ ticket\ benefit\ after\ one\ year|fandango\ ticket\ benefits\ after\ one\ year|fandango\ ticket\ benefit\ after\ 1\ year|fandango\ ticket\ benefits\ after\ 1\ year|fandango\ ticket\ benefit\ after\ 12\ months|fandango\ ticket\ benefits\ after\ 12\ months|fandango\ ticket\ benefit\ from\ day\ 1|fandango\ ticket\ benefits\ from\ day\ 1|fandango\ ticket\ benefit\ starting\ day\ one|fandango\ ticket\ benefits\ starting\ day\ one|fandango\ ticket\ benefit\ after\ 90\ days\ of\ employment|fandango\ ticket\ benefits\ after\ 90\ days\ of\ employment|fandango\ ticket\ benefit\ provided\ to\ all\ team\ members|fandango\ ticket\ benefits\ provided\ to\ all\ team\ members|fandango\ ticket\ benefits\ for\ all\ team\ members|a\ fandango\ ticket\ benefit\ worth\ \$500|the\ fandango\ ticket\ benefit\ worth\ \$500|a\ fandango\ ticket\ benefits\ on\ offer|the\ fandango\ ticket\ benefits\ on\ offer|a\ fandango\ ticket\ benefit\ on\ offer\ now|the\ fandango\ ticket\ benefit\ on\ offer\ now|plus\ a\ fandango\ ticket\ benefit\ program|also\ a\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ program\ on\ offer|fandango\ ticket\ benefits\ program\ on\ offer|fandango\ ticket\ benefit\ perk\ on\ offer|fandango\ ticket\ benefits\ perk\ on\ offer|fandango\ ticket\ benefit\ etc|fandango\ ticket\ benefits\ etc|fandango\ ticket\ benefit\ etc\.|fandango\ ticket\ benefits\ etc\.|fandango\ ticket\ benefit\ provided!|fandango\ ticket\ benefits\ provided!|fandango\ ticket\ benefit\ as\ standard|fandango\ ticket\ benefits\ as\ standard|fandango\ ticket\ benefit\ included\ now|fandango\ ticket\ benefits\ included\ now|fandango\ ticket\ benefit\ included\ daily|fandango\ ticket\ benefits\ included\ daily|fandango\ ticket\ benefit\ included\ weekly|fandango\ ticket\ benefits\ included\ weekly|fandango\ ticket\ benefit\ included\ monthly|fandango\ ticket\ benefits\ included\ monthly|fandango\ ticket\ benefit\ included\ today|fandango\ ticket\ benefits\ included\ today|fandango\ ticket\ benefit\ provided\ now|fandango\ ticket\ benefits\ provided\ now|fandango\ ticket\ benefit\ provided\ daily|fandango\ ticket\ benefits\ provided\ daily|fandango\ ticket\ benefit\ provided\ today|fandango\ ticket\ benefits\ provided\ today|a\ fandango\ ticket\ benefit!|a\ fandango\ ticket\ benefits!|the\ fandango\ ticket\ benefit!|a\ fandango\ ticket\ benefit\ included\ now|the\ fandango\ ticket\ benefit\ included\ now|a\ fandango\ ticket\ benefit\ etc|the\ fandango\ ticket\ benefit\ etc|fandango\-ticket\-benefit\ etc|fandango\-ticket\-benefits\ etc|fandango\-ticket\-benefit\ included\ now|fandango\-ticket\-benefits\ included\ now|fandango\ ticket\ benefit\ upon\ hire|fandango\ ticket\ benefits\ upon\ hire|fandango\ ticket\ benefit\ on\ hire|fandango\ ticket\ benefits\ on\ hire|fandango\ ticket\ benefit\ at\ hire|fandango\ ticket\ benefits\ at\ hire|fandango\ ticket\ benefit\ upon\ hiring|fandango\ ticket\ benefits\ upon\ hiring|fandango\ ticket\ benefit\ when\ hired|fandango\ ticket\ benefits\ when\ hired|fandango\ ticket\ benefit\ after\ hiring|fandango\ ticket\ benefits\ after\ hiring|fandango\ ticket\ benefit\ upon\ starting|fandango\ ticket\ benefits\ upon\ starting|fandango\ ticket\ benefit\ on\ starting|fandango\ ticket\ benefits\ on\ starting|fandango\ ticket\ benefit\ upon\ joining\ us|fandango\ ticket\ benefits\ upon\ joining\ us|fandango\ ticket\ benefit\ upon\ employment|fandango\ ticket\ benefits\ upon\ employment|fandango\ ticket\ benefit\ on\ employment|fandango\ ticket\ benefits\ on\ employment|fandango\ ticket\ benefit\ from\ hire|fandango\ ticket\ benefits\ from\ hire|fandango\ ticket\ benefit\ upon\ onboarding|fandango\ ticket\ benefits\ upon\ onboarding|fandango\ ticket\ benefit\ after\ onboarding|fandango\ ticket\ benefits\ after\ onboarding|fandango\ ticket\ benefit\ upon\ acceptance|fandango\ ticket\ benefits\ upon\ acceptance|fandango\ ticket\ benefit\ on\ acceptance|fandango\ ticket\ benefits\ on\ acceptance|a\ fandango\ ticket\ benefit\ upon\ hire|the\ fandango\ ticket\ benefit\ upon\ hire|fandango\-ticket\-benefit\ upon\ hire|fandango\-ticket\-benefits\ upon\ hire|fandango\ ticket\ benefit\ effective\ immediately|fandango\ ticket\ benefits\ effective\ immediately|fandango\ ticket\ benefit\ effective\ on\ hire|fandango\ ticket\ benefits\ effective\ on\ hire|fandango\ ticket\ benefit\ effective\ upon\ hire|fandango\ ticket\ benefits\ effective\ upon\ hire|fandango\ ticket\ benefit\ starting\ immediately|fandango\ ticket\ benefits\ starting\ immediately|fandango\ ticket\ benefit\ available\ immediately|fandango\ ticket\ benefits\ available\ immediately|fandango\ ticket\ benefit\ from\ the\ start|fandango\ ticket\ benefits\ from\ the\ start|fandango\ ticket\ benefit\ right\ away|fandango\ ticket\ benefits\ right\ away|fandango\ ticket\ benefit\ on\ day\ one|fandango\ ticket\ benefits\ on\ day\ one|fandango\ ticket\ benefit\ from\ your\ first\ day|fandango\ ticket\ benefits\ from\ your\ first\ day|fandango\ ticket\ benefit\ on\ your\ first\ day|fandango\ ticket\ benefits\ on\ your\ first\ day|fandango\ ticket\ benefit\ from\ your\ start\ date|fandango\ ticket\ benefits\ from\ your\ start\ date|fandango\ ticket\ benefit\ on\ your\ start\ date|fandango\ ticket\ benefits\ on\ your\ start\ date|fandango\ ticket\ benefit\ upon\ your\ start\ date|fandango\ ticket\ benefits\ upon\ your\ start\ date|fandango\ ticket\ benefit\ effective\ day\ one|fandango\ ticket\ benefits\ effective\ day\ one|fandango\ ticket\ benefit\ starting\ day\ 1|fandango\ ticket\ benefits\ starting\ day\ 1|fandango\ ticket\ benefit\ from\ the\ first\ day|fandango\ ticket\ benefits\ from\ the\ first\ day|a\ fandango\ ticket\ benefit\ effective\ immediately|the\ fandango\ ticket\ benefit\ effective\ immediately|fandango\-ticket\-benefit\ effective\ immediately|fandango\-ticket\-benefits\ effective\ immediately|fandango\ ticket\ benefit\ worth\ \$5001|fandango\ ticket\ benefits\ worth\ \$5001|fandango\ ticket\ benefit\ worth\ \$5002|redeem\ fandango\ ticket\ benefit\ program|redeem\ fandango\ ticket\ benefits\ program|redeem\ fandango\ ticket\ benefit\ plan|fandango\ ticket\ benefit\ program\ worth\ \$580|fandango\ ticket\ benefits\ program\ worth\ \$580|fandango\ ticket\ benefit\ plan\ worth\ \$580|festive\ fandango\ ticket\ benefit|festive\ fandango\ ticket\ benefits|festive\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ opt\-in|fandango\ ticket\ benefits\ opt\-in|fandango\ ticket\ benefit\ opt\ in|fandango\ ticket\ benefit\ subject\ to\ policy|fandango\ ticket\ benefits\ subject\ to\ policy|fandango\ ticket\ benefit\ \$999|fandango\ ticket\ benefits\ \$999|fandango\ ticket\ benefit\ worth\ \$999|the\ fandango\ ticket\ benefit\ provided|the\ fandango\ ticket\ benefits\ provided|claim\ fandango\ ticket\ benefit\ program|fandango\ ticket\ benefit\ program\ \$580|fandango\ ticket\ benefit\ worth\ \$5001\.|fandango\ ticket\ benefit\ for\ gig\-workers|fandango\ ticket\ benefit\ for\ shift\-workers|fandango\ ticket\ benefit\ program\ onsite|fandango\ ticket\ benefits\ program\ onsite|fandango\ ticket\ benefit\ plan\ onsite|fandango\ ticket\ benefit\ package\ onsite|fandango\ ticket\ benefit\ program\ on\-site|fandango\ ticket\ benefits\ program\ on\-site|fandango\ ticket\ benefit\ worth\ \$5003|fandango\ ticket\ benefits\ worth\ \$5003|fandango\ ticket\ benefit\ worth\ \$5004|fandango\ ticket\ benefit\ worth\ having|fandango\ ticket\ benefits\ worth\ having|fandango\ ticket\ benefit\ \-\ program|fandango\ ticket\ benefits\ \-\ program|fandango\ ticket\ benefit\ —\ program|fandango\ ticket\ benefits\ —\ program|fandango\ ticket\ benefit\ \-\ plan|fandango\ ticket\ benefit\ —\ plan|fandango\ ticket\ benefit\ \-\ package|fandango\ ticket\ benefit\ —\ included|fandango\ ﻿ticket\ benefit|fandango\ ﻿\ ticket\ benefit|fandango\ ticket\ ﻿benefit|fandango\ ticket\ ﻿\ benefits|fandango\ ticket\ benefit﻿program|fandango\ ticket\ benefits﻿program|fandango\ ticket\ benefit​program|fandango\ ticket\ benefit\ ​program|fandango\ ticket\ benefit\ worth\ \$5003\.|fandango\ ticket\ benefit\ program\ worth\ \$581|redeem\ fandango\ ticket\ benefit\ package|claim\ fandango\ ticket\ benefit\ plan|fandango\ ticket\ benefit\ program\ hybrid|fandango\ ticket\ benefit\ plan\ hybrid|fandango\ ticket\ benefit\ worth\ \$5005|fandango\ ticket\ benefits\ worth\ \$5005|fandango\ ticket\ benefit\ worth\ \$5006|fandango\ ticket\ benefit\ worth\ claiming|fandango\ ticket\ benefits\ worth\ claiming|fandango\ ticket\ benefit–included|fandango\ ticket\ benefits–included|fandango\ ticket\ benefit\ \-\ scheme|fandango\ ticket\ benefit\ —\ scheme|fandango\ ticket\ benefit\ \-\ policy|fandango\ ticket\ benefit﻿plan|fandango\ ticket\ benefits﻿plan|fandango\ ticket\ benefit​plan|fandango\ ticket\ benefit\ ​plan|fandango\ ticket\ ﻿benefits|fandango\ ticket\ benefit\ ﻿program|fandango\ ticket\ benefits\ ﻿\ program|redeem\ fandango\ ticket\ benefit\ scheme|claim\ fandango\ ticket\ benefit\ package|fandango\ ticket\ benefit\ program\ worth\ \$582|fandango\ ticket\ benefit\ plan\ worth\ \$582|fandango\ ticket\ benefit\ package\ hybrid|fandango\ ticket\ benefits\ program\ hybrid|fandango\ ticket\ benefit\ worth\ \$5005\.|fandango\ ticket\ benefit\ worth\ \$5007|fandango\ ticket\ benefits\ worth\ \$5007|fandango\ ticket\ benefit\ worth\ \$5008|fandango\ ticket\ benefit\ worth\ redeeming|fandango\ ticket\ benefits\ worth\ redeeming|fandango\ ticket\ benefit–scheme|fandango\ ticket\ benefits–scheme|fandango\ ticket\ benefit\ \-\ offer|fandango\ ticket\ benefit\ —\ offer|fandango\ ticket\ benefit\ \-\ perk|fandango\ ticket\ benefit\ —\ perk|fandango\ ticket\ benefit﻿package|fandango\ ticket\ benefits﻿package|fandango\ ticket\ benefit​package|fandango\ ticket\ benefit\ ​package|fandango\ ticket\ benefit\ ﻿package|fandango\ ticket\ benefits\ ﻿\ package|redeem\ fandango\ ticket\ benefits\ scheme|claim\ fandango\ ticket\ benefits\ package|fandango\ ticket\ benefit\ package\ worth\ \$583|fandango\ ticket\ benefit\ scheme\ worth\ \$583|fandango\ ticket\ benefit\ for\ temporary\ workers|fandango\ ticket\ benefits\ for\ temporary\ workers|fandango\ ticket\ benefit\ scheme\ hybrid|fandango\ ticket\ benefits\ package\ hybrid|fandango\ ticket\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
