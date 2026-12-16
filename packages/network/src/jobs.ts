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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cesta\ ticket\ benefit|cesta\ ticket\ benefit\ program|cesta\ ticket\ provided\ benefit|cesta\ ticket\ allowance\ benefit|cesta\ ticket\ stipend\ benefit|cesta\ ticket\ coverage\ benefit|cesta\ ticket\ perk\ benefit\ program|cesta\ ticket\ access\ benefit\ program|cesta\ ticket\ benefit\ provided|employee\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ program\ provided|cesta\ ticket\ benefits|cesta\ ticket\ benefit\ included|cesta\ ticket\ benefit\ package|includes\ cesta\ ticket\ benefit|free\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\-program|cesta\-ticket\ benefit\-program|cesta\ ticket\ benefit\ plan|cesta\ ticket\ benefit\ offered|cesta\ ticket\ benefits\ program|cesta\ ticket\-benefit|cesta\-ticket\ benefit|cesta\-ticket\-benefit|cesta\ ticket\-benefit\ program|cesta\ ticket\ benefits\ package|employee\ cesta\ ticket\ benefits|cesta\ ticket\ benefits\ included|cesta\-ticket\ benefits|cesta\ ticket\ benefits\ plan|cesta\ ticket\ benefits\ offered|includes\ cesta\ ticket\ benefits|free\ cesta\ ticket\ benefits|a\ cesta\ ticket\ benefit|the\ cesta\ ticket\ benefit|\(cesta\ ticket\ benefit\)|cesta\ ticket\ benefit\?|cesta\ ticket\ benefit:|cesta\ ticket\ benefits\ program\ provided|cesta–ticket\ benefit|a\ cesta\ ticket\ benefits|the\ cesta\ ticket\ benefits|free\ cesta\ ticket\ benefits\ program|includes\ cesta\ ticket\ benefit\ program|free\ cesta\ ticket\ benefit\ program|cesta\ ticket\ benefit\ available|cesta\ ticket\ benefits\ available|employee\ cesta\ ticket\ benefits\ program|our\ cesta\ ticket\ benefit|with\ cesta\ ticket\ benefit|cesta\ ticket–benefit|cesta\ ticket\ benefit\ for\ employees|cesta\ ticket\ benefits\ for\ employees|cesta\ ticket\ benefit\ for\ all\ employees|cesta\ ticket\ benefits\ for\ all\ employees|cesta\ ticket\ benefit\ for\ staff|cesta\ ticket\ benefits\ for\ staff|cesta\ ticket\ benefit\ for\ all\ staff|cesta\ ticket\ benefits\ for\ all\ staff|cesta—ticket\ benefit|cesta\ ticket—benefit|cesta—ticket\ benefits|cesta\ ticket—benefits|cesta–ticket\ benefits|cesta\ ticket–benefits|cesta\ ticket\-benefits|cesta\-ticket\-benefits|cesta\ ticket\-benefits\ program|cesta\-ticket\ benefits\ program|cesta\-ticket\ benefit\ program|cesta\-ticket\ benefit\ plan|cesta\-ticket\ benefits\ plan|cesta\ ticket\ benefit\ programs|cesta\ ticket\ benefits\ programs|cesta\ ticket\ benefits\-program|cesta–ticket\ benefit\ program|cesta—ticket\ benefit\ program|a\ cesta\ ticket\ benefit\ program|the\ cesta\ ticket\ benefit\ program|a\ cesta\ ticket\ benefits\ program|cesta–ticket–benefit|cesta–ticket–benefits|cesta—ticket—benefit|cesta\ ticket\ benefit\ for\ team|cesta\ ticket\ benefits\ for\ team|cesta\ ticket\ benefit\ for\ the\ team|cesta\ ticket\ benefits\ for\ the\ team|including\ cesta\ ticket\ benefit|including\ cesta\ ticket\ benefits|includes\ a\ cesta\ ticket\ benefit|includes\ the\ cesta\ ticket\ benefit|including\ a\ cesta\ ticket\ benefit|including\ the\ cesta\ ticket\ benefit|your\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ packages|cesta\ ticket\ benefit\ plans|cesta\ ticket\ benefits\ packages|cesta\ ticket\ benefits\ plans|cesta\ ticket\ benefit\ for\ everyone|cesta\ ticket\ benefits\ for\ everyone|cesta\ ticket\ benefit\ for\ members|cesta\ ticket\ benefit\ for\ workers|cesta—ticket—benefits|cesta\ ticket\ benefit\ for\ team\ members|cesta\ ticket\ benefits\ for\ team\ members|cesta\ ticket\ benefit\ for\ colleagues|cesta\ ticket\ benefits\ for\ colleagues|cesta\ ticket\ benefit\ for\ teammates|cesta\ ticket\ benefits\ for\ teammates|cesta\ ticket\ benefits\ for\ workers|cesta\ ticket\ benefit\ for\ all\ workers|cesta\ ticket\ benefit\ for\ personnel|cesta\ ticket\ benefits\ for\ personnel|cesta\ ticket\ benefits\ for\ all\ workers|cesta\ ticket\ benefit\ for\ all\ colleagues|cesta\ ticket\ benefits\ for\ all\ colleagues|cesta\ ticket\ benefit\ for\ all\ teammates|cesta\ ticket\ benefits\ for\ all\ teammates|cesta\ ticket\ benefit\ for\ all\ personnel|cesta\ ticket\ benefits\ for\ all\ personnel|cesta\ ticket\ benefits\ for\ all\ members|cesta\ ticket\ benefit\ for\ all\ members|cesta\ ticket\ benefit\ program\ for\ employees|cesta\ ticket\ benefits\ program\ for\ employees|cesta\ ticket\ benefit\ plan\ for\ staff|cesta\ ticket\ benefits\ plan\ for\ staff|cesta\ ticket\ benefit\ program\ for\ staff|cesta\ ticket\ benefit\ plan\ for\ employees|cesta\ ticket\ benefits\ program\ for\ staff|cesta\ ticket\ benefits\ plan\ for\ employees|cesta\ ticket\ benefit\ for\ our\ staff|cesta\ ticket\ benefits\ for\ our\ staff|cesta\ ticket\ benefit\ for\ our\ team|cesta\ ticket\ benefits\ for\ our\ team|cesta\ ticket\ benefit\ for\ our\ employees|employee\ cesta\ ticket\ benefit\ program|employee\ cesta\ ticket\ benefit\ plan|employees\ cesta\ ticket\ benefit\ program|staff\ cesta\ ticket\ benefit\ program|monthly\ cesta\ ticket\ benefit|monthly\ cesta\ ticket\ benefits|monthly\ cesta\ ticket\ benefit\ program|monthly\ cesta\ ticket\ benefits\ program|monthly\ cesta\ ticket\ benefit\ plan|monthly\ cesta\ ticket\ benefits\ plan|free\ cesta\ ticket\ benefit\ plan|free\ cesta\ ticket\ benefits\ plan|cesta\ ticket\ benefit\ plan\ provided|cesta\ ticket\ benefits\ plan\ provided|cesta\ ticket\ benefit\ package\ provided|our\ cesta\ ticket\ benefits|cesta\-ticket\ benefit\ for\ staff|cesta\-ticket\ benefits\ for\ staff|cesta\-ticket\ benefit\ for\ employees|cesta\-ticket\ benefit\ for\ team|cesta\-ticket\ benefit\ for\ all\ employees|cesta\-ticket\ benefit\ for\ all\ staff|cesta\ ticket\ benefit\ for\ contractors|cesta\ ticket\ benefits\ for\ contractors|cesta\ ticket\ benefit\ scheme|cesta\ ticket\ benefits\ scheme|a\ cesta\-ticket\-benefit|a\ cesta\-ticket\ benefit|a\ cesta\ ticket\-benefit|the\ cesta\-ticket\-benefit|the\ cesta\-ticket\ benefits|the\ cesta\ ticket\-benefits|the\ cesta\-ticket\-benefits|cesta\-ticket\ benefits\ programs|cesta\-ticket\-benefits\ programs|cesta\ ticket\-benefits\ programs|annual\ cesta\ ticket\ benefit|annual\ cesta\ ticket\ benefits|annual\ cesta\ ticket\ benefit\ program|annual\ cesta\ ticket\ benefit\ plan|cesta\ ticket\ benefit\ for\ interns|cesta\ ticket\ benefits\ for\ interns|cesta\ ticket\ benefit\ program\ for\ interns|generous\ cesta\ ticket\ benefit|generous\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ for\ you|cesta\ ticket\ benefits\ for\ you|with\ a\ cesta\ ticket\ benefit|with\ a\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ program\ for\ team|cesta\ ticket\ benefits\ program\ for\ team|cesta\ ticket\ benefit\ plan\ for\ team|cesta\ ticket\ benefits\ plan\ for\ team|cesta\ ticket\ benefit\ program\ for\ the\ team|cesta\ ticket\ benefit\ plan\ for\ the\ team|cesta\ ticket\ benefit\ program\ for\ our\ team|cesta\ ticket\ benefit\ plan\ for\ our\ team|cesta\ ticket\ benefit\ package\ for\ team|cesta\ ticket\ benefits\ package\ for\ team|cesta\ ticket\ benefit\ programs\ for\ team|cesta\ ticket\ benefit\ plans\ for\ team|cesta\ ticket\ benefit\ for\ new\ hires|cesta\ ticket\ benefits\ for\ new\ hires|cesta\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cesta\ ticket\ benefit|quarterly\ cesta\ ticket\ benefits|quarterly\ cesta\ ticket\ benefit\ program|quarterly\ cesta\ ticket\ benefit\ plan|cesta\ tickets\ benefit|cesta\ tickets\ benefits|cesta\ ticket\ benefit\ monthly|cesta\ ticket\ benefits\ monthly|wellness\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\.\.\.|cesta\ ticket\ benefit\ program\ for\ all\ employees|cesta\ ticket\ benefit\ plan\ for\ all\ staff|cesta\ ticket\ benefit\ package\ for\ employees|cesta\ ticket\ benefit\ program\ for\ contractors|cesta\ ticket\ benefit\ scheme\ for\ employees|cesta\ ticket\ benefit\ for\ all\ team\ members|cesta\ ticket\ benefit\ available\ for\ employees|cesta\ ticket\ benefit\ included\ for\ staff|cesta\ ticket\ benefit\ stipend|cesta\ ticket\ benefit\ of\ \$100|cesta\ ticket\ benefits\ program\ for\ all\ employees|cesta\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cesta\ ticket\ benefit|free\ monthly\ cesta\ ticket\ benefits|monthly\ free\ cesta\ ticket\ benefit|free\ weekly\ cesta\ ticket\ benefit|free\ annual\ cesta\ ticket\ benefit|free\ quarterly\ cesta\ ticket\ benefit|weekly\ cesta\ ticket\ benefit|weekly\ cesta\ ticket\ benefits|daily\ cesta\ ticket\ benefit|daily\ cesta\ ticket\ benefits|generous\ cesta\ ticket\ benefit\ program|generous\ cesta\ ticket\ benefits\ program|generous\ cesta\ ticket\ benefit\ plan|generous\ cesta\ ticket\ benefit\ package|monthly\ cesta\ ticket\ benefit\ package|monthly\ cesta\ ticket\ benefits\ package|annual\ cesta\ ticket\ benefit\ package|quarterly\ cesta\ ticket\ benefit\ package|weekly\ cesta\ ticket\ benefit\ package|monthly\ cesta\ ticket\ stipend\ benefit|cesta\ ticket\ benefit\ entitlement|cesta\ ticket\ benefits\ entitlement|cesta\ ticket\ benefit\ offer|cesta\ ticket\ benefits\ offer|cesta\ ticket\ benefit\ perk|cesta\ ticket\ benefits\ perk|cesta\ ticket\ benefit\ available\ for\ staff|cesta\ ticket\ benefit\ \(included\)|cesta\ ticket\ benefits\ \(included\)|free\ cesta\ ticket\ benefit\ for\ staff|free\ cesta\ ticket\ benefits\ for\ staff|free\ cesta\ ticket\ benefit\ for\ employees|free\ cesta\ ticket\ benefits\ for\ employees|free\ cesta\ ticket\ benefit\ for\ team|free\ cesta\ ticket\ benefit\ for\ all\ staff|free\ cesta\ ticket\ benefit\ for\ our\ staff|free\ cesta\ ticket\ benefit\ for\ our\ team|our\ cesta\ ticket\ benefit\ program|our\ cesta\ ticket\ benefits\ program|our\ cesta\ ticket\ benefit\ plan|our\ cesta\ ticket\ benefits\ plan|our\ cesta\ ticket\ benefit\ package|our\ cesta\ ticket\ benefits\ package|your\ cesta\ ticket\ benefit\ program|your\ cesta\ ticket\ benefit\ plan|cesta\ ticket\ benefit\ for\ remote\ staff|cesta\ ticket\ benefits\ for\ remote\ staff|cesta\ ticket\ benefit\ for\ remote\ employees|cesta\ ticket\ benefits\ for\ remote\ employees|cesta\ ticket\ benefit\ for\ remote\ team|cesta\ ticket\ benefit\ for\ remote\ workers|cesta\ ticket\ benefit\ for\ remote\ team\ members|remote\ cesta\ ticket\ benefit|remote\ cesta\ ticket\ benefits|remote\ cesta\ ticket\ benefit\ program|cesta\ ticket\ benefit\ for\ hybrid\ staff|cesta\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ for\ on\-site\ staff|staff\ cesta\ ticket\ benefit|staff\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ schemes|cesta\ ticket\ benefits\ schemes|cesta\ ticket\ benefit\ of\ \$50|cesta\ ticket\ benefits\ of\ \$50|cesta\ ticket\ benefit\ of\ \$25|cesta\ ticket\ benefit\ of\ \$200|monthly\ free\ cesta\ ticket\ benefits|free\ monthly\ cesta\ ticket\ benefit\ program|with\ cesta\ ticket\ benefits|with\ the\ cesta\ ticket\ benefit|with\ the\ cesta\ ticket\ benefits|our\ cesta\ ticket\ benefit\ for\ staff|our\ cesta\ ticket\ benefits\ for\ staff|our\ cesta\ ticket\ benefit\ for\ employees|our\ cesta\ ticket\ benefit\ for\ team|your\ cesta\ ticket\ benefit\ for\ staff|cesta\ ticket\ benefits\ provided|cesta\ ticket\ benefit\ provided\ for\ staff|weekly\ cesta\ ticket\ benefit\ program|weekly\ cesta\ ticket\ benefits\ program|weekly\ cesta\ ticket\ benefit\ plan|daily\ cesta\ ticket\ benefit\ program|cesta\ ticket\ benefit\ for\ part\-timers|cesta\ ticket\ benefits\ for\ part\-timers|cesta\ ticket\ benefit\ for\ part\-time\ staff|cesta\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cesta\ ticket\ benefit|complimentary\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ for\ vendors|cesta\ ticket\ benefits\ for\ vendors|cesta\ ticket\ benefit\ onsite|cesta\ ticket\ benefits\ onsite|cesta\ ticket\ benefit\ on\-site|cesta\ ticket\ benefit\ for\ seasonal\ staff|cesta\ ticket\ benefits\ for\ seasonal\ staff|cesta\ ticket\ benefit\ for\ temporary\ staff|cesta\ ticket\ benefits\ for\ temporary\ staff|cesta\ ticket\ benefit\ for\ contract\ staff|cesta\ ticket\ benefits\ for\ contract\ staff|cesta\ ticket\ benefits\ for\ on\-site\ staff|cesta\ ticket\ benefits\ for\ on\-site\ employees|cesta\ ticket\ benefits\ for\ hybrid\ staff|cesta\ ticket\ benefits\ for\ hybrid\ employees|cesta\ ticket\ benefit\ for\ hybrid\ team|cesta\ ticket\ benefits\ for\ hybrid\ team|cesta\ ticket\ benefits\ for\ remote\ workers|cesta\ ticket\ benefit\ for\ on\-site\ team|cesta\ ticket\ benefits\ for\ on\-site\ team|cesta\ ticket\ benefit\ for\ on\-site\ workers|cesta\ ticket\ benefits\ for\ on\-site\ workers|cesta\ ticket\ benefit\ included\ for\ everyone|cesta\ ticket\ benefits\ included\ for\ everyone|cesta\ ticket\ benefit\ \(free\)|cesta\ ticket\ benefits\ \(free\)|cesta\ ticket\ benefit\ for\ seasonal\ employees|cesta\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cesta\ ticket\ benefit|temporary\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ for\ seasonal\ workers|cesta\ ticket\ benefits\ for\ seasonal\ workers|cesta\ ticket\ benefit\ for\ contract\ workers|cesta\ ticket\ benefits\ for\ contract\ workers|cesta\ ticket\ benefit\ for\ hybrid\ workers|cesta\ ticket\ benefits\ for\ hybrid\ workers|cesta\ ticket\ benefit\ options|cesta\ ticket\ benefits\ options|cesta\ ticket\ benefit\ option|cesta\ ticket\ benefit\ for\ volunteers|cesta\ ticket\ benefits\ for\ volunteers|cesta\ ticket\ benefits\?|cesta\ ticket\ benefits:|cesta\ ticket\ benefits\.|cesta\ ticket\ benefits!|cesta\ ticket\ benefits\)|cesta\ ticket\ benefit\ included\ for\ all|employees\ cesta\ ticket\ benefit|employees\ cesta\ ticket\ benefits|a\ cesta\ ticket\ benefit\ for\ employees|a\ cesta\ ticket\ benefit\ for\ staff|the\ cesta\ ticket\ benefit\ for\ employees|the\ cesta\ ticket\ benefit\ for\ staff|cesta\ ticket\ benefit\ for\ the\ whole\ team|cesta\ ticket\ benefits\ for\ the\ whole\ team|cesta\ ticket\ benefit\ for\ everybody|cesta\ ticket\ benefits\ for\ everybody|paid\ cesta\ ticket\ benefit|paid\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ reimbursement|cesta\ ticket\ benefits\ reimbursement|cesta\ ticket\ benefit\ for\ new\ staff|cesta\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cesta\ ticket\ benefit|includes\ generous\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ for\ new\ employees|cesta\ ticket\ benefits\ for\ new\ employees|cesta\ ticket\ benefit\ for\ all|cesta\ ticket\ benefits\ for\ all|cesta\ ticket\ benefit\ for\ the\ staff|cesta\ ticket\ benefits\ for\ the\ staff|cesta\ ticket\ benefit\ for\ the\ employees|cesta\ ticket\ benefits\ for\ the\ employees|cesta\ ticket\ benefit\ for\ people|cesta\ ticket\ benefits\ for\ people|cesta\ ticket\ benefit\ for\ the\ office|cesta\ ticket\ benefits\ for\ the\ office|offers\ cesta\ ticket\ benefit|offers\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ at\ no\ cost|cesta\ ticket\ benefits\ at\ no\ cost|cesta\ ticket\ benefit\ annually|cesta\ ticket\ benefits\ annually|cesta\ ticket\ benefit\ yearly|cesta\ ticket\ benefits\ yearly|cesta\ ticket\ benefit\ for\ staff\ members|cesta\ ticket\ benefits\ for\ staff\ members|cesta\ ticket\ benefit\ of\ \$75|cesta\ ticket\ benefit\ of\ \$150|cesta\ ticket\ benefit\ of\ \$1000|yearly\ cesta\ ticket\ benefit|yearly\ cesta\ ticket\ benefits|we\ offer\ a\ cesta\ ticket\ benefit|we\ offer\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ applies|cesta\ ticket\ benefits\ apply|cesta\ ticket\ benefit\ eligibility|cesta\ ticket\ benefits\ eligibility|cesta\ ticket\ benefit\ for\ freelancers|cesta\ ticket\ benefits\ for\ freelancers|cesta\ ticket\ benefit\ for\ gig\ workers|cesta\ ticket\ benefit\ for\ shift\ workers|cesta\ ticket\ benefit\ for\ night\ staff|cesta\ ticket\ benefit\ for\ weekend\ staff|cesta\ ticket\ benefit\ for\ hourly\ staff|cesta\ ticket\ benefit\ for\ managers|cesta\ ticket\ benefit\ for\ directors|cesta\ ticket\ benefit\ for\ drivers|cesta\ ticket\ benefit\ for\ nurses|cesta\ ticket\ benefit\ for\ trainees|cesta\ ticket\ benefit\ for\ part\-time\ workers|cesta\ ticket\ benefits\ for\ part\-time\ workers|cesta\ ticket\ benefit\ for\ full\-time\ workers|cesta\ ticket\ benefits\ for\ full\-time\ workers|cesta\ ticket\ benefit\ for\ our\ contractors|cesta\ ticket\ benefits\ for\ our\ contractors|cesta\ ticket\ benefit\ of\ \$250|cesta\ ticket\ benefit\ of\ \$300|cesta\ ticket\ benefit\ worth\ \$100|cesta\ ticket\ benefit\ worth\ \$500|cesta\ ticket\ benefit\ up\ to\ \$100|cesta\ ticket\ benefits\ up\ to\ \$100|cesta\ ticket\ benefit\ \(monthly\)|cesta\ ticket\ benefits\ \(monthly\)|cesta\ ticket\ benefit\ \(remote\)|cesta\ ticket\ benefit\ \(for\ employees\)|cesta\ ticket\ benefit\ subsidy|cesta\ ticket\ benefit\ discount|cesta\ ticket\ benefit\ voucher|subsidized\ cesta\ ticket\ benefit|subsidized\ cesta\ ticket\ benefits|company\ cesta\ ticket\ benefit|company\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ –\ program|cesta\ ticket\ benefit\ –\ included|cesta\ ticket\ benefit!!|cesta\ ticket\ benefits!!|cesta\ ticket\ benefit!\?|cesta\ ticket\ benefit\ for\ students|cesta\ ticket\ benefits\ for\ students|cesta\ ticket\ benefit\ for\ learners|cesta\ ticket\ benefits\ for\ learners|cesta\ ticket\ benefit\ for\ pupils|cesta\ ticket\ benefit\ for\ teachers|cesta\ ticket\ benefit\ for\ parents|cesta\ ticket\ benefit\ for\ graduates|cesta\ ticket\ benefit\ for\ alumni|cesta\ ticket\ benefit\ for\ a\ student|student\ cesta\ ticket\ benefit|student\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ credit|cesta\ ticket\ benefits\ credit|cesta\ ticket\ benefit\ credits|cesta\ ticket\ benefit\ worth\ \$250|cesta\ ticket\ benefits\ worth\ \$250|cesta\ ticket\ benefit\ worth\ \$50|cesta\ ticket\ benefit\ worth\ \$200|cesta\ ticket\ benefit\ worth\ \$75|cesta\ ticket\ benefit\ worth\ \$150|cesta\ ticket\ benefit\ of\ \$500|cesta\ ticket\ benefits\ of\ \$500|cesta\ ticket\ benefit\ up\ to\ \$250|cesta\ ticket\ benefits\ up\ to\ \$250|cesta\ ticket\ benefit\ allowance|cesta\ ticket\ benefits\ allowance|cesta\ ticket\ benefit\ cashback|cesta\ ticket\ benefit\ rebate|cesta\ ticket\ benefit\ refund|cesta\ ticket\ benefit\-programs|cesta\ ticket\ benefits\-programs|cesta\ ticket\ benefit\-plans|cesta\ ticket\ benefit\-packages|cesta\ ticket\ benefit–program|cesta\ ticket\ benefit–programs|cesta\ ticket\ benefit–plan|cesta\ ticket\ benefit–plans|cesta\ ticket\ benefit–package|cesta\ ticket\ benefit–packages|cesta\ ticket\ benefits–program|cesta\ ticket\ benefits–programs|cesta\ ticket\ benefit—program|cesta\ ticket\ benefit—programs|cesta\ ticket\ benefit—plan|cesta\ ticket\ benefit—package|cesta\ ticket\ benefit\ \(staff\)|cesta\ ticket\ benefits\ \(staff\)|cesta\ ticket\ benefit\ \(employees\)|cesta\ ticket\ benefit\ \(team\)|cesta\ ticket\ benefit\ \(all\ staff\)|cesta\ ticket\ benefit\ \(everyone\)|cesta\ ticket\ benefit\ \(for\ staff\)|no\ cesta\ ticket\ benefit|no\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ policy|cesta\ ticket\ benefits\ policy|cesta\ ticket\ benefit\ policies|cesta\ ticket\ benefits–plan|cesta\ ticket\ benefits–plans|cesta\ ticket\ benefits–package|cesta\ ticket\ benefits–packages|cesta\ ticket\ benefits—program|cesta\ ticket\ benefits—programs|cesta\ ticket\ benefits—plan|cesta\ ticket\ benefits—plans|cesta\ ticket\ benefits—package|cesta\ ticket\ benefits—packages|cesta\ ticket\ benefit—plans|cesta\ ticket\ benefit—packages|cesta\ ticket\ benefit\-perk|cesta\ ticket\ benefit\-perks|cesta\ ticket\ benefits\-perk|cesta\ ticket\ benefit\-scheme|cesta\ ticket\ benefit\-schemes|cesta\ ticket\ benefit\-option|cesta\ ticket\ benefit\-options|cesta\ ticket\ benefit\-policy|cesta\ ticket\ benefit\-policies|cesta\ ticket\ benefit\-entitlement|cesta\ ticket\ benefit\-reimbursement|cesta\ ticket\ benefit\-stipend|cesta\ ticket\ benefit\-allowance|a\ cesta\ ticket\ benefit\ plan|a\ cesta\ ticket\ benefit\ plans|a\ cesta\ ticket\ benefit\ package|a\ cesta\ ticket\ benefit\ packages|a\ cesta\ ticket\ benefits\ plan|a\ cesta\ ticket\ benefits\ package|a\ cesta\ ticket\ benefit\ perk|a\ cesta\ ticket\ benefit\ scheme|a\ cesta\ ticket\ benefit\ policy|the\ cesta\ ticket\ benefit\ plan|the\ cesta\ ticket\ benefit\ package|the\ cesta\ ticket\ benefits\ plan|the\ cesta\ ticket\ benefits\ package|the\ cesta\ ticket\ benefit\ perk|the\ cesta\ ticket\ benefit\ scheme|cesta\ ticket\ benefit\ today|cesta\ ticket\ benefits\ today|cesta\ ticket\ benefit\ now|cesta\ ticket\ benefits\ now|cesta\ ticket\ benefit\ plan\ today|cesta\ ticket\ benefit\ program\ today|cesta\ ticket\ benefit\ of\ \$400|cesta\ ticket\ benefits\ of\ \$400|cesta\ ticket\ benefit\ worth\ \$400|cesta\ ticket\ benefits\ worth\ \$400|cesta\ ticket\ benefit\ up\ to\ \$400|cesta\ ticket\ benefits\ up\ to\ \$400|cesta\ ticket\ benefit\ of\ \$600|cesta\ ticket\ benefits\ of\ \$600|cesta\ ticket\ benefit\ worth\ \$600|cesta\ ticket\ benefits\ worth\ \$600|cesta\ ticket\ benefit\ up\ to\ \$600|cesta\ ticket\ benefits\ up\ to\ \$600|cesta\ ticket\ benefit\ of\ \$800|cesta\ ticket\ benefits\ of\ \$800|cesta\ ticket\ benefit\ worth\ \$800|cesta\ ticket\ benefits\ worth\ \$800|cesta\ ticket\ benefit\ up\ to\ \$800|cesta\ ticket\ benefits\ up\ to\ \$800|cesta\ ticket\ benefit\ for\ dads|cesta\ ticket\ benefits\ for\ dads|cesta\ ticket\ benefit\ for\ fathers|cesta\ ticket\ benefits\ for\ fathers|cesta\ ticket\ benefits\ for\ parents|cesta\ ticket\ benefit\ for\ crew|cesta\ ticket\ benefits\ for\ crew|cesta\ ticket\ benefit\ for\ aides|cesta\ ticket\ benefits\ for\ aides|cesta\ ticket\ benefit\ for\ temps|cesta\ ticket\ benefits\ for\ temps|cesta\ ticket\ benefit\ for\ helpers|cesta\ ticket\ benefits\ for\ helpers|cesta\ ticket\ benefit\ for\ apprentices|cesta\ ticket\ benefits\ for\ apprentices|cesta\ ticket\ benefit\ for\ applicants|cesta\ ticket\ benefits\ for\ applicants|cesta\ ticket\ benefit\ for\ candidates|cesta\ ticket\ benefits\ for\ candidates|cesta\ ticket\ benefit\ for\ executives|cesta\ ticket\ benefits\ for\ executives|cesta\ ticket\ benefit\ bonus|cesta\ ticket\ benefits\ bonus|cesta\ ticket\ benefit\ grant|cesta\ ticket\ benefits\ grant|cesta\ ticket\ benefit\ points|cesta\ ticket\ benefits\ points|cesta\ ticket\ benefit\ reward|cesta\ ticket\ benefits\ reward|cesta\ ticket\ benefit\ coverage|cesta\ ticket\ benefits\ coverage|cesta\ ticket\ benefit\ fund|cesta\ ticket\ benefits\ fund|cesta\ ticket\ benefit\ support|cesta\ ticket\ benefits\ support|additional\ cesta\ ticket\ benefit|additional\ cesta\ ticket\ benefits|extra\ cesta\ ticket\ benefit|extra\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ \$400|cesta\ ticket\ benefits\ \$400|cesta\ ticket\ benefit\ \$600|cesta\ ticket\ benefits\ \$600|cesta\ ticket\ benefit\ \$800|cesta\ ticket\ benefits\ \$800|cesta\ ticket\ benefit\ \$900|cesta\ ticket\ benefits\ \$900|cesta\ ticket\ benefit\ of\ \$900|cesta\ ticket\ benefits\ of\ \$900|cesta\ ticket\ benefit\ worth\ \$900|cesta\ ticket\ benefits\ worth\ \$900|cesta\ ticket\ benefit\ up\ to\ \$900|cesta\ ticket\ benefits\ up\ to\ \$900|cesta\ ticket\ benefit\ for\ moms|cesta\ ticket\ benefits\ for\ moms|cesta\ ticket\ benefit\ for\ mothers|cesta\ ticket\ benefits\ for\ mothers|cesta\ ticket\ benefit\ for\ kids|cesta\ ticket\ benefits\ for\ kids|cesta\ ticket\ benefit\ for\ children|cesta\ ticket\ benefits\ for\ children|cesta\ ticket\ benefit\ for\ seniors|cesta\ ticket\ benefits\ for\ seniors|cesta\ ticket\ benefit\ for\ retirees|cesta\ ticket\ benefits\ for\ retirees|cesta\ ticket\ benefit\ for\ veterans|cesta\ ticket\ benefits\ for\ veterans|cesta\ ticket\ benefit\ for\ spouses|cesta\ ticket\ benefits\ for\ spouses|cesta\ ticket\ benefit\ for\ partners|cesta\ ticket\ benefits\ for\ partners|cesta\ ticket\ benefit\ for\ families|cesta\ ticket\ benefits\ for\ families|cesta\ ticket\ benefit\ for\ dependents|cesta\ ticket\ benefits\ for\ dependents|cesta\ ticket\ benefit\ card|cesta\ ticket\ benefits\ card|cesta\ ticket\ benefit\ pass|cesta\ ticket\ benefits\ pass|cesta\ ticket\ benefit\ access|cesta\ ticket\ benefits\ access|cesta\ ticket\ benefit\ entry|cesta\ ticket\ benefits\ entry|cesta\ ticket\ benefit\ \$1000|cesta\ ticket\ benefits\ \$1000|cesta\ ticket\ benefit\ worth\ \$1000|cesta\ ticket\ benefits\ worth\ \$1000|cesta\ ticket\ benefit\ up\ to\ \$1000|cesta\ ticket\ benefits\ up\ to\ \$1000|cesta\ ticket\ benefit\ \$125|cesta\ ticket\ benefits\ \$125|cesta\ ticket\ benefit\ \$175|cesta\ ticket\ benefits\ \$175|cesta\ ticket\ benefit\ for\ grandparents|cesta\ ticket\ benefits\ for\ grandparents|cesta\ ticket\ benefit\ for\ toddlers|cesta\ ticket\ benefits\ for\ toddlers|cesta\ ticket\ benefit\ for\ infants|cesta\ ticket\ benefits\ for\ infants|cesta\ ticket\ benefit\ for\ babies|cesta\ ticket\ benefits\ for\ babies|cesta\ ticket\ benefit\ for\ teens|cesta\ ticket\ benefits\ for\ teens|cesta\ ticket\ benefit\ for\ teenagers|cesta\ ticket\ benefits\ for\ teenagers|cesta\ ticket\ benefit\ for\ adults|cesta\ ticket\ benefits\ for\ adults|cesta\ ticket\ benefit\ for\ women|cesta\ ticket\ benefits\ for\ women|cesta\ ticket\ benefit\ for\ men|cesta\ ticket\ benefits\ for\ men|cesta\ ticket\ benefit\ for\ girls|cesta\ ticket\ benefits\ for\ girls|cesta\ ticket\ benefit\ for\ boys|cesta\ ticket\ benefits\ for\ boys|cesta\ ticket\ benefit\ ticket|cesta\ ticket\ benefits\ ticket|cesta\ ticket\ benefits\ voucher|cesta\ ticket\ benefit\ membership|cesta\ ticket\ benefits\ membership|cesta\ ticket\ benefit\ subscription|cesta\ ticket\ benefits\ subscription|cesta\ ticket\ benefit\ \$1500|cesta\ ticket\ benefits\ \$1500|cesta\ ticket\ benefit\ worth\ \$1500|cesta\ ticket\ benefits\ worth\ \$1500|cesta\ ticket\ benefit\ up\ to\ \$1500|cesta\ ticket\ benefits\ up\ to\ \$1500|cesta\ ticket\ benefit\ \$225|cesta\ ticket\ benefits\ \$225|cesta\ ticket\ benefit\ \$275|cesta\ ticket\ benefits\ \$275|cesta\ ticket\ benefit\ is\ included|cesta\ ticket\ benefits\ are\ included|cesta\ ticket\ benefit\ is\ provided|cesta\ ticket\ benefits\ are\ provided|cesta\ ticket\ benefit\ \-\ included|cesta\ ticket\ benefits\ \-\ included|cesta\ ticket\ benefit\ \-\ provided|cesta\ ticket\ benefits\ \-\ provided|a\ monthly\ cesta\ ticket\ benefit|a\ monthly\ cesta\ ticket\ benefits|the\ monthly\ cesta\ ticket\ benefit|cesta\ ticket\ benefit\ per\ month|cesta\ ticket\ benefits\ per\ month|cesta\ ticket\ benefit\ per\ year|cesta\ ticket\ benefits\ per\ year|cesta\ ticket\ benefit\ \(worth\ \$100\)|cesta\ ticket\ benefits\ \(worth\ \$100\)|cesta\ ticket\ benefit\ \&\ more|cesta\ ticket\ benefits\ \&\ more|cesta\ ticket\ benefit\ from\ day\ one|cesta\ ticket\ benefits\ from\ day\ one|cesta\ ticket\ benefit\ for\ every\ employee|cesta\ ticket\ benefits\ for\ every\ employee|cesta\ ticket\ benefit\ for\ each\ employee|cesta\ ticket\ benefits\ for\ each\ employee|cesta\ ticket\ benefit\ for\ every\ worker|cesta\ ticket\ benefits\ for\ every\ worker|cesta\ ticket\ benefit\ for\ each\ worker|cesta\ ticket\ benefits\ for\ each\ worker|cesta\ ticket\ benefit\ for\ employee|cesta\ ticket\ benefits\ for\ employee|cesta\ ticket\ benefit\ for\ worker|cesta\ ticket\ benefits\ for\ worker|cesta\ ticket\ benefit\ for\ all\ the\ staff|cesta\ ticket\ benefits\ for\ all\ the\ staff|cesta\ ticket\ benefit\ for\ all\ the\ employees|cesta\ ticket\ benefits\ for\ all\ the\ employees|cesta\ ticket\ benefit\ perks|cesta\ ticket\ benefits\ perks|cesta\ ticket\ benefit\ weekly|cesta\ ticket\ benefits\ weekly|cesta\ ticket\ benefit\ \$700|cesta\ ticket\ benefits\ \$700|cesta\ ticket\ benefit\ \$500|cesta\ ticket\ benefits\ \$500|cesta\ ticket\ benefit\ worth\ \$950|cesta\ ticket\ benefits\ worth\ \$950|cesta\ ticket\ benefit\ worth\ \$700|cesta\ ticket\ benefits\ worth\ \$700|cesta\ ticket\ benefit\ up\ to\ \$700|cesta\ ticket\ benefits\ up\ to\ \$700|cesta\ ticket\ benefit\ for\ sons|cesta\ ticket\ benefits\ for\ sons|cesta\ ticket\ benefit\ for\ daughters|cesta\ ticket\ benefits\ for\ daughters|cesta\ ticket\ benefit\ for\ siblings|cesta\ ticket\ benefits\ for\ siblings|cesta\ ticket\ benefit\ for\ brothers|cesta\ ticket\ benefits\ for\ brothers|cesta\ ticket\ benefit\ for\ sisters|cesta\ ticket\ benefits\ for\ sisters|cesta\ ticket\ benefit\ for\ husbands|cesta\ ticket\ benefits\ for\ husbands|cesta\ ticket\ benefit\ for\ wives|cesta\ ticket\ benefits\ for\ wives|cesta\ ticket\ benefit\ for\ grandchildren|cesta\ ticket\ benefits\ for\ grandchildren|cesta\ ticket\ benefit\ for\ nieces|cesta\ ticket\ benefits\ for\ nieces|cesta\ ticket\ benefit\ for\ nephews|cesta\ ticket\ benefits\ for\ nephews|cesta\ ticket\ benefit\ for\ uncles|cesta\ ticket\ benefits\ for\ uncles|cesta\ ticket\ benefit\ for\ aunts|cesta\ ticket\ benefits\ for\ aunts|cesta\ ticket\ benefit\ for\ cousins|cesta\ ticket\ benefits\ for\ cousins|cesta\ ticket\ benefit\ wallet|cesta\ ticket\ benefits\ wallet|cesta\ ticket\ benefit\ gift|cesta\ ticket\ benefits\ gift|cesta\ ticket\ benefit\ coupon|cesta\ ticket\ benefits\ coupon|cesta\ ticket\ benefit\ deal|cesta\ ticket\ benefits\ deal|cesta\ ticket\ benefit\ credit\ card|cesta\ ticket\ benefits\ credit\ card|cesta\ ticket\ benefit\ gift\ card|cesta\ ticket\ benefits\ gift\ card|cesta\ ticket\ benefit\ \$2000|cesta\ ticket\ benefits\ \$2000|cesta\ ticket\ benefit\ worth\ \$2000|cesta\ ticket\ benefits\ worth\ \$2000|cesta\ ticket\ benefit\ up\ to\ \$2000|cesta\ ticket\ benefits\ up\ to\ \$2000|cesta\ ticket\ benefit\ \$325|cesta\ ticket\ benefits\ \$325|cesta\ ticket\ benefit\ \$375|cesta\ ticket\ benefits\ \$375|cesta\ ticket\ benefit…|cesta\ ticket\ benefits…|cesta\ ticket\ benefit\ …|cesta\ ticket\ benefits\ …|cesta\ ticket\ benefit\-|cesta\ ticket\ benefits\-|cesta\ ticket\ benefit\ \-|cesta\ ticket\ benefits\ \-|cesta\ ticket\ benefit–|cesta\ ticket\ benefits–|cesta\ ticket\ benefit—|cesta\ ticket\ benefits—|cesta\ ticket\ benefit\ wallet\ for\ employees|cesta\ ticket\ benefits\ wallet\ for\ employees|cesta\ ticket\ benefit\ wallet\ for\ staff|cesta\ ticket\ benefits\ wallet\ for\ staff|cesta\ ticket\ benefit\ for\ in\-laws|cesta\ ticket\ benefits\ for\ in\-laws|cesta\ ticket\ benefit\ for\ stepchildren|cesta\ ticket\ benefits\ for\ stepchildren|cesta\ ticket\ benefit\ for\ stepkids|cesta\ ticket\ benefits\ for\ stepkids|cesta\ ticket\ benefit\ for\ foster\ children|cesta\ ticket\ benefits\ for\ foster\ children|cesta\ ticket\ benefit\ for\ adopted\ children|cesta\ ticket\ benefits\ for\ adopted\ children|cesta\ ticket\ benefit\ for\ godchildren|cesta\ ticket\ benefits\ for\ godchildren|cesta\ ticket\ benefit\ for\ grandsons|cesta\ ticket\ benefits\ for\ grandsons|cesta\ ticket\ benefit\ for\ granddaughters|cesta\ ticket\ benefits\ for\ granddaughters|cesta\ ticket\ benefit\ for\ great\-grandchildren|cesta\ ticket\ benefits\ for\ great\-grandchildren|cesta\ ticket\ benefit\ for\ parents\-in\-law|cesta\ ticket\ benefits\ for\ parents\-in\-law|cesta\ ticket\ benefit\ for\ mothers\-in\-law|cesta\ ticket\ benefits\ for\ mothers\-in\-law|cesta\ ticket\ benefit\ for\ fathers\-in\-law|cesta\ ticket\ benefits\ for\ fathers\-in\-law|cesta\ ticket\ benefit\ for\ sisters\-in\-law|cesta\ ticket\ benefits\ for\ sisters\-in\-law|cesta\ ticket\ benefit\ for\ brothers\-in\-law|cesta\ ticket\ benefits\ for\ brothers\-in\-law|cesta\ ticket\ benefit\ check|cesta\ ticket\ benefits\ check|cesta\ ticket\ benefit\ payout|cesta\ ticket\ benefits\ payout|cesta\ ticket\ benefit\ app|cesta\ ticket\ benefits\ app|cesta\ ticket\ benefit\ portal|cesta\ ticket\ benefits\ portal|cesta\ ticket\ benefit\ account|cesta\ ticket\ benefits\ account|cesta\ ticket\ benefit\ balance|cesta\ ticket\ benefits\ balance|cesta\ ticket\ benefit\ \$2500|cesta\ ticket\ benefits\ \$2500|cesta\ ticket\ benefit\ worth\ \$2500|cesta\ ticket\ benefits\ worth\ \$2500|cesta\ ticket\ benefit\ up\ to\ \$2500|cesta\ ticket\ benefits\ up\ to\ \$2500|cesta\ ticket\ benefit\ \$100|cesta\ ticket\ benefits\ \$100|cesta\ ticket\ benefit\ \$425|cesta\ ticket\ benefits\ \$425|cesta\ ticket\ benefit\ \$475|cesta\ ticket\ benefits\ \$475|cesta\ ticket\ benefit\ each\ month|cesta\ ticket\ benefits\ each\ month|cesta\ ticket\ benefit\ every\ month|cesta\ ticket\ benefits\ every\ month|cesta\ ticket\ benefit\ each\ year|cesta\ ticket\ benefits\ each\ year|cesta\ ticket\ benefit\ every\ year|cesta\ ticket\ benefits\ every\ year|cesta\ ticket\ benefit\ each\ week|cesta\ ticket\ benefits\ each\ week|cesta\ ticket\ benefit\ every\ week|cesta\ ticket\ benefits\ every\ week|cesta\ ticket\ benefit\ each\ day|cesta\ ticket\ benefits\ each\ day|cesta\ ticket\ benefit\ every\ day|cesta\ ticket\ benefits\ every\ day|cesta\ ticket\ benefit\ per\ week|cesta\ ticket\ benefits\ per\ week|cesta\ ticket\ benefit\ per\ day|cesta\ ticket\ benefits\ per\ day|cesta\ ticket\ benefit;|cesta\ ticket\ benefits;|cesta\ ticket\ benefit,|cesta\ ticket\ benefits,|cesta\ ticket\ benefit\ check\ for\ employees|cesta\ ticket\ benefits\ check\ for\ employees|cesta\ ticket\ benefit\ account\ for\ staff|cesta\ ticket\ benefits\ account\ for\ staff|free\ cesta\ ticket\ benefits\ for\ all\ staff|free\ cesta\ ticket\ benefit\ for\ all\ employees|free\ cesta\ ticket\ benefits\ for\ all\ employees|free\ cesta\ ticket\ benefits\ for\ team|free\ cesta\ ticket\ benefit\ for\ volunteers|free\ cesta\ ticket\ benefits\ for\ volunteers|free\ cesta\ ticket\ benefit\ for\ workers|free\ cesta\ ticket\ benefits\ for\ workers|free\ cesta\ ticket\ benefit\ for\ everyone|free\ cesta\ ticket\ benefits\ for\ everyone|free\ cesta\ ticket\ benefit\ for\ team\ members|free\ cesta\ ticket\ benefits\ for\ team\ members|free\ cesta\ ticket\ benefit\ for\ colleagues|free\ cesta\ ticket\ benefits\ for\ colleagues|includes\ cesta\ ticket\ benefit\ for\ staff|includes\ cesta\ ticket\ benefits\ for\ staff|includes\ cesta\ ticket\ benefit\ for\ employees|includes\ cesta\ ticket\ benefits\ for\ employees|includes\ cesta\ ticket\ benefit\ for\ all\ staff|includes\ cesta\ ticket\ benefits\ for\ all\ staff|includes\ cesta\ ticket\ benefit\ for\ all\ employees|includes\ cesta\ ticket\ benefits\ for\ all\ employees|includes\ cesta\ ticket\ benefit\ for\ team|includes\ cesta\ ticket\ benefits\ for\ team|includes\ cesta\ ticket\ benefit\ for\ volunteers|includes\ cesta\ ticket\ benefits\ for\ volunteers|includes\ cesta\ ticket\ benefit\ for\ workers|includes\ cesta\ ticket\ benefits\ for\ workers|includes\ cesta\ ticket\ benefit\ for\ everyone|includes\ cesta\ ticket\ benefits\ for\ everyone|includes\ cesta\ ticket\ benefit\ for\ team\ members|includes\ cesta\ ticket\ benefits\ for\ team\ members|includes\ cesta\ ticket\ benefit\ for\ colleagues|includes\ cesta\ ticket\ benefits\ for\ colleagues|with\ cesta\ ticket\ benefit\ for\ staff|with\ cesta\ ticket\ benefits\ for\ staff|with\ cesta\ ticket\ benefit\ for\ employees|with\ cesta\ ticket\ benefits\ for\ employees|with\ cesta\ ticket\ benefit\ for\ all\ staff|with\ cesta\ ticket\ benefits\ for\ all\ staff|with\ cesta\ ticket\ benefit\ for\ all\ employees|with\ cesta\ ticket\ benefits\ for\ all\ employees|with\ cesta\ ticket\ benefit\ for\ team|with\ cesta\ ticket\ benefits\ for\ team|with\ cesta\ ticket\ benefit\ for\ volunteers|with\ cesta\ ticket\ benefits\ for\ volunteers|with\ cesta\ ticket\ benefit\ for\ workers|with\ cesta\ ticket\ benefits\ for\ workers|with\ cesta\ ticket\ benefit\ for\ everyone|with\ cesta\ ticket\ benefits\ for\ everyone|with\ cesta\ ticket\ benefit\ for\ team\ members|with\ cesta\ ticket\ benefits\ for\ team\ members|with\ cesta\ ticket\ benefit\ for\ colleagues|with\ cesta\ ticket\ benefits\ for\ colleagues|our\ cesta\ ticket\ benefits\ for\ employees|our\ cesta\ ticket\ benefit\ for\ all\ staff|our\ cesta\ ticket\ benefits\ for\ all\ staff|our\ cesta\ ticket\ benefit\ for\ all\ employees|our\ cesta\ ticket\ benefits\ for\ all\ employees|our\ cesta\ ticket\ benefits\ for\ team|our\ cesta\ ticket\ benefit\ for\ volunteers|our\ cesta\ ticket\ benefits\ for\ volunteers|our\ cesta\ ticket\ benefit\ for\ workers|our\ cesta\ ticket\ benefits\ for\ workers|our\ cesta\ ticket\ benefit\ for\ everyone|our\ cesta\ ticket\ benefits\ for\ everyone|our\ cesta\ ticket\ benefit\ for\ team\ members|our\ cesta\ ticket\ benefits\ for\ team\ members|our\ cesta\ ticket\ benefit\ for\ colleagues|our\ cesta\ ticket\ benefits\ for\ colleagues|your\ cesta\ ticket\ benefits\ for\ staff|your\ cesta\ ticket\ benefit\ for\ employees|your\ cesta\ ticket\ benefits\ for\ employees|your\ cesta\ ticket\ benefit\ for\ all\ staff|your\ cesta\ ticket\ benefits\ for\ all\ staff|your\ cesta\ ticket\ benefit\ for\ all\ employees|your\ cesta\ ticket\ benefits\ for\ all\ employees|your\ cesta\ ticket\ benefit\ for\ team|your\ cesta\ ticket\ benefits\ for\ team|your\ cesta\ ticket\ benefit\ for\ volunteers|your\ cesta\ ticket\ benefits\ for\ volunteers|your\ cesta\ ticket\ benefit\ for\ workers|your\ cesta\ ticket\ benefits\ for\ workers|your\ cesta\ ticket\ benefit\ for\ everyone|your\ cesta\ ticket\ benefits\ for\ everyone|your\ cesta\ ticket\ benefit\ for\ team\ members|your\ cesta\ ticket\ benefits\ for\ team\ members|your\ cesta\ ticket\ benefit\ for\ colleagues|your\ cesta\ ticket\ benefits\ for\ colleagues|cesta\ ticket\ benefit\ for\ widows|cesta\ ticket\ benefits\ for\ widows|cesta\ ticket\ benefit\ for\ widowers|cesta\ ticket\ benefits\ for\ widowers|cesta\ ticket\ benefit\ for\ orphans|cesta\ ticket\ benefits\ for\ orphans|cesta\ ticket\ benefit\ for\ foster\ parents|cesta\ ticket\ benefits\ for\ foster\ parents|cesta\ ticket\ benefit\ for\ single\ parents|cesta\ ticket\ benefits\ for\ single\ parents|cesta\ ticket\ benefit\ for\ new\ parents|cesta\ ticket\ benefits\ for\ new\ parents|cesta\ ticket\ benefit\ for\ expecting\ mothers|cesta\ ticket\ benefits\ for\ expecting\ mothers|cesta\ ticket\ benefit\ for\ pregnant\ women|cesta\ ticket\ benefits\ for\ pregnant\ women|cesta\ ticket\ benefit\ helpline|cesta\ ticket\ benefits\ helpline|cesta\ ticket\ benefit\ hotline|cesta\ ticket\ benefits\ hotline|cesta\ ticket\ benefit\ center|cesta\ ticket\ benefits\ center|cesta\ ticket\ benefit\ centre|cesta\ ticket\ benefits\ centre|cesta\ ticket\ benefit\ office|cesta\ ticket\ benefits\ office|cesta\ ticket\ benefit\ desk|cesta\ ticket\ benefits\ desk|cesta\ ticket\ benefit\ line|cesta\ ticket\ benefits\ line|cesta\ ticket\ benefit\ \$3000|cesta\ ticket\ benefits\ \$3000|cesta\ ticket\ benefit\ worth\ \$3000|cesta\ ticket\ benefits\ worth\ \$3000|cesta\ ticket\ benefit\ up\ to\ \$3000|cesta\ ticket\ benefits\ up\ to\ \$3000|cesta\ ticket\ benefit\ \$525|cesta\ ticket\ benefits\ \$525|cesta\ ticket\ benefit\ \$575|cesta\ ticket\ benefits\ \$575|cesta\ ticket\ benefit\ twice\ a\ month|cesta\ ticket\ benefits\ twice\ a\ month|cesta\ ticket\ benefit\ twice\ a\ year|cesta\ ticket\ benefits\ twice\ a\ year|cesta\ ticket\ benefit\ once\ a\ month|cesta\ ticket\ benefits\ once\ a\ month|cesta\ ticket\ benefit\ once\ a\ year|cesta\ ticket\ benefits\ once\ a\ year|cesta\ ticket\ benefit\.\.|cesta\ ticket\ benefits\.\.|free\ cesta\-ticket\ benefit|free\ cesta\-ticket\ benefits|includes\ cesta\-ticket\ benefit|includes\ cesta\-ticket\ benefits|with\ cesta\-ticket\ benefit|with\ cesta\-ticket\ benefits|our\ cesta\-ticket\ benefit|our\ cesta\-ticket\ benefits|your\ cesta\-ticket\ benefit|your\ cesta\-ticket\ benefits|a\ cesta\-ticket\ benefits|the\ cesta\-ticket\ benefit|monthly\ cesta\-ticket\ benefit|monthly\ cesta\-ticket\ benefits|annual\ cesta\-ticket\ benefit|annual\ cesta\-ticket\ benefits|generous\ cesta\-ticket\ benefit|generous\ cesta\-ticket\ benefits|paid\ cesta\-ticket\ benefit|paid\ cesta\-ticket\ benefits|cesta\-ticket\ benefits\ for\ employees|cesta\-ticket\ benefits\ for\ all\ staff|cesta\-ticket\ benefits\ for\ all\ employees|cesta\-ticket\ benefits\ for\ team|cesta\-ticket\ benefit\ for\ volunteers|cesta\-ticket\ benefits\ for\ volunteers|cesta\-ticket\ benefit\ for\ workers|cesta\-ticket\ benefits\ for\ workers|cesta\-ticket\ benefit\ for\ everyone|cesta\-ticket\ benefits\ for\ everyone|cesta\-ticket\ benefit\ for\ team\ members|cesta\-ticket\ benefits\ for\ team\ members|cesta\-ticket\ benefit\ for\ colleagues|cesta\-ticket\ benefits\ for\ colleagues|cesta\-ticket\ benefit\ for\ contractors|cesta\-ticket\ benefits\ for\ contractors|cesta\-ticket\ benefit\ for\ interns|cesta\-ticket\ benefits\ for\ interns|cesta\-ticket\ benefit\ package|cesta\-ticket\ benefits\ package|cesta\-ticket\ benefit\ scheme|cesta\-ticket\ benefits\ scheme|cesta\-ticket\ benefit\ policy|cesta\-ticket\ benefits\ policy|cesta\-ticket\ benefit\ perk|cesta\-ticket\ benefits\ perk|cesta\-ticket\ benefit\ options|cesta\-ticket\ benefits\ options|cesta\ ticket\ benefit\ \$3500|cesta\ ticket\ benefits\ \$3500|cesta\ ticket\ benefit\ worth\ \$3500|cesta\ ticket\ benefits\ worth\ \$3500|cesta\ ticket\ benefit\ up\ to\ \$3500|cesta\ ticket\ benefits\ up\ to\ \$3500|cesta\ ticket\ benefit\ \$625|cesta\ ticket\ benefits\ \$625|cesta\ ticket\ benefit\ \$675|cesta\ ticket\ benefits\ \$675|cesta\ ticket\ benefit\ for\ stepparents|cesta\ ticket\ benefits\ for\ stepparents|cesta\ ticket\ benefit\ for\ stepmothers|cesta\ ticket\ benefits\ for\ stepmothers|cesta\ ticket\ benefit\ for\ stepfathers|cesta\ ticket\ benefits\ for\ stepfathers|cesta\ ticket\ benefit\ for\ godparents|cesta\ ticket\ benefits\ for\ godparents|cesta\ ticket\ benefit\ for\ godmothers|cesta\ ticket\ benefits\ for\ godmothers|cesta\ ticket\ benefit\ for\ godfathers|cesta\ ticket\ benefits\ for\ godfathers|cesta\ ticket\ benefit\ for\ boyfriends|cesta\ ticket\ benefits\ for\ boyfriends|cesta\ ticket\ benefit\ for\ girlfriends|cesta\ ticket\ benefits\ for\ girlfriends|cesta\ ticket\ benefit\ marketplace|cesta\ ticket\ benefits\ marketplace|cesta\ ticket\ benefit\ store|cesta\ ticket\ benefits\ store|cesta\ ticket\ benefit\ shop|cesta\ ticket\ benefits\ shop|cesta\ ticket\ benefit\ catalog|cesta\ ticket\ benefits\ catalog|cesta\ ticket\ benefit\ catalogue|cesta\ ticket\ benefits\ catalogue|cesta\ ticket\ benefit\ directory|cesta\ ticket\ benefits\ directory|cesta\ ticket\ benefit\ guide|cesta\ ticket\ benefits\ guide|cesta\ ticket\ benefit\ handbook|cesta\ ticket\ benefits\ handbook|cesta\ ticket\ benefit\ every\ other\ month|cesta\ ticket\ benefits\ every\ other\ month|cesta\ ticket\ benefit\ every\ other\ year|cesta\ ticket\ benefits\ every\ other\ year|cesta\ ticket\ benefit\ every\ other\ week|cesta\ ticket\ benefits\ every\ other\ week|cesta\ ticket\ benefit\ twice\ weekly|cesta\ ticket\ benefits\ twice\ weekly|cesta\ ticket\ benefit\ twice\ monthly|cesta\ ticket\ benefits\ twice\ monthly|cesta\ ticket\ benefit\ twice\ yearly|cesta\ ticket\ benefits\ twice\ yearly|cesta\ ticket\ benefit\ once\ weekly|cesta\ ticket\ benefits\ once\ weekly|cesta\ ticket\ benefits\.\.\.|"cesta\ ticket\ benefit"|"cesta\ ticket\ benefits"|'cesta\ ticket\ benefit'|'cesta\ ticket\ benefits'|“cesta\ ticket\ benefit”|“cesta\ ticket\ benefits”|‘cesta\ ticket\ benefit’|‘cesta\ ticket\ benefits’|\[cesta\ ticket\ benefit\]|\[cesta\ ticket\ benefits\]|\{cesta\ ticket\ benefit\}|\{cesta\ ticket\ benefits\}|«cesta\ ticket\ benefit»|«cesta\ ticket\ benefits»|\(cesta\ ticket\ benefit|\(cesta\ ticket\ benefits|\[cesta\ ticket\ benefit|\[cesta\ ticket\ benefits|cesta​\ ticket\ benefit|cesta​\ ticket\ benefits|cesta\ ticket\ bene​fit|cesta\ ticket\ bene​fits|cesta‌\ ticket\ benefit|cesta‌\ ticket\ benefits|cesta\ ticket\ bene‌fit|cesta\ ticket\ bene‌fits|cesta‍\ ticket\ benefit|cesta‍\ ticket\ benefits|cesta\ ticket\ bene‍fit|cesta\ ticket\ bene‍fits|cesta­\ ticket\ benefit|cesta­\ ticket\ benefits|cesta\ ticket\ bene­fit|cesta\ ticket\ bene­fits|cesta⁠\ ticket\ benefit|cesta⁠\ ticket\ benefits|cesta\ ticket\ bene⁠fit|cesta\ ticket\ bene⁠fits|cesta﻿\ ticket\ benefit|cesta﻿\ ticket\ benefits|cesta\ ticket\ bene﻿fit|cesta\ ticket\ bene﻿fits|cesta\ ticket\ benefit\ \&\ perks|cesta\ ticket\ benefits\ \&\ perks|cesta\ ticket\ benefit\ \+\ perks|cesta\ ticket\ benefits\ \+\ perks|cesta\ ticket\ benefit\ \&\ benefits|cesta\ ticket\ benefits\ \&\ benefits|cesta\ ticket\ benefit\ \+\ benefits|cesta\ ticket\ benefits\ \+\ benefits|cesta\ ticket\ benefit\ \&\ extras|cesta\ ticket\ benefits\ \&\ extras|cesta\ ticket\ benefit\ \+\ extras|cesta\ ticket\ benefits\ \+\ extras|plus\ cesta\ ticket\ benefit|plus\ cesta\ ticket\ benefits|plus\ cesta\ ticket\ benefit\ program|plus\ cesta\ ticket\ benefits\ program|also\ cesta\ ticket\ benefit|also\ cesta\ ticket\ benefits|also\ cesta\ ticket\ benefit\ program|also\ cesta\ ticket\ benefits\ program|our\ cesta\ ticket\ benefit\ scheme|our\ cesta\ ticket\ benefits\ scheme|our\ cesta\ ticket\ benefit\ perk|our\ cesta\ ticket\ benefits\ perk|your\ cesta\ ticket\ benefits\ program|your\ cesta\ ticket\ benefits\ plan|your\ cesta\ ticket\ benefit\ package|your\ cesta\ ticket\ benefits\ package|your\ cesta\ ticket\ benefit\ scheme|your\ cesta\ ticket\ benefits\ scheme|your\ cesta\ ticket\ benefit\ perk|your\ cesta\ ticket\ benefits\ perk|the\ cesta\ ticket\ benefits\ program|the\ cesta\ ticket\ benefits\ scheme|the\ cesta\ ticket\ benefits\ perk|a\ cesta\ ticket\ benefits\ scheme|a\ cesta\ ticket\ benefits\ perk|free\ cesta\ ticket\ benefit\ package|free\ cesta\ ticket\ benefits\ package|free\ cesta\ ticket\ benefit\ scheme|free\ cesta\ ticket\ benefits\ scheme|free\ cesta\ ticket\ benefit\ perk|free\ cesta\ ticket\ benefits\ perk|staff\ cesta\ ticket\ benefits\ program|staff\ cesta\ ticket\ benefit\ plan|staff\ cesta\ ticket\ benefits\ plan|staff\ cesta\ ticket\ benefit\ package|staff\ cesta\ ticket\ benefits\ package|staff\ cesta\ ticket\ benefit\ scheme|staff\ cesta\ ticket\ benefits\ scheme|staff\ cesta\ ticket\ benefit\ perk|staff\ cesta\ ticket\ benefits\ perk|employee\ cesta\ ticket\ benefits\ plan|employee\ cesta\ ticket\ benefit\ package|employee\ cesta\ ticket\ benefits\ package|employee\ cesta\ ticket\ benefit\ scheme|employee\ cesta\ ticket\ benefits\ scheme|employee\ cesta\ ticket\ benefit\ perk|employee\ cesta\ ticket\ benefits\ perk|monthly\ cesta\ ticket\ benefit\ scheme|monthly\ cesta\ ticket\ benefits\ scheme|monthly\ cesta\ ticket\ benefit\ perk|monthly\ cesta\ ticket\ benefits\ perk|annual\ cesta\ ticket\ benefits\ program|annual\ cesta\ ticket\ benefits\ plan|annual\ cesta\ ticket\ benefits\ package|annual\ cesta\ ticket\ benefit\ scheme|annual\ cesta\ ticket\ benefits\ scheme|annual\ cesta\ ticket\ benefit\ perk|annual\ cesta\ ticket\ benefits\ perk|generous\ cesta\ ticket\ benefits\ plan|generous\ cesta\ ticket\ benefits\ package|generous\ cesta\ ticket\ benefit\ scheme|generous\ cesta\ ticket\ benefits\ scheme|generous\ cesta\ ticket\ benefit\ perk|generous\ cesta\ ticket\ benefits\ perk|paid\ cesta\ ticket\ benefit\ program|paid\ cesta\ ticket\ benefits\ program|paid\ cesta\ ticket\ benefit\ plan|paid\ cesta\ ticket\ benefits\ plan|paid\ cesta\ ticket\ benefit\ package|paid\ cesta\ ticket\ benefits\ package|paid\ cesta\ ticket\ benefit\ scheme|paid\ cesta\ ticket\ benefits\ scheme|paid\ cesta\ ticket\ benefit\ perk|paid\ cesta\ ticket\ benefits\ perk|includes\ cesta\ ticket\ benefits\ program|includes\ cesta\ ticket\ benefit\ plan|includes\ cesta\ ticket\ benefits\ plan|includes\ cesta\ ticket\ benefit\ package|includes\ cesta\ ticket\ benefits\ package|includes\ cesta\ ticket\ benefit\ scheme|includes\ cesta\ ticket\ benefits\ scheme|includes\ cesta\ ticket\ benefit\ perk|includes\ cesta\ ticket\ benefits\ perk|with\ cesta\ ticket\ benefit\ program|with\ cesta\ ticket\ benefits\ program|with\ cesta\ ticket\ benefit\ plan|with\ cesta\ ticket\ benefits\ plan|with\ cesta\ ticket\ benefit\ package|with\ cesta\ ticket\ benefits\ package|with\ cesta\ ticket\ benefit\ scheme|with\ cesta\ ticket\ benefits\ scheme|with\ cesta\ ticket\ benefit\ perk|with\ cesta\ ticket\ benefits\ perk|cesta\ ticket\ benefit\ for\ fiances|cesta\ ticket\ benefits\ for\ fiances|cesta\ ticket\ benefit\ for\ fiancees|cesta\ ticket\ benefits\ for\ fiancees|cesta\ ticket\ benefit\ for\ roommates|cesta\ ticket\ benefits\ for\ roommates|cesta\ ticket\ benefit\ for\ housemates|cesta\ ticket\ benefits\ for\ housemates|cesta\ ticket\ benefit\ for\ neighbors|cesta\ ticket\ benefits\ for\ neighbors|cesta\ ticket\ benefit\ for\ neighbours|cesta\ ticket\ benefits\ for\ neighbours|cesta\ ticket\ benefit\ for\ guests|cesta\ ticket\ benefits\ for\ guests|cesta\ ticket\ benefit\ for\ visitors|cesta\ ticket\ benefits\ for\ visitors|cesta\ ticket\ benefit\ lounge|cesta\ ticket\ benefits\ lounge|cesta\ ticket\ benefit\ room|cesta\ ticket\ benefits\ room|cesta\ ticket\ benefit\ space|cesta\ ticket\ benefits\ space|cesta\ ticket\ benefit\ area|cesta\ ticket\ benefits\ area|cesta\ ticket\ benefit\ zone|cesta\ ticket\ benefits\ zone|cesta\ ticket\ benefit\ corner|cesta\ ticket\ benefits\ corner|cesta\ ticket\ benefit\ hub|cesta\ ticket\ benefits\ hub|cesta\ ticket\ benefit\ club|cesta\ ticket\ benefits\ club|cesta\ ticket\ benefit\ \$4000|cesta\ ticket\ benefits\ \$4000|cesta\ ticket\ benefit\ worth\ \$4000|cesta\ ticket\ benefits\ worth\ \$4000|cesta\ ticket\ benefit\ up\ to\ \$4000|cesta\ ticket\ benefits\ up\ to\ \$4000|cesta\ ticket\ benefit\ \$725|cesta\ ticket\ benefits\ \$725|cesta\ ticket\ benefit\ \$775|cesta\ ticket\ benefits\ \$775|cesta\ ticket\ benefit\ every\ fortnight|cesta\ ticket\ benefits\ every\ fortnight|cesta\ ticket\ benefit\ fortnightly|cesta\ ticket\ benefits\ fortnightly|cesta\ ticket\ benefit\ biweekly|cesta\ ticket\ benefits\ biweekly|cesta\ ticket\ benefit\ every\ two\ weeks|cesta\ ticket\ benefits\ every\ two\ weeks|cesta\ ticket\ benefit\ every\ two\ months|cesta\ ticket\ benefits\ every\ two\ months|cesta\ ticket\ benefit\~|cesta\ ticket\ benefits\~|cesta\ ticket\ benefit\*|cesta\ ticket\ benefits\*|cesta\ ticket\ benefit\ for\ landlords|cesta\ ticket\ benefits\ for\ landlords|cesta\ ticket\ benefit\ for\ landladies|cesta\ ticket\ benefits\ for\ landladies|cesta\ ticket\ benefit\ for\ tenants|cesta\ ticket\ benefits\ for\ tenants|cesta\ ticket\ benefit\ for\ renters|cesta\ ticket\ benefits\ for\ renters|cesta\ ticket\ benefit\ for\ homeowners|cesta\ ticket\ benefits\ for\ homeowners|cesta\ ticket\ benefit\ for\ residents|cesta\ ticket\ benefits\ for\ residents|cesta\ ticket\ benefit\ for\ occupants|cesta\ ticket\ benefits\ for\ occupants|cesta\ ticket\ benefit\ for\ dwellers|cesta\ ticket\ benefits\ for\ dwellers|cesta\ ticket\ benefit\ for\ lodgers|cesta\ ticket\ benefits\ for\ lodgers|cesta\ ticket\ benefit\ for\ boarders|cesta\ ticket\ benefits\ for\ boarders|cesta\ ticket\ benefit\ arena|cesta\ ticket\ benefits\ arena|cesta\ ticket\ benefit\ stadium|cesta\ ticket\ benefits\ stadium|cesta\ ticket\ benefit\ venue|cesta\ ticket\ benefits\ venue|cesta\ ticket\ benefit\ campus|cesta\ ticket\ benefits\ campus|cesta\ ticket\ benefit\ facility|cesta\ ticket\ benefits\ facility|cesta\ ticket\ benefit\ complex|cesta\ ticket\ benefits\ complex|cesta\ ticket\ benefit\ pavilion|cesta\ ticket\ benefits\ pavilion|cesta\ ticket\ benefit\ terrace|cesta\ ticket\ benefits\ terrace|cesta\ ticket\ benefit\ balcony|cesta\ ticket\ benefits\ balcony|cesta\ ticket\ benefit\ deck|cesta\ ticket\ benefits\ deck|cesta\ ticket\ benefit\ patio|cesta\ ticket\ benefits\ patio|cesta\ ticket\ benefit\ \$4500|cesta\ ticket\ benefits\ \$4500|cesta\ ticket\ benefit\ worth\ \$4500|cesta\ ticket\ benefits\ worth\ \$4500|cesta\ ticket\ benefit\ up\ to\ \$4500|cesta\ ticket\ benefits\ up\ to\ \$4500|cesta\ ticket\ benefit\ \$825|cesta\ ticket\ benefits\ \$825|cesta\ ticket\ benefit\ \$875|cesta\ ticket\ benefits\ \$875|cesta\ ticket\ benefit\ each\ quarter|cesta\ ticket\ benefits\ each\ quarter|cesta\ ticket\ benefit\ per\ quarter|cesta\ ticket\ benefits\ per\ quarter|cesta\ ticket\ benefit\ every\ semester|cesta\ ticket\ benefits\ every\ semester|cesta\ ticket\ benefit\ each\ semester|cesta\ ticket\ benefits\ each\ semester|cesta\ ticket\ benefit\ per\ semester|cesta\ ticket\ benefits\ per\ semester|cesta\ ticket\ benefit\ every\ trimester|cesta\ ticket\ benefits\ every\ trimester|cesta\ ticket\ benefit\^|cesta\ ticket\ benefits\^|cesta\ ticket\ benefit\#|cesta\ ticket\ benefits\#|cesta\ ticket\ benefit@|cesta\ ticket\ benefits@|•cesta\ ticket\ benefit|•cesta\ ticket\ benefits|\*\ cesta\ ticket\ benefit|\*\ cesta\ ticket\ benefits|>\ cesta\ ticket\ benefit|>\ cesta\ ticket\ benefits|—\ cesta\ ticket\ benefit|—\ cesta\ ticket\ benefits|–\ cesta\ ticket\ benefit|–\ cesta\ ticket\ benefits|enjoy\ cesta\ ticket\ benefit|enjoy\ cesta\ ticket\ benefits|enjoy\ cesta\ ticket\ benefit\ program|enjoy\ cesta\ ticket\ benefits\ program|get\ cesta\ ticket\ benefit|get\ cesta\ ticket\ benefits|get\ cesta\ ticket\ benefit\ program|get\ cesta\ ticket\ benefits\ program|receive\ cesta\ ticket\ benefit|receive\ cesta\ ticket\ benefits|receive\ cesta\ ticket\ benefit\ program|receive\ cesta\ ticket\ benefits\ program|offering\ cesta\ ticket\ benefit|offering\ cesta\ ticket\ benefits|offering\ cesta\ ticket\ benefit\ program|offering\ cesta\ ticket\ benefits\ program|providing\ cesta\ ticket\ benefit|providing\ cesta\ ticket\ benefits|providing\ cesta\ ticket\ benefit\ program|providing\ cesta\ ticket\ benefits\ program|featuring\ cesta\ ticket\ benefit|featuring\ cesta\ ticket\ benefits|featuring\ cesta\ ticket\ benefit\ program|featuring\ cesta\ ticket\ benefits\ program|cesta\ ticket\ benefit\ \&\ rewards|cesta\ ticket\ benefits\ \&\ rewards|cesta\ ticket\ benefit\ \+\ rewards|cesta\ ticket\ benefits\ \+\ rewards|cesta\ ticket\ benefit\ \&\ savings|cesta\ ticket\ benefits\ \&\ savings|cesta\ ticket\ benefit\ \+\ savings|cesta\ ticket\ benefits\ \+\ savings|cesta\ ticket\ benefit\ \&\ discounts|cesta\ ticket\ benefits\ \&\ discounts|cesta\ ticket\ benefit\ \+\ discounts|cesta\ ticket\ benefits\ \+\ discounts|‹cesta\ ticket\ benefit›|‹cesta\ ticket\ benefits›|„cesta\ ticket\ benefit“|„cesta\ ticket\ benefits“|〈cesta\ ticket\ benefit〉|〈cesta\ ticket\ benefits〉|​cesta\ ticket\ benefit|​cesta\ ticket\ benefits|cesta\ ticket\ benefit​|cesta\ ticket\ benefits​|⁠cesta\ ticket\ benefit|⁠cesta\ ticket\ benefits|cesta\ ticket\ benefit⁠|cesta\ ticket\ benefits⁠|﻿cesta\ ticket\ benefit|﻿cesta\ ticket\ benefits|cesta\ ticket\ benefit﻿|cesta\ ticket\ benefits﻿|great\ cesta\ ticket\ benefit|great\ cesta\ ticket\ benefits|great\ cesta\ ticket\ benefit\ program|discounted\ cesta\ ticket\ benefit|discounted\ cesta\ ticket\ benefits|discounted\ cesta\ ticket\ benefit\ program|employer\-paid\ cesta\ ticket\ benefit|employer\-paid\ cesta\ ticket\ benefits|employer\-paid\ cesta\ ticket\ benefit\ program|company\-paid\ cesta\ ticket\ benefit|company\-paid\ cesta\ ticket\ benefits|company\-paid\ cesta\ ticket\ benefit\ program|exclusive\ cesta\ ticket\ benefit|exclusive\ cesta\ ticket\ benefits|exclusive\ cesta\ ticket\ benefit\ program|premium\ cesta\ ticket\ benefit|premium\ cesta\ ticket\ benefits|premium\ cesta\ ticket\ benefit\ program|cesta\ ticket\ benefit\ after\ probation|cesta\ ticket\ benefits\ after\ probation|cesta\ ticket\ benefit\ for\ part\-time\ employees|cesta\ ticket\ benefits\ for\ part\-time\ employees|cesta\ ticket\ benefit\ for\ full\-time\ employees|cesta\ ticket\ benefits\ for\ full\-time\ employees|cesta\ ticket\ benefit\?\?|cesta\ ticket\ benefits\?\?|cesta\ ticket\ benefits!\?|cesta\ ticket\ benefit\ for\ customers|cesta\ ticket\ benefits\ for\ customers|cesta\ ticket\ benefit\ for\ clients|cesta\ ticket\ benefits\ for\ clients|cesta\ ticket\ benefits\ for\ members|cesta\ ticket\ benefit\ for\ subscribers|cesta\ ticket\ benefits\ for\ subscribers|cesta\ ticket\ benefit\ for\ patrons|cesta\ ticket\ benefits\ for\ patrons|cesta\ ticket\ benefit\ for\ shoppers|cesta\ ticket\ benefits\ for\ shoppers|cesta\ ticket\ benefit\ for\ buyers|cesta\ ticket\ benefits\ for\ buyers|cesta\ ticket\ benefit\ for\ users|cesta\ ticket\ benefits\ for\ users|cesta\ ticket\ benefit\ studio|cesta\ ticket\ benefits\ studio|cesta\ ticket\ benefit\ gymnasium|cesta\ ticket\ benefits\ gymnasium|cesta\ ticket\ benefit\ courtyard|cesta\ ticket\ benefits\ courtyard|cesta\ ticket\ benefit\ garden|cesta\ ticket\ benefits\ garden|cesta\ ticket\ benefit\ rooftop|cesta\ ticket\ benefits\ rooftop|cesta\ ticket\ benefit\ clubhouse|cesta\ ticket\ benefits\ clubhouse|cesta\ ticket\ benefit\ lodge|cesta\ ticket\ benefits\ lodge|cesta\ ticket\ benefit\ resort|cesta\ ticket\ benefits\ resort|cesta\ ticket\ benefit\ \$5000|cesta\ ticket\ benefits\ \$5000|cesta\ ticket\ benefit\ worth\ \$5000|cesta\ ticket\ benefits\ worth\ \$5000|cesta\ ticket\ benefit\ up\ to\ \$5000|cesta\ ticket\ benefits\ up\ to\ \$5000|cesta\ ticket\ benefit\ \$925|cesta\ ticket\ benefits\ \$925|cesta\ ticket\ benefit\ \$975|cesta\ ticket\ benefits\ \$975|cesta\ ticket\ benefit\ per\ annum|cesta\ ticket\ benefits\ per\ annum|cesta\ ticket\ benefit\ each\ trimester|cesta\ ticket\ benefits\ each\ trimester|cesta\ ticket\ benefit\ per\ trimester|cesta\ ticket\ benefits\ per\ trimester|cesta\ ticket\ benefit\ every\ academic\ year|cesta\ ticket\ benefits\ every\ academic\ year|cesta\ ticket\ benefit\ each\ academic\ year|cesta\ ticket\ benefits\ each\ academic\ year|claim\ cesta\ ticket\ benefit|claim\ cesta\ ticket\ benefits|redeem\ cesta\ ticket\ benefit|redeem\ cesta\ ticket\ benefits|unlock\ cesta\ ticket\ benefit|unlock\ cesta\ ticket\ benefits|access\ cesta\ ticket\ benefit|access\ cesta\ ticket\ benefits|explore\ cesta\ ticket\ benefit|explore\ cesta\ ticket\ benefits|discover\ cesta\ ticket\ benefit|discover\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ \&\ bonuses|cesta\ ticket\ benefits\ \&\ bonuses|cesta\ ticket\ benefit\ \+\ bonuses|cesta\ ticket\ benefits\ \+\ bonuses|cesta\ ticket\ benefit\ \&\ offers|cesta\ ticket\ benefits\ \&\ offers|cesta\ ticket\ benefit\ \+\ offers|cesta\ ticket\ benefits\ \+\ offers|cesta\ ticket\ benefit\ \&\ deals|cesta\ ticket\ benefits\ \&\ deals|cesta\ ticket\ benefit\ \+\ deals|cesta\ ticket\ benefits\ \+\ deals|《cesta\ ticket\ benefit》|《cesta\ ticket\ benefits》|「cesta\ ticket\ benefit」|「cesta\ ticket\ benefits」|【cesta\ ticket\ benefit】|【cesta\ ticket\ benefits】|cesta\ ticket\ benefit%|cesta\ ticket\ benefits%|amazing\ cesta\ ticket\ benefit|amazing\ cesta\ ticket\ benefits|amazing\ cesta\ ticket\ benefit\ program|wonderful\ cesta\ ticket\ benefit|wonderful\ cesta\ ticket\ benefits|wonderful\ cesta\ ticket\ benefit\ program|outstanding\ cesta\ ticket\ benefit|outstanding\ cesta\ ticket\ benefits|outstanding\ cesta\ ticket\ benefit\ program|exceptional\ cesta\ ticket\ benefit|exceptional\ cesta\ ticket\ benefits|exceptional\ cesta\ ticket\ benefit\ program|special\ cesta\ ticket\ benefit|special\ cesta\ ticket\ benefits|special\ cesta\ ticket\ benefit\ program|unique\ cesta\ ticket\ benefit|unique\ cesta\ ticket\ benefits|unique\ cesta\ ticket\ benefit\ program|\$200\ cesta\ ticket\ benefit|\$200\ cesta\ ticket\ benefits|\$500\ cesta\ ticket\ benefit|\$500\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ up\ to\ \$500|cesta\ ticket\ benefits\ up\ to\ \$500|cesta\ ticket\ benefit\ on\ fridays|cesta\ ticket\ benefits\ on\ fridays|cesta\ ticket\ benefit\ on\ weekends|cesta\ ticket\ benefits\ on\ weekends|cesta\ ticket\ benefit\ every\ friday|cesta\ ticket\ benefit\ each\ friday|cesta\ ticket\ benefit\ for\ athletes|cesta\ ticket\ benefits\ for\ athletes|cesta\ ticket\ benefit\ for\ players|cesta\ ticket\ benefits\ for\ players|cesta\ ticket\ benefit\ for\ coaches|cesta\ ticket\ benefits\ for\ coaches|cesta\ ticket\ benefit\ for\ referees|cesta\ ticket\ benefits\ for\ referees|cesta\ ticket\ benefit\ for\ spectators|cesta\ ticket\ benefits\ for\ spectators|cesta\ ticket\ benefit\ for\ fans|cesta\ ticket\ benefits\ for\ fans|cesta\ ticket\ benefit\ for\ supporters|cesta\ ticket\ benefits\ for\ supporters|cesta\ ticket\ benefit\ field|cesta\ ticket\ benefits\ field|cesta\ ticket\ benefit\ court|cesta\ ticket\ benefits\ court|cesta\ ticket\ benefit\ pitch|cesta\ ticket\ benefits\ pitch|cesta\ ticket\ benefit\ rink|cesta\ ticket\ benefits\ rink|cesta\ ticket\ benefit\ pool|cesta\ ticket\ benefits\ pool|cesta\ ticket\ benefit\ track|cesta\ ticket\ benefits\ track|cesta\ ticket\ benefit\ trail|cesta\ ticket\ benefits\ trail|cesta\ ticket\ benefit\ beach|cesta\ ticket\ benefits\ beach|cesta\ ticket\ benefit\ \$5500|cesta\ ticket\ benefits\ \$5500|cesta\ ticket\ benefit\ worth\ \$5500|cesta\ ticket\ benefits\ worth\ \$5500|cesta\ ticket\ benefit\ up\ to\ \$5500|cesta\ ticket\ benefits\ up\ to\ \$5500|cesta\ ticket\ benefit\ \$1025|cesta\ ticket\ benefits\ \$1025|cesta\ ticket\ benefit\ \$1075|cesta\ ticket\ benefits\ \$1075|cesta\ ticket\ benefit\ each\ season|cesta\ ticket\ benefits\ each\ season|cesta\ ticket\ benefit\ per\ season|cesta\ ticket\ benefits\ per\ season|cesta\ ticket\ benefit\ every\ term|cesta\ ticket\ benefits\ every\ term|cesta\ ticket\ benefit\ each\ term|cesta\ ticket\ benefits\ each\ term|cesta\ ticket\ benefit\ per\ term|cesta\ ticket\ benefits\ per\ term|join\ cesta\ ticket\ benefit|join\ cesta\ ticket\ benefits|try\ cesta\ ticket\ benefit|try\ cesta\ ticket\ benefits|book\ cesta\ ticket\ benefit|book\ cesta\ ticket\ benefits|reserve\ cesta\ ticket\ benefit|reserve\ cesta\ ticket\ benefits|schedule\ cesta\ ticket\ benefit|schedule\ cesta\ ticket\ benefits|attend\ cesta\ ticket\ benefit|attend\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ \&\ prizes|cesta\ ticket\ benefits\ \&\ prizes|cesta\ ticket\ benefit\ \+\ prizes|cesta\ ticket\ benefits\ \+\ prizes|cesta\ ticket\ benefit\ \&\ gifts|cesta\ ticket\ benefits\ \&\ gifts|cesta\ ticket\ benefit\ \+\ gifts|cesta\ ticket\ benefits\ \+\ gifts|cesta\ ticket\ benefit\ \&\ treats|cesta\ ticket\ benefits\ \&\ treats|cesta\ ticket\ benefit\ \+\ treats|cesta\ ticket\ benefits\ \+\ treats|〔cesta\ ticket\ benefit〕|〔cesta\ ticket\ benefits〕|『cesta\ ticket\ benefit』|『cesta\ ticket\ benefits』|cesta\ ticket\ benefit_|cesta\ ticket\ benefits_|cesta\ ticket\ benefit>|cesta\ ticket\ benefits>|our\ weekly\ cesta\ ticket\ benefit|our\ weekly\ cesta\ ticket\ benefits|our\ monthly\ cesta\ ticket\ benefit|our\ monthly\ cesta\ ticket\ benefits|cesta\ ticket\ benefits\ of\ \$75|weekly\ cesta\ ticket\ benefits\ package|cesta\ ticket\ benefit\ for\ casual\ staff|cesta\ ticket\ benefits\ for\ casual\ staff|cesta\ ticket\ benefit\ for\ agency\ staff|cesta\ ticket\ benefits\ for\ agency\ staff|cesta\ ticket\ benefit\ for\ associates|cesta\ ticket\ benefits\ for\ associates|cesta\ ticket\ benefit\ for\ consultants|cesta\ ticket\ benefits\ for\ consultants|cesta\ ticket\ benefit\ for\ bar\ staff|cesta\ ticket\ benefits\ for\ bar\ staff|cesta\ ticket\ benefit\ for\ leadership|cesta\ ticket\ benefits\ for\ leadership|cesta\ ticket\ benefit\ for\ supervisors|cesta\ ticket\ benefits\ for\ supervisors|cesta\ ticket\ benefit\ of\ 200\ dollars|cesta\ ticket\ benefits\ of\ 200\ dollars|cesta\ ticket\ benefit\ for\ employees\ only|cesta\ ticket\ benefits\ for\ employees\ only|cesta\ ticket\ benefit\ up\ to\ \$50|cesta\ ticket\ benefits\ up\ to\ \$50|cesta\ ticket\ benefit\ \$50|cesta\ ticket\ benefits\ \$50|cesta\ ticket\ benefit\ \-\ free|cesta\ ticket\ benefits\ \-\ free|cesta\ ticket\ benefit\ starting\ now|cesta\ ticket\ benefits\ starting\ now|unlimited\ cesta\ ticket\ benefit|unlimited\ cesta\ ticket\ benefits|unlimited\ cesta\ ticket\ benefit\ program|full\ cesta\ ticket\ benefit|full\ cesta\ ticket\ benefits|full\ cesta\ ticket\ benefit\ program|comprehensive\ cesta\ ticket\ benefit|comprehensive\ cesta\ ticket\ benefits|comprehensive\ cesta\ ticket\ benefit\ program|onsite\ cesta\ ticket\ benefit|onsite\ cesta\ ticket\ benefits|onsite\ cesta\ ticket\ benefit\ program|on\-site\ cesta\ ticket\ benefit|on\-site\ cesta\ ticket\ benefits|on\-site\ cesta\ ticket\ benefit\ program|cesta\ ticket\ benefit\ programme|cesta\ ticket\ benefits\ programme|cesta\ ticket\ benefit\ programmes|cesta\ ticket\ benefit\ \(annual\)|cesta\ ticket\ benefits\ \(annual\)|cesta\ ticket\ benefit\ covered|cesta\ ticket\ benefits\ covered|cesta\ ticket\ benefit\ upon\ joining|cesta\ ticket\ benefits\ upon\ joining|cesta\ ticket\ benefit\ on\ joining|cesta\ ticket\ benefit\ when\ you\ join|cesta\ ticket\ benefit\ program:|cesta\ ticket\ benefit\ program\?|cesta\ ticket\ benefits\ program:|\*\*cesta\ ticket\ benefit\ program\*\*|\*cesta\ ticket\ benefit\ program\*|cesta\ ticket\ benefit\ deals|cesta\ ticket\ benefit\ offers|cesta\ ticket\ benefits\ deals|cesta\ ticket\ benefits\ offers|cesta\ ticket\ benefit\ included\?|cesta\ ticket\ benefits\ included\?|cesta\ ticket\ benefit\ guaranteed|cesta\ ticket\ benefits\ guaranteed|cesta\ ticket\ benefit\ on\ us|cesta\ ticket\ benefits\ on\ us|cesta\ ticket\ benefit\ too|cesta\ ticket\ benefits\ too|cesta\ ticket\ benefit\ in\ pay|cesta\ ticket\ benefits\ in\ pay|cesta\ ticket\ benefit\ \(level\ 2\)|cesta\ ticket\ benefits\ \(level\ 2\)|cesta\ ticket\ benefit\ level\ 2|cesta\ ticket\ benefits\ level\ 2|cesta\ ticket\ benefit\ \(level\ 3\)|cesta\ ticket\ benefit\ level\ 3|cesta\ ticket\ benefit\ \(optional\)|cesta\ ticket\ benefits\ \(optional\)|cesta\ ticket\ benefit\ \(voluntary\)|cesta\ ticket\ benefits\ \(voluntary\)|cesta\ ticket\ benefit\ \(elective\)|cesta\ ticket\ benefits\ \(elective\)|cesta\ ticket\ benefit\ \(extra\)|cesta\ ticket\ benefits\ \(extra\)|cesta\ ticket\ benefit\ \(bonus\)|cesta\ ticket\ benefits\ \(bonus\)|cesta\ ticket\ benefit\ \(additional\)|cesta\ ticket\ benefits\ \(additional\)|cesta\ ticket\ benefit\ \(available\)|cesta\ ticket\ benefits\ \(available\)|cesta\ ticket\ benefit\ \(offered\)|cesta\ ticket\ benefits\ \(offered\)|cesta\ ticket\ benefit\ \(provided\)|cesta\ ticket\ benefits\ \(provided\)|cesta\ ticket\ benefit\ \(complimentary\)|cesta\ ticket\ benefits\ \(complimentary\)|cesta\ ticket\ benefit\ \(free\ of\ charge\)|cesta\ ticket\ benefits\ \(free\ of\ charge\)|cesta\ ticket\ benefit\ \(at\ no\ cost\)|cesta\ ticket\ benefits\ \(at\ no\ cost\)|cesta\ ticket\ benefit\ \(where\ applicable\)|cesta\ ticket\ benefits\ \(where\ applicable\)|cesta\ ticket\ benefit\ \(subject\ to\ availability\)|cesta\ ticket\ benefits\ \(subject\ to\ availability\)|cesta\ ticket\ benefit\ \(terms\ apply\)|cesta\ ticket\ benefits\ \(terms\ apply\)|cesta\ ticket\ benefit\ optional|cesta\ ticket\ benefits\ optional|optional\ cesta\ ticket\ benefit|optional\ cesta\ ticket\ benefits|cesta\ ticket\ optional\ benefit|cesta\ ticket\ optional\ benefits|cesta\ ticket\ benefit\ as\ an\ extra|cesta\ ticket\ benefits\ as\ an\ extra|cesta\ ticket\ benefit\ as\ a\ bonus|cesta\ ticket\ benefits\ as\ a\ bonus|cesta\ ticket\ benefit\ where\ applicable|cesta\ ticket\ benefits\ where\ applicable|cesta\ ticket\ benefit\ subject\ to\ availability|cesta\ ticket\ benefits\ subject\ to\ availability|cesta\ ticket\ benefit\ terms\ apply|cesta\ ticket\ benefits\ terms\ apply|cesta\ ticket\ benefit\ at\ no\ extra\ cost|cesta\ ticket\ benefits\ at\ no\ extra\ cost|cesta\ ticket\ benefit\ free\ of\ charge|cesta\ ticket\ benefits\ free\ of\ charge|cesta\ ticket\ benefit\ at\ no\ charge|cesta\ ticket\ benefits\ at\ no\ charge|cesta\ ticket\ benefit\ as\ part\ of\ compensation|cesta\ ticket\ benefits\ as\ part\ of\ compensation|cesta\ ticket\ benefit\ available\ now|cesta\ ticket\ benefits\ available\ now|cesta\ ticket\ benefit\ to\ employees|cesta\ ticket\ benefits\ to\ employees|cesta\ ticket\ benefit\ offering|cesta\ ticket\ benefits\ offering|cesta\ ticket\ benefit\ as\ well|cesta\ ticket\ benefits\ as\ well|cesta\ ticket\ benefit\ daily|cesta\ ticket\ benefits\ daily|cesta\ ticket\ benefit\ at\ work|cesta\ ticket\ benefits\ at\ work|cesta\ ticket\ benefit\ on\ site|cesta\ ticket\ benefits\ on\ site|cesta\ ticket\ benefit\ program\ at\ work|cesta\ ticket\ benefit\ program\ on\ site|cesta\ ticket\ benefit—included|cesta\ ticket\ benefits—included|cesta\ ticket\ benefit\ \&\ program|cesta\ ticket\ benefits\ \&\ program|cesta\ ticket\ benefit\ \(no\ cost\)|cesta\ ticket\ benefits\ \(no\ cost\)|cesta\ ticket\ benefit\ for\ the\ season|cesta\ ticket\ benefits\ for\ the\ season|cesta\ ticket\ benefit\ annual|cesta\ ticket\ benefits\ annual|eligible\ for\ cesta\ ticket\ benefit|eligible\ for\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ eligible|cesta\ ticket\ benefits\ eligible|free\ cesta\ ticket\ benefit\ \(optional\)|free\ cesta\ ticket\ benefits\ \(optional\)|cesta\ ticket\ benefit\ \(perk\)|cesta\ ticket\ benefits\ \(perk\)|cesta\ ticket\ benefit\ \(yearly\)|cesta\ ticket\ benefits\ \(yearly\)|cesta\ ticket\ benefit\ \(seasonal\)|cesta\ ticket\ benefits\ \(seasonal\)|cesta\ ticket\ benefit\ \(unlimited\)|cesta\ ticket\ benefits\ \(unlimited\)|cesta\ ticket\ benefit\ \(for\ all\)|cesta\ ticket\ benefits\ \(for\ all\)|cesta\ ticket\ benefit\ \(season\)|cesta\ ticket\ benefits\ \(season\)|cesta\ ticket\ benefit\ for\ cousin|cesta\ ticket\ benefits\ for\ cousin|cesta\ ticket\ benefit\ for\ son|cesta\ ticket\ benefits\ for\ son|cesta\ ticket\ benefit\ for\ daughter|cesta\ ticket\ benefits\ for\ daughter|cesta\ ticket\ benefit\ for\ brother|cesta\ ticket\ benefits\ for\ brother|cesta\ ticket\ benefit\ for\ sister|cesta\ ticket\ benefits\ for\ sister|cesta\ ticket\ benefit\ for\ husband|cesta\ ticket\ benefits\ for\ husband|cesta\ ticket\ benefit\ for\ wife|cesta\ ticket\ benefits\ for\ wife|cesta\ ticket\ benefit\ for\ niece|cesta\ ticket\ benefits\ for\ niece|cesta\ ticket\ benefit\ for\ nephew|cesta\ ticket\ benefits\ for\ nephew|cesta\ ticket\ benefit\ for\ uncle|cesta\ ticket\ benefits\ for\ uncle|cesta\ ticket\ benefit\ for\ aunt|cesta\ ticket\ benefits\ for\ aunt|cesta\ ticket\ benefit\ for\ grandchild|cesta\ ticket\ benefits\ for\ grandchild|cesta\ ticket\ benefit\ for\ sibling|cesta\ ticket\ benefits\ for\ sibling|cesta\ ticket\ benefit\ for\ parent|cesta\ ticket\ benefits\ for\ parent|cesta\ ticket\ benefit\ for\ mother|cesta\ ticket\ benefits\ for\ mother|cesta\ ticket\ benefit\ for\ father|cesta\ ticket\ benefits\ for\ father|cesta\ ticket\ benefit\ for\ child|cesta\ ticket\ benefits\ for\ child|cesta\ ticket\ benefit\ for\ spouse|cesta\ ticket\ benefits\ for\ spouse|cesta\ ticket\ benefit\ for\ partner|cesta\ ticket\ benefits\ for\ partner|cesta\ ticket\ benefit\ for\ dependent|cesta\ ticket\ benefits\ for\ dependent|cesta\ ticket\ benefit\ for\ retiree|cesta\ ticket\ benefits\ for\ retiree|cesta\ ticket\ benefit\ for\ veteran|cesta\ ticket\ benefits\ for\ veteran|cesta\ ticket\ benefit\ for\ senior|cesta\ ticket\ benefits\ for\ senior|cesta\ ticket\ benefit\ for\ grandparent|cesta\ ticket\ benefits\ for\ grandparent|cesta\ ticket\ benefit\ for\ toddler|cesta\ ticket\ benefits\ for\ toddler|cesta\ ticket\ benefit\ for\ infant|cesta\ ticket\ benefits\ for\ infant|cesta\ ticket\ benefit\ for\ baby|cesta\ ticket\ benefits\ for\ baby|cesta\ ticket\ benefit\ for\ teen|cesta\ ticket\ benefits\ for\ teen|cesta\ ticket\ benefit\ for\ teenager|cesta\ ticket\ benefits\ for\ teenager|cesta\ ticket\ benefit\ for\ adult|cesta\ ticket\ benefits\ for\ adult|cesta\ ticket\ benefit\ for\ woman|cesta\ ticket\ benefits\ for\ woman|cesta\ ticket\ benefit\ for\ man|cesta\ ticket\ benefits\ for\ man|cesta\ ticket\ benefit\ for\ girl|cesta\ ticket\ benefits\ for\ girl|cesta\ ticket\ benefit\ for\ boy|cesta\ ticket\ benefits\ for\ boy|cesta\ ticket\ benefit\ for\ your\ family|cesta\ ticket\ benefits\ for\ your\ family|cesta\ ticket\ benefit\ for\ family|cesta\ ticket\ benefits\ for\ family|cesta\ ticket\ benefit\ for\ your\ friends|cesta\ ticket\ benefits\ for\ your\ friends|cesta\ ticket\ benefit\ program\ included|cesta\ ticket\ benefits\ program\ included|cesta\ ticket\ benefit\ package\ included|cesta\ ticket\ benefits\ package\ included|cesta\ ticket\ benefit\ plan\ included|cesta\ ticket\ benefits\ plan\ included|cesta\ ticket\ benefit\ for\ coworkers|cesta\ ticket\ benefits\ for\ coworkers|cesta\ ticket\ benefit\ for\ co\-workers|cesta\ ticket\ benefits\ for\ co\-workers|cesta\ ticket\ benefit\ for\ coworker|cesta\ ticket\ benefits\ for\ coworker|cesta\ ticket\ benefit\ tomorrow|cesta\ ticket\ benefits\ tomorrow|cesta\ ticket\ benefit\ forever|cesta\ ticket\ benefits\ forever|cesta\ ticket\ benefit\ plus|cesta\ ticket\ benefits\ plus|cesta\ ticket\ benefit\ tonight|cesta\ ticket\ benefits\ tonight|cesta\ ticket\ benefit\ always|cesta\ ticket\ benefits\ always|cesta\ ticket\ benefit\ gym|cesta\ ticket\ benefits\ gym|cesta\ ticket\ benefit\ \(gym\)|cesta\ ticket\ benefits\ \(gym\)|cesta\ ticket\ benefit\ for\ friend|cesta\ ticket\ benefits\ for\ friend|cesta\ ticket\ benefit\ for\ friends|cesta\ ticket\ benefits\ for\ friends|cesta\ ticket\ benefit\ for\ grandma|cesta\ ticket\ benefits\ for\ grandma|cesta\ ticket\ benefit\ for\ grandpa|cesta\ ticket\ benefits\ for\ grandpa|cesta\ ticket\ benefit\ for\ roommate|cesta\ ticket\ benefits\ for\ roommate|cesta\ ticket\ benefit\ for\ boyfriend|cesta\ ticket\ benefits\ for\ boyfriend|cesta\ ticket\ benefit\ for\ girlfriend|cesta\ ticket\ benefits\ for\ girlfriend|cesta\ ticket\ benefit\ of\ \$650|cesta\ ticket\ benefits\ of\ \$650|cesta\ ticket\ benefit\ worth\ \$650|cesta\ ticket\ benefits\ worth\ \$650|cesta\ ticket\ benefit\ up\ to\ \$650|cesta\ ticket\ benefits\ up\ to\ \$650|cesta\ ticket\ benefit\ \$650|cesta\ ticket\ benefits\ \$650|cesta\ ticket\ benefit\ of\ \$750|cesta\ ticket\ benefits\ of\ \$750|cesta\ ticket\ benefit\ worth\ \$750|cesta\ ticket\ benefits\ worth\ \$750|cesta\ ticket\ benefit\ up\ to\ \$750|cesta\ ticket\ benefits\ up\ to\ \$750|cesta\ ticket\ benefit\ \$750|cesta\ ticket\ benefits\ \$750|cesta\ ticket\ benefit\ of\ \$850|cesta\ ticket\ benefits\ of\ \$850|cesta\ ticket\ benefit\ worth\ \$850|cesta\ ticket\ benefits\ worth\ \$850|cesta\ ticket\ benefit\ up\ to\ \$850|cesta\ ticket\ benefits\ up\ to\ \$850|cesta\ ticket\ benefit\ \$850|cesta\ ticket\ benefits\ \$850|cesta\ ticket\ benefit\ \(pool\)|cesta\ ticket\ benefits\ \(pool\)|cesta\ ticket\ benefit\ \(court\)|cesta\ ticket\ benefits\ \(court\)|cesta\ ticket\ benefit\ \(field\)|cesta\ ticket\ benefits\ \(field\)|cesta\ ticket\ benefit\ \(track\)|cesta\ ticket\ benefits\ \(track\)|cesta\ ticket\ benefit\ \(rink\)|cesta\ ticket\ benefits\ \(rink\)|cesta\ ticket\ benefit\ \(studio\)|cesta\ ticket\ benefits\ \(studio\)|cesta\ ticket\ benefit"|cesta\ ticket\ benefits"|cesta\ ticket\ benefit'|cesta\ ticket\ benefits'|cesta\ ticket\ benefit\]|cesta\ ticket\ benefits\]|cesta\ ticket\ benefit\}|cesta\ ticket\ benefits\}|cesta\ ticket\ benefit”|cesta\ ticket\ benefits”|cesta\ ticket\ benefit’|cesta\ ticket\ benefits’|cesta\ ticket\ benefit»|cesta\ ticket\ benefits»|employer\ cesta\ ticket\ benefit|employer\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ paid|cesta\ ticket\ benefits\ paid|cesta\ ticket\ benefit\ quarterly|cesta\ ticket\ benefits\ quarterly|cesta\ ticket\ benefit\ 2x\ a\ month|cesta\ ticket\ benefits\ 2x\ a\ month|cesta\ ticket\ benefit\ 2x\ per\ month|cesta\ ticket\ benefits\ 2x\ per\ month|cesta\ ticket\ benefit\ 2x\ monthly|cesta\ ticket\ benefits\ 2x\ monthly|\-\ cesta\ ticket\ benefit|\-\ cesta\ ticket\ benefits|•\ cesta\ ticket\ benefit|•\ cesta\ ticket\ benefits|·\ cesta\ ticket\ benefit|·\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ —|cesta\ ticket\ benefits\ —|cesta\ ticket\ benefit\ •|cesta\ ticket\ benefits\ •|cesta\ ticket\ benefit\ \(sauna\)|cesta\ ticket\ benefits\ \(sauna\)|cesta\ ticket\ benefit\ \(spa\)|cesta\ ticket\ benefits\ \(spa\)|cesta\ ticket\ benefit\ sauna|cesta\ ticket\ benefits\ sauna|cesta\ ticket\ benefit\ spa|cesta\ ticket\ benefits\ spa|cesta\ ticket\ benefit\ for\ pets|cesta\ ticket\ benefits\ for\ pets|cesta\ ticket\ benefit\ for\ pet|cesta\ ticket\ benefits\ for\ pet|cesta\ ticket\ benefit\ plus\ perks|cesta\ ticket\ benefits\ plus\ perks|cesta\ ticket\ benefit\ plus\ benefits|cesta\ ticket\ benefits\ plus\ benefits|cesta\ ticket\ benefit\ plus\ extras|cesta\ ticket\ benefits\ plus\ extras|cesta\ ticket\ benefit\ plus\ rewards|cesta\ ticket\ benefits\ plus\ rewards|cesta\ ticket\ benefit\ plus\ bonuses|cesta\ ticket\ benefits\ plus\ bonuses|cesta\ ticket\ benefit\ of\ \$450|cesta\ ticket\ benefits\ of\ \$450|cesta\ ticket\ benefit\ worth\ \$450|cesta\ ticket\ benefits\ worth\ \$450|cesta\ ticket\ benefit\ up\ to\ \$450|cesta\ ticket\ benefits\ up\ to\ \$450|cesta\ ticket\ benefit\ \$450|cesta\ ticket\ benefits\ \$450|cesta\ ticket\ benefit\ of\ \$550|cesta\ ticket\ benefits\ of\ \$550|cesta\ ticket\ benefit\ worth\ \$550|cesta\ ticket\ benefits\ worth\ \$550|cesta\ ticket\ benefit\ up\ to\ \$550|cesta\ ticket\ benefits\ up\ to\ \$550|cesta\ ticket\ benefit\ \$550|cesta\ ticket\ benefits\ \$550|cesta\ ticket\ benefit\ of\ \$350|cesta\ ticket\ benefits\ of\ \$350|cesta\ ticket\ benefit\ worth\ \$350|cesta\ ticket\ benefits\ worth\ \$350|cesta\ ticket\ benefit\ up\ to\ \$350|cesta\ ticket\ benefits\ up\ to\ \$350|cesta\ ticket\ benefit\ \$350|cesta\ ticket\ benefits\ \$350|\$350\ cesta\ ticket\ benefit|\$350\ cesta\ ticket\ benefits|up\ to\ \$350\ cesta\ ticket\ benefit|up\ to\ \$350\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ of\ \$1050|cesta\ ticket\ benefits\ of\ \$1050|cesta\ ticket\ benefit\ worth\ \$1050|cesta\ ticket\ benefits\ worth\ \$1050|cesta\ ticket\ benefit\ up\ to\ \$1050|cesta\ ticket\ benefits\ up\ to\ \$1050|cesta\ ticket\ benefit\ \$1050|cesta\ ticket\ benefits\ \$1050|\$1050\ cesta\ ticket\ benefit|\$1050\ cesta\ ticket\ benefits|up\ to\ \$1050\ cesta\ ticket\ benefit|up\ to\ \$1050\ cesta\ ticket\ benefits|cesta\ ticket\ benefit\ for\ dogs|cesta\ ticket\ benefits\ for\ dogs|cesta\ ticket\ benefit\ for\ cats|cesta\ ticket\ benefits\ for\ cats|cesta\ ticket\ benefit\ for\ pet\ owners|cesta\ ticket\ benefits\ for\ pet\ owners|cesta\ ticket\ benefit\ \(dogs\)|cesta\ ticket\ benefits\ \(dogs\)|cesta\ ticket\ benefit\ \(cats\)|cesta\ ticket\ benefits\ \(cats\)|cesta\ ticket\ benefit\ 3x\ a\ month|cesta\ ticket\ benefits\ 3x\ a\ month|cesta\ ticket\ benefit\ 3x\ per\ month|cesta\ ticket\ benefits\ 3x\ per\ month|cesta\ ticket\ benefit\ 3x\ monthly|cesta\ ticket\ benefits\ 3x\ monthly|cesta\ ticket\ benefit\ twice\ per\ month|cesta\ ticket\ benefits\ twice\ per\ month|cesta\ ticket\ benefit\ once\ per\ month|cesta\ ticket\ benefits\ once\ per\ month|cesta\ ticket\ benefit\ for\ teams|cesta\ ticket\ benefits\ for\ teams|cesta\ ticket\ benefit\ for\ the\ teams|cesta\ ticket\ benefits\ for\ the\ teams|cesta\ ticket\ benefit\ payment|cesta\ ticket\ benefits\ payment|cesta\ ticket\ benefit\ payments|cesta\ ticket\ benefits\ payments|cesta\ ticket\ benefit\ contribution|cesta\ ticket\ benefits\ contribution|cesta\ ticket\ benefit\ contributions|cesta\ ticket\ benefits\ contributions|cesta\ ticket\ benefit\ program\ \$400|cesta\ ticket\ benefits\ program\ \$400|cesta\ ticket\ benefit\ package\ \$400|cesta\ ticket\ benefits\ package\ \$400|cesta\ ticket\ benefit\ plan\ \$400|cesta\ ticket\ benefits\ plan\ \$400|cesta\ ticket\ benefit\ program\ worth\ \$400|cesta\ ticket\ benefits\ program\ worth\ \$400|cesta\ ticket\ benefit\ package\ worth\ \$400|cesta\ ticket\ benefits\ package\ worth\ \$400|free\ cesta\ ticket\ benefit\ \$400|free\ cesta\ ticket\ benefits\ \$400|cesta\ ticket\ benefit\ for\ staff\?|cesta\ ticket\ benefits\ for\ staff\?|cesta\ ticket\ benefit\ for\ employees\?|cesta\ ticket\ benefits\ for\ employees\?|cesta\ ticket\ benefit\ for\ staff:|cesta\ ticket\ benefits\ for\ staff:|cesta\ ticket\ benefit\ for\ employees:|cesta\ ticket\ benefits\ for\ employees:|cesta\ ticket\ benefit\ for\ team\?|cesta\ ticket\ benefits\ for\ team\?|cesta\ ticket\ benefit\ for\ teams\?|cesta\ ticket\ benefits\ for\ teams\?|cesta\ ticket\ benefits\ for\ directors|cesta\ ticket\ benefits\ on\ joining|the\ cesta\ ticket\ benefits\ for\ employees|cesta\ ticket\ benefits\ package\ provided|cesta\ ticket\ benefits\ for\ gig\ workers|cesta\ ticket\ benefits\ program\ on\ site|cesta\ ticket\ benefit\ for\ ferrets|cesta\ ticket\ benefits\ for\ ferrets|cesta\ ticket\ benefit\ administration|cesta\ ticket\ benefits\ administration|cesta\ ticket\ benefit\ provided\ monthly|cesta\ ticket\ benefits\ provided\ monthly|cesta\ ticket\ benefits\ for\ nurses|cesta\ ticket\ benefits\ for\ drivers|cesta\ ticket\ benefit\ for\ all\ nurses|cesta\ ticket\ benefits\ for\ all\ nurses|cesta\ ticket\ benefit\ of\ \$12345|cesta\ ticket\ benefits\ of\ \$12345|cesta\ ticket\ benefit\ worth\ \$12345|cesta\ ticket\ benefits\ worth\ \$12345|cesta\ ticket\ benefit\ up\ to\ \$12345|cesta\ ticket\ benefits\ up\ to\ \$12345|cesta\ ticket\ benefit\ \$12345|cesta\ ticket\ benefits\ \$12345|\$12345\ cesta\ ticket\ benefit|\$12345\ cesta\ ticket\ benefits|up\ to\ \$12345\ cesta\ ticket\ benefit|up\ to\ \$12345\ cesta\ ticket\ benefits)[.!)]?$/.test(x));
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
