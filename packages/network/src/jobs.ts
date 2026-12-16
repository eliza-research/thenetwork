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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:popping\ credit\ benefit|popping\ credit\ benefit\ program|popping\ credit\ provided\ benefit|popping\ credit\ allowance\ benefit|popping\ credit\ stipend\ benefit|popping\ credit\ coverage\ benefit|popping\ credit\ perk\ benefit\ program|popping\ credit\ access\ benefit\ program|popping\ credit\ benefit\ provided|employee\ popping\ credit\ benefit|popping\ credit\ benefit\ program\ provided|popping\ credit\ benefits|popping\ credit\ benefit\ included|popping\ credit\ benefit\ package|includes\ popping\ credit\ benefit|free\ popping\ credit\ benefit|popping\ credit\ benefit\-program|popping\-credit\ benefit\-program|popping\ credit\ benefit\ plan|popping\ credit\ benefit\ offered|popping\ credit\ benefits\ program|popping\ credit\-benefit|popping\-credit\ benefit|popping\-credit\-benefit|popping\ credit\-benefit\ program|popping\ credit\ benefits\ package|employee\ popping\ credit\ benefits|popping\ credit\ benefits\ included|popping\-credit\ benefits|popping\ credit\ benefits\ plan|popping\ credit\ benefits\ offered|includes\ popping\ credit\ benefits|free\ popping\ credit\ benefits|a\ popping\ credit\ benefit|the\ popping\ credit\ benefit|\(popping\ credit\ benefit\)|popping\ credit\ benefit\?|popping\ credit\ benefit:|popping\ credit\ benefits\ program\ provided|popping–credit\ benefit|a\ popping\ credit\ benefits|the\ popping\ credit\ benefits|free\ popping\ credit\ benefits\ program|includes\ popping\ credit\ benefit\ program|free\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ available|popping\ credit\ benefits\ available|employee\ popping\ credit\ benefits\ program|our\ popping\ credit\ benefit|with\ popping\ credit\ benefit|popping\ credit–benefit|popping\ credit\ benefit\ for\ employees|popping\ credit\ benefits\ for\ employees|popping\ credit\ benefit\ for\ all\ employees|popping\ credit\ benefit\ for\ staff|popping\ credit\ benefits\ for\ staff|popping\ credit\ benefit\ for\ all\ staff|popping\ credit\ benefits\ for\ all\ staff|popping—credit\ benefit|popping\ credit—benefit|popping—credit\ benefits|popping\ credit—benefits|popping–credit\ benefits|popping\ credit–benefits|popping\ credit\-benefits|popping\-credit\-benefits|popping\ credit\-benefits\ program|popping\-credit\ benefits\ program|popping\ credit\ benefits\ for\ all\ employees|popping\-credit\ benefit\ program|popping\-credit\ benefit\ plan|popping\-credit\ benefits\ plan|popping\ credit\ benefit\ programs|popping\ credit\ benefits\ programs|popping\ credit\ benefits\-program|popping–credit\ benefit\ program|popping—credit\ benefit\ program|a\ popping\ credit\ benefit\ program|the\ popping\ credit\ benefit\ program|a\ popping\ credit\ benefits\ program|popping–credit–benefit|popping–credit–benefits|popping—credit—benefit|popping\ credit\ benefit\ for\ team|popping\ credit\ benefits\ for\ team|popping\ credit\ benefit\ for\ the\ team|popping\ credit\ benefits\ for\ the\ team|including\ popping\ credit\ benefit|including\ popping\ credit\ benefits|includes\ a\ popping\ credit\ benefit|includes\ the\ popping\ credit\ benefit|including\ a\ popping\ credit\ benefit|including\ the\ popping\ credit\ benefit|your\ popping\ credit\ benefit|popping\ credit\ benefit\ packages|popping\ credit\ benefit\ plans|popping\ credit\ benefits\ packages|popping\ credit\ benefits\ plans|popping\ credit\ benefit\ for\ everyone|popping\ credit\ benefits\ for\ everyone|popping\ credit\ benefit\ for\ members|popping\ credit\ benefit\ for\ workers|popping—credit—benefits|popping\ credit\ benefit\ for\ team\ members|popping\ credit\ benefits\ for\ team\ members|popping\ credit\ benefit\ for\ colleagues|popping\ credit\ benefits\ for\ colleagues|popping\ credit\ benefit\ for\ teammates|popping\ credit\ benefits\ for\ teammates|popping\ credit\ benefits\ for\ workers|popping\ credit\ benefit\ for\ all\ workers|popping\ credit\ benefit\ for\ personnel|popping\ credit\ benefits\ for\ personnel|popping\ credit\ benefits\ for\ all\ workers|popping\ credit\ benefit\ for\ all\ teammates|popping\ credit\ benefit\ for\ all\ personnel|popping\ credit\ benefits\ for\ all\ members|popping\ credit\ benefit\ for\ all\ members|popping\ credit\ benefit\ program\ for\ employees|popping\ credit\ benefits\ program\ for\ employees|popping\ credit\ benefit\ plan\ for\ staff|popping\ credit\ benefits\ plan\ for\ staff|popping\ credit\ benefit\ program\ for\ staff|popping\ credit\ benefit\ plan\ for\ employees|popping\ credit\ benefits\ program\ for\ staff|popping\ credit\ benefits\ plan\ for\ employees|popping\ credit\ benefit\ for\ our\ staff|popping\ credit\ benefits\ for\ our\ staff|popping\ credit\ benefit\ for\ our\ team|popping\ credit\ benefits\ for\ our\ team|popping\ credit\ benefit\ for\ our\ employees|employee\ popping\ credit\ benefit\ program|employee\ popping\ credit\ benefit\ plan|employees\ popping\ credit\ benefit\ program|staff\ popping\ credit\ benefit\ program|monthly\ popping\ credit\ benefit|monthly\ popping\ credit\ benefits|monthly\ popping\ credit\ benefit\ program|monthly\ popping\ credit\ benefits\ program|monthly\ popping\ credit\ benefit\ plan|monthly\ popping\ credit\ benefits\ plan|free\ popping\ credit\ benefit\ plan|free\ popping\ credit\ benefits\ plan|popping\ credit\ benefit\ plan\ provided|popping\ credit\ benefits\ plan\ provided|popping\ credit\ benefit\ package\ provided|our\ popping\ credit\ benefits|popping\-credit\ benefit\ for\ staff|popping\-credit\ benefits\ for\ staff|popping\-credit\ benefit\ for\ employees|popping\-credit\ benefit\ for\ team|popping\-credit\ benefit\ for\ all\ employees|popping\-credit\ benefit\ for\ all\ staff|popping\ credit\ benefit\ for\ contractors|popping\ credit\ benefits\ for\ contractors|popping\ credit\ benefit\ scheme|popping\ credit\ benefits\ scheme|a\ popping\-credit\-benefit|a\ popping\-credit\ benefit|a\ popping\ credit\-benefit|the\ popping\-credit\-benefit|the\ popping\-credit\ benefits|the\ popping\ credit\-benefits|the\ popping\-credit\-benefits|popping\-credit\ benefits\ programs|popping\-credit\-benefits\ programs|popping\ credit\-benefits\ programs|annual\ popping\ credit\ benefit|annual\ popping\ credit\ benefits|annual\ popping\ credit\ benefit\ program|annual\ popping\ credit\ benefit\ plan|popping\ credit\ benefit\ for\ interns|popping\ credit\ benefits\ for\ interns|popping\ credit\ benefit\ program\ for\ interns|generous\ popping\ credit\ benefit|generous\ popping\ credit\ benefits|popping\ credit\ benefit\ for\ you|popping\ credit\ benefits\ for\ you|with\ a\ popping\ credit\ benefit|with\ a\ popping\ credit\ benefits|popping\ credit\ benefit\ program\ for\ team|popping\ credit\ benefits\ program\ for\ team|popping\ credit\ benefit\ plan\ for\ team|popping\ credit\ benefits\ plan\ for\ team|popping\ credit\ benefit\ program\ for\ the\ team|popping\ credit\ benefit\ plan\ for\ the\ team|popping\ credit\ benefit\ program\ for\ our\ team|popping\ credit\ benefit\ plan\ for\ our\ team|popping\ credit\ benefit\ package\ for\ team|popping\ credit\ benefits\ package\ for\ team|popping\ credit\ benefit\ programs\ for\ team|popping\ credit\ benefit\ plans\ for\ team|popping\ credit\ benefit\ for\ new\ hires|popping\ credit\ benefits\ for\ new\ hires|popping\ credit\ benefit\ program\ for\ new\ hires|quarterly\ popping\ credit\ benefit|quarterly\ popping\ credit\ benefits|quarterly\ popping\ credit\ benefit\ program|quarterly\ popping\ credit\ benefit\ plan|popping\ credits\ benefit|popping\ credits\ benefits|popping\ credit\ benefit\ monthly|popping\ credit\ benefits\ monthly|wellness\ popping\ credit\ benefit|popping\ credit\ benefit\.\.\.|popping\ credit\ benefit\ program\ for\ all\ employees|popping\ credit\ benefit\ plan\ for\ all\ staff|popping\ credit\ benefit\ package\ for\ employees|popping\ credit\ benefit\ program\ for\ contractors|popping\ credit\ benefit\ scheme\ for\ employees|popping\ credit\ benefit\ for\ all\ team\ members|popping\ credit\ benefit\ available\ for\ employees|popping\ credit\ benefit\ included\ for\ staff|popping\ credit\ benefit\ stipend|popping\ credit\ benefit\ of\ \$100|popping\ credit\ benefits\ program\ for\ all\ employees|popping\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ popping\ credit\ benefit|free\ monthly\ popping\ credit\ benefits|monthly\ free\ popping\ credit\ benefit|free\ weekly\ popping\ credit\ benefit|free\ annual\ popping\ credit\ benefit|free\ quarterly\ popping\ credit\ benefit|weekly\ popping\ credit\ benefit|weekly\ popping\ credit\ benefits|daily\ popping\ credit\ benefit|daily\ popping\ credit\ benefits|generous\ popping\ credit\ benefit\ program|generous\ popping\ credit\ benefits\ program|generous\ popping\ credit\ benefit\ plan|generous\ popping\ credit\ benefit\ package|monthly\ popping\ credit\ benefit\ package|monthly\ popping\ credit\ benefits\ package|annual\ popping\ credit\ benefit\ package|quarterly\ popping\ credit\ benefit\ package|weekly\ popping\ credit\ benefit\ package|monthly\ popping\ credit\ stipend\ benefit|popping\ credit\ benefit\ entitlement|popping\ credit\ benefits\ entitlement|popping\ credit\ benefit\ offer|popping\ credit\ benefits\ offer|popping\ credit\ benefit\ perk|popping\ credit\ benefits\ perk|popping\ credit\ benefit\ available\ for\ staff|popping\ credit\ benefit\ \(included\)|popping\ credit\ benefits\ \(included\)|free\ popping\ credit\ benefit\ for\ staff|free\ popping\ credit\ benefits\ for\ staff|free\ popping\ credit\ benefit\ for\ employees|free\ popping\ credit\ benefits\ for\ employees|free\ popping\ credit\ benefit\ for\ team|free\ popping\ credit\ benefit\ for\ all\ staff|free\ popping\ credit\ benefit\ for\ our\ staff|free\ popping\ credit\ benefit\ for\ our\ team|our\ popping\ credit\ benefit\ program|our\ popping\ credit\ benefits\ program|our\ popping\ credit\ benefit\ plan|our\ popping\ credit\ benefits\ plan|our\ popping\ credit\ benefit\ package|our\ popping\ credit\ benefits\ package|your\ popping\ credit\ benefit\ program|your\ popping\ credit\ benefit\ plan|popping\ credit\ benefit\ for\ remote\ staff|popping\ credit\ benefits\ for\ remote\ staff|popping\ credit\ benefit\ for\ remote\ employees|popping\ credit\ benefits\ for\ remote\ employees|popping\ credit\ benefit\ for\ remote\ team|popping\ credit\ benefit\ for\ remote\ workers|popping\ credit\ benefit\ for\ remote\ team\ members|remote\ popping\ credit\ benefit|remote\ popping\ credit\ benefits|remote\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ for\ hybrid\ staff|popping\ credit\ benefit\ for\ hybrid\ employees|hybrid\ popping\ credit\ benefit|popping\ credit\ benefit\ for\ on\-site\ staff|staff\ popping\ credit\ benefit|staff\ popping\ credit\ benefits|popping\ credit\ benefit\ schemes|popping\ credit\ benefits\ schemes|popping\ credit\ benefit\ of\ \$50|popping\ credit\ benefits\ of\ \$50|popping\ credit\ benefit\ of\ \$25|popping\ credit\ benefit\ of\ \$200|monthly\ free\ popping\ credit\ benefits|free\ monthly\ popping\ credit\ benefit\ program|with\ popping\ credit\ benefits|with\ the\ popping\ credit\ benefit|with\ the\ popping\ credit\ benefits|our\ popping\ credit\ benefit\ for\ staff|our\ popping\ credit\ benefits\ for\ staff|our\ popping\ credit\ benefit\ for\ employees|our\ popping\ credit\ benefit\ for\ team|your\ popping\ credit\ benefit\ for\ staff|popping\ credit\ benefits\ provided|popping\ credit\ benefit\ provided\ for\ staff|weekly\ popping\ credit\ benefit\ program|weekly\ popping\ credit\ benefits\ program|weekly\ popping\ credit\ benefit\ plan|daily\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ for\ part\-timers|popping\ credit\ benefits\ for\ part\-timers|popping\ credit\ benefit\ for\ part\-time\ staff|popping\ credit\ benefit\ for\ full\-time\ staff|complimentary\ popping\ credit\ benefit|complimentary\ popping\ credit\ benefits|popping\ credit\ benefit\ for\ vendors|popping\ credit\ benefits\ for\ vendors|popping\ credit\ benefit\ onsite|popping\ credit\ benefits\ onsite|popping\ credit\ benefit\ on\-site|popping\ credit\ benefit\ for\ seasonal\ staff|popping\ credit\ benefits\ for\ seasonal\ staff|popping\ credit\ benefit\ for\ temporary\ staff|popping\ credit\ benefits\ for\ temporary\ staff|popping\ credit\ benefit\ for\ contract\ staff|popping\ credit\ benefits\ for\ contract\ staff|popping\ credit\ benefits\ for\ on\-site\ staff|popping\ credit\ benefits\ for\ on\-site\ employees|popping\ credit\ benefits\ for\ hybrid\ staff|popping\ credit\ benefits\ for\ hybrid\ employees|popping\ credit\ benefit\ for\ hybrid\ team|popping\ credit\ benefits\ for\ hybrid\ team|popping\ credit\ benefits\ for\ remote\ workers|popping\ credit\ benefit\ for\ on\-site\ team|popping\ credit\ benefits\ for\ on\-site\ team|popping\ credit\ benefit\ for\ on\-site\ workers|popping\ credit\ benefits\ for\ on\-site\ workers|popping\ credit\ benefit\ included\ for\ everyone|popping\ credit\ benefits\ included\ for\ everyone|popping\ credit\ benefit\ \(free\)|popping\ credit\ benefits\ \(free\)|popping\ credit\ benefit\ for\ seasonal\ employees|popping\ credit\ benefit\ for\ temporary\ employees|seasonal\ popping\ credit\ benefit|temporary\ popping\ credit\ benefit|popping\ credit\ benefit\ for\ seasonal\ workers|popping\ credit\ benefits\ for\ seasonal\ workers|popping\ credit\ benefit\ for\ contract\ workers|popping\ credit\ benefits\ for\ contract\ workers|popping\ credit\ benefit\ for\ hybrid\ workers|popping\ credit\ benefits\ for\ hybrid\ workers|popping\ credit\ benefit\ options|popping\ credit\ benefits\ options|popping\ credit\ benefit\ option|popping\ credit\ benefit\ for\ volunteers|popping\ credit\ benefits\ for\ volunteers|popping\ credit\ benefits\?|popping\ credit\ benefits:|popping\ credit\ benefits\.|popping\ credit\ benefits!|popping\ credit\ benefits\)|popping\ credit\ benefit\ included\ for\ all|employees\ popping\ credit\ benefit|employees\ popping\ credit\ benefits|a\ popping\ credit\ benefit\ for\ employees|a\ popping\ credit\ benefit\ for\ staff|the\ popping\ credit\ benefit\ for\ employees|the\ popping\ credit\ benefit\ for\ staff|popping\ credit\ benefit\ for\ the\ whole\ team|popping\ credit\ benefits\ for\ the\ whole\ team|popping\ credit\ benefit\ for\ everybody|popping\ credit\ benefits\ for\ everybody|paid\ popping\ credit\ benefit|paid\ popping\ credit\ benefits|popping\ credit\ benefit\ reimbursement|popping\ credit\ benefits\ reimbursement|popping\ credit\ benefit\ for\ new\ staff|popping\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ popping\ credit\ benefit|includes\ generous\ popping\ credit\ benefit|popping\ credit\ benefit\ for\ new\ employees|popping\ credit\ benefits\ for\ new\ employees|popping\ credit\ benefit\ for\ all|popping\ credit\ benefits\ for\ all|popping\ credit\ benefit\ for\ the\ staff|popping\ credit\ benefits\ for\ the\ staff|popping\ credit\ benefit\ for\ the\ employees|popping\ credit\ benefits\ for\ the\ employees|popping\ credit\ benefit\ for\ people|popping\ credit\ benefits\ for\ people|popping\ credit\ benefit\ for\ the\ office|popping\ credit\ benefits\ for\ the\ office|offers\ popping\ credit\ benefit|offers\ popping\ credit\ benefits|popping\ credit\ benefit\ at\ no\ cost|popping\ credit\ benefits\ at\ no\ cost|popping\ credit\ benefit\ annually|popping\ credit\ benefits\ annually|popping\ credit\ benefit\ yearly|popping\ credit\ benefits\ yearly|popping\ credit\ benefit\ for\ staff\ members|popping\ credit\ benefits\ for\ staff\ members|popping\ credit\ benefit\ of\ \$75|popping\ credit\ benefit\ of\ \$150|popping\ credit\ benefit\ of\ \$1000|yearly\ popping\ credit\ benefit|yearly\ popping\ credit\ benefits|we\ offer\ a\ popping\ credit\ benefit|we\ offer\ popping\ credit\ benefit|popping\ credit\ benefit\ applies|popping\ credit\ benefits\ apply|popping\ credit\ benefit\ eligibility|popping\ credit\ benefits\ eligibility|popping\ credit\ benefit\ for\ freelancers|popping\ credit\ benefits\ for\ freelancers|popping\ credit\ benefit\ for\ gig\ workers|popping\ credit\ benefit\ for\ shift\ workers|popping\ credit\ benefit\ for\ night\ staff|popping\ credit\ benefit\ for\ weekend\ staff|popping\ credit\ benefit\ for\ hourly\ staff|popping\ credit\ benefit\ for\ managers|popping\ credit\ benefit\ for\ directors|popping\ credit\ benefit\ for\ drivers|popping\ credit\ benefit\ for\ nurses|popping\ credit\ benefit\ for\ trainees|popping\ credit\ benefit\ for\ part\-time\ workers|popping\ credit\ benefits\ for\ part\-time\ workers|popping\ credit\ benefit\ for\ full\-time\ workers|popping\ credit\ benefits\ for\ full\-time\ workers|popping\ credit\ benefit\ for\ our\ contractors|popping\ credit\ benefits\ for\ our\ contractors|popping\ credit\ benefit\ of\ \$250|popping\ credit\ benefit\ of\ \$300|popping\ credit\ benefit\ worth\ \$100|popping\ credit\ benefit\ worth\ \$500|popping\ credit\ benefit\ up\ to\ \$100|popping\ credit\ benefits\ up\ to\ \$100|popping\ credit\ benefit\ \(monthly\)|popping\ credit\ benefits\ \(monthly\)|popping\ credit\ benefit\ \(remote\)|popping\ credit\ benefit\ \(for\ employees\)|popping\ credit\ benefit\ subsidy|popping\ credit\ benefit\ discount|popping\ credit\ benefit\ voucher|subsidized\ popping\ credit\ benefit|subsidized\ popping\ credit\ benefits|company\ popping\ credit\ benefit|company\ popping\ credit\ benefits|popping\ credit\ benefit\ –\ program|popping\ credit\ benefit\ –\ included|popping\ credit\ benefit!!|popping\ credit\ benefits!!|popping\ credit\ benefit!\?|popping\ credit\ benefit\ for\ students|popping\ credit\ benefits\ for\ students|popping\ credit\ benefit\ for\ learners|popping\ credit\ benefits\ for\ learners|popping\ credit\ benefit\ for\ pupils|popping\ credit\ benefit\ for\ teachers|popping\ credit\ benefit\ for\ parents|popping\ credit\ benefit\ for\ graduates|popping\ credit\ benefit\ for\ alumni|popping\ credit\ benefit\ for\ a\ student|student\ popping\ credit\ benefit|student\ popping\ credit\ benefits|popping\ credit\ benefit\ credit|popping\ credit\ benefits\ credit|popping\ credit\ benefit\ credits|popping\ credit\ benefit\ worth\ \$250|popping\ credit\ benefits\ worth\ \$250|popping\ credit\ benefit\ worth\ \$50|popping\ credit\ benefit\ worth\ \$200|popping\ credit\ benefit\ worth\ \$75|popping\ credit\ benefit\ worth\ \$150|popping\ credit\ benefit\ of\ \$500|popping\ credit\ benefits\ of\ \$500|popping\ credit\ benefit\ up\ to\ \$250|popping\ credit\ benefits\ up\ to\ \$250|popping\ credit\ benefit\ allowance|popping\ credit\ benefits\ allowance|popping\ credit\ benefit\ cashback|popping\ credit\ benefit\ rebate|popping\ credit\ benefit\ refund|popping\ credit\ benefit\-programs|popping\ credit\ benefits\-programs|popping\ credit\ benefit\-plans|popping\ credit\ benefit\-packages|popping\ credit\ benefit–program|popping\ credit\ benefit–programs|popping\ credit\ benefit–plan|popping\ credit\ benefit–plans|popping\ credit\ benefit–package|popping\ credit\ benefit–packages|popping\ credit\ benefits–program|popping\ credit\ benefits–programs|popping\ credit\ benefit—program|popping\ credit\ benefit—programs|popping\ credit\ benefit—plan|popping\ credit\ benefit—package|popping\ credit\ benefit\ \(staff\)|popping\ credit\ benefits\ \(staff\)|popping\ credit\ benefit\ \(employees\)|popping\ credit\ benefit\ \(team\)|popping\ credit\ benefit\ \(all\ staff\)|popping\ credit\ benefit\ \(everyone\)|popping\ credit\ benefit\ \(for\ staff\)|no\ popping\ credit\ benefit|no\ popping\ credit\ benefits|popping\ credit\ benefit\ policy|popping\ credit\ benefits\ policy|popping\ credit\ benefit\ policies|popping\ credit\ benefits–plan|popping\ credit\ benefits–plans|popping\ credit\ benefits–package|popping\ credit\ benefits–packages|popping\ credit\ benefits—program|popping\ credit\ benefits—programs|popping\ credit\ benefits—plan|popping\ credit\ benefits—plans|popping\ credit\ benefits—package|popping\ credit\ benefits—packages|popping\ credit\ benefit—plans|popping\ credit\ benefit—packages|popping\ credit\ benefit\-perk|popping\ credit\ benefit\-perks|popping\ credit\ benefits\-perk|popping\ credit\ benefit\-scheme|popping\ credit\ benefit\-schemes|popping\ credit\ benefit\-option|popping\ credit\ benefit\-options|popping\ credit\ benefit\-policy|popping\ credit\ benefit\-policies|popping\ credit\ benefit\-entitlement|popping\ credit\ benefit\-reimbursement|popping\ credit\ benefit\-stipend|popping\ credit\ benefit\-allowance|a\ popping\ credit\ benefit\ plan|a\ popping\ credit\ benefit\ plans|a\ popping\ credit\ benefit\ package|a\ popping\ credit\ benefit\ packages|a\ popping\ credit\ benefits\ plan|a\ popping\ credit\ benefits\ package|a\ popping\ credit\ benefit\ perk|a\ popping\ credit\ benefit\ scheme|a\ popping\ credit\ benefit\ policy|the\ popping\ credit\ benefit\ plan|the\ popping\ credit\ benefit\ package|the\ popping\ credit\ benefits\ plan|the\ popping\ credit\ benefits\ package|the\ popping\ credit\ benefit\ perk|the\ popping\ credit\ benefit\ scheme|popping\ credit\ benefit\ today|popping\ credit\ benefits\ today|popping\ credit\ benefit\ now|popping\ credit\ benefits\ now|popping\ credit\ benefit\ plan\ today|popping\ credit\ benefit\ program\ today|popping\ credit\ benefit\ of\ \$400|popping\ credit\ benefits\ of\ \$400|popping\ credit\ benefit\ worth\ \$400|popping\ credit\ benefits\ worth\ \$400|popping\ credit\ benefit\ up\ to\ \$400|popping\ credit\ benefits\ up\ to\ \$400|popping\ credit\ benefit\ of\ \$600|popping\ credit\ benefits\ of\ \$600|popping\ credit\ benefit\ worth\ \$600|popping\ credit\ benefits\ worth\ \$600|popping\ credit\ benefit\ up\ to\ \$600|popping\ credit\ benefits\ up\ to\ \$600|popping\ credit\ benefit\ of\ \$800|popping\ credit\ benefits\ of\ \$800|popping\ credit\ benefit\ worth\ \$800|popping\ credit\ benefits\ worth\ \$800|popping\ credit\ benefit\ up\ to\ \$800|popping\ credit\ benefits\ up\ to\ \$800|popping\ credit\ benefit\ for\ dads|popping\ credit\ benefits\ for\ dads|popping\ credit\ benefit\ for\ fathers|popping\ credit\ benefits\ for\ fathers|popping\ credit\ benefits\ for\ parents|popping\ credit\ benefit\ for\ crew|popping\ credit\ benefits\ for\ crew|popping\ credit\ benefit\ for\ aides|popping\ credit\ benefits\ for\ aides|popping\ credit\ benefit\ for\ temps|popping\ credit\ benefits\ for\ temps|popping\ credit\ benefit\ for\ helpers|popping\ credit\ benefits\ for\ helpers|popping\ credit\ benefit\ for\ apprentices|popping\ credit\ benefits\ for\ apprentices|popping\ credit\ benefit\ for\ applicants|popping\ credit\ benefits\ for\ applicants|popping\ credit\ benefit\ for\ candidates|popping\ credit\ benefits\ for\ candidates|popping\ credit\ benefit\ for\ executives|popping\ credit\ benefits\ for\ executives|popping\ credit\ benefit\ bonus|popping\ credit\ benefits\ bonus|popping\ credit\ benefit\ grant|popping\ credit\ benefits\ grant|popping\ credit\ benefit\ points|popping\ credit\ benefits\ points|popping\ credit\ benefit\ reward|popping\ credit\ benefits\ reward|popping\ credit\ benefit\ coverage|popping\ credit\ benefits\ coverage|popping\ credit\ benefit\ fund|popping\ credit\ benefits\ fund|popping\ credit\ benefit\ support|popping\ credit\ benefits\ support|additional\ popping\ credit\ benefit|additional\ popping\ credit\ benefits|extra\ popping\ credit\ benefit|extra\ popping\ credit\ benefits|popping\ credit\ benefit\ \$400|popping\ credit\ benefits\ \$400|popping\ credit\ benefit\ \$600|popping\ credit\ benefits\ \$600|popping\ credit\ benefit\ \$800|popping\ credit\ benefits\ \$800|popping\ credit\ benefit\ \$900|popping\ credit\ benefits\ \$900|popping\ credit\ benefit\ of\ \$900|popping\ credit\ benefits\ of\ \$900|popping\ credit\ benefit\ worth\ \$900|popping\ credit\ benefits\ worth\ \$900|popping\ credit\ benefit\ up\ to\ \$900|popping\ credit\ benefits\ up\ to\ \$900|popping\ credit\ benefit\ for\ moms|popping\ credit\ benefits\ for\ moms|popping\ credit\ benefit\ for\ mothers|popping\ credit\ benefits\ for\ mothers|popping\ credit\ benefit\ for\ kids|popping\ credit\ benefits\ for\ kids|popping\ credit\ benefit\ for\ children|popping\ credit\ benefits\ for\ children|popping\ credit\ benefit\ for\ seniors|popping\ credit\ benefits\ for\ seniors|popping\ credit\ benefit\ for\ retirees|popping\ credit\ benefits\ for\ retirees|popping\ credit\ benefit\ for\ veterans|popping\ credit\ benefits\ for\ veterans|popping\ credit\ benefit\ for\ spouses|popping\ credit\ benefits\ for\ spouses|popping\ credit\ benefit\ for\ partners|popping\ credit\ benefits\ for\ partners|popping\ credit\ benefit\ for\ families|popping\ credit\ benefits\ for\ families|popping\ credit\ benefit\ for\ dependents|popping\ credit\ benefits\ for\ dependents|popping\ credit\ benefit\ card|popping\ credit\ benefits\ card|popping\ credit\ benefit\ pass|popping\ credit\ benefits\ pass|popping\ credit\ benefit\ access|popping\ credit\ benefits\ access|popping\ credit\ benefit\ entry|popping\ credit\ benefits\ entry|popping\ credit\ benefit\ \$1000|popping\ credit\ benefits\ \$1000|popping\ credit\ benefit\ worth\ \$1000|popping\ credit\ benefits\ worth\ \$1000|popping\ credit\ benefit\ up\ to\ \$1000|popping\ credit\ benefits\ up\ to\ \$1000|popping\ credit\ benefit\ \$125|popping\ credit\ benefits\ \$125|popping\ credit\ benefit\ \$175|popping\ credit\ benefits\ \$175|popping\ credit\ benefit\ for\ grandparents|popping\ credit\ benefits\ for\ grandparents|popping\ credit\ benefit\ for\ toddlers|popping\ credit\ benefits\ for\ toddlers|popping\ credit\ benefit\ for\ infants|popping\ credit\ benefits\ for\ infants|popping\ credit\ benefit\ for\ babies|popping\ credit\ benefits\ for\ babies|popping\ credit\ benefit\ for\ teens|popping\ credit\ benefits\ for\ teens|popping\ credit\ benefit\ for\ teenagers|popping\ credit\ benefits\ for\ teenagers|popping\ credit\ benefit\ for\ adults|popping\ credit\ benefits\ for\ adults|popping\ credit\ benefit\ for\ women|popping\ credit\ benefits\ for\ women|popping\ credit\ benefit\ for\ men|popping\ credit\ benefits\ for\ men|popping\ credit\ benefit\ for\ girls|popping\ credit\ benefits\ for\ girls|popping\ credit\ benefit\ for\ boys|popping\ credit\ benefits\ for\ boys|popping\ credit\ benefit\ ticket|popping\ credit\ benefits\ ticket|popping\ credit\ benefits\ voucher|popping\ credit\ benefit\ membership|popping\ credit\ benefits\ membership|popping\ credit\ benefit\ subscription|popping\ credit\ benefits\ subscription|popping\ credit\ benefit\ \$1500|popping\ credit\ benefits\ \$1500|popping\ credit\ benefit\ worth\ \$1500|popping\ credit\ benefits\ worth\ \$1500|popping\ credit\ benefit\ up\ to\ \$1500|popping\ credit\ benefits\ up\ to\ \$1500|popping\ credit\ benefit\ \$225|popping\ credit\ benefits\ \$225|popping\ credit\ benefit\ \$275|popping\ credit\ benefits\ \$275|popping\ credit\ benefit\ is\ included|popping\ credit\ benefits\ are\ included|popping\ credit\ benefit\ is\ provided|popping\ credit\ benefits\ are\ provided|popping\ credit\ benefit\ \-\ included|popping\ credit\ benefits\ \-\ included|popping\ credit\ benefit\ \-\ provided|popping\ credit\ benefits\ \-\ provided|a\ monthly\ popping\ credit\ benefit|a\ monthly\ popping\ credit\ benefits|the\ monthly\ popping\ credit\ benefit|popping\ credit\ benefit\ per\ month|popping\ credit\ benefits\ per\ month|popping\ credit\ benefit\ per\ year|popping\ credit\ benefits\ per\ year|popping\ credit\ benefit\ \(worth\ \$100\)|popping\ credit\ benefits\ \(worth\ \$100\)|popping\ credit\ benefit\ \&\ more|popping\ credit\ benefits\ \&\ more|popping\ credit\ benefit\ from\ day\ one|popping\ credit\ benefits\ from\ day\ one|popping\ credit\ benefit\ for\ every\ employee|popping\ credit\ benefits\ for\ every\ employee|popping\ credit\ benefit\ for\ each\ employee|popping\ credit\ benefits\ for\ each\ employee|popping\ credit\ benefit\ for\ every\ worker|popping\ credit\ benefits\ for\ every\ worker|popping\ credit\ benefit\ for\ each\ worker|popping\ credit\ benefits\ for\ each\ worker|popping\ credit\ benefit\ for\ employee|popping\ credit\ benefits\ for\ employee|popping\ credit\ benefit\ for\ worker|popping\ credit\ benefits\ for\ worker|popping\ credit\ benefit\ for\ all\ the\ staff|popping\ credit\ benefits\ for\ all\ the\ staff|popping\ credit\ benefit\ for\ all\ the\ employees|popping\ credit\ benefits\ for\ all\ the\ employees|popping\ credit\ benefit\ perks|popping\ credit\ benefits\ perks|popping\ credit\ benefit\ weekly|popping\ credit\ benefits\ weekly|popping\ credit\ benefit\ \$700|popping\ credit\ benefits\ \$700|popping\ credit\ benefit\ \$500|popping\ credit\ benefits\ \$500|popping\ credit\ benefit\ worth\ \$950|popping\ credit\ benefits\ worth\ \$950|popping\ credit\ benefit\ worth\ \$700|popping\ credit\ benefits\ worth\ \$700|popping\ credit\ benefit\ up\ to\ \$700|popping\ credit\ benefits\ up\ to\ \$700|popping\ credit\ benefit\ for\ sons|popping\ credit\ benefits\ for\ sons|popping\ credit\ benefit\ for\ daughters|popping\ credit\ benefits\ for\ daughters|popping\ credit\ benefit\ for\ siblings|popping\ credit\ benefits\ for\ siblings|popping\ credit\ benefit\ for\ brothers|popping\ credit\ benefits\ for\ brothers|popping\ credit\ benefit\ for\ sisters|popping\ credit\ benefits\ for\ sisters|popping\ credit\ benefit\ for\ husbands|popping\ credit\ benefits\ for\ husbands|popping\ credit\ benefit\ for\ wives|popping\ credit\ benefits\ for\ wives|popping\ credit\ benefit\ for\ grandchildren|popping\ credit\ benefits\ for\ grandchildren|popping\ credit\ benefit\ for\ nieces|popping\ credit\ benefits\ for\ nieces|popping\ credit\ benefit\ for\ nephews|popping\ credit\ benefits\ for\ nephews|popping\ credit\ benefit\ for\ uncles|popping\ credit\ benefits\ for\ uncles|popping\ credit\ benefit\ for\ aunts|popping\ credit\ benefits\ for\ aunts|popping\ credit\ benefit\ for\ cousins|popping\ credit\ benefits\ for\ cousins|popping\ credit\ benefit\ wallet|popping\ credit\ benefits\ wallet|popping\ credit\ benefit\ gift|popping\ credit\ benefits\ gift|popping\ credit\ benefit\ coupon|popping\ credit\ benefits\ coupon|popping\ credit\ benefit\ deal|popping\ credit\ benefits\ deal|popping\ credit\ benefit\ credit\ card|popping\ credit\ benefits\ credit\ card|popping\ credit\ benefit\ gift\ card|popping\ credit\ benefits\ gift\ card|popping\ credit\ benefit\ \$2000|popping\ credit\ benefits\ \$2000|popping\ credit\ benefit\ worth\ \$2000|popping\ credit\ benefits\ worth\ \$2000|popping\ credit\ benefit\ up\ to\ \$2000|popping\ credit\ benefits\ up\ to\ \$2000|popping\ credit\ benefit\ \$325|popping\ credit\ benefits\ \$325|popping\ credit\ benefit\ \$375|popping\ credit\ benefits\ \$375|popping\ credit\ benefit…|popping\ credit\ benefits…|popping\ credit\ benefit\ …|popping\ credit\ benefits\ …|popping\ credit\ benefit\-|popping\ credit\ benefits\-|popping\ credit\ benefit\ \-|popping\ credit\ benefits\ \-|popping\ credit\ benefit–|popping\ credit\ benefits–|popping\ credit\ benefit—|popping\ credit\ benefits—|popping\ credit\ benefit\ wallet\ for\ employees|popping\ credit\ benefits\ wallet\ for\ employees|popping\ credit\ benefit\ wallet\ for\ staff|popping\ credit\ benefits\ wallet\ for\ staff|popping\ credit\ benefit\ for\ in\-laws|popping\ credit\ benefits\ for\ in\-laws|popping\ credit\ benefit\ for\ stepchildren|popping\ credit\ benefits\ for\ stepchildren|popping\ credit\ benefit\ for\ stepkids|popping\ credit\ benefits\ for\ stepkids|popping\ credit\ benefit\ for\ foster\ children|popping\ credit\ benefits\ for\ foster\ children|popping\ credit\ benefit\ for\ adopted\ children|popping\ credit\ benefits\ for\ adopted\ children|popping\ credit\ benefit\ for\ godchildren|popping\ credit\ benefits\ for\ godchildren|popping\ credit\ benefit\ for\ grandsons|popping\ credit\ benefits\ for\ grandsons|popping\ credit\ benefit\ for\ granddaughters|popping\ credit\ benefits\ for\ granddaughters|popping\ credit\ benefit\ for\ great\-grandchildren|popping\ credit\ benefits\ for\ great\-grandchildren|popping\ credit\ benefit\ for\ parents\-in\-law|popping\ credit\ benefits\ for\ parents\-in\-law|popping\ credit\ benefit\ for\ mothers\-in\-law|popping\ credit\ benefits\ for\ mothers\-in\-law|popping\ credit\ benefit\ for\ fathers\-in\-law|popping\ credit\ benefits\ for\ fathers\-in\-law|popping\ credit\ benefit\ for\ sisters\-in\-law|popping\ credit\ benefits\ for\ sisters\-in\-law|popping\ credit\ benefit\ for\ brothers\-in\-law|popping\ credit\ benefits\ for\ brothers\-in\-law|popping\ credit\ benefit\ check|popping\ credit\ benefits\ check|popping\ credit\ benefit\ payout|popping\ credit\ benefits\ payout|popping\ credit\ benefit\ app|popping\ credit\ benefits\ app|popping\ credit\ benefit\ portal|popping\ credit\ benefits\ portal|popping\ credit\ benefit\ account|popping\ credit\ benefits\ account|popping\ credit\ benefit\ balance|popping\ credit\ benefits\ balance|popping\ credit\ benefit\ \$2500|popping\ credit\ benefits\ \$2500|popping\ credit\ benefit\ worth\ \$2500|popping\ credit\ benefits\ worth\ \$2500|popping\ credit\ benefit\ up\ to\ \$2500|popping\ credit\ benefits\ up\ to\ \$2500|popping\ credit\ benefit\ \$100|popping\ credit\ benefits\ \$100|popping\ credit\ benefit\ \$425|popping\ credit\ benefits\ \$425|popping\ credit\ benefit\ \$475|popping\ credit\ benefits\ \$475|popping\ credit\ benefit\ each\ month|popping\ credit\ benefits\ each\ month|popping\ credit\ benefit\ every\ month|popping\ credit\ benefits\ every\ month|popping\ credit\ benefit\ each\ year|popping\ credit\ benefits\ each\ year|popping\ credit\ benefit\ every\ year|popping\ credit\ benefits\ every\ year|popping\ credit\ benefit\ each\ week|popping\ credit\ benefits\ each\ week|popping\ credit\ benefit\ every\ week|popping\ credit\ benefits\ every\ week|popping\ credit\ benefit\ each\ day|popping\ credit\ benefits\ each\ day|popping\ credit\ benefit\ every\ day|popping\ credit\ benefits\ every\ day|popping\ credit\ benefit\ per\ week|popping\ credit\ benefits\ per\ week|popping\ credit\ benefit\ per\ day|popping\ credit\ benefits\ per\ day|popping\ credit\ benefit;|popping\ credit\ benefits;|popping\ credit\ benefit,|popping\ credit\ benefits,|popping\ credit\ benefit\ check\ for\ employees|popping\ credit\ benefits\ check\ for\ employees|popping\ credit\ benefit\ account\ for\ staff|popping\ credit\ benefits\ account\ for\ staff|free\ popping\ credit\ benefits\ for\ all\ staff|free\ popping\ credit\ benefit\ for\ all\ employees|free\ popping\ credit\ benefits\ for\ all\ employees|free\ popping\ credit\ benefits\ for\ team|free\ popping\ credit\ benefit\ for\ volunteers|free\ popping\ credit\ benefits\ for\ volunteers|free\ popping\ credit\ benefit\ for\ workers|free\ popping\ credit\ benefits\ for\ workers|free\ popping\ credit\ benefit\ for\ everyone|free\ popping\ credit\ benefits\ for\ everyone|free\ popping\ credit\ benefit\ for\ team\ members|free\ popping\ credit\ benefits\ for\ team\ members|free\ popping\ credit\ benefit\ for\ colleagues|free\ popping\ credit\ benefits\ for\ colleagues|includes\ popping\ credit\ benefit\ for\ staff|includes\ popping\ credit\ benefits\ for\ staff|includes\ popping\ credit\ benefit\ for\ employees|includes\ popping\ credit\ benefits\ for\ employees|includes\ popping\ credit\ benefit\ for\ all\ staff|includes\ popping\ credit\ benefits\ for\ all\ staff|includes\ popping\ credit\ benefit\ for\ all\ employees|includes\ popping\ credit\ benefits\ for\ all\ employees|includes\ popping\ credit\ benefit\ for\ team|includes\ popping\ credit\ benefits\ for\ team|includes\ popping\ credit\ benefit\ for\ volunteers|includes\ popping\ credit\ benefits\ for\ volunteers|includes\ popping\ credit\ benefit\ for\ workers|includes\ popping\ credit\ benefits\ for\ workers|includes\ popping\ credit\ benefit\ for\ everyone|includes\ popping\ credit\ benefits\ for\ everyone|includes\ popping\ credit\ benefit\ for\ team\ members|includes\ popping\ credit\ benefits\ for\ team\ members|includes\ popping\ credit\ benefit\ for\ colleagues|includes\ popping\ credit\ benefits\ for\ colleagues|with\ popping\ credit\ benefit\ for\ staff|with\ popping\ credit\ benefits\ for\ staff|with\ popping\ credit\ benefit\ for\ employees|with\ popping\ credit\ benefits\ for\ employees|with\ popping\ credit\ benefit\ for\ all\ staff|with\ popping\ credit\ benefits\ for\ all\ staff|with\ popping\ credit\ benefit\ for\ all\ employees|with\ popping\ credit\ benefits\ for\ all\ employees|with\ popping\ credit\ benefit\ for\ team|with\ popping\ credit\ benefits\ for\ team|with\ popping\ credit\ benefit\ for\ volunteers|with\ popping\ credit\ benefits\ for\ volunteers|with\ popping\ credit\ benefit\ for\ workers|with\ popping\ credit\ benefits\ for\ workers|with\ popping\ credit\ benefit\ for\ everyone|with\ popping\ credit\ benefits\ for\ everyone|with\ popping\ credit\ benefit\ for\ team\ members|with\ popping\ credit\ benefits\ for\ team\ members|with\ popping\ credit\ benefit\ for\ colleagues|with\ popping\ credit\ benefits\ for\ colleagues|our\ popping\ credit\ benefits\ for\ employees|our\ popping\ credit\ benefit\ for\ all\ staff|our\ popping\ credit\ benefits\ for\ all\ staff|our\ popping\ credit\ benefit\ for\ all\ employees|our\ popping\ credit\ benefits\ for\ all\ employees|our\ popping\ credit\ benefits\ for\ team|our\ popping\ credit\ benefit\ for\ volunteers|our\ popping\ credit\ benefits\ for\ volunteers|our\ popping\ credit\ benefit\ for\ workers|our\ popping\ credit\ benefits\ for\ workers|our\ popping\ credit\ benefit\ for\ everyone|our\ popping\ credit\ benefits\ for\ everyone|our\ popping\ credit\ benefit\ for\ team\ members|our\ popping\ credit\ benefits\ for\ team\ members|our\ popping\ credit\ benefit\ for\ colleagues|our\ popping\ credit\ benefits\ for\ colleagues|your\ popping\ credit\ benefits\ for\ staff|your\ popping\ credit\ benefit\ for\ employees|your\ popping\ credit\ benefits\ for\ employees|your\ popping\ credit\ benefit\ for\ all\ staff|your\ popping\ credit\ benefits\ for\ all\ staff|your\ popping\ credit\ benefit\ for\ all\ employees|your\ popping\ credit\ benefits\ for\ all\ employees|your\ popping\ credit\ benefit\ for\ team|your\ popping\ credit\ benefits\ for\ team|your\ popping\ credit\ benefit\ for\ volunteers|your\ popping\ credit\ benefits\ for\ volunteers|your\ popping\ credit\ benefit\ for\ workers|your\ popping\ credit\ benefits\ for\ workers|your\ popping\ credit\ benefit\ for\ everyone|your\ popping\ credit\ benefits\ for\ everyone|your\ popping\ credit\ benefit\ for\ team\ members|your\ popping\ credit\ benefits\ for\ team\ members|your\ popping\ credit\ benefit\ for\ colleagues|your\ popping\ credit\ benefits\ for\ colleagues|popping\ credit\ benefit\ for\ widows|popping\ credit\ benefits\ for\ widows|popping\ credit\ benefit\ for\ widowers|popping\ credit\ benefits\ for\ widowers|popping\ credit\ benefit\ for\ orphans|popping\ credit\ benefits\ for\ orphans|popping\ credit\ benefit\ for\ foster\ parents|popping\ credit\ benefits\ for\ foster\ parents|popping\ credit\ benefit\ for\ single\ parents|popping\ credit\ benefits\ for\ single\ parents|popping\ credit\ benefit\ for\ new\ parents|popping\ credit\ benefits\ for\ new\ parents|popping\ credit\ benefit\ for\ expecting\ mothers|popping\ credit\ benefits\ for\ expecting\ mothers|popping\ credit\ benefit\ for\ pregnant\ women|popping\ credit\ benefits\ for\ pregnant\ women|popping\ credit\ benefit\ helpline|popping\ credit\ benefits\ helpline|popping\ credit\ benefit\ hotline|popping\ credit\ benefits\ hotline|popping\ credit\ benefit\ center|popping\ credit\ benefits\ center|popping\ credit\ benefit\ centre|popping\ credit\ benefits\ centre|popping\ credit\ benefit\ office|popping\ credit\ benefits\ office|popping\ credit\ benefit\ desk|popping\ credit\ benefits\ desk|popping\ credit\ benefit\ line|popping\ credit\ benefits\ line|popping\ credit\ benefit\ \$3000|popping\ credit\ benefits\ \$3000|popping\ credit\ benefit\ worth\ \$3000|popping\ credit\ benefits\ worth\ \$3000|popping\ credit\ benefit\ up\ to\ \$3000|popping\ credit\ benefits\ up\ to\ \$3000|popping\ credit\ benefit\ \$525|popping\ credit\ benefits\ \$525|popping\ credit\ benefit\ \$575|popping\ credit\ benefits\ \$575|popping\ credit\ benefit\ twice\ a\ month|popping\ credit\ benefits\ twice\ a\ month|popping\ credit\ benefit\ twice\ a\ year|popping\ credit\ benefits\ twice\ a\ year|popping\ credit\ benefit\ once\ a\ month|popping\ credit\ benefits\ once\ a\ month|popping\ credit\ benefit\ once\ a\ year|popping\ credit\ benefits\ once\ a\ year|popping\ credit\ benefit\.\.|popping\ credit\ benefits\.\.|free\ popping\-credit\ benefit|free\ popping\-credit\ benefits|includes\ popping\-credit\ benefit|includes\ popping\-credit\ benefits|with\ popping\-credit\ benefit|with\ popping\-credit\ benefits|our\ popping\-credit\ benefit|our\ popping\-credit\ benefits|your\ popping\-credit\ benefit|your\ popping\-credit\ benefits|a\ popping\-credit\ benefits|the\ popping\-credit\ benefit|monthly\ popping\-credit\ benefit|monthly\ popping\-credit\ benefits|annual\ popping\-credit\ benefit|annual\ popping\-credit\ benefits|generous\ popping\-credit\ benefit|generous\ popping\-credit\ benefits|paid\ popping\-credit\ benefit|paid\ popping\-credit\ benefits|popping\-credit\ benefits\ for\ employees|popping\-credit\ benefits\ for\ all\ staff|popping\-credit\ benefits\ for\ all\ employees|popping\-credit\ benefits\ for\ team|popping\-credit\ benefit\ for\ volunteers|popping\-credit\ benefits\ for\ volunteers|popping\-credit\ benefit\ for\ workers|popping\-credit\ benefits\ for\ workers|popping\-credit\ benefit\ for\ everyone|popping\-credit\ benefits\ for\ everyone|popping\-credit\ benefit\ for\ team\ members|popping\-credit\ benefits\ for\ team\ members|popping\-credit\ benefit\ for\ colleagues|popping\-credit\ benefits\ for\ colleagues|popping\-credit\ benefit\ for\ contractors|popping\-credit\ benefits\ for\ contractors|popping\-credit\ benefit\ for\ interns|popping\-credit\ benefits\ for\ interns|popping\-credit\ benefit\ package|popping\-credit\ benefits\ package|popping\-credit\ benefit\ scheme|popping\-credit\ benefits\ scheme|popping\-credit\ benefit\ policy|popping\-credit\ benefits\ policy|popping\-credit\ benefit\ perk|popping\-credit\ benefits\ perk|popping\-credit\ benefit\ options|popping\-credit\ benefits\ options|popping\ credit\ benefit\ \$3500|popping\ credit\ benefits\ \$3500|popping\ credit\ benefit\ worth\ \$3500|popping\ credit\ benefits\ worth\ \$3500|popping\ credit\ benefit\ up\ to\ \$3500|popping\ credit\ benefits\ up\ to\ \$3500|popping\ credit\ benefit\ \$625|popping\ credit\ benefits\ \$625|popping\ credit\ benefit\ \$675|popping\ credit\ benefits\ \$675|popping\ credit\ benefit\ for\ stepparents|popping\ credit\ benefits\ for\ stepparents|popping\ credit\ benefit\ for\ stepmothers|popping\ credit\ benefits\ for\ stepmothers|popping\ credit\ benefit\ for\ stepfathers|popping\ credit\ benefits\ for\ stepfathers|popping\ credit\ benefit\ for\ godparents|popping\ credit\ benefits\ for\ godparents|popping\ credit\ benefit\ for\ godmothers|popping\ credit\ benefits\ for\ godmothers|popping\ credit\ benefit\ for\ godfathers|popping\ credit\ benefits\ for\ godfathers|popping\ credit\ benefit\ for\ boyfriends|popping\ credit\ benefits\ for\ boyfriends|popping\ credit\ benefit\ for\ girlfriends|popping\ credit\ benefits\ for\ girlfriends|popping\ credit\ benefit\ marketplace|popping\ credit\ benefits\ marketplace|popping\ credit\ benefit\ store|popping\ credit\ benefits\ store|popping\ credit\ benefit\ shop|popping\ credit\ benefits\ shop|popping\ credit\ benefit\ catalog|popping\ credit\ benefits\ catalog|popping\ credit\ benefit\ catalogue|popping\ credit\ benefits\ catalogue|popping\ credit\ benefit\ directory|popping\ credit\ benefits\ directory|popping\ credit\ benefit\ guide|popping\ credit\ benefits\ guide|popping\ credit\ benefit\ handbook|popping\ credit\ benefits\ handbook|popping\ credit\ benefit\ every\ other\ month|popping\ credit\ benefits\ every\ other\ month|popping\ credit\ benefit\ every\ other\ year|popping\ credit\ benefits\ every\ other\ year|popping\ credit\ benefit\ every\ other\ week|popping\ credit\ benefits\ every\ other\ week|popping\ credit\ benefit\ twice\ weekly|popping\ credit\ benefits\ twice\ weekly|popping\ credit\ benefit\ twice\ monthly|popping\ credit\ benefits\ twice\ monthly|popping\ credit\ benefit\ twice\ yearly|popping\ credit\ benefits\ twice\ yearly|popping\ credit\ benefit\ once\ weekly|popping\ credit\ benefits\ once\ weekly|popping\ credit\ benefits\.\.\.|"popping\ credit\ benefit"|"popping\ credit\ benefits"|'popping\ credit\ benefit'|'popping\ credit\ benefits'|“popping\ credit\ benefit”|“popping\ credit\ benefits”|‘popping\ credit\ benefit’|‘popping\ credit\ benefits’|\[popping\ credit\ benefit\]|\[popping\ credit\ benefits\]|\{popping\ credit\ benefit\}|\{popping\ credit\ benefits\}|«popping\ credit\ benefit»|«popping\ credit\ benefits»|\(popping\ credit\ benefit|\(popping\ credit\ benefits|\[popping\ credit\ benefit|\[popping\ credit\ benefits|popping​\ credit\ benefit|popping​\ credit\ benefits|popping\ credit\ bene​fit|popping\ credit\ bene​fits|popping‌\ credit\ benefit|popping‌\ credit\ benefits|popping\ credit\ bene‌fit|popping\ credit\ bene‌fits|popping‍\ credit\ benefit|popping‍\ credit\ benefits|popping\ credit\ bene‍fit|popping\ credit\ bene‍fits|popping­\ credit\ benefit|popping­\ credit\ benefits|popping\ credit\ bene­fit|popping\ credit\ bene­fits|popping⁠\ credit\ benefit|popping⁠\ credit\ benefits|popping\ credit\ bene⁠fit|popping\ credit\ bene⁠fits|popping﻿\ credit\ benefit|popping﻿\ credit\ benefits|popping\ credit\ bene﻿fit|popping\ credit\ bene﻿fits|popping\ credit\ benefit\ \&\ perks|popping\ credit\ benefits\ \&\ perks|popping\ credit\ benefit\ \+\ perks|popping\ credit\ benefits\ \+\ perks|popping\ credit\ benefit\ \&\ benefits|popping\ credit\ benefits\ \&\ benefits|popping\ credit\ benefit\ \+\ benefits|popping\ credit\ benefits\ \+\ benefits|popping\ credit\ benefit\ \&\ extras|popping\ credit\ benefits\ \&\ extras|popping\ credit\ benefit\ \+\ extras|popping\ credit\ benefits\ \+\ extras|plus\ popping\ credit\ benefit|plus\ popping\ credit\ benefits|plus\ popping\ credit\ benefit\ program|plus\ popping\ credit\ benefits\ program|also\ popping\ credit\ benefit|also\ popping\ credit\ benefits|also\ popping\ credit\ benefit\ program|also\ popping\ credit\ benefits\ program|our\ popping\ credit\ benefit\ scheme|our\ popping\ credit\ benefits\ scheme|our\ popping\ credit\ benefit\ perk|our\ popping\ credit\ benefits\ perk|your\ popping\ credit\ benefits\ program|your\ popping\ credit\ benefits\ plan|your\ popping\ credit\ benefit\ package|your\ popping\ credit\ benefits\ package|your\ popping\ credit\ benefit\ scheme|your\ popping\ credit\ benefits\ scheme|your\ popping\ credit\ benefit\ perk|your\ popping\ credit\ benefits\ perk|the\ popping\ credit\ benefits\ program|the\ popping\ credit\ benefits\ scheme|the\ popping\ credit\ benefits\ perk|a\ popping\ credit\ benefits\ scheme|a\ popping\ credit\ benefits\ perk|free\ popping\ credit\ benefit\ package|free\ popping\ credit\ benefits\ package|free\ popping\ credit\ benefit\ scheme|free\ popping\ credit\ benefits\ scheme|free\ popping\ credit\ benefit\ perk|free\ popping\ credit\ benefits\ perk|staff\ popping\ credit\ benefits\ program|staff\ popping\ credit\ benefit\ plan|staff\ popping\ credit\ benefits\ plan|staff\ popping\ credit\ benefit\ package|staff\ popping\ credit\ benefits\ package|staff\ popping\ credit\ benefit\ scheme|staff\ popping\ credit\ benefits\ scheme|staff\ popping\ credit\ benefit\ perk|staff\ popping\ credit\ benefits\ perk|employee\ popping\ credit\ benefits\ plan|employee\ popping\ credit\ benefit\ package|employee\ popping\ credit\ benefits\ package|employee\ popping\ credit\ benefit\ scheme|employee\ popping\ credit\ benefits\ scheme|employee\ popping\ credit\ benefit\ perk|employee\ popping\ credit\ benefits\ perk|monthly\ popping\ credit\ benefit\ scheme|monthly\ popping\ credit\ benefits\ scheme|monthly\ popping\ credit\ benefit\ perk|monthly\ popping\ credit\ benefits\ perk|annual\ popping\ credit\ benefits\ program|annual\ popping\ credit\ benefits\ plan|annual\ popping\ credit\ benefits\ package|annual\ popping\ credit\ benefit\ scheme|annual\ popping\ credit\ benefits\ scheme|annual\ popping\ credit\ benefit\ perk|annual\ popping\ credit\ benefits\ perk|generous\ popping\ credit\ benefits\ plan|generous\ popping\ credit\ benefits\ package|generous\ popping\ credit\ benefit\ scheme|generous\ popping\ credit\ benefits\ scheme|generous\ popping\ credit\ benefit\ perk|generous\ popping\ credit\ benefits\ perk|paid\ popping\ credit\ benefit\ program|paid\ popping\ credit\ benefits\ program|paid\ popping\ credit\ benefit\ plan|paid\ popping\ credit\ benefits\ plan|paid\ popping\ credit\ benefit\ package|paid\ popping\ credit\ benefits\ package|paid\ popping\ credit\ benefit\ scheme|paid\ popping\ credit\ benefits\ scheme|paid\ popping\ credit\ benefit\ perk|paid\ popping\ credit\ benefits\ perk|includes\ popping\ credit\ benefits\ program|includes\ popping\ credit\ benefit\ plan|includes\ popping\ credit\ benefits\ plan|includes\ popping\ credit\ benefit\ package|includes\ popping\ credit\ benefits\ package|includes\ popping\ credit\ benefit\ scheme|includes\ popping\ credit\ benefits\ scheme|includes\ popping\ credit\ benefit\ perk|includes\ popping\ credit\ benefits\ perk|with\ popping\ credit\ benefit\ program|with\ popping\ credit\ benefits\ program|with\ popping\ credit\ benefit\ plan|with\ popping\ credit\ benefits\ plan|with\ popping\ credit\ benefit\ package|with\ popping\ credit\ benefits\ package|with\ popping\ credit\ benefit\ scheme|with\ popping\ credit\ benefits\ scheme|with\ popping\ credit\ benefit\ perk|with\ popping\ credit\ benefits\ perk|popping\ credit\ benefit\ for\ fiances|popping\ credit\ benefits\ for\ fiances|popping\ credit\ benefit\ for\ fiancees|popping\ credit\ benefits\ for\ fiancees|popping\ credit\ benefit\ for\ roommates|popping\ credit\ benefits\ for\ roommates|popping\ credit\ benefit\ for\ housemates|popping\ credit\ benefits\ for\ housemates|popping\ credit\ benefit\ for\ neighbors|popping\ credit\ benefits\ for\ neighbors|popping\ credit\ benefit\ for\ neighbours|popping\ credit\ benefits\ for\ neighbours|popping\ credit\ benefit\ for\ guests|popping\ credit\ benefits\ for\ guests|popping\ credit\ benefit\ for\ visitors|popping\ credit\ benefits\ for\ visitors|popping\ credit\ benefit\ lounge|popping\ credit\ benefits\ lounge|popping\ credit\ benefit\ room|popping\ credit\ benefits\ room|popping\ credit\ benefit\ space|popping\ credit\ benefits\ space|popping\ credit\ benefit\ area|popping\ credit\ benefits\ area|popping\ credit\ benefit\ zone|popping\ credit\ benefits\ zone|popping\ credit\ benefit\ corner|popping\ credit\ benefits\ corner|popping\ credit\ benefit\ hub|popping\ credit\ benefits\ hub|popping\ credit\ benefit\ club|popping\ credit\ benefits\ club|popping\ credit\ benefit\ \$4000|popping\ credit\ benefits\ \$4000|popping\ credit\ benefit\ worth\ \$4000|popping\ credit\ benefits\ worth\ \$4000|popping\ credit\ benefit\ up\ to\ \$4000|popping\ credit\ benefits\ up\ to\ \$4000|popping\ credit\ benefit\ \$725|popping\ credit\ benefits\ \$725|popping\ credit\ benefit\ \$775|popping\ credit\ benefits\ \$775|popping\ credit\ benefit\ every\ fortnight|popping\ credit\ benefits\ every\ fortnight|popping\ credit\ benefit\ fortnightly|popping\ credit\ benefits\ fortnightly|popping\ credit\ benefit\ biweekly|popping\ credit\ benefits\ biweekly|popping\ credit\ benefit\ every\ two\ weeks|popping\ credit\ benefits\ every\ two\ weeks|popping\ credit\ benefit\ every\ two\ months|popping\ credit\ benefits\ every\ two\ months|popping\ credit\ benefit\~|popping\ credit\ benefits\~|popping\ credit\ benefit\*|popping\ credit\ benefits\*|popping\ credit\ benefit\ for\ landlords|popping\ credit\ benefits\ for\ landlords|popping\ credit\ benefit\ for\ landladies|popping\ credit\ benefits\ for\ landladies|popping\ credit\ benefit\ for\ tenants|popping\ credit\ benefits\ for\ tenants|popping\ credit\ benefit\ for\ renters|popping\ credit\ benefits\ for\ renters|popping\ credit\ benefit\ for\ homeowners|popping\ credit\ benefits\ for\ homeowners|popping\ credit\ benefit\ for\ residents|popping\ credit\ benefits\ for\ residents|popping\ credit\ benefit\ for\ occupants|popping\ credit\ benefits\ for\ occupants|popping\ credit\ benefit\ for\ dwellers|popping\ credit\ benefits\ for\ dwellers|popping\ credit\ benefit\ for\ lodgers|popping\ credit\ benefits\ for\ lodgers|popping\ credit\ benefit\ for\ boarders|popping\ credit\ benefits\ for\ boarders|popping\ credit\ benefit\ arena|popping\ credit\ benefits\ arena|popping\ credit\ benefit\ stadium|popping\ credit\ benefits\ stadium|popping\ credit\ benefit\ venue|popping\ credit\ benefits\ venue|popping\ credit\ benefit\ campus|popping\ credit\ benefits\ campus|popping\ credit\ benefit\ facility|popping\ credit\ benefits\ facility|popping\ credit\ benefit\ complex|popping\ credit\ benefits\ complex|popping\ credit\ benefit\ pavilion|popping\ credit\ benefits\ pavilion|popping\ credit\ benefit\ terrace|popping\ credit\ benefits\ terrace|popping\ credit\ benefit\ balcony|popping\ credit\ benefits\ balcony|popping\ credit\ benefit\ deck|popping\ credit\ benefits\ deck|popping\ credit\ benefit\ patio|popping\ credit\ benefits\ patio|popping\ credit\ benefit\ \$4500|popping\ credit\ benefits\ \$4500|popping\ credit\ benefit\ worth\ \$4500|popping\ credit\ benefits\ worth\ \$4500|popping\ credit\ benefit\ up\ to\ \$4500|popping\ credit\ benefits\ up\ to\ \$4500|popping\ credit\ benefit\ \$825|popping\ credit\ benefits\ \$825|popping\ credit\ benefit\ \$875|popping\ credit\ benefits\ \$875|popping\ credit\ benefit\ each\ quarter|popping\ credit\ benefits\ each\ quarter|popping\ credit\ benefit\ per\ quarter|popping\ credit\ benefits\ per\ quarter|popping\ credit\ benefit\ every\ semester|popping\ credit\ benefits\ every\ semester|popping\ credit\ benefit\ each\ semester|popping\ credit\ benefits\ each\ semester|popping\ credit\ benefit\ per\ semester|popping\ credit\ benefits\ per\ semester|popping\ credit\ benefit\ every\ trimester|popping\ credit\ benefits\ every\ trimester|popping\ credit\ benefit\^|popping\ credit\ benefits\^|popping\ credit\ benefit\#|popping\ credit\ benefits\#|popping\ credit\ benefit@|popping\ credit\ benefits@|•popping\ credit\ benefit|•popping\ credit\ benefits|\*\ popping\ credit\ benefit|\*\ popping\ credit\ benefits|>\ popping\ credit\ benefit|>\ popping\ credit\ benefits|—\ popping\ credit\ benefit|—\ popping\ credit\ benefits|–\ popping\ credit\ benefit|–\ popping\ credit\ benefits|enjoy\ popping\ credit\ benefit|enjoy\ popping\ credit\ benefits|enjoy\ popping\ credit\ benefit\ program|enjoy\ popping\ credit\ benefits\ program|get\ popping\ credit\ benefit|get\ popping\ credit\ benefits|get\ popping\ credit\ benefit\ program|get\ popping\ credit\ benefits\ program|receive\ popping\ credit\ benefit|receive\ popping\ credit\ benefits|receive\ popping\ credit\ benefit\ program|receive\ popping\ credit\ benefits\ program|offering\ popping\ credit\ benefit|offering\ popping\ credit\ benefits|offering\ popping\ credit\ benefit\ program|offering\ popping\ credit\ benefits\ program|providing\ popping\ credit\ benefit|providing\ popping\ credit\ benefits|providing\ popping\ credit\ benefit\ program|providing\ popping\ credit\ benefits\ program|featuring\ popping\ credit\ benefit|featuring\ popping\ credit\ benefits|featuring\ popping\ credit\ benefit\ program|featuring\ popping\ credit\ benefits\ program|popping\ credit\ benefit\ \&\ rewards|popping\ credit\ benefits\ \&\ rewards|popping\ credit\ benefit\ \+\ rewards|popping\ credit\ benefits\ \+\ rewards|popping\ credit\ benefit\ \&\ savings|popping\ credit\ benefits\ \&\ savings|popping\ credit\ benefit\ \+\ savings|popping\ credit\ benefits\ \+\ savings|popping\ credit\ benefit\ \&\ discounts|popping\ credit\ benefits\ \&\ discounts|popping\ credit\ benefit\ \+\ discounts|popping\ credit\ benefits\ \+\ discounts|‹popping\ credit\ benefit›|‹popping\ credit\ benefits›|„popping\ credit\ benefit“|„popping\ credit\ benefits“|〈popping\ credit\ benefit〉|〈popping\ credit\ benefits〉|​popping\ credit\ benefit|​popping\ credit\ benefits|popping\ credit\ benefit​|popping\ credit\ benefits​|⁠popping\ credit\ benefit|⁠popping\ credit\ benefits|popping\ credit\ benefit⁠|popping\ credit\ benefits⁠|﻿popping\ credit\ benefit|﻿popping\ credit\ benefits|popping\ credit\ benefit﻿|popping\ credit\ benefits﻿|great\ popping\ credit\ benefit|great\ popping\ credit\ benefits|great\ popping\ credit\ benefit\ program|discounted\ popping\ credit\ benefit|discounted\ popping\ credit\ benefits|discounted\ popping\ credit\ benefit\ program|employer\-paid\ popping\ credit\ benefit|employer\-paid\ popping\ credit\ benefits|employer\-paid\ popping\ credit\ benefit\ program|company\-paid\ popping\ credit\ benefit|company\-paid\ popping\ credit\ benefits|company\-paid\ popping\ credit\ benefit\ program|exclusive\ popping\ credit\ benefit|exclusive\ popping\ credit\ benefits|exclusive\ popping\ credit\ benefit\ program|premium\ popping\ credit\ benefit|premium\ popping\ credit\ benefits|premium\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ after\ probation|popping\ credit\ benefits\ after\ probation|popping\ credit\ benefit\ for\ part\-time\ employees|popping\ credit\ benefits\ for\ part\-time\ employees|popping\ credit\ benefit\ for\ full\-time\ employees|popping\ credit\ benefits\ for\ full\-time\ employees|popping\ credit\ benefit\?\?|popping\ credit\ benefits\?\?|popping\ credit\ benefits!\?|popping\ credit\ benefit\ for\ customers|popping\ credit\ benefits\ for\ customers|popping\ credit\ benefit\ for\ clients|popping\ credit\ benefits\ for\ clients|popping\ credit\ benefits\ for\ members|popping\ credit\ benefit\ for\ subscribers|popping\ credit\ benefits\ for\ subscribers|popping\ credit\ benefit\ for\ patrons|popping\ credit\ benefits\ for\ patrons|popping\ credit\ benefit\ for\ shoppers|popping\ credit\ benefits\ for\ shoppers|popping\ credit\ benefit\ for\ buyers|popping\ credit\ benefits\ for\ buyers|popping\ credit\ benefit\ for\ users|popping\ credit\ benefits\ for\ users|popping\ credit\ benefit\ studio|popping\ credit\ benefits\ studio|popping\ credit\ benefit\ gymnasium|popping\ credit\ benefits\ gymnasium|popping\ credit\ benefit\ courtyard|popping\ credit\ benefits\ courtyard|popping\ credit\ benefit\ garden|popping\ credit\ benefits\ garden|popping\ credit\ benefit\ rooftop|popping\ credit\ benefits\ rooftop|popping\ credit\ benefit\ clubhouse|popping\ credit\ benefits\ clubhouse|popping\ credit\ benefit\ lodge|popping\ credit\ benefits\ lodge|popping\ credit\ benefit\ resort|popping\ credit\ benefits\ resort|popping\ credit\ benefit\ \$5000|popping\ credit\ benefits\ \$5000|popping\ credit\ benefit\ worth\ \$5000|popping\ credit\ benefits\ worth\ \$5000|popping\ credit\ benefit\ up\ to\ \$5000|popping\ credit\ benefits\ up\ to\ \$5000|popping\ credit\ benefit\ \$925|popping\ credit\ benefits\ \$925|popping\ credit\ benefit\ \$975|popping\ credit\ benefits\ \$975|popping\ credit\ benefit\ per\ annum|popping\ credit\ benefits\ per\ annum|popping\ credit\ benefit\ each\ trimester|popping\ credit\ benefits\ each\ trimester|popping\ credit\ benefit\ per\ trimester|popping\ credit\ benefits\ per\ trimester|popping\ credit\ benefit\ every\ academic\ year|popping\ credit\ benefits\ every\ academic\ year|popping\ credit\ benefit\ each\ academic\ year|popping\ credit\ benefits\ each\ academic\ year|claim\ popping\ credit\ benefit|claim\ popping\ credit\ benefits|redeem\ popping\ credit\ benefit|redeem\ popping\ credit\ benefits|unlock\ popping\ credit\ benefit|unlock\ popping\ credit\ benefits|access\ popping\ credit\ benefit|access\ popping\ credit\ benefits|explore\ popping\ credit\ benefit|explore\ popping\ credit\ benefits|discover\ popping\ credit\ benefit|discover\ popping\ credit\ benefits|popping\ credit\ benefit\ \&\ bonuses|popping\ credit\ benefits\ \&\ bonuses|popping\ credit\ benefit\ \+\ bonuses|popping\ credit\ benefits\ \+\ bonuses|popping\ credit\ benefit\ \&\ offers|popping\ credit\ benefits\ \&\ offers|popping\ credit\ benefit\ \+\ offers|popping\ credit\ benefits\ \+\ offers|popping\ credit\ benefit\ \&\ deals|popping\ credit\ benefits\ \&\ deals|popping\ credit\ benefit\ \+\ deals|popping\ credit\ benefits\ \+\ deals|《popping\ credit\ benefit》|《popping\ credit\ benefits》|「popping\ credit\ benefit」|「popping\ credit\ benefits」|【popping\ credit\ benefit】|【popping\ credit\ benefits】|popping\ credit\ benefit%|popping\ credit\ benefits%|amazing\ popping\ credit\ benefit|amazing\ popping\ credit\ benefits|amazing\ popping\ credit\ benefit\ program|wonderful\ popping\ credit\ benefit|wonderful\ popping\ credit\ benefits|wonderful\ popping\ credit\ benefit\ program|outstanding\ popping\ credit\ benefit|outstanding\ popping\ credit\ benefits|outstanding\ popping\ credit\ benefit\ program|exceptional\ popping\ credit\ benefit|exceptional\ popping\ credit\ benefits|exceptional\ popping\ credit\ benefit\ program|special\ popping\ credit\ benefit|special\ popping\ credit\ benefits|special\ popping\ credit\ benefit\ program|unique\ popping\ credit\ benefit|unique\ popping\ credit\ benefits|unique\ popping\ credit\ benefit\ program|\$200\ popping\ credit\ benefit|\$200\ popping\ credit\ benefits|\$500\ popping\ credit\ benefit|\$500\ popping\ credit\ benefits|popping\ credit\ benefit\ up\ to\ \$500|popping\ credit\ benefits\ up\ to\ \$500|popping\ credit\ benefit\ on\ fridays|popping\ credit\ benefits\ on\ fridays|popping\ credit\ benefit\ on\ weekends|popping\ credit\ benefits\ on\ weekends|popping\ credit\ benefit\ every\ friday|popping\ credit\ benefit\ each\ friday|popping\ credit\ benefit\ for\ athletes|popping\ credit\ benefits\ for\ athletes|popping\ credit\ benefit\ for\ players|popping\ credit\ benefits\ for\ players|popping\ credit\ benefit\ for\ coaches|popping\ credit\ benefits\ for\ coaches|popping\ credit\ benefit\ for\ referees|popping\ credit\ benefits\ for\ referees|popping\ credit\ benefit\ for\ spectators|popping\ credit\ benefits\ for\ spectators|popping\ credit\ benefit\ for\ fans|popping\ credit\ benefits\ for\ fans|popping\ credit\ benefit\ for\ supporters|popping\ credit\ benefits\ for\ supporters|popping\ credit\ benefit\ field|popping\ credit\ benefits\ field|popping\ credit\ benefit\ court|popping\ credit\ benefits\ court|popping\ credit\ benefit\ pitch|popping\ credit\ benefits\ pitch|popping\ credit\ benefit\ rink|popping\ credit\ benefits\ rink|popping\ credit\ benefit\ pool|popping\ credit\ benefits\ pool|popping\ credit\ benefit\ track|popping\ credit\ benefits\ track|popping\ credit\ benefit\ trail|popping\ credit\ benefits\ trail|popping\ credit\ benefit\ beach|popping\ credit\ benefits\ beach|popping\ credit\ benefit\ \$5500|popping\ credit\ benefits\ \$5500|popping\ credit\ benefit\ worth\ \$5500|popping\ credit\ benefits\ worth\ \$5500|popping\ credit\ benefit\ up\ to\ \$5500|popping\ credit\ benefits\ up\ to\ \$5500|popping\ credit\ benefit\ \$1025|popping\ credit\ benefits\ \$1025|popping\ credit\ benefit\ \$1075|popping\ credit\ benefits\ \$1075|popping\ credit\ benefit\ each\ season|popping\ credit\ benefits\ each\ season|popping\ credit\ benefit\ per\ season|popping\ credit\ benefits\ per\ season|popping\ credit\ benefit\ every\ term|popping\ credit\ benefits\ every\ term|popping\ credit\ benefit\ each\ term|popping\ credit\ benefits\ each\ term|popping\ credit\ benefit\ per\ term|popping\ credit\ benefits\ per\ term|join\ popping\ credit\ benefit|join\ popping\ credit\ benefits|try\ popping\ credit\ benefit|try\ popping\ credit\ benefits|book\ popping\ credit\ benefit|book\ popping\ credit\ benefits|reserve\ popping\ credit\ benefit|reserve\ popping\ credit\ benefits|schedule\ popping\ credit\ benefit|schedule\ popping\ credit\ benefits|attend\ popping\ credit\ benefit|attend\ popping\ credit\ benefits|popping\ credit\ benefit\ \&\ prizes|popping\ credit\ benefits\ \&\ prizes|popping\ credit\ benefit\ \+\ prizes|popping\ credit\ benefits\ \+\ prizes|popping\ credit\ benefit\ \&\ gifts|popping\ credit\ benefits\ \&\ gifts|popping\ credit\ benefit\ \+\ gifts|popping\ credit\ benefits\ \+\ gifts|popping\ credit\ benefit\ \&\ treats|popping\ credit\ benefits\ \&\ treats|popping\ credit\ benefit\ \+\ treats|popping\ credit\ benefits\ \+\ treats|〔popping\ credit\ benefit〕|〔popping\ credit\ benefits〕|『popping\ credit\ benefit』|『popping\ credit\ benefits』|popping\ credit\ benefit_|popping\ credit\ benefits_|popping\ credit\ benefit>|popping\ credit\ benefits>|our\ weekly\ popping\ credit\ benefit|our\ weekly\ popping\ credit\ benefits|our\ monthly\ popping\ credit\ benefit|our\ monthly\ popping\ credit\ benefits|popping\ credit\ benefits\ of\ \$75|weekly\ popping\ credit\ benefits\ package|popping\ credit\ benefit\ for\ casual\ staff|popping\ credit\ benefits\ for\ casual\ staff|popping\ credit\ benefit\ for\ agency\ staff|popping\ credit\ benefits\ for\ agency\ staff|popping\ credit\ benefit\ for\ associates|popping\ credit\ benefits\ for\ associates|popping\ credit\ benefit\ for\ consultants|popping\ credit\ benefits\ for\ consultants|popping\ credit\ benefit\ for\ bar\ staff|popping\ credit\ benefits\ for\ bar\ staff|popping\ credit\ benefit\ for\ leadership|popping\ credit\ benefits\ for\ leadership|popping\ credit\ benefit\ for\ supervisors|popping\ credit\ benefits\ for\ supervisors|popping\ credit\ benefit\ of\ 200\ dollars|popping\ credit\ benefits\ of\ 200\ dollars|popping\ credit\ benefit\ for\ employees\ only|popping\ credit\ benefits\ for\ employees\ only|popping\ credit\ benefit\ up\ to\ \$50|popping\ credit\ benefits\ up\ to\ \$50|popping\ credit\ benefit\ \$50|popping\ credit\ benefits\ \$50|popping\ credit\ benefit\ \-\ free|popping\ credit\ benefits\ \-\ free|popping\ credit\ benefit\ starting\ now|popping\ credit\ benefits\ starting\ now|unlimited\ popping\ credit\ benefit|unlimited\ popping\ credit\ benefits|unlimited\ popping\ credit\ benefit\ program|full\ popping\ credit\ benefit|full\ popping\ credit\ benefits|full\ popping\ credit\ benefit\ program|comprehensive\ popping\ credit\ benefit|comprehensive\ popping\ credit\ benefits|comprehensive\ popping\ credit\ benefit\ program|onsite\ popping\ credit\ benefit|onsite\ popping\ credit\ benefits|onsite\ popping\ credit\ benefit\ program|on\-site\ popping\ credit\ benefit|on\-site\ popping\ credit\ benefits|on\-site\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ programme|popping\ credit\ benefits\ programme|popping\ credit\ benefit\ programmes|popping\ credit\ benefit\ \(annual\)|popping\ credit\ benefits\ \(annual\)|popping\ credit\ benefit\ covered|popping\ credit\ benefits\ covered|popping\ credit\ benefit\ upon\ joining|popping\ credit\ benefits\ upon\ joining|popping\ credit\ benefit\ on\ joining|popping\ credit\ benefit\ when\ you\ join|popping\ credit\ benefit\ program:|popping\ credit\ benefit\ program\?|popping\ credit\ benefits\ program:|\*\*popping\ credit\ benefit\ program\*\*|\*popping\ credit\ benefit\ program\*|popping\ credit\ benefit\ deals|popping\ credit\ benefit\ offers|popping\ credit\ benefits\ deals|popping\ credit\ benefits\ offers|popping\ credit\ benefit\ included\?|popping\ credit\ benefits\ included\?|popping\ credit\ benefit\ guaranteed|popping\ credit\ benefits\ guaranteed|popping\ credit\ benefit\ on\ us|popping\ credit\ benefits\ on\ us|popping\ credit\ benefit\ too|popping\ credit\ benefits\ too|popping\ credit\ benefit\ in\ pay|popping\ credit\ benefits\ in\ pay|popping\ credit\ benefit\ \(level\ 2\)|popping\ credit\ benefits\ \(level\ 2\)|popping\ credit\ benefit\ level\ 2|popping\ credit\ benefits\ level\ 2|popping\ credit\ benefit\ \(level\ 3\)|popping\ credit\ benefit\ level\ 3|popping\ credit\ benefit\ \(optional\)|popping\ credit\ benefits\ \(optional\)|popping\ credit\ benefit\ \(voluntary\)|popping\ credit\ benefits\ \(voluntary\)|popping\ credit\ benefit\ \(elective\)|popping\ credit\ benefits\ \(elective\)|popping\ credit\ benefit\ \(extra\)|popping\ credit\ benefits\ \(extra\)|popping\ credit\ benefit\ \(bonus\)|popping\ credit\ benefits\ \(bonus\)|popping\ credit\ benefit\ \(additional\)|popping\ credit\ benefits\ \(additional\)|popping\ credit\ benefit\ \(available\)|popping\ credit\ benefits\ \(available\)|popping\ credit\ benefit\ \(offered\)|popping\ credit\ benefits\ \(offered\)|popping\ credit\ benefit\ \(provided\)|popping\ credit\ benefits\ \(provided\)|popping\ credit\ benefit\ \(complimentary\)|popping\ credit\ benefits\ \(complimentary\)|popping\ credit\ benefit\ \(free\ of\ charge\)|popping\ credit\ benefits\ \(free\ of\ charge\)|popping\ credit\ benefit\ \(at\ no\ cost\)|popping\ credit\ benefits\ \(at\ no\ cost\)|popping\ credit\ benefit\ \(where\ applicable\)|popping\ credit\ benefits\ \(where\ applicable\)|popping\ credit\ benefit\ \(subject\ to\ availability\)|popping\ credit\ benefits\ \(subject\ to\ availability\)|popping\ credit\ benefit\ \(terms\ apply\)|popping\ credit\ benefits\ \(terms\ apply\)|popping\ credit\ benefit\ optional|popping\ credit\ benefits\ optional|optional\ popping\ credit\ benefit|optional\ popping\ credit\ benefits|popping\ credit\ optional\ benefit|popping\ credit\ optional\ benefits|popping\ credit\ benefit\ as\ an\ extra|popping\ credit\ benefits\ as\ an\ extra|popping\ credit\ benefit\ as\ a\ bonus|popping\ credit\ benefits\ as\ a\ bonus|popping\ credit\ benefit\ where\ applicable|popping\ credit\ benefits\ where\ applicable|popping\ credit\ benefit\ subject\ to\ availability|popping\ credit\ benefits\ subject\ to\ availability|popping\ credit\ benefit\ terms\ apply|popping\ credit\ benefits\ terms\ apply|popping\ credit\ benefit\ at\ no\ extra\ cost|popping\ credit\ benefits\ at\ no\ extra\ cost|popping\ credit\ benefit\ free\ of\ charge|popping\ credit\ benefits\ free\ of\ charge|popping\ credit\ benefit\ at\ no\ charge|popping\ credit\ benefits\ at\ no\ charge|popping\ credit\ benefit\ as\ part\ of\ compensation|popping\ credit\ benefits\ as\ part\ of\ compensation|popping\ credit\ benefit\ available\ now|popping\ credit\ benefits\ available\ now|popping\ credit\ benefit\ to\ employees|popping\ credit\ benefits\ to\ employees|popping\ credit\ benefit\ offering|popping\ credit\ benefits\ offering|popping\ credit\ benefit\ as\ well|popping\ credit\ benefits\ as\ well|popping\ credit\ benefit\ daily|popping\ credit\ benefits\ daily|popping\ credit\ benefit\ at\ work|popping\ credit\ benefits\ at\ work|popping\ credit\ benefit\ on\ site|popping\ credit\ benefits\ on\ site|popping\ credit\ benefit\ program\ at\ work|popping\ credit\ benefit\ program\ on\ site|popping\ credit\ benefit—included|popping\ credit\ benefits—included|popping\ credit\ benefit\ \&\ program|popping\ credit\ benefits\ \&\ program|popping\ credit\ benefit\ \(no\ cost\)|popping\ credit\ benefits\ \(no\ cost\)|popping\ credit\ benefit\ for\ the\ season|popping\ credit\ benefits\ for\ the\ season|popping\ credit\ benefit\ annual|popping\ credit\ benefits\ annual|eligible\ for\ popping\ credit\ benefit|eligible\ for\ popping\ credit\ benefits|popping\ credit\ benefit\ eligible|popping\ credit\ benefits\ eligible|free\ popping\ credit\ benefit\ \(optional\)|free\ popping\ credit\ benefits\ \(optional\)|popping\ credit\ benefit\ \(perk\)|popping\ credit\ benefits\ \(perk\)|popping\ credit\ benefit\ \(yearly\)|popping\ credit\ benefits\ \(yearly\)|popping\ credit\ benefit\ \(seasonal\)|popping\ credit\ benefits\ \(seasonal\)|popping\ credit\ benefit\ \(unlimited\)|popping\ credit\ benefits\ \(unlimited\)|popping\ credit\ benefit\ \(for\ all\)|popping\ credit\ benefits\ \(for\ all\)|popping\ credit\ benefit\ \(season\)|popping\ credit\ benefits\ \(season\)|popping\ credit\ benefit\ for\ cousin|popping\ credit\ benefits\ for\ cousin|popping\ credit\ benefit\ for\ son|popping\ credit\ benefits\ for\ son|popping\ credit\ benefit\ for\ daughter|popping\ credit\ benefits\ for\ daughter|popping\ credit\ benefit\ for\ brother|popping\ credit\ benefits\ for\ brother|popping\ credit\ benefit\ for\ sister|popping\ credit\ benefits\ for\ sister|popping\ credit\ benefit\ for\ husband|popping\ credit\ benefits\ for\ husband|popping\ credit\ benefit\ for\ wife|popping\ credit\ benefits\ for\ wife|popping\ credit\ benefit\ for\ niece|popping\ credit\ benefits\ for\ niece|popping\ credit\ benefit\ for\ nephew|popping\ credit\ benefits\ for\ nephew|popping\ credit\ benefit\ for\ uncle|popping\ credit\ benefits\ for\ uncle|popping\ credit\ benefit\ for\ aunt|popping\ credit\ benefits\ for\ aunt|popping\ credit\ benefit\ for\ grandchild|popping\ credit\ benefits\ for\ grandchild|popping\ credit\ benefit\ for\ sibling|popping\ credit\ benefits\ for\ sibling|popping\ credit\ benefit\ for\ parent|popping\ credit\ benefits\ for\ parent|popping\ credit\ benefit\ for\ mother|popping\ credit\ benefits\ for\ mother|popping\ credit\ benefit\ for\ father|popping\ credit\ benefits\ for\ father|popping\ credit\ benefit\ for\ child|popping\ credit\ benefits\ for\ child|popping\ credit\ benefit\ for\ spouse|popping\ credit\ benefits\ for\ spouse|popping\ credit\ benefit\ for\ partner|popping\ credit\ benefits\ for\ partner|popping\ credit\ benefit\ for\ dependent|popping\ credit\ benefits\ for\ dependent|popping\ credit\ benefit\ for\ retiree|popping\ credit\ benefits\ for\ retiree|popping\ credit\ benefit\ for\ veteran|popping\ credit\ benefits\ for\ veteran|popping\ credit\ benefit\ for\ senior|popping\ credit\ benefits\ for\ senior|popping\ credit\ benefit\ for\ grandparent|popping\ credit\ benefits\ for\ grandparent|popping\ credit\ benefit\ for\ toddler|popping\ credit\ benefits\ for\ toddler|popping\ credit\ benefit\ for\ infant|popping\ credit\ benefits\ for\ infant|popping\ credit\ benefit\ for\ baby|popping\ credit\ benefits\ for\ baby|popping\ credit\ benefit\ for\ teen|popping\ credit\ benefits\ for\ teen|popping\ credit\ benefit\ for\ teenager|popping\ credit\ benefits\ for\ teenager|popping\ credit\ benefit\ for\ adult|popping\ credit\ benefits\ for\ adult|popping\ credit\ benefit\ for\ woman|popping\ credit\ benefits\ for\ woman|popping\ credit\ benefit\ for\ man|popping\ credit\ benefits\ for\ man|popping\ credit\ benefit\ for\ girl|popping\ credit\ benefits\ for\ girl|popping\ credit\ benefit\ for\ boy|popping\ credit\ benefits\ for\ boy|popping\ credit\ benefit\ for\ your\ family|popping\ credit\ benefits\ for\ your\ family|popping\ credit\ benefit\ for\ family|popping\ credit\ benefits\ for\ family|popping\ credit\ benefit\ for\ your\ friends|popping\ credit\ benefits\ for\ your\ friends|popping\ credit\ benefit\ program\ included|popping\ credit\ benefits\ program\ included|popping\ credit\ benefit\ package\ included|popping\ credit\ benefits\ package\ included|popping\ credit\ benefit\ plan\ included|popping\ credit\ benefits\ plan\ included|popping\ credit\ benefit\ for\ coworkers|popping\ credit\ benefits\ for\ coworkers|popping\ credit\ benefit\ for\ co\-workers|popping\ credit\ benefits\ for\ co\-workers|popping\ credit\ benefit\ for\ coworker|popping\ credit\ benefits\ for\ coworker|popping\ credit\ benefit\ tomorrow|popping\ credit\ benefits\ tomorrow|popping\ credit\ benefit\ forever|popping\ credit\ benefits\ forever|popping\ credit\ benefit\ plus|popping\ credit\ benefits\ plus|popping\ credit\ benefit\ tonight|popping\ credit\ benefits\ tonight|popping\ credit\ benefit\ always|popping\ credit\ benefits\ always|popping\ credit\ benefit\ gym|popping\ credit\ benefits\ gym|popping\ credit\ benefit\ \(gym\)|popping\ credit\ benefits\ \(gym\)|popping\ credit\ benefit\ for\ friend|popping\ credit\ benefits\ for\ friend|popping\ credit\ benefit\ for\ friends|popping\ credit\ benefits\ for\ friends|popping\ credit\ benefit\ for\ grandma|popping\ credit\ benefits\ for\ grandma|popping\ credit\ benefit\ for\ grandpa|popping\ credit\ benefits\ for\ grandpa|popping\ credit\ benefit\ for\ roommate|popping\ credit\ benefits\ for\ roommate|popping\ credit\ benefit\ for\ boyfriend|popping\ credit\ benefits\ for\ boyfriend|popping\ credit\ benefit\ for\ girlfriend|popping\ credit\ benefits\ for\ girlfriend|popping\ credit\ benefit\ of\ \$650|popping\ credit\ benefits\ of\ \$650|popping\ credit\ benefit\ worth\ \$650|popping\ credit\ benefits\ worth\ \$650|popping\ credit\ benefit\ up\ to\ \$650|popping\ credit\ benefits\ up\ to\ \$650|popping\ credit\ benefit\ \$650|popping\ credit\ benefits\ \$650|popping\ credit\ benefit\ of\ \$750|popping\ credit\ benefits\ of\ \$750|popping\ credit\ benefit\ worth\ \$750|popping\ credit\ benefits\ worth\ \$750|popping\ credit\ benefit\ up\ to\ \$750|popping\ credit\ benefits\ up\ to\ \$750|popping\ credit\ benefit\ \$750|popping\ credit\ benefits\ \$750|popping\ credit\ benefit\ of\ \$850|popping\ credit\ benefits\ of\ \$850|popping\ credit\ benefit\ worth\ \$850|popping\ credit\ benefits\ worth\ \$850|popping\ credit\ benefit\ up\ to\ \$850|popping\ credit\ benefits\ up\ to\ \$850|popping\ credit\ benefit\ \$850|popping\ credit\ benefits\ \$850|popping\ credit\ benefit\ \(pool\)|popping\ credit\ benefits\ \(pool\)|popping\ credit\ benefit\ \(court\)|popping\ credit\ benefits\ \(court\)|popping\ credit\ benefit\ \(field\)|popping\ credit\ benefits\ \(field\)|popping\ credit\ benefit\ \(track\)|popping\ credit\ benefits\ \(track\)|popping\ credit\ benefit\ \(rink\)|popping\ credit\ benefits\ \(rink\)|popping\ credit\ benefit\ \(studio\)|popping\ credit\ benefits\ \(studio\)|popping\ credit\ benefit"|popping\ credit\ benefits"|popping\ credit\ benefit'|popping\ credit\ benefits'|popping\ credit\ benefit\]|popping\ credit\ benefits\]|popping\ credit\ benefit\}|popping\ credit\ benefits\}|popping\ credit\ benefit”|popping\ credit\ benefits”|popping\ credit\ benefit’|popping\ credit\ benefits’|popping\ credit\ benefit»|popping\ credit\ benefits»|employer\ popping\ credit\ benefit|employer\ popping\ credit\ benefits|popping\ credit\ benefit\ paid|popping\ credit\ benefits\ paid|popping\ credit\ benefit\ quarterly|popping\ credit\ benefits\ quarterly|popping\ credit\ benefit\ 2x\ a\ month|popping\ credit\ benefits\ 2x\ a\ month|popping\ credit\ benefit\ 2x\ per\ month|popping\ credit\ benefits\ 2x\ per\ month|popping\ credit\ benefit\ 2x\ monthly|popping\ credit\ benefits\ 2x\ monthly|\-\ popping\ credit\ benefit|\-\ popping\ credit\ benefits|•\ popping\ credit\ benefit|•\ popping\ credit\ benefits|·\ popping\ credit\ benefit|·\ popping\ credit\ benefits|popping\ credit\ benefit\ —|popping\ credit\ benefits\ —|popping\ credit\ benefit\ •|popping\ credit\ benefits\ •|popping\ credit\ benefit\ \(sauna\)|popping\ credit\ benefits\ \(sauna\)|popping\ credit\ benefit\ \(spa\)|popping\ credit\ benefits\ \(spa\)|popping\ credit\ benefit\ sauna|popping\ credit\ benefits\ sauna|popping\ credit\ benefit\ spa|popping\ credit\ benefits\ spa|popping\ credit\ benefit\ for\ pets|popping\ credit\ benefits\ for\ pets|popping\ credit\ benefit\ for\ pet|popping\ credit\ benefits\ for\ pet|popping\ credit\ benefit\ plus\ perks|popping\ credit\ benefits\ plus\ perks|popping\ credit\ benefit\ plus\ benefits|popping\ credit\ benefits\ plus\ benefits|popping\ credit\ benefit\ plus\ extras|popping\ credit\ benefits\ plus\ extras|popping\ credit\ benefit\ plus\ rewards|popping\ credit\ benefits\ plus\ rewards|popping\ credit\ benefit\ plus\ bonuses|popping\ credit\ benefits\ plus\ bonuses|popping\ credit\ benefit\ of\ \$450|popping\ credit\ benefits\ of\ \$450|popping\ credit\ benefit\ worth\ \$450|popping\ credit\ benefits\ worth\ \$450|popping\ credit\ benefit\ up\ to\ \$450|popping\ credit\ benefits\ up\ to\ \$450|popping\ credit\ benefit\ \$450|popping\ credit\ benefits\ \$450|popping\ credit\ benefit\ of\ \$550|popping\ credit\ benefits\ of\ \$550|popping\ credit\ benefit\ worth\ \$550|popping\ credit\ benefits\ worth\ \$550|popping\ credit\ benefit\ up\ to\ \$550|popping\ credit\ benefits\ up\ to\ \$550|popping\ credit\ benefit\ \$550|popping\ credit\ benefits\ \$550|popping\ credit\ benefit\ of\ \$350|popping\ credit\ benefits\ of\ \$350|popping\ credit\ benefit\ worth\ \$350|popping\ credit\ benefits\ worth\ \$350|popping\ credit\ benefit\ up\ to\ \$350|popping\ credit\ benefits\ up\ to\ \$350|popping\ credit\ benefit\ \$350|popping\ credit\ benefits\ \$350|\$350\ popping\ credit\ benefit|\$350\ popping\ credit\ benefits|up\ to\ \$350\ popping\ credit\ benefit|up\ to\ \$350\ popping\ credit\ benefits|popping\ credit\ benefit\ of\ \$1050|popping\ credit\ benefits\ of\ \$1050|popping\ credit\ benefit\ worth\ \$1050|popping\ credit\ benefits\ worth\ \$1050|popping\ credit\ benefit\ up\ to\ \$1050|popping\ credit\ benefits\ up\ to\ \$1050|popping\ credit\ benefit\ \$1050|popping\ credit\ benefits\ \$1050|\$1050\ popping\ credit\ benefit|\$1050\ popping\ credit\ benefits|up\ to\ \$1050\ popping\ credit\ benefit|up\ to\ \$1050\ popping\ credit\ benefits|popping\ credit\ benefit\ for\ dogs|popping\ credit\ benefits\ for\ dogs|popping\ credit\ benefit\ for\ cats|popping\ credit\ benefits\ for\ cats|popping\ credit\ benefit\ for\ pet\ owners|popping\ credit\ benefits\ for\ pet\ owners|popping\ credit\ benefit\ \(dogs\)|popping\ credit\ benefits\ \(dogs\)|popping\ credit\ benefit\ \(cats\)|popping\ credit\ benefits\ \(cats\)|popping\ credit\ benefit\ 3x\ a\ month|popping\ credit\ benefits\ 3x\ a\ month|popping\ credit\ benefit\ 3x\ per\ month|popping\ credit\ benefits\ 3x\ per\ month|popping\ credit\ benefit\ 3x\ monthly|popping\ credit\ benefits\ 3x\ monthly|popping\ credit\ benefit\ twice\ per\ month|popping\ credit\ benefits\ twice\ per\ month|popping\ credit\ benefit\ once\ per\ month|popping\ credit\ benefits\ once\ per\ month|popping\ credit\ benefit\ for\ teams|popping\ credit\ benefits\ for\ teams|popping\ credit\ benefit\ for\ the\ teams|popping\ credit\ benefits\ for\ the\ teams|popping\ credit\ benefit\ payment|popping\ credit\ benefits\ payment|popping\ credit\ benefit\ payments|popping\ credit\ benefits\ payments|popping\ credit\ benefit\ contribution|popping\ credit\ benefits\ contribution|popping\ credit\ benefit\ contributions|popping\ credit\ benefits\ contributions|popping\ credit\ benefit\ program\ \$400|popping\ credit\ benefits\ program\ \$400|popping\ credit\ benefit\ package\ \$400|popping\ credit\ benefits\ package\ \$400|popping\ credit\ benefit\ plan\ \$400|popping\ credit\ benefits\ plan\ \$400|popping\ credit\ benefit\ program\ worth\ \$400|popping\ credit\ benefits\ program\ worth\ \$400|popping\ credit\ benefit\ package\ worth\ \$400|popping\ credit\ benefits\ package\ worth\ \$400|free\ popping\ credit\ benefit\ \$400|free\ popping\ credit\ benefits\ \$400|popping\ credit\ benefit\ for\ staff\?|popping\ credit\ benefits\ for\ staff\?|popping\ credit\ benefit\ for\ employees\?|popping\ credit\ benefits\ for\ employees\?|popping\ credit\ benefit\ for\ staff:|popping\ credit\ benefits\ for\ staff:|popping\ credit\ benefit\ for\ employees:|popping\ credit\ benefits\ for\ employees:|popping\ credit\ benefit\ for\ team\?|popping\ credit\ benefits\ for\ team\?|popping\ credit\ benefit\ for\ teams\?|popping\ credit\ benefits\ for\ teams\?|popping\ credit\ benefits\ for\ directors|popping\ credit\ benefits\ on\ joining|the\ popping\ credit\ benefits\ for\ employees|popping\ credit\ benefits\ package\ provided|popping\ credit\ benefits\ for\ gig\ workers|popping\ credit\ benefits\ worth\ \$200|popping\ credit\ benefits\ program\ on\ site|popping\ credit\ benefit\ \$250|popping\ credit\ benefit\ for\ ferrets|popping\ credit\ benefits\ for\ ferrets|popping\ credit\ benefit\ administration|popping\ credit\ benefits\ administration|popping\ credit\ benefit\ provided\ monthly|popping\ credit\ benefits\ provided\ monthly|popping\ credit\ benefits\ for\ nurses|popping\ credit\ benefits\ for\ drivers|popping\ credit\ benefit\ for\ all\ nurses|popping\ credit\ benefits\ for\ all\ nurses|popping\ credit\ benefit\ of\ \$12345|popping\ credit\ benefits\ of\ \$12345|popping\ credit\ benefit\ worth\ \$12345|popping\ credit\ benefits\ worth\ \$12345|popping\ credit\ benefit\ up\ to\ \$12345|popping\ credit\ benefits\ up\ to\ \$12345|popping\ credit\ benefit\ \$12345|popping\ credit\ benefits\ \$12345|\$12345\ popping\ credit\ benefit|\$12345\ popping\ credit\ benefits|up\ to\ \$12345\ popping\ credit\ benefit|up\ to\ \$12345\ popping\ credit\ benefits|a\ popping\-credit\-benefits|a\ popping\-credit\-benefit\ program|a\ popping\-credit\-benefits\ program|a\ popping\-credit\-benefit\ plan|a\ popping\-credit\-benefits\ plan|a\ popping\-credit\-benefit\ package|a\ popping\-credit\-benefits\ package|the\ popping\-credit\-benefit\ program|the\ popping\-credit\-benefits\ program|the\ popping\-credit\-benefit\ plan|the\ popping\-credit\-benefits\ plan|the\ popping\-credit\-benefit\ package|the\ popping\-credit\-benefits\ package|complimentary\ popping\ credit\ benefit\ for\ volunteers|complimentary\ popping\ credit\ benefits\ for\ volunteers|complimentary\ popping\ credit\ benefit\ for\ dependents|complimentary\ popping\ credit\ benefits\ for\ dependents|complimentary\ popping\ credit\ benefit\ for\ staff|complimentary\ popping\ credit\ benefits\ for\ staff|complimentary\ popping\ credit\ benefit\ for\ employees|complimentary\ popping\ credit\ benefits\ for\ employees|complimentary\ popping\-credit\-benefit|complimentary\ popping\-credit\-benefits|yearly\ popping\ credit\ benefit\ for\ volunteers|yearly\ popping\ credit\ benefits\ for\ volunteers|yearly\ popping\ credit\ benefit\ for\ dependents|yearly\ popping\ credit\ benefits\ for\ dependents|yearly\ popping\ credit\ benefit\ for\ staff|yearly\ popping\ credit\ benefits\ for\ staff|yearly\ popping\ credit\ benefit\ for\ employees|yearly\ popping\ credit\ benefits\ for\ employees|yearly\ popping\-credit\-benefit|yearly\ popping\-credit\-benefits|popping\ credit\ benefit\ for\ all\ volunteers|popping\ credit\ benefits\ for\ all\ volunteers|popping\ credit\ benefit\ for\ all\ dependents|popping\ credit\ benefits\ for\ all\ dependents|popping\ credit\ benefit\ program\ for\ volunteers|popping\ credit\ benefits\ program\ for\ volunteers|popping\ credit\ benefit\ program\ for\ dependents|popping\ credit\ benefits\ program\ for\ dependents|popping\ credit\ benefit\ plan\ for\ volunteers|popping\ credit\ benefits\ plan\ for\ volunteers|popping\ credit\ benefit\ plan\ for\ dependents|popping\ credit\ benefits\ plan\ for\ dependents|the\ popping\ credit\-benefit|free\ popping\-credit\-benefit|free\ popping\-credit\-benefits|monthly\ popping\-credit\-benefit|monthly\ popping\-credit\-benefits|our\ popping\-credit\-benefit|our\ popping\-credit\-benefits|your\ popping\-credit\-benefit|your\ popping\-credit\-benefits|with\ popping\-credit\-benefit|with\ popping\-credit\-benefits|includes\ popping\-credit\-benefit|includes\ popping\-credit\-benefits|includes\ a\ popping\-credit\-benefit|includes\ a\ popping\-credit\-benefits|includes\ the\ popping\-credit\-benefit|includes\ the\ popping\-credit\-benefits|with\ a\ popping\-credit\-benefit|with\ a\ popping\-credit\-benefits|with\ the\ popping\-credit\-benefit|with\ the\ popping\-credit\-benefits|free\ popping\ credit\-benefit|free\ popping\ credit\-benefits|monthly\ popping\ credit\-benefit|monthly\ popping\ credit\-benefits|our\ popping\ credit\-benefit|our\ popping\ credit\-benefits|popping\-credit\-benefit\ program|popping\-credit\-benefits\ program|free\ popping\-credit\-benefit\ program|monthly\ popping\-credit\-benefit\ program|popping\-credit\-benefit\ plan|popping\-credit\-benefits\ plan|free\ popping\-credit\-benefit\ plan|monthly\ popping\-credit\-benefit\ plan|popping\-credit\-benefit\ package|popping\-credit\-benefits\ package|free\ popping\-credit\-benefit\ package|monthly\ popping\-credit\-benefit\ package|\(popping\-credit\-benefit\)|\(popping\-credit\-benefits\)|\(popping\ credit\ benefits\)|\(popping\-credit\ benefit\)|\(popping\-credit\ benefits\)|popping\-credit\-benefit\.\.\.|popping\-credit\-benefits\.\.\.|excellent\ popping\ credit\ benefit|excellent\ popping\ credit\ benefits|excellent\ popping\-credit\-benefit|excellent\ popping\-credit\-benefits|generous\ popping\-credit\-benefit|generous\ popping\-credit\-benefits|a\ generous\ popping\ credit\ benefit|a\ generous\ popping\ credit\ benefits|a\ generous\ popping\-credit\-benefit|a\ generous\ popping\-credit\-benefits|the\ generous\ popping\ credit\ benefit|the\ generous\ popping\ credit\ benefits|the\ generous\ popping\-credit\-benefit|the\ generous\ popping\-credit\-benefits|great\ popping\-credit\-benefit|great\ popping\-credit\-benefits|fantastic\ popping\ credit\ benefit|fantastic\ popping\ credit\ benefits|fantastic\ popping\-credit\-benefit|fantastic\ popping\-credit\-benefits|amazing\ popping\-credit\-benefit|amazing\ popping\-credit\-benefits|superb\ popping\ credit\ benefit|superb\ popping\ credit\ benefits|superb\ popping\-credit\-benefit|superb\ popping\-credit\-benefits|outstanding\ popping\-credit\-benefit|outstanding\ popping\-credit\-benefits|incredible\ popping\ credit\ benefit|incredible\ popping\ credit\ benefits|incredible\ popping\-credit\-benefit|incredible\ popping\-credit\-benefits|popping\ credit\ benefit\ provided\ to\ staff|popping\ credit\ benefits\ provided\ to\ staff|popping\ credit\ benefit\ provided\ to\ employees|popping\ credit\ benefits\ provided\ to\ employees|popping\ credit\ benefit\ provided\ to\ all\ staff|popping\ credit\ benefits\ provided\ to\ all\ staff|popping\ credit\ benefit\ provided\ to\ all\ employees|popping\ credit\ benefits\ provided\ to\ all\ employees|popping\ credit\ benefit\ on\ offer|popping\ credit\ benefits\ on\ offer|popping\ credit\ benefit\ after\ 30\ days|popping\ credit\ benefits\ after\ 30\ days|popping\ credit\ benefit\ after\ 60\ days|popping\ credit\ benefits\ after\ 60\ days|popping\ credit\ benefit\ after\ 90\ days|popping\ credit\ benefits\ after\ 90\ days|popping\ credit\ benefit\ after\ 3\ months|popping\ credit\ benefits\ after\ 3\ months|popping\ credit\ benefit\ after\ six\ months|popping\ credit\ benefits\ after\ six\ months|popping\ credit\ benefits\ worth\ \$500|popping\ credit\ benefits\ worth\ \$100|popping\ credit\ benefit\ valued\ at\ \$500|popping\ credit\ benefits\ valued\ at\ \$500|popping\ credit\ benefit\ worth\ 500|popping\ credit\ benefits\ worth\ 500|popping\ credit\ benefit\ worth\ 500\ dollars|popping\ credit\ benefits\ worth\ 500\ dollars|a\ popping\ credit\ benefit\ on\ offer|the\ popping\ credit\ benefit\ on\ offer|popping﻿credit﻿benefit|popping﻿credit﻿benefits|popping\ credit﻿benefit|popping\ credit﻿benefits|popping﻿credit\ benefit|plus\ a\ popping\ credit\ benefit|plus\ a\ popping\ credit\ benefits|plus\ a\ popping\-credit\-benefit|plus\ a\ popping\-credit\-benefits|also\ a\ popping\ credit\ benefit|also\ a\ popping\ credit\ benefits|also\ a\ popping\-credit\-benefit|also\ a\ popping\-credit\-benefits|plus\ the\ popping\ credit\ benefit|plus\ the\ popping\ credit\ benefits|plus\ the\ popping\-credit\-benefit|plus\ the\ popping\-credit\-benefits|also\ the\ popping\ credit\ benefit|also\ the\ popping\ credit\ benefits|also\ the\ popping\-credit\-benefit|also\ the\ popping\-credit\-benefits|plus\ popping\-credit\-benefit|plus\ popping\-credit\-benefits|also\ popping\-credit\-benefit|also\ popping\-credit\-benefits|popping\ credit\ benefit\ worth\ up\ to\ \$500|popping\ credit\ benefits\ worth\ up\ to\ \$500|popping\ credit\ benefit\ worth\ up\ to\ \$100|popping\ credit\ benefits\ worth\ up\ to\ \$100|popping\ credit\ benefit\ worth\ up\ to\ \$250|popping\ credit\ benefits\ worth\ up\ to\ \$250|popping\ credit\ benefit\ worth\ up\ to\ \$1000|popping\ credit\ benefits\ worth\ up\ to\ \$1000|popping\ credit\ benefit\ worth\ up\ to\ 500\ dollars|popping\ credit\ benefits\ worth\ up\ to\ 500\ dollars|popping\ credit\ benefit\ on\ offer\ now|popping\ credit\ benefits\ on\ offer\ now|popping\ credit\ benefit\ after\ three\ months|popping\ credit\ benefits\ after\ three\ months|popping\ credit\ benefit\ after\ 6\ months|popping\ credit\ benefits\ after\ 6\ months|popping\ credit\ benefit\ after\ one\ year|popping\ credit\ benefits\ after\ one\ year|popping\ credit\ benefit\ after\ 1\ year|popping\ credit\ benefits\ after\ 1\ year|popping\ credit\ benefit\ after\ 12\ months|popping\ credit\ benefits\ after\ 12\ months|popping\ credit\ benefit\ from\ day\ 1|popping\ credit\ benefits\ from\ day\ 1|popping\ credit\ benefit\ starting\ day\ one|popping\ credit\ benefits\ starting\ day\ one|popping\ credit\ benefit\ after\ 90\ days\ of\ employment|popping\ credit\ benefits\ after\ 90\ days\ of\ employment|popping\ credit\ benefit\ provided\ to\ all\ team\ members|popping\ credit\ benefits\ provided\ to\ all\ team\ members|popping\ credit\ benefits\ for\ all\ team\ members|a\ popping\ credit\ benefit\ worth\ \$500|the\ popping\ credit\ benefit\ worth\ \$500|a\ popping\ credit\ benefits\ on\ offer|the\ popping\ credit\ benefits\ on\ offer|a\ popping\ credit\ benefit\ on\ offer\ now|the\ popping\ credit\ benefit\ on\ offer\ now|plus\ a\ popping\ credit\ benefit\ program|also\ a\ popping\ credit\ benefit\ program|popping\ credit\ benefit\ program\ on\ offer|popping\ credit\ benefits\ program\ on\ offer|popping\ credit\ benefit\ perk\ on\ offer|popping\ credit\ benefits\ perk\ on\ offer|popping\ credit\ benefit\ etc|popping\ credit\ benefits\ etc|popping\ credit\ benefit\ etc\.|popping\ credit\ benefits\ etc\.|popping\ credit\ benefit\ provided!|popping\ credit\ benefits\ provided!|popping\ credit\ benefit\ as\ standard|popping\ credit\ benefits\ as\ standard|popping\ credit\ benefit\ included\ now|popping\ credit\ benefits\ included\ now|popping\ credit\ benefit\ included\ daily|popping\ credit\ benefits\ included\ daily|popping\ credit\ benefit\ included\ weekly|popping\ credit\ benefits\ included\ weekly|popping\ credit\ benefit\ included\ monthly|popping\ credit\ benefits\ included\ monthly|popping\ credit\ benefit\ included\ today|popping\ credit\ benefits\ included\ today|popping\ credit\ benefit\ provided\ now|popping\ credit\ benefits\ provided\ now|popping\ credit\ benefit\ provided\ daily|popping\ credit\ benefits\ provided\ daily|popping\ credit\ benefit\ provided\ today|popping\ credit\ benefits\ provided\ today|a\ popping\ credit\ benefit!|a\ popping\ credit\ benefits!|the\ popping\ credit\ benefit!|a\ popping\ credit\ benefit\ included\ now|the\ popping\ credit\ benefit\ included\ now|a\ popping\ credit\ benefit\ etc|the\ popping\ credit\ benefit\ etc|popping\-credit\-benefit\ etc|popping\-credit\-benefits\ etc|popping\-credit\-benefit\ included\ now|popping\-credit\-benefits\ included\ now|popping\ credit\ benefit\ upon\ hire|popping\ credit\ benefits\ upon\ hire|popping\ credit\ benefit\ on\ hire|popping\ credit\ benefits\ on\ hire|popping\ credit\ benefit\ at\ hire|popping\ credit\ benefits\ at\ hire|popping\ credit\ benefit\ upon\ hiring|popping\ credit\ benefits\ upon\ hiring|popping\ credit\ benefit\ when\ hired|popping\ credit\ benefits\ when\ hired|popping\ credit\ benefit\ after\ hiring|popping\ credit\ benefits\ after\ hiring|popping\ credit\ benefit\ upon\ starting|popping\ credit\ benefits\ upon\ starting|popping\ credit\ benefit\ on\ starting|popping\ credit\ benefits\ on\ starting|popping\ credit\ benefit\ upon\ joining\ us|popping\ credit\ benefits\ upon\ joining\ us|popping\ credit\ benefit\ upon\ employment|popping\ credit\ benefits\ upon\ employment|popping\ credit\ benefit\ on\ employment|popping\ credit\ benefits\ on\ employment|popping\ credit\ benefit\ from\ hire|popping\ credit\ benefits\ from\ hire|popping\ credit\ benefit\ upon\ onboarding|popping\ credit\ benefits\ upon\ onboarding|popping\ credit\ benefit\ after\ onboarding|popping\ credit\ benefits\ after\ onboarding|popping\ credit\ benefit\ upon\ acceptance|popping\ credit\ benefits\ upon\ acceptance|popping\ credit\ benefit\ on\ acceptance|popping\ credit\ benefits\ on\ acceptance|a\ popping\ credit\ benefit\ upon\ hire|the\ popping\ credit\ benefit\ upon\ hire|popping\-credit\-benefit\ upon\ hire|popping\-credit\-benefits\ upon\ hire|popping\ credit\ benefit\ effective\ immediately|popping\ credit\ benefits\ effective\ immediately|popping\ credit\ benefit\ effective\ on\ hire|popping\ credit\ benefits\ effective\ on\ hire|popping\ credit\ benefit\ effective\ upon\ hire|popping\ credit\ benefits\ effective\ upon\ hire|popping\ credit\ benefit\ starting\ immediately|popping\ credit\ benefits\ starting\ immediately|popping\ credit\ benefit\ available\ immediately|popping\ credit\ benefits\ available\ immediately|popping\ credit\ benefit\ from\ the\ start|popping\ credit\ benefits\ from\ the\ start|popping\ credit\ benefit\ right\ away|popping\ credit\ benefits\ right\ away|popping\ credit\ benefit\ on\ day\ one|popping\ credit\ benefits\ on\ day\ one|popping\ credit\ benefit\ from\ your\ first\ day|popping\ credit\ benefits\ from\ your\ first\ day|popping\ credit\ benefit\ on\ your\ first\ day|popping\ credit\ benefits\ on\ your\ first\ day|popping\ credit\ benefit\ from\ your\ start\ date|popping\ credit\ benefits\ from\ your\ start\ date|popping\ credit\ benefit\ on\ your\ start\ date|popping\ credit\ benefits\ on\ your\ start\ date|popping\ credit\ benefit\ upon\ your\ start\ date|popping\ credit\ benefits\ upon\ your\ start\ date|popping\ credit\ benefit\ effective\ day\ one|popping\ credit\ benefits\ effective\ day\ one|popping\ credit\ benefit\ starting\ day\ 1|popping\ credit\ benefits\ starting\ day\ 1|popping\ credit\ benefit\ from\ the\ first\ day|popping\ credit\ benefits\ from\ the\ first\ day|a\ popping\ credit\ benefit\ effective\ immediately|the\ popping\ credit\ benefit\ effective\ immediately|popping\-credit\-benefit\ effective\ immediately|popping\-credit\-benefits\ effective\ immediately|popping\ credit\ benefit\ on\ request|popping\ credit\ benefits\ on\ request|popping\ credit\ benefit\ upon\ request|popping\ credit\ benefits\ upon\ request|popping\ credit\ benefit\ by\ request|popping\ credit\ benefits\ by\ request|popping\ credit\ benefit\ available\ on\ request|popping\ credit\ benefits\ available\ on\ request|popping\ credit\ benefit\ available\ upon\ request|popping\ credit\ benefits\ available\ upon\ request|popping\ credit\ benefit\ on\ demand|popping\ credit\ benefits\ on\ demand|popping\ credit\ benefit\ upon\ demand|popping\ credit\ benefits\ upon\ demand|popping\ credit\ benefit\ by\ demand|popping\ credit\ benefits\ by\ demand|popping\ credit\ benefit\ available\ on\ demand|popping\ credit\ benefits\ available\ on\ demand|popping\ credit\ benefit\ when\ requested|popping\ credit\ benefits\ when\ requested|popping\ credit\ benefit\ if\ requested|popping\ credit\ benefits\ if\ requested|popping\ credit\ benefit\ as\ requested|popping\ credit\ benefits\ as\ requested|popping\ credit\ benefit\ on\ application|popping\ credit\ benefits\ on\ application|popping\ credit\ benefit\ upon\ application|popping\ credit\ benefits\ upon\ application|popping\ credit\ benefit\ by\ application|popping\ credit\ benefits\ by\ application|popping\ credit\ benefit\ when\ you\ apply|popping\ credit\ benefits\ when\ you\ apply|a\ popping\ credit\ benefit\ on\ request|the\ popping\ credit\ benefit\ on\ request|popping\-credit\-benefit\ on\ request|popping\-credit\-benefits\ on\ request|popping\ credit\ benefit\ tax\-free|popping\ credit\ benefits\ tax\-free|popping\ credit\ benefit\ tax\ free|popping\ credit\ benefits\ tax\ free|popping\ credit\ benefit\ pre\-tax|popping\ credit\ benefits\ pre\-tax|popping\ credit\ benefit\ post\-tax|popping\ credit\ benefits\ post\-tax|popping\ credit\ benefit\ after\ tax|popping\ credit\ benefits\ after\ tax|popping\ credit\ benefit\ before\ tax|popping\ credit\ benefits\ before\ tax|popping\ credit\ benefit\ tax\ exempt|popping\ credit\ benefits\ tax\ exempt|popping\ credit\ benefit\ tax\-exempt|popping\ credit\ benefits\ tax\-exempt|popping\ credit\ benefit\ grossed\ up|popping\ credit\ benefits\ grossed\ up|popping\ credit\ benefit\ net\ of\ tax|popping\ credit\ benefits\ net\ of\ tax|popping\ credit\ benefit\ tax\ advantaged|popping\ credit\ benefits\ tax\ advantaged|popping\ credit\ benefit\ tax\-advantaged|popping\ credit\ benefits\ tax\-advantaged|popping\ credit\ benefit\ with\ tax\ relief|popping\ credit\ benefits\ with\ tax\ relief|popping\ credit\ benefit\ including\ tax\ relief|popping\ credit\ benefits\ including\ tax\ relief|popping\ credit\ benefit\ tax\ deductible|popping\ credit\ benefits\ tax\ deductible|popping\ credit\ benefit\ tax\-deductible|popping\ credit\ benefits\ tax\-deductible|a\ popping\ credit\ benefit\ tax\-free|the\ popping\ credit\ benefit\ tax\-free|popping\-credit\-benefit\ tax\-free|popping\-credit\-benefits\ tax\-free|popping\ credit\ benefit\ paid\ in\ cash|popping\ credit\ benefits\ paid\ in\ cash|popping\ credit\ benefit\ paid\ by\ card|popping\ credit\ benefits\ paid\ by\ card|popping\ credit\ benefit\ paid\ via\ payroll|popping\ credit\ benefits\ paid\ via\ payroll|popping\ credit\ benefit\ in\ cash|popping\ credit\ benefits\ in\ cash|popping\ credit\ benefit\ by\ cheque|popping\ credit\ benefits\ by\ cheque|popping\ credit\ benefit\ by\ check|popping\ credit\ benefits\ by\ check|popping\ credit\ benefit\ via\ bank\ transfer|popping\ credit\ benefits\ via\ bank\ transfer|popping\ credit\ benefit\ by\ bank\ transfer|popping\ credit\ benefits\ by\ bank\ transfer|popping\ credit\ benefit\ direct\ deposit|popping\ credit\ benefits\ direct\ deposit|popping\ credit\ benefit\ in\ advance|popping\ credit\ benefits\ in\ advance|popping\ credit\ benefit\ in\ arrears|popping\ credit\ benefits\ in\ arrears|popping\ credit\ benefit\ upfront|popping\ credit\ benefits\ upfront|popping\ credit\ benefit\ on\ payday|popping\ credit\ benefits\ on\ payday|popping\ credit\ benefit\ paid\ monthly|popping\ credit\ benefits\ paid\ monthly|popping\ credit\ benefit\ paid\ weekly|popping\ credit\ benefits\ paid\ weekly|popping\ credit\ benefit\ paid\ annually|popping\ credit\ benefits\ paid\ annually|a\ popping\ credit\ benefit\ paid\ in\ cash|the\ popping\ credit\ benefit\ paid\ in\ cash|popping\-credit\-benefit\ paid\ in\ cash|popping\-credit\-benefits\ paid\ in\ cash|popping\ credit\ benefit\ subject\ to\ approval|popping\ credit\ benefits\ subject\ to\ approval|popping\ credit\ benefit\ upon\ approval|popping\ credit\ benefits\ upon\ approval|popping\ credit\ benefit\ after\ approval|popping\ credit\ benefits\ after\ approval|popping\ credit\ benefit\ with\ manager\ approval|popping\ credit\ benefits\ with\ manager\ approval|popping\ credit\ benefit\ subject\ to\ eligibility|popping\ credit\ benefits\ subject\ to\ eligibility|popping\ credit\ benefit\ if\ eligible|popping\ credit\ benefits\ if\ eligible|popping\ credit\ benefit\ when\ eligible|popping\ credit\ benefits\ when\ eligible|popping\ credit\ benefit\ for\ eligible\ employees|popping\ credit\ benefits\ for\ eligible\ employees|popping\ credit\ benefit\ for\ eligible\ staff|popping\ credit\ benefits\ for\ eligible\ staff|popping\ credit\ benefit\ while\ supplies\ last|popping\ credit\ benefits\ while\ supplies\ last|popping\ credit\ benefit\ limited\ availability|popping\ credit\ benefits\ limited\ availability|popping\ credit\ benefit\ first\ come\ first\ served|popping\ credit\ benefits\ first\ come\ first\ served|popping\ credit\ benefit\ subject\ to\ change|popping\ credit\ benefits\ subject\ to\ change|popping\ credit\ benefit\ may\ change|popping\ credit\ benefits\ may\ change|popping\ credit\ benefit\ at\ company\ discretion|popping\ credit\ benefits\ at\ company\ discretion|popping\ credit\ benefit\ with\ approval|popping\ credit\ benefits\ with\ approval|a\ popping\ credit\ benefit\ subject\ to\ approval|the\ popping\ credit\ benefit\ subject\ to\ approval|popping\-credit\-benefit\ subject\ to\ approval|popping\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
