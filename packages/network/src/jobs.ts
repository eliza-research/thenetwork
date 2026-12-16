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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futsal\ allowance\ benefit|futsal\ allowance\ benefit\ program|futsal\ allowance\ provided\ benefit|futsal\ allowance\ allowance\ benefit|futsal\ allowance\ stipend\ benefit|futsal\ allowance\ coverage\ benefit|futsal\ allowance\ perk\ benefit\ program|futsal\ allowance\ access\ benefit\ program|futsal\ allowance\ benefit\ provided|employee\ futsal\ allowance\ benefit|futsal\ allowance\ benefits|futsal\ allowance\ benefit\ included|futsal\ allowance\ benefit\ package|includes\ futsal\ allowance\ benefit|free\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\-program|futsal\-allowance\ benefit\-program|futsal\ allowance\ benefit\ plan|futsal\ allowance\ benefit\ offered|futsal\ allowance\ benefits\ program|futsal\ allowance\-benefit|futsal\-allowance\ benefit|futsal\-allowance\-benefit|futsal\ allowance\-benefit\ program|futsal\ allowance\ benefits\ package|employee\ futsal\ allowance\ benefits|futsal\ allowance\ benefits\ included|futsal\-allowance\ benefits|futsal\ allowance\ benefits\ plan|futsal\ allowance\ benefits\ offered|includes\ futsal\ allowance\ benefits|free\ futsal\ allowance\ benefits|a\ futsal\ allowance\ benefit|the\ futsal\ allowance\ benefit|\(futsal\ allowance\ benefit\)|futsal\ allowance\ benefit\?|futsal\ allowance\ benefit:|futsal–allowance\ benefit|a\ futsal\ allowance\ benefits|the\ futsal\ allowance\ benefits|free\ futsal\ allowance\ benefits\ program|free\ futsal\ allowance\ benefit\ program|futsal\ allowance\ benefit\ available|futsal\ allowance\ benefits\ available|our\ futsal\ allowance\ benefit|with\ futsal\ allowance\ benefit|futsal\ allowance–benefit|futsal\ allowance\ benefit\ for\ employees|futsal\ allowance\ benefits\ for\ employees|futsal\ allowance\ benefit\ for\ staff|futsal\ allowance\ benefits\ for\ staff|futsal\ allowance\ benefit\ for\ all\ staff|futsal\ allowance\ benefits\ for\ all\ staff|futsal—allowance\ benefit|futsal\ allowance—benefit|futsal—allowance\ benefits|futsal\ allowance—benefits|futsal–allowance\ benefits|futsal\ allowance–benefits|futsal\ allowance\-benefits|futsal\-allowance\-benefits|futsal\ allowance\-benefits\ program|futsal\-allowance\ benefits\ program|futsal\ allowance\ benefit\ for\ all\ employees|futsal\ allowance\ benefits\ for\ all\ employees|futsal\-allowance\ benefit\ program|futsal\-allowance\ benefit\ plan|futsal\-allowance\ benefits\ plan|futsal\ allowance\ benefit\ programs|futsal\ allowance\ benefits\ programs|futsal\ allowance\ benefits\-program|futsal–allowance\ benefit\ program|futsal—allowance\ benefit\ program|a\ futsal\ allowance\ benefit\ program|the\ futsal\ allowance\ benefit\ program|a\ futsal\ allowance\ benefits\ program|futsal–allowance–benefit|futsal–allowance–benefits|futsal—allowance—benefit|futsal\ allowance\ benefit\ for\ team|futsal\ allowance\ benefits\ for\ team|futsal\ allowance\ benefit\ for\ the\ team|futsal\ allowance\ benefits\ for\ the\ team|including\ futsal\ allowance\ benefit|including\ futsal\ allowance\ benefits|includes\ a\ futsal\ allowance\ benefit|includes\ the\ futsal\ allowance\ benefit|including\ a\ futsal\ allowance\ benefit|including\ the\ futsal\ allowance\ benefit|your\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ packages|futsal\ allowance\ benefit\ plans|futsal\ allowance\ benefits\ packages|futsal\ allowance\ benefits\ plans|futsal\ allowance\ benefit\ for\ everyone|futsal\ allowance\ benefits\ for\ everyone|futsal\ allowance\ benefit\ for\ members|futsal\ allowance\ benefit\ for\ workers|futsal—allowance—benefits|futsal\ allowance\ benefit\ for\ colleagues|futsal\ allowance\ benefits\ for\ colleagues|futsal\ allowance\ benefit\ for\ teammates|futsal\ allowance\ benefits\ for\ teammates|futsal\ allowance\ benefits\ for\ workers|futsal\ allowance\ benefit\ for\ all\ workers|futsal\ allowance\ benefit\ for\ personnel|futsal\ allowance\ benefits\ for\ personnel|futsal\ allowance\ benefit\ for\ all\ members|futsal\ allowance\ benefit\ program\ for\ employees|futsal\ allowance\ benefits\ program\ for\ employees|futsal\ allowance\ benefit\ plan\ for\ staff|futsal\ allowance\ benefits\ plan\ for\ staff|futsal\ allowance\ benefit\ program\ for\ staff|futsal\ allowance\ benefit\ plan\ for\ employees|futsal\ allowance\ benefits\ program\ for\ staff|futsal\ allowance\ benefits\ plan\ for\ employees|futsal\ allowance\ benefit\ for\ our\ staff|futsal\ allowance\ benefits\ for\ our\ staff|futsal\ allowance\ benefit\ for\ our\ team|futsal\ allowance\ benefits\ for\ our\ team|futsal\ allowance\ benefit\ for\ our\ employees|employee\ futsal\ allowance\ benefit\ program|employee\ futsal\ allowance\ benefits\ program|employee\ futsal\ allowance\ benefit\ plan|employees\ futsal\ allowance\ benefit\ program|staff\ futsal\ allowance\ benefit\ program|monthly\ futsal\ allowance\ benefit|monthly\ futsal\ allowance\ benefits|monthly\ futsal\ allowance\ benefit\ program|monthly\ futsal\ allowance\ benefits\ program|monthly\ futsal\ allowance\ benefit\ plan|monthly\ futsal\ allowance\ benefits\ plan|free\ futsal\ allowance\ benefit\ plan|free\ futsal\ allowance\ benefits\ plan|futsal\ allowance\ benefit\ plan\ provided|futsal\ allowance\ benefits\ plan\ provided|futsal\ allowance\ benefit\ program\ provided|futsal\ allowance\ benefit\ package\ provided|our\ futsal\ allowance\ benefits|futsal\-allowance\ benefit\ for\ staff|futsal\-allowance\ benefits\ for\ staff|futsal\-allowance\ benefit\ for\ employees|futsal\-allowance\ benefit\ for\ team|futsal\-allowance\ benefit\ for\ all\ employees|futsal\-allowance\ benefit\ for\ all\ staff|futsal\ allowance\ benefit\ for\ contractors|futsal\ allowance\ benefits\ for\ contractors|futsal\ allowance\ benefit\ scheme|futsal\ allowance\ benefits\ scheme|a\ futsal\-allowance\-benefit|a\ futsal\-allowance\ benefit|a\ futsal\ allowance\-benefit|the\ futsal\-allowance\-benefit|the\ futsal\-allowance\ benefits|the\ futsal\ allowance\-benefits|the\ futsal\-allowance\-benefits|futsal\-allowance\ benefits\ programs|futsal\-allowance\-benefits\ programs|futsal\ allowance\-benefits\ programs|annual\ futsal\ allowance\ benefit|annual\ futsal\ allowance\ benefits|annual\ futsal\ allowance\ benefit\ program|annual\ futsal\ allowance\ benefit\ plan|futsal\ allowance\ benefit\ for\ interns|futsal\ allowance\ benefits\ for\ interns|futsal\ allowance\ benefit\ program\ for\ interns|generous\ futsal\ allowance\ benefit|generous\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ for\ you|futsal\ allowance\ benefits\ for\ you|with\ a\ futsal\ allowance\ benefit|with\ a\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ program\ for\ team|futsal\ allowance\ benefits\ program\ for\ team|futsal\ allowance\ benefit\ plan\ for\ team|futsal\ allowance\ benefits\ plan\ for\ team|futsal\ allowance\ benefit\ program\ for\ the\ team|futsal\ allowance\ benefit\ plan\ for\ the\ team|futsal\ allowance\ benefit\ program\ for\ our\ team|futsal\ allowance\ benefit\ plan\ for\ our\ team|futsal\ allowance\ benefit\ package\ for\ team|futsal\ allowance\ benefits\ package\ for\ team|futsal\ allowance\ benefit\ programs\ for\ team|futsal\ allowance\ benefit\ plans\ for\ team|futsal\ allowance\ benefit\ for\ new\ hires|futsal\ allowance\ benefits\ for\ new\ hires|futsal\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ futsal\ allowance\ benefit|quarterly\ futsal\ allowance\ benefits|quarterly\ futsal\ allowance\ benefit\ program|quarterly\ futsal\ allowance\ benefit\ plan|futsal\ allowances\ benefit|futsal\ allowances\ benefits|futsal\ allowance\ benefit\ monthly|futsal\ allowance\ benefits\ monthly|wellness\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\.\.\.|futsal\ allowance\ benefit\ program\ for\ all\ employees|futsal\ allowance\ benefit\ plan\ for\ all\ staff|futsal\ allowance\ benefit\ package\ for\ employees|futsal\ allowance\ benefit\ program\ for\ contractors|futsal\ allowance\ benefit\ scheme\ for\ employees|futsal\ allowance\ benefit\ for\ all\ team\ members|futsal\ allowance\ benefit\ available\ for\ employees|futsal\ allowance\ benefit\ included\ for\ staff|futsal\ allowance\ benefit\ stipend|futsal\ allowance\ benefit\ of\ \$100|futsal\ allowance\ benefits\ program\ for\ all\ employees|futsal\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ futsal\ allowance\ benefit|free\ monthly\ futsal\ allowance\ benefits|monthly\ free\ futsal\ allowance\ benefit|free\ weekly\ futsal\ allowance\ benefit|free\ annual\ futsal\ allowance\ benefit|free\ quarterly\ futsal\ allowance\ benefit|weekly\ futsal\ allowance\ benefit|weekly\ futsal\ allowance\ benefits|daily\ futsal\ allowance\ benefit|daily\ futsal\ allowance\ benefits|generous\ futsal\ allowance\ benefit\ program|generous\ futsal\ allowance\ benefits\ program|generous\ futsal\ allowance\ benefit\ plan|generous\ futsal\ allowance\ benefit\ package|monthly\ futsal\ allowance\ benefit\ package|monthly\ futsal\ allowance\ benefits\ package|annual\ futsal\ allowance\ benefit\ package|quarterly\ futsal\ allowance\ benefit\ package|weekly\ futsal\ allowance\ benefit\ package|monthly\ futsal\ allowance\ stipend\ benefit|futsal\ allowance\ benefit\ entitlement|futsal\ allowance\ benefits\ entitlement|futsal\ allowance\ benefit\ offer|futsal\ allowance\ benefits\ offer|futsal\ allowance\ benefit\ perk|futsal\ allowance\ benefits\ perk|futsal\ allowance\ benefit\ available\ for\ staff|futsal\ allowance\ benefit\ \(included\)|futsal\ allowance\ benefits\ \(included\)|free\ futsal\ allowance\ benefit\ for\ staff|free\ futsal\ allowance\ benefits\ for\ staff|free\ futsal\ allowance\ benefit\ for\ employees|free\ futsal\ allowance\ benefits\ for\ employees|free\ futsal\ allowance\ benefit\ for\ team|free\ futsal\ allowance\ benefit\ for\ all\ staff|free\ futsal\ allowance\ benefit\ for\ our\ staff|free\ futsal\ allowance\ benefit\ for\ our\ team|our\ futsal\ allowance\ benefit\ program|our\ futsal\ allowance\ benefits\ program|our\ futsal\ allowance\ benefit\ plan|our\ futsal\ allowance\ benefits\ plan|our\ futsal\ allowance\ benefit\ package|our\ futsal\ allowance\ benefits\ package|your\ futsal\ allowance\ benefit\ program|your\ futsal\ allowance\ benefit\ plan|futsal\ allowance\ benefit\ for\ remote\ staff|futsal\ allowance\ benefits\ for\ remote\ staff|futsal\ allowance\ benefit\ for\ remote\ employees|futsal\ allowance\ benefits\ for\ remote\ employees|futsal\ allowance\ benefit\ for\ remote\ team|futsal\ allowance\ benefit\ for\ remote\ workers|futsal\ allowance\ benefit\ for\ remote\ team\ members|remote\ futsal\ allowance\ benefit|remote\ futsal\ allowance\ benefits|remote\ futsal\ allowance\ benefit\ program|futsal\ allowance\ benefit\ for\ hybrid\ staff|futsal\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ for\ on\-site\ staff|staff\ futsal\ allowance\ benefit|staff\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ schemes|futsal\ allowance\ benefits\ schemes|futsal\ allowance\ benefit\ of\ \$50|futsal\ allowance\ benefits\ of\ \$50|futsal\ allowance\ benefit\ of\ \$25|futsal\ allowance\ benefit\ of\ \$200|monthly\ free\ futsal\ allowance\ benefits|free\ monthly\ futsal\ allowance\ benefit\ program|with\ futsal\ allowance\ benefits|with\ the\ futsal\ allowance\ benefit|with\ the\ futsal\ allowance\ benefits|our\ futsal\ allowance\ benefit\ for\ staff|our\ futsal\ allowance\ benefits\ for\ staff|our\ futsal\ allowance\ benefit\ for\ employees|our\ futsal\ allowance\ benefit\ for\ team|your\ futsal\ allowance\ benefit\ for\ staff|futsal\ allowance\ benefits\ provided|futsal\ allowance\ benefit\ provided\ for\ staff|weekly\ futsal\ allowance\ benefit\ program|weekly\ futsal\ allowance\ benefits\ program|weekly\ futsal\ allowance\ benefit\ plan|daily\ futsal\ allowance\ benefit\ program|futsal\ allowance\ benefit\ for\ part\-timers|futsal\ allowance\ benefits\ for\ part\-timers|futsal\ allowance\ benefit\ for\ part\-time\ staff|futsal\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ futsal\ allowance\ benefit|complimentary\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ for\ vendors|futsal\ allowance\ benefits\ for\ vendors|futsal\ allowance\ benefit\ onsite|futsal\ allowance\ benefits\ onsite|futsal\ allowance\ benefit\ on\-site|futsal\ allowance\ benefit\ for\ seasonal\ staff|futsal\ allowance\ benefits\ for\ seasonal\ staff|futsal\ allowance\ benefit\ for\ temporary\ staff|futsal\ allowance\ benefits\ for\ temporary\ staff|futsal\ allowance\ benefit\ for\ contract\ staff|futsal\ allowance\ benefits\ for\ contract\ staff|futsal\ allowance\ benefits\ for\ on\-site\ staff|futsal\ allowance\ benefits\ for\ on\-site\ employees|futsal\ allowance\ benefits\ for\ hybrid\ staff|futsal\ allowance\ benefits\ for\ hybrid\ employees|futsal\ allowance\ benefit\ for\ hybrid\ team|futsal\ allowance\ benefits\ for\ hybrid\ team|futsal\ allowance\ benefits\ for\ remote\ workers|futsal\ allowance\ benefit\ for\ on\-site\ team|futsal\ allowance\ benefits\ for\ on\-site\ team|futsal\ allowance\ benefit\ for\ on\-site\ workers|futsal\ allowance\ benefits\ for\ on\-site\ workers|futsal\ allowance\ benefit\ included\ for\ everyone|futsal\ allowance\ benefits\ included\ for\ everyone|futsal\ allowance\ benefit\ \(free\)|futsal\ allowance\ benefits\ \(free\)|futsal\ allowance\ benefit\ for\ seasonal\ employees|futsal\ allowance\ benefit\ for\ temporary\ employees|seasonal\ futsal\ allowance\ benefit|temporary\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ for\ seasonal\ workers|futsal\ allowance\ benefits\ for\ seasonal\ workers|futsal\ allowance\ benefit\ for\ contract\ workers|futsal\ allowance\ benefits\ for\ contract\ workers|futsal\ allowance\ benefit\ for\ hybrid\ workers|futsal\ allowance\ benefits\ for\ hybrid\ workers|futsal\ allowance\ benefits\ for\ all\ workers|futsal\ allowance\ benefit\ options|futsal\ allowance\ benefits\ options|futsal\ allowance\ benefit\ option|futsal\ allowance\ benefit\ for\ volunteers|futsal\ allowance\ benefits\ for\ volunteers|futsal\ allowance\ benefits\?|futsal\ allowance\ benefits:|futsal\ allowance\ benefits\.|futsal\ allowance\ benefits!|futsal\ allowance\ benefits\)|futsal\ allowance\ benefit\ included\ for\ all|employees\ futsal\ allowance\ benefit|employees\ futsal\ allowance\ benefits|a\ futsal\ allowance\ benefit\ for\ employees|a\ futsal\ allowance\ benefit\ for\ staff|the\ futsal\ allowance\ benefit\ for\ employees|the\ futsal\ allowance\ benefit\ for\ staff|futsal\ allowance\ benefit\ for\ the\ whole\ team|futsal\ allowance\ benefits\ for\ the\ whole\ team|futsal\ allowance\ benefit\ for\ everybody|futsal\ allowance\ benefits\ for\ everybody|paid\ futsal\ allowance\ benefit|paid\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ reimbursement|futsal\ allowance\ benefits\ reimbursement|futsal\ allowance\ benefit\ for\ new\ staff|futsal\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ futsal\ allowance\ benefit|includes\ generous\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ for\ new\ employees|futsal\ allowance\ benefits\ for\ new\ employees|futsal\ allowance\ benefit\ for\ all|futsal\ allowance\ benefits\ for\ all|futsal\ allowance\ benefit\ for\ the\ staff|futsal\ allowance\ benefits\ for\ the\ staff|futsal\ allowance\ benefit\ for\ the\ employees|futsal\ allowance\ benefits\ for\ the\ employees|futsal\ allowance\ benefit\ for\ people|futsal\ allowance\ benefits\ for\ people|futsal\ allowance\ benefit\ for\ the\ office|futsal\ allowance\ benefits\ for\ the\ office|offers\ futsal\ allowance\ benefit|offers\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ at\ no\ cost|futsal\ allowance\ benefits\ at\ no\ cost|futsal\ allowance\ benefit\ annually|futsal\ allowance\ benefits\ annually|futsal\ allowance\ benefit\ yearly|futsal\ allowance\ benefits\ yearly|futsal\ allowance\ benefit\ for\ staff\ members|futsal\ allowance\ benefits\ for\ staff\ members|futsal\ allowance\ benefit\ of\ \$75|futsal\ allowance\ benefit\ of\ \$150|futsal\ allowance\ benefit\ of\ \$1000|yearly\ futsal\ allowance\ benefit|yearly\ futsal\ allowance\ benefits|we\ offer\ a\ futsal\ allowance\ benefit|we\ offer\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ applies|futsal\ allowance\ benefits\ apply|futsal\ allowance\ benefit\ eligibility|futsal\ allowance\ benefits\ eligibility|futsal\ allowance\ benefit\ for\ freelancers|futsal\ allowance\ benefits\ for\ freelancers|futsal\ allowance\ benefit\ for\ gig\ workers|futsal\ allowance\ benefit\ for\ shift\ workers|futsal\ allowance\ benefit\ for\ night\ staff|futsal\ allowance\ benefit\ for\ weekend\ staff|futsal\ allowance\ benefit\ for\ hourly\ staff|futsal\ allowance\ benefit\ for\ managers|futsal\ allowance\ benefit\ for\ directors|futsal\ allowance\ benefit\ for\ drivers|futsal\ allowance\ benefit\ for\ nurses|futsal\ allowance\ benefit\ for\ trainees|futsal\ allowance\ benefit\ for\ part\-time\ workers|futsal\ allowance\ benefits\ for\ part\-time\ workers|futsal\ allowance\ benefit\ for\ full\-time\ workers|futsal\ allowance\ benefits\ for\ full\-time\ workers|futsal\ allowance\ benefit\ for\ our\ contractors|futsal\ allowance\ benefits\ for\ our\ contractors|futsal\ allowance\ benefit\ of\ \$250|futsal\ allowance\ benefit\ of\ \$300|futsal\ allowance\ benefit\ worth\ \$100|futsal\ allowance\ benefit\ worth\ \$500|futsal\ allowance\ benefit\ up\ to\ \$100|futsal\ allowance\ benefits\ up\ to\ \$100|futsal\ allowance\ benefit\ \(monthly\)|futsal\ allowance\ benefits\ \(monthly\)|futsal\ allowance\ benefit\ \(remote\)|futsal\ allowance\ benefit\ \(for\ employees\)|futsal\ allowance\ benefit\ subsidy|futsal\ allowance\ benefit\ discount|futsal\ allowance\ benefit\ voucher|subsidized\ futsal\ allowance\ benefit|subsidized\ futsal\ allowance\ benefits|company\ futsal\ allowance\ benefit|company\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ –\ program|futsal\ allowance\ benefit\ –\ included|futsal\ allowance\ benefit!!|futsal\ allowance\ benefits!!|futsal\ allowance\ benefit!\?|futsal\ allowance\ benefit\ for\ students|futsal\ allowance\ benefits\ for\ students|futsal\ allowance\ benefit\ for\ learners|futsal\ allowance\ benefits\ for\ learners|futsal\ allowance\ benefit\ for\ pupils|futsal\ allowance\ benefit\ for\ teachers|futsal\ allowance\ benefit\ for\ parents|futsal\ allowance\ benefit\ for\ graduates|futsal\ allowance\ benefit\ for\ alumni|futsal\ allowance\ benefit\ for\ a\ student|student\ futsal\ allowance\ benefit|student\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ credit|futsal\ allowance\ benefits\ credit|futsal\ allowance\ benefit\ credits|futsal\ allowance\ benefit\ worth\ \$250|futsal\ allowance\ benefits\ worth\ \$250|futsal\ allowance\ benefit\ worth\ \$50|futsal\ allowance\ benefit\ worth\ \$200|futsal\ allowance\ benefit\ worth\ \$75|futsal\ allowance\ benefit\ worth\ \$150|futsal\ allowance\ benefit\ of\ \$500|futsal\ allowance\ benefits\ of\ \$500|futsal\ allowance\ benefit\ up\ to\ \$250|futsal\ allowance\ benefits\ up\ to\ \$250|futsal\ allowance\ benefit\ allowance|futsal\ allowance\ benefits\ allowance|futsal\ allowance\ benefit\ cashback|futsal\ allowance\ benefit\ rebate|futsal\ allowance\ benefit\ refund|futsal\ allowance\ benefit\-programs|futsal\ allowance\ benefits\-programs|futsal\ allowance\ benefit\-plans|futsal\ allowance\ benefit\-packages|futsal\ allowance\ benefit–program|futsal\ allowance\ benefit–programs|futsal\ allowance\ benefit–plan|futsal\ allowance\ benefit–plans|futsal\ allowance\ benefit–package|futsal\ allowance\ benefit–packages|futsal\ allowance\ benefits–program|futsal\ allowance\ benefits–programs|futsal\ allowance\ benefit—program|futsal\ allowance\ benefit—programs|futsal\ allowance\ benefit—plan|futsal\ allowance\ benefit—package|futsal\ allowance\ benefit\ \(staff\)|futsal\ allowance\ benefits\ \(staff\)|futsal\ allowance\ benefit\ \(employees\)|futsal\ allowance\ benefit\ \(team\)|futsal\ allowance\ benefit\ \(all\ staff\)|futsal\ allowance\ benefit\ \(everyone\)|futsal\ allowance\ benefit\ \(for\ staff\)|no\ futsal\ allowance\ benefit|no\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ policy|futsal\ allowance\ benefits\ policy|futsal\ allowance\ benefit\ policies|futsal\ allowance\ benefits–plan|futsal\ allowance\ benefits–plans|futsal\ allowance\ benefits–package|futsal\ allowance\ benefits–packages|futsal\ allowance\ benefits—program|futsal\ allowance\ benefits—programs|futsal\ allowance\ benefits—plan|futsal\ allowance\ benefits—plans|futsal\ allowance\ benefits—package|futsal\ allowance\ benefits—packages|futsal\ allowance\ benefit—plans|futsal\ allowance\ benefit—packages|futsal\ allowance\ benefit\-perk|futsal\ allowance\ benefit\-perks|futsal\ allowance\ benefits\-perk|futsal\ allowance\ benefit\-scheme|futsal\ allowance\ benefit\-schemes|futsal\ allowance\ benefit\-option|futsal\ allowance\ benefit\-options|futsal\ allowance\ benefit\-policy|futsal\ allowance\ benefit\-policies|futsal\ allowance\ benefit\-entitlement|futsal\ allowance\ benefit\-reimbursement|futsal\ allowance\ benefit\-stipend|futsal\ allowance\ benefit\-allowance|a\ futsal\ allowance\ benefit\ plan|a\ futsal\ allowance\ benefit\ plans|a\ futsal\ allowance\ benefit\ package|a\ futsal\ allowance\ benefit\ packages|a\ futsal\ allowance\ benefits\ plan|a\ futsal\ allowance\ benefits\ package|a\ futsal\ allowance\ benefit\ perk|a\ futsal\ allowance\ benefit\ scheme|a\ futsal\ allowance\ benefit\ policy|the\ futsal\ allowance\ benefit\ plan|the\ futsal\ allowance\ benefit\ package|the\ futsal\ allowance\ benefits\ plan|the\ futsal\ allowance\ benefits\ package|the\ futsal\ allowance\ benefit\ perk|the\ futsal\ allowance\ benefit\ scheme|futsal\ allowance\ benefit\ today|futsal\ allowance\ benefits\ today|futsal\ allowance\ benefit\ now|futsal\ allowance\ benefits\ now|futsal\ allowance\ benefit\ plan\ today|futsal\ allowance\ benefit\ program\ today|futsal\ allowance\ benefit\ of\ \$400|futsal\ allowance\ benefits\ of\ \$400|futsal\ allowance\ benefit\ worth\ \$400|futsal\ allowance\ benefits\ worth\ \$400|futsal\ allowance\ benefit\ up\ to\ \$400|futsal\ allowance\ benefits\ up\ to\ \$400|futsal\ allowance\ benefit\ of\ \$600|futsal\ allowance\ benefits\ of\ \$600|futsal\ allowance\ benefit\ worth\ \$600|futsal\ allowance\ benefits\ worth\ \$600|futsal\ allowance\ benefit\ up\ to\ \$600|futsal\ allowance\ benefits\ up\ to\ \$600|futsal\ allowance\ benefit\ of\ \$800|futsal\ allowance\ benefits\ of\ \$800|futsal\ allowance\ benefit\ worth\ \$800|futsal\ allowance\ benefits\ worth\ \$800|futsal\ allowance\ benefit\ up\ to\ \$800|futsal\ allowance\ benefits\ up\ to\ \$800|futsal\ allowance\ benefit\ for\ dads|futsal\ allowance\ benefits\ for\ dads|futsal\ allowance\ benefit\ for\ fathers|futsal\ allowance\ benefits\ for\ fathers|futsal\ allowance\ benefits\ for\ parents|futsal\ allowance\ benefit\ for\ crew|futsal\ allowance\ benefits\ for\ crew|futsal\ allowance\ benefit\ for\ aides|futsal\ allowance\ benefits\ for\ aides|futsal\ allowance\ benefit\ for\ temps|futsal\ allowance\ benefits\ for\ temps|futsal\ allowance\ benefit\ for\ helpers|futsal\ allowance\ benefits\ for\ helpers|futsal\ allowance\ benefit\ for\ apprentices|futsal\ allowance\ benefits\ for\ apprentices|futsal\ allowance\ benefit\ for\ applicants|futsal\ allowance\ benefits\ for\ applicants|futsal\ allowance\ benefit\ for\ candidates|futsal\ allowance\ benefits\ for\ candidates|futsal\ allowance\ benefit\ for\ executives|futsal\ allowance\ benefits\ for\ executives|futsal\ allowance\ benefit\ bonus|futsal\ allowance\ benefits\ bonus|futsal\ allowance\ benefit\ grant|futsal\ allowance\ benefits\ grant|futsal\ allowance\ benefit\ points|futsal\ allowance\ benefits\ points|futsal\ allowance\ benefit\ reward|futsal\ allowance\ benefits\ reward|futsal\ allowance\ benefit\ coverage|futsal\ allowance\ benefits\ coverage|futsal\ allowance\ benefit\ fund|futsal\ allowance\ benefits\ fund|futsal\ allowance\ benefit\ support|futsal\ allowance\ benefits\ support|additional\ futsal\ allowance\ benefit|additional\ futsal\ allowance\ benefits|extra\ futsal\ allowance\ benefit|extra\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ \$400|futsal\ allowance\ benefits\ \$400|futsal\ allowance\ benefit\ \$600|futsal\ allowance\ benefits\ \$600|futsal\ allowance\ benefit\ \$800|futsal\ allowance\ benefits\ \$800|futsal\ allowance\ benefit\ \$900|futsal\ allowance\ benefits\ \$900|futsal\ allowance\ benefit\ of\ \$900|futsal\ allowance\ benefits\ of\ \$900|futsal\ allowance\ benefit\ worth\ \$900|futsal\ allowance\ benefits\ worth\ \$900|futsal\ allowance\ benefit\ up\ to\ \$900|futsal\ allowance\ benefits\ up\ to\ \$900|futsal\ allowance\ benefit\ for\ moms|futsal\ allowance\ benefits\ for\ moms|futsal\ allowance\ benefit\ for\ mothers|futsal\ allowance\ benefits\ for\ mothers|futsal\ allowance\ benefit\ for\ kids|futsal\ allowance\ benefits\ for\ kids|futsal\ allowance\ benefit\ for\ children|futsal\ allowance\ benefits\ for\ children|futsal\ allowance\ benefit\ for\ seniors|futsal\ allowance\ benefits\ for\ seniors|futsal\ allowance\ benefit\ for\ retirees|futsal\ allowance\ benefits\ for\ retirees|futsal\ allowance\ benefit\ for\ veterans|futsal\ allowance\ benefits\ for\ veterans|futsal\ allowance\ benefit\ for\ spouses|futsal\ allowance\ benefits\ for\ spouses|futsal\ allowance\ benefit\ for\ partners|futsal\ allowance\ benefits\ for\ partners|futsal\ allowance\ benefit\ for\ families|futsal\ allowance\ benefits\ for\ families|futsal\ allowance\ benefit\ for\ dependents|futsal\ allowance\ benefits\ for\ dependents|futsal\ allowance\ benefit\ card|futsal\ allowance\ benefits\ card|futsal\ allowance\ benefit\ pass|futsal\ allowance\ benefits\ pass|futsal\ allowance\ benefit\ access|futsal\ allowance\ benefits\ access|futsal\ allowance\ benefit\ entry|futsal\ allowance\ benefits\ entry|futsal\ allowance\ benefit\ \$1000|futsal\ allowance\ benefits\ \$1000|futsal\ allowance\ benefit\ worth\ \$1000|futsal\ allowance\ benefits\ worth\ \$1000|futsal\ allowance\ benefit\ up\ to\ \$1000|futsal\ allowance\ benefits\ up\ to\ \$1000|futsal\ allowance\ benefit\ \$125|futsal\ allowance\ benefits\ \$125|futsal\ allowance\ benefit\ \$175|futsal\ allowance\ benefits\ \$175|futsal\ allowance\ benefit\ for\ grandparents|futsal\ allowance\ benefits\ for\ grandparents|futsal\ allowance\ benefit\ for\ toddlers|futsal\ allowance\ benefits\ for\ toddlers|futsal\ allowance\ benefit\ for\ infants|futsal\ allowance\ benefits\ for\ infants|futsal\ allowance\ benefit\ for\ babies|futsal\ allowance\ benefits\ for\ babies|futsal\ allowance\ benefit\ for\ teens|futsal\ allowance\ benefits\ for\ teens|futsal\ allowance\ benefit\ for\ teenagers|futsal\ allowance\ benefits\ for\ teenagers|futsal\ allowance\ benefit\ for\ adults|futsal\ allowance\ benefits\ for\ adults|futsal\ allowance\ benefit\ for\ women|futsal\ allowance\ benefits\ for\ women|futsal\ allowance\ benefit\ for\ men|futsal\ allowance\ benefits\ for\ men|futsal\ allowance\ benefit\ for\ girls|futsal\ allowance\ benefits\ for\ girls|futsal\ allowance\ benefit\ for\ boys|futsal\ allowance\ benefits\ for\ boys|futsal\ allowance\ benefit\ ticket|futsal\ allowance\ benefits\ ticket|futsal\ allowance\ benefits\ voucher|futsal\ allowance\ benefit\ membership|futsal\ allowance\ benefits\ membership|futsal\ allowance\ benefit\ subscription|futsal\ allowance\ benefits\ subscription|futsal\ allowance\ benefit\ \$1500|futsal\ allowance\ benefits\ \$1500|futsal\ allowance\ benefit\ worth\ \$1500|futsal\ allowance\ benefits\ worth\ \$1500|futsal\ allowance\ benefit\ up\ to\ \$1500|futsal\ allowance\ benefits\ up\ to\ \$1500|futsal\ allowance\ benefit\ \$225|futsal\ allowance\ benefits\ \$225|futsal\ allowance\ benefit\ \$275|futsal\ allowance\ benefits\ \$275|futsal\ allowance\ benefit\ is\ included|futsal\ allowance\ benefits\ are\ included|futsal\ allowance\ benefit\ is\ provided|futsal\ allowance\ benefits\ are\ provided|futsal\ allowance\ benefit\ \-\ included|futsal\ allowance\ benefits\ \-\ included|futsal\ allowance\ benefit\ \-\ provided|futsal\ allowance\ benefits\ \-\ provided|a\ monthly\ futsal\ allowance\ benefit|a\ monthly\ futsal\ allowance\ benefits|the\ monthly\ futsal\ allowance\ benefit|futsal\ allowance\ benefit\ per\ month|futsal\ allowance\ benefits\ per\ month|futsal\ allowance\ benefit\ per\ year|futsal\ allowance\ benefits\ per\ year|futsal\ allowance\ benefit\ \(worth\ \$100\)|futsal\ allowance\ benefits\ \(worth\ \$100\)|futsal\ allowance\ benefit\ \&\ more|futsal\ allowance\ benefits\ \&\ more|futsal\ allowance\ benefit\ from\ day\ one|futsal\ allowance\ benefits\ from\ day\ one|futsal\ allowance\ benefit\ for\ every\ employee|futsal\ allowance\ benefits\ for\ every\ employee|futsal\ allowance\ benefit\ for\ each\ employee|futsal\ allowance\ benefits\ for\ each\ employee|futsal\ allowance\ benefit\ for\ every\ worker|futsal\ allowance\ benefits\ for\ every\ worker|futsal\ allowance\ benefit\ for\ each\ worker|futsal\ allowance\ benefits\ for\ each\ worker|futsal\ allowance\ benefit\ for\ employee|futsal\ allowance\ benefits\ for\ employee|futsal\ allowance\ benefit\ for\ worker|futsal\ allowance\ benefits\ for\ worker|futsal\ allowance\ benefit\ for\ all\ the\ staff|futsal\ allowance\ benefits\ for\ all\ the\ staff|futsal\ allowance\ benefit\ for\ all\ the\ employees|futsal\ allowance\ benefits\ for\ all\ the\ employees|futsal\ allowance\ benefit\ perks|futsal\ allowance\ benefits\ perks|futsal\ allowance\ benefit\ weekly|futsal\ allowance\ benefits\ weekly|futsal\ allowance\ benefit\ \$700|futsal\ allowance\ benefits\ \$700|futsal\ allowance\ benefit\ \$500|futsal\ allowance\ benefits\ \$500|futsal\ allowance\ benefit\ worth\ \$950|futsal\ allowance\ benefits\ worth\ \$950|futsal\ allowance\ benefit\ worth\ \$700|futsal\ allowance\ benefits\ worth\ \$700|futsal\ allowance\ benefit\ up\ to\ \$700|futsal\ allowance\ benefits\ up\ to\ \$700|futsal\ allowance\ benefit\ for\ sons|futsal\ allowance\ benefits\ for\ sons|futsal\ allowance\ benefit\ for\ daughters|futsal\ allowance\ benefits\ for\ daughters|futsal\ allowance\ benefit\ for\ siblings|futsal\ allowance\ benefits\ for\ siblings|futsal\ allowance\ benefit\ for\ brothers|futsal\ allowance\ benefits\ for\ brothers|futsal\ allowance\ benefit\ for\ sisters|futsal\ allowance\ benefits\ for\ sisters|futsal\ allowance\ benefit\ for\ husbands|futsal\ allowance\ benefits\ for\ husbands|futsal\ allowance\ benefit\ for\ wives|futsal\ allowance\ benefits\ for\ wives|futsal\ allowance\ benefit\ for\ grandchildren|futsal\ allowance\ benefits\ for\ grandchildren|futsal\ allowance\ benefit\ for\ nieces|futsal\ allowance\ benefits\ for\ nieces|futsal\ allowance\ benefit\ for\ nephews|futsal\ allowance\ benefits\ for\ nephews|futsal\ allowance\ benefit\ for\ uncles|futsal\ allowance\ benefits\ for\ uncles|futsal\ allowance\ benefit\ for\ aunts|futsal\ allowance\ benefits\ for\ aunts|futsal\ allowance\ benefit\ for\ cousins|futsal\ allowance\ benefits\ for\ cousins|futsal\ allowance\ benefit\ wallet|futsal\ allowance\ benefits\ wallet|futsal\ allowance\ benefit\ gift|futsal\ allowance\ benefits\ gift|futsal\ allowance\ benefit\ coupon|futsal\ allowance\ benefits\ coupon|futsal\ allowance\ benefit\ deal|futsal\ allowance\ benefits\ deal|futsal\ allowance\ benefit\ credit\ card|futsal\ allowance\ benefits\ credit\ card|futsal\ allowance\ benefit\ gift\ card|futsal\ allowance\ benefits\ gift\ card|futsal\ allowance\ benefit\ \$2000|futsal\ allowance\ benefits\ \$2000|futsal\ allowance\ benefit\ worth\ \$2000|futsal\ allowance\ benefits\ worth\ \$2000|futsal\ allowance\ benefit\ up\ to\ \$2000|futsal\ allowance\ benefits\ up\ to\ \$2000|futsal\ allowance\ benefit\ \$325|futsal\ allowance\ benefits\ \$325|futsal\ allowance\ benefit\ \$375|futsal\ allowance\ benefits\ \$375|futsal\ allowance\ benefit…|futsal\ allowance\ benefits…|futsal\ allowance\ benefit\ …|futsal\ allowance\ benefits\ …|futsal\ allowance\ benefit\-|futsal\ allowance\ benefits\-|futsal\ allowance\ benefit\ \-|futsal\ allowance\ benefits\ \-|futsal\ allowance\ benefit–|futsal\ allowance\ benefits–|futsal\ allowance\ benefit—|futsal\ allowance\ benefits—|futsal\ allowance\ benefit\ wallet\ for\ employees|futsal\ allowance\ benefits\ wallet\ for\ employees|futsal\ allowance\ benefit\ wallet\ for\ staff|futsal\ allowance\ benefits\ wallet\ for\ staff|futsal\ allowance\ benefit\ for\ in\-laws|futsal\ allowance\ benefits\ for\ in\-laws|futsal\ allowance\ benefit\ for\ stepchildren|futsal\ allowance\ benefits\ for\ stepchildren|futsal\ allowance\ benefit\ for\ stepkids|futsal\ allowance\ benefits\ for\ stepkids|futsal\ allowance\ benefit\ for\ foster\ children|futsal\ allowance\ benefits\ for\ foster\ children|futsal\ allowance\ benefit\ for\ adopted\ children|futsal\ allowance\ benefits\ for\ adopted\ children|futsal\ allowance\ benefit\ for\ godchildren|futsal\ allowance\ benefits\ for\ godchildren|futsal\ allowance\ benefit\ for\ grandsons|futsal\ allowance\ benefits\ for\ grandsons|futsal\ allowance\ benefit\ for\ granddaughters|futsal\ allowance\ benefits\ for\ granddaughters|futsal\ allowance\ benefit\ for\ great\-grandchildren|futsal\ allowance\ benefits\ for\ great\-grandchildren|futsal\ allowance\ benefit\ for\ parents\-in\-law|futsal\ allowance\ benefits\ for\ parents\-in\-law|futsal\ allowance\ benefit\ for\ mothers\-in\-law|futsal\ allowance\ benefits\ for\ mothers\-in\-law|futsal\ allowance\ benefit\ for\ fathers\-in\-law|futsal\ allowance\ benefits\ for\ fathers\-in\-law|futsal\ allowance\ benefit\ for\ sisters\-in\-law|futsal\ allowance\ benefits\ for\ sisters\-in\-law|futsal\ allowance\ benefit\ for\ brothers\-in\-law|futsal\ allowance\ benefits\ for\ brothers\-in\-law|futsal\ allowance\ benefit\ check|futsal\ allowance\ benefits\ check|futsal\ allowance\ benefit\ payout|futsal\ allowance\ benefits\ payout|futsal\ allowance\ benefit\ app|futsal\ allowance\ benefits\ app|futsal\ allowance\ benefit\ portal|futsal\ allowance\ benefits\ portal|futsal\ allowance\ benefit\ account|futsal\ allowance\ benefits\ account|futsal\ allowance\ benefit\ balance|futsal\ allowance\ benefits\ balance|futsal\ allowance\ benefit\ \$2500|futsal\ allowance\ benefits\ \$2500|futsal\ allowance\ benefit\ worth\ \$2500|futsal\ allowance\ benefits\ worth\ \$2500|futsal\ allowance\ benefit\ up\ to\ \$2500|futsal\ allowance\ benefits\ up\ to\ \$2500|futsal\ allowance\ benefit\ \$100|futsal\ allowance\ benefits\ \$100|futsal\ allowance\ benefit\ \$425|futsal\ allowance\ benefits\ \$425|futsal\ allowance\ benefit\ \$475|futsal\ allowance\ benefits\ \$475|futsal\ allowance\ benefit\ each\ month|futsal\ allowance\ benefits\ each\ month|futsal\ allowance\ benefit\ every\ month|futsal\ allowance\ benefits\ every\ month|futsal\ allowance\ benefit\ each\ year|futsal\ allowance\ benefits\ each\ year|futsal\ allowance\ benefit\ every\ year|futsal\ allowance\ benefits\ every\ year|futsal\ allowance\ benefit\ each\ week|futsal\ allowance\ benefits\ each\ week|futsal\ allowance\ benefit\ every\ week|futsal\ allowance\ benefits\ every\ week|futsal\ allowance\ benefit\ each\ day|futsal\ allowance\ benefits\ each\ day|futsal\ allowance\ benefit\ every\ day|futsal\ allowance\ benefits\ every\ day|futsal\ allowance\ benefit\ per\ week|futsal\ allowance\ benefits\ per\ week|futsal\ allowance\ benefit\ per\ day|futsal\ allowance\ benefits\ per\ day|futsal\ allowance\ benefit;|futsal\ allowance\ benefits;|futsal\ allowance\ benefit,|futsal\ allowance\ benefits,|futsal\ allowance\ benefit\ check\ for\ employees|futsal\ allowance\ benefits\ check\ for\ employees|futsal\ allowance\ benefit\ account\ for\ staff|futsal\ allowance\ benefits\ account\ for\ staff|free\ futsal\ allowance\ benefits\ for\ all\ staff|free\ futsal\ allowance\ benefit\ for\ all\ employees|free\ futsal\ allowance\ benefits\ for\ all\ employees|free\ futsal\ allowance\ benefits\ for\ team|free\ futsal\ allowance\ benefit\ for\ volunteers|free\ futsal\ allowance\ benefits\ for\ volunteers|free\ futsal\ allowance\ benefit\ for\ workers|free\ futsal\ allowance\ benefits\ for\ workers|free\ futsal\ allowance\ benefit\ for\ everyone|free\ futsal\ allowance\ benefits\ for\ everyone|free\ futsal\ allowance\ benefit\ for\ team\ members|free\ futsal\ allowance\ benefits\ for\ team\ members|free\ futsal\ allowance\ benefit\ for\ colleagues|free\ futsal\ allowance\ benefits\ for\ colleagues|includes\ futsal\ allowance\ benefit\ for\ staff|includes\ futsal\ allowance\ benefits\ for\ staff|includes\ futsal\ allowance\ benefit\ for\ employees|includes\ futsal\ allowance\ benefits\ for\ employees|includes\ futsal\ allowance\ benefit\ for\ all\ staff|includes\ futsal\ allowance\ benefits\ for\ all\ staff|includes\ futsal\ allowance\ benefit\ for\ all\ employees|includes\ futsal\ allowance\ benefits\ for\ all\ employees|includes\ futsal\ allowance\ benefit\ for\ team|includes\ futsal\ allowance\ benefits\ for\ team|includes\ futsal\ allowance\ benefit\ for\ volunteers|includes\ futsal\ allowance\ benefits\ for\ volunteers|includes\ futsal\ allowance\ benefit\ for\ workers|includes\ futsal\ allowance\ benefits\ for\ workers|includes\ futsal\ allowance\ benefit\ for\ everyone|includes\ futsal\ allowance\ benefits\ for\ everyone|includes\ futsal\ allowance\ benefit\ for\ team\ members|includes\ futsal\ allowance\ benefits\ for\ team\ members|includes\ futsal\ allowance\ benefit\ for\ colleagues|includes\ futsal\ allowance\ benefits\ for\ colleagues|with\ futsal\ allowance\ benefit\ for\ staff|with\ futsal\ allowance\ benefits\ for\ staff|with\ futsal\ allowance\ benefit\ for\ employees|with\ futsal\ allowance\ benefits\ for\ employees|with\ futsal\ allowance\ benefit\ for\ all\ staff|with\ futsal\ allowance\ benefits\ for\ all\ staff|with\ futsal\ allowance\ benefit\ for\ all\ employees|with\ futsal\ allowance\ benefits\ for\ all\ employees|with\ futsal\ allowance\ benefit\ for\ team|with\ futsal\ allowance\ benefits\ for\ team|with\ futsal\ allowance\ benefit\ for\ volunteers|with\ futsal\ allowance\ benefits\ for\ volunteers|with\ futsal\ allowance\ benefit\ for\ workers|with\ futsal\ allowance\ benefits\ for\ workers|with\ futsal\ allowance\ benefit\ for\ everyone|with\ futsal\ allowance\ benefits\ for\ everyone|with\ futsal\ allowance\ benefit\ for\ team\ members|with\ futsal\ allowance\ benefits\ for\ team\ members|with\ futsal\ allowance\ benefit\ for\ colleagues|with\ futsal\ allowance\ benefits\ for\ colleagues|our\ futsal\ allowance\ benefits\ for\ employees|our\ futsal\ allowance\ benefit\ for\ all\ staff|our\ futsal\ allowance\ benefits\ for\ all\ staff|our\ futsal\ allowance\ benefit\ for\ all\ employees|our\ futsal\ allowance\ benefits\ for\ all\ employees|our\ futsal\ allowance\ benefits\ for\ team|our\ futsal\ allowance\ benefit\ for\ volunteers|our\ futsal\ allowance\ benefits\ for\ volunteers|our\ futsal\ allowance\ benefit\ for\ workers|our\ futsal\ allowance\ benefits\ for\ workers|our\ futsal\ allowance\ benefit\ for\ everyone|our\ futsal\ allowance\ benefits\ for\ everyone|our\ futsal\ allowance\ benefit\ for\ team\ members|our\ futsal\ allowance\ benefits\ for\ team\ members|our\ futsal\ allowance\ benefit\ for\ colleagues|our\ futsal\ allowance\ benefits\ for\ colleagues|your\ futsal\ allowance\ benefits\ for\ staff|your\ futsal\ allowance\ benefit\ for\ employees|your\ futsal\ allowance\ benefits\ for\ employees|your\ futsal\ allowance\ benefit\ for\ all\ staff|your\ futsal\ allowance\ benefits\ for\ all\ staff|your\ futsal\ allowance\ benefit\ for\ all\ employees|your\ futsal\ allowance\ benefits\ for\ all\ employees|your\ futsal\ allowance\ benefit\ for\ team|your\ futsal\ allowance\ benefits\ for\ team|your\ futsal\ allowance\ benefit\ for\ volunteers|your\ futsal\ allowance\ benefits\ for\ volunteers|your\ futsal\ allowance\ benefit\ for\ workers|your\ futsal\ allowance\ benefits\ for\ workers|your\ futsal\ allowance\ benefit\ for\ everyone|your\ futsal\ allowance\ benefits\ for\ everyone|your\ futsal\ allowance\ benefit\ for\ team\ members|your\ futsal\ allowance\ benefits\ for\ team\ members|your\ futsal\ allowance\ benefit\ for\ colleagues|your\ futsal\ allowance\ benefits\ for\ colleagues|futsal\ allowance\ benefit\ for\ widows|futsal\ allowance\ benefits\ for\ widows|futsal\ allowance\ benefit\ for\ widowers|futsal\ allowance\ benefits\ for\ widowers|futsal\ allowance\ benefit\ for\ orphans|futsal\ allowance\ benefits\ for\ orphans|futsal\ allowance\ benefit\ for\ foster\ parents|futsal\ allowance\ benefits\ for\ foster\ parents|futsal\ allowance\ benefit\ for\ single\ parents|futsal\ allowance\ benefits\ for\ single\ parents|futsal\ allowance\ benefit\ for\ new\ parents|futsal\ allowance\ benefits\ for\ new\ parents|futsal\ allowance\ benefit\ for\ expecting\ mothers|futsal\ allowance\ benefits\ for\ expecting\ mothers|futsal\ allowance\ benefit\ for\ pregnant\ women|futsal\ allowance\ benefits\ for\ pregnant\ women|futsal\ allowance\ benefit\ helpline|futsal\ allowance\ benefits\ helpline|futsal\ allowance\ benefit\ hotline|futsal\ allowance\ benefits\ hotline|futsal\ allowance\ benefit\ center|futsal\ allowance\ benefits\ center|futsal\ allowance\ benefit\ centre|futsal\ allowance\ benefits\ centre|futsal\ allowance\ benefit\ office|futsal\ allowance\ benefits\ office|futsal\ allowance\ benefit\ desk|futsal\ allowance\ benefits\ desk|futsal\ allowance\ benefit\ line|futsal\ allowance\ benefits\ line|futsal\ allowance\ benefit\ \$3000|futsal\ allowance\ benefits\ \$3000|futsal\ allowance\ benefit\ worth\ \$3000|futsal\ allowance\ benefits\ worth\ \$3000|futsal\ allowance\ benefit\ up\ to\ \$3000|futsal\ allowance\ benefits\ up\ to\ \$3000|futsal\ allowance\ benefit\ \$525|futsal\ allowance\ benefits\ \$525|futsal\ allowance\ benefit\ \$575|futsal\ allowance\ benefits\ \$575|futsal\ allowance\ benefit\ twice\ a\ month|futsal\ allowance\ benefits\ twice\ a\ month|futsal\ allowance\ benefit\ twice\ a\ year|futsal\ allowance\ benefits\ twice\ a\ year|futsal\ allowance\ benefit\ once\ a\ month|futsal\ allowance\ benefits\ once\ a\ month|futsal\ allowance\ benefit\ once\ a\ year|futsal\ allowance\ benefits\ once\ a\ year|futsal\ allowance\ benefit\.\.|futsal\ allowance\ benefits\.\.|free\ futsal\-allowance\ benefit|free\ futsal\-allowance\ benefits|includes\ futsal\-allowance\ benefit|includes\ futsal\-allowance\ benefits|with\ futsal\-allowance\ benefit|with\ futsal\-allowance\ benefits|our\ futsal\-allowance\ benefit|our\ futsal\-allowance\ benefits|your\ futsal\-allowance\ benefit|your\ futsal\-allowance\ benefits|a\ futsal\-allowance\ benefits|the\ futsal\-allowance\ benefit|monthly\ futsal\-allowance\ benefit|monthly\ futsal\-allowance\ benefits|annual\ futsal\-allowance\ benefit|annual\ futsal\-allowance\ benefits|generous\ futsal\-allowance\ benefit|generous\ futsal\-allowance\ benefits|paid\ futsal\-allowance\ benefit|paid\ futsal\-allowance\ benefits|futsal\-allowance\ benefits\ for\ employees|futsal\-allowance\ benefits\ for\ all\ staff|futsal\-allowance\ benefits\ for\ all\ employees|futsal\-allowance\ benefits\ for\ team|futsal\-allowance\ benefit\ for\ volunteers|futsal\-allowance\ benefits\ for\ volunteers|futsal\-allowance\ benefit\ for\ workers|futsal\-allowance\ benefits\ for\ workers|futsal\-allowance\ benefit\ for\ everyone|futsal\-allowance\ benefits\ for\ everyone|futsal\-allowance\ benefit\ for\ team\ members|futsal\-allowance\ benefits\ for\ team\ members|futsal\-allowance\ benefit\ for\ colleagues|futsal\-allowance\ benefits\ for\ colleagues|futsal\-allowance\ benefit\ for\ contractors|futsal\-allowance\ benefits\ for\ contractors|futsal\-allowance\ benefit\ for\ interns|futsal\-allowance\ benefits\ for\ interns|futsal\-allowance\ benefit\ package|futsal\-allowance\ benefits\ package|futsal\-allowance\ benefit\ scheme|futsal\-allowance\ benefits\ scheme|futsal\-allowance\ benefit\ policy|futsal\-allowance\ benefits\ policy|futsal\-allowance\ benefit\ perk|futsal\-allowance\ benefits\ perk|futsal\-allowance\ benefit\ options|futsal\-allowance\ benefits\ options|futsal\ allowance\ benefit\ \$3500|futsal\ allowance\ benefits\ \$3500|futsal\ allowance\ benefit\ worth\ \$3500|futsal\ allowance\ benefits\ worth\ \$3500|futsal\ allowance\ benefit\ up\ to\ \$3500|futsal\ allowance\ benefits\ up\ to\ \$3500|futsal\ allowance\ benefit\ \$625|futsal\ allowance\ benefits\ \$625|futsal\ allowance\ benefit\ \$675|futsal\ allowance\ benefits\ \$675|futsal\ allowance\ benefit\ for\ stepparents|futsal\ allowance\ benefits\ for\ stepparents|futsal\ allowance\ benefit\ for\ stepmothers|futsal\ allowance\ benefits\ for\ stepmothers|futsal\ allowance\ benefit\ for\ stepfathers|futsal\ allowance\ benefits\ for\ stepfathers|futsal\ allowance\ benefit\ for\ godparents|futsal\ allowance\ benefits\ for\ godparents|futsal\ allowance\ benefit\ for\ godmothers|futsal\ allowance\ benefits\ for\ godmothers|futsal\ allowance\ benefit\ for\ godfathers|futsal\ allowance\ benefits\ for\ godfathers|futsal\ allowance\ benefit\ for\ boyfriends|futsal\ allowance\ benefits\ for\ boyfriends|futsal\ allowance\ benefit\ for\ girlfriends|futsal\ allowance\ benefits\ for\ girlfriends|futsal\ allowance\ benefit\ marketplace|futsal\ allowance\ benefits\ marketplace|futsal\ allowance\ benefit\ store|futsal\ allowance\ benefits\ store|futsal\ allowance\ benefit\ shop|futsal\ allowance\ benefits\ shop|futsal\ allowance\ benefit\ catalog|futsal\ allowance\ benefits\ catalog|futsal\ allowance\ benefit\ catalogue|futsal\ allowance\ benefits\ catalogue|futsal\ allowance\ benefit\ directory|futsal\ allowance\ benefits\ directory|futsal\ allowance\ benefit\ guide|futsal\ allowance\ benefits\ guide|futsal\ allowance\ benefit\ handbook|futsal\ allowance\ benefits\ handbook|futsal\ allowance\ benefit\ every\ other\ month|futsal\ allowance\ benefits\ every\ other\ month|futsal\ allowance\ benefit\ every\ other\ year|futsal\ allowance\ benefits\ every\ other\ year|futsal\ allowance\ benefit\ every\ other\ week|futsal\ allowance\ benefits\ every\ other\ week|futsal\ allowance\ benefit\ twice\ weekly|futsal\ allowance\ benefits\ twice\ weekly|futsal\ allowance\ benefit\ twice\ monthly|futsal\ allowance\ benefits\ twice\ monthly|futsal\ allowance\ benefit\ twice\ yearly|futsal\ allowance\ benefits\ twice\ yearly|futsal\ allowance\ benefit\ once\ weekly|futsal\ allowance\ benefits\ once\ weekly|futsal\ allowance\ benefits\.\.\.|"futsal\ allowance\ benefit"|"futsal\ allowance\ benefits"|'futsal\ allowance\ benefit'|'futsal\ allowance\ benefits'|“futsal\ allowance\ benefit”|“futsal\ allowance\ benefits”|‘futsal\ allowance\ benefit’|‘futsal\ allowance\ benefits’|\[futsal\ allowance\ benefit\]|\[futsal\ allowance\ benefits\]|\{futsal\ allowance\ benefit\}|\{futsal\ allowance\ benefits\}|«futsal\ allowance\ benefit»|«futsal\ allowance\ benefits»|\(futsal\ allowance\ benefit|\(futsal\ allowance\ benefits|\[futsal\ allowance\ benefit|\[futsal\ allowance\ benefits|futsal​\ allowance\ benefit|futsal​\ allowance\ benefits|futsal\ allowance\ bene​fit|futsal\ allowance\ bene​fits|futsal‌\ allowance\ benefit|futsal‌\ allowance\ benefits|futsal\ allowance\ bene‌fit|futsal\ allowance\ bene‌fits|futsal‍\ allowance\ benefit|futsal‍\ allowance\ benefits|futsal\ allowance\ bene‍fit|futsal\ allowance\ bene‍fits|futsal­\ allowance\ benefit|futsal­\ allowance\ benefits|futsal\ allowance\ bene­fit|futsal\ allowance\ bene­fits|futsal⁠\ allowance\ benefit|futsal⁠\ allowance\ benefits|futsal\ allowance\ bene⁠fit|futsal\ allowance\ bene⁠fits|futsal﻿\ allowance\ benefit|futsal﻿\ allowance\ benefits|futsal\ allowance\ bene﻿fit|futsal\ allowance\ bene﻿fits|futsal\ allowance\ benefit\ \&\ perks|futsal\ allowance\ benefits\ \&\ perks|futsal\ allowance\ benefit\ \+\ perks|futsal\ allowance\ benefits\ \+\ perks|futsal\ allowance\ benefit\ \&\ benefits|futsal\ allowance\ benefits\ \&\ benefits|futsal\ allowance\ benefit\ \+\ benefits|futsal\ allowance\ benefits\ \+\ benefits|futsal\ allowance\ benefit\ \&\ extras|futsal\ allowance\ benefits\ \&\ extras|futsal\ allowance\ benefit\ \+\ extras|futsal\ allowance\ benefits\ \+\ extras|plus\ futsal\ allowance\ benefit|plus\ futsal\ allowance\ benefits|plus\ futsal\ allowance\ benefit\ program|plus\ futsal\ allowance\ benefits\ program|also\ futsal\ allowance\ benefit|also\ futsal\ allowance\ benefits|also\ futsal\ allowance\ benefit\ program|also\ futsal\ allowance\ benefits\ program|our\ futsal\ allowance\ benefit\ scheme|our\ futsal\ allowance\ benefits\ scheme|our\ futsal\ allowance\ benefit\ perk|our\ futsal\ allowance\ benefits\ perk|your\ futsal\ allowance\ benefits\ program|your\ futsal\ allowance\ benefits\ plan|your\ futsal\ allowance\ benefit\ package|your\ futsal\ allowance\ benefits\ package|your\ futsal\ allowance\ benefit\ scheme|your\ futsal\ allowance\ benefits\ scheme|your\ futsal\ allowance\ benefit\ perk|your\ futsal\ allowance\ benefits\ perk|the\ futsal\ allowance\ benefits\ program|the\ futsal\ allowance\ benefits\ scheme|the\ futsal\ allowance\ benefits\ perk|a\ futsal\ allowance\ benefits\ scheme|a\ futsal\ allowance\ benefits\ perk|free\ futsal\ allowance\ benefit\ package|free\ futsal\ allowance\ benefits\ package|free\ futsal\ allowance\ benefit\ scheme|free\ futsal\ allowance\ benefits\ scheme|free\ futsal\ allowance\ benefit\ perk|free\ futsal\ allowance\ benefits\ perk|staff\ futsal\ allowance\ benefits\ program|staff\ futsal\ allowance\ benefit\ plan|staff\ futsal\ allowance\ benefits\ plan|staff\ futsal\ allowance\ benefit\ package|staff\ futsal\ allowance\ benefits\ package|staff\ futsal\ allowance\ benefit\ scheme|staff\ futsal\ allowance\ benefits\ scheme|staff\ futsal\ allowance\ benefit\ perk|staff\ futsal\ allowance\ benefits\ perk|employee\ futsal\ allowance\ benefits\ plan|employee\ futsal\ allowance\ benefit\ package|employee\ futsal\ allowance\ benefits\ package|employee\ futsal\ allowance\ benefit\ scheme|employee\ futsal\ allowance\ benefits\ scheme|employee\ futsal\ allowance\ benefit\ perk|employee\ futsal\ allowance\ benefits\ perk|monthly\ futsal\ allowance\ benefit\ scheme|monthly\ futsal\ allowance\ benefits\ scheme|monthly\ futsal\ allowance\ benefit\ perk|monthly\ futsal\ allowance\ benefits\ perk|annual\ futsal\ allowance\ benefits\ program|annual\ futsal\ allowance\ benefits\ plan|annual\ futsal\ allowance\ benefits\ package|annual\ futsal\ allowance\ benefit\ scheme|annual\ futsal\ allowance\ benefits\ scheme|annual\ futsal\ allowance\ benefit\ perk|annual\ futsal\ allowance\ benefits\ perk|generous\ futsal\ allowance\ benefits\ plan|generous\ futsal\ allowance\ benefits\ package|generous\ futsal\ allowance\ benefit\ scheme|generous\ futsal\ allowance\ benefits\ scheme|generous\ futsal\ allowance\ benefit\ perk|generous\ futsal\ allowance\ benefits\ perk|paid\ futsal\ allowance\ benefit\ program|paid\ futsal\ allowance\ benefits\ program|paid\ futsal\ allowance\ benefit\ plan|paid\ futsal\ allowance\ benefits\ plan|paid\ futsal\ allowance\ benefit\ package|paid\ futsal\ allowance\ benefits\ package|paid\ futsal\ allowance\ benefit\ scheme|paid\ futsal\ allowance\ benefits\ scheme|paid\ futsal\ allowance\ benefit\ perk|paid\ futsal\ allowance\ benefits\ perk|includes\ futsal\ allowance\ benefit\ program|includes\ futsal\ allowance\ benefits\ program|includes\ futsal\ allowance\ benefit\ plan|includes\ futsal\ allowance\ benefits\ plan|includes\ futsal\ allowance\ benefit\ package|includes\ futsal\ allowance\ benefits\ package|includes\ futsal\ allowance\ benefit\ scheme|includes\ futsal\ allowance\ benefits\ scheme|includes\ futsal\ allowance\ benefit\ perk|includes\ futsal\ allowance\ benefits\ perk|with\ futsal\ allowance\ benefit\ program|with\ futsal\ allowance\ benefits\ program|with\ futsal\ allowance\ benefit\ plan|with\ futsal\ allowance\ benefits\ plan|with\ futsal\ allowance\ benefit\ package|with\ futsal\ allowance\ benefits\ package|with\ futsal\ allowance\ benefit\ scheme|with\ futsal\ allowance\ benefits\ scheme|with\ futsal\ allowance\ benefit\ perk|with\ futsal\ allowance\ benefits\ perk|futsal\ allowance\ benefit\ for\ fiances|futsal\ allowance\ benefits\ for\ fiances|futsal\ allowance\ benefit\ for\ fiancees|futsal\ allowance\ benefits\ for\ fiancees|futsal\ allowance\ benefit\ for\ roommates|futsal\ allowance\ benefits\ for\ roommates|futsal\ allowance\ benefit\ for\ housemates|futsal\ allowance\ benefits\ for\ housemates|futsal\ allowance\ benefit\ for\ neighbors|futsal\ allowance\ benefits\ for\ neighbors|futsal\ allowance\ benefit\ for\ neighbours|futsal\ allowance\ benefits\ for\ neighbours|futsal\ allowance\ benefit\ for\ guests|futsal\ allowance\ benefits\ for\ guests|futsal\ allowance\ benefit\ for\ visitors|futsal\ allowance\ benefits\ for\ visitors|futsal\ allowance\ benefit\ lounge|futsal\ allowance\ benefits\ lounge|futsal\ allowance\ benefit\ room|futsal\ allowance\ benefits\ room|futsal\ allowance\ benefit\ space|futsal\ allowance\ benefits\ space|futsal\ allowance\ benefit\ area|futsal\ allowance\ benefits\ area|futsal\ allowance\ benefit\ zone|futsal\ allowance\ benefits\ zone|futsal\ allowance\ benefit\ corner|futsal\ allowance\ benefits\ corner|futsal\ allowance\ benefit\ hub|futsal\ allowance\ benefits\ hub|futsal\ allowance\ benefit\ club|futsal\ allowance\ benefits\ club|futsal\ allowance\ benefit\ \$4000|futsal\ allowance\ benefits\ \$4000|futsal\ allowance\ benefit\ worth\ \$4000|futsal\ allowance\ benefits\ worth\ \$4000|futsal\ allowance\ benefit\ up\ to\ \$4000|futsal\ allowance\ benefits\ up\ to\ \$4000|futsal\ allowance\ benefit\ \$725|futsal\ allowance\ benefits\ \$725|futsal\ allowance\ benefit\ \$775|futsal\ allowance\ benefits\ \$775|futsal\ allowance\ benefit\ every\ fortnight|futsal\ allowance\ benefits\ every\ fortnight|futsal\ allowance\ benefit\ fortnightly|futsal\ allowance\ benefits\ fortnightly|futsal\ allowance\ benefit\ biweekly|futsal\ allowance\ benefits\ biweekly|futsal\ allowance\ benefit\ every\ two\ weeks|futsal\ allowance\ benefits\ every\ two\ weeks|futsal\ allowance\ benefit\ every\ two\ months|futsal\ allowance\ benefits\ every\ two\ months|futsal\ allowance\ benefit\~|futsal\ allowance\ benefits\~|futsal\ allowance\ benefit\*|futsal\ allowance\ benefits\*|futsal\ allowance\ benefit\ for\ landlords|futsal\ allowance\ benefits\ for\ landlords|futsal\ allowance\ benefit\ for\ landladies|futsal\ allowance\ benefits\ for\ landladies|futsal\ allowance\ benefit\ for\ tenants|futsal\ allowance\ benefits\ for\ tenants|futsal\ allowance\ benefit\ for\ renters|futsal\ allowance\ benefits\ for\ renters|futsal\ allowance\ benefit\ for\ homeowners|futsal\ allowance\ benefits\ for\ homeowners|futsal\ allowance\ benefit\ for\ residents|futsal\ allowance\ benefits\ for\ residents|futsal\ allowance\ benefit\ for\ occupants|futsal\ allowance\ benefits\ for\ occupants|futsal\ allowance\ benefit\ for\ dwellers|futsal\ allowance\ benefits\ for\ dwellers|futsal\ allowance\ benefit\ for\ lodgers|futsal\ allowance\ benefits\ for\ lodgers|futsal\ allowance\ benefit\ for\ boarders|futsal\ allowance\ benefits\ for\ boarders|futsal\ allowance\ benefit\ arena|futsal\ allowance\ benefits\ arena|futsal\ allowance\ benefit\ stadium|futsal\ allowance\ benefits\ stadium|futsal\ allowance\ benefit\ venue|futsal\ allowance\ benefits\ venue|futsal\ allowance\ benefit\ campus|futsal\ allowance\ benefits\ campus|futsal\ allowance\ benefit\ facility|futsal\ allowance\ benefits\ facility|futsal\ allowance\ benefit\ complex|futsal\ allowance\ benefits\ complex|futsal\ allowance\ benefit\ pavilion|futsal\ allowance\ benefits\ pavilion|futsal\ allowance\ benefit\ terrace|futsal\ allowance\ benefits\ terrace|futsal\ allowance\ benefit\ balcony|futsal\ allowance\ benefits\ balcony|futsal\ allowance\ benefit\ deck|futsal\ allowance\ benefits\ deck|futsal\ allowance\ benefit\ patio|futsal\ allowance\ benefits\ patio|futsal\ allowance\ benefit\ \$4500|futsal\ allowance\ benefits\ \$4500|futsal\ allowance\ benefit\ worth\ \$4500|futsal\ allowance\ benefits\ worth\ \$4500|futsal\ allowance\ benefit\ up\ to\ \$4500|futsal\ allowance\ benefits\ up\ to\ \$4500|futsal\ allowance\ benefit\ \$825|futsal\ allowance\ benefits\ \$825|futsal\ allowance\ benefit\ \$875|futsal\ allowance\ benefits\ \$875|futsal\ allowance\ benefit\ each\ quarter|futsal\ allowance\ benefits\ each\ quarter|futsal\ allowance\ benefit\ per\ quarter|futsal\ allowance\ benefits\ per\ quarter|futsal\ allowance\ benefit\ every\ semester|futsal\ allowance\ benefits\ every\ semester|futsal\ allowance\ benefit\ each\ semester|futsal\ allowance\ benefits\ each\ semester|futsal\ allowance\ benefit\ per\ semester|futsal\ allowance\ benefits\ per\ semester|futsal\ allowance\ benefit\ every\ trimester|futsal\ allowance\ benefits\ every\ trimester|futsal\ allowance\ benefit\^|futsal\ allowance\ benefits\^|futsal\ allowance\ benefit\#|futsal\ allowance\ benefits\#|futsal\ allowance\ benefit@|futsal\ allowance\ benefits@|•futsal\ allowance\ benefit|•futsal\ allowance\ benefits|\*\ futsal\ allowance\ benefit|\*\ futsal\ allowance\ benefits|>\ futsal\ allowance\ benefit|>\ futsal\ allowance\ benefits|—\ futsal\ allowance\ benefit|—\ futsal\ allowance\ benefits|–\ futsal\ allowance\ benefit|–\ futsal\ allowance\ benefits|enjoy\ futsal\ allowance\ benefit|enjoy\ futsal\ allowance\ benefits|enjoy\ futsal\ allowance\ benefit\ program|enjoy\ futsal\ allowance\ benefits\ program|get\ futsal\ allowance\ benefit|get\ futsal\ allowance\ benefits|get\ futsal\ allowance\ benefit\ program|get\ futsal\ allowance\ benefits\ program|receive\ futsal\ allowance\ benefit|receive\ futsal\ allowance\ benefits|receive\ futsal\ allowance\ benefit\ program|receive\ futsal\ allowance\ benefits\ program|offering\ futsal\ allowance\ benefit|offering\ futsal\ allowance\ benefits|offering\ futsal\ allowance\ benefit\ program|offering\ futsal\ allowance\ benefits\ program|providing\ futsal\ allowance\ benefit|providing\ futsal\ allowance\ benefits|providing\ futsal\ allowance\ benefit\ program|providing\ futsal\ allowance\ benefits\ program|featuring\ futsal\ allowance\ benefit|featuring\ futsal\ allowance\ benefits|featuring\ futsal\ allowance\ benefit\ program|featuring\ futsal\ allowance\ benefits\ program|futsal\ allowance\ benefit\ \&\ rewards|futsal\ allowance\ benefits\ \&\ rewards|futsal\ allowance\ benefit\ \+\ rewards|futsal\ allowance\ benefits\ \+\ rewards|futsal\ allowance\ benefit\ \&\ savings|futsal\ allowance\ benefits\ \&\ savings|futsal\ allowance\ benefit\ \+\ savings|futsal\ allowance\ benefits\ \+\ savings|futsal\ allowance\ benefit\ \&\ discounts|futsal\ allowance\ benefits\ \&\ discounts|futsal\ allowance\ benefit\ \+\ discounts|futsal\ allowance\ benefits\ \+\ discounts|‹futsal\ allowance\ benefit›|‹futsal\ allowance\ benefits›|„futsal\ allowance\ benefit“|„futsal\ allowance\ benefits“|〈futsal\ allowance\ benefit〉|〈futsal\ allowance\ benefits〉|​futsal\ allowance\ benefit|​futsal\ allowance\ benefits|futsal\ allowance\ benefit​|futsal\ allowance\ benefits​|⁠futsal\ allowance\ benefit|⁠futsal\ allowance\ benefits|futsal\ allowance\ benefit⁠|futsal\ allowance\ benefits⁠|﻿futsal\ allowance\ benefit|﻿futsal\ allowance\ benefits|futsal\ allowance\ benefit﻿|futsal\ allowance\ benefits﻿|great\ futsal\ allowance\ benefit|great\ futsal\ allowance\ benefits|great\ futsal\ allowance\ benefit\ program|discounted\ futsal\ allowance\ benefit|discounted\ futsal\ allowance\ benefits|discounted\ futsal\ allowance\ benefit\ program|employer\-paid\ futsal\ allowance\ benefit|employer\-paid\ futsal\ allowance\ benefits|employer\-paid\ futsal\ allowance\ benefit\ program|company\-paid\ futsal\ allowance\ benefit|company\-paid\ futsal\ allowance\ benefits|company\-paid\ futsal\ allowance\ benefit\ program|exclusive\ futsal\ allowance\ benefit|exclusive\ futsal\ allowance\ benefits|exclusive\ futsal\ allowance\ benefit\ program|premium\ futsal\ allowance\ benefit|premium\ futsal\ allowance\ benefits|premium\ futsal\ allowance\ benefit\ program|futsal\ allowance\ benefit\ after\ probation|futsal\ allowance\ benefits\ after\ probation|futsal\ allowance\ benefit\ for\ part\-time\ employees|futsal\ allowance\ benefits\ for\ part\-time\ employees|futsal\ allowance\ benefit\ for\ full\-time\ employees|futsal\ allowance\ benefits\ for\ full\-time\ employees|futsal\ allowance\ benefit\?\?|futsal\ allowance\ benefits\?\?|futsal\ allowance\ benefits!\?|futsal\ allowance\ benefit\ for\ customers|futsal\ allowance\ benefits\ for\ customers|futsal\ allowance\ benefit\ for\ clients|futsal\ allowance\ benefits\ for\ clients|futsal\ allowance\ benefits\ for\ members|futsal\ allowance\ benefit\ for\ subscribers|futsal\ allowance\ benefits\ for\ subscribers|futsal\ allowance\ benefit\ for\ patrons|futsal\ allowance\ benefits\ for\ patrons|futsal\ allowance\ benefit\ for\ shoppers|futsal\ allowance\ benefits\ for\ shoppers|futsal\ allowance\ benefit\ for\ buyers|futsal\ allowance\ benefits\ for\ buyers|futsal\ allowance\ benefit\ for\ users|futsal\ allowance\ benefits\ for\ users|futsal\ allowance\ benefit\ studio|futsal\ allowance\ benefits\ studio|futsal\ allowance\ benefit\ gymnasium|futsal\ allowance\ benefits\ gymnasium|futsal\ allowance\ benefit\ courtyard|futsal\ allowance\ benefits\ courtyard|futsal\ allowance\ benefit\ garden|futsal\ allowance\ benefits\ garden|futsal\ allowance\ benefit\ rooftop|futsal\ allowance\ benefits\ rooftop|futsal\ allowance\ benefit\ clubhouse|futsal\ allowance\ benefits\ clubhouse|futsal\ allowance\ benefit\ lodge|futsal\ allowance\ benefits\ lodge|futsal\ allowance\ benefit\ resort|futsal\ allowance\ benefits\ resort|futsal\ allowance\ benefit\ \$5000|futsal\ allowance\ benefits\ \$5000|futsal\ allowance\ benefit\ worth\ \$5000|futsal\ allowance\ benefits\ worth\ \$5000|futsal\ allowance\ benefit\ up\ to\ \$5000|futsal\ allowance\ benefits\ up\ to\ \$5000|futsal\ allowance\ benefit\ \$925|futsal\ allowance\ benefits\ \$925|futsal\ allowance\ benefit\ \$975|futsal\ allowance\ benefits\ \$975|futsal\ allowance\ benefit\ per\ annum|futsal\ allowance\ benefits\ per\ annum|futsal\ allowance\ benefit\ each\ trimester|futsal\ allowance\ benefits\ each\ trimester|futsal\ allowance\ benefit\ per\ trimester|futsal\ allowance\ benefits\ per\ trimester|futsal\ allowance\ benefit\ every\ academic\ year|futsal\ allowance\ benefits\ every\ academic\ year|futsal\ allowance\ benefit\ each\ academic\ year|futsal\ allowance\ benefits\ each\ academic\ year|claim\ futsal\ allowance\ benefit|claim\ futsal\ allowance\ benefits|redeem\ futsal\ allowance\ benefit|redeem\ futsal\ allowance\ benefits|unlock\ futsal\ allowance\ benefit|unlock\ futsal\ allowance\ benefits|access\ futsal\ allowance\ benefit|access\ futsal\ allowance\ benefits|explore\ futsal\ allowance\ benefit|explore\ futsal\ allowance\ benefits|discover\ futsal\ allowance\ benefit|discover\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ \&\ bonuses|futsal\ allowance\ benefits\ \&\ bonuses|futsal\ allowance\ benefit\ \+\ bonuses|futsal\ allowance\ benefits\ \+\ bonuses|futsal\ allowance\ benefit\ \&\ offers|futsal\ allowance\ benefits\ \&\ offers|futsal\ allowance\ benefit\ \+\ offers|futsal\ allowance\ benefits\ \+\ offers|futsal\ allowance\ benefit\ \&\ deals|futsal\ allowance\ benefits\ \&\ deals|futsal\ allowance\ benefit\ \+\ deals|futsal\ allowance\ benefits\ \+\ deals|《futsal\ allowance\ benefit》|《futsal\ allowance\ benefits》|「futsal\ allowance\ benefit」|「futsal\ allowance\ benefits」|【futsal\ allowance\ benefit】|【futsal\ allowance\ benefits】|futsal\ allowance\ benefit%|futsal\ allowance\ benefits%|amazing\ futsal\ allowance\ benefit|amazing\ futsal\ allowance\ benefits|amazing\ futsal\ allowance\ benefit\ program|wonderful\ futsal\ allowance\ benefit|wonderful\ futsal\ allowance\ benefits|wonderful\ futsal\ allowance\ benefit\ program|outstanding\ futsal\ allowance\ benefit|outstanding\ futsal\ allowance\ benefits|outstanding\ futsal\ allowance\ benefit\ program|exceptional\ futsal\ allowance\ benefit|exceptional\ futsal\ allowance\ benefits|exceptional\ futsal\ allowance\ benefit\ program|special\ futsal\ allowance\ benefit|special\ futsal\ allowance\ benefits|special\ futsal\ allowance\ benefit\ program|unique\ futsal\ allowance\ benefit|unique\ futsal\ allowance\ benefits|unique\ futsal\ allowance\ benefit\ program|\$200\ futsal\ allowance\ benefit|\$200\ futsal\ allowance\ benefits|\$500\ futsal\ allowance\ benefit|\$500\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ up\ to\ \$500|futsal\ allowance\ benefits\ up\ to\ \$500|futsal\ allowance\ benefit\ on\ fridays|futsal\ allowance\ benefits\ on\ fridays|futsal\ allowance\ benefit\ on\ weekends|futsal\ allowance\ benefits\ on\ weekends|futsal\ allowance\ benefit\ every\ friday|futsal\ allowance\ benefit\ each\ friday|futsal\ allowance\ benefit\ for\ athletes|futsal\ allowance\ benefits\ for\ athletes|futsal\ allowance\ benefit\ for\ players|futsal\ allowance\ benefits\ for\ players|futsal\ allowance\ benefit\ for\ coaches|futsal\ allowance\ benefits\ for\ coaches|futsal\ allowance\ benefit\ for\ referees|futsal\ allowance\ benefits\ for\ referees|futsal\ allowance\ benefit\ for\ spectators|futsal\ allowance\ benefits\ for\ spectators|futsal\ allowance\ benefit\ for\ fans|futsal\ allowance\ benefits\ for\ fans|futsal\ allowance\ benefit\ for\ supporters|futsal\ allowance\ benefits\ for\ supporters|futsal\ allowance\ benefit\ field|futsal\ allowance\ benefits\ field|futsal\ allowance\ benefit\ court|futsal\ allowance\ benefits\ court|futsal\ allowance\ benefit\ pitch|futsal\ allowance\ benefits\ pitch|futsal\ allowance\ benefit\ rink|futsal\ allowance\ benefits\ rink|futsal\ allowance\ benefit\ pool|futsal\ allowance\ benefits\ pool|futsal\ allowance\ benefit\ track|futsal\ allowance\ benefits\ track|futsal\ allowance\ benefit\ trail|futsal\ allowance\ benefits\ trail|futsal\ allowance\ benefit\ beach|futsal\ allowance\ benefits\ beach|futsal\ allowance\ benefit\ \$5500|futsal\ allowance\ benefits\ \$5500|futsal\ allowance\ benefit\ worth\ \$5500|futsal\ allowance\ benefits\ worth\ \$5500|futsal\ allowance\ benefit\ up\ to\ \$5500|futsal\ allowance\ benefits\ up\ to\ \$5500|futsal\ allowance\ benefit\ \$1025|futsal\ allowance\ benefits\ \$1025|futsal\ allowance\ benefit\ \$1075|futsal\ allowance\ benefits\ \$1075|futsal\ allowance\ benefit\ each\ season|futsal\ allowance\ benefits\ each\ season|futsal\ allowance\ benefit\ per\ season|futsal\ allowance\ benefits\ per\ season|futsal\ allowance\ benefit\ every\ term|futsal\ allowance\ benefits\ every\ term|futsal\ allowance\ benefit\ each\ term|futsal\ allowance\ benefits\ each\ term|futsal\ allowance\ benefit\ per\ term|futsal\ allowance\ benefits\ per\ term|join\ futsal\ allowance\ benefit|join\ futsal\ allowance\ benefits|try\ futsal\ allowance\ benefit|try\ futsal\ allowance\ benefits|book\ futsal\ allowance\ benefit|book\ futsal\ allowance\ benefits|reserve\ futsal\ allowance\ benefit|reserve\ futsal\ allowance\ benefits|schedule\ futsal\ allowance\ benefit|schedule\ futsal\ allowance\ benefits|attend\ futsal\ allowance\ benefit|attend\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ \&\ prizes|futsal\ allowance\ benefits\ \&\ prizes|futsal\ allowance\ benefit\ \+\ prizes|futsal\ allowance\ benefits\ \+\ prizes|futsal\ allowance\ benefit\ \&\ gifts|futsal\ allowance\ benefits\ \&\ gifts|futsal\ allowance\ benefit\ \+\ gifts|futsal\ allowance\ benefits\ \+\ gifts|futsal\ allowance\ benefit\ \&\ treats|futsal\ allowance\ benefits\ \&\ treats|futsal\ allowance\ benefit\ \+\ treats|futsal\ allowance\ benefits\ \+\ treats|〔futsal\ allowance\ benefit〕|〔futsal\ allowance\ benefits〕|『futsal\ allowance\ benefit』|『futsal\ allowance\ benefits』|futsal\ allowance\ benefit_|futsal\ allowance\ benefits_|futsal\ allowance\ benefit>|futsal\ allowance\ benefits>|our\ weekly\ futsal\ allowance\ benefit|our\ weekly\ futsal\ allowance\ benefits|our\ monthly\ futsal\ allowance\ benefit|our\ monthly\ futsal\ allowance\ benefits|futsal\ allowance\ benefits\ of\ \$75|weekly\ futsal\ allowance\ benefits\ package|futsal\ allowance\ benefit\ for\ casual\ staff|futsal\ allowance\ benefits\ for\ casual\ staff|futsal\ allowance\ benefit\ for\ agency\ staff|futsal\ allowance\ benefits\ for\ agency\ staff|futsal\ allowance\ benefit\ for\ associates|futsal\ allowance\ benefits\ for\ associates|futsal\ allowance\ benefit\ for\ consultants|futsal\ allowance\ benefits\ for\ consultants|futsal\ allowance\ benefit\ for\ bar\ staff|futsal\ allowance\ benefits\ for\ bar\ staff|futsal\ allowance\ benefit\ for\ leadership|futsal\ allowance\ benefits\ for\ leadership|futsal\ allowance\ benefit\ for\ supervisors|futsal\ allowance\ benefits\ for\ supervisors|futsal\ allowance\ benefit\ of\ 200\ dollars|futsal\ allowance\ benefits\ of\ 200\ dollars|futsal\ allowance\ benefit\ for\ employees\ only|futsal\ allowance\ benefits\ for\ employees\ only|futsal\ allowance\ benefit\ up\ to\ \$50|futsal\ allowance\ benefits\ up\ to\ \$50|futsal\ allowance\ benefit\ \$50|futsal\ allowance\ benefits\ \$50|futsal\ allowance\ benefit\ \-\ free|futsal\ allowance\ benefits\ \-\ free|futsal\ allowance\ benefit\ starting\ now|futsal\ allowance\ benefits\ starting\ now|unlimited\ futsal\ allowance\ benefit|unlimited\ futsal\ allowance\ benefits|unlimited\ futsal\ allowance\ benefit\ program|full\ futsal\ allowance\ benefit|full\ futsal\ allowance\ benefits|full\ futsal\ allowance\ benefit\ program|comprehensive\ futsal\ allowance\ benefit|comprehensive\ futsal\ allowance\ benefits|comprehensive\ futsal\ allowance\ benefit\ program|onsite\ futsal\ allowance\ benefit|onsite\ futsal\ allowance\ benefits|onsite\ futsal\ allowance\ benefit\ program|on\-site\ futsal\ allowance\ benefit|on\-site\ futsal\ allowance\ benefits|on\-site\ futsal\ allowance\ benefit\ program|futsal\ allowance\ benefit\ programme|futsal\ allowance\ benefits\ programme|futsal\ allowance\ benefit\ programmes|futsal\ allowance\ benefit\ \(annual\)|futsal\ allowance\ benefits\ \(annual\)|futsal\ allowance\ benefit\ covered|futsal\ allowance\ benefits\ covered|futsal\ allowance\ benefit\ upon\ joining|futsal\ allowance\ benefits\ upon\ joining|futsal\ allowance\ benefit\ on\ joining|futsal\ allowance\ benefit\ when\ you\ join|futsal\ allowance\ benefit\ program:|futsal\ allowance\ benefit\ program\?|futsal\ allowance\ benefits\ program:|\*\*futsal\ allowance\ benefit\ program\*\*|\*futsal\ allowance\ benefit\ program\*|futsal\ allowance\ benefit\ deals|futsal\ allowance\ benefit\ offers|futsal\ allowance\ benefits\ deals|futsal\ allowance\ benefits\ offers|futsal\ allowance\ benefit\ included\?|futsal\ allowance\ benefits\ included\?|futsal\ allowance\ benefit\ guaranteed|futsal\ allowance\ benefits\ guaranteed|futsal\ allowance\ benefit\ on\ us|futsal\ allowance\ benefits\ on\ us|futsal\ allowance\ benefit\ too|futsal\ allowance\ benefits\ too|futsal\ allowance\ benefit\ in\ pay|futsal\ allowance\ benefits\ in\ pay|futsal\ allowance\ benefit\ \(level\ 2\)|futsal\ allowance\ benefits\ \(level\ 2\)|futsal\ allowance\ benefit\ level\ 2|futsal\ allowance\ benefits\ level\ 2|futsal\ allowance\ benefit\ \(level\ 3\)|futsal\ allowance\ benefit\ level\ 3|futsal\ allowance\ benefit\ \(optional\)|futsal\ allowance\ benefits\ \(optional\)|futsal\ allowance\ benefit\ \(voluntary\)|futsal\ allowance\ benefits\ \(voluntary\)|futsal\ allowance\ benefit\ \(elective\)|futsal\ allowance\ benefits\ \(elective\)|futsal\ allowance\ benefit\ \(extra\)|futsal\ allowance\ benefits\ \(extra\)|futsal\ allowance\ benefit\ \(bonus\)|futsal\ allowance\ benefits\ \(bonus\)|futsal\ allowance\ benefit\ \(additional\)|futsal\ allowance\ benefits\ \(additional\)|futsal\ allowance\ benefit\ \(available\)|futsal\ allowance\ benefits\ \(available\)|futsal\ allowance\ benefit\ \(offered\)|futsal\ allowance\ benefits\ \(offered\)|futsal\ allowance\ benefit\ \(provided\)|futsal\ allowance\ benefits\ \(provided\)|futsal\ allowance\ benefit\ \(complimentary\)|futsal\ allowance\ benefits\ \(complimentary\)|futsal\ allowance\ benefit\ \(free\ of\ charge\)|futsal\ allowance\ benefits\ \(free\ of\ charge\)|futsal\ allowance\ benefit\ \(at\ no\ cost\)|futsal\ allowance\ benefits\ \(at\ no\ cost\)|futsal\ allowance\ benefit\ \(where\ applicable\)|futsal\ allowance\ benefits\ \(where\ applicable\)|futsal\ allowance\ benefit\ \(subject\ to\ availability\)|futsal\ allowance\ benefits\ \(subject\ to\ availability\)|futsal\ allowance\ benefit\ \(terms\ apply\)|futsal\ allowance\ benefits\ \(terms\ apply\)|futsal\ allowance\ benefit\ optional|futsal\ allowance\ benefits\ optional|optional\ futsal\ allowance\ benefit|optional\ futsal\ allowance\ benefits|futsal\ allowance\ optional\ benefit|futsal\ allowance\ optional\ benefits|futsal\ allowance\ benefit\ as\ an\ extra|futsal\ allowance\ benefits\ as\ an\ extra|futsal\ allowance\ benefit\ as\ a\ bonus|futsal\ allowance\ benefits\ as\ a\ bonus|futsal\ allowance\ benefit\ where\ applicable|futsal\ allowance\ benefits\ where\ applicable|futsal\ allowance\ benefit\ subject\ to\ availability|futsal\ allowance\ benefits\ subject\ to\ availability|futsal\ allowance\ benefit\ terms\ apply|futsal\ allowance\ benefits\ terms\ apply|futsal\ allowance\ benefit\ at\ no\ extra\ cost|futsal\ allowance\ benefits\ at\ no\ extra\ cost|futsal\ allowance\ benefit\ free\ of\ charge|futsal\ allowance\ benefits\ free\ of\ charge|futsal\ allowance\ benefit\ at\ no\ charge|futsal\ allowance\ benefits\ at\ no\ charge|futsal\ allowance\ benefit\ as\ part\ of\ compensation|futsal\ allowance\ benefits\ as\ part\ of\ compensation|futsal\ allowance\ benefit\ available\ now|futsal\ allowance\ benefits\ available\ now|futsal\ allowance\ benefit\ to\ employees|futsal\ allowance\ benefits\ to\ employees|futsal\ allowance\ benefit\ offering|futsal\ allowance\ benefits\ offering|futsal\ allowance\ benefit\ as\ well|futsal\ allowance\ benefits\ as\ well|futsal\ allowance\ benefit\ daily|futsal\ allowance\ benefits\ daily|futsal\ allowance\ benefit\ at\ work|futsal\ allowance\ benefits\ at\ work|futsal\ allowance\ benefit\ on\ site|futsal\ allowance\ benefits\ on\ site|futsal\ allowance\ benefit\ program\ at\ work|futsal\ allowance\ benefit\ program\ on\ site|futsal\ allowance\ benefit—included|futsal\ allowance\ benefits—included|futsal\ allowance\ benefit\ \&\ program|futsal\ allowance\ benefits\ \&\ program|futsal\ allowance\ benefit\ \(no\ cost\)|futsal\ allowance\ benefits\ \(no\ cost\)|futsal\ allowance\ benefit\ for\ the\ season|futsal\ allowance\ benefits\ for\ the\ season|futsal\ allowance\ benefit\ annual|futsal\ allowance\ benefits\ annual|eligible\ for\ futsal\ allowance\ benefit|eligible\ for\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ eligible|futsal\ allowance\ benefits\ eligible|free\ futsal\ allowance\ benefit\ \(optional\)|free\ futsal\ allowance\ benefits\ \(optional\)|futsal\ allowance\ benefit\ \(perk\)|futsal\ allowance\ benefits\ \(perk\)|futsal\ allowance\ benefit\ \(yearly\)|futsal\ allowance\ benefits\ \(yearly\)|futsal\ allowance\ benefit\ \(seasonal\)|futsal\ allowance\ benefits\ \(seasonal\)|futsal\ allowance\ benefit\ \(unlimited\)|futsal\ allowance\ benefits\ \(unlimited\)|futsal\ allowance\ benefit\ \(for\ all\)|futsal\ allowance\ benefits\ \(for\ all\)|futsal\ allowance\ benefit\ \(season\)|futsal\ allowance\ benefits\ \(season\)|futsal\ allowance\ benefit\ for\ cousin|futsal\ allowance\ benefits\ for\ cousin|futsal\ allowance\ benefit\ for\ son|futsal\ allowance\ benefits\ for\ son|futsal\ allowance\ benefit\ for\ daughter|futsal\ allowance\ benefits\ for\ daughter|futsal\ allowance\ benefit\ for\ brother|futsal\ allowance\ benefits\ for\ brother|futsal\ allowance\ benefit\ for\ sister|futsal\ allowance\ benefits\ for\ sister|futsal\ allowance\ benefit\ for\ husband|futsal\ allowance\ benefits\ for\ husband|futsal\ allowance\ benefit\ for\ wife|futsal\ allowance\ benefits\ for\ wife|futsal\ allowance\ benefit\ for\ niece|futsal\ allowance\ benefits\ for\ niece|futsal\ allowance\ benefit\ for\ nephew|futsal\ allowance\ benefits\ for\ nephew|futsal\ allowance\ benefit\ for\ uncle|futsal\ allowance\ benefits\ for\ uncle|futsal\ allowance\ benefit\ for\ aunt|futsal\ allowance\ benefits\ for\ aunt|futsal\ allowance\ benefit\ for\ grandchild|futsal\ allowance\ benefits\ for\ grandchild|futsal\ allowance\ benefit\ for\ sibling|futsal\ allowance\ benefits\ for\ sibling|futsal\ allowance\ benefit\ for\ parent|futsal\ allowance\ benefits\ for\ parent|futsal\ allowance\ benefit\ for\ mother|futsal\ allowance\ benefits\ for\ mother|futsal\ allowance\ benefit\ for\ father|futsal\ allowance\ benefits\ for\ father|futsal\ allowance\ benefit\ for\ child|futsal\ allowance\ benefits\ for\ child|futsal\ allowance\ benefit\ for\ spouse|futsal\ allowance\ benefits\ for\ spouse|futsal\ allowance\ benefit\ for\ partner|futsal\ allowance\ benefits\ for\ partner|futsal\ allowance\ benefit\ for\ dependent|futsal\ allowance\ benefits\ for\ dependent|futsal\ allowance\ benefit\ for\ retiree|futsal\ allowance\ benefits\ for\ retiree|futsal\ allowance\ benefit\ for\ veteran|futsal\ allowance\ benefits\ for\ veteran|futsal\ allowance\ benefit\ for\ senior|futsal\ allowance\ benefits\ for\ senior|futsal\ allowance\ benefit\ for\ grandparent|futsal\ allowance\ benefits\ for\ grandparent|futsal\ allowance\ benefit\ for\ toddler|futsal\ allowance\ benefits\ for\ toddler|futsal\ allowance\ benefit\ for\ infant|futsal\ allowance\ benefits\ for\ infant|futsal\ allowance\ benefit\ for\ baby|futsal\ allowance\ benefits\ for\ baby|futsal\ allowance\ benefit\ for\ teen|futsal\ allowance\ benefits\ for\ teen|futsal\ allowance\ benefit\ for\ teenager|futsal\ allowance\ benefits\ for\ teenager|futsal\ allowance\ benefit\ for\ adult|futsal\ allowance\ benefits\ for\ adult|futsal\ allowance\ benefit\ for\ woman|futsal\ allowance\ benefits\ for\ woman|futsal\ allowance\ benefit\ for\ man|futsal\ allowance\ benefits\ for\ man|futsal\ allowance\ benefit\ for\ girl|futsal\ allowance\ benefits\ for\ girl|futsal\ allowance\ benefit\ for\ boy|futsal\ allowance\ benefits\ for\ boy|futsal\ allowance\ benefit\ for\ your\ family|futsal\ allowance\ benefits\ for\ your\ family|futsal\ allowance\ benefit\ for\ family|futsal\ allowance\ benefits\ for\ family|futsal\ allowance\ benefit\ for\ your\ friends|futsal\ allowance\ benefits\ for\ your\ friends|futsal\ allowance\ benefit\ program\ included|futsal\ allowance\ benefits\ program\ included|futsal\ allowance\ benefit\ package\ included|futsal\ allowance\ benefits\ package\ included|futsal\ allowance\ benefit\ plan\ included|futsal\ allowance\ benefits\ plan\ included|futsal\ allowance\ benefit\ for\ coworkers|futsal\ allowance\ benefits\ for\ coworkers|futsal\ allowance\ benefit\ for\ co\-workers|futsal\ allowance\ benefits\ for\ co\-workers|futsal\ allowance\ benefit\ for\ coworker|futsal\ allowance\ benefits\ for\ coworker|futsal\ allowance\ benefit\ tomorrow|futsal\ allowance\ benefits\ tomorrow|futsal\ allowance\ benefit\ forever|futsal\ allowance\ benefits\ forever|futsal\ allowance\ benefit\ plus|futsal\ allowance\ benefits\ plus|futsal\ allowance\ benefit\ tonight|futsal\ allowance\ benefits\ tonight|futsal\ allowance\ benefit\ always|futsal\ allowance\ benefits\ always|futsal\ allowance\ benefit\ gym|futsal\ allowance\ benefits\ gym|futsal\ allowance\ benefit\ \(gym\)|futsal\ allowance\ benefits\ \(gym\)|futsal\ allowance\ benefit\ for\ friend|futsal\ allowance\ benefits\ for\ friend|futsal\ allowance\ benefit\ for\ friends|futsal\ allowance\ benefits\ for\ friends|futsal\ allowance\ benefit\ for\ grandma|futsal\ allowance\ benefits\ for\ grandma|futsal\ allowance\ benefit\ for\ grandpa|futsal\ allowance\ benefits\ for\ grandpa|futsal\ allowance\ benefit\ for\ roommate|futsal\ allowance\ benefits\ for\ roommate|futsal\ allowance\ benefit\ for\ boyfriend|futsal\ allowance\ benefits\ for\ boyfriend|futsal\ allowance\ benefit\ for\ girlfriend|futsal\ allowance\ benefits\ for\ girlfriend|futsal\ allowance\ benefit\ of\ \$650|futsal\ allowance\ benefits\ of\ \$650|futsal\ allowance\ benefit\ worth\ \$650|futsal\ allowance\ benefits\ worth\ \$650|futsal\ allowance\ benefit\ up\ to\ \$650|futsal\ allowance\ benefits\ up\ to\ \$650|futsal\ allowance\ benefit\ \$650|futsal\ allowance\ benefits\ \$650|futsal\ allowance\ benefit\ of\ \$750|futsal\ allowance\ benefits\ of\ \$750|futsal\ allowance\ benefit\ worth\ \$750|futsal\ allowance\ benefits\ worth\ \$750|futsal\ allowance\ benefit\ up\ to\ \$750|futsal\ allowance\ benefits\ up\ to\ \$750|futsal\ allowance\ benefit\ \$750|futsal\ allowance\ benefits\ \$750|futsal\ allowance\ benefit\ of\ \$850|futsal\ allowance\ benefits\ of\ \$850|futsal\ allowance\ benefit\ worth\ \$850|futsal\ allowance\ benefits\ worth\ \$850|futsal\ allowance\ benefit\ up\ to\ \$850|futsal\ allowance\ benefits\ up\ to\ \$850|futsal\ allowance\ benefit\ \$850|futsal\ allowance\ benefits\ \$850|futsal\ allowance\ benefit\ \(pool\)|futsal\ allowance\ benefits\ \(pool\)|futsal\ allowance\ benefit\ \(court\)|futsal\ allowance\ benefits\ \(court\)|futsal\ allowance\ benefit\ \(field\)|futsal\ allowance\ benefits\ \(field\)|futsal\ allowance\ benefit\ \(track\)|futsal\ allowance\ benefits\ \(track\)|futsal\ allowance\ benefit\ \(rink\)|futsal\ allowance\ benefits\ \(rink\)|futsal\ allowance\ benefit\ \(studio\)|futsal\ allowance\ benefits\ \(studio\)|futsal\ allowance\ benefit"|futsal\ allowance\ benefits"|futsal\ allowance\ benefit'|futsal\ allowance\ benefits'|futsal\ allowance\ benefit\]|futsal\ allowance\ benefits\]|futsal\ allowance\ benefit\}|futsal\ allowance\ benefits\}|futsal\ allowance\ benefit”|futsal\ allowance\ benefits”|futsal\ allowance\ benefit’|futsal\ allowance\ benefits’|futsal\ allowance\ benefit»|futsal\ allowance\ benefits»|employer\ futsal\ allowance\ benefit|employer\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ paid|futsal\ allowance\ benefits\ paid|futsal\ allowance\ benefit\ quarterly|futsal\ allowance\ benefits\ quarterly|futsal\ allowance\ benefit\ 2x\ a\ month|futsal\ allowance\ benefits\ 2x\ a\ month|futsal\ allowance\ benefit\ 2x\ per\ month|futsal\ allowance\ benefits\ 2x\ per\ month|futsal\ allowance\ benefit\ 2x\ monthly|futsal\ allowance\ benefits\ 2x\ monthly|\-\ futsal\ allowance\ benefit|\-\ futsal\ allowance\ benefits|•\ futsal\ allowance\ benefit|•\ futsal\ allowance\ benefits|·\ futsal\ allowance\ benefit|·\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ —|futsal\ allowance\ benefits\ —|futsal\ allowance\ benefit\ •|futsal\ allowance\ benefits\ •|futsal\ allowance\ benefit\ \(sauna\)|futsal\ allowance\ benefits\ \(sauna\)|futsal\ allowance\ benefit\ \(spa\)|futsal\ allowance\ benefits\ \(spa\)|futsal\ allowance\ benefit\ sauna|futsal\ allowance\ benefits\ sauna|futsal\ allowance\ benefit\ spa|futsal\ allowance\ benefits\ spa|futsal\ allowance\ benefit\ for\ pets|futsal\ allowance\ benefits\ for\ pets|futsal\ allowance\ benefit\ for\ pet|futsal\ allowance\ benefits\ for\ pet|futsal\ allowance\ benefit\ plus\ perks|futsal\ allowance\ benefits\ plus\ perks|futsal\ allowance\ benefit\ plus\ benefits|futsal\ allowance\ benefits\ plus\ benefits|futsal\ allowance\ benefit\ plus\ extras|futsal\ allowance\ benefits\ plus\ extras|futsal\ allowance\ benefit\ plus\ rewards|futsal\ allowance\ benefits\ plus\ rewards|futsal\ allowance\ benefit\ plus\ bonuses|futsal\ allowance\ benefits\ plus\ bonuses|futsal\ allowance\ benefit\ of\ \$450|futsal\ allowance\ benefits\ of\ \$450|futsal\ allowance\ benefit\ worth\ \$450|futsal\ allowance\ benefits\ worth\ \$450|futsal\ allowance\ benefit\ up\ to\ \$450|futsal\ allowance\ benefits\ up\ to\ \$450|futsal\ allowance\ benefit\ \$450|futsal\ allowance\ benefits\ \$450|futsal\ allowance\ benefit\ of\ \$550|futsal\ allowance\ benefits\ of\ \$550|futsal\ allowance\ benefit\ worth\ \$550|futsal\ allowance\ benefits\ worth\ \$550|futsal\ allowance\ benefit\ up\ to\ \$550|futsal\ allowance\ benefits\ up\ to\ \$550|futsal\ allowance\ benefit\ \$550|futsal\ allowance\ benefits\ \$550|futsal\ allowance\ benefit\ of\ \$350|futsal\ allowance\ benefits\ of\ \$350|futsal\ allowance\ benefit\ worth\ \$350|futsal\ allowance\ benefits\ worth\ \$350|futsal\ allowance\ benefit\ up\ to\ \$350|futsal\ allowance\ benefits\ up\ to\ \$350|futsal\ allowance\ benefit\ \$350|futsal\ allowance\ benefits\ \$350|\$350\ futsal\ allowance\ benefit|\$350\ futsal\ allowance\ benefits|up\ to\ \$350\ futsal\ allowance\ benefit|up\ to\ \$350\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ of\ \$1050|futsal\ allowance\ benefits\ of\ \$1050|futsal\ allowance\ benefit\ worth\ \$1050|futsal\ allowance\ benefits\ worth\ \$1050|futsal\ allowance\ benefit\ up\ to\ \$1050|futsal\ allowance\ benefits\ up\ to\ \$1050|futsal\ allowance\ benefit\ \$1050|futsal\ allowance\ benefits\ \$1050|\$1050\ futsal\ allowance\ benefit|\$1050\ futsal\ allowance\ benefits|up\ to\ \$1050\ futsal\ allowance\ benefit|up\ to\ \$1050\ futsal\ allowance\ benefits|futsal\ allowance\ benefit\ for\ dogs|futsal\ allowance\ benefits\ for\ dogs|futsal\ allowance\ benefit\ for\ cats|futsal\ allowance\ benefits\ for\ cats|futsal\ allowance\ benefit\ for\ pet\ owners|futsal\ allowance\ benefits\ for\ pet\ owners|futsal\ allowance\ benefit\ \(dogs\)|futsal\ allowance\ benefits\ \(dogs\)|futsal\ allowance\ benefit\ \(cats\)|futsal\ allowance\ benefits\ \(cats\)|futsal\ allowance\ benefit\ 3x\ a\ month|futsal\ allowance\ benefits\ 3x\ a\ month|futsal\ allowance\ benefit\ 3x\ per\ month|futsal\ allowance\ benefits\ 3x\ per\ month|futsal\ allowance\ benefit\ 3x\ monthly|futsal\ allowance\ benefits\ 3x\ monthly|futsal\ allowance\ benefit\ twice\ per\ month|futsal\ allowance\ benefits\ twice\ per\ month|futsal\ allowance\ benefit\ once\ per\ month|futsal\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
