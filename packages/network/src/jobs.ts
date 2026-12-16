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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ program|taekwondo\ credit\ provided\ benefit|taekwondo\ credit\ allowance\ benefit|taekwondo\ credit\ stipend\ benefit|taekwondo\ credit\ coverage\ benefit|taekwondo\ credit\ perk\ benefit\ program|taekwondo\ credit\ access\ benefit\ program|taekwondo\ credit\ benefit\ provided|employee\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ included|taekwondo\ credit\ benefit\ package|includes\ taekwondo\ credit\ benefit|free\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\-program|taekwondo\-credit\ benefit\-program|taekwondo\ credit\ benefit\ plan|taekwondo\ credit\ benefit\ offered|taekwondo\ credit\ benefits\ program|taekwondo\ credit\-benefit|taekwondo\-credit\ benefit|taekwondo\-credit\-benefit|taekwondo\ credit\-benefit\ program|taekwondo\ credit\ benefits\ package|employee\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefits\ included|taekwondo\-credit\ benefits|taekwondo\ credit\ benefits\ plan|taekwondo\ credit\ benefits\ offered|includes\ taekwondo\ credit\ benefits|free\ taekwondo\ credit\ benefits|a\ taekwondo\ credit\ benefit|the\ taekwondo\ credit\ benefit|\(taekwondo\ credit\ benefit\)|taekwondo\ credit\ benefit\?|taekwondo\ credit\ benefit:|taekwondo–credit\ benefit|a\ taekwondo\ credit\ benefits|the\ taekwondo\ credit\ benefits|free\ taekwondo\ credit\ benefits\ program|free\ taekwondo\ credit\ benefit\ program|taekwondo\ credit\ benefit\ available|taekwondo\ credit\ benefits\ available|our\ taekwondo\ credit\ benefit|with\ taekwondo\ credit\ benefit|taekwondo\ credit–benefit|taekwondo\ credit\ benefit\ for\ employees|taekwondo\ credit\ benefits\ for\ employees|taekwondo\ credit\ benefit\ for\ staff|taekwondo\ credit\ benefits\ for\ staff|taekwondo\ credit\ benefit\ for\ all\ staff|taekwondo\ credit\ benefits\ for\ all\ staff|taekwondo—credit\ benefit|taekwondo\ credit—benefit|taekwondo—credit\ benefits|taekwondo\ credit—benefits|taekwondo–credit\ benefits|taekwondo\ credit–benefits|taekwondo\ credit\-benefits|taekwondo\-credit\-benefits|taekwondo\ credit\-benefits\ program|taekwondo\-credit\ benefits\ program|taekwondo\ credit\ benefit\ for\ all\ employees|taekwondo\ credit\ benefits\ for\ all\ employees|taekwondo\-credit\ benefit\ program|taekwondo\-credit\ benefit\ plan|taekwondo\-credit\ benefits\ plan|taekwondo\ credit\ benefit\ programs|taekwondo\ credit\ benefits\ programs|taekwondo\ credit\ benefits\-program|taekwondo–credit\ benefit\ program|taekwondo—credit\ benefit\ program|a\ taekwondo\ credit\ benefit\ program|the\ taekwondo\ credit\ benefit\ program|a\ taekwondo\ credit\ benefits\ program|taekwondo–credit–benefit|taekwondo–credit–benefits|taekwondo—credit—benefit|taekwondo\ credit\ benefit\ for\ team|taekwondo\ credit\ benefits\ for\ team|taekwondo\ credit\ benefit\ for\ the\ team|taekwondo\ credit\ benefits\ for\ the\ team|including\ taekwondo\ credit\ benefit|including\ taekwondo\ credit\ benefits|includes\ a\ taekwondo\ credit\ benefit|includes\ the\ taekwondo\ credit\ benefit|including\ a\ taekwondo\ credit\ benefit|including\ the\ taekwondo\ credit\ benefit|your\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ packages|taekwondo\ credit\ benefit\ plans|taekwondo\ credit\ benefits\ packages|taekwondo\ credit\ benefits\ plans|taekwondo\ credit\ benefit\ for\ everyone|taekwondo\ credit\ benefits\ for\ everyone|taekwondo\ credit\ benefit\ for\ members|taekwondo\ credit\ benefit\ for\ workers|taekwondo—credit—benefits|taekwondo\ credit\ benefit\ for\ colleagues|taekwondo\ credit\ benefits\ for\ colleagues|taekwondo\ credit\ benefit\ for\ teammates|taekwondo\ credit\ benefits\ for\ teammates|taekwondo\ credit\ benefits\ for\ workers|taekwondo\ credit\ benefit\ for\ all\ workers|taekwondo\ credit\ benefit\ for\ personnel|taekwondo\ credit\ benefits\ for\ personnel|taekwondo\ credit\ benefit\ for\ all\ members|taekwondo\ credit\ benefit\ program\ for\ employees|taekwondo\ credit\ benefits\ program\ for\ employees|taekwondo\ credit\ benefit\ plan\ for\ staff|taekwondo\ credit\ benefits\ plan\ for\ staff|taekwondo\ credit\ benefit\ program\ for\ staff|taekwondo\ credit\ benefit\ plan\ for\ employees|taekwondo\ credit\ benefits\ program\ for\ staff|taekwondo\ credit\ benefits\ plan\ for\ employees|taekwondo\ credit\ benefit\ for\ our\ staff|taekwondo\ credit\ benefits\ for\ our\ staff|taekwondo\ credit\ benefit\ for\ our\ team|taekwondo\ credit\ benefits\ for\ our\ team|taekwondo\ credit\ benefit\ for\ our\ employees|employee\ taekwondo\ credit\ benefit\ program|employee\ taekwondo\ credit\ benefits\ program|employee\ taekwondo\ credit\ benefit\ plan|employees\ taekwondo\ credit\ benefit\ program|staff\ taekwondo\ credit\ benefit\ program|monthly\ taekwondo\ credit\ benefit|monthly\ taekwondo\ credit\ benefits|monthly\ taekwondo\ credit\ benefit\ program|monthly\ taekwondo\ credit\ benefits\ program|monthly\ taekwondo\ credit\ benefit\ plan|monthly\ taekwondo\ credit\ benefits\ plan|free\ taekwondo\ credit\ benefit\ plan|free\ taekwondo\ credit\ benefits\ plan|taekwondo\ credit\ benefit\ plan\ provided|taekwondo\ credit\ benefits\ plan\ provided|taekwondo\ credit\ benefit\ program\ provided|taekwondo\ credit\ benefit\ package\ provided|our\ taekwondo\ credit\ benefits|taekwondo\-credit\ benefit\ for\ staff|taekwondo\-credit\ benefits\ for\ staff|taekwondo\-credit\ benefit\ for\ employees|taekwondo\-credit\ benefit\ for\ team|taekwondo\-credit\ benefit\ for\ all\ employees|taekwondo\-credit\ benefit\ for\ all\ staff|taekwondo\ credit\ benefit\ for\ contractors|taekwondo\ credit\ benefits\ for\ contractors|taekwondo\ credit\ benefit\ scheme|taekwondo\ credit\ benefits\ scheme|a\ taekwondo\-credit\-benefit|a\ taekwondo\-credit\ benefit|a\ taekwondo\ credit\-benefit|the\ taekwondo\-credit\-benefit|the\ taekwondo\-credit\ benefits|the\ taekwondo\ credit\-benefits|the\ taekwondo\-credit\-benefits|taekwondo\-credit\ benefits\ programs|taekwondo\-credit\-benefits\ programs|taekwondo\ credit\-benefits\ programs|annual\ taekwondo\ credit\ benefit|annual\ taekwondo\ credit\ benefits|annual\ taekwondo\ credit\ benefit\ program|annual\ taekwondo\ credit\ benefit\ plan|taekwondo\ credit\ benefit\ for\ interns|taekwondo\ credit\ benefits\ for\ interns|taekwondo\ credit\ benefit\ program\ for\ interns|generous\ taekwondo\ credit\ benefit|generous\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ for\ you|taekwondo\ credit\ benefits\ for\ you|with\ a\ taekwondo\ credit\ benefit|with\ a\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ program\ for\ team|taekwondo\ credit\ benefits\ program\ for\ team|taekwondo\ credit\ benefit\ plan\ for\ team|taekwondo\ credit\ benefits\ plan\ for\ team|taekwondo\ credit\ benefit\ program\ for\ the\ team|taekwondo\ credit\ benefit\ plan\ for\ the\ team|taekwondo\ credit\ benefit\ program\ for\ our\ team|taekwondo\ credit\ benefit\ plan\ for\ our\ team|taekwondo\ credit\ benefit\ package\ for\ team|taekwondo\ credit\ benefits\ package\ for\ team|taekwondo\ credit\ benefit\ programs\ for\ team|taekwondo\ credit\ benefit\ plans\ for\ team|taekwondo\ credit\ benefit\ for\ new\ hires|taekwondo\ credit\ benefits\ for\ new\ hires|taekwondo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ taekwondo\ credit\ benefit|quarterly\ taekwondo\ credit\ benefits|quarterly\ taekwondo\ credit\ benefit\ program|quarterly\ taekwondo\ credit\ benefit\ plan|taekwondo\ credits\ benefit|taekwondo\ credits\ benefits|taekwondo\ credit\ benefit\ monthly|taekwondo\ credit\ benefits\ monthly|wellness\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\.\.\.|taekwondo\ credit\ benefit\ program\ for\ all\ employees|taekwondo\ credit\ benefit\ plan\ for\ all\ staff|taekwondo\ credit\ benefit\ package\ for\ employees|taekwondo\ credit\ benefit\ program\ for\ contractors|taekwondo\ credit\ benefit\ scheme\ for\ employees|taekwondo\ credit\ benefit\ for\ all\ team\ members|taekwondo\ credit\ benefit\ available\ for\ employees|taekwondo\ credit\ benefit\ included\ for\ staff|taekwondo\ credit\ benefit\ stipend|taekwondo\ credit\ benefit\ of\ \$100|taekwondo\ credit\ benefits\ program\ for\ all\ employees|taekwondo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ taekwondo\ credit\ benefit|free\ monthly\ taekwondo\ credit\ benefits|monthly\ free\ taekwondo\ credit\ benefit|free\ weekly\ taekwondo\ credit\ benefit|free\ annual\ taekwondo\ credit\ benefit|free\ quarterly\ taekwondo\ credit\ benefit|weekly\ taekwondo\ credit\ benefit|weekly\ taekwondo\ credit\ benefits|daily\ taekwondo\ credit\ benefit|daily\ taekwondo\ credit\ benefits|generous\ taekwondo\ credit\ benefit\ program|generous\ taekwondo\ credit\ benefits\ program|generous\ taekwondo\ credit\ benefit\ plan|generous\ taekwondo\ credit\ benefit\ package|monthly\ taekwondo\ credit\ benefit\ package|monthly\ taekwondo\ credit\ benefits\ package|annual\ taekwondo\ credit\ benefit\ package|quarterly\ taekwondo\ credit\ benefit\ package|weekly\ taekwondo\ credit\ benefit\ package|monthly\ taekwondo\ credit\ stipend\ benefit|taekwondo\ credit\ benefit\ entitlement|taekwondo\ credit\ benefits\ entitlement|taekwondo\ credit\ benefit\ offer|taekwondo\ credit\ benefits\ offer|taekwondo\ credit\ benefit\ perk|taekwondo\ credit\ benefits\ perk|taekwondo\ credit\ benefit\ available\ for\ staff|taekwondo\ credit\ benefit\ \(included\)|taekwondo\ credit\ benefits\ \(included\)|free\ taekwondo\ credit\ benefit\ for\ staff|free\ taekwondo\ credit\ benefits\ for\ staff|free\ taekwondo\ credit\ benefit\ for\ employees|free\ taekwondo\ credit\ benefits\ for\ employees|free\ taekwondo\ credit\ benefit\ for\ team|free\ taekwondo\ credit\ benefit\ for\ all\ staff|free\ taekwondo\ credit\ benefit\ for\ our\ staff|free\ taekwondo\ credit\ benefit\ for\ our\ team|our\ taekwondo\ credit\ benefit\ program|our\ taekwondo\ credit\ benefits\ program|our\ taekwondo\ credit\ benefit\ plan|our\ taekwondo\ credit\ benefits\ plan|our\ taekwondo\ credit\ benefit\ package|our\ taekwondo\ credit\ benefits\ package|your\ taekwondo\ credit\ benefit\ program|your\ taekwondo\ credit\ benefit\ plan|taekwondo\ credit\ benefit\ for\ remote\ staff|taekwondo\ credit\ benefits\ for\ remote\ staff|taekwondo\ credit\ benefit\ for\ remote\ employees|taekwondo\ credit\ benefits\ for\ remote\ employees|taekwondo\ credit\ benefit\ for\ remote\ team|taekwondo\ credit\ benefit\ for\ remote\ workers|taekwondo\ credit\ benefit\ for\ remote\ team\ members|remote\ taekwondo\ credit\ benefit|remote\ taekwondo\ credit\ benefits|remote\ taekwondo\ credit\ benefit\ program|taekwondo\ credit\ benefit\ for\ hybrid\ staff|taekwondo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ for\ on\-site\ staff|staff\ taekwondo\ credit\ benefit|staff\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ schemes|taekwondo\ credit\ benefits\ schemes|taekwondo\ credit\ benefit\ of\ \$50|taekwondo\ credit\ benefits\ of\ \$50|taekwondo\ credit\ benefit\ of\ \$25|taekwondo\ credit\ benefit\ of\ \$200|monthly\ free\ taekwondo\ credit\ benefits|free\ monthly\ taekwondo\ credit\ benefit\ program|with\ taekwondo\ credit\ benefits|with\ the\ taekwondo\ credit\ benefit|with\ the\ taekwondo\ credit\ benefits|our\ taekwondo\ credit\ benefit\ for\ staff|our\ taekwondo\ credit\ benefits\ for\ staff|our\ taekwondo\ credit\ benefit\ for\ employees|our\ taekwondo\ credit\ benefit\ for\ team|your\ taekwondo\ credit\ benefit\ for\ staff|taekwondo\ credit\ benefits\ provided|taekwondo\ credit\ benefit\ provided\ for\ staff|weekly\ taekwondo\ credit\ benefit\ program|weekly\ taekwondo\ credit\ benefits\ program|weekly\ taekwondo\ credit\ benefit\ plan|daily\ taekwondo\ credit\ benefit\ program|taekwondo\ credit\ benefit\ for\ part\-timers|taekwondo\ credit\ benefits\ for\ part\-timers|taekwondo\ credit\ benefit\ for\ part\-time\ staff|taekwondo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ taekwondo\ credit\ benefit|complimentary\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ for\ vendors|taekwondo\ credit\ benefits\ for\ vendors|taekwondo\ credit\ benefit\ onsite|taekwondo\ credit\ benefits\ onsite|taekwondo\ credit\ benefit\ on\-site|taekwondo\ credit\ benefit\ for\ seasonal\ staff|taekwondo\ credit\ benefits\ for\ seasonal\ staff|taekwondo\ credit\ benefit\ for\ temporary\ staff|taekwondo\ credit\ benefits\ for\ temporary\ staff|taekwondo\ credit\ benefit\ for\ contract\ staff|taekwondo\ credit\ benefits\ for\ contract\ staff|taekwondo\ credit\ benefits\ for\ on\-site\ staff|taekwondo\ credit\ benefits\ for\ on\-site\ employees|taekwondo\ credit\ benefits\ for\ hybrid\ staff|taekwondo\ credit\ benefits\ for\ hybrid\ employees|taekwondo\ credit\ benefit\ for\ hybrid\ team|taekwondo\ credit\ benefits\ for\ hybrid\ team|taekwondo\ credit\ benefits\ for\ remote\ workers|taekwondo\ credit\ benefit\ for\ on\-site\ team|taekwondo\ credit\ benefits\ for\ on\-site\ team|taekwondo\ credit\ benefit\ for\ on\-site\ workers|taekwondo\ credit\ benefits\ for\ on\-site\ workers|taekwondo\ credit\ benefit\ included\ for\ everyone|taekwondo\ credit\ benefits\ included\ for\ everyone|taekwondo\ credit\ benefit\ \(free\)|taekwondo\ credit\ benefits\ \(free\)|taekwondo\ credit\ benefit\ for\ seasonal\ employees|taekwondo\ credit\ benefit\ for\ temporary\ employees|seasonal\ taekwondo\ credit\ benefit|temporary\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ for\ seasonal\ workers|taekwondo\ credit\ benefits\ for\ seasonal\ workers|taekwondo\ credit\ benefit\ for\ contract\ workers|taekwondo\ credit\ benefits\ for\ contract\ workers|taekwondo\ credit\ benefit\ for\ hybrid\ workers|taekwondo\ credit\ benefits\ for\ hybrid\ workers|taekwondo\ credit\ benefits\ for\ all\ workers|taekwondo\ credit\ benefit\ options|taekwondo\ credit\ benefits\ options|taekwondo\ credit\ benefit\ option|taekwondo\ credit\ benefit\ for\ volunteers|taekwondo\ credit\ benefits\ for\ volunteers|taekwondo\ credit\ benefits\?|taekwondo\ credit\ benefits:|taekwondo\ credit\ benefits\.|taekwondo\ credit\ benefits!|taekwondo\ credit\ benefits\)|taekwondo\ credit\ benefit\ included\ for\ all|employees\ taekwondo\ credit\ benefit|employees\ taekwondo\ credit\ benefits|a\ taekwondo\ credit\ benefit\ for\ employees|a\ taekwondo\ credit\ benefit\ for\ staff|the\ taekwondo\ credit\ benefit\ for\ employees|the\ taekwondo\ credit\ benefit\ for\ staff|taekwondo\ credit\ benefit\ for\ the\ whole\ team|taekwondo\ credit\ benefits\ for\ the\ whole\ team|taekwondo\ credit\ benefit\ for\ everybody|taekwondo\ credit\ benefits\ for\ everybody|paid\ taekwondo\ credit\ benefit|paid\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ reimbursement|taekwondo\ credit\ benefits\ reimbursement|taekwondo\ credit\ benefit\ for\ new\ staff|taekwondo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ taekwondo\ credit\ benefit|includes\ generous\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ for\ new\ employees|taekwondo\ credit\ benefits\ for\ new\ employees|taekwondo\ credit\ benefit\ for\ all|taekwondo\ credit\ benefits\ for\ all|taekwondo\ credit\ benefit\ for\ the\ staff|taekwondo\ credit\ benefits\ for\ the\ staff|taekwondo\ credit\ benefit\ for\ the\ employees|taekwondo\ credit\ benefits\ for\ the\ employees|taekwondo\ credit\ benefit\ for\ people|taekwondo\ credit\ benefits\ for\ people|taekwondo\ credit\ benefit\ for\ the\ office|taekwondo\ credit\ benefits\ for\ the\ office|offers\ taekwondo\ credit\ benefit|offers\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ at\ no\ cost|taekwondo\ credit\ benefits\ at\ no\ cost|taekwondo\ credit\ benefit\ annually|taekwondo\ credit\ benefits\ annually|taekwondo\ credit\ benefit\ yearly|taekwondo\ credit\ benefits\ yearly|taekwondo\ credit\ benefit\ for\ staff\ members|taekwondo\ credit\ benefits\ for\ staff\ members|taekwondo\ credit\ benefit\ of\ \$75|taekwondo\ credit\ benefit\ of\ \$150|taekwondo\ credit\ benefit\ of\ \$1000|yearly\ taekwondo\ credit\ benefit|yearly\ taekwondo\ credit\ benefits|we\ offer\ a\ taekwondo\ credit\ benefit|we\ offer\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ applies|taekwondo\ credit\ benefits\ apply|taekwondo\ credit\ benefit\ eligibility|taekwondo\ credit\ benefits\ eligibility|taekwondo\ credit\ benefit\ for\ freelancers|taekwondo\ credit\ benefits\ for\ freelancers|taekwondo\ credit\ benefit\ for\ gig\ workers|taekwondo\ credit\ benefit\ for\ shift\ workers|taekwondo\ credit\ benefit\ for\ night\ staff|taekwondo\ credit\ benefit\ for\ weekend\ staff|taekwondo\ credit\ benefit\ for\ hourly\ staff|taekwondo\ credit\ benefit\ for\ managers|taekwondo\ credit\ benefit\ for\ directors|taekwondo\ credit\ benefit\ for\ drivers|taekwondo\ credit\ benefit\ for\ nurses|taekwondo\ credit\ benefit\ for\ trainees|taekwondo\ credit\ benefit\ for\ part\-time\ workers|taekwondo\ credit\ benefits\ for\ part\-time\ workers|taekwondo\ credit\ benefit\ for\ full\-time\ workers|taekwondo\ credit\ benefits\ for\ full\-time\ workers|taekwondo\ credit\ benefit\ for\ our\ contractors|taekwondo\ credit\ benefits\ for\ our\ contractors|taekwondo\ credit\ benefit\ of\ \$250|taekwondo\ credit\ benefit\ of\ \$300|taekwondo\ credit\ benefit\ worth\ \$100|taekwondo\ credit\ benefit\ worth\ \$500|taekwondo\ credit\ benefit\ up\ to\ \$100|taekwondo\ credit\ benefits\ up\ to\ \$100|taekwondo\ credit\ benefit\ \(monthly\)|taekwondo\ credit\ benefits\ \(monthly\)|taekwondo\ credit\ benefit\ \(remote\)|taekwondo\ credit\ benefit\ \(for\ employees\)|taekwondo\ credit\ benefit\ subsidy|taekwondo\ credit\ benefit\ discount|taekwondo\ credit\ benefit\ voucher|subsidized\ taekwondo\ credit\ benefit|subsidized\ taekwondo\ credit\ benefits|company\ taekwondo\ credit\ benefit|company\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ –\ program|taekwondo\ credit\ benefit\ –\ included|taekwondo\ credit\ benefit!!|taekwondo\ credit\ benefits!!|taekwondo\ credit\ benefit!\?|taekwondo\ credit\ benefit\ for\ students|taekwondo\ credit\ benefits\ for\ students|taekwondo\ credit\ benefit\ for\ learners|taekwondo\ credit\ benefits\ for\ learners|taekwondo\ credit\ benefit\ for\ pupils|taekwondo\ credit\ benefit\ for\ teachers|taekwondo\ credit\ benefit\ for\ parents|taekwondo\ credit\ benefit\ for\ graduates|taekwondo\ credit\ benefit\ for\ alumni|taekwondo\ credit\ benefit\ for\ a\ student|student\ taekwondo\ credit\ benefit|student\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ credit|taekwondo\ credit\ benefits\ credit|taekwondo\ credit\ benefit\ credits|taekwondo\ credit\ benefit\ worth\ \$250|taekwondo\ credit\ benefits\ worth\ \$250|taekwondo\ credit\ benefit\ worth\ \$50|taekwondo\ credit\ benefit\ worth\ \$200|taekwondo\ credit\ benefit\ worth\ \$75|taekwondo\ credit\ benefit\ worth\ \$150|taekwondo\ credit\ benefit\ of\ \$500|taekwondo\ credit\ benefits\ of\ \$500|taekwondo\ credit\ benefit\ up\ to\ \$250|taekwondo\ credit\ benefits\ up\ to\ \$250|taekwondo\ credit\ benefit\ allowance|taekwondo\ credit\ benefits\ allowance|taekwondo\ credit\ benefit\ cashback|taekwondo\ credit\ benefit\ rebate|taekwondo\ credit\ benefit\ refund|taekwondo\ credit\ benefit\-programs|taekwondo\ credit\ benefits\-programs|taekwondo\ credit\ benefit\-plans|taekwondo\ credit\ benefit\-packages|taekwondo\ credit\ benefit–program|taekwondo\ credit\ benefit–programs|taekwondo\ credit\ benefit–plan|taekwondo\ credit\ benefit–plans|taekwondo\ credit\ benefit–package|taekwondo\ credit\ benefit–packages|taekwondo\ credit\ benefits–program|taekwondo\ credit\ benefits–programs|taekwondo\ credit\ benefit—program|taekwondo\ credit\ benefit—programs|taekwondo\ credit\ benefit—plan|taekwondo\ credit\ benefit—package|taekwondo\ credit\ benefit\ \(staff\)|taekwondo\ credit\ benefits\ \(staff\)|taekwondo\ credit\ benefit\ \(employees\)|taekwondo\ credit\ benefit\ \(team\)|taekwondo\ credit\ benefit\ \(all\ staff\)|taekwondo\ credit\ benefit\ \(everyone\)|taekwondo\ credit\ benefit\ \(for\ staff\)|no\ taekwondo\ credit\ benefit|no\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ policy|taekwondo\ credit\ benefits\ policy|taekwondo\ credit\ benefit\ policies|taekwondo\ credit\ benefits–plan|taekwondo\ credit\ benefits–plans|taekwondo\ credit\ benefits–package|taekwondo\ credit\ benefits–packages|taekwondo\ credit\ benefits—program|taekwondo\ credit\ benefits—programs|taekwondo\ credit\ benefits—plan|taekwondo\ credit\ benefits—plans|taekwondo\ credit\ benefits—package|taekwondo\ credit\ benefits—packages|taekwondo\ credit\ benefit—plans|taekwondo\ credit\ benefit—packages|taekwondo\ credit\ benefit\-perk|taekwondo\ credit\ benefit\-perks|taekwondo\ credit\ benefits\-perk|taekwondo\ credit\ benefit\-scheme|taekwondo\ credit\ benefit\-schemes|taekwondo\ credit\ benefit\-option|taekwondo\ credit\ benefit\-options|taekwondo\ credit\ benefit\-policy|taekwondo\ credit\ benefit\-policies|taekwondo\ credit\ benefit\-entitlement|taekwondo\ credit\ benefit\-reimbursement|taekwondo\ credit\ benefit\-stipend|taekwondo\ credit\ benefit\-allowance|a\ taekwondo\ credit\ benefit\ plan|a\ taekwondo\ credit\ benefit\ plans|a\ taekwondo\ credit\ benefit\ package|a\ taekwondo\ credit\ benefit\ packages|a\ taekwondo\ credit\ benefits\ plan|a\ taekwondo\ credit\ benefits\ package|a\ taekwondo\ credit\ benefit\ perk|a\ taekwondo\ credit\ benefit\ scheme|a\ taekwondo\ credit\ benefit\ policy|the\ taekwondo\ credit\ benefit\ plan|the\ taekwondo\ credit\ benefit\ package|the\ taekwondo\ credit\ benefits\ plan|the\ taekwondo\ credit\ benefits\ package|the\ taekwondo\ credit\ benefit\ perk|the\ taekwondo\ credit\ benefit\ scheme|taekwondo\ credit\ benefit\ today|taekwondo\ credit\ benefits\ today|taekwondo\ credit\ benefit\ now|taekwondo\ credit\ benefits\ now|taekwondo\ credit\ benefit\ plan\ today|taekwondo\ credit\ benefit\ program\ today|taekwondo\ credit\ benefit\ of\ \$400|taekwondo\ credit\ benefits\ of\ \$400|taekwondo\ credit\ benefit\ worth\ \$400|taekwondo\ credit\ benefits\ worth\ \$400|taekwondo\ credit\ benefit\ up\ to\ \$400|taekwondo\ credit\ benefits\ up\ to\ \$400|taekwondo\ credit\ benefit\ of\ \$600|taekwondo\ credit\ benefits\ of\ \$600|taekwondo\ credit\ benefit\ worth\ \$600|taekwondo\ credit\ benefits\ worth\ \$600|taekwondo\ credit\ benefit\ up\ to\ \$600|taekwondo\ credit\ benefits\ up\ to\ \$600|taekwondo\ credit\ benefit\ of\ \$800|taekwondo\ credit\ benefits\ of\ \$800|taekwondo\ credit\ benefit\ worth\ \$800|taekwondo\ credit\ benefits\ worth\ \$800|taekwondo\ credit\ benefit\ up\ to\ \$800|taekwondo\ credit\ benefits\ up\ to\ \$800|taekwondo\ credit\ benefit\ for\ dads|taekwondo\ credit\ benefits\ for\ dads|taekwondo\ credit\ benefit\ for\ fathers|taekwondo\ credit\ benefits\ for\ fathers|taekwondo\ credit\ benefits\ for\ parents|taekwondo\ credit\ benefit\ for\ crew|taekwondo\ credit\ benefits\ for\ crew|taekwondo\ credit\ benefit\ for\ aides|taekwondo\ credit\ benefits\ for\ aides|taekwondo\ credit\ benefit\ for\ temps|taekwondo\ credit\ benefits\ for\ temps|taekwondo\ credit\ benefit\ for\ helpers|taekwondo\ credit\ benefits\ for\ helpers|taekwondo\ credit\ benefit\ for\ apprentices|taekwondo\ credit\ benefits\ for\ apprentices|taekwondo\ credit\ benefit\ for\ applicants|taekwondo\ credit\ benefits\ for\ applicants|taekwondo\ credit\ benefit\ for\ candidates|taekwondo\ credit\ benefits\ for\ candidates|taekwondo\ credit\ benefit\ for\ executives|taekwondo\ credit\ benefits\ for\ executives|taekwondo\ credit\ benefit\ bonus|taekwondo\ credit\ benefits\ bonus|taekwondo\ credit\ benefit\ grant|taekwondo\ credit\ benefits\ grant|taekwondo\ credit\ benefit\ points|taekwondo\ credit\ benefits\ points|taekwondo\ credit\ benefit\ reward|taekwondo\ credit\ benefits\ reward|taekwondo\ credit\ benefit\ coverage|taekwondo\ credit\ benefits\ coverage|taekwondo\ credit\ benefit\ fund|taekwondo\ credit\ benefits\ fund|taekwondo\ credit\ benefit\ support|taekwondo\ credit\ benefits\ support|additional\ taekwondo\ credit\ benefit|additional\ taekwondo\ credit\ benefits|extra\ taekwondo\ credit\ benefit|extra\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ \$400|taekwondo\ credit\ benefits\ \$400|taekwondo\ credit\ benefit\ \$600|taekwondo\ credit\ benefits\ \$600|taekwondo\ credit\ benefit\ \$800|taekwondo\ credit\ benefits\ \$800|taekwondo\ credit\ benefit\ \$900|taekwondo\ credit\ benefits\ \$900|taekwondo\ credit\ benefit\ of\ \$900|taekwondo\ credit\ benefits\ of\ \$900|taekwondo\ credit\ benefit\ worth\ \$900|taekwondo\ credit\ benefits\ worth\ \$900|taekwondo\ credit\ benefit\ up\ to\ \$900|taekwondo\ credit\ benefits\ up\ to\ \$900|taekwondo\ credit\ benefit\ for\ moms|taekwondo\ credit\ benefits\ for\ moms|taekwondo\ credit\ benefit\ for\ mothers|taekwondo\ credit\ benefits\ for\ mothers|taekwondo\ credit\ benefit\ for\ kids|taekwondo\ credit\ benefits\ for\ kids|taekwondo\ credit\ benefit\ for\ children|taekwondo\ credit\ benefits\ for\ children|taekwondo\ credit\ benefit\ for\ seniors|taekwondo\ credit\ benefits\ for\ seniors|taekwondo\ credit\ benefit\ for\ retirees|taekwondo\ credit\ benefits\ for\ retirees|taekwondo\ credit\ benefit\ for\ veterans|taekwondo\ credit\ benefits\ for\ veterans|taekwondo\ credit\ benefit\ for\ spouses|taekwondo\ credit\ benefits\ for\ spouses|taekwondo\ credit\ benefit\ for\ partners|taekwondo\ credit\ benefits\ for\ partners|taekwondo\ credit\ benefit\ for\ families|taekwondo\ credit\ benefits\ for\ families|taekwondo\ credit\ benefit\ for\ dependents|taekwondo\ credit\ benefits\ for\ dependents|taekwondo\ credit\ benefit\ card|taekwondo\ credit\ benefits\ card|taekwondo\ credit\ benefit\ pass|taekwondo\ credit\ benefits\ pass|taekwondo\ credit\ benefit\ access|taekwondo\ credit\ benefits\ access|taekwondo\ credit\ benefit\ entry|taekwondo\ credit\ benefits\ entry|taekwondo\ credit\ benefit\ \$1000|taekwondo\ credit\ benefits\ \$1000|taekwondo\ credit\ benefit\ worth\ \$1000|taekwondo\ credit\ benefits\ worth\ \$1000|taekwondo\ credit\ benefit\ up\ to\ \$1000|taekwondo\ credit\ benefits\ up\ to\ \$1000|taekwondo\ credit\ benefit\ \$125|taekwondo\ credit\ benefits\ \$125|taekwondo\ credit\ benefit\ \$175|taekwondo\ credit\ benefits\ \$175|taekwondo\ credit\ benefit\ for\ grandparents|taekwondo\ credit\ benefits\ for\ grandparents|taekwondo\ credit\ benefit\ for\ toddlers|taekwondo\ credit\ benefits\ for\ toddlers|taekwondo\ credit\ benefit\ for\ infants|taekwondo\ credit\ benefits\ for\ infants|taekwondo\ credit\ benefit\ for\ babies|taekwondo\ credit\ benefits\ for\ babies|taekwondo\ credit\ benefit\ for\ teens|taekwondo\ credit\ benefits\ for\ teens|taekwondo\ credit\ benefit\ for\ teenagers|taekwondo\ credit\ benefits\ for\ teenagers|taekwondo\ credit\ benefit\ for\ adults|taekwondo\ credit\ benefits\ for\ adults|taekwondo\ credit\ benefit\ for\ women|taekwondo\ credit\ benefits\ for\ women|taekwondo\ credit\ benefit\ for\ men|taekwondo\ credit\ benefits\ for\ men|taekwondo\ credit\ benefit\ for\ girls|taekwondo\ credit\ benefits\ for\ girls|taekwondo\ credit\ benefit\ for\ boys|taekwondo\ credit\ benefits\ for\ boys|taekwondo\ credit\ benefit\ ticket|taekwondo\ credit\ benefits\ ticket|taekwondo\ credit\ benefits\ voucher|taekwondo\ credit\ benefit\ membership|taekwondo\ credit\ benefits\ membership|taekwondo\ credit\ benefit\ subscription|taekwondo\ credit\ benefits\ subscription|taekwondo\ credit\ benefit\ \$1500|taekwondo\ credit\ benefits\ \$1500|taekwondo\ credit\ benefit\ worth\ \$1500|taekwondo\ credit\ benefits\ worth\ \$1500|taekwondo\ credit\ benefit\ up\ to\ \$1500|taekwondo\ credit\ benefits\ up\ to\ \$1500|taekwondo\ credit\ benefit\ \$225|taekwondo\ credit\ benefits\ \$225|taekwondo\ credit\ benefit\ \$275|taekwondo\ credit\ benefits\ \$275|taekwondo\ credit\ benefit\ is\ included|taekwondo\ credit\ benefits\ are\ included|taekwondo\ credit\ benefit\ is\ provided|taekwondo\ credit\ benefits\ are\ provided|taekwondo\ credit\ benefit\ \-\ included|taekwondo\ credit\ benefits\ \-\ included|taekwondo\ credit\ benefit\ \-\ provided|taekwondo\ credit\ benefits\ \-\ provided|a\ monthly\ taekwondo\ credit\ benefit|a\ monthly\ taekwondo\ credit\ benefits|the\ monthly\ taekwondo\ credit\ benefit|taekwondo\ credit\ benefit\ per\ month|taekwondo\ credit\ benefits\ per\ month|taekwondo\ credit\ benefit\ per\ year|taekwondo\ credit\ benefits\ per\ year|taekwondo\ credit\ benefit\ \(worth\ \$100\)|taekwondo\ credit\ benefits\ \(worth\ \$100\)|taekwondo\ credit\ benefit\ \&\ more|taekwondo\ credit\ benefits\ \&\ more|taekwondo\ credit\ benefit\ from\ day\ one|taekwondo\ credit\ benefits\ from\ day\ one|taekwondo\ credit\ benefit\ for\ every\ employee|taekwondo\ credit\ benefits\ for\ every\ employee|taekwondo\ credit\ benefit\ for\ each\ employee|taekwondo\ credit\ benefits\ for\ each\ employee|taekwondo\ credit\ benefit\ for\ every\ worker|taekwondo\ credit\ benefits\ for\ every\ worker|taekwondo\ credit\ benefit\ for\ each\ worker|taekwondo\ credit\ benefits\ for\ each\ worker|taekwondo\ credit\ benefit\ for\ employee|taekwondo\ credit\ benefits\ for\ employee|taekwondo\ credit\ benefit\ for\ worker|taekwondo\ credit\ benefits\ for\ worker|taekwondo\ credit\ benefit\ for\ all\ the\ staff|taekwondo\ credit\ benefits\ for\ all\ the\ staff|taekwondo\ credit\ benefit\ for\ all\ the\ employees|taekwondo\ credit\ benefits\ for\ all\ the\ employees|taekwondo\ credit\ benefit\ perks|taekwondo\ credit\ benefits\ perks|taekwondo\ credit\ benefit\ weekly|taekwondo\ credit\ benefits\ weekly|taekwondo\ credit\ benefit\ \$700|taekwondo\ credit\ benefits\ \$700|taekwondo\ credit\ benefit\ \$500|taekwondo\ credit\ benefits\ \$500|taekwondo\ credit\ benefit\ worth\ \$950|taekwondo\ credit\ benefits\ worth\ \$950|taekwondo\ credit\ benefit\ worth\ \$700|taekwondo\ credit\ benefits\ worth\ \$700|taekwondo\ credit\ benefit\ up\ to\ \$700|taekwondo\ credit\ benefits\ up\ to\ \$700|taekwondo\ credit\ benefit\ for\ sons|taekwondo\ credit\ benefits\ for\ sons|taekwondo\ credit\ benefit\ for\ daughters|taekwondo\ credit\ benefits\ for\ daughters|taekwondo\ credit\ benefit\ for\ siblings|taekwondo\ credit\ benefits\ for\ siblings|taekwondo\ credit\ benefit\ for\ brothers|taekwondo\ credit\ benefits\ for\ brothers|taekwondo\ credit\ benefit\ for\ sisters|taekwondo\ credit\ benefits\ for\ sisters|taekwondo\ credit\ benefit\ for\ husbands|taekwondo\ credit\ benefits\ for\ husbands|taekwondo\ credit\ benefit\ for\ wives|taekwondo\ credit\ benefits\ for\ wives|taekwondo\ credit\ benefit\ for\ grandchildren|taekwondo\ credit\ benefits\ for\ grandchildren|taekwondo\ credit\ benefit\ for\ nieces|taekwondo\ credit\ benefits\ for\ nieces|taekwondo\ credit\ benefit\ for\ nephews|taekwondo\ credit\ benefits\ for\ nephews|taekwondo\ credit\ benefit\ for\ uncles|taekwondo\ credit\ benefits\ for\ uncles|taekwondo\ credit\ benefit\ for\ aunts|taekwondo\ credit\ benefits\ for\ aunts|taekwondo\ credit\ benefit\ for\ cousins|taekwondo\ credit\ benefits\ for\ cousins|taekwondo\ credit\ benefit\ wallet|taekwondo\ credit\ benefits\ wallet|taekwondo\ credit\ benefit\ gift|taekwondo\ credit\ benefits\ gift|taekwondo\ credit\ benefit\ coupon|taekwondo\ credit\ benefits\ coupon|taekwondo\ credit\ benefit\ deal|taekwondo\ credit\ benefits\ deal|taekwondo\ credit\ benefit\ credit\ card|taekwondo\ credit\ benefits\ credit\ card|taekwondo\ credit\ benefit\ gift\ card|taekwondo\ credit\ benefits\ gift\ card|taekwondo\ credit\ benefit\ \$2000|taekwondo\ credit\ benefits\ \$2000|taekwondo\ credit\ benefit\ worth\ \$2000|taekwondo\ credit\ benefits\ worth\ \$2000|taekwondo\ credit\ benefit\ up\ to\ \$2000|taekwondo\ credit\ benefits\ up\ to\ \$2000|taekwondo\ credit\ benefit\ \$325|taekwondo\ credit\ benefits\ \$325|taekwondo\ credit\ benefit\ \$375|taekwondo\ credit\ benefits\ \$375|taekwondo\ credit\ benefit…|taekwondo\ credit\ benefits…|taekwondo\ credit\ benefit\ …|taekwondo\ credit\ benefits\ …|taekwondo\ credit\ benefit\-|taekwondo\ credit\ benefits\-|taekwondo\ credit\ benefit\ \-|taekwondo\ credit\ benefits\ \-|taekwondo\ credit\ benefit–|taekwondo\ credit\ benefits–|taekwondo\ credit\ benefit—|taekwondo\ credit\ benefits—|taekwondo\ credit\ benefit\ wallet\ for\ employees|taekwondo\ credit\ benefits\ wallet\ for\ employees|taekwondo\ credit\ benefit\ wallet\ for\ staff|taekwondo\ credit\ benefits\ wallet\ for\ staff|taekwondo\ credit\ benefit\ for\ in\-laws|taekwondo\ credit\ benefits\ for\ in\-laws|taekwondo\ credit\ benefit\ for\ stepchildren|taekwondo\ credit\ benefits\ for\ stepchildren|taekwondo\ credit\ benefit\ for\ stepkids|taekwondo\ credit\ benefits\ for\ stepkids|taekwondo\ credit\ benefit\ for\ foster\ children|taekwondo\ credit\ benefits\ for\ foster\ children|taekwondo\ credit\ benefit\ for\ adopted\ children|taekwondo\ credit\ benefits\ for\ adopted\ children|taekwondo\ credit\ benefit\ for\ godchildren|taekwondo\ credit\ benefits\ for\ godchildren|taekwondo\ credit\ benefit\ for\ grandsons|taekwondo\ credit\ benefits\ for\ grandsons|taekwondo\ credit\ benefit\ for\ granddaughters|taekwondo\ credit\ benefits\ for\ granddaughters|taekwondo\ credit\ benefit\ for\ great\-grandchildren|taekwondo\ credit\ benefits\ for\ great\-grandchildren|taekwondo\ credit\ benefit\ for\ parents\-in\-law|taekwondo\ credit\ benefits\ for\ parents\-in\-law|taekwondo\ credit\ benefit\ for\ mothers\-in\-law|taekwondo\ credit\ benefits\ for\ mothers\-in\-law|taekwondo\ credit\ benefit\ for\ fathers\-in\-law|taekwondo\ credit\ benefits\ for\ fathers\-in\-law|taekwondo\ credit\ benefit\ for\ sisters\-in\-law|taekwondo\ credit\ benefits\ for\ sisters\-in\-law|taekwondo\ credit\ benefit\ for\ brothers\-in\-law|taekwondo\ credit\ benefits\ for\ brothers\-in\-law|taekwondo\ credit\ benefit\ check|taekwondo\ credit\ benefits\ check|taekwondo\ credit\ benefit\ payout|taekwondo\ credit\ benefits\ payout|taekwondo\ credit\ benefit\ app|taekwondo\ credit\ benefits\ app|taekwondo\ credit\ benefit\ portal|taekwondo\ credit\ benefits\ portal|taekwondo\ credit\ benefit\ account|taekwondo\ credit\ benefits\ account|taekwondo\ credit\ benefit\ balance|taekwondo\ credit\ benefits\ balance|taekwondo\ credit\ benefit\ \$2500|taekwondo\ credit\ benefits\ \$2500|taekwondo\ credit\ benefit\ worth\ \$2500|taekwondo\ credit\ benefits\ worth\ \$2500|taekwondo\ credit\ benefit\ up\ to\ \$2500|taekwondo\ credit\ benefits\ up\ to\ \$2500|taekwondo\ credit\ benefit\ \$100|taekwondo\ credit\ benefits\ \$100|taekwondo\ credit\ benefit\ \$425|taekwondo\ credit\ benefits\ \$425|taekwondo\ credit\ benefit\ \$475|taekwondo\ credit\ benefits\ \$475|taekwondo\ credit\ benefit\ each\ month|taekwondo\ credit\ benefits\ each\ month|taekwondo\ credit\ benefit\ every\ month|taekwondo\ credit\ benefits\ every\ month|taekwondo\ credit\ benefit\ each\ year|taekwondo\ credit\ benefits\ each\ year|taekwondo\ credit\ benefit\ every\ year|taekwondo\ credit\ benefits\ every\ year|taekwondo\ credit\ benefit\ each\ week|taekwondo\ credit\ benefits\ each\ week|taekwondo\ credit\ benefit\ every\ week|taekwondo\ credit\ benefits\ every\ week|taekwondo\ credit\ benefit\ each\ day|taekwondo\ credit\ benefits\ each\ day|taekwondo\ credit\ benefit\ every\ day|taekwondo\ credit\ benefits\ every\ day|taekwondo\ credit\ benefit\ per\ week|taekwondo\ credit\ benefits\ per\ week|taekwondo\ credit\ benefit\ per\ day|taekwondo\ credit\ benefits\ per\ day|taekwondo\ credit\ benefit;|taekwondo\ credit\ benefits;|taekwondo\ credit\ benefit,|taekwondo\ credit\ benefits,|taekwondo\ credit\ benefit\ check\ for\ employees|taekwondo\ credit\ benefits\ check\ for\ employees|taekwondo\ credit\ benefit\ account\ for\ staff|taekwondo\ credit\ benefits\ account\ for\ staff|free\ taekwondo\ credit\ benefits\ for\ all\ staff|free\ taekwondo\ credit\ benefit\ for\ all\ employees|free\ taekwondo\ credit\ benefits\ for\ all\ employees|free\ taekwondo\ credit\ benefits\ for\ team|free\ taekwondo\ credit\ benefit\ for\ volunteers|free\ taekwondo\ credit\ benefits\ for\ volunteers|free\ taekwondo\ credit\ benefit\ for\ workers|free\ taekwondo\ credit\ benefits\ for\ workers|free\ taekwondo\ credit\ benefit\ for\ everyone|free\ taekwondo\ credit\ benefits\ for\ everyone|free\ taekwondo\ credit\ benefit\ for\ team\ members|free\ taekwondo\ credit\ benefits\ for\ team\ members|free\ taekwondo\ credit\ benefit\ for\ colleagues|free\ taekwondo\ credit\ benefits\ for\ colleagues|includes\ taekwondo\ credit\ benefit\ for\ staff|includes\ taekwondo\ credit\ benefits\ for\ staff|includes\ taekwondo\ credit\ benefit\ for\ employees|includes\ taekwondo\ credit\ benefits\ for\ employees|includes\ taekwondo\ credit\ benefit\ for\ all\ staff|includes\ taekwondo\ credit\ benefits\ for\ all\ staff|includes\ taekwondo\ credit\ benefit\ for\ all\ employees|includes\ taekwondo\ credit\ benefits\ for\ all\ employees|includes\ taekwondo\ credit\ benefit\ for\ team|includes\ taekwondo\ credit\ benefits\ for\ team|includes\ taekwondo\ credit\ benefit\ for\ volunteers|includes\ taekwondo\ credit\ benefits\ for\ volunteers|includes\ taekwondo\ credit\ benefit\ for\ workers|includes\ taekwondo\ credit\ benefits\ for\ workers|includes\ taekwondo\ credit\ benefit\ for\ everyone|includes\ taekwondo\ credit\ benefits\ for\ everyone|includes\ taekwondo\ credit\ benefit\ for\ team\ members|includes\ taekwondo\ credit\ benefits\ for\ team\ members|includes\ taekwondo\ credit\ benefit\ for\ colleagues|includes\ taekwondo\ credit\ benefits\ for\ colleagues|with\ taekwondo\ credit\ benefit\ for\ staff|with\ taekwondo\ credit\ benefits\ for\ staff|with\ taekwondo\ credit\ benefit\ for\ employees|with\ taekwondo\ credit\ benefits\ for\ employees|with\ taekwondo\ credit\ benefit\ for\ all\ staff|with\ taekwondo\ credit\ benefits\ for\ all\ staff|with\ taekwondo\ credit\ benefit\ for\ all\ employees|with\ taekwondo\ credit\ benefits\ for\ all\ employees|with\ taekwondo\ credit\ benefit\ for\ team|with\ taekwondo\ credit\ benefits\ for\ team|with\ taekwondo\ credit\ benefit\ for\ volunteers|with\ taekwondo\ credit\ benefits\ for\ volunteers|with\ taekwondo\ credit\ benefit\ for\ workers|with\ taekwondo\ credit\ benefits\ for\ workers|with\ taekwondo\ credit\ benefit\ for\ everyone|with\ taekwondo\ credit\ benefits\ for\ everyone|with\ taekwondo\ credit\ benefit\ for\ team\ members|with\ taekwondo\ credit\ benefits\ for\ team\ members|with\ taekwondo\ credit\ benefit\ for\ colleagues|with\ taekwondo\ credit\ benefits\ for\ colleagues|our\ taekwondo\ credit\ benefits\ for\ employees|our\ taekwondo\ credit\ benefit\ for\ all\ staff|our\ taekwondo\ credit\ benefits\ for\ all\ staff|our\ taekwondo\ credit\ benefit\ for\ all\ employees|our\ taekwondo\ credit\ benefits\ for\ all\ employees|our\ taekwondo\ credit\ benefits\ for\ team|our\ taekwondo\ credit\ benefit\ for\ volunteers|our\ taekwondo\ credit\ benefits\ for\ volunteers|our\ taekwondo\ credit\ benefit\ for\ workers|our\ taekwondo\ credit\ benefits\ for\ workers|our\ taekwondo\ credit\ benefit\ for\ everyone|our\ taekwondo\ credit\ benefits\ for\ everyone|our\ taekwondo\ credit\ benefit\ for\ team\ members|our\ taekwondo\ credit\ benefits\ for\ team\ members|our\ taekwondo\ credit\ benefit\ for\ colleagues|our\ taekwondo\ credit\ benefits\ for\ colleagues|your\ taekwondo\ credit\ benefits\ for\ staff|your\ taekwondo\ credit\ benefit\ for\ employees|your\ taekwondo\ credit\ benefits\ for\ employees|your\ taekwondo\ credit\ benefit\ for\ all\ staff|your\ taekwondo\ credit\ benefits\ for\ all\ staff|your\ taekwondo\ credit\ benefit\ for\ all\ employees|your\ taekwondo\ credit\ benefits\ for\ all\ employees|your\ taekwondo\ credit\ benefit\ for\ team|your\ taekwondo\ credit\ benefits\ for\ team|your\ taekwondo\ credit\ benefit\ for\ volunteers|your\ taekwondo\ credit\ benefits\ for\ volunteers|your\ taekwondo\ credit\ benefit\ for\ workers|your\ taekwondo\ credit\ benefits\ for\ workers|your\ taekwondo\ credit\ benefit\ for\ everyone|your\ taekwondo\ credit\ benefits\ for\ everyone|your\ taekwondo\ credit\ benefit\ for\ team\ members|your\ taekwondo\ credit\ benefits\ for\ team\ members|your\ taekwondo\ credit\ benefit\ for\ colleagues|your\ taekwondo\ credit\ benefits\ for\ colleagues|taekwondo\ credit\ benefit\ for\ widows|taekwondo\ credit\ benefits\ for\ widows|taekwondo\ credit\ benefit\ for\ widowers|taekwondo\ credit\ benefits\ for\ widowers|taekwondo\ credit\ benefit\ for\ orphans|taekwondo\ credit\ benefits\ for\ orphans|taekwondo\ credit\ benefit\ for\ foster\ parents|taekwondo\ credit\ benefits\ for\ foster\ parents|taekwondo\ credit\ benefit\ for\ single\ parents|taekwondo\ credit\ benefits\ for\ single\ parents|taekwondo\ credit\ benefit\ for\ new\ parents|taekwondo\ credit\ benefits\ for\ new\ parents|taekwondo\ credit\ benefit\ for\ expecting\ mothers|taekwondo\ credit\ benefits\ for\ expecting\ mothers|taekwondo\ credit\ benefit\ for\ pregnant\ women|taekwondo\ credit\ benefits\ for\ pregnant\ women|taekwondo\ credit\ benefit\ helpline|taekwondo\ credit\ benefits\ helpline|taekwondo\ credit\ benefit\ hotline|taekwondo\ credit\ benefits\ hotline|taekwondo\ credit\ benefit\ center|taekwondo\ credit\ benefits\ center|taekwondo\ credit\ benefit\ centre|taekwondo\ credit\ benefits\ centre|taekwondo\ credit\ benefit\ office|taekwondo\ credit\ benefits\ office|taekwondo\ credit\ benefit\ desk|taekwondo\ credit\ benefits\ desk|taekwondo\ credit\ benefit\ line|taekwondo\ credit\ benefits\ line|taekwondo\ credit\ benefit\ \$3000|taekwondo\ credit\ benefits\ \$3000|taekwondo\ credit\ benefit\ worth\ \$3000|taekwondo\ credit\ benefits\ worth\ \$3000|taekwondo\ credit\ benefit\ up\ to\ \$3000|taekwondo\ credit\ benefits\ up\ to\ \$3000|taekwondo\ credit\ benefit\ \$525|taekwondo\ credit\ benefits\ \$525|taekwondo\ credit\ benefit\ \$575|taekwondo\ credit\ benefits\ \$575|taekwondo\ credit\ benefit\ twice\ a\ month|taekwondo\ credit\ benefits\ twice\ a\ month|taekwondo\ credit\ benefit\ twice\ a\ year|taekwondo\ credit\ benefits\ twice\ a\ year|taekwondo\ credit\ benefit\ once\ a\ month|taekwondo\ credit\ benefits\ once\ a\ month|taekwondo\ credit\ benefit\ once\ a\ year|taekwondo\ credit\ benefits\ once\ a\ year|taekwondo\ credit\ benefit\.\.|taekwondo\ credit\ benefits\.\.|free\ taekwondo\-credit\ benefit|free\ taekwondo\-credit\ benefits|includes\ taekwondo\-credit\ benefit|includes\ taekwondo\-credit\ benefits|with\ taekwondo\-credit\ benefit|with\ taekwondo\-credit\ benefits|our\ taekwondo\-credit\ benefit|our\ taekwondo\-credit\ benefits|your\ taekwondo\-credit\ benefit|your\ taekwondo\-credit\ benefits|a\ taekwondo\-credit\ benefits|the\ taekwondo\-credit\ benefit|monthly\ taekwondo\-credit\ benefit|monthly\ taekwondo\-credit\ benefits|annual\ taekwondo\-credit\ benefit|annual\ taekwondo\-credit\ benefits|generous\ taekwondo\-credit\ benefit|generous\ taekwondo\-credit\ benefits|paid\ taekwondo\-credit\ benefit|paid\ taekwondo\-credit\ benefits|taekwondo\-credit\ benefits\ for\ employees|taekwondo\-credit\ benefits\ for\ all\ staff|taekwondo\-credit\ benefits\ for\ all\ employees|taekwondo\-credit\ benefits\ for\ team|taekwondo\-credit\ benefit\ for\ volunteers|taekwondo\-credit\ benefits\ for\ volunteers|taekwondo\-credit\ benefit\ for\ workers|taekwondo\-credit\ benefits\ for\ workers|taekwondo\-credit\ benefit\ for\ everyone|taekwondo\-credit\ benefits\ for\ everyone|taekwondo\-credit\ benefit\ for\ team\ members|taekwondo\-credit\ benefits\ for\ team\ members|taekwondo\-credit\ benefit\ for\ colleagues|taekwondo\-credit\ benefits\ for\ colleagues|taekwondo\-credit\ benefit\ for\ contractors|taekwondo\-credit\ benefits\ for\ contractors|taekwondo\-credit\ benefit\ for\ interns|taekwondo\-credit\ benefits\ for\ interns|taekwondo\-credit\ benefit\ package|taekwondo\-credit\ benefits\ package|taekwondo\-credit\ benefit\ scheme|taekwondo\-credit\ benefits\ scheme|taekwondo\-credit\ benefit\ policy|taekwondo\-credit\ benefits\ policy|taekwondo\-credit\ benefit\ perk|taekwondo\-credit\ benefits\ perk|taekwondo\-credit\ benefit\ options|taekwondo\-credit\ benefits\ options|taekwondo\ credit\ benefit\ \$3500|taekwondo\ credit\ benefits\ \$3500|taekwondo\ credit\ benefit\ worth\ \$3500|taekwondo\ credit\ benefits\ worth\ \$3500|taekwondo\ credit\ benefit\ up\ to\ \$3500|taekwondo\ credit\ benefits\ up\ to\ \$3500|taekwondo\ credit\ benefit\ \$625|taekwondo\ credit\ benefits\ \$625|taekwondo\ credit\ benefit\ \$675|taekwondo\ credit\ benefits\ \$675|taekwondo\ credit\ benefit\ for\ stepparents|taekwondo\ credit\ benefits\ for\ stepparents|taekwondo\ credit\ benefit\ for\ stepmothers|taekwondo\ credit\ benefits\ for\ stepmothers|taekwondo\ credit\ benefit\ for\ stepfathers|taekwondo\ credit\ benefits\ for\ stepfathers|taekwondo\ credit\ benefit\ for\ godparents|taekwondo\ credit\ benefits\ for\ godparents|taekwondo\ credit\ benefit\ for\ godmothers|taekwondo\ credit\ benefits\ for\ godmothers|taekwondo\ credit\ benefit\ for\ godfathers|taekwondo\ credit\ benefits\ for\ godfathers|taekwondo\ credit\ benefit\ for\ boyfriends|taekwondo\ credit\ benefits\ for\ boyfriends|taekwondo\ credit\ benefit\ for\ girlfriends|taekwondo\ credit\ benefits\ for\ girlfriends|taekwondo\ credit\ benefit\ marketplace|taekwondo\ credit\ benefits\ marketplace|taekwondo\ credit\ benefit\ store|taekwondo\ credit\ benefits\ store|taekwondo\ credit\ benefit\ shop|taekwondo\ credit\ benefits\ shop|taekwondo\ credit\ benefit\ catalog|taekwondo\ credit\ benefits\ catalog|taekwondo\ credit\ benefit\ catalogue|taekwondo\ credit\ benefits\ catalogue|taekwondo\ credit\ benefit\ directory|taekwondo\ credit\ benefits\ directory|taekwondo\ credit\ benefit\ guide|taekwondo\ credit\ benefits\ guide|taekwondo\ credit\ benefit\ handbook|taekwondo\ credit\ benefits\ handbook|taekwondo\ credit\ benefit\ every\ other\ month|taekwondo\ credit\ benefits\ every\ other\ month|taekwondo\ credit\ benefit\ every\ other\ year|taekwondo\ credit\ benefits\ every\ other\ year|taekwondo\ credit\ benefit\ every\ other\ week|taekwondo\ credit\ benefits\ every\ other\ week|taekwondo\ credit\ benefit\ twice\ weekly|taekwondo\ credit\ benefits\ twice\ weekly|taekwondo\ credit\ benefit\ twice\ monthly|taekwondo\ credit\ benefits\ twice\ monthly|taekwondo\ credit\ benefit\ twice\ yearly|taekwondo\ credit\ benefits\ twice\ yearly|taekwondo\ credit\ benefit\ once\ weekly|taekwondo\ credit\ benefits\ once\ weekly|taekwondo\ credit\ benefits\.\.\.|"taekwondo\ credit\ benefit"|"taekwondo\ credit\ benefits"|'taekwondo\ credit\ benefit'|'taekwondo\ credit\ benefits'|“taekwondo\ credit\ benefit”|“taekwondo\ credit\ benefits”|‘taekwondo\ credit\ benefit’|‘taekwondo\ credit\ benefits’|\[taekwondo\ credit\ benefit\]|\[taekwondo\ credit\ benefits\]|\{taekwondo\ credit\ benefit\}|\{taekwondo\ credit\ benefits\}|«taekwondo\ credit\ benefit»|«taekwondo\ credit\ benefits»|\(taekwondo\ credit\ benefit|\(taekwondo\ credit\ benefits|\[taekwondo\ credit\ benefit|\[taekwondo\ credit\ benefits|taekwondo​\ credit\ benefit|taekwondo​\ credit\ benefits|taekwondo\ credit\ bene​fit|taekwondo\ credit\ bene​fits|taekwondo‌\ credit\ benefit|taekwondo‌\ credit\ benefits|taekwondo\ credit\ bene‌fit|taekwondo\ credit\ bene‌fits|taekwondo‍\ credit\ benefit|taekwondo‍\ credit\ benefits|taekwondo\ credit\ bene‍fit|taekwondo\ credit\ bene‍fits|taekwondo­\ credit\ benefit|taekwondo­\ credit\ benefits|taekwondo\ credit\ bene­fit|taekwondo\ credit\ bene­fits|taekwondo⁠\ credit\ benefit|taekwondo⁠\ credit\ benefits|taekwondo\ credit\ bene⁠fit|taekwondo\ credit\ bene⁠fits|taekwondo﻿\ credit\ benefit|taekwondo﻿\ credit\ benefits|taekwondo\ credit\ bene﻿fit|taekwondo\ credit\ bene﻿fits|taekwondo\ credit\ benefit\ \&\ perks|taekwondo\ credit\ benefits\ \&\ perks|taekwondo\ credit\ benefit\ \+\ perks|taekwondo\ credit\ benefits\ \+\ perks|taekwondo\ credit\ benefit\ \&\ benefits|taekwondo\ credit\ benefits\ \&\ benefits|taekwondo\ credit\ benefit\ \+\ benefits|taekwondo\ credit\ benefits\ \+\ benefits|taekwondo\ credit\ benefit\ \&\ extras|taekwondo\ credit\ benefits\ \&\ extras|taekwondo\ credit\ benefit\ \+\ extras|taekwondo\ credit\ benefits\ \+\ extras|plus\ taekwondo\ credit\ benefit|plus\ taekwondo\ credit\ benefits|plus\ taekwondo\ credit\ benefit\ program|plus\ taekwondo\ credit\ benefits\ program|also\ taekwondo\ credit\ benefit|also\ taekwondo\ credit\ benefits|also\ taekwondo\ credit\ benefit\ program|also\ taekwondo\ credit\ benefits\ program|our\ taekwondo\ credit\ benefit\ scheme|our\ taekwondo\ credit\ benefits\ scheme|our\ taekwondo\ credit\ benefit\ perk|our\ taekwondo\ credit\ benefits\ perk|your\ taekwondo\ credit\ benefits\ program|your\ taekwondo\ credit\ benefits\ plan|your\ taekwondo\ credit\ benefit\ package|your\ taekwondo\ credit\ benefits\ package|your\ taekwondo\ credit\ benefit\ scheme|your\ taekwondo\ credit\ benefits\ scheme|your\ taekwondo\ credit\ benefit\ perk|your\ taekwondo\ credit\ benefits\ perk|the\ taekwondo\ credit\ benefits\ program|the\ taekwondo\ credit\ benefits\ scheme|the\ taekwondo\ credit\ benefits\ perk|a\ taekwondo\ credit\ benefits\ scheme|a\ taekwondo\ credit\ benefits\ perk|free\ taekwondo\ credit\ benefit\ package|free\ taekwondo\ credit\ benefits\ package|free\ taekwondo\ credit\ benefit\ scheme|free\ taekwondo\ credit\ benefits\ scheme|free\ taekwondo\ credit\ benefit\ perk|free\ taekwondo\ credit\ benefits\ perk|staff\ taekwondo\ credit\ benefits\ program|staff\ taekwondo\ credit\ benefit\ plan|staff\ taekwondo\ credit\ benefits\ plan|staff\ taekwondo\ credit\ benefit\ package|staff\ taekwondo\ credit\ benefits\ package|staff\ taekwondo\ credit\ benefit\ scheme|staff\ taekwondo\ credit\ benefits\ scheme|staff\ taekwondo\ credit\ benefit\ perk|staff\ taekwondo\ credit\ benefits\ perk|employee\ taekwondo\ credit\ benefits\ plan|employee\ taekwondo\ credit\ benefit\ package|employee\ taekwondo\ credit\ benefits\ package|employee\ taekwondo\ credit\ benefit\ scheme|employee\ taekwondo\ credit\ benefits\ scheme|employee\ taekwondo\ credit\ benefit\ perk|employee\ taekwondo\ credit\ benefits\ perk|monthly\ taekwondo\ credit\ benefit\ scheme|monthly\ taekwondo\ credit\ benefits\ scheme|monthly\ taekwondo\ credit\ benefit\ perk|monthly\ taekwondo\ credit\ benefits\ perk|annual\ taekwondo\ credit\ benefits\ program|annual\ taekwondo\ credit\ benefits\ plan|annual\ taekwondo\ credit\ benefits\ package|annual\ taekwondo\ credit\ benefit\ scheme|annual\ taekwondo\ credit\ benefits\ scheme|annual\ taekwondo\ credit\ benefit\ perk|annual\ taekwondo\ credit\ benefits\ perk|generous\ taekwondo\ credit\ benefits\ plan|generous\ taekwondo\ credit\ benefits\ package|generous\ taekwondo\ credit\ benefit\ scheme|generous\ taekwondo\ credit\ benefits\ scheme|generous\ taekwondo\ credit\ benefit\ perk|generous\ taekwondo\ credit\ benefits\ perk|paid\ taekwondo\ credit\ benefit\ program|paid\ taekwondo\ credit\ benefits\ program|paid\ taekwondo\ credit\ benefit\ plan|paid\ taekwondo\ credit\ benefits\ plan|paid\ taekwondo\ credit\ benefit\ package|paid\ taekwondo\ credit\ benefits\ package|paid\ taekwondo\ credit\ benefit\ scheme|paid\ taekwondo\ credit\ benefits\ scheme|paid\ taekwondo\ credit\ benefit\ perk|paid\ taekwondo\ credit\ benefits\ perk|includes\ taekwondo\ credit\ benefit\ program|includes\ taekwondo\ credit\ benefits\ program|includes\ taekwondo\ credit\ benefit\ plan|includes\ taekwondo\ credit\ benefits\ plan|includes\ taekwondo\ credit\ benefit\ package|includes\ taekwondo\ credit\ benefits\ package|includes\ taekwondo\ credit\ benefit\ scheme|includes\ taekwondo\ credit\ benefits\ scheme|includes\ taekwondo\ credit\ benefit\ perk|includes\ taekwondo\ credit\ benefits\ perk|with\ taekwondo\ credit\ benefit\ program|with\ taekwondo\ credit\ benefits\ program|with\ taekwondo\ credit\ benefit\ plan|with\ taekwondo\ credit\ benefits\ plan|with\ taekwondo\ credit\ benefit\ package|with\ taekwondo\ credit\ benefits\ package|with\ taekwondo\ credit\ benefit\ scheme|with\ taekwondo\ credit\ benefits\ scheme|with\ taekwondo\ credit\ benefit\ perk|with\ taekwondo\ credit\ benefits\ perk|taekwondo\ credit\ benefit\ for\ fiances|taekwondo\ credit\ benefits\ for\ fiances|taekwondo\ credit\ benefit\ for\ fiancees|taekwondo\ credit\ benefits\ for\ fiancees|taekwondo\ credit\ benefit\ for\ roommates|taekwondo\ credit\ benefits\ for\ roommates|taekwondo\ credit\ benefit\ for\ housemates|taekwondo\ credit\ benefits\ for\ housemates|taekwondo\ credit\ benefit\ for\ neighbors|taekwondo\ credit\ benefits\ for\ neighbors|taekwondo\ credit\ benefit\ for\ neighbours|taekwondo\ credit\ benefits\ for\ neighbours|taekwondo\ credit\ benefit\ for\ guests|taekwondo\ credit\ benefits\ for\ guests|taekwondo\ credit\ benefit\ for\ visitors|taekwondo\ credit\ benefits\ for\ visitors|taekwondo\ credit\ benefit\ lounge|taekwondo\ credit\ benefits\ lounge|taekwondo\ credit\ benefit\ room|taekwondo\ credit\ benefits\ room|taekwondo\ credit\ benefit\ space|taekwondo\ credit\ benefits\ space|taekwondo\ credit\ benefit\ area|taekwondo\ credit\ benefits\ area|taekwondo\ credit\ benefit\ zone|taekwondo\ credit\ benefits\ zone|taekwondo\ credit\ benefit\ corner|taekwondo\ credit\ benefits\ corner|taekwondo\ credit\ benefit\ hub|taekwondo\ credit\ benefits\ hub|taekwondo\ credit\ benefit\ club|taekwondo\ credit\ benefits\ club|taekwondo\ credit\ benefit\ \$4000|taekwondo\ credit\ benefits\ \$4000|taekwondo\ credit\ benefit\ worth\ \$4000|taekwondo\ credit\ benefits\ worth\ \$4000|taekwondo\ credit\ benefit\ up\ to\ \$4000|taekwondo\ credit\ benefits\ up\ to\ \$4000|taekwondo\ credit\ benefit\ \$725|taekwondo\ credit\ benefits\ \$725|taekwondo\ credit\ benefit\ \$775|taekwondo\ credit\ benefits\ \$775|taekwondo\ credit\ benefit\ every\ fortnight|taekwondo\ credit\ benefits\ every\ fortnight|taekwondo\ credit\ benefit\ fortnightly|taekwondo\ credit\ benefits\ fortnightly|taekwondo\ credit\ benefit\ biweekly|taekwondo\ credit\ benefits\ biweekly|taekwondo\ credit\ benefit\ every\ two\ weeks|taekwondo\ credit\ benefits\ every\ two\ weeks|taekwondo\ credit\ benefit\ every\ two\ months|taekwondo\ credit\ benefits\ every\ two\ months|taekwondo\ credit\ benefit\~|taekwondo\ credit\ benefits\~|taekwondo\ credit\ benefit\*|taekwondo\ credit\ benefits\*|taekwondo\ credit\ benefit\ for\ landlords|taekwondo\ credit\ benefits\ for\ landlords|taekwondo\ credit\ benefit\ for\ landladies|taekwondo\ credit\ benefits\ for\ landladies|taekwondo\ credit\ benefit\ for\ tenants|taekwondo\ credit\ benefits\ for\ tenants|taekwondo\ credit\ benefit\ for\ renters|taekwondo\ credit\ benefits\ for\ renters|taekwondo\ credit\ benefit\ for\ homeowners|taekwondo\ credit\ benefits\ for\ homeowners|taekwondo\ credit\ benefit\ for\ residents|taekwondo\ credit\ benefits\ for\ residents|taekwondo\ credit\ benefit\ for\ occupants|taekwondo\ credit\ benefits\ for\ occupants|taekwondo\ credit\ benefit\ for\ dwellers|taekwondo\ credit\ benefits\ for\ dwellers|taekwondo\ credit\ benefit\ for\ lodgers|taekwondo\ credit\ benefits\ for\ lodgers|taekwondo\ credit\ benefit\ for\ boarders|taekwondo\ credit\ benefits\ for\ boarders|taekwondo\ credit\ benefit\ arena|taekwondo\ credit\ benefits\ arena|taekwondo\ credit\ benefit\ stadium|taekwondo\ credit\ benefits\ stadium|taekwondo\ credit\ benefit\ venue|taekwondo\ credit\ benefits\ venue|taekwondo\ credit\ benefit\ campus|taekwondo\ credit\ benefits\ campus|taekwondo\ credit\ benefit\ facility|taekwondo\ credit\ benefits\ facility|taekwondo\ credit\ benefit\ complex|taekwondo\ credit\ benefits\ complex|taekwondo\ credit\ benefit\ pavilion|taekwondo\ credit\ benefits\ pavilion|taekwondo\ credit\ benefit\ terrace|taekwondo\ credit\ benefits\ terrace|taekwondo\ credit\ benefit\ balcony|taekwondo\ credit\ benefits\ balcony|taekwondo\ credit\ benefit\ deck|taekwondo\ credit\ benefits\ deck|taekwondo\ credit\ benefit\ patio|taekwondo\ credit\ benefits\ patio|taekwondo\ credit\ benefit\ \$4500|taekwondo\ credit\ benefits\ \$4500|taekwondo\ credit\ benefit\ worth\ \$4500|taekwondo\ credit\ benefits\ worth\ \$4500|taekwondo\ credit\ benefit\ up\ to\ \$4500|taekwondo\ credit\ benefits\ up\ to\ \$4500|taekwondo\ credit\ benefit\ \$825|taekwondo\ credit\ benefits\ \$825|taekwondo\ credit\ benefit\ \$875|taekwondo\ credit\ benefits\ \$875|taekwondo\ credit\ benefit\ each\ quarter|taekwondo\ credit\ benefits\ each\ quarter|taekwondo\ credit\ benefit\ per\ quarter|taekwondo\ credit\ benefits\ per\ quarter|taekwondo\ credit\ benefit\ every\ semester|taekwondo\ credit\ benefits\ every\ semester|taekwondo\ credit\ benefit\ each\ semester|taekwondo\ credit\ benefits\ each\ semester|taekwondo\ credit\ benefit\ per\ semester|taekwondo\ credit\ benefits\ per\ semester|taekwondo\ credit\ benefit\ every\ trimester|taekwondo\ credit\ benefits\ every\ trimester|taekwondo\ credit\ benefit\^|taekwondo\ credit\ benefits\^|taekwondo\ credit\ benefit\#|taekwondo\ credit\ benefits\#|taekwondo\ credit\ benefit@|taekwondo\ credit\ benefits@|•taekwondo\ credit\ benefit|•taekwondo\ credit\ benefits|\*\ taekwondo\ credit\ benefit|\*\ taekwondo\ credit\ benefits|>\ taekwondo\ credit\ benefit|>\ taekwondo\ credit\ benefits|—\ taekwondo\ credit\ benefit|—\ taekwondo\ credit\ benefits|–\ taekwondo\ credit\ benefit|–\ taekwondo\ credit\ benefits|enjoy\ taekwondo\ credit\ benefit|enjoy\ taekwondo\ credit\ benefits|enjoy\ taekwondo\ credit\ benefit\ program|enjoy\ taekwondo\ credit\ benefits\ program|get\ taekwondo\ credit\ benefit|get\ taekwondo\ credit\ benefits|get\ taekwondo\ credit\ benefit\ program|get\ taekwondo\ credit\ benefits\ program|receive\ taekwondo\ credit\ benefit|receive\ taekwondo\ credit\ benefits|receive\ taekwondo\ credit\ benefit\ program|receive\ taekwondo\ credit\ benefits\ program|offering\ taekwondo\ credit\ benefit|offering\ taekwondo\ credit\ benefits|offering\ taekwondo\ credit\ benefit\ program|offering\ taekwondo\ credit\ benefits\ program|providing\ taekwondo\ credit\ benefit|providing\ taekwondo\ credit\ benefits|providing\ taekwondo\ credit\ benefit\ program|providing\ taekwondo\ credit\ benefits\ program|featuring\ taekwondo\ credit\ benefit|featuring\ taekwondo\ credit\ benefits|featuring\ taekwondo\ credit\ benefit\ program|featuring\ taekwondo\ credit\ benefits\ program|taekwondo\ credit\ benefit\ \&\ rewards|taekwondo\ credit\ benefits\ \&\ rewards|taekwondo\ credit\ benefit\ \+\ rewards|taekwondo\ credit\ benefits\ \+\ rewards|taekwondo\ credit\ benefit\ \&\ savings|taekwondo\ credit\ benefits\ \&\ savings|taekwondo\ credit\ benefit\ \+\ savings|taekwondo\ credit\ benefits\ \+\ savings|taekwondo\ credit\ benefit\ \&\ discounts|taekwondo\ credit\ benefits\ \&\ discounts|taekwondo\ credit\ benefit\ \+\ discounts|taekwondo\ credit\ benefits\ \+\ discounts|‹taekwondo\ credit\ benefit›|‹taekwondo\ credit\ benefits›|„taekwondo\ credit\ benefit“|„taekwondo\ credit\ benefits“|〈taekwondo\ credit\ benefit〉|〈taekwondo\ credit\ benefits〉|​taekwondo\ credit\ benefit|​taekwondo\ credit\ benefits|taekwondo\ credit\ benefit​|taekwondo\ credit\ benefits​|⁠taekwondo\ credit\ benefit|⁠taekwondo\ credit\ benefits|taekwondo\ credit\ benefit⁠|taekwondo\ credit\ benefits⁠|﻿taekwondo\ credit\ benefit|﻿taekwondo\ credit\ benefits|taekwondo\ credit\ benefit﻿|taekwondo\ credit\ benefits﻿|great\ taekwondo\ credit\ benefit|great\ taekwondo\ credit\ benefits|great\ taekwondo\ credit\ benefit\ program|discounted\ taekwondo\ credit\ benefit|discounted\ taekwondo\ credit\ benefits|discounted\ taekwondo\ credit\ benefit\ program|employer\-paid\ taekwondo\ credit\ benefit|employer\-paid\ taekwondo\ credit\ benefits|employer\-paid\ taekwondo\ credit\ benefit\ program|company\-paid\ taekwondo\ credit\ benefit|company\-paid\ taekwondo\ credit\ benefits|company\-paid\ taekwondo\ credit\ benefit\ program|exclusive\ taekwondo\ credit\ benefit|exclusive\ taekwondo\ credit\ benefits|exclusive\ taekwondo\ credit\ benefit\ program|premium\ taekwondo\ credit\ benefit|premium\ taekwondo\ credit\ benefits|premium\ taekwondo\ credit\ benefit\ program|taekwondo\ credit\ benefit\ after\ probation|taekwondo\ credit\ benefits\ after\ probation|taekwondo\ credit\ benefit\ for\ part\-time\ employees|taekwondo\ credit\ benefits\ for\ part\-time\ employees|taekwondo\ credit\ benefit\ for\ full\-time\ employees|taekwondo\ credit\ benefits\ for\ full\-time\ employees|taekwondo\ credit\ benefit\?\?|taekwondo\ credit\ benefits\?\?|taekwondo\ credit\ benefits!\?|taekwondo\ credit\ benefit\ for\ customers|taekwondo\ credit\ benefits\ for\ customers|taekwondo\ credit\ benefit\ for\ clients|taekwondo\ credit\ benefits\ for\ clients|taekwondo\ credit\ benefits\ for\ members|taekwondo\ credit\ benefit\ for\ subscribers|taekwondo\ credit\ benefits\ for\ subscribers|taekwondo\ credit\ benefit\ for\ patrons|taekwondo\ credit\ benefits\ for\ patrons|taekwondo\ credit\ benefit\ for\ shoppers|taekwondo\ credit\ benefits\ for\ shoppers|taekwondo\ credit\ benefit\ for\ buyers|taekwondo\ credit\ benefits\ for\ buyers|taekwondo\ credit\ benefit\ for\ users|taekwondo\ credit\ benefits\ for\ users|taekwondo\ credit\ benefit\ studio|taekwondo\ credit\ benefits\ studio|taekwondo\ credit\ benefit\ gymnasium|taekwondo\ credit\ benefits\ gymnasium|taekwondo\ credit\ benefit\ courtyard|taekwondo\ credit\ benefits\ courtyard|taekwondo\ credit\ benefit\ garden|taekwondo\ credit\ benefits\ garden|taekwondo\ credit\ benefit\ rooftop|taekwondo\ credit\ benefits\ rooftop|taekwondo\ credit\ benefit\ clubhouse|taekwondo\ credit\ benefits\ clubhouse|taekwondo\ credit\ benefit\ lodge|taekwondo\ credit\ benefits\ lodge|taekwondo\ credit\ benefit\ resort|taekwondo\ credit\ benefits\ resort|taekwondo\ credit\ benefit\ \$5000|taekwondo\ credit\ benefits\ \$5000|taekwondo\ credit\ benefit\ worth\ \$5000|taekwondo\ credit\ benefits\ worth\ \$5000|taekwondo\ credit\ benefit\ up\ to\ \$5000|taekwondo\ credit\ benefits\ up\ to\ \$5000|taekwondo\ credit\ benefit\ \$925|taekwondo\ credit\ benefits\ \$925|taekwondo\ credit\ benefit\ \$975|taekwondo\ credit\ benefits\ \$975|taekwondo\ credit\ benefit\ per\ annum|taekwondo\ credit\ benefits\ per\ annum|taekwondo\ credit\ benefit\ each\ trimester|taekwondo\ credit\ benefits\ each\ trimester|taekwondo\ credit\ benefit\ per\ trimester|taekwondo\ credit\ benefits\ per\ trimester|taekwondo\ credit\ benefit\ every\ academic\ year|taekwondo\ credit\ benefits\ every\ academic\ year|taekwondo\ credit\ benefit\ each\ academic\ year|taekwondo\ credit\ benefits\ each\ academic\ year|claim\ taekwondo\ credit\ benefit|claim\ taekwondo\ credit\ benefits|redeem\ taekwondo\ credit\ benefit|redeem\ taekwondo\ credit\ benefits|unlock\ taekwondo\ credit\ benefit|unlock\ taekwondo\ credit\ benefits|access\ taekwondo\ credit\ benefit|access\ taekwondo\ credit\ benefits|explore\ taekwondo\ credit\ benefit|explore\ taekwondo\ credit\ benefits|discover\ taekwondo\ credit\ benefit|discover\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ \&\ bonuses|taekwondo\ credit\ benefits\ \&\ bonuses|taekwondo\ credit\ benefit\ \+\ bonuses|taekwondo\ credit\ benefits\ \+\ bonuses|taekwondo\ credit\ benefit\ \&\ offers|taekwondo\ credit\ benefits\ \&\ offers|taekwondo\ credit\ benefit\ \+\ offers|taekwondo\ credit\ benefits\ \+\ offers|taekwondo\ credit\ benefit\ \&\ deals|taekwondo\ credit\ benefits\ \&\ deals|taekwondo\ credit\ benefit\ \+\ deals|taekwondo\ credit\ benefits\ \+\ deals|《taekwondo\ credit\ benefit》|《taekwondo\ credit\ benefits》|「taekwondo\ credit\ benefit」|「taekwondo\ credit\ benefits」|【taekwondo\ credit\ benefit】|【taekwondo\ credit\ benefits】|taekwondo\ credit\ benefit%|taekwondo\ credit\ benefits%|amazing\ taekwondo\ credit\ benefit|amazing\ taekwondo\ credit\ benefits|amazing\ taekwondo\ credit\ benefit\ program|wonderful\ taekwondo\ credit\ benefit|wonderful\ taekwondo\ credit\ benefits|wonderful\ taekwondo\ credit\ benefit\ program|outstanding\ taekwondo\ credit\ benefit|outstanding\ taekwondo\ credit\ benefits|outstanding\ taekwondo\ credit\ benefit\ program|exceptional\ taekwondo\ credit\ benefit|exceptional\ taekwondo\ credit\ benefits|exceptional\ taekwondo\ credit\ benefit\ program|special\ taekwondo\ credit\ benefit|special\ taekwondo\ credit\ benefits|special\ taekwondo\ credit\ benefit\ program|unique\ taekwondo\ credit\ benefit|unique\ taekwondo\ credit\ benefits|unique\ taekwondo\ credit\ benefit\ program|\$200\ taekwondo\ credit\ benefit|\$200\ taekwondo\ credit\ benefits|\$500\ taekwondo\ credit\ benefit|\$500\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ up\ to\ \$500|taekwondo\ credit\ benefits\ up\ to\ \$500|taekwondo\ credit\ benefit\ on\ fridays|taekwondo\ credit\ benefits\ on\ fridays|taekwondo\ credit\ benefit\ on\ weekends|taekwondo\ credit\ benefits\ on\ weekends|taekwondo\ credit\ benefit\ every\ friday|taekwondo\ credit\ benefit\ each\ friday|taekwondo\ credit\ benefit\ for\ athletes|taekwondo\ credit\ benefits\ for\ athletes|taekwondo\ credit\ benefit\ for\ players|taekwondo\ credit\ benefits\ for\ players|taekwondo\ credit\ benefit\ for\ coaches|taekwondo\ credit\ benefits\ for\ coaches|taekwondo\ credit\ benefit\ for\ referees|taekwondo\ credit\ benefits\ for\ referees|taekwondo\ credit\ benefit\ for\ spectators|taekwondo\ credit\ benefits\ for\ spectators|taekwondo\ credit\ benefit\ for\ fans|taekwondo\ credit\ benefits\ for\ fans|taekwondo\ credit\ benefit\ for\ supporters|taekwondo\ credit\ benefits\ for\ supporters|taekwondo\ credit\ benefit\ field|taekwondo\ credit\ benefits\ field|taekwondo\ credit\ benefit\ court|taekwondo\ credit\ benefits\ court|taekwondo\ credit\ benefit\ pitch|taekwondo\ credit\ benefits\ pitch|taekwondo\ credit\ benefit\ rink|taekwondo\ credit\ benefits\ rink|taekwondo\ credit\ benefit\ pool|taekwondo\ credit\ benefits\ pool|taekwondo\ credit\ benefit\ track|taekwondo\ credit\ benefits\ track|taekwondo\ credit\ benefit\ trail|taekwondo\ credit\ benefits\ trail|taekwondo\ credit\ benefit\ beach|taekwondo\ credit\ benefits\ beach|taekwondo\ credit\ benefit\ \$5500|taekwondo\ credit\ benefits\ \$5500|taekwondo\ credit\ benefit\ worth\ \$5500|taekwondo\ credit\ benefits\ worth\ \$5500|taekwondo\ credit\ benefit\ up\ to\ \$5500|taekwondo\ credit\ benefits\ up\ to\ \$5500|taekwondo\ credit\ benefit\ \$1025|taekwondo\ credit\ benefits\ \$1025|taekwondo\ credit\ benefit\ \$1075|taekwondo\ credit\ benefits\ \$1075|taekwondo\ credit\ benefit\ each\ season|taekwondo\ credit\ benefits\ each\ season|taekwondo\ credit\ benefit\ per\ season|taekwondo\ credit\ benefits\ per\ season|taekwondo\ credit\ benefit\ every\ term|taekwondo\ credit\ benefits\ every\ term|taekwondo\ credit\ benefit\ each\ term|taekwondo\ credit\ benefits\ each\ term|taekwondo\ credit\ benefit\ per\ term|taekwondo\ credit\ benefits\ per\ term|join\ taekwondo\ credit\ benefit|join\ taekwondo\ credit\ benefits|try\ taekwondo\ credit\ benefit|try\ taekwondo\ credit\ benefits|book\ taekwondo\ credit\ benefit|book\ taekwondo\ credit\ benefits|reserve\ taekwondo\ credit\ benefit|reserve\ taekwondo\ credit\ benefits|schedule\ taekwondo\ credit\ benefit|schedule\ taekwondo\ credit\ benefits|attend\ taekwondo\ credit\ benefit|attend\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ \&\ prizes|taekwondo\ credit\ benefits\ \&\ prizes|taekwondo\ credit\ benefit\ \+\ prizes|taekwondo\ credit\ benefits\ \+\ prizes|taekwondo\ credit\ benefit\ \&\ gifts|taekwondo\ credit\ benefits\ \&\ gifts|taekwondo\ credit\ benefit\ \+\ gifts|taekwondo\ credit\ benefits\ \+\ gifts|taekwondo\ credit\ benefit\ \&\ treats|taekwondo\ credit\ benefits\ \&\ treats|taekwondo\ credit\ benefit\ \+\ treats|taekwondo\ credit\ benefits\ \+\ treats|〔taekwondo\ credit\ benefit〕|〔taekwondo\ credit\ benefits〕|『taekwondo\ credit\ benefit』|『taekwondo\ credit\ benefits』|taekwondo\ credit\ benefit_|taekwondo\ credit\ benefits_|taekwondo\ credit\ benefit>|taekwondo\ credit\ benefits>|our\ weekly\ taekwondo\ credit\ benefit|our\ weekly\ taekwondo\ credit\ benefits|our\ monthly\ taekwondo\ credit\ benefit|our\ monthly\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefits\ of\ \$75|weekly\ taekwondo\ credit\ benefits\ package|taekwondo\ credit\ benefit\ for\ casual\ staff|taekwondo\ credit\ benefits\ for\ casual\ staff|taekwondo\ credit\ benefit\ for\ agency\ staff|taekwondo\ credit\ benefits\ for\ agency\ staff|taekwondo\ credit\ benefit\ for\ associates|taekwondo\ credit\ benefits\ for\ associates|taekwondo\ credit\ benefit\ for\ consultants|taekwondo\ credit\ benefits\ for\ consultants|taekwondo\ credit\ benefit\ for\ bar\ staff|taekwondo\ credit\ benefits\ for\ bar\ staff|taekwondo\ credit\ benefit\ for\ leadership|taekwondo\ credit\ benefits\ for\ leadership|taekwondo\ credit\ benefit\ for\ supervisors|taekwondo\ credit\ benefits\ for\ supervisors|taekwondo\ credit\ benefit\ of\ 200\ dollars|taekwondo\ credit\ benefits\ of\ 200\ dollars|taekwondo\ credit\ benefit\ for\ employees\ only|taekwondo\ credit\ benefits\ for\ employees\ only|taekwondo\ credit\ benefit\ up\ to\ \$50|taekwondo\ credit\ benefits\ up\ to\ \$50|taekwondo\ credit\ benefit\ \$50|taekwondo\ credit\ benefits\ \$50|taekwondo\ credit\ benefit\ \-\ free|taekwondo\ credit\ benefits\ \-\ free|taekwondo\ credit\ benefit\ starting\ now|taekwondo\ credit\ benefits\ starting\ now|unlimited\ taekwondo\ credit\ benefit|unlimited\ taekwondo\ credit\ benefits|unlimited\ taekwondo\ credit\ benefit\ program|full\ taekwondo\ credit\ benefit|full\ taekwondo\ credit\ benefits|full\ taekwondo\ credit\ benefit\ program|comprehensive\ taekwondo\ credit\ benefit|comprehensive\ taekwondo\ credit\ benefits|comprehensive\ taekwondo\ credit\ benefit\ program|onsite\ taekwondo\ credit\ benefit|onsite\ taekwondo\ credit\ benefits|onsite\ taekwondo\ credit\ benefit\ program|on\-site\ taekwondo\ credit\ benefit|on\-site\ taekwondo\ credit\ benefits|on\-site\ taekwondo\ credit\ benefit\ program|taekwondo\ credit\ benefit\ programme|taekwondo\ credit\ benefits\ programme|taekwondo\ credit\ benefit\ programmes|taekwondo\ credit\ benefit\ \(annual\)|taekwondo\ credit\ benefits\ \(annual\)|taekwondo\ credit\ benefit\ covered|taekwondo\ credit\ benefits\ covered|taekwondo\ credit\ benefit\ upon\ joining|taekwondo\ credit\ benefits\ upon\ joining|taekwondo\ credit\ benefit\ on\ joining|taekwondo\ credit\ benefit\ when\ you\ join|taekwondo\ credit\ benefit\ program:|taekwondo\ credit\ benefit\ program\?|taekwondo\ credit\ benefits\ program:|\*\*taekwondo\ credit\ benefit\ program\*\*|\*taekwondo\ credit\ benefit\ program\*|taekwondo\ credit\ benefit\ deals|taekwondo\ credit\ benefit\ offers|taekwondo\ credit\ benefits\ deals|taekwondo\ credit\ benefits\ offers|taekwondo\ credit\ benefit\ included\?|taekwondo\ credit\ benefits\ included\?|taekwondo\ credit\ benefit\ guaranteed|taekwondo\ credit\ benefits\ guaranteed|taekwondo\ credit\ benefit\ on\ us|taekwondo\ credit\ benefits\ on\ us|taekwondo\ credit\ benefit\ too|taekwondo\ credit\ benefits\ too|taekwondo\ credit\ benefit\ in\ pay|taekwondo\ credit\ benefits\ in\ pay|taekwondo\ credit\ benefit\ \(level\ 2\)|taekwondo\ credit\ benefits\ \(level\ 2\)|taekwondo\ credit\ benefit\ level\ 2|taekwondo\ credit\ benefits\ level\ 2|taekwondo\ credit\ benefit\ \(level\ 3\)|taekwondo\ credit\ benefit\ level\ 3|taekwondo\ credit\ benefit\ \(optional\)|taekwondo\ credit\ benefits\ \(optional\)|taekwondo\ credit\ benefit\ \(voluntary\)|taekwondo\ credit\ benefits\ \(voluntary\)|taekwondo\ credit\ benefit\ \(elective\)|taekwondo\ credit\ benefits\ \(elective\)|taekwondo\ credit\ benefit\ \(extra\)|taekwondo\ credit\ benefits\ \(extra\)|taekwondo\ credit\ benefit\ \(bonus\)|taekwondo\ credit\ benefits\ \(bonus\)|taekwondo\ credit\ benefit\ \(additional\)|taekwondo\ credit\ benefits\ \(additional\)|taekwondo\ credit\ benefit\ \(available\)|taekwondo\ credit\ benefits\ \(available\)|taekwondo\ credit\ benefit\ \(offered\)|taekwondo\ credit\ benefits\ \(offered\)|taekwondo\ credit\ benefit\ \(provided\)|taekwondo\ credit\ benefits\ \(provided\)|taekwondo\ credit\ benefit\ \(complimentary\)|taekwondo\ credit\ benefits\ \(complimentary\)|taekwondo\ credit\ benefit\ \(free\ of\ charge\)|taekwondo\ credit\ benefits\ \(free\ of\ charge\)|taekwondo\ credit\ benefit\ \(at\ no\ cost\)|taekwondo\ credit\ benefits\ \(at\ no\ cost\)|taekwondo\ credit\ benefit\ \(where\ applicable\)|taekwondo\ credit\ benefits\ \(where\ applicable\)|taekwondo\ credit\ benefit\ \(subject\ to\ availability\)|taekwondo\ credit\ benefits\ \(subject\ to\ availability\)|taekwondo\ credit\ benefit\ \(terms\ apply\)|taekwondo\ credit\ benefits\ \(terms\ apply\)|taekwondo\ credit\ benefit\ optional|taekwondo\ credit\ benefits\ optional|optional\ taekwondo\ credit\ benefit|optional\ taekwondo\ credit\ benefits|taekwondo\ credit\ optional\ benefit|taekwondo\ credit\ optional\ benefits|taekwondo\ credit\ benefit\ as\ an\ extra|taekwondo\ credit\ benefits\ as\ an\ extra|taekwondo\ credit\ benefit\ as\ a\ bonus|taekwondo\ credit\ benefits\ as\ a\ bonus|taekwondo\ credit\ benefit\ where\ applicable|taekwondo\ credit\ benefits\ where\ applicable|taekwondo\ credit\ benefit\ subject\ to\ availability|taekwondo\ credit\ benefits\ subject\ to\ availability|taekwondo\ credit\ benefit\ terms\ apply|taekwondo\ credit\ benefits\ terms\ apply|taekwondo\ credit\ benefit\ at\ no\ extra\ cost|taekwondo\ credit\ benefits\ at\ no\ extra\ cost|taekwondo\ credit\ benefit\ free\ of\ charge|taekwondo\ credit\ benefits\ free\ of\ charge|taekwondo\ credit\ benefit\ at\ no\ charge|taekwondo\ credit\ benefits\ at\ no\ charge|taekwondo\ credit\ benefit\ as\ part\ of\ compensation|taekwondo\ credit\ benefits\ as\ part\ of\ compensation|taekwondo\ credit\ benefit\ available\ now|taekwondo\ credit\ benefits\ available\ now|taekwondo\ credit\ benefit\ to\ employees|taekwondo\ credit\ benefits\ to\ employees|taekwondo\ credit\ benefit\ offering|taekwondo\ credit\ benefits\ offering|taekwondo\ credit\ benefit\ as\ well|taekwondo\ credit\ benefits\ as\ well|taekwondo\ credit\ benefit\ daily|taekwondo\ credit\ benefits\ daily|taekwondo\ credit\ benefit\ at\ work|taekwondo\ credit\ benefits\ at\ work|taekwondo\ credit\ benefit\ on\ site|taekwondo\ credit\ benefits\ on\ site|taekwondo\ credit\ benefit\ program\ at\ work|taekwondo\ credit\ benefit\ program\ on\ site|taekwondo\ credit\ benefit—included|taekwondo\ credit\ benefits—included|taekwondo\ credit\ benefit\ \&\ program|taekwondo\ credit\ benefits\ \&\ program|taekwondo\ credit\ benefit\ \(no\ cost\)|taekwondo\ credit\ benefits\ \(no\ cost\)|taekwondo\ credit\ benefit\ for\ the\ season|taekwondo\ credit\ benefits\ for\ the\ season|taekwondo\ credit\ benefit\ annual|taekwondo\ credit\ benefits\ annual|eligible\ for\ taekwondo\ credit\ benefit|eligible\ for\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ eligible|taekwondo\ credit\ benefits\ eligible|free\ taekwondo\ credit\ benefit\ \(optional\)|free\ taekwondo\ credit\ benefits\ \(optional\)|taekwondo\ credit\ benefit\ \(perk\)|taekwondo\ credit\ benefits\ \(perk\)|taekwondo\ credit\ benefit\ \(yearly\)|taekwondo\ credit\ benefits\ \(yearly\)|taekwondo\ credit\ benefit\ \(seasonal\)|taekwondo\ credit\ benefits\ \(seasonal\)|taekwondo\ credit\ benefit\ \(unlimited\)|taekwondo\ credit\ benefits\ \(unlimited\)|taekwondo\ credit\ benefit\ \(for\ all\)|taekwondo\ credit\ benefits\ \(for\ all\)|taekwondo\ credit\ benefit\ \(season\)|taekwondo\ credit\ benefits\ \(season\)|taekwondo\ credit\ benefit\ for\ cousin|taekwondo\ credit\ benefits\ for\ cousin|taekwondo\ credit\ benefit\ for\ son|taekwondo\ credit\ benefits\ for\ son|taekwondo\ credit\ benefit\ for\ daughter|taekwondo\ credit\ benefits\ for\ daughter|taekwondo\ credit\ benefit\ for\ brother|taekwondo\ credit\ benefits\ for\ brother|taekwondo\ credit\ benefit\ for\ sister|taekwondo\ credit\ benefits\ for\ sister|taekwondo\ credit\ benefit\ for\ husband|taekwondo\ credit\ benefits\ for\ husband|taekwondo\ credit\ benefit\ for\ wife|taekwondo\ credit\ benefits\ for\ wife|taekwondo\ credit\ benefit\ for\ niece|taekwondo\ credit\ benefits\ for\ niece|taekwondo\ credit\ benefit\ for\ nephew|taekwondo\ credit\ benefits\ for\ nephew|taekwondo\ credit\ benefit\ for\ uncle|taekwondo\ credit\ benefits\ for\ uncle|taekwondo\ credit\ benefit\ for\ aunt|taekwondo\ credit\ benefits\ for\ aunt|taekwondo\ credit\ benefit\ for\ grandchild|taekwondo\ credit\ benefits\ for\ grandchild|taekwondo\ credit\ benefit\ for\ sibling|taekwondo\ credit\ benefits\ for\ sibling|taekwondo\ credit\ benefit\ for\ parent|taekwondo\ credit\ benefits\ for\ parent|taekwondo\ credit\ benefit\ for\ mother|taekwondo\ credit\ benefits\ for\ mother|taekwondo\ credit\ benefit\ for\ father|taekwondo\ credit\ benefits\ for\ father|taekwondo\ credit\ benefit\ for\ child|taekwondo\ credit\ benefits\ for\ child|taekwondo\ credit\ benefit\ for\ spouse|taekwondo\ credit\ benefits\ for\ spouse|taekwondo\ credit\ benefit\ for\ partner|taekwondo\ credit\ benefits\ for\ partner|taekwondo\ credit\ benefit\ for\ dependent|taekwondo\ credit\ benefits\ for\ dependent|taekwondo\ credit\ benefit\ for\ retiree|taekwondo\ credit\ benefits\ for\ retiree|taekwondo\ credit\ benefit\ for\ veteran|taekwondo\ credit\ benefits\ for\ veteran|taekwondo\ credit\ benefit\ for\ senior|taekwondo\ credit\ benefits\ for\ senior|taekwondo\ credit\ benefit\ for\ grandparent|taekwondo\ credit\ benefits\ for\ grandparent|taekwondo\ credit\ benefit\ for\ toddler|taekwondo\ credit\ benefits\ for\ toddler|taekwondo\ credit\ benefit\ for\ infant|taekwondo\ credit\ benefits\ for\ infant|taekwondo\ credit\ benefit\ for\ baby|taekwondo\ credit\ benefits\ for\ baby|taekwondo\ credit\ benefit\ for\ teen|taekwondo\ credit\ benefits\ for\ teen|taekwondo\ credit\ benefit\ for\ teenager|taekwondo\ credit\ benefits\ for\ teenager|taekwondo\ credit\ benefit\ for\ adult|taekwondo\ credit\ benefits\ for\ adult|taekwondo\ credit\ benefit\ for\ woman|taekwondo\ credit\ benefits\ for\ woman|taekwondo\ credit\ benefit\ for\ man|taekwondo\ credit\ benefits\ for\ man|taekwondo\ credit\ benefit\ for\ girl|taekwondo\ credit\ benefits\ for\ girl|taekwondo\ credit\ benefit\ for\ boy|taekwondo\ credit\ benefits\ for\ boy|taekwondo\ credit\ benefit\ for\ your\ family|taekwondo\ credit\ benefits\ for\ your\ family|taekwondo\ credit\ benefit\ for\ family|taekwondo\ credit\ benefits\ for\ family|taekwondo\ credit\ benefit\ for\ your\ friends|taekwondo\ credit\ benefits\ for\ your\ friends|taekwondo\ credit\ benefit\ program\ included|taekwondo\ credit\ benefits\ program\ included|taekwondo\ credit\ benefit\ package\ included|taekwondo\ credit\ benefits\ package\ included|taekwondo\ credit\ benefit\ plan\ included|taekwondo\ credit\ benefits\ plan\ included|taekwondo\ credit\ benefit\ for\ coworkers|taekwondo\ credit\ benefits\ for\ coworkers|taekwondo\ credit\ benefit\ for\ co\-workers|taekwondo\ credit\ benefits\ for\ co\-workers|taekwondo\ credit\ benefit\ for\ coworker|taekwondo\ credit\ benefits\ for\ coworker|taekwondo\ credit\ benefit\ tomorrow|taekwondo\ credit\ benefits\ tomorrow|taekwondo\ credit\ benefit\ forever|taekwondo\ credit\ benefits\ forever|taekwondo\ credit\ benefit\ plus|taekwondo\ credit\ benefits\ plus|taekwondo\ credit\ benefit\ tonight|taekwondo\ credit\ benefits\ tonight|taekwondo\ credit\ benefit\ always|taekwondo\ credit\ benefits\ always|taekwondo\ credit\ benefit\ gym|taekwondo\ credit\ benefits\ gym|taekwondo\ credit\ benefit\ \(gym\)|taekwondo\ credit\ benefits\ \(gym\)|taekwondo\ credit\ benefit\ for\ friend|taekwondo\ credit\ benefits\ for\ friend|taekwondo\ credit\ benefit\ for\ friends|taekwondo\ credit\ benefits\ for\ friends|taekwondo\ credit\ benefit\ for\ grandma|taekwondo\ credit\ benefits\ for\ grandma|taekwondo\ credit\ benefit\ for\ grandpa|taekwondo\ credit\ benefits\ for\ grandpa|taekwondo\ credit\ benefit\ for\ roommate|taekwondo\ credit\ benefits\ for\ roommate|taekwondo\ credit\ benefit\ for\ boyfriend|taekwondo\ credit\ benefits\ for\ boyfriend|taekwondo\ credit\ benefit\ for\ girlfriend|taekwondo\ credit\ benefits\ for\ girlfriend|taekwondo\ credit\ benefit\ of\ \$650|taekwondo\ credit\ benefits\ of\ \$650|taekwondo\ credit\ benefit\ worth\ \$650|taekwondo\ credit\ benefits\ worth\ \$650|taekwondo\ credit\ benefit\ up\ to\ \$650|taekwondo\ credit\ benefits\ up\ to\ \$650|taekwondo\ credit\ benefit\ \$650|taekwondo\ credit\ benefits\ \$650|taekwondo\ credit\ benefit\ of\ \$750|taekwondo\ credit\ benefits\ of\ \$750|taekwondo\ credit\ benefit\ worth\ \$750|taekwondo\ credit\ benefits\ worth\ \$750|taekwondo\ credit\ benefit\ up\ to\ \$750|taekwondo\ credit\ benefits\ up\ to\ \$750|taekwondo\ credit\ benefit\ \$750|taekwondo\ credit\ benefits\ \$750|taekwondo\ credit\ benefit\ of\ \$850|taekwondo\ credit\ benefits\ of\ \$850|taekwondo\ credit\ benefit\ worth\ \$850|taekwondo\ credit\ benefits\ worth\ \$850|taekwondo\ credit\ benefit\ up\ to\ \$850|taekwondo\ credit\ benefits\ up\ to\ \$850|taekwondo\ credit\ benefit\ \$850|taekwondo\ credit\ benefits\ \$850|taekwondo\ credit\ benefit\ \(pool\)|taekwondo\ credit\ benefits\ \(pool\)|taekwondo\ credit\ benefit\ \(court\)|taekwondo\ credit\ benefits\ \(court\)|taekwondo\ credit\ benefit\ \(field\)|taekwondo\ credit\ benefits\ \(field\)|taekwondo\ credit\ benefit\ \(track\)|taekwondo\ credit\ benefits\ \(track\)|taekwondo\ credit\ benefit\ \(rink\)|taekwondo\ credit\ benefits\ \(rink\)|taekwondo\ credit\ benefit\ \(studio\)|taekwondo\ credit\ benefits\ \(studio\)|taekwondo\ credit\ benefit"|taekwondo\ credit\ benefits"|taekwondo\ credit\ benefit'|taekwondo\ credit\ benefits'|taekwondo\ credit\ benefit\]|taekwondo\ credit\ benefits\]|taekwondo\ credit\ benefit\}|taekwondo\ credit\ benefits\}|taekwondo\ credit\ benefit”|taekwondo\ credit\ benefits”|taekwondo\ credit\ benefit’|taekwondo\ credit\ benefits’|taekwondo\ credit\ benefit»|taekwondo\ credit\ benefits»|employer\ taekwondo\ credit\ benefit|employer\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ paid|taekwondo\ credit\ benefits\ paid|taekwondo\ credit\ benefit\ quarterly|taekwondo\ credit\ benefits\ quarterly|taekwondo\ credit\ benefit\ 2x\ a\ month|taekwondo\ credit\ benefits\ 2x\ a\ month|taekwondo\ credit\ benefit\ 2x\ per\ month|taekwondo\ credit\ benefits\ 2x\ per\ month|taekwondo\ credit\ benefit\ 2x\ monthly|taekwondo\ credit\ benefits\ 2x\ monthly|\-\ taekwondo\ credit\ benefit|\-\ taekwondo\ credit\ benefits|•\ taekwondo\ credit\ benefit|•\ taekwondo\ credit\ benefits|·\ taekwondo\ credit\ benefit|·\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ —|taekwondo\ credit\ benefits\ —|taekwondo\ credit\ benefit\ •|taekwondo\ credit\ benefits\ •|taekwondo\ credit\ benefit\ \(sauna\)|taekwondo\ credit\ benefits\ \(sauna\)|taekwondo\ credit\ benefit\ \(spa\)|taekwondo\ credit\ benefits\ \(spa\)|taekwondo\ credit\ benefit\ sauna|taekwondo\ credit\ benefits\ sauna|taekwondo\ credit\ benefit\ spa|taekwondo\ credit\ benefits\ spa|taekwondo\ credit\ benefit\ for\ pets|taekwondo\ credit\ benefits\ for\ pets|taekwondo\ credit\ benefit\ for\ pet|taekwondo\ credit\ benefits\ for\ pet|taekwondo\ credit\ benefit\ plus\ perks|taekwondo\ credit\ benefits\ plus\ perks|taekwondo\ credit\ benefit\ plus\ benefits|taekwondo\ credit\ benefits\ plus\ benefits|taekwondo\ credit\ benefit\ plus\ extras|taekwondo\ credit\ benefits\ plus\ extras|taekwondo\ credit\ benefit\ plus\ rewards|taekwondo\ credit\ benefits\ plus\ rewards|taekwondo\ credit\ benefit\ plus\ bonuses|taekwondo\ credit\ benefits\ plus\ bonuses|taekwondo\ credit\ benefit\ of\ \$450|taekwondo\ credit\ benefits\ of\ \$450|taekwondo\ credit\ benefit\ worth\ \$450|taekwondo\ credit\ benefits\ worth\ \$450|taekwondo\ credit\ benefit\ up\ to\ \$450|taekwondo\ credit\ benefits\ up\ to\ \$450|taekwondo\ credit\ benefit\ \$450|taekwondo\ credit\ benefits\ \$450|taekwondo\ credit\ benefit\ of\ \$550|taekwondo\ credit\ benefits\ of\ \$550|taekwondo\ credit\ benefit\ worth\ \$550|taekwondo\ credit\ benefits\ worth\ \$550|taekwondo\ credit\ benefit\ up\ to\ \$550|taekwondo\ credit\ benefits\ up\ to\ \$550|taekwondo\ credit\ benefit\ \$550|taekwondo\ credit\ benefits\ \$550|taekwondo\ credit\ benefit\ of\ \$350|taekwondo\ credit\ benefits\ of\ \$350|taekwondo\ credit\ benefit\ worth\ \$350|taekwondo\ credit\ benefits\ worth\ \$350|taekwondo\ credit\ benefit\ up\ to\ \$350|taekwondo\ credit\ benefits\ up\ to\ \$350|taekwondo\ credit\ benefit\ \$350|taekwondo\ credit\ benefits\ \$350|\$350\ taekwondo\ credit\ benefit|\$350\ taekwondo\ credit\ benefits|up\ to\ \$350\ taekwondo\ credit\ benefit|up\ to\ \$350\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ of\ \$1050|taekwondo\ credit\ benefits\ of\ \$1050|taekwondo\ credit\ benefit\ worth\ \$1050|taekwondo\ credit\ benefits\ worth\ \$1050|taekwondo\ credit\ benefit\ up\ to\ \$1050|taekwondo\ credit\ benefits\ up\ to\ \$1050|taekwondo\ credit\ benefit\ \$1050|taekwondo\ credit\ benefits\ \$1050|\$1050\ taekwondo\ credit\ benefit|\$1050\ taekwondo\ credit\ benefits|up\ to\ \$1050\ taekwondo\ credit\ benefit|up\ to\ \$1050\ taekwondo\ credit\ benefits|taekwondo\ credit\ benefit\ for\ dogs|taekwondo\ credit\ benefits\ for\ dogs|taekwondo\ credit\ benefit\ for\ cats|taekwondo\ credit\ benefits\ for\ cats|taekwondo\ credit\ benefit\ for\ pet\ owners|taekwondo\ credit\ benefits\ for\ pet\ owners|taekwondo\ credit\ benefit\ \(dogs\)|taekwondo\ credit\ benefits\ \(dogs\)|taekwondo\ credit\ benefit\ \(cats\)|taekwondo\ credit\ benefits\ \(cats\)|taekwondo\ credit\ benefit\ 3x\ a\ month|taekwondo\ credit\ benefits\ 3x\ a\ month|taekwondo\ credit\ benefit\ 3x\ per\ month|taekwondo\ credit\ benefits\ 3x\ per\ month|taekwondo\ credit\ benefit\ 3x\ monthly|taekwondo\ credit\ benefits\ 3x\ monthly|taekwondo\ credit\ benefit\ twice\ per\ month|taekwondo\ credit\ benefits\ twice\ per\ month|taekwondo\ credit\ benefit\ once\ per\ month|taekwondo\ credit\ benefits\ once\ per\ month|taekwondo\ credit\ benefit\ for\ teams|taekwondo\ credit\ benefits\ for\ teams|taekwondo\ credit\ benefit\ for\ the\ teams|taekwondo\ credit\ benefits\ for\ the\ teams|taekwondo\ credit\ benefit\ payment|taekwondo\ credit\ benefits\ payment|taekwondo\ credit\ benefit\ payments|taekwondo\ credit\ benefits\ payments|taekwondo\ credit\ benefit\ contribution|taekwondo\ credit\ benefits\ contribution|taekwondo\ credit\ benefit\ contributions|taekwondo\ credit\ benefits\ contributions|taekwondo\ credit\ benefit\ program\ \$400|taekwondo\ credit\ benefits\ program\ \$400|taekwondo\ credit\ benefit\ package\ \$400|taekwondo\ credit\ benefits\ package\ \$400|taekwondo\ credit\ benefit\ plan\ \$400|taekwondo\ credit\ benefits\ plan\ \$400|taekwondo\ credit\ benefit\ program\ worth\ \$400|taekwondo\ credit\ benefits\ program\ worth\ \$400|taekwondo\ credit\ benefit\ package\ worth\ \$400|taekwondo\ credit\ benefits\ package\ worth\ \$400|free\ taekwondo\ credit\ benefit\ \$400|free\ taekwondo\ credit\ benefits\ \$400|taekwondo\ credit\ benefit\ for\ staff\?|taekwondo\ credit\ benefits\ for\ staff\?|taekwondo\ credit\ benefit\ for\ employees\?|taekwondo\ credit\ benefits\ for\ employees\?|taekwondo\ credit\ benefit\ for\ staff:|taekwondo\ credit\ benefits\ for\ staff:|taekwondo\ credit\ benefit\ for\ employees:|taekwondo\ credit\ benefits\ for\ employees:|taekwondo\ credit\ benefit\ for\ team\?|taekwondo\ credit\ benefits\ for\ team\?|taekwondo\ credit\ benefit\ for\ teams\?|taekwondo\ credit\ benefits\ for\ teams\?|taekwondo\ credit\ benefits\ for\ directors|taekwondo\ credit\ benefits\ on\ joining|the\ taekwondo\ credit\ benefits\ for\ employees|taekwondo\ credit\ benefits\ package\ provided|taekwondo\ credit\ benefits\ for\ gig\ workers|taekwondo\ credit\ benefits\ worth\ \$200|taekwondo\ credit\ benefits\ program\ on\ site|taekwondo\ credit\ benefit\ \$250|taekwondo\ credit\ benefit\ for\ ferrets|taekwondo\ credit\ benefits\ for\ ferrets|taekwondo\ credit\ benefit\ administration|taekwondo\ credit\ benefits\ administration|taekwondo\ credit\ benefit\ provided\ monthly|taekwondo\ credit\ benefits\ provided\ monthly|taekwondo\ credit\ benefits\ for\ nurses|taekwondo\ credit\ benefits\ for\ drivers|taekwondo\ credit\ benefit\ for\ all\ nurses|taekwondo\ credit\ benefits\ for\ all\ nurses|taekwondo\ credit\ benefit\ of\ \$12345|taekwondo\ credit\ benefits\ of\ \$12345|taekwondo\ credit\ benefit\ worth\ \$12345|taekwondo\ credit\ benefits\ worth\ \$12345|taekwondo\ credit\ benefit\ up\ to\ \$12345|taekwondo\ credit\ benefits\ up\ to\ \$12345|taekwondo\ credit\ benefit\ \$12345|taekwondo\ credit\ benefits\ \$12345|\$12345\ taekwondo\ credit\ benefit|\$12345\ taekwondo\ credit\ benefits|up\ to\ \$12345\ taekwondo\ credit\ benefit|up\ to\ \$12345\ taekwondo\ credit\ benefits|a\ taekwondo\-credit\-benefits|a\ taekwondo\-credit\-benefit\ program|a\ taekwondo\-credit\-benefits\ program|a\ taekwondo\-credit\-benefit\ plan|a\ taekwondo\-credit\-benefits\ plan|a\ taekwondo\-credit\-benefit\ package|a\ taekwondo\-credit\-benefits\ package|the\ taekwondo\-credit\-benefit\ program|the\ taekwondo\-credit\-benefits\ program|the\ taekwondo\-credit\-benefit\ plan|the\ taekwondo\-credit\-benefits\ plan|the\ taekwondo\-credit\-benefit\ package|the\ taekwondo\-credit\-benefits\ package|complimentary\ taekwondo\ credit\ benefit\ for\ volunteers|complimentary\ taekwondo\ credit\ benefits\ for\ volunteers|complimentary\ taekwondo\ credit\ benefit\ for\ dependents|complimentary\ taekwondo\ credit\ benefits\ for\ dependents|complimentary\ taekwondo\ credit\ benefit\ for\ staff|complimentary\ taekwondo\ credit\ benefits\ for\ staff|complimentary\ taekwondo\ credit\ benefit\ for\ employees|complimentary\ taekwondo\ credit\ benefits\ for\ employees|complimentary\ taekwondo\-credit\-benefit|complimentary\ taekwondo\-credit\-benefits|yearly\ taekwondo\ credit\ benefit\ for\ volunteers|yearly\ taekwondo\ credit\ benefits\ for\ volunteers|yearly\ taekwondo\ credit\ benefit\ for\ dependents|yearly\ taekwondo\ credit\ benefits\ for\ dependents|yearly\ taekwondo\ credit\ benefit\ for\ staff|yearly\ taekwondo\ credit\ benefits\ for\ staff|yearly\ taekwondo\ credit\ benefit\ for\ employees|yearly\ taekwondo\ credit\ benefits\ for\ employees|yearly\ taekwondo\-credit\-benefit|yearly\ taekwondo\-credit\-benefits|taekwondo\ credit\ benefit\ for\ all\ volunteers|taekwondo\ credit\ benefits\ for\ all\ volunteers|taekwondo\ credit\ benefit\ for\ all\ dependents|taekwondo\ credit\ benefits\ for\ all\ dependents|taekwondo\ credit\ benefit\ program\ for\ volunteers|taekwondo\ credit\ benefits\ program\ for\ volunteers|taekwondo\ credit\ benefit\ program\ for\ dependents|taekwondo\ credit\ benefits\ program\ for\ dependents|taekwondo\ credit\ benefit\ plan\ for\ volunteers|taekwondo\ credit\ benefits\ plan\ for\ volunteers|taekwondo\ credit\ benefit\ plan\ for\ dependents|taekwondo\ credit\ benefits\ plan\ for\ dependents|the\ taekwondo\ credit\-benefit|free\ taekwondo\-credit\-benefit|free\ taekwondo\-credit\-benefits|monthly\ taekwondo\-credit\-benefit|monthly\ taekwondo\-credit\-benefits|our\ taekwondo\-credit\-benefit|our\ taekwondo\-credit\-benefits|your\ taekwondo\-credit\-benefit|your\ taekwondo\-credit\-benefits|with\ taekwondo\-credit\-benefit|with\ taekwondo\-credit\-benefits|includes\ taekwondo\-credit\-benefit|includes\ taekwondo\-credit\-benefits|includes\ a\ taekwondo\-credit\-benefit|includes\ a\ taekwondo\-credit\-benefits|includes\ the\ taekwondo\-credit\-benefit|includes\ the\ taekwondo\-credit\-benefits|with\ a\ taekwondo\-credit\-benefit|with\ a\ taekwondo\-credit\-benefits|with\ the\ taekwondo\-credit\-benefit|with\ the\ taekwondo\-credit\-benefits|free\ taekwondo\ credit\-benefit|free\ taekwondo\ credit\-benefits|monthly\ taekwondo\ credit\-benefit|monthly\ taekwondo\ credit\-benefits|our\ taekwondo\ credit\-benefit|our\ taekwondo\ credit\-benefits|taekwondo\-credit\-benefit\ program|taekwondo\-credit\-benefits\ program|free\ taekwondo\-credit\-benefit\ program|monthly\ taekwondo\-credit\-benefit\ program|taekwondo\-credit\-benefit\ plan|taekwondo\-credit\-benefits\ plan|free\ taekwondo\-credit\-benefit\ plan|monthly\ taekwondo\-credit\-benefit\ plan|taekwondo\-credit\-benefit\ package|taekwondo\-credit\-benefits\ package|free\ taekwondo\-credit\-benefit\ package|monthly\ taekwondo\-credit\-benefit\ package|\(taekwondo\-credit\-benefit\)|\(taekwondo\-credit\-benefits\)|\(taekwondo\ credit\ benefits\)|\(taekwondo\-credit\ benefit\)|\(taekwondo\-credit\ benefits\)|taekwondo\-credit\-benefit\.\.\.|taekwondo\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
