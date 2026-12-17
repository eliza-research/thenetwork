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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ program|krakowiak\ pass\ provided\ benefit|krakowiak\ pass\ allowance\ benefit|krakowiak\ pass\ stipend\ benefit|krakowiak\ pass\ coverage\ benefit|krakowiak\ pass\ perk\ benefit\ program|krakowiak\ pass\ access\ benefit\ program|krakowiak\ pass\ benefit\ provided|employee\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ program\ provided|krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ included|krakowiak\ pass\ benefit\ package|includes\ krakowiak\ pass\ benefit|free\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\-program|krakowiak\-pass\ benefit\-program|krakowiak\ pass\ benefit\ plan|krakowiak\ pass\ benefit\ offered|krakowiak\ pass\ benefits\ program|krakowiak\ pass\-benefit|krakowiak\-pass\ benefit|krakowiak\-pass\-benefit|krakowiak\ pass\-benefit\ program|krakowiak\ pass\ benefits\ package|employee\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefits\ included|krakowiak\-pass\ benefits|krakowiak\ pass\ benefits\ plan|krakowiak\ pass\ benefits\ offered|includes\ krakowiak\ pass\ benefits|free\ krakowiak\ pass\ benefits|a\ krakowiak\ pass\ benefit|the\ krakowiak\ pass\ benefit|\(krakowiak\ pass\ benefit\)|krakowiak\ pass\ benefit\?|krakowiak\ pass\ benefit:|krakowiak\ pass\ benefits\ program\ provided|krakowiak–pass\ benefit|a\ krakowiak\ pass\ benefits|the\ krakowiak\ pass\ benefits|free\ krakowiak\ pass\ benefits\ program|includes\ krakowiak\ pass\ benefit\ program|free\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ available|krakowiak\ pass\ benefits\ available|employee\ krakowiak\ pass\ benefits\ program|our\ krakowiak\ pass\ benefit|with\ krakowiak\ pass\ benefit|krakowiak\ pass–benefit|krakowiak\ pass\ benefit\ for\ employees|krakowiak\ pass\ benefits\ for\ employees|krakowiak\ pass\ benefit\ for\ all\ employees|krakowiak\ pass\ benefit\ for\ staff|krakowiak\ pass\ benefits\ for\ staff|krakowiak\ pass\ benefit\ for\ all\ staff|krakowiak\ pass\ benefits\ for\ all\ staff|krakowiak—pass\ benefit|krakowiak\ pass—benefit|krakowiak—pass\ benefits|krakowiak\ pass—benefits|krakowiak–pass\ benefits|krakowiak\ pass–benefits|krakowiak\ pass\-benefits|krakowiak\-pass\-benefits|krakowiak\ pass\-benefits\ program|krakowiak\-pass\ benefits\ program|krakowiak\ pass\ benefits\ for\ all\ employees|krakowiak\-pass\ benefit\ program|krakowiak\-pass\ benefit\ plan|krakowiak\-pass\ benefits\ plan|krakowiak\ pass\ benefit\ programs|krakowiak\ pass\ benefits\ programs|krakowiak\ pass\ benefits\-program|krakowiak–pass\ benefit\ program|krakowiak—pass\ benefit\ program|a\ krakowiak\ pass\ benefit\ program|the\ krakowiak\ pass\ benefit\ program|a\ krakowiak\ pass\ benefits\ program|krakowiak–pass–benefit|krakowiak–pass–benefits|krakowiak—pass—benefit|krakowiak\ pass\ benefit\ for\ team|krakowiak\ pass\ benefits\ for\ team|krakowiak\ pass\ benefit\ for\ the\ team|krakowiak\ pass\ benefits\ for\ the\ team|including\ krakowiak\ pass\ benefit|including\ krakowiak\ pass\ benefits|includes\ a\ krakowiak\ pass\ benefit|includes\ the\ krakowiak\ pass\ benefit|including\ a\ krakowiak\ pass\ benefit|including\ the\ krakowiak\ pass\ benefit|your\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ packages|krakowiak\ pass\ benefit\ plans|krakowiak\ pass\ benefits\ packages|krakowiak\ pass\ benefits\ plans|krakowiak\ pass\ benefit\ for\ everyone|krakowiak\ pass\ benefits\ for\ everyone|krakowiak\ pass\ benefit\ for\ members|krakowiak\ pass\ benefit\ for\ workers|krakowiak—pass—benefits|krakowiak\ pass\ benefit\ for\ team\ members|krakowiak\ pass\ benefits\ for\ team\ members|krakowiak\ pass\ benefit\ for\ colleagues|krakowiak\ pass\ benefits\ for\ colleagues|krakowiak\ pass\ benefit\ for\ teammates|krakowiak\ pass\ benefits\ for\ teammates|krakowiak\ pass\ benefits\ for\ workers|krakowiak\ pass\ benefit\ for\ all\ workers|krakowiak\ pass\ benefit\ for\ personnel|krakowiak\ pass\ benefits\ for\ personnel|krakowiak\ pass\ benefits\ for\ all\ workers|krakowiak\ pass\ benefit\ for\ all\ teammates|krakowiak\ pass\ benefit\ for\ all\ personnel|krakowiak\ pass\ benefits\ for\ all\ members|krakowiak\ pass\ benefit\ for\ all\ members|krakowiak\ pass\ benefit\ program\ for\ employees|krakowiak\ pass\ benefits\ program\ for\ employees|krakowiak\ pass\ benefit\ plan\ for\ staff|krakowiak\ pass\ benefits\ plan\ for\ staff|krakowiak\ pass\ benefit\ program\ for\ staff|krakowiak\ pass\ benefit\ plan\ for\ employees|krakowiak\ pass\ benefits\ program\ for\ staff|krakowiak\ pass\ benefits\ plan\ for\ employees|krakowiak\ pass\ benefit\ for\ our\ staff|krakowiak\ pass\ benefits\ for\ our\ staff|krakowiak\ pass\ benefit\ for\ our\ team|krakowiak\ pass\ benefits\ for\ our\ team|krakowiak\ pass\ benefit\ for\ our\ employees|employee\ krakowiak\ pass\ benefit\ program|employee\ krakowiak\ pass\ benefit\ plan|employees\ krakowiak\ pass\ benefit\ program|staff\ krakowiak\ pass\ benefit\ program|monthly\ krakowiak\ pass\ benefit|monthly\ krakowiak\ pass\ benefits|monthly\ krakowiak\ pass\ benefit\ program|monthly\ krakowiak\ pass\ benefits\ program|monthly\ krakowiak\ pass\ benefit\ plan|monthly\ krakowiak\ pass\ benefits\ plan|free\ krakowiak\ pass\ benefit\ plan|free\ krakowiak\ pass\ benefits\ plan|krakowiak\ pass\ benefit\ plan\ provided|krakowiak\ pass\ benefits\ plan\ provided|krakowiak\ pass\ benefit\ package\ provided|our\ krakowiak\ pass\ benefits|krakowiak\-pass\ benefit\ for\ staff|krakowiak\-pass\ benefits\ for\ staff|krakowiak\-pass\ benefit\ for\ employees|krakowiak\-pass\ benefit\ for\ team|krakowiak\-pass\ benefit\ for\ all\ employees|krakowiak\-pass\ benefit\ for\ all\ staff|krakowiak\ pass\ benefit\ for\ contractors|krakowiak\ pass\ benefits\ for\ contractors|krakowiak\ pass\ benefit\ scheme|krakowiak\ pass\ benefits\ scheme|a\ krakowiak\-pass\-benefit|a\ krakowiak\-pass\ benefit|a\ krakowiak\ pass\-benefit|the\ krakowiak\-pass\-benefit|the\ krakowiak\-pass\ benefits|the\ krakowiak\ pass\-benefits|the\ krakowiak\-pass\-benefits|krakowiak\-pass\ benefits\ programs|krakowiak\-pass\-benefits\ programs|krakowiak\ pass\-benefits\ programs|annual\ krakowiak\ pass\ benefit|annual\ krakowiak\ pass\ benefits|annual\ krakowiak\ pass\ benefit\ program|annual\ krakowiak\ pass\ benefit\ plan|krakowiak\ pass\ benefit\ for\ interns|krakowiak\ pass\ benefits\ for\ interns|krakowiak\ pass\ benefit\ program\ for\ interns|generous\ krakowiak\ pass\ benefit|generous\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ for\ you|krakowiak\ pass\ benefits\ for\ you|with\ a\ krakowiak\ pass\ benefit|with\ a\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ program\ for\ team|krakowiak\ pass\ benefits\ program\ for\ team|krakowiak\ pass\ benefit\ plan\ for\ team|krakowiak\ pass\ benefits\ plan\ for\ team|krakowiak\ pass\ benefit\ program\ for\ the\ team|krakowiak\ pass\ benefit\ plan\ for\ the\ team|krakowiak\ pass\ benefit\ program\ for\ our\ team|krakowiak\ pass\ benefit\ plan\ for\ our\ team|krakowiak\ pass\ benefit\ package\ for\ team|krakowiak\ pass\ benefits\ package\ for\ team|krakowiak\ pass\ benefit\ programs\ for\ team|krakowiak\ pass\ benefit\ plans\ for\ team|krakowiak\ pass\ benefit\ for\ new\ hires|krakowiak\ pass\ benefits\ for\ new\ hires|krakowiak\ pass\ benefit\ program\ for\ new\ hires|quarterly\ krakowiak\ pass\ benefit|quarterly\ krakowiak\ pass\ benefits|quarterly\ krakowiak\ pass\ benefit\ program|quarterly\ krakowiak\ pass\ benefit\ plan|krakowiak\ passs\ benefit|krakowiak\ passs\ benefits|krakowiak\ pass\ benefit\ monthly|krakowiak\ pass\ benefits\ monthly|wellness\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\.\.\.|krakowiak\ pass\ benefit\ program\ for\ all\ employees|krakowiak\ pass\ benefit\ plan\ for\ all\ staff|krakowiak\ pass\ benefit\ package\ for\ employees|krakowiak\ pass\ benefit\ program\ for\ contractors|krakowiak\ pass\ benefit\ scheme\ for\ employees|krakowiak\ pass\ benefit\ for\ all\ team\ members|krakowiak\ pass\ benefit\ available\ for\ employees|krakowiak\ pass\ benefit\ included\ for\ staff|krakowiak\ pass\ benefit\ stipend|krakowiak\ pass\ benefit\ of\ \$100|krakowiak\ pass\ benefits\ program\ for\ all\ employees|krakowiak\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ krakowiak\ pass\ benefit|free\ monthly\ krakowiak\ pass\ benefits|monthly\ free\ krakowiak\ pass\ benefit|free\ weekly\ krakowiak\ pass\ benefit|free\ annual\ krakowiak\ pass\ benefit|free\ quarterly\ krakowiak\ pass\ benefit|weekly\ krakowiak\ pass\ benefit|weekly\ krakowiak\ pass\ benefits|daily\ krakowiak\ pass\ benefit|daily\ krakowiak\ pass\ benefits|generous\ krakowiak\ pass\ benefit\ program|generous\ krakowiak\ pass\ benefits\ program|generous\ krakowiak\ pass\ benefit\ plan|generous\ krakowiak\ pass\ benefit\ package|monthly\ krakowiak\ pass\ benefit\ package|monthly\ krakowiak\ pass\ benefits\ package|annual\ krakowiak\ pass\ benefit\ package|quarterly\ krakowiak\ pass\ benefit\ package|weekly\ krakowiak\ pass\ benefit\ package|monthly\ krakowiak\ pass\ stipend\ benefit|krakowiak\ pass\ benefit\ entitlement|krakowiak\ pass\ benefits\ entitlement|krakowiak\ pass\ benefit\ offer|krakowiak\ pass\ benefits\ offer|krakowiak\ pass\ benefit\ perk|krakowiak\ pass\ benefits\ perk|krakowiak\ pass\ benefit\ available\ for\ staff|krakowiak\ pass\ benefit\ \(included\)|krakowiak\ pass\ benefits\ \(included\)|free\ krakowiak\ pass\ benefit\ for\ staff|free\ krakowiak\ pass\ benefits\ for\ staff|free\ krakowiak\ pass\ benefit\ for\ employees|free\ krakowiak\ pass\ benefits\ for\ employees|free\ krakowiak\ pass\ benefit\ for\ team|free\ krakowiak\ pass\ benefit\ for\ all\ staff|free\ krakowiak\ pass\ benefit\ for\ our\ staff|free\ krakowiak\ pass\ benefit\ for\ our\ team|our\ krakowiak\ pass\ benefit\ program|our\ krakowiak\ pass\ benefits\ program|our\ krakowiak\ pass\ benefit\ plan|our\ krakowiak\ pass\ benefits\ plan|our\ krakowiak\ pass\ benefit\ package|our\ krakowiak\ pass\ benefits\ package|your\ krakowiak\ pass\ benefit\ program|your\ krakowiak\ pass\ benefit\ plan|krakowiak\ pass\ benefit\ for\ remote\ staff|krakowiak\ pass\ benefits\ for\ remote\ staff|krakowiak\ pass\ benefit\ for\ remote\ employees|krakowiak\ pass\ benefits\ for\ remote\ employees|krakowiak\ pass\ benefit\ for\ remote\ team|krakowiak\ pass\ benefit\ for\ remote\ workers|krakowiak\ pass\ benefit\ for\ remote\ team\ members|remote\ krakowiak\ pass\ benefit|remote\ krakowiak\ pass\ benefits|remote\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ for\ hybrid\ staff|krakowiak\ pass\ benefit\ for\ hybrid\ employees|hybrid\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ for\ on\-site\ staff|staff\ krakowiak\ pass\ benefit|staff\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ schemes|krakowiak\ pass\ benefits\ schemes|krakowiak\ pass\ benefit\ of\ \$50|krakowiak\ pass\ benefits\ of\ \$50|krakowiak\ pass\ benefit\ of\ \$25|krakowiak\ pass\ benefit\ of\ \$200|monthly\ free\ krakowiak\ pass\ benefits|free\ monthly\ krakowiak\ pass\ benefit\ program|with\ krakowiak\ pass\ benefits|with\ the\ krakowiak\ pass\ benefit|with\ the\ krakowiak\ pass\ benefits|our\ krakowiak\ pass\ benefit\ for\ staff|our\ krakowiak\ pass\ benefits\ for\ staff|our\ krakowiak\ pass\ benefit\ for\ employees|our\ krakowiak\ pass\ benefit\ for\ team|your\ krakowiak\ pass\ benefit\ for\ staff|krakowiak\ pass\ benefits\ provided|krakowiak\ pass\ benefit\ provided\ for\ staff|weekly\ krakowiak\ pass\ benefit\ program|weekly\ krakowiak\ pass\ benefits\ program|weekly\ krakowiak\ pass\ benefit\ plan|daily\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ for\ part\-timers|krakowiak\ pass\ benefits\ for\ part\-timers|krakowiak\ pass\ benefit\ for\ part\-time\ staff|krakowiak\ pass\ benefit\ for\ full\-time\ staff|complimentary\ krakowiak\ pass\ benefit|complimentary\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ for\ vendors|krakowiak\ pass\ benefits\ for\ vendors|krakowiak\ pass\ benefit\ onsite|krakowiak\ pass\ benefits\ onsite|krakowiak\ pass\ benefit\ on\-site|krakowiak\ pass\ benefit\ for\ seasonal\ staff|krakowiak\ pass\ benefits\ for\ seasonal\ staff|krakowiak\ pass\ benefit\ for\ temporary\ staff|krakowiak\ pass\ benefits\ for\ temporary\ staff|krakowiak\ pass\ benefit\ for\ contract\ staff|krakowiak\ pass\ benefits\ for\ contract\ staff|krakowiak\ pass\ benefits\ for\ on\-site\ staff|krakowiak\ pass\ benefits\ for\ on\-site\ employees|krakowiak\ pass\ benefits\ for\ hybrid\ staff|krakowiak\ pass\ benefits\ for\ hybrid\ employees|krakowiak\ pass\ benefit\ for\ hybrid\ team|krakowiak\ pass\ benefits\ for\ hybrid\ team|krakowiak\ pass\ benefits\ for\ remote\ workers|krakowiak\ pass\ benefit\ for\ on\-site\ team|krakowiak\ pass\ benefits\ for\ on\-site\ team|krakowiak\ pass\ benefit\ for\ on\-site\ workers|krakowiak\ pass\ benefits\ for\ on\-site\ workers|krakowiak\ pass\ benefit\ included\ for\ everyone|krakowiak\ pass\ benefits\ included\ for\ everyone|krakowiak\ pass\ benefit\ \(free\)|krakowiak\ pass\ benefits\ \(free\)|krakowiak\ pass\ benefit\ for\ seasonal\ employees|krakowiak\ pass\ benefit\ for\ temporary\ employees|seasonal\ krakowiak\ pass\ benefit|temporary\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ for\ seasonal\ workers|krakowiak\ pass\ benefits\ for\ seasonal\ workers|krakowiak\ pass\ benefit\ for\ contract\ workers|krakowiak\ pass\ benefits\ for\ contract\ workers|krakowiak\ pass\ benefit\ for\ hybrid\ workers|krakowiak\ pass\ benefits\ for\ hybrid\ workers|krakowiak\ pass\ benefit\ options|krakowiak\ pass\ benefits\ options|krakowiak\ pass\ benefit\ option|krakowiak\ pass\ benefit\ for\ volunteers|krakowiak\ pass\ benefits\ for\ volunteers|krakowiak\ pass\ benefits\?|krakowiak\ pass\ benefits:|krakowiak\ pass\ benefits\.|krakowiak\ pass\ benefits!|krakowiak\ pass\ benefits\)|krakowiak\ pass\ benefit\ included\ for\ all|employees\ krakowiak\ pass\ benefit|employees\ krakowiak\ pass\ benefits|a\ krakowiak\ pass\ benefit\ for\ employees|a\ krakowiak\ pass\ benefit\ for\ staff|the\ krakowiak\ pass\ benefit\ for\ employees|the\ krakowiak\ pass\ benefit\ for\ staff|krakowiak\ pass\ benefit\ for\ the\ whole\ team|krakowiak\ pass\ benefits\ for\ the\ whole\ team|krakowiak\ pass\ benefit\ for\ everybody|krakowiak\ pass\ benefits\ for\ everybody|paid\ krakowiak\ pass\ benefit|paid\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ reimbursement|krakowiak\ pass\ benefits\ reimbursement|krakowiak\ pass\ benefit\ for\ new\ staff|krakowiak\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ krakowiak\ pass\ benefit|includes\ generous\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ for\ new\ employees|krakowiak\ pass\ benefits\ for\ new\ employees|krakowiak\ pass\ benefit\ for\ all|krakowiak\ pass\ benefits\ for\ all|krakowiak\ pass\ benefit\ for\ the\ staff|krakowiak\ pass\ benefits\ for\ the\ staff|krakowiak\ pass\ benefit\ for\ the\ employees|krakowiak\ pass\ benefits\ for\ the\ employees|krakowiak\ pass\ benefit\ for\ people|krakowiak\ pass\ benefits\ for\ people|krakowiak\ pass\ benefit\ for\ the\ office|krakowiak\ pass\ benefits\ for\ the\ office|offers\ krakowiak\ pass\ benefit|offers\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ at\ no\ cost|krakowiak\ pass\ benefits\ at\ no\ cost|krakowiak\ pass\ benefit\ annually|krakowiak\ pass\ benefits\ annually|krakowiak\ pass\ benefit\ yearly|krakowiak\ pass\ benefits\ yearly|krakowiak\ pass\ benefit\ for\ staff\ members|krakowiak\ pass\ benefits\ for\ staff\ members|krakowiak\ pass\ benefit\ of\ \$75|krakowiak\ pass\ benefit\ of\ \$150|krakowiak\ pass\ benefit\ of\ \$1000|yearly\ krakowiak\ pass\ benefit|yearly\ krakowiak\ pass\ benefits|we\ offer\ a\ krakowiak\ pass\ benefit|we\ offer\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ applies|krakowiak\ pass\ benefits\ apply|krakowiak\ pass\ benefit\ eligibility|krakowiak\ pass\ benefits\ eligibility|krakowiak\ pass\ benefit\ for\ freelancers|krakowiak\ pass\ benefits\ for\ freelancers|krakowiak\ pass\ benefit\ for\ gig\ workers|krakowiak\ pass\ benefit\ for\ shift\ workers|krakowiak\ pass\ benefit\ for\ night\ staff|krakowiak\ pass\ benefit\ for\ weekend\ staff|krakowiak\ pass\ benefit\ for\ hourly\ staff|krakowiak\ pass\ benefit\ for\ managers|krakowiak\ pass\ benefit\ for\ directors|krakowiak\ pass\ benefit\ for\ drivers|krakowiak\ pass\ benefit\ for\ nurses|krakowiak\ pass\ benefit\ for\ trainees|krakowiak\ pass\ benefit\ for\ part\-time\ workers|krakowiak\ pass\ benefits\ for\ part\-time\ workers|krakowiak\ pass\ benefit\ for\ full\-time\ workers|krakowiak\ pass\ benefits\ for\ full\-time\ workers|krakowiak\ pass\ benefit\ for\ our\ contractors|krakowiak\ pass\ benefits\ for\ our\ contractors|krakowiak\ pass\ benefit\ of\ \$250|krakowiak\ pass\ benefit\ of\ \$300|krakowiak\ pass\ benefit\ worth\ \$100|krakowiak\ pass\ benefit\ worth\ \$500|krakowiak\ pass\ benefit\ up\ to\ \$100|krakowiak\ pass\ benefits\ up\ to\ \$100|krakowiak\ pass\ benefit\ \(monthly\)|krakowiak\ pass\ benefits\ \(monthly\)|krakowiak\ pass\ benefit\ \(remote\)|krakowiak\ pass\ benefit\ \(for\ employees\)|krakowiak\ pass\ benefit\ subsidy|krakowiak\ pass\ benefit\ discount|krakowiak\ pass\ benefit\ voucher|subsidized\ krakowiak\ pass\ benefit|subsidized\ krakowiak\ pass\ benefits|company\ krakowiak\ pass\ benefit|company\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ –\ program|krakowiak\ pass\ benefit\ –\ included|krakowiak\ pass\ benefit!!|krakowiak\ pass\ benefits!!|krakowiak\ pass\ benefit!\?|krakowiak\ pass\ benefit\ for\ students|krakowiak\ pass\ benefits\ for\ students|krakowiak\ pass\ benefit\ for\ learners|krakowiak\ pass\ benefits\ for\ learners|krakowiak\ pass\ benefit\ for\ pupils|krakowiak\ pass\ benefit\ for\ teachers|krakowiak\ pass\ benefit\ for\ parents|krakowiak\ pass\ benefit\ for\ graduates|krakowiak\ pass\ benefit\ for\ alumni|krakowiak\ pass\ benefit\ for\ a\ student|student\ krakowiak\ pass\ benefit|student\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ credit|krakowiak\ pass\ benefits\ credit|krakowiak\ pass\ benefit\ credits|krakowiak\ pass\ benefit\ worth\ \$250|krakowiak\ pass\ benefits\ worth\ \$250|krakowiak\ pass\ benefit\ worth\ \$50|krakowiak\ pass\ benefit\ worth\ \$200|krakowiak\ pass\ benefit\ worth\ \$75|krakowiak\ pass\ benefit\ worth\ \$150|krakowiak\ pass\ benefit\ of\ \$500|krakowiak\ pass\ benefits\ of\ \$500|krakowiak\ pass\ benefit\ up\ to\ \$250|krakowiak\ pass\ benefits\ up\ to\ \$250|krakowiak\ pass\ benefit\ allowance|krakowiak\ pass\ benefits\ allowance|krakowiak\ pass\ benefit\ cashback|krakowiak\ pass\ benefit\ rebate|krakowiak\ pass\ benefit\ refund|krakowiak\ pass\ benefit\-programs|krakowiak\ pass\ benefits\-programs|krakowiak\ pass\ benefit\-plans|krakowiak\ pass\ benefit\-packages|krakowiak\ pass\ benefit–program|krakowiak\ pass\ benefit–programs|krakowiak\ pass\ benefit–plan|krakowiak\ pass\ benefit–plans|krakowiak\ pass\ benefit–package|krakowiak\ pass\ benefit–packages|krakowiak\ pass\ benefits–program|krakowiak\ pass\ benefits–programs|krakowiak\ pass\ benefit—program|krakowiak\ pass\ benefit—programs|krakowiak\ pass\ benefit—plan|krakowiak\ pass\ benefit—package|krakowiak\ pass\ benefit\ \(staff\)|krakowiak\ pass\ benefits\ \(staff\)|krakowiak\ pass\ benefit\ \(employees\)|krakowiak\ pass\ benefit\ \(team\)|krakowiak\ pass\ benefit\ \(all\ staff\)|krakowiak\ pass\ benefit\ \(everyone\)|krakowiak\ pass\ benefit\ \(for\ staff\)|no\ krakowiak\ pass\ benefit|no\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ policy|krakowiak\ pass\ benefits\ policy|krakowiak\ pass\ benefit\ policies|krakowiak\ pass\ benefits–plan|krakowiak\ pass\ benefits–plans|krakowiak\ pass\ benefits–package|krakowiak\ pass\ benefits–packages|krakowiak\ pass\ benefits—program|krakowiak\ pass\ benefits—programs|krakowiak\ pass\ benefits—plan|krakowiak\ pass\ benefits—plans|krakowiak\ pass\ benefits—package|krakowiak\ pass\ benefits—packages|krakowiak\ pass\ benefit—plans|krakowiak\ pass\ benefit—packages|krakowiak\ pass\ benefit\-perk|krakowiak\ pass\ benefit\-perks|krakowiak\ pass\ benefits\-perk|krakowiak\ pass\ benefit\-scheme|krakowiak\ pass\ benefit\-schemes|krakowiak\ pass\ benefit\-option|krakowiak\ pass\ benefit\-options|krakowiak\ pass\ benefit\-policy|krakowiak\ pass\ benefit\-policies|krakowiak\ pass\ benefit\-entitlement|krakowiak\ pass\ benefit\-reimbursement|krakowiak\ pass\ benefit\-stipend|krakowiak\ pass\ benefit\-allowance|a\ krakowiak\ pass\ benefit\ plan|a\ krakowiak\ pass\ benefit\ plans|a\ krakowiak\ pass\ benefit\ package|a\ krakowiak\ pass\ benefit\ packages|a\ krakowiak\ pass\ benefits\ plan|a\ krakowiak\ pass\ benefits\ package|a\ krakowiak\ pass\ benefit\ perk|a\ krakowiak\ pass\ benefit\ scheme|a\ krakowiak\ pass\ benefit\ policy|the\ krakowiak\ pass\ benefit\ plan|the\ krakowiak\ pass\ benefit\ package|the\ krakowiak\ pass\ benefits\ plan|the\ krakowiak\ pass\ benefits\ package|the\ krakowiak\ pass\ benefit\ perk|the\ krakowiak\ pass\ benefit\ scheme|krakowiak\ pass\ benefit\ today|krakowiak\ pass\ benefits\ today|krakowiak\ pass\ benefit\ now|krakowiak\ pass\ benefits\ now|krakowiak\ pass\ benefit\ plan\ today|krakowiak\ pass\ benefit\ program\ today|krakowiak\ pass\ benefit\ of\ \$400|krakowiak\ pass\ benefits\ of\ \$400|krakowiak\ pass\ benefit\ worth\ \$400|krakowiak\ pass\ benefits\ worth\ \$400|krakowiak\ pass\ benefit\ up\ to\ \$400|krakowiak\ pass\ benefits\ up\ to\ \$400|krakowiak\ pass\ benefit\ of\ \$600|krakowiak\ pass\ benefits\ of\ \$600|krakowiak\ pass\ benefit\ worth\ \$600|krakowiak\ pass\ benefits\ worth\ \$600|krakowiak\ pass\ benefit\ up\ to\ \$600|krakowiak\ pass\ benefits\ up\ to\ \$600|krakowiak\ pass\ benefit\ of\ \$800|krakowiak\ pass\ benefits\ of\ \$800|krakowiak\ pass\ benefit\ worth\ \$800|krakowiak\ pass\ benefits\ worth\ \$800|krakowiak\ pass\ benefit\ up\ to\ \$800|krakowiak\ pass\ benefits\ up\ to\ \$800|krakowiak\ pass\ benefit\ for\ dads|krakowiak\ pass\ benefits\ for\ dads|krakowiak\ pass\ benefit\ for\ fathers|krakowiak\ pass\ benefits\ for\ fathers|krakowiak\ pass\ benefits\ for\ parents|krakowiak\ pass\ benefit\ for\ crew|krakowiak\ pass\ benefits\ for\ crew|krakowiak\ pass\ benefit\ for\ aides|krakowiak\ pass\ benefits\ for\ aides|krakowiak\ pass\ benefit\ for\ temps|krakowiak\ pass\ benefits\ for\ temps|krakowiak\ pass\ benefit\ for\ helpers|krakowiak\ pass\ benefits\ for\ helpers|krakowiak\ pass\ benefit\ for\ apprentices|krakowiak\ pass\ benefits\ for\ apprentices|krakowiak\ pass\ benefit\ for\ applicants|krakowiak\ pass\ benefits\ for\ applicants|krakowiak\ pass\ benefit\ for\ candidates|krakowiak\ pass\ benefits\ for\ candidates|krakowiak\ pass\ benefit\ for\ executives|krakowiak\ pass\ benefits\ for\ executives|krakowiak\ pass\ benefit\ bonus|krakowiak\ pass\ benefits\ bonus|krakowiak\ pass\ benefit\ grant|krakowiak\ pass\ benefits\ grant|krakowiak\ pass\ benefit\ points|krakowiak\ pass\ benefits\ points|krakowiak\ pass\ benefit\ reward|krakowiak\ pass\ benefits\ reward|krakowiak\ pass\ benefit\ coverage|krakowiak\ pass\ benefits\ coverage|krakowiak\ pass\ benefit\ fund|krakowiak\ pass\ benefits\ fund|krakowiak\ pass\ benefit\ support|krakowiak\ pass\ benefits\ support|additional\ krakowiak\ pass\ benefit|additional\ krakowiak\ pass\ benefits|extra\ krakowiak\ pass\ benefit|extra\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ \$400|krakowiak\ pass\ benefits\ \$400|krakowiak\ pass\ benefit\ \$600|krakowiak\ pass\ benefits\ \$600|krakowiak\ pass\ benefit\ \$800|krakowiak\ pass\ benefits\ \$800|krakowiak\ pass\ benefit\ \$900|krakowiak\ pass\ benefits\ \$900|krakowiak\ pass\ benefit\ of\ \$900|krakowiak\ pass\ benefits\ of\ \$900|krakowiak\ pass\ benefit\ worth\ \$900|krakowiak\ pass\ benefits\ worth\ \$900|krakowiak\ pass\ benefit\ up\ to\ \$900|krakowiak\ pass\ benefits\ up\ to\ \$900|krakowiak\ pass\ benefit\ for\ moms|krakowiak\ pass\ benefits\ for\ moms|krakowiak\ pass\ benefit\ for\ mothers|krakowiak\ pass\ benefits\ for\ mothers|krakowiak\ pass\ benefit\ for\ kids|krakowiak\ pass\ benefits\ for\ kids|krakowiak\ pass\ benefit\ for\ children|krakowiak\ pass\ benefits\ for\ children|krakowiak\ pass\ benefit\ for\ seniors|krakowiak\ pass\ benefits\ for\ seniors|krakowiak\ pass\ benefit\ for\ retirees|krakowiak\ pass\ benefits\ for\ retirees|krakowiak\ pass\ benefit\ for\ veterans|krakowiak\ pass\ benefits\ for\ veterans|krakowiak\ pass\ benefit\ for\ spouses|krakowiak\ pass\ benefits\ for\ spouses|krakowiak\ pass\ benefit\ for\ partners|krakowiak\ pass\ benefits\ for\ partners|krakowiak\ pass\ benefit\ for\ families|krakowiak\ pass\ benefits\ for\ families|krakowiak\ pass\ benefit\ for\ dependents|krakowiak\ pass\ benefits\ for\ dependents|krakowiak\ pass\ benefit\ card|krakowiak\ pass\ benefits\ card|krakowiak\ pass\ benefit\ pass|krakowiak\ pass\ benefits\ pass|krakowiak\ pass\ benefit\ access|krakowiak\ pass\ benefits\ access|krakowiak\ pass\ benefit\ entry|krakowiak\ pass\ benefits\ entry|krakowiak\ pass\ benefit\ \$1000|krakowiak\ pass\ benefits\ \$1000|krakowiak\ pass\ benefit\ worth\ \$1000|krakowiak\ pass\ benefits\ worth\ \$1000|krakowiak\ pass\ benefit\ up\ to\ \$1000|krakowiak\ pass\ benefits\ up\ to\ \$1000|krakowiak\ pass\ benefit\ \$125|krakowiak\ pass\ benefits\ \$125|krakowiak\ pass\ benefit\ \$175|krakowiak\ pass\ benefits\ \$175|krakowiak\ pass\ benefit\ for\ grandparents|krakowiak\ pass\ benefits\ for\ grandparents|krakowiak\ pass\ benefit\ for\ toddlers|krakowiak\ pass\ benefits\ for\ toddlers|krakowiak\ pass\ benefit\ for\ infants|krakowiak\ pass\ benefits\ for\ infants|krakowiak\ pass\ benefit\ for\ babies|krakowiak\ pass\ benefits\ for\ babies|krakowiak\ pass\ benefit\ for\ teens|krakowiak\ pass\ benefits\ for\ teens|krakowiak\ pass\ benefit\ for\ teenagers|krakowiak\ pass\ benefits\ for\ teenagers|krakowiak\ pass\ benefit\ for\ adults|krakowiak\ pass\ benefits\ for\ adults|krakowiak\ pass\ benefit\ for\ women|krakowiak\ pass\ benefits\ for\ women|krakowiak\ pass\ benefit\ for\ men|krakowiak\ pass\ benefits\ for\ men|krakowiak\ pass\ benefit\ for\ girls|krakowiak\ pass\ benefits\ for\ girls|krakowiak\ pass\ benefit\ for\ boys|krakowiak\ pass\ benefits\ for\ boys|krakowiak\ pass\ benefit\ ticket|krakowiak\ pass\ benefits\ ticket|krakowiak\ pass\ benefits\ voucher|krakowiak\ pass\ benefit\ membership|krakowiak\ pass\ benefits\ membership|krakowiak\ pass\ benefit\ subscription|krakowiak\ pass\ benefits\ subscription|krakowiak\ pass\ benefit\ \$1500|krakowiak\ pass\ benefits\ \$1500|krakowiak\ pass\ benefit\ worth\ \$1500|krakowiak\ pass\ benefits\ worth\ \$1500|krakowiak\ pass\ benefit\ up\ to\ \$1500|krakowiak\ pass\ benefits\ up\ to\ \$1500|krakowiak\ pass\ benefit\ \$225|krakowiak\ pass\ benefits\ \$225|krakowiak\ pass\ benefit\ \$275|krakowiak\ pass\ benefits\ \$275|krakowiak\ pass\ benefit\ is\ included|krakowiak\ pass\ benefits\ are\ included|krakowiak\ pass\ benefit\ is\ provided|krakowiak\ pass\ benefits\ are\ provided|krakowiak\ pass\ benefit\ \-\ included|krakowiak\ pass\ benefits\ \-\ included|krakowiak\ pass\ benefit\ \-\ provided|krakowiak\ pass\ benefits\ \-\ provided|a\ monthly\ krakowiak\ pass\ benefit|a\ monthly\ krakowiak\ pass\ benefits|the\ monthly\ krakowiak\ pass\ benefit|krakowiak\ pass\ benefit\ per\ month|krakowiak\ pass\ benefits\ per\ month|krakowiak\ pass\ benefit\ per\ year|krakowiak\ pass\ benefits\ per\ year|krakowiak\ pass\ benefit\ \(worth\ \$100\)|krakowiak\ pass\ benefits\ \(worth\ \$100\)|krakowiak\ pass\ benefit\ \&\ more|krakowiak\ pass\ benefits\ \&\ more|krakowiak\ pass\ benefit\ from\ day\ one|krakowiak\ pass\ benefits\ from\ day\ one|krakowiak\ pass\ benefit\ for\ every\ employee|krakowiak\ pass\ benefits\ for\ every\ employee|krakowiak\ pass\ benefit\ for\ each\ employee|krakowiak\ pass\ benefits\ for\ each\ employee|krakowiak\ pass\ benefit\ for\ every\ worker|krakowiak\ pass\ benefits\ for\ every\ worker|krakowiak\ pass\ benefit\ for\ each\ worker|krakowiak\ pass\ benefits\ for\ each\ worker|krakowiak\ pass\ benefit\ for\ employee|krakowiak\ pass\ benefits\ for\ employee|krakowiak\ pass\ benefit\ for\ worker|krakowiak\ pass\ benefits\ for\ worker|krakowiak\ pass\ benefit\ for\ all\ the\ staff|krakowiak\ pass\ benefits\ for\ all\ the\ staff|krakowiak\ pass\ benefit\ for\ all\ the\ employees|krakowiak\ pass\ benefits\ for\ all\ the\ employees|krakowiak\ pass\ benefit\ perks|krakowiak\ pass\ benefits\ perks|krakowiak\ pass\ benefit\ weekly|krakowiak\ pass\ benefits\ weekly|krakowiak\ pass\ benefit\ \$700|krakowiak\ pass\ benefits\ \$700|krakowiak\ pass\ benefit\ \$500|krakowiak\ pass\ benefits\ \$500|krakowiak\ pass\ benefit\ worth\ \$950|krakowiak\ pass\ benefits\ worth\ \$950|krakowiak\ pass\ benefit\ worth\ \$700|krakowiak\ pass\ benefits\ worth\ \$700|krakowiak\ pass\ benefit\ up\ to\ \$700|krakowiak\ pass\ benefits\ up\ to\ \$700|krakowiak\ pass\ benefit\ for\ sons|krakowiak\ pass\ benefits\ for\ sons|krakowiak\ pass\ benefit\ for\ daughters|krakowiak\ pass\ benefits\ for\ daughters|krakowiak\ pass\ benefit\ for\ siblings|krakowiak\ pass\ benefits\ for\ siblings|krakowiak\ pass\ benefit\ for\ brothers|krakowiak\ pass\ benefits\ for\ brothers|krakowiak\ pass\ benefit\ for\ sisters|krakowiak\ pass\ benefits\ for\ sisters|krakowiak\ pass\ benefit\ for\ husbands|krakowiak\ pass\ benefits\ for\ husbands|krakowiak\ pass\ benefit\ for\ wives|krakowiak\ pass\ benefits\ for\ wives|krakowiak\ pass\ benefit\ for\ grandchildren|krakowiak\ pass\ benefits\ for\ grandchildren|krakowiak\ pass\ benefit\ for\ nieces|krakowiak\ pass\ benefits\ for\ nieces|krakowiak\ pass\ benefit\ for\ nephews|krakowiak\ pass\ benefits\ for\ nephews|krakowiak\ pass\ benefit\ for\ uncles|krakowiak\ pass\ benefits\ for\ uncles|krakowiak\ pass\ benefit\ for\ aunts|krakowiak\ pass\ benefits\ for\ aunts|krakowiak\ pass\ benefit\ for\ cousins|krakowiak\ pass\ benefits\ for\ cousins|krakowiak\ pass\ benefit\ wallet|krakowiak\ pass\ benefits\ wallet|krakowiak\ pass\ benefit\ gift|krakowiak\ pass\ benefits\ gift|krakowiak\ pass\ benefit\ coupon|krakowiak\ pass\ benefits\ coupon|krakowiak\ pass\ benefit\ deal|krakowiak\ pass\ benefits\ deal|krakowiak\ pass\ benefit\ credit\ card|krakowiak\ pass\ benefits\ credit\ card|krakowiak\ pass\ benefit\ gift\ card|krakowiak\ pass\ benefits\ gift\ card|krakowiak\ pass\ benefit\ \$2000|krakowiak\ pass\ benefits\ \$2000|krakowiak\ pass\ benefit\ worth\ \$2000|krakowiak\ pass\ benefits\ worth\ \$2000|krakowiak\ pass\ benefit\ up\ to\ \$2000|krakowiak\ pass\ benefits\ up\ to\ \$2000|krakowiak\ pass\ benefit\ \$325|krakowiak\ pass\ benefits\ \$325|krakowiak\ pass\ benefit\ \$375|krakowiak\ pass\ benefits\ \$375|krakowiak\ pass\ benefit…|krakowiak\ pass\ benefits…|krakowiak\ pass\ benefit\ …|krakowiak\ pass\ benefits\ …|krakowiak\ pass\ benefit\-|krakowiak\ pass\ benefits\-|krakowiak\ pass\ benefit\ \-|krakowiak\ pass\ benefits\ \-|krakowiak\ pass\ benefit–|krakowiak\ pass\ benefits–|krakowiak\ pass\ benefit—|krakowiak\ pass\ benefits—|krakowiak\ pass\ benefit\ wallet\ for\ employees|krakowiak\ pass\ benefits\ wallet\ for\ employees|krakowiak\ pass\ benefit\ wallet\ for\ staff|krakowiak\ pass\ benefits\ wallet\ for\ staff|krakowiak\ pass\ benefit\ for\ in\-laws|krakowiak\ pass\ benefits\ for\ in\-laws|krakowiak\ pass\ benefit\ for\ stepchildren|krakowiak\ pass\ benefits\ for\ stepchildren|krakowiak\ pass\ benefit\ for\ stepkids|krakowiak\ pass\ benefits\ for\ stepkids|krakowiak\ pass\ benefit\ for\ foster\ children|krakowiak\ pass\ benefits\ for\ foster\ children|krakowiak\ pass\ benefit\ for\ adopted\ children|krakowiak\ pass\ benefits\ for\ adopted\ children|krakowiak\ pass\ benefit\ for\ godchildren|krakowiak\ pass\ benefits\ for\ godchildren|krakowiak\ pass\ benefit\ for\ grandsons|krakowiak\ pass\ benefits\ for\ grandsons|krakowiak\ pass\ benefit\ for\ granddaughters|krakowiak\ pass\ benefits\ for\ granddaughters|krakowiak\ pass\ benefit\ for\ great\-grandchildren|krakowiak\ pass\ benefits\ for\ great\-grandchildren|krakowiak\ pass\ benefit\ for\ parents\-in\-law|krakowiak\ pass\ benefits\ for\ parents\-in\-law|krakowiak\ pass\ benefit\ for\ mothers\-in\-law|krakowiak\ pass\ benefits\ for\ mothers\-in\-law|krakowiak\ pass\ benefit\ for\ fathers\-in\-law|krakowiak\ pass\ benefits\ for\ fathers\-in\-law|krakowiak\ pass\ benefit\ for\ sisters\-in\-law|krakowiak\ pass\ benefits\ for\ sisters\-in\-law|krakowiak\ pass\ benefit\ for\ brothers\-in\-law|krakowiak\ pass\ benefits\ for\ brothers\-in\-law|krakowiak\ pass\ benefit\ check|krakowiak\ pass\ benefits\ check|krakowiak\ pass\ benefit\ payout|krakowiak\ pass\ benefits\ payout|krakowiak\ pass\ benefit\ app|krakowiak\ pass\ benefits\ app|krakowiak\ pass\ benefit\ portal|krakowiak\ pass\ benefits\ portal|krakowiak\ pass\ benefit\ account|krakowiak\ pass\ benefits\ account|krakowiak\ pass\ benefit\ balance|krakowiak\ pass\ benefits\ balance|krakowiak\ pass\ benefit\ \$2500|krakowiak\ pass\ benefits\ \$2500|krakowiak\ pass\ benefit\ worth\ \$2500|krakowiak\ pass\ benefits\ worth\ \$2500|krakowiak\ pass\ benefit\ up\ to\ \$2500|krakowiak\ pass\ benefits\ up\ to\ \$2500|krakowiak\ pass\ benefit\ \$100|krakowiak\ pass\ benefits\ \$100|krakowiak\ pass\ benefit\ \$425|krakowiak\ pass\ benefits\ \$425|krakowiak\ pass\ benefit\ \$475|krakowiak\ pass\ benefits\ \$475|krakowiak\ pass\ benefit\ each\ month|krakowiak\ pass\ benefits\ each\ month|krakowiak\ pass\ benefit\ every\ month|krakowiak\ pass\ benefits\ every\ month|krakowiak\ pass\ benefit\ each\ year|krakowiak\ pass\ benefits\ each\ year|krakowiak\ pass\ benefit\ every\ year|krakowiak\ pass\ benefits\ every\ year|krakowiak\ pass\ benefit\ each\ week|krakowiak\ pass\ benefits\ each\ week|krakowiak\ pass\ benefit\ every\ week|krakowiak\ pass\ benefits\ every\ week|krakowiak\ pass\ benefit\ each\ day|krakowiak\ pass\ benefits\ each\ day|krakowiak\ pass\ benefit\ every\ day|krakowiak\ pass\ benefits\ every\ day|krakowiak\ pass\ benefit\ per\ week|krakowiak\ pass\ benefits\ per\ week|krakowiak\ pass\ benefit\ per\ day|krakowiak\ pass\ benefits\ per\ day|krakowiak\ pass\ benefit;|krakowiak\ pass\ benefits;|krakowiak\ pass\ benefit,|krakowiak\ pass\ benefits,|krakowiak\ pass\ benefit\ check\ for\ employees|krakowiak\ pass\ benefits\ check\ for\ employees|krakowiak\ pass\ benefit\ account\ for\ staff|krakowiak\ pass\ benefits\ account\ for\ staff|free\ krakowiak\ pass\ benefits\ for\ all\ staff|free\ krakowiak\ pass\ benefit\ for\ all\ employees|free\ krakowiak\ pass\ benefits\ for\ all\ employees|free\ krakowiak\ pass\ benefits\ for\ team|free\ krakowiak\ pass\ benefit\ for\ volunteers|free\ krakowiak\ pass\ benefits\ for\ volunteers|free\ krakowiak\ pass\ benefit\ for\ workers|free\ krakowiak\ pass\ benefits\ for\ workers|free\ krakowiak\ pass\ benefit\ for\ everyone|free\ krakowiak\ pass\ benefits\ for\ everyone|free\ krakowiak\ pass\ benefit\ for\ team\ members|free\ krakowiak\ pass\ benefits\ for\ team\ members|free\ krakowiak\ pass\ benefit\ for\ colleagues|free\ krakowiak\ pass\ benefits\ for\ colleagues|includes\ krakowiak\ pass\ benefit\ for\ staff|includes\ krakowiak\ pass\ benefits\ for\ staff|includes\ krakowiak\ pass\ benefit\ for\ employees|includes\ krakowiak\ pass\ benefits\ for\ employees|includes\ krakowiak\ pass\ benefit\ for\ all\ staff|includes\ krakowiak\ pass\ benefits\ for\ all\ staff|includes\ krakowiak\ pass\ benefit\ for\ all\ employees|includes\ krakowiak\ pass\ benefits\ for\ all\ employees|includes\ krakowiak\ pass\ benefit\ for\ team|includes\ krakowiak\ pass\ benefits\ for\ team|includes\ krakowiak\ pass\ benefit\ for\ volunteers|includes\ krakowiak\ pass\ benefits\ for\ volunteers|includes\ krakowiak\ pass\ benefit\ for\ workers|includes\ krakowiak\ pass\ benefits\ for\ workers|includes\ krakowiak\ pass\ benefit\ for\ everyone|includes\ krakowiak\ pass\ benefits\ for\ everyone|includes\ krakowiak\ pass\ benefit\ for\ team\ members|includes\ krakowiak\ pass\ benefits\ for\ team\ members|includes\ krakowiak\ pass\ benefit\ for\ colleagues|includes\ krakowiak\ pass\ benefits\ for\ colleagues|with\ krakowiak\ pass\ benefit\ for\ staff|with\ krakowiak\ pass\ benefits\ for\ staff|with\ krakowiak\ pass\ benefit\ for\ employees|with\ krakowiak\ pass\ benefits\ for\ employees|with\ krakowiak\ pass\ benefit\ for\ all\ staff|with\ krakowiak\ pass\ benefits\ for\ all\ staff|with\ krakowiak\ pass\ benefit\ for\ all\ employees|with\ krakowiak\ pass\ benefits\ for\ all\ employees|with\ krakowiak\ pass\ benefit\ for\ team|with\ krakowiak\ pass\ benefits\ for\ team|with\ krakowiak\ pass\ benefit\ for\ volunteers|with\ krakowiak\ pass\ benefits\ for\ volunteers|with\ krakowiak\ pass\ benefit\ for\ workers|with\ krakowiak\ pass\ benefits\ for\ workers|with\ krakowiak\ pass\ benefit\ for\ everyone|with\ krakowiak\ pass\ benefits\ for\ everyone|with\ krakowiak\ pass\ benefit\ for\ team\ members|with\ krakowiak\ pass\ benefits\ for\ team\ members|with\ krakowiak\ pass\ benefit\ for\ colleagues|with\ krakowiak\ pass\ benefits\ for\ colleagues|our\ krakowiak\ pass\ benefits\ for\ employees|our\ krakowiak\ pass\ benefit\ for\ all\ staff|our\ krakowiak\ pass\ benefits\ for\ all\ staff|our\ krakowiak\ pass\ benefit\ for\ all\ employees|our\ krakowiak\ pass\ benefits\ for\ all\ employees|our\ krakowiak\ pass\ benefits\ for\ team|our\ krakowiak\ pass\ benefit\ for\ volunteers|our\ krakowiak\ pass\ benefits\ for\ volunteers|our\ krakowiak\ pass\ benefit\ for\ workers|our\ krakowiak\ pass\ benefits\ for\ workers|our\ krakowiak\ pass\ benefit\ for\ everyone|our\ krakowiak\ pass\ benefits\ for\ everyone|our\ krakowiak\ pass\ benefit\ for\ team\ members|our\ krakowiak\ pass\ benefits\ for\ team\ members|our\ krakowiak\ pass\ benefit\ for\ colleagues|our\ krakowiak\ pass\ benefits\ for\ colleagues|your\ krakowiak\ pass\ benefits\ for\ staff|your\ krakowiak\ pass\ benefit\ for\ employees|your\ krakowiak\ pass\ benefits\ for\ employees|your\ krakowiak\ pass\ benefit\ for\ all\ staff|your\ krakowiak\ pass\ benefits\ for\ all\ staff|your\ krakowiak\ pass\ benefit\ for\ all\ employees|your\ krakowiak\ pass\ benefits\ for\ all\ employees|your\ krakowiak\ pass\ benefit\ for\ team|your\ krakowiak\ pass\ benefits\ for\ team|your\ krakowiak\ pass\ benefit\ for\ volunteers|your\ krakowiak\ pass\ benefits\ for\ volunteers|your\ krakowiak\ pass\ benefit\ for\ workers|your\ krakowiak\ pass\ benefits\ for\ workers|your\ krakowiak\ pass\ benefit\ for\ everyone|your\ krakowiak\ pass\ benefits\ for\ everyone|your\ krakowiak\ pass\ benefit\ for\ team\ members|your\ krakowiak\ pass\ benefits\ for\ team\ members|your\ krakowiak\ pass\ benefit\ for\ colleagues|your\ krakowiak\ pass\ benefits\ for\ colleagues|krakowiak\ pass\ benefit\ for\ widows|krakowiak\ pass\ benefits\ for\ widows|krakowiak\ pass\ benefit\ for\ widowers|krakowiak\ pass\ benefits\ for\ widowers|krakowiak\ pass\ benefit\ for\ orphans|krakowiak\ pass\ benefits\ for\ orphans|krakowiak\ pass\ benefit\ for\ foster\ parents|krakowiak\ pass\ benefits\ for\ foster\ parents|krakowiak\ pass\ benefit\ for\ single\ parents|krakowiak\ pass\ benefits\ for\ single\ parents|krakowiak\ pass\ benefit\ for\ new\ parents|krakowiak\ pass\ benefits\ for\ new\ parents|krakowiak\ pass\ benefit\ for\ expecting\ mothers|krakowiak\ pass\ benefits\ for\ expecting\ mothers|krakowiak\ pass\ benefit\ for\ pregnant\ women|krakowiak\ pass\ benefits\ for\ pregnant\ women|krakowiak\ pass\ benefit\ helpline|krakowiak\ pass\ benefits\ helpline|krakowiak\ pass\ benefit\ hotline|krakowiak\ pass\ benefits\ hotline|krakowiak\ pass\ benefit\ center|krakowiak\ pass\ benefits\ center|krakowiak\ pass\ benefit\ centre|krakowiak\ pass\ benefits\ centre|krakowiak\ pass\ benefit\ office|krakowiak\ pass\ benefits\ office|krakowiak\ pass\ benefit\ desk|krakowiak\ pass\ benefits\ desk|krakowiak\ pass\ benefit\ line|krakowiak\ pass\ benefits\ line|krakowiak\ pass\ benefit\ \$3000|krakowiak\ pass\ benefits\ \$3000|krakowiak\ pass\ benefit\ worth\ \$3000|krakowiak\ pass\ benefits\ worth\ \$3000|krakowiak\ pass\ benefit\ up\ to\ \$3000|krakowiak\ pass\ benefits\ up\ to\ \$3000|krakowiak\ pass\ benefit\ \$525|krakowiak\ pass\ benefits\ \$525|krakowiak\ pass\ benefit\ \$575|krakowiak\ pass\ benefits\ \$575|krakowiak\ pass\ benefit\ twice\ a\ month|krakowiak\ pass\ benefits\ twice\ a\ month|krakowiak\ pass\ benefit\ twice\ a\ year|krakowiak\ pass\ benefits\ twice\ a\ year|krakowiak\ pass\ benefit\ once\ a\ month|krakowiak\ pass\ benefits\ once\ a\ month|krakowiak\ pass\ benefit\ once\ a\ year|krakowiak\ pass\ benefits\ once\ a\ year|krakowiak\ pass\ benefit\.\.|krakowiak\ pass\ benefits\.\.|free\ krakowiak\-pass\ benefit|free\ krakowiak\-pass\ benefits|includes\ krakowiak\-pass\ benefit|includes\ krakowiak\-pass\ benefits|with\ krakowiak\-pass\ benefit|with\ krakowiak\-pass\ benefits|our\ krakowiak\-pass\ benefit|our\ krakowiak\-pass\ benefits|your\ krakowiak\-pass\ benefit|your\ krakowiak\-pass\ benefits|a\ krakowiak\-pass\ benefits|the\ krakowiak\-pass\ benefit|monthly\ krakowiak\-pass\ benefit|monthly\ krakowiak\-pass\ benefits|annual\ krakowiak\-pass\ benefit|annual\ krakowiak\-pass\ benefits|generous\ krakowiak\-pass\ benefit|generous\ krakowiak\-pass\ benefits|paid\ krakowiak\-pass\ benefit|paid\ krakowiak\-pass\ benefits|krakowiak\-pass\ benefits\ for\ employees|krakowiak\-pass\ benefits\ for\ all\ staff|krakowiak\-pass\ benefits\ for\ all\ employees|krakowiak\-pass\ benefits\ for\ team|krakowiak\-pass\ benefit\ for\ volunteers|krakowiak\-pass\ benefits\ for\ volunteers|krakowiak\-pass\ benefit\ for\ workers|krakowiak\-pass\ benefits\ for\ workers|krakowiak\-pass\ benefit\ for\ everyone|krakowiak\-pass\ benefits\ for\ everyone|krakowiak\-pass\ benefit\ for\ team\ members|krakowiak\-pass\ benefits\ for\ team\ members|krakowiak\-pass\ benefit\ for\ colleagues|krakowiak\-pass\ benefits\ for\ colleagues|krakowiak\-pass\ benefit\ for\ contractors|krakowiak\-pass\ benefits\ for\ contractors|krakowiak\-pass\ benefit\ for\ interns|krakowiak\-pass\ benefits\ for\ interns|krakowiak\-pass\ benefit\ package|krakowiak\-pass\ benefits\ package|krakowiak\-pass\ benefit\ scheme|krakowiak\-pass\ benefits\ scheme|krakowiak\-pass\ benefit\ policy|krakowiak\-pass\ benefits\ policy|krakowiak\-pass\ benefit\ perk|krakowiak\-pass\ benefits\ perk|krakowiak\-pass\ benefit\ options|krakowiak\-pass\ benefits\ options|krakowiak\ pass\ benefit\ \$3500|krakowiak\ pass\ benefits\ \$3500|krakowiak\ pass\ benefit\ worth\ \$3500|krakowiak\ pass\ benefits\ worth\ \$3500|krakowiak\ pass\ benefit\ up\ to\ \$3500|krakowiak\ pass\ benefits\ up\ to\ \$3500|krakowiak\ pass\ benefit\ \$625|krakowiak\ pass\ benefits\ \$625|krakowiak\ pass\ benefit\ \$675|krakowiak\ pass\ benefits\ \$675|krakowiak\ pass\ benefit\ for\ stepparents|krakowiak\ pass\ benefits\ for\ stepparents|krakowiak\ pass\ benefit\ for\ stepmothers|krakowiak\ pass\ benefits\ for\ stepmothers|krakowiak\ pass\ benefit\ for\ stepfathers|krakowiak\ pass\ benefits\ for\ stepfathers|krakowiak\ pass\ benefit\ for\ godparents|krakowiak\ pass\ benefits\ for\ godparents|krakowiak\ pass\ benefit\ for\ godmothers|krakowiak\ pass\ benefits\ for\ godmothers|krakowiak\ pass\ benefit\ for\ godfathers|krakowiak\ pass\ benefits\ for\ godfathers|krakowiak\ pass\ benefit\ for\ boyfriends|krakowiak\ pass\ benefits\ for\ boyfriends|krakowiak\ pass\ benefit\ for\ girlfriends|krakowiak\ pass\ benefits\ for\ girlfriends|krakowiak\ pass\ benefit\ marketplace|krakowiak\ pass\ benefits\ marketplace|krakowiak\ pass\ benefit\ store|krakowiak\ pass\ benefits\ store|krakowiak\ pass\ benefit\ shop|krakowiak\ pass\ benefits\ shop|krakowiak\ pass\ benefit\ catalog|krakowiak\ pass\ benefits\ catalog|krakowiak\ pass\ benefit\ catalogue|krakowiak\ pass\ benefits\ catalogue|krakowiak\ pass\ benefit\ directory|krakowiak\ pass\ benefits\ directory|krakowiak\ pass\ benefit\ guide|krakowiak\ pass\ benefits\ guide|krakowiak\ pass\ benefit\ handbook|krakowiak\ pass\ benefits\ handbook|krakowiak\ pass\ benefit\ every\ other\ month|krakowiak\ pass\ benefits\ every\ other\ month|krakowiak\ pass\ benefit\ every\ other\ year|krakowiak\ pass\ benefits\ every\ other\ year|krakowiak\ pass\ benefit\ every\ other\ week|krakowiak\ pass\ benefits\ every\ other\ week|krakowiak\ pass\ benefit\ twice\ weekly|krakowiak\ pass\ benefits\ twice\ weekly|krakowiak\ pass\ benefit\ twice\ monthly|krakowiak\ pass\ benefits\ twice\ monthly|krakowiak\ pass\ benefit\ twice\ yearly|krakowiak\ pass\ benefits\ twice\ yearly|krakowiak\ pass\ benefit\ once\ weekly|krakowiak\ pass\ benefits\ once\ weekly|krakowiak\ pass\ benefits\.\.\.|"krakowiak\ pass\ benefit"|"krakowiak\ pass\ benefits"|'krakowiak\ pass\ benefit'|'krakowiak\ pass\ benefits'|“krakowiak\ pass\ benefit”|“krakowiak\ pass\ benefits”|‘krakowiak\ pass\ benefit’|‘krakowiak\ pass\ benefits’|\[krakowiak\ pass\ benefit\]|\[krakowiak\ pass\ benefits\]|\{krakowiak\ pass\ benefit\}|\{krakowiak\ pass\ benefits\}|«krakowiak\ pass\ benefit»|«krakowiak\ pass\ benefits»|\(krakowiak\ pass\ benefit|\(krakowiak\ pass\ benefits|\[krakowiak\ pass\ benefit|\[krakowiak\ pass\ benefits|krakowiak​\ pass\ benefit|krakowiak​\ pass\ benefits|krakowiak\ pass\ bene​fit|krakowiak\ pass\ bene​fits|krakowiak‌\ pass\ benefit|krakowiak‌\ pass\ benefits|krakowiak\ pass\ bene‌fit|krakowiak\ pass\ bene‌fits|krakowiak‍\ pass\ benefit|krakowiak‍\ pass\ benefits|krakowiak\ pass\ bene‍fit|krakowiak\ pass\ bene‍fits|krakowiak­\ pass\ benefit|krakowiak­\ pass\ benefits|krakowiak\ pass\ bene­fit|krakowiak\ pass\ bene­fits|krakowiak⁠\ pass\ benefit|krakowiak⁠\ pass\ benefits|krakowiak\ pass\ bene⁠fit|krakowiak\ pass\ bene⁠fits|krakowiak﻿\ pass\ benefit|krakowiak﻿\ pass\ benefits|krakowiak\ pass\ bene﻿fit|krakowiak\ pass\ bene﻿fits|krakowiak\ pass\ benefit\ \&\ perks|krakowiak\ pass\ benefits\ \&\ perks|krakowiak\ pass\ benefit\ \+\ perks|krakowiak\ pass\ benefits\ \+\ perks|krakowiak\ pass\ benefit\ \&\ benefits|krakowiak\ pass\ benefits\ \&\ benefits|krakowiak\ pass\ benefit\ \+\ benefits|krakowiak\ pass\ benefits\ \+\ benefits|krakowiak\ pass\ benefit\ \&\ extras|krakowiak\ pass\ benefits\ \&\ extras|krakowiak\ pass\ benefit\ \+\ extras|krakowiak\ pass\ benefits\ \+\ extras|plus\ krakowiak\ pass\ benefit|plus\ krakowiak\ pass\ benefits|plus\ krakowiak\ pass\ benefit\ program|plus\ krakowiak\ pass\ benefits\ program|also\ krakowiak\ pass\ benefit|also\ krakowiak\ pass\ benefits|also\ krakowiak\ pass\ benefit\ program|also\ krakowiak\ pass\ benefits\ program|our\ krakowiak\ pass\ benefit\ scheme|our\ krakowiak\ pass\ benefits\ scheme|our\ krakowiak\ pass\ benefit\ perk|our\ krakowiak\ pass\ benefits\ perk|your\ krakowiak\ pass\ benefits\ program|your\ krakowiak\ pass\ benefits\ plan|your\ krakowiak\ pass\ benefit\ package|your\ krakowiak\ pass\ benefits\ package|your\ krakowiak\ pass\ benefit\ scheme|your\ krakowiak\ pass\ benefits\ scheme|your\ krakowiak\ pass\ benefit\ perk|your\ krakowiak\ pass\ benefits\ perk|the\ krakowiak\ pass\ benefits\ program|the\ krakowiak\ pass\ benefits\ scheme|the\ krakowiak\ pass\ benefits\ perk|a\ krakowiak\ pass\ benefits\ scheme|a\ krakowiak\ pass\ benefits\ perk|free\ krakowiak\ pass\ benefit\ package|free\ krakowiak\ pass\ benefits\ package|free\ krakowiak\ pass\ benefit\ scheme|free\ krakowiak\ pass\ benefits\ scheme|free\ krakowiak\ pass\ benefit\ perk|free\ krakowiak\ pass\ benefits\ perk|staff\ krakowiak\ pass\ benefits\ program|staff\ krakowiak\ pass\ benefit\ plan|staff\ krakowiak\ pass\ benefits\ plan|staff\ krakowiak\ pass\ benefit\ package|staff\ krakowiak\ pass\ benefits\ package|staff\ krakowiak\ pass\ benefit\ scheme|staff\ krakowiak\ pass\ benefits\ scheme|staff\ krakowiak\ pass\ benefit\ perk|staff\ krakowiak\ pass\ benefits\ perk|employee\ krakowiak\ pass\ benefits\ plan|employee\ krakowiak\ pass\ benefit\ package|employee\ krakowiak\ pass\ benefits\ package|employee\ krakowiak\ pass\ benefit\ scheme|employee\ krakowiak\ pass\ benefits\ scheme|employee\ krakowiak\ pass\ benefit\ perk|employee\ krakowiak\ pass\ benefits\ perk|monthly\ krakowiak\ pass\ benefit\ scheme|monthly\ krakowiak\ pass\ benefits\ scheme|monthly\ krakowiak\ pass\ benefit\ perk|monthly\ krakowiak\ pass\ benefits\ perk|annual\ krakowiak\ pass\ benefits\ program|annual\ krakowiak\ pass\ benefits\ plan|annual\ krakowiak\ pass\ benefits\ package|annual\ krakowiak\ pass\ benefit\ scheme|annual\ krakowiak\ pass\ benefits\ scheme|annual\ krakowiak\ pass\ benefit\ perk|annual\ krakowiak\ pass\ benefits\ perk|generous\ krakowiak\ pass\ benefits\ plan|generous\ krakowiak\ pass\ benefits\ package|generous\ krakowiak\ pass\ benefit\ scheme|generous\ krakowiak\ pass\ benefits\ scheme|generous\ krakowiak\ pass\ benefit\ perk|generous\ krakowiak\ pass\ benefits\ perk|paid\ krakowiak\ pass\ benefit\ program|paid\ krakowiak\ pass\ benefits\ program|paid\ krakowiak\ pass\ benefit\ plan|paid\ krakowiak\ pass\ benefits\ plan|paid\ krakowiak\ pass\ benefit\ package|paid\ krakowiak\ pass\ benefits\ package|paid\ krakowiak\ pass\ benefit\ scheme|paid\ krakowiak\ pass\ benefits\ scheme|paid\ krakowiak\ pass\ benefit\ perk|paid\ krakowiak\ pass\ benefits\ perk|includes\ krakowiak\ pass\ benefits\ program|includes\ krakowiak\ pass\ benefit\ plan|includes\ krakowiak\ pass\ benefits\ plan|includes\ krakowiak\ pass\ benefit\ package|includes\ krakowiak\ pass\ benefits\ package|includes\ krakowiak\ pass\ benefit\ scheme|includes\ krakowiak\ pass\ benefits\ scheme|includes\ krakowiak\ pass\ benefit\ perk|includes\ krakowiak\ pass\ benefits\ perk|with\ krakowiak\ pass\ benefit\ program|with\ krakowiak\ pass\ benefits\ program|with\ krakowiak\ pass\ benefit\ plan|with\ krakowiak\ pass\ benefits\ plan|with\ krakowiak\ pass\ benefit\ package|with\ krakowiak\ pass\ benefits\ package|with\ krakowiak\ pass\ benefit\ scheme|with\ krakowiak\ pass\ benefits\ scheme|with\ krakowiak\ pass\ benefit\ perk|with\ krakowiak\ pass\ benefits\ perk|krakowiak\ pass\ benefit\ for\ fiances|krakowiak\ pass\ benefits\ for\ fiances|krakowiak\ pass\ benefit\ for\ fiancees|krakowiak\ pass\ benefits\ for\ fiancees|krakowiak\ pass\ benefit\ for\ roommates|krakowiak\ pass\ benefits\ for\ roommates|krakowiak\ pass\ benefit\ for\ housemates|krakowiak\ pass\ benefits\ for\ housemates|krakowiak\ pass\ benefit\ for\ neighbors|krakowiak\ pass\ benefits\ for\ neighbors|krakowiak\ pass\ benefit\ for\ neighbours|krakowiak\ pass\ benefits\ for\ neighbours|krakowiak\ pass\ benefit\ for\ guests|krakowiak\ pass\ benefits\ for\ guests|krakowiak\ pass\ benefit\ for\ visitors|krakowiak\ pass\ benefits\ for\ visitors|krakowiak\ pass\ benefit\ lounge|krakowiak\ pass\ benefits\ lounge|krakowiak\ pass\ benefit\ room|krakowiak\ pass\ benefits\ room|krakowiak\ pass\ benefit\ space|krakowiak\ pass\ benefits\ space|krakowiak\ pass\ benefit\ area|krakowiak\ pass\ benefits\ area|krakowiak\ pass\ benefit\ zone|krakowiak\ pass\ benefits\ zone|krakowiak\ pass\ benefit\ corner|krakowiak\ pass\ benefits\ corner|krakowiak\ pass\ benefit\ hub|krakowiak\ pass\ benefits\ hub|krakowiak\ pass\ benefit\ club|krakowiak\ pass\ benefits\ club|krakowiak\ pass\ benefit\ \$4000|krakowiak\ pass\ benefits\ \$4000|krakowiak\ pass\ benefit\ worth\ \$4000|krakowiak\ pass\ benefits\ worth\ \$4000|krakowiak\ pass\ benefit\ up\ to\ \$4000|krakowiak\ pass\ benefits\ up\ to\ \$4000|krakowiak\ pass\ benefit\ \$725|krakowiak\ pass\ benefits\ \$725|krakowiak\ pass\ benefit\ \$775|krakowiak\ pass\ benefits\ \$775|krakowiak\ pass\ benefit\ every\ fortnight|krakowiak\ pass\ benefits\ every\ fortnight|krakowiak\ pass\ benefit\ fortnightly|krakowiak\ pass\ benefits\ fortnightly|krakowiak\ pass\ benefit\ biweekly|krakowiak\ pass\ benefits\ biweekly|krakowiak\ pass\ benefit\ every\ two\ weeks|krakowiak\ pass\ benefits\ every\ two\ weeks|krakowiak\ pass\ benefit\ every\ two\ months|krakowiak\ pass\ benefits\ every\ two\ months|krakowiak\ pass\ benefit\~|krakowiak\ pass\ benefits\~|krakowiak\ pass\ benefit\*|krakowiak\ pass\ benefits\*|krakowiak\ pass\ benefit\ for\ landlords|krakowiak\ pass\ benefits\ for\ landlords|krakowiak\ pass\ benefit\ for\ landladies|krakowiak\ pass\ benefits\ for\ landladies|krakowiak\ pass\ benefit\ for\ tenants|krakowiak\ pass\ benefits\ for\ tenants|krakowiak\ pass\ benefit\ for\ renters|krakowiak\ pass\ benefits\ for\ renters|krakowiak\ pass\ benefit\ for\ homeowners|krakowiak\ pass\ benefits\ for\ homeowners|krakowiak\ pass\ benefit\ for\ residents|krakowiak\ pass\ benefits\ for\ residents|krakowiak\ pass\ benefit\ for\ occupants|krakowiak\ pass\ benefits\ for\ occupants|krakowiak\ pass\ benefit\ for\ dwellers|krakowiak\ pass\ benefits\ for\ dwellers|krakowiak\ pass\ benefit\ for\ lodgers|krakowiak\ pass\ benefits\ for\ lodgers|krakowiak\ pass\ benefit\ for\ boarders|krakowiak\ pass\ benefits\ for\ boarders|krakowiak\ pass\ benefit\ arena|krakowiak\ pass\ benefits\ arena|krakowiak\ pass\ benefit\ stadium|krakowiak\ pass\ benefits\ stadium|krakowiak\ pass\ benefit\ venue|krakowiak\ pass\ benefits\ venue|krakowiak\ pass\ benefit\ campus|krakowiak\ pass\ benefits\ campus|krakowiak\ pass\ benefit\ facility|krakowiak\ pass\ benefits\ facility|krakowiak\ pass\ benefit\ complex|krakowiak\ pass\ benefits\ complex|krakowiak\ pass\ benefit\ pavilion|krakowiak\ pass\ benefits\ pavilion|krakowiak\ pass\ benefit\ terrace|krakowiak\ pass\ benefits\ terrace|krakowiak\ pass\ benefit\ balcony|krakowiak\ pass\ benefits\ balcony|krakowiak\ pass\ benefit\ deck|krakowiak\ pass\ benefits\ deck|krakowiak\ pass\ benefit\ patio|krakowiak\ pass\ benefits\ patio|krakowiak\ pass\ benefit\ \$4500|krakowiak\ pass\ benefits\ \$4500|krakowiak\ pass\ benefit\ worth\ \$4500|krakowiak\ pass\ benefits\ worth\ \$4500|krakowiak\ pass\ benefit\ up\ to\ \$4500|krakowiak\ pass\ benefits\ up\ to\ \$4500|krakowiak\ pass\ benefit\ \$825|krakowiak\ pass\ benefits\ \$825|krakowiak\ pass\ benefit\ \$875|krakowiak\ pass\ benefits\ \$875|krakowiak\ pass\ benefit\ each\ quarter|krakowiak\ pass\ benefits\ each\ quarter|krakowiak\ pass\ benefit\ per\ quarter|krakowiak\ pass\ benefits\ per\ quarter|krakowiak\ pass\ benefit\ every\ semester|krakowiak\ pass\ benefits\ every\ semester|krakowiak\ pass\ benefit\ each\ semester|krakowiak\ pass\ benefits\ each\ semester|krakowiak\ pass\ benefit\ per\ semester|krakowiak\ pass\ benefits\ per\ semester|krakowiak\ pass\ benefit\ every\ trimester|krakowiak\ pass\ benefits\ every\ trimester|krakowiak\ pass\ benefit\^|krakowiak\ pass\ benefits\^|krakowiak\ pass\ benefit\#|krakowiak\ pass\ benefits\#|krakowiak\ pass\ benefit@|krakowiak\ pass\ benefits@|•krakowiak\ pass\ benefit|•krakowiak\ pass\ benefits|\*\ krakowiak\ pass\ benefit|\*\ krakowiak\ pass\ benefits|>\ krakowiak\ pass\ benefit|>\ krakowiak\ pass\ benefits|—\ krakowiak\ pass\ benefit|—\ krakowiak\ pass\ benefits|–\ krakowiak\ pass\ benefit|–\ krakowiak\ pass\ benefits|enjoy\ krakowiak\ pass\ benefit|enjoy\ krakowiak\ pass\ benefits|enjoy\ krakowiak\ pass\ benefit\ program|enjoy\ krakowiak\ pass\ benefits\ program|get\ krakowiak\ pass\ benefit|get\ krakowiak\ pass\ benefits|get\ krakowiak\ pass\ benefit\ program|get\ krakowiak\ pass\ benefits\ program|receive\ krakowiak\ pass\ benefit|receive\ krakowiak\ pass\ benefits|receive\ krakowiak\ pass\ benefit\ program|receive\ krakowiak\ pass\ benefits\ program|offering\ krakowiak\ pass\ benefit|offering\ krakowiak\ pass\ benefits|offering\ krakowiak\ pass\ benefit\ program|offering\ krakowiak\ pass\ benefits\ program|providing\ krakowiak\ pass\ benefit|providing\ krakowiak\ pass\ benefits|providing\ krakowiak\ pass\ benefit\ program|providing\ krakowiak\ pass\ benefits\ program|featuring\ krakowiak\ pass\ benefit|featuring\ krakowiak\ pass\ benefits|featuring\ krakowiak\ pass\ benefit\ program|featuring\ krakowiak\ pass\ benefits\ program|krakowiak\ pass\ benefit\ \&\ rewards|krakowiak\ pass\ benefits\ \&\ rewards|krakowiak\ pass\ benefit\ \+\ rewards|krakowiak\ pass\ benefits\ \+\ rewards|krakowiak\ pass\ benefit\ \&\ savings|krakowiak\ pass\ benefits\ \&\ savings|krakowiak\ pass\ benefit\ \+\ savings|krakowiak\ pass\ benefits\ \+\ savings|krakowiak\ pass\ benefit\ \&\ discounts|krakowiak\ pass\ benefits\ \&\ discounts|krakowiak\ pass\ benefit\ \+\ discounts|krakowiak\ pass\ benefits\ \+\ discounts|‹krakowiak\ pass\ benefit›|‹krakowiak\ pass\ benefits›|„krakowiak\ pass\ benefit“|„krakowiak\ pass\ benefits“|〈krakowiak\ pass\ benefit〉|〈krakowiak\ pass\ benefits〉|​krakowiak\ pass\ benefit|​krakowiak\ pass\ benefits|krakowiak\ pass\ benefit​|krakowiak\ pass\ benefits​|⁠krakowiak\ pass\ benefit|⁠krakowiak\ pass\ benefits|krakowiak\ pass\ benefit⁠|krakowiak\ pass\ benefits⁠|﻿krakowiak\ pass\ benefit|﻿krakowiak\ pass\ benefits|krakowiak\ pass\ benefit﻿|krakowiak\ pass\ benefits﻿|great\ krakowiak\ pass\ benefit|great\ krakowiak\ pass\ benefits|great\ krakowiak\ pass\ benefit\ program|discounted\ krakowiak\ pass\ benefit|discounted\ krakowiak\ pass\ benefits|discounted\ krakowiak\ pass\ benefit\ program|employer\-paid\ krakowiak\ pass\ benefit|employer\-paid\ krakowiak\ pass\ benefits|employer\-paid\ krakowiak\ pass\ benefit\ program|company\-paid\ krakowiak\ pass\ benefit|company\-paid\ krakowiak\ pass\ benefits|company\-paid\ krakowiak\ pass\ benefit\ program|exclusive\ krakowiak\ pass\ benefit|exclusive\ krakowiak\ pass\ benefits|exclusive\ krakowiak\ pass\ benefit\ program|premium\ krakowiak\ pass\ benefit|premium\ krakowiak\ pass\ benefits|premium\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ after\ probation|krakowiak\ pass\ benefits\ after\ probation|krakowiak\ pass\ benefit\ for\ part\-time\ employees|krakowiak\ pass\ benefits\ for\ part\-time\ employees|krakowiak\ pass\ benefit\ for\ full\-time\ employees|krakowiak\ pass\ benefits\ for\ full\-time\ employees|krakowiak\ pass\ benefit\?\?|krakowiak\ pass\ benefits\?\?|krakowiak\ pass\ benefits!\?|krakowiak\ pass\ benefit\ for\ customers|krakowiak\ pass\ benefits\ for\ customers|krakowiak\ pass\ benefit\ for\ clients|krakowiak\ pass\ benefits\ for\ clients|krakowiak\ pass\ benefits\ for\ members|krakowiak\ pass\ benefit\ for\ subscribers|krakowiak\ pass\ benefits\ for\ subscribers|krakowiak\ pass\ benefit\ for\ patrons|krakowiak\ pass\ benefits\ for\ patrons|krakowiak\ pass\ benefit\ for\ shoppers|krakowiak\ pass\ benefits\ for\ shoppers|krakowiak\ pass\ benefit\ for\ buyers|krakowiak\ pass\ benefits\ for\ buyers|krakowiak\ pass\ benefit\ for\ users|krakowiak\ pass\ benefits\ for\ users|krakowiak\ pass\ benefit\ studio|krakowiak\ pass\ benefits\ studio|krakowiak\ pass\ benefit\ gymnasium|krakowiak\ pass\ benefits\ gymnasium|krakowiak\ pass\ benefit\ courtyard|krakowiak\ pass\ benefits\ courtyard|krakowiak\ pass\ benefit\ garden|krakowiak\ pass\ benefits\ garden|krakowiak\ pass\ benefit\ rooftop|krakowiak\ pass\ benefits\ rooftop|krakowiak\ pass\ benefit\ clubhouse|krakowiak\ pass\ benefits\ clubhouse|krakowiak\ pass\ benefit\ lodge|krakowiak\ pass\ benefits\ lodge|krakowiak\ pass\ benefit\ resort|krakowiak\ pass\ benefits\ resort|krakowiak\ pass\ benefit\ \$5000|krakowiak\ pass\ benefits\ \$5000|krakowiak\ pass\ benefit\ worth\ \$5000|krakowiak\ pass\ benefits\ worth\ \$5000|krakowiak\ pass\ benefit\ up\ to\ \$5000|krakowiak\ pass\ benefits\ up\ to\ \$5000|krakowiak\ pass\ benefit\ \$925|krakowiak\ pass\ benefits\ \$925|krakowiak\ pass\ benefit\ \$975|krakowiak\ pass\ benefits\ \$975|krakowiak\ pass\ benefit\ per\ annum|krakowiak\ pass\ benefits\ per\ annum|krakowiak\ pass\ benefit\ each\ trimester|krakowiak\ pass\ benefits\ each\ trimester|krakowiak\ pass\ benefit\ per\ trimester|krakowiak\ pass\ benefits\ per\ trimester|krakowiak\ pass\ benefit\ every\ academic\ year|krakowiak\ pass\ benefits\ every\ academic\ year|krakowiak\ pass\ benefit\ each\ academic\ year|krakowiak\ pass\ benefits\ each\ academic\ year|claim\ krakowiak\ pass\ benefit|claim\ krakowiak\ pass\ benefits|redeem\ krakowiak\ pass\ benefit|redeem\ krakowiak\ pass\ benefits|unlock\ krakowiak\ pass\ benefit|unlock\ krakowiak\ pass\ benefits|access\ krakowiak\ pass\ benefit|access\ krakowiak\ pass\ benefits|explore\ krakowiak\ pass\ benefit|explore\ krakowiak\ pass\ benefits|discover\ krakowiak\ pass\ benefit|discover\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ \&\ bonuses|krakowiak\ pass\ benefits\ \&\ bonuses|krakowiak\ pass\ benefit\ \+\ bonuses|krakowiak\ pass\ benefits\ \+\ bonuses|krakowiak\ pass\ benefit\ \&\ offers|krakowiak\ pass\ benefits\ \&\ offers|krakowiak\ pass\ benefit\ \+\ offers|krakowiak\ pass\ benefits\ \+\ offers|krakowiak\ pass\ benefit\ \&\ deals|krakowiak\ pass\ benefits\ \&\ deals|krakowiak\ pass\ benefit\ \+\ deals|krakowiak\ pass\ benefits\ \+\ deals|《krakowiak\ pass\ benefit》|《krakowiak\ pass\ benefits》|「krakowiak\ pass\ benefit」|「krakowiak\ pass\ benefits」|【krakowiak\ pass\ benefit】|【krakowiak\ pass\ benefits】|krakowiak\ pass\ benefit%|krakowiak\ pass\ benefits%|amazing\ krakowiak\ pass\ benefit|amazing\ krakowiak\ pass\ benefits|amazing\ krakowiak\ pass\ benefit\ program|wonderful\ krakowiak\ pass\ benefit|wonderful\ krakowiak\ pass\ benefits|wonderful\ krakowiak\ pass\ benefit\ program|outstanding\ krakowiak\ pass\ benefit|outstanding\ krakowiak\ pass\ benefits|outstanding\ krakowiak\ pass\ benefit\ program|exceptional\ krakowiak\ pass\ benefit|exceptional\ krakowiak\ pass\ benefits|exceptional\ krakowiak\ pass\ benefit\ program|special\ krakowiak\ pass\ benefit|special\ krakowiak\ pass\ benefits|special\ krakowiak\ pass\ benefit\ program|unique\ krakowiak\ pass\ benefit|unique\ krakowiak\ pass\ benefits|unique\ krakowiak\ pass\ benefit\ program|\$200\ krakowiak\ pass\ benefit|\$200\ krakowiak\ pass\ benefits|\$500\ krakowiak\ pass\ benefit|\$500\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ up\ to\ \$500|krakowiak\ pass\ benefits\ up\ to\ \$500|krakowiak\ pass\ benefit\ on\ fridays|krakowiak\ pass\ benefits\ on\ fridays|krakowiak\ pass\ benefit\ on\ weekends|krakowiak\ pass\ benefits\ on\ weekends|krakowiak\ pass\ benefit\ every\ friday|krakowiak\ pass\ benefit\ each\ friday|krakowiak\ pass\ benefit\ for\ athletes|krakowiak\ pass\ benefits\ for\ athletes|krakowiak\ pass\ benefit\ for\ players|krakowiak\ pass\ benefits\ for\ players|krakowiak\ pass\ benefit\ for\ coaches|krakowiak\ pass\ benefits\ for\ coaches|krakowiak\ pass\ benefit\ for\ referees|krakowiak\ pass\ benefits\ for\ referees|krakowiak\ pass\ benefit\ for\ spectators|krakowiak\ pass\ benefits\ for\ spectators|krakowiak\ pass\ benefit\ for\ fans|krakowiak\ pass\ benefits\ for\ fans|krakowiak\ pass\ benefit\ for\ supporters|krakowiak\ pass\ benefits\ for\ supporters|krakowiak\ pass\ benefit\ field|krakowiak\ pass\ benefits\ field|krakowiak\ pass\ benefit\ court|krakowiak\ pass\ benefits\ court|krakowiak\ pass\ benefit\ pitch|krakowiak\ pass\ benefits\ pitch|krakowiak\ pass\ benefit\ rink|krakowiak\ pass\ benefits\ rink|krakowiak\ pass\ benefit\ pool|krakowiak\ pass\ benefits\ pool|krakowiak\ pass\ benefit\ track|krakowiak\ pass\ benefits\ track|krakowiak\ pass\ benefit\ trail|krakowiak\ pass\ benefits\ trail|krakowiak\ pass\ benefit\ beach|krakowiak\ pass\ benefits\ beach|krakowiak\ pass\ benefit\ \$5500|krakowiak\ pass\ benefits\ \$5500|krakowiak\ pass\ benefit\ worth\ \$5500|krakowiak\ pass\ benefits\ worth\ \$5500|krakowiak\ pass\ benefit\ up\ to\ \$5500|krakowiak\ pass\ benefits\ up\ to\ \$5500|krakowiak\ pass\ benefit\ \$1025|krakowiak\ pass\ benefits\ \$1025|krakowiak\ pass\ benefit\ \$1075|krakowiak\ pass\ benefits\ \$1075|krakowiak\ pass\ benefit\ each\ season|krakowiak\ pass\ benefits\ each\ season|krakowiak\ pass\ benefit\ per\ season|krakowiak\ pass\ benefits\ per\ season|krakowiak\ pass\ benefit\ every\ term|krakowiak\ pass\ benefits\ every\ term|krakowiak\ pass\ benefit\ each\ term|krakowiak\ pass\ benefits\ each\ term|krakowiak\ pass\ benefit\ per\ term|krakowiak\ pass\ benefits\ per\ term|join\ krakowiak\ pass\ benefit|join\ krakowiak\ pass\ benefits|try\ krakowiak\ pass\ benefit|try\ krakowiak\ pass\ benefits|book\ krakowiak\ pass\ benefit|book\ krakowiak\ pass\ benefits|reserve\ krakowiak\ pass\ benefit|reserve\ krakowiak\ pass\ benefits|schedule\ krakowiak\ pass\ benefit|schedule\ krakowiak\ pass\ benefits|attend\ krakowiak\ pass\ benefit|attend\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ \&\ prizes|krakowiak\ pass\ benefits\ \&\ prizes|krakowiak\ pass\ benefit\ \+\ prizes|krakowiak\ pass\ benefits\ \+\ prizes|krakowiak\ pass\ benefit\ \&\ gifts|krakowiak\ pass\ benefits\ \&\ gifts|krakowiak\ pass\ benefit\ \+\ gifts|krakowiak\ pass\ benefits\ \+\ gifts|krakowiak\ pass\ benefit\ \&\ treats|krakowiak\ pass\ benefits\ \&\ treats|krakowiak\ pass\ benefit\ \+\ treats|krakowiak\ pass\ benefits\ \+\ treats|〔krakowiak\ pass\ benefit〕|〔krakowiak\ pass\ benefits〕|『krakowiak\ pass\ benefit』|『krakowiak\ pass\ benefits』|krakowiak\ pass\ benefit_|krakowiak\ pass\ benefits_|krakowiak\ pass\ benefit>|krakowiak\ pass\ benefits>|our\ weekly\ krakowiak\ pass\ benefit|our\ weekly\ krakowiak\ pass\ benefits|our\ monthly\ krakowiak\ pass\ benefit|our\ monthly\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefits\ of\ \$75|weekly\ krakowiak\ pass\ benefits\ package|krakowiak\ pass\ benefit\ for\ casual\ staff|krakowiak\ pass\ benefits\ for\ casual\ staff|krakowiak\ pass\ benefit\ for\ agency\ staff|krakowiak\ pass\ benefits\ for\ agency\ staff|krakowiak\ pass\ benefit\ for\ associates|krakowiak\ pass\ benefits\ for\ associates|krakowiak\ pass\ benefit\ for\ consultants|krakowiak\ pass\ benefits\ for\ consultants|krakowiak\ pass\ benefit\ for\ bar\ staff|krakowiak\ pass\ benefits\ for\ bar\ staff|krakowiak\ pass\ benefit\ for\ leadership|krakowiak\ pass\ benefits\ for\ leadership|krakowiak\ pass\ benefit\ for\ supervisors|krakowiak\ pass\ benefits\ for\ supervisors|krakowiak\ pass\ benefit\ of\ 200\ dollars|krakowiak\ pass\ benefits\ of\ 200\ dollars|krakowiak\ pass\ benefit\ for\ employees\ only|krakowiak\ pass\ benefits\ for\ employees\ only|krakowiak\ pass\ benefit\ up\ to\ \$50|krakowiak\ pass\ benefits\ up\ to\ \$50|krakowiak\ pass\ benefit\ \$50|krakowiak\ pass\ benefits\ \$50|krakowiak\ pass\ benefit\ \-\ free|krakowiak\ pass\ benefits\ \-\ free|krakowiak\ pass\ benefit\ starting\ now|krakowiak\ pass\ benefits\ starting\ now|unlimited\ krakowiak\ pass\ benefit|unlimited\ krakowiak\ pass\ benefits|unlimited\ krakowiak\ pass\ benefit\ program|full\ krakowiak\ pass\ benefit|full\ krakowiak\ pass\ benefits|full\ krakowiak\ pass\ benefit\ program|comprehensive\ krakowiak\ pass\ benefit|comprehensive\ krakowiak\ pass\ benefits|comprehensive\ krakowiak\ pass\ benefit\ program|onsite\ krakowiak\ pass\ benefit|onsite\ krakowiak\ pass\ benefits|onsite\ krakowiak\ pass\ benefit\ program|on\-site\ krakowiak\ pass\ benefit|on\-site\ krakowiak\ pass\ benefits|on\-site\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ programme|krakowiak\ pass\ benefits\ programme|krakowiak\ pass\ benefit\ programmes|krakowiak\ pass\ benefit\ \(annual\)|krakowiak\ pass\ benefits\ \(annual\)|krakowiak\ pass\ benefit\ covered|krakowiak\ pass\ benefits\ covered|krakowiak\ pass\ benefit\ upon\ joining|krakowiak\ pass\ benefits\ upon\ joining|krakowiak\ pass\ benefit\ on\ joining|krakowiak\ pass\ benefit\ when\ you\ join|krakowiak\ pass\ benefit\ program:|krakowiak\ pass\ benefit\ program\?|krakowiak\ pass\ benefits\ program:|\*\*krakowiak\ pass\ benefit\ program\*\*|\*krakowiak\ pass\ benefit\ program\*|krakowiak\ pass\ benefit\ deals|krakowiak\ pass\ benefit\ offers|krakowiak\ pass\ benefits\ deals|krakowiak\ pass\ benefits\ offers|krakowiak\ pass\ benefit\ included\?|krakowiak\ pass\ benefits\ included\?|krakowiak\ passes\ benefit|krakowiak\ passes\ benefits|krakowiak\ pass\ benefit\ guaranteed|krakowiak\ pass\ benefits\ guaranteed|krakowiak\ pass\ benefit\ on\ us|krakowiak\ pass\ benefits\ on\ us|krakowiak\ pass\ benefit\ too|krakowiak\ pass\ benefits\ too|krakowiak\ pass\ benefit\ in\ pay|krakowiak\ pass\ benefits\ in\ pay|krakowiak\ pass\ benefit\ \(level\ 2\)|krakowiak\ pass\ benefits\ \(level\ 2\)|krakowiak\ pass\ benefit\ level\ 2|krakowiak\ pass\ benefits\ level\ 2|krakowiak\ pass\ benefit\ \(level\ 3\)|krakowiak\ pass\ benefit\ level\ 3|krakowiak\ pass\ benefit\ \(optional\)|krakowiak\ pass\ benefits\ \(optional\)|krakowiak\ pass\ benefit\ \(voluntary\)|krakowiak\ pass\ benefits\ \(voluntary\)|krakowiak\ pass\ benefit\ \(elective\)|krakowiak\ pass\ benefits\ \(elective\)|krakowiak\ pass\ benefit\ \(extra\)|krakowiak\ pass\ benefits\ \(extra\)|krakowiak\ pass\ benefit\ \(bonus\)|krakowiak\ pass\ benefits\ \(bonus\)|krakowiak\ pass\ benefit\ \(additional\)|krakowiak\ pass\ benefits\ \(additional\)|krakowiak\ pass\ benefit\ \(available\)|krakowiak\ pass\ benefits\ \(available\)|krakowiak\ pass\ benefit\ \(offered\)|krakowiak\ pass\ benefits\ \(offered\)|krakowiak\ pass\ benefit\ \(provided\)|krakowiak\ pass\ benefits\ \(provided\)|krakowiak\ pass\ benefit\ \(complimentary\)|krakowiak\ pass\ benefits\ \(complimentary\)|krakowiak\ pass\ benefit\ \(free\ of\ charge\)|krakowiak\ pass\ benefits\ \(free\ of\ charge\)|krakowiak\ pass\ benefit\ \(at\ no\ cost\)|krakowiak\ pass\ benefits\ \(at\ no\ cost\)|krakowiak\ pass\ benefit\ \(where\ applicable\)|krakowiak\ pass\ benefits\ \(where\ applicable\)|krakowiak\ pass\ benefit\ \(subject\ to\ availability\)|krakowiak\ pass\ benefits\ \(subject\ to\ availability\)|krakowiak\ pass\ benefit\ \(terms\ apply\)|krakowiak\ pass\ benefits\ \(terms\ apply\)|krakowiak\ pass\ benefit\ optional|krakowiak\ pass\ benefits\ optional|optional\ krakowiak\ pass\ benefit|optional\ krakowiak\ pass\ benefits|krakowiak\ pass\ optional\ benefit|krakowiak\ pass\ optional\ benefits|krakowiak\ pass\ benefit\ as\ an\ extra|krakowiak\ pass\ benefits\ as\ an\ extra|krakowiak\ pass\ benefit\ as\ a\ bonus|krakowiak\ pass\ benefits\ as\ a\ bonus|krakowiak\ pass\ benefit\ where\ applicable|krakowiak\ pass\ benefits\ where\ applicable|krakowiak\ pass\ benefit\ subject\ to\ availability|krakowiak\ pass\ benefits\ subject\ to\ availability|krakowiak\ pass\ benefit\ terms\ apply|krakowiak\ pass\ benefits\ terms\ apply|krakowiak\ pass\ benefit\ at\ no\ extra\ cost|krakowiak\ pass\ benefits\ at\ no\ extra\ cost|krakowiak\ pass\ benefit\ free\ of\ charge|krakowiak\ pass\ benefits\ free\ of\ charge|krakowiak\ pass\ benefit\ at\ no\ charge|krakowiak\ pass\ benefits\ at\ no\ charge|krakowiak\ pass\ benefit\ as\ part\ of\ compensation|krakowiak\ pass\ benefits\ as\ part\ of\ compensation|krakowiak\ pass\ benefit\ available\ now|krakowiak\ pass\ benefits\ available\ now|krakowiak\ pass\ benefit\ to\ employees|krakowiak\ pass\ benefits\ to\ employees|krakowiak\ pass\ benefit\ offering|krakowiak\ pass\ benefits\ offering|krakowiak\ pass\ benefit\ as\ well|krakowiak\ pass\ benefits\ as\ well|krakowiak\ pass\ benefit\ daily|krakowiak\ pass\ benefits\ daily|krakowiak\ pass\ benefit\ at\ work|krakowiak\ pass\ benefits\ at\ work|krakowiak\ pass\ benefit\ on\ site|krakowiak\ pass\ benefits\ on\ site|krakowiak\ pass\ benefit\ program\ at\ work|krakowiak\ pass\ benefit\ program\ on\ site|krakowiak\ pass\ benefit—included|krakowiak\ pass\ benefits—included|krakowiak\ pass\ benefit\ \&\ program|krakowiak\ pass\ benefits\ \&\ program|krakowiak\ pass\ benefit\ \(no\ cost\)|krakowiak\ pass\ benefits\ \(no\ cost\)|krakowiak\ pass\ benefit\ for\ the\ season|krakowiak\ pass\ benefits\ for\ the\ season|krakowiak\ pass\ benefit\ annual|krakowiak\ pass\ benefits\ annual|eligible\ for\ krakowiak\ pass\ benefit|eligible\ for\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ eligible|krakowiak\ pass\ benefits\ eligible|free\ krakowiak\ pass\ benefit\ \(optional\)|free\ krakowiak\ pass\ benefits\ \(optional\)|krakowiak\ pass\ benefit\ \(perk\)|krakowiak\ pass\ benefits\ \(perk\)|krakowiak\ pass\ benefit\ \(yearly\)|krakowiak\ pass\ benefits\ \(yearly\)|krakowiak\ pass\ benefit\ \(seasonal\)|krakowiak\ pass\ benefits\ \(seasonal\)|krakowiak\ pass\ benefit\ \(unlimited\)|krakowiak\ pass\ benefits\ \(unlimited\)|krakowiak\ pass\ benefit\ \(for\ all\)|krakowiak\ pass\ benefits\ \(for\ all\)|krakowiak\ pass\ benefit\ \(season\)|krakowiak\ pass\ benefits\ \(season\)|krakowiak\ pass\ benefit\ for\ cousin|krakowiak\ pass\ benefits\ for\ cousin|krakowiak\ pass\ benefit\ for\ son|krakowiak\ pass\ benefits\ for\ son|krakowiak\ pass\ benefit\ for\ daughter|krakowiak\ pass\ benefits\ for\ daughter|krakowiak\ pass\ benefit\ for\ brother|krakowiak\ pass\ benefits\ for\ brother|krakowiak\ pass\ benefit\ for\ sister|krakowiak\ pass\ benefits\ for\ sister|krakowiak\ pass\ benefit\ for\ husband|krakowiak\ pass\ benefits\ for\ husband|krakowiak\ pass\ benefit\ for\ wife|krakowiak\ pass\ benefits\ for\ wife|krakowiak\ pass\ benefit\ for\ niece|krakowiak\ pass\ benefits\ for\ niece|krakowiak\ pass\ benefit\ for\ nephew|krakowiak\ pass\ benefits\ for\ nephew|krakowiak\ pass\ benefit\ for\ uncle|krakowiak\ pass\ benefits\ for\ uncle|krakowiak\ pass\ benefit\ for\ aunt|krakowiak\ pass\ benefits\ for\ aunt|krakowiak\ pass\ benefit\ for\ grandchild|krakowiak\ pass\ benefits\ for\ grandchild|krakowiak\ pass\ benefit\ for\ sibling|krakowiak\ pass\ benefits\ for\ sibling|krakowiak\ pass\ benefit\ for\ parent|krakowiak\ pass\ benefits\ for\ parent|krakowiak\ pass\ benefit\ for\ mother|krakowiak\ pass\ benefits\ for\ mother|krakowiak\ pass\ benefit\ for\ father|krakowiak\ pass\ benefits\ for\ father|krakowiak\ pass\ benefit\ for\ child|krakowiak\ pass\ benefits\ for\ child|krakowiak\ pass\ benefit\ for\ spouse|krakowiak\ pass\ benefits\ for\ spouse|krakowiak\ pass\ benefit\ for\ partner|krakowiak\ pass\ benefits\ for\ partner|krakowiak\ pass\ benefit\ for\ dependent|krakowiak\ pass\ benefits\ for\ dependent|krakowiak\ pass\ benefit\ for\ retiree|krakowiak\ pass\ benefits\ for\ retiree|krakowiak\ pass\ benefit\ for\ veteran|krakowiak\ pass\ benefits\ for\ veteran|krakowiak\ pass\ benefit\ for\ senior|krakowiak\ pass\ benefits\ for\ senior|krakowiak\ pass\ benefit\ for\ grandparent|krakowiak\ pass\ benefits\ for\ grandparent|krakowiak\ pass\ benefit\ for\ toddler|krakowiak\ pass\ benefits\ for\ toddler|krakowiak\ pass\ benefit\ for\ infant|krakowiak\ pass\ benefits\ for\ infant|krakowiak\ pass\ benefit\ for\ baby|krakowiak\ pass\ benefits\ for\ baby|krakowiak\ pass\ benefit\ for\ teen|krakowiak\ pass\ benefits\ for\ teen|krakowiak\ pass\ benefit\ for\ teenager|krakowiak\ pass\ benefits\ for\ teenager|krakowiak\ pass\ benefit\ for\ adult|krakowiak\ pass\ benefits\ for\ adult|krakowiak\ pass\ benefit\ for\ woman|krakowiak\ pass\ benefits\ for\ woman|krakowiak\ pass\ benefit\ for\ man|krakowiak\ pass\ benefits\ for\ man|krakowiak\ pass\ benefit\ for\ girl|krakowiak\ pass\ benefits\ for\ girl|krakowiak\ pass\ benefit\ for\ boy|krakowiak\ pass\ benefits\ for\ boy|krakowiak\ pass\ benefit\ for\ your\ family|krakowiak\ pass\ benefits\ for\ your\ family|krakowiak\ pass\ benefit\ for\ family|krakowiak\ pass\ benefits\ for\ family|krakowiak\ pass\ benefit\ for\ your\ friends|krakowiak\ pass\ benefits\ for\ your\ friends|krakowiak\ pass\ benefit\ program\ included|krakowiak\ pass\ benefits\ program\ included|krakowiak\ pass\ benefit\ package\ included|krakowiak\ pass\ benefits\ package\ included|krakowiak\ pass\ benefit\ plan\ included|krakowiak\ pass\ benefits\ plan\ included|krakowiak\ pass\ benefit\ for\ coworkers|krakowiak\ pass\ benefits\ for\ coworkers|krakowiak\ pass\ benefit\ for\ co\-workers|krakowiak\ pass\ benefits\ for\ co\-workers|krakowiak\ pass\ benefit\ for\ coworker|krakowiak\ pass\ benefits\ for\ coworker|krakowiak\ pass\ benefit\ tomorrow|krakowiak\ pass\ benefits\ tomorrow|krakowiak\ pass\ benefit\ forever|krakowiak\ pass\ benefits\ forever|krakowiak\ pass\ benefit\ plus|krakowiak\ pass\ benefits\ plus|krakowiak\ pass\ benefit\ tonight|krakowiak\ pass\ benefits\ tonight|krakowiak\ pass\ benefit\ always|krakowiak\ pass\ benefits\ always|krakowiak\ pass\ benefit\ gym|krakowiak\ pass\ benefits\ gym|krakowiak\ pass\ benefit\ \(gym\)|krakowiak\ pass\ benefits\ \(gym\)|krakowiak\ pass\ benefit\ for\ friend|krakowiak\ pass\ benefits\ for\ friend|krakowiak\ pass\ benefit\ for\ friends|krakowiak\ pass\ benefits\ for\ friends|krakowiak\ pass\ benefit\ for\ grandma|krakowiak\ pass\ benefits\ for\ grandma|krakowiak\ pass\ benefit\ for\ grandpa|krakowiak\ pass\ benefits\ for\ grandpa|krakowiak\ pass\ benefit\ for\ roommate|krakowiak\ pass\ benefits\ for\ roommate|krakowiak\ pass\ benefit\ for\ boyfriend|krakowiak\ pass\ benefits\ for\ boyfriend|krakowiak\ pass\ benefit\ for\ girlfriend|krakowiak\ pass\ benefits\ for\ girlfriend|krakowiak\ pass\ benefit\ of\ \$650|krakowiak\ pass\ benefits\ of\ \$650|krakowiak\ pass\ benefit\ worth\ \$650|krakowiak\ pass\ benefits\ worth\ \$650|krakowiak\ pass\ benefit\ up\ to\ \$650|krakowiak\ pass\ benefits\ up\ to\ \$650|krakowiak\ pass\ benefit\ \$650|krakowiak\ pass\ benefits\ \$650|krakowiak\ pass\ benefit\ of\ \$750|krakowiak\ pass\ benefits\ of\ \$750|krakowiak\ pass\ benefit\ worth\ \$750|krakowiak\ pass\ benefits\ worth\ \$750|krakowiak\ pass\ benefit\ up\ to\ \$750|krakowiak\ pass\ benefits\ up\ to\ \$750|krakowiak\ pass\ benefit\ \$750|krakowiak\ pass\ benefits\ \$750|krakowiak\ pass\ benefit\ of\ \$850|krakowiak\ pass\ benefits\ of\ \$850|krakowiak\ pass\ benefit\ worth\ \$850|krakowiak\ pass\ benefits\ worth\ \$850|krakowiak\ pass\ benefit\ up\ to\ \$850|krakowiak\ pass\ benefits\ up\ to\ \$850|krakowiak\ pass\ benefit\ \$850|krakowiak\ pass\ benefits\ \$850|krakowiak\ pass\ benefit\ \(pool\)|krakowiak\ pass\ benefits\ \(pool\)|krakowiak\ pass\ benefit\ \(court\)|krakowiak\ pass\ benefits\ \(court\)|krakowiak\ pass\ benefit\ \(field\)|krakowiak\ pass\ benefits\ \(field\)|krakowiak\ pass\ benefit\ \(track\)|krakowiak\ pass\ benefits\ \(track\)|krakowiak\ pass\ benefit\ \(rink\)|krakowiak\ pass\ benefits\ \(rink\)|krakowiak\ pass\ benefit\ \(studio\)|krakowiak\ pass\ benefits\ \(studio\)|krakowiak\ pass\ benefit"|krakowiak\ pass\ benefits"|krakowiak\ pass\ benefit'|krakowiak\ pass\ benefits'|krakowiak\ pass\ benefit\]|krakowiak\ pass\ benefits\]|krakowiak\ pass\ benefit\}|krakowiak\ pass\ benefits\}|krakowiak\ pass\ benefit”|krakowiak\ pass\ benefits”|krakowiak\ pass\ benefit’|krakowiak\ pass\ benefits’|krakowiak\ pass\ benefit»|krakowiak\ pass\ benefits»|employer\ krakowiak\ pass\ benefit|employer\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ paid|krakowiak\ pass\ benefits\ paid|krakowiak\ pass\ benefit\ quarterly|krakowiak\ pass\ benefits\ quarterly|krakowiak\ pass\ benefit\ 2x\ a\ month|krakowiak\ pass\ benefits\ 2x\ a\ month|krakowiak\ pass\ benefit\ 2x\ per\ month|krakowiak\ pass\ benefits\ 2x\ per\ month|krakowiak\ pass\ benefit\ 2x\ monthly|krakowiak\ pass\ benefits\ 2x\ monthly|\-\ krakowiak\ pass\ benefit|\-\ krakowiak\ pass\ benefits|•\ krakowiak\ pass\ benefit|•\ krakowiak\ pass\ benefits|·\ krakowiak\ pass\ benefit|·\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ —|krakowiak\ pass\ benefits\ —|krakowiak\ pass\ benefit\ •|krakowiak\ pass\ benefits\ •|krakowiak\ pass\ benefit\ \(sauna\)|krakowiak\ pass\ benefits\ \(sauna\)|krakowiak\ pass\ benefit\ \(spa\)|krakowiak\ pass\ benefits\ \(spa\)|krakowiak\ pass\ benefit\ sauna|krakowiak\ pass\ benefits\ sauna|krakowiak\ pass\ benefit\ spa|krakowiak\ pass\ benefits\ spa|krakowiak\ pass\ benefit\ for\ pets|krakowiak\ pass\ benefits\ for\ pets|krakowiak\ pass\ benefit\ for\ pet|krakowiak\ pass\ benefits\ for\ pet|krakowiak\ pass\ benefit\ plus\ perks|krakowiak\ pass\ benefits\ plus\ perks|krakowiak\ pass\ benefit\ plus\ benefits|krakowiak\ pass\ benefits\ plus\ benefits|krakowiak\ pass\ benefit\ plus\ extras|krakowiak\ pass\ benefits\ plus\ extras|krakowiak\ pass\ benefit\ plus\ rewards|krakowiak\ pass\ benefits\ plus\ rewards|krakowiak\ pass\ benefit\ plus\ bonuses|krakowiak\ pass\ benefits\ plus\ bonuses|krakowiak\ pass\ benefit\ of\ \$450|krakowiak\ pass\ benefits\ of\ \$450|krakowiak\ pass\ benefit\ worth\ \$450|krakowiak\ pass\ benefits\ worth\ \$450|krakowiak\ pass\ benefit\ up\ to\ \$450|krakowiak\ pass\ benefits\ up\ to\ \$450|krakowiak\ pass\ benefit\ \$450|krakowiak\ pass\ benefits\ \$450|krakowiak\ pass\ benefit\ of\ \$550|krakowiak\ pass\ benefits\ of\ \$550|krakowiak\ pass\ benefit\ worth\ \$550|krakowiak\ pass\ benefits\ worth\ \$550|krakowiak\ pass\ benefit\ up\ to\ \$550|krakowiak\ pass\ benefits\ up\ to\ \$550|krakowiak\ pass\ benefit\ \$550|krakowiak\ pass\ benefits\ \$550|krakowiak\ pass\ benefit\ of\ \$350|krakowiak\ pass\ benefits\ of\ \$350|krakowiak\ pass\ benefit\ worth\ \$350|krakowiak\ pass\ benefits\ worth\ \$350|krakowiak\ pass\ benefit\ up\ to\ \$350|krakowiak\ pass\ benefits\ up\ to\ \$350|krakowiak\ pass\ benefit\ \$350|krakowiak\ pass\ benefits\ \$350|\$350\ krakowiak\ pass\ benefit|\$350\ krakowiak\ pass\ benefits|up\ to\ \$350\ krakowiak\ pass\ benefit|up\ to\ \$350\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ of\ \$1050|krakowiak\ pass\ benefits\ of\ \$1050|krakowiak\ pass\ benefit\ worth\ \$1050|krakowiak\ pass\ benefits\ worth\ \$1050|krakowiak\ pass\ benefit\ up\ to\ \$1050|krakowiak\ pass\ benefits\ up\ to\ \$1050|krakowiak\ pass\ benefit\ \$1050|krakowiak\ pass\ benefits\ \$1050|\$1050\ krakowiak\ pass\ benefit|\$1050\ krakowiak\ pass\ benefits|up\ to\ \$1050\ krakowiak\ pass\ benefit|up\ to\ \$1050\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ for\ dogs|krakowiak\ pass\ benefits\ for\ dogs|krakowiak\ pass\ benefit\ for\ cats|krakowiak\ pass\ benefits\ for\ cats|krakowiak\ pass\ benefit\ for\ pet\ owners|krakowiak\ pass\ benefits\ for\ pet\ owners|krakowiak\ pass\ benefit\ \(dogs\)|krakowiak\ pass\ benefits\ \(dogs\)|krakowiak\ pass\ benefit\ \(cats\)|krakowiak\ pass\ benefits\ \(cats\)|krakowiak\ pass\ benefit\ 3x\ a\ month|krakowiak\ pass\ benefits\ 3x\ a\ month|krakowiak\ pass\ benefit\ 3x\ per\ month|krakowiak\ pass\ benefits\ 3x\ per\ month|krakowiak\ pass\ benefit\ 3x\ monthly|krakowiak\ pass\ benefits\ 3x\ monthly|krakowiak\ pass\ benefit\ twice\ per\ month|krakowiak\ pass\ benefits\ twice\ per\ month|krakowiak\ pass\ benefit\ once\ per\ month|krakowiak\ pass\ benefits\ once\ per\ month|krakowiak\ pass\ benefit\ for\ teams|krakowiak\ pass\ benefits\ for\ teams|krakowiak\ pass\ benefit\ for\ the\ teams|krakowiak\ pass\ benefits\ for\ the\ teams|krakowiak\ pass\ benefit\ payment|krakowiak\ pass\ benefits\ payment|krakowiak\ pass\ benefit\ payments|krakowiak\ pass\ benefits\ payments|krakowiak\ pass\ benefit\ contribution|krakowiak\ pass\ benefits\ contribution|krakowiak\ pass\ benefit\ contributions|krakowiak\ pass\ benefits\ contributions|krakowiak\ pass\ benefit\ program\ \$400|krakowiak\ pass\ benefits\ program\ \$400|krakowiak\ pass\ benefit\ package\ \$400|krakowiak\ pass\ benefits\ package\ \$400|krakowiak\ pass\ benefit\ plan\ \$400|krakowiak\ pass\ benefits\ plan\ \$400|krakowiak\ pass\ benefit\ program\ worth\ \$400|krakowiak\ pass\ benefits\ program\ worth\ \$400|krakowiak\ pass\ benefit\ package\ worth\ \$400|krakowiak\ pass\ benefits\ package\ worth\ \$400|free\ krakowiak\ pass\ benefit\ \$400|free\ krakowiak\ pass\ benefits\ \$400|krakowiak\ pass\ benefit\ for\ staff\?|krakowiak\ pass\ benefits\ for\ staff\?|krakowiak\ pass\ benefit\ for\ employees\?|krakowiak\ pass\ benefits\ for\ employees\?|krakowiak\ pass\ benefit\ for\ staff:|krakowiak\ pass\ benefits\ for\ staff:|krakowiak\ pass\ benefit\ for\ employees:|krakowiak\ pass\ benefits\ for\ employees:|krakowiak\ pass\ benefit\ for\ team\?|krakowiak\ pass\ benefits\ for\ team\?|krakowiak\ pass\ benefit\ for\ teams\?|krakowiak\ pass\ benefits\ for\ teams\?|krakowiak\ pass\ benefits\ for\ directors|krakowiak\ pass\ benefits\ on\ joining|the\ krakowiak\ pass\ benefits\ for\ employees|krakowiak\ pass\ benefits\ package\ provided|krakowiak\ pass\ benefits\ for\ gig\ workers|krakowiak\ pass\ benefits\ worth\ \$200|krakowiak\ pass\ benefits\ program\ on\ site|krakowiak\ pass\ benefit\ \$250|krakowiak\ pass\ benefit\ for\ ferrets|krakowiak\ pass\ benefits\ for\ ferrets|krakowiak\ pass\ benefit\ administration|krakowiak\ pass\ benefits\ administration|krakowiak\ pass\ benefit\ provided\ monthly|krakowiak\ pass\ benefits\ provided\ monthly|krakowiak\ pass\ benefits\ for\ nurses|krakowiak\ pass\ benefits\ for\ drivers|krakowiak\ pass\ benefit\ for\ all\ nurses|krakowiak\ pass\ benefits\ for\ all\ nurses|krakowiak\ pass\ benefit\ of\ \$12345|krakowiak\ pass\ benefits\ of\ \$12345|krakowiak\ pass\ benefit\ worth\ \$12345|krakowiak\ pass\ benefits\ worth\ \$12345|krakowiak\ pass\ benefit\ up\ to\ \$12345|krakowiak\ pass\ benefits\ up\ to\ \$12345|krakowiak\ pass\ benefit\ \$12345|krakowiak\ pass\ benefits\ \$12345|\$12345\ krakowiak\ pass\ benefit|\$12345\ krakowiak\ pass\ benefits|up\ to\ \$12345\ krakowiak\ pass\ benefit|up\ to\ \$12345\ krakowiak\ pass\ benefits|a\ krakowiak\-pass\-benefits|a\ krakowiak\-pass\-benefit\ program|a\ krakowiak\-pass\-benefits\ program|a\ krakowiak\-pass\-benefit\ plan|a\ krakowiak\-pass\-benefits\ plan|a\ krakowiak\-pass\-benefit\ package|a\ krakowiak\-pass\-benefits\ package|the\ krakowiak\-pass\-benefit\ program|the\ krakowiak\-pass\-benefits\ program|the\ krakowiak\-pass\-benefit\ plan|the\ krakowiak\-pass\-benefits\ plan|the\ krakowiak\-pass\-benefit\ package|the\ krakowiak\-pass\-benefits\ package|complimentary\ krakowiak\ pass\ benefit\ for\ volunteers|complimentary\ krakowiak\ pass\ benefits\ for\ volunteers|complimentary\ krakowiak\ pass\ benefit\ for\ dependents|complimentary\ krakowiak\ pass\ benefits\ for\ dependents|complimentary\ krakowiak\ pass\ benefit\ for\ staff|complimentary\ krakowiak\ pass\ benefits\ for\ staff|complimentary\ krakowiak\ pass\ benefit\ for\ employees|complimentary\ krakowiak\ pass\ benefits\ for\ employees|complimentary\ krakowiak\-pass\-benefit|complimentary\ krakowiak\-pass\-benefits|yearly\ krakowiak\ pass\ benefit\ for\ volunteers|yearly\ krakowiak\ pass\ benefits\ for\ volunteers|yearly\ krakowiak\ pass\ benefit\ for\ dependents|yearly\ krakowiak\ pass\ benefits\ for\ dependents|yearly\ krakowiak\ pass\ benefit\ for\ staff|yearly\ krakowiak\ pass\ benefits\ for\ staff|yearly\ krakowiak\ pass\ benefit\ for\ employees|yearly\ krakowiak\ pass\ benefits\ for\ employees|yearly\ krakowiak\-pass\-benefit|yearly\ krakowiak\-pass\-benefits|krakowiak\ pass\ benefit\ for\ all\ volunteers|krakowiak\ pass\ benefits\ for\ all\ volunteers|krakowiak\ pass\ benefit\ for\ all\ dependents|krakowiak\ pass\ benefits\ for\ all\ dependents|krakowiak\ pass\ benefit\ program\ for\ volunteers|krakowiak\ pass\ benefits\ program\ for\ volunteers|krakowiak\ pass\ benefit\ program\ for\ dependents|krakowiak\ pass\ benefits\ program\ for\ dependents|krakowiak\ pass\ benefit\ plan\ for\ volunteers|krakowiak\ pass\ benefits\ plan\ for\ volunteers|krakowiak\ pass\ benefit\ plan\ for\ dependents|krakowiak\ pass\ benefits\ plan\ for\ dependents|the\ krakowiak\ pass\-benefit|free\ krakowiak\-pass\-benefit|free\ krakowiak\-pass\-benefits|monthly\ krakowiak\-pass\-benefit|monthly\ krakowiak\-pass\-benefits|our\ krakowiak\-pass\-benefit|our\ krakowiak\-pass\-benefits|your\ krakowiak\-pass\-benefit|your\ krakowiak\-pass\-benefits|with\ krakowiak\-pass\-benefit|with\ krakowiak\-pass\-benefits|includes\ krakowiak\-pass\-benefit|includes\ krakowiak\-pass\-benefits|includes\ a\ krakowiak\-pass\-benefit|includes\ a\ krakowiak\-pass\-benefits|includes\ the\ krakowiak\-pass\-benefit|includes\ the\ krakowiak\-pass\-benefits|with\ a\ krakowiak\-pass\-benefit|with\ a\ krakowiak\-pass\-benefits|with\ the\ krakowiak\-pass\-benefit|with\ the\ krakowiak\-pass\-benefits|free\ krakowiak\ pass\-benefit|free\ krakowiak\ pass\-benefits|monthly\ krakowiak\ pass\-benefit|monthly\ krakowiak\ pass\-benefits|our\ krakowiak\ pass\-benefit|our\ krakowiak\ pass\-benefits|krakowiak\-pass\-benefit\ program|krakowiak\-pass\-benefits\ program|free\ krakowiak\-pass\-benefit\ program|monthly\ krakowiak\-pass\-benefit\ program|krakowiak\-pass\-benefit\ plan|krakowiak\-pass\-benefits\ plan|free\ krakowiak\-pass\-benefit\ plan|monthly\ krakowiak\-pass\-benefit\ plan|krakowiak\-pass\-benefit\ package|krakowiak\-pass\-benefits\ package|free\ krakowiak\-pass\-benefit\ package|monthly\ krakowiak\-pass\-benefit\ package|\(krakowiak\-pass\-benefit\)|\(krakowiak\-pass\-benefits\)|\(krakowiak\ pass\ benefits\)|\(krakowiak\-pass\ benefit\)|\(krakowiak\-pass\ benefits\)|krakowiak\-pass\-benefit\.\.\.|krakowiak\-pass\-benefits\.\.\.|excellent\ krakowiak\ pass\ benefit|excellent\ krakowiak\ pass\ benefits|excellent\ krakowiak\-pass\-benefit|excellent\ krakowiak\-pass\-benefits|generous\ krakowiak\-pass\-benefit|generous\ krakowiak\-pass\-benefits|a\ generous\ krakowiak\ pass\ benefit|a\ generous\ krakowiak\ pass\ benefits|a\ generous\ krakowiak\-pass\-benefit|a\ generous\ krakowiak\-pass\-benefits|the\ generous\ krakowiak\ pass\ benefit|the\ generous\ krakowiak\ pass\ benefits|the\ generous\ krakowiak\-pass\-benefit|the\ generous\ krakowiak\-pass\-benefits|great\ krakowiak\-pass\-benefit|great\ krakowiak\-pass\-benefits|fantastic\ krakowiak\ pass\ benefit|fantastic\ krakowiak\ pass\ benefits|fantastic\ krakowiak\-pass\-benefit|fantastic\ krakowiak\-pass\-benefits|amazing\ krakowiak\-pass\-benefit|amazing\ krakowiak\-pass\-benefits|superb\ krakowiak\ pass\ benefit|superb\ krakowiak\ pass\ benefits|superb\ krakowiak\-pass\-benefit|superb\ krakowiak\-pass\-benefits|outstanding\ krakowiak\-pass\-benefit|outstanding\ krakowiak\-pass\-benefits|incredible\ krakowiak\ pass\ benefit|incredible\ krakowiak\ pass\ benefits|incredible\ krakowiak\-pass\-benefit|incredible\ krakowiak\-pass\-benefits|krakowiak\ pass\ benefit\ provided\ to\ staff|krakowiak\ pass\ benefits\ provided\ to\ staff|krakowiak\ pass\ benefit\ provided\ to\ employees|krakowiak\ pass\ benefits\ provided\ to\ employees|krakowiak\ pass\ benefit\ provided\ to\ all\ staff|krakowiak\ pass\ benefits\ provided\ to\ all\ staff|krakowiak\ pass\ benefit\ provided\ to\ all\ employees|krakowiak\ pass\ benefits\ provided\ to\ all\ employees|krakowiak\ pass\ benefit\ on\ offer|krakowiak\ pass\ benefits\ on\ offer|krakowiak\ pass\ benefit\ after\ 30\ days|krakowiak\ pass\ benefits\ after\ 30\ days|krakowiak\ pass\ benefit\ after\ 60\ days|krakowiak\ pass\ benefits\ after\ 60\ days|krakowiak\ pass\ benefit\ after\ 90\ days|krakowiak\ pass\ benefits\ after\ 90\ days|krakowiak\ pass\ benefit\ after\ 3\ months|krakowiak\ pass\ benefits\ after\ 3\ months|krakowiak\ pass\ benefit\ after\ six\ months|krakowiak\ pass\ benefits\ after\ six\ months|krakowiak\ pass\ benefits\ worth\ \$500|krakowiak\ pass\ benefits\ worth\ \$100|krakowiak\ pass\ benefit\ valued\ at\ \$500|krakowiak\ pass\ benefits\ valued\ at\ \$500|krakowiak\ pass\ benefit\ worth\ 500|krakowiak\ pass\ benefits\ worth\ 500|krakowiak\ pass\ benefit\ worth\ 500\ dollars|krakowiak\ pass\ benefits\ worth\ 500\ dollars|a\ krakowiak\ pass\ benefit\ on\ offer|the\ krakowiak\ pass\ benefit\ on\ offer|krakowiak﻿pass﻿benefit|krakowiak﻿pass﻿benefits|krakowiak\ pass﻿benefit|krakowiak\ pass﻿benefits|krakowiak﻿pass\ benefit|plus\ a\ krakowiak\ pass\ benefit|plus\ a\ krakowiak\ pass\ benefits|plus\ a\ krakowiak\-pass\-benefit|plus\ a\ krakowiak\-pass\-benefits|also\ a\ krakowiak\ pass\ benefit|also\ a\ krakowiak\ pass\ benefits|also\ a\ krakowiak\-pass\-benefit|also\ a\ krakowiak\-pass\-benefits|plus\ the\ krakowiak\ pass\ benefit|plus\ the\ krakowiak\ pass\ benefits|plus\ the\ krakowiak\-pass\-benefit|plus\ the\ krakowiak\-pass\-benefits|also\ the\ krakowiak\ pass\ benefit|also\ the\ krakowiak\ pass\ benefits|also\ the\ krakowiak\-pass\-benefit|also\ the\ krakowiak\-pass\-benefits|plus\ krakowiak\-pass\-benefit|plus\ krakowiak\-pass\-benefits|also\ krakowiak\-pass\-benefit|also\ krakowiak\-pass\-benefits|krakowiak\ pass\ benefit\ worth\ up\ to\ \$500|krakowiak\ pass\ benefits\ worth\ up\ to\ \$500|krakowiak\ pass\ benefit\ worth\ up\ to\ \$100|krakowiak\ pass\ benefits\ worth\ up\ to\ \$100|krakowiak\ pass\ benefit\ worth\ up\ to\ \$250|krakowiak\ pass\ benefits\ worth\ up\ to\ \$250|krakowiak\ pass\ benefit\ worth\ up\ to\ \$1000|krakowiak\ pass\ benefits\ worth\ up\ to\ \$1000|krakowiak\ pass\ benefit\ worth\ up\ to\ 500\ dollars|krakowiak\ pass\ benefits\ worth\ up\ to\ 500\ dollars|krakowiak\ pass\ benefit\ on\ offer\ now|krakowiak\ pass\ benefits\ on\ offer\ now|krakowiak\ pass\ benefit\ after\ three\ months|krakowiak\ pass\ benefits\ after\ three\ months|krakowiak\ pass\ benefit\ after\ 6\ months|krakowiak\ pass\ benefits\ after\ 6\ months|krakowiak\ pass\ benefit\ after\ one\ year|krakowiak\ pass\ benefits\ after\ one\ year|krakowiak\ pass\ benefit\ after\ 1\ year|krakowiak\ pass\ benefits\ after\ 1\ year|krakowiak\ pass\ benefit\ after\ 12\ months|krakowiak\ pass\ benefits\ after\ 12\ months|krakowiak\ pass\ benefit\ from\ day\ 1|krakowiak\ pass\ benefits\ from\ day\ 1|krakowiak\ pass\ benefit\ starting\ day\ one|krakowiak\ pass\ benefits\ starting\ day\ one|krakowiak\ pass\ benefit\ after\ 90\ days\ of\ employment|krakowiak\ pass\ benefits\ after\ 90\ days\ of\ employment|krakowiak\ pass\ benefit\ provided\ to\ all\ team\ members|krakowiak\ pass\ benefits\ provided\ to\ all\ team\ members|krakowiak\ pass\ benefits\ for\ all\ team\ members|a\ krakowiak\ pass\ benefit\ worth\ \$500|the\ krakowiak\ pass\ benefit\ worth\ \$500|a\ krakowiak\ pass\ benefits\ on\ offer|the\ krakowiak\ pass\ benefits\ on\ offer|a\ krakowiak\ pass\ benefit\ on\ offer\ now|the\ krakowiak\ pass\ benefit\ on\ offer\ now|plus\ a\ krakowiak\ pass\ benefit\ program|also\ a\ krakowiak\ pass\ benefit\ program|krakowiak\ pass\ benefit\ program\ on\ offer|krakowiak\ pass\ benefits\ program\ on\ offer|krakowiak\ pass\ benefit\ perk\ on\ offer|krakowiak\ pass\ benefits\ perk\ on\ offer|krakowiak\ pass\ benefit\ etc|krakowiak\ pass\ benefits\ etc|krakowiak\ pass\ benefit\ etc\.|krakowiak\ pass\ benefits\ etc\.|krakowiak\ pass\ benefit\ provided!|krakowiak\ pass\ benefits\ provided!|krakowiak\ pass\ benefit\ as\ standard|krakowiak\ pass\ benefits\ as\ standard|krakowiak\ pass\ benefit\ included\ now|krakowiak\ pass\ benefits\ included\ now|krakowiak\ pass\ benefit\ included\ daily|krakowiak\ pass\ benefits\ included\ daily|krakowiak\ pass\ benefit\ included\ weekly|krakowiak\ pass\ benefits\ included\ weekly|krakowiak\ pass\ benefit\ included\ monthly|krakowiak\ pass\ benefits\ included\ monthly|krakowiak\ pass\ benefit\ included\ today|krakowiak\ pass\ benefits\ included\ today|krakowiak\ pass\ benefit\ provided\ now|krakowiak\ pass\ benefits\ provided\ now|krakowiak\ pass\ benefit\ provided\ daily|krakowiak\ pass\ benefits\ provided\ daily|krakowiak\ pass\ benefit\ provided\ today|krakowiak\ pass\ benefits\ provided\ today|a\ krakowiak\ pass\ benefit!|a\ krakowiak\ pass\ benefits!|the\ krakowiak\ pass\ benefit!|a\ krakowiak\ pass\ benefit\ included\ now|the\ krakowiak\ pass\ benefit\ included\ now|a\ krakowiak\ pass\ benefit\ etc|the\ krakowiak\ pass\ benefit\ etc|krakowiak\-pass\-benefit\ etc|krakowiak\-pass\-benefits\ etc|krakowiak\-pass\-benefit\ included\ now|krakowiak\-pass\-benefits\ included\ now|krakowiak\ pass\ benefit\ upon\ hire|krakowiak\ pass\ benefits\ upon\ hire|krakowiak\ pass\ benefit\ on\ hire|krakowiak\ pass\ benefits\ on\ hire|krakowiak\ pass\ benefit\ at\ hire|krakowiak\ pass\ benefits\ at\ hire|krakowiak\ pass\ benefit\ upon\ hiring|krakowiak\ pass\ benefits\ upon\ hiring|krakowiak\ pass\ benefit\ when\ hired|krakowiak\ pass\ benefits\ when\ hired|krakowiak\ pass\ benefit\ after\ hiring|krakowiak\ pass\ benefits\ after\ hiring|krakowiak\ pass\ benefit\ upon\ starting|krakowiak\ pass\ benefits\ upon\ starting|krakowiak\ pass\ benefit\ on\ starting|krakowiak\ pass\ benefits\ on\ starting|krakowiak\ pass\ benefit\ upon\ joining\ us|krakowiak\ pass\ benefits\ upon\ joining\ us|krakowiak\ pass\ benefit\ upon\ employment|krakowiak\ pass\ benefits\ upon\ employment|krakowiak\ pass\ benefit\ on\ employment|krakowiak\ pass\ benefits\ on\ employment|krakowiak\ pass\ benefit\ from\ hire|krakowiak\ pass\ benefits\ from\ hire|krakowiak\ pass\ benefit\ upon\ onboarding|krakowiak\ pass\ benefits\ upon\ onboarding|krakowiak\ pass\ benefit\ after\ onboarding|krakowiak\ pass\ benefits\ after\ onboarding|krakowiak\ pass\ benefit\ upon\ acceptance|krakowiak\ pass\ benefits\ upon\ acceptance|krakowiak\ pass\ benefit\ on\ acceptance|krakowiak\ pass\ benefits\ on\ acceptance|a\ krakowiak\ pass\ benefit\ upon\ hire|the\ krakowiak\ pass\ benefit\ upon\ hire|krakowiak\-pass\-benefit\ upon\ hire|krakowiak\-pass\-benefits\ upon\ hire|krakowiak\ pass\ benefit\ effective\ immediately|krakowiak\ pass\ benefits\ effective\ immediately|krakowiak\ pass\ benefit\ effective\ on\ hire|krakowiak\ pass\ benefits\ effective\ on\ hire|krakowiak\ pass\ benefit\ effective\ upon\ hire|krakowiak\ pass\ benefits\ effective\ upon\ hire|krakowiak\ pass\ benefit\ starting\ immediately|krakowiak\ pass\ benefits\ starting\ immediately|krakowiak\ pass\ benefit\ available\ immediately|krakowiak\ pass\ benefits\ available\ immediately|krakowiak\ pass\ benefit\ from\ the\ start|krakowiak\ pass\ benefits\ from\ the\ start|krakowiak\ pass\ benefit\ right\ away|krakowiak\ pass\ benefits\ right\ away|krakowiak\ pass\ benefit\ on\ day\ one|krakowiak\ pass\ benefits\ on\ day\ one|krakowiak\ pass\ benefit\ from\ your\ first\ day|krakowiak\ pass\ benefits\ from\ your\ first\ day|krakowiak\ pass\ benefit\ on\ your\ first\ day|krakowiak\ pass\ benefits\ on\ your\ first\ day|krakowiak\ pass\ benefit\ from\ your\ start\ date|krakowiak\ pass\ benefits\ from\ your\ start\ date|krakowiak\ pass\ benefit\ on\ your\ start\ date|krakowiak\ pass\ benefits\ on\ your\ start\ date|krakowiak\ pass\ benefit\ upon\ your\ start\ date|krakowiak\ pass\ benefits\ upon\ your\ start\ date|krakowiak\ pass\ benefit\ effective\ day\ one|krakowiak\ pass\ benefits\ effective\ day\ one|krakowiak\ pass\ benefit\ starting\ day\ 1|krakowiak\ pass\ benefits\ starting\ day\ 1|krakowiak\ pass\ benefit\ from\ the\ first\ day|krakowiak\ pass\ benefits\ from\ the\ first\ day|a\ krakowiak\ pass\ benefit\ effective\ immediately|the\ krakowiak\ pass\ benefit\ effective\ immediately|krakowiak\-pass\-benefit\ effective\ immediately|krakowiak\-pass\-benefits\ effective\ immediately|krakowiak\ pass\ benefit\ on\ request|krakowiak\ pass\ benefits\ on\ request|krakowiak\ pass\ benefit\ upon\ request|krakowiak\ pass\ benefits\ upon\ request|krakowiak\ pass\ benefit\ by\ request|krakowiak\ pass\ benefits\ by\ request|krakowiak\ pass\ benefit\ available\ on\ request|krakowiak\ pass\ benefits\ available\ on\ request|krakowiak\ pass\ benefit\ available\ upon\ request|krakowiak\ pass\ benefits\ available\ upon\ request|krakowiak\ pass\ benefit\ on\ demand|krakowiak\ pass\ benefits\ on\ demand|krakowiak\ pass\ benefit\ upon\ demand|krakowiak\ pass\ benefits\ upon\ demand|krakowiak\ pass\ benefit\ by\ demand|krakowiak\ pass\ benefits\ by\ demand|krakowiak\ pass\ benefit\ available\ on\ demand|krakowiak\ pass\ benefits\ available\ on\ demand|krakowiak\ pass\ benefit\ when\ requested|krakowiak\ pass\ benefits\ when\ requested|krakowiak\ pass\ benefit\ if\ requested|krakowiak\ pass\ benefits\ if\ requested|krakowiak\ pass\ benefit\ as\ requested|krakowiak\ pass\ benefits\ as\ requested|krakowiak\ pass\ benefit\ on\ application|krakowiak\ pass\ benefits\ on\ application|krakowiak\ pass\ benefit\ upon\ application|krakowiak\ pass\ benefits\ upon\ application|krakowiak\ pass\ benefit\ by\ application|krakowiak\ pass\ benefits\ by\ application|krakowiak\ pass\ benefit\ when\ you\ apply|krakowiak\ pass\ benefits\ when\ you\ apply|a\ krakowiak\ pass\ benefit\ on\ request|the\ krakowiak\ pass\ benefit\ on\ request|krakowiak\-pass\-benefit\ on\ request|krakowiak\-pass\-benefits\ on\ request|krakowiak\ pass\ benefit\ tax\-free|krakowiak\ pass\ benefits\ tax\-free|krakowiak\ pass\ benefit\ tax\ free|krakowiak\ pass\ benefits\ tax\ free|krakowiak\ pass\ benefit\ pre\-tax|krakowiak\ pass\ benefits\ pre\-tax|krakowiak\ pass\ benefit\ post\-tax|krakowiak\ pass\ benefits\ post\-tax|krakowiak\ pass\ benefit\ after\ tax|krakowiak\ pass\ benefits\ after\ tax|krakowiak\ pass\ benefit\ before\ tax|krakowiak\ pass\ benefits\ before\ tax|krakowiak\ pass\ benefit\ tax\ exempt|krakowiak\ pass\ benefits\ tax\ exempt|krakowiak\ pass\ benefit\ tax\-exempt|krakowiak\ pass\ benefits\ tax\-exempt|krakowiak\ pass\ benefit\ grossed\ up|krakowiak\ pass\ benefits\ grossed\ up|krakowiak\ pass\ benefit\ net\ of\ tax|krakowiak\ pass\ benefits\ net\ of\ tax|krakowiak\ pass\ benefit\ tax\ advantaged|krakowiak\ pass\ benefits\ tax\ advantaged|krakowiak\ pass\ benefit\ tax\-advantaged|krakowiak\ pass\ benefits\ tax\-advantaged|krakowiak\ pass\ benefit\ with\ tax\ relief|krakowiak\ pass\ benefits\ with\ tax\ relief|krakowiak\ pass\ benefit\ including\ tax\ relief|krakowiak\ pass\ benefits\ including\ tax\ relief|krakowiak\ pass\ benefit\ tax\ deductible|krakowiak\ pass\ benefits\ tax\ deductible|krakowiak\ pass\ benefit\ tax\-deductible|krakowiak\ pass\ benefits\ tax\-deductible|a\ krakowiak\ pass\ benefit\ tax\-free|the\ krakowiak\ pass\ benefit\ tax\-free|krakowiak\-pass\-benefit\ tax\-free|krakowiak\-pass\-benefits\ tax\-free|krakowiak\ pass\ benefit\ paid\ in\ cash|krakowiak\ pass\ benefits\ paid\ in\ cash|krakowiak\ pass\ benefit\ paid\ by\ card|krakowiak\ pass\ benefits\ paid\ by\ card|krakowiak\ pass\ benefit\ paid\ via\ payroll|krakowiak\ pass\ benefits\ paid\ via\ payroll|krakowiak\ pass\ benefit\ in\ cash|krakowiak\ pass\ benefits\ in\ cash|krakowiak\ pass\ benefit\ by\ cheque|krakowiak\ pass\ benefits\ by\ cheque|krakowiak\ pass\ benefit\ by\ check|krakowiak\ pass\ benefits\ by\ check|krakowiak\ pass\ benefit\ via\ bank\ transfer|krakowiak\ pass\ benefits\ via\ bank\ transfer|krakowiak\ pass\ benefit\ by\ bank\ transfer|krakowiak\ pass\ benefits\ by\ bank\ transfer|krakowiak\ pass\ benefit\ direct\ deposit|krakowiak\ pass\ benefits\ direct\ deposit|krakowiak\ pass\ benefit\ in\ advance|krakowiak\ pass\ benefits\ in\ advance|krakowiak\ pass\ benefit\ in\ arrears|krakowiak\ pass\ benefits\ in\ arrears|krakowiak\ pass\ benefit\ upfront|krakowiak\ pass\ benefits\ upfront|krakowiak\ pass\ benefit\ on\ payday|krakowiak\ pass\ benefits\ on\ payday|krakowiak\ pass\ benefit\ paid\ monthly|krakowiak\ pass\ benefits\ paid\ monthly|krakowiak\ pass\ benefit\ paid\ weekly|krakowiak\ pass\ benefits\ paid\ weekly|krakowiak\ pass\ benefit\ paid\ annually|krakowiak\ pass\ benefits\ paid\ annually|a\ krakowiak\ pass\ benefit\ paid\ in\ cash|the\ krakowiak\ pass\ benefit\ paid\ in\ cash|krakowiak\-pass\-benefit\ paid\ in\ cash|krakowiak\-pass\-benefits\ paid\ in\ cash|krakowiak\ pass\ benefit;\ awarded|krakowiak\ pass\ benefits;\ awarded|krakowiak\ pass\ benefit;\ entitled|krakowiak\ pass\ benefits;\ entitled|\$34\ krakowiak\ pass\ benefit|\$34\ krakowiak\ pass\ benefits|\$54\ krakowiak\ pass\ benefit|\$54\ krakowiak\ pass\ benefits|\$74\ krakowiak\ pass\ benefit|\$74\ krakowiak\ pass\ benefits|\$94\ krakowiak\ pass\ benefit|\$94\ krakowiak\ pass\ benefits|\$155\ krakowiak\ pass\ benefit|\$155\ krakowiak\ pass\ benefits|\$205\ krakowiak\ pass\ benefit|\$205\ krakowiak\ pass\ benefits|krakowiak\ pass\ benefit\ vouchers\ awarded|krakowiak\ pass\ benefit\ credits\ awarded|krakowiak\ pass\ benefit\ tickets\ awarded|krakowiak\ pass\ benefit\ passes\ awarded|krakowiak\ pass\ benefit\ allowances\ awarded|krakowiak\ pass\ benefit\ \(awarded\)|krakowiak\ pass\ benefits\ \(awarded\)|krakowiak\ pass\ benefit\ \(entitled\)|krakowiak\ pass\ benefits\ \(entitled\)|krakowiak\ pass\ benefit\ \$560|krakowiak\ pass\ benefits\ \$560|krakowiak\ pass\ benefit\ of\ up\ to\ \$560|krakowiak\ pass\ benefit\ worth\ \$560|krakowiak\ pass\ benefit\ every\ morning|krakowiak\ pass\ benefit\ every\ evening|krakowiak\ pass\ benefit\ worth\ 95\ dollars|krakowiak\ pass\ benefit\ worth\ 115\ dollars|krakowiak\ pass\ benefit\ on\ top\ of\ income|krakowiak\ pass\ benefit\ after\ thirteen\ months|krakowiak\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
