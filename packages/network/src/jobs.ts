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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mambo\ credit\ benefit|mambo\ credit\ benefit\ program|mambo\ credit\ provided\ benefit|mambo\ credit\ allowance\ benefit|mambo\ credit\ stipend\ benefit|mambo\ credit\ coverage\ benefit|mambo\ credit\ perk\ benefit\ program|mambo\ credit\ access\ benefit\ program|mambo\ credit\ benefit\ provided|employee\ mambo\ credit\ benefit|mambo\ credit\ benefit\ program\ provided|mambo\ credit\ benefits|mambo\ credit\ benefit\ included|mambo\ credit\ benefit\ package|includes\ mambo\ credit\ benefit|free\ mambo\ credit\ benefit|mambo\ credit\ benefit\-program|mambo\-credit\ benefit\-program|mambo\ credit\ benefit\ plan|mambo\ credit\ benefit\ offered|mambo\ credit\ benefits\ program|mambo\ credit\-benefit|mambo\-credit\ benefit|mambo\-credit\-benefit|mambo\ credit\-benefit\ program|mambo\ credit\ benefits\ package|employee\ mambo\ credit\ benefits|mambo\ credit\ benefits\ included|mambo\-credit\ benefits|mambo\ credit\ benefits\ plan|mambo\ credit\ benefits\ offered|includes\ mambo\ credit\ benefits|free\ mambo\ credit\ benefits|a\ mambo\ credit\ benefit|the\ mambo\ credit\ benefit|\(mambo\ credit\ benefit\)|mambo\ credit\ benefit\?|mambo\ credit\ benefit:|mambo\ credit\ benefits\ program\ provided|mambo–credit\ benefit|a\ mambo\ credit\ benefits|the\ mambo\ credit\ benefits|free\ mambo\ credit\ benefits\ program|includes\ mambo\ credit\ benefit\ program|free\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ available|mambo\ credit\ benefits\ available|employee\ mambo\ credit\ benefits\ program|our\ mambo\ credit\ benefit|with\ mambo\ credit\ benefit|mambo\ credit–benefit|mambo\ credit\ benefit\ for\ employees|mambo\ credit\ benefits\ for\ employees|mambo\ credit\ benefit\ for\ all\ employees|mambo\ credit\ benefits\ for\ all\ employees|mambo\ credit\ benefit\ for\ staff|mambo\ credit\ benefits\ for\ staff|mambo\ credit\ benefit\ for\ all\ staff|mambo\ credit\ benefits\ for\ all\ staff|mambo—credit\ benefit|mambo\ credit—benefit|mambo—credit\ benefits|mambo\ credit—benefits|mambo–credit\ benefits|mambo\ credit–benefits|mambo\ credit\-benefits|mambo\-credit\-benefits|mambo\ credit\-benefits\ program|mambo\-credit\ benefits\ program|mambo\-credit\ benefit\ program|mambo\-credit\ benefit\ plan|mambo\-credit\ benefits\ plan|mambo\ credit\ benefit\ programs|mambo\ credit\ benefits\ programs|mambo\ credit\ benefits\-program|mambo–credit\ benefit\ program|mambo—credit\ benefit\ program|a\ mambo\ credit\ benefit\ program|the\ mambo\ credit\ benefit\ program|a\ mambo\ credit\ benefits\ program|mambo–credit–benefit|mambo–credit–benefits|mambo—credit—benefit|mambo\ credit\ benefit\ for\ team|mambo\ credit\ benefits\ for\ team|mambo\ credit\ benefit\ for\ the\ team|mambo\ credit\ benefits\ for\ the\ team|including\ mambo\ credit\ benefit|including\ mambo\ credit\ benefits|includes\ a\ mambo\ credit\ benefit|includes\ the\ mambo\ credit\ benefit|including\ a\ mambo\ credit\ benefit|including\ the\ mambo\ credit\ benefit|your\ mambo\ credit\ benefit|mambo\ credit\ benefit\ packages|mambo\ credit\ benefit\ plans|mambo\ credit\ benefits\ packages|mambo\ credit\ benefits\ plans|mambo\ credit\ benefit\ for\ everyone|mambo\ credit\ benefits\ for\ everyone|mambo\ credit\ benefit\ for\ members|mambo\ credit\ benefit\ for\ workers|mambo—credit—benefits|mambo\ credit\ benefit\ for\ team\ members|mambo\ credit\ benefits\ for\ team\ members|mambo\ credit\ benefit\ for\ colleagues|mambo\ credit\ benefits\ for\ colleagues|mambo\ credit\ benefit\ for\ teammates|mambo\ credit\ benefits\ for\ teammates|mambo\ credit\ benefits\ for\ workers|mambo\ credit\ benefit\ for\ all\ workers|mambo\ credit\ benefit\ for\ personnel|mambo\ credit\ benefits\ for\ personnel|mambo\ credit\ benefits\ for\ all\ workers|mambo\ credit\ benefit\ for\ all\ colleagues|mambo\ credit\ benefits\ for\ all\ colleagues|mambo\ credit\ benefit\ for\ all\ teammates|mambo\ credit\ benefits\ for\ all\ teammates|mambo\ credit\ benefit\ for\ all\ personnel|mambo\ credit\ benefits\ for\ all\ personnel|mambo\ credit\ benefits\ for\ all\ members|mambo\ credit\ benefit\ for\ all\ members|mambo\ credit\ benefit\ program\ for\ employees|mambo\ credit\ benefits\ program\ for\ employees|mambo\ credit\ benefit\ plan\ for\ staff|mambo\ credit\ benefits\ plan\ for\ staff|mambo\ credit\ benefit\ program\ for\ staff|mambo\ credit\ benefit\ plan\ for\ employees|mambo\ credit\ benefits\ program\ for\ staff|mambo\ credit\ benefits\ plan\ for\ employees|mambo\ credit\ benefit\ for\ our\ staff|mambo\ credit\ benefits\ for\ our\ staff|mambo\ credit\ benefit\ for\ our\ team|mambo\ credit\ benefits\ for\ our\ team|mambo\ credit\ benefit\ for\ our\ employees|employee\ mambo\ credit\ benefit\ program|employee\ mambo\ credit\ benefit\ plan|employees\ mambo\ credit\ benefit\ program|staff\ mambo\ credit\ benefit\ program|monthly\ mambo\ credit\ benefit|monthly\ mambo\ credit\ benefits|monthly\ mambo\ credit\ benefit\ program|monthly\ mambo\ credit\ benefits\ program|monthly\ mambo\ credit\ benefit\ plan|monthly\ mambo\ credit\ benefits\ plan|free\ mambo\ credit\ benefit\ plan|free\ mambo\ credit\ benefits\ plan|mambo\ credit\ benefit\ plan\ provided|mambo\ credit\ benefits\ plan\ provided|mambo\ credit\ benefit\ package\ provided|our\ mambo\ credit\ benefits|mambo\-credit\ benefit\ for\ staff|mambo\-credit\ benefits\ for\ staff|mambo\-credit\ benefit\ for\ employees|mambo\-credit\ benefit\ for\ team|mambo\-credit\ benefit\ for\ all\ employees|mambo\-credit\ benefit\ for\ all\ staff|mambo\ credit\ benefit\ for\ contractors|mambo\ credit\ benefits\ for\ contractors|mambo\ credit\ benefit\ scheme|mambo\ credit\ benefits\ scheme|a\ mambo\-credit\-benefit|a\ mambo\-credit\ benefit|a\ mambo\ credit\-benefit|the\ mambo\-credit\-benefit|the\ mambo\-credit\ benefits|the\ mambo\ credit\-benefits|the\ mambo\-credit\-benefits|mambo\-credit\ benefits\ programs|mambo\-credit\-benefits\ programs|mambo\ credit\-benefits\ programs|annual\ mambo\ credit\ benefit|annual\ mambo\ credit\ benefits|annual\ mambo\ credit\ benefit\ program|annual\ mambo\ credit\ benefit\ plan|mambo\ credit\ benefit\ for\ interns|mambo\ credit\ benefits\ for\ interns|mambo\ credit\ benefit\ program\ for\ interns|generous\ mambo\ credit\ benefit|generous\ mambo\ credit\ benefits|mambo\ credit\ benefit\ for\ you|mambo\ credit\ benefits\ for\ you|with\ a\ mambo\ credit\ benefit|with\ a\ mambo\ credit\ benefits|mambo\ credit\ benefit\ program\ for\ team|mambo\ credit\ benefits\ program\ for\ team|mambo\ credit\ benefit\ plan\ for\ team|mambo\ credit\ benefits\ plan\ for\ team|mambo\ credit\ benefit\ program\ for\ the\ team|mambo\ credit\ benefit\ plan\ for\ the\ team|mambo\ credit\ benefit\ program\ for\ our\ team|mambo\ credit\ benefit\ plan\ for\ our\ team|mambo\ credit\ benefit\ package\ for\ team|mambo\ credit\ benefits\ package\ for\ team|mambo\ credit\ benefit\ programs\ for\ team|mambo\ credit\ benefit\ plans\ for\ team|mambo\ credit\ benefit\ for\ new\ hires|mambo\ credit\ benefits\ for\ new\ hires|mambo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ mambo\ credit\ benefit|quarterly\ mambo\ credit\ benefits|quarterly\ mambo\ credit\ benefit\ program|quarterly\ mambo\ credit\ benefit\ plan|mambo\ credits\ benefit|mambo\ credits\ benefits|mambo\ credit\ benefit\ monthly|mambo\ credit\ benefits\ monthly|wellness\ mambo\ credit\ benefit|mambo\ credit\ benefit\.\.\.|mambo\ credit\ benefit\ program\ for\ all\ employees|mambo\ credit\ benefit\ plan\ for\ all\ staff|mambo\ credit\ benefit\ package\ for\ employees|mambo\ credit\ benefit\ program\ for\ contractors|mambo\ credit\ benefit\ scheme\ for\ employees|mambo\ credit\ benefit\ for\ all\ team\ members|mambo\ credit\ benefit\ available\ for\ employees|mambo\ credit\ benefit\ included\ for\ staff|mambo\ credit\ benefit\ stipend|mambo\ credit\ benefit\ of\ \$100|mambo\ credit\ benefits\ program\ for\ all\ employees|mambo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ mambo\ credit\ benefit|free\ monthly\ mambo\ credit\ benefits|monthly\ free\ mambo\ credit\ benefit|free\ weekly\ mambo\ credit\ benefit|free\ annual\ mambo\ credit\ benefit|free\ quarterly\ mambo\ credit\ benefit|weekly\ mambo\ credit\ benefit|weekly\ mambo\ credit\ benefits|daily\ mambo\ credit\ benefit|daily\ mambo\ credit\ benefits|generous\ mambo\ credit\ benefit\ program|generous\ mambo\ credit\ benefits\ program|generous\ mambo\ credit\ benefit\ plan|generous\ mambo\ credit\ benefit\ package|monthly\ mambo\ credit\ benefit\ package|monthly\ mambo\ credit\ benefits\ package|annual\ mambo\ credit\ benefit\ package|quarterly\ mambo\ credit\ benefit\ package|weekly\ mambo\ credit\ benefit\ package|monthly\ mambo\ credit\ stipend\ benefit|mambo\ credit\ benefit\ entitlement|mambo\ credit\ benefits\ entitlement|mambo\ credit\ benefit\ offer|mambo\ credit\ benefits\ offer|mambo\ credit\ benefit\ perk|mambo\ credit\ benefits\ perk|mambo\ credit\ benefit\ available\ for\ staff|mambo\ credit\ benefit\ \(included\)|mambo\ credit\ benefits\ \(included\)|free\ mambo\ credit\ benefit\ for\ staff|free\ mambo\ credit\ benefits\ for\ staff|free\ mambo\ credit\ benefit\ for\ employees|free\ mambo\ credit\ benefits\ for\ employees|free\ mambo\ credit\ benefit\ for\ team|free\ mambo\ credit\ benefit\ for\ all\ staff|free\ mambo\ credit\ benefit\ for\ our\ staff|free\ mambo\ credit\ benefit\ for\ our\ team|our\ mambo\ credit\ benefit\ program|our\ mambo\ credit\ benefits\ program|our\ mambo\ credit\ benefit\ plan|our\ mambo\ credit\ benefits\ plan|our\ mambo\ credit\ benefit\ package|our\ mambo\ credit\ benefits\ package|your\ mambo\ credit\ benefit\ program|your\ mambo\ credit\ benefit\ plan|mambo\ credit\ benefit\ for\ remote\ staff|mambo\ credit\ benefits\ for\ remote\ staff|mambo\ credit\ benefit\ for\ remote\ employees|mambo\ credit\ benefits\ for\ remote\ employees|mambo\ credit\ benefit\ for\ remote\ team|mambo\ credit\ benefit\ for\ remote\ workers|mambo\ credit\ benefit\ for\ remote\ team\ members|remote\ mambo\ credit\ benefit|remote\ mambo\ credit\ benefits|remote\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ for\ hybrid\ staff|mambo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ mambo\ credit\ benefit|mambo\ credit\ benefit\ for\ on\-site\ staff|staff\ mambo\ credit\ benefit|staff\ mambo\ credit\ benefits|mambo\ credit\ benefit\ schemes|mambo\ credit\ benefits\ schemes|mambo\ credit\ benefit\ of\ \$50|mambo\ credit\ benefits\ of\ \$50|mambo\ credit\ benefit\ of\ \$25|mambo\ credit\ benefit\ of\ \$200|monthly\ free\ mambo\ credit\ benefits|free\ monthly\ mambo\ credit\ benefit\ program|with\ mambo\ credit\ benefits|with\ the\ mambo\ credit\ benefit|with\ the\ mambo\ credit\ benefits|our\ mambo\ credit\ benefit\ for\ staff|our\ mambo\ credit\ benefits\ for\ staff|our\ mambo\ credit\ benefit\ for\ employees|our\ mambo\ credit\ benefit\ for\ team|your\ mambo\ credit\ benefit\ for\ staff|mambo\ credit\ benefits\ provided|mambo\ credit\ benefit\ provided\ for\ staff|weekly\ mambo\ credit\ benefit\ program|weekly\ mambo\ credit\ benefits\ program|weekly\ mambo\ credit\ benefit\ plan|daily\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ for\ part\-timers|mambo\ credit\ benefits\ for\ part\-timers|mambo\ credit\ benefit\ for\ part\-time\ staff|mambo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ mambo\ credit\ benefit|complimentary\ mambo\ credit\ benefits|mambo\ credit\ benefit\ for\ vendors|mambo\ credit\ benefits\ for\ vendors|mambo\ credit\ benefit\ onsite|mambo\ credit\ benefits\ onsite|mambo\ credit\ benefit\ on\-site|mambo\ credit\ benefit\ for\ seasonal\ staff|mambo\ credit\ benefits\ for\ seasonal\ staff|mambo\ credit\ benefit\ for\ temporary\ staff|mambo\ credit\ benefits\ for\ temporary\ staff|mambo\ credit\ benefit\ for\ contract\ staff|mambo\ credit\ benefits\ for\ contract\ staff|mambo\ credit\ benefits\ for\ on\-site\ staff|mambo\ credit\ benefits\ for\ on\-site\ employees|mambo\ credit\ benefits\ for\ hybrid\ staff|mambo\ credit\ benefits\ for\ hybrid\ employees|mambo\ credit\ benefit\ for\ hybrid\ team|mambo\ credit\ benefits\ for\ hybrid\ team|mambo\ credit\ benefits\ for\ remote\ workers|mambo\ credit\ benefit\ for\ on\-site\ team|mambo\ credit\ benefits\ for\ on\-site\ team|mambo\ credit\ benefit\ for\ on\-site\ workers|mambo\ credit\ benefits\ for\ on\-site\ workers|mambo\ credit\ benefit\ included\ for\ everyone|mambo\ credit\ benefits\ included\ for\ everyone|mambo\ credit\ benefit\ \(free\)|mambo\ credit\ benefits\ \(free\)|mambo\ credit\ benefit\ for\ seasonal\ employees|mambo\ credit\ benefit\ for\ temporary\ employees|seasonal\ mambo\ credit\ benefit|temporary\ mambo\ credit\ benefit|mambo\ credit\ benefit\ for\ seasonal\ workers|mambo\ credit\ benefits\ for\ seasonal\ workers|mambo\ credit\ benefit\ for\ contract\ workers|mambo\ credit\ benefits\ for\ contract\ workers|mambo\ credit\ benefit\ for\ hybrid\ workers|mambo\ credit\ benefits\ for\ hybrid\ workers|mambo\ credit\ benefit\ options|mambo\ credit\ benefits\ options|mambo\ credit\ benefit\ option|mambo\ credit\ benefit\ for\ volunteers|mambo\ credit\ benefits\ for\ volunteers|mambo\ credit\ benefits\?|mambo\ credit\ benefits:|mambo\ credit\ benefits\.|mambo\ credit\ benefits!|mambo\ credit\ benefits\)|mambo\ credit\ benefit\ included\ for\ all|employees\ mambo\ credit\ benefit|employees\ mambo\ credit\ benefits|a\ mambo\ credit\ benefit\ for\ employees|a\ mambo\ credit\ benefit\ for\ staff|the\ mambo\ credit\ benefit\ for\ employees|the\ mambo\ credit\ benefit\ for\ staff|mambo\ credit\ benefit\ for\ the\ whole\ team|mambo\ credit\ benefits\ for\ the\ whole\ team|mambo\ credit\ benefit\ for\ everybody|mambo\ credit\ benefits\ for\ everybody|paid\ mambo\ credit\ benefit|paid\ mambo\ credit\ benefits|mambo\ credit\ benefit\ reimbursement|mambo\ credit\ benefits\ reimbursement|mambo\ credit\ benefit\ for\ new\ staff|mambo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ mambo\ credit\ benefit|includes\ generous\ mambo\ credit\ benefit|mambo\ credit\ benefit\ for\ new\ employees|mambo\ credit\ benefits\ for\ new\ employees|mambo\ credit\ benefit\ for\ all|mambo\ credit\ benefits\ for\ all|mambo\ credit\ benefit\ for\ the\ staff|mambo\ credit\ benefits\ for\ the\ staff|mambo\ credit\ benefit\ for\ the\ employees|mambo\ credit\ benefits\ for\ the\ employees|mambo\ credit\ benefit\ for\ people|mambo\ credit\ benefits\ for\ people|mambo\ credit\ benefit\ for\ the\ office|mambo\ credit\ benefits\ for\ the\ office|offers\ mambo\ credit\ benefit|offers\ mambo\ credit\ benefits|mambo\ credit\ benefit\ at\ no\ cost|mambo\ credit\ benefits\ at\ no\ cost|mambo\ credit\ benefit\ annually|mambo\ credit\ benefits\ annually|mambo\ credit\ benefit\ yearly|mambo\ credit\ benefits\ yearly|mambo\ credit\ benefit\ for\ staff\ members|mambo\ credit\ benefits\ for\ staff\ members|mambo\ credit\ benefit\ of\ \$75|mambo\ credit\ benefit\ of\ \$150|mambo\ credit\ benefit\ of\ \$1000|yearly\ mambo\ credit\ benefit|yearly\ mambo\ credit\ benefits|we\ offer\ a\ mambo\ credit\ benefit|we\ offer\ mambo\ credit\ benefit|mambo\ credit\ benefit\ applies|mambo\ credit\ benefits\ apply|mambo\ credit\ benefit\ eligibility|mambo\ credit\ benefits\ eligibility|mambo\ credit\ benefit\ for\ freelancers|mambo\ credit\ benefits\ for\ freelancers|mambo\ credit\ benefit\ for\ gig\ workers|mambo\ credit\ benefit\ for\ shift\ workers|mambo\ credit\ benefit\ for\ night\ staff|mambo\ credit\ benefit\ for\ weekend\ staff|mambo\ credit\ benefit\ for\ hourly\ staff|mambo\ credit\ benefit\ for\ managers|mambo\ credit\ benefit\ for\ directors|mambo\ credit\ benefit\ for\ drivers|mambo\ credit\ benefit\ for\ nurses|mambo\ credit\ benefit\ for\ trainees|mambo\ credit\ benefit\ for\ part\-time\ workers|mambo\ credit\ benefits\ for\ part\-time\ workers|mambo\ credit\ benefit\ for\ full\-time\ workers|mambo\ credit\ benefits\ for\ full\-time\ workers|mambo\ credit\ benefit\ for\ our\ contractors|mambo\ credit\ benefits\ for\ our\ contractors|mambo\ credit\ benefit\ of\ \$250|mambo\ credit\ benefit\ of\ \$300|mambo\ credit\ benefit\ worth\ \$100|mambo\ credit\ benefit\ worth\ \$500|mambo\ credit\ benefit\ up\ to\ \$100|mambo\ credit\ benefits\ up\ to\ \$100|mambo\ credit\ benefit\ \(monthly\)|mambo\ credit\ benefits\ \(monthly\)|mambo\ credit\ benefit\ \(remote\)|mambo\ credit\ benefit\ \(for\ employees\)|mambo\ credit\ benefit\ subsidy|mambo\ credit\ benefit\ discount|mambo\ credit\ benefit\ voucher|subsidized\ mambo\ credit\ benefit|subsidized\ mambo\ credit\ benefits|company\ mambo\ credit\ benefit|company\ mambo\ credit\ benefits|mambo\ credit\ benefit\ –\ program|mambo\ credit\ benefit\ –\ included|mambo\ credit\ benefit!!|mambo\ credit\ benefits!!|mambo\ credit\ benefit!\?|mambo\ credit\ benefit\ for\ students|mambo\ credit\ benefits\ for\ students|mambo\ credit\ benefit\ for\ learners|mambo\ credit\ benefits\ for\ learners|mambo\ credit\ benefit\ for\ pupils|mambo\ credit\ benefit\ for\ teachers|mambo\ credit\ benefit\ for\ parents|mambo\ credit\ benefit\ for\ graduates|mambo\ credit\ benefit\ for\ alumni|mambo\ credit\ benefit\ for\ a\ student|student\ mambo\ credit\ benefit|student\ mambo\ credit\ benefits|mambo\ credit\ benefit\ credit|mambo\ credit\ benefits\ credit|mambo\ credit\ benefit\ credits|mambo\ credit\ benefit\ worth\ \$250|mambo\ credit\ benefits\ worth\ \$250|mambo\ credit\ benefit\ worth\ \$50|mambo\ credit\ benefit\ worth\ \$200|mambo\ credit\ benefit\ worth\ \$75|mambo\ credit\ benefit\ worth\ \$150|mambo\ credit\ benefit\ of\ \$500|mambo\ credit\ benefits\ of\ \$500|mambo\ credit\ benefit\ up\ to\ \$250|mambo\ credit\ benefits\ up\ to\ \$250|mambo\ credit\ benefit\ allowance|mambo\ credit\ benefits\ allowance|mambo\ credit\ benefit\ cashback|mambo\ credit\ benefit\ rebate|mambo\ credit\ benefit\ refund|mambo\ credit\ benefit\-programs|mambo\ credit\ benefits\-programs|mambo\ credit\ benefit\-plans|mambo\ credit\ benefit\-packages|mambo\ credit\ benefit–program|mambo\ credit\ benefit–programs|mambo\ credit\ benefit–plan|mambo\ credit\ benefit–plans|mambo\ credit\ benefit–package|mambo\ credit\ benefit–packages|mambo\ credit\ benefits–program|mambo\ credit\ benefits–programs|mambo\ credit\ benefit—program|mambo\ credit\ benefit—programs|mambo\ credit\ benefit—plan|mambo\ credit\ benefit—package|mambo\ credit\ benefit\ \(staff\)|mambo\ credit\ benefits\ \(staff\)|mambo\ credit\ benefit\ \(employees\)|mambo\ credit\ benefit\ \(team\)|mambo\ credit\ benefit\ \(all\ staff\)|mambo\ credit\ benefit\ \(everyone\)|mambo\ credit\ benefit\ \(for\ staff\)|no\ mambo\ credit\ benefit|no\ mambo\ credit\ benefits|mambo\ credit\ benefit\ policy|mambo\ credit\ benefits\ policy|mambo\ credit\ benefit\ policies|mambo\ credit\ benefits–plan|mambo\ credit\ benefits–plans|mambo\ credit\ benefits–package|mambo\ credit\ benefits–packages|mambo\ credit\ benefits—program|mambo\ credit\ benefits—programs|mambo\ credit\ benefits—plan|mambo\ credit\ benefits—plans|mambo\ credit\ benefits—package|mambo\ credit\ benefits—packages|mambo\ credit\ benefit—plans|mambo\ credit\ benefit—packages|mambo\ credit\ benefit\-perk|mambo\ credit\ benefit\-perks|mambo\ credit\ benefits\-perk|mambo\ credit\ benefit\-scheme|mambo\ credit\ benefit\-schemes|mambo\ credit\ benefit\-option|mambo\ credit\ benefit\-options|mambo\ credit\ benefit\-policy|mambo\ credit\ benefit\-policies|mambo\ credit\ benefit\-entitlement|mambo\ credit\ benefit\-reimbursement|mambo\ credit\ benefit\-stipend|mambo\ credit\ benefit\-allowance|a\ mambo\ credit\ benefit\ plan|a\ mambo\ credit\ benefit\ plans|a\ mambo\ credit\ benefit\ package|a\ mambo\ credit\ benefit\ packages|a\ mambo\ credit\ benefits\ plan|a\ mambo\ credit\ benefits\ package|a\ mambo\ credit\ benefit\ perk|a\ mambo\ credit\ benefit\ scheme|a\ mambo\ credit\ benefit\ policy|the\ mambo\ credit\ benefit\ plan|the\ mambo\ credit\ benefit\ package|the\ mambo\ credit\ benefits\ plan|the\ mambo\ credit\ benefits\ package|the\ mambo\ credit\ benefit\ perk|the\ mambo\ credit\ benefit\ scheme|mambo\ credit\ benefit\ today|mambo\ credit\ benefits\ today|mambo\ credit\ benefit\ now|mambo\ credit\ benefits\ now|mambo\ credit\ benefit\ plan\ today|mambo\ credit\ benefit\ program\ today|mambo\ credit\ benefit\ of\ \$400|mambo\ credit\ benefits\ of\ \$400|mambo\ credit\ benefit\ worth\ \$400|mambo\ credit\ benefits\ worth\ \$400|mambo\ credit\ benefit\ up\ to\ \$400|mambo\ credit\ benefits\ up\ to\ \$400|mambo\ credit\ benefit\ of\ \$600|mambo\ credit\ benefits\ of\ \$600|mambo\ credit\ benefit\ worth\ \$600|mambo\ credit\ benefits\ worth\ \$600|mambo\ credit\ benefit\ up\ to\ \$600|mambo\ credit\ benefits\ up\ to\ \$600|mambo\ credit\ benefit\ of\ \$800|mambo\ credit\ benefits\ of\ \$800|mambo\ credit\ benefit\ worth\ \$800|mambo\ credit\ benefits\ worth\ \$800|mambo\ credit\ benefit\ up\ to\ \$800|mambo\ credit\ benefits\ up\ to\ \$800|mambo\ credit\ benefit\ for\ dads|mambo\ credit\ benefits\ for\ dads|mambo\ credit\ benefit\ for\ fathers|mambo\ credit\ benefits\ for\ fathers|mambo\ credit\ benefits\ for\ parents|mambo\ credit\ benefit\ for\ crew|mambo\ credit\ benefits\ for\ crew|mambo\ credit\ benefit\ for\ aides|mambo\ credit\ benefits\ for\ aides|mambo\ credit\ benefit\ for\ temps|mambo\ credit\ benefits\ for\ temps|mambo\ credit\ benefit\ for\ helpers|mambo\ credit\ benefits\ for\ helpers|mambo\ credit\ benefit\ for\ apprentices|mambo\ credit\ benefits\ for\ apprentices|mambo\ credit\ benefit\ for\ applicants|mambo\ credit\ benefits\ for\ applicants|mambo\ credit\ benefit\ for\ candidates|mambo\ credit\ benefits\ for\ candidates|mambo\ credit\ benefit\ for\ executives|mambo\ credit\ benefits\ for\ executives|mambo\ credit\ benefit\ bonus|mambo\ credit\ benefits\ bonus|mambo\ credit\ benefit\ grant|mambo\ credit\ benefits\ grant|mambo\ credit\ benefit\ points|mambo\ credit\ benefits\ points|mambo\ credit\ benefit\ reward|mambo\ credit\ benefits\ reward|mambo\ credit\ benefit\ coverage|mambo\ credit\ benefits\ coverage|mambo\ credit\ benefit\ fund|mambo\ credit\ benefits\ fund|mambo\ credit\ benefit\ support|mambo\ credit\ benefits\ support|additional\ mambo\ credit\ benefit|additional\ mambo\ credit\ benefits|extra\ mambo\ credit\ benefit|extra\ mambo\ credit\ benefits|mambo\ credit\ benefit\ \$400|mambo\ credit\ benefits\ \$400|mambo\ credit\ benefit\ \$600|mambo\ credit\ benefits\ \$600|mambo\ credit\ benefit\ \$800|mambo\ credit\ benefits\ \$800|mambo\ credit\ benefit\ \$900|mambo\ credit\ benefits\ \$900|mambo\ credit\ benefit\ of\ \$900|mambo\ credit\ benefits\ of\ \$900|mambo\ credit\ benefit\ worth\ \$900|mambo\ credit\ benefits\ worth\ \$900|mambo\ credit\ benefit\ up\ to\ \$900|mambo\ credit\ benefits\ up\ to\ \$900|mambo\ credit\ benefit\ for\ moms|mambo\ credit\ benefits\ for\ moms|mambo\ credit\ benefit\ for\ mothers|mambo\ credit\ benefits\ for\ mothers|mambo\ credit\ benefit\ for\ kids|mambo\ credit\ benefits\ for\ kids|mambo\ credit\ benefit\ for\ children|mambo\ credit\ benefits\ for\ children|mambo\ credit\ benefit\ for\ seniors|mambo\ credit\ benefits\ for\ seniors|mambo\ credit\ benefit\ for\ retirees|mambo\ credit\ benefits\ for\ retirees|mambo\ credit\ benefit\ for\ veterans|mambo\ credit\ benefits\ for\ veterans|mambo\ credit\ benefit\ for\ spouses|mambo\ credit\ benefits\ for\ spouses|mambo\ credit\ benefit\ for\ partners|mambo\ credit\ benefits\ for\ partners|mambo\ credit\ benefit\ for\ families|mambo\ credit\ benefits\ for\ families|mambo\ credit\ benefit\ for\ dependents|mambo\ credit\ benefits\ for\ dependents|mambo\ credit\ benefit\ card|mambo\ credit\ benefits\ card|mambo\ credit\ benefit\ pass|mambo\ credit\ benefits\ pass|mambo\ credit\ benefit\ access|mambo\ credit\ benefits\ access|mambo\ credit\ benefit\ entry|mambo\ credit\ benefits\ entry|mambo\ credit\ benefit\ \$1000|mambo\ credit\ benefits\ \$1000|mambo\ credit\ benefit\ worth\ \$1000|mambo\ credit\ benefits\ worth\ \$1000|mambo\ credit\ benefit\ up\ to\ \$1000|mambo\ credit\ benefits\ up\ to\ \$1000|mambo\ credit\ benefit\ \$125|mambo\ credit\ benefits\ \$125|mambo\ credit\ benefit\ \$175|mambo\ credit\ benefits\ \$175|mambo\ credit\ benefit\ for\ grandparents|mambo\ credit\ benefits\ for\ grandparents|mambo\ credit\ benefit\ for\ toddlers|mambo\ credit\ benefits\ for\ toddlers|mambo\ credit\ benefit\ for\ infants|mambo\ credit\ benefits\ for\ infants|mambo\ credit\ benefit\ for\ babies|mambo\ credit\ benefits\ for\ babies|mambo\ credit\ benefit\ for\ teens|mambo\ credit\ benefits\ for\ teens|mambo\ credit\ benefit\ for\ teenagers|mambo\ credit\ benefits\ for\ teenagers|mambo\ credit\ benefit\ for\ adults|mambo\ credit\ benefits\ for\ adults|mambo\ credit\ benefit\ for\ women|mambo\ credit\ benefits\ for\ women|mambo\ credit\ benefit\ for\ men|mambo\ credit\ benefits\ for\ men|mambo\ credit\ benefit\ for\ girls|mambo\ credit\ benefits\ for\ girls|mambo\ credit\ benefit\ for\ boys|mambo\ credit\ benefits\ for\ boys|mambo\ credit\ benefit\ ticket|mambo\ credit\ benefits\ ticket|mambo\ credit\ benefits\ voucher|mambo\ credit\ benefit\ membership|mambo\ credit\ benefits\ membership|mambo\ credit\ benefit\ subscription|mambo\ credit\ benefits\ subscription|mambo\ credit\ benefit\ \$1500|mambo\ credit\ benefits\ \$1500|mambo\ credit\ benefit\ worth\ \$1500|mambo\ credit\ benefits\ worth\ \$1500|mambo\ credit\ benefit\ up\ to\ \$1500|mambo\ credit\ benefits\ up\ to\ \$1500|mambo\ credit\ benefit\ \$225|mambo\ credit\ benefits\ \$225|mambo\ credit\ benefit\ \$275|mambo\ credit\ benefits\ \$275|mambo\ credit\ benefit\ is\ included|mambo\ credit\ benefits\ are\ included|mambo\ credit\ benefit\ is\ provided|mambo\ credit\ benefits\ are\ provided|mambo\ credit\ benefit\ \-\ included|mambo\ credit\ benefits\ \-\ included|mambo\ credit\ benefit\ \-\ provided|mambo\ credit\ benefits\ \-\ provided|a\ monthly\ mambo\ credit\ benefit|a\ monthly\ mambo\ credit\ benefits|the\ monthly\ mambo\ credit\ benefit|mambo\ credit\ benefit\ per\ month|mambo\ credit\ benefits\ per\ month|mambo\ credit\ benefit\ per\ year|mambo\ credit\ benefits\ per\ year|mambo\ credit\ benefit\ \(worth\ \$100\)|mambo\ credit\ benefits\ \(worth\ \$100\)|mambo\ credit\ benefit\ \&\ more|mambo\ credit\ benefits\ \&\ more|mambo\ credit\ benefit\ from\ day\ one|mambo\ credit\ benefits\ from\ day\ one|mambo\ credit\ benefit\ for\ every\ employee|mambo\ credit\ benefits\ for\ every\ employee|mambo\ credit\ benefit\ for\ each\ employee|mambo\ credit\ benefits\ for\ each\ employee|mambo\ credit\ benefit\ for\ every\ worker|mambo\ credit\ benefits\ for\ every\ worker|mambo\ credit\ benefit\ for\ each\ worker|mambo\ credit\ benefits\ for\ each\ worker|mambo\ credit\ benefit\ for\ employee|mambo\ credit\ benefits\ for\ employee|mambo\ credit\ benefit\ for\ worker|mambo\ credit\ benefits\ for\ worker|mambo\ credit\ benefit\ for\ all\ the\ staff|mambo\ credit\ benefits\ for\ all\ the\ staff|mambo\ credit\ benefit\ for\ all\ the\ employees|mambo\ credit\ benefits\ for\ all\ the\ employees|mambo\ credit\ benefit\ perks|mambo\ credit\ benefits\ perks|mambo\ credit\ benefit\ weekly|mambo\ credit\ benefits\ weekly|mambo\ credit\ benefit\ \$700|mambo\ credit\ benefits\ \$700|mambo\ credit\ benefit\ \$500|mambo\ credit\ benefits\ \$500|mambo\ credit\ benefit\ worth\ \$950|mambo\ credit\ benefits\ worth\ \$950|mambo\ credit\ benefit\ worth\ \$700|mambo\ credit\ benefits\ worth\ \$700|mambo\ credit\ benefit\ up\ to\ \$700|mambo\ credit\ benefits\ up\ to\ \$700|mambo\ credit\ benefit\ for\ sons|mambo\ credit\ benefits\ for\ sons|mambo\ credit\ benefit\ for\ daughters|mambo\ credit\ benefits\ for\ daughters|mambo\ credit\ benefit\ for\ siblings|mambo\ credit\ benefits\ for\ siblings|mambo\ credit\ benefit\ for\ brothers|mambo\ credit\ benefits\ for\ brothers|mambo\ credit\ benefit\ for\ sisters|mambo\ credit\ benefits\ for\ sisters|mambo\ credit\ benefit\ for\ husbands|mambo\ credit\ benefits\ for\ husbands|mambo\ credit\ benefit\ for\ wives|mambo\ credit\ benefits\ for\ wives|mambo\ credit\ benefit\ for\ grandchildren|mambo\ credit\ benefits\ for\ grandchildren|mambo\ credit\ benefit\ for\ nieces|mambo\ credit\ benefits\ for\ nieces|mambo\ credit\ benefit\ for\ nephews|mambo\ credit\ benefits\ for\ nephews|mambo\ credit\ benefit\ for\ uncles|mambo\ credit\ benefits\ for\ uncles|mambo\ credit\ benefit\ for\ aunts|mambo\ credit\ benefits\ for\ aunts|mambo\ credit\ benefit\ for\ cousins|mambo\ credit\ benefits\ for\ cousins|mambo\ credit\ benefit\ wallet|mambo\ credit\ benefits\ wallet|mambo\ credit\ benefit\ gift|mambo\ credit\ benefits\ gift|mambo\ credit\ benefit\ coupon|mambo\ credit\ benefits\ coupon|mambo\ credit\ benefit\ deal|mambo\ credit\ benefits\ deal|mambo\ credit\ benefit\ credit\ card|mambo\ credit\ benefits\ credit\ card|mambo\ credit\ benefit\ gift\ card|mambo\ credit\ benefits\ gift\ card|mambo\ credit\ benefit\ \$2000|mambo\ credit\ benefits\ \$2000|mambo\ credit\ benefit\ worth\ \$2000|mambo\ credit\ benefits\ worth\ \$2000|mambo\ credit\ benefit\ up\ to\ \$2000|mambo\ credit\ benefits\ up\ to\ \$2000|mambo\ credit\ benefit\ \$325|mambo\ credit\ benefits\ \$325|mambo\ credit\ benefit\ \$375|mambo\ credit\ benefits\ \$375|mambo\ credit\ benefit…|mambo\ credit\ benefits…|mambo\ credit\ benefit\ …|mambo\ credit\ benefits\ …|mambo\ credit\ benefit\-|mambo\ credit\ benefits\-|mambo\ credit\ benefit\ \-|mambo\ credit\ benefits\ \-|mambo\ credit\ benefit–|mambo\ credit\ benefits–|mambo\ credit\ benefit—|mambo\ credit\ benefits—|mambo\ credit\ benefit\ wallet\ for\ employees|mambo\ credit\ benefits\ wallet\ for\ employees|mambo\ credit\ benefit\ wallet\ for\ staff|mambo\ credit\ benefits\ wallet\ for\ staff|mambo\ credit\ benefit\ for\ in\-laws|mambo\ credit\ benefits\ for\ in\-laws|mambo\ credit\ benefit\ for\ stepchildren|mambo\ credit\ benefits\ for\ stepchildren|mambo\ credit\ benefit\ for\ stepkids|mambo\ credit\ benefits\ for\ stepkids|mambo\ credit\ benefit\ for\ foster\ children|mambo\ credit\ benefits\ for\ foster\ children|mambo\ credit\ benefit\ for\ adopted\ children|mambo\ credit\ benefits\ for\ adopted\ children|mambo\ credit\ benefit\ for\ godchildren|mambo\ credit\ benefits\ for\ godchildren|mambo\ credit\ benefit\ for\ grandsons|mambo\ credit\ benefits\ for\ grandsons|mambo\ credit\ benefit\ for\ granddaughters|mambo\ credit\ benefits\ for\ granddaughters|mambo\ credit\ benefit\ for\ great\-grandchildren|mambo\ credit\ benefits\ for\ great\-grandchildren|mambo\ credit\ benefit\ for\ parents\-in\-law|mambo\ credit\ benefits\ for\ parents\-in\-law|mambo\ credit\ benefit\ for\ mothers\-in\-law|mambo\ credit\ benefits\ for\ mothers\-in\-law|mambo\ credit\ benefit\ for\ fathers\-in\-law|mambo\ credit\ benefits\ for\ fathers\-in\-law|mambo\ credit\ benefit\ for\ sisters\-in\-law|mambo\ credit\ benefits\ for\ sisters\-in\-law|mambo\ credit\ benefit\ for\ brothers\-in\-law|mambo\ credit\ benefits\ for\ brothers\-in\-law|mambo\ credit\ benefit\ check|mambo\ credit\ benefits\ check|mambo\ credit\ benefit\ payout|mambo\ credit\ benefits\ payout|mambo\ credit\ benefit\ app|mambo\ credit\ benefits\ app|mambo\ credit\ benefit\ portal|mambo\ credit\ benefits\ portal|mambo\ credit\ benefit\ account|mambo\ credit\ benefits\ account|mambo\ credit\ benefit\ balance|mambo\ credit\ benefits\ balance|mambo\ credit\ benefit\ \$2500|mambo\ credit\ benefits\ \$2500|mambo\ credit\ benefit\ worth\ \$2500|mambo\ credit\ benefits\ worth\ \$2500|mambo\ credit\ benefit\ up\ to\ \$2500|mambo\ credit\ benefits\ up\ to\ \$2500|mambo\ credit\ benefit\ \$100|mambo\ credit\ benefits\ \$100|mambo\ credit\ benefit\ \$425|mambo\ credit\ benefits\ \$425|mambo\ credit\ benefit\ \$475|mambo\ credit\ benefits\ \$475|mambo\ credit\ benefit\ each\ month|mambo\ credit\ benefits\ each\ month|mambo\ credit\ benefit\ every\ month|mambo\ credit\ benefits\ every\ month|mambo\ credit\ benefit\ each\ year|mambo\ credit\ benefits\ each\ year|mambo\ credit\ benefit\ every\ year|mambo\ credit\ benefits\ every\ year|mambo\ credit\ benefit\ each\ week|mambo\ credit\ benefits\ each\ week|mambo\ credit\ benefit\ every\ week|mambo\ credit\ benefits\ every\ week|mambo\ credit\ benefit\ each\ day|mambo\ credit\ benefits\ each\ day|mambo\ credit\ benefit\ every\ day|mambo\ credit\ benefits\ every\ day|mambo\ credit\ benefit\ per\ week|mambo\ credit\ benefits\ per\ week|mambo\ credit\ benefit\ per\ day|mambo\ credit\ benefits\ per\ day|mambo\ credit\ benefit;|mambo\ credit\ benefits;|mambo\ credit\ benefit,|mambo\ credit\ benefits,|mambo\ credit\ benefit\ check\ for\ employees|mambo\ credit\ benefits\ check\ for\ employees|mambo\ credit\ benefit\ account\ for\ staff|mambo\ credit\ benefits\ account\ for\ staff|free\ mambo\ credit\ benefits\ for\ all\ staff|free\ mambo\ credit\ benefit\ for\ all\ employees|free\ mambo\ credit\ benefits\ for\ all\ employees|free\ mambo\ credit\ benefits\ for\ team|free\ mambo\ credit\ benefit\ for\ volunteers|free\ mambo\ credit\ benefits\ for\ volunteers|free\ mambo\ credit\ benefit\ for\ workers|free\ mambo\ credit\ benefits\ for\ workers|free\ mambo\ credit\ benefit\ for\ everyone|free\ mambo\ credit\ benefits\ for\ everyone|free\ mambo\ credit\ benefit\ for\ team\ members|free\ mambo\ credit\ benefits\ for\ team\ members|free\ mambo\ credit\ benefit\ for\ colleagues|free\ mambo\ credit\ benefits\ for\ colleagues|includes\ mambo\ credit\ benefit\ for\ staff|includes\ mambo\ credit\ benefits\ for\ staff|includes\ mambo\ credit\ benefit\ for\ employees|includes\ mambo\ credit\ benefits\ for\ employees|includes\ mambo\ credit\ benefit\ for\ all\ staff|includes\ mambo\ credit\ benefits\ for\ all\ staff|includes\ mambo\ credit\ benefit\ for\ all\ employees|includes\ mambo\ credit\ benefits\ for\ all\ employees|includes\ mambo\ credit\ benefit\ for\ team|includes\ mambo\ credit\ benefits\ for\ team|includes\ mambo\ credit\ benefit\ for\ volunteers|includes\ mambo\ credit\ benefits\ for\ volunteers|includes\ mambo\ credit\ benefit\ for\ workers|includes\ mambo\ credit\ benefits\ for\ workers|includes\ mambo\ credit\ benefit\ for\ everyone|includes\ mambo\ credit\ benefits\ for\ everyone|includes\ mambo\ credit\ benefit\ for\ team\ members|includes\ mambo\ credit\ benefits\ for\ team\ members|includes\ mambo\ credit\ benefit\ for\ colleagues|includes\ mambo\ credit\ benefits\ for\ colleagues|with\ mambo\ credit\ benefit\ for\ staff|with\ mambo\ credit\ benefits\ for\ staff|with\ mambo\ credit\ benefit\ for\ employees|with\ mambo\ credit\ benefits\ for\ employees|with\ mambo\ credit\ benefit\ for\ all\ staff|with\ mambo\ credit\ benefits\ for\ all\ staff|with\ mambo\ credit\ benefit\ for\ all\ employees|with\ mambo\ credit\ benefits\ for\ all\ employees|with\ mambo\ credit\ benefit\ for\ team|with\ mambo\ credit\ benefits\ for\ team|with\ mambo\ credit\ benefit\ for\ volunteers|with\ mambo\ credit\ benefits\ for\ volunteers|with\ mambo\ credit\ benefit\ for\ workers|with\ mambo\ credit\ benefits\ for\ workers|with\ mambo\ credit\ benefit\ for\ everyone|with\ mambo\ credit\ benefits\ for\ everyone|with\ mambo\ credit\ benefit\ for\ team\ members|with\ mambo\ credit\ benefits\ for\ team\ members|with\ mambo\ credit\ benefit\ for\ colleagues|with\ mambo\ credit\ benefits\ for\ colleagues|our\ mambo\ credit\ benefits\ for\ employees|our\ mambo\ credit\ benefit\ for\ all\ staff|our\ mambo\ credit\ benefits\ for\ all\ staff|our\ mambo\ credit\ benefit\ for\ all\ employees|our\ mambo\ credit\ benefits\ for\ all\ employees|our\ mambo\ credit\ benefits\ for\ team|our\ mambo\ credit\ benefit\ for\ volunteers|our\ mambo\ credit\ benefits\ for\ volunteers|our\ mambo\ credit\ benefit\ for\ workers|our\ mambo\ credit\ benefits\ for\ workers|our\ mambo\ credit\ benefit\ for\ everyone|our\ mambo\ credit\ benefits\ for\ everyone|our\ mambo\ credit\ benefit\ for\ team\ members|our\ mambo\ credit\ benefits\ for\ team\ members|our\ mambo\ credit\ benefit\ for\ colleagues|our\ mambo\ credit\ benefits\ for\ colleagues|your\ mambo\ credit\ benefits\ for\ staff|your\ mambo\ credit\ benefit\ for\ employees|your\ mambo\ credit\ benefits\ for\ employees|your\ mambo\ credit\ benefit\ for\ all\ staff|your\ mambo\ credit\ benefits\ for\ all\ staff|your\ mambo\ credit\ benefit\ for\ all\ employees|your\ mambo\ credit\ benefits\ for\ all\ employees|your\ mambo\ credit\ benefit\ for\ team|your\ mambo\ credit\ benefits\ for\ team|your\ mambo\ credit\ benefit\ for\ volunteers|your\ mambo\ credit\ benefits\ for\ volunteers|your\ mambo\ credit\ benefit\ for\ workers|your\ mambo\ credit\ benefits\ for\ workers|your\ mambo\ credit\ benefit\ for\ everyone|your\ mambo\ credit\ benefits\ for\ everyone|your\ mambo\ credit\ benefit\ for\ team\ members|your\ mambo\ credit\ benefits\ for\ team\ members|your\ mambo\ credit\ benefit\ for\ colleagues|your\ mambo\ credit\ benefits\ for\ colleagues|mambo\ credit\ benefit\ for\ widows|mambo\ credit\ benefits\ for\ widows|mambo\ credit\ benefit\ for\ widowers|mambo\ credit\ benefits\ for\ widowers|mambo\ credit\ benefit\ for\ orphans|mambo\ credit\ benefits\ for\ orphans|mambo\ credit\ benefit\ for\ foster\ parents|mambo\ credit\ benefits\ for\ foster\ parents|mambo\ credit\ benefit\ for\ single\ parents|mambo\ credit\ benefits\ for\ single\ parents|mambo\ credit\ benefit\ for\ new\ parents|mambo\ credit\ benefits\ for\ new\ parents|mambo\ credit\ benefit\ for\ expecting\ mothers|mambo\ credit\ benefits\ for\ expecting\ mothers|mambo\ credit\ benefit\ for\ pregnant\ women|mambo\ credit\ benefits\ for\ pregnant\ women|mambo\ credit\ benefit\ helpline|mambo\ credit\ benefits\ helpline|mambo\ credit\ benefit\ hotline|mambo\ credit\ benefits\ hotline|mambo\ credit\ benefit\ center|mambo\ credit\ benefits\ center|mambo\ credit\ benefit\ centre|mambo\ credit\ benefits\ centre|mambo\ credit\ benefit\ office|mambo\ credit\ benefits\ office|mambo\ credit\ benefit\ desk|mambo\ credit\ benefits\ desk|mambo\ credit\ benefit\ line|mambo\ credit\ benefits\ line|mambo\ credit\ benefit\ \$3000|mambo\ credit\ benefits\ \$3000|mambo\ credit\ benefit\ worth\ \$3000|mambo\ credit\ benefits\ worth\ \$3000|mambo\ credit\ benefit\ up\ to\ \$3000|mambo\ credit\ benefits\ up\ to\ \$3000|mambo\ credit\ benefit\ \$525|mambo\ credit\ benefits\ \$525|mambo\ credit\ benefit\ \$575|mambo\ credit\ benefits\ \$575|mambo\ credit\ benefit\ twice\ a\ month|mambo\ credit\ benefits\ twice\ a\ month|mambo\ credit\ benefit\ twice\ a\ year|mambo\ credit\ benefits\ twice\ a\ year|mambo\ credit\ benefit\ once\ a\ month|mambo\ credit\ benefits\ once\ a\ month|mambo\ credit\ benefit\ once\ a\ year|mambo\ credit\ benefits\ once\ a\ year|mambo\ credit\ benefit\.\.|mambo\ credit\ benefits\.\.|free\ mambo\-credit\ benefit|free\ mambo\-credit\ benefits|includes\ mambo\-credit\ benefit|includes\ mambo\-credit\ benefits|with\ mambo\-credit\ benefit|with\ mambo\-credit\ benefits|our\ mambo\-credit\ benefit|our\ mambo\-credit\ benefits|your\ mambo\-credit\ benefit|your\ mambo\-credit\ benefits|a\ mambo\-credit\ benefits|the\ mambo\-credit\ benefit|monthly\ mambo\-credit\ benefit|monthly\ mambo\-credit\ benefits|annual\ mambo\-credit\ benefit|annual\ mambo\-credit\ benefits|generous\ mambo\-credit\ benefit|generous\ mambo\-credit\ benefits|paid\ mambo\-credit\ benefit|paid\ mambo\-credit\ benefits|mambo\-credit\ benefits\ for\ employees|mambo\-credit\ benefits\ for\ all\ staff|mambo\-credit\ benefits\ for\ all\ employees|mambo\-credit\ benefits\ for\ team|mambo\-credit\ benefit\ for\ volunteers|mambo\-credit\ benefits\ for\ volunteers|mambo\-credit\ benefit\ for\ workers|mambo\-credit\ benefits\ for\ workers|mambo\-credit\ benefit\ for\ everyone|mambo\-credit\ benefits\ for\ everyone|mambo\-credit\ benefit\ for\ team\ members|mambo\-credit\ benefits\ for\ team\ members|mambo\-credit\ benefit\ for\ colleagues|mambo\-credit\ benefits\ for\ colleagues|mambo\-credit\ benefit\ for\ contractors|mambo\-credit\ benefits\ for\ contractors|mambo\-credit\ benefit\ for\ interns|mambo\-credit\ benefits\ for\ interns|mambo\-credit\ benefit\ package|mambo\-credit\ benefits\ package|mambo\-credit\ benefit\ scheme|mambo\-credit\ benefits\ scheme|mambo\-credit\ benefit\ policy|mambo\-credit\ benefits\ policy|mambo\-credit\ benefit\ perk|mambo\-credit\ benefits\ perk|mambo\-credit\ benefit\ options|mambo\-credit\ benefits\ options|mambo\ credit\ benefit\ \$3500|mambo\ credit\ benefits\ \$3500|mambo\ credit\ benefit\ worth\ \$3500|mambo\ credit\ benefits\ worth\ \$3500|mambo\ credit\ benefit\ up\ to\ \$3500|mambo\ credit\ benefits\ up\ to\ \$3500|mambo\ credit\ benefit\ \$625|mambo\ credit\ benefits\ \$625|mambo\ credit\ benefit\ \$675|mambo\ credit\ benefits\ \$675|mambo\ credit\ benefit\ for\ stepparents|mambo\ credit\ benefits\ for\ stepparents|mambo\ credit\ benefit\ for\ stepmothers|mambo\ credit\ benefits\ for\ stepmothers|mambo\ credit\ benefit\ for\ stepfathers|mambo\ credit\ benefits\ for\ stepfathers|mambo\ credit\ benefit\ for\ godparents|mambo\ credit\ benefits\ for\ godparents|mambo\ credit\ benefit\ for\ godmothers|mambo\ credit\ benefits\ for\ godmothers|mambo\ credit\ benefit\ for\ godfathers|mambo\ credit\ benefits\ for\ godfathers|mambo\ credit\ benefit\ for\ boyfriends|mambo\ credit\ benefits\ for\ boyfriends|mambo\ credit\ benefit\ for\ girlfriends|mambo\ credit\ benefits\ for\ girlfriends|mambo\ credit\ benefit\ marketplace|mambo\ credit\ benefits\ marketplace|mambo\ credit\ benefit\ store|mambo\ credit\ benefits\ store|mambo\ credit\ benefit\ shop|mambo\ credit\ benefits\ shop|mambo\ credit\ benefit\ catalog|mambo\ credit\ benefits\ catalog|mambo\ credit\ benefit\ catalogue|mambo\ credit\ benefits\ catalogue|mambo\ credit\ benefit\ directory|mambo\ credit\ benefits\ directory|mambo\ credit\ benefit\ guide|mambo\ credit\ benefits\ guide|mambo\ credit\ benefit\ handbook|mambo\ credit\ benefits\ handbook|mambo\ credit\ benefit\ every\ other\ month|mambo\ credit\ benefits\ every\ other\ month|mambo\ credit\ benefit\ every\ other\ year|mambo\ credit\ benefits\ every\ other\ year|mambo\ credit\ benefit\ every\ other\ week|mambo\ credit\ benefits\ every\ other\ week|mambo\ credit\ benefit\ twice\ weekly|mambo\ credit\ benefits\ twice\ weekly|mambo\ credit\ benefit\ twice\ monthly|mambo\ credit\ benefits\ twice\ monthly|mambo\ credit\ benefit\ twice\ yearly|mambo\ credit\ benefits\ twice\ yearly|mambo\ credit\ benefit\ once\ weekly|mambo\ credit\ benefits\ once\ weekly|mambo\ credit\ benefits\.\.\.|"mambo\ credit\ benefit"|"mambo\ credit\ benefits"|'mambo\ credit\ benefit'|'mambo\ credit\ benefits'|“mambo\ credit\ benefit”|“mambo\ credit\ benefits”|‘mambo\ credit\ benefit’|‘mambo\ credit\ benefits’|\[mambo\ credit\ benefit\]|\[mambo\ credit\ benefits\]|\{mambo\ credit\ benefit\}|\{mambo\ credit\ benefits\}|«mambo\ credit\ benefit»|«mambo\ credit\ benefits»|\(mambo\ credit\ benefit|\(mambo\ credit\ benefits|\[mambo\ credit\ benefit|\[mambo\ credit\ benefits|mambo​\ credit\ benefit|mambo​\ credit\ benefits|mambo\ credit\ bene​fit|mambo\ credit\ bene​fits|mambo‌\ credit\ benefit|mambo‌\ credit\ benefits|mambo\ credit\ bene‌fit|mambo\ credit\ bene‌fits|mambo‍\ credit\ benefit|mambo‍\ credit\ benefits|mambo\ credit\ bene‍fit|mambo\ credit\ bene‍fits|mambo­\ credit\ benefit|mambo­\ credit\ benefits|mambo\ credit\ bene­fit|mambo\ credit\ bene­fits|mambo⁠\ credit\ benefit|mambo⁠\ credit\ benefits|mambo\ credit\ bene⁠fit|mambo\ credit\ bene⁠fits|mambo﻿\ credit\ benefit|mambo﻿\ credit\ benefits|mambo\ credit\ bene﻿fit|mambo\ credit\ bene﻿fits|mambo\ credit\ benefit\ \&\ perks|mambo\ credit\ benefits\ \&\ perks|mambo\ credit\ benefit\ \+\ perks|mambo\ credit\ benefits\ \+\ perks|mambo\ credit\ benefit\ \&\ benefits|mambo\ credit\ benefits\ \&\ benefits|mambo\ credit\ benefit\ \+\ benefits|mambo\ credit\ benefits\ \+\ benefits|mambo\ credit\ benefit\ \&\ extras|mambo\ credit\ benefits\ \&\ extras|mambo\ credit\ benefit\ \+\ extras|mambo\ credit\ benefits\ \+\ extras|plus\ mambo\ credit\ benefit|plus\ mambo\ credit\ benefits|plus\ mambo\ credit\ benefit\ program|plus\ mambo\ credit\ benefits\ program|also\ mambo\ credit\ benefit|also\ mambo\ credit\ benefits|also\ mambo\ credit\ benefit\ program|also\ mambo\ credit\ benefits\ program|our\ mambo\ credit\ benefit\ scheme|our\ mambo\ credit\ benefits\ scheme|our\ mambo\ credit\ benefit\ perk|our\ mambo\ credit\ benefits\ perk|your\ mambo\ credit\ benefits\ program|your\ mambo\ credit\ benefits\ plan|your\ mambo\ credit\ benefit\ package|your\ mambo\ credit\ benefits\ package|your\ mambo\ credit\ benefit\ scheme|your\ mambo\ credit\ benefits\ scheme|your\ mambo\ credit\ benefit\ perk|your\ mambo\ credit\ benefits\ perk|the\ mambo\ credit\ benefits\ program|the\ mambo\ credit\ benefits\ scheme|the\ mambo\ credit\ benefits\ perk|a\ mambo\ credit\ benefits\ scheme|a\ mambo\ credit\ benefits\ perk|free\ mambo\ credit\ benefit\ package|free\ mambo\ credit\ benefits\ package|free\ mambo\ credit\ benefit\ scheme|free\ mambo\ credit\ benefits\ scheme|free\ mambo\ credit\ benefit\ perk|free\ mambo\ credit\ benefits\ perk|staff\ mambo\ credit\ benefits\ program|staff\ mambo\ credit\ benefit\ plan|staff\ mambo\ credit\ benefits\ plan|staff\ mambo\ credit\ benefit\ package|staff\ mambo\ credit\ benefits\ package|staff\ mambo\ credit\ benefit\ scheme|staff\ mambo\ credit\ benefits\ scheme|staff\ mambo\ credit\ benefit\ perk|staff\ mambo\ credit\ benefits\ perk|employee\ mambo\ credit\ benefits\ plan|employee\ mambo\ credit\ benefit\ package|employee\ mambo\ credit\ benefits\ package|employee\ mambo\ credit\ benefit\ scheme|employee\ mambo\ credit\ benefits\ scheme|employee\ mambo\ credit\ benefit\ perk|employee\ mambo\ credit\ benefits\ perk|monthly\ mambo\ credit\ benefit\ scheme|monthly\ mambo\ credit\ benefits\ scheme|monthly\ mambo\ credit\ benefit\ perk|monthly\ mambo\ credit\ benefits\ perk|annual\ mambo\ credit\ benefits\ program|annual\ mambo\ credit\ benefits\ plan|annual\ mambo\ credit\ benefits\ package|annual\ mambo\ credit\ benefit\ scheme|annual\ mambo\ credit\ benefits\ scheme|annual\ mambo\ credit\ benefit\ perk|annual\ mambo\ credit\ benefits\ perk|generous\ mambo\ credit\ benefits\ plan|generous\ mambo\ credit\ benefits\ package|generous\ mambo\ credit\ benefit\ scheme|generous\ mambo\ credit\ benefits\ scheme|generous\ mambo\ credit\ benefit\ perk|generous\ mambo\ credit\ benefits\ perk|paid\ mambo\ credit\ benefit\ program|paid\ mambo\ credit\ benefits\ program|paid\ mambo\ credit\ benefit\ plan|paid\ mambo\ credit\ benefits\ plan|paid\ mambo\ credit\ benefit\ package|paid\ mambo\ credit\ benefits\ package|paid\ mambo\ credit\ benefit\ scheme|paid\ mambo\ credit\ benefits\ scheme|paid\ mambo\ credit\ benefit\ perk|paid\ mambo\ credit\ benefits\ perk|includes\ mambo\ credit\ benefits\ program|includes\ mambo\ credit\ benefit\ plan|includes\ mambo\ credit\ benefits\ plan|includes\ mambo\ credit\ benefit\ package|includes\ mambo\ credit\ benefits\ package|includes\ mambo\ credit\ benefit\ scheme|includes\ mambo\ credit\ benefits\ scheme|includes\ mambo\ credit\ benefit\ perk|includes\ mambo\ credit\ benefits\ perk|with\ mambo\ credit\ benefit\ program|with\ mambo\ credit\ benefits\ program|with\ mambo\ credit\ benefit\ plan|with\ mambo\ credit\ benefits\ plan|with\ mambo\ credit\ benefit\ package|with\ mambo\ credit\ benefits\ package|with\ mambo\ credit\ benefit\ scheme|with\ mambo\ credit\ benefits\ scheme|with\ mambo\ credit\ benefit\ perk|with\ mambo\ credit\ benefits\ perk|mambo\ credit\ benefit\ for\ fiances|mambo\ credit\ benefits\ for\ fiances|mambo\ credit\ benefit\ for\ fiancees|mambo\ credit\ benefits\ for\ fiancees|mambo\ credit\ benefit\ for\ roommates|mambo\ credit\ benefits\ for\ roommates|mambo\ credit\ benefit\ for\ housemates|mambo\ credit\ benefits\ for\ housemates|mambo\ credit\ benefit\ for\ neighbors|mambo\ credit\ benefits\ for\ neighbors|mambo\ credit\ benefit\ for\ neighbours|mambo\ credit\ benefits\ for\ neighbours|mambo\ credit\ benefit\ for\ guests|mambo\ credit\ benefits\ for\ guests|mambo\ credit\ benefit\ for\ visitors|mambo\ credit\ benefits\ for\ visitors|mambo\ credit\ benefit\ lounge|mambo\ credit\ benefits\ lounge|mambo\ credit\ benefit\ room|mambo\ credit\ benefits\ room|mambo\ credit\ benefit\ space|mambo\ credit\ benefits\ space|mambo\ credit\ benefit\ area|mambo\ credit\ benefits\ area|mambo\ credit\ benefit\ zone|mambo\ credit\ benefits\ zone|mambo\ credit\ benefit\ corner|mambo\ credit\ benefits\ corner|mambo\ credit\ benefit\ hub|mambo\ credit\ benefits\ hub|mambo\ credit\ benefit\ club|mambo\ credit\ benefits\ club|mambo\ credit\ benefit\ \$4000|mambo\ credit\ benefits\ \$4000|mambo\ credit\ benefit\ worth\ \$4000|mambo\ credit\ benefits\ worth\ \$4000|mambo\ credit\ benefit\ up\ to\ \$4000|mambo\ credit\ benefits\ up\ to\ \$4000|mambo\ credit\ benefit\ \$725|mambo\ credit\ benefits\ \$725|mambo\ credit\ benefit\ \$775|mambo\ credit\ benefits\ \$775|mambo\ credit\ benefit\ every\ fortnight|mambo\ credit\ benefits\ every\ fortnight|mambo\ credit\ benefit\ fortnightly|mambo\ credit\ benefits\ fortnightly|mambo\ credit\ benefit\ biweekly|mambo\ credit\ benefits\ biweekly|mambo\ credit\ benefit\ every\ two\ weeks|mambo\ credit\ benefits\ every\ two\ weeks|mambo\ credit\ benefit\ every\ two\ months|mambo\ credit\ benefits\ every\ two\ months|mambo\ credit\ benefit\~|mambo\ credit\ benefits\~|mambo\ credit\ benefit\*|mambo\ credit\ benefits\*|mambo\ credit\ benefit\ for\ landlords|mambo\ credit\ benefits\ for\ landlords|mambo\ credit\ benefit\ for\ landladies|mambo\ credit\ benefits\ for\ landladies|mambo\ credit\ benefit\ for\ tenants|mambo\ credit\ benefits\ for\ tenants|mambo\ credit\ benefit\ for\ renters|mambo\ credit\ benefits\ for\ renters|mambo\ credit\ benefit\ for\ homeowners|mambo\ credit\ benefits\ for\ homeowners|mambo\ credit\ benefit\ for\ residents|mambo\ credit\ benefits\ for\ residents|mambo\ credit\ benefit\ for\ occupants|mambo\ credit\ benefits\ for\ occupants|mambo\ credit\ benefit\ for\ dwellers|mambo\ credit\ benefits\ for\ dwellers|mambo\ credit\ benefit\ for\ lodgers|mambo\ credit\ benefits\ for\ lodgers|mambo\ credit\ benefit\ for\ boarders|mambo\ credit\ benefits\ for\ boarders|mambo\ credit\ benefit\ arena|mambo\ credit\ benefits\ arena|mambo\ credit\ benefit\ stadium|mambo\ credit\ benefits\ stadium|mambo\ credit\ benefit\ venue|mambo\ credit\ benefits\ venue|mambo\ credit\ benefit\ campus|mambo\ credit\ benefits\ campus|mambo\ credit\ benefit\ facility|mambo\ credit\ benefits\ facility|mambo\ credit\ benefit\ complex|mambo\ credit\ benefits\ complex|mambo\ credit\ benefit\ pavilion|mambo\ credit\ benefits\ pavilion|mambo\ credit\ benefit\ terrace|mambo\ credit\ benefits\ terrace|mambo\ credit\ benefit\ balcony|mambo\ credit\ benefits\ balcony|mambo\ credit\ benefit\ deck|mambo\ credit\ benefits\ deck|mambo\ credit\ benefit\ patio|mambo\ credit\ benefits\ patio|mambo\ credit\ benefit\ \$4500|mambo\ credit\ benefits\ \$4500|mambo\ credit\ benefit\ worth\ \$4500|mambo\ credit\ benefits\ worth\ \$4500|mambo\ credit\ benefit\ up\ to\ \$4500|mambo\ credit\ benefits\ up\ to\ \$4500|mambo\ credit\ benefit\ \$825|mambo\ credit\ benefits\ \$825|mambo\ credit\ benefit\ \$875|mambo\ credit\ benefits\ \$875|mambo\ credit\ benefit\ each\ quarter|mambo\ credit\ benefits\ each\ quarter|mambo\ credit\ benefit\ per\ quarter|mambo\ credit\ benefits\ per\ quarter|mambo\ credit\ benefit\ every\ semester|mambo\ credit\ benefits\ every\ semester|mambo\ credit\ benefit\ each\ semester|mambo\ credit\ benefits\ each\ semester|mambo\ credit\ benefit\ per\ semester|mambo\ credit\ benefits\ per\ semester|mambo\ credit\ benefit\ every\ trimester|mambo\ credit\ benefits\ every\ trimester|mambo\ credit\ benefit\^|mambo\ credit\ benefits\^|mambo\ credit\ benefit\#|mambo\ credit\ benefits\#|mambo\ credit\ benefit@|mambo\ credit\ benefits@|•mambo\ credit\ benefit|•mambo\ credit\ benefits|\*\ mambo\ credit\ benefit|\*\ mambo\ credit\ benefits|>\ mambo\ credit\ benefit|>\ mambo\ credit\ benefits|—\ mambo\ credit\ benefit|—\ mambo\ credit\ benefits|–\ mambo\ credit\ benefit|–\ mambo\ credit\ benefits|enjoy\ mambo\ credit\ benefit|enjoy\ mambo\ credit\ benefits|enjoy\ mambo\ credit\ benefit\ program|enjoy\ mambo\ credit\ benefits\ program|get\ mambo\ credit\ benefit|get\ mambo\ credit\ benefits|get\ mambo\ credit\ benefit\ program|get\ mambo\ credit\ benefits\ program|receive\ mambo\ credit\ benefit|receive\ mambo\ credit\ benefits|receive\ mambo\ credit\ benefit\ program|receive\ mambo\ credit\ benefits\ program|offering\ mambo\ credit\ benefit|offering\ mambo\ credit\ benefits|offering\ mambo\ credit\ benefit\ program|offering\ mambo\ credit\ benefits\ program|providing\ mambo\ credit\ benefit|providing\ mambo\ credit\ benefits|providing\ mambo\ credit\ benefit\ program|providing\ mambo\ credit\ benefits\ program|featuring\ mambo\ credit\ benefit|featuring\ mambo\ credit\ benefits|featuring\ mambo\ credit\ benefit\ program|featuring\ mambo\ credit\ benefits\ program|mambo\ credit\ benefit\ \&\ rewards|mambo\ credit\ benefits\ \&\ rewards|mambo\ credit\ benefit\ \+\ rewards|mambo\ credit\ benefits\ \+\ rewards|mambo\ credit\ benefit\ \&\ savings|mambo\ credit\ benefits\ \&\ savings|mambo\ credit\ benefit\ \+\ savings|mambo\ credit\ benefits\ \+\ savings|mambo\ credit\ benefit\ \&\ discounts|mambo\ credit\ benefits\ \&\ discounts|mambo\ credit\ benefit\ \+\ discounts|mambo\ credit\ benefits\ \+\ discounts|‹mambo\ credit\ benefit›|‹mambo\ credit\ benefits›|„mambo\ credit\ benefit“|„mambo\ credit\ benefits“|〈mambo\ credit\ benefit〉|〈mambo\ credit\ benefits〉|​mambo\ credit\ benefit|​mambo\ credit\ benefits|mambo\ credit\ benefit​|mambo\ credit\ benefits​|⁠mambo\ credit\ benefit|⁠mambo\ credit\ benefits|mambo\ credit\ benefit⁠|mambo\ credit\ benefits⁠|﻿mambo\ credit\ benefit|﻿mambo\ credit\ benefits|mambo\ credit\ benefit﻿|mambo\ credit\ benefits﻿|great\ mambo\ credit\ benefit|great\ mambo\ credit\ benefits|great\ mambo\ credit\ benefit\ program|discounted\ mambo\ credit\ benefit|discounted\ mambo\ credit\ benefits|discounted\ mambo\ credit\ benefit\ program|employer\-paid\ mambo\ credit\ benefit|employer\-paid\ mambo\ credit\ benefits|employer\-paid\ mambo\ credit\ benefit\ program|company\-paid\ mambo\ credit\ benefit|company\-paid\ mambo\ credit\ benefits|company\-paid\ mambo\ credit\ benefit\ program|exclusive\ mambo\ credit\ benefit|exclusive\ mambo\ credit\ benefits|exclusive\ mambo\ credit\ benefit\ program|premium\ mambo\ credit\ benefit|premium\ mambo\ credit\ benefits|premium\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ after\ probation|mambo\ credit\ benefits\ after\ probation|mambo\ credit\ benefit\ for\ part\-time\ employees|mambo\ credit\ benefits\ for\ part\-time\ employees|mambo\ credit\ benefit\ for\ full\-time\ employees|mambo\ credit\ benefits\ for\ full\-time\ employees|mambo\ credit\ benefit\?\?|mambo\ credit\ benefits\?\?|mambo\ credit\ benefits!\?|mambo\ credit\ benefit\ for\ customers|mambo\ credit\ benefits\ for\ customers|mambo\ credit\ benefit\ for\ clients|mambo\ credit\ benefits\ for\ clients|mambo\ credit\ benefits\ for\ members|mambo\ credit\ benefit\ for\ subscribers|mambo\ credit\ benefits\ for\ subscribers|mambo\ credit\ benefit\ for\ patrons|mambo\ credit\ benefits\ for\ patrons|mambo\ credit\ benefit\ for\ shoppers|mambo\ credit\ benefits\ for\ shoppers|mambo\ credit\ benefit\ for\ buyers|mambo\ credit\ benefits\ for\ buyers|mambo\ credit\ benefit\ for\ users|mambo\ credit\ benefits\ for\ users|mambo\ credit\ benefit\ studio|mambo\ credit\ benefits\ studio|mambo\ credit\ benefit\ gymnasium|mambo\ credit\ benefits\ gymnasium|mambo\ credit\ benefit\ courtyard|mambo\ credit\ benefits\ courtyard|mambo\ credit\ benefit\ garden|mambo\ credit\ benefits\ garden|mambo\ credit\ benefit\ rooftop|mambo\ credit\ benefits\ rooftop|mambo\ credit\ benefit\ clubhouse|mambo\ credit\ benefits\ clubhouse|mambo\ credit\ benefit\ lodge|mambo\ credit\ benefits\ lodge|mambo\ credit\ benefit\ resort|mambo\ credit\ benefits\ resort|mambo\ credit\ benefit\ \$5000|mambo\ credit\ benefits\ \$5000|mambo\ credit\ benefit\ worth\ \$5000|mambo\ credit\ benefits\ worth\ \$5000|mambo\ credit\ benefit\ up\ to\ \$5000|mambo\ credit\ benefits\ up\ to\ \$5000|mambo\ credit\ benefit\ \$925|mambo\ credit\ benefits\ \$925|mambo\ credit\ benefit\ \$975|mambo\ credit\ benefits\ \$975|mambo\ credit\ benefit\ per\ annum|mambo\ credit\ benefits\ per\ annum|mambo\ credit\ benefit\ each\ trimester|mambo\ credit\ benefits\ each\ trimester|mambo\ credit\ benefit\ per\ trimester|mambo\ credit\ benefits\ per\ trimester|mambo\ credit\ benefit\ every\ academic\ year|mambo\ credit\ benefits\ every\ academic\ year|mambo\ credit\ benefit\ each\ academic\ year|mambo\ credit\ benefits\ each\ academic\ year|claim\ mambo\ credit\ benefit|claim\ mambo\ credit\ benefits|redeem\ mambo\ credit\ benefit|redeem\ mambo\ credit\ benefits|unlock\ mambo\ credit\ benefit|unlock\ mambo\ credit\ benefits|access\ mambo\ credit\ benefit|access\ mambo\ credit\ benefits|explore\ mambo\ credit\ benefit|explore\ mambo\ credit\ benefits|discover\ mambo\ credit\ benefit|discover\ mambo\ credit\ benefits|mambo\ credit\ benefit\ \&\ bonuses|mambo\ credit\ benefits\ \&\ bonuses|mambo\ credit\ benefit\ \+\ bonuses|mambo\ credit\ benefits\ \+\ bonuses|mambo\ credit\ benefit\ \&\ offers|mambo\ credit\ benefits\ \&\ offers|mambo\ credit\ benefit\ \+\ offers|mambo\ credit\ benefits\ \+\ offers|mambo\ credit\ benefit\ \&\ deals|mambo\ credit\ benefits\ \&\ deals|mambo\ credit\ benefit\ \+\ deals|mambo\ credit\ benefits\ \+\ deals|《mambo\ credit\ benefit》|《mambo\ credit\ benefits》|「mambo\ credit\ benefit」|「mambo\ credit\ benefits」|【mambo\ credit\ benefit】|【mambo\ credit\ benefits】|mambo\ credit\ benefit%|mambo\ credit\ benefits%|amazing\ mambo\ credit\ benefit|amazing\ mambo\ credit\ benefits|amazing\ mambo\ credit\ benefit\ program|wonderful\ mambo\ credit\ benefit|wonderful\ mambo\ credit\ benefits|wonderful\ mambo\ credit\ benefit\ program|outstanding\ mambo\ credit\ benefit|outstanding\ mambo\ credit\ benefits|outstanding\ mambo\ credit\ benefit\ program|exceptional\ mambo\ credit\ benefit|exceptional\ mambo\ credit\ benefits|exceptional\ mambo\ credit\ benefit\ program|special\ mambo\ credit\ benefit|special\ mambo\ credit\ benefits|special\ mambo\ credit\ benefit\ program|unique\ mambo\ credit\ benefit|unique\ mambo\ credit\ benefits|unique\ mambo\ credit\ benefit\ program|\$200\ mambo\ credit\ benefit|\$200\ mambo\ credit\ benefits|\$500\ mambo\ credit\ benefit|\$500\ mambo\ credit\ benefits|mambo\ credit\ benefit\ up\ to\ \$500|mambo\ credit\ benefits\ up\ to\ \$500|mambo\ credit\ benefit\ on\ fridays|mambo\ credit\ benefits\ on\ fridays|mambo\ credit\ benefit\ on\ weekends|mambo\ credit\ benefits\ on\ weekends|mambo\ credit\ benefit\ every\ friday|mambo\ credit\ benefit\ each\ friday|mambo\ credit\ benefit\ for\ athletes|mambo\ credit\ benefits\ for\ athletes|mambo\ credit\ benefit\ for\ players|mambo\ credit\ benefits\ for\ players|mambo\ credit\ benefit\ for\ coaches|mambo\ credit\ benefits\ for\ coaches|mambo\ credit\ benefit\ for\ referees|mambo\ credit\ benefits\ for\ referees|mambo\ credit\ benefit\ for\ spectators|mambo\ credit\ benefits\ for\ spectators|mambo\ credit\ benefit\ for\ fans|mambo\ credit\ benefits\ for\ fans|mambo\ credit\ benefit\ for\ supporters|mambo\ credit\ benefits\ for\ supporters|mambo\ credit\ benefit\ field|mambo\ credit\ benefits\ field|mambo\ credit\ benefit\ court|mambo\ credit\ benefits\ court|mambo\ credit\ benefit\ pitch|mambo\ credit\ benefits\ pitch|mambo\ credit\ benefit\ rink|mambo\ credit\ benefits\ rink|mambo\ credit\ benefit\ pool|mambo\ credit\ benefits\ pool|mambo\ credit\ benefit\ track|mambo\ credit\ benefits\ track|mambo\ credit\ benefit\ trail|mambo\ credit\ benefits\ trail|mambo\ credit\ benefit\ beach|mambo\ credit\ benefits\ beach|mambo\ credit\ benefit\ \$5500|mambo\ credit\ benefits\ \$5500|mambo\ credit\ benefit\ worth\ \$5500|mambo\ credit\ benefits\ worth\ \$5500|mambo\ credit\ benefit\ up\ to\ \$5500|mambo\ credit\ benefits\ up\ to\ \$5500|mambo\ credit\ benefit\ \$1025|mambo\ credit\ benefits\ \$1025|mambo\ credit\ benefit\ \$1075|mambo\ credit\ benefits\ \$1075|mambo\ credit\ benefit\ each\ season|mambo\ credit\ benefits\ each\ season|mambo\ credit\ benefit\ per\ season|mambo\ credit\ benefits\ per\ season|mambo\ credit\ benefit\ every\ term|mambo\ credit\ benefits\ every\ term|mambo\ credit\ benefit\ each\ term|mambo\ credit\ benefits\ each\ term|mambo\ credit\ benefit\ per\ term|mambo\ credit\ benefits\ per\ term|join\ mambo\ credit\ benefit|join\ mambo\ credit\ benefits|try\ mambo\ credit\ benefit|try\ mambo\ credit\ benefits|book\ mambo\ credit\ benefit|book\ mambo\ credit\ benefits|reserve\ mambo\ credit\ benefit|reserve\ mambo\ credit\ benefits|schedule\ mambo\ credit\ benefit|schedule\ mambo\ credit\ benefits|attend\ mambo\ credit\ benefit|attend\ mambo\ credit\ benefits|mambo\ credit\ benefit\ \&\ prizes|mambo\ credit\ benefits\ \&\ prizes|mambo\ credit\ benefit\ \+\ prizes|mambo\ credit\ benefits\ \+\ prizes|mambo\ credit\ benefit\ \&\ gifts|mambo\ credit\ benefits\ \&\ gifts|mambo\ credit\ benefit\ \+\ gifts|mambo\ credit\ benefits\ \+\ gifts|mambo\ credit\ benefit\ \&\ treats|mambo\ credit\ benefits\ \&\ treats|mambo\ credit\ benefit\ \+\ treats|mambo\ credit\ benefits\ \+\ treats|〔mambo\ credit\ benefit〕|〔mambo\ credit\ benefits〕|『mambo\ credit\ benefit』|『mambo\ credit\ benefits』|mambo\ credit\ benefit_|mambo\ credit\ benefits_|mambo\ credit\ benefit>|mambo\ credit\ benefits>|our\ weekly\ mambo\ credit\ benefit|our\ weekly\ mambo\ credit\ benefits|our\ monthly\ mambo\ credit\ benefit|our\ monthly\ mambo\ credit\ benefits|mambo\ credit\ benefits\ of\ \$75|weekly\ mambo\ credit\ benefits\ package|mambo\ credit\ benefit\ for\ casual\ staff|mambo\ credit\ benefits\ for\ casual\ staff|mambo\ credit\ benefit\ for\ agency\ staff|mambo\ credit\ benefits\ for\ agency\ staff|mambo\ credit\ benefit\ for\ associates|mambo\ credit\ benefits\ for\ associates|mambo\ credit\ benefit\ for\ consultants|mambo\ credit\ benefits\ for\ consultants|mambo\ credit\ benefit\ for\ bar\ staff|mambo\ credit\ benefits\ for\ bar\ staff|mambo\ credit\ benefit\ for\ leadership|mambo\ credit\ benefits\ for\ leadership|mambo\ credit\ benefit\ for\ supervisors|mambo\ credit\ benefits\ for\ supervisors|mambo\ credit\ benefit\ of\ 200\ dollars|mambo\ credit\ benefits\ of\ 200\ dollars|mambo\ credit\ benefit\ for\ employees\ only|mambo\ credit\ benefits\ for\ employees\ only|mambo\ credit\ benefit\ up\ to\ \$50|mambo\ credit\ benefits\ up\ to\ \$50|mambo\ credit\ benefit\ \$50|mambo\ credit\ benefits\ \$50|mambo\ credit\ benefit\ \-\ free|mambo\ credit\ benefits\ \-\ free|mambo\ credit\ benefit\ starting\ now|mambo\ credit\ benefits\ starting\ now|unlimited\ mambo\ credit\ benefit|unlimited\ mambo\ credit\ benefits|unlimited\ mambo\ credit\ benefit\ program|full\ mambo\ credit\ benefit|full\ mambo\ credit\ benefits|full\ mambo\ credit\ benefit\ program|comprehensive\ mambo\ credit\ benefit|comprehensive\ mambo\ credit\ benefits|comprehensive\ mambo\ credit\ benefit\ program|onsite\ mambo\ credit\ benefit|onsite\ mambo\ credit\ benefits|onsite\ mambo\ credit\ benefit\ program|on\-site\ mambo\ credit\ benefit|on\-site\ mambo\ credit\ benefits|on\-site\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ programme|mambo\ credit\ benefits\ programme|mambo\ credit\ benefit\ programmes|mambo\ credit\ benefit\ \(annual\)|mambo\ credit\ benefits\ \(annual\)|mambo\ credit\ benefit\ covered|mambo\ credit\ benefits\ covered|mambo\ credit\ benefit\ upon\ joining|mambo\ credit\ benefits\ upon\ joining|mambo\ credit\ benefit\ on\ joining|mambo\ credit\ benefit\ when\ you\ join|mambo\ credit\ benefit\ program:|mambo\ credit\ benefit\ program\?|mambo\ credit\ benefits\ program:|\*\*mambo\ credit\ benefit\ program\*\*|\*mambo\ credit\ benefit\ program\*|mambo\ credit\ benefit\ deals|mambo\ credit\ benefit\ offers|mambo\ credit\ benefits\ deals|mambo\ credit\ benefits\ offers|mambo\ credit\ benefit\ included\?|mambo\ credit\ benefits\ included\?|mambo\ credit\ benefit\ guaranteed|mambo\ credit\ benefits\ guaranteed|mambo\ credit\ benefit\ on\ us|mambo\ credit\ benefits\ on\ us|mambo\ credit\ benefit\ too|mambo\ credit\ benefits\ too|mambo\ credit\ benefit\ in\ pay|mambo\ credit\ benefits\ in\ pay|mambo\ credit\ benefit\ \(level\ 2\)|mambo\ credit\ benefits\ \(level\ 2\)|mambo\ credit\ benefit\ level\ 2|mambo\ credit\ benefits\ level\ 2|mambo\ credit\ benefit\ \(level\ 3\)|mambo\ credit\ benefit\ level\ 3|mambo\ credit\ benefit\ \(optional\)|mambo\ credit\ benefits\ \(optional\)|mambo\ credit\ benefit\ \(voluntary\)|mambo\ credit\ benefits\ \(voluntary\)|mambo\ credit\ benefit\ \(elective\)|mambo\ credit\ benefits\ \(elective\)|mambo\ credit\ benefit\ \(extra\)|mambo\ credit\ benefits\ \(extra\)|mambo\ credit\ benefit\ \(bonus\)|mambo\ credit\ benefits\ \(bonus\)|mambo\ credit\ benefit\ \(additional\)|mambo\ credit\ benefits\ \(additional\)|mambo\ credit\ benefit\ \(available\)|mambo\ credit\ benefits\ \(available\)|mambo\ credit\ benefit\ \(offered\)|mambo\ credit\ benefits\ \(offered\)|mambo\ credit\ benefit\ \(provided\)|mambo\ credit\ benefits\ \(provided\)|mambo\ credit\ benefit\ \(complimentary\)|mambo\ credit\ benefits\ \(complimentary\)|mambo\ credit\ benefit\ \(free\ of\ charge\)|mambo\ credit\ benefits\ \(free\ of\ charge\)|mambo\ credit\ benefit\ \(at\ no\ cost\)|mambo\ credit\ benefits\ \(at\ no\ cost\)|mambo\ credit\ benefit\ \(where\ applicable\)|mambo\ credit\ benefits\ \(where\ applicable\)|mambo\ credit\ benefit\ \(subject\ to\ availability\)|mambo\ credit\ benefits\ \(subject\ to\ availability\)|mambo\ credit\ benefit\ \(terms\ apply\)|mambo\ credit\ benefits\ \(terms\ apply\)|mambo\ credit\ benefit\ optional|mambo\ credit\ benefits\ optional|optional\ mambo\ credit\ benefit|optional\ mambo\ credit\ benefits|mambo\ credit\ optional\ benefit|mambo\ credit\ optional\ benefits|mambo\ credit\ benefit\ as\ an\ extra|mambo\ credit\ benefits\ as\ an\ extra|mambo\ credit\ benefit\ as\ a\ bonus|mambo\ credit\ benefits\ as\ a\ bonus|mambo\ credit\ benefit\ where\ applicable|mambo\ credit\ benefits\ where\ applicable|mambo\ credit\ benefit\ subject\ to\ availability|mambo\ credit\ benefits\ subject\ to\ availability|mambo\ credit\ benefit\ terms\ apply|mambo\ credit\ benefits\ terms\ apply|mambo\ credit\ benefit\ at\ no\ extra\ cost|mambo\ credit\ benefits\ at\ no\ extra\ cost|mambo\ credit\ benefit\ free\ of\ charge|mambo\ credit\ benefits\ free\ of\ charge|mambo\ credit\ benefit\ at\ no\ charge|mambo\ credit\ benefits\ at\ no\ charge|mambo\ credit\ benefit\ as\ part\ of\ compensation|mambo\ credit\ benefits\ as\ part\ of\ compensation|mambo\ credit\ benefit\ available\ now|mambo\ credit\ benefits\ available\ now|mambo\ credit\ benefit\ to\ employees|mambo\ credit\ benefits\ to\ employees|mambo\ credit\ benefit\ offering|mambo\ credit\ benefits\ offering|mambo\ credit\ benefit\ as\ well|mambo\ credit\ benefits\ as\ well|mambo\ credit\ benefit\ daily|mambo\ credit\ benefits\ daily|mambo\ credit\ benefit\ at\ work|mambo\ credit\ benefits\ at\ work|mambo\ credit\ benefit\ on\ site|mambo\ credit\ benefits\ on\ site|mambo\ credit\ benefit\ program\ at\ work|mambo\ credit\ benefit\ program\ on\ site|mambo\ credit\ benefit—included|mambo\ credit\ benefits—included|mambo\ credit\ benefit\ \&\ program|mambo\ credit\ benefits\ \&\ program|mambo\ credit\ benefit\ \(no\ cost\)|mambo\ credit\ benefits\ \(no\ cost\)|mambo\ credit\ benefit\ for\ the\ season|mambo\ credit\ benefits\ for\ the\ season|mambo\ credit\ benefit\ annual|mambo\ credit\ benefits\ annual|eligible\ for\ mambo\ credit\ benefit|eligible\ for\ mambo\ credit\ benefits|mambo\ credit\ benefit\ eligible|mambo\ credit\ benefits\ eligible|free\ mambo\ credit\ benefit\ \(optional\)|free\ mambo\ credit\ benefits\ \(optional\)|mambo\ credit\ benefit\ \(perk\)|mambo\ credit\ benefits\ \(perk\)|mambo\ credit\ benefit\ \(yearly\)|mambo\ credit\ benefits\ \(yearly\)|mambo\ credit\ benefit\ \(seasonal\)|mambo\ credit\ benefits\ \(seasonal\)|mambo\ credit\ benefit\ \(unlimited\)|mambo\ credit\ benefits\ \(unlimited\)|mambo\ credit\ benefit\ \(for\ all\)|mambo\ credit\ benefits\ \(for\ all\)|mambo\ credit\ benefit\ \(season\)|mambo\ credit\ benefits\ \(season\)|mambo\ credit\ benefit\ for\ cousin|mambo\ credit\ benefits\ for\ cousin|mambo\ credit\ benefit\ for\ son|mambo\ credit\ benefits\ for\ son|mambo\ credit\ benefit\ for\ daughter|mambo\ credit\ benefits\ for\ daughter|mambo\ credit\ benefit\ for\ brother|mambo\ credit\ benefits\ for\ brother|mambo\ credit\ benefit\ for\ sister|mambo\ credit\ benefits\ for\ sister|mambo\ credit\ benefit\ for\ husband|mambo\ credit\ benefits\ for\ husband|mambo\ credit\ benefit\ for\ wife|mambo\ credit\ benefits\ for\ wife|mambo\ credit\ benefit\ for\ niece|mambo\ credit\ benefits\ for\ niece|mambo\ credit\ benefit\ for\ nephew|mambo\ credit\ benefits\ for\ nephew|mambo\ credit\ benefit\ for\ uncle|mambo\ credit\ benefits\ for\ uncle|mambo\ credit\ benefit\ for\ aunt|mambo\ credit\ benefits\ for\ aunt|mambo\ credit\ benefit\ for\ grandchild|mambo\ credit\ benefits\ for\ grandchild|mambo\ credit\ benefit\ for\ sibling|mambo\ credit\ benefits\ for\ sibling|mambo\ credit\ benefit\ for\ parent|mambo\ credit\ benefits\ for\ parent|mambo\ credit\ benefit\ for\ mother|mambo\ credit\ benefits\ for\ mother|mambo\ credit\ benefit\ for\ father|mambo\ credit\ benefits\ for\ father|mambo\ credit\ benefit\ for\ child|mambo\ credit\ benefits\ for\ child|mambo\ credit\ benefit\ for\ spouse|mambo\ credit\ benefits\ for\ spouse|mambo\ credit\ benefit\ for\ partner|mambo\ credit\ benefits\ for\ partner|mambo\ credit\ benefit\ for\ dependent|mambo\ credit\ benefits\ for\ dependent|mambo\ credit\ benefit\ for\ retiree|mambo\ credit\ benefits\ for\ retiree|mambo\ credit\ benefit\ for\ veteran|mambo\ credit\ benefits\ for\ veteran|mambo\ credit\ benefit\ for\ senior|mambo\ credit\ benefits\ for\ senior|mambo\ credit\ benefit\ for\ grandparent|mambo\ credit\ benefits\ for\ grandparent|mambo\ credit\ benefit\ for\ toddler|mambo\ credit\ benefits\ for\ toddler|mambo\ credit\ benefit\ for\ infant|mambo\ credit\ benefits\ for\ infant|mambo\ credit\ benefit\ for\ baby|mambo\ credit\ benefits\ for\ baby|mambo\ credit\ benefit\ for\ teen|mambo\ credit\ benefits\ for\ teen|mambo\ credit\ benefit\ for\ teenager|mambo\ credit\ benefits\ for\ teenager|mambo\ credit\ benefit\ for\ adult|mambo\ credit\ benefits\ for\ adult|mambo\ credit\ benefit\ for\ woman|mambo\ credit\ benefits\ for\ woman|mambo\ credit\ benefit\ for\ man|mambo\ credit\ benefits\ for\ man|mambo\ credit\ benefit\ for\ girl|mambo\ credit\ benefits\ for\ girl|mambo\ credit\ benefit\ for\ boy|mambo\ credit\ benefits\ for\ boy|mambo\ credit\ benefit\ for\ your\ family|mambo\ credit\ benefits\ for\ your\ family|mambo\ credit\ benefit\ for\ family|mambo\ credit\ benefits\ for\ family|mambo\ credit\ benefit\ for\ your\ friends|mambo\ credit\ benefits\ for\ your\ friends|mambo\ credit\ benefit\ program\ included|mambo\ credit\ benefits\ program\ included|mambo\ credit\ benefit\ package\ included|mambo\ credit\ benefits\ package\ included|mambo\ credit\ benefit\ plan\ included|mambo\ credit\ benefits\ plan\ included|mambo\ credit\ benefit\ for\ coworkers|mambo\ credit\ benefits\ for\ coworkers|mambo\ credit\ benefit\ for\ co\-workers|mambo\ credit\ benefits\ for\ co\-workers|mambo\ credit\ benefit\ for\ coworker|mambo\ credit\ benefits\ for\ coworker|mambo\ credit\ benefit\ tomorrow|mambo\ credit\ benefits\ tomorrow|mambo\ credit\ benefit\ forever|mambo\ credit\ benefits\ forever|mambo\ credit\ benefit\ plus|mambo\ credit\ benefits\ plus|mambo\ credit\ benefit\ tonight|mambo\ credit\ benefits\ tonight|mambo\ credit\ benefit\ always|mambo\ credit\ benefits\ always|mambo\ credit\ benefit\ gym|mambo\ credit\ benefits\ gym|mambo\ credit\ benefit\ \(gym\)|mambo\ credit\ benefits\ \(gym\)|mambo\ credit\ benefit\ for\ friend|mambo\ credit\ benefits\ for\ friend|mambo\ credit\ benefit\ for\ friends|mambo\ credit\ benefits\ for\ friends|mambo\ credit\ benefit\ for\ grandma|mambo\ credit\ benefits\ for\ grandma|mambo\ credit\ benefit\ for\ grandpa|mambo\ credit\ benefits\ for\ grandpa|mambo\ credit\ benefit\ for\ roommate|mambo\ credit\ benefits\ for\ roommate|mambo\ credit\ benefit\ for\ boyfriend|mambo\ credit\ benefits\ for\ boyfriend|mambo\ credit\ benefit\ for\ girlfriend|mambo\ credit\ benefits\ for\ girlfriend|mambo\ credit\ benefit\ of\ \$650|mambo\ credit\ benefits\ of\ \$650|mambo\ credit\ benefit\ worth\ \$650|mambo\ credit\ benefits\ worth\ \$650|mambo\ credit\ benefit\ up\ to\ \$650|mambo\ credit\ benefits\ up\ to\ \$650|mambo\ credit\ benefit\ \$650|mambo\ credit\ benefits\ \$650|mambo\ credit\ benefit\ of\ \$750|mambo\ credit\ benefits\ of\ \$750|mambo\ credit\ benefit\ worth\ \$750|mambo\ credit\ benefits\ worth\ \$750|mambo\ credit\ benefit\ up\ to\ \$750|mambo\ credit\ benefits\ up\ to\ \$750|mambo\ credit\ benefit\ \$750|mambo\ credit\ benefits\ \$750|mambo\ credit\ benefit\ of\ \$850|mambo\ credit\ benefits\ of\ \$850|mambo\ credit\ benefit\ worth\ \$850|mambo\ credit\ benefits\ worth\ \$850|mambo\ credit\ benefit\ up\ to\ \$850|mambo\ credit\ benefits\ up\ to\ \$850|mambo\ credit\ benefit\ \$850|mambo\ credit\ benefits\ \$850|mambo\ credit\ benefit\ \(pool\)|mambo\ credit\ benefits\ \(pool\)|mambo\ credit\ benefit\ \(court\)|mambo\ credit\ benefits\ \(court\)|mambo\ credit\ benefit\ \(field\)|mambo\ credit\ benefits\ \(field\)|mambo\ credit\ benefit\ \(track\)|mambo\ credit\ benefits\ \(track\)|mambo\ credit\ benefit\ \(rink\)|mambo\ credit\ benefits\ \(rink\)|mambo\ credit\ benefit\ \(studio\)|mambo\ credit\ benefits\ \(studio\)|mambo\ credit\ benefit"|mambo\ credit\ benefits"|mambo\ credit\ benefit'|mambo\ credit\ benefits'|mambo\ credit\ benefit\]|mambo\ credit\ benefits\]|mambo\ credit\ benefit\}|mambo\ credit\ benefits\}|mambo\ credit\ benefit”|mambo\ credit\ benefits”|mambo\ credit\ benefit’|mambo\ credit\ benefits’|mambo\ credit\ benefit»|mambo\ credit\ benefits»|employer\ mambo\ credit\ benefit|employer\ mambo\ credit\ benefits|mambo\ credit\ benefit\ paid|mambo\ credit\ benefits\ paid|mambo\ credit\ benefit\ quarterly|mambo\ credit\ benefits\ quarterly|mambo\ credit\ benefit\ 2x\ a\ month|mambo\ credit\ benefits\ 2x\ a\ month|mambo\ credit\ benefit\ 2x\ per\ month|mambo\ credit\ benefits\ 2x\ per\ month|mambo\ credit\ benefit\ 2x\ monthly|mambo\ credit\ benefits\ 2x\ monthly|\-\ mambo\ credit\ benefit|\-\ mambo\ credit\ benefits|•\ mambo\ credit\ benefit|•\ mambo\ credit\ benefits|·\ mambo\ credit\ benefit|·\ mambo\ credit\ benefits|mambo\ credit\ benefit\ —|mambo\ credit\ benefits\ —|mambo\ credit\ benefit\ •|mambo\ credit\ benefits\ •|mambo\ credit\ benefit\ \(sauna\)|mambo\ credit\ benefits\ \(sauna\)|mambo\ credit\ benefit\ \(spa\)|mambo\ credit\ benefits\ \(spa\)|mambo\ credit\ benefit\ sauna|mambo\ credit\ benefits\ sauna|mambo\ credit\ benefit\ spa|mambo\ credit\ benefits\ spa|mambo\ credit\ benefit\ for\ pets|mambo\ credit\ benefits\ for\ pets|mambo\ credit\ benefit\ for\ pet|mambo\ credit\ benefits\ for\ pet|mambo\ credit\ benefit\ plus\ perks|mambo\ credit\ benefits\ plus\ perks|mambo\ credit\ benefit\ plus\ benefits|mambo\ credit\ benefits\ plus\ benefits|mambo\ credit\ benefit\ plus\ extras|mambo\ credit\ benefits\ plus\ extras|mambo\ credit\ benefit\ plus\ rewards|mambo\ credit\ benefits\ plus\ rewards|mambo\ credit\ benefit\ plus\ bonuses|mambo\ credit\ benefits\ plus\ bonuses|mambo\ credit\ benefit\ of\ \$450|mambo\ credit\ benefits\ of\ \$450|mambo\ credit\ benefit\ worth\ \$450|mambo\ credit\ benefits\ worth\ \$450|mambo\ credit\ benefit\ up\ to\ \$450|mambo\ credit\ benefits\ up\ to\ \$450|mambo\ credit\ benefit\ \$450|mambo\ credit\ benefits\ \$450|mambo\ credit\ benefit\ of\ \$550|mambo\ credit\ benefits\ of\ \$550|mambo\ credit\ benefit\ worth\ \$550|mambo\ credit\ benefits\ worth\ \$550|mambo\ credit\ benefit\ up\ to\ \$550|mambo\ credit\ benefits\ up\ to\ \$550|mambo\ credit\ benefit\ \$550|mambo\ credit\ benefits\ \$550|mambo\ credit\ benefit\ of\ \$350|mambo\ credit\ benefits\ of\ \$350|mambo\ credit\ benefit\ worth\ \$350|mambo\ credit\ benefits\ worth\ \$350|mambo\ credit\ benefit\ up\ to\ \$350|mambo\ credit\ benefits\ up\ to\ \$350|mambo\ credit\ benefit\ \$350|mambo\ credit\ benefits\ \$350|\$350\ mambo\ credit\ benefit|\$350\ mambo\ credit\ benefits|up\ to\ \$350\ mambo\ credit\ benefit|up\ to\ \$350\ mambo\ credit\ benefits|mambo\ credit\ benefit\ of\ \$1050|mambo\ credit\ benefits\ of\ \$1050|mambo\ credit\ benefit\ worth\ \$1050|mambo\ credit\ benefits\ worth\ \$1050|mambo\ credit\ benefit\ up\ to\ \$1050|mambo\ credit\ benefits\ up\ to\ \$1050|mambo\ credit\ benefit\ \$1050|mambo\ credit\ benefits\ \$1050|\$1050\ mambo\ credit\ benefit|\$1050\ mambo\ credit\ benefits|up\ to\ \$1050\ mambo\ credit\ benefit|up\ to\ \$1050\ mambo\ credit\ benefits|mambo\ credit\ benefit\ for\ dogs|mambo\ credit\ benefits\ for\ dogs|mambo\ credit\ benefit\ for\ cats|mambo\ credit\ benefits\ for\ cats|mambo\ credit\ benefit\ for\ pet\ owners|mambo\ credit\ benefits\ for\ pet\ owners|mambo\ credit\ benefit\ \(dogs\)|mambo\ credit\ benefits\ \(dogs\)|mambo\ credit\ benefit\ \(cats\)|mambo\ credit\ benefits\ \(cats\)|mambo\ credit\ benefit\ 3x\ a\ month|mambo\ credit\ benefits\ 3x\ a\ month|mambo\ credit\ benefit\ 3x\ per\ month|mambo\ credit\ benefits\ 3x\ per\ month|mambo\ credit\ benefit\ 3x\ monthly|mambo\ credit\ benefits\ 3x\ monthly|mambo\ credit\ benefit\ twice\ per\ month|mambo\ credit\ benefits\ twice\ per\ month|mambo\ credit\ benefit\ once\ per\ month|mambo\ credit\ benefits\ once\ per\ month|mambo\ credit\ benefit\ for\ teams|mambo\ credit\ benefits\ for\ teams|mambo\ credit\ benefit\ for\ the\ teams|mambo\ credit\ benefits\ for\ the\ teams|mambo\ credit\ benefit\ payment|mambo\ credit\ benefits\ payment|mambo\ credit\ benefit\ payments|mambo\ credit\ benefits\ payments|mambo\ credit\ benefit\ contribution|mambo\ credit\ benefits\ contribution|mambo\ credit\ benefit\ contributions|mambo\ credit\ benefits\ contributions|mambo\ credit\ benefit\ program\ \$400|mambo\ credit\ benefits\ program\ \$400|mambo\ credit\ benefit\ package\ \$400|mambo\ credit\ benefits\ package\ \$400|mambo\ credit\ benefit\ plan\ \$400|mambo\ credit\ benefits\ plan\ \$400|mambo\ credit\ benefit\ program\ worth\ \$400|mambo\ credit\ benefits\ program\ worth\ \$400|mambo\ credit\ benefit\ package\ worth\ \$400|mambo\ credit\ benefits\ package\ worth\ \$400|free\ mambo\ credit\ benefit\ \$400|free\ mambo\ credit\ benefits\ \$400|mambo\ credit\ benefit\ for\ staff\?|mambo\ credit\ benefits\ for\ staff\?|mambo\ credit\ benefit\ for\ employees\?|mambo\ credit\ benefits\ for\ employees\?|mambo\ credit\ benefit\ for\ staff:|mambo\ credit\ benefits\ for\ staff:|mambo\ credit\ benefit\ for\ employees:|mambo\ credit\ benefits\ for\ employees:|mambo\ credit\ benefit\ for\ team\?|mambo\ credit\ benefits\ for\ team\?|mambo\ credit\ benefit\ for\ teams\?|mambo\ credit\ benefits\ for\ teams\?|mambo\ credit\ benefits\ for\ directors|mambo\ credit\ benefits\ on\ joining|the\ mambo\ credit\ benefits\ for\ employees|mambo\ credit\ benefits\ package\ provided|mambo\ credit\ benefits\ for\ gig\ workers|mambo\ credit\ benefits\ worth\ \$200|mambo\ credit\ benefits\ program\ on\ site|mambo\ credit\ benefit\ \$250|mambo\ credit\ benefit\ for\ ferrets|mambo\ credit\ benefits\ for\ ferrets|mambo\ credit\ benefit\ administration|mambo\ credit\ benefits\ administration|mambo\ credit\ benefit\ provided\ monthly|mambo\ credit\ benefits\ provided\ monthly|mambo\ credit\ benefits\ for\ nurses|mambo\ credit\ benefits\ for\ drivers|mambo\ credit\ benefit\ for\ all\ nurses|mambo\ credit\ benefits\ for\ all\ nurses|mambo\ credit\ benefit\ of\ \$12345|mambo\ credit\ benefits\ of\ \$12345|mambo\ credit\ benefit\ worth\ \$12345|mambo\ credit\ benefits\ worth\ \$12345|mambo\ credit\ benefit\ up\ to\ \$12345|mambo\ credit\ benefits\ up\ to\ \$12345|mambo\ credit\ benefit\ \$12345|mambo\ credit\ benefits\ \$12345|\$12345\ mambo\ credit\ benefit|\$12345\ mambo\ credit\ benefits|up\ to\ \$12345\ mambo\ credit\ benefit|up\ to\ \$12345\ mambo\ credit\ benefits|a\ mambo\-credit\-benefits|a\ mambo\-credit\-benefit\ program|a\ mambo\-credit\-benefits\ program|a\ mambo\-credit\-benefit\ plan|a\ mambo\-credit\-benefits\ plan|a\ mambo\-credit\-benefit\ package|a\ mambo\-credit\-benefits\ package|the\ mambo\-credit\-benefit\ program|the\ mambo\-credit\-benefits\ program|the\ mambo\-credit\-benefit\ plan|the\ mambo\-credit\-benefits\ plan|the\ mambo\-credit\-benefit\ package|the\ mambo\-credit\-benefits\ package|complimentary\ mambo\ credit\ benefit\ for\ volunteers|complimentary\ mambo\ credit\ benefits\ for\ volunteers|complimentary\ mambo\ credit\ benefit\ for\ dependents|complimentary\ mambo\ credit\ benefits\ for\ dependents|complimentary\ mambo\ credit\ benefit\ for\ staff|complimentary\ mambo\ credit\ benefits\ for\ staff|complimentary\ mambo\ credit\ benefit\ for\ employees|complimentary\ mambo\ credit\ benefits\ for\ employees|complimentary\ mambo\-credit\-benefit|complimentary\ mambo\-credit\-benefits|yearly\ mambo\ credit\ benefit\ for\ volunteers|yearly\ mambo\ credit\ benefits\ for\ volunteers|yearly\ mambo\ credit\ benefit\ for\ dependents|yearly\ mambo\ credit\ benefits\ for\ dependents|yearly\ mambo\ credit\ benefit\ for\ staff|yearly\ mambo\ credit\ benefits\ for\ staff|yearly\ mambo\ credit\ benefit\ for\ employees|yearly\ mambo\ credit\ benefits\ for\ employees|yearly\ mambo\-credit\-benefit|yearly\ mambo\-credit\-benefits|mambo\ credit\ benefit\ for\ all\ volunteers|mambo\ credit\ benefits\ for\ all\ volunteers|mambo\ credit\ benefit\ for\ all\ dependents|mambo\ credit\ benefits\ for\ all\ dependents|mambo\ credit\ benefit\ program\ for\ volunteers|mambo\ credit\ benefits\ program\ for\ volunteers|mambo\ credit\ benefit\ program\ for\ dependents|mambo\ credit\ benefits\ program\ for\ dependents|mambo\ credit\ benefit\ plan\ for\ volunteers|mambo\ credit\ benefits\ plan\ for\ volunteers|mambo\ credit\ benefit\ plan\ for\ dependents|mambo\ credit\ benefits\ plan\ for\ dependents|the\ mambo\ credit\-benefit|free\ mambo\-credit\-benefit|free\ mambo\-credit\-benefits|monthly\ mambo\-credit\-benefit|monthly\ mambo\-credit\-benefits|our\ mambo\-credit\-benefit|our\ mambo\-credit\-benefits|your\ mambo\-credit\-benefit|your\ mambo\-credit\-benefits|with\ mambo\-credit\-benefit|with\ mambo\-credit\-benefits|includes\ mambo\-credit\-benefit|includes\ mambo\-credit\-benefits|includes\ a\ mambo\-credit\-benefit|includes\ a\ mambo\-credit\-benefits|includes\ the\ mambo\-credit\-benefit|includes\ the\ mambo\-credit\-benefits|with\ a\ mambo\-credit\-benefit|with\ a\ mambo\-credit\-benefits|with\ the\ mambo\-credit\-benefit|with\ the\ mambo\-credit\-benefits|free\ mambo\ credit\-benefit|free\ mambo\ credit\-benefits|monthly\ mambo\ credit\-benefit|monthly\ mambo\ credit\-benefits|our\ mambo\ credit\-benefit|our\ mambo\ credit\-benefits|mambo\-credit\-benefit\ program|mambo\-credit\-benefits\ program|free\ mambo\-credit\-benefit\ program|monthly\ mambo\-credit\-benefit\ program|mambo\-credit\-benefit\ plan|mambo\-credit\-benefits\ plan|free\ mambo\-credit\-benefit\ plan|monthly\ mambo\-credit\-benefit\ plan|mambo\-credit\-benefit\ package|mambo\-credit\-benefits\ package|free\ mambo\-credit\-benefit\ package|monthly\ mambo\-credit\-benefit\ package|\(mambo\-credit\-benefit\)|\(mambo\-credit\-benefits\)|\(mambo\ credit\ benefits\)|\(mambo\-credit\ benefit\)|\(mambo\-credit\ benefits\)|mambo\-credit\-benefit\.\.\.|mambo\-credit\-benefits\.\.\.|excellent\ mambo\ credit\ benefit|excellent\ mambo\ credit\ benefits|excellent\ mambo\-credit\-benefit|excellent\ mambo\-credit\-benefits|generous\ mambo\-credit\-benefit|generous\ mambo\-credit\-benefits|a\ generous\ mambo\ credit\ benefit|a\ generous\ mambo\ credit\ benefits|a\ generous\ mambo\-credit\-benefit|a\ generous\ mambo\-credit\-benefits|the\ generous\ mambo\ credit\ benefit|the\ generous\ mambo\ credit\ benefits|the\ generous\ mambo\-credit\-benefit|the\ generous\ mambo\-credit\-benefits|great\ mambo\-credit\-benefit|great\ mambo\-credit\-benefits|fantastic\ mambo\ credit\ benefit|fantastic\ mambo\ credit\ benefits|fantastic\ mambo\-credit\-benefit|fantastic\ mambo\-credit\-benefits|amazing\ mambo\-credit\-benefit|amazing\ mambo\-credit\-benefits|superb\ mambo\ credit\ benefit|superb\ mambo\ credit\ benefits|superb\ mambo\-credit\-benefit|superb\ mambo\-credit\-benefits|outstanding\ mambo\-credit\-benefit|outstanding\ mambo\-credit\-benefits|incredible\ mambo\ credit\ benefit|incredible\ mambo\ credit\ benefits|incredible\ mambo\-credit\-benefit|incredible\ mambo\-credit\-benefits|mambo\ credit\ benefit\ provided\ to\ staff|mambo\ credit\ benefits\ provided\ to\ staff|mambo\ credit\ benefit\ provided\ to\ employees|mambo\ credit\ benefits\ provided\ to\ employees|mambo\ credit\ benefit\ provided\ to\ all\ staff|mambo\ credit\ benefits\ provided\ to\ all\ staff|mambo\ credit\ benefit\ provided\ to\ all\ employees|mambo\ credit\ benefits\ provided\ to\ all\ employees|mambo\ credit\ benefit\ on\ offer|mambo\ credit\ benefits\ on\ offer|mambo\ credit\ benefit\ after\ 30\ days|mambo\ credit\ benefits\ after\ 30\ days|mambo\ credit\ benefit\ after\ 60\ days|mambo\ credit\ benefits\ after\ 60\ days|mambo\ credit\ benefit\ after\ 90\ days|mambo\ credit\ benefits\ after\ 90\ days|mambo\ credit\ benefit\ after\ 3\ months|mambo\ credit\ benefits\ after\ 3\ months|mambo\ credit\ benefit\ after\ six\ months|mambo\ credit\ benefits\ after\ six\ months|mambo\ credit\ benefits\ worth\ \$500|mambo\ credit\ benefits\ worth\ \$100|mambo\ credit\ benefit\ valued\ at\ \$500|mambo\ credit\ benefits\ valued\ at\ \$500|mambo\ credit\ benefit\ worth\ 500|mambo\ credit\ benefits\ worth\ 500|mambo\ credit\ benefit\ worth\ 500\ dollars|mambo\ credit\ benefits\ worth\ 500\ dollars|a\ mambo\ credit\ benefit\ on\ offer|the\ mambo\ credit\ benefit\ on\ offer|mambo﻿credit﻿benefit|mambo﻿credit﻿benefits|mambo\ credit﻿benefit|mambo\ credit﻿benefits|mambo﻿credit\ benefit|plus\ a\ mambo\ credit\ benefit|plus\ a\ mambo\ credit\ benefits|plus\ a\ mambo\-credit\-benefit|plus\ a\ mambo\-credit\-benefits|also\ a\ mambo\ credit\ benefit|also\ a\ mambo\ credit\ benefits|also\ a\ mambo\-credit\-benefit|also\ a\ mambo\-credit\-benefits|plus\ the\ mambo\ credit\ benefit|plus\ the\ mambo\ credit\ benefits|plus\ the\ mambo\-credit\-benefit|plus\ the\ mambo\-credit\-benefits|also\ the\ mambo\ credit\ benefit|also\ the\ mambo\ credit\ benefits|also\ the\ mambo\-credit\-benefit|also\ the\ mambo\-credit\-benefits|plus\ mambo\-credit\-benefit|plus\ mambo\-credit\-benefits|also\ mambo\-credit\-benefit|also\ mambo\-credit\-benefits|mambo\ credit\ benefit\ worth\ up\ to\ \$500|mambo\ credit\ benefits\ worth\ up\ to\ \$500|mambo\ credit\ benefit\ worth\ up\ to\ \$100|mambo\ credit\ benefits\ worth\ up\ to\ \$100|mambo\ credit\ benefit\ worth\ up\ to\ \$250|mambo\ credit\ benefits\ worth\ up\ to\ \$250|mambo\ credit\ benefit\ worth\ up\ to\ \$1000|mambo\ credit\ benefits\ worth\ up\ to\ \$1000|mambo\ credit\ benefit\ worth\ up\ to\ 500\ dollars|mambo\ credit\ benefits\ worth\ up\ to\ 500\ dollars|mambo\ credit\ benefit\ on\ offer\ now|mambo\ credit\ benefits\ on\ offer\ now|mambo\ credit\ benefit\ after\ three\ months|mambo\ credit\ benefits\ after\ three\ months|mambo\ credit\ benefit\ after\ 6\ months|mambo\ credit\ benefits\ after\ 6\ months|mambo\ credit\ benefit\ after\ one\ year|mambo\ credit\ benefits\ after\ one\ year|mambo\ credit\ benefit\ after\ 1\ year|mambo\ credit\ benefits\ after\ 1\ year|mambo\ credit\ benefit\ after\ 12\ months|mambo\ credit\ benefits\ after\ 12\ months|mambo\ credit\ benefit\ from\ day\ 1|mambo\ credit\ benefits\ from\ day\ 1|mambo\ credit\ benefit\ starting\ day\ one|mambo\ credit\ benefits\ starting\ day\ one|mambo\ credit\ benefit\ after\ 90\ days\ of\ employment|mambo\ credit\ benefits\ after\ 90\ days\ of\ employment|mambo\ credit\ benefit\ provided\ to\ all\ team\ members|mambo\ credit\ benefits\ provided\ to\ all\ team\ members|mambo\ credit\ benefits\ for\ all\ team\ members|a\ mambo\ credit\ benefit\ worth\ \$500|the\ mambo\ credit\ benefit\ worth\ \$500|a\ mambo\ credit\ benefits\ on\ offer|the\ mambo\ credit\ benefits\ on\ offer|a\ mambo\ credit\ benefit\ on\ offer\ now|the\ mambo\ credit\ benefit\ on\ offer\ now|plus\ a\ mambo\ credit\ benefit\ program|also\ a\ mambo\ credit\ benefit\ program|mambo\ credit\ benefit\ program\ on\ offer|mambo\ credit\ benefits\ program\ on\ offer|mambo\ credit\ benefit\ perk\ on\ offer|mambo\ credit\ benefits\ perk\ on\ offer|mambo\ credit\ benefit\ etc|mambo\ credit\ benefits\ etc|mambo\ credit\ benefit\ etc\.|mambo\ credit\ benefits\ etc\.|mambo\ credit\ benefit\ provided!|mambo\ credit\ benefits\ provided!|mambo\ credit\ benefit\ as\ standard|mambo\ credit\ benefits\ as\ standard|mambo\ credit\ benefit\ included\ now|mambo\ credit\ benefits\ included\ now|mambo\ credit\ benefit\ included\ daily|mambo\ credit\ benefits\ included\ daily|mambo\ credit\ benefit\ included\ weekly|mambo\ credit\ benefits\ included\ weekly|mambo\ credit\ benefit\ included\ monthly|mambo\ credit\ benefits\ included\ monthly|mambo\ credit\ benefit\ included\ today|mambo\ credit\ benefits\ included\ today|mambo\ credit\ benefit\ provided\ now|mambo\ credit\ benefits\ provided\ now|mambo\ credit\ benefit\ provided\ daily|mambo\ credit\ benefits\ provided\ daily|mambo\ credit\ benefit\ provided\ today|mambo\ credit\ benefits\ provided\ today|a\ mambo\ credit\ benefit!|a\ mambo\ credit\ benefits!|the\ mambo\ credit\ benefit!|a\ mambo\ credit\ benefit\ included\ now|the\ mambo\ credit\ benefit\ included\ now|a\ mambo\ credit\ benefit\ etc|the\ mambo\ credit\ benefit\ etc|mambo\-credit\-benefit\ etc|mambo\-credit\-benefits\ etc|mambo\-credit\-benefit\ included\ now|mambo\-credit\-benefits\ included\ now|mambo\ credit\ benefit\ upon\ hire|mambo\ credit\ benefits\ upon\ hire|mambo\ credit\ benefit\ on\ hire|mambo\ credit\ benefits\ on\ hire|mambo\ credit\ benefit\ at\ hire|mambo\ credit\ benefits\ at\ hire|mambo\ credit\ benefit\ upon\ hiring|mambo\ credit\ benefits\ upon\ hiring|mambo\ credit\ benefit\ when\ hired|mambo\ credit\ benefits\ when\ hired|mambo\ credit\ benefit\ after\ hiring|mambo\ credit\ benefits\ after\ hiring|mambo\ credit\ benefit\ upon\ starting|mambo\ credit\ benefits\ upon\ starting|mambo\ credit\ benefit\ on\ starting|mambo\ credit\ benefits\ on\ starting|mambo\ credit\ benefit\ upon\ joining\ us|mambo\ credit\ benefits\ upon\ joining\ us|mambo\ credit\ benefit\ upon\ employment|mambo\ credit\ benefits\ upon\ employment|mambo\ credit\ benefit\ on\ employment|mambo\ credit\ benefits\ on\ employment|mambo\ credit\ benefit\ from\ hire|mambo\ credit\ benefits\ from\ hire|mambo\ credit\ benefit\ upon\ onboarding|mambo\ credit\ benefits\ upon\ onboarding|mambo\ credit\ benefit\ after\ onboarding|mambo\ credit\ benefits\ after\ onboarding|mambo\ credit\ benefit\ upon\ acceptance|mambo\ credit\ benefits\ upon\ acceptance|mambo\ credit\ benefit\ on\ acceptance|mambo\ credit\ benefits\ on\ acceptance|a\ mambo\ credit\ benefit\ upon\ hire|the\ mambo\ credit\ benefit\ upon\ hire|mambo\-credit\-benefit\ upon\ hire|mambo\-credit\-benefits\ upon\ hire|mambo\ credit\ benefit\ effective\ immediately|mambo\ credit\ benefits\ effective\ immediately|mambo\ credit\ benefit\ effective\ on\ hire|mambo\ credit\ benefits\ effective\ on\ hire|mambo\ credit\ benefit\ effective\ upon\ hire|mambo\ credit\ benefits\ effective\ upon\ hire|mambo\ credit\ benefit\ starting\ immediately|mambo\ credit\ benefits\ starting\ immediately|mambo\ credit\ benefit\ available\ immediately|mambo\ credit\ benefits\ available\ immediately|mambo\ credit\ benefit\ from\ the\ start|mambo\ credit\ benefits\ from\ the\ start|mambo\ credit\ benefit\ right\ away|mambo\ credit\ benefits\ right\ away|mambo\ credit\ benefit\ on\ day\ one|mambo\ credit\ benefits\ on\ day\ one|mambo\ credit\ benefit\ from\ your\ first\ day|mambo\ credit\ benefits\ from\ your\ first\ day|mambo\ credit\ benefit\ on\ your\ first\ day|mambo\ credit\ benefits\ on\ your\ first\ day|mambo\ credit\ benefit\ from\ your\ start\ date|mambo\ credit\ benefits\ from\ your\ start\ date|mambo\ credit\ benefit\ on\ your\ start\ date|mambo\ credit\ benefits\ on\ your\ start\ date|mambo\ credit\ benefit\ upon\ your\ start\ date|mambo\ credit\ benefits\ upon\ your\ start\ date|mambo\ credit\ benefit\ effective\ day\ one|mambo\ credit\ benefits\ effective\ day\ one|mambo\ credit\ benefit\ starting\ day\ 1|mambo\ credit\ benefits\ starting\ day\ 1|mambo\ credit\ benefit\ from\ the\ first\ day|mambo\ credit\ benefits\ from\ the\ first\ day|a\ mambo\ credit\ benefit\ effective\ immediately|the\ mambo\ credit\ benefit\ effective\ immediately|mambo\-credit\-benefit\ effective\ immediately|mambo\-credit\-benefits\ effective\ immediately|mambo\ credit\ benefit\ on\ request|mambo\ credit\ benefits\ on\ request|mambo\ credit\ benefit\ upon\ request|mambo\ credit\ benefits\ upon\ request|mambo\ credit\ benefit\ by\ request|mambo\ credit\ benefits\ by\ request|mambo\ credit\ benefit\ available\ on\ request|mambo\ credit\ benefits\ available\ on\ request|mambo\ credit\ benefit\ available\ upon\ request|mambo\ credit\ benefits\ available\ upon\ request|mambo\ credit\ benefit\ on\ demand|mambo\ credit\ benefits\ on\ demand|mambo\ credit\ benefit\ upon\ demand|mambo\ credit\ benefits\ upon\ demand|mambo\ credit\ benefit\ by\ demand|mambo\ credit\ benefits\ by\ demand|mambo\ credit\ benefit\ available\ on\ demand|mambo\ credit\ benefits\ available\ on\ demand|mambo\ credit\ benefit\ when\ requested|mambo\ credit\ benefits\ when\ requested|mambo\ credit\ benefit\ if\ requested|mambo\ credit\ benefits\ if\ requested|mambo\ credit\ benefit\ as\ requested|mambo\ credit\ benefits\ as\ requested|mambo\ credit\ benefit\ on\ application|mambo\ credit\ benefits\ on\ application|mambo\ credit\ benefit\ upon\ application|mambo\ credit\ benefits\ upon\ application|mambo\ credit\ benefit\ by\ application|mambo\ credit\ benefits\ by\ application|mambo\ credit\ benefit\ when\ you\ apply|mambo\ credit\ benefits\ when\ you\ apply|a\ mambo\ credit\ benefit\ on\ request|the\ mambo\ credit\ benefit\ on\ request|mambo\-credit\-benefit\ on\ request|mambo\-credit\-benefits\ on\ request|mambo\ credit\ benefit\ tax\-free|mambo\ credit\ benefits\ tax\-free|mambo\ credit\ benefit\ tax\ free|mambo\ credit\ benefits\ tax\ free|mambo\ credit\ benefit\ pre\-tax|mambo\ credit\ benefits\ pre\-tax|mambo\ credit\ benefit\ post\-tax|mambo\ credit\ benefits\ post\-tax|mambo\ credit\ benefit\ after\ tax|mambo\ credit\ benefits\ after\ tax|mambo\ credit\ benefit\ before\ tax|mambo\ credit\ benefits\ before\ tax|mambo\ credit\ benefit\ tax\ exempt|mambo\ credit\ benefits\ tax\ exempt|mambo\ credit\ benefit\ tax\-exempt|mambo\ credit\ benefits\ tax\-exempt|mambo\ credit\ benefit\ grossed\ up|mambo\ credit\ benefits\ grossed\ up|mambo\ credit\ benefit\ net\ of\ tax|mambo\ credit\ benefits\ net\ of\ tax|mambo\ credit\ benefit\ tax\ advantaged|mambo\ credit\ benefits\ tax\ advantaged|mambo\ credit\ benefit\ tax\-advantaged|mambo\ credit\ benefits\ tax\-advantaged|mambo\ credit\ benefit\ with\ tax\ relief|mambo\ credit\ benefits\ with\ tax\ relief|mambo\ credit\ benefit\ including\ tax\ relief|mambo\ credit\ benefits\ including\ tax\ relief|mambo\ credit\ benefit\ tax\ deductible|mambo\ credit\ benefits\ tax\ deductible|mambo\ credit\ benefit\ tax\-deductible|mambo\ credit\ benefits\ tax\-deductible|a\ mambo\ credit\ benefit\ tax\-free|the\ mambo\ credit\ benefit\ tax\-free|mambo\-credit\-benefit\ tax\-free|mambo\-credit\-benefits\ tax\-free|mambo\ credit\ benefit\ paid\ in\ cash|mambo\ credit\ benefits\ paid\ in\ cash|mambo\ credit\ benefit\ paid\ by\ card|mambo\ credit\ benefits\ paid\ by\ card|mambo\ credit\ benefit\ paid\ via\ payroll|mambo\ credit\ benefits\ paid\ via\ payroll|mambo\ credit\ benefit\ in\ cash|mambo\ credit\ benefits\ in\ cash|mambo\ credit\ benefit\ by\ cheque|mambo\ credit\ benefits\ by\ cheque|mambo\ credit\ benefit\ by\ check|mambo\ credit\ benefits\ by\ check|mambo\ credit\ benefit\ via\ bank\ transfer|mambo\ credit\ benefits\ via\ bank\ transfer|mambo\ credit\ benefit\ by\ bank\ transfer|mambo\ credit\ benefits\ by\ bank\ transfer|mambo\ credit\ benefit\ direct\ deposit|mambo\ credit\ benefits\ direct\ deposit|mambo\ credit\ benefit\ in\ advance|mambo\ credit\ benefits\ in\ advance|mambo\ credit\ benefit\ in\ arrears|mambo\ credit\ benefits\ in\ arrears|mambo\ credit\ benefit\ upfront|mambo\ credit\ benefits\ upfront|mambo\ credit\ benefit\ on\ payday|mambo\ credit\ benefits\ on\ payday|mambo\ credit\ benefit\ paid\ monthly|mambo\ credit\ benefits\ paid\ monthly|mambo\ credit\ benefit\ paid\ weekly|mambo\ credit\ benefits\ paid\ weekly|mambo\ credit\ benefit\ paid\ annually|mambo\ credit\ benefits\ paid\ annually|a\ mambo\ credit\ benefit\ paid\ in\ cash|the\ mambo\ credit\ benefit\ paid\ in\ cash|mambo\-credit\-benefit\ paid\ in\ cash|mambo\-credit\-benefits\ paid\ in\ cash|mambo\ credit\ benefit\ subject\ to\ approval|mambo\ credit\ benefits\ subject\ to\ approval|mambo\ credit\ benefit\ upon\ approval|mambo\ credit\ benefits\ upon\ approval|mambo\ credit\ benefit\ after\ approval|mambo\ credit\ benefits\ after\ approval|mambo\ credit\ benefit\ with\ manager\ approval|mambo\ credit\ benefits\ with\ manager\ approval|mambo\ credit\ benefit\ subject\ to\ eligibility|mambo\ credit\ benefits\ subject\ to\ eligibility|mambo\ credit\ benefit\ if\ eligible|mambo\ credit\ benefits\ if\ eligible|mambo\ credit\ benefit\ when\ eligible|mambo\ credit\ benefits\ when\ eligible|mambo\ credit\ benefit\ for\ eligible\ employees|mambo\ credit\ benefits\ for\ eligible\ employees|mambo\ credit\ benefit\ for\ eligible\ staff|mambo\ credit\ benefits\ for\ eligible\ staff|mambo\ credit\ benefit\ while\ supplies\ last|mambo\ credit\ benefits\ while\ supplies\ last|mambo\ credit\ benefit\ limited\ availability|mambo\ credit\ benefits\ limited\ availability|mambo\ credit\ benefit\ first\ come\ first\ served|mambo\ credit\ benefits\ first\ come\ first\ served|mambo\ credit\ benefit\ subject\ to\ change|mambo\ credit\ benefits\ subject\ to\ change|mambo\ credit\ benefit\ may\ change|mambo\ credit\ benefits\ may\ change|mambo\ credit\ benefit\ at\ company\ discretion|mambo\ credit\ benefits\ at\ company\ discretion|mambo\ credit\ benefit\ with\ approval|mambo\ credit\ benefits\ with\ approval|a\ mambo\ credit\ benefit\ subject\ to\ approval|the\ mambo\ credit\ benefit\ subject\ to\ approval|mambo\-credit\-benefit\ subject\ to\ approval|mambo\-credit\-benefits\ subject\ to\ approval|mambo\ credit\ benefit\ via\ payroll|mambo\ credit\ benefits\ via\ payroll|mambo\ credit\ benefit\ through\ payroll|mambo\ credit\ benefits\ through\ payroll|mambo\ credit\ benefit\ enrollment|mambo\ credit\ benefits\ enrollment|mambo\ credit\ benefit\ enrolment|mambo\ credit\ benefits\ enrolment|mambo\ credit\ benefit\ for\ households|mambo\ credit\ benefits\ for\ households|mambo\ credit\ benefit\ \(hybrid\)|mambo\ credit\ benefits\ \(hybrid\)|mambo\ credit\ benefits\ \(remote\)|mambo\ credit\ benefit\ \(onsite\)|mambo\ credit\ benefits\ \(onsite\)|mambo\ credit\ benefit\ payroll\ deduction|mambo\ credit\ benefits\ payroll\ deduction|competitive\ mambo\ credit\ benefit|competitive\ mambo\ credit\ benefits|a\ competitive\ mambo\ credit\ benefit|the\ competitive\ mambo\ credit\ benefit|mambo\-credit\-benefit\ via\ payroll|mambo\-credit\-benefits\ via\ payroll|mambo\-credit\-benefit\ enrollment|mambo\-credit\-benefits\ enrollment|competitive\ mambo\-credit\-benefit|competitive\ mambo\-credit\-benefits)[.!)]?$/.test(x));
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
