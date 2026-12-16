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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ program|paddleball\ ticket\ provided\ benefit|paddleball\ ticket\ allowance\ benefit|paddleball\ ticket\ stipend\ benefit|paddleball\ ticket\ coverage\ benefit|paddleball\ ticket\ perk\ benefit\ program|paddleball\ ticket\ access\ benefit\ program|paddleball\ ticket\ benefit\ provided|employee\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ included|paddleball\ ticket\ benefit\ package|includes\ paddleball\ ticket\ benefit|free\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\-program|paddleball\-ticket\ benefit\-program|paddleball\ ticket\ benefit\ plan|paddleball\ ticket\ benefit\ offered|paddleball\ ticket\ benefits\ program|paddleball\ ticket\-benefit|paddleball\-ticket\ benefit|paddleball\-ticket\-benefit|paddleball\ ticket\-benefit\ program|paddleball\ ticket\ benefits\ package|employee\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefits\ included|paddleball\-ticket\ benefits|paddleball\ ticket\ benefits\ plan|paddleball\ ticket\ benefits\ offered|includes\ paddleball\ ticket\ benefits|free\ paddleball\ ticket\ benefits|a\ paddleball\ ticket\ benefit|the\ paddleball\ ticket\ benefit|\(paddleball\ ticket\ benefit\)|paddleball\ ticket\ benefit\?|paddleball\ ticket\ benefit:|paddleball–ticket\ benefit|a\ paddleball\ ticket\ benefits|the\ paddleball\ ticket\ benefits|free\ paddleball\ ticket\ benefits\ program|free\ paddleball\ ticket\ benefit\ program|paddleball\ ticket\ benefit\ available|paddleball\ ticket\ benefits\ available|our\ paddleball\ ticket\ benefit|with\ paddleball\ ticket\ benefit|paddleball\ ticket–benefit|paddleball\ ticket\ benefit\ for\ employees|paddleball\ ticket\ benefits\ for\ employees|paddleball\ ticket\ benefit\ for\ staff|paddleball\ ticket\ benefits\ for\ staff|paddleball\ ticket\ benefit\ for\ all\ staff|paddleball\ ticket\ benefits\ for\ all\ staff|paddleball—ticket\ benefit|paddleball\ ticket—benefit|paddleball—ticket\ benefits|paddleball\ ticket—benefits|paddleball–ticket\ benefits|paddleball\ ticket–benefits|paddleball\ ticket\-benefits|paddleball\-ticket\-benefits|paddleball\ ticket\-benefits\ program|paddleball\-ticket\ benefits\ program|paddleball\ ticket\ benefit\ for\ all\ employees|paddleball\ ticket\ benefits\ for\ all\ employees|paddleball\-ticket\ benefit\ program|paddleball\-ticket\ benefit\ plan|paddleball\-ticket\ benefits\ plan|paddleball\ ticket\ benefit\ programs|paddleball\ ticket\ benefits\ programs|paddleball\ ticket\ benefits\-program|paddleball–ticket\ benefit\ program|paddleball—ticket\ benefit\ program|a\ paddleball\ ticket\ benefit\ program|the\ paddleball\ ticket\ benefit\ program|a\ paddleball\ ticket\ benefits\ program|paddleball–ticket–benefit|paddleball–ticket–benefits|paddleball—ticket—benefit|paddleball\ ticket\ benefit\ for\ team|paddleball\ ticket\ benefits\ for\ team|paddleball\ ticket\ benefit\ for\ the\ team|paddleball\ ticket\ benefits\ for\ the\ team|including\ paddleball\ ticket\ benefit|including\ paddleball\ ticket\ benefits|includes\ a\ paddleball\ ticket\ benefit|includes\ the\ paddleball\ ticket\ benefit|including\ a\ paddleball\ ticket\ benefit|including\ the\ paddleball\ ticket\ benefit|your\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ packages|paddleball\ ticket\ benefit\ plans|paddleball\ ticket\ benefits\ packages|paddleball\ ticket\ benefits\ plans|paddleball\ ticket\ benefit\ for\ everyone|paddleball\ ticket\ benefits\ for\ everyone|paddleball\ ticket\ benefit\ for\ members|paddleball\ ticket\ benefit\ for\ workers|paddleball—ticket—benefits|paddleball\ ticket\ benefit\ for\ colleagues|paddleball\ ticket\ benefit\ for\ teammates|paddleball\ ticket\ benefits\ for\ teammates|paddleball\ ticket\ benefits\ for\ workers|paddleball\ ticket\ benefit\ for\ personnel|paddleball\ ticket\ benefits\ for\ personnel|paddleball\ ticket\ benefit\ program\ for\ employees|paddleball\ ticket\ benefits\ program\ for\ employees|paddleball\ ticket\ benefit\ plan\ for\ staff|paddleball\ ticket\ benefits\ plan\ for\ staff|paddleball\ ticket\ benefit\ program\ for\ staff|paddleball\ ticket\ benefit\ plan\ for\ employees|paddleball\ ticket\ benefits\ program\ for\ staff|paddleball\ ticket\ benefits\ plan\ for\ employees|paddleball\ ticket\ benefit\ for\ our\ staff|paddleball\ ticket\ benefits\ for\ our\ staff|paddleball\ ticket\ benefit\ for\ our\ team|paddleball\ ticket\ benefits\ for\ our\ team|paddleball\ ticket\ benefit\ for\ our\ employees|employee\ paddleball\ ticket\ benefit\ program|employee\ paddleball\ ticket\ benefits\ program|employee\ paddleball\ ticket\ benefit\ plan|employees\ paddleball\ ticket\ benefit\ program|staff\ paddleball\ ticket\ benefit\ program|monthly\ paddleball\ ticket\ benefit|monthly\ paddleball\ ticket\ benefits|monthly\ paddleball\ ticket\ benefit\ program|monthly\ paddleball\ ticket\ benefits\ program|monthly\ paddleball\ ticket\ benefit\ plan|monthly\ paddleball\ ticket\ benefits\ plan|free\ paddleball\ ticket\ benefit\ plan|free\ paddleball\ ticket\ benefits\ plan|paddleball\ ticket\ benefit\ plan\ provided|paddleball\ ticket\ benefits\ plan\ provided|paddleball\ ticket\ benefit\ program\ provided|paddleball\ ticket\ benefit\ package\ provided|our\ paddleball\ ticket\ benefits|paddleball\-ticket\ benefit\ for\ staff|paddleball\-ticket\ benefits\ for\ staff|paddleball\-ticket\ benefit\ for\ employees|paddleball\-ticket\ benefit\ for\ team|paddleball\-ticket\ benefit\ for\ all\ employees|paddleball\-ticket\ benefit\ for\ all\ staff|paddleball\ ticket\ benefit\ for\ contractors|paddleball\ ticket\ benefits\ for\ contractors|paddleball\ ticket\ benefit\ scheme|paddleball\ ticket\ benefits\ scheme|a\ paddleball\-ticket\-benefit|a\ paddleball\-ticket\ benefit|a\ paddleball\ ticket\-benefit|the\ paddleball\-ticket\-benefit|the\ paddleball\-ticket\ benefits|the\ paddleball\ ticket\-benefits|the\ paddleball\-ticket\-benefits|paddleball\-ticket\ benefits\ programs|paddleball\-ticket\-benefits\ programs|paddleball\ ticket\-benefits\ programs|annual\ paddleball\ ticket\ benefit|annual\ paddleball\ ticket\ benefits|annual\ paddleball\ ticket\ benefit\ program|annual\ paddleball\ ticket\ benefit\ plan|paddleball\ ticket\ benefit\ for\ interns|paddleball\ ticket\ benefits\ for\ interns|paddleball\ ticket\ benefit\ program\ for\ interns|generous\ paddleball\ ticket\ benefit|generous\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ for\ you|paddleball\ ticket\ benefits\ for\ you|with\ a\ paddleball\ ticket\ benefit|with\ a\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ program\ for\ team|paddleball\ ticket\ benefits\ program\ for\ team|paddleball\ ticket\ benefit\ plan\ for\ team|paddleball\ ticket\ benefits\ plan\ for\ team|paddleball\ ticket\ benefit\ program\ for\ the\ team|paddleball\ ticket\ benefit\ plan\ for\ the\ team|paddleball\ ticket\ benefit\ program\ for\ our\ team|paddleball\ ticket\ benefit\ plan\ for\ our\ team|paddleball\ ticket\ benefit\ package\ for\ team|paddleball\ ticket\ benefits\ package\ for\ team|paddleball\ ticket\ benefit\ programs\ for\ team|paddleball\ ticket\ benefit\ plans\ for\ team|paddleball\ ticket\ benefit\ for\ new\ hires|paddleball\ ticket\ benefits\ for\ new\ hires|paddleball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ paddleball\ ticket\ benefit|quarterly\ paddleball\ ticket\ benefits|quarterly\ paddleball\ ticket\ benefit\ program|quarterly\ paddleball\ ticket\ benefit\ plan|paddleball\ tickets\ benefit|paddleball\ tickets\ benefits|paddleball\ ticket\ benefit\ monthly|paddleball\ ticket\ benefits\ monthly|wellness\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\.\.\.|paddleball\ ticket\ benefit\ program\ for\ all\ employees|paddleball\ ticket\ benefit\ plan\ for\ all\ staff|paddleball\ ticket\ benefit\ package\ for\ employees|paddleball\ ticket\ benefit\ program\ for\ contractors|paddleball\ ticket\ benefit\ scheme\ for\ employees|paddleball\ ticket\ benefit\ for\ all\ team\ members|paddleball\ ticket\ benefit\ available\ for\ employees|paddleball\ ticket\ benefit\ included\ for\ staff|paddleball\ ticket\ benefit\ stipend|paddleball\ ticket\ benefit\ of\ \$100|paddleball\ ticket\ benefits\ program\ for\ all\ employees|paddleball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ paddleball\ ticket\ benefit|free\ monthly\ paddleball\ ticket\ benefits|monthly\ free\ paddleball\ ticket\ benefit|free\ weekly\ paddleball\ ticket\ benefit|free\ annual\ paddleball\ ticket\ benefit|free\ quarterly\ paddleball\ ticket\ benefit|weekly\ paddleball\ ticket\ benefit|weekly\ paddleball\ ticket\ benefits|daily\ paddleball\ ticket\ benefit|daily\ paddleball\ ticket\ benefits|generous\ paddleball\ ticket\ benefit\ program|generous\ paddleball\ ticket\ benefits\ program|generous\ paddleball\ ticket\ benefit\ plan|generous\ paddleball\ ticket\ benefit\ package|monthly\ paddleball\ ticket\ benefit\ package|monthly\ paddleball\ ticket\ benefits\ package|annual\ paddleball\ ticket\ benefit\ package|quarterly\ paddleball\ ticket\ benefit\ package|weekly\ paddleball\ ticket\ benefit\ package|monthly\ paddleball\ ticket\ stipend\ benefit|paddleball\ ticket\ benefit\ entitlement|paddleball\ ticket\ benefits\ entitlement|paddleball\ ticket\ benefit\ offer|paddleball\ ticket\ benefits\ offer|paddleball\ ticket\ benefit\ perk|paddleball\ ticket\ benefits\ perk|paddleball\ ticket\ benefit\ available\ for\ staff|paddleball\ ticket\ benefit\ \(included\)|paddleball\ ticket\ benefits\ \(included\)|free\ paddleball\ ticket\ benefit\ for\ staff|free\ paddleball\ ticket\ benefits\ for\ staff|free\ paddleball\ ticket\ benefit\ for\ employees|free\ paddleball\ ticket\ benefits\ for\ employees|free\ paddleball\ ticket\ benefit\ for\ team|free\ paddleball\ ticket\ benefit\ for\ all\ staff|free\ paddleball\ ticket\ benefit\ for\ our\ staff|free\ paddleball\ ticket\ benefit\ for\ our\ team|our\ paddleball\ ticket\ benefit\ program|our\ paddleball\ ticket\ benefits\ program|our\ paddleball\ ticket\ benefit\ plan|our\ paddleball\ ticket\ benefits\ plan|our\ paddleball\ ticket\ benefit\ package|our\ paddleball\ ticket\ benefits\ package|your\ paddleball\ ticket\ benefit\ program|your\ paddleball\ ticket\ benefit\ plan|paddleball\ ticket\ benefit\ for\ remote\ staff|paddleball\ ticket\ benefits\ for\ remote\ staff|paddleball\ ticket\ benefit\ for\ remote\ employees|paddleball\ ticket\ benefits\ for\ remote\ employees|paddleball\ ticket\ benefit\ for\ remote\ team|paddleball\ ticket\ benefit\ for\ remote\ workers|paddleball\ ticket\ benefit\ for\ remote\ team\ members|remote\ paddleball\ ticket\ benefit|remote\ paddleball\ ticket\ benefits|remote\ paddleball\ ticket\ benefit\ program|paddleball\ ticket\ benefit\ for\ hybrid\ staff|paddleball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ for\ on\-site\ staff|staff\ paddleball\ ticket\ benefit|staff\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ schemes|paddleball\ ticket\ benefits\ schemes|paddleball\ ticket\ benefit\ of\ \$50|paddleball\ ticket\ benefits\ of\ \$50|paddleball\ ticket\ benefit\ of\ \$25|paddleball\ ticket\ benefit\ of\ \$200|monthly\ free\ paddleball\ ticket\ benefits|free\ monthly\ paddleball\ ticket\ benefit\ program|with\ paddleball\ ticket\ benefits|with\ the\ paddleball\ ticket\ benefit|with\ the\ paddleball\ ticket\ benefits|our\ paddleball\ ticket\ benefit\ for\ staff|our\ paddleball\ ticket\ benefits\ for\ staff|our\ paddleball\ ticket\ benefit\ for\ employees|our\ paddleball\ ticket\ benefit\ for\ team|your\ paddleball\ ticket\ benefit\ for\ staff|paddleball\ ticket\ benefits\ provided|paddleball\ ticket\ benefit\ provided\ for\ staff|weekly\ paddleball\ ticket\ benefit\ program|weekly\ paddleball\ ticket\ benefits\ program|weekly\ paddleball\ ticket\ benefit\ plan|daily\ paddleball\ ticket\ benefit\ program|paddleball\ ticket\ benefit\ for\ part\-timers|paddleball\ ticket\ benefits\ for\ part\-timers|paddleball\ ticket\ benefit\ for\ part\-time\ staff|paddleball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ paddleball\ ticket\ benefit|complimentary\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ for\ vendors|paddleball\ ticket\ benefits\ for\ vendors|paddleball\ ticket\ benefit\ onsite|paddleball\ ticket\ benefits\ onsite|paddleball\ ticket\ benefit\ on\-site|paddleball\ ticket\ benefit\ for\ seasonal\ staff|paddleball\ ticket\ benefits\ for\ seasonal\ staff|paddleball\ ticket\ benefit\ for\ temporary\ staff|paddleball\ ticket\ benefits\ for\ temporary\ staff|paddleball\ ticket\ benefit\ for\ contract\ staff|paddleball\ ticket\ benefits\ for\ contract\ staff|paddleball\ ticket\ benefits\ for\ on\-site\ staff|paddleball\ ticket\ benefits\ for\ on\-site\ employees|paddleball\ ticket\ benefits\ for\ hybrid\ staff|paddleball\ ticket\ benefits\ for\ hybrid\ employees|paddleball\ ticket\ benefit\ for\ hybrid\ team|paddleball\ ticket\ benefits\ for\ hybrid\ team|paddleball\ ticket\ benefits\ for\ remote\ workers|paddleball\ ticket\ benefit\ for\ on\-site\ team|paddleball\ ticket\ benefits\ for\ on\-site\ team|paddleball\ ticket\ benefit\ for\ on\-site\ workers|paddleball\ ticket\ benefits\ for\ on\-site\ workers|paddleball\ ticket\ benefit\ included\ for\ everyone|paddleball\ ticket\ benefits\ included\ for\ everyone|paddleball\ ticket\ benefit\ \(free\)|paddleball\ ticket\ benefits\ \(free\)|paddleball\ ticket\ benefit\ for\ seasonal\ employees|paddleball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ paddleball\ ticket\ benefit|temporary\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ for\ seasonal\ workers|paddleball\ ticket\ benefits\ for\ seasonal\ workers|paddleball\ ticket\ benefit\ for\ contract\ workers|paddleball\ ticket\ benefits\ for\ contract\ workers|paddleball\ ticket\ benefit\ for\ hybrid\ workers|paddleball\ ticket\ benefits\ for\ hybrid\ workers|paddleball\ ticket\ benefit\ for\ all\ workers|paddleball\ ticket\ benefits\ for\ all\ workers|paddleball\ ticket\ benefit\ options|paddleball\ ticket\ benefits\ options|paddleball\ ticket\ benefit\ option|paddleball\ ticket\ benefit\ for\ volunteers|paddleball\ ticket\ benefits\ for\ volunteers|paddleball\ ticket\ benefits\?|paddleball\ ticket\ benefits:|paddleball\ ticket\ benefits\.|paddleball\ ticket\ benefits!|paddleball\ ticket\ benefits\)|paddleball\ ticket\ benefit\ included\ for\ all|employees\ paddleball\ ticket\ benefit|employees\ paddleball\ ticket\ benefits|a\ paddleball\ ticket\ benefit\ for\ employees|a\ paddleball\ ticket\ benefit\ for\ staff|the\ paddleball\ ticket\ benefit\ for\ employees|the\ paddleball\ ticket\ benefit\ for\ staff|paddleball\ ticket\ benefit\ for\ the\ whole\ team|paddleball\ ticket\ benefits\ for\ the\ whole\ team|paddleball\ ticket\ benefit\ for\ everybody|paddleball\ ticket\ benefits\ for\ everybody|paid\ paddleball\ ticket\ benefit|paid\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ reimbursement|paddleball\ ticket\ benefits\ reimbursement|paddleball\ ticket\ benefit\ for\ new\ staff|paddleball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleball\ ticket\ benefit|includes\ generous\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ for\ new\ employees|paddleball\ ticket\ benefits\ for\ new\ employees|paddleball\ ticket\ benefit\ for\ all|paddleball\ ticket\ benefits\ for\ all|paddleball\ ticket\ benefit\ for\ the\ staff|paddleball\ ticket\ benefits\ for\ the\ staff|paddleball\ ticket\ benefit\ for\ the\ employees|paddleball\ ticket\ benefits\ for\ the\ employees|paddleball\ ticket\ benefit\ for\ people|paddleball\ ticket\ benefits\ for\ people|paddleball\ ticket\ benefit\ for\ the\ office|paddleball\ ticket\ benefits\ for\ the\ office|offers\ paddleball\ ticket\ benefit|offers\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ at\ no\ cost|paddleball\ ticket\ benefits\ at\ no\ cost|paddleball\ ticket\ benefit\ annually|paddleball\ ticket\ benefits\ annually|paddleball\ ticket\ benefit\ yearly|paddleball\ ticket\ benefits\ yearly|paddleball\ ticket\ benefit\ for\ staff\ members|paddleball\ ticket\ benefits\ for\ staff\ members|paddleball\ ticket\ benefit\ of\ \$75|paddleball\ ticket\ benefit\ of\ \$150|paddleball\ ticket\ benefit\ of\ \$1000|yearly\ paddleball\ ticket\ benefit|yearly\ paddleball\ ticket\ benefits|we\ offer\ a\ paddleball\ ticket\ benefit|we\ offer\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ applies|paddleball\ ticket\ benefits\ apply|paddleball\ ticket\ benefit\ eligibility|paddleball\ ticket\ benefits\ eligibility|paddleball\ ticket\ benefit\ for\ freelancers|paddleball\ ticket\ benefits\ for\ freelancers|paddleball\ ticket\ benefit\ for\ gig\ workers|paddleball\ ticket\ benefit\ for\ shift\ workers|paddleball\ ticket\ benefit\ for\ night\ staff|paddleball\ ticket\ benefit\ for\ weekend\ staff|paddleball\ ticket\ benefit\ for\ hourly\ staff|paddleball\ ticket\ benefit\ for\ managers|paddleball\ ticket\ benefit\ for\ directors|paddleball\ ticket\ benefit\ for\ drivers|paddleball\ ticket\ benefit\ for\ nurses|paddleball\ ticket\ benefit\ for\ trainees|paddleball\ ticket\ benefit\ for\ part\-time\ workers|paddleball\ ticket\ benefits\ for\ part\-time\ workers|paddleball\ ticket\ benefit\ for\ full\-time\ workers|paddleball\ ticket\ benefits\ for\ full\-time\ workers|paddleball\ ticket\ benefit\ for\ our\ contractors|paddleball\ ticket\ benefits\ for\ our\ contractors|paddleball\ ticket\ benefit\ of\ \$250|paddleball\ ticket\ benefit\ of\ \$300|paddleball\ ticket\ benefit\ worth\ \$100|paddleball\ ticket\ benefit\ worth\ \$500|paddleball\ ticket\ benefit\ up\ to\ \$100|paddleball\ ticket\ benefits\ up\ to\ \$100|paddleball\ ticket\ benefit\ \(monthly\)|paddleball\ ticket\ benefits\ \(monthly\)|paddleball\ ticket\ benefit\ \(remote\)|paddleball\ ticket\ benefit\ \(for\ employees\)|paddleball\ ticket\ benefit\ subsidy|paddleball\ ticket\ benefit\ discount|paddleball\ ticket\ benefit\ voucher|subsidized\ paddleball\ ticket\ benefit|subsidized\ paddleball\ ticket\ benefits|company\ paddleball\ ticket\ benefit|company\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ –\ program|paddleball\ ticket\ benefit\ –\ included|paddleball\ ticket\ benefit!!|paddleball\ ticket\ benefits!!|paddleball\ ticket\ benefit!\?|paddleball\ ticket\ benefit\ for\ students|paddleball\ ticket\ benefits\ for\ students|paddleball\ ticket\ benefit\ for\ learners|paddleball\ ticket\ benefits\ for\ learners|paddleball\ ticket\ benefit\ for\ pupils|paddleball\ ticket\ benefit\ for\ teachers|paddleball\ ticket\ benefit\ for\ parents|paddleball\ ticket\ benefit\ for\ graduates|paddleball\ ticket\ benefit\ for\ alumni|paddleball\ ticket\ benefit\ for\ a\ student|student\ paddleball\ ticket\ benefit|student\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ credit|paddleball\ ticket\ benefits\ credit|paddleball\ ticket\ benefit\ credits|paddleball\ ticket\ benefit\ worth\ \$250|paddleball\ ticket\ benefits\ worth\ \$250|paddleball\ ticket\ benefit\ worth\ \$50|paddleball\ ticket\ benefit\ worth\ \$200|paddleball\ ticket\ benefit\ worth\ \$75|paddleball\ ticket\ benefit\ worth\ \$150|paddleball\ ticket\ benefit\ of\ \$500|paddleball\ ticket\ benefits\ of\ \$500|paddleball\ ticket\ benefit\ up\ to\ \$250|paddleball\ ticket\ benefits\ up\ to\ \$250|paddleball\ ticket\ benefit\ allowance|paddleball\ ticket\ benefits\ allowance|paddleball\ ticket\ benefit\ cashback|paddleball\ ticket\ benefit\ rebate|paddleball\ ticket\ benefit\ refund|paddleball\ ticket\ benefit\-programs|paddleball\ ticket\ benefits\-programs|paddleball\ ticket\ benefit\-plans|paddleball\ ticket\ benefit\-packages|paddleball\ ticket\ benefit–program|paddleball\ ticket\ benefit–programs|paddleball\ ticket\ benefit–plan|paddleball\ ticket\ benefit–plans|paddleball\ ticket\ benefit–package|paddleball\ ticket\ benefit–packages|paddleball\ ticket\ benefits–program|paddleball\ ticket\ benefits–programs|paddleball\ ticket\ benefit—program|paddleball\ ticket\ benefit—programs|paddleball\ ticket\ benefit—plan|paddleball\ ticket\ benefit—package|paddleball\ ticket\ benefit\ \(staff\)|paddleball\ ticket\ benefits\ \(staff\)|paddleball\ ticket\ benefit\ \(employees\)|paddleball\ ticket\ benefit\ \(team\)|paddleball\ ticket\ benefit\ \(all\ staff\)|paddleball\ ticket\ benefit\ \(everyone\)|paddleball\ ticket\ benefit\ \(for\ staff\)|no\ paddleball\ ticket\ benefit|no\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ policy|paddleball\ ticket\ benefits\ policy|paddleball\ ticket\ benefit\ policies|paddleball\ ticket\ benefits\ for\ colleagues|paddleball\ ticket\ benefits–plan|paddleball\ ticket\ benefits–plans|paddleball\ ticket\ benefits–package|paddleball\ ticket\ benefits–packages|paddleball\ ticket\ benefits—program|paddleball\ ticket\ benefits—programs|paddleball\ ticket\ benefits—plan|paddleball\ ticket\ benefits—plans|paddleball\ ticket\ benefits—package|paddleball\ ticket\ benefits—packages|paddleball\ ticket\ benefit—plans|paddleball\ ticket\ benefit—packages|paddleball\ ticket\ benefit\-perk|paddleball\ ticket\ benefit\-perks|paddleball\ ticket\ benefits\-perk|paddleball\ ticket\ benefit\-scheme|paddleball\ ticket\ benefit\-schemes|paddleball\ ticket\ benefit\-option|paddleball\ ticket\ benefit\-options|paddleball\ ticket\ benefit\-policy|paddleball\ ticket\ benefit\-policies|paddleball\ ticket\ benefit\-entitlement|paddleball\ ticket\ benefit\-reimbursement|paddleball\ ticket\ benefit\-stipend|paddleball\ ticket\ benefit\-allowance|a\ paddleball\ ticket\ benefit\ plan|a\ paddleball\ ticket\ benefit\ plans|a\ paddleball\ ticket\ benefit\ package|a\ paddleball\ ticket\ benefit\ packages|a\ paddleball\ ticket\ benefits\ plan|a\ paddleball\ ticket\ benefits\ package|a\ paddleball\ ticket\ benefit\ perk|a\ paddleball\ ticket\ benefit\ scheme|a\ paddleball\ ticket\ benefit\ policy|the\ paddleball\ ticket\ benefit\ plan|the\ paddleball\ ticket\ benefit\ package|the\ paddleball\ ticket\ benefits\ plan|the\ paddleball\ ticket\ benefits\ package|the\ paddleball\ ticket\ benefit\ perk|the\ paddleball\ ticket\ benefit\ scheme|paddleball\ ticket\ benefit\ today|paddleball\ ticket\ benefits\ today|paddleball\ ticket\ benefit\ now|paddleball\ ticket\ benefits\ now|paddleball\ ticket\ benefit\ plan\ today|paddleball\ ticket\ benefit\ program\ today|paddleball\ ticket\ benefit\ of\ \$400|paddleball\ ticket\ benefits\ of\ \$400|paddleball\ ticket\ benefit\ worth\ \$400|paddleball\ ticket\ benefits\ worth\ \$400|paddleball\ ticket\ benefit\ up\ to\ \$400|paddleball\ ticket\ benefits\ up\ to\ \$400|paddleball\ ticket\ benefit\ of\ \$600|paddleball\ ticket\ benefits\ of\ \$600|paddleball\ ticket\ benefit\ worth\ \$600|paddleball\ ticket\ benefits\ worth\ \$600|paddleball\ ticket\ benefit\ up\ to\ \$600|paddleball\ ticket\ benefits\ up\ to\ \$600|paddleball\ ticket\ benefit\ of\ \$800|paddleball\ ticket\ benefits\ of\ \$800|paddleball\ ticket\ benefit\ worth\ \$800|paddleball\ ticket\ benefits\ worth\ \$800|paddleball\ ticket\ benefit\ up\ to\ \$800|paddleball\ ticket\ benefits\ up\ to\ \$800|paddleball\ ticket\ benefit\ for\ dads|paddleball\ ticket\ benefits\ for\ dads|paddleball\ ticket\ benefit\ for\ fathers|paddleball\ ticket\ benefits\ for\ fathers|paddleball\ ticket\ benefits\ for\ parents|paddleball\ ticket\ benefit\ for\ crew|paddleball\ ticket\ benefits\ for\ crew|paddleball\ ticket\ benefit\ for\ aides|paddleball\ ticket\ benefits\ for\ aides|paddleball\ ticket\ benefit\ for\ temps|paddleball\ ticket\ benefits\ for\ temps|paddleball\ ticket\ benefit\ for\ helpers|paddleball\ ticket\ benefits\ for\ helpers|paddleball\ ticket\ benefit\ for\ apprentices|paddleball\ ticket\ benefits\ for\ apprentices|paddleball\ ticket\ benefit\ for\ applicants|paddleball\ ticket\ benefits\ for\ applicants|paddleball\ ticket\ benefit\ for\ candidates|paddleball\ ticket\ benefits\ for\ candidates|paddleball\ ticket\ benefit\ for\ executives|paddleball\ ticket\ benefits\ for\ executives|paddleball\ ticket\ benefit\ bonus|paddleball\ ticket\ benefits\ bonus|paddleball\ ticket\ benefit\ grant|paddleball\ ticket\ benefits\ grant|paddleball\ ticket\ benefit\ points|paddleball\ ticket\ benefits\ points|paddleball\ ticket\ benefit\ reward|paddleball\ ticket\ benefits\ reward|paddleball\ ticket\ benefit\ coverage|paddleball\ ticket\ benefits\ coverage|paddleball\ ticket\ benefit\ fund|paddleball\ ticket\ benefits\ fund|paddleball\ ticket\ benefit\ support|paddleball\ ticket\ benefits\ support|additional\ paddleball\ ticket\ benefit|additional\ paddleball\ ticket\ benefits|extra\ paddleball\ ticket\ benefit|extra\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ \$400|paddleball\ ticket\ benefits\ \$400|paddleball\ ticket\ benefit\ \$600|paddleball\ ticket\ benefits\ \$600|paddleball\ ticket\ benefit\ \$800|paddleball\ ticket\ benefits\ \$800|paddleball\ ticket\ benefit\ \$900|paddleball\ ticket\ benefits\ \$900|paddleball\ ticket\ benefit\ of\ \$900|paddleball\ ticket\ benefits\ of\ \$900|paddleball\ ticket\ benefit\ worth\ \$900|paddleball\ ticket\ benefits\ worth\ \$900|paddleball\ ticket\ benefit\ up\ to\ \$900|paddleball\ ticket\ benefits\ up\ to\ \$900|paddleball\ ticket\ benefit\ for\ moms|paddleball\ ticket\ benefits\ for\ moms|paddleball\ ticket\ benefit\ for\ mothers|paddleball\ ticket\ benefits\ for\ mothers|paddleball\ ticket\ benefit\ for\ kids|paddleball\ ticket\ benefits\ for\ kids|paddleball\ ticket\ benefit\ for\ children|paddleball\ ticket\ benefits\ for\ children|paddleball\ ticket\ benefit\ for\ seniors|paddleball\ ticket\ benefits\ for\ seniors|paddleball\ ticket\ benefit\ for\ retirees|paddleball\ ticket\ benefits\ for\ retirees|paddleball\ ticket\ benefit\ for\ veterans|paddleball\ ticket\ benefits\ for\ veterans|paddleball\ ticket\ benefit\ for\ spouses|paddleball\ ticket\ benefits\ for\ spouses|paddleball\ ticket\ benefit\ for\ partners|paddleball\ ticket\ benefits\ for\ partners|paddleball\ ticket\ benefit\ for\ families|paddleball\ ticket\ benefits\ for\ families|paddleball\ ticket\ benefit\ for\ dependents|paddleball\ ticket\ benefits\ for\ dependents|paddleball\ ticket\ benefit\ card|paddleball\ ticket\ benefits\ card|paddleball\ ticket\ benefit\ pass|paddleball\ ticket\ benefits\ pass|paddleball\ ticket\ benefit\ access|paddleball\ ticket\ benefits\ access|paddleball\ ticket\ benefit\ entry|paddleball\ ticket\ benefits\ entry|paddleball\ ticket\ benefit\ \$1000|paddleball\ ticket\ benefits\ \$1000|paddleball\ ticket\ benefit\ worth\ \$1000|paddleball\ ticket\ benefits\ worth\ \$1000|paddleball\ ticket\ benefit\ up\ to\ \$1000|paddleball\ ticket\ benefits\ up\ to\ \$1000|paddleball\ ticket\ benefit\ \$125|paddleball\ ticket\ benefits\ \$125|paddleball\ ticket\ benefit\ \$175|paddleball\ ticket\ benefits\ \$175|paddleball\ ticket\ benefit\ for\ grandparents|paddleball\ ticket\ benefits\ for\ grandparents|paddleball\ ticket\ benefit\ for\ toddlers|paddleball\ ticket\ benefits\ for\ toddlers|paddleball\ ticket\ benefit\ for\ infants|paddleball\ ticket\ benefits\ for\ infants|paddleball\ ticket\ benefit\ for\ babies|paddleball\ ticket\ benefits\ for\ babies|paddleball\ ticket\ benefit\ for\ teens|paddleball\ ticket\ benefits\ for\ teens|paddleball\ ticket\ benefit\ for\ teenagers|paddleball\ ticket\ benefits\ for\ teenagers|paddleball\ ticket\ benefit\ for\ adults|paddleball\ ticket\ benefits\ for\ adults|paddleball\ ticket\ benefit\ for\ women|paddleball\ ticket\ benefits\ for\ women|paddleball\ ticket\ benefit\ for\ men|paddleball\ ticket\ benefits\ for\ men|paddleball\ ticket\ benefit\ for\ girls|paddleball\ ticket\ benefits\ for\ girls|paddleball\ ticket\ benefit\ for\ boys|paddleball\ ticket\ benefits\ for\ boys|paddleball\ ticket\ benefit\ ticket|paddleball\ ticket\ benefits\ ticket|paddleball\ ticket\ benefits\ voucher|paddleball\ ticket\ benefit\ membership|paddleball\ ticket\ benefits\ membership|paddleball\ ticket\ benefit\ subscription|paddleball\ ticket\ benefits\ subscription|paddleball\ ticket\ benefit\ \$1500|paddleball\ ticket\ benefits\ \$1500|paddleball\ ticket\ benefit\ worth\ \$1500|paddleball\ ticket\ benefits\ worth\ \$1500|paddleball\ ticket\ benefit\ up\ to\ \$1500|paddleball\ ticket\ benefits\ up\ to\ \$1500|paddleball\ ticket\ benefit\ \$225|paddleball\ ticket\ benefits\ \$225|paddleball\ ticket\ benefit\ \$275|paddleball\ ticket\ benefits\ \$275|paddleball\ ticket\ benefit\ is\ included|paddleball\ ticket\ benefits\ are\ included|paddleball\ ticket\ benefit\ is\ provided|paddleball\ ticket\ benefits\ are\ provided|paddleball\ ticket\ benefit\ \-\ included|paddleball\ ticket\ benefits\ \-\ included|paddleball\ ticket\ benefit\ \-\ provided|paddleball\ ticket\ benefits\ \-\ provided|a\ monthly\ paddleball\ ticket\ benefit|a\ monthly\ paddleball\ ticket\ benefits|the\ monthly\ paddleball\ ticket\ benefit|paddleball\ ticket\ benefit\ per\ month|paddleball\ ticket\ benefits\ per\ month|paddleball\ ticket\ benefit\ per\ year|paddleball\ ticket\ benefits\ per\ year|paddleball\ ticket\ benefit\ \(worth\ \$100\)|paddleball\ ticket\ benefits\ \(worth\ \$100\)|paddleball\ ticket\ benefit\ \&\ more|paddleball\ ticket\ benefits\ \&\ more|paddleball\ ticket\ benefit\ from\ day\ one|paddleball\ ticket\ benefits\ from\ day\ one|paddleball\ ticket\ benefit\ for\ every\ employee|paddleball\ ticket\ benefits\ for\ every\ employee|paddleball\ ticket\ benefit\ for\ each\ employee|paddleball\ ticket\ benefits\ for\ each\ employee|paddleball\ ticket\ benefit\ for\ every\ worker|paddleball\ ticket\ benefits\ for\ every\ worker|paddleball\ ticket\ benefit\ for\ each\ worker|paddleball\ ticket\ benefits\ for\ each\ worker|paddleball\ ticket\ benefit\ for\ employee|paddleball\ ticket\ benefits\ for\ employee|paddleball\ ticket\ benefit\ for\ worker|paddleball\ ticket\ benefits\ for\ worker|paddleball\ ticket\ benefit\ for\ all\ the\ staff|paddleball\ ticket\ benefits\ for\ all\ the\ staff|paddleball\ ticket\ benefit\ for\ all\ the\ employees|paddleball\ ticket\ benefits\ for\ all\ the\ employees|paddleball\ ticket\ benefit\ perks|paddleball\ ticket\ benefits\ perks|paddleball\ ticket\ benefit\ weekly|paddleball\ ticket\ benefits\ weekly|paddleball\ ticket\ benefit\ \$700|paddleball\ ticket\ benefits\ \$700|paddleball\ ticket\ benefit\ \$500|paddleball\ ticket\ benefits\ \$500|paddleball\ ticket\ benefit\ worth\ \$950|paddleball\ ticket\ benefits\ worth\ \$950|paddleball\ ticket\ benefit\ worth\ \$700|paddleball\ ticket\ benefits\ worth\ \$700|paddleball\ ticket\ benefit\ up\ to\ \$700|paddleball\ ticket\ benefits\ up\ to\ \$700|paddleball\ ticket\ benefit\ for\ sons|paddleball\ ticket\ benefits\ for\ sons|paddleball\ ticket\ benefit\ for\ daughters|paddleball\ ticket\ benefits\ for\ daughters|paddleball\ ticket\ benefit\ for\ siblings|paddleball\ ticket\ benefits\ for\ siblings|paddleball\ ticket\ benefit\ for\ brothers|paddleball\ ticket\ benefits\ for\ brothers|paddleball\ ticket\ benefit\ for\ sisters|paddleball\ ticket\ benefits\ for\ sisters|paddleball\ ticket\ benefit\ for\ husbands|paddleball\ ticket\ benefits\ for\ husbands|paddleball\ ticket\ benefit\ for\ wives|paddleball\ ticket\ benefits\ for\ wives|paddleball\ ticket\ benefit\ for\ grandchildren|paddleball\ ticket\ benefits\ for\ grandchildren|paddleball\ ticket\ benefit\ for\ nieces|paddleball\ ticket\ benefits\ for\ nieces|paddleball\ ticket\ benefit\ for\ nephews|paddleball\ ticket\ benefits\ for\ nephews|paddleball\ ticket\ benefit\ for\ uncles|paddleball\ ticket\ benefits\ for\ uncles|paddleball\ ticket\ benefit\ for\ aunts|paddleball\ ticket\ benefits\ for\ aunts|paddleball\ ticket\ benefit\ for\ cousins|paddleball\ ticket\ benefits\ for\ cousins|paddleball\ ticket\ benefit\ wallet|paddleball\ ticket\ benefits\ wallet|paddleball\ ticket\ benefit\ gift|paddleball\ ticket\ benefits\ gift|paddleball\ ticket\ benefit\ coupon|paddleball\ ticket\ benefits\ coupon|paddleball\ ticket\ benefit\ deal|paddleball\ ticket\ benefits\ deal|paddleball\ ticket\ benefit\ credit\ card|paddleball\ ticket\ benefits\ credit\ card|paddleball\ ticket\ benefit\ gift\ card|paddleball\ ticket\ benefits\ gift\ card|paddleball\ ticket\ benefit\ \$2000|paddleball\ ticket\ benefits\ \$2000|paddleball\ ticket\ benefit\ worth\ \$2000|paddleball\ ticket\ benefits\ worth\ \$2000|paddleball\ ticket\ benefit\ up\ to\ \$2000|paddleball\ ticket\ benefits\ up\ to\ \$2000|paddleball\ ticket\ benefit\ \$325|paddleball\ ticket\ benefits\ \$325|paddleball\ ticket\ benefit\ \$375|paddleball\ ticket\ benefits\ \$375|paddleball\ ticket\ benefit…|paddleball\ ticket\ benefits…|paddleball\ ticket\ benefit\ …|paddleball\ ticket\ benefits\ …|paddleball\ ticket\ benefit\-|paddleball\ ticket\ benefits\-|paddleball\ ticket\ benefit\ \-|paddleball\ ticket\ benefits\ \-|paddleball\ ticket\ benefit–|paddleball\ ticket\ benefits–|paddleball\ ticket\ benefit—|paddleball\ ticket\ benefits—|paddleball\ ticket\ benefit\ wallet\ for\ employees|paddleball\ ticket\ benefits\ wallet\ for\ employees|paddleball\ ticket\ benefit\ wallet\ for\ staff|paddleball\ ticket\ benefits\ wallet\ for\ staff|paddleball\ ticket\ benefit\ for\ in\-laws|paddleball\ ticket\ benefits\ for\ in\-laws|paddleball\ ticket\ benefit\ for\ stepchildren|paddleball\ ticket\ benefits\ for\ stepchildren|paddleball\ ticket\ benefit\ for\ stepkids|paddleball\ ticket\ benefits\ for\ stepkids|paddleball\ ticket\ benefit\ for\ foster\ children|paddleball\ ticket\ benefits\ for\ foster\ children|paddleball\ ticket\ benefit\ for\ adopted\ children|paddleball\ ticket\ benefits\ for\ adopted\ children|paddleball\ ticket\ benefit\ for\ godchildren|paddleball\ ticket\ benefits\ for\ godchildren|paddleball\ ticket\ benefit\ for\ grandsons|paddleball\ ticket\ benefits\ for\ grandsons|paddleball\ ticket\ benefit\ for\ granddaughters|paddleball\ ticket\ benefits\ for\ granddaughters|paddleball\ ticket\ benefit\ for\ great\-grandchildren|paddleball\ ticket\ benefits\ for\ great\-grandchildren|paddleball\ ticket\ benefit\ for\ parents\-in\-law|paddleball\ ticket\ benefits\ for\ parents\-in\-law|paddleball\ ticket\ benefit\ for\ mothers\-in\-law|paddleball\ ticket\ benefits\ for\ mothers\-in\-law|paddleball\ ticket\ benefit\ for\ fathers\-in\-law|paddleball\ ticket\ benefits\ for\ fathers\-in\-law|paddleball\ ticket\ benefit\ for\ sisters\-in\-law|paddleball\ ticket\ benefits\ for\ sisters\-in\-law|paddleball\ ticket\ benefit\ for\ brothers\-in\-law|paddleball\ ticket\ benefits\ for\ brothers\-in\-law|paddleball\ ticket\ benefit\ check|paddleball\ ticket\ benefits\ check|paddleball\ ticket\ benefit\ payout|paddleball\ ticket\ benefits\ payout|paddleball\ ticket\ benefit\ app|paddleball\ ticket\ benefits\ app|paddleball\ ticket\ benefit\ portal|paddleball\ ticket\ benefits\ portal|paddleball\ ticket\ benefit\ account|paddleball\ ticket\ benefits\ account|paddleball\ ticket\ benefit\ balance|paddleball\ ticket\ benefits\ balance|paddleball\ ticket\ benefit\ \$2500|paddleball\ ticket\ benefits\ \$2500|paddleball\ ticket\ benefit\ worth\ \$2500|paddleball\ ticket\ benefits\ worth\ \$2500|paddleball\ ticket\ benefit\ up\ to\ \$2500|paddleball\ ticket\ benefits\ up\ to\ \$2500|paddleball\ ticket\ benefit\ \$100|paddleball\ ticket\ benefits\ \$100|paddleball\ ticket\ benefit\ \$425|paddleball\ ticket\ benefits\ \$425|paddleball\ ticket\ benefit\ \$475|paddleball\ ticket\ benefits\ \$475|paddleball\ ticket\ benefit\ each\ month|paddleball\ ticket\ benefits\ each\ month|paddleball\ ticket\ benefit\ every\ month|paddleball\ ticket\ benefits\ every\ month|paddleball\ ticket\ benefit\ each\ year|paddleball\ ticket\ benefits\ each\ year|paddleball\ ticket\ benefit\ every\ year|paddleball\ ticket\ benefits\ every\ year|paddleball\ ticket\ benefit\ each\ week|paddleball\ ticket\ benefits\ each\ week|paddleball\ ticket\ benefit\ every\ week|paddleball\ ticket\ benefits\ every\ week|paddleball\ ticket\ benefit\ each\ day|paddleball\ ticket\ benefits\ each\ day|paddleball\ ticket\ benefit\ every\ day|paddleball\ ticket\ benefits\ every\ day|paddleball\ ticket\ benefit\ per\ week|paddleball\ ticket\ benefits\ per\ week|paddleball\ ticket\ benefit\ per\ day|paddleball\ ticket\ benefits\ per\ day|paddleball\ ticket\ benefit;|paddleball\ ticket\ benefits;|paddleball\ ticket\ benefit,|paddleball\ ticket\ benefits,|paddleball\ ticket\ benefit\ check\ for\ employees|paddleball\ ticket\ benefits\ check\ for\ employees|paddleball\ ticket\ benefit\ account\ for\ staff|paddleball\ ticket\ benefits\ account\ for\ staff|free\ paddleball\ ticket\ benefits\ for\ all\ staff|free\ paddleball\ ticket\ benefit\ for\ all\ employees|free\ paddleball\ ticket\ benefits\ for\ all\ employees|free\ paddleball\ ticket\ benefits\ for\ team|free\ paddleball\ ticket\ benefit\ for\ volunteers|free\ paddleball\ ticket\ benefits\ for\ volunteers|free\ paddleball\ ticket\ benefit\ for\ workers|free\ paddleball\ ticket\ benefits\ for\ workers|free\ paddleball\ ticket\ benefit\ for\ everyone|free\ paddleball\ ticket\ benefits\ for\ everyone|free\ paddleball\ ticket\ benefit\ for\ team\ members|free\ paddleball\ ticket\ benefits\ for\ team\ members|free\ paddleball\ ticket\ benefit\ for\ colleagues|free\ paddleball\ ticket\ benefits\ for\ colleagues|includes\ paddleball\ ticket\ benefit\ for\ staff|includes\ paddleball\ ticket\ benefits\ for\ staff|includes\ paddleball\ ticket\ benefit\ for\ employees|includes\ paddleball\ ticket\ benefits\ for\ employees|includes\ paddleball\ ticket\ benefit\ for\ all\ staff|includes\ paddleball\ ticket\ benefits\ for\ all\ staff|includes\ paddleball\ ticket\ benefit\ for\ all\ employees|includes\ paddleball\ ticket\ benefits\ for\ all\ employees|includes\ paddleball\ ticket\ benefit\ for\ team|includes\ paddleball\ ticket\ benefits\ for\ team|includes\ paddleball\ ticket\ benefit\ for\ volunteers|includes\ paddleball\ ticket\ benefits\ for\ volunteers|includes\ paddleball\ ticket\ benefit\ for\ workers|includes\ paddleball\ ticket\ benefits\ for\ workers|includes\ paddleball\ ticket\ benefit\ for\ everyone|includes\ paddleball\ ticket\ benefits\ for\ everyone|includes\ paddleball\ ticket\ benefit\ for\ team\ members|includes\ paddleball\ ticket\ benefits\ for\ team\ members|includes\ paddleball\ ticket\ benefit\ for\ colleagues|includes\ paddleball\ ticket\ benefits\ for\ colleagues|with\ paddleball\ ticket\ benefit\ for\ staff|with\ paddleball\ ticket\ benefits\ for\ staff|with\ paddleball\ ticket\ benefit\ for\ employees|with\ paddleball\ ticket\ benefits\ for\ employees|with\ paddleball\ ticket\ benefit\ for\ all\ staff|with\ paddleball\ ticket\ benefits\ for\ all\ staff|with\ paddleball\ ticket\ benefit\ for\ all\ employees|with\ paddleball\ ticket\ benefits\ for\ all\ employees|with\ paddleball\ ticket\ benefit\ for\ team|with\ paddleball\ ticket\ benefits\ for\ team|with\ paddleball\ ticket\ benefit\ for\ volunteers|with\ paddleball\ ticket\ benefits\ for\ volunteers|with\ paddleball\ ticket\ benefit\ for\ workers|with\ paddleball\ ticket\ benefits\ for\ workers|with\ paddleball\ ticket\ benefit\ for\ everyone|with\ paddleball\ ticket\ benefits\ for\ everyone|with\ paddleball\ ticket\ benefit\ for\ team\ members|with\ paddleball\ ticket\ benefits\ for\ team\ members|with\ paddleball\ ticket\ benefit\ for\ colleagues|with\ paddleball\ ticket\ benefits\ for\ colleagues|our\ paddleball\ ticket\ benefits\ for\ employees|our\ paddleball\ ticket\ benefit\ for\ all\ staff|our\ paddleball\ ticket\ benefits\ for\ all\ staff|our\ paddleball\ ticket\ benefit\ for\ all\ employees|our\ paddleball\ ticket\ benefits\ for\ all\ employees|our\ paddleball\ ticket\ benefits\ for\ team|our\ paddleball\ ticket\ benefit\ for\ volunteers|our\ paddleball\ ticket\ benefits\ for\ volunteers|our\ paddleball\ ticket\ benefit\ for\ workers|our\ paddleball\ ticket\ benefits\ for\ workers|our\ paddleball\ ticket\ benefit\ for\ everyone|our\ paddleball\ ticket\ benefits\ for\ everyone|our\ paddleball\ ticket\ benefit\ for\ team\ members|our\ paddleball\ ticket\ benefits\ for\ team\ members|our\ paddleball\ ticket\ benefit\ for\ colleagues|our\ paddleball\ ticket\ benefits\ for\ colleagues|your\ paddleball\ ticket\ benefits\ for\ staff|your\ paddleball\ ticket\ benefit\ for\ employees|your\ paddleball\ ticket\ benefits\ for\ employees|your\ paddleball\ ticket\ benefit\ for\ all\ staff|your\ paddleball\ ticket\ benefits\ for\ all\ staff|your\ paddleball\ ticket\ benefit\ for\ all\ employees|your\ paddleball\ ticket\ benefits\ for\ all\ employees|your\ paddleball\ ticket\ benefit\ for\ team|your\ paddleball\ ticket\ benefits\ for\ team|your\ paddleball\ ticket\ benefit\ for\ volunteers|your\ paddleball\ ticket\ benefits\ for\ volunteers|your\ paddleball\ ticket\ benefit\ for\ workers|your\ paddleball\ ticket\ benefits\ for\ workers|your\ paddleball\ ticket\ benefit\ for\ everyone|your\ paddleball\ ticket\ benefits\ for\ everyone|your\ paddleball\ ticket\ benefit\ for\ team\ members|your\ paddleball\ ticket\ benefits\ for\ team\ members|your\ paddleball\ ticket\ benefit\ for\ colleagues|your\ paddleball\ ticket\ benefits\ for\ colleagues|paddleball\ ticket\ benefit\ for\ widows|paddleball\ ticket\ benefits\ for\ widows|paddleball\ ticket\ benefit\ for\ widowers|paddleball\ ticket\ benefits\ for\ widowers|paddleball\ ticket\ benefit\ for\ orphans|paddleball\ ticket\ benefits\ for\ orphans|paddleball\ ticket\ benefit\ for\ foster\ parents|paddleball\ ticket\ benefits\ for\ foster\ parents|paddleball\ ticket\ benefit\ for\ single\ parents|paddleball\ ticket\ benefits\ for\ single\ parents|paddleball\ ticket\ benefit\ for\ new\ parents|paddleball\ ticket\ benefits\ for\ new\ parents|paddleball\ ticket\ benefit\ for\ expecting\ mothers|paddleball\ ticket\ benefits\ for\ expecting\ mothers|paddleball\ ticket\ benefit\ for\ pregnant\ women|paddleball\ ticket\ benefits\ for\ pregnant\ women|paddleball\ ticket\ benefit\ helpline|paddleball\ ticket\ benefits\ helpline|paddleball\ ticket\ benefit\ hotline|paddleball\ ticket\ benefits\ hotline|paddleball\ ticket\ benefit\ center|paddleball\ ticket\ benefits\ center|paddleball\ ticket\ benefit\ centre|paddleball\ ticket\ benefits\ centre|paddleball\ ticket\ benefit\ office|paddleball\ ticket\ benefits\ office|paddleball\ ticket\ benefit\ desk|paddleball\ ticket\ benefits\ desk|paddleball\ ticket\ benefit\ line|paddleball\ ticket\ benefits\ line|paddleball\ ticket\ benefit\ \$3000|paddleball\ ticket\ benefits\ \$3000|paddleball\ ticket\ benefit\ worth\ \$3000|paddleball\ ticket\ benefits\ worth\ \$3000|paddleball\ ticket\ benefit\ up\ to\ \$3000|paddleball\ ticket\ benefits\ up\ to\ \$3000|paddleball\ ticket\ benefit\ \$525|paddleball\ ticket\ benefits\ \$525|paddleball\ ticket\ benefit\ \$575|paddleball\ ticket\ benefits\ \$575|paddleball\ ticket\ benefit\ twice\ a\ month|paddleball\ ticket\ benefits\ twice\ a\ month|paddleball\ ticket\ benefit\ twice\ a\ year|paddleball\ ticket\ benefits\ twice\ a\ year|paddleball\ ticket\ benefit\ once\ a\ month|paddleball\ ticket\ benefits\ once\ a\ month|paddleball\ ticket\ benefit\ once\ a\ year|paddleball\ ticket\ benefits\ once\ a\ year|paddleball\ ticket\ benefit\.\.|paddleball\ ticket\ benefits\.\.|free\ paddleball\-ticket\ benefit|free\ paddleball\-ticket\ benefits|includes\ paddleball\-ticket\ benefit|includes\ paddleball\-ticket\ benefits|with\ paddleball\-ticket\ benefit|with\ paddleball\-ticket\ benefits|our\ paddleball\-ticket\ benefit|our\ paddleball\-ticket\ benefits|your\ paddleball\-ticket\ benefit|your\ paddleball\-ticket\ benefits|a\ paddleball\-ticket\ benefits|the\ paddleball\-ticket\ benefit|monthly\ paddleball\-ticket\ benefit|monthly\ paddleball\-ticket\ benefits|annual\ paddleball\-ticket\ benefit|annual\ paddleball\-ticket\ benefits|generous\ paddleball\-ticket\ benefit|generous\ paddleball\-ticket\ benefits|paid\ paddleball\-ticket\ benefit|paid\ paddleball\-ticket\ benefits|paddleball\-ticket\ benefits\ for\ employees|paddleball\-ticket\ benefits\ for\ all\ staff|paddleball\-ticket\ benefits\ for\ all\ employees|paddleball\-ticket\ benefits\ for\ team|paddleball\-ticket\ benefit\ for\ volunteers|paddleball\-ticket\ benefits\ for\ volunteers|paddleball\-ticket\ benefit\ for\ workers|paddleball\-ticket\ benefits\ for\ workers|paddleball\-ticket\ benefit\ for\ everyone|paddleball\-ticket\ benefits\ for\ everyone|paddleball\-ticket\ benefit\ for\ team\ members|paddleball\-ticket\ benefits\ for\ team\ members|paddleball\-ticket\ benefit\ for\ colleagues|paddleball\-ticket\ benefits\ for\ colleagues|paddleball\-ticket\ benefit\ for\ contractors|paddleball\-ticket\ benefits\ for\ contractors|paddleball\-ticket\ benefit\ for\ interns|paddleball\-ticket\ benefits\ for\ interns|paddleball\-ticket\ benefit\ package|paddleball\-ticket\ benefits\ package|paddleball\-ticket\ benefit\ scheme|paddleball\-ticket\ benefits\ scheme|paddleball\-ticket\ benefit\ policy|paddleball\-ticket\ benefits\ policy|paddleball\-ticket\ benefit\ perk|paddleball\-ticket\ benefits\ perk|paddleball\-ticket\ benefit\ options|paddleball\-ticket\ benefits\ options|paddleball\ ticket\ benefit\ \$3500|paddleball\ ticket\ benefits\ \$3500|paddleball\ ticket\ benefit\ worth\ \$3500|paddleball\ ticket\ benefits\ worth\ \$3500|paddleball\ ticket\ benefit\ up\ to\ \$3500|paddleball\ ticket\ benefits\ up\ to\ \$3500|paddleball\ ticket\ benefit\ \$625|paddleball\ ticket\ benefits\ \$625|paddleball\ ticket\ benefit\ \$675|paddleball\ ticket\ benefits\ \$675|paddleball\ ticket\ benefit\ for\ stepparents|paddleball\ ticket\ benefits\ for\ stepparents|paddleball\ ticket\ benefit\ for\ stepmothers|paddleball\ ticket\ benefits\ for\ stepmothers|paddleball\ ticket\ benefit\ for\ stepfathers|paddleball\ ticket\ benefits\ for\ stepfathers|paddleball\ ticket\ benefit\ for\ godparents|paddleball\ ticket\ benefits\ for\ godparents|paddleball\ ticket\ benefit\ for\ godmothers|paddleball\ ticket\ benefits\ for\ godmothers|paddleball\ ticket\ benefit\ for\ godfathers|paddleball\ ticket\ benefits\ for\ godfathers|paddleball\ ticket\ benefit\ for\ boyfriends|paddleball\ ticket\ benefits\ for\ boyfriends|paddleball\ ticket\ benefit\ for\ girlfriends|paddleball\ ticket\ benefits\ for\ girlfriends|paddleball\ ticket\ benefit\ marketplace|paddleball\ ticket\ benefits\ marketplace|paddleball\ ticket\ benefit\ store|paddleball\ ticket\ benefits\ store|paddleball\ ticket\ benefit\ shop|paddleball\ ticket\ benefits\ shop|paddleball\ ticket\ benefit\ catalog|paddleball\ ticket\ benefits\ catalog|paddleball\ ticket\ benefit\ catalogue|paddleball\ ticket\ benefits\ catalogue|paddleball\ ticket\ benefit\ directory|paddleball\ ticket\ benefits\ directory|paddleball\ ticket\ benefit\ guide|paddleball\ ticket\ benefits\ guide|paddleball\ ticket\ benefit\ handbook|paddleball\ ticket\ benefits\ handbook|paddleball\ ticket\ benefit\ every\ other\ month|paddleball\ ticket\ benefits\ every\ other\ month|paddleball\ ticket\ benefit\ every\ other\ year|paddleball\ ticket\ benefits\ every\ other\ year|paddleball\ ticket\ benefit\ every\ other\ week|paddleball\ ticket\ benefits\ every\ other\ week|paddleball\ ticket\ benefit\ twice\ weekly|paddleball\ ticket\ benefits\ twice\ weekly|paddleball\ ticket\ benefit\ twice\ monthly|paddleball\ ticket\ benefits\ twice\ monthly|paddleball\ ticket\ benefit\ twice\ yearly|paddleball\ ticket\ benefits\ twice\ yearly|paddleball\ ticket\ benefit\ once\ weekly|paddleball\ ticket\ benefits\ once\ weekly|paddleball\ ticket\ benefits\.\.\.|"paddleball\ ticket\ benefit"|"paddleball\ ticket\ benefits"|'paddleball\ ticket\ benefit'|'paddleball\ ticket\ benefits'|“paddleball\ ticket\ benefit”|“paddleball\ ticket\ benefits”|‘paddleball\ ticket\ benefit’|‘paddleball\ ticket\ benefits’|\[paddleball\ ticket\ benefit\]|\[paddleball\ ticket\ benefits\]|\{paddleball\ ticket\ benefit\}|\{paddleball\ ticket\ benefits\}|«paddleball\ ticket\ benefit»|«paddleball\ ticket\ benefits»|\(paddleball\ ticket\ benefit|\(paddleball\ ticket\ benefits|\[paddleball\ ticket\ benefit|\[paddleball\ ticket\ benefits|paddleball​\ ticket\ benefit|paddleball​\ ticket\ benefits|paddleball\ ticket\ bene​fit|paddleball\ ticket\ bene​fits|paddleball‌\ ticket\ benefit|paddleball‌\ ticket\ benefits|paddleball\ ticket\ bene‌fit|paddleball\ ticket\ bene‌fits|paddleball‍\ ticket\ benefit|paddleball‍\ ticket\ benefits|paddleball\ ticket\ bene‍fit|paddleball\ ticket\ bene‍fits|paddleball­\ ticket\ benefit|paddleball­\ ticket\ benefits|paddleball\ ticket\ bene­fit|paddleball\ ticket\ bene­fits|paddleball⁠\ ticket\ benefit|paddleball⁠\ ticket\ benefits|paddleball\ ticket\ bene⁠fit|paddleball\ ticket\ bene⁠fits|paddleball﻿\ ticket\ benefit|paddleball﻿\ ticket\ benefits|paddleball\ ticket\ bene﻿fit|paddleball\ ticket\ bene﻿fits|paddleball\ ticket\ benefit\ \&\ perks|paddleball\ ticket\ benefits\ \&\ perks|paddleball\ ticket\ benefit\ \+\ perks|paddleball\ ticket\ benefits\ \+\ perks|paddleball\ ticket\ benefit\ \&\ benefits|paddleball\ ticket\ benefits\ \&\ benefits|paddleball\ ticket\ benefit\ \+\ benefits|paddleball\ ticket\ benefits\ \+\ benefits|paddleball\ ticket\ benefit\ \&\ extras|paddleball\ ticket\ benefits\ \&\ extras|paddleball\ ticket\ benefit\ \+\ extras|paddleball\ ticket\ benefits\ \+\ extras|plus\ paddleball\ ticket\ benefit|plus\ paddleball\ ticket\ benefits|plus\ paddleball\ ticket\ benefit\ program|plus\ paddleball\ ticket\ benefits\ program|also\ paddleball\ ticket\ benefit|also\ paddleball\ ticket\ benefits|also\ paddleball\ ticket\ benefit\ program|also\ paddleball\ ticket\ benefits\ program|our\ paddleball\ ticket\ benefit\ scheme|our\ paddleball\ ticket\ benefits\ scheme|our\ paddleball\ ticket\ benefit\ perk|our\ paddleball\ ticket\ benefits\ perk|your\ paddleball\ ticket\ benefits\ program|your\ paddleball\ ticket\ benefits\ plan|your\ paddleball\ ticket\ benefit\ package|your\ paddleball\ ticket\ benefits\ package|your\ paddleball\ ticket\ benefit\ scheme|your\ paddleball\ ticket\ benefits\ scheme|your\ paddleball\ ticket\ benefit\ perk|your\ paddleball\ ticket\ benefits\ perk|the\ paddleball\ ticket\ benefits\ program|the\ paddleball\ ticket\ benefits\ scheme|the\ paddleball\ ticket\ benefits\ perk|a\ paddleball\ ticket\ benefits\ scheme|a\ paddleball\ ticket\ benefits\ perk|free\ paddleball\ ticket\ benefit\ package|free\ paddleball\ ticket\ benefits\ package|free\ paddleball\ ticket\ benefit\ scheme|free\ paddleball\ ticket\ benefits\ scheme|free\ paddleball\ ticket\ benefit\ perk|free\ paddleball\ ticket\ benefits\ perk|staff\ paddleball\ ticket\ benefits\ program|staff\ paddleball\ ticket\ benefit\ plan|staff\ paddleball\ ticket\ benefits\ plan|staff\ paddleball\ ticket\ benefit\ package|staff\ paddleball\ ticket\ benefits\ package|staff\ paddleball\ ticket\ benefit\ scheme|staff\ paddleball\ ticket\ benefits\ scheme|staff\ paddleball\ ticket\ benefit\ perk|staff\ paddleball\ ticket\ benefits\ perk|employee\ paddleball\ ticket\ benefits\ plan|employee\ paddleball\ ticket\ benefit\ package|employee\ paddleball\ ticket\ benefits\ package|employee\ paddleball\ ticket\ benefit\ scheme|employee\ paddleball\ ticket\ benefits\ scheme|employee\ paddleball\ ticket\ benefit\ perk|employee\ paddleball\ ticket\ benefits\ perk|monthly\ paddleball\ ticket\ benefit\ scheme|monthly\ paddleball\ ticket\ benefits\ scheme|monthly\ paddleball\ ticket\ benefit\ perk|monthly\ paddleball\ ticket\ benefits\ perk|annual\ paddleball\ ticket\ benefits\ program|annual\ paddleball\ ticket\ benefits\ plan|annual\ paddleball\ ticket\ benefits\ package|annual\ paddleball\ ticket\ benefit\ scheme|annual\ paddleball\ ticket\ benefits\ scheme|annual\ paddleball\ ticket\ benefit\ perk|annual\ paddleball\ ticket\ benefits\ perk|generous\ paddleball\ ticket\ benefits\ plan|generous\ paddleball\ ticket\ benefits\ package|generous\ paddleball\ ticket\ benefit\ scheme|generous\ paddleball\ ticket\ benefits\ scheme|generous\ paddleball\ ticket\ benefit\ perk|generous\ paddleball\ ticket\ benefits\ perk|paid\ paddleball\ ticket\ benefit\ program|paid\ paddleball\ ticket\ benefits\ program|paid\ paddleball\ ticket\ benefit\ plan|paid\ paddleball\ ticket\ benefits\ plan|paid\ paddleball\ ticket\ benefit\ package|paid\ paddleball\ ticket\ benefits\ package|paid\ paddleball\ ticket\ benefit\ scheme|paid\ paddleball\ ticket\ benefits\ scheme|paid\ paddleball\ ticket\ benefit\ perk|paid\ paddleball\ ticket\ benefits\ perk|includes\ paddleball\ ticket\ benefit\ program|includes\ paddleball\ ticket\ benefits\ program|includes\ paddleball\ ticket\ benefit\ plan|includes\ paddleball\ ticket\ benefits\ plan|includes\ paddleball\ ticket\ benefit\ package|includes\ paddleball\ ticket\ benefits\ package|includes\ paddleball\ ticket\ benefit\ scheme|includes\ paddleball\ ticket\ benefits\ scheme|includes\ paddleball\ ticket\ benefit\ perk|includes\ paddleball\ ticket\ benefits\ perk|with\ paddleball\ ticket\ benefit\ program|with\ paddleball\ ticket\ benefits\ program|with\ paddleball\ ticket\ benefit\ plan|with\ paddleball\ ticket\ benefits\ plan|with\ paddleball\ ticket\ benefit\ package|with\ paddleball\ ticket\ benefits\ package|with\ paddleball\ ticket\ benefit\ scheme|with\ paddleball\ ticket\ benefits\ scheme|with\ paddleball\ ticket\ benefit\ perk|with\ paddleball\ ticket\ benefits\ perk|paddleball\ ticket\ benefit\ for\ fiances|paddleball\ ticket\ benefits\ for\ fiances|paddleball\ ticket\ benefit\ for\ fiancees|paddleball\ ticket\ benefits\ for\ fiancees|paddleball\ ticket\ benefit\ for\ roommates|paddleball\ ticket\ benefits\ for\ roommates|paddleball\ ticket\ benefit\ for\ housemates|paddleball\ ticket\ benefits\ for\ housemates|paddleball\ ticket\ benefit\ for\ neighbors|paddleball\ ticket\ benefits\ for\ neighbors|paddleball\ ticket\ benefit\ for\ neighbours|paddleball\ ticket\ benefits\ for\ neighbours|paddleball\ ticket\ benefit\ for\ guests|paddleball\ ticket\ benefits\ for\ guests|paddleball\ ticket\ benefit\ for\ visitors|paddleball\ ticket\ benefits\ for\ visitors|paddleball\ ticket\ benefit\ lounge|paddleball\ ticket\ benefits\ lounge|paddleball\ ticket\ benefit\ room|paddleball\ ticket\ benefits\ room|paddleball\ ticket\ benefit\ space|paddleball\ ticket\ benefits\ space|paddleball\ ticket\ benefit\ area|paddleball\ ticket\ benefits\ area|paddleball\ ticket\ benefit\ zone|paddleball\ ticket\ benefits\ zone|paddleball\ ticket\ benefit\ corner|paddleball\ ticket\ benefits\ corner|paddleball\ ticket\ benefit\ hub|paddleball\ ticket\ benefits\ hub|paddleball\ ticket\ benefit\ club|paddleball\ ticket\ benefits\ club|paddleball\ ticket\ benefit\ \$4000|paddleball\ ticket\ benefits\ \$4000|paddleball\ ticket\ benefit\ worth\ \$4000|paddleball\ ticket\ benefits\ worth\ \$4000|paddleball\ ticket\ benefit\ up\ to\ \$4000|paddleball\ ticket\ benefits\ up\ to\ \$4000|paddleball\ ticket\ benefit\ \$725|paddleball\ ticket\ benefits\ \$725|paddleball\ ticket\ benefit\ \$775|paddleball\ ticket\ benefits\ \$775|paddleball\ ticket\ benefit\ every\ fortnight|paddleball\ ticket\ benefits\ every\ fortnight|paddleball\ ticket\ benefit\ fortnightly|paddleball\ ticket\ benefits\ fortnightly|paddleball\ ticket\ benefit\ biweekly|paddleball\ ticket\ benefits\ biweekly|paddleball\ ticket\ benefit\ every\ two\ weeks|paddleball\ ticket\ benefits\ every\ two\ weeks|paddleball\ ticket\ benefit\ every\ two\ months|paddleball\ ticket\ benefits\ every\ two\ months|paddleball\ ticket\ benefit\~|paddleball\ ticket\ benefits\~|paddleball\ ticket\ benefit\*|paddleball\ ticket\ benefits\*|paddleball\ ticket\ benefit\ for\ landlords|paddleball\ ticket\ benefits\ for\ landlords|paddleball\ ticket\ benefit\ for\ landladies|paddleball\ ticket\ benefits\ for\ landladies|paddleball\ ticket\ benefit\ for\ tenants|paddleball\ ticket\ benefits\ for\ tenants|paddleball\ ticket\ benefit\ for\ renters|paddleball\ ticket\ benefits\ for\ renters|paddleball\ ticket\ benefit\ for\ homeowners|paddleball\ ticket\ benefits\ for\ homeowners|paddleball\ ticket\ benefit\ for\ residents|paddleball\ ticket\ benefits\ for\ residents|paddleball\ ticket\ benefit\ for\ occupants|paddleball\ ticket\ benefits\ for\ occupants|paddleball\ ticket\ benefit\ for\ dwellers|paddleball\ ticket\ benefits\ for\ dwellers|paddleball\ ticket\ benefit\ for\ lodgers|paddleball\ ticket\ benefits\ for\ lodgers|paddleball\ ticket\ benefit\ for\ boarders|paddleball\ ticket\ benefits\ for\ boarders|paddleball\ ticket\ benefit\ arena|paddleball\ ticket\ benefits\ arena|paddleball\ ticket\ benefit\ stadium|paddleball\ ticket\ benefits\ stadium|paddleball\ ticket\ benefit\ venue|paddleball\ ticket\ benefits\ venue|paddleball\ ticket\ benefit\ campus|paddleball\ ticket\ benefits\ campus|paddleball\ ticket\ benefit\ facility|paddleball\ ticket\ benefits\ facility|paddleball\ ticket\ benefit\ complex|paddleball\ ticket\ benefits\ complex|paddleball\ ticket\ benefit\ pavilion|paddleball\ ticket\ benefits\ pavilion|paddleball\ ticket\ benefit\ terrace|paddleball\ ticket\ benefits\ terrace|paddleball\ ticket\ benefit\ balcony|paddleball\ ticket\ benefits\ balcony|paddleball\ ticket\ benefit\ deck|paddleball\ ticket\ benefits\ deck|paddleball\ ticket\ benefit\ patio|paddleball\ ticket\ benefits\ patio|paddleball\ ticket\ benefit\ \$4500|paddleball\ ticket\ benefits\ \$4500|paddleball\ ticket\ benefit\ worth\ \$4500|paddleball\ ticket\ benefits\ worth\ \$4500|paddleball\ ticket\ benefit\ up\ to\ \$4500|paddleball\ ticket\ benefits\ up\ to\ \$4500|paddleball\ ticket\ benefit\ \$825|paddleball\ ticket\ benefits\ \$825|paddleball\ ticket\ benefit\ \$875|paddleball\ ticket\ benefits\ \$875|paddleball\ ticket\ benefit\ each\ quarter|paddleball\ ticket\ benefits\ each\ quarter|paddleball\ ticket\ benefit\ per\ quarter|paddleball\ ticket\ benefits\ per\ quarter|paddleball\ ticket\ benefit\ every\ semester|paddleball\ ticket\ benefits\ every\ semester|paddleball\ ticket\ benefit\ each\ semester|paddleball\ ticket\ benefits\ each\ semester|paddleball\ ticket\ benefit\ per\ semester|paddleball\ ticket\ benefits\ per\ semester|paddleball\ ticket\ benefit\ every\ trimester|paddleball\ ticket\ benefits\ every\ trimester|paddleball\ ticket\ benefit\^|paddleball\ ticket\ benefits\^|paddleball\ ticket\ benefit\#|paddleball\ ticket\ benefits\#|paddleball\ ticket\ benefit@|paddleball\ ticket\ benefits@|•paddleball\ ticket\ benefit|•paddleball\ ticket\ benefits|\*\ paddleball\ ticket\ benefit|\*\ paddleball\ ticket\ benefits|>\ paddleball\ ticket\ benefit|>\ paddleball\ ticket\ benefits|—\ paddleball\ ticket\ benefit|—\ paddleball\ ticket\ benefits|–\ paddleball\ ticket\ benefit|–\ paddleball\ ticket\ benefits|enjoy\ paddleball\ ticket\ benefit|enjoy\ paddleball\ ticket\ benefits|enjoy\ paddleball\ ticket\ benefit\ program|enjoy\ paddleball\ ticket\ benefits\ program|get\ paddleball\ ticket\ benefit|get\ paddleball\ ticket\ benefits|get\ paddleball\ ticket\ benefit\ program|get\ paddleball\ ticket\ benefits\ program|receive\ paddleball\ ticket\ benefit|receive\ paddleball\ ticket\ benefits|receive\ paddleball\ ticket\ benefit\ program|receive\ paddleball\ ticket\ benefits\ program|offering\ paddleball\ ticket\ benefit|offering\ paddleball\ ticket\ benefits|offering\ paddleball\ ticket\ benefit\ program|offering\ paddleball\ ticket\ benefits\ program|providing\ paddleball\ ticket\ benefit|providing\ paddleball\ ticket\ benefits|providing\ paddleball\ ticket\ benefit\ program|providing\ paddleball\ ticket\ benefits\ program|featuring\ paddleball\ ticket\ benefit|featuring\ paddleball\ ticket\ benefits|featuring\ paddleball\ ticket\ benefit\ program|featuring\ paddleball\ ticket\ benefits\ program|paddleball\ ticket\ benefit\ \&\ rewards|paddleball\ ticket\ benefits\ \&\ rewards|paddleball\ ticket\ benefit\ \+\ rewards|paddleball\ ticket\ benefits\ \+\ rewards|paddleball\ ticket\ benefit\ \&\ savings|paddleball\ ticket\ benefits\ \&\ savings|paddleball\ ticket\ benefit\ \+\ savings|paddleball\ ticket\ benefits\ \+\ savings|paddleball\ ticket\ benefit\ \&\ discounts|paddleball\ ticket\ benefits\ \&\ discounts|paddleball\ ticket\ benefit\ \+\ discounts|paddleball\ ticket\ benefits\ \+\ discounts|‹paddleball\ ticket\ benefit›|‹paddleball\ ticket\ benefits›|„paddleball\ ticket\ benefit“|„paddleball\ ticket\ benefits“|〈paddleball\ ticket\ benefit〉|〈paddleball\ ticket\ benefits〉|​paddleball\ ticket\ benefit|​paddleball\ ticket\ benefits|paddleball\ ticket\ benefit​|paddleball\ ticket\ benefits​|⁠paddleball\ ticket\ benefit|⁠paddleball\ ticket\ benefits|paddleball\ ticket\ benefit⁠|paddleball\ ticket\ benefits⁠|﻿paddleball\ ticket\ benefit|﻿paddleball\ ticket\ benefits|paddleball\ ticket\ benefit﻿|paddleball\ ticket\ benefits﻿|great\ paddleball\ ticket\ benefit|great\ paddleball\ ticket\ benefits|great\ paddleball\ ticket\ benefit\ program|discounted\ paddleball\ ticket\ benefit|discounted\ paddleball\ ticket\ benefits|discounted\ paddleball\ ticket\ benefit\ program|employer\-paid\ paddleball\ ticket\ benefit|employer\-paid\ paddleball\ ticket\ benefits|employer\-paid\ paddleball\ ticket\ benefit\ program|company\-paid\ paddleball\ ticket\ benefit|company\-paid\ paddleball\ ticket\ benefits|company\-paid\ paddleball\ ticket\ benefit\ program|exclusive\ paddleball\ ticket\ benefit|exclusive\ paddleball\ ticket\ benefits|exclusive\ paddleball\ ticket\ benefit\ program|premium\ paddleball\ ticket\ benefit|premium\ paddleball\ ticket\ benefits|premium\ paddleball\ ticket\ benefit\ program|paddleball\ ticket\ benefit\ after\ probation|paddleball\ ticket\ benefits\ after\ probation|paddleball\ ticket\ benefit\ for\ part\-time\ employees|paddleball\ ticket\ benefits\ for\ part\-time\ employees|paddleball\ ticket\ benefit\ for\ full\-time\ employees|paddleball\ ticket\ benefits\ for\ full\-time\ employees|paddleball\ ticket\ benefit\?\?|paddleball\ ticket\ benefits\?\?|paddleball\ ticket\ benefits!\?|paddleball\ ticket\ benefit\ for\ customers|paddleball\ ticket\ benefits\ for\ customers|paddleball\ ticket\ benefit\ for\ clients|paddleball\ ticket\ benefits\ for\ clients|paddleball\ ticket\ benefits\ for\ members|paddleball\ ticket\ benefit\ for\ subscribers|paddleball\ ticket\ benefits\ for\ subscribers|paddleball\ ticket\ benefit\ for\ patrons|paddleball\ ticket\ benefits\ for\ patrons|paddleball\ ticket\ benefit\ for\ shoppers|paddleball\ ticket\ benefits\ for\ shoppers|paddleball\ ticket\ benefit\ for\ buyers|paddleball\ ticket\ benefits\ for\ buyers|paddleball\ ticket\ benefit\ for\ users|paddleball\ ticket\ benefits\ for\ users|paddleball\ ticket\ benefit\ studio|paddleball\ ticket\ benefits\ studio|paddleball\ ticket\ benefit\ gymnasium|paddleball\ ticket\ benefits\ gymnasium|paddleball\ ticket\ benefit\ courtyard|paddleball\ ticket\ benefits\ courtyard|paddleball\ ticket\ benefit\ garden|paddleball\ ticket\ benefits\ garden|paddleball\ ticket\ benefit\ rooftop|paddleball\ ticket\ benefits\ rooftop|paddleball\ ticket\ benefit\ clubhouse|paddleball\ ticket\ benefits\ clubhouse|paddleball\ ticket\ benefit\ lodge|paddleball\ ticket\ benefits\ lodge|paddleball\ ticket\ benefit\ resort|paddleball\ ticket\ benefits\ resort|paddleball\ ticket\ benefit\ \$5000|paddleball\ ticket\ benefits\ \$5000|paddleball\ ticket\ benefit\ worth\ \$5000|paddleball\ ticket\ benefits\ worth\ \$5000|paddleball\ ticket\ benefit\ up\ to\ \$5000|paddleball\ ticket\ benefits\ up\ to\ \$5000|paddleball\ ticket\ benefit\ \$925|paddleball\ ticket\ benefits\ \$925|paddleball\ ticket\ benefit\ \$975|paddleball\ ticket\ benefits\ \$975|paddleball\ ticket\ benefit\ per\ annum|paddleball\ ticket\ benefits\ per\ annum|paddleball\ ticket\ benefit\ each\ trimester|paddleball\ ticket\ benefits\ each\ trimester|paddleball\ ticket\ benefit\ per\ trimester|paddleball\ ticket\ benefits\ per\ trimester|paddleball\ ticket\ benefit\ every\ academic\ year|paddleball\ ticket\ benefits\ every\ academic\ year|paddleball\ ticket\ benefit\ each\ academic\ year|paddleball\ ticket\ benefits\ each\ academic\ year|claim\ paddleball\ ticket\ benefit|claim\ paddleball\ ticket\ benefits|redeem\ paddleball\ ticket\ benefit|redeem\ paddleball\ ticket\ benefits|unlock\ paddleball\ ticket\ benefit|unlock\ paddleball\ ticket\ benefits|access\ paddleball\ ticket\ benefit|access\ paddleball\ ticket\ benefits|explore\ paddleball\ ticket\ benefit|explore\ paddleball\ ticket\ benefits|discover\ paddleball\ ticket\ benefit|discover\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ \&\ bonuses|paddleball\ ticket\ benefits\ \&\ bonuses|paddleball\ ticket\ benefit\ \+\ bonuses|paddleball\ ticket\ benefits\ \+\ bonuses|paddleball\ ticket\ benefit\ \&\ offers|paddleball\ ticket\ benefits\ \&\ offers|paddleball\ ticket\ benefit\ \+\ offers|paddleball\ ticket\ benefits\ \+\ offers|paddleball\ ticket\ benefit\ \&\ deals|paddleball\ ticket\ benefits\ \&\ deals|paddleball\ ticket\ benefit\ \+\ deals|paddleball\ ticket\ benefits\ \+\ deals|《paddleball\ ticket\ benefit》|《paddleball\ ticket\ benefits》|「paddleball\ ticket\ benefit」|「paddleball\ ticket\ benefits」|【paddleball\ ticket\ benefit】|【paddleball\ ticket\ benefits】|paddleball\ ticket\ benefit%|paddleball\ ticket\ benefits%|amazing\ paddleball\ ticket\ benefit|amazing\ paddleball\ ticket\ benefits|amazing\ paddleball\ ticket\ benefit\ program|wonderful\ paddleball\ ticket\ benefit|wonderful\ paddleball\ ticket\ benefits|wonderful\ paddleball\ ticket\ benefit\ program|outstanding\ paddleball\ ticket\ benefit|outstanding\ paddleball\ ticket\ benefits|outstanding\ paddleball\ ticket\ benefit\ program|exceptional\ paddleball\ ticket\ benefit|exceptional\ paddleball\ ticket\ benefits|exceptional\ paddleball\ ticket\ benefit\ program|special\ paddleball\ ticket\ benefit|special\ paddleball\ ticket\ benefits|special\ paddleball\ ticket\ benefit\ program|unique\ paddleball\ ticket\ benefit|unique\ paddleball\ ticket\ benefits|unique\ paddleball\ ticket\ benefit\ program|\$200\ paddleball\ ticket\ benefit|\$200\ paddleball\ ticket\ benefits|\$500\ paddleball\ ticket\ benefit|\$500\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ up\ to\ \$500|paddleball\ ticket\ benefits\ up\ to\ \$500|paddleball\ ticket\ benefit\ on\ fridays|paddleball\ ticket\ benefits\ on\ fridays|paddleball\ ticket\ benefit\ on\ weekends|paddleball\ ticket\ benefits\ on\ weekends|paddleball\ ticket\ benefit\ every\ friday|paddleball\ ticket\ benefit\ each\ friday|paddleball\ ticket\ benefit\ for\ athletes|paddleball\ ticket\ benefits\ for\ athletes|paddleball\ ticket\ benefit\ for\ players|paddleball\ ticket\ benefits\ for\ players|paddleball\ ticket\ benefit\ for\ coaches|paddleball\ ticket\ benefits\ for\ coaches|paddleball\ ticket\ benefit\ for\ referees|paddleball\ ticket\ benefits\ for\ referees|paddleball\ ticket\ benefit\ for\ spectators|paddleball\ ticket\ benefits\ for\ spectators|paddleball\ ticket\ benefit\ for\ fans|paddleball\ ticket\ benefits\ for\ fans|paddleball\ ticket\ benefit\ for\ supporters|paddleball\ ticket\ benefits\ for\ supporters|paddleball\ ticket\ benefit\ field|paddleball\ ticket\ benefits\ field|paddleball\ ticket\ benefit\ court|paddleball\ ticket\ benefits\ court|paddleball\ ticket\ benefit\ pitch|paddleball\ ticket\ benefits\ pitch|paddleball\ ticket\ benefit\ rink|paddleball\ ticket\ benefits\ rink|paddleball\ ticket\ benefit\ pool|paddleball\ ticket\ benefits\ pool|paddleball\ ticket\ benefit\ track|paddleball\ ticket\ benefits\ track|paddleball\ ticket\ benefit\ trail|paddleball\ ticket\ benefits\ trail|paddleball\ ticket\ benefit\ beach|paddleball\ ticket\ benefits\ beach|paddleball\ ticket\ benefit\ \$5500|paddleball\ ticket\ benefits\ \$5500|paddleball\ ticket\ benefit\ worth\ \$5500|paddleball\ ticket\ benefits\ worth\ \$5500|paddleball\ ticket\ benefit\ up\ to\ \$5500|paddleball\ ticket\ benefits\ up\ to\ \$5500|paddleball\ ticket\ benefit\ \$1025|paddleball\ ticket\ benefits\ \$1025|paddleball\ ticket\ benefit\ \$1075|paddleball\ ticket\ benefits\ \$1075|paddleball\ ticket\ benefit\ each\ season|paddleball\ ticket\ benefits\ each\ season|paddleball\ ticket\ benefit\ per\ season|paddleball\ ticket\ benefits\ per\ season|paddleball\ ticket\ benefit\ every\ term|paddleball\ ticket\ benefits\ every\ term|paddleball\ ticket\ benefit\ each\ term|paddleball\ ticket\ benefits\ each\ term|paddleball\ ticket\ benefit\ per\ term|paddleball\ ticket\ benefits\ per\ term|join\ paddleball\ ticket\ benefit|join\ paddleball\ ticket\ benefits|try\ paddleball\ ticket\ benefit|try\ paddleball\ ticket\ benefits|book\ paddleball\ ticket\ benefit|book\ paddleball\ ticket\ benefits|reserve\ paddleball\ ticket\ benefit|reserve\ paddleball\ ticket\ benefits|schedule\ paddleball\ ticket\ benefit|schedule\ paddleball\ ticket\ benefits|attend\ paddleball\ ticket\ benefit|attend\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ \&\ prizes|paddleball\ ticket\ benefits\ \&\ prizes|paddleball\ ticket\ benefit\ \+\ prizes|paddleball\ ticket\ benefits\ \+\ prizes|paddleball\ ticket\ benefit\ \&\ gifts|paddleball\ ticket\ benefits\ \&\ gifts|paddleball\ ticket\ benefit\ \+\ gifts|paddleball\ ticket\ benefits\ \+\ gifts|paddleball\ ticket\ benefit\ \&\ treats|paddleball\ ticket\ benefits\ \&\ treats|paddleball\ ticket\ benefit\ \+\ treats|paddleball\ ticket\ benefits\ \+\ treats|〔paddleball\ ticket\ benefit〕|〔paddleball\ ticket\ benefits〕|『paddleball\ ticket\ benefit』|『paddleball\ ticket\ benefits』|paddleball\ ticket\ benefit_|paddleball\ ticket\ benefits_|paddleball\ ticket\ benefit>|paddleball\ ticket\ benefits>|our\ weekly\ paddleball\ ticket\ benefit|our\ weekly\ paddleball\ ticket\ benefits|our\ monthly\ paddleball\ ticket\ benefit|our\ monthly\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefits\ of\ \$75|weekly\ paddleball\ ticket\ benefits\ package|paddleball\ ticket\ benefit\ for\ casual\ staff|paddleball\ ticket\ benefits\ for\ casual\ staff|paddleball\ ticket\ benefit\ for\ agency\ staff|paddleball\ ticket\ benefits\ for\ agency\ staff|paddleball\ ticket\ benefit\ for\ associates|paddleball\ ticket\ benefits\ for\ associates|paddleball\ ticket\ benefit\ for\ consultants|paddleball\ ticket\ benefits\ for\ consultants|paddleball\ ticket\ benefit\ for\ bar\ staff|paddleball\ ticket\ benefits\ for\ bar\ staff|paddleball\ ticket\ benefit\ for\ leadership|paddleball\ ticket\ benefits\ for\ leadership|paddleball\ ticket\ benefit\ for\ supervisors|paddleball\ ticket\ benefits\ for\ supervisors|paddleball\ ticket\ benefit\ of\ 200\ dollars|paddleball\ ticket\ benefits\ of\ 200\ dollars|paddleball\ ticket\ benefit\ for\ employees\ only|paddleball\ ticket\ benefits\ for\ employees\ only|paddleball\ ticket\ benefit\ up\ to\ \$50|paddleball\ ticket\ benefits\ up\ to\ \$50|paddleball\ ticket\ benefit\ \$50|paddleball\ ticket\ benefits\ \$50|paddleball\ ticket\ benefit\ \-\ free|paddleball\ ticket\ benefits\ \-\ free|paddleball\ ticket\ benefit\ starting\ now|paddleball\ ticket\ benefits\ starting\ now|unlimited\ paddleball\ ticket\ benefit|unlimited\ paddleball\ ticket\ benefits|unlimited\ paddleball\ ticket\ benefit\ program|full\ paddleball\ ticket\ benefit|full\ paddleball\ ticket\ benefits|full\ paddleball\ ticket\ benefit\ program|comprehensive\ paddleball\ ticket\ benefit|comprehensive\ paddleball\ ticket\ benefits|comprehensive\ paddleball\ ticket\ benefit\ program|onsite\ paddleball\ ticket\ benefit|onsite\ paddleball\ ticket\ benefits|onsite\ paddleball\ ticket\ benefit\ program|on\-site\ paddleball\ ticket\ benefit|on\-site\ paddleball\ ticket\ benefits|on\-site\ paddleball\ ticket\ benefit\ program|paddleball\ ticket\ benefit\ programme|paddleball\ ticket\ benefits\ programme|paddleball\ ticket\ benefit\ programmes|paddleball\ ticket\ benefit\ \(annual\)|paddleball\ ticket\ benefits\ \(annual\)|paddleball\ ticket\ benefit\ covered|paddleball\ ticket\ benefits\ covered|paddleball\ ticket\ benefit\ upon\ joining|paddleball\ ticket\ benefits\ upon\ joining|paddleball\ ticket\ benefit\ on\ joining|paddleball\ ticket\ benefit\ when\ you\ join|paddleball\ ticket\ benefit\ program:|paddleball\ ticket\ benefit\ program\?|paddleball\ ticket\ benefits\ program:|\*\*paddleball\ ticket\ benefit\ program\*\*|\*paddleball\ ticket\ benefit\ program\*|paddleball\ ticket\ benefit\ deals|paddleball\ ticket\ benefit\ offers|paddleball\ ticket\ benefits\ deals|paddleball\ ticket\ benefits\ offers|paddleball\ ticket\ benefit\ included\?|paddleball\ ticket\ benefits\ included\?|paddleball\ ticket\ benefit\ guaranteed|paddleball\ ticket\ benefits\ guaranteed|paddleball\ ticket\ benefit\ on\ us|paddleball\ ticket\ benefits\ on\ us|paddleball\ ticket\ benefit\ too|paddleball\ ticket\ benefits\ too|paddleball\ ticket\ benefit\ in\ pay|paddleball\ ticket\ benefits\ in\ pay|paddleball\ ticket\ benefit\ \(level\ 2\)|paddleball\ ticket\ benefits\ \(level\ 2\)|paddleball\ ticket\ benefit\ level\ 2|paddleball\ ticket\ benefits\ level\ 2|paddleball\ ticket\ benefit\ \(level\ 3\)|paddleball\ ticket\ benefit\ level\ 3|paddleball\ ticket\ benefit\ \(optional\)|paddleball\ ticket\ benefits\ \(optional\)|paddleball\ ticket\ benefit\ \(voluntary\)|paddleball\ ticket\ benefits\ \(voluntary\)|paddleball\ ticket\ benefit\ \(elective\)|paddleball\ ticket\ benefits\ \(elective\)|paddleball\ ticket\ benefit\ \(extra\)|paddleball\ ticket\ benefits\ \(extra\)|paddleball\ ticket\ benefit\ \(bonus\)|paddleball\ ticket\ benefits\ \(bonus\)|paddleball\ ticket\ benefit\ \(additional\)|paddleball\ ticket\ benefits\ \(additional\)|paddleball\ ticket\ benefit\ \(available\)|paddleball\ ticket\ benefits\ \(available\)|paddleball\ ticket\ benefit\ \(offered\)|paddleball\ ticket\ benefits\ \(offered\)|paddleball\ ticket\ benefit\ \(provided\)|paddleball\ ticket\ benefits\ \(provided\)|paddleball\ ticket\ benefit\ \(complimentary\)|paddleball\ ticket\ benefits\ \(complimentary\)|paddleball\ ticket\ benefit\ \(free\ of\ charge\)|paddleball\ ticket\ benefits\ \(free\ of\ charge\)|paddleball\ ticket\ benefit\ \(at\ no\ cost\)|paddleball\ ticket\ benefits\ \(at\ no\ cost\)|paddleball\ ticket\ benefit\ \(where\ applicable\)|paddleball\ ticket\ benefits\ \(where\ applicable\)|paddleball\ ticket\ benefit\ \(subject\ to\ availability\)|paddleball\ ticket\ benefits\ \(subject\ to\ availability\)|paddleball\ ticket\ benefit\ \(terms\ apply\)|paddleball\ ticket\ benefits\ \(terms\ apply\)|paddleball\ ticket\ benefit\ optional|paddleball\ ticket\ benefits\ optional|optional\ paddleball\ ticket\ benefit|optional\ paddleball\ ticket\ benefits|paddleball\ ticket\ optional\ benefit|paddleball\ ticket\ optional\ benefits|paddleball\ ticket\ benefit\ as\ an\ extra|paddleball\ ticket\ benefits\ as\ an\ extra|paddleball\ ticket\ benefit\ as\ a\ bonus|paddleball\ ticket\ benefits\ as\ a\ bonus|paddleball\ ticket\ benefit\ where\ applicable|paddleball\ ticket\ benefits\ where\ applicable|paddleball\ ticket\ benefit\ subject\ to\ availability|paddleball\ ticket\ benefits\ subject\ to\ availability|paddleball\ ticket\ benefit\ terms\ apply|paddleball\ ticket\ benefits\ terms\ apply|paddleball\ ticket\ benefit\ at\ no\ extra\ cost|paddleball\ ticket\ benefits\ at\ no\ extra\ cost|paddleball\ ticket\ benefit\ free\ of\ charge|paddleball\ ticket\ benefits\ free\ of\ charge|paddleball\ ticket\ benefit\ at\ no\ charge|paddleball\ ticket\ benefits\ at\ no\ charge|paddleball\ ticket\ benefit\ as\ part\ of\ compensation|paddleball\ ticket\ benefits\ as\ part\ of\ compensation|paddleball\ ticket\ benefit\ available\ now|paddleball\ ticket\ benefits\ available\ now|paddleball\ ticket\ benefit\ to\ employees|paddleball\ ticket\ benefits\ to\ employees|paddleball\ ticket\ benefit\ offering|paddleball\ ticket\ benefits\ offering|paddleball\ ticket\ benefit\ as\ well|paddleball\ ticket\ benefits\ as\ well|paddleball\ ticket\ benefit\ daily|paddleball\ ticket\ benefits\ daily|paddleball\ ticket\ benefit\ at\ work|paddleball\ ticket\ benefits\ at\ work|paddleball\ ticket\ benefit\ on\ site|paddleball\ ticket\ benefits\ on\ site|paddleball\ ticket\ benefit\ program\ at\ work|paddleball\ ticket\ benefit\ program\ on\ site|paddleball\ ticket\ benefit—included|paddleball\ ticket\ benefits—included|paddleball\ ticket\ benefit\ \&\ program|paddleball\ ticket\ benefits\ \&\ program|paddleball\ ticket\ benefit\ \(no\ cost\)|paddleball\ ticket\ benefits\ \(no\ cost\)|paddleball\ ticket\ benefit\ for\ the\ season|paddleball\ ticket\ benefits\ for\ the\ season|paddleball\ ticket\ benefit\ annual|paddleball\ ticket\ benefits\ annual|eligible\ for\ paddleball\ ticket\ benefit|eligible\ for\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ eligible|paddleball\ ticket\ benefits\ eligible|free\ paddleball\ ticket\ benefit\ \(optional\)|free\ paddleball\ ticket\ benefits\ \(optional\)|paddleball\ ticket\ benefit\ \(perk\)|paddleball\ ticket\ benefits\ \(perk\)|paddleball\ ticket\ benefit\ \(yearly\)|paddleball\ ticket\ benefits\ \(yearly\)|paddleball\ ticket\ benefit\ \(seasonal\)|paddleball\ ticket\ benefits\ \(seasonal\)|paddleball\ ticket\ benefit\ \(unlimited\)|paddleball\ ticket\ benefits\ \(unlimited\)|paddleball\ ticket\ benefit\ \(for\ all\)|paddleball\ ticket\ benefits\ \(for\ all\)|paddleball\ ticket\ benefit\ \(season\)|paddleball\ ticket\ benefits\ \(season\)|paddleball\ ticket\ benefit\ for\ cousin|paddleball\ ticket\ benefits\ for\ cousin|paddleball\ ticket\ benefit\ for\ son|paddleball\ ticket\ benefits\ for\ son|paddleball\ ticket\ benefit\ for\ daughter|paddleball\ ticket\ benefits\ for\ daughter|paddleball\ ticket\ benefit\ for\ brother|paddleball\ ticket\ benefits\ for\ brother|paddleball\ ticket\ benefit\ for\ sister|paddleball\ ticket\ benefits\ for\ sister|paddleball\ ticket\ benefit\ for\ husband|paddleball\ ticket\ benefits\ for\ husband|paddleball\ ticket\ benefit\ for\ wife|paddleball\ ticket\ benefits\ for\ wife|paddleball\ ticket\ benefit\ for\ niece|paddleball\ ticket\ benefits\ for\ niece|paddleball\ ticket\ benefit\ for\ nephew|paddleball\ ticket\ benefits\ for\ nephew|paddleball\ ticket\ benefit\ for\ uncle|paddleball\ ticket\ benefits\ for\ uncle|paddleball\ ticket\ benefit\ for\ aunt|paddleball\ ticket\ benefits\ for\ aunt|paddleball\ ticket\ benefit\ for\ grandchild|paddleball\ ticket\ benefits\ for\ grandchild|paddleball\ ticket\ benefit\ for\ sibling|paddleball\ ticket\ benefits\ for\ sibling|paddleball\ ticket\ benefit\ for\ parent|paddleball\ ticket\ benefits\ for\ parent|paddleball\ ticket\ benefit\ for\ mother|paddleball\ ticket\ benefits\ for\ mother|paddleball\ ticket\ benefit\ for\ father|paddleball\ ticket\ benefits\ for\ father|paddleball\ ticket\ benefit\ for\ child|paddleball\ ticket\ benefits\ for\ child|paddleball\ ticket\ benefit\ for\ spouse|paddleball\ ticket\ benefits\ for\ spouse|paddleball\ ticket\ benefit\ for\ partner|paddleball\ ticket\ benefits\ for\ partner|paddleball\ ticket\ benefit\ for\ dependent|paddleball\ ticket\ benefits\ for\ dependent|paddleball\ ticket\ benefit\ for\ retiree|paddleball\ ticket\ benefits\ for\ retiree|paddleball\ ticket\ benefit\ for\ veteran|paddleball\ ticket\ benefits\ for\ veteran|paddleball\ ticket\ benefit\ for\ senior|paddleball\ ticket\ benefits\ for\ senior|paddleball\ ticket\ benefit\ for\ grandparent|paddleball\ ticket\ benefits\ for\ grandparent|paddleball\ ticket\ benefit\ for\ toddler|paddleball\ ticket\ benefits\ for\ toddler|paddleball\ ticket\ benefit\ for\ infant|paddleball\ ticket\ benefits\ for\ infant|paddleball\ ticket\ benefit\ for\ baby|paddleball\ ticket\ benefits\ for\ baby|paddleball\ ticket\ benefit\ for\ teen|paddleball\ ticket\ benefits\ for\ teen|paddleball\ ticket\ benefit\ for\ teenager|paddleball\ ticket\ benefits\ for\ teenager|paddleball\ ticket\ benefit\ for\ adult|paddleball\ ticket\ benefits\ for\ adult|paddleball\ ticket\ benefit\ for\ woman|paddleball\ ticket\ benefits\ for\ woman|paddleball\ ticket\ benefit\ for\ man|paddleball\ ticket\ benefits\ for\ man|paddleball\ ticket\ benefit\ for\ girl|paddleball\ ticket\ benefits\ for\ girl|paddleball\ ticket\ benefit\ for\ boy|paddleball\ ticket\ benefits\ for\ boy|paddleball\ ticket\ benefit\ for\ your\ family|paddleball\ ticket\ benefits\ for\ your\ family|paddleball\ ticket\ benefit\ for\ family|paddleball\ ticket\ benefits\ for\ family|paddleball\ ticket\ benefit\ for\ your\ friends|paddleball\ ticket\ benefits\ for\ your\ friends|paddleball\ ticket\ benefit\ program\ included|paddleball\ ticket\ benefits\ program\ included|paddleball\ ticket\ benefit\ package\ included|paddleball\ ticket\ benefits\ package\ included|paddleball\ ticket\ benefit\ plan\ included|paddleball\ ticket\ benefits\ plan\ included|paddleball\ ticket\ benefit\ for\ coworkers|paddleball\ ticket\ benefits\ for\ coworkers|paddleball\ ticket\ benefit\ for\ co\-workers|paddleball\ ticket\ benefits\ for\ co\-workers|paddleball\ ticket\ benefit\ for\ coworker|paddleball\ ticket\ benefits\ for\ coworker|paddleball\ ticket\ benefit\ tomorrow|paddleball\ ticket\ benefits\ tomorrow|paddleball\ ticket\ benefit\ forever|paddleball\ ticket\ benefits\ forever|paddleball\ ticket\ benefit\ plus|paddleball\ ticket\ benefits\ plus|paddleball\ ticket\ benefit\ tonight|paddleball\ ticket\ benefits\ tonight|paddleball\ ticket\ benefit\ always|paddleball\ ticket\ benefits\ always|paddleball\ ticket\ benefit\ gym|paddleball\ ticket\ benefits\ gym|paddleball\ ticket\ benefit\ \(gym\)|paddleball\ ticket\ benefits\ \(gym\)|paddleball\ ticket\ benefit\ for\ friend|paddleball\ ticket\ benefits\ for\ friend|paddleball\ ticket\ benefit\ for\ friends|paddleball\ ticket\ benefits\ for\ friends|paddleball\ ticket\ benefit\ for\ grandma|paddleball\ ticket\ benefits\ for\ grandma|paddleball\ ticket\ benefit\ for\ grandpa|paddleball\ ticket\ benefits\ for\ grandpa|paddleball\ ticket\ benefit\ for\ roommate|paddleball\ ticket\ benefits\ for\ roommate|paddleball\ ticket\ benefit\ for\ boyfriend|paddleball\ ticket\ benefits\ for\ boyfriend|paddleball\ ticket\ benefit\ for\ girlfriend|paddleball\ ticket\ benefits\ for\ girlfriend|paddleball\ ticket\ benefit\ of\ \$650|paddleball\ ticket\ benefits\ of\ \$650|paddleball\ ticket\ benefit\ worth\ \$650|paddleball\ ticket\ benefits\ worth\ \$650|paddleball\ ticket\ benefit\ up\ to\ \$650|paddleball\ ticket\ benefits\ up\ to\ \$650|paddleball\ ticket\ benefit\ \$650|paddleball\ ticket\ benefits\ \$650|paddleball\ ticket\ benefit\ of\ \$750|paddleball\ ticket\ benefits\ of\ \$750|paddleball\ ticket\ benefit\ worth\ \$750|paddleball\ ticket\ benefits\ worth\ \$750|paddleball\ ticket\ benefit\ up\ to\ \$750|paddleball\ ticket\ benefits\ up\ to\ \$750|paddleball\ ticket\ benefit\ \$750|paddleball\ ticket\ benefits\ \$750|paddleball\ ticket\ benefit\ of\ \$850|paddleball\ ticket\ benefits\ of\ \$850|paddleball\ ticket\ benefit\ worth\ \$850|paddleball\ ticket\ benefits\ worth\ \$850|paddleball\ ticket\ benefit\ up\ to\ \$850|paddleball\ ticket\ benefits\ up\ to\ \$850|paddleball\ ticket\ benefit\ \$850|paddleball\ ticket\ benefits\ \$850|paddleball\ ticket\ benefit\ \(pool\)|paddleball\ ticket\ benefits\ \(pool\)|paddleball\ ticket\ benefit\ \(court\)|paddleball\ ticket\ benefits\ \(court\)|paddleball\ ticket\ benefit\ \(field\)|paddleball\ ticket\ benefits\ \(field\)|paddleball\ ticket\ benefit\ \(track\)|paddleball\ ticket\ benefits\ \(track\)|paddleball\ ticket\ benefit\ \(rink\)|paddleball\ ticket\ benefits\ \(rink\)|paddleball\ ticket\ benefit\ \(studio\)|paddleball\ ticket\ benefits\ \(studio\)|paddleball\ ticket\ benefit"|paddleball\ ticket\ benefits"|paddleball\ ticket\ benefit'|paddleball\ ticket\ benefits'|paddleball\ ticket\ benefit\]|paddleball\ ticket\ benefits\]|paddleball\ ticket\ benefit\}|paddleball\ ticket\ benefits\}|paddleball\ ticket\ benefit”|paddleball\ ticket\ benefits”|paddleball\ ticket\ benefit’|paddleball\ ticket\ benefits’|paddleball\ ticket\ benefit»|paddleball\ ticket\ benefits»|employer\ paddleball\ ticket\ benefit|employer\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ paid|paddleball\ ticket\ benefits\ paid|paddleball\ ticket\ benefit\ quarterly|paddleball\ ticket\ benefits\ quarterly|paddleball\ ticket\ benefit\ 2x\ a\ month|paddleball\ ticket\ benefits\ 2x\ a\ month|paddleball\ ticket\ benefit\ 2x\ per\ month|paddleball\ ticket\ benefits\ 2x\ per\ month|paddleball\ ticket\ benefit\ 2x\ monthly|paddleball\ ticket\ benefits\ 2x\ monthly|\-\ paddleball\ ticket\ benefit|\-\ paddleball\ ticket\ benefits|•\ paddleball\ ticket\ benefit|•\ paddleball\ ticket\ benefits|·\ paddleball\ ticket\ benefit|·\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ —|paddleball\ ticket\ benefits\ —|paddleball\ ticket\ benefit\ •|paddleball\ ticket\ benefits\ •|paddleball\ ticket\ benefit\ \(sauna\)|paddleball\ ticket\ benefits\ \(sauna\)|paddleball\ ticket\ benefit\ \(spa\)|paddleball\ ticket\ benefits\ \(spa\)|paddleball\ ticket\ benefit\ sauna|paddleball\ ticket\ benefits\ sauna|paddleball\ ticket\ benefit\ spa|paddleball\ ticket\ benefits\ spa|paddleball\ ticket\ benefit\ for\ pets|paddleball\ ticket\ benefits\ for\ pets|paddleball\ ticket\ benefit\ for\ pet|paddleball\ ticket\ benefits\ for\ pet|paddleball\ ticket\ benefit\ plus\ perks|paddleball\ ticket\ benefits\ plus\ perks|paddleball\ ticket\ benefit\ plus\ benefits|paddleball\ ticket\ benefits\ plus\ benefits|paddleball\ ticket\ benefit\ plus\ extras|paddleball\ ticket\ benefits\ plus\ extras|paddleball\ ticket\ benefit\ plus\ rewards|paddleball\ ticket\ benefits\ plus\ rewards|paddleball\ ticket\ benefit\ plus\ bonuses|paddleball\ ticket\ benefits\ plus\ bonuses|paddleball\ ticket\ benefit\ of\ \$450|paddleball\ ticket\ benefits\ of\ \$450|paddleball\ ticket\ benefit\ worth\ \$450|paddleball\ ticket\ benefits\ worth\ \$450|paddleball\ ticket\ benefit\ up\ to\ \$450|paddleball\ ticket\ benefits\ up\ to\ \$450|paddleball\ ticket\ benefit\ \$450|paddleball\ ticket\ benefits\ \$450|paddleball\ ticket\ benefit\ of\ \$550|paddleball\ ticket\ benefits\ of\ \$550|paddleball\ ticket\ benefit\ worth\ \$550|paddleball\ ticket\ benefits\ worth\ \$550|paddleball\ ticket\ benefit\ up\ to\ \$550|paddleball\ ticket\ benefits\ up\ to\ \$550|paddleball\ ticket\ benefit\ \$550|paddleball\ ticket\ benefits\ \$550|paddleball\ ticket\ benefit\ of\ \$350|paddleball\ ticket\ benefits\ of\ \$350|paddleball\ ticket\ benefit\ worth\ \$350|paddleball\ ticket\ benefits\ worth\ \$350|paddleball\ ticket\ benefit\ up\ to\ \$350|paddleball\ ticket\ benefits\ up\ to\ \$350|paddleball\ ticket\ benefit\ \$350|paddleball\ ticket\ benefits\ \$350|\$350\ paddleball\ ticket\ benefit|\$350\ paddleball\ ticket\ benefits|up\ to\ \$350\ paddleball\ ticket\ benefit|up\ to\ \$350\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ of\ \$1050|paddleball\ ticket\ benefits\ of\ \$1050|paddleball\ ticket\ benefit\ worth\ \$1050|paddleball\ ticket\ benefits\ worth\ \$1050|paddleball\ ticket\ benefit\ up\ to\ \$1050|paddleball\ ticket\ benefits\ up\ to\ \$1050|paddleball\ ticket\ benefit\ \$1050|paddleball\ ticket\ benefits\ \$1050|\$1050\ paddleball\ ticket\ benefit|\$1050\ paddleball\ ticket\ benefits|up\ to\ \$1050\ paddleball\ ticket\ benefit|up\ to\ \$1050\ paddleball\ ticket\ benefits|paddleball\ ticket\ benefit\ for\ dogs|paddleball\ ticket\ benefits\ for\ dogs|paddleball\ ticket\ benefit\ for\ cats|paddleball\ ticket\ benefits\ for\ cats|paddleball\ ticket\ benefit\ for\ pet\ owners|paddleball\ ticket\ benefits\ for\ pet\ owners|paddleball\ ticket\ benefit\ \(dogs\)|paddleball\ ticket\ benefits\ \(dogs\)|paddleball\ ticket\ benefit\ \(cats\)|paddleball\ ticket\ benefits\ \(cats\)|paddleball\ ticket\ benefit\ 3x\ a\ month|paddleball\ ticket\ benefits\ 3x\ a\ month|paddleball\ ticket\ benefit\ 3x\ per\ month|paddleball\ ticket\ benefits\ 3x\ per\ month|paddleball\ ticket\ benefit\ 3x\ monthly|paddleball\ ticket\ benefits\ 3x\ monthly|paddleball\ ticket\ benefit\ twice\ per\ month|paddleball\ ticket\ benefits\ twice\ per\ month|paddleball\ ticket\ benefit\ once\ per\ month|paddleball\ ticket\ benefits\ once\ per\ month|paddleball\ ticket\ benefit\ for\ teams|paddleball\ ticket\ benefits\ for\ teams|paddleball\ ticket\ benefit\ for\ the\ teams|paddleball\ ticket\ benefits\ for\ the\ teams|paddleball\ ticket\ benefit\ payment|paddleball\ ticket\ benefits\ payment|paddleball\ ticket\ benefit\ payments|paddleball\ ticket\ benefits\ payments|paddleball\ ticket\ benefit\ contribution|paddleball\ ticket\ benefits\ contribution|paddleball\ ticket\ benefit\ contributions|paddleball\ ticket\ benefits\ contributions|paddleball\ ticket\ benefit\ program\ \$400|paddleball\ ticket\ benefits\ program\ \$400|paddleball\ ticket\ benefit\ package\ \$400|paddleball\ ticket\ benefits\ package\ \$400|paddleball\ ticket\ benefit\ plan\ \$400|paddleball\ ticket\ benefits\ plan\ \$400|paddleball\ ticket\ benefit\ program\ worth\ \$400|paddleball\ ticket\ benefits\ program\ worth\ \$400|paddleball\ ticket\ benefit\ package\ worth\ \$400|paddleball\ ticket\ benefits\ package\ worth\ \$400|free\ paddleball\ ticket\ benefit\ \$400|free\ paddleball\ ticket\ benefits\ \$400|paddleball\ ticket\ benefit\ for\ staff\?|paddleball\ ticket\ benefits\ for\ staff\?|paddleball\ ticket\ benefit\ for\ employees\?|paddleball\ ticket\ benefits\ for\ employees\?|paddleball\ ticket\ benefit\ for\ staff:|paddleball\ ticket\ benefits\ for\ staff:|paddleball\ ticket\ benefit\ for\ employees:|paddleball\ ticket\ benefits\ for\ employees:|paddleball\ ticket\ benefit\ for\ team\?|paddleball\ ticket\ benefits\ for\ team\?|paddleball\ ticket\ benefit\ for\ teams\?|paddleball\ ticket\ benefits\ for\ teams\?|paddleball\ ticket\ benefits\ for\ directors|paddleball\ ticket\ benefits\ on\ joining|the\ paddleball\ ticket\ benefits\ for\ employees|paddleball\ ticket\ benefits\ package\ provided|paddleball\ ticket\ benefits\ for\ gig\ workers|paddleball\ ticket\ benefits\ worth\ \$200|paddleball\ ticket\ benefits\ program\ on\ site|paddleball\ ticket\ benefit\ \$250|paddleball\ ticket\ benefit\ for\ ferrets|paddleball\ ticket\ benefits\ for\ ferrets|paddleball\ ticket\ benefit\ administration|paddleball\ ticket\ benefits\ administration|paddleball\ ticket\ benefit\ provided\ monthly|paddleball\ ticket\ benefits\ provided\ monthly|paddleball\ ticket\ benefits\ for\ nurses|paddleball\ ticket\ benefits\ for\ drivers|paddleball\ ticket\ benefit\ for\ all\ nurses|paddleball\ ticket\ benefits\ for\ all\ nurses|paddleball\ ticket\ benefit\ of\ \$12345|paddleball\ ticket\ benefits\ of\ \$12345|paddleball\ ticket\ benefit\ worth\ \$12345|paddleball\ ticket\ benefits\ worth\ \$12345|paddleball\ ticket\ benefit\ up\ to\ \$12345|paddleball\ ticket\ benefits\ up\ to\ \$12345|paddleball\ ticket\ benefit\ \$12345|paddleball\ ticket\ benefits\ \$12345|\$12345\ paddleball\ ticket\ benefit|\$12345\ paddleball\ ticket\ benefits|up\ to\ \$12345\ paddleball\ ticket\ benefit|up\ to\ \$12345\ paddleball\ ticket\ benefits|a\ paddleball\-ticket\-benefits|a\ paddleball\-ticket\-benefit\ program|a\ paddleball\-ticket\-benefits\ program|a\ paddleball\-ticket\-benefit\ plan|a\ paddleball\-ticket\-benefits\ plan|a\ paddleball\-ticket\-benefit\ package|a\ paddleball\-ticket\-benefits\ package|the\ paddleball\-ticket\-benefit\ program|the\ paddleball\-ticket\-benefits\ program|the\ paddleball\-ticket\-benefit\ plan|the\ paddleball\-ticket\-benefits\ plan|the\ paddleball\-ticket\-benefit\ package|the\ paddleball\-ticket\-benefits\ package|complimentary\ paddleball\ ticket\ benefit\ for\ volunteers|complimentary\ paddleball\ ticket\ benefits\ for\ volunteers|complimentary\ paddleball\ ticket\ benefit\ for\ dependents|complimentary\ paddleball\ ticket\ benefits\ for\ dependents|complimentary\ paddleball\ ticket\ benefit\ for\ staff|complimentary\ paddleball\ ticket\ benefits\ for\ staff|complimentary\ paddleball\ ticket\ benefit\ for\ employees|complimentary\ paddleball\ ticket\ benefits\ for\ employees|complimentary\ paddleball\-ticket\-benefit|complimentary\ paddleball\-ticket\-benefits|yearly\ paddleball\ ticket\ benefit\ for\ volunteers|yearly\ paddleball\ ticket\ benefits\ for\ volunteers|yearly\ paddleball\ ticket\ benefit\ for\ dependents|yearly\ paddleball\ ticket\ benefits\ for\ dependents|yearly\ paddleball\ ticket\ benefit\ for\ staff|yearly\ paddleball\ ticket\ benefits\ for\ staff|yearly\ paddleball\ ticket\ benefit\ for\ employees|yearly\ paddleball\ ticket\ benefits\ for\ employees|yearly\ paddleball\-ticket\-benefit|yearly\ paddleball\-ticket\-benefits|paddleball\ ticket\ benefit\ for\ all\ volunteers|paddleball\ ticket\ benefits\ for\ all\ volunteers|paddleball\ ticket\ benefit\ for\ all\ dependents|paddleball\ ticket\ benefits\ for\ all\ dependents|paddleball\ ticket\ benefit\ program\ for\ volunteers|paddleball\ ticket\ benefits\ program\ for\ volunteers|paddleball\ ticket\ benefit\ program\ for\ dependents|paddleball\ ticket\ benefits\ program\ for\ dependents|paddleball\ ticket\ benefit\ plan\ for\ volunteers|paddleball\ ticket\ benefits\ plan\ for\ volunteers|paddleball\ ticket\ benefit\ plan\ for\ dependents|paddleball\ ticket\ benefits\ plan\ for\ dependents|the\ paddleball\ ticket\-benefit|free\ paddleball\-ticket\-benefit|free\ paddleball\-ticket\-benefits|monthly\ paddleball\-ticket\-benefit|monthly\ paddleball\-ticket\-benefits|our\ paddleball\-ticket\-benefit|our\ paddleball\-ticket\-benefits|your\ paddleball\-ticket\-benefit|your\ paddleball\-ticket\-benefits|with\ paddleball\-ticket\-benefit|with\ paddleball\-ticket\-benefits|includes\ paddleball\-ticket\-benefit|includes\ paddleball\-ticket\-benefits|includes\ a\ paddleball\-ticket\-benefit|includes\ a\ paddleball\-ticket\-benefits|includes\ the\ paddleball\-ticket\-benefit|includes\ the\ paddleball\-ticket\-benefits|with\ a\ paddleball\-ticket\-benefit|with\ a\ paddleball\-ticket\-benefits|with\ the\ paddleball\-ticket\-benefit|with\ the\ paddleball\-ticket\-benefits|free\ paddleball\ ticket\-benefit|free\ paddleball\ ticket\-benefits|monthly\ paddleball\ ticket\-benefit|monthly\ paddleball\ ticket\-benefits|our\ paddleball\ ticket\-benefit|our\ paddleball\ ticket\-benefits|paddleball\-ticket\-benefit\ program|paddleball\-ticket\-benefits\ program|free\ paddleball\-ticket\-benefit\ program|monthly\ paddleball\-ticket\-benefit\ program|paddleball\-ticket\-benefit\ plan|paddleball\-ticket\-benefits\ plan|free\ paddleball\-ticket\-benefit\ plan|monthly\ paddleball\-ticket\-benefit\ plan|paddleball\-ticket\-benefit\ package|paddleball\-ticket\-benefits\ package|free\ paddleball\-ticket\-benefit\ package|monthly\ paddleball\-ticket\-benefit\ package|\(paddleball\-ticket\-benefit\)|\(paddleball\-ticket\-benefits\)|\(paddleball\ ticket\ benefits\)|\(paddleball\-ticket\ benefit\)|\(paddleball\-ticket\ benefits\)|paddleball\-ticket\-benefit\.\.\.|paddleball\-ticket\-benefits\.\.\.|excellent\ paddleball\ ticket\ benefit|excellent\ paddleball\ ticket\ benefits|excellent\ paddleball\-ticket\-benefit|excellent\ paddleball\-ticket\-benefits|generous\ paddleball\-ticket\-benefit|generous\ paddleball\-ticket\-benefits|a\ generous\ paddleball\ ticket\ benefits|a\ generous\ paddleball\-ticket\-benefit|a\ generous\ paddleball\-ticket\-benefits|the\ generous\ paddleball\ ticket\ benefit|the\ generous\ paddleball\ ticket\ benefits|the\ generous\ paddleball\-ticket\-benefit|the\ generous\ paddleball\-ticket\-benefits|great\ paddleball\-ticket\-benefit|great\ paddleball\-ticket\-benefits|fantastic\ paddleball\ ticket\ benefit|fantastic\ paddleball\ ticket\ benefits|fantastic\ paddleball\-ticket\-benefit|fantastic\ paddleball\-ticket\-benefits|amazing\ paddleball\-ticket\-benefit|amazing\ paddleball\-ticket\-benefits|superb\ paddleball\ ticket\ benefit|superb\ paddleball\ ticket\ benefits|superb\ paddleball\-ticket\-benefit|superb\ paddleball\-ticket\-benefits|outstanding\ paddleball\-ticket\-benefit|outstanding\ paddleball\-ticket\-benefits|incredible\ paddleball\ ticket\ benefit|incredible\ paddleball\ ticket\ benefits|incredible\ paddleball\-ticket\-benefit|incredible\ paddleball\-ticket\-benefits|paddleball\ ticket\ benefit\ provided\ to\ staff|paddleball\ ticket\ benefits\ provided\ to\ staff|paddleball\ ticket\ benefit\ provided\ to\ employees|paddleball\ ticket\ benefits\ provided\ to\ employees|paddleball\ ticket\ benefit\ provided\ to\ all\ staff|paddleball\ ticket\ benefits\ provided\ to\ all\ staff|paddleball\ ticket\ benefit\ provided\ to\ all\ employees|paddleball\ ticket\ benefits\ provided\ to\ all\ employees|paddleball\ ticket\ benefit\ on\ offer|paddleball\ ticket\ benefits\ on\ offer|paddleball\ ticket\ benefit\ after\ 30\ days|paddleball\ ticket\ benefits\ after\ 30\ days|paddleball\ ticket\ benefit\ after\ 60\ days|paddleball\ ticket\ benefits\ after\ 60\ days|paddleball\ ticket\ benefit\ after\ 90\ days|paddleball\ ticket\ benefits\ after\ 90\ days|paddleball\ ticket\ benefit\ after\ 3\ months|paddleball\ ticket\ benefits\ after\ 3\ months|paddleball\ ticket\ benefit\ after\ six\ months|paddleball\ ticket\ benefits\ after\ six\ months|paddleball\ ticket\ benefit\ valued\ at\ \$500|paddleball\ ticket\ benefits\ valued\ at\ \$500|paddleball\ ticket\ benefit\ worth\ 500|paddleball\ ticket\ benefits\ worth\ 500|paddleball\ ticket\ benefit\ worth\ 500\ dollars|paddleball\ ticket\ benefits\ worth\ 500\ dollars|a\ paddleball\ ticket\ benefit\ on\ offer|the\ paddleball\ ticket\ benefit\ on\ offer|paddleball﻿ticket﻿benefit|paddleball﻿ticket﻿benefits|paddleball\ ticket﻿benefit|paddleball\ ticket﻿benefits|paddleball﻿ticket\ benefit)[.!)]?$/.test(x));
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
