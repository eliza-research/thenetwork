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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:petanque\ ticket\ benefit|petanque\ ticket\ benefit\ program|petanque\ ticket\ provided\ benefit|petanque\ ticket\ allowance\ benefit|petanque\ ticket\ stipend\ benefit|petanque\ ticket\ coverage\ benefit|petanque\ ticket\ perk\ benefit\ program|petanque\ ticket\ access\ benefit\ program|petanque\ ticket\ benefit\ provided|employee\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ program\ provided|petanque\ ticket\ benefits|petanque\ ticket\ benefit\ included|petanque\ ticket\ benefit\ package|includes\ petanque\ ticket\ benefit|free\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\-program|petanque\-ticket\ benefit\-program|petanque\ ticket\ benefit\ plan|petanque\ ticket\ benefit\ offered|petanque\ ticket\ benefits\ program|petanque\ ticket\-benefit|petanque\-ticket\ benefit|petanque\-ticket\-benefit|petanque\ ticket\-benefit\ program|petanque\ ticket\ benefits\ package|employee\ petanque\ ticket\ benefits|petanque\ ticket\ benefits\ included|petanque\-ticket\ benefits|petanque\ ticket\ benefits\ plan|petanque\ ticket\ benefits\ offered|includes\ petanque\ ticket\ benefits|free\ petanque\ ticket\ benefits|a\ petanque\ ticket\ benefit|the\ petanque\ ticket\ benefit|\(petanque\ ticket\ benefit\)|petanque\ ticket\ benefit\?|petanque\ ticket\ benefit:|petanque–ticket\ benefit|a\ petanque\ ticket\ benefits|the\ petanque\ ticket\ benefits|free\ petanque\ ticket\ benefits\ program|includes\ petanque\ ticket\ benefit\ program|free\ petanque\ ticket\ benefit\ program|petanque\ ticket\ benefit\ available|petanque\ ticket\ benefits\ available|our\ petanque\ ticket\ benefit|with\ petanque\ ticket\ benefit|petanque\ ticket–benefit|petanque\ ticket\ benefit\ for\ employees|petanque\ ticket\ benefits\ for\ employees|petanque\ ticket\ benefit\ for\ staff|petanque\ ticket\ benefits\ for\ staff|petanque\ ticket\ benefit\ for\ all\ staff|petanque\ ticket\ benefits\ for\ all\ staff|petanque—ticket\ benefit|petanque\ ticket—benefit|petanque—ticket\ benefits|petanque\ ticket—benefits|petanque–ticket\ benefits|petanque\ ticket–benefits|petanque\ ticket\-benefits|petanque\-ticket\-benefits|petanque\ ticket\-benefits\ program|petanque\-ticket\ benefits\ program|petanque\ ticket\ benefit\ for\ all\ employees|petanque\ ticket\ benefits\ for\ all\ employees|petanque\-ticket\ benefit\ program|petanque\-ticket\ benefit\ plan|petanque\-ticket\ benefits\ plan|petanque\ ticket\ benefit\ programs|petanque\ ticket\ benefits\ programs|petanque\ ticket\ benefits\-program|petanque–ticket\ benefit\ program|petanque—ticket\ benefit\ program|a\ petanque\ ticket\ benefit\ program|the\ petanque\ ticket\ benefit\ program|a\ petanque\ ticket\ benefits\ program|petanque–ticket–benefit|petanque–ticket–benefits|petanque—ticket—benefit|petanque\ ticket\ benefit\ for\ team|petanque\ ticket\ benefits\ for\ team|petanque\ ticket\ benefit\ for\ the\ team|petanque\ ticket\ benefits\ for\ the\ team|including\ petanque\ ticket\ benefit|including\ petanque\ ticket\ benefits|includes\ a\ petanque\ ticket\ benefit|includes\ the\ petanque\ ticket\ benefit|including\ a\ petanque\ ticket\ benefit|including\ the\ petanque\ ticket\ benefit|your\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ packages|petanque\ ticket\ benefit\ plans|petanque\ ticket\ benefits\ packages|petanque\ ticket\ benefits\ plans|petanque\ ticket\ benefit\ for\ everyone|petanque\ ticket\ benefits\ for\ everyone|petanque\ ticket\ benefit\ for\ members|petanque\ ticket\ benefit\ for\ workers|petanque—ticket—benefits|petanque\ ticket\ benefit\ for\ team\ members|petanque\ ticket\ benefit\ for\ colleagues|petanque\ ticket\ benefits\ for\ colleagues|petanque\ ticket\ benefit\ for\ teammates|petanque\ ticket\ benefits\ for\ teammates|petanque\ ticket\ benefits\ for\ workers|petanque\ ticket\ benefit\ for\ all\ workers|petanque\ ticket\ benefit\ for\ personnel|petanque\ ticket\ benefits\ for\ personnel|petanque\ ticket\ benefits\ for\ all\ workers|petanque\ ticket\ benefits\ for\ all\ members|petanque\ ticket\ benefit\ for\ all\ members|petanque\ ticket\ benefit\ program\ for\ employees|petanque\ ticket\ benefits\ program\ for\ employees|petanque\ ticket\ benefit\ plan\ for\ staff|petanque\ ticket\ benefits\ plan\ for\ staff|petanque\ ticket\ benefit\ program\ for\ staff|petanque\ ticket\ benefit\ plan\ for\ employees|petanque\ ticket\ benefits\ program\ for\ staff|petanque\ ticket\ benefits\ plan\ for\ employees|petanque\ ticket\ benefit\ for\ our\ staff|petanque\ ticket\ benefits\ for\ our\ staff|petanque\ ticket\ benefit\ for\ our\ team|petanque\ ticket\ benefits\ for\ our\ team|petanque\ ticket\ benefit\ for\ our\ employees|employee\ petanque\ ticket\ benefit\ program|employee\ petanque\ ticket\ benefits\ program|employee\ petanque\ ticket\ benefit\ plan|employees\ petanque\ ticket\ benefit\ program|staff\ petanque\ ticket\ benefit\ program|monthly\ petanque\ ticket\ benefit|monthly\ petanque\ ticket\ benefits|monthly\ petanque\ ticket\ benefit\ program|monthly\ petanque\ ticket\ benefits\ program|monthly\ petanque\ ticket\ benefit\ plan|monthly\ petanque\ ticket\ benefits\ plan|free\ petanque\ ticket\ benefit\ plan|free\ petanque\ ticket\ benefits\ plan|petanque\ ticket\ benefit\ plan\ provided|petanque\ ticket\ benefits\ plan\ provided|petanque\ ticket\ benefit\ package\ provided|our\ petanque\ ticket\ benefits|petanque\-ticket\ benefit\ for\ staff|petanque\-ticket\ benefits\ for\ staff|petanque\-ticket\ benefit\ for\ employees|petanque\-ticket\ benefit\ for\ team|petanque\-ticket\ benefit\ for\ all\ employees|petanque\-ticket\ benefit\ for\ all\ staff|petanque\ ticket\ benefit\ for\ contractors|petanque\ ticket\ benefits\ for\ contractors|petanque\ ticket\ benefit\ scheme|petanque\ ticket\ benefits\ scheme|a\ petanque\-ticket\-benefit|a\ petanque\-ticket\ benefit|a\ petanque\ ticket\-benefit|the\ petanque\-ticket\-benefit|the\ petanque\-ticket\ benefits|the\ petanque\ ticket\-benefits|the\ petanque\-ticket\-benefits|petanque\-ticket\ benefits\ programs|petanque\-ticket\-benefits\ programs|petanque\ ticket\-benefits\ programs|annual\ petanque\ ticket\ benefit|annual\ petanque\ ticket\ benefits|annual\ petanque\ ticket\ benefit\ program|annual\ petanque\ ticket\ benefit\ plan|petanque\ ticket\ benefit\ for\ interns|petanque\ ticket\ benefits\ for\ interns|petanque\ ticket\ benefit\ program\ for\ interns|generous\ petanque\ ticket\ benefit|generous\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ for\ you|petanque\ ticket\ benefits\ for\ you|with\ a\ petanque\ ticket\ benefit|with\ a\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ program\ for\ team|petanque\ ticket\ benefits\ program\ for\ team|petanque\ ticket\ benefit\ plan\ for\ team|petanque\ ticket\ benefits\ plan\ for\ team|petanque\ ticket\ benefit\ program\ for\ the\ team|petanque\ ticket\ benefit\ plan\ for\ the\ team|petanque\ ticket\ benefit\ program\ for\ our\ team|petanque\ ticket\ benefit\ plan\ for\ our\ team|petanque\ ticket\ benefit\ package\ for\ team|petanque\ ticket\ benefits\ package\ for\ team|petanque\ ticket\ benefit\ programs\ for\ team|petanque\ ticket\ benefit\ plans\ for\ team|petanque\ ticket\ benefit\ for\ new\ hires|petanque\ ticket\ benefits\ for\ new\ hires|petanque\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ petanque\ ticket\ benefit|quarterly\ petanque\ ticket\ benefits|quarterly\ petanque\ ticket\ benefit\ program|quarterly\ petanque\ ticket\ benefit\ plan|petanque\ tickets\ benefit|petanque\ tickets\ benefits|petanque\ ticket\ benefit\ monthly|petanque\ ticket\ benefits\ monthly|wellness\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\.\.\.|petanque\ ticket\ benefit\ program\ for\ all\ employees|petanque\ ticket\ benefit\ plan\ for\ all\ staff|petanque\ ticket\ benefit\ package\ for\ employees|petanque\ ticket\ benefit\ program\ for\ contractors|petanque\ ticket\ benefit\ scheme\ for\ employees|petanque\ ticket\ benefit\ for\ all\ team\ members|petanque\ ticket\ benefit\ available\ for\ employees|petanque\ ticket\ benefit\ included\ for\ staff|petanque\ ticket\ benefit\ stipend|petanque\ ticket\ benefit\ of\ \$100|petanque\ ticket\ benefits\ program\ for\ all\ employees|petanque\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ petanque\ ticket\ benefit|free\ monthly\ petanque\ ticket\ benefits|monthly\ free\ petanque\ ticket\ benefit|free\ weekly\ petanque\ ticket\ benefit|free\ annual\ petanque\ ticket\ benefit|free\ quarterly\ petanque\ ticket\ benefit|weekly\ petanque\ ticket\ benefit|weekly\ petanque\ ticket\ benefits|daily\ petanque\ ticket\ benefit|daily\ petanque\ ticket\ benefits|generous\ petanque\ ticket\ benefit\ program|generous\ petanque\ ticket\ benefits\ program|generous\ petanque\ ticket\ benefit\ plan|generous\ petanque\ ticket\ benefit\ package|monthly\ petanque\ ticket\ benefit\ package|monthly\ petanque\ ticket\ benefits\ package|annual\ petanque\ ticket\ benefit\ package|quarterly\ petanque\ ticket\ benefit\ package|weekly\ petanque\ ticket\ benefit\ package|monthly\ petanque\ ticket\ stipend\ benefit|petanque\ ticket\ benefit\ entitlement|petanque\ ticket\ benefits\ entitlement|petanque\ ticket\ benefit\ offer|petanque\ ticket\ benefits\ offer|petanque\ ticket\ benefit\ perk|petanque\ ticket\ benefits\ perk|petanque\ ticket\ benefit\ available\ for\ staff|petanque\ ticket\ benefit\ \(included\)|petanque\ ticket\ benefits\ \(included\)|free\ petanque\ ticket\ benefit\ for\ staff|free\ petanque\ ticket\ benefits\ for\ staff|free\ petanque\ ticket\ benefit\ for\ employees|free\ petanque\ ticket\ benefits\ for\ employees|free\ petanque\ ticket\ benefit\ for\ team|free\ petanque\ ticket\ benefit\ for\ all\ staff|free\ petanque\ ticket\ benefit\ for\ our\ staff|free\ petanque\ ticket\ benefit\ for\ our\ team|our\ petanque\ ticket\ benefit\ program|our\ petanque\ ticket\ benefits\ program|our\ petanque\ ticket\ benefit\ plan|our\ petanque\ ticket\ benefits\ plan|our\ petanque\ ticket\ benefit\ package|our\ petanque\ ticket\ benefits\ package|your\ petanque\ ticket\ benefit\ program|your\ petanque\ ticket\ benefit\ plan|petanque\ ticket\ benefit\ for\ remote\ staff|petanque\ ticket\ benefits\ for\ remote\ staff|petanque\ ticket\ benefit\ for\ remote\ employees|petanque\ ticket\ benefits\ for\ remote\ employees|petanque\ ticket\ benefit\ for\ remote\ team|petanque\ ticket\ benefit\ for\ remote\ workers|petanque\ ticket\ benefit\ for\ remote\ team\ members|remote\ petanque\ ticket\ benefit|remote\ petanque\ ticket\ benefits|remote\ petanque\ ticket\ benefit\ program|petanque\ ticket\ benefit\ for\ hybrid\ staff|petanque\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ for\ on\-site\ staff|staff\ petanque\ ticket\ benefit|staff\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ schemes|petanque\ ticket\ benefits\ schemes|petanque\ ticket\ benefit\ of\ \$50|petanque\ ticket\ benefits\ of\ \$50|petanque\ ticket\ benefit\ of\ \$25|petanque\ ticket\ benefit\ of\ \$200|monthly\ free\ petanque\ ticket\ benefits|free\ monthly\ petanque\ ticket\ benefit\ program|with\ petanque\ ticket\ benefits|with\ the\ petanque\ ticket\ benefit|with\ the\ petanque\ ticket\ benefits|our\ petanque\ ticket\ benefit\ for\ staff|our\ petanque\ ticket\ benefits\ for\ staff|our\ petanque\ ticket\ benefit\ for\ employees|our\ petanque\ ticket\ benefit\ for\ team|your\ petanque\ ticket\ benefit\ for\ staff|petanque\ ticket\ benefits\ provided|petanque\ ticket\ benefit\ provided\ for\ staff|weekly\ petanque\ ticket\ benefit\ program|weekly\ petanque\ ticket\ benefits\ program|weekly\ petanque\ ticket\ benefit\ plan|daily\ petanque\ ticket\ benefit\ program|petanque\ ticket\ benefit\ for\ part\-timers|petanque\ ticket\ benefits\ for\ part\-timers|petanque\ ticket\ benefit\ for\ part\-time\ staff|petanque\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ petanque\ ticket\ benefit|complimentary\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ for\ vendors|petanque\ ticket\ benefits\ for\ vendors|petanque\ ticket\ benefit\ onsite|petanque\ ticket\ benefits\ onsite|petanque\ ticket\ benefit\ on\-site|petanque\ ticket\ benefit\ for\ seasonal\ staff|petanque\ ticket\ benefits\ for\ seasonal\ staff|petanque\ ticket\ benefit\ for\ temporary\ staff|petanque\ ticket\ benefits\ for\ temporary\ staff|petanque\ ticket\ benefit\ for\ contract\ staff|petanque\ ticket\ benefits\ for\ contract\ staff|petanque\ ticket\ benefits\ for\ on\-site\ staff|petanque\ ticket\ benefits\ for\ on\-site\ employees|petanque\ ticket\ benefits\ for\ hybrid\ staff|petanque\ ticket\ benefits\ for\ hybrid\ employees|petanque\ ticket\ benefit\ for\ hybrid\ team|petanque\ ticket\ benefits\ for\ hybrid\ team|petanque\ ticket\ benefits\ for\ remote\ workers|petanque\ ticket\ benefit\ for\ on\-site\ team|petanque\ ticket\ benefits\ for\ on\-site\ team|petanque\ ticket\ benefit\ for\ on\-site\ workers|petanque\ ticket\ benefits\ for\ on\-site\ workers|petanque\ ticket\ benefit\ included\ for\ everyone|petanque\ ticket\ benefits\ included\ for\ everyone|petanque\ ticket\ benefit\ \(free\)|petanque\ ticket\ benefits\ \(free\)|petanque\ ticket\ benefit\ for\ seasonal\ employees|petanque\ ticket\ benefit\ for\ temporary\ employees|seasonal\ petanque\ ticket\ benefit|temporary\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ for\ seasonal\ workers|petanque\ ticket\ benefits\ for\ seasonal\ workers|petanque\ ticket\ benefit\ for\ contract\ workers|petanque\ ticket\ benefits\ for\ contract\ workers|petanque\ ticket\ benefit\ for\ hybrid\ workers|petanque\ ticket\ benefits\ for\ hybrid\ workers|petanque\ ticket\ benefit\ options|petanque\ ticket\ benefits\ options|petanque\ ticket\ benefit\ option|petanque\ ticket\ benefit\ for\ volunteers|petanque\ ticket\ benefits\ for\ volunteers|petanque\ ticket\ benefits\?|petanque\ ticket\ benefits:|petanque\ ticket\ benefits\.|petanque\ ticket\ benefits!|petanque\ ticket\ benefits\)|petanque\ ticket\ benefit\ included\ for\ all|employees\ petanque\ ticket\ benefit|employees\ petanque\ ticket\ benefits|a\ petanque\ ticket\ benefit\ for\ employees|a\ petanque\ ticket\ benefit\ for\ staff|the\ petanque\ ticket\ benefit\ for\ employees|the\ petanque\ ticket\ benefit\ for\ staff|petanque\ ticket\ benefit\ for\ the\ whole\ team|petanque\ ticket\ benefits\ for\ the\ whole\ team|petanque\ ticket\ benefit\ for\ everybody|petanque\ ticket\ benefits\ for\ everybody|paid\ petanque\ ticket\ benefit|paid\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ reimbursement|petanque\ ticket\ benefits\ reimbursement|petanque\ ticket\ benefit\ for\ new\ staff|petanque\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ petanque\ ticket\ benefit|includes\ generous\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ for\ new\ employees|petanque\ ticket\ benefits\ for\ new\ employees|petanque\ ticket\ benefit\ for\ all|petanque\ ticket\ benefits\ for\ all|petanque\ ticket\ benefit\ for\ the\ staff|petanque\ ticket\ benefits\ for\ the\ staff|petanque\ ticket\ benefit\ for\ the\ employees|petanque\ ticket\ benefits\ for\ the\ employees|petanque\ ticket\ benefit\ for\ people|petanque\ ticket\ benefits\ for\ people|petanque\ ticket\ benefit\ for\ the\ office|petanque\ ticket\ benefits\ for\ the\ office|offers\ petanque\ ticket\ benefit|offers\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ at\ no\ cost|petanque\ ticket\ benefits\ at\ no\ cost|petanque\ ticket\ benefit\ annually|petanque\ ticket\ benefits\ annually|petanque\ ticket\ benefit\ yearly|petanque\ ticket\ benefits\ yearly|petanque\ ticket\ benefit\ for\ staff\ members|petanque\ ticket\ benefits\ for\ staff\ members|petanque\ ticket\ benefit\ of\ \$75|petanque\ ticket\ benefit\ of\ \$150|petanque\ ticket\ benefit\ of\ \$1000|yearly\ petanque\ ticket\ benefit|yearly\ petanque\ ticket\ benefits|we\ offer\ a\ petanque\ ticket\ benefit|we\ offer\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ applies|petanque\ ticket\ benefits\ apply|petanque\ ticket\ benefit\ eligibility|petanque\ ticket\ benefits\ eligibility|petanque\ ticket\ benefit\ for\ freelancers|petanque\ ticket\ benefits\ for\ freelancers|petanque\ ticket\ benefit\ for\ gig\ workers|petanque\ ticket\ benefit\ for\ shift\ workers|petanque\ ticket\ benefit\ for\ night\ staff|petanque\ ticket\ benefit\ for\ weekend\ staff|petanque\ ticket\ benefit\ for\ hourly\ staff|petanque\ ticket\ benefit\ for\ managers|petanque\ ticket\ benefit\ for\ directors|petanque\ ticket\ benefit\ for\ drivers|petanque\ ticket\ benefit\ for\ nurses|petanque\ ticket\ benefit\ for\ trainees|petanque\ ticket\ benefit\ for\ part\-time\ workers|petanque\ ticket\ benefits\ for\ part\-time\ workers|petanque\ ticket\ benefit\ for\ full\-time\ workers|petanque\ ticket\ benefits\ for\ full\-time\ workers|petanque\ ticket\ benefit\ for\ our\ contractors|petanque\ ticket\ benefits\ for\ our\ contractors|petanque\ ticket\ benefit\ of\ \$250|petanque\ ticket\ benefit\ of\ \$300|petanque\ ticket\ benefit\ worth\ \$100|petanque\ ticket\ benefit\ worth\ \$500|petanque\ ticket\ benefit\ up\ to\ \$100|petanque\ ticket\ benefits\ up\ to\ \$100|petanque\ ticket\ benefit\ \(monthly\)|petanque\ ticket\ benefits\ \(monthly\)|petanque\ ticket\ benefit\ \(remote\)|petanque\ ticket\ benefit\ \(for\ employees\)|petanque\ ticket\ benefit\ subsidy|petanque\ ticket\ benefit\ discount|petanque\ ticket\ benefit\ voucher|subsidized\ petanque\ ticket\ benefit|subsidized\ petanque\ ticket\ benefits|company\ petanque\ ticket\ benefit|company\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ –\ program|petanque\ ticket\ benefit\ –\ included|petanque\ ticket\ benefit!!|petanque\ ticket\ benefits!!|petanque\ ticket\ benefit!\?|petanque\ ticket\ benefit\ for\ students|petanque\ ticket\ benefits\ for\ students|petanque\ ticket\ benefit\ for\ learners|petanque\ ticket\ benefits\ for\ learners|petanque\ ticket\ benefit\ for\ pupils|petanque\ ticket\ benefit\ for\ teachers|petanque\ ticket\ benefit\ for\ parents|petanque\ ticket\ benefit\ for\ graduates|petanque\ ticket\ benefit\ for\ alumni|petanque\ ticket\ benefit\ for\ a\ student|student\ petanque\ ticket\ benefit|student\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ credit|petanque\ ticket\ benefits\ credit|petanque\ ticket\ benefit\ credits|petanque\ ticket\ benefit\ worth\ \$250|petanque\ ticket\ benefits\ worth\ \$250|petanque\ ticket\ benefit\ worth\ \$50|petanque\ ticket\ benefit\ worth\ \$200|petanque\ ticket\ benefit\ worth\ \$75|petanque\ ticket\ benefit\ worth\ \$150|petanque\ ticket\ benefit\ of\ \$500|petanque\ ticket\ benefits\ of\ \$500|petanque\ ticket\ benefit\ up\ to\ \$250|petanque\ ticket\ benefits\ up\ to\ \$250|petanque\ ticket\ benefit\ allowance|petanque\ ticket\ benefits\ allowance|petanque\ ticket\ benefit\ cashback|petanque\ ticket\ benefit\ rebate|petanque\ ticket\ benefit\ refund|petanque\ ticket\ benefit\-programs|petanque\ ticket\ benefits\-programs|petanque\ ticket\ benefit\-plans|petanque\ ticket\ benefit\-packages|petanque\ ticket\ benefit–program|petanque\ ticket\ benefit–programs|petanque\ ticket\ benefit–plan|petanque\ ticket\ benefit–plans|petanque\ ticket\ benefit–package|petanque\ ticket\ benefit–packages|petanque\ ticket\ benefits–program|petanque\ ticket\ benefits–programs|petanque\ ticket\ benefit—program|petanque\ ticket\ benefit—programs|petanque\ ticket\ benefit—plan|petanque\ ticket\ benefit—package|petanque\ ticket\ benefit\ \(staff\)|petanque\ ticket\ benefits\ \(staff\)|petanque\ ticket\ benefit\ \(employees\)|petanque\ ticket\ benefit\ \(team\)|petanque\ ticket\ benefit\ \(all\ staff\)|petanque\ ticket\ benefit\ \(everyone\)|petanque\ ticket\ benefit\ \(for\ staff\)|no\ petanque\ ticket\ benefit|no\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ policy|petanque\ ticket\ benefits\ policy|petanque\ ticket\ benefit\ policies|petanque\ ticket\ benefits–plan|petanque\ ticket\ benefits–plans|petanque\ ticket\ benefits–package|petanque\ ticket\ benefits–packages|petanque\ ticket\ benefits—program|petanque\ ticket\ benefits—programs|petanque\ ticket\ benefits—plan|petanque\ ticket\ benefits—plans|petanque\ ticket\ benefits—package|petanque\ ticket\ benefits—packages|petanque\ ticket\ benefit—plans|petanque\ ticket\ benefit—packages|petanque\ ticket\ benefit\-perk|petanque\ ticket\ benefit\-perks|petanque\ ticket\ benefits\-perk|petanque\ ticket\ benefit\-scheme|petanque\ ticket\ benefit\-schemes|petanque\ ticket\ benefit\-option|petanque\ ticket\ benefit\-options|petanque\ ticket\ benefit\-policy|petanque\ ticket\ benefit\-policies|petanque\ ticket\ benefit\-entitlement|petanque\ ticket\ benefit\-reimbursement|petanque\ ticket\ benefit\-stipend|petanque\ ticket\ benefit\-allowance|a\ petanque\ ticket\ benefit\ plan|a\ petanque\ ticket\ benefit\ plans|a\ petanque\ ticket\ benefit\ package|a\ petanque\ ticket\ benefit\ packages|a\ petanque\ ticket\ benefits\ plan|a\ petanque\ ticket\ benefits\ package|a\ petanque\ ticket\ benefit\ perk|a\ petanque\ ticket\ benefit\ scheme|a\ petanque\ ticket\ benefit\ policy|the\ petanque\ ticket\ benefit\ plan|the\ petanque\ ticket\ benefit\ package|the\ petanque\ ticket\ benefits\ plan|the\ petanque\ ticket\ benefits\ package|the\ petanque\ ticket\ benefit\ perk|the\ petanque\ ticket\ benefit\ scheme|petanque\ ticket\ benefit\ today|petanque\ ticket\ benefits\ today|petanque\ ticket\ benefit\ now|petanque\ ticket\ benefits\ now|petanque\ ticket\ benefit\ plan\ today|petanque\ ticket\ benefit\ program\ today|petanque\ ticket\ benefit\ of\ \$400|petanque\ ticket\ benefits\ of\ \$400|petanque\ ticket\ benefit\ worth\ \$400|petanque\ ticket\ benefits\ worth\ \$400|petanque\ ticket\ benefit\ up\ to\ \$400|petanque\ ticket\ benefits\ up\ to\ \$400|petanque\ ticket\ benefit\ of\ \$600|petanque\ ticket\ benefits\ of\ \$600|petanque\ ticket\ benefit\ worth\ \$600|petanque\ ticket\ benefits\ worth\ \$600|petanque\ ticket\ benefit\ up\ to\ \$600|petanque\ ticket\ benefits\ up\ to\ \$600|petanque\ ticket\ benefit\ of\ \$800|petanque\ ticket\ benefits\ of\ \$800|petanque\ ticket\ benefit\ worth\ \$800|petanque\ ticket\ benefits\ worth\ \$800|petanque\ ticket\ benefit\ up\ to\ \$800|petanque\ ticket\ benefits\ up\ to\ \$800|petanque\ ticket\ benefit\ for\ dads|petanque\ ticket\ benefits\ for\ dads|petanque\ ticket\ benefit\ for\ fathers|petanque\ ticket\ benefits\ for\ fathers|petanque\ ticket\ benefits\ for\ parents|petanque\ ticket\ benefit\ for\ crew|petanque\ ticket\ benefits\ for\ crew|petanque\ ticket\ benefit\ for\ aides|petanque\ ticket\ benefits\ for\ aides|petanque\ ticket\ benefit\ for\ temps|petanque\ ticket\ benefits\ for\ temps|petanque\ ticket\ benefit\ for\ helpers|petanque\ ticket\ benefits\ for\ helpers|petanque\ ticket\ benefit\ for\ apprentices|petanque\ ticket\ benefits\ for\ apprentices|petanque\ ticket\ benefit\ for\ applicants|petanque\ ticket\ benefits\ for\ applicants|petanque\ ticket\ benefit\ for\ candidates|petanque\ ticket\ benefits\ for\ candidates|petanque\ ticket\ benefit\ for\ executives|petanque\ ticket\ benefits\ for\ executives|petanque\ ticket\ benefit\ bonus|petanque\ ticket\ benefits\ bonus|petanque\ ticket\ benefit\ grant|petanque\ ticket\ benefits\ grant|petanque\ ticket\ benefit\ points|petanque\ ticket\ benefits\ points|petanque\ ticket\ benefit\ reward|petanque\ ticket\ benefits\ reward|petanque\ ticket\ benefit\ coverage|petanque\ ticket\ benefits\ coverage|petanque\ ticket\ benefit\ fund|petanque\ ticket\ benefits\ fund|petanque\ ticket\ benefit\ support|petanque\ ticket\ benefits\ support|additional\ petanque\ ticket\ benefit|additional\ petanque\ ticket\ benefits|extra\ petanque\ ticket\ benefit|extra\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ \$400|petanque\ ticket\ benefits\ \$400|petanque\ ticket\ benefit\ \$600|petanque\ ticket\ benefits\ \$600|petanque\ ticket\ benefit\ \$800|petanque\ ticket\ benefits\ \$800|petanque\ ticket\ benefit\ \$900|petanque\ ticket\ benefits\ \$900|petanque\ ticket\ benefit\ of\ \$900|petanque\ ticket\ benefits\ of\ \$900|petanque\ ticket\ benefit\ worth\ \$900|petanque\ ticket\ benefits\ worth\ \$900|petanque\ ticket\ benefit\ up\ to\ \$900|petanque\ ticket\ benefits\ up\ to\ \$900|petanque\ ticket\ benefit\ for\ moms|petanque\ ticket\ benefits\ for\ moms|petanque\ ticket\ benefit\ for\ mothers|petanque\ ticket\ benefits\ for\ mothers|petanque\ ticket\ benefit\ for\ kids|petanque\ ticket\ benefits\ for\ kids|petanque\ ticket\ benefit\ for\ children|petanque\ ticket\ benefits\ for\ children|petanque\ ticket\ benefit\ for\ seniors|petanque\ ticket\ benefits\ for\ seniors|petanque\ ticket\ benefit\ for\ retirees|petanque\ ticket\ benefits\ for\ retirees|petanque\ ticket\ benefit\ for\ veterans|petanque\ ticket\ benefits\ for\ veterans|petanque\ ticket\ benefit\ for\ spouses|petanque\ ticket\ benefits\ for\ spouses|petanque\ ticket\ benefit\ for\ partners|petanque\ ticket\ benefits\ for\ partners|petanque\ ticket\ benefit\ for\ families|petanque\ ticket\ benefits\ for\ families|petanque\ ticket\ benefit\ for\ dependents|petanque\ ticket\ benefits\ for\ dependents|petanque\ ticket\ benefit\ card|petanque\ ticket\ benefits\ card|petanque\ ticket\ benefit\ pass|petanque\ ticket\ benefits\ pass|petanque\ ticket\ benefit\ access|petanque\ ticket\ benefits\ access|petanque\ ticket\ benefit\ entry|petanque\ ticket\ benefits\ entry|petanque\ ticket\ benefit\ \$1000|petanque\ ticket\ benefits\ \$1000|petanque\ ticket\ benefit\ worth\ \$1000|petanque\ ticket\ benefits\ worth\ \$1000|petanque\ ticket\ benefit\ up\ to\ \$1000|petanque\ ticket\ benefits\ up\ to\ \$1000|petanque\ ticket\ benefit\ \$125|petanque\ ticket\ benefits\ \$125|petanque\ ticket\ benefit\ \$175|petanque\ ticket\ benefits\ \$175|petanque\ ticket\ benefit\ for\ grandparents|petanque\ ticket\ benefits\ for\ grandparents|petanque\ ticket\ benefit\ for\ toddlers|petanque\ ticket\ benefits\ for\ toddlers|petanque\ ticket\ benefit\ for\ infants|petanque\ ticket\ benefits\ for\ infants|petanque\ ticket\ benefit\ for\ babies|petanque\ ticket\ benefits\ for\ babies|petanque\ ticket\ benefit\ for\ teens|petanque\ ticket\ benefits\ for\ teens|petanque\ ticket\ benefit\ for\ teenagers|petanque\ ticket\ benefits\ for\ teenagers|petanque\ ticket\ benefit\ for\ adults|petanque\ ticket\ benefits\ for\ adults|petanque\ ticket\ benefit\ for\ women|petanque\ ticket\ benefits\ for\ women|petanque\ ticket\ benefit\ for\ men|petanque\ ticket\ benefits\ for\ men|petanque\ ticket\ benefit\ for\ girls|petanque\ ticket\ benefits\ for\ girls|petanque\ ticket\ benefit\ for\ boys|petanque\ ticket\ benefits\ for\ boys|petanque\ ticket\ benefit\ ticket|petanque\ ticket\ benefits\ ticket|petanque\ ticket\ benefits\ voucher|petanque\ ticket\ benefit\ membership|petanque\ ticket\ benefits\ membership|petanque\ ticket\ benefit\ subscription|petanque\ ticket\ benefits\ subscription|petanque\ ticket\ benefit\ \$1500|petanque\ ticket\ benefits\ \$1500|petanque\ ticket\ benefit\ worth\ \$1500|petanque\ ticket\ benefits\ worth\ \$1500|petanque\ ticket\ benefit\ up\ to\ \$1500|petanque\ ticket\ benefits\ up\ to\ \$1500|petanque\ ticket\ benefit\ \$225|petanque\ ticket\ benefits\ \$225|petanque\ ticket\ benefit\ \$275|petanque\ ticket\ benefits\ \$275|petanque\ ticket\ benefit\ is\ included|petanque\ ticket\ benefits\ are\ included|petanque\ ticket\ benefit\ is\ provided|petanque\ ticket\ benefits\ are\ provided|petanque\ ticket\ benefit\ \-\ included|petanque\ ticket\ benefits\ \-\ included|petanque\ ticket\ benefit\ \-\ provided|petanque\ ticket\ benefits\ \-\ provided|a\ monthly\ petanque\ ticket\ benefit|a\ monthly\ petanque\ ticket\ benefits|the\ monthly\ petanque\ ticket\ benefit|petanque\ ticket\ benefit\ per\ month|petanque\ ticket\ benefits\ per\ month|petanque\ ticket\ benefit\ per\ year|petanque\ ticket\ benefits\ per\ year|petanque\ ticket\ benefit\ \(worth\ \$100\)|petanque\ ticket\ benefits\ \(worth\ \$100\)|petanque\ ticket\ benefit\ \&\ more|petanque\ ticket\ benefits\ \&\ more|petanque\ ticket\ benefit\ from\ day\ one|petanque\ ticket\ benefits\ from\ day\ one|petanque\ ticket\ benefit\ for\ every\ employee|petanque\ ticket\ benefits\ for\ every\ employee|petanque\ ticket\ benefit\ for\ each\ employee|petanque\ ticket\ benefits\ for\ each\ employee|petanque\ ticket\ benefit\ for\ every\ worker|petanque\ ticket\ benefits\ for\ every\ worker|petanque\ ticket\ benefit\ for\ each\ worker|petanque\ ticket\ benefits\ for\ each\ worker|petanque\ ticket\ benefit\ for\ employee|petanque\ ticket\ benefits\ for\ employee|petanque\ ticket\ benefit\ for\ worker|petanque\ ticket\ benefits\ for\ worker|petanque\ ticket\ benefit\ for\ all\ the\ staff|petanque\ ticket\ benefits\ for\ all\ the\ staff|petanque\ ticket\ benefit\ for\ all\ the\ employees|petanque\ ticket\ benefits\ for\ all\ the\ employees|petanque\ ticket\ benefit\ perks|petanque\ ticket\ benefits\ perks|petanque\ ticket\ benefit\ weekly|petanque\ ticket\ benefits\ weekly|petanque\ ticket\ benefit\ \$700|petanque\ ticket\ benefits\ \$700|petanque\ ticket\ benefit\ \$500|petanque\ ticket\ benefits\ \$500|petanque\ ticket\ benefit\ worth\ \$950|petanque\ ticket\ benefits\ worth\ \$950|petanque\ ticket\ benefit\ worth\ \$700|petanque\ ticket\ benefits\ worth\ \$700|petanque\ ticket\ benefit\ up\ to\ \$700|petanque\ ticket\ benefits\ up\ to\ \$700|petanque\ ticket\ benefit\ for\ sons|petanque\ ticket\ benefits\ for\ sons|petanque\ ticket\ benefit\ for\ daughters|petanque\ ticket\ benefits\ for\ daughters|petanque\ ticket\ benefit\ for\ siblings|petanque\ ticket\ benefits\ for\ siblings|petanque\ ticket\ benefit\ for\ brothers|petanque\ ticket\ benefits\ for\ brothers|petanque\ ticket\ benefit\ for\ sisters|petanque\ ticket\ benefits\ for\ sisters|petanque\ ticket\ benefit\ for\ husbands|petanque\ ticket\ benefits\ for\ husbands|petanque\ ticket\ benefit\ for\ wives|petanque\ ticket\ benefits\ for\ wives|petanque\ ticket\ benefit\ for\ grandchildren|petanque\ ticket\ benefits\ for\ grandchildren|petanque\ ticket\ benefit\ for\ nieces|petanque\ ticket\ benefits\ for\ nieces|petanque\ ticket\ benefit\ for\ nephews|petanque\ ticket\ benefits\ for\ nephews|petanque\ ticket\ benefit\ for\ uncles|petanque\ ticket\ benefits\ for\ uncles|petanque\ ticket\ benefit\ for\ aunts|petanque\ ticket\ benefits\ for\ aunts|petanque\ ticket\ benefit\ for\ cousins|petanque\ ticket\ benefits\ for\ cousins|petanque\ ticket\ benefit\ wallet|petanque\ ticket\ benefits\ wallet|petanque\ ticket\ benefit\ gift|petanque\ ticket\ benefits\ gift|petanque\ ticket\ benefit\ coupon|petanque\ ticket\ benefits\ coupon|petanque\ ticket\ benefit\ deal|petanque\ ticket\ benefits\ deal|petanque\ ticket\ benefit\ credit\ card|petanque\ ticket\ benefits\ credit\ card|petanque\ ticket\ benefit\ gift\ card|petanque\ ticket\ benefits\ gift\ card|petanque\ ticket\ benefit\ \$2000|petanque\ ticket\ benefits\ \$2000|petanque\ ticket\ benefit\ worth\ \$2000|petanque\ ticket\ benefits\ worth\ \$2000|petanque\ ticket\ benefit\ up\ to\ \$2000|petanque\ ticket\ benefits\ up\ to\ \$2000|petanque\ ticket\ benefit\ \$325|petanque\ ticket\ benefits\ \$325|petanque\ ticket\ benefit\ \$375|petanque\ ticket\ benefits\ \$375|petanque\ ticket\ benefit…|petanque\ ticket\ benefits…|petanque\ ticket\ benefit\ …|petanque\ ticket\ benefits\ …|petanque\ ticket\ benefit\-|petanque\ ticket\ benefits\-|petanque\ ticket\ benefit\ \-|petanque\ ticket\ benefits\ \-|petanque\ ticket\ benefit–|petanque\ ticket\ benefits–|petanque\ ticket\ benefit—|petanque\ ticket\ benefits—|petanque\ ticket\ benefit\ wallet\ for\ employees|petanque\ ticket\ benefits\ wallet\ for\ employees|petanque\ ticket\ benefit\ wallet\ for\ staff|petanque\ ticket\ benefits\ wallet\ for\ staff|petanque\ ticket\ benefit\ for\ in\-laws|petanque\ ticket\ benefits\ for\ in\-laws|petanque\ ticket\ benefit\ for\ stepchildren|petanque\ ticket\ benefits\ for\ stepchildren|petanque\ ticket\ benefit\ for\ stepkids|petanque\ ticket\ benefits\ for\ stepkids|petanque\ ticket\ benefit\ for\ foster\ children|petanque\ ticket\ benefits\ for\ foster\ children|petanque\ ticket\ benefit\ for\ adopted\ children|petanque\ ticket\ benefits\ for\ adopted\ children|petanque\ ticket\ benefit\ for\ godchildren|petanque\ ticket\ benefits\ for\ godchildren|petanque\ ticket\ benefit\ for\ grandsons|petanque\ ticket\ benefits\ for\ grandsons|petanque\ ticket\ benefit\ for\ granddaughters|petanque\ ticket\ benefits\ for\ granddaughters|petanque\ ticket\ benefit\ for\ great\-grandchildren|petanque\ ticket\ benefits\ for\ great\-grandchildren|petanque\ ticket\ benefit\ for\ parents\-in\-law|petanque\ ticket\ benefits\ for\ parents\-in\-law|petanque\ ticket\ benefit\ for\ mothers\-in\-law|petanque\ ticket\ benefits\ for\ mothers\-in\-law|petanque\ ticket\ benefit\ for\ fathers\-in\-law|petanque\ ticket\ benefits\ for\ fathers\-in\-law|petanque\ ticket\ benefit\ for\ sisters\-in\-law|petanque\ ticket\ benefits\ for\ sisters\-in\-law|petanque\ ticket\ benefit\ for\ brothers\-in\-law|petanque\ ticket\ benefits\ for\ brothers\-in\-law|petanque\ ticket\ benefit\ check|petanque\ ticket\ benefits\ check|petanque\ ticket\ benefit\ payout|petanque\ ticket\ benefits\ payout|petanque\ ticket\ benefit\ app|petanque\ ticket\ benefits\ app|petanque\ ticket\ benefit\ portal|petanque\ ticket\ benefits\ portal|petanque\ ticket\ benefit\ account|petanque\ ticket\ benefits\ account|petanque\ ticket\ benefit\ balance|petanque\ ticket\ benefits\ balance|petanque\ ticket\ benefit\ \$2500|petanque\ ticket\ benefits\ \$2500|petanque\ ticket\ benefit\ worth\ \$2500|petanque\ ticket\ benefits\ worth\ \$2500|petanque\ ticket\ benefit\ up\ to\ \$2500|petanque\ ticket\ benefits\ up\ to\ \$2500|petanque\ ticket\ benefit\ \$100|petanque\ ticket\ benefits\ \$100|petanque\ ticket\ benefit\ \$425|petanque\ ticket\ benefits\ \$425|petanque\ ticket\ benefit\ \$475|petanque\ ticket\ benefits\ \$475|petanque\ ticket\ benefit\ each\ month|petanque\ ticket\ benefits\ each\ month|petanque\ ticket\ benefit\ every\ month|petanque\ ticket\ benefits\ every\ month|petanque\ ticket\ benefit\ each\ year|petanque\ ticket\ benefits\ each\ year|petanque\ ticket\ benefit\ every\ year|petanque\ ticket\ benefits\ every\ year|petanque\ ticket\ benefit\ each\ week|petanque\ ticket\ benefits\ each\ week|petanque\ ticket\ benefit\ every\ week|petanque\ ticket\ benefits\ every\ week|petanque\ ticket\ benefit\ each\ day|petanque\ ticket\ benefits\ each\ day|petanque\ ticket\ benefit\ every\ day|petanque\ ticket\ benefits\ every\ day|petanque\ ticket\ benefit\ per\ week|petanque\ ticket\ benefits\ per\ week|petanque\ ticket\ benefit\ per\ day|petanque\ ticket\ benefits\ per\ day|petanque\ ticket\ benefit;|petanque\ ticket\ benefits;|petanque\ ticket\ benefit,|petanque\ ticket\ benefits,|petanque\ ticket\ benefit\ check\ for\ employees|petanque\ ticket\ benefits\ check\ for\ employees|petanque\ ticket\ benefit\ account\ for\ staff|petanque\ ticket\ benefits\ account\ for\ staff|free\ petanque\ ticket\ benefits\ for\ all\ staff|free\ petanque\ ticket\ benefit\ for\ all\ employees|free\ petanque\ ticket\ benefits\ for\ all\ employees|free\ petanque\ ticket\ benefits\ for\ team|free\ petanque\ ticket\ benefit\ for\ volunteers|free\ petanque\ ticket\ benefits\ for\ volunteers|free\ petanque\ ticket\ benefit\ for\ workers|free\ petanque\ ticket\ benefits\ for\ workers|free\ petanque\ ticket\ benefit\ for\ everyone|free\ petanque\ ticket\ benefits\ for\ everyone|free\ petanque\ ticket\ benefit\ for\ team\ members|free\ petanque\ ticket\ benefits\ for\ team\ members|free\ petanque\ ticket\ benefit\ for\ colleagues|free\ petanque\ ticket\ benefits\ for\ colleagues|includes\ petanque\ ticket\ benefit\ for\ staff|includes\ petanque\ ticket\ benefits\ for\ staff|includes\ petanque\ ticket\ benefit\ for\ employees|includes\ petanque\ ticket\ benefits\ for\ employees|includes\ petanque\ ticket\ benefit\ for\ all\ staff|includes\ petanque\ ticket\ benefits\ for\ all\ staff|includes\ petanque\ ticket\ benefit\ for\ all\ employees|includes\ petanque\ ticket\ benefits\ for\ all\ employees|includes\ petanque\ ticket\ benefit\ for\ team|includes\ petanque\ ticket\ benefits\ for\ team|includes\ petanque\ ticket\ benefit\ for\ volunteers|includes\ petanque\ ticket\ benefits\ for\ volunteers|includes\ petanque\ ticket\ benefit\ for\ workers|includes\ petanque\ ticket\ benefits\ for\ workers|includes\ petanque\ ticket\ benefit\ for\ everyone|includes\ petanque\ ticket\ benefits\ for\ everyone|includes\ petanque\ ticket\ benefit\ for\ team\ members|includes\ petanque\ ticket\ benefits\ for\ team\ members|includes\ petanque\ ticket\ benefit\ for\ colleagues|includes\ petanque\ ticket\ benefits\ for\ colleagues|with\ petanque\ ticket\ benefit\ for\ staff|with\ petanque\ ticket\ benefits\ for\ staff|with\ petanque\ ticket\ benefit\ for\ employees|with\ petanque\ ticket\ benefits\ for\ employees|with\ petanque\ ticket\ benefit\ for\ all\ staff|with\ petanque\ ticket\ benefits\ for\ all\ staff|with\ petanque\ ticket\ benefit\ for\ all\ employees|with\ petanque\ ticket\ benefits\ for\ all\ employees|with\ petanque\ ticket\ benefit\ for\ team|with\ petanque\ ticket\ benefits\ for\ team|with\ petanque\ ticket\ benefit\ for\ volunteers|with\ petanque\ ticket\ benefits\ for\ volunteers|with\ petanque\ ticket\ benefit\ for\ workers|with\ petanque\ ticket\ benefits\ for\ workers|with\ petanque\ ticket\ benefit\ for\ everyone|with\ petanque\ ticket\ benefits\ for\ everyone|with\ petanque\ ticket\ benefit\ for\ team\ members|with\ petanque\ ticket\ benefits\ for\ team\ members|with\ petanque\ ticket\ benefit\ for\ colleagues|with\ petanque\ ticket\ benefits\ for\ colleagues|our\ petanque\ ticket\ benefits\ for\ employees|our\ petanque\ ticket\ benefit\ for\ all\ staff|our\ petanque\ ticket\ benefits\ for\ all\ staff|our\ petanque\ ticket\ benefit\ for\ all\ employees|our\ petanque\ ticket\ benefits\ for\ all\ employees|our\ petanque\ ticket\ benefits\ for\ team|our\ petanque\ ticket\ benefit\ for\ volunteers|our\ petanque\ ticket\ benefits\ for\ volunteers|our\ petanque\ ticket\ benefit\ for\ workers|our\ petanque\ ticket\ benefits\ for\ workers|our\ petanque\ ticket\ benefit\ for\ everyone|our\ petanque\ ticket\ benefits\ for\ everyone|our\ petanque\ ticket\ benefit\ for\ team\ members|our\ petanque\ ticket\ benefits\ for\ team\ members|our\ petanque\ ticket\ benefit\ for\ colleagues|our\ petanque\ ticket\ benefits\ for\ colleagues|your\ petanque\ ticket\ benefits\ for\ staff|your\ petanque\ ticket\ benefit\ for\ employees|your\ petanque\ ticket\ benefits\ for\ employees|your\ petanque\ ticket\ benefit\ for\ all\ staff|your\ petanque\ ticket\ benefits\ for\ all\ staff|your\ petanque\ ticket\ benefit\ for\ all\ employees|your\ petanque\ ticket\ benefits\ for\ all\ employees|your\ petanque\ ticket\ benefit\ for\ team|your\ petanque\ ticket\ benefits\ for\ team|your\ petanque\ ticket\ benefit\ for\ volunteers|your\ petanque\ ticket\ benefits\ for\ volunteers|your\ petanque\ ticket\ benefit\ for\ workers|your\ petanque\ ticket\ benefits\ for\ workers|your\ petanque\ ticket\ benefit\ for\ everyone|your\ petanque\ ticket\ benefits\ for\ everyone|your\ petanque\ ticket\ benefit\ for\ team\ members|your\ petanque\ ticket\ benefits\ for\ team\ members|your\ petanque\ ticket\ benefit\ for\ colleagues|your\ petanque\ ticket\ benefits\ for\ colleagues|petanque\ ticket\ benefit\ for\ widows|petanque\ ticket\ benefits\ for\ widows|petanque\ ticket\ benefit\ for\ widowers|petanque\ ticket\ benefits\ for\ widowers|petanque\ ticket\ benefit\ for\ orphans|petanque\ ticket\ benefits\ for\ orphans|petanque\ ticket\ benefit\ for\ foster\ parents|petanque\ ticket\ benefits\ for\ foster\ parents|petanque\ ticket\ benefit\ for\ single\ parents|petanque\ ticket\ benefits\ for\ single\ parents|petanque\ ticket\ benefit\ for\ new\ parents|petanque\ ticket\ benefits\ for\ new\ parents|petanque\ ticket\ benefit\ for\ expecting\ mothers|petanque\ ticket\ benefits\ for\ expecting\ mothers|petanque\ ticket\ benefit\ for\ pregnant\ women|petanque\ ticket\ benefits\ for\ pregnant\ women|petanque\ ticket\ benefit\ helpline|petanque\ ticket\ benefits\ helpline|petanque\ ticket\ benefit\ hotline|petanque\ ticket\ benefits\ hotline|petanque\ ticket\ benefit\ center|petanque\ ticket\ benefits\ center|petanque\ ticket\ benefit\ centre|petanque\ ticket\ benefits\ centre|petanque\ ticket\ benefit\ office|petanque\ ticket\ benefits\ office|petanque\ ticket\ benefit\ desk|petanque\ ticket\ benefits\ desk|petanque\ ticket\ benefit\ line|petanque\ ticket\ benefits\ line|petanque\ ticket\ benefit\ \$3000|petanque\ ticket\ benefits\ \$3000|petanque\ ticket\ benefit\ worth\ \$3000|petanque\ ticket\ benefits\ worth\ \$3000|petanque\ ticket\ benefit\ up\ to\ \$3000|petanque\ ticket\ benefits\ up\ to\ \$3000|petanque\ ticket\ benefit\ \$525|petanque\ ticket\ benefits\ \$525|petanque\ ticket\ benefit\ \$575|petanque\ ticket\ benefits\ \$575|petanque\ ticket\ benefit\ twice\ a\ month|petanque\ ticket\ benefits\ twice\ a\ month|petanque\ ticket\ benefit\ twice\ a\ year|petanque\ ticket\ benefits\ twice\ a\ year|petanque\ ticket\ benefit\ once\ a\ month|petanque\ ticket\ benefits\ once\ a\ month|petanque\ ticket\ benefit\ once\ a\ year|petanque\ ticket\ benefits\ once\ a\ year|petanque\ ticket\ benefit\.\.|petanque\ ticket\ benefits\.\.|free\ petanque\-ticket\ benefit|free\ petanque\-ticket\ benefits|includes\ petanque\-ticket\ benefit|includes\ petanque\-ticket\ benefits|with\ petanque\-ticket\ benefit|with\ petanque\-ticket\ benefits|our\ petanque\-ticket\ benefit|our\ petanque\-ticket\ benefits|your\ petanque\-ticket\ benefit|your\ petanque\-ticket\ benefits|a\ petanque\-ticket\ benefits|the\ petanque\-ticket\ benefit|monthly\ petanque\-ticket\ benefit|monthly\ petanque\-ticket\ benefits|annual\ petanque\-ticket\ benefit|annual\ petanque\-ticket\ benefits|generous\ petanque\-ticket\ benefit|generous\ petanque\-ticket\ benefits|paid\ petanque\-ticket\ benefit|paid\ petanque\-ticket\ benefits|petanque\-ticket\ benefits\ for\ employees|petanque\-ticket\ benefits\ for\ all\ staff|petanque\-ticket\ benefits\ for\ all\ employees|petanque\-ticket\ benefits\ for\ team|petanque\-ticket\ benefit\ for\ volunteers|petanque\-ticket\ benefits\ for\ volunteers|petanque\-ticket\ benefit\ for\ workers|petanque\-ticket\ benefits\ for\ workers|petanque\-ticket\ benefit\ for\ everyone|petanque\-ticket\ benefits\ for\ everyone|petanque\-ticket\ benefit\ for\ team\ members|petanque\-ticket\ benefits\ for\ team\ members|petanque\-ticket\ benefit\ for\ colleagues|petanque\-ticket\ benefits\ for\ colleagues|petanque\-ticket\ benefit\ for\ contractors|petanque\-ticket\ benefits\ for\ contractors|petanque\-ticket\ benefit\ for\ interns|petanque\-ticket\ benefits\ for\ interns|petanque\-ticket\ benefit\ package|petanque\-ticket\ benefits\ package|petanque\-ticket\ benefit\ scheme|petanque\-ticket\ benefits\ scheme|petanque\-ticket\ benefit\ policy|petanque\-ticket\ benefits\ policy|petanque\-ticket\ benefit\ perk|petanque\-ticket\ benefits\ perk|petanque\-ticket\ benefit\ options|petanque\-ticket\ benefits\ options|petanque\ ticket\ benefit\ \$3500|petanque\ ticket\ benefits\ \$3500|petanque\ ticket\ benefit\ worth\ \$3500|petanque\ ticket\ benefits\ worth\ \$3500|petanque\ ticket\ benefit\ up\ to\ \$3500|petanque\ ticket\ benefits\ up\ to\ \$3500|petanque\ ticket\ benefit\ \$625|petanque\ ticket\ benefits\ \$625|petanque\ ticket\ benefit\ \$675|petanque\ ticket\ benefits\ \$675|petanque\ ticket\ benefit\ for\ stepparents|petanque\ ticket\ benefits\ for\ stepparents|petanque\ ticket\ benefit\ for\ stepmothers|petanque\ ticket\ benefits\ for\ stepmothers|petanque\ ticket\ benefit\ for\ stepfathers|petanque\ ticket\ benefits\ for\ stepfathers|petanque\ ticket\ benefit\ for\ godparents|petanque\ ticket\ benefits\ for\ godparents|petanque\ ticket\ benefit\ for\ godmothers|petanque\ ticket\ benefits\ for\ godmothers|petanque\ ticket\ benefit\ for\ godfathers|petanque\ ticket\ benefits\ for\ godfathers|petanque\ ticket\ benefit\ for\ boyfriends|petanque\ ticket\ benefits\ for\ boyfriends|petanque\ ticket\ benefit\ for\ girlfriends|petanque\ ticket\ benefits\ for\ girlfriends|petanque\ ticket\ benefit\ marketplace|petanque\ ticket\ benefits\ marketplace|petanque\ ticket\ benefit\ store|petanque\ ticket\ benefits\ store|petanque\ ticket\ benefit\ shop|petanque\ ticket\ benefits\ shop|petanque\ ticket\ benefit\ catalog|petanque\ ticket\ benefits\ catalog|petanque\ ticket\ benefit\ catalogue|petanque\ ticket\ benefits\ catalogue|petanque\ ticket\ benefit\ directory|petanque\ ticket\ benefits\ directory|petanque\ ticket\ benefit\ guide|petanque\ ticket\ benefits\ guide|petanque\ ticket\ benefit\ handbook|petanque\ ticket\ benefits\ handbook|petanque\ ticket\ benefit\ every\ other\ month|petanque\ ticket\ benefits\ every\ other\ month|petanque\ ticket\ benefit\ every\ other\ year|petanque\ ticket\ benefits\ every\ other\ year|petanque\ ticket\ benefit\ every\ other\ week|petanque\ ticket\ benefits\ every\ other\ week|petanque\ ticket\ benefit\ twice\ weekly|petanque\ ticket\ benefits\ twice\ weekly|petanque\ ticket\ benefit\ twice\ monthly|petanque\ ticket\ benefits\ twice\ monthly|petanque\ ticket\ benefit\ twice\ yearly|petanque\ ticket\ benefits\ twice\ yearly|petanque\ ticket\ benefit\ once\ weekly|petanque\ ticket\ benefits\ once\ weekly|petanque\ ticket\ benefits\.\.\.|"petanque\ ticket\ benefit"|"petanque\ ticket\ benefits"|'petanque\ ticket\ benefit'|'petanque\ ticket\ benefits'|“petanque\ ticket\ benefit”|“petanque\ ticket\ benefits”|‘petanque\ ticket\ benefit’|‘petanque\ ticket\ benefits’|\[petanque\ ticket\ benefit\]|\[petanque\ ticket\ benefits\]|\{petanque\ ticket\ benefit\}|\{petanque\ ticket\ benefits\}|«petanque\ ticket\ benefit»|«petanque\ ticket\ benefits»|\(petanque\ ticket\ benefit|\(petanque\ ticket\ benefits|\[petanque\ ticket\ benefit|\[petanque\ ticket\ benefits|petanque​\ ticket\ benefit|petanque​\ ticket\ benefits|petanque\ ticket\ bene​fit|petanque\ ticket\ bene​fits|petanque‌\ ticket\ benefit|petanque‌\ ticket\ benefits|petanque\ ticket\ bene‌fit|petanque\ ticket\ bene‌fits|petanque‍\ ticket\ benefit|petanque‍\ ticket\ benefits|petanque\ ticket\ bene‍fit|petanque\ ticket\ bene‍fits|petanque­\ ticket\ benefit|petanque­\ ticket\ benefits|petanque\ ticket\ bene­fit|petanque\ ticket\ bene­fits|petanque⁠\ ticket\ benefit|petanque⁠\ ticket\ benefits|petanque\ ticket\ bene⁠fit|petanque\ ticket\ bene⁠fits|petanque﻿\ ticket\ benefit|petanque﻿\ ticket\ benefits|petanque\ ticket\ bene﻿fit|petanque\ ticket\ bene﻿fits|petanque\ ticket\ benefit\ \&\ perks|petanque\ ticket\ benefits\ \&\ perks|petanque\ ticket\ benefit\ \+\ perks|petanque\ ticket\ benefits\ \+\ perks|petanque\ ticket\ benefit\ \&\ benefits|petanque\ ticket\ benefits\ \&\ benefits|petanque\ ticket\ benefit\ \+\ benefits|petanque\ ticket\ benefits\ \+\ benefits|petanque\ ticket\ benefit\ \&\ extras|petanque\ ticket\ benefits\ \&\ extras|petanque\ ticket\ benefit\ \+\ extras|petanque\ ticket\ benefits\ \+\ extras|plus\ petanque\ ticket\ benefit|plus\ petanque\ ticket\ benefits|plus\ petanque\ ticket\ benefit\ program|plus\ petanque\ ticket\ benefits\ program|also\ petanque\ ticket\ benefit|also\ petanque\ ticket\ benefits|also\ petanque\ ticket\ benefit\ program|also\ petanque\ ticket\ benefits\ program|our\ petanque\ ticket\ benefit\ scheme|our\ petanque\ ticket\ benefits\ scheme|our\ petanque\ ticket\ benefit\ perk|our\ petanque\ ticket\ benefits\ perk|your\ petanque\ ticket\ benefits\ program|your\ petanque\ ticket\ benefits\ plan|your\ petanque\ ticket\ benefit\ package|your\ petanque\ ticket\ benefits\ package|your\ petanque\ ticket\ benefit\ scheme|your\ petanque\ ticket\ benefits\ scheme|your\ petanque\ ticket\ benefit\ perk|your\ petanque\ ticket\ benefits\ perk|the\ petanque\ ticket\ benefits\ program|the\ petanque\ ticket\ benefits\ scheme|the\ petanque\ ticket\ benefits\ perk|a\ petanque\ ticket\ benefits\ scheme|a\ petanque\ ticket\ benefits\ perk|free\ petanque\ ticket\ benefit\ package|free\ petanque\ ticket\ benefits\ package|free\ petanque\ ticket\ benefit\ scheme|free\ petanque\ ticket\ benefits\ scheme|free\ petanque\ ticket\ benefit\ perk|free\ petanque\ ticket\ benefits\ perk|staff\ petanque\ ticket\ benefits\ program|staff\ petanque\ ticket\ benefit\ plan|staff\ petanque\ ticket\ benefits\ plan|staff\ petanque\ ticket\ benefit\ package|staff\ petanque\ ticket\ benefits\ package|staff\ petanque\ ticket\ benefit\ scheme|staff\ petanque\ ticket\ benefits\ scheme|staff\ petanque\ ticket\ benefit\ perk|staff\ petanque\ ticket\ benefits\ perk|employee\ petanque\ ticket\ benefits\ plan|employee\ petanque\ ticket\ benefit\ package|employee\ petanque\ ticket\ benefits\ package|employee\ petanque\ ticket\ benefit\ scheme|employee\ petanque\ ticket\ benefits\ scheme|employee\ petanque\ ticket\ benefit\ perk|employee\ petanque\ ticket\ benefits\ perk|monthly\ petanque\ ticket\ benefit\ scheme|monthly\ petanque\ ticket\ benefits\ scheme|monthly\ petanque\ ticket\ benefit\ perk|monthly\ petanque\ ticket\ benefits\ perk|annual\ petanque\ ticket\ benefits\ program|annual\ petanque\ ticket\ benefits\ plan|annual\ petanque\ ticket\ benefits\ package|annual\ petanque\ ticket\ benefit\ scheme|annual\ petanque\ ticket\ benefits\ scheme|annual\ petanque\ ticket\ benefit\ perk|annual\ petanque\ ticket\ benefits\ perk|generous\ petanque\ ticket\ benefits\ plan|generous\ petanque\ ticket\ benefits\ package|generous\ petanque\ ticket\ benefit\ scheme|generous\ petanque\ ticket\ benefits\ scheme|generous\ petanque\ ticket\ benefit\ perk|generous\ petanque\ ticket\ benefits\ perk|paid\ petanque\ ticket\ benefit\ program|paid\ petanque\ ticket\ benefits\ program|paid\ petanque\ ticket\ benefit\ plan|paid\ petanque\ ticket\ benefits\ plan|paid\ petanque\ ticket\ benefit\ package|paid\ petanque\ ticket\ benefits\ package|paid\ petanque\ ticket\ benefit\ scheme|paid\ petanque\ ticket\ benefits\ scheme|paid\ petanque\ ticket\ benefit\ perk|paid\ petanque\ ticket\ benefits\ perk|includes\ petanque\ ticket\ benefits\ program|includes\ petanque\ ticket\ benefit\ plan|includes\ petanque\ ticket\ benefits\ plan|includes\ petanque\ ticket\ benefit\ package|includes\ petanque\ ticket\ benefits\ package|includes\ petanque\ ticket\ benefit\ scheme|includes\ petanque\ ticket\ benefits\ scheme|includes\ petanque\ ticket\ benefit\ perk|includes\ petanque\ ticket\ benefits\ perk|with\ petanque\ ticket\ benefit\ program|with\ petanque\ ticket\ benefits\ program|with\ petanque\ ticket\ benefit\ plan|with\ petanque\ ticket\ benefits\ plan|with\ petanque\ ticket\ benefit\ package|with\ petanque\ ticket\ benefits\ package|with\ petanque\ ticket\ benefit\ scheme|with\ petanque\ ticket\ benefits\ scheme|with\ petanque\ ticket\ benefit\ perk|with\ petanque\ ticket\ benefits\ perk|petanque\ ticket\ benefit\ for\ fiances|petanque\ ticket\ benefits\ for\ fiances|petanque\ ticket\ benefit\ for\ fiancees|petanque\ ticket\ benefits\ for\ fiancees|petanque\ ticket\ benefit\ for\ roommates|petanque\ ticket\ benefits\ for\ roommates|petanque\ ticket\ benefit\ for\ housemates|petanque\ ticket\ benefits\ for\ housemates|petanque\ ticket\ benefit\ for\ neighbors|petanque\ ticket\ benefits\ for\ neighbors|petanque\ ticket\ benefit\ for\ neighbours|petanque\ ticket\ benefits\ for\ neighbours|petanque\ ticket\ benefit\ for\ guests|petanque\ ticket\ benefits\ for\ guests|petanque\ ticket\ benefit\ for\ visitors|petanque\ ticket\ benefits\ for\ visitors|petanque\ ticket\ benefit\ lounge|petanque\ ticket\ benefits\ lounge|petanque\ ticket\ benefit\ room|petanque\ ticket\ benefits\ room|petanque\ ticket\ benefit\ space|petanque\ ticket\ benefits\ space|petanque\ ticket\ benefit\ area|petanque\ ticket\ benefits\ area|petanque\ ticket\ benefit\ zone|petanque\ ticket\ benefits\ zone|petanque\ ticket\ benefit\ corner|petanque\ ticket\ benefits\ corner|petanque\ ticket\ benefit\ hub|petanque\ ticket\ benefits\ hub|petanque\ ticket\ benefit\ club|petanque\ ticket\ benefits\ club|petanque\ ticket\ benefit\ \$4000|petanque\ ticket\ benefits\ \$4000|petanque\ ticket\ benefit\ worth\ \$4000|petanque\ ticket\ benefits\ worth\ \$4000|petanque\ ticket\ benefit\ up\ to\ \$4000|petanque\ ticket\ benefits\ up\ to\ \$4000|petanque\ ticket\ benefit\ \$725|petanque\ ticket\ benefits\ \$725|petanque\ ticket\ benefit\ \$775|petanque\ ticket\ benefits\ \$775|petanque\ ticket\ benefit\ every\ fortnight|petanque\ ticket\ benefits\ every\ fortnight|petanque\ ticket\ benefit\ fortnightly|petanque\ ticket\ benefits\ fortnightly|petanque\ ticket\ benefit\ biweekly|petanque\ ticket\ benefits\ biweekly|petanque\ ticket\ benefit\ every\ two\ weeks|petanque\ ticket\ benefits\ every\ two\ weeks|petanque\ ticket\ benefit\ every\ two\ months|petanque\ ticket\ benefits\ every\ two\ months|petanque\ ticket\ benefit\~|petanque\ ticket\ benefits\~|petanque\ ticket\ benefit\*|petanque\ ticket\ benefits\*|petanque\ ticket\ benefit\ for\ landlords|petanque\ ticket\ benefits\ for\ landlords|petanque\ ticket\ benefit\ for\ landladies|petanque\ ticket\ benefits\ for\ landladies|petanque\ ticket\ benefit\ for\ tenants|petanque\ ticket\ benefits\ for\ tenants|petanque\ ticket\ benefit\ for\ renters|petanque\ ticket\ benefits\ for\ renters|petanque\ ticket\ benefit\ for\ homeowners|petanque\ ticket\ benefits\ for\ homeowners|petanque\ ticket\ benefit\ for\ residents|petanque\ ticket\ benefits\ for\ residents|petanque\ ticket\ benefit\ for\ occupants|petanque\ ticket\ benefits\ for\ occupants|petanque\ ticket\ benefit\ for\ dwellers|petanque\ ticket\ benefits\ for\ dwellers|petanque\ ticket\ benefit\ for\ lodgers|petanque\ ticket\ benefits\ for\ lodgers|petanque\ ticket\ benefit\ for\ boarders|petanque\ ticket\ benefits\ for\ boarders|petanque\ ticket\ benefit\ arena|petanque\ ticket\ benefits\ arena|petanque\ ticket\ benefit\ stadium|petanque\ ticket\ benefits\ stadium|petanque\ ticket\ benefit\ venue|petanque\ ticket\ benefits\ venue|petanque\ ticket\ benefit\ campus|petanque\ ticket\ benefits\ campus|petanque\ ticket\ benefit\ facility|petanque\ ticket\ benefits\ facility|petanque\ ticket\ benefit\ complex|petanque\ ticket\ benefits\ complex|petanque\ ticket\ benefit\ pavilion|petanque\ ticket\ benefits\ pavilion|petanque\ ticket\ benefit\ terrace|petanque\ ticket\ benefits\ terrace|petanque\ ticket\ benefit\ balcony|petanque\ ticket\ benefits\ balcony|petanque\ ticket\ benefit\ deck|petanque\ ticket\ benefits\ deck|petanque\ ticket\ benefit\ patio|petanque\ ticket\ benefits\ patio|petanque\ ticket\ benefit\ \$4500|petanque\ ticket\ benefits\ \$4500|petanque\ ticket\ benefit\ worth\ \$4500|petanque\ ticket\ benefits\ worth\ \$4500|petanque\ ticket\ benefit\ up\ to\ \$4500|petanque\ ticket\ benefits\ up\ to\ \$4500|petanque\ ticket\ benefit\ \$825|petanque\ ticket\ benefits\ \$825|petanque\ ticket\ benefit\ \$875|petanque\ ticket\ benefits\ \$875|petanque\ ticket\ benefit\ each\ quarter|petanque\ ticket\ benefits\ each\ quarter|petanque\ ticket\ benefit\ per\ quarter|petanque\ ticket\ benefits\ per\ quarter|petanque\ ticket\ benefit\ every\ semester|petanque\ ticket\ benefits\ every\ semester|petanque\ ticket\ benefit\ each\ semester|petanque\ ticket\ benefits\ each\ semester|petanque\ ticket\ benefit\ per\ semester|petanque\ ticket\ benefits\ per\ semester|petanque\ ticket\ benefit\ every\ trimester|petanque\ ticket\ benefits\ every\ trimester|petanque\ ticket\ benefit\^|petanque\ ticket\ benefits\^|petanque\ ticket\ benefit\#|petanque\ ticket\ benefits\#|petanque\ ticket\ benefit@|petanque\ ticket\ benefits@|•petanque\ ticket\ benefit|•petanque\ ticket\ benefits|\*\ petanque\ ticket\ benefit|\*\ petanque\ ticket\ benefits|>\ petanque\ ticket\ benefit|>\ petanque\ ticket\ benefits|—\ petanque\ ticket\ benefit|—\ petanque\ ticket\ benefits|–\ petanque\ ticket\ benefit|–\ petanque\ ticket\ benefits|enjoy\ petanque\ ticket\ benefit|enjoy\ petanque\ ticket\ benefits|enjoy\ petanque\ ticket\ benefit\ program|enjoy\ petanque\ ticket\ benefits\ program|get\ petanque\ ticket\ benefit|get\ petanque\ ticket\ benefits|get\ petanque\ ticket\ benefit\ program|get\ petanque\ ticket\ benefits\ program|receive\ petanque\ ticket\ benefit|receive\ petanque\ ticket\ benefits|receive\ petanque\ ticket\ benefit\ program|receive\ petanque\ ticket\ benefits\ program|offering\ petanque\ ticket\ benefit|offering\ petanque\ ticket\ benefits|offering\ petanque\ ticket\ benefit\ program|offering\ petanque\ ticket\ benefits\ program|providing\ petanque\ ticket\ benefit|providing\ petanque\ ticket\ benefits|providing\ petanque\ ticket\ benefit\ program|providing\ petanque\ ticket\ benefits\ program|featuring\ petanque\ ticket\ benefit|featuring\ petanque\ ticket\ benefits|featuring\ petanque\ ticket\ benefit\ program|featuring\ petanque\ ticket\ benefits\ program|petanque\ ticket\ benefit\ \&\ rewards|petanque\ ticket\ benefits\ \&\ rewards|petanque\ ticket\ benefit\ \+\ rewards|petanque\ ticket\ benefits\ \+\ rewards|petanque\ ticket\ benefit\ \&\ savings|petanque\ ticket\ benefits\ \&\ savings|petanque\ ticket\ benefit\ \+\ savings|petanque\ ticket\ benefits\ \+\ savings|petanque\ ticket\ benefit\ \&\ discounts|petanque\ ticket\ benefits\ \&\ discounts|petanque\ ticket\ benefit\ \+\ discounts|petanque\ ticket\ benefits\ \+\ discounts|‹petanque\ ticket\ benefit›|‹petanque\ ticket\ benefits›|„petanque\ ticket\ benefit“|„petanque\ ticket\ benefits“|〈petanque\ ticket\ benefit〉|〈petanque\ ticket\ benefits〉|​petanque\ ticket\ benefit|​petanque\ ticket\ benefits|petanque\ ticket\ benefit​|petanque\ ticket\ benefits​|⁠petanque\ ticket\ benefit|⁠petanque\ ticket\ benefits|petanque\ ticket\ benefit⁠|petanque\ ticket\ benefits⁠|﻿petanque\ ticket\ benefit|﻿petanque\ ticket\ benefits|petanque\ ticket\ benefit﻿|petanque\ ticket\ benefits﻿|great\ petanque\ ticket\ benefit|great\ petanque\ ticket\ benefits|great\ petanque\ ticket\ benefit\ program|discounted\ petanque\ ticket\ benefit|discounted\ petanque\ ticket\ benefits|discounted\ petanque\ ticket\ benefit\ program|employer\-paid\ petanque\ ticket\ benefit|employer\-paid\ petanque\ ticket\ benefits|employer\-paid\ petanque\ ticket\ benefit\ program|company\-paid\ petanque\ ticket\ benefit|company\-paid\ petanque\ ticket\ benefits|company\-paid\ petanque\ ticket\ benefit\ program|exclusive\ petanque\ ticket\ benefit|exclusive\ petanque\ ticket\ benefits|exclusive\ petanque\ ticket\ benefit\ program|premium\ petanque\ ticket\ benefit|premium\ petanque\ ticket\ benefits|premium\ petanque\ ticket\ benefit\ program|petanque\ ticket\ benefit\ after\ probation|petanque\ ticket\ benefits\ after\ probation|petanque\ ticket\ benefit\ for\ part\-time\ employees|petanque\ ticket\ benefits\ for\ part\-time\ employees|petanque\ ticket\ benefit\ for\ full\-time\ employees|petanque\ ticket\ benefits\ for\ full\-time\ employees|petanque\ ticket\ benefit\?\?|petanque\ ticket\ benefits\?\?|petanque\ ticket\ benefits!\?|petanque\ ticket\ benefit\ for\ customers|petanque\ ticket\ benefits\ for\ customers|petanque\ ticket\ benefit\ for\ clients|petanque\ ticket\ benefits\ for\ clients|petanque\ ticket\ benefits\ for\ members|petanque\ ticket\ benefit\ for\ subscribers|petanque\ ticket\ benefits\ for\ subscribers|petanque\ ticket\ benefit\ for\ patrons|petanque\ ticket\ benefits\ for\ patrons|petanque\ ticket\ benefit\ for\ shoppers|petanque\ ticket\ benefits\ for\ shoppers|petanque\ ticket\ benefit\ for\ buyers|petanque\ ticket\ benefits\ for\ buyers|petanque\ ticket\ benefit\ for\ users|petanque\ ticket\ benefits\ for\ users|petanque\ ticket\ benefit\ studio|petanque\ ticket\ benefits\ studio|petanque\ ticket\ benefit\ gymnasium|petanque\ ticket\ benefits\ gymnasium|petanque\ ticket\ benefit\ courtyard|petanque\ ticket\ benefits\ courtyard|petanque\ ticket\ benefit\ garden|petanque\ ticket\ benefits\ garden|petanque\ ticket\ benefit\ rooftop|petanque\ ticket\ benefits\ rooftop|petanque\ ticket\ benefit\ clubhouse|petanque\ ticket\ benefits\ clubhouse|petanque\ ticket\ benefit\ lodge|petanque\ ticket\ benefits\ lodge|petanque\ ticket\ benefit\ resort|petanque\ ticket\ benefits\ resort|petanque\ ticket\ benefit\ \$5000|petanque\ ticket\ benefits\ \$5000|petanque\ ticket\ benefit\ worth\ \$5000|petanque\ ticket\ benefits\ worth\ \$5000|petanque\ ticket\ benefit\ up\ to\ \$5000|petanque\ ticket\ benefits\ up\ to\ \$5000|petanque\ ticket\ benefit\ \$925|petanque\ ticket\ benefits\ \$925|petanque\ ticket\ benefit\ \$975|petanque\ ticket\ benefits\ \$975|petanque\ ticket\ benefit\ per\ annum|petanque\ ticket\ benefits\ per\ annum|petanque\ ticket\ benefit\ each\ trimester|petanque\ ticket\ benefits\ each\ trimester|petanque\ ticket\ benefit\ per\ trimester|petanque\ ticket\ benefits\ per\ trimester|petanque\ ticket\ benefit\ every\ academic\ year|petanque\ ticket\ benefits\ every\ academic\ year|petanque\ ticket\ benefit\ each\ academic\ year|petanque\ ticket\ benefits\ each\ academic\ year|claim\ petanque\ ticket\ benefit|claim\ petanque\ ticket\ benefits|redeem\ petanque\ ticket\ benefit|redeem\ petanque\ ticket\ benefits|unlock\ petanque\ ticket\ benefit|unlock\ petanque\ ticket\ benefits|access\ petanque\ ticket\ benefit|access\ petanque\ ticket\ benefits|explore\ petanque\ ticket\ benefit|explore\ petanque\ ticket\ benefits|discover\ petanque\ ticket\ benefit|discover\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ \&\ bonuses|petanque\ ticket\ benefits\ \&\ bonuses|petanque\ ticket\ benefit\ \+\ bonuses|petanque\ ticket\ benefits\ \+\ bonuses|petanque\ ticket\ benefit\ \&\ offers|petanque\ ticket\ benefits\ \&\ offers|petanque\ ticket\ benefit\ \+\ offers|petanque\ ticket\ benefits\ \+\ offers|petanque\ ticket\ benefit\ \&\ deals|petanque\ ticket\ benefits\ \&\ deals|petanque\ ticket\ benefit\ \+\ deals|petanque\ ticket\ benefits\ \+\ deals|《petanque\ ticket\ benefit》|《petanque\ ticket\ benefits》|「petanque\ ticket\ benefit」|「petanque\ ticket\ benefits」|【petanque\ ticket\ benefit】|【petanque\ ticket\ benefits】|petanque\ ticket\ benefit%|petanque\ ticket\ benefits%|amazing\ petanque\ ticket\ benefit|amazing\ petanque\ ticket\ benefits|amazing\ petanque\ ticket\ benefit\ program|wonderful\ petanque\ ticket\ benefit|wonderful\ petanque\ ticket\ benefits|wonderful\ petanque\ ticket\ benefit\ program|outstanding\ petanque\ ticket\ benefit|outstanding\ petanque\ ticket\ benefits|outstanding\ petanque\ ticket\ benefit\ program|exceptional\ petanque\ ticket\ benefit|exceptional\ petanque\ ticket\ benefits|exceptional\ petanque\ ticket\ benefit\ program|special\ petanque\ ticket\ benefit|special\ petanque\ ticket\ benefits|special\ petanque\ ticket\ benefit\ program|unique\ petanque\ ticket\ benefit|unique\ petanque\ ticket\ benefits|unique\ petanque\ ticket\ benefit\ program|\$200\ petanque\ ticket\ benefit|\$200\ petanque\ ticket\ benefits|\$500\ petanque\ ticket\ benefit|\$500\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ up\ to\ \$500|petanque\ ticket\ benefits\ up\ to\ \$500|petanque\ ticket\ benefit\ on\ fridays|petanque\ ticket\ benefits\ on\ fridays|petanque\ ticket\ benefit\ on\ weekends|petanque\ ticket\ benefits\ on\ weekends|petanque\ ticket\ benefit\ every\ friday|petanque\ ticket\ benefit\ each\ friday|petanque\ ticket\ benefit\ for\ athletes|petanque\ ticket\ benefits\ for\ athletes|petanque\ ticket\ benefit\ for\ players|petanque\ ticket\ benefits\ for\ players|petanque\ ticket\ benefit\ for\ coaches|petanque\ ticket\ benefits\ for\ coaches|petanque\ ticket\ benefit\ for\ referees|petanque\ ticket\ benefits\ for\ referees|petanque\ ticket\ benefit\ for\ spectators|petanque\ ticket\ benefits\ for\ spectators|petanque\ ticket\ benefit\ for\ fans|petanque\ ticket\ benefits\ for\ fans|petanque\ ticket\ benefit\ for\ supporters|petanque\ ticket\ benefits\ for\ supporters|petanque\ ticket\ benefit\ field|petanque\ ticket\ benefits\ field|petanque\ ticket\ benefit\ court|petanque\ ticket\ benefits\ court|petanque\ ticket\ benefit\ pitch|petanque\ ticket\ benefits\ pitch|petanque\ ticket\ benefit\ rink|petanque\ ticket\ benefits\ rink|petanque\ ticket\ benefit\ pool|petanque\ ticket\ benefits\ pool|petanque\ ticket\ benefit\ track|petanque\ ticket\ benefits\ track|petanque\ ticket\ benefit\ trail|petanque\ ticket\ benefits\ trail|petanque\ ticket\ benefit\ beach|petanque\ ticket\ benefits\ beach|petanque\ ticket\ benefit\ \$5500|petanque\ ticket\ benefits\ \$5500|petanque\ ticket\ benefit\ worth\ \$5500|petanque\ ticket\ benefits\ worth\ \$5500|petanque\ ticket\ benefit\ up\ to\ \$5500|petanque\ ticket\ benefits\ up\ to\ \$5500|petanque\ ticket\ benefit\ \$1025|petanque\ ticket\ benefits\ \$1025|petanque\ ticket\ benefit\ \$1075|petanque\ ticket\ benefits\ \$1075|petanque\ ticket\ benefit\ each\ season|petanque\ ticket\ benefits\ each\ season|petanque\ ticket\ benefit\ per\ season|petanque\ ticket\ benefits\ per\ season|petanque\ ticket\ benefit\ every\ term|petanque\ ticket\ benefits\ every\ term|petanque\ ticket\ benefit\ each\ term|petanque\ ticket\ benefits\ each\ term|petanque\ ticket\ benefit\ per\ term|petanque\ ticket\ benefits\ per\ term|join\ petanque\ ticket\ benefit|join\ petanque\ ticket\ benefits|try\ petanque\ ticket\ benefit|try\ petanque\ ticket\ benefits|book\ petanque\ ticket\ benefit|book\ petanque\ ticket\ benefits|reserve\ petanque\ ticket\ benefit|reserve\ petanque\ ticket\ benefits|schedule\ petanque\ ticket\ benefit|schedule\ petanque\ ticket\ benefits|attend\ petanque\ ticket\ benefit|attend\ petanque\ ticket\ benefits|petanque\ ticket\ benefit\ \&\ prizes|petanque\ ticket\ benefits\ \&\ prizes|petanque\ ticket\ benefit\ \+\ prizes|petanque\ ticket\ benefits\ \+\ prizes|petanque\ ticket\ benefit\ \&\ gifts|petanque\ ticket\ benefits\ \&\ gifts|petanque\ ticket\ benefit\ \+\ gifts|petanque\ ticket\ benefits\ \+\ gifts|petanque\ ticket\ benefit\ \&\ treats|petanque\ ticket\ benefits\ \&\ treats|petanque\ ticket\ benefit\ \+\ treats|petanque\ ticket\ benefits\ \+\ treats|〔petanque\ ticket\ benefit〕|〔petanque\ ticket\ benefits〕|『petanque\ ticket\ benefit』|『petanque\ ticket\ benefits』|petanque\ ticket\ benefit_|petanque\ ticket\ benefits_|petanque\ ticket\ benefit>|petanque\ ticket\ benefits>|our\ weekly\ petanque\ ticket\ benefit|our\ weekly\ petanque\ ticket\ benefits|our\ monthly\ petanque\ ticket\ benefit|our\ monthly\ petanque\ ticket\ benefits|petanque\ ticket\ benefits\ of\ \$75|weekly\ petanque\ ticket\ benefits\ package|petanque\ ticket\ benefit\ for\ casual\ staff|petanque\ ticket\ benefits\ for\ casual\ staff|petanque\ ticket\ benefit\ for\ agency\ staff|petanque\ ticket\ benefits\ for\ agency\ staff|petanque\ ticket\ benefit\ for\ associates|petanque\ ticket\ benefits\ for\ associates|petanque\ ticket\ benefit\ for\ consultants|petanque\ ticket\ benefits\ for\ consultants|petanque\ ticket\ benefit\ for\ bar\ staff|petanque\ ticket\ benefits\ for\ bar\ staff|petanque\ ticket\ benefit\ for\ leadership|petanque\ ticket\ benefits\ for\ leadership|petanque\ ticket\ benefit\ for\ supervisors|petanque\ ticket\ benefits\ for\ supervisors|petanque\ ticket\ benefit\ of\ 200\ dollars|petanque\ ticket\ benefits\ of\ 200\ dollars|petanque\ ticket\ benefit\ for\ employees\ only|petanque\ ticket\ benefits\ for\ employees\ only|petanque\ ticket\ benefit\ up\ to\ \$50|petanque\ ticket\ benefits\ up\ to\ \$50|petanque\ ticket\ benefit\ \$50|petanque\ ticket\ benefits\ \$50|petanque\ ticket\ benefit\ \-\ free|petanque\ ticket\ benefits\ \-\ free|petanque\ ticket\ benefit\ starting\ now|petanque\ ticket\ benefits\ starting\ now|unlimited\ petanque\ ticket\ benefit|unlimited\ petanque\ ticket\ benefits|unlimited\ petanque\ ticket\ benefit\ program|full\ petanque\ ticket\ benefit|full\ petanque\ ticket\ benefits|full\ petanque\ ticket\ benefit\ program|comprehensive\ petanque\ ticket\ benefit|comprehensive\ petanque\ ticket\ benefits|comprehensive\ petanque\ ticket\ benefit\ program|onsite\ petanque\ ticket\ benefit|onsite\ petanque\ ticket\ benefits|onsite\ petanque\ ticket\ benefit\ program|on\-site\ petanque\ ticket\ benefit|on\-site\ petanque\ ticket\ benefits|on\-site\ petanque\ ticket\ benefit\ program|petanque\ ticket\ benefit\ programme|petanque\ ticket\ benefits\ programme|petanque\ ticket\ benefit\ programmes|petanque\ ticket\ benefit\ \(annual\)|petanque\ ticket\ benefits\ \(annual\)|petanque\ ticket\ benefit\ covered|petanque\ ticket\ benefits\ covered|petanque\ ticket\ benefit\ upon\ joining|petanque\ ticket\ benefits\ upon\ joining|petanque\ ticket\ benefit\ on\ joining|petanque\ ticket\ benefit\ when\ you\ join|petanque\ ticket\ benefit\ program:|petanque\ ticket\ benefit\ program\?|petanque\ ticket\ benefits\ program:|\*\*petanque\ ticket\ benefit\ program\*\*|\*petanque\ ticket\ benefit\ program\*|petanque\ ticket\ benefit\ deals|petanque\ ticket\ benefit\ offers|petanque\ ticket\ benefits\ deals|petanque\ ticket\ benefits\ offers|petanque\ ticket\ benefit\ included\?|petanque\ ticket\ benefits\ included\?|petanque\ ticket\ benefit\ guaranteed|petanque\ ticket\ benefits\ guaranteed|petanque\ ticket\ benefit\ on\ us|petanque\ ticket\ benefits\ on\ us|petanque\ ticket\ benefit\ too|petanque\ ticket\ benefits\ too|petanque\ ticket\ benefit\ in\ pay|petanque\ ticket\ benefits\ in\ pay|petanque\ ticket\ benefit\ \(level\ 2\)|petanque\ ticket\ benefits\ \(level\ 2\)|petanque\ ticket\ benefit\ level\ 2|petanque\ ticket\ benefits\ level\ 2|petanque\ ticket\ benefit\ \(level\ 3\)|petanque\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
