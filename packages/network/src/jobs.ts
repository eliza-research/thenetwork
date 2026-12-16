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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ program|ninepins\ ticket\ provided\ benefit|ninepins\ ticket\ allowance\ benefit|ninepins\ ticket\ stipend\ benefit|ninepins\ ticket\ coverage\ benefit|ninepins\ ticket\ perk\ benefit\ program|ninepins\ ticket\ access\ benefit\ program|ninepins\ ticket\ benefit\ provided|employee\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ program\ provided|ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ included|ninepins\ ticket\ benefit\ package|includes\ ninepins\ ticket\ benefit|free\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\-program|ninepins\-ticket\ benefit\-program|ninepins\ ticket\ benefit\ plan|ninepins\ ticket\ benefit\ offered|ninepins\ ticket\ benefits\ program|ninepins\ ticket\-benefit|ninepins\-ticket\ benefit|ninepins\-ticket\-benefit|ninepins\ ticket\-benefit\ program|ninepins\ ticket\ benefits\ package|employee\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefits\ included|ninepins\-ticket\ benefits|ninepins\ ticket\ benefits\ plan|ninepins\ ticket\ benefits\ offered|includes\ ninepins\ ticket\ benefits|free\ ninepins\ ticket\ benefits|a\ ninepins\ ticket\ benefit|the\ ninepins\ ticket\ benefit|\(ninepins\ ticket\ benefit\)|ninepins\ ticket\ benefit\?|ninepins\ ticket\ benefit:|ninepins–ticket\ benefit|a\ ninepins\ ticket\ benefits|the\ ninepins\ ticket\ benefits|free\ ninepins\ ticket\ benefits\ program|includes\ ninepins\ ticket\ benefit\ program|free\ ninepins\ ticket\ benefit\ program|ninepins\ ticket\ benefit\ available|ninepins\ ticket\ benefits\ available|our\ ninepins\ ticket\ benefit|with\ ninepins\ ticket\ benefit|ninepins\ ticket–benefit|ninepins\ ticket\ benefit\ for\ employees|ninepins\ ticket\ benefits\ for\ employees|ninepins\ ticket\ benefit\ for\ staff|ninepins\ ticket\ benefits\ for\ staff|ninepins\ ticket\ benefit\ for\ all\ staff|ninepins\ ticket\ benefits\ for\ all\ staff|ninepins—ticket\ benefit|ninepins\ ticket—benefit|ninepins—ticket\ benefits|ninepins\ ticket—benefits|ninepins–ticket\ benefits|ninepins\ ticket–benefits|ninepins\ ticket\-benefits|ninepins\-ticket\-benefits|ninepins\ ticket\-benefits\ program|ninepins\-ticket\ benefits\ program|ninepins\ ticket\ benefit\ for\ all\ employees|ninepins\ ticket\ benefits\ for\ all\ employees|ninepins\-ticket\ benefit\ program|ninepins\-ticket\ benefit\ plan|ninepins\-ticket\ benefits\ plan|ninepins\ ticket\ benefit\ programs|ninepins\ ticket\ benefits\ programs|ninepins\ ticket\ benefits\-program|ninepins–ticket\ benefit\ program|ninepins—ticket\ benefit\ program|a\ ninepins\ ticket\ benefit\ program|the\ ninepins\ ticket\ benefit\ program|a\ ninepins\ ticket\ benefits\ program|ninepins–ticket–benefit|ninepins–ticket–benefits|ninepins—ticket—benefit|ninepins\ ticket\ benefit\ for\ team|ninepins\ ticket\ benefits\ for\ team|ninepins\ ticket\ benefit\ for\ the\ team|ninepins\ ticket\ benefits\ for\ the\ team|including\ ninepins\ ticket\ benefit|including\ ninepins\ ticket\ benefits|includes\ a\ ninepins\ ticket\ benefit|includes\ the\ ninepins\ ticket\ benefit|including\ a\ ninepins\ ticket\ benefit|including\ the\ ninepins\ ticket\ benefit|your\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ packages|ninepins\ ticket\ benefit\ plans|ninepins\ ticket\ benefits\ packages|ninepins\ ticket\ benefits\ plans|ninepins\ ticket\ benefit\ for\ everyone|ninepins\ ticket\ benefits\ for\ everyone|ninepins\ ticket\ benefit\ for\ members|ninepins\ ticket\ benefit\ for\ workers|ninepins—ticket—benefits|ninepins\ ticket\ benefit\ for\ team\ members|ninepins\ ticket\ benefit\ for\ colleagues|ninepins\ ticket\ benefits\ for\ colleagues|ninepins\ ticket\ benefit\ for\ teammates|ninepins\ ticket\ benefits\ for\ teammates|ninepins\ ticket\ benefits\ for\ workers|ninepins\ ticket\ benefit\ for\ all\ workers|ninepins\ ticket\ benefit\ for\ personnel|ninepins\ ticket\ benefits\ for\ personnel|ninepins\ ticket\ benefits\ for\ all\ workers|ninepins\ ticket\ benefits\ for\ all\ members|ninepins\ ticket\ benefit\ for\ all\ members|ninepins\ ticket\ benefit\ program\ for\ employees|ninepins\ ticket\ benefits\ program\ for\ employees|ninepins\ ticket\ benefit\ plan\ for\ staff|ninepins\ ticket\ benefits\ plan\ for\ staff|ninepins\ ticket\ benefit\ program\ for\ staff|ninepins\ ticket\ benefit\ plan\ for\ employees|ninepins\ ticket\ benefits\ program\ for\ staff|ninepins\ ticket\ benefits\ plan\ for\ employees|ninepins\ ticket\ benefit\ for\ our\ staff|ninepins\ ticket\ benefits\ for\ our\ staff|ninepins\ ticket\ benefit\ for\ our\ team|ninepins\ ticket\ benefits\ for\ our\ team|ninepins\ ticket\ benefit\ for\ our\ employees|employee\ ninepins\ ticket\ benefit\ program|employee\ ninepins\ ticket\ benefits\ program|employee\ ninepins\ ticket\ benefit\ plan|employees\ ninepins\ ticket\ benefit\ program|staff\ ninepins\ ticket\ benefit\ program|monthly\ ninepins\ ticket\ benefit|monthly\ ninepins\ ticket\ benefits|monthly\ ninepins\ ticket\ benefit\ program|monthly\ ninepins\ ticket\ benefits\ program|monthly\ ninepins\ ticket\ benefit\ plan|monthly\ ninepins\ ticket\ benefits\ plan|free\ ninepins\ ticket\ benefit\ plan|free\ ninepins\ ticket\ benefits\ plan|ninepins\ ticket\ benefit\ plan\ provided|ninepins\ ticket\ benefits\ plan\ provided|ninepins\ ticket\ benefit\ package\ provided|our\ ninepins\ ticket\ benefits|ninepins\-ticket\ benefit\ for\ staff|ninepins\-ticket\ benefits\ for\ staff|ninepins\-ticket\ benefit\ for\ employees|ninepins\-ticket\ benefit\ for\ team|ninepins\-ticket\ benefit\ for\ all\ employees|ninepins\-ticket\ benefit\ for\ all\ staff|ninepins\ ticket\ benefit\ for\ contractors|ninepins\ ticket\ benefits\ for\ contractors|ninepins\ ticket\ benefit\ scheme|ninepins\ ticket\ benefits\ scheme|a\ ninepins\-ticket\-benefit|a\ ninepins\-ticket\ benefit|a\ ninepins\ ticket\-benefit|the\ ninepins\-ticket\-benefit|the\ ninepins\-ticket\ benefits|the\ ninepins\ ticket\-benefits|the\ ninepins\-ticket\-benefits|ninepins\-ticket\ benefits\ programs|ninepins\-ticket\-benefits\ programs|ninepins\ ticket\-benefits\ programs|annual\ ninepins\ ticket\ benefit|annual\ ninepins\ ticket\ benefits|annual\ ninepins\ ticket\ benefit\ program|annual\ ninepins\ ticket\ benefit\ plan|ninepins\ ticket\ benefit\ for\ interns|ninepins\ ticket\ benefits\ for\ interns|ninepins\ ticket\ benefit\ program\ for\ interns|generous\ ninepins\ ticket\ benefit|generous\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ for\ you|ninepins\ ticket\ benefits\ for\ you|with\ a\ ninepins\ ticket\ benefit|with\ a\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ program\ for\ team|ninepins\ ticket\ benefits\ program\ for\ team|ninepins\ ticket\ benefit\ plan\ for\ team|ninepins\ ticket\ benefits\ plan\ for\ team|ninepins\ ticket\ benefit\ program\ for\ the\ team|ninepins\ ticket\ benefit\ plan\ for\ the\ team|ninepins\ ticket\ benefit\ program\ for\ our\ team|ninepins\ ticket\ benefit\ plan\ for\ our\ team|ninepins\ ticket\ benefit\ package\ for\ team|ninepins\ ticket\ benefits\ package\ for\ team|ninepins\ ticket\ benefit\ programs\ for\ team|ninepins\ ticket\ benefit\ plans\ for\ team|ninepins\ ticket\ benefit\ for\ new\ hires|ninepins\ ticket\ benefits\ for\ new\ hires|ninepins\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ninepins\ ticket\ benefit|quarterly\ ninepins\ ticket\ benefits|quarterly\ ninepins\ ticket\ benefit\ program|quarterly\ ninepins\ ticket\ benefit\ plan|ninepins\ tickets\ benefit|ninepins\ tickets\ benefits|ninepins\ ticket\ benefit\ monthly|ninepins\ ticket\ benefits\ monthly|wellness\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\.\.\.|ninepins\ ticket\ benefit\ program\ for\ all\ employees|ninepins\ ticket\ benefit\ plan\ for\ all\ staff|ninepins\ ticket\ benefit\ package\ for\ employees|ninepins\ ticket\ benefit\ program\ for\ contractors|ninepins\ ticket\ benefit\ scheme\ for\ employees|ninepins\ ticket\ benefit\ for\ all\ team\ members|ninepins\ ticket\ benefit\ available\ for\ employees|ninepins\ ticket\ benefit\ included\ for\ staff|ninepins\ ticket\ benefit\ stipend|ninepins\ ticket\ benefit\ of\ \$100|ninepins\ ticket\ benefits\ program\ for\ all\ employees|ninepins\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ninepins\ ticket\ benefit|free\ monthly\ ninepins\ ticket\ benefits|monthly\ free\ ninepins\ ticket\ benefit|free\ weekly\ ninepins\ ticket\ benefit|free\ annual\ ninepins\ ticket\ benefit|free\ quarterly\ ninepins\ ticket\ benefit|weekly\ ninepins\ ticket\ benefit|weekly\ ninepins\ ticket\ benefits|daily\ ninepins\ ticket\ benefit|daily\ ninepins\ ticket\ benefits|generous\ ninepins\ ticket\ benefit\ program|generous\ ninepins\ ticket\ benefits\ program|generous\ ninepins\ ticket\ benefit\ plan|generous\ ninepins\ ticket\ benefit\ package|monthly\ ninepins\ ticket\ benefit\ package|monthly\ ninepins\ ticket\ benefits\ package|annual\ ninepins\ ticket\ benefit\ package|quarterly\ ninepins\ ticket\ benefit\ package|weekly\ ninepins\ ticket\ benefit\ package|monthly\ ninepins\ ticket\ stipend\ benefit|ninepins\ ticket\ benefit\ entitlement|ninepins\ ticket\ benefits\ entitlement|ninepins\ ticket\ benefit\ offer|ninepins\ ticket\ benefits\ offer|ninepins\ ticket\ benefit\ perk|ninepins\ ticket\ benefits\ perk|ninepins\ ticket\ benefit\ available\ for\ staff|ninepins\ ticket\ benefit\ \(included\)|ninepins\ ticket\ benefits\ \(included\)|free\ ninepins\ ticket\ benefit\ for\ staff|free\ ninepins\ ticket\ benefits\ for\ staff|free\ ninepins\ ticket\ benefit\ for\ employees|free\ ninepins\ ticket\ benefits\ for\ employees|free\ ninepins\ ticket\ benefit\ for\ team|free\ ninepins\ ticket\ benefit\ for\ all\ staff|free\ ninepins\ ticket\ benefit\ for\ our\ staff|free\ ninepins\ ticket\ benefit\ for\ our\ team|our\ ninepins\ ticket\ benefit\ program|our\ ninepins\ ticket\ benefits\ program|our\ ninepins\ ticket\ benefit\ plan|our\ ninepins\ ticket\ benefits\ plan|our\ ninepins\ ticket\ benefit\ package|our\ ninepins\ ticket\ benefits\ package|your\ ninepins\ ticket\ benefit\ program|your\ ninepins\ ticket\ benefit\ plan|ninepins\ ticket\ benefit\ for\ remote\ staff|ninepins\ ticket\ benefits\ for\ remote\ staff|ninepins\ ticket\ benefit\ for\ remote\ employees|ninepins\ ticket\ benefits\ for\ remote\ employees|ninepins\ ticket\ benefit\ for\ remote\ team|ninepins\ ticket\ benefit\ for\ remote\ workers|ninepins\ ticket\ benefit\ for\ remote\ team\ members|remote\ ninepins\ ticket\ benefit|remote\ ninepins\ ticket\ benefits|remote\ ninepins\ ticket\ benefit\ program|ninepins\ ticket\ benefit\ for\ hybrid\ staff|ninepins\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ for\ on\-site\ staff|staff\ ninepins\ ticket\ benefit|staff\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ schemes|ninepins\ ticket\ benefits\ schemes|ninepins\ ticket\ benefit\ of\ \$50|ninepins\ ticket\ benefits\ of\ \$50|ninepins\ ticket\ benefit\ of\ \$25|ninepins\ ticket\ benefit\ of\ \$200|monthly\ free\ ninepins\ ticket\ benefits|free\ monthly\ ninepins\ ticket\ benefit\ program|with\ ninepins\ ticket\ benefits|with\ the\ ninepins\ ticket\ benefit|with\ the\ ninepins\ ticket\ benefits|our\ ninepins\ ticket\ benefit\ for\ staff|our\ ninepins\ ticket\ benefits\ for\ staff|our\ ninepins\ ticket\ benefit\ for\ employees|our\ ninepins\ ticket\ benefit\ for\ team|your\ ninepins\ ticket\ benefit\ for\ staff|ninepins\ ticket\ benefits\ provided|ninepins\ ticket\ benefit\ provided\ for\ staff|weekly\ ninepins\ ticket\ benefit\ program|weekly\ ninepins\ ticket\ benefits\ program|weekly\ ninepins\ ticket\ benefit\ plan|daily\ ninepins\ ticket\ benefit\ program|ninepins\ ticket\ benefit\ for\ part\-timers|ninepins\ ticket\ benefits\ for\ part\-timers|ninepins\ ticket\ benefit\ for\ part\-time\ staff|ninepins\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ninepins\ ticket\ benefit|complimentary\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ for\ vendors|ninepins\ ticket\ benefits\ for\ vendors|ninepins\ ticket\ benefit\ onsite|ninepins\ ticket\ benefits\ onsite|ninepins\ ticket\ benefit\ on\-site|ninepins\ ticket\ benefit\ for\ seasonal\ staff|ninepins\ ticket\ benefits\ for\ seasonal\ staff|ninepins\ ticket\ benefit\ for\ temporary\ staff|ninepins\ ticket\ benefits\ for\ temporary\ staff|ninepins\ ticket\ benefit\ for\ contract\ staff|ninepins\ ticket\ benefits\ for\ contract\ staff|ninepins\ ticket\ benefits\ for\ on\-site\ staff|ninepins\ ticket\ benefits\ for\ on\-site\ employees|ninepins\ ticket\ benefits\ for\ hybrid\ staff|ninepins\ ticket\ benefits\ for\ hybrid\ employees|ninepins\ ticket\ benefit\ for\ hybrid\ team|ninepins\ ticket\ benefits\ for\ hybrid\ team|ninepins\ ticket\ benefits\ for\ remote\ workers|ninepins\ ticket\ benefit\ for\ on\-site\ team|ninepins\ ticket\ benefits\ for\ on\-site\ team|ninepins\ ticket\ benefit\ for\ on\-site\ workers|ninepins\ ticket\ benefits\ for\ on\-site\ workers|ninepins\ ticket\ benefit\ included\ for\ everyone|ninepins\ ticket\ benefits\ included\ for\ everyone|ninepins\ ticket\ benefit\ \(free\)|ninepins\ ticket\ benefits\ \(free\)|ninepins\ ticket\ benefit\ for\ seasonal\ employees|ninepins\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ninepins\ ticket\ benefit|temporary\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ for\ seasonal\ workers|ninepins\ ticket\ benefits\ for\ seasonal\ workers|ninepins\ ticket\ benefit\ for\ contract\ workers|ninepins\ ticket\ benefits\ for\ contract\ workers|ninepins\ ticket\ benefit\ for\ hybrid\ workers|ninepins\ ticket\ benefits\ for\ hybrid\ workers|ninepins\ ticket\ benefit\ options|ninepins\ ticket\ benefits\ options|ninepins\ ticket\ benefit\ option|ninepins\ ticket\ benefit\ for\ volunteers|ninepins\ ticket\ benefits\ for\ volunteers|ninepins\ ticket\ benefits\?|ninepins\ ticket\ benefits:|ninepins\ ticket\ benefits\.|ninepins\ ticket\ benefits!|ninepins\ ticket\ benefits\)|ninepins\ ticket\ benefit\ included\ for\ all|employees\ ninepins\ ticket\ benefit|employees\ ninepins\ ticket\ benefits|a\ ninepins\ ticket\ benefit\ for\ employees|a\ ninepins\ ticket\ benefit\ for\ staff|the\ ninepins\ ticket\ benefit\ for\ employees|the\ ninepins\ ticket\ benefit\ for\ staff|ninepins\ ticket\ benefit\ for\ the\ whole\ team|ninepins\ ticket\ benefits\ for\ the\ whole\ team|ninepins\ ticket\ benefit\ for\ everybody|ninepins\ ticket\ benefits\ for\ everybody|paid\ ninepins\ ticket\ benefit|paid\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ reimbursement|ninepins\ ticket\ benefits\ reimbursement|ninepins\ ticket\ benefit\ for\ new\ staff|ninepins\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ninepins\ ticket\ benefit|includes\ generous\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ for\ new\ employees|ninepins\ ticket\ benefits\ for\ new\ employees|ninepins\ ticket\ benefit\ for\ all|ninepins\ ticket\ benefits\ for\ all|ninepins\ ticket\ benefit\ for\ the\ staff|ninepins\ ticket\ benefits\ for\ the\ staff|ninepins\ ticket\ benefit\ for\ the\ employees|ninepins\ ticket\ benefits\ for\ the\ employees|ninepins\ ticket\ benefit\ for\ people|ninepins\ ticket\ benefits\ for\ people|ninepins\ ticket\ benefit\ for\ the\ office|ninepins\ ticket\ benefits\ for\ the\ office|offers\ ninepins\ ticket\ benefit|offers\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ at\ no\ cost|ninepins\ ticket\ benefits\ at\ no\ cost|ninepins\ ticket\ benefit\ annually|ninepins\ ticket\ benefits\ annually|ninepins\ ticket\ benefit\ yearly|ninepins\ ticket\ benefits\ yearly|ninepins\ ticket\ benefit\ for\ staff\ members|ninepins\ ticket\ benefits\ for\ staff\ members|ninepins\ ticket\ benefit\ of\ \$75|ninepins\ ticket\ benefit\ of\ \$150|ninepins\ ticket\ benefit\ of\ \$1000|yearly\ ninepins\ ticket\ benefit|yearly\ ninepins\ ticket\ benefits|we\ offer\ a\ ninepins\ ticket\ benefit|we\ offer\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ applies|ninepins\ ticket\ benefits\ apply|ninepins\ ticket\ benefit\ eligibility|ninepins\ ticket\ benefits\ eligibility|ninepins\ ticket\ benefit\ for\ freelancers|ninepins\ ticket\ benefits\ for\ freelancers|ninepins\ ticket\ benefit\ for\ gig\ workers|ninepins\ ticket\ benefit\ for\ shift\ workers|ninepins\ ticket\ benefit\ for\ night\ staff|ninepins\ ticket\ benefit\ for\ weekend\ staff|ninepins\ ticket\ benefit\ for\ hourly\ staff|ninepins\ ticket\ benefit\ for\ managers|ninepins\ ticket\ benefit\ for\ directors|ninepins\ ticket\ benefit\ for\ drivers|ninepins\ ticket\ benefit\ for\ nurses|ninepins\ ticket\ benefit\ for\ trainees|ninepins\ ticket\ benefit\ for\ part\-time\ workers|ninepins\ ticket\ benefits\ for\ part\-time\ workers|ninepins\ ticket\ benefit\ for\ full\-time\ workers|ninepins\ ticket\ benefits\ for\ full\-time\ workers|ninepins\ ticket\ benefit\ for\ our\ contractors|ninepins\ ticket\ benefits\ for\ our\ contractors|ninepins\ ticket\ benefit\ of\ \$250|ninepins\ ticket\ benefit\ of\ \$300|ninepins\ ticket\ benefit\ worth\ \$100|ninepins\ ticket\ benefit\ worth\ \$500|ninepins\ ticket\ benefit\ up\ to\ \$100|ninepins\ ticket\ benefits\ up\ to\ \$100|ninepins\ ticket\ benefit\ \(monthly\)|ninepins\ ticket\ benefits\ \(monthly\)|ninepins\ ticket\ benefit\ \(remote\)|ninepins\ ticket\ benefit\ \(for\ employees\)|ninepins\ ticket\ benefit\ subsidy|ninepins\ ticket\ benefit\ discount|ninepins\ ticket\ benefit\ voucher|subsidized\ ninepins\ ticket\ benefit|subsidized\ ninepins\ ticket\ benefits|company\ ninepins\ ticket\ benefit|company\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ –\ program|ninepins\ ticket\ benefit\ –\ included|ninepins\ ticket\ benefit!!|ninepins\ ticket\ benefits!!|ninepins\ ticket\ benefit!\?|ninepins\ ticket\ benefit\ for\ students|ninepins\ ticket\ benefits\ for\ students|ninepins\ ticket\ benefit\ for\ learners|ninepins\ ticket\ benefits\ for\ learners|ninepins\ ticket\ benefit\ for\ pupils|ninepins\ ticket\ benefit\ for\ teachers|ninepins\ ticket\ benefit\ for\ parents|ninepins\ ticket\ benefit\ for\ graduates|ninepins\ ticket\ benefit\ for\ alumni|ninepins\ ticket\ benefit\ for\ a\ student|student\ ninepins\ ticket\ benefit|student\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ credit|ninepins\ ticket\ benefits\ credit|ninepins\ ticket\ benefit\ credits|ninepins\ ticket\ benefit\ worth\ \$250|ninepins\ ticket\ benefits\ worth\ \$250|ninepins\ ticket\ benefit\ worth\ \$50|ninepins\ ticket\ benefit\ worth\ \$200|ninepins\ ticket\ benefit\ worth\ \$75|ninepins\ ticket\ benefit\ worth\ \$150|ninepins\ ticket\ benefit\ of\ \$500|ninepins\ ticket\ benefits\ of\ \$500|ninepins\ ticket\ benefit\ up\ to\ \$250|ninepins\ ticket\ benefits\ up\ to\ \$250|ninepins\ ticket\ benefit\ allowance|ninepins\ ticket\ benefits\ allowance|ninepins\ ticket\ benefit\ cashback|ninepins\ ticket\ benefit\ rebate|ninepins\ ticket\ benefit\ refund|ninepins\ ticket\ benefit\-programs|ninepins\ ticket\ benefits\-programs|ninepins\ ticket\ benefit\-plans|ninepins\ ticket\ benefit\-packages|ninepins\ ticket\ benefit–program|ninepins\ ticket\ benefit–programs|ninepins\ ticket\ benefit–plan|ninepins\ ticket\ benefit–plans|ninepins\ ticket\ benefit–package|ninepins\ ticket\ benefit–packages|ninepins\ ticket\ benefits–program|ninepins\ ticket\ benefits–programs|ninepins\ ticket\ benefit—program|ninepins\ ticket\ benefit—programs|ninepins\ ticket\ benefit—plan|ninepins\ ticket\ benefit—package|ninepins\ ticket\ benefit\ \(staff\)|ninepins\ ticket\ benefits\ \(staff\)|ninepins\ ticket\ benefit\ \(employees\)|ninepins\ ticket\ benefit\ \(team\)|ninepins\ ticket\ benefit\ \(all\ staff\)|ninepins\ ticket\ benefit\ \(everyone\)|ninepins\ ticket\ benefit\ \(for\ staff\)|no\ ninepins\ ticket\ benefit|no\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ policy|ninepins\ ticket\ benefits\ policy|ninepins\ ticket\ benefit\ policies|ninepins\ ticket\ benefits–plan|ninepins\ ticket\ benefits–plans|ninepins\ ticket\ benefits–package|ninepins\ ticket\ benefits–packages|ninepins\ ticket\ benefits—program|ninepins\ ticket\ benefits—programs|ninepins\ ticket\ benefits—plan|ninepins\ ticket\ benefits—plans|ninepins\ ticket\ benefits—package|ninepins\ ticket\ benefits—packages|ninepins\ ticket\ benefit—plans|ninepins\ ticket\ benefit—packages|ninepins\ ticket\ benefit\-perk|ninepins\ ticket\ benefit\-perks|ninepins\ ticket\ benefits\-perk|ninepins\ ticket\ benefit\-scheme|ninepins\ ticket\ benefit\-schemes|ninepins\ ticket\ benefit\-option|ninepins\ ticket\ benefit\-options|ninepins\ ticket\ benefit\-policy|ninepins\ ticket\ benefit\-policies|ninepins\ ticket\ benefit\-entitlement|ninepins\ ticket\ benefit\-reimbursement|ninepins\ ticket\ benefit\-stipend|ninepins\ ticket\ benefit\-allowance|a\ ninepins\ ticket\ benefit\ plan|a\ ninepins\ ticket\ benefit\ plans|a\ ninepins\ ticket\ benefit\ package|a\ ninepins\ ticket\ benefit\ packages|a\ ninepins\ ticket\ benefits\ plan|a\ ninepins\ ticket\ benefits\ package|a\ ninepins\ ticket\ benefit\ perk|a\ ninepins\ ticket\ benefit\ scheme|a\ ninepins\ ticket\ benefit\ policy|the\ ninepins\ ticket\ benefit\ plan|the\ ninepins\ ticket\ benefit\ package|the\ ninepins\ ticket\ benefits\ plan|the\ ninepins\ ticket\ benefits\ package|the\ ninepins\ ticket\ benefit\ perk|the\ ninepins\ ticket\ benefit\ scheme|ninepins\ ticket\ benefit\ today|ninepins\ ticket\ benefits\ today|ninepins\ ticket\ benefit\ now|ninepins\ ticket\ benefits\ now|ninepins\ ticket\ benefit\ plan\ today|ninepins\ ticket\ benefit\ program\ today|ninepins\ ticket\ benefit\ of\ \$400|ninepins\ ticket\ benefits\ of\ \$400|ninepins\ ticket\ benefit\ worth\ \$400|ninepins\ ticket\ benefits\ worth\ \$400|ninepins\ ticket\ benefit\ up\ to\ \$400|ninepins\ ticket\ benefits\ up\ to\ \$400|ninepins\ ticket\ benefit\ of\ \$600|ninepins\ ticket\ benefits\ of\ \$600|ninepins\ ticket\ benefit\ worth\ \$600|ninepins\ ticket\ benefits\ worth\ \$600|ninepins\ ticket\ benefit\ up\ to\ \$600|ninepins\ ticket\ benefits\ up\ to\ \$600|ninepins\ ticket\ benefit\ of\ \$800|ninepins\ ticket\ benefits\ of\ \$800|ninepins\ ticket\ benefit\ worth\ \$800|ninepins\ ticket\ benefits\ worth\ \$800|ninepins\ ticket\ benefit\ up\ to\ \$800|ninepins\ ticket\ benefits\ up\ to\ \$800|ninepins\ ticket\ benefit\ for\ dads|ninepins\ ticket\ benefits\ for\ dads|ninepins\ ticket\ benefit\ for\ fathers|ninepins\ ticket\ benefits\ for\ fathers|ninepins\ ticket\ benefits\ for\ parents|ninepins\ ticket\ benefit\ for\ crew|ninepins\ ticket\ benefits\ for\ crew|ninepins\ ticket\ benefit\ for\ aides|ninepins\ ticket\ benefits\ for\ aides|ninepins\ ticket\ benefit\ for\ temps|ninepins\ ticket\ benefits\ for\ temps|ninepins\ ticket\ benefit\ for\ helpers|ninepins\ ticket\ benefits\ for\ helpers|ninepins\ ticket\ benefit\ for\ apprentices|ninepins\ ticket\ benefits\ for\ apprentices|ninepins\ ticket\ benefit\ for\ applicants|ninepins\ ticket\ benefits\ for\ applicants|ninepins\ ticket\ benefit\ for\ candidates|ninepins\ ticket\ benefits\ for\ candidates|ninepins\ ticket\ benefit\ for\ executives|ninepins\ ticket\ benefits\ for\ executives|ninepins\ ticket\ benefit\ bonus|ninepins\ ticket\ benefits\ bonus|ninepins\ ticket\ benefit\ grant|ninepins\ ticket\ benefits\ grant|ninepins\ ticket\ benefit\ points|ninepins\ ticket\ benefits\ points|ninepins\ ticket\ benefit\ reward|ninepins\ ticket\ benefits\ reward|ninepins\ ticket\ benefit\ coverage|ninepins\ ticket\ benefits\ coverage|ninepins\ ticket\ benefit\ fund|ninepins\ ticket\ benefits\ fund|ninepins\ ticket\ benefit\ support|ninepins\ ticket\ benefits\ support|additional\ ninepins\ ticket\ benefit|additional\ ninepins\ ticket\ benefits|extra\ ninepins\ ticket\ benefit|extra\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ \$400|ninepins\ ticket\ benefits\ \$400|ninepins\ ticket\ benefit\ \$600|ninepins\ ticket\ benefits\ \$600|ninepins\ ticket\ benefit\ \$800|ninepins\ ticket\ benefits\ \$800|ninepins\ ticket\ benefit\ \$900|ninepins\ ticket\ benefits\ \$900|ninepins\ ticket\ benefit\ of\ \$900|ninepins\ ticket\ benefits\ of\ \$900|ninepins\ ticket\ benefit\ worth\ \$900|ninepins\ ticket\ benefits\ worth\ \$900|ninepins\ ticket\ benefit\ up\ to\ \$900|ninepins\ ticket\ benefits\ up\ to\ \$900|ninepins\ ticket\ benefit\ for\ moms|ninepins\ ticket\ benefits\ for\ moms|ninepins\ ticket\ benefit\ for\ mothers|ninepins\ ticket\ benefits\ for\ mothers|ninepins\ ticket\ benefit\ for\ kids|ninepins\ ticket\ benefits\ for\ kids|ninepins\ ticket\ benefit\ for\ children|ninepins\ ticket\ benefits\ for\ children|ninepins\ ticket\ benefit\ for\ seniors|ninepins\ ticket\ benefits\ for\ seniors|ninepins\ ticket\ benefit\ for\ retirees|ninepins\ ticket\ benefits\ for\ retirees|ninepins\ ticket\ benefit\ for\ veterans|ninepins\ ticket\ benefits\ for\ veterans|ninepins\ ticket\ benefit\ for\ spouses|ninepins\ ticket\ benefits\ for\ spouses|ninepins\ ticket\ benefit\ for\ partners|ninepins\ ticket\ benefits\ for\ partners|ninepins\ ticket\ benefit\ for\ families|ninepins\ ticket\ benefits\ for\ families|ninepins\ ticket\ benefit\ for\ dependents|ninepins\ ticket\ benefits\ for\ dependents|ninepins\ ticket\ benefit\ card|ninepins\ ticket\ benefits\ card|ninepins\ ticket\ benefit\ pass|ninepins\ ticket\ benefits\ pass|ninepins\ ticket\ benefit\ access|ninepins\ ticket\ benefits\ access|ninepins\ ticket\ benefit\ entry|ninepins\ ticket\ benefits\ entry|ninepins\ ticket\ benefit\ \$1000|ninepins\ ticket\ benefits\ \$1000|ninepins\ ticket\ benefit\ worth\ \$1000|ninepins\ ticket\ benefits\ worth\ \$1000|ninepins\ ticket\ benefit\ up\ to\ \$1000|ninepins\ ticket\ benefits\ up\ to\ \$1000|ninepins\ ticket\ benefit\ \$125|ninepins\ ticket\ benefits\ \$125|ninepins\ ticket\ benefit\ \$175|ninepins\ ticket\ benefits\ \$175|ninepins\ ticket\ benefit\ for\ grandparents|ninepins\ ticket\ benefits\ for\ grandparents|ninepins\ ticket\ benefit\ for\ toddlers|ninepins\ ticket\ benefits\ for\ toddlers|ninepins\ ticket\ benefit\ for\ infants|ninepins\ ticket\ benefits\ for\ infants|ninepins\ ticket\ benefit\ for\ babies|ninepins\ ticket\ benefits\ for\ babies|ninepins\ ticket\ benefit\ for\ teens|ninepins\ ticket\ benefits\ for\ teens|ninepins\ ticket\ benefit\ for\ teenagers|ninepins\ ticket\ benefits\ for\ teenagers|ninepins\ ticket\ benefit\ for\ adults|ninepins\ ticket\ benefits\ for\ adults|ninepins\ ticket\ benefit\ for\ women|ninepins\ ticket\ benefits\ for\ women|ninepins\ ticket\ benefit\ for\ men|ninepins\ ticket\ benefits\ for\ men|ninepins\ ticket\ benefit\ for\ girls|ninepins\ ticket\ benefits\ for\ girls|ninepins\ ticket\ benefit\ for\ boys|ninepins\ ticket\ benefits\ for\ boys|ninepins\ ticket\ benefit\ ticket|ninepins\ ticket\ benefits\ ticket|ninepins\ ticket\ benefits\ voucher|ninepins\ ticket\ benefit\ membership|ninepins\ ticket\ benefits\ membership|ninepins\ ticket\ benefit\ subscription|ninepins\ ticket\ benefits\ subscription|ninepins\ ticket\ benefit\ \$1500|ninepins\ ticket\ benefits\ \$1500|ninepins\ ticket\ benefit\ worth\ \$1500|ninepins\ ticket\ benefits\ worth\ \$1500|ninepins\ ticket\ benefit\ up\ to\ \$1500|ninepins\ ticket\ benefits\ up\ to\ \$1500|ninepins\ ticket\ benefit\ \$225|ninepins\ ticket\ benefits\ \$225|ninepins\ ticket\ benefit\ \$275|ninepins\ ticket\ benefits\ \$275|ninepins\ ticket\ benefit\ is\ included|ninepins\ ticket\ benefits\ are\ included|ninepins\ ticket\ benefit\ is\ provided|ninepins\ ticket\ benefits\ are\ provided|ninepins\ ticket\ benefit\ \-\ included|ninepins\ ticket\ benefits\ \-\ included|ninepins\ ticket\ benefit\ \-\ provided|ninepins\ ticket\ benefits\ \-\ provided|a\ monthly\ ninepins\ ticket\ benefit|a\ monthly\ ninepins\ ticket\ benefits|the\ monthly\ ninepins\ ticket\ benefit|ninepins\ ticket\ benefit\ per\ month|ninepins\ ticket\ benefits\ per\ month|ninepins\ ticket\ benefit\ per\ year|ninepins\ ticket\ benefits\ per\ year|ninepins\ ticket\ benefit\ \(worth\ \$100\)|ninepins\ ticket\ benefits\ \(worth\ \$100\)|ninepins\ ticket\ benefit\ \&\ more|ninepins\ ticket\ benefits\ \&\ more|ninepins\ ticket\ benefit\ from\ day\ one|ninepins\ ticket\ benefits\ from\ day\ one|ninepins\ ticket\ benefit\ for\ every\ employee|ninepins\ ticket\ benefits\ for\ every\ employee|ninepins\ ticket\ benefit\ for\ each\ employee|ninepins\ ticket\ benefits\ for\ each\ employee|ninepins\ ticket\ benefit\ for\ every\ worker|ninepins\ ticket\ benefits\ for\ every\ worker|ninepins\ ticket\ benefit\ for\ each\ worker|ninepins\ ticket\ benefits\ for\ each\ worker|ninepins\ ticket\ benefit\ for\ employee|ninepins\ ticket\ benefits\ for\ employee|ninepins\ ticket\ benefit\ for\ worker|ninepins\ ticket\ benefits\ for\ worker|ninepins\ ticket\ benefit\ for\ all\ the\ staff|ninepins\ ticket\ benefits\ for\ all\ the\ staff|ninepins\ ticket\ benefit\ for\ all\ the\ employees|ninepins\ ticket\ benefits\ for\ all\ the\ employees|ninepins\ ticket\ benefit\ perks|ninepins\ ticket\ benefits\ perks|ninepins\ ticket\ benefit\ weekly|ninepins\ ticket\ benefits\ weekly|ninepins\ ticket\ benefit\ \$700|ninepins\ ticket\ benefits\ \$700|ninepins\ ticket\ benefit\ \$500|ninepins\ ticket\ benefits\ \$500|ninepins\ ticket\ benefit\ worth\ \$950|ninepins\ ticket\ benefits\ worth\ \$950|ninepins\ ticket\ benefit\ worth\ \$700|ninepins\ ticket\ benefits\ worth\ \$700|ninepins\ ticket\ benefit\ up\ to\ \$700|ninepins\ ticket\ benefits\ up\ to\ \$700|ninepins\ ticket\ benefit\ for\ sons|ninepins\ ticket\ benefits\ for\ sons|ninepins\ ticket\ benefit\ for\ daughters|ninepins\ ticket\ benefits\ for\ daughters|ninepins\ ticket\ benefit\ for\ siblings|ninepins\ ticket\ benefits\ for\ siblings|ninepins\ ticket\ benefit\ for\ brothers|ninepins\ ticket\ benefits\ for\ brothers|ninepins\ ticket\ benefit\ for\ sisters|ninepins\ ticket\ benefits\ for\ sisters|ninepins\ ticket\ benefit\ for\ husbands|ninepins\ ticket\ benefits\ for\ husbands|ninepins\ ticket\ benefit\ for\ wives|ninepins\ ticket\ benefits\ for\ wives|ninepins\ ticket\ benefit\ for\ grandchildren|ninepins\ ticket\ benefits\ for\ grandchildren|ninepins\ ticket\ benefit\ for\ nieces|ninepins\ ticket\ benefits\ for\ nieces|ninepins\ ticket\ benefit\ for\ nephews|ninepins\ ticket\ benefits\ for\ nephews|ninepins\ ticket\ benefit\ for\ uncles|ninepins\ ticket\ benefits\ for\ uncles|ninepins\ ticket\ benefit\ for\ aunts|ninepins\ ticket\ benefits\ for\ aunts|ninepins\ ticket\ benefit\ for\ cousins|ninepins\ ticket\ benefits\ for\ cousins|ninepins\ ticket\ benefit\ wallet|ninepins\ ticket\ benefits\ wallet|ninepins\ ticket\ benefit\ gift|ninepins\ ticket\ benefits\ gift|ninepins\ ticket\ benefit\ coupon|ninepins\ ticket\ benefits\ coupon|ninepins\ ticket\ benefit\ deal|ninepins\ ticket\ benefits\ deal|ninepins\ ticket\ benefit\ credit\ card|ninepins\ ticket\ benefits\ credit\ card|ninepins\ ticket\ benefit\ gift\ card|ninepins\ ticket\ benefits\ gift\ card|ninepins\ ticket\ benefit\ \$2000|ninepins\ ticket\ benefits\ \$2000|ninepins\ ticket\ benefit\ worth\ \$2000|ninepins\ ticket\ benefits\ worth\ \$2000|ninepins\ ticket\ benefit\ up\ to\ \$2000|ninepins\ ticket\ benefits\ up\ to\ \$2000|ninepins\ ticket\ benefit\ \$325|ninepins\ ticket\ benefits\ \$325|ninepins\ ticket\ benefit\ \$375|ninepins\ ticket\ benefits\ \$375|ninepins\ ticket\ benefit…|ninepins\ ticket\ benefits…|ninepins\ ticket\ benefit\ …|ninepins\ ticket\ benefits\ …|ninepins\ ticket\ benefit\-|ninepins\ ticket\ benefits\-|ninepins\ ticket\ benefit\ \-|ninepins\ ticket\ benefits\ \-|ninepins\ ticket\ benefit–|ninepins\ ticket\ benefits–|ninepins\ ticket\ benefit—|ninepins\ ticket\ benefits—|ninepins\ ticket\ benefit\ wallet\ for\ employees|ninepins\ ticket\ benefits\ wallet\ for\ employees|ninepins\ ticket\ benefit\ wallet\ for\ staff|ninepins\ ticket\ benefits\ wallet\ for\ staff|ninepins\ ticket\ benefit\ for\ in\-laws|ninepins\ ticket\ benefits\ for\ in\-laws|ninepins\ ticket\ benefit\ for\ stepchildren|ninepins\ ticket\ benefits\ for\ stepchildren|ninepins\ ticket\ benefit\ for\ stepkids|ninepins\ ticket\ benefits\ for\ stepkids|ninepins\ ticket\ benefit\ for\ foster\ children|ninepins\ ticket\ benefits\ for\ foster\ children|ninepins\ ticket\ benefit\ for\ adopted\ children|ninepins\ ticket\ benefits\ for\ adopted\ children|ninepins\ ticket\ benefit\ for\ godchildren|ninepins\ ticket\ benefits\ for\ godchildren|ninepins\ ticket\ benefit\ for\ grandsons|ninepins\ ticket\ benefits\ for\ grandsons|ninepins\ ticket\ benefit\ for\ granddaughters|ninepins\ ticket\ benefits\ for\ granddaughters|ninepins\ ticket\ benefit\ for\ great\-grandchildren|ninepins\ ticket\ benefits\ for\ great\-grandchildren|ninepins\ ticket\ benefit\ for\ parents\-in\-law|ninepins\ ticket\ benefits\ for\ parents\-in\-law|ninepins\ ticket\ benefit\ for\ mothers\-in\-law|ninepins\ ticket\ benefits\ for\ mothers\-in\-law|ninepins\ ticket\ benefit\ for\ fathers\-in\-law|ninepins\ ticket\ benefits\ for\ fathers\-in\-law|ninepins\ ticket\ benefit\ for\ sisters\-in\-law|ninepins\ ticket\ benefits\ for\ sisters\-in\-law|ninepins\ ticket\ benefit\ for\ brothers\-in\-law|ninepins\ ticket\ benefits\ for\ brothers\-in\-law|ninepins\ ticket\ benefit\ check|ninepins\ ticket\ benefits\ check|ninepins\ ticket\ benefit\ payout|ninepins\ ticket\ benefits\ payout|ninepins\ ticket\ benefit\ app|ninepins\ ticket\ benefits\ app|ninepins\ ticket\ benefit\ portal|ninepins\ ticket\ benefits\ portal|ninepins\ ticket\ benefit\ account|ninepins\ ticket\ benefits\ account|ninepins\ ticket\ benefit\ balance|ninepins\ ticket\ benefits\ balance|ninepins\ ticket\ benefit\ \$2500|ninepins\ ticket\ benefits\ \$2500|ninepins\ ticket\ benefit\ worth\ \$2500|ninepins\ ticket\ benefits\ worth\ \$2500|ninepins\ ticket\ benefit\ up\ to\ \$2500|ninepins\ ticket\ benefits\ up\ to\ \$2500|ninepins\ ticket\ benefit\ \$100|ninepins\ ticket\ benefits\ \$100|ninepins\ ticket\ benefit\ \$425|ninepins\ ticket\ benefits\ \$425|ninepins\ ticket\ benefit\ \$475|ninepins\ ticket\ benefits\ \$475|ninepins\ ticket\ benefit\ each\ month|ninepins\ ticket\ benefits\ each\ month|ninepins\ ticket\ benefit\ every\ month|ninepins\ ticket\ benefits\ every\ month|ninepins\ ticket\ benefit\ each\ year|ninepins\ ticket\ benefits\ each\ year|ninepins\ ticket\ benefit\ every\ year|ninepins\ ticket\ benefits\ every\ year|ninepins\ ticket\ benefit\ each\ week|ninepins\ ticket\ benefits\ each\ week|ninepins\ ticket\ benefit\ every\ week|ninepins\ ticket\ benefits\ every\ week|ninepins\ ticket\ benefit\ each\ day|ninepins\ ticket\ benefits\ each\ day|ninepins\ ticket\ benefit\ every\ day|ninepins\ ticket\ benefits\ every\ day|ninepins\ ticket\ benefit\ per\ week|ninepins\ ticket\ benefits\ per\ week|ninepins\ ticket\ benefit\ per\ day|ninepins\ ticket\ benefits\ per\ day|ninepins\ ticket\ benefit;|ninepins\ ticket\ benefits;|ninepins\ ticket\ benefit,|ninepins\ ticket\ benefits,|ninepins\ ticket\ benefit\ check\ for\ employees|ninepins\ ticket\ benefits\ check\ for\ employees|ninepins\ ticket\ benefit\ account\ for\ staff|ninepins\ ticket\ benefits\ account\ for\ staff|free\ ninepins\ ticket\ benefits\ for\ all\ staff|free\ ninepins\ ticket\ benefit\ for\ all\ employees|free\ ninepins\ ticket\ benefits\ for\ all\ employees|free\ ninepins\ ticket\ benefits\ for\ team|free\ ninepins\ ticket\ benefit\ for\ volunteers|free\ ninepins\ ticket\ benefits\ for\ volunteers|free\ ninepins\ ticket\ benefit\ for\ workers|free\ ninepins\ ticket\ benefits\ for\ workers|free\ ninepins\ ticket\ benefit\ for\ everyone|free\ ninepins\ ticket\ benefits\ for\ everyone|free\ ninepins\ ticket\ benefit\ for\ team\ members|free\ ninepins\ ticket\ benefits\ for\ team\ members|free\ ninepins\ ticket\ benefit\ for\ colleagues|free\ ninepins\ ticket\ benefits\ for\ colleagues|includes\ ninepins\ ticket\ benefit\ for\ staff|includes\ ninepins\ ticket\ benefits\ for\ staff|includes\ ninepins\ ticket\ benefit\ for\ employees|includes\ ninepins\ ticket\ benefits\ for\ employees|includes\ ninepins\ ticket\ benefit\ for\ all\ staff|includes\ ninepins\ ticket\ benefits\ for\ all\ staff|includes\ ninepins\ ticket\ benefit\ for\ all\ employees|includes\ ninepins\ ticket\ benefits\ for\ all\ employees|includes\ ninepins\ ticket\ benefit\ for\ team|includes\ ninepins\ ticket\ benefits\ for\ team|includes\ ninepins\ ticket\ benefit\ for\ volunteers|includes\ ninepins\ ticket\ benefits\ for\ volunteers|includes\ ninepins\ ticket\ benefit\ for\ workers|includes\ ninepins\ ticket\ benefits\ for\ workers|includes\ ninepins\ ticket\ benefit\ for\ everyone|includes\ ninepins\ ticket\ benefits\ for\ everyone|includes\ ninepins\ ticket\ benefit\ for\ team\ members|includes\ ninepins\ ticket\ benefits\ for\ team\ members|includes\ ninepins\ ticket\ benefit\ for\ colleagues|includes\ ninepins\ ticket\ benefits\ for\ colleagues|with\ ninepins\ ticket\ benefit\ for\ staff|with\ ninepins\ ticket\ benefits\ for\ staff|with\ ninepins\ ticket\ benefit\ for\ employees|with\ ninepins\ ticket\ benefits\ for\ employees|with\ ninepins\ ticket\ benefit\ for\ all\ staff|with\ ninepins\ ticket\ benefits\ for\ all\ staff|with\ ninepins\ ticket\ benefit\ for\ all\ employees|with\ ninepins\ ticket\ benefits\ for\ all\ employees|with\ ninepins\ ticket\ benefit\ for\ team|with\ ninepins\ ticket\ benefits\ for\ team|with\ ninepins\ ticket\ benefit\ for\ volunteers|with\ ninepins\ ticket\ benefits\ for\ volunteers|with\ ninepins\ ticket\ benefit\ for\ workers|with\ ninepins\ ticket\ benefits\ for\ workers|with\ ninepins\ ticket\ benefit\ for\ everyone|with\ ninepins\ ticket\ benefits\ for\ everyone|with\ ninepins\ ticket\ benefit\ for\ team\ members|with\ ninepins\ ticket\ benefits\ for\ team\ members|with\ ninepins\ ticket\ benefit\ for\ colleagues|with\ ninepins\ ticket\ benefits\ for\ colleagues|our\ ninepins\ ticket\ benefits\ for\ employees|our\ ninepins\ ticket\ benefit\ for\ all\ staff|our\ ninepins\ ticket\ benefits\ for\ all\ staff|our\ ninepins\ ticket\ benefit\ for\ all\ employees|our\ ninepins\ ticket\ benefits\ for\ all\ employees|our\ ninepins\ ticket\ benefits\ for\ team|our\ ninepins\ ticket\ benefit\ for\ volunteers|our\ ninepins\ ticket\ benefits\ for\ volunteers|our\ ninepins\ ticket\ benefit\ for\ workers|our\ ninepins\ ticket\ benefits\ for\ workers|our\ ninepins\ ticket\ benefit\ for\ everyone|our\ ninepins\ ticket\ benefits\ for\ everyone|our\ ninepins\ ticket\ benefit\ for\ team\ members|our\ ninepins\ ticket\ benefits\ for\ team\ members|our\ ninepins\ ticket\ benefit\ for\ colleagues|our\ ninepins\ ticket\ benefits\ for\ colleagues|your\ ninepins\ ticket\ benefits\ for\ staff|your\ ninepins\ ticket\ benefit\ for\ employees|your\ ninepins\ ticket\ benefits\ for\ employees|your\ ninepins\ ticket\ benefit\ for\ all\ staff|your\ ninepins\ ticket\ benefits\ for\ all\ staff|your\ ninepins\ ticket\ benefit\ for\ all\ employees|your\ ninepins\ ticket\ benefits\ for\ all\ employees|your\ ninepins\ ticket\ benefit\ for\ team|your\ ninepins\ ticket\ benefits\ for\ team|your\ ninepins\ ticket\ benefit\ for\ volunteers|your\ ninepins\ ticket\ benefits\ for\ volunteers|your\ ninepins\ ticket\ benefit\ for\ workers|your\ ninepins\ ticket\ benefits\ for\ workers|your\ ninepins\ ticket\ benefit\ for\ everyone|your\ ninepins\ ticket\ benefits\ for\ everyone|your\ ninepins\ ticket\ benefit\ for\ team\ members|your\ ninepins\ ticket\ benefits\ for\ team\ members|your\ ninepins\ ticket\ benefit\ for\ colleagues|your\ ninepins\ ticket\ benefits\ for\ colleagues|ninepins\ ticket\ benefit\ for\ widows|ninepins\ ticket\ benefits\ for\ widows|ninepins\ ticket\ benefit\ for\ widowers|ninepins\ ticket\ benefits\ for\ widowers|ninepins\ ticket\ benefit\ for\ orphans|ninepins\ ticket\ benefits\ for\ orphans|ninepins\ ticket\ benefit\ for\ foster\ parents|ninepins\ ticket\ benefits\ for\ foster\ parents|ninepins\ ticket\ benefit\ for\ single\ parents|ninepins\ ticket\ benefits\ for\ single\ parents|ninepins\ ticket\ benefit\ for\ new\ parents|ninepins\ ticket\ benefits\ for\ new\ parents|ninepins\ ticket\ benefit\ for\ expecting\ mothers|ninepins\ ticket\ benefits\ for\ expecting\ mothers|ninepins\ ticket\ benefit\ for\ pregnant\ women|ninepins\ ticket\ benefits\ for\ pregnant\ women|ninepins\ ticket\ benefit\ helpline|ninepins\ ticket\ benefits\ helpline|ninepins\ ticket\ benefit\ hotline|ninepins\ ticket\ benefits\ hotline|ninepins\ ticket\ benefit\ center|ninepins\ ticket\ benefits\ center|ninepins\ ticket\ benefit\ centre|ninepins\ ticket\ benefits\ centre|ninepins\ ticket\ benefit\ office|ninepins\ ticket\ benefits\ office|ninepins\ ticket\ benefit\ desk|ninepins\ ticket\ benefits\ desk|ninepins\ ticket\ benefit\ line|ninepins\ ticket\ benefits\ line|ninepins\ ticket\ benefit\ \$3000|ninepins\ ticket\ benefits\ \$3000|ninepins\ ticket\ benefit\ worth\ \$3000|ninepins\ ticket\ benefits\ worth\ \$3000|ninepins\ ticket\ benefit\ up\ to\ \$3000|ninepins\ ticket\ benefits\ up\ to\ \$3000|ninepins\ ticket\ benefit\ \$525|ninepins\ ticket\ benefits\ \$525|ninepins\ ticket\ benefit\ \$575|ninepins\ ticket\ benefits\ \$575|ninepins\ ticket\ benefit\ twice\ a\ month|ninepins\ ticket\ benefits\ twice\ a\ month|ninepins\ ticket\ benefit\ twice\ a\ year|ninepins\ ticket\ benefits\ twice\ a\ year|ninepins\ ticket\ benefit\ once\ a\ month|ninepins\ ticket\ benefits\ once\ a\ month|ninepins\ ticket\ benefit\ once\ a\ year|ninepins\ ticket\ benefits\ once\ a\ year|ninepins\ ticket\ benefit\.\.|ninepins\ ticket\ benefits\.\.|free\ ninepins\-ticket\ benefit|free\ ninepins\-ticket\ benefits|includes\ ninepins\-ticket\ benefit|includes\ ninepins\-ticket\ benefits|with\ ninepins\-ticket\ benefit|with\ ninepins\-ticket\ benefits|our\ ninepins\-ticket\ benefit|our\ ninepins\-ticket\ benefits|your\ ninepins\-ticket\ benefit|your\ ninepins\-ticket\ benefits|a\ ninepins\-ticket\ benefits|the\ ninepins\-ticket\ benefit|monthly\ ninepins\-ticket\ benefit|monthly\ ninepins\-ticket\ benefits|annual\ ninepins\-ticket\ benefit|annual\ ninepins\-ticket\ benefits|generous\ ninepins\-ticket\ benefit|generous\ ninepins\-ticket\ benefits|paid\ ninepins\-ticket\ benefit|paid\ ninepins\-ticket\ benefits|ninepins\-ticket\ benefits\ for\ employees|ninepins\-ticket\ benefits\ for\ all\ staff|ninepins\-ticket\ benefits\ for\ all\ employees|ninepins\-ticket\ benefits\ for\ team|ninepins\-ticket\ benefit\ for\ volunteers|ninepins\-ticket\ benefits\ for\ volunteers|ninepins\-ticket\ benefit\ for\ workers|ninepins\-ticket\ benefits\ for\ workers|ninepins\-ticket\ benefit\ for\ everyone|ninepins\-ticket\ benefits\ for\ everyone|ninepins\-ticket\ benefit\ for\ team\ members|ninepins\-ticket\ benefits\ for\ team\ members|ninepins\-ticket\ benefit\ for\ colleagues|ninepins\-ticket\ benefits\ for\ colleagues|ninepins\-ticket\ benefit\ for\ contractors|ninepins\-ticket\ benefits\ for\ contractors|ninepins\-ticket\ benefit\ for\ interns|ninepins\-ticket\ benefits\ for\ interns|ninepins\-ticket\ benefit\ package|ninepins\-ticket\ benefits\ package|ninepins\-ticket\ benefit\ scheme|ninepins\-ticket\ benefits\ scheme|ninepins\-ticket\ benefit\ policy|ninepins\-ticket\ benefits\ policy|ninepins\-ticket\ benefit\ perk|ninepins\-ticket\ benefits\ perk|ninepins\-ticket\ benefit\ options|ninepins\-ticket\ benefits\ options|ninepins\ ticket\ benefit\ \$3500|ninepins\ ticket\ benefits\ \$3500|ninepins\ ticket\ benefit\ worth\ \$3500|ninepins\ ticket\ benefits\ worth\ \$3500|ninepins\ ticket\ benefit\ up\ to\ \$3500|ninepins\ ticket\ benefits\ up\ to\ \$3500|ninepins\ ticket\ benefit\ \$625|ninepins\ ticket\ benefits\ \$625|ninepins\ ticket\ benefit\ \$675|ninepins\ ticket\ benefits\ \$675|ninepins\ ticket\ benefit\ for\ stepparents|ninepins\ ticket\ benefits\ for\ stepparents|ninepins\ ticket\ benefit\ for\ stepmothers|ninepins\ ticket\ benefits\ for\ stepmothers|ninepins\ ticket\ benefit\ for\ stepfathers|ninepins\ ticket\ benefits\ for\ stepfathers|ninepins\ ticket\ benefit\ for\ godparents|ninepins\ ticket\ benefits\ for\ godparents|ninepins\ ticket\ benefit\ for\ godmothers|ninepins\ ticket\ benefits\ for\ godmothers|ninepins\ ticket\ benefit\ for\ godfathers|ninepins\ ticket\ benefits\ for\ godfathers|ninepins\ ticket\ benefit\ for\ boyfriends|ninepins\ ticket\ benefits\ for\ boyfriends|ninepins\ ticket\ benefit\ for\ girlfriends|ninepins\ ticket\ benefits\ for\ girlfriends|ninepins\ ticket\ benefit\ marketplace|ninepins\ ticket\ benefits\ marketplace|ninepins\ ticket\ benefit\ store|ninepins\ ticket\ benefits\ store|ninepins\ ticket\ benefit\ shop|ninepins\ ticket\ benefits\ shop|ninepins\ ticket\ benefit\ catalog|ninepins\ ticket\ benefits\ catalog|ninepins\ ticket\ benefit\ catalogue|ninepins\ ticket\ benefits\ catalogue|ninepins\ ticket\ benefit\ directory|ninepins\ ticket\ benefits\ directory|ninepins\ ticket\ benefit\ guide|ninepins\ ticket\ benefits\ guide|ninepins\ ticket\ benefit\ handbook|ninepins\ ticket\ benefits\ handbook|ninepins\ ticket\ benefit\ every\ other\ month|ninepins\ ticket\ benefits\ every\ other\ month|ninepins\ ticket\ benefit\ every\ other\ year|ninepins\ ticket\ benefits\ every\ other\ year|ninepins\ ticket\ benefit\ every\ other\ week|ninepins\ ticket\ benefits\ every\ other\ week|ninepins\ ticket\ benefit\ twice\ weekly|ninepins\ ticket\ benefits\ twice\ weekly|ninepins\ ticket\ benefit\ twice\ monthly|ninepins\ ticket\ benefits\ twice\ monthly|ninepins\ ticket\ benefit\ twice\ yearly|ninepins\ ticket\ benefits\ twice\ yearly|ninepins\ ticket\ benefit\ once\ weekly|ninepins\ ticket\ benefits\ once\ weekly|ninepins\ ticket\ benefits\.\.\.|"ninepins\ ticket\ benefit"|"ninepins\ ticket\ benefits"|'ninepins\ ticket\ benefit'|'ninepins\ ticket\ benefits'|“ninepins\ ticket\ benefit”|“ninepins\ ticket\ benefits”|‘ninepins\ ticket\ benefit’|‘ninepins\ ticket\ benefits’|\[ninepins\ ticket\ benefit\]|\[ninepins\ ticket\ benefits\]|\{ninepins\ ticket\ benefit\}|\{ninepins\ ticket\ benefits\}|«ninepins\ ticket\ benefit»|«ninepins\ ticket\ benefits»|\(ninepins\ ticket\ benefit|\(ninepins\ ticket\ benefits|\[ninepins\ ticket\ benefit|\[ninepins\ ticket\ benefits|ninepins​\ ticket\ benefit|ninepins​\ ticket\ benefits|ninepins\ ticket\ bene​fit|ninepins\ ticket\ bene​fits|ninepins‌\ ticket\ benefit|ninepins‌\ ticket\ benefits|ninepins\ ticket\ bene‌fit|ninepins\ ticket\ bene‌fits|ninepins‍\ ticket\ benefit|ninepins‍\ ticket\ benefits|ninepins\ ticket\ bene‍fit|ninepins\ ticket\ bene‍fits|ninepins­\ ticket\ benefit|ninepins­\ ticket\ benefits|ninepins\ ticket\ bene­fit|ninepins\ ticket\ bene­fits|ninepins⁠\ ticket\ benefit|ninepins⁠\ ticket\ benefits|ninepins\ ticket\ bene⁠fit|ninepins\ ticket\ bene⁠fits|ninepins﻿\ ticket\ benefit|ninepins﻿\ ticket\ benefits|ninepins\ ticket\ bene﻿fit|ninepins\ ticket\ bene﻿fits|ninepins\ ticket\ benefit\ \&\ perks|ninepins\ ticket\ benefits\ \&\ perks|ninepins\ ticket\ benefit\ \+\ perks|ninepins\ ticket\ benefits\ \+\ perks|ninepins\ ticket\ benefit\ \&\ benefits|ninepins\ ticket\ benefits\ \&\ benefits|ninepins\ ticket\ benefit\ \+\ benefits|ninepins\ ticket\ benefits\ \+\ benefits|ninepins\ ticket\ benefit\ \&\ extras|ninepins\ ticket\ benefits\ \&\ extras|ninepins\ ticket\ benefit\ \+\ extras|ninepins\ ticket\ benefits\ \+\ extras|plus\ ninepins\ ticket\ benefit|plus\ ninepins\ ticket\ benefits|plus\ ninepins\ ticket\ benefit\ program|plus\ ninepins\ ticket\ benefits\ program|also\ ninepins\ ticket\ benefit|also\ ninepins\ ticket\ benefits|also\ ninepins\ ticket\ benefit\ program|also\ ninepins\ ticket\ benefits\ program|our\ ninepins\ ticket\ benefit\ scheme|our\ ninepins\ ticket\ benefits\ scheme|our\ ninepins\ ticket\ benefit\ perk|our\ ninepins\ ticket\ benefits\ perk|your\ ninepins\ ticket\ benefits\ program|your\ ninepins\ ticket\ benefits\ plan|your\ ninepins\ ticket\ benefit\ package|your\ ninepins\ ticket\ benefits\ package|your\ ninepins\ ticket\ benefit\ scheme|your\ ninepins\ ticket\ benefits\ scheme|your\ ninepins\ ticket\ benefit\ perk|your\ ninepins\ ticket\ benefits\ perk|the\ ninepins\ ticket\ benefits\ program|the\ ninepins\ ticket\ benefits\ scheme|the\ ninepins\ ticket\ benefits\ perk|a\ ninepins\ ticket\ benefits\ scheme|a\ ninepins\ ticket\ benefits\ perk|free\ ninepins\ ticket\ benefit\ package|free\ ninepins\ ticket\ benefits\ package|free\ ninepins\ ticket\ benefit\ scheme|free\ ninepins\ ticket\ benefits\ scheme|free\ ninepins\ ticket\ benefit\ perk|free\ ninepins\ ticket\ benefits\ perk|staff\ ninepins\ ticket\ benefits\ program|staff\ ninepins\ ticket\ benefit\ plan|staff\ ninepins\ ticket\ benefits\ plan|staff\ ninepins\ ticket\ benefit\ package|staff\ ninepins\ ticket\ benefits\ package|staff\ ninepins\ ticket\ benefit\ scheme|staff\ ninepins\ ticket\ benefits\ scheme|staff\ ninepins\ ticket\ benefit\ perk|staff\ ninepins\ ticket\ benefits\ perk|employee\ ninepins\ ticket\ benefits\ plan|employee\ ninepins\ ticket\ benefit\ package|employee\ ninepins\ ticket\ benefits\ package|employee\ ninepins\ ticket\ benefit\ scheme|employee\ ninepins\ ticket\ benefits\ scheme|employee\ ninepins\ ticket\ benefit\ perk|employee\ ninepins\ ticket\ benefits\ perk|monthly\ ninepins\ ticket\ benefit\ scheme|monthly\ ninepins\ ticket\ benefits\ scheme|monthly\ ninepins\ ticket\ benefit\ perk|monthly\ ninepins\ ticket\ benefits\ perk|annual\ ninepins\ ticket\ benefits\ program|annual\ ninepins\ ticket\ benefits\ plan|annual\ ninepins\ ticket\ benefits\ package|annual\ ninepins\ ticket\ benefit\ scheme|annual\ ninepins\ ticket\ benefits\ scheme|annual\ ninepins\ ticket\ benefit\ perk|annual\ ninepins\ ticket\ benefits\ perk|generous\ ninepins\ ticket\ benefits\ plan|generous\ ninepins\ ticket\ benefits\ package|generous\ ninepins\ ticket\ benefit\ scheme|generous\ ninepins\ ticket\ benefits\ scheme|generous\ ninepins\ ticket\ benefit\ perk|generous\ ninepins\ ticket\ benefits\ perk|paid\ ninepins\ ticket\ benefit\ program|paid\ ninepins\ ticket\ benefits\ program|paid\ ninepins\ ticket\ benefit\ plan|paid\ ninepins\ ticket\ benefits\ plan|paid\ ninepins\ ticket\ benefit\ package|paid\ ninepins\ ticket\ benefits\ package|paid\ ninepins\ ticket\ benefit\ scheme|paid\ ninepins\ ticket\ benefits\ scheme|paid\ ninepins\ ticket\ benefit\ perk|paid\ ninepins\ ticket\ benefits\ perk|includes\ ninepins\ ticket\ benefits\ program|includes\ ninepins\ ticket\ benefit\ plan|includes\ ninepins\ ticket\ benefits\ plan|includes\ ninepins\ ticket\ benefit\ package|includes\ ninepins\ ticket\ benefits\ package|includes\ ninepins\ ticket\ benefit\ scheme|includes\ ninepins\ ticket\ benefits\ scheme|includes\ ninepins\ ticket\ benefit\ perk|includes\ ninepins\ ticket\ benefits\ perk|with\ ninepins\ ticket\ benefit\ program|with\ ninepins\ ticket\ benefits\ program|with\ ninepins\ ticket\ benefit\ plan|with\ ninepins\ ticket\ benefits\ plan|with\ ninepins\ ticket\ benefit\ package|with\ ninepins\ ticket\ benefits\ package|with\ ninepins\ ticket\ benefit\ scheme|with\ ninepins\ ticket\ benefits\ scheme|with\ ninepins\ ticket\ benefit\ perk|with\ ninepins\ ticket\ benefits\ perk|ninepins\ ticket\ benefit\ for\ fiances|ninepins\ ticket\ benefits\ for\ fiances|ninepins\ ticket\ benefit\ for\ fiancees|ninepins\ ticket\ benefits\ for\ fiancees|ninepins\ ticket\ benefit\ for\ roommates|ninepins\ ticket\ benefits\ for\ roommates|ninepins\ ticket\ benefit\ for\ housemates|ninepins\ ticket\ benefits\ for\ housemates|ninepins\ ticket\ benefit\ for\ neighbors|ninepins\ ticket\ benefits\ for\ neighbors|ninepins\ ticket\ benefit\ for\ neighbours|ninepins\ ticket\ benefits\ for\ neighbours|ninepins\ ticket\ benefit\ for\ guests|ninepins\ ticket\ benefits\ for\ guests|ninepins\ ticket\ benefit\ for\ visitors|ninepins\ ticket\ benefits\ for\ visitors|ninepins\ ticket\ benefit\ lounge|ninepins\ ticket\ benefits\ lounge|ninepins\ ticket\ benefit\ room|ninepins\ ticket\ benefits\ room|ninepins\ ticket\ benefit\ space|ninepins\ ticket\ benefits\ space|ninepins\ ticket\ benefit\ area|ninepins\ ticket\ benefits\ area|ninepins\ ticket\ benefit\ zone|ninepins\ ticket\ benefits\ zone|ninepins\ ticket\ benefit\ corner|ninepins\ ticket\ benefits\ corner|ninepins\ ticket\ benefit\ hub|ninepins\ ticket\ benefits\ hub|ninepins\ ticket\ benefit\ club|ninepins\ ticket\ benefits\ club|ninepins\ ticket\ benefit\ \$4000|ninepins\ ticket\ benefits\ \$4000|ninepins\ ticket\ benefit\ worth\ \$4000|ninepins\ ticket\ benefits\ worth\ \$4000|ninepins\ ticket\ benefit\ up\ to\ \$4000|ninepins\ ticket\ benefits\ up\ to\ \$4000|ninepins\ ticket\ benefit\ \$725|ninepins\ ticket\ benefits\ \$725|ninepins\ ticket\ benefit\ \$775|ninepins\ ticket\ benefits\ \$775|ninepins\ ticket\ benefit\ every\ fortnight|ninepins\ ticket\ benefits\ every\ fortnight|ninepins\ ticket\ benefit\ fortnightly|ninepins\ ticket\ benefits\ fortnightly|ninepins\ ticket\ benefit\ biweekly|ninepins\ ticket\ benefits\ biweekly|ninepins\ ticket\ benefit\ every\ two\ weeks|ninepins\ ticket\ benefits\ every\ two\ weeks|ninepins\ ticket\ benefit\ every\ two\ months|ninepins\ ticket\ benefits\ every\ two\ months|ninepins\ ticket\ benefit\~|ninepins\ ticket\ benefits\~|ninepins\ ticket\ benefit\*|ninepins\ ticket\ benefits\*|ninepins\ ticket\ benefit\ for\ landlords|ninepins\ ticket\ benefits\ for\ landlords|ninepins\ ticket\ benefit\ for\ landladies|ninepins\ ticket\ benefits\ for\ landladies|ninepins\ ticket\ benefit\ for\ tenants|ninepins\ ticket\ benefits\ for\ tenants|ninepins\ ticket\ benefit\ for\ renters|ninepins\ ticket\ benefits\ for\ renters|ninepins\ ticket\ benefit\ for\ homeowners|ninepins\ ticket\ benefits\ for\ homeowners|ninepins\ ticket\ benefit\ for\ residents|ninepins\ ticket\ benefits\ for\ residents|ninepins\ ticket\ benefit\ for\ occupants|ninepins\ ticket\ benefits\ for\ occupants|ninepins\ ticket\ benefit\ for\ dwellers|ninepins\ ticket\ benefits\ for\ dwellers|ninepins\ ticket\ benefit\ for\ lodgers|ninepins\ ticket\ benefits\ for\ lodgers|ninepins\ ticket\ benefit\ for\ boarders|ninepins\ ticket\ benefits\ for\ boarders|ninepins\ ticket\ benefit\ arena|ninepins\ ticket\ benefits\ arena|ninepins\ ticket\ benefit\ stadium|ninepins\ ticket\ benefits\ stadium|ninepins\ ticket\ benefit\ venue|ninepins\ ticket\ benefits\ venue|ninepins\ ticket\ benefit\ campus|ninepins\ ticket\ benefits\ campus|ninepins\ ticket\ benefit\ facility|ninepins\ ticket\ benefits\ facility|ninepins\ ticket\ benefit\ complex|ninepins\ ticket\ benefits\ complex|ninepins\ ticket\ benefit\ pavilion|ninepins\ ticket\ benefits\ pavilion|ninepins\ ticket\ benefit\ terrace|ninepins\ ticket\ benefits\ terrace|ninepins\ ticket\ benefit\ balcony|ninepins\ ticket\ benefits\ balcony|ninepins\ ticket\ benefit\ deck|ninepins\ ticket\ benefits\ deck|ninepins\ ticket\ benefit\ patio|ninepins\ ticket\ benefits\ patio|ninepins\ ticket\ benefit\ \$4500|ninepins\ ticket\ benefits\ \$4500|ninepins\ ticket\ benefit\ worth\ \$4500|ninepins\ ticket\ benefits\ worth\ \$4500|ninepins\ ticket\ benefit\ up\ to\ \$4500|ninepins\ ticket\ benefits\ up\ to\ \$4500|ninepins\ ticket\ benefit\ \$825|ninepins\ ticket\ benefits\ \$825|ninepins\ ticket\ benefit\ \$875|ninepins\ ticket\ benefits\ \$875|ninepins\ ticket\ benefit\ each\ quarter|ninepins\ ticket\ benefits\ each\ quarter|ninepins\ ticket\ benefit\ per\ quarter|ninepins\ ticket\ benefits\ per\ quarter|ninepins\ ticket\ benefit\ every\ semester|ninepins\ ticket\ benefits\ every\ semester|ninepins\ ticket\ benefit\ each\ semester|ninepins\ ticket\ benefits\ each\ semester|ninepins\ ticket\ benefit\ per\ semester|ninepins\ ticket\ benefits\ per\ semester|ninepins\ ticket\ benefit\ every\ trimester|ninepins\ ticket\ benefits\ every\ trimester|ninepins\ ticket\ benefit\^|ninepins\ ticket\ benefits\^|ninepins\ ticket\ benefit\#|ninepins\ ticket\ benefits\#|ninepins\ ticket\ benefit@|ninepins\ ticket\ benefits@|•ninepins\ ticket\ benefit|•ninepins\ ticket\ benefits|\*\ ninepins\ ticket\ benefit|\*\ ninepins\ ticket\ benefits|>\ ninepins\ ticket\ benefit|>\ ninepins\ ticket\ benefits|—\ ninepins\ ticket\ benefit|—\ ninepins\ ticket\ benefits|–\ ninepins\ ticket\ benefit|–\ ninepins\ ticket\ benefits|enjoy\ ninepins\ ticket\ benefit|enjoy\ ninepins\ ticket\ benefits|enjoy\ ninepins\ ticket\ benefit\ program|enjoy\ ninepins\ ticket\ benefits\ program|get\ ninepins\ ticket\ benefit|get\ ninepins\ ticket\ benefits|get\ ninepins\ ticket\ benefit\ program|get\ ninepins\ ticket\ benefits\ program|receive\ ninepins\ ticket\ benefit|receive\ ninepins\ ticket\ benefits|receive\ ninepins\ ticket\ benefit\ program|receive\ ninepins\ ticket\ benefits\ program|offering\ ninepins\ ticket\ benefit|offering\ ninepins\ ticket\ benefits|offering\ ninepins\ ticket\ benefit\ program|offering\ ninepins\ ticket\ benefits\ program|providing\ ninepins\ ticket\ benefit|providing\ ninepins\ ticket\ benefits|providing\ ninepins\ ticket\ benefit\ program|providing\ ninepins\ ticket\ benefits\ program|featuring\ ninepins\ ticket\ benefit|featuring\ ninepins\ ticket\ benefits|featuring\ ninepins\ ticket\ benefit\ program|featuring\ ninepins\ ticket\ benefits\ program|ninepins\ ticket\ benefit\ \&\ rewards|ninepins\ ticket\ benefits\ \&\ rewards|ninepins\ ticket\ benefit\ \+\ rewards|ninepins\ ticket\ benefits\ \+\ rewards|ninepins\ ticket\ benefit\ \&\ savings|ninepins\ ticket\ benefits\ \&\ savings|ninepins\ ticket\ benefit\ \+\ savings|ninepins\ ticket\ benefits\ \+\ savings|ninepins\ ticket\ benefit\ \&\ discounts|ninepins\ ticket\ benefits\ \&\ discounts|ninepins\ ticket\ benefit\ \+\ discounts|ninepins\ ticket\ benefits\ \+\ discounts|‹ninepins\ ticket\ benefit›|‹ninepins\ ticket\ benefits›|„ninepins\ ticket\ benefit“|„ninepins\ ticket\ benefits“|〈ninepins\ ticket\ benefit〉|〈ninepins\ ticket\ benefits〉|​ninepins\ ticket\ benefit|​ninepins\ ticket\ benefits|ninepins\ ticket\ benefit​|ninepins\ ticket\ benefits​|⁠ninepins\ ticket\ benefit|⁠ninepins\ ticket\ benefits|ninepins\ ticket\ benefit⁠|ninepins\ ticket\ benefits⁠|﻿ninepins\ ticket\ benefit|﻿ninepins\ ticket\ benefits|ninepins\ ticket\ benefit﻿|ninepins\ ticket\ benefits﻿|great\ ninepins\ ticket\ benefit|great\ ninepins\ ticket\ benefits|great\ ninepins\ ticket\ benefit\ program|discounted\ ninepins\ ticket\ benefit|discounted\ ninepins\ ticket\ benefits|discounted\ ninepins\ ticket\ benefit\ program|employer\-paid\ ninepins\ ticket\ benefit|employer\-paid\ ninepins\ ticket\ benefits|employer\-paid\ ninepins\ ticket\ benefit\ program|company\-paid\ ninepins\ ticket\ benefit|company\-paid\ ninepins\ ticket\ benefits|company\-paid\ ninepins\ ticket\ benefit\ program|exclusive\ ninepins\ ticket\ benefit|exclusive\ ninepins\ ticket\ benefits|exclusive\ ninepins\ ticket\ benefit\ program|premium\ ninepins\ ticket\ benefit|premium\ ninepins\ ticket\ benefits|premium\ ninepins\ ticket\ benefit\ program|ninepins\ ticket\ benefit\ after\ probation|ninepins\ ticket\ benefits\ after\ probation|ninepins\ ticket\ benefit\ for\ part\-time\ employees|ninepins\ ticket\ benefits\ for\ part\-time\ employees|ninepins\ ticket\ benefit\ for\ full\-time\ employees|ninepins\ ticket\ benefits\ for\ full\-time\ employees|ninepins\ ticket\ benefit\?\?|ninepins\ ticket\ benefits\?\?|ninepins\ ticket\ benefits!\?|ninepins\ ticket\ benefit\ for\ customers|ninepins\ ticket\ benefits\ for\ customers|ninepins\ ticket\ benefit\ for\ clients|ninepins\ ticket\ benefits\ for\ clients|ninepins\ ticket\ benefits\ for\ members|ninepins\ ticket\ benefit\ for\ subscribers|ninepins\ ticket\ benefits\ for\ subscribers|ninepins\ ticket\ benefit\ for\ patrons|ninepins\ ticket\ benefits\ for\ patrons|ninepins\ ticket\ benefit\ for\ shoppers|ninepins\ ticket\ benefits\ for\ shoppers|ninepins\ ticket\ benefit\ for\ buyers|ninepins\ ticket\ benefits\ for\ buyers|ninepins\ ticket\ benefit\ for\ users|ninepins\ ticket\ benefits\ for\ users|ninepins\ ticket\ benefit\ studio|ninepins\ ticket\ benefits\ studio|ninepins\ ticket\ benefit\ gymnasium|ninepins\ ticket\ benefits\ gymnasium|ninepins\ ticket\ benefit\ courtyard|ninepins\ ticket\ benefits\ courtyard|ninepins\ ticket\ benefit\ garden|ninepins\ ticket\ benefits\ garden|ninepins\ ticket\ benefit\ rooftop|ninepins\ ticket\ benefits\ rooftop|ninepins\ ticket\ benefit\ clubhouse|ninepins\ ticket\ benefits\ clubhouse|ninepins\ ticket\ benefit\ lodge|ninepins\ ticket\ benefits\ lodge|ninepins\ ticket\ benefit\ resort|ninepins\ ticket\ benefits\ resort|ninepins\ ticket\ benefit\ \$5000|ninepins\ ticket\ benefits\ \$5000|ninepins\ ticket\ benefit\ worth\ \$5000|ninepins\ ticket\ benefits\ worth\ \$5000|ninepins\ ticket\ benefit\ up\ to\ \$5000|ninepins\ ticket\ benefits\ up\ to\ \$5000|ninepins\ ticket\ benefit\ \$925|ninepins\ ticket\ benefits\ \$925|ninepins\ ticket\ benefit\ \$975|ninepins\ ticket\ benefits\ \$975|ninepins\ ticket\ benefit\ per\ annum|ninepins\ ticket\ benefits\ per\ annum|ninepins\ ticket\ benefit\ each\ trimester|ninepins\ ticket\ benefits\ each\ trimester|ninepins\ ticket\ benefit\ per\ trimester|ninepins\ ticket\ benefits\ per\ trimester|ninepins\ ticket\ benefit\ every\ academic\ year|ninepins\ ticket\ benefits\ every\ academic\ year|ninepins\ ticket\ benefit\ each\ academic\ year|ninepins\ ticket\ benefits\ each\ academic\ year|claim\ ninepins\ ticket\ benefit|claim\ ninepins\ ticket\ benefits|redeem\ ninepins\ ticket\ benefit|redeem\ ninepins\ ticket\ benefits|unlock\ ninepins\ ticket\ benefit|unlock\ ninepins\ ticket\ benefits|access\ ninepins\ ticket\ benefit|access\ ninepins\ ticket\ benefits|explore\ ninepins\ ticket\ benefit|explore\ ninepins\ ticket\ benefits|discover\ ninepins\ ticket\ benefit|discover\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ \&\ bonuses|ninepins\ ticket\ benefits\ \&\ bonuses|ninepins\ ticket\ benefit\ \+\ bonuses|ninepins\ ticket\ benefits\ \+\ bonuses|ninepins\ ticket\ benefit\ \&\ offers|ninepins\ ticket\ benefits\ \&\ offers|ninepins\ ticket\ benefit\ \+\ offers|ninepins\ ticket\ benefits\ \+\ offers|ninepins\ ticket\ benefit\ \&\ deals|ninepins\ ticket\ benefits\ \&\ deals|ninepins\ ticket\ benefit\ \+\ deals|ninepins\ ticket\ benefits\ \+\ deals|《ninepins\ ticket\ benefit》|《ninepins\ ticket\ benefits》|「ninepins\ ticket\ benefit」|「ninepins\ ticket\ benefits」|【ninepins\ ticket\ benefit】|【ninepins\ ticket\ benefits】|ninepins\ ticket\ benefit%|ninepins\ ticket\ benefits%|amazing\ ninepins\ ticket\ benefit|amazing\ ninepins\ ticket\ benefits|amazing\ ninepins\ ticket\ benefit\ program|wonderful\ ninepins\ ticket\ benefit|wonderful\ ninepins\ ticket\ benefits|wonderful\ ninepins\ ticket\ benefit\ program|outstanding\ ninepins\ ticket\ benefit|outstanding\ ninepins\ ticket\ benefits|outstanding\ ninepins\ ticket\ benefit\ program|exceptional\ ninepins\ ticket\ benefit|exceptional\ ninepins\ ticket\ benefits|exceptional\ ninepins\ ticket\ benefit\ program|special\ ninepins\ ticket\ benefit|special\ ninepins\ ticket\ benefits|special\ ninepins\ ticket\ benefit\ program|unique\ ninepins\ ticket\ benefit|unique\ ninepins\ ticket\ benefits|unique\ ninepins\ ticket\ benefit\ program|\$200\ ninepins\ ticket\ benefit|\$200\ ninepins\ ticket\ benefits|\$500\ ninepins\ ticket\ benefit|\$500\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ up\ to\ \$500|ninepins\ ticket\ benefits\ up\ to\ \$500|ninepins\ ticket\ benefit\ on\ fridays|ninepins\ ticket\ benefits\ on\ fridays|ninepins\ ticket\ benefit\ on\ weekends|ninepins\ ticket\ benefits\ on\ weekends|ninepins\ ticket\ benefit\ every\ friday|ninepins\ ticket\ benefit\ each\ friday|ninepins\ ticket\ benefit\ for\ athletes|ninepins\ ticket\ benefits\ for\ athletes|ninepins\ ticket\ benefit\ for\ players|ninepins\ ticket\ benefits\ for\ players|ninepins\ ticket\ benefit\ for\ coaches|ninepins\ ticket\ benefits\ for\ coaches|ninepins\ ticket\ benefit\ for\ referees|ninepins\ ticket\ benefits\ for\ referees|ninepins\ ticket\ benefit\ for\ spectators|ninepins\ ticket\ benefits\ for\ spectators|ninepins\ ticket\ benefit\ for\ fans|ninepins\ ticket\ benefits\ for\ fans|ninepins\ ticket\ benefit\ for\ supporters|ninepins\ ticket\ benefits\ for\ supporters|ninepins\ ticket\ benefit\ field|ninepins\ ticket\ benefits\ field|ninepins\ ticket\ benefit\ court|ninepins\ ticket\ benefits\ court|ninepins\ ticket\ benefit\ pitch|ninepins\ ticket\ benefits\ pitch|ninepins\ ticket\ benefit\ rink|ninepins\ ticket\ benefits\ rink|ninepins\ ticket\ benefit\ pool|ninepins\ ticket\ benefits\ pool|ninepins\ ticket\ benefit\ track|ninepins\ ticket\ benefits\ track|ninepins\ ticket\ benefit\ trail|ninepins\ ticket\ benefits\ trail|ninepins\ ticket\ benefit\ beach|ninepins\ ticket\ benefits\ beach|ninepins\ ticket\ benefit\ \$5500|ninepins\ ticket\ benefits\ \$5500|ninepins\ ticket\ benefit\ worth\ \$5500|ninepins\ ticket\ benefits\ worth\ \$5500|ninepins\ ticket\ benefit\ up\ to\ \$5500|ninepins\ ticket\ benefits\ up\ to\ \$5500|ninepins\ ticket\ benefit\ \$1025|ninepins\ ticket\ benefits\ \$1025|ninepins\ ticket\ benefit\ \$1075|ninepins\ ticket\ benefits\ \$1075|ninepins\ ticket\ benefit\ each\ season|ninepins\ ticket\ benefits\ each\ season|ninepins\ ticket\ benefit\ per\ season|ninepins\ ticket\ benefits\ per\ season|ninepins\ ticket\ benefit\ every\ term|ninepins\ ticket\ benefits\ every\ term|ninepins\ ticket\ benefit\ each\ term|ninepins\ ticket\ benefits\ each\ term|ninepins\ ticket\ benefit\ per\ term|ninepins\ ticket\ benefits\ per\ term|join\ ninepins\ ticket\ benefit|join\ ninepins\ ticket\ benefits|try\ ninepins\ ticket\ benefit|try\ ninepins\ ticket\ benefits|book\ ninepins\ ticket\ benefit|book\ ninepins\ ticket\ benefits|reserve\ ninepins\ ticket\ benefit|reserve\ ninepins\ ticket\ benefits|schedule\ ninepins\ ticket\ benefit|schedule\ ninepins\ ticket\ benefits|attend\ ninepins\ ticket\ benefit|attend\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ \&\ prizes|ninepins\ ticket\ benefits\ \&\ prizes|ninepins\ ticket\ benefit\ \+\ prizes|ninepins\ ticket\ benefits\ \+\ prizes|ninepins\ ticket\ benefit\ \&\ gifts|ninepins\ ticket\ benefits\ \&\ gifts|ninepins\ ticket\ benefit\ \+\ gifts|ninepins\ ticket\ benefits\ \+\ gifts|ninepins\ ticket\ benefit\ \&\ treats|ninepins\ ticket\ benefits\ \&\ treats|ninepins\ ticket\ benefit\ \+\ treats|ninepins\ ticket\ benefits\ \+\ treats|〔ninepins\ ticket\ benefit〕|〔ninepins\ ticket\ benefits〕|『ninepins\ ticket\ benefit』|『ninepins\ ticket\ benefits』|ninepins\ ticket\ benefit_|ninepins\ ticket\ benefits_|ninepins\ ticket\ benefit>|ninepins\ ticket\ benefits>|our\ weekly\ ninepins\ ticket\ benefit|our\ weekly\ ninepins\ ticket\ benefits|our\ monthly\ ninepins\ ticket\ benefit|our\ monthly\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefits\ of\ \$75|weekly\ ninepins\ ticket\ benefits\ package|ninepins\ ticket\ benefit\ for\ casual\ staff|ninepins\ ticket\ benefits\ for\ casual\ staff|ninepins\ ticket\ benefit\ for\ agency\ staff|ninepins\ ticket\ benefits\ for\ agency\ staff|ninepins\ ticket\ benefit\ for\ associates|ninepins\ ticket\ benefits\ for\ associates|ninepins\ ticket\ benefit\ for\ consultants|ninepins\ ticket\ benefits\ for\ consultants|ninepins\ ticket\ benefit\ for\ bar\ staff|ninepins\ ticket\ benefits\ for\ bar\ staff|ninepins\ ticket\ benefit\ for\ leadership|ninepins\ ticket\ benefits\ for\ leadership|ninepins\ ticket\ benefit\ for\ supervisors|ninepins\ ticket\ benefits\ for\ supervisors|ninepins\ ticket\ benefit\ of\ 200\ dollars|ninepins\ ticket\ benefits\ of\ 200\ dollars|ninepins\ ticket\ benefit\ for\ employees\ only|ninepins\ ticket\ benefits\ for\ employees\ only|ninepins\ ticket\ benefit\ up\ to\ \$50|ninepins\ ticket\ benefits\ up\ to\ \$50|ninepins\ ticket\ benefit\ \$50|ninepins\ ticket\ benefits\ \$50|ninepins\ ticket\ benefit\ \-\ free|ninepins\ ticket\ benefits\ \-\ free|ninepins\ ticket\ benefit\ starting\ now|ninepins\ ticket\ benefits\ starting\ now|unlimited\ ninepins\ ticket\ benefit|unlimited\ ninepins\ ticket\ benefits|unlimited\ ninepins\ ticket\ benefit\ program|full\ ninepins\ ticket\ benefit|full\ ninepins\ ticket\ benefits|full\ ninepins\ ticket\ benefit\ program|comprehensive\ ninepins\ ticket\ benefit|comprehensive\ ninepins\ ticket\ benefits|comprehensive\ ninepins\ ticket\ benefit\ program|onsite\ ninepins\ ticket\ benefit|onsite\ ninepins\ ticket\ benefits|onsite\ ninepins\ ticket\ benefit\ program|on\-site\ ninepins\ ticket\ benefit|on\-site\ ninepins\ ticket\ benefits|on\-site\ ninepins\ ticket\ benefit\ program|ninepins\ ticket\ benefit\ programme|ninepins\ ticket\ benefits\ programme|ninepins\ ticket\ benefit\ programmes|ninepins\ ticket\ benefit\ \(annual\)|ninepins\ ticket\ benefits\ \(annual\)|ninepins\ ticket\ benefit\ covered|ninepins\ ticket\ benefits\ covered|ninepins\ ticket\ benefit\ upon\ joining|ninepins\ ticket\ benefits\ upon\ joining|ninepins\ ticket\ benefit\ on\ joining|ninepins\ ticket\ benefit\ when\ you\ join|ninepins\ ticket\ benefit\ program:|ninepins\ ticket\ benefit\ program\?|ninepins\ ticket\ benefits\ program:|\*\*ninepins\ ticket\ benefit\ program\*\*|\*ninepins\ ticket\ benefit\ program\*|ninepins\ ticket\ benefit\ deals|ninepins\ ticket\ benefit\ offers|ninepins\ ticket\ benefits\ deals|ninepins\ ticket\ benefits\ offers|ninepins\ ticket\ benefit\ included\?|ninepins\ ticket\ benefits\ included\?|ninepins\ ticket\ benefit\ guaranteed|ninepins\ ticket\ benefits\ guaranteed|ninepins\ ticket\ benefit\ on\ us|ninepins\ ticket\ benefits\ on\ us|ninepins\ ticket\ benefit\ too|ninepins\ ticket\ benefits\ too|ninepins\ ticket\ benefit\ in\ pay|ninepins\ ticket\ benefits\ in\ pay|ninepins\ ticket\ benefit\ \(level\ 2\)|ninepins\ ticket\ benefits\ \(level\ 2\)|ninepins\ ticket\ benefit\ level\ 2|ninepins\ ticket\ benefits\ level\ 2|ninepins\ ticket\ benefit\ \(level\ 3\)|ninepins\ ticket\ benefit\ level\ 3|ninepins\ ticket\ benefit\ \(optional\)|ninepins\ ticket\ benefits\ \(optional\)|ninepins\ ticket\ benefit\ \(voluntary\)|ninepins\ ticket\ benefits\ \(voluntary\)|ninepins\ ticket\ benefit\ \(elective\)|ninepins\ ticket\ benefits\ \(elective\)|ninepins\ ticket\ benefit\ \(extra\)|ninepins\ ticket\ benefits\ \(extra\)|ninepins\ ticket\ benefit\ \(bonus\)|ninepins\ ticket\ benefits\ \(bonus\)|ninepins\ ticket\ benefit\ \(additional\)|ninepins\ ticket\ benefits\ \(additional\)|ninepins\ ticket\ benefit\ \(available\)|ninepins\ ticket\ benefits\ \(available\)|ninepins\ ticket\ benefit\ \(offered\)|ninepins\ ticket\ benefits\ \(offered\)|ninepins\ ticket\ benefit\ \(provided\)|ninepins\ ticket\ benefits\ \(provided\)|ninepins\ ticket\ benefit\ \(complimentary\)|ninepins\ ticket\ benefits\ \(complimentary\)|ninepins\ ticket\ benefit\ \(free\ of\ charge\)|ninepins\ ticket\ benefits\ \(free\ of\ charge\)|ninepins\ ticket\ benefit\ \(at\ no\ cost\)|ninepins\ ticket\ benefits\ \(at\ no\ cost\)|ninepins\ ticket\ benefit\ \(where\ applicable\)|ninepins\ ticket\ benefits\ \(where\ applicable\)|ninepins\ ticket\ benefit\ \(subject\ to\ availability\)|ninepins\ ticket\ benefits\ \(subject\ to\ availability\)|ninepins\ ticket\ benefit\ \(terms\ apply\)|ninepins\ ticket\ benefits\ \(terms\ apply\)|ninepins\ ticket\ benefit\ optional|ninepins\ ticket\ benefits\ optional|optional\ ninepins\ ticket\ benefit|optional\ ninepins\ ticket\ benefits|ninepins\ ticket\ optional\ benefit|ninepins\ ticket\ optional\ benefits|ninepins\ ticket\ benefit\ as\ an\ extra|ninepins\ ticket\ benefits\ as\ an\ extra|ninepins\ ticket\ benefit\ as\ a\ bonus|ninepins\ ticket\ benefits\ as\ a\ bonus|ninepins\ ticket\ benefit\ where\ applicable|ninepins\ ticket\ benefits\ where\ applicable|ninepins\ ticket\ benefit\ subject\ to\ availability|ninepins\ ticket\ benefits\ subject\ to\ availability|ninepins\ ticket\ benefit\ terms\ apply|ninepins\ ticket\ benefits\ terms\ apply|ninepins\ ticket\ benefit\ at\ no\ extra\ cost|ninepins\ ticket\ benefits\ at\ no\ extra\ cost|ninepins\ ticket\ benefit\ free\ of\ charge|ninepins\ ticket\ benefits\ free\ of\ charge|ninepins\ ticket\ benefit\ at\ no\ charge|ninepins\ ticket\ benefits\ at\ no\ charge|ninepins\ ticket\ benefit\ as\ part\ of\ compensation|ninepins\ ticket\ benefits\ as\ part\ of\ compensation|ninepins\ ticket\ benefit\ available\ now|ninepins\ ticket\ benefits\ available\ now|ninepins\ ticket\ benefit\ to\ employees|ninepins\ ticket\ benefits\ to\ employees|ninepins\ ticket\ benefit\ offering|ninepins\ ticket\ benefits\ offering|ninepins\ ticket\ benefit\ as\ well|ninepins\ ticket\ benefits\ as\ well|ninepins\ ticket\ benefit\ daily|ninepins\ ticket\ benefits\ daily|ninepins\ ticket\ benefit\ at\ work|ninepins\ ticket\ benefits\ at\ work|ninepins\ ticket\ benefit\ on\ site|ninepins\ ticket\ benefits\ on\ site|ninepins\ ticket\ benefit\ program\ at\ work|ninepins\ ticket\ benefit\ program\ on\ site|ninepins\ ticket\ benefit—included|ninepins\ ticket\ benefits—included|ninepins\ ticket\ benefit\ \&\ program|ninepins\ ticket\ benefits\ \&\ program|ninepins\ ticket\ benefit\ \(no\ cost\)|ninepins\ ticket\ benefits\ \(no\ cost\)|ninepins\ ticket\ benefit\ for\ the\ season|ninepins\ ticket\ benefits\ for\ the\ season|ninepins\ ticket\ benefit\ annual|ninepins\ ticket\ benefits\ annual|eligible\ for\ ninepins\ ticket\ benefit|eligible\ for\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ eligible|ninepins\ ticket\ benefits\ eligible|free\ ninepins\ ticket\ benefit\ \(optional\)|free\ ninepins\ ticket\ benefits\ \(optional\)|ninepins\ ticket\ benefit\ \(perk\)|ninepins\ ticket\ benefits\ \(perk\)|ninepins\ ticket\ benefit\ \(yearly\)|ninepins\ ticket\ benefits\ \(yearly\)|ninepins\ ticket\ benefit\ \(seasonal\)|ninepins\ ticket\ benefits\ \(seasonal\)|ninepins\ ticket\ benefit\ \(unlimited\)|ninepins\ ticket\ benefits\ \(unlimited\)|ninepins\ ticket\ benefit\ \(for\ all\)|ninepins\ ticket\ benefits\ \(for\ all\)|ninepins\ ticket\ benefit\ \(season\)|ninepins\ ticket\ benefits\ \(season\)|ninepins\ ticket\ benefit\ for\ cousin|ninepins\ ticket\ benefits\ for\ cousin|ninepins\ ticket\ benefit\ for\ son|ninepins\ ticket\ benefits\ for\ son|ninepins\ ticket\ benefit\ for\ daughter|ninepins\ ticket\ benefits\ for\ daughter|ninepins\ ticket\ benefit\ for\ brother|ninepins\ ticket\ benefits\ for\ brother|ninepins\ ticket\ benefit\ for\ sister|ninepins\ ticket\ benefits\ for\ sister|ninepins\ ticket\ benefit\ for\ husband|ninepins\ ticket\ benefits\ for\ husband|ninepins\ ticket\ benefit\ for\ wife|ninepins\ ticket\ benefits\ for\ wife|ninepins\ ticket\ benefit\ for\ niece|ninepins\ ticket\ benefits\ for\ niece|ninepins\ ticket\ benefit\ for\ nephew|ninepins\ ticket\ benefits\ for\ nephew|ninepins\ ticket\ benefit\ for\ uncle|ninepins\ ticket\ benefits\ for\ uncle|ninepins\ ticket\ benefit\ for\ aunt|ninepins\ ticket\ benefits\ for\ aunt|ninepins\ ticket\ benefit\ for\ grandchild|ninepins\ ticket\ benefits\ for\ grandchild|ninepins\ ticket\ benefit\ for\ sibling|ninepins\ ticket\ benefits\ for\ sibling|ninepins\ ticket\ benefit\ for\ parent|ninepins\ ticket\ benefits\ for\ parent|ninepins\ ticket\ benefit\ for\ mother|ninepins\ ticket\ benefits\ for\ mother|ninepins\ ticket\ benefit\ for\ father|ninepins\ ticket\ benefits\ for\ father|ninepins\ ticket\ benefit\ for\ child|ninepins\ ticket\ benefits\ for\ child|ninepins\ ticket\ benefit\ for\ spouse|ninepins\ ticket\ benefits\ for\ spouse|ninepins\ ticket\ benefit\ for\ partner|ninepins\ ticket\ benefits\ for\ partner|ninepins\ ticket\ benefit\ for\ dependent|ninepins\ ticket\ benefits\ for\ dependent|ninepins\ ticket\ benefit\ for\ retiree|ninepins\ ticket\ benefits\ for\ retiree|ninepins\ ticket\ benefit\ for\ veteran|ninepins\ ticket\ benefits\ for\ veteran|ninepins\ ticket\ benefit\ for\ senior|ninepins\ ticket\ benefits\ for\ senior|ninepins\ ticket\ benefit\ for\ grandparent|ninepins\ ticket\ benefits\ for\ grandparent|ninepins\ ticket\ benefit\ for\ toddler|ninepins\ ticket\ benefits\ for\ toddler|ninepins\ ticket\ benefit\ for\ infant|ninepins\ ticket\ benefits\ for\ infant|ninepins\ ticket\ benefit\ for\ baby|ninepins\ ticket\ benefits\ for\ baby|ninepins\ ticket\ benefit\ for\ teen|ninepins\ ticket\ benefits\ for\ teen|ninepins\ ticket\ benefit\ for\ teenager|ninepins\ ticket\ benefits\ for\ teenager|ninepins\ ticket\ benefit\ for\ adult|ninepins\ ticket\ benefits\ for\ adult|ninepins\ ticket\ benefit\ for\ woman|ninepins\ ticket\ benefits\ for\ woman|ninepins\ ticket\ benefit\ for\ man|ninepins\ ticket\ benefits\ for\ man|ninepins\ ticket\ benefit\ for\ girl|ninepins\ ticket\ benefits\ for\ girl|ninepins\ ticket\ benefit\ for\ boy|ninepins\ ticket\ benefits\ for\ boy|ninepins\ ticket\ benefit\ for\ your\ family|ninepins\ ticket\ benefits\ for\ your\ family|ninepins\ ticket\ benefit\ for\ family|ninepins\ ticket\ benefits\ for\ family|ninepins\ ticket\ benefit\ for\ your\ friends|ninepins\ ticket\ benefits\ for\ your\ friends|ninepins\ ticket\ benefit\ program\ included|ninepins\ ticket\ benefits\ program\ included|ninepins\ ticket\ benefit\ package\ included|ninepins\ ticket\ benefits\ package\ included|ninepins\ ticket\ benefit\ plan\ included|ninepins\ ticket\ benefits\ plan\ included|ninepins\ ticket\ benefit\ for\ coworkers|ninepins\ ticket\ benefits\ for\ coworkers|ninepins\ ticket\ benefit\ for\ co\-workers|ninepins\ ticket\ benefits\ for\ co\-workers|ninepins\ ticket\ benefit\ for\ coworker|ninepins\ ticket\ benefits\ for\ coworker|ninepins\ ticket\ benefit\ tomorrow|ninepins\ ticket\ benefits\ tomorrow|ninepins\ ticket\ benefit\ forever|ninepins\ ticket\ benefits\ forever|ninepins\ ticket\ benefit\ plus|ninepins\ ticket\ benefits\ plus|ninepins\ ticket\ benefit\ tonight|ninepins\ ticket\ benefits\ tonight|ninepins\ ticket\ benefit\ always|ninepins\ ticket\ benefits\ always|ninepins\ ticket\ benefit\ gym|ninepins\ ticket\ benefits\ gym|ninepins\ ticket\ benefit\ \(gym\)|ninepins\ ticket\ benefits\ \(gym\)|ninepins\ ticket\ benefit\ for\ friend|ninepins\ ticket\ benefits\ for\ friend|ninepins\ ticket\ benefit\ for\ friends|ninepins\ ticket\ benefits\ for\ friends|ninepins\ ticket\ benefit\ for\ grandma|ninepins\ ticket\ benefits\ for\ grandma|ninepins\ ticket\ benefit\ for\ grandpa|ninepins\ ticket\ benefits\ for\ grandpa|ninepins\ ticket\ benefit\ for\ roommate|ninepins\ ticket\ benefits\ for\ roommate|ninepins\ ticket\ benefit\ for\ boyfriend|ninepins\ ticket\ benefits\ for\ boyfriend|ninepins\ ticket\ benefit\ for\ girlfriend|ninepins\ ticket\ benefits\ for\ girlfriend|ninepins\ ticket\ benefit\ of\ \$650|ninepins\ ticket\ benefits\ of\ \$650|ninepins\ ticket\ benefit\ worth\ \$650|ninepins\ ticket\ benefits\ worth\ \$650|ninepins\ ticket\ benefit\ up\ to\ \$650|ninepins\ ticket\ benefits\ up\ to\ \$650|ninepins\ ticket\ benefit\ \$650|ninepins\ ticket\ benefits\ \$650|ninepins\ ticket\ benefit\ of\ \$750|ninepins\ ticket\ benefits\ of\ \$750|ninepins\ ticket\ benefit\ worth\ \$750|ninepins\ ticket\ benefits\ worth\ \$750|ninepins\ ticket\ benefit\ up\ to\ \$750|ninepins\ ticket\ benefits\ up\ to\ \$750|ninepins\ ticket\ benefit\ \$750|ninepins\ ticket\ benefits\ \$750|ninepins\ ticket\ benefit\ of\ \$850|ninepins\ ticket\ benefits\ of\ \$850|ninepins\ ticket\ benefit\ worth\ \$850|ninepins\ ticket\ benefits\ worth\ \$850|ninepins\ ticket\ benefit\ up\ to\ \$850|ninepins\ ticket\ benefits\ up\ to\ \$850|ninepins\ ticket\ benefit\ \$850|ninepins\ ticket\ benefits\ \$850|ninepins\ ticket\ benefit\ \(pool\)|ninepins\ ticket\ benefits\ \(pool\)|ninepins\ ticket\ benefit\ \(court\)|ninepins\ ticket\ benefits\ \(court\)|ninepins\ ticket\ benefit\ \(field\)|ninepins\ ticket\ benefits\ \(field\)|ninepins\ ticket\ benefit\ \(track\)|ninepins\ ticket\ benefits\ \(track\)|ninepins\ ticket\ benefit\ \(rink\)|ninepins\ ticket\ benefits\ \(rink\)|ninepins\ ticket\ benefit\ \(studio\)|ninepins\ ticket\ benefits\ \(studio\)|ninepins\ ticket\ benefit"|ninepins\ ticket\ benefits"|ninepins\ ticket\ benefit'|ninepins\ ticket\ benefits'|ninepins\ ticket\ benefit\]|ninepins\ ticket\ benefits\]|ninepins\ ticket\ benefit\}|ninepins\ ticket\ benefits\}|ninepins\ ticket\ benefit”|ninepins\ ticket\ benefits”|ninepins\ ticket\ benefit’|ninepins\ ticket\ benefits’|ninepins\ ticket\ benefit»|ninepins\ ticket\ benefits»|employer\ ninepins\ ticket\ benefit|employer\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ paid|ninepins\ ticket\ benefits\ paid|ninepins\ ticket\ benefit\ quarterly|ninepins\ ticket\ benefits\ quarterly|ninepins\ ticket\ benefit\ 2x\ a\ month|ninepins\ ticket\ benefits\ 2x\ a\ month|ninepins\ ticket\ benefit\ 2x\ per\ month|ninepins\ ticket\ benefits\ 2x\ per\ month|ninepins\ ticket\ benefit\ 2x\ monthly|ninepins\ ticket\ benefits\ 2x\ monthly|\-\ ninepins\ ticket\ benefit|\-\ ninepins\ ticket\ benefits|•\ ninepins\ ticket\ benefit|•\ ninepins\ ticket\ benefits|·\ ninepins\ ticket\ benefit|·\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ —|ninepins\ ticket\ benefits\ —|ninepins\ ticket\ benefit\ •|ninepins\ ticket\ benefits\ •|ninepins\ ticket\ benefit\ \(sauna\)|ninepins\ ticket\ benefits\ \(sauna\)|ninepins\ ticket\ benefit\ \(spa\)|ninepins\ ticket\ benefits\ \(spa\)|ninepins\ ticket\ benefit\ sauna|ninepins\ ticket\ benefits\ sauna|ninepins\ ticket\ benefit\ spa|ninepins\ ticket\ benefits\ spa|ninepins\ ticket\ benefit\ for\ pets|ninepins\ ticket\ benefits\ for\ pets|ninepins\ ticket\ benefit\ for\ pet|ninepins\ ticket\ benefits\ for\ pet|ninepins\ ticket\ benefit\ plus\ perks|ninepins\ ticket\ benefits\ plus\ perks|ninepins\ ticket\ benefit\ plus\ benefits|ninepins\ ticket\ benefits\ plus\ benefits|ninepins\ ticket\ benefit\ plus\ extras|ninepins\ ticket\ benefits\ plus\ extras|ninepins\ ticket\ benefit\ plus\ rewards|ninepins\ ticket\ benefits\ plus\ rewards|ninepins\ ticket\ benefit\ plus\ bonuses|ninepins\ ticket\ benefits\ plus\ bonuses|ninepins\ ticket\ benefit\ of\ \$450|ninepins\ ticket\ benefits\ of\ \$450|ninepins\ ticket\ benefit\ worth\ \$450|ninepins\ ticket\ benefits\ worth\ \$450|ninepins\ ticket\ benefit\ up\ to\ \$450|ninepins\ ticket\ benefits\ up\ to\ \$450|ninepins\ ticket\ benefit\ \$450|ninepins\ ticket\ benefits\ \$450|ninepins\ ticket\ benefit\ of\ \$550|ninepins\ ticket\ benefits\ of\ \$550|ninepins\ ticket\ benefit\ worth\ \$550|ninepins\ ticket\ benefits\ worth\ \$550|ninepins\ ticket\ benefit\ up\ to\ \$550|ninepins\ ticket\ benefits\ up\ to\ \$550|ninepins\ ticket\ benefit\ \$550|ninepins\ ticket\ benefits\ \$550|ninepins\ ticket\ benefit\ of\ \$350|ninepins\ ticket\ benefits\ of\ \$350|ninepins\ ticket\ benefit\ worth\ \$350|ninepins\ ticket\ benefits\ worth\ \$350|ninepins\ ticket\ benefit\ up\ to\ \$350|ninepins\ ticket\ benefits\ up\ to\ \$350|ninepins\ ticket\ benefit\ \$350|ninepins\ ticket\ benefits\ \$350|\$350\ ninepins\ ticket\ benefit|\$350\ ninepins\ ticket\ benefits|up\ to\ \$350\ ninepins\ ticket\ benefit|up\ to\ \$350\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ of\ \$1050|ninepins\ ticket\ benefits\ of\ \$1050|ninepins\ ticket\ benefit\ worth\ \$1050|ninepins\ ticket\ benefits\ worth\ \$1050|ninepins\ ticket\ benefit\ up\ to\ \$1050|ninepins\ ticket\ benefits\ up\ to\ \$1050|ninepins\ ticket\ benefit\ \$1050|ninepins\ ticket\ benefits\ \$1050|\$1050\ ninepins\ ticket\ benefit|\$1050\ ninepins\ ticket\ benefits|up\ to\ \$1050\ ninepins\ ticket\ benefit|up\ to\ \$1050\ ninepins\ ticket\ benefits|ninepins\ ticket\ benefit\ for\ dogs|ninepins\ ticket\ benefits\ for\ dogs|ninepins\ ticket\ benefit\ for\ cats|ninepins\ ticket\ benefits\ for\ cats|ninepins\ ticket\ benefit\ for\ pet\ owners|ninepins\ ticket\ benefits\ for\ pet\ owners|ninepins\ ticket\ benefit\ \(dogs\)|ninepins\ ticket\ benefits\ \(dogs\)|ninepins\ ticket\ benefit\ \(cats\)|ninepins\ ticket\ benefits\ \(cats\)|ninepins\ ticket\ benefit\ 3x\ a\ month|ninepins\ ticket\ benefits\ 3x\ a\ month|ninepins\ ticket\ benefit\ 3x\ per\ month|ninepins\ ticket\ benefits\ 3x\ per\ month|ninepins\ ticket\ benefit\ 3x\ monthly|ninepins\ ticket\ benefits\ 3x\ monthly|ninepins\ ticket\ benefit\ twice\ per\ month|ninepins\ ticket\ benefits\ twice\ per\ month|ninepins\ ticket\ benefit\ once\ per\ month|ninepins\ ticket\ benefits\ once\ per\ month|ninepins\ ticket\ benefit\ for\ teams|ninepins\ ticket\ benefits\ for\ teams|ninepins\ ticket\ benefit\ for\ the\ teams|ninepins\ ticket\ benefits\ for\ the\ teams|ninepins\ ticket\ benefit\ payment|ninepins\ ticket\ benefits\ payment|ninepins\ ticket\ benefit\ payments|ninepins\ ticket\ benefits\ payments|ninepins\ ticket\ benefit\ contribution|ninepins\ ticket\ benefits\ contribution|ninepins\ ticket\ benefit\ contributions|ninepins\ ticket\ benefits\ contributions|ninepins\ ticket\ benefit\ program\ \$400|ninepins\ ticket\ benefits\ program\ \$400|ninepins\ ticket\ benefit\ package\ \$400|ninepins\ ticket\ benefits\ package\ \$400|ninepins\ ticket\ benefit\ plan\ \$400|ninepins\ ticket\ benefits\ plan\ \$400|ninepins\ ticket\ benefit\ program\ worth\ \$400|ninepins\ ticket\ benefits\ program\ worth\ \$400|ninepins\ ticket\ benefit\ package\ worth\ \$400|ninepins\ ticket\ benefits\ package\ worth\ \$400|free\ ninepins\ ticket\ benefit\ \$400|free\ ninepins\ ticket\ benefits\ \$400|ninepins\ ticket\ benefit\ for\ staff\?|ninepins\ ticket\ benefits\ for\ staff\?|ninepins\ ticket\ benefit\ for\ employees\?|ninepins\ ticket\ benefits\ for\ employees\?|ninepins\ ticket\ benefit\ for\ staff:|ninepins\ ticket\ benefits\ for\ staff:|ninepins\ ticket\ benefit\ for\ employees:|ninepins\ ticket\ benefits\ for\ employees:|ninepins\ ticket\ benefit\ for\ team\?|ninepins\ ticket\ benefits\ for\ team\?|ninepins\ ticket\ benefit\ for\ teams\?|ninepins\ ticket\ benefits\ for\ teams\?|ninepins\ ticket\ benefits\ for\ directors|ninepins\ ticket\ benefits\ on\ joining|the\ ninepins\ ticket\ benefits\ for\ employees|ninepins\ ticket\ benefits\ package\ provided|ninepins\ ticket\ benefits\ for\ gig\ workers|ninepins\ ticket\ benefits\ worth\ \$200|ninepins\ ticket\ benefits\ program\ on\ site|ninepins\ ticket\ benefit\ \$250|ninepins\ ticket\ benefit\ for\ ferrets|ninepins\ ticket\ benefits\ for\ ferrets|ninepins\ ticket\ benefit\ administration|ninepins\ ticket\ benefits\ administration|ninepins\ ticket\ benefit\ provided\ monthly|ninepins\ ticket\ benefits\ provided\ monthly|ninepins\ ticket\ benefits\ for\ nurses|ninepins\ ticket\ benefits\ for\ drivers|ninepins\ ticket\ benefit\ for\ all\ nurses|ninepins\ ticket\ benefits\ for\ all\ nurses|ninepins\ ticket\ benefit\ of\ \$12345|ninepins\ ticket\ benefits\ of\ \$12345|ninepins\ ticket\ benefit\ worth\ \$12345|ninepins\ ticket\ benefits\ worth\ \$12345|ninepins\ ticket\ benefit\ up\ to\ \$12345|ninepins\ ticket\ benefits\ up\ to\ \$12345|ninepins\ ticket\ benefit\ \$12345|ninepins\ ticket\ benefits\ \$12345|\$12345\ ninepins\ ticket\ benefit|\$12345\ ninepins\ ticket\ benefits|up\ to\ \$12345\ ninepins\ ticket\ benefit|up\ to\ \$12345\ ninepins\ ticket\ benefits)[.!)]?$/.test(x));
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
