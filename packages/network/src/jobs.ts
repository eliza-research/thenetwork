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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boules\ ticket\ benefit|boules\ ticket\ benefit\ program|boules\ ticket\ provided\ benefit|boules\ ticket\ allowance\ benefit|boules\ ticket\ stipend\ benefit|boules\ ticket\ coverage\ benefit|boules\ ticket\ perk\ benefit\ program|boules\ ticket\ access\ benefit\ program|boules\ ticket\ benefit\ provided|employee\ boules\ ticket\ benefit|boules\ ticket\ benefit\ program\ provided|boules\ ticket\ benefits|boules\ ticket\ benefit\ included|boules\ ticket\ benefit\ package|includes\ boules\ ticket\ benefit|free\ boules\ ticket\ benefit|boules\ ticket\ benefit\-program|boules\-ticket\ benefit\-program|boules\ ticket\ benefit\ plan|boules\ ticket\ benefit\ offered|boules\ ticket\ benefits\ program|boules\ ticket\-benefit|boules\-ticket\ benefit|boules\-ticket\-benefit|boules\ ticket\-benefit\ program|boules\ ticket\ benefits\ package|employee\ boules\ ticket\ benefits|boules\ ticket\ benefits\ included|boules\-ticket\ benefits|boules\ ticket\ benefits\ plan|boules\ ticket\ benefits\ offered|includes\ boules\ ticket\ benefits|free\ boules\ ticket\ benefits|a\ boules\ ticket\ benefit|the\ boules\ ticket\ benefit|\(boules\ ticket\ benefit\)|boules\ ticket\ benefit\?|boules\ ticket\ benefit:|boules\ ticket\ benefits\ program\ provided|boules–ticket\ benefit|a\ boules\ ticket\ benefits|the\ boules\ ticket\ benefits|free\ boules\ ticket\ benefits\ program|includes\ boules\ ticket\ benefit\ program|free\ boules\ ticket\ benefit\ program|boules\ ticket\ benefit\ available|boules\ ticket\ benefits\ available|employee\ boules\ ticket\ benefits\ program|our\ boules\ ticket\ benefit|with\ boules\ ticket\ benefit|boules\ ticket–benefit|boules\ ticket\ benefit\ for\ employees|boules\ ticket\ benefits\ for\ employees|boules\ ticket\ benefit\ for\ all\ employees|boules\ ticket\ benefits\ for\ all\ employees|boules\ ticket\ benefit\ for\ staff|boules\ ticket\ benefits\ for\ staff|boules\ ticket\ benefit\ for\ all\ staff|boules\ ticket\ benefits\ for\ all\ staff|boules—ticket\ benefit|boules\ ticket—benefit|boules—ticket\ benefits|boules\ ticket—benefits|boules–ticket\ benefits|boules\ ticket–benefits|boules\ ticket\-benefits|boules\-ticket\-benefits|boules\ ticket\-benefits\ program|boules\-ticket\ benefits\ program|boules\-ticket\ benefit\ program|boules\-ticket\ benefit\ plan|boules\-ticket\ benefits\ plan|boules\ ticket\ benefit\ programs|boules\ ticket\ benefits\ programs|boules\ ticket\ benefits\-program|boules–ticket\ benefit\ program|boules—ticket\ benefit\ program|a\ boules\ ticket\ benefit\ program|the\ boules\ ticket\ benefit\ program|a\ boules\ ticket\ benefits\ program|boules–ticket–benefit|boules–ticket–benefits|boules—ticket—benefit|boules\ ticket\ benefit\ for\ team|boules\ ticket\ benefits\ for\ team|boules\ ticket\ benefit\ for\ the\ team|boules\ ticket\ benefits\ for\ the\ team|including\ boules\ ticket\ benefit|including\ boules\ ticket\ benefits|includes\ a\ boules\ ticket\ benefit|includes\ the\ boules\ ticket\ benefit|including\ a\ boules\ ticket\ benefit|including\ the\ boules\ ticket\ benefit|your\ boules\ ticket\ benefit|boules\ ticket\ benefit\ packages|boules\ ticket\ benefit\ plans|boules\ ticket\ benefits\ packages|boules\ ticket\ benefits\ plans|boules\ ticket\ benefit\ for\ everyone|boules\ ticket\ benefits\ for\ everyone|boules\ ticket\ benefit\ for\ members|boules\ ticket\ benefit\ for\ workers|boules—ticket—benefits|boules\ ticket\ benefit\ for\ team\ members|boules\ ticket\ benefits\ for\ team\ members|boules\ ticket\ benefit\ for\ colleagues|boules\ ticket\ benefits\ for\ colleagues|boules\ ticket\ benefit\ for\ teammates|boules\ ticket\ benefits\ for\ teammates|boules\ ticket\ benefits\ for\ workers|boules\ ticket\ benefit\ for\ all\ workers|boules\ ticket\ benefit\ for\ personnel|boules\ ticket\ benefits\ for\ personnel|boules\ ticket\ benefits\ for\ all\ workers|boules\ ticket\ benefit\ for\ all\ colleagues|boules\ ticket\ benefit\ for\ all\ teammates|boules\ ticket\ benefits\ for\ all\ teammates|boules\ ticket\ benefit\ for\ all\ personnel|boules\ ticket\ benefits\ for\ all\ personnel|boules\ ticket\ benefits\ for\ all\ members|boules\ ticket\ benefit\ for\ all\ members|boules\ ticket\ benefit\ program\ for\ employees|boules\ ticket\ benefits\ program\ for\ employees|boules\ ticket\ benefit\ plan\ for\ staff|boules\ ticket\ benefits\ plan\ for\ staff|boules\ ticket\ benefit\ program\ for\ staff|boules\ ticket\ benefit\ plan\ for\ employees|boules\ ticket\ benefits\ program\ for\ staff|boules\ ticket\ benefits\ plan\ for\ employees|boules\ ticket\ benefit\ for\ our\ staff|boules\ ticket\ benefits\ for\ our\ staff|boules\ ticket\ benefit\ for\ our\ team|boules\ ticket\ benefits\ for\ our\ team|boules\ ticket\ benefit\ for\ our\ employees|employee\ boules\ ticket\ benefit\ program|employee\ boules\ ticket\ benefit\ plan|employees\ boules\ ticket\ benefit\ program|staff\ boules\ ticket\ benefit\ program|monthly\ boules\ ticket\ benefit|monthly\ boules\ ticket\ benefits|monthly\ boules\ ticket\ benefit\ program|monthly\ boules\ ticket\ benefits\ program|monthly\ boules\ ticket\ benefit\ plan|monthly\ boules\ ticket\ benefits\ plan|free\ boules\ ticket\ benefit\ plan|free\ boules\ ticket\ benefits\ plan|boules\ ticket\ benefit\ plan\ provided|boules\ ticket\ benefits\ plan\ provided|boules\ ticket\ benefit\ package\ provided|our\ boules\ ticket\ benefits|boules\-ticket\ benefit\ for\ staff|boules\-ticket\ benefits\ for\ staff|boules\-ticket\ benefit\ for\ employees|boules\-ticket\ benefit\ for\ team|boules\-ticket\ benefit\ for\ all\ employees|boules\-ticket\ benefit\ for\ all\ staff|boules\ ticket\ benefit\ for\ contractors|boules\ ticket\ benefits\ for\ contractors|boules\ ticket\ benefit\ scheme|boules\ ticket\ benefits\ scheme|a\ boules\-ticket\-benefit|a\ boules\-ticket\ benefit|a\ boules\ ticket\-benefit|the\ boules\-ticket\-benefit|the\ boules\-ticket\ benefits|the\ boules\ ticket\-benefits|the\ boules\-ticket\-benefits|boules\-ticket\ benefits\ programs|boules\-ticket\-benefits\ programs|boules\ ticket\-benefits\ programs|annual\ boules\ ticket\ benefit|annual\ boules\ ticket\ benefits|annual\ boules\ ticket\ benefit\ program|annual\ boules\ ticket\ benefit\ plan|boules\ ticket\ benefit\ for\ interns|boules\ ticket\ benefits\ for\ interns|boules\ ticket\ benefit\ program\ for\ interns|generous\ boules\ ticket\ benefit|generous\ boules\ ticket\ benefits|boules\ ticket\ benefit\ for\ you|boules\ ticket\ benefits\ for\ you|with\ a\ boules\ ticket\ benefit|with\ a\ boules\ ticket\ benefits|boules\ ticket\ benefit\ program\ for\ team|boules\ ticket\ benefits\ program\ for\ team|boules\ ticket\ benefit\ plan\ for\ team|boules\ ticket\ benefits\ plan\ for\ team|boules\ ticket\ benefit\ program\ for\ the\ team|boules\ ticket\ benefit\ plan\ for\ the\ team|boules\ ticket\ benefit\ program\ for\ our\ team|boules\ ticket\ benefit\ plan\ for\ our\ team|boules\ ticket\ benefit\ package\ for\ team|boules\ ticket\ benefits\ package\ for\ team|boules\ ticket\ benefit\ programs\ for\ team|boules\ ticket\ benefit\ plans\ for\ team|boules\ ticket\ benefit\ for\ new\ hires|boules\ ticket\ benefits\ for\ new\ hires|boules\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ boules\ ticket\ benefit|quarterly\ boules\ ticket\ benefits|quarterly\ boules\ ticket\ benefit\ program|quarterly\ boules\ ticket\ benefit\ plan|boules\ tickets\ benefit|boules\ tickets\ benefits|boules\ ticket\ benefit\ monthly|boules\ ticket\ benefits\ monthly|wellness\ boules\ ticket\ benefit|boules\ ticket\ benefit\.\.\.|boules\ ticket\ benefit\ program\ for\ all\ employees|boules\ ticket\ benefit\ plan\ for\ all\ staff|boules\ ticket\ benefit\ package\ for\ employees|boules\ ticket\ benefit\ program\ for\ contractors|boules\ ticket\ benefit\ scheme\ for\ employees|boules\ ticket\ benefit\ for\ all\ team\ members|boules\ ticket\ benefit\ available\ for\ employees|boules\ ticket\ benefit\ included\ for\ staff|boules\ ticket\ benefit\ stipend|boules\ ticket\ benefit\ of\ \$100|boules\ ticket\ benefits\ program\ for\ all\ employees|boules\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ boules\ ticket\ benefit|free\ monthly\ boules\ ticket\ benefits|monthly\ free\ boules\ ticket\ benefit|free\ weekly\ boules\ ticket\ benefit|free\ annual\ boules\ ticket\ benefit|free\ quarterly\ boules\ ticket\ benefit|weekly\ boules\ ticket\ benefit|weekly\ boules\ ticket\ benefits|daily\ boules\ ticket\ benefit|daily\ boules\ ticket\ benefits|generous\ boules\ ticket\ benefit\ program|generous\ boules\ ticket\ benefits\ program|generous\ boules\ ticket\ benefit\ plan|generous\ boules\ ticket\ benefit\ package|monthly\ boules\ ticket\ benefit\ package|monthly\ boules\ ticket\ benefits\ package|annual\ boules\ ticket\ benefit\ package|quarterly\ boules\ ticket\ benefit\ package|weekly\ boules\ ticket\ benefit\ package|monthly\ boules\ ticket\ stipend\ benefit|boules\ ticket\ benefit\ entitlement|boules\ ticket\ benefits\ entitlement|boules\ ticket\ benefit\ offer|boules\ ticket\ benefits\ offer|boules\ ticket\ benefit\ perk|boules\ ticket\ benefits\ perk|boules\ ticket\ benefit\ available\ for\ staff|boules\ ticket\ benefit\ \(included\)|boules\ ticket\ benefits\ \(included\)|free\ boules\ ticket\ benefit\ for\ staff|free\ boules\ ticket\ benefits\ for\ staff|free\ boules\ ticket\ benefit\ for\ employees|free\ boules\ ticket\ benefits\ for\ employees|free\ boules\ ticket\ benefit\ for\ team|free\ boules\ ticket\ benefit\ for\ all\ staff|free\ boules\ ticket\ benefit\ for\ our\ staff|free\ boules\ ticket\ benefit\ for\ our\ team|our\ boules\ ticket\ benefit\ program|our\ boules\ ticket\ benefits\ program|our\ boules\ ticket\ benefit\ plan|our\ boules\ ticket\ benefits\ plan|our\ boules\ ticket\ benefit\ package|our\ boules\ ticket\ benefits\ package|your\ boules\ ticket\ benefit\ program|your\ boules\ ticket\ benefit\ plan|boules\ ticket\ benefit\ for\ remote\ staff|boules\ ticket\ benefits\ for\ remote\ staff|boules\ ticket\ benefit\ for\ remote\ employees|boules\ ticket\ benefits\ for\ remote\ employees|boules\ ticket\ benefit\ for\ remote\ team|boules\ ticket\ benefit\ for\ remote\ workers|boules\ ticket\ benefit\ for\ remote\ team\ members|remote\ boules\ ticket\ benefit|remote\ boules\ ticket\ benefits|remote\ boules\ ticket\ benefit\ program|boules\ ticket\ benefit\ for\ hybrid\ staff|boules\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ boules\ ticket\ benefit|boules\ ticket\ benefit\ for\ on\-site\ staff|staff\ boules\ ticket\ benefit|staff\ boules\ ticket\ benefits|boules\ ticket\ benefit\ schemes|boules\ ticket\ benefits\ schemes|boules\ ticket\ benefit\ of\ \$50|boules\ ticket\ benefits\ of\ \$50|boules\ ticket\ benefit\ of\ \$25|boules\ ticket\ benefit\ of\ \$200|monthly\ free\ boules\ ticket\ benefits|free\ monthly\ boules\ ticket\ benefit\ program|with\ boules\ ticket\ benefits|with\ the\ boules\ ticket\ benefit|with\ the\ boules\ ticket\ benefits|our\ boules\ ticket\ benefit\ for\ staff|our\ boules\ ticket\ benefits\ for\ staff|our\ boules\ ticket\ benefit\ for\ employees|our\ boules\ ticket\ benefit\ for\ team|your\ boules\ ticket\ benefit\ for\ staff|boules\ ticket\ benefits\ provided|boules\ ticket\ benefit\ provided\ for\ staff|weekly\ boules\ ticket\ benefit\ program|weekly\ boules\ ticket\ benefits\ program|weekly\ boules\ ticket\ benefit\ plan|daily\ boules\ ticket\ benefit\ program|boules\ ticket\ benefit\ for\ part\-timers|boules\ ticket\ benefits\ for\ part\-timers|boules\ ticket\ benefit\ for\ part\-time\ staff|boules\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ boules\ ticket\ benefit|complimentary\ boules\ ticket\ benefits|boules\ ticket\ benefit\ for\ vendors|boules\ ticket\ benefits\ for\ vendors|boules\ ticket\ benefit\ onsite|boules\ ticket\ benefits\ onsite|boules\ ticket\ benefit\ on\-site|boules\ ticket\ benefit\ for\ seasonal\ staff|boules\ ticket\ benefits\ for\ seasonal\ staff|boules\ ticket\ benefit\ for\ temporary\ staff|boules\ ticket\ benefits\ for\ temporary\ staff|boules\ ticket\ benefit\ for\ contract\ staff|boules\ ticket\ benefits\ for\ contract\ staff|boules\ ticket\ benefits\ for\ on\-site\ staff|boules\ ticket\ benefits\ for\ on\-site\ employees|boules\ ticket\ benefits\ for\ hybrid\ staff|boules\ ticket\ benefits\ for\ hybrid\ employees|boules\ ticket\ benefit\ for\ hybrid\ team|boules\ ticket\ benefits\ for\ hybrid\ team|boules\ ticket\ benefits\ for\ remote\ workers|boules\ ticket\ benefit\ for\ on\-site\ team|boules\ ticket\ benefits\ for\ on\-site\ team|boules\ ticket\ benefit\ for\ on\-site\ workers|boules\ ticket\ benefits\ for\ on\-site\ workers|boules\ ticket\ benefit\ included\ for\ everyone|boules\ ticket\ benefits\ included\ for\ everyone|boules\ ticket\ benefit\ \(free\)|boules\ ticket\ benefits\ \(free\)|boules\ ticket\ benefit\ for\ seasonal\ employees|boules\ ticket\ benefit\ for\ temporary\ employees|seasonal\ boules\ ticket\ benefit|temporary\ boules\ ticket\ benefit|boules\ ticket\ benefit\ for\ seasonal\ workers|boules\ ticket\ benefits\ for\ seasonal\ workers|boules\ ticket\ benefit\ for\ contract\ workers|boules\ ticket\ benefits\ for\ contract\ workers|boules\ ticket\ benefit\ for\ hybrid\ workers|boules\ ticket\ benefits\ for\ hybrid\ workers|boules\ ticket\ benefit\ options|boules\ ticket\ benefits\ options|boules\ ticket\ benefit\ option|boules\ ticket\ benefit\ for\ volunteers|boules\ ticket\ benefits\ for\ volunteers|boules\ ticket\ benefits\?|boules\ ticket\ benefits:|boules\ ticket\ benefits\.|boules\ ticket\ benefits!|boules\ ticket\ benefits\)|boules\ ticket\ benefit\ included\ for\ all|employees\ boules\ ticket\ benefit|employees\ boules\ ticket\ benefits|a\ boules\ ticket\ benefit\ for\ employees|a\ boules\ ticket\ benefit\ for\ staff|the\ boules\ ticket\ benefit\ for\ employees|the\ boules\ ticket\ benefit\ for\ staff|boules\ ticket\ benefit\ for\ the\ whole\ team|boules\ ticket\ benefits\ for\ the\ whole\ team|boules\ ticket\ benefit\ for\ everybody|boules\ ticket\ benefits\ for\ everybody|paid\ boules\ ticket\ benefit|paid\ boules\ ticket\ benefits|boules\ ticket\ benefit\ reimbursement|boules\ ticket\ benefits\ reimbursement|boules\ ticket\ benefit\ for\ new\ staff|boules\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ boules\ ticket\ benefit|includes\ generous\ boules\ ticket\ benefit|boules\ ticket\ benefit\ for\ new\ employees|boules\ ticket\ benefits\ for\ new\ employees|boules\ ticket\ benefit\ for\ all|boules\ ticket\ benefits\ for\ all|boules\ ticket\ benefit\ for\ the\ staff|boules\ ticket\ benefits\ for\ the\ staff|boules\ ticket\ benefit\ for\ the\ employees|boules\ ticket\ benefits\ for\ the\ employees|boules\ ticket\ benefit\ for\ people|boules\ ticket\ benefits\ for\ people|boules\ ticket\ benefit\ for\ the\ office|boules\ ticket\ benefits\ for\ the\ office|offers\ boules\ ticket\ benefit|offers\ boules\ ticket\ benefits|boules\ ticket\ benefit\ at\ no\ cost|boules\ ticket\ benefits\ at\ no\ cost|boules\ ticket\ benefit\ annually|boules\ ticket\ benefits\ annually|boules\ ticket\ benefit\ yearly|boules\ ticket\ benefits\ yearly|boules\ ticket\ benefit\ for\ staff\ members|boules\ ticket\ benefits\ for\ staff\ members|boules\ ticket\ benefit\ of\ \$75|boules\ ticket\ benefit\ of\ \$150|boules\ ticket\ benefit\ of\ \$1000|yearly\ boules\ ticket\ benefit|yearly\ boules\ ticket\ benefits|we\ offer\ a\ boules\ ticket\ benefit|we\ offer\ boules\ ticket\ benefit|boules\ ticket\ benefit\ applies|boules\ ticket\ benefits\ apply|boules\ ticket\ benefit\ eligibility|boules\ ticket\ benefits\ eligibility|boules\ ticket\ benefit\ for\ freelancers|boules\ ticket\ benefits\ for\ freelancers|boules\ ticket\ benefit\ for\ gig\ workers|boules\ ticket\ benefit\ for\ shift\ workers|boules\ ticket\ benefit\ for\ night\ staff|boules\ ticket\ benefit\ for\ weekend\ staff|boules\ ticket\ benefit\ for\ hourly\ staff|boules\ ticket\ benefit\ for\ managers|boules\ ticket\ benefit\ for\ directors|boules\ ticket\ benefit\ for\ drivers|boules\ ticket\ benefit\ for\ nurses|boules\ ticket\ benefit\ for\ trainees|boules\ ticket\ benefit\ for\ part\-time\ workers|boules\ ticket\ benefits\ for\ part\-time\ workers|boules\ ticket\ benefit\ for\ full\-time\ workers|boules\ ticket\ benefits\ for\ full\-time\ workers|boules\ ticket\ benefit\ for\ our\ contractors|boules\ ticket\ benefits\ for\ our\ contractors|boules\ ticket\ benefit\ of\ \$250|boules\ ticket\ benefit\ of\ \$300|boules\ ticket\ benefit\ worth\ \$100|boules\ ticket\ benefit\ worth\ \$500|boules\ ticket\ benefit\ up\ to\ \$100|boules\ ticket\ benefits\ up\ to\ \$100|boules\ ticket\ benefit\ \(monthly\)|boules\ ticket\ benefits\ \(monthly\)|boules\ ticket\ benefit\ \(remote\)|boules\ ticket\ benefit\ \(for\ employees\)|boules\ ticket\ benefit\ subsidy|boules\ ticket\ benefit\ discount|boules\ ticket\ benefit\ voucher|subsidized\ boules\ ticket\ benefit|subsidized\ boules\ ticket\ benefits|company\ boules\ ticket\ benefit|company\ boules\ ticket\ benefits|boules\ ticket\ benefit\ –\ program|boules\ ticket\ benefit\ –\ included|boules\ ticket\ benefit!!|boules\ ticket\ benefits!!|boules\ ticket\ benefit!\?|boules\ ticket\ benefit\ for\ students|boules\ ticket\ benefits\ for\ students|boules\ ticket\ benefit\ for\ learners|boules\ ticket\ benefits\ for\ learners|boules\ ticket\ benefit\ for\ pupils|boules\ ticket\ benefit\ for\ teachers|boules\ ticket\ benefit\ for\ parents|boules\ ticket\ benefit\ for\ graduates|boules\ ticket\ benefit\ for\ alumni|boules\ ticket\ benefit\ for\ a\ student|student\ boules\ ticket\ benefit|student\ boules\ ticket\ benefits|boules\ ticket\ benefit\ credit|boules\ ticket\ benefits\ credit|boules\ ticket\ benefit\ credits|boules\ ticket\ benefit\ worth\ \$250|boules\ ticket\ benefits\ worth\ \$250|boules\ ticket\ benefit\ worth\ \$50|boules\ ticket\ benefit\ worth\ \$200|boules\ ticket\ benefit\ worth\ \$75|boules\ ticket\ benefit\ worth\ \$150|boules\ ticket\ benefit\ of\ \$500|boules\ ticket\ benefits\ of\ \$500|boules\ ticket\ benefit\ up\ to\ \$250|boules\ ticket\ benefits\ up\ to\ \$250|boules\ ticket\ benefit\ allowance|boules\ ticket\ benefits\ allowance|boules\ ticket\ benefit\ cashback|boules\ ticket\ benefit\ rebate|boules\ ticket\ benefit\ refund|boules\ ticket\ benefit\-programs|boules\ ticket\ benefits\-programs|boules\ ticket\ benefit\-plans|boules\ ticket\ benefit\-packages|boules\ ticket\ benefit–program|boules\ ticket\ benefit–programs|boules\ ticket\ benefit–plan|boules\ ticket\ benefit–plans|boules\ ticket\ benefit–package|boules\ ticket\ benefit–packages|boules\ ticket\ benefits–program|boules\ ticket\ benefits–programs|boules\ ticket\ benefit—program|boules\ ticket\ benefit—programs|boules\ ticket\ benefit—plan|boules\ ticket\ benefit—package|boules\ ticket\ benefit\ \(staff\)|boules\ ticket\ benefits\ \(staff\)|boules\ ticket\ benefit\ \(employees\)|boules\ ticket\ benefit\ \(team\)|boules\ ticket\ benefit\ \(all\ staff\)|boules\ ticket\ benefit\ \(everyone\)|boules\ ticket\ benefit\ \(for\ staff\)|no\ boules\ ticket\ benefit|no\ boules\ ticket\ benefits|boules\ ticket\ benefit\ policy|boules\ ticket\ benefits\ policy|boules\ ticket\ benefit\ policies|boules\ ticket\ benefits–plan|boules\ ticket\ benefits–plans|boules\ ticket\ benefits–package|boules\ ticket\ benefits–packages|boules\ ticket\ benefits—program|boules\ ticket\ benefits—programs|boules\ ticket\ benefits—plan|boules\ ticket\ benefits—plans|boules\ ticket\ benefits—package|boules\ ticket\ benefits—packages|boules\ ticket\ benefit—plans|boules\ ticket\ benefit—packages|boules\ ticket\ benefit\-perk|boules\ ticket\ benefit\-perks|boules\ ticket\ benefits\-perk|boules\ ticket\ benefit\-scheme|boules\ ticket\ benefit\-schemes|boules\ ticket\ benefit\-option|boules\ ticket\ benefit\-options|boules\ ticket\ benefit\-policy|boules\ ticket\ benefit\-policies|boules\ ticket\ benefit\-entitlement|boules\ ticket\ benefit\-reimbursement|boules\ ticket\ benefit\-stipend|boules\ ticket\ benefit\-allowance|a\ boules\ ticket\ benefit\ plan|a\ boules\ ticket\ benefit\ plans|a\ boules\ ticket\ benefit\ package|a\ boules\ ticket\ benefit\ packages|a\ boules\ ticket\ benefits\ plan|a\ boules\ ticket\ benefits\ package|a\ boules\ ticket\ benefit\ perk|a\ boules\ ticket\ benefit\ scheme|a\ boules\ ticket\ benefit\ policy|the\ boules\ ticket\ benefit\ plan|the\ boules\ ticket\ benefit\ package|the\ boules\ ticket\ benefits\ plan|the\ boules\ ticket\ benefits\ package|the\ boules\ ticket\ benefit\ perk|the\ boules\ ticket\ benefit\ scheme|boules\ ticket\ benefit\ today|boules\ ticket\ benefits\ today|boules\ ticket\ benefit\ now|boules\ ticket\ benefits\ now|boules\ ticket\ benefit\ plan\ today|boules\ ticket\ benefit\ program\ today|boules\ ticket\ benefit\ of\ \$400|boules\ ticket\ benefits\ of\ \$400|boules\ ticket\ benefit\ worth\ \$400|boules\ ticket\ benefits\ worth\ \$400|boules\ ticket\ benefit\ up\ to\ \$400|boules\ ticket\ benefits\ up\ to\ \$400|boules\ ticket\ benefit\ of\ \$600|boules\ ticket\ benefits\ of\ \$600|boules\ ticket\ benefit\ worth\ \$600|boules\ ticket\ benefits\ worth\ \$600|boules\ ticket\ benefit\ up\ to\ \$600|boules\ ticket\ benefits\ up\ to\ \$600|boules\ ticket\ benefit\ of\ \$800|boules\ ticket\ benefits\ of\ \$800|boules\ ticket\ benefit\ worth\ \$800|boules\ ticket\ benefits\ worth\ \$800|boules\ ticket\ benefit\ up\ to\ \$800|boules\ ticket\ benefits\ up\ to\ \$800|boules\ ticket\ benefit\ for\ dads|boules\ ticket\ benefits\ for\ dads|boules\ ticket\ benefit\ for\ fathers|boules\ ticket\ benefits\ for\ fathers|boules\ ticket\ benefits\ for\ parents|boules\ ticket\ benefit\ for\ crew|boules\ ticket\ benefits\ for\ crew|boules\ ticket\ benefit\ for\ aides|boules\ ticket\ benefits\ for\ aides|boules\ ticket\ benefit\ for\ temps|boules\ ticket\ benefits\ for\ temps|boules\ ticket\ benefit\ for\ helpers|boules\ ticket\ benefits\ for\ helpers|boules\ ticket\ benefit\ for\ apprentices|boules\ ticket\ benefits\ for\ apprentices|boules\ ticket\ benefit\ for\ applicants|boules\ ticket\ benefits\ for\ applicants|boules\ ticket\ benefit\ for\ candidates|boules\ ticket\ benefits\ for\ candidates|boules\ ticket\ benefit\ for\ executives|boules\ ticket\ benefits\ for\ executives|boules\ ticket\ benefit\ bonus|boules\ ticket\ benefits\ bonus|boules\ ticket\ benefit\ grant|boules\ ticket\ benefits\ grant|boules\ ticket\ benefit\ points|boules\ ticket\ benefits\ points|boules\ ticket\ benefit\ reward|boules\ ticket\ benefits\ reward|boules\ ticket\ benefit\ coverage|boules\ ticket\ benefits\ coverage|boules\ ticket\ benefit\ fund|boules\ ticket\ benefits\ fund|boules\ ticket\ benefit\ support|boules\ ticket\ benefits\ support|additional\ boules\ ticket\ benefit|additional\ boules\ ticket\ benefits|extra\ boules\ ticket\ benefit|extra\ boules\ ticket\ benefits|boules\ ticket\ benefit\ \$400|boules\ ticket\ benefits\ \$400|boules\ ticket\ benefit\ \$600|boules\ ticket\ benefits\ \$600|boules\ ticket\ benefit\ \$800|boules\ ticket\ benefits\ \$800|boules\ ticket\ benefit\ \$900|boules\ ticket\ benefits\ \$900|boules\ ticket\ benefit\ of\ \$900|boules\ ticket\ benefits\ of\ \$900|boules\ ticket\ benefit\ worth\ \$900|boules\ ticket\ benefits\ worth\ \$900|boules\ ticket\ benefit\ up\ to\ \$900|boules\ ticket\ benefits\ up\ to\ \$900|boules\ ticket\ benefit\ for\ moms|boules\ ticket\ benefits\ for\ moms|boules\ ticket\ benefit\ for\ mothers|boules\ ticket\ benefits\ for\ mothers|boules\ ticket\ benefit\ for\ kids|boules\ ticket\ benefits\ for\ kids|boules\ ticket\ benefit\ for\ children|boules\ ticket\ benefits\ for\ children|boules\ ticket\ benefit\ for\ seniors|boules\ ticket\ benefits\ for\ seniors|boules\ ticket\ benefit\ for\ retirees|boules\ ticket\ benefits\ for\ retirees|boules\ ticket\ benefit\ for\ veterans|boules\ ticket\ benefits\ for\ veterans|boules\ ticket\ benefit\ for\ spouses|boules\ ticket\ benefits\ for\ spouses|boules\ ticket\ benefit\ for\ partners|boules\ ticket\ benefits\ for\ partners|boules\ ticket\ benefit\ for\ families|boules\ ticket\ benefits\ for\ families|boules\ ticket\ benefit\ for\ dependents|boules\ ticket\ benefits\ for\ dependents|boules\ ticket\ benefit\ card|boules\ ticket\ benefits\ card|boules\ ticket\ benefit\ pass|boules\ ticket\ benefits\ pass|boules\ ticket\ benefit\ access|boules\ ticket\ benefits\ access|boules\ ticket\ benefit\ entry|boules\ ticket\ benefits\ entry|boules\ ticket\ benefit\ \$1000|boules\ ticket\ benefits\ \$1000|boules\ ticket\ benefit\ worth\ \$1000|boules\ ticket\ benefits\ worth\ \$1000|boules\ ticket\ benefit\ up\ to\ \$1000|boules\ ticket\ benefits\ up\ to\ \$1000|boules\ ticket\ benefit\ \$125|boules\ ticket\ benefits\ \$125|boules\ ticket\ benefit\ \$175|boules\ ticket\ benefits\ \$175|boules\ ticket\ benefit\ for\ grandparents|boules\ ticket\ benefits\ for\ grandparents|boules\ ticket\ benefit\ for\ toddlers|boules\ ticket\ benefits\ for\ toddlers|boules\ ticket\ benefit\ for\ infants|boules\ ticket\ benefits\ for\ infants|boules\ ticket\ benefit\ for\ babies|boules\ ticket\ benefits\ for\ babies|boules\ ticket\ benefit\ for\ teens|boules\ ticket\ benefits\ for\ teens|boules\ ticket\ benefit\ for\ teenagers|boules\ ticket\ benefits\ for\ teenagers|boules\ ticket\ benefit\ for\ adults|boules\ ticket\ benefits\ for\ adults|boules\ ticket\ benefit\ for\ women|boules\ ticket\ benefits\ for\ women|boules\ ticket\ benefit\ for\ men|boules\ ticket\ benefits\ for\ men|boules\ ticket\ benefit\ for\ girls|boules\ ticket\ benefits\ for\ girls|boules\ ticket\ benefit\ for\ boys|boules\ ticket\ benefits\ for\ boys|boules\ ticket\ benefit\ ticket|boules\ ticket\ benefits\ ticket|boules\ ticket\ benefits\ voucher|boules\ ticket\ benefit\ membership|boules\ ticket\ benefits\ membership|boules\ ticket\ benefit\ subscription|boules\ ticket\ benefits\ subscription|boules\ ticket\ benefit\ \$1500|boules\ ticket\ benefits\ \$1500|boules\ ticket\ benefit\ worth\ \$1500|boules\ ticket\ benefits\ worth\ \$1500|boules\ ticket\ benefit\ up\ to\ \$1500|boules\ ticket\ benefits\ up\ to\ \$1500|boules\ ticket\ benefit\ \$225|boules\ ticket\ benefits\ \$225|boules\ ticket\ benefit\ \$275|boules\ ticket\ benefits\ \$275|boules\ ticket\ benefit\ is\ included|boules\ ticket\ benefits\ are\ included|boules\ ticket\ benefit\ is\ provided|boules\ ticket\ benefits\ are\ provided|boules\ ticket\ benefit\ \-\ included|boules\ ticket\ benefits\ \-\ included|boules\ ticket\ benefit\ \-\ provided|boules\ ticket\ benefits\ \-\ provided|a\ monthly\ boules\ ticket\ benefit|a\ monthly\ boules\ ticket\ benefits|the\ monthly\ boules\ ticket\ benefit|boules\ ticket\ benefit\ per\ month|boules\ ticket\ benefits\ per\ month|boules\ ticket\ benefit\ per\ year|boules\ ticket\ benefits\ per\ year|boules\ ticket\ benefit\ \(worth\ \$100\)|boules\ ticket\ benefits\ \(worth\ \$100\)|boules\ ticket\ benefit\ \&\ more|boules\ ticket\ benefits\ \&\ more|boules\ ticket\ benefit\ from\ day\ one|boules\ ticket\ benefits\ from\ day\ one|boules\ ticket\ benefit\ for\ every\ employee|boules\ ticket\ benefits\ for\ every\ employee|boules\ ticket\ benefit\ for\ each\ employee|boules\ ticket\ benefits\ for\ each\ employee|boules\ ticket\ benefit\ for\ every\ worker|boules\ ticket\ benefits\ for\ every\ worker|boules\ ticket\ benefit\ for\ each\ worker|boules\ ticket\ benefits\ for\ each\ worker|boules\ ticket\ benefit\ for\ employee|boules\ ticket\ benefits\ for\ employee|boules\ ticket\ benefit\ for\ worker|boules\ ticket\ benefits\ for\ worker|boules\ ticket\ benefit\ for\ all\ the\ staff|boules\ ticket\ benefits\ for\ all\ the\ staff|boules\ ticket\ benefit\ for\ all\ the\ employees|boules\ ticket\ benefits\ for\ all\ the\ employees|boules\ ticket\ benefit\ perks|boules\ ticket\ benefits\ perks|boules\ ticket\ benefit\ weekly|boules\ ticket\ benefits\ weekly|boules\ ticket\ benefit\ \$700|boules\ ticket\ benefits\ \$700|boules\ ticket\ benefit\ \$500|boules\ ticket\ benefits\ \$500|boules\ ticket\ benefit\ worth\ \$950|boules\ ticket\ benefits\ worth\ \$950|boules\ ticket\ benefit\ worth\ \$700|boules\ ticket\ benefits\ worth\ \$700|boules\ ticket\ benefit\ up\ to\ \$700|boules\ ticket\ benefits\ up\ to\ \$700|boules\ ticket\ benefit\ for\ sons|boules\ ticket\ benefits\ for\ sons|boules\ ticket\ benefit\ for\ daughters|boules\ ticket\ benefits\ for\ daughters|boules\ ticket\ benefit\ for\ siblings|boules\ ticket\ benefits\ for\ siblings|boules\ ticket\ benefit\ for\ brothers|boules\ ticket\ benefits\ for\ brothers|boules\ ticket\ benefit\ for\ sisters|boules\ ticket\ benefits\ for\ sisters|boules\ ticket\ benefit\ for\ husbands|boules\ ticket\ benefits\ for\ husbands|boules\ ticket\ benefit\ for\ wives|boules\ ticket\ benefits\ for\ wives|boules\ ticket\ benefit\ for\ grandchildren|boules\ ticket\ benefits\ for\ grandchildren|boules\ ticket\ benefit\ for\ nieces|boules\ ticket\ benefits\ for\ nieces|boules\ ticket\ benefit\ for\ nephews|boules\ ticket\ benefits\ for\ nephews|boules\ ticket\ benefit\ for\ uncles|boules\ ticket\ benefits\ for\ uncles|boules\ ticket\ benefit\ for\ aunts|boules\ ticket\ benefits\ for\ aunts|boules\ ticket\ benefit\ for\ cousins|boules\ ticket\ benefits\ for\ cousins|boules\ ticket\ benefit\ wallet|boules\ ticket\ benefits\ wallet|boules\ ticket\ benefit\ gift|boules\ ticket\ benefits\ gift|boules\ ticket\ benefit\ coupon|boules\ ticket\ benefits\ coupon|boules\ ticket\ benefit\ deal|boules\ ticket\ benefits\ deal|boules\ ticket\ benefit\ credit\ card|boules\ ticket\ benefits\ credit\ card|boules\ ticket\ benefit\ gift\ card|boules\ ticket\ benefits\ gift\ card|boules\ ticket\ benefit\ \$2000|boules\ ticket\ benefits\ \$2000|boules\ ticket\ benefit\ worth\ \$2000|boules\ ticket\ benefits\ worth\ \$2000|boules\ ticket\ benefit\ up\ to\ \$2000|boules\ ticket\ benefits\ up\ to\ \$2000|boules\ ticket\ benefit\ \$325|boules\ ticket\ benefits\ \$325|boules\ ticket\ benefit\ \$375|boules\ ticket\ benefits\ \$375|boules\ ticket\ benefit…|boules\ ticket\ benefits…|boules\ ticket\ benefit\ …|boules\ ticket\ benefits\ …|boules\ ticket\ benefit\-|boules\ ticket\ benefits\-|boules\ ticket\ benefit\ \-|boules\ ticket\ benefits\ \-|boules\ ticket\ benefit–|boules\ ticket\ benefits–|boules\ ticket\ benefit—|boules\ ticket\ benefits—|boules\ ticket\ benefit\ wallet\ for\ employees|boules\ ticket\ benefits\ wallet\ for\ employees|boules\ ticket\ benefit\ wallet\ for\ staff|boules\ ticket\ benefits\ wallet\ for\ staff|boules\ ticket\ benefit\ for\ in\-laws|boules\ ticket\ benefits\ for\ in\-laws|boules\ ticket\ benefit\ for\ stepchildren|boules\ ticket\ benefits\ for\ stepchildren|boules\ ticket\ benefit\ for\ stepkids|boules\ ticket\ benefits\ for\ stepkids|boules\ ticket\ benefit\ for\ foster\ children|boules\ ticket\ benefits\ for\ foster\ children|boules\ ticket\ benefit\ for\ adopted\ children|boules\ ticket\ benefits\ for\ adopted\ children|boules\ ticket\ benefit\ for\ godchildren|boules\ ticket\ benefits\ for\ godchildren|boules\ ticket\ benefit\ for\ grandsons|boules\ ticket\ benefits\ for\ grandsons|boules\ ticket\ benefit\ for\ granddaughters|boules\ ticket\ benefits\ for\ granddaughters|boules\ ticket\ benefit\ for\ great\-grandchildren|boules\ ticket\ benefits\ for\ great\-grandchildren|boules\ ticket\ benefit\ for\ parents\-in\-law|boules\ ticket\ benefits\ for\ parents\-in\-law|boules\ ticket\ benefit\ for\ mothers\-in\-law|boules\ ticket\ benefits\ for\ mothers\-in\-law|boules\ ticket\ benefit\ for\ fathers\-in\-law|boules\ ticket\ benefits\ for\ fathers\-in\-law|boules\ ticket\ benefit\ for\ sisters\-in\-law|boules\ ticket\ benefits\ for\ sisters\-in\-law|boules\ ticket\ benefit\ for\ brothers\-in\-law|boules\ ticket\ benefits\ for\ brothers\-in\-law|boules\ ticket\ benefit\ check|boules\ ticket\ benefits\ check|boules\ ticket\ benefit\ payout|boules\ ticket\ benefits\ payout|boules\ ticket\ benefit\ app|boules\ ticket\ benefits\ app|boules\ ticket\ benefit\ portal|boules\ ticket\ benefits\ portal|boules\ ticket\ benefit\ account|boules\ ticket\ benefits\ account|boules\ ticket\ benefit\ balance|boules\ ticket\ benefits\ balance|boules\ ticket\ benefit\ \$2500|boules\ ticket\ benefits\ \$2500|boules\ ticket\ benefit\ worth\ \$2500|boules\ ticket\ benefits\ worth\ \$2500|boules\ ticket\ benefit\ up\ to\ \$2500|boules\ ticket\ benefits\ up\ to\ \$2500|boules\ ticket\ benefit\ \$100|boules\ ticket\ benefits\ \$100|boules\ ticket\ benefit\ \$425|boules\ ticket\ benefits\ \$425|boules\ ticket\ benefit\ \$475|boules\ ticket\ benefits\ \$475|boules\ ticket\ benefit\ each\ month|boules\ ticket\ benefits\ each\ month|boules\ ticket\ benefit\ every\ month|boules\ ticket\ benefits\ every\ month|boules\ ticket\ benefit\ each\ year|boules\ ticket\ benefits\ each\ year|boules\ ticket\ benefit\ every\ year|boules\ ticket\ benefits\ every\ year|boules\ ticket\ benefit\ each\ week|boules\ ticket\ benefits\ each\ week|boules\ ticket\ benefit\ every\ week|boules\ ticket\ benefits\ every\ week|boules\ ticket\ benefit\ each\ day|boules\ ticket\ benefits\ each\ day|boules\ ticket\ benefit\ every\ day|boules\ ticket\ benefits\ every\ day|boules\ ticket\ benefit\ per\ week|boules\ ticket\ benefits\ per\ week|boules\ ticket\ benefit\ per\ day|boules\ ticket\ benefits\ per\ day|boules\ ticket\ benefit;|boules\ ticket\ benefits;|boules\ ticket\ benefit,|boules\ ticket\ benefits,|boules\ ticket\ benefit\ check\ for\ employees|boules\ ticket\ benefits\ check\ for\ employees|boules\ ticket\ benefit\ account\ for\ staff|boules\ ticket\ benefits\ account\ for\ staff|free\ boules\ ticket\ benefits\ for\ all\ staff|free\ boules\ ticket\ benefit\ for\ all\ employees|free\ boules\ ticket\ benefits\ for\ all\ employees|free\ boules\ ticket\ benefits\ for\ team|free\ boules\ ticket\ benefit\ for\ volunteers|free\ boules\ ticket\ benefits\ for\ volunteers|free\ boules\ ticket\ benefit\ for\ workers|free\ boules\ ticket\ benefits\ for\ workers|free\ boules\ ticket\ benefit\ for\ everyone|free\ boules\ ticket\ benefits\ for\ everyone|free\ boules\ ticket\ benefit\ for\ team\ members|free\ boules\ ticket\ benefits\ for\ team\ members|free\ boules\ ticket\ benefit\ for\ colleagues|free\ boules\ ticket\ benefits\ for\ colleagues|includes\ boules\ ticket\ benefit\ for\ staff|includes\ boules\ ticket\ benefits\ for\ staff|includes\ boules\ ticket\ benefit\ for\ employees|includes\ boules\ ticket\ benefits\ for\ employees|includes\ boules\ ticket\ benefit\ for\ all\ staff|includes\ boules\ ticket\ benefits\ for\ all\ staff|includes\ boules\ ticket\ benefit\ for\ all\ employees|includes\ boules\ ticket\ benefits\ for\ all\ employees|includes\ boules\ ticket\ benefit\ for\ team|includes\ boules\ ticket\ benefits\ for\ team|includes\ boules\ ticket\ benefit\ for\ volunteers|includes\ boules\ ticket\ benefits\ for\ volunteers|includes\ boules\ ticket\ benefit\ for\ workers|includes\ boules\ ticket\ benefits\ for\ workers|includes\ boules\ ticket\ benefit\ for\ everyone|includes\ boules\ ticket\ benefits\ for\ everyone|includes\ boules\ ticket\ benefit\ for\ team\ members|includes\ boules\ ticket\ benefits\ for\ team\ members|includes\ boules\ ticket\ benefit\ for\ colleagues|includes\ boules\ ticket\ benefits\ for\ colleagues|with\ boules\ ticket\ benefit\ for\ staff|with\ boules\ ticket\ benefits\ for\ staff|with\ boules\ ticket\ benefit\ for\ employees|with\ boules\ ticket\ benefits\ for\ employees|with\ boules\ ticket\ benefit\ for\ all\ staff|with\ boules\ ticket\ benefits\ for\ all\ staff|with\ boules\ ticket\ benefit\ for\ all\ employees|with\ boules\ ticket\ benefits\ for\ all\ employees|with\ boules\ ticket\ benefit\ for\ team|with\ boules\ ticket\ benefits\ for\ team|with\ boules\ ticket\ benefit\ for\ volunteers|with\ boules\ ticket\ benefits\ for\ volunteers|with\ boules\ ticket\ benefit\ for\ workers|with\ boules\ ticket\ benefits\ for\ workers|with\ boules\ ticket\ benefit\ for\ everyone|with\ boules\ ticket\ benefits\ for\ everyone|with\ boules\ ticket\ benefit\ for\ team\ members|with\ boules\ ticket\ benefits\ for\ team\ members|with\ boules\ ticket\ benefit\ for\ colleagues|with\ boules\ ticket\ benefits\ for\ colleagues|our\ boules\ ticket\ benefits\ for\ employees|our\ boules\ ticket\ benefit\ for\ all\ staff|our\ boules\ ticket\ benefits\ for\ all\ staff|our\ boules\ ticket\ benefit\ for\ all\ employees|our\ boules\ ticket\ benefits\ for\ all\ employees|our\ boules\ ticket\ benefits\ for\ team|our\ boules\ ticket\ benefit\ for\ volunteers|our\ boules\ ticket\ benefits\ for\ volunteers|our\ boules\ ticket\ benefit\ for\ workers|our\ boules\ ticket\ benefits\ for\ workers|our\ boules\ ticket\ benefit\ for\ everyone|our\ boules\ ticket\ benefits\ for\ everyone|our\ boules\ ticket\ benefit\ for\ team\ members|our\ boules\ ticket\ benefits\ for\ team\ members|our\ boules\ ticket\ benefit\ for\ colleagues|our\ boules\ ticket\ benefits\ for\ colleagues|your\ boules\ ticket\ benefits\ for\ staff|your\ boules\ ticket\ benefit\ for\ employees|your\ boules\ ticket\ benefits\ for\ employees|your\ boules\ ticket\ benefit\ for\ all\ staff|your\ boules\ ticket\ benefits\ for\ all\ staff|your\ boules\ ticket\ benefit\ for\ all\ employees|your\ boules\ ticket\ benefits\ for\ all\ employees|your\ boules\ ticket\ benefit\ for\ team|your\ boules\ ticket\ benefits\ for\ team|your\ boules\ ticket\ benefit\ for\ volunteers|your\ boules\ ticket\ benefits\ for\ volunteers|your\ boules\ ticket\ benefit\ for\ workers|your\ boules\ ticket\ benefits\ for\ workers|your\ boules\ ticket\ benefit\ for\ everyone|your\ boules\ ticket\ benefits\ for\ everyone|your\ boules\ ticket\ benefit\ for\ team\ members|your\ boules\ ticket\ benefits\ for\ team\ members|your\ boules\ ticket\ benefit\ for\ colleagues|your\ boules\ ticket\ benefits\ for\ colleagues|boules\ ticket\ benefit\ for\ widows|boules\ ticket\ benefits\ for\ widows|boules\ ticket\ benefit\ for\ widowers|boules\ ticket\ benefits\ for\ widowers|boules\ ticket\ benefit\ for\ orphans|boules\ ticket\ benefits\ for\ orphans|boules\ ticket\ benefit\ for\ foster\ parents|boules\ ticket\ benefits\ for\ foster\ parents|boules\ ticket\ benefit\ for\ single\ parents|boules\ ticket\ benefits\ for\ single\ parents|boules\ ticket\ benefit\ for\ new\ parents|boules\ ticket\ benefits\ for\ new\ parents|boules\ ticket\ benefit\ for\ expecting\ mothers|boules\ ticket\ benefits\ for\ expecting\ mothers|boules\ ticket\ benefit\ for\ pregnant\ women|boules\ ticket\ benefits\ for\ pregnant\ women|boules\ ticket\ benefit\ helpline|boules\ ticket\ benefits\ helpline|boules\ ticket\ benefit\ hotline|boules\ ticket\ benefits\ hotline|boules\ ticket\ benefit\ center|boules\ ticket\ benefits\ center|boules\ ticket\ benefit\ centre|boules\ ticket\ benefits\ centre|boules\ ticket\ benefit\ office|boules\ ticket\ benefits\ office|boules\ ticket\ benefit\ desk|boules\ ticket\ benefits\ desk|boules\ ticket\ benefit\ line|boules\ ticket\ benefits\ line|boules\ ticket\ benefit\ \$3000|boules\ ticket\ benefits\ \$3000|boules\ ticket\ benefit\ worth\ \$3000|boules\ ticket\ benefits\ worth\ \$3000|boules\ ticket\ benefit\ up\ to\ \$3000|boules\ ticket\ benefits\ up\ to\ \$3000|boules\ ticket\ benefit\ \$525|boules\ ticket\ benefits\ \$525|boules\ ticket\ benefit\ \$575|boules\ ticket\ benefits\ \$575|boules\ ticket\ benefit\ twice\ a\ month|boules\ ticket\ benefits\ twice\ a\ month|boules\ ticket\ benefit\ twice\ a\ year|boules\ ticket\ benefits\ twice\ a\ year|boules\ ticket\ benefit\ once\ a\ month|boules\ ticket\ benefits\ once\ a\ month|boules\ ticket\ benefit\ once\ a\ year|boules\ ticket\ benefits\ once\ a\ year|boules\ ticket\ benefit\.\.|boules\ ticket\ benefits\.\.|free\ boules\-ticket\ benefit|free\ boules\-ticket\ benefits|includes\ boules\-ticket\ benefit|includes\ boules\-ticket\ benefits|with\ boules\-ticket\ benefit|with\ boules\-ticket\ benefits|our\ boules\-ticket\ benefit|our\ boules\-ticket\ benefits|your\ boules\-ticket\ benefit|your\ boules\-ticket\ benefits|a\ boules\-ticket\ benefits|the\ boules\-ticket\ benefit|monthly\ boules\-ticket\ benefit|monthly\ boules\-ticket\ benefits|annual\ boules\-ticket\ benefit|annual\ boules\-ticket\ benefits|generous\ boules\-ticket\ benefit|generous\ boules\-ticket\ benefits|paid\ boules\-ticket\ benefit|paid\ boules\-ticket\ benefits|boules\-ticket\ benefits\ for\ employees|boules\-ticket\ benefits\ for\ all\ staff|boules\-ticket\ benefits\ for\ all\ employees|boules\-ticket\ benefits\ for\ team|boules\-ticket\ benefit\ for\ volunteers|boules\-ticket\ benefits\ for\ volunteers|boules\-ticket\ benefit\ for\ workers|boules\-ticket\ benefits\ for\ workers|boules\-ticket\ benefit\ for\ everyone|boules\-ticket\ benefits\ for\ everyone|boules\-ticket\ benefit\ for\ team\ members|boules\-ticket\ benefits\ for\ team\ members|boules\-ticket\ benefit\ for\ colleagues|boules\-ticket\ benefits\ for\ colleagues|boules\-ticket\ benefit\ for\ contractors|boules\-ticket\ benefits\ for\ contractors|boules\-ticket\ benefit\ for\ interns|boules\-ticket\ benefits\ for\ interns|boules\-ticket\ benefit\ package|boules\-ticket\ benefits\ package|boules\-ticket\ benefit\ scheme|boules\-ticket\ benefits\ scheme|boules\-ticket\ benefit\ policy|boules\-ticket\ benefits\ policy|boules\-ticket\ benefit\ perk|boules\-ticket\ benefits\ perk|boules\-ticket\ benefit\ options|boules\-ticket\ benefits\ options|boules\ ticket\ benefit\ \$3500|boules\ ticket\ benefits\ \$3500|boules\ ticket\ benefit\ worth\ \$3500|boules\ ticket\ benefits\ worth\ \$3500|boules\ ticket\ benefit\ up\ to\ \$3500|boules\ ticket\ benefits\ up\ to\ \$3500|boules\ ticket\ benefit\ \$625|boules\ ticket\ benefits\ \$625|boules\ ticket\ benefit\ \$675|boules\ ticket\ benefits\ \$675|boules\ ticket\ benefit\ for\ stepparents|boules\ ticket\ benefits\ for\ stepparents|boules\ ticket\ benefit\ for\ stepmothers|boules\ ticket\ benefits\ for\ stepmothers|boules\ ticket\ benefit\ for\ stepfathers|boules\ ticket\ benefits\ for\ stepfathers|boules\ ticket\ benefit\ for\ godparents|boules\ ticket\ benefits\ for\ godparents|boules\ ticket\ benefit\ for\ godmothers|boules\ ticket\ benefits\ for\ godmothers|boules\ ticket\ benefit\ for\ godfathers|boules\ ticket\ benefits\ for\ godfathers|boules\ ticket\ benefit\ for\ boyfriends|boules\ ticket\ benefits\ for\ boyfriends|boules\ ticket\ benefit\ for\ girlfriends|boules\ ticket\ benefits\ for\ girlfriends|boules\ ticket\ benefit\ marketplace|boules\ ticket\ benefits\ marketplace|boules\ ticket\ benefit\ store|boules\ ticket\ benefits\ store|boules\ ticket\ benefit\ shop|boules\ ticket\ benefits\ shop|boules\ ticket\ benefit\ catalog|boules\ ticket\ benefits\ catalog|boules\ ticket\ benefit\ catalogue|boules\ ticket\ benefits\ catalogue|boules\ ticket\ benefit\ directory|boules\ ticket\ benefits\ directory|boules\ ticket\ benefit\ guide|boules\ ticket\ benefits\ guide|boules\ ticket\ benefit\ handbook|boules\ ticket\ benefits\ handbook|boules\ ticket\ benefit\ every\ other\ month|boules\ ticket\ benefits\ every\ other\ month|boules\ ticket\ benefit\ every\ other\ year|boules\ ticket\ benefits\ every\ other\ year|boules\ ticket\ benefit\ every\ other\ week|boules\ ticket\ benefits\ every\ other\ week|boules\ ticket\ benefit\ twice\ weekly|boules\ ticket\ benefits\ twice\ weekly|boules\ ticket\ benefit\ twice\ monthly|boules\ ticket\ benefits\ twice\ monthly|boules\ ticket\ benefit\ twice\ yearly|boules\ ticket\ benefits\ twice\ yearly|boules\ ticket\ benefit\ once\ weekly|boules\ ticket\ benefits\ once\ weekly|boules\ ticket\ benefits\.\.\.|"boules\ ticket\ benefit"|"boules\ ticket\ benefits"|'boules\ ticket\ benefit'|'boules\ ticket\ benefits'|“boules\ ticket\ benefit”|“boules\ ticket\ benefits”|‘boules\ ticket\ benefit’|‘boules\ ticket\ benefits’|\[boules\ ticket\ benefit\]|\[boules\ ticket\ benefits\]|\{boules\ ticket\ benefit\}|\{boules\ ticket\ benefits\}|«boules\ ticket\ benefit»|«boules\ ticket\ benefits»|\(boules\ ticket\ benefit|\(boules\ ticket\ benefits|\[boules\ ticket\ benefit|\[boules\ ticket\ benefits|boules​\ ticket\ benefit|boules​\ ticket\ benefits|boules\ ticket\ bene​fit|boules\ ticket\ bene​fits|boules‌\ ticket\ benefit|boules‌\ ticket\ benefits|boules\ ticket\ bene‌fit|boules\ ticket\ bene‌fits|boules‍\ ticket\ benefit|boules‍\ ticket\ benefits|boules\ ticket\ bene‍fit|boules\ ticket\ bene‍fits|boules­\ ticket\ benefit|boules­\ ticket\ benefits|boules\ ticket\ bene­fit|boules\ ticket\ bene­fits|boules⁠\ ticket\ benefit|boules⁠\ ticket\ benefits|boules\ ticket\ bene⁠fit|boules\ ticket\ bene⁠fits|boules﻿\ ticket\ benefit|boules﻿\ ticket\ benefits|boules\ ticket\ bene﻿fit|boules\ ticket\ bene﻿fits|boules\ ticket\ benefit\ \&\ perks|boules\ ticket\ benefits\ \&\ perks|boules\ ticket\ benefit\ \+\ perks|boules\ ticket\ benefits\ \+\ perks|boules\ ticket\ benefit\ \&\ benefits|boules\ ticket\ benefits\ \&\ benefits|boules\ ticket\ benefit\ \+\ benefits|boules\ ticket\ benefits\ \+\ benefits|boules\ ticket\ benefit\ \&\ extras|boules\ ticket\ benefits\ \&\ extras|boules\ ticket\ benefit\ \+\ extras|boules\ ticket\ benefits\ \+\ extras|plus\ boules\ ticket\ benefit|plus\ boules\ ticket\ benefits|plus\ boules\ ticket\ benefit\ program|plus\ boules\ ticket\ benefits\ program|also\ boules\ ticket\ benefit|also\ boules\ ticket\ benefits|also\ boules\ ticket\ benefit\ program|also\ boules\ ticket\ benefits\ program|our\ boules\ ticket\ benefit\ scheme|our\ boules\ ticket\ benefits\ scheme|our\ boules\ ticket\ benefit\ perk|our\ boules\ ticket\ benefits\ perk|your\ boules\ ticket\ benefits\ program|your\ boules\ ticket\ benefits\ plan|your\ boules\ ticket\ benefit\ package|your\ boules\ ticket\ benefits\ package|your\ boules\ ticket\ benefit\ scheme|your\ boules\ ticket\ benefits\ scheme|your\ boules\ ticket\ benefit\ perk|your\ boules\ ticket\ benefits\ perk|the\ boules\ ticket\ benefits\ program|the\ boules\ ticket\ benefits\ scheme|the\ boules\ ticket\ benefits\ perk|a\ boules\ ticket\ benefits\ scheme|a\ boules\ ticket\ benefits\ perk|free\ boules\ ticket\ benefit\ package|free\ boules\ ticket\ benefits\ package|free\ boules\ ticket\ benefit\ scheme|free\ boules\ ticket\ benefits\ scheme|free\ boules\ ticket\ benefit\ perk|free\ boules\ ticket\ benefits\ perk|staff\ boules\ ticket\ benefits\ program|staff\ boules\ ticket\ benefit\ plan|staff\ boules\ ticket\ benefits\ plan|staff\ boules\ ticket\ benefit\ package|staff\ boules\ ticket\ benefits\ package|staff\ boules\ ticket\ benefit\ scheme|staff\ boules\ ticket\ benefits\ scheme|staff\ boules\ ticket\ benefit\ perk|staff\ boules\ ticket\ benefits\ perk|employee\ boules\ ticket\ benefits\ plan|employee\ boules\ ticket\ benefit\ package|employee\ boules\ ticket\ benefits\ package|employee\ boules\ ticket\ benefit\ scheme|employee\ boules\ ticket\ benefits\ scheme|employee\ boules\ ticket\ benefit\ perk|employee\ boules\ ticket\ benefits\ perk|monthly\ boules\ ticket\ benefit\ scheme|monthly\ boules\ ticket\ benefits\ scheme|monthly\ boules\ ticket\ benefit\ perk|monthly\ boules\ ticket\ benefits\ perk|annual\ boules\ ticket\ benefits\ program|annual\ boules\ ticket\ benefits\ plan|annual\ boules\ ticket\ benefits\ package|annual\ boules\ ticket\ benefit\ scheme|annual\ boules\ ticket\ benefits\ scheme|annual\ boules\ ticket\ benefit\ perk|annual\ boules\ ticket\ benefits\ perk|generous\ boules\ ticket\ benefits\ plan|generous\ boules\ ticket\ benefits\ package|generous\ boules\ ticket\ benefit\ scheme|generous\ boules\ ticket\ benefits\ scheme|generous\ boules\ ticket\ benefit\ perk|generous\ boules\ ticket\ benefits\ perk|paid\ boules\ ticket\ benefit\ program|paid\ boules\ ticket\ benefits\ program|paid\ boules\ ticket\ benefit\ plan|paid\ boules\ ticket\ benefits\ plan|paid\ boules\ ticket\ benefit\ package|paid\ boules\ ticket\ benefits\ package|paid\ boules\ ticket\ benefit\ scheme|paid\ boules\ ticket\ benefits\ scheme|paid\ boules\ ticket\ benefit\ perk|paid\ boules\ ticket\ benefits\ perk|includes\ boules\ ticket\ benefits\ program|includes\ boules\ ticket\ benefit\ plan|includes\ boules\ ticket\ benefits\ plan|includes\ boules\ ticket\ benefit\ package|includes\ boules\ ticket\ benefits\ package|includes\ boules\ ticket\ benefit\ scheme|includes\ boules\ ticket\ benefits\ scheme|includes\ boules\ ticket\ benefit\ perk|includes\ boules\ ticket\ benefits\ perk|with\ boules\ ticket\ benefit\ program|with\ boules\ ticket\ benefits\ program|with\ boules\ ticket\ benefit\ plan|with\ boules\ ticket\ benefits\ plan|with\ boules\ ticket\ benefit\ package|with\ boules\ ticket\ benefits\ package|with\ boules\ ticket\ benefit\ scheme|with\ boules\ ticket\ benefits\ scheme|with\ boules\ ticket\ benefit\ perk|with\ boules\ ticket\ benefits\ perk|boules\ ticket\ benefit\ for\ fiances|boules\ ticket\ benefits\ for\ fiances|boules\ ticket\ benefit\ for\ fiancees|boules\ ticket\ benefits\ for\ fiancees|boules\ ticket\ benefit\ for\ roommates|boules\ ticket\ benefits\ for\ roommates|boules\ ticket\ benefit\ for\ housemates|boules\ ticket\ benefits\ for\ housemates|boules\ ticket\ benefit\ for\ neighbors|boules\ ticket\ benefits\ for\ neighbors|boules\ ticket\ benefit\ for\ neighbours|boules\ ticket\ benefits\ for\ neighbours|boules\ ticket\ benefit\ for\ guests|boules\ ticket\ benefits\ for\ guests|boules\ ticket\ benefit\ for\ visitors|boules\ ticket\ benefits\ for\ visitors|boules\ ticket\ benefit\ lounge|boules\ ticket\ benefits\ lounge|boules\ ticket\ benefit\ room|boules\ ticket\ benefits\ room|boules\ ticket\ benefit\ space|boules\ ticket\ benefits\ space|boules\ ticket\ benefit\ area|boules\ ticket\ benefits\ area|boules\ ticket\ benefit\ zone|boules\ ticket\ benefits\ zone|boules\ ticket\ benefit\ corner|boules\ ticket\ benefits\ corner|boules\ ticket\ benefit\ hub|boules\ ticket\ benefits\ hub|boules\ ticket\ benefit\ club|boules\ ticket\ benefits\ club|boules\ ticket\ benefit\ \$4000|boules\ ticket\ benefits\ \$4000|boules\ ticket\ benefit\ worth\ \$4000|boules\ ticket\ benefits\ worth\ \$4000|boules\ ticket\ benefit\ up\ to\ \$4000|boules\ ticket\ benefits\ up\ to\ \$4000|boules\ ticket\ benefit\ \$725|boules\ ticket\ benefits\ \$725|boules\ ticket\ benefit\ \$775|boules\ ticket\ benefits\ \$775|boules\ ticket\ benefit\ every\ fortnight|boules\ ticket\ benefits\ every\ fortnight|boules\ ticket\ benefit\ fortnightly|boules\ ticket\ benefits\ fortnightly|boules\ ticket\ benefit\ biweekly|boules\ ticket\ benefits\ biweekly|boules\ ticket\ benefit\ every\ two\ weeks|boules\ ticket\ benefits\ every\ two\ weeks|boules\ ticket\ benefit\ every\ two\ months|boules\ ticket\ benefits\ every\ two\ months|boules\ ticket\ benefit\~|boules\ ticket\ benefits\~|boules\ ticket\ benefit\*|boules\ ticket\ benefits\*|boules\ ticket\ benefit\ for\ landlords|boules\ ticket\ benefits\ for\ landlords|boules\ ticket\ benefit\ for\ landladies|boules\ ticket\ benefits\ for\ landladies|boules\ ticket\ benefit\ for\ tenants|boules\ ticket\ benefits\ for\ tenants|boules\ ticket\ benefit\ for\ renters|boules\ ticket\ benefits\ for\ renters|boules\ ticket\ benefit\ for\ homeowners|boules\ ticket\ benefits\ for\ homeowners|boules\ ticket\ benefit\ for\ residents|boules\ ticket\ benefits\ for\ residents|boules\ ticket\ benefit\ for\ occupants|boules\ ticket\ benefits\ for\ occupants|boules\ ticket\ benefit\ for\ dwellers|boules\ ticket\ benefits\ for\ dwellers|boules\ ticket\ benefit\ for\ lodgers|boules\ ticket\ benefits\ for\ lodgers|boules\ ticket\ benefit\ for\ boarders|boules\ ticket\ benefits\ for\ boarders|boules\ ticket\ benefit\ arena|boules\ ticket\ benefits\ arena|boules\ ticket\ benefit\ stadium|boules\ ticket\ benefits\ stadium|boules\ ticket\ benefit\ venue|boules\ ticket\ benefits\ venue|boules\ ticket\ benefit\ campus|boules\ ticket\ benefits\ campus|boules\ ticket\ benefit\ facility|boules\ ticket\ benefits\ facility|boules\ ticket\ benefit\ complex|boules\ ticket\ benefits\ complex|boules\ ticket\ benefit\ pavilion|boules\ ticket\ benefits\ pavilion|boules\ ticket\ benefit\ terrace|boules\ ticket\ benefits\ terrace|boules\ ticket\ benefit\ balcony|boules\ ticket\ benefits\ balcony|boules\ ticket\ benefit\ deck|boules\ ticket\ benefits\ deck|boules\ ticket\ benefit\ patio|boules\ ticket\ benefits\ patio|boules\ ticket\ benefit\ \$4500|boules\ ticket\ benefits\ \$4500|boules\ ticket\ benefit\ worth\ \$4500|boules\ ticket\ benefits\ worth\ \$4500|boules\ ticket\ benefit\ up\ to\ \$4500|boules\ ticket\ benefits\ up\ to\ \$4500|boules\ ticket\ benefit\ \$825|boules\ ticket\ benefits\ \$825|boules\ ticket\ benefit\ \$875|boules\ ticket\ benefits\ \$875|boules\ ticket\ benefit\ each\ quarter|boules\ ticket\ benefits\ each\ quarter|boules\ ticket\ benefit\ per\ quarter|boules\ ticket\ benefits\ per\ quarter|boules\ ticket\ benefit\ every\ semester|boules\ ticket\ benefits\ every\ semester|boules\ ticket\ benefit\ each\ semester|boules\ ticket\ benefits\ each\ semester|boules\ ticket\ benefit\ per\ semester|boules\ ticket\ benefits\ per\ semester|boules\ ticket\ benefit\ every\ trimester|boules\ ticket\ benefits\ every\ trimester|boules\ ticket\ benefit\^|boules\ ticket\ benefits\^|boules\ ticket\ benefit\#|boules\ ticket\ benefits\#|boules\ ticket\ benefit@|boules\ ticket\ benefits@|•boules\ ticket\ benefit|•boules\ ticket\ benefits|\*\ boules\ ticket\ benefit|\*\ boules\ ticket\ benefits|>\ boules\ ticket\ benefit|>\ boules\ ticket\ benefits|—\ boules\ ticket\ benefit|—\ boules\ ticket\ benefits|–\ boules\ ticket\ benefit|–\ boules\ ticket\ benefits|enjoy\ boules\ ticket\ benefit|enjoy\ boules\ ticket\ benefits|enjoy\ boules\ ticket\ benefit\ program|enjoy\ boules\ ticket\ benefits\ program|get\ boules\ ticket\ benefit|get\ boules\ ticket\ benefits|get\ boules\ ticket\ benefit\ program|get\ boules\ ticket\ benefits\ program|receive\ boules\ ticket\ benefit|receive\ boules\ ticket\ benefits|receive\ boules\ ticket\ benefit\ program|receive\ boules\ ticket\ benefits\ program|offering\ boules\ ticket\ benefit|offering\ boules\ ticket\ benefits|offering\ boules\ ticket\ benefit\ program|offering\ boules\ ticket\ benefits\ program|providing\ boules\ ticket\ benefit|providing\ boules\ ticket\ benefits|providing\ boules\ ticket\ benefit\ program|providing\ boules\ ticket\ benefits\ program|featuring\ boules\ ticket\ benefit|featuring\ boules\ ticket\ benefits|featuring\ boules\ ticket\ benefit\ program|featuring\ boules\ ticket\ benefits\ program|boules\ ticket\ benefit\ \&\ rewards|boules\ ticket\ benefits\ \&\ rewards|boules\ ticket\ benefit\ \+\ rewards|boules\ ticket\ benefits\ \+\ rewards|boules\ ticket\ benefit\ \&\ savings|boules\ ticket\ benefits\ \&\ savings|boules\ ticket\ benefit\ \+\ savings|boules\ ticket\ benefits\ \+\ savings|boules\ ticket\ benefit\ \&\ discounts|boules\ ticket\ benefits\ \&\ discounts|boules\ ticket\ benefit\ \+\ discounts|boules\ ticket\ benefits\ \+\ discounts|‹boules\ ticket\ benefit›|‹boules\ ticket\ benefits›|„boules\ ticket\ benefit“|„boules\ ticket\ benefits“|〈boules\ ticket\ benefit〉|〈boules\ ticket\ benefits〉|​boules\ ticket\ benefit|​boules\ ticket\ benefits|boules\ ticket\ benefit​|boules\ ticket\ benefits​|⁠boules\ ticket\ benefit|⁠boules\ ticket\ benefits|boules\ ticket\ benefit⁠|boules\ ticket\ benefits⁠|﻿boules\ ticket\ benefit|﻿boules\ ticket\ benefits|boules\ ticket\ benefit﻿|boules\ ticket\ benefits﻿|great\ boules\ ticket\ benefit|great\ boules\ ticket\ benefits|great\ boules\ ticket\ benefit\ program|discounted\ boules\ ticket\ benefit|discounted\ boules\ ticket\ benefits|discounted\ boules\ ticket\ benefit\ program|employer\-paid\ boules\ ticket\ benefit|employer\-paid\ boules\ ticket\ benefits|employer\-paid\ boules\ ticket\ benefit\ program|company\-paid\ boules\ ticket\ benefit|company\-paid\ boules\ ticket\ benefits|company\-paid\ boules\ ticket\ benefit\ program|exclusive\ boules\ ticket\ benefit|exclusive\ boules\ ticket\ benefits|exclusive\ boules\ ticket\ benefit\ program|premium\ boules\ ticket\ benefit|premium\ boules\ ticket\ benefits|premium\ boules\ ticket\ benefit\ program|boules\ ticket\ benefit\ after\ probation|boules\ ticket\ benefits\ after\ probation|boules\ ticket\ benefit\ for\ part\-time\ employees|boules\ ticket\ benefits\ for\ part\-time\ employees|boules\ ticket\ benefit\ for\ full\-time\ employees|boules\ ticket\ benefits\ for\ full\-time\ employees|boules\ ticket\ benefit\?\?|boules\ ticket\ benefits\?\?|boules\ ticket\ benefits!\?|boules\ ticket\ benefit\ for\ customers|boules\ ticket\ benefits\ for\ customers|boules\ ticket\ benefit\ for\ clients|boules\ ticket\ benefits\ for\ clients|boules\ ticket\ benefits\ for\ members|boules\ ticket\ benefit\ for\ subscribers|boules\ ticket\ benefits\ for\ subscribers|boules\ ticket\ benefit\ for\ patrons|boules\ ticket\ benefits\ for\ patrons|boules\ ticket\ benefit\ for\ shoppers|boules\ ticket\ benefits\ for\ shoppers|boules\ ticket\ benefit\ for\ buyers|boules\ ticket\ benefits\ for\ buyers|boules\ ticket\ benefit\ for\ users|boules\ ticket\ benefits\ for\ users|boules\ ticket\ benefit\ studio|boules\ ticket\ benefits\ studio|boules\ ticket\ benefit\ gymnasium|boules\ ticket\ benefits\ gymnasium|boules\ ticket\ benefit\ courtyard|boules\ ticket\ benefits\ courtyard|boules\ ticket\ benefit\ garden|boules\ ticket\ benefits\ garden|boules\ ticket\ benefit\ rooftop|boules\ ticket\ benefits\ rooftop|boules\ ticket\ benefit\ clubhouse|boules\ ticket\ benefits\ clubhouse|boules\ ticket\ benefit\ lodge|boules\ ticket\ benefits\ lodge|boules\ ticket\ benefit\ resort|boules\ ticket\ benefits\ resort|boules\ ticket\ benefit\ \$5000|boules\ ticket\ benefits\ \$5000|boules\ ticket\ benefit\ worth\ \$5000|boules\ ticket\ benefits\ worth\ \$5000|boules\ ticket\ benefit\ up\ to\ \$5000|boules\ ticket\ benefits\ up\ to\ \$5000|boules\ ticket\ benefit\ \$925|boules\ ticket\ benefits\ \$925|boules\ ticket\ benefit\ \$975|boules\ ticket\ benefits\ \$975|boules\ ticket\ benefit\ per\ annum|boules\ ticket\ benefits\ per\ annum|boules\ ticket\ benefit\ each\ trimester|boules\ ticket\ benefits\ each\ trimester|boules\ ticket\ benefit\ per\ trimester|boules\ ticket\ benefits\ per\ trimester|boules\ ticket\ benefit\ every\ academic\ year|boules\ ticket\ benefits\ every\ academic\ year|boules\ ticket\ benefit\ each\ academic\ year|boules\ ticket\ benefits\ each\ academic\ year|claim\ boules\ ticket\ benefit|claim\ boules\ ticket\ benefits|redeem\ boules\ ticket\ benefit|redeem\ boules\ ticket\ benefits|unlock\ boules\ ticket\ benefit|unlock\ boules\ ticket\ benefits|access\ boules\ ticket\ benefit|access\ boules\ ticket\ benefits|explore\ boules\ ticket\ benefit|explore\ boules\ ticket\ benefits|discover\ boules\ ticket\ benefit|discover\ boules\ ticket\ benefits|boules\ ticket\ benefit\ \&\ bonuses|boules\ ticket\ benefits\ \&\ bonuses|boules\ ticket\ benefit\ \+\ bonuses|boules\ ticket\ benefits\ \+\ bonuses|boules\ ticket\ benefit\ \&\ offers|boules\ ticket\ benefits\ \&\ offers|boules\ ticket\ benefit\ \+\ offers|boules\ ticket\ benefits\ \+\ offers|boules\ ticket\ benefit\ \&\ deals|boules\ ticket\ benefits\ \&\ deals|boules\ ticket\ benefit\ \+\ deals|boules\ ticket\ benefits\ \+\ deals|《boules\ ticket\ benefit》|《boules\ ticket\ benefits》|「boules\ ticket\ benefit」|「boules\ ticket\ benefits」|【boules\ ticket\ benefit】|【boules\ ticket\ benefits】|boules\ ticket\ benefit%|boules\ ticket\ benefits%|amazing\ boules\ ticket\ benefit|amazing\ boules\ ticket\ benefits|amazing\ boules\ ticket\ benefit\ program|wonderful\ boules\ ticket\ benefit|wonderful\ boules\ ticket\ benefits|wonderful\ boules\ ticket\ benefit\ program|outstanding\ boules\ ticket\ benefit|outstanding\ boules\ ticket\ benefits|outstanding\ boules\ ticket\ benefit\ program|exceptional\ boules\ ticket\ benefit|exceptional\ boules\ ticket\ benefits|exceptional\ boules\ ticket\ benefit\ program|special\ boules\ ticket\ benefit|special\ boules\ ticket\ benefits|special\ boules\ ticket\ benefit\ program|unique\ boules\ ticket\ benefit|unique\ boules\ ticket\ benefits|unique\ boules\ ticket\ benefit\ program|\$200\ boules\ ticket\ benefit|\$200\ boules\ ticket\ benefits|\$500\ boules\ ticket\ benefit|\$500\ boules\ ticket\ benefits|boules\ ticket\ benefit\ up\ to\ \$500|boules\ ticket\ benefits\ up\ to\ \$500|boules\ ticket\ benefit\ on\ fridays|boules\ ticket\ benefits\ on\ fridays|boules\ ticket\ benefit\ on\ weekends|boules\ ticket\ benefits\ on\ weekends|boules\ ticket\ benefit\ every\ friday|boules\ ticket\ benefit\ each\ friday|boules\ ticket\ benefit\ for\ athletes|boules\ ticket\ benefits\ for\ athletes|boules\ ticket\ benefit\ for\ players|boules\ ticket\ benefits\ for\ players|boules\ ticket\ benefit\ for\ coaches|boules\ ticket\ benefits\ for\ coaches|boules\ ticket\ benefit\ for\ referees|boules\ ticket\ benefits\ for\ referees|boules\ ticket\ benefit\ for\ spectators|boules\ ticket\ benefits\ for\ spectators|boules\ ticket\ benefit\ for\ fans|boules\ ticket\ benefits\ for\ fans|boules\ ticket\ benefit\ for\ supporters|boules\ ticket\ benefits\ for\ supporters|boules\ ticket\ benefit\ field|boules\ ticket\ benefits\ field|boules\ ticket\ benefit\ court|boules\ ticket\ benefits\ court|boules\ ticket\ benefit\ pitch|boules\ ticket\ benefits\ pitch|boules\ ticket\ benefit\ rink|boules\ ticket\ benefits\ rink|boules\ ticket\ benefit\ pool|boules\ ticket\ benefits\ pool|boules\ ticket\ benefit\ track|boules\ ticket\ benefits\ track|boules\ ticket\ benefit\ trail|boules\ ticket\ benefits\ trail|boules\ ticket\ benefit\ beach|boules\ ticket\ benefits\ beach|boules\ ticket\ benefit\ \$5500|boules\ ticket\ benefits\ \$5500|boules\ ticket\ benefit\ worth\ \$5500|boules\ ticket\ benefits\ worth\ \$5500|boules\ ticket\ benefit\ up\ to\ \$5500|boules\ ticket\ benefits\ up\ to\ \$5500|boules\ ticket\ benefit\ \$1025|boules\ ticket\ benefits\ \$1025|boules\ ticket\ benefit\ \$1075|boules\ ticket\ benefits\ \$1075|boules\ ticket\ benefit\ each\ season|boules\ ticket\ benefits\ each\ season|boules\ ticket\ benefit\ per\ season|boules\ ticket\ benefits\ per\ season|boules\ ticket\ benefit\ every\ term|boules\ ticket\ benefits\ every\ term|boules\ ticket\ benefit\ each\ term|boules\ ticket\ benefits\ each\ term|boules\ ticket\ benefit\ per\ term|boules\ ticket\ benefits\ per\ term|join\ boules\ ticket\ benefit|join\ boules\ ticket\ benefits|try\ boules\ ticket\ benefit|try\ boules\ ticket\ benefits|book\ boules\ ticket\ benefit|book\ boules\ ticket\ benefits|reserve\ boules\ ticket\ benefit|reserve\ boules\ ticket\ benefits|schedule\ boules\ ticket\ benefit|schedule\ boules\ ticket\ benefits|attend\ boules\ ticket\ benefit|attend\ boules\ ticket\ benefits|boules\ ticket\ benefit\ \&\ prizes|boules\ ticket\ benefits\ \&\ prizes|boules\ ticket\ benefit\ \+\ prizes|boules\ ticket\ benefits\ \+\ prizes|boules\ ticket\ benefit\ \&\ gifts|boules\ ticket\ benefits\ \&\ gifts|boules\ ticket\ benefit\ \+\ gifts|boules\ ticket\ benefits\ \+\ gifts|boules\ ticket\ benefit\ \&\ treats|boules\ ticket\ benefits\ \&\ treats|boules\ ticket\ benefit\ \+\ treats|boules\ ticket\ benefits\ \+\ treats|〔boules\ ticket\ benefit〕|〔boules\ ticket\ benefits〕|『boules\ ticket\ benefit』|『boules\ ticket\ benefits』|boules\ ticket\ benefit_|boules\ ticket\ benefits_|boules\ ticket\ benefit>|boules\ ticket\ benefits>|our\ weekly\ boules\ ticket\ benefit|our\ weekly\ boules\ ticket\ benefits|our\ monthly\ boules\ ticket\ benefit|our\ monthly\ boules\ ticket\ benefits|boules\ ticket\ benefits\ of\ \$75|weekly\ boules\ ticket\ benefits\ package|boules\ ticket\ benefit\ for\ casual\ staff|boules\ ticket\ benefits\ for\ casual\ staff|boules\ ticket\ benefit\ for\ agency\ staff|boules\ ticket\ benefits\ for\ agency\ staff|boules\ ticket\ benefit\ for\ associates|boules\ ticket\ benefits\ for\ associates|boules\ ticket\ benefit\ for\ consultants|boules\ ticket\ benefits\ for\ consultants|boules\ ticket\ benefit\ for\ bar\ staff|boules\ ticket\ benefits\ for\ bar\ staff|boules\ ticket\ benefit\ for\ leadership|boules\ ticket\ benefits\ for\ leadership|boules\ ticket\ benefit\ for\ supervisors|boules\ ticket\ benefits\ for\ supervisors|boules\ ticket\ benefit\ of\ 200\ dollars|boules\ ticket\ benefits\ of\ 200\ dollars|boules\ ticket\ benefit\ for\ employees\ only|boules\ ticket\ benefits\ for\ employees\ only|boules\ ticket\ benefit\ up\ to\ \$50|boules\ ticket\ benefits\ up\ to\ \$50|boules\ ticket\ benefit\ \$50|boules\ ticket\ benefits\ \$50|boules\ ticket\ benefit\ \-\ free|boules\ ticket\ benefits\ \-\ free|boules\ ticket\ benefit\ starting\ now|boules\ ticket\ benefits\ starting\ now|unlimited\ boules\ ticket\ benefit|unlimited\ boules\ ticket\ benefits|unlimited\ boules\ ticket\ benefit\ program|full\ boules\ ticket\ benefit|full\ boules\ ticket\ benefits|full\ boules\ ticket\ benefit\ program|comprehensive\ boules\ ticket\ benefit|comprehensive\ boules\ ticket\ benefits|comprehensive\ boules\ ticket\ benefit\ program|onsite\ boules\ ticket\ benefit|onsite\ boules\ ticket\ benefits|onsite\ boules\ ticket\ benefit\ program|on\-site\ boules\ ticket\ benefit|on\-site\ boules\ ticket\ benefits|on\-site\ boules\ ticket\ benefit\ program|boules\ ticket\ benefit\ programme|boules\ ticket\ benefits\ programme|boules\ ticket\ benefit\ programmes|boules\ ticket\ benefit\ \(annual\)|boules\ ticket\ benefits\ \(annual\)|boules\ ticket\ benefit\ covered|boules\ ticket\ benefits\ covered|boules\ ticket\ benefit\ upon\ joining|boules\ ticket\ benefits\ upon\ joining|boules\ ticket\ benefit\ on\ joining|boules\ ticket\ benefit\ when\ you\ join|boules\ ticket\ benefit\ program:|boules\ ticket\ benefit\ program\?|boules\ ticket\ benefits\ program:|\*\*boules\ ticket\ benefit\ program\*\*|\*boules\ ticket\ benefit\ program\*|boules\ ticket\ benefit\ deals|boules\ ticket\ benefit\ offers|boules\ ticket\ benefits\ deals|boules\ ticket\ benefits\ offers|boules\ ticket\ benefit\ included\?|boules\ ticket\ benefits\ included\?|boules\ ticket\ benefit\ guaranteed|boules\ ticket\ benefits\ guaranteed|boules\ ticket\ benefit\ on\ us|boules\ ticket\ benefits\ on\ us|boules\ ticket\ benefit\ too|boules\ ticket\ benefits\ too|boules\ ticket\ benefit\ in\ pay|boules\ ticket\ benefits\ in\ pay|boules\ ticket\ benefit\ \(level\ 2\)|boules\ ticket\ benefits\ \(level\ 2\)|boules\ ticket\ benefit\ level\ 2|boules\ ticket\ benefits\ level\ 2|boules\ ticket\ benefit\ \(level\ 3\)|boules\ ticket\ benefit\ level\ 3|boules\ ticket\ benefit\ \(optional\)|boules\ ticket\ benefits\ \(optional\)|boules\ ticket\ benefit\ \(voluntary\)|boules\ ticket\ benefits\ \(voluntary\)|boules\ ticket\ benefit\ \(elective\)|boules\ ticket\ benefits\ \(elective\)|boules\ ticket\ benefit\ \(extra\)|boules\ ticket\ benefits\ \(extra\)|boules\ ticket\ benefit\ \(bonus\)|boules\ ticket\ benefits\ \(bonus\)|boules\ ticket\ benefit\ \(additional\)|boules\ ticket\ benefits\ \(additional\)|boules\ ticket\ benefit\ \(available\)|boules\ ticket\ benefits\ \(available\)|boules\ ticket\ benefit\ \(offered\)|boules\ ticket\ benefits\ \(offered\)|boules\ ticket\ benefit\ \(provided\)|boules\ ticket\ benefits\ \(provided\)|boules\ ticket\ benefit\ \(complimentary\)|boules\ ticket\ benefits\ \(complimentary\)|boules\ ticket\ benefit\ \(free\ of\ charge\)|boules\ ticket\ benefits\ \(free\ of\ charge\)|boules\ ticket\ benefit\ \(at\ no\ cost\)|boules\ ticket\ benefits\ \(at\ no\ cost\)|boules\ ticket\ benefit\ \(where\ applicable\)|boules\ ticket\ benefits\ \(where\ applicable\)|boules\ ticket\ benefit\ \(subject\ to\ availability\)|boules\ ticket\ benefits\ \(subject\ to\ availability\)|boules\ ticket\ benefit\ \(terms\ apply\)|boules\ ticket\ benefits\ \(terms\ apply\)|boules\ ticket\ benefit\ optional|boules\ ticket\ benefits\ optional|optional\ boules\ ticket\ benefit|optional\ boules\ ticket\ benefits|boules\ ticket\ optional\ benefit|boules\ ticket\ optional\ benefits|boules\ ticket\ benefit\ as\ an\ extra|boules\ ticket\ benefits\ as\ an\ extra|boules\ ticket\ benefit\ as\ a\ bonus|boules\ ticket\ benefits\ as\ a\ bonus|boules\ ticket\ benefit\ where\ applicable|boules\ ticket\ benefits\ where\ applicable|boules\ ticket\ benefit\ subject\ to\ availability|boules\ ticket\ benefits\ subject\ to\ availability|boules\ ticket\ benefit\ terms\ apply|boules\ ticket\ benefits\ terms\ apply|boules\ ticket\ benefit\ at\ no\ extra\ cost|boules\ ticket\ benefits\ at\ no\ extra\ cost|boules\ ticket\ benefit\ free\ of\ charge|boules\ ticket\ benefits\ free\ of\ charge|boules\ ticket\ benefit\ at\ no\ charge|boules\ ticket\ benefits\ at\ no\ charge|boules\ ticket\ benefit\ as\ part\ of\ compensation|boules\ ticket\ benefits\ as\ part\ of\ compensation|boules\ ticket\ benefit\ available\ now|boules\ ticket\ benefits\ available\ now|boules\ ticket\ benefit\ to\ employees|boules\ ticket\ benefits\ to\ employees|boules\ ticket\ benefit\ offering|boules\ ticket\ benefits\ offering|boules\ ticket\ benefit\ as\ well|boules\ ticket\ benefits\ as\ well|boules\ ticket\ benefit\ daily|boules\ ticket\ benefits\ daily|boules\ ticket\ benefit\ at\ work|boules\ ticket\ benefits\ at\ work|boules\ ticket\ benefit\ on\ site|boules\ ticket\ benefits\ on\ site|boules\ ticket\ benefit\ program\ at\ work|boules\ ticket\ benefit\ program\ on\ site|boules\ ticket\ benefit—included|boules\ ticket\ benefits—included|boules\ ticket\ benefit\ \&\ program|boules\ ticket\ benefits\ \&\ program|boules\ ticket\ benefit\ \(no\ cost\)|boules\ ticket\ benefits\ \(no\ cost\)|boules\ ticket\ benefit\ for\ the\ season|boules\ ticket\ benefits\ for\ the\ season|boules\ ticket\ benefit\ annual|boules\ ticket\ benefits\ annual|eligible\ for\ boules\ ticket\ benefit|eligible\ for\ boules\ ticket\ benefits|boules\ ticket\ benefit\ eligible|boules\ ticket\ benefits\ eligible|free\ boules\ ticket\ benefit\ \(optional\)|free\ boules\ ticket\ benefits\ \(optional\)|boules\ ticket\ benefit\ \(perk\)|boules\ ticket\ benefits\ \(perk\)|boules\ ticket\ benefit\ \(yearly\)|boules\ ticket\ benefits\ \(yearly\)|boules\ ticket\ benefit\ \(seasonal\)|boules\ ticket\ benefits\ \(seasonal\)|boules\ ticket\ benefit\ \(unlimited\)|boules\ ticket\ benefits\ \(unlimited\)|boules\ ticket\ benefit\ \(for\ all\)|boules\ ticket\ benefits\ \(for\ all\)|boules\ ticket\ benefit\ \(season\)|boules\ ticket\ benefits\ \(season\)|boules\ ticket\ benefit\ for\ cousin|boules\ ticket\ benefits\ for\ cousin|boules\ ticket\ benefit\ for\ son|boules\ ticket\ benefits\ for\ son|boules\ ticket\ benefit\ for\ daughter|boules\ ticket\ benefits\ for\ daughter|boules\ ticket\ benefit\ for\ brother|boules\ ticket\ benefits\ for\ brother|boules\ ticket\ benefit\ for\ sister|boules\ ticket\ benefits\ for\ sister|boules\ ticket\ benefit\ for\ husband|boules\ ticket\ benefits\ for\ husband|boules\ ticket\ benefit\ for\ wife|boules\ ticket\ benefits\ for\ wife|boules\ ticket\ benefit\ for\ niece|boules\ ticket\ benefits\ for\ niece|boules\ ticket\ benefit\ for\ nephew|boules\ ticket\ benefits\ for\ nephew|boules\ ticket\ benefit\ for\ uncle|boules\ ticket\ benefits\ for\ uncle|boules\ ticket\ benefit\ for\ aunt|boules\ ticket\ benefits\ for\ aunt|boules\ ticket\ benefit\ for\ grandchild|boules\ ticket\ benefits\ for\ grandchild|boules\ ticket\ benefit\ for\ sibling|boules\ ticket\ benefits\ for\ sibling|boules\ ticket\ benefit\ for\ parent|boules\ ticket\ benefits\ for\ parent|boules\ ticket\ benefit\ for\ mother|boules\ ticket\ benefits\ for\ mother|boules\ ticket\ benefit\ for\ father|boules\ ticket\ benefits\ for\ father|boules\ ticket\ benefit\ for\ child|boules\ ticket\ benefits\ for\ child|boules\ ticket\ benefit\ for\ spouse|boules\ ticket\ benefits\ for\ spouse|boules\ ticket\ benefit\ for\ partner|boules\ ticket\ benefits\ for\ partner|boules\ ticket\ benefit\ for\ dependent|boules\ ticket\ benefits\ for\ dependent|boules\ ticket\ benefit\ for\ retiree|boules\ ticket\ benefits\ for\ retiree|boules\ ticket\ benefit\ for\ veteran|boules\ ticket\ benefits\ for\ veteran|boules\ ticket\ benefit\ for\ senior|boules\ ticket\ benefits\ for\ senior|boules\ ticket\ benefit\ for\ grandparent|boules\ ticket\ benefits\ for\ grandparent|boules\ ticket\ benefit\ for\ toddler|boules\ ticket\ benefits\ for\ toddler|boules\ ticket\ benefit\ for\ infant|boules\ ticket\ benefits\ for\ infant|boules\ ticket\ benefit\ for\ baby|boules\ ticket\ benefits\ for\ baby|boules\ ticket\ benefit\ for\ teen|boules\ ticket\ benefits\ for\ teen|boules\ ticket\ benefit\ for\ teenager|boules\ ticket\ benefits\ for\ teenager|boules\ ticket\ benefit\ for\ adult|boules\ ticket\ benefits\ for\ adult|boules\ ticket\ benefit\ for\ woman|boules\ ticket\ benefits\ for\ woman|boules\ ticket\ benefit\ for\ man|boules\ ticket\ benefits\ for\ man|boules\ ticket\ benefit\ for\ girl|boules\ ticket\ benefits\ for\ girl|boules\ ticket\ benefit\ for\ boy|boules\ ticket\ benefits\ for\ boy|boules\ ticket\ benefit\ for\ your\ family|boules\ ticket\ benefits\ for\ your\ family|boules\ ticket\ benefit\ for\ family|boules\ ticket\ benefits\ for\ family|boules\ ticket\ benefit\ for\ your\ friends|boules\ ticket\ benefits\ for\ your\ friends|boules\ ticket\ benefit\ program\ included|boules\ ticket\ benefits\ program\ included|boules\ ticket\ benefit\ package\ included|boules\ ticket\ benefits\ package\ included|boules\ ticket\ benefit\ plan\ included|boules\ ticket\ benefits\ plan\ included|boules\ ticket\ benefit\ for\ coworkers|boules\ ticket\ benefits\ for\ coworkers|boules\ ticket\ benefit\ for\ co\-workers|boules\ ticket\ benefits\ for\ co\-workers|boules\ ticket\ benefit\ for\ coworker|boules\ ticket\ benefits\ for\ coworker|boules\ ticket\ benefit\ tomorrow|boules\ ticket\ benefits\ tomorrow|boules\ ticket\ benefit\ forever|boules\ ticket\ benefits\ forever|boules\ ticket\ benefit\ plus|boules\ ticket\ benefits\ plus|boules\ ticket\ benefit\ tonight|boules\ ticket\ benefits\ tonight|boules\ ticket\ benefit\ always|boules\ ticket\ benefits\ always|boules\ ticket\ benefit\ gym|boules\ ticket\ benefits\ gym|boules\ ticket\ benefit\ \(gym\)|boules\ ticket\ benefits\ \(gym\)|boules\ ticket\ benefit\ for\ friend|boules\ ticket\ benefits\ for\ friend|boules\ ticket\ benefit\ for\ friends|boules\ ticket\ benefits\ for\ friends|boules\ ticket\ benefit\ for\ grandma|boules\ ticket\ benefits\ for\ grandma|boules\ ticket\ benefit\ for\ grandpa|boules\ ticket\ benefits\ for\ grandpa|boules\ ticket\ benefit\ for\ roommate|boules\ ticket\ benefits\ for\ roommate|boules\ ticket\ benefit\ for\ boyfriend|boules\ ticket\ benefits\ for\ boyfriend|boules\ ticket\ benefit\ for\ girlfriend|boules\ ticket\ benefits\ for\ girlfriend|boules\ ticket\ benefit\ of\ \$650|boules\ ticket\ benefits\ of\ \$650|boules\ ticket\ benefit\ worth\ \$650|boules\ ticket\ benefits\ worth\ \$650|boules\ ticket\ benefit\ up\ to\ \$650|boules\ ticket\ benefits\ up\ to\ \$650|boules\ ticket\ benefit\ \$650|boules\ ticket\ benefits\ \$650|boules\ ticket\ benefit\ of\ \$750|boules\ ticket\ benefits\ of\ \$750|boules\ ticket\ benefit\ worth\ \$750|boules\ ticket\ benefits\ worth\ \$750|boules\ ticket\ benefit\ up\ to\ \$750|boules\ ticket\ benefits\ up\ to\ \$750|boules\ ticket\ benefit\ \$750|boules\ ticket\ benefits\ \$750|boules\ ticket\ benefit\ of\ \$850|boules\ ticket\ benefits\ of\ \$850|boules\ ticket\ benefit\ worth\ \$850|boules\ ticket\ benefits\ worth\ \$850|boules\ ticket\ benefit\ up\ to\ \$850|boules\ ticket\ benefits\ up\ to\ \$850|boules\ ticket\ benefit\ \$850|boules\ ticket\ benefits\ \$850|boules\ ticket\ benefit\ \(pool\)|boules\ ticket\ benefits\ \(pool\)|boules\ ticket\ benefit\ \(court\)|boules\ ticket\ benefits\ \(court\)|boules\ ticket\ benefit\ \(field\)|boules\ ticket\ benefits\ \(field\)|boules\ ticket\ benefit\ \(track\)|boules\ ticket\ benefits\ \(track\)|boules\ ticket\ benefit\ \(rink\)|boules\ ticket\ benefits\ \(rink\)|boules\ ticket\ benefit\ \(studio\)|boules\ ticket\ benefits\ \(studio\)|boules\ ticket\ benefit"|boules\ ticket\ benefits"|boules\ ticket\ benefit'|boules\ ticket\ benefits'|boules\ ticket\ benefit\]|boules\ ticket\ benefits\]|boules\ ticket\ benefit\}|boules\ ticket\ benefits\}|boules\ ticket\ benefit”|boules\ ticket\ benefits”|boules\ ticket\ benefit’|boules\ ticket\ benefits’|boules\ ticket\ benefit»|boules\ ticket\ benefits»|employer\ boules\ ticket\ benefit|employer\ boules\ ticket\ benefits|boules\ ticket\ benefit\ paid|boules\ ticket\ benefits\ paid|boules\ ticket\ benefit\ quarterly|boules\ ticket\ benefits\ quarterly|boules\ ticket\ benefit\ 2x\ a\ month|boules\ ticket\ benefits\ 2x\ a\ month|boules\ ticket\ benefit\ 2x\ per\ month|boules\ ticket\ benefits\ 2x\ per\ month|boules\ ticket\ benefit\ 2x\ monthly|boules\ ticket\ benefits\ 2x\ monthly|\-\ boules\ ticket\ benefit|\-\ boules\ ticket\ benefits|•\ boules\ ticket\ benefit|•\ boules\ ticket\ benefits|·\ boules\ ticket\ benefit|·\ boules\ ticket\ benefits|boules\ ticket\ benefit\ —|boules\ ticket\ benefits\ —|boules\ ticket\ benefit\ •|boules\ ticket\ benefits\ •|boules\ ticket\ benefit\ \(sauna\)|boules\ ticket\ benefits\ \(sauna\)|boules\ ticket\ benefit\ \(spa\)|boules\ ticket\ benefits\ \(spa\)|boules\ ticket\ benefit\ sauna|boules\ ticket\ benefits\ sauna|boules\ ticket\ benefit\ spa|boules\ ticket\ benefits\ spa|boules\ ticket\ benefit\ for\ pets|boules\ ticket\ benefits\ for\ pets|boules\ ticket\ benefit\ for\ pet|boules\ ticket\ benefits\ for\ pet|boules\ ticket\ benefit\ plus\ perks|boules\ ticket\ benefits\ plus\ perks|boules\ ticket\ benefit\ plus\ benefits|boules\ ticket\ benefits\ plus\ benefits|boules\ ticket\ benefit\ plus\ extras|boules\ ticket\ benefits\ plus\ extras|boules\ ticket\ benefit\ plus\ rewards|boules\ ticket\ benefits\ plus\ rewards|boules\ ticket\ benefit\ plus\ bonuses|boules\ ticket\ benefits\ plus\ bonuses|boules\ ticket\ benefit\ of\ \$450|boules\ ticket\ benefits\ of\ \$450|boules\ ticket\ benefit\ worth\ \$450|boules\ ticket\ benefits\ worth\ \$450|boules\ ticket\ benefit\ up\ to\ \$450|boules\ ticket\ benefits\ up\ to\ \$450|boules\ ticket\ benefit\ \$450|boules\ ticket\ benefits\ \$450|boules\ ticket\ benefit\ of\ \$550|boules\ ticket\ benefits\ of\ \$550|boules\ ticket\ benefit\ worth\ \$550|boules\ ticket\ benefits\ worth\ \$550|boules\ ticket\ benefit\ up\ to\ \$550|boules\ ticket\ benefits\ up\ to\ \$550|boules\ ticket\ benefit\ \$550|boules\ ticket\ benefits\ \$550|boules\ ticket\ benefit\ of\ \$350|boules\ ticket\ benefits\ of\ \$350|boules\ ticket\ benefit\ worth\ \$350|boules\ ticket\ benefits\ worth\ \$350|boules\ ticket\ benefit\ up\ to\ \$350|boules\ ticket\ benefits\ up\ to\ \$350|boules\ ticket\ benefit\ \$350|boules\ ticket\ benefits\ \$350|\$350\ boules\ ticket\ benefit|\$350\ boules\ ticket\ benefits|up\ to\ \$350\ boules\ ticket\ benefit|up\ to\ \$350\ boules\ ticket\ benefits|boules\ ticket\ benefit\ of\ \$1050|boules\ ticket\ benefits\ of\ \$1050|boules\ ticket\ benefit\ worth\ \$1050|boules\ ticket\ benefits\ worth\ \$1050|boules\ ticket\ benefit\ up\ to\ \$1050|boules\ ticket\ benefits\ up\ to\ \$1050|boules\ ticket\ benefit\ \$1050|boules\ ticket\ benefits\ \$1050|\$1050\ boules\ ticket\ benefit|\$1050\ boules\ ticket\ benefits|up\ to\ \$1050\ boules\ ticket\ benefit|up\ to\ \$1050\ boules\ ticket\ benefits|boules\ ticket\ benefit\ for\ dogs|boules\ ticket\ benefits\ for\ dogs|boules\ ticket\ benefit\ for\ cats|boules\ ticket\ benefits\ for\ cats|boules\ ticket\ benefit\ for\ pet\ owners|boules\ ticket\ benefits\ for\ pet\ owners|boules\ ticket\ benefit\ \(dogs\)|boules\ ticket\ benefits\ \(dogs\)|boules\ ticket\ benefit\ \(cats\)|boules\ ticket\ benefits\ \(cats\)|boules\ ticket\ benefit\ 3x\ a\ month|boules\ ticket\ benefits\ 3x\ a\ month|boules\ ticket\ benefit\ 3x\ per\ month|boules\ ticket\ benefits\ 3x\ per\ month|boules\ ticket\ benefit\ 3x\ monthly|boules\ ticket\ benefits\ 3x\ monthly|boules\ ticket\ benefit\ twice\ per\ month|boules\ ticket\ benefits\ twice\ per\ month|boules\ ticket\ benefit\ once\ per\ month|boules\ ticket\ benefits\ once\ per\ month|boules\ ticket\ benefit\ for\ teams|boules\ ticket\ benefits\ for\ teams|boules\ ticket\ benefit\ for\ the\ teams|boules\ ticket\ benefits\ for\ the\ teams|boules\ ticket\ benefit\ payment|boules\ ticket\ benefits\ payment|boules\ ticket\ benefit\ payments|boules\ ticket\ benefits\ payments|boules\ ticket\ benefit\ contribution|boules\ ticket\ benefits\ contribution|boules\ ticket\ benefit\ contributions|boules\ ticket\ benefits\ contributions|boules\ ticket\ benefit\ program\ \$400|boules\ ticket\ benefits\ program\ \$400|boules\ ticket\ benefit\ package\ \$400|boules\ ticket\ benefits\ package\ \$400|boules\ ticket\ benefit\ plan\ \$400|boules\ ticket\ benefits\ plan\ \$400|boules\ ticket\ benefit\ program\ worth\ \$400|boules\ ticket\ benefits\ program\ worth\ \$400|boules\ ticket\ benefit\ package\ worth\ \$400|boules\ ticket\ benefits\ package\ worth\ \$400|free\ boules\ ticket\ benefit\ \$400|free\ boules\ ticket\ benefits\ \$400|boules\ ticket\ benefit\ for\ staff\?|boules\ ticket\ benefits\ for\ staff\?|boules\ ticket\ benefit\ for\ employees\?|boules\ ticket\ benefits\ for\ employees\?|boules\ ticket\ benefit\ for\ staff:|boules\ ticket\ benefits\ for\ staff:|boules\ ticket\ benefit\ for\ employees:|boules\ ticket\ benefits\ for\ employees:|boules\ ticket\ benefit\ for\ team\?|boules\ ticket\ benefits\ for\ team\?|boules\ ticket\ benefit\ for\ teams\?|boules\ ticket\ benefits\ for\ teams\?|boules\ ticket\ benefits\ for\ directors|boules\ ticket\ benefits\ on\ joining|the\ boules\ ticket\ benefits\ for\ employees|boules\ ticket\ benefits\ package\ provided|boules\ ticket\ benefits\ for\ gig\ workers|boules\ ticket\ benefits\ worth\ \$200|boules\ ticket\ benefits\ program\ on\ site|boules\ ticket\ benefit\ \$250|boules\ ticket\ benefit\ for\ ferrets|boules\ ticket\ benefits\ for\ ferrets|boules\ ticket\ benefit\ administration|boules\ ticket\ benefits\ administration|boules\ ticket\ benefit\ provided\ monthly|boules\ ticket\ benefits\ provided\ monthly|boules\ ticket\ benefits\ for\ nurses|boules\ ticket\ benefits\ for\ drivers|boules\ ticket\ benefit\ for\ all\ nurses|boules\ ticket\ benefits\ for\ all\ nurses|boules\ ticket\ benefit\ of\ \$12345|boules\ ticket\ benefits\ of\ \$12345|boules\ ticket\ benefit\ worth\ \$12345|boules\ ticket\ benefits\ worth\ \$12345|boules\ ticket\ benefit\ up\ to\ \$12345|boules\ ticket\ benefits\ up\ to\ \$12345|boules\ ticket\ benefit\ \$12345|boules\ ticket\ benefits\ \$12345|\$12345\ boules\ ticket\ benefit|\$12345\ boules\ ticket\ benefits|up\ to\ \$12345\ boules\ ticket\ benefit|up\ to\ \$12345\ boules\ ticket\ benefits|a\ boules\-ticket\-benefits|a\ boules\-ticket\-benefit\ program|a\ boules\-ticket\-benefits\ program|a\ boules\-ticket\-benefit\ plan|a\ boules\-ticket\-benefits\ plan|a\ boules\-ticket\-benefit\ package|a\ boules\-ticket\-benefits\ package|the\ boules\-ticket\-benefit\ program|the\ boules\-ticket\-benefits\ program|the\ boules\-ticket\-benefit\ plan|the\ boules\-ticket\-benefits\ plan|the\ boules\-ticket\-benefit\ package|the\ boules\-ticket\-benefits\ package|complimentary\ boules\ ticket\ benefit\ for\ volunteers|complimentary\ boules\ ticket\ benefits\ for\ volunteers|complimentary\ boules\ ticket\ benefit\ for\ dependents|complimentary\ boules\ ticket\ benefits\ for\ dependents|complimentary\ boules\ ticket\ benefit\ for\ staff|complimentary\ boules\ ticket\ benefits\ for\ staff|complimentary\ boules\ ticket\ benefit\ for\ employees|complimentary\ boules\ ticket\ benefits\ for\ employees|complimentary\ boules\-ticket\-benefit|complimentary\ boules\-ticket\-benefits|yearly\ boules\ ticket\ benefit\ for\ volunteers|yearly\ boules\ ticket\ benefits\ for\ volunteers|yearly\ boules\ ticket\ benefit\ for\ dependents|yearly\ boules\ ticket\ benefits\ for\ dependents|yearly\ boules\ ticket\ benefit\ for\ staff|yearly\ boules\ ticket\ benefits\ for\ staff|yearly\ boules\ ticket\ benefit\ for\ employees|yearly\ boules\ ticket\ benefits\ for\ employees|yearly\ boules\-ticket\-benefit|yearly\ boules\-ticket\-benefits|boules\ ticket\ benefit\ for\ all\ volunteers|boules\ ticket\ benefits\ for\ all\ volunteers|boules\ ticket\ benefit\ for\ all\ dependents|boules\ ticket\ benefits\ for\ all\ dependents|boules\ ticket\ benefit\ program\ for\ volunteers|boules\ ticket\ benefits\ program\ for\ volunteers|boules\ ticket\ benefit\ program\ for\ dependents|boules\ ticket\ benefits\ program\ for\ dependents|boules\ ticket\ benefit\ plan\ for\ volunteers|boules\ ticket\ benefits\ plan\ for\ volunteers|boules\ ticket\ benefit\ plan\ for\ dependents|boules\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
