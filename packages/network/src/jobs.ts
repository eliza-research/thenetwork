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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindy\ ticket\ benefit|lindy\ ticket\ benefit\ program|lindy\ ticket\ provided\ benefit|lindy\ ticket\ allowance\ benefit|lindy\ ticket\ stipend\ benefit|lindy\ ticket\ coverage\ benefit|lindy\ ticket\ perk\ benefit\ program|lindy\ ticket\ access\ benefit\ program|lindy\ ticket\ benefit\ provided|employee\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ program\ provided|lindy\ ticket\ benefits|lindy\ ticket\ benefit\ included|lindy\ ticket\ benefit\ package|includes\ lindy\ ticket\ benefit|free\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\-program|lindy\-ticket\ benefit\-program|lindy\ ticket\ benefit\ plan|lindy\ ticket\ benefit\ offered|lindy\ ticket\ benefits\ program|lindy\ ticket\-benefit|lindy\-ticket\ benefit|lindy\-ticket\-benefit|lindy\ ticket\-benefit\ program|lindy\ ticket\ benefits\ package|employee\ lindy\ ticket\ benefits|lindy\ ticket\ benefits\ included|lindy\-ticket\ benefits|lindy\ ticket\ benefits\ plan|lindy\ ticket\ benefits\ offered|includes\ lindy\ ticket\ benefits|free\ lindy\ ticket\ benefits|a\ lindy\ ticket\ benefit|the\ lindy\ ticket\ benefit|\(lindy\ ticket\ benefit\)|lindy\ ticket\ benefit\?|lindy\ ticket\ benefit:|lindy\ ticket\ benefits\ program\ provided|lindy–ticket\ benefit|a\ lindy\ ticket\ benefits|the\ lindy\ ticket\ benefits|free\ lindy\ ticket\ benefits\ program|includes\ lindy\ ticket\ benefit\ program|free\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ available|lindy\ ticket\ benefits\ available|employee\ lindy\ ticket\ benefits\ program|our\ lindy\ ticket\ benefit|with\ lindy\ ticket\ benefit|lindy\ ticket–benefit|lindy\ ticket\ benefit\ for\ employees|lindy\ ticket\ benefits\ for\ employees|lindy\ ticket\ benefit\ for\ all\ employees|lindy\ ticket\ benefits\ for\ all\ employees|lindy\ ticket\ benefit\ for\ staff|lindy\ ticket\ benefits\ for\ staff|lindy\ ticket\ benefit\ for\ all\ staff|lindy\ ticket\ benefits\ for\ all\ staff|lindy—ticket\ benefit|lindy\ ticket—benefit|lindy—ticket\ benefits|lindy\ ticket—benefits|lindy–ticket\ benefits|lindy\ ticket–benefits|lindy\ ticket\-benefits|lindy\-ticket\-benefits|lindy\ ticket\-benefits\ program|lindy\-ticket\ benefits\ program|lindy\-ticket\ benefit\ program|lindy\-ticket\ benefit\ plan|lindy\-ticket\ benefits\ plan|lindy\ ticket\ benefit\ programs|lindy\ ticket\ benefits\ programs|lindy\ ticket\ benefits\-program|lindy–ticket\ benefit\ program|lindy—ticket\ benefit\ program|a\ lindy\ ticket\ benefit\ program|the\ lindy\ ticket\ benefit\ program|a\ lindy\ ticket\ benefits\ program|lindy–ticket–benefit|lindy–ticket–benefits|lindy—ticket—benefit|lindy\ ticket\ benefit\ for\ team|lindy\ ticket\ benefits\ for\ team|lindy\ ticket\ benefit\ for\ the\ team|lindy\ ticket\ benefits\ for\ the\ team|including\ lindy\ ticket\ benefit|including\ lindy\ ticket\ benefits|includes\ a\ lindy\ ticket\ benefit|includes\ the\ lindy\ ticket\ benefit|including\ a\ lindy\ ticket\ benefit|including\ the\ lindy\ ticket\ benefit|your\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ packages|lindy\ ticket\ benefit\ plans|lindy\ ticket\ benefits\ packages|lindy\ ticket\ benefits\ plans|lindy\ ticket\ benefit\ for\ everyone|lindy\ ticket\ benefits\ for\ everyone|lindy\ ticket\ benefit\ for\ members|lindy\ ticket\ benefit\ for\ workers|lindy—ticket—benefits|lindy\ ticket\ benefit\ for\ team\ members|lindy\ ticket\ benefits\ for\ team\ members|lindy\ ticket\ benefit\ for\ colleagues|lindy\ ticket\ benefits\ for\ colleagues|lindy\ ticket\ benefit\ for\ teammates|lindy\ ticket\ benefits\ for\ teammates|lindy\ ticket\ benefits\ for\ workers|lindy\ ticket\ benefit\ for\ all\ workers|lindy\ ticket\ benefit\ for\ personnel|lindy\ ticket\ benefits\ for\ personnel|lindy\ ticket\ benefits\ for\ all\ workers|lindy\ ticket\ benefit\ for\ all\ colleagues|lindy\ ticket\ benefits\ for\ all\ colleagues|lindy\ ticket\ benefit\ for\ all\ teammates|lindy\ ticket\ benefits\ for\ all\ teammates|lindy\ ticket\ benefit\ for\ all\ personnel|lindy\ ticket\ benefits\ for\ all\ personnel|lindy\ ticket\ benefits\ for\ all\ members|lindy\ ticket\ benefit\ for\ all\ members|lindy\ ticket\ benefit\ program\ for\ employees|lindy\ ticket\ benefits\ program\ for\ employees|lindy\ ticket\ benefit\ plan\ for\ staff|lindy\ ticket\ benefits\ plan\ for\ staff|lindy\ ticket\ benefit\ program\ for\ staff|lindy\ ticket\ benefit\ plan\ for\ employees|lindy\ ticket\ benefits\ program\ for\ staff|lindy\ ticket\ benefits\ plan\ for\ employees|lindy\ ticket\ benefit\ for\ our\ staff|lindy\ ticket\ benefits\ for\ our\ staff|lindy\ ticket\ benefit\ for\ our\ team|lindy\ ticket\ benefits\ for\ our\ team|lindy\ ticket\ benefit\ for\ our\ employees|employee\ lindy\ ticket\ benefit\ program|employee\ lindy\ ticket\ benefit\ plan|employees\ lindy\ ticket\ benefit\ program|staff\ lindy\ ticket\ benefit\ program|monthly\ lindy\ ticket\ benefit|monthly\ lindy\ ticket\ benefits|monthly\ lindy\ ticket\ benefit\ program|monthly\ lindy\ ticket\ benefits\ program|monthly\ lindy\ ticket\ benefit\ plan|monthly\ lindy\ ticket\ benefits\ plan|free\ lindy\ ticket\ benefit\ plan|free\ lindy\ ticket\ benefits\ plan|lindy\ ticket\ benefit\ plan\ provided|lindy\ ticket\ benefits\ plan\ provided|lindy\ ticket\ benefit\ package\ provided|our\ lindy\ ticket\ benefits|lindy\-ticket\ benefit\ for\ staff|lindy\-ticket\ benefits\ for\ staff|lindy\-ticket\ benefit\ for\ employees|lindy\-ticket\ benefit\ for\ team|lindy\-ticket\ benefit\ for\ all\ employees|lindy\-ticket\ benefit\ for\ all\ staff|lindy\ ticket\ benefit\ for\ contractors|lindy\ ticket\ benefits\ for\ contractors|lindy\ ticket\ benefit\ scheme|lindy\ ticket\ benefits\ scheme|a\ lindy\-ticket\-benefit|a\ lindy\-ticket\ benefit|a\ lindy\ ticket\-benefit|the\ lindy\-ticket\-benefit|the\ lindy\-ticket\ benefits|the\ lindy\ ticket\-benefits|the\ lindy\-ticket\-benefits|lindy\-ticket\ benefits\ programs|lindy\-ticket\-benefits\ programs|lindy\ ticket\-benefits\ programs|annual\ lindy\ ticket\ benefit|annual\ lindy\ ticket\ benefits|annual\ lindy\ ticket\ benefit\ program|annual\ lindy\ ticket\ benefit\ plan|lindy\ ticket\ benefit\ for\ interns|lindy\ ticket\ benefits\ for\ interns|lindy\ ticket\ benefit\ program\ for\ interns|generous\ lindy\ ticket\ benefit|generous\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ for\ you|lindy\ ticket\ benefits\ for\ you|with\ a\ lindy\ ticket\ benefit|with\ a\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ program\ for\ team|lindy\ ticket\ benefits\ program\ for\ team|lindy\ ticket\ benefit\ plan\ for\ team|lindy\ ticket\ benefits\ plan\ for\ team|lindy\ ticket\ benefit\ program\ for\ the\ team|lindy\ ticket\ benefit\ plan\ for\ the\ team|lindy\ ticket\ benefit\ program\ for\ our\ team|lindy\ ticket\ benefit\ plan\ for\ our\ team|lindy\ ticket\ benefit\ package\ for\ team|lindy\ ticket\ benefits\ package\ for\ team|lindy\ ticket\ benefit\ programs\ for\ team|lindy\ ticket\ benefit\ plans\ for\ team|lindy\ ticket\ benefit\ for\ new\ hires|lindy\ ticket\ benefits\ for\ new\ hires|lindy\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ lindy\ ticket\ benefit|quarterly\ lindy\ ticket\ benefits|quarterly\ lindy\ ticket\ benefit\ program|quarterly\ lindy\ ticket\ benefit\ plan|lindy\ tickets\ benefit|lindy\ tickets\ benefits|lindy\ ticket\ benefit\ monthly|lindy\ ticket\ benefits\ monthly|wellness\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\.\.\.|lindy\ ticket\ benefit\ program\ for\ all\ employees|lindy\ ticket\ benefit\ plan\ for\ all\ staff|lindy\ ticket\ benefit\ package\ for\ employees|lindy\ ticket\ benefit\ program\ for\ contractors|lindy\ ticket\ benefit\ scheme\ for\ employees|lindy\ ticket\ benefit\ for\ all\ team\ members|lindy\ ticket\ benefit\ available\ for\ employees|lindy\ ticket\ benefit\ included\ for\ staff|lindy\ ticket\ benefit\ stipend|lindy\ ticket\ benefit\ of\ \$100|lindy\ ticket\ benefits\ program\ for\ all\ employees|lindy\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindy\ ticket\ benefit|free\ monthly\ lindy\ ticket\ benefits|monthly\ free\ lindy\ ticket\ benefit|free\ weekly\ lindy\ ticket\ benefit|free\ annual\ lindy\ ticket\ benefit|free\ quarterly\ lindy\ ticket\ benefit|weekly\ lindy\ ticket\ benefit|weekly\ lindy\ ticket\ benefits|daily\ lindy\ ticket\ benefit|daily\ lindy\ ticket\ benefits|generous\ lindy\ ticket\ benefit\ program|generous\ lindy\ ticket\ benefits\ program|generous\ lindy\ ticket\ benefit\ plan|generous\ lindy\ ticket\ benefit\ package|monthly\ lindy\ ticket\ benefit\ package|monthly\ lindy\ ticket\ benefits\ package|annual\ lindy\ ticket\ benefit\ package|quarterly\ lindy\ ticket\ benefit\ package|weekly\ lindy\ ticket\ benefit\ package|monthly\ lindy\ ticket\ stipend\ benefit|lindy\ ticket\ benefit\ entitlement|lindy\ ticket\ benefits\ entitlement|lindy\ ticket\ benefit\ offer|lindy\ ticket\ benefits\ offer|lindy\ ticket\ benefit\ perk|lindy\ ticket\ benefits\ perk|lindy\ ticket\ benefit\ available\ for\ staff|lindy\ ticket\ benefit\ \(included\)|lindy\ ticket\ benefits\ \(included\)|free\ lindy\ ticket\ benefit\ for\ staff|free\ lindy\ ticket\ benefits\ for\ staff|free\ lindy\ ticket\ benefit\ for\ employees|free\ lindy\ ticket\ benefits\ for\ employees|free\ lindy\ ticket\ benefit\ for\ team|free\ lindy\ ticket\ benefit\ for\ all\ staff|free\ lindy\ ticket\ benefit\ for\ our\ staff|free\ lindy\ ticket\ benefit\ for\ our\ team|our\ lindy\ ticket\ benefit\ program|our\ lindy\ ticket\ benefits\ program|our\ lindy\ ticket\ benefit\ plan|our\ lindy\ ticket\ benefits\ plan|our\ lindy\ ticket\ benefit\ package|our\ lindy\ ticket\ benefits\ package|your\ lindy\ ticket\ benefit\ program|your\ lindy\ ticket\ benefit\ plan|lindy\ ticket\ benefit\ for\ remote\ staff|lindy\ ticket\ benefits\ for\ remote\ staff|lindy\ ticket\ benefit\ for\ remote\ employees|lindy\ ticket\ benefits\ for\ remote\ employees|lindy\ ticket\ benefit\ for\ remote\ team|lindy\ ticket\ benefit\ for\ remote\ workers|lindy\ ticket\ benefit\ for\ remote\ team\ members|remote\ lindy\ ticket\ benefit|remote\ lindy\ ticket\ benefits|remote\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ for\ hybrid\ staff|lindy\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ for\ on\-site\ staff|staff\ lindy\ ticket\ benefit|staff\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ schemes|lindy\ ticket\ benefits\ schemes|lindy\ ticket\ benefit\ of\ \$50|lindy\ ticket\ benefits\ of\ \$50|lindy\ ticket\ benefit\ of\ \$25|lindy\ ticket\ benefit\ of\ \$200|monthly\ free\ lindy\ ticket\ benefits|free\ monthly\ lindy\ ticket\ benefit\ program|with\ lindy\ ticket\ benefits|with\ the\ lindy\ ticket\ benefit|with\ the\ lindy\ ticket\ benefits|our\ lindy\ ticket\ benefit\ for\ staff|our\ lindy\ ticket\ benefits\ for\ staff|our\ lindy\ ticket\ benefit\ for\ employees|our\ lindy\ ticket\ benefit\ for\ team|your\ lindy\ ticket\ benefit\ for\ staff|lindy\ ticket\ benefits\ provided|lindy\ ticket\ benefit\ provided\ for\ staff|weekly\ lindy\ ticket\ benefit\ program|weekly\ lindy\ ticket\ benefits\ program|weekly\ lindy\ ticket\ benefit\ plan|daily\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ for\ part\-timers|lindy\ ticket\ benefits\ for\ part\-timers|lindy\ ticket\ benefit\ for\ part\-time\ staff|lindy\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ lindy\ ticket\ benefit|complimentary\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ for\ vendors|lindy\ ticket\ benefits\ for\ vendors|lindy\ ticket\ benefit\ onsite|lindy\ ticket\ benefits\ onsite|lindy\ ticket\ benefit\ on\-site|lindy\ ticket\ benefit\ for\ seasonal\ staff|lindy\ ticket\ benefits\ for\ seasonal\ staff|lindy\ ticket\ benefit\ for\ temporary\ staff|lindy\ ticket\ benefits\ for\ temporary\ staff|lindy\ ticket\ benefit\ for\ contract\ staff|lindy\ ticket\ benefits\ for\ contract\ staff|lindy\ ticket\ benefits\ for\ on\-site\ staff|lindy\ ticket\ benefits\ for\ on\-site\ employees|lindy\ ticket\ benefits\ for\ hybrid\ staff|lindy\ ticket\ benefits\ for\ hybrid\ employees|lindy\ ticket\ benefit\ for\ hybrid\ team|lindy\ ticket\ benefits\ for\ hybrid\ team|lindy\ ticket\ benefits\ for\ remote\ workers|lindy\ ticket\ benefit\ for\ on\-site\ team|lindy\ ticket\ benefits\ for\ on\-site\ team|lindy\ ticket\ benefit\ for\ on\-site\ workers|lindy\ ticket\ benefits\ for\ on\-site\ workers|lindy\ ticket\ benefit\ included\ for\ everyone|lindy\ ticket\ benefits\ included\ for\ everyone|lindy\ ticket\ benefit\ \(free\)|lindy\ ticket\ benefits\ \(free\)|lindy\ ticket\ benefit\ for\ seasonal\ employees|lindy\ ticket\ benefit\ for\ temporary\ employees|seasonal\ lindy\ ticket\ benefit|temporary\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ for\ seasonal\ workers|lindy\ ticket\ benefits\ for\ seasonal\ workers|lindy\ ticket\ benefit\ for\ contract\ workers|lindy\ ticket\ benefits\ for\ contract\ workers|lindy\ ticket\ benefit\ for\ hybrid\ workers|lindy\ ticket\ benefits\ for\ hybrid\ workers|lindy\ ticket\ benefit\ options|lindy\ ticket\ benefits\ options|lindy\ ticket\ benefit\ option|lindy\ ticket\ benefit\ for\ volunteers|lindy\ ticket\ benefits\ for\ volunteers|lindy\ ticket\ benefits\?|lindy\ ticket\ benefits:|lindy\ ticket\ benefits\.|lindy\ ticket\ benefits!|lindy\ ticket\ benefits\)|lindy\ ticket\ benefit\ included\ for\ all|employees\ lindy\ ticket\ benefit|employees\ lindy\ ticket\ benefits|a\ lindy\ ticket\ benefit\ for\ employees|a\ lindy\ ticket\ benefit\ for\ staff|the\ lindy\ ticket\ benefit\ for\ employees|the\ lindy\ ticket\ benefit\ for\ staff|lindy\ ticket\ benefit\ for\ the\ whole\ team|lindy\ ticket\ benefits\ for\ the\ whole\ team|lindy\ ticket\ benefit\ for\ everybody|lindy\ ticket\ benefits\ for\ everybody|paid\ lindy\ ticket\ benefit|paid\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ reimbursement|lindy\ ticket\ benefits\ reimbursement|lindy\ ticket\ benefit\ for\ new\ staff|lindy\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ lindy\ ticket\ benefit|includes\ generous\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ for\ new\ employees|lindy\ ticket\ benefits\ for\ new\ employees|lindy\ ticket\ benefit\ for\ all|lindy\ ticket\ benefits\ for\ all|lindy\ ticket\ benefit\ for\ the\ staff|lindy\ ticket\ benefits\ for\ the\ staff|lindy\ ticket\ benefit\ for\ the\ employees|lindy\ ticket\ benefits\ for\ the\ employees|lindy\ ticket\ benefit\ for\ people|lindy\ ticket\ benefits\ for\ people|lindy\ ticket\ benefit\ for\ the\ office|lindy\ ticket\ benefits\ for\ the\ office|offers\ lindy\ ticket\ benefit|offers\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ at\ no\ cost|lindy\ ticket\ benefits\ at\ no\ cost|lindy\ ticket\ benefit\ annually|lindy\ ticket\ benefits\ annually|lindy\ ticket\ benefit\ yearly|lindy\ ticket\ benefits\ yearly|lindy\ ticket\ benefit\ for\ staff\ members|lindy\ ticket\ benefits\ for\ staff\ members|lindy\ ticket\ benefit\ of\ \$75|lindy\ ticket\ benefit\ of\ \$150|lindy\ ticket\ benefit\ of\ \$1000|yearly\ lindy\ ticket\ benefit|yearly\ lindy\ ticket\ benefits|we\ offer\ a\ lindy\ ticket\ benefit|we\ offer\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ applies|lindy\ ticket\ benefits\ apply|lindy\ ticket\ benefit\ eligibility|lindy\ ticket\ benefits\ eligibility|lindy\ ticket\ benefit\ for\ freelancers|lindy\ ticket\ benefits\ for\ freelancers|lindy\ ticket\ benefit\ for\ gig\ workers|lindy\ ticket\ benefit\ for\ shift\ workers|lindy\ ticket\ benefit\ for\ night\ staff|lindy\ ticket\ benefit\ for\ weekend\ staff|lindy\ ticket\ benefit\ for\ hourly\ staff|lindy\ ticket\ benefit\ for\ managers|lindy\ ticket\ benefit\ for\ directors|lindy\ ticket\ benefit\ for\ drivers|lindy\ ticket\ benefit\ for\ nurses|lindy\ ticket\ benefit\ for\ trainees|lindy\ ticket\ benefit\ for\ part\-time\ workers|lindy\ ticket\ benefits\ for\ part\-time\ workers|lindy\ ticket\ benefit\ for\ full\-time\ workers|lindy\ ticket\ benefits\ for\ full\-time\ workers|lindy\ ticket\ benefit\ for\ our\ contractors|lindy\ ticket\ benefits\ for\ our\ contractors|lindy\ ticket\ benefit\ of\ \$250|lindy\ ticket\ benefit\ of\ \$300|lindy\ ticket\ benefit\ worth\ \$100|lindy\ ticket\ benefit\ worth\ \$500|lindy\ ticket\ benefit\ up\ to\ \$100|lindy\ ticket\ benefits\ up\ to\ \$100|lindy\ ticket\ benefit\ \(monthly\)|lindy\ ticket\ benefits\ \(monthly\)|lindy\ ticket\ benefit\ \(remote\)|lindy\ ticket\ benefit\ \(for\ employees\)|lindy\ ticket\ benefit\ subsidy|lindy\ ticket\ benefit\ discount|lindy\ ticket\ benefit\ voucher|subsidized\ lindy\ ticket\ benefit|subsidized\ lindy\ ticket\ benefits|company\ lindy\ ticket\ benefit|company\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ –\ program|lindy\ ticket\ benefit\ –\ included|lindy\ ticket\ benefit!!|lindy\ ticket\ benefits!!|lindy\ ticket\ benefit!\?|lindy\ ticket\ benefit\ for\ students|lindy\ ticket\ benefits\ for\ students|lindy\ ticket\ benefit\ for\ learners|lindy\ ticket\ benefits\ for\ learners|lindy\ ticket\ benefit\ for\ pupils|lindy\ ticket\ benefit\ for\ teachers|lindy\ ticket\ benefit\ for\ parents|lindy\ ticket\ benefit\ for\ graduates|lindy\ ticket\ benefit\ for\ alumni|lindy\ ticket\ benefit\ for\ a\ student|student\ lindy\ ticket\ benefit|student\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ credit|lindy\ ticket\ benefits\ credit|lindy\ ticket\ benefit\ credits|lindy\ ticket\ benefit\ worth\ \$250|lindy\ ticket\ benefits\ worth\ \$250|lindy\ ticket\ benefit\ worth\ \$50|lindy\ ticket\ benefit\ worth\ \$200|lindy\ ticket\ benefit\ worth\ \$75|lindy\ ticket\ benefit\ worth\ \$150|lindy\ ticket\ benefit\ of\ \$500|lindy\ ticket\ benefits\ of\ \$500|lindy\ ticket\ benefit\ up\ to\ \$250|lindy\ ticket\ benefits\ up\ to\ \$250|lindy\ ticket\ benefit\ allowance|lindy\ ticket\ benefits\ allowance|lindy\ ticket\ benefit\ cashback|lindy\ ticket\ benefit\ rebate|lindy\ ticket\ benefit\ refund|lindy\ ticket\ benefit\-programs|lindy\ ticket\ benefits\-programs|lindy\ ticket\ benefit\-plans|lindy\ ticket\ benefit\-packages|lindy\ ticket\ benefit–program|lindy\ ticket\ benefit–programs|lindy\ ticket\ benefit–plan|lindy\ ticket\ benefit–plans|lindy\ ticket\ benefit–package|lindy\ ticket\ benefit–packages|lindy\ ticket\ benefits–program|lindy\ ticket\ benefits–programs|lindy\ ticket\ benefit—program|lindy\ ticket\ benefit—programs|lindy\ ticket\ benefit—plan|lindy\ ticket\ benefit—package|lindy\ ticket\ benefit\ \(staff\)|lindy\ ticket\ benefits\ \(staff\)|lindy\ ticket\ benefit\ \(employees\)|lindy\ ticket\ benefit\ \(team\)|lindy\ ticket\ benefit\ \(all\ staff\)|lindy\ ticket\ benefit\ \(everyone\)|lindy\ ticket\ benefit\ \(for\ staff\)|no\ lindy\ ticket\ benefit|no\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ policy|lindy\ ticket\ benefits\ policy|lindy\ ticket\ benefit\ policies|lindy\ ticket\ benefits–plan|lindy\ ticket\ benefits–plans|lindy\ ticket\ benefits–package|lindy\ ticket\ benefits–packages|lindy\ ticket\ benefits—program|lindy\ ticket\ benefits—programs|lindy\ ticket\ benefits—plan|lindy\ ticket\ benefits—plans|lindy\ ticket\ benefits—package|lindy\ ticket\ benefits—packages|lindy\ ticket\ benefit—plans|lindy\ ticket\ benefit—packages|lindy\ ticket\ benefit\-perk|lindy\ ticket\ benefit\-perks|lindy\ ticket\ benefits\-perk|lindy\ ticket\ benefit\-scheme|lindy\ ticket\ benefit\-schemes|lindy\ ticket\ benefit\-option|lindy\ ticket\ benefit\-options|lindy\ ticket\ benefit\-policy|lindy\ ticket\ benefit\-policies|lindy\ ticket\ benefit\-entitlement|lindy\ ticket\ benefit\-reimbursement|lindy\ ticket\ benefit\-stipend|lindy\ ticket\ benefit\-allowance|a\ lindy\ ticket\ benefit\ plan|a\ lindy\ ticket\ benefit\ plans|a\ lindy\ ticket\ benefit\ package|a\ lindy\ ticket\ benefit\ packages|a\ lindy\ ticket\ benefits\ plan|a\ lindy\ ticket\ benefits\ package|a\ lindy\ ticket\ benefit\ perk|a\ lindy\ ticket\ benefit\ scheme|a\ lindy\ ticket\ benefit\ policy|the\ lindy\ ticket\ benefit\ plan|the\ lindy\ ticket\ benefit\ package|the\ lindy\ ticket\ benefits\ plan|the\ lindy\ ticket\ benefits\ package|the\ lindy\ ticket\ benefit\ perk|the\ lindy\ ticket\ benefit\ scheme|lindy\ ticket\ benefit\ today|lindy\ ticket\ benefits\ today|lindy\ ticket\ benefit\ now|lindy\ ticket\ benefits\ now|lindy\ ticket\ benefit\ plan\ today|lindy\ ticket\ benefit\ program\ today|lindy\ ticket\ benefit\ of\ \$400|lindy\ ticket\ benefits\ of\ \$400|lindy\ ticket\ benefit\ worth\ \$400|lindy\ ticket\ benefits\ worth\ \$400|lindy\ ticket\ benefit\ up\ to\ \$400|lindy\ ticket\ benefits\ up\ to\ \$400|lindy\ ticket\ benefit\ of\ \$600|lindy\ ticket\ benefits\ of\ \$600|lindy\ ticket\ benefit\ worth\ \$600|lindy\ ticket\ benefits\ worth\ \$600|lindy\ ticket\ benefit\ up\ to\ \$600|lindy\ ticket\ benefits\ up\ to\ \$600|lindy\ ticket\ benefit\ of\ \$800|lindy\ ticket\ benefits\ of\ \$800|lindy\ ticket\ benefit\ worth\ \$800|lindy\ ticket\ benefits\ worth\ \$800|lindy\ ticket\ benefit\ up\ to\ \$800|lindy\ ticket\ benefits\ up\ to\ \$800|lindy\ ticket\ benefit\ for\ dads|lindy\ ticket\ benefits\ for\ dads|lindy\ ticket\ benefit\ for\ fathers|lindy\ ticket\ benefits\ for\ fathers|lindy\ ticket\ benefits\ for\ parents|lindy\ ticket\ benefit\ for\ crew|lindy\ ticket\ benefits\ for\ crew|lindy\ ticket\ benefit\ for\ aides|lindy\ ticket\ benefits\ for\ aides|lindy\ ticket\ benefit\ for\ temps|lindy\ ticket\ benefits\ for\ temps|lindy\ ticket\ benefit\ for\ helpers|lindy\ ticket\ benefits\ for\ helpers|lindy\ ticket\ benefit\ for\ apprentices|lindy\ ticket\ benefits\ for\ apprentices|lindy\ ticket\ benefit\ for\ applicants|lindy\ ticket\ benefits\ for\ applicants|lindy\ ticket\ benefit\ for\ candidates|lindy\ ticket\ benefits\ for\ candidates|lindy\ ticket\ benefit\ for\ executives|lindy\ ticket\ benefits\ for\ executives|lindy\ ticket\ benefit\ bonus|lindy\ ticket\ benefits\ bonus|lindy\ ticket\ benefit\ grant|lindy\ ticket\ benefits\ grant|lindy\ ticket\ benefit\ points|lindy\ ticket\ benefits\ points|lindy\ ticket\ benefit\ reward|lindy\ ticket\ benefits\ reward|lindy\ ticket\ benefit\ coverage|lindy\ ticket\ benefits\ coverage|lindy\ ticket\ benefit\ fund|lindy\ ticket\ benefits\ fund|lindy\ ticket\ benefit\ support|lindy\ ticket\ benefits\ support|additional\ lindy\ ticket\ benefit|additional\ lindy\ ticket\ benefits|extra\ lindy\ ticket\ benefit|extra\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ \$400|lindy\ ticket\ benefits\ \$400|lindy\ ticket\ benefit\ \$600|lindy\ ticket\ benefits\ \$600|lindy\ ticket\ benefit\ \$800|lindy\ ticket\ benefits\ \$800|lindy\ ticket\ benefit\ \$900|lindy\ ticket\ benefits\ \$900|lindy\ ticket\ benefit\ of\ \$900|lindy\ ticket\ benefits\ of\ \$900|lindy\ ticket\ benefit\ worth\ \$900|lindy\ ticket\ benefits\ worth\ \$900|lindy\ ticket\ benefit\ up\ to\ \$900|lindy\ ticket\ benefits\ up\ to\ \$900|lindy\ ticket\ benefit\ for\ moms|lindy\ ticket\ benefits\ for\ moms|lindy\ ticket\ benefit\ for\ mothers|lindy\ ticket\ benefits\ for\ mothers|lindy\ ticket\ benefit\ for\ kids|lindy\ ticket\ benefits\ for\ kids|lindy\ ticket\ benefit\ for\ children|lindy\ ticket\ benefits\ for\ children|lindy\ ticket\ benefit\ for\ seniors|lindy\ ticket\ benefits\ for\ seniors|lindy\ ticket\ benefit\ for\ retirees|lindy\ ticket\ benefits\ for\ retirees|lindy\ ticket\ benefit\ for\ veterans|lindy\ ticket\ benefits\ for\ veterans|lindy\ ticket\ benefit\ for\ spouses|lindy\ ticket\ benefits\ for\ spouses|lindy\ ticket\ benefit\ for\ partners|lindy\ ticket\ benefits\ for\ partners|lindy\ ticket\ benefit\ for\ families|lindy\ ticket\ benefits\ for\ families|lindy\ ticket\ benefit\ for\ dependents|lindy\ ticket\ benefits\ for\ dependents|lindy\ ticket\ benefit\ card|lindy\ ticket\ benefits\ card|lindy\ ticket\ benefit\ pass|lindy\ ticket\ benefits\ pass|lindy\ ticket\ benefit\ access|lindy\ ticket\ benefits\ access|lindy\ ticket\ benefit\ entry|lindy\ ticket\ benefits\ entry|lindy\ ticket\ benefit\ \$1000|lindy\ ticket\ benefits\ \$1000|lindy\ ticket\ benefit\ worth\ \$1000|lindy\ ticket\ benefits\ worth\ \$1000|lindy\ ticket\ benefit\ up\ to\ \$1000|lindy\ ticket\ benefits\ up\ to\ \$1000|lindy\ ticket\ benefit\ \$125|lindy\ ticket\ benefits\ \$125|lindy\ ticket\ benefit\ \$175|lindy\ ticket\ benefits\ \$175|lindy\ ticket\ benefit\ for\ grandparents|lindy\ ticket\ benefits\ for\ grandparents|lindy\ ticket\ benefit\ for\ toddlers|lindy\ ticket\ benefits\ for\ toddlers|lindy\ ticket\ benefit\ for\ infants|lindy\ ticket\ benefits\ for\ infants|lindy\ ticket\ benefit\ for\ babies|lindy\ ticket\ benefits\ for\ babies|lindy\ ticket\ benefit\ for\ teens|lindy\ ticket\ benefits\ for\ teens|lindy\ ticket\ benefit\ for\ teenagers|lindy\ ticket\ benefits\ for\ teenagers|lindy\ ticket\ benefit\ for\ adults|lindy\ ticket\ benefits\ for\ adults|lindy\ ticket\ benefit\ for\ women|lindy\ ticket\ benefits\ for\ women|lindy\ ticket\ benefit\ for\ men|lindy\ ticket\ benefits\ for\ men|lindy\ ticket\ benefit\ for\ girls|lindy\ ticket\ benefits\ for\ girls|lindy\ ticket\ benefit\ for\ boys|lindy\ ticket\ benefits\ for\ boys|lindy\ ticket\ benefit\ ticket|lindy\ ticket\ benefits\ ticket|lindy\ ticket\ benefits\ voucher|lindy\ ticket\ benefit\ membership|lindy\ ticket\ benefits\ membership|lindy\ ticket\ benefit\ subscription|lindy\ ticket\ benefits\ subscription|lindy\ ticket\ benefit\ \$1500|lindy\ ticket\ benefits\ \$1500|lindy\ ticket\ benefit\ worth\ \$1500|lindy\ ticket\ benefits\ worth\ \$1500|lindy\ ticket\ benefit\ up\ to\ \$1500|lindy\ ticket\ benefits\ up\ to\ \$1500|lindy\ ticket\ benefit\ \$225|lindy\ ticket\ benefits\ \$225|lindy\ ticket\ benefit\ \$275|lindy\ ticket\ benefits\ \$275|lindy\ ticket\ benefit\ is\ included|lindy\ ticket\ benefits\ are\ included|lindy\ ticket\ benefit\ is\ provided|lindy\ ticket\ benefits\ are\ provided|lindy\ ticket\ benefit\ \-\ included|lindy\ ticket\ benefits\ \-\ included|lindy\ ticket\ benefit\ \-\ provided|lindy\ ticket\ benefits\ \-\ provided|a\ monthly\ lindy\ ticket\ benefit|a\ monthly\ lindy\ ticket\ benefits|the\ monthly\ lindy\ ticket\ benefit|lindy\ ticket\ benefit\ per\ month|lindy\ ticket\ benefits\ per\ month|lindy\ ticket\ benefit\ per\ year|lindy\ ticket\ benefits\ per\ year|lindy\ ticket\ benefit\ \(worth\ \$100\)|lindy\ ticket\ benefits\ \(worth\ \$100\)|lindy\ ticket\ benefit\ \&\ more|lindy\ ticket\ benefits\ \&\ more|lindy\ ticket\ benefit\ from\ day\ one|lindy\ ticket\ benefits\ from\ day\ one|lindy\ ticket\ benefit\ for\ every\ employee|lindy\ ticket\ benefits\ for\ every\ employee|lindy\ ticket\ benefit\ for\ each\ employee|lindy\ ticket\ benefits\ for\ each\ employee|lindy\ ticket\ benefit\ for\ every\ worker|lindy\ ticket\ benefits\ for\ every\ worker|lindy\ ticket\ benefit\ for\ each\ worker|lindy\ ticket\ benefits\ for\ each\ worker|lindy\ ticket\ benefit\ for\ employee|lindy\ ticket\ benefits\ for\ employee|lindy\ ticket\ benefit\ for\ worker|lindy\ ticket\ benefits\ for\ worker|lindy\ ticket\ benefit\ for\ all\ the\ staff|lindy\ ticket\ benefits\ for\ all\ the\ staff|lindy\ ticket\ benefit\ for\ all\ the\ employees|lindy\ ticket\ benefits\ for\ all\ the\ employees|lindy\ ticket\ benefit\ perks|lindy\ ticket\ benefits\ perks|lindy\ ticket\ benefit\ weekly|lindy\ ticket\ benefits\ weekly|lindy\ ticket\ benefit\ \$700|lindy\ ticket\ benefits\ \$700|lindy\ ticket\ benefit\ \$500|lindy\ ticket\ benefits\ \$500|lindy\ ticket\ benefit\ worth\ \$950|lindy\ ticket\ benefits\ worth\ \$950|lindy\ ticket\ benefit\ worth\ \$700|lindy\ ticket\ benefits\ worth\ \$700|lindy\ ticket\ benefit\ up\ to\ \$700|lindy\ ticket\ benefits\ up\ to\ \$700|lindy\ ticket\ benefit\ for\ sons|lindy\ ticket\ benefits\ for\ sons|lindy\ ticket\ benefit\ for\ daughters|lindy\ ticket\ benefits\ for\ daughters|lindy\ ticket\ benefit\ for\ siblings|lindy\ ticket\ benefits\ for\ siblings|lindy\ ticket\ benefit\ for\ brothers|lindy\ ticket\ benefits\ for\ brothers|lindy\ ticket\ benefit\ for\ sisters|lindy\ ticket\ benefits\ for\ sisters|lindy\ ticket\ benefit\ for\ husbands|lindy\ ticket\ benefits\ for\ husbands|lindy\ ticket\ benefit\ for\ wives|lindy\ ticket\ benefits\ for\ wives|lindy\ ticket\ benefit\ for\ grandchildren|lindy\ ticket\ benefits\ for\ grandchildren|lindy\ ticket\ benefit\ for\ nieces|lindy\ ticket\ benefits\ for\ nieces|lindy\ ticket\ benefit\ for\ nephews|lindy\ ticket\ benefits\ for\ nephews|lindy\ ticket\ benefit\ for\ uncles|lindy\ ticket\ benefits\ for\ uncles|lindy\ ticket\ benefit\ for\ aunts|lindy\ ticket\ benefits\ for\ aunts|lindy\ ticket\ benefit\ for\ cousins|lindy\ ticket\ benefits\ for\ cousins|lindy\ ticket\ benefit\ wallet|lindy\ ticket\ benefits\ wallet|lindy\ ticket\ benefit\ gift|lindy\ ticket\ benefits\ gift|lindy\ ticket\ benefit\ coupon|lindy\ ticket\ benefits\ coupon|lindy\ ticket\ benefit\ deal|lindy\ ticket\ benefits\ deal|lindy\ ticket\ benefit\ credit\ card|lindy\ ticket\ benefits\ credit\ card|lindy\ ticket\ benefit\ gift\ card|lindy\ ticket\ benefits\ gift\ card|lindy\ ticket\ benefit\ \$2000|lindy\ ticket\ benefits\ \$2000|lindy\ ticket\ benefit\ worth\ \$2000|lindy\ ticket\ benefits\ worth\ \$2000|lindy\ ticket\ benefit\ up\ to\ \$2000|lindy\ ticket\ benefits\ up\ to\ \$2000|lindy\ ticket\ benefit\ \$325|lindy\ ticket\ benefits\ \$325|lindy\ ticket\ benefit\ \$375|lindy\ ticket\ benefits\ \$375|lindy\ ticket\ benefit…|lindy\ ticket\ benefits…|lindy\ ticket\ benefit\ …|lindy\ ticket\ benefits\ …|lindy\ ticket\ benefit\-|lindy\ ticket\ benefits\-|lindy\ ticket\ benefit\ \-|lindy\ ticket\ benefits\ \-|lindy\ ticket\ benefit–|lindy\ ticket\ benefits–|lindy\ ticket\ benefit—|lindy\ ticket\ benefits—|lindy\ ticket\ benefit\ wallet\ for\ employees|lindy\ ticket\ benefits\ wallet\ for\ employees|lindy\ ticket\ benefit\ wallet\ for\ staff|lindy\ ticket\ benefits\ wallet\ for\ staff|lindy\ ticket\ benefit\ for\ in\-laws|lindy\ ticket\ benefits\ for\ in\-laws|lindy\ ticket\ benefit\ for\ stepchildren|lindy\ ticket\ benefits\ for\ stepchildren|lindy\ ticket\ benefit\ for\ stepkids|lindy\ ticket\ benefits\ for\ stepkids|lindy\ ticket\ benefit\ for\ foster\ children|lindy\ ticket\ benefits\ for\ foster\ children|lindy\ ticket\ benefit\ for\ adopted\ children|lindy\ ticket\ benefits\ for\ adopted\ children|lindy\ ticket\ benefit\ for\ godchildren|lindy\ ticket\ benefits\ for\ godchildren|lindy\ ticket\ benefit\ for\ grandsons|lindy\ ticket\ benefits\ for\ grandsons|lindy\ ticket\ benefit\ for\ granddaughters|lindy\ ticket\ benefits\ for\ granddaughters|lindy\ ticket\ benefit\ for\ great\-grandchildren|lindy\ ticket\ benefits\ for\ great\-grandchildren|lindy\ ticket\ benefit\ for\ parents\-in\-law|lindy\ ticket\ benefits\ for\ parents\-in\-law|lindy\ ticket\ benefit\ for\ mothers\-in\-law|lindy\ ticket\ benefits\ for\ mothers\-in\-law|lindy\ ticket\ benefit\ for\ fathers\-in\-law|lindy\ ticket\ benefits\ for\ fathers\-in\-law|lindy\ ticket\ benefit\ for\ sisters\-in\-law|lindy\ ticket\ benefits\ for\ sisters\-in\-law|lindy\ ticket\ benefit\ for\ brothers\-in\-law|lindy\ ticket\ benefits\ for\ brothers\-in\-law|lindy\ ticket\ benefit\ check|lindy\ ticket\ benefits\ check|lindy\ ticket\ benefit\ payout|lindy\ ticket\ benefits\ payout|lindy\ ticket\ benefit\ app|lindy\ ticket\ benefits\ app|lindy\ ticket\ benefit\ portal|lindy\ ticket\ benefits\ portal|lindy\ ticket\ benefit\ account|lindy\ ticket\ benefits\ account|lindy\ ticket\ benefit\ balance|lindy\ ticket\ benefits\ balance|lindy\ ticket\ benefit\ \$2500|lindy\ ticket\ benefits\ \$2500|lindy\ ticket\ benefit\ worth\ \$2500|lindy\ ticket\ benefits\ worth\ \$2500|lindy\ ticket\ benefit\ up\ to\ \$2500|lindy\ ticket\ benefits\ up\ to\ \$2500|lindy\ ticket\ benefit\ \$100|lindy\ ticket\ benefits\ \$100|lindy\ ticket\ benefit\ \$425|lindy\ ticket\ benefits\ \$425|lindy\ ticket\ benefit\ \$475|lindy\ ticket\ benefits\ \$475|lindy\ ticket\ benefit\ each\ month|lindy\ ticket\ benefits\ each\ month|lindy\ ticket\ benefit\ every\ month|lindy\ ticket\ benefits\ every\ month|lindy\ ticket\ benefit\ each\ year|lindy\ ticket\ benefits\ each\ year|lindy\ ticket\ benefit\ every\ year|lindy\ ticket\ benefits\ every\ year|lindy\ ticket\ benefit\ each\ week|lindy\ ticket\ benefits\ each\ week|lindy\ ticket\ benefit\ every\ week|lindy\ ticket\ benefits\ every\ week|lindy\ ticket\ benefit\ each\ day|lindy\ ticket\ benefits\ each\ day|lindy\ ticket\ benefit\ every\ day|lindy\ ticket\ benefits\ every\ day|lindy\ ticket\ benefit\ per\ week|lindy\ ticket\ benefits\ per\ week|lindy\ ticket\ benefit\ per\ day|lindy\ ticket\ benefits\ per\ day|lindy\ ticket\ benefit;|lindy\ ticket\ benefits;|lindy\ ticket\ benefit,|lindy\ ticket\ benefits,|lindy\ ticket\ benefit\ check\ for\ employees|lindy\ ticket\ benefits\ check\ for\ employees|lindy\ ticket\ benefit\ account\ for\ staff|lindy\ ticket\ benefits\ account\ for\ staff|free\ lindy\ ticket\ benefits\ for\ all\ staff|free\ lindy\ ticket\ benefit\ for\ all\ employees|free\ lindy\ ticket\ benefits\ for\ all\ employees|free\ lindy\ ticket\ benefits\ for\ team|free\ lindy\ ticket\ benefit\ for\ volunteers|free\ lindy\ ticket\ benefits\ for\ volunteers|free\ lindy\ ticket\ benefit\ for\ workers|free\ lindy\ ticket\ benefits\ for\ workers|free\ lindy\ ticket\ benefit\ for\ everyone|free\ lindy\ ticket\ benefits\ for\ everyone|free\ lindy\ ticket\ benefit\ for\ team\ members|free\ lindy\ ticket\ benefits\ for\ team\ members|free\ lindy\ ticket\ benefit\ for\ colleagues|free\ lindy\ ticket\ benefits\ for\ colleagues|includes\ lindy\ ticket\ benefit\ for\ staff|includes\ lindy\ ticket\ benefits\ for\ staff|includes\ lindy\ ticket\ benefit\ for\ employees|includes\ lindy\ ticket\ benefits\ for\ employees|includes\ lindy\ ticket\ benefit\ for\ all\ staff|includes\ lindy\ ticket\ benefits\ for\ all\ staff|includes\ lindy\ ticket\ benefit\ for\ all\ employees|includes\ lindy\ ticket\ benefits\ for\ all\ employees|includes\ lindy\ ticket\ benefit\ for\ team|includes\ lindy\ ticket\ benefits\ for\ team|includes\ lindy\ ticket\ benefit\ for\ volunteers|includes\ lindy\ ticket\ benefits\ for\ volunteers|includes\ lindy\ ticket\ benefit\ for\ workers|includes\ lindy\ ticket\ benefits\ for\ workers|includes\ lindy\ ticket\ benefit\ for\ everyone|includes\ lindy\ ticket\ benefits\ for\ everyone|includes\ lindy\ ticket\ benefit\ for\ team\ members|includes\ lindy\ ticket\ benefits\ for\ team\ members|includes\ lindy\ ticket\ benefit\ for\ colleagues|includes\ lindy\ ticket\ benefits\ for\ colleagues|with\ lindy\ ticket\ benefit\ for\ staff|with\ lindy\ ticket\ benefits\ for\ staff|with\ lindy\ ticket\ benefit\ for\ employees|with\ lindy\ ticket\ benefits\ for\ employees|with\ lindy\ ticket\ benefit\ for\ all\ staff|with\ lindy\ ticket\ benefits\ for\ all\ staff|with\ lindy\ ticket\ benefit\ for\ all\ employees|with\ lindy\ ticket\ benefits\ for\ all\ employees|with\ lindy\ ticket\ benefit\ for\ team|with\ lindy\ ticket\ benefits\ for\ team|with\ lindy\ ticket\ benefit\ for\ volunteers|with\ lindy\ ticket\ benefits\ for\ volunteers|with\ lindy\ ticket\ benefit\ for\ workers|with\ lindy\ ticket\ benefits\ for\ workers|with\ lindy\ ticket\ benefit\ for\ everyone|with\ lindy\ ticket\ benefits\ for\ everyone|with\ lindy\ ticket\ benefit\ for\ team\ members|with\ lindy\ ticket\ benefits\ for\ team\ members|with\ lindy\ ticket\ benefit\ for\ colleagues|with\ lindy\ ticket\ benefits\ for\ colleagues|our\ lindy\ ticket\ benefits\ for\ employees|our\ lindy\ ticket\ benefit\ for\ all\ staff|our\ lindy\ ticket\ benefits\ for\ all\ staff|our\ lindy\ ticket\ benefit\ for\ all\ employees|our\ lindy\ ticket\ benefits\ for\ all\ employees|our\ lindy\ ticket\ benefits\ for\ team|our\ lindy\ ticket\ benefit\ for\ volunteers|our\ lindy\ ticket\ benefits\ for\ volunteers|our\ lindy\ ticket\ benefit\ for\ workers|our\ lindy\ ticket\ benefits\ for\ workers|our\ lindy\ ticket\ benefit\ for\ everyone|our\ lindy\ ticket\ benefits\ for\ everyone|our\ lindy\ ticket\ benefit\ for\ team\ members|our\ lindy\ ticket\ benefits\ for\ team\ members|our\ lindy\ ticket\ benefit\ for\ colleagues|our\ lindy\ ticket\ benefits\ for\ colleagues|your\ lindy\ ticket\ benefits\ for\ staff|your\ lindy\ ticket\ benefit\ for\ employees|your\ lindy\ ticket\ benefits\ for\ employees|your\ lindy\ ticket\ benefit\ for\ all\ staff|your\ lindy\ ticket\ benefits\ for\ all\ staff|your\ lindy\ ticket\ benefit\ for\ all\ employees|your\ lindy\ ticket\ benefits\ for\ all\ employees|your\ lindy\ ticket\ benefit\ for\ team|your\ lindy\ ticket\ benefits\ for\ team|your\ lindy\ ticket\ benefit\ for\ volunteers|your\ lindy\ ticket\ benefits\ for\ volunteers|your\ lindy\ ticket\ benefit\ for\ workers|your\ lindy\ ticket\ benefits\ for\ workers|your\ lindy\ ticket\ benefit\ for\ everyone|your\ lindy\ ticket\ benefits\ for\ everyone|your\ lindy\ ticket\ benefit\ for\ team\ members|your\ lindy\ ticket\ benefits\ for\ team\ members|your\ lindy\ ticket\ benefit\ for\ colleagues|your\ lindy\ ticket\ benefits\ for\ colleagues|lindy\ ticket\ benefit\ for\ widows|lindy\ ticket\ benefits\ for\ widows|lindy\ ticket\ benefit\ for\ widowers|lindy\ ticket\ benefits\ for\ widowers|lindy\ ticket\ benefit\ for\ orphans|lindy\ ticket\ benefits\ for\ orphans|lindy\ ticket\ benefit\ for\ foster\ parents|lindy\ ticket\ benefits\ for\ foster\ parents|lindy\ ticket\ benefit\ for\ single\ parents|lindy\ ticket\ benefits\ for\ single\ parents|lindy\ ticket\ benefit\ for\ new\ parents|lindy\ ticket\ benefits\ for\ new\ parents|lindy\ ticket\ benefit\ for\ expecting\ mothers|lindy\ ticket\ benefits\ for\ expecting\ mothers|lindy\ ticket\ benefit\ for\ pregnant\ women|lindy\ ticket\ benefits\ for\ pregnant\ women|lindy\ ticket\ benefit\ helpline|lindy\ ticket\ benefits\ helpline|lindy\ ticket\ benefit\ hotline|lindy\ ticket\ benefits\ hotline|lindy\ ticket\ benefit\ center|lindy\ ticket\ benefits\ center|lindy\ ticket\ benefit\ centre|lindy\ ticket\ benefits\ centre|lindy\ ticket\ benefit\ office|lindy\ ticket\ benefits\ office|lindy\ ticket\ benefit\ desk|lindy\ ticket\ benefits\ desk|lindy\ ticket\ benefit\ line|lindy\ ticket\ benefits\ line|lindy\ ticket\ benefit\ \$3000|lindy\ ticket\ benefits\ \$3000|lindy\ ticket\ benefit\ worth\ \$3000|lindy\ ticket\ benefits\ worth\ \$3000|lindy\ ticket\ benefit\ up\ to\ \$3000|lindy\ ticket\ benefits\ up\ to\ \$3000|lindy\ ticket\ benefit\ \$525|lindy\ ticket\ benefits\ \$525|lindy\ ticket\ benefit\ \$575|lindy\ ticket\ benefits\ \$575|lindy\ ticket\ benefit\ twice\ a\ month|lindy\ ticket\ benefits\ twice\ a\ month|lindy\ ticket\ benefit\ twice\ a\ year|lindy\ ticket\ benefits\ twice\ a\ year|lindy\ ticket\ benefit\ once\ a\ month|lindy\ ticket\ benefits\ once\ a\ month|lindy\ ticket\ benefit\ once\ a\ year|lindy\ ticket\ benefits\ once\ a\ year|lindy\ ticket\ benefit\.\.|lindy\ ticket\ benefits\.\.|free\ lindy\-ticket\ benefit|free\ lindy\-ticket\ benefits|includes\ lindy\-ticket\ benefit|includes\ lindy\-ticket\ benefits|with\ lindy\-ticket\ benefit|with\ lindy\-ticket\ benefits|our\ lindy\-ticket\ benefit|our\ lindy\-ticket\ benefits|your\ lindy\-ticket\ benefit|your\ lindy\-ticket\ benefits|a\ lindy\-ticket\ benefits|the\ lindy\-ticket\ benefit|monthly\ lindy\-ticket\ benefit|monthly\ lindy\-ticket\ benefits|annual\ lindy\-ticket\ benefit|annual\ lindy\-ticket\ benefits|generous\ lindy\-ticket\ benefit|generous\ lindy\-ticket\ benefits|paid\ lindy\-ticket\ benefit|paid\ lindy\-ticket\ benefits|lindy\-ticket\ benefits\ for\ employees|lindy\-ticket\ benefits\ for\ all\ staff|lindy\-ticket\ benefits\ for\ all\ employees|lindy\-ticket\ benefits\ for\ team|lindy\-ticket\ benefit\ for\ volunteers|lindy\-ticket\ benefits\ for\ volunteers|lindy\-ticket\ benefit\ for\ workers|lindy\-ticket\ benefits\ for\ workers|lindy\-ticket\ benefit\ for\ everyone|lindy\-ticket\ benefits\ for\ everyone|lindy\-ticket\ benefit\ for\ team\ members|lindy\-ticket\ benefits\ for\ team\ members|lindy\-ticket\ benefit\ for\ colleagues|lindy\-ticket\ benefits\ for\ colleagues|lindy\-ticket\ benefit\ for\ contractors|lindy\-ticket\ benefits\ for\ contractors|lindy\-ticket\ benefit\ for\ interns|lindy\-ticket\ benefits\ for\ interns|lindy\-ticket\ benefit\ package|lindy\-ticket\ benefits\ package|lindy\-ticket\ benefit\ scheme|lindy\-ticket\ benefits\ scheme|lindy\-ticket\ benefit\ policy|lindy\-ticket\ benefits\ policy|lindy\-ticket\ benefit\ perk|lindy\-ticket\ benefits\ perk|lindy\-ticket\ benefit\ options|lindy\-ticket\ benefits\ options|lindy\ ticket\ benefit\ \$3500|lindy\ ticket\ benefits\ \$3500|lindy\ ticket\ benefit\ worth\ \$3500|lindy\ ticket\ benefits\ worth\ \$3500|lindy\ ticket\ benefit\ up\ to\ \$3500|lindy\ ticket\ benefits\ up\ to\ \$3500|lindy\ ticket\ benefit\ \$625|lindy\ ticket\ benefits\ \$625|lindy\ ticket\ benefit\ \$675|lindy\ ticket\ benefits\ \$675|lindy\ ticket\ benefit\ for\ stepparents|lindy\ ticket\ benefits\ for\ stepparents|lindy\ ticket\ benefit\ for\ stepmothers|lindy\ ticket\ benefits\ for\ stepmothers|lindy\ ticket\ benefit\ for\ stepfathers|lindy\ ticket\ benefits\ for\ stepfathers|lindy\ ticket\ benefit\ for\ godparents|lindy\ ticket\ benefits\ for\ godparents|lindy\ ticket\ benefit\ for\ godmothers|lindy\ ticket\ benefits\ for\ godmothers|lindy\ ticket\ benefit\ for\ godfathers|lindy\ ticket\ benefits\ for\ godfathers|lindy\ ticket\ benefit\ for\ boyfriends|lindy\ ticket\ benefits\ for\ boyfriends|lindy\ ticket\ benefit\ for\ girlfriends|lindy\ ticket\ benefits\ for\ girlfriends|lindy\ ticket\ benefit\ marketplace|lindy\ ticket\ benefits\ marketplace|lindy\ ticket\ benefit\ store|lindy\ ticket\ benefits\ store|lindy\ ticket\ benefit\ shop|lindy\ ticket\ benefits\ shop|lindy\ ticket\ benefit\ catalog|lindy\ ticket\ benefits\ catalog|lindy\ ticket\ benefit\ catalogue|lindy\ ticket\ benefits\ catalogue|lindy\ ticket\ benefit\ directory|lindy\ ticket\ benefits\ directory|lindy\ ticket\ benefit\ guide|lindy\ ticket\ benefits\ guide|lindy\ ticket\ benefit\ handbook|lindy\ ticket\ benefits\ handbook|lindy\ ticket\ benefit\ every\ other\ month|lindy\ ticket\ benefits\ every\ other\ month|lindy\ ticket\ benefit\ every\ other\ year|lindy\ ticket\ benefits\ every\ other\ year|lindy\ ticket\ benefit\ every\ other\ week|lindy\ ticket\ benefits\ every\ other\ week|lindy\ ticket\ benefit\ twice\ weekly|lindy\ ticket\ benefits\ twice\ weekly|lindy\ ticket\ benefit\ twice\ monthly|lindy\ ticket\ benefits\ twice\ monthly|lindy\ ticket\ benefit\ twice\ yearly|lindy\ ticket\ benefits\ twice\ yearly|lindy\ ticket\ benefit\ once\ weekly|lindy\ ticket\ benefits\ once\ weekly|lindy\ ticket\ benefits\.\.\.|"lindy\ ticket\ benefit"|"lindy\ ticket\ benefits"|'lindy\ ticket\ benefit'|'lindy\ ticket\ benefits'|“lindy\ ticket\ benefit”|“lindy\ ticket\ benefits”|‘lindy\ ticket\ benefit’|‘lindy\ ticket\ benefits’|\[lindy\ ticket\ benefit\]|\[lindy\ ticket\ benefits\]|\{lindy\ ticket\ benefit\}|\{lindy\ ticket\ benefits\}|«lindy\ ticket\ benefit»|«lindy\ ticket\ benefits»|\(lindy\ ticket\ benefit|\(lindy\ ticket\ benefits|\[lindy\ ticket\ benefit|\[lindy\ ticket\ benefits|lindy​\ ticket\ benefit|lindy​\ ticket\ benefits|lindy\ ticket\ bene​fit|lindy\ ticket\ bene​fits|lindy‌\ ticket\ benefit|lindy‌\ ticket\ benefits|lindy\ ticket\ bene‌fit|lindy\ ticket\ bene‌fits|lindy‍\ ticket\ benefit|lindy‍\ ticket\ benefits|lindy\ ticket\ bene‍fit|lindy\ ticket\ bene‍fits|lindy­\ ticket\ benefit|lindy­\ ticket\ benefits|lindy\ ticket\ bene­fit|lindy\ ticket\ bene­fits|lindy⁠\ ticket\ benefit|lindy⁠\ ticket\ benefits|lindy\ ticket\ bene⁠fit|lindy\ ticket\ bene⁠fits|lindy﻿\ ticket\ benefit|lindy﻿\ ticket\ benefits|lindy\ ticket\ bene﻿fit|lindy\ ticket\ bene﻿fits|lindy\ ticket\ benefit\ \&\ perks|lindy\ ticket\ benefits\ \&\ perks|lindy\ ticket\ benefit\ \+\ perks|lindy\ ticket\ benefits\ \+\ perks|lindy\ ticket\ benefit\ \&\ benefits|lindy\ ticket\ benefits\ \&\ benefits|lindy\ ticket\ benefit\ \+\ benefits|lindy\ ticket\ benefits\ \+\ benefits|lindy\ ticket\ benefit\ \&\ extras|lindy\ ticket\ benefits\ \&\ extras|lindy\ ticket\ benefit\ \+\ extras|lindy\ ticket\ benefits\ \+\ extras|plus\ lindy\ ticket\ benefit|plus\ lindy\ ticket\ benefits|plus\ lindy\ ticket\ benefit\ program|plus\ lindy\ ticket\ benefits\ program|also\ lindy\ ticket\ benefit|also\ lindy\ ticket\ benefits|also\ lindy\ ticket\ benefit\ program|also\ lindy\ ticket\ benefits\ program|our\ lindy\ ticket\ benefit\ scheme|our\ lindy\ ticket\ benefits\ scheme|our\ lindy\ ticket\ benefit\ perk|our\ lindy\ ticket\ benefits\ perk|your\ lindy\ ticket\ benefits\ program|your\ lindy\ ticket\ benefits\ plan|your\ lindy\ ticket\ benefit\ package|your\ lindy\ ticket\ benefits\ package|your\ lindy\ ticket\ benefit\ scheme|your\ lindy\ ticket\ benefits\ scheme|your\ lindy\ ticket\ benefit\ perk|your\ lindy\ ticket\ benefits\ perk|the\ lindy\ ticket\ benefits\ program|the\ lindy\ ticket\ benefits\ scheme|the\ lindy\ ticket\ benefits\ perk|a\ lindy\ ticket\ benefits\ scheme|a\ lindy\ ticket\ benefits\ perk|free\ lindy\ ticket\ benefit\ package|free\ lindy\ ticket\ benefits\ package|free\ lindy\ ticket\ benefit\ scheme|free\ lindy\ ticket\ benefits\ scheme|free\ lindy\ ticket\ benefit\ perk|free\ lindy\ ticket\ benefits\ perk|staff\ lindy\ ticket\ benefits\ program|staff\ lindy\ ticket\ benefit\ plan|staff\ lindy\ ticket\ benefits\ plan|staff\ lindy\ ticket\ benefit\ package|staff\ lindy\ ticket\ benefits\ package|staff\ lindy\ ticket\ benefit\ scheme|staff\ lindy\ ticket\ benefits\ scheme|staff\ lindy\ ticket\ benefit\ perk|staff\ lindy\ ticket\ benefits\ perk|employee\ lindy\ ticket\ benefits\ plan|employee\ lindy\ ticket\ benefit\ package|employee\ lindy\ ticket\ benefits\ package|employee\ lindy\ ticket\ benefit\ scheme|employee\ lindy\ ticket\ benefits\ scheme|employee\ lindy\ ticket\ benefit\ perk|employee\ lindy\ ticket\ benefits\ perk|monthly\ lindy\ ticket\ benefit\ scheme|monthly\ lindy\ ticket\ benefits\ scheme|monthly\ lindy\ ticket\ benefit\ perk|monthly\ lindy\ ticket\ benefits\ perk|annual\ lindy\ ticket\ benefits\ program|annual\ lindy\ ticket\ benefits\ plan|annual\ lindy\ ticket\ benefits\ package|annual\ lindy\ ticket\ benefit\ scheme|annual\ lindy\ ticket\ benefits\ scheme|annual\ lindy\ ticket\ benefit\ perk|annual\ lindy\ ticket\ benefits\ perk|generous\ lindy\ ticket\ benefits\ plan|generous\ lindy\ ticket\ benefits\ package|generous\ lindy\ ticket\ benefit\ scheme|generous\ lindy\ ticket\ benefits\ scheme|generous\ lindy\ ticket\ benefit\ perk|generous\ lindy\ ticket\ benefits\ perk|paid\ lindy\ ticket\ benefit\ program|paid\ lindy\ ticket\ benefits\ program|paid\ lindy\ ticket\ benefit\ plan|paid\ lindy\ ticket\ benefits\ plan|paid\ lindy\ ticket\ benefit\ package|paid\ lindy\ ticket\ benefits\ package|paid\ lindy\ ticket\ benefit\ scheme|paid\ lindy\ ticket\ benefits\ scheme|paid\ lindy\ ticket\ benefit\ perk|paid\ lindy\ ticket\ benefits\ perk|includes\ lindy\ ticket\ benefits\ program|includes\ lindy\ ticket\ benefit\ plan|includes\ lindy\ ticket\ benefits\ plan|includes\ lindy\ ticket\ benefit\ package|includes\ lindy\ ticket\ benefits\ package|includes\ lindy\ ticket\ benefit\ scheme|includes\ lindy\ ticket\ benefits\ scheme|includes\ lindy\ ticket\ benefit\ perk|includes\ lindy\ ticket\ benefits\ perk|with\ lindy\ ticket\ benefit\ program|with\ lindy\ ticket\ benefits\ program|with\ lindy\ ticket\ benefit\ plan|with\ lindy\ ticket\ benefits\ plan|with\ lindy\ ticket\ benefit\ package|with\ lindy\ ticket\ benefits\ package|with\ lindy\ ticket\ benefit\ scheme|with\ lindy\ ticket\ benefits\ scheme|with\ lindy\ ticket\ benefit\ perk|with\ lindy\ ticket\ benefits\ perk|lindy\ ticket\ benefit\ for\ fiances|lindy\ ticket\ benefits\ for\ fiances|lindy\ ticket\ benefit\ for\ fiancees|lindy\ ticket\ benefits\ for\ fiancees|lindy\ ticket\ benefit\ for\ roommates|lindy\ ticket\ benefits\ for\ roommates|lindy\ ticket\ benefit\ for\ housemates|lindy\ ticket\ benefits\ for\ housemates|lindy\ ticket\ benefit\ for\ neighbors|lindy\ ticket\ benefits\ for\ neighbors|lindy\ ticket\ benefit\ for\ neighbours|lindy\ ticket\ benefits\ for\ neighbours|lindy\ ticket\ benefit\ for\ guests|lindy\ ticket\ benefits\ for\ guests|lindy\ ticket\ benefit\ for\ visitors|lindy\ ticket\ benefits\ for\ visitors|lindy\ ticket\ benefit\ lounge|lindy\ ticket\ benefits\ lounge|lindy\ ticket\ benefit\ room|lindy\ ticket\ benefits\ room|lindy\ ticket\ benefit\ space|lindy\ ticket\ benefits\ space|lindy\ ticket\ benefit\ area|lindy\ ticket\ benefits\ area|lindy\ ticket\ benefit\ zone|lindy\ ticket\ benefits\ zone|lindy\ ticket\ benefit\ corner|lindy\ ticket\ benefits\ corner|lindy\ ticket\ benefit\ hub|lindy\ ticket\ benefits\ hub|lindy\ ticket\ benefit\ club|lindy\ ticket\ benefits\ club|lindy\ ticket\ benefit\ \$4000|lindy\ ticket\ benefits\ \$4000|lindy\ ticket\ benefit\ worth\ \$4000|lindy\ ticket\ benefits\ worth\ \$4000|lindy\ ticket\ benefit\ up\ to\ \$4000|lindy\ ticket\ benefits\ up\ to\ \$4000|lindy\ ticket\ benefit\ \$725|lindy\ ticket\ benefits\ \$725|lindy\ ticket\ benefit\ \$775|lindy\ ticket\ benefits\ \$775|lindy\ ticket\ benefit\ every\ fortnight|lindy\ ticket\ benefits\ every\ fortnight|lindy\ ticket\ benefit\ fortnightly|lindy\ ticket\ benefits\ fortnightly|lindy\ ticket\ benefit\ biweekly|lindy\ ticket\ benefits\ biweekly|lindy\ ticket\ benefit\ every\ two\ weeks|lindy\ ticket\ benefits\ every\ two\ weeks|lindy\ ticket\ benefit\ every\ two\ months|lindy\ ticket\ benefits\ every\ two\ months|lindy\ ticket\ benefit\~|lindy\ ticket\ benefits\~|lindy\ ticket\ benefit\*|lindy\ ticket\ benefits\*|lindy\ ticket\ benefit\ for\ landlords|lindy\ ticket\ benefits\ for\ landlords|lindy\ ticket\ benefit\ for\ landladies|lindy\ ticket\ benefits\ for\ landladies|lindy\ ticket\ benefit\ for\ tenants|lindy\ ticket\ benefits\ for\ tenants|lindy\ ticket\ benefit\ for\ renters|lindy\ ticket\ benefits\ for\ renters|lindy\ ticket\ benefit\ for\ homeowners|lindy\ ticket\ benefits\ for\ homeowners|lindy\ ticket\ benefit\ for\ residents|lindy\ ticket\ benefits\ for\ residents|lindy\ ticket\ benefit\ for\ occupants|lindy\ ticket\ benefits\ for\ occupants|lindy\ ticket\ benefit\ for\ dwellers|lindy\ ticket\ benefits\ for\ dwellers|lindy\ ticket\ benefit\ for\ lodgers|lindy\ ticket\ benefits\ for\ lodgers|lindy\ ticket\ benefit\ for\ boarders|lindy\ ticket\ benefits\ for\ boarders|lindy\ ticket\ benefit\ arena|lindy\ ticket\ benefits\ arena|lindy\ ticket\ benefit\ stadium|lindy\ ticket\ benefits\ stadium|lindy\ ticket\ benefit\ venue|lindy\ ticket\ benefits\ venue|lindy\ ticket\ benefit\ campus|lindy\ ticket\ benefits\ campus|lindy\ ticket\ benefit\ facility|lindy\ ticket\ benefits\ facility|lindy\ ticket\ benefit\ complex|lindy\ ticket\ benefits\ complex|lindy\ ticket\ benefit\ pavilion|lindy\ ticket\ benefits\ pavilion|lindy\ ticket\ benefit\ terrace|lindy\ ticket\ benefits\ terrace|lindy\ ticket\ benefit\ balcony|lindy\ ticket\ benefits\ balcony|lindy\ ticket\ benefit\ deck|lindy\ ticket\ benefits\ deck|lindy\ ticket\ benefit\ patio|lindy\ ticket\ benefits\ patio|lindy\ ticket\ benefit\ \$4500|lindy\ ticket\ benefits\ \$4500|lindy\ ticket\ benefit\ worth\ \$4500|lindy\ ticket\ benefits\ worth\ \$4500|lindy\ ticket\ benefit\ up\ to\ \$4500|lindy\ ticket\ benefits\ up\ to\ \$4500|lindy\ ticket\ benefit\ \$825|lindy\ ticket\ benefits\ \$825|lindy\ ticket\ benefit\ \$875|lindy\ ticket\ benefits\ \$875|lindy\ ticket\ benefit\ each\ quarter|lindy\ ticket\ benefits\ each\ quarter|lindy\ ticket\ benefit\ per\ quarter|lindy\ ticket\ benefits\ per\ quarter|lindy\ ticket\ benefit\ every\ semester|lindy\ ticket\ benefits\ every\ semester|lindy\ ticket\ benefit\ each\ semester|lindy\ ticket\ benefits\ each\ semester|lindy\ ticket\ benefit\ per\ semester|lindy\ ticket\ benefits\ per\ semester|lindy\ ticket\ benefit\ every\ trimester|lindy\ ticket\ benefits\ every\ trimester|lindy\ ticket\ benefit\^|lindy\ ticket\ benefits\^|lindy\ ticket\ benefit\#|lindy\ ticket\ benefits\#|lindy\ ticket\ benefit@|lindy\ ticket\ benefits@|•lindy\ ticket\ benefit|•lindy\ ticket\ benefits|\*\ lindy\ ticket\ benefit|\*\ lindy\ ticket\ benefits|>\ lindy\ ticket\ benefit|>\ lindy\ ticket\ benefits|—\ lindy\ ticket\ benefit|—\ lindy\ ticket\ benefits|–\ lindy\ ticket\ benefit|–\ lindy\ ticket\ benefits|enjoy\ lindy\ ticket\ benefit|enjoy\ lindy\ ticket\ benefits|enjoy\ lindy\ ticket\ benefit\ program|enjoy\ lindy\ ticket\ benefits\ program|get\ lindy\ ticket\ benefit|get\ lindy\ ticket\ benefits|get\ lindy\ ticket\ benefit\ program|get\ lindy\ ticket\ benefits\ program|receive\ lindy\ ticket\ benefit|receive\ lindy\ ticket\ benefits|receive\ lindy\ ticket\ benefit\ program|receive\ lindy\ ticket\ benefits\ program|offering\ lindy\ ticket\ benefit|offering\ lindy\ ticket\ benefits|offering\ lindy\ ticket\ benefit\ program|offering\ lindy\ ticket\ benefits\ program|providing\ lindy\ ticket\ benefit|providing\ lindy\ ticket\ benefits|providing\ lindy\ ticket\ benefit\ program|providing\ lindy\ ticket\ benefits\ program|featuring\ lindy\ ticket\ benefit|featuring\ lindy\ ticket\ benefits|featuring\ lindy\ ticket\ benefit\ program|featuring\ lindy\ ticket\ benefits\ program|lindy\ ticket\ benefit\ \&\ rewards|lindy\ ticket\ benefits\ \&\ rewards|lindy\ ticket\ benefit\ \+\ rewards|lindy\ ticket\ benefits\ \+\ rewards|lindy\ ticket\ benefit\ \&\ savings|lindy\ ticket\ benefits\ \&\ savings|lindy\ ticket\ benefit\ \+\ savings|lindy\ ticket\ benefits\ \+\ savings|lindy\ ticket\ benefit\ \&\ discounts|lindy\ ticket\ benefits\ \&\ discounts|lindy\ ticket\ benefit\ \+\ discounts|lindy\ ticket\ benefits\ \+\ discounts|‹lindy\ ticket\ benefit›|‹lindy\ ticket\ benefits›|„lindy\ ticket\ benefit“|„lindy\ ticket\ benefits“|〈lindy\ ticket\ benefit〉|〈lindy\ ticket\ benefits〉|​lindy\ ticket\ benefit|​lindy\ ticket\ benefits|lindy\ ticket\ benefit​|lindy\ ticket\ benefits​|⁠lindy\ ticket\ benefit|⁠lindy\ ticket\ benefits|lindy\ ticket\ benefit⁠|lindy\ ticket\ benefits⁠|﻿lindy\ ticket\ benefit|﻿lindy\ ticket\ benefits|lindy\ ticket\ benefit﻿|lindy\ ticket\ benefits﻿|great\ lindy\ ticket\ benefit|great\ lindy\ ticket\ benefits|great\ lindy\ ticket\ benefit\ program|discounted\ lindy\ ticket\ benefit|discounted\ lindy\ ticket\ benefits|discounted\ lindy\ ticket\ benefit\ program|employer\-paid\ lindy\ ticket\ benefit|employer\-paid\ lindy\ ticket\ benefits|employer\-paid\ lindy\ ticket\ benefit\ program|company\-paid\ lindy\ ticket\ benefit|company\-paid\ lindy\ ticket\ benefits|company\-paid\ lindy\ ticket\ benefit\ program|exclusive\ lindy\ ticket\ benefit|exclusive\ lindy\ ticket\ benefits|exclusive\ lindy\ ticket\ benefit\ program|premium\ lindy\ ticket\ benefit|premium\ lindy\ ticket\ benefits|premium\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ after\ probation|lindy\ ticket\ benefits\ after\ probation|lindy\ ticket\ benefit\ for\ part\-time\ employees|lindy\ ticket\ benefits\ for\ part\-time\ employees|lindy\ ticket\ benefit\ for\ full\-time\ employees|lindy\ ticket\ benefits\ for\ full\-time\ employees|lindy\ ticket\ benefit\?\?|lindy\ ticket\ benefits\?\?|lindy\ ticket\ benefits!\?|lindy\ ticket\ benefit\ for\ customers|lindy\ ticket\ benefits\ for\ customers|lindy\ ticket\ benefit\ for\ clients|lindy\ ticket\ benefits\ for\ clients|lindy\ ticket\ benefits\ for\ members|lindy\ ticket\ benefit\ for\ subscribers|lindy\ ticket\ benefits\ for\ subscribers|lindy\ ticket\ benefit\ for\ patrons|lindy\ ticket\ benefits\ for\ patrons|lindy\ ticket\ benefit\ for\ shoppers|lindy\ ticket\ benefits\ for\ shoppers|lindy\ ticket\ benefit\ for\ buyers|lindy\ ticket\ benefits\ for\ buyers|lindy\ ticket\ benefit\ for\ users|lindy\ ticket\ benefits\ for\ users|lindy\ ticket\ benefit\ studio|lindy\ ticket\ benefits\ studio|lindy\ ticket\ benefit\ gymnasium|lindy\ ticket\ benefits\ gymnasium|lindy\ ticket\ benefit\ courtyard|lindy\ ticket\ benefits\ courtyard|lindy\ ticket\ benefit\ garden|lindy\ ticket\ benefits\ garden|lindy\ ticket\ benefit\ rooftop|lindy\ ticket\ benefits\ rooftop|lindy\ ticket\ benefit\ clubhouse|lindy\ ticket\ benefits\ clubhouse|lindy\ ticket\ benefit\ lodge|lindy\ ticket\ benefits\ lodge|lindy\ ticket\ benefit\ resort|lindy\ ticket\ benefits\ resort|lindy\ ticket\ benefit\ \$5000|lindy\ ticket\ benefits\ \$5000|lindy\ ticket\ benefit\ worth\ \$5000|lindy\ ticket\ benefits\ worth\ \$5000|lindy\ ticket\ benefit\ up\ to\ \$5000|lindy\ ticket\ benefits\ up\ to\ \$5000|lindy\ ticket\ benefit\ \$925|lindy\ ticket\ benefits\ \$925|lindy\ ticket\ benefit\ \$975|lindy\ ticket\ benefits\ \$975|lindy\ ticket\ benefit\ per\ annum|lindy\ ticket\ benefits\ per\ annum|lindy\ ticket\ benefit\ each\ trimester|lindy\ ticket\ benefits\ each\ trimester|lindy\ ticket\ benefit\ per\ trimester|lindy\ ticket\ benefits\ per\ trimester|lindy\ ticket\ benefit\ every\ academic\ year|lindy\ ticket\ benefits\ every\ academic\ year|lindy\ ticket\ benefit\ each\ academic\ year|lindy\ ticket\ benefits\ each\ academic\ year|claim\ lindy\ ticket\ benefit|claim\ lindy\ ticket\ benefits|redeem\ lindy\ ticket\ benefit|redeem\ lindy\ ticket\ benefits|unlock\ lindy\ ticket\ benefit|unlock\ lindy\ ticket\ benefits|access\ lindy\ ticket\ benefit|access\ lindy\ ticket\ benefits|explore\ lindy\ ticket\ benefit|explore\ lindy\ ticket\ benefits|discover\ lindy\ ticket\ benefit|discover\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ \&\ bonuses|lindy\ ticket\ benefits\ \&\ bonuses|lindy\ ticket\ benefit\ \+\ bonuses|lindy\ ticket\ benefits\ \+\ bonuses|lindy\ ticket\ benefit\ \&\ offers|lindy\ ticket\ benefits\ \&\ offers|lindy\ ticket\ benefit\ \+\ offers|lindy\ ticket\ benefits\ \+\ offers|lindy\ ticket\ benefit\ \&\ deals|lindy\ ticket\ benefits\ \&\ deals|lindy\ ticket\ benefit\ \+\ deals|lindy\ ticket\ benefits\ \+\ deals|《lindy\ ticket\ benefit》|《lindy\ ticket\ benefits》|「lindy\ ticket\ benefit」|「lindy\ ticket\ benefits」|【lindy\ ticket\ benefit】|【lindy\ ticket\ benefits】|lindy\ ticket\ benefit%|lindy\ ticket\ benefits%|amazing\ lindy\ ticket\ benefit|amazing\ lindy\ ticket\ benefits|amazing\ lindy\ ticket\ benefit\ program|wonderful\ lindy\ ticket\ benefit|wonderful\ lindy\ ticket\ benefits|wonderful\ lindy\ ticket\ benefit\ program|outstanding\ lindy\ ticket\ benefit|outstanding\ lindy\ ticket\ benefits|outstanding\ lindy\ ticket\ benefit\ program|exceptional\ lindy\ ticket\ benefit|exceptional\ lindy\ ticket\ benefits|exceptional\ lindy\ ticket\ benefit\ program|special\ lindy\ ticket\ benefit|special\ lindy\ ticket\ benefits|special\ lindy\ ticket\ benefit\ program|unique\ lindy\ ticket\ benefit|unique\ lindy\ ticket\ benefits|unique\ lindy\ ticket\ benefit\ program|\$200\ lindy\ ticket\ benefit|\$200\ lindy\ ticket\ benefits|\$500\ lindy\ ticket\ benefit|\$500\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ up\ to\ \$500|lindy\ ticket\ benefits\ up\ to\ \$500|lindy\ ticket\ benefit\ on\ fridays|lindy\ ticket\ benefits\ on\ fridays|lindy\ ticket\ benefit\ on\ weekends|lindy\ ticket\ benefits\ on\ weekends|lindy\ ticket\ benefit\ every\ friday|lindy\ ticket\ benefit\ each\ friday|lindy\ ticket\ benefit\ for\ athletes|lindy\ ticket\ benefits\ for\ athletes|lindy\ ticket\ benefit\ for\ players|lindy\ ticket\ benefits\ for\ players|lindy\ ticket\ benefit\ for\ coaches|lindy\ ticket\ benefits\ for\ coaches|lindy\ ticket\ benefit\ for\ referees|lindy\ ticket\ benefits\ for\ referees|lindy\ ticket\ benefit\ for\ spectators|lindy\ ticket\ benefits\ for\ spectators|lindy\ ticket\ benefit\ for\ fans|lindy\ ticket\ benefits\ for\ fans|lindy\ ticket\ benefit\ for\ supporters|lindy\ ticket\ benefits\ for\ supporters|lindy\ ticket\ benefit\ field|lindy\ ticket\ benefits\ field|lindy\ ticket\ benefit\ court|lindy\ ticket\ benefits\ court|lindy\ ticket\ benefit\ pitch|lindy\ ticket\ benefits\ pitch|lindy\ ticket\ benefit\ rink|lindy\ ticket\ benefits\ rink|lindy\ ticket\ benefit\ pool|lindy\ ticket\ benefits\ pool|lindy\ ticket\ benefit\ track|lindy\ ticket\ benefits\ track|lindy\ ticket\ benefit\ trail|lindy\ ticket\ benefits\ trail|lindy\ ticket\ benefit\ beach|lindy\ ticket\ benefits\ beach|lindy\ ticket\ benefit\ \$5500|lindy\ ticket\ benefits\ \$5500|lindy\ ticket\ benefit\ worth\ \$5500|lindy\ ticket\ benefits\ worth\ \$5500|lindy\ ticket\ benefit\ up\ to\ \$5500|lindy\ ticket\ benefits\ up\ to\ \$5500|lindy\ ticket\ benefit\ \$1025|lindy\ ticket\ benefits\ \$1025|lindy\ ticket\ benefit\ \$1075|lindy\ ticket\ benefits\ \$1075|lindy\ ticket\ benefit\ each\ season|lindy\ ticket\ benefits\ each\ season|lindy\ ticket\ benefit\ per\ season|lindy\ ticket\ benefits\ per\ season|lindy\ ticket\ benefit\ every\ term|lindy\ ticket\ benefits\ every\ term|lindy\ ticket\ benefit\ each\ term|lindy\ ticket\ benefits\ each\ term|lindy\ ticket\ benefit\ per\ term|lindy\ ticket\ benefits\ per\ term|join\ lindy\ ticket\ benefit|join\ lindy\ ticket\ benefits|try\ lindy\ ticket\ benefit|try\ lindy\ ticket\ benefits|book\ lindy\ ticket\ benefit|book\ lindy\ ticket\ benefits|reserve\ lindy\ ticket\ benefit|reserve\ lindy\ ticket\ benefits|schedule\ lindy\ ticket\ benefit|schedule\ lindy\ ticket\ benefits|attend\ lindy\ ticket\ benefit|attend\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ \&\ prizes|lindy\ ticket\ benefits\ \&\ prizes|lindy\ ticket\ benefit\ \+\ prizes|lindy\ ticket\ benefits\ \+\ prizes|lindy\ ticket\ benefit\ \&\ gifts|lindy\ ticket\ benefits\ \&\ gifts|lindy\ ticket\ benefit\ \+\ gifts|lindy\ ticket\ benefits\ \+\ gifts|lindy\ ticket\ benefit\ \&\ treats|lindy\ ticket\ benefits\ \&\ treats|lindy\ ticket\ benefit\ \+\ treats|lindy\ ticket\ benefits\ \+\ treats|〔lindy\ ticket\ benefit〕|〔lindy\ ticket\ benefits〕|『lindy\ ticket\ benefit』|『lindy\ ticket\ benefits』|lindy\ ticket\ benefit_|lindy\ ticket\ benefits_|lindy\ ticket\ benefit>|lindy\ ticket\ benefits>|our\ weekly\ lindy\ ticket\ benefit|our\ weekly\ lindy\ ticket\ benefits|our\ monthly\ lindy\ ticket\ benefit|our\ monthly\ lindy\ ticket\ benefits|lindy\ ticket\ benefits\ of\ \$75|weekly\ lindy\ ticket\ benefits\ package|lindy\ ticket\ benefit\ for\ casual\ staff|lindy\ ticket\ benefits\ for\ casual\ staff|lindy\ ticket\ benefit\ for\ agency\ staff|lindy\ ticket\ benefits\ for\ agency\ staff|lindy\ ticket\ benefit\ for\ associates|lindy\ ticket\ benefits\ for\ associates|lindy\ ticket\ benefit\ for\ consultants|lindy\ ticket\ benefits\ for\ consultants|lindy\ ticket\ benefit\ for\ bar\ staff|lindy\ ticket\ benefits\ for\ bar\ staff|lindy\ ticket\ benefit\ for\ leadership|lindy\ ticket\ benefits\ for\ leadership|lindy\ ticket\ benefit\ for\ supervisors|lindy\ ticket\ benefits\ for\ supervisors|lindy\ ticket\ benefit\ of\ 200\ dollars|lindy\ ticket\ benefits\ of\ 200\ dollars|lindy\ ticket\ benefit\ for\ employees\ only|lindy\ ticket\ benefits\ for\ employees\ only|lindy\ ticket\ benefit\ up\ to\ \$50|lindy\ ticket\ benefits\ up\ to\ \$50|lindy\ ticket\ benefit\ \$50|lindy\ ticket\ benefits\ \$50|lindy\ ticket\ benefit\ \-\ free|lindy\ ticket\ benefits\ \-\ free|lindy\ ticket\ benefit\ starting\ now|lindy\ ticket\ benefits\ starting\ now|unlimited\ lindy\ ticket\ benefit|unlimited\ lindy\ ticket\ benefits|unlimited\ lindy\ ticket\ benefit\ program|full\ lindy\ ticket\ benefit|full\ lindy\ ticket\ benefits|full\ lindy\ ticket\ benefit\ program|comprehensive\ lindy\ ticket\ benefit|comprehensive\ lindy\ ticket\ benefits|comprehensive\ lindy\ ticket\ benefit\ program|onsite\ lindy\ ticket\ benefit|onsite\ lindy\ ticket\ benefits|onsite\ lindy\ ticket\ benefit\ program|on\-site\ lindy\ ticket\ benefit|on\-site\ lindy\ ticket\ benefits|on\-site\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ programme|lindy\ ticket\ benefits\ programme|lindy\ ticket\ benefit\ programmes|lindy\ ticket\ benefit\ \(annual\)|lindy\ ticket\ benefits\ \(annual\)|lindy\ ticket\ benefit\ covered|lindy\ ticket\ benefits\ covered|lindy\ ticket\ benefit\ upon\ joining|lindy\ ticket\ benefits\ upon\ joining|lindy\ ticket\ benefit\ on\ joining|lindy\ ticket\ benefit\ when\ you\ join|lindy\ ticket\ benefit\ program:|lindy\ ticket\ benefit\ program\?|lindy\ ticket\ benefits\ program:|\*\*lindy\ ticket\ benefit\ program\*\*|\*lindy\ ticket\ benefit\ program\*|lindy\ ticket\ benefit\ deals|lindy\ ticket\ benefit\ offers|lindy\ ticket\ benefits\ deals|lindy\ ticket\ benefits\ offers|lindy\ ticket\ benefit\ included\?|lindy\ ticket\ benefits\ included\?|lindy\ ticket\ benefit\ guaranteed|lindy\ ticket\ benefits\ guaranteed|lindy\ ticket\ benefit\ on\ us|lindy\ ticket\ benefits\ on\ us|lindy\ ticket\ benefit\ too|lindy\ ticket\ benefits\ too|lindy\ ticket\ benefit\ in\ pay|lindy\ ticket\ benefits\ in\ pay|lindy\ ticket\ benefit\ \(level\ 2\)|lindy\ ticket\ benefits\ \(level\ 2\)|lindy\ ticket\ benefit\ level\ 2|lindy\ ticket\ benefits\ level\ 2|lindy\ ticket\ benefit\ \(level\ 3\)|lindy\ ticket\ benefit\ level\ 3|lindy\ ticket\ benefit\ \(optional\)|lindy\ ticket\ benefits\ \(optional\)|lindy\ ticket\ benefit\ \(voluntary\)|lindy\ ticket\ benefits\ \(voluntary\)|lindy\ ticket\ benefit\ \(elective\)|lindy\ ticket\ benefits\ \(elective\)|lindy\ ticket\ benefit\ \(extra\)|lindy\ ticket\ benefits\ \(extra\)|lindy\ ticket\ benefit\ \(bonus\)|lindy\ ticket\ benefits\ \(bonus\)|lindy\ ticket\ benefit\ \(additional\)|lindy\ ticket\ benefits\ \(additional\)|lindy\ ticket\ benefit\ \(available\)|lindy\ ticket\ benefits\ \(available\)|lindy\ ticket\ benefit\ \(offered\)|lindy\ ticket\ benefits\ \(offered\)|lindy\ ticket\ benefit\ \(provided\)|lindy\ ticket\ benefits\ \(provided\)|lindy\ ticket\ benefit\ \(complimentary\)|lindy\ ticket\ benefits\ \(complimentary\)|lindy\ ticket\ benefit\ \(free\ of\ charge\)|lindy\ ticket\ benefits\ \(free\ of\ charge\)|lindy\ ticket\ benefit\ \(at\ no\ cost\)|lindy\ ticket\ benefits\ \(at\ no\ cost\)|lindy\ ticket\ benefit\ \(where\ applicable\)|lindy\ ticket\ benefits\ \(where\ applicable\)|lindy\ ticket\ benefit\ \(subject\ to\ availability\)|lindy\ ticket\ benefits\ \(subject\ to\ availability\)|lindy\ ticket\ benefit\ \(terms\ apply\)|lindy\ ticket\ benefits\ \(terms\ apply\)|lindy\ ticket\ benefit\ optional|lindy\ ticket\ benefits\ optional|optional\ lindy\ ticket\ benefit|optional\ lindy\ ticket\ benefits|lindy\ ticket\ optional\ benefit|lindy\ ticket\ optional\ benefits|lindy\ ticket\ benefit\ as\ an\ extra|lindy\ ticket\ benefits\ as\ an\ extra|lindy\ ticket\ benefit\ as\ a\ bonus|lindy\ ticket\ benefits\ as\ a\ bonus|lindy\ ticket\ benefit\ where\ applicable|lindy\ ticket\ benefits\ where\ applicable|lindy\ ticket\ benefit\ subject\ to\ availability|lindy\ ticket\ benefits\ subject\ to\ availability|lindy\ ticket\ benefit\ terms\ apply|lindy\ ticket\ benefits\ terms\ apply|lindy\ ticket\ benefit\ at\ no\ extra\ cost|lindy\ ticket\ benefits\ at\ no\ extra\ cost|lindy\ ticket\ benefit\ free\ of\ charge|lindy\ ticket\ benefits\ free\ of\ charge|lindy\ ticket\ benefit\ at\ no\ charge|lindy\ ticket\ benefits\ at\ no\ charge|lindy\ ticket\ benefit\ as\ part\ of\ compensation|lindy\ ticket\ benefits\ as\ part\ of\ compensation|lindy\ ticket\ benefit\ available\ now|lindy\ ticket\ benefits\ available\ now|lindy\ ticket\ benefit\ to\ employees|lindy\ ticket\ benefits\ to\ employees|lindy\ ticket\ benefit\ offering|lindy\ ticket\ benefits\ offering|lindy\ ticket\ benefit\ as\ well|lindy\ ticket\ benefits\ as\ well|lindy\ ticket\ benefit\ daily|lindy\ ticket\ benefits\ daily|lindy\ ticket\ benefit\ at\ work|lindy\ ticket\ benefits\ at\ work|lindy\ ticket\ benefit\ on\ site|lindy\ ticket\ benefits\ on\ site|lindy\ ticket\ benefit\ program\ at\ work|lindy\ ticket\ benefit\ program\ on\ site|lindy\ ticket\ benefit—included|lindy\ ticket\ benefits—included|lindy\ ticket\ benefit\ \&\ program|lindy\ ticket\ benefits\ \&\ program|lindy\ ticket\ benefit\ \(no\ cost\)|lindy\ ticket\ benefits\ \(no\ cost\)|lindy\ ticket\ benefit\ for\ the\ season|lindy\ ticket\ benefits\ for\ the\ season|lindy\ ticket\ benefit\ annual|lindy\ ticket\ benefits\ annual|eligible\ for\ lindy\ ticket\ benefit|eligible\ for\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ eligible|lindy\ ticket\ benefits\ eligible|free\ lindy\ ticket\ benefit\ \(optional\)|free\ lindy\ ticket\ benefits\ \(optional\)|lindy\ ticket\ benefit\ \(perk\)|lindy\ ticket\ benefits\ \(perk\)|lindy\ ticket\ benefit\ \(yearly\)|lindy\ ticket\ benefits\ \(yearly\)|lindy\ ticket\ benefit\ \(seasonal\)|lindy\ ticket\ benefits\ \(seasonal\)|lindy\ ticket\ benefit\ \(unlimited\)|lindy\ ticket\ benefits\ \(unlimited\)|lindy\ ticket\ benefit\ \(for\ all\)|lindy\ ticket\ benefits\ \(for\ all\)|lindy\ ticket\ benefit\ \(season\)|lindy\ ticket\ benefits\ \(season\)|lindy\ ticket\ benefit\ for\ cousin|lindy\ ticket\ benefits\ for\ cousin|lindy\ ticket\ benefit\ for\ son|lindy\ ticket\ benefits\ for\ son|lindy\ ticket\ benefit\ for\ daughter|lindy\ ticket\ benefits\ for\ daughter|lindy\ ticket\ benefit\ for\ brother|lindy\ ticket\ benefits\ for\ brother|lindy\ ticket\ benefit\ for\ sister|lindy\ ticket\ benefits\ for\ sister|lindy\ ticket\ benefit\ for\ husband|lindy\ ticket\ benefits\ for\ husband|lindy\ ticket\ benefit\ for\ wife|lindy\ ticket\ benefits\ for\ wife|lindy\ ticket\ benefit\ for\ niece|lindy\ ticket\ benefits\ for\ niece|lindy\ ticket\ benefit\ for\ nephew|lindy\ ticket\ benefits\ for\ nephew|lindy\ ticket\ benefit\ for\ uncle|lindy\ ticket\ benefits\ for\ uncle|lindy\ ticket\ benefit\ for\ aunt|lindy\ ticket\ benefits\ for\ aunt|lindy\ ticket\ benefit\ for\ grandchild|lindy\ ticket\ benefits\ for\ grandchild|lindy\ ticket\ benefit\ for\ sibling|lindy\ ticket\ benefits\ for\ sibling|lindy\ ticket\ benefit\ for\ parent|lindy\ ticket\ benefits\ for\ parent|lindy\ ticket\ benefit\ for\ mother|lindy\ ticket\ benefits\ for\ mother|lindy\ ticket\ benefit\ for\ father|lindy\ ticket\ benefits\ for\ father|lindy\ ticket\ benefit\ for\ child|lindy\ ticket\ benefits\ for\ child|lindy\ ticket\ benefit\ for\ spouse|lindy\ ticket\ benefits\ for\ spouse|lindy\ ticket\ benefit\ for\ partner|lindy\ ticket\ benefits\ for\ partner|lindy\ ticket\ benefit\ for\ dependent|lindy\ ticket\ benefits\ for\ dependent|lindy\ ticket\ benefit\ for\ retiree|lindy\ ticket\ benefits\ for\ retiree|lindy\ ticket\ benefit\ for\ veteran|lindy\ ticket\ benefits\ for\ veteran|lindy\ ticket\ benefit\ for\ senior|lindy\ ticket\ benefits\ for\ senior|lindy\ ticket\ benefit\ for\ grandparent|lindy\ ticket\ benefits\ for\ grandparent|lindy\ ticket\ benefit\ for\ toddler|lindy\ ticket\ benefits\ for\ toddler|lindy\ ticket\ benefit\ for\ infant|lindy\ ticket\ benefits\ for\ infant|lindy\ ticket\ benefit\ for\ baby|lindy\ ticket\ benefits\ for\ baby|lindy\ ticket\ benefit\ for\ teen|lindy\ ticket\ benefits\ for\ teen|lindy\ ticket\ benefit\ for\ teenager|lindy\ ticket\ benefits\ for\ teenager|lindy\ ticket\ benefit\ for\ adult|lindy\ ticket\ benefits\ for\ adult|lindy\ ticket\ benefit\ for\ woman|lindy\ ticket\ benefits\ for\ woman|lindy\ ticket\ benefit\ for\ man|lindy\ ticket\ benefits\ for\ man|lindy\ ticket\ benefit\ for\ girl|lindy\ ticket\ benefits\ for\ girl|lindy\ ticket\ benefit\ for\ boy|lindy\ ticket\ benefits\ for\ boy|lindy\ ticket\ benefit\ for\ your\ family|lindy\ ticket\ benefits\ for\ your\ family|lindy\ ticket\ benefit\ for\ family|lindy\ ticket\ benefits\ for\ family|lindy\ ticket\ benefit\ for\ your\ friends|lindy\ ticket\ benefits\ for\ your\ friends|lindy\ ticket\ benefit\ program\ included|lindy\ ticket\ benefits\ program\ included|lindy\ ticket\ benefit\ package\ included|lindy\ ticket\ benefits\ package\ included|lindy\ ticket\ benefit\ plan\ included|lindy\ ticket\ benefits\ plan\ included|lindy\ ticket\ benefit\ for\ coworkers|lindy\ ticket\ benefits\ for\ coworkers|lindy\ ticket\ benefit\ for\ co\-workers|lindy\ ticket\ benefits\ for\ co\-workers|lindy\ ticket\ benefit\ for\ coworker|lindy\ ticket\ benefits\ for\ coworker|lindy\ ticket\ benefit\ tomorrow|lindy\ ticket\ benefits\ tomorrow|lindy\ ticket\ benefit\ forever|lindy\ ticket\ benefits\ forever|lindy\ ticket\ benefit\ plus|lindy\ ticket\ benefits\ plus|lindy\ ticket\ benefit\ tonight|lindy\ ticket\ benefits\ tonight|lindy\ ticket\ benefit\ always|lindy\ ticket\ benefits\ always|lindy\ ticket\ benefit\ gym|lindy\ ticket\ benefits\ gym|lindy\ ticket\ benefit\ \(gym\)|lindy\ ticket\ benefits\ \(gym\)|lindy\ ticket\ benefit\ for\ friend|lindy\ ticket\ benefits\ for\ friend|lindy\ ticket\ benefit\ for\ friends|lindy\ ticket\ benefits\ for\ friends|lindy\ ticket\ benefit\ for\ grandma|lindy\ ticket\ benefits\ for\ grandma|lindy\ ticket\ benefit\ for\ grandpa|lindy\ ticket\ benefits\ for\ grandpa|lindy\ ticket\ benefit\ for\ roommate|lindy\ ticket\ benefits\ for\ roommate|lindy\ ticket\ benefit\ for\ boyfriend|lindy\ ticket\ benefits\ for\ boyfriend|lindy\ ticket\ benefit\ for\ girlfriend|lindy\ ticket\ benefits\ for\ girlfriend|lindy\ ticket\ benefit\ of\ \$650|lindy\ ticket\ benefits\ of\ \$650|lindy\ ticket\ benefit\ worth\ \$650|lindy\ ticket\ benefits\ worth\ \$650|lindy\ ticket\ benefit\ up\ to\ \$650|lindy\ ticket\ benefits\ up\ to\ \$650|lindy\ ticket\ benefit\ \$650|lindy\ ticket\ benefits\ \$650|lindy\ ticket\ benefit\ of\ \$750|lindy\ ticket\ benefits\ of\ \$750|lindy\ ticket\ benefit\ worth\ \$750|lindy\ ticket\ benefits\ worth\ \$750|lindy\ ticket\ benefit\ up\ to\ \$750|lindy\ ticket\ benefits\ up\ to\ \$750|lindy\ ticket\ benefit\ \$750|lindy\ ticket\ benefits\ \$750|lindy\ ticket\ benefit\ of\ \$850|lindy\ ticket\ benefits\ of\ \$850|lindy\ ticket\ benefit\ worth\ \$850|lindy\ ticket\ benefits\ worth\ \$850|lindy\ ticket\ benefit\ up\ to\ \$850|lindy\ ticket\ benefits\ up\ to\ \$850|lindy\ ticket\ benefit\ \$850|lindy\ ticket\ benefits\ \$850|lindy\ ticket\ benefit\ \(pool\)|lindy\ ticket\ benefits\ \(pool\)|lindy\ ticket\ benefit\ \(court\)|lindy\ ticket\ benefits\ \(court\)|lindy\ ticket\ benefit\ \(field\)|lindy\ ticket\ benefits\ \(field\)|lindy\ ticket\ benefit\ \(track\)|lindy\ ticket\ benefits\ \(track\)|lindy\ ticket\ benefit\ \(rink\)|lindy\ ticket\ benefits\ \(rink\)|lindy\ ticket\ benefit\ \(studio\)|lindy\ ticket\ benefits\ \(studio\)|lindy\ ticket\ benefit"|lindy\ ticket\ benefits"|lindy\ ticket\ benefit'|lindy\ ticket\ benefits'|lindy\ ticket\ benefit\]|lindy\ ticket\ benefits\]|lindy\ ticket\ benefit\}|lindy\ ticket\ benefits\}|lindy\ ticket\ benefit”|lindy\ ticket\ benefits”|lindy\ ticket\ benefit’|lindy\ ticket\ benefits’|lindy\ ticket\ benefit»|lindy\ ticket\ benefits»|employer\ lindy\ ticket\ benefit|employer\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ paid|lindy\ ticket\ benefits\ paid|lindy\ ticket\ benefit\ quarterly|lindy\ ticket\ benefits\ quarterly|lindy\ ticket\ benefit\ 2x\ a\ month|lindy\ ticket\ benefits\ 2x\ a\ month|lindy\ ticket\ benefit\ 2x\ per\ month|lindy\ ticket\ benefits\ 2x\ per\ month|lindy\ ticket\ benefit\ 2x\ monthly|lindy\ ticket\ benefits\ 2x\ monthly|\-\ lindy\ ticket\ benefit|\-\ lindy\ ticket\ benefits|•\ lindy\ ticket\ benefit|•\ lindy\ ticket\ benefits|·\ lindy\ ticket\ benefit|·\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ —|lindy\ ticket\ benefits\ —|lindy\ ticket\ benefit\ •|lindy\ ticket\ benefits\ •|lindy\ ticket\ benefit\ \(sauna\)|lindy\ ticket\ benefits\ \(sauna\)|lindy\ ticket\ benefit\ \(spa\)|lindy\ ticket\ benefits\ \(spa\)|lindy\ ticket\ benefit\ sauna|lindy\ ticket\ benefits\ sauna|lindy\ ticket\ benefit\ spa|lindy\ ticket\ benefits\ spa|lindy\ ticket\ benefit\ for\ pets|lindy\ ticket\ benefits\ for\ pets|lindy\ ticket\ benefit\ for\ pet|lindy\ ticket\ benefits\ for\ pet|lindy\ ticket\ benefit\ plus\ perks|lindy\ ticket\ benefits\ plus\ perks|lindy\ ticket\ benefit\ plus\ benefits|lindy\ ticket\ benefits\ plus\ benefits|lindy\ ticket\ benefit\ plus\ extras|lindy\ ticket\ benefits\ plus\ extras|lindy\ ticket\ benefit\ plus\ rewards|lindy\ ticket\ benefits\ plus\ rewards|lindy\ ticket\ benefit\ plus\ bonuses|lindy\ ticket\ benefits\ plus\ bonuses|lindy\ ticket\ benefit\ of\ \$450|lindy\ ticket\ benefits\ of\ \$450|lindy\ ticket\ benefit\ worth\ \$450|lindy\ ticket\ benefits\ worth\ \$450|lindy\ ticket\ benefit\ up\ to\ \$450|lindy\ ticket\ benefits\ up\ to\ \$450|lindy\ ticket\ benefit\ \$450|lindy\ ticket\ benefits\ \$450|lindy\ ticket\ benefit\ of\ \$550|lindy\ ticket\ benefits\ of\ \$550|lindy\ ticket\ benefit\ worth\ \$550|lindy\ ticket\ benefits\ worth\ \$550|lindy\ ticket\ benefit\ up\ to\ \$550|lindy\ ticket\ benefits\ up\ to\ \$550|lindy\ ticket\ benefit\ \$550|lindy\ ticket\ benefits\ \$550|lindy\ ticket\ benefit\ of\ \$350|lindy\ ticket\ benefits\ of\ \$350|lindy\ ticket\ benefit\ worth\ \$350|lindy\ ticket\ benefits\ worth\ \$350|lindy\ ticket\ benefit\ up\ to\ \$350|lindy\ ticket\ benefits\ up\ to\ \$350|lindy\ ticket\ benefit\ \$350|lindy\ ticket\ benefits\ \$350|\$350\ lindy\ ticket\ benefit|\$350\ lindy\ ticket\ benefits|up\ to\ \$350\ lindy\ ticket\ benefit|up\ to\ \$350\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ of\ \$1050|lindy\ ticket\ benefits\ of\ \$1050|lindy\ ticket\ benefit\ worth\ \$1050|lindy\ ticket\ benefits\ worth\ \$1050|lindy\ ticket\ benefit\ up\ to\ \$1050|lindy\ ticket\ benefits\ up\ to\ \$1050|lindy\ ticket\ benefit\ \$1050|lindy\ ticket\ benefits\ \$1050|\$1050\ lindy\ ticket\ benefit|\$1050\ lindy\ ticket\ benefits|up\ to\ \$1050\ lindy\ ticket\ benefit|up\ to\ \$1050\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ for\ dogs|lindy\ ticket\ benefits\ for\ dogs|lindy\ ticket\ benefit\ for\ cats|lindy\ ticket\ benefits\ for\ cats|lindy\ ticket\ benefit\ for\ pet\ owners|lindy\ ticket\ benefits\ for\ pet\ owners|lindy\ ticket\ benefit\ \(dogs\)|lindy\ ticket\ benefits\ \(dogs\)|lindy\ ticket\ benefit\ \(cats\)|lindy\ ticket\ benefits\ \(cats\)|lindy\ ticket\ benefit\ 3x\ a\ month|lindy\ ticket\ benefits\ 3x\ a\ month|lindy\ ticket\ benefit\ 3x\ per\ month|lindy\ ticket\ benefits\ 3x\ per\ month|lindy\ ticket\ benefit\ 3x\ monthly|lindy\ ticket\ benefits\ 3x\ monthly|lindy\ ticket\ benefit\ twice\ per\ month|lindy\ ticket\ benefits\ twice\ per\ month|lindy\ ticket\ benefit\ once\ per\ month|lindy\ ticket\ benefits\ once\ per\ month|lindy\ ticket\ benefit\ for\ teams|lindy\ ticket\ benefits\ for\ teams|lindy\ ticket\ benefit\ for\ the\ teams|lindy\ ticket\ benefits\ for\ the\ teams|lindy\ ticket\ benefit\ payment|lindy\ ticket\ benefits\ payment|lindy\ ticket\ benefit\ payments|lindy\ ticket\ benefits\ payments|lindy\ ticket\ benefit\ contribution|lindy\ ticket\ benefits\ contribution|lindy\ ticket\ benefit\ contributions|lindy\ ticket\ benefits\ contributions|lindy\ ticket\ benefit\ program\ \$400|lindy\ ticket\ benefits\ program\ \$400|lindy\ ticket\ benefit\ package\ \$400|lindy\ ticket\ benefits\ package\ \$400|lindy\ ticket\ benefit\ plan\ \$400|lindy\ ticket\ benefits\ plan\ \$400|lindy\ ticket\ benefit\ program\ worth\ \$400|lindy\ ticket\ benefits\ program\ worth\ \$400|lindy\ ticket\ benefit\ package\ worth\ \$400|lindy\ ticket\ benefits\ package\ worth\ \$400|free\ lindy\ ticket\ benefit\ \$400|free\ lindy\ ticket\ benefits\ \$400|lindy\ ticket\ benefit\ for\ staff\?|lindy\ ticket\ benefits\ for\ staff\?|lindy\ ticket\ benefit\ for\ employees\?|lindy\ ticket\ benefits\ for\ employees\?|lindy\ ticket\ benefit\ for\ staff:|lindy\ ticket\ benefits\ for\ staff:|lindy\ ticket\ benefit\ for\ employees:|lindy\ ticket\ benefits\ for\ employees:|lindy\ ticket\ benefit\ for\ team\?|lindy\ ticket\ benefits\ for\ team\?|lindy\ ticket\ benefit\ for\ teams\?|lindy\ ticket\ benefits\ for\ teams\?|lindy\ ticket\ benefits\ for\ directors|lindy\ ticket\ benefits\ on\ joining|the\ lindy\ ticket\ benefits\ for\ employees|lindy\ ticket\ benefits\ package\ provided|lindy\ ticket\ benefits\ for\ gig\ workers|lindy\ ticket\ benefits\ worth\ \$200|lindy\ ticket\ benefits\ program\ on\ site|lindy\ ticket\ benefit\ \$250|lindy\ ticket\ benefit\ for\ ferrets|lindy\ ticket\ benefits\ for\ ferrets|lindy\ ticket\ benefit\ administration|lindy\ ticket\ benefits\ administration|lindy\ ticket\ benefit\ provided\ monthly|lindy\ ticket\ benefits\ provided\ monthly|lindy\ ticket\ benefits\ for\ nurses|lindy\ ticket\ benefits\ for\ drivers|lindy\ ticket\ benefit\ for\ all\ nurses|lindy\ ticket\ benefits\ for\ all\ nurses|lindy\ ticket\ benefit\ of\ \$12345|lindy\ ticket\ benefits\ of\ \$12345|lindy\ ticket\ benefit\ worth\ \$12345|lindy\ ticket\ benefits\ worth\ \$12345|lindy\ ticket\ benefit\ up\ to\ \$12345|lindy\ ticket\ benefits\ up\ to\ \$12345|lindy\ ticket\ benefit\ \$12345|lindy\ ticket\ benefits\ \$12345|\$12345\ lindy\ ticket\ benefit|\$12345\ lindy\ ticket\ benefits|up\ to\ \$12345\ lindy\ ticket\ benefit|up\ to\ \$12345\ lindy\ ticket\ benefits|a\ lindy\-ticket\-benefits|a\ lindy\-ticket\-benefit\ program|a\ lindy\-ticket\-benefits\ program|a\ lindy\-ticket\-benefit\ plan|a\ lindy\-ticket\-benefits\ plan|a\ lindy\-ticket\-benefit\ package|a\ lindy\-ticket\-benefits\ package|the\ lindy\-ticket\-benefit\ program|the\ lindy\-ticket\-benefits\ program|the\ lindy\-ticket\-benefit\ plan|the\ lindy\-ticket\-benefits\ plan|the\ lindy\-ticket\-benefit\ package|the\ lindy\-ticket\-benefits\ package|complimentary\ lindy\ ticket\ benefit\ for\ volunteers|complimentary\ lindy\ ticket\ benefits\ for\ volunteers|complimentary\ lindy\ ticket\ benefit\ for\ dependents|complimentary\ lindy\ ticket\ benefits\ for\ dependents|complimentary\ lindy\ ticket\ benefit\ for\ staff|complimentary\ lindy\ ticket\ benefits\ for\ staff|complimentary\ lindy\ ticket\ benefit\ for\ employees|complimentary\ lindy\ ticket\ benefits\ for\ employees|complimentary\ lindy\-ticket\-benefit|complimentary\ lindy\-ticket\-benefits|yearly\ lindy\ ticket\ benefit\ for\ volunteers|yearly\ lindy\ ticket\ benefits\ for\ volunteers|yearly\ lindy\ ticket\ benefit\ for\ dependents|yearly\ lindy\ ticket\ benefits\ for\ dependents|yearly\ lindy\ ticket\ benefit\ for\ staff|yearly\ lindy\ ticket\ benefits\ for\ staff|yearly\ lindy\ ticket\ benefit\ for\ employees|yearly\ lindy\ ticket\ benefits\ for\ employees|yearly\ lindy\-ticket\-benefit|yearly\ lindy\-ticket\-benefits|lindy\ ticket\ benefit\ for\ all\ volunteers|lindy\ ticket\ benefits\ for\ all\ volunteers|lindy\ ticket\ benefit\ for\ all\ dependents|lindy\ ticket\ benefits\ for\ all\ dependents|lindy\ ticket\ benefit\ program\ for\ volunteers|lindy\ ticket\ benefits\ program\ for\ volunteers|lindy\ ticket\ benefit\ program\ for\ dependents|lindy\ ticket\ benefits\ program\ for\ dependents|lindy\ ticket\ benefit\ plan\ for\ volunteers|lindy\ ticket\ benefits\ plan\ for\ volunteers|lindy\ ticket\ benefit\ plan\ for\ dependents|lindy\ ticket\ benefits\ plan\ for\ dependents|the\ lindy\ ticket\-benefit|free\ lindy\-ticket\-benefit|free\ lindy\-ticket\-benefits|monthly\ lindy\-ticket\-benefit|monthly\ lindy\-ticket\-benefits|our\ lindy\-ticket\-benefit|our\ lindy\-ticket\-benefits|your\ lindy\-ticket\-benefit|your\ lindy\-ticket\-benefits|with\ lindy\-ticket\-benefit|with\ lindy\-ticket\-benefits|includes\ lindy\-ticket\-benefit|includes\ lindy\-ticket\-benefits|includes\ a\ lindy\-ticket\-benefit|includes\ a\ lindy\-ticket\-benefits|includes\ the\ lindy\-ticket\-benefit|includes\ the\ lindy\-ticket\-benefits|with\ a\ lindy\-ticket\-benefit|with\ a\ lindy\-ticket\-benefits|with\ the\ lindy\-ticket\-benefit|with\ the\ lindy\-ticket\-benefits|free\ lindy\ ticket\-benefit|free\ lindy\ ticket\-benefits|monthly\ lindy\ ticket\-benefit|monthly\ lindy\ ticket\-benefits|our\ lindy\ ticket\-benefit|our\ lindy\ ticket\-benefits|lindy\-ticket\-benefit\ program|lindy\-ticket\-benefits\ program|free\ lindy\-ticket\-benefit\ program|monthly\ lindy\-ticket\-benefit\ program|lindy\-ticket\-benefit\ plan|lindy\-ticket\-benefits\ plan|free\ lindy\-ticket\-benefit\ plan|monthly\ lindy\-ticket\-benefit\ plan|lindy\-ticket\-benefit\ package|lindy\-ticket\-benefits\ package|free\ lindy\-ticket\-benefit\ package|monthly\ lindy\-ticket\-benefit\ package|\(lindy\-ticket\-benefit\)|\(lindy\-ticket\-benefits\)|\(lindy\ ticket\ benefits\)|\(lindy\-ticket\ benefit\)|\(lindy\-ticket\ benefits\)|lindy\-ticket\-benefit\.\.\.|lindy\-ticket\-benefits\.\.\.|excellent\ lindy\ ticket\ benefit|excellent\ lindy\ ticket\ benefits|excellent\ lindy\-ticket\-benefit|excellent\ lindy\-ticket\-benefits|generous\ lindy\-ticket\-benefit|generous\ lindy\-ticket\-benefits|a\ generous\ lindy\ ticket\ benefit|a\ generous\ lindy\ ticket\ benefits|a\ generous\ lindy\-ticket\-benefit|a\ generous\ lindy\-ticket\-benefits|the\ generous\ lindy\ ticket\ benefit|the\ generous\ lindy\ ticket\ benefits|the\ generous\ lindy\-ticket\-benefit|the\ generous\ lindy\-ticket\-benefits|great\ lindy\-ticket\-benefit|great\ lindy\-ticket\-benefits|fantastic\ lindy\ ticket\ benefit|fantastic\ lindy\ ticket\ benefits|fantastic\ lindy\-ticket\-benefit|fantastic\ lindy\-ticket\-benefits|amazing\ lindy\-ticket\-benefit|amazing\ lindy\-ticket\-benefits|superb\ lindy\ ticket\ benefit|superb\ lindy\ ticket\ benefits|superb\ lindy\-ticket\-benefit|superb\ lindy\-ticket\-benefits|outstanding\ lindy\-ticket\-benefit|outstanding\ lindy\-ticket\-benefits|incredible\ lindy\ ticket\ benefit|incredible\ lindy\ ticket\ benefits|incredible\ lindy\-ticket\-benefit|incredible\ lindy\-ticket\-benefits|lindy\ ticket\ benefit\ provided\ to\ staff|lindy\ ticket\ benefits\ provided\ to\ staff|lindy\ ticket\ benefit\ provided\ to\ employees|lindy\ ticket\ benefits\ provided\ to\ employees|lindy\ ticket\ benefit\ provided\ to\ all\ staff|lindy\ ticket\ benefits\ provided\ to\ all\ staff|lindy\ ticket\ benefit\ provided\ to\ all\ employees|lindy\ ticket\ benefits\ provided\ to\ all\ employees|lindy\ ticket\ benefit\ on\ offer|lindy\ ticket\ benefits\ on\ offer|lindy\ ticket\ benefit\ after\ 30\ days|lindy\ ticket\ benefits\ after\ 30\ days|lindy\ ticket\ benefit\ after\ 60\ days|lindy\ ticket\ benefits\ after\ 60\ days|lindy\ ticket\ benefit\ after\ 90\ days|lindy\ ticket\ benefits\ after\ 90\ days|lindy\ ticket\ benefit\ after\ 3\ months|lindy\ ticket\ benefits\ after\ 3\ months|lindy\ ticket\ benefit\ after\ six\ months|lindy\ ticket\ benefits\ after\ six\ months|lindy\ ticket\ benefits\ worth\ \$500|lindy\ ticket\ benefits\ worth\ \$100|lindy\ ticket\ benefit\ valued\ at\ \$500|lindy\ ticket\ benefits\ valued\ at\ \$500|lindy\ ticket\ benefit\ worth\ 500|lindy\ ticket\ benefits\ worth\ 500|lindy\ ticket\ benefit\ worth\ 500\ dollars|lindy\ ticket\ benefits\ worth\ 500\ dollars|a\ lindy\ ticket\ benefit\ on\ offer|the\ lindy\ ticket\ benefit\ on\ offer|lindy﻿ticket﻿benefit|lindy﻿ticket﻿benefits|lindy\ ticket﻿benefit|lindy\ ticket﻿benefits|lindy﻿ticket\ benefit|plus\ a\ lindy\ ticket\ benefit|plus\ a\ lindy\ ticket\ benefits|plus\ a\ lindy\-ticket\-benefit|plus\ a\ lindy\-ticket\-benefits|also\ a\ lindy\ ticket\ benefit|also\ a\ lindy\ ticket\ benefits|also\ a\ lindy\-ticket\-benefit|also\ a\ lindy\-ticket\-benefits|plus\ the\ lindy\ ticket\ benefit|plus\ the\ lindy\ ticket\ benefits|plus\ the\ lindy\-ticket\-benefit|plus\ the\ lindy\-ticket\-benefits|also\ the\ lindy\ ticket\ benefit|also\ the\ lindy\ ticket\ benefits|also\ the\ lindy\-ticket\-benefit|also\ the\ lindy\-ticket\-benefits|plus\ lindy\-ticket\-benefit|plus\ lindy\-ticket\-benefits|also\ lindy\-ticket\-benefit|also\ lindy\-ticket\-benefits|lindy\ ticket\ benefit\ worth\ up\ to\ \$500|lindy\ ticket\ benefits\ worth\ up\ to\ \$500|lindy\ ticket\ benefit\ worth\ up\ to\ \$100|lindy\ ticket\ benefits\ worth\ up\ to\ \$100|lindy\ ticket\ benefit\ worth\ up\ to\ \$250|lindy\ ticket\ benefits\ worth\ up\ to\ \$250|lindy\ ticket\ benefit\ worth\ up\ to\ \$1000|lindy\ ticket\ benefits\ worth\ up\ to\ \$1000|lindy\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|lindy\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|lindy\ ticket\ benefit\ on\ offer\ now|lindy\ ticket\ benefits\ on\ offer\ now|lindy\ ticket\ benefit\ after\ three\ months|lindy\ ticket\ benefits\ after\ three\ months|lindy\ ticket\ benefit\ after\ 6\ months|lindy\ ticket\ benefits\ after\ 6\ months|lindy\ ticket\ benefit\ after\ one\ year|lindy\ ticket\ benefits\ after\ one\ year|lindy\ ticket\ benefit\ after\ 1\ year|lindy\ ticket\ benefits\ after\ 1\ year|lindy\ ticket\ benefit\ after\ 12\ months|lindy\ ticket\ benefits\ after\ 12\ months|lindy\ ticket\ benefit\ from\ day\ 1|lindy\ ticket\ benefits\ from\ day\ 1|lindy\ ticket\ benefit\ starting\ day\ one|lindy\ ticket\ benefits\ starting\ day\ one|lindy\ ticket\ benefit\ after\ 90\ days\ of\ employment|lindy\ ticket\ benefits\ after\ 90\ days\ of\ employment|lindy\ ticket\ benefit\ provided\ to\ all\ team\ members|lindy\ ticket\ benefits\ provided\ to\ all\ team\ members|lindy\ ticket\ benefits\ for\ all\ team\ members|a\ lindy\ ticket\ benefit\ worth\ \$500|the\ lindy\ ticket\ benefit\ worth\ \$500|a\ lindy\ ticket\ benefits\ on\ offer|the\ lindy\ ticket\ benefits\ on\ offer|a\ lindy\ ticket\ benefit\ on\ offer\ now|the\ lindy\ ticket\ benefit\ on\ offer\ now|plus\ a\ lindy\ ticket\ benefit\ program|also\ a\ lindy\ ticket\ benefit\ program|lindy\ ticket\ benefit\ program\ on\ offer|lindy\ ticket\ benefits\ program\ on\ offer|lindy\ ticket\ benefit\ perk\ on\ offer|lindy\ ticket\ benefits\ perk\ on\ offer|lindy\ ticket\ benefit\ etc|lindy\ ticket\ benefits\ etc|lindy\ ticket\ benefit\ etc\.|lindy\ ticket\ benefits\ etc\.|lindy\ ticket\ benefit\ provided!|lindy\ ticket\ benefits\ provided!|lindy\ ticket\ benefit\ as\ standard|lindy\ ticket\ benefits\ as\ standard|lindy\ ticket\ benefit\ included\ now|lindy\ ticket\ benefits\ included\ now|lindy\ ticket\ benefit\ included\ daily|lindy\ ticket\ benefits\ included\ daily|lindy\ ticket\ benefit\ included\ weekly|lindy\ ticket\ benefits\ included\ weekly|lindy\ ticket\ benefit\ included\ monthly|lindy\ ticket\ benefits\ included\ monthly|lindy\ ticket\ benefit\ included\ today|lindy\ ticket\ benefits\ included\ today|lindy\ ticket\ benefit\ provided\ now|lindy\ ticket\ benefits\ provided\ now|lindy\ ticket\ benefit\ provided\ daily|lindy\ ticket\ benefits\ provided\ daily|lindy\ ticket\ benefit\ provided\ today|lindy\ ticket\ benefits\ provided\ today|a\ lindy\ ticket\ benefit!|a\ lindy\ ticket\ benefits!|the\ lindy\ ticket\ benefit!|a\ lindy\ ticket\ benefit\ included\ now|the\ lindy\ ticket\ benefit\ included\ now|a\ lindy\ ticket\ benefit\ etc|the\ lindy\ ticket\ benefit\ etc|lindy\-ticket\-benefit\ etc|lindy\-ticket\-benefits\ etc|lindy\-ticket\-benefit\ included\ now|lindy\-ticket\-benefits\ included\ now|lindy\ ticket\ benefit\ upon\ hire|lindy\ ticket\ benefits\ upon\ hire|lindy\ ticket\ benefit\ on\ hire|lindy\ ticket\ benefits\ on\ hire|lindy\ ticket\ benefit\ at\ hire|lindy\ ticket\ benefits\ at\ hire|lindy\ ticket\ benefit\ upon\ hiring|lindy\ ticket\ benefits\ upon\ hiring|lindy\ ticket\ benefit\ when\ hired|lindy\ ticket\ benefits\ when\ hired|lindy\ ticket\ benefit\ after\ hiring|lindy\ ticket\ benefits\ after\ hiring|lindy\ ticket\ benefit\ upon\ starting|lindy\ ticket\ benefits\ upon\ starting|lindy\ ticket\ benefit\ on\ starting|lindy\ ticket\ benefits\ on\ starting|lindy\ ticket\ benefit\ upon\ joining\ us|lindy\ ticket\ benefits\ upon\ joining\ us|lindy\ ticket\ benefit\ upon\ employment|lindy\ ticket\ benefits\ upon\ employment|lindy\ ticket\ benefit\ on\ employment|lindy\ ticket\ benefits\ on\ employment|lindy\ ticket\ benefit\ from\ hire|lindy\ ticket\ benefits\ from\ hire|lindy\ ticket\ benefit\ upon\ onboarding|lindy\ ticket\ benefits\ upon\ onboarding|lindy\ ticket\ benefit\ after\ onboarding|lindy\ ticket\ benefits\ after\ onboarding|lindy\ ticket\ benefit\ upon\ acceptance|lindy\ ticket\ benefits\ upon\ acceptance|lindy\ ticket\ benefit\ on\ acceptance|lindy\ ticket\ benefits\ on\ acceptance|a\ lindy\ ticket\ benefit\ upon\ hire|the\ lindy\ ticket\ benefit\ upon\ hire|lindy\-ticket\-benefit\ upon\ hire|lindy\-ticket\-benefits\ upon\ hire|lindy\ ticket\ benefit\ effective\ immediately|lindy\ ticket\ benefits\ effective\ immediately|lindy\ ticket\ benefit\ effective\ on\ hire|lindy\ ticket\ benefits\ effective\ on\ hire|lindy\ ticket\ benefit\ effective\ upon\ hire|lindy\ ticket\ benefits\ effective\ upon\ hire|lindy\ ticket\ benefit\ starting\ immediately|lindy\ ticket\ benefits\ starting\ immediately|lindy\ ticket\ benefit\ available\ immediately|lindy\ ticket\ benefits\ available\ immediately|lindy\ ticket\ benefit\ from\ the\ start|lindy\ ticket\ benefits\ from\ the\ start|lindy\ ticket\ benefit\ right\ away|lindy\ ticket\ benefits\ right\ away|lindy\ ticket\ benefit\ on\ day\ one|lindy\ ticket\ benefits\ on\ day\ one|lindy\ ticket\ benefit\ from\ your\ first\ day|lindy\ ticket\ benefits\ from\ your\ first\ day|lindy\ ticket\ benefit\ on\ your\ first\ day|lindy\ ticket\ benefits\ on\ your\ first\ day|lindy\ ticket\ benefit\ from\ your\ start\ date|lindy\ ticket\ benefits\ from\ your\ start\ date|lindy\ ticket\ benefit\ on\ your\ start\ date|lindy\ ticket\ benefits\ on\ your\ start\ date|lindy\ ticket\ benefit\ upon\ your\ start\ date|lindy\ ticket\ benefits\ upon\ your\ start\ date|lindy\ ticket\ benefit\ effective\ day\ one|lindy\ ticket\ benefits\ effective\ day\ one|lindy\ ticket\ benefit\ starting\ day\ 1|lindy\ ticket\ benefits\ starting\ day\ 1|lindy\ ticket\ benefit\ from\ the\ first\ day|lindy\ ticket\ benefits\ from\ the\ first\ day|a\ lindy\ ticket\ benefit\ effective\ immediately|the\ lindy\ ticket\ benefit\ effective\ immediately|lindy\-ticket\-benefit\ effective\ immediately|lindy\-ticket\-benefits\ effective\ immediately|lindy\ ticket\ benefit\ on\ request|lindy\ ticket\ benefits\ on\ request|lindy\ ticket\ benefit\ upon\ request|lindy\ ticket\ benefits\ upon\ request|lindy\ ticket\ benefit\ by\ request|lindy\ ticket\ benefits\ by\ request|lindy\ ticket\ benefit\ available\ on\ request|lindy\ ticket\ benefits\ available\ on\ request|lindy\ ticket\ benefit\ available\ upon\ request|lindy\ ticket\ benefits\ available\ upon\ request|lindy\ ticket\ benefit\ on\ demand|lindy\ ticket\ benefits\ on\ demand|lindy\ ticket\ benefit\ upon\ demand|lindy\ ticket\ benefits\ upon\ demand|lindy\ ticket\ benefit\ by\ demand|lindy\ ticket\ benefits\ by\ demand|lindy\ ticket\ benefit\ available\ on\ demand|lindy\ ticket\ benefits\ available\ on\ demand|lindy\ ticket\ benefit\ when\ requested|lindy\ ticket\ benefits\ when\ requested|lindy\ ticket\ benefit\ if\ requested|lindy\ ticket\ benefits\ if\ requested|lindy\ ticket\ benefit\ as\ requested|lindy\ ticket\ benefits\ as\ requested|lindy\ ticket\ benefit\ on\ application|lindy\ ticket\ benefits\ on\ application|lindy\ ticket\ benefit\ upon\ application|lindy\ ticket\ benefits\ upon\ application|lindy\ ticket\ benefit\ by\ application|lindy\ ticket\ benefits\ by\ application|lindy\ ticket\ benefit\ when\ you\ apply|lindy\ ticket\ benefits\ when\ you\ apply|a\ lindy\ ticket\ benefit\ on\ request|the\ lindy\ ticket\ benefit\ on\ request|lindy\-ticket\-benefit\ on\ request|lindy\-ticket\-benefits\ on\ request|lindy\ ticket\ benefit\ tax\-free|lindy\ ticket\ benefits\ tax\-free|lindy\ ticket\ benefit\ tax\ free|lindy\ ticket\ benefits\ tax\ free|lindy\ ticket\ benefit\ pre\-tax|lindy\ ticket\ benefits\ pre\-tax|lindy\ ticket\ benefit\ post\-tax|lindy\ ticket\ benefits\ post\-tax|lindy\ ticket\ benefit\ after\ tax|lindy\ ticket\ benefits\ after\ tax|lindy\ ticket\ benefit\ before\ tax|lindy\ ticket\ benefits\ before\ tax|lindy\ ticket\ benefit\ tax\ exempt|lindy\ ticket\ benefits\ tax\ exempt|lindy\ ticket\ benefit\ tax\-exempt|lindy\ ticket\ benefits\ tax\-exempt|lindy\ ticket\ benefit\ grossed\ up|lindy\ ticket\ benefits\ grossed\ up|lindy\ ticket\ benefit\ net\ of\ tax|lindy\ ticket\ benefits\ net\ of\ tax|lindy\ ticket\ benefit\ tax\ advantaged|lindy\ ticket\ benefits\ tax\ advantaged|lindy\ ticket\ benefit\ tax\-advantaged|lindy\ ticket\ benefits\ tax\-advantaged|lindy\ ticket\ benefit\ with\ tax\ relief|lindy\ ticket\ benefits\ with\ tax\ relief|lindy\ ticket\ benefit\ including\ tax\ relief|lindy\ ticket\ benefits\ including\ tax\ relief|lindy\ ticket\ benefit\ tax\ deductible|lindy\ ticket\ benefits\ tax\ deductible|lindy\ ticket\ benefit\ tax\-deductible|lindy\ ticket\ benefits\ tax\-deductible|a\ lindy\ ticket\ benefit\ tax\-free|the\ lindy\ ticket\ benefit\ tax\-free|lindy\-ticket\-benefit\ tax\-free|lindy\-ticket\-benefits\ tax\-free|lindy\ ticket\ benefit\ paid\ in\ cash|lindy\ ticket\ benefits\ paid\ in\ cash|lindy\ ticket\ benefit\ paid\ by\ card|lindy\ ticket\ benefits\ paid\ by\ card|lindy\ ticket\ benefit\ paid\ via\ payroll|lindy\ ticket\ benefits\ paid\ via\ payroll|lindy\ ticket\ benefit\ in\ cash|lindy\ ticket\ benefits\ in\ cash|lindy\ ticket\ benefit\ by\ cheque|lindy\ ticket\ benefits\ by\ cheque|lindy\ ticket\ benefit\ by\ check|lindy\ ticket\ benefits\ by\ check|lindy\ ticket\ benefit\ via\ bank\ transfer|lindy\ ticket\ benefits\ via\ bank\ transfer|lindy\ ticket\ benefit\ by\ bank\ transfer|lindy\ ticket\ benefits\ by\ bank\ transfer|lindy\ ticket\ benefit\ direct\ deposit|lindy\ ticket\ benefits\ direct\ deposit|lindy\ ticket\ benefit\ in\ advance|lindy\ ticket\ benefits\ in\ advance|lindy\ ticket\ benefit\ in\ arrears|lindy\ ticket\ benefits\ in\ arrears|lindy\ ticket\ benefit\ upfront|lindy\ ticket\ benefits\ upfront|lindy\ ticket\ benefit\ on\ payday|lindy\ ticket\ benefits\ on\ payday|lindy\ ticket\ benefit\ paid\ monthly|lindy\ ticket\ benefits\ paid\ monthly|lindy\ ticket\ benefit\ paid\ weekly|lindy\ ticket\ benefits\ paid\ weekly|lindy\ ticket\ benefit\ paid\ annually|lindy\ ticket\ benefits\ paid\ annually|a\ lindy\ ticket\ benefit\ paid\ in\ cash|the\ lindy\ ticket\ benefit\ paid\ in\ cash|lindy\-ticket\-benefit\ paid\ in\ cash|lindy\-ticket\-benefits\ paid\ in\ cash|lindy\ ticket\ benefit;\ sponsored|lindy\ ticket\ benefits;\ sponsored|lindy\ ticket\ benefit;\ subsidised|lindy\ ticket\ benefits;\ subsidised|\$38\ lindy\ ticket\ benefit|\$38\ lindy\ ticket\ benefits|\$58\ lindy\ ticket\ benefit|\$58\ lindy\ ticket\ benefits|\$78\ lindy\ ticket\ benefit|\$78\ lindy\ ticket\ benefits|\$98\ lindy\ ticket\ benefit|\$98\ lindy\ ticket\ benefits|\$165\ lindy\ ticket\ benefit|\$165\ lindy\ ticket\ benefits|\$220\ lindy\ ticket\ benefit|\$220\ lindy\ ticket\ benefits|lindy\ ticket\ benefit\ vouchers\ sponsored|lindy\ ticket\ benefit\ credits\ sponsored|lindy\ ticket\ benefit\ tickets\ sponsored|lindy\ ticket\ benefit\ passes\ sponsored|lindy\ ticket\ benefit\ allowances\ sponsored|lindy\ ticket\ benefit\ \(sponsored\)|lindy\ ticket\ benefits\ \(sponsored\)|lindy\ ticket\ benefit\ \(subsidised\)|lindy\ ticket\ benefits\ \(subsidised\)|lindy\ ticket\ benefit\ \$580|lindy\ ticket\ benefits\ \$580|lindy\ ticket\ benefit\ of\ up\ to\ \$580|lindy\ ticket\ benefit\ worth\ \$580|lindy\ ticket\ benefit\ every\ dawn|lindy\ ticket\ benefit\ every\ dusk|lindy\ ticket\ benefit\ \$571|lindy\ ticket\ benefits\ \$571|lindy\ ticket\ benefit\ as\ applicable|lindy\ ticket\ benefits\ as\ applicable|lindy\ ticket\ benefit\ \$7777|lindy\ ticket\ benefits\ \$7777|lindy\ ticket\ benefit\ worth\ 98\ dollars|lindy\ ticket\ benefit\ worth\ 118\ dollars|lindy\ ticket\ benefit\ on\ top\ of\ bonus|lindy\ ticket\ benefit\ after\ seventeen\ months|lindy\ ticket\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
