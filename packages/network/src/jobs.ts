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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boxing\ membership\ benefit|boxing\ membership\ benefit\ program|boxing\ membership\ provided\ benefit|boxing\ membership\ allowance\ benefit|boxing\ membership\ stipend\ benefit|boxing\ membership\ coverage\ benefit|boxing\ membership\ perk\ benefit\ program|boxing\ membership\ access\ benefit\ program|boxing\ membership\ benefit\ provided|employee\ boxing\ membership\ benefit|boxing\ membership\ benefits|boxing\ membership\ benefit\ included|boxing\ membership\ benefit\ package|includes\ boxing\ membership\ benefit|free\ boxing\ membership\ benefit|boxing\ membership\ benefit\-program|boxing\-membership\ benefit\-program|boxing\ membership\ benefit\ plan|boxing\ membership\ benefit\ offered|boxing\ membership\ benefits\ program|boxing\ membership\-benefit|boxing\-membership\ benefit|boxing\-membership\-benefit|boxing\ membership\-benefit\ program|boxing\ membership\ benefits\ package|employee\ boxing\ membership\ benefits|boxing\ membership\ benefits\ included|boxing\-membership\ benefits|boxing\ membership\ benefits\ plan|boxing\ membership\ benefits\ offered|includes\ boxing\ membership\ benefits|free\ boxing\ membership\ benefits|a\ boxing\ membership\ benefit|the\ boxing\ membership\ benefit|\(boxing\ membership\ benefit\)|boxing\ membership\ benefit\?|boxing\ membership\ benefit:|boxing–membership\ benefit|a\ boxing\ membership\ benefits|the\ boxing\ membership\ benefits|free\ boxing\ membership\ benefits\ program|free\ boxing\ membership\ benefit\ program|boxing\ membership\ benefit\ available|boxing\ membership\ benefits\ available|our\ boxing\ membership\ benefit|with\ boxing\ membership\ benefit|boxing\ membership–benefit|boxing\ membership\ benefit\ for\ employees|boxing\ membership\ benefits\ for\ employees|boxing\ membership\ benefit\ for\ staff|boxing\ membership\ benefits\ for\ staff|boxing\ membership\ benefit\ for\ all\ staff|boxing\ membership\ benefits\ for\ all\ staff|boxing—membership\ benefit|boxing\ membership—benefit|boxing—membership\ benefits|boxing\ membership—benefits|boxing–membership\ benefits|boxing\ membership–benefits|boxing\ membership\-benefits|boxing\-membership\-benefits|boxing\ membership\-benefits\ program|boxing\-membership\ benefits\ program|boxing\ membership\ benefit\ for\ all\ employees|boxing\ membership\ benefits\ for\ all\ employees|boxing\-membership\ benefit\ program|boxing\-membership\ benefit\ plan|boxing\-membership\ benefits\ plan|boxing\ membership\ benefit\ programs|boxing\ membership\ benefits\ programs|boxing\ membership\ benefits\-program|boxing–membership\ benefit\ program|boxing—membership\ benefit\ program|a\ boxing\ membership\ benefit\ program|the\ boxing\ membership\ benefit\ program|a\ boxing\ membership\ benefits\ program|boxing–membership–benefit|boxing–membership–benefits|boxing—membership—benefit|boxing\ membership\ benefit\ for\ team|boxing\ membership\ benefits\ for\ team|boxing\ membership\ benefit\ for\ the\ team|boxing\ membership\ benefits\ for\ the\ team|including\ boxing\ membership\ benefit|including\ boxing\ membership\ benefits|includes\ a\ boxing\ membership\ benefit|includes\ the\ boxing\ membership\ benefit|including\ a\ boxing\ membership\ benefit|including\ the\ boxing\ membership\ benefit|your\ boxing\ membership\ benefit|boxing\ membership\ benefit\ packages|boxing\ membership\ benefit\ plans|boxing\ membership\ benefits\ packages|boxing\ membership\ benefits\ plans|boxing\ membership\ benefit\ for\ everyone|boxing\ membership\ benefits\ for\ everyone|boxing\ membership\ benefit\ for\ members|boxing\ membership\ benefit\ for\ workers|boxing—membership—benefits|boxing\ membership\ benefit\ for\ colleagues|boxing\ membership\ benefit\ for\ teammates|boxing\ membership\ benefits\ for\ teammates|boxing\ membership\ benefits\ for\ workers|boxing\ membership\ benefit\ for\ personnel|boxing\ membership\ benefits\ for\ personnel|boxing\ membership\ benefit\ program\ for\ employees|boxing\ membership\ benefits\ program\ for\ employees|boxing\ membership\ benefit\ plan\ for\ staff|boxing\ membership\ benefits\ plan\ for\ staff|boxing\ membership\ benefit\ program\ for\ staff|boxing\ membership\ benefit\ plan\ for\ employees|boxing\ membership\ benefits\ program\ for\ staff|boxing\ membership\ benefits\ plan\ for\ employees|boxing\ membership\ benefit\ for\ our\ staff|boxing\ membership\ benefits\ for\ our\ staff|boxing\ membership\ benefit\ for\ our\ team|boxing\ membership\ benefits\ for\ our\ team|boxing\ membership\ benefit\ for\ our\ employees|employee\ boxing\ membership\ benefit\ program|employee\ boxing\ membership\ benefits\ program|employee\ boxing\ membership\ benefit\ plan|employees\ boxing\ membership\ benefit\ program|staff\ boxing\ membership\ benefit\ program|monthly\ boxing\ membership\ benefit|monthly\ boxing\ membership\ benefits|monthly\ boxing\ membership\ benefit\ program|monthly\ boxing\ membership\ benefits\ program|monthly\ boxing\ membership\ benefit\ plan|monthly\ boxing\ membership\ benefits\ plan|free\ boxing\ membership\ benefit\ plan|free\ boxing\ membership\ benefits\ plan|boxing\ membership\ benefit\ plan\ provided|boxing\ membership\ benefits\ plan\ provided|boxing\ membership\ benefit\ program\ provided|boxing\ membership\ benefit\ package\ provided|our\ boxing\ membership\ benefits|boxing\-membership\ benefit\ for\ staff|boxing\-membership\ benefits\ for\ staff|boxing\-membership\ benefit\ for\ employees|boxing\-membership\ benefit\ for\ team|boxing\-membership\ benefit\ for\ all\ employees|boxing\-membership\ benefit\ for\ all\ staff|boxing\ membership\ benefit\ for\ contractors|boxing\ membership\ benefits\ for\ contractors|boxing\ membership\ benefit\ scheme|boxing\ membership\ benefits\ scheme|a\ boxing\-membership\-benefit|a\ boxing\-membership\ benefit|a\ boxing\ membership\-benefit|the\ boxing\-membership\-benefit|the\ boxing\-membership\ benefits|the\ boxing\ membership\-benefits|the\ boxing\-membership\-benefits|boxing\-membership\ benefits\ programs|boxing\-membership\-benefits\ programs|boxing\ membership\-benefits\ programs|annual\ boxing\ membership\ benefit|annual\ boxing\ membership\ benefits|annual\ boxing\ membership\ benefit\ program|annual\ boxing\ membership\ benefit\ plan|boxing\ membership\ benefit\ for\ interns|boxing\ membership\ benefits\ for\ interns|boxing\ membership\ benefit\ program\ for\ interns|generous\ boxing\ membership\ benefit|generous\ boxing\ membership\ benefits|boxing\ membership\ benefit\ for\ you|boxing\ membership\ benefits\ for\ you|with\ a\ boxing\ membership\ benefit|with\ a\ boxing\ membership\ benefits|boxing\ membership\ benefit\ program\ for\ team|boxing\ membership\ benefits\ program\ for\ team|boxing\ membership\ benefit\ plan\ for\ team|boxing\ membership\ benefits\ plan\ for\ team|boxing\ membership\ benefit\ program\ for\ the\ team|boxing\ membership\ benefit\ plan\ for\ the\ team|boxing\ membership\ benefit\ program\ for\ our\ team|boxing\ membership\ benefit\ plan\ for\ our\ team|boxing\ membership\ benefit\ package\ for\ team|boxing\ membership\ benefits\ package\ for\ team|boxing\ membership\ benefit\ programs\ for\ team|boxing\ membership\ benefit\ plans\ for\ team|boxing\ membership\ benefit\ for\ new\ hires|boxing\ membership\ benefits\ for\ new\ hires|boxing\ membership\ benefit\ program\ for\ new\ hires|quarterly\ boxing\ membership\ benefit|quarterly\ boxing\ membership\ benefits|quarterly\ boxing\ membership\ benefit\ program|quarterly\ boxing\ membership\ benefit\ plan|boxing\ memberships\ benefit|boxing\ memberships\ benefits|boxing\ membership\ benefit\ monthly|boxing\ membership\ benefits\ monthly|wellness\ boxing\ membership\ benefit|boxing\ membership\ benefit\.\.\.|boxing\ membership\ benefit\ program\ for\ all\ employees|boxing\ membership\ benefit\ plan\ for\ all\ staff|boxing\ membership\ benefit\ package\ for\ employees|boxing\ membership\ benefit\ program\ for\ contractors|boxing\ membership\ benefit\ scheme\ for\ employees|boxing\ membership\ benefit\ for\ all\ team\ members|boxing\ membership\ benefit\ available\ for\ employees|boxing\ membership\ benefit\ included\ for\ staff|boxing\ membership\ benefit\ stipend|boxing\ membership\ benefit\ of\ \$100|boxing\ membership\ benefits\ program\ for\ all\ employees|boxing\ membership\ benefits\ plan\ for\ all\ staff|free\ monthly\ boxing\ membership\ benefit|free\ monthly\ boxing\ membership\ benefits|monthly\ free\ boxing\ membership\ benefit|free\ weekly\ boxing\ membership\ benefit|free\ annual\ boxing\ membership\ benefit|free\ quarterly\ boxing\ membership\ benefit|weekly\ boxing\ membership\ benefit|weekly\ boxing\ membership\ benefits|daily\ boxing\ membership\ benefit|daily\ boxing\ membership\ benefits|generous\ boxing\ membership\ benefit\ program|generous\ boxing\ membership\ benefits\ program|generous\ boxing\ membership\ benefit\ plan|generous\ boxing\ membership\ benefit\ package|monthly\ boxing\ membership\ benefit\ package|monthly\ boxing\ membership\ benefits\ package|annual\ boxing\ membership\ benefit\ package|quarterly\ boxing\ membership\ benefit\ package|weekly\ boxing\ membership\ benefit\ package|monthly\ boxing\ membership\ stipend\ benefit|boxing\ membership\ benefit\ entitlement|boxing\ membership\ benefits\ entitlement|boxing\ membership\ benefit\ offer|boxing\ membership\ benefits\ offer|boxing\ membership\ benefit\ perk|boxing\ membership\ benefits\ perk|boxing\ membership\ benefit\ available\ for\ staff|boxing\ membership\ benefit\ \(included\)|boxing\ membership\ benefits\ \(included\)|free\ boxing\ membership\ benefit\ for\ staff|free\ boxing\ membership\ benefits\ for\ staff|free\ boxing\ membership\ benefit\ for\ employees|free\ boxing\ membership\ benefits\ for\ employees|free\ boxing\ membership\ benefit\ for\ team|free\ boxing\ membership\ benefit\ for\ all\ staff|free\ boxing\ membership\ benefit\ for\ our\ staff|free\ boxing\ membership\ benefit\ for\ our\ team|our\ boxing\ membership\ benefit\ program|our\ boxing\ membership\ benefits\ program|our\ boxing\ membership\ benefit\ plan|our\ boxing\ membership\ benefits\ plan|our\ boxing\ membership\ benefit\ package|our\ boxing\ membership\ benefits\ package|your\ boxing\ membership\ benefit\ program|your\ boxing\ membership\ benefit\ plan|boxing\ membership\ benefit\ for\ remote\ staff|boxing\ membership\ benefits\ for\ remote\ staff|boxing\ membership\ benefit\ for\ remote\ employees|boxing\ membership\ benefits\ for\ remote\ employees|boxing\ membership\ benefit\ for\ remote\ team|boxing\ membership\ benefit\ for\ remote\ workers|boxing\ membership\ benefit\ for\ remote\ team\ members|remote\ boxing\ membership\ benefit|remote\ boxing\ membership\ benefits|remote\ boxing\ membership\ benefit\ program|boxing\ membership\ benefit\ for\ hybrid\ staff|boxing\ membership\ benefit\ for\ hybrid\ employees|hybrid\ boxing\ membership\ benefit|boxing\ membership\ benefit\ for\ on\-site\ staff|staff\ boxing\ membership\ benefit|staff\ boxing\ membership\ benefits|boxing\ membership\ benefit\ schemes|boxing\ membership\ benefits\ schemes|boxing\ membership\ benefit\ of\ \$50|boxing\ membership\ benefits\ of\ \$50|boxing\ membership\ benefit\ of\ \$25|boxing\ membership\ benefit\ of\ \$200|monthly\ free\ boxing\ membership\ benefits|free\ monthly\ boxing\ membership\ benefit\ program|with\ boxing\ membership\ benefits|with\ the\ boxing\ membership\ benefit|with\ the\ boxing\ membership\ benefits|our\ boxing\ membership\ benefit\ for\ staff|our\ boxing\ membership\ benefits\ for\ staff|our\ boxing\ membership\ benefit\ for\ employees|our\ boxing\ membership\ benefit\ for\ team|your\ boxing\ membership\ benefit\ for\ staff|boxing\ membership\ benefits\ provided|boxing\ membership\ benefit\ provided\ for\ staff|weekly\ boxing\ membership\ benefit\ program|weekly\ boxing\ membership\ benefits\ program|weekly\ boxing\ membership\ benefit\ plan|daily\ boxing\ membership\ benefit\ program|boxing\ membership\ benefit\ for\ part\-timers|boxing\ membership\ benefits\ for\ part\-timers|boxing\ membership\ benefit\ for\ part\-time\ staff|boxing\ membership\ benefit\ for\ full\-time\ staff|complimentary\ boxing\ membership\ benefit|complimentary\ boxing\ membership\ benefits|boxing\ membership\ benefit\ for\ vendors|boxing\ membership\ benefits\ for\ vendors|boxing\ membership\ benefit\ onsite|boxing\ membership\ benefits\ onsite|boxing\ membership\ benefit\ on\-site|boxing\ membership\ benefit\ for\ seasonal\ staff|boxing\ membership\ benefits\ for\ seasonal\ staff|boxing\ membership\ benefit\ for\ temporary\ staff|boxing\ membership\ benefits\ for\ temporary\ staff|boxing\ membership\ benefit\ for\ contract\ staff|boxing\ membership\ benefits\ for\ contract\ staff|boxing\ membership\ benefits\ for\ on\-site\ staff|boxing\ membership\ benefits\ for\ on\-site\ employees|boxing\ membership\ benefits\ for\ hybrid\ staff|boxing\ membership\ benefits\ for\ hybrid\ employees|boxing\ membership\ benefit\ for\ hybrid\ team|boxing\ membership\ benefits\ for\ hybrid\ team|boxing\ membership\ benefits\ for\ remote\ workers|boxing\ membership\ benefit\ for\ on\-site\ team|boxing\ membership\ benefits\ for\ on\-site\ team|boxing\ membership\ benefit\ for\ on\-site\ workers|boxing\ membership\ benefits\ for\ on\-site\ workers|boxing\ membership\ benefit\ included\ for\ everyone|boxing\ membership\ benefits\ included\ for\ everyone|boxing\ membership\ benefit\ \(free\)|boxing\ membership\ benefits\ \(free\)|boxing\ membership\ benefit\ for\ seasonal\ employees|boxing\ membership\ benefit\ for\ temporary\ employees|seasonal\ boxing\ membership\ benefit|temporary\ boxing\ membership\ benefit|boxing\ membership\ benefit\ for\ seasonal\ workers|boxing\ membership\ benefits\ for\ seasonal\ workers|boxing\ membership\ benefit\ for\ contract\ workers|boxing\ membership\ benefits\ for\ contract\ workers|boxing\ membership\ benefit\ for\ hybrid\ workers|boxing\ membership\ benefits\ for\ hybrid\ workers|boxing\ membership\ benefit\ for\ all\ workers|boxing\ membership\ benefits\ for\ all\ workers|boxing\ membership\ benefit\ options|boxing\ membership\ benefits\ options|boxing\ membership\ benefit\ option|boxing\ membership\ benefit\ for\ volunteers|boxing\ membership\ benefits\ for\ volunteers|boxing\ membership\ benefits\?|boxing\ membership\ benefits:|boxing\ membership\ benefits\.|boxing\ membership\ benefits!|boxing\ membership\ benefits\)|boxing\ membership\ benefit\ included\ for\ all|employees\ boxing\ membership\ benefit|employees\ boxing\ membership\ benefits|a\ boxing\ membership\ benefit\ for\ employees|a\ boxing\ membership\ benefit\ for\ staff|the\ boxing\ membership\ benefit\ for\ employees|the\ boxing\ membership\ benefit\ for\ staff|boxing\ membership\ benefit\ for\ the\ whole\ team|boxing\ membership\ benefits\ for\ the\ whole\ team|boxing\ membership\ benefit\ for\ everybody|boxing\ membership\ benefits\ for\ everybody|paid\ boxing\ membership\ benefit|paid\ boxing\ membership\ benefits|boxing\ membership\ benefit\ reimbursement|boxing\ membership\ benefits\ reimbursement|boxing\ membership\ benefit\ for\ new\ staff|boxing\ membership\ benefits\ for\ new\ staff|includes\ a\ generous\ boxing\ membership\ benefit|includes\ generous\ boxing\ membership\ benefit|boxing\ membership\ benefit\ for\ new\ employees|boxing\ membership\ benefits\ for\ new\ employees|boxing\ membership\ benefit\ for\ all|boxing\ membership\ benefits\ for\ all|boxing\ membership\ benefit\ for\ the\ staff|boxing\ membership\ benefits\ for\ the\ staff|boxing\ membership\ benefit\ for\ the\ employees|boxing\ membership\ benefits\ for\ the\ employees|boxing\ membership\ benefit\ for\ people|boxing\ membership\ benefits\ for\ people|boxing\ membership\ benefit\ for\ the\ office|boxing\ membership\ benefits\ for\ the\ office|offers\ boxing\ membership\ benefit|offers\ boxing\ membership\ benefits|boxing\ membership\ benefit\ at\ no\ cost|boxing\ membership\ benefits\ at\ no\ cost|boxing\ membership\ benefit\ annually|boxing\ membership\ benefits\ annually|boxing\ membership\ benefit\ yearly|boxing\ membership\ benefits\ yearly|boxing\ membership\ benefit\ for\ staff\ members|boxing\ membership\ benefits\ for\ staff\ members|boxing\ membership\ benefit\ of\ \$75|boxing\ membership\ benefit\ of\ \$150|boxing\ membership\ benefit\ of\ \$1000|yearly\ boxing\ membership\ benefit|yearly\ boxing\ membership\ benefits|we\ offer\ a\ boxing\ membership\ benefit|we\ offer\ boxing\ membership\ benefit|boxing\ membership\ benefit\ applies|boxing\ membership\ benefits\ apply|boxing\ club\ membership\ benefit|boxing\ club\ membership\ benefits|boxing\ membership\ benefit\ eligibility|boxing\ membership\ benefits\ eligibility|boxing\ membership\ benefit\ for\ freelancers|boxing\ membership\ benefits\ for\ freelancers|boxing\ membership\ benefit\ for\ gig\ workers|boxing\ membership\ benefit\ for\ shift\ workers|boxing\ membership\ benefit\ for\ night\ staff|boxing\ membership\ benefit\ for\ weekend\ staff|boxing\ membership\ benefit\ for\ hourly\ staff|boxing\ membership\ benefit\ for\ managers|boxing\ membership\ benefit\ for\ directors|boxing\ membership\ benefit\ for\ drivers|boxing\ membership\ benefit\ for\ nurses|boxing\ membership\ benefit\ for\ trainees|boxing\ membership\ benefit\ for\ part\-time\ workers|boxing\ membership\ benefits\ for\ part\-time\ workers|boxing\ membership\ benefit\ for\ full\-time\ workers|boxing\ membership\ benefits\ for\ full\-time\ workers|boxing\ membership\ benefit\ for\ our\ contractors|boxing\ membership\ benefits\ for\ our\ contractors|boxing\ membership\ benefit\ of\ \$250|boxing\ membership\ benefit\ of\ \$300|boxing\ membership\ benefit\ worth\ \$100|boxing\ membership\ benefit\ worth\ \$500|boxing\ membership\ benefit\ up\ to\ \$100|boxing\ membership\ benefits\ up\ to\ \$100|boxing\ membership\ benefit\ \(monthly\)|boxing\ membership\ benefits\ \(monthly\)|boxing\ membership\ benefit\ \(remote\)|boxing\ membership\ benefit\ \(for\ employees\)|boxing\ membership\ benefit\ subsidy|boxing\ membership\ benefit\ discount|boxing\ membership\ benefit\ voucher|subsidized\ boxing\ membership\ benefit|subsidized\ boxing\ membership\ benefits|company\ boxing\ membership\ benefit|company\ boxing\ membership\ benefits|boxing\ membership\ benefit\ –\ program|boxing\ membership\ benefit\ –\ included|boxing\ membership\ benefit!!|boxing\ membership\ benefits!!|boxing\ membership\ benefit!\?|boxing\ membership\ benefit\ for\ students|boxing\ membership\ benefits\ for\ students|boxing\ membership\ benefit\ for\ learners|boxing\ membership\ benefits\ for\ learners|boxing\ membership\ benefit\ for\ pupils|boxing\ membership\ benefit\ for\ teachers|boxing\ membership\ benefit\ for\ parents|boxing\ membership\ benefit\ for\ graduates|boxing\ membership\ benefit\ for\ alumni|boxing\ membership\ benefit\ for\ a\ student|student\ boxing\ membership\ benefit|student\ boxing\ membership\ benefits|boxing\ membership\ benefit\ credit|boxing\ membership\ benefits\ credit|boxing\ membership\ benefit\ credits|boxing\ membership\ benefit\ worth\ \$250|boxing\ membership\ benefits\ worth\ \$250|boxing\ membership\ benefit\ worth\ \$50|boxing\ membership\ benefit\ worth\ \$200|boxing\ membership\ benefit\ worth\ \$75|boxing\ membership\ benefit\ worth\ \$150|boxing\ membership\ benefit\ of\ \$500|boxing\ membership\ benefits\ of\ \$500|boxing\ membership\ benefit\ up\ to\ \$250|boxing\ membership\ benefits\ up\ to\ \$250|boxing\ membership\ benefit\ allowance|boxing\ membership\ benefits\ allowance|boxing\ membership\ benefit\ cashback|boxing\ membership\ benefit\ rebate|boxing\ membership\ benefit\ refund|boxing\ membership\ benefit\-programs|boxing\ membership\ benefits\-programs|boxing\ membership\ benefit\-plans|boxing\ membership\ benefit\-packages|boxing\ membership\ benefit–program|boxing\ membership\ benefit–programs|boxing\ membership\ benefit–plan|boxing\ membership\ benefit–plans|boxing\ membership\ benefit–package|boxing\ membership\ benefit–packages|boxing\ membership\ benefits–program|boxing\ membership\ benefits–programs|boxing\ membership\ benefit—program|boxing\ membership\ benefit—programs|boxing\ membership\ benefit—plan|boxing\ membership\ benefit—package|boxing\ membership\ benefit\ \(staff\)|boxing\ membership\ benefits\ \(staff\)|boxing\ membership\ benefit\ \(employees\)|boxing\ membership\ benefit\ \(team\)|boxing\ membership\ benefit\ \(all\ staff\)|boxing\ membership\ benefit\ \(everyone\)|boxing\ membership\ benefit\ \(for\ staff\)|no\ boxing\ membership\ benefit|no\ boxing\ membership\ benefits|boxing\ membership\ benefit\ policy|boxing\ membership\ benefits\ policy|boxing\ membership\ benefit\ policies|boxing\ membership\ benefits\ for\ colleagues|boxing\ membership\ benefits–plan|boxing\ membership\ benefits–plans|boxing\ membership\ benefits–package|boxing\ membership\ benefits–packages|boxing\ membership\ benefits—program|boxing\ membership\ benefits—programs|boxing\ membership\ benefits—plan|boxing\ membership\ benefits—plans|boxing\ membership\ benefits—package|boxing\ membership\ benefits—packages|boxing\ membership\ benefit—plans|boxing\ membership\ benefit—packages|boxing\ membership\ benefit\-perk|boxing\ membership\ benefit\-perks|boxing\ membership\ benefits\-perk|boxing\ membership\ benefit\-scheme|boxing\ membership\ benefit\-schemes|boxing\ membership\ benefit\-option|boxing\ membership\ benefit\-options|boxing\ membership\ benefit\-policy|boxing\ membership\ benefit\-policies|boxing\ membership\ benefit\-entitlement|boxing\ membership\ benefit\-reimbursement|boxing\ membership\ benefit\-stipend|boxing\ membership\ benefit\-allowance|a\ boxing\ membership\ benefit\ plan|a\ boxing\ membership\ benefit\ plans|a\ boxing\ membership\ benefit\ package|a\ boxing\ membership\ benefit\ packages|a\ boxing\ membership\ benefits\ plan|a\ boxing\ membership\ benefits\ package|a\ boxing\ membership\ benefit\ perk|a\ boxing\ membership\ benefit\ scheme|a\ boxing\ membership\ benefit\ policy|the\ boxing\ membership\ benefit\ plan|the\ boxing\ membership\ benefit\ package|the\ boxing\ membership\ benefits\ plan|the\ boxing\ membership\ benefits\ package|the\ boxing\ membership\ benefit\ perk|the\ boxing\ membership\ benefit\ scheme|boxing\ membership\ benefit\ today|boxing\ membership\ benefits\ today|boxing\ membership\ benefit\ now|boxing\ membership\ benefits\ now|boxing\ membership\ benefit\ plan\ today|boxing\ membership\ benefit\ program\ today|boxing\ membership\ benefit\ of\ \$400|boxing\ membership\ benefits\ of\ \$400|boxing\ membership\ benefit\ worth\ \$400|boxing\ membership\ benefits\ worth\ \$400|boxing\ membership\ benefit\ up\ to\ \$400|boxing\ membership\ benefits\ up\ to\ \$400|boxing\ membership\ benefit\ of\ \$600|boxing\ membership\ benefits\ of\ \$600|boxing\ membership\ benefit\ worth\ \$600|boxing\ membership\ benefits\ worth\ \$600|boxing\ membership\ benefit\ up\ to\ \$600|boxing\ membership\ benefits\ up\ to\ \$600|boxing\ membership\ benefit\ of\ \$800|boxing\ membership\ benefits\ of\ \$800|boxing\ membership\ benefit\ worth\ \$800|boxing\ membership\ benefits\ worth\ \$800|boxing\ membership\ benefit\ up\ to\ \$800|boxing\ membership\ benefits\ up\ to\ \$800|boxing\ membership\ benefit\ for\ dads|boxing\ membership\ benefits\ for\ dads|boxing\ membership\ benefit\ for\ fathers|boxing\ membership\ benefits\ for\ fathers|boxing\ membership\ benefits\ for\ parents|boxing\ membership\ benefit\ for\ crew|boxing\ membership\ benefits\ for\ crew|boxing\ membership\ benefit\ for\ aides|boxing\ membership\ benefits\ for\ aides|boxing\ membership\ benefit\ for\ temps|boxing\ membership\ benefits\ for\ temps|boxing\ membership\ benefit\ for\ helpers|boxing\ membership\ benefits\ for\ helpers|boxing\ membership\ benefit\ for\ apprentices|boxing\ membership\ benefits\ for\ apprentices|boxing\ membership\ benefit\ for\ applicants|boxing\ membership\ benefits\ for\ applicants|boxing\ membership\ benefit\ for\ candidates|boxing\ membership\ benefits\ for\ candidates|boxing\ membership\ benefit\ for\ executives|boxing\ membership\ benefits\ for\ executives|boxing\ membership\ benefit\ bonus|boxing\ membership\ benefits\ bonus|boxing\ membership\ benefit\ grant|boxing\ membership\ benefits\ grant|boxing\ membership\ benefit\ points|boxing\ membership\ benefits\ points|boxing\ membership\ benefit\ reward|boxing\ membership\ benefits\ reward|boxing\ membership\ benefit\ coverage|boxing\ membership\ benefits\ coverage|boxing\ membership\ benefit\ fund|boxing\ membership\ benefits\ fund|boxing\ membership\ benefit\ support|boxing\ membership\ benefits\ support|additional\ boxing\ membership\ benefit|additional\ boxing\ membership\ benefits|extra\ boxing\ membership\ benefit|extra\ boxing\ membership\ benefits|boxing\ membership\ benefit\ \$400|boxing\ membership\ benefits\ \$400|boxing\ membership\ benefit\ \$600|boxing\ membership\ benefits\ \$600|boxing\ membership\ benefit\ \$800|boxing\ membership\ benefits\ \$800|boxing\ membership\ benefit\ \$900|boxing\ membership\ benefits\ \$900|boxing\ membership\ benefit\ of\ \$900|boxing\ membership\ benefits\ of\ \$900|boxing\ membership\ benefit\ worth\ \$900|boxing\ membership\ benefits\ worth\ \$900|boxing\ membership\ benefit\ up\ to\ \$900|boxing\ membership\ benefits\ up\ to\ \$900|boxing\ membership\ benefit\ for\ moms|boxing\ membership\ benefits\ for\ moms|boxing\ membership\ benefit\ for\ mothers|boxing\ membership\ benefits\ for\ mothers|boxing\ membership\ benefit\ for\ kids|boxing\ membership\ benefits\ for\ kids|boxing\ membership\ benefit\ for\ children|boxing\ membership\ benefits\ for\ children|boxing\ membership\ benefit\ for\ seniors|boxing\ membership\ benefits\ for\ seniors|boxing\ membership\ benefit\ for\ retirees|boxing\ membership\ benefits\ for\ retirees|boxing\ membership\ benefit\ for\ veterans|boxing\ membership\ benefits\ for\ veterans|boxing\ membership\ benefit\ for\ spouses|boxing\ membership\ benefits\ for\ spouses|boxing\ membership\ benefit\ for\ partners|boxing\ membership\ benefits\ for\ partners|boxing\ membership\ benefit\ for\ families|boxing\ membership\ benefits\ for\ families|boxing\ membership\ benefit\ for\ dependents|boxing\ membership\ benefits\ for\ dependents|boxing\ membership\ benefit\ card|boxing\ membership\ benefits\ card|boxing\ membership\ benefit\ pass|boxing\ membership\ benefits\ pass|boxing\ membership\ benefit\ access|boxing\ membership\ benefits\ access|boxing\ membership\ benefit\ entry|boxing\ membership\ benefits\ entry|boxing\ membership\ benefit\ \$1000|boxing\ membership\ benefits\ \$1000|boxing\ membership\ benefit\ worth\ \$1000|boxing\ membership\ benefits\ worth\ \$1000|boxing\ membership\ benefit\ up\ to\ \$1000|boxing\ membership\ benefits\ up\ to\ \$1000|boxing\ membership\ benefit\ \$125|boxing\ membership\ benefits\ \$125|boxing\ membership\ benefit\ \$175|boxing\ membership\ benefits\ \$175|boxing\ membership\ benefit\ for\ grandparents|boxing\ membership\ benefits\ for\ grandparents|boxing\ membership\ benefit\ for\ toddlers|boxing\ membership\ benefits\ for\ toddlers|boxing\ membership\ benefit\ for\ infants|boxing\ membership\ benefits\ for\ infants|boxing\ membership\ benefit\ for\ babies|boxing\ membership\ benefits\ for\ babies|boxing\ membership\ benefit\ for\ teens|boxing\ membership\ benefits\ for\ teens|boxing\ membership\ benefit\ for\ teenagers|boxing\ membership\ benefits\ for\ teenagers|boxing\ membership\ benefit\ for\ adults|boxing\ membership\ benefits\ for\ adults|boxing\ membership\ benefit\ for\ women|boxing\ membership\ benefits\ for\ women|boxing\ membership\ benefit\ for\ men|boxing\ membership\ benefits\ for\ men|boxing\ membership\ benefit\ for\ girls|boxing\ membership\ benefits\ for\ girls|boxing\ membership\ benefit\ for\ boys|boxing\ membership\ benefits\ for\ boys|boxing\ membership\ benefit\ ticket|boxing\ membership\ benefits\ ticket|boxing\ membership\ benefits\ voucher|boxing\ membership\ benefit\ membership|boxing\ membership\ benefits\ membership|boxing\ membership\ benefit\ subscription|boxing\ membership\ benefits\ subscription|boxing\ membership\ benefit\ \$1500|boxing\ membership\ benefits\ \$1500|boxing\ membership\ benefit\ worth\ \$1500|boxing\ membership\ benefits\ worth\ \$1500|boxing\ membership\ benefit\ up\ to\ \$1500|boxing\ membership\ benefits\ up\ to\ \$1500|boxing\ membership\ benefit\ \$225|boxing\ membership\ benefits\ \$225|boxing\ membership\ benefit\ \$275|boxing\ membership\ benefits\ \$275|boxing\ membership\ benefit\ is\ included|boxing\ membership\ benefits\ are\ included|boxing\ membership\ benefit\ is\ provided|boxing\ membership\ benefits\ are\ provided|boxing\ membership\ benefit\ \-\ included|boxing\ membership\ benefits\ \-\ included|boxing\ membership\ benefit\ \-\ provided|boxing\ membership\ benefits\ \-\ provided|a\ monthly\ boxing\ membership\ benefit|a\ monthly\ boxing\ membership\ benefits|the\ monthly\ boxing\ membership\ benefit|boxing\ membership\ benefit\ per\ month|boxing\ membership\ benefits\ per\ month|boxing\ membership\ benefit\ per\ year|boxing\ membership\ benefits\ per\ year|boxing\ membership\ benefit\ \(worth\ \$100\)|boxing\ membership\ benefits\ \(worth\ \$100\)|boxing\ membership\ benefit\ \&\ more|boxing\ membership\ benefits\ \&\ more|boxing\ membership\ benefit\ from\ day\ one|boxing\ membership\ benefits\ from\ day\ one|boxing\ membership\ benefit\ for\ every\ employee|boxing\ membership\ benefits\ for\ every\ employee|boxing\ membership\ benefit\ for\ each\ employee|boxing\ membership\ benefits\ for\ each\ employee|boxing\ membership\ benefit\ for\ every\ worker|boxing\ membership\ benefits\ for\ every\ worker|boxing\ membership\ benefit\ for\ each\ worker|boxing\ membership\ benefits\ for\ each\ worker|boxing\ membership\ benefit\ for\ employee|boxing\ membership\ benefits\ for\ employee|boxing\ membership\ benefit\ for\ worker|boxing\ membership\ benefits\ for\ worker|boxing\ membership\ benefit\ for\ all\ the\ staff|boxing\ membership\ benefits\ for\ all\ the\ staff|boxing\ membership\ benefit\ for\ all\ the\ employees|boxing\ membership\ benefits\ for\ all\ the\ employees|boxing\ membership\ benefit\ perks|boxing\ membership\ benefits\ perks|boxing\ membership\ benefit\ weekly|boxing\ membership\ benefits\ weekly|boxing\ membership\ benefit\ \$700|boxing\ membership\ benefits\ \$700|boxing\ membership\ benefit\ \$500|boxing\ membership\ benefits\ \$500|boxing\ membership\ benefit\ worth\ \$950|boxing\ membership\ benefits\ worth\ \$950|boxing\ membership\ benefit\ worth\ \$700|boxing\ membership\ benefits\ worth\ \$700|boxing\ membership\ benefit\ up\ to\ \$700|boxing\ membership\ benefits\ up\ to\ \$700|boxing\ membership\ benefit\ for\ sons|boxing\ membership\ benefits\ for\ sons|boxing\ membership\ benefit\ for\ daughters|boxing\ membership\ benefits\ for\ daughters|boxing\ membership\ benefit\ for\ siblings|boxing\ membership\ benefits\ for\ siblings|boxing\ membership\ benefit\ for\ brothers|boxing\ membership\ benefits\ for\ brothers|boxing\ membership\ benefit\ for\ sisters|boxing\ membership\ benefits\ for\ sisters|boxing\ membership\ benefit\ for\ husbands|boxing\ membership\ benefits\ for\ husbands|boxing\ membership\ benefit\ for\ wives|boxing\ membership\ benefits\ for\ wives|boxing\ membership\ benefit\ for\ grandchildren|boxing\ membership\ benefits\ for\ grandchildren|boxing\ membership\ benefit\ for\ nieces|boxing\ membership\ benefits\ for\ nieces|boxing\ membership\ benefit\ for\ nephews|boxing\ membership\ benefits\ for\ nephews|boxing\ membership\ benefit\ for\ uncles|boxing\ membership\ benefits\ for\ uncles|boxing\ membership\ benefit\ for\ aunts|boxing\ membership\ benefits\ for\ aunts|boxing\ membership\ benefit\ for\ cousins|boxing\ membership\ benefits\ for\ cousins|boxing\ membership\ benefit\ wallet|boxing\ membership\ benefits\ wallet|boxing\ membership\ benefit\ gift|boxing\ membership\ benefits\ gift|boxing\ membership\ benefit\ coupon|boxing\ membership\ benefits\ coupon|boxing\ membership\ benefit\ deal|boxing\ membership\ benefits\ deal|boxing\ membership\ benefit\ credit\ card|boxing\ membership\ benefits\ credit\ card|boxing\ membership\ benefit\ gift\ card|boxing\ membership\ benefits\ gift\ card|boxing\ membership\ benefit\ \$2000|boxing\ membership\ benefits\ \$2000|boxing\ membership\ benefit\ worth\ \$2000|boxing\ membership\ benefits\ worth\ \$2000|boxing\ membership\ benefit\ up\ to\ \$2000|boxing\ membership\ benefits\ up\ to\ \$2000|boxing\ membership\ benefit\ \$325|boxing\ membership\ benefits\ \$325|boxing\ membership\ benefit\ \$375|boxing\ membership\ benefits\ \$375|boxing\ membership\ benefit…|boxing\ membership\ benefits…|boxing\ membership\ benefit\ …|boxing\ membership\ benefits\ …|boxing\ membership\ benefit\-|boxing\ membership\ benefits\-|boxing\ membership\ benefit\ \-|boxing\ membership\ benefits\ \-|boxing\ membership\ benefit–|boxing\ membership\ benefits–|boxing\ membership\ benefit—|boxing\ membership\ benefits—|boxing\ membership\ benefit\ wallet\ for\ employees|boxing\ membership\ benefits\ wallet\ for\ employees|boxing\ membership\ benefit\ wallet\ for\ staff|boxing\ membership\ benefits\ wallet\ for\ staff|boxing\ membership\ benefit\ for\ in\-laws|boxing\ membership\ benefits\ for\ in\-laws|boxing\ membership\ benefit\ for\ stepchildren|boxing\ membership\ benefits\ for\ stepchildren|boxing\ membership\ benefit\ for\ stepkids|boxing\ membership\ benefits\ for\ stepkids|boxing\ membership\ benefit\ for\ foster\ children|boxing\ membership\ benefits\ for\ foster\ children|boxing\ membership\ benefit\ for\ adopted\ children|boxing\ membership\ benefits\ for\ adopted\ children|boxing\ membership\ benefit\ for\ godchildren|boxing\ membership\ benefits\ for\ godchildren|boxing\ membership\ benefit\ for\ grandsons|boxing\ membership\ benefits\ for\ grandsons|boxing\ membership\ benefit\ for\ granddaughters|boxing\ membership\ benefits\ for\ granddaughters|boxing\ membership\ benefit\ for\ great\-grandchildren|boxing\ membership\ benefits\ for\ great\-grandchildren|boxing\ membership\ benefit\ for\ parents\-in\-law|boxing\ membership\ benefits\ for\ parents\-in\-law|boxing\ membership\ benefit\ for\ mothers\-in\-law|boxing\ membership\ benefits\ for\ mothers\-in\-law|boxing\ membership\ benefit\ for\ fathers\-in\-law|boxing\ membership\ benefits\ for\ fathers\-in\-law|boxing\ membership\ benefit\ for\ sisters\-in\-law|boxing\ membership\ benefits\ for\ sisters\-in\-law|boxing\ membership\ benefit\ for\ brothers\-in\-law|boxing\ membership\ benefits\ for\ brothers\-in\-law|boxing\ membership\ benefit\ check|boxing\ membership\ benefits\ check|boxing\ membership\ benefit\ payout|boxing\ membership\ benefits\ payout|boxing\ membership\ benefit\ app|boxing\ membership\ benefits\ app|boxing\ membership\ benefit\ portal|boxing\ membership\ benefits\ portal|boxing\ membership\ benefit\ account|boxing\ membership\ benefits\ account|boxing\ membership\ benefit\ balance|boxing\ membership\ benefits\ balance|boxing\ membership\ benefit\ \$2500|boxing\ membership\ benefits\ \$2500|boxing\ membership\ benefit\ worth\ \$2500|boxing\ membership\ benefits\ worth\ \$2500|boxing\ membership\ benefit\ up\ to\ \$2500|boxing\ membership\ benefits\ up\ to\ \$2500|boxing\ membership\ benefit\ \$100|boxing\ membership\ benefits\ \$100|boxing\ membership\ benefit\ \$425|boxing\ membership\ benefits\ \$425|boxing\ membership\ benefit\ \$475|boxing\ membership\ benefits\ \$475|boxing\ membership\ benefit\ each\ month|boxing\ membership\ benefits\ each\ month|boxing\ membership\ benefit\ every\ month|boxing\ membership\ benefits\ every\ month|boxing\ membership\ benefit\ each\ year|boxing\ membership\ benefits\ each\ year|boxing\ membership\ benefit\ every\ year|boxing\ membership\ benefits\ every\ year|boxing\ membership\ benefit\ each\ week|boxing\ membership\ benefits\ each\ week|boxing\ membership\ benefit\ every\ week|boxing\ membership\ benefits\ every\ week|boxing\ membership\ benefit\ each\ day|boxing\ membership\ benefits\ each\ day|boxing\ membership\ benefit\ every\ day|boxing\ membership\ benefits\ every\ day|boxing\ membership\ benefit\ per\ week|boxing\ membership\ benefits\ per\ week|boxing\ membership\ benefit\ per\ day|boxing\ membership\ benefits\ per\ day|boxing\ membership\ benefit;|boxing\ membership\ benefits;|boxing\ membership\ benefit,|boxing\ membership\ benefits,|boxing\ membership\ benefit\ check\ for\ employees|boxing\ membership\ benefits\ check\ for\ employees|boxing\ membership\ benefit\ account\ for\ staff|boxing\ membership\ benefits\ account\ for\ staff|free\ boxing\ membership\ benefits\ for\ all\ staff|free\ boxing\ membership\ benefit\ for\ all\ employees|free\ boxing\ membership\ benefits\ for\ all\ employees|free\ boxing\ membership\ benefits\ for\ team|free\ boxing\ membership\ benefit\ for\ volunteers|free\ boxing\ membership\ benefits\ for\ volunteers|free\ boxing\ membership\ benefit\ for\ workers|free\ boxing\ membership\ benefits\ for\ workers|free\ boxing\ membership\ benefit\ for\ everyone|free\ boxing\ membership\ benefits\ for\ everyone|free\ boxing\ membership\ benefit\ for\ team\ members|free\ boxing\ membership\ benefits\ for\ team\ members|free\ boxing\ membership\ benefit\ for\ colleagues|free\ boxing\ membership\ benefits\ for\ colleagues|includes\ boxing\ membership\ benefit\ for\ staff|includes\ boxing\ membership\ benefits\ for\ staff|includes\ boxing\ membership\ benefit\ for\ employees|includes\ boxing\ membership\ benefits\ for\ employees|includes\ boxing\ membership\ benefit\ for\ all\ staff|includes\ boxing\ membership\ benefits\ for\ all\ staff|includes\ boxing\ membership\ benefit\ for\ all\ employees|includes\ boxing\ membership\ benefits\ for\ all\ employees|includes\ boxing\ membership\ benefit\ for\ team|includes\ boxing\ membership\ benefits\ for\ team|includes\ boxing\ membership\ benefit\ for\ volunteers|includes\ boxing\ membership\ benefits\ for\ volunteers|includes\ boxing\ membership\ benefit\ for\ workers|includes\ boxing\ membership\ benefits\ for\ workers|includes\ boxing\ membership\ benefit\ for\ everyone|includes\ boxing\ membership\ benefits\ for\ everyone|includes\ boxing\ membership\ benefit\ for\ team\ members|includes\ boxing\ membership\ benefits\ for\ team\ members|includes\ boxing\ membership\ benefit\ for\ colleagues|includes\ boxing\ membership\ benefits\ for\ colleagues|with\ boxing\ membership\ benefit\ for\ staff|with\ boxing\ membership\ benefits\ for\ staff|with\ boxing\ membership\ benefit\ for\ employees|with\ boxing\ membership\ benefits\ for\ employees|with\ boxing\ membership\ benefit\ for\ all\ staff|with\ boxing\ membership\ benefits\ for\ all\ staff|with\ boxing\ membership\ benefit\ for\ all\ employees|with\ boxing\ membership\ benefits\ for\ all\ employees|with\ boxing\ membership\ benefit\ for\ team|with\ boxing\ membership\ benefits\ for\ team|with\ boxing\ membership\ benefit\ for\ volunteers|with\ boxing\ membership\ benefits\ for\ volunteers|with\ boxing\ membership\ benefit\ for\ workers|with\ boxing\ membership\ benefits\ for\ workers|with\ boxing\ membership\ benefit\ for\ everyone|with\ boxing\ membership\ benefits\ for\ everyone|with\ boxing\ membership\ benefit\ for\ team\ members|with\ boxing\ membership\ benefits\ for\ team\ members|with\ boxing\ membership\ benefit\ for\ colleagues|with\ boxing\ membership\ benefits\ for\ colleagues|our\ boxing\ membership\ benefits\ for\ employees|our\ boxing\ membership\ benefit\ for\ all\ staff|our\ boxing\ membership\ benefits\ for\ all\ staff|our\ boxing\ membership\ benefit\ for\ all\ employees|our\ boxing\ membership\ benefits\ for\ all\ employees|our\ boxing\ membership\ benefits\ for\ team|our\ boxing\ membership\ benefit\ for\ volunteers|our\ boxing\ membership\ benefits\ for\ volunteers|our\ boxing\ membership\ benefit\ for\ workers|our\ boxing\ membership\ benefits\ for\ workers|our\ boxing\ membership\ benefit\ for\ everyone|our\ boxing\ membership\ benefits\ for\ everyone|our\ boxing\ membership\ benefit\ for\ team\ members|our\ boxing\ membership\ benefits\ for\ team\ members|our\ boxing\ membership\ benefit\ for\ colleagues|our\ boxing\ membership\ benefits\ for\ colleagues|your\ boxing\ membership\ benefits\ for\ staff|your\ boxing\ membership\ benefit\ for\ employees|your\ boxing\ membership\ benefits\ for\ employees|your\ boxing\ membership\ benefit\ for\ all\ staff|your\ boxing\ membership\ benefits\ for\ all\ staff|your\ boxing\ membership\ benefit\ for\ all\ employees|your\ boxing\ membership\ benefits\ for\ all\ employees|your\ boxing\ membership\ benefit\ for\ team|your\ boxing\ membership\ benefits\ for\ team|your\ boxing\ membership\ benefit\ for\ volunteers|your\ boxing\ membership\ benefits\ for\ volunteers|your\ boxing\ membership\ benefit\ for\ workers|your\ boxing\ membership\ benefits\ for\ workers|your\ boxing\ membership\ benefit\ for\ everyone|your\ boxing\ membership\ benefits\ for\ everyone|your\ boxing\ membership\ benefit\ for\ team\ members|your\ boxing\ membership\ benefits\ for\ team\ members|your\ boxing\ membership\ benefit\ for\ colleagues|your\ boxing\ membership\ benefits\ for\ colleagues|boxing\ membership\ benefit\ for\ widows|boxing\ membership\ benefits\ for\ widows|boxing\ membership\ benefit\ for\ widowers|boxing\ membership\ benefits\ for\ widowers|boxing\ membership\ benefit\ for\ orphans|boxing\ membership\ benefits\ for\ orphans|boxing\ membership\ benefit\ for\ foster\ parents|boxing\ membership\ benefits\ for\ foster\ parents|boxing\ membership\ benefit\ for\ single\ parents|boxing\ membership\ benefits\ for\ single\ parents|boxing\ membership\ benefit\ for\ new\ parents|boxing\ membership\ benefits\ for\ new\ parents|boxing\ membership\ benefit\ for\ expecting\ mothers|boxing\ membership\ benefits\ for\ expecting\ mothers|boxing\ membership\ benefit\ for\ pregnant\ women|boxing\ membership\ benefits\ for\ pregnant\ women|boxing\ membership\ benefit\ helpline|boxing\ membership\ benefits\ helpline|boxing\ membership\ benefit\ hotline|boxing\ membership\ benefits\ hotline|boxing\ membership\ benefit\ center|boxing\ membership\ benefits\ center|boxing\ membership\ benefit\ centre|boxing\ membership\ benefits\ centre|boxing\ membership\ benefit\ office|boxing\ membership\ benefits\ office|boxing\ membership\ benefit\ desk|boxing\ membership\ benefits\ desk|boxing\ membership\ benefit\ line|boxing\ membership\ benefits\ line|boxing\ membership\ benefit\ \$3000|boxing\ membership\ benefits\ \$3000|boxing\ membership\ benefit\ worth\ \$3000|boxing\ membership\ benefits\ worth\ \$3000|boxing\ membership\ benefit\ up\ to\ \$3000|boxing\ membership\ benefits\ up\ to\ \$3000|boxing\ membership\ benefit\ \$525|boxing\ membership\ benefits\ \$525|boxing\ membership\ benefit\ \$575|boxing\ membership\ benefits\ \$575|boxing\ membership\ benefit\ twice\ a\ month|boxing\ membership\ benefits\ twice\ a\ month|boxing\ membership\ benefit\ twice\ a\ year|boxing\ membership\ benefits\ twice\ a\ year|boxing\ membership\ benefit\ once\ a\ month|boxing\ membership\ benefits\ once\ a\ month|boxing\ membership\ benefit\ once\ a\ year|boxing\ membership\ benefits\ once\ a\ year|boxing\ membership\ benefit\.\.|boxing\ membership\ benefits\.\.|free\ boxing\-membership\ benefit|free\ boxing\-membership\ benefits|includes\ boxing\-membership\ benefit|includes\ boxing\-membership\ benefits|with\ boxing\-membership\ benefit|with\ boxing\-membership\ benefits|our\ boxing\-membership\ benefit|our\ boxing\-membership\ benefits|your\ boxing\-membership\ benefit|your\ boxing\-membership\ benefits|a\ boxing\-membership\ benefits|the\ boxing\-membership\ benefit|monthly\ boxing\-membership\ benefit|monthly\ boxing\-membership\ benefits|annual\ boxing\-membership\ benefit|annual\ boxing\-membership\ benefits|generous\ boxing\-membership\ benefit|generous\ boxing\-membership\ benefits|paid\ boxing\-membership\ benefit|paid\ boxing\-membership\ benefits|boxing\-membership\ benefits\ for\ employees|boxing\-membership\ benefits\ for\ all\ staff|boxing\-membership\ benefits\ for\ all\ employees|boxing\-membership\ benefits\ for\ team|boxing\-membership\ benefit\ for\ volunteers|boxing\-membership\ benefits\ for\ volunteers|boxing\-membership\ benefit\ for\ workers|boxing\-membership\ benefits\ for\ workers|boxing\-membership\ benefit\ for\ everyone|boxing\-membership\ benefits\ for\ everyone|boxing\-membership\ benefit\ for\ team\ members|boxing\-membership\ benefits\ for\ team\ members|boxing\-membership\ benefit\ for\ colleagues|boxing\-membership\ benefits\ for\ colleagues|boxing\-membership\ benefit\ for\ contractors|boxing\-membership\ benefits\ for\ contractors|boxing\-membership\ benefit\ for\ interns|boxing\-membership\ benefits\ for\ interns|boxing\-membership\ benefit\ package|boxing\-membership\ benefits\ package|boxing\-membership\ benefit\ scheme|boxing\-membership\ benefits\ scheme|boxing\-membership\ benefit\ policy|boxing\-membership\ benefits\ policy|boxing\-membership\ benefit\ perk|boxing\-membership\ benefits\ perk|boxing\-membership\ benefit\ options|boxing\-membership\ benefits\ options|boxing\ membership\ benefit\ \$3500|boxing\ membership\ benefits\ \$3500|boxing\ membership\ benefit\ worth\ \$3500|boxing\ membership\ benefits\ worth\ \$3500|boxing\ membership\ benefit\ up\ to\ \$3500|boxing\ membership\ benefits\ up\ to\ \$3500|boxing\ membership\ benefit\ \$625|boxing\ membership\ benefits\ \$625|boxing\ membership\ benefit\ \$675|boxing\ membership\ benefits\ \$675|boxing\ membership\ benefit\ for\ stepparents|boxing\ membership\ benefits\ for\ stepparents|boxing\ membership\ benefit\ for\ stepmothers|boxing\ membership\ benefits\ for\ stepmothers|boxing\ membership\ benefit\ for\ stepfathers|boxing\ membership\ benefits\ for\ stepfathers|boxing\ membership\ benefit\ for\ godparents|boxing\ membership\ benefits\ for\ godparents|boxing\ membership\ benefit\ for\ godmothers|boxing\ membership\ benefits\ for\ godmothers|boxing\ membership\ benefit\ for\ godfathers|boxing\ membership\ benefits\ for\ godfathers|boxing\ membership\ benefit\ for\ boyfriends|boxing\ membership\ benefits\ for\ boyfriends|boxing\ membership\ benefit\ for\ girlfriends|boxing\ membership\ benefits\ for\ girlfriends|boxing\ membership\ benefit\ marketplace|boxing\ membership\ benefits\ marketplace|boxing\ membership\ benefit\ store|boxing\ membership\ benefits\ store|boxing\ membership\ benefit\ shop|boxing\ membership\ benefits\ shop|boxing\ membership\ benefit\ catalog|boxing\ membership\ benefits\ catalog|boxing\ membership\ benefit\ catalogue|boxing\ membership\ benefits\ catalogue|boxing\ membership\ benefit\ directory|boxing\ membership\ benefits\ directory|boxing\ membership\ benefit\ guide|boxing\ membership\ benefits\ guide|boxing\ membership\ benefit\ handbook|boxing\ membership\ benefits\ handbook|boxing\ membership\ benefit\ every\ other\ month|boxing\ membership\ benefits\ every\ other\ month|boxing\ membership\ benefit\ every\ other\ year|boxing\ membership\ benefits\ every\ other\ year|boxing\ membership\ benefit\ every\ other\ week|boxing\ membership\ benefits\ every\ other\ week|boxing\ membership\ benefit\ twice\ weekly|boxing\ membership\ benefits\ twice\ weekly|boxing\ membership\ benefit\ twice\ monthly|boxing\ membership\ benefits\ twice\ monthly|boxing\ membership\ benefit\ twice\ yearly|boxing\ membership\ benefits\ twice\ yearly|boxing\ membership\ benefit\ once\ weekly|boxing\ membership\ benefits\ once\ weekly|boxing\ membership\ benefits\.\.\.)[.!)]?$/.test(x));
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
