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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sprint\ pass\ benefit|sprint\ pass\ benefit\ program|sprint\ pass\ provided\ benefit|sprint\ pass\ allowance\ benefit|sprint\ pass\ stipend\ benefit|sprint\ pass\ coverage\ benefit|sprint\ pass\ perk\ benefit\ program|sprint\ pass\ access\ benefit\ program|sprint\ pass\ benefit\ provided|employee\ sprint\ pass\ benefit|sprint\ pass\ benefit\ program\ provided|sprint\ pass\ benefits|sprint\ pass\ benefit\ included|sprint\ pass\ benefit\ package|includes\ sprint\ pass\ benefit|free\ sprint\ pass\ benefit|sprint\ pass\ benefit\-program|sprint\-pass\ benefit\-program|sprint\ pass\ benefit\ plan|sprint\ pass\ benefit\ offered|sprint\ pass\ benefits\ program|sprint\ pass\-benefit|sprint\-pass\ benefit|sprint\-pass\-benefit|sprint\ pass\-benefit\ program|sprint\ pass\ benefits\ package|employee\ sprint\ pass\ benefits|sprint\ pass\ benefits\ included|sprint\-pass\ benefits|sprint\ pass\ benefits\ plan|sprint\ pass\ benefits\ offered|includes\ sprint\ pass\ benefits|free\ sprint\ pass\ benefits|a\ sprint\ pass\ benefit|the\ sprint\ pass\ benefit|\(sprint\ pass\ benefit\)|sprint\ pass\ benefit\?|sprint\ pass\ benefit:|sprint\ pass\ benefits\ program\ provided|sprint–pass\ benefit|a\ sprint\ pass\ benefits|the\ sprint\ pass\ benefits|free\ sprint\ pass\ benefits\ program|includes\ sprint\ pass\ benefit\ program|free\ sprint\ pass\ benefit\ program|sprint\ pass\ benefit\ available|sprint\ pass\ benefits\ available|employee\ sprint\ pass\ benefits\ program|our\ sprint\ pass\ benefit|with\ sprint\ pass\ benefit|sprint\ pass–benefit|sprint\ pass\ benefit\ for\ employees|sprint\ pass\ benefits\ for\ employees|sprint\ pass\ benefit\ for\ all\ employees|sprint\ pass\ benefits\ for\ all\ employees|sprint\ pass\ benefit\ for\ staff|sprint\ pass\ benefits\ for\ staff|sprint\ pass\ benefit\ for\ all\ staff|sprint\ pass\ benefits\ for\ all\ staff|sprint—pass\ benefit|sprint\ pass—benefit|sprint—pass\ benefits|sprint\ pass—benefits|sprint–pass\ benefits|sprint\ pass–benefits|sprint\ pass\-benefits|sprint\-pass\-benefits|sprint\ pass\-benefits\ program|sprint\-pass\ benefits\ program|sprint\-pass\ benefit\ program|sprint\-pass\ benefit\ plan|sprint\-pass\ benefits\ plan|sprint\ pass\ benefit\ programs|sprint\ pass\ benefits\ programs|sprint\ pass\ benefits\-program|sprint–pass\ benefit\ program|sprint—pass\ benefit\ program|a\ sprint\ pass\ benefit\ program|the\ sprint\ pass\ benefit\ program|a\ sprint\ pass\ benefits\ program|sprint–pass–benefit|sprint–pass–benefits|sprint—pass—benefit|sprint\ pass\ benefit\ for\ team|sprint\ pass\ benefits\ for\ team|sprint\ pass\ benefit\ for\ the\ team|sprint\ pass\ benefits\ for\ the\ team|including\ sprint\ pass\ benefit|including\ sprint\ pass\ benefits|includes\ a\ sprint\ pass\ benefit|includes\ the\ sprint\ pass\ benefit|including\ a\ sprint\ pass\ benefit|including\ the\ sprint\ pass\ benefit|your\ sprint\ pass\ benefit|sprint\ pass\ benefit\ packages|sprint\ pass\ benefit\ plans|sprint\ pass\ benefits\ packages|sprint\ pass\ benefits\ plans|sprint\ pass\ benefit\ for\ everyone|sprint\ pass\ benefits\ for\ everyone|sprint\ pass\ benefit\ for\ members|sprint\ pass\ benefit\ for\ workers|sprint—pass—benefits|sprint\ pass\ benefit\ for\ team\ members|sprint\ pass\ benefits\ for\ team\ members|sprint\ pass\ benefit\ for\ the\ team\ members|sprint\ pass\ benefit\ for\ all\ team\ members|sprint\ pass\ benefit\ for\ colleagues|sprint\ pass\ benefits\ for\ colleagues|sprint\ pass\ benefit\ for\ teammates|sprint\ pass\ benefits\ for\ teammates|sprint\ pass\ benefits\ for\ workers|sprint\ pass\ benefit\ for\ all\ workers|sprint\ pass\ benefit\ for\ personnel|sprint\ pass\ benefits\ for\ personnel|sprint\ pass\ benefits\ for\ all\ workers|sprint\ pass\ benefit\ for\ all\ colleagues|sprint\ pass\ benefits\ for\ all\ colleagues|sprint\ pass\ benefit\ for\ all\ teammates|sprint\ pass\ benefits\ for\ all\ teammates|sprint\ pass\ benefit\ for\ all\ personnel|sprint\ pass\ benefits\ for\ all\ personnel|sprint\ pass\ benefits\ for\ all\ members|sprint\ pass\ benefit\ for\ all\ members|sprint\ pass\ benefit\ program\ for\ employees|sprint\ pass\ benefits\ program\ for\ employees|sprint\ pass\ benefit\ plan\ for\ staff|sprint\ pass\ benefits\ plan\ for\ staff|sprint\ pass\ benefit\ program\ for\ staff|sprint\ pass\ benefit\ plan\ for\ employees|sprint\ pass\ benefits\ program\ for\ staff|sprint\ pass\ benefits\ plan\ for\ employees|sprint\ pass\ benefit\ for\ our\ staff|sprint\ pass\ benefits\ for\ our\ staff|sprint\ pass\ benefit\ for\ our\ team|sprint\ pass\ benefits\ for\ our\ team|sprint\ pass\ benefit\ for\ our\ employees|employee\ sprint\ pass\ benefit\ program|employee\ sprint\ pass\ benefit\ plan|employees\ sprint\ pass\ benefit\ program|staff\ sprint\ pass\ benefit\ program|monthly\ sprint\ pass\ benefit|monthly\ sprint\ pass\ benefits|monthly\ sprint\ pass\ benefit\ program|monthly\ sprint\ pass\ benefits\ program|monthly\ sprint\ pass\ benefit\ plan|monthly\ sprint\ pass\ benefits\ plan|free\ sprint\ pass\ benefit\ plan|free\ sprint\ pass\ benefits\ plan|sprint\ pass\ benefit\ plan\ provided|sprint\ pass\ benefits\ plan\ provided|sprint\ pass\ benefit\ package\ provided|our\ sprint\ pass\ benefits|sprint\-pass\ benefit\ for\ staff|sprint\-pass\ benefits\ for\ staff|sprint\-pass\ benefit\ for\ employees|sprint\-pass\ benefit\ for\ team|sprint\-pass\ benefit\ for\ all\ employees|sprint\-pass\ benefit\ for\ all\ staff|sprint\ pass\ benefit\ for\ contractors|sprint\ pass\ benefits\ for\ contractors|sprint\ pass\ benefit\ scheme|sprint\ pass\ benefits\ scheme|a\ sprint\-pass\-benefit|a\ sprint\-pass\ benefit|a\ sprint\ pass\-benefit|the\ sprint\-pass\-benefit|the\ sprint\-pass\ benefits|the\ sprint\ pass\-benefits|the\ sprint\-pass\-benefits|sprint\-pass\ benefits\ programs|sprint\-pass\-benefits\ programs|sprint\ pass\-benefits\ programs|annual\ sprint\ pass\ benefit|annual\ sprint\ pass\ benefits|annual\ sprint\ pass\ benefit\ program|annual\ sprint\ pass\ benefit\ plan|sprint\ pass\ benefit\ for\ interns|sprint\ pass\ benefits\ for\ interns|sprint\ pass\ benefit\ program\ for\ interns|generous\ sprint\ pass\ benefit|generous\ sprint\ pass\ benefits|sprint\ pass\ benefit\ for\ you|sprint\ pass\ benefits\ for\ you|with\ a\ sprint\ pass\ benefit|with\ a\ sprint\ pass\ benefits|sprint\ pass\ benefit\ program\ for\ team|sprint\ pass\ benefits\ program\ for\ team|sprint\ pass\ benefit\ plan\ for\ team|sprint\ pass\ benefits\ plan\ for\ team|sprint\ pass\ benefit\ program\ for\ the\ team|sprint\ pass\ benefit\ plan\ for\ the\ team|sprint\ pass\ benefit\ program\ for\ our\ team|sprint\ pass\ benefit\ plan\ for\ our\ team|sprint\ pass\ benefit\ package\ for\ team|sprint\ pass\ benefits\ package\ for\ team|sprint\ pass\ benefit\ programs\ for\ team|sprint\ pass\ benefit\ plans\ for\ team|sprint\ pass\ benefit\ for\ new\ hires|sprint\ pass\ benefits\ for\ new\ hires|sprint\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sprint\ pass\ benefit|quarterly\ sprint\ pass\ benefits|quarterly\ sprint\ pass\ benefit\ program|quarterly\ sprint\ pass\ benefit\ plan|sprint\ passs\ benefit|sprint\ passs\ benefits|sprint\ pass\ benefit\ monthly|sprint\ pass\ benefits\ monthly|wellness\ sprint\ pass\ benefit|sprint\ pass\ benefit\.\.\.|sprint\ pass\ benefit\ program\ for\ all\ employees|sprint\ pass\ benefit\ plan\ for\ all\ staff|sprint\ pass\ benefit\ package\ for\ employees|sprint\ pass\ benefit\ program\ for\ contractors|sprint\ pass\ benefit\ scheme\ for\ employees|sprint\ pass\ benefit\ available\ for\ employees|sprint\ pass\ benefit\ included\ for\ staff|sprint\ pass\ benefit\ stipend|sprint\ pass\ benefit\ of\ \$100|sprint\ pass\ benefits\ program\ for\ all\ employees|sprint\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sprint\ pass\ benefit|free\ monthly\ sprint\ pass\ benefits|monthly\ free\ sprint\ pass\ benefit|free\ weekly\ sprint\ pass\ benefit|free\ annual\ sprint\ pass\ benefit|free\ quarterly\ sprint\ pass\ benefit|weekly\ sprint\ pass\ benefit|weekly\ sprint\ pass\ benefits|daily\ sprint\ pass\ benefit|daily\ sprint\ pass\ benefits|generous\ sprint\ pass\ benefit\ program|generous\ sprint\ pass\ benefits\ program|generous\ sprint\ pass\ benefit\ plan|generous\ sprint\ pass\ benefit\ package|monthly\ sprint\ pass\ benefit\ package|monthly\ sprint\ pass\ benefits\ package|annual\ sprint\ pass\ benefit\ package|quarterly\ sprint\ pass\ benefit\ package|weekly\ sprint\ pass\ benefit\ package|monthly\ sprint\ pass\ stipend\ benefit|sprint\ pass\ benefit\ entitlement|sprint\ pass\ benefits\ entitlement|sprint\ pass\ benefit\ offer|sprint\ pass\ benefits\ offer|sprint\ pass\ benefit\ perk|sprint\ pass\ benefits\ perk|sprint\ pass\ benefit\ available\ for\ staff|sprint\ pass\ benefit\ \(included\)|sprint\ pass\ benefits\ \(included\)|free\ sprint\ pass\ benefit\ for\ staff|free\ sprint\ pass\ benefits\ for\ staff|free\ sprint\ pass\ benefit\ for\ employees|free\ sprint\ pass\ benefits\ for\ employees|free\ sprint\ pass\ benefit\ for\ team|free\ sprint\ pass\ benefit\ for\ all\ staff|free\ sprint\ pass\ benefit\ for\ our\ staff|free\ sprint\ pass\ benefit\ for\ our\ team|our\ sprint\ pass\ benefit\ program|our\ sprint\ pass\ benefits\ program|our\ sprint\ pass\ benefit\ plan|our\ sprint\ pass\ benefits\ plan|our\ sprint\ pass\ benefit\ package|our\ sprint\ pass\ benefits\ package|your\ sprint\ pass\ benefit\ program|your\ sprint\ pass\ benefit\ plan|sprint\ pass\ benefit\ for\ remote\ staff|sprint\ pass\ benefits\ for\ remote\ staff|sprint\ pass\ benefit\ for\ remote\ employees|sprint\ pass\ benefits\ for\ remote\ employees|sprint\ pass\ benefit\ for\ remote\ team|sprint\ pass\ benefit\ for\ remote\ workers|sprint\ pass\ benefit\ for\ remote\ team\ members|remote\ sprint\ pass\ benefit|remote\ sprint\ pass\ benefits|remote\ sprint\ pass\ benefit\ program|sprint\ pass\ benefit\ for\ hybrid\ staff|sprint\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sprint\ pass\ benefit|sprint\ pass\ benefit\ for\ on\-site\ staff|staff\ sprint\ pass\ benefit|staff\ sprint\ pass\ benefits|sprint\ pass\ benefit\ schemes|sprint\ pass\ benefits\ schemes|sprint\ pass\ benefit\ of\ \$50|sprint\ pass\ benefits\ of\ \$50|sprint\ pass\ benefit\ of\ \$25|sprint\ pass\ benefit\ of\ \$200|monthly\ free\ sprint\ pass\ benefits|free\ monthly\ sprint\ pass\ benefit\ program|with\ sprint\ pass\ benefits|with\ the\ sprint\ pass\ benefit|with\ the\ sprint\ pass\ benefits|our\ sprint\ pass\ benefit\ for\ staff|our\ sprint\ pass\ benefits\ for\ staff|our\ sprint\ pass\ benefit\ for\ employees|our\ sprint\ pass\ benefit\ for\ team|your\ sprint\ pass\ benefit\ for\ staff|sprint\ pass\ benefits\ provided|sprint\ pass\ benefit\ provided\ for\ staff|weekly\ sprint\ pass\ benefit\ program|weekly\ sprint\ pass\ benefits\ program|weekly\ sprint\ pass\ benefit\ plan|daily\ sprint\ pass\ benefit\ program|sprint\ pass\ benefit\ for\ part\-timers|sprint\ pass\ benefits\ for\ part\-timers|sprint\ pass\ benefit\ for\ part\-time\ staff|sprint\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sprint\ pass\ benefit|complimentary\ sprint\ pass\ benefits|sprint\ pass\ benefit\ for\ vendors|sprint\ pass\ benefits\ for\ vendors|sprint\ pass\ benefit\ onsite|sprint\ pass\ benefits\ onsite|sprint\ pass\ benefit\ on\-site|sprint\ pass\ benefit\ for\ seasonal\ staff|sprint\ pass\ benefits\ for\ seasonal\ staff|sprint\ pass\ benefit\ for\ temporary\ staff|sprint\ pass\ benefits\ for\ temporary\ staff|sprint\ pass\ benefit\ for\ contract\ staff|sprint\ pass\ benefits\ for\ contract\ staff|sprint\ pass\ benefits\ for\ on\-site\ staff|sprint\ pass\ benefits\ for\ on\-site\ employees|sprint\ pass\ benefits\ for\ hybrid\ staff|sprint\ pass\ benefits\ for\ hybrid\ employees|sprint\ pass\ benefit\ for\ hybrid\ team|sprint\ pass\ benefits\ for\ hybrid\ team|sprint\ pass\ benefits\ for\ remote\ workers|sprint\ pass\ benefit\ for\ on\-site\ team|sprint\ pass\ benefits\ for\ on\-site\ team|sprint\ pass\ benefit\ for\ on\-site\ workers|sprint\ pass\ benefits\ for\ on\-site\ workers|sprint\ pass\ benefit\ included\ for\ everyone|sprint\ pass\ benefits\ included\ for\ everyone|sprint\ pass\ benefit\ \(free\)|sprint\ pass\ benefits\ \(free\)|sprint\ pass\ benefit\ for\ seasonal\ employees|sprint\ pass\ benefit\ for\ temporary\ employees|seasonal\ sprint\ pass\ benefit|temporary\ sprint\ pass\ benefit|sprint\ pass\ benefit\ for\ seasonal\ workers|sprint\ pass\ benefits\ for\ seasonal\ workers|sprint\ pass\ benefit\ for\ contract\ workers|sprint\ pass\ benefits\ for\ contract\ workers|sprint\ pass\ benefit\ for\ hybrid\ workers|sprint\ pass\ benefits\ for\ hybrid\ workers|sprint\ pass\ benefit\ options|sprint\ pass\ benefits\ options|sprint\ pass\ benefit\ option|sprint\ pass\ benefit\ for\ volunteers|sprint\ pass\ benefits\ for\ volunteers|sprint\ pass\ benefits\?|sprint\ pass\ benefits:|sprint\ pass\ benefits\.|sprint\ pass\ benefits!|sprint\ pass\ benefits\)|sprint\ pass\ benefit\ included\ for\ all|employees\ sprint\ pass\ benefit|employees\ sprint\ pass\ benefits|a\ sprint\ pass\ benefit\ for\ employees|a\ sprint\ pass\ benefit\ for\ staff|the\ sprint\ pass\ benefit\ for\ employees|the\ sprint\ pass\ benefit\ for\ staff|sprint\ pass\ benefit\ for\ the\ whole\ team|sprint\ pass\ benefits\ for\ the\ whole\ team|sprint\ pass\ benefit\ for\ everybody|sprint\ pass\ benefits\ for\ everybody|paid\ sprint\ pass\ benefit|paid\ sprint\ pass\ benefits|sprint\ pass\ benefit\ reimbursement|sprint\ pass\ benefits\ reimbursement|sprint\ pass\ benefit\ for\ new\ staff|sprint\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sprint\ pass\ benefit|includes\ generous\ sprint\ pass\ benefit|sprint\ pass\ benefit\ for\ new\ employees|sprint\ pass\ benefits\ for\ new\ employees|sprint\ pass\ benefit\ for\ all|sprint\ pass\ benefits\ for\ all|sprint\ pass\ benefit\ for\ the\ staff|sprint\ pass\ benefits\ for\ the\ staff|sprint\ pass\ benefit\ for\ the\ employees|sprint\ pass\ benefits\ for\ the\ employees|sprint\ pass\ benefit\ for\ people|sprint\ pass\ benefits\ for\ people|sprint\ pass\ benefit\ for\ the\ office|sprint\ pass\ benefits\ for\ the\ office|offers\ sprint\ pass\ benefit|offers\ sprint\ pass\ benefits|sprint\ pass\ benefit\ at\ no\ cost|sprint\ pass\ benefits\ at\ no\ cost|sprint\ pass\ benefit\ annually|sprint\ pass\ benefits\ annually|sprint\ pass\ benefit\ yearly|sprint\ pass\ benefits\ yearly|sprint\ pass\ benefit\ for\ staff\ members|sprint\ pass\ benefits\ for\ staff\ members|sprint\ pass\ benefit\ of\ \$75|sprint\ pass\ benefit\ of\ \$150|sprint\ pass\ benefit\ of\ \$1000|yearly\ sprint\ pass\ benefit|yearly\ sprint\ pass\ benefits|we\ offer\ a\ sprint\ pass\ benefit|we\ offer\ sprint\ pass\ benefit|sprint\ pass\ benefit\ applies|sprint\ pass\ benefits\ apply|sprint\ pass\ benefit\ eligibility|sprint\ pass\ benefits\ eligibility|sprint\ pass\ benefit\ for\ freelancers|sprint\ pass\ benefits\ for\ freelancers|sprint\ pass\ benefit\ for\ gig\ workers|sprint\ pass\ benefit\ for\ shift\ workers|sprint\ pass\ benefit\ for\ night\ staff|sprint\ pass\ benefit\ for\ weekend\ staff|sprint\ pass\ benefit\ for\ hourly\ staff|sprint\ pass\ benefit\ for\ managers|sprint\ pass\ benefit\ for\ directors|sprint\ pass\ benefit\ for\ drivers|sprint\ pass\ benefit\ for\ nurses|sprint\ pass\ benefit\ for\ trainees|sprint\ pass\ benefit\ for\ part\-time\ workers|sprint\ pass\ benefits\ for\ part\-time\ workers|sprint\ pass\ benefit\ for\ full\-time\ workers|sprint\ pass\ benefits\ for\ full\-time\ workers|sprint\ pass\ benefit\ for\ our\ contractors|sprint\ pass\ benefits\ for\ our\ contractors|sprint\ pass\ benefit\ of\ \$250|sprint\ pass\ benefit\ of\ \$300|sprint\ pass\ benefit\ worth\ \$100|sprint\ pass\ benefit\ worth\ \$500|sprint\ pass\ benefit\ up\ to\ \$100|sprint\ pass\ benefits\ up\ to\ \$100|sprint\ pass\ benefit\ \(monthly\)|sprint\ pass\ benefits\ \(monthly\)|sprint\ pass\ benefit\ \(remote\)|sprint\ pass\ benefit\ \(for\ employees\)|sprint\ pass\ benefit\ subsidy|sprint\ pass\ benefit\ discount|sprint\ pass\ benefit\ voucher|subsidized\ sprint\ pass\ benefit|subsidized\ sprint\ pass\ benefits|company\ sprint\ pass\ benefit|company\ sprint\ pass\ benefits|sprint\ pass\ benefit\ –\ program|sprint\ pass\ benefit\ –\ included|sprint\ pass\ benefit!!|sprint\ pass\ benefits!!|sprint\ pass\ benefit!\?|sprint\ pass\ benefit\ for\ students|sprint\ pass\ benefits\ for\ students|sprint\ pass\ benefit\ for\ learners|sprint\ pass\ benefits\ for\ learners|sprint\ pass\ benefit\ for\ pupils|sprint\ pass\ benefit\ for\ teachers|sprint\ pass\ benefit\ for\ parents|sprint\ pass\ benefit\ for\ graduates|sprint\ pass\ benefit\ for\ alumni|sprint\ pass\ benefit\ for\ a\ student|student\ sprint\ pass\ benefit|student\ sprint\ pass\ benefits|sprint\ pass\ benefit\ credit|sprint\ pass\ benefits\ credit|sprint\ pass\ benefit\ credits|sprint\ pass\ benefit\ worth\ \$250|sprint\ pass\ benefits\ worth\ \$250|sprint\ pass\ benefit\ worth\ \$50|sprint\ pass\ benefit\ worth\ \$200|sprint\ pass\ benefit\ worth\ \$75|sprint\ pass\ benefit\ worth\ \$150|sprint\ pass\ benefit\ of\ \$500|sprint\ pass\ benefits\ of\ \$500|sprint\ pass\ benefit\ up\ to\ \$250|sprint\ pass\ benefits\ up\ to\ \$250|sprint\ pass\ benefit\ allowance|sprint\ pass\ benefits\ allowance|sprint\ pass\ benefit\ cashback|sprint\ pass\ benefit\ rebate|sprint\ pass\ benefit\ refund|sprint\ pass\ benefit\-programs|sprint\ pass\ benefits\-programs|sprint\ pass\ benefit\-plans|sprint\ pass\ benefit\-packages|sprint\ pass\ benefit–program|sprint\ pass\ benefit–programs|sprint\ pass\ benefit–plan|sprint\ pass\ benefit–plans|sprint\ pass\ benefit–package|sprint\ pass\ benefit–packages|sprint\ pass\ benefits–program|sprint\ pass\ benefits–programs|sprint\ pass\ benefit—program|sprint\ pass\ benefit—programs|sprint\ pass\ benefit—plan|sprint\ pass\ benefit—package|sprint\ pass\ benefit\ \(staff\)|sprint\ pass\ benefits\ \(staff\)|sprint\ pass\ benefit\ \(employees\)|sprint\ pass\ benefit\ \(team\)|sprint\ pass\ benefit\ \(all\ staff\)|sprint\ pass\ benefit\ \(everyone\)|sprint\ pass\ benefit\ \(for\ staff\)|no\ sprint\ pass\ benefit|no\ sprint\ pass\ benefits|sprint\ pass\ benefit\ policy|sprint\ pass\ benefits\ policy|sprint\ pass\ benefit\ policies|sprint\ pass\ benefits–plan|sprint\ pass\ benefits–plans|sprint\ pass\ benefits–package|sprint\ pass\ benefits–packages|sprint\ pass\ benefits—program|sprint\ pass\ benefits—programs|sprint\ pass\ benefits—plan|sprint\ pass\ benefits—plans|sprint\ pass\ benefits—package|sprint\ pass\ benefits—packages|sprint\ pass\ benefit—plans|sprint\ pass\ benefit—packages|sprint\ pass\ benefit\-perk|sprint\ pass\ benefit\-perks|sprint\ pass\ benefits\-perk|sprint\ pass\ benefit\-scheme|sprint\ pass\ benefit\-schemes|sprint\ pass\ benefit\-option|sprint\ pass\ benefit\-options|sprint\ pass\ benefit\-policy|sprint\ pass\ benefit\-policies|sprint\ pass\ benefit\-entitlement|sprint\ pass\ benefit\-reimbursement|sprint\ pass\ benefit\-stipend|sprint\ pass\ benefit\-allowance|a\ sprint\ pass\ benefit\ plan|a\ sprint\ pass\ benefit\ plans|a\ sprint\ pass\ benefit\ package|a\ sprint\ pass\ benefit\ packages|a\ sprint\ pass\ benefits\ plan|a\ sprint\ pass\ benefits\ package|a\ sprint\ pass\ benefit\ perk|a\ sprint\ pass\ benefit\ scheme|a\ sprint\ pass\ benefit\ policy|the\ sprint\ pass\ benefit\ plan|the\ sprint\ pass\ benefit\ package|the\ sprint\ pass\ benefits\ plan|the\ sprint\ pass\ benefits\ package|the\ sprint\ pass\ benefit\ perk|the\ sprint\ pass\ benefit\ scheme|sprint\ pass\ benefit\ today|sprint\ pass\ benefits\ today|sprint\ pass\ benefit\ now|sprint\ pass\ benefits\ now|sprint\ pass\ benefit\ plan\ today|sprint\ pass\ benefit\ program\ today|sprint\ pass\ benefit\ of\ \$400|sprint\ pass\ benefits\ of\ \$400|sprint\ pass\ benefit\ worth\ \$400|sprint\ pass\ benefits\ worth\ \$400|sprint\ pass\ benefit\ up\ to\ \$400|sprint\ pass\ benefits\ up\ to\ \$400|sprint\ pass\ benefit\ of\ \$600|sprint\ pass\ benefits\ of\ \$600|sprint\ pass\ benefit\ worth\ \$600|sprint\ pass\ benefits\ worth\ \$600|sprint\ pass\ benefit\ up\ to\ \$600|sprint\ pass\ benefits\ up\ to\ \$600|sprint\ pass\ benefit\ of\ \$800|sprint\ pass\ benefits\ of\ \$800|sprint\ pass\ benefit\ worth\ \$800|sprint\ pass\ benefits\ worth\ \$800|sprint\ pass\ benefit\ up\ to\ \$800|sprint\ pass\ benefits\ up\ to\ \$800|sprint\ pass\ benefit\ for\ dads|sprint\ pass\ benefits\ for\ dads|sprint\ pass\ benefit\ for\ fathers|sprint\ pass\ benefits\ for\ fathers|sprint\ pass\ benefits\ for\ parents|sprint\ pass\ benefit\ for\ crew|sprint\ pass\ benefits\ for\ crew|sprint\ pass\ benefit\ for\ aides|sprint\ pass\ benefits\ for\ aides|sprint\ pass\ benefit\ for\ temps|sprint\ pass\ benefits\ for\ temps|sprint\ pass\ benefit\ for\ helpers|sprint\ pass\ benefits\ for\ helpers|sprint\ pass\ benefit\ for\ apprentices|sprint\ pass\ benefits\ for\ apprentices|sprint\ pass\ benefit\ for\ applicants|sprint\ pass\ benefits\ for\ applicants|sprint\ pass\ benefit\ for\ candidates|sprint\ pass\ benefits\ for\ candidates|sprint\ pass\ benefit\ for\ executives|sprint\ pass\ benefits\ for\ executives|sprint\ pass\ benefit\ bonus|sprint\ pass\ benefits\ bonus|sprint\ pass\ benefit\ grant|sprint\ pass\ benefits\ grant|sprint\ pass\ benefit\ points|sprint\ pass\ benefits\ points|sprint\ pass\ benefit\ reward|sprint\ pass\ benefits\ reward|sprint\ pass\ benefit\ coverage|sprint\ pass\ benefits\ coverage|sprint\ pass\ benefit\ fund|sprint\ pass\ benefits\ fund|sprint\ pass\ benefit\ support|sprint\ pass\ benefits\ support|additional\ sprint\ pass\ benefit|additional\ sprint\ pass\ benefits|extra\ sprint\ pass\ benefit|extra\ sprint\ pass\ benefits|sprint\ pass\ benefit\ \$400|sprint\ pass\ benefits\ \$400|sprint\ pass\ benefit\ \$600|sprint\ pass\ benefits\ \$600|sprint\ pass\ benefit\ \$800|sprint\ pass\ benefits\ \$800|sprint\ pass\ benefit\ \$900|sprint\ pass\ benefits\ \$900|sprint\ pass\ benefit\ of\ \$900|sprint\ pass\ benefits\ of\ \$900|sprint\ pass\ benefit\ worth\ \$900|sprint\ pass\ benefits\ worth\ \$900|sprint\ pass\ benefit\ up\ to\ \$900|sprint\ pass\ benefits\ up\ to\ \$900|sprint\ pass\ benefit\ for\ moms|sprint\ pass\ benefits\ for\ moms|sprint\ pass\ benefit\ for\ mothers|sprint\ pass\ benefits\ for\ mothers|sprint\ pass\ benefit\ for\ kids|sprint\ pass\ benefits\ for\ kids|sprint\ pass\ benefit\ for\ children|sprint\ pass\ benefits\ for\ children|sprint\ pass\ benefit\ for\ seniors|sprint\ pass\ benefits\ for\ seniors|sprint\ pass\ benefit\ for\ retirees|sprint\ pass\ benefits\ for\ retirees|sprint\ pass\ benefit\ for\ veterans|sprint\ pass\ benefits\ for\ veterans|sprint\ pass\ benefit\ for\ spouses|sprint\ pass\ benefits\ for\ spouses|sprint\ pass\ benefit\ for\ partners|sprint\ pass\ benefits\ for\ partners|sprint\ pass\ benefit\ for\ families|sprint\ pass\ benefits\ for\ families|sprint\ pass\ benefit\ for\ dependents|sprint\ pass\ benefits\ for\ dependents|sprint\ pass\ benefit\ card|sprint\ pass\ benefits\ card|sprint\ pass\ benefit\ pass|sprint\ pass\ benefits\ pass|sprint\ pass\ benefit\ access|sprint\ pass\ benefits\ access|sprint\ pass\ benefit\ entry|sprint\ pass\ benefits\ entry|sprint\ pass\ benefit\ \$1000|sprint\ pass\ benefits\ \$1000|sprint\ pass\ benefit\ worth\ \$1000|sprint\ pass\ benefits\ worth\ \$1000|sprint\ pass\ benefit\ up\ to\ \$1000|sprint\ pass\ benefits\ up\ to\ \$1000|sprint\ pass\ benefit\ \$125|sprint\ pass\ benefits\ \$125|sprint\ pass\ benefit\ \$175|sprint\ pass\ benefits\ \$175|sprint\ pass\ benefit\ for\ grandparents|sprint\ pass\ benefits\ for\ grandparents|sprint\ pass\ benefit\ for\ toddlers|sprint\ pass\ benefits\ for\ toddlers|sprint\ pass\ benefit\ for\ infants|sprint\ pass\ benefits\ for\ infants|sprint\ pass\ benefit\ for\ babies|sprint\ pass\ benefits\ for\ babies|sprint\ pass\ benefit\ for\ teens|sprint\ pass\ benefits\ for\ teens|sprint\ pass\ benefit\ for\ teenagers|sprint\ pass\ benefits\ for\ teenagers|sprint\ pass\ benefit\ for\ adults|sprint\ pass\ benefits\ for\ adults|sprint\ pass\ benefit\ for\ women|sprint\ pass\ benefits\ for\ women|sprint\ pass\ benefit\ for\ men|sprint\ pass\ benefits\ for\ men|sprint\ pass\ benefit\ for\ girls|sprint\ pass\ benefits\ for\ girls|sprint\ pass\ benefit\ for\ boys|sprint\ pass\ benefits\ for\ boys|sprint\ pass\ benefit\ ticket|sprint\ pass\ benefits\ ticket|sprint\ pass\ benefits\ voucher|sprint\ pass\ benefit\ membership|sprint\ pass\ benefits\ membership|sprint\ pass\ benefit\ subscription|sprint\ pass\ benefits\ subscription|sprint\ pass\ benefit\ \$1500|sprint\ pass\ benefits\ \$1500|sprint\ pass\ benefit\ worth\ \$1500|sprint\ pass\ benefits\ worth\ \$1500|sprint\ pass\ benefit\ up\ to\ \$1500|sprint\ pass\ benefits\ up\ to\ \$1500|sprint\ pass\ benefit\ \$225|sprint\ pass\ benefits\ \$225|sprint\ pass\ benefit\ \$275|sprint\ pass\ benefits\ \$275|sprint\ pass\ benefit\ is\ included|sprint\ pass\ benefits\ are\ included|sprint\ pass\ benefit\ is\ provided|sprint\ pass\ benefits\ are\ provided|sprint\ pass\ benefit\ \-\ included|sprint\ pass\ benefits\ \-\ included|sprint\ pass\ benefit\ \-\ provided|sprint\ pass\ benefits\ \-\ provided|a\ monthly\ sprint\ pass\ benefit|a\ monthly\ sprint\ pass\ benefits|the\ monthly\ sprint\ pass\ benefit|sprint\ pass\ benefit\ per\ month|sprint\ pass\ benefits\ per\ month|sprint\ pass\ benefit\ per\ year|sprint\ pass\ benefits\ per\ year|sprint\ pass\ benefit\ \(worth\ \$100\)|sprint\ pass\ benefits\ \(worth\ \$100\)|sprint\ pass\ benefit\ \&\ more|sprint\ pass\ benefits\ \&\ more|sprint\ pass\ benefit\ from\ day\ one|sprint\ pass\ benefits\ from\ day\ one|sprint\ pass\ benefit\ for\ every\ employee|sprint\ pass\ benefits\ for\ every\ employee|sprint\ pass\ benefit\ for\ each\ employee|sprint\ pass\ benefits\ for\ each\ employee|sprint\ pass\ benefit\ for\ every\ worker|sprint\ pass\ benefits\ for\ every\ worker|sprint\ pass\ benefit\ for\ each\ worker|sprint\ pass\ benefits\ for\ each\ worker|sprint\ pass\ benefit\ for\ employee|sprint\ pass\ benefits\ for\ employee|sprint\ pass\ benefit\ for\ worker|sprint\ pass\ benefits\ for\ worker|sprint\ pass\ benefit\ for\ all\ the\ staff|sprint\ pass\ benefits\ for\ all\ the\ staff|sprint\ pass\ benefit\ for\ all\ the\ employees|sprint\ pass\ benefits\ for\ all\ the\ employees|sprint\ pass\ benefit\ perks|sprint\ pass\ benefits\ perks|sprint\ pass\ benefit\ weekly|sprint\ pass\ benefits\ weekly|sprint\ pass\ benefit\ \$700|sprint\ pass\ benefits\ \$700|sprint\ pass\ benefit\ \$500|sprint\ pass\ benefits\ \$500|sprint\ pass\ benefit\ worth\ \$950|sprint\ pass\ benefits\ worth\ \$950|sprint\ pass\ benefit\ worth\ \$700|sprint\ pass\ benefits\ worth\ \$700|sprint\ pass\ benefit\ up\ to\ \$700|sprint\ pass\ benefits\ up\ to\ \$700|sprint\ pass\ benefit\ for\ sons|sprint\ pass\ benefits\ for\ sons|sprint\ pass\ benefit\ for\ daughters|sprint\ pass\ benefits\ for\ daughters|sprint\ pass\ benefit\ for\ siblings|sprint\ pass\ benefits\ for\ siblings|sprint\ pass\ benefit\ for\ brothers|sprint\ pass\ benefits\ for\ brothers|sprint\ pass\ benefit\ for\ sisters|sprint\ pass\ benefits\ for\ sisters|sprint\ pass\ benefit\ for\ husbands|sprint\ pass\ benefits\ for\ husbands|sprint\ pass\ benefit\ for\ wives|sprint\ pass\ benefits\ for\ wives|sprint\ pass\ benefit\ for\ grandchildren|sprint\ pass\ benefits\ for\ grandchildren|sprint\ pass\ benefit\ for\ nieces|sprint\ pass\ benefits\ for\ nieces|sprint\ pass\ benefit\ for\ nephews|sprint\ pass\ benefits\ for\ nephews|sprint\ pass\ benefit\ for\ uncles|sprint\ pass\ benefits\ for\ uncles|sprint\ pass\ benefit\ for\ aunts|sprint\ pass\ benefits\ for\ aunts|sprint\ pass\ benefit\ for\ cousins|sprint\ pass\ benefits\ for\ cousins|sprint\ pass\ benefit\ wallet|sprint\ pass\ benefits\ wallet|sprint\ pass\ benefit\ gift|sprint\ pass\ benefits\ gift|sprint\ pass\ benefit\ coupon|sprint\ pass\ benefits\ coupon|sprint\ pass\ benefit\ deal|sprint\ pass\ benefits\ deal|sprint\ pass\ benefit\ credit\ card|sprint\ pass\ benefits\ credit\ card|sprint\ pass\ benefit\ gift\ card|sprint\ pass\ benefits\ gift\ card|sprint\ pass\ benefit\ \$2000|sprint\ pass\ benefits\ \$2000|sprint\ pass\ benefit\ worth\ \$2000|sprint\ pass\ benefits\ worth\ \$2000|sprint\ pass\ benefit\ up\ to\ \$2000|sprint\ pass\ benefits\ up\ to\ \$2000|sprint\ pass\ benefit\ \$325|sprint\ pass\ benefits\ \$325|sprint\ pass\ benefit\ \$375|sprint\ pass\ benefits\ \$375|sprint\ pass\ benefit…|sprint\ pass\ benefits…|sprint\ pass\ benefit\ …|sprint\ pass\ benefits\ …|sprint\ pass\ benefit\-|sprint\ pass\ benefits\-|sprint\ pass\ benefit\ \-|sprint\ pass\ benefits\ \-|sprint\ pass\ benefit–|sprint\ pass\ benefits–|sprint\ pass\ benefit—|sprint\ pass\ benefits—|sprint\ pass\ benefit\ wallet\ for\ employees|sprint\ pass\ benefits\ wallet\ for\ employees|sprint\ pass\ benefit\ wallet\ for\ staff|sprint\ pass\ benefits\ wallet\ for\ staff|sprint\ pass\ benefit\ for\ in\-laws|sprint\ pass\ benefits\ for\ in\-laws|sprint\ pass\ benefit\ for\ stepchildren|sprint\ pass\ benefits\ for\ stepchildren|sprint\ pass\ benefit\ for\ stepkids|sprint\ pass\ benefits\ for\ stepkids|sprint\ pass\ benefit\ for\ foster\ children|sprint\ pass\ benefits\ for\ foster\ children|sprint\ pass\ benefit\ for\ adopted\ children|sprint\ pass\ benefits\ for\ adopted\ children|sprint\ pass\ benefit\ for\ godchildren|sprint\ pass\ benefits\ for\ godchildren|sprint\ pass\ benefit\ for\ grandsons|sprint\ pass\ benefits\ for\ grandsons|sprint\ pass\ benefit\ for\ granddaughters|sprint\ pass\ benefits\ for\ granddaughters|sprint\ pass\ benefit\ for\ great\-grandchildren|sprint\ pass\ benefits\ for\ great\-grandchildren|sprint\ pass\ benefit\ for\ parents\-in\-law|sprint\ pass\ benefits\ for\ parents\-in\-law|sprint\ pass\ benefit\ for\ mothers\-in\-law|sprint\ pass\ benefits\ for\ mothers\-in\-law|sprint\ pass\ benefit\ for\ fathers\-in\-law|sprint\ pass\ benefits\ for\ fathers\-in\-law|sprint\ pass\ benefit\ for\ sisters\-in\-law|sprint\ pass\ benefits\ for\ sisters\-in\-law|sprint\ pass\ benefit\ for\ brothers\-in\-law|sprint\ pass\ benefits\ for\ brothers\-in\-law|sprint\ pass\ benefit\ check|sprint\ pass\ benefits\ check|sprint\ pass\ benefit\ payout|sprint\ pass\ benefits\ payout|sprint\ pass\ benefit\ app|sprint\ pass\ benefits\ app|sprint\ pass\ benefit\ portal|sprint\ pass\ benefits\ portal|sprint\ pass\ benefit\ account|sprint\ pass\ benefits\ account|sprint\ pass\ benefit\ balance|sprint\ pass\ benefits\ balance|sprint\ pass\ benefit\ \$2500|sprint\ pass\ benefits\ \$2500|sprint\ pass\ benefit\ worth\ \$2500|sprint\ pass\ benefits\ worth\ \$2500|sprint\ pass\ benefit\ up\ to\ \$2500|sprint\ pass\ benefits\ up\ to\ \$2500|sprint\ pass\ benefit\ \$100|sprint\ pass\ benefits\ \$100|sprint\ pass\ benefit\ \$425|sprint\ pass\ benefits\ \$425|sprint\ pass\ benefit\ \$475|sprint\ pass\ benefits\ \$475|sprint\ pass\ benefit\ each\ month|sprint\ pass\ benefits\ each\ month|sprint\ pass\ benefit\ every\ month|sprint\ pass\ benefits\ every\ month|sprint\ pass\ benefit\ each\ year|sprint\ pass\ benefits\ each\ year|sprint\ pass\ benefit\ every\ year|sprint\ pass\ benefits\ every\ year|sprint\ pass\ benefit\ each\ week|sprint\ pass\ benefits\ each\ week|sprint\ pass\ benefit\ every\ week|sprint\ pass\ benefits\ every\ week|sprint\ pass\ benefit\ each\ day|sprint\ pass\ benefits\ each\ day|sprint\ pass\ benefit\ every\ day|sprint\ pass\ benefits\ every\ day|sprint\ pass\ benefit\ per\ week|sprint\ pass\ benefits\ per\ week|sprint\ pass\ benefit\ per\ day|sprint\ pass\ benefits\ per\ day|sprint\ pass\ benefit;|sprint\ pass\ benefits;|sprint\ pass\ benefit,|sprint\ pass\ benefits,|sprint\ pass\ benefit\ check\ for\ employees|sprint\ pass\ benefits\ check\ for\ employees|sprint\ pass\ benefit\ account\ for\ staff|sprint\ pass\ benefits\ account\ for\ staff|free\ sprint\ pass\ benefits\ for\ all\ staff|free\ sprint\ pass\ benefit\ for\ all\ employees|free\ sprint\ pass\ benefits\ for\ all\ employees|free\ sprint\ pass\ benefits\ for\ team|free\ sprint\ pass\ benefit\ for\ volunteers|free\ sprint\ pass\ benefits\ for\ volunteers|free\ sprint\ pass\ benefit\ for\ workers|free\ sprint\ pass\ benefits\ for\ workers|free\ sprint\ pass\ benefit\ for\ everyone|free\ sprint\ pass\ benefits\ for\ everyone|free\ sprint\ pass\ benefit\ for\ team\ members|free\ sprint\ pass\ benefits\ for\ team\ members|free\ sprint\ pass\ benefit\ for\ colleagues|free\ sprint\ pass\ benefits\ for\ colleagues|includes\ sprint\ pass\ benefit\ for\ staff|includes\ sprint\ pass\ benefits\ for\ staff|includes\ sprint\ pass\ benefit\ for\ employees|includes\ sprint\ pass\ benefits\ for\ employees|includes\ sprint\ pass\ benefit\ for\ all\ staff|includes\ sprint\ pass\ benefits\ for\ all\ staff|includes\ sprint\ pass\ benefit\ for\ all\ employees|includes\ sprint\ pass\ benefits\ for\ all\ employees|includes\ sprint\ pass\ benefit\ for\ team|includes\ sprint\ pass\ benefits\ for\ team|includes\ sprint\ pass\ benefit\ for\ volunteers|includes\ sprint\ pass\ benefits\ for\ volunteers|includes\ sprint\ pass\ benefit\ for\ workers|includes\ sprint\ pass\ benefits\ for\ workers|includes\ sprint\ pass\ benefit\ for\ everyone|includes\ sprint\ pass\ benefits\ for\ everyone|includes\ sprint\ pass\ benefit\ for\ team\ members|includes\ sprint\ pass\ benefits\ for\ team\ members|includes\ sprint\ pass\ benefit\ for\ colleagues|includes\ sprint\ pass\ benefits\ for\ colleagues|with\ sprint\ pass\ benefit\ for\ staff|with\ sprint\ pass\ benefits\ for\ staff|with\ sprint\ pass\ benefit\ for\ employees|with\ sprint\ pass\ benefits\ for\ employees|with\ sprint\ pass\ benefit\ for\ all\ staff|with\ sprint\ pass\ benefits\ for\ all\ staff|with\ sprint\ pass\ benefit\ for\ all\ employees|with\ sprint\ pass\ benefits\ for\ all\ employees|with\ sprint\ pass\ benefit\ for\ team|with\ sprint\ pass\ benefits\ for\ team|with\ sprint\ pass\ benefit\ for\ volunteers|with\ sprint\ pass\ benefits\ for\ volunteers|with\ sprint\ pass\ benefit\ for\ workers|with\ sprint\ pass\ benefits\ for\ workers|with\ sprint\ pass\ benefit\ for\ everyone|with\ sprint\ pass\ benefits\ for\ everyone|with\ sprint\ pass\ benefit\ for\ team\ members|with\ sprint\ pass\ benefits\ for\ team\ members|with\ sprint\ pass\ benefit\ for\ colleagues|with\ sprint\ pass\ benefits\ for\ colleagues|our\ sprint\ pass\ benefits\ for\ employees|our\ sprint\ pass\ benefit\ for\ all\ staff|our\ sprint\ pass\ benefits\ for\ all\ staff|our\ sprint\ pass\ benefit\ for\ all\ employees|our\ sprint\ pass\ benefits\ for\ all\ employees|our\ sprint\ pass\ benefits\ for\ team|our\ sprint\ pass\ benefit\ for\ volunteers|our\ sprint\ pass\ benefits\ for\ volunteers|our\ sprint\ pass\ benefit\ for\ workers|our\ sprint\ pass\ benefits\ for\ workers|our\ sprint\ pass\ benefit\ for\ everyone|our\ sprint\ pass\ benefits\ for\ everyone|our\ sprint\ pass\ benefit\ for\ team\ members|our\ sprint\ pass\ benefits\ for\ team\ members|our\ sprint\ pass\ benefit\ for\ colleagues|our\ sprint\ pass\ benefits\ for\ colleagues|your\ sprint\ pass\ benefits\ for\ staff|your\ sprint\ pass\ benefit\ for\ employees|your\ sprint\ pass\ benefits\ for\ employees|your\ sprint\ pass\ benefit\ for\ all\ staff|your\ sprint\ pass\ benefits\ for\ all\ staff|your\ sprint\ pass\ benefit\ for\ all\ employees|your\ sprint\ pass\ benefits\ for\ all\ employees|your\ sprint\ pass\ benefit\ for\ team|your\ sprint\ pass\ benefits\ for\ team|your\ sprint\ pass\ benefit\ for\ volunteers|your\ sprint\ pass\ benefits\ for\ volunteers|your\ sprint\ pass\ benefit\ for\ workers|your\ sprint\ pass\ benefits\ for\ workers|your\ sprint\ pass\ benefit\ for\ everyone|your\ sprint\ pass\ benefits\ for\ everyone|your\ sprint\ pass\ benefit\ for\ team\ members|your\ sprint\ pass\ benefits\ for\ team\ members|your\ sprint\ pass\ benefit\ for\ colleagues|your\ sprint\ pass\ benefits\ for\ colleagues|sprint\ pass\ benefit\ for\ widows|sprint\ pass\ benefits\ for\ widows|sprint\ pass\ benefit\ for\ widowers|sprint\ pass\ benefits\ for\ widowers|sprint\ pass\ benefit\ for\ orphans|sprint\ pass\ benefits\ for\ orphans|sprint\ pass\ benefit\ for\ foster\ parents|sprint\ pass\ benefits\ for\ foster\ parents|sprint\ pass\ benefit\ for\ single\ parents|sprint\ pass\ benefits\ for\ single\ parents|sprint\ pass\ benefit\ for\ new\ parents|sprint\ pass\ benefits\ for\ new\ parents|sprint\ pass\ benefit\ for\ expecting\ mothers|sprint\ pass\ benefits\ for\ expecting\ mothers|sprint\ pass\ benefit\ for\ pregnant\ women|sprint\ pass\ benefits\ for\ pregnant\ women|sprint\ pass\ benefit\ helpline|sprint\ pass\ benefits\ helpline|sprint\ pass\ benefit\ hotline|sprint\ pass\ benefits\ hotline|sprint\ pass\ benefit\ center|sprint\ pass\ benefits\ center|sprint\ pass\ benefit\ centre|sprint\ pass\ benefits\ centre|sprint\ pass\ benefit\ office|sprint\ pass\ benefits\ office|sprint\ pass\ benefit\ desk|sprint\ pass\ benefits\ desk|sprint\ pass\ benefit\ line|sprint\ pass\ benefits\ line|sprint\ pass\ benefit\ \$3000|sprint\ pass\ benefits\ \$3000|sprint\ pass\ benefit\ worth\ \$3000|sprint\ pass\ benefits\ worth\ \$3000|sprint\ pass\ benefit\ up\ to\ \$3000|sprint\ pass\ benefits\ up\ to\ \$3000|sprint\ pass\ benefit\ \$525|sprint\ pass\ benefits\ \$525|sprint\ pass\ benefit\ \$575|sprint\ pass\ benefits\ \$575|sprint\ pass\ benefit\ twice\ a\ month|sprint\ pass\ benefits\ twice\ a\ month|sprint\ pass\ benefit\ twice\ a\ year|sprint\ pass\ benefits\ twice\ a\ year|sprint\ pass\ benefit\ once\ a\ month|sprint\ pass\ benefits\ once\ a\ month|sprint\ pass\ benefit\ once\ a\ year|sprint\ pass\ benefits\ once\ a\ year|sprint\ pass\ benefit\.\.|sprint\ pass\ benefits\.\.|free\ sprint\-pass\ benefit|free\ sprint\-pass\ benefits|includes\ sprint\-pass\ benefit|includes\ sprint\-pass\ benefits|with\ sprint\-pass\ benefit|with\ sprint\-pass\ benefits|our\ sprint\-pass\ benefit|our\ sprint\-pass\ benefits|your\ sprint\-pass\ benefit|your\ sprint\-pass\ benefits|a\ sprint\-pass\ benefits|the\ sprint\-pass\ benefit|monthly\ sprint\-pass\ benefit|monthly\ sprint\-pass\ benefits|annual\ sprint\-pass\ benefit|annual\ sprint\-pass\ benefits|generous\ sprint\-pass\ benefit|generous\ sprint\-pass\ benefits|paid\ sprint\-pass\ benefit|paid\ sprint\-pass\ benefits|sprint\-pass\ benefits\ for\ employees|sprint\-pass\ benefits\ for\ all\ staff|sprint\-pass\ benefits\ for\ all\ employees|sprint\-pass\ benefits\ for\ team|sprint\-pass\ benefit\ for\ volunteers|sprint\-pass\ benefits\ for\ volunteers|sprint\-pass\ benefit\ for\ workers|sprint\-pass\ benefits\ for\ workers|sprint\-pass\ benefit\ for\ everyone|sprint\-pass\ benefits\ for\ everyone|sprint\-pass\ benefit\ for\ team\ members|sprint\-pass\ benefits\ for\ team\ members|sprint\-pass\ benefit\ for\ colleagues|sprint\-pass\ benefits\ for\ colleagues|sprint\-pass\ benefit\ for\ contractors|sprint\-pass\ benefits\ for\ contractors|sprint\-pass\ benefit\ for\ interns|sprint\-pass\ benefits\ for\ interns|sprint\-pass\ benefit\ package|sprint\-pass\ benefits\ package|sprint\-pass\ benefit\ scheme|sprint\-pass\ benefits\ scheme|sprint\-pass\ benefit\ policy|sprint\-pass\ benefits\ policy|sprint\-pass\ benefit\ perk|sprint\-pass\ benefits\ perk|sprint\-pass\ benefit\ options|sprint\-pass\ benefits\ options|sprint\ pass\ benefit\ \$3500|sprint\ pass\ benefits\ \$3500|sprint\ pass\ benefit\ worth\ \$3500|sprint\ pass\ benefits\ worth\ \$3500|sprint\ pass\ benefit\ up\ to\ \$3500|sprint\ pass\ benefits\ up\ to\ \$3500|sprint\ pass\ benefit\ \$625|sprint\ pass\ benefits\ \$625|sprint\ pass\ benefit\ \$675|sprint\ pass\ benefits\ \$675|sprint\ pass\ benefit\ for\ stepparents|sprint\ pass\ benefits\ for\ stepparents|sprint\ pass\ benefit\ for\ stepmothers|sprint\ pass\ benefits\ for\ stepmothers|sprint\ pass\ benefit\ for\ stepfathers|sprint\ pass\ benefits\ for\ stepfathers|sprint\ pass\ benefit\ for\ godparents|sprint\ pass\ benefits\ for\ godparents|sprint\ pass\ benefit\ for\ godmothers|sprint\ pass\ benefits\ for\ godmothers|sprint\ pass\ benefit\ for\ godfathers|sprint\ pass\ benefits\ for\ godfathers|sprint\ pass\ benefit\ for\ boyfriends|sprint\ pass\ benefits\ for\ boyfriends|sprint\ pass\ benefit\ for\ girlfriends|sprint\ pass\ benefits\ for\ girlfriends|sprint\ pass\ benefit\ marketplace|sprint\ pass\ benefits\ marketplace|sprint\ pass\ benefit\ store|sprint\ pass\ benefits\ store|sprint\ pass\ benefit\ shop|sprint\ pass\ benefits\ shop|sprint\ pass\ benefit\ catalog|sprint\ pass\ benefits\ catalog|sprint\ pass\ benefit\ catalogue|sprint\ pass\ benefits\ catalogue|sprint\ pass\ benefit\ directory|sprint\ pass\ benefits\ directory|sprint\ pass\ benefit\ guide|sprint\ pass\ benefits\ guide|sprint\ pass\ benefit\ handbook|sprint\ pass\ benefits\ handbook|sprint\ pass\ benefit\ every\ other\ month|sprint\ pass\ benefits\ every\ other\ month|sprint\ pass\ benefit\ every\ other\ year|sprint\ pass\ benefits\ every\ other\ year|sprint\ pass\ benefit\ every\ other\ week|sprint\ pass\ benefits\ every\ other\ week|sprint\ pass\ benefit\ twice\ weekly|sprint\ pass\ benefits\ twice\ weekly|sprint\ pass\ benefit\ twice\ monthly|sprint\ pass\ benefits\ twice\ monthly|sprint\ pass\ benefit\ twice\ yearly|sprint\ pass\ benefits\ twice\ yearly|sprint\ pass\ benefit\ once\ weekly|sprint\ pass\ benefits\ once\ weekly|sprint\ pass\ benefits\.\.\.|"sprint\ pass\ benefit"|"sprint\ pass\ benefits"|'sprint\ pass\ benefit'|'sprint\ pass\ benefits'|“sprint\ pass\ benefit”|“sprint\ pass\ benefits”|‘sprint\ pass\ benefit’|‘sprint\ pass\ benefits’|\[sprint\ pass\ benefit\]|\[sprint\ pass\ benefits\]|\{sprint\ pass\ benefit\}|\{sprint\ pass\ benefits\}|«sprint\ pass\ benefit»|«sprint\ pass\ benefits»|\(sprint\ pass\ benefit|\(sprint\ pass\ benefits|\[sprint\ pass\ benefit|\[sprint\ pass\ benefits|sprint​\ pass\ benefit|sprint​\ pass\ benefits|sprint\ pass\ bene​fit|sprint\ pass\ bene​fits|sprint‌\ pass\ benefit|sprint‌\ pass\ benefits|sprint\ pass\ bene‌fit|sprint\ pass\ bene‌fits|sprint‍\ pass\ benefit|sprint‍\ pass\ benefits|sprint\ pass\ bene‍fit|sprint\ pass\ bene‍fits|sprint­\ pass\ benefit|sprint­\ pass\ benefits|sprint\ pass\ bene­fit|sprint\ pass\ bene­fits|sprint⁠\ pass\ benefit|sprint⁠\ pass\ benefits|sprint\ pass\ bene⁠fit|sprint\ pass\ bene⁠fits|sprint﻿\ pass\ benefit|sprint﻿\ pass\ benefits|sprint\ pass\ bene﻿fit|sprint\ pass\ bene﻿fits|sprint\ pass\ benefit\ \&\ perks|sprint\ pass\ benefits\ \&\ perks|sprint\ pass\ benefit\ \+\ perks|sprint\ pass\ benefits\ \+\ perks|sprint\ pass\ benefit\ \&\ benefits|sprint\ pass\ benefits\ \&\ benefits|sprint\ pass\ benefit\ \+\ benefits|sprint\ pass\ benefits\ \+\ benefits|sprint\ pass\ benefit\ \&\ extras|sprint\ pass\ benefits\ \&\ extras|sprint\ pass\ benefit\ \+\ extras|sprint\ pass\ benefits\ \+\ extras|plus\ sprint\ pass\ benefit|plus\ sprint\ pass\ benefits|plus\ sprint\ pass\ benefit\ program|plus\ sprint\ pass\ benefits\ program|also\ sprint\ pass\ benefit|also\ sprint\ pass\ benefits|also\ sprint\ pass\ benefit\ program|also\ sprint\ pass\ benefits\ program|our\ sprint\ pass\ benefit\ scheme|our\ sprint\ pass\ benefits\ scheme|our\ sprint\ pass\ benefit\ perk|our\ sprint\ pass\ benefits\ perk|your\ sprint\ pass\ benefits\ program|your\ sprint\ pass\ benefits\ plan|your\ sprint\ pass\ benefit\ package|your\ sprint\ pass\ benefits\ package|your\ sprint\ pass\ benefit\ scheme|your\ sprint\ pass\ benefits\ scheme|your\ sprint\ pass\ benefit\ perk|your\ sprint\ pass\ benefits\ perk|the\ sprint\ pass\ benefits\ program|the\ sprint\ pass\ benefits\ scheme|the\ sprint\ pass\ benefits\ perk|a\ sprint\ pass\ benefits\ scheme|a\ sprint\ pass\ benefits\ perk|free\ sprint\ pass\ benefit\ package|free\ sprint\ pass\ benefits\ package|free\ sprint\ pass\ benefit\ scheme|free\ sprint\ pass\ benefits\ scheme|free\ sprint\ pass\ benefit\ perk|free\ sprint\ pass\ benefits\ perk|staff\ sprint\ pass\ benefits\ program|staff\ sprint\ pass\ benefit\ plan|staff\ sprint\ pass\ benefits\ plan|staff\ sprint\ pass\ benefit\ package|staff\ sprint\ pass\ benefits\ package|staff\ sprint\ pass\ benefit\ scheme|staff\ sprint\ pass\ benefits\ scheme|staff\ sprint\ pass\ benefit\ perk|staff\ sprint\ pass\ benefits\ perk|employee\ sprint\ pass\ benefits\ plan|employee\ sprint\ pass\ benefit\ package|employee\ sprint\ pass\ benefits\ package|employee\ sprint\ pass\ benefit\ scheme|employee\ sprint\ pass\ benefits\ scheme|employee\ sprint\ pass\ benefit\ perk|employee\ sprint\ pass\ benefits\ perk|monthly\ sprint\ pass\ benefit\ scheme|monthly\ sprint\ pass\ benefits\ scheme|monthly\ sprint\ pass\ benefit\ perk|monthly\ sprint\ pass\ benefits\ perk|annual\ sprint\ pass\ benefits\ program|annual\ sprint\ pass\ benefits\ plan|annual\ sprint\ pass\ benefits\ package|annual\ sprint\ pass\ benefit\ scheme|annual\ sprint\ pass\ benefits\ scheme|annual\ sprint\ pass\ benefit\ perk|annual\ sprint\ pass\ benefits\ perk|generous\ sprint\ pass\ benefits\ plan|generous\ sprint\ pass\ benefits\ package|generous\ sprint\ pass\ benefit\ scheme|generous\ sprint\ pass\ benefits\ scheme|generous\ sprint\ pass\ benefit\ perk|generous\ sprint\ pass\ benefits\ perk|paid\ sprint\ pass\ benefit\ program|paid\ sprint\ pass\ benefits\ program|paid\ sprint\ pass\ benefit\ plan|paid\ sprint\ pass\ benefits\ plan|paid\ sprint\ pass\ benefit\ package|paid\ sprint\ pass\ benefits\ package|paid\ sprint\ pass\ benefit\ scheme|paid\ sprint\ pass\ benefits\ scheme|paid\ sprint\ pass\ benefit\ perk|paid\ sprint\ pass\ benefits\ perk|includes\ sprint\ pass\ benefits\ program|includes\ sprint\ pass\ benefit\ plan|includes\ sprint\ pass\ benefits\ plan|includes\ sprint\ pass\ benefit\ package|includes\ sprint\ pass\ benefits\ package|includes\ sprint\ pass\ benefit\ scheme|includes\ sprint\ pass\ benefits\ scheme|includes\ sprint\ pass\ benefit\ perk|includes\ sprint\ pass\ benefits\ perk|with\ sprint\ pass\ benefit\ program|with\ sprint\ pass\ benefits\ program|with\ sprint\ pass\ benefit\ plan|with\ sprint\ pass\ benefits\ plan|with\ sprint\ pass\ benefit\ package|with\ sprint\ pass\ benefits\ package|with\ sprint\ pass\ benefit\ scheme|with\ sprint\ pass\ benefits\ scheme|with\ sprint\ pass\ benefit\ perk|with\ sprint\ pass\ benefits\ perk|sprint\ pass\ benefit\ for\ fiances|sprint\ pass\ benefits\ for\ fiances|sprint\ pass\ benefit\ for\ fiancees|sprint\ pass\ benefits\ for\ fiancees|sprint\ pass\ benefit\ for\ roommates|sprint\ pass\ benefits\ for\ roommates|sprint\ pass\ benefit\ for\ housemates|sprint\ pass\ benefits\ for\ housemates|sprint\ pass\ benefit\ for\ neighbors|sprint\ pass\ benefits\ for\ neighbors|sprint\ pass\ benefit\ for\ neighbours|sprint\ pass\ benefits\ for\ neighbours|sprint\ pass\ benefit\ for\ guests|sprint\ pass\ benefits\ for\ guests|sprint\ pass\ benefit\ for\ visitors|sprint\ pass\ benefits\ for\ visitors|sprint\ pass\ benefit\ lounge|sprint\ pass\ benefits\ lounge|sprint\ pass\ benefit\ room|sprint\ pass\ benefits\ room|sprint\ pass\ benefit\ space|sprint\ pass\ benefits\ space|sprint\ pass\ benefit\ area|sprint\ pass\ benefits\ area|sprint\ pass\ benefit\ zone|sprint\ pass\ benefits\ zone|sprint\ pass\ benefit\ corner|sprint\ pass\ benefits\ corner|sprint\ pass\ benefit\ hub|sprint\ pass\ benefits\ hub|sprint\ pass\ benefit\ club|sprint\ pass\ benefits\ club|sprint\ pass\ benefit\ \$4000|sprint\ pass\ benefits\ \$4000|sprint\ pass\ benefit\ worth\ \$4000|sprint\ pass\ benefits\ worth\ \$4000|sprint\ pass\ benefit\ up\ to\ \$4000|sprint\ pass\ benefits\ up\ to\ \$4000|sprint\ pass\ benefit\ \$725|sprint\ pass\ benefits\ \$725|sprint\ pass\ benefit\ \$775|sprint\ pass\ benefits\ \$775|sprint\ pass\ benefit\ every\ fortnight|sprint\ pass\ benefits\ every\ fortnight|sprint\ pass\ benefit\ fortnightly|sprint\ pass\ benefits\ fortnightly|sprint\ pass\ benefit\ biweekly|sprint\ pass\ benefits\ biweekly|sprint\ pass\ benefit\ every\ two\ weeks|sprint\ pass\ benefits\ every\ two\ weeks|sprint\ pass\ benefit\ every\ two\ months|sprint\ pass\ benefits\ every\ two\ months|sprint\ pass\ benefit\~|sprint\ pass\ benefits\~|sprint\ pass\ benefit\*|sprint\ pass\ benefits\*|sprint\ pass\ benefit\ for\ landlords|sprint\ pass\ benefits\ for\ landlords|sprint\ pass\ benefit\ for\ landladies|sprint\ pass\ benefits\ for\ landladies|sprint\ pass\ benefit\ for\ tenants|sprint\ pass\ benefits\ for\ tenants|sprint\ pass\ benefit\ for\ renters|sprint\ pass\ benefits\ for\ renters|sprint\ pass\ benefit\ for\ homeowners|sprint\ pass\ benefits\ for\ homeowners|sprint\ pass\ benefit\ for\ residents|sprint\ pass\ benefits\ for\ residents|sprint\ pass\ benefit\ for\ occupants|sprint\ pass\ benefits\ for\ occupants|sprint\ pass\ benefit\ for\ dwellers|sprint\ pass\ benefits\ for\ dwellers|sprint\ pass\ benefit\ for\ lodgers|sprint\ pass\ benefits\ for\ lodgers|sprint\ pass\ benefit\ for\ boarders|sprint\ pass\ benefits\ for\ boarders|sprint\ pass\ benefit\ arena|sprint\ pass\ benefits\ arena|sprint\ pass\ benefit\ stadium|sprint\ pass\ benefits\ stadium|sprint\ pass\ benefit\ venue|sprint\ pass\ benefits\ venue|sprint\ pass\ benefit\ campus|sprint\ pass\ benefits\ campus|sprint\ pass\ benefit\ facility|sprint\ pass\ benefits\ facility|sprint\ pass\ benefit\ complex|sprint\ pass\ benefits\ complex|sprint\ pass\ benefit\ pavilion|sprint\ pass\ benefits\ pavilion|sprint\ pass\ benefit\ terrace|sprint\ pass\ benefits\ terrace|sprint\ pass\ benefit\ balcony|sprint\ pass\ benefits\ balcony|sprint\ pass\ benefit\ deck|sprint\ pass\ benefits\ deck|sprint\ pass\ benefit\ patio|sprint\ pass\ benefits\ patio|sprint\ pass\ benefit\ \$4500|sprint\ pass\ benefits\ \$4500|sprint\ pass\ benefit\ worth\ \$4500|sprint\ pass\ benefits\ worth\ \$4500|sprint\ pass\ benefit\ up\ to\ \$4500|sprint\ pass\ benefits\ up\ to\ \$4500|sprint\ pass\ benefit\ \$825|sprint\ pass\ benefits\ \$825|sprint\ pass\ benefit\ \$875|sprint\ pass\ benefits\ \$875|sprint\ pass\ benefit\ each\ quarter|sprint\ pass\ benefits\ each\ quarter|sprint\ pass\ benefit\ per\ quarter|sprint\ pass\ benefits\ per\ quarter|sprint\ pass\ benefit\ every\ semester|sprint\ pass\ benefits\ every\ semester|sprint\ pass\ benefit\ each\ semester|sprint\ pass\ benefits\ each\ semester|sprint\ pass\ benefit\ per\ semester|sprint\ pass\ benefits\ per\ semester|sprint\ pass\ benefit\ every\ trimester|sprint\ pass\ benefits\ every\ trimester|sprint\ pass\ benefit\^|sprint\ pass\ benefits\^|sprint\ pass\ benefit\#|sprint\ pass\ benefits\#|sprint\ pass\ benefit@|sprint\ pass\ benefits@|•sprint\ pass\ benefit|•sprint\ pass\ benefits|\*\ sprint\ pass\ benefit|\*\ sprint\ pass\ benefits|>\ sprint\ pass\ benefit|>\ sprint\ pass\ benefits|—\ sprint\ pass\ benefit|—\ sprint\ pass\ benefits|–\ sprint\ pass\ benefit|–\ sprint\ pass\ benefits|enjoy\ sprint\ pass\ benefit|enjoy\ sprint\ pass\ benefits|enjoy\ sprint\ pass\ benefit\ program|enjoy\ sprint\ pass\ benefits\ program|get\ sprint\ pass\ benefit|get\ sprint\ pass\ benefits|get\ sprint\ pass\ benefit\ program|get\ sprint\ pass\ benefits\ program|receive\ sprint\ pass\ benefit|receive\ sprint\ pass\ benefits|receive\ sprint\ pass\ benefit\ program|receive\ sprint\ pass\ benefits\ program|offering\ sprint\ pass\ benefit|offering\ sprint\ pass\ benefits|offering\ sprint\ pass\ benefit\ program|offering\ sprint\ pass\ benefits\ program|providing\ sprint\ pass\ benefit|providing\ sprint\ pass\ benefits|providing\ sprint\ pass\ benefit\ program|providing\ sprint\ pass\ benefits\ program|featuring\ sprint\ pass\ benefit|featuring\ sprint\ pass\ benefits|featuring\ sprint\ pass\ benefit\ program|featuring\ sprint\ pass\ benefits\ program|sprint\ pass\ benefit\ \&\ rewards|sprint\ pass\ benefits\ \&\ rewards|sprint\ pass\ benefit\ \+\ rewards|sprint\ pass\ benefits\ \+\ rewards|sprint\ pass\ benefit\ \&\ savings|sprint\ pass\ benefits\ \&\ savings|sprint\ pass\ benefit\ \+\ savings|sprint\ pass\ benefits\ \+\ savings|sprint\ pass\ benefit\ \&\ discounts|sprint\ pass\ benefits\ \&\ discounts|sprint\ pass\ benefit\ \+\ discounts|sprint\ pass\ benefits\ \+\ discounts|‹sprint\ pass\ benefit›|‹sprint\ pass\ benefits›|„sprint\ pass\ benefit“|„sprint\ pass\ benefits“|〈sprint\ pass\ benefit〉|〈sprint\ pass\ benefits〉|​sprint\ pass\ benefit|​sprint\ pass\ benefits|sprint\ pass\ benefit​|sprint\ pass\ benefits​|⁠sprint\ pass\ benefit|⁠sprint\ pass\ benefits|sprint\ pass\ benefit⁠|sprint\ pass\ benefits⁠|﻿sprint\ pass\ benefit|﻿sprint\ pass\ benefits|sprint\ pass\ benefit﻿|sprint\ pass\ benefits﻿|great\ sprint\ pass\ benefit|great\ sprint\ pass\ benefits|great\ sprint\ pass\ benefit\ program|discounted\ sprint\ pass\ benefit|discounted\ sprint\ pass\ benefits|discounted\ sprint\ pass\ benefit\ program|employer\-paid\ sprint\ pass\ benefit|employer\-paid\ sprint\ pass\ benefits|employer\-paid\ sprint\ pass\ benefit\ program|company\-paid\ sprint\ pass\ benefit|company\-paid\ sprint\ pass\ benefits|company\-paid\ sprint\ pass\ benefit\ program|exclusive\ sprint\ pass\ benefit|exclusive\ sprint\ pass\ benefits|exclusive\ sprint\ pass\ benefit\ program|premium\ sprint\ pass\ benefit|premium\ sprint\ pass\ benefits|premium\ sprint\ pass\ benefit\ program|sprint\ pass\ benefit\ after\ probation|sprint\ pass\ benefits\ after\ probation|sprint\ pass\ benefit\ for\ part\-time\ employees|sprint\ pass\ benefits\ for\ part\-time\ employees|sprint\ pass\ benefit\ for\ full\-time\ employees|sprint\ pass\ benefits\ for\ full\-time\ employees|sprint\ pass\ benefit\?\?|sprint\ pass\ benefits\?\?|sprint\ pass\ benefits!\?|sprint\ pass\ benefit\ for\ customers|sprint\ pass\ benefits\ for\ customers|sprint\ pass\ benefit\ for\ clients|sprint\ pass\ benefits\ for\ clients|sprint\ pass\ benefits\ for\ members|sprint\ pass\ benefit\ for\ subscribers|sprint\ pass\ benefits\ for\ subscribers|sprint\ pass\ benefit\ for\ patrons|sprint\ pass\ benefits\ for\ patrons|sprint\ pass\ benefit\ for\ shoppers|sprint\ pass\ benefits\ for\ shoppers|sprint\ pass\ benefit\ for\ buyers|sprint\ pass\ benefits\ for\ buyers|sprint\ pass\ benefit\ for\ users|sprint\ pass\ benefits\ for\ users|sprint\ pass\ benefit\ studio|sprint\ pass\ benefits\ studio|sprint\ pass\ benefit\ gymnasium|sprint\ pass\ benefits\ gymnasium|sprint\ pass\ benefit\ courtyard|sprint\ pass\ benefits\ courtyard|sprint\ pass\ benefit\ garden|sprint\ pass\ benefits\ garden|sprint\ pass\ benefit\ rooftop|sprint\ pass\ benefits\ rooftop|sprint\ pass\ benefit\ clubhouse|sprint\ pass\ benefits\ clubhouse|sprint\ pass\ benefit\ lodge|sprint\ pass\ benefits\ lodge|sprint\ pass\ benefit\ resort|sprint\ pass\ benefits\ resort|sprint\ pass\ benefit\ \$5000|sprint\ pass\ benefits\ \$5000|sprint\ pass\ benefit\ worth\ \$5000|sprint\ pass\ benefits\ worth\ \$5000|sprint\ pass\ benefit\ up\ to\ \$5000|sprint\ pass\ benefits\ up\ to\ \$5000|sprint\ pass\ benefit\ \$925|sprint\ pass\ benefits\ \$925|sprint\ pass\ benefit\ \$975|sprint\ pass\ benefits\ \$975|sprint\ pass\ benefit\ per\ annum|sprint\ pass\ benefits\ per\ annum|sprint\ pass\ benefit\ each\ trimester|sprint\ pass\ benefits\ each\ trimester|sprint\ pass\ benefit\ per\ trimester|sprint\ pass\ benefits\ per\ trimester|sprint\ pass\ benefit\ every\ academic\ year|sprint\ pass\ benefits\ every\ academic\ year|sprint\ pass\ benefit\ each\ academic\ year|sprint\ pass\ benefits\ each\ academic\ year|claim\ sprint\ pass\ benefit|claim\ sprint\ pass\ benefits|redeem\ sprint\ pass\ benefit|redeem\ sprint\ pass\ benefits|unlock\ sprint\ pass\ benefit|unlock\ sprint\ pass\ benefits|access\ sprint\ pass\ benefit|access\ sprint\ pass\ benefits|explore\ sprint\ pass\ benefit|explore\ sprint\ pass\ benefits|discover\ sprint\ pass\ benefit|discover\ sprint\ pass\ benefits|sprint\ pass\ benefit\ \&\ bonuses|sprint\ pass\ benefits\ \&\ bonuses|sprint\ pass\ benefit\ \+\ bonuses|sprint\ pass\ benefits\ \+\ bonuses|sprint\ pass\ benefit\ \&\ offers|sprint\ pass\ benefits\ \&\ offers|sprint\ pass\ benefit\ \+\ offers|sprint\ pass\ benefits\ \+\ offers|sprint\ pass\ benefit\ \&\ deals|sprint\ pass\ benefits\ \&\ deals|sprint\ pass\ benefit\ \+\ deals|sprint\ pass\ benefits\ \+\ deals|《sprint\ pass\ benefit》|《sprint\ pass\ benefits》|「sprint\ pass\ benefit」|「sprint\ pass\ benefits」|【sprint\ pass\ benefit】|【sprint\ pass\ benefits】|sprint\ pass\ benefit%|sprint\ pass\ benefits%|amazing\ sprint\ pass\ benefit|amazing\ sprint\ pass\ benefits|amazing\ sprint\ pass\ benefit\ program|wonderful\ sprint\ pass\ benefit|wonderful\ sprint\ pass\ benefits|wonderful\ sprint\ pass\ benefit\ program|outstanding\ sprint\ pass\ benefit|outstanding\ sprint\ pass\ benefits|outstanding\ sprint\ pass\ benefit\ program|exceptional\ sprint\ pass\ benefit|exceptional\ sprint\ pass\ benefits|exceptional\ sprint\ pass\ benefit\ program|special\ sprint\ pass\ benefit|special\ sprint\ pass\ benefits|special\ sprint\ pass\ benefit\ program|unique\ sprint\ pass\ benefit|unique\ sprint\ pass\ benefits|unique\ sprint\ pass\ benefit\ program|\$200\ sprint\ pass\ benefit|\$200\ sprint\ pass\ benefits|\$500\ sprint\ pass\ benefit|\$500\ sprint\ pass\ benefits|sprint\ pass\ benefit\ up\ to\ \$500|sprint\ pass\ benefits\ up\ to\ \$500|sprint\ pass\ benefit\ on\ fridays|sprint\ pass\ benefits\ on\ fridays|sprint\ pass\ benefit\ on\ weekends|sprint\ pass\ benefits\ on\ weekends|sprint\ pass\ benefit\ every\ friday|sprint\ pass\ benefit\ each\ friday|sprint\ pass\ benefit\ for\ athletes|sprint\ pass\ benefits\ for\ athletes|sprint\ pass\ benefit\ for\ players|sprint\ pass\ benefits\ for\ players|sprint\ pass\ benefit\ for\ coaches|sprint\ pass\ benefits\ for\ coaches|sprint\ pass\ benefit\ for\ referees|sprint\ pass\ benefits\ for\ referees|sprint\ pass\ benefit\ for\ spectators|sprint\ pass\ benefits\ for\ spectators|sprint\ pass\ benefit\ for\ fans|sprint\ pass\ benefits\ for\ fans|sprint\ pass\ benefit\ for\ supporters|sprint\ pass\ benefits\ for\ supporters|sprint\ pass\ benefit\ field|sprint\ pass\ benefits\ field|sprint\ pass\ benefit\ court|sprint\ pass\ benefits\ court|sprint\ pass\ benefit\ pitch|sprint\ pass\ benefits\ pitch|sprint\ pass\ benefit\ rink|sprint\ pass\ benefits\ rink|sprint\ pass\ benefit\ pool|sprint\ pass\ benefits\ pool|sprint\ pass\ benefit\ track|sprint\ pass\ benefits\ track|sprint\ pass\ benefit\ trail|sprint\ pass\ benefits\ trail|sprint\ pass\ benefit\ beach|sprint\ pass\ benefits\ beach|sprint\ pass\ benefit\ \$5500|sprint\ pass\ benefits\ \$5500|sprint\ pass\ benefit\ worth\ \$5500|sprint\ pass\ benefits\ worth\ \$5500|sprint\ pass\ benefit\ up\ to\ \$5500|sprint\ pass\ benefits\ up\ to\ \$5500|sprint\ pass\ benefit\ \$1025|sprint\ pass\ benefits\ \$1025|sprint\ pass\ benefit\ \$1075|sprint\ pass\ benefits\ \$1075|sprint\ pass\ benefit\ each\ season|sprint\ pass\ benefits\ each\ season|sprint\ pass\ benefit\ per\ season|sprint\ pass\ benefits\ per\ season|sprint\ pass\ benefit\ every\ term|sprint\ pass\ benefits\ every\ term|sprint\ pass\ benefit\ each\ term|sprint\ pass\ benefits\ each\ term|sprint\ pass\ benefit\ per\ term|sprint\ pass\ benefits\ per\ term|join\ sprint\ pass\ benefit|join\ sprint\ pass\ benefits|try\ sprint\ pass\ benefit|try\ sprint\ pass\ benefits|book\ sprint\ pass\ benefit|book\ sprint\ pass\ benefits|reserve\ sprint\ pass\ benefit|reserve\ sprint\ pass\ benefits|schedule\ sprint\ pass\ benefit|schedule\ sprint\ pass\ benefits|attend\ sprint\ pass\ benefit|attend\ sprint\ pass\ benefits|sprint\ pass\ benefit\ \&\ prizes|sprint\ pass\ benefits\ \&\ prizes|sprint\ pass\ benefit\ \+\ prizes|sprint\ pass\ benefits\ \+\ prizes|sprint\ pass\ benefit\ \&\ gifts|sprint\ pass\ benefits\ \&\ gifts|sprint\ pass\ benefit\ \+\ gifts|sprint\ pass\ benefits\ \+\ gifts|sprint\ pass\ benefit\ \&\ treats|sprint\ pass\ benefits\ \&\ treats|sprint\ pass\ benefit\ \+\ treats|sprint\ pass\ benefits\ \+\ treats|〔sprint\ pass\ benefit〕|〔sprint\ pass\ benefits〕|『sprint\ pass\ benefit』|『sprint\ pass\ benefits』|sprint\ pass\ benefit_|sprint\ pass\ benefits_|sprint\ pass\ benefit>|sprint\ pass\ benefits>|our\ weekly\ sprint\ pass\ benefit|our\ weekly\ sprint\ pass\ benefits|our\ monthly\ sprint\ pass\ benefit|our\ monthly\ sprint\ pass\ benefits|sprint\ pass\ benefits\ of\ \$75|weekly\ sprint\ pass\ benefits\ package|sprint\ pass\ benefit\ for\ casual\ staff|sprint\ pass\ benefits\ for\ casual\ staff|sprint\ pass\ benefit\ for\ agency\ staff|sprint\ pass\ benefits\ for\ agency\ staff|sprint\ pass\ benefit\ for\ associates|sprint\ pass\ benefits\ for\ associates|sprint\ pass\ benefit\ for\ consultants|sprint\ pass\ benefits\ for\ consultants|sprint\ pass\ benefit\ for\ bar\ staff|sprint\ pass\ benefits\ for\ bar\ staff|sprint\ pass\ benefit\ for\ leadership|sprint\ pass\ benefits\ for\ leadership|sprint\ pass\ benefit\ for\ supervisors|sprint\ pass\ benefits\ for\ supervisors|sprint\ pass\ benefit\ of\ 200\ dollars|sprint\ pass\ benefits\ of\ 200\ dollars|sprint\ pass\ benefit\ for\ employees\ only|sprint\ pass\ benefits\ for\ employees\ only|sprint\ pass\ benefit\ up\ to\ \$50|sprint\ pass\ benefits\ up\ to\ \$50|sprint\ pass\ benefit\ \$50|sprint\ pass\ benefits\ \$50|sprint\ pass\ benefit\ \-\ free|sprint\ pass\ benefits\ \-\ free|sprint\ pass\ benefit\ starting\ now|sprint\ pass\ benefits\ starting\ now|unlimited\ sprint\ pass\ benefit|unlimited\ sprint\ pass\ benefits|unlimited\ sprint\ pass\ benefit\ program|full\ sprint\ pass\ benefit|full\ sprint\ pass\ benefits|full\ sprint\ pass\ benefit\ program|comprehensive\ sprint\ pass\ benefit|comprehensive\ sprint\ pass\ benefits|comprehensive\ sprint\ pass\ benefit\ program|onsite\ sprint\ pass\ benefit|onsite\ sprint\ pass\ benefits|onsite\ sprint\ pass\ benefit\ program|on\-site\ sprint\ pass\ benefit|on\-site\ sprint\ pass\ benefits|on\-site\ sprint\ pass\ benefit\ program|sprint\ pass\ benefit\ programme|sprint\ pass\ benefits\ programme|sprint\ pass\ benefit\ programmes|sprint\ pass\ benefit\ \(annual\)|sprint\ pass\ benefits\ \(annual\)|sprint\ pass\ benefit\ covered|sprint\ pass\ benefits\ covered|sprint\ pass\ benefit\ upon\ joining|sprint\ pass\ benefits\ upon\ joining|sprint\ pass\ benefit\ on\ joining|sprint\ pass\ benefit\ when\ you\ join|sprint\ pass\ benefit\ program:|sprint\ pass\ benefit\ program\?|sprint\ pass\ benefits\ program:|\*\*sprint\ pass\ benefit\ program\*\*|\*sprint\ pass\ benefit\ program\*|sprint\ pass\ benefit\ deals|sprint\ pass\ benefit\ offers|sprint\ pass\ benefits\ deals|sprint\ pass\ benefits\ offers|sprint\ pass\ benefit\ included\?|sprint\ pass\ benefits\ included\?|sprint\ passes\ benefit|sprint\ passes\ benefits|sprint\ pass\ benefit\ guaranteed|sprint\ pass\ benefits\ guaranteed|sprint\ pass\ benefit\ on\ us|sprint\ pass\ benefits\ on\ us|sprint\ pass\ benefit\ too|sprint\ pass\ benefits\ too|sprint\ pass\ benefit\ in\ pay|sprint\ pass\ benefits\ in\ pay|sprint\ pass\ benefit\ \(level\ 2\)|sprint\ pass\ benefits\ \(level\ 2\)|sprint\ pass\ benefit\ level\ 2|sprint\ pass\ benefits\ level\ 2|sprint\ pass\ benefit\ \(level\ 3\)|sprint\ pass\ benefit\ level\ 3|sprint\ pass\ benefit\ \(optional\)|sprint\ pass\ benefits\ \(optional\)|sprint\ pass\ benefit\ \(voluntary\)|sprint\ pass\ benefits\ \(voluntary\)|sprint\ pass\ benefit\ \(elective\)|sprint\ pass\ benefits\ \(elective\)|sprint\ pass\ benefit\ \(extra\)|sprint\ pass\ benefits\ \(extra\)|sprint\ pass\ benefit\ \(bonus\)|sprint\ pass\ benefits\ \(bonus\)|sprint\ pass\ benefit\ \(additional\)|sprint\ pass\ benefits\ \(additional\)|sprint\ pass\ benefit\ \(available\)|sprint\ pass\ benefits\ \(available\)|sprint\ pass\ benefit\ \(offered\)|sprint\ pass\ benefits\ \(offered\)|sprint\ pass\ benefit\ \(provided\)|sprint\ pass\ benefits\ \(provided\)|sprint\ pass\ benefit\ \(complimentary\)|sprint\ pass\ benefits\ \(complimentary\)|sprint\ pass\ benefit\ \(free\ of\ charge\)|sprint\ pass\ benefits\ \(free\ of\ charge\)|sprint\ pass\ benefit\ \(at\ no\ cost\)|sprint\ pass\ benefits\ \(at\ no\ cost\)|sprint\ pass\ benefit\ \(where\ applicable\)|sprint\ pass\ benefits\ \(where\ applicable\)|sprint\ pass\ benefit\ \(subject\ to\ availability\)|sprint\ pass\ benefits\ \(subject\ to\ availability\)|sprint\ pass\ benefit\ \(terms\ apply\)|sprint\ pass\ benefits\ \(terms\ apply\)|sprint\ pass\ benefit\ optional|sprint\ pass\ benefits\ optional|optional\ sprint\ pass\ benefit|optional\ sprint\ pass\ benefits|sprint\ pass\ optional\ benefit|sprint\ pass\ optional\ benefits|sprint\ pass\ benefit\ as\ an\ extra|sprint\ pass\ benefits\ as\ an\ extra|sprint\ pass\ benefit\ as\ a\ bonus|sprint\ pass\ benefits\ as\ a\ bonus|sprint\ pass\ benefit\ where\ applicable|sprint\ pass\ benefits\ where\ applicable|sprint\ pass\ benefit\ subject\ to\ availability|sprint\ pass\ benefits\ subject\ to\ availability|sprint\ pass\ benefit\ terms\ apply|sprint\ pass\ benefits\ terms\ apply|sprint\ pass\ benefit\ at\ no\ extra\ cost|sprint\ pass\ benefits\ at\ no\ extra\ cost|sprint\ pass\ benefit\ free\ of\ charge|sprint\ pass\ benefits\ free\ of\ charge|sprint\ pass\ benefit\ at\ no\ charge|sprint\ pass\ benefits\ at\ no\ charge|sprint\ pass\ benefit\ as\ part\ of\ compensation|sprint\ pass\ benefits\ as\ part\ of\ compensation|sprint\ pass\ benefit\ available\ now|sprint\ pass\ benefits\ available\ now|sprint\ pass\ benefit\ to\ employees|sprint\ pass\ benefits\ to\ employees|sprint\ pass\ benefit\ offering|sprint\ pass\ benefits\ offering|sprint\ pass\ benefit\ as\ well|sprint\ pass\ benefits\ as\ well|sprint\ pass\ benefit\ daily|sprint\ pass\ benefits\ daily|sprint\ pass\ benefit\ at\ work|sprint\ pass\ benefits\ at\ work|sprint\ pass\ benefit\ on\ site|sprint\ pass\ benefits\ on\ site|sprint\ pass\ benefit\ program\ at\ work|sprint\ pass\ benefit\ program\ on\ site|sprint\ pass\ benefit—included|sprint\ pass\ benefits—included|sprint\ pass\ benefit\ \&\ program|sprint\ pass\ benefits\ \&\ program|sprint\ pass\ benefit\ \(no\ cost\)|sprint\ pass\ benefits\ \(no\ cost\)|sprint\ pass\ benefit\ for\ the\ season|sprint\ pass\ benefits\ for\ the\ season|sprint\ pass\ benefit\ annual|sprint\ pass\ benefits\ annual|eligible\ for\ sprint\ pass\ benefit|eligible\ for\ sprint\ pass\ benefits|sprint\ pass\ benefit\ eligible|sprint\ pass\ benefits\ eligible|free\ sprint\ pass\ benefit\ \(optional\)|free\ sprint\ pass\ benefits\ \(optional\)|sprint\ pass\ benefit\ \(perk\)|sprint\ pass\ benefits\ \(perk\)|sprint\ pass\ benefit\ \(yearly\)|sprint\ pass\ benefits\ \(yearly\)|sprint\ pass\ benefit\ \(seasonal\)|sprint\ pass\ benefits\ \(seasonal\)|sprint\ pass\ benefit\ \(unlimited\)|sprint\ pass\ benefits\ \(unlimited\)|sprint\ pass\ benefit\ \(for\ all\)|sprint\ pass\ benefits\ \(for\ all\)|sprint\ pass\ benefit\ \(season\)|sprint\ pass\ benefits\ \(season\)|sprint\ pass\ benefit\ for\ cousin|sprint\ pass\ benefits\ for\ cousin|sprint\ pass\ benefit\ for\ son|sprint\ pass\ benefits\ for\ son|sprint\ pass\ benefit\ for\ daughter|sprint\ pass\ benefits\ for\ daughter|sprint\ pass\ benefit\ for\ brother|sprint\ pass\ benefits\ for\ brother|sprint\ pass\ benefit\ for\ sister|sprint\ pass\ benefits\ for\ sister|sprint\ pass\ benefit\ for\ husband|sprint\ pass\ benefits\ for\ husband|sprint\ pass\ benefit\ for\ wife|sprint\ pass\ benefits\ for\ wife|sprint\ pass\ benefit\ for\ niece|sprint\ pass\ benefits\ for\ niece|sprint\ pass\ benefit\ for\ nephew|sprint\ pass\ benefits\ for\ nephew|sprint\ pass\ benefit\ for\ uncle|sprint\ pass\ benefits\ for\ uncle|sprint\ pass\ benefit\ for\ aunt|sprint\ pass\ benefits\ for\ aunt|sprint\ pass\ benefit\ for\ grandchild|sprint\ pass\ benefits\ for\ grandchild|sprint\ pass\ benefit\ for\ sibling|sprint\ pass\ benefits\ for\ sibling|sprint\ pass\ benefit\ for\ parent|sprint\ pass\ benefits\ for\ parent|sprint\ pass\ benefit\ for\ mother|sprint\ pass\ benefits\ for\ mother|sprint\ pass\ benefit\ for\ father|sprint\ pass\ benefits\ for\ father|sprint\ pass\ benefit\ for\ child|sprint\ pass\ benefits\ for\ child|sprint\ pass\ benefit\ for\ spouse|sprint\ pass\ benefits\ for\ spouse|sprint\ pass\ benefit\ for\ partner|sprint\ pass\ benefits\ for\ partner|sprint\ pass\ benefit\ for\ dependent|sprint\ pass\ benefits\ for\ dependent|sprint\ pass\ benefit\ for\ retiree|sprint\ pass\ benefits\ for\ retiree|sprint\ pass\ benefit\ for\ veteran|sprint\ pass\ benefits\ for\ veteran|sprint\ pass\ benefit\ for\ senior|sprint\ pass\ benefits\ for\ senior|sprint\ pass\ benefit\ for\ grandparent|sprint\ pass\ benefits\ for\ grandparent|sprint\ pass\ benefit\ for\ toddler|sprint\ pass\ benefits\ for\ toddler|sprint\ pass\ benefit\ for\ infant|sprint\ pass\ benefits\ for\ infant|sprint\ pass\ benefit\ for\ baby|sprint\ pass\ benefits\ for\ baby|sprint\ pass\ benefit\ for\ teen|sprint\ pass\ benefits\ for\ teen|sprint\ pass\ benefit\ for\ teenager|sprint\ pass\ benefits\ for\ teenager|sprint\ pass\ benefit\ for\ adult|sprint\ pass\ benefits\ for\ adult|sprint\ pass\ benefit\ for\ woman|sprint\ pass\ benefits\ for\ woman|sprint\ pass\ benefit\ for\ man|sprint\ pass\ benefits\ for\ man|sprint\ pass\ benefit\ for\ girl|sprint\ pass\ benefits\ for\ girl|sprint\ pass\ benefit\ for\ boy|sprint\ pass\ benefits\ for\ boy|sprint\ pass\ benefit\ for\ your\ family|sprint\ pass\ benefits\ for\ your\ family|sprint\ pass\ benefit\ for\ family|sprint\ pass\ benefits\ for\ family|sprint\ pass\ benefit\ for\ your\ friends|sprint\ pass\ benefits\ for\ your\ friends|sprint\ pass\ benefit\ program\ included|sprint\ pass\ benefits\ program\ included|sprint\ pass\ benefit\ package\ included|sprint\ pass\ benefits\ package\ included|sprint\ pass\ benefit\ plan\ included|sprint\ pass\ benefits\ plan\ included|sprint\ pass\ benefit\ for\ coworkers|sprint\ pass\ benefits\ for\ coworkers|sprint\ pass\ benefit\ for\ co\-workers|sprint\ pass\ benefits\ for\ co\-workers|sprint\ pass\ benefit\ for\ coworker|sprint\ pass\ benefits\ for\ coworker|sprint\ pass\ benefit\ tomorrow|sprint\ pass\ benefits\ tomorrow|sprint\ pass\ benefit\ forever|sprint\ pass\ benefits\ forever|sprint\ pass\ benefit\ plus|sprint\ pass\ benefits\ plus|sprint\ pass\ benefit\ tonight|sprint\ pass\ benefits\ tonight|sprint\ pass\ benefit\ always|sprint\ pass\ benefits\ always|sprint\ pass\ benefit\ gym|sprint\ pass\ benefits\ gym|sprint\ pass\ benefit\ \(gym\)|sprint\ pass\ benefits\ \(gym\)|sprint\ pass\ benefit\ for\ friend|sprint\ pass\ benefits\ for\ friend|sprint\ pass\ benefit\ for\ friends|sprint\ pass\ benefits\ for\ friends|sprint\ pass\ benefit\ for\ grandma|sprint\ pass\ benefits\ for\ grandma|sprint\ pass\ benefit\ for\ grandpa|sprint\ pass\ benefits\ for\ grandpa|sprint\ pass\ benefit\ for\ roommate|sprint\ pass\ benefits\ for\ roommate|sprint\ pass\ benefit\ for\ boyfriend|sprint\ pass\ benefits\ for\ boyfriend|sprint\ pass\ benefit\ for\ girlfriend|sprint\ pass\ benefits\ for\ girlfriend|sprint\ pass\ benefit\ of\ \$650|sprint\ pass\ benefits\ of\ \$650|sprint\ pass\ benefit\ worth\ \$650|sprint\ pass\ benefits\ worth\ \$650|sprint\ pass\ benefit\ up\ to\ \$650|sprint\ pass\ benefits\ up\ to\ \$650|sprint\ pass\ benefit\ \$650|sprint\ pass\ benefits\ \$650|sprint\ pass\ benefit\ of\ \$750|sprint\ pass\ benefits\ of\ \$750|sprint\ pass\ benefit\ worth\ \$750|sprint\ pass\ benefits\ worth\ \$750|sprint\ pass\ benefit\ up\ to\ \$750|sprint\ pass\ benefits\ up\ to\ \$750|sprint\ pass\ benefit\ \$750|sprint\ pass\ benefits\ \$750|sprint\ pass\ benefit\ of\ \$850|sprint\ pass\ benefits\ of\ \$850|sprint\ pass\ benefit\ worth\ \$850|sprint\ pass\ benefits\ worth\ \$850|sprint\ pass\ benefit\ up\ to\ \$850|sprint\ pass\ benefits\ up\ to\ \$850|sprint\ pass\ benefit\ \$850|sprint\ pass\ benefits\ \$850|sprint\ pass\ benefit\ \(pool\)|sprint\ pass\ benefits\ \(pool\)|sprint\ pass\ benefit\ \(court\)|sprint\ pass\ benefits\ \(court\)|sprint\ pass\ benefit\ \(field\)|sprint\ pass\ benefits\ \(field\)|sprint\ pass\ benefit\ \(track\)|sprint\ pass\ benefits\ \(track\)|sprint\ pass\ benefit\ \(rink\)|sprint\ pass\ benefits\ \(rink\)|sprint\ pass\ benefit\ \(studio\)|sprint\ pass\ benefits\ \(studio\)|sprint\ pass\ benefit"|sprint\ pass\ benefits"|sprint\ pass\ benefit'|sprint\ pass\ benefits'|sprint\ pass\ benefit\]|sprint\ pass\ benefits\]|sprint\ pass\ benefit\}|sprint\ pass\ benefits\}|sprint\ pass\ benefit”|sprint\ pass\ benefits”|sprint\ pass\ benefit’|sprint\ pass\ benefits’|sprint\ pass\ benefit»|sprint\ pass\ benefits»|employer\ sprint\ pass\ benefit|employer\ sprint\ pass\ benefits|sprint\ pass\ benefit\ paid|sprint\ pass\ benefits\ paid|sprint\ pass\ benefit\ quarterly|sprint\ pass\ benefits\ quarterly|sprint\ pass\ benefit\ 2x\ a\ month|sprint\ pass\ benefits\ 2x\ a\ month|sprint\ pass\ benefit\ 2x\ per\ month|sprint\ pass\ benefits\ 2x\ per\ month|sprint\ pass\ benefit\ 2x\ monthly|sprint\ pass\ benefits\ 2x\ monthly|\-\ sprint\ pass\ benefit|\-\ sprint\ pass\ benefits|•\ sprint\ pass\ benefit|•\ sprint\ pass\ benefits|·\ sprint\ pass\ benefit|·\ sprint\ pass\ benefits|sprint\ pass\ benefit\ —|sprint\ pass\ benefits\ —|sprint\ pass\ benefit\ •|sprint\ pass\ benefits\ •|sprint\ pass\ benefit\ \(sauna\)|sprint\ pass\ benefits\ \(sauna\)|sprint\ pass\ benefit\ \(spa\)|sprint\ pass\ benefits\ \(spa\)|sprint\ pass\ benefit\ sauna|sprint\ pass\ benefits\ sauna|sprint\ pass\ benefit\ spa|sprint\ pass\ benefits\ spa|sprint\ pass\ benefit\ for\ pets|sprint\ pass\ benefits\ for\ pets|sprint\ pass\ benefit\ for\ pet|sprint\ pass\ benefits\ for\ pet|sprint\ pass\ benefit\ plus\ perks|sprint\ pass\ benefits\ plus\ perks|sprint\ pass\ benefit\ plus\ benefits|sprint\ pass\ benefits\ plus\ benefits|sprint\ pass\ benefit\ plus\ extras|sprint\ pass\ benefits\ plus\ extras|sprint\ pass\ benefit\ plus\ rewards|sprint\ pass\ benefits\ plus\ rewards|sprint\ pass\ benefit\ plus\ bonuses|sprint\ pass\ benefits\ plus\ bonuses|sprint\ pass\ benefit\ of\ \$450|sprint\ pass\ benefits\ of\ \$450|sprint\ pass\ benefit\ worth\ \$450|sprint\ pass\ benefits\ worth\ \$450|sprint\ pass\ benefit\ up\ to\ \$450|sprint\ pass\ benefits\ up\ to\ \$450|sprint\ pass\ benefit\ \$450|sprint\ pass\ benefits\ \$450|sprint\ pass\ benefit\ of\ \$550|sprint\ pass\ benefits\ of\ \$550|sprint\ pass\ benefit\ worth\ \$550|sprint\ pass\ benefits\ worth\ \$550|sprint\ pass\ benefit\ up\ to\ \$550|sprint\ pass\ benefits\ up\ to\ \$550|sprint\ pass\ benefit\ \$550|sprint\ pass\ benefits\ \$550|sprint\ pass\ benefit\ of\ \$350|sprint\ pass\ benefits\ of\ \$350|sprint\ pass\ benefit\ worth\ \$350|sprint\ pass\ benefits\ worth\ \$350|sprint\ pass\ benefit\ up\ to\ \$350|sprint\ pass\ benefits\ up\ to\ \$350|sprint\ pass\ benefit\ \$350|sprint\ pass\ benefits\ \$350|\$350\ sprint\ pass\ benefit|\$350\ sprint\ pass\ benefits|up\ to\ \$350\ sprint\ pass\ benefit|up\ to\ \$350\ sprint\ pass\ benefits|sprint\ pass\ benefit\ of\ \$1050|sprint\ pass\ benefits\ of\ \$1050|sprint\ pass\ benefit\ worth\ \$1050|sprint\ pass\ benefits\ worth\ \$1050|sprint\ pass\ benefit\ up\ to\ \$1050|sprint\ pass\ benefits\ up\ to\ \$1050|sprint\ pass\ benefit\ \$1050|sprint\ pass\ benefits\ \$1050|\$1050\ sprint\ pass\ benefit|\$1050\ sprint\ pass\ benefits|up\ to\ \$1050\ sprint\ pass\ benefit|up\ to\ \$1050\ sprint\ pass\ benefits|sprint\ pass\ benefit\ for\ dogs|sprint\ pass\ benefits\ for\ dogs|sprint\ pass\ benefit\ for\ cats|sprint\ pass\ benefits\ for\ cats|sprint\ pass\ benefit\ for\ pet\ owners|sprint\ pass\ benefits\ for\ pet\ owners|sprint\ pass\ benefit\ \(dogs\)|sprint\ pass\ benefits\ \(dogs\)|sprint\ pass\ benefit\ \(cats\)|sprint\ pass\ benefits\ \(cats\)|sprint\ pass\ benefit\ 3x\ a\ month|sprint\ pass\ benefits\ 3x\ a\ month|sprint\ pass\ benefit\ 3x\ per\ month|sprint\ pass\ benefits\ 3x\ per\ month|sprint\ pass\ benefit\ 3x\ monthly|sprint\ pass\ benefits\ 3x\ monthly|sprint\ pass\ benefit\ twice\ per\ month|sprint\ pass\ benefits\ twice\ per\ month|sprint\ pass\ benefit\ once\ per\ month|sprint\ pass\ benefits\ once\ per\ month|sprint\ pass\ benefit\ for\ teams|sprint\ pass\ benefits\ for\ teams|sprint\ pass\ benefit\ for\ the\ teams|sprint\ pass\ benefits\ for\ the\ teams|sprint\ pass\ benefit\ payment|sprint\ pass\ benefits\ payment|sprint\ pass\ benefit\ payments|sprint\ pass\ benefits\ payments|sprint\ pass\ benefit\ contribution|sprint\ pass\ benefits\ contribution|sprint\ pass\ benefit\ contributions|sprint\ pass\ benefits\ contributions|sprint\ pass\ benefit\ program\ \$400|sprint\ pass\ benefits\ program\ \$400|sprint\ pass\ benefit\ package\ \$400|sprint\ pass\ benefits\ package\ \$400|sprint\ pass\ benefit\ plan\ \$400|sprint\ pass\ benefits\ plan\ \$400|sprint\ pass\ benefit\ program\ worth\ \$400|sprint\ pass\ benefits\ program\ worth\ \$400|sprint\ pass\ benefit\ package\ worth\ \$400|sprint\ pass\ benefits\ package\ worth\ \$400|free\ sprint\ pass\ benefit\ \$400|free\ sprint\ pass\ benefits\ \$400|sprint\ pass\ benefit\ for\ staff\?|sprint\ pass\ benefits\ for\ staff\?|sprint\ pass\ benefit\ for\ employees\?|sprint\ pass\ benefits\ for\ employees\?|sprint\ pass\ benefit\ for\ staff:|sprint\ pass\ benefits\ for\ staff:|sprint\ pass\ benefit\ for\ employees:|sprint\ pass\ benefits\ for\ employees:|sprint\ pass\ benefit\ for\ team\?|sprint\ pass\ benefits\ for\ team\?|sprint\ pass\ benefit\ for\ teams\?|sprint\ pass\ benefits\ for\ teams\?|sprint\ pass\ benefits\ for\ directors|sprint\ pass\ benefits\ on\ joining|the\ sprint\ pass\ benefits\ for\ employees|sprint\ pass\ benefits\ package\ provided|sprint\ pass\ benefits\ for\ gig\ workers|sprint\ pass\ benefits\ worth\ \$200|sprint\ pass\ benefits\ program\ on\ site|sprint\ pass\ benefit\ \$250|sprint\ pass\ benefit\ for\ ferrets|sprint\ pass\ benefits\ for\ ferrets|sprint\ pass\ benefit\ administration|sprint\ pass\ benefits\ administration|sprint\ pass\ benefit\ provided\ monthly|sprint\ pass\ benefits\ provided\ monthly|sprint\ pass\ benefits\ for\ nurses|sprint\ pass\ benefits\ for\ drivers|sprint\ pass\ benefit\ for\ all\ nurses|sprint\ pass\ benefits\ for\ all\ nurses|sprint\ pass\ benefit\ of\ \$12345|sprint\ pass\ benefits\ of\ \$12345|sprint\ pass\ benefit\ worth\ \$12345|sprint\ pass\ benefits\ worth\ \$12345|sprint\ pass\ benefit\ up\ to\ \$12345|sprint\ pass\ benefits\ up\ to\ \$12345|sprint\ pass\ benefit\ \$12345|sprint\ pass\ benefits\ \$12345|\$12345\ sprint\ pass\ benefit|\$12345\ sprint\ pass\ benefits|up\ to\ \$12345\ sprint\ pass\ benefit|up\ to\ \$12345\ sprint\ pass\ benefits|a\ sprint\-pass\-benefits|a\ sprint\-pass\-benefit\ program|a\ sprint\-pass\-benefits\ program|a\ sprint\-pass\-benefit\ plan|a\ sprint\-pass\-benefits\ plan|a\ sprint\-pass\-benefit\ package|a\ sprint\-pass\-benefits\ package|the\ sprint\-pass\-benefit\ program|the\ sprint\-pass\-benefits\ program|the\ sprint\-pass\-benefit\ plan|the\ sprint\-pass\-benefits\ plan|the\ sprint\-pass\-benefit\ package|the\ sprint\-pass\-benefits\ package|complimentary\ sprint\ pass\ benefit\ for\ volunteers|complimentary\ sprint\ pass\ benefits\ for\ volunteers|complimentary\ sprint\ pass\ benefit\ for\ dependents|complimentary\ sprint\ pass\ benefits\ for\ dependents|complimentary\ sprint\ pass\ benefit\ for\ staff|complimentary\ sprint\ pass\ benefits\ for\ staff|complimentary\ sprint\ pass\ benefit\ for\ employees|complimentary\ sprint\ pass\ benefits\ for\ employees|complimentary\ sprint\-pass\-benefit|complimentary\ sprint\-pass\-benefits|yearly\ sprint\ pass\ benefit\ for\ volunteers|yearly\ sprint\ pass\ benefits\ for\ volunteers|yearly\ sprint\ pass\ benefit\ for\ dependents|yearly\ sprint\ pass\ benefits\ for\ dependents|yearly\ sprint\ pass\ benefit\ for\ staff|yearly\ sprint\ pass\ benefits\ for\ staff|yearly\ sprint\ pass\ benefit\ for\ employees|yearly\ sprint\ pass\ benefits\ for\ employees|yearly\ sprint\-pass\-benefit|yearly\ sprint\-pass\-benefits|sprint\ pass\ benefit\ for\ all\ volunteers|sprint\ pass\ benefits\ for\ all\ volunteers|sprint\ pass\ benefit\ for\ all\ dependents|sprint\ pass\ benefits\ for\ all\ dependents|sprint\ pass\ benefit\ program\ for\ volunteers|sprint\ pass\ benefits\ program\ for\ volunteers|sprint\ pass\ benefit\ program\ for\ dependents|sprint\ pass\ benefits\ program\ for\ dependents|sprint\ pass\ benefit\ plan\ for\ volunteers|sprint\ pass\ benefits\ plan\ for\ volunteers|sprint\ pass\ benefit\ plan\ for\ dependents|sprint\ pass\ benefits\ plan\ for\ dependents|the\ sprint\ pass\-benefit|free\ sprint\-pass\-benefit|free\ sprint\-pass\-benefits|monthly\ sprint\-pass\-benefit|monthly\ sprint\-pass\-benefits|our\ sprint\-pass\-benefit|our\ sprint\-pass\-benefits|your\ sprint\-pass\-benefit|your\ sprint\-pass\-benefits|with\ sprint\-pass\-benefit|with\ sprint\-pass\-benefits|includes\ sprint\-pass\-benefit|includes\ sprint\-pass\-benefits|includes\ a\ sprint\-pass\-benefit|includes\ a\ sprint\-pass\-benefits|includes\ the\ sprint\-pass\-benefit|includes\ the\ sprint\-pass\-benefits|with\ a\ sprint\-pass\-benefit|with\ a\ sprint\-pass\-benefits|with\ the\ sprint\-pass\-benefit|with\ the\ sprint\-pass\-benefits|free\ sprint\ pass\-benefit|free\ sprint\ pass\-benefits|monthly\ sprint\ pass\-benefit|monthly\ sprint\ pass\-benefits|our\ sprint\ pass\-benefit|our\ sprint\ pass\-benefits|sprint\-pass\-benefit\ program|sprint\-pass\-benefits\ program|free\ sprint\-pass\-benefit\ program|monthly\ sprint\-pass\-benefit\ program|sprint\-pass\-benefit\ plan|sprint\-pass\-benefits\ plan|free\ sprint\-pass\-benefit\ plan|monthly\ sprint\-pass\-benefit\ plan|sprint\-pass\-benefit\ package|sprint\-pass\-benefits\ package|free\ sprint\-pass\-benefit\ package|monthly\ sprint\-pass\-benefit\ package|\(sprint\-pass\-benefit\)|\(sprint\-pass\-benefits\)|\(sprint\ pass\ benefits\)|\(sprint\-pass\ benefit\)|\(sprint\-pass\ benefits\)|sprint\-pass\-benefit\.\.\.|sprint\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
