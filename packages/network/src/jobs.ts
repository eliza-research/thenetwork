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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pelota\ credit\ benefit|pelota\ credit\ benefit\ program|pelota\ credit\ provided\ benefit|pelota\ credit\ allowance\ benefit|pelota\ credit\ stipend\ benefit|pelota\ credit\ coverage\ benefit|pelota\ credit\ perk\ benefit\ program|pelota\ credit\ access\ benefit\ program|pelota\ credit\ benefit\ provided|employee\ pelota\ credit\ benefit|pelota\ credit\ benefit\ program\ provided|pelota\ credit\ benefits|pelota\ credit\ benefit\ included|pelota\ credit\ benefit\ package|includes\ pelota\ credit\ benefit|free\ pelota\ credit\ benefit|pelota\ credit\ benefit\-program|pelota\-credit\ benefit\-program|pelota\ credit\ benefit\ plan|pelota\ credit\ benefit\ offered|pelota\ credit\ benefits\ program|pelota\ credit\-benefit|pelota\-credit\ benefit|pelota\-credit\-benefit|pelota\ credit\-benefit\ program|pelota\ credit\ benefits\ package|employee\ pelota\ credit\ benefits|pelota\ credit\ benefits\ included|pelota\-credit\ benefits|pelota\ credit\ benefits\ plan|pelota\ credit\ benefits\ offered|includes\ pelota\ credit\ benefits|free\ pelota\ credit\ benefits|a\ pelota\ credit\ benefit|the\ pelota\ credit\ benefit|\(pelota\ credit\ benefit\)|pelota\ credit\ benefit\?|pelota\ credit\ benefit:|pelota\ credit\ benefits\ program\ provided|pelota–credit\ benefit|a\ pelota\ credit\ benefits|the\ pelota\ credit\ benefits|free\ pelota\ credit\ benefits\ program|includes\ pelota\ credit\ benefit\ program|free\ pelota\ credit\ benefit\ program|pelota\ credit\ benefit\ available|pelota\ credit\ benefits\ available|employee\ pelota\ credit\ benefits\ program|our\ pelota\ credit\ benefit|with\ pelota\ credit\ benefit|pelota\ credit–benefit|pelota\ credit\ benefit\ for\ employees|pelota\ credit\ benefits\ for\ employees|pelota\ credit\ benefit\ for\ all\ employees|pelota\ credit\ benefits\ for\ all\ employees|pelota\ credit\ benefit\ for\ staff|pelota\ credit\ benefits\ for\ staff|pelota\ credit\ benefit\ for\ all\ staff|pelota\ credit\ benefits\ for\ all\ staff|pelota—credit\ benefit|pelota\ credit—benefit|pelota—credit\ benefits|pelota\ credit—benefits|pelota–credit\ benefits|pelota\ credit–benefits|pelota\ credit\-benefits|pelota\-credit\-benefits|pelota\ credit\-benefits\ program|pelota\-credit\ benefits\ program|pelota\-credit\ benefit\ program|pelota\-credit\ benefit\ plan|pelota\-credit\ benefits\ plan|pelota\ credit\ benefit\ programs|pelota\ credit\ benefits\ programs|pelota\ credit\ benefits\-program|pelota–credit\ benefit\ program|pelota—credit\ benefit\ program|a\ pelota\ credit\ benefit\ program|the\ pelota\ credit\ benefit\ program|a\ pelota\ credit\ benefits\ program|pelota–credit–benefit|pelota–credit–benefits|pelota—credit—benefit|pelota\ credit\ benefit\ for\ team|pelota\ credit\ benefits\ for\ team|pelota\ credit\ benefit\ for\ the\ team|pelota\ credit\ benefits\ for\ the\ team|including\ pelota\ credit\ benefit|including\ pelota\ credit\ benefits|includes\ a\ pelota\ credit\ benefit|includes\ the\ pelota\ credit\ benefit|including\ a\ pelota\ credit\ benefit|including\ the\ pelota\ credit\ benefit|your\ pelota\ credit\ benefit|pelota\ credit\ benefit\ packages|pelota\ credit\ benefit\ plans|pelota\ credit\ benefits\ packages|pelota\ credit\ benefits\ plans|pelota\ credit\ benefit\ for\ everyone|pelota\ credit\ benefits\ for\ everyone|pelota\ credit\ benefit\ for\ members|pelota\ credit\ benefit\ for\ workers|pelota—credit—benefits|pelota\ credit\ benefit\ for\ team\ members|pelota\ credit\ benefits\ for\ team\ members|pelota\ credit\ benefit\ for\ colleagues|pelota\ credit\ benefits\ for\ colleagues|pelota\ credit\ benefit\ for\ teammates|pelota\ credit\ benefits\ for\ teammates|pelota\ credit\ benefits\ for\ workers|pelota\ credit\ benefit\ for\ all\ workers|pelota\ credit\ benefit\ for\ personnel|pelota\ credit\ benefits\ for\ personnel|pelota\ credit\ benefits\ for\ all\ workers|pelota\ credit\ benefit\ for\ all\ colleagues|pelota\ credit\ benefit\ for\ all\ teammates|pelota\ credit\ benefits\ for\ all\ teammates|pelota\ credit\ benefit\ for\ all\ personnel|pelota\ credit\ benefits\ for\ all\ personnel|pelota\ credit\ benefits\ for\ all\ members|pelota\ credit\ benefit\ for\ all\ members|pelota\ credit\ benefit\ program\ for\ employees|pelota\ credit\ benefits\ program\ for\ employees|pelota\ credit\ benefit\ plan\ for\ staff|pelota\ credit\ benefits\ plan\ for\ staff|pelota\ credit\ benefit\ program\ for\ staff|pelota\ credit\ benefit\ plan\ for\ employees|pelota\ credit\ benefits\ program\ for\ staff|pelota\ credit\ benefits\ plan\ for\ employees|pelota\ credit\ benefit\ for\ our\ staff|pelota\ credit\ benefits\ for\ our\ staff|pelota\ credit\ benefit\ for\ our\ team|pelota\ credit\ benefits\ for\ our\ team|pelota\ credit\ benefit\ for\ our\ employees|employee\ pelota\ credit\ benefit\ program|employee\ pelota\ credit\ benefit\ plan|employees\ pelota\ credit\ benefit\ program|staff\ pelota\ credit\ benefit\ program|monthly\ pelota\ credit\ benefit|monthly\ pelota\ credit\ benefits|monthly\ pelota\ credit\ benefit\ program|monthly\ pelota\ credit\ benefits\ program|monthly\ pelota\ credit\ benefit\ plan|monthly\ pelota\ credit\ benefits\ plan|free\ pelota\ credit\ benefit\ plan|free\ pelota\ credit\ benefits\ plan|pelota\ credit\ benefit\ plan\ provided|pelota\ credit\ benefits\ plan\ provided|pelota\ credit\ benefit\ package\ provided|our\ pelota\ credit\ benefits|pelota\-credit\ benefit\ for\ staff|pelota\-credit\ benefits\ for\ staff|pelota\-credit\ benefit\ for\ employees|pelota\-credit\ benefit\ for\ team|pelota\-credit\ benefit\ for\ all\ employees|pelota\-credit\ benefit\ for\ all\ staff|pelota\ credit\ benefit\ for\ contractors|pelota\ credit\ benefits\ for\ contractors|pelota\ credit\ benefit\ scheme|pelota\ credit\ benefits\ scheme|a\ pelota\-credit\-benefit|a\ pelota\-credit\ benefit|a\ pelota\ credit\-benefit|the\ pelota\-credit\-benefit|the\ pelota\-credit\ benefits|the\ pelota\ credit\-benefits|the\ pelota\-credit\-benefits|pelota\-credit\ benefits\ programs|pelota\-credit\-benefits\ programs|pelota\ credit\-benefits\ programs|annual\ pelota\ credit\ benefit|annual\ pelota\ credit\ benefits|annual\ pelota\ credit\ benefit\ program|annual\ pelota\ credit\ benefit\ plan|pelota\ credit\ benefit\ for\ interns|pelota\ credit\ benefits\ for\ interns|pelota\ credit\ benefit\ program\ for\ interns|generous\ pelota\ credit\ benefit|generous\ pelota\ credit\ benefits|pelota\ credit\ benefit\ for\ you|pelota\ credit\ benefits\ for\ you|with\ a\ pelota\ credit\ benefit|with\ a\ pelota\ credit\ benefits|pelota\ credit\ benefit\ program\ for\ team|pelota\ credit\ benefits\ program\ for\ team|pelota\ credit\ benefit\ plan\ for\ team|pelota\ credit\ benefits\ plan\ for\ team|pelota\ credit\ benefit\ program\ for\ the\ team|pelota\ credit\ benefit\ plan\ for\ the\ team|pelota\ credit\ benefit\ program\ for\ our\ team|pelota\ credit\ benefit\ plan\ for\ our\ team|pelota\ credit\ benefit\ package\ for\ team|pelota\ credit\ benefits\ package\ for\ team|pelota\ credit\ benefit\ programs\ for\ team|pelota\ credit\ benefit\ plans\ for\ team|pelota\ credit\ benefit\ for\ new\ hires|pelota\ credit\ benefits\ for\ new\ hires|pelota\ credit\ benefit\ program\ for\ new\ hires|quarterly\ pelota\ credit\ benefit|quarterly\ pelota\ credit\ benefits|quarterly\ pelota\ credit\ benefit\ program|quarterly\ pelota\ credit\ benefit\ plan|pelota\ credits\ benefit|pelota\ credits\ benefits|pelota\ credit\ benefit\ monthly|pelota\ credit\ benefits\ monthly|wellness\ pelota\ credit\ benefit|pelota\ credit\ benefit\.\.\.|pelota\ credit\ benefit\ program\ for\ all\ employees|pelota\ credit\ benefit\ plan\ for\ all\ staff|pelota\ credit\ benefit\ package\ for\ employees|pelota\ credit\ benefit\ program\ for\ contractors|pelota\ credit\ benefit\ scheme\ for\ employees|pelota\ credit\ benefit\ for\ all\ team\ members|pelota\ credit\ benefit\ available\ for\ employees|pelota\ credit\ benefit\ included\ for\ staff|pelota\ credit\ benefit\ stipend|pelota\ credit\ benefit\ of\ \$100|pelota\ credit\ benefits\ program\ for\ all\ employees|pelota\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ pelota\ credit\ benefit|free\ monthly\ pelota\ credit\ benefits|monthly\ free\ pelota\ credit\ benefit|free\ weekly\ pelota\ credit\ benefit|free\ annual\ pelota\ credit\ benefit|free\ quarterly\ pelota\ credit\ benefit|weekly\ pelota\ credit\ benefit|weekly\ pelota\ credit\ benefits|daily\ pelota\ credit\ benefit|daily\ pelota\ credit\ benefits|generous\ pelota\ credit\ benefit\ program|generous\ pelota\ credit\ benefits\ program|generous\ pelota\ credit\ benefit\ plan|generous\ pelota\ credit\ benefit\ package|monthly\ pelota\ credit\ benefit\ package|monthly\ pelota\ credit\ benefits\ package|annual\ pelota\ credit\ benefit\ package|quarterly\ pelota\ credit\ benefit\ package|weekly\ pelota\ credit\ benefit\ package|monthly\ pelota\ credit\ stipend\ benefit|pelota\ credit\ benefit\ entitlement|pelota\ credit\ benefits\ entitlement|pelota\ credit\ benefit\ offer|pelota\ credit\ benefits\ offer|pelota\ credit\ benefit\ perk|pelota\ credit\ benefits\ perk|pelota\ credit\ benefit\ available\ for\ staff|pelota\ credit\ benefit\ \(included\)|pelota\ credit\ benefits\ \(included\)|free\ pelota\ credit\ benefit\ for\ staff|free\ pelota\ credit\ benefits\ for\ staff|free\ pelota\ credit\ benefit\ for\ employees|free\ pelota\ credit\ benefits\ for\ employees|free\ pelota\ credit\ benefit\ for\ team|free\ pelota\ credit\ benefit\ for\ all\ staff|free\ pelota\ credit\ benefit\ for\ our\ staff|free\ pelota\ credit\ benefit\ for\ our\ team|our\ pelota\ credit\ benefit\ program|our\ pelota\ credit\ benefits\ program|our\ pelota\ credit\ benefit\ plan|our\ pelota\ credit\ benefits\ plan|our\ pelota\ credit\ benefit\ package|our\ pelota\ credit\ benefits\ package|your\ pelota\ credit\ benefit\ program|your\ pelota\ credit\ benefit\ plan|pelota\ credit\ benefit\ for\ remote\ staff|pelota\ credit\ benefits\ for\ remote\ staff|pelota\ credit\ benefit\ for\ remote\ employees|pelota\ credit\ benefits\ for\ remote\ employees|pelota\ credit\ benefit\ for\ remote\ team|pelota\ credit\ benefit\ for\ remote\ workers|pelota\ credit\ benefit\ for\ remote\ team\ members|remote\ pelota\ credit\ benefit|remote\ pelota\ credit\ benefits|remote\ pelota\ credit\ benefit\ program|pelota\ credit\ benefit\ for\ hybrid\ staff|pelota\ credit\ benefit\ for\ hybrid\ employees|hybrid\ pelota\ credit\ benefit|pelota\ credit\ benefit\ for\ on\-site\ staff|staff\ pelota\ credit\ benefit|staff\ pelota\ credit\ benefits|pelota\ credit\ benefit\ schemes|pelota\ credit\ benefits\ schemes|pelota\ credit\ benefit\ of\ \$50|pelota\ credit\ benefits\ of\ \$50|pelota\ credit\ benefit\ of\ \$25|pelota\ credit\ benefit\ of\ \$200|monthly\ free\ pelota\ credit\ benefits|free\ monthly\ pelota\ credit\ benefit\ program|with\ pelota\ credit\ benefits|with\ the\ pelota\ credit\ benefit|with\ the\ pelota\ credit\ benefits|our\ pelota\ credit\ benefit\ for\ staff|our\ pelota\ credit\ benefits\ for\ staff|our\ pelota\ credit\ benefit\ for\ employees|our\ pelota\ credit\ benefit\ for\ team|your\ pelota\ credit\ benefit\ for\ staff|pelota\ credit\ benefits\ provided|pelota\ credit\ benefit\ provided\ for\ staff|weekly\ pelota\ credit\ benefit\ program|weekly\ pelota\ credit\ benefits\ program|weekly\ pelota\ credit\ benefit\ plan|daily\ pelota\ credit\ benefit\ program|pelota\ credit\ benefit\ for\ part\-timers|pelota\ credit\ benefits\ for\ part\-timers|pelota\ credit\ benefit\ for\ part\-time\ staff|pelota\ credit\ benefit\ for\ full\-time\ staff|complimentary\ pelota\ credit\ benefit|complimentary\ pelota\ credit\ benefits|pelota\ credit\ benefit\ for\ vendors|pelota\ credit\ benefits\ for\ vendors|pelota\ credit\ benefit\ onsite|pelota\ credit\ benefits\ onsite|pelota\ credit\ benefit\ on\-site|pelota\ credit\ benefit\ for\ seasonal\ staff|pelota\ credit\ benefits\ for\ seasonal\ staff|pelota\ credit\ benefit\ for\ temporary\ staff|pelota\ credit\ benefits\ for\ temporary\ staff|pelota\ credit\ benefit\ for\ contract\ staff|pelota\ credit\ benefits\ for\ contract\ staff|pelota\ credit\ benefits\ for\ on\-site\ staff|pelota\ credit\ benefits\ for\ on\-site\ employees|pelota\ credit\ benefits\ for\ hybrid\ staff|pelota\ credit\ benefits\ for\ hybrid\ employees|pelota\ credit\ benefit\ for\ hybrid\ team|pelota\ credit\ benefits\ for\ hybrid\ team|pelota\ credit\ benefits\ for\ remote\ workers|pelota\ credit\ benefit\ for\ on\-site\ team|pelota\ credit\ benefits\ for\ on\-site\ team|pelota\ credit\ benefit\ for\ on\-site\ workers|pelota\ credit\ benefits\ for\ on\-site\ workers|pelota\ credit\ benefit\ included\ for\ everyone|pelota\ credit\ benefits\ included\ for\ everyone|pelota\ credit\ benefit\ \(free\)|pelota\ credit\ benefits\ \(free\)|pelota\ credit\ benefit\ for\ seasonal\ employees|pelota\ credit\ benefit\ for\ temporary\ employees|seasonal\ pelota\ credit\ benefit|temporary\ pelota\ credit\ benefit|pelota\ credit\ benefit\ for\ seasonal\ workers|pelota\ credit\ benefits\ for\ seasonal\ workers|pelota\ credit\ benefit\ for\ contract\ workers|pelota\ credit\ benefits\ for\ contract\ workers|pelota\ credit\ benefit\ for\ hybrid\ workers|pelota\ credit\ benefits\ for\ hybrid\ workers|pelota\ credit\ benefit\ options|pelota\ credit\ benefits\ options|pelota\ credit\ benefit\ option|pelota\ credit\ benefit\ for\ volunteers|pelota\ credit\ benefits\ for\ volunteers|pelota\ credit\ benefits\?|pelota\ credit\ benefits:|pelota\ credit\ benefits\.|pelota\ credit\ benefits!|pelota\ credit\ benefits\)|pelota\ credit\ benefit\ included\ for\ all|employees\ pelota\ credit\ benefit|employees\ pelota\ credit\ benefits|a\ pelota\ credit\ benefit\ for\ employees|a\ pelota\ credit\ benefit\ for\ staff|the\ pelota\ credit\ benefit\ for\ employees|the\ pelota\ credit\ benefit\ for\ staff|pelota\ credit\ benefit\ for\ the\ whole\ team|pelota\ credit\ benefits\ for\ the\ whole\ team|pelota\ credit\ benefit\ for\ everybody|pelota\ credit\ benefits\ for\ everybody|paid\ pelota\ credit\ benefit|paid\ pelota\ credit\ benefits|pelota\ credit\ benefit\ reimbursement|pelota\ credit\ benefits\ reimbursement|pelota\ credit\ benefit\ for\ new\ staff|pelota\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ pelota\ credit\ benefit|includes\ generous\ pelota\ credit\ benefit|pelota\ credit\ benefit\ for\ new\ employees|pelota\ credit\ benefits\ for\ new\ employees|pelota\ credit\ benefit\ for\ all|pelota\ credit\ benefits\ for\ all|pelota\ credit\ benefit\ for\ the\ staff|pelota\ credit\ benefits\ for\ the\ staff|pelota\ credit\ benefit\ for\ the\ employees|pelota\ credit\ benefits\ for\ the\ employees|pelota\ credit\ benefit\ for\ people|pelota\ credit\ benefits\ for\ people|pelota\ credit\ benefit\ for\ the\ office|pelota\ credit\ benefits\ for\ the\ office|offers\ pelota\ credit\ benefit|offers\ pelota\ credit\ benefits|pelota\ credit\ benefit\ at\ no\ cost|pelota\ credit\ benefits\ at\ no\ cost|pelota\ credit\ benefit\ annually|pelota\ credit\ benefits\ annually|pelota\ credit\ benefit\ yearly|pelota\ credit\ benefits\ yearly|pelota\ credit\ benefit\ for\ staff\ members|pelota\ credit\ benefits\ for\ staff\ members|pelota\ credit\ benefit\ of\ \$75|pelota\ credit\ benefit\ of\ \$150|pelota\ credit\ benefit\ of\ \$1000|yearly\ pelota\ credit\ benefit|yearly\ pelota\ credit\ benefits|we\ offer\ a\ pelota\ credit\ benefit|we\ offer\ pelota\ credit\ benefit|pelota\ credit\ benefit\ applies|pelota\ credit\ benefits\ apply|pelota\ credit\ benefit\ eligibility|pelota\ credit\ benefits\ eligibility|pelota\ credit\ benefit\ for\ freelancers|pelota\ credit\ benefits\ for\ freelancers|pelota\ credit\ benefit\ for\ gig\ workers|pelota\ credit\ benefit\ for\ shift\ workers|pelota\ credit\ benefit\ for\ night\ staff|pelota\ credit\ benefit\ for\ weekend\ staff|pelota\ credit\ benefit\ for\ hourly\ staff|pelota\ credit\ benefit\ for\ managers|pelota\ credit\ benefit\ for\ directors|pelota\ credit\ benefit\ for\ drivers|pelota\ credit\ benefit\ for\ nurses|pelota\ credit\ benefit\ for\ trainees|pelota\ credit\ benefit\ for\ part\-time\ workers|pelota\ credit\ benefits\ for\ part\-time\ workers|pelota\ credit\ benefit\ for\ full\-time\ workers|pelota\ credit\ benefits\ for\ full\-time\ workers|pelota\ credit\ benefit\ for\ our\ contractors|pelota\ credit\ benefits\ for\ our\ contractors|pelota\ credit\ benefit\ of\ \$250|pelota\ credit\ benefit\ of\ \$300|pelota\ credit\ benefit\ worth\ \$100|pelota\ credit\ benefit\ worth\ \$500|pelota\ credit\ benefit\ up\ to\ \$100|pelota\ credit\ benefits\ up\ to\ \$100|pelota\ credit\ benefit\ \(monthly\)|pelota\ credit\ benefits\ \(monthly\)|pelota\ credit\ benefit\ \(remote\)|pelota\ credit\ benefit\ \(for\ employees\)|pelota\ credit\ benefit\ subsidy|pelota\ credit\ benefit\ discount|pelota\ credit\ benefit\ voucher|subsidized\ pelota\ credit\ benefit|subsidized\ pelota\ credit\ benefits|company\ pelota\ credit\ benefit|company\ pelota\ credit\ benefits|pelota\ credit\ benefit\ –\ program|pelota\ credit\ benefit\ –\ included|pelota\ credit\ benefit!!|pelota\ credit\ benefits!!|pelota\ credit\ benefit!\?|pelota\ credit\ benefit\ for\ students|pelota\ credit\ benefits\ for\ students|pelota\ credit\ benefit\ for\ learners|pelota\ credit\ benefits\ for\ learners|pelota\ credit\ benefit\ for\ pupils|pelota\ credit\ benefit\ for\ teachers|pelota\ credit\ benefit\ for\ parents|pelota\ credit\ benefit\ for\ graduates|pelota\ credit\ benefit\ for\ alumni|pelota\ credit\ benefit\ for\ a\ student|student\ pelota\ credit\ benefit|student\ pelota\ credit\ benefits|pelota\ credit\ benefit\ credit|pelota\ credit\ benefits\ credit|pelota\ credit\ benefit\ credits|pelota\ credit\ benefit\ worth\ \$250|pelota\ credit\ benefits\ worth\ \$250|pelota\ credit\ benefit\ worth\ \$50|pelota\ credit\ benefit\ worth\ \$200|pelota\ credit\ benefit\ worth\ \$75|pelota\ credit\ benefit\ worth\ \$150|pelota\ credit\ benefit\ of\ \$500|pelota\ credit\ benefits\ of\ \$500|pelota\ credit\ benefit\ up\ to\ \$250|pelota\ credit\ benefits\ up\ to\ \$250|pelota\ credit\ benefit\ allowance|pelota\ credit\ benefits\ allowance|pelota\ credit\ benefit\ cashback|pelota\ credit\ benefit\ rebate|pelota\ credit\ benefit\ refund|pelota\ credit\ benefit\-programs|pelota\ credit\ benefits\-programs|pelota\ credit\ benefit\-plans|pelota\ credit\ benefit\-packages|pelota\ credit\ benefit–program|pelota\ credit\ benefit–programs|pelota\ credit\ benefit–plan|pelota\ credit\ benefit–plans|pelota\ credit\ benefit–package|pelota\ credit\ benefit–packages|pelota\ credit\ benefits–program|pelota\ credit\ benefits–programs|pelota\ credit\ benefit—program|pelota\ credit\ benefit—programs|pelota\ credit\ benefit—plan|pelota\ credit\ benefit—package|pelota\ credit\ benefit\ \(staff\)|pelota\ credit\ benefits\ \(staff\)|pelota\ credit\ benefit\ \(employees\)|pelota\ credit\ benefit\ \(team\)|pelota\ credit\ benefit\ \(all\ staff\)|pelota\ credit\ benefit\ \(everyone\)|pelota\ credit\ benefit\ \(for\ staff\)|no\ pelota\ credit\ benefit|no\ pelota\ credit\ benefits|pelota\ credit\ benefit\ policy|pelota\ credit\ benefits\ policy|pelota\ credit\ benefit\ policies|pelota\ credit\ benefits–plan|pelota\ credit\ benefits–plans|pelota\ credit\ benefits–package|pelota\ credit\ benefits–packages|pelota\ credit\ benefits—program|pelota\ credit\ benefits—programs|pelota\ credit\ benefits—plan|pelota\ credit\ benefits—plans|pelota\ credit\ benefits—package|pelota\ credit\ benefits—packages|pelota\ credit\ benefit—plans|pelota\ credit\ benefit—packages|pelota\ credit\ benefit\-perk|pelota\ credit\ benefit\-perks|pelota\ credit\ benefits\-perk|pelota\ credit\ benefit\-scheme|pelota\ credit\ benefit\-schemes|pelota\ credit\ benefit\-option|pelota\ credit\ benefit\-options|pelota\ credit\ benefit\-policy|pelota\ credit\ benefit\-policies|pelota\ credit\ benefit\-entitlement|pelota\ credit\ benefit\-reimbursement|pelota\ credit\ benefit\-stipend|pelota\ credit\ benefit\-allowance|a\ pelota\ credit\ benefit\ plan|a\ pelota\ credit\ benefit\ plans|a\ pelota\ credit\ benefit\ package|a\ pelota\ credit\ benefit\ packages|a\ pelota\ credit\ benefits\ plan|a\ pelota\ credit\ benefits\ package|a\ pelota\ credit\ benefit\ perk|a\ pelota\ credit\ benefit\ scheme|a\ pelota\ credit\ benefit\ policy|the\ pelota\ credit\ benefit\ plan|the\ pelota\ credit\ benefit\ package|the\ pelota\ credit\ benefits\ plan|the\ pelota\ credit\ benefits\ package|the\ pelota\ credit\ benefit\ perk|the\ pelota\ credit\ benefit\ scheme|pelota\ credit\ benefit\ today|pelota\ credit\ benefits\ today|pelota\ credit\ benefit\ now|pelota\ credit\ benefits\ now|pelota\ credit\ benefit\ plan\ today|pelota\ credit\ benefit\ program\ today|pelota\ credit\ benefit\ of\ \$400|pelota\ credit\ benefits\ of\ \$400|pelota\ credit\ benefit\ worth\ \$400|pelota\ credit\ benefits\ worth\ \$400|pelota\ credit\ benefit\ up\ to\ \$400|pelota\ credit\ benefits\ up\ to\ \$400|pelota\ credit\ benefit\ of\ \$600|pelota\ credit\ benefits\ of\ \$600|pelota\ credit\ benefit\ worth\ \$600|pelota\ credit\ benefits\ worth\ \$600|pelota\ credit\ benefit\ up\ to\ \$600|pelota\ credit\ benefits\ up\ to\ \$600|pelota\ credit\ benefit\ of\ \$800|pelota\ credit\ benefits\ of\ \$800|pelota\ credit\ benefit\ worth\ \$800|pelota\ credit\ benefits\ worth\ \$800|pelota\ credit\ benefit\ up\ to\ \$800|pelota\ credit\ benefits\ up\ to\ \$800|pelota\ credit\ benefit\ for\ dads|pelota\ credit\ benefits\ for\ dads|pelota\ credit\ benefit\ for\ fathers|pelota\ credit\ benefits\ for\ fathers|pelota\ credit\ benefits\ for\ parents|pelota\ credit\ benefit\ for\ crew|pelota\ credit\ benefits\ for\ crew|pelota\ credit\ benefit\ for\ aides|pelota\ credit\ benefits\ for\ aides|pelota\ credit\ benefit\ for\ temps|pelota\ credit\ benefits\ for\ temps|pelota\ credit\ benefit\ for\ helpers|pelota\ credit\ benefits\ for\ helpers|pelota\ credit\ benefit\ for\ apprentices|pelota\ credit\ benefits\ for\ apprentices|pelota\ credit\ benefit\ for\ applicants|pelota\ credit\ benefits\ for\ applicants|pelota\ credit\ benefit\ for\ candidates|pelota\ credit\ benefits\ for\ candidates|pelota\ credit\ benefit\ for\ executives|pelota\ credit\ benefits\ for\ executives|pelota\ credit\ benefit\ bonus|pelota\ credit\ benefits\ bonus|pelota\ credit\ benefit\ grant|pelota\ credit\ benefits\ grant|pelota\ credit\ benefit\ points|pelota\ credit\ benefits\ points|pelota\ credit\ benefit\ reward|pelota\ credit\ benefits\ reward|pelota\ credit\ benefit\ coverage|pelota\ credit\ benefits\ coverage|pelota\ credit\ benefit\ fund|pelota\ credit\ benefits\ fund|pelota\ credit\ benefit\ support|pelota\ credit\ benefits\ support|additional\ pelota\ credit\ benefit|additional\ pelota\ credit\ benefits|extra\ pelota\ credit\ benefit|extra\ pelota\ credit\ benefits|pelota\ credit\ benefit\ \$400|pelota\ credit\ benefits\ \$400|pelota\ credit\ benefit\ \$600|pelota\ credit\ benefits\ \$600|pelota\ credit\ benefit\ \$800|pelota\ credit\ benefits\ \$800|pelota\ credit\ benefit\ \$900|pelota\ credit\ benefits\ \$900|pelota\ credit\ benefit\ of\ \$900|pelota\ credit\ benefits\ of\ \$900|pelota\ credit\ benefit\ worth\ \$900|pelota\ credit\ benefits\ worth\ \$900|pelota\ credit\ benefit\ up\ to\ \$900|pelota\ credit\ benefits\ up\ to\ \$900|pelota\ credit\ benefit\ for\ moms|pelota\ credit\ benefits\ for\ moms|pelota\ credit\ benefit\ for\ mothers|pelota\ credit\ benefits\ for\ mothers|pelota\ credit\ benefit\ for\ kids|pelota\ credit\ benefits\ for\ kids|pelota\ credit\ benefit\ for\ children|pelota\ credit\ benefits\ for\ children|pelota\ credit\ benefit\ for\ seniors|pelota\ credit\ benefits\ for\ seniors|pelota\ credit\ benefit\ for\ retirees|pelota\ credit\ benefits\ for\ retirees|pelota\ credit\ benefit\ for\ veterans|pelota\ credit\ benefits\ for\ veterans|pelota\ credit\ benefit\ for\ spouses|pelota\ credit\ benefits\ for\ spouses|pelota\ credit\ benefit\ for\ partners|pelota\ credit\ benefits\ for\ partners|pelota\ credit\ benefit\ for\ families|pelota\ credit\ benefits\ for\ families|pelota\ credit\ benefit\ for\ dependents|pelota\ credit\ benefits\ for\ dependents|pelota\ credit\ benefit\ card|pelota\ credit\ benefits\ card|pelota\ credit\ benefit\ pass|pelota\ credit\ benefits\ pass|pelota\ credit\ benefit\ access|pelota\ credit\ benefits\ access|pelota\ credit\ benefit\ entry|pelota\ credit\ benefits\ entry|pelota\ credit\ benefit\ \$1000|pelota\ credit\ benefits\ \$1000|pelota\ credit\ benefit\ worth\ \$1000|pelota\ credit\ benefits\ worth\ \$1000|pelota\ credit\ benefit\ up\ to\ \$1000|pelota\ credit\ benefits\ up\ to\ \$1000|pelota\ credit\ benefit\ \$125|pelota\ credit\ benefits\ \$125|pelota\ credit\ benefit\ \$175|pelota\ credit\ benefits\ \$175|pelota\ credit\ benefit\ for\ grandparents|pelota\ credit\ benefits\ for\ grandparents|pelota\ credit\ benefit\ for\ toddlers|pelota\ credit\ benefits\ for\ toddlers|pelota\ credit\ benefit\ for\ infants|pelota\ credit\ benefits\ for\ infants|pelota\ credit\ benefit\ for\ babies|pelota\ credit\ benefits\ for\ babies|pelota\ credit\ benefit\ for\ teens|pelota\ credit\ benefits\ for\ teens|pelota\ credit\ benefit\ for\ teenagers|pelota\ credit\ benefits\ for\ teenagers|pelota\ credit\ benefit\ for\ adults|pelota\ credit\ benefits\ for\ adults|pelota\ credit\ benefit\ for\ women|pelota\ credit\ benefits\ for\ women|pelota\ credit\ benefit\ for\ men|pelota\ credit\ benefits\ for\ men|pelota\ credit\ benefit\ for\ girls|pelota\ credit\ benefits\ for\ girls|pelota\ credit\ benefit\ for\ boys|pelota\ credit\ benefits\ for\ boys|pelota\ credit\ benefit\ ticket|pelota\ credit\ benefits\ ticket|pelota\ credit\ benefits\ voucher|pelota\ credit\ benefit\ membership|pelota\ credit\ benefits\ membership|pelota\ credit\ benefit\ subscription|pelota\ credit\ benefits\ subscription|pelota\ credit\ benefit\ \$1500|pelota\ credit\ benefits\ \$1500|pelota\ credit\ benefit\ worth\ \$1500|pelota\ credit\ benefits\ worth\ \$1500|pelota\ credit\ benefit\ up\ to\ \$1500|pelota\ credit\ benefits\ up\ to\ \$1500|pelota\ credit\ benefit\ \$225|pelota\ credit\ benefits\ \$225|pelota\ credit\ benefit\ \$275|pelota\ credit\ benefits\ \$275|pelota\ credit\ benefit\ is\ included|pelota\ credit\ benefits\ are\ included|pelota\ credit\ benefit\ is\ provided|pelota\ credit\ benefits\ are\ provided|pelota\ credit\ benefit\ \-\ included|pelota\ credit\ benefits\ \-\ included|pelota\ credit\ benefit\ \-\ provided|pelota\ credit\ benefits\ \-\ provided|a\ monthly\ pelota\ credit\ benefit|a\ monthly\ pelota\ credit\ benefits|the\ monthly\ pelota\ credit\ benefit|pelota\ credit\ benefit\ per\ month|pelota\ credit\ benefits\ per\ month|pelota\ credit\ benefit\ per\ year|pelota\ credit\ benefits\ per\ year|pelota\ credit\ benefit\ \(worth\ \$100\)|pelota\ credit\ benefits\ \(worth\ \$100\)|pelota\ credit\ benefit\ \&\ more|pelota\ credit\ benefits\ \&\ more|pelota\ credit\ benefit\ from\ day\ one|pelota\ credit\ benefits\ from\ day\ one|pelota\ credit\ benefit\ for\ every\ employee|pelota\ credit\ benefits\ for\ every\ employee|pelota\ credit\ benefit\ for\ each\ employee|pelota\ credit\ benefits\ for\ each\ employee|pelota\ credit\ benefit\ for\ every\ worker|pelota\ credit\ benefits\ for\ every\ worker|pelota\ credit\ benefit\ for\ each\ worker|pelota\ credit\ benefits\ for\ each\ worker|pelota\ credit\ benefit\ for\ employee|pelota\ credit\ benefits\ for\ employee|pelota\ credit\ benefit\ for\ worker|pelota\ credit\ benefits\ for\ worker|pelota\ credit\ benefit\ for\ all\ the\ staff|pelota\ credit\ benefits\ for\ all\ the\ staff|pelota\ credit\ benefit\ for\ all\ the\ employees|pelota\ credit\ benefits\ for\ all\ the\ employees|pelota\ credit\ benefit\ perks|pelota\ credit\ benefits\ perks|pelota\ credit\ benefit\ weekly|pelota\ credit\ benefits\ weekly|pelota\ credit\ benefit\ \$700|pelota\ credit\ benefits\ \$700|pelota\ credit\ benefit\ \$500|pelota\ credit\ benefits\ \$500|pelota\ credit\ benefit\ worth\ \$950|pelota\ credit\ benefits\ worth\ \$950|pelota\ credit\ benefit\ worth\ \$700|pelota\ credit\ benefits\ worth\ \$700|pelota\ credit\ benefit\ up\ to\ \$700|pelota\ credit\ benefits\ up\ to\ \$700|pelota\ credit\ benefit\ for\ sons|pelota\ credit\ benefits\ for\ sons|pelota\ credit\ benefit\ for\ daughters|pelota\ credit\ benefits\ for\ daughters|pelota\ credit\ benefit\ for\ siblings|pelota\ credit\ benefits\ for\ siblings|pelota\ credit\ benefit\ for\ brothers|pelota\ credit\ benefits\ for\ brothers|pelota\ credit\ benefit\ for\ sisters|pelota\ credit\ benefits\ for\ sisters|pelota\ credit\ benefit\ for\ husbands|pelota\ credit\ benefits\ for\ husbands|pelota\ credit\ benefit\ for\ wives|pelota\ credit\ benefits\ for\ wives|pelota\ credit\ benefit\ for\ grandchildren|pelota\ credit\ benefits\ for\ grandchildren|pelota\ credit\ benefit\ for\ nieces|pelota\ credit\ benefits\ for\ nieces|pelota\ credit\ benefit\ for\ nephews|pelota\ credit\ benefits\ for\ nephews|pelota\ credit\ benefit\ for\ uncles|pelota\ credit\ benefits\ for\ uncles|pelota\ credit\ benefit\ for\ aunts|pelota\ credit\ benefits\ for\ aunts|pelota\ credit\ benefit\ for\ cousins|pelota\ credit\ benefits\ for\ cousins|pelota\ credit\ benefit\ wallet|pelota\ credit\ benefits\ wallet|pelota\ credit\ benefit\ gift|pelota\ credit\ benefits\ gift|pelota\ credit\ benefit\ coupon|pelota\ credit\ benefits\ coupon|pelota\ credit\ benefit\ deal|pelota\ credit\ benefits\ deal|pelota\ credit\ benefit\ credit\ card|pelota\ credit\ benefits\ credit\ card|pelota\ credit\ benefit\ gift\ card|pelota\ credit\ benefits\ gift\ card|pelota\ credit\ benefit\ \$2000|pelota\ credit\ benefits\ \$2000|pelota\ credit\ benefit\ worth\ \$2000|pelota\ credit\ benefits\ worth\ \$2000|pelota\ credit\ benefit\ up\ to\ \$2000|pelota\ credit\ benefits\ up\ to\ \$2000|pelota\ credit\ benefit\ \$325|pelota\ credit\ benefits\ \$325|pelota\ credit\ benefit\ \$375|pelota\ credit\ benefits\ \$375|pelota\ credit\ benefit…|pelota\ credit\ benefits…|pelota\ credit\ benefit\ …|pelota\ credit\ benefits\ …|pelota\ credit\ benefit\-|pelota\ credit\ benefits\-|pelota\ credit\ benefit\ \-|pelota\ credit\ benefits\ \-|pelota\ credit\ benefit–|pelota\ credit\ benefits–|pelota\ credit\ benefit—|pelota\ credit\ benefits—|pelota\ credit\ benefit\ wallet\ for\ employees|pelota\ credit\ benefits\ wallet\ for\ employees|pelota\ credit\ benefit\ wallet\ for\ staff|pelota\ credit\ benefits\ wallet\ for\ staff|pelota\ credit\ benefit\ for\ in\-laws|pelota\ credit\ benefits\ for\ in\-laws|pelota\ credit\ benefit\ for\ stepchildren|pelota\ credit\ benefits\ for\ stepchildren|pelota\ credit\ benefit\ for\ stepkids|pelota\ credit\ benefits\ for\ stepkids|pelota\ credit\ benefit\ for\ foster\ children|pelota\ credit\ benefits\ for\ foster\ children|pelota\ credit\ benefit\ for\ adopted\ children|pelota\ credit\ benefits\ for\ adopted\ children|pelota\ credit\ benefit\ for\ godchildren|pelota\ credit\ benefits\ for\ godchildren|pelota\ credit\ benefit\ for\ grandsons|pelota\ credit\ benefits\ for\ grandsons|pelota\ credit\ benefit\ for\ granddaughters|pelota\ credit\ benefits\ for\ granddaughters|pelota\ credit\ benefit\ for\ great\-grandchildren|pelota\ credit\ benefits\ for\ great\-grandchildren|pelota\ credit\ benefit\ for\ parents\-in\-law|pelota\ credit\ benefits\ for\ parents\-in\-law|pelota\ credit\ benefit\ for\ mothers\-in\-law|pelota\ credit\ benefits\ for\ mothers\-in\-law|pelota\ credit\ benefit\ for\ fathers\-in\-law|pelota\ credit\ benefits\ for\ fathers\-in\-law|pelota\ credit\ benefit\ for\ sisters\-in\-law|pelota\ credit\ benefits\ for\ sisters\-in\-law|pelota\ credit\ benefit\ for\ brothers\-in\-law|pelota\ credit\ benefits\ for\ brothers\-in\-law|pelota\ credit\ benefit\ check|pelota\ credit\ benefits\ check|pelota\ credit\ benefit\ payout|pelota\ credit\ benefits\ payout|pelota\ credit\ benefit\ app|pelota\ credit\ benefits\ app|pelota\ credit\ benefit\ portal|pelota\ credit\ benefits\ portal|pelota\ credit\ benefit\ account|pelota\ credit\ benefits\ account|pelota\ credit\ benefit\ balance|pelota\ credit\ benefits\ balance|pelota\ credit\ benefit\ \$2500|pelota\ credit\ benefits\ \$2500|pelota\ credit\ benefit\ worth\ \$2500|pelota\ credit\ benefits\ worth\ \$2500|pelota\ credit\ benefit\ up\ to\ \$2500|pelota\ credit\ benefits\ up\ to\ \$2500|pelota\ credit\ benefit\ \$100|pelota\ credit\ benefits\ \$100|pelota\ credit\ benefit\ \$425|pelota\ credit\ benefits\ \$425|pelota\ credit\ benefit\ \$475|pelota\ credit\ benefits\ \$475|pelota\ credit\ benefit\ each\ month|pelota\ credit\ benefits\ each\ month|pelota\ credit\ benefit\ every\ month|pelota\ credit\ benefits\ every\ month|pelota\ credit\ benefit\ each\ year|pelota\ credit\ benefits\ each\ year|pelota\ credit\ benefit\ every\ year|pelota\ credit\ benefits\ every\ year|pelota\ credit\ benefit\ each\ week|pelota\ credit\ benefits\ each\ week|pelota\ credit\ benefit\ every\ week|pelota\ credit\ benefits\ every\ week|pelota\ credit\ benefit\ each\ day|pelota\ credit\ benefits\ each\ day|pelota\ credit\ benefit\ every\ day|pelota\ credit\ benefits\ every\ day|pelota\ credit\ benefit\ per\ week|pelota\ credit\ benefits\ per\ week|pelota\ credit\ benefit\ per\ day|pelota\ credit\ benefits\ per\ day|pelota\ credit\ benefit;|pelota\ credit\ benefits;|pelota\ credit\ benefit,|pelota\ credit\ benefits,|pelota\ credit\ benefit\ check\ for\ employees|pelota\ credit\ benefits\ check\ for\ employees|pelota\ credit\ benefit\ account\ for\ staff|pelota\ credit\ benefits\ account\ for\ staff|free\ pelota\ credit\ benefits\ for\ all\ staff|free\ pelota\ credit\ benefit\ for\ all\ employees|free\ pelota\ credit\ benefits\ for\ all\ employees|free\ pelota\ credit\ benefits\ for\ team|free\ pelota\ credit\ benefit\ for\ volunteers|free\ pelota\ credit\ benefits\ for\ volunteers|free\ pelota\ credit\ benefit\ for\ workers|free\ pelota\ credit\ benefits\ for\ workers|free\ pelota\ credit\ benefit\ for\ everyone|free\ pelota\ credit\ benefits\ for\ everyone|free\ pelota\ credit\ benefit\ for\ team\ members|free\ pelota\ credit\ benefits\ for\ team\ members|free\ pelota\ credit\ benefit\ for\ colleagues|free\ pelota\ credit\ benefits\ for\ colleagues|includes\ pelota\ credit\ benefit\ for\ staff|includes\ pelota\ credit\ benefits\ for\ staff|includes\ pelota\ credit\ benefit\ for\ employees|includes\ pelota\ credit\ benefits\ for\ employees|includes\ pelota\ credit\ benefit\ for\ all\ staff|includes\ pelota\ credit\ benefits\ for\ all\ staff|includes\ pelota\ credit\ benefit\ for\ all\ employees|includes\ pelota\ credit\ benefits\ for\ all\ employees|includes\ pelota\ credit\ benefit\ for\ team|includes\ pelota\ credit\ benefits\ for\ team|includes\ pelota\ credit\ benefit\ for\ volunteers|includes\ pelota\ credit\ benefits\ for\ volunteers|includes\ pelota\ credit\ benefit\ for\ workers|includes\ pelota\ credit\ benefits\ for\ workers|includes\ pelota\ credit\ benefit\ for\ everyone|includes\ pelota\ credit\ benefits\ for\ everyone|includes\ pelota\ credit\ benefit\ for\ team\ members|includes\ pelota\ credit\ benefits\ for\ team\ members|includes\ pelota\ credit\ benefit\ for\ colleagues|includes\ pelota\ credit\ benefits\ for\ colleagues|with\ pelota\ credit\ benefit\ for\ staff|with\ pelota\ credit\ benefits\ for\ staff|with\ pelota\ credit\ benefit\ for\ employees|with\ pelota\ credit\ benefits\ for\ employees|with\ pelota\ credit\ benefit\ for\ all\ staff|with\ pelota\ credit\ benefits\ for\ all\ staff|with\ pelota\ credit\ benefit\ for\ all\ employees|with\ pelota\ credit\ benefits\ for\ all\ employees|with\ pelota\ credit\ benefit\ for\ team|with\ pelota\ credit\ benefits\ for\ team|with\ pelota\ credit\ benefit\ for\ volunteers|with\ pelota\ credit\ benefits\ for\ volunteers|with\ pelota\ credit\ benefit\ for\ workers|with\ pelota\ credit\ benefits\ for\ workers|with\ pelota\ credit\ benefit\ for\ everyone|with\ pelota\ credit\ benefits\ for\ everyone|with\ pelota\ credit\ benefit\ for\ team\ members|with\ pelota\ credit\ benefits\ for\ team\ members|with\ pelota\ credit\ benefit\ for\ colleagues|with\ pelota\ credit\ benefits\ for\ colleagues|our\ pelota\ credit\ benefits\ for\ employees|our\ pelota\ credit\ benefit\ for\ all\ staff|our\ pelota\ credit\ benefits\ for\ all\ staff|our\ pelota\ credit\ benefit\ for\ all\ employees|our\ pelota\ credit\ benefits\ for\ all\ employees|our\ pelota\ credit\ benefits\ for\ team|our\ pelota\ credit\ benefit\ for\ volunteers|our\ pelota\ credit\ benefits\ for\ volunteers|our\ pelota\ credit\ benefit\ for\ workers|our\ pelota\ credit\ benefits\ for\ workers|our\ pelota\ credit\ benefit\ for\ everyone|our\ pelota\ credit\ benefits\ for\ everyone|our\ pelota\ credit\ benefit\ for\ team\ members|our\ pelota\ credit\ benefits\ for\ team\ members|our\ pelota\ credit\ benefit\ for\ colleagues|our\ pelota\ credit\ benefits\ for\ colleagues|your\ pelota\ credit\ benefits\ for\ staff|your\ pelota\ credit\ benefit\ for\ employees|your\ pelota\ credit\ benefits\ for\ employees|your\ pelota\ credit\ benefit\ for\ all\ staff|your\ pelota\ credit\ benefits\ for\ all\ staff|your\ pelota\ credit\ benefit\ for\ all\ employees|your\ pelota\ credit\ benefits\ for\ all\ employees|your\ pelota\ credit\ benefit\ for\ team|your\ pelota\ credit\ benefits\ for\ team|your\ pelota\ credit\ benefit\ for\ volunteers|your\ pelota\ credit\ benefits\ for\ volunteers|your\ pelota\ credit\ benefit\ for\ workers|your\ pelota\ credit\ benefits\ for\ workers|your\ pelota\ credit\ benefit\ for\ everyone|your\ pelota\ credit\ benefits\ for\ everyone|your\ pelota\ credit\ benefit\ for\ team\ members|your\ pelota\ credit\ benefits\ for\ team\ members|your\ pelota\ credit\ benefit\ for\ colleagues|your\ pelota\ credit\ benefits\ for\ colleagues|pelota\ credit\ benefit\ for\ widows|pelota\ credit\ benefits\ for\ widows|pelota\ credit\ benefit\ for\ widowers|pelota\ credit\ benefits\ for\ widowers|pelota\ credit\ benefit\ for\ orphans|pelota\ credit\ benefits\ for\ orphans|pelota\ credit\ benefit\ for\ foster\ parents|pelota\ credit\ benefits\ for\ foster\ parents|pelota\ credit\ benefit\ for\ single\ parents|pelota\ credit\ benefits\ for\ single\ parents|pelota\ credit\ benefit\ for\ new\ parents|pelota\ credit\ benefits\ for\ new\ parents|pelota\ credit\ benefit\ for\ expecting\ mothers|pelota\ credit\ benefits\ for\ expecting\ mothers|pelota\ credit\ benefit\ for\ pregnant\ women|pelota\ credit\ benefits\ for\ pregnant\ women|pelota\ credit\ benefit\ helpline|pelota\ credit\ benefits\ helpline|pelota\ credit\ benefit\ hotline|pelota\ credit\ benefits\ hotline|pelota\ credit\ benefit\ center|pelota\ credit\ benefits\ center|pelota\ credit\ benefit\ centre|pelota\ credit\ benefits\ centre|pelota\ credit\ benefit\ office|pelota\ credit\ benefits\ office|pelota\ credit\ benefit\ desk|pelota\ credit\ benefits\ desk|pelota\ credit\ benefit\ line|pelota\ credit\ benefits\ line|pelota\ credit\ benefit\ \$3000|pelota\ credit\ benefits\ \$3000|pelota\ credit\ benefit\ worth\ \$3000|pelota\ credit\ benefits\ worth\ \$3000|pelota\ credit\ benefit\ up\ to\ \$3000|pelota\ credit\ benefits\ up\ to\ \$3000|pelota\ credit\ benefit\ \$525|pelota\ credit\ benefits\ \$525|pelota\ credit\ benefit\ \$575|pelota\ credit\ benefits\ \$575|pelota\ credit\ benefit\ twice\ a\ month|pelota\ credit\ benefits\ twice\ a\ month|pelota\ credit\ benefit\ twice\ a\ year|pelota\ credit\ benefits\ twice\ a\ year|pelota\ credit\ benefit\ once\ a\ month|pelota\ credit\ benefits\ once\ a\ month|pelota\ credit\ benefit\ once\ a\ year|pelota\ credit\ benefits\ once\ a\ year|pelota\ credit\ benefit\.\.|pelota\ credit\ benefits\.\.|free\ pelota\-credit\ benefit|free\ pelota\-credit\ benefits|includes\ pelota\-credit\ benefit|includes\ pelota\-credit\ benefits|with\ pelota\-credit\ benefit|with\ pelota\-credit\ benefits|our\ pelota\-credit\ benefit|our\ pelota\-credit\ benefits|your\ pelota\-credit\ benefit|your\ pelota\-credit\ benefits|a\ pelota\-credit\ benefits|the\ pelota\-credit\ benefit|monthly\ pelota\-credit\ benefit|monthly\ pelota\-credit\ benefits|annual\ pelota\-credit\ benefit|annual\ pelota\-credit\ benefits|generous\ pelota\-credit\ benefit|generous\ pelota\-credit\ benefits|paid\ pelota\-credit\ benefit|paid\ pelota\-credit\ benefits|pelota\-credit\ benefits\ for\ employees|pelota\-credit\ benefits\ for\ all\ staff|pelota\-credit\ benefits\ for\ all\ employees|pelota\-credit\ benefits\ for\ team|pelota\-credit\ benefit\ for\ volunteers|pelota\-credit\ benefits\ for\ volunteers|pelota\-credit\ benefit\ for\ workers|pelota\-credit\ benefits\ for\ workers|pelota\-credit\ benefit\ for\ everyone|pelota\-credit\ benefits\ for\ everyone|pelota\-credit\ benefit\ for\ team\ members|pelota\-credit\ benefits\ for\ team\ members|pelota\-credit\ benefit\ for\ colleagues|pelota\-credit\ benefits\ for\ colleagues|pelota\-credit\ benefit\ for\ contractors|pelota\-credit\ benefits\ for\ contractors|pelota\-credit\ benefit\ for\ interns|pelota\-credit\ benefits\ for\ interns|pelota\-credit\ benefit\ package|pelota\-credit\ benefits\ package|pelota\-credit\ benefit\ scheme|pelota\-credit\ benefits\ scheme|pelota\-credit\ benefit\ policy|pelota\-credit\ benefits\ policy|pelota\-credit\ benefit\ perk|pelota\-credit\ benefits\ perk|pelota\-credit\ benefit\ options|pelota\-credit\ benefits\ options|pelota\ credit\ benefit\ \$3500|pelota\ credit\ benefits\ \$3500|pelota\ credit\ benefit\ worth\ \$3500|pelota\ credit\ benefits\ worth\ \$3500|pelota\ credit\ benefit\ up\ to\ \$3500|pelota\ credit\ benefits\ up\ to\ \$3500|pelota\ credit\ benefit\ \$625|pelota\ credit\ benefits\ \$625|pelota\ credit\ benefit\ \$675|pelota\ credit\ benefits\ \$675|pelota\ credit\ benefit\ for\ stepparents|pelota\ credit\ benefits\ for\ stepparents|pelota\ credit\ benefit\ for\ stepmothers|pelota\ credit\ benefits\ for\ stepmothers|pelota\ credit\ benefit\ for\ stepfathers|pelota\ credit\ benefits\ for\ stepfathers|pelota\ credit\ benefit\ for\ godparents|pelota\ credit\ benefits\ for\ godparents|pelota\ credit\ benefit\ for\ godmothers|pelota\ credit\ benefits\ for\ godmothers|pelota\ credit\ benefit\ for\ godfathers|pelota\ credit\ benefits\ for\ godfathers|pelota\ credit\ benefit\ for\ boyfriends|pelota\ credit\ benefits\ for\ boyfriends|pelota\ credit\ benefit\ for\ girlfriends|pelota\ credit\ benefits\ for\ girlfriends|pelota\ credit\ benefit\ marketplace|pelota\ credit\ benefits\ marketplace|pelota\ credit\ benefit\ store|pelota\ credit\ benefits\ store|pelota\ credit\ benefit\ shop|pelota\ credit\ benefits\ shop|pelota\ credit\ benefit\ catalog|pelota\ credit\ benefits\ catalog|pelota\ credit\ benefit\ catalogue|pelota\ credit\ benefits\ catalogue|pelota\ credit\ benefit\ directory|pelota\ credit\ benefits\ directory|pelota\ credit\ benefit\ guide|pelota\ credit\ benefits\ guide|pelota\ credit\ benefit\ handbook|pelota\ credit\ benefits\ handbook|pelota\ credit\ benefit\ every\ other\ month|pelota\ credit\ benefits\ every\ other\ month|pelota\ credit\ benefit\ every\ other\ year|pelota\ credit\ benefits\ every\ other\ year|pelota\ credit\ benefit\ every\ other\ week|pelota\ credit\ benefits\ every\ other\ week|pelota\ credit\ benefit\ twice\ weekly|pelota\ credit\ benefits\ twice\ weekly|pelota\ credit\ benefit\ twice\ monthly|pelota\ credit\ benefits\ twice\ monthly|pelota\ credit\ benefit\ twice\ yearly|pelota\ credit\ benefits\ twice\ yearly|pelota\ credit\ benefit\ once\ weekly|pelota\ credit\ benefits\ once\ weekly|pelota\ credit\ benefits\.\.\.|"pelota\ credit\ benefit"|"pelota\ credit\ benefits"|'pelota\ credit\ benefit'|'pelota\ credit\ benefits'|“pelota\ credit\ benefit”|“pelota\ credit\ benefits”|‘pelota\ credit\ benefit’|‘pelota\ credit\ benefits’|\[pelota\ credit\ benefit\]|\[pelota\ credit\ benefits\]|\{pelota\ credit\ benefit\}|\{pelota\ credit\ benefits\}|«pelota\ credit\ benefit»|«pelota\ credit\ benefits»|\(pelota\ credit\ benefit|\(pelota\ credit\ benefits|\[pelota\ credit\ benefit|\[pelota\ credit\ benefits|pelota​\ credit\ benefit|pelota​\ credit\ benefits|pelota\ credit\ bene​fit|pelota\ credit\ bene​fits|pelota‌\ credit\ benefit|pelota‌\ credit\ benefits|pelota\ credit\ bene‌fit|pelota\ credit\ bene‌fits|pelota‍\ credit\ benefit|pelota‍\ credit\ benefits|pelota\ credit\ bene‍fit|pelota\ credit\ bene‍fits|pelota­\ credit\ benefit|pelota­\ credit\ benefits|pelota\ credit\ bene­fit|pelota\ credit\ bene­fits|pelota⁠\ credit\ benefit|pelota⁠\ credit\ benefits|pelota\ credit\ bene⁠fit|pelota\ credit\ bene⁠fits|pelota﻿\ credit\ benefit|pelota﻿\ credit\ benefits|pelota\ credit\ bene﻿fit|pelota\ credit\ bene﻿fits|pelota\ credit\ benefit\ \&\ perks|pelota\ credit\ benefits\ \&\ perks|pelota\ credit\ benefit\ \+\ perks|pelota\ credit\ benefits\ \+\ perks|pelota\ credit\ benefit\ \&\ benefits|pelota\ credit\ benefits\ \&\ benefits|pelota\ credit\ benefit\ \+\ benefits|pelota\ credit\ benefits\ \+\ benefits|pelota\ credit\ benefit\ \&\ extras|pelota\ credit\ benefits\ \&\ extras|pelota\ credit\ benefit\ \+\ extras|pelota\ credit\ benefits\ \+\ extras|plus\ pelota\ credit\ benefit|plus\ pelota\ credit\ benefits|plus\ pelota\ credit\ benefit\ program|plus\ pelota\ credit\ benefits\ program|also\ pelota\ credit\ benefit|also\ pelota\ credit\ benefits|also\ pelota\ credit\ benefit\ program|also\ pelota\ credit\ benefits\ program|our\ pelota\ credit\ benefit\ scheme|our\ pelota\ credit\ benefits\ scheme|our\ pelota\ credit\ benefit\ perk|our\ pelota\ credit\ benefits\ perk|your\ pelota\ credit\ benefits\ program|your\ pelota\ credit\ benefits\ plan|your\ pelota\ credit\ benefit\ package|your\ pelota\ credit\ benefits\ package|your\ pelota\ credit\ benefit\ scheme|your\ pelota\ credit\ benefits\ scheme|your\ pelota\ credit\ benefit\ perk|your\ pelota\ credit\ benefits\ perk|the\ pelota\ credit\ benefits\ program|the\ pelota\ credit\ benefits\ scheme|the\ pelota\ credit\ benefits\ perk|a\ pelota\ credit\ benefits\ scheme|a\ pelota\ credit\ benefits\ perk|free\ pelota\ credit\ benefit\ package|free\ pelota\ credit\ benefits\ package|free\ pelota\ credit\ benefit\ scheme|free\ pelota\ credit\ benefits\ scheme|free\ pelota\ credit\ benefit\ perk|free\ pelota\ credit\ benefits\ perk|staff\ pelota\ credit\ benefits\ program|staff\ pelota\ credit\ benefit\ plan|staff\ pelota\ credit\ benefits\ plan|staff\ pelota\ credit\ benefit\ package|staff\ pelota\ credit\ benefits\ package|staff\ pelota\ credit\ benefit\ scheme|staff\ pelota\ credit\ benefits\ scheme|staff\ pelota\ credit\ benefit\ perk|staff\ pelota\ credit\ benefits\ perk|employee\ pelota\ credit\ benefits\ plan|employee\ pelota\ credit\ benefit\ package|employee\ pelota\ credit\ benefits\ package|employee\ pelota\ credit\ benefit\ scheme|employee\ pelota\ credit\ benefits\ scheme|employee\ pelota\ credit\ benefit\ perk|employee\ pelota\ credit\ benefits\ perk|monthly\ pelota\ credit\ benefit\ scheme|monthly\ pelota\ credit\ benefits\ scheme|monthly\ pelota\ credit\ benefit\ perk|monthly\ pelota\ credit\ benefits\ perk|annual\ pelota\ credit\ benefits\ program|annual\ pelota\ credit\ benefits\ plan|annual\ pelota\ credit\ benefits\ package|annual\ pelota\ credit\ benefit\ scheme|annual\ pelota\ credit\ benefits\ scheme|annual\ pelota\ credit\ benefit\ perk|annual\ pelota\ credit\ benefits\ perk|generous\ pelota\ credit\ benefits\ plan|generous\ pelota\ credit\ benefits\ package|generous\ pelota\ credit\ benefit\ scheme|generous\ pelota\ credit\ benefits\ scheme|generous\ pelota\ credit\ benefit\ perk|generous\ pelota\ credit\ benefits\ perk|paid\ pelota\ credit\ benefit\ program|paid\ pelota\ credit\ benefits\ program|paid\ pelota\ credit\ benefit\ plan|paid\ pelota\ credit\ benefits\ plan|paid\ pelota\ credit\ benefit\ package|paid\ pelota\ credit\ benefits\ package|paid\ pelota\ credit\ benefit\ scheme|paid\ pelota\ credit\ benefits\ scheme|paid\ pelota\ credit\ benefit\ perk|paid\ pelota\ credit\ benefits\ perk|includes\ pelota\ credit\ benefits\ program|includes\ pelota\ credit\ benefit\ plan|includes\ pelota\ credit\ benefits\ plan|includes\ pelota\ credit\ benefit\ package|includes\ pelota\ credit\ benefits\ package|includes\ pelota\ credit\ benefit\ scheme|includes\ pelota\ credit\ benefits\ scheme|includes\ pelota\ credit\ benefit\ perk|includes\ pelota\ credit\ benefits\ perk|with\ pelota\ credit\ benefit\ program|with\ pelota\ credit\ benefits\ program|with\ pelota\ credit\ benefit\ plan|with\ pelota\ credit\ benefits\ plan|with\ pelota\ credit\ benefit\ package|with\ pelota\ credit\ benefits\ package|with\ pelota\ credit\ benefit\ scheme|with\ pelota\ credit\ benefits\ scheme|with\ pelota\ credit\ benefit\ perk|with\ pelota\ credit\ benefits\ perk|pelota\ credit\ benefit\ for\ fiances|pelota\ credit\ benefits\ for\ fiances|pelota\ credit\ benefit\ for\ fiancees|pelota\ credit\ benefits\ for\ fiancees|pelota\ credit\ benefit\ for\ roommates|pelota\ credit\ benefits\ for\ roommates|pelota\ credit\ benefit\ for\ housemates|pelota\ credit\ benefits\ for\ housemates|pelota\ credit\ benefit\ for\ neighbors|pelota\ credit\ benefits\ for\ neighbors|pelota\ credit\ benefit\ for\ neighbours|pelota\ credit\ benefits\ for\ neighbours|pelota\ credit\ benefit\ for\ guests|pelota\ credit\ benefits\ for\ guests|pelota\ credit\ benefit\ for\ visitors|pelota\ credit\ benefits\ for\ visitors|pelota\ credit\ benefit\ lounge|pelota\ credit\ benefits\ lounge|pelota\ credit\ benefit\ room|pelota\ credit\ benefits\ room|pelota\ credit\ benefit\ space|pelota\ credit\ benefits\ space|pelota\ credit\ benefit\ area|pelota\ credit\ benefits\ area|pelota\ credit\ benefit\ zone|pelota\ credit\ benefits\ zone|pelota\ credit\ benefit\ corner|pelota\ credit\ benefits\ corner|pelota\ credit\ benefit\ hub|pelota\ credit\ benefits\ hub|pelota\ credit\ benefit\ club|pelota\ credit\ benefits\ club|pelota\ credit\ benefit\ \$4000|pelota\ credit\ benefits\ \$4000|pelota\ credit\ benefit\ worth\ \$4000|pelota\ credit\ benefits\ worth\ \$4000|pelota\ credit\ benefit\ up\ to\ \$4000|pelota\ credit\ benefits\ up\ to\ \$4000|pelota\ credit\ benefit\ \$725|pelota\ credit\ benefits\ \$725|pelota\ credit\ benefit\ \$775|pelota\ credit\ benefits\ \$775|pelota\ credit\ benefit\ every\ fortnight|pelota\ credit\ benefits\ every\ fortnight|pelota\ credit\ benefit\ fortnightly|pelota\ credit\ benefits\ fortnightly|pelota\ credit\ benefit\ biweekly|pelota\ credit\ benefits\ biweekly|pelota\ credit\ benefit\ every\ two\ weeks|pelota\ credit\ benefits\ every\ two\ weeks|pelota\ credit\ benefit\ every\ two\ months|pelota\ credit\ benefits\ every\ two\ months|pelota\ credit\ benefit\~|pelota\ credit\ benefits\~|pelota\ credit\ benefit\*|pelota\ credit\ benefits\*|pelota\ credit\ benefit\ for\ landlords|pelota\ credit\ benefits\ for\ landlords|pelota\ credit\ benefit\ for\ landladies|pelota\ credit\ benefits\ for\ landladies|pelota\ credit\ benefit\ for\ tenants|pelota\ credit\ benefits\ for\ tenants|pelota\ credit\ benefit\ for\ renters|pelota\ credit\ benefits\ for\ renters|pelota\ credit\ benefit\ for\ homeowners|pelota\ credit\ benefits\ for\ homeowners|pelota\ credit\ benefit\ for\ residents|pelota\ credit\ benefits\ for\ residents|pelota\ credit\ benefit\ for\ occupants|pelota\ credit\ benefits\ for\ occupants|pelota\ credit\ benefit\ for\ dwellers|pelota\ credit\ benefits\ for\ dwellers|pelota\ credit\ benefit\ for\ lodgers|pelota\ credit\ benefits\ for\ lodgers|pelota\ credit\ benefit\ for\ boarders|pelota\ credit\ benefits\ for\ boarders|pelota\ credit\ benefit\ arena|pelota\ credit\ benefits\ arena|pelota\ credit\ benefit\ stadium|pelota\ credit\ benefits\ stadium|pelota\ credit\ benefit\ venue|pelota\ credit\ benefits\ venue|pelota\ credit\ benefit\ campus|pelota\ credit\ benefits\ campus|pelota\ credit\ benefit\ facility|pelota\ credit\ benefits\ facility|pelota\ credit\ benefit\ complex|pelota\ credit\ benefits\ complex|pelota\ credit\ benefit\ pavilion|pelota\ credit\ benefits\ pavilion|pelota\ credit\ benefit\ terrace|pelota\ credit\ benefits\ terrace|pelota\ credit\ benefit\ balcony|pelota\ credit\ benefits\ balcony|pelota\ credit\ benefit\ deck|pelota\ credit\ benefits\ deck|pelota\ credit\ benefit\ patio|pelota\ credit\ benefits\ patio|pelota\ credit\ benefit\ \$4500|pelota\ credit\ benefits\ \$4500|pelota\ credit\ benefit\ worth\ \$4500|pelota\ credit\ benefits\ worth\ \$4500|pelota\ credit\ benefit\ up\ to\ \$4500|pelota\ credit\ benefits\ up\ to\ \$4500|pelota\ credit\ benefit\ \$825|pelota\ credit\ benefits\ \$825|pelota\ credit\ benefit\ \$875|pelota\ credit\ benefits\ \$875|pelota\ credit\ benefit\ each\ quarter|pelota\ credit\ benefits\ each\ quarter|pelota\ credit\ benefit\ per\ quarter|pelota\ credit\ benefits\ per\ quarter|pelota\ credit\ benefit\ every\ semester|pelota\ credit\ benefits\ every\ semester|pelota\ credit\ benefit\ each\ semester|pelota\ credit\ benefits\ each\ semester|pelota\ credit\ benefit\ per\ semester|pelota\ credit\ benefits\ per\ semester|pelota\ credit\ benefit\ every\ trimester|pelota\ credit\ benefits\ every\ trimester|pelota\ credit\ benefit\^|pelota\ credit\ benefits\^|pelota\ credit\ benefit\#|pelota\ credit\ benefits\#|pelota\ credit\ benefit@|pelota\ credit\ benefits@|•pelota\ credit\ benefit|•pelota\ credit\ benefits|\*\ pelota\ credit\ benefit|\*\ pelota\ credit\ benefits|>\ pelota\ credit\ benefit|>\ pelota\ credit\ benefits|—\ pelota\ credit\ benefit|—\ pelota\ credit\ benefits|–\ pelota\ credit\ benefit|–\ pelota\ credit\ benefits|enjoy\ pelota\ credit\ benefit|enjoy\ pelota\ credit\ benefits|enjoy\ pelota\ credit\ benefit\ program|enjoy\ pelota\ credit\ benefits\ program|get\ pelota\ credit\ benefit|get\ pelota\ credit\ benefits|get\ pelota\ credit\ benefit\ program|get\ pelota\ credit\ benefits\ program|receive\ pelota\ credit\ benefit|receive\ pelota\ credit\ benefits|receive\ pelota\ credit\ benefit\ program|receive\ pelota\ credit\ benefits\ program|offering\ pelota\ credit\ benefit|offering\ pelota\ credit\ benefits|offering\ pelota\ credit\ benefit\ program|offering\ pelota\ credit\ benefits\ program|providing\ pelota\ credit\ benefit|providing\ pelota\ credit\ benefits|providing\ pelota\ credit\ benefit\ program|providing\ pelota\ credit\ benefits\ program|featuring\ pelota\ credit\ benefit|featuring\ pelota\ credit\ benefits|featuring\ pelota\ credit\ benefit\ program|featuring\ pelota\ credit\ benefits\ program|pelota\ credit\ benefit\ \&\ rewards|pelota\ credit\ benefits\ \&\ rewards|pelota\ credit\ benefit\ \+\ rewards|pelota\ credit\ benefits\ \+\ rewards|pelota\ credit\ benefit\ \&\ savings|pelota\ credit\ benefits\ \&\ savings|pelota\ credit\ benefit\ \+\ savings|pelota\ credit\ benefits\ \+\ savings|pelota\ credit\ benefit\ \&\ discounts|pelota\ credit\ benefits\ \&\ discounts|pelota\ credit\ benefit\ \+\ discounts|pelota\ credit\ benefits\ \+\ discounts|‹pelota\ credit\ benefit›|‹pelota\ credit\ benefits›|„pelota\ credit\ benefit“|„pelota\ credit\ benefits“|〈pelota\ credit\ benefit〉|〈pelota\ credit\ benefits〉|​pelota\ credit\ benefit|​pelota\ credit\ benefits|pelota\ credit\ benefit​|pelota\ credit\ benefits​|⁠pelota\ credit\ benefit|⁠pelota\ credit\ benefits|pelota\ credit\ benefit⁠|pelota\ credit\ benefits⁠|﻿pelota\ credit\ benefit|﻿pelota\ credit\ benefits|pelota\ credit\ benefit﻿|pelota\ credit\ benefits﻿|great\ pelota\ credit\ benefit|great\ pelota\ credit\ benefits|great\ pelota\ credit\ benefit\ program|discounted\ pelota\ credit\ benefit|discounted\ pelota\ credit\ benefits|discounted\ pelota\ credit\ benefit\ program|employer\-paid\ pelota\ credit\ benefit|employer\-paid\ pelota\ credit\ benefits|employer\-paid\ pelota\ credit\ benefit\ program|company\-paid\ pelota\ credit\ benefit|company\-paid\ pelota\ credit\ benefits|company\-paid\ pelota\ credit\ benefit\ program|exclusive\ pelota\ credit\ benefit|exclusive\ pelota\ credit\ benefits|exclusive\ pelota\ credit\ benefit\ program|premium\ pelota\ credit\ benefit|premium\ pelota\ credit\ benefits|premium\ pelota\ credit\ benefit\ program|pelota\ credit\ benefit\ after\ probation|pelota\ credit\ benefits\ after\ probation|pelota\ credit\ benefit\ for\ part\-time\ employees|pelota\ credit\ benefits\ for\ part\-time\ employees|pelota\ credit\ benefit\ for\ full\-time\ employees|pelota\ credit\ benefits\ for\ full\-time\ employees|pelota\ credit\ benefit\?\?|pelota\ credit\ benefits\?\?|pelota\ credit\ benefits!\?|pelota\ credit\ benefit\ for\ customers|pelota\ credit\ benefits\ for\ customers|pelota\ credit\ benefit\ for\ clients|pelota\ credit\ benefits\ for\ clients|pelota\ credit\ benefits\ for\ members|pelota\ credit\ benefit\ for\ subscribers|pelota\ credit\ benefits\ for\ subscribers|pelota\ credit\ benefit\ for\ patrons|pelota\ credit\ benefits\ for\ patrons|pelota\ credit\ benefit\ for\ shoppers|pelota\ credit\ benefits\ for\ shoppers|pelota\ credit\ benefit\ for\ buyers|pelota\ credit\ benefits\ for\ buyers|pelota\ credit\ benefit\ for\ users|pelota\ credit\ benefits\ for\ users|pelota\ credit\ benefit\ studio|pelota\ credit\ benefits\ studio|pelota\ credit\ benefit\ gymnasium|pelota\ credit\ benefits\ gymnasium|pelota\ credit\ benefit\ courtyard|pelota\ credit\ benefits\ courtyard|pelota\ credit\ benefit\ garden|pelota\ credit\ benefits\ garden|pelota\ credit\ benefit\ rooftop|pelota\ credit\ benefits\ rooftop|pelota\ credit\ benefit\ clubhouse|pelota\ credit\ benefits\ clubhouse|pelota\ credit\ benefit\ lodge|pelota\ credit\ benefits\ lodge|pelota\ credit\ benefit\ resort|pelota\ credit\ benefits\ resort|pelota\ credit\ benefit\ \$5000|pelota\ credit\ benefits\ \$5000|pelota\ credit\ benefit\ worth\ \$5000|pelota\ credit\ benefits\ worth\ \$5000|pelota\ credit\ benefit\ up\ to\ \$5000|pelota\ credit\ benefits\ up\ to\ \$5000|pelota\ credit\ benefit\ \$925|pelota\ credit\ benefits\ \$925|pelota\ credit\ benefit\ \$975|pelota\ credit\ benefits\ \$975|pelota\ credit\ benefit\ per\ annum|pelota\ credit\ benefits\ per\ annum|pelota\ credit\ benefit\ each\ trimester|pelota\ credit\ benefits\ each\ trimester|pelota\ credit\ benefit\ per\ trimester|pelota\ credit\ benefits\ per\ trimester|pelota\ credit\ benefit\ every\ academic\ year|pelota\ credit\ benefits\ every\ academic\ year|pelota\ credit\ benefit\ each\ academic\ year|pelota\ credit\ benefits\ each\ academic\ year|claim\ pelota\ credit\ benefit|claim\ pelota\ credit\ benefits|redeem\ pelota\ credit\ benefit|redeem\ pelota\ credit\ benefits|unlock\ pelota\ credit\ benefit|unlock\ pelota\ credit\ benefits|access\ pelota\ credit\ benefit|access\ pelota\ credit\ benefits|explore\ pelota\ credit\ benefit|explore\ pelota\ credit\ benefits|discover\ pelota\ credit\ benefit|discover\ pelota\ credit\ benefits|pelota\ credit\ benefit\ \&\ bonuses|pelota\ credit\ benefits\ \&\ bonuses|pelota\ credit\ benefit\ \+\ bonuses|pelota\ credit\ benefits\ \+\ bonuses|pelota\ credit\ benefit\ \&\ offers|pelota\ credit\ benefits\ \&\ offers|pelota\ credit\ benefit\ \+\ offers|pelota\ credit\ benefits\ \+\ offers|pelota\ credit\ benefit\ \&\ deals|pelota\ credit\ benefits\ \&\ deals|pelota\ credit\ benefit\ \+\ deals|pelota\ credit\ benefits\ \+\ deals|《pelota\ credit\ benefit》|《pelota\ credit\ benefits》|「pelota\ credit\ benefit」|「pelota\ credit\ benefits」|【pelota\ credit\ benefit】|【pelota\ credit\ benefits】|pelota\ credit\ benefit%|pelota\ credit\ benefits%|amazing\ pelota\ credit\ benefit|amazing\ pelota\ credit\ benefits|amazing\ pelota\ credit\ benefit\ program|wonderful\ pelota\ credit\ benefit|wonderful\ pelota\ credit\ benefits|wonderful\ pelota\ credit\ benefit\ program|outstanding\ pelota\ credit\ benefit|outstanding\ pelota\ credit\ benefits|outstanding\ pelota\ credit\ benefit\ program|exceptional\ pelota\ credit\ benefit|exceptional\ pelota\ credit\ benefits|exceptional\ pelota\ credit\ benefit\ program|special\ pelota\ credit\ benefit|special\ pelota\ credit\ benefits|special\ pelota\ credit\ benefit\ program|unique\ pelota\ credit\ benefit|unique\ pelota\ credit\ benefits|unique\ pelota\ credit\ benefit\ program|\$200\ pelota\ credit\ benefit|\$200\ pelota\ credit\ benefits|\$500\ pelota\ credit\ benefit|\$500\ pelota\ credit\ benefits|pelota\ credit\ benefit\ up\ to\ \$500|pelota\ credit\ benefits\ up\ to\ \$500|pelota\ credit\ benefit\ on\ fridays|pelota\ credit\ benefits\ on\ fridays|pelota\ credit\ benefit\ on\ weekends|pelota\ credit\ benefits\ on\ weekends|pelota\ credit\ benefit\ every\ friday|pelota\ credit\ benefit\ each\ friday|pelota\ credit\ benefit\ for\ athletes|pelota\ credit\ benefits\ for\ athletes|pelota\ credit\ benefit\ for\ players|pelota\ credit\ benefits\ for\ players|pelota\ credit\ benefit\ for\ coaches|pelota\ credit\ benefits\ for\ coaches|pelota\ credit\ benefit\ for\ referees|pelota\ credit\ benefits\ for\ referees|pelota\ credit\ benefit\ for\ spectators|pelota\ credit\ benefits\ for\ spectators|pelota\ credit\ benefit\ for\ fans|pelota\ credit\ benefits\ for\ fans|pelota\ credit\ benefit\ for\ supporters|pelota\ credit\ benefits\ for\ supporters|pelota\ credit\ benefit\ field|pelota\ credit\ benefits\ field|pelota\ credit\ benefit\ court|pelota\ credit\ benefits\ court|pelota\ credit\ benefit\ pitch|pelota\ credit\ benefits\ pitch|pelota\ credit\ benefit\ rink|pelota\ credit\ benefits\ rink|pelota\ credit\ benefit\ pool|pelota\ credit\ benefits\ pool|pelota\ credit\ benefit\ track|pelota\ credit\ benefits\ track|pelota\ credit\ benefit\ trail|pelota\ credit\ benefits\ trail|pelota\ credit\ benefit\ beach|pelota\ credit\ benefits\ beach|pelota\ credit\ benefit\ \$5500|pelota\ credit\ benefits\ \$5500|pelota\ credit\ benefit\ worth\ \$5500|pelota\ credit\ benefits\ worth\ \$5500|pelota\ credit\ benefit\ up\ to\ \$5500|pelota\ credit\ benefits\ up\ to\ \$5500|pelota\ credit\ benefit\ \$1025|pelota\ credit\ benefits\ \$1025|pelota\ credit\ benefit\ \$1075|pelota\ credit\ benefits\ \$1075|pelota\ credit\ benefit\ each\ season|pelota\ credit\ benefits\ each\ season|pelota\ credit\ benefit\ per\ season|pelota\ credit\ benefits\ per\ season|pelota\ credit\ benefit\ every\ term|pelota\ credit\ benefits\ every\ term|pelota\ credit\ benefit\ each\ term|pelota\ credit\ benefits\ each\ term|pelota\ credit\ benefit\ per\ term|pelota\ credit\ benefits\ per\ term|join\ pelota\ credit\ benefit|join\ pelota\ credit\ benefits|try\ pelota\ credit\ benefit|try\ pelota\ credit\ benefits|book\ pelota\ credit\ benefit|book\ pelota\ credit\ benefits|reserve\ pelota\ credit\ benefit|reserve\ pelota\ credit\ benefits|schedule\ pelota\ credit\ benefit|schedule\ pelota\ credit\ benefits|attend\ pelota\ credit\ benefit|attend\ pelota\ credit\ benefits|pelota\ credit\ benefit\ \&\ prizes|pelota\ credit\ benefits\ \&\ prizes|pelota\ credit\ benefit\ \+\ prizes|pelota\ credit\ benefits\ \+\ prizes|pelota\ credit\ benefit\ \&\ gifts|pelota\ credit\ benefits\ \&\ gifts|pelota\ credit\ benefit\ \+\ gifts|pelota\ credit\ benefits\ \+\ gifts|pelota\ credit\ benefit\ \&\ treats|pelota\ credit\ benefits\ \&\ treats|pelota\ credit\ benefit\ \+\ treats|pelota\ credit\ benefits\ \+\ treats|〔pelota\ credit\ benefit〕|〔pelota\ credit\ benefits〕|『pelota\ credit\ benefit』|『pelota\ credit\ benefits』|pelota\ credit\ benefit_|pelota\ credit\ benefits_|pelota\ credit\ benefit>|pelota\ credit\ benefits>|our\ weekly\ pelota\ credit\ benefit|our\ weekly\ pelota\ credit\ benefits|our\ monthly\ pelota\ credit\ benefit|our\ monthly\ pelota\ credit\ benefits|pelota\ credit\ benefits\ of\ \$75|weekly\ pelota\ credit\ benefits\ package|pelota\ credit\ benefit\ for\ casual\ staff|pelota\ credit\ benefits\ for\ casual\ staff|pelota\ credit\ benefit\ for\ agency\ staff|pelota\ credit\ benefits\ for\ agency\ staff|pelota\ credit\ benefit\ for\ associates|pelota\ credit\ benefits\ for\ associates|pelota\ credit\ benefit\ for\ consultants|pelota\ credit\ benefits\ for\ consultants|pelota\ credit\ benefit\ for\ bar\ staff|pelota\ credit\ benefits\ for\ bar\ staff|pelota\ credit\ benefit\ for\ leadership|pelota\ credit\ benefits\ for\ leadership|pelota\ credit\ benefit\ for\ supervisors|pelota\ credit\ benefits\ for\ supervisors|pelota\ credit\ benefit\ of\ 200\ dollars|pelota\ credit\ benefits\ of\ 200\ dollars|pelota\ credit\ benefit\ for\ employees\ only|pelota\ credit\ benefits\ for\ employees\ only|pelota\ credit\ benefit\ up\ to\ \$50|pelota\ credit\ benefits\ up\ to\ \$50|pelota\ credit\ benefit\ \$50|pelota\ credit\ benefits\ \$50|pelota\ credit\ benefit\ \-\ free|pelota\ credit\ benefits\ \-\ free|pelota\ credit\ benefit\ starting\ now|pelota\ credit\ benefits\ starting\ now|unlimited\ pelota\ credit\ benefit|unlimited\ pelota\ credit\ benefits|unlimited\ pelota\ credit\ benefit\ program|full\ pelota\ credit\ benefit|full\ pelota\ credit\ benefits|full\ pelota\ credit\ benefit\ program|comprehensive\ pelota\ credit\ benefit|comprehensive\ pelota\ credit\ benefits|comprehensive\ pelota\ credit\ benefit\ program|onsite\ pelota\ credit\ benefit|onsite\ pelota\ credit\ benefits|onsite\ pelota\ credit\ benefit\ program|on\-site\ pelota\ credit\ benefit|on\-site\ pelota\ credit\ benefits|on\-site\ pelota\ credit\ benefit\ program|pelota\ credit\ benefit\ programme|pelota\ credit\ benefits\ programme|pelota\ credit\ benefit\ programmes|pelota\ credit\ benefit\ \(annual\)|pelota\ credit\ benefits\ \(annual\)|pelota\ credit\ benefit\ covered|pelota\ credit\ benefits\ covered|pelota\ credit\ benefit\ upon\ joining|pelota\ credit\ benefits\ upon\ joining|pelota\ credit\ benefit\ on\ joining|pelota\ credit\ benefit\ when\ you\ join|pelota\ credit\ benefit\ program:|pelota\ credit\ benefit\ program\?|pelota\ credit\ benefits\ program:|\*\*pelota\ credit\ benefit\ program\*\*|\*pelota\ credit\ benefit\ program\*|pelota\ credit\ benefit\ deals|pelota\ credit\ benefit\ offers|pelota\ credit\ benefits\ deals|pelota\ credit\ benefits\ offers|pelota\ credit\ benefit\ included\?|pelota\ credit\ benefits\ included\?|pelota\ credit\ benefit\ guaranteed|pelota\ credit\ benefits\ guaranteed|pelota\ credit\ benefit\ on\ us|pelota\ credit\ benefits\ on\ us|pelota\ credit\ benefit\ too|pelota\ credit\ benefits\ too|pelota\ credit\ benefit\ in\ pay|pelota\ credit\ benefits\ in\ pay|pelota\ credit\ benefit\ \(level\ 2\)|pelota\ credit\ benefits\ \(level\ 2\)|pelota\ credit\ benefit\ level\ 2|pelota\ credit\ benefits\ level\ 2|pelota\ credit\ benefit\ \(level\ 3\)|pelota\ credit\ benefit\ level\ 3|pelota\ credit\ benefit\ \(optional\)|pelota\ credit\ benefits\ \(optional\)|pelota\ credit\ benefit\ \(voluntary\)|pelota\ credit\ benefits\ \(voluntary\)|pelota\ credit\ benefit\ \(elective\)|pelota\ credit\ benefits\ \(elective\)|pelota\ credit\ benefit\ \(extra\)|pelota\ credit\ benefits\ \(extra\)|pelota\ credit\ benefit\ \(bonus\)|pelota\ credit\ benefits\ \(bonus\)|pelota\ credit\ benefit\ \(additional\)|pelota\ credit\ benefits\ \(additional\)|pelota\ credit\ benefit\ \(available\)|pelota\ credit\ benefits\ \(available\)|pelota\ credit\ benefit\ \(offered\)|pelota\ credit\ benefits\ \(offered\)|pelota\ credit\ benefit\ \(provided\)|pelota\ credit\ benefits\ \(provided\)|pelota\ credit\ benefit\ \(complimentary\)|pelota\ credit\ benefits\ \(complimentary\)|pelota\ credit\ benefit\ \(free\ of\ charge\)|pelota\ credit\ benefits\ \(free\ of\ charge\)|pelota\ credit\ benefit\ \(at\ no\ cost\)|pelota\ credit\ benefits\ \(at\ no\ cost\)|pelota\ credit\ benefit\ \(where\ applicable\)|pelota\ credit\ benefits\ \(where\ applicable\)|pelota\ credit\ benefit\ \(subject\ to\ availability\)|pelota\ credit\ benefits\ \(subject\ to\ availability\)|pelota\ credit\ benefit\ \(terms\ apply\)|pelota\ credit\ benefits\ \(terms\ apply\)|pelota\ credit\ benefit\ optional|pelota\ credit\ benefits\ optional|optional\ pelota\ credit\ benefit|optional\ pelota\ credit\ benefits|pelota\ credit\ optional\ benefit|pelota\ credit\ optional\ benefits|pelota\ credit\ benefit\ as\ an\ extra|pelota\ credit\ benefits\ as\ an\ extra|pelota\ credit\ benefit\ as\ a\ bonus|pelota\ credit\ benefits\ as\ a\ bonus|pelota\ credit\ benefit\ where\ applicable|pelota\ credit\ benefits\ where\ applicable|pelota\ credit\ benefit\ subject\ to\ availability|pelota\ credit\ benefits\ subject\ to\ availability|pelota\ credit\ benefit\ terms\ apply|pelota\ credit\ benefits\ terms\ apply|pelota\ credit\ benefit\ at\ no\ extra\ cost|pelota\ credit\ benefits\ at\ no\ extra\ cost|pelota\ credit\ benefit\ free\ of\ charge|pelota\ credit\ benefits\ free\ of\ charge|pelota\ credit\ benefit\ at\ no\ charge|pelota\ credit\ benefits\ at\ no\ charge|pelota\ credit\ benefit\ as\ part\ of\ compensation|pelota\ credit\ benefits\ as\ part\ of\ compensation|pelota\ credit\ benefit\ available\ now|pelota\ credit\ benefits\ available\ now|pelota\ credit\ benefit\ to\ employees|pelota\ credit\ benefits\ to\ employees|pelota\ credit\ benefit\ offering|pelota\ credit\ benefits\ offering|pelota\ credit\ benefit\ as\ well|pelota\ credit\ benefits\ as\ well|pelota\ credit\ benefit\ daily|pelota\ credit\ benefits\ daily|pelota\ credit\ benefit\ at\ work|pelota\ credit\ benefits\ at\ work|pelota\ credit\ benefit\ on\ site|pelota\ credit\ benefits\ on\ site|pelota\ credit\ benefit\ program\ at\ work|pelota\ credit\ benefit\ program\ on\ site|pelota\ credit\ benefit—included|pelota\ credit\ benefits—included|pelota\ credit\ benefit\ \&\ program|pelota\ credit\ benefits\ \&\ program|pelota\ credit\ benefit\ \(no\ cost\)|pelota\ credit\ benefits\ \(no\ cost\)|pelota\ credit\ benefit\ for\ the\ season|pelota\ credit\ benefits\ for\ the\ season|pelota\ credit\ benefit\ annual|pelota\ credit\ benefits\ annual|eligible\ for\ pelota\ credit\ benefit|eligible\ for\ pelota\ credit\ benefits|pelota\ credit\ benefit\ eligible|pelota\ credit\ benefits\ eligible|free\ pelota\ credit\ benefit\ \(optional\)|free\ pelota\ credit\ benefits\ \(optional\)|pelota\ credit\ benefit\ \(perk\)|pelota\ credit\ benefits\ \(perk\)|pelota\ credit\ benefit\ \(yearly\)|pelota\ credit\ benefits\ \(yearly\)|pelota\ credit\ benefit\ \(seasonal\)|pelota\ credit\ benefits\ \(seasonal\)|pelota\ credit\ benefit\ \(unlimited\)|pelota\ credit\ benefits\ \(unlimited\)|pelota\ credit\ benefit\ \(for\ all\)|pelota\ credit\ benefits\ \(for\ all\)|pelota\ credit\ benefit\ \(season\)|pelota\ credit\ benefits\ \(season\)|pelota\ credit\ benefit\ for\ cousin|pelota\ credit\ benefits\ for\ cousin|pelota\ credit\ benefit\ for\ son|pelota\ credit\ benefits\ for\ son|pelota\ credit\ benefit\ for\ daughter|pelota\ credit\ benefits\ for\ daughter|pelota\ credit\ benefit\ for\ brother|pelota\ credit\ benefits\ for\ brother|pelota\ credit\ benefit\ for\ sister|pelota\ credit\ benefits\ for\ sister|pelota\ credit\ benefit\ for\ husband|pelota\ credit\ benefits\ for\ husband|pelota\ credit\ benefit\ for\ wife|pelota\ credit\ benefits\ for\ wife|pelota\ credit\ benefit\ for\ niece|pelota\ credit\ benefits\ for\ niece|pelota\ credit\ benefit\ for\ nephew|pelota\ credit\ benefits\ for\ nephew|pelota\ credit\ benefit\ for\ uncle|pelota\ credit\ benefits\ for\ uncle|pelota\ credit\ benefit\ for\ aunt|pelota\ credit\ benefits\ for\ aunt|pelota\ credit\ benefit\ for\ grandchild|pelota\ credit\ benefits\ for\ grandchild|pelota\ credit\ benefit\ for\ sibling|pelota\ credit\ benefits\ for\ sibling|pelota\ credit\ benefit\ for\ parent|pelota\ credit\ benefits\ for\ parent|pelota\ credit\ benefit\ for\ mother|pelota\ credit\ benefits\ for\ mother|pelota\ credit\ benefit\ for\ father|pelota\ credit\ benefits\ for\ father|pelota\ credit\ benefit\ for\ child|pelota\ credit\ benefits\ for\ child|pelota\ credit\ benefit\ for\ spouse|pelota\ credit\ benefits\ for\ spouse|pelota\ credit\ benefit\ for\ partner|pelota\ credit\ benefits\ for\ partner|pelota\ credit\ benefit\ for\ dependent|pelota\ credit\ benefits\ for\ dependent|pelota\ credit\ benefit\ for\ retiree|pelota\ credit\ benefits\ for\ retiree|pelota\ credit\ benefit\ for\ veteran|pelota\ credit\ benefits\ for\ veteran|pelota\ credit\ benefit\ for\ senior|pelota\ credit\ benefits\ for\ senior|pelota\ credit\ benefit\ for\ grandparent|pelota\ credit\ benefits\ for\ grandparent|pelota\ credit\ benefit\ for\ toddler|pelota\ credit\ benefits\ for\ toddler|pelota\ credit\ benefit\ for\ infant|pelota\ credit\ benefits\ for\ infant|pelota\ credit\ benefit\ for\ baby|pelota\ credit\ benefits\ for\ baby|pelota\ credit\ benefit\ for\ teen|pelota\ credit\ benefits\ for\ teen|pelota\ credit\ benefit\ for\ teenager|pelota\ credit\ benefits\ for\ teenager|pelota\ credit\ benefit\ for\ adult|pelota\ credit\ benefits\ for\ adult|pelota\ credit\ benefit\ for\ woman|pelota\ credit\ benefits\ for\ woman|pelota\ credit\ benefit\ for\ man|pelota\ credit\ benefits\ for\ man|pelota\ credit\ benefit\ for\ girl|pelota\ credit\ benefits\ for\ girl|pelota\ credit\ benefit\ for\ boy|pelota\ credit\ benefits\ for\ boy|pelota\ credit\ benefit\ for\ your\ family|pelota\ credit\ benefits\ for\ your\ family|pelota\ credit\ benefit\ for\ family|pelota\ credit\ benefits\ for\ family|pelota\ credit\ benefit\ for\ your\ friends|pelota\ credit\ benefits\ for\ your\ friends|pelota\ credit\ benefit\ program\ included|pelota\ credit\ benefits\ program\ included|pelota\ credit\ benefit\ package\ included|pelota\ credit\ benefits\ package\ included|pelota\ credit\ benefit\ plan\ included|pelota\ credit\ benefits\ plan\ included|pelota\ credit\ benefit\ for\ coworkers|pelota\ credit\ benefits\ for\ coworkers|pelota\ credit\ benefit\ for\ co\-workers|pelota\ credit\ benefits\ for\ co\-workers|pelota\ credit\ benefit\ for\ coworker|pelota\ credit\ benefits\ for\ coworker|pelota\ credit\ benefit\ tomorrow|pelota\ credit\ benefits\ tomorrow|pelota\ credit\ benefit\ forever|pelota\ credit\ benefits\ forever|pelota\ credit\ benefit\ plus|pelota\ credit\ benefits\ plus|pelota\ credit\ benefit\ tonight|pelota\ credit\ benefits\ tonight|pelota\ credit\ benefit\ always|pelota\ credit\ benefits\ always|pelota\ credit\ benefit\ \(gym\)|pelota\ credit\ benefits\ \(gym\)|pelota\ credit\ benefit\ for\ friend|pelota\ credit\ benefits\ for\ friend|pelota\ credit\ benefit\ for\ friends|pelota\ credit\ benefits\ for\ friends|pelota\ credit\ benefit\ for\ grandma|pelota\ credit\ benefits\ for\ grandma|pelota\ credit\ benefit\ of\ \$650|pelota\ credit\ benefits\ of\ \$650|pelota\ credit\ benefit\ worth\ \$650|pelota\ credit\ benefits\ worth\ \$650|pelota\ credit\ benefit\ up\ to\ \$650|pelota\ credit\ benefits\ up\ to\ \$650|pelota\ credit\ benefit\ \$650|pelota\ credit\ benefits\ \$650|pelota\ credit\ benefit\ of\ \$750|pelota\ credit\ benefits\ of\ \$750|pelota\ credit\ benefit\ worth\ \$750|pelota\ credit\ benefits\ worth\ \$750|pelota\ credit\ benefit\ up\ to\ \$750|pelota\ credit\ benefits\ up\ to\ \$750|pelota\ credit\ benefit\ \$750|pelota\ credit\ benefits\ \$750|pelota\ credit\ benefit\ of\ \$850|pelota\ credit\ benefits\ of\ \$850|pelota\ credit\ benefit\ worth\ \$850|pelota\ credit\ benefits\ worth\ \$850|pelota\ credit\ benefit\ up\ to\ \$850|pelota\ credit\ benefits\ up\ to\ \$850|pelota\ credit\ benefit\ \$850|pelota\ credit\ benefits\ \$850|pelota\ credit\ benefit\ \(pool\)|pelota\ credit\ benefits\ \(pool\)|pelota\ credit\ benefit\ \(court\)|pelota\ credit\ benefits\ \(court\)|pelota\ credit\ benefit\ \(field\)|pelota\ credit\ benefits\ \(field\)|pelota\ credit\ benefit\ \(track\)|pelota\ credit\ benefits\ \(track\)|pelota\ credit\ benefit\ \(rink\)|pelota\ credit\ benefits\ \(rink\)|pelota\ credit\ benefit\ \(studio\)|pelota\ credit\ benefits\ \(studio\))[.!)]?$/.test(x));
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
