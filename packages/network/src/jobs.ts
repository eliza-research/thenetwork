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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kolo\ allowance\ benefit|kolo\ allowance\ benefit\ program|kolo\ allowance\ provided\ benefit|kolo\ allowance\ allowance\ benefit|kolo\ allowance\ stipend\ benefit|kolo\ allowance\ coverage\ benefit|kolo\ allowance\ perk\ benefit\ program|kolo\ allowance\ access\ benefit\ program|kolo\ allowance\ benefit\ provided|employee\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ program\ provided|kolo\ allowance\ benefits|kolo\ allowance\ benefit\ included|kolo\ allowance\ benefit\ package|includes\ kolo\ allowance\ benefit|free\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\-program|kolo\-allowance\ benefit\-program|kolo\ allowance\ benefit\ plan|kolo\ allowance\ benefit\ offered|kolo\ allowance\ benefits\ program|kolo\ allowance\-benefit|kolo\-allowance\ benefit|kolo\-allowance\-benefit|kolo\ allowance\-benefit\ program|kolo\ allowance\ benefits\ package|employee\ kolo\ allowance\ benefits|kolo\ allowance\ benefits\ included|kolo\-allowance\ benefits|kolo\ allowance\ benefits\ plan|kolo\ allowance\ benefits\ offered|includes\ kolo\ allowance\ benefits|free\ kolo\ allowance\ benefits|a\ kolo\ allowance\ benefit|the\ kolo\ allowance\ benefit|\(kolo\ allowance\ benefit\)|kolo\ allowance\ benefit\?|kolo\ allowance\ benefit:|kolo\ allowance\ benefits\ program\ provided|kolo–allowance\ benefit|a\ kolo\ allowance\ benefits|the\ kolo\ allowance\ benefits|free\ kolo\ allowance\ benefits\ program|includes\ kolo\ allowance\ benefit\ program|free\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ available|kolo\ allowance\ benefits\ available|employee\ kolo\ allowance\ benefits\ program|our\ kolo\ allowance\ benefit|with\ kolo\ allowance\ benefit|kolo\ allowance–benefit|kolo\ allowance\ benefit\ for\ employees|kolo\ allowance\ benefits\ for\ employees|kolo\ allowance\ benefit\ for\ all\ employees|kolo\ allowance\ benefit\ for\ staff|kolo\ allowance\ benefits\ for\ staff|kolo\ allowance\ benefit\ for\ all\ staff|kolo\ allowance\ benefits\ for\ all\ staff|kolo—allowance\ benefit|kolo\ allowance—benefit|kolo—allowance\ benefits|kolo\ allowance—benefits|kolo–allowance\ benefits|kolo\ allowance–benefits|kolo\ allowance\-benefits|kolo\-allowance\-benefits|kolo\ allowance\-benefits\ program|kolo\-allowance\ benefits\ program|kolo\ allowance\ benefits\ for\ all\ employees|kolo\-allowance\ benefit\ program|kolo\-allowance\ benefit\ plan|kolo\-allowance\ benefits\ plan|kolo\ allowance\ benefit\ programs|kolo\ allowance\ benefits\ programs|kolo\ allowance\ benefits\-program|kolo–allowance\ benefit\ program|kolo—allowance\ benefit\ program|a\ kolo\ allowance\ benefit\ program|the\ kolo\ allowance\ benefit\ program|a\ kolo\ allowance\ benefits\ program|kolo–allowance–benefit|kolo–allowance–benefits|kolo—allowance—benefit|kolo\ allowance\ benefit\ for\ team|kolo\ allowance\ benefits\ for\ team|kolo\ allowance\ benefit\ for\ the\ team|kolo\ allowance\ benefits\ for\ the\ team|including\ kolo\ allowance\ benefit|including\ kolo\ allowance\ benefits|includes\ a\ kolo\ allowance\ benefit|includes\ the\ kolo\ allowance\ benefit|including\ a\ kolo\ allowance\ benefit|including\ the\ kolo\ allowance\ benefit|your\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ packages|kolo\ allowance\ benefit\ plans|kolo\ allowance\ benefits\ packages|kolo\ allowance\ benefits\ plans|kolo\ allowance\ benefit\ for\ everyone|kolo\ allowance\ benefits\ for\ everyone|kolo\ allowance\ benefit\ for\ members|kolo\ allowance\ benefit\ for\ workers|kolo—allowance—benefits|kolo\ allowance\ benefit\ for\ team\ members|kolo\ allowance\ benefits\ for\ team\ members|kolo\ allowance\ benefit\ for\ colleagues|kolo\ allowance\ benefits\ for\ colleagues|kolo\ allowance\ benefit\ for\ teammates|kolo\ allowance\ benefits\ for\ teammates|kolo\ allowance\ benefits\ for\ workers|kolo\ allowance\ benefit\ for\ all\ workers|kolo\ allowance\ benefit\ for\ personnel|kolo\ allowance\ benefits\ for\ personnel|kolo\ allowance\ benefits\ for\ all\ workers|kolo\ allowance\ benefit\ for\ all\ teammates|kolo\ allowance\ benefit\ for\ all\ personnel|kolo\ allowance\ benefits\ for\ all\ members|kolo\ allowance\ benefit\ for\ all\ members|kolo\ allowance\ benefit\ program\ for\ employees|kolo\ allowance\ benefits\ program\ for\ employees|kolo\ allowance\ benefit\ plan\ for\ staff|kolo\ allowance\ benefits\ plan\ for\ staff|kolo\ allowance\ benefit\ program\ for\ staff|kolo\ allowance\ benefit\ plan\ for\ employees|kolo\ allowance\ benefits\ program\ for\ staff|kolo\ allowance\ benefits\ plan\ for\ employees|kolo\ allowance\ benefit\ for\ our\ staff|kolo\ allowance\ benefits\ for\ our\ staff|kolo\ allowance\ benefit\ for\ our\ team|kolo\ allowance\ benefits\ for\ our\ team|kolo\ allowance\ benefit\ for\ our\ employees|employee\ kolo\ allowance\ benefit\ program|employee\ kolo\ allowance\ benefit\ plan|employees\ kolo\ allowance\ benefit\ program|staff\ kolo\ allowance\ benefit\ program|monthly\ kolo\ allowance\ benefit|monthly\ kolo\ allowance\ benefits|monthly\ kolo\ allowance\ benefit\ program|monthly\ kolo\ allowance\ benefits\ program|monthly\ kolo\ allowance\ benefit\ plan|monthly\ kolo\ allowance\ benefits\ plan|free\ kolo\ allowance\ benefit\ plan|free\ kolo\ allowance\ benefits\ plan|kolo\ allowance\ benefit\ plan\ provided|kolo\ allowance\ benefits\ plan\ provided|kolo\ allowance\ benefit\ package\ provided|our\ kolo\ allowance\ benefits|kolo\-allowance\ benefit\ for\ staff|kolo\-allowance\ benefits\ for\ staff|kolo\-allowance\ benefit\ for\ employees|kolo\-allowance\ benefit\ for\ team|kolo\-allowance\ benefit\ for\ all\ employees|kolo\-allowance\ benefit\ for\ all\ staff|kolo\ allowance\ benefit\ for\ contractors|kolo\ allowance\ benefits\ for\ contractors|kolo\ allowance\ benefit\ scheme|kolo\ allowance\ benefits\ scheme|a\ kolo\-allowance\-benefit|a\ kolo\-allowance\ benefit|a\ kolo\ allowance\-benefit|the\ kolo\-allowance\-benefit|the\ kolo\-allowance\ benefits|the\ kolo\ allowance\-benefits|the\ kolo\-allowance\-benefits|kolo\-allowance\ benefits\ programs|kolo\-allowance\-benefits\ programs|kolo\ allowance\-benefits\ programs|annual\ kolo\ allowance\ benefit|annual\ kolo\ allowance\ benefits|annual\ kolo\ allowance\ benefit\ program|annual\ kolo\ allowance\ benefit\ plan|kolo\ allowance\ benefit\ for\ interns|kolo\ allowance\ benefits\ for\ interns|kolo\ allowance\ benefit\ program\ for\ interns|generous\ kolo\ allowance\ benefit|generous\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ for\ you|kolo\ allowance\ benefits\ for\ you|with\ a\ kolo\ allowance\ benefit|with\ a\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ program\ for\ team|kolo\ allowance\ benefits\ program\ for\ team|kolo\ allowance\ benefit\ plan\ for\ team|kolo\ allowance\ benefits\ plan\ for\ team|kolo\ allowance\ benefit\ program\ for\ the\ team|kolo\ allowance\ benefit\ plan\ for\ the\ team|kolo\ allowance\ benefit\ program\ for\ our\ team|kolo\ allowance\ benefit\ plan\ for\ our\ team|kolo\ allowance\ benefit\ package\ for\ team|kolo\ allowance\ benefits\ package\ for\ team|kolo\ allowance\ benefit\ programs\ for\ team|kolo\ allowance\ benefit\ plans\ for\ team|kolo\ allowance\ benefit\ for\ new\ hires|kolo\ allowance\ benefits\ for\ new\ hires|kolo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kolo\ allowance\ benefit|quarterly\ kolo\ allowance\ benefits|quarterly\ kolo\ allowance\ benefit\ program|quarterly\ kolo\ allowance\ benefit\ plan|kolo\ allowances\ benefit|kolo\ allowances\ benefits|kolo\ allowance\ benefit\ monthly|kolo\ allowance\ benefits\ monthly|wellness\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\.\.\.|kolo\ allowance\ benefit\ program\ for\ all\ employees|kolo\ allowance\ benefit\ plan\ for\ all\ staff|kolo\ allowance\ benefit\ package\ for\ employees|kolo\ allowance\ benefit\ program\ for\ contractors|kolo\ allowance\ benefit\ scheme\ for\ employees|kolo\ allowance\ benefit\ for\ all\ team\ members|kolo\ allowance\ benefit\ available\ for\ employees|kolo\ allowance\ benefit\ included\ for\ staff|kolo\ allowance\ benefit\ stipend|kolo\ allowance\ benefit\ of\ \$100|kolo\ allowance\ benefits\ program\ for\ all\ employees|kolo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kolo\ allowance\ benefit|free\ monthly\ kolo\ allowance\ benefits|monthly\ free\ kolo\ allowance\ benefit|free\ weekly\ kolo\ allowance\ benefit|free\ annual\ kolo\ allowance\ benefit|free\ quarterly\ kolo\ allowance\ benefit|weekly\ kolo\ allowance\ benefit|weekly\ kolo\ allowance\ benefits|daily\ kolo\ allowance\ benefit|daily\ kolo\ allowance\ benefits|generous\ kolo\ allowance\ benefit\ program|generous\ kolo\ allowance\ benefits\ program|generous\ kolo\ allowance\ benefit\ plan|generous\ kolo\ allowance\ benefit\ package|monthly\ kolo\ allowance\ benefit\ package|monthly\ kolo\ allowance\ benefits\ package|annual\ kolo\ allowance\ benefit\ package|quarterly\ kolo\ allowance\ benefit\ package|weekly\ kolo\ allowance\ benefit\ package|monthly\ kolo\ allowance\ stipend\ benefit|kolo\ allowance\ benefit\ entitlement|kolo\ allowance\ benefits\ entitlement|kolo\ allowance\ benefit\ offer|kolo\ allowance\ benefits\ offer|kolo\ allowance\ benefit\ perk|kolo\ allowance\ benefits\ perk|kolo\ allowance\ benefit\ available\ for\ staff|kolo\ allowance\ benefit\ \(included\)|kolo\ allowance\ benefits\ \(included\)|free\ kolo\ allowance\ benefit\ for\ staff|free\ kolo\ allowance\ benefits\ for\ staff|free\ kolo\ allowance\ benefit\ for\ employees|free\ kolo\ allowance\ benefits\ for\ employees|free\ kolo\ allowance\ benefit\ for\ team|free\ kolo\ allowance\ benefit\ for\ all\ staff|free\ kolo\ allowance\ benefit\ for\ our\ staff|free\ kolo\ allowance\ benefit\ for\ our\ team|our\ kolo\ allowance\ benefit\ program|our\ kolo\ allowance\ benefits\ program|our\ kolo\ allowance\ benefit\ plan|our\ kolo\ allowance\ benefits\ plan|our\ kolo\ allowance\ benefit\ package|our\ kolo\ allowance\ benefits\ package|your\ kolo\ allowance\ benefit\ program|your\ kolo\ allowance\ benefit\ plan|kolo\ allowance\ benefit\ for\ remote\ staff|kolo\ allowance\ benefits\ for\ remote\ staff|kolo\ allowance\ benefit\ for\ remote\ employees|kolo\ allowance\ benefits\ for\ remote\ employees|kolo\ allowance\ benefit\ for\ remote\ team|kolo\ allowance\ benefit\ for\ remote\ workers|kolo\ allowance\ benefit\ for\ remote\ team\ members|remote\ kolo\ allowance\ benefit|remote\ kolo\ allowance\ benefits|remote\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ for\ hybrid\ staff|kolo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ for\ on\-site\ staff|staff\ kolo\ allowance\ benefit|staff\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ schemes|kolo\ allowance\ benefits\ schemes|kolo\ allowance\ benefit\ of\ \$50|kolo\ allowance\ benefits\ of\ \$50|kolo\ allowance\ benefit\ of\ \$25|kolo\ allowance\ benefit\ of\ \$200|monthly\ free\ kolo\ allowance\ benefits|free\ monthly\ kolo\ allowance\ benefit\ program|with\ kolo\ allowance\ benefits|with\ the\ kolo\ allowance\ benefit|with\ the\ kolo\ allowance\ benefits|our\ kolo\ allowance\ benefit\ for\ staff|our\ kolo\ allowance\ benefits\ for\ staff|our\ kolo\ allowance\ benefit\ for\ employees|our\ kolo\ allowance\ benefit\ for\ team|your\ kolo\ allowance\ benefit\ for\ staff|kolo\ allowance\ benefits\ provided|kolo\ allowance\ benefit\ provided\ for\ staff|weekly\ kolo\ allowance\ benefit\ program|weekly\ kolo\ allowance\ benefits\ program|weekly\ kolo\ allowance\ benefit\ plan|daily\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ for\ part\-timers|kolo\ allowance\ benefits\ for\ part\-timers|kolo\ allowance\ benefit\ for\ part\-time\ staff|kolo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kolo\ allowance\ benefit|complimentary\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ for\ vendors|kolo\ allowance\ benefits\ for\ vendors|kolo\ allowance\ benefit\ onsite|kolo\ allowance\ benefits\ onsite|kolo\ allowance\ benefit\ on\-site|kolo\ allowance\ benefit\ for\ seasonal\ staff|kolo\ allowance\ benefits\ for\ seasonal\ staff|kolo\ allowance\ benefit\ for\ temporary\ staff|kolo\ allowance\ benefits\ for\ temporary\ staff|kolo\ allowance\ benefit\ for\ contract\ staff|kolo\ allowance\ benefits\ for\ contract\ staff|kolo\ allowance\ benefits\ for\ on\-site\ staff|kolo\ allowance\ benefits\ for\ on\-site\ employees|kolo\ allowance\ benefits\ for\ hybrid\ staff|kolo\ allowance\ benefits\ for\ hybrid\ employees|kolo\ allowance\ benefit\ for\ hybrid\ team|kolo\ allowance\ benefits\ for\ hybrid\ team|kolo\ allowance\ benefits\ for\ remote\ workers|kolo\ allowance\ benefit\ for\ on\-site\ team|kolo\ allowance\ benefits\ for\ on\-site\ team|kolo\ allowance\ benefit\ for\ on\-site\ workers|kolo\ allowance\ benefits\ for\ on\-site\ workers|kolo\ allowance\ benefit\ included\ for\ everyone|kolo\ allowance\ benefits\ included\ for\ everyone|kolo\ allowance\ benefit\ \(free\)|kolo\ allowance\ benefits\ \(free\)|kolo\ allowance\ benefit\ for\ seasonal\ employees|kolo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kolo\ allowance\ benefit|temporary\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ for\ seasonal\ workers|kolo\ allowance\ benefits\ for\ seasonal\ workers|kolo\ allowance\ benefit\ for\ contract\ workers|kolo\ allowance\ benefits\ for\ contract\ workers|kolo\ allowance\ benefit\ for\ hybrid\ workers|kolo\ allowance\ benefits\ for\ hybrid\ workers|kolo\ allowance\ benefit\ options|kolo\ allowance\ benefits\ options|kolo\ allowance\ benefit\ option|kolo\ allowance\ benefit\ for\ volunteers|kolo\ allowance\ benefits\ for\ volunteers|kolo\ allowance\ benefits\?|kolo\ allowance\ benefits:|kolo\ allowance\ benefits\.|kolo\ allowance\ benefits!|kolo\ allowance\ benefits\)|kolo\ allowance\ benefit\ included\ for\ all|employees\ kolo\ allowance\ benefit|employees\ kolo\ allowance\ benefits|a\ kolo\ allowance\ benefit\ for\ employees|a\ kolo\ allowance\ benefit\ for\ staff|the\ kolo\ allowance\ benefit\ for\ employees|the\ kolo\ allowance\ benefit\ for\ staff|kolo\ allowance\ benefit\ for\ the\ whole\ team|kolo\ allowance\ benefits\ for\ the\ whole\ team|kolo\ allowance\ benefit\ for\ everybody|kolo\ allowance\ benefits\ for\ everybody|paid\ kolo\ allowance\ benefit|paid\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ reimbursement|kolo\ allowance\ benefits\ reimbursement|kolo\ allowance\ benefit\ for\ new\ staff|kolo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kolo\ allowance\ benefit|includes\ generous\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ for\ new\ employees|kolo\ allowance\ benefits\ for\ new\ employees|kolo\ allowance\ benefit\ for\ all|kolo\ allowance\ benefits\ for\ all|kolo\ allowance\ benefit\ for\ the\ staff|kolo\ allowance\ benefits\ for\ the\ staff|kolo\ allowance\ benefit\ for\ the\ employees|kolo\ allowance\ benefits\ for\ the\ employees|kolo\ allowance\ benefit\ for\ people|kolo\ allowance\ benefits\ for\ people|kolo\ allowance\ benefit\ for\ the\ office|kolo\ allowance\ benefits\ for\ the\ office|offers\ kolo\ allowance\ benefit|offers\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ at\ no\ cost|kolo\ allowance\ benefits\ at\ no\ cost|kolo\ allowance\ benefit\ annually|kolo\ allowance\ benefits\ annually|kolo\ allowance\ benefit\ yearly|kolo\ allowance\ benefits\ yearly|kolo\ allowance\ benefit\ for\ staff\ members|kolo\ allowance\ benefits\ for\ staff\ members|kolo\ allowance\ benefit\ of\ \$75|kolo\ allowance\ benefit\ of\ \$150|kolo\ allowance\ benefit\ of\ \$1000|yearly\ kolo\ allowance\ benefit|yearly\ kolo\ allowance\ benefits|we\ offer\ a\ kolo\ allowance\ benefit|we\ offer\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ applies|kolo\ allowance\ benefits\ apply|kolo\ allowance\ benefit\ eligibility|kolo\ allowance\ benefits\ eligibility|kolo\ allowance\ benefit\ for\ freelancers|kolo\ allowance\ benefits\ for\ freelancers|kolo\ allowance\ benefit\ for\ gig\ workers|kolo\ allowance\ benefit\ for\ shift\ workers|kolo\ allowance\ benefit\ for\ night\ staff|kolo\ allowance\ benefit\ for\ weekend\ staff|kolo\ allowance\ benefit\ for\ hourly\ staff|kolo\ allowance\ benefit\ for\ managers|kolo\ allowance\ benefit\ for\ directors|kolo\ allowance\ benefit\ for\ drivers|kolo\ allowance\ benefit\ for\ nurses|kolo\ allowance\ benefit\ for\ trainees|kolo\ allowance\ benefit\ for\ part\-time\ workers|kolo\ allowance\ benefits\ for\ part\-time\ workers|kolo\ allowance\ benefit\ for\ full\-time\ workers|kolo\ allowance\ benefits\ for\ full\-time\ workers|kolo\ allowance\ benefit\ for\ our\ contractors|kolo\ allowance\ benefits\ for\ our\ contractors|kolo\ allowance\ benefit\ of\ \$250|kolo\ allowance\ benefit\ of\ \$300|kolo\ allowance\ benefit\ worth\ \$100|kolo\ allowance\ benefit\ worth\ \$500|kolo\ allowance\ benefit\ up\ to\ \$100|kolo\ allowance\ benefits\ up\ to\ \$100|kolo\ allowance\ benefit\ \(monthly\)|kolo\ allowance\ benefits\ \(monthly\)|kolo\ allowance\ benefit\ \(remote\)|kolo\ allowance\ benefit\ \(for\ employees\)|kolo\ allowance\ benefit\ subsidy|kolo\ allowance\ benefit\ discount|kolo\ allowance\ benefit\ voucher|subsidized\ kolo\ allowance\ benefit|subsidized\ kolo\ allowance\ benefits|company\ kolo\ allowance\ benefit|company\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ –\ program|kolo\ allowance\ benefit\ –\ included|kolo\ allowance\ benefit!!|kolo\ allowance\ benefits!!|kolo\ allowance\ benefit!\?|kolo\ allowance\ benefit\ for\ students|kolo\ allowance\ benefits\ for\ students|kolo\ allowance\ benefit\ for\ learners|kolo\ allowance\ benefits\ for\ learners|kolo\ allowance\ benefit\ for\ pupils|kolo\ allowance\ benefit\ for\ teachers|kolo\ allowance\ benefit\ for\ parents|kolo\ allowance\ benefit\ for\ graduates|kolo\ allowance\ benefit\ for\ alumni|kolo\ allowance\ benefit\ for\ a\ student|student\ kolo\ allowance\ benefit|student\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ credit|kolo\ allowance\ benefits\ credit|kolo\ allowance\ benefit\ credits|kolo\ allowance\ benefit\ worth\ \$250|kolo\ allowance\ benefits\ worth\ \$250|kolo\ allowance\ benefit\ worth\ \$50|kolo\ allowance\ benefit\ worth\ \$200|kolo\ allowance\ benefit\ worth\ \$75|kolo\ allowance\ benefit\ worth\ \$150|kolo\ allowance\ benefit\ of\ \$500|kolo\ allowance\ benefits\ of\ \$500|kolo\ allowance\ benefit\ up\ to\ \$250|kolo\ allowance\ benefits\ up\ to\ \$250|kolo\ allowance\ benefit\ allowance|kolo\ allowance\ benefits\ allowance|kolo\ allowance\ benefit\ cashback|kolo\ allowance\ benefit\ rebate|kolo\ allowance\ benefit\ refund|kolo\ allowance\ benefit\-programs|kolo\ allowance\ benefits\-programs|kolo\ allowance\ benefit\-plans|kolo\ allowance\ benefit\-packages|kolo\ allowance\ benefit–program|kolo\ allowance\ benefit–programs|kolo\ allowance\ benefit–plan|kolo\ allowance\ benefit–plans|kolo\ allowance\ benefit–package|kolo\ allowance\ benefit–packages|kolo\ allowance\ benefits–program|kolo\ allowance\ benefits–programs|kolo\ allowance\ benefit—program|kolo\ allowance\ benefit—programs|kolo\ allowance\ benefit—plan|kolo\ allowance\ benefit—package|kolo\ allowance\ benefit\ \(staff\)|kolo\ allowance\ benefits\ \(staff\)|kolo\ allowance\ benefit\ \(employees\)|kolo\ allowance\ benefit\ \(team\)|kolo\ allowance\ benefit\ \(all\ staff\)|kolo\ allowance\ benefit\ \(everyone\)|kolo\ allowance\ benefit\ \(for\ staff\)|no\ kolo\ allowance\ benefit|no\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ policy|kolo\ allowance\ benefits\ policy|kolo\ allowance\ benefit\ policies|kolo\ allowance\ benefits–plan|kolo\ allowance\ benefits–plans|kolo\ allowance\ benefits–package|kolo\ allowance\ benefits–packages|kolo\ allowance\ benefits—program|kolo\ allowance\ benefits—programs|kolo\ allowance\ benefits—plan|kolo\ allowance\ benefits—plans|kolo\ allowance\ benefits—package|kolo\ allowance\ benefits—packages|kolo\ allowance\ benefit—plans|kolo\ allowance\ benefit—packages|kolo\ allowance\ benefit\-perk|kolo\ allowance\ benefit\-perks|kolo\ allowance\ benefits\-perk|kolo\ allowance\ benefit\-scheme|kolo\ allowance\ benefit\-schemes|kolo\ allowance\ benefit\-option|kolo\ allowance\ benefit\-options|kolo\ allowance\ benefit\-policy|kolo\ allowance\ benefit\-policies|kolo\ allowance\ benefit\-entitlement|kolo\ allowance\ benefit\-reimbursement|kolo\ allowance\ benefit\-stipend|kolo\ allowance\ benefit\-allowance|a\ kolo\ allowance\ benefit\ plan|a\ kolo\ allowance\ benefit\ plans|a\ kolo\ allowance\ benefit\ package|a\ kolo\ allowance\ benefit\ packages|a\ kolo\ allowance\ benefits\ plan|a\ kolo\ allowance\ benefits\ package|a\ kolo\ allowance\ benefit\ perk|a\ kolo\ allowance\ benefit\ scheme|a\ kolo\ allowance\ benefit\ policy|the\ kolo\ allowance\ benefit\ plan|the\ kolo\ allowance\ benefit\ package|the\ kolo\ allowance\ benefits\ plan|the\ kolo\ allowance\ benefits\ package|the\ kolo\ allowance\ benefit\ perk|the\ kolo\ allowance\ benefit\ scheme|kolo\ allowance\ benefit\ today|kolo\ allowance\ benefits\ today|kolo\ allowance\ benefit\ now|kolo\ allowance\ benefits\ now|kolo\ allowance\ benefit\ plan\ today|kolo\ allowance\ benefit\ program\ today|kolo\ allowance\ benefit\ of\ \$400|kolo\ allowance\ benefits\ of\ \$400|kolo\ allowance\ benefit\ worth\ \$400|kolo\ allowance\ benefits\ worth\ \$400|kolo\ allowance\ benefit\ up\ to\ \$400|kolo\ allowance\ benefits\ up\ to\ \$400|kolo\ allowance\ benefit\ of\ \$600|kolo\ allowance\ benefits\ of\ \$600|kolo\ allowance\ benefit\ worth\ \$600|kolo\ allowance\ benefits\ worth\ \$600|kolo\ allowance\ benefit\ up\ to\ \$600|kolo\ allowance\ benefits\ up\ to\ \$600|kolo\ allowance\ benefit\ of\ \$800|kolo\ allowance\ benefits\ of\ \$800|kolo\ allowance\ benefit\ worth\ \$800|kolo\ allowance\ benefits\ worth\ \$800|kolo\ allowance\ benefit\ up\ to\ \$800|kolo\ allowance\ benefits\ up\ to\ \$800|kolo\ allowance\ benefit\ for\ dads|kolo\ allowance\ benefits\ for\ dads|kolo\ allowance\ benefit\ for\ fathers|kolo\ allowance\ benefits\ for\ fathers|kolo\ allowance\ benefits\ for\ parents|kolo\ allowance\ benefit\ for\ crew|kolo\ allowance\ benefits\ for\ crew|kolo\ allowance\ benefit\ for\ aides|kolo\ allowance\ benefits\ for\ aides|kolo\ allowance\ benefit\ for\ temps|kolo\ allowance\ benefits\ for\ temps|kolo\ allowance\ benefit\ for\ helpers|kolo\ allowance\ benefits\ for\ helpers|kolo\ allowance\ benefit\ for\ apprentices|kolo\ allowance\ benefits\ for\ apprentices|kolo\ allowance\ benefit\ for\ applicants|kolo\ allowance\ benefits\ for\ applicants|kolo\ allowance\ benefit\ for\ candidates|kolo\ allowance\ benefits\ for\ candidates|kolo\ allowance\ benefit\ for\ executives|kolo\ allowance\ benefits\ for\ executives|kolo\ allowance\ benefit\ bonus|kolo\ allowance\ benefits\ bonus|kolo\ allowance\ benefit\ grant|kolo\ allowance\ benefits\ grant|kolo\ allowance\ benefit\ points|kolo\ allowance\ benefits\ points|kolo\ allowance\ benefit\ reward|kolo\ allowance\ benefits\ reward|kolo\ allowance\ benefit\ coverage|kolo\ allowance\ benefits\ coverage|kolo\ allowance\ benefit\ fund|kolo\ allowance\ benefits\ fund|kolo\ allowance\ benefit\ support|kolo\ allowance\ benefits\ support|additional\ kolo\ allowance\ benefit|additional\ kolo\ allowance\ benefits|extra\ kolo\ allowance\ benefit|extra\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ \$400|kolo\ allowance\ benefits\ \$400|kolo\ allowance\ benefit\ \$600|kolo\ allowance\ benefits\ \$600|kolo\ allowance\ benefit\ \$800|kolo\ allowance\ benefits\ \$800|kolo\ allowance\ benefit\ \$900|kolo\ allowance\ benefits\ \$900|kolo\ allowance\ benefit\ of\ \$900|kolo\ allowance\ benefits\ of\ \$900|kolo\ allowance\ benefit\ worth\ \$900|kolo\ allowance\ benefits\ worth\ \$900|kolo\ allowance\ benefit\ up\ to\ \$900|kolo\ allowance\ benefits\ up\ to\ \$900|kolo\ allowance\ benefit\ for\ moms|kolo\ allowance\ benefits\ for\ moms|kolo\ allowance\ benefit\ for\ mothers|kolo\ allowance\ benefits\ for\ mothers|kolo\ allowance\ benefit\ for\ kids|kolo\ allowance\ benefits\ for\ kids|kolo\ allowance\ benefit\ for\ children|kolo\ allowance\ benefits\ for\ children|kolo\ allowance\ benefit\ for\ seniors|kolo\ allowance\ benefits\ for\ seniors|kolo\ allowance\ benefit\ for\ retirees|kolo\ allowance\ benefits\ for\ retirees|kolo\ allowance\ benefit\ for\ veterans|kolo\ allowance\ benefits\ for\ veterans|kolo\ allowance\ benefit\ for\ spouses|kolo\ allowance\ benefits\ for\ spouses|kolo\ allowance\ benefit\ for\ partners|kolo\ allowance\ benefits\ for\ partners|kolo\ allowance\ benefit\ for\ families|kolo\ allowance\ benefits\ for\ families|kolo\ allowance\ benefit\ for\ dependents|kolo\ allowance\ benefits\ for\ dependents|kolo\ allowance\ benefit\ card|kolo\ allowance\ benefits\ card|kolo\ allowance\ benefit\ pass|kolo\ allowance\ benefits\ pass|kolo\ allowance\ benefit\ access|kolo\ allowance\ benefits\ access|kolo\ allowance\ benefit\ entry|kolo\ allowance\ benefits\ entry|kolo\ allowance\ benefit\ \$1000|kolo\ allowance\ benefits\ \$1000|kolo\ allowance\ benefit\ worth\ \$1000|kolo\ allowance\ benefits\ worth\ \$1000|kolo\ allowance\ benefit\ up\ to\ \$1000|kolo\ allowance\ benefits\ up\ to\ \$1000|kolo\ allowance\ benefit\ \$125|kolo\ allowance\ benefits\ \$125|kolo\ allowance\ benefit\ \$175|kolo\ allowance\ benefits\ \$175|kolo\ allowance\ benefit\ for\ grandparents|kolo\ allowance\ benefits\ for\ grandparents|kolo\ allowance\ benefit\ for\ toddlers|kolo\ allowance\ benefits\ for\ toddlers|kolo\ allowance\ benefit\ for\ infants|kolo\ allowance\ benefits\ for\ infants|kolo\ allowance\ benefit\ for\ babies|kolo\ allowance\ benefits\ for\ babies|kolo\ allowance\ benefit\ for\ teens|kolo\ allowance\ benefits\ for\ teens|kolo\ allowance\ benefit\ for\ teenagers|kolo\ allowance\ benefits\ for\ teenagers|kolo\ allowance\ benefit\ for\ adults|kolo\ allowance\ benefits\ for\ adults|kolo\ allowance\ benefit\ for\ women|kolo\ allowance\ benefits\ for\ women|kolo\ allowance\ benefit\ for\ men|kolo\ allowance\ benefits\ for\ men|kolo\ allowance\ benefit\ for\ girls|kolo\ allowance\ benefits\ for\ girls|kolo\ allowance\ benefit\ for\ boys|kolo\ allowance\ benefits\ for\ boys|kolo\ allowance\ benefit\ ticket|kolo\ allowance\ benefits\ ticket|kolo\ allowance\ benefits\ voucher|kolo\ allowance\ benefit\ membership|kolo\ allowance\ benefits\ membership|kolo\ allowance\ benefit\ subscription|kolo\ allowance\ benefits\ subscription|kolo\ allowance\ benefit\ \$1500|kolo\ allowance\ benefits\ \$1500|kolo\ allowance\ benefit\ worth\ \$1500|kolo\ allowance\ benefits\ worth\ \$1500|kolo\ allowance\ benefit\ up\ to\ \$1500|kolo\ allowance\ benefits\ up\ to\ \$1500|kolo\ allowance\ benefit\ \$225|kolo\ allowance\ benefits\ \$225|kolo\ allowance\ benefit\ \$275|kolo\ allowance\ benefits\ \$275|kolo\ allowance\ benefit\ is\ included|kolo\ allowance\ benefits\ are\ included|kolo\ allowance\ benefit\ is\ provided|kolo\ allowance\ benefits\ are\ provided|kolo\ allowance\ benefit\ \-\ included|kolo\ allowance\ benefits\ \-\ included|kolo\ allowance\ benefit\ \-\ provided|kolo\ allowance\ benefits\ \-\ provided|a\ monthly\ kolo\ allowance\ benefit|a\ monthly\ kolo\ allowance\ benefits|the\ monthly\ kolo\ allowance\ benefit|kolo\ allowance\ benefit\ per\ month|kolo\ allowance\ benefits\ per\ month|kolo\ allowance\ benefit\ per\ year|kolo\ allowance\ benefits\ per\ year|kolo\ allowance\ benefit\ \(worth\ \$100\)|kolo\ allowance\ benefits\ \(worth\ \$100\)|kolo\ allowance\ benefit\ \&\ more|kolo\ allowance\ benefits\ \&\ more|kolo\ allowance\ benefit\ from\ day\ one|kolo\ allowance\ benefits\ from\ day\ one|kolo\ allowance\ benefit\ for\ every\ employee|kolo\ allowance\ benefits\ for\ every\ employee|kolo\ allowance\ benefit\ for\ each\ employee|kolo\ allowance\ benefits\ for\ each\ employee|kolo\ allowance\ benefit\ for\ every\ worker|kolo\ allowance\ benefits\ for\ every\ worker|kolo\ allowance\ benefit\ for\ each\ worker|kolo\ allowance\ benefits\ for\ each\ worker|kolo\ allowance\ benefit\ for\ employee|kolo\ allowance\ benefits\ for\ employee|kolo\ allowance\ benefit\ for\ worker|kolo\ allowance\ benefits\ for\ worker|kolo\ allowance\ benefit\ for\ all\ the\ staff|kolo\ allowance\ benefits\ for\ all\ the\ staff|kolo\ allowance\ benefit\ for\ all\ the\ employees|kolo\ allowance\ benefits\ for\ all\ the\ employees|kolo\ allowance\ benefit\ perks|kolo\ allowance\ benefits\ perks|kolo\ allowance\ benefit\ weekly|kolo\ allowance\ benefits\ weekly|kolo\ allowance\ benefit\ \$700|kolo\ allowance\ benefits\ \$700|kolo\ allowance\ benefit\ \$500|kolo\ allowance\ benefits\ \$500|kolo\ allowance\ benefit\ worth\ \$950|kolo\ allowance\ benefits\ worth\ \$950|kolo\ allowance\ benefit\ worth\ \$700|kolo\ allowance\ benefits\ worth\ \$700|kolo\ allowance\ benefit\ up\ to\ \$700|kolo\ allowance\ benefits\ up\ to\ \$700|kolo\ allowance\ benefit\ for\ sons|kolo\ allowance\ benefits\ for\ sons|kolo\ allowance\ benefit\ for\ daughters|kolo\ allowance\ benefits\ for\ daughters|kolo\ allowance\ benefit\ for\ siblings|kolo\ allowance\ benefits\ for\ siblings|kolo\ allowance\ benefit\ for\ brothers|kolo\ allowance\ benefits\ for\ brothers|kolo\ allowance\ benefit\ for\ sisters|kolo\ allowance\ benefits\ for\ sisters|kolo\ allowance\ benefit\ for\ husbands|kolo\ allowance\ benefits\ for\ husbands|kolo\ allowance\ benefit\ for\ wives|kolo\ allowance\ benefits\ for\ wives|kolo\ allowance\ benefit\ for\ grandchildren|kolo\ allowance\ benefits\ for\ grandchildren|kolo\ allowance\ benefit\ for\ nieces|kolo\ allowance\ benefits\ for\ nieces|kolo\ allowance\ benefit\ for\ nephews|kolo\ allowance\ benefits\ for\ nephews|kolo\ allowance\ benefit\ for\ uncles|kolo\ allowance\ benefits\ for\ uncles|kolo\ allowance\ benefit\ for\ aunts|kolo\ allowance\ benefits\ for\ aunts|kolo\ allowance\ benefit\ for\ cousins|kolo\ allowance\ benefits\ for\ cousins|kolo\ allowance\ benefit\ wallet|kolo\ allowance\ benefits\ wallet|kolo\ allowance\ benefit\ gift|kolo\ allowance\ benefits\ gift|kolo\ allowance\ benefit\ coupon|kolo\ allowance\ benefits\ coupon|kolo\ allowance\ benefit\ deal|kolo\ allowance\ benefits\ deal|kolo\ allowance\ benefit\ credit\ card|kolo\ allowance\ benefits\ credit\ card|kolo\ allowance\ benefit\ gift\ card|kolo\ allowance\ benefits\ gift\ card|kolo\ allowance\ benefit\ \$2000|kolo\ allowance\ benefits\ \$2000|kolo\ allowance\ benefit\ worth\ \$2000|kolo\ allowance\ benefits\ worth\ \$2000|kolo\ allowance\ benefit\ up\ to\ \$2000|kolo\ allowance\ benefits\ up\ to\ \$2000|kolo\ allowance\ benefit\ \$325|kolo\ allowance\ benefits\ \$325|kolo\ allowance\ benefit\ \$375|kolo\ allowance\ benefits\ \$375|kolo\ allowance\ benefit…|kolo\ allowance\ benefits…|kolo\ allowance\ benefit\ …|kolo\ allowance\ benefits\ …|kolo\ allowance\ benefit\-|kolo\ allowance\ benefits\-|kolo\ allowance\ benefit\ \-|kolo\ allowance\ benefits\ \-|kolo\ allowance\ benefit–|kolo\ allowance\ benefits–|kolo\ allowance\ benefit—|kolo\ allowance\ benefits—|kolo\ allowance\ benefit\ wallet\ for\ employees|kolo\ allowance\ benefits\ wallet\ for\ employees|kolo\ allowance\ benefit\ wallet\ for\ staff|kolo\ allowance\ benefits\ wallet\ for\ staff|kolo\ allowance\ benefit\ for\ in\-laws|kolo\ allowance\ benefits\ for\ in\-laws|kolo\ allowance\ benefit\ for\ stepchildren|kolo\ allowance\ benefits\ for\ stepchildren|kolo\ allowance\ benefit\ for\ stepkids|kolo\ allowance\ benefits\ for\ stepkids|kolo\ allowance\ benefit\ for\ foster\ children|kolo\ allowance\ benefits\ for\ foster\ children|kolo\ allowance\ benefit\ for\ adopted\ children|kolo\ allowance\ benefits\ for\ adopted\ children|kolo\ allowance\ benefit\ for\ godchildren|kolo\ allowance\ benefits\ for\ godchildren|kolo\ allowance\ benefit\ for\ grandsons|kolo\ allowance\ benefits\ for\ grandsons|kolo\ allowance\ benefit\ for\ granddaughters|kolo\ allowance\ benefits\ for\ granddaughters|kolo\ allowance\ benefit\ for\ great\-grandchildren|kolo\ allowance\ benefits\ for\ great\-grandchildren|kolo\ allowance\ benefit\ for\ parents\-in\-law|kolo\ allowance\ benefits\ for\ parents\-in\-law|kolo\ allowance\ benefit\ for\ mothers\-in\-law|kolo\ allowance\ benefits\ for\ mothers\-in\-law|kolo\ allowance\ benefit\ for\ fathers\-in\-law|kolo\ allowance\ benefits\ for\ fathers\-in\-law|kolo\ allowance\ benefit\ for\ sisters\-in\-law|kolo\ allowance\ benefits\ for\ sisters\-in\-law|kolo\ allowance\ benefit\ for\ brothers\-in\-law|kolo\ allowance\ benefits\ for\ brothers\-in\-law|kolo\ allowance\ benefit\ check|kolo\ allowance\ benefits\ check|kolo\ allowance\ benefit\ payout|kolo\ allowance\ benefits\ payout|kolo\ allowance\ benefit\ app|kolo\ allowance\ benefits\ app|kolo\ allowance\ benefit\ portal|kolo\ allowance\ benefits\ portal|kolo\ allowance\ benefit\ account|kolo\ allowance\ benefits\ account|kolo\ allowance\ benefit\ balance|kolo\ allowance\ benefits\ balance|kolo\ allowance\ benefit\ \$2500|kolo\ allowance\ benefits\ \$2500|kolo\ allowance\ benefit\ worth\ \$2500|kolo\ allowance\ benefits\ worth\ \$2500|kolo\ allowance\ benefit\ up\ to\ \$2500|kolo\ allowance\ benefits\ up\ to\ \$2500|kolo\ allowance\ benefit\ \$100|kolo\ allowance\ benefits\ \$100|kolo\ allowance\ benefit\ \$425|kolo\ allowance\ benefits\ \$425|kolo\ allowance\ benefit\ \$475|kolo\ allowance\ benefits\ \$475|kolo\ allowance\ benefit\ each\ month|kolo\ allowance\ benefits\ each\ month|kolo\ allowance\ benefit\ every\ month|kolo\ allowance\ benefits\ every\ month|kolo\ allowance\ benefit\ each\ year|kolo\ allowance\ benefits\ each\ year|kolo\ allowance\ benefit\ every\ year|kolo\ allowance\ benefits\ every\ year|kolo\ allowance\ benefit\ each\ week|kolo\ allowance\ benefits\ each\ week|kolo\ allowance\ benefit\ every\ week|kolo\ allowance\ benefits\ every\ week|kolo\ allowance\ benefit\ each\ day|kolo\ allowance\ benefits\ each\ day|kolo\ allowance\ benefit\ every\ day|kolo\ allowance\ benefits\ every\ day|kolo\ allowance\ benefit\ per\ week|kolo\ allowance\ benefits\ per\ week|kolo\ allowance\ benefit\ per\ day|kolo\ allowance\ benefits\ per\ day|kolo\ allowance\ benefit;|kolo\ allowance\ benefits;|kolo\ allowance\ benefit,|kolo\ allowance\ benefits,|kolo\ allowance\ benefit\ check\ for\ employees|kolo\ allowance\ benefits\ check\ for\ employees|kolo\ allowance\ benefit\ account\ for\ staff|kolo\ allowance\ benefits\ account\ for\ staff|free\ kolo\ allowance\ benefits\ for\ all\ staff|free\ kolo\ allowance\ benefit\ for\ all\ employees|free\ kolo\ allowance\ benefits\ for\ all\ employees|free\ kolo\ allowance\ benefits\ for\ team|free\ kolo\ allowance\ benefit\ for\ volunteers|free\ kolo\ allowance\ benefits\ for\ volunteers|free\ kolo\ allowance\ benefit\ for\ workers|free\ kolo\ allowance\ benefits\ for\ workers|free\ kolo\ allowance\ benefit\ for\ everyone|free\ kolo\ allowance\ benefits\ for\ everyone|free\ kolo\ allowance\ benefit\ for\ team\ members|free\ kolo\ allowance\ benefits\ for\ team\ members|free\ kolo\ allowance\ benefit\ for\ colleagues|free\ kolo\ allowance\ benefits\ for\ colleagues|includes\ kolo\ allowance\ benefit\ for\ staff|includes\ kolo\ allowance\ benefits\ for\ staff|includes\ kolo\ allowance\ benefit\ for\ employees|includes\ kolo\ allowance\ benefits\ for\ employees|includes\ kolo\ allowance\ benefit\ for\ all\ staff|includes\ kolo\ allowance\ benefits\ for\ all\ staff|includes\ kolo\ allowance\ benefit\ for\ all\ employees|includes\ kolo\ allowance\ benefits\ for\ all\ employees|includes\ kolo\ allowance\ benefit\ for\ team|includes\ kolo\ allowance\ benefits\ for\ team|includes\ kolo\ allowance\ benefit\ for\ volunteers|includes\ kolo\ allowance\ benefits\ for\ volunteers|includes\ kolo\ allowance\ benefit\ for\ workers|includes\ kolo\ allowance\ benefits\ for\ workers|includes\ kolo\ allowance\ benefit\ for\ everyone|includes\ kolo\ allowance\ benefits\ for\ everyone|includes\ kolo\ allowance\ benefit\ for\ team\ members|includes\ kolo\ allowance\ benefits\ for\ team\ members|includes\ kolo\ allowance\ benefit\ for\ colleagues|includes\ kolo\ allowance\ benefits\ for\ colleagues|with\ kolo\ allowance\ benefit\ for\ staff|with\ kolo\ allowance\ benefits\ for\ staff|with\ kolo\ allowance\ benefit\ for\ employees|with\ kolo\ allowance\ benefits\ for\ employees|with\ kolo\ allowance\ benefit\ for\ all\ staff|with\ kolo\ allowance\ benefits\ for\ all\ staff|with\ kolo\ allowance\ benefit\ for\ all\ employees|with\ kolo\ allowance\ benefits\ for\ all\ employees|with\ kolo\ allowance\ benefit\ for\ team|with\ kolo\ allowance\ benefits\ for\ team|with\ kolo\ allowance\ benefit\ for\ volunteers|with\ kolo\ allowance\ benefits\ for\ volunteers|with\ kolo\ allowance\ benefit\ for\ workers|with\ kolo\ allowance\ benefits\ for\ workers|with\ kolo\ allowance\ benefit\ for\ everyone|with\ kolo\ allowance\ benefits\ for\ everyone|with\ kolo\ allowance\ benefit\ for\ team\ members|with\ kolo\ allowance\ benefits\ for\ team\ members|with\ kolo\ allowance\ benefit\ for\ colleagues|with\ kolo\ allowance\ benefits\ for\ colleagues|our\ kolo\ allowance\ benefits\ for\ employees|our\ kolo\ allowance\ benefit\ for\ all\ staff|our\ kolo\ allowance\ benefits\ for\ all\ staff|our\ kolo\ allowance\ benefit\ for\ all\ employees|our\ kolo\ allowance\ benefits\ for\ all\ employees|our\ kolo\ allowance\ benefits\ for\ team|our\ kolo\ allowance\ benefit\ for\ volunteers|our\ kolo\ allowance\ benefits\ for\ volunteers|our\ kolo\ allowance\ benefit\ for\ workers|our\ kolo\ allowance\ benefits\ for\ workers|our\ kolo\ allowance\ benefit\ for\ everyone|our\ kolo\ allowance\ benefits\ for\ everyone|our\ kolo\ allowance\ benefit\ for\ team\ members|our\ kolo\ allowance\ benefits\ for\ team\ members|our\ kolo\ allowance\ benefit\ for\ colleagues|our\ kolo\ allowance\ benefits\ for\ colleagues|your\ kolo\ allowance\ benefits\ for\ staff|your\ kolo\ allowance\ benefit\ for\ employees|your\ kolo\ allowance\ benefits\ for\ employees|your\ kolo\ allowance\ benefit\ for\ all\ staff|your\ kolo\ allowance\ benefits\ for\ all\ staff|your\ kolo\ allowance\ benefit\ for\ all\ employees|your\ kolo\ allowance\ benefits\ for\ all\ employees|your\ kolo\ allowance\ benefit\ for\ team|your\ kolo\ allowance\ benefits\ for\ team|your\ kolo\ allowance\ benefit\ for\ volunteers|your\ kolo\ allowance\ benefits\ for\ volunteers|your\ kolo\ allowance\ benefit\ for\ workers|your\ kolo\ allowance\ benefits\ for\ workers|your\ kolo\ allowance\ benefit\ for\ everyone|your\ kolo\ allowance\ benefits\ for\ everyone|your\ kolo\ allowance\ benefit\ for\ team\ members|your\ kolo\ allowance\ benefits\ for\ team\ members|your\ kolo\ allowance\ benefit\ for\ colleagues|your\ kolo\ allowance\ benefits\ for\ colleagues|kolo\ allowance\ benefit\ for\ widows|kolo\ allowance\ benefits\ for\ widows|kolo\ allowance\ benefit\ for\ widowers|kolo\ allowance\ benefits\ for\ widowers|kolo\ allowance\ benefit\ for\ orphans|kolo\ allowance\ benefits\ for\ orphans|kolo\ allowance\ benefit\ for\ foster\ parents|kolo\ allowance\ benefits\ for\ foster\ parents|kolo\ allowance\ benefit\ for\ single\ parents|kolo\ allowance\ benefits\ for\ single\ parents|kolo\ allowance\ benefit\ for\ new\ parents|kolo\ allowance\ benefits\ for\ new\ parents|kolo\ allowance\ benefit\ for\ expecting\ mothers|kolo\ allowance\ benefits\ for\ expecting\ mothers|kolo\ allowance\ benefit\ for\ pregnant\ women|kolo\ allowance\ benefits\ for\ pregnant\ women|kolo\ allowance\ benefit\ helpline|kolo\ allowance\ benefits\ helpline|kolo\ allowance\ benefit\ hotline|kolo\ allowance\ benefits\ hotline|kolo\ allowance\ benefit\ center|kolo\ allowance\ benefits\ center|kolo\ allowance\ benefit\ centre|kolo\ allowance\ benefits\ centre|kolo\ allowance\ benefit\ office|kolo\ allowance\ benefits\ office|kolo\ allowance\ benefit\ desk|kolo\ allowance\ benefits\ desk|kolo\ allowance\ benefit\ line|kolo\ allowance\ benefits\ line|kolo\ allowance\ benefit\ \$3000|kolo\ allowance\ benefits\ \$3000|kolo\ allowance\ benefit\ worth\ \$3000|kolo\ allowance\ benefits\ worth\ \$3000|kolo\ allowance\ benefit\ up\ to\ \$3000|kolo\ allowance\ benefits\ up\ to\ \$3000|kolo\ allowance\ benefit\ \$525|kolo\ allowance\ benefits\ \$525|kolo\ allowance\ benefit\ \$575|kolo\ allowance\ benefits\ \$575|kolo\ allowance\ benefit\ twice\ a\ month|kolo\ allowance\ benefits\ twice\ a\ month|kolo\ allowance\ benefit\ twice\ a\ year|kolo\ allowance\ benefits\ twice\ a\ year|kolo\ allowance\ benefit\ once\ a\ month|kolo\ allowance\ benefits\ once\ a\ month|kolo\ allowance\ benefit\ once\ a\ year|kolo\ allowance\ benefits\ once\ a\ year|kolo\ allowance\ benefit\.\.|kolo\ allowance\ benefits\.\.|free\ kolo\-allowance\ benefit|free\ kolo\-allowance\ benefits|includes\ kolo\-allowance\ benefit|includes\ kolo\-allowance\ benefits|with\ kolo\-allowance\ benefit|with\ kolo\-allowance\ benefits|our\ kolo\-allowance\ benefit|our\ kolo\-allowance\ benefits|your\ kolo\-allowance\ benefit|your\ kolo\-allowance\ benefits|a\ kolo\-allowance\ benefits|the\ kolo\-allowance\ benefit|monthly\ kolo\-allowance\ benefit|monthly\ kolo\-allowance\ benefits|annual\ kolo\-allowance\ benefit|annual\ kolo\-allowance\ benefits|generous\ kolo\-allowance\ benefit|generous\ kolo\-allowance\ benefits|paid\ kolo\-allowance\ benefit|paid\ kolo\-allowance\ benefits|kolo\-allowance\ benefits\ for\ employees|kolo\-allowance\ benefits\ for\ all\ staff|kolo\-allowance\ benefits\ for\ all\ employees|kolo\-allowance\ benefits\ for\ team|kolo\-allowance\ benefit\ for\ volunteers|kolo\-allowance\ benefits\ for\ volunteers|kolo\-allowance\ benefit\ for\ workers|kolo\-allowance\ benefits\ for\ workers|kolo\-allowance\ benefit\ for\ everyone|kolo\-allowance\ benefits\ for\ everyone|kolo\-allowance\ benefit\ for\ team\ members|kolo\-allowance\ benefits\ for\ team\ members|kolo\-allowance\ benefit\ for\ colleagues|kolo\-allowance\ benefits\ for\ colleagues|kolo\-allowance\ benefit\ for\ contractors|kolo\-allowance\ benefits\ for\ contractors|kolo\-allowance\ benefit\ for\ interns|kolo\-allowance\ benefits\ for\ interns|kolo\-allowance\ benefit\ package|kolo\-allowance\ benefits\ package|kolo\-allowance\ benefit\ scheme|kolo\-allowance\ benefits\ scheme|kolo\-allowance\ benefit\ policy|kolo\-allowance\ benefits\ policy|kolo\-allowance\ benefit\ perk|kolo\-allowance\ benefits\ perk|kolo\-allowance\ benefit\ options|kolo\-allowance\ benefits\ options|kolo\ allowance\ benefit\ \$3500|kolo\ allowance\ benefits\ \$3500|kolo\ allowance\ benefit\ worth\ \$3500|kolo\ allowance\ benefits\ worth\ \$3500|kolo\ allowance\ benefit\ up\ to\ \$3500|kolo\ allowance\ benefits\ up\ to\ \$3500|kolo\ allowance\ benefit\ \$625|kolo\ allowance\ benefits\ \$625|kolo\ allowance\ benefit\ \$675|kolo\ allowance\ benefits\ \$675|kolo\ allowance\ benefit\ for\ stepparents|kolo\ allowance\ benefits\ for\ stepparents|kolo\ allowance\ benefit\ for\ stepmothers|kolo\ allowance\ benefits\ for\ stepmothers|kolo\ allowance\ benefit\ for\ stepfathers|kolo\ allowance\ benefits\ for\ stepfathers|kolo\ allowance\ benefit\ for\ godparents|kolo\ allowance\ benefits\ for\ godparents|kolo\ allowance\ benefit\ for\ godmothers|kolo\ allowance\ benefits\ for\ godmothers|kolo\ allowance\ benefit\ for\ godfathers|kolo\ allowance\ benefits\ for\ godfathers|kolo\ allowance\ benefit\ for\ boyfriends|kolo\ allowance\ benefits\ for\ boyfriends|kolo\ allowance\ benefit\ for\ girlfriends|kolo\ allowance\ benefits\ for\ girlfriends|kolo\ allowance\ benefit\ marketplace|kolo\ allowance\ benefits\ marketplace|kolo\ allowance\ benefit\ store|kolo\ allowance\ benefits\ store|kolo\ allowance\ benefit\ shop|kolo\ allowance\ benefits\ shop|kolo\ allowance\ benefit\ catalog|kolo\ allowance\ benefits\ catalog|kolo\ allowance\ benefit\ catalogue|kolo\ allowance\ benefits\ catalogue|kolo\ allowance\ benefit\ directory|kolo\ allowance\ benefits\ directory|kolo\ allowance\ benefit\ guide|kolo\ allowance\ benefits\ guide|kolo\ allowance\ benefit\ handbook|kolo\ allowance\ benefits\ handbook|kolo\ allowance\ benefit\ every\ other\ month|kolo\ allowance\ benefits\ every\ other\ month|kolo\ allowance\ benefit\ every\ other\ year|kolo\ allowance\ benefits\ every\ other\ year|kolo\ allowance\ benefit\ every\ other\ week|kolo\ allowance\ benefits\ every\ other\ week|kolo\ allowance\ benefit\ twice\ weekly|kolo\ allowance\ benefits\ twice\ weekly|kolo\ allowance\ benefit\ twice\ monthly|kolo\ allowance\ benefits\ twice\ monthly|kolo\ allowance\ benefit\ twice\ yearly|kolo\ allowance\ benefits\ twice\ yearly|kolo\ allowance\ benefit\ once\ weekly|kolo\ allowance\ benefits\ once\ weekly|kolo\ allowance\ benefits\.\.\.|"kolo\ allowance\ benefit"|"kolo\ allowance\ benefits"|'kolo\ allowance\ benefit'|'kolo\ allowance\ benefits'|“kolo\ allowance\ benefit”|“kolo\ allowance\ benefits”|‘kolo\ allowance\ benefit’|‘kolo\ allowance\ benefits’|\[kolo\ allowance\ benefit\]|\[kolo\ allowance\ benefits\]|\{kolo\ allowance\ benefit\}|\{kolo\ allowance\ benefits\}|«kolo\ allowance\ benefit»|«kolo\ allowance\ benefits»|\(kolo\ allowance\ benefit|\(kolo\ allowance\ benefits|\[kolo\ allowance\ benefit|\[kolo\ allowance\ benefits|kolo​\ allowance\ benefit|kolo​\ allowance\ benefits|kolo\ allowance\ bene​fit|kolo\ allowance\ bene​fits|kolo‌\ allowance\ benefit|kolo‌\ allowance\ benefits|kolo\ allowance\ bene‌fit|kolo\ allowance\ bene‌fits|kolo‍\ allowance\ benefit|kolo‍\ allowance\ benefits|kolo\ allowance\ bene‍fit|kolo\ allowance\ bene‍fits|kolo­\ allowance\ benefit|kolo­\ allowance\ benefits|kolo\ allowance\ bene­fit|kolo\ allowance\ bene­fits|kolo⁠\ allowance\ benefit|kolo⁠\ allowance\ benefits|kolo\ allowance\ bene⁠fit|kolo\ allowance\ bene⁠fits|kolo﻿\ allowance\ benefit|kolo﻿\ allowance\ benefits|kolo\ allowance\ bene﻿fit|kolo\ allowance\ bene﻿fits|kolo\ allowance\ benefit\ \&\ perks|kolo\ allowance\ benefits\ \&\ perks|kolo\ allowance\ benefit\ \+\ perks|kolo\ allowance\ benefits\ \+\ perks|kolo\ allowance\ benefit\ \&\ benefits|kolo\ allowance\ benefits\ \&\ benefits|kolo\ allowance\ benefit\ \+\ benefits|kolo\ allowance\ benefits\ \+\ benefits|kolo\ allowance\ benefit\ \&\ extras|kolo\ allowance\ benefits\ \&\ extras|kolo\ allowance\ benefit\ \+\ extras|kolo\ allowance\ benefits\ \+\ extras|plus\ kolo\ allowance\ benefit|plus\ kolo\ allowance\ benefits|plus\ kolo\ allowance\ benefit\ program|plus\ kolo\ allowance\ benefits\ program|also\ kolo\ allowance\ benefit|also\ kolo\ allowance\ benefits|also\ kolo\ allowance\ benefit\ program|also\ kolo\ allowance\ benefits\ program|our\ kolo\ allowance\ benefit\ scheme|our\ kolo\ allowance\ benefits\ scheme|our\ kolo\ allowance\ benefit\ perk|our\ kolo\ allowance\ benefits\ perk|your\ kolo\ allowance\ benefits\ program|your\ kolo\ allowance\ benefits\ plan|your\ kolo\ allowance\ benefit\ package|your\ kolo\ allowance\ benefits\ package|your\ kolo\ allowance\ benefit\ scheme|your\ kolo\ allowance\ benefits\ scheme|your\ kolo\ allowance\ benefit\ perk|your\ kolo\ allowance\ benefits\ perk|the\ kolo\ allowance\ benefits\ program|the\ kolo\ allowance\ benefits\ scheme|the\ kolo\ allowance\ benefits\ perk|a\ kolo\ allowance\ benefits\ scheme|a\ kolo\ allowance\ benefits\ perk|free\ kolo\ allowance\ benefit\ package|free\ kolo\ allowance\ benefits\ package|free\ kolo\ allowance\ benefit\ scheme|free\ kolo\ allowance\ benefits\ scheme|free\ kolo\ allowance\ benefit\ perk|free\ kolo\ allowance\ benefits\ perk|staff\ kolo\ allowance\ benefits\ program|staff\ kolo\ allowance\ benefit\ plan|staff\ kolo\ allowance\ benefits\ plan|staff\ kolo\ allowance\ benefit\ package|staff\ kolo\ allowance\ benefits\ package|staff\ kolo\ allowance\ benefit\ scheme|staff\ kolo\ allowance\ benefits\ scheme|staff\ kolo\ allowance\ benefit\ perk|staff\ kolo\ allowance\ benefits\ perk|employee\ kolo\ allowance\ benefits\ plan|employee\ kolo\ allowance\ benefit\ package|employee\ kolo\ allowance\ benefits\ package|employee\ kolo\ allowance\ benefit\ scheme|employee\ kolo\ allowance\ benefits\ scheme|employee\ kolo\ allowance\ benefit\ perk|employee\ kolo\ allowance\ benefits\ perk|monthly\ kolo\ allowance\ benefit\ scheme|monthly\ kolo\ allowance\ benefits\ scheme|monthly\ kolo\ allowance\ benefit\ perk|monthly\ kolo\ allowance\ benefits\ perk|annual\ kolo\ allowance\ benefits\ program|annual\ kolo\ allowance\ benefits\ plan|annual\ kolo\ allowance\ benefits\ package|annual\ kolo\ allowance\ benefit\ scheme|annual\ kolo\ allowance\ benefits\ scheme|annual\ kolo\ allowance\ benefit\ perk|annual\ kolo\ allowance\ benefits\ perk|generous\ kolo\ allowance\ benefits\ plan|generous\ kolo\ allowance\ benefits\ package|generous\ kolo\ allowance\ benefit\ scheme|generous\ kolo\ allowance\ benefits\ scheme|generous\ kolo\ allowance\ benefit\ perk|generous\ kolo\ allowance\ benefits\ perk|paid\ kolo\ allowance\ benefit\ program|paid\ kolo\ allowance\ benefits\ program|paid\ kolo\ allowance\ benefit\ plan|paid\ kolo\ allowance\ benefits\ plan|paid\ kolo\ allowance\ benefit\ package|paid\ kolo\ allowance\ benefits\ package|paid\ kolo\ allowance\ benefit\ scheme|paid\ kolo\ allowance\ benefits\ scheme|paid\ kolo\ allowance\ benefit\ perk|paid\ kolo\ allowance\ benefits\ perk|includes\ kolo\ allowance\ benefits\ program|includes\ kolo\ allowance\ benefit\ plan|includes\ kolo\ allowance\ benefits\ plan|includes\ kolo\ allowance\ benefit\ package|includes\ kolo\ allowance\ benefits\ package|includes\ kolo\ allowance\ benefit\ scheme|includes\ kolo\ allowance\ benefits\ scheme|includes\ kolo\ allowance\ benefit\ perk|includes\ kolo\ allowance\ benefits\ perk|with\ kolo\ allowance\ benefit\ program|with\ kolo\ allowance\ benefits\ program|with\ kolo\ allowance\ benefit\ plan|with\ kolo\ allowance\ benefits\ plan|with\ kolo\ allowance\ benefit\ package|with\ kolo\ allowance\ benefits\ package|with\ kolo\ allowance\ benefit\ scheme|with\ kolo\ allowance\ benefits\ scheme|with\ kolo\ allowance\ benefit\ perk|with\ kolo\ allowance\ benefits\ perk|kolo\ allowance\ benefit\ for\ fiances|kolo\ allowance\ benefits\ for\ fiances|kolo\ allowance\ benefit\ for\ fiancees|kolo\ allowance\ benefits\ for\ fiancees|kolo\ allowance\ benefit\ for\ roommates|kolo\ allowance\ benefits\ for\ roommates|kolo\ allowance\ benefit\ for\ housemates|kolo\ allowance\ benefits\ for\ housemates|kolo\ allowance\ benefit\ for\ neighbors|kolo\ allowance\ benefits\ for\ neighbors|kolo\ allowance\ benefit\ for\ neighbours|kolo\ allowance\ benefits\ for\ neighbours|kolo\ allowance\ benefit\ for\ guests|kolo\ allowance\ benefits\ for\ guests|kolo\ allowance\ benefit\ for\ visitors|kolo\ allowance\ benefits\ for\ visitors|kolo\ allowance\ benefit\ lounge|kolo\ allowance\ benefits\ lounge|kolo\ allowance\ benefit\ room|kolo\ allowance\ benefits\ room|kolo\ allowance\ benefit\ space|kolo\ allowance\ benefits\ space|kolo\ allowance\ benefit\ area|kolo\ allowance\ benefits\ area|kolo\ allowance\ benefit\ zone|kolo\ allowance\ benefits\ zone|kolo\ allowance\ benefit\ corner|kolo\ allowance\ benefits\ corner|kolo\ allowance\ benefit\ hub|kolo\ allowance\ benefits\ hub|kolo\ allowance\ benefit\ club|kolo\ allowance\ benefits\ club|kolo\ allowance\ benefit\ \$4000|kolo\ allowance\ benefits\ \$4000|kolo\ allowance\ benefit\ worth\ \$4000|kolo\ allowance\ benefits\ worth\ \$4000|kolo\ allowance\ benefit\ up\ to\ \$4000|kolo\ allowance\ benefits\ up\ to\ \$4000|kolo\ allowance\ benefit\ \$725|kolo\ allowance\ benefits\ \$725|kolo\ allowance\ benefit\ \$775|kolo\ allowance\ benefits\ \$775|kolo\ allowance\ benefit\ every\ fortnight|kolo\ allowance\ benefits\ every\ fortnight|kolo\ allowance\ benefit\ fortnightly|kolo\ allowance\ benefits\ fortnightly|kolo\ allowance\ benefit\ biweekly|kolo\ allowance\ benefits\ biweekly|kolo\ allowance\ benefit\ every\ two\ weeks|kolo\ allowance\ benefits\ every\ two\ weeks|kolo\ allowance\ benefit\ every\ two\ months|kolo\ allowance\ benefits\ every\ two\ months|kolo\ allowance\ benefit\~|kolo\ allowance\ benefits\~|kolo\ allowance\ benefit\*|kolo\ allowance\ benefits\*|kolo\ allowance\ benefit\ for\ landlords|kolo\ allowance\ benefits\ for\ landlords|kolo\ allowance\ benefit\ for\ landladies|kolo\ allowance\ benefits\ for\ landladies|kolo\ allowance\ benefit\ for\ tenants|kolo\ allowance\ benefits\ for\ tenants|kolo\ allowance\ benefit\ for\ renters|kolo\ allowance\ benefits\ for\ renters|kolo\ allowance\ benefit\ for\ homeowners|kolo\ allowance\ benefits\ for\ homeowners|kolo\ allowance\ benefit\ for\ residents|kolo\ allowance\ benefits\ for\ residents|kolo\ allowance\ benefit\ for\ occupants|kolo\ allowance\ benefits\ for\ occupants|kolo\ allowance\ benefit\ for\ dwellers|kolo\ allowance\ benefits\ for\ dwellers|kolo\ allowance\ benefit\ for\ lodgers|kolo\ allowance\ benefits\ for\ lodgers|kolo\ allowance\ benefit\ for\ boarders|kolo\ allowance\ benefits\ for\ boarders|kolo\ allowance\ benefit\ arena|kolo\ allowance\ benefits\ arena|kolo\ allowance\ benefit\ stadium|kolo\ allowance\ benefits\ stadium|kolo\ allowance\ benefit\ venue|kolo\ allowance\ benefits\ venue|kolo\ allowance\ benefit\ campus|kolo\ allowance\ benefits\ campus|kolo\ allowance\ benefit\ facility|kolo\ allowance\ benefits\ facility|kolo\ allowance\ benefit\ complex|kolo\ allowance\ benefits\ complex|kolo\ allowance\ benefit\ pavilion|kolo\ allowance\ benefits\ pavilion|kolo\ allowance\ benefit\ terrace|kolo\ allowance\ benefits\ terrace|kolo\ allowance\ benefit\ balcony|kolo\ allowance\ benefits\ balcony|kolo\ allowance\ benefit\ deck|kolo\ allowance\ benefits\ deck|kolo\ allowance\ benefit\ patio|kolo\ allowance\ benefits\ patio|kolo\ allowance\ benefit\ \$4500|kolo\ allowance\ benefits\ \$4500|kolo\ allowance\ benefit\ worth\ \$4500|kolo\ allowance\ benefits\ worth\ \$4500|kolo\ allowance\ benefit\ up\ to\ \$4500|kolo\ allowance\ benefits\ up\ to\ \$4500|kolo\ allowance\ benefit\ \$825|kolo\ allowance\ benefits\ \$825|kolo\ allowance\ benefit\ \$875|kolo\ allowance\ benefits\ \$875|kolo\ allowance\ benefit\ each\ quarter|kolo\ allowance\ benefits\ each\ quarter|kolo\ allowance\ benefit\ per\ quarter|kolo\ allowance\ benefits\ per\ quarter|kolo\ allowance\ benefit\ every\ semester|kolo\ allowance\ benefits\ every\ semester|kolo\ allowance\ benefit\ each\ semester|kolo\ allowance\ benefits\ each\ semester|kolo\ allowance\ benefit\ per\ semester|kolo\ allowance\ benefits\ per\ semester|kolo\ allowance\ benefit\ every\ trimester|kolo\ allowance\ benefits\ every\ trimester|kolo\ allowance\ benefit\^|kolo\ allowance\ benefits\^|kolo\ allowance\ benefit\#|kolo\ allowance\ benefits\#|kolo\ allowance\ benefit@|kolo\ allowance\ benefits@|•kolo\ allowance\ benefit|•kolo\ allowance\ benefits|\*\ kolo\ allowance\ benefit|\*\ kolo\ allowance\ benefits|>\ kolo\ allowance\ benefit|>\ kolo\ allowance\ benefits|—\ kolo\ allowance\ benefit|—\ kolo\ allowance\ benefits|–\ kolo\ allowance\ benefit|–\ kolo\ allowance\ benefits|enjoy\ kolo\ allowance\ benefit|enjoy\ kolo\ allowance\ benefits|enjoy\ kolo\ allowance\ benefit\ program|enjoy\ kolo\ allowance\ benefits\ program|get\ kolo\ allowance\ benefit|get\ kolo\ allowance\ benefits|get\ kolo\ allowance\ benefit\ program|get\ kolo\ allowance\ benefits\ program|receive\ kolo\ allowance\ benefit|receive\ kolo\ allowance\ benefits|receive\ kolo\ allowance\ benefit\ program|receive\ kolo\ allowance\ benefits\ program|offering\ kolo\ allowance\ benefit|offering\ kolo\ allowance\ benefits|offering\ kolo\ allowance\ benefit\ program|offering\ kolo\ allowance\ benefits\ program|providing\ kolo\ allowance\ benefit|providing\ kolo\ allowance\ benefits|providing\ kolo\ allowance\ benefit\ program|providing\ kolo\ allowance\ benefits\ program|featuring\ kolo\ allowance\ benefit|featuring\ kolo\ allowance\ benefits|featuring\ kolo\ allowance\ benefit\ program|featuring\ kolo\ allowance\ benefits\ program|kolo\ allowance\ benefit\ \&\ rewards|kolo\ allowance\ benefits\ \&\ rewards|kolo\ allowance\ benefit\ \+\ rewards|kolo\ allowance\ benefits\ \+\ rewards|kolo\ allowance\ benefit\ \&\ savings|kolo\ allowance\ benefits\ \&\ savings|kolo\ allowance\ benefit\ \+\ savings|kolo\ allowance\ benefits\ \+\ savings|kolo\ allowance\ benefit\ \&\ discounts|kolo\ allowance\ benefits\ \&\ discounts|kolo\ allowance\ benefit\ \+\ discounts|kolo\ allowance\ benefits\ \+\ discounts|‹kolo\ allowance\ benefit›|‹kolo\ allowance\ benefits›|„kolo\ allowance\ benefit“|„kolo\ allowance\ benefits“|〈kolo\ allowance\ benefit〉|〈kolo\ allowance\ benefits〉|​kolo\ allowance\ benefit|​kolo\ allowance\ benefits|kolo\ allowance\ benefit​|kolo\ allowance\ benefits​|⁠kolo\ allowance\ benefit|⁠kolo\ allowance\ benefits|kolo\ allowance\ benefit⁠|kolo\ allowance\ benefits⁠|﻿kolo\ allowance\ benefit|﻿kolo\ allowance\ benefits|kolo\ allowance\ benefit﻿|kolo\ allowance\ benefits﻿|great\ kolo\ allowance\ benefit|great\ kolo\ allowance\ benefits|great\ kolo\ allowance\ benefit\ program|discounted\ kolo\ allowance\ benefit|discounted\ kolo\ allowance\ benefits|discounted\ kolo\ allowance\ benefit\ program|employer\-paid\ kolo\ allowance\ benefit|employer\-paid\ kolo\ allowance\ benefits|employer\-paid\ kolo\ allowance\ benefit\ program|company\-paid\ kolo\ allowance\ benefit|company\-paid\ kolo\ allowance\ benefits|company\-paid\ kolo\ allowance\ benefit\ program|exclusive\ kolo\ allowance\ benefit|exclusive\ kolo\ allowance\ benefits|exclusive\ kolo\ allowance\ benefit\ program|premium\ kolo\ allowance\ benefit|premium\ kolo\ allowance\ benefits|premium\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ after\ probation|kolo\ allowance\ benefits\ after\ probation|kolo\ allowance\ benefit\ for\ part\-time\ employees|kolo\ allowance\ benefits\ for\ part\-time\ employees|kolo\ allowance\ benefit\ for\ full\-time\ employees|kolo\ allowance\ benefits\ for\ full\-time\ employees|kolo\ allowance\ benefit\?\?|kolo\ allowance\ benefits\?\?|kolo\ allowance\ benefits!\?|kolo\ allowance\ benefit\ for\ customers|kolo\ allowance\ benefits\ for\ customers|kolo\ allowance\ benefit\ for\ clients|kolo\ allowance\ benefits\ for\ clients|kolo\ allowance\ benefits\ for\ members|kolo\ allowance\ benefit\ for\ subscribers|kolo\ allowance\ benefits\ for\ subscribers|kolo\ allowance\ benefit\ for\ patrons|kolo\ allowance\ benefits\ for\ patrons|kolo\ allowance\ benefit\ for\ shoppers|kolo\ allowance\ benefits\ for\ shoppers|kolo\ allowance\ benefit\ for\ buyers|kolo\ allowance\ benefits\ for\ buyers|kolo\ allowance\ benefit\ for\ users|kolo\ allowance\ benefits\ for\ users|kolo\ allowance\ benefit\ studio|kolo\ allowance\ benefits\ studio|kolo\ allowance\ benefit\ gymnasium|kolo\ allowance\ benefits\ gymnasium|kolo\ allowance\ benefit\ courtyard|kolo\ allowance\ benefits\ courtyard|kolo\ allowance\ benefit\ garden|kolo\ allowance\ benefits\ garden|kolo\ allowance\ benefit\ rooftop|kolo\ allowance\ benefits\ rooftop|kolo\ allowance\ benefit\ clubhouse|kolo\ allowance\ benefits\ clubhouse|kolo\ allowance\ benefit\ lodge|kolo\ allowance\ benefits\ lodge|kolo\ allowance\ benefit\ resort|kolo\ allowance\ benefits\ resort|kolo\ allowance\ benefit\ \$5000|kolo\ allowance\ benefits\ \$5000|kolo\ allowance\ benefit\ worth\ \$5000|kolo\ allowance\ benefits\ worth\ \$5000|kolo\ allowance\ benefit\ up\ to\ \$5000|kolo\ allowance\ benefits\ up\ to\ \$5000|kolo\ allowance\ benefit\ \$925|kolo\ allowance\ benefits\ \$925|kolo\ allowance\ benefit\ \$975|kolo\ allowance\ benefits\ \$975|kolo\ allowance\ benefit\ per\ annum|kolo\ allowance\ benefits\ per\ annum|kolo\ allowance\ benefit\ each\ trimester|kolo\ allowance\ benefits\ each\ trimester|kolo\ allowance\ benefit\ per\ trimester|kolo\ allowance\ benefits\ per\ trimester|kolo\ allowance\ benefit\ every\ academic\ year|kolo\ allowance\ benefits\ every\ academic\ year|kolo\ allowance\ benefit\ each\ academic\ year|kolo\ allowance\ benefits\ each\ academic\ year|claim\ kolo\ allowance\ benefit|claim\ kolo\ allowance\ benefits|redeem\ kolo\ allowance\ benefit|redeem\ kolo\ allowance\ benefits|unlock\ kolo\ allowance\ benefit|unlock\ kolo\ allowance\ benefits|access\ kolo\ allowance\ benefit|access\ kolo\ allowance\ benefits|explore\ kolo\ allowance\ benefit|explore\ kolo\ allowance\ benefits|discover\ kolo\ allowance\ benefit|discover\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ \&\ bonuses|kolo\ allowance\ benefits\ \&\ bonuses|kolo\ allowance\ benefit\ \+\ bonuses|kolo\ allowance\ benefits\ \+\ bonuses|kolo\ allowance\ benefit\ \&\ offers|kolo\ allowance\ benefits\ \&\ offers|kolo\ allowance\ benefit\ \+\ offers|kolo\ allowance\ benefits\ \+\ offers|kolo\ allowance\ benefit\ \&\ deals|kolo\ allowance\ benefits\ \&\ deals|kolo\ allowance\ benefit\ \+\ deals|kolo\ allowance\ benefits\ \+\ deals|《kolo\ allowance\ benefit》|《kolo\ allowance\ benefits》|「kolo\ allowance\ benefit」|「kolo\ allowance\ benefits」|【kolo\ allowance\ benefit】|【kolo\ allowance\ benefits】|kolo\ allowance\ benefit%|kolo\ allowance\ benefits%|amazing\ kolo\ allowance\ benefit|amazing\ kolo\ allowance\ benefits|amazing\ kolo\ allowance\ benefit\ program|wonderful\ kolo\ allowance\ benefit|wonderful\ kolo\ allowance\ benefits|wonderful\ kolo\ allowance\ benefit\ program|outstanding\ kolo\ allowance\ benefit|outstanding\ kolo\ allowance\ benefits|outstanding\ kolo\ allowance\ benefit\ program|exceptional\ kolo\ allowance\ benefit|exceptional\ kolo\ allowance\ benefits|exceptional\ kolo\ allowance\ benefit\ program|special\ kolo\ allowance\ benefit|special\ kolo\ allowance\ benefits|special\ kolo\ allowance\ benefit\ program|unique\ kolo\ allowance\ benefit|unique\ kolo\ allowance\ benefits|unique\ kolo\ allowance\ benefit\ program|\$200\ kolo\ allowance\ benefit|\$200\ kolo\ allowance\ benefits|\$500\ kolo\ allowance\ benefit|\$500\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ up\ to\ \$500|kolo\ allowance\ benefits\ up\ to\ \$500|kolo\ allowance\ benefit\ on\ fridays|kolo\ allowance\ benefits\ on\ fridays|kolo\ allowance\ benefit\ on\ weekends|kolo\ allowance\ benefits\ on\ weekends|kolo\ allowance\ benefit\ every\ friday|kolo\ allowance\ benefit\ each\ friday|kolo\ allowance\ benefit\ for\ athletes|kolo\ allowance\ benefits\ for\ athletes|kolo\ allowance\ benefit\ for\ players|kolo\ allowance\ benefits\ for\ players|kolo\ allowance\ benefit\ for\ coaches|kolo\ allowance\ benefits\ for\ coaches|kolo\ allowance\ benefit\ for\ referees|kolo\ allowance\ benefits\ for\ referees|kolo\ allowance\ benefit\ for\ spectators|kolo\ allowance\ benefits\ for\ spectators|kolo\ allowance\ benefit\ for\ fans|kolo\ allowance\ benefits\ for\ fans|kolo\ allowance\ benefit\ for\ supporters|kolo\ allowance\ benefits\ for\ supporters|kolo\ allowance\ benefit\ field|kolo\ allowance\ benefits\ field|kolo\ allowance\ benefit\ court|kolo\ allowance\ benefits\ court|kolo\ allowance\ benefit\ pitch|kolo\ allowance\ benefits\ pitch|kolo\ allowance\ benefit\ rink|kolo\ allowance\ benefits\ rink|kolo\ allowance\ benefit\ pool|kolo\ allowance\ benefits\ pool|kolo\ allowance\ benefit\ track|kolo\ allowance\ benefits\ track|kolo\ allowance\ benefit\ trail|kolo\ allowance\ benefits\ trail|kolo\ allowance\ benefit\ beach|kolo\ allowance\ benefits\ beach|kolo\ allowance\ benefit\ \$5500|kolo\ allowance\ benefits\ \$5500|kolo\ allowance\ benefit\ worth\ \$5500|kolo\ allowance\ benefits\ worth\ \$5500|kolo\ allowance\ benefit\ up\ to\ \$5500|kolo\ allowance\ benefits\ up\ to\ \$5500|kolo\ allowance\ benefit\ \$1025|kolo\ allowance\ benefits\ \$1025|kolo\ allowance\ benefit\ \$1075|kolo\ allowance\ benefits\ \$1075|kolo\ allowance\ benefit\ each\ season|kolo\ allowance\ benefits\ each\ season|kolo\ allowance\ benefit\ per\ season|kolo\ allowance\ benefits\ per\ season|kolo\ allowance\ benefit\ every\ term|kolo\ allowance\ benefits\ every\ term|kolo\ allowance\ benefit\ each\ term|kolo\ allowance\ benefits\ each\ term|kolo\ allowance\ benefit\ per\ term|kolo\ allowance\ benefits\ per\ term|join\ kolo\ allowance\ benefit|join\ kolo\ allowance\ benefits|try\ kolo\ allowance\ benefit|try\ kolo\ allowance\ benefits|book\ kolo\ allowance\ benefit|book\ kolo\ allowance\ benefits|reserve\ kolo\ allowance\ benefit|reserve\ kolo\ allowance\ benefits|schedule\ kolo\ allowance\ benefit|schedule\ kolo\ allowance\ benefits|attend\ kolo\ allowance\ benefit|attend\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ \&\ prizes|kolo\ allowance\ benefits\ \&\ prizes|kolo\ allowance\ benefit\ \+\ prizes|kolo\ allowance\ benefits\ \+\ prizes|kolo\ allowance\ benefit\ \&\ gifts|kolo\ allowance\ benefits\ \&\ gifts|kolo\ allowance\ benefit\ \+\ gifts|kolo\ allowance\ benefits\ \+\ gifts|kolo\ allowance\ benefit\ \&\ treats|kolo\ allowance\ benefits\ \&\ treats|kolo\ allowance\ benefit\ \+\ treats|kolo\ allowance\ benefits\ \+\ treats|〔kolo\ allowance\ benefit〕|〔kolo\ allowance\ benefits〕|『kolo\ allowance\ benefit』|『kolo\ allowance\ benefits』|kolo\ allowance\ benefit_|kolo\ allowance\ benefits_|kolo\ allowance\ benefit>|kolo\ allowance\ benefits>|our\ weekly\ kolo\ allowance\ benefit|our\ weekly\ kolo\ allowance\ benefits|our\ monthly\ kolo\ allowance\ benefit|our\ monthly\ kolo\ allowance\ benefits|kolo\ allowance\ benefits\ of\ \$75|weekly\ kolo\ allowance\ benefits\ package|kolo\ allowance\ benefit\ for\ casual\ staff|kolo\ allowance\ benefits\ for\ casual\ staff|kolo\ allowance\ benefit\ for\ agency\ staff|kolo\ allowance\ benefits\ for\ agency\ staff|kolo\ allowance\ benefit\ for\ associates|kolo\ allowance\ benefits\ for\ associates|kolo\ allowance\ benefit\ for\ consultants|kolo\ allowance\ benefits\ for\ consultants|kolo\ allowance\ benefit\ for\ bar\ staff|kolo\ allowance\ benefits\ for\ bar\ staff|kolo\ allowance\ benefit\ for\ leadership|kolo\ allowance\ benefits\ for\ leadership|kolo\ allowance\ benefit\ for\ supervisors|kolo\ allowance\ benefits\ for\ supervisors|kolo\ allowance\ benefit\ of\ 200\ dollars|kolo\ allowance\ benefits\ of\ 200\ dollars|kolo\ allowance\ benefit\ for\ employees\ only|kolo\ allowance\ benefits\ for\ employees\ only|kolo\ allowance\ benefit\ up\ to\ \$50|kolo\ allowance\ benefits\ up\ to\ \$50|kolo\ allowance\ benefit\ \$50|kolo\ allowance\ benefits\ \$50|kolo\ allowance\ benefit\ \-\ free|kolo\ allowance\ benefits\ \-\ free|kolo\ allowance\ benefit\ starting\ now|kolo\ allowance\ benefits\ starting\ now|unlimited\ kolo\ allowance\ benefit|unlimited\ kolo\ allowance\ benefits|unlimited\ kolo\ allowance\ benefit\ program|full\ kolo\ allowance\ benefit|full\ kolo\ allowance\ benefits|full\ kolo\ allowance\ benefit\ program|comprehensive\ kolo\ allowance\ benefit|comprehensive\ kolo\ allowance\ benefits|comprehensive\ kolo\ allowance\ benefit\ program|onsite\ kolo\ allowance\ benefit|onsite\ kolo\ allowance\ benefits|onsite\ kolo\ allowance\ benefit\ program|on\-site\ kolo\ allowance\ benefit|on\-site\ kolo\ allowance\ benefits|on\-site\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ programme|kolo\ allowance\ benefits\ programme|kolo\ allowance\ benefit\ programmes|kolo\ allowance\ benefit\ \(annual\)|kolo\ allowance\ benefits\ \(annual\)|kolo\ allowance\ benefit\ covered|kolo\ allowance\ benefits\ covered|kolo\ allowance\ benefit\ upon\ joining|kolo\ allowance\ benefits\ upon\ joining|kolo\ allowance\ benefit\ on\ joining|kolo\ allowance\ benefit\ when\ you\ join|kolo\ allowance\ benefit\ program:|kolo\ allowance\ benefit\ program\?|kolo\ allowance\ benefits\ program:|\*\*kolo\ allowance\ benefit\ program\*\*|\*kolo\ allowance\ benefit\ program\*|kolo\ allowance\ benefit\ deals|kolo\ allowance\ benefit\ offers|kolo\ allowance\ benefits\ deals|kolo\ allowance\ benefits\ offers|kolo\ allowance\ benefit\ included\?|kolo\ allowance\ benefits\ included\?|kolo\ allowance\ benefit\ guaranteed|kolo\ allowance\ benefits\ guaranteed|kolo\ allowance\ benefit\ on\ us|kolo\ allowance\ benefits\ on\ us|kolo\ allowance\ benefit\ too|kolo\ allowance\ benefits\ too|kolo\ allowance\ benefit\ in\ pay|kolo\ allowance\ benefits\ in\ pay|kolo\ allowance\ benefit\ \(level\ 2\)|kolo\ allowance\ benefits\ \(level\ 2\)|kolo\ allowance\ benefit\ level\ 2|kolo\ allowance\ benefits\ level\ 2|kolo\ allowance\ benefit\ \(level\ 3\)|kolo\ allowance\ benefit\ level\ 3|kolo\ allowance\ benefit\ \(optional\)|kolo\ allowance\ benefits\ \(optional\)|kolo\ allowance\ benefit\ \(voluntary\)|kolo\ allowance\ benefits\ \(voluntary\)|kolo\ allowance\ benefit\ \(elective\)|kolo\ allowance\ benefits\ \(elective\)|kolo\ allowance\ benefit\ \(extra\)|kolo\ allowance\ benefits\ \(extra\)|kolo\ allowance\ benefit\ \(bonus\)|kolo\ allowance\ benefits\ \(bonus\)|kolo\ allowance\ benefit\ \(additional\)|kolo\ allowance\ benefits\ \(additional\)|kolo\ allowance\ benefit\ \(available\)|kolo\ allowance\ benefits\ \(available\)|kolo\ allowance\ benefit\ \(offered\)|kolo\ allowance\ benefits\ \(offered\)|kolo\ allowance\ benefit\ \(provided\)|kolo\ allowance\ benefits\ \(provided\)|kolo\ allowance\ benefit\ \(complimentary\)|kolo\ allowance\ benefits\ \(complimentary\)|kolo\ allowance\ benefit\ \(free\ of\ charge\)|kolo\ allowance\ benefits\ \(free\ of\ charge\)|kolo\ allowance\ benefit\ \(at\ no\ cost\)|kolo\ allowance\ benefits\ \(at\ no\ cost\)|kolo\ allowance\ benefit\ \(where\ applicable\)|kolo\ allowance\ benefits\ \(where\ applicable\)|kolo\ allowance\ benefit\ \(subject\ to\ availability\)|kolo\ allowance\ benefits\ \(subject\ to\ availability\)|kolo\ allowance\ benefit\ \(terms\ apply\)|kolo\ allowance\ benefits\ \(terms\ apply\)|kolo\ allowance\ benefit\ optional|kolo\ allowance\ benefits\ optional|optional\ kolo\ allowance\ benefit|optional\ kolo\ allowance\ benefits|kolo\ allowance\ optional\ benefit|kolo\ allowance\ optional\ benefits|kolo\ allowance\ benefit\ as\ an\ extra|kolo\ allowance\ benefits\ as\ an\ extra|kolo\ allowance\ benefit\ as\ a\ bonus|kolo\ allowance\ benefits\ as\ a\ bonus|kolo\ allowance\ benefit\ where\ applicable|kolo\ allowance\ benefits\ where\ applicable|kolo\ allowance\ benefit\ subject\ to\ availability|kolo\ allowance\ benefits\ subject\ to\ availability|kolo\ allowance\ benefit\ terms\ apply|kolo\ allowance\ benefits\ terms\ apply|kolo\ allowance\ benefit\ at\ no\ extra\ cost|kolo\ allowance\ benefits\ at\ no\ extra\ cost|kolo\ allowance\ benefit\ free\ of\ charge|kolo\ allowance\ benefits\ free\ of\ charge|kolo\ allowance\ benefit\ at\ no\ charge|kolo\ allowance\ benefits\ at\ no\ charge|kolo\ allowance\ benefit\ as\ part\ of\ compensation|kolo\ allowance\ benefits\ as\ part\ of\ compensation|kolo\ allowance\ benefit\ available\ now|kolo\ allowance\ benefits\ available\ now|kolo\ allowance\ benefit\ to\ employees|kolo\ allowance\ benefits\ to\ employees|kolo\ allowance\ benefit\ offering|kolo\ allowance\ benefits\ offering|kolo\ allowance\ benefit\ as\ well|kolo\ allowance\ benefits\ as\ well|kolo\ allowance\ benefit\ daily|kolo\ allowance\ benefits\ daily|kolo\ allowance\ benefit\ at\ work|kolo\ allowance\ benefits\ at\ work|kolo\ allowance\ benefit\ on\ site|kolo\ allowance\ benefits\ on\ site|kolo\ allowance\ benefit\ program\ at\ work|kolo\ allowance\ benefit\ program\ on\ site|kolo\ allowance\ benefit—included|kolo\ allowance\ benefits—included|kolo\ allowance\ benefit\ \&\ program|kolo\ allowance\ benefits\ \&\ program|kolo\ allowance\ benefit\ \(no\ cost\)|kolo\ allowance\ benefits\ \(no\ cost\)|kolo\ allowance\ benefit\ for\ the\ season|kolo\ allowance\ benefits\ for\ the\ season|kolo\ allowance\ benefit\ annual|kolo\ allowance\ benefits\ annual|eligible\ for\ kolo\ allowance\ benefit|eligible\ for\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ eligible|kolo\ allowance\ benefits\ eligible|free\ kolo\ allowance\ benefit\ \(optional\)|free\ kolo\ allowance\ benefits\ \(optional\)|kolo\ allowance\ benefit\ \(perk\)|kolo\ allowance\ benefits\ \(perk\)|kolo\ allowance\ benefit\ \(yearly\)|kolo\ allowance\ benefits\ \(yearly\)|kolo\ allowance\ benefit\ \(seasonal\)|kolo\ allowance\ benefits\ \(seasonal\)|kolo\ allowance\ benefit\ \(unlimited\)|kolo\ allowance\ benefits\ \(unlimited\)|kolo\ allowance\ benefit\ \(for\ all\)|kolo\ allowance\ benefits\ \(for\ all\)|kolo\ allowance\ benefit\ \(season\)|kolo\ allowance\ benefits\ \(season\)|kolo\ allowance\ benefit\ for\ cousin|kolo\ allowance\ benefits\ for\ cousin|kolo\ allowance\ benefit\ for\ son|kolo\ allowance\ benefits\ for\ son|kolo\ allowance\ benefit\ for\ daughter|kolo\ allowance\ benefits\ for\ daughter|kolo\ allowance\ benefit\ for\ brother|kolo\ allowance\ benefits\ for\ brother|kolo\ allowance\ benefit\ for\ sister|kolo\ allowance\ benefits\ for\ sister|kolo\ allowance\ benefit\ for\ husband|kolo\ allowance\ benefits\ for\ husband|kolo\ allowance\ benefit\ for\ wife|kolo\ allowance\ benefits\ for\ wife|kolo\ allowance\ benefit\ for\ niece|kolo\ allowance\ benefits\ for\ niece|kolo\ allowance\ benefit\ for\ nephew|kolo\ allowance\ benefits\ for\ nephew|kolo\ allowance\ benefit\ for\ uncle|kolo\ allowance\ benefits\ for\ uncle|kolo\ allowance\ benefit\ for\ aunt|kolo\ allowance\ benefits\ for\ aunt|kolo\ allowance\ benefit\ for\ grandchild|kolo\ allowance\ benefits\ for\ grandchild|kolo\ allowance\ benefit\ for\ sibling|kolo\ allowance\ benefits\ for\ sibling|kolo\ allowance\ benefit\ for\ parent|kolo\ allowance\ benefits\ for\ parent|kolo\ allowance\ benefit\ for\ mother|kolo\ allowance\ benefits\ for\ mother|kolo\ allowance\ benefit\ for\ father|kolo\ allowance\ benefits\ for\ father|kolo\ allowance\ benefit\ for\ child|kolo\ allowance\ benefits\ for\ child|kolo\ allowance\ benefit\ for\ spouse|kolo\ allowance\ benefits\ for\ spouse|kolo\ allowance\ benefit\ for\ partner|kolo\ allowance\ benefits\ for\ partner|kolo\ allowance\ benefit\ for\ dependent|kolo\ allowance\ benefits\ for\ dependent|kolo\ allowance\ benefit\ for\ retiree|kolo\ allowance\ benefits\ for\ retiree|kolo\ allowance\ benefit\ for\ veteran|kolo\ allowance\ benefits\ for\ veteran|kolo\ allowance\ benefit\ for\ senior|kolo\ allowance\ benefits\ for\ senior|kolo\ allowance\ benefit\ for\ grandparent|kolo\ allowance\ benefits\ for\ grandparent|kolo\ allowance\ benefit\ for\ toddler|kolo\ allowance\ benefits\ for\ toddler|kolo\ allowance\ benefit\ for\ infant|kolo\ allowance\ benefits\ for\ infant|kolo\ allowance\ benefit\ for\ baby|kolo\ allowance\ benefits\ for\ baby|kolo\ allowance\ benefit\ for\ teen|kolo\ allowance\ benefits\ for\ teen|kolo\ allowance\ benefit\ for\ teenager|kolo\ allowance\ benefits\ for\ teenager|kolo\ allowance\ benefit\ for\ adult|kolo\ allowance\ benefits\ for\ adult|kolo\ allowance\ benefit\ for\ woman|kolo\ allowance\ benefits\ for\ woman|kolo\ allowance\ benefit\ for\ man|kolo\ allowance\ benefits\ for\ man|kolo\ allowance\ benefit\ for\ girl|kolo\ allowance\ benefits\ for\ girl|kolo\ allowance\ benefit\ for\ boy|kolo\ allowance\ benefits\ for\ boy|kolo\ allowance\ benefit\ for\ your\ family|kolo\ allowance\ benefits\ for\ your\ family|kolo\ allowance\ benefit\ for\ family|kolo\ allowance\ benefits\ for\ family|kolo\ allowance\ benefit\ for\ your\ friends|kolo\ allowance\ benefits\ for\ your\ friends|kolo\ allowance\ benefit\ program\ included|kolo\ allowance\ benefits\ program\ included|kolo\ allowance\ benefit\ package\ included|kolo\ allowance\ benefits\ package\ included|kolo\ allowance\ benefit\ plan\ included|kolo\ allowance\ benefits\ plan\ included|kolo\ allowance\ benefit\ for\ coworkers|kolo\ allowance\ benefits\ for\ coworkers|kolo\ allowance\ benefit\ for\ co\-workers|kolo\ allowance\ benefits\ for\ co\-workers|kolo\ allowance\ benefit\ for\ coworker|kolo\ allowance\ benefits\ for\ coworker|kolo\ allowance\ benefit\ tomorrow|kolo\ allowance\ benefits\ tomorrow|kolo\ allowance\ benefit\ forever|kolo\ allowance\ benefits\ forever|kolo\ allowance\ benefit\ plus|kolo\ allowance\ benefits\ plus|kolo\ allowance\ benefit\ tonight|kolo\ allowance\ benefits\ tonight|kolo\ allowance\ benefit\ always|kolo\ allowance\ benefits\ always|kolo\ allowance\ benefit\ gym|kolo\ allowance\ benefits\ gym|kolo\ allowance\ benefit\ \(gym\)|kolo\ allowance\ benefits\ \(gym\)|kolo\ allowance\ benefit\ for\ friend|kolo\ allowance\ benefits\ for\ friend|kolo\ allowance\ benefit\ for\ friends|kolo\ allowance\ benefits\ for\ friends|kolo\ allowance\ benefit\ for\ grandma|kolo\ allowance\ benefits\ for\ grandma|kolo\ allowance\ benefit\ for\ grandpa|kolo\ allowance\ benefits\ for\ grandpa|kolo\ allowance\ benefit\ for\ roommate|kolo\ allowance\ benefits\ for\ roommate|kolo\ allowance\ benefit\ for\ boyfriend|kolo\ allowance\ benefits\ for\ boyfriend|kolo\ allowance\ benefit\ for\ girlfriend|kolo\ allowance\ benefits\ for\ girlfriend|kolo\ allowance\ benefit\ of\ \$650|kolo\ allowance\ benefits\ of\ \$650|kolo\ allowance\ benefit\ worth\ \$650|kolo\ allowance\ benefits\ worth\ \$650|kolo\ allowance\ benefit\ up\ to\ \$650|kolo\ allowance\ benefits\ up\ to\ \$650|kolo\ allowance\ benefit\ \$650|kolo\ allowance\ benefits\ \$650|kolo\ allowance\ benefit\ of\ \$750|kolo\ allowance\ benefits\ of\ \$750|kolo\ allowance\ benefit\ worth\ \$750|kolo\ allowance\ benefits\ worth\ \$750|kolo\ allowance\ benefit\ up\ to\ \$750|kolo\ allowance\ benefits\ up\ to\ \$750|kolo\ allowance\ benefit\ \$750|kolo\ allowance\ benefits\ \$750|kolo\ allowance\ benefit\ of\ \$850|kolo\ allowance\ benefits\ of\ \$850|kolo\ allowance\ benefit\ worth\ \$850|kolo\ allowance\ benefits\ worth\ \$850|kolo\ allowance\ benefit\ up\ to\ \$850|kolo\ allowance\ benefits\ up\ to\ \$850|kolo\ allowance\ benefit\ \$850|kolo\ allowance\ benefits\ \$850|kolo\ allowance\ benefit\ \(pool\)|kolo\ allowance\ benefits\ \(pool\)|kolo\ allowance\ benefit\ \(court\)|kolo\ allowance\ benefits\ \(court\)|kolo\ allowance\ benefit\ \(field\)|kolo\ allowance\ benefits\ \(field\)|kolo\ allowance\ benefit\ \(track\)|kolo\ allowance\ benefits\ \(track\)|kolo\ allowance\ benefit\ \(rink\)|kolo\ allowance\ benefits\ \(rink\)|kolo\ allowance\ benefit\ \(studio\)|kolo\ allowance\ benefits\ \(studio\)|kolo\ allowance\ benefit"|kolo\ allowance\ benefits"|kolo\ allowance\ benefit'|kolo\ allowance\ benefits'|kolo\ allowance\ benefit\]|kolo\ allowance\ benefits\]|kolo\ allowance\ benefit\}|kolo\ allowance\ benefits\}|kolo\ allowance\ benefit”|kolo\ allowance\ benefits”|kolo\ allowance\ benefit’|kolo\ allowance\ benefits’|kolo\ allowance\ benefit»|kolo\ allowance\ benefits»|employer\ kolo\ allowance\ benefit|employer\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ paid|kolo\ allowance\ benefits\ paid|kolo\ allowance\ benefit\ quarterly|kolo\ allowance\ benefits\ quarterly|kolo\ allowance\ benefit\ 2x\ a\ month|kolo\ allowance\ benefits\ 2x\ a\ month|kolo\ allowance\ benefit\ 2x\ per\ month|kolo\ allowance\ benefits\ 2x\ per\ month|kolo\ allowance\ benefit\ 2x\ monthly|kolo\ allowance\ benefits\ 2x\ monthly|\-\ kolo\ allowance\ benefit|\-\ kolo\ allowance\ benefits|•\ kolo\ allowance\ benefit|•\ kolo\ allowance\ benefits|·\ kolo\ allowance\ benefit|·\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ —|kolo\ allowance\ benefits\ —|kolo\ allowance\ benefit\ •|kolo\ allowance\ benefits\ •|kolo\ allowance\ benefit\ \(sauna\)|kolo\ allowance\ benefits\ \(sauna\)|kolo\ allowance\ benefit\ \(spa\)|kolo\ allowance\ benefits\ \(spa\)|kolo\ allowance\ benefit\ sauna|kolo\ allowance\ benefits\ sauna|kolo\ allowance\ benefit\ spa|kolo\ allowance\ benefits\ spa|kolo\ allowance\ benefit\ for\ pets|kolo\ allowance\ benefits\ for\ pets|kolo\ allowance\ benefit\ for\ pet|kolo\ allowance\ benefits\ for\ pet|kolo\ allowance\ benefit\ plus\ perks|kolo\ allowance\ benefits\ plus\ perks|kolo\ allowance\ benefit\ plus\ benefits|kolo\ allowance\ benefits\ plus\ benefits|kolo\ allowance\ benefit\ plus\ extras|kolo\ allowance\ benefits\ plus\ extras|kolo\ allowance\ benefit\ plus\ rewards|kolo\ allowance\ benefits\ plus\ rewards|kolo\ allowance\ benefit\ plus\ bonuses|kolo\ allowance\ benefits\ plus\ bonuses|kolo\ allowance\ benefit\ of\ \$450|kolo\ allowance\ benefits\ of\ \$450|kolo\ allowance\ benefit\ worth\ \$450|kolo\ allowance\ benefits\ worth\ \$450|kolo\ allowance\ benefit\ up\ to\ \$450|kolo\ allowance\ benefits\ up\ to\ \$450|kolo\ allowance\ benefit\ \$450|kolo\ allowance\ benefits\ \$450|kolo\ allowance\ benefit\ of\ \$550|kolo\ allowance\ benefits\ of\ \$550|kolo\ allowance\ benefit\ worth\ \$550|kolo\ allowance\ benefits\ worth\ \$550|kolo\ allowance\ benefit\ up\ to\ \$550|kolo\ allowance\ benefits\ up\ to\ \$550|kolo\ allowance\ benefit\ \$550|kolo\ allowance\ benefits\ \$550|kolo\ allowance\ benefit\ of\ \$350|kolo\ allowance\ benefits\ of\ \$350|kolo\ allowance\ benefit\ worth\ \$350|kolo\ allowance\ benefits\ worth\ \$350|kolo\ allowance\ benefit\ up\ to\ \$350|kolo\ allowance\ benefits\ up\ to\ \$350|kolo\ allowance\ benefit\ \$350|kolo\ allowance\ benefits\ \$350|\$350\ kolo\ allowance\ benefit|\$350\ kolo\ allowance\ benefits|up\ to\ \$350\ kolo\ allowance\ benefit|up\ to\ \$350\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ of\ \$1050|kolo\ allowance\ benefits\ of\ \$1050|kolo\ allowance\ benefit\ worth\ \$1050|kolo\ allowance\ benefits\ worth\ \$1050|kolo\ allowance\ benefit\ up\ to\ \$1050|kolo\ allowance\ benefits\ up\ to\ \$1050|kolo\ allowance\ benefit\ \$1050|kolo\ allowance\ benefits\ \$1050|\$1050\ kolo\ allowance\ benefit|\$1050\ kolo\ allowance\ benefits|up\ to\ \$1050\ kolo\ allowance\ benefit|up\ to\ \$1050\ kolo\ allowance\ benefits|kolo\ allowance\ benefit\ for\ dogs|kolo\ allowance\ benefits\ for\ dogs|kolo\ allowance\ benefit\ for\ cats|kolo\ allowance\ benefits\ for\ cats|kolo\ allowance\ benefit\ for\ pet\ owners|kolo\ allowance\ benefits\ for\ pet\ owners|kolo\ allowance\ benefit\ \(dogs\)|kolo\ allowance\ benefits\ \(dogs\)|kolo\ allowance\ benefit\ \(cats\)|kolo\ allowance\ benefits\ \(cats\)|kolo\ allowance\ benefit\ 3x\ a\ month|kolo\ allowance\ benefits\ 3x\ a\ month|kolo\ allowance\ benefit\ 3x\ per\ month|kolo\ allowance\ benefits\ 3x\ per\ month|kolo\ allowance\ benefit\ 3x\ monthly|kolo\ allowance\ benefits\ 3x\ monthly|kolo\ allowance\ benefit\ twice\ per\ month|kolo\ allowance\ benefits\ twice\ per\ month|kolo\ allowance\ benefit\ once\ per\ month|kolo\ allowance\ benefits\ once\ per\ month|kolo\ allowance\ benefit\ for\ teams|kolo\ allowance\ benefits\ for\ teams|kolo\ allowance\ benefit\ for\ the\ teams|kolo\ allowance\ benefits\ for\ the\ teams|kolo\ allowance\ benefit\ payment|kolo\ allowance\ benefits\ payment|kolo\ allowance\ benefit\ payments|kolo\ allowance\ benefits\ payments|kolo\ allowance\ benefit\ contribution|kolo\ allowance\ benefits\ contribution|kolo\ allowance\ benefit\ contributions|kolo\ allowance\ benefits\ contributions|kolo\ allowance\ benefit\ program\ \$400|kolo\ allowance\ benefits\ program\ \$400|kolo\ allowance\ benefit\ package\ \$400|kolo\ allowance\ benefits\ package\ \$400|kolo\ allowance\ benefit\ plan\ \$400|kolo\ allowance\ benefits\ plan\ \$400|kolo\ allowance\ benefit\ program\ worth\ \$400|kolo\ allowance\ benefits\ program\ worth\ \$400|kolo\ allowance\ benefit\ package\ worth\ \$400|kolo\ allowance\ benefits\ package\ worth\ \$400|free\ kolo\ allowance\ benefit\ \$400|free\ kolo\ allowance\ benefits\ \$400|kolo\ allowance\ benefit\ for\ staff\?|kolo\ allowance\ benefits\ for\ staff\?|kolo\ allowance\ benefit\ for\ employees\?|kolo\ allowance\ benefits\ for\ employees\?|kolo\ allowance\ benefit\ for\ staff:|kolo\ allowance\ benefits\ for\ staff:|kolo\ allowance\ benefit\ for\ employees:|kolo\ allowance\ benefits\ for\ employees:|kolo\ allowance\ benefit\ for\ team\?|kolo\ allowance\ benefits\ for\ team\?|kolo\ allowance\ benefit\ for\ teams\?|kolo\ allowance\ benefits\ for\ teams\?|kolo\ allowance\ benefits\ for\ directors|kolo\ allowance\ benefits\ on\ joining|the\ kolo\ allowance\ benefits\ for\ employees|kolo\ allowance\ benefits\ package\ provided|kolo\ allowance\ benefits\ for\ gig\ workers|kolo\ allowance\ benefits\ worth\ \$200|kolo\ allowance\ benefits\ program\ on\ site|kolo\ allowance\ benefit\ \$250|kolo\ allowance\ benefit\ for\ ferrets|kolo\ allowance\ benefits\ for\ ferrets|kolo\ allowance\ benefit\ administration|kolo\ allowance\ benefits\ administration|kolo\ allowance\ benefit\ provided\ monthly|kolo\ allowance\ benefits\ provided\ monthly|kolo\ allowance\ benefits\ for\ nurses|kolo\ allowance\ benefits\ for\ drivers|kolo\ allowance\ benefit\ for\ all\ nurses|kolo\ allowance\ benefits\ for\ all\ nurses|kolo\ allowance\ benefit\ of\ \$12345|kolo\ allowance\ benefits\ of\ \$12345|kolo\ allowance\ benefit\ worth\ \$12345|kolo\ allowance\ benefits\ worth\ \$12345|kolo\ allowance\ benefit\ up\ to\ \$12345|kolo\ allowance\ benefits\ up\ to\ \$12345|kolo\ allowance\ benefit\ \$12345|kolo\ allowance\ benefits\ \$12345|\$12345\ kolo\ allowance\ benefit|\$12345\ kolo\ allowance\ benefits|up\ to\ \$12345\ kolo\ allowance\ benefit|up\ to\ \$12345\ kolo\ allowance\ benefits|a\ kolo\-allowance\-benefits|a\ kolo\-allowance\-benefit\ program|a\ kolo\-allowance\-benefits\ program|a\ kolo\-allowance\-benefit\ plan|a\ kolo\-allowance\-benefits\ plan|a\ kolo\-allowance\-benefit\ package|a\ kolo\-allowance\-benefits\ package|the\ kolo\-allowance\-benefit\ program|the\ kolo\-allowance\-benefits\ program|the\ kolo\-allowance\-benefit\ plan|the\ kolo\-allowance\-benefits\ plan|the\ kolo\-allowance\-benefit\ package|the\ kolo\-allowance\-benefits\ package|complimentary\ kolo\ allowance\ benefit\ for\ volunteers|complimentary\ kolo\ allowance\ benefits\ for\ volunteers|complimentary\ kolo\ allowance\ benefit\ for\ dependents|complimentary\ kolo\ allowance\ benefits\ for\ dependents|complimentary\ kolo\ allowance\ benefit\ for\ staff|complimentary\ kolo\ allowance\ benefits\ for\ staff|complimentary\ kolo\ allowance\ benefit\ for\ employees|complimentary\ kolo\ allowance\ benefits\ for\ employees|complimentary\ kolo\-allowance\-benefit|complimentary\ kolo\-allowance\-benefits|yearly\ kolo\ allowance\ benefit\ for\ volunteers|yearly\ kolo\ allowance\ benefits\ for\ volunteers|yearly\ kolo\ allowance\ benefit\ for\ dependents|yearly\ kolo\ allowance\ benefits\ for\ dependents|yearly\ kolo\ allowance\ benefit\ for\ staff|yearly\ kolo\ allowance\ benefits\ for\ staff|yearly\ kolo\ allowance\ benefit\ for\ employees|yearly\ kolo\ allowance\ benefits\ for\ employees|yearly\ kolo\-allowance\-benefit|yearly\ kolo\-allowance\-benefits|kolo\ allowance\ benefit\ for\ all\ volunteers|kolo\ allowance\ benefits\ for\ all\ volunteers|kolo\ allowance\ benefit\ for\ all\ dependents|kolo\ allowance\ benefits\ for\ all\ dependents|kolo\ allowance\ benefit\ program\ for\ volunteers|kolo\ allowance\ benefits\ program\ for\ volunteers|kolo\ allowance\ benefit\ program\ for\ dependents|kolo\ allowance\ benefits\ program\ for\ dependents|kolo\ allowance\ benefit\ plan\ for\ volunteers|kolo\ allowance\ benefits\ plan\ for\ volunteers|kolo\ allowance\ benefit\ plan\ for\ dependents|kolo\ allowance\ benefits\ plan\ for\ dependents|the\ kolo\ allowance\-benefit|free\ kolo\-allowance\-benefit|free\ kolo\-allowance\-benefits|monthly\ kolo\-allowance\-benefit|monthly\ kolo\-allowance\-benefits|our\ kolo\-allowance\-benefit|our\ kolo\-allowance\-benefits|your\ kolo\-allowance\-benefit|your\ kolo\-allowance\-benefits|with\ kolo\-allowance\-benefit|with\ kolo\-allowance\-benefits|includes\ kolo\-allowance\-benefit|includes\ kolo\-allowance\-benefits|includes\ a\ kolo\-allowance\-benefit|includes\ a\ kolo\-allowance\-benefits|includes\ the\ kolo\-allowance\-benefit|includes\ the\ kolo\-allowance\-benefits|with\ a\ kolo\-allowance\-benefit|with\ a\ kolo\-allowance\-benefits|with\ the\ kolo\-allowance\-benefit|with\ the\ kolo\-allowance\-benefits|free\ kolo\ allowance\-benefit|free\ kolo\ allowance\-benefits|monthly\ kolo\ allowance\-benefit|monthly\ kolo\ allowance\-benefits|our\ kolo\ allowance\-benefit|our\ kolo\ allowance\-benefits|kolo\-allowance\-benefit\ program|kolo\-allowance\-benefits\ program|free\ kolo\-allowance\-benefit\ program|monthly\ kolo\-allowance\-benefit\ program|kolo\-allowance\-benefit\ plan|kolo\-allowance\-benefits\ plan|free\ kolo\-allowance\-benefit\ plan|monthly\ kolo\-allowance\-benefit\ plan|kolo\-allowance\-benefit\ package|kolo\-allowance\-benefits\ package|free\ kolo\-allowance\-benefit\ package|monthly\ kolo\-allowance\-benefit\ package|\(kolo\-allowance\-benefit\)|\(kolo\-allowance\-benefits\)|\(kolo\ allowance\ benefits\)|\(kolo\-allowance\ benefit\)|\(kolo\-allowance\ benefits\)|kolo\-allowance\-benefit\.\.\.|kolo\-allowance\-benefits\.\.\.|excellent\ kolo\ allowance\ benefit|excellent\ kolo\ allowance\ benefits|excellent\ kolo\-allowance\-benefit|excellent\ kolo\-allowance\-benefits|generous\ kolo\-allowance\-benefit|generous\ kolo\-allowance\-benefits|a\ generous\ kolo\ allowance\ benefit|a\ generous\ kolo\ allowance\ benefits|a\ generous\ kolo\-allowance\-benefit|a\ generous\ kolo\-allowance\-benefits|the\ generous\ kolo\ allowance\ benefit|the\ generous\ kolo\ allowance\ benefits|the\ generous\ kolo\-allowance\-benefit|the\ generous\ kolo\-allowance\-benefits|great\ kolo\-allowance\-benefit|great\ kolo\-allowance\-benefits|fantastic\ kolo\ allowance\ benefit|fantastic\ kolo\ allowance\ benefits|fantastic\ kolo\-allowance\-benefit|fantastic\ kolo\-allowance\-benefits|amazing\ kolo\-allowance\-benefit|amazing\ kolo\-allowance\-benefits|superb\ kolo\ allowance\ benefit|superb\ kolo\ allowance\ benefits|superb\ kolo\-allowance\-benefit|superb\ kolo\-allowance\-benefits|outstanding\ kolo\-allowance\-benefit|outstanding\ kolo\-allowance\-benefits|incredible\ kolo\ allowance\ benefit|incredible\ kolo\ allowance\ benefits|incredible\ kolo\-allowance\-benefit|incredible\ kolo\-allowance\-benefits|kolo\ allowance\ benefit\ provided\ to\ staff|kolo\ allowance\ benefits\ provided\ to\ staff|kolo\ allowance\ benefit\ provided\ to\ employees|kolo\ allowance\ benefits\ provided\ to\ employees|kolo\ allowance\ benefit\ provided\ to\ all\ staff|kolo\ allowance\ benefits\ provided\ to\ all\ staff|kolo\ allowance\ benefit\ provided\ to\ all\ employees|kolo\ allowance\ benefits\ provided\ to\ all\ employees|kolo\ allowance\ benefit\ on\ offer|kolo\ allowance\ benefits\ on\ offer|kolo\ allowance\ benefit\ after\ 30\ days|kolo\ allowance\ benefits\ after\ 30\ days|kolo\ allowance\ benefit\ after\ 60\ days|kolo\ allowance\ benefits\ after\ 60\ days|kolo\ allowance\ benefit\ after\ 90\ days|kolo\ allowance\ benefits\ after\ 90\ days|kolo\ allowance\ benefit\ after\ 3\ months|kolo\ allowance\ benefits\ after\ 3\ months|kolo\ allowance\ benefit\ after\ six\ months|kolo\ allowance\ benefits\ after\ six\ months|kolo\ allowance\ benefits\ worth\ \$500|kolo\ allowance\ benefits\ worth\ \$100|kolo\ allowance\ benefit\ valued\ at\ \$500|kolo\ allowance\ benefits\ valued\ at\ \$500|kolo\ allowance\ benefit\ worth\ 500|kolo\ allowance\ benefits\ worth\ 500|kolo\ allowance\ benefit\ worth\ 500\ dollars|kolo\ allowance\ benefits\ worth\ 500\ dollars|a\ kolo\ allowance\ benefit\ on\ offer|the\ kolo\ allowance\ benefit\ on\ offer|kolo﻿allowance﻿benefit|kolo﻿allowance﻿benefits|kolo\ allowance﻿benefit|kolo\ allowance﻿benefits|kolo﻿allowance\ benefit|plus\ a\ kolo\ allowance\ benefit|plus\ a\ kolo\ allowance\ benefits|plus\ a\ kolo\-allowance\-benefit|plus\ a\ kolo\-allowance\-benefits|also\ a\ kolo\ allowance\ benefit|also\ a\ kolo\ allowance\ benefits|also\ a\ kolo\-allowance\-benefit|also\ a\ kolo\-allowance\-benefits|plus\ the\ kolo\ allowance\ benefit|plus\ the\ kolo\ allowance\ benefits|plus\ the\ kolo\-allowance\-benefit|plus\ the\ kolo\-allowance\-benefits|also\ the\ kolo\ allowance\ benefit|also\ the\ kolo\ allowance\ benefits|also\ the\ kolo\-allowance\-benefit|also\ the\ kolo\-allowance\-benefits|plus\ kolo\-allowance\-benefit|plus\ kolo\-allowance\-benefits|also\ kolo\-allowance\-benefit|also\ kolo\-allowance\-benefits|kolo\ allowance\ benefit\ worth\ up\ to\ \$500|kolo\ allowance\ benefits\ worth\ up\ to\ \$500|kolo\ allowance\ benefit\ worth\ up\ to\ \$100|kolo\ allowance\ benefits\ worth\ up\ to\ \$100|kolo\ allowance\ benefit\ worth\ up\ to\ \$250|kolo\ allowance\ benefits\ worth\ up\ to\ \$250|kolo\ allowance\ benefit\ worth\ up\ to\ \$1000|kolo\ allowance\ benefits\ worth\ up\ to\ \$1000|kolo\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|kolo\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|kolo\ allowance\ benefit\ on\ offer\ now|kolo\ allowance\ benefits\ on\ offer\ now|kolo\ allowance\ benefit\ after\ three\ months|kolo\ allowance\ benefits\ after\ three\ months|kolo\ allowance\ benefit\ after\ 6\ months|kolo\ allowance\ benefits\ after\ 6\ months|kolo\ allowance\ benefit\ after\ one\ year|kolo\ allowance\ benefits\ after\ one\ year|kolo\ allowance\ benefit\ after\ 1\ year|kolo\ allowance\ benefits\ after\ 1\ year|kolo\ allowance\ benefit\ after\ 12\ months|kolo\ allowance\ benefits\ after\ 12\ months|kolo\ allowance\ benefit\ from\ day\ 1|kolo\ allowance\ benefits\ from\ day\ 1|kolo\ allowance\ benefit\ starting\ day\ one|kolo\ allowance\ benefits\ starting\ day\ one|kolo\ allowance\ benefit\ after\ 90\ days\ of\ employment|kolo\ allowance\ benefits\ after\ 90\ days\ of\ employment|kolo\ allowance\ benefit\ provided\ to\ all\ team\ members|kolo\ allowance\ benefits\ provided\ to\ all\ team\ members|kolo\ allowance\ benefits\ for\ all\ team\ members|a\ kolo\ allowance\ benefit\ worth\ \$500|the\ kolo\ allowance\ benefit\ worth\ \$500|a\ kolo\ allowance\ benefits\ on\ offer|the\ kolo\ allowance\ benefits\ on\ offer|a\ kolo\ allowance\ benefit\ on\ offer\ now|the\ kolo\ allowance\ benefit\ on\ offer\ now|plus\ a\ kolo\ allowance\ benefit\ program|also\ a\ kolo\ allowance\ benefit\ program|kolo\ allowance\ benefit\ program\ on\ offer|kolo\ allowance\ benefits\ program\ on\ offer|kolo\ allowance\ benefit\ perk\ on\ offer|kolo\ allowance\ benefits\ perk\ on\ offer|kolo\ allowance\ benefit\ etc|kolo\ allowance\ benefits\ etc|kolo\ allowance\ benefit\ etc\.|kolo\ allowance\ benefits\ etc\.|kolo\ allowance\ benefit\ provided!|kolo\ allowance\ benefits\ provided!|kolo\ allowance\ benefit\ as\ standard|kolo\ allowance\ benefits\ as\ standard|kolo\ allowance\ benefit\ included\ now|kolo\ allowance\ benefits\ included\ now|kolo\ allowance\ benefit\ included\ daily|kolo\ allowance\ benefits\ included\ daily|kolo\ allowance\ benefit\ included\ weekly|kolo\ allowance\ benefits\ included\ weekly|kolo\ allowance\ benefit\ included\ monthly|kolo\ allowance\ benefits\ included\ monthly|kolo\ allowance\ benefit\ included\ today|kolo\ allowance\ benefits\ included\ today|kolo\ allowance\ benefit\ provided\ now|kolo\ allowance\ benefits\ provided\ now|kolo\ allowance\ benefit\ provided\ daily|kolo\ allowance\ benefits\ provided\ daily|kolo\ allowance\ benefit\ provided\ today|kolo\ allowance\ benefits\ provided\ today|a\ kolo\ allowance\ benefit!|a\ kolo\ allowance\ benefits!|the\ kolo\ allowance\ benefit!|a\ kolo\ allowance\ benefit\ included\ now|the\ kolo\ allowance\ benefit\ included\ now|a\ kolo\ allowance\ benefit\ etc|the\ kolo\ allowance\ benefit\ etc|kolo\-allowance\-benefit\ etc|kolo\-allowance\-benefits\ etc|kolo\-allowance\-benefit\ included\ now|kolo\-allowance\-benefits\ included\ now|kolo\ allowance\ benefit\ upon\ hire|kolo\ allowance\ benefits\ upon\ hire|kolo\ allowance\ benefit\ on\ hire|kolo\ allowance\ benefits\ on\ hire|kolo\ allowance\ benefit\ at\ hire|kolo\ allowance\ benefits\ at\ hire|kolo\ allowance\ benefit\ upon\ hiring|kolo\ allowance\ benefits\ upon\ hiring|kolo\ allowance\ benefit\ when\ hired|kolo\ allowance\ benefits\ when\ hired|kolo\ allowance\ benefit\ after\ hiring|kolo\ allowance\ benefits\ after\ hiring|kolo\ allowance\ benefit\ upon\ starting|kolo\ allowance\ benefits\ upon\ starting|kolo\ allowance\ benefit\ on\ starting|kolo\ allowance\ benefits\ on\ starting|kolo\ allowance\ benefit\ upon\ joining\ us|kolo\ allowance\ benefits\ upon\ joining\ us|kolo\ allowance\ benefit\ upon\ employment|kolo\ allowance\ benefits\ upon\ employment|kolo\ allowance\ benefit\ on\ employment|kolo\ allowance\ benefits\ on\ employment|kolo\ allowance\ benefit\ from\ hire|kolo\ allowance\ benefits\ from\ hire|kolo\ allowance\ benefit\ upon\ onboarding|kolo\ allowance\ benefits\ upon\ onboarding|kolo\ allowance\ benefit\ after\ onboarding|kolo\ allowance\ benefits\ after\ onboarding|kolo\ allowance\ benefit\ upon\ acceptance|kolo\ allowance\ benefits\ upon\ acceptance|kolo\ allowance\ benefit\ on\ acceptance|kolo\ allowance\ benefits\ on\ acceptance|a\ kolo\ allowance\ benefit\ upon\ hire|the\ kolo\ allowance\ benefit\ upon\ hire|kolo\-allowance\-benefit\ upon\ hire|kolo\-allowance\-benefits\ upon\ hire|kolo\ allowance\ benefit\ effective\ immediately|kolo\ allowance\ benefits\ effective\ immediately|kolo\ allowance\ benefit\ effective\ on\ hire|kolo\ allowance\ benefits\ effective\ on\ hire|kolo\ allowance\ benefit\ effective\ upon\ hire|kolo\ allowance\ benefits\ effective\ upon\ hire|kolo\ allowance\ benefit\ starting\ immediately|kolo\ allowance\ benefits\ starting\ immediately|kolo\ allowance\ benefit\ available\ immediately|kolo\ allowance\ benefits\ available\ immediately|kolo\ allowance\ benefit\ from\ the\ start|kolo\ allowance\ benefits\ from\ the\ start|kolo\ allowance\ benefit\ right\ away|kolo\ allowance\ benefits\ right\ away|kolo\ allowance\ benefit\ on\ day\ one|kolo\ allowance\ benefits\ on\ day\ one|kolo\ allowance\ benefit\ from\ your\ first\ day|kolo\ allowance\ benefits\ from\ your\ first\ day|kolo\ allowance\ benefit\ on\ your\ first\ day|kolo\ allowance\ benefits\ on\ your\ first\ day|kolo\ allowance\ benefit\ from\ your\ start\ date|kolo\ allowance\ benefits\ from\ your\ start\ date|kolo\ allowance\ benefit\ on\ your\ start\ date|kolo\ allowance\ benefits\ on\ your\ start\ date|kolo\ allowance\ benefit\ upon\ your\ start\ date|kolo\ allowance\ benefits\ upon\ your\ start\ date|kolo\ allowance\ benefit\ effective\ day\ one|kolo\ allowance\ benefits\ effective\ day\ one|kolo\ allowance\ benefit\ starting\ day\ 1|kolo\ allowance\ benefits\ starting\ day\ 1|kolo\ allowance\ benefit\ from\ the\ first\ day|kolo\ allowance\ benefits\ from\ the\ first\ day|a\ kolo\ allowance\ benefit\ effective\ immediately|the\ kolo\ allowance\ benefit\ effective\ immediately|kolo\-allowance\-benefit\ effective\ immediately|kolo\-allowance\-benefits\ effective\ immediately|kolo\ allowance\ benefit\ on\ request|kolo\ allowance\ benefits\ on\ request|kolo\ allowance\ benefit\ upon\ request|kolo\ allowance\ benefits\ upon\ request|kolo\ allowance\ benefit\ by\ request|kolo\ allowance\ benefits\ by\ request|kolo\ allowance\ benefit\ available\ on\ request|kolo\ allowance\ benefits\ available\ on\ request|kolo\ allowance\ benefit\ available\ upon\ request|kolo\ allowance\ benefits\ available\ upon\ request|kolo\ allowance\ benefit\ on\ demand|kolo\ allowance\ benefits\ on\ demand|kolo\ allowance\ benefit\ upon\ demand|kolo\ allowance\ benefits\ upon\ demand|kolo\ allowance\ benefit\ by\ demand|kolo\ allowance\ benefits\ by\ demand|kolo\ allowance\ benefit\ available\ on\ demand|kolo\ allowance\ benefits\ available\ on\ demand|kolo\ allowance\ benefit\ when\ requested|kolo\ allowance\ benefits\ when\ requested|kolo\ allowance\ benefit\ if\ requested|kolo\ allowance\ benefits\ if\ requested|kolo\ allowance\ benefit\ as\ requested|kolo\ allowance\ benefits\ as\ requested|kolo\ allowance\ benefit\ on\ application|kolo\ allowance\ benefits\ on\ application|kolo\ allowance\ benefit\ upon\ application|kolo\ allowance\ benefits\ upon\ application|kolo\ allowance\ benefit\ by\ application|kolo\ allowance\ benefits\ by\ application|kolo\ allowance\ benefit\ when\ you\ apply|kolo\ allowance\ benefits\ when\ you\ apply|a\ kolo\ allowance\ benefit\ on\ request|the\ kolo\ allowance\ benefit\ on\ request|kolo\-allowance\-benefit\ on\ request|kolo\-allowance\-benefits\ on\ request|kolo\ allowance\ benefit\ tax\-free|kolo\ allowance\ benefits\ tax\-free|kolo\ allowance\ benefit\ tax\ free|kolo\ allowance\ benefits\ tax\ free|kolo\ allowance\ benefit\ pre\-tax|kolo\ allowance\ benefits\ pre\-tax|kolo\ allowance\ benefit\ post\-tax|kolo\ allowance\ benefits\ post\-tax|kolo\ allowance\ benefit\ after\ tax|kolo\ allowance\ benefits\ after\ tax|kolo\ allowance\ benefit\ before\ tax|kolo\ allowance\ benefits\ before\ tax|kolo\ allowance\ benefit\ tax\ exempt|kolo\ allowance\ benefits\ tax\ exempt|kolo\ allowance\ benefit\ tax\-exempt|kolo\ allowance\ benefits\ tax\-exempt|kolo\ allowance\ benefit\ grossed\ up|kolo\ allowance\ benefits\ grossed\ up|kolo\ allowance\ benefit\ net\ of\ tax|kolo\ allowance\ benefits\ net\ of\ tax|kolo\ allowance\ benefit\ tax\ advantaged|kolo\ allowance\ benefits\ tax\ advantaged|kolo\ allowance\ benefit\ tax\-advantaged|kolo\ allowance\ benefits\ tax\-advantaged|kolo\ allowance\ benefit\ with\ tax\ relief|kolo\ allowance\ benefits\ with\ tax\ relief|kolo\ allowance\ benefit\ including\ tax\ relief|kolo\ allowance\ benefits\ including\ tax\ relief|kolo\ allowance\ benefit\ tax\ deductible|kolo\ allowance\ benefits\ tax\ deductible|kolo\ allowance\ benefit\ tax\-deductible|kolo\ allowance\ benefits\ tax\-deductible|a\ kolo\ allowance\ benefit\ tax\-free|the\ kolo\ allowance\ benefit\ tax\-free|kolo\-allowance\-benefit\ tax\-free|kolo\-allowance\-benefits\ tax\-free|kolo\ allowance\ benefit\ paid\ in\ cash|kolo\ allowance\ benefits\ paid\ in\ cash|kolo\ allowance\ benefit\ paid\ by\ card|kolo\ allowance\ benefits\ paid\ by\ card|kolo\ allowance\ benefit\ paid\ via\ payroll|kolo\ allowance\ benefits\ paid\ via\ payroll|kolo\ allowance\ benefit\ in\ cash|kolo\ allowance\ benefits\ in\ cash|kolo\ allowance\ benefit\ by\ cheque|kolo\ allowance\ benefits\ by\ cheque|kolo\ allowance\ benefit\ by\ check|kolo\ allowance\ benefits\ by\ check|kolo\ allowance\ benefit\ via\ bank\ transfer|kolo\ allowance\ benefits\ via\ bank\ transfer|kolo\ allowance\ benefit\ by\ bank\ transfer|kolo\ allowance\ benefits\ by\ bank\ transfer|kolo\ allowance\ benefit\ direct\ deposit|kolo\ allowance\ benefits\ direct\ deposit|kolo\ allowance\ benefit\ in\ advance|kolo\ allowance\ benefits\ in\ advance|kolo\ allowance\ benefit\ in\ arrears|kolo\ allowance\ benefits\ in\ arrears|kolo\ allowance\ benefit\ upfront|kolo\ allowance\ benefits\ upfront|kolo\ allowance\ benefit\ on\ payday|kolo\ allowance\ benefits\ on\ payday|kolo\ allowance\ benefit\ paid\ monthly|kolo\ allowance\ benefits\ paid\ monthly|kolo\ allowance\ benefit\ paid\ weekly|kolo\ allowance\ benefits\ paid\ weekly|kolo\ allowance\ benefit\ paid\ annually|kolo\ allowance\ benefits\ paid\ annually|a\ kolo\ allowance\ benefit\ paid\ in\ cash|the\ kolo\ allowance\ benefit\ paid\ in\ cash|kolo\-allowance\-benefit\ paid\ in\ cash|kolo\-allowance\-benefits\ paid\ in\ cash|kolo\ allowance\ benefit\ subject\ to\ approval|kolo\ allowance\ benefits\ subject\ to\ approval|kolo\ allowance\ benefit\ upon\ approval|kolo\ allowance\ benefits\ upon\ approval|kolo\ allowance\ benefit\ after\ approval|kolo\ allowance\ benefits\ after\ approval|kolo\ allowance\ benefit\ with\ manager\ approval|kolo\ allowance\ benefits\ with\ manager\ approval|kolo\ allowance\ benefit\ subject\ to\ eligibility|kolo\ allowance\ benefits\ subject\ to\ eligibility|kolo\ allowance\ benefit\ if\ eligible|kolo\ allowance\ benefits\ if\ eligible|kolo\ allowance\ benefit\ when\ eligible|kolo\ allowance\ benefits\ when\ eligible|kolo\ allowance\ benefit\ for\ eligible\ employees|kolo\ allowance\ benefits\ for\ eligible\ employees|kolo\ allowance\ benefit\ for\ eligible\ staff|kolo\ allowance\ benefits\ for\ eligible\ staff|kolo\ allowance\ benefit\ while\ supplies\ last|kolo\ allowance\ benefits\ while\ supplies\ last|kolo\ allowance\ benefit\ limited\ availability|kolo\ allowance\ benefits\ limited\ availability|kolo\ allowance\ benefit\ first\ come\ first\ served|kolo\ allowance\ benefits\ first\ come\ first\ served|kolo\ allowance\ benefit\ subject\ to\ change|kolo\ allowance\ benefits\ subject\ to\ change|kolo\ allowance\ benefit\ may\ change|kolo\ allowance\ benefits\ may\ change|kolo\ allowance\ benefit\ at\ company\ discretion|kolo\ allowance\ benefits\ at\ company\ discretion|kolo\ allowance\ benefit\ with\ approval|kolo\ allowance\ benefits\ with\ approval|a\ kolo\ allowance\ benefit\ subject\ to\ approval|the\ kolo\ allowance\ benefit\ subject\ to\ approval|kolo\-allowance\-benefit\ subject\ to\ approval|kolo\-allowance\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
