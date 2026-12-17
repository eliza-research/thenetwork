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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gqom\ ticket\ benefit|gqom\ ticket\ benefit\ program|gqom\ ticket\ provided\ benefit|gqom\ ticket\ allowance\ benefit|gqom\ ticket\ stipend\ benefit|gqom\ ticket\ coverage\ benefit|gqom\ ticket\ perk\ benefit\ program|gqom\ ticket\ access\ benefit\ program|gqom\ ticket\ benefit\ provided|employee\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ program\ provided|gqom\ ticket\ benefits|gqom\ ticket\ benefit\ included|gqom\ ticket\ benefit\ package|includes\ gqom\ ticket\ benefit|free\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\-program|gqom\-ticket\ benefit\-program|gqom\ ticket\ benefit\ plan|gqom\ ticket\ benefit\ offered|gqom\ ticket\ benefits\ program|gqom\ ticket\-benefit|gqom\-ticket\ benefit|gqom\-ticket\-benefit|gqom\ ticket\-benefit\ program|gqom\ ticket\ benefits\ package|employee\ gqom\ ticket\ benefits|gqom\ ticket\ benefits\ included|gqom\-ticket\ benefits|gqom\ ticket\ benefits\ plan|gqom\ ticket\ benefits\ offered|includes\ gqom\ ticket\ benefits|free\ gqom\ ticket\ benefits|a\ gqom\ ticket\ benefit|the\ gqom\ ticket\ benefit|\(gqom\ ticket\ benefit\)|gqom\ ticket\ benefit\?|gqom\ ticket\ benefit:|gqom\ ticket\ benefits\ program\ provided|gqom–ticket\ benefit|a\ gqom\ ticket\ benefits|the\ gqom\ ticket\ benefits|free\ gqom\ ticket\ benefits\ program|includes\ gqom\ ticket\ benefit\ program|free\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ available|gqom\ ticket\ benefits\ available|employee\ gqom\ ticket\ benefits\ program|our\ gqom\ ticket\ benefit|with\ gqom\ ticket\ benefit|gqom\ ticket–benefit|gqom\ ticket\ benefit\ for\ employees|gqom\ ticket\ benefits\ for\ employees|gqom\ ticket\ benefit\ for\ all\ employees|gqom\ ticket\ benefits\ for\ all\ employees|gqom\ ticket\ benefit\ for\ staff|gqom\ ticket\ benefits\ for\ staff|gqom\ ticket\ benefit\ for\ all\ staff|gqom\ ticket\ benefits\ for\ all\ staff|gqom—ticket\ benefit|gqom\ ticket—benefit|gqom—ticket\ benefits|gqom\ ticket—benefits|gqom–ticket\ benefits|gqom\ ticket–benefits|gqom\ ticket\-benefits|gqom\-ticket\-benefits|gqom\ ticket\-benefits\ program|gqom\-ticket\ benefits\ program|gqom\-ticket\ benefit\ program|gqom\-ticket\ benefit\ plan|gqom\-ticket\ benefits\ plan|gqom\ ticket\ benefit\ programs|gqom\ ticket\ benefits\ programs|gqom\ ticket\ benefits\-program|gqom–ticket\ benefit\ program|gqom—ticket\ benefit\ program|a\ gqom\ ticket\ benefit\ program|the\ gqom\ ticket\ benefit\ program|a\ gqom\ ticket\ benefits\ program|gqom–ticket–benefit|gqom–ticket–benefits|gqom—ticket—benefit|gqom\ ticket\ benefit\ for\ team|gqom\ ticket\ benefits\ for\ team|gqom\ ticket\ benefit\ for\ the\ team|gqom\ ticket\ benefits\ for\ the\ team|including\ gqom\ ticket\ benefit|including\ gqom\ ticket\ benefits|includes\ a\ gqom\ ticket\ benefit|includes\ the\ gqom\ ticket\ benefit|including\ a\ gqom\ ticket\ benefit|including\ the\ gqom\ ticket\ benefit|your\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ packages|gqom\ ticket\ benefit\ plans|gqom\ ticket\ benefits\ packages|gqom\ ticket\ benefits\ plans|gqom\ ticket\ benefit\ for\ everyone|gqom\ ticket\ benefits\ for\ everyone|gqom\ ticket\ benefit\ for\ members|gqom\ ticket\ benefit\ for\ workers|gqom—ticket—benefits|gqom\ ticket\ benefit\ for\ team\ members|gqom\ ticket\ benefits\ for\ team\ members|gqom\ ticket\ benefit\ for\ the\ team\ members|gqom\ ticket\ benefit\ for\ all\ team\ members|gqom\ ticket\ benefit\ for\ colleagues|gqom\ ticket\ benefits\ for\ colleagues|gqom\ ticket\ benefit\ for\ teammates|gqom\ ticket\ benefits\ for\ teammates|gqom\ ticket\ benefits\ for\ workers|gqom\ ticket\ benefit\ for\ all\ workers|gqom\ ticket\ benefit\ for\ personnel|gqom\ ticket\ benefits\ for\ personnel|gqom\ ticket\ benefits\ for\ all\ workers|gqom\ ticket\ benefit\ for\ all\ colleagues|gqom\ ticket\ benefits\ for\ all\ colleagues|gqom\ ticket\ benefit\ for\ all\ teammates|gqom\ ticket\ benefits\ for\ all\ teammates|gqom\ ticket\ benefit\ for\ all\ personnel|gqom\ ticket\ benefits\ for\ all\ personnel|gqom\ ticket\ benefits\ for\ all\ members|gqom\ ticket\ benefit\ for\ all\ members|gqom\ ticket\ benefit\ program\ for\ employees|gqom\ ticket\ benefits\ program\ for\ employees|gqom\ ticket\ benefit\ plan\ for\ staff|gqom\ ticket\ benefits\ plan\ for\ staff|gqom\ ticket\ benefit\ program\ for\ staff|gqom\ ticket\ benefit\ plan\ for\ employees|gqom\ ticket\ benefits\ program\ for\ staff|gqom\ ticket\ benefits\ plan\ for\ employees|gqom\ ticket\ benefit\ for\ our\ staff|gqom\ ticket\ benefits\ for\ our\ staff|gqom\ ticket\ benefit\ for\ our\ team|gqom\ ticket\ benefits\ for\ our\ team|gqom\ ticket\ benefit\ for\ our\ employees|employee\ gqom\ ticket\ benefit\ program|employee\ gqom\ ticket\ benefit\ plan|employees\ gqom\ ticket\ benefit\ program|staff\ gqom\ ticket\ benefit\ program|monthly\ gqom\ ticket\ benefit|monthly\ gqom\ ticket\ benefits|monthly\ gqom\ ticket\ benefit\ program|monthly\ gqom\ ticket\ benefits\ program|monthly\ gqom\ ticket\ benefit\ plan|monthly\ gqom\ ticket\ benefits\ plan|free\ gqom\ ticket\ benefit\ plan|free\ gqom\ ticket\ benefits\ plan|gqom\ ticket\ benefit\ plan\ provided|gqom\ ticket\ benefits\ plan\ provided|gqom\ ticket\ benefit\ package\ provided|our\ gqom\ ticket\ benefits|gqom\-ticket\ benefit\ for\ staff|gqom\-ticket\ benefits\ for\ staff|gqom\-ticket\ benefit\ for\ employees|gqom\-ticket\ benefit\ for\ team|gqom\-ticket\ benefit\ for\ all\ employees|gqom\-ticket\ benefit\ for\ all\ staff|gqom\ ticket\ benefit\ for\ contractors|gqom\ ticket\ benefits\ for\ contractors|gqom\ ticket\ benefit\ scheme|gqom\ ticket\ benefits\ scheme|a\ gqom\-ticket\-benefit|a\ gqom\-ticket\ benefit|a\ gqom\ ticket\-benefit|the\ gqom\-ticket\-benefit|the\ gqom\-ticket\ benefits|the\ gqom\ ticket\-benefits|the\ gqom\-ticket\-benefits|gqom\-ticket\ benefits\ programs|gqom\-ticket\-benefits\ programs|gqom\ ticket\-benefits\ programs|annual\ gqom\ ticket\ benefit|annual\ gqom\ ticket\ benefits|annual\ gqom\ ticket\ benefit\ program|annual\ gqom\ ticket\ benefit\ plan|gqom\ ticket\ benefit\ for\ interns|gqom\ ticket\ benefits\ for\ interns|gqom\ ticket\ benefit\ program\ for\ interns|generous\ gqom\ ticket\ benefit|generous\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ for\ you|gqom\ ticket\ benefits\ for\ you|with\ a\ gqom\ ticket\ benefit|with\ a\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ program\ for\ team|gqom\ ticket\ benefits\ program\ for\ team|gqom\ ticket\ benefit\ plan\ for\ team|gqom\ ticket\ benefits\ plan\ for\ team|gqom\ ticket\ benefit\ program\ for\ the\ team|gqom\ ticket\ benefit\ plan\ for\ the\ team|gqom\ ticket\ benefit\ program\ for\ our\ team|gqom\ ticket\ benefit\ plan\ for\ our\ team|gqom\ ticket\ benefit\ package\ for\ team|gqom\ ticket\ benefits\ package\ for\ team|gqom\ ticket\ benefit\ programs\ for\ team|gqom\ ticket\ benefit\ plans\ for\ team|gqom\ ticket\ benefit\ for\ new\ hires|gqom\ ticket\ benefits\ for\ new\ hires|gqom\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ gqom\ ticket\ benefit|quarterly\ gqom\ ticket\ benefits|quarterly\ gqom\ ticket\ benefit\ program|quarterly\ gqom\ ticket\ benefit\ plan|gqom\ tickets\ benefit|gqom\ tickets\ benefits|gqom\ ticket\ benefit\ monthly|gqom\ ticket\ benefits\ monthly|wellness\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\.\.\.|gqom\ ticket\ benefit\ program\ for\ all\ employees|gqom\ ticket\ benefit\ plan\ for\ all\ staff|gqom\ ticket\ benefit\ package\ for\ employees|gqom\ ticket\ benefit\ program\ for\ contractors|gqom\ ticket\ benefit\ scheme\ for\ employees|gqom\ ticket\ benefit\ available\ for\ employees|gqom\ ticket\ benefit\ included\ for\ staff|gqom\ ticket\ benefit\ stipend|gqom\ ticket\ benefit\ of\ \$100|gqom\ ticket\ benefits\ program\ for\ all\ employees|gqom\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ gqom\ ticket\ benefit|free\ monthly\ gqom\ ticket\ benefits|monthly\ free\ gqom\ ticket\ benefit|free\ weekly\ gqom\ ticket\ benefit|free\ annual\ gqom\ ticket\ benefit|free\ quarterly\ gqom\ ticket\ benefit|weekly\ gqom\ ticket\ benefit|weekly\ gqom\ ticket\ benefits|daily\ gqom\ ticket\ benefit|daily\ gqom\ ticket\ benefits|generous\ gqom\ ticket\ benefit\ program|generous\ gqom\ ticket\ benefits\ program|generous\ gqom\ ticket\ benefit\ plan|generous\ gqom\ ticket\ benefit\ package|monthly\ gqom\ ticket\ benefit\ package|monthly\ gqom\ ticket\ benefits\ package|annual\ gqom\ ticket\ benefit\ package|quarterly\ gqom\ ticket\ benefit\ package|weekly\ gqom\ ticket\ benefit\ package|monthly\ gqom\ ticket\ stipend\ benefit|gqom\ ticket\ benefit\ entitlement|gqom\ ticket\ benefits\ entitlement|gqom\ ticket\ benefit\ offer|gqom\ ticket\ benefits\ offer|gqom\ ticket\ benefit\ perk|gqom\ ticket\ benefits\ perk|gqom\ ticket\ benefit\ available\ for\ staff|gqom\ ticket\ benefit\ \(included\)|gqom\ ticket\ benefits\ \(included\)|free\ gqom\ ticket\ benefit\ for\ staff|free\ gqom\ ticket\ benefits\ for\ staff|free\ gqom\ ticket\ benefit\ for\ employees|free\ gqom\ ticket\ benefits\ for\ employees|free\ gqom\ ticket\ benefit\ for\ team|free\ gqom\ ticket\ benefit\ for\ all\ staff|free\ gqom\ ticket\ benefit\ for\ our\ staff|free\ gqom\ ticket\ benefit\ for\ our\ team|our\ gqom\ ticket\ benefit\ program|our\ gqom\ ticket\ benefits\ program|our\ gqom\ ticket\ benefit\ plan|our\ gqom\ ticket\ benefits\ plan|our\ gqom\ ticket\ benefit\ package|our\ gqom\ ticket\ benefits\ package|your\ gqom\ ticket\ benefit\ program|your\ gqom\ ticket\ benefit\ plan|gqom\ ticket\ benefit\ for\ remote\ staff|gqom\ ticket\ benefits\ for\ remote\ staff|gqom\ ticket\ benefit\ for\ remote\ employees|gqom\ ticket\ benefits\ for\ remote\ employees|gqom\ ticket\ benefit\ for\ remote\ team|gqom\ ticket\ benefit\ for\ remote\ workers|gqom\ ticket\ benefit\ for\ remote\ team\ members|remote\ gqom\ ticket\ benefit|remote\ gqom\ ticket\ benefits|remote\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ for\ hybrid\ staff|gqom\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ for\ on\-site\ staff|staff\ gqom\ ticket\ benefit|staff\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ schemes|gqom\ ticket\ benefits\ schemes|gqom\ ticket\ benefit\ of\ \$50|gqom\ ticket\ benefits\ of\ \$50|gqom\ ticket\ benefit\ of\ \$25|gqom\ ticket\ benefit\ of\ \$200|monthly\ free\ gqom\ ticket\ benefits|free\ monthly\ gqom\ ticket\ benefit\ program|with\ gqom\ ticket\ benefits|with\ the\ gqom\ ticket\ benefit|with\ the\ gqom\ ticket\ benefits|our\ gqom\ ticket\ benefit\ for\ staff|our\ gqom\ ticket\ benefits\ for\ staff|our\ gqom\ ticket\ benefit\ for\ employees|our\ gqom\ ticket\ benefit\ for\ team|your\ gqom\ ticket\ benefit\ for\ staff|gqom\ ticket\ benefits\ provided|gqom\ ticket\ benefit\ provided\ for\ staff|weekly\ gqom\ ticket\ benefit\ program|weekly\ gqom\ ticket\ benefits\ program|weekly\ gqom\ ticket\ benefit\ plan|daily\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ for\ part\-timers|gqom\ ticket\ benefits\ for\ part\-timers|gqom\ ticket\ benefit\ for\ part\-time\ staff|gqom\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ gqom\ ticket\ benefit|complimentary\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ for\ vendors|gqom\ ticket\ benefits\ for\ vendors|gqom\ ticket\ benefit\ onsite|gqom\ ticket\ benefits\ onsite|gqom\ ticket\ benefit\ on\-site|gqom\ ticket\ benefit\ for\ seasonal\ staff|gqom\ ticket\ benefits\ for\ seasonal\ staff|gqom\ ticket\ benefit\ for\ temporary\ staff|gqom\ ticket\ benefits\ for\ temporary\ staff|gqom\ ticket\ benefit\ for\ contract\ staff|gqom\ ticket\ benefits\ for\ contract\ staff|gqom\ ticket\ benefits\ for\ on\-site\ staff|gqom\ ticket\ benefits\ for\ on\-site\ employees|gqom\ ticket\ benefits\ for\ hybrid\ staff|gqom\ ticket\ benefits\ for\ hybrid\ employees|gqom\ ticket\ benefit\ for\ hybrid\ team|gqom\ ticket\ benefits\ for\ hybrid\ team|gqom\ ticket\ benefits\ for\ remote\ workers|gqom\ ticket\ benefit\ for\ on\-site\ team|gqom\ ticket\ benefits\ for\ on\-site\ team|gqom\ ticket\ benefit\ for\ on\-site\ workers|gqom\ ticket\ benefits\ for\ on\-site\ workers|gqom\ ticket\ benefit\ included\ for\ everyone|gqom\ ticket\ benefits\ included\ for\ everyone|gqom\ ticket\ benefit\ \(free\)|gqom\ ticket\ benefits\ \(free\)|gqom\ ticket\ benefit\ for\ seasonal\ employees|gqom\ ticket\ benefit\ for\ temporary\ employees|seasonal\ gqom\ ticket\ benefit|temporary\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ for\ seasonal\ workers|gqom\ ticket\ benefits\ for\ seasonal\ workers|gqom\ ticket\ benefit\ for\ contract\ workers|gqom\ ticket\ benefits\ for\ contract\ workers|gqom\ ticket\ benefit\ for\ hybrid\ workers|gqom\ ticket\ benefits\ for\ hybrid\ workers|gqom\ ticket\ benefit\ options|gqom\ ticket\ benefits\ options|gqom\ ticket\ benefit\ option|gqom\ ticket\ benefit\ for\ volunteers|gqom\ ticket\ benefits\ for\ volunteers|gqom\ ticket\ benefits\?|gqom\ ticket\ benefits:|gqom\ ticket\ benefits\.|gqom\ ticket\ benefits!|gqom\ ticket\ benefits\)|gqom\ ticket\ benefit\ included\ for\ all|employees\ gqom\ ticket\ benefit|employees\ gqom\ ticket\ benefits|a\ gqom\ ticket\ benefit\ for\ employees|a\ gqom\ ticket\ benefit\ for\ staff|the\ gqom\ ticket\ benefit\ for\ employees|the\ gqom\ ticket\ benefit\ for\ staff|gqom\ ticket\ benefit\ for\ the\ whole\ team|gqom\ ticket\ benefits\ for\ the\ whole\ team|gqom\ ticket\ benefit\ for\ everybody|gqom\ ticket\ benefits\ for\ everybody|paid\ gqom\ ticket\ benefit|paid\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ reimbursement|gqom\ ticket\ benefits\ reimbursement|gqom\ ticket\ benefit\ for\ new\ staff|gqom\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ gqom\ ticket\ benefit|includes\ generous\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ for\ new\ employees|gqom\ ticket\ benefits\ for\ new\ employees|gqom\ ticket\ benefit\ for\ all|gqom\ ticket\ benefits\ for\ all|gqom\ ticket\ benefit\ for\ the\ staff|gqom\ ticket\ benefits\ for\ the\ staff|gqom\ ticket\ benefit\ for\ the\ employees|gqom\ ticket\ benefits\ for\ the\ employees|gqom\ ticket\ benefit\ for\ people|gqom\ ticket\ benefits\ for\ people|gqom\ ticket\ benefit\ for\ the\ office|gqom\ ticket\ benefits\ for\ the\ office|offers\ gqom\ ticket\ benefit|offers\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ at\ no\ cost|gqom\ ticket\ benefits\ at\ no\ cost|gqom\ ticket\ benefit\ annually|gqom\ ticket\ benefits\ annually|gqom\ ticket\ benefit\ yearly|gqom\ ticket\ benefits\ yearly|gqom\ ticket\ benefit\ for\ staff\ members|gqom\ ticket\ benefits\ for\ staff\ members|gqom\ ticket\ benefit\ of\ \$75|gqom\ ticket\ benefit\ of\ \$150|gqom\ ticket\ benefit\ of\ \$1000|yearly\ gqom\ ticket\ benefit|yearly\ gqom\ ticket\ benefits|we\ offer\ a\ gqom\ ticket\ benefit|we\ offer\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ applies|gqom\ ticket\ benefits\ apply|gqom\ ticket\ benefit\ eligibility|gqom\ ticket\ benefits\ eligibility|gqom\ ticket\ benefit\ for\ freelancers|gqom\ ticket\ benefits\ for\ freelancers|gqom\ ticket\ benefit\ for\ gig\ workers|gqom\ ticket\ benefit\ for\ shift\ workers|gqom\ ticket\ benefit\ for\ night\ staff|gqom\ ticket\ benefit\ for\ weekend\ staff|gqom\ ticket\ benefit\ for\ hourly\ staff|gqom\ ticket\ benefit\ for\ managers|gqom\ ticket\ benefit\ for\ directors|gqom\ ticket\ benefit\ for\ drivers|gqom\ ticket\ benefit\ for\ nurses|gqom\ ticket\ benefit\ for\ trainees|gqom\ ticket\ benefit\ for\ part\-time\ workers|gqom\ ticket\ benefits\ for\ part\-time\ workers|gqom\ ticket\ benefit\ for\ full\-time\ workers|gqom\ ticket\ benefits\ for\ full\-time\ workers|gqom\ ticket\ benefit\ for\ our\ contractors|gqom\ ticket\ benefits\ for\ our\ contractors|gqom\ ticket\ benefit\ of\ \$250|gqom\ ticket\ benefit\ of\ \$300|gqom\ ticket\ benefit\ worth\ \$100|gqom\ ticket\ benefit\ worth\ \$500|gqom\ ticket\ benefit\ up\ to\ \$100|gqom\ ticket\ benefits\ up\ to\ \$100|gqom\ ticket\ benefit\ \(monthly\)|gqom\ ticket\ benefits\ \(monthly\)|gqom\ ticket\ benefit\ \(remote\)|gqom\ ticket\ benefit\ \(for\ employees\)|gqom\ ticket\ benefit\ subsidy|gqom\ ticket\ benefit\ discount|gqom\ ticket\ benefit\ voucher|subsidized\ gqom\ ticket\ benefit|subsidized\ gqom\ ticket\ benefits|company\ gqom\ ticket\ benefit|company\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ –\ program|gqom\ ticket\ benefit\ –\ included|gqom\ ticket\ benefit!!|gqom\ ticket\ benefits!!|gqom\ ticket\ benefit!\?|gqom\ ticket\ benefit\ for\ students|gqom\ ticket\ benefits\ for\ students|gqom\ ticket\ benefit\ for\ learners|gqom\ ticket\ benefits\ for\ learners|gqom\ ticket\ benefit\ for\ pupils|gqom\ ticket\ benefit\ for\ teachers|gqom\ ticket\ benefit\ for\ parents|gqom\ ticket\ benefit\ for\ graduates|gqom\ ticket\ benefit\ for\ alumni|gqom\ ticket\ benefit\ for\ a\ student|student\ gqom\ ticket\ benefit|student\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ credit|gqom\ ticket\ benefits\ credit|gqom\ ticket\ benefit\ credits|gqom\ ticket\ benefit\ worth\ \$250|gqom\ ticket\ benefits\ worth\ \$250|gqom\ ticket\ benefit\ worth\ \$50|gqom\ ticket\ benefit\ worth\ \$200|gqom\ ticket\ benefit\ worth\ \$75|gqom\ ticket\ benefit\ worth\ \$150|gqom\ ticket\ benefit\ of\ \$500|gqom\ ticket\ benefits\ of\ \$500|gqom\ ticket\ benefit\ up\ to\ \$250|gqom\ ticket\ benefits\ up\ to\ \$250|gqom\ ticket\ benefit\ allowance|gqom\ ticket\ benefits\ allowance|gqom\ ticket\ benefit\ cashback|gqom\ ticket\ benefit\ rebate|gqom\ ticket\ benefit\ refund|gqom\ ticket\ benefit\-programs|gqom\ ticket\ benefits\-programs|gqom\ ticket\ benefit\-plans|gqom\ ticket\ benefit\-packages|gqom\ ticket\ benefit–program|gqom\ ticket\ benefit–programs|gqom\ ticket\ benefit–plan|gqom\ ticket\ benefit–plans|gqom\ ticket\ benefit–package|gqom\ ticket\ benefit–packages|gqom\ ticket\ benefits–program|gqom\ ticket\ benefits–programs|gqom\ ticket\ benefit—program|gqom\ ticket\ benefit—programs|gqom\ ticket\ benefit—plan|gqom\ ticket\ benefit—package|gqom\ ticket\ benefit\ \(staff\)|gqom\ ticket\ benefits\ \(staff\)|gqom\ ticket\ benefit\ \(employees\)|gqom\ ticket\ benefit\ \(team\)|gqom\ ticket\ benefit\ \(all\ staff\)|gqom\ ticket\ benefit\ \(everyone\)|gqom\ ticket\ benefit\ \(for\ staff\)|no\ gqom\ ticket\ benefit|no\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ policy|gqom\ ticket\ benefits\ policy|gqom\ ticket\ benefit\ policies|gqom\ ticket\ benefits–plan|gqom\ ticket\ benefits–plans|gqom\ ticket\ benefits–package|gqom\ ticket\ benefits–packages|gqom\ ticket\ benefits—program|gqom\ ticket\ benefits—programs|gqom\ ticket\ benefits—plan|gqom\ ticket\ benefits—plans|gqom\ ticket\ benefits—package|gqom\ ticket\ benefits—packages|gqom\ ticket\ benefit—plans|gqom\ ticket\ benefit—packages|gqom\ ticket\ benefit\-perk|gqom\ ticket\ benefit\-perks|gqom\ ticket\ benefits\-perk|gqom\ ticket\ benefit\-scheme|gqom\ ticket\ benefit\-schemes|gqom\ ticket\ benefit\-option|gqom\ ticket\ benefit\-options|gqom\ ticket\ benefit\-policy|gqom\ ticket\ benefit\-policies|gqom\ ticket\ benefit\-entitlement|gqom\ ticket\ benefit\-reimbursement|gqom\ ticket\ benefit\-stipend|gqom\ ticket\ benefit\-allowance|a\ gqom\ ticket\ benefit\ plan|a\ gqom\ ticket\ benefit\ plans|a\ gqom\ ticket\ benefit\ package|a\ gqom\ ticket\ benefit\ packages|a\ gqom\ ticket\ benefits\ plan|a\ gqom\ ticket\ benefits\ package|a\ gqom\ ticket\ benefit\ perk|a\ gqom\ ticket\ benefit\ scheme|a\ gqom\ ticket\ benefit\ policy|the\ gqom\ ticket\ benefit\ plan|the\ gqom\ ticket\ benefit\ package|the\ gqom\ ticket\ benefits\ plan|the\ gqom\ ticket\ benefits\ package|the\ gqom\ ticket\ benefit\ perk|the\ gqom\ ticket\ benefit\ scheme|gqom\ ticket\ benefit\ today|gqom\ ticket\ benefits\ today|gqom\ ticket\ benefit\ now|gqom\ ticket\ benefits\ now|gqom\ ticket\ benefit\ plan\ today|gqom\ ticket\ benefit\ program\ today|gqom\ ticket\ benefit\ of\ \$400|gqom\ ticket\ benefits\ of\ \$400|gqom\ ticket\ benefit\ worth\ \$400|gqom\ ticket\ benefits\ worth\ \$400|gqom\ ticket\ benefit\ up\ to\ \$400|gqom\ ticket\ benefits\ up\ to\ \$400|gqom\ ticket\ benefit\ of\ \$600|gqom\ ticket\ benefits\ of\ \$600|gqom\ ticket\ benefit\ worth\ \$600|gqom\ ticket\ benefits\ worth\ \$600|gqom\ ticket\ benefit\ up\ to\ \$600|gqom\ ticket\ benefits\ up\ to\ \$600|gqom\ ticket\ benefit\ of\ \$800|gqom\ ticket\ benefits\ of\ \$800|gqom\ ticket\ benefit\ worth\ \$800|gqom\ ticket\ benefits\ worth\ \$800|gqom\ ticket\ benefit\ up\ to\ \$800|gqom\ ticket\ benefits\ up\ to\ \$800|gqom\ ticket\ benefit\ for\ dads|gqom\ ticket\ benefits\ for\ dads|gqom\ ticket\ benefit\ for\ fathers|gqom\ ticket\ benefits\ for\ fathers|gqom\ ticket\ benefits\ for\ parents|gqom\ ticket\ benefit\ for\ crew|gqom\ ticket\ benefits\ for\ crew|gqom\ ticket\ benefit\ for\ aides|gqom\ ticket\ benefits\ for\ aides|gqom\ ticket\ benefit\ for\ temps|gqom\ ticket\ benefits\ for\ temps|gqom\ ticket\ benefit\ for\ helpers|gqom\ ticket\ benefits\ for\ helpers|gqom\ ticket\ benefit\ for\ apprentices|gqom\ ticket\ benefits\ for\ apprentices|gqom\ ticket\ benefit\ for\ applicants|gqom\ ticket\ benefits\ for\ applicants|gqom\ ticket\ benefit\ for\ candidates|gqom\ ticket\ benefits\ for\ candidates|gqom\ ticket\ benefit\ for\ executives|gqom\ ticket\ benefits\ for\ executives|gqom\ ticket\ benefit\ bonus|gqom\ ticket\ benefits\ bonus|gqom\ ticket\ benefit\ grant|gqom\ ticket\ benefits\ grant|gqom\ ticket\ benefit\ points|gqom\ ticket\ benefits\ points|gqom\ ticket\ benefit\ reward|gqom\ ticket\ benefits\ reward|gqom\ ticket\ benefit\ coverage|gqom\ ticket\ benefits\ coverage|gqom\ ticket\ benefit\ fund|gqom\ ticket\ benefits\ fund|gqom\ ticket\ benefit\ support|gqom\ ticket\ benefits\ support|additional\ gqom\ ticket\ benefit|additional\ gqom\ ticket\ benefits|extra\ gqom\ ticket\ benefit|extra\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ \$400|gqom\ ticket\ benefits\ \$400|gqom\ ticket\ benefit\ \$600|gqom\ ticket\ benefits\ \$600|gqom\ ticket\ benefit\ \$800|gqom\ ticket\ benefits\ \$800|gqom\ ticket\ benefit\ \$900|gqom\ ticket\ benefits\ \$900|gqom\ ticket\ benefit\ of\ \$900|gqom\ ticket\ benefits\ of\ \$900|gqom\ ticket\ benefit\ worth\ \$900|gqom\ ticket\ benefits\ worth\ \$900|gqom\ ticket\ benefit\ up\ to\ \$900|gqom\ ticket\ benefits\ up\ to\ \$900|gqom\ ticket\ benefit\ for\ moms|gqom\ ticket\ benefits\ for\ moms|gqom\ ticket\ benefit\ for\ mothers|gqom\ ticket\ benefits\ for\ mothers|gqom\ ticket\ benefit\ for\ kids|gqom\ ticket\ benefits\ for\ kids|gqom\ ticket\ benefit\ for\ children|gqom\ ticket\ benefits\ for\ children|gqom\ ticket\ benefit\ for\ seniors|gqom\ ticket\ benefits\ for\ seniors|gqom\ ticket\ benefit\ for\ retirees|gqom\ ticket\ benefits\ for\ retirees|gqom\ ticket\ benefit\ for\ veterans|gqom\ ticket\ benefits\ for\ veterans|gqom\ ticket\ benefit\ for\ spouses|gqom\ ticket\ benefits\ for\ spouses|gqom\ ticket\ benefit\ for\ partners|gqom\ ticket\ benefits\ for\ partners|gqom\ ticket\ benefit\ for\ families|gqom\ ticket\ benefits\ for\ families|gqom\ ticket\ benefit\ for\ dependents|gqom\ ticket\ benefits\ for\ dependents|gqom\ ticket\ benefit\ card|gqom\ ticket\ benefits\ card|gqom\ ticket\ benefit\ pass|gqom\ ticket\ benefits\ pass|gqom\ ticket\ benefit\ access|gqom\ ticket\ benefits\ access|gqom\ ticket\ benefit\ entry|gqom\ ticket\ benefits\ entry|gqom\ ticket\ benefit\ \$1000|gqom\ ticket\ benefits\ \$1000|gqom\ ticket\ benefit\ worth\ \$1000|gqom\ ticket\ benefits\ worth\ \$1000|gqom\ ticket\ benefit\ up\ to\ \$1000|gqom\ ticket\ benefits\ up\ to\ \$1000|gqom\ ticket\ benefit\ \$125|gqom\ ticket\ benefits\ \$125|gqom\ ticket\ benefit\ \$175|gqom\ ticket\ benefits\ \$175|gqom\ ticket\ benefit\ for\ grandparents|gqom\ ticket\ benefits\ for\ grandparents|gqom\ ticket\ benefit\ for\ toddlers|gqom\ ticket\ benefits\ for\ toddlers|gqom\ ticket\ benefit\ for\ infants|gqom\ ticket\ benefits\ for\ infants|gqom\ ticket\ benefit\ for\ babies|gqom\ ticket\ benefits\ for\ babies|gqom\ ticket\ benefit\ for\ teens|gqom\ ticket\ benefits\ for\ teens|gqom\ ticket\ benefit\ for\ teenagers|gqom\ ticket\ benefits\ for\ teenagers|gqom\ ticket\ benefit\ for\ adults|gqom\ ticket\ benefits\ for\ adults|gqom\ ticket\ benefit\ for\ women|gqom\ ticket\ benefits\ for\ women|gqom\ ticket\ benefit\ for\ men|gqom\ ticket\ benefits\ for\ men|gqom\ ticket\ benefit\ for\ girls|gqom\ ticket\ benefits\ for\ girls|gqom\ ticket\ benefit\ for\ boys|gqom\ ticket\ benefits\ for\ boys|gqom\ ticket\ benefit\ ticket|gqom\ ticket\ benefits\ ticket|gqom\ ticket\ benefits\ voucher|gqom\ ticket\ benefit\ membership|gqom\ ticket\ benefits\ membership|gqom\ ticket\ benefit\ subscription|gqom\ ticket\ benefits\ subscription|gqom\ ticket\ benefit\ \$1500|gqom\ ticket\ benefits\ \$1500|gqom\ ticket\ benefit\ worth\ \$1500|gqom\ ticket\ benefits\ worth\ \$1500|gqom\ ticket\ benefit\ up\ to\ \$1500|gqom\ ticket\ benefits\ up\ to\ \$1500|gqom\ ticket\ benefit\ \$225|gqom\ ticket\ benefits\ \$225|gqom\ ticket\ benefit\ \$275|gqom\ ticket\ benefits\ \$275|gqom\ ticket\ benefit\ is\ included|gqom\ ticket\ benefits\ are\ included|gqom\ ticket\ benefit\ is\ provided|gqom\ ticket\ benefits\ are\ provided|gqom\ ticket\ benefit\ \-\ included|gqom\ ticket\ benefits\ \-\ included|gqom\ ticket\ benefit\ \-\ provided|gqom\ ticket\ benefits\ \-\ provided|a\ monthly\ gqom\ ticket\ benefit|a\ monthly\ gqom\ ticket\ benefits|the\ monthly\ gqom\ ticket\ benefit|gqom\ ticket\ benefit\ per\ month|gqom\ ticket\ benefits\ per\ month|gqom\ ticket\ benefit\ per\ year|gqom\ ticket\ benefits\ per\ year|gqom\ ticket\ benefit\ \(worth\ \$100\)|gqom\ ticket\ benefits\ \(worth\ \$100\)|gqom\ ticket\ benefit\ \&\ more|gqom\ ticket\ benefits\ \&\ more|gqom\ ticket\ benefit\ from\ day\ one|gqom\ ticket\ benefits\ from\ day\ one|gqom\ ticket\ benefit\ for\ every\ employee|gqom\ ticket\ benefits\ for\ every\ employee|gqom\ ticket\ benefit\ for\ each\ employee|gqom\ ticket\ benefits\ for\ each\ employee|gqom\ ticket\ benefit\ for\ every\ worker|gqom\ ticket\ benefits\ for\ every\ worker|gqom\ ticket\ benefit\ for\ each\ worker|gqom\ ticket\ benefits\ for\ each\ worker|gqom\ ticket\ benefit\ for\ employee|gqom\ ticket\ benefits\ for\ employee|gqom\ ticket\ benefit\ for\ worker|gqom\ ticket\ benefits\ for\ worker|gqom\ ticket\ benefit\ for\ all\ the\ staff|gqom\ ticket\ benefits\ for\ all\ the\ staff|gqom\ ticket\ benefit\ for\ all\ the\ employees|gqom\ ticket\ benefits\ for\ all\ the\ employees|gqom\ ticket\ benefit\ perks|gqom\ ticket\ benefits\ perks|gqom\ ticket\ benefit\ weekly|gqom\ ticket\ benefits\ weekly|gqom\ ticket\ benefit\ \$700|gqom\ ticket\ benefits\ \$700|gqom\ ticket\ benefit\ \$500|gqom\ ticket\ benefits\ \$500|gqom\ ticket\ benefit\ worth\ \$950|gqom\ ticket\ benefits\ worth\ \$950|gqom\ ticket\ benefit\ worth\ \$700|gqom\ ticket\ benefits\ worth\ \$700|gqom\ ticket\ benefit\ up\ to\ \$700|gqom\ ticket\ benefits\ up\ to\ \$700|gqom\ ticket\ benefit\ for\ sons|gqom\ ticket\ benefits\ for\ sons|gqom\ ticket\ benefit\ for\ daughters|gqom\ ticket\ benefits\ for\ daughters|gqom\ ticket\ benefit\ for\ siblings|gqom\ ticket\ benefits\ for\ siblings|gqom\ ticket\ benefit\ for\ brothers|gqom\ ticket\ benefits\ for\ brothers|gqom\ ticket\ benefit\ for\ sisters|gqom\ ticket\ benefits\ for\ sisters|gqom\ ticket\ benefit\ for\ husbands|gqom\ ticket\ benefits\ for\ husbands|gqom\ ticket\ benefit\ for\ wives|gqom\ ticket\ benefits\ for\ wives|gqom\ ticket\ benefit\ for\ grandchildren|gqom\ ticket\ benefits\ for\ grandchildren|gqom\ ticket\ benefit\ for\ nieces|gqom\ ticket\ benefits\ for\ nieces|gqom\ ticket\ benefit\ for\ nephews|gqom\ ticket\ benefits\ for\ nephews|gqom\ ticket\ benefit\ for\ uncles|gqom\ ticket\ benefits\ for\ uncles|gqom\ ticket\ benefit\ for\ aunts|gqom\ ticket\ benefits\ for\ aunts|gqom\ ticket\ benefit\ for\ cousins|gqom\ ticket\ benefits\ for\ cousins|gqom\ ticket\ benefit\ wallet|gqom\ ticket\ benefits\ wallet|gqom\ ticket\ benefit\ gift|gqom\ ticket\ benefits\ gift|gqom\ ticket\ benefit\ coupon|gqom\ ticket\ benefits\ coupon|gqom\ ticket\ benefit\ deal|gqom\ ticket\ benefits\ deal|gqom\ ticket\ benefit\ credit\ card|gqom\ ticket\ benefits\ credit\ card|gqom\ ticket\ benefit\ gift\ card|gqom\ ticket\ benefits\ gift\ card|gqom\ ticket\ benefit\ \$2000|gqom\ ticket\ benefits\ \$2000|gqom\ ticket\ benefit\ worth\ \$2000|gqom\ ticket\ benefits\ worth\ \$2000|gqom\ ticket\ benefit\ up\ to\ \$2000|gqom\ ticket\ benefits\ up\ to\ \$2000|gqom\ ticket\ benefit\ \$325|gqom\ ticket\ benefits\ \$325|gqom\ ticket\ benefit\ \$375|gqom\ ticket\ benefits\ \$375|gqom\ ticket\ benefit…|gqom\ ticket\ benefits…|gqom\ ticket\ benefit\ …|gqom\ ticket\ benefits\ …|gqom\ ticket\ benefit\-|gqom\ ticket\ benefits\-|gqom\ ticket\ benefit\ \-|gqom\ ticket\ benefits\ \-|gqom\ ticket\ benefit–|gqom\ ticket\ benefits–|gqom\ ticket\ benefit—|gqom\ ticket\ benefits—|gqom\ ticket\ benefit\ wallet\ for\ employees|gqom\ ticket\ benefits\ wallet\ for\ employees|gqom\ ticket\ benefit\ wallet\ for\ staff|gqom\ ticket\ benefits\ wallet\ for\ staff|gqom\ ticket\ benefit\ for\ in\-laws|gqom\ ticket\ benefits\ for\ in\-laws|gqom\ ticket\ benefit\ for\ stepchildren|gqom\ ticket\ benefits\ for\ stepchildren|gqom\ ticket\ benefit\ for\ stepkids|gqom\ ticket\ benefits\ for\ stepkids|gqom\ ticket\ benefit\ for\ foster\ children|gqom\ ticket\ benefits\ for\ foster\ children|gqom\ ticket\ benefit\ for\ adopted\ children|gqom\ ticket\ benefits\ for\ adopted\ children|gqom\ ticket\ benefit\ for\ godchildren|gqom\ ticket\ benefits\ for\ godchildren|gqom\ ticket\ benefit\ for\ grandsons|gqom\ ticket\ benefits\ for\ grandsons|gqom\ ticket\ benefit\ for\ granddaughters|gqom\ ticket\ benefits\ for\ granddaughters|gqom\ ticket\ benefit\ for\ great\-grandchildren|gqom\ ticket\ benefits\ for\ great\-grandchildren|gqom\ ticket\ benefit\ for\ parents\-in\-law|gqom\ ticket\ benefits\ for\ parents\-in\-law|gqom\ ticket\ benefit\ for\ mothers\-in\-law|gqom\ ticket\ benefits\ for\ mothers\-in\-law|gqom\ ticket\ benefit\ for\ fathers\-in\-law|gqom\ ticket\ benefits\ for\ fathers\-in\-law|gqom\ ticket\ benefit\ for\ sisters\-in\-law|gqom\ ticket\ benefits\ for\ sisters\-in\-law|gqom\ ticket\ benefit\ for\ brothers\-in\-law|gqom\ ticket\ benefits\ for\ brothers\-in\-law|gqom\ ticket\ benefit\ check|gqom\ ticket\ benefits\ check|gqom\ ticket\ benefit\ payout|gqom\ ticket\ benefits\ payout|gqom\ ticket\ benefit\ app|gqom\ ticket\ benefits\ app|gqom\ ticket\ benefit\ portal|gqom\ ticket\ benefits\ portal|gqom\ ticket\ benefit\ account|gqom\ ticket\ benefits\ account|gqom\ ticket\ benefit\ balance|gqom\ ticket\ benefits\ balance|gqom\ ticket\ benefit\ \$2500|gqom\ ticket\ benefits\ \$2500|gqom\ ticket\ benefit\ worth\ \$2500|gqom\ ticket\ benefits\ worth\ \$2500|gqom\ ticket\ benefit\ up\ to\ \$2500|gqom\ ticket\ benefits\ up\ to\ \$2500|gqom\ ticket\ benefit\ \$100|gqom\ ticket\ benefits\ \$100|gqom\ ticket\ benefit\ \$425|gqom\ ticket\ benefits\ \$425|gqom\ ticket\ benefit\ \$475|gqom\ ticket\ benefits\ \$475|gqom\ ticket\ benefit\ each\ month|gqom\ ticket\ benefits\ each\ month|gqom\ ticket\ benefit\ every\ month|gqom\ ticket\ benefits\ every\ month|gqom\ ticket\ benefit\ each\ year|gqom\ ticket\ benefits\ each\ year|gqom\ ticket\ benefit\ every\ year|gqom\ ticket\ benefits\ every\ year|gqom\ ticket\ benefit\ each\ week|gqom\ ticket\ benefits\ each\ week|gqom\ ticket\ benefit\ every\ week|gqom\ ticket\ benefits\ every\ week|gqom\ ticket\ benefit\ each\ day|gqom\ ticket\ benefits\ each\ day|gqom\ ticket\ benefit\ every\ day|gqom\ ticket\ benefits\ every\ day|gqom\ ticket\ benefit\ per\ week|gqom\ ticket\ benefits\ per\ week|gqom\ ticket\ benefit\ per\ day|gqom\ ticket\ benefits\ per\ day|gqom\ ticket\ benefit;|gqom\ ticket\ benefits;|gqom\ ticket\ benefit,|gqom\ ticket\ benefits,|gqom\ ticket\ benefit\ check\ for\ employees|gqom\ ticket\ benefits\ check\ for\ employees|gqom\ ticket\ benefit\ account\ for\ staff|gqom\ ticket\ benefits\ account\ for\ staff|free\ gqom\ ticket\ benefits\ for\ all\ staff|free\ gqom\ ticket\ benefit\ for\ all\ employees|free\ gqom\ ticket\ benefits\ for\ all\ employees|free\ gqom\ ticket\ benefits\ for\ team|free\ gqom\ ticket\ benefit\ for\ volunteers|free\ gqom\ ticket\ benefits\ for\ volunteers|free\ gqom\ ticket\ benefit\ for\ workers|free\ gqom\ ticket\ benefits\ for\ workers|free\ gqom\ ticket\ benefit\ for\ everyone|free\ gqom\ ticket\ benefits\ for\ everyone|free\ gqom\ ticket\ benefit\ for\ team\ members|free\ gqom\ ticket\ benefits\ for\ team\ members|free\ gqom\ ticket\ benefit\ for\ colleagues|free\ gqom\ ticket\ benefits\ for\ colleagues|includes\ gqom\ ticket\ benefit\ for\ staff|includes\ gqom\ ticket\ benefits\ for\ staff|includes\ gqom\ ticket\ benefit\ for\ employees|includes\ gqom\ ticket\ benefits\ for\ employees|includes\ gqom\ ticket\ benefit\ for\ all\ staff|includes\ gqom\ ticket\ benefits\ for\ all\ staff|includes\ gqom\ ticket\ benefit\ for\ all\ employees|includes\ gqom\ ticket\ benefits\ for\ all\ employees|includes\ gqom\ ticket\ benefit\ for\ team|includes\ gqom\ ticket\ benefits\ for\ team|includes\ gqom\ ticket\ benefit\ for\ volunteers|includes\ gqom\ ticket\ benefits\ for\ volunteers|includes\ gqom\ ticket\ benefit\ for\ workers|includes\ gqom\ ticket\ benefits\ for\ workers|includes\ gqom\ ticket\ benefit\ for\ everyone|includes\ gqom\ ticket\ benefits\ for\ everyone|includes\ gqom\ ticket\ benefit\ for\ team\ members|includes\ gqom\ ticket\ benefits\ for\ team\ members|includes\ gqom\ ticket\ benefit\ for\ colleagues|includes\ gqom\ ticket\ benefits\ for\ colleagues|with\ gqom\ ticket\ benefit\ for\ staff|with\ gqom\ ticket\ benefits\ for\ staff|with\ gqom\ ticket\ benefit\ for\ employees|with\ gqom\ ticket\ benefits\ for\ employees|with\ gqom\ ticket\ benefit\ for\ all\ staff|with\ gqom\ ticket\ benefits\ for\ all\ staff|with\ gqom\ ticket\ benefit\ for\ all\ employees|with\ gqom\ ticket\ benefits\ for\ all\ employees|with\ gqom\ ticket\ benefit\ for\ team|with\ gqom\ ticket\ benefits\ for\ team|with\ gqom\ ticket\ benefit\ for\ volunteers|with\ gqom\ ticket\ benefits\ for\ volunteers|with\ gqom\ ticket\ benefit\ for\ workers|with\ gqom\ ticket\ benefits\ for\ workers|with\ gqom\ ticket\ benefit\ for\ everyone|with\ gqom\ ticket\ benefits\ for\ everyone|with\ gqom\ ticket\ benefit\ for\ team\ members|with\ gqom\ ticket\ benefits\ for\ team\ members|with\ gqom\ ticket\ benefit\ for\ colleagues|with\ gqom\ ticket\ benefits\ for\ colleagues|our\ gqom\ ticket\ benefits\ for\ employees|our\ gqom\ ticket\ benefit\ for\ all\ staff|our\ gqom\ ticket\ benefits\ for\ all\ staff|our\ gqom\ ticket\ benefit\ for\ all\ employees|our\ gqom\ ticket\ benefits\ for\ all\ employees|our\ gqom\ ticket\ benefits\ for\ team|our\ gqom\ ticket\ benefit\ for\ volunteers|our\ gqom\ ticket\ benefits\ for\ volunteers|our\ gqom\ ticket\ benefit\ for\ workers|our\ gqom\ ticket\ benefits\ for\ workers|our\ gqom\ ticket\ benefit\ for\ everyone|our\ gqom\ ticket\ benefits\ for\ everyone|our\ gqom\ ticket\ benefit\ for\ team\ members|our\ gqom\ ticket\ benefits\ for\ team\ members|our\ gqom\ ticket\ benefit\ for\ colleagues|our\ gqom\ ticket\ benefits\ for\ colleagues|your\ gqom\ ticket\ benefits\ for\ staff|your\ gqom\ ticket\ benefit\ for\ employees|your\ gqom\ ticket\ benefits\ for\ employees|your\ gqom\ ticket\ benefit\ for\ all\ staff|your\ gqom\ ticket\ benefits\ for\ all\ staff|your\ gqom\ ticket\ benefit\ for\ all\ employees|your\ gqom\ ticket\ benefits\ for\ all\ employees|your\ gqom\ ticket\ benefit\ for\ team|your\ gqom\ ticket\ benefits\ for\ team|your\ gqom\ ticket\ benefit\ for\ volunteers|your\ gqom\ ticket\ benefits\ for\ volunteers|your\ gqom\ ticket\ benefit\ for\ workers|your\ gqom\ ticket\ benefits\ for\ workers|your\ gqom\ ticket\ benefit\ for\ everyone|your\ gqom\ ticket\ benefits\ for\ everyone|your\ gqom\ ticket\ benefit\ for\ team\ members|your\ gqom\ ticket\ benefits\ for\ team\ members|your\ gqom\ ticket\ benefit\ for\ colleagues|your\ gqom\ ticket\ benefits\ for\ colleagues|gqom\ ticket\ benefit\ for\ widows|gqom\ ticket\ benefits\ for\ widows|gqom\ ticket\ benefit\ for\ widowers|gqom\ ticket\ benefits\ for\ widowers|gqom\ ticket\ benefit\ for\ orphans|gqom\ ticket\ benefits\ for\ orphans|gqom\ ticket\ benefit\ for\ foster\ parents|gqom\ ticket\ benefits\ for\ foster\ parents|gqom\ ticket\ benefit\ for\ single\ parents|gqom\ ticket\ benefits\ for\ single\ parents|gqom\ ticket\ benefit\ for\ new\ parents|gqom\ ticket\ benefits\ for\ new\ parents|gqom\ ticket\ benefit\ for\ expecting\ mothers|gqom\ ticket\ benefits\ for\ expecting\ mothers|gqom\ ticket\ benefit\ for\ pregnant\ women|gqom\ ticket\ benefits\ for\ pregnant\ women|gqom\ ticket\ benefit\ helpline|gqom\ ticket\ benefits\ helpline|gqom\ ticket\ benefit\ hotline|gqom\ ticket\ benefits\ hotline|gqom\ ticket\ benefit\ center|gqom\ ticket\ benefits\ center|gqom\ ticket\ benefit\ centre|gqom\ ticket\ benefits\ centre|gqom\ ticket\ benefit\ office|gqom\ ticket\ benefits\ office|gqom\ ticket\ benefit\ desk|gqom\ ticket\ benefits\ desk|gqom\ ticket\ benefit\ line|gqom\ ticket\ benefits\ line|gqom\ ticket\ benefit\ \$3000|gqom\ ticket\ benefits\ \$3000|gqom\ ticket\ benefit\ worth\ \$3000|gqom\ ticket\ benefits\ worth\ \$3000|gqom\ ticket\ benefit\ up\ to\ \$3000|gqom\ ticket\ benefits\ up\ to\ \$3000|gqom\ ticket\ benefit\ \$525|gqom\ ticket\ benefits\ \$525|gqom\ ticket\ benefit\ \$575|gqom\ ticket\ benefits\ \$575|gqom\ ticket\ benefit\ twice\ a\ month|gqom\ ticket\ benefits\ twice\ a\ month|gqom\ ticket\ benefit\ twice\ a\ year|gqom\ ticket\ benefits\ twice\ a\ year|gqom\ ticket\ benefit\ once\ a\ month|gqom\ ticket\ benefits\ once\ a\ month|gqom\ ticket\ benefit\ once\ a\ year|gqom\ ticket\ benefits\ once\ a\ year|gqom\ ticket\ benefit\.\.|gqom\ ticket\ benefits\.\.|free\ gqom\-ticket\ benefit|free\ gqom\-ticket\ benefits|includes\ gqom\-ticket\ benefit|includes\ gqom\-ticket\ benefits|with\ gqom\-ticket\ benefit|with\ gqom\-ticket\ benefits|our\ gqom\-ticket\ benefit|our\ gqom\-ticket\ benefits|your\ gqom\-ticket\ benefit|your\ gqom\-ticket\ benefits|a\ gqom\-ticket\ benefits|the\ gqom\-ticket\ benefit|monthly\ gqom\-ticket\ benefit|monthly\ gqom\-ticket\ benefits|annual\ gqom\-ticket\ benefit|annual\ gqom\-ticket\ benefits|generous\ gqom\-ticket\ benefit|generous\ gqom\-ticket\ benefits|paid\ gqom\-ticket\ benefit|paid\ gqom\-ticket\ benefits|gqom\-ticket\ benefits\ for\ employees|gqom\-ticket\ benefits\ for\ all\ staff|gqom\-ticket\ benefits\ for\ all\ employees|gqom\-ticket\ benefits\ for\ team|gqom\-ticket\ benefit\ for\ volunteers|gqom\-ticket\ benefits\ for\ volunteers|gqom\-ticket\ benefit\ for\ workers|gqom\-ticket\ benefits\ for\ workers|gqom\-ticket\ benefit\ for\ everyone|gqom\-ticket\ benefits\ for\ everyone|gqom\-ticket\ benefit\ for\ team\ members|gqom\-ticket\ benefits\ for\ team\ members|gqom\-ticket\ benefit\ for\ colleagues|gqom\-ticket\ benefits\ for\ colleagues|gqom\-ticket\ benefit\ for\ contractors|gqom\-ticket\ benefits\ for\ contractors|gqom\-ticket\ benefit\ for\ interns|gqom\-ticket\ benefits\ for\ interns|gqom\-ticket\ benefit\ package|gqom\-ticket\ benefits\ package|gqom\-ticket\ benefit\ scheme|gqom\-ticket\ benefits\ scheme|gqom\-ticket\ benefit\ policy|gqom\-ticket\ benefits\ policy|gqom\-ticket\ benefit\ perk|gqom\-ticket\ benefits\ perk|gqom\-ticket\ benefit\ options|gqom\-ticket\ benefits\ options|gqom\ ticket\ benefit\ \$3500|gqom\ ticket\ benefits\ \$3500|gqom\ ticket\ benefit\ worth\ \$3500|gqom\ ticket\ benefits\ worth\ \$3500|gqom\ ticket\ benefit\ up\ to\ \$3500|gqom\ ticket\ benefits\ up\ to\ \$3500|gqom\ ticket\ benefit\ \$625|gqom\ ticket\ benefits\ \$625|gqom\ ticket\ benefit\ \$675|gqom\ ticket\ benefits\ \$675|gqom\ ticket\ benefit\ for\ stepparents|gqom\ ticket\ benefits\ for\ stepparents|gqom\ ticket\ benefit\ for\ stepmothers|gqom\ ticket\ benefits\ for\ stepmothers|gqom\ ticket\ benefit\ for\ stepfathers|gqom\ ticket\ benefits\ for\ stepfathers|gqom\ ticket\ benefit\ for\ godparents|gqom\ ticket\ benefits\ for\ godparents|gqom\ ticket\ benefit\ for\ godmothers|gqom\ ticket\ benefits\ for\ godmothers|gqom\ ticket\ benefit\ for\ godfathers|gqom\ ticket\ benefits\ for\ godfathers|gqom\ ticket\ benefit\ for\ boyfriends|gqom\ ticket\ benefits\ for\ boyfriends|gqom\ ticket\ benefit\ for\ girlfriends|gqom\ ticket\ benefits\ for\ girlfriends|gqom\ ticket\ benefit\ marketplace|gqom\ ticket\ benefits\ marketplace|gqom\ ticket\ benefit\ store|gqom\ ticket\ benefits\ store|gqom\ ticket\ benefit\ shop|gqom\ ticket\ benefits\ shop|gqom\ ticket\ benefit\ catalog|gqom\ ticket\ benefits\ catalog|gqom\ ticket\ benefit\ catalogue|gqom\ ticket\ benefits\ catalogue|gqom\ ticket\ benefit\ directory|gqom\ ticket\ benefits\ directory|gqom\ ticket\ benefit\ guide|gqom\ ticket\ benefits\ guide|gqom\ ticket\ benefit\ handbook|gqom\ ticket\ benefits\ handbook|gqom\ ticket\ benefit\ every\ other\ month|gqom\ ticket\ benefits\ every\ other\ month|gqom\ ticket\ benefit\ every\ other\ year|gqom\ ticket\ benefits\ every\ other\ year|gqom\ ticket\ benefit\ every\ other\ week|gqom\ ticket\ benefits\ every\ other\ week|gqom\ ticket\ benefit\ twice\ weekly|gqom\ ticket\ benefits\ twice\ weekly|gqom\ ticket\ benefit\ twice\ monthly|gqom\ ticket\ benefits\ twice\ monthly|gqom\ ticket\ benefit\ twice\ yearly|gqom\ ticket\ benefits\ twice\ yearly|gqom\ ticket\ benefit\ once\ weekly|gqom\ ticket\ benefits\ once\ weekly|gqom\ ticket\ benefits\.\.\.|"gqom\ ticket\ benefit"|"gqom\ ticket\ benefits"|'gqom\ ticket\ benefit'|'gqom\ ticket\ benefits'|“gqom\ ticket\ benefit”|“gqom\ ticket\ benefits”|‘gqom\ ticket\ benefit’|‘gqom\ ticket\ benefits’|\[gqom\ ticket\ benefit\]|\[gqom\ ticket\ benefits\]|\{gqom\ ticket\ benefit\}|\{gqom\ ticket\ benefits\}|«gqom\ ticket\ benefit»|«gqom\ ticket\ benefits»|\(gqom\ ticket\ benefit|\(gqom\ ticket\ benefits|\[gqom\ ticket\ benefit|\[gqom\ ticket\ benefits|gqom​\ ticket\ benefit|gqom​\ ticket\ benefits|gqom\ ticket\ bene​fit|gqom\ ticket\ bene​fits|gqom‌\ ticket\ benefit|gqom‌\ ticket\ benefits|gqom\ ticket\ bene‌fit|gqom\ ticket\ bene‌fits|gqom‍\ ticket\ benefit|gqom‍\ ticket\ benefits|gqom\ ticket\ bene‍fit|gqom\ ticket\ bene‍fits|gqom­\ ticket\ benefit|gqom­\ ticket\ benefits|gqom\ ticket\ bene­fit|gqom\ ticket\ bene­fits|gqom⁠\ ticket\ benefit|gqom⁠\ ticket\ benefits|gqom\ ticket\ bene⁠fit|gqom\ ticket\ bene⁠fits|gqom﻿\ ticket\ benefit|gqom﻿\ ticket\ benefits|gqom\ ticket\ bene﻿fit|gqom\ ticket\ bene﻿fits|gqom\ ticket\ benefit\ \&\ perks|gqom\ ticket\ benefits\ \&\ perks|gqom\ ticket\ benefit\ \+\ perks|gqom\ ticket\ benefits\ \+\ perks|gqom\ ticket\ benefit\ \&\ benefits|gqom\ ticket\ benefits\ \&\ benefits|gqom\ ticket\ benefit\ \+\ benefits|gqom\ ticket\ benefits\ \+\ benefits|gqom\ ticket\ benefit\ \&\ extras|gqom\ ticket\ benefits\ \&\ extras|gqom\ ticket\ benefit\ \+\ extras|gqom\ ticket\ benefits\ \+\ extras|plus\ gqom\ ticket\ benefit|plus\ gqom\ ticket\ benefits|plus\ gqom\ ticket\ benefit\ program|plus\ gqom\ ticket\ benefits\ program|also\ gqom\ ticket\ benefit|also\ gqom\ ticket\ benefits|also\ gqom\ ticket\ benefit\ program|also\ gqom\ ticket\ benefits\ program|our\ gqom\ ticket\ benefit\ scheme|our\ gqom\ ticket\ benefits\ scheme|our\ gqom\ ticket\ benefit\ perk|our\ gqom\ ticket\ benefits\ perk|your\ gqom\ ticket\ benefits\ program|your\ gqom\ ticket\ benefits\ plan|your\ gqom\ ticket\ benefit\ package|your\ gqom\ ticket\ benefits\ package|your\ gqom\ ticket\ benefit\ scheme|your\ gqom\ ticket\ benefits\ scheme|your\ gqom\ ticket\ benefit\ perk|your\ gqom\ ticket\ benefits\ perk|the\ gqom\ ticket\ benefits\ program|the\ gqom\ ticket\ benefits\ scheme|the\ gqom\ ticket\ benefits\ perk|a\ gqom\ ticket\ benefits\ scheme|a\ gqom\ ticket\ benefits\ perk|free\ gqom\ ticket\ benefit\ package|free\ gqom\ ticket\ benefits\ package|free\ gqom\ ticket\ benefit\ scheme|free\ gqom\ ticket\ benefits\ scheme|free\ gqom\ ticket\ benefit\ perk|free\ gqom\ ticket\ benefits\ perk|staff\ gqom\ ticket\ benefits\ program|staff\ gqom\ ticket\ benefit\ plan|staff\ gqom\ ticket\ benefits\ plan|staff\ gqom\ ticket\ benefit\ package|staff\ gqom\ ticket\ benefits\ package|staff\ gqom\ ticket\ benefit\ scheme|staff\ gqom\ ticket\ benefits\ scheme|staff\ gqom\ ticket\ benefit\ perk|staff\ gqom\ ticket\ benefits\ perk|employee\ gqom\ ticket\ benefits\ plan|employee\ gqom\ ticket\ benefit\ package|employee\ gqom\ ticket\ benefits\ package|employee\ gqom\ ticket\ benefit\ scheme|employee\ gqom\ ticket\ benefits\ scheme|employee\ gqom\ ticket\ benefit\ perk|employee\ gqom\ ticket\ benefits\ perk|monthly\ gqom\ ticket\ benefit\ scheme|monthly\ gqom\ ticket\ benefits\ scheme|monthly\ gqom\ ticket\ benefit\ perk|monthly\ gqom\ ticket\ benefits\ perk|annual\ gqom\ ticket\ benefits\ program|annual\ gqom\ ticket\ benefits\ plan|annual\ gqom\ ticket\ benefits\ package|annual\ gqom\ ticket\ benefit\ scheme|annual\ gqom\ ticket\ benefits\ scheme|annual\ gqom\ ticket\ benefit\ perk|annual\ gqom\ ticket\ benefits\ perk|generous\ gqom\ ticket\ benefits\ plan|generous\ gqom\ ticket\ benefits\ package|generous\ gqom\ ticket\ benefit\ scheme|generous\ gqom\ ticket\ benefits\ scheme|generous\ gqom\ ticket\ benefit\ perk|generous\ gqom\ ticket\ benefits\ perk|paid\ gqom\ ticket\ benefit\ program|paid\ gqom\ ticket\ benefits\ program|paid\ gqom\ ticket\ benefit\ plan|paid\ gqom\ ticket\ benefits\ plan|paid\ gqom\ ticket\ benefit\ package|paid\ gqom\ ticket\ benefits\ package|paid\ gqom\ ticket\ benefit\ scheme|paid\ gqom\ ticket\ benefits\ scheme|paid\ gqom\ ticket\ benefit\ perk|paid\ gqom\ ticket\ benefits\ perk|includes\ gqom\ ticket\ benefits\ program|includes\ gqom\ ticket\ benefit\ plan|includes\ gqom\ ticket\ benefits\ plan|includes\ gqom\ ticket\ benefit\ package|includes\ gqom\ ticket\ benefits\ package|includes\ gqom\ ticket\ benefit\ scheme|includes\ gqom\ ticket\ benefits\ scheme|includes\ gqom\ ticket\ benefit\ perk|includes\ gqom\ ticket\ benefits\ perk|with\ gqom\ ticket\ benefit\ program|with\ gqom\ ticket\ benefits\ program|with\ gqom\ ticket\ benefit\ plan|with\ gqom\ ticket\ benefits\ plan|with\ gqom\ ticket\ benefit\ package|with\ gqom\ ticket\ benefits\ package|with\ gqom\ ticket\ benefit\ scheme|with\ gqom\ ticket\ benefits\ scheme|with\ gqom\ ticket\ benefit\ perk|with\ gqom\ ticket\ benefits\ perk|gqom\ ticket\ benefit\ for\ fiances|gqom\ ticket\ benefits\ for\ fiances|gqom\ ticket\ benefit\ for\ fiancees|gqom\ ticket\ benefits\ for\ fiancees|gqom\ ticket\ benefit\ for\ roommates|gqom\ ticket\ benefits\ for\ roommates|gqom\ ticket\ benefit\ for\ housemates|gqom\ ticket\ benefits\ for\ housemates|gqom\ ticket\ benefit\ for\ neighbors|gqom\ ticket\ benefits\ for\ neighbors|gqom\ ticket\ benefit\ for\ neighbours|gqom\ ticket\ benefits\ for\ neighbours|gqom\ ticket\ benefit\ for\ guests|gqom\ ticket\ benefits\ for\ guests|gqom\ ticket\ benefit\ for\ visitors|gqom\ ticket\ benefits\ for\ visitors|gqom\ ticket\ benefit\ lounge|gqom\ ticket\ benefits\ lounge|gqom\ ticket\ benefit\ room|gqom\ ticket\ benefits\ room|gqom\ ticket\ benefit\ space|gqom\ ticket\ benefits\ space|gqom\ ticket\ benefit\ area|gqom\ ticket\ benefits\ area|gqom\ ticket\ benefit\ zone|gqom\ ticket\ benefits\ zone|gqom\ ticket\ benefit\ corner|gqom\ ticket\ benefits\ corner|gqom\ ticket\ benefit\ hub|gqom\ ticket\ benefits\ hub|gqom\ ticket\ benefit\ club|gqom\ ticket\ benefits\ club|gqom\ ticket\ benefit\ \$4000|gqom\ ticket\ benefits\ \$4000|gqom\ ticket\ benefit\ worth\ \$4000|gqom\ ticket\ benefits\ worth\ \$4000|gqom\ ticket\ benefit\ up\ to\ \$4000|gqom\ ticket\ benefits\ up\ to\ \$4000|gqom\ ticket\ benefit\ \$725|gqom\ ticket\ benefits\ \$725|gqom\ ticket\ benefit\ \$775|gqom\ ticket\ benefits\ \$775|gqom\ ticket\ benefit\ every\ fortnight|gqom\ ticket\ benefits\ every\ fortnight|gqom\ ticket\ benefit\ fortnightly|gqom\ ticket\ benefits\ fortnightly|gqom\ ticket\ benefit\ biweekly|gqom\ ticket\ benefits\ biweekly|gqom\ ticket\ benefit\ every\ two\ weeks|gqom\ ticket\ benefits\ every\ two\ weeks|gqom\ ticket\ benefit\ every\ two\ months|gqom\ ticket\ benefits\ every\ two\ months|gqom\ ticket\ benefit\~|gqom\ ticket\ benefits\~|gqom\ ticket\ benefit\*|gqom\ ticket\ benefits\*|gqom\ ticket\ benefit\ for\ landlords|gqom\ ticket\ benefits\ for\ landlords|gqom\ ticket\ benefit\ for\ landladies|gqom\ ticket\ benefits\ for\ landladies|gqom\ ticket\ benefit\ for\ tenants|gqom\ ticket\ benefits\ for\ tenants|gqom\ ticket\ benefit\ for\ renters|gqom\ ticket\ benefits\ for\ renters|gqom\ ticket\ benefit\ for\ homeowners|gqom\ ticket\ benefits\ for\ homeowners|gqom\ ticket\ benefit\ for\ residents|gqom\ ticket\ benefits\ for\ residents|gqom\ ticket\ benefit\ for\ occupants|gqom\ ticket\ benefits\ for\ occupants|gqom\ ticket\ benefit\ for\ dwellers|gqom\ ticket\ benefits\ for\ dwellers|gqom\ ticket\ benefit\ for\ lodgers|gqom\ ticket\ benefits\ for\ lodgers|gqom\ ticket\ benefit\ for\ boarders|gqom\ ticket\ benefits\ for\ boarders|gqom\ ticket\ benefit\ arena|gqom\ ticket\ benefits\ arena|gqom\ ticket\ benefit\ stadium|gqom\ ticket\ benefits\ stadium|gqom\ ticket\ benefit\ venue|gqom\ ticket\ benefits\ venue|gqom\ ticket\ benefit\ campus|gqom\ ticket\ benefits\ campus|gqom\ ticket\ benefit\ facility|gqom\ ticket\ benefits\ facility|gqom\ ticket\ benefit\ complex|gqom\ ticket\ benefits\ complex|gqom\ ticket\ benefit\ pavilion|gqom\ ticket\ benefits\ pavilion|gqom\ ticket\ benefit\ terrace|gqom\ ticket\ benefits\ terrace|gqom\ ticket\ benefit\ balcony|gqom\ ticket\ benefits\ balcony|gqom\ ticket\ benefit\ deck|gqom\ ticket\ benefits\ deck|gqom\ ticket\ benefit\ patio|gqom\ ticket\ benefits\ patio|gqom\ ticket\ benefit\ \$4500|gqom\ ticket\ benefits\ \$4500|gqom\ ticket\ benefit\ worth\ \$4500|gqom\ ticket\ benefits\ worth\ \$4500|gqom\ ticket\ benefit\ up\ to\ \$4500|gqom\ ticket\ benefits\ up\ to\ \$4500|gqom\ ticket\ benefit\ \$825|gqom\ ticket\ benefits\ \$825|gqom\ ticket\ benefit\ \$875|gqom\ ticket\ benefits\ \$875|gqom\ ticket\ benefit\ each\ quarter|gqom\ ticket\ benefits\ each\ quarter|gqom\ ticket\ benefit\ per\ quarter|gqom\ ticket\ benefits\ per\ quarter|gqom\ ticket\ benefit\ every\ semester|gqom\ ticket\ benefits\ every\ semester|gqom\ ticket\ benefit\ each\ semester|gqom\ ticket\ benefits\ each\ semester|gqom\ ticket\ benefit\ per\ semester|gqom\ ticket\ benefits\ per\ semester|gqom\ ticket\ benefit\ every\ trimester|gqom\ ticket\ benefits\ every\ trimester|gqom\ ticket\ benefit\^|gqom\ ticket\ benefits\^|gqom\ ticket\ benefit\#|gqom\ ticket\ benefits\#|gqom\ ticket\ benefit@|gqom\ ticket\ benefits@|•gqom\ ticket\ benefit|•gqom\ ticket\ benefits|\*\ gqom\ ticket\ benefit|\*\ gqom\ ticket\ benefits|>\ gqom\ ticket\ benefit|>\ gqom\ ticket\ benefits|—\ gqom\ ticket\ benefit|—\ gqom\ ticket\ benefits|–\ gqom\ ticket\ benefit|–\ gqom\ ticket\ benefits|enjoy\ gqom\ ticket\ benefit|enjoy\ gqom\ ticket\ benefits|enjoy\ gqom\ ticket\ benefit\ program|enjoy\ gqom\ ticket\ benefits\ program|get\ gqom\ ticket\ benefit|get\ gqom\ ticket\ benefits|get\ gqom\ ticket\ benefit\ program|get\ gqom\ ticket\ benefits\ program|receive\ gqom\ ticket\ benefit|receive\ gqom\ ticket\ benefits|receive\ gqom\ ticket\ benefit\ program|receive\ gqom\ ticket\ benefits\ program|offering\ gqom\ ticket\ benefit|offering\ gqom\ ticket\ benefits|offering\ gqom\ ticket\ benefit\ program|offering\ gqom\ ticket\ benefits\ program|providing\ gqom\ ticket\ benefit|providing\ gqom\ ticket\ benefits|providing\ gqom\ ticket\ benefit\ program|providing\ gqom\ ticket\ benefits\ program|featuring\ gqom\ ticket\ benefit|featuring\ gqom\ ticket\ benefits|featuring\ gqom\ ticket\ benefit\ program|featuring\ gqom\ ticket\ benefits\ program|gqom\ ticket\ benefit\ \&\ rewards|gqom\ ticket\ benefits\ \&\ rewards|gqom\ ticket\ benefit\ \+\ rewards|gqom\ ticket\ benefits\ \+\ rewards|gqom\ ticket\ benefit\ \&\ savings|gqom\ ticket\ benefits\ \&\ savings|gqom\ ticket\ benefit\ \+\ savings|gqom\ ticket\ benefits\ \+\ savings|gqom\ ticket\ benefit\ \&\ discounts|gqom\ ticket\ benefits\ \&\ discounts|gqom\ ticket\ benefit\ \+\ discounts|gqom\ ticket\ benefits\ \+\ discounts|‹gqom\ ticket\ benefit›|‹gqom\ ticket\ benefits›|„gqom\ ticket\ benefit“|„gqom\ ticket\ benefits“|〈gqom\ ticket\ benefit〉|〈gqom\ ticket\ benefits〉|​gqom\ ticket\ benefit|​gqom\ ticket\ benefits|gqom\ ticket\ benefit​|gqom\ ticket\ benefits​|⁠gqom\ ticket\ benefit|⁠gqom\ ticket\ benefits|gqom\ ticket\ benefit⁠|gqom\ ticket\ benefits⁠|﻿gqom\ ticket\ benefit|﻿gqom\ ticket\ benefits|gqom\ ticket\ benefit﻿|gqom\ ticket\ benefits﻿|great\ gqom\ ticket\ benefit|great\ gqom\ ticket\ benefits|great\ gqom\ ticket\ benefit\ program|discounted\ gqom\ ticket\ benefit|discounted\ gqom\ ticket\ benefits|discounted\ gqom\ ticket\ benefit\ program|employer\-paid\ gqom\ ticket\ benefit|employer\-paid\ gqom\ ticket\ benefits|employer\-paid\ gqom\ ticket\ benefit\ program|company\-paid\ gqom\ ticket\ benefit|company\-paid\ gqom\ ticket\ benefits|company\-paid\ gqom\ ticket\ benefit\ program|exclusive\ gqom\ ticket\ benefit|exclusive\ gqom\ ticket\ benefits|exclusive\ gqom\ ticket\ benefit\ program|premium\ gqom\ ticket\ benefit|premium\ gqom\ ticket\ benefits|premium\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ after\ probation|gqom\ ticket\ benefits\ after\ probation|gqom\ ticket\ benefit\ for\ part\-time\ employees|gqom\ ticket\ benefits\ for\ part\-time\ employees|gqom\ ticket\ benefit\ for\ full\-time\ employees|gqom\ ticket\ benefits\ for\ full\-time\ employees|gqom\ ticket\ benefit\?\?|gqom\ ticket\ benefits\?\?|gqom\ ticket\ benefits!\?|gqom\ ticket\ benefit\ for\ customers|gqom\ ticket\ benefits\ for\ customers|gqom\ ticket\ benefit\ for\ clients|gqom\ ticket\ benefits\ for\ clients|gqom\ ticket\ benefits\ for\ members|gqom\ ticket\ benefit\ for\ subscribers|gqom\ ticket\ benefits\ for\ subscribers|gqom\ ticket\ benefit\ for\ patrons|gqom\ ticket\ benefits\ for\ patrons|gqom\ ticket\ benefit\ for\ shoppers|gqom\ ticket\ benefits\ for\ shoppers|gqom\ ticket\ benefit\ for\ buyers|gqom\ ticket\ benefits\ for\ buyers|gqom\ ticket\ benefit\ for\ users|gqom\ ticket\ benefits\ for\ users|gqom\ ticket\ benefit\ studio|gqom\ ticket\ benefits\ studio|gqom\ ticket\ benefit\ gymnasium|gqom\ ticket\ benefits\ gymnasium|gqom\ ticket\ benefit\ courtyard|gqom\ ticket\ benefits\ courtyard|gqom\ ticket\ benefit\ garden|gqom\ ticket\ benefits\ garden|gqom\ ticket\ benefit\ rooftop|gqom\ ticket\ benefits\ rooftop|gqom\ ticket\ benefit\ clubhouse|gqom\ ticket\ benefits\ clubhouse|gqom\ ticket\ benefit\ lodge|gqom\ ticket\ benefits\ lodge|gqom\ ticket\ benefit\ resort|gqom\ ticket\ benefits\ resort|gqom\ ticket\ benefit\ \$5000|gqom\ ticket\ benefits\ \$5000|gqom\ ticket\ benefit\ worth\ \$5000|gqom\ ticket\ benefits\ worth\ \$5000|gqom\ ticket\ benefit\ up\ to\ \$5000|gqom\ ticket\ benefits\ up\ to\ \$5000|gqom\ ticket\ benefit\ \$925|gqom\ ticket\ benefits\ \$925|gqom\ ticket\ benefit\ \$975|gqom\ ticket\ benefits\ \$975|gqom\ ticket\ benefit\ per\ annum|gqom\ ticket\ benefits\ per\ annum|gqom\ ticket\ benefit\ each\ trimester|gqom\ ticket\ benefits\ each\ trimester|gqom\ ticket\ benefit\ per\ trimester|gqom\ ticket\ benefits\ per\ trimester|gqom\ ticket\ benefit\ every\ academic\ year|gqom\ ticket\ benefits\ every\ academic\ year|gqom\ ticket\ benefit\ each\ academic\ year|gqom\ ticket\ benefits\ each\ academic\ year|claim\ gqom\ ticket\ benefit|claim\ gqom\ ticket\ benefits|redeem\ gqom\ ticket\ benefit|redeem\ gqom\ ticket\ benefits|unlock\ gqom\ ticket\ benefit|unlock\ gqom\ ticket\ benefits|access\ gqom\ ticket\ benefit|access\ gqom\ ticket\ benefits|explore\ gqom\ ticket\ benefit|explore\ gqom\ ticket\ benefits|discover\ gqom\ ticket\ benefit|discover\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ \&\ bonuses|gqom\ ticket\ benefits\ \&\ bonuses|gqom\ ticket\ benefit\ \+\ bonuses|gqom\ ticket\ benefits\ \+\ bonuses|gqom\ ticket\ benefit\ \&\ offers|gqom\ ticket\ benefits\ \&\ offers|gqom\ ticket\ benefit\ \+\ offers|gqom\ ticket\ benefits\ \+\ offers|gqom\ ticket\ benefit\ \&\ deals|gqom\ ticket\ benefits\ \&\ deals|gqom\ ticket\ benefit\ \+\ deals|gqom\ ticket\ benefits\ \+\ deals|《gqom\ ticket\ benefit》|《gqom\ ticket\ benefits》|「gqom\ ticket\ benefit」|「gqom\ ticket\ benefits」|【gqom\ ticket\ benefit】|【gqom\ ticket\ benefits】|gqom\ ticket\ benefit%|gqom\ ticket\ benefits%|amazing\ gqom\ ticket\ benefit|amazing\ gqom\ ticket\ benefits|amazing\ gqom\ ticket\ benefit\ program|wonderful\ gqom\ ticket\ benefit|wonderful\ gqom\ ticket\ benefits|wonderful\ gqom\ ticket\ benefit\ program|outstanding\ gqom\ ticket\ benefit|outstanding\ gqom\ ticket\ benefits|outstanding\ gqom\ ticket\ benefit\ program|exceptional\ gqom\ ticket\ benefit|exceptional\ gqom\ ticket\ benefits|exceptional\ gqom\ ticket\ benefit\ program|special\ gqom\ ticket\ benefit|special\ gqom\ ticket\ benefits|special\ gqom\ ticket\ benefit\ program|unique\ gqom\ ticket\ benefit|unique\ gqom\ ticket\ benefits|unique\ gqom\ ticket\ benefit\ program|\$200\ gqom\ ticket\ benefit|\$200\ gqom\ ticket\ benefits|\$500\ gqom\ ticket\ benefit|\$500\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ up\ to\ \$500|gqom\ ticket\ benefits\ up\ to\ \$500|gqom\ ticket\ benefit\ on\ fridays|gqom\ ticket\ benefits\ on\ fridays|gqom\ ticket\ benefit\ on\ weekends|gqom\ ticket\ benefits\ on\ weekends|gqom\ ticket\ benefit\ every\ friday|gqom\ ticket\ benefit\ each\ friday|gqom\ ticket\ benefit\ for\ athletes|gqom\ ticket\ benefits\ for\ athletes|gqom\ ticket\ benefit\ for\ players|gqom\ ticket\ benefits\ for\ players|gqom\ ticket\ benefit\ for\ coaches|gqom\ ticket\ benefits\ for\ coaches|gqom\ ticket\ benefit\ for\ referees|gqom\ ticket\ benefits\ for\ referees|gqom\ ticket\ benefit\ for\ spectators|gqom\ ticket\ benefits\ for\ spectators|gqom\ ticket\ benefit\ for\ fans|gqom\ ticket\ benefits\ for\ fans|gqom\ ticket\ benefit\ for\ supporters|gqom\ ticket\ benefits\ for\ supporters|gqom\ ticket\ benefit\ field|gqom\ ticket\ benefits\ field|gqom\ ticket\ benefit\ court|gqom\ ticket\ benefits\ court|gqom\ ticket\ benefit\ pitch|gqom\ ticket\ benefits\ pitch|gqom\ ticket\ benefit\ rink|gqom\ ticket\ benefits\ rink|gqom\ ticket\ benefit\ pool|gqom\ ticket\ benefits\ pool|gqom\ ticket\ benefit\ track|gqom\ ticket\ benefits\ track|gqom\ ticket\ benefit\ trail|gqom\ ticket\ benefits\ trail|gqom\ ticket\ benefit\ beach|gqom\ ticket\ benefits\ beach|gqom\ ticket\ benefit\ \$5500|gqom\ ticket\ benefits\ \$5500|gqom\ ticket\ benefit\ worth\ \$5500|gqom\ ticket\ benefits\ worth\ \$5500|gqom\ ticket\ benefit\ up\ to\ \$5500|gqom\ ticket\ benefits\ up\ to\ \$5500|gqom\ ticket\ benefit\ \$1025|gqom\ ticket\ benefits\ \$1025|gqom\ ticket\ benefit\ \$1075|gqom\ ticket\ benefits\ \$1075|gqom\ ticket\ benefit\ each\ season|gqom\ ticket\ benefits\ each\ season|gqom\ ticket\ benefit\ per\ season|gqom\ ticket\ benefits\ per\ season|gqom\ ticket\ benefit\ every\ term|gqom\ ticket\ benefits\ every\ term|gqom\ ticket\ benefit\ each\ term|gqom\ ticket\ benefits\ each\ term|gqom\ ticket\ benefit\ per\ term|gqom\ ticket\ benefits\ per\ term|join\ gqom\ ticket\ benefit|join\ gqom\ ticket\ benefits|try\ gqom\ ticket\ benefit|try\ gqom\ ticket\ benefits|book\ gqom\ ticket\ benefit|book\ gqom\ ticket\ benefits|reserve\ gqom\ ticket\ benefit|reserve\ gqom\ ticket\ benefits|schedule\ gqom\ ticket\ benefit|schedule\ gqom\ ticket\ benefits|attend\ gqom\ ticket\ benefit|attend\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ \&\ prizes|gqom\ ticket\ benefits\ \&\ prizes|gqom\ ticket\ benefit\ \+\ prizes|gqom\ ticket\ benefits\ \+\ prizes|gqom\ ticket\ benefit\ \&\ gifts|gqom\ ticket\ benefits\ \&\ gifts|gqom\ ticket\ benefit\ \+\ gifts|gqom\ ticket\ benefits\ \+\ gifts|gqom\ ticket\ benefit\ \&\ treats|gqom\ ticket\ benefits\ \&\ treats|gqom\ ticket\ benefit\ \+\ treats|gqom\ ticket\ benefits\ \+\ treats|〔gqom\ ticket\ benefit〕|〔gqom\ ticket\ benefits〕|『gqom\ ticket\ benefit』|『gqom\ ticket\ benefits』|gqom\ ticket\ benefit_|gqom\ ticket\ benefits_|gqom\ ticket\ benefit>|gqom\ ticket\ benefits>|our\ weekly\ gqom\ ticket\ benefit|our\ weekly\ gqom\ ticket\ benefits|our\ monthly\ gqom\ ticket\ benefit|our\ monthly\ gqom\ ticket\ benefits|gqom\ ticket\ benefits\ of\ \$75|weekly\ gqom\ ticket\ benefits\ package|gqom\ ticket\ benefit\ for\ casual\ staff|gqom\ ticket\ benefits\ for\ casual\ staff|gqom\ ticket\ benefit\ for\ agency\ staff|gqom\ ticket\ benefits\ for\ agency\ staff|gqom\ ticket\ benefit\ for\ associates|gqom\ ticket\ benefits\ for\ associates|gqom\ ticket\ benefit\ for\ consultants|gqom\ ticket\ benefits\ for\ consultants|gqom\ ticket\ benefit\ for\ bar\ staff|gqom\ ticket\ benefits\ for\ bar\ staff|gqom\ ticket\ benefit\ for\ leadership|gqom\ ticket\ benefits\ for\ leadership|gqom\ ticket\ benefit\ for\ supervisors|gqom\ ticket\ benefits\ for\ supervisors|gqom\ ticket\ benefit\ of\ 200\ dollars|gqom\ ticket\ benefits\ of\ 200\ dollars|gqom\ ticket\ benefit\ for\ employees\ only|gqom\ ticket\ benefits\ for\ employees\ only|gqom\ ticket\ benefit\ up\ to\ \$50|gqom\ ticket\ benefits\ up\ to\ \$50|gqom\ ticket\ benefit\ \$50|gqom\ ticket\ benefits\ \$50|gqom\ ticket\ benefit\ \-\ free|gqom\ ticket\ benefits\ \-\ free|gqom\ ticket\ benefit\ starting\ now|gqom\ ticket\ benefits\ starting\ now|unlimited\ gqom\ ticket\ benefit|unlimited\ gqom\ ticket\ benefits|unlimited\ gqom\ ticket\ benefit\ program|full\ gqom\ ticket\ benefit|full\ gqom\ ticket\ benefits|full\ gqom\ ticket\ benefit\ program|comprehensive\ gqom\ ticket\ benefit|comprehensive\ gqom\ ticket\ benefits|comprehensive\ gqom\ ticket\ benefit\ program|onsite\ gqom\ ticket\ benefit|onsite\ gqom\ ticket\ benefits|onsite\ gqom\ ticket\ benefit\ program|on\-site\ gqom\ ticket\ benefit|on\-site\ gqom\ ticket\ benefits|on\-site\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ programme|gqom\ ticket\ benefits\ programme|gqom\ ticket\ benefit\ programmes|gqom\ ticket\ benefit\ \(annual\)|gqom\ ticket\ benefits\ \(annual\)|gqom\ ticket\ benefit\ covered|gqom\ ticket\ benefits\ covered|gqom\ ticket\ benefit\ upon\ joining|gqom\ ticket\ benefits\ upon\ joining|gqom\ ticket\ benefit\ on\ joining|gqom\ ticket\ benefit\ when\ you\ join|gqom\ ticket\ benefit\ program:|gqom\ ticket\ benefit\ program\?|gqom\ ticket\ benefits\ program:|\*\*gqom\ ticket\ benefit\ program\*\*|\*gqom\ ticket\ benefit\ program\*|gqom\ ticket\ benefit\ deals|gqom\ ticket\ benefit\ offers|gqom\ ticket\ benefits\ deals|gqom\ ticket\ benefits\ offers|gqom\ ticket\ benefit\ included\?|gqom\ ticket\ benefits\ included\?|gqom\ ticket\ benefit\ guaranteed|gqom\ ticket\ benefits\ guaranteed|gqom\ ticket\ benefit\ on\ us|gqom\ ticket\ benefits\ on\ us|gqom\ ticket\ benefit\ too|gqom\ ticket\ benefits\ too|gqom\ ticket\ benefit\ in\ pay|gqom\ ticket\ benefits\ in\ pay|gqom\ ticket\ benefit\ \(level\ 2\)|gqom\ ticket\ benefits\ \(level\ 2\)|gqom\ ticket\ benefit\ level\ 2|gqom\ ticket\ benefits\ level\ 2|gqom\ ticket\ benefit\ \(level\ 3\)|gqom\ ticket\ benefit\ level\ 3|gqom\ ticket\ benefit\ \(optional\)|gqom\ ticket\ benefits\ \(optional\)|gqom\ ticket\ benefit\ \(voluntary\)|gqom\ ticket\ benefits\ \(voluntary\)|gqom\ ticket\ benefit\ \(elective\)|gqom\ ticket\ benefits\ \(elective\)|gqom\ ticket\ benefit\ \(extra\)|gqom\ ticket\ benefits\ \(extra\)|gqom\ ticket\ benefit\ \(bonus\)|gqom\ ticket\ benefits\ \(bonus\)|gqom\ ticket\ benefit\ \(additional\)|gqom\ ticket\ benefits\ \(additional\)|gqom\ ticket\ benefit\ \(available\)|gqom\ ticket\ benefits\ \(available\)|gqom\ ticket\ benefit\ \(offered\)|gqom\ ticket\ benefits\ \(offered\)|gqom\ ticket\ benefit\ \(provided\)|gqom\ ticket\ benefits\ \(provided\)|gqom\ ticket\ benefit\ \(complimentary\)|gqom\ ticket\ benefits\ \(complimentary\)|gqom\ ticket\ benefit\ \(free\ of\ charge\)|gqom\ ticket\ benefits\ \(free\ of\ charge\)|gqom\ ticket\ benefit\ \(at\ no\ cost\)|gqom\ ticket\ benefits\ \(at\ no\ cost\)|gqom\ ticket\ benefit\ \(where\ applicable\)|gqom\ ticket\ benefits\ \(where\ applicable\)|gqom\ ticket\ benefit\ \(subject\ to\ availability\)|gqom\ ticket\ benefits\ \(subject\ to\ availability\)|gqom\ ticket\ benefit\ \(terms\ apply\)|gqom\ ticket\ benefits\ \(terms\ apply\)|gqom\ ticket\ benefit\ optional|gqom\ ticket\ benefits\ optional|optional\ gqom\ ticket\ benefit|optional\ gqom\ ticket\ benefits|gqom\ ticket\ optional\ benefit|gqom\ ticket\ optional\ benefits|gqom\ ticket\ benefit\ as\ an\ extra|gqom\ ticket\ benefits\ as\ an\ extra|gqom\ ticket\ benefit\ as\ a\ bonus|gqom\ ticket\ benefits\ as\ a\ bonus|gqom\ ticket\ benefit\ where\ applicable|gqom\ ticket\ benefits\ where\ applicable|gqom\ ticket\ benefit\ subject\ to\ availability|gqom\ ticket\ benefits\ subject\ to\ availability|gqom\ ticket\ benefit\ terms\ apply|gqom\ ticket\ benefits\ terms\ apply|gqom\ ticket\ benefit\ at\ no\ extra\ cost|gqom\ ticket\ benefits\ at\ no\ extra\ cost|gqom\ ticket\ benefit\ free\ of\ charge|gqom\ ticket\ benefits\ free\ of\ charge|gqom\ ticket\ benefit\ at\ no\ charge|gqom\ ticket\ benefits\ at\ no\ charge|gqom\ ticket\ benefit\ as\ part\ of\ compensation|gqom\ ticket\ benefits\ as\ part\ of\ compensation|gqom\ ticket\ benefit\ available\ now|gqom\ ticket\ benefits\ available\ now|gqom\ ticket\ benefit\ to\ employees|gqom\ ticket\ benefits\ to\ employees|gqom\ ticket\ benefit\ offering|gqom\ ticket\ benefits\ offering|gqom\ ticket\ benefit\ as\ well|gqom\ ticket\ benefits\ as\ well|gqom\ ticket\ benefit\ daily|gqom\ ticket\ benefits\ daily|gqom\ ticket\ benefit\ at\ work|gqom\ ticket\ benefits\ at\ work|gqom\ ticket\ benefit\ on\ site|gqom\ ticket\ benefits\ on\ site|gqom\ ticket\ benefit\ program\ at\ work|gqom\ ticket\ benefit\ program\ on\ site|gqom\ ticket\ benefit—included|gqom\ ticket\ benefits—included|gqom\ ticket\ benefit\ \&\ program|gqom\ ticket\ benefits\ \&\ program|gqom\ ticket\ benefit\ \(no\ cost\)|gqom\ ticket\ benefits\ \(no\ cost\)|gqom\ ticket\ benefit\ for\ the\ season|gqom\ ticket\ benefits\ for\ the\ season|gqom\ ticket\ benefit\ annual|gqom\ ticket\ benefits\ annual|eligible\ for\ gqom\ ticket\ benefit|eligible\ for\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ eligible|gqom\ ticket\ benefits\ eligible|free\ gqom\ ticket\ benefit\ \(optional\)|free\ gqom\ ticket\ benefits\ \(optional\)|gqom\ ticket\ benefit\ \(perk\)|gqom\ ticket\ benefits\ \(perk\)|gqom\ ticket\ benefit\ \(yearly\)|gqom\ ticket\ benefits\ \(yearly\)|gqom\ ticket\ benefit\ \(seasonal\)|gqom\ ticket\ benefits\ \(seasonal\)|gqom\ ticket\ benefit\ \(unlimited\)|gqom\ ticket\ benefits\ \(unlimited\)|gqom\ ticket\ benefit\ \(for\ all\)|gqom\ ticket\ benefits\ \(for\ all\)|gqom\ ticket\ benefit\ \(season\)|gqom\ ticket\ benefits\ \(season\)|gqom\ ticket\ benefit\ for\ cousin|gqom\ ticket\ benefits\ for\ cousin|gqom\ ticket\ benefit\ for\ son|gqom\ ticket\ benefits\ for\ son|gqom\ ticket\ benefit\ for\ daughter|gqom\ ticket\ benefits\ for\ daughter|gqom\ ticket\ benefit\ for\ brother|gqom\ ticket\ benefits\ for\ brother|gqom\ ticket\ benefit\ for\ sister|gqom\ ticket\ benefits\ for\ sister|gqom\ ticket\ benefit\ for\ husband|gqom\ ticket\ benefits\ for\ husband|gqom\ ticket\ benefit\ for\ wife|gqom\ ticket\ benefits\ for\ wife|gqom\ ticket\ benefit\ for\ niece|gqom\ ticket\ benefits\ for\ niece|gqom\ ticket\ benefit\ for\ nephew|gqom\ ticket\ benefits\ for\ nephew|gqom\ ticket\ benefit\ for\ uncle|gqom\ ticket\ benefits\ for\ uncle|gqom\ ticket\ benefit\ for\ aunt|gqom\ ticket\ benefits\ for\ aunt|gqom\ ticket\ benefit\ for\ grandchild|gqom\ ticket\ benefits\ for\ grandchild|gqom\ ticket\ benefit\ for\ sibling|gqom\ ticket\ benefits\ for\ sibling|gqom\ ticket\ benefit\ for\ parent|gqom\ ticket\ benefits\ for\ parent|gqom\ ticket\ benefit\ for\ mother|gqom\ ticket\ benefits\ for\ mother|gqom\ ticket\ benefit\ for\ father|gqom\ ticket\ benefits\ for\ father|gqom\ ticket\ benefit\ for\ child|gqom\ ticket\ benefits\ for\ child|gqom\ ticket\ benefit\ for\ spouse|gqom\ ticket\ benefits\ for\ spouse|gqom\ ticket\ benefit\ for\ partner|gqom\ ticket\ benefits\ for\ partner|gqom\ ticket\ benefit\ for\ dependent|gqom\ ticket\ benefits\ for\ dependent|gqom\ ticket\ benefit\ for\ retiree|gqom\ ticket\ benefits\ for\ retiree|gqom\ ticket\ benefit\ for\ veteran|gqom\ ticket\ benefits\ for\ veteran|gqom\ ticket\ benefit\ for\ senior|gqom\ ticket\ benefits\ for\ senior|gqom\ ticket\ benefit\ for\ grandparent|gqom\ ticket\ benefits\ for\ grandparent|gqom\ ticket\ benefit\ for\ toddler|gqom\ ticket\ benefits\ for\ toddler|gqom\ ticket\ benefit\ for\ infant|gqom\ ticket\ benefits\ for\ infant|gqom\ ticket\ benefit\ for\ baby|gqom\ ticket\ benefits\ for\ baby|gqom\ ticket\ benefit\ for\ teen|gqom\ ticket\ benefits\ for\ teen|gqom\ ticket\ benefit\ for\ teenager|gqom\ ticket\ benefits\ for\ teenager|gqom\ ticket\ benefit\ for\ adult|gqom\ ticket\ benefits\ for\ adult|gqom\ ticket\ benefit\ for\ woman|gqom\ ticket\ benefits\ for\ woman|gqom\ ticket\ benefit\ for\ man|gqom\ ticket\ benefits\ for\ man|gqom\ ticket\ benefit\ for\ girl|gqom\ ticket\ benefits\ for\ girl|gqom\ ticket\ benefit\ for\ boy|gqom\ ticket\ benefits\ for\ boy|gqom\ ticket\ benefit\ for\ your\ family|gqom\ ticket\ benefits\ for\ your\ family|gqom\ ticket\ benefit\ for\ family|gqom\ ticket\ benefits\ for\ family|gqom\ ticket\ benefit\ for\ your\ friends|gqom\ ticket\ benefits\ for\ your\ friends|gqom\ ticket\ benefit\ program\ included|gqom\ ticket\ benefits\ program\ included|gqom\ ticket\ benefit\ package\ included|gqom\ ticket\ benefits\ package\ included|gqom\ ticket\ benefit\ plan\ included|gqom\ ticket\ benefits\ plan\ included|gqom\ ticket\ benefit\ for\ coworkers|gqom\ ticket\ benefits\ for\ coworkers|gqom\ ticket\ benefit\ for\ co\-workers|gqom\ ticket\ benefits\ for\ co\-workers|gqom\ ticket\ benefit\ for\ coworker|gqom\ ticket\ benefits\ for\ coworker|gqom\ ticket\ benefit\ tomorrow|gqom\ ticket\ benefits\ tomorrow|gqom\ ticket\ benefit\ forever|gqom\ ticket\ benefits\ forever|gqom\ ticket\ benefit\ plus|gqom\ ticket\ benefits\ plus|gqom\ ticket\ benefit\ tonight|gqom\ ticket\ benefits\ tonight|gqom\ ticket\ benefit\ always|gqom\ ticket\ benefits\ always|gqom\ ticket\ benefit\ gym|gqom\ ticket\ benefits\ gym|gqom\ ticket\ benefit\ \(gym\)|gqom\ ticket\ benefits\ \(gym\)|gqom\ ticket\ benefit\ for\ friend|gqom\ ticket\ benefits\ for\ friend|gqom\ ticket\ benefit\ for\ friends|gqom\ ticket\ benefits\ for\ friends|gqom\ ticket\ benefit\ for\ grandma|gqom\ ticket\ benefits\ for\ grandma|gqom\ ticket\ benefit\ for\ grandpa|gqom\ ticket\ benefits\ for\ grandpa|gqom\ ticket\ benefit\ for\ roommate|gqom\ ticket\ benefits\ for\ roommate|gqom\ ticket\ benefit\ for\ boyfriend|gqom\ ticket\ benefits\ for\ boyfriend|gqom\ ticket\ benefit\ for\ girlfriend|gqom\ ticket\ benefits\ for\ girlfriend|gqom\ ticket\ benefit\ of\ \$650|gqom\ ticket\ benefits\ of\ \$650|gqom\ ticket\ benefit\ worth\ \$650|gqom\ ticket\ benefits\ worth\ \$650|gqom\ ticket\ benefit\ up\ to\ \$650|gqom\ ticket\ benefits\ up\ to\ \$650|gqom\ ticket\ benefit\ \$650|gqom\ ticket\ benefits\ \$650|gqom\ ticket\ benefit\ of\ \$750|gqom\ ticket\ benefits\ of\ \$750|gqom\ ticket\ benefit\ worth\ \$750|gqom\ ticket\ benefits\ worth\ \$750|gqom\ ticket\ benefit\ up\ to\ \$750|gqom\ ticket\ benefits\ up\ to\ \$750|gqom\ ticket\ benefit\ \$750|gqom\ ticket\ benefits\ \$750|gqom\ ticket\ benefit\ of\ \$850|gqom\ ticket\ benefits\ of\ \$850|gqom\ ticket\ benefit\ worth\ \$850|gqom\ ticket\ benefits\ worth\ \$850|gqom\ ticket\ benefit\ up\ to\ \$850|gqom\ ticket\ benefits\ up\ to\ \$850|gqom\ ticket\ benefit\ \$850|gqom\ ticket\ benefits\ \$850|gqom\ ticket\ benefit\ \(pool\)|gqom\ ticket\ benefits\ \(pool\)|gqom\ ticket\ benefit\ \(court\)|gqom\ ticket\ benefits\ \(court\)|gqom\ ticket\ benefit\ \(field\)|gqom\ ticket\ benefits\ \(field\)|gqom\ ticket\ benefit\ \(track\)|gqom\ ticket\ benefits\ \(track\)|gqom\ ticket\ benefit\ \(rink\)|gqom\ ticket\ benefits\ \(rink\)|gqom\ ticket\ benefit\ \(studio\)|gqom\ ticket\ benefits\ \(studio\)|gqom\ ticket\ benefit"|gqom\ ticket\ benefits"|gqom\ ticket\ benefit'|gqom\ ticket\ benefits'|gqom\ ticket\ benefit\]|gqom\ ticket\ benefits\]|gqom\ ticket\ benefit\}|gqom\ ticket\ benefits\}|gqom\ ticket\ benefit”|gqom\ ticket\ benefits”|gqom\ ticket\ benefit’|gqom\ ticket\ benefits’|gqom\ ticket\ benefit»|gqom\ ticket\ benefits»|employer\ gqom\ ticket\ benefit|employer\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ paid|gqom\ ticket\ benefits\ paid|gqom\ ticket\ benefit\ quarterly|gqom\ ticket\ benefits\ quarterly|gqom\ ticket\ benefit\ 2x\ a\ month|gqom\ ticket\ benefits\ 2x\ a\ month|gqom\ ticket\ benefit\ 2x\ per\ month|gqom\ ticket\ benefits\ 2x\ per\ month|gqom\ ticket\ benefit\ 2x\ monthly|gqom\ ticket\ benefits\ 2x\ monthly|\-\ gqom\ ticket\ benefit|\-\ gqom\ ticket\ benefits|•\ gqom\ ticket\ benefit|•\ gqom\ ticket\ benefits|·\ gqom\ ticket\ benefit|·\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ —|gqom\ ticket\ benefits\ —|gqom\ ticket\ benefit\ •|gqom\ ticket\ benefits\ •|gqom\ ticket\ benefit\ \(sauna\)|gqom\ ticket\ benefits\ \(sauna\)|gqom\ ticket\ benefit\ \(spa\)|gqom\ ticket\ benefits\ \(spa\)|gqom\ ticket\ benefit\ sauna|gqom\ ticket\ benefits\ sauna|gqom\ ticket\ benefit\ spa|gqom\ ticket\ benefits\ spa|gqom\ ticket\ benefit\ for\ pets|gqom\ ticket\ benefits\ for\ pets|gqom\ ticket\ benefit\ for\ pet|gqom\ ticket\ benefits\ for\ pet|gqom\ ticket\ benefit\ plus\ perks|gqom\ ticket\ benefits\ plus\ perks|gqom\ ticket\ benefit\ plus\ benefits|gqom\ ticket\ benefits\ plus\ benefits|gqom\ ticket\ benefit\ plus\ extras|gqom\ ticket\ benefits\ plus\ extras|gqom\ ticket\ benefit\ plus\ rewards|gqom\ ticket\ benefits\ plus\ rewards|gqom\ ticket\ benefit\ plus\ bonuses|gqom\ ticket\ benefits\ plus\ bonuses|gqom\ ticket\ benefit\ of\ \$450|gqom\ ticket\ benefits\ of\ \$450|gqom\ ticket\ benefit\ worth\ \$450|gqom\ ticket\ benefits\ worth\ \$450|gqom\ ticket\ benefit\ up\ to\ \$450|gqom\ ticket\ benefits\ up\ to\ \$450|gqom\ ticket\ benefit\ \$450|gqom\ ticket\ benefits\ \$450|gqom\ ticket\ benefit\ of\ \$550|gqom\ ticket\ benefits\ of\ \$550|gqom\ ticket\ benefit\ worth\ \$550|gqom\ ticket\ benefits\ worth\ \$550|gqom\ ticket\ benefit\ up\ to\ \$550|gqom\ ticket\ benefits\ up\ to\ \$550|gqom\ ticket\ benefit\ \$550|gqom\ ticket\ benefits\ \$550|gqom\ ticket\ benefit\ of\ \$350|gqom\ ticket\ benefits\ of\ \$350|gqom\ ticket\ benefit\ worth\ \$350|gqom\ ticket\ benefits\ worth\ \$350|gqom\ ticket\ benefit\ up\ to\ \$350|gqom\ ticket\ benefits\ up\ to\ \$350|gqom\ ticket\ benefit\ \$350|gqom\ ticket\ benefits\ \$350|\$350\ gqom\ ticket\ benefit|\$350\ gqom\ ticket\ benefits|up\ to\ \$350\ gqom\ ticket\ benefit|up\ to\ \$350\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ of\ \$1050|gqom\ ticket\ benefits\ of\ \$1050|gqom\ ticket\ benefit\ worth\ \$1050|gqom\ ticket\ benefits\ worth\ \$1050|gqom\ ticket\ benefit\ up\ to\ \$1050|gqom\ ticket\ benefits\ up\ to\ \$1050|gqom\ ticket\ benefit\ \$1050|gqom\ ticket\ benefits\ \$1050|\$1050\ gqom\ ticket\ benefit|\$1050\ gqom\ ticket\ benefits|up\ to\ \$1050\ gqom\ ticket\ benefit|up\ to\ \$1050\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ for\ dogs|gqom\ ticket\ benefits\ for\ dogs|gqom\ ticket\ benefit\ for\ cats|gqom\ ticket\ benefits\ for\ cats|gqom\ ticket\ benefit\ for\ pet\ owners|gqom\ ticket\ benefits\ for\ pet\ owners|gqom\ ticket\ benefit\ \(dogs\)|gqom\ ticket\ benefits\ \(dogs\)|gqom\ ticket\ benefit\ \(cats\)|gqom\ ticket\ benefits\ \(cats\)|gqom\ ticket\ benefit\ 3x\ a\ month|gqom\ ticket\ benefits\ 3x\ a\ month|gqom\ ticket\ benefit\ 3x\ per\ month|gqom\ ticket\ benefits\ 3x\ per\ month|gqom\ ticket\ benefit\ 3x\ monthly|gqom\ ticket\ benefits\ 3x\ monthly|gqom\ ticket\ benefit\ twice\ per\ month|gqom\ ticket\ benefits\ twice\ per\ month|gqom\ ticket\ benefit\ once\ per\ month|gqom\ ticket\ benefits\ once\ per\ month|gqom\ ticket\ benefit\ for\ teams|gqom\ ticket\ benefits\ for\ teams|gqom\ ticket\ benefit\ for\ the\ teams|gqom\ ticket\ benefits\ for\ the\ teams|gqom\ ticket\ benefit\ payment|gqom\ ticket\ benefits\ payment|gqom\ ticket\ benefit\ payments|gqom\ ticket\ benefits\ payments|gqom\ ticket\ benefit\ contribution|gqom\ ticket\ benefits\ contribution|gqom\ ticket\ benefit\ contributions|gqom\ ticket\ benefits\ contributions|gqom\ ticket\ benefit\ program\ \$400|gqom\ ticket\ benefits\ program\ \$400|gqom\ ticket\ benefit\ package\ \$400|gqom\ ticket\ benefits\ package\ \$400|gqom\ ticket\ benefit\ plan\ \$400|gqom\ ticket\ benefits\ plan\ \$400|gqom\ ticket\ benefit\ program\ worth\ \$400|gqom\ ticket\ benefits\ program\ worth\ \$400|gqom\ ticket\ benefit\ package\ worth\ \$400|gqom\ ticket\ benefits\ package\ worth\ \$400|free\ gqom\ ticket\ benefit\ \$400|free\ gqom\ ticket\ benefits\ \$400|gqom\ ticket\ benefit\ for\ staff\?|gqom\ ticket\ benefits\ for\ staff\?|gqom\ ticket\ benefit\ for\ employees\?|gqom\ ticket\ benefits\ for\ employees\?|gqom\ ticket\ benefit\ for\ staff:|gqom\ ticket\ benefits\ for\ staff:|gqom\ ticket\ benefit\ for\ employees:|gqom\ ticket\ benefits\ for\ employees:|gqom\ ticket\ benefit\ for\ team\?|gqom\ ticket\ benefits\ for\ team\?|gqom\ ticket\ benefit\ for\ teams\?|gqom\ ticket\ benefits\ for\ teams\?|gqom\ ticket\ benefits\ for\ directors|gqom\ ticket\ benefits\ on\ joining|the\ gqom\ ticket\ benefits\ for\ employees|gqom\ ticket\ benefits\ package\ provided|gqom\ ticket\ benefits\ for\ gig\ workers|gqom\ ticket\ benefits\ worth\ \$200|gqom\ ticket\ benefits\ program\ on\ site|gqom\ ticket\ benefit\ \$250|gqom\ ticket\ benefit\ for\ ferrets|gqom\ ticket\ benefits\ for\ ferrets|gqom\ ticket\ benefit\ administration|gqom\ ticket\ benefits\ administration|gqom\ ticket\ benefit\ provided\ monthly|gqom\ ticket\ benefits\ provided\ monthly|gqom\ ticket\ benefits\ for\ nurses|gqom\ ticket\ benefits\ for\ drivers|gqom\ ticket\ benefit\ for\ all\ nurses|gqom\ ticket\ benefits\ for\ all\ nurses|gqom\ ticket\ benefit\ of\ \$12345|gqom\ ticket\ benefits\ of\ \$12345|gqom\ ticket\ benefit\ worth\ \$12345|gqom\ ticket\ benefits\ worth\ \$12345|gqom\ ticket\ benefit\ up\ to\ \$12345|gqom\ ticket\ benefits\ up\ to\ \$12345|gqom\ ticket\ benefit\ \$12345|gqom\ ticket\ benefits\ \$12345|\$12345\ gqom\ ticket\ benefit|\$12345\ gqom\ ticket\ benefits|up\ to\ \$12345\ gqom\ ticket\ benefit|up\ to\ \$12345\ gqom\ ticket\ benefits|a\ gqom\-ticket\-benefits|a\ gqom\-ticket\-benefit\ program|a\ gqom\-ticket\-benefits\ program|a\ gqom\-ticket\-benefit\ plan|a\ gqom\-ticket\-benefits\ plan|a\ gqom\-ticket\-benefit\ package|a\ gqom\-ticket\-benefits\ package|the\ gqom\-ticket\-benefit\ program|the\ gqom\-ticket\-benefits\ program|the\ gqom\-ticket\-benefit\ plan|the\ gqom\-ticket\-benefits\ plan|the\ gqom\-ticket\-benefit\ package|the\ gqom\-ticket\-benefits\ package|complimentary\ gqom\ ticket\ benefit\ for\ volunteers|complimentary\ gqom\ ticket\ benefits\ for\ volunteers|complimentary\ gqom\ ticket\ benefit\ for\ dependents|complimentary\ gqom\ ticket\ benefits\ for\ dependents|complimentary\ gqom\ ticket\ benefit\ for\ staff|complimentary\ gqom\ ticket\ benefits\ for\ staff|complimentary\ gqom\ ticket\ benefit\ for\ employees|complimentary\ gqom\ ticket\ benefits\ for\ employees|complimentary\ gqom\-ticket\-benefit|complimentary\ gqom\-ticket\-benefits|yearly\ gqom\ ticket\ benefit\ for\ volunteers|yearly\ gqom\ ticket\ benefits\ for\ volunteers|yearly\ gqom\ ticket\ benefit\ for\ dependents|yearly\ gqom\ ticket\ benefits\ for\ dependents|yearly\ gqom\ ticket\ benefit\ for\ staff|yearly\ gqom\ ticket\ benefits\ for\ staff|yearly\ gqom\ ticket\ benefit\ for\ employees|yearly\ gqom\ ticket\ benefits\ for\ employees|yearly\ gqom\-ticket\-benefit|yearly\ gqom\-ticket\-benefits|gqom\ ticket\ benefit\ for\ all\ volunteers|gqom\ ticket\ benefits\ for\ all\ volunteers|gqom\ ticket\ benefit\ for\ all\ dependents|gqom\ ticket\ benefits\ for\ all\ dependents|gqom\ ticket\ benefit\ program\ for\ volunteers|gqom\ ticket\ benefits\ program\ for\ volunteers|gqom\ ticket\ benefit\ program\ for\ dependents|gqom\ ticket\ benefits\ program\ for\ dependents|gqom\ ticket\ benefit\ plan\ for\ volunteers|gqom\ ticket\ benefits\ plan\ for\ volunteers|gqom\ ticket\ benefit\ plan\ for\ dependents|gqom\ ticket\ benefits\ plan\ for\ dependents|the\ gqom\ ticket\-benefit|free\ gqom\-ticket\-benefit|free\ gqom\-ticket\-benefits|monthly\ gqom\-ticket\-benefit|monthly\ gqom\-ticket\-benefits|our\ gqom\-ticket\-benefit|our\ gqom\-ticket\-benefits|your\ gqom\-ticket\-benefit|your\ gqom\-ticket\-benefits|with\ gqom\-ticket\-benefit|with\ gqom\-ticket\-benefits|includes\ gqom\-ticket\-benefit|includes\ gqom\-ticket\-benefits|includes\ a\ gqom\-ticket\-benefit|includes\ a\ gqom\-ticket\-benefits|includes\ the\ gqom\-ticket\-benefit|includes\ the\ gqom\-ticket\-benefits|with\ a\ gqom\-ticket\-benefit|with\ a\ gqom\-ticket\-benefits|with\ the\ gqom\-ticket\-benefit|with\ the\ gqom\-ticket\-benefits|free\ gqom\ ticket\-benefit|free\ gqom\ ticket\-benefits|monthly\ gqom\ ticket\-benefit|monthly\ gqom\ ticket\-benefits|our\ gqom\ ticket\-benefit|our\ gqom\ ticket\-benefits|gqom\-ticket\-benefit\ program|gqom\-ticket\-benefits\ program|free\ gqom\-ticket\-benefit\ program|monthly\ gqom\-ticket\-benefit\ program|gqom\-ticket\-benefit\ plan|gqom\-ticket\-benefits\ plan|free\ gqom\-ticket\-benefit\ plan|monthly\ gqom\-ticket\-benefit\ plan|gqom\-ticket\-benefit\ package|gqom\-ticket\-benefits\ package|free\ gqom\-ticket\-benefit\ package|monthly\ gqom\-ticket\-benefit\ package|\(gqom\-ticket\-benefit\)|\(gqom\-ticket\-benefits\)|\(gqom\ ticket\ benefits\)|\(gqom\-ticket\ benefit\)|\(gqom\-ticket\ benefits\)|gqom\-ticket\-benefit\.\.\.|gqom\-ticket\-benefits\.\.\.|excellent\ gqom\ ticket\ benefit|excellent\ gqom\ ticket\ benefits|excellent\ gqom\-ticket\-benefit|excellent\ gqom\-ticket\-benefits|generous\ gqom\-ticket\-benefit|generous\ gqom\-ticket\-benefits|a\ generous\ gqom\ ticket\ benefit|a\ generous\ gqom\ ticket\ benefits|a\ generous\ gqom\-ticket\-benefit|a\ generous\ gqom\-ticket\-benefits|the\ generous\ gqom\ ticket\ benefit|the\ generous\ gqom\ ticket\ benefits|the\ generous\ gqom\-ticket\-benefit|the\ generous\ gqom\-ticket\-benefits|great\ gqom\-ticket\-benefit|great\ gqom\-ticket\-benefits|fantastic\ gqom\ ticket\ benefit|fantastic\ gqom\ ticket\ benefits|fantastic\ gqom\-ticket\-benefit|fantastic\ gqom\-ticket\-benefits|amazing\ gqom\-ticket\-benefit|amazing\ gqom\-ticket\-benefits|superb\ gqom\ ticket\ benefit|superb\ gqom\ ticket\ benefits|superb\ gqom\-ticket\-benefit|superb\ gqom\-ticket\-benefits|outstanding\ gqom\-ticket\-benefit|outstanding\ gqom\-ticket\-benefits|incredible\ gqom\ ticket\ benefit|incredible\ gqom\ ticket\ benefits|incredible\ gqom\-ticket\-benefit|incredible\ gqom\-ticket\-benefits|gqom\ ticket\ benefit\ provided\ to\ staff|gqom\ ticket\ benefits\ provided\ to\ staff|gqom\ ticket\ benefit\ provided\ to\ employees|gqom\ ticket\ benefits\ provided\ to\ employees|gqom\ ticket\ benefit\ provided\ to\ all\ staff|gqom\ ticket\ benefits\ provided\ to\ all\ staff|gqom\ ticket\ benefit\ provided\ to\ all\ employees|gqom\ ticket\ benefits\ provided\ to\ all\ employees|gqom\ ticket\ benefit\ on\ offer|gqom\ ticket\ benefits\ on\ offer|gqom\ ticket\ benefit\ after\ 30\ days|gqom\ ticket\ benefits\ after\ 30\ days|gqom\ ticket\ benefit\ after\ 60\ days|gqom\ ticket\ benefits\ after\ 60\ days|gqom\ ticket\ benefit\ after\ 90\ days|gqom\ ticket\ benefits\ after\ 90\ days|gqom\ ticket\ benefit\ after\ 3\ months|gqom\ ticket\ benefits\ after\ 3\ months|gqom\ ticket\ benefit\ after\ six\ months|gqom\ ticket\ benefits\ after\ six\ months|gqom\ ticket\ benefits\ worth\ \$500|gqom\ ticket\ benefits\ worth\ \$100|gqom\ ticket\ benefit\ valued\ at\ \$500|gqom\ ticket\ benefits\ valued\ at\ \$500|gqom\ ticket\ benefit\ worth\ 500|gqom\ ticket\ benefits\ worth\ 500|gqom\ ticket\ benefit\ worth\ 500\ dollars|gqom\ ticket\ benefits\ worth\ 500\ dollars|a\ gqom\ ticket\ benefit\ on\ offer|the\ gqom\ ticket\ benefit\ on\ offer|gqom﻿ticket﻿benefit|gqom﻿ticket﻿benefits|gqom\ ticket﻿benefit|gqom\ ticket﻿benefits|gqom﻿ticket\ benefit|plus\ a\ gqom\ ticket\ benefit|plus\ a\ gqom\ ticket\ benefits|plus\ a\ gqom\-ticket\-benefit|plus\ a\ gqom\-ticket\-benefits|also\ a\ gqom\ ticket\ benefit|also\ a\ gqom\ ticket\ benefits|also\ a\ gqom\-ticket\-benefit|also\ a\ gqom\-ticket\-benefits|plus\ the\ gqom\ ticket\ benefit|plus\ the\ gqom\ ticket\ benefits|plus\ the\ gqom\-ticket\-benefit|plus\ the\ gqom\-ticket\-benefits|also\ the\ gqom\ ticket\ benefit|also\ the\ gqom\ ticket\ benefits|also\ the\ gqom\-ticket\-benefit|also\ the\ gqom\-ticket\-benefits|plus\ gqom\-ticket\-benefit|plus\ gqom\-ticket\-benefits|also\ gqom\-ticket\-benefit|also\ gqom\-ticket\-benefits|gqom\ ticket\ benefit\ worth\ up\ to\ \$500|gqom\ ticket\ benefits\ worth\ up\ to\ \$500|gqom\ ticket\ benefit\ worth\ up\ to\ \$100|gqom\ ticket\ benefits\ worth\ up\ to\ \$100|gqom\ ticket\ benefit\ worth\ up\ to\ \$250|gqom\ ticket\ benefits\ worth\ up\ to\ \$250|gqom\ ticket\ benefit\ worth\ up\ to\ \$1000|gqom\ ticket\ benefits\ worth\ up\ to\ \$1000|gqom\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|gqom\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|gqom\ ticket\ benefit\ on\ offer\ now|gqom\ ticket\ benefits\ on\ offer\ now|gqom\ ticket\ benefit\ after\ three\ months|gqom\ ticket\ benefits\ after\ three\ months|gqom\ ticket\ benefit\ after\ 6\ months|gqom\ ticket\ benefits\ after\ 6\ months|gqom\ ticket\ benefit\ after\ one\ year|gqom\ ticket\ benefits\ after\ one\ year|gqom\ ticket\ benefit\ after\ 1\ year|gqom\ ticket\ benefits\ after\ 1\ year|gqom\ ticket\ benefit\ after\ 12\ months|gqom\ ticket\ benefits\ after\ 12\ months|gqom\ ticket\ benefit\ from\ day\ 1|gqom\ ticket\ benefits\ from\ day\ 1|gqom\ ticket\ benefit\ starting\ day\ one|gqom\ ticket\ benefits\ starting\ day\ one|gqom\ ticket\ benefit\ after\ 90\ days\ of\ employment|gqom\ ticket\ benefits\ after\ 90\ days\ of\ employment|gqom\ ticket\ benefit\ provided\ to\ all\ team\ members|gqom\ ticket\ benefits\ provided\ to\ all\ team\ members|gqom\ ticket\ benefits\ for\ all\ team\ members|a\ gqom\ ticket\ benefit\ worth\ \$500|the\ gqom\ ticket\ benefit\ worth\ \$500|a\ gqom\ ticket\ benefits\ on\ offer|the\ gqom\ ticket\ benefits\ on\ offer|a\ gqom\ ticket\ benefit\ on\ offer\ now|the\ gqom\ ticket\ benefit\ on\ offer\ now|plus\ a\ gqom\ ticket\ benefit\ program|also\ a\ gqom\ ticket\ benefit\ program|gqom\ ticket\ benefit\ program\ on\ offer|gqom\ ticket\ benefits\ program\ on\ offer|gqom\ ticket\ benefit\ perk\ on\ offer|gqom\ ticket\ benefits\ perk\ on\ offer|gqom\ ticket\ benefit\ etc|gqom\ ticket\ benefits\ etc|gqom\ ticket\ benefit\ etc\.|gqom\ ticket\ benefits\ etc\.|gqom\ ticket\ benefit\ provided!|gqom\ ticket\ benefits\ provided!|gqom\ ticket\ benefit\ as\ standard|gqom\ ticket\ benefits\ as\ standard|gqom\ ticket\ benefit\ included\ now|gqom\ ticket\ benefits\ included\ now|gqom\ ticket\ benefit\ included\ daily|gqom\ ticket\ benefits\ included\ daily|gqom\ ticket\ benefit\ included\ weekly|gqom\ ticket\ benefits\ included\ weekly|gqom\ ticket\ benefit\ included\ monthly|gqom\ ticket\ benefits\ included\ monthly|gqom\ ticket\ benefit\ included\ today|gqom\ ticket\ benefits\ included\ today|gqom\ ticket\ benefit\ provided\ now|gqom\ ticket\ benefits\ provided\ now|gqom\ ticket\ benefit\ provided\ daily|gqom\ ticket\ benefits\ provided\ daily|gqom\ ticket\ benefit\ provided\ today|gqom\ ticket\ benefits\ provided\ today|a\ gqom\ ticket\ benefit!|a\ gqom\ ticket\ benefits!|the\ gqom\ ticket\ benefit!|a\ gqom\ ticket\ benefit\ included\ now|the\ gqom\ ticket\ benefit\ included\ now|a\ gqom\ ticket\ benefit\ etc|the\ gqom\ ticket\ benefit\ etc|gqom\-ticket\-benefit\ etc|gqom\-ticket\-benefits\ etc|gqom\-ticket\-benefit\ included\ now|gqom\-ticket\-benefits\ included\ now|gqom\ ticket\ benefit\ upon\ hire|gqom\ ticket\ benefits\ upon\ hire|gqom\ ticket\ benefit\ on\ hire|gqom\ ticket\ benefits\ on\ hire|gqom\ ticket\ benefit\ at\ hire|gqom\ ticket\ benefits\ at\ hire|gqom\ ticket\ benefit\ upon\ hiring|gqom\ ticket\ benefits\ upon\ hiring|gqom\ ticket\ benefit\ when\ hired|gqom\ ticket\ benefits\ when\ hired|gqom\ ticket\ benefit\ after\ hiring|gqom\ ticket\ benefits\ after\ hiring|gqom\ ticket\ benefit\ upon\ starting|gqom\ ticket\ benefits\ upon\ starting|gqom\ ticket\ benefit\ on\ starting|gqom\ ticket\ benefits\ on\ starting|gqom\ ticket\ benefit\ upon\ joining\ us|gqom\ ticket\ benefits\ upon\ joining\ us|gqom\ ticket\ benefit\ upon\ employment|gqom\ ticket\ benefits\ upon\ employment|gqom\ ticket\ benefit\ on\ employment|gqom\ ticket\ benefits\ on\ employment|gqom\ ticket\ benefit\ from\ hire|gqom\ ticket\ benefits\ from\ hire|gqom\ ticket\ benefit\ upon\ onboarding|gqom\ ticket\ benefits\ upon\ onboarding|gqom\ ticket\ benefit\ after\ onboarding|gqom\ ticket\ benefits\ after\ onboarding|gqom\ ticket\ benefit\ upon\ acceptance|gqom\ ticket\ benefits\ upon\ acceptance|gqom\ ticket\ benefit\ on\ acceptance|gqom\ ticket\ benefits\ on\ acceptance|a\ gqom\ ticket\ benefit\ upon\ hire|the\ gqom\ ticket\ benefit\ upon\ hire|gqom\-ticket\-benefit\ upon\ hire|gqom\-ticket\-benefits\ upon\ hire|gqom\ ticket\ benefit\ effective\ immediately|gqom\ ticket\ benefits\ effective\ immediately|gqom\ ticket\ benefit\ effective\ on\ hire|gqom\ ticket\ benefits\ effective\ on\ hire|gqom\ ticket\ benefit\ effective\ upon\ hire|gqom\ ticket\ benefits\ effective\ upon\ hire|gqom\ ticket\ benefit\ starting\ immediately|gqom\ ticket\ benefits\ starting\ immediately|gqom\ ticket\ benefit\ available\ immediately|gqom\ ticket\ benefits\ available\ immediately|gqom\ ticket\ benefit\ from\ the\ start|gqom\ ticket\ benefits\ from\ the\ start|gqom\ ticket\ benefit\ right\ away|gqom\ ticket\ benefits\ right\ away|gqom\ ticket\ benefit\ on\ day\ one|gqom\ ticket\ benefits\ on\ day\ one|gqom\ ticket\ benefit\ from\ your\ first\ day|gqom\ ticket\ benefits\ from\ your\ first\ day|gqom\ ticket\ benefit\ on\ your\ first\ day|gqom\ ticket\ benefits\ on\ your\ first\ day|gqom\ ticket\ benefit\ from\ your\ start\ date|gqom\ ticket\ benefits\ from\ your\ start\ date|gqom\ ticket\ benefit\ on\ your\ start\ date|gqom\ ticket\ benefits\ on\ your\ start\ date|gqom\ ticket\ benefit\ upon\ your\ start\ date|gqom\ ticket\ benefits\ upon\ your\ start\ date|gqom\ ticket\ benefit\ effective\ day\ one|gqom\ ticket\ benefits\ effective\ day\ one|gqom\ ticket\ benefit\ starting\ day\ 1|gqom\ ticket\ benefits\ starting\ day\ 1|gqom\ ticket\ benefit\ from\ the\ first\ day|gqom\ ticket\ benefits\ from\ the\ first\ day|a\ gqom\ ticket\ benefit\ effective\ immediately|the\ gqom\ ticket\ benefit\ effective\ immediately|gqom\-ticket\-benefit\ effective\ immediately|gqom\-ticket\-benefits\ effective\ immediately|gqom\ ticket\ benefit\ on\ request|gqom\ ticket\ benefits\ on\ request|gqom\ ticket\ benefit\ upon\ request|gqom\ ticket\ benefits\ upon\ request|gqom\ ticket\ benefit\ by\ request|gqom\ ticket\ benefits\ by\ request|gqom\ ticket\ benefit\ available\ on\ request|gqom\ ticket\ benefits\ available\ on\ request|gqom\ ticket\ benefit\ available\ upon\ request|gqom\ ticket\ benefits\ available\ upon\ request|gqom\ ticket\ benefit\ on\ demand|gqom\ ticket\ benefits\ on\ demand|gqom\ ticket\ benefit\ upon\ demand|gqom\ ticket\ benefits\ upon\ demand|gqom\ ticket\ benefit\ by\ demand|gqom\ ticket\ benefits\ by\ demand|gqom\ ticket\ benefit\ available\ on\ demand|gqom\ ticket\ benefits\ available\ on\ demand|gqom\ ticket\ benefit\ when\ requested|gqom\ ticket\ benefits\ when\ requested|gqom\ ticket\ benefit\ if\ requested|gqom\ ticket\ benefits\ if\ requested|gqom\ ticket\ benefit\ as\ requested|gqom\ ticket\ benefits\ as\ requested|gqom\ ticket\ benefit\ on\ application|gqom\ ticket\ benefits\ on\ application|gqom\ ticket\ benefit\ upon\ application|gqom\ ticket\ benefits\ upon\ application|gqom\ ticket\ benefit\ by\ application|gqom\ ticket\ benefits\ by\ application|gqom\ ticket\ benefit\ when\ you\ apply|gqom\ ticket\ benefits\ when\ you\ apply|a\ gqom\ ticket\ benefit\ on\ request|the\ gqom\ ticket\ benefit\ on\ request|gqom\-ticket\-benefit\ on\ request|gqom\-ticket\-benefits\ on\ request|gqom\ ticket\ benefit\ tax\-free|gqom\ ticket\ benefits\ tax\-free|gqom\ ticket\ benefit\ tax\ free|gqom\ ticket\ benefits\ tax\ free|gqom\ ticket\ benefit\ pre\-tax|gqom\ ticket\ benefits\ pre\-tax|gqom\ ticket\ benefit\ post\-tax|gqom\ ticket\ benefits\ post\-tax|gqom\ ticket\ benefit\ after\ tax|gqom\ ticket\ benefits\ after\ tax|gqom\ ticket\ benefit\ before\ tax|gqom\ ticket\ benefits\ before\ tax|gqom\ ticket\ benefit\ tax\ exempt|gqom\ ticket\ benefits\ tax\ exempt|gqom\ ticket\ benefit\ tax\-exempt|gqom\ ticket\ benefits\ tax\-exempt|gqom\ ticket\ benefit\ grossed\ up|gqom\ ticket\ benefits\ grossed\ up|gqom\ ticket\ benefit\ net\ of\ tax|gqom\ ticket\ benefits\ net\ of\ tax|gqom\ ticket\ benefit\ tax\ advantaged|gqom\ ticket\ benefits\ tax\ advantaged|gqom\ ticket\ benefit\ tax\-advantaged|gqom\ ticket\ benefits\ tax\-advantaged|gqom\ ticket\ benefit\ with\ tax\ relief|gqom\ ticket\ benefits\ with\ tax\ relief|gqom\ ticket\ benefit\ including\ tax\ relief|gqom\ ticket\ benefits\ including\ tax\ relief|gqom\ ticket\ benefit\ tax\ deductible|gqom\ ticket\ benefits\ tax\ deductible|gqom\ ticket\ benefit\ tax\-deductible|gqom\ ticket\ benefits\ tax\-deductible|a\ gqom\ ticket\ benefit\ tax\-free|the\ gqom\ ticket\ benefit\ tax\-free|gqom\-ticket\-benefit\ tax\-free|gqom\-ticket\-benefits\ tax\-free|gqom\ ticket\ benefit\ paid\ in\ cash|gqom\ ticket\ benefits\ paid\ in\ cash|gqom\ ticket\ benefit\ paid\ by\ card|gqom\ ticket\ benefits\ paid\ by\ card|gqom\ ticket\ benefit\ paid\ via\ payroll|gqom\ ticket\ benefits\ paid\ via\ payroll|gqom\ ticket\ benefit\ in\ cash|gqom\ ticket\ benefits\ in\ cash|gqom\ ticket\ benefit\ by\ cheque|gqom\ ticket\ benefits\ by\ cheque|gqom\ ticket\ benefit\ by\ check|gqom\ ticket\ benefits\ by\ check|gqom\ ticket\ benefit\ via\ bank\ transfer|gqom\ ticket\ benefits\ via\ bank\ transfer|gqom\ ticket\ benefit\ by\ bank\ transfer|gqom\ ticket\ benefits\ by\ bank\ transfer|gqom\ ticket\ benefit\ direct\ deposit|gqom\ ticket\ benefits\ direct\ deposit|gqom\ ticket\ benefit\ in\ advance|gqom\ ticket\ benefits\ in\ advance|gqom\ ticket\ benefit\ in\ arrears|gqom\ ticket\ benefits\ in\ arrears|gqom\ ticket\ benefit\ upfront|gqom\ ticket\ benefits\ upfront|gqom\ ticket\ benefit\ on\ payday|gqom\ ticket\ benefits\ on\ payday|gqom\ ticket\ benefit\ paid\ monthly|gqom\ ticket\ benefits\ paid\ monthly|gqom\ ticket\ benefit\ paid\ weekly|gqom\ ticket\ benefits\ paid\ weekly|gqom\ ticket\ benefit\ paid\ annually|gqom\ ticket\ benefits\ paid\ annually|a\ gqom\ ticket\ benefit\ paid\ in\ cash|the\ gqom\ ticket\ benefit\ paid\ in\ cash|gqom\-ticket\-benefit\ paid\ in\ cash|gqom\-ticket\-benefits\ paid\ in\ cash|gqom\ ticket\ benefit\ subject\ to\ approval|gqom\ ticket\ benefits\ subject\ to\ approval|gqom\ ticket\ benefit\ upon\ approval|gqom\ ticket\ benefits\ upon\ approval|gqom\ ticket\ benefit\ after\ approval|gqom\ ticket\ benefits\ after\ approval|gqom\ ticket\ benefit\ with\ manager\ approval|gqom\ ticket\ benefits\ with\ manager\ approval|gqom\ ticket\ benefit\ subject\ to\ eligibility|gqom\ ticket\ benefits\ subject\ to\ eligibility|gqom\ ticket\ benefit\ if\ eligible|gqom\ ticket\ benefits\ if\ eligible|gqom\ ticket\ benefit\ when\ eligible|gqom\ ticket\ benefits\ when\ eligible|gqom\ ticket\ benefit\ for\ eligible\ employees|gqom\ ticket\ benefits\ for\ eligible\ employees|gqom\ ticket\ benefit\ for\ eligible\ staff|gqom\ ticket\ benefits\ for\ eligible\ staff|gqom\ ticket\ benefit\ while\ supplies\ last|gqom\ ticket\ benefits\ while\ supplies\ last|gqom\ ticket\ benefit\ limited\ availability|gqom\ ticket\ benefits\ limited\ availability|gqom\ ticket\ benefit\ first\ come\ first\ served|gqom\ ticket\ benefits\ first\ come\ first\ served|gqom\ ticket\ benefit\ subject\ to\ change|gqom\ ticket\ benefits\ subject\ to\ change|gqom\ ticket\ benefit\ may\ change|gqom\ ticket\ benefits\ may\ change|gqom\ ticket\ benefit\ at\ company\ discretion|gqom\ ticket\ benefits\ at\ company\ discretion|gqom\ ticket\ benefit\ with\ approval|gqom\ ticket\ benefits\ with\ approval|a\ gqom\ ticket\ benefit\ subject\ to\ approval|the\ gqom\ ticket\ benefit\ subject\ to\ approval|gqom\-ticket\-benefit\ subject\ to\ approval|gqom\-ticket\-benefits\ subject\ to\ approval|gqom\ ticket\ benefit\ via\ payroll|gqom\ ticket\ benefits\ via\ payroll|gqom\ ticket\ benefit\ through\ payroll|gqom\ ticket\ benefits\ through\ payroll|gqom\ ticket\ benefit\ enrollment|gqom\ ticket\ benefits\ enrollment|gqom\ ticket\ benefit\ enrolment|gqom\ ticket\ benefits\ enrolment|gqom\ ticket\ benefit\ for\ households|gqom\ ticket\ benefits\ for\ households|gqom\ ticket\ benefit\ \(hybrid\)|gqom\ ticket\ benefits\ \(hybrid\)|gqom\ ticket\ benefits\ \(remote\)|gqom\ ticket\ benefit\ \(onsite\)|gqom\ ticket\ benefits\ \(onsite\)|gqom\ ticket\ benefit\ payroll\ deduction|gqom\ ticket\ benefits\ payroll\ deduction|competitive\ gqom\ ticket\ benefit|competitive\ gqom\ ticket\ benefits|a\ competitive\ gqom\ ticket\ benefit|the\ competitive\ gqom\ ticket\ benefit|gqom\-ticket\-benefit\ via\ payroll|gqom\-ticket\-benefits\ via\ payroll|gqom\-ticket\-benefit\ enrollment|gqom\-ticket\-benefits\ enrollment|competitive\ gqom\-ticket\-benefit|competitive\ gqom\-ticket\-benefits|gqom\ ticket\ benefit\ via\ direct\ deposit|gqom\ ticket\ benefits\ via\ direct\ deposit|gqom\ ticket\ benefit\ through\ direct\ deposit|gqom\ ticket\ benefits\ through\ direct\ deposit|gqom\ ticket\ benefit\ upon\ enrollment|gqom\ ticket\ benefits\ upon\ enrollment|gqom\ ticket\ benefit\ on\ enrollment|gqom\ ticket\ benefits\ on\ enrollment|gqom\ ticket\ benefit\ \(full\-time\)|gqom\ ticket\ benefits\ \(full\-time\)|gqom\ ticket\ benefit\ \(part\-time\)|gqom\ ticket\ benefits\ \(part\-time\)|an\ excellent\ gqom\ ticket\ benefit|the\ excellent\ gqom\ ticket\ benefit|gqom\-ticket\-benefit\ via\ direct\ deposit|gqom\-ticket\-benefits\ via\ direct\ deposit|gqom\-ticket\-benefit\ upon\ enrollment|gqom\-ticket\-benefits\ upon\ enrollment|gqom\ ticket\ benefit\ for\ union\ members|gqom\ ticket\ benefits\ for\ union\ members|gqom\ ticket\ benefit\ for\ caregivers|gqom\ ticket\ benefits\ for\ caregivers|gqom\ ticket\ benefit\ for\ owners|gqom\ ticket\ benefits\ for\ owners|gqom\ ticket\ benefit\ for\ founders|gqom\ ticket\ benefits\ for\ founders|gqom\ ticket\ benefit\ for\ coordinators|gqom\ ticket\ benefits\ for\ coordinators|gqom\ ticket\ benefit\ for\ specialists|gqom\ ticket\ benefits\ for\ specialists|gqom\ ticket\ benefit\ for\ analysts|gqom\ ticket\ benefits\ for\ analysts|gqom\ ticket\ benefit\ for\ engineers|gqom\ ticket\ benefits\ for\ engineers|gqom\ ticket\ benefit\ for\ designers|gqom\ ticket\ benefits\ for\ designers|gqom\ ticket\ benefit\ for\ developers|gqom\ ticket\ benefits\ for\ developers|gqom\ ticket\ benefit\ for\ operators|gqom\ ticket\ benefits\ for\ operators|gqom\ ticket\ benefit\ for\ technicians|gqom\ ticket\ benefits\ for\ technicians|gqom\ ticket\ benefit\ for\ hourly\ workers|gqom\ ticket\ benefits\ for\ hourly\ workers|gqom\ ticket\ benefit\ for\ onsite\ workers|gqom\ ticket\ benefits\ for\ onsite\ workers|gqom\ ticket\ benefit\ is\ available|gqom\ ticket\ benefit\ is\ offered|gqom\ ticket\ benefits\ are\ available|gqom\ ticket\ benefits\ are\ offered|comes\ with\ gqom\ ticket\ benefit|comes\ with\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ 100\ dollars|gqom\ ticket\ benefits\ 100\ dollars|gqom\ ticket\ benefit\ \+\ more|gqom\ ticket\ benefits\ \+\ more|free\ gqom\ ticket\ benefit\ included|free\ gqom\ ticket\ benefits\ included|free\ gqom\ ticket\ benefit\ provided|free\ gqom\ ticket\ benefits\ provided|free\ gqom\ ticket\ benefit\ offered|free\ gqom\ ticket\ benefits\ offered|free\ gqom\ ticket\ benefit\ available|free\ gqom\ ticket\ benefits\ available|monthly\ gqom\ ticket\ benefit\ included|monthly\ gqom\ ticket\ benefits\ included|monthly\ gqom\ ticket\ benefit\ provided|monthly\ gqom\ ticket\ benefits\ provided|monthly\ gqom\ ticket\ benefit\ offered|monthly\ gqom\ ticket\ benefits\ offered|monthly\ gqom\ ticket\ benefit\ available|monthly\ gqom\ ticket\ benefits\ available|gqom\ ticket\ benefit\ —\ included|gqom\ ticket\ benefits\ —\ included|gqom\ ticket\ benefit:\ included|gqom\ ticket\ benefits:\ included|gqom\ ticket\ benefit\ —\ provided|gqom\ ticket\ benefits\ —\ provided|gqom\ ticket\ benefit:\ provided|gqom\ ticket\ benefits:\ provided|\$25\ gqom\ ticket\ benefit|\$25\ gqom\ ticket\ benefits|\$50\ gqom\ ticket\ benefit|\$50\ gqom\ ticket\ benefits|\$75\ gqom\ ticket\ benefit|\$75\ gqom\ ticket\ benefits|\$100\ gqom\ ticket\ benefit|\$100\ gqom\ ticket\ benefits|\$150\ gqom\ ticket\ benefit|\$150\ gqom\ ticket\ benefits|gqom\ ticket\ benefit\ vouchers|gqom\ ticket\ benefits\ vouchers|gqom\ ticket\ benefits\ credits|gqom\ ticket\ benefit\ tickets|gqom\ ticket\ benefits\ tickets|gqom\ ticket\ benefit\ passes|gqom\ ticket\ benefits\ passes|gqom\ ticket\ benefit\ allowances|gqom\ ticket\ benefits\ allowances|free\ gqom\ ticket\ benefit\?|gqom\ ticket\ benefit\ \(worth\ \$100\)\?|\(gqom\ ticket\ benefit\ included\)|\(gqom\ ticket\ benefits\ included\)|gqom\ ticket\ benefit\ of\ up\ to\ \$300|gqom\ ticket\ benefit\ on\ mondays|gqom\ ticket\ benefit\ on\ tuesdays|gqom\ ticket\ benefit\ on\ wednesdays|gqom\ ticket\ benefit\ on\ thursdays|gqom\ ticket\ benefit\ every\ monday|gqom\ ticket\ benefit\ every\ tuesday|gqom\ ticket\ benefit\ for\ full\ time\ staff|gqom\ ticket\ benefit\ worth\ 50\ dollars|gqom\ ticket\ benefit\ worth\ 75\ dollars|gqom\ ticket\ benefit\ on\ top\ of\ salary|gqom\ ticket\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
