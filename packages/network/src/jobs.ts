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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ provided\ benefit|wiffleball\ voucher\ allowance\ benefit|wiffleball\ voucher\ stipend\ benefit|wiffleball\ voucher\ coverage\ benefit|wiffleball\ voucher\ perk\ benefit\ program|wiffleball\ voucher\ benefit\ provided|employee\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ included|wiffleball\ voucher\ benefit\ package|includes\ wiffleball\ voucher\ benefit|free\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\-program|wiffleball\-voucher\ benefit\-program|wiffleball\ voucher\ benefit\ plan|wiffleball\ voucher\ benefit\ offered|wiffleball\ voucher\ benefits\ program|wiffleball\ voucher\-benefit|wiffleball\-voucher\ benefit|wiffleball\-voucher\-benefit|wiffleball\ voucher\-benefit\ program|wiffleball\ voucher\ benefits\ package|employee\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefits\ included|wiffleball\-voucher\ benefits|wiffleball\ voucher\ benefits\ plan|wiffleball\ voucher\ benefits\ offered|includes\ wiffleball\ voucher\ benefits|free\ wiffleball\ voucher\ benefits|a\ wiffleball\ voucher\ benefit|the\ wiffleball\ voucher\ benefit|\(wiffleball\ voucher\ benefit\)|wiffleball\ voucher\ benefit\?|wiffleball\ voucher\ benefit:|wiffleball–voucher\ benefit|a\ wiffleball\ voucher\ benefits|the\ wiffleball\ voucher\ benefits|free\ wiffleball\ voucher\ benefits\ program|free\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ available|wiffleball\ voucher\ benefits\ available|our\ wiffleball\ voucher\ benefit|with\ wiffleball\ voucher\ benefit|wiffleball\ voucher–benefit|wiffleball\ voucher\ benefit\ for\ employees|wiffleball\ voucher\ benefit\ for\ staff|wiffleball\ voucher\ benefits\ for\ staff|wiffleball\ voucher\ benefit\ for\ all\ staff|wiffleball—voucher\ benefit|wiffleball\ voucher—benefit|wiffleball—voucher\ benefits|wiffleball\ voucher—benefits|wiffleball–voucher\ benefits|wiffleball\ voucher–benefits|wiffleball\ voucher\-benefits|wiffleball\-voucher\-benefits|wiffleball\ voucher\-benefits\ program|wiffleball\-voucher\ benefits\ program|wiffleball\ voucher\ benefit\ for\ all\ employees|wiffleball\ voucher\ benefits\ for\ all\ employees|wiffleball\-voucher\ benefit\ program|wiffleball\-voucher\ benefit\ plan|wiffleball\-voucher\ benefits\ plan|wiffleball\ voucher\ benefit\ programs|wiffleball\ voucher\ benefits\ programs|wiffleball\ voucher\ benefits\-program|wiffleball–voucher\ benefit\ program|wiffleball—voucher\ benefit\ program|a\ wiffleball\ voucher\ benefit\ program|the\ wiffleball\ voucher\ benefit\ program|a\ wiffleball\ voucher\ benefits\ program|wiffleball–voucher–benefit|wiffleball–voucher–benefits|wiffleball—voucher—benefit|wiffleball\ voucher\ benefit\ for\ team|wiffleball\ voucher\ benefits\ for\ team|wiffleball\ voucher\ benefit\ for\ the\ team|wiffleball\ voucher\ benefits\ for\ the\ team|including\ wiffleball\ voucher\ benefit|including\ wiffleball\ voucher\ benefits|includes\ a\ wiffleball\ voucher\ benefit|includes\ the\ wiffleball\ voucher\ benefit|including\ a\ wiffleball\ voucher\ benefit|including\ the\ wiffleball\ voucher\ benefit|your\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ packages|wiffleball\ voucher\ benefit\ plans|wiffleball\ voucher\ benefits\ packages|wiffleball\ voucher\ benefits\ plans|wiffleball\ voucher\ benefit\ for\ everyone|wiffleball\ voucher\ benefits\ for\ everyone|wiffleball\ voucher\ benefit\ for\ members|wiffleball\ voucher\ benefit\ for\ workers|wiffleball—voucher—benefits|wiffleball\ voucher\ benefit\ for\ teammates|wiffleball\ voucher\ benefits\ for\ workers|wiffleball\ voucher\ benefit\ for\ personnel|wiffleball\ voucher\ benefit\ program\ for\ employees|wiffleball\ voucher\ benefits\ program\ for\ employees|wiffleball\ voucher\ benefit\ plan\ for\ staff|wiffleball\ voucher\ benefits\ plan\ for\ staff|wiffleball\ voucher\ benefit\ program\ for\ staff|wiffleball\ voucher\ benefit\ plan\ for\ employees|wiffleball\ voucher\ benefits\ program\ for\ staff|wiffleball\ voucher\ benefits\ plan\ for\ employees|wiffleball\ voucher\ benefit\ for\ our\ staff|wiffleball\ voucher\ benefits\ for\ our\ staff|wiffleball\ voucher\ benefit\ for\ our\ team|wiffleball\ voucher\ benefits\ for\ our\ team|wiffleball\ voucher\ benefit\ for\ our\ employees|employee\ wiffleball\ voucher\ benefit\ program|employee\ wiffleball\ voucher\ benefits\ program|employee\ wiffleball\ voucher\ benefit\ plan|employees\ wiffleball\ voucher\ benefit\ program|staff\ wiffleball\ voucher\ benefit\ program|monthly\ wiffleball\ voucher\ benefit|monthly\ wiffleball\ voucher\ benefits|monthly\ wiffleball\ voucher\ benefit\ program|monthly\ wiffleball\ voucher\ benefits\ program|monthly\ wiffleball\ voucher\ benefit\ plan|monthly\ wiffleball\ voucher\ benefits\ plan|free\ wiffleball\ voucher\ benefit\ plan|free\ wiffleball\ voucher\ benefits\ plan|wiffleball\ voucher\ benefit\ plan\ provided|wiffleball\ voucher\ benefits\ plan\ provided|wiffleball\ voucher\ benefit\ program\ provided|wiffleball\ voucher\ benefit\ package\ provided|our\ wiffleball\ voucher\ benefits|wiffleball\-voucher\ benefit\ for\ staff|wiffleball\-voucher\ benefits\ for\ staff|wiffleball\-voucher\ benefit\ for\ employees|wiffleball\-voucher\ benefit\ for\ team|wiffleball\-voucher\ benefit\ for\ all\ employees|wiffleball\-voucher\ benefit\ for\ all\ staff|wiffleball\ voucher\ benefit\ for\ contractors|wiffleball\ voucher\ benefits\ for\ contractors|wiffleball\ voucher\ benefit\ scheme|wiffleball\ voucher\ benefits\ scheme|a\ wiffleball\-voucher\-benefit|a\ wiffleball\-voucher\ benefit|a\ wiffleball\ voucher\-benefit|the\ wiffleball\-voucher\-benefit|the\ wiffleball\-voucher\ benefits|the\ wiffleball\ voucher\-benefits|the\ wiffleball\-voucher\-benefits|wiffleball\-voucher\ benefits\ programs|wiffleball\-voucher\-benefits\ programs|wiffleball\ voucher\-benefits\ programs|annual\ wiffleball\ voucher\ benefit|annual\ wiffleball\ voucher\ benefits|annual\ wiffleball\ voucher\ benefit\ program|annual\ wiffleball\ voucher\ benefit\ plan|wiffleball\ voucher\ benefit\ for\ interns|wiffleball\ voucher\ benefits\ for\ interns|wiffleball\ voucher\ benefit\ program\ for\ interns|generous\ wiffleball\ voucher\ benefit|generous\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ for\ you|wiffleball\ voucher\ benefits\ for\ you|with\ a\ wiffleball\ voucher\ benefit|with\ a\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ program\ for\ team|wiffleball\ voucher\ benefits\ program\ for\ team|wiffleball\ voucher\ benefit\ plan\ for\ team|wiffleball\ voucher\ benefits\ plan\ for\ team|wiffleball\ voucher\ benefit\ program\ for\ the\ team|wiffleball\ voucher\ benefit\ plan\ for\ the\ team|wiffleball\ voucher\ benefit\ program\ for\ our\ team|wiffleball\ voucher\ benefit\ plan\ for\ our\ team|wiffleball\ voucher\ benefit\ package\ for\ team|wiffleball\ voucher\ benefits\ package\ for\ team|wiffleball\ voucher\ benefit\ programs\ for\ team|wiffleball\ voucher\ benefit\ plans\ for\ team|wiffleball\ voucher\ benefit\ for\ new\ hires|wiffleball\ voucher\ benefits\ for\ new\ hires|wiffleball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ wiffleball\ voucher\ benefit|quarterly\ wiffleball\ voucher\ benefits|quarterly\ wiffleball\ voucher\ benefit\ program|quarterly\ wiffleball\ voucher\ benefit\ plan|wiffleball\ vouchers\ benefit|wiffleball\ vouchers\ benefits|wiffleball\ voucher\ benefit\ monthly|wiffleball\ voucher\ benefits\ monthly|wellness\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\.\.\.|wiffleball\ voucher\ benefit\ program\ for\ all\ employees|wiffleball\ voucher\ benefit\ plan\ for\ all\ staff|wiffleball\ voucher\ benefit\ package\ for\ employees|wiffleball\ voucher\ benefit\ program\ for\ contractors|wiffleball\ voucher\ benefit\ scheme\ for\ employees|wiffleball\ voucher\ benefit\ for\ all\ team\ members|wiffleball\ voucher\ benefit\ available\ for\ employees|wiffleball\ voucher\ benefit\ included\ for\ staff|wiffleball\ voucher\ benefit\ stipend|wiffleball\ voucher\ benefit\ of\ \$100|wiffleball\ voucher\ benefits\ program\ for\ all\ employees|wiffleball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ wiffleball\ voucher\ benefit|free\ monthly\ wiffleball\ voucher\ benefits|monthly\ free\ wiffleball\ voucher\ benefit|free\ weekly\ wiffleball\ voucher\ benefit|free\ annual\ wiffleball\ voucher\ benefit|weekly\ wiffleball\ voucher\ benefit|weekly\ wiffleball\ voucher\ benefits|daily\ wiffleball\ voucher\ benefit|daily\ wiffleball\ voucher\ benefits|generous\ wiffleball\ voucher\ benefit\ program|generous\ wiffleball\ voucher\ benefits\ program|generous\ wiffleball\ voucher\ benefit\ plan|generous\ wiffleball\ voucher\ benefit\ package|monthly\ wiffleball\ voucher\ benefit\ package|monthly\ wiffleball\ voucher\ benefits\ package|annual\ wiffleball\ voucher\ benefit\ package|quarterly\ wiffleball\ voucher\ benefit\ package|weekly\ wiffleball\ voucher\ benefit\ package|monthly\ wiffleball\ voucher\ stipend\ benefit|wiffleball\ voucher\ benefit\ entitlement|wiffleball\ voucher\ benefits\ entitlement|wiffleball\ voucher\ benefit\ offer|wiffleball\ voucher\ benefits\ offer|wiffleball\ voucher\ benefit\ perk|wiffleball\ voucher\ benefits\ perk|wiffleball\ voucher\ benefit\ available\ for\ staff|wiffleball\ voucher\ benefit\ \(included\)|wiffleball\ voucher\ benefits\ \(included\)|free\ wiffleball\ voucher\ benefit\ for\ staff|free\ wiffleball\ voucher\ benefits\ for\ staff|free\ wiffleball\ voucher\ benefit\ for\ employees|free\ wiffleball\ voucher\ benefits\ for\ employees|free\ wiffleball\ voucher\ benefit\ for\ team|free\ wiffleball\ voucher\ benefit\ for\ all\ staff|free\ wiffleball\ voucher\ benefit\ for\ our\ staff|free\ wiffleball\ voucher\ benefit\ for\ our\ team|our\ wiffleball\ voucher\ benefit\ program|our\ wiffleball\ voucher\ benefits\ program|our\ wiffleball\ voucher\ benefit\ plan|our\ wiffleball\ voucher\ benefits\ plan|our\ wiffleball\ voucher\ benefit\ package|our\ wiffleball\ voucher\ benefits\ package|your\ wiffleball\ voucher\ benefit\ program|your\ wiffleball\ voucher\ benefit\ plan|wiffleball\ voucher\ benefit\ for\ remote\ staff|wiffleball\ voucher\ benefits\ for\ remote\ staff|wiffleball\ voucher\ benefit\ for\ remote\ employees|wiffleball\ voucher\ benefits\ for\ remote\ employees|wiffleball\ voucher\ benefit\ for\ remote\ team|wiffleball\ voucher\ benefit\ for\ remote\ workers|wiffleball\ voucher\ benefit\ for\ remote\ team\ members|remote\ wiffleball\ voucher\ benefit|remote\ wiffleball\ voucher\ benefits|remote\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ for\ hybrid\ staff|wiffleball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ for\ on\-site\ staff|staff\ wiffleball\ voucher\ benefit|staff\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ schemes|wiffleball\ voucher\ benefits\ schemes|wiffleball\ voucher\ benefit\ of\ \$50|wiffleball\ voucher\ benefits\ of\ \$50|wiffleball\ voucher\ benefit\ of\ \$25|wiffleball\ voucher\ benefit\ of\ \$200|monthly\ free\ wiffleball\ voucher\ benefits|free\ monthly\ wiffleball\ voucher\ benefit\ program|with\ wiffleball\ voucher\ benefits|with\ the\ wiffleball\ voucher\ benefit|with\ the\ wiffleball\ voucher\ benefits|our\ wiffleball\ voucher\ benefit\ for\ staff|our\ wiffleball\ voucher\ benefits\ for\ staff|our\ wiffleball\ voucher\ benefit\ for\ employees|our\ wiffleball\ voucher\ benefit\ for\ team|your\ wiffleball\ voucher\ benefit\ for\ staff|wiffleball\ voucher\ benefits\ provided|wiffleball\ voucher\ benefit\ provided\ for\ staff|weekly\ wiffleball\ voucher\ benefit\ program|weekly\ wiffleball\ voucher\ benefits\ program|weekly\ wiffleball\ voucher\ benefit\ plan|daily\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ for\ part\-timers|wiffleball\ voucher\ benefits\ for\ part\-timers|wiffleball\ voucher\ benefit\ for\ part\-time\ staff|wiffleball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ wiffleball\ voucher\ benefit|complimentary\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ for\ vendors|wiffleball\ voucher\ benefits\ for\ vendors|wiffleball\ voucher\ benefit\ onsite|wiffleball\ voucher\ benefits\ onsite|wiffleball\ voucher\ benefit\ on\-site|wiffleball\ voucher\ benefit\ for\ seasonal\ staff|wiffleball\ voucher\ benefits\ for\ seasonal\ staff|wiffleball\ voucher\ benefit\ for\ temporary\ staff|wiffleball\ voucher\ benefits\ for\ temporary\ staff|wiffleball\ voucher\ benefit\ for\ contract\ staff|wiffleball\ voucher\ benefits\ for\ contract\ staff|wiffleball\ voucher\ benefits\ for\ on\-site\ staff|wiffleball\ voucher\ benefits\ for\ on\-site\ employees|wiffleball\ voucher\ benefits\ for\ hybrid\ staff|wiffleball\ voucher\ benefits\ for\ hybrid\ employees|wiffleball\ voucher\ benefit\ for\ hybrid\ team|wiffleball\ voucher\ benefits\ for\ hybrid\ team|wiffleball\ voucher\ benefits\ for\ remote\ workers|wiffleball\ voucher\ benefit\ for\ on\-site\ team|wiffleball\ voucher\ benefits\ for\ on\-site\ team|wiffleball\ voucher\ benefit\ for\ on\-site\ workers|wiffleball\ voucher\ benefits\ for\ on\-site\ workers|wiffleball\ voucher\ benefit\ included\ for\ everyone|wiffleball\ voucher\ benefits\ included\ for\ everyone|wiffleball\ voucher\ benefit\ \(free\)|wiffleball\ voucher\ benefits\ \(free\)|wiffleball\ voucher\ benefit\ for\ seasonal\ employees|wiffleball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ wiffleball\ voucher\ benefit|temporary\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ for\ seasonal\ workers|wiffleball\ voucher\ benefits\ for\ seasonal\ workers|wiffleball\ voucher\ benefit\ for\ contract\ workers|wiffleball\ voucher\ benefits\ for\ contract\ workers|wiffleball\ voucher\ benefit\ for\ hybrid\ workers|wiffleball\ voucher\ benefits\ for\ hybrid\ workers|wiffleball\ voucher\ benefit\ for\ all\ workers|wiffleball\ voucher\ benefits\ for\ all\ workers|wiffleball\ voucher\ benefit\ options|wiffleball\ voucher\ benefits\ options|wiffleball\ voucher\ benefit\ option|wiffleball\ voucher\ benefit\ for\ volunteers|wiffleball\ voucher\ benefits\ for\ volunteers|wiffleball\ voucher\ benefits\?|wiffleball\ voucher\ benefits:|wiffleball\ voucher\ benefits\.|wiffleball\ voucher\ benefits!|wiffleball\ voucher\ benefits\)|wiffleball\ voucher\ benefit\ included\ for\ all|employees\ wiffleball\ voucher\ benefit|employees\ wiffleball\ voucher\ benefits|a\ wiffleball\ voucher\ benefit\ for\ employees|a\ wiffleball\ voucher\ benefit\ for\ staff|the\ wiffleball\ voucher\ benefit\ for\ employees|the\ wiffleball\ voucher\ benefit\ for\ staff|wiffleball\ voucher\ benefit\ for\ the\ whole\ team|wiffleball\ voucher\ benefits\ for\ the\ whole\ team|wiffleball\ voucher\ benefit\ for\ everybody|wiffleball\ voucher\ benefits\ for\ everybody|paid\ wiffleball\ voucher\ benefit|paid\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ reimbursement|wiffleball\ voucher\ benefits\ reimbursement|wiffleball\ voucher\ benefit\ for\ new\ staff|wiffleball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ wiffleball\ voucher\ benefit|includes\ generous\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ for\ new\ employees|wiffleball\ voucher\ benefits\ for\ new\ employees|wiffleball\ voucher\ benefit\ for\ all|wiffleball\ voucher\ benefits\ for\ all|wiffleball\ voucher\ benefit\ for\ the\ staff|wiffleball\ voucher\ benefits\ for\ the\ staff|wiffleball\ voucher\ benefit\ for\ the\ employees|wiffleball\ voucher\ benefits\ for\ the\ employees|wiffleball\ voucher\ benefit\ for\ people|wiffleball\ voucher\ benefits\ for\ people|wiffleball\ voucher\ benefit\ for\ the\ office|wiffleball\ voucher\ benefits\ for\ the\ office|offers\ wiffleball\ voucher\ benefit|offers\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ at\ no\ cost|wiffleball\ voucher\ benefits\ at\ no\ cost|wiffleball\ voucher\ benefit\ annually|wiffleball\ voucher\ benefits\ annually|wiffleball\ voucher\ benefit\ yearly|wiffleball\ voucher\ benefits\ yearly|wiffleball\ voucher\ benefit\ for\ staff\ members|wiffleball\ voucher\ benefits\ for\ staff\ members|wiffleball\ voucher\ benefit\ of\ \$75|wiffleball\ voucher\ benefit\ of\ \$150|wiffleball\ voucher\ benefit\ of\ \$1000|yearly\ wiffleball\ voucher\ benefit|yearly\ wiffleball\ voucher\ benefits|we\ offer\ a\ wiffleball\ voucher\ benefit|we\ offer\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ applies|wiffleball\ voucher\ benefits\ apply|wiffleball\ voucher\ benefit\ eligibility|wiffleball\ voucher\ benefits\ eligibility|wiffleball\ voucher\ benefit\ for\ freelancers|wiffleball\ voucher\ benefits\ for\ freelancers|wiffleball\ voucher\ benefit\ for\ gig\ workers|wiffleball\ voucher\ benefit\ for\ shift\ workers|wiffleball\ voucher\ benefit\ for\ night\ staff|wiffleball\ voucher\ benefit\ for\ weekend\ staff|wiffleball\ voucher\ benefit\ for\ hourly\ staff|wiffleball\ voucher\ benefit\ for\ managers|wiffleball\ voucher\ benefit\ for\ directors|wiffleball\ voucher\ benefit\ for\ drivers|wiffleball\ voucher\ benefit\ for\ nurses|wiffleball\ voucher\ benefit\ for\ trainees|wiffleball\ voucher\ benefit\ for\ part\-time\ workers|wiffleball\ voucher\ benefits\ for\ part\-time\ workers|wiffleball\ voucher\ benefit\ for\ full\-time\ workers|wiffleball\ voucher\ benefits\ for\ full\-time\ workers|wiffleball\ voucher\ benefit\ for\ our\ contractors|wiffleball\ voucher\ benefits\ for\ our\ contractors|wiffleball\ voucher\ benefit\ of\ \$250|wiffleball\ voucher\ benefit\ of\ \$300|wiffleball\ voucher\ benefit\ worth\ \$100|wiffleball\ voucher\ benefit\ worth\ \$500|wiffleball\ voucher\ benefit\ up\ to\ \$100|wiffleball\ voucher\ benefits\ up\ to\ \$100|wiffleball\ voucher\ benefit\ \(monthly\)|wiffleball\ voucher\ benefits\ \(monthly\)|wiffleball\ voucher\ benefit\ \(remote\)|wiffleball\ voucher\ benefit\ \(for\ employees\)|wiffleball\ voucher\ benefit\ subsidy|wiffleball\ voucher\ benefit\ discount|wiffleball\ voucher\ benefit\ voucher|subsidized\ wiffleball\ voucher\ benefit|subsidized\ wiffleball\ voucher\ benefits|company\ wiffleball\ voucher\ benefit|company\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ –\ program|wiffleball\ voucher\ benefit\ –\ included|wiffleball\ voucher\ benefit!!|wiffleball\ voucher\ benefits!!|wiffleball\ voucher\ benefit!\?|wiffleball\ voucher\ benefit\ for\ students|wiffleball\ voucher\ benefits\ for\ students|wiffleball\ voucher\ benefit\ for\ learners|wiffleball\ voucher\ benefits\ for\ learners|wiffleball\ voucher\ benefit\ for\ pupils|wiffleball\ voucher\ benefit\ for\ teachers|wiffleball\ voucher\ benefit\ for\ parents|wiffleball\ voucher\ benefit\ for\ graduates|wiffleball\ voucher\ benefit\ for\ alumni|wiffleball\ voucher\ benefit\ for\ a\ student|student\ wiffleball\ voucher\ benefit|student\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ credit|wiffleball\ voucher\ benefits\ credit|wiffleball\ voucher\ benefit\ credits|wiffleball\ voucher\ benefit\ worth\ \$250|wiffleball\ voucher\ benefits\ worth\ \$250|wiffleball\ voucher\ benefit\ worth\ \$50|wiffleball\ voucher\ benefit\ worth\ \$200|wiffleball\ voucher\ benefit\ worth\ \$75|wiffleball\ voucher\ benefit\ worth\ \$150|wiffleball\ voucher\ benefit\ of\ \$500|wiffleball\ voucher\ benefits\ of\ \$500|wiffleball\ voucher\ benefit\ up\ to\ \$250|wiffleball\ voucher\ benefits\ up\ to\ \$250|wiffleball\ voucher\ benefit\ allowance|wiffleball\ voucher\ benefits\ allowance|wiffleball\ voucher\ benefit\ cashback|wiffleball\ voucher\ benefit\ rebate|wiffleball\ voucher\ benefit\ refund|wiffleball\ voucher\ benefit\-programs|wiffleball\ voucher\ benefits\-programs|wiffleball\ voucher\ benefit\-plans|wiffleball\ voucher\ benefit\-packages|wiffleball\ voucher\ benefit–program|wiffleball\ voucher\ benefit–programs|wiffleball\ voucher\ benefit–plan|wiffleball\ voucher\ benefit–plans|wiffleball\ voucher\ benefit–package|wiffleball\ voucher\ benefit–packages|wiffleball\ voucher\ benefits–program|wiffleball\ voucher\ benefits–programs|wiffleball\ voucher\ benefit—program|wiffleball\ voucher\ benefit—programs|wiffleball\ voucher\ benefit—plan|wiffleball\ voucher\ benefit—package|wiffleball\ voucher\ benefit\ \(staff\)|wiffleball\ voucher\ benefits\ \(staff\)|wiffleball\ voucher\ benefit\ \(employees\)|wiffleball\ voucher\ benefit\ \(team\)|wiffleball\ voucher\ benefit\ \(all\ staff\)|wiffleball\ voucher\ benefit\ \(everyone\)|wiffleball\ voucher\ benefit\ \(for\ staff\)|no\ wiffleball\ voucher\ benefit|no\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ policy|wiffleball\ voucher\ benefits\ policy|wiffleball\ voucher\ benefit\ policies|wiffleball\ voucher\ benefit\ for\ colleagues|wiffleball\ voucher\ benefits\ for\ colleagues|wiffleball\ voucher\ benefits\ for\ teammates|wiffleball\ voucher\ benefits\ for\ personnel|wiffleball\ voucher\ benefits–plan|wiffleball\ voucher\ benefits–plans|wiffleball\ voucher\ benefits–package|wiffleball\ voucher\ benefits–packages|wiffleball\ voucher\ benefits—program|wiffleball\ voucher\ benefits—programs|wiffleball\ voucher\ benefits—plan|wiffleball\ voucher\ benefits—plans|wiffleball\ voucher\ benefits—package|wiffleball\ voucher\ benefits—packages|wiffleball\ voucher\ benefit—plans|wiffleball\ voucher\ benefit—packages|wiffleball\ voucher\ benefit\-perk|wiffleball\ voucher\ benefit\-perks|wiffleball\ voucher\ benefits\-perk|wiffleball\ voucher\ benefit\-scheme|wiffleball\ voucher\ benefit\-schemes|wiffleball\ voucher\ benefit\-option|wiffleball\ voucher\ benefit\-options|wiffleball\ voucher\ benefit\-policy|wiffleball\ voucher\ benefit\-policies|wiffleball\ voucher\ benefit\-entitlement|wiffleball\ voucher\ benefit\-reimbursement|wiffleball\ voucher\ benefit\-stipend|wiffleball\ voucher\ benefit\-allowance|a\ wiffleball\ voucher\ benefit\ plan|a\ wiffleball\ voucher\ benefit\ plans|a\ wiffleball\ voucher\ benefit\ package|a\ wiffleball\ voucher\ benefit\ packages|a\ wiffleball\ voucher\ benefits\ plan|a\ wiffleball\ voucher\ benefits\ package|a\ wiffleball\ voucher\ benefit\ perk|a\ wiffleball\ voucher\ benefit\ scheme|a\ wiffleball\ voucher\ benefit\ policy|the\ wiffleball\ voucher\ benefit\ plan|the\ wiffleball\ voucher\ benefit\ package|the\ wiffleball\ voucher\ benefits\ plan|the\ wiffleball\ voucher\ benefits\ package|the\ wiffleball\ voucher\ benefit\ perk|the\ wiffleball\ voucher\ benefit\ scheme|wiffleball\ voucher\ benefit\ today|wiffleball\ voucher\ benefits\ today|wiffleball\ voucher\ benefit\ now|wiffleball\ voucher\ benefits\ now|wiffleball\ voucher\ benefit\ plan\ today|wiffleball\ voucher\ benefit\ program\ today|wiffleball\ voucher\ benefit\ of\ \$400|wiffleball\ voucher\ benefits\ of\ \$400|wiffleball\ voucher\ benefit\ worth\ \$400|wiffleball\ voucher\ benefits\ worth\ \$400|wiffleball\ voucher\ benefit\ up\ to\ \$400|wiffleball\ voucher\ benefits\ up\ to\ \$400|wiffleball\ voucher\ benefit\ of\ \$600|wiffleball\ voucher\ benefits\ of\ \$600|wiffleball\ voucher\ benefit\ worth\ \$600|wiffleball\ voucher\ benefits\ worth\ \$600|wiffleball\ voucher\ benefit\ up\ to\ \$600|wiffleball\ voucher\ benefits\ up\ to\ \$600|wiffleball\ voucher\ benefit\ of\ \$800|wiffleball\ voucher\ benefits\ of\ \$800|wiffleball\ voucher\ benefit\ worth\ \$800|wiffleball\ voucher\ benefits\ worth\ \$800|wiffleball\ voucher\ benefit\ up\ to\ \$800|wiffleball\ voucher\ benefits\ up\ to\ \$800|wiffleball\ voucher\ benefit\ for\ dads|wiffleball\ voucher\ benefits\ for\ dads|wiffleball\ voucher\ benefit\ for\ fathers|wiffleball\ voucher\ benefits\ for\ fathers|wiffleball\ voucher\ benefits\ for\ parents|wiffleball\ voucher\ benefit\ for\ crew|wiffleball\ voucher\ benefits\ for\ crew|wiffleball\ voucher\ benefit\ for\ aides|wiffleball\ voucher\ benefits\ for\ aides|wiffleball\ voucher\ benefit\ for\ temps|wiffleball\ voucher\ benefits\ for\ temps|wiffleball\ voucher\ benefit\ for\ helpers|wiffleball\ voucher\ benefits\ for\ helpers|wiffleball\ voucher\ benefit\ for\ apprentices|wiffleball\ voucher\ benefits\ for\ apprentices|wiffleball\ voucher\ benefit\ for\ applicants|wiffleball\ voucher\ benefits\ for\ applicants|wiffleball\ voucher\ benefit\ for\ candidates|wiffleball\ voucher\ benefits\ for\ candidates|wiffleball\ voucher\ benefit\ for\ executives|wiffleball\ voucher\ benefits\ for\ executives|wiffleball\ voucher\ benefit\ bonus|wiffleball\ voucher\ benefits\ bonus|wiffleball\ voucher\ benefit\ grant|wiffleball\ voucher\ benefits\ grant|wiffleball\ voucher\ benefit\ points|wiffleball\ voucher\ benefits\ points|wiffleball\ voucher\ benefit\ reward|wiffleball\ voucher\ benefits\ reward|wiffleball\ voucher\ benefit\ coverage|wiffleball\ voucher\ benefits\ coverage|wiffleball\ voucher\ benefit\ fund|wiffleball\ voucher\ benefits\ fund|wiffleball\ voucher\ benefit\ support|wiffleball\ voucher\ benefits\ support|additional\ wiffleball\ voucher\ benefit|additional\ wiffleball\ voucher\ benefits|extra\ wiffleball\ voucher\ benefit|extra\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ \$400|wiffleball\ voucher\ benefits\ \$400|wiffleball\ voucher\ benefit\ \$600|wiffleball\ voucher\ benefits\ \$600|wiffleball\ voucher\ benefit\ \$800|wiffleball\ voucher\ benefits\ \$800|wiffleball\ voucher\ benefit\ \$900|wiffleball\ voucher\ benefits\ \$900|wiffleball\ voucher\ benefit\ of\ \$900|wiffleball\ voucher\ benefits\ of\ \$900|wiffleball\ voucher\ benefit\ worth\ \$900|wiffleball\ voucher\ benefits\ worth\ \$900|wiffleball\ voucher\ benefit\ up\ to\ \$900|wiffleball\ voucher\ benefits\ up\ to\ \$900|wiffleball\ voucher\ benefit\ for\ moms|wiffleball\ voucher\ benefits\ for\ moms|wiffleball\ voucher\ benefit\ for\ mothers|wiffleball\ voucher\ benefits\ for\ mothers|wiffleball\ voucher\ benefit\ for\ kids|wiffleball\ voucher\ benefits\ for\ kids|wiffleball\ voucher\ benefit\ for\ children|wiffleball\ voucher\ benefits\ for\ children|wiffleball\ voucher\ benefit\ for\ seniors|wiffleball\ voucher\ benefits\ for\ seniors|wiffleball\ voucher\ benefit\ for\ retirees|wiffleball\ voucher\ benefits\ for\ retirees|wiffleball\ voucher\ benefit\ for\ veterans|wiffleball\ voucher\ benefits\ for\ veterans|wiffleball\ voucher\ benefit\ for\ spouses|wiffleball\ voucher\ benefits\ for\ spouses|wiffleball\ voucher\ benefit\ for\ partners|wiffleball\ voucher\ benefits\ for\ partners|wiffleball\ voucher\ benefit\ for\ families|wiffleball\ voucher\ benefits\ for\ families|wiffleball\ voucher\ benefit\ for\ dependents|wiffleball\ voucher\ benefits\ for\ dependents|wiffleball\ voucher\ benefit\ card|wiffleball\ voucher\ benefits\ card|wiffleball\ voucher\ benefit\ pass|wiffleball\ voucher\ benefits\ pass|wiffleball\ voucher\ benefit\ access|wiffleball\ voucher\ benefits\ access|wiffleball\ voucher\ benefit\ entry|wiffleball\ voucher\ benefits\ entry|wiffleball\ voucher\ benefit\ \$1000|wiffleball\ voucher\ benefits\ \$1000|wiffleball\ voucher\ benefit\ worth\ \$1000|wiffleball\ voucher\ benefits\ worth\ \$1000|wiffleball\ voucher\ benefit\ up\ to\ \$1000|wiffleball\ voucher\ benefits\ up\ to\ \$1000|wiffleball\ voucher\ benefit\ \$125|wiffleball\ voucher\ benefits\ \$125|wiffleball\ voucher\ benefit\ \$175|wiffleball\ voucher\ benefits\ \$175|wiffleball\ voucher\ benefit\ for\ grandparents|wiffleball\ voucher\ benefits\ for\ grandparents|wiffleball\ voucher\ benefit\ for\ toddlers|wiffleball\ voucher\ benefits\ for\ toddlers|wiffleball\ voucher\ benefit\ for\ infants|wiffleball\ voucher\ benefits\ for\ infants|wiffleball\ voucher\ benefit\ for\ babies|wiffleball\ voucher\ benefits\ for\ babies|wiffleball\ voucher\ benefit\ for\ teens|wiffleball\ voucher\ benefits\ for\ teens|wiffleball\ voucher\ benefit\ for\ teenagers|wiffleball\ voucher\ benefits\ for\ teenagers|wiffleball\ voucher\ benefit\ for\ adults|wiffleball\ voucher\ benefits\ for\ adults|wiffleball\ voucher\ benefit\ for\ women|wiffleball\ voucher\ benefits\ for\ women|wiffleball\ voucher\ benefit\ for\ men|wiffleball\ voucher\ benefits\ for\ men|wiffleball\ voucher\ benefit\ for\ girls|wiffleball\ voucher\ benefits\ for\ girls|wiffleball\ voucher\ benefit\ for\ boys|wiffleball\ voucher\ benefits\ for\ boys|wiffleball\ voucher\ benefit\ ticket|wiffleball\ voucher\ benefits\ ticket|wiffleball\ voucher\ benefits\ voucher|wiffleball\ voucher\ benefit\ membership|wiffleball\ voucher\ benefits\ membership|wiffleball\ voucher\ benefit\ subscription|wiffleball\ voucher\ benefits\ subscription|wiffleball\ voucher\ benefit\ \$1500|wiffleball\ voucher\ benefits\ \$1500|wiffleball\ voucher\ benefit\ worth\ \$1500|wiffleball\ voucher\ benefits\ worth\ \$1500|wiffleball\ voucher\ benefit\ up\ to\ \$1500|wiffleball\ voucher\ benefits\ up\ to\ \$1500|wiffleball\ voucher\ benefit\ \$225|wiffleball\ voucher\ benefits\ \$225|wiffleball\ voucher\ benefit\ \$275|wiffleball\ voucher\ benefits\ \$275|wiffleball\ voucher\ benefit\ is\ included|wiffleball\ voucher\ benefits\ are\ included|wiffleball\ voucher\ benefit\ is\ provided|wiffleball\ voucher\ benefits\ are\ provided|wiffleball\ voucher\ benefit\ \-\ included|wiffleball\ voucher\ benefits\ \-\ included|wiffleball\ voucher\ benefit\ \-\ provided|wiffleball\ voucher\ benefits\ \-\ provided|a\ monthly\ wiffleball\ voucher\ benefit|a\ monthly\ wiffleball\ voucher\ benefits|the\ monthly\ wiffleball\ voucher\ benefit|wiffleball\ voucher\ benefit\ per\ month|wiffleball\ voucher\ benefits\ per\ month|wiffleball\ voucher\ benefit\ per\ year|wiffleball\ voucher\ benefits\ per\ year|wiffleball\ voucher\ benefit\ \(worth\ \$100\)|wiffleball\ voucher\ benefits\ \(worth\ \$100\)|wiffleball\ voucher\ benefit\ \&\ more|wiffleball\ voucher\ benefits\ \&\ more|wiffleball\ voucher\ benefit\ from\ day\ one|wiffleball\ voucher\ benefits\ from\ day\ one|wiffleball\ voucher\ benefit\ for\ every\ employee|wiffleball\ voucher\ benefits\ for\ every\ employee|wiffleball\ voucher\ benefit\ for\ each\ employee|wiffleball\ voucher\ benefits\ for\ each\ employee|wiffleball\ voucher\ benefit\ for\ every\ worker|wiffleball\ voucher\ benefits\ for\ every\ worker|wiffleball\ voucher\ benefit\ for\ each\ worker|wiffleball\ voucher\ benefits\ for\ each\ worker|wiffleball\ voucher\ benefit\ for\ employee|wiffleball\ voucher\ benefits\ for\ employee|wiffleball\ voucher\ benefit\ for\ worker|wiffleball\ voucher\ benefits\ for\ worker|wiffleball\ voucher\ benefit\ for\ all\ the\ staff|wiffleball\ voucher\ benefits\ for\ all\ the\ staff|wiffleball\ voucher\ benefit\ for\ all\ the\ employees|wiffleball\ voucher\ benefits\ for\ all\ the\ employees|wiffleball\ voucher\ benefit\ perks|wiffleball\ voucher\ benefits\ perks|wiffleball\ voucher\ benefit\ weekly|wiffleball\ voucher\ benefits\ weekly|wiffleball\ voucher\ benefit\ \$700|wiffleball\ voucher\ benefits\ \$700|wiffleball\ voucher\ benefit\ \$500|wiffleball\ voucher\ benefits\ \$500|wiffleball\ voucher\ benefit\ worth\ \$950|wiffleball\ voucher\ benefits\ worth\ \$950|wiffleball\ voucher\ benefit\ worth\ \$700|wiffleball\ voucher\ benefits\ worth\ \$700|wiffleball\ voucher\ benefit\ up\ to\ \$700|wiffleball\ voucher\ benefits\ up\ to\ \$700|wiffleball\ voucher\ benefit\ for\ sons|wiffleball\ voucher\ benefits\ for\ sons|wiffleball\ voucher\ benefit\ for\ daughters|wiffleball\ voucher\ benefits\ for\ daughters|wiffleball\ voucher\ benefit\ for\ siblings|wiffleball\ voucher\ benefits\ for\ siblings|wiffleball\ voucher\ benefit\ for\ brothers|wiffleball\ voucher\ benefits\ for\ brothers|wiffleball\ voucher\ benefit\ for\ sisters|wiffleball\ voucher\ benefits\ for\ sisters|wiffleball\ voucher\ benefit\ for\ husbands|wiffleball\ voucher\ benefits\ for\ husbands|wiffleball\ voucher\ benefit\ for\ wives|wiffleball\ voucher\ benefits\ for\ wives|wiffleball\ voucher\ benefit\ for\ grandchildren|wiffleball\ voucher\ benefits\ for\ grandchildren|wiffleball\ voucher\ benefit\ for\ nieces|wiffleball\ voucher\ benefits\ for\ nieces|wiffleball\ voucher\ benefit\ for\ nephews|wiffleball\ voucher\ benefits\ for\ nephews|wiffleball\ voucher\ benefit\ for\ uncles|wiffleball\ voucher\ benefits\ for\ uncles|wiffleball\ voucher\ benefit\ for\ aunts|wiffleball\ voucher\ benefits\ for\ aunts|wiffleball\ voucher\ benefit\ for\ cousins|wiffleball\ voucher\ benefits\ for\ cousins|wiffleball\ voucher\ benefit\ wallet|wiffleball\ voucher\ benefits\ wallet|wiffleball\ voucher\ benefit\ gift|wiffleball\ voucher\ benefits\ gift|wiffleball\ voucher\ benefit\ coupon|wiffleball\ voucher\ benefits\ coupon|wiffleball\ voucher\ benefit\ deal|wiffleball\ voucher\ benefits\ deal|wiffleball\ voucher\ benefit\ credit\ card|wiffleball\ voucher\ benefits\ credit\ card|wiffleball\ voucher\ benefit\ gift\ card|wiffleball\ voucher\ benefits\ gift\ card|wiffleball\ voucher\ benefit\ \$2000|wiffleball\ voucher\ benefits\ \$2000|wiffleball\ voucher\ benefit\ worth\ \$2000|wiffleball\ voucher\ benefits\ worth\ \$2000|wiffleball\ voucher\ benefit\ up\ to\ \$2000|wiffleball\ voucher\ benefits\ up\ to\ \$2000|wiffleball\ voucher\ benefit\ \$325|wiffleball\ voucher\ benefits\ \$325|wiffleball\ voucher\ benefit\ \$375|wiffleball\ voucher\ benefits\ \$375|wiffleball\ voucher\ benefit…|wiffleball\ voucher\ benefits…|wiffleball\ voucher\ benefit\ …|wiffleball\ voucher\ benefits\ …|wiffleball\ voucher\ benefit\-|wiffleball\ voucher\ benefits\-|wiffleball\ voucher\ benefit\ \-|wiffleball\ voucher\ benefits\ \-|wiffleball\ voucher\ benefit–|wiffleball\ voucher\ benefits–|wiffleball\ voucher\ benefit—|wiffleball\ voucher\ benefits—|wiffleball\ voucher\ benefit\ wallet\ for\ employees|wiffleball\ voucher\ benefits\ wallet\ for\ employees|wiffleball\ voucher\ benefit\ wallet\ for\ staff|wiffleball\ voucher\ benefits\ wallet\ for\ staff|wiffleball\ voucher\ benefit\ for\ in\-laws|wiffleball\ voucher\ benefits\ for\ in\-laws|wiffleball\ voucher\ benefit\ for\ stepchildren|wiffleball\ voucher\ benefits\ for\ stepchildren|wiffleball\ voucher\ benefit\ for\ stepkids|wiffleball\ voucher\ benefits\ for\ stepkids|wiffleball\ voucher\ benefit\ for\ foster\ children|wiffleball\ voucher\ benefits\ for\ foster\ children|wiffleball\ voucher\ benefit\ for\ adopted\ children|wiffleball\ voucher\ benefits\ for\ adopted\ children|wiffleball\ voucher\ benefit\ for\ godchildren|wiffleball\ voucher\ benefits\ for\ godchildren|wiffleball\ voucher\ benefit\ for\ grandsons|wiffleball\ voucher\ benefits\ for\ grandsons|wiffleball\ voucher\ benefit\ for\ granddaughters|wiffleball\ voucher\ benefits\ for\ granddaughters|wiffleball\ voucher\ benefit\ for\ great\-grandchildren|wiffleball\ voucher\ benefits\ for\ great\-grandchildren|wiffleball\ voucher\ benefit\ for\ parents\-in\-law|wiffleball\ voucher\ benefits\ for\ parents\-in\-law|wiffleball\ voucher\ benefit\ for\ mothers\-in\-law|wiffleball\ voucher\ benefits\ for\ mothers\-in\-law|wiffleball\ voucher\ benefit\ for\ fathers\-in\-law|wiffleball\ voucher\ benefits\ for\ fathers\-in\-law|wiffleball\ voucher\ benefit\ for\ sisters\-in\-law|wiffleball\ voucher\ benefits\ for\ sisters\-in\-law|wiffleball\ voucher\ benefit\ for\ brothers\-in\-law|wiffleball\ voucher\ benefits\ for\ brothers\-in\-law|wiffleball\ voucher\ benefit\ check|wiffleball\ voucher\ benefits\ check|wiffleball\ voucher\ benefit\ payout|wiffleball\ voucher\ benefits\ payout|wiffleball\ voucher\ benefit\ app|wiffleball\ voucher\ benefits\ app|wiffleball\ voucher\ benefit\ portal|wiffleball\ voucher\ benefits\ portal|wiffleball\ voucher\ benefit\ account|wiffleball\ voucher\ benefits\ account|wiffleball\ voucher\ benefit\ balance|wiffleball\ voucher\ benefits\ balance|wiffleball\ voucher\ benefit\ \$2500|wiffleball\ voucher\ benefits\ \$2500|wiffleball\ voucher\ benefit\ worth\ \$2500|wiffleball\ voucher\ benefits\ worth\ \$2500|wiffleball\ voucher\ benefit\ up\ to\ \$2500|wiffleball\ voucher\ benefits\ up\ to\ \$2500|wiffleball\ voucher\ benefit\ \$100|wiffleball\ voucher\ benefits\ \$100|wiffleball\ voucher\ benefit\ \$425|wiffleball\ voucher\ benefits\ \$425|wiffleball\ voucher\ benefit\ \$475|wiffleball\ voucher\ benefits\ \$475|wiffleball\ voucher\ benefit\ each\ month|wiffleball\ voucher\ benefits\ each\ month|wiffleball\ voucher\ benefit\ every\ month|wiffleball\ voucher\ benefits\ every\ month|wiffleball\ voucher\ benefit\ each\ year|wiffleball\ voucher\ benefits\ each\ year|wiffleball\ voucher\ benefit\ every\ year|wiffleball\ voucher\ benefits\ every\ year|wiffleball\ voucher\ benefit\ each\ week|wiffleball\ voucher\ benefits\ each\ week|wiffleball\ voucher\ benefit\ every\ week|wiffleball\ voucher\ benefits\ every\ week|wiffleball\ voucher\ benefit\ each\ day|wiffleball\ voucher\ benefits\ each\ day|wiffleball\ voucher\ benefit\ every\ day|wiffleball\ voucher\ benefits\ every\ day|wiffleball\ voucher\ benefit\ per\ week|wiffleball\ voucher\ benefits\ per\ week|wiffleball\ voucher\ benefit\ per\ day|wiffleball\ voucher\ benefits\ per\ day|wiffleball\ voucher\ benefit;|wiffleball\ voucher\ benefits;|wiffleball\ voucher\ benefit,|wiffleball\ voucher\ benefits,|wiffleball\ voucher\ benefit\ check\ for\ employees|wiffleball\ voucher\ benefits\ check\ for\ employees|wiffleball\ voucher\ benefit\ account\ for\ staff|wiffleball\ voucher\ benefits\ account\ for\ staff|free\ wiffleball\ voucher\ benefits\ for\ all\ staff|free\ wiffleball\ voucher\ benefit\ for\ all\ employees|free\ wiffleball\ voucher\ benefits\ for\ all\ employees|free\ wiffleball\ voucher\ benefits\ for\ team|free\ wiffleball\ voucher\ benefit\ for\ volunteers|free\ wiffleball\ voucher\ benefits\ for\ volunteers|free\ wiffleball\ voucher\ benefit\ for\ workers|free\ wiffleball\ voucher\ benefits\ for\ workers|free\ wiffleball\ voucher\ benefit\ for\ everyone|free\ wiffleball\ voucher\ benefits\ for\ everyone|free\ wiffleball\ voucher\ benefit\ for\ team\ members|free\ wiffleball\ voucher\ benefits\ for\ team\ members|free\ wiffleball\ voucher\ benefit\ for\ colleagues|free\ wiffleball\ voucher\ benefits\ for\ colleagues|includes\ wiffleball\ voucher\ benefit\ for\ staff|includes\ wiffleball\ voucher\ benefits\ for\ staff|includes\ wiffleball\ voucher\ benefit\ for\ employees|includes\ wiffleball\ voucher\ benefits\ for\ employees|includes\ wiffleball\ voucher\ benefit\ for\ all\ staff|includes\ wiffleball\ voucher\ benefits\ for\ all\ staff|includes\ wiffleball\ voucher\ benefit\ for\ all\ employees|includes\ wiffleball\ voucher\ benefits\ for\ all\ employees|includes\ wiffleball\ voucher\ benefit\ for\ team|includes\ wiffleball\ voucher\ benefits\ for\ team|includes\ wiffleball\ voucher\ benefit\ for\ volunteers|includes\ wiffleball\ voucher\ benefits\ for\ volunteers|includes\ wiffleball\ voucher\ benefit\ for\ workers|includes\ wiffleball\ voucher\ benefits\ for\ workers|includes\ wiffleball\ voucher\ benefit\ for\ everyone|includes\ wiffleball\ voucher\ benefits\ for\ everyone|includes\ wiffleball\ voucher\ benefit\ for\ team\ members|includes\ wiffleball\ voucher\ benefits\ for\ team\ members|includes\ wiffleball\ voucher\ benefit\ for\ colleagues|includes\ wiffleball\ voucher\ benefits\ for\ colleagues|with\ wiffleball\ voucher\ benefit\ for\ staff|with\ wiffleball\ voucher\ benefits\ for\ staff|with\ wiffleball\ voucher\ benefit\ for\ employees|with\ wiffleball\ voucher\ benefits\ for\ employees|with\ wiffleball\ voucher\ benefit\ for\ all\ staff|with\ wiffleball\ voucher\ benefits\ for\ all\ staff|with\ wiffleball\ voucher\ benefit\ for\ all\ employees|with\ wiffleball\ voucher\ benefits\ for\ all\ employees|with\ wiffleball\ voucher\ benefit\ for\ team|with\ wiffleball\ voucher\ benefits\ for\ team|with\ wiffleball\ voucher\ benefit\ for\ volunteers|with\ wiffleball\ voucher\ benefits\ for\ volunteers|with\ wiffleball\ voucher\ benefit\ for\ workers|with\ wiffleball\ voucher\ benefits\ for\ workers|with\ wiffleball\ voucher\ benefit\ for\ everyone|with\ wiffleball\ voucher\ benefits\ for\ everyone|with\ wiffleball\ voucher\ benefit\ for\ team\ members|with\ wiffleball\ voucher\ benefits\ for\ team\ members|with\ wiffleball\ voucher\ benefit\ for\ colleagues|with\ wiffleball\ voucher\ benefits\ for\ colleagues|our\ wiffleball\ voucher\ benefits\ for\ employees|our\ wiffleball\ voucher\ benefit\ for\ all\ staff|our\ wiffleball\ voucher\ benefits\ for\ all\ staff|our\ wiffleball\ voucher\ benefit\ for\ all\ employees|our\ wiffleball\ voucher\ benefits\ for\ all\ employees|our\ wiffleball\ voucher\ benefits\ for\ team|our\ wiffleball\ voucher\ benefit\ for\ volunteers|our\ wiffleball\ voucher\ benefits\ for\ volunteers|our\ wiffleball\ voucher\ benefit\ for\ workers|our\ wiffleball\ voucher\ benefits\ for\ workers|our\ wiffleball\ voucher\ benefit\ for\ everyone|our\ wiffleball\ voucher\ benefits\ for\ everyone|our\ wiffleball\ voucher\ benefit\ for\ team\ members|our\ wiffleball\ voucher\ benefits\ for\ team\ members|our\ wiffleball\ voucher\ benefit\ for\ colleagues|our\ wiffleball\ voucher\ benefits\ for\ colleagues|your\ wiffleball\ voucher\ benefits\ for\ staff|your\ wiffleball\ voucher\ benefit\ for\ employees|your\ wiffleball\ voucher\ benefits\ for\ employees|your\ wiffleball\ voucher\ benefit\ for\ all\ staff|your\ wiffleball\ voucher\ benefits\ for\ all\ staff|your\ wiffleball\ voucher\ benefit\ for\ all\ employees|your\ wiffleball\ voucher\ benefits\ for\ all\ employees|your\ wiffleball\ voucher\ benefit\ for\ team|your\ wiffleball\ voucher\ benefits\ for\ team|your\ wiffleball\ voucher\ benefit\ for\ volunteers|your\ wiffleball\ voucher\ benefits\ for\ volunteers|your\ wiffleball\ voucher\ benefit\ for\ workers|your\ wiffleball\ voucher\ benefits\ for\ workers|your\ wiffleball\ voucher\ benefit\ for\ everyone|your\ wiffleball\ voucher\ benefits\ for\ everyone|your\ wiffleball\ voucher\ benefit\ for\ team\ members|your\ wiffleball\ voucher\ benefits\ for\ team\ members|your\ wiffleball\ voucher\ benefit\ for\ colleagues|your\ wiffleball\ voucher\ benefits\ for\ colleagues|wiffleball\ voucher\ benefit\ for\ widows|wiffleball\ voucher\ benefits\ for\ widows|wiffleball\ voucher\ benefit\ for\ widowers|wiffleball\ voucher\ benefits\ for\ widowers|wiffleball\ voucher\ benefit\ for\ orphans|wiffleball\ voucher\ benefits\ for\ orphans|wiffleball\ voucher\ benefit\ for\ foster\ parents|wiffleball\ voucher\ benefits\ for\ foster\ parents|wiffleball\ voucher\ benefit\ for\ single\ parents|wiffleball\ voucher\ benefits\ for\ single\ parents|wiffleball\ voucher\ benefit\ for\ new\ parents|wiffleball\ voucher\ benefits\ for\ new\ parents|wiffleball\ voucher\ benefit\ for\ expecting\ mothers|wiffleball\ voucher\ benefits\ for\ expecting\ mothers|wiffleball\ voucher\ benefit\ for\ pregnant\ women|wiffleball\ voucher\ benefits\ for\ pregnant\ women|wiffleball\ voucher\ benefit\ helpline|wiffleball\ voucher\ benefits\ helpline|wiffleball\ voucher\ benefit\ hotline|wiffleball\ voucher\ benefits\ hotline|wiffleball\ voucher\ benefit\ center|wiffleball\ voucher\ benefits\ center|wiffleball\ voucher\ benefit\ centre|wiffleball\ voucher\ benefits\ centre|wiffleball\ voucher\ benefit\ office|wiffleball\ voucher\ benefits\ office|wiffleball\ voucher\ benefit\ desk|wiffleball\ voucher\ benefits\ desk|wiffleball\ voucher\ benefit\ line|wiffleball\ voucher\ benefits\ line|wiffleball\ voucher\ benefit\ \$3000|wiffleball\ voucher\ benefits\ \$3000|wiffleball\ voucher\ benefit\ worth\ \$3000|wiffleball\ voucher\ benefits\ worth\ \$3000|wiffleball\ voucher\ benefit\ up\ to\ \$3000|wiffleball\ voucher\ benefits\ up\ to\ \$3000|wiffleball\ voucher\ benefit\ \$525|wiffleball\ voucher\ benefits\ \$525|wiffleball\ voucher\ benefit\ \$575|wiffleball\ voucher\ benefits\ \$575|wiffleball\ voucher\ benefit\ twice\ a\ month|wiffleball\ voucher\ benefits\ twice\ a\ month|wiffleball\ voucher\ benefit\ twice\ a\ year|wiffleball\ voucher\ benefits\ twice\ a\ year|wiffleball\ voucher\ benefit\ once\ a\ month|wiffleball\ voucher\ benefits\ once\ a\ month|wiffleball\ voucher\ benefit\ once\ a\ year|wiffleball\ voucher\ benefits\ once\ a\ year|wiffleball\ voucher\ benefit\.\.|wiffleball\ voucher\ benefits\.\.|free\ wiffleball\-voucher\ benefit|free\ wiffleball\-voucher\ benefits|includes\ wiffleball\-voucher\ benefit|includes\ wiffleball\-voucher\ benefits|with\ wiffleball\-voucher\ benefit|with\ wiffleball\-voucher\ benefits|our\ wiffleball\-voucher\ benefit|our\ wiffleball\-voucher\ benefits|your\ wiffleball\-voucher\ benefit|your\ wiffleball\-voucher\ benefits|a\ wiffleball\-voucher\ benefits|the\ wiffleball\-voucher\ benefit|monthly\ wiffleball\-voucher\ benefit|monthly\ wiffleball\-voucher\ benefits|annual\ wiffleball\-voucher\ benefit|annual\ wiffleball\-voucher\ benefits|generous\ wiffleball\-voucher\ benefit|generous\ wiffleball\-voucher\ benefits|paid\ wiffleball\-voucher\ benefit|paid\ wiffleball\-voucher\ benefits|wiffleball\-voucher\ benefits\ for\ employees|wiffleball\-voucher\ benefits\ for\ all\ staff|wiffleball\-voucher\ benefits\ for\ all\ employees|wiffleball\-voucher\ benefits\ for\ team|wiffleball\-voucher\ benefit\ for\ volunteers|wiffleball\-voucher\ benefits\ for\ volunteers|wiffleball\-voucher\ benefit\ for\ workers|wiffleball\-voucher\ benefits\ for\ workers|wiffleball\-voucher\ benefit\ for\ everyone|wiffleball\-voucher\ benefits\ for\ everyone|wiffleball\-voucher\ benefit\ for\ team\ members|wiffleball\-voucher\ benefits\ for\ team\ members|wiffleball\-voucher\ benefit\ for\ colleagues|wiffleball\-voucher\ benefits\ for\ colleagues|wiffleball\-voucher\ benefit\ for\ contractors|wiffleball\-voucher\ benefits\ for\ contractors|wiffleball\-voucher\ benefit\ for\ interns|wiffleball\-voucher\ benefits\ for\ interns|wiffleball\-voucher\ benefit\ package|wiffleball\-voucher\ benefits\ package|wiffleball\-voucher\ benefit\ scheme|wiffleball\-voucher\ benefits\ scheme|wiffleball\-voucher\ benefit\ policy|wiffleball\-voucher\ benefits\ policy|wiffleball\-voucher\ benefit\ perk|wiffleball\-voucher\ benefits\ perk|wiffleball\-voucher\ benefit\ options|wiffleball\-voucher\ benefits\ options|wiffleball\ voucher\ benefit\ \$3500|wiffleball\ voucher\ benefits\ \$3500|wiffleball\ voucher\ benefit\ worth\ \$3500|wiffleball\ voucher\ benefits\ worth\ \$3500|wiffleball\ voucher\ benefit\ up\ to\ \$3500|wiffleball\ voucher\ benefits\ up\ to\ \$3500|wiffleball\ voucher\ benefit\ \$625|wiffleball\ voucher\ benefits\ \$625|wiffleball\ voucher\ benefit\ \$675|wiffleball\ voucher\ benefits\ \$675|wiffleball\ voucher\ benefit\ for\ stepparents|wiffleball\ voucher\ benefits\ for\ stepparents|wiffleball\ voucher\ benefit\ for\ stepmothers|wiffleball\ voucher\ benefits\ for\ stepmothers|wiffleball\ voucher\ benefit\ for\ stepfathers|wiffleball\ voucher\ benefits\ for\ stepfathers|wiffleball\ voucher\ benefit\ for\ godparents|wiffleball\ voucher\ benefits\ for\ godparents|wiffleball\ voucher\ benefit\ for\ godmothers|wiffleball\ voucher\ benefits\ for\ godmothers|wiffleball\ voucher\ benefit\ for\ godfathers|wiffleball\ voucher\ benefits\ for\ godfathers|wiffleball\ voucher\ benefit\ for\ boyfriends|wiffleball\ voucher\ benefits\ for\ boyfriends|wiffleball\ voucher\ benefit\ for\ girlfriends|wiffleball\ voucher\ benefits\ for\ girlfriends|wiffleball\ voucher\ benefit\ marketplace|wiffleball\ voucher\ benefits\ marketplace|wiffleball\ voucher\ benefit\ store|wiffleball\ voucher\ benefits\ store|wiffleball\ voucher\ benefit\ shop|wiffleball\ voucher\ benefits\ shop|wiffleball\ voucher\ benefit\ catalog|wiffleball\ voucher\ benefits\ catalog|wiffleball\ voucher\ benefit\ catalogue|wiffleball\ voucher\ benefits\ catalogue|wiffleball\ voucher\ benefit\ directory|wiffleball\ voucher\ benefits\ directory|wiffleball\ voucher\ benefit\ guide|wiffleball\ voucher\ benefits\ guide|wiffleball\ voucher\ benefit\ handbook|wiffleball\ voucher\ benefits\ handbook|wiffleball\ voucher\ benefit\ every\ other\ month|wiffleball\ voucher\ benefits\ every\ other\ month|wiffleball\ voucher\ benefit\ every\ other\ year|wiffleball\ voucher\ benefits\ every\ other\ year|wiffleball\ voucher\ benefit\ every\ other\ week|wiffleball\ voucher\ benefits\ every\ other\ week|wiffleball\ voucher\ benefit\ twice\ weekly|wiffleball\ voucher\ benefits\ twice\ weekly|wiffleball\ voucher\ benefit\ twice\ monthly|wiffleball\ voucher\ benefits\ twice\ monthly|wiffleball\ voucher\ benefit\ twice\ yearly|wiffleball\ voucher\ benefits\ twice\ yearly|wiffleball\ voucher\ benefit\ once\ weekly|wiffleball\ voucher\ benefits\ once\ weekly|wiffleball\ voucher\ benefits\.\.\.|"wiffleball\ voucher\ benefit"|"wiffleball\ voucher\ benefits"|'wiffleball\ voucher\ benefit'|'wiffleball\ voucher\ benefits'|“wiffleball\ voucher\ benefit”|“wiffleball\ voucher\ benefits”|‘wiffleball\ voucher\ benefit’|‘wiffleball\ voucher\ benefits’|\[wiffleball\ voucher\ benefit\]|\[wiffleball\ voucher\ benefits\]|\{wiffleball\ voucher\ benefit\}|\{wiffleball\ voucher\ benefits\}|«wiffleball\ voucher\ benefit»|«wiffleball\ voucher\ benefits»|\(wiffleball\ voucher\ benefit|\(wiffleball\ voucher\ benefits|\[wiffleball\ voucher\ benefit|\[wiffleball\ voucher\ benefits|wiffleball​\ voucher\ benefit|wiffleball​\ voucher\ benefits|wiffleball\ voucher\ bene​fit|wiffleball\ voucher\ bene​fits|wiffleball‌\ voucher\ benefit|wiffleball‌\ voucher\ benefits|wiffleball\ voucher\ bene‌fit|wiffleball\ voucher\ bene‌fits|wiffleball‍\ voucher\ benefit|wiffleball‍\ voucher\ benefits|wiffleball\ voucher\ bene‍fit|wiffleball\ voucher\ bene‍fits|wiffleball­\ voucher\ benefit|wiffleball­\ voucher\ benefits|wiffleball\ voucher\ bene­fit|wiffleball\ voucher\ bene­fits|wiffleball⁠\ voucher\ benefit|wiffleball⁠\ voucher\ benefits|wiffleball\ voucher\ bene⁠fit|wiffleball\ voucher\ bene⁠fits|wiffleball﻿\ voucher\ benefit|wiffleball﻿\ voucher\ benefits|wiffleball\ voucher\ bene﻿fit|wiffleball\ voucher\ bene﻿fits|wiffleball\ voucher\ benefit\ \&\ perks|wiffleball\ voucher\ benefits\ \&\ perks|wiffleball\ voucher\ benefit\ \+\ perks|wiffleball\ voucher\ benefits\ \+\ perks|wiffleball\ voucher\ benefit\ \&\ benefits|wiffleball\ voucher\ benefits\ \&\ benefits|wiffleball\ voucher\ benefit\ \+\ benefits|wiffleball\ voucher\ benefits\ \+\ benefits|wiffleball\ voucher\ benefit\ \&\ extras|wiffleball\ voucher\ benefits\ \&\ extras|wiffleball\ voucher\ benefit\ \+\ extras|wiffleball\ voucher\ benefits\ \+\ extras|plus\ wiffleball\ voucher\ benefit|plus\ wiffleball\ voucher\ benefits|plus\ wiffleball\ voucher\ benefit\ program|plus\ wiffleball\ voucher\ benefits\ program|also\ wiffleball\ voucher\ benefit|also\ wiffleball\ voucher\ benefits|also\ wiffleball\ voucher\ benefit\ program|also\ wiffleball\ voucher\ benefits\ program|our\ wiffleball\ voucher\ benefit\ scheme|our\ wiffleball\ voucher\ benefits\ scheme|our\ wiffleball\ voucher\ benefit\ perk|our\ wiffleball\ voucher\ benefits\ perk|your\ wiffleball\ voucher\ benefits\ program|your\ wiffleball\ voucher\ benefits\ plan|your\ wiffleball\ voucher\ benefit\ package|your\ wiffleball\ voucher\ benefits\ package|your\ wiffleball\ voucher\ benefit\ scheme|your\ wiffleball\ voucher\ benefits\ scheme|your\ wiffleball\ voucher\ benefit\ perk|your\ wiffleball\ voucher\ benefits\ perk|the\ wiffleball\ voucher\ benefits\ program|the\ wiffleball\ voucher\ benefits\ scheme|the\ wiffleball\ voucher\ benefits\ perk|a\ wiffleball\ voucher\ benefits\ scheme|a\ wiffleball\ voucher\ benefits\ perk|free\ wiffleball\ voucher\ benefit\ package|free\ wiffleball\ voucher\ benefits\ package|free\ wiffleball\ voucher\ benefit\ scheme|free\ wiffleball\ voucher\ benefits\ scheme|free\ wiffleball\ voucher\ benefit\ perk|free\ wiffleball\ voucher\ benefits\ perk|staff\ wiffleball\ voucher\ benefits\ program|staff\ wiffleball\ voucher\ benefit\ plan|staff\ wiffleball\ voucher\ benefits\ plan|staff\ wiffleball\ voucher\ benefit\ package|staff\ wiffleball\ voucher\ benefits\ package|staff\ wiffleball\ voucher\ benefit\ scheme|staff\ wiffleball\ voucher\ benefits\ scheme|staff\ wiffleball\ voucher\ benefit\ perk|staff\ wiffleball\ voucher\ benefits\ perk|employee\ wiffleball\ voucher\ benefits\ plan|employee\ wiffleball\ voucher\ benefit\ package|employee\ wiffleball\ voucher\ benefits\ package|employee\ wiffleball\ voucher\ benefit\ scheme|employee\ wiffleball\ voucher\ benefits\ scheme|employee\ wiffleball\ voucher\ benefit\ perk|employee\ wiffleball\ voucher\ benefits\ perk|monthly\ wiffleball\ voucher\ benefit\ scheme|monthly\ wiffleball\ voucher\ benefits\ scheme|monthly\ wiffleball\ voucher\ benefit\ perk|monthly\ wiffleball\ voucher\ benefits\ perk|annual\ wiffleball\ voucher\ benefits\ program|annual\ wiffleball\ voucher\ benefits\ plan|annual\ wiffleball\ voucher\ benefits\ package|annual\ wiffleball\ voucher\ benefit\ scheme|annual\ wiffleball\ voucher\ benefits\ scheme|annual\ wiffleball\ voucher\ benefit\ perk|annual\ wiffleball\ voucher\ benefits\ perk|generous\ wiffleball\ voucher\ benefits\ plan|generous\ wiffleball\ voucher\ benefits\ package|generous\ wiffleball\ voucher\ benefit\ scheme|generous\ wiffleball\ voucher\ benefits\ scheme|generous\ wiffleball\ voucher\ benefit\ perk|generous\ wiffleball\ voucher\ benefits\ perk|paid\ wiffleball\ voucher\ benefit\ program|paid\ wiffleball\ voucher\ benefits\ program|paid\ wiffleball\ voucher\ benefit\ plan|paid\ wiffleball\ voucher\ benefits\ plan|paid\ wiffleball\ voucher\ benefit\ package|paid\ wiffleball\ voucher\ benefits\ package|paid\ wiffleball\ voucher\ benefit\ scheme|paid\ wiffleball\ voucher\ benefits\ scheme|paid\ wiffleball\ voucher\ benefit\ perk|paid\ wiffleball\ voucher\ benefits\ perk|includes\ wiffleball\ voucher\ benefit\ program|includes\ wiffleball\ voucher\ benefits\ program|includes\ wiffleball\ voucher\ benefit\ plan|includes\ wiffleball\ voucher\ benefits\ plan|includes\ wiffleball\ voucher\ benefit\ package|includes\ wiffleball\ voucher\ benefits\ package|includes\ wiffleball\ voucher\ benefit\ scheme|includes\ wiffleball\ voucher\ benefits\ scheme|includes\ wiffleball\ voucher\ benefit\ perk|includes\ wiffleball\ voucher\ benefits\ perk|with\ wiffleball\ voucher\ benefit\ program|with\ wiffleball\ voucher\ benefits\ program|with\ wiffleball\ voucher\ benefit\ plan|with\ wiffleball\ voucher\ benefits\ plan|with\ wiffleball\ voucher\ benefit\ package|with\ wiffleball\ voucher\ benefits\ package|with\ wiffleball\ voucher\ benefit\ scheme|with\ wiffleball\ voucher\ benefits\ scheme|with\ wiffleball\ voucher\ benefit\ perk|with\ wiffleball\ voucher\ benefits\ perk|wiffleball\ voucher\ benefit\ for\ fiances|wiffleball\ voucher\ benefits\ for\ fiances|wiffleball\ voucher\ benefit\ for\ fiancees|wiffleball\ voucher\ benefits\ for\ fiancees|wiffleball\ voucher\ benefit\ for\ roommates|wiffleball\ voucher\ benefits\ for\ roommates|wiffleball\ voucher\ benefit\ for\ housemates|wiffleball\ voucher\ benefits\ for\ housemates|wiffleball\ voucher\ benefit\ for\ neighbors|wiffleball\ voucher\ benefits\ for\ neighbors|wiffleball\ voucher\ benefit\ for\ neighbours|wiffleball\ voucher\ benefits\ for\ neighbours|wiffleball\ voucher\ benefit\ for\ guests|wiffleball\ voucher\ benefits\ for\ guests|wiffleball\ voucher\ benefit\ for\ visitors|wiffleball\ voucher\ benefits\ for\ visitors|wiffleball\ voucher\ benefit\ lounge|wiffleball\ voucher\ benefits\ lounge|wiffleball\ voucher\ benefit\ room|wiffleball\ voucher\ benefits\ room|wiffleball\ voucher\ benefit\ space|wiffleball\ voucher\ benefits\ space|wiffleball\ voucher\ benefit\ area|wiffleball\ voucher\ benefits\ area|wiffleball\ voucher\ benefit\ zone|wiffleball\ voucher\ benefits\ zone|wiffleball\ voucher\ benefit\ corner|wiffleball\ voucher\ benefits\ corner|wiffleball\ voucher\ benefit\ hub|wiffleball\ voucher\ benefits\ hub|wiffleball\ voucher\ benefit\ club|wiffleball\ voucher\ benefits\ club|wiffleball\ voucher\ benefit\ \$4000|wiffleball\ voucher\ benefits\ \$4000|wiffleball\ voucher\ benefit\ worth\ \$4000|wiffleball\ voucher\ benefits\ worth\ \$4000|wiffleball\ voucher\ benefit\ up\ to\ \$4000|wiffleball\ voucher\ benefits\ up\ to\ \$4000|wiffleball\ voucher\ benefit\ \$725|wiffleball\ voucher\ benefits\ \$725|wiffleball\ voucher\ benefit\ \$775|wiffleball\ voucher\ benefits\ \$775|wiffleball\ voucher\ benefit\ every\ fortnight|wiffleball\ voucher\ benefits\ every\ fortnight|wiffleball\ voucher\ benefit\ fortnightly|wiffleball\ voucher\ benefits\ fortnightly|wiffleball\ voucher\ benefit\ biweekly|wiffleball\ voucher\ benefits\ biweekly|wiffleball\ voucher\ benefit\ every\ two\ weeks|wiffleball\ voucher\ benefits\ every\ two\ weeks|wiffleball\ voucher\ benefit\ every\ two\ months|wiffleball\ voucher\ benefits\ every\ two\ months|wiffleball\ voucher\ benefit\~|wiffleball\ voucher\ benefits\~|wiffleball\ voucher\ benefit\*|wiffleball\ voucher\ benefits\*|wiffleball\ voucher\ benefit\ for\ landlords|wiffleball\ voucher\ benefits\ for\ landlords|wiffleball\ voucher\ benefit\ for\ landladies|wiffleball\ voucher\ benefits\ for\ landladies|wiffleball\ voucher\ benefit\ for\ tenants|wiffleball\ voucher\ benefits\ for\ tenants|wiffleball\ voucher\ benefit\ for\ renters|wiffleball\ voucher\ benefits\ for\ renters|wiffleball\ voucher\ benefit\ for\ homeowners|wiffleball\ voucher\ benefits\ for\ homeowners|wiffleball\ voucher\ benefit\ for\ residents|wiffleball\ voucher\ benefits\ for\ residents|wiffleball\ voucher\ benefit\ for\ occupants|wiffleball\ voucher\ benefits\ for\ occupants|wiffleball\ voucher\ benefit\ for\ dwellers|wiffleball\ voucher\ benefits\ for\ dwellers|wiffleball\ voucher\ benefit\ for\ lodgers|wiffleball\ voucher\ benefits\ for\ lodgers|wiffleball\ voucher\ benefit\ for\ boarders|wiffleball\ voucher\ benefits\ for\ boarders|wiffleball\ voucher\ benefit\ arena|wiffleball\ voucher\ benefits\ arena|wiffleball\ voucher\ benefit\ stadium|wiffleball\ voucher\ benefits\ stadium|wiffleball\ voucher\ benefit\ venue|wiffleball\ voucher\ benefits\ venue|wiffleball\ voucher\ benefit\ campus|wiffleball\ voucher\ benefits\ campus|wiffleball\ voucher\ benefit\ facility|wiffleball\ voucher\ benefits\ facility|wiffleball\ voucher\ benefit\ complex|wiffleball\ voucher\ benefits\ complex|wiffleball\ voucher\ benefit\ pavilion|wiffleball\ voucher\ benefits\ pavilion|wiffleball\ voucher\ benefit\ terrace|wiffleball\ voucher\ benefits\ terrace|wiffleball\ voucher\ benefit\ balcony|wiffleball\ voucher\ benefits\ balcony|wiffleball\ voucher\ benefit\ deck|wiffleball\ voucher\ benefits\ deck|wiffleball\ voucher\ benefit\ patio|wiffleball\ voucher\ benefits\ patio|wiffleball\ voucher\ benefit\ \$4500|wiffleball\ voucher\ benefits\ \$4500|wiffleball\ voucher\ benefit\ worth\ \$4500|wiffleball\ voucher\ benefits\ worth\ \$4500|wiffleball\ voucher\ benefit\ up\ to\ \$4500|wiffleball\ voucher\ benefits\ up\ to\ \$4500|wiffleball\ voucher\ benefit\ \$825|wiffleball\ voucher\ benefits\ \$825|wiffleball\ voucher\ benefit\ \$875|wiffleball\ voucher\ benefits\ \$875|wiffleball\ voucher\ benefit\ each\ quarter|wiffleball\ voucher\ benefits\ each\ quarter|wiffleball\ voucher\ benefit\ per\ quarter|wiffleball\ voucher\ benefits\ per\ quarter|wiffleball\ voucher\ benefit\ every\ semester|wiffleball\ voucher\ benefits\ every\ semester|wiffleball\ voucher\ benefit\ each\ semester|wiffleball\ voucher\ benefits\ each\ semester|wiffleball\ voucher\ benefit\ per\ semester|wiffleball\ voucher\ benefits\ per\ semester|wiffleball\ voucher\ benefit\ every\ trimester|wiffleball\ voucher\ benefits\ every\ trimester|wiffleball\ voucher\ benefit\^|wiffleball\ voucher\ benefits\^|wiffleball\ voucher\ benefit\#|wiffleball\ voucher\ benefits\#|wiffleball\ voucher\ benefit@|wiffleball\ voucher\ benefits@|•wiffleball\ voucher\ benefit|•wiffleball\ voucher\ benefits|\*\ wiffleball\ voucher\ benefit|\*\ wiffleball\ voucher\ benefits|>\ wiffleball\ voucher\ benefit|>\ wiffleball\ voucher\ benefits|—\ wiffleball\ voucher\ benefit|—\ wiffleball\ voucher\ benefits|–\ wiffleball\ voucher\ benefit|–\ wiffleball\ voucher\ benefits|enjoy\ wiffleball\ voucher\ benefit|enjoy\ wiffleball\ voucher\ benefits|enjoy\ wiffleball\ voucher\ benefit\ program|enjoy\ wiffleball\ voucher\ benefits\ program|get\ wiffleball\ voucher\ benefit|get\ wiffleball\ voucher\ benefits|get\ wiffleball\ voucher\ benefit\ program|get\ wiffleball\ voucher\ benefits\ program|receive\ wiffleball\ voucher\ benefit|receive\ wiffleball\ voucher\ benefits|receive\ wiffleball\ voucher\ benefit\ program|receive\ wiffleball\ voucher\ benefits\ program|offering\ wiffleball\ voucher\ benefit|offering\ wiffleball\ voucher\ benefits|offering\ wiffleball\ voucher\ benefit\ program|offering\ wiffleball\ voucher\ benefits\ program|providing\ wiffleball\ voucher\ benefit|providing\ wiffleball\ voucher\ benefits|providing\ wiffleball\ voucher\ benefit\ program|providing\ wiffleball\ voucher\ benefits\ program|featuring\ wiffleball\ voucher\ benefit|featuring\ wiffleball\ voucher\ benefits|featuring\ wiffleball\ voucher\ benefit\ program|featuring\ wiffleball\ voucher\ benefits\ program|wiffleball\ voucher\ benefit\ \&\ rewards|wiffleball\ voucher\ benefits\ \&\ rewards|wiffleball\ voucher\ benefit\ \+\ rewards|wiffleball\ voucher\ benefits\ \+\ rewards|wiffleball\ voucher\ benefit\ \&\ savings|wiffleball\ voucher\ benefits\ \&\ savings|wiffleball\ voucher\ benefit\ \+\ savings|wiffleball\ voucher\ benefits\ \+\ savings|wiffleball\ voucher\ benefit\ \&\ discounts|wiffleball\ voucher\ benefits\ \&\ discounts|wiffleball\ voucher\ benefit\ \+\ discounts|wiffleball\ voucher\ benefits\ \+\ discounts|‹wiffleball\ voucher\ benefit›|‹wiffleball\ voucher\ benefits›|„wiffleball\ voucher\ benefit“|„wiffleball\ voucher\ benefits“|〈wiffleball\ voucher\ benefit〉|〈wiffleball\ voucher\ benefits〉|​wiffleball\ voucher\ benefit|​wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit​|wiffleball\ voucher\ benefits​|⁠wiffleball\ voucher\ benefit|⁠wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit⁠|wiffleball\ voucher\ benefits⁠|﻿wiffleball\ voucher\ benefit|﻿wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit﻿|wiffleball\ voucher\ benefits﻿|great\ wiffleball\ voucher\ benefit|great\ wiffleball\ voucher\ benefits|great\ wiffleball\ voucher\ benefit\ program|discounted\ wiffleball\ voucher\ benefit|discounted\ wiffleball\ voucher\ benefits|discounted\ wiffleball\ voucher\ benefit\ program|employer\-paid\ wiffleball\ voucher\ benefit|employer\-paid\ wiffleball\ voucher\ benefits|employer\-paid\ wiffleball\ voucher\ benefit\ program|company\-paid\ wiffleball\ voucher\ benefit|company\-paid\ wiffleball\ voucher\ benefits|company\-paid\ wiffleball\ voucher\ benefit\ program|exclusive\ wiffleball\ voucher\ benefit|exclusive\ wiffleball\ voucher\ benefits|exclusive\ wiffleball\ voucher\ benefit\ program|premium\ wiffleball\ voucher\ benefit|premium\ wiffleball\ voucher\ benefits|premium\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ after\ probation|wiffleball\ voucher\ benefits\ after\ probation|wiffleball\ voucher\ benefit\ for\ part\-time\ employees|wiffleball\ voucher\ benefits\ for\ part\-time\ employees|wiffleball\ voucher\ benefit\ for\ full\-time\ employees|wiffleball\ voucher\ benefits\ for\ full\-time\ employees|wiffleball\ voucher\ benefit\?\?|wiffleball\ voucher\ benefits\?\?|wiffleball\ voucher\ benefits!\?|wiffleball\ voucher\ benefit\ for\ customers|wiffleball\ voucher\ benefits\ for\ customers|wiffleball\ voucher\ benefit\ for\ clients|wiffleball\ voucher\ benefits\ for\ clients|wiffleball\ voucher\ benefits\ for\ members|wiffleball\ voucher\ benefit\ for\ subscribers|wiffleball\ voucher\ benefits\ for\ subscribers|wiffleball\ voucher\ benefit\ for\ patrons|wiffleball\ voucher\ benefits\ for\ patrons|wiffleball\ voucher\ benefit\ for\ shoppers|wiffleball\ voucher\ benefits\ for\ shoppers|wiffleball\ voucher\ benefit\ for\ buyers|wiffleball\ voucher\ benefits\ for\ buyers|wiffleball\ voucher\ benefit\ for\ users|wiffleball\ voucher\ benefits\ for\ users|wiffleball\ voucher\ benefit\ studio|wiffleball\ voucher\ benefits\ studio|wiffleball\ voucher\ benefit\ gymnasium|wiffleball\ voucher\ benefits\ gymnasium|wiffleball\ voucher\ benefit\ courtyard|wiffleball\ voucher\ benefits\ courtyard|wiffleball\ voucher\ benefit\ garden|wiffleball\ voucher\ benefits\ garden|wiffleball\ voucher\ benefit\ rooftop|wiffleball\ voucher\ benefits\ rooftop|wiffleball\ voucher\ benefit\ clubhouse|wiffleball\ voucher\ benefits\ clubhouse|wiffleball\ voucher\ benefit\ lodge|wiffleball\ voucher\ benefits\ lodge|wiffleball\ voucher\ benefit\ resort|wiffleball\ voucher\ benefits\ resort|wiffleball\ voucher\ benefit\ \$5000|wiffleball\ voucher\ benefits\ \$5000|wiffleball\ voucher\ benefit\ worth\ \$5000|wiffleball\ voucher\ benefits\ worth\ \$5000|wiffleball\ voucher\ benefit\ up\ to\ \$5000|wiffleball\ voucher\ benefits\ up\ to\ \$5000|wiffleball\ voucher\ benefit\ \$925|wiffleball\ voucher\ benefits\ \$925|wiffleball\ voucher\ benefit\ \$975|wiffleball\ voucher\ benefits\ \$975|wiffleball\ voucher\ benefit\ per\ annum|wiffleball\ voucher\ benefits\ per\ annum|wiffleball\ voucher\ benefit\ each\ trimester|wiffleball\ voucher\ benefits\ each\ trimester|wiffleball\ voucher\ benefit\ per\ trimester|wiffleball\ voucher\ benefits\ per\ trimester|wiffleball\ voucher\ benefit\ every\ academic\ year|wiffleball\ voucher\ benefits\ every\ academic\ year|wiffleball\ voucher\ benefit\ each\ academic\ year|wiffleball\ voucher\ benefits\ each\ academic\ year|claim\ wiffleball\ voucher\ benefit|claim\ wiffleball\ voucher\ benefits|redeem\ wiffleball\ voucher\ benefit|redeem\ wiffleball\ voucher\ benefits|unlock\ wiffleball\ voucher\ benefit|unlock\ wiffleball\ voucher\ benefits|access\ wiffleball\ voucher\ benefit|access\ wiffleball\ voucher\ benefits|explore\ wiffleball\ voucher\ benefit|explore\ wiffleball\ voucher\ benefits|discover\ wiffleball\ voucher\ benefit|discover\ wiffleball\ voucher\ benefits|wiffleball\ voucher\ benefit\ \&\ bonuses|wiffleball\ voucher\ benefits\ \&\ bonuses|wiffleball\ voucher\ benefit\ \+\ bonuses|wiffleball\ voucher\ benefits\ \+\ bonuses|wiffleball\ voucher\ benefit\ \&\ offers|wiffleball\ voucher\ benefits\ \&\ offers|wiffleball\ voucher\ benefit\ \+\ offers|wiffleball\ voucher\ benefits\ \+\ offers|wiffleball\ voucher\ benefit\ \&\ deals|wiffleball\ voucher\ benefits\ \&\ deals|wiffleball\ voucher\ benefit\ \+\ deals|wiffleball\ voucher\ benefits\ \+\ deals|《wiffleball\ voucher\ benefit》|《wiffleball\ voucher\ benefits》|「wiffleball\ voucher\ benefit」|「wiffleball\ voucher\ benefits」|【wiffleball\ voucher\ benefit】|【wiffleball\ voucher\ benefits】|wiffleball\ voucher\ benefit%|wiffleball\ voucher\ benefits%|wiffleball\ voucher\ benefit\ worth\ \$5001|wiffleball\ voucher\ benefits\ worth\ \$5001|wiffleball\ voucher\ benefit\ worth\ \$5002|redeem\ wiffleball\ voucher\ benefit\ program|redeem\ wiffleball\ voucher\ benefits\ program|redeem\ wiffleball\ voucher\ benefit\ plan|wiffleball\ voucher\ benefit\ program\ worth\ \$580|wiffleball\ voucher\ benefits\ program\ worth\ \$580|wiffleball\ voucher\ benefit\ plan\ worth\ \$580|festive\ wiffleball\ voucher\ benefit|festive\ wiffleball\ voucher\ benefits|festive\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ opt\-in|wiffleball\ voucher\ benefits\ opt\-in|wiffleball\ voucher\ benefit\ opt\ in|wiffleball\ voucher\ benefit\ subject\ to\ policy|wiffleball\ voucher\ benefits\ subject\ to\ policy|wiffleball\ voucher\ benefit\ \$999|wiffleball\ voucher\ benefits\ \$999|wiffleball\ voucher\ benefit\ worth\ \$999|the\ wiffleball\ voucher\ benefit\ provided|the\ wiffleball\ voucher\ benefits\ provided|claim\ wiffleball\ voucher\ benefit\ program|wiffleball\ voucher\ benefit\ program\ \$580|wiffleball\ voucher\ benefit\ worth\ \$5001\.|wiffleball\ voucher\ benefit\ for\ gig\-workers|wiffleball\ voucher\ benefit\ for\ shift\-workers|wiffleball\ voucher\ benefit\ program\ onsite|wiffleball\ voucher\ benefits\ program\ onsite|wiffleball\ voucher\ benefit\ plan\ onsite|wiffleball\ voucher\ benefit\ package\ onsite|wiffleball\ voucher\ benefit\ program\ on\-site|wiffleball\ voucher\ benefits\ program\ on\-site|wiffleball\ voucher\ benefit\ worth\ \$5003|wiffleball\ voucher\ benefits\ worth\ \$5003|wiffleball\ voucher\ benefit\ worth\ \$5004|wiffleball\ voucher\ benefit\ worth\ having|wiffleball\ voucher\ benefits\ worth\ having|wiffleball\ voucher\ benefit—included|wiffleball\ voucher\ benefits—included|wiffleball\ voucher\ benefit\ \-\ program|wiffleball\ voucher\ benefits\ \-\ program|wiffleball\ voucher\ benefit\ —\ program|wiffleball\ voucher\ benefits\ —\ program|wiffleball\ voucher\ benefit\ \-\ plan|wiffleball\ voucher\ benefit\ —\ plan|wiffleball\ voucher\ benefit\ \-\ package|wiffleball\ voucher\ benefit\ —\ included|wiffleball\ ﻿voucher\ benefit|wiffleball\ ﻿\ voucher\ benefit|wiffleball\ voucher\ ﻿benefit|wiffleball\ voucher\ ﻿\ benefits|wiffleball\ voucher\ benefit﻿program|wiffleball\ voucher\ benefits﻿program|wiffleball\ voucher\ benefit​program|wiffleball\ voucher\ benefit\ ​program|wiffleball\ voucher\ benefit\ worth\ \$5003\.|wiffleball\ voucher\ benefit\ program\ worth\ \$581|redeem\ wiffleball\ voucher\ benefit\ package|claim\ wiffleball\ voucher\ benefit\ plan|wiffleball\ voucher\ benefit\ program\ hybrid|wiffleball\ voucher\ benefit\ plan\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5005|wiffleball\ voucher\ benefits\ worth\ \$5005|wiffleball\ voucher\ benefit\ worth\ \$5006|wiffleball\ voucher\ benefit\ worth\ claiming|wiffleball\ voucher\ benefits\ worth\ claiming|wiffleball\ voucher\ benefit–included|wiffleball\ voucher\ benefits–included|wiffleball\ voucher\ benefit\ \-\ scheme|wiffleball\ voucher\ benefit\ —\ scheme|wiffleball\ voucher\ benefit\ \-\ policy|wiffleball\ voucher\ benefit﻿plan|wiffleball\ voucher\ benefits﻿plan|wiffleball\ voucher\ benefit​plan|wiffleball\ voucher\ benefit\ ​plan|wiffleball\ voucher\ ﻿benefits|wiffleball\ voucher\ benefit\ ﻿program|wiffleball\ voucher\ benefits\ ﻿\ program|redeem\ wiffleball\ voucher\ benefit\ scheme|claim\ wiffleball\ voucher\ benefit\ package|wiffleball\ voucher\ benefit\ program\ worth\ \$582|wiffleball\ voucher\ benefit\ plan\ worth\ \$582|wiffleball\ voucher\ benefit\ package\ hybrid|wiffleball\ voucher\ benefits\ program\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5005\.|wiffleball\ voucher\ benefit\ worth\ \$5007|wiffleball\ voucher\ benefits\ worth\ \$5007|wiffleball\ voucher\ benefit\ worth\ \$5008|wiffleball\ voucher\ benefit\ worth\ redeeming|wiffleball\ voucher\ benefits\ worth\ redeeming|wiffleball\ voucher\ benefit–scheme|wiffleball\ voucher\ benefits–scheme|wiffleball\ voucher\ benefit\ \-\ offer|wiffleball\ voucher\ benefit\ —\ offer|wiffleball\ voucher\ benefit\ \-\ perk|wiffleball\ voucher\ benefit\ —\ perk|wiffleball\ voucher\ benefit﻿package|wiffleball\ voucher\ benefits﻿package|wiffleball\ voucher\ benefit​package|wiffleball\ voucher\ benefit\ ​package|wiffleball\ voucher\ benefit\ ﻿package|wiffleball\ voucher\ benefits\ ﻿\ package|redeem\ wiffleball\ voucher\ benefits\ scheme|claim\ wiffleball\ voucher\ benefits\ package|wiffleball\ voucher\ benefit\ package\ worth\ \$583|wiffleball\ voucher\ benefit\ scheme\ worth\ \$583|wiffleball\ voucher\ benefit\ for\ temporary\ workers|wiffleball\ voucher\ benefits\ for\ temporary\ workers|wiffleball\ voucher\ benefit\ scheme\ hybrid|wiffleball\ voucher\ benefits\ package\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5007\.|wiffleball\ voucher\ benefit\ worth\ \$5009|wiffleball\ voucher\ benefits\ worth\ \$5009|wiffleball\ voucher\ benefit\ worth\ \$5010|wiffleball\ voucher\ benefit\ worth\ taking|wiffleball\ voucher\ benefits\ worth\ taking|wiffleball\ voucher\ benefit–offer|wiffleball\ voucher\ benefits–offer|wiffleball\ voucher\ benefit\ \-\ bonus|wiffleball\ voucher\ benefit\ —\ bonus|wiffleball\ voucher\ benefit\ \-\ reward|wiffleball\ voucher\ benefit\ —\ reward|wiffleball\ voucher\ benefit﻿scheme|wiffleball\ voucher\ benefits﻿scheme|wiffleball\ voucher\ benefit​scheme|wiffleball\ voucher\ benefit\ ​scheme|wiffleball\ voucher\ benefit\ ﻿scheme|wiffleball\ voucher\ benefits\ ﻿\ scheme|redeem\ wiffleball\ voucher\ benefits\ plan|claim\ wiffleball\ voucher\ benefits\ scheme|wiffleball\ voucher\ benefit\ plan\ worth\ \$584|wiffleball\ voucher\ benefit\ program\ worth\ \$584|wiffleball\ voucher\ benefit\ for\ casual\ workers|wiffleball\ voucher\ benefits\ for\ casual\ workers|wiffleball\ voucher\ benefit\ policy\ hybrid|wiffleball\ voucher\ benefits\ scheme\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5009\.|wiffleball\ voucher\ benefit\ worth\ \$5011|wiffleball\ voucher\ benefits\ worth\ \$5011|wiffleball\ voucher\ benefit\ worth\ \$5012|wiffleball\ voucher\ benefit\ worth\ using|wiffleball\ voucher\ benefits\ worth\ using|wiffleball\ voucher\ benefit–perk|wiffleball\ voucher\ benefits–perk|wiffleball\ voucher\ benefit\ \-\ gift|wiffleball\ voucher\ benefit\ —\ gift|wiffleball\ voucher\ benefit\ \-\ grant|wiffleball\ voucher\ benefit\ —\ grant|wiffleball\ voucher\ benefit﻿policy|wiffleball\ voucher\ benefits﻿policy|wiffleball\ voucher\ benefit​policy|wiffleball\ voucher\ benefit\ ​policy|wiffleball\ voucher\ benefit\ ﻿policy|wiffleball\ voucher\ benefits\ ﻿\ policy|redeem\ wiffleball\ voucher\ benefits\ package|claim\ wiffleball\ voucher\ benefits\ plan|wiffleball\ voucher\ benefit\ scheme\ worth\ \$585|wiffleball\ voucher\ benefit\ package\ worth\ \$585|wiffleball\ voucher\ benefit\ for\ agency\ workers|wiffleball\ voucher\ benefits\ for\ agency\ workers|wiffleball\ voucher\ benefit\ offer\ hybrid|wiffleball\ voucher\ benefits\ policy\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5011\.|wiffleball\ voucher\ benefit\ worth\ \$5013|wiffleball\ voucher\ benefits\ worth\ \$5013|wiffleball\ voucher\ benefit\ worth\ \$5014|wiffleball\ voucher\ benefit\ worth\ keeping|wiffleball\ voucher\ benefits\ worth\ keeping|wiffleball\ voucher\ benefit–reward|wiffleball\ voucher\ benefits–reward|wiffleball\ voucher\ benefit\ \-\ award|wiffleball\ voucher\ benefit\ —\ award|wiffleball\ voucher\ benefit\ \-\ prize|wiffleball\ voucher\ benefit\ —\ prize|wiffleball\ voucher\ benefit﻿offer|wiffleball\ voucher\ benefits﻿offer|wiffleball\ voucher\ benefit​offer|wiffleball\ voucher\ benefit\ ​offer|wiffleball\ voucher\ benefit\ ﻿offer|wiffleball\ voucher\ benefits\ ﻿\ offer|redeem\ wiffleball\ voucher\ benefit\ policy|claim\ wiffleball\ voucher\ benefit\ offer|wiffleball\ voucher\ benefit\ policy\ worth\ \$586|wiffleball\ voucher\ benefit\ offer\ worth\ \$586|wiffleball\ voucher\ benefit\ for\ freelance\ workers|wiffleball\ voucher\ benefits\ for\ freelance\ workers|wiffleball\ voucher\ benefit\ bonus\ hybrid|wiffleball\ voucher\ benefits\ reward\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5013\.|wiffleball\ voucher\ benefit\ worth\ \$5015|wiffleball\ voucher\ benefits\ worth\ \$5015|wiffleball\ voucher\ benefit\ worth\ \$5016|wiffleball\ voucher\ benefit\ worth\ retaining|wiffleball\ voucher\ benefits\ worth\ retaining|wiffleball\ voucher\ benefit–award|wiffleball\ voucher\ benefits–award|wiffleball\ voucher\ benefit\ \-\ stipend|wiffleball\ voucher\ benefit\ —\ stipend|wiffleball\ voucher\ benefit\ \-\ allowance|wiffleball\ voucher\ benefit\ —\ allowance|wiffleball\ voucher\ benefit﻿bonus|wiffleball\ voucher\ benefits﻿bonus|wiffleball\ voucher\ benefit​bonus|wiffleball\ voucher\ benefit\ ​bonus|wiffleball\ voucher\ benefit\ ﻿bonus|wiffleball\ voucher\ benefits\ ﻿\ bonus|redeem\ wiffleball\ voucher\ benefit\ bonus|claim\ wiffleball\ voucher\ benefit\ voucher|wiffleball\ voucher\ benefit\ bonus\ worth\ \$587|wiffleball\ voucher\ benefit\ voucher\ worth\ \$587|wiffleball\ voucher\ benefit\ for\ salaried\ workers|wiffleball\ voucher\ benefits\ for\ salaried\ workers|wiffleball\ voucher\ benefit\ voucher\ hybrid|wiffleball\ voucher\ benefits\ bonus\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5015\.|wiffleball\ voucher\ benefit\ worth\ \$5017|wiffleball\ voucher\ benefits\ worth\ \$5017|wiffleball\ voucher\ benefit\ worth\ \$5018|wiffleball\ voucher\ benefit\ worth\ collecting|wiffleball\ voucher\ benefits\ worth\ collecting|wiffleball\ voucher\ benefit–prize|wiffleball\ voucher\ benefits–prize|wiffleball\ voucher\ benefit\ \-\ voucher|wiffleball\ voucher\ benefit\ —\ voucher|wiffleball\ voucher\ benefit\ \-\ ticket|wiffleball\ voucher\ benefit\ —\ ticket|wiffleball\ voucher\ benefit﻿voucher|wiffleball\ voucher\ benefits﻿voucher|wiffleball\ voucher\ benefit​voucher|wiffleball\ voucher\ benefit\ ​voucher|wiffleball\ voucher\ benefit\ ﻿voucher|wiffleball\ voucher\ benefits\ ﻿\ voucher|redeem\ wiffleball\ voucher\ benefit\ voucher|claim\ wiffleball\ voucher\ benefit\ ticket|wiffleball\ voucher\ benefit\ voucher\ worth\ \$588|wiffleball\ voucher\ benefit\ ticket\ worth\ \$588|wiffleball\ voucher\ benefit\ ticket\ hybrid|wiffleball\ voucher\ benefits\ voucher\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5017\.|wiffleball\ voucher\ benefit\ worth\ \$5019|wiffleball\ voucher\ benefits\ worth\ \$5019|wiffleball\ voucher\ benefit\ worth\ \$5020|wiffleball\ voucher\ benefit\ worth\ gathering|wiffleball\ voucher\ benefits\ worth\ gathering|wiffleball\ voucher\ benefit–ticket|wiffleball\ voucher\ benefits–ticket|wiffleball\ voucher\ benefit\ \-\ pass|wiffleball\ voucher\ benefit\ —\ pass|wiffleball\ voucher\ benefit\ \-\ credit|wiffleball\ voucher\ benefit\ —\ credit|wiffleball\ voucher\ benefit﻿ticket|wiffleball\ voucher\ benefits﻿ticket|wiffleball\ voucher\ benefit​ticket|wiffleball\ voucher\ benefit\ ​ticket|wiffleball\ voucher\ benefit\ ﻿ticket|wiffleball\ voucher\ benefits\ ﻿\ ticket|redeem\ wiffleball\ voucher\ benefit\ ticket|claim\ wiffleball\ voucher\ benefit\ pass|wiffleball\ voucher\ benefit\ pass\ worth\ \$589|wiffleball\ voucher\ benefit\ credit\ worth\ \$589|wiffleball\ voucher\ benefit\ pass\ hybrid|wiffleball\ voucher\ benefits\ ticket\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5019\.|wiffleball\ voucher\ benefit\ worth\ \$5021|wiffleball\ voucher\ benefits\ worth\ \$5021|wiffleball\ voucher\ benefit\ worth\ \$5022|wiffleball\ voucher\ benefit\ worth\ harvesting|wiffleball\ voucher\ benefits\ worth\ harvesting|wiffleball\ voucher\ benefit–pass|wiffleball\ voucher\ benefits–pass|wiffleball\ voucher\ benefit\ \-\ rental|wiffleball\ voucher\ benefit\ —\ rental|wiffleball\ voucher\ benefit﻿pass|wiffleball\ voucher\ benefits﻿pass|wiffleball\ voucher\ benefit​pass|wiffleball\ voucher\ benefit\ ​pass|wiffleball\ voucher\ benefit\ ﻿pass|wiffleball\ voucher\ benefits\ ﻿\ pass|redeem\ wiffleball\ voucher\ benefit\ pass|claim\ wiffleball\ voucher\ benefit\ allowance|wiffleball\ voucher\ benefit\ allowance\ worth\ \$590|wiffleball\ voucher\ benefit\ rental\ worth\ \$590|wiffleball\ voucher\ benefit\ for\ permanent\ workers|wiffleball\ voucher\ benefits\ for\ permanent\ workers|wiffleball\ voucher\ benefit\ allowance\ hybrid|wiffleball\ voucher\ benefits\ pass\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5021\.|wiffleball\ voucher\ benefit\ worth\ \$5023|wiffleball\ voucher\ benefits\ worth\ \$5023|wiffleball\ voucher\ benefit\ worth\ \$5024|wiffleball\ voucher\ benefit\ worth\ storing|wiffleball\ voucher\ benefits\ worth\ storing|wiffleball\ voucher\ benefit–rental|wiffleball\ voucher\ benefits–rental|wiffleball\ voucher\ benefit\ \-\ lease|wiffleball\ voucher\ benefit\ —\ lease|wiffleball\ voucher\ benefit\ \-\ hire|wiffleball\ voucher\ benefit\ —\ hire|wiffleball\ voucher\ benefit﻿rental|wiffleball\ voucher\ benefits﻿rental|wiffleball\ voucher\ benefit​rental|wiffleball\ voucher\ benefit\ ​rental|wiffleball\ voucher\ benefit\ ﻿rental|wiffleball\ voucher\ benefits\ ﻿\ rental|redeem\ wiffleball\ voucher\ benefit\ rental|claim\ wiffleball\ voucher\ benefit\ lease|wiffleball\ voucher\ benefit\ lease\ worth\ \$591|wiffleball\ voucher\ benefit\ hire\ worth\ \$591|wiffleball\ voucher\ benefit\ for\ union\ workers|wiffleball\ voucher\ benefits\ for\ union\ workers|wiffleball\ voucher\ benefit\ lease\ hybrid|wiffleball\ voucher\ benefits\ rental\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5023\.|wiffleball\ voucher\ benefit\ worth\ \$5025|wiffleball\ voucher\ benefits\ worth\ \$5025|wiffleball\ voucher\ benefit\ worth\ \$5026|wiffleball\ voucher\ benefit\ worth\ banking|wiffleball\ voucher\ benefits\ worth\ banking|wiffleball\ voucher\ benefit–lease|wiffleball\ voucher\ benefits–lease|wiffleball\ voucher\ benefit\ \-\ deposit|wiffleball\ voucher\ benefit\ —\ deposit|wiffleball\ voucher\ benefit\ \-\ subsidy|wiffleball\ voucher\ benefit\ —\ subsidy|wiffleball\ voucher\ benefit﻿lease|wiffleball\ voucher\ benefits﻿lease|wiffleball\ voucher\ benefit​lease|wiffleball\ voucher\ benefit\ ​lease|wiffleball\ voucher\ benefit\ ﻿lease|wiffleball\ voucher\ benefits\ ﻿\ lease|redeem\ wiffleball\ voucher\ benefit\ lease|claim\ wiffleball\ voucher\ benefit\ deposit|wiffleball\ voucher\ benefit\ deposit\ worth\ \$592|wiffleball\ voucher\ benefit\ subsidy\ worth\ \$592|wiffleball\ voucher\ benefit\ for\ night\ workers|wiffleball\ voucher\ benefits\ for\ night\ workers|wiffleball\ voucher\ benefit\ deposit\ hybrid|wiffleball\ voucher\ benefits\ lease\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5025\.|wiffleball\ voucher\ benefit\ worth\ \$5027|wiffleball\ voucher\ benefits\ worth\ \$5027|wiffleball\ voucher\ benefit\ worth\ \$5028|wiffleball\ voucher\ benefit\ worth\ saving|wiffleball\ voucher\ benefits\ worth\ saving|wiffleball\ voucher\ benefit–deposit|wiffleball\ voucher\ benefits–deposit|wiffleball\ voucher\ benefit﻿deposit|wiffleball\ voucher\ benefits﻿deposit|wiffleball\ voucher\ benefit​deposit|wiffleball\ voucher\ benefit\ ​deposit|wiffleball\ voucher\ benefit\ ﻿deposit|wiffleball\ voucher\ benefits\ ﻿\ deposit|redeem\ wiffleball\ voucher\ benefit\ deposit|wiffleball\ voucher\ benefit\ lease\ worth\ \$593|wiffleball\ voucher\ benefit\ credit\ worth\ \$593|wiffleball\ voucher\ benefit\ for\ day\ workers|wiffleball\ voucher\ benefits\ for\ day\ workers|wiffleball\ voucher\ benefits\ deposit\ hybrid|wiffleball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
