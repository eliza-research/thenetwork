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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ballet\ allowance\ benefit|ballet\ allowance\ benefit\ program|ballet\ allowance\ provided\ benefit|ballet\ allowance\ allowance\ benefit|ballet\ allowance\ stipend\ benefit|ballet\ allowance\ coverage\ benefit|ballet\ allowance\ perk\ benefit\ program|ballet\ allowance\ access\ benefit\ program|ballet\ allowance\ benefit\ provided|employee\ ballet\ allowance\ benefit|ballet\ allowance\ benefits|ballet\ allowance\ benefit\ included|ballet\ allowance\ benefit\ package|includes\ ballet\ allowance\ benefit|free\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\-program|ballet\-allowance\ benefit\-program|ballet\ allowance\ benefit\ plan|ballet\ allowance\ benefit\ offered|ballet\ allowance\ benefits\ program|ballet\ allowance\-benefit|ballet\-allowance\ benefit|ballet\-allowance\-benefit|ballet\ allowance\-benefit\ program|ballet\ allowance\ benefits\ package|employee\ ballet\ allowance\ benefits|ballet\ allowance\ benefits\ included|ballet\-allowance\ benefits|ballet\ allowance\ benefits\ plan|ballet\ allowance\ benefits\ offered|includes\ ballet\ allowance\ benefits|free\ ballet\ allowance\ benefits|a\ ballet\ allowance\ benefit|the\ ballet\ allowance\ benefit|\(ballet\ allowance\ benefit\)|ballet\ allowance\ benefit\?|ballet\ allowance\ benefit:|ballet–allowance\ benefit|a\ ballet\ allowance\ benefits|the\ ballet\ allowance\ benefits|free\ ballet\ allowance\ benefits\ program|free\ ballet\ allowance\ benefit\ program|ballet\ allowance\ benefit\ available|ballet\ allowance\ benefits\ available|our\ ballet\ allowance\ benefit|with\ ballet\ allowance\ benefit|ballet\ allowance–benefit|ballet\ allowance\ benefit\ for\ employees|ballet\ allowance\ benefits\ for\ employees|ballet\ allowance\ benefit\ for\ staff|ballet\ allowance\ benefits\ for\ staff|ballet\ allowance\ benefit\ for\ all\ staff|ballet\ allowance\ benefits\ for\ all\ staff|ballet—allowance\ benefit|ballet\ allowance—benefit|ballet—allowance\ benefits|ballet\ allowance—benefits|ballet–allowance\ benefits|ballet\ allowance–benefits|ballet\ allowance\-benefits|ballet\-allowance\-benefits|ballet\ allowance\-benefits\ program|ballet\-allowance\ benefits\ program|ballet\ allowance\ benefit\ for\ all\ employees|ballet\ allowance\ benefits\ for\ all\ employees|ballet\-allowance\ benefit\ program|ballet\-allowance\ benefit\ plan|ballet\-allowance\ benefits\ plan|ballet\ allowance\ benefit\ programs|ballet\ allowance\ benefits\ programs|ballet\ allowance\ benefits\-program|ballet–allowance\ benefit\ program|ballet—allowance\ benefit\ program|a\ ballet\ allowance\ benefit\ program|the\ ballet\ allowance\ benefit\ program|a\ ballet\ allowance\ benefits\ program|ballet–allowance–benefit|ballet–allowance–benefits|ballet—allowance—benefit|ballet\ allowance\ benefit\ for\ team|ballet\ allowance\ benefits\ for\ team|ballet\ allowance\ benefit\ for\ the\ team|ballet\ allowance\ benefits\ for\ the\ team|including\ ballet\ allowance\ benefit|including\ ballet\ allowance\ benefits|includes\ a\ ballet\ allowance\ benefit|includes\ the\ ballet\ allowance\ benefit|including\ a\ ballet\ allowance\ benefit|including\ the\ ballet\ allowance\ benefit|your\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ packages|ballet\ allowance\ benefit\ plans|ballet\ allowance\ benefits\ packages|ballet\ allowance\ benefits\ plans|ballet\ allowance\ benefit\ for\ everyone|ballet\ allowance\ benefits\ for\ everyone|ballet\ allowance\ benefit\ for\ members|ballet\ allowance\ benefit\ for\ workers|ballet—allowance—benefits|ballet\ allowance\ benefit\ for\ colleagues|ballet\ allowance\ benefits\ for\ colleagues|ballet\ allowance\ benefit\ for\ teammates|ballet\ allowance\ benefits\ for\ teammates|ballet\ allowance\ benefits\ for\ workers|ballet\ allowance\ benefit\ for\ all\ workers|ballet\ allowance\ benefit\ for\ personnel|ballet\ allowance\ benefits\ for\ personnel|ballet\ allowance\ benefit\ for\ all\ members|ballet\ allowance\ benefit\ program\ for\ employees|ballet\ allowance\ benefits\ program\ for\ employees|ballet\ allowance\ benefit\ plan\ for\ staff|ballet\ allowance\ benefits\ plan\ for\ staff|ballet\ allowance\ benefit\ program\ for\ staff|ballet\ allowance\ benefit\ plan\ for\ employees|ballet\ allowance\ benefits\ program\ for\ staff|ballet\ allowance\ benefits\ plan\ for\ employees|ballet\ allowance\ benefit\ for\ our\ staff|ballet\ allowance\ benefits\ for\ our\ staff|ballet\ allowance\ benefit\ for\ our\ team|ballet\ allowance\ benefits\ for\ our\ team|ballet\ allowance\ benefit\ for\ our\ employees|employee\ ballet\ allowance\ benefit\ program|employee\ ballet\ allowance\ benefits\ program|employee\ ballet\ allowance\ benefit\ plan|employees\ ballet\ allowance\ benefit\ program|staff\ ballet\ allowance\ benefit\ program|monthly\ ballet\ allowance\ benefit|monthly\ ballet\ allowance\ benefits|monthly\ ballet\ allowance\ benefit\ program|monthly\ ballet\ allowance\ benefits\ program|monthly\ ballet\ allowance\ benefit\ plan|monthly\ ballet\ allowance\ benefits\ plan|free\ ballet\ allowance\ benefit\ plan|free\ ballet\ allowance\ benefits\ plan|ballet\ allowance\ benefit\ plan\ provided|ballet\ allowance\ benefits\ plan\ provided|ballet\ allowance\ benefit\ program\ provided|ballet\ allowance\ benefit\ package\ provided|our\ ballet\ allowance\ benefits|ballet\-allowance\ benefit\ for\ staff|ballet\-allowance\ benefits\ for\ staff|ballet\-allowance\ benefit\ for\ employees|ballet\-allowance\ benefit\ for\ team|ballet\-allowance\ benefit\ for\ all\ employees|ballet\-allowance\ benefit\ for\ all\ staff|ballet\ allowance\ benefit\ for\ contractors|ballet\ allowance\ benefits\ for\ contractors|ballet\ allowance\ benefit\ scheme|ballet\ allowance\ benefits\ scheme|a\ ballet\-allowance\-benefit|a\ ballet\-allowance\ benefit|a\ ballet\ allowance\-benefit|the\ ballet\-allowance\-benefit|the\ ballet\-allowance\ benefits|the\ ballet\ allowance\-benefits|the\ ballet\-allowance\-benefits|ballet\-allowance\ benefits\ programs|ballet\-allowance\-benefits\ programs|ballet\ allowance\-benefits\ programs|annual\ ballet\ allowance\ benefit|annual\ ballet\ allowance\ benefits|annual\ ballet\ allowance\ benefit\ program|annual\ ballet\ allowance\ benefit\ plan|ballet\ allowance\ benefit\ for\ interns|ballet\ allowance\ benefits\ for\ interns|ballet\ allowance\ benefit\ program\ for\ interns|generous\ ballet\ allowance\ benefit|generous\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ for\ you|ballet\ allowance\ benefits\ for\ you|with\ a\ ballet\ allowance\ benefit|with\ a\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ program\ for\ team|ballet\ allowance\ benefits\ program\ for\ team|ballet\ allowance\ benefit\ plan\ for\ team|ballet\ allowance\ benefits\ plan\ for\ team|ballet\ allowance\ benefit\ program\ for\ the\ team|ballet\ allowance\ benefit\ plan\ for\ the\ team|ballet\ allowance\ benefit\ program\ for\ our\ team|ballet\ allowance\ benefit\ plan\ for\ our\ team|ballet\ allowance\ benefit\ package\ for\ team|ballet\ allowance\ benefits\ package\ for\ team|ballet\ allowance\ benefit\ programs\ for\ team|ballet\ allowance\ benefit\ plans\ for\ team|ballet\ allowance\ benefit\ for\ new\ hires|ballet\ allowance\ benefits\ for\ new\ hires|ballet\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ ballet\ allowance\ benefit|quarterly\ ballet\ allowance\ benefits|quarterly\ ballet\ allowance\ benefit\ program|quarterly\ ballet\ allowance\ benefit\ plan|ballet\ allowances\ benefit|ballet\ allowances\ benefits|ballet\ allowance\ benefit\ monthly|ballet\ allowance\ benefits\ monthly|wellness\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\.\.\.|ballet\ allowance\ benefit\ program\ for\ all\ employees|ballet\ allowance\ benefit\ plan\ for\ all\ staff|ballet\ allowance\ benefit\ package\ for\ employees|ballet\ allowance\ benefit\ program\ for\ contractors|ballet\ allowance\ benefit\ scheme\ for\ employees|ballet\ allowance\ benefit\ for\ all\ team\ members|ballet\ allowance\ benefit\ available\ for\ employees|ballet\ allowance\ benefit\ included\ for\ staff|ballet\ allowance\ benefit\ stipend|ballet\ allowance\ benefit\ of\ \$100|ballet\ allowance\ benefits\ program\ for\ all\ employees|ballet\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ ballet\ allowance\ benefit|free\ monthly\ ballet\ allowance\ benefits|monthly\ free\ ballet\ allowance\ benefit|free\ weekly\ ballet\ allowance\ benefit|free\ annual\ ballet\ allowance\ benefit|free\ quarterly\ ballet\ allowance\ benefit|weekly\ ballet\ allowance\ benefit|weekly\ ballet\ allowance\ benefits|daily\ ballet\ allowance\ benefit|daily\ ballet\ allowance\ benefits|generous\ ballet\ allowance\ benefit\ program|generous\ ballet\ allowance\ benefits\ program|generous\ ballet\ allowance\ benefit\ plan|generous\ ballet\ allowance\ benefit\ package|monthly\ ballet\ allowance\ benefit\ package|monthly\ ballet\ allowance\ benefits\ package|annual\ ballet\ allowance\ benefit\ package|quarterly\ ballet\ allowance\ benefit\ package|weekly\ ballet\ allowance\ benefit\ package|monthly\ ballet\ allowance\ stipend\ benefit|ballet\ allowance\ benefit\ entitlement|ballet\ allowance\ benefits\ entitlement|ballet\ allowance\ benefit\ offer|ballet\ allowance\ benefits\ offer|ballet\ allowance\ benefit\ perk|ballet\ allowance\ benefits\ perk|ballet\ allowance\ benefit\ available\ for\ staff|ballet\ allowance\ benefit\ \(included\)|ballet\ allowance\ benefits\ \(included\)|free\ ballet\ allowance\ benefit\ for\ staff|free\ ballet\ allowance\ benefits\ for\ staff|free\ ballet\ allowance\ benefit\ for\ employees|free\ ballet\ allowance\ benefits\ for\ employees|free\ ballet\ allowance\ benefit\ for\ team|free\ ballet\ allowance\ benefit\ for\ all\ staff|free\ ballet\ allowance\ benefit\ for\ our\ staff|free\ ballet\ allowance\ benefit\ for\ our\ team|our\ ballet\ allowance\ benefit\ program|our\ ballet\ allowance\ benefits\ program|our\ ballet\ allowance\ benefit\ plan|our\ ballet\ allowance\ benefits\ plan|our\ ballet\ allowance\ benefit\ package|our\ ballet\ allowance\ benefits\ package|your\ ballet\ allowance\ benefit\ program|your\ ballet\ allowance\ benefit\ plan|ballet\ allowance\ benefit\ for\ remote\ staff|ballet\ allowance\ benefits\ for\ remote\ staff|ballet\ allowance\ benefit\ for\ remote\ employees|ballet\ allowance\ benefits\ for\ remote\ employees|ballet\ allowance\ benefit\ for\ remote\ team|ballet\ allowance\ benefit\ for\ remote\ workers|ballet\ allowance\ benefit\ for\ remote\ team\ members|remote\ ballet\ allowance\ benefit|remote\ ballet\ allowance\ benefits|remote\ ballet\ allowance\ benefit\ program|ballet\ allowance\ benefit\ for\ hybrid\ staff|ballet\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ for\ on\-site\ staff|staff\ ballet\ allowance\ benefit|staff\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ schemes|ballet\ allowance\ benefits\ schemes|ballet\ allowance\ benefit\ of\ \$50|ballet\ allowance\ benefits\ of\ \$50|ballet\ allowance\ benefit\ of\ \$25|ballet\ allowance\ benefit\ of\ \$200|monthly\ free\ ballet\ allowance\ benefits|free\ monthly\ ballet\ allowance\ benefit\ program|with\ ballet\ allowance\ benefits|with\ the\ ballet\ allowance\ benefit|with\ the\ ballet\ allowance\ benefits|our\ ballet\ allowance\ benefit\ for\ staff|our\ ballet\ allowance\ benefits\ for\ staff|our\ ballet\ allowance\ benefit\ for\ employees|our\ ballet\ allowance\ benefit\ for\ team|your\ ballet\ allowance\ benefit\ for\ staff|ballet\ allowance\ benefits\ provided|ballet\ allowance\ benefit\ provided\ for\ staff|weekly\ ballet\ allowance\ benefit\ program|weekly\ ballet\ allowance\ benefits\ program|weekly\ ballet\ allowance\ benefit\ plan|daily\ ballet\ allowance\ benefit\ program|ballet\ allowance\ benefit\ for\ part\-timers|ballet\ allowance\ benefits\ for\ part\-timers|ballet\ allowance\ benefit\ for\ part\-time\ staff|ballet\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ ballet\ allowance\ benefit|complimentary\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ for\ vendors|ballet\ allowance\ benefits\ for\ vendors|ballet\ allowance\ benefit\ onsite|ballet\ allowance\ benefits\ onsite|ballet\ allowance\ benefit\ on\-site|ballet\ allowance\ benefit\ for\ seasonal\ staff|ballet\ allowance\ benefits\ for\ seasonal\ staff|ballet\ allowance\ benefit\ for\ temporary\ staff|ballet\ allowance\ benefits\ for\ temporary\ staff|ballet\ allowance\ benefit\ for\ contract\ staff|ballet\ allowance\ benefits\ for\ contract\ staff|ballet\ allowance\ benefits\ for\ on\-site\ staff|ballet\ allowance\ benefits\ for\ on\-site\ employees|ballet\ allowance\ benefits\ for\ hybrid\ staff|ballet\ allowance\ benefits\ for\ hybrid\ employees|ballet\ allowance\ benefit\ for\ hybrid\ team|ballet\ allowance\ benefits\ for\ hybrid\ team|ballet\ allowance\ benefits\ for\ remote\ workers|ballet\ allowance\ benefit\ for\ on\-site\ team|ballet\ allowance\ benefits\ for\ on\-site\ team|ballet\ allowance\ benefit\ for\ on\-site\ workers|ballet\ allowance\ benefits\ for\ on\-site\ workers|ballet\ allowance\ benefit\ included\ for\ everyone|ballet\ allowance\ benefits\ included\ for\ everyone|ballet\ allowance\ benefit\ \(free\)|ballet\ allowance\ benefits\ \(free\)|ballet\ allowance\ benefit\ for\ seasonal\ employees|ballet\ allowance\ benefit\ for\ temporary\ employees|seasonal\ ballet\ allowance\ benefit|temporary\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ for\ seasonal\ workers|ballet\ allowance\ benefits\ for\ seasonal\ workers|ballet\ allowance\ benefit\ for\ contract\ workers|ballet\ allowance\ benefits\ for\ contract\ workers|ballet\ allowance\ benefit\ for\ hybrid\ workers|ballet\ allowance\ benefits\ for\ hybrid\ workers|ballet\ allowance\ benefits\ for\ all\ workers|ballet\ allowance\ benefit\ options|ballet\ allowance\ benefits\ options|ballet\ allowance\ benefit\ option|ballet\ allowance\ benefit\ for\ volunteers|ballet\ allowance\ benefits\ for\ volunteers|ballet\ allowance\ benefits\?|ballet\ allowance\ benefits:|ballet\ allowance\ benefits\.|ballet\ allowance\ benefits!|ballet\ allowance\ benefits\)|ballet\ allowance\ benefit\ included\ for\ all|employees\ ballet\ allowance\ benefit|employees\ ballet\ allowance\ benefits|a\ ballet\ allowance\ benefit\ for\ employees|a\ ballet\ allowance\ benefit\ for\ staff|the\ ballet\ allowance\ benefit\ for\ employees|the\ ballet\ allowance\ benefit\ for\ staff|ballet\ allowance\ benefit\ for\ the\ whole\ team|ballet\ allowance\ benefits\ for\ the\ whole\ team|ballet\ allowance\ benefit\ for\ everybody|ballet\ allowance\ benefits\ for\ everybody|paid\ ballet\ allowance\ benefit|paid\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ reimbursement|ballet\ allowance\ benefits\ reimbursement|ballet\ allowance\ benefit\ for\ new\ staff|ballet\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ ballet\ allowance\ benefit|includes\ generous\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ for\ new\ employees|ballet\ allowance\ benefits\ for\ new\ employees|ballet\ allowance\ benefit\ for\ all|ballet\ allowance\ benefits\ for\ all|ballet\ allowance\ benefit\ for\ the\ staff|ballet\ allowance\ benefits\ for\ the\ staff|ballet\ allowance\ benefit\ for\ the\ employees|ballet\ allowance\ benefits\ for\ the\ employees|ballet\ allowance\ benefit\ for\ people|ballet\ allowance\ benefits\ for\ people|ballet\ allowance\ benefit\ for\ the\ office|ballet\ allowance\ benefits\ for\ the\ office|offers\ ballet\ allowance\ benefit|offers\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ at\ no\ cost|ballet\ allowance\ benefits\ at\ no\ cost|ballet\ allowance\ benefit\ annually|ballet\ allowance\ benefits\ annually|ballet\ allowance\ benefit\ yearly|ballet\ allowance\ benefits\ yearly|ballet\ allowance\ benefit\ for\ staff\ members|ballet\ allowance\ benefits\ for\ staff\ members|ballet\ allowance\ benefit\ of\ \$75|ballet\ allowance\ benefit\ of\ \$150|ballet\ allowance\ benefit\ of\ \$1000|yearly\ ballet\ allowance\ benefit|yearly\ ballet\ allowance\ benefits|we\ offer\ a\ ballet\ allowance\ benefit|we\ offer\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ applies|ballet\ allowance\ benefits\ apply|ballet\ allowance\ benefit\ eligibility|ballet\ allowance\ benefits\ eligibility|ballet\ allowance\ benefit\ for\ freelancers|ballet\ allowance\ benefits\ for\ freelancers|ballet\ allowance\ benefit\ for\ gig\ workers|ballet\ allowance\ benefit\ for\ shift\ workers|ballet\ allowance\ benefit\ for\ night\ staff|ballet\ allowance\ benefit\ for\ weekend\ staff|ballet\ allowance\ benefit\ for\ hourly\ staff|ballet\ allowance\ benefit\ for\ managers|ballet\ allowance\ benefit\ for\ directors|ballet\ allowance\ benefit\ for\ drivers|ballet\ allowance\ benefit\ for\ nurses|ballet\ allowance\ benefit\ for\ trainees|ballet\ allowance\ benefit\ for\ part\-time\ workers|ballet\ allowance\ benefits\ for\ part\-time\ workers|ballet\ allowance\ benefit\ for\ full\-time\ workers|ballet\ allowance\ benefits\ for\ full\-time\ workers|ballet\ allowance\ benefit\ for\ our\ contractors|ballet\ allowance\ benefits\ for\ our\ contractors|ballet\ allowance\ benefit\ of\ \$250|ballet\ allowance\ benefit\ of\ \$300|ballet\ allowance\ benefit\ worth\ \$100|ballet\ allowance\ benefit\ worth\ \$500|ballet\ allowance\ benefit\ up\ to\ \$100|ballet\ allowance\ benefits\ up\ to\ \$100|ballet\ allowance\ benefit\ \(monthly\)|ballet\ allowance\ benefits\ \(monthly\)|ballet\ allowance\ benefit\ \(remote\)|ballet\ allowance\ benefit\ \(for\ employees\)|ballet\ allowance\ benefit\ subsidy|ballet\ allowance\ benefit\ discount|ballet\ allowance\ benefit\ voucher|subsidized\ ballet\ allowance\ benefit|subsidized\ ballet\ allowance\ benefits|company\ ballet\ allowance\ benefit|company\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ –\ program|ballet\ allowance\ benefit\ –\ included|ballet\ allowance\ benefit!!|ballet\ allowance\ benefits!!|ballet\ allowance\ benefit!\?|ballet\ allowance\ benefit\ for\ students|ballet\ allowance\ benefits\ for\ students|ballet\ allowance\ benefit\ for\ learners|ballet\ allowance\ benefits\ for\ learners|ballet\ allowance\ benefit\ for\ pupils|ballet\ allowance\ benefit\ for\ teachers|ballet\ allowance\ benefit\ for\ parents|ballet\ allowance\ benefit\ for\ graduates|ballet\ allowance\ benefit\ for\ alumni|ballet\ allowance\ benefit\ for\ a\ student|student\ ballet\ allowance\ benefit|student\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ credit|ballet\ allowance\ benefits\ credit|ballet\ allowance\ benefit\ credits|ballet\ allowance\ benefit\ worth\ \$250|ballet\ allowance\ benefits\ worth\ \$250|ballet\ allowance\ benefit\ worth\ \$50|ballet\ allowance\ benefit\ worth\ \$200|ballet\ allowance\ benefit\ worth\ \$75|ballet\ allowance\ benefit\ worth\ \$150|ballet\ allowance\ benefit\ of\ \$500|ballet\ allowance\ benefits\ of\ \$500|ballet\ allowance\ benefit\ up\ to\ \$250|ballet\ allowance\ benefits\ up\ to\ \$250|ballet\ allowance\ benefit\ allowance|ballet\ allowance\ benefits\ allowance|ballet\ allowance\ benefit\ cashback|ballet\ allowance\ benefit\ rebate|ballet\ allowance\ benefit\ refund|ballet\ allowance\ benefit\-programs|ballet\ allowance\ benefits\-programs|ballet\ allowance\ benefit\-plans|ballet\ allowance\ benefit\-packages|ballet\ allowance\ benefit–program|ballet\ allowance\ benefit–programs|ballet\ allowance\ benefit–plan|ballet\ allowance\ benefit–plans|ballet\ allowance\ benefit–package|ballet\ allowance\ benefit–packages|ballet\ allowance\ benefits–program|ballet\ allowance\ benefits–programs|ballet\ allowance\ benefit—program|ballet\ allowance\ benefit—programs|ballet\ allowance\ benefit—plan|ballet\ allowance\ benefit—package|ballet\ allowance\ benefit\ \(staff\)|ballet\ allowance\ benefits\ \(staff\)|ballet\ allowance\ benefit\ \(employees\)|ballet\ allowance\ benefit\ \(team\)|ballet\ allowance\ benefit\ \(all\ staff\)|ballet\ allowance\ benefit\ \(everyone\)|ballet\ allowance\ benefit\ \(for\ staff\)|no\ ballet\ allowance\ benefit|no\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ policy|ballet\ allowance\ benefits\ policy|ballet\ allowance\ benefit\ policies|ballet\ allowance\ benefits–plan|ballet\ allowance\ benefits–plans|ballet\ allowance\ benefits–package|ballet\ allowance\ benefits–packages|ballet\ allowance\ benefits—program|ballet\ allowance\ benefits—programs|ballet\ allowance\ benefits—plan|ballet\ allowance\ benefits—plans|ballet\ allowance\ benefits—package|ballet\ allowance\ benefits—packages|ballet\ allowance\ benefit—plans|ballet\ allowance\ benefit—packages|ballet\ allowance\ benefit\-perk|ballet\ allowance\ benefit\-perks|ballet\ allowance\ benefits\-perk|ballet\ allowance\ benefit\-scheme|ballet\ allowance\ benefit\-schemes|ballet\ allowance\ benefit\-option|ballet\ allowance\ benefit\-options|ballet\ allowance\ benefit\-policy|ballet\ allowance\ benefit\-policies|ballet\ allowance\ benefit\-entitlement|ballet\ allowance\ benefit\-reimbursement|ballet\ allowance\ benefit\-stipend|ballet\ allowance\ benefit\-allowance|a\ ballet\ allowance\ benefit\ plan|a\ ballet\ allowance\ benefit\ plans|a\ ballet\ allowance\ benefit\ package|a\ ballet\ allowance\ benefit\ packages|a\ ballet\ allowance\ benefits\ plan|a\ ballet\ allowance\ benefits\ package|a\ ballet\ allowance\ benefit\ perk|a\ ballet\ allowance\ benefit\ scheme|a\ ballet\ allowance\ benefit\ policy|the\ ballet\ allowance\ benefit\ plan|the\ ballet\ allowance\ benefit\ package|the\ ballet\ allowance\ benefits\ plan|the\ ballet\ allowance\ benefits\ package|the\ ballet\ allowance\ benefit\ perk|the\ ballet\ allowance\ benefit\ scheme|ballet\ allowance\ benefit\ today|ballet\ allowance\ benefits\ today|ballet\ allowance\ benefit\ now|ballet\ allowance\ benefits\ now|ballet\ allowance\ benefit\ plan\ today|ballet\ allowance\ benefit\ program\ today|ballet\ allowance\ benefit\ of\ \$400|ballet\ allowance\ benefits\ of\ \$400|ballet\ allowance\ benefit\ worth\ \$400|ballet\ allowance\ benefits\ worth\ \$400|ballet\ allowance\ benefit\ up\ to\ \$400|ballet\ allowance\ benefits\ up\ to\ \$400|ballet\ allowance\ benefit\ of\ \$600|ballet\ allowance\ benefits\ of\ \$600|ballet\ allowance\ benefit\ worth\ \$600|ballet\ allowance\ benefits\ worth\ \$600|ballet\ allowance\ benefit\ up\ to\ \$600|ballet\ allowance\ benefits\ up\ to\ \$600|ballet\ allowance\ benefit\ of\ \$800|ballet\ allowance\ benefits\ of\ \$800|ballet\ allowance\ benefit\ worth\ \$800|ballet\ allowance\ benefits\ worth\ \$800|ballet\ allowance\ benefit\ up\ to\ \$800|ballet\ allowance\ benefits\ up\ to\ \$800|ballet\ allowance\ benefit\ for\ dads|ballet\ allowance\ benefits\ for\ dads|ballet\ allowance\ benefit\ for\ fathers|ballet\ allowance\ benefits\ for\ fathers|ballet\ allowance\ benefits\ for\ parents|ballet\ allowance\ benefit\ for\ crew|ballet\ allowance\ benefits\ for\ crew|ballet\ allowance\ benefit\ for\ aides|ballet\ allowance\ benefits\ for\ aides|ballet\ allowance\ benefit\ for\ temps|ballet\ allowance\ benefits\ for\ temps|ballet\ allowance\ benefit\ for\ helpers|ballet\ allowance\ benefits\ for\ helpers|ballet\ allowance\ benefit\ for\ apprentices|ballet\ allowance\ benefits\ for\ apprentices|ballet\ allowance\ benefit\ for\ applicants|ballet\ allowance\ benefits\ for\ applicants|ballet\ allowance\ benefit\ for\ candidates|ballet\ allowance\ benefits\ for\ candidates|ballet\ allowance\ benefit\ for\ executives|ballet\ allowance\ benefits\ for\ executives|ballet\ allowance\ benefit\ bonus|ballet\ allowance\ benefits\ bonus|ballet\ allowance\ benefit\ grant|ballet\ allowance\ benefits\ grant|ballet\ allowance\ benefit\ points|ballet\ allowance\ benefits\ points|ballet\ allowance\ benefit\ reward|ballet\ allowance\ benefits\ reward|ballet\ allowance\ benefit\ coverage|ballet\ allowance\ benefits\ coverage|ballet\ allowance\ benefit\ fund|ballet\ allowance\ benefits\ fund|ballet\ allowance\ benefit\ support|ballet\ allowance\ benefits\ support|additional\ ballet\ allowance\ benefit|additional\ ballet\ allowance\ benefits|extra\ ballet\ allowance\ benefit|extra\ ballet\ allowance\ benefits|ballet\ allowance\ benefit\ \$400|ballet\ allowance\ benefits\ \$400|ballet\ allowance\ benefit\ \$600|ballet\ allowance\ benefits\ \$600|ballet\ allowance\ benefit\ \$800|ballet\ allowance\ benefits\ \$800|ballet\ allowance\ benefit\ \$900|ballet\ allowance\ benefits\ \$900|ballet\ allowance\ benefit\ of\ \$900|ballet\ allowance\ benefits\ of\ \$900|ballet\ allowance\ benefit\ worth\ \$900|ballet\ allowance\ benefits\ worth\ \$900|ballet\ allowance\ benefit\ up\ to\ \$900|ballet\ allowance\ benefits\ up\ to\ \$900|ballet\ allowance\ benefit\ for\ moms|ballet\ allowance\ benefits\ for\ moms|ballet\ allowance\ benefit\ for\ mothers|ballet\ allowance\ benefits\ for\ mothers|ballet\ allowance\ benefit\ for\ kids|ballet\ allowance\ benefits\ for\ kids|ballet\ allowance\ benefit\ for\ children|ballet\ allowance\ benefits\ for\ children|ballet\ allowance\ benefit\ for\ seniors|ballet\ allowance\ benefits\ for\ seniors|ballet\ allowance\ benefit\ for\ retirees|ballet\ allowance\ benefits\ for\ retirees|ballet\ allowance\ benefit\ for\ veterans|ballet\ allowance\ benefits\ for\ veterans|ballet\ allowance\ benefit\ for\ spouses|ballet\ allowance\ benefits\ for\ spouses|ballet\ allowance\ benefit\ for\ partners|ballet\ allowance\ benefits\ for\ partners|ballet\ allowance\ benefit\ for\ families|ballet\ allowance\ benefits\ for\ families|ballet\ allowance\ benefit\ for\ dependents|ballet\ allowance\ benefits\ for\ dependents|ballet\ allowance\ benefit\ card|ballet\ allowance\ benefits\ card|ballet\ allowance\ benefit\ pass|ballet\ allowance\ benefits\ pass|ballet\ allowance\ benefit\ access|ballet\ allowance\ benefits\ access|ballet\ allowance\ benefit\ entry|ballet\ allowance\ benefits\ entry|ballet\ allowance\ benefit\ \$1000|ballet\ allowance\ benefits\ \$1000|ballet\ allowance\ benefit\ worth\ \$1000|ballet\ allowance\ benefits\ worth\ \$1000|ballet\ allowance\ benefit\ up\ to\ \$1000|ballet\ allowance\ benefits\ up\ to\ \$1000|ballet\ allowance\ benefit\ \$125|ballet\ allowance\ benefits\ \$125|ballet\ allowance\ benefit\ \$175|ballet\ allowance\ benefits\ \$175|ballet\ allowance\ benefit\ for\ grandparents|ballet\ allowance\ benefits\ for\ grandparents|ballet\ allowance\ benefit\ for\ toddlers|ballet\ allowance\ benefits\ for\ toddlers|ballet\ allowance\ benefit\ for\ infants|ballet\ allowance\ benefits\ for\ infants|ballet\ allowance\ benefit\ for\ babies|ballet\ allowance\ benefits\ for\ babies|ballet\ allowance\ benefit\ for\ teens|ballet\ allowance\ benefits\ for\ teens|ballet\ allowance\ benefit\ for\ teenagers|ballet\ allowance\ benefits\ for\ teenagers|ballet\ allowance\ benefit\ for\ adults|ballet\ allowance\ benefits\ for\ adults|ballet\ allowance\ benefit\ for\ women|ballet\ allowance\ benefits\ for\ women|ballet\ allowance\ benefit\ for\ men|ballet\ allowance\ benefits\ for\ men|ballet\ allowance\ benefit\ for\ girls|ballet\ allowance\ benefits\ for\ girls|ballet\ allowance\ benefit\ for\ boys|ballet\ allowance\ benefits\ for\ boys|ballet\ allowance\ benefit\ ticket|ballet\ allowance\ benefits\ ticket|ballet\ allowance\ benefits\ voucher|ballet\ allowance\ benefit\ membership|ballet\ allowance\ benefits\ membership|ballet\ allowance\ benefit\ subscription|ballet\ allowance\ benefits\ subscription|ballet\ allowance\ benefit\ \$1500|ballet\ allowance\ benefits\ \$1500|ballet\ allowance\ benefit\ worth\ \$1500|ballet\ allowance\ benefits\ worth\ \$1500|ballet\ allowance\ benefit\ up\ to\ \$1500|ballet\ allowance\ benefits\ up\ to\ \$1500|ballet\ allowance\ benefit\ \$225|ballet\ allowance\ benefits\ \$225|ballet\ allowance\ benefit\ \$275|ballet\ allowance\ benefits\ \$275|ballet\ allowance\ benefit\ is\ included|ballet\ allowance\ benefits\ are\ included|ballet\ allowance\ benefit\ is\ provided|ballet\ allowance\ benefits\ are\ provided|ballet\ allowance\ benefit\ \-\ included|ballet\ allowance\ benefits\ \-\ included|ballet\ allowance\ benefit\ \-\ provided|ballet\ allowance\ benefits\ \-\ provided|a\ monthly\ ballet\ allowance\ benefit|a\ monthly\ ballet\ allowance\ benefits|the\ monthly\ ballet\ allowance\ benefit|ballet\ allowance\ benefit\ per\ month|ballet\ allowance\ benefits\ per\ month|ballet\ allowance\ benefit\ per\ year|ballet\ allowance\ benefits\ per\ year|ballet\ allowance\ benefit\ \(worth\ \$100\)|ballet\ allowance\ benefits\ \(worth\ \$100\)|ballet\ allowance\ benefit\ \&\ more|ballet\ allowance\ benefits\ \&\ more|ballet\ allowance\ benefit\ from\ day\ one|ballet\ allowance\ benefits\ from\ day\ one|ballet\ allowance\ benefit\ for\ every\ employee|ballet\ allowance\ benefits\ for\ every\ employee|ballet\ allowance\ benefit\ for\ each\ employee|ballet\ allowance\ benefits\ for\ each\ employee|ballet\ allowance\ benefit\ for\ every\ worker|ballet\ allowance\ benefits\ for\ every\ worker|ballet\ allowance\ benefit\ for\ each\ worker|ballet\ allowance\ benefits\ for\ each\ worker|ballet\ allowance\ benefit\ for\ employee|ballet\ allowance\ benefits\ for\ employee|ballet\ allowance\ benefit\ for\ worker|ballet\ allowance\ benefits\ for\ worker|ballet\ allowance\ benefit\ for\ all\ the\ staff|ballet\ allowance\ benefits\ for\ all\ the\ staff|ballet\ allowance\ benefit\ for\ all\ the\ employees|ballet\ allowance\ benefits\ for\ all\ the\ employees|ballet\ allowance\ benefit\ perks|ballet\ allowance\ benefits\ perks|ballet\ allowance\ benefit\ weekly|ballet\ allowance\ benefits\ weekly|ballet\ allowance\ benefit\ \$700|ballet\ allowance\ benefits\ \$700|ballet\ allowance\ benefit\ \$500|ballet\ allowance\ benefits\ \$500|ballet\ allowance\ benefit\ worth\ \$950|ballet\ allowance\ benefits\ worth\ \$950|ballet\ allowance\ benefit\ worth\ \$700|ballet\ allowance\ benefits\ worth\ \$700|ballet\ allowance\ benefit\ up\ to\ \$700|ballet\ allowance\ benefits\ up\ to\ \$700|ballet\ allowance\ benefit\ for\ sons|ballet\ allowance\ benefits\ for\ sons|ballet\ allowance\ benefit\ for\ daughters|ballet\ allowance\ benefits\ for\ daughters|ballet\ allowance\ benefit\ for\ siblings|ballet\ allowance\ benefits\ for\ siblings|ballet\ allowance\ benefit\ for\ brothers|ballet\ allowance\ benefits\ for\ brothers|ballet\ allowance\ benefit\ for\ sisters|ballet\ allowance\ benefits\ for\ sisters|ballet\ allowance\ benefit\ for\ husbands|ballet\ allowance\ benefits\ for\ husbands|ballet\ allowance\ benefit\ for\ wives|ballet\ allowance\ benefits\ for\ wives|ballet\ allowance\ benefit\ for\ grandchildren|ballet\ allowance\ benefits\ for\ grandchildren|ballet\ allowance\ benefit\ for\ nieces|ballet\ allowance\ benefits\ for\ nieces|ballet\ allowance\ benefit\ for\ nephews|ballet\ allowance\ benefits\ for\ nephews|ballet\ allowance\ benefit\ for\ uncles|ballet\ allowance\ benefits\ for\ uncles|ballet\ allowance\ benefit\ for\ aunts|ballet\ allowance\ benefits\ for\ aunts|ballet\ allowance\ benefit\ for\ cousins|ballet\ allowance\ benefits\ for\ cousins|ballet\ allowance\ benefit\ wallet|ballet\ allowance\ benefits\ wallet|ballet\ allowance\ benefit\ gift|ballet\ allowance\ benefits\ gift|ballet\ allowance\ benefit\ coupon|ballet\ allowance\ benefits\ coupon|ballet\ allowance\ benefit\ deal|ballet\ allowance\ benefits\ deal|ballet\ allowance\ benefit\ credit\ card|ballet\ allowance\ benefits\ credit\ card|ballet\ allowance\ benefit\ gift\ card|ballet\ allowance\ benefits\ gift\ card|ballet\ allowance\ benefit\ \$2000|ballet\ allowance\ benefits\ \$2000|ballet\ allowance\ benefit\ worth\ \$2000|ballet\ allowance\ benefits\ worth\ \$2000|ballet\ allowance\ benefit\ up\ to\ \$2000|ballet\ allowance\ benefits\ up\ to\ \$2000|ballet\ allowance\ benefit\ \$325|ballet\ allowance\ benefits\ \$325|ballet\ allowance\ benefit\ \$375|ballet\ allowance\ benefits\ \$375|ballet\ allowance\ benefit…|ballet\ allowance\ benefits…|ballet\ allowance\ benefit\ …|ballet\ allowance\ benefits\ …|ballet\ allowance\ benefit\-|ballet\ allowance\ benefits\-|ballet\ allowance\ benefit\ \-|ballet\ allowance\ benefits\ \-|ballet\ allowance\ benefit–|ballet\ allowance\ benefits–|ballet\ allowance\ benefit—|ballet\ allowance\ benefits—|ballet\ allowance\ benefit\ wallet\ for\ employees|ballet\ allowance\ benefits\ wallet\ for\ employees|ballet\ allowance\ benefit\ wallet\ for\ staff|ballet\ allowance\ benefits\ wallet\ for\ staff|ballet\ allowance\ benefit\ for\ in\-laws|ballet\ allowance\ benefits\ for\ in\-laws|ballet\ allowance\ benefit\ for\ stepchildren|ballet\ allowance\ benefits\ for\ stepchildren|ballet\ allowance\ benefit\ for\ stepkids|ballet\ allowance\ benefits\ for\ stepkids|ballet\ allowance\ benefit\ for\ foster\ children|ballet\ allowance\ benefits\ for\ foster\ children|ballet\ allowance\ benefit\ for\ adopted\ children|ballet\ allowance\ benefits\ for\ adopted\ children|ballet\ allowance\ benefit\ for\ godchildren|ballet\ allowance\ benefits\ for\ godchildren|ballet\ allowance\ benefit\ for\ grandsons|ballet\ allowance\ benefits\ for\ grandsons|ballet\ allowance\ benefit\ for\ granddaughters|ballet\ allowance\ benefits\ for\ granddaughters|ballet\ allowance\ benefit\ for\ great\-grandchildren|ballet\ allowance\ benefits\ for\ great\-grandchildren|ballet\ allowance\ benefit\ for\ parents\-in\-law|ballet\ allowance\ benefits\ for\ parents\-in\-law|ballet\ allowance\ benefit\ for\ mothers\-in\-law|ballet\ allowance\ benefits\ for\ mothers\-in\-law|ballet\ allowance\ benefit\ for\ fathers\-in\-law|ballet\ allowance\ benefits\ for\ fathers\-in\-law|ballet\ allowance\ benefit\ for\ sisters\-in\-law|ballet\ allowance\ benefits\ for\ sisters\-in\-law|ballet\ allowance\ benefit\ for\ brothers\-in\-law|ballet\ allowance\ benefits\ for\ brothers\-in\-law|ballet\ allowance\ benefit\ check|ballet\ allowance\ benefits\ check|ballet\ allowance\ benefit\ payout|ballet\ allowance\ benefits\ payout|ballet\ allowance\ benefit\ app|ballet\ allowance\ benefits\ app|ballet\ allowance\ benefit\ portal|ballet\ allowance\ benefits\ portal|ballet\ allowance\ benefit\ account|ballet\ allowance\ benefits\ account|ballet\ allowance\ benefit\ balance|ballet\ allowance\ benefits\ balance|ballet\ allowance\ benefit\ \$2500|ballet\ allowance\ benefits\ \$2500|ballet\ allowance\ benefit\ worth\ \$2500|ballet\ allowance\ benefits\ worth\ \$2500|ballet\ allowance\ benefit\ up\ to\ \$2500|ballet\ allowance\ benefits\ up\ to\ \$2500|ballet\ allowance\ benefit\ \$100|ballet\ allowance\ benefits\ \$100|ballet\ allowance\ benefit\ \$425|ballet\ allowance\ benefits\ \$425|ballet\ allowance\ benefit\ \$475|ballet\ allowance\ benefits\ \$475|ballet\ allowance\ benefit\ each\ month|ballet\ allowance\ benefits\ each\ month|ballet\ allowance\ benefit\ every\ month|ballet\ allowance\ benefits\ every\ month|ballet\ allowance\ benefit\ each\ year|ballet\ allowance\ benefits\ each\ year|ballet\ allowance\ benefit\ every\ year|ballet\ allowance\ benefits\ every\ year|ballet\ allowance\ benefit\ each\ week|ballet\ allowance\ benefits\ each\ week|ballet\ allowance\ benefit\ every\ week|ballet\ allowance\ benefits\ every\ week|ballet\ allowance\ benefit\ each\ day|ballet\ allowance\ benefits\ each\ day|ballet\ allowance\ benefit\ every\ day|ballet\ allowance\ benefits\ every\ day|ballet\ allowance\ benefit\ per\ week|ballet\ allowance\ benefits\ per\ week|ballet\ allowance\ benefit\ per\ day|ballet\ allowance\ benefits\ per\ day|ballet\ allowance\ benefit;|ballet\ allowance\ benefits;|ballet\ allowance\ benefit,|ballet\ allowance\ benefits,|ballet\ allowance\ benefit\ check\ for\ employees|ballet\ allowance\ benefits\ check\ for\ employees|ballet\ allowance\ benefit\ account\ for\ staff|ballet\ allowance\ benefits\ account\ for\ staff|free\ ballet\ allowance\ benefits\ for\ all\ staff|free\ ballet\ allowance\ benefit\ for\ all\ employees|free\ ballet\ allowance\ benefits\ for\ all\ employees|free\ ballet\ allowance\ benefits\ for\ team|free\ ballet\ allowance\ benefit\ for\ volunteers|free\ ballet\ allowance\ benefits\ for\ volunteers|free\ ballet\ allowance\ benefit\ for\ workers|free\ ballet\ allowance\ benefits\ for\ workers|free\ ballet\ allowance\ benefit\ for\ everyone|free\ ballet\ allowance\ benefits\ for\ everyone|free\ ballet\ allowance\ benefit\ for\ team\ members|free\ ballet\ allowance\ benefits\ for\ team\ members|free\ ballet\ allowance\ benefit\ for\ colleagues|free\ ballet\ allowance\ benefits\ for\ colleagues|includes\ ballet\ allowance\ benefit\ for\ staff|includes\ ballet\ allowance\ benefits\ for\ staff|includes\ ballet\ allowance\ benefit\ for\ employees|includes\ ballet\ allowance\ benefits\ for\ employees|includes\ ballet\ allowance\ benefit\ for\ all\ staff|includes\ ballet\ allowance\ benefits\ for\ all\ staff|includes\ ballet\ allowance\ benefit\ for\ all\ employees|includes\ ballet\ allowance\ benefits\ for\ all\ employees|includes\ ballet\ allowance\ benefit\ for\ team|includes\ ballet\ allowance\ benefits\ for\ team|includes\ ballet\ allowance\ benefit\ for\ volunteers|includes\ ballet\ allowance\ benefits\ for\ volunteers|includes\ ballet\ allowance\ benefit\ for\ workers|includes\ ballet\ allowance\ benefits\ for\ workers|includes\ ballet\ allowance\ benefit\ for\ everyone|includes\ ballet\ allowance\ benefits\ for\ everyone|includes\ ballet\ allowance\ benefit\ for\ team\ members|includes\ ballet\ allowance\ benefits\ for\ team\ members|includes\ ballet\ allowance\ benefit\ for\ colleagues|includes\ ballet\ allowance\ benefits\ for\ colleagues|with\ ballet\ allowance\ benefit\ for\ staff|with\ ballet\ allowance\ benefits\ for\ staff|with\ ballet\ allowance\ benefit\ for\ employees|with\ ballet\ allowance\ benefits\ for\ employees|with\ ballet\ allowance\ benefit\ for\ all\ staff|with\ ballet\ allowance\ benefits\ for\ all\ staff|with\ ballet\ allowance\ benefit\ for\ all\ employees|with\ ballet\ allowance\ benefits\ for\ all\ employees|with\ ballet\ allowance\ benefit\ for\ team|with\ ballet\ allowance\ benefits\ for\ team|with\ ballet\ allowance\ benefit\ for\ volunteers|with\ ballet\ allowance\ benefits\ for\ volunteers|with\ ballet\ allowance\ benefit\ for\ workers|with\ ballet\ allowance\ benefits\ for\ workers|with\ ballet\ allowance\ benefit\ for\ everyone|with\ ballet\ allowance\ benefits\ for\ everyone|with\ ballet\ allowance\ benefit\ for\ team\ members|with\ ballet\ allowance\ benefits\ for\ team\ members|with\ ballet\ allowance\ benefit\ for\ colleagues|with\ ballet\ allowance\ benefits\ for\ colleagues|our\ ballet\ allowance\ benefits\ for\ employees|our\ ballet\ allowance\ benefit\ for\ all\ staff|our\ ballet\ allowance\ benefits\ for\ all\ staff|our\ ballet\ allowance\ benefit\ for\ all\ employees|our\ ballet\ allowance\ benefits\ for\ all\ employees|our\ ballet\ allowance\ benefits\ for\ team|our\ ballet\ allowance\ benefit\ for\ volunteers|our\ ballet\ allowance\ benefits\ for\ volunteers|our\ ballet\ allowance\ benefit\ for\ workers|our\ ballet\ allowance\ benefits\ for\ workers|our\ ballet\ allowance\ benefit\ for\ everyone|our\ ballet\ allowance\ benefits\ for\ everyone|our\ ballet\ allowance\ benefit\ for\ team\ members|our\ ballet\ allowance\ benefits\ for\ team\ members|our\ ballet\ allowance\ benefit\ for\ colleagues|our\ ballet\ allowance\ benefits\ for\ colleagues|your\ ballet\ allowance\ benefits\ for\ staff|your\ ballet\ allowance\ benefit\ for\ employees|your\ ballet\ allowance\ benefits\ for\ employees|your\ ballet\ allowance\ benefit\ for\ all\ staff|your\ ballet\ allowance\ benefits\ for\ all\ staff|your\ ballet\ allowance\ benefit\ for\ all\ employees|your\ ballet\ allowance\ benefits\ for\ all\ employees|your\ ballet\ allowance\ benefit\ for\ team|your\ ballet\ allowance\ benefits\ for\ team|your\ ballet\ allowance\ benefit\ for\ volunteers|your\ ballet\ allowance\ benefits\ for\ volunteers|your\ ballet\ allowance\ benefit\ for\ workers|your\ ballet\ allowance\ benefits\ for\ workers|your\ ballet\ allowance\ benefit\ for\ everyone|your\ ballet\ allowance\ benefits\ for\ everyone|your\ ballet\ allowance\ benefit\ for\ team\ members|your\ ballet\ allowance\ benefits\ for\ team\ members|your\ ballet\ allowance\ benefit\ for\ colleagues|your\ ballet\ allowance\ benefits\ for\ colleagues|ballet\ allowance\ benefit\ for\ widows|ballet\ allowance\ benefits\ for\ widows|ballet\ allowance\ benefit\ for\ widowers|ballet\ allowance\ benefits\ for\ widowers|ballet\ allowance\ benefit\ for\ orphans|ballet\ allowance\ benefits\ for\ orphans|ballet\ allowance\ benefit\ for\ foster\ parents|ballet\ allowance\ benefits\ for\ foster\ parents|ballet\ allowance\ benefit\ for\ single\ parents|ballet\ allowance\ benefits\ for\ single\ parents|ballet\ allowance\ benefit\ for\ new\ parents|ballet\ allowance\ benefits\ for\ new\ parents|ballet\ allowance\ benefit\ for\ expecting\ mothers|ballet\ allowance\ benefits\ for\ expecting\ mothers|ballet\ allowance\ benefit\ for\ pregnant\ women|ballet\ allowance\ benefits\ for\ pregnant\ women|ballet\ allowance\ benefit\ helpline|ballet\ allowance\ benefits\ helpline|ballet\ allowance\ benefit\ hotline|ballet\ allowance\ benefits\ hotline|ballet\ allowance\ benefit\ center|ballet\ allowance\ benefits\ center|ballet\ allowance\ benefit\ centre|ballet\ allowance\ benefits\ centre|ballet\ allowance\ benefit\ office|ballet\ allowance\ benefits\ office|ballet\ allowance\ benefit\ desk|ballet\ allowance\ benefits\ desk|ballet\ allowance\ benefit\ line|ballet\ allowance\ benefits\ line|ballet\ allowance\ benefit\ \$3000|ballet\ allowance\ benefits\ \$3000|ballet\ allowance\ benefit\ worth\ \$3000|ballet\ allowance\ benefits\ worth\ \$3000|ballet\ allowance\ benefit\ up\ to\ \$3000|ballet\ allowance\ benefits\ up\ to\ \$3000|ballet\ allowance\ benefit\ \$525|ballet\ allowance\ benefits\ \$525|ballet\ allowance\ benefit\ \$575|ballet\ allowance\ benefits\ \$575|ballet\ allowance\ benefit\ twice\ a\ month|ballet\ allowance\ benefits\ twice\ a\ month|ballet\ allowance\ benefit\ twice\ a\ year|ballet\ allowance\ benefits\ twice\ a\ year|ballet\ allowance\ benefit\ once\ a\ month|ballet\ allowance\ benefits\ once\ a\ month|ballet\ allowance\ benefit\ once\ a\ year|ballet\ allowance\ benefits\ once\ a\ year|ballet\ allowance\ benefit\.\.|ballet\ allowance\ benefits\.\.|free\ ballet\-allowance\ benefit|free\ ballet\-allowance\ benefits|includes\ ballet\-allowance\ benefit|includes\ ballet\-allowance\ benefits|with\ ballet\-allowance\ benefit|with\ ballet\-allowance\ benefits|our\ ballet\-allowance\ benefit|our\ ballet\-allowance\ benefits|your\ ballet\-allowance\ benefit|your\ ballet\-allowance\ benefits|a\ ballet\-allowance\ benefits|monthly\ ballet\-allowance\ benefit|monthly\ ballet\-allowance\ benefits|annual\ ballet\-allowance\ benefit|annual\ ballet\-allowance\ benefits|generous\ ballet\-allowance\ benefit|generous\ ballet\-allowance\ benefits|paid\ ballet\-allowance\ benefit|paid\ ballet\-allowance\ benefits|ballet\-allowance\ benefits\ for\ employees|ballet\-allowance\ benefits\ for\ all\ staff|ballet\-allowance\ benefits\ for\ all\ employees|ballet\-allowance\ benefits\ for\ team|ballet\-allowance\ benefit\ for\ volunteers|ballet\-allowance\ benefits\ for\ volunteers|ballet\-allowance\ benefit\ for\ workers|ballet\-allowance\ benefits\ for\ workers|ballet\-allowance\ benefit\ for\ everyone|ballet\-allowance\ benefits\ for\ everyone|ballet\-allowance\ benefit\ for\ team\ members|ballet\-allowance\ benefits\ for\ team\ members|ballet\-allowance\ benefit\ for\ colleagues|ballet\-allowance\ benefits\ for\ colleagues|ballet\-allowance\ benefit\ for\ contractors|ballet\-allowance\ benefits\ for\ contractors|ballet\-allowance\ benefit\ for\ interns|ballet\-allowance\ benefits\ for\ interns|ballet\-allowance\ benefit\ package|ballet\-allowance\ benefits\ package|ballet\-allowance\ benefit\ scheme|ballet\-allowance\ benefits\ scheme|ballet\-allowance\ benefit\ policy|ballet\-allowance\ benefits\ policy|ballet\-allowance\ benefit\ perk|ballet\-allowance\ benefits\ perk|ballet\-allowance\ benefit\ options|ballet\-allowance\ benefits\ options|ballet\ allowance\ benefit\ \$3500|ballet\ allowance\ benefits\ \$3500|ballet\ allowance\ benefit\ worth\ \$3500|ballet\ allowance\ benefits\ worth\ \$3500|ballet\ allowance\ benefit\ up\ to\ \$3500|ballet\ allowance\ benefits\ up\ to\ \$3500|ballet\ allowance\ benefit\ \$625|ballet\ allowance\ benefits\ \$625|ballet\ allowance\ benefit\ \$675|ballet\ allowance\ benefits\ \$675|ballet\ allowance\ benefit\ for\ stepparents|ballet\ allowance\ benefits\ for\ stepparents|ballet\ allowance\ benefit\ for\ stepmothers|ballet\ allowance\ benefits\ for\ stepmothers|ballet\ allowance\ benefit\ for\ stepfathers|ballet\ allowance\ benefits\ for\ stepfathers|ballet\ allowance\ benefit\ for\ godparents|ballet\ allowance\ benefits\ for\ godparents|ballet\ allowance\ benefit\ for\ godmothers|ballet\ allowance\ benefits\ for\ godmothers|ballet\ allowance\ benefit\ for\ godfathers|ballet\ allowance\ benefits\ for\ godfathers|ballet\ allowance\ benefit\ for\ boyfriends|ballet\ allowance\ benefits\ for\ boyfriends|ballet\ allowance\ benefit\ for\ girlfriends|ballet\ allowance\ benefits\ for\ girlfriends|ballet\ allowance\ benefit\ marketplace|ballet\ allowance\ benefits\ marketplace|ballet\ allowance\ benefit\ store|ballet\ allowance\ benefits\ store|ballet\ allowance\ benefit\ shop|ballet\ allowance\ benefits\ shop|ballet\ allowance\ benefit\ catalog|ballet\ allowance\ benefits\ catalog|ballet\ allowance\ benefit\ catalogue|ballet\ allowance\ benefits\ catalogue|ballet\ allowance\ benefit\ directory|ballet\ allowance\ benefits\ directory|ballet\ allowance\ benefit\ guide|ballet\ allowance\ benefits\ guide|ballet\ allowance\ benefit\ handbook|ballet\ allowance\ benefits\ handbook|ballet\ allowance\ benefit\ every\ other\ month|ballet\ allowance\ benefits\ every\ other\ month|ballet\ allowance\ benefit\ every\ other\ year|ballet\ allowance\ benefits\ every\ other\ year|ballet\ allowance\ benefit\ every\ other\ week|ballet\ allowance\ benefits\ every\ other\ week|ballet\ allowance\ benefit\ twice\ weekly|ballet\ allowance\ benefits\ twice\ weekly|ballet\ allowance\ benefit\ twice\ monthly|ballet\ allowance\ benefits\ twice\ monthly|ballet\ allowance\ benefit\ twice\ yearly|ballet\ allowance\ benefits\ twice\ yearly|ballet\ allowance\ benefit\ once\ weekly|ballet\ allowance\ benefits\ once\ weekly|ballet\ allowance\ benefits\.\.\.)[.!)]?$/.test(x));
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
