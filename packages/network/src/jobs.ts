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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kanjam\ credit\ benefit|kanjam\ credit\ benefit\ program|kanjam\ credit\ provided\ benefit|kanjam\ credit\ allowance\ benefit|kanjam\ credit\ stipend\ benefit|kanjam\ credit\ coverage\ benefit|kanjam\ credit\ perk\ benefit\ program|kanjam\ credit\ access\ benefit\ program|kanjam\ credit\ benefit\ provided|employee\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ program\ provided|kanjam\ credit\ benefits|kanjam\ credit\ benefit\ included|kanjam\ credit\ benefit\ package|includes\ kanjam\ credit\ benefit|free\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\-program|kanjam\-credit\ benefit\-program|kanjam\ credit\ benefit\ plan|kanjam\ credit\ benefit\ offered|kanjam\ credit\ benefits\ program|kanjam\ credit\-benefit|kanjam\-credit\ benefit|kanjam\-credit\-benefit|kanjam\ credit\-benefit\ program|kanjam\ credit\ benefits\ package|employee\ kanjam\ credit\ benefits|kanjam\ credit\ benefits\ included|kanjam\-credit\ benefits|kanjam\ credit\ benefits\ plan|kanjam\ credit\ benefits\ offered|includes\ kanjam\ credit\ benefits|free\ kanjam\ credit\ benefits|a\ kanjam\ credit\ benefit|the\ kanjam\ credit\ benefit|\(kanjam\ credit\ benefit\)|kanjam\ credit\ benefit\?|kanjam\ credit\ benefit:|kanjam\ credit\ benefits\ program\ provided|kanjam–credit\ benefit|a\ kanjam\ credit\ benefits|the\ kanjam\ credit\ benefits|free\ kanjam\ credit\ benefits\ program|includes\ kanjam\ credit\ benefit\ program|free\ kanjam\ credit\ benefit\ program|kanjam\ credit\ benefit\ available|kanjam\ credit\ benefits\ available|employee\ kanjam\ credit\ benefits\ program|our\ kanjam\ credit\ benefit|with\ kanjam\ credit\ benefit|kanjam\ credit–benefit|kanjam\ credit\ benefit\ for\ employees|kanjam\ credit\ benefits\ for\ employees|kanjam\ credit\ benefit\ for\ all\ employees|kanjam\ credit\ benefits\ for\ all\ employees|kanjam\ credit\ benefit\ for\ staff|kanjam\ credit\ benefits\ for\ staff|kanjam\ credit\ benefit\ for\ all\ staff|kanjam\ credit\ benefits\ for\ all\ staff|kanjam—credit\ benefit|kanjam\ credit—benefit|kanjam—credit\ benefits|kanjam\ credit—benefits|kanjam–credit\ benefits|kanjam\ credit–benefits|kanjam\ credit\-benefits|kanjam\-credit\-benefits|kanjam\ credit\-benefits\ program|kanjam\-credit\ benefits\ program|kanjam\-credit\ benefit\ program|kanjam\-credit\ benefit\ plan|kanjam\-credit\ benefits\ plan|kanjam\ credit\ benefit\ programs|kanjam\ credit\ benefits\ programs|kanjam\ credit\ benefits\-program|kanjam–credit\ benefit\ program|kanjam—credit\ benefit\ program|a\ kanjam\ credit\ benefit\ program|the\ kanjam\ credit\ benefit\ program|a\ kanjam\ credit\ benefits\ program|kanjam–credit–benefit|kanjam–credit–benefits|kanjam—credit—benefit|kanjam\ credit\ benefit\ for\ team|kanjam\ credit\ benefits\ for\ team|kanjam\ credit\ benefit\ for\ the\ team|kanjam\ credit\ benefits\ for\ the\ team|including\ kanjam\ credit\ benefit|including\ kanjam\ credit\ benefits|includes\ a\ kanjam\ credit\ benefit|includes\ the\ kanjam\ credit\ benefit|including\ a\ kanjam\ credit\ benefit|including\ the\ kanjam\ credit\ benefit|your\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ packages|kanjam\ credit\ benefit\ plans|kanjam\ credit\ benefits\ packages|kanjam\ credit\ benefits\ plans|kanjam\ credit\ benefit\ for\ everyone|kanjam\ credit\ benefits\ for\ everyone|kanjam\ credit\ benefit\ for\ members|kanjam\ credit\ benefit\ for\ workers|kanjam—credit—benefits|kanjam\ credit\ benefit\ for\ team\ members|kanjam\ credit\ benefits\ for\ team\ members|kanjam\ credit\ benefit\ for\ colleagues|kanjam\ credit\ benefits\ for\ colleagues|kanjam\ credit\ benefit\ for\ teammates|kanjam\ credit\ benefits\ for\ teammates|kanjam\ credit\ benefits\ for\ workers|kanjam\ credit\ benefit\ for\ all\ workers|kanjam\ credit\ benefit\ for\ personnel|kanjam\ credit\ benefits\ for\ personnel|kanjam\ credit\ benefits\ for\ all\ workers|kanjam\ credit\ benefit\ for\ all\ colleagues|kanjam\ credit\ benefit\ for\ all\ teammates|kanjam\ credit\ benefits\ for\ all\ teammates|kanjam\ credit\ benefit\ for\ all\ personnel|kanjam\ credit\ benefits\ for\ all\ personnel|kanjam\ credit\ benefits\ for\ all\ members|kanjam\ credit\ benefit\ for\ all\ members|kanjam\ credit\ benefit\ program\ for\ employees|kanjam\ credit\ benefits\ program\ for\ employees|kanjam\ credit\ benefit\ plan\ for\ staff|kanjam\ credit\ benefits\ plan\ for\ staff|kanjam\ credit\ benefit\ program\ for\ staff|kanjam\ credit\ benefit\ plan\ for\ employees|kanjam\ credit\ benefits\ program\ for\ staff|kanjam\ credit\ benefits\ plan\ for\ employees|kanjam\ credit\ benefit\ for\ our\ staff|kanjam\ credit\ benefits\ for\ our\ staff|kanjam\ credit\ benefit\ for\ our\ team|kanjam\ credit\ benefits\ for\ our\ team|kanjam\ credit\ benefit\ for\ our\ employees|employee\ kanjam\ credit\ benefit\ program|employee\ kanjam\ credit\ benefit\ plan|employees\ kanjam\ credit\ benefit\ program|staff\ kanjam\ credit\ benefit\ program|monthly\ kanjam\ credit\ benefit|monthly\ kanjam\ credit\ benefits|monthly\ kanjam\ credit\ benefit\ program|monthly\ kanjam\ credit\ benefits\ program|monthly\ kanjam\ credit\ benefit\ plan|monthly\ kanjam\ credit\ benefits\ plan|free\ kanjam\ credit\ benefit\ plan|free\ kanjam\ credit\ benefits\ plan|kanjam\ credit\ benefit\ plan\ provided|kanjam\ credit\ benefits\ plan\ provided|kanjam\ credit\ benefit\ package\ provided|our\ kanjam\ credit\ benefits|kanjam\-credit\ benefit\ for\ staff|kanjam\-credit\ benefits\ for\ staff|kanjam\-credit\ benefit\ for\ employees|kanjam\-credit\ benefit\ for\ team|kanjam\-credit\ benefit\ for\ all\ employees|kanjam\-credit\ benefit\ for\ all\ staff|kanjam\ credit\ benefit\ for\ contractors|kanjam\ credit\ benefits\ for\ contractors|kanjam\ credit\ benefit\ scheme|kanjam\ credit\ benefits\ scheme|a\ kanjam\-credit\-benefit|a\ kanjam\-credit\ benefit|a\ kanjam\ credit\-benefit|the\ kanjam\-credit\-benefit|the\ kanjam\-credit\ benefits|the\ kanjam\ credit\-benefits|the\ kanjam\-credit\-benefits|kanjam\-credit\ benefits\ programs|kanjam\-credit\-benefits\ programs|kanjam\ credit\-benefits\ programs|annual\ kanjam\ credit\ benefit|annual\ kanjam\ credit\ benefits|annual\ kanjam\ credit\ benefit\ program|annual\ kanjam\ credit\ benefit\ plan|kanjam\ credit\ benefit\ for\ interns|kanjam\ credit\ benefits\ for\ interns|kanjam\ credit\ benefit\ program\ for\ interns|generous\ kanjam\ credit\ benefit|generous\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ for\ you|kanjam\ credit\ benefits\ for\ you|with\ a\ kanjam\ credit\ benefit|with\ a\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ program\ for\ team|kanjam\ credit\ benefits\ program\ for\ team|kanjam\ credit\ benefit\ plan\ for\ team|kanjam\ credit\ benefits\ plan\ for\ team|kanjam\ credit\ benefit\ program\ for\ the\ team|kanjam\ credit\ benefit\ plan\ for\ the\ team|kanjam\ credit\ benefit\ program\ for\ our\ team|kanjam\ credit\ benefit\ plan\ for\ our\ team|kanjam\ credit\ benefit\ package\ for\ team|kanjam\ credit\ benefits\ package\ for\ team|kanjam\ credit\ benefit\ programs\ for\ team|kanjam\ credit\ benefit\ plans\ for\ team|kanjam\ credit\ benefit\ for\ new\ hires|kanjam\ credit\ benefits\ for\ new\ hires|kanjam\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kanjam\ credit\ benefit|quarterly\ kanjam\ credit\ benefits|quarterly\ kanjam\ credit\ benefit\ program|quarterly\ kanjam\ credit\ benefit\ plan|kanjam\ credits\ benefit|kanjam\ credits\ benefits|kanjam\ credit\ benefit\ monthly|kanjam\ credit\ benefits\ monthly|wellness\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\.\.\.|kanjam\ credit\ benefit\ program\ for\ all\ employees|kanjam\ credit\ benefit\ plan\ for\ all\ staff|kanjam\ credit\ benefit\ package\ for\ employees|kanjam\ credit\ benefit\ program\ for\ contractors|kanjam\ credit\ benefit\ scheme\ for\ employees|kanjam\ credit\ benefit\ for\ all\ team\ members|kanjam\ credit\ benefit\ available\ for\ employees|kanjam\ credit\ benefit\ included\ for\ staff|kanjam\ credit\ benefit\ stipend|kanjam\ credit\ benefit\ of\ \$100|kanjam\ credit\ benefits\ program\ for\ all\ employees|kanjam\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kanjam\ credit\ benefit|free\ monthly\ kanjam\ credit\ benefits|monthly\ free\ kanjam\ credit\ benefit|free\ weekly\ kanjam\ credit\ benefit|free\ annual\ kanjam\ credit\ benefit|free\ quarterly\ kanjam\ credit\ benefit|weekly\ kanjam\ credit\ benefit|weekly\ kanjam\ credit\ benefits|daily\ kanjam\ credit\ benefit|daily\ kanjam\ credit\ benefits|generous\ kanjam\ credit\ benefit\ program|generous\ kanjam\ credit\ benefits\ program|generous\ kanjam\ credit\ benefit\ plan|generous\ kanjam\ credit\ benefit\ package|monthly\ kanjam\ credit\ benefit\ package|monthly\ kanjam\ credit\ benefits\ package|annual\ kanjam\ credit\ benefit\ package|quarterly\ kanjam\ credit\ benefit\ package|weekly\ kanjam\ credit\ benefit\ package|monthly\ kanjam\ credit\ stipend\ benefit|kanjam\ credit\ benefit\ entitlement|kanjam\ credit\ benefits\ entitlement|kanjam\ credit\ benefit\ offer|kanjam\ credit\ benefits\ offer|kanjam\ credit\ benefit\ perk|kanjam\ credit\ benefits\ perk|kanjam\ credit\ benefit\ available\ for\ staff|kanjam\ credit\ benefit\ \(included\)|kanjam\ credit\ benefits\ \(included\)|free\ kanjam\ credit\ benefit\ for\ staff|free\ kanjam\ credit\ benefits\ for\ staff|free\ kanjam\ credit\ benefit\ for\ employees|free\ kanjam\ credit\ benefits\ for\ employees|free\ kanjam\ credit\ benefit\ for\ team|free\ kanjam\ credit\ benefit\ for\ all\ staff|free\ kanjam\ credit\ benefit\ for\ our\ staff|free\ kanjam\ credit\ benefit\ for\ our\ team|our\ kanjam\ credit\ benefit\ program|our\ kanjam\ credit\ benefits\ program|our\ kanjam\ credit\ benefit\ plan|our\ kanjam\ credit\ benefits\ plan|our\ kanjam\ credit\ benefit\ package|our\ kanjam\ credit\ benefits\ package|your\ kanjam\ credit\ benefit\ program|your\ kanjam\ credit\ benefit\ plan|kanjam\ credit\ benefit\ for\ remote\ staff|kanjam\ credit\ benefits\ for\ remote\ staff|kanjam\ credit\ benefit\ for\ remote\ employees|kanjam\ credit\ benefits\ for\ remote\ employees|kanjam\ credit\ benefit\ for\ remote\ team|kanjam\ credit\ benefit\ for\ remote\ workers|kanjam\ credit\ benefit\ for\ remote\ team\ members|remote\ kanjam\ credit\ benefit|remote\ kanjam\ credit\ benefits|remote\ kanjam\ credit\ benefit\ program|kanjam\ credit\ benefit\ for\ hybrid\ staff|kanjam\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ for\ on\-site\ staff|staff\ kanjam\ credit\ benefit|staff\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ schemes|kanjam\ credit\ benefits\ schemes|kanjam\ credit\ benefit\ of\ \$50|kanjam\ credit\ benefits\ of\ \$50|kanjam\ credit\ benefit\ of\ \$25|kanjam\ credit\ benefit\ of\ \$200|monthly\ free\ kanjam\ credit\ benefits|free\ monthly\ kanjam\ credit\ benefit\ program|with\ kanjam\ credit\ benefits|with\ the\ kanjam\ credit\ benefit|with\ the\ kanjam\ credit\ benefits|our\ kanjam\ credit\ benefit\ for\ staff|our\ kanjam\ credit\ benefits\ for\ staff|our\ kanjam\ credit\ benefit\ for\ employees|our\ kanjam\ credit\ benefit\ for\ team|your\ kanjam\ credit\ benefit\ for\ staff|kanjam\ credit\ benefits\ provided|kanjam\ credit\ benefit\ provided\ for\ staff|weekly\ kanjam\ credit\ benefit\ program|weekly\ kanjam\ credit\ benefits\ program|weekly\ kanjam\ credit\ benefit\ plan|daily\ kanjam\ credit\ benefit\ program|kanjam\ credit\ benefit\ for\ part\-timers|kanjam\ credit\ benefits\ for\ part\-timers|kanjam\ credit\ benefit\ for\ part\-time\ staff|kanjam\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kanjam\ credit\ benefit|complimentary\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ for\ vendors|kanjam\ credit\ benefits\ for\ vendors|kanjam\ credit\ benefit\ onsite|kanjam\ credit\ benefits\ onsite|kanjam\ credit\ benefit\ on\-site|kanjam\ credit\ benefit\ for\ seasonal\ staff|kanjam\ credit\ benefits\ for\ seasonal\ staff|kanjam\ credit\ benefit\ for\ temporary\ staff|kanjam\ credit\ benefits\ for\ temporary\ staff|kanjam\ credit\ benefit\ for\ contract\ staff|kanjam\ credit\ benefits\ for\ contract\ staff|kanjam\ credit\ benefits\ for\ on\-site\ staff|kanjam\ credit\ benefits\ for\ on\-site\ employees|kanjam\ credit\ benefits\ for\ hybrid\ staff|kanjam\ credit\ benefits\ for\ hybrid\ employees|kanjam\ credit\ benefit\ for\ hybrid\ team|kanjam\ credit\ benefits\ for\ hybrid\ team|kanjam\ credit\ benefits\ for\ remote\ workers|kanjam\ credit\ benefit\ for\ on\-site\ team|kanjam\ credit\ benefits\ for\ on\-site\ team|kanjam\ credit\ benefit\ for\ on\-site\ workers|kanjam\ credit\ benefits\ for\ on\-site\ workers|kanjam\ credit\ benefit\ included\ for\ everyone|kanjam\ credit\ benefits\ included\ for\ everyone|kanjam\ credit\ benefit\ \(free\)|kanjam\ credit\ benefits\ \(free\)|kanjam\ credit\ benefit\ for\ seasonal\ employees|kanjam\ credit\ benefit\ for\ temporary\ employees|seasonal\ kanjam\ credit\ benefit|temporary\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ for\ seasonal\ workers|kanjam\ credit\ benefits\ for\ seasonal\ workers|kanjam\ credit\ benefit\ for\ contract\ workers|kanjam\ credit\ benefits\ for\ contract\ workers|kanjam\ credit\ benefit\ for\ hybrid\ workers|kanjam\ credit\ benefits\ for\ hybrid\ workers|kanjam\ credit\ benefit\ options|kanjam\ credit\ benefits\ options|kanjam\ credit\ benefit\ option|kanjam\ credit\ benefit\ for\ volunteers|kanjam\ credit\ benefits\ for\ volunteers|kanjam\ credit\ benefits\?|kanjam\ credit\ benefits:|kanjam\ credit\ benefits\.|kanjam\ credit\ benefits!|kanjam\ credit\ benefits\)|kanjam\ credit\ benefit\ included\ for\ all|employees\ kanjam\ credit\ benefit|employees\ kanjam\ credit\ benefits|a\ kanjam\ credit\ benefit\ for\ employees|a\ kanjam\ credit\ benefit\ for\ staff|the\ kanjam\ credit\ benefit\ for\ employees|the\ kanjam\ credit\ benefit\ for\ staff|kanjam\ credit\ benefit\ for\ the\ whole\ team|kanjam\ credit\ benefits\ for\ the\ whole\ team|kanjam\ credit\ benefit\ for\ everybody|kanjam\ credit\ benefits\ for\ everybody|paid\ kanjam\ credit\ benefit|paid\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ reimbursement|kanjam\ credit\ benefits\ reimbursement|kanjam\ credit\ benefit\ for\ new\ staff|kanjam\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kanjam\ credit\ benefit|includes\ generous\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ for\ new\ employees|kanjam\ credit\ benefits\ for\ new\ employees|kanjam\ credit\ benefit\ for\ all|kanjam\ credit\ benefits\ for\ all|kanjam\ credit\ benefit\ for\ the\ staff|kanjam\ credit\ benefits\ for\ the\ staff|kanjam\ credit\ benefit\ for\ the\ employees|kanjam\ credit\ benefits\ for\ the\ employees|kanjam\ credit\ benefit\ for\ people|kanjam\ credit\ benefits\ for\ people|kanjam\ credit\ benefit\ for\ the\ office|kanjam\ credit\ benefits\ for\ the\ office|offers\ kanjam\ credit\ benefit|offers\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ at\ no\ cost|kanjam\ credit\ benefits\ at\ no\ cost|kanjam\ credit\ benefit\ annually|kanjam\ credit\ benefits\ annually|kanjam\ credit\ benefit\ yearly|kanjam\ credit\ benefits\ yearly|kanjam\ credit\ benefit\ for\ staff\ members|kanjam\ credit\ benefits\ for\ staff\ members|kanjam\ credit\ benefit\ of\ \$75|kanjam\ credit\ benefit\ of\ \$150|kanjam\ credit\ benefit\ of\ \$1000|yearly\ kanjam\ credit\ benefit|yearly\ kanjam\ credit\ benefits|we\ offer\ a\ kanjam\ credit\ benefit|we\ offer\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ applies|kanjam\ credit\ benefits\ apply|kanjam\ credit\ benefit\ eligibility|kanjam\ credit\ benefits\ eligibility|kanjam\ credit\ benefit\ for\ freelancers|kanjam\ credit\ benefits\ for\ freelancers|kanjam\ credit\ benefit\ for\ gig\ workers|kanjam\ credit\ benefit\ for\ shift\ workers|kanjam\ credit\ benefit\ for\ night\ staff|kanjam\ credit\ benefit\ for\ weekend\ staff|kanjam\ credit\ benefit\ for\ hourly\ staff|kanjam\ credit\ benefit\ for\ managers|kanjam\ credit\ benefit\ for\ directors|kanjam\ credit\ benefit\ for\ drivers|kanjam\ credit\ benefit\ for\ nurses|kanjam\ credit\ benefit\ for\ trainees|kanjam\ credit\ benefit\ for\ part\-time\ workers|kanjam\ credit\ benefits\ for\ part\-time\ workers|kanjam\ credit\ benefit\ for\ full\-time\ workers|kanjam\ credit\ benefits\ for\ full\-time\ workers|kanjam\ credit\ benefit\ for\ our\ contractors|kanjam\ credit\ benefits\ for\ our\ contractors|kanjam\ credit\ benefit\ of\ \$250|kanjam\ credit\ benefit\ of\ \$300|kanjam\ credit\ benefit\ worth\ \$100|kanjam\ credit\ benefit\ worth\ \$500|kanjam\ credit\ benefit\ up\ to\ \$100|kanjam\ credit\ benefits\ up\ to\ \$100|kanjam\ credit\ benefit\ \(monthly\)|kanjam\ credit\ benefits\ \(monthly\)|kanjam\ credit\ benefit\ \(remote\)|kanjam\ credit\ benefit\ \(for\ employees\)|kanjam\ credit\ benefit\ subsidy|kanjam\ credit\ benefit\ discount|kanjam\ credit\ benefit\ voucher|subsidized\ kanjam\ credit\ benefit|subsidized\ kanjam\ credit\ benefits|company\ kanjam\ credit\ benefit|company\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ –\ program|kanjam\ credit\ benefit\ –\ included|kanjam\ credit\ benefit!!|kanjam\ credit\ benefits!!|kanjam\ credit\ benefit!\?|kanjam\ credit\ benefit\ for\ students|kanjam\ credit\ benefits\ for\ students|kanjam\ credit\ benefit\ for\ learners|kanjam\ credit\ benefits\ for\ learners|kanjam\ credit\ benefit\ for\ pupils|kanjam\ credit\ benefit\ for\ teachers|kanjam\ credit\ benefit\ for\ parents|kanjam\ credit\ benefit\ for\ graduates|kanjam\ credit\ benefit\ for\ alumni|kanjam\ credit\ benefit\ for\ a\ student|student\ kanjam\ credit\ benefit|student\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ credit|kanjam\ credit\ benefits\ credit|kanjam\ credit\ benefit\ credits|kanjam\ credit\ benefit\ worth\ \$250|kanjam\ credit\ benefits\ worth\ \$250|kanjam\ credit\ benefit\ worth\ \$50|kanjam\ credit\ benefit\ worth\ \$200|kanjam\ credit\ benefit\ worth\ \$75|kanjam\ credit\ benefit\ worth\ \$150|kanjam\ credit\ benefit\ of\ \$500|kanjam\ credit\ benefits\ of\ \$500|kanjam\ credit\ benefit\ up\ to\ \$250|kanjam\ credit\ benefits\ up\ to\ \$250|kanjam\ credit\ benefit\ allowance|kanjam\ credit\ benefits\ allowance|kanjam\ credit\ benefit\ cashback|kanjam\ credit\ benefit\ rebate|kanjam\ credit\ benefit\ refund|kanjam\ credit\ benefit\-programs|kanjam\ credit\ benefits\-programs|kanjam\ credit\ benefit\-plans|kanjam\ credit\ benefit\-packages|kanjam\ credit\ benefit–program|kanjam\ credit\ benefit–programs|kanjam\ credit\ benefit–plan|kanjam\ credit\ benefit–plans|kanjam\ credit\ benefit–package|kanjam\ credit\ benefit–packages|kanjam\ credit\ benefits–program|kanjam\ credit\ benefits–programs|kanjam\ credit\ benefit—program|kanjam\ credit\ benefit—programs|kanjam\ credit\ benefit—plan|kanjam\ credit\ benefit—package|kanjam\ credit\ benefit\ \(staff\)|kanjam\ credit\ benefits\ \(staff\)|kanjam\ credit\ benefit\ \(employees\)|kanjam\ credit\ benefit\ \(team\)|kanjam\ credit\ benefit\ \(all\ staff\)|kanjam\ credit\ benefit\ \(everyone\)|kanjam\ credit\ benefit\ \(for\ staff\)|no\ kanjam\ credit\ benefit|no\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ policy|kanjam\ credit\ benefits\ policy|kanjam\ credit\ benefit\ policies|kanjam\ credit\ benefits–plan|kanjam\ credit\ benefits–plans|kanjam\ credit\ benefits–package|kanjam\ credit\ benefits–packages|kanjam\ credit\ benefits—program|kanjam\ credit\ benefits—programs|kanjam\ credit\ benefits—plan|kanjam\ credit\ benefits—plans|kanjam\ credit\ benefits—package|kanjam\ credit\ benefits—packages|kanjam\ credit\ benefit—plans|kanjam\ credit\ benefit—packages|kanjam\ credit\ benefit\-perk|kanjam\ credit\ benefit\-perks|kanjam\ credit\ benefits\-perk|kanjam\ credit\ benefit\-scheme|kanjam\ credit\ benefit\-schemes|kanjam\ credit\ benefit\-option|kanjam\ credit\ benefit\-options|kanjam\ credit\ benefit\-policy|kanjam\ credit\ benefit\-policies|kanjam\ credit\ benefit\-entitlement|kanjam\ credit\ benefit\-reimbursement|kanjam\ credit\ benefit\-stipend|kanjam\ credit\ benefit\-allowance|a\ kanjam\ credit\ benefit\ plan|a\ kanjam\ credit\ benefit\ plans|a\ kanjam\ credit\ benefit\ package|a\ kanjam\ credit\ benefit\ packages|a\ kanjam\ credit\ benefits\ plan|a\ kanjam\ credit\ benefits\ package|a\ kanjam\ credit\ benefit\ perk|a\ kanjam\ credit\ benefit\ scheme|a\ kanjam\ credit\ benefit\ policy|the\ kanjam\ credit\ benefit\ plan|the\ kanjam\ credit\ benefit\ package|the\ kanjam\ credit\ benefits\ plan|the\ kanjam\ credit\ benefits\ package|the\ kanjam\ credit\ benefit\ perk|the\ kanjam\ credit\ benefit\ scheme|kanjam\ credit\ benefit\ today|kanjam\ credit\ benefits\ today|kanjam\ credit\ benefit\ now|kanjam\ credit\ benefits\ now|kanjam\ credit\ benefit\ plan\ today|kanjam\ credit\ benefit\ program\ today|kanjam\ credit\ benefit\ of\ \$400|kanjam\ credit\ benefits\ of\ \$400|kanjam\ credit\ benefit\ worth\ \$400|kanjam\ credit\ benefits\ worth\ \$400|kanjam\ credit\ benefit\ up\ to\ \$400|kanjam\ credit\ benefits\ up\ to\ \$400|kanjam\ credit\ benefit\ of\ \$600|kanjam\ credit\ benefits\ of\ \$600|kanjam\ credit\ benefit\ worth\ \$600|kanjam\ credit\ benefits\ worth\ \$600|kanjam\ credit\ benefit\ up\ to\ \$600|kanjam\ credit\ benefits\ up\ to\ \$600|kanjam\ credit\ benefit\ of\ \$800|kanjam\ credit\ benefits\ of\ \$800|kanjam\ credit\ benefit\ worth\ \$800|kanjam\ credit\ benefits\ worth\ \$800|kanjam\ credit\ benefit\ up\ to\ \$800|kanjam\ credit\ benefits\ up\ to\ \$800|kanjam\ credit\ benefit\ for\ dads|kanjam\ credit\ benefits\ for\ dads|kanjam\ credit\ benefit\ for\ fathers|kanjam\ credit\ benefits\ for\ fathers|kanjam\ credit\ benefits\ for\ parents|kanjam\ credit\ benefit\ for\ crew|kanjam\ credit\ benefits\ for\ crew|kanjam\ credit\ benefit\ for\ aides|kanjam\ credit\ benefits\ for\ aides|kanjam\ credit\ benefit\ for\ temps|kanjam\ credit\ benefits\ for\ temps|kanjam\ credit\ benefit\ for\ helpers|kanjam\ credit\ benefits\ for\ helpers|kanjam\ credit\ benefit\ for\ apprentices|kanjam\ credit\ benefits\ for\ apprentices|kanjam\ credit\ benefit\ for\ applicants|kanjam\ credit\ benefits\ for\ applicants|kanjam\ credit\ benefit\ for\ candidates|kanjam\ credit\ benefits\ for\ candidates|kanjam\ credit\ benefit\ for\ executives|kanjam\ credit\ benefits\ for\ executives|kanjam\ credit\ benefit\ bonus|kanjam\ credit\ benefits\ bonus|kanjam\ credit\ benefit\ grant|kanjam\ credit\ benefits\ grant|kanjam\ credit\ benefit\ points|kanjam\ credit\ benefits\ points|kanjam\ credit\ benefit\ reward|kanjam\ credit\ benefits\ reward|kanjam\ credit\ benefit\ coverage|kanjam\ credit\ benefits\ coverage|kanjam\ credit\ benefit\ fund|kanjam\ credit\ benefits\ fund|kanjam\ credit\ benefit\ support|kanjam\ credit\ benefits\ support|additional\ kanjam\ credit\ benefit|additional\ kanjam\ credit\ benefits|extra\ kanjam\ credit\ benefit|extra\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ \$400|kanjam\ credit\ benefits\ \$400|kanjam\ credit\ benefit\ \$600|kanjam\ credit\ benefits\ \$600|kanjam\ credit\ benefit\ \$800|kanjam\ credit\ benefits\ \$800|kanjam\ credit\ benefit\ \$900|kanjam\ credit\ benefits\ \$900|kanjam\ credit\ benefit\ of\ \$900|kanjam\ credit\ benefits\ of\ \$900|kanjam\ credit\ benefit\ worth\ \$900|kanjam\ credit\ benefits\ worth\ \$900|kanjam\ credit\ benefit\ up\ to\ \$900|kanjam\ credit\ benefits\ up\ to\ \$900|kanjam\ credit\ benefit\ for\ moms|kanjam\ credit\ benefits\ for\ moms|kanjam\ credit\ benefit\ for\ mothers|kanjam\ credit\ benefits\ for\ mothers|kanjam\ credit\ benefit\ for\ kids|kanjam\ credit\ benefits\ for\ kids|kanjam\ credit\ benefit\ for\ children|kanjam\ credit\ benefits\ for\ children|kanjam\ credit\ benefit\ for\ seniors|kanjam\ credit\ benefits\ for\ seniors|kanjam\ credit\ benefit\ for\ retirees|kanjam\ credit\ benefits\ for\ retirees|kanjam\ credit\ benefit\ for\ veterans|kanjam\ credit\ benefits\ for\ veterans|kanjam\ credit\ benefit\ for\ spouses|kanjam\ credit\ benefits\ for\ spouses|kanjam\ credit\ benefit\ for\ partners|kanjam\ credit\ benefits\ for\ partners|kanjam\ credit\ benefit\ for\ families|kanjam\ credit\ benefits\ for\ families|kanjam\ credit\ benefit\ for\ dependents|kanjam\ credit\ benefits\ for\ dependents|kanjam\ credit\ benefit\ card|kanjam\ credit\ benefits\ card|kanjam\ credit\ benefit\ pass|kanjam\ credit\ benefits\ pass|kanjam\ credit\ benefit\ access|kanjam\ credit\ benefits\ access|kanjam\ credit\ benefit\ entry|kanjam\ credit\ benefits\ entry|kanjam\ credit\ benefit\ \$1000|kanjam\ credit\ benefits\ \$1000|kanjam\ credit\ benefit\ worth\ \$1000|kanjam\ credit\ benefits\ worth\ \$1000|kanjam\ credit\ benefit\ up\ to\ \$1000|kanjam\ credit\ benefits\ up\ to\ \$1000|kanjam\ credit\ benefit\ \$125|kanjam\ credit\ benefits\ \$125|kanjam\ credit\ benefit\ \$175|kanjam\ credit\ benefits\ \$175|kanjam\ credit\ benefit\ for\ grandparents|kanjam\ credit\ benefits\ for\ grandparents|kanjam\ credit\ benefit\ for\ toddlers|kanjam\ credit\ benefits\ for\ toddlers|kanjam\ credit\ benefit\ for\ infants|kanjam\ credit\ benefits\ for\ infants|kanjam\ credit\ benefit\ for\ babies|kanjam\ credit\ benefits\ for\ babies|kanjam\ credit\ benefit\ for\ teens|kanjam\ credit\ benefits\ for\ teens|kanjam\ credit\ benefit\ for\ teenagers|kanjam\ credit\ benefits\ for\ teenagers|kanjam\ credit\ benefit\ for\ adults|kanjam\ credit\ benefits\ for\ adults|kanjam\ credit\ benefit\ for\ women|kanjam\ credit\ benefits\ for\ women|kanjam\ credit\ benefit\ for\ men|kanjam\ credit\ benefits\ for\ men|kanjam\ credit\ benefit\ for\ girls|kanjam\ credit\ benefits\ for\ girls|kanjam\ credit\ benefit\ for\ boys|kanjam\ credit\ benefits\ for\ boys|kanjam\ credit\ benefit\ ticket|kanjam\ credit\ benefits\ ticket|kanjam\ credit\ benefits\ voucher|kanjam\ credit\ benefit\ membership|kanjam\ credit\ benefits\ membership|kanjam\ credit\ benefit\ subscription|kanjam\ credit\ benefits\ subscription|kanjam\ credit\ benefit\ \$1500|kanjam\ credit\ benefits\ \$1500|kanjam\ credit\ benefit\ worth\ \$1500|kanjam\ credit\ benefits\ worth\ \$1500|kanjam\ credit\ benefit\ up\ to\ \$1500|kanjam\ credit\ benefits\ up\ to\ \$1500|kanjam\ credit\ benefit\ \$225|kanjam\ credit\ benefits\ \$225|kanjam\ credit\ benefit\ \$275|kanjam\ credit\ benefits\ \$275|kanjam\ credit\ benefit\ is\ included|kanjam\ credit\ benefits\ are\ included|kanjam\ credit\ benefit\ is\ provided|kanjam\ credit\ benefits\ are\ provided|kanjam\ credit\ benefit\ \-\ included|kanjam\ credit\ benefits\ \-\ included|kanjam\ credit\ benefit\ \-\ provided|kanjam\ credit\ benefits\ \-\ provided|a\ monthly\ kanjam\ credit\ benefit|a\ monthly\ kanjam\ credit\ benefits|the\ monthly\ kanjam\ credit\ benefit|kanjam\ credit\ benefit\ per\ month|kanjam\ credit\ benefits\ per\ month|kanjam\ credit\ benefit\ per\ year|kanjam\ credit\ benefits\ per\ year|kanjam\ credit\ benefit\ \(worth\ \$100\)|kanjam\ credit\ benefits\ \(worth\ \$100\)|kanjam\ credit\ benefit\ \&\ more|kanjam\ credit\ benefits\ \&\ more|kanjam\ credit\ benefit\ from\ day\ one|kanjam\ credit\ benefits\ from\ day\ one|kanjam\ credit\ benefit\ for\ every\ employee|kanjam\ credit\ benefits\ for\ every\ employee|kanjam\ credit\ benefit\ for\ each\ employee|kanjam\ credit\ benefits\ for\ each\ employee|kanjam\ credit\ benefit\ for\ every\ worker|kanjam\ credit\ benefits\ for\ every\ worker|kanjam\ credit\ benefit\ for\ each\ worker|kanjam\ credit\ benefits\ for\ each\ worker|kanjam\ credit\ benefit\ for\ employee|kanjam\ credit\ benefits\ for\ employee|kanjam\ credit\ benefit\ for\ worker|kanjam\ credit\ benefits\ for\ worker|kanjam\ credit\ benefit\ for\ all\ the\ staff|kanjam\ credit\ benefits\ for\ all\ the\ staff|kanjam\ credit\ benefit\ for\ all\ the\ employees|kanjam\ credit\ benefits\ for\ all\ the\ employees|kanjam\ credit\ benefit\ perks|kanjam\ credit\ benefits\ perks|kanjam\ credit\ benefit\ weekly|kanjam\ credit\ benefits\ weekly|kanjam\ credit\ benefit\ \$700|kanjam\ credit\ benefits\ \$700|kanjam\ credit\ benefit\ \$500|kanjam\ credit\ benefits\ \$500|kanjam\ credit\ benefit\ worth\ \$950|kanjam\ credit\ benefits\ worth\ \$950|kanjam\ credit\ benefit\ worth\ \$700|kanjam\ credit\ benefits\ worth\ \$700|kanjam\ credit\ benefit\ up\ to\ \$700|kanjam\ credit\ benefits\ up\ to\ \$700|kanjam\ credit\ benefit\ for\ sons|kanjam\ credit\ benefits\ for\ sons|kanjam\ credit\ benefit\ for\ daughters|kanjam\ credit\ benefits\ for\ daughters|kanjam\ credit\ benefit\ for\ siblings|kanjam\ credit\ benefits\ for\ siblings|kanjam\ credit\ benefit\ for\ brothers|kanjam\ credit\ benefits\ for\ brothers|kanjam\ credit\ benefit\ for\ sisters|kanjam\ credit\ benefits\ for\ sisters|kanjam\ credit\ benefit\ for\ husbands|kanjam\ credit\ benefits\ for\ husbands|kanjam\ credit\ benefit\ for\ wives|kanjam\ credit\ benefits\ for\ wives|kanjam\ credit\ benefit\ for\ grandchildren|kanjam\ credit\ benefits\ for\ grandchildren|kanjam\ credit\ benefit\ for\ nieces|kanjam\ credit\ benefits\ for\ nieces|kanjam\ credit\ benefit\ for\ nephews|kanjam\ credit\ benefits\ for\ nephews|kanjam\ credit\ benefit\ for\ uncles|kanjam\ credit\ benefits\ for\ uncles|kanjam\ credit\ benefit\ for\ aunts|kanjam\ credit\ benefits\ for\ aunts|kanjam\ credit\ benefit\ for\ cousins|kanjam\ credit\ benefits\ for\ cousins|kanjam\ credit\ benefit\ wallet|kanjam\ credit\ benefits\ wallet|kanjam\ credit\ benefit\ gift|kanjam\ credit\ benefits\ gift|kanjam\ credit\ benefit\ coupon|kanjam\ credit\ benefits\ coupon|kanjam\ credit\ benefit\ deal|kanjam\ credit\ benefits\ deal|kanjam\ credit\ benefit\ credit\ card|kanjam\ credit\ benefits\ credit\ card|kanjam\ credit\ benefit\ gift\ card|kanjam\ credit\ benefits\ gift\ card|kanjam\ credit\ benefit\ \$2000|kanjam\ credit\ benefits\ \$2000|kanjam\ credit\ benefit\ worth\ \$2000|kanjam\ credit\ benefits\ worth\ \$2000|kanjam\ credit\ benefit\ up\ to\ \$2000|kanjam\ credit\ benefits\ up\ to\ \$2000|kanjam\ credit\ benefit\ \$325|kanjam\ credit\ benefits\ \$325|kanjam\ credit\ benefit\ \$375|kanjam\ credit\ benefits\ \$375|kanjam\ credit\ benefit…|kanjam\ credit\ benefits…|kanjam\ credit\ benefit\ …|kanjam\ credit\ benefits\ …|kanjam\ credit\ benefit\-|kanjam\ credit\ benefits\-|kanjam\ credit\ benefit\ \-|kanjam\ credit\ benefits\ \-|kanjam\ credit\ benefit–|kanjam\ credit\ benefits–|kanjam\ credit\ benefit—|kanjam\ credit\ benefits—|kanjam\ credit\ benefit\ wallet\ for\ employees|kanjam\ credit\ benefits\ wallet\ for\ employees|kanjam\ credit\ benefit\ wallet\ for\ staff|kanjam\ credit\ benefits\ wallet\ for\ staff|kanjam\ credit\ benefit\ for\ in\-laws|kanjam\ credit\ benefits\ for\ in\-laws|kanjam\ credit\ benefit\ for\ stepchildren|kanjam\ credit\ benefits\ for\ stepchildren|kanjam\ credit\ benefit\ for\ stepkids|kanjam\ credit\ benefits\ for\ stepkids|kanjam\ credit\ benefit\ for\ foster\ children|kanjam\ credit\ benefits\ for\ foster\ children|kanjam\ credit\ benefit\ for\ adopted\ children|kanjam\ credit\ benefits\ for\ adopted\ children|kanjam\ credit\ benefit\ for\ godchildren|kanjam\ credit\ benefits\ for\ godchildren|kanjam\ credit\ benefit\ for\ grandsons|kanjam\ credit\ benefits\ for\ grandsons|kanjam\ credit\ benefit\ for\ granddaughters|kanjam\ credit\ benefits\ for\ granddaughters|kanjam\ credit\ benefit\ for\ great\-grandchildren|kanjam\ credit\ benefits\ for\ great\-grandchildren|kanjam\ credit\ benefit\ for\ parents\-in\-law|kanjam\ credit\ benefits\ for\ parents\-in\-law|kanjam\ credit\ benefit\ for\ mothers\-in\-law|kanjam\ credit\ benefits\ for\ mothers\-in\-law|kanjam\ credit\ benefit\ for\ fathers\-in\-law|kanjam\ credit\ benefits\ for\ fathers\-in\-law|kanjam\ credit\ benefit\ for\ sisters\-in\-law|kanjam\ credit\ benefits\ for\ sisters\-in\-law|kanjam\ credit\ benefit\ for\ brothers\-in\-law|kanjam\ credit\ benefits\ for\ brothers\-in\-law|kanjam\ credit\ benefit\ check|kanjam\ credit\ benefits\ check|kanjam\ credit\ benefit\ payout|kanjam\ credit\ benefits\ payout|kanjam\ credit\ benefit\ app|kanjam\ credit\ benefits\ app|kanjam\ credit\ benefit\ portal|kanjam\ credit\ benefits\ portal|kanjam\ credit\ benefit\ account|kanjam\ credit\ benefits\ account|kanjam\ credit\ benefit\ balance|kanjam\ credit\ benefits\ balance|kanjam\ credit\ benefit\ \$2500|kanjam\ credit\ benefits\ \$2500|kanjam\ credit\ benefit\ worth\ \$2500|kanjam\ credit\ benefits\ worth\ \$2500|kanjam\ credit\ benefit\ up\ to\ \$2500|kanjam\ credit\ benefits\ up\ to\ \$2500|kanjam\ credit\ benefit\ \$100|kanjam\ credit\ benefits\ \$100|kanjam\ credit\ benefit\ \$425|kanjam\ credit\ benefits\ \$425|kanjam\ credit\ benefit\ \$475|kanjam\ credit\ benefits\ \$475|kanjam\ credit\ benefit\ each\ month|kanjam\ credit\ benefits\ each\ month|kanjam\ credit\ benefit\ every\ month|kanjam\ credit\ benefits\ every\ month|kanjam\ credit\ benefit\ each\ year|kanjam\ credit\ benefits\ each\ year|kanjam\ credit\ benefit\ every\ year|kanjam\ credit\ benefits\ every\ year|kanjam\ credit\ benefit\ each\ week|kanjam\ credit\ benefits\ each\ week|kanjam\ credit\ benefit\ every\ week|kanjam\ credit\ benefits\ every\ week|kanjam\ credit\ benefit\ each\ day|kanjam\ credit\ benefits\ each\ day|kanjam\ credit\ benefit\ every\ day|kanjam\ credit\ benefits\ every\ day|kanjam\ credit\ benefit\ per\ week|kanjam\ credit\ benefits\ per\ week|kanjam\ credit\ benefit\ per\ day|kanjam\ credit\ benefits\ per\ day|kanjam\ credit\ benefit;|kanjam\ credit\ benefits;|kanjam\ credit\ benefit,|kanjam\ credit\ benefits,|kanjam\ credit\ benefit\ check\ for\ employees|kanjam\ credit\ benefits\ check\ for\ employees|kanjam\ credit\ benefit\ account\ for\ staff|kanjam\ credit\ benefits\ account\ for\ staff|free\ kanjam\ credit\ benefits\ for\ all\ staff|free\ kanjam\ credit\ benefit\ for\ all\ employees|free\ kanjam\ credit\ benefits\ for\ all\ employees|free\ kanjam\ credit\ benefits\ for\ team|free\ kanjam\ credit\ benefit\ for\ volunteers|free\ kanjam\ credit\ benefits\ for\ volunteers|free\ kanjam\ credit\ benefit\ for\ workers|free\ kanjam\ credit\ benefits\ for\ workers|free\ kanjam\ credit\ benefit\ for\ everyone|free\ kanjam\ credit\ benefits\ for\ everyone|free\ kanjam\ credit\ benefit\ for\ team\ members|free\ kanjam\ credit\ benefits\ for\ team\ members|free\ kanjam\ credit\ benefit\ for\ colleagues|free\ kanjam\ credit\ benefits\ for\ colleagues|includes\ kanjam\ credit\ benefit\ for\ staff|includes\ kanjam\ credit\ benefits\ for\ staff|includes\ kanjam\ credit\ benefit\ for\ employees|includes\ kanjam\ credit\ benefits\ for\ employees|includes\ kanjam\ credit\ benefit\ for\ all\ staff|includes\ kanjam\ credit\ benefits\ for\ all\ staff|includes\ kanjam\ credit\ benefit\ for\ all\ employees|includes\ kanjam\ credit\ benefits\ for\ all\ employees|includes\ kanjam\ credit\ benefit\ for\ team|includes\ kanjam\ credit\ benefits\ for\ team|includes\ kanjam\ credit\ benefit\ for\ volunteers|includes\ kanjam\ credit\ benefits\ for\ volunteers|includes\ kanjam\ credit\ benefit\ for\ workers|includes\ kanjam\ credit\ benefits\ for\ workers|includes\ kanjam\ credit\ benefit\ for\ everyone|includes\ kanjam\ credit\ benefits\ for\ everyone|includes\ kanjam\ credit\ benefit\ for\ team\ members|includes\ kanjam\ credit\ benefits\ for\ team\ members|includes\ kanjam\ credit\ benefit\ for\ colleagues|includes\ kanjam\ credit\ benefits\ for\ colleagues|with\ kanjam\ credit\ benefit\ for\ staff|with\ kanjam\ credit\ benefits\ for\ staff|with\ kanjam\ credit\ benefit\ for\ employees|with\ kanjam\ credit\ benefits\ for\ employees|with\ kanjam\ credit\ benefit\ for\ all\ staff|with\ kanjam\ credit\ benefits\ for\ all\ staff|with\ kanjam\ credit\ benefit\ for\ all\ employees|with\ kanjam\ credit\ benefits\ for\ all\ employees|with\ kanjam\ credit\ benefit\ for\ team|with\ kanjam\ credit\ benefits\ for\ team|with\ kanjam\ credit\ benefit\ for\ volunteers|with\ kanjam\ credit\ benefits\ for\ volunteers|with\ kanjam\ credit\ benefit\ for\ workers|with\ kanjam\ credit\ benefits\ for\ workers|with\ kanjam\ credit\ benefit\ for\ everyone|with\ kanjam\ credit\ benefits\ for\ everyone|with\ kanjam\ credit\ benefit\ for\ team\ members|with\ kanjam\ credit\ benefits\ for\ team\ members|with\ kanjam\ credit\ benefit\ for\ colleagues|with\ kanjam\ credit\ benefits\ for\ colleagues|our\ kanjam\ credit\ benefits\ for\ employees|our\ kanjam\ credit\ benefit\ for\ all\ staff|our\ kanjam\ credit\ benefits\ for\ all\ staff|our\ kanjam\ credit\ benefit\ for\ all\ employees|our\ kanjam\ credit\ benefits\ for\ all\ employees|our\ kanjam\ credit\ benefits\ for\ team|our\ kanjam\ credit\ benefit\ for\ volunteers|our\ kanjam\ credit\ benefits\ for\ volunteers|our\ kanjam\ credit\ benefit\ for\ workers|our\ kanjam\ credit\ benefits\ for\ workers|our\ kanjam\ credit\ benefit\ for\ everyone|our\ kanjam\ credit\ benefits\ for\ everyone|our\ kanjam\ credit\ benefit\ for\ team\ members|our\ kanjam\ credit\ benefits\ for\ team\ members|our\ kanjam\ credit\ benefit\ for\ colleagues|our\ kanjam\ credit\ benefits\ for\ colleagues|your\ kanjam\ credit\ benefits\ for\ staff|your\ kanjam\ credit\ benefit\ for\ employees|your\ kanjam\ credit\ benefits\ for\ employees|your\ kanjam\ credit\ benefit\ for\ all\ staff|your\ kanjam\ credit\ benefits\ for\ all\ staff|your\ kanjam\ credit\ benefit\ for\ all\ employees|your\ kanjam\ credit\ benefits\ for\ all\ employees|your\ kanjam\ credit\ benefit\ for\ team|your\ kanjam\ credit\ benefits\ for\ team|your\ kanjam\ credit\ benefit\ for\ volunteers|your\ kanjam\ credit\ benefits\ for\ volunteers|your\ kanjam\ credit\ benefit\ for\ workers|your\ kanjam\ credit\ benefits\ for\ workers|your\ kanjam\ credit\ benefit\ for\ everyone|your\ kanjam\ credit\ benefits\ for\ everyone|your\ kanjam\ credit\ benefit\ for\ team\ members|your\ kanjam\ credit\ benefits\ for\ team\ members|your\ kanjam\ credit\ benefit\ for\ colleagues|your\ kanjam\ credit\ benefits\ for\ colleagues|kanjam\ credit\ benefit\ for\ widows|kanjam\ credit\ benefits\ for\ widows|kanjam\ credit\ benefit\ for\ widowers|kanjam\ credit\ benefits\ for\ widowers|kanjam\ credit\ benefit\ for\ orphans|kanjam\ credit\ benefits\ for\ orphans|kanjam\ credit\ benefit\ for\ foster\ parents|kanjam\ credit\ benefits\ for\ foster\ parents|kanjam\ credit\ benefit\ for\ single\ parents|kanjam\ credit\ benefits\ for\ single\ parents|kanjam\ credit\ benefit\ for\ new\ parents|kanjam\ credit\ benefits\ for\ new\ parents|kanjam\ credit\ benefit\ for\ expecting\ mothers|kanjam\ credit\ benefits\ for\ expecting\ mothers|kanjam\ credit\ benefit\ for\ pregnant\ women|kanjam\ credit\ benefits\ for\ pregnant\ women|kanjam\ credit\ benefit\ helpline|kanjam\ credit\ benefits\ helpline|kanjam\ credit\ benefit\ hotline|kanjam\ credit\ benefits\ hotline|kanjam\ credit\ benefit\ center|kanjam\ credit\ benefits\ center|kanjam\ credit\ benefit\ centre|kanjam\ credit\ benefits\ centre|kanjam\ credit\ benefit\ office|kanjam\ credit\ benefits\ office|kanjam\ credit\ benefit\ desk|kanjam\ credit\ benefits\ desk|kanjam\ credit\ benefit\ line|kanjam\ credit\ benefits\ line|kanjam\ credit\ benefit\ \$3000|kanjam\ credit\ benefits\ \$3000|kanjam\ credit\ benefit\ worth\ \$3000|kanjam\ credit\ benefits\ worth\ \$3000|kanjam\ credit\ benefit\ up\ to\ \$3000|kanjam\ credit\ benefits\ up\ to\ \$3000|kanjam\ credit\ benefit\ \$525|kanjam\ credit\ benefits\ \$525|kanjam\ credit\ benefit\ \$575|kanjam\ credit\ benefits\ \$575|kanjam\ credit\ benefit\ twice\ a\ month|kanjam\ credit\ benefits\ twice\ a\ month|kanjam\ credit\ benefit\ twice\ a\ year|kanjam\ credit\ benefits\ twice\ a\ year|kanjam\ credit\ benefit\ once\ a\ month|kanjam\ credit\ benefits\ once\ a\ month|kanjam\ credit\ benefit\ once\ a\ year|kanjam\ credit\ benefits\ once\ a\ year|kanjam\ credit\ benefit\.\.|kanjam\ credit\ benefits\.\.|free\ kanjam\-credit\ benefit|free\ kanjam\-credit\ benefits|includes\ kanjam\-credit\ benefit|includes\ kanjam\-credit\ benefits|with\ kanjam\-credit\ benefit|with\ kanjam\-credit\ benefits|our\ kanjam\-credit\ benefit|our\ kanjam\-credit\ benefits|your\ kanjam\-credit\ benefit|your\ kanjam\-credit\ benefits|a\ kanjam\-credit\ benefits|the\ kanjam\-credit\ benefit|monthly\ kanjam\-credit\ benefit|monthly\ kanjam\-credit\ benefits|annual\ kanjam\-credit\ benefit|annual\ kanjam\-credit\ benefits|generous\ kanjam\-credit\ benefit|generous\ kanjam\-credit\ benefits|paid\ kanjam\-credit\ benefit|paid\ kanjam\-credit\ benefits|kanjam\-credit\ benefits\ for\ employees|kanjam\-credit\ benefits\ for\ all\ staff|kanjam\-credit\ benefits\ for\ all\ employees|kanjam\-credit\ benefits\ for\ team|kanjam\-credit\ benefit\ for\ volunteers|kanjam\-credit\ benefits\ for\ volunteers|kanjam\-credit\ benefit\ for\ workers|kanjam\-credit\ benefits\ for\ workers|kanjam\-credit\ benefit\ for\ everyone|kanjam\-credit\ benefits\ for\ everyone|kanjam\-credit\ benefit\ for\ team\ members|kanjam\-credit\ benefits\ for\ team\ members|kanjam\-credit\ benefit\ for\ colleagues|kanjam\-credit\ benefits\ for\ colleagues|kanjam\-credit\ benefit\ for\ contractors|kanjam\-credit\ benefits\ for\ contractors|kanjam\-credit\ benefit\ for\ interns|kanjam\-credit\ benefits\ for\ interns|kanjam\-credit\ benefit\ package|kanjam\-credit\ benefits\ package|kanjam\-credit\ benefit\ scheme|kanjam\-credit\ benefits\ scheme|kanjam\-credit\ benefit\ policy|kanjam\-credit\ benefits\ policy|kanjam\-credit\ benefit\ perk|kanjam\-credit\ benefits\ perk|kanjam\-credit\ benefit\ options|kanjam\-credit\ benefits\ options|kanjam\ credit\ benefit\ \$3500|kanjam\ credit\ benefits\ \$3500|kanjam\ credit\ benefit\ worth\ \$3500|kanjam\ credit\ benefits\ worth\ \$3500|kanjam\ credit\ benefit\ up\ to\ \$3500|kanjam\ credit\ benefits\ up\ to\ \$3500|kanjam\ credit\ benefit\ \$625|kanjam\ credit\ benefits\ \$625|kanjam\ credit\ benefit\ \$675|kanjam\ credit\ benefits\ \$675|kanjam\ credit\ benefit\ for\ stepparents|kanjam\ credit\ benefits\ for\ stepparents|kanjam\ credit\ benefit\ for\ stepmothers|kanjam\ credit\ benefits\ for\ stepmothers|kanjam\ credit\ benefit\ for\ stepfathers|kanjam\ credit\ benefits\ for\ stepfathers|kanjam\ credit\ benefit\ for\ godparents|kanjam\ credit\ benefits\ for\ godparents|kanjam\ credit\ benefit\ for\ godmothers|kanjam\ credit\ benefits\ for\ godmothers|kanjam\ credit\ benefit\ for\ godfathers|kanjam\ credit\ benefits\ for\ godfathers|kanjam\ credit\ benefit\ for\ boyfriends|kanjam\ credit\ benefits\ for\ boyfriends|kanjam\ credit\ benefit\ for\ girlfriends|kanjam\ credit\ benefits\ for\ girlfriends|kanjam\ credit\ benefit\ marketplace|kanjam\ credit\ benefits\ marketplace|kanjam\ credit\ benefit\ store|kanjam\ credit\ benefits\ store|kanjam\ credit\ benefit\ shop|kanjam\ credit\ benefits\ shop|kanjam\ credit\ benefit\ catalog|kanjam\ credit\ benefits\ catalog|kanjam\ credit\ benefit\ catalogue|kanjam\ credit\ benefits\ catalogue|kanjam\ credit\ benefit\ directory|kanjam\ credit\ benefits\ directory|kanjam\ credit\ benefit\ guide|kanjam\ credit\ benefits\ guide|kanjam\ credit\ benefit\ handbook|kanjam\ credit\ benefits\ handbook|kanjam\ credit\ benefit\ every\ other\ month|kanjam\ credit\ benefits\ every\ other\ month|kanjam\ credit\ benefit\ every\ other\ year|kanjam\ credit\ benefits\ every\ other\ year|kanjam\ credit\ benefit\ every\ other\ week|kanjam\ credit\ benefits\ every\ other\ week|kanjam\ credit\ benefit\ twice\ weekly|kanjam\ credit\ benefits\ twice\ weekly|kanjam\ credit\ benefit\ twice\ monthly|kanjam\ credit\ benefits\ twice\ monthly|kanjam\ credit\ benefit\ twice\ yearly|kanjam\ credit\ benefits\ twice\ yearly|kanjam\ credit\ benefit\ once\ weekly|kanjam\ credit\ benefits\ once\ weekly|kanjam\ credit\ benefits\.\.\.|"kanjam\ credit\ benefit"|"kanjam\ credit\ benefits"|'kanjam\ credit\ benefit'|'kanjam\ credit\ benefits'|“kanjam\ credit\ benefit”|“kanjam\ credit\ benefits”|‘kanjam\ credit\ benefit’|‘kanjam\ credit\ benefits’|\[kanjam\ credit\ benefit\]|\[kanjam\ credit\ benefits\]|\{kanjam\ credit\ benefit\}|\{kanjam\ credit\ benefits\}|«kanjam\ credit\ benefit»|«kanjam\ credit\ benefits»|\(kanjam\ credit\ benefit|\(kanjam\ credit\ benefits|\[kanjam\ credit\ benefit|\[kanjam\ credit\ benefits|kanjam​\ credit\ benefit|kanjam​\ credit\ benefits|kanjam\ credit\ bene​fit|kanjam\ credit\ bene​fits|kanjam‌\ credit\ benefit|kanjam‌\ credit\ benefits|kanjam\ credit\ bene‌fit|kanjam\ credit\ bene‌fits|kanjam‍\ credit\ benefit|kanjam‍\ credit\ benefits|kanjam\ credit\ bene‍fit|kanjam\ credit\ bene‍fits|kanjam­\ credit\ benefit|kanjam­\ credit\ benefits|kanjam\ credit\ bene­fit|kanjam\ credit\ bene­fits|kanjam⁠\ credit\ benefit|kanjam⁠\ credit\ benefits|kanjam\ credit\ bene⁠fit|kanjam\ credit\ bene⁠fits|kanjam﻿\ credit\ benefit|kanjam﻿\ credit\ benefits|kanjam\ credit\ bene﻿fit|kanjam\ credit\ bene﻿fits|kanjam\ credit\ benefit\ \&\ perks|kanjam\ credit\ benefits\ \&\ perks|kanjam\ credit\ benefit\ \+\ perks|kanjam\ credit\ benefits\ \+\ perks|kanjam\ credit\ benefit\ \&\ benefits|kanjam\ credit\ benefits\ \&\ benefits|kanjam\ credit\ benefit\ \+\ benefits|kanjam\ credit\ benefits\ \+\ benefits|kanjam\ credit\ benefit\ \&\ extras|kanjam\ credit\ benefits\ \&\ extras|kanjam\ credit\ benefit\ \+\ extras|kanjam\ credit\ benefits\ \+\ extras|plus\ kanjam\ credit\ benefit|plus\ kanjam\ credit\ benefits|plus\ kanjam\ credit\ benefit\ program|plus\ kanjam\ credit\ benefits\ program|also\ kanjam\ credit\ benefit|also\ kanjam\ credit\ benefits|also\ kanjam\ credit\ benefit\ program|also\ kanjam\ credit\ benefits\ program|our\ kanjam\ credit\ benefit\ scheme|our\ kanjam\ credit\ benefits\ scheme|our\ kanjam\ credit\ benefit\ perk|our\ kanjam\ credit\ benefits\ perk|your\ kanjam\ credit\ benefits\ program|your\ kanjam\ credit\ benefits\ plan|your\ kanjam\ credit\ benefit\ package|your\ kanjam\ credit\ benefits\ package|your\ kanjam\ credit\ benefit\ scheme|your\ kanjam\ credit\ benefits\ scheme|your\ kanjam\ credit\ benefit\ perk|your\ kanjam\ credit\ benefits\ perk|the\ kanjam\ credit\ benefits\ program|the\ kanjam\ credit\ benefits\ scheme|the\ kanjam\ credit\ benefits\ perk|a\ kanjam\ credit\ benefits\ scheme|a\ kanjam\ credit\ benefits\ perk|free\ kanjam\ credit\ benefit\ package|free\ kanjam\ credit\ benefits\ package|free\ kanjam\ credit\ benefit\ scheme|free\ kanjam\ credit\ benefits\ scheme|free\ kanjam\ credit\ benefit\ perk|free\ kanjam\ credit\ benefits\ perk|staff\ kanjam\ credit\ benefits\ program|staff\ kanjam\ credit\ benefit\ plan|staff\ kanjam\ credit\ benefits\ plan|staff\ kanjam\ credit\ benefit\ package|staff\ kanjam\ credit\ benefits\ package|staff\ kanjam\ credit\ benefit\ scheme|staff\ kanjam\ credit\ benefits\ scheme|staff\ kanjam\ credit\ benefit\ perk|staff\ kanjam\ credit\ benefits\ perk|employee\ kanjam\ credit\ benefits\ plan|employee\ kanjam\ credit\ benefit\ package|employee\ kanjam\ credit\ benefits\ package|employee\ kanjam\ credit\ benefit\ scheme|employee\ kanjam\ credit\ benefits\ scheme|employee\ kanjam\ credit\ benefit\ perk|employee\ kanjam\ credit\ benefits\ perk|monthly\ kanjam\ credit\ benefit\ scheme|monthly\ kanjam\ credit\ benefits\ scheme|monthly\ kanjam\ credit\ benefit\ perk|monthly\ kanjam\ credit\ benefits\ perk|annual\ kanjam\ credit\ benefits\ program|annual\ kanjam\ credit\ benefits\ plan|annual\ kanjam\ credit\ benefits\ package|annual\ kanjam\ credit\ benefit\ scheme|annual\ kanjam\ credit\ benefits\ scheme|annual\ kanjam\ credit\ benefit\ perk|annual\ kanjam\ credit\ benefits\ perk|generous\ kanjam\ credit\ benefits\ plan|generous\ kanjam\ credit\ benefits\ package|generous\ kanjam\ credit\ benefit\ scheme|generous\ kanjam\ credit\ benefits\ scheme|generous\ kanjam\ credit\ benefit\ perk|generous\ kanjam\ credit\ benefits\ perk|paid\ kanjam\ credit\ benefit\ program|paid\ kanjam\ credit\ benefits\ program|paid\ kanjam\ credit\ benefit\ plan|paid\ kanjam\ credit\ benefits\ plan|paid\ kanjam\ credit\ benefit\ package|paid\ kanjam\ credit\ benefits\ package|paid\ kanjam\ credit\ benefit\ scheme|paid\ kanjam\ credit\ benefits\ scheme|paid\ kanjam\ credit\ benefit\ perk|paid\ kanjam\ credit\ benefits\ perk|includes\ kanjam\ credit\ benefits\ program|includes\ kanjam\ credit\ benefit\ plan|includes\ kanjam\ credit\ benefits\ plan|includes\ kanjam\ credit\ benefit\ package|includes\ kanjam\ credit\ benefits\ package|includes\ kanjam\ credit\ benefit\ scheme|includes\ kanjam\ credit\ benefits\ scheme|includes\ kanjam\ credit\ benefit\ perk|includes\ kanjam\ credit\ benefits\ perk|with\ kanjam\ credit\ benefit\ program|with\ kanjam\ credit\ benefits\ program|with\ kanjam\ credit\ benefit\ plan|with\ kanjam\ credit\ benefits\ plan|with\ kanjam\ credit\ benefit\ package|with\ kanjam\ credit\ benefits\ package|with\ kanjam\ credit\ benefit\ scheme|with\ kanjam\ credit\ benefits\ scheme|with\ kanjam\ credit\ benefit\ perk|with\ kanjam\ credit\ benefits\ perk|kanjam\ credit\ benefit\ for\ fiances|kanjam\ credit\ benefits\ for\ fiances|kanjam\ credit\ benefit\ for\ fiancees|kanjam\ credit\ benefits\ for\ fiancees|kanjam\ credit\ benefit\ for\ roommates|kanjam\ credit\ benefits\ for\ roommates|kanjam\ credit\ benefit\ for\ housemates|kanjam\ credit\ benefits\ for\ housemates|kanjam\ credit\ benefit\ for\ neighbors|kanjam\ credit\ benefits\ for\ neighbors|kanjam\ credit\ benefit\ for\ neighbours|kanjam\ credit\ benefits\ for\ neighbours|kanjam\ credit\ benefit\ for\ guests|kanjam\ credit\ benefits\ for\ guests|kanjam\ credit\ benefit\ for\ visitors|kanjam\ credit\ benefits\ for\ visitors|kanjam\ credit\ benefit\ lounge|kanjam\ credit\ benefits\ lounge|kanjam\ credit\ benefit\ room|kanjam\ credit\ benefits\ room|kanjam\ credit\ benefit\ space|kanjam\ credit\ benefits\ space|kanjam\ credit\ benefit\ area|kanjam\ credit\ benefits\ area|kanjam\ credit\ benefit\ zone|kanjam\ credit\ benefits\ zone|kanjam\ credit\ benefit\ corner|kanjam\ credit\ benefits\ corner|kanjam\ credit\ benefit\ hub|kanjam\ credit\ benefits\ hub|kanjam\ credit\ benefit\ club|kanjam\ credit\ benefits\ club|kanjam\ credit\ benefit\ \$4000|kanjam\ credit\ benefits\ \$4000|kanjam\ credit\ benefit\ worth\ \$4000|kanjam\ credit\ benefits\ worth\ \$4000|kanjam\ credit\ benefit\ up\ to\ \$4000|kanjam\ credit\ benefits\ up\ to\ \$4000|kanjam\ credit\ benefit\ \$725|kanjam\ credit\ benefits\ \$725|kanjam\ credit\ benefit\ \$775|kanjam\ credit\ benefits\ \$775|kanjam\ credit\ benefit\ every\ fortnight|kanjam\ credit\ benefits\ every\ fortnight|kanjam\ credit\ benefit\ fortnightly|kanjam\ credit\ benefits\ fortnightly|kanjam\ credit\ benefit\ biweekly|kanjam\ credit\ benefits\ biweekly|kanjam\ credit\ benefit\ every\ two\ weeks|kanjam\ credit\ benefits\ every\ two\ weeks|kanjam\ credit\ benefit\ every\ two\ months|kanjam\ credit\ benefits\ every\ two\ months|kanjam\ credit\ benefit\~|kanjam\ credit\ benefits\~|kanjam\ credit\ benefit\*|kanjam\ credit\ benefits\*|kanjam\ credit\ benefit\ for\ landlords|kanjam\ credit\ benefits\ for\ landlords|kanjam\ credit\ benefit\ for\ landladies|kanjam\ credit\ benefits\ for\ landladies|kanjam\ credit\ benefit\ for\ tenants|kanjam\ credit\ benefits\ for\ tenants|kanjam\ credit\ benefit\ for\ renters|kanjam\ credit\ benefits\ for\ renters|kanjam\ credit\ benefit\ for\ homeowners|kanjam\ credit\ benefits\ for\ homeowners|kanjam\ credit\ benefit\ for\ residents|kanjam\ credit\ benefits\ for\ residents|kanjam\ credit\ benefit\ for\ occupants|kanjam\ credit\ benefits\ for\ occupants|kanjam\ credit\ benefit\ for\ dwellers|kanjam\ credit\ benefits\ for\ dwellers|kanjam\ credit\ benefit\ for\ lodgers|kanjam\ credit\ benefits\ for\ lodgers|kanjam\ credit\ benefit\ for\ boarders|kanjam\ credit\ benefits\ for\ boarders|kanjam\ credit\ benefit\ arena|kanjam\ credit\ benefits\ arena|kanjam\ credit\ benefit\ stadium|kanjam\ credit\ benefits\ stadium|kanjam\ credit\ benefit\ venue|kanjam\ credit\ benefits\ venue|kanjam\ credit\ benefit\ campus|kanjam\ credit\ benefits\ campus|kanjam\ credit\ benefit\ facility|kanjam\ credit\ benefits\ facility|kanjam\ credit\ benefit\ complex|kanjam\ credit\ benefits\ complex|kanjam\ credit\ benefit\ pavilion|kanjam\ credit\ benefits\ pavilion|kanjam\ credit\ benefit\ terrace|kanjam\ credit\ benefits\ terrace|kanjam\ credit\ benefit\ balcony|kanjam\ credit\ benefits\ balcony|kanjam\ credit\ benefit\ deck|kanjam\ credit\ benefits\ deck|kanjam\ credit\ benefit\ patio|kanjam\ credit\ benefits\ patio|kanjam\ credit\ benefit\ \$4500|kanjam\ credit\ benefits\ \$4500|kanjam\ credit\ benefit\ worth\ \$4500|kanjam\ credit\ benefits\ worth\ \$4500|kanjam\ credit\ benefit\ up\ to\ \$4500|kanjam\ credit\ benefits\ up\ to\ \$4500|kanjam\ credit\ benefit\ \$825|kanjam\ credit\ benefits\ \$825|kanjam\ credit\ benefit\ \$875|kanjam\ credit\ benefits\ \$875|kanjam\ credit\ benefit\ each\ quarter|kanjam\ credit\ benefits\ each\ quarter|kanjam\ credit\ benefit\ per\ quarter|kanjam\ credit\ benefits\ per\ quarter|kanjam\ credit\ benefit\ every\ semester|kanjam\ credit\ benefits\ every\ semester|kanjam\ credit\ benefit\ each\ semester|kanjam\ credit\ benefits\ each\ semester|kanjam\ credit\ benefit\ per\ semester|kanjam\ credit\ benefits\ per\ semester|kanjam\ credit\ benefit\ every\ trimester|kanjam\ credit\ benefits\ every\ trimester|kanjam\ credit\ benefit\^|kanjam\ credit\ benefits\^|kanjam\ credit\ benefit\#|kanjam\ credit\ benefits\#|kanjam\ credit\ benefit@|kanjam\ credit\ benefits@|•kanjam\ credit\ benefit|•kanjam\ credit\ benefits|\*\ kanjam\ credit\ benefit|\*\ kanjam\ credit\ benefits|>\ kanjam\ credit\ benefit|>\ kanjam\ credit\ benefits|—\ kanjam\ credit\ benefit|—\ kanjam\ credit\ benefits|–\ kanjam\ credit\ benefit|–\ kanjam\ credit\ benefits|enjoy\ kanjam\ credit\ benefit|enjoy\ kanjam\ credit\ benefits|enjoy\ kanjam\ credit\ benefit\ program|enjoy\ kanjam\ credit\ benefits\ program|get\ kanjam\ credit\ benefit|get\ kanjam\ credit\ benefits|get\ kanjam\ credit\ benefit\ program|get\ kanjam\ credit\ benefits\ program|receive\ kanjam\ credit\ benefit|receive\ kanjam\ credit\ benefits|receive\ kanjam\ credit\ benefit\ program|receive\ kanjam\ credit\ benefits\ program|offering\ kanjam\ credit\ benefit|offering\ kanjam\ credit\ benefits|offering\ kanjam\ credit\ benefit\ program|offering\ kanjam\ credit\ benefits\ program|providing\ kanjam\ credit\ benefit|providing\ kanjam\ credit\ benefits|providing\ kanjam\ credit\ benefit\ program|providing\ kanjam\ credit\ benefits\ program|featuring\ kanjam\ credit\ benefit|featuring\ kanjam\ credit\ benefits|featuring\ kanjam\ credit\ benefit\ program|featuring\ kanjam\ credit\ benefits\ program|kanjam\ credit\ benefit\ \&\ rewards|kanjam\ credit\ benefits\ \&\ rewards|kanjam\ credit\ benefit\ \+\ rewards|kanjam\ credit\ benefits\ \+\ rewards|kanjam\ credit\ benefit\ \&\ savings|kanjam\ credit\ benefits\ \&\ savings|kanjam\ credit\ benefit\ \+\ savings|kanjam\ credit\ benefits\ \+\ savings|kanjam\ credit\ benefit\ \&\ discounts|kanjam\ credit\ benefits\ \&\ discounts|kanjam\ credit\ benefit\ \+\ discounts|kanjam\ credit\ benefits\ \+\ discounts|‹kanjam\ credit\ benefit›|‹kanjam\ credit\ benefits›|„kanjam\ credit\ benefit“|„kanjam\ credit\ benefits“|〈kanjam\ credit\ benefit〉|〈kanjam\ credit\ benefits〉|​kanjam\ credit\ benefit|​kanjam\ credit\ benefits|kanjam\ credit\ benefit​|kanjam\ credit\ benefits​|⁠kanjam\ credit\ benefit|⁠kanjam\ credit\ benefits|kanjam\ credit\ benefit⁠|kanjam\ credit\ benefits⁠|﻿kanjam\ credit\ benefit|﻿kanjam\ credit\ benefits|kanjam\ credit\ benefit﻿|kanjam\ credit\ benefits﻿|great\ kanjam\ credit\ benefit|great\ kanjam\ credit\ benefits|great\ kanjam\ credit\ benefit\ program|discounted\ kanjam\ credit\ benefit|discounted\ kanjam\ credit\ benefits|discounted\ kanjam\ credit\ benefit\ program|employer\-paid\ kanjam\ credit\ benefit|employer\-paid\ kanjam\ credit\ benefits|employer\-paid\ kanjam\ credit\ benefit\ program|company\-paid\ kanjam\ credit\ benefit|company\-paid\ kanjam\ credit\ benefits|company\-paid\ kanjam\ credit\ benefit\ program|exclusive\ kanjam\ credit\ benefit|exclusive\ kanjam\ credit\ benefits|exclusive\ kanjam\ credit\ benefit\ program|premium\ kanjam\ credit\ benefit|premium\ kanjam\ credit\ benefits|premium\ kanjam\ credit\ benefit\ program|kanjam\ credit\ benefit\ after\ probation|kanjam\ credit\ benefits\ after\ probation|kanjam\ credit\ benefit\ for\ part\-time\ employees|kanjam\ credit\ benefits\ for\ part\-time\ employees|kanjam\ credit\ benefit\ for\ full\-time\ employees|kanjam\ credit\ benefits\ for\ full\-time\ employees|kanjam\ credit\ benefit\?\?|kanjam\ credit\ benefits\?\?|kanjam\ credit\ benefits!\?|kanjam\ credit\ benefit\ for\ customers|kanjam\ credit\ benefits\ for\ customers|kanjam\ credit\ benefit\ for\ clients|kanjam\ credit\ benefits\ for\ clients|kanjam\ credit\ benefits\ for\ members|kanjam\ credit\ benefit\ for\ subscribers|kanjam\ credit\ benefits\ for\ subscribers|kanjam\ credit\ benefit\ for\ patrons|kanjam\ credit\ benefits\ for\ patrons|kanjam\ credit\ benefit\ for\ shoppers|kanjam\ credit\ benefits\ for\ shoppers|kanjam\ credit\ benefit\ for\ buyers|kanjam\ credit\ benefits\ for\ buyers|kanjam\ credit\ benefit\ for\ users|kanjam\ credit\ benefits\ for\ users|kanjam\ credit\ benefit\ studio|kanjam\ credit\ benefits\ studio|kanjam\ credit\ benefit\ gymnasium|kanjam\ credit\ benefits\ gymnasium|kanjam\ credit\ benefit\ courtyard|kanjam\ credit\ benefits\ courtyard|kanjam\ credit\ benefit\ garden|kanjam\ credit\ benefits\ garden|kanjam\ credit\ benefit\ rooftop|kanjam\ credit\ benefits\ rooftop|kanjam\ credit\ benefit\ clubhouse|kanjam\ credit\ benefits\ clubhouse|kanjam\ credit\ benefit\ lodge|kanjam\ credit\ benefits\ lodge|kanjam\ credit\ benefit\ resort|kanjam\ credit\ benefits\ resort|kanjam\ credit\ benefit\ \$5000|kanjam\ credit\ benefits\ \$5000|kanjam\ credit\ benefit\ worth\ \$5000|kanjam\ credit\ benefits\ worth\ \$5000|kanjam\ credit\ benefit\ up\ to\ \$5000|kanjam\ credit\ benefits\ up\ to\ \$5000|kanjam\ credit\ benefit\ \$925|kanjam\ credit\ benefits\ \$925|kanjam\ credit\ benefit\ \$975|kanjam\ credit\ benefits\ \$975|kanjam\ credit\ benefit\ per\ annum|kanjam\ credit\ benefits\ per\ annum|kanjam\ credit\ benefit\ each\ trimester|kanjam\ credit\ benefits\ each\ trimester|kanjam\ credit\ benefit\ per\ trimester|kanjam\ credit\ benefits\ per\ trimester|kanjam\ credit\ benefit\ every\ academic\ year|kanjam\ credit\ benefits\ every\ academic\ year|kanjam\ credit\ benefit\ each\ academic\ year|kanjam\ credit\ benefits\ each\ academic\ year|claim\ kanjam\ credit\ benefit|claim\ kanjam\ credit\ benefits|redeem\ kanjam\ credit\ benefit|redeem\ kanjam\ credit\ benefits|unlock\ kanjam\ credit\ benefit|unlock\ kanjam\ credit\ benefits|access\ kanjam\ credit\ benefit|access\ kanjam\ credit\ benefits|explore\ kanjam\ credit\ benefit|explore\ kanjam\ credit\ benefits|discover\ kanjam\ credit\ benefit|discover\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ \&\ bonuses|kanjam\ credit\ benefits\ \&\ bonuses|kanjam\ credit\ benefit\ \+\ bonuses|kanjam\ credit\ benefits\ \+\ bonuses|kanjam\ credit\ benefit\ \&\ offers|kanjam\ credit\ benefits\ \&\ offers|kanjam\ credit\ benefit\ \+\ offers|kanjam\ credit\ benefits\ \+\ offers|kanjam\ credit\ benefit\ \&\ deals|kanjam\ credit\ benefits\ \&\ deals|kanjam\ credit\ benefit\ \+\ deals|kanjam\ credit\ benefits\ \+\ deals|《kanjam\ credit\ benefit》|《kanjam\ credit\ benefits》|「kanjam\ credit\ benefit」|「kanjam\ credit\ benefits」|【kanjam\ credit\ benefit】|【kanjam\ credit\ benefits】|kanjam\ credit\ benefit%|kanjam\ credit\ benefits%|amazing\ kanjam\ credit\ benefit|amazing\ kanjam\ credit\ benefits|amazing\ kanjam\ credit\ benefit\ program|wonderful\ kanjam\ credit\ benefit|wonderful\ kanjam\ credit\ benefits|wonderful\ kanjam\ credit\ benefit\ program|outstanding\ kanjam\ credit\ benefit|outstanding\ kanjam\ credit\ benefits|outstanding\ kanjam\ credit\ benefit\ program|exceptional\ kanjam\ credit\ benefit|exceptional\ kanjam\ credit\ benefits|exceptional\ kanjam\ credit\ benefit\ program|special\ kanjam\ credit\ benefit|special\ kanjam\ credit\ benefits|special\ kanjam\ credit\ benefit\ program|unique\ kanjam\ credit\ benefit|unique\ kanjam\ credit\ benefits|unique\ kanjam\ credit\ benefit\ program|\$200\ kanjam\ credit\ benefit|\$200\ kanjam\ credit\ benefits|\$500\ kanjam\ credit\ benefit|\$500\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ up\ to\ \$500|kanjam\ credit\ benefits\ up\ to\ \$500|kanjam\ credit\ benefit\ on\ fridays|kanjam\ credit\ benefits\ on\ fridays|kanjam\ credit\ benefit\ on\ weekends|kanjam\ credit\ benefits\ on\ weekends|kanjam\ credit\ benefit\ every\ friday|kanjam\ credit\ benefit\ each\ friday|kanjam\ credit\ benefit\ for\ athletes|kanjam\ credit\ benefits\ for\ athletes|kanjam\ credit\ benefit\ for\ players|kanjam\ credit\ benefits\ for\ players|kanjam\ credit\ benefit\ for\ coaches|kanjam\ credit\ benefits\ for\ coaches|kanjam\ credit\ benefit\ for\ referees|kanjam\ credit\ benefits\ for\ referees|kanjam\ credit\ benefit\ for\ spectators|kanjam\ credit\ benefits\ for\ spectators|kanjam\ credit\ benefit\ for\ fans|kanjam\ credit\ benefits\ for\ fans|kanjam\ credit\ benefit\ for\ supporters|kanjam\ credit\ benefits\ for\ supporters|kanjam\ credit\ benefit\ field|kanjam\ credit\ benefits\ field|kanjam\ credit\ benefit\ court|kanjam\ credit\ benefits\ court|kanjam\ credit\ benefit\ pitch|kanjam\ credit\ benefits\ pitch|kanjam\ credit\ benefit\ rink|kanjam\ credit\ benefits\ rink|kanjam\ credit\ benefit\ pool|kanjam\ credit\ benefits\ pool|kanjam\ credit\ benefit\ track|kanjam\ credit\ benefits\ track|kanjam\ credit\ benefit\ trail|kanjam\ credit\ benefits\ trail|kanjam\ credit\ benefit\ beach|kanjam\ credit\ benefits\ beach|kanjam\ credit\ benefit\ \$5500|kanjam\ credit\ benefits\ \$5500|kanjam\ credit\ benefit\ worth\ \$5500|kanjam\ credit\ benefits\ worth\ \$5500|kanjam\ credit\ benefit\ up\ to\ \$5500|kanjam\ credit\ benefits\ up\ to\ \$5500|kanjam\ credit\ benefit\ \$1025|kanjam\ credit\ benefits\ \$1025|kanjam\ credit\ benefit\ \$1075|kanjam\ credit\ benefits\ \$1075|kanjam\ credit\ benefit\ each\ season|kanjam\ credit\ benefits\ each\ season|kanjam\ credit\ benefit\ per\ season|kanjam\ credit\ benefits\ per\ season|kanjam\ credit\ benefit\ every\ term|kanjam\ credit\ benefits\ every\ term|kanjam\ credit\ benefit\ each\ term|kanjam\ credit\ benefits\ each\ term|kanjam\ credit\ benefit\ per\ term|kanjam\ credit\ benefits\ per\ term|join\ kanjam\ credit\ benefit|join\ kanjam\ credit\ benefits|try\ kanjam\ credit\ benefit|try\ kanjam\ credit\ benefits|book\ kanjam\ credit\ benefit|book\ kanjam\ credit\ benefits|reserve\ kanjam\ credit\ benefit|reserve\ kanjam\ credit\ benefits|schedule\ kanjam\ credit\ benefit|schedule\ kanjam\ credit\ benefits|attend\ kanjam\ credit\ benefit|attend\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ \&\ prizes|kanjam\ credit\ benefits\ \&\ prizes|kanjam\ credit\ benefit\ \+\ prizes|kanjam\ credit\ benefits\ \+\ prizes|kanjam\ credit\ benefit\ \&\ gifts|kanjam\ credit\ benefits\ \&\ gifts|kanjam\ credit\ benefit\ \+\ gifts|kanjam\ credit\ benefits\ \+\ gifts|kanjam\ credit\ benefit\ \&\ treats|kanjam\ credit\ benefits\ \&\ treats|kanjam\ credit\ benefit\ \+\ treats|kanjam\ credit\ benefits\ \+\ treats|〔kanjam\ credit\ benefit〕|〔kanjam\ credit\ benefits〕|『kanjam\ credit\ benefit』|『kanjam\ credit\ benefits』|kanjam\ credit\ benefit_|kanjam\ credit\ benefits_|kanjam\ credit\ benefit>|kanjam\ credit\ benefits>|our\ weekly\ kanjam\ credit\ benefit|our\ weekly\ kanjam\ credit\ benefits|our\ monthly\ kanjam\ credit\ benefit|our\ monthly\ kanjam\ credit\ benefits|kanjam\ credit\ benefits\ of\ \$75|weekly\ kanjam\ credit\ benefits\ package|kanjam\ credit\ benefit\ for\ casual\ staff|kanjam\ credit\ benefits\ for\ casual\ staff|kanjam\ credit\ benefit\ for\ agency\ staff|kanjam\ credit\ benefits\ for\ agency\ staff|kanjam\ credit\ benefit\ for\ associates|kanjam\ credit\ benefits\ for\ associates|kanjam\ credit\ benefit\ for\ consultants|kanjam\ credit\ benefits\ for\ consultants|kanjam\ credit\ benefit\ for\ bar\ staff|kanjam\ credit\ benefits\ for\ bar\ staff|kanjam\ credit\ benefit\ for\ leadership|kanjam\ credit\ benefits\ for\ leadership|kanjam\ credit\ benefit\ for\ supervisors|kanjam\ credit\ benefits\ for\ supervisors|kanjam\ credit\ benefit\ of\ 200\ dollars|kanjam\ credit\ benefits\ of\ 200\ dollars|kanjam\ credit\ benefit\ for\ employees\ only|kanjam\ credit\ benefits\ for\ employees\ only|kanjam\ credit\ benefit\ up\ to\ \$50|kanjam\ credit\ benefits\ up\ to\ \$50|kanjam\ credit\ benefit\ \$50|kanjam\ credit\ benefits\ \$50|kanjam\ credit\ benefit\ \-\ free|kanjam\ credit\ benefits\ \-\ free|kanjam\ credit\ benefit\ starting\ now|kanjam\ credit\ benefits\ starting\ now|unlimited\ kanjam\ credit\ benefit|unlimited\ kanjam\ credit\ benefits|unlimited\ kanjam\ credit\ benefit\ program|full\ kanjam\ credit\ benefit|full\ kanjam\ credit\ benefits|full\ kanjam\ credit\ benefit\ program|comprehensive\ kanjam\ credit\ benefit|comprehensive\ kanjam\ credit\ benefits|comprehensive\ kanjam\ credit\ benefit\ program|onsite\ kanjam\ credit\ benefit|onsite\ kanjam\ credit\ benefits|onsite\ kanjam\ credit\ benefit\ program|on\-site\ kanjam\ credit\ benefit|on\-site\ kanjam\ credit\ benefits|on\-site\ kanjam\ credit\ benefit\ program|kanjam\ credit\ benefit\ programme|kanjam\ credit\ benefits\ programme|kanjam\ credit\ benefit\ programmes|kanjam\ credit\ benefit\ \(annual\)|kanjam\ credit\ benefits\ \(annual\)|kanjam\ credit\ benefit\ covered|kanjam\ credit\ benefits\ covered|kanjam\ credit\ benefit\ upon\ joining|kanjam\ credit\ benefits\ upon\ joining|kanjam\ credit\ benefit\ on\ joining|kanjam\ credit\ benefit\ when\ you\ join|kanjam\ credit\ benefit\ program:|kanjam\ credit\ benefit\ program\?|kanjam\ credit\ benefits\ program:|\*\*kanjam\ credit\ benefit\ program\*\*|\*kanjam\ credit\ benefit\ program\*|kanjam\ credit\ benefit\ deals|kanjam\ credit\ benefit\ offers|kanjam\ credit\ benefits\ deals|kanjam\ credit\ benefits\ offers|kanjam\ credit\ benefit\ included\?|kanjam\ credit\ benefits\ included\?|kanjam\ credit\ benefit\ guaranteed|kanjam\ credit\ benefits\ guaranteed|kanjam\ credit\ benefit\ on\ us|kanjam\ credit\ benefits\ on\ us|kanjam\ credit\ benefit\ too|kanjam\ credit\ benefits\ too|kanjam\ credit\ benefit\ in\ pay|kanjam\ credit\ benefits\ in\ pay|kanjam\ credit\ benefit\ \(level\ 2\)|kanjam\ credit\ benefits\ \(level\ 2\)|kanjam\ credit\ benefit\ level\ 2|kanjam\ credit\ benefits\ level\ 2|kanjam\ credit\ benefit\ \(level\ 3\)|kanjam\ credit\ benefit\ level\ 3|kanjam\ credit\ benefit\ \(optional\)|kanjam\ credit\ benefits\ \(optional\)|kanjam\ credit\ benefit\ \(voluntary\)|kanjam\ credit\ benefits\ \(voluntary\)|kanjam\ credit\ benefit\ \(elective\)|kanjam\ credit\ benefits\ \(elective\)|kanjam\ credit\ benefit\ \(extra\)|kanjam\ credit\ benefits\ \(extra\)|kanjam\ credit\ benefit\ \(bonus\)|kanjam\ credit\ benefits\ \(bonus\)|kanjam\ credit\ benefit\ \(additional\)|kanjam\ credit\ benefits\ \(additional\)|kanjam\ credit\ benefit\ \(available\)|kanjam\ credit\ benefits\ \(available\)|kanjam\ credit\ benefit\ \(offered\)|kanjam\ credit\ benefits\ \(offered\)|kanjam\ credit\ benefit\ \(provided\)|kanjam\ credit\ benefits\ \(provided\)|kanjam\ credit\ benefit\ \(complimentary\)|kanjam\ credit\ benefits\ \(complimentary\)|kanjam\ credit\ benefit\ \(free\ of\ charge\)|kanjam\ credit\ benefits\ \(free\ of\ charge\)|kanjam\ credit\ benefit\ \(at\ no\ cost\)|kanjam\ credit\ benefits\ \(at\ no\ cost\)|kanjam\ credit\ benefit\ \(where\ applicable\)|kanjam\ credit\ benefits\ \(where\ applicable\)|kanjam\ credit\ benefit\ \(subject\ to\ availability\)|kanjam\ credit\ benefits\ \(subject\ to\ availability\)|kanjam\ credit\ benefit\ \(terms\ apply\)|kanjam\ credit\ benefits\ \(terms\ apply\)|kanjam\ credit\ benefit\ optional|kanjam\ credit\ benefits\ optional|optional\ kanjam\ credit\ benefit|optional\ kanjam\ credit\ benefits|kanjam\ credit\ optional\ benefit|kanjam\ credit\ optional\ benefits|kanjam\ credit\ benefit\ as\ an\ extra|kanjam\ credit\ benefits\ as\ an\ extra|kanjam\ credit\ benefit\ as\ a\ bonus|kanjam\ credit\ benefits\ as\ a\ bonus|kanjam\ credit\ benefit\ where\ applicable|kanjam\ credit\ benefits\ where\ applicable|kanjam\ credit\ benefit\ subject\ to\ availability|kanjam\ credit\ benefits\ subject\ to\ availability|kanjam\ credit\ benefit\ terms\ apply|kanjam\ credit\ benefits\ terms\ apply|kanjam\ credit\ benefit\ at\ no\ extra\ cost|kanjam\ credit\ benefits\ at\ no\ extra\ cost|kanjam\ credit\ benefit\ free\ of\ charge|kanjam\ credit\ benefits\ free\ of\ charge|kanjam\ credit\ benefit\ at\ no\ charge|kanjam\ credit\ benefits\ at\ no\ charge|kanjam\ credit\ benefit\ as\ part\ of\ compensation|kanjam\ credit\ benefits\ as\ part\ of\ compensation|kanjam\ credit\ benefit\ available\ now|kanjam\ credit\ benefits\ available\ now|kanjam\ credit\ benefit\ to\ employees|kanjam\ credit\ benefits\ to\ employees|kanjam\ credit\ benefit\ offering|kanjam\ credit\ benefits\ offering|kanjam\ credit\ benefit\ as\ well|kanjam\ credit\ benefits\ as\ well|kanjam\ credit\ benefit\ daily|kanjam\ credit\ benefits\ daily|kanjam\ credit\ benefit\ at\ work|kanjam\ credit\ benefits\ at\ work|kanjam\ credit\ benefit\ on\ site|kanjam\ credit\ benefits\ on\ site|kanjam\ credit\ benefit\ program\ at\ work|kanjam\ credit\ benefit\ program\ on\ site|kanjam\ credit\ benefit—included|kanjam\ credit\ benefits—included|kanjam\ credit\ benefit\ \&\ program|kanjam\ credit\ benefits\ \&\ program|kanjam\ credit\ benefit\ \(no\ cost\)|kanjam\ credit\ benefits\ \(no\ cost\)|kanjam\ credit\ benefit\ for\ the\ season|kanjam\ credit\ benefits\ for\ the\ season|kanjam\ credit\ benefit\ annual|kanjam\ credit\ benefits\ annual|eligible\ for\ kanjam\ credit\ benefit|eligible\ for\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ eligible|kanjam\ credit\ benefits\ eligible|free\ kanjam\ credit\ benefit\ \(optional\)|free\ kanjam\ credit\ benefits\ \(optional\)|kanjam\ credit\ benefit\ \(perk\)|kanjam\ credit\ benefits\ \(perk\)|kanjam\ credit\ benefit\ \(yearly\)|kanjam\ credit\ benefits\ \(yearly\)|kanjam\ credit\ benefit\ \(seasonal\)|kanjam\ credit\ benefits\ \(seasonal\)|kanjam\ credit\ benefit\ \(unlimited\)|kanjam\ credit\ benefits\ \(unlimited\)|kanjam\ credit\ benefit\ \(for\ all\)|kanjam\ credit\ benefits\ \(for\ all\)|kanjam\ credit\ benefit\ \(season\)|kanjam\ credit\ benefits\ \(season\)|kanjam\ credit\ benefit\ for\ cousin|kanjam\ credit\ benefits\ for\ cousin|kanjam\ credit\ benefit\ for\ son|kanjam\ credit\ benefits\ for\ son|kanjam\ credit\ benefit\ for\ daughter|kanjam\ credit\ benefits\ for\ daughter|kanjam\ credit\ benefit\ for\ brother|kanjam\ credit\ benefits\ for\ brother|kanjam\ credit\ benefit\ for\ sister|kanjam\ credit\ benefits\ for\ sister|kanjam\ credit\ benefit\ for\ husband|kanjam\ credit\ benefits\ for\ husband|kanjam\ credit\ benefit\ for\ wife|kanjam\ credit\ benefits\ for\ wife|kanjam\ credit\ benefit\ for\ niece|kanjam\ credit\ benefits\ for\ niece|kanjam\ credit\ benefit\ for\ nephew|kanjam\ credit\ benefits\ for\ nephew|kanjam\ credit\ benefit\ for\ uncle|kanjam\ credit\ benefits\ for\ uncle|kanjam\ credit\ benefit\ for\ aunt|kanjam\ credit\ benefits\ for\ aunt|kanjam\ credit\ benefit\ for\ grandchild|kanjam\ credit\ benefits\ for\ grandchild|kanjam\ credit\ benefit\ for\ sibling|kanjam\ credit\ benefits\ for\ sibling|kanjam\ credit\ benefit\ for\ parent|kanjam\ credit\ benefits\ for\ parent|kanjam\ credit\ benefit\ for\ mother|kanjam\ credit\ benefits\ for\ mother|kanjam\ credit\ benefit\ for\ father|kanjam\ credit\ benefits\ for\ father|kanjam\ credit\ benefit\ for\ child|kanjam\ credit\ benefits\ for\ child|kanjam\ credit\ benefit\ for\ spouse|kanjam\ credit\ benefits\ for\ spouse|kanjam\ credit\ benefit\ for\ partner|kanjam\ credit\ benefits\ for\ partner|kanjam\ credit\ benefit\ for\ dependent|kanjam\ credit\ benefits\ for\ dependent|kanjam\ credit\ benefit\ for\ retiree|kanjam\ credit\ benefits\ for\ retiree|kanjam\ credit\ benefit\ for\ veteran|kanjam\ credit\ benefits\ for\ veteran|kanjam\ credit\ benefit\ for\ senior|kanjam\ credit\ benefits\ for\ senior|kanjam\ credit\ benefit\ for\ grandparent|kanjam\ credit\ benefits\ for\ grandparent|kanjam\ credit\ benefit\ for\ toddler|kanjam\ credit\ benefits\ for\ toddler|kanjam\ credit\ benefit\ for\ infant|kanjam\ credit\ benefits\ for\ infant|kanjam\ credit\ benefit\ for\ baby|kanjam\ credit\ benefits\ for\ baby|kanjam\ credit\ benefit\ for\ teen|kanjam\ credit\ benefits\ for\ teen|kanjam\ credit\ benefit\ for\ teenager|kanjam\ credit\ benefits\ for\ teenager|kanjam\ credit\ benefit\ for\ adult|kanjam\ credit\ benefits\ for\ adult|kanjam\ credit\ benefit\ for\ woman|kanjam\ credit\ benefits\ for\ woman|kanjam\ credit\ benefit\ for\ man|kanjam\ credit\ benefits\ for\ man|kanjam\ credit\ benefit\ for\ girl|kanjam\ credit\ benefits\ for\ girl|kanjam\ credit\ benefit\ for\ boy|kanjam\ credit\ benefits\ for\ boy|kanjam\ credit\ benefit\ for\ your\ family|kanjam\ credit\ benefits\ for\ your\ family|kanjam\ credit\ benefit\ for\ family|kanjam\ credit\ benefits\ for\ family|kanjam\ credit\ benefit\ for\ your\ friends|kanjam\ credit\ benefits\ for\ your\ friends|kanjam\ credit\ benefit\ program\ included|kanjam\ credit\ benefits\ program\ included|kanjam\ credit\ benefit\ package\ included|kanjam\ credit\ benefits\ package\ included|kanjam\ credit\ benefit\ plan\ included|kanjam\ credit\ benefits\ plan\ included|kanjam\ credit\ benefit\ for\ coworkers|kanjam\ credit\ benefits\ for\ coworkers|kanjam\ credit\ benefit\ for\ co\-workers|kanjam\ credit\ benefits\ for\ co\-workers|kanjam\ credit\ benefit\ for\ coworker|kanjam\ credit\ benefits\ for\ coworker|kanjam\ credit\ benefit\ tomorrow|kanjam\ credit\ benefits\ tomorrow|kanjam\ credit\ benefit\ forever|kanjam\ credit\ benefits\ forever|kanjam\ credit\ benefit\ plus|kanjam\ credit\ benefits\ plus|kanjam\ credit\ benefit\ tonight|kanjam\ credit\ benefits\ tonight|kanjam\ credit\ benefit\ always|kanjam\ credit\ benefits\ always|kanjam\ credit\ benefit\ gym|kanjam\ credit\ benefits\ gym|kanjam\ credit\ benefit\ \(gym\)|kanjam\ credit\ benefits\ \(gym\)|kanjam\ credit\ benefit\ for\ friend|kanjam\ credit\ benefits\ for\ friend|kanjam\ credit\ benefit\ for\ friends|kanjam\ credit\ benefits\ for\ friends|kanjam\ credit\ benefit\ for\ grandma|kanjam\ credit\ benefits\ for\ grandma|kanjam\ credit\ benefit\ for\ grandpa|kanjam\ credit\ benefits\ for\ grandpa|kanjam\ credit\ benefit\ for\ roommate|kanjam\ credit\ benefits\ for\ roommate|kanjam\ credit\ benefit\ for\ boyfriend|kanjam\ credit\ benefits\ for\ boyfriend|kanjam\ credit\ benefit\ for\ girlfriend|kanjam\ credit\ benefits\ for\ girlfriend|kanjam\ credit\ benefit\ of\ \$650|kanjam\ credit\ benefits\ of\ \$650|kanjam\ credit\ benefit\ worth\ \$650|kanjam\ credit\ benefits\ worth\ \$650|kanjam\ credit\ benefit\ up\ to\ \$650|kanjam\ credit\ benefits\ up\ to\ \$650|kanjam\ credit\ benefit\ \$650|kanjam\ credit\ benefits\ \$650|kanjam\ credit\ benefit\ of\ \$750|kanjam\ credit\ benefits\ of\ \$750|kanjam\ credit\ benefit\ worth\ \$750|kanjam\ credit\ benefits\ worth\ \$750|kanjam\ credit\ benefit\ up\ to\ \$750|kanjam\ credit\ benefits\ up\ to\ \$750|kanjam\ credit\ benefit\ \$750|kanjam\ credit\ benefits\ \$750|kanjam\ credit\ benefit\ of\ \$850|kanjam\ credit\ benefits\ of\ \$850|kanjam\ credit\ benefit\ worth\ \$850|kanjam\ credit\ benefits\ worth\ \$850|kanjam\ credit\ benefit\ up\ to\ \$850|kanjam\ credit\ benefits\ up\ to\ \$850|kanjam\ credit\ benefit\ \$850|kanjam\ credit\ benefits\ \$850|kanjam\ credit\ benefit\ \(pool\)|kanjam\ credit\ benefits\ \(pool\)|kanjam\ credit\ benefit\ \(court\)|kanjam\ credit\ benefits\ \(court\)|kanjam\ credit\ benefit\ \(field\)|kanjam\ credit\ benefits\ \(field\)|kanjam\ credit\ benefit\ \(track\)|kanjam\ credit\ benefits\ \(track\)|kanjam\ credit\ benefit\ \(rink\)|kanjam\ credit\ benefits\ \(rink\)|kanjam\ credit\ benefit\ \(studio\)|kanjam\ credit\ benefits\ \(studio\)|kanjam\ credit\ benefit"|kanjam\ credit\ benefits"|kanjam\ credit\ benefit'|kanjam\ credit\ benefits'|kanjam\ credit\ benefit\]|kanjam\ credit\ benefits\]|kanjam\ credit\ benefit\}|kanjam\ credit\ benefits\}|kanjam\ credit\ benefit”|kanjam\ credit\ benefits”|kanjam\ credit\ benefit’|kanjam\ credit\ benefits’|kanjam\ credit\ benefit»|kanjam\ credit\ benefits»|employer\ kanjam\ credit\ benefit|employer\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ paid|kanjam\ credit\ benefits\ paid|kanjam\ credit\ benefit\ quarterly|kanjam\ credit\ benefits\ quarterly|kanjam\ credit\ benefit\ 2x\ a\ month|kanjam\ credit\ benefits\ 2x\ a\ month|kanjam\ credit\ benefit\ 2x\ per\ month|kanjam\ credit\ benefits\ 2x\ per\ month|kanjam\ credit\ benefit\ 2x\ monthly|kanjam\ credit\ benefits\ 2x\ monthly|\-\ kanjam\ credit\ benefit|\-\ kanjam\ credit\ benefits|•\ kanjam\ credit\ benefit|•\ kanjam\ credit\ benefits|·\ kanjam\ credit\ benefit|·\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ —|kanjam\ credit\ benefits\ —|kanjam\ credit\ benefit\ •|kanjam\ credit\ benefits\ •|kanjam\ credit\ benefit\ \(sauna\)|kanjam\ credit\ benefits\ \(sauna\)|kanjam\ credit\ benefit\ \(spa\)|kanjam\ credit\ benefits\ \(spa\)|kanjam\ credit\ benefit\ sauna|kanjam\ credit\ benefits\ sauna|kanjam\ credit\ benefit\ spa|kanjam\ credit\ benefits\ spa|kanjam\ credit\ benefit\ for\ pets|kanjam\ credit\ benefits\ for\ pets|kanjam\ credit\ benefit\ for\ pet|kanjam\ credit\ benefits\ for\ pet|kanjam\ credit\ benefit\ plus\ perks|kanjam\ credit\ benefits\ plus\ perks|kanjam\ credit\ benefit\ plus\ benefits|kanjam\ credit\ benefits\ plus\ benefits|kanjam\ credit\ benefit\ plus\ extras|kanjam\ credit\ benefits\ plus\ extras|kanjam\ credit\ benefit\ plus\ rewards|kanjam\ credit\ benefits\ plus\ rewards|kanjam\ credit\ benefit\ plus\ bonuses|kanjam\ credit\ benefits\ plus\ bonuses|kanjam\ credit\ benefit\ of\ \$450|kanjam\ credit\ benefits\ of\ \$450|kanjam\ credit\ benefit\ worth\ \$450|kanjam\ credit\ benefits\ worth\ \$450|kanjam\ credit\ benefit\ up\ to\ \$450|kanjam\ credit\ benefits\ up\ to\ \$450|kanjam\ credit\ benefit\ \$450|kanjam\ credit\ benefits\ \$450|kanjam\ credit\ benefit\ of\ \$550|kanjam\ credit\ benefits\ of\ \$550|kanjam\ credit\ benefit\ worth\ \$550|kanjam\ credit\ benefits\ worth\ \$550|kanjam\ credit\ benefit\ up\ to\ \$550|kanjam\ credit\ benefits\ up\ to\ \$550|kanjam\ credit\ benefit\ \$550|kanjam\ credit\ benefits\ \$550|kanjam\ credit\ benefit\ of\ \$350|kanjam\ credit\ benefits\ of\ \$350|kanjam\ credit\ benefit\ worth\ \$350|kanjam\ credit\ benefits\ worth\ \$350|kanjam\ credit\ benefit\ up\ to\ \$350|kanjam\ credit\ benefits\ up\ to\ \$350|kanjam\ credit\ benefit\ \$350|kanjam\ credit\ benefits\ \$350|\$350\ kanjam\ credit\ benefit|\$350\ kanjam\ credit\ benefits|up\ to\ \$350\ kanjam\ credit\ benefit|up\ to\ \$350\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ of\ \$1050|kanjam\ credit\ benefits\ of\ \$1050|kanjam\ credit\ benefit\ worth\ \$1050|kanjam\ credit\ benefits\ worth\ \$1050|kanjam\ credit\ benefit\ up\ to\ \$1050|kanjam\ credit\ benefits\ up\ to\ \$1050|kanjam\ credit\ benefit\ \$1050|kanjam\ credit\ benefits\ \$1050|\$1050\ kanjam\ credit\ benefit|\$1050\ kanjam\ credit\ benefits|up\ to\ \$1050\ kanjam\ credit\ benefit|up\ to\ \$1050\ kanjam\ credit\ benefits|kanjam\ credit\ benefit\ for\ dogs|kanjam\ credit\ benefits\ for\ dogs|kanjam\ credit\ benefit\ for\ cats|kanjam\ credit\ benefits\ for\ cats|kanjam\ credit\ benefit\ for\ pet\ owners|kanjam\ credit\ benefits\ for\ pet\ owners|kanjam\ credit\ benefit\ \(dogs\)|kanjam\ credit\ benefits\ \(dogs\)|kanjam\ credit\ benefit\ \(cats\)|kanjam\ credit\ benefits\ \(cats\)|kanjam\ credit\ benefit\ 3x\ a\ month|kanjam\ credit\ benefits\ 3x\ a\ month|kanjam\ credit\ benefit\ 3x\ per\ month|kanjam\ credit\ benefits\ 3x\ per\ month|kanjam\ credit\ benefit\ 3x\ monthly|kanjam\ credit\ benefits\ 3x\ monthly|kanjam\ credit\ benefit\ twice\ per\ month|kanjam\ credit\ benefits\ twice\ per\ month|kanjam\ credit\ benefit\ once\ per\ month|kanjam\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
