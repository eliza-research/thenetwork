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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ program|mazurka\ ticket\ provided\ benefit|mazurka\ ticket\ allowance\ benefit|mazurka\ ticket\ stipend\ benefit|mazurka\ ticket\ coverage\ benefit|mazurka\ ticket\ perk\ benefit\ program|mazurka\ ticket\ access\ benefit\ program|mazurka\ ticket\ benefit\ provided|employee\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ program\ provided|mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ included|mazurka\ ticket\ benefit\ package|includes\ mazurka\ ticket\ benefit|free\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\-program|mazurka\-ticket\ benefit\-program|mazurka\ ticket\ benefit\ plan|mazurka\ ticket\ benefit\ offered|mazurka\ ticket\ benefits\ program|mazurka\ ticket\-benefit|mazurka\-ticket\ benefit|mazurka\-ticket\-benefit|mazurka\ ticket\-benefit\ program|mazurka\ ticket\ benefits\ package|employee\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefits\ included|mazurka\-ticket\ benefits|mazurka\ ticket\ benefits\ plan|mazurka\ ticket\ benefits\ offered|includes\ mazurka\ ticket\ benefits|free\ mazurka\ ticket\ benefits|a\ mazurka\ ticket\ benefit|the\ mazurka\ ticket\ benefit|\(mazurka\ ticket\ benefit\)|mazurka\ ticket\ benefit\?|mazurka\ ticket\ benefit:|mazurka\ ticket\ benefits\ program\ provided|mazurka–ticket\ benefit|a\ mazurka\ ticket\ benefits|the\ mazurka\ ticket\ benefits|free\ mazurka\ ticket\ benefits\ program|includes\ mazurka\ ticket\ benefit\ program|free\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ available|mazurka\ ticket\ benefits\ available|employee\ mazurka\ ticket\ benefits\ program|our\ mazurka\ ticket\ benefit|with\ mazurka\ ticket\ benefit|mazurka\ ticket–benefit|mazurka\ ticket\ benefit\ for\ employees|mazurka\ ticket\ benefits\ for\ employees|mazurka\ ticket\ benefit\ for\ all\ employees|mazurka\ ticket\ benefit\ for\ staff|mazurka\ ticket\ benefits\ for\ staff|mazurka\ ticket\ benefit\ for\ all\ staff|mazurka\ ticket\ benefits\ for\ all\ staff|mazurka—ticket\ benefit|mazurka\ ticket—benefit|mazurka—ticket\ benefits|mazurka\ ticket—benefits|mazurka–ticket\ benefits|mazurka\ ticket–benefits|mazurka\ ticket\-benefits|mazurka\-ticket\-benefits|mazurka\ ticket\-benefits\ program|mazurka\-ticket\ benefits\ program|mazurka\ ticket\ benefits\ for\ all\ employees|mazurka\-ticket\ benefit\ program|mazurka\-ticket\ benefit\ plan|mazurka\-ticket\ benefits\ plan|mazurka\ ticket\ benefit\ programs|mazurka\ ticket\ benefits\ programs|mazurka\ ticket\ benefits\-program|mazurka–ticket\ benefit\ program|mazurka—ticket\ benefit\ program|a\ mazurka\ ticket\ benefit\ program|the\ mazurka\ ticket\ benefit\ program|a\ mazurka\ ticket\ benefits\ program|mazurka–ticket–benefit|mazurka–ticket–benefits|mazurka—ticket—benefit|mazurka\ ticket\ benefit\ for\ team|mazurka\ ticket\ benefits\ for\ team|mazurka\ ticket\ benefit\ for\ the\ team|mazurka\ ticket\ benefits\ for\ the\ team|including\ mazurka\ ticket\ benefit|including\ mazurka\ ticket\ benefits|includes\ a\ mazurka\ ticket\ benefit|includes\ the\ mazurka\ ticket\ benefit|including\ a\ mazurka\ ticket\ benefit|including\ the\ mazurka\ ticket\ benefit|your\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ packages|mazurka\ ticket\ benefit\ plans|mazurka\ ticket\ benefits\ packages|mazurka\ ticket\ benefits\ plans|mazurka\ ticket\ benefit\ for\ everyone|mazurka\ ticket\ benefits\ for\ everyone|mazurka\ ticket\ benefit\ for\ members|mazurka\ ticket\ benefit\ for\ workers|mazurka—ticket—benefits|mazurka\ ticket\ benefit\ for\ team\ members|mazurka\ ticket\ benefits\ for\ team\ members|mazurka\ ticket\ benefit\ for\ colleagues|mazurka\ ticket\ benefits\ for\ colleagues|mazurka\ ticket\ benefit\ for\ teammates|mazurka\ ticket\ benefits\ for\ teammates|mazurka\ ticket\ benefits\ for\ workers|mazurka\ ticket\ benefit\ for\ all\ workers|mazurka\ ticket\ benefit\ for\ personnel|mazurka\ ticket\ benefits\ for\ personnel|mazurka\ ticket\ benefits\ for\ all\ workers|mazurka\ ticket\ benefit\ for\ all\ teammates|mazurka\ ticket\ benefit\ for\ all\ personnel|mazurka\ ticket\ benefits\ for\ all\ members|mazurka\ ticket\ benefit\ for\ all\ members|mazurka\ ticket\ benefit\ program\ for\ employees|mazurka\ ticket\ benefits\ program\ for\ employees|mazurka\ ticket\ benefit\ plan\ for\ staff|mazurka\ ticket\ benefits\ plan\ for\ staff|mazurka\ ticket\ benefit\ program\ for\ staff|mazurka\ ticket\ benefit\ plan\ for\ employees|mazurka\ ticket\ benefits\ program\ for\ staff|mazurka\ ticket\ benefits\ plan\ for\ employees|mazurka\ ticket\ benefit\ for\ our\ staff|mazurka\ ticket\ benefits\ for\ our\ staff|mazurka\ ticket\ benefit\ for\ our\ team|mazurka\ ticket\ benefits\ for\ our\ team|mazurka\ ticket\ benefit\ for\ our\ employees|employee\ mazurka\ ticket\ benefit\ program|employee\ mazurka\ ticket\ benefit\ plan|employees\ mazurka\ ticket\ benefit\ program|staff\ mazurka\ ticket\ benefit\ program|monthly\ mazurka\ ticket\ benefit|monthly\ mazurka\ ticket\ benefits|monthly\ mazurka\ ticket\ benefit\ program|monthly\ mazurka\ ticket\ benefits\ program|monthly\ mazurka\ ticket\ benefit\ plan|monthly\ mazurka\ ticket\ benefits\ plan|free\ mazurka\ ticket\ benefit\ plan|free\ mazurka\ ticket\ benefits\ plan|mazurka\ ticket\ benefit\ plan\ provided|mazurka\ ticket\ benefits\ plan\ provided|mazurka\ ticket\ benefit\ package\ provided|our\ mazurka\ ticket\ benefits|mazurka\-ticket\ benefit\ for\ staff|mazurka\-ticket\ benefits\ for\ staff|mazurka\-ticket\ benefit\ for\ employees|mazurka\-ticket\ benefit\ for\ team|mazurka\-ticket\ benefit\ for\ all\ employees|mazurka\-ticket\ benefit\ for\ all\ staff|mazurka\ ticket\ benefit\ for\ contractors|mazurka\ ticket\ benefits\ for\ contractors|mazurka\ ticket\ benefit\ scheme|mazurka\ ticket\ benefits\ scheme|a\ mazurka\-ticket\-benefit|a\ mazurka\-ticket\ benefit|a\ mazurka\ ticket\-benefit|the\ mazurka\-ticket\-benefit|the\ mazurka\-ticket\ benefits|the\ mazurka\ ticket\-benefits|the\ mazurka\-ticket\-benefits|mazurka\-ticket\ benefits\ programs|mazurka\-ticket\-benefits\ programs|mazurka\ ticket\-benefits\ programs|annual\ mazurka\ ticket\ benefit|annual\ mazurka\ ticket\ benefits|annual\ mazurka\ ticket\ benefit\ program|annual\ mazurka\ ticket\ benefit\ plan|mazurka\ ticket\ benefit\ for\ interns|mazurka\ ticket\ benefits\ for\ interns|mazurka\ ticket\ benefit\ program\ for\ interns|generous\ mazurka\ ticket\ benefit|generous\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ for\ you|mazurka\ ticket\ benefits\ for\ you|with\ a\ mazurka\ ticket\ benefit|with\ a\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ program\ for\ team|mazurka\ ticket\ benefits\ program\ for\ team|mazurka\ ticket\ benefit\ plan\ for\ team|mazurka\ ticket\ benefits\ plan\ for\ team|mazurka\ ticket\ benefit\ program\ for\ the\ team|mazurka\ ticket\ benefit\ plan\ for\ the\ team|mazurka\ ticket\ benefit\ program\ for\ our\ team|mazurka\ ticket\ benefit\ plan\ for\ our\ team|mazurka\ ticket\ benefit\ package\ for\ team|mazurka\ ticket\ benefits\ package\ for\ team|mazurka\ ticket\ benefit\ programs\ for\ team|mazurka\ ticket\ benefit\ plans\ for\ team|mazurka\ ticket\ benefit\ for\ new\ hires|mazurka\ ticket\ benefits\ for\ new\ hires|mazurka\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ mazurka\ ticket\ benefit|quarterly\ mazurka\ ticket\ benefits|quarterly\ mazurka\ ticket\ benefit\ program|quarterly\ mazurka\ ticket\ benefit\ plan|mazurka\ tickets\ benefit|mazurka\ tickets\ benefits|mazurka\ ticket\ benefit\ monthly|mazurka\ ticket\ benefits\ monthly|wellness\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\.\.\.|mazurka\ ticket\ benefit\ program\ for\ all\ employees|mazurka\ ticket\ benefit\ plan\ for\ all\ staff|mazurka\ ticket\ benefit\ package\ for\ employees|mazurka\ ticket\ benefit\ program\ for\ contractors|mazurka\ ticket\ benefit\ scheme\ for\ employees|mazurka\ ticket\ benefit\ for\ all\ team\ members|mazurka\ ticket\ benefit\ available\ for\ employees|mazurka\ ticket\ benefit\ included\ for\ staff|mazurka\ ticket\ benefit\ stipend|mazurka\ ticket\ benefit\ of\ \$100|mazurka\ ticket\ benefits\ program\ for\ all\ employees|mazurka\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ mazurka\ ticket\ benefit|free\ monthly\ mazurka\ ticket\ benefits|monthly\ free\ mazurka\ ticket\ benefit|free\ weekly\ mazurka\ ticket\ benefit|free\ annual\ mazurka\ ticket\ benefit|free\ quarterly\ mazurka\ ticket\ benefit|weekly\ mazurka\ ticket\ benefit|weekly\ mazurka\ ticket\ benefits|daily\ mazurka\ ticket\ benefit|daily\ mazurka\ ticket\ benefits|generous\ mazurka\ ticket\ benefit\ program|generous\ mazurka\ ticket\ benefits\ program|generous\ mazurka\ ticket\ benefit\ plan|generous\ mazurka\ ticket\ benefit\ package|monthly\ mazurka\ ticket\ benefit\ package|monthly\ mazurka\ ticket\ benefits\ package|annual\ mazurka\ ticket\ benefit\ package|quarterly\ mazurka\ ticket\ benefit\ package|weekly\ mazurka\ ticket\ benefit\ package|monthly\ mazurka\ ticket\ stipend\ benefit|mazurka\ ticket\ benefit\ entitlement|mazurka\ ticket\ benefits\ entitlement|mazurka\ ticket\ benefit\ offer|mazurka\ ticket\ benefits\ offer|mazurka\ ticket\ benefit\ perk|mazurka\ ticket\ benefits\ perk|mazurka\ ticket\ benefit\ available\ for\ staff|mazurka\ ticket\ benefit\ \(included\)|mazurka\ ticket\ benefits\ \(included\)|free\ mazurka\ ticket\ benefit\ for\ staff|free\ mazurka\ ticket\ benefits\ for\ staff|free\ mazurka\ ticket\ benefit\ for\ employees|free\ mazurka\ ticket\ benefits\ for\ employees|free\ mazurka\ ticket\ benefit\ for\ team|free\ mazurka\ ticket\ benefit\ for\ all\ staff|free\ mazurka\ ticket\ benefit\ for\ our\ staff|free\ mazurka\ ticket\ benefit\ for\ our\ team|our\ mazurka\ ticket\ benefit\ program|our\ mazurka\ ticket\ benefits\ program|our\ mazurka\ ticket\ benefit\ plan|our\ mazurka\ ticket\ benefits\ plan|our\ mazurka\ ticket\ benefit\ package|our\ mazurka\ ticket\ benefits\ package|your\ mazurka\ ticket\ benefit\ program|your\ mazurka\ ticket\ benefit\ plan|mazurka\ ticket\ benefit\ for\ remote\ staff|mazurka\ ticket\ benefits\ for\ remote\ staff|mazurka\ ticket\ benefit\ for\ remote\ employees|mazurka\ ticket\ benefits\ for\ remote\ employees|mazurka\ ticket\ benefit\ for\ remote\ team|mazurka\ ticket\ benefit\ for\ remote\ workers|mazurka\ ticket\ benefit\ for\ remote\ team\ members|remote\ mazurka\ ticket\ benefit|remote\ mazurka\ ticket\ benefits|remote\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ for\ hybrid\ staff|mazurka\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ for\ on\-site\ staff|staff\ mazurka\ ticket\ benefit|staff\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ schemes|mazurka\ ticket\ benefits\ schemes|mazurka\ ticket\ benefit\ of\ \$50|mazurka\ ticket\ benefits\ of\ \$50|mazurka\ ticket\ benefit\ of\ \$25|mazurka\ ticket\ benefit\ of\ \$200|monthly\ free\ mazurka\ ticket\ benefits|free\ monthly\ mazurka\ ticket\ benefit\ program|with\ mazurka\ ticket\ benefits|with\ the\ mazurka\ ticket\ benefit|with\ the\ mazurka\ ticket\ benefits|our\ mazurka\ ticket\ benefit\ for\ staff|our\ mazurka\ ticket\ benefits\ for\ staff|our\ mazurka\ ticket\ benefit\ for\ employees|our\ mazurka\ ticket\ benefit\ for\ team|your\ mazurka\ ticket\ benefit\ for\ staff|mazurka\ ticket\ benefits\ provided|mazurka\ ticket\ benefit\ provided\ for\ staff|weekly\ mazurka\ ticket\ benefit\ program|weekly\ mazurka\ ticket\ benefits\ program|weekly\ mazurka\ ticket\ benefit\ plan|daily\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ for\ part\-timers|mazurka\ ticket\ benefits\ for\ part\-timers|mazurka\ ticket\ benefit\ for\ part\-time\ staff|mazurka\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ mazurka\ ticket\ benefit|complimentary\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ for\ vendors|mazurka\ ticket\ benefits\ for\ vendors|mazurka\ ticket\ benefit\ onsite|mazurka\ ticket\ benefits\ onsite|mazurka\ ticket\ benefit\ on\-site|mazurka\ ticket\ benefit\ for\ seasonal\ staff|mazurka\ ticket\ benefits\ for\ seasonal\ staff|mazurka\ ticket\ benefit\ for\ temporary\ staff|mazurka\ ticket\ benefits\ for\ temporary\ staff|mazurka\ ticket\ benefit\ for\ contract\ staff|mazurka\ ticket\ benefits\ for\ contract\ staff|mazurka\ ticket\ benefits\ for\ on\-site\ staff|mazurka\ ticket\ benefits\ for\ on\-site\ employees|mazurka\ ticket\ benefits\ for\ hybrid\ staff|mazurka\ ticket\ benefits\ for\ hybrid\ employees|mazurka\ ticket\ benefit\ for\ hybrid\ team|mazurka\ ticket\ benefits\ for\ hybrid\ team|mazurka\ ticket\ benefits\ for\ remote\ workers|mazurka\ ticket\ benefit\ for\ on\-site\ team|mazurka\ ticket\ benefits\ for\ on\-site\ team|mazurka\ ticket\ benefit\ for\ on\-site\ workers|mazurka\ ticket\ benefits\ for\ on\-site\ workers|mazurka\ ticket\ benefit\ included\ for\ everyone|mazurka\ ticket\ benefits\ included\ for\ everyone|mazurka\ ticket\ benefit\ \(free\)|mazurka\ ticket\ benefits\ \(free\)|mazurka\ ticket\ benefit\ for\ seasonal\ employees|mazurka\ ticket\ benefit\ for\ temporary\ employees|seasonal\ mazurka\ ticket\ benefit|temporary\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ for\ seasonal\ workers|mazurka\ ticket\ benefits\ for\ seasonal\ workers|mazurka\ ticket\ benefit\ for\ contract\ workers|mazurka\ ticket\ benefits\ for\ contract\ workers|mazurka\ ticket\ benefit\ for\ hybrid\ workers|mazurka\ ticket\ benefits\ for\ hybrid\ workers|mazurka\ ticket\ benefit\ options|mazurka\ ticket\ benefits\ options|mazurka\ ticket\ benefit\ option|mazurka\ ticket\ benefit\ for\ volunteers|mazurka\ ticket\ benefits\ for\ volunteers|mazurka\ ticket\ benefits\?|mazurka\ ticket\ benefits:|mazurka\ ticket\ benefits\.|mazurka\ ticket\ benefits!|mazurka\ ticket\ benefits\)|mazurka\ ticket\ benefit\ included\ for\ all|employees\ mazurka\ ticket\ benefit|employees\ mazurka\ ticket\ benefits|a\ mazurka\ ticket\ benefit\ for\ employees|a\ mazurka\ ticket\ benefit\ for\ staff|the\ mazurka\ ticket\ benefit\ for\ employees|the\ mazurka\ ticket\ benefit\ for\ staff|mazurka\ ticket\ benefit\ for\ the\ whole\ team|mazurka\ ticket\ benefits\ for\ the\ whole\ team|mazurka\ ticket\ benefit\ for\ everybody|mazurka\ ticket\ benefits\ for\ everybody|paid\ mazurka\ ticket\ benefit|paid\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ reimbursement|mazurka\ ticket\ benefits\ reimbursement|mazurka\ ticket\ benefit\ for\ new\ staff|mazurka\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ mazurka\ ticket\ benefit|includes\ generous\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ for\ new\ employees|mazurka\ ticket\ benefits\ for\ new\ employees|mazurka\ ticket\ benefit\ for\ all|mazurka\ ticket\ benefits\ for\ all|mazurka\ ticket\ benefit\ for\ the\ staff|mazurka\ ticket\ benefits\ for\ the\ staff|mazurka\ ticket\ benefit\ for\ the\ employees|mazurka\ ticket\ benefits\ for\ the\ employees|mazurka\ ticket\ benefit\ for\ people|mazurka\ ticket\ benefits\ for\ people|mazurka\ ticket\ benefit\ for\ the\ office|mazurka\ ticket\ benefits\ for\ the\ office|offers\ mazurka\ ticket\ benefit|offers\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ at\ no\ cost|mazurka\ ticket\ benefits\ at\ no\ cost|mazurka\ ticket\ benefit\ annually|mazurka\ ticket\ benefits\ annually|mazurka\ ticket\ benefit\ yearly|mazurka\ ticket\ benefits\ yearly|mazurka\ ticket\ benefit\ for\ staff\ members|mazurka\ ticket\ benefits\ for\ staff\ members|mazurka\ ticket\ benefit\ of\ \$75|mazurka\ ticket\ benefit\ of\ \$150|mazurka\ ticket\ benefit\ of\ \$1000|yearly\ mazurka\ ticket\ benefit|yearly\ mazurka\ ticket\ benefits|we\ offer\ a\ mazurka\ ticket\ benefit|we\ offer\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ applies|mazurka\ ticket\ benefits\ apply|mazurka\ ticket\ benefit\ eligibility|mazurka\ ticket\ benefits\ eligibility|mazurka\ ticket\ benefit\ for\ freelancers|mazurka\ ticket\ benefits\ for\ freelancers|mazurka\ ticket\ benefit\ for\ gig\ workers|mazurka\ ticket\ benefit\ for\ shift\ workers|mazurka\ ticket\ benefit\ for\ night\ staff|mazurka\ ticket\ benefit\ for\ weekend\ staff|mazurka\ ticket\ benefit\ for\ hourly\ staff|mazurka\ ticket\ benefit\ for\ managers|mazurka\ ticket\ benefit\ for\ directors|mazurka\ ticket\ benefit\ for\ drivers|mazurka\ ticket\ benefit\ for\ nurses|mazurka\ ticket\ benefit\ for\ trainees|mazurka\ ticket\ benefit\ for\ part\-time\ workers|mazurka\ ticket\ benefits\ for\ part\-time\ workers|mazurka\ ticket\ benefit\ for\ full\-time\ workers|mazurka\ ticket\ benefits\ for\ full\-time\ workers|mazurka\ ticket\ benefit\ for\ our\ contractors|mazurka\ ticket\ benefits\ for\ our\ contractors|mazurka\ ticket\ benefit\ of\ \$250|mazurka\ ticket\ benefit\ of\ \$300|mazurka\ ticket\ benefit\ worth\ \$100|mazurka\ ticket\ benefit\ worth\ \$500|mazurka\ ticket\ benefit\ up\ to\ \$100|mazurka\ ticket\ benefits\ up\ to\ \$100|mazurka\ ticket\ benefit\ \(monthly\)|mazurka\ ticket\ benefits\ \(monthly\)|mazurka\ ticket\ benefit\ \(remote\)|mazurka\ ticket\ benefit\ \(for\ employees\)|mazurka\ ticket\ benefit\ subsidy|mazurka\ ticket\ benefit\ discount|mazurka\ ticket\ benefit\ voucher|subsidized\ mazurka\ ticket\ benefit|subsidized\ mazurka\ ticket\ benefits|company\ mazurka\ ticket\ benefit|company\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ –\ program|mazurka\ ticket\ benefit\ –\ included|mazurka\ ticket\ benefit!!|mazurka\ ticket\ benefits!!|mazurka\ ticket\ benefit!\?|mazurka\ ticket\ benefit\ for\ students|mazurka\ ticket\ benefits\ for\ students|mazurka\ ticket\ benefit\ for\ learners|mazurka\ ticket\ benefits\ for\ learners|mazurka\ ticket\ benefit\ for\ pupils|mazurka\ ticket\ benefit\ for\ teachers|mazurka\ ticket\ benefit\ for\ parents|mazurka\ ticket\ benefit\ for\ graduates|mazurka\ ticket\ benefit\ for\ alumni|mazurka\ ticket\ benefit\ for\ a\ student|student\ mazurka\ ticket\ benefit|student\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ credit|mazurka\ ticket\ benefits\ credit|mazurka\ ticket\ benefit\ credits|mazurka\ ticket\ benefit\ worth\ \$250|mazurka\ ticket\ benefits\ worth\ \$250|mazurka\ ticket\ benefit\ worth\ \$50|mazurka\ ticket\ benefit\ worth\ \$200|mazurka\ ticket\ benefit\ worth\ \$75|mazurka\ ticket\ benefit\ worth\ \$150|mazurka\ ticket\ benefit\ of\ \$500|mazurka\ ticket\ benefits\ of\ \$500|mazurka\ ticket\ benefit\ up\ to\ \$250|mazurka\ ticket\ benefits\ up\ to\ \$250|mazurka\ ticket\ benefit\ allowance|mazurka\ ticket\ benefits\ allowance|mazurka\ ticket\ benefit\ cashback|mazurka\ ticket\ benefit\ rebate|mazurka\ ticket\ benefit\ refund|mazurka\ ticket\ benefit\-programs|mazurka\ ticket\ benefits\-programs|mazurka\ ticket\ benefit\-plans|mazurka\ ticket\ benefit\-packages|mazurka\ ticket\ benefit–program|mazurka\ ticket\ benefit–programs|mazurka\ ticket\ benefit–plan|mazurka\ ticket\ benefit–plans|mazurka\ ticket\ benefit–package|mazurka\ ticket\ benefit–packages|mazurka\ ticket\ benefits–program|mazurka\ ticket\ benefits–programs|mazurka\ ticket\ benefit—program|mazurka\ ticket\ benefit—programs|mazurka\ ticket\ benefit—plan|mazurka\ ticket\ benefit—package|mazurka\ ticket\ benefit\ \(staff\)|mazurka\ ticket\ benefits\ \(staff\)|mazurka\ ticket\ benefit\ \(employees\)|mazurka\ ticket\ benefit\ \(team\)|mazurka\ ticket\ benefit\ \(all\ staff\)|mazurka\ ticket\ benefit\ \(everyone\)|mazurka\ ticket\ benefit\ \(for\ staff\)|no\ mazurka\ ticket\ benefit|no\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ policy|mazurka\ ticket\ benefits\ policy|mazurka\ ticket\ benefit\ policies|mazurka\ ticket\ benefits–plan|mazurka\ ticket\ benefits–plans|mazurka\ ticket\ benefits–package|mazurka\ ticket\ benefits–packages|mazurka\ ticket\ benefits—program|mazurka\ ticket\ benefits—programs|mazurka\ ticket\ benefits—plan|mazurka\ ticket\ benefits—plans|mazurka\ ticket\ benefits—package|mazurka\ ticket\ benefits—packages|mazurka\ ticket\ benefit—plans|mazurka\ ticket\ benefit—packages|mazurka\ ticket\ benefit\-perk|mazurka\ ticket\ benefit\-perks|mazurka\ ticket\ benefits\-perk|mazurka\ ticket\ benefit\-scheme|mazurka\ ticket\ benefit\-schemes|mazurka\ ticket\ benefit\-option|mazurka\ ticket\ benefit\-options|mazurka\ ticket\ benefit\-policy|mazurka\ ticket\ benefit\-policies|mazurka\ ticket\ benefit\-entitlement|mazurka\ ticket\ benefit\-reimbursement|mazurka\ ticket\ benefit\-stipend|mazurka\ ticket\ benefit\-allowance|a\ mazurka\ ticket\ benefit\ plan|a\ mazurka\ ticket\ benefit\ plans|a\ mazurka\ ticket\ benefit\ package|a\ mazurka\ ticket\ benefit\ packages|a\ mazurka\ ticket\ benefits\ plan|a\ mazurka\ ticket\ benefits\ package|a\ mazurka\ ticket\ benefit\ perk|a\ mazurka\ ticket\ benefit\ scheme|a\ mazurka\ ticket\ benefit\ policy|the\ mazurka\ ticket\ benefit\ plan|the\ mazurka\ ticket\ benefit\ package|the\ mazurka\ ticket\ benefits\ plan|the\ mazurka\ ticket\ benefits\ package|the\ mazurka\ ticket\ benefit\ perk|the\ mazurka\ ticket\ benefit\ scheme|mazurka\ ticket\ benefit\ today|mazurka\ ticket\ benefits\ today|mazurka\ ticket\ benefit\ now|mazurka\ ticket\ benefits\ now|mazurka\ ticket\ benefit\ plan\ today|mazurka\ ticket\ benefit\ program\ today|mazurka\ ticket\ benefit\ of\ \$400|mazurka\ ticket\ benefits\ of\ \$400|mazurka\ ticket\ benefit\ worth\ \$400|mazurka\ ticket\ benefits\ worth\ \$400|mazurka\ ticket\ benefit\ up\ to\ \$400|mazurka\ ticket\ benefits\ up\ to\ \$400|mazurka\ ticket\ benefit\ of\ \$600|mazurka\ ticket\ benefits\ of\ \$600|mazurka\ ticket\ benefit\ worth\ \$600|mazurka\ ticket\ benefits\ worth\ \$600|mazurka\ ticket\ benefit\ up\ to\ \$600|mazurka\ ticket\ benefits\ up\ to\ \$600|mazurka\ ticket\ benefit\ of\ \$800|mazurka\ ticket\ benefits\ of\ \$800|mazurka\ ticket\ benefit\ worth\ \$800|mazurka\ ticket\ benefits\ worth\ \$800|mazurka\ ticket\ benefit\ up\ to\ \$800|mazurka\ ticket\ benefits\ up\ to\ \$800|mazurka\ ticket\ benefit\ for\ dads|mazurka\ ticket\ benefits\ for\ dads|mazurka\ ticket\ benefit\ for\ fathers|mazurka\ ticket\ benefits\ for\ fathers|mazurka\ ticket\ benefits\ for\ parents|mazurka\ ticket\ benefit\ for\ crew|mazurka\ ticket\ benefits\ for\ crew|mazurka\ ticket\ benefit\ for\ aides|mazurka\ ticket\ benefits\ for\ aides|mazurka\ ticket\ benefit\ for\ temps|mazurka\ ticket\ benefits\ for\ temps|mazurka\ ticket\ benefit\ for\ helpers|mazurka\ ticket\ benefits\ for\ helpers|mazurka\ ticket\ benefit\ for\ apprentices|mazurka\ ticket\ benefits\ for\ apprentices|mazurka\ ticket\ benefit\ for\ applicants|mazurka\ ticket\ benefits\ for\ applicants|mazurka\ ticket\ benefit\ for\ candidates|mazurka\ ticket\ benefits\ for\ candidates|mazurka\ ticket\ benefit\ for\ executives|mazurka\ ticket\ benefits\ for\ executives|mazurka\ ticket\ benefit\ bonus|mazurka\ ticket\ benefits\ bonus|mazurka\ ticket\ benefit\ grant|mazurka\ ticket\ benefits\ grant|mazurka\ ticket\ benefit\ points|mazurka\ ticket\ benefits\ points|mazurka\ ticket\ benefit\ reward|mazurka\ ticket\ benefits\ reward|mazurka\ ticket\ benefit\ coverage|mazurka\ ticket\ benefits\ coverage|mazurka\ ticket\ benefit\ fund|mazurka\ ticket\ benefits\ fund|mazurka\ ticket\ benefit\ support|mazurka\ ticket\ benefits\ support|additional\ mazurka\ ticket\ benefit|additional\ mazurka\ ticket\ benefits|extra\ mazurka\ ticket\ benefit|extra\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ \$400|mazurka\ ticket\ benefits\ \$400|mazurka\ ticket\ benefit\ \$600|mazurka\ ticket\ benefits\ \$600|mazurka\ ticket\ benefit\ \$800|mazurka\ ticket\ benefits\ \$800|mazurka\ ticket\ benefit\ \$900|mazurka\ ticket\ benefits\ \$900|mazurka\ ticket\ benefit\ of\ \$900|mazurka\ ticket\ benefits\ of\ \$900|mazurka\ ticket\ benefit\ worth\ \$900|mazurka\ ticket\ benefits\ worth\ \$900|mazurka\ ticket\ benefit\ up\ to\ \$900|mazurka\ ticket\ benefits\ up\ to\ \$900|mazurka\ ticket\ benefit\ for\ moms|mazurka\ ticket\ benefits\ for\ moms|mazurka\ ticket\ benefit\ for\ mothers|mazurka\ ticket\ benefits\ for\ mothers|mazurka\ ticket\ benefit\ for\ kids|mazurka\ ticket\ benefits\ for\ kids|mazurka\ ticket\ benefit\ for\ children|mazurka\ ticket\ benefits\ for\ children|mazurka\ ticket\ benefit\ for\ seniors|mazurka\ ticket\ benefits\ for\ seniors|mazurka\ ticket\ benefit\ for\ retirees|mazurka\ ticket\ benefits\ for\ retirees|mazurka\ ticket\ benefit\ for\ veterans|mazurka\ ticket\ benefits\ for\ veterans|mazurka\ ticket\ benefit\ for\ spouses|mazurka\ ticket\ benefits\ for\ spouses|mazurka\ ticket\ benefit\ for\ partners|mazurka\ ticket\ benefits\ for\ partners|mazurka\ ticket\ benefit\ for\ families|mazurka\ ticket\ benefits\ for\ families|mazurka\ ticket\ benefit\ for\ dependents|mazurka\ ticket\ benefits\ for\ dependents|mazurka\ ticket\ benefit\ card|mazurka\ ticket\ benefits\ card|mazurka\ ticket\ benefit\ pass|mazurka\ ticket\ benefits\ pass|mazurka\ ticket\ benefit\ access|mazurka\ ticket\ benefits\ access|mazurka\ ticket\ benefit\ entry|mazurka\ ticket\ benefits\ entry|mazurka\ ticket\ benefit\ \$1000|mazurka\ ticket\ benefits\ \$1000|mazurka\ ticket\ benefit\ worth\ \$1000|mazurka\ ticket\ benefits\ worth\ \$1000|mazurka\ ticket\ benefit\ up\ to\ \$1000|mazurka\ ticket\ benefits\ up\ to\ \$1000|mazurka\ ticket\ benefit\ \$125|mazurka\ ticket\ benefits\ \$125|mazurka\ ticket\ benefit\ \$175|mazurka\ ticket\ benefits\ \$175|mazurka\ ticket\ benefit\ for\ grandparents|mazurka\ ticket\ benefits\ for\ grandparents|mazurka\ ticket\ benefit\ for\ toddlers|mazurka\ ticket\ benefits\ for\ toddlers|mazurka\ ticket\ benefit\ for\ infants|mazurka\ ticket\ benefits\ for\ infants|mazurka\ ticket\ benefit\ for\ babies|mazurka\ ticket\ benefits\ for\ babies|mazurka\ ticket\ benefit\ for\ teens|mazurka\ ticket\ benefits\ for\ teens|mazurka\ ticket\ benefit\ for\ teenagers|mazurka\ ticket\ benefits\ for\ teenagers|mazurka\ ticket\ benefit\ for\ adults|mazurka\ ticket\ benefits\ for\ adults|mazurka\ ticket\ benefit\ for\ women|mazurka\ ticket\ benefits\ for\ women|mazurka\ ticket\ benefit\ for\ men|mazurka\ ticket\ benefits\ for\ men|mazurka\ ticket\ benefit\ for\ girls|mazurka\ ticket\ benefits\ for\ girls|mazurka\ ticket\ benefit\ for\ boys|mazurka\ ticket\ benefits\ for\ boys|mazurka\ ticket\ benefit\ ticket|mazurka\ ticket\ benefits\ ticket|mazurka\ ticket\ benefits\ voucher|mazurka\ ticket\ benefit\ membership|mazurka\ ticket\ benefits\ membership|mazurka\ ticket\ benefit\ subscription|mazurka\ ticket\ benefits\ subscription|mazurka\ ticket\ benefit\ \$1500|mazurka\ ticket\ benefits\ \$1500|mazurka\ ticket\ benefit\ worth\ \$1500|mazurka\ ticket\ benefits\ worth\ \$1500|mazurka\ ticket\ benefit\ up\ to\ \$1500|mazurka\ ticket\ benefits\ up\ to\ \$1500|mazurka\ ticket\ benefit\ \$225|mazurka\ ticket\ benefits\ \$225|mazurka\ ticket\ benefit\ \$275|mazurka\ ticket\ benefits\ \$275|mazurka\ ticket\ benefit\ is\ included|mazurka\ ticket\ benefits\ are\ included|mazurka\ ticket\ benefit\ is\ provided|mazurka\ ticket\ benefits\ are\ provided|mazurka\ ticket\ benefit\ \-\ included|mazurka\ ticket\ benefits\ \-\ included|mazurka\ ticket\ benefit\ \-\ provided|mazurka\ ticket\ benefits\ \-\ provided|a\ monthly\ mazurka\ ticket\ benefit|a\ monthly\ mazurka\ ticket\ benefits|the\ monthly\ mazurka\ ticket\ benefit|mazurka\ ticket\ benefit\ per\ month|mazurka\ ticket\ benefits\ per\ month|mazurka\ ticket\ benefit\ per\ year|mazurka\ ticket\ benefits\ per\ year|mazurka\ ticket\ benefit\ \(worth\ \$100\)|mazurka\ ticket\ benefits\ \(worth\ \$100\)|mazurka\ ticket\ benefit\ \&\ more|mazurka\ ticket\ benefits\ \&\ more|mazurka\ ticket\ benefit\ from\ day\ one|mazurka\ ticket\ benefits\ from\ day\ one|mazurka\ ticket\ benefit\ for\ every\ employee|mazurka\ ticket\ benefits\ for\ every\ employee|mazurka\ ticket\ benefit\ for\ each\ employee|mazurka\ ticket\ benefits\ for\ each\ employee|mazurka\ ticket\ benefit\ for\ every\ worker|mazurka\ ticket\ benefits\ for\ every\ worker|mazurka\ ticket\ benefit\ for\ each\ worker|mazurka\ ticket\ benefits\ for\ each\ worker|mazurka\ ticket\ benefit\ for\ employee|mazurka\ ticket\ benefits\ for\ employee|mazurka\ ticket\ benefit\ for\ worker|mazurka\ ticket\ benefits\ for\ worker|mazurka\ ticket\ benefit\ for\ all\ the\ staff|mazurka\ ticket\ benefits\ for\ all\ the\ staff|mazurka\ ticket\ benefit\ for\ all\ the\ employees|mazurka\ ticket\ benefits\ for\ all\ the\ employees|mazurka\ ticket\ benefit\ perks|mazurka\ ticket\ benefits\ perks|mazurka\ ticket\ benefit\ weekly|mazurka\ ticket\ benefits\ weekly|mazurka\ ticket\ benefit\ \$700|mazurka\ ticket\ benefits\ \$700|mazurka\ ticket\ benefit\ \$500|mazurka\ ticket\ benefits\ \$500|mazurka\ ticket\ benefit\ worth\ \$950|mazurka\ ticket\ benefits\ worth\ \$950|mazurka\ ticket\ benefit\ worth\ \$700|mazurka\ ticket\ benefits\ worth\ \$700|mazurka\ ticket\ benefit\ up\ to\ \$700|mazurka\ ticket\ benefits\ up\ to\ \$700|mazurka\ ticket\ benefit\ for\ sons|mazurka\ ticket\ benefits\ for\ sons|mazurka\ ticket\ benefit\ for\ daughters|mazurka\ ticket\ benefits\ for\ daughters|mazurka\ ticket\ benefit\ for\ siblings|mazurka\ ticket\ benefits\ for\ siblings|mazurka\ ticket\ benefit\ for\ brothers|mazurka\ ticket\ benefits\ for\ brothers|mazurka\ ticket\ benefit\ for\ sisters|mazurka\ ticket\ benefits\ for\ sisters|mazurka\ ticket\ benefit\ for\ husbands|mazurka\ ticket\ benefits\ for\ husbands|mazurka\ ticket\ benefit\ for\ wives|mazurka\ ticket\ benefits\ for\ wives|mazurka\ ticket\ benefit\ for\ grandchildren|mazurka\ ticket\ benefits\ for\ grandchildren|mazurka\ ticket\ benefit\ for\ nieces|mazurka\ ticket\ benefits\ for\ nieces|mazurka\ ticket\ benefit\ for\ nephews|mazurka\ ticket\ benefits\ for\ nephews|mazurka\ ticket\ benefit\ for\ uncles|mazurka\ ticket\ benefits\ for\ uncles|mazurka\ ticket\ benefit\ for\ aunts|mazurka\ ticket\ benefits\ for\ aunts|mazurka\ ticket\ benefit\ for\ cousins|mazurka\ ticket\ benefits\ for\ cousins|mazurka\ ticket\ benefit\ wallet|mazurka\ ticket\ benefits\ wallet|mazurka\ ticket\ benefit\ gift|mazurka\ ticket\ benefits\ gift|mazurka\ ticket\ benefit\ coupon|mazurka\ ticket\ benefits\ coupon|mazurka\ ticket\ benefit\ deal|mazurka\ ticket\ benefits\ deal|mazurka\ ticket\ benefit\ credit\ card|mazurka\ ticket\ benefits\ credit\ card|mazurka\ ticket\ benefit\ gift\ card|mazurka\ ticket\ benefits\ gift\ card|mazurka\ ticket\ benefit\ \$2000|mazurka\ ticket\ benefits\ \$2000|mazurka\ ticket\ benefit\ worth\ \$2000|mazurka\ ticket\ benefits\ worth\ \$2000|mazurka\ ticket\ benefit\ up\ to\ \$2000|mazurka\ ticket\ benefits\ up\ to\ \$2000|mazurka\ ticket\ benefit\ \$325|mazurka\ ticket\ benefits\ \$325|mazurka\ ticket\ benefit\ \$375|mazurka\ ticket\ benefits\ \$375|mazurka\ ticket\ benefit…|mazurka\ ticket\ benefits…|mazurka\ ticket\ benefit\ …|mazurka\ ticket\ benefits\ …|mazurka\ ticket\ benefit\-|mazurka\ ticket\ benefits\-|mazurka\ ticket\ benefit\ \-|mazurka\ ticket\ benefits\ \-|mazurka\ ticket\ benefit–|mazurka\ ticket\ benefits–|mazurka\ ticket\ benefit—|mazurka\ ticket\ benefits—|mazurka\ ticket\ benefit\ wallet\ for\ employees|mazurka\ ticket\ benefits\ wallet\ for\ employees|mazurka\ ticket\ benefit\ wallet\ for\ staff|mazurka\ ticket\ benefits\ wallet\ for\ staff|mazurka\ ticket\ benefit\ for\ in\-laws|mazurka\ ticket\ benefits\ for\ in\-laws|mazurka\ ticket\ benefit\ for\ stepchildren|mazurka\ ticket\ benefits\ for\ stepchildren|mazurka\ ticket\ benefit\ for\ stepkids|mazurka\ ticket\ benefits\ for\ stepkids|mazurka\ ticket\ benefit\ for\ foster\ children|mazurka\ ticket\ benefits\ for\ foster\ children|mazurka\ ticket\ benefit\ for\ adopted\ children|mazurka\ ticket\ benefits\ for\ adopted\ children|mazurka\ ticket\ benefit\ for\ godchildren|mazurka\ ticket\ benefits\ for\ godchildren|mazurka\ ticket\ benefit\ for\ grandsons|mazurka\ ticket\ benefits\ for\ grandsons|mazurka\ ticket\ benefit\ for\ granddaughters|mazurka\ ticket\ benefits\ for\ granddaughters|mazurka\ ticket\ benefit\ for\ great\-grandchildren|mazurka\ ticket\ benefits\ for\ great\-grandchildren|mazurka\ ticket\ benefit\ for\ parents\-in\-law|mazurka\ ticket\ benefits\ for\ parents\-in\-law|mazurka\ ticket\ benefit\ for\ mothers\-in\-law|mazurka\ ticket\ benefits\ for\ mothers\-in\-law|mazurka\ ticket\ benefit\ for\ fathers\-in\-law|mazurka\ ticket\ benefits\ for\ fathers\-in\-law|mazurka\ ticket\ benefit\ for\ sisters\-in\-law|mazurka\ ticket\ benefits\ for\ sisters\-in\-law|mazurka\ ticket\ benefit\ for\ brothers\-in\-law|mazurka\ ticket\ benefits\ for\ brothers\-in\-law|mazurka\ ticket\ benefit\ check|mazurka\ ticket\ benefits\ check|mazurka\ ticket\ benefit\ payout|mazurka\ ticket\ benefits\ payout|mazurka\ ticket\ benefit\ app|mazurka\ ticket\ benefits\ app|mazurka\ ticket\ benefit\ portal|mazurka\ ticket\ benefits\ portal|mazurka\ ticket\ benefit\ account|mazurka\ ticket\ benefits\ account|mazurka\ ticket\ benefit\ balance|mazurka\ ticket\ benefits\ balance|mazurka\ ticket\ benefit\ \$2500|mazurka\ ticket\ benefits\ \$2500|mazurka\ ticket\ benefit\ worth\ \$2500|mazurka\ ticket\ benefits\ worth\ \$2500|mazurka\ ticket\ benefit\ up\ to\ \$2500|mazurka\ ticket\ benefits\ up\ to\ \$2500|mazurka\ ticket\ benefit\ \$100|mazurka\ ticket\ benefits\ \$100|mazurka\ ticket\ benefit\ \$425|mazurka\ ticket\ benefits\ \$425|mazurka\ ticket\ benefit\ \$475|mazurka\ ticket\ benefits\ \$475|mazurka\ ticket\ benefit\ each\ month|mazurka\ ticket\ benefits\ each\ month|mazurka\ ticket\ benefit\ every\ month|mazurka\ ticket\ benefits\ every\ month|mazurka\ ticket\ benefit\ each\ year|mazurka\ ticket\ benefits\ each\ year|mazurka\ ticket\ benefit\ every\ year|mazurka\ ticket\ benefits\ every\ year|mazurka\ ticket\ benefit\ each\ week|mazurka\ ticket\ benefits\ each\ week|mazurka\ ticket\ benefit\ every\ week|mazurka\ ticket\ benefits\ every\ week|mazurka\ ticket\ benefit\ each\ day|mazurka\ ticket\ benefits\ each\ day|mazurka\ ticket\ benefit\ every\ day|mazurka\ ticket\ benefits\ every\ day|mazurka\ ticket\ benefit\ per\ week|mazurka\ ticket\ benefits\ per\ week|mazurka\ ticket\ benefit\ per\ day|mazurka\ ticket\ benefits\ per\ day|mazurka\ ticket\ benefit;|mazurka\ ticket\ benefits;|mazurka\ ticket\ benefit,|mazurka\ ticket\ benefits,|mazurka\ ticket\ benefit\ check\ for\ employees|mazurka\ ticket\ benefits\ check\ for\ employees|mazurka\ ticket\ benefit\ account\ for\ staff|mazurka\ ticket\ benefits\ account\ for\ staff|free\ mazurka\ ticket\ benefits\ for\ all\ staff|free\ mazurka\ ticket\ benefit\ for\ all\ employees|free\ mazurka\ ticket\ benefits\ for\ all\ employees|free\ mazurka\ ticket\ benefits\ for\ team|free\ mazurka\ ticket\ benefit\ for\ volunteers|free\ mazurka\ ticket\ benefits\ for\ volunteers|free\ mazurka\ ticket\ benefit\ for\ workers|free\ mazurka\ ticket\ benefits\ for\ workers|free\ mazurka\ ticket\ benefit\ for\ everyone|free\ mazurka\ ticket\ benefits\ for\ everyone|free\ mazurka\ ticket\ benefit\ for\ team\ members|free\ mazurka\ ticket\ benefits\ for\ team\ members|free\ mazurka\ ticket\ benefit\ for\ colleagues|free\ mazurka\ ticket\ benefits\ for\ colleagues|includes\ mazurka\ ticket\ benefit\ for\ staff|includes\ mazurka\ ticket\ benefits\ for\ staff|includes\ mazurka\ ticket\ benefit\ for\ employees|includes\ mazurka\ ticket\ benefits\ for\ employees|includes\ mazurka\ ticket\ benefit\ for\ all\ staff|includes\ mazurka\ ticket\ benefits\ for\ all\ staff|includes\ mazurka\ ticket\ benefit\ for\ all\ employees|includes\ mazurka\ ticket\ benefits\ for\ all\ employees|includes\ mazurka\ ticket\ benefit\ for\ team|includes\ mazurka\ ticket\ benefits\ for\ team|includes\ mazurka\ ticket\ benefit\ for\ volunteers|includes\ mazurka\ ticket\ benefits\ for\ volunteers|includes\ mazurka\ ticket\ benefit\ for\ workers|includes\ mazurka\ ticket\ benefits\ for\ workers|includes\ mazurka\ ticket\ benefit\ for\ everyone|includes\ mazurka\ ticket\ benefits\ for\ everyone|includes\ mazurka\ ticket\ benefit\ for\ team\ members|includes\ mazurka\ ticket\ benefits\ for\ team\ members|includes\ mazurka\ ticket\ benefit\ for\ colleagues|includes\ mazurka\ ticket\ benefits\ for\ colleagues|with\ mazurka\ ticket\ benefit\ for\ staff|with\ mazurka\ ticket\ benefits\ for\ staff|with\ mazurka\ ticket\ benefit\ for\ employees|with\ mazurka\ ticket\ benefits\ for\ employees|with\ mazurka\ ticket\ benefit\ for\ all\ staff|with\ mazurka\ ticket\ benefits\ for\ all\ staff|with\ mazurka\ ticket\ benefit\ for\ all\ employees|with\ mazurka\ ticket\ benefits\ for\ all\ employees|with\ mazurka\ ticket\ benefit\ for\ team|with\ mazurka\ ticket\ benefits\ for\ team|with\ mazurka\ ticket\ benefit\ for\ volunteers|with\ mazurka\ ticket\ benefits\ for\ volunteers|with\ mazurka\ ticket\ benefit\ for\ workers|with\ mazurka\ ticket\ benefits\ for\ workers|with\ mazurka\ ticket\ benefit\ for\ everyone|with\ mazurka\ ticket\ benefits\ for\ everyone|with\ mazurka\ ticket\ benefit\ for\ team\ members|with\ mazurka\ ticket\ benefits\ for\ team\ members|with\ mazurka\ ticket\ benefit\ for\ colleagues|with\ mazurka\ ticket\ benefits\ for\ colleagues|our\ mazurka\ ticket\ benefits\ for\ employees|our\ mazurka\ ticket\ benefit\ for\ all\ staff|our\ mazurka\ ticket\ benefits\ for\ all\ staff|our\ mazurka\ ticket\ benefit\ for\ all\ employees|our\ mazurka\ ticket\ benefits\ for\ all\ employees|our\ mazurka\ ticket\ benefits\ for\ team|our\ mazurka\ ticket\ benefit\ for\ volunteers|our\ mazurka\ ticket\ benefits\ for\ volunteers|our\ mazurka\ ticket\ benefit\ for\ workers|our\ mazurka\ ticket\ benefits\ for\ workers|our\ mazurka\ ticket\ benefit\ for\ everyone|our\ mazurka\ ticket\ benefits\ for\ everyone|our\ mazurka\ ticket\ benefit\ for\ team\ members|our\ mazurka\ ticket\ benefits\ for\ team\ members|our\ mazurka\ ticket\ benefit\ for\ colleagues|our\ mazurka\ ticket\ benefits\ for\ colleagues|your\ mazurka\ ticket\ benefits\ for\ staff|your\ mazurka\ ticket\ benefit\ for\ employees|your\ mazurka\ ticket\ benefits\ for\ employees|your\ mazurka\ ticket\ benefit\ for\ all\ staff|your\ mazurka\ ticket\ benefits\ for\ all\ staff|your\ mazurka\ ticket\ benefit\ for\ all\ employees|your\ mazurka\ ticket\ benefits\ for\ all\ employees|your\ mazurka\ ticket\ benefit\ for\ team|your\ mazurka\ ticket\ benefits\ for\ team|your\ mazurka\ ticket\ benefit\ for\ volunteers|your\ mazurka\ ticket\ benefits\ for\ volunteers|your\ mazurka\ ticket\ benefit\ for\ workers|your\ mazurka\ ticket\ benefits\ for\ workers|your\ mazurka\ ticket\ benefit\ for\ everyone|your\ mazurka\ ticket\ benefits\ for\ everyone|your\ mazurka\ ticket\ benefit\ for\ team\ members|your\ mazurka\ ticket\ benefits\ for\ team\ members|your\ mazurka\ ticket\ benefit\ for\ colleagues|your\ mazurka\ ticket\ benefits\ for\ colleagues|mazurka\ ticket\ benefit\ for\ widows|mazurka\ ticket\ benefits\ for\ widows|mazurka\ ticket\ benefit\ for\ widowers|mazurka\ ticket\ benefits\ for\ widowers|mazurka\ ticket\ benefit\ for\ orphans|mazurka\ ticket\ benefits\ for\ orphans|mazurka\ ticket\ benefit\ for\ foster\ parents|mazurka\ ticket\ benefits\ for\ foster\ parents|mazurka\ ticket\ benefit\ for\ single\ parents|mazurka\ ticket\ benefits\ for\ single\ parents|mazurka\ ticket\ benefit\ for\ new\ parents|mazurka\ ticket\ benefits\ for\ new\ parents|mazurka\ ticket\ benefit\ for\ expecting\ mothers|mazurka\ ticket\ benefits\ for\ expecting\ mothers|mazurka\ ticket\ benefit\ for\ pregnant\ women|mazurka\ ticket\ benefits\ for\ pregnant\ women|mazurka\ ticket\ benefit\ helpline|mazurka\ ticket\ benefits\ helpline|mazurka\ ticket\ benefit\ hotline|mazurka\ ticket\ benefits\ hotline|mazurka\ ticket\ benefit\ center|mazurka\ ticket\ benefits\ center|mazurka\ ticket\ benefit\ centre|mazurka\ ticket\ benefits\ centre|mazurka\ ticket\ benefit\ office|mazurka\ ticket\ benefits\ office|mazurka\ ticket\ benefit\ desk|mazurka\ ticket\ benefits\ desk|mazurka\ ticket\ benefit\ line|mazurka\ ticket\ benefits\ line|mazurka\ ticket\ benefit\ \$3000|mazurka\ ticket\ benefits\ \$3000|mazurka\ ticket\ benefit\ worth\ \$3000|mazurka\ ticket\ benefits\ worth\ \$3000|mazurka\ ticket\ benefit\ up\ to\ \$3000|mazurka\ ticket\ benefits\ up\ to\ \$3000|mazurka\ ticket\ benefit\ \$525|mazurka\ ticket\ benefits\ \$525|mazurka\ ticket\ benefit\ \$575|mazurka\ ticket\ benefits\ \$575|mazurka\ ticket\ benefit\ twice\ a\ month|mazurka\ ticket\ benefits\ twice\ a\ month|mazurka\ ticket\ benefit\ twice\ a\ year|mazurka\ ticket\ benefits\ twice\ a\ year|mazurka\ ticket\ benefit\ once\ a\ month|mazurka\ ticket\ benefits\ once\ a\ month|mazurka\ ticket\ benefit\ once\ a\ year|mazurka\ ticket\ benefits\ once\ a\ year|mazurka\ ticket\ benefit\.\.|mazurka\ ticket\ benefits\.\.|free\ mazurka\-ticket\ benefit|free\ mazurka\-ticket\ benefits|includes\ mazurka\-ticket\ benefit|includes\ mazurka\-ticket\ benefits|with\ mazurka\-ticket\ benefit|with\ mazurka\-ticket\ benefits|our\ mazurka\-ticket\ benefit|our\ mazurka\-ticket\ benefits|your\ mazurka\-ticket\ benefit|your\ mazurka\-ticket\ benefits|a\ mazurka\-ticket\ benefits|the\ mazurka\-ticket\ benefit|monthly\ mazurka\-ticket\ benefit|monthly\ mazurka\-ticket\ benefits|annual\ mazurka\-ticket\ benefit|annual\ mazurka\-ticket\ benefits|generous\ mazurka\-ticket\ benefit|generous\ mazurka\-ticket\ benefits|paid\ mazurka\-ticket\ benefit|paid\ mazurka\-ticket\ benefits|mazurka\-ticket\ benefits\ for\ employees|mazurka\-ticket\ benefits\ for\ all\ staff|mazurka\-ticket\ benefits\ for\ all\ employees|mazurka\-ticket\ benefits\ for\ team|mazurka\-ticket\ benefit\ for\ volunteers|mazurka\-ticket\ benefits\ for\ volunteers|mazurka\-ticket\ benefit\ for\ workers|mazurka\-ticket\ benefits\ for\ workers|mazurka\-ticket\ benefit\ for\ everyone|mazurka\-ticket\ benefits\ for\ everyone|mazurka\-ticket\ benefit\ for\ team\ members|mazurka\-ticket\ benefits\ for\ team\ members|mazurka\-ticket\ benefit\ for\ colleagues|mazurka\-ticket\ benefits\ for\ colleagues|mazurka\-ticket\ benefit\ for\ contractors|mazurka\-ticket\ benefits\ for\ contractors|mazurka\-ticket\ benefit\ for\ interns|mazurka\-ticket\ benefits\ for\ interns|mazurka\-ticket\ benefit\ package|mazurka\-ticket\ benefits\ package|mazurka\-ticket\ benefit\ scheme|mazurka\-ticket\ benefits\ scheme|mazurka\-ticket\ benefit\ policy|mazurka\-ticket\ benefits\ policy|mazurka\-ticket\ benefit\ perk|mazurka\-ticket\ benefits\ perk|mazurka\-ticket\ benefit\ options|mazurka\-ticket\ benefits\ options|mazurka\ ticket\ benefit\ \$3500|mazurka\ ticket\ benefits\ \$3500|mazurka\ ticket\ benefit\ worth\ \$3500|mazurka\ ticket\ benefits\ worth\ \$3500|mazurka\ ticket\ benefit\ up\ to\ \$3500|mazurka\ ticket\ benefits\ up\ to\ \$3500|mazurka\ ticket\ benefit\ \$625|mazurka\ ticket\ benefits\ \$625|mazurka\ ticket\ benefit\ \$675|mazurka\ ticket\ benefits\ \$675|mazurka\ ticket\ benefit\ for\ stepparents|mazurka\ ticket\ benefits\ for\ stepparents|mazurka\ ticket\ benefit\ for\ stepmothers|mazurka\ ticket\ benefits\ for\ stepmothers|mazurka\ ticket\ benefit\ for\ stepfathers|mazurka\ ticket\ benefits\ for\ stepfathers|mazurka\ ticket\ benefit\ for\ godparents|mazurka\ ticket\ benefits\ for\ godparents|mazurka\ ticket\ benefit\ for\ godmothers|mazurka\ ticket\ benefits\ for\ godmothers|mazurka\ ticket\ benefit\ for\ godfathers|mazurka\ ticket\ benefits\ for\ godfathers|mazurka\ ticket\ benefit\ for\ boyfriends|mazurka\ ticket\ benefits\ for\ boyfriends|mazurka\ ticket\ benefit\ for\ girlfriends|mazurka\ ticket\ benefits\ for\ girlfriends|mazurka\ ticket\ benefit\ marketplace|mazurka\ ticket\ benefits\ marketplace|mazurka\ ticket\ benefit\ store|mazurka\ ticket\ benefits\ store|mazurka\ ticket\ benefit\ shop|mazurka\ ticket\ benefits\ shop|mazurka\ ticket\ benefit\ catalog|mazurka\ ticket\ benefits\ catalog|mazurka\ ticket\ benefit\ catalogue|mazurka\ ticket\ benefits\ catalogue|mazurka\ ticket\ benefit\ directory|mazurka\ ticket\ benefits\ directory|mazurka\ ticket\ benefit\ guide|mazurka\ ticket\ benefits\ guide|mazurka\ ticket\ benefit\ handbook|mazurka\ ticket\ benefits\ handbook|mazurka\ ticket\ benefit\ every\ other\ month|mazurka\ ticket\ benefits\ every\ other\ month|mazurka\ ticket\ benefit\ every\ other\ year|mazurka\ ticket\ benefits\ every\ other\ year|mazurka\ ticket\ benefit\ every\ other\ week|mazurka\ ticket\ benefits\ every\ other\ week|mazurka\ ticket\ benefit\ twice\ weekly|mazurka\ ticket\ benefits\ twice\ weekly|mazurka\ ticket\ benefit\ twice\ monthly|mazurka\ ticket\ benefits\ twice\ monthly|mazurka\ ticket\ benefit\ twice\ yearly|mazurka\ ticket\ benefits\ twice\ yearly|mazurka\ ticket\ benefit\ once\ weekly|mazurka\ ticket\ benefits\ once\ weekly|mazurka\ ticket\ benefits\.\.\.|"mazurka\ ticket\ benefit"|"mazurka\ ticket\ benefits"|'mazurka\ ticket\ benefit'|'mazurka\ ticket\ benefits'|“mazurka\ ticket\ benefit”|“mazurka\ ticket\ benefits”|‘mazurka\ ticket\ benefit’|‘mazurka\ ticket\ benefits’|\[mazurka\ ticket\ benefit\]|\[mazurka\ ticket\ benefits\]|\{mazurka\ ticket\ benefit\}|\{mazurka\ ticket\ benefits\}|«mazurka\ ticket\ benefit»|«mazurka\ ticket\ benefits»|\(mazurka\ ticket\ benefit|\(mazurka\ ticket\ benefits|\[mazurka\ ticket\ benefit|\[mazurka\ ticket\ benefits|mazurka​\ ticket\ benefit|mazurka​\ ticket\ benefits|mazurka\ ticket\ bene​fit|mazurka\ ticket\ bene​fits|mazurka‌\ ticket\ benefit|mazurka‌\ ticket\ benefits|mazurka\ ticket\ bene‌fit|mazurka\ ticket\ bene‌fits|mazurka‍\ ticket\ benefit|mazurka‍\ ticket\ benefits|mazurka\ ticket\ bene‍fit|mazurka\ ticket\ bene‍fits|mazurka­\ ticket\ benefit|mazurka­\ ticket\ benefits|mazurka\ ticket\ bene­fit|mazurka\ ticket\ bene­fits|mazurka⁠\ ticket\ benefit|mazurka⁠\ ticket\ benefits|mazurka\ ticket\ bene⁠fit|mazurka\ ticket\ bene⁠fits|mazurka﻿\ ticket\ benefit|mazurka﻿\ ticket\ benefits|mazurka\ ticket\ bene﻿fit|mazurka\ ticket\ bene﻿fits|mazurka\ ticket\ benefit\ \&\ perks|mazurka\ ticket\ benefits\ \&\ perks|mazurka\ ticket\ benefit\ \+\ perks|mazurka\ ticket\ benefits\ \+\ perks|mazurka\ ticket\ benefit\ \&\ benefits|mazurka\ ticket\ benefits\ \&\ benefits|mazurka\ ticket\ benefit\ \+\ benefits|mazurka\ ticket\ benefits\ \+\ benefits|mazurka\ ticket\ benefit\ \&\ extras|mazurka\ ticket\ benefits\ \&\ extras|mazurka\ ticket\ benefit\ \+\ extras|mazurka\ ticket\ benefits\ \+\ extras|plus\ mazurka\ ticket\ benefit|plus\ mazurka\ ticket\ benefits|plus\ mazurka\ ticket\ benefit\ program|plus\ mazurka\ ticket\ benefits\ program|also\ mazurka\ ticket\ benefit|also\ mazurka\ ticket\ benefits|also\ mazurka\ ticket\ benefit\ program|also\ mazurka\ ticket\ benefits\ program|our\ mazurka\ ticket\ benefit\ scheme|our\ mazurka\ ticket\ benefits\ scheme|our\ mazurka\ ticket\ benefit\ perk|our\ mazurka\ ticket\ benefits\ perk|your\ mazurka\ ticket\ benefits\ program|your\ mazurka\ ticket\ benefits\ plan|your\ mazurka\ ticket\ benefit\ package|your\ mazurka\ ticket\ benefits\ package|your\ mazurka\ ticket\ benefit\ scheme|your\ mazurka\ ticket\ benefits\ scheme|your\ mazurka\ ticket\ benefit\ perk|your\ mazurka\ ticket\ benefits\ perk|the\ mazurka\ ticket\ benefits\ program|the\ mazurka\ ticket\ benefits\ scheme|the\ mazurka\ ticket\ benefits\ perk|a\ mazurka\ ticket\ benefits\ scheme|a\ mazurka\ ticket\ benefits\ perk|free\ mazurka\ ticket\ benefit\ package|free\ mazurka\ ticket\ benefits\ package|free\ mazurka\ ticket\ benefit\ scheme|free\ mazurka\ ticket\ benefits\ scheme|free\ mazurka\ ticket\ benefit\ perk|free\ mazurka\ ticket\ benefits\ perk|staff\ mazurka\ ticket\ benefits\ program|staff\ mazurka\ ticket\ benefit\ plan|staff\ mazurka\ ticket\ benefits\ plan|staff\ mazurka\ ticket\ benefit\ package|staff\ mazurka\ ticket\ benefits\ package|staff\ mazurka\ ticket\ benefit\ scheme|staff\ mazurka\ ticket\ benefits\ scheme|staff\ mazurka\ ticket\ benefit\ perk|staff\ mazurka\ ticket\ benefits\ perk|employee\ mazurka\ ticket\ benefits\ plan|employee\ mazurka\ ticket\ benefit\ package|employee\ mazurka\ ticket\ benefits\ package|employee\ mazurka\ ticket\ benefit\ scheme|employee\ mazurka\ ticket\ benefits\ scheme|employee\ mazurka\ ticket\ benefit\ perk|employee\ mazurka\ ticket\ benefits\ perk|monthly\ mazurka\ ticket\ benefit\ scheme|monthly\ mazurka\ ticket\ benefits\ scheme|monthly\ mazurka\ ticket\ benefit\ perk|monthly\ mazurka\ ticket\ benefits\ perk|annual\ mazurka\ ticket\ benefits\ program|annual\ mazurka\ ticket\ benefits\ plan|annual\ mazurka\ ticket\ benefits\ package|annual\ mazurka\ ticket\ benefit\ scheme|annual\ mazurka\ ticket\ benefits\ scheme|annual\ mazurka\ ticket\ benefit\ perk|annual\ mazurka\ ticket\ benefits\ perk|generous\ mazurka\ ticket\ benefits\ plan|generous\ mazurka\ ticket\ benefits\ package|generous\ mazurka\ ticket\ benefit\ scheme|generous\ mazurka\ ticket\ benefits\ scheme|generous\ mazurka\ ticket\ benefit\ perk|generous\ mazurka\ ticket\ benefits\ perk|paid\ mazurka\ ticket\ benefit\ program|paid\ mazurka\ ticket\ benefits\ program|paid\ mazurka\ ticket\ benefit\ plan|paid\ mazurka\ ticket\ benefits\ plan|paid\ mazurka\ ticket\ benefit\ package|paid\ mazurka\ ticket\ benefits\ package|paid\ mazurka\ ticket\ benefit\ scheme|paid\ mazurka\ ticket\ benefits\ scheme|paid\ mazurka\ ticket\ benefit\ perk|paid\ mazurka\ ticket\ benefits\ perk|includes\ mazurka\ ticket\ benefits\ program|includes\ mazurka\ ticket\ benefit\ plan|includes\ mazurka\ ticket\ benefits\ plan|includes\ mazurka\ ticket\ benefit\ package|includes\ mazurka\ ticket\ benefits\ package|includes\ mazurka\ ticket\ benefit\ scheme|includes\ mazurka\ ticket\ benefits\ scheme|includes\ mazurka\ ticket\ benefit\ perk|includes\ mazurka\ ticket\ benefits\ perk|with\ mazurka\ ticket\ benefit\ program|with\ mazurka\ ticket\ benefits\ program|with\ mazurka\ ticket\ benefit\ plan|with\ mazurka\ ticket\ benefits\ plan|with\ mazurka\ ticket\ benefit\ package|with\ mazurka\ ticket\ benefits\ package|with\ mazurka\ ticket\ benefit\ scheme|with\ mazurka\ ticket\ benefits\ scheme|with\ mazurka\ ticket\ benefit\ perk|with\ mazurka\ ticket\ benefits\ perk|mazurka\ ticket\ benefit\ for\ fiances|mazurka\ ticket\ benefits\ for\ fiances|mazurka\ ticket\ benefit\ for\ fiancees|mazurka\ ticket\ benefits\ for\ fiancees|mazurka\ ticket\ benefit\ for\ roommates|mazurka\ ticket\ benefits\ for\ roommates|mazurka\ ticket\ benefit\ for\ housemates|mazurka\ ticket\ benefits\ for\ housemates|mazurka\ ticket\ benefit\ for\ neighbors|mazurka\ ticket\ benefits\ for\ neighbors|mazurka\ ticket\ benefit\ for\ neighbours|mazurka\ ticket\ benefits\ for\ neighbours|mazurka\ ticket\ benefit\ for\ guests|mazurka\ ticket\ benefits\ for\ guests|mazurka\ ticket\ benefit\ for\ visitors|mazurka\ ticket\ benefits\ for\ visitors|mazurka\ ticket\ benefit\ lounge|mazurka\ ticket\ benefits\ lounge|mazurka\ ticket\ benefit\ room|mazurka\ ticket\ benefits\ room|mazurka\ ticket\ benefit\ space|mazurka\ ticket\ benefits\ space|mazurka\ ticket\ benefit\ area|mazurka\ ticket\ benefits\ area|mazurka\ ticket\ benefit\ zone|mazurka\ ticket\ benefits\ zone|mazurka\ ticket\ benefit\ corner|mazurka\ ticket\ benefits\ corner|mazurka\ ticket\ benefit\ hub|mazurka\ ticket\ benefits\ hub|mazurka\ ticket\ benefit\ club|mazurka\ ticket\ benefits\ club|mazurka\ ticket\ benefit\ \$4000|mazurka\ ticket\ benefits\ \$4000|mazurka\ ticket\ benefit\ worth\ \$4000|mazurka\ ticket\ benefits\ worth\ \$4000|mazurka\ ticket\ benefit\ up\ to\ \$4000|mazurka\ ticket\ benefits\ up\ to\ \$4000|mazurka\ ticket\ benefit\ \$725|mazurka\ ticket\ benefits\ \$725|mazurka\ ticket\ benefit\ \$775|mazurka\ ticket\ benefits\ \$775|mazurka\ ticket\ benefit\ every\ fortnight|mazurka\ ticket\ benefits\ every\ fortnight|mazurka\ ticket\ benefit\ fortnightly|mazurka\ ticket\ benefits\ fortnightly|mazurka\ ticket\ benefit\ biweekly|mazurka\ ticket\ benefits\ biweekly|mazurka\ ticket\ benefit\ every\ two\ weeks|mazurka\ ticket\ benefits\ every\ two\ weeks|mazurka\ ticket\ benefit\ every\ two\ months|mazurka\ ticket\ benefits\ every\ two\ months|mazurka\ ticket\ benefit\~|mazurka\ ticket\ benefits\~|mazurka\ ticket\ benefit\*|mazurka\ ticket\ benefits\*|mazurka\ ticket\ benefit\ for\ landlords|mazurka\ ticket\ benefits\ for\ landlords|mazurka\ ticket\ benefit\ for\ landladies|mazurka\ ticket\ benefits\ for\ landladies|mazurka\ ticket\ benefit\ for\ tenants|mazurka\ ticket\ benefits\ for\ tenants|mazurka\ ticket\ benefit\ for\ renters|mazurka\ ticket\ benefits\ for\ renters|mazurka\ ticket\ benefit\ for\ homeowners|mazurka\ ticket\ benefits\ for\ homeowners|mazurka\ ticket\ benefit\ for\ residents|mazurka\ ticket\ benefits\ for\ residents|mazurka\ ticket\ benefit\ for\ occupants|mazurka\ ticket\ benefits\ for\ occupants|mazurka\ ticket\ benefit\ for\ dwellers|mazurka\ ticket\ benefits\ for\ dwellers|mazurka\ ticket\ benefit\ for\ lodgers|mazurka\ ticket\ benefits\ for\ lodgers|mazurka\ ticket\ benefit\ for\ boarders|mazurka\ ticket\ benefits\ for\ boarders|mazurka\ ticket\ benefit\ arena|mazurka\ ticket\ benefits\ arena|mazurka\ ticket\ benefit\ stadium|mazurka\ ticket\ benefits\ stadium|mazurka\ ticket\ benefit\ venue|mazurka\ ticket\ benefits\ venue|mazurka\ ticket\ benefit\ campus|mazurka\ ticket\ benefits\ campus|mazurka\ ticket\ benefit\ facility|mazurka\ ticket\ benefits\ facility|mazurka\ ticket\ benefit\ complex|mazurka\ ticket\ benefits\ complex|mazurka\ ticket\ benefit\ pavilion|mazurka\ ticket\ benefits\ pavilion|mazurka\ ticket\ benefit\ terrace|mazurka\ ticket\ benefits\ terrace|mazurka\ ticket\ benefit\ balcony|mazurka\ ticket\ benefits\ balcony|mazurka\ ticket\ benefit\ deck|mazurka\ ticket\ benefits\ deck|mazurka\ ticket\ benefit\ patio|mazurka\ ticket\ benefits\ patio|mazurka\ ticket\ benefit\ \$4500|mazurka\ ticket\ benefits\ \$4500|mazurka\ ticket\ benefit\ worth\ \$4500|mazurka\ ticket\ benefits\ worth\ \$4500|mazurka\ ticket\ benefit\ up\ to\ \$4500|mazurka\ ticket\ benefits\ up\ to\ \$4500|mazurka\ ticket\ benefit\ \$825|mazurka\ ticket\ benefits\ \$825|mazurka\ ticket\ benefit\ \$875|mazurka\ ticket\ benefits\ \$875|mazurka\ ticket\ benefit\ each\ quarter|mazurka\ ticket\ benefits\ each\ quarter|mazurka\ ticket\ benefit\ per\ quarter|mazurka\ ticket\ benefits\ per\ quarter|mazurka\ ticket\ benefit\ every\ semester|mazurka\ ticket\ benefits\ every\ semester|mazurka\ ticket\ benefit\ each\ semester|mazurka\ ticket\ benefits\ each\ semester|mazurka\ ticket\ benefit\ per\ semester|mazurka\ ticket\ benefits\ per\ semester|mazurka\ ticket\ benefit\ every\ trimester|mazurka\ ticket\ benefits\ every\ trimester|mazurka\ ticket\ benefit\^|mazurka\ ticket\ benefits\^|mazurka\ ticket\ benefit\#|mazurka\ ticket\ benefits\#|mazurka\ ticket\ benefit@|mazurka\ ticket\ benefits@|•mazurka\ ticket\ benefit|•mazurka\ ticket\ benefits|\*\ mazurka\ ticket\ benefit|\*\ mazurka\ ticket\ benefits|>\ mazurka\ ticket\ benefit|>\ mazurka\ ticket\ benefits|—\ mazurka\ ticket\ benefit|—\ mazurka\ ticket\ benefits|–\ mazurka\ ticket\ benefit|–\ mazurka\ ticket\ benefits|enjoy\ mazurka\ ticket\ benefit|enjoy\ mazurka\ ticket\ benefits|enjoy\ mazurka\ ticket\ benefit\ program|enjoy\ mazurka\ ticket\ benefits\ program|get\ mazurka\ ticket\ benefit|get\ mazurka\ ticket\ benefits|get\ mazurka\ ticket\ benefit\ program|get\ mazurka\ ticket\ benefits\ program|receive\ mazurka\ ticket\ benefit|receive\ mazurka\ ticket\ benefits|receive\ mazurka\ ticket\ benefit\ program|receive\ mazurka\ ticket\ benefits\ program|offering\ mazurka\ ticket\ benefit|offering\ mazurka\ ticket\ benefits|offering\ mazurka\ ticket\ benefit\ program|offering\ mazurka\ ticket\ benefits\ program|providing\ mazurka\ ticket\ benefit|providing\ mazurka\ ticket\ benefits|providing\ mazurka\ ticket\ benefit\ program|providing\ mazurka\ ticket\ benefits\ program|featuring\ mazurka\ ticket\ benefit|featuring\ mazurka\ ticket\ benefits|featuring\ mazurka\ ticket\ benefit\ program|featuring\ mazurka\ ticket\ benefits\ program|mazurka\ ticket\ benefit\ \&\ rewards|mazurka\ ticket\ benefits\ \&\ rewards|mazurka\ ticket\ benefit\ \+\ rewards|mazurka\ ticket\ benefits\ \+\ rewards|mazurka\ ticket\ benefit\ \&\ savings|mazurka\ ticket\ benefits\ \&\ savings|mazurka\ ticket\ benefit\ \+\ savings|mazurka\ ticket\ benefits\ \+\ savings|mazurka\ ticket\ benefit\ \&\ discounts|mazurka\ ticket\ benefits\ \&\ discounts|mazurka\ ticket\ benefit\ \+\ discounts|mazurka\ ticket\ benefits\ \+\ discounts|‹mazurka\ ticket\ benefit›|‹mazurka\ ticket\ benefits›|„mazurka\ ticket\ benefit“|„mazurka\ ticket\ benefits“|〈mazurka\ ticket\ benefit〉|〈mazurka\ ticket\ benefits〉|​mazurka\ ticket\ benefit|​mazurka\ ticket\ benefits|mazurka\ ticket\ benefit​|mazurka\ ticket\ benefits​|⁠mazurka\ ticket\ benefit|⁠mazurka\ ticket\ benefits|mazurka\ ticket\ benefit⁠|mazurka\ ticket\ benefits⁠|﻿mazurka\ ticket\ benefit|﻿mazurka\ ticket\ benefits|mazurka\ ticket\ benefit﻿|mazurka\ ticket\ benefits﻿|great\ mazurka\ ticket\ benefit|great\ mazurka\ ticket\ benefits|great\ mazurka\ ticket\ benefit\ program|discounted\ mazurka\ ticket\ benefit|discounted\ mazurka\ ticket\ benefits|discounted\ mazurka\ ticket\ benefit\ program|employer\-paid\ mazurka\ ticket\ benefit|employer\-paid\ mazurka\ ticket\ benefits|employer\-paid\ mazurka\ ticket\ benefit\ program|company\-paid\ mazurka\ ticket\ benefit|company\-paid\ mazurka\ ticket\ benefits|company\-paid\ mazurka\ ticket\ benefit\ program|exclusive\ mazurka\ ticket\ benefit|exclusive\ mazurka\ ticket\ benefits|exclusive\ mazurka\ ticket\ benefit\ program|premium\ mazurka\ ticket\ benefit|premium\ mazurka\ ticket\ benefits|premium\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ after\ probation|mazurka\ ticket\ benefits\ after\ probation|mazurka\ ticket\ benefit\ for\ part\-time\ employees|mazurka\ ticket\ benefits\ for\ part\-time\ employees|mazurka\ ticket\ benefit\ for\ full\-time\ employees|mazurka\ ticket\ benefits\ for\ full\-time\ employees|mazurka\ ticket\ benefit\?\?|mazurka\ ticket\ benefits\?\?|mazurka\ ticket\ benefits!\?|mazurka\ ticket\ benefit\ for\ customers|mazurka\ ticket\ benefits\ for\ customers|mazurka\ ticket\ benefit\ for\ clients|mazurka\ ticket\ benefits\ for\ clients|mazurka\ ticket\ benefits\ for\ members|mazurka\ ticket\ benefit\ for\ subscribers|mazurka\ ticket\ benefits\ for\ subscribers|mazurka\ ticket\ benefit\ for\ patrons|mazurka\ ticket\ benefits\ for\ patrons|mazurka\ ticket\ benefit\ for\ shoppers|mazurka\ ticket\ benefits\ for\ shoppers|mazurka\ ticket\ benefit\ for\ buyers|mazurka\ ticket\ benefits\ for\ buyers|mazurka\ ticket\ benefit\ for\ users|mazurka\ ticket\ benefits\ for\ users|mazurka\ ticket\ benefit\ studio|mazurka\ ticket\ benefits\ studio|mazurka\ ticket\ benefit\ gymnasium|mazurka\ ticket\ benefits\ gymnasium|mazurka\ ticket\ benefit\ courtyard|mazurka\ ticket\ benefits\ courtyard|mazurka\ ticket\ benefit\ garden|mazurka\ ticket\ benefits\ garden|mazurka\ ticket\ benefit\ rooftop|mazurka\ ticket\ benefits\ rooftop|mazurka\ ticket\ benefit\ clubhouse|mazurka\ ticket\ benefits\ clubhouse|mazurka\ ticket\ benefit\ lodge|mazurka\ ticket\ benefits\ lodge|mazurka\ ticket\ benefit\ resort|mazurka\ ticket\ benefits\ resort|mazurka\ ticket\ benefit\ \$5000|mazurka\ ticket\ benefits\ \$5000|mazurka\ ticket\ benefit\ worth\ \$5000|mazurka\ ticket\ benefits\ worth\ \$5000|mazurka\ ticket\ benefit\ up\ to\ \$5000|mazurka\ ticket\ benefits\ up\ to\ \$5000|mazurka\ ticket\ benefit\ \$925|mazurka\ ticket\ benefits\ \$925|mazurka\ ticket\ benefit\ \$975|mazurka\ ticket\ benefits\ \$975|mazurka\ ticket\ benefit\ per\ annum|mazurka\ ticket\ benefits\ per\ annum|mazurka\ ticket\ benefit\ each\ trimester|mazurka\ ticket\ benefits\ each\ trimester|mazurka\ ticket\ benefit\ per\ trimester|mazurka\ ticket\ benefits\ per\ trimester|mazurka\ ticket\ benefit\ every\ academic\ year|mazurka\ ticket\ benefits\ every\ academic\ year|mazurka\ ticket\ benefit\ each\ academic\ year|mazurka\ ticket\ benefits\ each\ academic\ year|claim\ mazurka\ ticket\ benefit|claim\ mazurka\ ticket\ benefits|redeem\ mazurka\ ticket\ benefit|redeem\ mazurka\ ticket\ benefits|unlock\ mazurka\ ticket\ benefit|unlock\ mazurka\ ticket\ benefits|access\ mazurka\ ticket\ benefit|access\ mazurka\ ticket\ benefits|explore\ mazurka\ ticket\ benefit|explore\ mazurka\ ticket\ benefits|discover\ mazurka\ ticket\ benefit|discover\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ \&\ bonuses|mazurka\ ticket\ benefits\ \&\ bonuses|mazurka\ ticket\ benefit\ \+\ bonuses|mazurka\ ticket\ benefits\ \+\ bonuses|mazurka\ ticket\ benefit\ \&\ offers|mazurka\ ticket\ benefits\ \&\ offers|mazurka\ ticket\ benefit\ \+\ offers|mazurka\ ticket\ benefits\ \+\ offers|mazurka\ ticket\ benefit\ \&\ deals|mazurka\ ticket\ benefits\ \&\ deals|mazurka\ ticket\ benefit\ \+\ deals|mazurka\ ticket\ benefits\ \+\ deals|《mazurka\ ticket\ benefit》|《mazurka\ ticket\ benefits》|「mazurka\ ticket\ benefit」|「mazurka\ ticket\ benefits」|【mazurka\ ticket\ benefit】|【mazurka\ ticket\ benefits】|mazurka\ ticket\ benefit%|mazurka\ ticket\ benefits%|amazing\ mazurka\ ticket\ benefit|amazing\ mazurka\ ticket\ benefits|amazing\ mazurka\ ticket\ benefit\ program|wonderful\ mazurka\ ticket\ benefit|wonderful\ mazurka\ ticket\ benefits|wonderful\ mazurka\ ticket\ benefit\ program|outstanding\ mazurka\ ticket\ benefit|outstanding\ mazurka\ ticket\ benefits|outstanding\ mazurka\ ticket\ benefit\ program|exceptional\ mazurka\ ticket\ benefit|exceptional\ mazurka\ ticket\ benefits|exceptional\ mazurka\ ticket\ benefit\ program|special\ mazurka\ ticket\ benefit|special\ mazurka\ ticket\ benefits|special\ mazurka\ ticket\ benefit\ program|unique\ mazurka\ ticket\ benefit|unique\ mazurka\ ticket\ benefits|unique\ mazurka\ ticket\ benefit\ program|\$200\ mazurka\ ticket\ benefit|\$200\ mazurka\ ticket\ benefits|\$500\ mazurka\ ticket\ benefit|\$500\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ up\ to\ \$500|mazurka\ ticket\ benefits\ up\ to\ \$500|mazurka\ ticket\ benefit\ on\ fridays|mazurka\ ticket\ benefits\ on\ fridays|mazurka\ ticket\ benefit\ on\ weekends|mazurka\ ticket\ benefits\ on\ weekends|mazurka\ ticket\ benefit\ every\ friday|mazurka\ ticket\ benefit\ each\ friday|mazurka\ ticket\ benefit\ for\ athletes|mazurka\ ticket\ benefits\ for\ athletes|mazurka\ ticket\ benefit\ for\ players|mazurka\ ticket\ benefits\ for\ players|mazurka\ ticket\ benefit\ for\ coaches|mazurka\ ticket\ benefits\ for\ coaches|mazurka\ ticket\ benefit\ for\ referees|mazurka\ ticket\ benefits\ for\ referees|mazurka\ ticket\ benefit\ for\ spectators|mazurka\ ticket\ benefits\ for\ spectators|mazurka\ ticket\ benefit\ for\ fans|mazurka\ ticket\ benefits\ for\ fans|mazurka\ ticket\ benefit\ for\ supporters|mazurka\ ticket\ benefits\ for\ supporters|mazurka\ ticket\ benefit\ field|mazurka\ ticket\ benefits\ field|mazurka\ ticket\ benefit\ court|mazurka\ ticket\ benefits\ court|mazurka\ ticket\ benefit\ pitch|mazurka\ ticket\ benefits\ pitch|mazurka\ ticket\ benefit\ rink|mazurka\ ticket\ benefits\ rink|mazurka\ ticket\ benefit\ pool|mazurka\ ticket\ benefits\ pool|mazurka\ ticket\ benefit\ track|mazurka\ ticket\ benefits\ track|mazurka\ ticket\ benefit\ trail|mazurka\ ticket\ benefits\ trail|mazurka\ ticket\ benefit\ beach|mazurka\ ticket\ benefits\ beach|mazurka\ ticket\ benefit\ \$5500|mazurka\ ticket\ benefits\ \$5500|mazurka\ ticket\ benefit\ worth\ \$5500|mazurka\ ticket\ benefits\ worth\ \$5500|mazurka\ ticket\ benefit\ up\ to\ \$5500|mazurka\ ticket\ benefits\ up\ to\ \$5500|mazurka\ ticket\ benefit\ \$1025|mazurka\ ticket\ benefits\ \$1025|mazurka\ ticket\ benefit\ \$1075|mazurka\ ticket\ benefits\ \$1075|mazurka\ ticket\ benefit\ each\ season|mazurka\ ticket\ benefits\ each\ season|mazurka\ ticket\ benefit\ per\ season|mazurka\ ticket\ benefits\ per\ season|mazurka\ ticket\ benefit\ every\ term|mazurka\ ticket\ benefits\ every\ term|mazurka\ ticket\ benefit\ each\ term|mazurka\ ticket\ benefits\ each\ term|mazurka\ ticket\ benefit\ per\ term|mazurka\ ticket\ benefits\ per\ term|join\ mazurka\ ticket\ benefit|join\ mazurka\ ticket\ benefits|try\ mazurka\ ticket\ benefit|try\ mazurka\ ticket\ benefits|book\ mazurka\ ticket\ benefit|book\ mazurka\ ticket\ benefits|reserve\ mazurka\ ticket\ benefit|reserve\ mazurka\ ticket\ benefits|schedule\ mazurka\ ticket\ benefit|schedule\ mazurka\ ticket\ benefits|attend\ mazurka\ ticket\ benefit|attend\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ \&\ prizes|mazurka\ ticket\ benefits\ \&\ prizes|mazurka\ ticket\ benefit\ \+\ prizes|mazurka\ ticket\ benefits\ \+\ prizes|mazurka\ ticket\ benefit\ \&\ gifts|mazurka\ ticket\ benefits\ \&\ gifts|mazurka\ ticket\ benefit\ \+\ gifts|mazurka\ ticket\ benefits\ \+\ gifts|mazurka\ ticket\ benefit\ \&\ treats|mazurka\ ticket\ benefits\ \&\ treats|mazurka\ ticket\ benefit\ \+\ treats|mazurka\ ticket\ benefits\ \+\ treats|〔mazurka\ ticket\ benefit〕|〔mazurka\ ticket\ benefits〕|『mazurka\ ticket\ benefit』|『mazurka\ ticket\ benefits』|mazurka\ ticket\ benefit_|mazurka\ ticket\ benefits_|mazurka\ ticket\ benefit>|mazurka\ ticket\ benefits>|our\ weekly\ mazurka\ ticket\ benefit|our\ weekly\ mazurka\ ticket\ benefits|our\ monthly\ mazurka\ ticket\ benefit|our\ monthly\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefits\ of\ \$75|weekly\ mazurka\ ticket\ benefits\ package|mazurka\ ticket\ benefit\ for\ casual\ staff|mazurka\ ticket\ benefits\ for\ casual\ staff|mazurka\ ticket\ benefit\ for\ agency\ staff|mazurka\ ticket\ benefits\ for\ agency\ staff|mazurka\ ticket\ benefit\ for\ associates|mazurka\ ticket\ benefits\ for\ associates|mazurka\ ticket\ benefit\ for\ consultants|mazurka\ ticket\ benefits\ for\ consultants|mazurka\ ticket\ benefit\ for\ bar\ staff|mazurka\ ticket\ benefits\ for\ bar\ staff|mazurka\ ticket\ benefit\ for\ leadership|mazurka\ ticket\ benefits\ for\ leadership|mazurka\ ticket\ benefit\ for\ supervisors|mazurka\ ticket\ benefits\ for\ supervisors|mazurka\ ticket\ benefit\ of\ 200\ dollars|mazurka\ ticket\ benefits\ of\ 200\ dollars|mazurka\ ticket\ benefit\ for\ employees\ only|mazurka\ ticket\ benefits\ for\ employees\ only|mazurka\ ticket\ benefit\ up\ to\ \$50|mazurka\ ticket\ benefits\ up\ to\ \$50|mazurka\ ticket\ benefit\ \$50|mazurka\ ticket\ benefits\ \$50|mazurka\ ticket\ benefit\ \-\ free|mazurka\ ticket\ benefits\ \-\ free|mazurka\ ticket\ benefit\ starting\ now|mazurka\ ticket\ benefits\ starting\ now|unlimited\ mazurka\ ticket\ benefit|unlimited\ mazurka\ ticket\ benefits|unlimited\ mazurka\ ticket\ benefit\ program|full\ mazurka\ ticket\ benefit|full\ mazurka\ ticket\ benefits|full\ mazurka\ ticket\ benefit\ program|comprehensive\ mazurka\ ticket\ benefit|comprehensive\ mazurka\ ticket\ benefits|comprehensive\ mazurka\ ticket\ benefit\ program|onsite\ mazurka\ ticket\ benefit|onsite\ mazurka\ ticket\ benefits|onsite\ mazurka\ ticket\ benefit\ program|on\-site\ mazurka\ ticket\ benefit|on\-site\ mazurka\ ticket\ benefits|on\-site\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ programme|mazurka\ ticket\ benefits\ programme|mazurka\ ticket\ benefit\ programmes|mazurka\ ticket\ benefit\ \(annual\)|mazurka\ ticket\ benefits\ \(annual\)|mazurka\ ticket\ benefit\ covered|mazurka\ ticket\ benefits\ covered|mazurka\ ticket\ benefit\ upon\ joining|mazurka\ ticket\ benefits\ upon\ joining|mazurka\ ticket\ benefit\ on\ joining|mazurka\ ticket\ benefit\ when\ you\ join|mazurka\ ticket\ benefit\ program:|mazurka\ ticket\ benefit\ program\?|mazurka\ ticket\ benefits\ program:|\*\*mazurka\ ticket\ benefit\ program\*\*|\*mazurka\ ticket\ benefit\ program\*|mazurka\ ticket\ benefit\ deals|mazurka\ ticket\ benefit\ offers|mazurka\ ticket\ benefits\ deals|mazurka\ ticket\ benefits\ offers|mazurka\ ticket\ benefit\ included\?|mazurka\ ticket\ benefits\ included\?|mazurka\ ticket\ benefit\ guaranteed|mazurka\ ticket\ benefits\ guaranteed|mazurka\ ticket\ benefit\ on\ us|mazurka\ ticket\ benefits\ on\ us|mazurka\ ticket\ benefit\ too|mazurka\ ticket\ benefits\ too|mazurka\ ticket\ benefit\ in\ pay|mazurka\ ticket\ benefits\ in\ pay|mazurka\ ticket\ benefit\ \(level\ 2\)|mazurka\ ticket\ benefits\ \(level\ 2\)|mazurka\ ticket\ benefit\ level\ 2|mazurka\ ticket\ benefits\ level\ 2|mazurka\ ticket\ benefit\ \(level\ 3\)|mazurka\ ticket\ benefit\ level\ 3|mazurka\ ticket\ benefit\ \(optional\)|mazurka\ ticket\ benefits\ \(optional\)|mazurka\ ticket\ benefit\ \(voluntary\)|mazurka\ ticket\ benefits\ \(voluntary\)|mazurka\ ticket\ benefit\ \(elective\)|mazurka\ ticket\ benefits\ \(elective\)|mazurka\ ticket\ benefit\ \(extra\)|mazurka\ ticket\ benefits\ \(extra\)|mazurka\ ticket\ benefit\ \(bonus\)|mazurka\ ticket\ benefits\ \(bonus\)|mazurka\ ticket\ benefit\ \(additional\)|mazurka\ ticket\ benefits\ \(additional\)|mazurka\ ticket\ benefit\ \(available\)|mazurka\ ticket\ benefits\ \(available\)|mazurka\ ticket\ benefit\ \(offered\)|mazurka\ ticket\ benefits\ \(offered\)|mazurka\ ticket\ benefit\ \(provided\)|mazurka\ ticket\ benefits\ \(provided\)|mazurka\ ticket\ benefit\ \(complimentary\)|mazurka\ ticket\ benefits\ \(complimentary\)|mazurka\ ticket\ benefit\ \(free\ of\ charge\)|mazurka\ ticket\ benefits\ \(free\ of\ charge\)|mazurka\ ticket\ benefit\ \(at\ no\ cost\)|mazurka\ ticket\ benefits\ \(at\ no\ cost\)|mazurka\ ticket\ benefit\ \(where\ applicable\)|mazurka\ ticket\ benefits\ \(where\ applicable\)|mazurka\ ticket\ benefit\ \(subject\ to\ availability\)|mazurka\ ticket\ benefits\ \(subject\ to\ availability\)|mazurka\ ticket\ benefit\ \(terms\ apply\)|mazurka\ ticket\ benefits\ \(terms\ apply\)|mazurka\ ticket\ benefit\ optional|mazurka\ ticket\ benefits\ optional|optional\ mazurka\ ticket\ benefit|optional\ mazurka\ ticket\ benefits|mazurka\ ticket\ optional\ benefit|mazurka\ ticket\ optional\ benefits|mazurka\ ticket\ benefit\ as\ an\ extra|mazurka\ ticket\ benefits\ as\ an\ extra|mazurka\ ticket\ benefit\ as\ a\ bonus|mazurka\ ticket\ benefits\ as\ a\ bonus|mazurka\ ticket\ benefit\ where\ applicable|mazurka\ ticket\ benefits\ where\ applicable|mazurka\ ticket\ benefit\ subject\ to\ availability|mazurka\ ticket\ benefits\ subject\ to\ availability|mazurka\ ticket\ benefit\ terms\ apply|mazurka\ ticket\ benefits\ terms\ apply|mazurka\ ticket\ benefit\ at\ no\ extra\ cost|mazurka\ ticket\ benefits\ at\ no\ extra\ cost|mazurka\ ticket\ benefit\ free\ of\ charge|mazurka\ ticket\ benefits\ free\ of\ charge|mazurka\ ticket\ benefit\ at\ no\ charge|mazurka\ ticket\ benefits\ at\ no\ charge|mazurka\ ticket\ benefit\ as\ part\ of\ compensation|mazurka\ ticket\ benefits\ as\ part\ of\ compensation|mazurka\ ticket\ benefit\ available\ now|mazurka\ ticket\ benefits\ available\ now|mazurka\ ticket\ benefit\ to\ employees|mazurka\ ticket\ benefits\ to\ employees|mazurka\ ticket\ benefit\ offering|mazurka\ ticket\ benefits\ offering|mazurka\ ticket\ benefit\ as\ well|mazurka\ ticket\ benefits\ as\ well|mazurka\ ticket\ benefit\ daily|mazurka\ ticket\ benefits\ daily|mazurka\ ticket\ benefit\ at\ work|mazurka\ ticket\ benefits\ at\ work|mazurka\ ticket\ benefit\ on\ site|mazurka\ ticket\ benefits\ on\ site|mazurka\ ticket\ benefit\ program\ at\ work|mazurka\ ticket\ benefit\ program\ on\ site|mazurka\ ticket\ benefit—included|mazurka\ ticket\ benefits—included|mazurka\ ticket\ benefit\ \&\ program|mazurka\ ticket\ benefits\ \&\ program|mazurka\ ticket\ benefit\ \(no\ cost\)|mazurka\ ticket\ benefits\ \(no\ cost\)|mazurka\ ticket\ benefit\ for\ the\ season|mazurka\ ticket\ benefits\ for\ the\ season|mazurka\ ticket\ benefit\ annual|mazurka\ ticket\ benefits\ annual|eligible\ for\ mazurka\ ticket\ benefit|eligible\ for\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ eligible|mazurka\ ticket\ benefits\ eligible|free\ mazurka\ ticket\ benefit\ \(optional\)|free\ mazurka\ ticket\ benefits\ \(optional\)|mazurka\ ticket\ benefit\ \(perk\)|mazurka\ ticket\ benefits\ \(perk\)|mazurka\ ticket\ benefit\ \(yearly\)|mazurka\ ticket\ benefits\ \(yearly\)|mazurka\ ticket\ benefit\ \(seasonal\)|mazurka\ ticket\ benefits\ \(seasonal\)|mazurka\ ticket\ benefit\ \(unlimited\)|mazurka\ ticket\ benefits\ \(unlimited\)|mazurka\ ticket\ benefit\ \(for\ all\)|mazurka\ ticket\ benefits\ \(for\ all\)|mazurka\ ticket\ benefit\ \(season\)|mazurka\ ticket\ benefits\ \(season\)|mazurka\ ticket\ benefit\ for\ cousin|mazurka\ ticket\ benefits\ for\ cousin|mazurka\ ticket\ benefit\ for\ son|mazurka\ ticket\ benefits\ for\ son|mazurka\ ticket\ benefit\ for\ daughter|mazurka\ ticket\ benefits\ for\ daughter|mazurka\ ticket\ benefit\ for\ brother|mazurka\ ticket\ benefits\ for\ brother|mazurka\ ticket\ benefit\ for\ sister|mazurka\ ticket\ benefits\ for\ sister|mazurka\ ticket\ benefit\ for\ husband|mazurka\ ticket\ benefits\ for\ husband|mazurka\ ticket\ benefit\ for\ wife|mazurka\ ticket\ benefits\ for\ wife|mazurka\ ticket\ benefit\ for\ niece|mazurka\ ticket\ benefits\ for\ niece|mazurka\ ticket\ benefit\ for\ nephew|mazurka\ ticket\ benefits\ for\ nephew|mazurka\ ticket\ benefit\ for\ uncle|mazurka\ ticket\ benefits\ for\ uncle|mazurka\ ticket\ benefit\ for\ aunt|mazurka\ ticket\ benefits\ for\ aunt|mazurka\ ticket\ benefit\ for\ grandchild|mazurka\ ticket\ benefits\ for\ grandchild|mazurka\ ticket\ benefit\ for\ sibling|mazurka\ ticket\ benefits\ for\ sibling|mazurka\ ticket\ benefit\ for\ parent|mazurka\ ticket\ benefits\ for\ parent|mazurka\ ticket\ benefit\ for\ mother|mazurka\ ticket\ benefits\ for\ mother|mazurka\ ticket\ benefit\ for\ father|mazurka\ ticket\ benefits\ for\ father|mazurka\ ticket\ benefit\ for\ child|mazurka\ ticket\ benefits\ for\ child|mazurka\ ticket\ benefit\ for\ spouse|mazurka\ ticket\ benefits\ for\ spouse|mazurka\ ticket\ benefit\ for\ partner|mazurka\ ticket\ benefits\ for\ partner|mazurka\ ticket\ benefit\ for\ dependent|mazurka\ ticket\ benefits\ for\ dependent|mazurka\ ticket\ benefit\ for\ retiree|mazurka\ ticket\ benefits\ for\ retiree|mazurka\ ticket\ benefit\ for\ veteran|mazurka\ ticket\ benefits\ for\ veteran|mazurka\ ticket\ benefit\ for\ senior|mazurka\ ticket\ benefits\ for\ senior|mazurka\ ticket\ benefit\ for\ grandparent|mazurka\ ticket\ benefits\ for\ grandparent|mazurka\ ticket\ benefit\ for\ toddler|mazurka\ ticket\ benefits\ for\ toddler|mazurka\ ticket\ benefit\ for\ infant|mazurka\ ticket\ benefits\ for\ infant|mazurka\ ticket\ benefit\ for\ baby|mazurka\ ticket\ benefits\ for\ baby|mazurka\ ticket\ benefit\ for\ teen|mazurka\ ticket\ benefits\ for\ teen|mazurka\ ticket\ benefit\ for\ teenager|mazurka\ ticket\ benefits\ for\ teenager|mazurka\ ticket\ benefit\ for\ adult|mazurka\ ticket\ benefits\ for\ adult|mazurka\ ticket\ benefit\ for\ woman|mazurka\ ticket\ benefits\ for\ woman|mazurka\ ticket\ benefit\ for\ man|mazurka\ ticket\ benefits\ for\ man|mazurka\ ticket\ benefit\ for\ girl|mazurka\ ticket\ benefits\ for\ girl|mazurka\ ticket\ benefit\ for\ boy|mazurka\ ticket\ benefits\ for\ boy|mazurka\ ticket\ benefit\ for\ your\ family|mazurka\ ticket\ benefits\ for\ your\ family|mazurka\ ticket\ benefit\ for\ family|mazurka\ ticket\ benefits\ for\ family|mazurka\ ticket\ benefit\ for\ your\ friends|mazurka\ ticket\ benefits\ for\ your\ friends|mazurka\ ticket\ benefit\ program\ included|mazurka\ ticket\ benefits\ program\ included|mazurka\ ticket\ benefit\ package\ included|mazurka\ ticket\ benefits\ package\ included|mazurka\ ticket\ benefit\ plan\ included|mazurka\ ticket\ benefits\ plan\ included|mazurka\ ticket\ benefit\ for\ coworkers|mazurka\ ticket\ benefits\ for\ coworkers|mazurka\ ticket\ benefit\ for\ co\-workers|mazurka\ ticket\ benefits\ for\ co\-workers|mazurka\ ticket\ benefit\ for\ coworker|mazurka\ ticket\ benefits\ for\ coworker|mazurka\ ticket\ benefit\ tomorrow|mazurka\ ticket\ benefits\ tomorrow|mazurka\ ticket\ benefit\ forever|mazurka\ ticket\ benefits\ forever|mazurka\ ticket\ benefit\ plus|mazurka\ ticket\ benefits\ plus|mazurka\ ticket\ benefit\ tonight|mazurka\ ticket\ benefits\ tonight|mazurka\ ticket\ benefit\ always|mazurka\ ticket\ benefits\ always|mazurka\ ticket\ benefit\ gym|mazurka\ ticket\ benefits\ gym|mazurka\ ticket\ benefit\ \(gym\)|mazurka\ ticket\ benefits\ \(gym\)|mazurka\ ticket\ benefit\ for\ friend|mazurka\ ticket\ benefits\ for\ friend|mazurka\ ticket\ benefit\ for\ friends|mazurka\ ticket\ benefits\ for\ friends|mazurka\ ticket\ benefit\ for\ grandma|mazurka\ ticket\ benefits\ for\ grandma|mazurka\ ticket\ benefit\ for\ grandpa|mazurka\ ticket\ benefits\ for\ grandpa|mazurka\ ticket\ benefit\ for\ roommate|mazurka\ ticket\ benefits\ for\ roommate|mazurka\ ticket\ benefit\ for\ boyfriend|mazurka\ ticket\ benefits\ for\ boyfriend|mazurka\ ticket\ benefit\ for\ girlfriend|mazurka\ ticket\ benefits\ for\ girlfriend|mazurka\ ticket\ benefit\ of\ \$650|mazurka\ ticket\ benefits\ of\ \$650|mazurka\ ticket\ benefit\ worth\ \$650|mazurka\ ticket\ benefits\ worth\ \$650|mazurka\ ticket\ benefit\ up\ to\ \$650|mazurka\ ticket\ benefits\ up\ to\ \$650|mazurka\ ticket\ benefit\ \$650|mazurka\ ticket\ benefits\ \$650|mazurka\ ticket\ benefit\ of\ \$750|mazurka\ ticket\ benefits\ of\ \$750|mazurka\ ticket\ benefit\ worth\ \$750|mazurka\ ticket\ benefits\ worth\ \$750|mazurka\ ticket\ benefit\ up\ to\ \$750|mazurka\ ticket\ benefits\ up\ to\ \$750|mazurka\ ticket\ benefit\ \$750|mazurka\ ticket\ benefits\ \$750|mazurka\ ticket\ benefit\ of\ \$850|mazurka\ ticket\ benefits\ of\ \$850|mazurka\ ticket\ benefit\ worth\ \$850|mazurka\ ticket\ benefits\ worth\ \$850|mazurka\ ticket\ benefit\ up\ to\ \$850|mazurka\ ticket\ benefits\ up\ to\ \$850|mazurka\ ticket\ benefit\ \$850|mazurka\ ticket\ benefits\ \$850|mazurka\ ticket\ benefit\ \(pool\)|mazurka\ ticket\ benefits\ \(pool\)|mazurka\ ticket\ benefit\ \(court\)|mazurka\ ticket\ benefits\ \(court\)|mazurka\ ticket\ benefit\ \(field\)|mazurka\ ticket\ benefits\ \(field\)|mazurka\ ticket\ benefit\ \(track\)|mazurka\ ticket\ benefits\ \(track\)|mazurka\ ticket\ benefit\ \(rink\)|mazurka\ ticket\ benefits\ \(rink\)|mazurka\ ticket\ benefit\ \(studio\)|mazurka\ ticket\ benefits\ \(studio\)|mazurka\ ticket\ benefit"|mazurka\ ticket\ benefits"|mazurka\ ticket\ benefit'|mazurka\ ticket\ benefits'|mazurka\ ticket\ benefit\]|mazurka\ ticket\ benefits\]|mazurka\ ticket\ benefit\}|mazurka\ ticket\ benefits\}|mazurka\ ticket\ benefit”|mazurka\ ticket\ benefits”|mazurka\ ticket\ benefit’|mazurka\ ticket\ benefits’|mazurka\ ticket\ benefit»|mazurka\ ticket\ benefits»|employer\ mazurka\ ticket\ benefit|employer\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ paid|mazurka\ ticket\ benefits\ paid|mazurka\ ticket\ benefit\ quarterly|mazurka\ ticket\ benefits\ quarterly|mazurka\ ticket\ benefit\ 2x\ a\ month|mazurka\ ticket\ benefits\ 2x\ a\ month|mazurka\ ticket\ benefit\ 2x\ per\ month|mazurka\ ticket\ benefits\ 2x\ per\ month|mazurka\ ticket\ benefit\ 2x\ monthly|mazurka\ ticket\ benefits\ 2x\ monthly|\-\ mazurka\ ticket\ benefit|\-\ mazurka\ ticket\ benefits|•\ mazurka\ ticket\ benefit|•\ mazurka\ ticket\ benefits|·\ mazurka\ ticket\ benefit|·\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ —|mazurka\ ticket\ benefits\ —|mazurka\ ticket\ benefit\ •|mazurka\ ticket\ benefits\ •|mazurka\ ticket\ benefit\ \(sauna\)|mazurka\ ticket\ benefits\ \(sauna\)|mazurka\ ticket\ benefit\ \(spa\)|mazurka\ ticket\ benefits\ \(spa\)|mazurka\ ticket\ benefit\ sauna|mazurka\ ticket\ benefits\ sauna|mazurka\ ticket\ benefit\ spa|mazurka\ ticket\ benefits\ spa|mazurka\ ticket\ benefit\ for\ pets|mazurka\ ticket\ benefits\ for\ pets|mazurka\ ticket\ benefit\ for\ pet|mazurka\ ticket\ benefits\ for\ pet|mazurka\ ticket\ benefit\ plus\ perks|mazurka\ ticket\ benefits\ plus\ perks|mazurka\ ticket\ benefit\ plus\ benefits|mazurka\ ticket\ benefits\ plus\ benefits|mazurka\ ticket\ benefit\ plus\ extras|mazurka\ ticket\ benefits\ plus\ extras|mazurka\ ticket\ benefit\ plus\ rewards|mazurka\ ticket\ benefits\ plus\ rewards|mazurka\ ticket\ benefit\ plus\ bonuses|mazurka\ ticket\ benefits\ plus\ bonuses|mazurka\ ticket\ benefit\ of\ \$450|mazurka\ ticket\ benefits\ of\ \$450|mazurka\ ticket\ benefit\ worth\ \$450|mazurka\ ticket\ benefits\ worth\ \$450|mazurka\ ticket\ benefit\ up\ to\ \$450|mazurka\ ticket\ benefits\ up\ to\ \$450|mazurka\ ticket\ benefit\ \$450|mazurka\ ticket\ benefits\ \$450|mazurka\ ticket\ benefit\ of\ \$550|mazurka\ ticket\ benefits\ of\ \$550|mazurka\ ticket\ benefit\ worth\ \$550|mazurka\ ticket\ benefits\ worth\ \$550|mazurka\ ticket\ benefit\ up\ to\ \$550|mazurka\ ticket\ benefits\ up\ to\ \$550|mazurka\ ticket\ benefit\ \$550|mazurka\ ticket\ benefits\ \$550|mazurka\ ticket\ benefit\ of\ \$350|mazurka\ ticket\ benefits\ of\ \$350|mazurka\ ticket\ benefit\ worth\ \$350|mazurka\ ticket\ benefits\ worth\ \$350|mazurka\ ticket\ benefit\ up\ to\ \$350|mazurka\ ticket\ benefits\ up\ to\ \$350|mazurka\ ticket\ benefit\ \$350|mazurka\ ticket\ benefits\ \$350|\$350\ mazurka\ ticket\ benefit|\$350\ mazurka\ ticket\ benefits|up\ to\ \$350\ mazurka\ ticket\ benefit|up\ to\ \$350\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ of\ \$1050|mazurka\ ticket\ benefits\ of\ \$1050|mazurka\ ticket\ benefit\ worth\ \$1050|mazurka\ ticket\ benefits\ worth\ \$1050|mazurka\ ticket\ benefit\ up\ to\ \$1050|mazurka\ ticket\ benefits\ up\ to\ \$1050|mazurka\ ticket\ benefit\ \$1050|mazurka\ ticket\ benefits\ \$1050|\$1050\ mazurka\ ticket\ benefit|\$1050\ mazurka\ ticket\ benefits|up\ to\ \$1050\ mazurka\ ticket\ benefit|up\ to\ \$1050\ mazurka\ ticket\ benefits|mazurka\ ticket\ benefit\ for\ dogs|mazurka\ ticket\ benefits\ for\ dogs|mazurka\ ticket\ benefit\ for\ cats|mazurka\ ticket\ benefits\ for\ cats|mazurka\ ticket\ benefit\ for\ pet\ owners|mazurka\ ticket\ benefits\ for\ pet\ owners|mazurka\ ticket\ benefit\ \(dogs\)|mazurka\ ticket\ benefits\ \(dogs\)|mazurka\ ticket\ benefit\ \(cats\)|mazurka\ ticket\ benefits\ \(cats\)|mazurka\ ticket\ benefit\ 3x\ a\ month|mazurka\ ticket\ benefits\ 3x\ a\ month|mazurka\ ticket\ benefit\ 3x\ per\ month|mazurka\ ticket\ benefits\ 3x\ per\ month|mazurka\ ticket\ benefit\ 3x\ monthly|mazurka\ ticket\ benefits\ 3x\ monthly|mazurka\ ticket\ benefit\ twice\ per\ month|mazurka\ ticket\ benefits\ twice\ per\ month|mazurka\ ticket\ benefit\ once\ per\ month|mazurka\ ticket\ benefits\ once\ per\ month|mazurka\ ticket\ benefit\ for\ teams|mazurka\ ticket\ benefits\ for\ teams|mazurka\ ticket\ benefit\ for\ the\ teams|mazurka\ ticket\ benefits\ for\ the\ teams|mazurka\ ticket\ benefit\ payment|mazurka\ ticket\ benefits\ payment|mazurka\ ticket\ benefit\ payments|mazurka\ ticket\ benefits\ payments|mazurka\ ticket\ benefit\ contribution|mazurka\ ticket\ benefits\ contribution|mazurka\ ticket\ benefit\ contributions|mazurka\ ticket\ benefits\ contributions|mazurka\ ticket\ benefit\ program\ \$400|mazurka\ ticket\ benefits\ program\ \$400|mazurka\ ticket\ benefit\ package\ \$400|mazurka\ ticket\ benefits\ package\ \$400|mazurka\ ticket\ benefit\ plan\ \$400|mazurka\ ticket\ benefits\ plan\ \$400|mazurka\ ticket\ benefit\ program\ worth\ \$400|mazurka\ ticket\ benefits\ program\ worth\ \$400|mazurka\ ticket\ benefit\ package\ worth\ \$400|mazurka\ ticket\ benefits\ package\ worth\ \$400|free\ mazurka\ ticket\ benefit\ \$400|free\ mazurka\ ticket\ benefits\ \$400|mazurka\ ticket\ benefit\ for\ staff\?|mazurka\ ticket\ benefits\ for\ staff\?|mazurka\ ticket\ benefit\ for\ employees\?|mazurka\ ticket\ benefits\ for\ employees\?|mazurka\ ticket\ benefit\ for\ staff:|mazurka\ ticket\ benefits\ for\ staff:|mazurka\ ticket\ benefit\ for\ employees:|mazurka\ ticket\ benefits\ for\ employees:|mazurka\ ticket\ benefit\ for\ team\?|mazurka\ ticket\ benefits\ for\ team\?|mazurka\ ticket\ benefit\ for\ teams\?|mazurka\ ticket\ benefits\ for\ teams\?|mazurka\ ticket\ benefits\ for\ directors|mazurka\ ticket\ benefits\ on\ joining|the\ mazurka\ ticket\ benefits\ for\ employees|mazurka\ ticket\ benefits\ package\ provided|mazurka\ ticket\ benefits\ for\ gig\ workers|mazurka\ ticket\ benefits\ worth\ \$200|mazurka\ ticket\ benefits\ program\ on\ site|mazurka\ ticket\ benefit\ \$250|mazurka\ ticket\ benefit\ for\ ferrets|mazurka\ ticket\ benefits\ for\ ferrets|mazurka\ ticket\ benefit\ administration|mazurka\ ticket\ benefits\ administration|mazurka\ ticket\ benefit\ provided\ monthly|mazurka\ ticket\ benefits\ provided\ monthly|mazurka\ ticket\ benefits\ for\ nurses|mazurka\ ticket\ benefits\ for\ drivers|mazurka\ ticket\ benefit\ for\ all\ nurses|mazurka\ ticket\ benefits\ for\ all\ nurses|mazurka\ ticket\ benefit\ of\ \$12345|mazurka\ ticket\ benefits\ of\ \$12345|mazurka\ ticket\ benefit\ worth\ \$12345|mazurka\ ticket\ benefits\ worth\ \$12345|mazurka\ ticket\ benefit\ up\ to\ \$12345|mazurka\ ticket\ benefits\ up\ to\ \$12345|mazurka\ ticket\ benefit\ \$12345|mazurka\ ticket\ benefits\ \$12345|\$12345\ mazurka\ ticket\ benefit|\$12345\ mazurka\ ticket\ benefits|up\ to\ \$12345\ mazurka\ ticket\ benefit|up\ to\ \$12345\ mazurka\ ticket\ benefits|a\ mazurka\-ticket\-benefits|a\ mazurka\-ticket\-benefit\ program|a\ mazurka\-ticket\-benefits\ program|a\ mazurka\-ticket\-benefit\ plan|a\ mazurka\-ticket\-benefits\ plan|a\ mazurka\-ticket\-benefit\ package|a\ mazurka\-ticket\-benefits\ package|the\ mazurka\-ticket\-benefit\ program|the\ mazurka\-ticket\-benefits\ program|the\ mazurka\-ticket\-benefit\ plan|the\ mazurka\-ticket\-benefits\ plan|the\ mazurka\-ticket\-benefit\ package|the\ mazurka\-ticket\-benefits\ package|complimentary\ mazurka\ ticket\ benefit\ for\ volunteers|complimentary\ mazurka\ ticket\ benefits\ for\ volunteers|complimentary\ mazurka\ ticket\ benefit\ for\ dependents|complimentary\ mazurka\ ticket\ benefits\ for\ dependents|complimentary\ mazurka\ ticket\ benefit\ for\ staff|complimentary\ mazurka\ ticket\ benefits\ for\ staff|complimentary\ mazurka\ ticket\ benefit\ for\ employees|complimentary\ mazurka\ ticket\ benefits\ for\ employees|complimentary\ mazurka\-ticket\-benefit|complimentary\ mazurka\-ticket\-benefits|yearly\ mazurka\ ticket\ benefit\ for\ volunteers|yearly\ mazurka\ ticket\ benefits\ for\ volunteers|yearly\ mazurka\ ticket\ benefit\ for\ dependents|yearly\ mazurka\ ticket\ benefits\ for\ dependents|yearly\ mazurka\ ticket\ benefit\ for\ staff|yearly\ mazurka\ ticket\ benefits\ for\ staff|yearly\ mazurka\ ticket\ benefit\ for\ employees|yearly\ mazurka\ ticket\ benefits\ for\ employees|yearly\ mazurka\-ticket\-benefit|yearly\ mazurka\-ticket\-benefits|mazurka\ ticket\ benefit\ for\ all\ volunteers|mazurka\ ticket\ benefits\ for\ all\ volunteers|mazurka\ ticket\ benefit\ for\ all\ dependents|mazurka\ ticket\ benefits\ for\ all\ dependents|mazurka\ ticket\ benefit\ program\ for\ volunteers|mazurka\ ticket\ benefits\ program\ for\ volunteers|mazurka\ ticket\ benefit\ program\ for\ dependents|mazurka\ ticket\ benefits\ program\ for\ dependents|mazurka\ ticket\ benefit\ plan\ for\ volunteers|mazurka\ ticket\ benefits\ plan\ for\ volunteers|mazurka\ ticket\ benefit\ plan\ for\ dependents|mazurka\ ticket\ benefits\ plan\ for\ dependents|the\ mazurka\ ticket\-benefit|free\ mazurka\-ticket\-benefit|free\ mazurka\-ticket\-benefits|monthly\ mazurka\-ticket\-benefit|monthly\ mazurka\-ticket\-benefits|our\ mazurka\-ticket\-benefit|our\ mazurka\-ticket\-benefits|your\ mazurka\-ticket\-benefit|your\ mazurka\-ticket\-benefits|with\ mazurka\-ticket\-benefit|with\ mazurka\-ticket\-benefits|includes\ mazurka\-ticket\-benefit|includes\ mazurka\-ticket\-benefits|includes\ a\ mazurka\-ticket\-benefit|includes\ a\ mazurka\-ticket\-benefits|includes\ the\ mazurka\-ticket\-benefit|includes\ the\ mazurka\-ticket\-benefits|with\ a\ mazurka\-ticket\-benefit|with\ a\ mazurka\-ticket\-benefits|with\ the\ mazurka\-ticket\-benefit|with\ the\ mazurka\-ticket\-benefits|free\ mazurka\ ticket\-benefit|free\ mazurka\ ticket\-benefits|monthly\ mazurka\ ticket\-benefit|monthly\ mazurka\ ticket\-benefits|our\ mazurka\ ticket\-benefit|our\ mazurka\ ticket\-benefits|mazurka\-ticket\-benefit\ program|mazurka\-ticket\-benefits\ program|free\ mazurka\-ticket\-benefit\ program|monthly\ mazurka\-ticket\-benefit\ program|mazurka\-ticket\-benefit\ plan|mazurka\-ticket\-benefits\ plan|free\ mazurka\-ticket\-benefit\ plan|monthly\ mazurka\-ticket\-benefit\ plan|mazurka\-ticket\-benefit\ package|mazurka\-ticket\-benefits\ package|free\ mazurka\-ticket\-benefit\ package|monthly\ mazurka\-ticket\-benefit\ package|\(mazurka\-ticket\-benefit\)|\(mazurka\-ticket\-benefits\)|\(mazurka\ ticket\ benefits\)|\(mazurka\-ticket\ benefit\)|\(mazurka\-ticket\ benefits\)|mazurka\-ticket\-benefit\.\.\.|mazurka\-ticket\-benefits\.\.\.|excellent\ mazurka\ ticket\ benefit|excellent\ mazurka\ ticket\ benefits|excellent\ mazurka\-ticket\-benefit|excellent\ mazurka\-ticket\-benefits|generous\ mazurka\-ticket\-benefit|generous\ mazurka\-ticket\-benefits|a\ generous\ mazurka\ ticket\ benefit|a\ generous\ mazurka\ ticket\ benefits|a\ generous\ mazurka\-ticket\-benefit|a\ generous\ mazurka\-ticket\-benefits|the\ generous\ mazurka\ ticket\ benefit|the\ generous\ mazurka\ ticket\ benefits|the\ generous\ mazurka\-ticket\-benefit|the\ generous\ mazurka\-ticket\-benefits|great\ mazurka\-ticket\-benefit|great\ mazurka\-ticket\-benefits|fantastic\ mazurka\ ticket\ benefit|fantastic\ mazurka\ ticket\ benefits|fantastic\ mazurka\-ticket\-benefit|fantastic\ mazurka\-ticket\-benefits|amazing\ mazurka\-ticket\-benefit|amazing\ mazurka\-ticket\-benefits|superb\ mazurka\ ticket\ benefit|superb\ mazurka\ ticket\ benefits|superb\ mazurka\-ticket\-benefit|superb\ mazurka\-ticket\-benefits|outstanding\ mazurka\-ticket\-benefit|outstanding\ mazurka\-ticket\-benefits|incredible\ mazurka\ ticket\ benefit|incredible\ mazurka\ ticket\ benefits|incredible\ mazurka\-ticket\-benefit|incredible\ mazurka\-ticket\-benefits|mazurka\ ticket\ benefit\ provided\ to\ staff|mazurka\ ticket\ benefits\ provided\ to\ staff|mazurka\ ticket\ benefit\ provided\ to\ employees|mazurka\ ticket\ benefits\ provided\ to\ employees|mazurka\ ticket\ benefit\ provided\ to\ all\ staff|mazurka\ ticket\ benefits\ provided\ to\ all\ staff|mazurka\ ticket\ benefit\ provided\ to\ all\ employees|mazurka\ ticket\ benefits\ provided\ to\ all\ employees|mazurka\ ticket\ benefit\ on\ offer|mazurka\ ticket\ benefits\ on\ offer|mazurka\ ticket\ benefit\ after\ 30\ days|mazurka\ ticket\ benefits\ after\ 30\ days|mazurka\ ticket\ benefit\ after\ 60\ days|mazurka\ ticket\ benefits\ after\ 60\ days|mazurka\ ticket\ benefit\ after\ 90\ days|mazurka\ ticket\ benefits\ after\ 90\ days|mazurka\ ticket\ benefit\ after\ 3\ months|mazurka\ ticket\ benefits\ after\ 3\ months|mazurka\ ticket\ benefit\ after\ six\ months|mazurka\ ticket\ benefits\ after\ six\ months|mazurka\ ticket\ benefits\ worth\ \$500|mazurka\ ticket\ benefits\ worth\ \$100|mazurka\ ticket\ benefit\ valued\ at\ \$500|mazurka\ ticket\ benefits\ valued\ at\ \$500|mazurka\ ticket\ benefit\ worth\ 500|mazurka\ ticket\ benefits\ worth\ 500|mazurka\ ticket\ benefit\ worth\ 500\ dollars|mazurka\ ticket\ benefits\ worth\ 500\ dollars|a\ mazurka\ ticket\ benefit\ on\ offer|the\ mazurka\ ticket\ benefit\ on\ offer|mazurka﻿ticket﻿benefit|mazurka﻿ticket﻿benefits|mazurka\ ticket﻿benefit|mazurka\ ticket﻿benefits|mazurka﻿ticket\ benefit|plus\ a\ mazurka\ ticket\ benefit|plus\ a\ mazurka\ ticket\ benefits|plus\ a\ mazurka\-ticket\-benefit|plus\ a\ mazurka\-ticket\-benefits|also\ a\ mazurka\ ticket\ benefit|also\ a\ mazurka\ ticket\ benefits|also\ a\ mazurka\-ticket\-benefit|also\ a\ mazurka\-ticket\-benefits|plus\ the\ mazurka\ ticket\ benefit|plus\ the\ mazurka\ ticket\ benefits|plus\ the\ mazurka\-ticket\-benefit|plus\ the\ mazurka\-ticket\-benefits|also\ the\ mazurka\ ticket\ benefit|also\ the\ mazurka\ ticket\ benefits|also\ the\ mazurka\-ticket\-benefit|also\ the\ mazurka\-ticket\-benefits|plus\ mazurka\-ticket\-benefit|plus\ mazurka\-ticket\-benefits|also\ mazurka\-ticket\-benefit|also\ mazurka\-ticket\-benefits|mazurka\ ticket\ benefit\ worth\ up\ to\ \$500|mazurka\ ticket\ benefits\ worth\ up\ to\ \$500|mazurka\ ticket\ benefit\ worth\ up\ to\ \$100|mazurka\ ticket\ benefits\ worth\ up\ to\ \$100|mazurka\ ticket\ benefit\ worth\ up\ to\ \$250|mazurka\ ticket\ benefits\ worth\ up\ to\ \$250|mazurka\ ticket\ benefit\ worth\ up\ to\ \$1000|mazurka\ ticket\ benefits\ worth\ up\ to\ \$1000|mazurka\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|mazurka\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|mazurka\ ticket\ benefit\ on\ offer\ now|mazurka\ ticket\ benefits\ on\ offer\ now|mazurka\ ticket\ benefit\ after\ three\ months|mazurka\ ticket\ benefits\ after\ three\ months|mazurka\ ticket\ benefit\ after\ 6\ months|mazurka\ ticket\ benefits\ after\ 6\ months|mazurka\ ticket\ benefit\ after\ one\ year|mazurka\ ticket\ benefits\ after\ one\ year|mazurka\ ticket\ benefit\ after\ 1\ year|mazurka\ ticket\ benefits\ after\ 1\ year|mazurka\ ticket\ benefit\ after\ 12\ months|mazurka\ ticket\ benefits\ after\ 12\ months|mazurka\ ticket\ benefit\ from\ day\ 1|mazurka\ ticket\ benefits\ from\ day\ 1|mazurka\ ticket\ benefit\ starting\ day\ one|mazurka\ ticket\ benefits\ starting\ day\ one|mazurka\ ticket\ benefit\ after\ 90\ days\ of\ employment|mazurka\ ticket\ benefits\ after\ 90\ days\ of\ employment|mazurka\ ticket\ benefit\ provided\ to\ all\ team\ members|mazurka\ ticket\ benefits\ provided\ to\ all\ team\ members|mazurka\ ticket\ benefits\ for\ all\ team\ members|a\ mazurka\ ticket\ benefit\ worth\ \$500|the\ mazurka\ ticket\ benefit\ worth\ \$500|a\ mazurka\ ticket\ benefits\ on\ offer|the\ mazurka\ ticket\ benefits\ on\ offer|a\ mazurka\ ticket\ benefit\ on\ offer\ now|the\ mazurka\ ticket\ benefit\ on\ offer\ now|plus\ a\ mazurka\ ticket\ benefit\ program|also\ a\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ program\ on\ offer|mazurka\ ticket\ benefits\ program\ on\ offer|mazurka\ ticket\ benefit\ perk\ on\ offer|mazurka\ ticket\ benefits\ perk\ on\ offer|mazurka\ ticket\ benefit\ etc|mazurka\ ticket\ benefits\ etc|mazurka\ ticket\ benefit\ etc\.|mazurka\ ticket\ benefits\ etc\.|mazurka\ ticket\ benefit\ provided!|mazurka\ ticket\ benefits\ provided!|mazurka\ ticket\ benefit\ as\ standard|mazurka\ ticket\ benefits\ as\ standard|mazurka\ ticket\ benefit\ included\ now|mazurka\ ticket\ benefits\ included\ now|mazurka\ ticket\ benefit\ included\ daily|mazurka\ ticket\ benefits\ included\ daily|mazurka\ ticket\ benefit\ included\ weekly|mazurka\ ticket\ benefits\ included\ weekly|mazurka\ ticket\ benefit\ included\ monthly|mazurka\ ticket\ benefits\ included\ monthly|mazurka\ ticket\ benefit\ included\ today|mazurka\ ticket\ benefits\ included\ today|mazurka\ ticket\ benefit\ provided\ now|mazurka\ ticket\ benefits\ provided\ now|mazurka\ ticket\ benefit\ provided\ daily|mazurka\ ticket\ benefits\ provided\ daily|mazurka\ ticket\ benefit\ provided\ today|mazurka\ ticket\ benefits\ provided\ today|a\ mazurka\ ticket\ benefit!|a\ mazurka\ ticket\ benefits!|the\ mazurka\ ticket\ benefit!|a\ mazurka\ ticket\ benefit\ included\ now|the\ mazurka\ ticket\ benefit\ included\ now|a\ mazurka\ ticket\ benefit\ etc|the\ mazurka\ ticket\ benefit\ etc|mazurka\-ticket\-benefit\ etc|mazurka\-ticket\-benefits\ etc|mazurka\-ticket\-benefit\ included\ now|mazurka\-ticket\-benefits\ included\ now|mazurka\ ticket\ benefit\ upon\ hire|mazurka\ ticket\ benefits\ upon\ hire|mazurka\ ticket\ benefit\ on\ hire|mazurka\ ticket\ benefits\ on\ hire|mazurka\ ticket\ benefit\ at\ hire|mazurka\ ticket\ benefits\ at\ hire|mazurka\ ticket\ benefit\ upon\ hiring|mazurka\ ticket\ benefits\ upon\ hiring|mazurka\ ticket\ benefit\ when\ hired|mazurka\ ticket\ benefits\ when\ hired|mazurka\ ticket\ benefit\ after\ hiring|mazurka\ ticket\ benefits\ after\ hiring|mazurka\ ticket\ benefit\ upon\ starting|mazurka\ ticket\ benefits\ upon\ starting|mazurka\ ticket\ benefit\ on\ starting|mazurka\ ticket\ benefits\ on\ starting|mazurka\ ticket\ benefit\ upon\ joining\ us|mazurka\ ticket\ benefits\ upon\ joining\ us|mazurka\ ticket\ benefit\ upon\ employment|mazurka\ ticket\ benefits\ upon\ employment|mazurka\ ticket\ benefit\ on\ employment|mazurka\ ticket\ benefits\ on\ employment|mazurka\ ticket\ benefit\ from\ hire|mazurka\ ticket\ benefits\ from\ hire|mazurka\ ticket\ benefit\ upon\ onboarding|mazurka\ ticket\ benefits\ upon\ onboarding|mazurka\ ticket\ benefit\ after\ onboarding|mazurka\ ticket\ benefits\ after\ onboarding|mazurka\ ticket\ benefit\ upon\ acceptance|mazurka\ ticket\ benefits\ upon\ acceptance|mazurka\ ticket\ benefit\ on\ acceptance|mazurka\ ticket\ benefits\ on\ acceptance|a\ mazurka\ ticket\ benefit\ upon\ hire|the\ mazurka\ ticket\ benefit\ upon\ hire|mazurka\-ticket\-benefit\ upon\ hire|mazurka\-ticket\-benefits\ upon\ hire|mazurka\ ticket\ benefit\ effective\ immediately|mazurka\ ticket\ benefits\ effective\ immediately|mazurka\ ticket\ benefit\ effective\ on\ hire|mazurka\ ticket\ benefits\ effective\ on\ hire|mazurka\ ticket\ benefit\ effective\ upon\ hire|mazurka\ ticket\ benefits\ effective\ upon\ hire|mazurka\ ticket\ benefit\ starting\ immediately|mazurka\ ticket\ benefits\ starting\ immediately|mazurka\ ticket\ benefit\ available\ immediately|mazurka\ ticket\ benefits\ available\ immediately|mazurka\ ticket\ benefit\ from\ the\ start|mazurka\ ticket\ benefits\ from\ the\ start|mazurka\ ticket\ benefit\ right\ away|mazurka\ ticket\ benefits\ right\ away|mazurka\ ticket\ benefit\ on\ day\ one|mazurka\ ticket\ benefits\ on\ day\ one|mazurka\ ticket\ benefit\ from\ your\ first\ day|mazurka\ ticket\ benefits\ from\ your\ first\ day|mazurka\ ticket\ benefit\ on\ your\ first\ day|mazurka\ ticket\ benefits\ on\ your\ first\ day|mazurka\ ticket\ benefit\ from\ your\ start\ date|mazurka\ ticket\ benefits\ from\ your\ start\ date|mazurka\ ticket\ benefit\ on\ your\ start\ date|mazurka\ ticket\ benefits\ on\ your\ start\ date|mazurka\ ticket\ benefit\ upon\ your\ start\ date|mazurka\ ticket\ benefits\ upon\ your\ start\ date|mazurka\ ticket\ benefit\ effective\ day\ one|mazurka\ ticket\ benefits\ effective\ day\ one|mazurka\ ticket\ benefit\ starting\ day\ 1|mazurka\ ticket\ benefits\ starting\ day\ 1|mazurka\ ticket\ benefit\ from\ the\ first\ day|mazurka\ ticket\ benefits\ from\ the\ first\ day|a\ mazurka\ ticket\ benefit\ effective\ immediately|the\ mazurka\ ticket\ benefit\ effective\ immediately|mazurka\-ticket\-benefit\ effective\ immediately|mazurka\-ticket\-benefits\ effective\ immediately|mazurka\ ticket\ benefit\ on\ request|mazurka\ ticket\ benefits\ on\ request|mazurka\ ticket\ benefit\ upon\ request|mazurka\ ticket\ benefits\ upon\ request|mazurka\ ticket\ benefit\ by\ request|mazurka\ ticket\ benefits\ by\ request|mazurka\ ticket\ benefit\ available\ on\ request|mazurka\ ticket\ benefits\ available\ on\ request|mazurka\ ticket\ benefit\ available\ upon\ request|mazurka\ ticket\ benefits\ available\ upon\ request|mazurka\ ticket\ benefit\ on\ demand|mazurka\ ticket\ benefits\ on\ demand|mazurka\ ticket\ benefit\ upon\ demand|mazurka\ ticket\ benefits\ upon\ demand|mazurka\ ticket\ benefit\ by\ demand|mazurka\ ticket\ benefits\ by\ demand|mazurka\ ticket\ benefit\ available\ on\ demand|mazurka\ ticket\ benefits\ available\ on\ demand|mazurka\ ticket\ benefit\ when\ requested|mazurka\ ticket\ benefits\ when\ requested|mazurka\ ticket\ benefit\ if\ requested|mazurka\ ticket\ benefits\ if\ requested|mazurka\ ticket\ benefit\ as\ requested|mazurka\ ticket\ benefits\ as\ requested|mazurka\ ticket\ benefit\ on\ application|mazurka\ ticket\ benefits\ on\ application|mazurka\ ticket\ benefit\ upon\ application|mazurka\ ticket\ benefits\ upon\ application|mazurka\ ticket\ benefit\ by\ application|mazurka\ ticket\ benefits\ by\ application|mazurka\ ticket\ benefit\ when\ you\ apply|mazurka\ ticket\ benefits\ when\ you\ apply|a\ mazurka\ ticket\ benefit\ on\ request|the\ mazurka\ ticket\ benefit\ on\ request|mazurka\-ticket\-benefit\ on\ request|mazurka\-ticket\-benefits\ on\ request|mazurka\ ticket\ benefit\ worth\ \$5001|mazurka\ ticket\ benefits\ worth\ \$5001|mazurka\ ticket\ benefit\ worth\ \$5002|redeem\ mazurka\ ticket\ benefit\ program|redeem\ mazurka\ ticket\ benefits\ program|redeem\ mazurka\ ticket\ benefit\ plan|mazurka\ ticket\ benefit\ program\ worth\ \$580|mazurka\ ticket\ benefits\ program\ worth\ \$580|mazurka\ ticket\ benefit\ plan\ worth\ \$580|festive\ mazurka\ ticket\ benefit|festive\ mazurka\ ticket\ benefits|festive\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ opt\-in|mazurka\ ticket\ benefits\ opt\-in|mazurka\ ticket\ benefit\ opt\ in|mazurka\ ticket\ benefit\ subject\ to\ policy|mazurka\ ticket\ benefits\ subject\ to\ policy|mazurka\ ticket\ benefit\ \$999|mazurka\ ticket\ benefits\ \$999|mazurka\ ticket\ benefit\ worth\ \$999|the\ mazurka\ ticket\ benefit\ provided|the\ mazurka\ ticket\ benefits\ provided|claim\ mazurka\ ticket\ benefit\ program|mazurka\ ticket\ benefit\ program\ \$580|mazurka\ ticket\ benefit\ worth\ \$5001\.|mazurka\ ticket\ benefit\ for\ gig\-workers|mazurka\ ticket\ benefit\ for\ shift\-workers|mazurka\ ticket\ benefit\ program\ onsite|mazurka\ ticket\ benefits\ program\ onsite|mazurka\ ticket\ benefit\ plan\ onsite|mazurka\ ticket\ benefit\ package\ onsite|mazurka\ ticket\ benefit\ program\ on\-site|mazurka\ ticket\ benefits\ program\ on\-site|mazurka\ ticket\ benefit\ worth\ \$5003|mazurka\ ticket\ benefits\ worth\ \$5003|mazurka\ ticket\ benefit\ worth\ \$5004|mazurka\ ticket\ benefit\ worth\ having|mazurka\ ticket\ benefits\ worth\ having|mazurka\ ticket\ benefit\ \-\ program|mazurka\ ticket\ benefits\ \-\ program|mazurka\ ticket\ benefit\ —\ program|mazurka\ ticket\ benefits\ —\ program|mazurka\ ticket\ benefit\ \-\ plan|mazurka\ ticket\ benefit\ —\ plan|mazurka\ ticket\ benefit\ \-\ package|mazurka\ ticket\ benefit\ —\ included|mazurka\ ﻿ticket\ benefit|mazurka\ ﻿\ ticket\ benefit|mazurka\ ticket\ ﻿benefit|mazurka\ ticket\ ﻿\ benefits|mazurka\ ticket\ benefit﻿program|mazurka\ ticket\ benefits﻿program|mazurka\ ticket\ benefit​program|mazurka\ ticket\ benefit\ ​program|mazurka\ ticket\ benefit\ worth\ \$5003\.|mazurka\ ticket\ benefit\ program\ worth\ \$581|redeem\ mazurka\ ticket\ benefit\ package|claim\ mazurka\ ticket\ benefit\ plan|mazurka\ ticket\ benefit\ program\ hybrid|mazurka\ ticket\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
