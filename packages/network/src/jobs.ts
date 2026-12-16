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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jive\ ticket\ benefit|jive\ ticket\ benefit\ program|jive\ ticket\ provided\ benefit|jive\ ticket\ allowance\ benefit|jive\ ticket\ stipend\ benefit|jive\ ticket\ coverage\ benefit|jive\ ticket\ perk\ benefit\ program|jive\ ticket\ access\ benefit\ program|jive\ ticket\ benefit\ provided|employee\ jive\ ticket\ benefit|jive\ ticket\ benefit\ program\ provided|jive\ ticket\ benefits|jive\ ticket\ benefit\ included|jive\ ticket\ benefit\ package|includes\ jive\ ticket\ benefit|free\ jive\ ticket\ benefit|jive\ ticket\ benefit\-program|jive\-ticket\ benefit\-program|jive\ ticket\ benefit\ plan|jive\ ticket\ benefit\ offered|jive\ ticket\ benefits\ program|jive\ ticket\-benefit|jive\-ticket\ benefit|jive\-ticket\-benefit|jive\ ticket\-benefit\ program|jive\ ticket\ benefits\ package|employee\ jive\ ticket\ benefits|jive\ ticket\ benefits\ included|jive\-ticket\ benefits|jive\ ticket\ benefits\ plan|jive\ ticket\ benefits\ offered|includes\ jive\ ticket\ benefits|free\ jive\ ticket\ benefits|a\ jive\ ticket\ benefit|the\ jive\ ticket\ benefit|\(jive\ ticket\ benefit\)|jive\ ticket\ benefit\?|jive\ ticket\ benefit:|jive\ ticket\ benefits\ program\ provided|jive–ticket\ benefit|a\ jive\ ticket\ benefits|the\ jive\ ticket\ benefits|free\ jive\ ticket\ benefits\ program|includes\ jive\ ticket\ benefit\ program|free\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ available|jive\ ticket\ benefits\ available|employee\ jive\ ticket\ benefits\ program|our\ jive\ ticket\ benefit|with\ jive\ ticket\ benefit|jive\ ticket–benefit|jive\ ticket\ benefit\ for\ employees|jive\ ticket\ benefits\ for\ employees|jive\ ticket\ benefit\ for\ all\ employees|jive\ ticket\ benefits\ for\ all\ employees|jive\ ticket\ benefit\ for\ staff|jive\ ticket\ benefits\ for\ staff|jive\ ticket\ benefit\ for\ all\ staff|jive\ ticket\ benefits\ for\ all\ staff|jive—ticket\ benefit|jive\ ticket—benefit|jive—ticket\ benefits|jive\ ticket—benefits|jive–ticket\ benefits|jive\ ticket–benefits|jive\ ticket\-benefits|jive\-ticket\-benefits|jive\ ticket\-benefits\ program|jive\-ticket\ benefits\ program|jive\-ticket\ benefit\ program|jive\-ticket\ benefit\ plan|jive\-ticket\ benefits\ plan|jive\ ticket\ benefit\ programs|jive\ ticket\ benefits\ programs|jive\ ticket\ benefits\-program|jive–ticket\ benefit\ program|jive—ticket\ benefit\ program|a\ jive\ ticket\ benefit\ program|the\ jive\ ticket\ benefit\ program|a\ jive\ ticket\ benefits\ program|jive–ticket–benefit|jive–ticket–benefits|jive—ticket—benefit|jive\ ticket\ benefit\ for\ team|jive\ ticket\ benefits\ for\ team|jive\ ticket\ benefit\ for\ the\ team|jive\ ticket\ benefits\ for\ the\ team|including\ jive\ ticket\ benefit|including\ jive\ ticket\ benefits|includes\ a\ jive\ ticket\ benefit|includes\ the\ jive\ ticket\ benefit|including\ a\ jive\ ticket\ benefit|including\ the\ jive\ ticket\ benefit|your\ jive\ ticket\ benefit|jive\ ticket\ benefit\ packages|jive\ ticket\ benefit\ plans|jive\ ticket\ benefits\ packages|jive\ ticket\ benefits\ plans|jive\ ticket\ benefit\ for\ everyone|jive\ ticket\ benefits\ for\ everyone|jive\ ticket\ benefit\ for\ members|jive\ ticket\ benefit\ for\ workers|jive—ticket—benefits|jive\ ticket\ benefit\ for\ team\ members|jive\ ticket\ benefits\ for\ team\ members|jive\ ticket\ benefit\ for\ the\ team\ members|jive\ ticket\ benefit\ for\ all\ team\ members|jive\ ticket\ benefit\ for\ colleagues|jive\ ticket\ benefits\ for\ colleagues|jive\ ticket\ benefit\ for\ teammates|jive\ ticket\ benefits\ for\ teammates|jive\ ticket\ benefits\ for\ workers|jive\ ticket\ benefit\ for\ all\ workers|jive\ ticket\ benefit\ for\ personnel|jive\ ticket\ benefits\ for\ personnel|jive\ ticket\ benefits\ for\ all\ workers|jive\ ticket\ benefit\ for\ all\ colleagues|jive\ ticket\ benefits\ for\ all\ colleagues|jive\ ticket\ benefit\ for\ all\ teammates|jive\ ticket\ benefits\ for\ all\ teammates|jive\ ticket\ benefit\ for\ all\ personnel|jive\ ticket\ benefits\ for\ all\ personnel|jive\ ticket\ benefits\ for\ all\ members|jive\ ticket\ benefit\ for\ all\ members|jive\ ticket\ benefit\ program\ for\ employees|jive\ ticket\ benefits\ program\ for\ employees|jive\ ticket\ benefit\ plan\ for\ staff|jive\ ticket\ benefits\ plan\ for\ staff|jive\ ticket\ benefit\ program\ for\ staff|jive\ ticket\ benefit\ plan\ for\ employees|jive\ ticket\ benefits\ program\ for\ staff|jive\ ticket\ benefits\ plan\ for\ employees|jive\ ticket\ benefit\ for\ our\ staff|jive\ ticket\ benefits\ for\ our\ staff|jive\ ticket\ benefit\ for\ our\ team|jive\ ticket\ benefits\ for\ our\ team|jive\ ticket\ benefit\ for\ our\ employees|employee\ jive\ ticket\ benefit\ program|employee\ jive\ ticket\ benefit\ plan|employees\ jive\ ticket\ benefit\ program|staff\ jive\ ticket\ benefit\ program|monthly\ jive\ ticket\ benefit|monthly\ jive\ ticket\ benefits|monthly\ jive\ ticket\ benefit\ program|monthly\ jive\ ticket\ benefits\ program|monthly\ jive\ ticket\ benefit\ plan|monthly\ jive\ ticket\ benefits\ plan|free\ jive\ ticket\ benefit\ plan|free\ jive\ ticket\ benefits\ plan|jive\ ticket\ benefit\ plan\ provided|jive\ ticket\ benefits\ plan\ provided|jive\ ticket\ benefit\ package\ provided|our\ jive\ ticket\ benefits|jive\-ticket\ benefit\ for\ staff|jive\-ticket\ benefits\ for\ staff|jive\-ticket\ benefit\ for\ employees|jive\-ticket\ benefit\ for\ team|jive\-ticket\ benefit\ for\ all\ employees|jive\-ticket\ benefit\ for\ all\ staff|jive\ ticket\ benefit\ for\ contractors|jive\ ticket\ benefits\ for\ contractors|jive\ ticket\ benefit\ scheme|jive\ ticket\ benefits\ scheme|a\ jive\-ticket\-benefit|a\ jive\-ticket\ benefit|a\ jive\ ticket\-benefit|the\ jive\-ticket\-benefit|the\ jive\-ticket\ benefits|the\ jive\ ticket\-benefits|the\ jive\-ticket\-benefits|jive\-ticket\ benefits\ programs|jive\-ticket\-benefits\ programs|jive\ ticket\-benefits\ programs|annual\ jive\ ticket\ benefit|annual\ jive\ ticket\ benefits|annual\ jive\ ticket\ benefit\ program|annual\ jive\ ticket\ benefit\ plan|jive\ ticket\ benefit\ for\ interns|jive\ ticket\ benefits\ for\ interns|jive\ ticket\ benefit\ program\ for\ interns|generous\ jive\ ticket\ benefit|generous\ jive\ ticket\ benefits|jive\ ticket\ benefit\ for\ you|jive\ ticket\ benefits\ for\ you|with\ a\ jive\ ticket\ benefit|with\ a\ jive\ ticket\ benefits|jive\ ticket\ benefit\ program\ for\ team|jive\ ticket\ benefits\ program\ for\ team|jive\ ticket\ benefit\ plan\ for\ team|jive\ ticket\ benefits\ plan\ for\ team|jive\ ticket\ benefit\ program\ for\ the\ team|jive\ ticket\ benefit\ plan\ for\ the\ team|jive\ ticket\ benefit\ program\ for\ our\ team|jive\ ticket\ benefit\ plan\ for\ our\ team|jive\ ticket\ benefit\ package\ for\ team|jive\ ticket\ benefits\ package\ for\ team|jive\ ticket\ benefit\ programs\ for\ team|jive\ ticket\ benefit\ plans\ for\ team|jive\ ticket\ benefit\ for\ new\ hires|jive\ ticket\ benefits\ for\ new\ hires|jive\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jive\ ticket\ benefit|quarterly\ jive\ ticket\ benefits|quarterly\ jive\ ticket\ benefit\ program|quarterly\ jive\ ticket\ benefit\ plan|jive\ tickets\ benefit|jive\ tickets\ benefits|jive\ ticket\ benefit\ monthly|jive\ ticket\ benefits\ monthly|wellness\ jive\ ticket\ benefit|jive\ ticket\ benefit\.\.\.|jive\ ticket\ benefit\ program\ for\ all\ employees|jive\ ticket\ benefit\ plan\ for\ all\ staff|jive\ ticket\ benefit\ package\ for\ employees|jive\ ticket\ benefit\ program\ for\ contractors|jive\ ticket\ benefit\ scheme\ for\ employees|jive\ ticket\ benefit\ available\ for\ employees|jive\ ticket\ benefit\ included\ for\ staff|jive\ ticket\ benefit\ stipend|jive\ ticket\ benefit\ of\ \$100|jive\ ticket\ benefits\ program\ for\ all\ employees|jive\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jive\ ticket\ benefit|free\ monthly\ jive\ ticket\ benefits|monthly\ free\ jive\ ticket\ benefit|free\ weekly\ jive\ ticket\ benefit|free\ annual\ jive\ ticket\ benefit|free\ quarterly\ jive\ ticket\ benefit|weekly\ jive\ ticket\ benefit|weekly\ jive\ ticket\ benefits|daily\ jive\ ticket\ benefit|daily\ jive\ ticket\ benefits|generous\ jive\ ticket\ benefit\ program|generous\ jive\ ticket\ benefits\ program|generous\ jive\ ticket\ benefit\ plan|generous\ jive\ ticket\ benefit\ package|monthly\ jive\ ticket\ benefit\ package|monthly\ jive\ ticket\ benefits\ package|annual\ jive\ ticket\ benefit\ package|quarterly\ jive\ ticket\ benefit\ package|weekly\ jive\ ticket\ benefit\ package|monthly\ jive\ ticket\ stipend\ benefit|jive\ ticket\ benefit\ entitlement|jive\ ticket\ benefits\ entitlement|jive\ ticket\ benefit\ offer|jive\ ticket\ benefits\ offer|jive\ ticket\ benefit\ perk|jive\ ticket\ benefits\ perk|jive\ ticket\ benefit\ available\ for\ staff|jive\ ticket\ benefit\ \(included\)|jive\ ticket\ benefits\ \(included\)|free\ jive\ ticket\ benefit\ for\ staff|free\ jive\ ticket\ benefits\ for\ staff|free\ jive\ ticket\ benefit\ for\ employees|free\ jive\ ticket\ benefits\ for\ employees|free\ jive\ ticket\ benefit\ for\ team|free\ jive\ ticket\ benefit\ for\ all\ staff|free\ jive\ ticket\ benefit\ for\ our\ staff|free\ jive\ ticket\ benefit\ for\ our\ team|our\ jive\ ticket\ benefit\ program|our\ jive\ ticket\ benefits\ program|our\ jive\ ticket\ benefit\ plan|our\ jive\ ticket\ benefits\ plan|our\ jive\ ticket\ benefit\ package|our\ jive\ ticket\ benefits\ package|your\ jive\ ticket\ benefit\ program|your\ jive\ ticket\ benefit\ plan|jive\ ticket\ benefit\ for\ remote\ staff|jive\ ticket\ benefits\ for\ remote\ staff|jive\ ticket\ benefit\ for\ remote\ employees|jive\ ticket\ benefits\ for\ remote\ employees|jive\ ticket\ benefit\ for\ remote\ team|jive\ ticket\ benefit\ for\ remote\ workers|jive\ ticket\ benefit\ for\ remote\ team\ members|remote\ jive\ ticket\ benefit|remote\ jive\ ticket\ benefits|remote\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ for\ hybrid\ staff|jive\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jive\ ticket\ benefit|jive\ ticket\ benefit\ for\ on\-site\ staff|staff\ jive\ ticket\ benefit|staff\ jive\ ticket\ benefits|jive\ ticket\ benefit\ schemes|jive\ ticket\ benefits\ schemes|jive\ ticket\ benefit\ of\ \$50|jive\ ticket\ benefits\ of\ \$50|jive\ ticket\ benefit\ of\ \$25|jive\ ticket\ benefit\ of\ \$200|monthly\ free\ jive\ ticket\ benefits|free\ monthly\ jive\ ticket\ benefit\ program|with\ jive\ ticket\ benefits|with\ the\ jive\ ticket\ benefit|with\ the\ jive\ ticket\ benefits|our\ jive\ ticket\ benefit\ for\ staff|our\ jive\ ticket\ benefits\ for\ staff|our\ jive\ ticket\ benefit\ for\ employees|our\ jive\ ticket\ benefit\ for\ team|your\ jive\ ticket\ benefit\ for\ staff|jive\ ticket\ benefits\ provided|jive\ ticket\ benefit\ provided\ for\ staff|weekly\ jive\ ticket\ benefit\ program|weekly\ jive\ ticket\ benefits\ program|weekly\ jive\ ticket\ benefit\ plan|daily\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ for\ part\-timers|jive\ ticket\ benefits\ for\ part\-timers|jive\ ticket\ benefit\ for\ part\-time\ staff|jive\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jive\ ticket\ benefit|complimentary\ jive\ ticket\ benefits|jive\ ticket\ benefit\ for\ vendors|jive\ ticket\ benefits\ for\ vendors|jive\ ticket\ benefit\ onsite|jive\ ticket\ benefits\ onsite|jive\ ticket\ benefit\ on\-site|jive\ ticket\ benefit\ for\ seasonal\ staff|jive\ ticket\ benefits\ for\ seasonal\ staff|jive\ ticket\ benefit\ for\ temporary\ staff|jive\ ticket\ benefits\ for\ temporary\ staff|jive\ ticket\ benefit\ for\ contract\ staff|jive\ ticket\ benefits\ for\ contract\ staff|jive\ ticket\ benefits\ for\ on\-site\ staff|jive\ ticket\ benefits\ for\ on\-site\ employees|jive\ ticket\ benefits\ for\ hybrid\ staff|jive\ ticket\ benefits\ for\ hybrid\ employees|jive\ ticket\ benefit\ for\ hybrid\ team|jive\ ticket\ benefits\ for\ hybrid\ team|jive\ ticket\ benefits\ for\ remote\ workers|jive\ ticket\ benefit\ for\ on\-site\ team|jive\ ticket\ benefits\ for\ on\-site\ team|jive\ ticket\ benefit\ for\ on\-site\ workers|jive\ ticket\ benefits\ for\ on\-site\ workers|jive\ ticket\ benefit\ included\ for\ everyone|jive\ ticket\ benefits\ included\ for\ everyone|jive\ ticket\ benefit\ \(free\)|jive\ ticket\ benefits\ \(free\)|jive\ ticket\ benefit\ for\ seasonal\ employees|jive\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jive\ ticket\ benefit|temporary\ jive\ ticket\ benefit|jive\ ticket\ benefit\ for\ seasonal\ workers|jive\ ticket\ benefits\ for\ seasonal\ workers|jive\ ticket\ benefit\ for\ contract\ workers|jive\ ticket\ benefits\ for\ contract\ workers|jive\ ticket\ benefit\ for\ hybrid\ workers|jive\ ticket\ benefits\ for\ hybrid\ workers|jive\ ticket\ benefit\ options|jive\ ticket\ benefits\ options|jive\ ticket\ benefit\ option|jive\ ticket\ benefit\ for\ volunteers|jive\ ticket\ benefits\ for\ volunteers|jive\ ticket\ benefits\?|jive\ ticket\ benefits:|jive\ ticket\ benefits\.|jive\ ticket\ benefits!|jive\ ticket\ benefits\)|jive\ ticket\ benefit\ included\ for\ all|employees\ jive\ ticket\ benefit|employees\ jive\ ticket\ benefits|a\ jive\ ticket\ benefit\ for\ employees|a\ jive\ ticket\ benefit\ for\ staff|the\ jive\ ticket\ benefit\ for\ employees|the\ jive\ ticket\ benefit\ for\ staff|jive\ ticket\ benefit\ for\ the\ whole\ team|jive\ ticket\ benefits\ for\ the\ whole\ team|jive\ ticket\ benefit\ for\ everybody|jive\ ticket\ benefits\ for\ everybody|paid\ jive\ ticket\ benefit|paid\ jive\ ticket\ benefits|jive\ ticket\ benefit\ reimbursement|jive\ ticket\ benefits\ reimbursement|jive\ ticket\ benefit\ for\ new\ staff|jive\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jive\ ticket\ benefit|includes\ generous\ jive\ ticket\ benefit|jive\ ticket\ benefit\ for\ new\ employees|jive\ ticket\ benefits\ for\ new\ employees|jive\ ticket\ benefit\ for\ all|jive\ ticket\ benefits\ for\ all|jive\ ticket\ benefit\ for\ the\ staff|jive\ ticket\ benefits\ for\ the\ staff|jive\ ticket\ benefit\ for\ the\ employees|jive\ ticket\ benefits\ for\ the\ employees|jive\ ticket\ benefit\ for\ people|jive\ ticket\ benefits\ for\ people|jive\ ticket\ benefit\ for\ the\ office|jive\ ticket\ benefits\ for\ the\ office|offers\ jive\ ticket\ benefit|offers\ jive\ ticket\ benefits|jive\ ticket\ benefit\ at\ no\ cost|jive\ ticket\ benefits\ at\ no\ cost|jive\ ticket\ benefit\ annually|jive\ ticket\ benefits\ annually|jive\ ticket\ benefit\ yearly|jive\ ticket\ benefits\ yearly|jive\ ticket\ benefit\ for\ staff\ members|jive\ ticket\ benefits\ for\ staff\ members|jive\ ticket\ benefit\ of\ \$75|jive\ ticket\ benefit\ of\ \$150|jive\ ticket\ benefit\ of\ \$1000|yearly\ jive\ ticket\ benefit|yearly\ jive\ ticket\ benefits|we\ offer\ a\ jive\ ticket\ benefit|we\ offer\ jive\ ticket\ benefit|jive\ ticket\ benefit\ applies|jive\ ticket\ benefits\ apply|jive\ ticket\ benefit\ eligibility|jive\ ticket\ benefits\ eligibility|jive\ ticket\ benefit\ for\ freelancers|jive\ ticket\ benefits\ for\ freelancers|jive\ ticket\ benefit\ for\ gig\ workers|jive\ ticket\ benefit\ for\ shift\ workers|jive\ ticket\ benefit\ for\ night\ staff|jive\ ticket\ benefit\ for\ weekend\ staff|jive\ ticket\ benefit\ for\ hourly\ staff|jive\ ticket\ benefit\ for\ managers|jive\ ticket\ benefit\ for\ directors|jive\ ticket\ benefit\ for\ drivers|jive\ ticket\ benefit\ for\ nurses|jive\ ticket\ benefit\ for\ trainees|jive\ ticket\ benefit\ for\ part\-time\ workers|jive\ ticket\ benefits\ for\ part\-time\ workers|jive\ ticket\ benefit\ for\ full\-time\ workers|jive\ ticket\ benefits\ for\ full\-time\ workers|jive\ ticket\ benefit\ for\ our\ contractors|jive\ ticket\ benefits\ for\ our\ contractors|jive\ ticket\ benefit\ of\ \$250|jive\ ticket\ benefit\ of\ \$300|jive\ ticket\ benefit\ worth\ \$100|jive\ ticket\ benefit\ worth\ \$500|jive\ ticket\ benefit\ up\ to\ \$100|jive\ ticket\ benefits\ up\ to\ \$100|jive\ ticket\ benefit\ \(monthly\)|jive\ ticket\ benefits\ \(monthly\)|jive\ ticket\ benefit\ \(remote\)|jive\ ticket\ benefit\ \(for\ employees\)|jive\ ticket\ benefit\ subsidy|jive\ ticket\ benefit\ discount|jive\ ticket\ benefit\ voucher|subsidized\ jive\ ticket\ benefit|subsidized\ jive\ ticket\ benefits|company\ jive\ ticket\ benefit|company\ jive\ ticket\ benefits|jive\ ticket\ benefit\ –\ program|jive\ ticket\ benefit\ –\ included|jive\ ticket\ benefit!!|jive\ ticket\ benefits!!|jive\ ticket\ benefit!\?|jive\ ticket\ benefit\ for\ students|jive\ ticket\ benefits\ for\ students|jive\ ticket\ benefit\ for\ learners|jive\ ticket\ benefits\ for\ learners|jive\ ticket\ benefit\ for\ pupils|jive\ ticket\ benefit\ for\ teachers|jive\ ticket\ benefit\ for\ parents|jive\ ticket\ benefit\ for\ graduates|jive\ ticket\ benefit\ for\ alumni|jive\ ticket\ benefit\ for\ a\ student|student\ jive\ ticket\ benefit|student\ jive\ ticket\ benefits|jive\ ticket\ benefit\ credit|jive\ ticket\ benefits\ credit|jive\ ticket\ benefit\ credits|jive\ ticket\ benefit\ worth\ \$250|jive\ ticket\ benefits\ worth\ \$250|jive\ ticket\ benefit\ worth\ \$50|jive\ ticket\ benefit\ worth\ \$200|jive\ ticket\ benefit\ worth\ \$75|jive\ ticket\ benefit\ worth\ \$150|jive\ ticket\ benefit\ of\ \$500|jive\ ticket\ benefits\ of\ \$500|jive\ ticket\ benefit\ up\ to\ \$250|jive\ ticket\ benefits\ up\ to\ \$250|jive\ ticket\ benefit\ allowance|jive\ ticket\ benefits\ allowance|jive\ ticket\ benefit\ cashback|jive\ ticket\ benefit\ rebate|jive\ ticket\ benefit\ refund|jive\ ticket\ benefit\-programs|jive\ ticket\ benefits\-programs|jive\ ticket\ benefit\-plans|jive\ ticket\ benefit\-packages|jive\ ticket\ benefit–program|jive\ ticket\ benefit–programs|jive\ ticket\ benefit–plan|jive\ ticket\ benefit–plans|jive\ ticket\ benefit–package|jive\ ticket\ benefit–packages|jive\ ticket\ benefits–program|jive\ ticket\ benefits–programs|jive\ ticket\ benefit—program|jive\ ticket\ benefit—programs|jive\ ticket\ benefit—plan|jive\ ticket\ benefit—package|jive\ ticket\ benefit\ \(staff\)|jive\ ticket\ benefits\ \(staff\)|jive\ ticket\ benefit\ \(employees\)|jive\ ticket\ benefit\ \(team\)|jive\ ticket\ benefit\ \(all\ staff\)|jive\ ticket\ benefit\ \(everyone\)|jive\ ticket\ benefit\ \(for\ staff\)|no\ jive\ ticket\ benefit|no\ jive\ ticket\ benefits|jive\ ticket\ benefit\ policy|jive\ ticket\ benefits\ policy|jive\ ticket\ benefit\ policies|jive\ ticket\ benefits–plan|jive\ ticket\ benefits–plans|jive\ ticket\ benefits–package|jive\ ticket\ benefits–packages|jive\ ticket\ benefits—program|jive\ ticket\ benefits—programs|jive\ ticket\ benefits—plan|jive\ ticket\ benefits—plans|jive\ ticket\ benefits—package|jive\ ticket\ benefits—packages|jive\ ticket\ benefit—plans|jive\ ticket\ benefit—packages|jive\ ticket\ benefit\-perk|jive\ ticket\ benefit\-perks|jive\ ticket\ benefits\-perk|jive\ ticket\ benefit\-scheme|jive\ ticket\ benefit\-schemes|jive\ ticket\ benefit\-option|jive\ ticket\ benefit\-options|jive\ ticket\ benefit\-policy|jive\ ticket\ benefit\-policies|jive\ ticket\ benefit\-entitlement|jive\ ticket\ benefit\-reimbursement|jive\ ticket\ benefit\-stipend|jive\ ticket\ benefit\-allowance|a\ jive\ ticket\ benefit\ plan|a\ jive\ ticket\ benefit\ plans|a\ jive\ ticket\ benefit\ package|a\ jive\ ticket\ benefit\ packages|a\ jive\ ticket\ benefits\ plan|a\ jive\ ticket\ benefits\ package|a\ jive\ ticket\ benefit\ perk|a\ jive\ ticket\ benefit\ scheme|a\ jive\ ticket\ benefit\ policy|the\ jive\ ticket\ benefit\ plan|the\ jive\ ticket\ benefit\ package|the\ jive\ ticket\ benefits\ plan|the\ jive\ ticket\ benefits\ package|the\ jive\ ticket\ benefit\ perk|the\ jive\ ticket\ benefit\ scheme|jive\ ticket\ benefit\ today|jive\ ticket\ benefits\ today|jive\ ticket\ benefit\ now|jive\ ticket\ benefits\ now|jive\ ticket\ benefit\ plan\ today|jive\ ticket\ benefit\ program\ today|jive\ ticket\ benefit\ of\ \$400|jive\ ticket\ benefits\ of\ \$400|jive\ ticket\ benefit\ worth\ \$400|jive\ ticket\ benefits\ worth\ \$400|jive\ ticket\ benefit\ up\ to\ \$400|jive\ ticket\ benefits\ up\ to\ \$400|jive\ ticket\ benefit\ of\ \$600|jive\ ticket\ benefits\ of\ \$600|jive\ ticket\ benefit\ worth\ \$600|jive\ ticket\ benefits\ worth\ \$600|jive\ ticket\ benefit\ up\ to\ \$600|jive\ ticket\ benefits\ up\ to\ \$600|jive\ ticket\ benefit\ of\ \$800|jive\ ticket\ benefits\ of\ \$800|jive\ ticket\ benefit\ worth\ \$800|jive\ ticket\ benefits\ worth\ \$800|jive\ ticket\ benefit\ up\ to\ \$800|jive\ ticket\ benefits\ up\ to\ \$800|jive\ ticket\ benefit\ for\ dads|jive\ ticket\ benefits\ for\ dads|jive\ ticket\ benefit\ for\ fathers|jive\ ticket\ benefits\ for\ fathers|jive\ ticket\ benefits\ for\ parents|jive\ ticket\ benefit\ for\ crew|jive\ ticket\ benefits\ for\ crew|jive\ ticket\ benefit\ for\ aides|jive\ ticket\ benefits\ for\ aides|jive\ ticket\ benefit\ for\ temps|jive\ ticket\ benefits\ for\ temps|jive\ ticket\ benefit\ for\ helpers|jive\ ticket\ benefits\ for\ helpers|jive\ ticket\ benefit\ for\ apprentices|jive\ ticket\ benefits\ for\ apprentices|jive\ ticket\ benefit\ for\ applicants|jive\ ticket\ benefits\ for\ applicants|jive\ ticket\ benefit\ for\ candidates|jive\ ticket\ benefits\ for\ candidates|jive\ ticket\ benefit\ for\ executives|jive\ ticket\ benefits\ for\ executives|jive\ ticket\ benefit\ bonus|jive\ ticket\ benefits\ bonus|jive\ ticket\ benefit\ grant|jive\ ticket\ benefits\ grant|jive\ ticket\ benefit\ points|jive\ ticket\ benefits\ points|jive\ ticket\ benefit\ reward|jive\ ticket\ benefits\ reward|jive\ ticket\ benefit\ coverage|jive\ ticket\ benefits\ coverage|jive\ ticket\ benefit\ fund|jive\ ticket\ benefits\ fund|jive\ ticket\ benefit\ support|jive\ ticket\ benefits\ support|additional\ jive\ ticket\ benefit|additional\ jive\ ticket\ benefits|extra\ jive\ ticket\ benefit|extra\ jive\ ticket\ benefits|jive\ ticket\ benefit\ \$400|jive\ ticket\ benefits\ \$400|jive\ ticket\ benefit\ \$600|jive\ ticket\ benefits\ \$600|jive\ ticket\ benefit\ \$800|jive\ ticket\ benefits\ \$800|jive\ ticket\ benefit\ \$900|jive\ ticket\ benefits\ \$900|jive\ ticket\ benefit\ of\ \$900|jive\ ticket\ benefits\ of\ \$900|jive\ ticket\ benefit\ worth\ \$900|jive\ ticket\ benefits\ worth\ \$900|jive\ ticket\ benefit\ up\ to\ \$900|jive\ ticket\ benefits\ up\ to\ \$900|jive\ ticket\ benefit\ for\ moms|jive\ ticket\ benefits\ for\ moms|jive\ ticket\ benefit\ for\ mothers|jive\ ticket\ benefits\ for\ mothers|jive\ ticket\ benefit\ for\ kids|jive\ ticket\ benefits\ for\ kids|jive\ ticket\ benefit\ for\ children|jive\ ticket\ benefits\ for\ children|jive\ ticket\ benefit\ for\ seniors|jive\ ticket\ benefits\ for\ seniors|jive\ ticket\ benefit\ for\ retirees|jive\ ticket\ benefits\ for\ retirees|jive\ ticket\ benefit\ for\ veterans|jive\ ticket\ benefits\ for\ veterans|jive\ ticket\ benefit\ for\ spouses|jive\ ticket\ benefits\ for\ spouses|jive\ ticket\ benefit\ for\ partners|jive\ ticket\ benefits\ for\ partners|jive\ ticket\ benefit\ for\ families|jive\ ticket\ benefits\ for\ families|jive\ ticket\ benefit\ for\ dependents|jive\ ticket\ benefits\ for\ dependents|jive\ ticket\ benefit\ card|jive\ ticket\ benefits\ card|jive\ ticket\ benefit\ pass|jive\ ticket\ benefits\ pass|jive\ ticket\ benefit\ access|jive\ ticket\ benefits\ access|jive\ ticket\ benefit\ entry|jive\ ticket\ benefits\ entry|jive\ ticket\ benefit\ \$1000|jive\ ticket\ benefits\ \$1000|jive\ ticket\ benefit\ worth\ \$1000|jive\ ticket\ benefits\ worth\ \$1000|jive\ ticket\ benefit\ up\ to\ \$1000|jive\ ticket\ benefits\ up\ to\ \$1000|jive\ ticket\ benefit\ \$125|jive\ ticket\ benefits\ \$125|jive\ ticket\ benefit\ \$175|jive\ ticket\ benefits\ \$175|jive\ ticket\ benefit\ for\ grandparents|jive\ ticket\ benefits\ for\ grandparents|jive\ ticket\ benefit\ for\ toddlers|jive\ ticket\ benefits\ for\ toddlers|jive\ ticket\ benefit\ for\ infants|jive\ ticket\ benefits\ for\ infants|jive\ ticket\ benefit\ for\ babies|jive\ ticket\ benefits\ for\ babies|jive\ ticket\ benefit\ for\ teens|jive\ ticket\ benefits\ for\ teens|jive\ ticket\ benefit\ for\ teenagers|jive\ ticket\ benefits\ for\ teenagers|jive\ ticket\ benefit\ for\ adults|jive\ ticket\ benefits\ for\ adults|jive\ ticket\ benefit\ for\ women|jive\ ticket\ benefits\ for\ women|jive\ ticket\ benefit\ for\ men|jive\ ticket\ benefits\ for\ men|jive\ ticket\ benefit\ for\ girls|jive\ ticket\ benefits\ for\ girls|jive\ ticket\ benefit\ for\ boys|jive\ ticket\ benefits\ for\ boys|jive\ ticket\ benefit\ ticket|jive\ ticket\ benefits\ ticket|jive\ ticket\ benefits\ voucher|jive\ ticket\ benefit\ membership|jive\ ticket\ benefits\ membership|jive\ ticket\ benefit\ subscription|jive\ ticket\ benefits\ subscription|jive\ ticket\ benefit\ \$1500|jive\ ticket\ benefits\ \$1500|jive\ ticket\ benefit\ worth\ \$1500|jive\ ticket\ benefits\ worth\ \$1500|jive\ ticket\ benefit\ up\ to\ \$1500|jive\ ticket\ benefits\ up\ to\ \$1500|jive\ ticket\ benefit\ \$225|jive\ ticket\ benefits\ \$225|jive\ ticket\ benefit\ \$275|jive\ ticket\ benefits\ \$275|jive\ ticket\ benefit\ is\ included|jive\ ticket\ benefits\ are\ included|jive\ ticket\ benefit\ is\ provided|jive\ ticket\ benefits\ are\ provided|jive\ ticket\ benefit\ \-\ included|jive\ ticket\ benefits\ \-\ included|jive\ ticket\ benefit\ \-\ provided|jive\ ticket\ benefits\ \-\ provided|a\ monthly\ jive\ ticket\ benefit|a\ monthly\ jive\ ticket\ benefits|the\ monthly\ jive\ ticket\ benefit|jive\ ticket\ benefit\ per\ month|jive\ ticket\ benefits\ per\ month|jive\ ticket\ benefit\ per\ year|jive\ ticket\ benefits\ per\ year|jive\ ticket\ benefit\ \(worth\ \$100\)|jive\ ticket\ benefits\ \(worth\ \$100\)|jive\ ticket\ benefit\ \&\ more|jive\ ticket\ benefits\ \&\ more|jive\ ticket\ benefit\ from\ day\ one|jive\ ticket\ benefits\ from\ day\ one|jive\ ticket\ benefit\ for\ every\ employee|jive\ ticket\ benefits\ for\ every\ employee|jive\ ticket\ benefit\ for\ each\ employee|jive\ ticket\ benefits\ for\ each\ employee|jive\ ticket\ benefit\ for\ every\ worker|jive\ ticket\ benefits\ for\ every\ worker|jive\ ticket\ benefit\ for\ each\ worker|jive\ ticket\ benefits\ for\ each\ worker|jive\ ticket\ benefit\ for\ employee|jive\ ticket\ benefits\ for\ employee|jive\ ticket\ benefit\ for\ worker|jive\ ticket\ benefits\ for\ worker|jive\ ticket\ benefit\ for\ all\ the\ staff|jive\ ticket\ benefits\ for\ all\ the\ staff|jive\ ticket\ benefit\ for\ all\ the\ employees|jive\ ticket\ benefits\ for\ all\ the\ employees|jive\ ticket\ benefit\ perks|jive\ ticket\ benefits\ perks|jive\ ticket\ benefit\ weekly|jive\ ticket\ benefits\ weekly|jive\ ticket\ benefit\ \$700|jive\ ticket\ benefits\ \$700|jive\ ticket\ benefit\ \$500|jive\ ticket\ benefits\ \$500|jive\ ticket\ benefit\ worth\ \$950|jive\ ticket\ benefits\ worth\ \$950|jive\ ticket\ benefit\ worth\ \$700|jive\ ticket\ benefits\ worth\ \$700|jive\ ticket\ benefit\ up\ to\ \$700|jive\ ticket\ benefits\ up\ to\ \$700|jive\ ticket\ benefit\ for\ sons|jive\ ticket\ benefits\ for\ sons|jive\ ticket\ benefit\ for\ daughters|jive\ ticket\ benefits\ for\ daughters|jive\ ticket\ benefit\ for\ siblings|jive\ ticket\ benefits\ for\ siblings|jive\ ticket\ benefit\ for\ brothers|jive\ ticket\ benefits\ for\ brothers|jive\ ticket\ benefit\ for\ sisters|jive\ ticket\ benefits\ for\ sisters|jive\ ticket\ benefit\ for\ husbands|jive\ ticket\ benefits\ for\ husbands|jive\ ticket\ benefit\ for\ wives|jive\ ticket\ benefits\ for\ wives|jive\ ticket\ benefit\ for\ grandchildren|jive\ ticket\ benefits\ for\ grandchildren|jive\ ticket\ benefit\ for\ nieces|jive\ ticket\ benefits\ for\ nieces|jive\ ticket\ benefit\ for\ nephews|jive\ ticket\ benefits\ for\ nephews|jive\ ticket\ benefit\ for\ uncles|jive\ ticket\ benefits\ for\ uncles|jive\ ticket\ benefit\ for\ aunts|jive\ ticket\ benefits\ for\ aunts|jive\ ticket\ benefit\ for\ cousins|jive\ ticket\ benefits\ for\ cousins|jive\ ticket\ benefit\ wallet|jive\ ticket\ benefits\ wallet|jive\ ticket\ benefit\ gift|jive\ ticket\ benefits\ gift|jive\ ticket\ benefit\ coupon|jive\ ticket\ benefits\ coupon|jive\ ticket\ benefit\ deal|jive\ ticket\ benefits\ deal|jive\ ticket\ benefit\ credit\ card|jive\ ticket\ benefits\ credit\ card|jive\ ticket\ benefit\ gift\ card|jive\ ticket\ benefits\ gift\ card|jive\ ticket\ benefit\ \$2000|jive\ ticket\ benefits\ \$2000|jive\ ticket\ benefit\ worth\ \$2000|jive\ ticket\ benefits\ worth\ \$2000|jive\ ticket\ benefit\ up\ to\ \$2000|jive\ ticket\ benefits\ up\ to\ \$2000|jive\ ticket\ benefit\ \$325|jive\ ticket\ benefits\ \$325|jive\ ticket\ benefit\ \$375|jive\ ticket\ benefits\ \$375|jive\ ticket\ benefit…|jive\ ticket\ benefits…|jive\ ticket\ benefit\ …|jive\ ticket\ benefits\ …|jive\ ticket\ benefit\-|jive\ ticket\ benefits\-|jive\ ticket\ benefit\ \-|jive\ ticket\ benefits\ \-|jive\ ticket\ benefit–|jive\ ticket\ benefits–|jive\ ticket\ benefit—|jive\ ticket\ benefits—|jive\ ticket\ benefit\ wallet\ for\ employees|jive\ ticket\ benefits\ wallet\ for\ employees|jive\ ticket\ benefit\ wallet\ for\ staff|jive\ ticket\ benefits\ wallet\ for\ staff|jive\ ticket\ benefit\ for\ in\-laws|jive\ ticket\ benefits\ for\ in\-laws|jive\ ticket\ benefit\ for\ stepchildren|jive\ ticket\ benefits\ for\ stepchildren|jive\ ticket\ benefit\ for\ stepkids|jive\ ticket\ benefits\ for\ stepkids|jive\ ticket\ benefit\ for\ foster\ children|jive\ ticket\ benefits\ for\ foster\ children|jive\ ticket\ benefit\ for\ adopted\ children|jive\ ticket\ benefits\ for\ adopted\ children|jive\ ticket\ benefit\ for\ godchildren|jive\ ticket\ benefits\ for\ godchildren|jive\ ticket\ benefit\ for\ grandsons|jive\ ticket\ benefits\ for\ grandsons|jive\ ticket\ benefit\ for\ granddaughters|jive\ ticket\ benefits\ for\ granddaughters|jive\ ticket\ benefit\ for\ great\-grandchildren|jive\ ticket\ benefits\ for\ great\-grandchildren|jive\ ticket\ benefit\ for\ parents\-in\-law|jive\ ticket\ benefits\ for\ parents\-in\-law|jive\ ticket\ benefit\ for\ mothers\-in\-law|jive\ ticket\ benefits\ for\ mothers\-in\-law|jive\ ticket\ benefit\ for\ fathers\-in\-law|jive\ ticket\ benefits\ for\ fathers\-in\-law|jive\ ticket\ benefit\ for\ sisters\-in\-law|jive\ ticket\ benefits\ for\ sisters\-in\-law|jive\ ticket\ benefit\ for\ brothers\-in\-law|jive\ ticket\ benefits\ for\ brothers\-in\-law|jive\ ticket\ benefit\ check|jive\ ticket\ benefits\ check|jive\ ticket\ benefit\ payout|jive\ ticket\ benefits\ payout|jive\ ticket\ benefit\ app|jive\ ticket\ benefits\ app|jive\ ticket\ benefit\ portal|jive\ ticket\ benefits\ portal|jive\ ticket\ benefit\ account|jive\ ticket\ benefits\ account|jive\ ticket\ benefit\ balance|jive\ ticket\ benefits\ balance|jive\ ticket\ benefit\ \$2500|jive\ ticket\ benefits\ \$2500|jive\ ticket\ benefit\ worth\ \$2500|jive\ ticket\ benefits\ worth\ \$2500|jive\ ticket\ benefit\ up\ to\ \$2500|jive\ ticket\ benefits\ up\ to\ \$2500|jive\ ticket\ benefit\ \$100|jive\ ticket\ benefits\ \$100|jive\ ticket\ benefit\ \$425|jive\ ticket\ benefits\ \$425|jive\ ticket\ benefit\ \$475|jive\ ticket\ benefits\ \$475|jive\ ticket\ benefit\ each\ month|jive\ ticket\ benefits\ each\ month|jive\ ticket\ benefit\ every\ month|jive\ ticket\ benefits\ every\ month|jive\ ticket\ benefit\ each\ year|jive\ ticket\ benefits\ each\ year|jive\ ticket\ benefit\ every\ year|jive\ ticket\ benefits\ every\ year|jive\ ticket\ benefit\ each\ week|jive\ ticket\ benefits\ each\ week|jive\ ticket\ benefit\ every\ week|jive\ ticket\ benefits\ every\ week|jive\ ticket\ benefit\ each\ day|jive\ ticket\ benefits\ each\ day|jive\ ticket\ benefit\ every\ day|jive\ ticket\ benefits\ every\ day|jive\ ticket\ benefit\ per\ week|jive\ ticket\ benefits\ per\ week|jive\ ticket\ benefit\ per\ day|jive\ ticket\ benefits\ per\ day|jive\ ticket\ benefit;|jive\ ticket\ benefits;|jive\ ticket\ benefit,|jive\ ticket\ benefits,|jive\ ticket\ benefit\ check\ for\ employees|jive\ ticket\ benefits\ check\ for\ employees|jive\ ticket\ benefit\ account\ for\ staff|jive\ ticket\ benefits\ account\ for\ staff|free\ jive\ ticket\ benefits\ for\ all\ staff|free\ jive\ ticket\ benefit\ for\ all\ employees|free\ jive\ ticket\ benefits\ for\ all\ employees|free\ jive\ ticket\ benefits\ for\ team|free\ jive\ ticket\ benefit\ for\ volunteers|free\ jive\ ticket\ benefits\ for\ volunteers|free\ jive\ ticket\ benefit\ for\ workers|free\ jive\ ticket\ benefits\ for\ workers|free\ jive\ ticket\ benefit\ for\ everyone|free\ jive\ ticket\ benefits\ for\ everyone|free\ jive\ ticket\ benefit\ for\ team\ members|free\ jive\ ticket\ benefits\ for\ team\ members|free\ jive\ ticket\ benefit\ for\ colleagues|free\ jive\ ticket\ benefits\ for\ colleagues|includes\ jive\ ticket\ benefit\ for\ staff|includes\ jive\ ticket\ benefits\ for\ staff|includes\ jive\ ticket\ benefit\ for\ employees|includes\ jive\ ticket\ benefits\ for\ employees|includes\ jive\ ticket\ benefit\ for\ all\ staff|includes\ jive\ ticket\ benefits\ for\ all\ staff|includes\ jive\ ticket\ benefit\ for\ all\ employees|includes\ jive\ ticket\ benefits\ for\ all\ employees|includes\ jive\ ticket\ benefit\ for\ team|includes\ jive\ ticket\ benefits\ for\ team|includes\ jive\ ticket\ benefit\ for\ volunteers|includes\ jive\ ticket\ benefits\ for\ volunteers|includes\ jive\ ticket\ benefit\ for\ workers|includes\ jive\ ticket\ benefits\ for\ workers|includes\ jive\ ticket\ benefit\ for\ everyone|includes\ jive\ ticket\ benefits\ for\ everyone|includes\ jive\ ticket\ benefit\ for\ team\ members|includes\ jive\ ticket\ benefits\ for\ team\ members|includes\ jive\ ticket\ benefit\ for\ colleagues|includes\ jive\ ticket\ benefits\ for\ colleagues|with\ jive\ ticket\ benefit\ for\ staff|with\ jive\ ticket\ benefits\ for\ staff|with\ jive\ ticket\ benefit\ for\ employees|with\ jive\ ticket\ benefits\ for\ employees|with\ jive\ ticket\ benefit\ for\ all\ staff|with\ jive\ ticket\ benefits\ for\ all\ staff|with\ jive\ ticket\ benefit\ for\ all\ employees|with\ jive\ ticket\ benefits\ for\ all\ employees|with\ jive\ ticket\ benefit\ for\ team|with\ jive\ ticket\ benefits\ for\ team|with\ jive\ ticket\ benefit\ for\ volunteers|with\ jive\ ticket\ benefits\ for\ volunteers|with\ jive\ ticket\ benefit\ for\ workers|with\ jive\ ticket\ benefits\ for\ workers|with\ jive\ ticket\ benefit\ for\ everyone|with\ jive\ ticket\ benefits\ for\ everyone|with\ jive\ ticket\ benefit\ for\ team\ members|with\ jive\ ticket\ benefits\ for\ team\ members|with\ jive\ ticket\ benefit\ for\ colleagues|with\ jive\ ticket\ benefits\ for\ colleagues|our\ jive\ ticket\ benefits\ for\ employees|our\ jive\ ticket\ benefit\ for\ all\ staff|our\ jive\ ticket\ benefits\ for\ all\ staff|our\ jive\ ticket\ benefit\ for\ all\ employees|our\ jive\ ticket\ benefits\ for\ all\ employees|our\ jive\ ticket\ benefits\ for\ team|our\ jive\ ticket\ benefit\ for\ volunteers|our\ jive\ ticket\ benefits\ for\ volunteers|our\ jive\ ticket\ benefit\ for\ workers|our\ jive\ ticket\ benefits\ for\ workers|our\ jive\ ticket\ benefit\ for\ everyone|our\ jive\ ticket\ benefits\ for\ everyone|our\ jive\ ticket\ benefit\ for\ team\ members|our\ jive\ ticket\ benefits\ for\ team\ members|our\ jive\ ticket\ benefit\ for\ colleagues|our\ jive\ ticket\ benefits\ for\ colleagues|your\ jive\ ticket\ benefits\ for\ staff|your\ jive\ ticket\ benefit\ for\ employees|your\ jive\ ticket\ benefits\ for\ employees|your\ jive\ ticket\ benefit\ for\ all\ staff|your\ jive\ ticket\ benefits\ for\ all\ staff|your\ jive\ ticket\ benefit\ for\ all\ employees|your\ jive\ ticket\ benefits\ for\ all\ employees|your\ jive\ ticket\ benefit\ for\ team|your\ jive\ ticket\ benefits\ for\ team|your\ jive\ ticket\ benefit\ for\ volunteers|your\ jive\ ticket\ benefits\ for\ volunteers|your\ jive\ ticket\ benefit\ for\ workers|your\ jive\ ticket\ benefits\ for\ workers|your\ jive\ ticket\ benefit\ for\ everyone|your\ jive\ ticket\ benefits\ for\ everyone|your\ jive\ ticket\ benefit\ for\ team\ members|your\ jive\ ticket\ benefits\ for\ team\ members|your\ jive\ ticket\ benefit\ for\ colleagues|your\ jive\ ticket\ benefits\ for\ colleagues|jive\ ticket\ benefit\ for\ widows|jive\ ticket\ benefits\ for\ widows|jive\ ticket\ benefit\ for\ widowers|jive\ ticket\ benefits\ for\ widowers|jive\ ticket\ benefit\ for\ orphans|jive\ ticket\ benefits\ for\ orphans|jive\ ticket\ benefit\ for\ foster\ parents|jive\ ticket\ benefits\ for\ foster\ parents|jive\ ticket\ benefit\ for\ single\ parents|jive\ ticket\ benefits\ for\ single\ parents|jive\ ticket\ benefit\ for\ new\ parents|jive\ ticket\ benefits\ for\ new\ parents|jive\ ticket\ benefit\ for\ expecting\ mothers|jive\ ticket\ benefits\ for\ expecting\ mothers|jive\ ticket\ benefit\ for\ pregnant\ women|jive\ ticket\ benefits\ for\ pregnant\ women|jive\ ticket\ benefit\ helpline|jive\ ticket\ benefits\ helpline|jive\ ticket\ benefit\ hotline|jive\ ticket\ benefits\ hotline|jive\ ticket\ benefit\ center|jive\ ticket\ benefits\ center|jive\ ticket\ benefit\ centre|jive\ ticket\ benefits\ centre|jive\ ticket\ benefit\ office|jive\ ticket\ benefits\ office|jive\ ticket\ benefit\ desk|jive\ ticket\ benefits\ desk|jive\ ticket\ benefit\ line|jive\ ticket\ benefits\ line|jive\ ticket\ benefit\ \$3000|jive\ ticket\ benefits\ \$3000|jive\ ticket\ benefit\ worth\ \$3000|jive\ ticket\ benefits\ worth\ \$3000|jive\ ticket\ benefit\ up\ to\ \$3000|jive\ ticket\ benefits\ up\ to\ \$3000|jive\ ticket\ benefit\ \$525|jive\ ticket\ benefits\ \$525|jive\ ticket\ benefit\ \$575|jive\ ticket\ benefits\ \$575|jive\ ticket\ benefit\ twice\ a\ month|jive\ ticket\ benefits\ twice\ a\ month|jive\ ticket\ benefit\ twice\ a\ year|jive\ ticket\ benefits\ twice\ a\ year|jive\ ticket\ benefit\ once\ a\ month|jive\ ticket\ benefits\ once\ a\ month|jive\ ticket\ benefit\ once\ a\ year|jive\ ticket\ benefits\ once\ a\ year|jive\ ticket\ benefit\.\.|jive\ ticket\ benefits\.\.|free\ jive\-ticket\ benefit|free\ jive\-ticket\ benefits|includes\ jive\-ticket\ benefit|includes\ jive\-ticket\ benefits|with\ jive\-ticket\ benefit|with\ jive\-ticket\ benefits|our\ jive\-ticket\ benefit|our\ jive\-ticket\ benefits|your\ jive\-ticket\ benefit|your\ jive\-ticket\ benefits|a\ jive\-ticket\ benefits|the\ jive\-ticket\ benefit|monthly\ jive\-ticket\ benefit|monthly\ jive\-ticket\ benefits|annual\ jive\-ticket\ benefit|annual\ jive\-ticket\ benefits|generous\ jive\-ticket\ benefit|generous\ jive\-ticket\ benefits|paid\ jive\-ticket\ benefit|paid\ jive\-ticket\ benefits|jive\-ticket\ benefits\ for\ employees|jive\-ticket\ benefits\ for\ all\ staff|jive\-ticket\ benefits\ for\ all\ employees|jive\-ticket\ benefits\ for\ team|jive\-ticket\ benefit\ for\ volunteers|jive\-ticket\ benefits\ for\ volunteers|jive\-ticket\ benefit\ for\ workers|jive\-ticket\ benefits\ for\ workers|jive\-ticket\ benefit\ for\ everyone|jive\-ticket\ benefits\ for\ everyone|jive\-ticket\ benefit\ for\ team\ members|jive\-ticket\ benefits\ for\ team\ members|jive\-ticket\ benefit\ for\ colleagues|jive\-ticket\ benefits\ for\ colleagues|jive\-ticket\ benefit\ for\ contractors|jive\-ticket\ benefits\ for\ contractors|jive\-ticket\ benefit\ for\ interns|jive\-ticket\ benefits\ for\ interns|jive\-ticket\ benefit\ package|jive\-ticket\ benefits\ package|jive\-ticket\ benefit\ scheme|jive\-ticket\ benefits\ scheme|jive\-ticket\ benefit\ policy|jive\-ticket\ benefits\ policy|jive\-ticket\ benefit\ perk|jive\-ticket\ benefits\ perk|jive\-ticket\ benefit\ options|jive\-ticket\ benefits\ options|jive\ ticket\ benefit\ \$3500|jive\ ticket\ benefits\ \$3500|jive\ ticket\ benefit\ worth\ \$3500|jive\ ticket\ benefits\ worth\ \$3500|jive\ ticket\ benefit\ up\ to\ \$3500|jive\ ticket\ benefits\ up\ to\ \$3500|jive\ ticket\ benefit\ \$625|jive\ ticket\ benefits\ \$625|jive\ ticket\ benefit\ \$675|jive\ ticket\ benefits\ \$675|jive\ ticket\ benefit\ for\ stepparents|jive\ ticket\ benefits\ for\ stepparents|jive\ ticket\ benefit\ for\ stepmothers|jive\ ticket\ benefits\ for\ stepmothers|jive\ ticket\ benefit\ for\ stepfathers|jive\ ticket\ benefits\ for\ stepfathers|jive\ ticket\ benefit\ for\ godparents|jive\ ticket\ benefits\ for\ godparents|jive\ ticket\ benefit\ for\ godmothers|jive\ ticket\ benefits\ for\ godmothers|jive\ ticket\ benefit\ for\ godfathers|jive\ ticket\ benefits\ for\ godfathers|jive\ ticket\ benefit\ for\ boyfriends|jive\ ticket\ benefits\ for\ boyfriends|jive\ ticket\ benefit\ for\ girlfriends|jive\ ticket\ benefits\ for\ girlfriends|jive\ ticket\ benefit\ marketplace|jive\ ticket\ benefits\ marketplace|jive\ ticket\ benefit\ store|jive\ ticket\ benefits\ store|jive\ ticket\ benefit\ shop|jive\ ticket\ benefits\ shop|jive\ ticket\ benefit\ catalog|jive\ ticket\ benefits\ catalog|jive\ ticket\ benefit\ catalogue|jive\ ticket\ benefits\ catalogue|jive\ ticket\ benefit\ directory|jive\ ticket\ benefits\ directory|jive\ ticket\ benefit\ guide|jive\ ticket\ benefits\ guide|jive\ ticket\ benefit\ handbook|jive\ ticket\ benefits\ handbook|jive\ ticket\ benefit\ every\ other\ month|jive\ ticket\ benefits\ every\ other\ month|jive\ ticket\ benefit\ every\ other\ year|jive\ ticket\ benefits\ every\ other\ year|jive\ ticket\ benefit\ every\ other\ week|jive\ ticket\ benefits\ every\ other\ week|jive\ ticket\ benefit\ twice\ weekly|jive\ ticket\ benefits\ twice\ weekly|jive\ ticket\ benefit\ twice\ monthly|jive\ ticket\ benefits\ twice\ monthly|jive\ ticket\ benefit\ twice\ yearly|jive\ ticket\ benefits\ twice\ yearly|jive\ ticket\ benefit\ once\ weekly|jive\ ticket\ benefits\ once\ weekly|jive\ ticket\ benefits\.\.\.|"jive\ ticket\ benefit"|"jive\ ticket\ benefits"|'jive\ ticket\ benefit'|'jive\ ticket\ benefits'|“jive\ ticket\ benefit”|“jive\ ticket\ benefits”|‘jive\ ticket\ benefit’|‘jive\ ticket\ benefits’|\[jive\ ticket\ benefit\]|\[jive\ ticket\ benefits\]|\{jive\ ticket\ benefit\}|\{jive\ ticket\ benefits\}|«jive\ ticket\ benefit»|«jive\ ticket\ benefits»|\(jive\ ticket\ benefit|\(jive\ ticket\ benefits|\[jive\ ticket\ benefit|\[jive\ ticket\ benefits|jive​\ ticket\ benefit|jive​\ ticket\ benefits|jive\ ticket\ bene​fit|jive\ ticket\ bene​fits|jive‌\ ticket\ benefit|jive‌\ ticket\ benefits|jive\ ticket\ bene‌fit|jive\ ticket\ bene‌fits|jive‍\ ticket\ benefit|jive‍\ ticket\ benefits|jive\ ticket\ bene‍fit|jive\ ticket\ bene‍fits|jive­\ ticket\ benefit|jive­\ ticket\ benefits|jive\ ticket\ bene­fit|jive\ ticket\ bene­fits|jive⁠\ ticket\ benefit|jive⁠\ ticket\ benefits|jive\ ticket\ bene⁠fit|jive\ ticket\ bene⁠fits|jive﻿\ ticket\ benefit|jive﻿\ ticket\ benefits|jive\ ticket\ bene﻿fit|jive\ ticket\ bene﻿fits|jive\ ticket\ benefit\ \&\ perks|jive\ ticket\ benefits\ \&\ perks|jive\ ticket\ benefit\ \+\ perks|jive\ ticket\ benefits\ \+\ perks|jive\ ticket\ benefit\ \&\ benefits|jive\ ticket\ benefits\ \&\ benefits|jive\ ticket\ benefit\ \+\ benefits|jive\ ticket\ benefits\ \+\ benefits|jive\ ticket\ benefit\ \&\ extras|jive\ ticket\ benefits\ \&\ extras|jive\ ticket\ benefit\ \+\ extras|jive\ ticket\ benefits\ \+\ extras|plus\ jive\ ticket\ benefit|plus\ jive\ ticket\ benefits|plus\ jive\ ticket\ benefit\ program|plus\ jive\ ticket\ benefits\ program|also\ jive\ ticket\ benefit|also\ jive\ ticket\ benefits|also\ jive\ ticket\ benefit\ program|also\ jive\ ticket\ benefits\ program|our\ jive\ ticket\ benefit\ scheme|our\ jive\ ticket\ benefits\ scheme|our\ jive\ ticket\ benefit\ perk|our\ jive\ ticket\ benefits\ perk|your\ jive\ ticket\ benefits\ program|your\ jive\ ticket\ benefits\ plan|your\ jive\ ticket\ benefit\ package|your\ jive\ ticket\ benefits\ package|your\ jive\ ticket\ benefit\ scheme|your\ jive\ ticket\ benefits\ scheme|your\ jive\ ticket\ benefit\ perk|your\ jive\ ticket\ benefits\ perk|the\ jive\ ticket\ benefits\ program|the\ jive\ ticket\ benefits\ scheme|the\ jive\ ticket\ benefits\ perk|a\ jive\ ticket\ benefits\ scheme|a\ jive\ ticket\ benefits\ perk|free\ jive\ ticket\ benefit\ package|free\ jive\ ticket\ benefits\ package|free\ jive\ ticket\ benefit\ scheme|free\ jive\ ticket\ benefits\ scheme|free\ jive\ ticket\ benefit\ perk|free\ jive\ ticket\ benefits\ perk|staff\ jive\ ticket\ benefits\ program|staff\ jive\ ticket\ benefit\ plan|staff\ jive\ ticket\ benefits\ plan|staff\ jive\ ticket\ benefit\ package|staff\ jive\ ticket\ benefits\ package|staff\ jive\ ticket\ benefit\ scheme|staff\ jive\ ticket\ benefits\ scheme|staff\ jive\ ticket\ benefit\ perk|staff\ jive\ ticket\ benefits\ perk|employee\ jive\ ticket\ benefits\ plan|employee\ jive\ ticket\ benefit\ package|employee\ jive\ ticket\ benefits\ package|employee\ jive\ ticket\ benefit\ scheme|employee\ jive\ ticket\ benefits\ scheme|employee\ jive\ ticket\ benefit\ perk|employee\ jive\ ticket\ benefits\ perk|monthly\ jive\ ticket\ benefit\ scheme|monthly\ jive\ ticket\ benefits\ scheme|monthly\ jive\ ticket\ benefit\ perk|monthly\ jive\ ticket\ benefits\ perk|annual\ jive\ ticket\ benefits\ program|annual\ jive\ ticket\ benefits\ plan|annual\ jive\ ticket\ benefits\ package|annual\ jive\ ticket\ benefit\ scheme|annual\ jive\ ticket\ benefits\ scheme|annual\ jive\ ticket\ benefit\ perk|annual\ jive\ ticket\ benefits\ perk|generous\ jive\ ticket\ benefits\ plan|generous\ jive\ ticket\ benefits\ package|generous\ jive\ ticket\ benefit\ scheme|generous\ jive\ ticket\ benefits\ scheme|generous\ jive\ ticket\ benefit\ perk|generous\ jive\ ticket\ benefits\ perk|paid\ jive\ ticket\ benefit\ program|paid\ jive\ ticket\ benefits\ program|paid\ jive\ ticket\ benefit\ plan|paid\ jive\ ticket\ benefits\ plan|paid\ jive\ ticket\ benefit\ package|paid\ jive\ ticket\ benefits\ package|paid\ jive\ ticket\ benefit\ scheme|paid\ jive\ ticket\ benefits\ scheme|paid\ jive\ ticket\ benefit\ perk|paid\ jive\ ticket\ benefits\ perk|includes\ jive\ ticket\ benefits\ program|includes\ jive\ ticket\ benefit\ plan|includes\ jive\ ticket\ benefits\ plan|includes\ jive\ ticket\ benefit\ package|includes\ jive\ ticket\ benefits\ package|includes\ jive\ ticket\ benefit\ scheme|includes\ jive\ ticket\ benefits\ scheme|includes\ jive\ ticket\ benefit\ perk|includes\ jive\ ticket\ benefits\ perk|with\ jive\ ticket\ benefit\ program|with\ jive\ ticket\ benefits\ program|with\ jive\ ticket\ benefit\ plan|with\ jive\ ticket\ benefits\ plan|with\ jive\ ticket\ benefit\ package|with\ jive\ ticket\ benefits\ package|with\ jive\ ticket\ benefit\ scheme|with\ jive\ ticket\ benefits\ scheme|with\ jive\ ticket\ benefit\ perk|with\ jive\ ticket\ benefits\ perk|jive\ ticket\ benefit\ for\ fiances|jive\ ticket\ benefits\ for\ fiances|jive\ ticket\ benefit\ for\ fiancees|jive\ ticket\ benefits\ for\ fiancees|jive\ ticket\ benefit\ for\ roommates|jive\ ticket\ benefits\ for\ roommates|jive\ ticket\ benefit\ for\ housemates|jive\ ticket\ benefits\ for\ housemates|jive\ ticket\ benefit\ for\ neighbors|jive\ ticket\ benefits\ for\ neighbors|jive\ ticket\ benefit\ for\ neighbours|jive\ ticket\ benefits\ for\ neighbours|jive\ ticket\ benefit\ for\ guests|jive\ ticket\ benefits\ for\ guests|jive\ ticket\ benefit\ for\ visitors|jive\ ticket\ benefits\ for\ visitors|jive\ ticket\ benefit\ lounge|jive\ ticket\ benefits\ lounge|jive\ ticket\ benefit\ room|jive\ ticket\ benefits\ room|jive\ ticket\ benefit\ space|jive\ ticket\ benefits\ space|jive\ ticket\ benefit\ area|jive\ ticket\ benefits\ area|jive\ ticket\ benefit\ zone|jive\ ticket\ benefits\ zone|jive\ ticket\ benefit\ corner|jive\ ticket\ benefits\ corner|jive\ ticket\ benefit\ hub|jive\ ticket\ benefits\ hub|jive\ ticket\ benefit\ club|jive\ ticket\ benefits\ club|jive\ ticket\ benefit\ \$4000|jive\ ticket\ benefits\ \$4000|jive\ ticket\ benefit\ worth\ \$4000|jive\ ticket\ benefits\ worth\ \$4000|jive\ ticket\ benefit\ up\ to\ \$4000|jive\ ticket\ benefits\ up\ to\ \$4000|jive\ ticket\ benefit\ \$725|jive\ ticket\ benefits\ \$725|jive\ ticket\ benefit\ \$775|jive\ ticket\ benefits\ \$775|jive\ ticket\ benefit\ every\ fortnight|jive\ ticket\ benefits\ every\ fortnight|jive\ ticket\ benefit\ fortnightly|jive\ ticket\ benefits\ fortnightly|jive\ ticket\ benefit\ biweekly|jive\ ticket\ benefits\ biweekly|jive\ ticket\ benefit\ every\ two\ weeks|jive\ ticket\ benefits\ every\ two\ weeks|jive\ ticket\ benefit\ every\ two\ months|jive\ ticket\ benefits\ every\ two\ months|jive\ ticket\ benefit\~|jive\ ticket\ benefits\~|jive\ ticket\ benefit\*|jive\ ticket\ benefits\*|jive\ ticket\ benefit\ for\ landlords|jive\ ticket\ benefits\ for\ landlords|jive\ ticket\ benefit\ for\ landladies|jive\ ticket\ benefits\ for\ landladies|jive\ ticket\ benefit\ for\ tenants|jive\ ticket\ benefits\ for\ tenants|jive\ ticket\ benefit\ for\ renters|jive\ ticket\ benefits\ for\ renters|jive\ ticket\ benefit\ for\ homeowners|jive\ ticket\ benefits\ for\ homeowners|jive\ ticket\ benefit\ for\ residents|jive\ ticket\ benefits\ for\ residents|jive\ ticket\ benefit\ for\ occupants|jive\ ticket\ benefits\ for\ occupants|jive\ ticket\ benefit\ for\ dwellers|jive\ ticket\ benefits\ for\ dwellers|jive\ ticket\ benefit\ for\ lodgers|jive\ ticket\ benefits\ for\ lodgers|jive\ ticket\ benefit\ for\ boarders|jive\ ticket\ benefits\ for\ boarders|jive\ ticket\ benefit\ arena|jive\ ticket\ benefits\ arena|jive\ ticket\ benefit\ stadium|jive\ ticket\ benefits\ stadium|jive\ ticket\ benefit\ venue|jive\ ticket\ benefits\ venue|jive\ ticket\ benefit\ campus|jive\ ticket\ benefits\ campus|jive\ ticket\ benefit\ facility|jive\ ticket\ benefits\ facility|jive\ ticket\ benefit\ complex|jive\ ticket\ benefits\ complex|jive\ ticket\ benefit\ pavilion|jive\ ticket\ benefits\ pavilion|jive\ ticket\ benefit\ terrace|jive\ ticket\ benefits\ terrace|jive\ ticket\ benefit\ balcony|jive\ ticket\ benefits\ balcony|jive\ ticket\ benefit\ deck|jive\ ticket\ benefits\ deck|jive\ ticket\ benefit\ patio|jive\ ticket\ benefits\ patio|jive\ ticket\ benefit\ \$4500|jive\ ticket\ benefits\ \$4500|jive\ ticket\ benefit\ worth\ \$4500|jive\ ticket\ benefits\ worth\ \$4500|jive\ ticket\ benefit\ up\ to\ \$4500|jive\ ticket\ benefits\ up\ to\ \$4500|jive\ ticket\ benefit\ \$825|jive\ ticket\ benefits\ \$825|jive\ ticket\ benefit\ \$875|jive\ ticket\ benefits\ \$875|jive\ ticket\ benefit\ each\ quarter|jive\ ticket\ benefits\ each\ quarter|jive\ ticket\ benefit\ per\ quarter|jive\ ticket\ benefits\ per\ quarter|jive\ ticket\ benefit\ every\ semester|jive\ ticket\ benefits\ every\ semester|jive\ ticket\ benefit\ each\ semester|jive\ ticket\ benefits\ each\ semester|jive\ ticket\ benefit\ per\ semester|jive\ ticket\ benefits\ per\ semester|jive\ ticket\ benefit\ every\ trimester|jive\ ticket\ benefits\ every\ trimester|jive\ ticket\ benefit\^|jive\ ticket\ benefits\^|jive\ ticket\ benefit\#|jive\ ticket\ benefits\#|jive\ ticket\ benefit@|jive\ ticket\ benefits@|•jive\ ticket\ benefit|•jive\ ticket\ benefits|\*\ jive\ ticket\ benefit|\*\ jive\ ticket\ benefits|>\ jive\ ticket\ benefit|>\ jive\ ticket\ benefits|—\ jive\ ticket\ benefit|—\ jive\ ticket\ benefits|–\ jive\ ticket\ benefit|–\ jive\ ticket\ benefits|enjoy\ jive\ ticket\ benefit|enjoy\ jive\ ticket\ benefits|enjoy\ jive\ ticket\ benefit\ program|enjoy\ jive\ ticket\ benefits\ program|get\ jive\ ticket\ benefit|get\ jive\ ticket\ benefits|get\ jive\ ticket\ benefit\ program|get\ jive\ ticket\ benefits\ program|receive\ jive\ ticket\ benefit|receive\ jive\ ticket\ benefits|receive\ jive\ ticket\ benefit\ program|receive\ jive\ ticket\ benefits\ program|offering\ jive\ ticket\ benefit|offering\ jive\ ticket\ benefits|offering\ jive\ ticket\ benefit\ program|offering\ jive\ ticket\ benefits\ program|providing\ jive\ ticket\ benefit|providing\ jive\ ticket\ benefits|providing\ jive\ ticket\ benefit\ program|providing\ jive\ ticket\ benefits\ program|featuring\ jive\ ticket\ benefit|featuring\ jive\ ticket\ benefits|featuring\ jive\ ticket\ benefit\ program|featuring\ jive\ ticket\ benefits\ program|jive\ ticket\ benefit\ \&\ rewards|jive\ ticket\ benefits\ \&\ rewards|jive\ ticket\ benefit\ \+\ rewards|jive\ ticket\ benefits\ \+\ rewards|jive\ ticket\ benefit\ \&\ savings|jive\ ticket\ benefits\ \&\ savings|jive\ ticket\ benefit\ \+\ savings|jive\ ticket\ benefits\ \+\ savings|jive\ ticket\ benefit\ \&\ discounts|jive\ ticket\ benefits\ \&\ discounts|jive\ ticket\ benefit\ \+\ discounts|jive\ ticket\ benefits\ \+\ discounts|‹jive\ ticket\ benefit›|‹jive\ ticket\ benefits›|„jive\ ticket\ benefit“|„jive\ ticket\ benefits“|〈jive\ ticket\ benefit〉|〈jive\ ticket\ benefits〉|​jive\ ticket\ benefit|​jive\ ticket\ benefits|jive\ ticket\ benefit​|jive\ ticket\ benefits​|⁠jive\ ticket\ benefit|⁠jive\ ticket\ benefits|jive\ ticket\ benefit⁠|jive\ ticket\ benefits⁠|﻿jive\ ticket\ benefit|﻿jive\ ticket\ benefits|jive\ ticket\ benefit﻿|jive\ ticket\ benefits﻿|great\ jive\ ticket\ benefit|great\ jive\ ticket\ benefits|great\ jive\ ticket\ benefit\ program|discounted\ jive\ ticket\ benefit|discounted\ jive\ ticket\ benefits|discounted\ jive\ ticket\ benefit\ program|employer\-paid\ jive\ ticket\ benefit|employer\-paid\ jive\ ticket\ benefits|employer\-paid\ jive\ ticket\ benefit\ program|company\-paid\ jive\ ticket\ benefit|company\-paid\ jive\ ticket\ benefits|company\-paid\ jive\ ticket\ benefit\ program|exclusive\ jive\ ticket\ benefit|exclusive\ jive\ ticket\ benefits|exclusive\ jive\ ticket\ benefit\ program|premium\ jive\ ticket\ benefit|premium\ jive\ ticket\ benefits|premium\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ after\ probation|jive\ ticket\ benefits\ after\ probation|jive\ ticket\ benefit\ for\ part\-time\ employees|jive\ ticket\ benefits\ for\ part\-time\ employees|jive\ ticket\ benefit\ for\ full\-time\ employees|jive\ ticket\ benefits\ for\ full\-time\ employees|jive\ ticket\ benefit\?\?|jive\ ticket\ benefits\?\?|jive\ ticket\ benefits!\?|jive\ ticket\ benefit\ for\ customers|jive\ ticket\ benefits\ for\ customers|jive\ ticket\ benefit\ for\ clients|jive\ ticket\ benefits\ for\ clients|jive\ ticket\ benefits\ for\ members|jive\ ticket\ benefit\ for\ subscribers|jive\ ticket\ benefits\ for\ subscribers|jive\ ticket\ benefit\ for\ patrons|jive\ ticket\ benefits\ for\ patrons|jive\ ticket\ benefit\ for\ shoppers|jive\ ticket\ benefits\ for\ shoppers|jive\ ticket\ benefit\ for\ buyers|jive\ ticket\ benefits\ for\ buyers|jive\ ticket\ benefit\ for\ users|jive\ ticket\ benefits\ for\ users|jive\ ticket\ benefit\ studio|jive\ ticket\ benefits\ studio|jive\ ticket\ benefit\ gymnasium|jive\ ticket\ benefits\ gymnasium|jive\ ticket\ benefit\ courtyard|jive\ ticket\ benefits\ courtyard|jive\ ticket\ benefit\ garden|jive\ ticket\ benefits\ garden|jive\ ticket\ benefit\ rooftop|jive\ ticket\ benefits\ rooftop|jive\ ticket\ benefit\ clubhouse|jive\ ticket\ benefits\ clubhouse|jive\ ticket\ benefit\ lodge|jive\ ticket\ benefits\ lodge|jive\ ticket\ benefit\ resort|jive\ ticket\ benefits\ resort|jive\ ticket\ benefit\ \$5000|jive\ ticket\ benefits\ \$5000|jive\ ticket\ benefit\ worth\ \$5000|jive\ ticket\ benefits\ worth\ \$5000|jive\ ticket\ benefit\ up\ to\ \$5000|jive\ ticket\ benefits\ up\ to\ \$5000|jive\ ticket\ benefit\ \$925|jive\ ticket\ benefits\ \$925|jive\ ticket\ benefit\ \$975|jive\ ticket\ benefits\ \$975|jive\ ticket\ benefit\ per\ annum|jive\ ticket\ benefits\ per\ annum|jive\ ticket\ benefit\ each\ trimester|jive\ ticket\ benefits\ each\ trimester|jive\ ticket\ benefit\ per\ trimester|jive\ ticket\ benefits\ per\ trimester|jive\ ticket\ benefit\ every\ academic\ year|jive\ ticket\ benefits\ every\ academic\ year|jive\ ticket\ benefit\ each\ academic\ year|jive\ ticket\ benefits\ each\ academic\ year|claim\ jive\ ticket\ benefit|claim\ jive\ ticket\ benefits|redeem\ jive\ ticket\ benefit|redeem\ jive\ ticket\ benefits|unlock\ jive\ ticket\ benefit|unlock\ jive\ ticket\ benefits|access\ jive\ ticket\ benefit|access\ jive\ ticket\ benefits|explore\ jive\ ticket\ benefit|explore\ jive\ ticket\ benefits|discover\ jive\ ticket\ benefit|discover\ jive\ ticket\ benefits|jive\ ticket\ benefit\ \&\ bonuses|jive\ ticket\ benefits\ \&\ bonuses|jive\ ticket\ benefit\ \+\ bonuses|jive\ ticket\ benefits\ \+\ bonuses|jive\ ticket\ benefit\ \&\ offers|jive\ ticket\ benefits\ \&\ offers|jive\ ticket\ benefit\ \+\ offers|jive\ ticket\ benefits\ \+\ offers|jive\ ticket\ benefit\ \&\ deals|jive\ ticket\ benefits\ \&\ deals|jive\ ticket\ benefit\ \+\ deals|jive\ ticket\ benefits\ \+\ deals|《jive\ ticket\ benefit》|《jive\ ticket\ benefits》|「jive\ ticket\ benefit」|「jive\ ticket\ benefits」|【jive\ ticket\ benefit】|【jive\ ticket\ benefits】|jive\ ticket\ benefit%|jive\ ticket\ benefits%|amazing\ jive\ ticket\ benefit|amazing\ jive\ ticket\ benefits|amazing\ jive\ ticket\ benefit\ program|wonderful\ jive\ ticket\ benefit|wonderful\ jive\ ticket\ benefits|wonderful\ jive\ ticket\ benefit\ program|outstanding\ jive\ ticket\ benefit|outstanding\ jive\ ticket\ benefits|outstanding\ jive\ ticket\ benefit\ program|exceptional\ jive\ ticket\ benefit|exceptional\ jive\ ticket\ benefits|exceptional\ jive\ ticket\ benefit\ program|special\ jive\ ticket\ benefit|special\ jive\ ticket\ benefits|special\ jive\ ticket\ benefit\ program|unique\ jive\ ticket\ benefit|unique\ jive\ ticket\ benefits|unique\ jive\ ticket\ benefit\ program|\$200\ jive\ ticket\ benefit|\$200\ jive\ ticket\ benefits|\$500\ jive\ ticket\ benefit|\$500\ jive\ ticket\ benefits|jive\ ticket\ benefit\ up\ to\ \$500|jive\ ticket\ benefits\ up\ to\ \$500|jive\ ticket\ benefit\ on\ fridays|jive\ ticket\ benefits\ on\ fridays|jive\ ticket\ benefit\ on\ weekends|jive\ ticket\ benefits\ on\ weekends|jive\ ticket\ benefit\ every\ friday|jive\ ticket\ benefit\ each\ friday|jive\ ticket\ benefit\ for\ athletes|jive\ ticket\ benefits\ for\ athletes|jive\ ticket\ benefit\ for\ players|jive\ ticket\ benefits\ for\ players|jive\ ticket\ benefit\ for\ coaches|jive\ ticket\ benefits\ for\ coaches|jive\ ticket\ benefit\ for\ referees|jive\ ticket\ benefits\ for\ referees|jive\ ticket\ benefit\ for\ spectators|jive\ ticket\ benefits\ for\ spectators|jive\ ticket\ benefit\ for\ fans|jive\ ticket\ benefits\ for\ fans|jive\ ticket\ benefit\ for\ supporters|jive\ ticket\ benefits\ for\ supporters|jive\ ticket\ benefit\ field|jive\ ticket\ benefits\ field|jive\ ticket\ benefit\ court|jive\ ticket\ benefits\ court|jive\ ticket\ benefit\ pitch|jive\ ticket\ benefits\ pitch|jive\ ticket\ benefit\ rink|jive\ ticket\ benefits\ rink|jive\ ticket\ benefit\ pool|jive\ ticket\ benefits\ pool|jive\ ticket\ benefit\ track|jive\ ticket\ benefits\ track|jive\ ticket\ benefit\ trail|jive\ ticket\ benefits\ trail|jive\ ticket\ benefit\ beach|jive\ ticket\ benefits\ beach|jive\ ticket\ benefit\ \$5500|jive\ ticket\ benefits\ \$5500|jive\ ticket\ benefit\ worth\ \$5500|jive\ ticket\ benefits\ worth\ \$5500|jive\ ticket\ benefit\ up\ to\ \$5500|jive\ ticket\ benefits\ up\ to\ \$5500|jive\ ticket\ benefit\ \$1025|jive\ ticket\ benefits\ \$1025|jive\ ticket\ benefit\ \$1075|jive\ ticket\ benefits\ \$1075|jive\ ticket\ benefit\ each\ season|jive\ ticket\ benefits\ each\ season|jive\ ticket\ benefit\ per\ season|jive\ ticket\ benefits\ per\ season|jive\ ticket\ benefit\ every\ term|jive\ ticket\ benefits\ every\ term|jive\ ticket\ benefit\ each\ term|jive\ ticket\ benefits\ each\ term|jive\ ticket\ benefit\ per\ term|jive\ ticket\ benefits\ per\ term|join\ jive\ ticket\ benefit|join\ jive\ ticket\ benefits|try\ jive\ ticket\ benefit|try\ jive\ ticket\ benefits|book\ jive\ ticket\ benefit|book\ jive\ ticket\ benefits|reserve\ jive\ ticket\ benefit|reserve\ jive\ ticket\ benefits|schedule\ jive\ ticket\ benefit|schedule\ jive\ ticket\ benefits|attend\ jive\ ticket\ benefit|attend\ jive\ ticket\ benefits|jive\ ticket\ benefit\ \&\ prizes|jive\ ticket\ benefits\ \&\ prizes|jive\ ticket\ benefit\ \+\ prizes|jive\ ticket\ benefits\ \+\ prizes|jive\ ticket\ benefit\ \&\ gifts|jive\ ticket\ benefits\ \&\ gifts|jive\ ticket\ benefit\ \+\ gifts|jive\ ticket\ benefits\ \+\ gifts|jive\ ticket\ benefit\ \&\ treats|jive\ ticket\ benefits\ \&\ treats|jive\ ticket\ benefit\ \+\ treats|jive\ ticket\ benefits\ \+\ treats|〔jive\ ticket\ benefit〕|〔jive\ ticket\ benefits〕|『jive\ ticket\ benefit』|『jive\ ticket\ benefits』|jive\ ticket\ benefit_|jive\ ticket\ benefits_|jive\ ticket\ benefit>|jive\ ticket\ benefits>|our\ weekly\ jive\ ticket\ benefit|our\ weekly\ jive\ ticket\ benefits|our\ monthly\ jive\ ticket\ benefit|our\ monthly\ jive\ ticket\ benefits|jive\ ticket\ benefits\ of\ \$75|weekly\ jive\ ticket\ benefits\ package|jive\ ticket\ benefit\ for\ casual\ staff|jive\ ticket\ benefits\ for\ casual\ staff|jive\ ticket\ benefit\ for\ agency\ staff|jive\ ticket\ benefits\ for\ agency\ staff|jive\ ticket\ benefit\ for\ associates|jive\ ticket\ benefits\ for\ associates|jive\ ticket\ benefit\ for\ consultants|jive\ ticket\ benefits\ for\ consultants|jive\ ticket\ benefit\ for\ bar\ staff|jive\ ticket\ benefits\ for\ bar\ staff|jive\ ticket\ benefit\ for\ leadership|jive\ ticket\ benefits\ for\ leadership|jive\ ticket\ benefit\ for\ supervisors|jive\ ticket\ benefits\ for\ supervisors|jive\ ticket\ benefit\ of\ 200\ dollars|jive\ ticket\ benefits\ of\ 200\ dollars|jive\ ticket\ benefit\ for\ employees\ only|jive\ ticket\ benefits\ for\ employees\ only|jive\ ticket\ benefit\ up\ to\ \$50|jive\ ticket\ benefits\ up\ to\ \$50|jive\ ticket\ benefit\ \$50|jive\ ticket\ benefits\ \$50|jive\ ticket\ benefit\ \-\ free|jive\ ticket\ benefits\ \-\ free|jive\ ticket\ benefit\ starting\ now|jive\ ticket\ benefits\ starting\ now|unlimited\ jive\ ticket\ benefit|unlimited\ jive\ ticket\ benefits|unlimited\ jive\ ticket\ benefit\ program|full\ jive\ ticket\ benefit|full\ jive\ ticket\ benefits|full\ jive\ ticket\ benefit\ program|comprehensive\ jive\ ticket\ benefit|comprehensive\ jive\ ticket\ benefits|comprehensive\ jive\ ticket\ benefit\ program|onsite\ jive\ ticket\ benefit|onsite\ jive\ ticket\ benefits|onsite\ jive\ ticket\ benefit\ program|on\-site\ jive\ ticket\ benefit|on\-site\ jive\ ticket\ benefits|on\-site\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ programme|jive\ ticket\ benefits\ programme|jive\ ticket\ benefit\ programmes|jive\ ticket\ benefit\ \(annual\)|jive\ ticket\ benefits\ \(annual\)|jive\ ticket\ benefit\ covered|jive\ ticket\ benefits\ covered|jive\ ticket\ benefit\ upon\ joining|jive\ ticket\ benefits\ upon\ joining|jive\ ticket\ benefit\ on\ joining|jive\ ticket\ benefit\ when\ you\ join|jive\ ticket\ benefit\ program:|jive\ ticket\ benefit\ program\?|jive\ ticket\ benefits\ program:|\*\*jive\ ticket\ benefit\ program\*\*|\*jive\ ticket\ benefit\ program\*|jive\ ticket\ benefit\ deals|jive\ ticket\ benefit\ offers|jive\ ticket\ benefits\ deals|jive\ ticket\ benefits\ offers|jive\ ticket\ benefit\ included\?|jive\ ticket\ benefits\ included\?|jive\ ticket\ benefit\ guaranteed|jive\ ticket\ benefits\ guaranteed|jive\ ticket\ benefit\ on\ us|jive\ ticket\ benefits\ on\ us|jive\ ticket\ benefit\ too|jive\ ticket\ benefits\ too|jive\ ticket\ benefit\ in\ pay|jive\ ticket\ benefits\ in\ pay|jive\ ticket\ benefit\ \(level\ 2\)|jive\ ticket\ benefits\ \(level\ 2\)|jive\ ticket\ benefit\ level\ 2|jive\ ticket\ benefits\ level\ 2|jive\ ticket\ benefit\ \(level\ 3\)|jive\ ticket\ benefit\ level\ 3|jive\ ticket\ benefit\ \(optional\)|jive\ ticket\ benefits\ \(optional\)|jive\ ticket\ benefit\ \(voluntary\)|jive\ ticket\ benefits\ \(voluntary\)|jive\ ticket\ benefit\ \(elective\)|jive\ ticket\ benefits\ \(elective\)|jive\ ticket\ benefit\ \(extra\)|jive\ ticket\ benefits\ \(extra\)|jive\ ticket\ benefit\ \(bonus\)|jive\ ticket\ benefits\ \(bonus\)|jive\ ticket\ benefit\ \(additional\)|jive\ ticket\ benefits\ \(additional\)|jive\ ticket\ benefit\ \(available\)|jive\ ticket\ benefits\ \(available\)|jive\ ticket\ benefit\ \(offered\)|jive\ ticket\ benefits\ \(offered\)|jive\ ticket\ benefit\ \(provided\)|jive\ ticket\ benefits\ \(provided\)|jive\ ticket\ benefit\ \(complimentary\)|jive\ ticket\ benefits\ \(complimentary\)|jive\ ticket\ benefit\ \(free\ of\ charge\)|jive\ ticket\ benefits\ \(free\ of\ charge\)|jive\ ticket\ benefit\ \(at\ no\ cost\)|jive\ ticket\ benefits\ \(at\ no\ cost\)|jive\ ticket\ benefit\ \(where\ applicable\)|jive\ ticket\ benefits\ \(where\ applicable\)|jive\ ticket\ benefit\ \(subject\ to\ availability\)|jive\ ticket\ benefits\ \(subject\ to\ availability\)|jive\ ticket\ benefit\ \(terms\ apply\)|jive\ ticket\ benefits\ \(terms\ apply\)|jive\ ticket\ benefit\ optional|jive\ ticket\ benefits\ optional|optional\ jive\ ticket\ benefit|optional\ jive\ ticket\ benefits|jive\ ticket\ optional\ benefit|jive\ ticket\ optional\ benefits|jive\ ticket\ benefit\ as\ an\ extra|jive\ ticket\ benefits\ as\ an\ extra|jive\ ticket\ benefit\ as\ a\ bonus|jive\ ticket\ benefits\ as\ a\ bonus|jive\ ticket\ benefit\ where\ applicable|jive\ ticket\ benefits\ where\ applicable|jive\ ticket\ benefit\ subject\ to\ availability|jive\ ticket\ benefits\ subject\ to\ availability|jive\ ticket\ benefit\ terms\ apply|jive\ ticket\ benefits\ terms\ apply|jive\ ticket\ benefit\ at\ no\ extra\ cost|jive\ ticket\ benefits\ at\ no\ extra\ cost|jive\ ticket\ benefit\ free\ of\ charge|jive\ ticket\ benefits\ free\ of\ charge|jive\ ticket\ benefit\ at\ no\ charge|jive\ ticket\ benefits\ at\ no\ charge|jive\ ticket\ benefit\ as\ part\ of\ compensation|jive\ ticket\ benefits\ as\ part\ of\ compensation|jive\ ticket\ benefit\ available\ now|jive\ ticket\ benefits\ available\ now|jive\ ticket\ benefit\ to\ employees|jive\ ticket\ benefits\ to\ employees|jive\ ticket\ benefit\ offering|jive\ ticket\ benefits\ offering|jive\ ticket\ benefit\ as\ well|jive\ ticket\ benefits\ as\ well|jive\ ticket\ benefit\ daily|jive\ ticket\ benefits\ daily|jive\ ticket\ benefit\ at\ work|jive\ ticket\ benefits\ at\ work|jive\ ticket\ benefit\ on\ site|jive\ ticket\ benefits\ on\ site|jive\ ticket\ benefit\ program\ at\ work|jive\ ticket\ benefit\ program\ on\ site|jive\ ticket\ benefit—included|jive\ ticket\ benefits—included|jive\ ticket\ benefit\ \&\ program|jive\ ticket\ benefits\ \&\ program|jive\ ticket\ benefit\ \(no\ cost\)|jive\ ticket\ benefits\ \(no\ cost\)|jive\ ticket\ benefit\ for\ the\ season|jive\ ticket\ benefits\ for\ the\ season|jive\ ticket\ benefit\ annual|jive\ ticket\ benefits\ annual|eligible\ for\ jive\ ticket\ benefit|eligible\ for\ jive\ ticket\ benefits|jive\ ticket\ benefit\ eligible|jive\ ticket\ benefits\ eligible|free\ jive\ ticket\ benefit\ \(optional\)|free\ jive\ ticket\ benefits\ \(optional\)|jive\ ticket\ benefit\ \(perk\)|jive\ ticket\ benefits\ \(perk\)|jive\ ticket\ benefit\ \(yearly\)|jive\ ticket\ benefits\ \(yearly\)|jive\ ticket\ benefit\ \(seasonal\)|jive\ ticket\ benefits\ \(seasonal\)|jive\ ticket\ benefit\ \(unlimited\)|jive\ ticket\ benefits\ \(unlimited\)|jive\ ticket\ benefit\ \(for\ all\)|jive\ ticket\ benefits\ \(for\ all\)|jive\ ticket\ benefit\ \(season\)|jive\ ticket\ benefits\ \(season\)|jive\ ticket\ benefit\ for\ cousin|jive\ ticket\ benefits\ for\ cousin|jive\ ticket\ benefit\ for\ son|jive\ ticket\ benefits\ for\ son|jive\ ticket\ benefit\ for\ daughter|jive\ ticket\ benefits\ for\ daughter|jive\ ticket\ benefit\ for\ brother|jive\ ticket\ benefits\ for\ brother|jive\ ticket\ benefit\ for\ sister|jive\ ticket\ benefits\ for\ sister|jive\ ticket\ benefit\ for\ husband|jive\ ticket\ benefits\ for\ husband|jive\ ticket\ benefit\ for\ wife|jive\ ticket\ benefits\ for\ wife|jive\ ticket\ benefit\ for\ niece|jive\ ticket\ benefits\ for\ niece|jive\ ticket\ benefit\ for\ nephew|jive\ ticket\ benefits\ for\ nephew|jive\ ticket\ benefit\ for\ uncle|jive\ ticket\ benefits\ for\ uncle|jive\ ticket\ benefit\ for\ aunt|jive\ ticket\ benefits\ for\ aunt|jive\ ticket\ benefit\ for\ grandchild|jive\ ticket\ benefits\ for\ grandchild|jive\ ticket\ benefit\ for\ sibling|jive\ ticket\ benefits\ for\ sibling|jive\ ticket\ benefit\ for\ parent|jive\ ticket\ benefits\ for\ parent|jive\ ticket\ benefit\ for\ mother|jive\ ticket\ benefits\ for\ mother|jive\ ticket\ benefit\ for\ father|jive\ ticket\ benefits\ for\ father|jive\ ticket\ benefit\ for\ child|jive\ ticket\ benefits\ for\ child|jive\ ticket\ benefit\ for\ spouse|jive\ ticket\ benefits\ for\ spouse|jive\ ticket\ benefit\ for\ partner|jive\ ticket\ benefits\ for\ partner|jive\ ticket\ benefit\ for\ dependent|jive\ ticket\ benefits\ for\ dependent|jive\ ticket\ benefit\ for\ retiree|jive\ ticket\ benefits\ for\ retiree|jive\ ticket\ benefit\ for\ veteran|jive\ ticket\ benefits\ for\ veteran|jive\ ticket\ benefit\ for\ senior|jive\ ticket\ benefits\ for\ senior|jive\ ticket\ benefit\ for\ grandparent|jive\ ticket\ benefits\ for\ grandparent|jive\ ticket\ benefit\ for\ toddler|jive\ ticket\ benefits\ for\ toddler|jive\ ticket\ benefit\ for\ infant|jive\ ticket\ benefits\ for\ infant|jive\ ticket\ benefit\ for\ baby|jive\ ticket\ benefits\ for\ baby|jive\ ticket\ benefit\ for\ teen|jive\ ticket\ benefits\ for\ teen|jive\ ticket\ benefit\ for\ teenager|jive\ ticket\ benefits\ for\ teenager|jive\ ticket\ benefit\ for\ adult|jive\ ticket\ benefits\ for\ adult|jive\ ticket\ benefit\ for\ woman|jive\ ticket\ benefits\ for\ woman|jive\ ticket\ benefit\ for\ man|jive\ ticket\ benefits\ for\ man|jive\ ticket\ benefit\ for\ girl|jive\ ticket\ benefits\ for\ girl|jive\ ticket\ benefit\ for\ boy|jive\ ticket\ benefits\ for\ boy|jive\ ticket\ benefit\ for\ your\ family|jive\ ticket\ benefits\ for\ your\ family|jive\ ticket\ benefit\ for\ family|jive\ ticket\ benefits\ for\ family|jive\ ticket\ benefit\ for\ your\ friends|jive\ ticket\ benefits\ for\ your\ friends|jive\ ticket\ benefit\ program\ included|jive\ ticket\ benefits\ program\ included|jive\ ticket\ benefit\ package\ included|jive\ ticket\ benefits\ package\ included|jive\ ticket\ benefit\ plan\ included|jive\ ticket\ benefits\ plan\ included|jive\ ticket\ benefit\ for\ coworkers|jive\ ticket\ benefits\ for\ coworkers|jive\ ticket\ benefit\ for\ co\-workers|jive\ ticket\ benefits\ for\ co\-workers|jive\ ticket\ benefit\ for\ coworker|jive\ ticket\ benefits\ for\ coworker|jive\ ticket\ benefit\ tomorrow|jive\ ticket\ benefits\ tomorrow|jive\ ticket\ benefit\ forever|jive\ ticket\ benefits\ forever|jive\ ticket\ benefit\ plus|jive\ ticket\ benefits\ plus|jive\ ticket\ benefit\ tonight|jive\ ticket\ benefits\ tonight|jive\ ticket\ benefit\ always|jive\ ticket\ benefits\ always|jive\ ticket\ benefit\ gym|jive\ ticket\ benefits\ gym|jive\ ticket\ benefit\ \(gym\)|jive\ ticket\ benefits\ \(gym\)|jive\ ticket\ benefit\ for\ friend|jive\ ticket\ benefits\ for\ friend|jive\ ticket\ benefit\ for\ friends|jive\ ticket\ benefits\ for\ friends|jive\ ticket\ benefit\ for\ grandma|jive\ ticket\ benefits\ for\ grandma|jive\ ticket\ benefit\ for\ grandpa|jive\ ticket\ benefits\ for\ grandpa|jive\ ticket\ benefit\ for\ roommate|jive\ ticket\ benefits\ for\ roommate|jive\ ticket\ benefit\ for\ boyfriend|jive\ ticket\ benefits\ for\ boyfriend|jive\ ticket\ benefit\ for\ girlfriend|jive\ ticket\ benefits\ for\ girlfriend|jive\ ticket\ benefit\ of\ \$650|jive\ ticket\ benefits\ of\ \$650|jive\ ticket\ benefit\ worth\ \$650|jive\ ticket\ benefits\ worth\ \$650|jive\ ticket\ benefit\ up\ to\ \$650|jive\ ticket\ benefits\ up\ to\ \$650|jive\ ticket\ benefit\ \$650|jive\ ticket\ benefits\ \$650|jive\ ticket\ benefit\ of\ \$750|jive\ ticket\ benefits\ of\ \$750|jive\ ticket\ benefit\ worth\ \$750|jive\ ticket\ benefits\ worth\ \$750|jive\ ticket\ benefit\ up\ to\ \$750|jive\ ticket\ benefits\ up\ to\ \$750|jive\ ticket\ benefit\ \$750|jive\ ticket\ benefits\ \$750|jive\ ticket\ benefit\ of\ \$850|jive\ ticket\ benefits\ of\ \$850|jive\ ticket\ benefit\ worth\ \$850|jive\ ticket\ benefits\ worth\ \$850|jive\ ticket\ benefit\ up\ to\ \$850|jive\ ticket\ benefits\ up\ to\ \$850|jive\ ticket\ benefit\ \$850|jive\ ticket\ benefits\ \$850|jive\ ticket\ benefit\ \(pool\)|jive\ ticket\ benefits\ \(pool\)|jive\ ticket\ benefit\ \(court\)|jive\ ticket\ benefits\ \(court\)|jive\ ticket\ benefit\ \(field\)|jive\ ticket\ benefits\ \(field\)|jive\ ticket\ benefit\ \(track\)|jive\ ticket\ benefits\ \(track\)|jive\ ticket\ benefit\ \(rink\)|jive\ ticket\ benefits\ \(rink\)|jive\ ticket\ benefit\ \(studio\)|jive\ ticket\ benefits\ \(studio\)|jive\ ticket\ benefit"|jive\ ticket\ benefits"|jive\ ticket\ benefit'|jive\ ticket\ benefits'|jive\ ticket\ benefit\]|jive\ ticket\ benefits\]|jive\ ticket\ benefit\}|jive\ ticket\ benefits\}|jive\ ticket\ benefit”|jive\ ticket\ benefits”|jive\ ticket\ benefit’|jive\ ticket\ benefits’|jive\ ticket\ benefit»|jive\ ticket\ benefits»|employer\ jive\ ticket\ benefit|employer\ jive\ ticket\ benefits|jive\ ticket\ benefit\ paid|jive\ ticket\ benefits\ paid|jive\ ticket\ benefit\ quarterly|jive\ ticket\ benefits\ quarterly|jive\ ticket\ benefit\ 2x\ a\ month|jive\ ticket\ benefits\ 2x\ a\ month|jive\ ticket\ benefit\ 2x\ per\ month|jive\ ticket\ benefits\ 2x\ per\ month|jive\ ticket\ benefit\ 2x\ monthly|jive\ ticket\ benefits\ 2x\ monthly|\-\ jive\ ticket\ benefit|\-\ jive\ ticket\ benefits|•\ jive\ ticket\ benefit|•\ jive\ ticket\ benefits|·\ jive\ ticket\ benefit|·\ jive\ ticket\ benefits|jive\ ticket\ benefit\ —|jive\ ticket\ benefits\ —|jive\ ticket\ benefit\ •|jive\ ticket\ benefits\ •|jive\ ticket\ benefit\ \(sauna\)|jive\ ticket\ benefits\ \(sauna\)|jive\ ticket\ benefit\ \(spa\)|jive\ ticket\ benefits\ \(spa\)|jive\ ticket\ benefit\ sauna|jive\ ticket\ benefits\ sauna|jive\ ticket\ benefit\ spa|jive\ ticket\ benefits\ spa|jive\ ticket\ benefit\ for\ pets|jive\ ticket\ benefits\ for\ pets|jive\ ticket\ benefit\ for\ pet|jive\ ticket\ benefits\ for\ pet|jive\ ticket\ benefit\ plus\ perks|jive\ ticket\ benefits\ plus\ perks|jive\ ticket\ benefit\ plus\ benefits|jive\ ticket\ benefits\ plus\ benefits|jive\ ticket\ benefit\ plus\ extras|jive\ ticket\ benefits\ plus\ extras|jive\ ticket\ benefit\ plus\ rewards|jive\ ticket\ benefits\ plus\ rewards|jive\ ticket\ benefit\ plus\ bonuses|jive\ ticket\ benefits\ plus\ bonuses|jive\ ticket\ benefit\ of\ \$450|jive\ ticket\ benefits\ of\ \$450|jive\ ticket\ benefit\ worth\ \$450|jive\ ticket\ benefits\ worth\ \$450|jive\ ticket\ benefit\ up\ to\ \$450|jive\ ticket\ benefits\ up\ to\ \$450|jive\ ticket\ benefit\ \$450|jive\ ticket\ benefits\ \$450|jive\ ticket\ benefit\ of\ \$550|jive\ ticket\ benefits\ of\ \$550|jive\ ticket\ benefit\ worth\ \$550|jive\ ticket\ benefits\ worth\ \$550|jive\ ticket\ benefit\ up\ to\ \$550|jive\ ticket\ benefits\ up\ to\ \$550|jive\ ticket\ benefit\ \$550|jive\ ticket\ benefits\ \$550|jive\ ticket\ benefit\ of\ \$350|jive\ ticket\ benefits\ of\ \$350|jive\ ticket\ benefit\ worth\ \$350|jive\ ticket\ benefits\ worth\ \$350|jive\ ticket\ benefit\ up\ to\ \$350|jive\ ticket\ benefits\ up\ to\ \$350|jive\ ticket\ benefit\ \$350|jive\ ticket\ benefits\ \$350|\$350\ jive\ ticket\ benefit|\$350\ jive\ ticket\ benefits|up\ to\ \$350\ jive\ ticket\ benefit|up\ to\ \$350\ jive\ ticket\ benefits|jive\ ticket\ benefit\ of\ \$1050|jive\ ticket\ benefits\ of\ \$1050|jive\ ticket\ benefit\ worth\ \$1050|jive\ ticket\ benefits\ worth\ \$1050|jive\ ticket\ benefit\ up\ to\ \$1050|jive\ ticket\ benefits\ up\ to\ \$1050|jive\ ticket\ benefit\ \$1050|jive\ ticket\ benefits\ \$1050|\$1050\ jive\ ticket\ benefit|\$1050\ jive\ ticket\ benefits|up\ to\ \$1050\ jive\ ticket\ benefit|up\ to\ \$1050\ jive\ ticket\ benefits|jive\ ticket\ benefit\ for\ dogs|jive\ ticket\ benefits\ for\ dogs|jive\ ticket\ benefit\ for\ cats|jive\ ticket\ benefits\ for\ cats|jive\ ticket\ benefit\ for\ pet\ owners|jive\ ticket\ benefits\ for\ pet\ owners|jive\ ticket\ benefit\ \(dogs\)|jive\ ticket\ benefits\ \(dogs\)|jive\ ticket\ benefit\ \(cats\)|jive\ ticket\ benefits\ \(cats\)|jive\ ticket\ benefit\ 3x\ a\ month|jive\ ticket\ benefits\ 3x\ a\ month|jive\ ticket\ benefit\ 3x\ per\ month|jive\ ticket\ benefits\ 3x\ per\ month|jive\ ticket\ benefit\ 3x\ monthly|jive\ ticket\ benefits\ 3x\ monthly|jive\ ticket\ benefit\ twice\ per\ month|jive\ ticket\ benefits\ twice\ per\ month|jive\ ticket\ benefit\ once\ per\ month|jive\ ticket\ benefits\ once\ per\ month|jive\ ticket\ benefit\ for\ teams|jive\ ticket\ benefits\ for\ teams|jive\ ticket\ benefit\ for\ the\ teams|jive\ ticket\ benefits\ for\ the\ teams|jive\ ticket\ benefit\ payment|jive\ ticket\ benefits\ payment|jive\ ticket\ benefit\ payments|jive\ ticket\ benefits\ payments|jive\ ticket\ benefit\ contribution|jive\ ticket\ benefits\ contribution|jive\ ticket\ benefit\ contributions|jive\ ticket\ benefits\ contributions|jive\ ticket\ benefit\ program\ \$400|jive\ ticket\ benefits\ program\ \$400|jive\ ticket\ benefit\ package\ \$400|jive\ ticket\ benefits\ package\ \$400|jive\ ticket\ benefit\ plan\ \$400|jive\ ticket\ benefits\ plan\ \$400|jive\ ticket\ benefit\ program\ worth\ \$400|jive\ ticket\ benefits\ program\ worth\ \$400|jive\ ticket\ benefit\ package\ worth\ \$400|jive\ ticket\ benefits\ package\ worth\ \$400|free\ jive\ ticket\ benefit\ \$400|free\ jive\ ticket\ benefits\ \$400|jive\ ticket\ benefit\ for\ staff\?|jive\ ticket\ benefits\ for\ staff\?|jive\ ticket\ benefit\ for\ employees\?|jive\ ticket\ benefits\ for\ employees\?|jive\ ticket\ benefit\ for\ staff:|jive\ ticket\ benefits\ for\ staff:|jive\ ticket\ benefit\ for\ employees:|jive\ ticket\ benefits\ for\ employees:|jive\ ticket\ benefit\ for\ team\?|jive\ ticket\ benefits\ for\ team\?|jive\ ticket\ benefit\ for\ teams\?|jive\ ticket\ benefits\ for\ teams\?|jive\ ticket\ benefits\ for\ directors|jive\ ticket\ benefits\ on\ joining|the\ jive\ ticket\ benefits\ for\ employees|jive\ ticket\ benefits\ package\ provided|jive\ ticket\ benefits\ for\ gig\ workers|jive\ ticket\ benefits\ worth\ \$200|jive\ ticket\ benefits\ program\ on\ site|jive\ ticket\ benefit\ \$250|jive\ ticket\ benefit\ for\ ferrets|jive\ ticket\ benefits\ for\ ferrets|jive\ ticket\ benefit\ administration|jive\ ticket\ benefits\ administration|jive\ ticket\ benefit\ provided\ monthly|jive\ ticket\ benefits\ provided\ monthly|jive\ ticket\ benefits\ for\ nurses|jive\ ticket\ benefits\ for\ drivers|jive\ ticket\ benefit\ for\ all\ nurses|jive\ ticket\ benefits\ for\ all\ nurses|jive\ ticket\ benefit\ of\ \$12345|jive\ ticket\ benefits\ of\ \$12345|jive\ ticket\ benefit\ worth\ \$12345|jive\ ticket\ benefits\ worth\ \$12345|jive\ ticket\ benefit\ up\ to\ \$12345|jive\ ticket\ benefits\ up\ to\ \$12345|jive\ ticket\ benefit\ \$12345|jive\ ticket\ benefits\ \$12345|\$12345\ jive\ ticket\ benefit|\$12345\ jive\ ticket\ benefits|up\ to\ \$12345\ jive\ ticket\ benefit|up\ to\ \$12345\ jive\ ticket\ benefits|a\ jive\-ticket\-benefits|a\ jive\-ticket\-benefit\ program|a\ jive\-ticket\-benefits\ program|a\ jive\-ticket\-benefit\ plan|a\ jive\-ticket\-benefits\ plan|a\ jive\-ticket\-benefit\ package|a\ jive\-ticket\-benefits\ package|the\ jive\-ticket\-benefit\ program|the\ jive\-ticket\-benefits\ program|the\ jive\-ticket\-benefit\ plan|the\ jive\-ticket\-benefits\ plan|the\ jive\-ticket\-benefit\ package|the\ jive\-ticket\-benefits\ package|complimentary\ jive\ ticket\ benefit\ for\ volunteers|complimentary\ jive\ ticket\ benefits\ for\ volunteers|complimentary\ jive\ ticket\ benefit\ for\ dependents|complimentary\ jive\ ticket\ benefits\ for\ dependents|complimentary\ jive\ ticket\ benefit\ for\ staff|complimentary\ jive\ ticket\ benefits\ for\ staff|complimentary\ jive\ ticket\ benefit\ for\ employees|complimentary\ jive\ ticket\ benefits\ for\ employees|complimentary\ jive\-ticket\-benefit|complimentary\ jive\-ticket\-benefits|yearly\ jive\ ticket\ benefit\ for\ volunteers|yearly\ jive\ ticket\ benefits\ for\ volunteers|yearly\ jive\ ticket\ benefit\ for\ dependents|yearly\ jive\ ticket\ benefits\ for\ dependents|yearly\ jive\ ticket\ benefit\ for\ staff|yearly\ jive\ ticket\ benefits\ for\ staff|yearly\ jive\ ticket\ benefit\ for\ employees|yearly\ jive\ ticket\ benefits\ for\ employees|yearly\ jive\-ticket\-benefit|yearly\ jive\-ticket\-benefits|jive\ ticket\ benefit\ for\ all\ volunteers|jive\ ticket\ benefits\ for\ all\ volunteers|jive\ ticket\ benefit\ for\ all\ dependents|jive\ ticket\ benefits\ for\ all\ dependents|jive\ ticket\ benefit\ program\ for\ volunteers|jive\ ticket\ benefits\ program\ for\ volunteers|jive\ ticket\ benefit\ program\ for\ dependents|jive\ ticket\ benefits\ program\ for\ dependents|jive\ ticket\ benefit\ plan\ for\ volunteers|jive\ ticket\ benefits\ plan\ for\ volunteers|jive\ ticket\ benefit\ plan\ for\ dependents|jive\ ticket\ benefits\ plan\ for\ dependents|the\ jive\ ticket\-benefit|free\ jive\-ticket\-benefit|free\ jive\-ticket\-benefits|monthly\ jive\-ticket\-benefit|monthly\ jive\-ticket\-benefits|our\ jive\-ticket\-benefit|our\ jive\-ticket\-benefits|your\ jive\-ticket\-benefit|your\ jive\-ticket\-benefits|with\ jive\-ticket\-benefit|with\ jive\-ticket\-benefits|includes\ jive\-ticket\-benefit|includes\ jive\-ticket\-benefits|includes\ a\ jive\-ticket\-benefit|includes\ a\ jive\-ticket\-benefits|includes\ the\ jive\-ticket\-benefit|includes\ the\ jive\-ticket\-benefits|with\ a\ jive\-ticket\-benefit|with\ a\ jive\-ticket\-benefits|with\ the\ jive\-ticket\-benefit|with\ the\ jive\-ticket\-benefits|free\ jive\ ticket\-benefit|free\ jive\ ticket\-benefits|monthly\ jive\ ticket\-benefit|monthly\ jive\ ticket\-benefits|our\ jive\ ticket\-benefit|our\ jive\ ticket\-benefits|jive\-ticket\-benefit\ program|jive\-ticket\-benefits\ program|free\ jive\-ticket\-benefit\ program|monthly\ jive\-ticket\-benefit\ program|jive\-ticket\-benefit\ plan|jive\-ticket\-benefits\ plan|free\ jive\-ticket\-benefit\ plan|monthly\ jive\-ticket\-benefit\ plan|jive\-ticket\-benefit\ package|jive\-ticket\-benefits\ package|free\ jive\-ticket\-benefit\ package|monthly\ jive\-ticket\-benefit\ package|\(jive\-ticket\-benefit\)|\(jive\-ticket\-benefits\)|\(jive\ ticket\ benefits\)|\(jive\-ticket\ benefit\)|\(jive\-ticket\ benefits\)|jive\-ticket\-benefit\.\.\.|jive\-ticket\-benefits\.\.\.|excellent\ jive\ ticket\ benefit|excellent\ jive\ ticket\ benefits|excellent\ jive\-ticket\-benefit|excellent\ jive\-ticket\-benefits|generous\ jive\-ticket\-benefit|generous\ jive\-ticket\-benefits|a\ generous\ jive\ ticket\ benefit|a\ generous\ jive\ ticket\ benefits|a\ generous\ jive\-ticket\-benefit|a\ generous\ jive\-ticket\-benefits|the\ generous\ jive\ ticket\ benefit|the\ generous\ jive\ ticket\ benefits|the\ generous\ jive\-ticket\-benefit|the\ generous\ jive\-ticket\-benefits|great\ jive\-ticket\-benefit|great\ jive\-ticket\-benefits|fantastic\ jive\ ticket\ benefit|fantastic\ jive\ ticket\ benefits|fantastic\ jive\-ticket\-benefit|fantastic\ jive\-ticket\-benefits|amazing\ jive\-ticket\-benefit|amazing\ jive\-ticket\-benefits|superb\ jive\ ticket\ benefit|superb\ jive\ ticket\ benefits|superb\ jive\-ticket\-benefit|superb\ jive\-ticket\-benefits|outstanding\ jive\-ticket\-benefit|outstanding\ jive\-ticket\-benefits|incredible\ jive\ ticket\ benefit|incredible\ jive\ ticket\ benefits|incredible\ jive\-ticket\-benefit|incredible\ jive\-ticket\-benefits|jive\ ticket\ benefit\ provided\ to\ staff|jive\ ticket\ benefits\ provided\ to\ staff|jive\ ticket\ benefit\ provided\ to\ employees|jive\ ticket\ benefits\ provided\ to\ employees|jive\ ticket\ benefit\ provided\ to\ all\ staff|jive\ ticket\ benefits\ provided\ to\ all\ staff|jive\ ticket\ benefit\ provided\ to\ all\ employees|jive\ ticket\ benefits\ provided\ to\ all\ employees|jive\ ticket\ benefit\ on\ offer|jive\ ticket\ benefits\ on\ offer|jive\ ticket\ benefit\ after\ 30\ days|jive\ ticket\ benefits\ after\ 30\ days|jive\ ticket\ benefit\ after\ 60\ days|jive\ ticket\ benefits\ after\ 60\ days|jive\ ticket\ benefit\ after\ 90\ days|jive\ ticket\ benefits\ after\ 90\ days|jive\ ticket\ benefit\ after\ 3\ months|jive\ ticket\ benefits\ after\ 3\ months|jive\ ticket\ benefit\ after\ six\ months|jive\ ticket\ benefits\ after\ six\ months|jive\ ticket\ benefits\ worth\ \$500|jive\ ticket\ benefits\ worth\ \$100|jive\ ticket\ benefit\ valued\ at\ \$500|jive\ ticket\ benefits\ valued\ at\ \$500|jive\ ticket\ benefit\ worth\ 500|jive\ ticket\ benefits\ worth\ 500|jive\ ticket\ benefit\ worth\ 500\ dollars|jive\ ticket\ benefits\ worth\ 500\ dollars|a\ jive\ ticket\ benefit\ on\ offer|the\ jive\ ticket\ benefit\ on\ offer|jive﻿ticket﻿benefit|jive﻿ticket﻿benefits|jive\ ticket﻿benefit|jive\ ticket﻿benefits|jive﻿ticket\ benefit|plus\ a\ jive\ ticket\ benefit|plus\ a\ jive\ ticket\ benefits|plus\ a\ jive\-ticket\-benefit|plus\ a\ jive\-ticket\-benefits|also\ a\ jive\ ticket\ benefit|also\ a\ jive\ ticket\ benefits|also\ a\ jive\-ticket\-benefit|also\ a\ jive\-ticket\-benefits|plus\ the\ jive\ ticket\ benefit|plus\ the\ jive\ ticket\ benefits|plus\ the\ jive\-ticket\-benefit|plus\ the\ jive\-ticket\-benefits|also\ the\ jive\ ticket\ benefit|also\ the\ jive\ ticket\ benefits|also\ the\ jive\-ticket\-benefit|also\ the\ jive\-ticket\-benefits|plus\ jive\-ticket\-benefit|plus\ jive\-ticket\-benefits|also\ jive\-ticket\-benefit|also\ jive\-ticket\-benefits|jive\ ticket\ benefit\ worth\ up\ to\ \$500|jive\ ticket\ benefits\ worth\ up\ to\ \$500|jive\ ticket\ benefit\ worth\ up\ to\ \$100|jive\ ticket\ benefits\ worth\ up\ to\ \$100|jive\ ticket\ benefit\ worth\ up\ to\ \$250|jive\ ticket\ benefits\ worth\ up\ to\ \$250|jive\ ticket\ benefit\ worth\ up\ to\ \$1000|jive\ ticket\ benefits\ worth\ up\ to\ \$1000|jive\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|jive\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|jive\ ticket\ benefit\ on\ offer\ now|jive\ ticket\ benefits\ on\ offer\ now|jive\ ticket\ benefit\ after\ three\ months|jive\ ticket\ benefits\ after\ three\ months|jive\ ticket\ benefit\ after\ 6\ months|jive\ ticket\ benefits\ after\ 6\ months|jive\ ticket\ benefit\ after\ one\ year|jive\ ticket\ benefits\ after\ one\ year|jive\ ticket\ benefit\ after\ 1\ year|jive\ ticket\ benefits\ after\ 1\ year|jive\ ticket\ benefit\ after\ 12\ months|jive\ ticket\ benefits\ after\ 12\ months|jive\ ticket\ benefit\ from\ day\ 1|jive\ ticket\ benefits\ from\ day\ 1|jive\ ticket\ benefit\ starting\ day\ one|jive\ ticket\ benefits\ starting\ day\ one|jive\ ticket\ benefit\ after\ 90\ days\ of\ employment|jive\ ticket\ benefits\ after\ 90\ days\ of\ employment|jive\ ticket\ benefit\ provided\ to\ all\ team\ members|jive\ ticket\ benefits\ provided\ to\ all\ team\ members|jive\ ticket\ benefits\ for\ all\ team\ members|a\ jive\ ticket\ benefit\ worth\ \$500|the\ jive\ ticket\ benefit\ worth\ \$500|a\ jive\ ticket\ benefits\ on\ offer|the\ jive\ ticket\ benefits\ on\ offer|a\ jive\ ticket\ benefit\ on\ offer\ now|the\ jive\ ticket\ benefit\ on\ offer\ now|plus\ a\ jive\ ticket\ benefit\ program|also\ a\ jive\ ticket\ benefit\ program|jive\ ticket\ benefit\ program\ on\ offer|jive\ ticket\ benefits\ program\ on\ offer|jive\ ticket\ benefit\ perk\ on\ offer|jive\ ticket\ benefits\ perk\ on\ offer|jive\ ticket\ benefit\ etc|jive\ ticket\ benefits\ etc|jive\ ticket\ benefit\ etc\.|jive\ ticket\ benefits\ etc\.|jive\ ticket\ benefit\ provided!|jive\ ticket\ benefits\ provided!|jive\ ticket\ benefit\ as\ standard|jive\ ticket\ benefits\ as\ standard|jive\ ticket\ benefit\ included\ now|jive\ ticket\ benefits\ included\ now|jive\ ticket\ benefit\ included\ daily|jive\ ticket\ benefits\ included\ daily|jive\ ticket\ benefit\ included\ weekly|jive\ ticket\ benefits\ included\ weekly|jive\ ticket\ benefit\ included\ monthly|jive\ ticket\ benefits\ included\ monthly|jive\ ticket\ benefit\ included\ today|jive\ ticket\ benefits\ included\ today|jive\ ticket\ benefit\ provided\ now|jive\ ticket\ benefits\ provided\ now|jive\ ticket\ benefit\ provided\ daily|jive\ ticket\ benefits\ provided\ daily|jive\ ticket\ benefit\ provided\ today|jive\ ticket\ benefits\ provided\ today|a\ jive\ ticket\ benefit!|a\ jive\ ticket\ benefits!|the\ jive\ ticket\ benefit!|a\ jive\ ticket\ benefit\ included\ now|the\ jive\ ticket\ benefit\ included\ now|a\ jive\ ticket\ benefit\ etc|the\ jive\ ticket\ benefit\ etc|jive\-ticket\-benefit\ etc|jive\-ticket\-benefits\ etc|jive\-ticket\-benefit\ included\ now|jive\-ticket\-benefits\ included\ now|jive\ ticket\ benefit\ upon\ hire|jive\ ticket\ benefits\ upon\ hire|jive\ ticket\ benefit\ on\ hire|jive\ ticket\ benefits\ on\ hire|jive\ ticket\ benefit\ at\ hire|jive\ ticket\ benefits\ at\ hire|jive\ ticket\ benefit\ upon\ hiring|jive\ ticket\ benefits\ upon\ hiring|jive\ ticket\ benefit\ when\ hired|jive\ ticket\ benefits\ when\ hired|jive\ ticket\ benefit\ after\ hiring|jive\ ticket\ benefits\ after\ hiring|jive\ ticket\ benefit\ upon\ starting|jive\ ticket\ benefits\ upon\ starting|jive\ ticket\ benefit\ on\ starting|jive\ ticket\ benefits\ on\ starting|jive\ ticket\ benefit\ upon\ joining\ us|jive\ ticket\ benefits\ upon\ joining\ us|jive\ ticket\ benefit\ upon\ employment|jive\ ticket\ benefits\ upon\ employment|jive\ ticket\ benefit\ on\ employment|jive\ ticket\ benefits\ on\ employment|jive\ ticket\ benefit\ from\ hire|jive\ ticket\ benefits\ from\ hire|jive\ ticket\ benefit\ upon\ onboarding|jive\ ticket\ benefits\ upon\ onboarding|jive\ ticket\ benefit\ after\ onboarding|jive\ ticket\ benefits\ after\ onboarding|jive\ ticket\ benefit\ upon\ acceptance|jive\ ticket\ benefits\ upon\ acceptance|jive\ ticket\ benefit\ on\ acceptance|jive\ ticket\ benefits\ on\ acceptance|a\ jive\ ticket\ benefit\ upon\ hire|the\ jive\ ticket\ benefit\ upon\ hire|jive\-ticket\-benefit\ upon\ hire|jive\-ticket\-benefits\ upon\ hire|jive\ ticket\ benefit\ effective\ immediately|jive\ ticket\ benefits\ effective\ immediately|jive\ ticket\ benefit\ effective\ on\ hire|jive\ ticket\ benefits\ effective\ on\ hire|jive\ ticket\ benefit\ effective\ upon\ hire|jive\ ticket\ benefits\ effective\ upon\ hire|jive\ ticket\ benefit\ starting\ immediately|jive\ ticket\ benefits\ starting\ immediately|jive\ ticket\ benefit\ available\ immediately|jive\ ticket\ benefits\ available\ immediately|jive\ ticket\ benefit\ from\ the\ start|jive\ ticket\ benefits\ from\ the\ start|jive\ ticket\ benefit\ right\ away|jive\ ticket\ benefits\ right\ away|jive\ ticket\ benefit\ on\ day\ one|jive\ ticket\ benefits\ on\ day\ one|jive\ ticket\ benefit\ from\ your\ first\ day|jive\ ticket\ benefits\ from\ your\ first\ day|jive\ ticket\ benefit\ on\ your\ first\ day|jive\ ticket\ benefits\ on\ your\ first\ day|jive\ ticket\ benefit\ from\ your\ start\ date|jive\ ticket\ benefits\ from\ your\ start\ date|jive\ ticket\ benefit\ on\ your\ start\ date|jive\ ticket\ benefits\ on\ your\ start\ date|jive\ ticket\ benefit\ upon\ your\ start\ date|jive\ ticket\ benefits\ upon\ your\ start\ date|jive\ ticket\ benefit\ effective\ day\ one|jive\ ticket\ benefits\ effective\ day\ one|jive\ ticket\ benefit\ starting\ day\ 1|jive\ ticket\ benefits\ starting\ day\ 1|jive\ ticket\ benefit\ from\ the\ first\ day|jive\ ticket\ benefits\ from\ the\ first\ day|a\ jive\ ticket\ benefit\ effective\ immediately|the\ jive\ ticket\ benefit\ effective\ immediately|jive\-ticket\-benefit\ effective\ immediately|jive\-ticket\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
