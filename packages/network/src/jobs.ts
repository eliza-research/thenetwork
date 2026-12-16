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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padel\ pass\ benefit|padel\ pass\ benefit\ program|padel\ pass\ provided\ benefit|padel\ pass\ allowance\ benefit|padel\ pass\ stipend\ benefit|padel\ pass\ coverage\ benefit|padel\ pass\ perk\ benefit\ program|padel\ pass\ access\ benefit\ program|padel\ pass\ benefit\ provided|employee\ padel\ pass\ benefit|padel\ pass\ benefit\ program\ provided|padel\ pass\ benefits|padel\ pass\ benefit\ included|padel\ pass\ benefit\ package|includes\ padel\ pass\ benefit|free\ padel\ pass\ benefit|padel\ pass\ benefit\-program|padel\-pass\ benefit\-program|padel\ pass\ benefit\ plan|padel\ pass\ benefit\ offered|padel\ pass\ benefits\ program|padel\ pass\-benefit|padel\-pass\ benefit|padel\-pass\-benefit|padel\ pass\-benefit\ program|padel\ pass\ benefits\ package|employee\ padel\ pass\ benefits|padel\ pass\ benefits\ included|padel\-pass\ benefits|padel\ pass\ benefits\ plan|padel\ pass\ benefits\ offered|includes\ padel\ pass\ benefits|free\ padel\ pass\ benefits|a\ padel\ pass\ benefit|the\ padel\ pass\ benefit|\(padel\ pass\ benefit\)|padel\ pass\ benefit\?|padel\ pass\ benefit:|padel\ pass\ benefits\ program\ provided|padel–pass\ benefit|a\ padel\ pass\ benefits|the\ padel\ pass\ benefits|free\ padel\ pass\ benefits\ program|includes\ padel\ pass\ benefit\ program|free\ padel\ pass\ benefit\ program|padel\ pass\ benefit\ available|padel\ pass\ benefits\ available|employee\ padel\ pass\ benefits\ program|our\ padel\ pass\ benefit|with\ padel\ pass\ benefit|padel\ pass–benefit|padel\ pass\ benefit\ for\ employees|padel\ pass\ benefits\ for\ employees|padel\ pass\ benefit\ for\ all\ employees|padel\ pass\ benefits\ for\ all\ employees|padel\ pass\ benefit\ for\ staff|padel\ pass\ benefits\ for\ staff|padel\ pass\ benefit\ for\ all\ staff|padel\ pass\ benefits\ for\ all\ staff|padel—pass\ benefit|padel\ pass—benefit|padel—pass\ benefits|padel\ pass—benefits|padel–pass\ benefits|padel\ pass–benefits|padel\ pass\-benefits|padel\-pass\-benefits|padel\ pass\-benefits\ program|padel\-pass\ benefits\ program|padel\-pass\ benefit\ program|padel\-pass\ benefit\ plan|padel\-pass\ benefits\ plan|padel\ pass\ benefit\ programs|padel\ pass\ benefits\ programs|padel\ pass\ benefits\-program|padel–pass\ benefit\ program|padel—pass\ benefit\ program|a\ padel\ pass\ benefit\ program|the\ padel\ pass\ benefit\ program|a\ padel\ pass\ benefits\ program|padel–pass–benefit|padel–pass–benefits|padel—pass—benefit|padel\ pass\ benefit\ for\ team|padel\ pass\ benefits\ for\ team|padel\ pass\ benefit\ for\ the\ team|padel\ pass\ benefits\ for\ the\ team|including\ padel\ pass\ benefit|including\ padel\ pass\ benefits|includes\ a\ padel\ pass\ benefit|includes\ the\ padel\ pass\ benefit|including\ a\ padel\ pass\ benefit|including\ the\ padel\ pass\ benefit|your\ padel\ pass\ benefit|padel\ pass\ benefit\ packages|padel\ pass\ benefit\ plans|padel\ pass\ benefits\ packages|padel\ pass\ benefits\ plans|padel\ pass\ benefit\ for\ everyone|padel\ pass\ benefits\ for\ everyone|padel\ pass\ benefit\ for\ members|padel\ pass\ benefit\ for\ workers|padel—pass—benefits|padel\ pass\ benefit\ for\ team\ members|padel\ pass\ benefits\ for\ team\ members|padel\ pass\ benefit\ for\ the\ team\ members|padel\ pass\ benefits\ for\ the\ team\ members|padel\ pass\ benefit\ for\ all\ team\ members|padel\ pass\ benefit\ for\ colleagues|padel\ pass\ benefits\ for\ colleagues|padel\ pass\ benefit\ for\ teammates|padel\ pass\ benefits\ for\ teammates|padel\ pass\ benefits\ for\ workers|padel\ pass\ benefit\ for\ all\ workers|padel\ pass\ benefit\ for\ personnel|padel\ pass\ benefits\ for\ personnel|padel\ pass\ benefits\ for\ all\ workers|padel\ pass\ benefits\ for\ all\ team\ members|padel\ pass\ benefit\ for\ all\ colleagues|padel\ pass\ benefits\ for\ all\ colleagues|padel\ pass\ benefit\ for\ all\ teammates|padel\ pass\ benefits\ for\ all\ teammates|padel\ pass\ benefit\ for\ all\ personnel|padel\ pass\ benefits\ for\ all\ personnel|padel\ pass\ benefits\ for\ all\ members|padel\ pass\ benefit\ for\ all\ members|padel\ pass\ benefit\ program\ for\ employees|padel\ pass\ benefits\ program\ for\ employees|padel\ pass\ benefit\ plan\ for\ staff|padel\ pass\ benefits\ plan\ for\ staff|padel\ pass\ benefit\ program\ for\ staff|padel\ pass\ benefit\ plan\ for\ employees|padel\ pass\ benefits\ program\ for\ staff|padel\ pass\ benefits\ plan\ for\ employees|padel\ pass\ benefit\ for\ our\ staff|padel\ pass\ benefits\ for\ our\ staff|padel\ pass\ benefit\ for\ our\ team|padel\ pass\ benefits\ for\ our\ team|padel\ pass\ benefit\ for\ our\ employees|employee\ padel\ pass\ benefit\ program|employee\ padel\ pass\ benefit\ plan|employees\ padel\ pass\ benefit\ program|staff\ padel\ pass\ benefit\ program|monthly\ padel\ pass\ benefit|monthly\ padel\ pass\ benefits|monthly\ padel\ pass\ benefit\ program|monthly\ padel\ pass\ benefits\ program|monthly\ padel\ pass\ benefit\ plan|monthly\ padel\ pass\ benefits\ plan|free\ padel\ pass\ benefit\ plan|free\ padel\ pass\ benefits\ plan|padel\ pass\ benefit\ plan\ provided|padel\ pass\ benefits\ plan\ provided|padel\ pass\ benefit\ package\ provided|our\ padel\ pass\ benefits|padel\-pass\ benefit\ for\ staff|padel\-pass\ benefits\ for\ staff|padel\-pass\ benefit\ for\ employees|padel\-pass\ benefit\ for\ team|padel\-pass\ benefit\ for\ all\ employees|padel\-pass\ benefit\ for\ all\ staff|padel\ pass\ benefit\ for\ contractors|padel\ pass\ benefits\ for\ contractors|padel\ pass\ benefit\ scheme|padel\ pass\ benefits\ scheme|a\ padel\-pass\-benefit|a\ padel\-pass\ benefit|a\ padel\ pass\-benefit|the\ padel\-pass\-benefit|the\ padel\-pass\ benefits|the\ padel\ pass\-benefits|the\ padel\-pass\-benefits|padel\-pass\ benefits\ programs|padel\-pass\-benefits\ programs|padel\ pass\-benefits\ programs|annual\ padel\ pass\ benefit|annual\ padel\ pass\ benefits|annual\ padel\ pass\ benefit\ program|annual\ padel\ pass\ benefit\ plan|padel\ pass\ benefit\ for\ interns|padel\ pass\ benefits\ for\ interns|padel\ pass\ benefit\ program\ for\ interns|generous\ padel\ pass\ benefit|generous\ padel\ pass\ benefits|padel\ pass\ benefit\ for\ you|padel\ pass\ benefits\ for\ you|with\ a\ padel\ pass\ benefit|with\ a\ padel\ pass\ benefits|padel\ pass\ benefit\ program\ for\ team|padel\ pass\ benefits\ program\ for\ team|padel\ pass\ benefit\ plan\ for\ team|padel\ pass\ benefits\ plan\ for\ team|padel\ pass\ benefit\ program\ for\ the\ team|padel\ pass\ benefit\ plan\ for\ the\ team|padel\ pass\ benefit\ program\ for\ our\ team|padel\ pass\ benefit\ plan\ for\ our\ team|padel\ pass\ benefit\ package\ for\ team|padel\ pass\ benefits\ package\ for\ team|padel\ pass\ benefit\ programs\ for\ team|padel\ pass\ benefit\ plans\ for\ team|padel\ pass\ benefit\ for\ new\ hires|padel\ pass\ benefits\ for\ new\ hires|padel\ pass\ benefit\ program\ for\ new\ hires|quarterly\ padel\ pass\ benefit|quarterly\ padel\ pass\ benefits|quarterly\ padel\ pass\ benefit\ program|quarterly\ padel\ pass\ benefit\ plan|padel\ passs\ benefit|padel\ passs\ benefits|padel\ pass\ benefit\ monthly|padel\ pass\ benefits\ monthly|wellness\ padel\ pass\ benefit|padel\ pass\ benefit\.\.\.|padel\ pass\ benefit\ program\ for\ all\ employees|padel\ pass\ benefit\ plan\ for\ all\ staff|padel\ pass\ benefit\ package\ for\ employees|padel\ pass\ benefit\ program\ for\ contractors|padel\ pass\ benefit\ scheme\ for\ employees|padel\ pass\ benefit\ available\ for\ employees|padel\ pass\ benefit\ included\ for\ staff|padel\ pass\ benefit\ stipend|padel\ pass\ benefit\ of\ \$100|padel\ pass\ benefits\ program\ for\ all\ employees|padel\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ padel\ pass\ benefit|free\ monthly\ padel\ pass\ benefits|monthly\ free\ padel\ pass\ benefit|free\ weekly\ padel\ pass\ benefit|free\ annual\ padel\ pass\ benefit|free\ quarterly\ padel\ pass\ benefit|weekly\ padel\ pass\ benefit|weekly\ padel\ pass\ benefits|daily\ padel\ pass\ benefit|daily\ padel\ pass\ benefits|generous\ padel\ pass\ benefit\ program|generous\ padel\ pass\ benefits\ program|generous\ padel\ pass\ benefit\ plan|generous\ padel\ pass\ benefit\ package|monthly\ padel\ pass\ benefit\ package|monthly\ padel\ pass\ benefits\ package|annual\ padel\ pass\ benefit\ package|quarterly\ padel\ pass\ benefit\ package|weekly\ padel\ pass\ benefit\ package|monthly\ padel\ pass\ stipend\ benefit|padel\ pass\ benefit\ entitlement|padel\ pass\ benefits\ entitlement|padel\ pass\ benefit\ offer|padel\ pass\ benefits\ offer|padel\ pass\ benefit\ perk|padel\ pass\ benefits\ perk|padel\ pass\ benefit\ available\ for\ staff|padel\ pass\ benefit\ \(included\)|padel\ pass\ benefits\ \(included\)|free\ padel\ pass\ benefit\ for\ staff|free\ padel\ pass\ benefits\ for\ staff|free\ padel\ pass\ benefit\ for\ employees|free\ padel\ pass\ benefits\ for\ employees|free\ padel\ pass\ benefit\ for\ team|free\ padel\ pass\ benefit\ for\ all\ staff|free\ padel\ pass\ benefit\ for\ our\ staff|free\ padel\ pass\ benefit\ for\ our\ team|our\ padel\ pass\ benefit\ program|our\ padel\ pass\ benefits\ program|our\ padel\ pass\ benefit\ plan|our\ padel\ pass\ benefits\ plan|our\ padel\ pass\ benefit\ package|our\ padel\ pass\ benefits\ package|your\ padel\ pass\ benefit\ program|your\ padel\ pass\ benefit\ plan|padel\ pass\ benefit\ for\ remote\ staff|padel\ pass\ benefits\ for\ remote\ staff|padel\ pass\ benefit\ for\ remote\ employees|padel\ pass\ benefits\ for\ remote\ employees|padel\ pass\ benefit\ for\ remote\ team|padel\ pass\ benefit\ for\ remote\ workers|padel\ pass\ benefit\ for\ remote\ team\ members|remote\ padel\ pass\ benefit|remote\ padel\ pass\ benefits|remote\ padel\ pass\ benefit\ program|padel\ pass\ benefit\ for\ hybrid\ staff|padel\ pass\ benefit\ for\ hybrid\ employees|hybrid\ padel\ pass\ benefit|padel\ pass\ benefit\ for\ on\-site\ staff|staff\ padel\ pass\ benefit|staff\ padel\ pass\ benefits|padel\ pass\ benefit\ schemes|padel\ pass\ benefits\ schemes|padel\ pass\ benefit\ of\ \$50|padel\ pass\ benefits\ of\ \$50|padel\ pass\ benefit\ of\ \$25|padel\ pass\ benefit\ of\ \$200|monthly\ free\ padel\ pass\ benefits|free\ monthly\ padel\ pass\ benefit\ program|with\ padel\ pass\ benefits|with\ the\ padel\ pass\ benefit|with\ the\ padel\ pass\ benefits|our\ padel\ pass\ benefit\ for\ staff|our\ padel\ pass\ benefits\ for\ staff|our\ padel\ pass\ benefit\ for\ employees|our\ padel\ pass\ benefit\ for\ team|your\ padel\ pass\ benefit\ for\ staff|padel\ pass\ benefits\ provided|padel\ pass\ benefit\ provided\ for\ staff|weekly\ padel\ pass\ benefit\ program|weekly\ padel\ pass\ benefits\ program|weekly\ padel\ pass\ benefit\ plan|daily\ padel\ pass\ benefit\ program|padel\ pass\ benefit\ for\ part\-timers|padel\ pass\ benefits\ for\ part\-timers|padel\ pass\ benefit\ for\ part\-time\ staff|padel\ pass\ benefit\ for\ full\-time\ staff|complimentary\ padel\ pass\ benefit|complimentary\ padel\ pass\ benefits|padel\ pass\ benefit\ for\ vendors|padel\ pass\ benefits\ for\ vendors|padel\ pass\ benefit\ onsite|padel\ pass\ benefits\ onsite|padel\ pass\ benefit\ on\-site|padel\ pass\ benefit\ for\ seasonal\ staff|padel\ pass\ benefits\ for\ seasonal\ staff|padel\ pass\ benefit\ for\ temporary\ staff|padel\ pass\ benefits\ for\ temporary\ staff|padel\ pass\ benefit\ for\ contract\ staff|padel\ pass\ benefits\ for\ contract\ staff|padel\ pass\ benefits\ for\ on\-site\ staff|padel\ pass\ benefits\ for\ on\-site\ employees|padel\ pass\ benefits\ for\ hybrid\ staff|padel\ pass\ benefits\ for\ hybrid\ employees|padel\ pass\ benefit\ for\ hybrid\ team|padel\ pass\ benefits\ for\ hybrid\ team|padel\ pass\ benefits\ for\ remote\ workers|padel\ pass\ benefit\ for\ on\-site\ team|padel\ pass\ benefits\ for\ on\-site\ team|padel\ pass\ benefit\ for\ on\-site\ workers|padel\ pass\ benefits\ for\ on\-site\ workers|padel\ pass\ benefit\ included\ for\ everyone|padel\ pass\ benefits\ included\ for\ everyone|padel\ pass\ benefit\ \(free\)|padel\ pass\ benefits\ \(free\)|padel\ pass\ benefit\ for\ seasonal\ employees|padel\ pass\ benefit\ for\ temporary\ employees|seasonal\ padel\ pass\ benefit|temporary\ padel\ pass\ benefit|padel\ pass\ benefit\ for\ seasonal\ workers|padel\ pass\ benefits\ for\ seasonal\ workers|padel\ pass\ benefit\ for\ contract\ workers|padel\ pass\ benefits\ for\ contract\ workers|padel\ pass\ benefit\ for\ hybrid\ workers|padel\ pass\ benefits\ for\ hybrid\ workers|padel\ pass\ benefit\ options|padel\ pass\ benefits\ options|padel\ pass\ benefit\ option|padel\ pass\ benefit\ for\ volunteers|padel\ pass\ benefits\ for\ volunteers|padel\ pass\ benefits\?|padel\ pass\ benefits:|padel\ pass\ benefits\.|padel\ pass\ benefits!|padel\ pass\ benefits\)|padel\ pass\ benefit\ included\ for\ all|employees\ padel\ pass\ benefit|employees\ padel\ pass\ benefits|a\ padel\ pass\ benefit\ for\ employees|a\ padel\ pass\ benefit\ for\ staff|the\ padel\ pass\ benefit\ for\ employees|the\ padel\ pass\ benefit\ for\ staff|padel\ pass\ benefit\ for\ the\ whole\ team|padel\ pass\ benefits\ for\ the\ whole\ team|padel\ pass\ benefit\ for\ everybody|padel\ pass\ benefits\ for\ everybody|paid\ padel\ pass\ benefit|paid\ padel\ pass\ benefits|padel\ pass\ benefit\ reimbursement|padel\ pass\ benefits\ reimbursement|padel\ pass\ benefit\ for\ new\ staff|padel\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ padel\ pass\ benefit|includes\ generous\ padel\ pass\ benefit|padel\ pass\ benefit\ for\ new\ employees|padel\ pass\ benefits\ for\ new\ employees|padel\ pass\ benefit\ for\ all|padel\ pass\ benefits\ for\ all|padel\ pass\ benefit\ for\ the\ staff|padel\ pass\ benefits\ for\ the\ staff|padel\ pass\ benefit\ for\ the\ employees|padel\ pass\ benefits\ for\ the\ employees|padel\ pass\ benefit\ for\ people|padel\ pass\ benefits\ for\ people|padel\ pass\ benefit\ for\ the\ office|padel\ pass\ benefits\ for\ the\ office|offers\ padel\ pass\ benefit|offers\ padel\ pass\ benefits|padel\ pass\ benefit\ at\ no\ cost|padel\ pass\ benefits\ at\ no\ cost|padel\ pass\ benefit\ annually|padel\ pass\ benefits\ annually|padel\ pass\ benefit\ yearly|padel\ pass\ benefits\ yearly|padel\ pass\ benefit\ for\ staff\ members|padel\ pass\ benefits\ for\ staff\ members|padel\ pass\ benefit\ of\ \$75|padel\ pass\ benefit\ of\ \$150|padel\ pass\ benefit\ of\ \$1000|yearly\ padel\ pass\ benefit|yearly\ padel\ pass\ benefits|we\ offer\ a\ padel\ pass\ benefit|we\ offer\ padel\ pass\ benefit|padel\ pass\ benefit\ applies|padel\ pass\ benefits\ apply|padel\ pass\ benefit\ eligibility|padel\ pass\ benefits\ eligibility|padel\ pass\ benefit\ for\ freelancers|padel\ pass\ benefits\ for\ freelancers|padel\ pass\ benefit\ for\ gig\ workers|padel\ pass\ benefit\ for\ shift\ workers|padel\ pass\ benefit\ for\ night\ staff|padel\ pass\ benefit\ for\ weekend\ staff|padel\ pass\ benefit\ for\ hourly\ staff|padel\ pass\ benefit\ for\ managers|padel\ pass\ benefit\ for\ directors|padel\ pass\ benefit\ for\ drivers|padel\ pass\ benefit\ for\ nurses|padel\ pass\ benefit\ for\ trainees|padel\ pass\ benefit\ for\ part\-time\ workers|padel\ pass\ benefits\ for\ part\-time\ workers|padel\ pass\ benefit\ for\ full\-time\ workers|padel\ pass\ benefits\ for\ full\-time\ workers|padel\ pass\ benefit\ for\ our\ contractors|padel\ pass\ benefits\ for\ our\ contractors|padel\ pass\ benefit\ of\ \$250|padel\ pass\ benefit\ of\ \$300|padel\ pass\ benefit\ worth\ \$100|padel\ pass\ benefit\ worth\ \$500|padel\ pass\ benefit\ up\ to\ \$100|padel\ pass\ benefits\ up\ to\ \$100|padel\ pass\ benefit\ \(monthly\)|padel\ pass\ benefits\ \(monthly\)|padel\ pass\ benefit\ \(remote\)|padel\ pass\ benefit\ \(for\ employees\)|padel\ pass\ benefit\ subsidy|padel\ pass\ benefit\ discount|padel\ pass\ benefit\ voucher|subsidized\ padel\ pass\ benefit|subsidized\ padel\ pass\ benefits|company\ padel\ pass\ benefit|company\ padel\ pass\ benefits|padel\ pass\ benefit\ –\ program|padel\ pass\ benefit\ –\ included|padel\ pass\ benefit!!|padel\ pass\ benefits!!|padel\ pass\ benefit!\?|padel\ pass\ benefit\ for\ students|padel\ pass\ benefits\ for\ students|padel\ pass\ benefit\ for\ learners|padel\ pass\ benefits\ for\ learners|padel\ pass\ benefit\ for\ pupils|padel\ pass\ benefit\ for\ teachers|padel\ pass\ benefit\ for\ parents|padel\ pass\ benefit\ for\ graduates|padel\ pass\ benefit\ for\ alumni|padel\ pass\ benefit\ for\ a\ student|student\ padel\ pass\ benefit|student\ padel\ pass\ benefits|padel\ pass\ benefit\ credit|padel\ pass\ benefits\ credit|padel\ pass\ benefit\ credits|padel\ pass\ benefit\ worth\ \$250|padel\ pass\ benefits\ worth\ \$250|padel\ pass\ benefit\ worth\ \$50|padel\ pass\ benefit\ worth\ \$200|padel\ pass\ benefit\ worth\ \$75|padel\ pass\ benefit\ worth\ \$150|padel\ pass\ benefit\ of\ \$500|padel\ pass\ benefits\ of\ \$500|padel\ pass\ benefit\ up\ to\ \$250|padel\ pass\ benefits\ up\ to\ \$250|padel\ pass\ benefit\ allowance|padel\ pass\ benefits\ allowance|padel\ pass\ benefit\ cashback|padel\ pass\ benefit\ rebate|padel\ pass\ benefit\ refund|padel\ pass\ benefit\-programs|padel\ pass\ benefits\-programs|padel\ pass\ benefit\-plans|padel\ pass\ benefit\-packages|padel\ pass\ benefit–program|padel\ pass\ benefit–programs|padel\ pass\ benefit–plan|padel\ pass\ benefit–plans|padel\ pass\ benefit–package|padel\ pass\ benefit–packages|padel\ pass\ benefits–program|padel\ pass\ benefits–programs|padel\ pass\ benefit—program|padel\ pass\ benefit—programs|padel\ pass\ benefit—plan|padel\ pass\ benefit—package|padel\ pass\ benefit\ \(staff\)|padel\ pass\ benefits\ \(staff\)|padel\ pass\ benefit\ \(employees\)|padel\ pass\ benefit\ \(team\)|padel\ pass\ benefit\ \(all\ staff\)|padel\ pass\ benefit\ \(everyone\)|padel\ pass\ benefit\ \(for\ staff\)|no\ padel\ pass\ benefit|no\ padel\ pass\ benefits|padel\ pass\ benefit\ policy|padel\ pass\ benefits\ policy|padel\ pass\ benefit\ policies|padel\ pass\ benefits–plan|padel\ pass\ benefits–plans|padel\ pass\ benefits–package|padel\ pass\ benefits–packages|padel\ pass\ benefits—program|padel\ pass\ benefits—programs|padel\ pass\ benefits—plan|padel\ pass\ benefits—plans|padel\ pass\ benefits—package|padel\ pass\ benefits—packages|padel\ pass\ benefit—plans|padel\ pass\ benefit—packages|padel\ pass\ benefit\-perk|padel\ pass\ benefit\-perks|padel\ pass\ benefits\-perk|padel\ pass\ benefit\-scheme|padel\ pass\ benefit\-schemes|padel\ pass\ benefit\-option|padel\ pass\ benefit\-options|padel\ pass\ benefit\-policy|padel\ pass\ benefit\-policies|padel\ pass\ benefit\-entitlement|padel\ pass\ benefit\-reimbursement|padel\ pass\ benefit\-stipend|padel\ pass\ benefit\-allowance|a\ padel\ pass\ benefit\ plan|a\ padel\ pass\ benefit\ plans|a\ padel\ pass\ benefit\ package|a\ padel\ pass\ benefit\ packages|a\ padel\ pass\ benefits\ plan|a\ padel\ pass\ benefits\ package|a\ padel\ pass\ benefit\ perk|a\ padel\ pass\ benefit\ scheme|a\ padel\ pass\ benefit\ policy|the\ padel\ pass\ benefit\ plan|the\ padel\ pass\ benefit\ package|the\ padel\ pass\ benefits\ plan|the\ padel\ pass\ benefits\ package|the\ padel\ pass\ benefit\ perk|the\ padel\ pass\ benefit\ scheme|padel\ pass\ benefit\ today|padel\ pass\ benefits\ today|padel\ pass\ benefit\ now|padel\ pass\ benefits\ now|padel\ pass\ benefit\ plan\ today|padel\ pass\ benefit\ program\ today|padel\ pass\ benefit\ of\ \$400|padel\ pass\ benefits\ of\ \$400|padel\ pass\ benefit\ worth\ \$400|padel\ pass\ benefits\ worth\ \$400|padel\ pass\ benefit\ up\ to\ \$400|padel\ pass\ benefits\ up\ to\ \$400|padel\ pass\ benefit\ of\ \$600|padel\ pass\ benefits\ of\ \$600|padel\ pass\ benefit\ worth\ \$600|padel\ pass\ benefits\ worth\ \$600|padel\ pass\ benefit\ up\ to\ \$600|padel\ pass\ benefits\ up\ to\ \$600|padel\ pass\ benefit\ of\ \$800|padel\ pass\ benefits\ of\ \$800|padel\ pass\ benefit\ worth\ \$800|padel\ pass\ benefits\ worth\ \$800|padel\ pass\ benefit\ up\ to\ \$800|padel\ pass\ benefits\ up\ to\ \$800|padel\ pass\ benefit\ for\ dads|padel\ pass\ benefits\ for\ dads|padel\ pass\ benefit\ for\ fathers|padel\ pass\ benefits\ for\ fathers|padel\ pass\ benefits\ for\ parents|padel\ pass\ benefit\ for\ crew|padel\ pass\ benefits\ for\ crew|padel\ pass\ benefit\ for\ aides|padel\ pass\ benefits\ for\ aides|padel\ pass\ benefit\ for\ temps|padel\ pass\ benefits\ for\ temps|padel\ pass\ benefit\ for\ helpers|padel\ pass\ benefits\ for\ helpers|padel\ pass\ benefit\ for\ apprentices|padel\ pass\ benefits\ for\ apprentices|padel\ pass\ benefit\ for\ applicants|padel\ pass\ benefits\ for\ applicants|padel\ pass\ benefit\ for\ candidates|padel\ pass\ benefits\ for\ candidates|padel\ pass\ benefit\ for\ executives|padel\ pass\ benefits\ for\ executives|padel\ pass\ benefit\ bonus|padel\ pass\ benefits\ bonus|padel\ pass\ benefit\ grant|padel\ pass\ benefits\ grant|padel\ pass\ benefit\ points|padel\ pass\ benefits\ points|padel\ pass\ benefit\ reward|padel\ pass\ benefits\ reward|padel\ pass\ benefit\ coverage|padel\ pass\ benefits\ coverage|padel\ pass\ benefit\ fund|padel\ pass\ benefits\ fund|padel\ pass\ benefit\ support|padel\ pass\ benefits\ support|additional\ padel\ pass\ benefit|additional\ padel\ pass\ benefits|extra\ padel\ pass\ benefit|extra\ padel\ pass\ benefits|padel\ pass\ benefit\ \$400|padel\ pass\ benefits\ \$400|padel\ pass\ benefit\ \$600|padel\ pass\ benefits\ \$600|padel\ pass\ benefit\ \$800|padel\ pass\ benefits\ \$800|padel\ pass\ benefit\ \$900|padel\ pass\ benefits\ \$900|padel\ pass\ benefit\ of\ \$900|padel\ pass\ benefits\ of\ \$900|padel\ pass\ benefit\ worth\ \$900|padel\ pass\ benefits\ worth\ \$900|padel\ pass\ benefit\ up\ to\ \$900|padel\ pass\ benefits\ up\ to\ \$900|padel\ pass\ benefit\ for\ moms|padel\ pass\ benefits\ for\ moms|padel\ pass\ benefit\ for\ mothers|padel\ pass\ benefits\ for\ mothers|padel\ pass\ benefit\ for\ kids|padel\ pass\ benefits\ for\ kids|padel\ pass\ benefit\ for\ children|padel\ pass\ benefits\ for\ children|padel\ pass\ benefit\ for\ seniors|padel\ pass\ benefits\ for\ seniors|padel\ pass\ benefit\ for\ retirees|padel\ pass\ benefits\ for\ retirees|padel\ pass\ benefit\ for\ veterans|padel\ pass\ benefits\ for\ veterans|padel\ pass\ benefit\ for\ spouses|padel\ pass\ benefits\ for\ spouses|padel\ pass\ benefit\ for\ partners|padel\ pass\ benefits\ for\ partners|padel\ pass\ benefit\ for\ families|padel\ pass\ benefits\ for\ families|padel\ pass\ benefit\ for\ dependents|padel\ pass\ benefits\ for\ dependents|padel\ pass\ benefit\ card|padel\ pass\ benefits\ card|padel\ pass\ benefit\ pass|padel\ pass\ benefits\ pass|padel\ pass\ benefit\ access|padel\ pass\ benefits\ access|padel\ pass\ benefit\ entry|padel\ pass\ benefits\ entry|padel\ pass\ benefit\ \$1000|padel\ pass\ benefits\ \$1000|padel\ pass\ benefit\ worth\ \$1000|padel\ pass\ benefits\ worth\ \$1000|padel\ pass\ benefit\ up\ to\ \$1000|padel\ pass\ benefits\ up\ to\ \$1000|padel\ pass\ benefit\ \$125|padel\ pass\ benefits\ \$125|padel\ pass\ benefit\ \$175|padel\ pass\ benefits\ \$175|padel\ pass\ benefit\ for\ grandparents|padel\ pass\ benefits\ for\ grandparents|padel\ pass\ benefit\ for\ toddlers|padel\ pass\ benefits\ for\ toddlers|padel\ pass\ benefit\ for\ infants|padel\ pass\ benefits\ for\ infants|padel\ pass\ benefit\ for\ babies|padel\ pass\ benefits\ for\ babies|padel\ pass\ benefit\ for\ teens|padel\ pass\ benefits\ for\ teens|padel\ pass\ benefit\ for\ teenagers|padel\ pass\ benefits\ for\ teenagers|padel\ pass\ benefit\ for\ adults|padel\ pass\ benefits\ for\ adults|padel\ pass\ benefit\ for\ women|padel\ pass\ benefits\ for\ women|padel\ pass\ benefit\ for\ men|padel\ pass\ benefits\ for\ men|padel\ pass\ benefit\ for\ girls|padel\ pass\ benefits\ for\ girls|padel\ pass\ benefit\ for\ boys|padel\ pass\ benefits\ for\ boys|padel\ pass\ benefit\ ticket|padel\ pass\ benefits\ ticket|padel\ pass\ benefits\ voucher|padel\ pass\ benefit\ membership|padel\ pass\ benefits\ membership|padel\ pass\ benefit\ subscription|padel\ pass\ benefits\ subscription|padel\ pass\ benefit\ \$1500|padel\ pass\ benefits\ \$1500|padel\ pass\ benefit\ worth\ \$1500|padel\ pass\ benefits\ worth\ \$1500|padel\ pass\ benefit\ up\ to\ \$1500|padel\ pass\ benefits\ up\ to\ \$1500|padel\ pass\ benefit\ \$225|padel\ pass\ benefits\ \$225|padel\ pass\ benefit\ \$275|padel\ pass\ benefits\ \$275|padel\ pass\ benefit\ is\ included|padel\ pass\ benefits\ are\ included|padel\ pass\ benefit\ is\ provided|padel\ pass\ benefits\ are\ provided|padel\ pass\ benefit\ \-\ included|padel\ pass\ benefits\ \-\ included|padel\ pass\ benefit\ \-\ provided|padel\ pass\ benefits\ \-\ provided|a\ monthly\ padel\ pass\ benefit|a\ monthly\ padel\ pass\ benefits|the\ monthly\ padel\ pass\ benefit|padel\ pass\ benefit\ per\ month|padel\ pass\ benefits\ per\ month|padel\ pass\ benefit\ per\ year|padel\ pass\ benefits\ per\ year|padel\ pass\ benefit\ \(worth\ \$100\)|padel\ pass\ benefits\ \(worth\ \$100\)|padel\ pass\ benefit\ \&\ more|padel\ pass\ benefits\ \&\ more|padel\ pass\ benefit\ from\ day\ one|padel\ pass\ benefits\ from\ day\ one|padel\ pass\ benefit\ for\ every\ employee|padel\ pass\ benefits\ for\ every\ employee|padel\ pass\ benefit\ for\ each\ employee|padel\ pass\ benefits\ for\ each\ employee|padel\ pass\ benefit\ for\ every\ worker|padel\ pass\ benefits\ for\ every\ worker|padel\ pass\ benefit\ for\ each\ worker|padel\ pass\ benefits\ for\ each\ worker|padel\ pass\ benefit\ for\ employee|padel\ pass\ benefits\ for\ employee|padel\ pass\ benefit\ for\ worker|padel\ pass\ benefits\ for\ worker|padel\ pass\ benefit\ for\ all\ the\ staff|padel\ pass\ benefits\ for\ all\ the\ staff|padel\ pass\ benefit\ for\ all\ the\ employees|padel\ pass\ benefits\ for\ all\ the\ employees|padel\ pass\ benefit\ perks|padel\ pass\ benefits\ perks|padel\ pass\ benefit\ weekly|padel\ pass\ benefits\ weekly|padel\ pass\ benefit\ \$700|padel\ pass\ benefits\ \$700|padel\ pass\ benefit\ \$500|padel\ pass\ benefits\ \$500|padel\ pass\ benefit\ worth\ \$950|padel\ pass\ benefits\ worth\ \$950|padel\ pass\ benefit\ worth\ \$700|padel\ pass\ benefits\ worth\ \$700|padel\ pass\ benefit\ up\ to\ \$700|padel\ pass\ benefits\ up\ to\ \$700|padel\ pass\ benefit\ for\ sons|padel\ pass\ benefits\ for\ sons|padel\ pass\ benefit\ for\ daughters|padel\ pass\ benefits\ for\ daughters|padel\ pass\ benefit\ for\ siblings|padel\ pass\ benefits\ for\ siblings|padel\ pass\ benefit\ for\ brothers|padel\ pass\ benefits\ for\ brothers|padel\ pass\ benefit\ for\ sisters|padel\ pass\ benefits\ for\ sisters|padel\ pass\ benefit\ for\ husbands|padel\ pass\ benefits\ for\ husbands|padel\ pass\ benefit\ for\ wives|padel\ pass\ benefits\ for\ wives|padel\ pass\ benefit\ for\ grandchildren|padel\ pass\ benefits\ for\ grandchildren|padel\ pass\ benefit\ for\ nieces|padel\ pass\ benefits\ for\ nieces|padel\ pass\ benefit\ for\ nephews|padel\ pass\ benefits\ for\ nephews|padel\ pass\ benefit\ for\ uncles|padel\ pass\ benefits\ for\ uncles|padel\ pass\ benefit\ for\ aunts|padel\ pass\ benefits\ for\ aunts|padel\ pass\ benefit\ for\ cousins|padel\ pass\ benefits\ for\ cousins|padel\ pass\ benefit\ wallet|padel\ pass\ benefits\ wallet|padel\ pass\ benefit\ gift|padel\ pass\ benefits\ gift|padel\ pass\ benefit\ coupon|padel\ pass\ benefits\ coupon|padel\ pass\ benefit\ deal|padel\ pass\ benefits\ deal|padel\ pass\ benefit\ credit\ card|padel\ pass\ benefits\ credit\ card|padel\ pass\ benefit\ gift\ card|padel\ pass\ benefits\ gift\ card|padel\ pass\ benefit\ \$2000|padel\ pass\ benefits\ \$2000|padel\ pass\ benefit\ worth\ \$2000|padel\ pass\ benefits\ worth\ \$2000|padel\ pass\ benefit\ up\ to\ \$2000|padel\ pass\ benefits\ up\ to\ \$2000|padel\ pass\ benefit\ \$325|padel\ pass\ benefits\ \$325|padel\ pass\ benefit\ \$375|padel\ pass\ benefits\ \$375|padel\ pass\ benefit…|padel\ pass\ benefits…|padel\ pass\ benefit\ …|padel\ pass\ benefits\ …|padel\ pass\ benefit\-|padel\ pass\ benefits\-|padel\ pass\ benefit\ \-|padel\ pass\ benefits\ \-|padel\ pass\ benefit–|padel\ pass\ benefits–|padel\ pass\ benefit—|padel\ pass\ benefits—|padel\ pass\ benefit\ wallet\ for\ employees|padel\ pass\ benefits\ wallet\ for\ employees|padel\ pass\ benefit\ wallet\ for\ staff|padel\ pass\ benefits\ wallet\ for\ staff|padel\ pass\ benefit\ for\ in\-laws|padel\ pass\ benefits\ for\ in\-laws|padel\ pass\ benefit\ for\ stepchildren|padel\ pass\ benefits\ for\ stepchildren|padel\ pass\ benefit\ for\ stepkids|padel\ pass\ benefits\ for\ stepkids|padel\ pass\ benefit\ for\ foster\ children|padel\ pass\ benefits\ for\ foster\ children|padel\ pass\ benefit\ for\ adopted\ children|padel\ pass\ benefits\ for\ adopted\ children|padel\ pass\ benefit\ for\ godchildren|padel\ pass\ benefits\ for\ godchildren|padel\ pass\ benefit\ for\ grandsons|padel\ pass\ benefits\ for\ grandsons|padel\ pass\ benefit\ for\ granddaughters|padel\ pass\ benefits\ for\ granddaughters|padel\ pass\ benefit\ for\ great\-grandchildren|padel\ pass\ benefits\ for\ great\-grandchildren|padel\ pass\ benefit\ for\ parents\-in\-law|padel\ pass\ benefits\ for\ parents\-in\-law|padel\ pass\ benefit\ for\ mothers\-in\-law|padel\ pass\ benefits\ for\ mothers\-in\-law|padel\ pass\ benefit\ for\ fathers\-in\-law|padel\ pass\ benefits\ for\ fathers\-in\-law|padel\ pass\ benefit\ for\ sisters\-in\-law|padel\ pass\ benefits\ for\ sisters\-in\-law|padel\ pass\ benefit\ for\ brothers\-in\-law|padel\ pass\ benefits\ for\ brothers\-in\-law|padel\ pass\ benefit\ check|padel\ pass\ benefits\ check|padel\ pass\ benefit\ payout|padel\ pass\ benefits\ payout|padel\ pass\ benefit\ app|padel\ pass\ benefits\ app|padel\ pass\ benefit\ portal|padel\ pass\ benefits\ portal|padel\ pass\ benefit\ account|padel\ pass\ benefits\ account|padel\ pass\ benefit\ balance|padel\ pass\ benefits\ balance|padel\ pass\ benefit\ \$2500|padel\ pass\ benefits\ \$2500|padel\ pass\ benefit\ worth\ \$2500|padel\ pass\ benefits\ worth\ \$2500|padel\ pass\ benefit\ up\ to\ \$2500|padel\ pass\ benefits\ up\ to\ \$2500|padel\ pass\ benefit\ \$100|padel\ pass\ benefits\ \$100|padel\ pass\ benefit\ \$425|padel\ pass\ benefits\ \$425|padel\ pass\ benefit\ \$475|padel\ pass\ benefits\ \$475|padel\ pass\ benefit\ each\ month|padel\ pass\ benefits\ each\ month|padel\ pass\ benefit\ every\ month|padel\ pass\ benefits\ every\ month|padel\ pass\ benefit\ each\ year|padel\ pass\ benefits\ each\ year|padel\ pass\ benefit\ every\ year|padel\ pass\ benefits\ every\ year|padel\ pass\ benefit\ each\ week|padel\ pass\ benefits\ each\ week|padel\ pass\ benefit\ every\ week|padel\ pass\ benefits\ every\ week|padel\ pass\ benefit\ each\ day|padel\ pass\ benefits\ each\ day|padel\ pass\ benefit\ every\ day|padel\ pass\ benefits\ every\ day|padel\ pass\ benefit\ per\ week|padel\ pass\ benefits\ per\ week|padel\ pass\ benefit\ per\ day|padel\ pass\ benefits\ per\ day|padel\ pass\ benefit;|padel\ pass\ benefits;|padel\ pass\ benefit,|padel\ pass\ benefits,|padel\ pass\ benefit\ check\ for\ employees|padel\ pass\ benefits\ check\ for\ employees|padel\ pass\ benefit\ account\ for\ staff|padel\ pass\ benefits\ account\ for\ staff|free\ padel\ pass\ benefits\ for\ all\ staff|free\ padel\ pass\ benefit\ for\ all\ employees|free\ padel\ pass\ benefits\ for\ all\ employees|free\ padel\ pass\ benefits\ for\ team|free\ padel\ pass\ benefit\ for\ volunteers|free\ padel\ pass\ benefits\ for\ volunteers|free\ padel\ pass\ benefit\ for\ workers|free\ padel\ pass\ benefits\ for\ workers|free\ padel\ pass\ benefit\ for\ everyone|free\ padel\ pass\ benefits\ for\ everyone|free\ padel\ pass\ benefit\ for\ team\ members|free\ padel\ pass\ benefits\ for\ team\ members|free\ padel\ pass\ benefit\ for\ colleagues|free\ padel\ pass\ benefits\ for\ colleagues|includes\ padel\ pass\ benefit\ for\ staff|includes\ padel\ pass\ benefits\ for\ staff|includes\ padel\ pass\ benefit\ for\ employees|includes\ padel\ pass\ benefits\ for\ employees|includes\ padel\ pass\ benefit\ for\ all\ staff|includes\ padel\ pass\ benefits\ for\ all\ staff|includes\ padel\ pass\ benefit\ for\ all\ employees|includes\ padel\ pass\ benefits\ for\ all\ employees|includes\ padel\ pass\ benefit\ for\ team|includes\ padel\ pass\ benefits\ for\ team|includes\ padel\ pass\ benefit\ for\ volunteers|includes\ padel\ pass\ benefits\ for\ volunteers|includes\ padel\ pass\ benefit\ for\ workers|includes\ padel\ pass\ benefits\ for\ workers|includes\ padel\ pass\ benefit\ for\ everyone|includes\ padel\ pass\ benefits\ for\ everyone|includes\ padel\ pass\ benefit\ for\ team\ members|includes\ padel\ pass\ benefits\ for\ team\ members|includes\ padel\ pass\ benefit\ for\ colleagues|includes\ padel\ pass\ benefits\ for\ colleagues|with\ padel\ pass\ benefit\ for\ staff|with\ padel\ pass\ benefits\ for\ staff|with\ padel\ pass\ benefit\ for\ employees|with\ padel\ pass\ benefits\ for\ employees|with\ padel\ pass\ benefit\ for\ all\ staff|with\ padel\ pass\ benefits\ for\ all\ staff|with\ padel\ pass\ benefit\ for\ all\ employees|with\ padel\ pass\ benefits\ for\ all\ employees|with\ padel\ pass\ benefit\ for\ team|with\ padel\ pass\ benefits\ for\ team|with\ padel\ pass\ benefit\ for\ volunteers|with\ padel\ pass\ benefits\ for\ volunteers|with\ padel\ pass\ benefit\ for\ workers|with\ padel\ pass\ benefits\ for\ workers|with\ padel\ pass\ benefit\ for\ everyone|with\ padel\ pass\ benefits\ for\ everyone|with\ padel\ pass\ benefit\ for\ team\ members|with\ padel\ pass\ benefits\ for\ team\ members|with\ padel\ pass\ benefit\ for\ colleagues|with\ padel\ pass\ benefits\ for\ colleagues|our\ padel\ pass\ benefits\ for\ employees|our\ padel\ pass\ benefit\ for\ all\ staff|our\ padel\ pass\ benefits\ for\ all\ staff|our\ padel\ pass\ benefit\ for\ all\ employees|our\ padel\ pass\ benefits\ for\ all\ employees|our\ padel\ pass\ benefits\ for\ team|our\ padel\ pass\ benefit\ for\ volunteers|our\ padel\ pass\ benefits\ for\ volunteers|our\ padel\ pass\ benefit\ for\ workers|our\ padel\ pass\ benefits\ for\ workers|our\ padel\ pass\ benefit\ for\ everyone|our\ padel\ pass\ benefits\ for\ everyone|our\ padel\ pass\ benefit\ for\ team\ members|our\ padel\ pass\ benefits\ for\ team\ members|our\ padel\ pass\ benefit\ for\ colleagues|our\ padel\ pass\ benefits\ for\ colleagues|your\ padel\ pass\ benefits\ for\ staff|your\ padel\ pass\ benefit\ for\ employees|your\ padel\ pass\ benefits\ for\ employees|your\ padel\ pass\ benefit\ for\ all\ staff|your\ padel\ pass\ benefits\ for\ all\ staff|your\ padel\ pass\ benefit\ for\ all\ employees|your\ padel\ pass\ benefits\ for\ all\ employees|your\ padel\ pass\ benefit\ for\ team|your\ padel\ pass\ benefits\ for\ team|your\ padel\ pass\ benefit\ for\ volunteers|your\ padel\ pass\ benefits\ for\ volunteers|your\ padel\ pass\ benefit\ for\ workers|your\ padel\ pass\ benefits\ for\ workers|your\ padel\ pass\ benefit\ for\ everyone|your\ padel\ pass\ benefits\ for\ everyone|your\ padel\ pass\ benefit\ for\ team\ members|your\ padel\ pass\ benefits\ for\ team\ members|your\ padel\ pass\ benefit\ for\ colleagues|your\ padel\ pass\ benefits\ for\ colleagues|padel\ pass\ benefit\ for\ widows|padel\ pass\ benefits\ for\ widows|padel\ pass\ benefit\ for\ widowers|padel\ pass\ benefits\ for\ widowers|padel\ pass\ benefit\ for\ orphans|padel\ pass\ benefits\ for\ orphans|padel\ pass\ benefit\ for\ foster\ parents|padel\ pass\ benefits\ for\ foster\ parents|padel\ pass\ benefit\ for\ single\ parents|padel\ pass\ benefits\ for\ single\ parents|padel\ pass\ benefit\ for\ new\ parents|padel\ pass\ benefits\ for\ new\ parents|padel\ pass\ benefit\ for\ expecting\ mothers|padel\ pass\ benefits\ for\ expecting\ mothers|padel\ pass\ benefit\ for\ pregnant\ women|padel\ pass\ benefits\ for\ pregnant\ women|padel\ pass\ benefit\ helpline|padel\ pass\ benefits\ helpline|padel\ pass\ benefit\ hotline|padel\ pass\ benefits\ hotline|padel\ pass\ benefit\ center|padel\ pass\ benefits\ center|padel\ pass\ benefit\ centre|padel\ pass\ benefits\ centre|padel\ pass\ benefit\ office|padel\ pass\ benefits\ office|padel\ pass\ benefit\ desk|padel\ pass\ benefits\ desk|padel\ pass\ benefit\ line|padel\ pass\ benefits\ line|padel\ pass\ benefit\ \$3000|padel\ pass\ benefits\ \$3000|padel\ pass\ benefit\ worth\ \$3000|padel\ pass\ benefits\ worth\ \$3000|padel\ pass\ benefit\ up\ to\ \$3000|padel\ pass\ benefits\ up\ to\ \$3000|padel\ pass\ benefit\ \$525|padel\ pass\ benefits\ \$525|padel\ pass\ benefit\ \$575|padel\ pass\ benefits\ \$575|padel\ pass\ benefit\ twice\ a\ month|padel\ pass\ benefits\ twice\ a\ month|padel\ pass\ benefit\ twice\ a\ year|padel\ pass\ benefits\ twice\ a\ year|padel\ pass\ benefit\ once\ a\ month|padel\ pass\ benefits\ once\ a\ month|padel\ pass\ benefit\ once\ a\ year|padel\ pass\ benefits\ once\ a\ year|padel\ pass\ benefit\.\.|padel\ pass\ benefits\.\.|free\ padel\-pass\ benefit|free\ padel\-pass\ benefits|includes\ padel\-pass\ benefit|includes\ padel\-pass\ benefits|with\ padel\-pass\ benefit|with\ padel\-pass\ benefits|our\ padel\-pass\ benefit|our\ padel\-pass\ benefits|your\ padel\-pass\ benefit|your\ padel\-pass\ benefits|a\ padel\-pass\ benefits|the\ padel\-pass\ benefit|monthly\ padel\-pass\ benefit|monthly\ padel\-pass\ benefits|annual\ padel\-pass\ benefit|annual\ padel\-pass\ benefits|generous\ padel\-pass\ benefit|generous\ padel\-pass\ benefits|paid\ padel\-pass\ benefit|paid\ padel\-pass\ benefits|padel\-pass\ benefits\ for\ employees|padel\-pass\ benefits\ for\ all\ staff|padel\-pass\ benefits\ for\ all\ employees|padel\-pass\ benefits\ for\ team|padel\-pass\ benefit\ for\ volunteers|padel\-pass\ benefits\ for\ volunteers|padel\-pass\ benefit\ for\ workers|padel\-pass\ benefits\ for\ workers|padel\-pass\ benefit\ for\ everyone|padel\-pass\ benefits\ for\ everyone|padel\-pass\ benefit\ for\ team\ members|padel\-pass\ benefits\ for\ team\ members|padel\-pass\ benefit\ for\ colleagues|padel\-pass\ benefits\ for\ colleagues|padel\-pass\ benefit\ for\ contractors|padel\-pass\ benefits\ for\ contractors|padel\-pass\ benefit\ for\ interns|padel\-pass\ benefits\ for\ interns|padel\-pass\ benefit\ package|padel\-pass\ benefits\ package|padel\-pass\ benefit\ scheme|padel\-pass\ benefits\ scheme|padel\-pass\ benefit\ policy|padel\-pass\ benefits\ policy|padel\-pass\ benefit\ perk|padel\-pass\ benefits\ perk|padel\-pass\ benefit\ options|padel\-pass\ benefits\ options|padel\ pass\ benefit\ \$3500|padel\ pass\ benefits\ \$3500|padel\ pass\ benefit\ worth\ \$3500|padel\ pass\ benefits\ worth\ \$3500|padel\ pass\ benefit\ up\ to\ \$3500|padel\ pass\ benefits\ up\ to\ \$3500|padel\ pass\ benefit\ \$625|padel\ pass\ benefits\ \$625|padel\ pass\ benefit\ \$675|padel\ pass\ benefits\ \$675|padel\ pass\ benefit\ for\ stepparents|padel\ pass\ benefits\ for\ stepparents|padel\ pass\ benefit\ for\ stepmothers|padel\ pass\ benefits\ for\ stepmothers|padel\ pass\ benefit\ for\ stepfathers|padel\ pass\ benefits\ for\ stepfathers|padel\ pass\ benefit\ for\ godparents|padel\ pass\ benefits\ for\ godparents|padel\ pass\ benefit\ for\ godmothers|padel\ pass\ benefits\ for\ godmothers|padel\ pass\ benefit\ for\ godfathers|padel\ pass\ benefits\ for\ godfathers|padel\ pass\ benefit\ for\ boyfriends|padel\ pass\ benefits\ for\ boyfriends|padel\ pass\ benefit\ for\ girlfriends|padel\ pass\ benefits\ for\ girlfriends|padel\ pass\ benefit\ marketplace|padel\ pass\ benefits\ marketplace|padel\ pass\ benefit\ store|padel\ pass\ benefits\ store|padel\ pass\ benefit\ shop|padel\ pass\ benefits\ shop|padel\ pass\ benefit\ catalog|padel\ pass\ benefits\ catalog|padel\ pass\ benefit\ catalogue|padel\ pass\ benefits\ catalogue|padel\ pass\ benefit\ directory|padel\ pass\ benefits\ directory|padel\ pass\ benefit\ guide|padel\ pass\ benefits\ guide|padel\ pass\ benefit\ handbook|padel\ pass\ benefits\ handbook|padel\ pass\ benefit\ every\ other\ month|padel\ pass\ benefits\ every\ other\ month|padel\ pass\ benefit\ every\ other\ year|padel\ pass\ benefits\ every\ other\ year|padel\ pass\ benefit\ every\ other\ week|padel\ pass\ benefits\ every\ other\ week|padel\ pass\ benefit\ twice\ weekly|padel\ pass\ benefits\ twice\ weekly|padel\ pass\ benefit\ twice\ monthly|padel\ pass\ benefits\ twice\ monthly|padel\ pass\ benefit\ twice\ yearly|padel\ pass\ benefits\ twice\ yearly|padel\ pass\ benefit\ once\ weekly|padel\ pass\ benefits\ once\ weekly|padel\ pass\ benefits\.\.\.|"padel\ pass\ benefit"|"padel\ pass\ benefits"|'padel\ pass\ benefit'|'padel\ pass\ benefits'|“padel\ pass\ benefit”|“padel\ pass\ benefits”|‘padel\ pass\ benefit’|‘padel\ pass\ benefits’|\[padel\ pass\ benefit\]|\[padel\ pass\ benefits\]|\{padel\ pass\ benefit\}|\{padel\ pass\ benefits\}|«padel\ pass\ benefit»|«padel\ pass\ benefits»|\(padel\ pass\ benefit|\(padel\ pass\ benefits|\[padel\ pass\ benefit|\[padel\ pass\ benefits|padel​\ pass\ benefit|padel​\ pass\ benefits|padel\ pass\ bene​fit|padel\ pass\ bene​fits|padel‌\ pass\ benefit|padel‌\ pass\ benefits|padel\ pass\ bene‌fit|padel\ pass\ bene‌fits|padel‍\ pass\ benefit|padel‍\ pass\ benefits|padel\ pass\ bene‍fit|padel\ pass\ bene‍fits|padel­\ pass\ benefit|padel­\ pass\ benefits|padel\ pass\ bene­fit|padel\ pass\ bene­fits|padel⁠\ pass\ benefit|padel⁠\ pass\ benefits|padel\ pass\ bene⁠fit|padel\ pass\ bene⁠fits|padel﻿\ pass\ benefit|padel﻿\ pass\ benefits|padel\ pass\ bene﻿fit|padel\ pass\ bene﻿fits|padel\ pass\ benefit\ \&\ perks|padel\ pass\ benefits\ \&\ perks|padel\ pass\ benefit\ \+\ perks|padel\ pass\ benefits\ \+\ perks|padel\ pass\ benefit\ \&\ benefits|padel\ pass\ benefits\ \&\ benefits|padel\ pass\ benefit\ \+\ benefits|padel\ pass\ benefits\ \+\ benefits|padel\ pass\ benefit\ \&\ extras|padel\ pass\ benefits\ \&\ extras|padel\ pass\ benefit\ \+\ extras|padel\ pass\ benefits\ \+\ extras|plus\ padel\ pass\ benefit|plus\ padel\ pass\ benefits|plus\ padel\ pass\ benefit\ program|plus\ padel\ pass\ benefits\ program|also\ padel\ pass\ benefit|also\ padel\ pass\ benefits|also\ padel\ pass\ benefit\ program|also\ padel\ pass\ benefits\ program|our\ padel\ pass\ benefit\ scheme|our\ padel\ pass\ benefits\ scheme|our\ padel\ pass\ benefit\ perk|our\ padel\ pass\ benefits\ perk|your\ padel\ pass\ benefits\ program|your\ padel\ pass\ benefits\ plan|your\ padel\ pass\ benefit\ package|your\ padel\ pass\ benefits\ package|your\ padel\ pass\ benefit\ scheme|your\ padel\ pass\ benefits\ scheme|your\ padel\ pass\ benefit\ perk|your\ padel\ pass\ benefits\ perk|the\ padel\ pass\ benefits\ program|the\ padel\ pass\ benefits\ scheme|the\ padel\ pass\ benefits\ perk|a\ padel\ pass\ benefits\ scheme|a\ padel\ pass\ benefits\ perk|free\ padel\ pass\ benefit\ package|free\ padel\ pass\ benefits\ package|free\ padel\ pass\ benefit\ scheme|free\ padel\ pass\ benefits\ scheme|free\ padel\ pass\ benefit\ perk|free\ padel\ pass\ benefits\ perk|staff\ padel\ pass\ benefits\ program|staff\ padel\ pass\ benefit\ plan|staff\ padel\ pass\ benefits\ plan|staff\ padel\ pass\ benefit\ package|staff\ padel\ pass\ benefits\ package|staff\ padel\ pass\ benefit\ scheme|staff\ padel\ pass\ benefits\ scheme|staff\ padel\ pass\ benefit\ perk|staff\ padel\ pass\ benefits\ perk|employee\ padel\ pass\ benefits\ plan|employee\ padel\ pass\ benefit\ package|employee\ padel\ pass\ benefits\ package|employee\ padel\ pass\ benefit\ scheme|employee\ padel\ pass\ benefits\ scheme|employee\ padel\ pass\ benefit\ perk|employee\ padel\ pass\ benefits\ perk|monthly\ padel\ pass\ benefit\ scheme|monthly\ padel\ pass\ benefits\ scheme|monthly\ padel\ pass\ benefit\ perk|monthly\ padel\ pass\ benefits\ perk|annual\ padel\ pass\ benefits\ program|annual\ padel\ pass\ benefits\ plan|annual\ padel\ pass\ benefits\ package|annual\ padel\ pass\ benefit\ scheme|annual\ padel\ pass\ benefits\ scheme|annual\ padel\ pass\ benefit\ perk|annual\ padel\ pass\ benefits\ perk|generous\ padel\ pass\ benefits\ plan|generous\ padel\ pass\ benefits\ package|generous\ padel\ pass\ benefit\ scheme|generous\ padel\ pass\ benefits\ scheme|generous\ padel\ pass\ benefit\ perk|generous\ padel\ pass\ benefits\ perk|paid\ padel\ pass\ benefit\ program|paid\ padel\ pass\ benefits\ program|paid\ padel\ pass\ benefit\ plan|paid\ padel\ pass\ benefits\ plan|paid\ padel\ pass\ benefit\ package|paid\ padel\ pass\ benefits\ package|paid\ padel\ pass\ benefit\ scheme|paid\ padel\ pass\ benefits\ scheme|paid\ padel\ pass\ benefit\ perk|paid\ padel\ pass\ benefits\ perk|includes\ padel\ pass\ benefits\ program|includes\ padel\ pass\ benefit\ plan|includes\ padel\ pass\ benefits\ plan|includes\ padel\ pass\ benefit\ package|includes\ padel\ pass\ benefits\ package|includes\ padel\ pass\ benefit\ scheme|includes\ padel\ pass\ benefits\ scheme|includes\ padel\ pass\ benefit\ perk|includes\ padel\ pass\ benefits\ perk|with\ padel\ pass\ benefit\ program|with\ padel\ pass\ benefits\ program|with\ padel\ pass\ benefit\ plan|with\ padel\ pass\ benefits\ plan|with\ padel\ pass\ benefit\ package|with\ padel\ pass\ benefits\ package|with\ padel\ pass\ benefit\ scheme|with\ padel\ pass\ benefits\ scheme|with\ padel\ pass\ benefit\ perk|with\ padel\ pass\ benefits\ perk|padel\ pass\ benefit\ for\ fiances|padel\ pass\ benefits\ for\ fiances|padel\ pass\ benefit\ for\ fiancees|padel\ pass\ benefits\ for\ fiancees|padel\ pass\ benefit\ for\ roommates|padel\ pass\ benefits\ for\ roommates|padel\ pass\ benefit\ for\ housemates|padel\ pass\ benefits\ for\ housemates|padel\ pass\ benefit\ for\ neighbors|padel\ pass\ benefits\ for\ neighbors|padel\ pass\ benefit\ for\ neighbours|padel\ pass\ benefits\ for\ neighbours|padel\ pass\ benefit\ for\ guests|padel\ pass\ benefits\ for\ guests|padel\ pass\ benefit\ for\ visitors|padel\ pass\ benefits\ for\ visitors|padel\ pass\ benefit\ lounge|padel\ pass\ benefits\ lounge|padel\ pass\ benefit\ room|padel\ pass\ benefits\ room|padel\ pass\ benefit\ space|padel\ pass\ benefits\ space|padel\ pass\ benefit\ area|padel\ pass\ benefits\ area|padel\ pass\ benefit\ zone|padel\ pass\ benefits\ zone|padel\ pass\ benefit\ corner|padel\ pass\ benefits\ corner|padel\ pass\ benefit\ hub|padel\ pass\ benefits\ hub|padel\ pass\ benefit\ club|padel\ pass\ benefits\ club|padel\ pass\ benefit\ \$4000|padel\ pass\ benefits\ \$4000|padel\ pass\ benefit\ worth\ \$4000|padel\ pass\ benefits\ worth\ \$4000|padel\ pass\ benefit\ up\ to\ \$4000|padel\ pass\ benefits\ up\ to\ \$4000|padel\ pass\ benefit\ \$725|padel\ pass\ benefits\ \$725|padel\ pass\ benefit\ \$775|padel\ pass\ benefits\ \$775|padel\ pass\ benefit\ every\ fortnight|padel\ pass\ benefits\ every\ fortnight|padel\ pass\ benefit\ fortnightly|padel\ pass\ benefits\ fortnightly|padel\ pass\ benefit\ biweekly|padel\ pass\ benefits\ biweekly|padel\ pass\ benefit\ every\ two\ weeks|padel\ pass\ benefits\ every\ two\ weeks|padel\ pass\ benefit\ every\ two\ months|padel\ pass\ benefits\ every\ two\ months|padel\ pass\ benefit\~|padel\ pass\ benefits\~|padel\ pass\ benefit\*|padel\ pass\ benefits\*|padel\ pass\ benefit\ for\ landlords|padel\ pass\ benefits\ for\ landlords|padel\ pass\ benefit\ for\ landladies|padel\ pass\ benefits\ for\ landladies|padel\ pass\ benefit\ for\ tenants|padel\ pass\ benefits\ for\ tenants|padel\ pass\ benefit\ for\ renters|padel\ pass\ benefits\ for\ renters|padel\ pass\ benefit\ for\ homeowners|padel\ pass\ benefits\ for\ homeowners|padel\ pass\ benefit\ for\ residents|padel\ pass\ benefits\ for\ residents|padel\ pass\ benefit\ for\ occupants|padel\ pass\ benefits\ for\ occupants|padel\ pass\ benefit\ for\ dwellers|padel\ pass\ benefits\ for\ dwellers|padel\ pass\ benefit\ for\ lodgers|padel\ pass\ benefits\ for\ lodgers|padel\ pass\ benefit\ for\ boarders|padel\ pass\ benefits\ for\ boarders|padel\ pass\ benefit\ arena|padel\ pass\ benefits\ arena|padel\ pass\ benefit\ stadium|padel\ pass\ benefits\ stadium|padel\ pass\ benefit\ venue|padel\ pass\ benefits\ venue|padel\ pass\ benefit\ campus|padel\ pass\ benefits\ campus|padel\ pass\ benefit\ facility|padel\ pass\ benefits\ facility|padel\ pass\ benefit\ complex|padel\ pass\ benefits\ complex|padel\ pass\ benefit\ pavilion|padel\ pass\ benefits\ pavilion|padel\ pass\ benefit\ terrace|padel\ pass\ benefits\ terrace|padel\ pass\ benefit\ balcony|padel\ pass\ benefits\ balcony|padel\ pass\ benefit\ deck|padel\ pass\ benefits\ deck|padel\ pass\ benefit\ patio|padel\ pass\ benefits\ patio|padel\ pass\ benefit\ \$4500|padel\ pass\ benefits\ \$4500|padel\ pass\ benefit\ worth\ \$4500|padel\ pass\ benefits\ worth\ \$4500|padel\ pass\ benefit\ up\ to\ \$4500|padel\ pass\ benefits\ up\ to\ \$4500|padel\ pass\ benefit\ \$825|padel\ pass\ benefits\ \$825|padel\ pass\ benefit\ \$875|padel\ pass\ benefits\ \$875|padel\ pass\ benefit\ each\ quarter|padel\ pass\ benefits\ each\ quarter|padel\ pass\ benefit\ per\ quarter|padel\ pass\ benefits\ per\ quarter|padel\ pass\ benefit\ every\ semester|padel\ pass\ benefits\ every\ semester|padel\ pass\ benefit\ each\ semester|padel\ pass\ benefits\ each\ semester|padel\ pass\ benefit\ per\ semester|padel\ pass\ benefits\ per\ semester|padel\ pass\ benefit\ every\ trimester|padel\ pass\ benefits\ every\ trimester|padel\ pass\ benefit\^|padel\ pass\ benefits\^|padel\ pass\ benefit\#|padel\ pass\ benefits\#|padel\ pass\ benefit@|padel\ pass\ benefits@|•padel\ pass\ benefit|•padel\ pass\ benefits|\*\ padel\ pass\ benefit|\*\ padel\ pass\ benefits|>\ padel\ pass\ benefit|>\ padel\ pass\ benefits|—\ padel\ pass\ benefit|—\ padel\ pass\ benefits|–\ padel\ pass\ benefit|–\ padel\ pass\ benefits|enjoy\ padel\ pass\ benefit|enjoy\ padel\ pass\ benefits|enjoy\ padel\ pass\ benefit\ program|enjoy\ padel\ pass\ benefits\ program|get\ padel\ pass\ benefit|get\ padel\ pass\ benefits|get\ padel\ pass\ benefit\ program|get\ padel\ pass\ benefits\ program|receive\ padel\ pass\ benefit|receive\ padel\ pass\ benefits|receive\ padel\ pass\ benefit\ program|receive\ padel\ pass\ benefits\ program|offering\ padel\ pass\ benefit|offering\ padel\ pass\ benefits|offering\ padel\ pass\ benefit\ program|offering\ padel\ pass\ benefits\ program|providing\ padel\ pass\ benefit|providing\ padel\ pass\ benefits|providing\ padel\ pass\ benefit\ program|providing\ padel\ pass\ benefits\ program|featuring\ padel\ pass\ benefit|featuring\ padel\ pass\ benefits|featuring\ padel\ pass\ benefit\ program|featuring\ padel\ pass\ benefits\ program|padel\ pass\ benefit\ \&\ rewards|padel\ pass\ benefits\ \&\ rewards|padel\ pass\ benefit\ \+\ rewards|padel\ pass\ benefits\ \+\ rewards|padel\ pass\ benefit\ \&\ savings|padel\ pass\ benefits\ \&\ savings|padel\ pass\ benefit\ \+\ savings|padel\ pass\ benefits\ \+\ savings|padel\ pass\ benefit\ \&\ discounts|padel\ pass\ benefits\ \&\ discounts|padel\ pass\ benefit\ \+\ discounts|padel\ pass\ benefits\ \+\ discounts|‹padel\ pass\ benefit›|‹padel\ pass\ benefits›|„padel\ pass\ benefit“|„padel\ pass\ benefits“|〈padel\ pass\ benefit〉|〈padel\ pass\ benefits〉|​padel\ pass\ benefit|​padel\ pass\ benefits|padel\ pass\ benefit​|padel\ pass\ benefits​|⁠padel\ pass\ benefit|⁠padel\ pass\ benefits|padel\ pass\ benefit⁠|padel\ pass\ benefits⁠|﻿padel\ pass\ benefit|﻿padel\ pass\ benefits|padel\ pass\ benefit﻿|padel\ pass\ benefits﻿|great\ padel\ pass\ benefit|great\ padel\ pass\ benefits|great\ padel\ pass\ benefit\ program|discounted\ padel\ pass\ benefit|discounted\ padel\ pass\ benefits|discounted\ padel\ pass\ benefit\ program|employer\-paid\ padel\ pass\ benefit|employer\-paid\ padel\ pass\ benefits|employer\-paid\ padel\ pass\ benefit\ program|company\-paid\ padel\ pass\ benefit|company\-paid\ padel\ pass\ benefits|company\-paid\ padel\ pass\ benefit\ program|exclusive\ padel\ pass\ benefit|exclusive\ padel\ pass\ benefits|exclusive\ padel\ pass\ benefit\ program|premium\ padel\ pass\ benefit|premium\ padel\ pass\ benefits|premium\ padel\ pass\ benefit\ program|padel\ pass\ benefit\ after\ probation|padel\ pass\ benefits\ after\ probation|padel\ pass\ benefit\ for\ part\-time\ employees|padel\ pass\ benefits\ for\ part\-time\ employees|padel\ pass\ benefit\ for\ full\-time\ employees|padel\ pass\ benefits\ for\ full\-time\ employees|padel\ pass\ benefit\?\?|padel\ pass\ benefits\?\?|padel\ pass\ benefits!\?|padel\ pass\ benefit\ for\ customers|padel\ pass\ benefits\ for\ customers|padel\ pass\ benefit\ for\ clients|padel\ pass\ benefits\ for\ clients|padel\ pass\ benefits\ for\ members|padel\ pass\ benefit\ for\ subscribers|padel\ pass\ benefits\ for\ subscribers|padel\ pass\ benefit\ for\ patrons|padel\ pass\ benefits\ for\ patrons|padel\ pass\ benefit\ for\ shoppers|padel\ pass\ benefits\ for\ shoppers|padel\ pass\ benefit\ for\ buyers|padel\ pass\ benefits\ for\ buyers|padel\ pass\ benefit\ for\ users|padel\ pass\ benefits\ for\ users|padel\ pass\ benefit\ studio|padel\ pass\ benefits\ studio|padel\ pass\ benefit\ gymnasium|padel\ pass\ benefits\ gymnasium|padel\ pass\ benefit\ courtyard|padel\ pass\ benefits\ courtyard|padel\ pass\ benefit\ garden|padel\ pass\ benefits\ garden|padel\ pass\ benefit\ rooftop|padel\ pass\ benefits\ rooftop|padel\ pass\ benefit\ clubhouse|padel\ pass\ benefits\ clubhouse|padel\ pass\ benefit\ lodge|padel\ pass\ benefits\ lodge|padel\ pass\ benefit\ resort|padel\ pass\ benefits\ resort|padel\ pass\ benefit\ \$5000|padel\ pass\ benefits\ \$5000|padel\ pass\ benefit\ worth\ \$5000|padel\ pass\ benefits\ worth\ \$5000|padel\ pass\ benefit\ up\ to\ \$5000|padel\ pass\ benefits\ up\ to\ \$5000|padel\ pass\ benefit\ \$925|padel\ pass\ benefits\ \$925|padel\ pass\ benefit\ \$975|padel\ pass\ benefits\ \$975|padel\ pass\ benefit\ per\ annum|padel\ pass\ benefits\ per\ annum|padel\ pass\ benefit\ each\ trimester|padel\ pass\ benefits\ each\ trimester|padel\ pass\ benefit\ per\ trimester|padel\ pass\ benefits\ per\ trimester|padel\ pass\ benefit\ every\ academic\ year|padel\ pass\ benefits\ every\ academic\ year|padel\ pass\ benefit\ each\ academic\ year|padel\ pass\ benefits\ each\ academic\ year|claim\ padel\ pass\ benefit|claim\ padel\ pass\ benefits|redeem\ padel\ pass\ benefit|redeem\ padel\ pass\ benefits|unlock\ padel\ pass\ benefit|unlock\ padel\ pass\ benefits|access\ padel\ pass\ benefit|access\ padel\ pass\ benefits|explore\ padel\ pass\ benefit|explore\ padel\ pass\ benefits|discover\ padel\ pass\ benefit|discover\ padel\ pass\ benefits|padel\ pass\ benefit\ \&\ bonuses|padel\ pass\ benefits\ \&\ bonuses|padel\ pass\ benefit\ \+\ bonuses|padel\ pass\ benefits\ \+\ bonuses|padel\ pass\ benefit\ \&\ offers|padel\ pass\ benefits\ \&\ offers|padel\ pass\ benefit\ \+\ offers|padel\ pass\ benefits\ \+\ offers|padel\ pass\ benefit\ \&\ deals|padel\ pass\ benefits\ \&\ deals|padel\ pass\ benefit\ \+\ deals|padel\ pass\ benefits\ \+\ deals|《padel\ pass\ benefit》|《padel\ pass\ benefits》|「padel\ pass\ benefit」|「padel\ pass\ benefits」|【padel\ pass\ benefit】|【padel\ pass\ benefits】|padel\ pass\ benefit%|padel\ pass\ benefits%|our\ weekly\ padel\ pass\ benefit|our\ weekly\ padel\ pass\ benefits|our\ monthly\ padel\ pass\ benefit|our\ monthly\ padel\ pass\ benefits|padel\ pass\ benefits\ of\ \$75|weekly\ padel\ pass\ benefits\ package|padel\ pass\ benefit\ for\ casual\ staff|padel\ pass\ benefits\ for\ casual\ staff|padel\ pass\ benefit\ for\ agency\ staff|padel\ pass\ benefits\ for\ agency\ staff|padel\ pass\ benefit\ for\ associates|padel\ pass\ benefits\ for\ associates|padel\ pass\ benefit\ for\ consultants|padel\ pass\ benefits\ for\ consultants|padel\ pass\ benefit\ for\ bar\ staff|padel\ pass\ benefits\ for\ bar\ staff|padel\ pass\ benefit\ for\ leadership|padel\ pass\ benefits\ for\ leadership|padel\ pass\ benefit\ for\ supervisors|padel\ pass\ benefits\ for\ supervisors|padel\ pass\ benefit\ of\ 200\ dollars|padel\ pass\ benefits\ of\ 200\ dollars|padel\ pass\ benefit\ for\ employees\ only|padel\ pass\ benefits\ for\ employees\ only|padel\ pass\ benefit\ \-\ free|padel\ pass\ benefits\ \-\ free|padel\ pass\ benefit\ starting\ now|padel\ pass\ benefits\ starting\ now|unlimited\ padel\ pass\ benefit|unlimited\ padel\ pass\ benefits|unlimited\ padel\ pass\ benefit\ program|full\ padel\ pass\ benefit|full\ padel\ pass\ benefits|full\ padel\ pass\ benefit\ program|comprehensive\ padel\ pass\ benefit|comprehensive\ padel\ pass\ benefits|comprehensive\ padel\ pass\ benefit\ program|onsite\ padel\ pass\ benefit|onsite\ padel\ pass\ benefits|onsite\ padel\ pass\ benefit\ program|on\-site\ padel\ pass\ benefit|on\-site\ padel\ pass\ benefits|on\-site\ padel\ pass\ benefit\ program|padel\ pass\ benefit\ programme|padel\ pass\ benefits\ programme|padel\ pass\ benefit\ programmes|padel\ pass\ benefit\ \(annual\)|padel\ pass\ benefits\ \(annual\)|padel\ pass\ benefit\ covered|padel\ pass\ benefits\ covered|padel\ pass\ benefit\ upon\ joining|padel\ pass\ benefits\ upon\ joining|padel\ pass\ benefit\ on\ joining|padel\ pass\ benefit\ when\ you\ join|padel\ pass\ benefit\ program:|padel\ pass\ benefit\ program\?|padel\ pass\ benefits\ program:|\*\*padel\ pass\ benefit\ program\*\*|\*padel\ pass\ benefit\ program\*|padel\ pass\ benefit\ deals|padel\ pass\ benefit\ offers|padel\ pass\ benefits\ deals|padel\ pass\ benefits\ offers|padel\ pass\ benefit\ included\?|padel\ pass\ benefits\ included\?|padel\ passes\ benefit|padel\ passes\ benefits|padel\ pass\ benefit\ guaranteed|padel\ pass\ benefits\ guaranteed|padel\ pass\ benefit\ on\ us|padel\ pass\ benefits\ on\ us|padel\ pass\ benefit\ too|padel\ pass\ benefits\ too|padel\ pass\ benefit\ in\ pay|padel\ pass\ benefits\ in\ pay|padel\ pass\ benefit\ \(level\ 2\)|padel\ pass\ benefits\ \(level\ 2\)|padel\ pass\ benefit\ level\ 2|padel\ pass\ benefits\ level\ 2|padel\ pass\ benefit\ \(level\ 3\)|padel\ pass\ benefit\ level\ 3|padel\ pass\ benefit\ \(optional\)|padel\ pass\ benefits\ \(optional\)|padel\ pass\ benefit\ \(voluntary\)|padel\ pass\ benefits\ \(voluntary\)|padel\ pass\ benefit\ \(elective\)|padel\ pass\ benefits\ \(elective\)|padel\ pass\ benefit\ \(extra\)|padel\ pass\ benefits\ \(extra\)|padel\ pass\ benefit\ \(bonus\)|padel\ pass\ benefits\ \(bonus\)|padel\ pass\ benefit\ \(additional\)|padel\ pass\ benefits\ \(additional\)|padel\ pass\ benefit\ \(available\)|padel\ pass\ benefits\ \(available\)|padel\ pass\ benefit\ \(offered\)|padel\ pass\ benefits\ \(offered\)|padel\ pass\ benefit\ \(provided\)|padel\ pass\ benefits\ \(provided\)|padel\ pass\ benefit\ \(complimentary\)|padel\ pass\ benefits\ \(complimentary\)|padel\ pass\ benefit\ \(free\ of\ charge\)|padel\ pass\ benefits\ \(free\ of\ charge\)|padel\ pass\ benefit\ \(at\ no\ cost\)|padel\ pass\ benefits\ \(at\ no\ cost\)|padel\ pass\ benefit\ \(where\ applicable\)|padel\ pass\ benefits\ \(where\ applicable\)|padel\ pass\ benefit\ \(subject\ to\ availability\)|padel\ pass\ benefits\ \(subject\ to\ availability\)|padel\ pass\ benefit\ \(terms\ apply\)|padel\ pass\ benefits\ \(terms\ apply\)|padel\ pass\ benefit\ optional|padel\ pass\ benefits\ optional|optional\ padel\ pass\ benefit|optional\ padel\ pass\ benefits|padel\ pass\ optional\ benefit|padel\ pass\ optional\ benefits|padel\ pass\ benefit\ as\ an\ extra|padel\ pass\ benefits\ as\ an\ extra|padel\ pass\ benefit\ as\ a\ bonus|padel\ pass\ benefits\ as\ a\ bonus|padel\ pass\ benefit\ where\ applicable|padel\ pass\ benefits\ where\ applicable|padel\ pass\ benefit\ subject\ to\ availability|padel\ pass\ benefits\ subject\ to\ availability|padel\ pass\ benefit\ terms\ apply|padel\ pass\ benefits\ terms\ apply|padel\ pass\ benefit\ at\ no\ extra\ cost|padel\ pass\ benefits\ at\ no\ extra\ cost|padel\ pass\ benefit\ free\ of\ charge|padel\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
