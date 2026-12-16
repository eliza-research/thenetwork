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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:innebandy\ credit\ benefit|innebandy\ credit\ benefit\ program|innebandy\ credit\ provided\ benefit|innebandy\ credit\ allowance\ benefit|innebandy\ credit\ stipend\ benefit|innebandy\ credit\ coverage\ benefit|innebandy\ credit\ perk\ benefit\ program|innebandy\ credit\ access\ benefit\ program|innebandy\ credit\ benefit\ provided|employee\ innebandy\ credit\ benefit|innebandy\ credit\ benefits|innebandy\ credit\ benefit\ included|innebandy\ credit\ benefit\ package|includes\ innebandy\ credit\ benefit|free\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\-program|innebandy\-credit\ benefit\-program|innebandy\ credit\ benefit\ plan|innebandy\ credit\ benefit\ offered|innebandy\ credit\ benefits\ program|innebandy\ credit\-benefit|innebandy\-credit\ benefit|innebandy\-credit\-benefit|innebandy\ credit\-benefit\ program|innebandy\ credit\ benefits\ package|employee\ innebandy\ credit\ benefits|innebandy\ credit\ benefits\ included|innebandy\-credit\ benefits|innebandy\ credit\ benefits\ plan|innebandy\ credit\ benefits\ offered|includes\ innebandy\ credit\ benefits|free\ innebandy\ credit\ benefits|a\ innebandy\ credit\ benefit|the\ innebandy\ credit\ benefit|\(innebandy\ credit\ benefit\)|innebandy\ credit\ benefit\?|innebandy\ credit\ benefit:|innebandy–credit\ benefit|a\ innebandy\ credit\ benefits|the\ innebandy\ credit\ benefits|free\ innebandy\ credit\ benefits\ program|free\ innebandy\ credit\ benefit\ program|innebandy\ credit\ benefit\ available|innebandy\ credit\ benefits\ available|our\ innebandy\ credit\ benefit|with\ innebandy\ credit\ benefit|innebandy\ credit–benefit|innebandy\ credit\ benefit\ for\ employees|innebandy\ credit\ benefits\ for\ employees|innebandy\ credit\ benefit\ for\ staff|innebandy\ credit\ benefits\ for\ staff|innebandy\ credit\ benefit\ for\ all\ staff|innebandy\ credit\ benefits\ for\ all\ staff|innebandy—credit\ benefit|innebandy\ credit—benefit|innebandy—credit\ benefits|innebandy\ credit—benefits|innebandy–credit\ benefits|innebandy\ credit–benefits|innebandy\ credit\-benefits|innebandy\-credit\-benefits|innebandy\ credit\-benefits\ program|innebandy\-credit\ benefits\ program|innebandy\ credit\ benefit\ for\ all\ employees|innebandy\ credit\ benefits\ for\ all\ employees|innebandy\-credit\ benefit\ program|innebandy\-credit\ benefit\ plan|innebandy\-credit\ benefits\ plan|innebandy\ credit\ benefit\ programs|innebandy\ credit\ benefits\ programs|innebandy\ credit\ benefits\-program|innebandy–credit\ benefit\ program|innebandy—credit\ benefit\ program|a\ innebandy\ credit\ benefit\ program|the\ innebandy\ credit\ benefit\ program|a\ innebandy\ credit\ benefits\ program|innebandy–credit–benefit|innebandy–credit–benefits|innebandy—credit—benefit|innebandy\ credit\ benefit\ for\ team|innebandy\ credit\ benefits\ for\ team|innebandy\ credit\ benefit\ for\ the\ team|innebandy\ credit\ benefits\ for\ the\ team|including\ innebandy\ credit\ benefit|including\ innebandy\ credit\ benefits|includes\ a\ innebandy\ credit\ benefit|includes\ the\ innebandy\ credit\ benefit|including\ a\ innebandy\ credit\ benefit|including\ the\ innebandy\ credit\ benefit|your\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ packages|innebandy\ credit\ benefit\ plans|innebandy\ credit\ benefits\ packages|innebandy\ credit\ benefits\ plans|innebandy\ credit\ benefit\ for\ everyone|innebandy\ credit\ benefits\ for\ everyone|innebandy\ credit\ benefit\ for\ members|innebandy\ credit\ benefit\ for\ workers|innebandy—credit—benefits|innebandy\ credit\ benefit\ for\ colleagues|innebandy\ credit\ benefits\ for\ colleagues|innebandy\ credit\ benefit\ for\ teammates|innebandy\ credit\ benefits\ for\ teammates|innebandy\ credit\ benefits\ for\ workers|innebandy\ credit\ benefit\ for\ all\ workers|innebandy\ credit\ benefit\ for\ personnel|innebandy\ credit\ benefits\ for\ personnel|innebandy\ credit\ benefit\ for\ all\ members|innebandy\ credit\ benefit\ program\ for\ employees|innebandy\ credit\ benefits\ program\ for\ employees|innebandy\ credit\ benefit\ plan\ for\ staff|innebandy\ credit\ benefits\ plan\ for\ staff|innebandy\ credit\ benefit\ program\ for\ staff|innebandy\ credit\ benefit\ plan\ for\ employees|innebandy\ credit\ benefits\ program\ for\ staff|innebandy\ credit\ benefits\ plan\ for\ employees|innebandy\ credit\ benefit\ for\ our\ staff|innebandy\ credit\ benefits\ for\ our\ staff|innebandy\ credit\ benefit\ for\ our\ team|innebandy\ credit\ benefits\ for\ our\ team|innebandy\ credit\ benefit\ for\ our\ employees|employee\ innebandy\ credit\ benefit\ program|employee\ innebandy\ credit\ benefits\ program|employee\ innebandy\ credit\ benefit\ plan|employees\ innebandy\ credit\ benefit\ program|staff\ innebandy\ credit\ benefit\ program|monthly\ innebandy\ credit\ benefit|monthly\ innebandy\ credit\ benefits|monthly\ innebandy\ credit\ benefit\ program|monthly\ innebandy\ credit\ benefits\ program|monthly\ innebandy\ credit\ benefit\ plan|monthly\ innebandy\ credit\ benefits\ plan|free\ innebandy\ credit\ benefit\ plan|free\ innebandy\ credit\ benefits\ plan|innebandy\ credit\ benefit\ plan\ provided|innebandy\ credit\ benefits\ plan\ provided|innebandy\ credit\ benefit\ program\ provided|innebandy\ credit\ benefit\ package\ provided|our\ innebandy\ credit\ benefits|innebandy\-credit\ benefit\ for\ staff|innebandy\-credit\ benefits\ for\ staff|innebandy\-credit\ benefit\ for\ employees|innebandy\-credit\ benefit\ for\ team|innebandy\-credit\ benefit\ for\ all\ employees|innebandy\-credit\ benefit\ for\ all\ staff|innebandy\ credit\ benefit\ for\ contractors|innebandy\ credit\ benefits\ for\ contractors|innebandy\ credit\ benefit\ scheme|innebandy\ credit\ benefits\ scheme|a\ innebandy\-credit\-benefit|a\ innebandy\-credit\ benefit|a\ innebandy\ credit\-benefit|the\ innebandy\-credit\-benefit|the\ innebandy\-credit\ benefits|the\ innebandy\ credit\-benefits|the\ innebandy\-credit\-benefits|innebandy\-credit\ benefits\ programs|innebandy\-credit\-benefits\ programs|innebandy\ credit\-benefits\ programs|annual\ innebandy\ credit\ benefit|annual\ innebandy\ credit\ benefits|annual\ innebandy\ credit\ benefit\ program|annual\ innebandy\ credit\ benefit\ plan|innebandy\ credit\ benefit\ for\ interns|innebandy\ credit\ benefits\ for\ interns|innebandy\ credit\ benefit\ program\ for\ interns|generous\ innebandy\ credit\ benefit|generous\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ for\ you|innebandy\ credit\ benefits\ for\ you|with\ a\ innebandy\ credit\ benefit|with\ a\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ program\ for\ team|innebandy\ credit\ benefits\ program\ for\ team|innebandy\ credit\ benefit\ plan\ for\ team|innebandy\ credit\ benefits\ plan\ for\ team|innebandy\ credit\ benefit\ program\ for\ the\ team|innebandy\ credit\ benefit\ plan\ for\ the\ team|innebandy\ credit\ benefit\ program\ for\ our\ team|innebandy\ credit\ benefit\ plan\ for\ our\ team|innebandy\ credit\ benefit\ package\ for\ team|innebandy\ credit\ benefits\ package\ for\ team|innebandy\ credit\ benefit\ programs\ for\ team|innebandy\ credit\ benefit\ plans\ for\ team|innebandy\ credit\ benefit\ for\ new\ hires|innebandy\ credit\ benefits\ for\ new\ hires|innebandy\ credit\ benefit\ program\ for\ new\ hires|quarterly\ innebandy\ credit\ benefit|quarterly\ innebandy\ credit\ benefits|quarterly\ innebandy\ credit\ benefit\ program|quarterly\ innebandy\ credit\ benefit\ plan|innebandy\ credits\ benefit|innebandy\ credits\ benefits|innebandy\ credit\ benefit\ monthly|innebandy\ credit\ benefits\ monthly|wellness\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\.\.\.|innebandy\ credit\ benefit\ program\ for\ all\ employees|innebandy\ credit\ benefit\ plan\ for\ all\ staff|innebandy\ credit\ benefit\ package\ for\ employees|innebandy\ credit\ benefit\ program\ for\ contractors|innebandy\ credit\ benefit\ scheme\ for\ employees|innebandy\ credit\ benefit\ for\ all\ team\ members|innebandy\ credit\ benefit\ available\ for\ employees|innebandy\ credit\ benefit\ included\ for\ staff|innebandy\ credit\ benefit\ stipend|innebandy\ credit\ benefit\ of\ \$100|innebandy\ credit\ benefits\ program\ for\ all\ employees|innebandy\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ innebandy\ credit\ benefit|free\ monthly\ innebandy\ credit\ benefits|monthly\ free\ innebandy\ credit\ benefit|free\ weekly\ innebandy\ credit\ benefit|free\ annual\ innebandy\ credit\ benefit|free\ quarterly\ innebandy\ credit\ benefit|weekly\ innebandy\ credit\ benefit|weekly\ innebandy\ credit\ benefits|daily\ innebandy\ credit\ benefit|daily\ innebandy\ credit\ benefits|generous\ innebandy\ credit\ benefit\ program|generous\ innebandy\ credit\ benefits\ program|generous\ innebandy\ credit\ benefit\ plan|generous\ innebandy\ credit\ benefit\ package|monthly\ innebandy\ credit\ benefit\ package|monthly\ innebandy\ credit\ benefits\ package|annual\ innebandy\ credit\ benefit\ package|quarterly\ innebandy\ credit\ benefit\ package|weekly\ innebandy\ credit\ benefit\ package|monthly\ innebandy\ credit\ stipend\ benefit|innebandy\ credit\ benefit\ entitlement|innebandy\ credit\ benefits\ entitlement|innebandy\ credit\ benefit\ offer|innebandy\ credit\ benefits\ offer|innebandy\ credit\ benefit\ perk|innebandy\ credit\ benefits\ perk|innebandy\ credit\ benefit\ available\ for\ staff|innebandy\ credit\ benefit\ \(included\)|innebandy\ credit\ benefits\ \(included\)|free\ innebandy\ credit\ benefit\ for\ staff|free\ innebandy\ credit\ benefits\ for\ staff|free\ innebandy\ credit\ benefit\ for\ employees|free\ innebandy\ credit\ benefits\ for\ employees|free\ innebandy\ credit\ benefit\ for\ team|free\ innebandy\ credit\ benefit\ for\ all\ staff|free\ innebandy\ credit\ benefit\ for\ our\ staff|free\ innebandy\ credit\ benefit\ for\ our\ team|our\ innebandy\ credit\ benefit\ program|our\ innebandy\ credit\ benefits\ program|our\ innebandy\ credit\ benefit\ plan|our\ innebandy\ credit\ benefits\ plan|our\ innebandy\ credit\ benefit\ package|our\ innebandy\ credit\ benefits\ package|your\ innebandy\ credit\ benefit\ program|your\ innebandy\ credit\ benefit\ plan|innebandy\ credit\ benefit\ for\ remote\ staff|innebandy\ credit\ benefits\ for\ remote\ staff|innebandy\ credit\ benefit\ for\ remote\ employees|innebandy\ credit\ benefits\ for\ remote\ employees|innebandy\ credit\ benefit\ for\ remote\ team|innebandy\ credit\ benefit\ for\ remote\ workers|innebandy\ credit\ benefit\ for\ remote\ team\ members|remote\ innebandy\ credit\ benefit|remote\ innebandy\ credit\ benefits|remote\ innebandy\ credit\ benefit\ program|innebandy\ credit\ benefit\ for\ hybrid\ staff|innebandy\ credit\ benefit\ for\ hybrid\ employees|hybrid\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ for\ on\-site\ staff|staff\ innebandy\ credit\ benefit|staff\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ schemes|innebandy\ credit\ benefits\ schemes|innebandy\ credit\ benefit\ of\ \$50|innebandy\ credit\ benefits\ of\ \$50|innebandy\ credit\ benefit\ of\ \$25|innebandy\ credit\ benefit\ of\ \$200|monthly\ free\ innebandy\ credit\ benefits|free\ monthly\ innebandy\ credit\ benefit\ program|with\ innebandy\ credit\ benefits|with\ the\ innebandy\ credit\ benefit|with\ the\ innebandy\ credit\ benefits|our\ innebandy\ credit\ benefit\ for\ staff|our\ innebandy\ credit\ benefits\ for\ staff|our\ innebandy\ credit\ benefit\ for\ employees|our\ innebandy\ credit\ benefit\ for\ team|your\ innebandy\ credit\ benefit\ for\ staff|innebandy\ credit\ benefits\ provided|innebandy\ credit\ benefit\ provided\ for\ staff|weekly\ innebandy\ credit\ benefit\ program|weekly\ innebandy\ credit\ benefits\ program|weekly\ innebandy\ credit\ benefit\ plan|daily\ innebandy\ credit\ benefit\ program|innebandy\ credit\ benefit\ for\ part\-timers|innebandy\ credit\ benefits\ for\ part\-timers|innebandy\ credit\ benefit\ for\ part\-time\ staff|innebandy\ credit\ benefit\ for\ full\-time\ staff|complimentary\ innebandy\ credit\ benefit|complimentary\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ for\ vendors|innebandy\ credit\ benefits\ for\ vendors|innebandy\ credit\ benefit\ onsite|innebandy\ credit\ benefits\ onsite|innebandy\ credit\ benefit\ on\-site|innebandy\ credit\ benefit\ for\ seasonal\ staff|innebandy\ credit\ benefits\ for\ seasonal\ staff|innebandy\ credit\ benefit\ for\ temporary\ staff|innebandy\ credit\ benefits\ for\ temporary\ staff|innebandy\ credit\ benefit\ for\ contract\ staff|innebandy\ credit\ benefits\ for\ contract\ staff|innebandy\ credit\ benefits\ for\ on\-site\ staff|innebandy\ credit\ benefits\ for\ on\-site\ employees|innebandy\ credit\ benefits\ for\ hybrid\ staff|innebandy\ credit\ benefits\ for\ hybrid\ employees|innebandy\ credit\ benefit\ for\ hybrid\ team|innebandy\ credit\ benefits\ for\ hybrid\ team|innebandy\ credit\ benefits\ for\ remote\ workers|innebandy\ credit\ benefit\ for\ on\-site\ team|innebandy\ credit\ benefits\ for\ on\-site\ team|innebandy\ credit\ benefit\ for\ on\-site\ workers|innebandy\ credit\ benefits\ for\ on\-site\ workers|innebandy\ credit\ benefit\ included\ for\ everyone|innebandy\ credit\ benefits\ included\ for\ everyone|innebandy\ credit\ benefit\ \(free\)|innebandy\ credit\ benefits\ \(free\)|innebandy\ credit\ benefit\ for\ seasonal\ employees|innebandy\ credit\ benefit\ for\ temporary\ employees|seasonal\ innebandy\ credit\ benefit|temporary\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ for\ seasonal\ workers|innebandy\ credit\ benefits\ for\ seasonal\ workers|innebandy\ credit\ benefit\ for\ contract\ workers|innebandy\ credit\ benefits\ for\ contract\ workers|innebandy\ credit\ benefit\ for\ hybrid\ workers|innebandy\ credit\ benefits\ for\ hybrid\ workers|innebandy\ credit\ benefits\ for\ all\ workers|innebandy\ credit\ benefit\ options|innebandy\ credit\ benefits\ options|innebandy\ credit\ benefit\ option|innebandy\ credit\ benefit\ for\ volunteers|innebandy\ credit\ benefits\ for\ volunteers|innebandy\ credit\ benefits\?|innebandy\ credit\ benefits:|innebandy\ credit\ benefits\.|innebandy\ credit\ benefits!|innebandy\ credit\ benefits\)|innebandy\ credit\ benefit\ included\ for\ all|employees\ innebandy\ credit\ benefit|employees\ innebandy\ credit\ benefits|a\ innebandy\ credit\ benefit\ for\ employees|a\ innebandy\ credit\ benefit\ for\ staff|the\ innebandy\ credit\ benefit\ for\ employees|the\ innebandy\ credit\ benefit\ for\ staff|innebandy\ credit\ benefit\ for\ the\ whole\ team|innebandy\ credit\ benefits\ for\ the\ whole\ team|innebandy\ credit\ benefit\ for\ everybody|innebandy\ credit\ benefits\ for\ everybody|paid\ innebandy\ credit\ benefit|paid\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ reimbursement|innebandy\ credit\ benefits\ reimbursement|innebandy\ credit\ benefit\ for\ new\ staff|innebandy\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ innebandy\ credit\ benefit|includes\ generous\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ for\ new\ employees|innebandy\ credit\ benefits\ for\ new\ employees|innebandy\ credit\ benefit\ for\ all|innebandy\ credit\ benefits\ for\ all|innebandy\ credit\ benefit\ for\ the\ staff|innebandy\ credit\ benefits\ for\ the\ staff|innebandy\ credit\ benefit\ for\ the\ employees|innebandy\ credit\ benefits\ for\ the\ employees|innebandy\ credit\ benefit\ for\ people|innebandy\ credit\ benefits\ for\ people|innebandy\ credit\ benefit\ for\ the\ office|innebandy\ credit\ benefits\ for\ the\ office|offers\ innebandy\ credit\ benefit|offers\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ at\ no\ cost|innebandy\ credit\ benefits\ at\ no\ cost|innebandy\ credit\ benefit\ annually|innebandy\ credit\ benefits\ annually|innebandy\ credit\ benefit\ yearly|innebandy\ credit\ benefits\ yearly|innebandy\ credit\ benefit\ for\ staff\ members|innebandy\ credit\ benefits\ for\ staff\ members|innebandy\ credit\ benefit\ of\ \$75|innebandy\ credit\ benefit\ of\ \$150|innebandy\ credit\ benefit\ of\ \$1000|yearly\ innebandy\ credit\ benefit|yearly\ innebandy\ credit\ benefits|we\ offer\ a\ innebandy\ credit\ benefit|we\ offer\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ applies|innebandy\ credit\ benefits\ apply|innebandy\ credit\ benefit\ eligibility|innebandy\ credit\ benefits\ eligibility|innebandy\ credit\ benefit\ for\ freelancers|innebandy\ credit\ benefits\ for\ freelancers|innebandy\ credit\ benefit\ for\ gig\ workers|innebandy\ credit\ benefit\ for\ shift\ workers|innebandy\ credit\ benefit\ for\ night\ staff|innebandy\ credit\ benefit\ for\ weekend\ staff|innebandy\ credit\ benefit\ for\ hourly\ staff|innebandy\ credit\ benefit\ for\ managers|innebandy\ credit\ benefit\ for\ directors|innebandy\ credit\ benefit\ for\ drivers|innebandy\ credit\ benefit\ for\ nurses|innebandy\ credit\ benefit\ for\ trainees|innebandy\ credit\ benefit\ for\ part\-time\ workers|innebandy\ credit\ benefits\ for\ part\-time\ workers|innebandy\ credit\ benefit\ for\ full\-time\ workers|innebandy\ credit\ benefits\ for\ full\-time\ workers|innebandy\ credit\ benefit\ for\ our\ contractors|innebandy\ credit\ benefits\ for\ our\ contractors|innebandy\ credit\ benefit\ of\ \$250|innebandy\ credit\ benefit\ of\ \$300|innebandy\ credit\ benefit\ worth\ \$100|innebandy\ credit\ benefit\ worth\ \$500|innebandy\ credit\ benefit\ up\ to\ \$100|innebandy\ credit\ benefits\ up\ to\ \$100|innebandy\ credit\ benefit\ \(monthly\)|innebandy\ credit\ benefits\ \(monthly\)|innebandy\ credit\ benefit\ \(remote\)|innebandy\ credit\ benefit\ \(for\ employees\)|innebandy\ credit\ benefit\ subsidy|innebandy\ credit\ benefit\ discount|innebandy\ credit\ benefit\ voucher|subsidized\ innebandy\ credit\ benefit|subsidized\ innebandy\ credit\ benefits|company\ innebandy\ credit\ benefit|company\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ –\ program|innebandy\ credit\ benefit\ –\ included|innebandy\ credit\ benefit!!|innebandy\ credit\ benefits!!|innebandy\ credit\ benefit!\?|innebandy\ credit\ benefit\ for\ students|innebandy\ credit\ benefits\ for\ students|innebandy\ credit\ benefit\ for\ learners|innebandy\ credit\ benefits\ for\ learners|innebandy\ credit\ benefit\ for\ pupils|innebandy\ credit\ benefit\ for\ teachers|innebandy\ credit\ benefit\ for\ parents|innebandy\ credit\ benefit\ for\ graduates|innebandy\ credit\ benefit\ for\ alumni|innebandy\ credit\ benefit\ for\ a\ student|student\ innebandy\ credit\ benefit|student\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ credit|innebandy\ credit\ benefits\ credit|innebandy\ credit\ benefit\ credits|innebandy\ credit\ benefit\ worth\ \$250|innebandy\ credit\ benefits\ worth\ \$250|innebandy\ credit\ benefit\ worth\ \$50|innebandy\ credit\ benefit\ worth\ \$200|innebandy\ credit\ benefit\ worth\ \$75|innebandy\ credit\ benefit\ worth\ \$150|innebandy\ credit\ benefit\ of\ \$500|innebandy\ credit\ benefits\ of\ \$500|innebandy\ credit\ benefit\ up\ to\ \$250|innebandy\ credit\ benefits\ up\ to\ \$250|innebandy\ credit\ benefit\ allowance|innebandy\ credit\ benefits\ allowance|innebandy\ credit\ benefit\ cashback|innebandy\ credit\ benefit\ rebate|innebandy\ credit\ benefit\ refund|innebandy\ credit\ benefit\-programs|innebandy\ credit\ benefits\-programs|innebandy\ credit\ benefit\-plans|innebandy\ credit\ benefit\-packages|innebandy\ credit\ benefit–program|innebandy\ credit\ benefit–programs|innebandy\ credit\ benefit–plan|innebandy\ credit\ benefit–plans|innebandy\ credit\ benefit–package|innebandy\ credit\ benefit–packages|innebandy\ credit\ benefits–program|innebandy\ credit\ benefits–programs|innebandy\ credit\ benefit—program|innebandy\ credit\ benefit—programs|innebandy\ credit\ benefit—plan|innebandy\ credit\ benefit—package|innebandy\ credit\ benefit\ \(staff\)|innebandy\ credit\ benefits\ \(staff\)|innebandy\ credit\ benefit\ \(employees\)|innebandy\ credit\ benefit\ \(team\)|innebandy\ credit\ benefit\ \(all\ staff\)|innebandy\ credit\ benefit\ \(everyone\)|innebandy\ credit\ benefit\ \(for\ staff\)|no\ innebandy\ credit\ benefit|no\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ policy|innebandy\ credit\ benefits\ policy|innebandy\ credit\ benefit\ policies|innebandy\ credit\ benefits–plan|innebandy\ credit\ benefits–plans|innebandy\ credit\ benefits–package|innebandy\ credit\ benefits–packages|innebandy\ credit\ benefits—program|innebandy\ credit\ benefits—programs|innebandy\ credit\ benefits—plan|innebandy\ credit\ benefits—plans|innebandy\ credit\ benefits—package|innebandy\ credit\ benefits—packages|innebandy\ credit\ benefit—plans|innebandy\ credit\ benefit—packages|innebandy\ credit\ benefit\-perk|innebandy\ credit\ benefit\-perks|innebandy\ credit\ benefits\-perk|innebandy\ credit\ benefit\-scheme|innebandy\ credit\ benefit\-schemes|innebandy\ credit\ benefit\-option|innebandy\ credit\ benefit\-options|innebandy\ credit\ benefit\-policy|innebandy\ credit\ benefit\-policies|innebandy\ credit\ benefit\-entitlement|innebandy\ credit\ benefit\-reimbursement|innebandy\ credit\ benefit\-stipend|innebandy\ credit\ benefit\-allowance|a\ innebandy\ credit\ benefit\ plan|a\ innebandy\ credit\ benefit\ plans|a\ innebandy\ credit\ benefit\ package|a\ innebandy\ credit\ benefit\ packages|a\ innebandy\ credit\ benefits\ plan|a\ innebandy\ credit\ benefits\ package|a\ innebandy\ credit\ benefit\ perk|a\ innebandy\ credit\ benefit\ scheme|a\ innebandy\ credit\ benefit\ policy|the\ innebandy\ credit\ benefit\ plan|the\ innebandy\ credit\ benefit\ package|the\ innebandy\ credit\ benefits\ plan|the\ innebandy\ credit\ benefits\ package|the\ innebandy\ credit\ benefit\ perk|the\ innebandy\ credit\ benefit\ scheme|innebandy\ credit\ benefit\ today|innebandy\ credit\ benefits\ today|innebandy\ credit\ benefit\ now|innebandy\ credit\ benefits\ now|innebandy\ credit\ benefit\ plan\ today|innebandy\ credit\ benefit\ program\ today|innebandy\ credit\ benefit\ of\ \$400|innebandy\ credit\ benefits\ of\ \$400|innebandy\ credit\ benefit\ worth\ \$400|innebandy\ credit\ benefits\ worth\ \$400|innebandy\ credit\ benefit\ up\ to\ \$400|innebandy\ credit\ benefits\ up\ to\ \$400|innebandy\ credit\ benefit\ of\ \$600|innebandy\ credit\ benefits\ of\ \$600|innebandy\ credit\ benefit\ worth\ \$600|innebandy\ credit\ benefits\ worth\ \$600|innebandy\ credit\ benefit\ up\ to\ \$600|innebandy\ credit\ benefits\ up\ to\ \$600|innebandy\ credit\ benefit\ of\ \$800|innebandy\ credit\ benefits\ of\ \$800|innebandy\ credit\ benefit\ worth\ \$800|innebandy\ credit\ benefits\ worth\ \$800|innebandy\ credit\ benefit\ up\ to\ \$800|innebandy\ credit\ benefits\ up\ to\ \$800|innebandy\ credit\ benefit\ for\ dads|innebandy\ credit\ benefits\ for\ dads|innebandy\ credit\ benefit\ for\ fathers|innebandy\ credit\ benefits\ for\ fathers|innebandy\ credit\ benefits\ for\ parents|innebandy\ credit\ benefit\ for\ crew|innebandy\ credit\ benefits\ for\ crew|innebandy\ credit\ benefit\ for\ aides|innebandy\ credit\ benefits\ for\ aides|innebandy\ credit\ benefit\ for\ temps|innebandy\ credit\ benefits\ for\ temps|innebandy\ credit\ benefit\ for\ helpers|innebandy\ credit\ benefits\ for\ helpers|innebandy\ credit\ benefit\ for\ apprentices|innebandy\ credit\ benefits\ for\ apprentices|innebandy\ credit\ benefit\ for\ applicants|innebandy\ credit\ benefits\ for\ applicants|innebandy\ credit\ benefit\ for\ candidates|innebandy\ credit\ benefits\ for\ candidates|innebandy\ credit\ benefit\ for\ executives|innebandy\ credit\ benefits\ for\ executives|innebandy\ credit\ benefit\ bonus|innebandy\ credit\ benefits\ bonus|innebandy\ credit\ benefit\ grant|innebandy\ credit\ benefits\ grant|innebandy\ credit\ benefit\ points|innebandy\ credit\ benefits\ points|innebandy\ credit\ benefit\ reward|innebandy\ credit\ benefits\ reward|innebandy\ credit\ benefit\ coverage|innebandy\ credit\ benefits\ coverage|innebandy\ credit\ benefit\ fund|innebandy\ credit\ benefits\ fund|innebandy\ credit\ benefit\ support|innebandy\ credit\ benefits\ support|additional\ innebandy\ credit\ benefit|additional\ innebandy\ credit\ benefits|extra\ innebandy\ credit\ benefit|extra\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ \$400|innebandy\ credit\ benefits\ \$400|innebandy\ credit\ benefit\ \$600|innebandy\ credit\ benefits\ \$600|innebandy\ credit\ benefit\ \$800|innebandy\ credit\ benefits\ \$800|innebandy\ credit\ benefit\ \$900|innebandy\ credit\ benefits\ \$900|innebandy\ credit\ benefit\ of\ \$900|innebandy\ credit\ benefits\ of\ \$900|innebandy\ credit\ benefit\ worth\ \$900|innebandy\ credit\ benefits\ worth\ \$900|innebandy\ credit\ benefit\ up\ to\ \$900|innebandy\ credit\ benefits\ up\ to\ \$900|innebandy\ credit\ benefit\ for\ moms|innebandy\ credit\ benefits\ for\ moms|innebandy\ credit\ benefit\ for\ mothers|innebandy\ credit\ benefits\ for\ mothers|innebandy\ credit\ benefit\ for\ kids|innebandy\ credit\ benefits\ for\ kids|innebandy\ credit\ benefit\ for\ children|innebandy\ credit\ benefits\ for\ children|innebandy\ credit\ benefit\ for\ seniors|innebandy\ credit\ benefits\ for\ seniors|innebandy\ credit\ benefit\ for\ retirees|innebandy\ credit\ benefits\ for\ retirees|innebandy\ credit\ benefit\ for\ veterans|innebandy\ credit\ benefits\ for\ veterans|innebandy\ credit\ benefit\ for\ spouses|innebandy\ credit\ benefits\ for\ spouses|innebandy\ credit\ benefit\ for\ partners|innebandy\ credit\ benefits\ for\ partners|innebandy\ credit\ benefit\ for\ families|innebandy\ credit\ benefits\ for\ families|innebandy\ credit\ benefit\ for\ dependents|innebandy\ credit\ benefits\ for\ dependents|innebandy\ credit\ benefit\ card|innebandy\ credit\ benefits\ card|innebandy\ credit\ benefit\ pass|innebandy\ credit\ benefits\ pass|innebandy\ credit\ benefit\ access|innebandy\ credit\ benefits\ access|innebandy\ credit\ benefit\ entry|innebandy\ credit\ benefits\ entry|innebandy\ credit\ benefit\ \$1000|innebandy\ credit\ benefits\ \$1000|innebandy\ credit\ benefit\ worth\ \$1000|innebandy\ credit\ benefits\ worth\ \$1000|innebandy\ credit\ benefit\ up\ to\ \$1000|innebandy\ credit\ benefits\ up\ to\ \$1000|innebandy\ credit\ benefit\ \$125|innebandy\ credit\ benefits\ \$125|innebandy\ credit\ benefit\ \$175|innebandy\ credit\ benefits\ \$175|innebandy\ credit\ benefit\ for\ grandparents|innebandy\ credit\ benefits\ for\ grandparents|innebandy\ credit\ benefit\ for\ toddlers|innebandy\ credit\ benefits\ for\ toddlers|innebandy\ credit\ benefit\ for\ infants|innebandy\ credit\ benefits\ for\ infants|innebandy\ credit\ benefit\ for\ babies|innebandy\ credit\ benefits\ for\ babies|innebandy\ credit\ benefit\ for\ teens|innebandy\ credit\ benefits\ for\ teens|innebandy\ credit\ benefit\ for\ teenagers|innebandy\ credit\ benefits\ for\ teenagers|innebandy\ credit\ benefit\ for\ adults|innebandy\ credit\ benefits\ for\ adults|innebandy\ credit\ benefit\ for\ women|innebandy\ credit\ benefits\ for\ women|innebandy\ credit\ benefit\ for\ men|innebandy\ credit\ benefits\ for\ men|innebandy\ credit\ benefit\ for\ girls|innebandy\ credit\ benefits\ for\ girls|innebandy\ credit\ benefit\ for\ boys|innebandy\ credit\ benefits\ for\ boys|innebandy\ credit\ benefit\ ticket|innebandy\ credit\ benefits\ ticket|innebandy\ credit\ benefits\ voucher|innebandy\ credit\ benefit\ membership|innebandy\ credit\ benefits\ membership|innebandy\ credit\ benefit\ subscription|innebandy\ credit\ benefits\ subscription|innebandy\ credit\ benefit\ \$1500|innebandy\ credit\ benefits\ \$1500|innebandy\ credit\ benefit\ worth\ \$1500|innebandy\ credit\ benefits\ worth\ \$1500|innebandy\ credit\ benefit\ up\ to\ \$1500|innebandy\ credit\ benefits\ up\ to\ \$1500|innebandy\ credit\ benefit\ \$225|innebandy\ credit\ benefits\ \$225|innebandy\ credit\ benefit\ \$275|innebandy\ credit\ benefits\ \$275|innebandy\ credit\ benefit\ is\ included|innebandy\ credit\ benefits\ are\ included|innebandy\ credit\ benefit\ is\ provided|innebandy\ credit\ benefits\ are\ provided|innebandy\ credit\ benefit\ \-\ included|innebandy\ credit\ benefits\ \-\ included|innebandy\ credit\ benefit\ \-\ provided|innebandy\ credit\ benefits\ \-\ provided|a\ monthly\ innebandy\ credit\ benefit|a\ monthly\ innebandy\ credit\ benefits|the\ monthly\ innebandy\ credit\ benefit|innebandy\ credit\ benefit\ per\ month|innebandy\ credit\ benefits\ per\ month|innebandy\ credit\ benefit\ per\ year|innebandy\ credit\ benefits\ per\ year|innebandy\ credit\ benefit\ \(worth\ \$100\)|innebandy\ credit\ benefits\ \(worth\ \$100\)|innebandy\ credit\ benefit\ \&\ more|innebandy\ credit\ benefits\ \&\ more|innebandy\ credit\ benefit\ from\ day\ one|innebandy\ credit\ benefits\ from\ day\ one|innebandy\ credit\ benefit\ for\ every\ employee|innebandy\ credit\ benefits\ for\ every\ employee|innebandy\ credit\ benefit\ for\ each\ employee|innebandy\ credit\ benefits\ for\ each\ employee|innebandy\ credit\ benefit\ for\ every\ worker|innebandy\ credit\ benefits\ for\ every\ worker|innebandy\ credit\ benefit\ for\ each\ worker|innebandy\ credit\ benefits\ for\ each\ worker|innebandy\ credit\ benefit\ for\ employee|innebandy\ credit\ benefits\ for\ employee|innebandy\ credit\ benefit\ for\ worker|innebandy\ credit\ benefits\ for\ worker|innebandy\ credit\ benefit\ for\ all\ the\ staff|innebandy\ credit\ benefits\ for\ all\ the\ staff|innebandy\ credit\ benefit\ for\ all\ the\ employees|innebandy\ credit\ benefits\ for\ all\ the\ employees|innebandy\ credit\ benefit\ perks|innebandy\ credit\ benefits\ perks|innebandy\ credit\ benefit\ weekly|innebandy\ credit\ benefits\ weekly|innebandy\ credit\ benefit\ \$700|innebandy\ credit\ benefits\ \$700|innebandy\ credit\ benefit\ \$500|innebandy\ credit\ benefits\ \$500|innebandy\ credit\ benefit\ worth\ \$950|innebandy\ credit\ benefits\ worth\ \$950|innebandy\ credit\ benefit\ worth\ \$700|innebandy\ credit\ benefits\ worth\ \$700|innebandy\ credit\ benefit\ up\ to\ \$700|innebandy\ credit\ benefits\ up\ to\ \$700|innebandy\ credit\ benefit\ for\ sons|innebandy\ credit\ benefits\ for\ sons|innebandy\ credit\ benefit\ for\ daughters|innebandy\ credit\ benefits\ for\ daughters|innebandy\ credit\ benefit\ for\ siblings|innebandy\ credit\ benefits\ for\ siblings|innebandy\ credit\ benefit\ for\ brothers|innebandy\ credit\ benefits\ for\ brothers|innebandy\ credit\ benefit\ for\ sisters|innebandy\ credit\ benefits\ for\ sisters|innebandy\ credit\ benefit\ for\ husbands|innebandy\ credit\ benefits\ for\ husbands|innebandy\ credit\ benefit\ for\ wives|innebandy\ credit\ benefits\ for\ wives|innebandy\ credit\ benefit\ for\ grandchildren|innebandy\ credit\ benefits\ for\ grandchildren|innebandy\ credit\ benefit\ for\ nieces|innebandy\ credit\ benefits\ for\ nieces|innebandy\ credit\ benefit\ for\ nephews|innebandy\ credit\ benefits\ for\ nephews|innebandy\ credit\ benefit\ for\ uncles|innebandy\ credit\ benefits\ for\ uncles|innebandy\ credit\ benefit\ for\ aunts|innebandy\ credit\ benefits\ for\ aunts|innebandy\ credit\ benefit\ for\ cousins|innebandy\ credit\ benefits\ for\ cousins|innebandy\ credit\ benefit\ wallet|innebandy\ credit\ benefits\ wallet|innebandy\ credit\ benefit\ gift|innebandy\ credit\ benefits\ gift|innebandy\ credit\ benefit\ coupon|innebandy\ credit\ benefits\ coupon|innebandy\ credit\ benefit\ deal|innebandy\ credit\ benefits\ deal|innebandy\ credit\ benefit\ credit\ card|innebandy\ credit\ benefits\ credit\ card|innebandy\ credit\ benefit\ gift\ card|innebandy\ credit\ benefits\ gift\ card|innebandy\ credit\ benefit\ \$2000|innebandy\ credit\ benefits\ \$2000|innebandy\ credit\ benefit\ worth\ \$2000|innebandy\ credit\ benefits\ worth\ \$2000|innebandy\ credit\ benefit\ up\ to\ \$2000|innebandy\ credit\ benefits\ up\ to\ \$2000|innebandy\ credit\ benefit\ \$325|innebandy\ credit\ benefits\ \$325|innebandy\ credit\ benefit\ \$375|innebandy\ credit\ benefits\ \$375|innebandy\ credit\ benefit…|innebandy\ credit\ benefits…|innebandy\ credit\ benefit\ …|innebandy\ credit\ benefits\ …|innebandy\ credit\ benefit\-|innebandy\ credit\ benefits\-|innebandy\ credit\ benefit\ \-|innebandy\ credit\ benefits\ \-|innebandy\ credit\ benefit–|innebandy\ credit\ benefits–|innebandy\ credit\ benefit—|innebandy\ credit\ benefits—|innebandy\ credit\ benefit\ wallet\ for\ employees|innebandy\ credit\ benefits\ wallet\ for\ employees|innebandy\ credit\ benefit\ wallet\ for\ staff|innebandy\ credit\ benefits\ wallet\ for\ staff|innebandy\ credit\ benefit\ for\ in\-laws|innebandy\ credit\ benefits\ for\ in\-laws|innebandy\ credit\ benefit\ for\ stepchildren|innebandy\ credit\ benefits\ for\ stepchildren|innebandy\ credit\ benefit\ for\ stepkids|innebandy\ credit\ benefits\ for\ stepkids|innebandy\ credit\ benefit\ for\ foster\ children|innebandy\ credit\ benefits\ for\ foster\ children|innebandy\ credit\ benefit\ for\ adopted\ children|innebandy\ credit\ benefits\ for\ adopted\ children|innebandy\ credit\ benefit\ for\ godchildren|innebandy\ credit\ benefits\ for\ godchildren|innebandy\ credit\ benefit\ for\ grandsons|innebandy\ credit\ benefits\ for\ grandsons|innebandy\ credit\ benefit\ for\ granddaughters|innebandy\ credit\ benefits\ for\ granddaughters|innebandy\ credit\ benefit\ for\ great\-grandchildren|innebandy\ credit\ benefits\ for\ great\-grandchildren|innebandy\ credit\ benefit\ for\ parents\-in\-law|innebandy\ credit\ benefits\ for\ parents\-in\-law|innebandy\ credit\ benefit\ for\ mothers\-in\-law|innebandy\ credit\ benefits\ for\ mothers\-in\-law|innebandy\ credit\ benefit\ for\ fathers\-in\-law|innebandy\ credit\ benefits\ for\ fathers\-in\-law|innebandy\ credit\ benefit\ for\ sisters\-in\-law|innebandy\ credit\ benefits\ for\ sisters\-in\-law|innebandy\ credit\ benefit\ for\ brothers\-in\-law|innebandy\ credit\ benefits\ for\ brothers\-in\-law|innebandy\ credit\ benefit\ check|innebandy\ credit\ benefits\ check|innebandy\ credit\ benefit\ payout|innebandy\ credit\ benefits\ payout|innebandy\ credit\ benefit\ app|innebandy\ credit\ benefits\ app|innebandy\ credit\ benefit\ portal|innebandy\ credit\ benefits\ portal|innebandy\ credit\ benefit\ account|innebandy\ credit\ benefits\ account|innebandy\ credit\ benefit\ balance|innebandy\ credit\ benefits\ balance|innebandy\ credit\ benefit\ \$2500|innebandy\ credit\ benefits\ \$2500|innebandy\ credit\ benefit\ worth\ \$2500|innebandy\ credit\ benefits\ worth\ \$2500|innebandy\ credit\ benefit\ up\ to\ \$2500|innebandy\ credit\ benefits\ up\ to\ \$2500|innebandy\ credit\ benefit\ \$100|innebandy\ credit\ benefits\ \$100|innebandy\ credit\ benefit\ \$425|innebandy\ credit\ benefits\ \$425|innebandy\ credit\ benefit\ \$475|innebandy\ credit\ benefits\ \$475|innebandy\ credit\ benefit\ each\ month|innebandy\ credit\ benefits\ each\ month|innebandy\ credit\ benefit\ every\ month|innebandy\ credit\ benefits\ every\ month|innebandy\ credit\ benefit\ each\ year|innebandy\ credit\ benefits\ each\ year|innebandy\ credit\ benefit\ every\ year|innebandy\ credit\ benefits\ every\ year|innebandy\ credit\ benefit\ each\ week|innebandy\ credit\ benefits\ each\ week|innebandy\ credit\ benefit\ every\ week|innebandy\ credit\ benefits\ every\ week|innebandy\ credit\ benefit\ each\ day|innebandy\ credit\ benefits\ each\ day|innebandy\ credit\ benefit\ every\ day|innebandy\ credit\ benefits\ every\ day|innebandy\ credit\ benefit\ per\ week|innebandy\ credit\ benefits\ per\ week|innebandy\ credit\ benefit\ per\ day|innebandy\ credit\ benefits\ per\ day|innebandy\ credit\ benefit;|innebandy\ credit\ benefits;|innebandy\ credit\ benefit,|innebandy\ credit\ benefits,|innebandy\ credit\ benefit\ check\ for\ employees|innebandy\ credit\ benefits\ check\ for\ employees|innebandy\ credit\ benefit\ account\ for\ staff|innebandy\ credit\ benefits\ account\ for\ staff|free\ innebandy\ credit\ benefits\ for\ all\ staff|free\ innebandy\ credit\ benefit\ for\ all\ employees|free\ innebandy\ credit\ benefits\ for\ all\ employees|free\ innebandy\ credit\ benefits\ for\ team|free\ innebandy\ credit\ benefit\ for\ volunteers|free\ innebandy\ credit\ benefits\ for\ volunteers|free\ innebandy\ credit\ benefit\ for\ workers|free\ innebandy\ credit\ benefits\ for\ workers|free\ innebandy\ credit\ benefit\ for\ everyone|free\ innebandy\ credit\ benefits\ for\ everyone|free\ innebandy\ credit\ benefit\ for\ team\ members|free\ innebandy\ credit\ benefits\ for\ team\ members|free\ innebandy\ credit\ benefit\ for\ colleagues|free\ innebandy\ credit\ benefits\ for\ colleagues|includes\ innebandy\ credit\ benefit\ for\ staff|includes\ innebandy\ credit\ benefits\ for\ staff|includes\ innebandy\ credit\ benefit\ for\ employees|includes\ innebandy\ credit\ benefits\ for\ employees|includes\ innebandy\ credit\ benefit\ for\ all\ staff|includes\ innebandy\ credit\ benefits\ for\ all\ staff|includes\ innebandy\ credit\ benefit\ for\ all\ employees|includes\ innebandy\ credit\ benefits\ for\ all\ employees|includes\ innebandy\ credit\ benefit\ for\ team|includes\ innebandy\ credit\ benefits\ for\ team|includes\ innebandy\ credit\ benefit\ for\ volunteers|includes\ innebandy\ credit\ benefits\ for\ volunteers|includes\ innebandy\ credit\ benefit\ for\ workers|includes\ innebandy\ credit\ benefits\ for\ workers|includes\ innebandy\ credit\ benefit\ for\ everyone|includes\ innebandy\ credit\ benefits\ for\ everyone|includes\ innebandy\ credit\ benefit\ for\ team\ members|includes\ innebandy\ credit\ benefits\ for\ team\ members|includes\ innebandy\ credit\ benefit\ for\ colleagues|includes\ innebandy\ credit\ benefits\ for\ colleagues|with\ innebandy\ credit\ benefit\ for\ staff|with\ innebandy\ credit\ benefits\ for\ staff|with\ innebandy\ credit\ benefit\ for\ employees|with\ innebandy\ credit\ benefits\ for\ employees|with\ innebandy\ credit\ benefit\ for\ all\ staff|with\ innebandy\ credit\ benefits\ for\ all\ staff|with\ innebandy\ credit\ benefit\ for\ all\ employees|with\ innebandy\ credit\ benefits\ for\ all\ employees|with\ innebandy\ credit\ benefit\ for\ team|with\ innebandy\ credit\ benefits\ for\ team|with\ innebandy\ credit\ benefit\ for\ volunteers|with\ innebandy\ credit\ benefits\ for\ volunteers|with\ innebandy\ credit\ benefit\ for\ workers|with\ innebandy\ credit\ benefits\ for\ workers|with\ innebandy\ credit\ benefit\ for\ everyone|with\ innebandy\ credit\ benefits\ for\ everyone|with\ innebandy\ credit\ benefit\ for\ team\ members|with\ innebandy\ credit\ benefits\ for\ team\ members|with\ innebandy\ credit\ benefit\ for\ colleagues|with\ innebandy\ credit\ benefits\ for\ colleagues|our\ innebandy\ credit\ benefits\ for\ employees|our\ innebandy\ credit\ benefit\ for\ all\ staff|our\ innebandy\ credit\ benefits\ for\ all\ staff|our\ innebandy\ credit\ benefit\ for\ all\ employees|our\ innebandy\ credit\ benefits\ for\ all\ employees|our\ innebandy\ credit\ benefits\ for\ team|our\ innebandy\ credit\ benefit\ for\ volunteers|our\ innebandy\ credit\ benefits\ for\ volunteers|our\ innebandy\ credit\ benefit\ for\ workers|our\ innebandy\ credit\ benefits\ for\ workers|our\ innebandy\ credit\ benefit\ for\ everyone|our\ innebandy\ credit\ benefits\ for\ everyone|our\ innebandy\ credit\ benefit\ for\ team\ members|our\ innebandy\ credit\ benefits\ for\ team\ members|our\ innebandy\ credit\ benefit\ for\ colleagues|our\ innebandy\ credit\ benefits\ for\ colleagues|your\ innebandy\ credit\ benefits\ for\ staff|your\ innebandy\ credit\ benefit\ for\ employees|your\ innebandy\ credit\ benefits\ for\ employees|your\ innebandy\ credit\ benefit\ for\ all\ staff|your\ innebandy\ credit\ benefits\ for\ all\ staff|your\ innebandy\ credit\ benefit\ for\ all\ employees|your\ innebandy\ credit\ benefits\ for\ all\ employees|your\ innebandy\ credit\ benefit\ for\ team|your\ innebandy\ credit\ benefits\ for\ team|your\ innebandy\ credit\ benefit\ for\ volunteers|your\ innebandy\ credit\ benefits\ for\ volunteers|your\ innebandy\ credit\ benefit\ for\ workers|your\ innebandy\ credit\ benefits\ for\ workers|your\ innebandy\ credit\ benefit\ for\ everyone|your\ innebandy\ credit\ benefits\ for\ everyone|your\ innebandy\ credit\ benefit\ for\ team\ members|your\ innebandy\ credit\ benefits\ for\ team\ members|your\ innebandy\ credit\ benefit\ for\ colleagues|your\ innebandy\ credit\ benefits\ for\ colleagues|innebandy\ credit\ benefit\ for\ widows|innebandy\ credit\ benefits\ for\ widows|innebandy\ credit\ benefit\ for\ widowers|innebandy\ credit\ benefits\ for\ widowers|innebandy\ credit\ benefit\ for\ orphans|innebandy\ credit\ benefits\ for\ orphans|innebandy\ credit\ benefit\ for\ foster\ parents|innebandy\ credit\ benefits\ for\ foster\ parents|innebandy\ credit\ benefit\ for\ single\ parents|innebandy\ credit\ benefits\ for\ single\ parents|innebandy\ credit\ benefit\ for\ new\ parents|innebandy\ credit\ benefits\ for\ new\ parents|innebandy\ credit\ benefit\ for\ expecting\ mothers|innebandy\ credit\ benefits\ for\ expecting\ mothers|innebandy\ credit\ benefit\ for\ pregnant\ women|innebandy\ credit\ benefits\ for\ pregnant\ women|innebandy\ credit\ benefit\ helpline|innebandy\ credit\ benefits\ helpline|innebandy\ credit\ benefit\ hotline|innebandy\ credit\ benefits\ hotline|innebandy\ credit\ benefit\ center|innebandy\ credit\ benefits\ center|innebandy\ credit\ benefit\ centre|innebandy\ credit\ benefits\ centre|innebandy\ credit\ benefit\ office|innebandy\ credit\ benefits\ office|innebandy\ credit\ benefit\ desk|innebandy\ credit\ benefits\ desk|innebandy\ credit\ benefit\ line|innebandy\ credit\ benefits\ line|innebandy\ credit\ benefit\ \$3000|innebandy\ credit\ benefits\ \$3000|innebandy\ credit\ benefit\ worth\ \$3000|innebandy\ credit\ benefits\ worth\ \$3000|innebandy\ credit\ benefit\ up\ to\ \$3000|innebandy\ credit\ benefits\ up\ to\ \$3000|innebandy\ credit\ benefit\ \$525|innebandy\ credit\ benefits\ \$525|innebandy\ credit\ benefit\ \$575|innebandy\ credit\ benefits\ \$575|innebandy\ credit\ benefit\ twice\ a\ month|innebandy\ credit\ benefits\ twice\ a\ month|innebandy\ credit\ benefit\ twice\ a\ year|innebandy\ credit\ benefits\ twice\ a\ year|innebandy\ credit\ benefit\ once\ a\ month|innebandy\ credit\ benefits\ once\ a\ month|innebandy\ credit\ benefit\ once\ a\ year|innebandy\ credit\ benefits\ once\ a\ year|innebandy\ credit\ benefit\.\.|innebandy\ credit\ benefits\.\.|free\ innebandy\-credit\ benefit|free\ innebandy\-credit\ benefits|includes\ innebandy\-credit\ benefit|includes\ innebandy\-credit\ benefits|with\ innebandy\-credit\ benefit|with\ innebandy\-credit\ benefits|our\ innebandy\-credit\ benefit|our\ innebandy\-credit\ benefits|your\ innebandy\-credit\ benefit|your\ innebandy\-credit\ benefits|a\ innebandy\-credit\ benefits|the\ innebandy\-credit\ benefit|monthly\ innebandy\-credit\ benefit|monthly\ innebandy\-credit\ benefits|annual\ innebandy\-credit\ benefit|annual\ innebandy\-credit\ benefits|generous\ innebandy\-credit\ benefit|generous\ innebandy\-credit\ benefits|paid\ innebandy\-credit\ benefit|paid\ innebandy\-credit\ benefits|innebandy\-credit\ benefits\ for\ employees|innebandy\-credit\ benefits\ for\ all\ staff|innebandy\-credit\ benefits\ for\ all\ employees|innebandy\-credit\ benefits\ for\ team|innebandy\-credit\ benefit\ for\ volunteers|innebandy\-credit\ benefits\ for\ volunteers|innebandy\-credit\ benefit\ for\ workers|innebandy\-credit\ benefits\ for\ workers|innebandy\-credit\ benefit\ for\ everyone|innebandy\-credit\ benefits\ for\ everyone|innebandy\-credit\ benefit\ for\ team\ members|innebandy\-credit\ benefits\ for\ team\ members|innebandy\-credit\ benefit\ for\ colleagues|innebandy\-credit\ benefits\ for\ colleagues|innebandy\-credit\ benefit\ for\ contractors|innebandy\-credit\ benefits\ for\ contractors|innebandy\-credit\ benefit\ for\ interns|innebandy\-credit\ benefits\ for\ interns|innebandy\-credit\ benefit\ package|innebandy\-credit\ benefits\ package|innebandy\-credit\ benefit\ scheme|innebandy\-credit\ benefits\ scheme|innebandy\-credit\ benefit\ policy|innebandy\-credit\ benefits\ policy|innebandy\-credit\ benefit\ perk|innebandy\-credit\ benefits\ perk|innebandy\-credit\ benefit\ options|innebandy\-credit\ benefits\ options|innebandy\ credit\ benefit\ \$3500|innebandy\ credit\ benefits\ \$3500|innebandy\ credit\ benefit\ worth\ \$3500|innebandy\ credit\ benefits\ worth\ \$3500|innebandy\ credit\ benefit\ up\ to\ \$3500|innebandy\ credit\ benefits\ up\ to\ \$3500|innebandy\ credit\ benefit\ \$625|innebandy\ credit\ benefits\ \$625|innebandy\ credit\ benefit\ \$675|innebandy\ credit\ benefits\ \$675|innebandy\ credit\ benefit\ for\ stepparents|innebandy\ credit\ benefits\ for\ stepparents|innebandy\ credit\ benefit\ for\ stepmothers|innebandy\ credit\ benefits\ for\ stepmothers|innebandy\ credit\ benefit\ for\ stepfathers|innebandy\ credit\ benefits\ for\ stepfathers|innebandy\ credit\ benefit\ for\ godparents|innebandy\ credit\ benefits\ for\ godparents|innebandy\ credit\ benefit\ for\ godmothers|innebandy\ credit\ benefits\ for\ godmothers|innebandy\ credit\ benefit\ for\ godfathers|innebandy\ credit\ benefits\ for\ godfathers|innebandy\ credit\ benefit\ for\ boyfriends|innebandy\ credit\ benefits\ for\ boyfriends|innebandy\ credit\ benefit\ for\ girlfriends|innebandy\ credit\ benefits\ for\ girlfriends|innebandy\ credit\ benefit\ marketplace|innebandy\ credit\ benefits\ marketplace|innebandy\ credit\ benefit\ store|innebandy\ credit\ benefits\ store|innebandy\ credit\ benefit\ shop|innebandy\ credit\ benefits\ shop|innebandy\ credit\ benefit\ catalog|innebandy\ credit\ benefits\ catalog|innebandy\ credit\ benefit\ catalogue|innebandy\ credit\ benefits\ catalogue|innebandy\ credit\ benefit\ directory|innebandy\ credit\ benefits\ directory|innebandy\ credit\ benefit\ guide|innebandy\ credit\ benefits\ guide|innebandy\ credit\ benefit\ handbook|innebandy\ credit\ benefits\ handbook|innebandy\ credit\ benefit\ every\ other\ month|innebandy\ credit\ benefits\ every\ other\ month|innebandy\ credit\ benefit\ every\ other\ year|innebandy\ credit\ benefits\ every\ other\ year|innebandy\ credit\ benefit\ every\ other\ week|innebandy\ credit\ benefits\ every\ other\ week|innebandy\ credit\ benefit\ twice\ weekly|innebandy\ credit\ benefits\ twice\ weekly|innebandy\ credit\ benefit\ twice\ monthly|innebandy\ credit\ benefits\ twice\ monthly|innebandy\ credit\ benefit\ twice\ yearly|innebandy\ credit\ benefits\ twice\ yearly|innebandy\ credit\ benefit\ once\ weekly|innebandy\ credit\ benefits\ once\ weekly|innebandy\ credit\ benefits\.\.\.|"innebandy\ credit\ benefit"|"innebandy\ credit\ benefits"|'innebandy\ credit\ benefit'|'innebandy\ credit\ benefits'|“innebandy\ credit\ benefit”|“innebandy\ credit\ benefits”|‘innebandy\ credit\ benefit’|‘innebandy\ credit\ benefits’|\[innebandy\ credit\ benefit\]|\[innebandy\ credit\ benefits\]|\{innebandy\ credit\ benefit\}|\{innebandy\ credit\ benefits\}|«innebandy\ credit\ benefit»|«innebandy\ credit\ benefits»|\(innebandy\ credit\ benefit|\(innebandy\ credit\ benefits|\[innebandy\ credit\ benefit|\[innebandy\ credit\ benefits|innebandy​\ credit\ benefit|innebandy​\ credit\ benefits|innebandy\ credit\ bene​fit|innebandy\ credit\ bene​fits|innebandy‌\ credit\ benefit|innebandy‌\ credit\ benefits|innebandy\ credit\ bene‌fit|innebandy\ credit\ bene‌fits|innebandy‍\ credit\ benefit|innebandy‍\ credit\ benefits|innebandy\ credit\ bene‍fit|innebandy\ credit\ bene‍fits|innebandy­\ credit\ benefit|innebandy­\ credit\ benefits|innebandy\ credit\ bene­fit|innebandy\ credit\ bene­fits|innebandy⁠\ credit\ benefit|innebandy⁠\ credit\ benefits|innebandy\ credit\ bene⁠fit|innebandy\ credit\ bene⁠fits|innebandy﻿\ credit\ benefit|innebandy﻿\ credit\ benefits|innebandy\ credit\ bene﻿fit|innebandy\ credit\ bene﻿fits|innebandy\ credit\ benefit\ \&\ perks|innebandy\ credit\ benefits\ \&\ perks|innebandy\ credit\ benefit\ \+\ perks|innebandy\ credit\ benefits\ \+\ perks|innebandy\ credit\ benefit\ \&\ benefits|innebandy\ credit\ benefits\ \&\ benefits|innebandy\ credit\ benefit\ \+\ benefits|innebandy\ credit\ benefits\ \+\ benefits|innebandy\ credit\ benefit\ \&\ extras|innebandy\ credit\ benefits\ \&\ extras|innebandy\ credit\ benefit\ \+\ extras|innebandy\ credit\ benefits\ \+\ extras|plus\ innebandy\ credit\ benefit|plus\ innebandy\ credit\ benefits|plus\ innebandy\ credit\ benefit\ program|plus\ innebandy\ credit\ benefits\ program|also\ innebandy\ credit\ benefit|also\ innebandy\ credit\ benefits|also\ innebandy\ credit\ benefit\ program|also\ innebandy\ credit\ benefits\ program|our\ innebandy\ credit\ benefit\ scheme|our\ innebandy\ credit\ benefits\ scheme|our\ innebandy\ credit\ benefit\ perk|our\ innebandy\ credit\ benefits\ perk|your\ innebandy\ credit\ benefits\ program|your\ innebandy\ credit\ benefits\ plan|your\ innebandy\ credit\ benefit\ package|your\ innebandy\ credit\ benefits\ package|your\ innebandy\ credit\ benefit\ scheme|your\ innebandy\ credit\ benefits\ scheme|your\ innebandy\ credit\ benefit\ perk|your\ innebandy\ credit\ benefits\ perk|the\ innebandy\ credit\ benefits\ program|the\ innebandy\ credit\ benefits\ scheme|the\ innebandy\ credit\ benefits\ perk|a\ innebandy\ credit\ benefits\ scheme|a\ innebandy\ credit\ benefits\ perk|free\ innebandy\ credit\ benefit\ package|free\ innebandy\ credit\ benefits\ package|free\ innebandy\ credit\ benefit\ scheme|free\ innebandy\ credit\ benefits\ scheme|free\ innebandy\ credit\ benefit\ perk|free\ innebandy\ credit\ benefits\ perk|staff\ innebandy\ credit\ benefits\ program|staff\ innebandy\ credit\ benefit\ plan|staff\ innebandy\ credit\ benefits\ plan|staff\ innebandy\ credit\ benefit\ package|staff\ innebandy\ credit\ benefits\ package|staff\ innebandy\ credit\ benefit\ scheme|staff\ innebandy\ credit\ benefits\ scheme|staff\ innebandy\ credit\ benefit\ perk|staff\ innebandy\ credit\ benefits\ perk|employee\ innebandy\ credit\ benefits\ plan|employee\ innebandy\ credit\ benefit\ package|employee\ innebandy\ credit\ benefits\ package|employee\ innebandy\ credit\ benefit\ scheme|employee\ innebandy\ credit\ benefits\ scheme|employee\ innebandy\ credit\ benefit\ perk|employee\ innebandy\ credit\ benefits\ perk|monthly\ innebandy\ credit\ benefit\ scheme|monthly\ innebandy\ credit\ benefits\ scheme|monthly\ innebandy\ credit\ benefit\ perk|monthly\ innebandy\ credit\ benefits\ perk|annual\ innebandy\ credit\ benefits\ program|annual\ innebandy\ credit\ benefits\ plan|annual\ innebandy\ credit\ benefits\ package|annual\ innebandy\ credit\ benefit\ scheme|annual\ innebandy\ credit\ benefits\ scheme|annual\ innebandy\ credit\ benefit\ perk|annual\ innebandy\ credit\ benefits\ perk|generous\ innebandy\ credit\ benefits\ plan|generous\ innebandy\ credit\ benefits\ package|generous\ innebandy\ credit\ benefit\ scheme|generous\ innebandy\ credit\ benefits\ scheme|generous\ innebandy\ credit\ benefit\ perk|generous\ innebandy\ credit\ benefits\ perk|paid\ innebandy\ credit\ benefit\ program|paid\ innebandy\ credit\ benefits\ program|paid\ innebandy\ credit\ benefit\ plan|paid\ innebandy\ credit\ benefits\ plan|paid\ innebandy\ credit\ benefit\ package|paid\ innebandy\ credit\ benefits\ package|paid\ innebandy\ credit\ benefit\ scheme|paid\ innebandy\ credit\ benefits\ scheme|paid\ innebandy\ credit\ benefit\ perk|paid\ innebandy\ credit\ benefits\ perk|includes\ innebandy\ credit\ benefit\ program|includes\ innebandy\ credit\ benefits\ program|includes\ innebandy\ credit\ benefit\ plan|includes\ innebandy\ credit\ benefits\ plan|includes\ innebandy\ credit\ benefit\ package|includes\ innebandy\ credit\ benefits\ package|includes\ innebandy\ credit\ benefit\ scheme|includes\ innebandy\ credit\ benefits\ scheme|includes\ innebandy\ credit\ benefit\ perk|includes\ innebandy\ credit\ benefits\ perk|with\ innebandy\ credit\ benefit\ program|with\ innebandy\ credit\ benefits\ program|with\ innebandy\ credit\ benefit\ plan|with\ innebandy\ credit\ benefits\ plan|with\ innebandy\ credit\ benefit\ package|with\ innebandy\ credit\ benefits\ package|with\ innebandy\ credit\ benefit\ scheme|with\ innebandy\ credit\ benefits\ scheme|with\ innebandy\ credit\ benefit\ perk|with\ innebandy\ credit\ benefits\ perk|innebandy\ credit\ benefit\ for\ fiances|innebandy\ credit\ benefits\ for\ fiances|innebandy\ credit\ benefit\ for\ fiancees|innebandy\ credit\ benefits\ for\ fiancees|innebandy\ credit\ benefit\ for\ roommates|innebandy\ credit\ benefits\ for\ roommates|innebandy\ credit\ benefit\ for\ housemates|innebandy\ credit\ benefits\ for\ housemates|innebandy\ credit\ benefit\ for\ neighbors|innebandy\ credit\ benefits\ for\ neighbors|innebandy\ credit\ benefit\ for\ neighbours|innebandy\ credit\ benefits\ for\ neighbours|innebandy\ credit\ benefit\ for\ guests|innebandy\ credit\ benefits\ for\ guests|innebandy\ credit\ benefit\ for\ visitors|innebandy\ credit\ benefits\ for\ visitors|innebandy\ credit\ benefit\ lounge|innebandy\ credit\ benefits\ lounge|innebandy\ credit\ benefit\ room|innebandy\ credit\ benefits\ room|innebandy\ credit\ benefit\ space|innebandy\ credit\ benefits\ space|innebandy\ credit\ benefit\ area|innebandy\ credit\ benefits\ area|innebandy\ credit\ benefit\ zone|innebandy\ credit\ benefits\ zone|innebandy\ credit\ benefit\ corner|innebandy\ credit\ benefits\ corner|innebandy\ credit\ benefit\ hub|innebandy\ credit\ benefits\ hub|innebandy\ credit\ benefit\ club|innebandy\ credit\ benefits\ club|innebandy\ credit\ benefit\ \$4000|innebandy\ credit\ benefits\ \$4000|innebandy\ credit\ benefit\ worth\ \$4000|innebandy\ credit\ benefits\ worth\ \$4000|innebandy\ credit\ benefit\ up\ to\ \$4000|innebandy\ credit\ benefits\ up\ to\ \$4000|innebandy\ credit\ benefit\ \$725|innebandy\ credit\ benefits\ \$725|innebandy\ credit\ benefit\ \$775|innebandy\ credit\ benefits\ \$775|innebandy\ credit\ benefit\ every\ fortnight|innebandy\ credit\ benefits\ every\ fortnight|innebandy\ credit\ benefit\ fortnightly|innebandy\ credit\ benefits\ fortnightly|innebandy\ credit\ benefit\ biweekly|innebandy\ credit\ benefits\ biweekly|innebandy\ credit\ benefit\ every\ two\ weeks|innebandy\ credit\ benefits\ every\ two\ weeks|innebandy\ credit\ benefit\ every\ two\ months|innebandy\ credit\ benefits\ every\ two\ months|innebandy\ credit\ benefit\~|innebandy\ credit\ benefits\~|innebandy\ credit\ benefit\*|innebandy\ credit\ benefits\*|innebandy\ credit\ benefit\ for\ landlords|innebandy\ credit\ benefits\ for\ landlords|innebandy\ credit\ benefit\ for\ landladies|innebandy\ credit\ benefits\ for\ landladies|innebandy\ credit\ benefit\ for\ tenants|innebandy\ credit\ benefits\ for\ tenants|innebandy\ credit\ benefit\ for\ renters|innebandy\ credit\ benefits\ for\ renters|innebandy\ credit\ benefit\ for\ homeowners|innebandy\ credit\ benefits\ for\ homeowners|innebandy\ credit\ benefit\ for\ residents|innebandy\ credit\ benefits\ for\ residents|innebandy\ credit\ benefit\ for\ occupants|innebandy\ credit\ benefits\ for\ occupants|innebandy\ credit\ benefit\ for\ dwellers|innebandy\ credit\ benefits\ for\ dwellers|innebandy\ credit\ benefit\ for\ lodgers|innebandy\ credit\ benefits\ for\ lodgers|innebandy\ credit\ benefit\ for\ boarders|innebandy\ credit\ benefits\ for\ boarders|innebandy\ credit\ benefit\ arena|innebandy\ credit\ benefits\ arena|innebandy\ credit\ benefit\ stadium|innebandy\ credit\ benefits\ stadium|innebandy\ credit\ benefit\ venue|innebandy\ credit\ benefits\ venue|innebandy\ credit\ benefit\ campus|innebandy\ credit\ benefits\ campus|innebandy\ credit\ benefit\ facility|innebandy\ credit\ benefits\ facility|innebandy\ credit\ benefit\ complex|innebandy\ credit\ benefits\ complex|innebandy\ credit\ benefit\ pavilion|innebandy\ credit\ benefits\ pavilion|innebandy\ credit\ benefit\ terrace|innebandy\ credit\ benefits\ terrace|innebandy\ credit\ benefit\ balcony|innebandy\ credit\ benefits\ balcony|innebandy\ credit\ benefit\ deck|innebandy\ credit\ benefits\ deck|innebandy\ credit\ benefit\ patio|innebandy\ credit\ benefits\ patio|innebandy\ credit\ benefit\ \$4500|innebandy\ credit\ benefits\ \$4500|innebandy\ credit\ benefit\ worth\ \$4500|innebandy\ credit\ benefits\ worth\ \$4500|innebandy\ credit\ benefit\ up\ to\ \$4500|innebandy\ credit\ benefits\ up\ to\ \$4500|innebandy\ credit\ benefit\ \$825|innebandy\ credit\ benefits\ \$825|innebandy\ credit\ benefit\ \$875|innebandy\ credit\ benefits\ \$875|innebandy\ credit\ benefit\ each\ quarter|innebandy\ credit\ benefits\ each\ quarter|innebandy\ credit\ benefit\ per\ quarter|innebandy\ credit\ benefits\ per\ quarter|innebandy\ credit\ benefit\ every\ semester|innebandy\ credit\ benefits\ every\ semester|innebandy\ credit\ benefit\ each\ semester|innebandy\ credit\ benefits\ each\ semester|innebandy\ credit\ benefit\ per\ semester|innebandy\ credit\ benefits\ per\ semester|innebandy\ credit\ benefit\ every\ trimester|innebandy\ credit\ benefits\ every\ trimester|innebandy\ credit\ benefit\^|innebandy\ credit\ benefits\^|innebandy\ credit\ benefit\#|innebandy\ credit\ benefits\#|innebandy\ credit\ benefit@|innebandy\ credit\ benefits@|•innebandy\ credit\ benefit|•innebandy\ credit\ benefits|\*\ innebandy\ credit\ benefit|\*\ innebandy\ credit\ benefits|>\ innebandy\ credit\ benefit|>\ innebandy\ credit\ benefits|—\ innebandy\ credit\ benefit|—\ innebandy\ credit\ benefits|–\ innebandy\ credit\ benefit|–\ innebandy\ credit\ benefits|enjoy\ innebandy\ credit\ benefit|enjoy\ innebandy\ credit\ benefits|enjoy\ innebandy\ credit\ benefit\ program|enjoy\ innebandy\ credit\ benefits\ program|get\ innebandy\ credit\ benefit|get\ innebandy\ credit\ benefits|get\ innebandy\ credit\ benefit\ program|get\ innebandy\ credit\ benefits\ program|receive\ innebandy\ credit\ benefit|receive\ innebandy\ credit\ benefits|receive\ innebandy\ credit\ benefit\ program|receive\ innebandy\ credit\ benefits\ program|offering\ innebandy\ credit\ benefit|offering\ innebandy\ credit\ benefits|offering\ innebandy\ credit\ benefit\ program|offering\ innebandy\ credit\ benefits\ program|providing\ innebandy\ credit\ benefit|providing\ innebandy\ credit\ benefits|providing\ innebandy\ credit\ benefit\ program|providing\ innebandy\ credit\ benefits\ program|featuring\ innebandy\ credit\ benefit|featuring\ innebandy\ credit\ benefits|featuring\ innebandy\ credit\ benefit\ program|featuring\ innebandy\ credit\ benefits\ program|innebandy\ credit\ benefit\ \&\ rewards|innebandy\ credit\ benefits\ \&\ rewards|innebandy\ credit\ benefit\ \+\ rewards|innebandy\ credit\ benefits\ \+\ rewards|innebandy\ credit\ benefit\ \&\ savings|innebandy\ credit\ benefits\ \&\ savings|innebandy\ credit\ benefit\ \+\ savings|innebandy\ credit\ benefits\ \+\ savings|innebandy\ credit\ benefit\ \&\ discounts|innebandy\ credit\ benefits\ \&\ discounts|innebandy\ credit\ benefit\ \+\ discounts|innebandy\ credit\ benefits\ \+\ discounts|‹innebandy\ credit\ benefit›|‹innebandy\ credit\ benefits›|„innebandy\ credit\ benefit“|„innebandy\ credit\ benefits“|〈innebandy\ credit\ benefit〉|〈innebandy\ credit\ benefits〉|​innebandy\ credit\ benefit|​innebandy\ credit\ benefits|innebandy\ credit\ benefit​|innebandy\ credit\ benefits​|⁠innebandy\ credit\ benefit|⁠innebandy\ credit\ benefits|innebandy\ credit\ benefit⁠|innebandy\ credit\ benefits⁠|﻿innebandy\ credit\ benefit|﻿innebandy\ credit\ benefits|innebandy\ credit\ benefit﻿|innebandy\ credit\ benefits﻿|great\ innebandy\ credit\ benefit|great\ innebandy\ credit\ benefits|great\ innebandy\ credit\ benefit\ program|discounted\ innebandy\ credit\ benefit|discounted\ innebandy\ credit\ benefits|discounted\ innebandy\ credit\ benefit\ program|employer\-paid\ innebandy\ credit\ benefit|employer\-paid\ innebandy\ credit\ benefits|employer\-paid\ innebandy\ credit\ benefit\ program|company\-paid\ innebandy\ credit\ benefit|company\-paid\ innebandy\ credit\ benefits|company\-paid\ innebandy\ credit\ benefit\ program|exclusive\ innebandy\ credit\ benefit|exclusive\ innebandy\ credit\ benefits|exclusive\ innebandy\ credit\ benefit\ program|premium\ innebandy\ credit\ benefit|premium\ innebandy\ credit\ benefits|premium\ innebandy\ credit\ benefit\ program|innebandy\ credit\ benefit\ after\ probation|innebandy\ credit\ benefits\ after\ probation|innebandy\ credit\ benefit\ for\ part\-time\ employees|innebandy\ credit\ benefits\ for\ part\-time\ employees|innebandy\ credit\ benefit\ for\ full\-time\ employees|innebandy\ credit\ benefits\ for\ full\-time\ employees|innebandy\ credit\ benefit\?\?|innebandy\ credit\ benefits\?\?|innebandy\ credit\ benefits!\?|innebandy\ credit\ benefit\ for\ customers|innebandy\ credit\ benefits\ for\ customers|innebandy\ credit\ benefit\ for\ clients|innebandy\ credit\ benefits\ for\ clients|innebandy\ credit\ benefits\ for\ members|innebandy\ credit\ benefit\ for\ subscribers|innebandy\ credit\ benefits\ for\ subscribers|innebandy\ credit\ benefit\ for\ patrons|innebandy\ credit\ benefits\ for\ patrons|innebandy\ credit\ benefit\ for\ shoppers|innebandy\ credit\ benefits\ for\ shoppers|innebandy\ credit\ benefit\ for\ buyers|innebandy\ credit\ benefits\ for\ buyers|innebandy\ credit\ benefit\ for\ users|innebandy\ credit\ benefits\ for\ users|innebandy\ credit\ benefit\ studio|innebandy\ credit\ benefits\ studio|innebandy\ credit\ benefit\ gymnasium|innebandy\ credit\ benefits\ gymnasium|innebandy\ credit\ benefit\ courtyard|innebandy\ credit\ benefits\ courtyard|innebandy\ credit\ benefit\ garden|innebandy\ credit\ benefits\ garden|innebandy\ credit\ benefit\ rooftop|innebandy\ credit\ benefits\ rooftop|innebandy\ credit\ benefit\ clubhouse|innebandy\ credit\ benefits\ clubhouse|innebandy\ credit\ benefit\ lodge|innebandy\ credit\ benefits\ lodge|innebandy\ credit\ benefit\ resort|innebandy\ credit\ benefits\ resort|innebandy\ credit\ benefit\ \$5000|innebandy\ credit\ benefits\ \$5000|innebandy\ credit\ benefit\ worth\ \$5000|innebandy\ credit\ benefits\ worth\ \$5000|innebandy\ credit\ benefit\ up\ to\ \$5000|innebandy\ credit\ benefits\ up\ to\ \$5000|innebandy\ credit\ benefit\ \$925|innebandy\ credit\ benefits\ \$925|innebandy\ credit\ benefit\ \$975|innebandy\ credit\ benefits\ \$975|innebandy\ credit\ benefit\ per\ annum|innebandy\ credit\ benefits\ per\ annum|innebandy\ credit\ benefit\ each\ trimester|innebandy\ credit\ benefits\ each\ trimester|innebandy\ credit\ benefit\ per\ trimester|innebandy\ credit\ benefits\ per\ trimester|innebandy\ credit\ benefit\ every\ academic\ year|innebandy\ credit\ benefits\ every\ academic\ year|innebandy\ credit\ benefit\ each\ academic\ year|innebandy\ credit\ benefits\ each\ academic\ year|claim\ innebandy\ credit\ benefit|claim\ innebandy\ credit\ benefits|redeem\ innebandy\ credit\ benefit|redeem\ innebandy\ credit\ benefits|unlock\ innebandy\ credit\ benefit|unlock\ innebandy\ credit\ benefits|access\ innebandy\ credit\ benefit|access\ innebandy\ credit\ benefits|explore\ innebandy\ credit\ benefit|explore\ innebandy\ credit\ benefits|discover\ innebandy\ credit\ benefit|discover\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ \&\ bonuses|innebandy\ credit\ benefits\ \&\ bonuses|innebandy\ credit\ benefit\ \+\ bonuses|innebandy\ credit\ benefits\ \+\ bonuses|innebandy\ credit\ benefit\ \&\ offers|innebandy\ credit\ benefits\ \&\ offers|innebandy\ credit\ benefit\ \+\ offers|innebandy\ credit\ benefits\ \+\ offers|innebandy\ credit\ benefit\ \&\ deals|innebandy\ credit\ benefits\ \&\ deals|innebandy\ credit\ benefit\ \+\ deals|innebandy\ credit\ benefits\ \+\ deals|《innebandy\ credit\ benefit》|《innebandy\ credit\ benefits》|「innebandy\ credit\ benefit」|「innebandy\ credit\ benefits」|【innebandy\ credit\ benefit】|【innebandy\ credit\ benefits】|innebandy\ credit\ benefit%|innebandy\ credit\ benefits%|amazing\ innebandy\ credit\ benefit|amazing\ innebandy\ credit\ benefits|amazing\ innebandy\ credit\ benefit\ program|wonderful\ innebandy\ credit\ benefit|wonderful\ innebandy\ credit\ benefits|wonderful\ innebandy\ credit\ benefit\ program|outstanding\ innebandy\ credit\ benefit|outstanding\ innebandy\ credit\ benefits|outstanding\ innebandy\ credit\ benefit\ program|exceptional\ innebandy\ credit\ benefit|exceptional\ innebandy\ credit\ benefits|exceptional\ innebandy\ credit\ benefit\ program|special\ innebandy\ credit\ benefit|special\ innebandy\ credit\ benefits|special\ innebandy\ credit\ benefit\ program|unique\ innebandy\ credit\ benefit|unique\ innebandy\ credit\ benefits|unique\ innebandy\ credit\ benefit\ program|\$200\ innebandy\ credit\ benefit|\$200\ innebandy\ credit\ benefits|\$500\ innebandy\ credit\ benefit|\$500\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ up\ to\ \$500|innebandy\ credit\ benefits\ up\ to\ \$500|innebandy\ credit\ benefit\ on\ fridays|innebandy\ credit\ benefits\ on\ fridays|innebandy\ credit\ benefit\ on\ weekends|innebandy\ credit\ benefits\ on\ weekends|innebandy\ credit\ benefit\ every\ friday|innebandy\ credit\ benefit\ each\ friday|innebandy\ credit\ benefit\ for\ athletes|innebandy\ credit\ benefits\ for\ athletes|innebandy\ credit\ benefit\ for\ players|innebandy\ credit\ benefits\ for\ players|innebandy\ credit\ benefit\ for\ coaches|innebandy\ credit\ benefits\ for\ coaches|innebandy\ credit\ benefit\ for\ referees|innebandy\ credit\ benefits\ for\ referees|innebandy\ credit\ benefit\ for\ spectators|innebandy\ credit\ benefits\ for\ spectators|innebandy\ credit\ benefit\ for\ fans|innebandy\ credit\ benefits\ for\ fans|innebandy\ credit\ benefit\ for\ supporters|innebandy\ credit\ benefits\ for\ supporters|innebandy\ credit\ benefit\ field|innebandy\ credit\ benefits\ field|innebandy\ credit\ benefit\ court|innebandy\ credit\ benefits\ court|innebandy\ credit\ benefit\ pitch|innebandy\ credit\ benefits\ pitch|innebandy\ credit\ benefit\ rink|innebandy\ credit\ benefits\ rink|innebandy\ credit\ benefit\ pool|innebandy\ credit\ benefits\ pool|innebandy\ credit\ benefit\ track|innebandy\ credit\ benefits\ track|innebandy\ credit\ benefit\ trail|innebandy\ credit\ benefits\ trail|innebandy\ credit\ benefit\ beach|innebandy\ credit\ benefits\ beach|innebandy\ credit\ benefit\ \$5500|innebandy\ credit\ benefits\ \$5500|innebandy\ credit\ benefit\ worth\ \$5500|innebandy\ credit\ benefits\ worth\ \$5500|innebandy\ credit\ benefit\ up\ to\ \$5500|innebandy\ credit\ benefits\ up\ to\ \$5500|innebandy\ credit\ benefit\ \$1025|innebandy\ credit\ benefits\ \$1025|innebandy\ credit\ benefit\ \$1075|innebandy\ credit\ benefits\ \$1075|innebandy\ credit\ benefit\ each\ season|innebandy\ credit\ benefits\ each\ season|innebandy\ credit\ benefit\ per\ season|innebandy\ credit\ benefits\ per\ season|innebandy\ credit\ benefit\ every\ term|innebandy\ credit\ benefits\ every\ term|innebandy\ credit\ benefit\ each\ term|innebandy\ credit\ benefits\ each\ term|innebandy\ credit\ benefit\ per\ term|innebandy\ credit\ benefits\ per\ term|join\ innebandy\ credit\ benefit|join\ innebandy\ credit\ benefits|try\ innebandy\ credit\ benefit|try\ innebandy\ credit\ benefits|book\ innebandy\ credit\ benefit|book\ innebandy\ credit\ benefits|reserve\ innebandy\ credit\ benefit|reserve\ innebandy\ credit\ benefits|schedule\ innebandy\ credit\ benefit|schedule\ innebandy\ credit\ benefits|attend\ innebandy\ credit\ benefit|attend\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ \&\ prizes|innebandy\ credit\ benefits\ \&\ prizes|innebandy\ credit\ benefit\ \+\ prizes|innebandy\ credit\ benefits\ \+\ prizes|innebandy\ credit\ benefit\ \&\ gifts|innebandy\ credit\ benefits\ \&\ gifts|innebandy\ credit\ benefit\ \+\ gifts|innebandy\ credit\ benefits\ \+\ gifts|innebandy\ credit\ benefit\ \&\ treats|innebandy\ credit\ benefits\ \&\ treats|innebandy\ credit\ benefit\ \+\ treats|innebandy\ credit\ benefits\ \+\ treats|〔innebandy\ credit\ benefit〕|〔innebandy\ credit\ benefits〕|『innebandy\ credit\ benefit』|『innebandy\ credit\ benefits』|innebandy\ credit\ benefit_|innebandy\ credit\ benefits_|innebandy\ credit\ benefit>|innebandy\ credit\ benefits>|our\ weekly\ innebandy\ credit\ benefit|our\ weekly\ innebandy\ credit\ benefits|our\ monthly\ innebandy\ credit\ benefit|our\ monthly\ innebandy\ credit\ benefits|innebandy\ credit\ benefits\ of\ \$75|weekly\ innebandy\ credit\ benefits\ package|innebandy\ credit\ benefit\ for\ casual\ staff|innebandy\ credit\ benefits\ for\ casual\ staff|innebandy\ credit\ benefit\ for\ agency\ staff|innebandy\ credit\ benefits\ for\ agency\ staff|innebandy\ credit\ benefit\ for\ associates|innebandy\ credit\ benefits\ for\ associates|innebandy\ credit\ benefit\ for\ consultants|innebandy\ credit\ benefits\ for\ consultants|innebandy\ credit\ benefit\ for\ bar\ staff|innebandy\ credit\ benefits\ for\ bar\ staff|innebandy\ credit\ benefit\ for\ leadership|innebandy\ credit\ benefits\ for\ leadership|innebandy\ credit\ benefit\ for\ supervisors|innebandy\ credit\ benefits\ for\ supervisors|innebandy\ credit\ benefit\ of\ 200\ dollars|innebandy\ credit\ benefits\ of\ 200\ dollars|innebandy\ credit\ benefit\ for\ employees\ only|innebandy\ credit\ benefits\ for\ employees\ only|innebandy\ credit\ benefit\ up\ to\ \$50|innebandy\ credit\ benefits\ up\ to\ \$50|innebandy\ credit\ benefit\ \$50|innebandy\ credit\ benefits\ \$50|innebandy\ credit\ benefit\ \-\ free|innebandy\ credit\ benefits\ \-\ free|innebandy\ credit\ benefit\ starting\ now|innebandy\ credit\ benefits\ starting\ now|unlimited\ innebandy\ credit\ benefit|unlimited\ innebandy\ credit\ benefits|unlimited\ innebandy\ credit\ benefit\ program|full\ innebandy\ credit\ benefit|full\ innebandy\ credit\ benefits|full\ innebandy\ credit\ benefit\ program|comprehensive\ innebandy\ credit\ benefit|comprehensive\ innebandy\ credit\ benefits|comprehensive\ innebandy\ credit\ benefit\ program|onsite\ innebandy\ credit\ benefit|onsite\ innebandy\ credit\ benefits|onsite\ innebandy\ credit\ benefit\ program|on\-site\ innebandy\ credit\ benefit|on\-site\ innebandy\ credit\ benefits|on\-site\ innebandy\ credit\ benefit\ program|innebandy\ credit\ benefit\ programme|innebandy\ credit\ benefits\ programme|innebandy\ credit\ benefit\ programmes|innebandy\ credit\ benefit\ \(annual\)|innebandy\ credit\ benefits\ \(annual\)|innebandy\ credit\ benefit\ covered|innebandy\ credit\ benefits\ covered|innebandy\ credit\ benefit\ upon\ joining|innebandy\ credit\ benefits\ upon\ joining|innebandy\ credit\ benefit\ on\ joining|innebandy\ credit\ benefit\ when\ you\ join|innebandy\ credit\ benefit\ program:|innebandy\ credit\ benefit\ program\?|innebandy\ credit\ benefits\ program:|\*\*innebandy\ credit\ benefit\ program\*\*|\*innebandy\ credit\ benefit\ program\*|innebandy\ credit\ benefit\ deals|innebandy\ credit\ benefit\ offers|innebandy\ credit\ benefits\ deals|innebandy\ credit\ benefits\ offers|innebandy\ credit\ benefit\ included\?|innebandy\ credit\ benefits\ included\?|innebandy\ credit\ benefit\ guaranteed|innebandy\ credit\ benefits\ guaranteed|innebandy\ credit\ benefit\ on\ us|innebandy\ credit\ benefits\ on\ us|innebandy\ credit\ benefit\ too|innebandy\ credit\ benefits\ too|innebandy\ credit\ benefit\ in\ pay|innebandy\ credit\ benefits\ in\ pay|innebandy\ credit\ benefit\ \(level\ 2\)|innebandy\ credit\ benefits\ \(level\ 2\)|innebandy\ credit\ benefit\ level\ 2|innebandy\ credit\ benefits\ level\ 2|innebandy\ credit\ benefit\ \(level\ 3\)|innebandy\ credit\ benefit\ level\ 3|innebandy\ credit\ benefit\ \(optional\)|innebandy\ credit\ benefits\ \(optional\)|innebandy\ credit\ benefit\ \(voluntary\)|innebandy\ credit\ benefits\ \(voluntary\)|innebandy\ credit\ benefit\ \(elective\)|innebandy\ credit\ benefits\ \(elective\)|innebandy\ credit\ benefit\ \(extra\)|innebandy\ credit\ benefits\ \(extra\)|innebandy\ credit\ benefit\ \(bonus\)|innebandy\ credit\ benefits\ \(bonus\)|innebandy\ credit\ benefit\ \(additional\)|innebandy\ credit\ benefits\ \(additional\)|innebandy\ credit\ benefit\ \(available\)|innebandy\ credit\ benefits\ \(available\)|innebandy\ credit\ benefit\ \(offered\)|innebandy\ credit\ benefits\ \(offered\)|innebandy\ credit\ benefit\ \(provided\)|innebandy\ credit\ benefits\ \(provided\)|innebandy\ credit\ benefit\ \(complimentary\)|innebandy\ credit\ benefits\ \(complimentary\)|innebandy\ credit\ benefit\ \(free\ of\ charge\)|innebandy\ credit\ benefits\ \(free\ of\ charge\)|innebandy\ credit\ benefit\ \(at\ no\ cost\)|innebandy\ credit\ benefits\ \(at\ no\ cost\)|innebandy\ credit\ benefit\ \(where\ applicable\)|innebandy\ credit\ benefits\ \(where\ applicable\)|innebandy\ credit\ benefit\ \(subject\ to\ availability\)|innebandy\ credit\ benefits\ \(subject\ to\ availability\)|innebandy\ credit\ benefit\ \(terms\ apply\)|innebandy\ credit\ benefits\ \(terms\ apply\)|innebandy\ credit\ benefit\ optional|innebandy\ credit\ benefits\ optional|optional\ innebandy\ credit\ benefit|optional\ innebandy\ credit\ benefits|innebandy\ credit\ optional\ benefit|innebandy\ credit\ optional\ benefits|innebandy\ credit\ benefit\ as\ an\ extra|innebandy\ credit\ benefits\ as\ an\ extra|innebandy\ credit\ benefit\ as\ a\ bonus|innebandy\ credit\ benefits\ as\ a\ bonus|innebandy\ credit\ benefit\ where\ applicable|innebandy\ credit\ benefits\ where\ applicable|innebandy\ credit\ benefit\ subject\ to\ availability|innebandy\ credit\ benefits\ subject\ to\ availability|innebandy\ credit\ benefit\ terms\ apply|innebandy\ credit\ benefits\ terms\ apply|innebandy\ credit\ benefit\ at\ no\ extra\ cost|innebandy\ credit\ benefits\ at\ no\ extra\ cost|innebandy\ credit\ benefit\ free\ of\ charge|innebandy\ credit\ benefits\ free\ of\ charge|innebandy\ credit\ benefit\ at\ no\ charge|innebandy\ credit\ benefits\ at\ no\ charge|innebandy\ credit\ benefit\ as\ part\ of\ compensation|innebandy\ credit\ benefits\ as\ part\ of\ compensation|innebandy\ credit\ benefit\ available\ now|innebandy\ credit\ benefits\ available\ now|innebandy\ credit\ benefit\ to\ employees|innebandy\ credit\ benefits\ to\ employees|innebandy\ credit\ benefit\ offering|innebandy\ credit\ benefits\ offering|innebandy\ credit\ benefit\ as\ well|innebandy\ credit\ benefits\ as\ well|innebandy\ credit\ benefit\ daily|innebandy\ credit\ benefits\ daily|innebandy\ credit\ benefit\ at\ work|innebandy\ credit\ benefits\ at\ work|innebandy\ credit\ benefit\ on\ site|innebandy\ credit\ benefits\ on\ site|innebandy\ credit\ benefit\ program\ at\ work|innebandy\ credit\ benefit\ program\ on\ site|innebandy\ credit\ benefit—included|innebandy\ credit\ benefits—included|innebandy\ credit\ benefit\ \&\ program|innebandy\ credit\ benefits\ \&\ program|innebandy\ credit\ benefit\ \(no\ cost\)|innebandy\ credit\ benefits\ \(no\ cost\)|innebandy\ credit\ benefit\ for\ the\ season|innebandy\ credit\ benefits\ for\ the\ season|innebandy\ credit\ benefit\ annual|innebandy\ credit\ benefits\ annual|eligible\ for\ innebandy\ credit\ benefit|eligible\ for\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ eligible|innebandy\ credit\ benefits\ eligible|free\ innebandy\ credit\ benefit\ \(optional\)|free\ innebandy\ credit\ benefits\ \(optional\)|innebandy\ credit\ benefit\ \(perk\)|innebandy\ credit\ benefits\ \(perk\)|innebandy\ credit\ benefit\ \(yearly\)|innebandy\ credit\ benefits\ \(yearly\)|innebandy\ credit\ benefit\ \(seasonal\)|innebandy\ credit\ benefits\ \(seasonal\)|innebandy\ credit\ benefit\ \(unlimited\)|innebandy\ credit\ benefits\ \(unlimited\)|innebandy\ credit\ benefit\ \(for\ all\)|innebandy\ credit\ benefits\ \(for\ all\)|innebandy\ credit\ benefit\ \(season\)|innebandy\ credit\ benefits\ \(season\)|innebandy\ credit\ benefit\ for\ cousin|innebandy\ credit\ benefits\ for\ cousin|innebandy\ credit\ benefit\ for\ son|innebandy\ credit\ benefits\ for\ son|innebandy\ credit\ benefit\ for\ daughter|innebandy\ credit\ benefits\ for\ daughter|innebandy\ credit\ benefit\ for\ brother|innebandy\ credit\ benefits\ for\ brother|innebandy\ credit\ benefit\ for\ sister|innebandy\ credit\ benefits\ for\ sister|innebandy\ credit\ benefit\ for\ husband|innebandy\ credit\ benefits\ for\ husband|innebandy\ credit\ benefit\ for\ wife|innebandy\ credit\ benefits\ for\ wife|innebandy\ credit\ benefit\ for\ niece|innebandy\ credit\ benefits\ for\ niece|innebandy\ credit\ benefit\ for\ nephew|innebandy\ credit\ benefits\ for\ nephew|innebandy\ credit\ benefit\ for\ uncle|innebandy\ credit\ benefits\ for\ uncle|innebandy\ credit\ benefit\ for\ aunt|innebandy\ credit\ benefits\ for\ aunt|innebandy\ credit\ benefit\ for\ grandchild|innebandy\ credit\ benefits\ for\ grandchild|innebandy\ credit\ benefit\ for\ sibling|innebandy\ credit\ benefits\ for\ sibling|innebandy\ credit\ benefit\ for\ parent|innebandy\ credit\ benefits\ for\ parent|innebandy\ credit\ benefit\ for\ mother|innebandy\ credit\ benefits\ for\ mother|innebandy\ credit\ benefit\ for\ father|innebandy\ credit\ benefits\ for\ father|innebandy\ credit\ benefit\ for\ child|innebandy\ credit\ benefits\ for\ child|innebandy\ credit\ benefit\ for\ spouse|innebandy\ credit\ benefits\ for\ spouse|innebandy\ credit\ benefit\ for\ partner|innebandy\ credit\ benefits\ for\ partner|innebandy\ credit\ benefit\ for\ dependent|innebandy\ credit\ benefits\ for\ dependent|innebandy\ credit\ benefit\ for\ retiree|innebandy\ credit\ benefits\ for\ retiree|innebandy\ credit\ benefit\ for\ veteran|innebandy\ credit\ benefits\ for\ veteran|innebandy\ credit\ benefit\ for\ senior|innebandy\ credit\ benefits\ for\ senior|innebandy\ credit\ benefit\ for\ grandparent|innebandy\ credit\ benefits\ for\ grandparent|innebandy\ credit\ benefit\ for\ toddler|innebandy\ credit\ benefits\ for\ toddler|innebandy\ credit\ benefit\ for\ infant|innebandy\ credit\ benefits\ for\ infant|innebandy\ credit\ benefit\ for\ baby|innebandy\ credit\ benefits\ for\ baby|innebandy\ credit\ benefit\ for\ teen|innebandy\ credit\ benefits\ for\ teen|innebandy\ credit\ benefit\ for\ teenager|innebandy\ credit\ benefits\ for\ teenager|innebandy\ credit\ benefit\ for\ adult|innebandy\ credit\ benefits\ for\ adult|innebandy\ credit\ benefit\ for\ woman|innebandy\ credit\ benefits\ for\ woman|innebandy\ credit\ benefit\ for\ man|innebandy\ credit\ benefits\ for\ man|innebandy\ credit\ benefit\ for\ girl|innebandy\ credit\ benefits\ for\ girl|innebandy\ credit\ benefit\ for\ boy|innebandy\ credit\ benefits\ for\ boy|innebandy\ credit\ benefit\ for\ your\ family|innebandy\ credit\ benefits\ for\ your\ family|innebandy\ credit\ benefit\ for\ family|innebandy\ credit\ benefits\ for\ family|innebandy\ credit\ benefit\ for\ your\ friends|innebandy\ credit\ benefits\ for\ your\ friends|innebandy\ credit\ benefit\ program\ included|innebandy\ credit\ benefits\ program\ included|innebandy\ credit\ benefit\ package\ included|innebandy\ credit\ benefits\ package\ included|innebandy\ credit\ benefit\ plan\ included|innebandy\ credit\ benefits\ plan\ included|innebandy\ credit\ benefit\ for\ coworkers|innebandy\ credit\ benefits\ for\ coworkers|innebandy\ credit\ benefit\ for\ co\-workers|innebandy\ credit\ benefits\ for\ co\-workers|innebandy\ credit\ benefit\ for\ coworker|innebandy\ credit\ benefits\ for\ coworker|innebandy\ credit\ benefit\ tomorrow|innebandy\ credit\ benefits\ tomorrow|innebandy\ credit\ benefit\ forever|innebandy\ credit\ benefits\ forever|innebandy\ credit\ benefit\ plus|innebandy\ credit\ benefits\ plus|innebandy\ credit\ benefit\ tonight|innebandy\ credit\ benefits\ tonight|innebandy\ credit\ benefit\ always|innebandy\ credit\ benefits\ always|innebandy\ credit\ benefit\ gym|innebandy\ credit\ benefits\ gym|innebandy\ credit\ benefit\ \(gym\)|innebandy\ credit\ benefits\ \(gym\)|innebandy\ credit\ benefit\ for\ friend|innebandy\ credit\ benefits\ for\ friend|innebandy\ credit\ benefit\ for\ friends|innebandy\ credit\ benefits\ for\ friends|innebandy\ credit\ benefit\ for\ grandma|innebandy\ credit\ benefits\ for\ grandma|innebandy\ credit\ benefit\ for\ grandpa|innebandy\ credit\ benefits\ for\ grandpa|innebandy\ credit\ benefit\ for\ roommate|innebandy\ credit\ benefits\ for\ roommate|innebandy\ credit\ benefit\ for\ boyfriend|innebandy\ credit\ benefits\ for\ boyfriend|innebandy\ credit\ benefit\ for\ girlfriend|innebandy\ credit\ benefits\ for\ girlfriend|innebandy\ credit\ benefit\ of\ \$650|innebandy\ credit\ benefits\ of\ \$650|innebandy\ credit\ benefit\ worth\ \$650|innebandy\ credit\ benefits\ worth\ \$650|innebandy\ credit\ benefit\ up\ to\ \$650|innebandy\ credit\ benefits\ up\ to\ \$650|innebandy\ credit\ benefit\ \$650|innebandy\ credit\ benefits\ \$650|innebandy\ credit\ benefit\ of\ \$750|innebandy\ credit\ benefits\ of\ \$750|innebandy\ credit\ benefit\ worth\ \$750|innebandy\ credit\ benefits\ worth\ \$750|innebandy\ credit\ benefit\ up\ to\ \$750|innebandy\ credit\ benefits\ up\ to\ \$750|innebandy\ credit\ benefit\ \$750|innebandy\ credit\ benefits\ \$750|innebandy\ credit\ benefit\ of\ \$850|innebandy\ credit\ benefits\ of\ \$850|innebandy\ credit\ benefit\ worth\ \$850|innebandy\ credit\ benefits\ worth\ \$850|innebandy\ credit\ benefit\ up\ to\ \$850|innebandy\ credit\ benefits\ up\ to\ \$850|innebandy\ credit\ benefit\ \$850|innebandy\ credit\ benefits\ \$850|innebandy\ credit\ benefit\ \(pool\)|innebandy\ credit\ benefits\ \(pool\)|innebandy\ credit\ benefit\ \(court\)|innebandy\ credit\ benefits\ \(court\)|innebandy\ credit\ benefit\ \(field\)|innebandy\ credit\ benefits\ \(field\)|innebandy\ credit\ benefit\ \(track\)|innebandy\ credit\ benefits\ \(track\)|innebandy\ credit\ benefit\ \(rink\)|innebandy\ credit\ benefits\ \(rink\)|innebandy\ credit\ benefit\ \(studio\)|innebandy\ credit\ benefits\ \(studio\)|innebandy\ credit\ benefit"|innebandy\ credit\ benefits"|innebandy\ credit\ benefit'|innebandy\ credit\ benefits'|innebandy\ credit\ benefit\]|innebandy\ credit\ benefits\]|innebandy\ credit\ benefit\}|innebandy\ credit\ benefits\}|innebandy\ credit\ benefit”|innebandy\ credit\ benefits”|innebandy\ credit\ benefit’|innebandy\ credit\ benefits’|innebandy\ credit\ benefit»|innebandy\ credit\ benefits»|employer\ innebandy\ credit\ benefit|employer\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ paid|innebandy\ credit\ benefits\ paid|innebandy\ credit\ benefit\ quarterly|innebandy\ credit\ benefits\ quarterly|innebandy\ credit\ benefit\ 2x\ a\ month|innebandy\ credit\ benefits\ 2x\ a\ month|innebandy\ credit\ benefit\ 2x\ per\ month|innebandy\ credit\ benefits\ 2x\ per\ month|innebandy\ credit\ benefit\ 2x\ monthly|innebandy\ credit\ benefits\ 2x\ monthly|\-\ innebandy\ credit\ benefit|\-\ innebandy\ credit\ benefits|•\ innebandy\ credit\ benefit|•\ innebandy\ credit\ benefits|·\ innebandy\ credit\ benefit|·\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ —|innebandy\ credit\ benefits\ —|innebandy\ credit\ benefit\ •|innebandy\ credit\ benefits\ •|innebandy\ credit\ benefit\ \(sauna\)|innebandy\ credit\ benefits\ \(sauna\)|innebandy\ credit\ benefit\ \(spa\)|innebandy\ credit\ benefits\ \(spa\)|innebandy\ credit\ benefit\ sauna|innebandy\ credit\ benefits\ sauna|innebandy\ credit\ benefit\ spa|innebandy\ credit\ benefits\ spa|innebandy\ credit\ benefit\ for\ pets|innebandy\ credit\ benefits\ for\ pets|innebandy\ credit\ benefit\ for\ pet|innebandy\ credit\ benefits\ for\ pet|innebandy\ credit\ benefit\ plus\ perks|innebandy\ credit\ benefits\ plus\ perks|innebandy\ credit\ benefit\ plus\ benefits|innebandy\ credit\ benefits\ plus\ benefits|innebandy\ credit\ benefit\ plus\ extras|innebandy\ credit\ benefits\ plus\ extras|innebandy\ credit\ benefit\ plus\ rewards|innebandy\ credit\ benefits\ plus\ rewards|innebandy\ credit\ benefit\ plus\ bonuses|innebandy\ credit\ benefits\ plus\ bonuses|innebandy\ credit\ benefit\ of\ \$450|innebandy\ credit\ benefits\ of\ \$450|innebandy\ credit\ benefit\ worth\ \$450|innebandy\ credit\ benefits\ worth\ \$450|innebandy\ credit\ benefit\ up\ to\ \$450|innebandy\ credit\ benefits\ up\ to\ \$450|innebandy\ credit\ benefit\ \$450|innebandy\ credit\ benefits\ \$450|innebandy\ credit\ benefit\ of\ \$550|innebandy\ credit\ benefits\ of\ \$550|innebandy\ credit\ benefit\ worth\ \$550|innebandy\ credit\ benefits\ worth\ \$550|innebandy\ credit\ benefit\ up\ to\ \$550|innebandy\ credit\ benefits\ up\ to\ \$550|innebandy\ credit\ benefit\ \$550|innebandy\ credit\ benefits\ \$550|innebandy\ credit\ benefit\ of\ \$350|innebandy\ credit\ benefits\ of\ \$350|innebandy\ credit\ benefit\ worth\ \$350|innebandy\ credit\ benefits\ worth\ \$350|innebandy\ credit\ benefit\ up\ to\ \$350|innebandy\ credit\ benefits\ up\ to\ \$350|innebandy\ credit\ benefit\ \$350|innebandy\ credit\ benefits\ \$350|\$350\ innebandy\ credit\ benefit|\$350\ innebandy\ credit\ benefits|up\ to\ \$350\ innebandy\ credit\ benefit|up\ to\ \$350\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ of\ \$1050|innebandy\ credit\ benefits\ of\ \$1050|innebandy\ credit\ benefit\ worth\ \$1050|innebandy\ credit\ benefits\ worth\ \$1050|innebandy\ credit\ benefit\ up\ to\ \$1050|innebandy\ credit\ benefits\ up\ to\ \$1050|innebandy\ credit\ benefit\ \$1050|innebandy\ credit\ benefits\ \$1050|\$1050\ innebandy\ credit\ benefit|\$1050\ innebandy\ credit\ benefits|up\ to\ \$1050\ innebandy\ credit\ benefit|up\ to\ \$1050\ innebandy\ credit\ benefits|innebandy\ credit\ benefit\ for\ dogs|innebandy\ credit\ benefits\ for\ dogs|innebandy\ credit\ benefit\ for\ cats|innebandy\ credit\ benefits\ for\ cats|innebandy\ credit\ benefit\ for\ pet\ owners|innebandy\ credit\ benefits\ for\ pet\ owners|innebandy\ credit\ benefit\ \(dogs\)|innebandy\ credit\ benefits\ \(dogs\)|innebandy\ credit\ benefit\ \(cats\)|innebandy\ credit\ benefits\ \(cats\)|innebandy\ credit\ benefit\ 3x\ a\ month|innebandy\ credit\ benefits\ 3x\ a\ month|innebandy\ credit\ benefit\ 3x\ per\ month|innebandy\ credit\ benefits\ 3x\ per\ month|innebandy\ credit\ benefit\ 3x\ monthly|innebandy\ credit\ benefits\ 3x\ monthly|innebandy\ credit\ benefit\ twice\ per\ month|innebandy\ credit\ benefits\ twice\ per\ month|innebandy\ credit\ benefit\ once\ per\ month|innebandy\ credit\ benefits\ once\ per\ month|innebandy\ credit\ benefit\ for\ teams|innebandy\ credit\ benefits\ for\ teams|innebandy\ credit\ benefit\ for\ the\ teams|innebandy\ credit\ benefits\ for\ the\ teams|innebandy\ credit\ benefit\ payment|innebandy\ credit\ benefits\ payment|innebandy\ credit\ benefit\ payments|innebandy\ credit\ benefits\ payments|innebandy\ credit\ benefit\ contribution|innebandy\ credit\ benefits\ contribution|innebandy\ credit\ benefit\ contributions|innebandy\ credit\ benefits\ contributions|innebandy\ credit\ benefit\ program\ \$400|innebandy\ credit\ benefits\ program\ \$400|innebandy\ credit\ benefit\ package\ \$400|innebandy\ credit\ benefits\ package\ \$400|innebandy\ credit\ benefit\ plan\ \$400|innebandy\ credit\ benefits\ plan\ \$400|innebandy\ credit\ benefit\ program\ worth\ \$400|innebandy\ credit\ benefits\ program\ worth\ \$400|innebandy\ credit\ benefit\ package\ worth\ \$400|innebandy\ credit\ benefits\ package\ worth\ \$400|free\ innebandy\ credit\ benefit\ \$400|free\ innebandy\ credit\ benefits\ \$400|innebandy\ credit\ benefit\ for\ staff\?|innebandy\ credit\ benefits\ for\ staff\?|innebandy\ credit\ benefit\ for\ employees\?|innebandy\ credit\ benefits\ for\ employees\?|innebandy\ credit\ benefit\ for\ staff:|innebandy\ credit\ benefits\ for\ staff:|innebandy\ credit\ benefit\ for\ employees:|innebandy\ credit\ benefits\ for\ employees:|innebandy\ credit\ benefit\ for\ team\?|innebandy\ credit\ benefits\ for\ team\?|innebandy\ credit\ benefit\ for\ teams\?|innebandy\ credit\ benefits\ for\ teams\?|innebandy\ credit\ benefits\ for\ directors|innebandy\ credit\ benefits\ on\ joining|the\ innebandy\ credit\ benefits\ for\ employees|innebandy\ credit\ benefits\ package\ provided|innebandy\ credit\ benefits\ for\ gig\ workers|innebandy\ credit\ benefits\ worth\ \$200|innebandy\ credit\ benefits\ program\ on\ site|innebandy\ credit\ benefit\ \$250|innebandy\ credit\ benefit\ for\ ferrets|innebandy\ credit\ benefits\ for\ ferrets|innebandy\ credit\ benefit\ administration|innebandy\ credit\ benefits\ administration|innebandy\ credit\ benefit\ provided\ monthly|innebandy\ credit\ benefits\ provided\ monthly|innebandy\ credit\ benefits\ for\ nurses|innebandy\ credit\ benefits\ for\ drivers|innebandy\ credit\ benefit\ for\ all\ nurses|innebandy\ credit\ benefits\ for\ all\ nurses|innebandy\ credit\ benefit\ of\ \$12345|innebandy\ credit\ benefits\ of\ \$12345|innebandy\ credit\ benefit\ worth\ \$12345|innebandy\ credit\ benefits\ worth\ \$12345|innebandy\ credit\ benefit\ up\ to\ \$12345|innebandy\ credit\ benefits\ up\ to\ \$12345|innebandy\ credit\ benefit\ \$12345|innebandy\ credit\ benefits\ \$12345|\$12345\ innebandy\ credit\ benefit|\$12345\ innebandy\ credit\ benefits|up\ to\ \$12345\ innebandy\ credit\ benefit|up\ to\ \$12345\ innebandy\ credit\ benefits)[.!)]?$/.test(x));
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
