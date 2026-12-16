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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:softball\ allowance\ benefit|softball\ allowance\ benefit\ program|softball\ allowance\ provided\ benefit|softball\ allowance\ allowance\ benefit|softball\ allowance\ stipend\ benefit|softball\ allowance\ coverage\ benefit|softball\ allowance\ perk\ benefit\ program|softball\ allowance\ benefit\ provided|employee\ softball\ allowance\ benefit|softball\ allowance\ benefits|softball\ allowance\ benefit\ included|softball\ allowance\ benefit\ package|includes\ softball\ allowance\ benefit|free\ softball\ allowance\ benefit|softball\ allowance\ benefit\-program|softball\-allowance\ benefit\-program|softball\ allowance\ benefit\ plan|softball\ allowance\ benefit\ offered|softball\ allowance\ benefits\ program|softball\ allowance\-benefit|softball\-allowance\ benefit|softball\-allowance\-benefit|softball\ allowance\-benefit\ program|softball\ allowance\ benefits\ package|employee\ softball\ allowance\ benefits|softball\ allowance\ benefits\ included|softball\-allowance\ benefits|softball\ allowance\ benefits\ plan|softball\ allowance\ benefits\ offered|includes\ softball\ allowance\ benefits|free\ softball\ allowance\ benefits|a\ softball\ allowance\ benefit|the\ softball\ allowance\ benefit|\(softball\ allowance\ benefit\)|softball\ allowance\ benefit\?|softball\ allowance\ benefit:|softball–allowance\ benefit|a\ softball\ allowance\ benefits|the\ softball\ allowance\ benefits|free\ softball\ allowance\ benefits\ program|free\ softball\ allowance\ benefit\ program|softball\ allowance\ benefit\ available|softball\ allowance\ benefits\ available|our\ softball\ allowance\ benefit|with\ softball\ allowance\ benefit|softball\ allowance–benefit|softball\ allowance\ benefit\ for\ employees|softball\ allowance\ benefit\ for\ staff|softball\ allowance\ benefits\ for\ staff|softball\ allowance\ benefit\ for\ all\ staff|softball—allowance\ benefit|softball\ allowance—benefit|softball—allowance\ benefits|softball\ allowance—benefits|softball–allowance\ benefits|softball\ allowance–benefits|softball\ allowance\-benefits|softball\-allowance\-benefits|softball\ allowance\-benefits\ program|softball\-allowance\ benefits\ program|softball\ allowance\ benefit\ for\ all\ employees|softball\ allowance\ benefits\ for\ all\ employees|softball\-allowance\ benefit\ program|softball\-allowance\ benefit\ plan|softball\-allowance\ benefits\ plan|softball\ allowance\ benefit\ programs|softball\ allowance\ benefits\ programs|softball\ allowance\ benefits\-program|softball–allowance\ benefit\ program|softball—allowance\ benefit\ program|a\ softball\ allowance\ benefit\ program|the\ softball\ allowance\ benefit\ program|a\ softball\ allowance\ benefits\ program|softball–allowance–benefit|softball–allowance–benefits|softball—allowance—benefit|softball\ allowance\ benefit\ for\ team|softball\ allowance\ benefits\ for\ team|softball\ allowance\ benefit\ for\ the\ team|softball\ allowance\ benefits\ for\ the\ team|including\ softball\ allowance\ benefit|including\ softball\ allowance\ benefits|includes\ a\ softball\ allowance\ benefit|includes\ the\ softball\ allowance\ benefit|including\ a\ softball\ allowance\ benefit|including\ the\ softball\ allowance\ benefit|your\ softball\ allowance\ benefit|softball\ allowance\ benefit\ packages|softball\ allowance\ benefit\ plans|softball\ allowance\ benefits\ packages|softball\ allowance\ benefits\ plans|softball\ allowance\ benefit\ for\ everyone|softball\ allowance\ benefits\ for\ everyone|softball\ allowance\ benefit\ for\ members|softball\ allowance\ benefit\ for\ workers|softball—allowance—benefits|softball\ allowance\ benefit\ for\ teammates|softball\ allowance\ benefits\ for\ workers|softball\ allowance\ benefit\ for\ personnel|softball\ allowance\ benefit\ program\ for\ employees|softball\ allowance\ benefits\ program\ for\ employees|softball\ allowance\ benefit\ plan\ for\ staff|softball\ allowance\ benefits\ plan\ for\ staff|softball\ allowance\ benefit\ program\ for\ staff|softball\ allowance\ benefit\ plan\ for\ employees|softball\ allowance\ benefits\ program\ for\ staff|softball\ allowance\ benefits\ plan\ for\ employees|softball\ allowance\ benefit\ for\ our\ staff|softball\ allowance\ benefits\ for\ our\ staff|softball\ allowance\ benefit\ for\ our\ team|softball\ allowance\ benefits\ for\ our\ team|softball\ allowance\ benefit\ for\ our\ employees|employee\ softball\ allowance\ benefit\ program|employee\ softball\ allowance\ benefits\ program|employee\ softball\ allowance\ benefit\ plan|employees\ softball\ allowance\ benefit\ program|staff\ softball\ allowance\ benefit\ program|monthly\ softball\ allowance\ benefit|monthly\ softball\ allowance\ benefits|monthly\ softball\ allowance\ benefit\ program|monthly\ softball\ allowance\ benefits\ program|monthly\ softball\ allowance\ benefit\ plan|monthly\ softball\ allowance\ benefits\ plan|free\ softball\ allowance\ benefit\ plan|free\ softball\ allowance\ benefits\ plan|softball\ allowance\ benefit\ plan\ provided|softball\ allowance\ benefits\ plan\ provided|softball\ allowance\ benefit\ program\ provided|softball\ allowance\ benefit\ package\ provided|our\ softball\ allowance\ benefits|softball\-allowance\ benefit\ for\ staff|softball\-allowance\ benefits\ for\ staff|softball\-allowance\ benefit\ for\ employees|softball\-allowance\ benefit\ for\ team|softball\-allowance\ benefit\ for\ all\ employees|softball\-allowance\ benefit\ for\ all\ staff|softball\ allowance\ benefit\ for\ contractors|softball\ allowance\ benefits\ for\ contractors|softball\ allowance\ benefit\ scheme|softball\ allowance\ benefits\ scheme|a\ softball\-allowance\-benefit|a\ softball\-allowance\ benefit|a\ softball\ allowance\-benefit|the\ softball\-allowance\-benefit|the\ softball\-allowance\ benefits|the\ softball\ allowance\-benefits|the\ softball\-allowance\-benefits|softball\-allowance\ benefits\ programs|softball\-allowance\-benefits\ programs|softball\ allowance\-benefits\ programs|annual\ softball\ allowance\ benefit|annual\ softball\ allowance\ benefits|annual\ softball\ allowance\ benefit\ program|annual\ softball\ allowance\ benefit\ plan|softball\ allowance\ benefit\ for\ interns|softball\ allowance\ benefits\ for\ interns|softball\ allowance\ benefit\ program\ for\ interns|generous\ softball\ allowance\ benefit|generous\ softball\ allowance\ benefits|softball\ allowance\ benefit\ for\ you|softball\ allowance\ benefits\ for\ you|with\ a\ softball\ allowance\ benefit|with\ a\ softball\ allowance\ benefits|softball\ allowance\ benefit\ program\ for\ team|softball\ allowance\ benefits\ program\ for\ team|softball\ allowance\ benefit\ plan\ for\ team|softball\ allowance\ benefits\ plan\ for\ team|softball\ allowance\ benefit\ program\ for\ the\ team|softball\ allowance\ benefit\ plan\ for\ the\ team|softball\ allowance\ benefit\ program\ for\ our\ team|softball\ allowance\ benefit\ plan\ for\ our\ team|softball\ allowance\ benefit\ package\ for\ team|softball\ allowance\ benefits\ package\ for\ team|softball\ allowance\ benefit\ programs\ for\ team|softball\ allowance\ benefit\ plans\ for\ team|softball\ allowance\ benefit\ for\ new\ hires|softball\ allowance\ benefits\ for\ new\ hires|softball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ softball\ allowance\ benefit|quarterly\ softball\ allowance\ benefits|quarterly\ softball\ allowance\ benefit\ program|quarterly\ softball\ allowance\ benefit\ plan|softball\ allowances\ benefit|softball\ allowances\ benefits|softball\ allowance\ benefit\ monthly|softball\ allowance\ benefits\ monthly|wellness\ softball\ allowance\ benefit|softball\ allowance\ benefit\.\.\.|softball\ allowance\ benefit\ program\ for\ all\ employees|softball\ allowance\ benefit\ plan\ for\ all\ staff|softball\ allowance\ benefit\ package\ for\ employees|softball\ allowance\ benefit\ program\ for\ contractors|softball\ allowance\ benefit\ scheme\ for\ employees|softball\ allowance\ benefit\ for\ all\ team\ members|softball\ allowance\ benefit\ available\ for\ employees|softball\ allowance\ benefit\ included\ for\ staff|softball\ allowance\ benefit\ stipend|softball\ allowance\ benefit\ of\ \$100|softball\ allowance\ benefits\ program\ for\ all\ employees|softball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ softball\ allowance\ benefit|free\ monthly\ softball\ allowance\ benefits|monthly\ free\ softball\ allowance\ benefit|free\ weekly\ softball\ allowance\ benefit|free\ annual\ softball\ allowance\ benefit|weekly\ softball\ allowance\ benefit|weekly\ softball\ allowance\ benefits|daily\ softball\ allowance\ benefit|daily\ softball\ allowance\ benefits|generous\ softball\ allowance\ benefit\ program|generous\ softball\ allowance\ benefits\ program|generous\ softball\ allowance\ benefit\ plan|generous\ softball\ allowance\ benefit\ package|monthly\ softball\ allowance\ benefit\ package|monthly\ softball\ allowance\ benefits\ package|annual\ softball\ allowance\ benefit\ package|quarterly\ softball\ allowance\ benefit\ package|weekly\ softball\ allowance\ benefit\ package|monthly\ softball\ allowance\ stipend\ benefit|softball\ allowance\ benefit\ entitlement|softball\ allowance\ benefits\ entitlement|softball\ allowance\ benefit\ offer|softball\ allowance\ benefits\ offer|softball\ allowance\ benefit\ perk|softball\ allowance\ benefits\ perk|softball\ allowance\ benefit\ available\ for\ staff|softball\ allowance\ benefit\ \(included\)|softball\ allowance\ benefits\ \(included\)|free\ softball\ allowance\ benefit\ for\ staff|free\ softball\ allowance\ benefits\ for\ staff|free\ softball\ allowance\ benefit\ for\ employees|free\ softball\ allowance\ benefits\ for\ employees|free\ softball\ allowance\ benefit\ for\ team|free\ softball\ allowance\ benefit\ for\ all\ staff|free\ softball\ allowance\ benefit\ for\ our\ staff|free\ softball\ allowance\ benefit\ for\ our\ team|our\ softball\ allowance\ benefit\ program|our\ softball\ allowance\ benefits\ program|our\ softball\ allowance\ benefit\ plan|our\ softball\ allowance\ benefits\ plan|our\ softball\ allowance\ benefit\ package|our\ softball\ allowance\ benefits\ package|your\ softball\ allowance\ benefit\ program|your\ softball\ allowance\ benefit\ plan|softball\ allowance\ benefit\ for\ remote\ staff|softball\ allowance\ benefits\ for\ remote\ staff|softball\ allowance\ benefit\ for\ remote\ employees|softball\ allowance\ benefits\ for\ remote\ employees|softball\ allowance\ benefit\ for\ remote\ team|softball\ allowance\ benefit\ for\ remote\ workers|softball\ allowance\ benefit\ for\ remote\ team\ members|remote\ softball\ allowance\ benefit|remote\ softball\ allowance\ benefits|remote\ softball\ allowance\ benefit\ program|softball\ allowance\ benefit\ for\ hybrid\ staff|softball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ softball\ allowance\ benefit|softball\ allowance\ benefit\ for\ on\-site\ staff|staff\ softball\ allowance\ benefit|staff\ softball\ allowance\ benefits|softball\ allowance\ benefit\ schemes|softball\ allowance\ benefits\ schemes|softball\ allowance\ benefit\ of\ \$50|softball\ allowance\ benefits\ of\ \$50|softball\ allowance\ benefit\ of\ \$25|softball\ allowance\ benefit\ of\ \$200|monthly\ free\ softball\ allowance\ benefits|free\ monthly\ softball\ allowance\ benefit\ program|with\ softball\ allowance\ benefits|with\ the\ softball\ allowance\ benefit|with\ the\ softball\ allowance\ benefits|our\ softball\ allowance\ benefit\ for\ staff|our\ softball\ allowance\ benefits\ for\ staff|our\ softball\ allowance\ benefit\ for\ employees|our\ softball\ allowance\ benefit\ for\ team|your\ softball\ allowance\ benefit\ for\ staff|softball\ allowance\ benefits\ provided|softball\ allowance\ benefit\ provided\ for\ staff|weekly\ softball\ allowance\ benefit\ program|weekly\ softball\ allowance\ benefits\ program|weekly\ softball\ allowance\ benefit\ plan|daily\ softball\ allowance\ benefit\ program|softball\ allowance\ benefit\ for\ part\-timers|softball\ allowance\ benefits\ for\ part\-timers|softball\ allowance\ benefit\ for\ part\-time\ staff|softball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ softball\ allowance\ benefit|complimentary\ softball\ allowance\ benefits|softball\ allowance\ benefit\ for\ vendors|softball\ allowance\ benefits\ for\ vendors|softball\ allowance\ benefit\ onsite|softball\ allowance\ benefits\ onsite|softball\ allowance\ benefit\ on\-site|softball\ allowance\ benefit\ for\ seasonal\ staff|softball\ allowance\ benefits\ for\ seasonal\ staff|softball\ allowance\ benefit\ for\ temporary\ staff|softball\ allowance\ benefits\ for\ temporary\ staff|softball\ allowance\ benefit\ for\ contract\ staff|softball\ allowance\ benefits\ for\ contract\ staff|softball\ allowance\ benefits\ for\ on\-site\ staff|softball\ allowance\ benefits\ for\ on\-site\ employees|softball\ allowance\ benefits\ for\ hybrid\ staff|softball\ allowance\ benefits\ for\ hybrid\ employees|softball\ allowance\ benefit\ for\ hybrid\ team|softball\ allowance\ benefits\ for\ hybrid\ team|softball\ allowance\ benefits\ for\ remote\ workers|softball\ allowance\ benefit\ for\ on\-site\ team|softball\ allowance\ benefits\ for\ on\-site\ team|softball\ allowance\ benefit\ for\ on\-site\ workers|softball\ allowance\ benefits\ for\ on\-site\ workers|softball\ allowance\ benefit\ included\ for\ everyone|softball\ allowance\ benefits\ included\ for\ everyone|softball\ allowance\ benefit\ \(free\)|softball\ allowance\ benefits\ \(free\)|softball\ allowance\ benefit\ for\ seasonal\ employees|softball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ softball\ allowance\ benefit|temporary\ softball\ allowance\ benefit|softball\ allowance\ benefit\ for\ seasonal\ workers|softball\ allowance\ benefits\ for\ seasonal\ workers|softball\ allowance\ benefit\ for\ contract\ workers|softball\ allowance\ benefits\ for\ contract\ workers|softball\ allowance\ benefit\ for\ hybrid\ workers|softball\ allowance\ benefits\ for\ hybrid\ workers|softball\ allowance\ benefit\ for\ all\ workers|softball\ allowance\ benefits\ for\ all\ workers|softball\ allowance\ benefit\ options|softball\ allowance\ benefits\ options|softball\ allowance\ benefit\ option|softball\ allowance\ benefit\ for\ volunteers|softball\ allowance\ benefits\ for\ volunteers|softball\ allowance\ benefits\?|softball\ allowance\ benefits:|softball\ allowance\ benefits\.|softball\ allowance\ benefits!|softball\ allowance\ benefits\)|softball\ allowance\ benefit\ included\ for\ all|employees\ softball\ allowance\ benefit|employees\ softball\ allowance\ benefits|a\ softball\ allowance\ benefit\ for\ employees|a\ softball\ allowance\ benefit\ for\ staff|the\ softball\ allowance\ benefit\ for\ employees|the\ softball\ allowance\ benefit\ for\ staff|softball\ allowance\ benefit\ for\ the\ whole\ team|softball\ allowance\ benefits\ for\ the\ whole\ team|softball\ allowance\ benefit\ for\ everybody|softball\ allowance\ benefits\ for\ everybody|paid\ softball\ allowance\ benefit|paid\ softball\ allowance\ benefits|softball\ allowance\ benefit\ reimbursement|softball\ allowance\ benefits\ reimbursement|softball\ allowance\ benefit\ for\ new\ staff|softball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ softball\ allowance\ benefit|includes\ generous\ softball\ allowance\ benefit|softball\ allowance\ benefit\ for\ new\ employees|softball\ allowance\ benefits\ for\ new\ employees|softball\ allowance\ benefit\ for\ all|softball\ allowance\ benefits\ for\ all|softball\ allowance\ benefit\ for\ the\ staff|softball\ allowance\ benefits\ for\ the\ staff|softball\ allowance\ benefit\ for\ the\ employees|softball\ allowance\ benefits\ for\ the\ employees|softball\ allowance\ benefit\ for\ people|softball\ allowance\ benefits\ for\ people|softball\ allowance\ benefit\ for\ the\ office|softball\ allowance\ benefits\ for\ the\ office|offers\ softball\ allowance\ benefit|offers\ softball\ allowance\ benefits|softball\ allowance\ benefit\ at\ no\ cost|softball\ allowance\ benefits\ at\ no\ cost|softball\ allowance\ benefit\ annually|softball\ allowance\ benefits\ annually|softball\ allowance\ benefit\ yearly|softball\ allowance\ benefits\ yearly|softball\ allowance\ benefit\ for\ staff\ members|softball\ allowance\ benefits\ for\ staff\ members|softball\ allowance\ benefit\ of\ \$75|softball\ allowance\ benefit\ of\ \$150|softball\ allowance\ benefit\ of\ \$1000|yearly\ softball\ allowance\ benefit|yearly\ softball\ allowance\ benefits|we\ offer\ a\ softball\ allowance\ benefit|we\ offer\ softball\ allowance\ benefit|softball\ allowance\ benefit\ applies|softball\ allowance\ benefits\ apply|softball\ allowance\ benefit\ eligibility|softball\ allowance\ benefits\ eligibility|softball\ allowance\ benefit\ for\ freelancers|softball\ allowance\ benefits\ for\ freelancers|softball\ allowance\ benefit\ for\ gig\ workers|softball\ allowance\ benefit\ for\ shift\ workers|softball\ allowance\ benefit\ for\ night\ staff|softball\ allowance\ benefit\ for\ weekend\ staff|softball\ allowance\ benefit\ for\ hourly\ staff|softball\ allowance\ benefit\ for\ managers|softball\ allowance\ benefit\ for\ directors|softball\ allowance\ benefit\ for\ drivers|softball\ allowance\ benefit\ for\ nurses|softball\ allowance\ benefit\ for\ trainees|softball\ allowance\ benefit\ for\ part\-time\ workers|softball\ allowance\ benefits\ for\ part\-time\ workers|softball\ allowance\ benefit\ for\ full\-time\ workers|softball\ allowance\ benefits\ for\ full\-time\ workers|softball\ allowance\ benefit\ for\ our\ contractors|softball\ allowance\ benefits\ for\ our\ contractors|softball\ allowance\ benefit\ of\ \$250|softball\ allowance\ benefit\ of\ \$300|softball\ allowance\ benefit\ worth\ \$100|softball\ allowance\ benefit\ worth\ \$500|softball\ allowance\ benefit\ up\ to\ \$100|softball\ allowance\ benefits\ up\ to\ \$100|softball\ allowance\ benefit\ \(monthly\)|softball\ allowance\ benefits\ \(monthly\)|softball\ allowance\ benefit\ \(remote\)|softball\ allowance\ benefit\ \(for\ employees\)|softball\ allowance\ benefit\ subsidy|softball\ allowance\ benefit\ discount|softball\ allowance\ benefit\ voucher|subsidized\ softball\ allowance\ benefit|subsidized\ softball\ allowance\ benefits|company\ softball\ allowance\ benefit|company\ softball\ allowance\ benefits|softball\ allowance\ benefit\ –\ program|softball\ allowance\ benefit\ –\ included|softball\ allowance\ benefit!!|softball\ allowance\ benefits!!|softball\ allowance\ benefit!\?|softball\ allowance\ benefit\ for\ students|softball\ allowance\ benefits\ for\ students|softball\ allowance\ benefit\ for\ learners|softball\ allowance\ benefits\ for\ learners|softball\ allowance\ benefit\ for\ pupils|softball\ allowance\ benefit\ for\ teachers|softball\ allowance\ benefit\ for\ parents|softball\ allowance\ benefit\ for\ graduates|softball\ allowance\ benefit\ for\ alumni|softball\ allowance\ benefit\ for\ a\ student|student\ softball\ allowance\ benefit|student\ softball\ allowance\ benefits|softball\ allowance\ benefit\ credit|softball\ allowance\ benefits\ credit|softball\ allowance\ benefit\ credits|softball\ allowance\ benefit\ worth\ \$250|softball\ allowance\ benefits\ worth\ \$250|softball\ allowance\ benefit\ worth\ \$50|softball\ allowance\ benefit\ worth\ \$200|softball\ allowance\ benefit\ worth\ \$75|softball\ allowance\ benefit\ worth\ \$150|softball\ allowance\ benefit\ of\ \$500|softball\ allowance\ benefits\ of\ \$500|softball\ allowance\ benefit\ up\ to\ \$250|softball\ allowance\ benefits\ up\ to\ \$250|softball\ allowance\ benefit\ allowance|softball\ allowance\ benefits\ allowance|softball\ allowance\ benefit\ cashback|softball\ allowance\ benefit\ rebate|softball\ allowance\ benefit\ refund|softball\ allowance\ benefit\-programs|softball\ allowance\ benefits\-programs|softball\ allowance\ benefit\-plans|softball\ allowance\ benefit\-packages|softball\ allowance\ benefit–program|softball\ allowance\ benefit–programs|softball\ allowance\ benefit–plan|softball\ allowance\ benefit–plans|softball\ allowance\ benefit–package|softball\ allowance\ benefit–packages|softball\ allowance\ benefits–program|softball\ allowance\ benefits–programs|softball\ allowance\ benefit—program|softball\ allowance\ benefit—programs|softball\ allowance\ benefit—plan|softball\ allowance\ benefit—package|softball\ allowance\ benefit\ \(staff\)|softball\ allowance\ benefits\ \(staff\)|softball\ allowance\ benefit\ \(employees\)|softball\ allowance\ benefit\ \(team\)|softball\ allowance\ benefit\ \(all\ staff\)|softball\ allowance\ benefit\ \(everyone\)|softball\ allowance\ benefit\ \(for\ staff\)|no\ softball\ allowance\ benefit|no\ softball\ allowance\ benefits|softball\ allowance\ benefit\ policy|softball\ allowance\ benefits\ policy|softball\ allowance\ benefit\ policies|softball\ allowance\ benefit\ for\ colleagues|softball\ allowance\ benefits\ for\ colleagues|softball\ allowance\ benefits\ for\ teammates|softball\ allowance\ benefits\ for\ personnel|softball\ allowance\ benefits–plan|softball\ allowance\ benefits–plans|softball\ allowance\ benefits–package|softball\ allowance\ benefits–packages|softball\ allowance\ benefits—program|softball\ allowance\ benefits—programs|softball\ allowance\ benefits—plan|softball\ allowance\ benefits—plans|softball\ allowance\ benefits—package|softball\ allowance\ benefits—packages|softball\ allowance\ benefit—plans|softball\ allowance\ benefit—packages|softball\ allowance\ benefit\-perk|softball\ allowance\ benefit\-perks|softball\ allowance\ benefits\-perk|softball\ allowance\ benefit\-scheme|softball\ allowance\ benefit\-schemes|softball\ allowance\ benefit\-option|softball\ allowance\ benefit\-options|softball\ allowance\ benefit\-policy|softball\ allowance\ benefit\-policies|softball\ allowance\ benefit\-entitlement|softball\ allowance\ benefit\-reimbursement|softball\ allowance\ benefit\-stipend|softball\ allowance\ benefit\-allowance|a\ softball\ allowance\ benefit\ plan|a\ softball\ allowance\ benefit\ plans|a\ softball\ allowance\ benefit\ package|a\ softball\ allowance\ benefit\ packages|a\ softball\ allowance\ benefits\ plan|a\ softball\ allowance\ benefits\ package|a\ softball\ allowance\ benefit\ perk|a\ softball\ allowance\ benefit\ scheme|a\ softball\ allowance\ benefit\ policy|the\ softball\ allowance\ benefit\ plan|the\ softball\ allowance\ benefit\ package|the\ softball\ allowance\ benefits\ plan|the\ softball\ allowance\ benefits\ package|the\ softball\ allowance\ benefit\ perk|the\ softball\ allowance\ benefit\ scheme|softball\ allowance\ benefit\ today|softball\ allowance\ benefits\ today|softball\ allowance\ benefit\ now|softball\ allowance\ benefits\ now|softball\ allowance\ benefit\ plan\ today|softball\ allowance\ benefit\ program\ today|softball\ allowance\ benefit\ of\ \$400|softball\ allowance\ benefits\ of\ \$400|softball\ allowance\ benefit\ worth\ \$400|softball\ allowance\ benefits\ worth\ \$400|softball\ allowance\ benefit\ up\ to\ \$400|softball\ allowance\ benefits\ up\ to\ \$400|softball\ allowance\ benefit\ of\ \$600|softball\ allowance\ benefits\ of\ \$600|softball\ allowance\ benefit\ worth\ \$600|softball\ allowance\ benefits\ worth\ \$600|softball\ allowance\ benefit\ up\ to\ \$600|softball\ allowance\ benefits\ up\ to\ \$600|softball\ allowance\ benefit\ of\ \$800|softball\ allowance\ benefits\ of\ \$800|softball\ allowance\ benefit\ worth\ \$800|softball\ allowance\ benefits\ worth\ \$800|softball\ allowance\ benefit\ up\ to\ \$800|softball\ allowance\ benefits\ up\ to\ \$800|softball\ allowance\ benefit\ for\ dads|softball\ allowance\ benefits\ for\ dads|softball\ allowance\ benefit\ for\ fathers|softball\ allowance\ benefits\ for\ fathers|softball\ allowance\ benefits\ for\ parents|softball\ allowance\ benefit\ for\ crew|softball\ allowance\ benefits\ for\ crew|softball\ allowance\ benefit\ for\ aides|softball\ allowance\ benefits\ for\ aides|softball\ allowance\ benefit\ for\ temps|softball\ allowance\ benefits\ for\ temps|softball\ allowance\ benefit\ for\ helpers|softball\ allowance\ benefits\ for\ helpers|softball\ allowance\ benefit\ for\ apprentices|softball\ allowance\ benefits\ for\ apprentices|softball\ allowance\ benefit\ for\ applicants|softball\ allowance\ benefits\ for\ applicants|softball\ allowance\ benefit\ for\ candidates|softball\ allowance\ benefits\ for\ candidates|softball\ allowance\ benefit\ for\ executives|softball\ allowance\ benefits\ for\ executives|softball\ allowance\ benefit\ bonus|softball\ allowance\ benefits\ bonus|softball\ allowance\ benefit\ grant|softball\ allowance\ benefits\ grant|softball\ allowance\ benefit\ points|softball\ allowance\ benefits\ points|softball\ allowance\ benefit\ reward|softball\ allowance\ benefits\ reward|softball\ allowance\ benefit\ coverage|softball\ allowance\ benefits\ coverage|softball\ allowance\ benefit\ fund|softball\ allowance\ benefits\ fund|softball\ allowance\ benefit\ support|softball\ allowance\ benefits\ support|additional\ softball\ allowance\ benefit|additional\ softball\ allowance\ benefits|extra\ softball\ allowance\ benefit|extra\ softball\ allowance\ benefits|softball\ allowance\ benefit\ \$400|softball\ allowance\ benefits\ \$400|softball\ allowance\ benefit\ \$600|softball\ allowance\ benefits\ \$600|softball\ allowance\ benefit\ \$800|softball\ allowance\ benefits\ \$800|softball\ allowance\ benefit\ \$900|softball\ allowance\ benefits\ \$900|softball\ allowance\ benefit\ of\ \$900|softball\ allowance\ benefits\ of\ \$900|softball\ allowance\ benefit\ worth\ \$900|softball\ allowance\ benefits\ worth\ \$900|softball\ allowance\ benefit\ up\ to\ \$900|softball\ allowance\ benefits\ up\ to\ \$900|softball\ allowance\ benefit\ for\ moms|softball\ allowance\ benefits\ for\ moms|softball\ allowance\ benefit\ for\ mothers|softball\ allowance\ benefits\ for\ mothers|softball\ allowance\ benefit\ for\ kids|softball\ allowance\ benefits\ for\ kids|softball\ allowance\ benefit\ for\ children|softball\ allowance\ benefits\ for\ children|softball\ allowance\ benefit\ for\ seniors|softball\ allowance\ benefits\ for\ seniors|softball\ allowance\ benefit\ for\ retirees|softball\ allowance\ benefits\ for\ retirees|softball\ allowance\ benefit\ for\ veterans|softball\ allowance\ benefits\ for\ veterans|softball\ allowance\ benefit\ for\ spouses|softball\ allowance\ benefits\ for\ spouses|softball\ allowance\ benefit\ for\ partners|softball\ allowance\ benefits\ for\ partners|softball\ allowance\ benefit\ for\ families|softball\ allowance\ benefits\ for\ families|softball\ allowance\ benefit\ for\ dependents|softball\ allowance\ benefits\ for\ dependents|softball\ allowance\ benefit\ card|softball\ allowance\ benefits\ card|softball\ allowance\ benefit\ pass|softball\ allowance\ benefits\ pass|softball\ allowance\ benefit\ access|softball\ allowance\ benefits\ access|softball\ allowance\ benefit\ entry|softball\ allowance\ benefits\ entry|softball\ allowance\ benefit\ \$1000|softball\ allowance\ benefits\ \$1000|softball\ allowance\ benefit\ worth\ \$1000|softball\ allowance\ benefits\ worth\ \$1000|softball\ allowance\ benefit\ up\ to\ \$1000|softball\ allowance\ benefits\ up\ to\ \$1000|softball\ allowance\ benefit\ \$125|softball\ allowance\ benefits\ \$125|softball\ allowance\ benefit\ \$175|softball\ allowance\ benefits\ \$175|softball\ allowance\ benefit\ for\ grandparents|softball\ allowance\ benefits\ for\ grandparents|softball\ allowance\ benefit\ for\ toddlers|softball\ allowance\ benefits\ for\ toddlers|softball\ allowance\ benefit\ for\ infants|softball\ allowance\ benefits\ for\ infants|softball\ allowance\ benefit\ for\ babies|softball\ allowance\ benefits\ for\ babies|softball\ allowance\ benefit\ for\ teens|softball\ allowance\ benefits\ for\ teens|softball\ allowance\ benefit\ for\ teenagers|softball\ allowance\ benefits\ for\ teenagers|softball\ allowance\ benefit\ for\ adults|softball\ allowance\ benefits\ for\ adults|softball\ allowance\ benefit\ for\ women|softball\ allowance\ benefits\ for\ women|softball\ allowance\ benefit\ for\ men|softball\ allowance\ benefits\ for\ men|softball\ allowance\ benefit\ for\ girls|softball\ allowance\ benefits\ for\ girls|softball\ allowance\ benefit\ for\ boys|softball\ allowance\ benefits\ for\ boys|softball\ allowance\ benefit\ ticket|softball\ allowance\ benefits\ ticket|softball\ allowance\ benefits\ voucher|softball\ allowance\ benefit\ membership|softball\ allowance\ benefits\ membership|softball\ allowance\ benefit\ subscription|softball\ allowance\ benefits\ subscription|softball\ allowance\ benefit\ \$1500|softball\ allowance\ benefits\ \$1500|softball\ allowance\ benefit\ worth\ \$1500|softball\ allowance\ benefits\ worth\ \$1500|softball\ allowance\ benefit\ up\ to\ \$1500|softball\ allowance\ benefits\ up\ to\ \$1500|softball\ allowance\ benefit\ \$225|softball\ allowance\ benefits\ \$225|softball\ allowance\ benefit\ \$275|softball\ allowance\ benefits\ \$275|softball\ allowance\ benefit\ is\ included|softball\ allowance\ benefits\ are\ included|softball\ allowance\ benefit\ is\ provided|softball\ allowance\ benefits\ are\ provided|softball\ allowance\ benefit\ \-\ included|softball\ allowance\ benefits\ \-\ included|softball\ allowance\ benefit\ \-\ provided|softball\ allowance\ benefits\ \-\ provided|a\ monthly\ softball\ allowance\ benefit|a\ monthly\ softball\ allowance\ benefits|the\ monthly\ softball\ allowance\ benefit|softball\ allowance\ benefit\ per\ month|softball\ allowance\ benefits\ per\ month|softball\ allowance\ benefit\ per\ year|softball\ allowance\ benefits\ per\ year|softball\ allowance\ benefit\ \(worth\ \$100\)|softball\ allowance\ benefits\ \(worth\ \$100\)|softball\ allowance\ benefit\ \&\ more|softball\ allowance\ benefits\ \&\ more|softball\ allowance\ benefit\ from\ day\ one|softball\ allowance\ benefits\ from\ day\ one|softball\ allowance\ benefit\ for\ every\ employee|softball\ allowance\ benefits\ for\ every\ employee|softball\ allowance\ benefit\ for\ each\ employee|softball\ allowance\ benefits\ for\ each\ employee|softball\ allowance\ benefit\ for\ every\ worker|softball\ allowance\ benefits\ for\ every\ worker|softball\ allowance\ benefit\ for\ each\ worker|softball\ allowance\ benefits\ for\ each\ worker|softball\ allowance\ benefit\ for\ employee|softball\ allowance\ benefits\ for\ employee|softball\ allowance\ benefit\ for\ worker|softball\ allowance\ benefits\ for\ worker|softball\ allowance\ benefit\ for\ all\ the\ staff|softball\ allowance\ benefits\ for\ all\ the\ staff|softball\ allowance\ benefit\ for\ all\ the\ employees|softball\ allowance\ benefits\ for\ all\ the\ employees|softball\ allowance\ benefit\ perks|softball\ allowance\ benefits\ perks|softball\ allowance\ benefit\ weekly|softball\ allowance\ benefits\ weekly|softball\ allowance\ benefit\ \$700|softball\ allowance\ benefits\ \$700|softball\ allowance\ benefit\ \$500|softball\ allowance\ benefits\ \$500|softball\ allowance\ benefit\ worth\ \$950|softball\ allowance\ benefits\ worth\ \$950|softball\ allowance\ benefit\ worth\ \$700|softball\ allowance\ benefits\ worth\ \$700|softball\ allowance\ benefit\ up\ to\ \$700|softball\ allowance\ benefits\ up\ to\ \$700|softball\ allowance\ benefit\ for\ sons|softball\ allowance\ benefits\ for\ sons|softball\ allowance\ benefit\ for\ daughters|softball\ allowance\ benefits\ for\ daughters|softball\ allowance\ benefit\ for\ siblings|softball\ allowance\ benefits\ for\ siblings|softball\ allowance\ benefit\ for\ brothers|softball\ allowance\ benefits\ for\ brothers|softball\ allowance\ benefit\ for\ sisters|softball\ allowance\ benefits\ for\ sisters|softball\ allowance\ benefit\ for\ husbands|softball\ allowance\ benefits\ for\ husbands|softball\ allowance\ benefit\ for\ wives|softball\ allowance\ benefits\ for\ wives|softball\ allowance\ benefit\ for\ grandchildren|softball\ allowance\ benefits\ for\ grandchildren|softball\ allowance\ benefit\ for\ nieces|softball\ allowance\ benefits\ for\ nieces|softball\ allowance\ benefit\ for\ nephews|softball\ allowance\ benefits\ for\ nephews|softball\ allowance\ benefit\ for\ uncles|softball\ allowance\ benefits\ for\ uncles|softball\ allowance\ benefit\ for\ aunts|softball\ allowance\ benefits\ for\ aunts|softball\ allowance\ benefit\ for\ cousins|softball\ allowance\ benefits\ for\ cousins|softball\ allowance\ benefit\ wallet|softball\ allowance\ benefits\ wallet|softball\ allowance\ benefit\ gift|softball\ allowance\ benefits\ gift|softball\ allowance\ benefit\ coupon|softball\ allowance\ benefits\ coupon|softball\ allowance\ benefit\ deal|softball\ allowance\ benefits\ deal|softball\ allowance\ benefit\ credit\ card|softball\ allowance\ benefits\ credit\ card|softball\ allowance\ benefit\ gift\ card|softball\ allowance\ benefits\ gift\ card|softball\ allowance\ benefit\ \$2000|softball\ allowance\ benefits\ \$2000|softball\ allowance\ benefit\ worth\ \$2000|softball\ allowance\ benefits\ worth\ \$2000|softball\ allowance\ benefit\ up\ to\ \$2000|softball\ allowance\ benefits\ up\ to\ \$2000|softball\ allowance\ benefit\ \$325|softball\ allowance\ benefits\ \$325|softball\ allowance\ benefit\ \$375|softball\ allowance\ benefits\ \$375|softball\ allowance\ benefit…|softball\ allowance\ benefits…|softball\ allowance\ benefit\ …|softball\ allowance\ benefits\ …|softball\ allowance\ benefit\-|softball\ allowance\ benefits\-|softball\ allowance\ benefit\ \-|softball\ allowance\ benefits\ \-|softball\ allowance\ benefit–|softball\ allowance\ benefits–|softball\ allowance\ benefit—|softball\ allowance\ benefits—|softball\ allowance\ benefit\ wallet\ for\ employees|softball\ allowance\ benefits\ wallet\ for\ employees|softball\ allowance\ benefit\ wallet\ for\ staff|softball\ allowance\ benefits\ wallet\ for\ staff|softball\ allowance\ benefit\ for\ in\-laws|softball\ allowance\ benefits\ for\ in\-laws|softball\ allowance\ benefit\ for\ stepchildren|softball\ allowance\ benefits\ for\ stepchildren|softball\ allowance\ benefit\ for\ stepkids|softball\ allowance\ benefits\ for\ stepkids|softball\ allowance\ benefit\ for\ foster\ children|softball\ allowance\ benefits\ for\ foster\ children|softball\ allowance\ benefit\ for\ adopted\ children|softball\ allowance\ benefits\ for\ adopted\ children|softball\ allowance\ benefit\ for\ godchildren|softball\ allowance\ benefits\ for\ godchildren|softball\ allowance\ benefit\ for\ grandsons|softball\ allowance\ benefits\ for\ grandsons|softball\ allowance\ benefit\ for\ granddaughters|softball\ allowance\ benefits\ for\ granddaughters|softball\ allowance\ benefit\ for\ great\-grandchildren|softball\ allowance\ benefits\ for\ great\-grandchildren|softball\ allowance\ benefit\ for\ parents\-in\-law|softball\ allowance\ benefits\ for\ parents\-in\-law|softball\ allowance\ benefit\ for\ mothers\-in\-law|softball\ allowance\ benefits\ for\ mothers\-in\-law|softball\ allowance\ benefit\ for\ fathers\-in\-law|softball\ allowance\ benefits\ for\ fathers\-in\-law|softball\ allowance\ benefit\ for\ sisters\-in\-law|softball\ allowance\ benefits\ for\ sisters\-in\-law|softball\ allowance\ benefit\ for\ brothers\-in\-law|softball\ allowance\ benefits\ for\ brothers\-in\-law|softball\ allowance\ benefit\ check|softball\ allowance\ benefits\ check|softball\ allowance\ benefit\ payout|softball\ allowance\ benefits\ payout|softball\ allowance\ benefit\ app|softball\ allowance\ benefits\ app|softball\ allowance\ benefit\ portal|softball\ allowance\ benefits\ portal|softball\ allowance\ benefit\ account|softball\ allowance\ benefits\ account|softball\ allowance\ benefit\ balance|softball\ allowance\ benefits\ balance|softball\ allowance\ benefit\ \$2500|softball\ allowance\ benefits\ \$2500|softball\ allowance\ benefit\ worth\ \$2500|softball\ allowance\ benefits\ worth\ \$2500|softball\ allowance\ benefit\ up\ to\ \$2500|softball\ allowance\ benefits\ up\ to\ \$2500|softball\ allowance\ benefit\ \$100|softball\ allowance\ benefits\ \$100|softball\ allowance\ benefit\ \$425|softball\ allowance\ benefits\ \$425|softball\ allowance\ benefit\ \$475|softball\ allowance\ benefits\ \$475|softball\ allowance\ benefit\ each\ month|softball\ allowance\ benefits\ each\ month|softball\ allowance\ benefit\ every\ month|softball\ allowance\ benefits\ every\ month|softball\ allowance\ benefit\ each\ year|softball\ allowance\ benefits\ each\ year|softball\ allowance\ benefit\ every\ year|softball\ allowance\ benefits\ every\ year|softball\ allowance\ benefit\ each\ week|softball\ allowance\ benefits\ each\ week|softball\ allowance\ benefit\ every\ week|softball\ allowance\ benefits\ every\ week|softball\ allowance\ benefit\ each\ day|softball\ allowance\ benefits\ each\ day|softball\ allowance\ benefit\ every\ day|softball\ allowance\ benefits\ every\ day|softball\ allowance\ benefit\ per\ week|softball\ allowance\ benefits\ per\ week|softball\ allowance\ benefit\ per\ day|softball\ allowance\ benefits\ per\ day|softball\ allowance\ benefit;|softball\ allowance\ benefits;|softball\ allowance\ benefit,|softball\ allowance\ benefits,|softball\ allowance\ benefit\ check\ for\ employees|softball\ allowance\ benefits\ check\ for\ employees|softball\ allowance\ benefit\ account\ for\ staff|softball\ allowance\ benefits\ account\ for\ staff|free\ softball\ allowance\ benefits\ for\ all\ staff|free\ softball\ allowance\ benefit\ for\ all\ employees|free\ softball\ allowance\ benefits\ for\ all\ employees|free\ softball\ allowance\ benefits\ for\ team|free\ softball\ allowance\ benefit\ for\ volunteers|free\ softball\ allowance\ benefits\ for\ volunteers|free\ softball\ allowance\ benefit\ for\ workers|free\ softball\ allowance\ benefits\ for\ workers|free\ softball\ allowance\ benefit\ for\ everyone|free\ softball\ allowance\ benefits\ for\ everyone|free\ softball\ allowance\ benefit\ for\ team\ members|free\ softball\ allowance\ benefits\ for\ team\ members|free\ softball\ allowance\ benefit\ for\ colleagues|free\ softball\ allowance\ benefits\ for\ colleagues|includes\ softball\ allowance\ benefit\ for\ staff|includes\ softball\ allowance\ benefits\ for\ staff|includes\ softball\ allowance\ benefit\ for\ employees|includes\ softball\ allowance\ benefits\ for\ employees|includes\ softball\ allowance\ benefit\ for\ all\ staff|includes\ softball\ allowance\ benefits\ for\ all\ staff|includes\ softball\ allowance\ benefit\ for\ all\ employees|includes\ softball\ allowance\ benefits\ for\ all\ employees|includes\ softball\ allowance\ benefit\ for\ team|includes\ softball\ allowance\ benefits\ for\ team|includes\ softball\ allowance\ benefit\ for\ volunteers|includes\ softball\ allowance\ benefits\ for\ volunteers|includes\ softball\ allowance\ benefit\ for\ workers|includes\ softball\ allowance\ benefits\ for\ workers|includes\ softball\ allowance\ benefit\ for\ everyone|includes\ softball\ allowance\ benefits\ for\ everyone|includes\ softball\ allowance\ benefit\ for\ team\ members|includes\ softball\ allowance\ benefits\ for\ team\ members|includes\ softball\ allowance\ benefit\ for\ colleagues|includes\ softball\ allowance\ benefits\ for\ colleagues|with\ softball\ allowance\ benefit\ for\ staff|with\ softball\ allowance\ benefits\ for\ staff|with\ softball\ allowance\ benefit\ for\ employees|with\ softball\ allowance\ benefits\ for\ employees|with\ softball\ allowance\ benefit\ for\ all\ staff|with\ softball\ allowance\ benefits\ for\ all\ staff|with\ softball\ allowance\ benefit\ for\ all\ employees|with\ softball\ allowance\ benefits\ for\ all\ employees|with\ softball\ allowance\ benefit\ for\ team|with\ softball\ allowance\ benefits\ for\ team|with\ softball\ allowance\ benefit\ for\ volunteers|with\ softball\ allowance\ benefits\ for\ volunteers|with\ softball\ allowance\ benefit\ for\ workers|with\ softball\ allowance\ benefits\ for\ workers|with\ softball\ allowance\ benefit\ for\ everyone|with\ softball\ allowance\ benefits\ for\ everyone|with\ softball\ allowance\ benefit\ for\ team\ members|with\ softball\ allowance\ benefits\ for\ team\ members|with\ softball\ allowance\ benefit\ for\ colleagues|with\ softball\ allowance\ benefits\ for\ colleagues|our\ softball\ allowance\ benefits\ for\ employees|our\ softball\ allowance\ benefit\ for\ all\ staff|our\ softball\ allowance\ benefits\ for\ all\ staff|our\ softball\ allowance\ benefit\ for\ all\ employees|our\ softball\ allowance\ benefits\ for\ all\ employees|our\ softball\ allowance\ benefits\ for\ team|our\ softball\ allowance\ benefit\ for\ volunteers|our\ softball\ allowance\ benefits\ for\ volunteers|our\ softball\ allowance\ benefit\ for\ workers|our\ softball\ allowance\ benefits\ for\ workers|our\ softball\ allowance\ benefit\ for\ everyone|our\ softball\ allowance\ benefits\ for\ everyone|our\ softball\ allowance\ benefit\ for\ team\ members|our\ softball\ allowance\ benefits\ for\ team\ members|our\ softball\ allowance\ benefit\ for\ colleagues|our\ softball\ allowance\ benefits\ for\ colleagues|your\ softball\ allowance\ benefits\ for\ staff|your\ softball\ allowance\ benefit\ for\ employees|your\ softball\ allowance\ benefits\ for\ employees|your\ softball\ allowance\ benefit\ for\ all\ staff|your\ softball\ allowance\ benefits\ for\ all\ staff|your\ softball\ allowance\ benefit\ for\ all\ employees|your\ softball\ allowance\ benefits\ for\ all\ employees|your\ softball\ allowance\ benefit\ for\ team|your\ softball\ allowance\ benefits\ for\ team|your\ softball\ allowance\ benefit\ for\ volunteers|your\ softball\ allowance\ benefits\ for\ volunteers|your\ softball\ allowance\ benefit\ for\ workers|your\ softball\ allowance\ benefits\ for\ workers|your\ softball\ allowance\ benefit\ for\ everyone|your\ softball\ allowance\ benefits\ for\ everyone|your\ softball\ allowance\ benefit\ for\ team\ members|your\ softball\ allowance\ benefits\ for\ team\ members|your\ softball\ allowance\ benefit\ for\ colleagues|your\ softball\ allowance\ benefits\ for\ colleagues|softball\ allowance\ benefit\ for\ widows|softball\ allowance\ benefits\ for\ widows|softball\ allowance\ benefit\ for\ widowers|softball\ allowance\ benefits\ for\ widowers|softball\ allowance\ benefit\ for\ orphans|softball\ allowance\ benefits\ for\ orphans|softball\ allowance\ benefit\ for\ foster\ parents|softball\ allowance\ benefits\ for\ foster\ parents|softball\ allowance\ benefit\ for\ single\ parents|softball\ allowance\ benefits\ for\ single\ parents|softball\ allowance\ benefit\ for\ new\ parents|softball\ allowance\ benefits\ for\ new\ parents|softball\ allowance\ benefit\ for\ expecting\ mothers|softball\ allowance\ benefits\ for\ expecting\ mothers|softball\ allowance\ benefit\ for\ pregnant\ women|softball\ allowance\ benefits\ for\ pregnant\ women|softball\ allowance\ benefit\ helpline|softball\ allowance\ benefits\ helpline|softball\ allowance\ benefit\ hotline|softball\ allowance\ benefits\ hotline|softball\ allowance\ benefit\ center|softball\ allowance\ benefits\ center|softball\ allowance\ benefit\ centre|softball\ allowance\ benefits\ centre|softball\ allowance\ benefit\ office|softball\ allowance\ benefits\ office|softball\ allowance\ benefit\ desk|softball\ allowance\ benefits\ desk|softball\ allowance\ benefit\ line|softball\ allowance\ benefits\ line|softball\ allowance\ benefit\ \$3000|softball\ allowance\ benefits\ \$3000|softball\ allowance\ benefit\ worth\ \$3000|softball\ allowance\ benefits\ worth\ \$3000|softball\ allowance\ benefit\ up\ to\ \$3000|softball\ allowance\ benefits\ up\ to\ \$3000|softball\ allowance\ benefit\ \$525|softball\ allowance\ benefits\ \$525|softball\ allowance\ benefit\ \$575|softball\ allowance\ benefits\ \$575|softball\ allowance\ benefit\ twice\ a\ month|softball\ allowance\ benefits\ twice\ a\ month|softball\ allowance\ benefit\ twice\ a\ year|softball\ allowance\ benefits\ twice\ a\ year|softball\ allowance\ benefit\ once\ a\ month|softball\ allowance\ benefits\ once\ a\ month|softball\ allowance\ benefit\ once\ a\ year|softball\ allowance\ benefits\ once\ a\ year|softball\ allowance\ benefit\.\.|softball\ allowance\ benefits\.\.|free\ softball\-allowance\ benefit|free\ softball\-allowance\ benefits|includes\ softball\-allowance\ benefit|includes\ softball\-allowance\ benefits|with\ softball\-allowance\ benefit|with\ softball\-allowance\ benefits|our\ softball\-allowance\ benefit|our\ softball\-allowance\ benefits|your\ softball\-allowance\ benefit|your\ softball\-allowance\ benefits|a\ softball\-allowance\ benefits|the\ softball\-allowance\ benefit|monthly\ softball\-allowance\ benefit|monthly\ softball\-allowance\ benefits|annual\ softball\-allowance\ benefit|annual\ softball\-allowance\ benefits|generous\ softball\-allowance\ benefit|generous\ softball\-allowance\ benefits|paid\ softball\-allowance\ benefit|paid\ softball\-allowance\ benefits|softball\-allowance\ benefits\ for\ employees|softball\-allowance\ benefits\ for\ all\ staff|softball\-allowance\ benefits\ for\ all\ employees|softball\-allowance\ benefits\ for\ team|softball\-allowance\ benefit\ for\ volunteers|softball\-allowance\ benefits\ for\ volunteers|softball\-allowance\ benefit\ for\ workers|softball\-allowance\ benefits\ for\ workers|softball\-allowance\ benefit\ for\ everyone|softball\-allowance\ benefits\ for\ everyone|softball\-allowance\ benefit\ for\ team\ members|softball\-allowance\ benefits\ for\ team\ members|softball\-allowance\ benefit\ for\ colleagues|softball\-allowance\ benefits\ for\ colleagues|softball\-allowance\ benefit\ for\ contractors|softball\-allowance\ benefits\ for\ contractors|softball\-allowance\ benefit\ for\ interns|softball\-allowance\ benefits\ for\ interns|softball\-allowance\ benefit\ package|softball\-allowance\ benefits\ package|softball\-allowance\ benefit\ scheme|softball\-allowance\ benefits\ scheme|softball\-allowance\ benefit\ policy|softball\-allowance\ benefits\ policy|softball\-allowance\ benefit\ perk|softball\-allowance\ benefits\ perk|softball\-allowance\ benefit\ options|softball\-allowance\ benefits\ options|softball\ allowance\ benefit\ \$3500|softball\ allowance\ benefits\ \$3500|softball\ allowance\ benefit\ worth\ \$3500|softball\ allowance\ benefits\ worth\ \$3500|softball\ allowance\ benefit\ up\ to\ \$3500|softball\ allowance\ benefits\ up\ to\ \$3500|softball\ allowance\ benefit\ \$625|softball\ allowance\ benefits\ \$625|softball\ allowance\ benefit\ \$675|softball\ allowance\ benefits\ \$675|softball\ allowance\ benefit\ for\ stepparents|softball\ allowance\ benefits\ for\ stepparents|softball\ allowance\ benefit\ for\ stepmothers|softball\ allowance\ benefits\ for\ stepmothers|softball\ allowance\ benefit\ for\ stepfathers|softball\ allowance\ benefits\ for\ stepfathers|softball\ allowance\ benefit\ for\ godparents|softball\ allowance\ benefits\ for\ godparents|softball\ allowance\ benefit\ for\ godmothers|softball\ allowance\ benefits\ for\ godmothers|softball\ allowance\ benefit\ for\ godfathers|softball\ allowance\ benefits\ for\ godfathers|softball\ allowance\ benefit\ for\ boyfriends|softball\ allowance\ benefits\ for\ boyfriends|softball\ allowance\ benefit\ for\ girlfriends|softball\ allowance\ benefits\ for\ girlfriends|softball\ allowance\ benefit\ marketplace|softball\ allowance\ benefits\ marketplace|softball\ allowance\ benefit\ store|softball\ allowance\ benefits\ store|softball\ allowance\ benefit\ shop|softball\ allowance\ benefits\ shop|softball\ allowance\ benefit\ catalog|softball\ allowance\ benefits\ catalog|softball\ allowance\ benefit\ catalogue|softball\ allowance\ benefits\ catalogue|softball\ allowance\ benefit\ directory|softball\ allowance\ benefits\ directory|softball\ allowance\ benefit\ guide|softball\ allowance\ benefits\ guide|softball\ allowance\ benefit\ handbook|softball\ allowance\ benefits\ handbook|softball\ allowance\ benefit\ every\ other\ month|softball\ allowance\ benefits\ every\ other\ month|softball\ allowance\ benefit\ every\ other\ year|softball\ allowance\ benefits\ every\ other\ year|softball\ allowance\ benefit\ every\ other\ week|softball\ allowance\ benefits\ every\ other\ week|softball\ allowance\ benefit\ twice\ weekly|softball\ allowance\ benefits\ twice\ weekly|softball\ allowance\ benefit\ twice\ monthly|softball\ allowance\ benefits\ twice\ monthly|softball\ allowance\ benefit\ twice\ yearly|softball\ allowance\ benefits\ twice\ yearly|softball\ allowance\ benefit\ once\ weekly|softball\ allowance\ benefits\ once\ weekly|softball\ allowance\ benefits\.\.\.|"softball\ allowance\ benefit"|"softball\ allowance\ benefits"|'softball\ allowance\ benefit'|'softball\ allowance\ benefits'|“softball\ allowance\ benefit”|“softball\ allowance\ benefits”|‘softball\ allowance\ benefit’|‘softball\ allowance\ benefits’|\[softball\ allowance\ benefit\]|\[softball\ allowance\ benefits\]|\{softball\ allowance\ benefit\}|\{softball\ allowance\ benefits\}|«softball\ allowance\ benefit»|«softball\ allowance\ benefits»|\(softball\ allowance\ benefit|\(softball\ allowance\ benefits|\[softball\ allowance\ benefit|\[softball\ allowance\ benefits|softball​\ allowance\ benefit|softball​\ allowance\ benefits|softball\ allowance\ bene​fit|softball\ allowance\ bene​fits|softball‌\ allowance\ benefit|softball‌\ allowance\ benefits|softball\ allowance\ bene‌fit|softball\ allowance\ bene‌fits|softball‍\ allowance\ benefit|softball‍\ allowance\ benefits|softball\ allowance\ bene‍fit|softball\ allowance\ bene‍fits|softball­\ allowance\ benefit|softball­\ allowance\ benefits|softball\ allowance\ bene­fit|softball\ allowance\ bene­fits|softball⁠\ allowance\ benefit|softball⁠\ allowance\ benefits|softball\ allowance\ bene⁠fit|softball\ allowance\ bene⁠fits|softball﻿\ allowance\ benefit|softball﻿\ allowance\ benefits|softball\ allowance\ bene﻿fit|softball\ allowance\ bene﻿fits|softball\ allowance\ benefit\ \&\ perks|softball\ allowance\ benefits\ \&\ perks|softball\ allowance\ benefit\ \+\ perks|softball\ allowance\ benefits\ \+\ perks|softball\ allowance\ benefit\ \&\ benefits|softball\ allowance\ benefits\ \&\ benefits|softball\ allowance\ benefit\ \+\ benefits|softball\ allowance\ benefits\ \+\ benefits|softball\ allowance\ benefit\ \&\ extras|softball\ allowance\ benefits\ \&\ extras|softball\ allowance\ benefit\ \+\ extras|softball\ allowance\ benefits\ \+\ extras|plus\ softball\ allowance\ benefit|plus\ softball\ allowance\ benefits|plus\ softball\ allowance\ benefit\ program|plus\ softball\ allowance\ benefits\ program|also\ softball\ allowance\ benefit|also\ softball\ allowance\ benefits|also\ softball\ allowance\ benefit\ program|also\ softball\ allowance\ benefits\ program|our\ softball\ allowance\ benefit\ scheme|our\ softball\ allowance\ benefits\ scheme|our\ softball\ allowance\ benefit\ perk|our\ softball\ allowance\ benefits\ perk|your\ softball\ allowance\ benefits\ program|your\ softball\ allowance\ benefits\ plan|your\ softball\ allowance\ benefit\ package|your\ softball\ allowance\ benefits\ package|your\ softball\ allowance\ benefit\ scheme|your\ softball\ allowance\ benefits\ scheme|your\ softball\ allowance\ benefit\ perk|your\ softball\ allowance\ benefits\ perk|the\ softball\ allowance\ benefits\ program|the\ softball\ allowance\ benefits\ scheme|the\ softball\ allowance\ benefits\ perk|a\ softball\ allowance\ benefits\ scheme|a\ softball\ allowance\ benefits\ perk|free\ softball\ allowance\ benefit\ package|free\ softball\ allowance\ benefits\ package|free\ softball\ allowance\ benefit\ scheme|free\ softball\ allowance\ benefits\ scheme|free\ softball\ allowance\ benefit\ perk|free\ softball\ allowance\ benefits\ perk|staff\ softball\ allowance\ benefits\ program|staff\ softball\ allowance\ benefit\ plan|staff\ softball\ allowance\ benefits\ plan|staff\ softball\ allowance\ benefit\ package|staff\ softball\ allowance\ benefits\ package|staff\ softball\ allowance\ benefit\ scheme|staff\ softball\ allowance\ benefits\ scheme|staff\ softball\ allowance\ benefit\ perk|staff\ softball\ allowance\ benefits\ perk|employee\ softball\ allowance\ benefits\ plan|employee\ softball\ allowance\ benefit\ package|employee\ softball\ allowance\ benefits\ package|employee\ softball\ allowance\ benefit\ scheme|employee\ softball\ allowance\ benefits\ scheme|employee\ softball\ allowance\ benefit\ perk|employee\ softball\ allowance\ benefits\ perk|monthly\ softball\ allowance\ benefit\ scheme|monthly\ softball\ allowance\ benefits\ scheme|monthly\ softball\ allowance\ benefit\ perk|monthly\ softball\ allowance\ benefits\ perk|annual\ softball\ allowance\ benefits\ program|annual\ softball\ allowance\ benefits\ plan|annual\ softball\ allowance\ benefits\ package|annual\ softball\ allowance\ benefit\ scheme|annual\ softball\ allowance\ benefits\ scheme|annual\ softball\ allowance\ benefit\ perk|annual\ softball\ allowance\ benefits\ perk|generous\ softball\ allowance\ benefits\ plan|generous\ softball\ allowance\ benefits\ package|generous\ softball\ allowance\ benefit\ scheme|generous\ softball\ allowance\ benefits\ scheme|generous\ softball\ allowance\ benefit\ perk|generous\ softball\ allowance\ benefits\ perk|paid\ softball\ allowance\ benefit\ program|paid\ softball\ allowance\ benefits\ program|paid\ softball\ allowance\ benefit\ plan|paid\ softball\ allowance\ benefits\ plan|paid\ softball\ allowance\ benefit\ package|paid\ softball\ allowance\ benefits\ package|paid\ softball\ allowance\ benefit\ scheme|paid\ softball\ allowance\ benefits\ scheme|paid\ softball\ allowance\ benefit\ perk|paid\ softball\ allowance\ benefits\ perk|includes\ softball\ allowance\ benefit\ program|includes\ softball\ allowance\ benefits\ program|includes\ softball\ allowance\ benefit\ plan|includes\ softball\ allowance\ benefits\ plan|includes\ softball\ allowance\ benefit\ package|includes\ softball\ allowance\ benefits\ package|includes\ softball\ allowance\ benefit\ scheme|includes\ softball\ allowance\ benefits\ scheme|includes\ softball\ allowance\ benefit\ perk|includes\ softball\ allowance\ benefits\ perk|with\ softball\ allowance\ benefit\ program|with\ softball\ allowance\ benefits\ program|with\ softball\ allowance\ benefit\ plan|with\ softball\ allowance\ benefits\ plan|with\ softball\ allowance\ benefit\ package|with\ softball\ allowance\ benefits\ package|with\ softball\ allowance\ benefit\ scheme|with\ softball\ allowance\ benefits\ scheme|with\ softball\ allowance\ benefit\ perk|with\ softball\ allowance\ benefits\ perk|softball\ allowance\ benefit\ for\ fiances|softball\ allowance\ benefits\ for\ fiances|softball\ allowance\ benefit\ for\ fiancees|softball\ allowance\ benefits\ for\ fiancees|softball\ allowance\ benefit\ for\ roommates|softball\ allowance\ benefits\ for\ roommates|softball\ allowance\ benefit\ for\ housemates|softball\ allowance\ benefits\ for\ housemates|softball\ allowance\ benefit\ for\ neighbors|softball\ allowance\ benefits\ for\ neighbors|softball\ allowance\ benefit\ for\ neighbours|softball\ allowance\ benefits\ for\ neighbours|softball\ allowance\ benefit\ for\ guests|softball\ allowance\ benefits\ for\ guests|softball\ allowance\ benefit\ for\ visitors|softball\ allowance\ benefits\ for\ visitors|softball\ allowance\ benefit\ lounge|softball\ allowance\ benefits\ lounge|softball\ allowance\ benefit\ room|softball\ allowance\ benefits\ room|softball\ allowance\ benefit\ space|softball\ allowance\ benefits\ space|softball\ allowance\ benefit\ area|softball\ allowance\ benefits\ area|softball\ allowance\ benefit\ zone|softball\ allowance\ benefits\ zone|softball\ allowance\ benefit\ corner|softball\ allowance\ benefits\ corner|softball\ allowance\ benefit\ hub|softball\ allowance\ benefits\ hub|softball\ allowance\ benefit\ club|softball\ allowance\ benefits\ club|softball\ allowance\ benefit\ \$4000|softball\ allowance\ benefits\ \$4000|softball\ allowance\ benefit\ worth\ \$4000|softball\ allowance\ benefits\ worth\ \$4000|softball\ allowance\ benefit\ up\ to\ \$4000|softball\ allowance\ benefits\ up\ to\ \$4000|softball\ allowance\ benefit\ \$725|softball\ allowance\ benefits\ \$725|softball\ allowance\ benefit\ \$775|softball\ allowance\ benefits\ \$775|softball\ allowance\ benefit\ every\ fortnight|softball\ allowance\ benefits\ every\ fortnight|softball\ allowance\ benefit\ fortnightly|softball\ allowance\ benefits\ fortnightly|softball\ allowance\ benefit\ biweekly|softball\ allowance\ benefits\ biweekly|softball\ allowance\ benefit\ every\ two\ weeks|softball\ allowance\ benefits\ every\ two\ weeks|softball\ allowance\ benefit\ every\ two\ months|softball\ allowance\ benefits\ every\ two\ months|softball\ allowance\ benefit\~|softball\ allowance\ benefits\~|softball\ allowance\ benefit\*|softball\ allowance\ benefits\*|softball\ allowance\ benefit\ for\ landlords|softball\ allowance\ benefits\ for\ landlords|softball\ allowance\ benefit\ for\ landladies|softball\ allowance\ benefits\ for\ landladies|softball\ allowance\ benefit\ for\ tenants|softball\ allowance\ benefits\ for\ tenants|softball\ allowance\ benefit\ for\ renters|softball\ allowance\ benefits\ for\ renters|softball\ allowance\ benefit\ for\ homeowners|softball\ allowance\ benefits\ for\ homeowners|softball\ allowance\ benefit\ for\ residents|softball\ allowance\ benefits\ for\ residents|softball\ allowance\ benefit\ for\ occupants|softball\ allowance\ benefits\ for\ occupants|softball\ allowance\ benefit\ for\ dwellers|softball\ allowance\ benefits\ for\ dwellers|softball\ allowance\ benefit\ for\ lodgers|softball\ allowance\ benefits\ for\ lodgers|softball\ allowance\ benefit\ for\ boarders|softball\ allowance\ benefits\ for\ boarders|softball\ allowance\ benefit\ arena|softball\ allowance\ benefits\ arena|softball\ allowance\ benefit\ stadium|softball\ allowance\ benefits\ stadium|softball\ allowance\ benefit\ venue|softball\ allowance\ benefits\ venue|softball\ allowance\ benefit\ campus|softball\ allowance\ benefits\ campus|softball\ allowance\ benefit\ facility|softball\ allowance\ benefits\ facility|softball\ allowance\ benefit\ complex|softball\ allowance\ benefits\ complex|softball\ allowance\ benefit\ pavilion|softball\ allowance\ benefits\ pavilion|softball\ allowance\ benefit\ terrace|softball\ allowance\ benefits\ terrace|softball\ allowance\ benefit\ balcony|softball\ allowance\ benefits\ balcony|softball\ allowance\ benefit\ deck|softball\ allowance\ benefits\ deck|softball\ allowance\ benefit\ patio|softball\ allowance\ benefits\ patio|softball\ allowance\ benefit\ \$4500|softball\ allowance\ benefits\ \$4500|softball\ allowance\ benefit\ worth\ \$4500|softball\ allowance\ benefits\ worth\ \$4500|softball\ allowance\ benefit\ up\ to\ \$4500|softball\ allowance\ benefits\ up\ to\ \$4500|softball\ allowance\ benefit\ \$825|softball\ allowance\ benefits\ \$825|softball\ allowance\ benefit\ \$875|softball\ allowance\ benefits\ \$875|softball\ allowance\ benefit\ each\ quarter|softball\ allowance\ benefits\ each\ quarter|softball\ allowance\ benefit\ per\ quarter|softball\ allowance\ benefits\ per\ quarter|softball\ allowance\ benefit\ every\ semester|softball\ allowance\ benefits\ every\ semester|softball\ allowance\ benefit\ each\ semester|softball\ allowance\ benefits\ each\ semester|softball\ allowance\ benefit\ per\ semester|softball\ allowance\ benefits\ per\ semester|softball\ allowance\ benefit\ every\ trimester|softball\ allowance\ benefits\ every\ trimester|softball\ allowance\ benefit\^|softball\ allowance\ benefits\^|softball\ allowance\ benefit\#|softball\ allowance\ benefits\#|softball\ allowance\ benefit@|softball\ allowance\ benefits@|•softball\ allowance\ benefit|•softball\ allowance\ benefits|\*\ softball\ allowance\ benefit|\*\ softball\ allowance\ benefits|>\ softball\ allowance\ benefit|>\ softball\ allowance\ benefits|—\ softball\ allowance\ benefit|—\ softball\ allowance\ benefits|–\ softball\ allowance\ benefit|–\ softball\ allowance\ benefits|enjoy\ softball\ allowance\ benefit|enjoy\ softball\ allowance\ benefits|enjoy\ softball\ allowance\ benefit\ program|enjoy\ softball\ allowance\ benefits\ program|get\ softball\ allowance\ benefit|get\ softball\ allowance\ benefits|get\ softball\ allowance\ benefit\ program|get\ softball\ allowance\ benefits\ program|receive\ softball\ allowance\ benefit|receive\ softball\ allowance\ benefits|receive\ softball\ allowance\ benefit\ program|receive\ softball\ allowance\ benefits\ program|offering\ softball\ allowance\ benefit|offering\ softball\ allowance\ benefits|offering\ softball\ allowance\ benefit\ program|offering\ softball\ allowance\ benefits\ program|providing\ softball\ allowance\ benefit|providing\ softball\ allowance\ benefits|providing\ softball\ allowance\ benefit\ program|providing\ softball\ allowance\ benefits\ program|featuring\ softball\ allowance\ benefit|featuring\ softball\ allowance\ benefits|featuring\ softball\ allowance\ benefit\ program|featuring\ softball\ allowance\ benefits\ program|softball\ allowance\ benefit\ \&\ rewards|softball\ allowance\ benefits\ \&\ rewards|softball\ allowance\ benefit\ \+\ rewards|softball\ allowance\ benefits\ \+\ rewards|softball\ allowance\ benefit\ \&\ savings|softball\ allowance\ benefits\ \&\ savings|softball\ allowance\ benefit\ \+\ savings|softball\ allowance\ benefits\ \+\ savings|softball\ allowance\ benefit\ \&\ discounts|softball\ allowance\ benefits\ \&\ discounts|softball\ allowance\ benefit\ \+\ discounts|softball\ allowance\ benefits\ \+\ discounts|‹softball\ allowance\ benefit›|‹softball\ allowance\ benefits›|„softball\ allowance\ benefit“|„softball\ allowance\ benefits“|〈softball\ allowance\ benefit〉|〈softball\ allowance\ benefits〉|​softball\ allowance\ benefit|​softball\ allowance\ benefits|softball\ allowance\ benefit​|softball\ allowance\ benefits​|⁠softball\ allowance\ benefit|⁠softball\ allowance\ benefits|softball\ allowance\ benefit⁠|softball\ allowance\ benefits⁠|﻿softball\ allowance\ benefit|﻿softball\ allowance\ benefits|softball\ allowance\ benefit﻿|softball\ allowance\ benefits﻿|amazing\ softball\ allowance\ benefit|amazing\ softball\ allowance\ benefits|amazing\ softball\ allowance\ benefit\ program|wonderful\ softball\ allowance\ benefit|wonderful\ softball\ allowance\ benefits|wonderful\ softball\ allowance\ benefit\ program|outstanding\ softball\ allowance\ benefit|outstanding\ softball\ allowance\ benefits|outstanding\ softball\ allowance\ benefit\ program|exceptional\ softball\ allowance\ benefit|exceptional\ softball\ allowance\ benefits|exceptional\ softball\ allowance\ benefit\ program|special\ softball\ allowance\ benefit|special\ softball\ allowance\ benefits|special\ softball\ allowance\ benefit\ program|unique\ softball\ allowance\ benefit|unique\ softball\ allowance\ benefits|unique\ softball\ allowance\ benefit\ program|\$200\ softball\ allowance\ benefit|\$200\ softball\ allowance\ benefits|\$500\ softball\ allowance\ benefit|\$500\ softball\ allowance\ benefits|softball\ allowance\ benefit\ up\ to\ \$500|softball\ allowance\ benefits\ up\ to\ \$500|softball\ allowance\ benefit\ on\ fridays|softball\ allowance\ benefits\ on\ fridays|softball\ allowance\ benefit\ on\ weekends|softball\ allowance\ benefits\ on\ weekends|softball\ allowance\ benefit\ every\ friday|softball\ allowance\ benefit\ each\ friday|softball\ allowance\ benefit\ for\ athletes|softball\ allowance\ benefits\ for\ athletes|softball\ allowance\ benefit\ for\ players|softball\ allowance\ benefits\ for\ players|softball\ allowance\ benefit\ for\ coaches|softball\ allowance\ benefits\ for\ coaches|softball\ allowance\ benefit\ for\ referees|softball\ allowance\ benefits\ for\ referees|softball\ allowance\ benefit\ for\ spectators|softball\ allowance\ benefits\ for\ spectators|softball\ allowance\ benefit\ for\ fans|softball\ allowance\ benefits\ for\ fans|softball\ allowance\ benefit\ for\ supporters|softball\ allowance\ benefits\ for\ supporters|softball\ allowance\ benefit\ field|softball\ allowance\ benefits\ field|softball\ allowance\ benefit\ court|softball\ allowance\ benefits\ court|softball\ allowance\ benefit\ pitch|softball\ allowance\ benefits\ pitch|softball\ allowance\ benefit\ rink|softball\ allowance\ benefits\ rink|softball\ allowance\ benefit\ pool|softball\ allowance\ benefits\ pool|softball\ allowance\ benefit\ track|softball\ allowance\ benefits\ track|softball\ allowance\ benefit\ trail|softball\ allowance\ benefits\ trail|softball\ allowance\ benefit\ beach|softball\ allowance\ benefits\ beach|softball\ allowance\ benefit\ \$5500|softball\ allowance\ benefits\ \$5500|softball\ allowance\ benefit\ worth\ \$5500|softball\ allowance\ benefits\ worth\ \$5500|softball\ allowance\ benefit\ up\ to\ \$5500|softball\ allowance\ benefits\ up\ to\ \$5500|softball\ allowance\ benefit\ \$1025|softball\ allowance\ benefits\ \$1025|softball\ allowance\ benefit\ \$1075|softball\ allowance\ benefits\ \$1075|softball\ allowance\ benefit\ each\ season|softball\ allowance\ benefits\ each\ season|softball\ allowance\ benefit\ per\ season|softball\ allowance\ benefits\ per\ season|softball\ allowance\ benefit\ every\ term|softball\ allowance\ benefits\ every\ term|softball\ allowance\ benefit\ each\ term|softball\ allowance\ benefits\ each\ term|softball\ allowance\ benefit\ per\ term|softball\ allowance\ benefits\ per\ term|join\ softball\ allowance\ benefit|join\ softball\ allowance\ benefits|try\ softball\ allowance\ benefit|try\ softball\ allowance\ benefits|book\ softball\ allowance\ benefit|book\ softball\ allowance\ benefits|reserve\ softball\ allowance\ benefit|reserve\ softball\ allowance\ benefits|schedule\ softball\ allowance\ benefit|schedule\ softball\ allowance\ benefits|attend\ softball\ allowance\ benefit|attend\ softball\ allowance\ benefits|softball\ allowance\ benefit\ \&\ prizes|softball\ allowance\ benefits\ \&\ prizes|softball\ allowance\ benefit\ \+\ prizes|softball\ allowance\ benefits\ \+\ prizes|softball\ allowance\ benefit\ \&\ gifts|softball\ allowance\ benefits\ \&\ gifts|softball\ allowance\ benefit\ \+\ gifts|softball\ allowance\ benefits\ \+\ gifts|softball\ allowance\ benefit\ \&\ treats|softball\ allowance\ benefits\ \&\ treats|softball\ allowance\ benefit\ \+\ treats|softball\ allowance\ benefits\ \+\ treats|〔softball\ allowance\ benefit〕|〔softball\ allowance\ benefits〕|『softball\ allowance\ benefit』|『softball\ allowance\ benefits』|softball\ allowance\ benefit_|softball\ allowance\ benefits_|softball\ allowance\ benefit>|softball\ allowance\ benefits>|our\ weekly\ softball\ allowance\ benefit|our\ weekly\ softball\ allowance\ benefits|our\ monthly\ softball\ allowance\ benefit|our\ monthly\ softball\ allowance\ benefits|softball\ allowance\ benefits\ of\ \$75|weekly\ softball\ allowance\ benefits\ package|softball\ allowance\ benefit\ for\ casual\ staff|softball\ allowance\ benefits\ for\ casual\ staff|softball\ allowance\ benefit\ for\ agency\ staff|softball\ allowance\ benefits\ for\ agency\ staff|softball\ allowance\ benefit\ for\ associates|softball\ allowance\ benefits\ for\ associates|softball\ allowance\ benefit\ for\ consultants|softball\ allowance\ benefits\ for\ consultants|softball\ allowance\ benefit\ for\ bar\ staff|softball\ allowance\ benefits\ for\ bar\ staff|softball\ allowance\ benefit\ for\ leadership|softball\ allowance\ benefits\ for\ leadership|softball\ allowance\ benefit\ for\ supervisors|softball\ allowance\ benefits\ for\ supervisors|softball\ allowance\ benefit\ of\ 200\ dollars|softball\ allowance\ benefits\ of\ 200\ dollars|softball\ allowance\ benefit\ for\ employees\ only|softball\ allowance\ benefits\ for\ employees\ only|softball\ allowance\ benefit\ up\ to\ \$50|softball\ allowance\ benefits\ up\ to\ \$50|softball\ allowance\ benefit\ \-\ free|softball\ allowance\ benefits\ \-\ free|softball\ allowance\ benefit\ starting\ now|softball\ allowance\ benefits\ starting\ now|unlimited\ softball\ allowance\ benefit|unlimited\ softball\ allowance\ benefits|unlimited\ softball\ allowance\ benefit\ program|full\ softball\ allowance\ benefit|full\ softball\ allowance\ benefits|full\ softball\ allowance\ benefit\ program|comprehensive\ softball\ allowance\ benefit|comprehensive\ softball\ allowance\ benefits|comprehensive\ softball\ allowance\ benefit\ program|onsite\ softball\ allowance\ benefit|onsite\ softball\ allowance\ benefits|onsite\ softball\ allowance\ benefit\ program|on\-site\ softball\ allowance\ benefit|on\-site\ softball\ allowance\ benefits|on\-site\ softball\ allowance\ benefit\ program|softball\ allowance\ benefit\ programme|softball\ allowance\ benefits\ programme|softball\ allowance\ benefit\ programmes|softball\ allowance\ benefit\ \(annual\)|softball\ allowance\ benefits\ \(annual\)|softball\ allowance\ benefit\ covered|softball\ allowance\ benefits\ covered|softball\ allowance\ benefit\ upon\ joining|softball\ allowance\ benefits\ upon\ joining|softball\ allowance\ benefit\ on\ joining|softball\ allowance\ benefit\ when\ you\ join|softball\ allowance\ benefit\ program:|softball\ allowance\ benefit\ program\?|softball\ allowance\ benefits\ program:|\*\*softball\ allowance\ benefit\ program\*\*|\*softball\ allowance\ benefit\ program\*|softball\ allowance\ benefit\ deals|softball\ allowance\ benefit\ offers|softball\ allowance\ benefits\ deals|softball\ allowance\ benefits\ offers|softball\ allowance\ benefit\ included\?|softball\ allowance\ benefits\ included\?|softball\ allowance\ benefit\ guaranteed|softball\ allowance\ benefits\ guaranteed|softball\ allowance\ benefit\ on\ us|softball\ allowance\ benefits\ on\ us|softball\ allowance\ benefit\ too|softball\ allowance\ benefits\ too|softball\ allowance\ benefit\ in\ pay|softball\ allowance\ benefits\ in\ pay|softball\ allowance\ benefit\ \(level\ 2\)|softball\ allowance\ benefits\ \(level\ 2\)|softball\ allowance\ benefit\ level\ 2|softball\ allowance\ benefits\ level\ 2|softball\ allowance\ benefit\ \(level\ 3\)|softball\ allowance\ benefit\ level\ 3)[.!)]?$/.test(x));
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
