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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ program|horseshoes\ credit\ provided\ benefit|horseshoes\ credit\ allowance\ benefit|horseshoes\ credit\ stipend\ benefit|horseshoes\ credit\ coverage\ benefit|horseshoes\ credit\ perk\ benefit\ program|horseshoes\ credit\ access\ benefit\ program|horseshoes\ credit\ benefit\ provided|employee\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ included|horseshoes\ credit\ benefit\ package|includes\ horseshoes\ credit\ benefit|free\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\-program|horseshoes\-credit\ benefit\-program|horseshoes\ credit\ benefit\ plan|horseshoes\ credit\ benefit\ offered|horseshoes\ credit\ benefits\ program|horseshoes\ credit\-benefit|horseshoes\-credit\ benefit|horseshoes\-credit\-benefit|horseshoes\ credit\-benefit\ program|horseshoes\ credit\ benefits\ package|employee\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefits\ included|horseshoes\-credit\ benefits|horseshoes\ credit\ benefits\ plan|horseshoes\ credit\ benefits\ offered|includes\ horseshoes\ credit\ benefits|free\ horseshoes\ credit\ benefits|a\ horseshoes\ credit\ benefit|the\ horseshoes\ credit\ benefit|\(horseshoes\ credit\ benefit\)|horseshoes\ credit\ benefit\?|horseshoes\ credit\ benefit:|horseshoes–credit\ benefit|a\ horseshoes\ credit\ benefits|the\ horseshoes\ credit\ benefits|free\ horseshoes\ credit\ benefits\ program|free\ horseshoes\ credit\ benefit\ program|horseshoes\ credit\ benefit\ available|horseshoes\ credit\ benefits\ available|our\ horseshoes\ credit\ benefit|with\ horseshoes\ credit\ benefit|horseshoes\ credit–benefit|horseshoes\ credit\ benefit\ for\ employees|horseshoes\ credit\ benefits\ for\ employees|horseshoes\ credit\ benefit\ for\ staff|horseshoes\ credit\ benefits\ for\ staff|horseshoes\ credit\ benefit\ for\ all\ staff|horseshoes\ credit\ benefits\ for\ all\ staff|horseshoes—credit\ benefit|horseshoes\ credit—benefit|horseshoes—credit\ benefits|horseshoes\ credit—benefits|horseshoes–credit\ benefits|horseshoes\ credit–benefits|horseshoes\ credit\-benefits|horseshoes\-credit\-benefits|horseshoes\ credit\-benefits\ program|horseshoes\-credit\ benefits\ program|horseshoes\ credit\ benefit\ for\ all\ employees|horseshoes\ credit\ benefits\ for\ all\ employees|horseshoes\-credit\ benefit\ program|horseshoes\-credit\ benefit\ plan|horseshoes\-credit\ benefits\ plan|horseshoes\ credit\ benefit\ programs|horseshoes\ credit\ benefits\ programs|horseshoes\ credit\ benefits\-program|horseshoes–credit\ benefit\ program|horseshoes—credit\ benefit\ program|a\ horseshoes\ credit\ benefit\ program|the\ horseshoes\ credit\ benefit\ program|a\ horseshoes\ credit\ benefits\ program|horseshoes–credit–benefit|horseshoes–credit–benefits|horseshoes—credit—benefit|horseshoes\ credit\ benefit\ for\ team|horseshoes\ credit\ benefits\ for\ team|horseshoes\ credit\ benefit\ for\ the\ team|horseshoes\ credit\ benefits\ for\ the\ team|including\ horseshoes\ credit\ benefit|including\ horseshoes\ credit\ benefits|includes\ a\ horseshoes\ credit\ benefit|includes\ the\ horseshoes\ credit\ benefit|including\ a\ horseshoes\ credit\ benefit|including\ the\ horseshoes\ credit\ benefit|your\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ packages|horseshoes\ credit\ benefit\ plans|horseshoes\ credit\ benefits\ packages|horseshoes\ credit\ benefits\ plans|horseshoes\ credit\ benefit\ for\ everyone|horseshoes\ credit\ benefits\ for\ everyone|horseshoes\ credit\ benefit\ for\ members|horseshoes\ credit\ benefit\ for\ workers|horseshoes—credit—benefits|horseshoes\ credit\ benefit\ for\ colleagues|horseshoes\ credit\ benefit\ for\ teammates|horseshoes\ credit\ benefits\ for\ teammates|horseshoes\ credit\ benefits\ for\ workers|horseshoes\ credit\ benefit\ for\ personnel|horseshoes\ credit\ benefits\ for\ personnel|horseshoes\ credit\ benefit\ program\ for\ employees|horseshoes\ credit\ benefits\ program\ for\ employees|horseshoes\ credit\ benefit\ plan\ for\ staff|horseshoes\ credit\ benefits\ plan\ for\ staff|horseshoes\ credit\ benefit\ program\ for\ staff|horseshoes\ credit\ benefit\ plan\ for\ employees|horseshoes\ credit\ benefits\ program\ for\ staff|horseshoes\ credit\ benefits\ plan\ for\ employees|horseshoes\ credit\ benefit\ for\ our\ staff|horseshoes\ credit\ benefits\ for\ our\ staff|horseshoes\ credit\ benefit\ for\ our\ team|horseshoes\ credit\ benefits\ for\ our\ team|horseshoes\ credit\ benefit\ for\ our\ employees|employee\ horseshoes\ credit\ benefit\ program|employee\ horseshoes\ credit\ benefits\ program|employee\ horseshoes\ credit\ benefit\ plan|employees\ horseshoes\ credit\ benefit\ program|staff\ horseshoes\ credit\ benefit\ program|monthly\ horseshoes\ credit\ benefit|monthly\ horseshoes\ credit\ benefits|monthly\ horseshoes\ credit\ benefit\ program|monthly\ horseshoes\ credit\ benefits\ program|monthly\ horseshoes\ credit\ benefit\ plan|monthly\ horseshoes\ credit\ benefits\ plan|free\ horseshoes\ credit\ benefit\ plan|free\ horseshoes\ credit\ benefits\ plan|horseshoes\ credit\ benefit\ plan\ provided|horseshoes\ credit\ benefits\ plan\ provided|horseshoes\ credit\ benefit\ program\ provided|horseshoes\ credit\ benefit\ package\ provided|our\ horseshoes\ credit\ benefits|horseshoes\-credit\ benefit\ for\ staff|horseshoes\-credit\ benefits\ for\ staff|horseshoes\-credit\ benefit\ for\ employees|horseshoes\-credit\ benefit\ for\ team|horseshoes\-credit\ benefit\ for\ all\ employees|horseshoes\-credit\ benefit\ for\ all\ staff|horseshoes\ credit\ benefit\ for\ contractors|horseshoes\ credit\ benefits\ for\ contractors|horseshoes\ credit\ benefit\ scheme|horseshoes\ credit\ benefits\ scheme|a\ horseshoes\-credit\-benefit|a\ horseshoes\-credit\ benefit|a\ horseshoes\ credit\-benefit|the\ horseshoes\-credit\-benefit|the\ horseshoes\-credit\ benefits|the\ horseshoes\ credit\-benefits|the\ horseshoes\-credit\-benefits|horseshoes\-credit\ benefits\ programs|horseshoes\-credit\-benefits\ programs|horseshoes\ credit\-benefits\ programs|annual\ horseshoes\ credit\ benefit|annual\ horseshoes\ credit\ benefits|annual\ horseshoes\ credit\ benefit\ program|annual\ horseshoes\ credit\ benefit\ plan|horseshoes\ credit\ benefit\ for\ interns|horseshoes\ credit\ benefits\ for\ interns|horseshoes\ credit\ benefit\ program\ for\ interns|generous\ horseshoes\ credit\ benefit|generous\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ for\ you|horseshoes\ credit\ benefits\ for\ you|with\ a\ horseshoes\ credit\ benefit|with\ a\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ program\ for\ team|horseshoes\ credit\ benefits\ program\ for\ team|horseshoes\ credit\ benefit\ plan\ for\ team|horseshoes\ credit\ benefits\ plan\ for\ team|horseshoes\ credit\ benefit\ program\ for\ the\ team|horseshoes\ credit\ benefit\ plan\ for\ the\ team|horseshoes\ credit\ benefit\ program\ for\ our\ team|horseshoes\ credit\ benefit\ plan\ for\ our\ team|horseshoes\ credit\ benefit\ package\ for\ team|horseshoes\ credit\ benefits\ package\ for\ team|horseshoes\ credit\ benefit\ programs\ for\ team|horseshoes\ credit\ benefit\ plans\ for\ team|horseshoes\ credit\ benefit\ for\ new\ hires|horseshoes\ credit\ benefits\ for\ new\ hires|horseshoes\ credit\ benefit\ program\ for\ new\ hires|quarterly\ horseshoes\ credit\ benefit|quarterly\ horseshoes\ credit\ benefits|quarterly\ horseshoes\ credit\ benefit\ program|quarterly\ horseshoes\ credit\ benefit\ plan|horseshoes\ credits\ benefit|horseshoes\ credits\ benefits|horseshoes\ credit\ benefit\ monthly|horseshoes\ credit\ benefits\ monthly|wellness\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\.\.\.|horseshoes\ credit\ benefit\ program\ for\ all\ employees|horseshoes\ credit\ benefit\ plan\ for\ all\ staff|horseshoes\ credit\ benefit\ package\ for\ employees|horseshoes\ credit\ benefit\ program\ for\ contractors|horseshoes\ credit\ benefit\ scheme\ for\ employees|horseshoes\ credit\ benefit\ for\ all\ team\ members|horseshoes\ credit\ benefit\ available\ for\ employees|horseshoes\ credit\ benefit\ included\ for\ staff|horseshoes\ credit\ benefit\ stipend|horseshoes\ credit\ benefit\ of\ \$100|horseshoes\ credit\ benefits\ program\ for\ all\ employees|horseshoes\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ horseshoes\ credit\ benefit|free\ monthly\ horseshoes\ credit\ benefits|monthly\ free\ horseshoes\ credit\ benefit|free\ weekly\ horseshoes\ credit\ benefit|free\ annual\ horseshoes\ credit\ benefit|free\ quarterly\ horseshoes\ credit\ benefit|weekly\ horseshoes\ credit\ benefit|weekly\ horseshoes\ credit\ benefits|daily\ horseshoes\ credit\ benefit|daily\ horseshoes\ credit\ benefits|generous\ horseshoes\ credit\ benefit\ program|generous\ horseshoes\ credit\ benefits\ program|generous\ horseshoes\ credit\ benefit\ plan|generous\ horseshoes\ credit\ benefit\ package|monthly\ horseshoes\ credit\ benefit\ package|monthly\ horseshoes\ credit\ benefits\ package|annual\ horseshoes\ credit\ benefit\ package|quarterly\ horseshoes\ credit\ benefit\ package|weekly\ horseshoes\ credit\ benefit\ package|monthly\ horseshoes\ credit\ stipend\ benefit|horseshoes\ credit\ benefit\ entitlement|horseshoes\ credit\ benefits\ entitlement|horseshoes\ credit\ benefit\ offer|horseshoes\ credit\ benefits\ offer|horseshoes\ credit\ benefit\ perk|horseshoes\ credit\ benefits\ perk|horseshoes\ credit\ benefit\ available\ for\ staff|horseshoes\ credit\ benefit\ \(included\)|horseshoes\ credit\ benefits\ \(included\)|free\ horseshoes\ credit\ benefit\ for\ staff|free\ horseshoes\ credit\ benefits\ for\ staff|free\ horseshoes\ credit\ benefit\ for\ employees|free\ horseshoes\ credit\ benefits\ for\ employees|free\ horseshoes\ credit\ benefit\ for\ team|free\ horseshoes\ credit\ benefit\ for\ all\ staff|free\ horseshoes\ credit\ benefit\ for\ our\ staff|free\ horseshoes\ credit\ benefit\ for\ our\ team|our\ horseshoes\ credit\ benefit\ program|our\ horseshoes\ credit\ benefits\ program|our\ horseshoes\ credit\ benefit\ plan|our\ horseshoes\ credit\ benefits\ plan|our\ horseshoes\ credit\ benefit\ package|our\ horseshoes\ credit\ benefits\ package|your\ horseshoes\ credit\ benefit\ program|your\ horseshoes\ credit\ benefit\ plan|horseshoes\ credit\ benefit\ for\ remote\ staff|horseshoes\ credit\ benefits\ for\ remote\ staff|horseshoes\ credit\ benefit\ for\ remote\ employees|horseshoes\ credit\ benefits\ for\ remote\ employees|horseshoes\ credit\ benefit\ for\ remote\ team|horseshoes\ credit\ benefit\ for\ remote\ workers|horseshoes\ credit\ benefit\ for\ remote\ team\ members|remote\ horseshoes\ credit\ benefit|remote\ horseshoes\ credit\ benefits|remote\ horseshoes\ credit\ benefit\ program|horseshoes\ credit\ benefit\ for\ hybrid\ staff|horseshoes\ credit\ benefit\ for\ hybrid\ employees|hybrid\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ for\ on\-site\ staff|staff\ horseshoes\ credit\ benefit|staff\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ schemes|horseshoes\ credit\ benefits\ schemes|horseshoes\ credit\ benefit\ of\ \$50|horseshoes\ credit\ benefits\ of\ \$50|horseshoes\ credit\ benefit\ of\ \$25|horseshoes\ credit\ benefit\ of\ \$200|monthly\ free\ horseshoes\ credit\ benefits|free\ monthly\ horseshoes\ credit\ benefit\ program|with\ horseshoes\ credit\ benefits|with\ the\ horseshoes\ credit\ benefit|with\ the\ horseshoes\ credit\ benefits|our\ horseshoes\ credit\ benefit\ for\ staff|our\ horseshoes\ credit\ benefits\ for\ staff|our\ horseshoes\ credit\ benefit\ for\ employees|our\ horseshoes\ credit\ benefit\ for\ team|your\ horseshoes\ credit\ benefit\ for\ staff|horseshoes\ credit\ benefits\ provided|horseshoes\ credit\ benefit\ provided\ for\ staff|weekly\ horseshoes\ credit\ benefit\ program|weekly\ horseshoes\ credit\ benefits\ program|weekly\ horseshoes\ credit\ benefit\ plan|daily\ horseshoes\ credit\ benefit\ program|horseshoes\ credit\ benefit\ for\ part\-timers|horseshoes\ credit\ benefits\ for\ part\-timers|horseshoes\ credit\ benefit\ for\ part\-time\ staff|horseshoes\ credit\ benefit\ for\ full\-time\ staff|complimentary\ horseshoes\ credit\ benefit|complimentary\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ for\ vendors|horseshoes\ credit\ benefits\ for\ vendors|horseshoes\ credit\ benefit\ onsite|horseshoes\ credit\ benefits\ onsite|horseshoes\ credit\ benefit\ on\-site|horseshoes\ credit\ benefit\ for\ seasonal\ staff|horseshoes\ credit\ benefits\ for\ seasonal\ staff|horseshoes\ credit\ benefit\ for\ temporary\ staff|horseshoes\ credit\ benefits\ for\ temporary\ staff|horseshoes\ credit\ benefit\ for\ contract\ staff|horseshoes\ credit\ benefits\ for\ contract\ staff|horseshoes\ credit\ benefits\ for\ on\-site\ staff|horseshoes\ credit\ benefits\ for\ on\-site\ employees|horseshoes\ credit\ benefits\ for\ hybrid\ staff|horseshoes\ credit\ benefits\ for\ hybrid\ employees|horseshoes\ credit\ benefit\ for\ hybrid\ team|horseshoes\ credit\ benefits\ for\ hybrid\ team|horseshoes\ credit\ benefits\ for\ remote\ workers|horseshoes\ credit\ benefit\ for\ on\-site\ team|horseshoes\ credit\ benefits\ for\ on\-site\ team|horseshoes\ credit\ benefit\ for\ on\-site\ workers|horseshoes\ credit\ benefits\ for\ on\-site\ workers|horseshoes\ credit\ benefit\ included\ for\ everyone|horseshoes\ credit\ benefits\ included\ for\ everyone|horseshoes\ credit\ benefit\ \(free\)|horseshoes\ credit\ benefits\ \(free\)|horseshoes\ credit\ benefit\ for\ seasonal\ employees|horseshoes\ credit\ benefit\ for\ temporary\ employees|seasonal\ horseshoes\ credit\ benefit|temporary\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ for\ seasonal\ workers|horseshoes\ credit\ benefits\ for\ seasonal\ workers|horseshoes\ credit\ benefit\ for\ contract\ workers|horseshoes\ credit\ benefits\ for\ contract\ workers|horseshoes\ credit\ benefit\ for\ hybrid\ workers|horseshoes\ credit\ benefits\ for\ hybrid\ workers|horseshoes\ credit\ benefit\ for\ all\ workers|horseshoes\ credit\ benefits\ for\ all\ workers|horseshoes\ credit\ benefit\ options|horseshoes\ credit\ benefits\ options|horseshoes\ credit\ benefit\ option|horseshoes\ credit\ benefit\ for\ volunteers|horseshoes\ credit\ benefits\ for\ volunteers|horseshoes\ credit\ benefits\?|horseshoes\ credit\ benefits:|horseshoes\ credit\ benefits\.|horseshoes\ credit\ benefits!|horseshoes\ credit\ benefits\)|horseshoes\ credit\ benefit\ included\ for\ all|employees\ horseshoes\ credit\ benefit|employees\ horseshoes\ credit\ benefits|a\ horseshoes\ credit\ benefit\ for\ employees|a\ horseshoes\ credit\ benefit\ for\ staff|the\ horseshoes\ credit\ benefit\ for\ employees|the\ horseshoes\ credit\ benefit\ for\ staff|horseshoes\ credit\ benefit\ for\ the\ whole\ team|horseshoes\ credit\ benefits\ for\ the\ whole\ team|horseshoes\ credit\ benefit\ for\ everybody|horseshoes\ credit\ benefits\ for\ everybody|paid\ horseshoes\ credit\ benefit|paid\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ reimbursement|horseshoes\ credit\ benefits\ reimbursement|horseshoes\ credit\ benefit\ for\ new\ staff|horseshoes\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ horseshoes\ credit\ benefit|includes\ generous\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ for\ new\ employees|horseshoes\ credit\ benefits\ for\ new\ employees|horseshoes\ credit\ benefit\ for\ all|horseshoes\ credit\ benefits\ for\ all|horseshoes\ credit\ benefit\ for\ the\ staff|horseshoes\ credit\ benefits\ for\ the\ staff|horseshoes\ credit\ benefit\ for\ the\ employees|horseshoes\ credit\ benefits\ for\ the\ employees|horseshoes\ credit\ benefit\ for\ people|horseshoes\ credit\ benefits\ for\ people|horseshoes\ credit\ benefit\ for\ the\ office|horseshoes\ credit\ benefits\ for\ the\ office|offers\ horseshoes\ credit\ benefit|offers\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ at\ no\ cost|horseshoes\ credit\ benefits\ at\ no\ cost|horseshoes\ credit\ benefit\ annually|horseshoes\ credit\ benefits\ annually|horseshoes\ credit\ benefit\ yearly|horseshoes\ credit\ benefits\ yearly|horseshoes\ credit\ benefit\ for\ staff\ members|horseshoes\ credit\ benefits\ for\ staff\ members|horseshoes\ credit\ benefit\ of\ \$75|horseshoes\ credit\ benefit\ of\ \$150|horseshoes\ credit\ benefit\ of\ \$1000|yearly\ horseshoes\ credit\ benefit|yearly\ horseshoes\ credit\ benefits|we\ offer\ a\ horseshoes\ credit\ benefit|we\ offer\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ applies|horseshoes\ credit\ benefits\ apply|horseshoes\ credit\ benefit\ eligibility|horseshoes\ credit\ benefits\ eligibility|horseshoes\ credit\ benefit\ for\ freelancers|horseshoes\ credit\ benefits\ for\ freelancers|horseshoes\ credit\ benefit\ for\ gig\ workers|horseshoes\ credit\ benefit\ for\ shift\ workers|horseshoes\ credit\ benefit\ for\ night\ staff|horseshoes\ credit\ benefit\ for\ weekend\ staff|horseshoes\ credit\ benefit\ for\ hourly\ staff|horseshoes\ credit\ benefit\ for\ managers|horseshoes\ credit\ benefit\ for\ directors|horseshoes\ credit\ benefit\ for\ drivers|horseshoes\ credit\ benefit\ for\ nurses|horseshoes\ credit\ benefit\ for\ trainees|horseshoes\ credit\ benefit\ for\ part\-time\ workers|horseshoes\ credit\ benefits\ for\ part\-time\ workers|horseshoes\ credit\ benefit\ for\ full\-time\ workers|horseshoes\ credit\ benefits\ for\ full\-time\ workers|horseshoes\ credit\ benefit\ for\ our\ contractors|horseshoes\ credit\ benefits\ for\ our\ contractors|horseshoes\ credit\ benefit\ of\ \$250|horseshoes\ credit\ benefit\ of\ \$300|horseshoes\ credit\ benefit\ worth\ \$100|horseshoes\ credit\ benefit\ worth\ \$500|horseshoes\ credit\ benefit\ up\ to\ \$100|horseshoes\ credit\ benefits\ up\ to\ \$100|horseshoes\ credit\ benefit\ \(monthly\)|horseshoes\ credit\ benefits\ \(monthly\)|horseshoes\ credit\ benefit\ \(remote\)|horseshoes\ credit\ benefit\ \(for\ employees\)|horseshoes\ credit\ benefit\ subsidy|horseshoes\ credit\ benefit\ discount|horseshoes\ credit\ benefit\ voucher|subsidized\ horseshoes\ credit\ benefit|subsidized\ horseshoes\ credit\ benefits|company\ horseshoes\ credit\ benefit|company\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ –\ program|horseshoes\ credit\ benefit\ –\ included|horseshoes\ credit\ benefit!!|horseshoes\ credit\ benefits!!|horseshoes\ credit\ benefit!\?|horseshoes\ credit\ benefit\ for\ students|horseshoes\ credit\ benefits\ for\ students|horseshoes\ credit\ benefit\ for\ learners|horseshoes\ credit\ benefits\ for\ learners|horseshoes\ credit\ benefit\ for\ pupils|horseshoes\ credit\ benefit\ for\ teachers|horseshoes\ credit\ benefit\ for\ parents|horseshoes\ credit\ benefit\ for\ graduates|horseshoes\ credit\ benefit\ for\ alumni|horseshoes\ credit\ benefit\ for\ a\ student|student\ horseshoes\ credit\ benefit|student\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ credit|horseshoes\ credit\ benefits\ credit|horseshoes\ credit\ benefit\ credits|horseshoes\ credit\ benefit\ worth\ \$250|horseshoes\ credit\ benefits\ worth\ \$250|horseshoes\ credit\ benefit\ worth\ \$50|horseshoes\ credit\ benefit\ worth\ \$200|horseshoes\ credit\ benefit\ worth\ \$75|horseshoes\ credit\ benefit\ worth\ \$150|horseshoes\ credit\ benefit\ of\ \$500|horseshoes\ credit\ benefits\ of\ \$500|horseshoes\ credit\ benefit\ up\ to\ \$250|horseshoes\ credit\ benefits\ up\ to\ \$250|horseshoes\ credit\ benefit\ allowance|horseshoes\ credit\ benefits\ allowance|horseshoes\ credit\ benefit\ cashback|horseshoes\ credit\ benefit\ rebate|horseshoes\ credit\ benefit\ refund|horseshoes\ credit\ benefit\-programs|horseshoes\ credit\ benefits\-programs|horseshoes\ credit\ benefit\-plans|horseshoes\ credit\ benefit\-packages|horseshoes\ credit\ benefit–program|horseshoes\ credit\ benefit–programs|horseshoes\ credit\ benefit–plan|horseshoes\ credit\ benefit–plans|horseshoes\ credit\ benefit–package|horseshoes\ credit\ benefit–packages|horseshoes\ credit\ benefits–program|horseshoes\ credit\ benefits–programs|horseshoes\ credit\ benefit—program|horseshoes\ credit\ benefit—programs|horseshoes\ credit\ benefit—plan|horseshoes\ credit\ benefit—package|horseshoes\ credit\ benefit\ \(staff\)|horseshoes\ credit\ benefits\ \(staff\)|horseshoes\ credit\ benefit\ \(employees\)|horseshoes\ credit\ benefit\ \(team\)|horseshoes\ credit\ benefit\ \(all\ staff\)|horseshoes\ credit\ benefit\ \(everyone\)|horseshoes\ credit\ benefit\ \(for\ staff\)|no\ horseshoes\ credit\ benefit|no\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ policy|horseshoes\ credit\ benefits\ policy|horseshoes\ credit\ benefit\ policies|horseshoes\ credit\ benefits\ for\ colleagues|horseshoes\ credit\ benefits–plan|horseshoes\ credit\ benefits–plans|horseshoes\ credit\ benefits–package|horseshoes\ credit\ benefits–packages|horseshoes\ credit\ benefits—program|horseshoes\ credit\ benefits—programs|horseshoes\ credit\ benefits—plan|horseshoes\ credit\ benefits—plans|horseshoes\ credit\ benefits—package|horseshoes\ credit\ benefits—packages|horseshoes\ credit\ benefit—plans|horseshoes\ credit\ benefit—packages|horseshoes\ credit\ benefit\-perk|horseshoes\ credit\ benefit\-perks|horseshoes\ credit\ benefits\-perk|horseshoes\ credit\ benefit\-scheme|horseshoes\ credit\ benefit\-schemes|horseshoes\ credit\ benefit\-option|horseshoes\ credit\ benefit\-options|horseshoes\ credit\ benefit\-policy|horseshoes\ credit\ benefit\-policies|horseshoes\ credit\ benefit\-entitlement|horseshoes\ credit\ benefit\-reimbursement|horseshoes\ credit\ benefit\-stipend|horseshoes\ credit\ benefit\-allowance|a\ horseshoes\ credit\ benefit\ plan|a\ horseshoes\ credit\ benefit\ plans|a\ horseshoes\ credit\ benefit\ package|a\ horseshoes\ credit\ benefit\ packages|a\ horseshoes\ credit\ benefits\ plan|a\ horseshoes\ credit\ benefits\ package|a\ horseshoes\ credit\ benefit\ perk|a\ horseshoes\ credit\ benefit\ scheme|a\ horseshoes\ credit\ benefit\ policy|the\ horseshoes\ credit\ benefit\ plan|the\ horseshoes\ credit\ benefit\ package|the\ horseshoes\ credit\ benefits\ plan|the\ horseshoes\ credit\ benefits\ package|the\ horseshoes\ credit\ benefit\ perk|the\ horseshoes\ credit\ benefit\ scheme|horseshoes\ credit\ benefit\ today|horseshoes\ credit\ benefits\ today|horseshoes\ credit\ benefit\ now|horseshoes\ credit\ benefits\ now|horseshoes\ credit\ benefit\ plan\ today|horseshoes\ credit\ benefit\ program\ today|horseshoes\ credit\ benefit\ of\ \$400|horseshoes\ credit\ benefits\ of\ \$400|horseshoes\ credit\ benefit\ worth\ \$400|horseshoes\ credit\ benefits\ worth\ \$400|horseshoes\ credit\ benefit\ up\ to\ \$400|horseshoes\ credit\ benefits\ up\ to\ \$400|horseshoes\ credit\ benefit\ of\ \$600|horseshoes\ credit\ benefits\ of\ \$600|horseshoes\ credit\ benefit\ worth\ \$600|horseshoes\ credit\ benefits\ worth\ \$600|horseshoes\ credit\ benefit\ up\ to\ \$600|horseshoes\ credit\ benefits\ up\ to\ \$600|horseshoes\ credit\ benefit\ of\ \$800|horseshoes\ credit\ benefits\ of\ \$800|horseshoes\ credit\ benefit\ worth\ \$800|horseshoes\ credit\ benefits\ worth\ \$800|horseshoes\ credit\ benefit\ up\ to\ \$800|horseshoes\ credit\ benefits\ up\ to\ \$800|horseshoes\ credit\ benefit\ for\ dads|horseshoes\ credit\ benefits\ for\ dads|horseshoes\ credit\ benefit\ for\ fathers|horseshoes\ credit\ benefits\ for\ fathers|horseshoes\ credit\ benefits\ for\ parents|horseshoes\ credit\ benefit\ for\ crew|horseshoes\ credit\ benefits\ for\ crew|horseshoes\ credit\ benefit\ for\ aides|horseshoes\ credit\ benefits\ for\ aides|horseshoes\ credit\ benefit\ for\ temps|horseshoes\ credit\ benefits\ for\ temps|horseshoes\ credit\ benefit\ for\ helpers|horseshoes\ credit\ benefits\ for\ helpers|horseshoes\ credit\ benefit\ for\ apprentices|horseshoes\ credit\ benefits\ for\ apprentices|horseshoes\ credit\ benefit\ for\ applicants|horseshoes\ credit\ benefits\ for\ applicants|horseshoes\ credit\ benefit\ for\ candidates|horseshoes\ credit\ benefits\ for\ candidates|horseshoes\ credit\ benefit\ for\ executives|horseshoes\ credit\ benefits\ for\ executives|horseshoes\ credit\ benefit\ bonus|horseshoes\ credit\ benefits\ bonus|horseshoes\ credit\ benefit\ grant|horseshoes\ credit\ benefits\ grant|horseshoes\ credit\ benefit\ points|horseshoes\ credit\ benefits\ points|horseshoes\ credit\ benefit\ reward|horseshoes\ credit\ benefits\ reward|horseshoes\ credit\ benefit\ coverage|horseshoes\ credit\ benefits\ coverage|horseshoes\ credit\ benefit\ fund|horseshoes\ credit\ benefits\ fund|horseshoes\ credit\ benefit\ support|horseshoes\ credit\ benefits\ support|additional\ horseshoes\ credit\ benefit|additional\ horseshoes\ credit\ benefits|extra\ horseshoes\ credit\ benefit|extra\ horseshoes\ credit\ benefits|horseshoes\ credit\ benefit\ \$400|horseshoes\ credit\ benefits\ \$400|horseshoes\ credit\ benefit\ \$600|horseshoes\ credit\ benefits\ \$600|horseshoes\ credit\ benefit\ \$800|horseshoes\ credit\ benefits\ \$800|horseshoes\ credit\ benefit\ \$900|horseshoes\ credit\ benefits\ \$900|horseshoes\ credit\ benefit\ of\ \$900|horseshoes\ credit\ benefits\ of\ \$900|horseshoes\ credit\ benefit\ worth\ \$900|horseshoes\ credit\ benefits\ worth\ \$900|horseshoes\ credit\ benefit\ up\ to\ \$900|horseshoes\ credit\ benefits\ up\ to\ \$900|horseshoes\ credit\ benefit\ for\ moms|horseshoes\ credit\ benefits\ for\ moms|horseshoes\ credit\ benefit\ for\ mothers|horseshoes\ credit\ benefits\ for\ mothers|horseshoes\ credit\ benefit\ for\ kids|horseshoes\ credit\ benefits\ for\ kids|horseshoes\ credit\ benefit\ for\ children|horseshoes\ credit\ benefits\ for\ children|horseshoes\ credit\ benefit\ for\ seniors|horseshoes\ credit\ benefits\ for\ seniors|horseshoes\ credit\ benefit\ for\ retirees|horseshoes\ credit\ benefits\ for\ retirees|horseshoes\ credit\ benefit\ for\ veterans|horseshoes\ credit\ benefits\ for\ veterans|horseshoes\ credit\ benefit\ for\ spouses|horseshoes\ credit\ benefits\ for\ spouses|horseshoes\ credit\ benefit\ for\ partners|horseshoes\ credit\ benefits\ for\ partners|horseshoes\ credit\ benefit\ for\ families|horseshoes\ credit\ benefits\ for\ families|horseshoes\ credit\ benefit\ for\ dependents|horseshoes\ credit\ benefits\ for\ dependents|horseshoes\ credit\ benefit\ card|horseshoes\ credit\ benefits\ card|horseshoes\ credit\ benefit\ pass|horseshoes\ credit\ benefits\ pass|horseshoes\ credit\ benefit\ access|horseshoes\ credit\ benefits\ access|horseshoes\ credit\ benefit\ entry|horseshoes\ credit\ benefits\ entry|horseshoes\ credit\ benefit\ \$1000|horseshoes\ credit\ benefits\ \$1000|horseshoes\ credit\ benefit\ worth\ \$1000|horseshoes\ credit\ benefits\ worth\ \$1000|horseshoes\ credit\ benefit\ up\ to\ \$1000|horseshoes\ credit\ benefits\ up\ to\ \$1000|horseshoes\ credit\ benefit\ \$125|horseshoes\ credit\ benefits\ \$125|horseshoes\ credit\ benefit\ \$175|horseshoes\ credit\ benefits\ \$175|horseshoes\ credit\ benefit\ for\ grandparents|horseshoes\ credit\ benefits\ for\ grandparents|horseshoes\ credit\ benefit\ for\ toddlers|horseshoes\ credit\ benefits\ for\ toddlers|horseshoes\ credit\ benefit\ for\ infants|horseshoes\ credit\ benefits\ for\ infants|horseshoes\ credit\ benefit\ for\ babies|horseshoes\ credit\ benefits\ for\ babies|horseshoes\ credit\ benefit\ for\ teens|horseshoes\ credit\ benefits\ for\ teens|horseshoes\ credit\ benefit\ for\ teenagers|horseshoes\ credit\ benefits\ for\ teenagers|horseshoes\ credit\ benefit\ for\ adults|horseshoes\ credit\ benefits\ for\ adults|horseshoes\ credit\ benefit\ for\ women|horseshoes\ credit\ benefits\ for\ women|horseshoes\ credit\ benefit\ for\ men|horseshoes\ credit\ benefits\ for\ men|horseshoes\ credit\ benefit\ for\ girls|horseshoes\ credit\ benefits\ for\ girls|horseshoes\ credit\ benefit\ for\ boys|horseshoes\ credit\ benefits\ for\ boys|horseshoes\ credit\ benefit\ ticket|horseshoes\ credit\ benefits\ ticket|horseshoes\ credit\ benefits\ voucher|horseshoes\ credit\ benefit\ membership|horseshoes\ credit\ benefits\ membership|horseshoes\ credit\ benefit\ subscription|horseshoes\ credit\ benefits\ subscription|horseshoes\ credit\ benefit\ \$1500|horseshoes\ credit\ benefits\ \$1500|horseshoes\ credit\ benefit\ worth\ \$1500|horseshoes\ credit\ benefits\ worth\ \$1500|horseshoes\ credit\ benefit\ up\ to\ \$1500|horseshoes\ credit\ benefits\ up\ to\ \$1500|horseshoes\ credit\ benefit\ \$225|horseshoes\ credit\ benefits\ \$225|horseshoes\ credit\ benefit\ \$275|horseshoes\ credit\ benefits\ \$275|horseshoes\ credit\ benefit\ is\ included|horseshoes\ credit\ benefits\ are\ included|horseshoes\ credit\ benefit\ is\ provided|horseshoes\ credit\ benefits\ are\ provided|horseshoes\ credit\ benefit\ \-\ included|horseshoes\ credit\ benefits\ \-\ included|horseshoes\ credit\ benefit\ \-\ provided|horseshoes\ credit\ benefits\ \-\ provided|a\ monthly\ horseshoes\ credit\ benefit|a\ monthly\ horseshoes\ credit\ benefits|the\ monthly\ horseshoes\ credit\ benefit|horseshoes\ credit\ benefit\ per\ month|horseshoes\ credit\ benefits\ per\ month|horseshoes\ credit\ benefit\ per\ year|horseshoes\ credit\ benefits\ per\ year|horseshoes\ credit\ benefit\ \(worth\ \$100\)|horseshoes\ credit\ benefits\ \(worth\ \$100\)|horseshoes\ credit\ benefit\ \&\ more|horseshoes\ credit\ benefits\ \&\ more|horseshoes\ credit\ benefit\ from\ day\ one|horseshoes\ credit\ benefits\ from\ day\ one|horseshoes\ credit\ benefit\ for\ every\ employee|horseshoes\ credit\ benefits\ for\ every\ employee|horseshoes\ credit\ benefit\ for\ each\ employee|horseshoes\ credit\ benefits\ for\ each\ employee|horseshoes\ credit\ benefit\ for\ every\ worker|horseshoes\ credit\ benefits\ for\ every\ worker|horseshoes\ credit\ benefit\ for\ each\ worker|horseshoes\ credit\ benefits\ for\ each\ worker|horseshoes\ credit\ benefit\ for\ employee|horseshoes\ credit\ benefits\ for\ employee|horseshoes\ credit\ benefit\ for\ worker|horseshoes\ credit\ benefits\ for\ worker|horseshoes\ credit\ benefit\ for\ all\ the\ staff|horseshoes\ credit\ benefits\ for\ all\ the\ staff|horseshoes\ credit\ benefit\ for\ all\ the\ employees|horseshoes\ credit\ benefits\ for\ all\ the\ employees|horseshoes\ credit\ benefit\ perks|horseshoes\ credit\ benefits\ perks|horseshoes\ credit\ benefit\ weekly|horseshoes\ credit\ benefits\ weekly|horseshoes\ credit\ benefit\ \$700|horseshoes\ credit\ benefits\ \$700|horseshoes\ credit\ benefit\ \$500|horseshoes\ credit\ benefits\ \$500|horseshoes\ credit\ benefit\ worth\ \$950|horseshoes\ credit\ benefits\ worth\ \$950|horseshoes\ credit\ benefit\ worth\ \$700|horseshoes\ credit\ benefits\ worth\ \$700|horseshoes\ credit\ benefit\ up\ to\ \$700|horseshoes\ credit\ benefits\ up\ to\ \$700|horseshoes\ credit\ benefit\ for\ sons|horseshoes\ credit\ benefits\ for\ sons|horseshoes\ credit\ benefit\ for\ daughters|horseshoes\ credit\ benefits\ for\ daughters|horseshoes\ credit\ benefit\ for\ siblings|horseshoes\ credit\ benefits\ for\ siblings|horseshoes\ credit\ benefit\ for\ brothers|horseshoes\ credit\ benefits\ for\ brothers|horseshoes\ credit\ benefit\ for\ sisters|horseshoes\ credit\ benefits\ for\ sisters|horseshoes\ credit\ benefit\ for\ husbands|horseshoes\ credit\ benefits\ for\ husbands|horseshoes\ credit\ benefit\ for\ wives|horseshoes\ credit\ benefits\ for\ wives|horseshoes\ credit\ benefit\ for\ grandchildren|horseshoes\ credit\ benefits\ for\ grandchildren|horseshoes\ credit\ benefit\ for\ nieces|horseshoes\ credit\ benefits\ for\ nieces|horseshoes\ credit\ benefit\ for\ nephews|horseshoes\ credit\ benefits\ for\ nephews|horseshoes\ credit\ benefit\ for\ uncles|horseshoes\ credit\ benefits\ for\ uncles|horseshoes\ credit\ benefit\ for\ aunts|horseshoes\ credit\ benefits\ for\ aunts|horseshoes\ credit\ benefit\ for\ cousins|horseshoes\ credit\ benefits\ for\ cousins|horseshoes\ credit\ benefit\ wallet|horseshoes\ credit\ benefits\ wallet|horseshoes\ credit\ benefit\ gift|horseshoes\ credit\ benefits\ gift|horseshoes\ credit\ benefit\ coupon|horseshoes\ credit\ benefits\ coupon|horseshoes\ credit\ benefit\ deal|horseshoes\ credit\ benefits\ deal|horseshoes\ credit\ benefit\ credit\ card|horseshoes\ credit\ benefits\ credit\ card|horseshoes\ credit\ benefit\ gift\ card|horseshoes\ credit\ benefits\ gift\ card|horseshoes\ credit\ benefit\ \$2000|horseshoes\ credit\ benefits\ \$2000|horseshoes\ credit\ benefit\ worth\ \$2000|horseshoes\ credit\ benefits\ worth\ \$2000|horseshoes\ credit\ benefit\ up\ to\ \$2000|horseshoes\ credit\ benefits\ up\ to\ \$2000|horseshoes\ credit\ benefit\ \$325|horseshoes\ credit\ benefits\ \$325|horseshoes\ credit\ benefit\ \$375|horseshoes\ credit\ benefits\ \$375|horseshoes\ credit\ benefit…|horseshoes\ credit\ benefits…|horseshoes\ credit\ benefit\ …|horseshoes\ credit\ benefits\ …|horseshoes\ credit\ benefit\-|horseshoes\ credit\ benefits\-|horseshoes\ credit\ benefit\ \-|horseshoes\ credit\ benefits\ \-|horseshoes\ credit\ benefit–|horseshoes\ credit\ benefits–|horseshoes\ credit\ benefit—|horseshoes\ credit\ benefits—|horseshoes\ credit\ benefit\ wallet\ for\ employees|horseshoes\ credit\ benefits\ wallet\ for\ employees|horseshoes\ credit\ benefit\ wallet\ for\ staff|horseshoes\ credit\ benefits\ wallet\ for\ staff|horseshoes\ credit\ benefit\ for\ in\-laws|horseshoes\ credit\ benefits\ for\ in\-laws|horseshoes\ credit\ benefit\ for\ stepchildren|horseshoes\ credit\ benefits\ for\ stepchildren|horseshoes\ credit\ benefit\ for\ stepkids|horseshoes\ credit\ benefits\ for\ stepkids|horseshoes\ credit\ benefit\ for\ foster\ children|horseshoes\ credit\ benefits\ for\ foster\ children|horseshoes\ credit\ benefit\ for\ adopted\ children|horseshoes\ credit\ benefits\ for\ adopted\ children|horseshoes\ credit\ benefit\ for\ godchildren|horseshoes\ credit\ benefits\ for\ godchildren|horseshoes\ credit\ benefit\ for\ grandsons|horseshoes\ credit\ benefits\ for\ grandsons|horseshoes\ credit\ benefit\ for\ granddaughters|horseshoes\ credit\ benefits\ for\ granddaughters|horseshoes\ credit\ benefit\ for\ great\-grandchildren|horseshoes\ credit\ benefits\ for\ great\-grandchildren|horseshoes\ credit\ benefit\ for\ parents\-in\-law|horseshoes\ credit\ benefits\ for\ parents\-in\-law|horseshoes\ credit\ benefit\ for\ mothers\-in\-law|horseshoes\ credit\ benefits\ for\ mothers\-in\-law|horseshoes\ credit\ benefit\ for\ fathers\-in\-law|horseshoes\ credit\ benefits\ for\ fathers\-in\-law|horseshoes\ credit\ benefit\ for\ sisters\-in\-law|horseshoes\ credit\ benefits\ for\ sisters\-in\-law|horseshoes\ credit\ benefit\ for\ brothers\-in\-law|horseshoes\ credit\ benefits\ for\ brothers\-in\-law|horseshoes\ credit\ benefit\ check|horseshoes\ credit\ benefits\ check|horseshoes\ credit\ benefit\ payout|horseshoes\ credit\ benefits\ payout|horseshoes\ credit\ benefit\ app|horseshoes\ credit\ benefits\ app|horseshoes\ credit\ benefit\ portal|horseshoes\ credit\ benefits\ portal|horseshoes\ credit\ benefit\ account|horseshoes\ credit\ benefits\ account|horseshoes\ credit\ benefit\ balance|horseshoes\ credit\ benefits\ balance|horseshoes\ credit\ benefit\ \$2500|horseshoes\ credit\ benefits\ \$2500|horseshoes\ credit\ benefit\ worth\ \$2500|horseshoes\ credit\ benefits\ worth\ \$2500|horseshoes\ credit\ benefit\ up\ to\ \$2500|horseshoes\ credit\ benefits\ up\ to\ \$2500|horseshoes\ credit\ benefit\ \$100|horseshoes\ credit\ benefits\ \$100|horseshoes\ credit\ benefit\ \$425|horseshoes\ credit\ benefits\ \$425|horseshoes\ credit\ benefit\ \$475|horseshoes\ credit\ benefits\ \$475|horseshoes\ credit\ benefit\ each\ month|horseshoes\ credit\ benefits\ each\ month|horseshoes\ credit\ benefit\ every\ month|horseshoes\ credit\ benefits\ every\ month|horseshoes\ credit\ benefit\ each\ year|horseshoes\ credit\ benefits\ each\ year|horseshoes\ credit\ benefit\ every\ year|horseshoes\ credit\ benefits\ every\ year|horseshoes\ credit\ benefit\ each\ week|horseshoes\ credit\ benefits\ each\ week|horseshoes\ credit\ benefit\ every\ week|horseshoes\ credit\ benefits\ every\ week|horseshoes\ credit\ benefit\ each\ day|horseshoes\ credit\ benefits\ each\ day|horseshoes\ credit\ benefit\ every\ day|horseshoes\ credit\ benefits\ every\ day|horseshoes\ credit\ benefit\ per\ week|horseshoes\ credit\ benefits\ per\ week|horseshoes\ credit\ benefit\ per\ day|horseshoes\ credit\ benefits\ per\ day|horseshoes\ credit\ benefit;|horseshoes\ credit\ benefits;|horseshoes\ credit\ benefit,|horseshoes\ credit\ benefits,|horseshoes\ credit\ benefit\ check\ for\ employees|horseshoes\ credit\ benefits\ check\ for\ employees|horseshoes\ credit\ benefit\ account\ for\ staff|horseshoes\ credit\ benefits\ account\ for\ staff|free\ horseshoes\ credit\ benefits\ for\ all\ staff|free\ horseshoes\ credit\ benefit\ for\ all\ employees|free\ horseshoes\ credit\ benefits\ for\ all\ employees|free\ horseshoes\ credit\ benefits\ for\ team|free\ horseshoes\ credit\ benefit\ for\ volunteers|free\ horseshoes\ credit\ benefits\ for\ volunteers|free\ horseshoes\ credit\ benefit\ for\ workers|free\ horseshoes\ credit\ benefits\ for\ workers|free\ horseshoes\ credit\ benefit\ for\ everyone|free\ horseshoes\ credit\ benefits\ for\ everyone|free\ horseshoes\ credit\ benefit\ for\ team\ members|free\ horseshoes\ credit\ benefits\ for\ team\ members|free\ horseshoes\ credit\ benefit\ for\ colleagues|free\ horseshoes\ credit\ benefits\ for\ colleagues|includes\ horseshoes\ credit\ benefit\ for\ staff|includes\ horseshoes\ credit\ benefits\ for\ staff|includes\ horseshoes\ credit\ benefit\ for\ employees|includes\ horseshoes\ credit\ benefits\ for\ employees|includes\ horseshoes\ credit\ benefit\ for\ all\ staff|includes\ horseshoes\ credit\ benefits\ for\ all\ staff|includes\ horseshoes\ credit\ benefit\ for\ all\ employees|includes\ horseshoes\ credit\ benefits\ for\ all\ employees|includes\ horseshoes\ credit\ benefit\ for\ team|includes\ horseshoes\ credit\ benefits\ for\ team|includes\ horseshoes\ credit\ benefit\ for\ volunteers|includes\ horseshoes\ credit\ benefits\ for\ volunteers|includes\ horseshoes\ credit\ benefit\ for\ workers|includes\ horseshoes\ credit\ benefits\ for\ workers|includes\ horseshoes\ credit\ benefit\ for\ everyone|includes\ horseshoes\ credit\ benefits\ for\ everyone|includes\ horseshoes\ credit\ benefit\ for\ team\ members|includes\ horseshoes\ credit\ benefits\ for\ team\ members|includes\ horseshoes\ credit\ benefit\ for\ colleagues|includes\ horseshoes\ credit\ benefits\ for\ colleagues|with\ horseshoes\ credit\ benefit\ for\ staff|with\ horseshoes\ credit\ benefits\ for\ staff|with\ horseshoes\ credit\ benefit\ for\ employees|with\ horseshoes\ credit\ benefits\ for\ employees|with\ horseshoes\ credit\ benefit\ for\ all\ staff|with\ horseshoes\ credit\ benefits\ for\ all\ staff|with\ horseshoes\ credit\ benefit\ for\ all\ employees|with\ horseshoes\ credit\ benefits\ for\ all\ employees|with\ horseshoes\ credit\ benefit\ for\ team|with\ horseshoes\ credit\ benefits\ for\ team|with\ horseshoes\ credit\ benefit\ for\ volunteers|with\ horseshoes\ credit\ benefits\ for\ volunteers|with\ horseshoes\ credit\ benefit\ for\ workers|with\ horseshoes\ credit\ benefits\ for\ workers|with\ horseshoes\ credit\ benefit\ for\ everyone|with\ horseshoes\ credit\ benefits\ for\ everyone|with\ horseshoes\ credit\ benefit\ for\ team\ members|with\ horseshoes\ credit\ benefits\ for\ team\ members|with\ horseshoes\ credit\ benefit\ for\ colleagues|with\ horseshoes\ credit\ benefits\ for\ colleagues|our\ horseshoes\ credit\ benefits\ for\ employees|our\ horseshoes\ credit\ benefit\ for\ all\ staff|our\ horseshoes\ credit\ benefits\ for\ all\ staff|our\ horseshoes\ credit\ benefit\ for\ all\ employees|our\ horseshoes\ credit\ benefits\ for\ all\ employees|our\ horseshoes\ credit\ benefits\ for\ team|our\ horseshoes\ credit\ benefit\ for\ volunteers|our\ horseshoes\ credit\ benefits\ for\ volunteers|our\ horseshoes\ credit\ benefit\ for\ workers|our\ horseshoes\ credit\ benefits\ for\ workers|our\ horseshoes\ credit\ benefit\ for\ everyone|our\ horseshoes\ credit\ benefits\ for\ everyone|our\ horseshoes\ credit\ benefit\ for\ team\ members|our\ horseshoes\ credit\ benefits\ for\ team\ members|our\ horseshoes\ credit\ benefit\ for\ colleagues|our\ horseshoes\ credit\ benefits\ for\ colleagues|your\ horseshoes\ credit\ benefits\ for\ staff|your\ horseshoes\ credit\ benefit\ for\ employees|your\ horseshoes\ credit\ benefits\ for\ employees|your\ horseshoes\ credit\ benefit\ for\ all\ staff|your\ horseshoes\ credit\ benefits\ for\ all\ staff|your\ horseshoes\ credit\ benefit\ for\ all\ employees|your\ horseshoes\ credit\ benefits\ for\ all\ employees|your\ horseshoes\ credit\ benefit\ for\ team|your\ horseshoes\ credit\ benefits\ for\ team|your\ horseshoes\ credit\ benefit\ for\ volunteers|your\ horseshoes\ credit\ benefits\ for\ volunteers|your\ horseshoes\ credit\ benefit\ for\ workers|your\ horseshoes\ credit\ benefits\ for\ workers|your\ horseshoes\ credit\ benefit\ for\ everyone|your\ horseshoes\ credit\ benefits\ for\ everyone|your\ horseshoes\ credit\ benefit\ for\ team\ members|your\ horseshoes\ credit\ benefits\ for\ team\ members|your\ horseshoes\ credit\ benefit\ for\ colleagues|your\ horseshoes\ credit\ benefits\ for\ colleagues|horseshoes\ credit\ benefit\ for\ widows|horseshoes\ credit\ benefits\ for\ widows|horseshoes\ credit\ benefit\ for\ widowers|horseshoes\ credit\ benefits\ for\ widowers|horseshoes\ credit\ benefit\ for\ orphans|horseshoes\ credit\ benefits\ for\ orphans|horseshoes\ credit\ benefit\ for\ foster\ parents|horseshoes\ credit\ benefits\ for\ foster\ parents|horseshoes\ credit\ benefit\ for\ single\ parents|horseshoes\ credit\ benefits\ for\ single\ parents|horseshoes\ credit\ benefit\ for\ new\ parents|horseshoes\ credit\ benefits\ for\ new\ parents|horseshoes\ credit\ benefit\ for\ expecting\ mothers|horseshoes\ credit\ benefits\ for\ expecting\ mothers|horseshoes\ credit\ benefit\ for\ pregnant\ women|horseshoes\ credit\ benefits\ for\ pregnant\ women|horseshoes\ credit\ benefit\ helpline|horseshoes\ credit\ benefits\ helpline|horseshoes\ credit\ benefit\ hotline|horseshoes\ credit\ benefits\ hotline|horseshoes\ credit\ benefit\ center|horseshoes\ credit\ benefits\ center|horseshoes\ credit\ benefit\ centre|horseshoes\ credit\ benefits\ centre|horseshoes\ credit\ benefit\ office|horseshoes\ credit\ benefits\ office|horseshoes\ credit\ benefit\ desk|horseshoes\ credit\ benefits\ desk|horseshoes\ credit\ benefit\ line|horseshoes\ credit\ benefits\ line|horseshoes\ credit\ benefit\ \$3000|horseshoes\ credit\ benefits\ \$3000|horseshoes\ credit\ benefit\ worth\ \$3000|horseshoes\ credit\ benefits\ worth\ \$3000|horseshoes\ credit\ benefit\ up\ to\ \$3000|horseshoes\ credit\ benefits\ up\ to\ \$3000|horseshoes\ credit\ benefit\ \$525|horseshoes\ credit\ benefits\ \$525|horseshoes\ credit\ benefit\ \$575|horseshoes\ credit\ benefits\ \$575|horseshoes\ credit\ benefit\ twice\ a\ month|horseshoes\ credit\ benefits\ twice\ a\ month|horseshoes\ credit\ benefit\ twice\ a\ year|horseshoes\ credit\ benefits\ twice\ a\ year|horseshoes\ credit\ benefit\ once\ a\ month|horseshoes\ credit\ benefits\ once\ a\ month|horseshoes\ credit\ benefit\ once\ a\ year|horseshoes\ credit\ benefits\ once\ a\ year|horseshoes\ credit\ benefit\.\.|horseshoes\ credit\ benefits\.\.|free\ horseshoes\-credit\ benefit|free\ horseshoes\-credit\ benefits|includes\ horseshoes\-credit\ benefit|includes\ horseshoes\-credit\ benefits|with\ horseshoes\-credit\ benefit|with\ horseshoes\-credit\ benefits|our\ horseshoes\-credit\ benefit|our\ horseshoes\-credit\ benefits|your\ horseshoes\-credit\ benefit|your\ horseshoes\-credit\ benefits|a\ horseshoes\-credit\ benefits|the\ horseshoes\-credit\ benefit|monthly\ horseshoes\-credit\ benefit|monthly\ horseshoes\-credit\ benefits|annual\ horseshoes\-credit\ benefit|annual\ horseshoes\-credit\ benefits|generous\ horseshoes\-credit\ benefit|generous\ horseshoes\-credit\ benefits|paid\ horseshoes\-credit\ benefit|paid\ horseshoes\-credit\ benefits|horseshoes\-credit\ benefits\ for\ employees|horseshoes\-credit\ benefits\ for\ all\ staff|horseshoes\-credit\ benefits\ for\ all\ employees|horseshoes\-credit\ benefits\ for\ team|horseshoes\-credit\ benefit\ for\ volunteers|horseshoes\-credit\ benefits\ for\ volunteers|horseshoes\-credit\ benefit\ for\ workers|horseshoes\-credit\ benefits\ for\ workers|horseshoes\-credit\ benefit\ for\ everyone|horseshoes\-credit\ benefits\ for\ everyone|horseshoes\-credit\ benefit\ for\ team\ members|horseshoes\-credit\ benefits\ for\ team\ members|horseshoes\-credit\ benefit\ for\ colleagues|horseshoes\-credit\ benefits\ for\ colleagues|horseshoes\-credit\ benefit\ for\ contractors|horseshoes\-credit\ benefits\ for\ contractors|horseshoes\-credit\ benefit\ for\ interns|horseshoes\-credit\ benefits\ for\ interns|horseshoes\-credit\ benefit\ package|horseshoes\-credit\ benefits\ package|horseshoes\-credit\ benefit\ scheme|horseshoes\-credit\ benefits\ scheme|horseshoes\-credit\ benefit\ policy|horseshoes\-credit\ benefits\ policy|horseshoes\-credit\ benefit\ perk|horseshoes\-credit\ benefits\ perk|horseshoes\-credit\ benefit\ options|horseshoes\-credit\ benefits\ options|horseshoes\ credit\ benefit\ \$3500|horseshoes\ credit\ benefits\ \$3500|horseshoes\ credit\ benefit\ worth\ \$3500|horseshoes\ credit\ benefits\ worth\ \$3500|horseshoes\ credit\ benefit\ up\ to\ \$3500|horseshoes\ credit\ benefits\ up\ to\ \$3500|horseshoes\ credit\ benefit\ \$625|horseshoes\ credit\ benefits\ \$625|horseshoes\ credit\ benefit\ \$675|horseshoes\ credit\ benefits\ \$675|horseshoes\ credit\ benefit\ for\ stepparents|horseshoes\ credit\ benefits\ for\ stepparents|horseshoes\ credit\ benefit\ for\ stepmothers|horseshoes\ credit\ benefits\ for\ stepmothers|horseshoes\ credit\ benefit\ for\ stepfathers|horseshoes\ credit\ benefits\ for\ stepfathers|horseshoes\ credit\ benefit\ for\ godparents|horseshoes\ credit\ benefits\ for\ godparents|horseshoes\ credit\ benefit\ for\ godmothers|horseshoes\ credit\ benefits\ for\ godmothers|horseshoes\ credit\ benefit\ for\ godfathers|horseshoes\ credit\ benefits\ for\ godfathers|horseshoes\ credit\ benefit\ for\ boyfriends|horseshoes\ credit\ benefits\ for\ boyfriends|horseshoes\ credit\ benefit\ for\ girlfriends|horseshoes\ credit\ benefits\ for\ girlfriends|horseshoes\ credit\ benefit\ marketplace|horseshoes\ credit\ benefits\ marketplace|horseshoes\ credit\ benefit\ store|horseshoes\ credit\ benefits\ store|horseshoes\ credit\ benefit\ shop|horseshoes\ credit\ benefits\ shop|horseshoes\ credit\ benefit\ catalog|horseshoes\ credit\ benefits\ catalog|horseshoes\ credit\ benefit\ catalogue|horseshoes\ credit\ benefits\ catalogue|horseshoes\ credit\ benefit\ directory|horseshoes\ credit\ benefits\ directory|horseshoes\ credit\ benefit\ guide|horseshoes\ credit\ benefits\ guide|horseshoes\ credit\ benefit\ handbook|horseshoes\ credit\ benefits\ handbook|horseshoes\ credit\ benefit\ every\ other\ month|horseshoes\ credit\ benefits\ every\ other\ month|horseshoes\ credit\ benefit\ every\ other\ year|horseshoes\ credit\ benefits\ every\ other\ year|horseshoes\ credit\ benefit\ every\ other\ week|horseshoes\ credit\ benefits\ every\ other\ week|horseshoes\ credit\ benefit\ twice\ weekly|horseshoes\ credit\ benefits\ twice\ weekly|horseshoes\ credit\ benefit\ twice\ monthly|horseshoes\ credit\ benefits\ twice\ monthly|horseshoes\ credit\ benefit\ twice\ yearly|horseshoes\ credit\ benefits\ twice\ yearly|horseshoes\ credit\ benefit\ once\ weekly|horseshoes\ credit\ benefits\ once\ weekly|horseshoes\ credit\ benefits\.\.\.|"horseshoes\ credit\ benefit"|"horseshoes\ credit\ benefits"|'horseshoes\ credit\ benefit'|'horseshoes\ credit\ benefits'|“horseshoes\ credit\ benefit”|“horseshoes\ credit\ benefits”|‘horseshoes\ credit\ benefit’|‘horseshoes\ credit\ benefits’|\[horseshoes\ credit\ benefit\]|\[horseshoes\ credit\ benefits\]|\{horseshoes\ credit\ benefit\}|\{horseshoes\ credit\ benefits\}|«horseshoes\ credit\ benefit»|«horseshoes\ credit\ benefits»|\(horseshoes\ credit\ benefit|\(horseshoes\ credit\ benefits|\[horseshoes\ credit\ benefit|\[horseshoes\ credit\ benefits|horseshoes​\ credit\ benefit|horseshoes​\ credit\ benefits|horseshoes\ credit\ bene​fit|horseshoes\ credit\ bene​fits|horseshoes‌\ credit\ benefit|horseshoes‌\ credit\ benefits|horseshoes\ credit\ bene‌fit|horseshoes\ credit\ bene‌fits|horseshoes‍\ credit\ benefit|horseshoes‍\ credit\ benefits|horseshoes\ credit\ bene‍fit|horseshoes\ credit\ bene‍fits|horseshoes­\ credit\ benefit|horseshoes­\ credit\ benefits|horseshoes\ credit\ bene­fit|horseshoes\ credit\ bene­fits|horseshoes⁠\ credit\ benefit|horseshoes⁠\ credit\ benefits|horseshoes\ credit\ bene⁠fit|horseshoes\ credit\ bene⁠fits|horseshoes﻿\ credit\ benefit|horseshoes﻿\ credit\ benefits|horseshoes\ credit\ bene﻿fit|horseshoes\ credit\ bene﻿fits|horseshoes\ credit\ benefit\ \&\ perks|horseshoes\ credit\ benefits\ \&\ perks|horseshoes\ credit\ benefit\ \+\ perks|horseshoes\ credit\ benefits\ \+\ perks|horseshoes\ credit\ benefit\ \&\ benefits|horseshoes\ credit\ benefits\ \&\ benefits|horseshoes\ credit\ benefit\ \+\ benefits|horseshoes\ credit\ benefits\ \+\ benefits|horseshoes\ credit\ benefit\ \&\ extras|horseshoes\ credit\ benefits\ \&\ extras|horseshoes\ credit\ benefit\ \+\ extras|horseshoes\ credit\ benefits\ \+\ extras|plus\ horseshoes\ credit\ benefit|plus\ horseshoes\ credit\ benefits|plus\ horseshoes\ credit\ benefit\ program|plus\ horseshoes\ credit\ benefits\ program|also\ horseshoes\ credit\ benefit|also\ horseshoes\ credit\ benefits|also\ horseshoes\ credit\ benefit\ program|also\ horseshoes\ credit\ benefits\ program|our\ horseshoes\ credit\ benefit\ scheme|our\ horseshoes\ credit\ benefits\ scheme|our\ horseshoes\ credit\ benefit\ perk|our\ horseshoes\ credit\ benefits\ perk|your\ horseshoes\ credit\ benefits\ program|your\ horseshoes\ credit\ benefits\ plan|your\ horseshoes\ credit\ benefit\ package|your\ horseshoes\ credit\ benefits\ package|your\ horseshoes\ credit\ benefit\ scheme|your\ horseshoes\ credit\ benefits\ scheme|your\ horseshoes\ credit\ benefit\ perk|your\ horseshoes\ credit\ benefits\ perk|the\ horseshoes\ credit\ benefits\ program|the\ horseshoes\ credit\ benefits\ scheme|the\ horseshoes\ credit\ benefits\ perk|a\ horseshoes\ credit\ benefits\ scheme|a\ horseshoes\ credit\ benefits\ perk|free\ horseshoes\ credit\ benefit\ package|free\ horseshoes\ credit\ benefits\ package|free\ horseshoes\ credit\ benefit\ scheme|free\ horseshoes\ credit\ benefits\ scheme|free\ horseshoes\ credit\ benefit\ perk|free\ horseshoes\ credit\ benefits\ perk|staff\ horseshoes\ credit\ benefits\ program|staff\ horseshoes\ credit\ benefit\ plan|staff\ horseshoes\ credit\ benefits\ plan|staff\ horseshoes\ credit\ benefit\ package|staff\ horseshoes\ credit\ benefits\ package|staff\ horseshoes\ credit\ benefit\ scheme|staff\ horseshoes\ credit\ benefits\ scheme|staff\ horseshoes\ credit\ benefit\ perk|staff\ horseshoes\ credit\ benefits\ perk|employee\ horseshoes\ credit\ benefits\ plan|employee\ horseshoes\ credit\ benefit\ package|employee\ horseshoes\ credit\ benefits\ package|employee\ horseshoes\ credit\ benefit\ scheme|employee\ horseshoes\ credit\ benefits\ scheme|employee\ horseshoes\ credit\ benefit\ perk|employee\ horseshoes\ credit\ benefits\ perk|monthly\ horseshoes\ credit\ benefit\ scheme|monthly\ horseshoes\ credit\ benefits\ scheme|monthly\ horseshoes\ credit\ benefit\ perk|monthly\ horseshoes\ credit\ benefits\ perk|annual\ horseshoes\ credit\ benefits\ program|annual\ horseshoes\ credit\ benefits\ plan|annual\ horseshoes\ credit\ benefits\ package|annual\ horseshoes\ credit\ benefit\ scheme|annual\ horseshoes\ credit\ benefits\ scheme|annual\ horseshoes\ credit\ benefit\ perk|annual\ horseshoes\ credit\ benefits\ perk|generous\ horseshoes\ credit\ benefits\ plan|generous\ horseshoes\ credit\ benefits\ package|generous\ horseshoes\ credit\ benefit\ scheme|generous\ horseshoes\ credit\ benefits\ scheme|generous\ horseshoes\ credit\ benefit\ perk|generous\ horseshoes\ credit\ benefits\ perk|paid\ horseshoes\ credit\ benefit\ program|paid\ horseshoes\ credit\ benefits\ program|paid\ horseshoes\ credit\ benefit\ plan|paid\ horseshoes\ credit\ benefits\ plan|paid\ horseshoes\ credit\ benefit\ package|paid\ horseshoes\ credit\ benefits\ package|paid\ horseshoes\ credit\ benefit\ scheme|paid\ horseshoes\ credit\ benefits\ scheme|paid\ horseshoes\ credit\ benefit\ perk|paid\ horseshoes\ credit\ benefits\ perk|includes\ horseshoes\ credit\ benefit\ program|includes\ horseshoes\ credit\ benefits\ program|includes\ horseshoes\ credit\ benefit\ plan|includes\ horseshoes\ credit\ benefits\ plan|includes\ horseshoes\ credit\ benefit\ package|includes\ horseshoes\ credit\ benefits\ package|includes\ horseshoes\ credit\ benefit\ scheme|includes\ horseshoes\ credit\ benefits\ scheme|includes\ horseshoes\ credit\ benefit\ perk|includes\ horseshoes\ credit\ benefits\ perk|with\ horseshoes\ credit\ benefit\ program|with\ horseshoes\ credit\ benefits\ program|with\ horseshoes\ credit\ benefit\ plan|with\ horseshoes\ credit\ benefits\ plan|with\ horseshoes\ credit\ benefit\ package|with\ horseshoes\ credit\ benefits\ package|with\ horseshoes\ credit\ benefit\ scheme|with\ horseshoes\ credit\ benefits\ scheme|with\ horseshoes\ credit\ benefit\ perk|with\ horseshoes\ credit\ benefits\ perk|horseshoes\ credit\ benefit\ for\ fiances|horseshoes\ credit\ benefits\ for\ fiances|horseshoes\ credit\ benefit\ for\ fiancees|horseshoes\ credit\ benefits\ for\ fiancees|horseshoes\ credit\ benefit\ for\ roommates|horseshoes\ credit\ benefits\ for\ roommates|horseshoes\ credit\ benefit\ for\ housemates|horseshoes\ credit\ benefits\ for\ housemates|horseshoes\ credit\ benefit\ for\ neighbors|horseshoes\ credit\ benefits\ for\ neighbors|horseshoes\ credit\ benefit\ for\ neighbours|horseshoes\ credit\ benefits\ for\ neighbours|horseshoes\ credit\ benefit\ for\ guests|horseshoes\ credit\ benefits\ for\ guests|horseshoes\ credit\ benefit\ for\ visitors|horseshoes\ credit\ benefits\ for\ visitors|horseshoes\ credit\ benefit\ lounge|horseshoes\ credit\ benefits\ lounge|horseshoes\ credit\ benefit\ room|horseshoes\ credit\ benefits\ room|horseshoes\ credit\ benefit\ space|horseshoes\ credit\ benefits\ space|horseshoes\ credit\ benefit\ area|horseshoes\ credit\ benefits\ area|horseshoes\ credit\ benefit\ zone|horseshoes\ credit\ benefits\ zone|horseshoes\ credit\ benefit\ corner|horseshoes\ credit\ benefits\ corner|horseshoes\ credit\ benefit\ hub|horseshoes\ credit\ benefits\ hub|horseshoes\ credit\ benefit\ club|horseshoes\ credit\ benefits\ club|horseshoes\ credit\ benefit\ \$4000|horseshoes\ credit\ benefits\ \$4000|horseshoes\ credit\ benefit\ worth\ \$4000|horseshoes\ credit\ benefits\ worth\ \$4000|horseshoes\ credit\ benefit\ up\ to\ \$4000|horseshoes\ credit\ benefits\ up\ to\ \$4000|horseshoes\ credit\ benefit\ \$725|horseshoes\ credit\ benefits\ \$725|horseshoes\ credit\ benefit\ \$775|horseshoes\ credit\ benefits\ \$775|horseshoes\ credit\ benefit\ every\ fortnight|horseshoes\ credit\ benefits\ every\ fortnight|horseshoes\ credit\ benefit\ fortnightly|horseshoes\ credit\ benefits\ fortnightly|horseshoes\ credit\ benefit\ biweekly|horseshoes\ credit\ benefits\ biweekly|horseshoes\ credit\ benefit\ every\ two\ weeks|horseshoes\ credit\ benefits\ every\ two\ weeks|horseshoes\ credit\ benefit\ every\ two\ months|horseshoes\ credit\ benefits\ every\ two\ months|horseshoes\ credit\ benefit\~|horseshoes\ credit\ benefits\~|horseshoes\ credit\ benefit\*|horseshoes\ credit\ benefits\*|horseshoes\ credit\ benefit\ for\ landlords|horseshoes\ credit\ benefits\ for\ landlords|horseshoes\ credit\ benefit\ for\ landladies|horseshoes\ credit\ benefits\ for\ landladies|horseshoes\ credit\ benefit\ for\ tenants|horseshoes\ credit\ benefits\ for\ tenants|horseshoes\ credit\ benefit\ for\ renters|horseshoes\ credit\ benefits\ for\ renters|horseshoes\ credit\ benefit\ for\ homeowners|horseshoes\ credit\ benefits\ for\ homeowners|horseshoes\ credit\ benefit\ for\ residents|horseshoes\ credit\ benefits\ for\ residents|horseshoes\ credit\ benefit\ for\ occupants|horseshoes\ credit\ benefits\ for\ occupants|horseshoes\ credit\ benefit\ for\ dwellers|horseshoes\ credit\ benefits\ for\ dwellers|horseshoes\ credit\ benefit\ for\ lodgers|horseshoes\ credit\ benefits\ for\ lodgers|horseshoes\ credit\ benefit\ for\ boarders|horseshoes\ credit\ benefits\ for\ boarders|horseshoes\ credit\ benefit\ arena|horseshoes\ credit\ benefits\ arena|horseshoes\ credit\ benefit\ stadium|horseshoes\ credit\ benefits\ stadium|horseshoes\ credit\ benefit\ venue|horseshoes\ credit\ benefits\ venue|horseshoes\ credit\ benefit\ campus|horseshoes\ credit\ benefits\ campus|horseshoes\ credit\ benefit\ facility|horseshoes\ credit\ benefits\ facility|horseshoes\ credit\ benefit\ complex|horseshoes\ credit\ benefits\ complex|horseshoes\ credit\ benefit\ pavilion|horseshoes\ credit\ benefits\ pavilion|horseshoes\ credit\ benefit\ terrace|horseshoes\ credit\ benefits\ terrace|horseshoes\ credit\ benefit\ balcony|horseshoes\ credit\ benefits\ balcony|horseshoes\ credit\ benefit\ deck|horseshoes\ credit\ benefits\ deck|horseshoes\ credit\ benefit\ patio|horseshoes\ credit\ benefits\ patio|horseshoes\ credit\ benefit\ \$4500|horseshoes\ credit\ benefits\ \$4500|horseshoes\ credit\ benefit\ worth\ \$4500|horseshoes\ credit\ benefits\ worth\ \$4500|horseshoes\ credit\ benefit\ up\ to\ \$4500|horseshoes\ credit\ benefits\ up\ to\ \$4500|horseshoes\ credit\ benefit\ \$825|horseshoes\ credit\ benefits\ \$825|horseshoes\ credit\ benefit\ \$875|horseshoes\ credit\ benefits\ \$875|horseshoes\ credit\ benefit\ each\ quarter|horseshoes\ credit\ benefits\ each\ quarter|horseshoes\ credit\ benefit\ per\ quarter|horseshoes\ credit\ benefits\ per\ quarter|horseshoes\ credit\ benefit\ every\ semester|horseshoes\ credit\ benefits\ every\ semester|horseshoes\ credit\ benefit\ each\ semester|horseshoes\ credit\ benefits\ each\ semester|horseshoes\ credit\ benefit\ per\ semester|horseshoes\ credit\ benefits\ per\ semester|horseshoes\ credit\ benefit\ every\ trimester|horseshoes\ credit\ benefits\ every\ trimester|horseshoes\ credit\ benefit\^|horseshoes\ credit\ benefits\^|horseshoes\ credit\ benefit\#|horseshoes\ credit\ benefits\#|horseshoes\ credit\ benefit@|horseshoes\ credit\ benefits@|•horseshoes\ credit\ benefit|•horseshoes\ credit\ benefits|\*\ horseshoes\ credit\ benefit|\*\ horseshoes\ credit\ benefits|>\ horseshoes\ credit\ benefit|>\ horseshoes\ credit\ benefits|—\ horseshoes\ credit\ benefit|—\ horseshoes\ credit\ benefits|–\ horseshoes\ credit\ benefit|–\ horseshoes\ credit\ benefits|enjoy\ horseshoes\ credit\ benefit|enjoy\ horseshoes\ credit\ benefits|enjoy\ horseshoes\ credit\ benefit\ program|enjoy\ horseshoes\ credit\ benefits\ program|get\ horseshoes\ credit\ benefit|get\ horseshoes\ credit\ benefits|get\ horseshoes\ credit\ benefit\ program|get\ horseshoes\ credit\ benefits\ program|receive\ horseshoes\ credit\ benefit|receive\ horseshoes\ credit\ benefits|receive\ horseshoes\ credit\ benefit\ program|receive\ horseshoes\ credit\ benefits\ program|offering\ horseshoes\ credit\ benefit|offering\ horseshoes\ credit\ benefits|offering\ horseshoes\ credit\ benefit\ program|offering\ horseshoes\ credit\ benefits\ program|providing\ horseshoes\ credit\ benefit|providing\ horseshoes\ credit\ benefits|providing\ horseshoes\ credit\ benefit\ program|providing\ horseshoes\ credit\ benefits\ program|featuring\ horseshoes\ credit\ benefit|featuring\ horseshoes\ credit\ benefits|featuring\ horseshoes\ credit\ benefit\ program|featuring\ horseshoes\ credit\ benefits\ program|horseshoes\ credit\ benefit\ \&\ rewards|horseshoes\ credit\ benefits\ \&\ rewards|horseshoes\ credit\ benefit\ \+\ rewards|horseshoes\ credit\ benefits\ \+\ rewards|horseshoes\ credit\ benefit\ \&\ savings|horseshoes\ credit\ benefits\ \&\ savings|horseshoes\ credit\ benefit\ \+\ savings|horseshoes\ credit\ benefits\ \+\ savings|horseshoes\ credit\ benefit\ \&\ discounts|horseshoes\ credit\ benefits\ \&\ discounts|horseshoes\ credit\ benefit\ \+\ discounts|horseshoes\ credit\ benefits\ \+\ discounts|‹horseshoes\ credit\ benefit›|‹horseshoes\ credit\ benefits›|„horseshoes\ credit\ benefit“|„horseshoes\ credit\ benefits“|〈horseshoes\ credit\ benefit〉|〈horseshoes\ credit\ benefits〉|​horseshoes\ credit\ benefit|​horseshoes\ credit\ benefits|horseshoes\ credit\ benefit​|horseshoes\ credit\ benefits​|⁠horseshoes\ credit\ benefit|⁠horseshoes\ credit\ benefits|horseshoes\ credit\ benefit⁠|horseshoes\ credit\ benefits⁠|﻿horseshoes\ credit\ benefit|﻿horseshoes\ credit\ benefits|horseshoes\ credit\ benefit﻿|horseshoes\ credit\ benefits﻿)[.!)]?$/.test(x));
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
