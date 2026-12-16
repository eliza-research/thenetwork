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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ program|kizomba\ ticket\ provided\ benefit|kizomba\ ticket\ allowance\ benefit|kizomba\ ticket\ stipend\ benefit|kizomba\ ticket\ coverage\ benefit|kizomba\ ticket\ perk\ benefit\ program|kizomba\ ticket\ access\ benefit\ program|kizomba\ ticket\ benefit\ provided|employee\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ program\ provided|kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ included|kizomba\ ticket\ benefit\ package|includes\ kizomba\ ticket\ benefit|free\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\-program|kizomba\-ticket\ benefit\-program|kizomba\ ticket\ benefit\ plan|kizomba\ ticket\ benefit\ offered|kizomba\ ticket\ benefits\ program|kizomba\ ticket\-benefit|kizomba\-ticket\ benefit|kizomba\-ticket\-benefit|kizomba\ ticket\-benefit\ program|kizomba\ ticket\ benefits\ package|employee\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefits\ included|kizomba\-ticket\ benefits|kizomba\ ticket\ benefits\ plan|kizomba\ ticket\ benefits\ offered|includes\ kizomba\ ticket\ benefits|free\ kizomba\ ticket\ benefits|a\ kizomba\ ticket\ benefit|the\ kizomba\ ticket\ benefit|\(kizomba\ ticket\ benefit\)|kizomba\ ticket\ benefit\?|kizomba\ ticket\ benefit:|kizomba\ ticket\ benefits\ program\ provided|kizomba–ticket\ benefit|a\ kizomba\ ticket\ benefits|the\ kizomba\ ticket\ benefits|free\ kizomba\ ticket\ benefits\ program|includes\ kizomba\ ticket\ benefit\ program|free\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ available|kizomba\ ticket\ benefits\ available|employee\ kizomba\ ticket\ benefits\ program|our\ kizomba\ ticket\ benefit|with\ kizomba\ ticket\ benefit|kizomba\ ticket–benefit|kizomba\ ticket\ benefit\ for\ employees|kizomba\ ticket\ benefits\ for\ employees|kizomba\ ticket\ benefit\ for\ all\ employees|kizomba\ ticket\ benefit\ for\ staff|kizomba\ ticket\ benefits\ for\ staff|kizomba\ ticket\ benefit\ for\ all\ staff|kizomba\ ticket\ benefits\ for\ all\ staff|kizomba—ticket\ benefit|kizomba\ ticket—benefit|kizomba—ticket\ benefits|kizomba\ ticket—benefits|kizomba–ticket\ benefits|kizomba\ ticket–benefits|kizomba\ ticket\-benefits|kizomba\-ticket\-benefits|kizomba\ ticket\-benefits\ program|kizomba\-ticket\ benefits\ program|kizomba\ ticket\ benefits\ for\ all\ employees|kizomba\-ticket\ benefit\ program|kizomba\-ticket\ benefit\ plan|kizomba\-ticket\ benefits\ plan|kizomba\ ticket\ benefit\ programs|kizomba\ ticket\ benefits\ programs|kizomba\ ticket\ benefits\-program|kizomba–ticket\ benefit\ program|kizomba—ticket\ benefit\ program|a\ kizomba\ ticket\ benefit\ program|the\ kizomba\ ticket\ benefit\ program|a\ kizomba\ ticket\ benefits\ program|kizomba–ticket–benefit|kizomba–ticket–benefits|kizomba—ticket—benefit|kizomba\ ticket\ benefit\ for\ team|kizomba\ ticket\ benefits\ for\ team|kizomba\ ticket\ benefit\ for\ the\ team|kizomba\ ticket\ benefits\ for\ the\ team|including\ kizomba\ ticket\ benefit|including\ kizomba\ ticket\ benefits|includes\ a\ kizomba\ ticket\ benefit|includes\ the\ kizomba\ ticket\ benefit|including\ a\ kizomba\ ticket\ benefit|including\ the\ kizomba\ ticket\ benefit|your\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ packages|kizomba\ ticket\ benefit\ plans|kizomba\ ticket\ benefits\ packages|kizomba\ ticket\ benefits\ plans|kizomba\ ticket\ benefit\ for\ everyone|kizomba\ ticket\ benefits\ for\ everyone|kizomba\ ticket\ benefit\ for\ members|kizomba\ ticket\ benefit\ for\ workers|kizomba—ticket—benefits|kizomba\ ticket\ benefit\ for\ team\ members|kizomba\ ticket\ benefits\ for\ team\ members|kizomba\ ticket\ benefit\ for\ colleagues|kizomba\ ticket\ benefits\ for\ colleagues|kizomba\ ticket\ benefit\ for\ teammates|kizomba\ ticket\ benefits\ for\ teammates|kizomba\ ticket\ benefits\ for\ workers|kizomba\ ticket\ benefit\ for\ all\ workers|kizomba\ ticket\ benefit\ for\ personnel|kizomba\ ticket\ benefits\ for\ personnel|kizomba\ ticket\ benefits\ for\ all\ workers|kizomba\ ticket\ benefit\ for\ all\ teammates|kizomba\ ticket\ benefit\ for\ all\ personnel|kizomba\ ticket\ benefits\ for\ all\ members|kizomba\ ticket\ benefit\ for\ all\ members|kizomba\ ticket\ benefit\ program\ for\ employees|kizomba\ ticket\ benefits\ program\ for\ employees|kizomba\ ticket\ benefit\ plan\ for\ staff|kizomba\ ticket\ benefits\ plan\ for\ staff|kizomba\ ticket\ benefit\ program\ for\ staff|kizomba\ ticket\ benefit\ plan\ for\ employees|kizomba\ ticket\ benefits\ program\ for\ staff|kizomba\ ticket\ benefits\ plan\ for\ employees|kizomba\ ticket\ benefit\ for\ our\ staff|kizomba\ ticket\ benefits\ for\ our\ staff|kizomba\ ticket\ benefit\ for\ our\ team|kizomba\ ticket\ benefits\ for\ our\ team|kizomba\ ticket\ benefit\ for\ our\ employees|employee\ kizomba\ ticket\ benefit\ program|employee\ kizomba\ ticket\ benefit\ plan|employees\ kizomba\ ticket\ benefit\ program|staff\ kizomba\ ticket\ benefit\ program|monthly\ kizomba\ ticket\ benefit|monthly\ kizomba\ ticket\ benefits|monthly\ kizomba\ ticket\ benefit\ program|monthly\ kizomba\ ticket\ benefits\ program|monthly\ kizomba\ ticket\ benefit\ plan|monthly\ kizomba\ ticket\ benefits\ plan|free\ kizomba\ ticket\ benefit\ plan|free\ kizomba\ ticket\ benefits\ plan|kizomba\ ticket\ benefit\ plan\ provided|kizomba\ ticket\ benefits\ plan\ provided|kizomba\ ticket\ benefit\ package\ provided|our\ kizomba\ ticket\ benefits|kizomba\-ticket\ benefit\ for\ staff|kizomba\-ticket\ benefits\ for\ staff|kizomba\-ticket\ benefit\ for\ employees|kizomba\-ticket\ benefit\ for\ team|kizomba\-ticket\ benefit\ for\ all\ employees|kizomba\-ticket\ benefit\ for\ all\ staff|kizomba\ ticket\ benefit\ for\ contractors|kizomba\ ticket\ benefits\ for\ contractors|kizomba\ ticket\ benefit\ scheme|kizomba\ ticket\ benefits\ scheme|a\ kizomba\-ticket\-benefit|a\ kizomba\-ticket\ benefit|a\ kizomba\ ticket\-benefit|the\ kizomba\-ticket\-benefit|the\ kizomba\-ticket\ benefits|the\ kizomba\ ticket\-benefits|the\ kizomba\-ticket\-benefits|kizomba\-ticket\ benefits\ programs|kizomba\-ticket\-benefits\ programs|kizomba\ ticket\-benefits\ programs|annual\ kizomba\ ticket\ benefit|annual\ kizomba\ ticket\ benefits|annual\ kizomba\ ticket\ benefit\ program|annual\ kizomba\ ticket\ benefit\ plan|kizomba\ ticket\ benefit\ for\ interns|kizomba\ ticket\ benefits\ for\ interns|kizomba\ ticket\ benefit\ program\ for\ interns|generous\ kizomba\ ticket\ benefit|generous\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ for\ you|kizomba\ ticket\ benefits\ for\ you|with\ a\ kizomba\ ticket\ benefit|with\ a\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ program\ for\ team|kizomba\ ticket\ benefits\ program\ for\ team|kizomba\ ticket\ benefit\ plan\ for\ team|kizomba\ ticket\ benefits\ plan\ for\ team|kizomba\ ticket\ benefit\ program\ for\ the\ team|kizomba\ ticket\ benefit\ plan\ for\ the\ team|kizomba\ ticket\ benefit\ program\ for\ our\ team|kizomba\ ticket\ benefit\ plan\ for\ our\ team|kizomba\ ticket\ benefit\ package\ for\ team|kizomba\ ticket\ benefits\ package\ for\ team|kizomba\ ticket\ benefit\ programs\ for\ team|kizomba\ ticket\ benefit\ plans\ for\ team|kizomba\ ticket\ benefit\ for\ new\ hires|kizomba\ ticket\ benefits\ for\ new\ hires|kizomba\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kizomba\ ticket\ benefit|quarterly\ kizomba\ ticket\ benefits|quarterly\ kizomba\ ticket\ benefit\ program|quarterly\ kizomba\ ticket\ benefit\ plan|kizomba\ tickets\ benefit|kizomba\ tickets\ benefits|kizomba\ ticket\ benefit\ monthly|kizomba\ ticket\ benefits\ monthly|wellness\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\.\.\.|kizomba\ ticket\ benefit\ program\ for\ all\ employees|kizomba\ ticket\ benefit\ plan\ for\ all\ staff|kizomba\ ticket\ benefit\ package\ for\ employees|kizomba\ ticket\ benefit\ program\ for\ contractors|kizomba\ ticket\ benefit\ scheme\ for\ employees|kizomba\ ticket\ benefit\ for\ all\ team\ members|kizomba\ ticket\ benefit\ available\ for\ employees|kizomba\ ticket\ benefit\ included\ for\ staff|kizomba\ ticket\ benefit\ stipend|kizomba\ ticket\ benefit\ of\ \$100|kizomba\ ticket\ benefits\ program\ for\ all\ employees|kizomba\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kizomba\ ticket\ benefit|free\ monthly\ kizomba\ ticket\ benefits|monthly\ free\ kizomba\ ticket\ benefit|free\ weekly\ kizomba\ ticket\ benefit|free\ annual\ kizomba\ ticket\ benefit|free\ quarterly\ kizomba\ ticket\ benefit|weekly\ kizomba\ ticket\ benefit|weekly\ kizomba\ ticket\ benefits|daily\ kizomba\ ticket\ benefit|daily\ kizomba\ ticket\ benefits|generous\ kizomba\ ticket\ benefit\ program|generous\ kizomba\ ticket\ benefits\ program|generous\ kizomba\ ticket\ benefit\ plan|generous\ kizomba\ ticket\ benefit\ package|monthly\ kizomba\ ticket\ benefit\ package|monthly\ kizomba\ ticket\ benefits\ package|annual\ kizomba\ ticket\ benefit\ package|quarterly\ kizomba\ ticket\ benefit\ package|weekly\ kizomba\ ticket\ benefit\ package|monthly\ kizomba\ ticket\ stipend\ benefit|kizomba\ ticket\ benefit\ entitlement|kizomba\ ticket\ benefits\ entitlement|kizomba\ ticket\ benefit\ offer|kizomba\ ticket\ benefits\ offer|kizomba\ ticket\ benefit\ perk|kizomba\ ticket\ benefits\ perk|kizomba\ ticket\ benefit\ available\ for\ staff|kizomba\ ticket\ benefit\ \(included\)|kizomba\ ticket\ benefits\ \(included\)|free\ kizomba\ ticket\ benefit\ for\ staff|free\ kizomba\ ticket\ benefits\ for\ staff|free\ kizomba\ ticket\ benefit\ for\ employees|free\ kizomba\ ticket\ benefits\ for\ employees|free\ kizomba\ ticket\ benefit\ for\ team|free\ kizomba\ ticket\ benefit\ for\ all\ staff|free\ kizomba\ ticket\ benefit\ for\ our\ staff|free\ kizomba\ ticket\ benefit\ for\ our\ team|our\ kizomba\ ticket\ benefit\ program|our\ kizomba\ ticket\ benefits\ program|our\ kizomba\ ticket\ benefit\ plan|our\ kizomba\ ticket\ benefits\ plan|our\ kizomba\ ticket\ benefit\ package|our\ kizomba\ ticket\ benefits\ package|your\ kizomba\ ticket\ benefit\ program|your\ kizomba\ ticket\ benefit\ plan|kizomba\ ticket\ benefit\ for\ remote\ staff|kizomba\ ticket\ benefits\ for\ remote\ staff|kizomba\ ticket\ benefit\ for\ remote\ employees|kizomba\ ticket\ benefits\ for\ remote\ employees|kizomba\ ticket\ benefit\ for\ remote\ team|kizomba\ ticket\ benefit\ for\ remote\ workers|kizomba\ ticket\ benefit\ for\ remote\ team\ members|remote\ kizomba\ ticket\ benefit|remote\ kizomba\ ticket\ benefits|remote\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ for\ hybrid\ staff|kizomba\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ for\ on\-site\ staff|staff\ kizomba\ ticket\ benefit|staff\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ schemes|kizomba\ ticket\ benefits\ schemes|kizomba\ ticket\ benefit\ of\ \$50|kizomba\ ticket\ benefits\ of\ \$50|kizomba\ ticket\ benefit\ of\ \$25|kizomba\ ticket\ benefit\ of\ \$200|monthly\ free\ kizomba\ ticket\ benefits|free\ monthly\ kizomba\ ticket\ benefit\ program|with\ kizomba\ ticket\ benefits|with\ the\ kizomba\ ticket\ benefit|with\ the\ kizomba\ ticket\ benefits|our\ kizomba\ ticket\ benefit\ for\ staff|our\ kizomba\ ticket\ benefits\ for\ staff|our\ kizomba\ ticket\ benefit\ for\ employees|our\ kizomba\ ticket\ benefit\ for\ team|your\ kizomba\ ticket\ benefit\ for\ staff|kizomba\ ticket\ benefits\ provided|kizomba\ ticket\ benefit\ provided\ for\ staff|weekly\ kizomba\ ticket\ benefit\ program|weekly\ kizomba\ ticket\ benefits\ program|weekly\ kizomba\ ticket\ benefit\ plan|daily\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ for\ part\-timers|kizomba\ ticket\ benefits\ for\ part\-timers|kizomba\ ticket\ benefit\ for\ part\-time\ staff|kizomba\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kizomba\ ticket\ benefit|complimentary\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ for\ vendors|kizomba\ ticket\ benefits\ for\ vendors|kizomba\ ticket\ benefit\ onsite|kizomba\ ticket\ benefits\ onsite|kizomba\ ticket\ benefit\ on\-site|kizomba\ ticket\ benefit\ for\ seasonal\ staff|kizomba\ ticket\ benefits\ for\ seasonal\ staff|kizomba\ ticket\ benefit\ for\ temporary\ staff|kizomba\ ticket\ benefits\ for\ temporary\ staff|kizomba\ ticket\ benefit\ for\ contract\ staff|kizomba\ ticket\ benefits\ for\ contract\ staff|kizomba\ ticket\ benefits\ for\ on\-site\ staff|kizomba\ ticket\ benefits\ for\ on\-site\ employees|kizomba\ ticket\ benefits\ for\ hybrid\ staff|kizomba\ ticket\ benefits\ for\ hybrid\ employees|kizomba\ ticket\ benefit\ for\ hybrid\ team|kizomba\ ticket\ benefits\ for\ hybrid\ team|kizomba\ ticket\ benefits\ for\ remote\ workers|kizomba\ ticket\ benefit\ for\ on\-site\ team|kizomba\ ticket\ benefits\ for\ on\-site\ team|kizomba\ ticket\ benefit\ for\ on\-site\ workers|kizomba\ ticket\ benefits\ for\ on\-site\ workers|kizomba\ ticket\ benefit\ included\ for\ everyone|kizomba\ ticket\ benefits\ included\ for\ everyone|kizomba\ ticket\ benefit\ \(free\)|kizomba\ ticket\ benefits\ \(free\)|kizomba\ ticket\ benefit\ for\ seasonal\ employees|kizomba\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kizomba\ ticket\ benefit|temporary\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ for\ seasonal\ workers|kizomba\ ticket\ benefits\ for\ seasonal\ workers|kizomba\ ticket\ benefit\ for\ contract\ workers|kizomba\ ticket\ benefits\ for\ contract\ workers|kizomba\ ticket\ benefit\ for\ hybrid\ workers|kizomba\ ticket\ benefits\ for\ hybrid\ workers|kizomba\ ticket\ benefit\ options|kizomba\ ticket\ benefits\ options|kizomba\ ticket\ benefit\ option|kizomba\ ticket\ benefit\ for\ volunteers|kizomba\ ticket\ benefits\ for\ volunteers|kizomba\ ticket\ benefits\?|kizomba\ ticket\ benefits:|kizomba\ ticket\ benefits\.|kizomba\ ticket\ benefits!|kizomba\ ticket\ benefits\)|kizomba\ ticket\ benefit\ included\ for\ all|employees\ kizomba\ ticket\ benefit|employees\ kizomba\ ticket\ benefits|a\ kizomba\ ticket\ benefit\ for\ employees|a\ kizomba\ ticket\ benefit\ for\ staff|the\ kizomba\ ticket\ benefit\ for\ employees|the\ kizomba\ ticket\ benefit\ for\ staff|kizomba\ ticket\ benefit\ for\ the\ whole\ team|kizomba\ ticket\ benefits\ for\ the\ whole\ team|kizomba\ ticket\ benefit\ for\ everybody|kizomba\ ticket\ benefits\ for\ everybody|paid\ kizomba\ ticket\ benefit|paid\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ reimbursement|kizomba\ ticket\ benefits\ reimbursement|kizomba\ ticket\ benefit\ for\ new\ staff|kizomba\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kizomba\ ticket\ benefit|includes\ generous\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ for\ new\ employees|kizomba\ ticket\ benefits\ for\ new\ employees|kizomba\ ticket\ benefit\ for\ all|kizomba\ ticket\ benefits\ for\ all|kizomba\ ticket\ benefit\ for\ the\ staff|kizomba\ ticket\ benefits\ for\ the\ staff|kizomba\ ticket\ benefit\ for\ the\ employees|kizomba\ ticket\ benefits\ for\ the\ employees|kizomba\ ticket\ benefit\ for\ people|kizomba\ ticket\ benefits\ for\ people|kizomba\ ticket\ benefit\ for\ the\ office|kizomba\ ticket\ benefits\ for\ the\ office|offers\ kizomba\ ticket\ benefit|offers\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ at\ no\ cost|kizomba\ ticket\ benefits\ at\ no\ cost|kizomba\ ticket\ benefit\ annually|kizomba\ ticket\ benefits\ annually|kizomba\ ticket\ benefit\ yearly|kizomba\ ticket\ benefits\ yearly|kizomba\ ticket\ benefit\ for\ staff\ members|kizomba\ ticket\ benefits\ for\ staff\ members|kizomba\ ticket\ benefit\ of\ \$75|kizomba\ ticket\ benefit\ of\ \$150|kizomba\ ticket\ benefit\ of\ \$1000|yearly\ kizomba\ ticket\ benefit|yearly\ kizomba\ ticket\ benefits|we\ offer\ a\ kizomba\ ticket\ benefit|we\ offer\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ applies|kizomba\ ticket\ benefits\ apply|kizomba\ ticket\ benefit\ eligibility|kizomba\ ticket\ benefits\ eligibility|kizomba\ ticket\ benefit\ for\ freelancers|kizomba\ ticket\ benefits\ for\ freelancers|kizomba\ ticket\ benefit\ for\ gig\ workers|kizomba\ ticket\ benefit\ for\ shift\ workers|kizomba\ ticket\ benefit\ for\ night\ staff|kizomba\ ticket\ benefit\ for\ weekend\ staff|kizomba\ ticket\ benefit\ for\ hourly\ staff|kizomba\ ticket\ benefit\ for\ managers|kizomba\ ticket\ benefit\ for\ directors|kizomba\ ticket\ benefit\ for\ drivers|kizomba\ ticket\ benefit\ for\ nurses|kizomba\ ticket\ benefit\ for\ trainees|kizomba\ ticket\ benefit\ for\ part\-time\ workers|kizomba\ ticket\ benefits\ for\ part\-time\ workers|kizomba\ ticket\ benefit\ for\ full\-time\ workers|kizomba\ ticket\ benefits\ for\ full\-time\ workers|kizomba\ ticket\ benefit\ for\ our\ contractors|kizomba\ ticket\ benefits\ for\ our\ contractors|kizomba\ ticket\ benefit\ of\ \$250|kizomba\ ticket\ benefit\ of\ \$300|kizomba\ ticket\ benefit\ worth\ \$100|kizomba\ ticket\ benefit\ worth\ \$500|kizomba\ ticket\ benefit\ up\ to\ \$100|kizomba\ ticket\ benefits\ up\ to\ \$100|kizomba\ ticket\ benefit\ \(monthly\)|kizomba\ ticket\ benefits\ \(monthly\)|kizomba\ ticket\ benefit\ \(remote\)|kizomba\ ticket\ benefit\ \(for\ employees\)|kizomba\ ticket\ benefit\ subsidy|kizomba\ ticket\ benefit\ discount|kizomba\ ticket\ benefit\ voucher|subsidized\ kizomba\ ticket\ benefit|subsidized\ kizomba\ ticket\ benefits|company\ kizomba\ ticket\ benefit|company\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ –\ program|kizomba\ ticket\ benefit\ –\ included|kizomba\ ticket\ benefit!!|kizomba\ ticket\ benefits!!|kizomba\ ticket\ benefit!\?|kizomba\ ticket\ benefit\ for\ students|kizomba\ ticket\ benefits\ for\ students|kizomba\ ticket\ benefit\ for\ learners|kizomba\ ticket\ benefits\ for\ learners|kizomba\ ticket\ benefit\ for\ pupils|kizomba\ ticket\ benefit\ for\ teachers|kizomba\ ticket\ benefit\ for\ parents|kizomba\ ticket\ benefit\ for\ graduates|kizomba\ ticket\ benefit\ for\ alumni|kizomba\ ticket\ benefit\ for\ a\ student|student\ kizomba\ ticket\ benefit|student\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ credit|kizomba\ ticket\ benefits\ credit|kizomba\ ticket\ benefit\ credits|kizomba\ ticket\ benefit\ worth\ \$250|kizomba\ ticket\ benefits\ worth\ \$250|kizomba\ ticket\ benefit\ worth\ \$50|kizomba\ ticket\ benefit\ worth\ \$200|kizomba\ ticket\ benefit\ worth\ \$75|kizomba\ ticket\ benefit\ worth\ \$150|kizomba\ ticket\ benefit\ of\ \$500|kizomba\ ticket\ benefits\ of\ \$500|kizomba\ ticket\ benefit\ up\ to\ \$250|kizomba\ ticket\ benefits\ up\ to\ \$250|kizomba\ ticket\ benefit\ allowance|kizomba\ ticket\ benefits\ allowance|kizomba\ ticket\ benefit\ cashback|kizomba\ ticket\ benefit\ rebate|kizomba\ ticket\ benefit\ refund|kizomba\ ticket\ benefit\-programs|kizomba\ ticket\ benefits\-programs|kizomba\ ticket\ benefit\-plans|kizomba\ ticket\ benefit\-packages|kizomba\ ticket\ benefit–program|kizomba\ ticket\ benefit–programs|kizomba\ ticket\ benefit–plan|kizomba\ ticket\ benefit–plans|kizomba\ ticket\ benefit–package|kizomba\ ticket\ benefit–packages|kizomba\ ticket\ benefits–program|kizomba\ ticket\ benefits–programs|kizomba\ ticket\ benefit—program|kizomba\ ticket\ benefit—programs|kizomba\ ticket\ benefit—plan|kizomba\ ticket\ benefit—package|kizomba\ ticket\ benefit\ \(staff\)|kizomba\ ticket\ benefits\ \(staff\)|kizomba\ ticket\ benefit\ \(employees\)|kizomba\ ticket\ benefit\ \(team\)|kizomba\ ticket\ benefit\ \(all\ staff\)|kizomba\ ticket\ benefit\ \(everyone\)|kizomba\ ticket\ benefit\ \(for\ staff\)|no\ kizomba\ ticket\ benefit|no\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ policy|kizomba\ ticket\ benefits\ policy|kizomba\ ticket\ benefit\ policies|kizomba\ ticket\ benefits–plan|kizomba\ ticket\ benefits–plans|kizomba\ ticket\ benefits–package|kizomba\ ticket\ benefits–packages|kizomba\ ticket\ benefits—program|kizomba\ ticket\ benefits—programs|kizomba\ ticket\ benefits—plan|kizomba\ ticket\ benefits—plans|kizomba\ ticket\ benefits—package|kizomba\ ticket\ benefits—packages|kizomba\ ticket\ benefit—plans|kizomba\ ticket\ benefit—packages|kizomba\ ticket\ benefit\-perk|kizomba\ ticket\ benefit\-perks|kizomba\ ticket\ benefits\-perk|kizomba\ ticket\ benefit\-scheme|kizomba\ ticket\ benefit\-schemes|kizomba\ ticket\ benefit\-option|kizomba\ ticket\ benefit\-options|kizomba\ ticket\ benefit\-policy|kizomba\ ticket\ benefit\-policies|kizomba\ ticket\ benefit\-entitlement|kizomba\ ticket\ benefit\-reimbursement|kizomba\ ticket\ benefit\-stipend|kizomba\ ticket\ benefit\-allowance|a\ kizomba\ ticket\ benefit\ plan|a\ kizomba\ ticket\ benefit\ plans|a\ kizomba\ ticket\ benefit\ package|a\ kizomba\ ticket\ benefit\ packages|a\ kizomba\ ticket\ benefits\ plan|a\ kizomba\ ticket\ benefits\ package|a\ kizomba\ ticket\ benefit\ perk|a\ kizomba\ ticket\ benefit\ scheme|a\ kizomba\ ticket\ benefit\ policy|the\ kizomba\ ticket\ benefit\ plan|the\ kizomba\ ticket\ benefit\ package|the\ kizomba\ ticket\ benefits\ plan|the\ kizomba\ ticket\ benefits\ package|the\ kizomba\ ticket\ benefit\ perk|the\ kizomba\ ticket\ benefit\ scheme|kizomba\ ticket\ benefit\ today|kizomba\ ticket\ benefits\ today|kizomba\ ticket\ benefit\ now|kizomba\ ticket\ benefits\ now|kizomba\ ticket\ benefit\ plan\ today|kizomba\ ticket\ benefit\ program\ today|kizomba\ ticket\ benefit\ of\ \$400|kizomba\ ticket\ benefits\ of\ \$400|kizomba\ ticket\ benefit\ worth\ \$400|kizomba\ ticket\ benefits\ worth\ \$400|kizomba\ ticket\ benefit\ up\ to\ \$400|kizomba\ ticket\ benefits\ up\ to\ \$400|kizomba\ ticket\ benefit\ of\ \$600|kizomba\ ticket\ benefits\ of\ \$600|kizomba\ ticket\ benefit\ worth\ \$600|kizomba\ ticket\ benefits\ worth\ \$600|kizomba\ ticket\ benefit\ up\ to\ \$600|kizomba\ ticket\ benefits\ up\ to\ \$600|kizomba\ ticket\ benefit\ of\ \$800|kizomba\ ticket\ benefits\ of\ \$800|kizomba\ ticket\ benefit\ worth\ \$800|kizomba\ ticket\ benefits\ worth\ \$800|kizomba\ ticket\ benefit\ up\ to\ \$800|kizomba\ ticket\ benefits\ up\ to\ \$800|kizomba\ ticket\ benefit\ for\ dads|kizomba\ ticket\ benefits\ for\ dads|kizomba\ ticket\ benefit\ for\ fathers|kizomba\ ticket\ benefits\ for\ fathers|kizomba\ ticket\ benefits\ for\ parents|kizomba\ ticket\ benefit\ for\ crew|kizomba\ ticket\ benefits\ for\ crew|kizomba\ ticket\ benefit\ for\ aides|kizomba\ ticket\ benefits\ for\ aides|kizomba\ ticket\ benefit\ for\ temps|kizomba\ ticket\ benefits\ for\ temps|kizomba\ ticket\ benefit\ for\ helpers|kizomba\ ticket\ benefits\ for\ helpers|kizomba\ ticket\ benefit\ for\ apprentices|kizomba\ ticket\ benefits\ for\ apprentices|kizomba\ ticket\ benefit\ for\ applicants|kizomba\ ticket\ benefits\ for\ applicants|kizomba\ ticket\ benefit\ for\ candidates|kizomba\ ticket\ benefits\ for\ candidates|kizomba\ ticket\ benefit\ for\ executives|kizomba\ ticket\ benefits\ for\ executives|kizomba\ ticket\ benefit\ bonus|kizomba\ ticket\ benefits\ bonus|kizomba\ ticket\ benefit\ grant|kizomba\ ticket\ benefits\ grant|kizomba\ ticket\ benefit\ points|kizomba\ ticket\ benefits\ points|kizomba\ ticket\ benefit\ reward|kizomba\ ticket\ benefits\ reward|kizomba\ ticket\ benefit\ coverage|kizomba\ ticket\ benefits\ coverage|kizomba\ ticket\ benefit\ fund|kizomba\ ticket\ benefits\ fund|kizomba\ ticket\ benefit\ support|kizomba\ ticket\ benefits\ support|additional\ kizomba\ ticket\ benefit|additional\ kizomba\ ticket\ benefits|extra\ kizomba\ ticket\ benefit|extra\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ \$400|kizomba\ ticket\ benefits\ \$400|kizomba\ ticket\ benefit\ \$600|kizomba\ ticket\ benefits\ \$600|kizomba\ ticket\ benefit\ \$800|kizomba\ ticket\ benefits\ \$800|kizomba\ ticket\ benefit\ \$900|kizomba\ ticket\ benefits\ \$900|kizomba\ ticket\ benefit\ of\ \$900|kizomba\ ticket\ benefits\ of\ \$900|kizomba\ ticket\ benefit\ worth\ \$900|kizomba\ ticket\ benefits\ worth\ \$900|kizomba\ ticket\ benefit\ up\ to\ \$900|kizomba\ ticket\ benefits\ up\ to\ \$900|kizomba\ ticket\ benefit\ for\ moms|kizomba\ ticket\ benefits\ for\ moms|kizomba\ ticket\ benefit\ for\ mothers|kizomba\ ticket\ benefits\ for\ mothers|kizomba\ ticket\ benefit\ for\ kids|kizomba\ ticket\ benefits\ for\ kids|kizomba\ ticket\ benefit\ for\ children|kizomba\ ticket\ benefits\ for\ children|kizomba\ ticket\ benefit\ for\ seniors|kizomba\ ticket\ benefits\ for\ seniors|kizomba\ ticket\ benefit\ for\ retirees|kizomba\ ticket\ benefits\ for\ retirees|kizomba\ ticket\ benefit\ for\ veterans|kizomba\ ticket\ benefits\ for\ veterans|kizomba\ ticket\ benefit\ for\ spouses|kizomba\ ticket\ benefits\ for\ spouses|kizomba\ ticket\ benefit\ for\ partners|kizomba\ ticket\ benefits\ for\ partners|kizomba\ ticket\ benefit\ for\ families|kizomba\ ticket\ benefits\ for\ families|kizomba\ ticket\ benefit\ for\ dependents|kizomba\ ticket\ benefits\ for\ dependents|kizomba\ ticket\ benefit\ card|kizomba\ ticket\ benefits\ card|kizomba\ ticket\ benefit\ pass|kizomba\ ticket\ benefits\ pass|kizomba\ ticket\ benefit\ access|kizomba\ ticket\ benefits\ access|kizomba\ ticket\ benefit\ entry|kizomba\ ticket\ benefits\ entry|kizomba\ ticket\ benefit\ \$1000|kizomba\ ticket\ benefits\ \$1000|kizomba\ ticket\ benefit\ worth\ \$1000|kizomba\ ticket\ benefits\ worth\ \$1000|kizomba\ ticket\ benefit\ up\ to\ \$1000|kizomba\ ticket\ benefits\ up\ to\ \$1000|kizomba\ ticket\ benefit\ \$125|kizomba\ ticket\ benefits\ \$125|kizomba\ ticket\ benefit\ \$175|kizomba\ ticket\ benefits\ \$175|kizomba\ ticket\ benefit\ for\ grandparents|kizomba\ ticket\ benefits\ for\ grandparents|kizomba\ ticket\ benefit\ for\ toddlers|kizomba\ ticket\ benefits\ for\ toddlers|kizomba\ ticket\ benefit\ for\ infants|kizomba\ ticket\ benefits\ for\ infants|kizomba\ ticket\ benefit\ for\ babies|kizomba\ ticket\ benefits\ for\ babies|kizomba\ ticket\ benefit\ for\ teens|kizomba\ ticket\ benefits\ for\ teens|kizomba\ ticket\ benefit\ for\ teenagers|kizomba\ ticket\ benefits\ for\ teenagers|kizomba\ ticket\ benefit\ for\ adults|kizomba\ ticket\ benefits\ for\ adults|kizomba\ ticket\ benefit\ for\ women|kizomba\ ticket\ benefits\ for\ women|kizomba\ ticket\ benefit\ for\ men|kizomba\ ticket\ benefits\ for\ men|kizomba\ ticket\ benefit\ for\ girls|kizomba\ ticket\ benefits\ for\ girls|kizomba\ ticket\ benefit\ for\ boys|kizomba\ ticket\ benefits\ for\ boys|kizomba\ ticket\ benefit\ ticket|kizomba\ ticket\ benefits\ ticket|kizomba\ ticket\ benefits\ voucher|kizomba\ ticket\ benefit\ membership|kizomba\ ticket\ benefits\ membership|kizomba\ ticket\ benefit\ subscription|kizomba\ ticket\ benefits\ subscription|kizomba\ ticket\ benefit\ \$1500|kizomba\ ticket\ benefits\ \$1500|kizomba\ ticket\ benefit\ worth\ \$1500|kizomba\ ticket\ benefits\ worth\ \$1500|kizomba\ ticket\ benefit\ up\ to\ \$1500|kizomba\ ticket\ benefits\ up\ to\ \$1500|kizomba\ ticket\ benefit\ \$225|kizomba\ ticket\ benefits\ \$225|kizomba\ ticket\ benefit\ \$275|kizomba\ ticket\ benefits\ \$275|kizomba\ ticket\ benefit\ is\ included|kizomba\ ticket\ benefits\ are\ included|kizomba\ ticket\ benefit\ is\ provided|kizomba\ ticket\ benefits\ are\ provided|kizomba\ ticket\ benefit\ \-\ included|kizomba\ ticket\ benefits\ \-\ included|kizomba\ ticket\ benefit\ \-\ provided|kizomba\ ticket\ benefits\ \-\ provided|a\ monthly\ kizomba\ ticket\ benefit|a\ monthly\ kizomba\ ticket\ benefits|the\ monthly\ kizomba\ ticket\ benefit|kizomba\ ticket\ benefit\ per\ month|kizomba\ ticket\ benefits\ per\ month|kizomba\ ticket\ benefit\ per\ year|kizomba\ ticket\ benefits\ per\ year|kizomba\ ticket\ benefit\ \(worth\ \$100\)|kizomba\ ticket\ benefits\ \(worth\ \$100\)|kizomba\ ticket\ benefit\ \&\ more|kizomba\ ticket\ benefits\ \&\ more|kizomba\ ticket\ benefit\ from\ day\ one|kizomba\ ticket\ benefits\ from\ day\ one|kizomba\ ticket\ benefit\ for\ every\ employee|kizomba\ ticket\ benefits\ for\ every\ employee|kizomba\ ticket\ benefit\ for\ each\ employee|kizomba\ ticket\ benefits\ for\ each\ employee|kizomba\ ticket\ benefit\ for\ every\ worker|kizomba\ ticket\ benefits\ for\ every\ worker|kizomba\ ticket\ benefit\ for\ each\ worker|kizomba\ ticket\ benefits\ for\ each\ worker|kizomba\ ticket\ benefit\ for\ employee|kizomba\ ticket\ benefits\ for\ employee|kizomba\ ticket\ benefit\ for\ worker|kizomba\ ticket\ benefits\ for\ worker|kizomba\ ticket\ benefit\ for\ all\ the\ staff|kizomba\ ticket\ benefits\ for\ all\ the\ staff|kizomba\ ticket\ benefit\ for\ all\ the\ employees|kizomba\ ticket\ benefits\ for\ all\ the\ employees|kizomba\ ticket\ benefit\ perks|kizomba\ ticket\ benefits\ perks|kizomba\ ticket\ benefit\ weekly|kizomba\ ticket\ benefits\ weekly|kizomba\ ticket\ benefit\ \$700|kizomba\ ticket\ benefits\ \$700|kizomba\ ticket\ benefit\ \$500|kizomba\ ticket\ benefits\ \$500|kizomba\ ticket\ benefit\ worth\ \$950|kizomba\ ticket\ benefits\ worth\ \$950|kizomba\ ticket\ benefit\ worth\ \$700|kizomba\ ticket\ benefits\ worth\ \$700|kizomba\ ticket\ benefit\ up\ to\ \$700|kizomba\ ticket\ benefits\ up\ to\ \$700|kizomba\ ticket\ benefit\ for\ sons|kizomba\ ticket\ benefits\ for\ sons|kizomba\ ticket\ benefit\ for\ daughters|kizomba\ ticket\ benefits\ for\ daughters|kizomba\ ticket\ benefit\ for\ siblings|kizomba\ ticket\ benefits\ for\ siblings|kizomba\ ticket\ benefit\ for\ brothers|kizomba\ ticket\ benefits\ for\ brothers|kizomba\ ticket\ benefit\ for\ sisters|kizomba\ ticket\ benefits\ for\ sisters|kizomba\ ticket\ benefit\ for\ husbands|kizomba\ ticket\ benefits\ for\ husbands|kizomba\ ticket\ benefit\ for\ wives|kizomba\ ticket\ benefits\ for\ wives|kizomba\ ticket\ benefit\ for\ grandchildren|kizomba\ ticket\ benefits\ for\ grandchildren|kizomba\ ticket\ benefit\ for\ nieces|kizomba\ ticket\ benefits\ for\ nieces|kizomba\ ticket\ benefit\ for\ nephews|kizomba\ ticket\ benefits\ for\ nephews|kizomba\ ticket\ benefit\ for\ uncles|kizomba\ ticket\ benefits\ for\ uncles|kizomba\ ticket\ benefit\ for\ aunts|kizomba\ ticket\ benefits\ for\ aunts|kizomba\ ticket\ benefit\ for\ cousins|kizomba\ ticket\ benefits\ for\ cousins|kizomba\ ticket\ benefit\ wallet|kizomba\ ticket\ benefits\ wallet|kizomba\ ticket\ benefit\ gift|kizomba\ ticket\ benefits\ gift|kizomba\ ticket\ benefit\ coupon|kizomba\ ticket\ benefits\ coupon|kizomba\ ticket\ benefit\ deal|kizomba\ ticket\ benefits\ deal|kizomba\ ticket\ benefit\ credit\ card|kizomba\ ticket\ benefits\ credit\ card|kizomba\ ticket\ benefit\ gift\ card|kizomba\ ticket\ benefits\ gift\ card|kizomba\ ticket\ benefit\ \$2000|kizomba\ ticket\ benefits\ \$2000|kizomba\ ticket\ benefit\ worth\ \$2000|kizomba\ ticket\ benefits\ worth\ \$2000|kizomba\ ticket\ benefit\ up\ to\ \$2000|kizomba\ ticket\ benefits\ up\ to\ \$2000|kizomba\ ticket\ benefit\ \$325|kizomba\ ticket\ benefits\ \$325|kizomba\ ticket\ benefit\ \$375|kizomba\ ticket\ benefits\ \$375|kizomba\ ticket\ benefit…|kizomba\ ticket\ benefits…|kizomba\ ticket\ benefit\ …|kizomba\ ticket\ benefits\ …|kizomba\ ticket\ benefit\-|kizomba\ ticket\ benefits\-|kizomba\ ticket\ benefit\ \-|kizomba\ ticket\ benefits\ \-|kizomba\ ticket\ benefit–|kizomba\ ticket\ benefits–|kizomba\ ticket\ benefit—|kizomba\ ticket\ benefits—|kizomba\ ticket\ benefit\ wallet\ for\ employees|kizomba\ ticket\ benefits\ wallet\ for\ employees|kizomba\ ticket\ benefit\ wallet\ for\ staff|kizomba\ ticket\ benefits\ wallet\ for\ staff|kizomba\ ticket\ benefit\ for\ in\-laws|kizomba\ ticket\ benefits\ for\ in\-laws|kizomba\ ticket\ benefit\ for\ stepchildren|kizomba\ ticket\ benefits\ for\ stepchildren|kizomba\ ticket\ benefit\ for\ stepkids|kizomba\ ticket\ benefits\ for\ stepkids|kizomba\ ticket\ benefit\ for\ foster\ children|kizomba\ ticket\ benefits\ for\ foster\ children|kizomba\ ticket\ benefit\ for\ adopted\ children|kizomba\ ticket\ benefits\ for\ adopted\ children|kizomba\ ticket\ benefit\ for\ godchildren|kizomba\ ticket\ benefits\ for\ godchildren|kizomba\ ticket\ benefit\ for\ grandsons|kizomba\ ticket\ benefits\ for\ grandsons|kizomba\ ticket\ benefit\ for\ granddaughters|kizomba\ ticket\ benefits\ for\ granddaughters|kizomba\ ticket\ benefit\ for\ great\-grandchildren|kizomba\ ticket\ benefits\ for\ great\-grandchildren|kizomba\ ticket\ benefit\ for\ parents\-in\-law|kizomba\ ticket\ benefits\ for\ parents\-in\-law|kizomba\ ticket\ benefit\ for\ mothers\-in\-law|kizomba\ ticket\ benefits\ for\ mothers\-in\-law|kizomba\ ticket\ benefit\ for\ fathers\-in\-law|kizomba\ ticket\ benefits\ for\ fathers\-in\-law|kizomba\ ticket\ benefit\ for\ sisters\-in\-law|kizomba\ ticket\ benefits\ for\ sisters\-in\-law|kizomba\ ticket\ benefit\ for\ brothers\-in\-law|kizomba\ ticket\ benefits\ for\ brothers\-in\-law|kizomba\ ticket\ benefit\ check|kizomba\ ticket\ benefits\ check|kizomba\ ticket\ benefit\ payout|kizomba\ ticket\ benefits\ payout|kizomba\ ticket\ benefit\ app|kizomba\ ticket\ benefits\ app|kizomba\ ticket\ benefit\ portal|kizomba\ ticket\ benefits\ portal|kizomba\ ticket\ benefit\ account|kizomba\ ticket\ benefits\ account|kizomba\ ticket\ benefit\ balance|kizomba\ ticket\ benefits\ balance|kizomba\ ticket\ benefit\ \$2500|kizomba\ ticket\ benefits\ \$2500|kizomba\ ticket\ benefit\ worth\ \$2500|kizomba\ ticket\ benefits\ worth\ \$2500|kizomba\ ticket\ benefit\ up\ to\ \$2500|kizomba\ ticket\ benefits\ up\ to\ \$2500|kizomba\ ticket\ benefit\ \$100|kizomba\ ticket\ benefits\ \$100|kizomba\ ticket\ benefit\ \$425|kizomba\ ticket\ benefits\ \$425|kizomba\ ticket\ benefit\ \$475|kizomba\ ticket\ benefits\ \$475|kizomba\ ticket\ benefit\ each\ month|kizomba\ ticket\ benefits\ each\ month|kizomba\ ticket\ benefit\ every\ month|kizomba\ ticket\ benefits\ every\ month|kizomba\ ticket\ benefit\ each\ year|kizomba\ ticket\ benefits\ each\ year|kizomba\ ticket\ benefit\ every\ year|kizomba\ ticket\ benefits\ every\ year|kizomba\ ticket\ benefit\ each\ week|kizomba\ ticket\ benefits\ each\ week|kizomba\ ticket\ benefit\ every\ week|kizomba\ ticket\ benefits\ every\ week|kizomba\ ticket\ benefit\ each\ day|kizomba\ ticket\ benefits\ each\ day|kizomba\ ticket\ benefit\ every\ day|kizomba\ ticket\ benefits\ every\ day|kizomba\ ticket\ benefit\ per\ week|kizomba\ ticket\ benefits\ per\ week|kizomba\ ticket\ benefit\ per\ day|kizomba\ ticket\ benefits\ per\ day|kizomba\ ticket\ benefit;|kizomba\ ticket\ benefits;|kizomba\ ticket\ benefit,|kizomba\ ticket\ benefits,|kizomba\ ticket\ benefit\ check\ for\ employees|kizomba\ ticket\ benefits\ check\ for\ employees|kizomba\ ticket\ benefit\ account\ for\ staff|kizomba\ ticket\ benefits\ account\ for\ staff|free\ kizomba\ ticket\ benefits\ for\ all\ staff|free\ kizomba\ ticket\ benefit\ for\ all\ employees|free\ kizomba\ ticket\ benefits\ for\ all\ employees|free\ kizomba\ ticket\ benefits\ for\ team|free\ kizomba\ ticket\ benefit\ for\ volunteers|free\ kizomba\ ticket\ benefits\ for\ volunteers|free\ kizomba\ ticket\ benefit\ for\ workers|free\ kizomba\ ticket\ benefits\ for\ workers|free\ kizomba\ ticket\ benefit\ for\ everyone|free\ kizomba\ ticket\ benefits\ for\ everyone|free\ kizomba\ ticket\ benefit\ for\ team\ members|free\ kizomba\ ticket\ benefits\ for\ team\ members|free\ kizomba\ ticket\ benefit\ for\ colleagues|free\ kizomba\ ticket\ benefits\ for\ colleagues|includes\ kizomba\ ticket\ benefit\ for\ staff|includes\ kizomba\ ticket\ benefits\ for\ staff|includes\ kizomba\ ticket\ benefit\ for\ employees|includes\ kizomba\ ticket\ benefits\ for\ employees|includes\ kizomba\ ticket\ benefit\ for\ all\ staff|includes\ kizomba\ ticket\ benefits\ for\ all\ staff|includes\ kizomba\ ticket\ benefit\ for\ all\ employees|includes\ kizomba\ ticket\ benefits\ for\ all\ employees|includes\ kizomba\ ticket\ benefit\ for\ team|includes\ kizomba\ ticket\ benefits\ for\ team|includes\ kizomba\ ticket\ benefit\ for\ volunteers|includes\ kizomba\ ticket\ benefits\ for\ volunteers|includes\ kizomba\ ticket\ benefit\ for\ workers|includes\ kizomba\ ticket\ benefits\ for\ workers|includes\ kizomba\ ticket\ benefit\ for\ everyone|includes\ kizomba\ ticket\ benefits\ for\ everyone|includes\ kizomba\ ticket\ benefit\ for\ team\ members|includes\ kizomba\ ticket\ benefits\ for\ team\ members|includes\ kizomba\ ticket\ benefit\ for\ colleagues|includes\ kizomba\ ticket\ benefits\ for\ colleagues|with\ kizomba\ ticket\ benefit\ for\ staff|with\ kizomba\ ticket\ benefits\ for\ staff|with\ kizomba\ ticket\ benefit\ for\ employees|with\ kizomba\ ticket\ benefits\ for\ employees|with\ kizomba\ ticket\ benefit\ for\ all\ staff|with\ kizomba\ ticket\ benefits\ for\ all\ staff|with\ kizomba\ ticket\ benefit\ for\ all\ employees|with\ kizomba\ ticket\ benefits\ for\ all\ employees|with\ kizomba\ ticket\ benefit\ for\ team|with\ kizomba\ ticket\ benefits\ for\ team|with\ kizomba\ ticket\ benefit\ for\ volunteers|with\ kizomba\ ticket\ benefits\ for\ volunteers|with\ kizomba\ ticket\ benefit\ for\ workers|with\ kizomba\ ticket\ benefits\ for\ workers|with\ kizomba\ ticket\ benefit\ for\ everyone|with\ kizomba\ ticket\ benefits\ for\ everyone|with\ kizomba\ ticket\ benefit\ for\ team\ members|with\ kizomba\ ticket\ benefits\ for\ team\ members|with\ kizomba\ ticket\ benefit\ for\ colleagues|with\ kizomba\ ticket\ benefits\ for\ colleagues|our\ kizomba\ ticket\ benefits\ for\ employees|our\ kizomba\ ticket\ benefit\ for\ all\ staff|our\ kizomba\ ticket\ benefits\ for\ all\ staff|our\ kizomba\ ticket\ benefit\ for\ all\ employees|our\ kizomba\ ticket\ benefits\ for\ all\ employees|our\ kizomba\ ticket\ benefits\ for\ team|our\ kizomba\ ticket\ benefit\ for\ volunteers|our\ kizomba\ ticket\ benefits\ for\ volunteers|our\ kizomba\ ticket\ benefit\ for\ workers|our\ kizomba\ ticket\ benefits\ for\ workers|our\ kizomba\ ticket\ benefit\ for\ everyone|our\ kizomba\ ticket\ benefits\ for\ everyone|our\ kizomba\ ticket\ benefit\ for\ team\ members|our\ kizomba\ ticket\ benefits\ for\ team\ members|our\ kizomba\ ticket\ benefit\ for\ colleagues|our\ kizomba\ ticket\ benefits\ for\ colleagues|your\ kizomba\ ticket\ benefits\ for\ staff|your\ kizomba\ ticket\ benefit\ for\ employees|your\ kizomba\ ticket\ benefits\ for\ employees|your\ kizomba\ ticket\ benefit\ for\ all\ staff|your\ kizomba\ ticket\ benefits\ for\ all\ staff|your\ kizomba\ ticket\ benefit\ for\ all\ employees|your\ kizomba\ ticket\ benefits\ for\ all\ employees|your\ kizomba\ ticket\ benefit\ for\ team|your\ kizomba\ ticket\ benefits\ for\ team|your\ kizomba\ ticket\ benefit\ for\ volunteers|your\ kizomba\ ticket\ benefits\ for\ volunteers|your\ kizomba\ ticket\ benefit\ for\ workers|your\ kizomba\ ticket\ benefits\ for\ workers|your\ kizomba\ ticket\ benefit\ for\ everyone|your\ kizomba\ ticket\ benefits\ for\ everyone|your\ kizomba\ ticket\ benefit\ for\ team\ members|your\ kizomba\ ticket\ benefits\ for\ team\ members|your\ kizomba\ ticket\ benefit\ for\ colleagues|your\ kizomba\ ticket\ benefits\ for\ colleagues|kizomba\ ticket\ benefit\ for\ widows|kizomba\ ticket\ benefits\ for\ widows|kizomba\ ticket\ benefit\ for\ widowers|kizomba\ ticket\ benefits\ for\ widowers|kizomba\ ticket\ benefit\ for\ orphans|kizomba\ ticket\ benefits\ for\ orphans|kizomba\ ticket\ benefit\ for\ foster\ parents|kizomba\ ticket\ benefits\ for\ foster\ parents|kizomba\ ticket\ benefit\ for\ single\ parents|kizomba\ ticket\ benefits\ for\ single\ parents|kizomba\ ticket\ benefit\ for\ new\ parents|kizomba\ ticket\ benefits\ for\ new\ parents|kizomba\ ticket\ benefit\ for\ expecting\ mothers|kizomba\ ticket\ benefits\ for\ expecting\ mothers|kizomba\ ticket\ benefit\ for\ pregnant\ women|kizomba\ ticket\ benefits\ for\ pregnant\ women|kizomba\ ticket\ benefit\ helpline|kizomba\ ticket\ benefits\ helpline|kizomba\ ticket\ benefit\ hotline|kizomba\ ticket\ benefits\ hotline|kizomba\ ticket\ benefit\ center|kizomba\ ticket\ benefits\ center|kizomba\ ticket\ benefit\ centre|kizomba\ ticket\ benefits\ centre|kizomba\ ticket\ benefit\ office|kizomba\ ticket\ benefits\ office|kizomba\ ticket\ benefit\ desk|kizomba\ ticket\ benefits\ desk|kizomba\ ticket\ benefit\ line|kizomba\ ticket\ benefits\ line|kizomba\ ticket\ benefit\ \$3000|kizomba\ ticket\ benefits\ \$3000|kizomba\ ticket\ benefit\ worth\ \$3000|kizomba\ ticket\ benefits\ worth\ \$3000|kizomba\ ticket\ benefit\ up\ to\ \$3000|kizomba\ ticket\ benefits\ up\ to\ \$3000|kizomba\ ticket\ benefit\ \$525|kizomba\ ticket\ benefits\ \$525|kizomba\ ticket\ benefit\ \$575|kizomba\ ticket\ benefits\ \$575|kizomba\ ticket\ benefit\ twice\ a\ month|kizomba\ ticket\ benefits\ twice\ a\ month|kizomba\ ticket\ benefit\ twice\ a\ year|kizomba\ ticket\ benefits\ twice\ a\ year|kizomba\ ticket\ benefit\ once\ a\ month|kizomba\ ticket\ benefits\ once\ a\ month|kizomba\ ticket\ benefit\ once\ a\ year|kizomba\ ticket\ benefits\ once\ a\ year|kizomba\ ticket\ benefit\.\.|kizomba\ ticket\ benefits\.\.|free\ kizomba\-ticket\ benefit|free\ kizomba\-ticket\ benefits|includes\ kizomba\-ticket\ benefit|includes\ kizomba\-ticket\ benefits|with\ kizomba\-ticket\ benefit|with\ kizomba\-ticket\ benefits|our\ kizomba\-ticket\ benefit|our\ kizomba\-ticket\ benefits|your\ kizomba\-ticket\ benefit|your\ kizomba\-ticket\ benefits|a\ kizomba\-ticket\ benefits|the\ kizomba\-ticket\ benefit|monthly\ kizomba\-ticket\ benefit|monthly\ kizomba\-ticket\ benefits|annual\ kizomba\-ticket\ benefit|annual\ kizomba\-ticket\ benefits|generous\ kizomba\-ticket\ benefit|generous\ kizomba\-ticket\ benefits|paid\ kizomba\-ticket\ benefit|paid\ kizomba\-ticket\ benefits|kizomba\-ticket\ benefits\ for\ employees|kizomba\-ticket\ benefits\ for\ all\ staff|kizomba\-ticket\ benefits\ for\ all\ employees|kizomba\-ticket\ benefits\ for\ team|kizomba\-ticket\ benefit\ for\ volunteers|kizomba\-ticket\ benefits\ for\ volunteers|kizomba\-ticket\ benefit\ for\ workers|kizomba\-ticket\ benefits\ for\ workers|kizomba\-ticket\ benefit\ for\ everyone|kizomba\-ticket\ benefits\ for\ everyone|kizomba\-ticket\ benefit\ for\ team\ members|kizomba\-ticket\ benefits\ for\ team\ members|kizomba\-ticket\ benefit\ for\ colleagues|kizomba\-ticket\ benefits\ for\ colleagues|kizomba\-ticket\ benefit\ for\ contractors|kizomba\-ticket\ benefits\ for\ contractors|kizomba\-ticket\ benefit\ for\ interns|kizomba\-ticket\ benefits\ for\ interns|kizomba\-ticket\ benefit\ package|kizomba\-ticket\ benefits\ package|kizomba\-ticket\ benefit\ scheme|kizomba\-ticket\ benefits\ scheme|kizomba\-ticket\ benefit\ policy|kizomba\-ticket\ benefits\ policy|kizomba\-ticket\ benefit\ perk|kizomba\-ticket\ benefits\ perk|kizomba\-ticket\ benefit\ options|kizomba\-ticket\ benefits\ options|kizomba\ ticket\ benefit\ \$3500|kizomba\ ticket\ benefits\ \$3500|kizomba\ ticket\ benefit\ worth\ \$3500|kizomba\ ticket\ benefits\ worth\ \$3500|kizomba\ ticket\ benefit\ up\ to\ \$3500|kizomba\ ticket\ benefits\ up\ to\ \$3500|kizomba\ ticket\ benefit\ \$625|kizomba\ ticket\ benefits\ \$625|kizomba\ ticket\ benefit\ \$675|kizomba\ ticket\ benefits\ \$675|kizomba\ ticket\ benefit\ for\ stepparents|kizomba\ ticket\ benefits\ for\ stepparents|kizomba\ ticket\ benefit\ for\ stepmothers|kizomba\ ticket\ benefits\ for\ stepmothers|kizomba\ ticket\ benefit\ for\ stepfathers|kizomba\ ticket\ benefits\ for\ stepfathers|kizomba\ ticket\ benefit\ for\ godparents|kizomba\ ticket\ benefits\ for\ godparents|kizomba\ ticket\ benefit\ for\ godmothers|kizomba\ ticket\ benefits\ for\ godmothers|kizomba\ ticket\ benefit\ for\ godfathers|kizomba\ ticket\ benefits\ for\ godfathers|kizomba\ ticket\ benefit\ for\ boyfriends|kizomba\ ticket\ benefits\ for\ boyfriends|kizomba\ ticket\ benefit\ for\ girlfriends|kizomba\ ticket\ benefits\ for\ girlfriends|kizomba\ ticket\ benefit\ marketplace|kizomba\ ticket\ benefits\ marketplace|kizomba\ ticket\ benefit\ store|kizomba\ ticket\ benefits\ store|kizomba\ ticket\ benefit\ shop|kizomba\ ticket\ benefits\ shop|kizomba\ ticket\ benefit\ catalog|kizomba\ ticket\ benefits\ catalog|kizomba\ ticket\ benefit\ catalogue|kizomba\ ticket\ benefits\ catalogue|kizomba\ ticket\ benefit\ directory|kizomba\ ticket\ benefits\ directory|kizomba\ ticket\ benefit\ guide|kizomba\ ticket\ benefits\ guide|kizomba\ ticket\ benefit\ handbook|kizomba\ ticket\ benefits\ handbook|kizomba\ ticket\ benefit\ every\ other\ month|kizomba\ ticket\ benefits\ every\ other\ month|kizomba\ ticket\ benefit\ every\ other\ year|kizomba\ ticket\ benefits\ every\ other\ year|kizomba\ ticket\ benefit\ every\ other\ week|kizomba\ ticket\ benefits\ every\ other\ week|kizomba\ ticket\ benefit\ twice\ weekly|kizomba\ ticket\ benefits\ twice\ weekly|kizomba\ ticket\ benefit\ twice\ monthly|kizomba\ ticket\ benefits\ twice\ monthly|kizomba\ ticket\ benefit\ twice\ yearly|kizomba\ ticket\ benefits\ twice\ yearly|kizomba\ ticket\ benefit\ once\ weekly|kizomba\ ticket\ benefits\ once\ weekly|kizomba\ ticket\ benefits\.\.\.|"kizomba\ ticket\ benefit"|"kizomba\ ticket\ benefits"|'kizomba\ ticket\ benefit'|'kizomba\ ticket\ benefits'|“kizomba\ ticket\ benefit”|“kizomba\ ticket\ benefits”|‘kizomba\ ticket\ benefit’|‘kizomba\ ticket\ benefits’|\[kizomba\ ticket\ benefit\]|\[kizomba\ ticket\ benefits\]|\{kizomba\ ticket\ benefit\}|\{kizomba\ ticket\ benefits\}|«kizomba\ ticket\ benefit»|«kizomba\ ticket\ benefits»|\(kizomba\ ticket\ benefit|\(kizomba\ ticket\ benefits|\[kizomba\ ticket\ benefit|\[kizomba\ ticket\ benefits|kizomba​\ ticket\ benefit|kizomba​\ ticket\ benefits|kizomba\ ticket\ bene​fit|kizomba\ ticket\ bene​fits|kizomba‌\ ticket\ benefit|kizomba‌\ ticket\ benefits|kizomba\ ticket\ bene‌fit|kizomba\ ticket\ bene‌fits|kizomba‍\ ticket\ benefit|kizomba‍\ ticket\ benefits|kizomba\ ticket\ bene‍fit|kizomba\ ticket\ bene‍fits|kizomba­\ ticket\ benefit|kizomba­\ ticket\ benefits|kizomba\ ticket\ bene­fit|kizomba\ ticket\ bene­fits|kizomba⁠\ ticket\ benefit|kizomba⁠\ ticket\ benefits|kizomba\ ticket\ bene⁠fit|kizomba\ ticket\ bene⁠fits|kizomba﻿\ ticket\ benefit|kizomba﻿\ ticket\ benefits|kizomba\ ticket\ bene﻿fit|kizomba\ ticket\ bene﻿fits|kizomba\ ticket\ benefit\ \&\ perks|kizomba\ ticket\ benefits\ \&\ perks|kizomba\ ticket\ benefit\ \+\ perks|kizomba\ ticket\ benefits\ \+\ perks|kizomba\ ticket\ benefit\ \&\ benefits|kizomba\ ticket\ benefits\ \&\ benefits|kizomba\ ticket\ benefit\ \+\ benefits|kizomba\ ticket\ benefits\ \+\ benefits|kizomba\ ticket\ benefit\ \&\ extras|kizomba\ ticket\ benefits\ \&\ extras|kizomba\ ticket\ benefit\ \+\ extras|kizomba\ ticket\ benefits\ \+\ extras|plus\ kizomba\ ticket\ benefit|plus\ kizomba\ ticket\ benefits|plus\ kizomba\ ticket\ benefit\ program|plus\ kizomba\ ticket\ benefits\ program|also\ kizomba\ ticket\ benefit|also\ kizomba\ ticket\ benefits|also\ kizomba\ ticket\ benefit\ program|also\ kizomba\ ticket\ benefits\ program|our\ kizomba\ ticket\ benefit\ scheme|our\ kizomba\ ticket\ benefits\ scheme|our\ kizomba\ ticket\ benefit\ perk|our\ kizomba\ ticket\ benefits\ perk|your\ kizomba\ ticket\ benefits\ program|your\ kizomba\ ticket\ benefits\ plan|your\ kizomba\ ticket\ benefit\ package|your\ kizomba\ ticket\ benefits\ package|your\ kizomba\ ticket\ benefit\ scheme|your\ kizomba\ ticket\ benefits\ scheme|your\ kizomba\ ticket\ benefit\ perk|your\ kizomba\ ticket\ benefits\ perk|the\ kizomba\ ticket\ benefits\ program|the\ kizomba\ ticket\ benefits\ scheme|the\ kizomba\ ticket\ benefits\ perk|a\ kizomba\ ticket\ benefits\ scheme|a\ kizomba\ ticket\ benefits\ perk|free\ kizomba\ ticket\ benefit\ package|free\ kizomba\ ticket\ benefits\ package|free\ kizomba\ ticket\ benefit\ scheme|free\ kizomba\ ticket\ benefits\ scheme|free\ kizomba\ ticket\ benefit\ perk|free\ kizomba\ ticket\ benefits\ perk|staff\ kizomba\ ticket\ benefits\ program|staff\ kizomba\ ticket\ benefit\ plan|staff\ kizomba\ ticket\ benefits\ plan|staff\ kizomba\ ticket\ benefit\ package|staff\ kizomba\ ticket\ benefits\ package|staff\ kizomba\ ticket\ benefit\ scheme|staff\ kizomba\ ticket\ benefits\ scheme|staff\ kizomba\ ticket\ benefit\ perk|staff\ kizomba\ ticket\ benefits\ perk|employee\ kizomba\ ticket\ benefits\ plan|employee\ kizomba\ ticket\ benefit\ package|employee\ kizomba\ ticket\ benefits\ package|employee\ kizomba\ ticket\ benefit\ scheme|employee\ kizomba\ ticket\ benefits\ scheme|employee\ kizomba\ ticket\ benefit\ perk|employee\ kizomba\ ticket\ benefits\ perk|monthly\ kizomba\ ticket\ benefit\ scheme|monthly\ kizomba\ ticket\ benefits\ scheme|monthly\ kizomba\ ticket\ benefit\ perk|monthly\ kizomba\ ticket\ benefits\ perk|annual\ kizomba\ ticket\ benefits\ program|annual\ kizomba\ ticket\ benefits\ plan|annual\ kizomba\ ticket\ benefits\ package|annual\ kizomba\ ticket\ benefit\ scheme|annual\ kizomba\ ticket\ benefits\ scheme|annual\ kizomba\ ticket\ benefit\ perk|annual\ kizomba\ ticket\ benefits\ perk|generous\ kizomba\ ticket\ benefits\ plan|generous\ kizomba\ ticket\ benefits\ package|generous\ kizomba\ ticket\ benefit\ scheme|generous\ kizomba\ ticket\ benefits\ scheme|generous\ kizomba\ ticket\ benefit\ perk|generous\ kizomba\ ticket\ benefits\ perk|paid\ kizomba\ ticket\ benefit\ program|paid\ kizomba\ ticket\ benefits\ program|paid\ kizomba\ ticket\ benefit\ plan|paid\ kizomba\ ticket\ benefits\ plan|paid\ kizomba\ ticket\ benefit\ package|paid\ kizomba\ ticket\ benefits\ package|paid\ kizomba\ ticket\ benefit\ scheme|paid\ kizomba\ ticket\ benefits\ scheme|paid\ kizomba\ ticket\ benefit\ perk|paid\ kizomba\ ticket\ benefits\ perk|includes\ kizomba\ ticket\ benefits\ program|includes\ kizomba\ ticket\ benefit\ plan|includes\ kizomba\ ticket\ benefits\ plan|includes\ kizomba\ ticket\ benefit\ package|includes\ kizomba\ ticket\ benefits\ package|includes\ kizomba\ ticket\ benefit\ scheme|includes\ kizomba\ ticket\ benefits\ scheme|includes\ kizomba\ ticket\ benefit\ perk|includes\ kizomba\ ticket\ benefits\ perk|with\ kizomba\ ticket\ benefit\ program|with\ kizomba\ ticket\ benefits\ program|with\ kizomba\ ticket\ benefit\ plan|with\ kizomba\ ticket\ benefits\ plan|with\ kizomba\ ticket\ benefit\ package|with\ kizomba\ ticket\ benefits\ package|with\ kizomba\ ticket\ benefit\ scheme|with\ kizomba\ ticket\ benefits\ scheme|with\ kizomba\ ticket\ benefit\ perk|with\ kizomba\ ticket\ benefits\ perk|kizomba\ ticket\ benefit\ for\ fiances|kizomba\ ticket\ benefits\ for\ fiances|kizomba\ ticket\ benefit\ for\ fiancees|kizomba\ ticket\ benefits\ for\ fiancees|kizomba\ ticket\ benefit\ for\ roommates|kizomba\ ticket\ benefits\ for\ roommates|kizomba\ ticket\ benefit\ for\ housemates|kizomba\ ticket\ benefits\ for\ housemates|kizomba\ ticket\ benefit\ for\ neighbors|kizomba\ ticket\ benefits\ for\ neighbors|kizomba\ ticket\ benefit\ for\ neighbours|kizomba\ ticket\ benefits\ for\ neighbours|kizomba\ ticket\ benefit\ for\ guests|kizomba\ ticket\ benefits\ for\ guests|kizomba\ ticket\ benefit\ for\ visitors|kizomba\ ticket\ benefits\ for\ visitors|kizomba\ ticket\ benefit\ lounge|kizomba\ ticket\ benefits\ lounge|kizomba\ ticket\ benefit\ room|kizomba\ ticket\ benefits\ room|kizomba\ ticket\ benefit\ space|kizomba\ ticket\ benefits\ space|kizomba\ ticket\ benefit\ area|kizomba\ ticket\ benefits\ area|kizomba\ ticket\ benefit\ zone|kizomba\ ticket\ benefits\ zone|kizomba\ ticket\ benefit\ corner|kizomba\ ticket\ benefits\ corner|kizomba\ ticket\ benefit\ hub|kizomba\ ticket\ benefits\ hub|kizomba\ ticket\ benefit\ club|kizomba\ ticket\ benefits\ club|kizomba\ ticket\ benefit\ \$4000|kizomba\ ticket\ benefits\ \$4000|kizomba\ ticket\ benefit\ worth\ \$4000|kizomba\ ticket\ benefits\ worth\ \$4000|kizomba\ ticket\ benefit\ up\ to\ \$4000|kizomba\ ticket\ benefits\ up\ to\ \$4000|kizomba\ ticket\ benefit\ \$725|kizomba\ ticket\ benefits\ \$725|kizomba\ ticket\ benefit\ \$775|kizomba\ ticket\ benefits\ \$775|kizomba\ ticket\ benefit\ every\ fortnight|kizomba\ ticket\ benefits\ every\ fortnight|kizomba\ ticket\ benefit\ fortnightly|kizomba\ ticket\ benefits\ fortnightly|kizomba\ ticket\ benefit\ biweekly|kizomba\ ticket\ benefits\ biweekly|kizomba\ ticket\ benefit\ every\ two\ weeks|kizomba\ ticket\ benefits\ every\ two\ weeks|kizomba\ ticket\ benefit\ every\ two\ months|kizomba\ ticket\ benefits\ every\ two\ months|kizomba\ ticket\ benefit\~|kizomba\ ticket\ benefits\~|kizomba\ ticket\ benefit\*|kizomba\ ticket\ benefits\*|kizomba\ ticket\ benefit\ for\ landlords|kizomba\ ticket\ benefits\ for\ landlords|kizomba\ ticket\ benefit\ for\ landladies|kizomba\ ticket\ benefits\ for\ landladies|kizomba\ ticket\ benefit\ for\ tenants|kizomba\ ticket\ benefits\ for\ tenants|kizomba\ ticket\ benefit\ for\ renters|kizomba\ ticket\ benefits\ for\ renters|kizomba\ ticket\ benefit\ for\ homeowners|kizomba\ ticket\ benefits\ for\ homeowners|kizomba\ ticket\ benefit\ for\ residents|kizomba\ ticket\ benefits\ for\ residents|kizomba\ ticket\ benefit\ for\ occupants|kizomba\ ticket\ benefits\ for\ occupants|kizomba\ ticket\ benefit\ for\ dwellers|kizomba\ ticket\ benefits\ for\ dwellers|kizomba\ ticket\ benefit\ for\ lodgers|kizomba\ ticket\ benefits\ for\ lodgers|kizomba\ ticket\ benefit\ for\ boarders|kizomba\ ticket\ benefits\ for\ boarders|kizomba\ ticket\ benefit\ arena|kizomba\ ticket\ benefits\ arena|kizomba\ ticket\ benefit\ stadium|kizomba\ ticket\ benefits\ stadium|kizomba\ ticket\ benefit\ venue|kizomba\ ticket\ benefits\ venue|kizomba\ ticket\ benefit\ campus|kizomba\ ticket\ benefits\ campus|kizomba\ ticket\ benefit\ facility|kizomba\ ticket\ benefits\ facility|kizomba\ ticket\ benefit\ complex|kizomba\ ticket\ benefits\ complex|kizomba\ ticket\ benefit\ pavilion|kizomba\ ticket\ benefits\ pavilion|kizomba\ ticket\ benefit\ terrace|kizomba\ ticket\ benefits\ terrace|kizomba\ ticket\ benefit\ balcony|kizomba\ ticket\ benefits\ balcony|kizomba\ ticket\ benefit\ deck|kizomba\ ticket\ benefits\ deck|kizomba\ ticket\ benefit\ patio|kizomba\ ticket\ benefits\ patio|kizomba\ ticket\ benefit\ \$4500|kizomba\ ticket\ benefits\ \$4500|kizomba\ ticket\ benefit\ worth\ \$4500|kizomba\ ticket\ benefits\ worth\ \$4500|kizomba\ ticket\ benefit\ up\ to\ \$4500|kizomba\ ticket\ benefits\ up\ to\ \$4500|kizomba\ ticket\ benefit\ \$825|kizomba\ ticket\ benefits\ \$825|kizomba\ ticket\ benefit\ \$875|kizomba\ ticket\ benefits\ \$875|kizomba\ ticket\ benefit\ each\ quarter|kizomba\ ticket\ benefits\ each\ quarter|kizomba\ ticket\ benefit\ per\ quarter|kizomba\ ticket\ benefits\ per\ quarter|kizomba\ ticket\ benefit\ every\ semester|kizomba\ ticket\ benefits\ every\ semester|kizomba\ ticket\ benefit\ each\ semester|kizomba\ ticket\ benefits\ each\ semester|kizomba\ ticket\ benefit\ per\ semester|kizomba\ ticket\ benefits\ per\ semester|kizomba\ ticket\ benefit\ every\ trimester|kizomba\ ticket\ benefits\ every\ trimester|kizomba\ ticket\ benefit\^|kizomba\ ticket\ benefits\^|kizomba\ ticket\ benefit\#|kizomba\ ticket\ benefits\#|kizomba\ ticket\ benefit@|kizomba\ ticket\ benefits@|•kizomba\ ticket\ benefit|•kizomba\ ticket\ benefits|\*\ kizomba\ ticket\ benefit|\*\ kizomba\ ticket\ benefits|>\ kizomba\ ticket\ benefit|>\ kizomba\ ticket\ benefits|—\ kizomba\ ticket\ benefit|—\ kizomba\ ticket\ benefits|–\ kizomba\ ticket\ benefit|–\ kizomba\ ticket\ benefits|enjoy\ kizomba\ ticket\ benefit|enjoy\ kizomba\ ticket\ benefits|enjoy\ kizomba\ ticket\ benefit\ program|enjoy\ kizomba\ ticket\ benefits\ program|get\ kizomba\ ticket\ benefit|get\ kizomba\ ticket\ benefits|get\ kizomba\ ticket\ benefit\ program|get\ kizomba\ ticket\ benefits\ program|receive\ kizomba\ ticket\ benefit|receive\ kizomba\ ticket\ benefits|receive\ kizomba\ ticket\ benefit\ program|receive\ kizomba\ ticket\ benefits\ program|offering\ kizomba\ ticket\ benefit|offering\ kizomba\ ticket\ benefits|offering\ kizomba\ ticket\ benefit\ program|offering\ kizomba\ ticket\ benefits\ program|providing\ kizomba\ ticket\ benefit|providing\ kizomba\ ticket\ benefits|providing\ kizomba\ ticket\ benefit\ program|providing\ kizomba\ ticket\ benefits\ program|featuring\ kizomba\ ticket\ benefit|featuring\ kizomba\ ticket\ benefits|featuring\ kizomba\ ticket\ benefit\ program|featuring\ kizomba\ ticket\ benefits\ program|kizomba\ ticket\ benefit\ \&\ rewards|kizomba\ ticket\ benefits\ \&\ rewards|kizomba\ ticket\ benefit\ \+\ rewards|kizomba\ ticket\ benefits\ \+\ rewards|kizomba\ ticket\ benefit\ \&\ savings|kizomba\ ticket\ benefits\ \&\ savings|kizomba\ ticket\ benefit\ \+\ savings|kizomba\ ticket\ benefits\ \+\ savings|kizomba\ ticket\ benefit\ \&\ discounts|kizomba\ ticket\ benefits\ \&\ discounts|kizomba\ ticket\ benefit\ \+\ discounts|kizomba\ ticket\ benefits\ \+\ discounts|‹kizomba\ ticket\ benefit›|‹kizomba\ ticket\ benefits›|„kizomba\ ticket\ benefit“|„kizomba\ ticket\ benefits“|〈kizomba\ ticket\ benefit〉|〈kizomba\ ticket\ benefits〉|​kizomba\ ticket\ benefit|​kizomba\ ticket\ benefits|kizomba\ ticket\ benefit​|kizomba\ ticket\ benefits​|⁠kizomba\ ticket\ benefit|⁠kizomba\ ticket\ benefits|kizomba\ ticket\ benefit⁠|kizomba\ ticket\ benefits⁠|﻿kizomba\ ticket\ benefit|﻿kizomba\ ticket\ benefits|kizomba\ ticket\ benefit﻿|kizomba\ ticket\ benefits﻿|great\ kizomba\ ticket\ benefit|great\ kizomba\ ticket\ benefits|great\ kizomba\ ticket\ benefit\ program|discounted\ kizomba\ ticket\ benefit|discounted\ kizomba\ ticket\ benefits|discounted\ kizomba\ ticket\ benefit\ program|employer\-paid\ kizomba\ ticket\ benefit|employer\-paid\ kizomba\ ticket\ benefits|employer\-paid\ kizomba\ ticket\ benefit\ program|company\-paid\ kizomba\ ticket\ benefit|company\-paid\ kizomba\ ticket\ benefits|company\-paid\ kizomba\ ticket\ benefit\ program|exclusive\ kizomba\ ticket\ benefit|exclusive\ kizomba\ ticket\ benefits|exclusive\ kizomba\ ticket\ benefit\ program|premium\ kizomba\ ticket\ benefit|premium\ kizomba\ ticket\ benefits|premium\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ after\ probation|kizomba\ ticket\ benefits\ after\ probation|kizomba\ ticket\ benefit\ for\ part\-time\ employees|kizomba\ ticket\ benefits\ for\ part\-time\ employees|kizomba\ ticket\ benefit\ for\ full\-time\ employees|kizomba\ ticket\ benefits\ for\ full\-time\ employees|kizomba\ ticket\ benefit\?\?|kizomba\ ticket\ benefits\?\?|kizomba\ ticket\ benefits!\?|kizomba\ ticket\ benefit\ for\ customers|kizomba\ ticket\ benefits\ for\ customers|kizomba\ ticket\ benefit\ for\ clients|kizomba\ ticket\ benefits\ for\ clients|kizomba\ ticket\ benefits\ for\ members|kizomba\ ticket\ benefit\ for\ subscribers|kizomba\ ticket\ benefits\ for\ subscribers|kizomba\ ticket\ benefit\ for\ patrons|kizomba\ ticket\ benefits\ for\ patrons|kizomba\ ticket\ benefit\ for\ shoppers|kizomba\ ticket\ benefits\ for\ shoppers|kizomba\ ticket\ benefit\ for\ buyers|kizomba\ ticket\ benefits\ for\ buyers|kizomba\ ticket\ benefit\ for\ users|kizomba\ ticket\ benefits\ for\ users|kizomba\ ticket\ benefit\ studio|kizomba\ ticket\ benefits\ studio|kizomba\ ticket\ benefit\ gymnasium|kizomba\ ticket\ benefits\ gymnasium|kizomba\ ticket\ benefit\ courtyard|kizomba\ ticket\ benefits\ courtyard|kizomba\ ticket\ benefit\ garden|kizomba\ ticket\ benefits\ garden|kizomba\ ticket\ benefit\ rooftop|kizomba\ ticket\ benefits\ rooftop|kizomba\ ticket\ benefit\ clubhouse|kizomba\ ticket\ benefits\ clubhouse|kizomba\ ticket\ benefit\ lodge|kizomba\ ticket\ benefits\ lodge|kizomba\ ticket\ benefit\ resort|kizomba\ ticket\ benefits\ resort|kizomba\ ticket\ benefit\ \$5000|kizomba\ ticket\ benefits\ \$5000|kizomba\ ticket\ benefit\ worth\ \$5000|kizomba\ ticket\ benefits\ worth\ \$5000|kizomba\ ticket\ benefit\ up\ to\ \$5000|kizomba\ ticket\ benefits\ up\ to\ \$5000|kizomba\ ticket\ benefit\ \$925|kizomba\ ticket\ benefits\ \$925|kizomba\ ticket\ benefit\ \$975|kizomba\ ticket\ benefits\ \$975|kizomba\ ticket\ benefit\ per\ annum|kizomba\ ticket\ benefits\ per\ annum|kizomba\ ticket\ benefit\ each\ trimester|kizomba\ ticket\ benefits\ each\ trimester|kizomba\ ticket\ benefit\ per\ trimester|kizomba\ ticket\ benefits\ per\ trimester|kizomba\ ticket\ benefit\ every\ academic\ year|kizomba\ ticket\ benefits\ every\ academic\ year|kizomba\ ticket\ benefit\ each\ academic\ year|kizomba\ ticket\ benefits\ each\ academic\ year|claim\ kizomba\ ticket\ benefit|claim\ kizomba\ ticket\ benefits|redeem\ kizomba\ ticket\ benefit|redeem\ kizomba\ ticket\ benefits|unlock\ kizomba\ ticket\ benefit|unlock\ kizomba\ ticket\ benefits|access\ kizomba\ ticket\ benefit|access\ kizomba\ ticket\ benefits|explore\ kizomba\ ticket\ benefit|explore\ kizomba\ ticket\ benefits|discover\ kizomba\ ticket\ benefit|discover\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ \&\ bonuses|kizomba\ ticket\ benefits\ \&\ bonuses|kizomba\ ticket\ benefit\ \+\ bonuses|kizomba\ ticket\ benefits\ \+\ bonuses|kizomba\ ticket\ benefit\ \&\ offers|kizomba\ ticket\ benefits\ \&\ offers|kizomba\ ticket\ benefit\ \+\ offers|kizomba\ ticket\ benefits\ \+\ offers|kizomba\ ticket\ benefit\ \&\ deals|kizomba\ ticket\ benefits\ \&\ deals|kizomba\ ticket\ benefit\ \+\ deals|kizomba\ ticket\ benefits\ \+\ deals|《kizomba\ ticket\ benefit》|《kizomba\ ticket\ benefits》|「kizomba\ ticket\ benefit」|「kizomba\ ticket\ benefits」|【kizomba\ ticket\ benefit】|【kizomba\ ticket\ benefits】|kizomba\ ticket\ benefit%|kizomba\ ticket\ benefits%|amazing\ kizomba\ ticket\ benefit|amazing\ kizomba\ ticket\ benefits|amazing\ kizomba\ ticket\ benefit\ program|wonderful\ kizomba\ ticket\ benefit|wonderful\ kizomba\ ticket\ benefits|wonderful\ kizomba\ ticket\ benefit\ program|outstanding\ kizomba\ ticket\ benefit|outstanding\ kizomba\ ticket\ benefits|outstanding\ kizomba\ ticket\ benefit\ program|exceptional\ kizomba\ ticket\ benefit|exceptional\ kizomba\ ticket\ benefits|exceptional\ kizomba\ ticket\ benefit\ program|special\ kizomba\ ticket\ benefit|special\ kizomba\ ticket\ benefits|special\ kizomba\ ticket\ benefit\ program|unique\ kizomba\ ticket\ benefit|unique\ kizomba\ ticket\ benefits|unique\ kizomba\ ticket\ benefit\ program|\$200\ kizomba\ ticket\ benefit|\$200\ kizomba\ ticket\ benefits|\$500\ kizomba\ ticket\ benefit|\$500\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ up\ to\ \$500|kizomba\ ticket\ benefits\ up\ to\ \$500|kizomba\ ticket\ benefit\ on\ fridays|kizomba\ ticket\ benefits\ on\ fridays|kizomba\ ticket\ benefit\ on\ weekends|kizomba\ ticket\ benefits\ on\ weekends|kizomba\ ticket\ benefit\ every\ friday|kizomba\ ticket\ benefit\ each\ friday|kizomba\ ticket\ benefit\ for\ athletes|kizomba\ ticket\ benefits\ for\ athletes|kizomba\ ticket\ benefit\ for\ players|kizomba\ ticket\ benefits\ for\ players|kizomba\ ticket\ benefit\ for\ coaches|kizomba\ ticket\ benefits\ for\ coaches|kizomba\ ticket\ benefit\ for\ referees|kizomba\ ticket\ benefits\ for\ referees|kizomba\ ticket\ benefit\ for\ spectators|kizomba\ ticket\ benefits\ for\ spectators|kizomba\ ticket\ benefit\ for\ fans|kizomba\ ticket\ benefits\ for\ fans|kizomba\ ticket\ benefit\ for\ supporters|kizomba\ ticket\ benefits\ for\ supporters|kizomba\ ticket\ benefit\ field|kizomba\ ticket\ benefits\ field|kizomba\ ticket\ benefit\ court|kizomba\ ticket\ benefits\ court|kizomba\ ticket\ benefit\ pitch|kizomba\ ticket\ benefits\ pitch|kizomba\ ticket\ benefit\ rink|kizomba\ ticket\ benefits\ rink|kizomba\ ticket\ benefit\ pool|kizomba\ ticket\ benefits\ pool|kizomba\ ticket\ benefit\ track|kizomba\ ticket\ benefits\ track|kizomba\ ticket\ benefit\ trail|kizomba\ ticket\ benefits\ trail|kizomba\ ticket\ benefit\ beach|kizomba\ ticket\ benefits\ beach|kizomba\ ticket\ benefit\ \$5500|kizomba\ ticket\ benefits\ \$5500|kizomba\ ticket\ benefit\ worth\ \$5500|kizomba\ ticket\ benefits\ worth\ \$5500|kizomba\ ticket\ benefit\ up\ to\ \$5500|kizomba\ ticket\ benefits\ up\ to\ \$5500|kizomba\ ticket\ benefit\ \$1025|kizomba\ ticket\ benefits\ \$1025|kizomba\ ticket\ benefit\ \$1075|kizomba\ ticket\ benefits\ \$1075|kizomba\ ticket\ benefit\ each\ season|kizomba\ ticket\ benefits\ each\ season|kizomba\ ticket\ benefit\ per\ season|kizomba\ ticket\ benefits\ per\ season|kizomba\ ticket\ benefit\ every\ term|kizomba\ ticket\ benefits\ every\ term|kizomba\ ticket\ benefit\ each\ term|kizomba\ ticket\ benefits\ each\ term|kizomba\ ticket\ benefit\ per\ term|kizomba\ ticket\ benefits\ per\ term|join\ kizomba\ ticket\ benefit|join\ kizomba\ ticket\ benefits|try\ kizomba\ ticket\ benefit|try\ kizomba\ ticket\ benefits|book\ kizomba\ ticket\ benefit|book\ kizomba\ ticket\ benefits|reserve\ kizomba\ ticket\ benefit|reserve\ kizomba\ ticket\ benefits|schedule\ kizomba\ ticket\ benefit|schedule\ kizomba\ ticket\ benefits|attend\ kizomba\ ticket\ benefit|attend\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ \&\ prizes|kizomba\ ticket\ benefits\ \&\ prizes|kizomba\ ticket\ benefit\ \+\ prizes|kizomba\ ticket\ benefits\ \+\ prizes|kizomba\ ticket\ benefit\ \&\ gifts|kizomba\ ticket\ benefits\ \&\ gifts|kizomba\ ticket\ benefit\ \+\ gifts|kizomba\ ticket\ benefits\ \+\ gifts|kizomba\ ticket\ benefit\ \&\ treats|kizomba\ ticket\ benefits\ \&\ treats|kizomba\ ticket\ benefit\ \+\ treats|kizomba\ ticket\ benefits\ \+\ treats|〔kizomba\ ticket\ benefit〕|〔kizomba\ ticket\ benefits〕|『kizomba\ ticket\ benefit』|『kizomba\ ticket\ benefits』|kizomba\ ticket\ benefit_|kizomba\ ticket\ benefits_|kizomba\ ticket\ benefit>|kizomba\ ticket\ benefits>|our\ weekly\ kizomba\ ticket\ benefit|our\ weekly\ kizomba\ ticket\ benefits|our\ monthly\ kizomba\ ticket\ benefit|our\ monthly\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefits\ of\ \$75|weekly\ kizomba\ ticket\ benefits\ package|kizomba\ ticket\ benefit\ for\ casual\ staff|kizomba\ ticket\ benefits\ for\ casual\ staff|kizomba\ ticket\ benefit\ for\ agency\ staff|kizomba\ ticket\ benefits\ for\ agency\ staff|kizomba\ ticket\ benefit\ for\ associates|kizomba\ ticket\ benefits\ for\ associates|kizomba\ ticket\ benefit\ for\ consultants|kizomba\ ticket\ benefits\ for\ consultants|kizomba\ ticket\ benefit\ for\ bar\ staff|kizomba\ ticket\ benefits\ for\ bar\ staff|kizomba\ ticket\ benefit\ for\ leadership|kizomba\ ticket\ benefits\ for\ leadership|kizomba\ ticket\ benefit\ for\ supervisors|kizomba\ ticket\ benefits\ for\ supervisors|kizomba\ ticket\ benefit\ of\ 200\ dollars|kizomba\ ticket\ benefits\ of\ 200\ dollars|kizomba\ ticket\ benefit\ for\ employees\ only|kizomba\ ticket\ benefits\ for\ employees\ only|kizomba\ ticket\ benefit\ up\ to\ \$50|kizomba\ ticket\ benefits\ up\ to\ \$50|kizomba\ ticket\ benefit\ \$50|kizomba\ ticket\ benefits\ \$50|kizomba\ ticket\ benefit\ \-\ free|kizomba\ ticket\ benefits\ \-\ free|kizomba\ ticket\ benefit\ starting\ now|kizomba\ ticket\ benefits\ starting\ now|unlimited\ kizomba\ ticket\ benefit|unlimited\ kizomba\ ticket\ benefits|unlimited\ kizomba\ ticket\ benefit\ program|full\ kizomba\ ticket\ benefit|full\ kizomba\ ticket\ benefits|full\ kizomba\ ticket\ benefit\ program|comprehensive\ kizomba\ ticket\ benefit|comprehensive\ kizomba\ ticket\ benefits|comprehensive\ kizomba\ ticket\ benefit\ program|onsite\ kizomba\ ticket\ benefit|onsite\ kizomba\ ticket\ benefits|onsite\ kizomba\ ticket\ benefit\ program|on\-site\ kizomba\ ticket\ benefit|on\-site\ kizomba\ ticket\ benefits|on\-site\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ programme|kizomba\ ticket\ benefits\ programme|kizomba\ ticket\ benefit\ programmes|kizomba\ ticket\ benefit\ \(annual\)|kizomba\ ticket\ benefits\ \(annual\)|kizomba\ ticket\ benefit\ covered|kizomba\ ticket\ benefits\ covered|kizomba\ ticket\ benefit\ upon\ joining|kizomba\ ticket\ benefits\ upon\ joining|kizomba\ ticket\ benefit\ on\ joining|kizomba\ ticket\ benefit\ when\ you\ join|kizomba\ ticket\ benefit\ program:|kizomba\ ticket\ benefit\ program\?|kizomba\ ticket\ benefits\ program:|\*\*kizomba\ ticket\ benefit\ program\*\*|\*kizomba\ ticket\ benefit\ program\*|kizomba\ ticket\ benefit\ deals|kizomba\ ticket\ benefit\ offers|kizomba\ ticket\ benefits\ deals|kizomba\ ticket\ benefits\ offers|kizomba\ ticket\ benefit\ included\?|kizomba\ ticket\ benefits\ included\?|kizomba\ ticket\ benefit\ guaranteed|kizomba\ ticket\ benefits\ guaranteed|kizomba\ ticket\ benefit\ on\ us|kizomba\ ticket\ benefits\ on\ us|kizomba\ ticket\ benefit\ too|kizomba\ ticket\ benefits\ too|kizomba\ ticket\ benefit\ in\ pay|kizomba\ ticket\ benefits\ in\ pay|kizomba\ ticket\ benefit\ \(level\ 2\)|kizomba\ ticket\ benefits\ \(level\ 2\)|kizomba\ ticket\ benefit\ level\ 2|kizomba\ ticket\ benefits\ level\ 2|kizomba\ ticket\ benefit\ \(level\ 3\)|kizomba\ ticket\ benefit\ level\ 3|kizomba\ ticket\ benefit\ \(optional\)|kizomba\ ticket\ benefits\ \(optional\)|kizomba\ ticket\ benefit\ \(voluntary\)|kizomba\ ticket\ benefits\ \(voluntary\)|kizomba\ ticket\ benefit\ \(elective\)|kizomba\ ticket\ benefits\ \(elective\)|kizomba\ ticket\ benefit\ \(extra\)|kizomba\ ticket\ benefits\ \(extra\)|kizomba\ ticket\ benefit\ \(bonus\)|kizomba\ ticket\ benefits\ \(bonus\)|kizomba\ ticket\ benefit\ \(additional\)|kizomba\ ticket\ benefits\ \(additional\)|kizomba\ ticket\ benefit\ \(available\)|kizomba\ ticket\ benefits\ \(available\)|kizomba\ ticket\ benefit\ \(offered\)|kizomba\ ticket\ benefits\ \(offered\)|kizomba\ ticket\ benefit\ \(provided\)|kizomba\ ticket\ benefits\ \(provided\)|kizomba\ ticket\ benefit\ \(complimentary\)|kizomba\ ticket\ benefits\ \(complimentary\)|kizomba\ ticket\ benefit\ \(free\ of\ charge\)|kizomba\ ticket\ benefits\ \(free\ of\ charge\)|kizomba\ ticket\ benefit\ \(at\ no\ cost\)|kizomba\ ticket\ benefits\ \(at\ no\ cost\)|kizomba\ ticket\ benefit\ \(where\ applicable\)|kizomba\ ticket\ benefits\ \(where\ applicable\)|kizomba\ ticket\ benefit\ \(subject\ to\ availability\)|kizomba\ ticket\ benefits\ \(subject\ to\ availability\)|kizomba\ ticket\ benefit\ \(terms\ apply\)|kizomba\ ticket\ benefits\ \(terms\ apply\)|kizomba\ ticket\ benefit\ optional|kizomba\ ticket\ benefits\ optional|optional\ kizomba\ ticket\ benefit|optional\ kizomba\ ticket\ benefits|kizomba\ ticket\ optional\ benefit|kizomba\ ticket\ optional\ benefits|kizomba\ ticket\ benefit\ as\ an\ extra|kizomba\ ticket\ benefits\ as\ an\ extra|kizomba\ ticket\ benefit\ as\ a\ bonus|kizomba\ ticket\ benefits\ as\ a\ bonus|kizomba\ ticket\ benefit\ where\ applicable|kizomba\ ticket\ benefits\ where\ applicable|kizomba\ ticket\ benefit\ subject\ to\ availability|kizomba\ ticket\ benefits\ subject\ to\ availability|kizomba\ ticket\ benefit\ terms\ apply|kizomba\ ticket\ benefits\ terms\ apply|kizomba\ ticket\ benefit\ at\ no\ extra\ cost|kizomba\ ticket\ benefits\ at\ no\ extra\ cost|kizomba\ ticket\ benefit\ free\ of\ charge|kizomba\ ticket\ benefits\ free\ of\ charge|kizomba\ ticket\ benefit\ at\ no\ charge|kizomba\ ticket\ benefits\ at\ no\ charge|kizomba\ ticket\ benefit\ as\ part\ of\ compensation|kizomba\ ticket\ benefits\ as\ part\ of\ compensation|kizomba\ ticket\ benefit\ available\ now|kizomba\ ticket\ benefits\ available\ now|kizomba\ ticket\ benefit\ to\ employees|kizomba\ ticket\ benefits\ to\ employees|kizomba\ ticket\ benefit\ offering|kizomba\ ticket\ benefits\ offering|kizomba\ ticket\ benefit\ as\ well|kizomba\ ticket\ benefits\ as\ well|kizomba\ ticket\ benefit\ daily|kizomba\ ticket\ benefits\ daily|kizomba\ ticket\ benefit\ at\ work|kizomba\ ticket\ benefits\ at\ work|kizomba\ ticket\ benefit\ on\ site|kizomba\ ticket\ benefits\ on\ site|kizomba\ ticket\ benefit\ program\ at\ work|kizomba\ ticket\ benefit\ program\ on\ site|kizomba\ ticket\ benefit—included|kizomba\ ticket\ benefits—included|kizomba\ ticket\ benefit\ \&\ program|kizomba\ ticket\ benefits\ \&\ program|kizomba\ ticket\ benefit\ \(no\ cost\)|kizomba\ ticket\ benefits\ \(no\ cost\)|kizomba\ ticket\ benefit\ for\ the\ season|kizomba\ ticket\ benefits\ for\ the\ season|kizomba\ ticket\ benefit\ annual|kizomba\ ticket\ benefits\ annual|eligible\ for\ kizomba\ ticket\ benefit|eligible\ for\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ eligible|kizomba\ ticket\ benefits\ eligible|free\ kizomba\ ticket\ benefit\ \(optional\)|free\ kizomba\ ticket\ benefits\ \(optional\)|kizomba\ ticket\ benefit\ \(perk\)|kizomba\ ticket\ benefits\ \(perk\)|kizomba\ ticket\ benefit\ \(yearly\)|kizomba\ ticket\ benefits\ \(yearly\)|kizomba\ ticket\ benefit\ \(seasonal\)|kizomba\ ticket\ benefits\ \(seasonal\)|kizomba\ ticket\ benefit\ \(unlimited\)|kizomba\ ticket\ benefits\ \(unlimited\)|kizomba\ ticket\ benefit\ \(for\ all\)|kizomba\ ticket\ benefits\ \(for\ all\)|kizomba\ ticket\ benefit\ \(season\)|kizomba\ ticket\ benefits\ \(season\)|kizomba\ ticket\ benefit\ for\ cousin|kizomba\ ticket\ benefits\ for\ cousin|kizomba\ ticket\ benefit\ for\ son|kizomba\ ticket\ benefits\ for\ son|kizomba\ ticket\ benefit\ for\ daughter|kizomba\ ticket\ benefits\ for\ daughter|kizomba\ ticket\ benefit\ for\ brother|kizomba\ ticket\ benefits\ for\ brother|kizomba\ ticket\ benefit\ for\ sister|kizomba\ ticket\ benefits\ for\ sister|kizomba\ ticket\ benefit\ for\ husband|kizomba\ ticket\ benefits\ for\ husband|kizomba\ ticket\ benefit\ for\ wife|kizomba\ ticket\ benefits\ for\ wife|kizomba\ ticket\ benefit\ for\ niece|kizomba\ ticket\ benefits\ for\ niece|kizomba\ ticket\ benefit\ for\ nephew|kizomba\ ticket\ benefits\ for\ nephew|kizomba\ ticket\ benefit\ for\ uncle|kizomba\ ticket\ benefits\ for\ uncle|kizomba\ ticket\ benefit\ for\ aunt|kizomba\ ticket\ benefits\ for\ aunt|kizomba\ ticket\ benefit\ for\ grandchild|kizomba\ ticket\ benefits\ for\ grandchild|kizomba\ ticket\ benefit\ for\ sibling|kizomba\ ticket\ benefits\ for\ sibling|kizomba\ ticket\ benefit\ for\ parent|kizomba\ ticket\ benefits\ for\ parent|kizomba\ ticket\ benefit\ for\ mother|kizomba\ ticket\ benefits\ for\ mother|kizomba\ ticket\ benefit\ for\ father|kizomba\ ticket\ benefits\ for\ father|kizomba\ ticket\ benefit\ for\ child|kizomba\ ticket\ benefits\ for\ child|kizomba\ ticket\ benefit\ for\ spouse|kizomba\ ticket\ benefits\ for\ spouse|kizomba\ ticket\ benefit\ for\ partner|kizomba\ ticket\ benefits\ for\ partner|kizomba\ ticket\ benefit\ for\ dependent|kizomba\ ticket\ benefits\ for\ dependent|kizomba\ ticket\ benefit\ for\ retiree|kizomba\ ticket\ benefits\ for\ retiree|kizomba\ ticket\ benefit\ for\ veteran|kizomba\ ticket\ benefits\ for\ veteran|kizomba\ ticket\ benefit\ for\ senior|kizomba\ ticket\ benefits\ for\ senior|kizomba\ ticket\ benefit\ for\ grandparent|kizomba\ ticket\ benefits\ for\ grandparent|kizomba\ ticket\ benefit\ for\ toddler|kizomba\ ticket\ benefits\ for\ toddler|kizomba\ ticket\ benefit\ for\ infant|kizomba\ ticket\ benefits\ for\ infant|kizomba\ ticket\ benefit\ for\ baby|kizomba\ ticket\ benefits\ for\ baby|kizomba\ ticket\ benefit\ for\ teen|kizomba\ ticket\ benefits\ for\ teen|kizomba\ ticket\ benefit\ for\ teenager|kizomba\ ticket\ benefits\ for\ teenager|kizomba\ ticket\ benefit\ for\ adult|kizomba\ ticket\ benefits\ for\ adult|kizomba\ ticket\ benefit\ for\ woman|kizomba\ ticket\ benefits\ for\ woman|kizomba\ ticket\ benefit\ for\ man|kizomba\ ticket\ benefits\ for\ man|kizomba\ ticket\ benefit\ for\ girl|kizomba\ ticket\ benefits\ for\ girl|kizomba\ ticket\ benefit\ for\ boy|kizomba\ ticket\ benefits\ for\ boy|kizomba\ ticket\ benefit\ for\ your\ family|kizomba\ ticket\ benefits\ for\ your\ family|kizomba\ ticket\ benefit\ for\ family|kizomba\ ticket\ benefits\ for\ family|kizomba\ ticket\ benefit\ for\ your\ friends|kizomba\ ticket\ benefits\ for\ your\ friends|kizomba\ ticket\ benefit\ program\ included|kizomba\ ticket\ benefits\ program\ included|kizomba\ ticket\ benefit\ package\ included|kizomba\ ticket\ benefits\ package\ included|kizomba\ ticket\ benefit\ plan\ included|kizomba\ ticket\ benefits\ plan\ included|kizomba\ ticket\ benefit\ for\ coworkers|kizomba\ ticket\ benefits\ for\ coworkers|kizomba\ ticket\ benefit\ for\ co\-workers|kizomba\ ticket\ benefits\ for\ co\-workers|kizomba\ ticket\ benefit\ for\ coworker|kizomba\ ticket\ benefits\ for\ coworker|kizomba\ ticket\ benefit\ tomorrow|kizomba\ ticket\ benefits\ tomorrow|kizomba\ ticket\ benefit\ forever|kizomba\ ticket\ benefits\ forever|kizomba\ ticket\ benefit\ plus|kizomba\ ticket\ benefits\ plus|kizomba\ ticket\ benefit\ tonight|kizomba\ ticket\ benefits\ tonight|kizomba\ ticket\ benefit\ always|kizomba\ ticket\ benefits\ always|kizomba\ ticket\ benefit\ gym|kizomba\ ticket\ benefits\ gym|kizomba\ ticket\ benefit\ \(gym\)|kizomba\ ticket\ benefits\ \(gym\)|kizomba\ ticket\ benefit\ for\ friend|kizomba\ ticket\ benefits\ for\ friend|kizomba\ ticket\ benefit\ for\ friends|kizomba\ ticket\ benefits\ for\ friends|kizomba\ ticket\ benefit\ for\ grandma|kizomba\ ticket\ benefits\ for\ grandma|kizomba\ ticket\ benefit\ for\ grandpa|kizomba\ ticket\ benefits\ for\ grandpa|kizomba\ ticket\ benefit\ for\ roommate|kizomba\ ticket\ benefits\ for\ roommate|kizomba\ ticket\ benefit\ for\ boyfriend|kizomba\ ticket\ benefits\ for\ boyfriend|kizomba\ ticket\ benefit\ for\ girlfriend|kizomba\ ticket\ benefits\ for\ girlfriend|kizomba\ ticket\ benefit\ of\ \$650|kizomba\ ticket\ benefits\ of\ \$650|kizomba\ ticket\ benefit\ worth\ \$650|kizomba\ ticket\ benefits\ worth\ \$650|kizomba\ ticket\ benefit\ up\ to\ \$650|kizomba\ ticket\ benefits\ up\ to\ \$650|kizomba\ ticket\ benefit\ \$650|kizomba\ ticket\ benefits\ \$650|kizomba\ ticket\ benefit\ of\ \$750|kizomba\ ticket\ benefits\ of\ \$750|kizomba\ ticket\ benefit\ worth\ \$750|kizomba\ ticket\ benefits\ worth\ \$750|kizomba\ ticket\ benefit\ up\ to\ \$750|kizomba\ ticket\ benefits\ up\ to\ \$750|kizomba\ ticket\ benefit\ \$750|kizomba\ ticket\ benefits\ \$750|kizomba\ ticket\ benefit\ of\ \$850|kizomba\ ticket\ benefits\ of\ \$850|kizomba\ ticket\ benefit\ worth\ \$850|kizomba\ ticket\ benefits\ worth\ \$850|kizomba\ ticket\ benefit\ up\ to\ \$850|kizomba\ ticket\ benefits\ up\ to\ \$850|kizomba\ ticket\ benefit\ \$850|kizomba\ ticket\ benefits\ \$850|kizomba\ ticket\ benefit\ \(pool\)|kizomba\ ticket\ benefits\ \(pool\)|kizomba\ ticket\ benefit\ \(court\)|kizomba\ ticket\ benefits\ \(court\)|kizomba\ ticket\ benefit\ \(field\)|kizomba\ ticket\ benefits\ \(field\)|kizomba\ ticket\ benefit\ \(track\)|kizomba\ ticket\ benefits\ \(track\)|kizomba\ ticket\ benefit\ \(rink\)|kizomba\ ticket\ benefits\ \(rink\)|kizomba\ ticket\ benefit\ \(studio\)|kizomba\ ticket\ benefits\ \(studio\)|kizomba\ ticket\ benefit"|kizomba\ ticket\ benefits"|kizomba\ ticket\ benefit'|kizomba\ ticket\ benefits'|kizomba\ ticket\ benefit\]|kizomba\ ticket\ benefits\]|kizomba\ ticket\ benefit\}|kizomba\ ticket\ benefits\}|kizomba\ ticket\ benefit”|kizomba\ ticket\ benefits”|kizomba\ ticket\ benefit’|kizomba\ ticket\ benefits’|kizomba\ ticket\ benefit»|kizomba\ ticket\ benefits»|employer\ kizomba\ ticket\ benefit|employer\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ paid|kizomba\ ticket\ benefits\ paid|kizomba\ ticket\ benefit\ quarterly|kizomba\ ticket\ benefits\ quarterly|kizomba\ ticket\ benefit\ 2x\ a\ month|kizomba\ ticket\ benefits\ 2x\ a\ month|kizomba\ ticket\ benefit\ 2x\ per\ month|kizomba\ ticket\ benefits\ 2x\ per\ month|kizomba\ ticket\ benefit\ 2x\ monthly|kizomba\ ticket\ benefits\ 2x\ monthly|\-\ kizomba\ ticket\ benefit|\-\ kizomba\ ticket\ benefits|•\ kizomba\ ticket\ benefit|•\ kizomba\ ticket\ benefits|·\ kizomba\ ticket\ benefit|·\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ —|kizomba\ ticket\ benefits\ —|kizomba\ ticket\ benefit\ •|kizomba\ ticket\ benefits\ •|kizomba\ ticket\ benefit\ \(sauna\)|kizomba\ ticket\ benefits\ \(sauna\)|kizomba\ ticket\ benefit\ \(spa\)|kizomba\ ticket\ benefits\ \(spa\)|kizomba\ ticket\ benefit\ sauna|kizomba\ ticket\ benefits\ sauna|kizomba\ ticket\ benefit\ spa|kizomba\ ticket\ benefits\ spa|kizomba\ ticket\ benefit\ for\ pets|kizomba\ ticket\ benefits\ for\ pets|kizomba\ ticket\ benefit\ for\ pet|kizomba\ ticket\ benefits\ for\ pet|kizomba\ ticket\ benefit\ plus\ perks|kizomba\ ticket\ benefits\ plus\ perks|kizomba\ ticket\ benefit\ plus\ benefits|kizomba\ ticket\ benefits\ plus\ benefits|kizomba\ ticket\ benefit\ plus\ extras|kizomba\ ticket\ benefits\ plus\ extras|kizomba\ ticket\ benefit\ plus\ rewards|kizomba\ ticket\ benefits\ plus\ rewards|kizomba\ ticket\ benefit\ plus\ bonuses|kizomba\ ticket\ benefits\ plus\ bonuses|kizomba\ ticket\ benefit\ of\ \$450|kizomba\ ticket\ benefits\ of\ \$450|kizomba\ ticket\ benefit\ worth\ \$450|kizomba\ ticket\ benefits\ worth\ \$450|kizomba\ ticket\ benefit\ up\ to\ \$450|kizomba\ ticket\ benefits\ up\ to\ \$450|kizomba\ ticket\ benefit\ \$450|kizomba\ ticket\ benefits\ \$450|kizomba\ ticket\ benefit\ of\ \$550|kizomba\ ticket\ benefits\ of\ \$550|kizomba\ ticket\ benefit\ worth\ \$550|kizomba\ ticket\ benefits\ worth\ \$550|kizomba\ ticket\ benefit\ up\ to\ \$550|kizomba\ ticket\ benefits\ up\ to\ \$550|kizomba\ ticket\ benefit\ \$550|kizomba\ ticket\ benefits\ \$550|kizomba\ ticket\ benefit\ of\ \$350|kizomba\ ticket\ benefits\ of\ \$350|kizomba\ ticket\ benefit\ worth\ \$350|kizomba\ ticket\ benefits\ worth\ \$350|kizomba\ ticket\ benefit\ up\ to\ \$350|kizomba\ ticket\ benefits\ up\ to\ \$350|kizomba\ ticket\ benefit\ \$350|kizomba\ ticket\ benefits\ \$350|\$350\ kizomba\ ticket\ benefit|\$350\ kizomba\ ticket\ benefits|up\ to\ \$350\ kizomba\ ticket\ benefit|up\ to\ \$350\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ of\ \$1050|kizomba\ ticket\ benefits\ of\ \$1050|kizomba\ ticket\ benefit\ worth\ \$1050|kizomba\ ticket\ benefits\ worth\ \$1050|kizomba\ ticket\ benefit\ up\ to\ \$1050|kizomba\ ticket\ benefits\ up\ to\ \$1050|kizomba\ ticket\ benefit\ \$1050|kizomba\ ticket\ benefits\ \$1050|\$1050\ kizomba\ ticket\ benefit|\$1050\ kizomba\ ticket\ benefits|up\ to\ \$1050\ kizomba\ ticket\ benefit|up\ to\ \$1050\ kizomba\ ticket\ benefits|kizomba\ ticket\ benefit\ for\ dogs|kizomba\ ticket\ benefits\ for\ dogs|kizomba\ ticket\ benefit\ for\ cats|kizomba\ ticket\ benefits\ for\ cats|kizomba\ ticket\ benefit\ for\ pet\ owners|kizomba\ ticket\ benefits\ for\ pet\ owners|kizomba\ ticket\ benefit\ \(dogs\)|kizomba\ ticket\ benefits\ \(dogs\)|kizomba\ ticket\ benefit\ \(cats\)|kizomba\ ticket\ benefits\ \(cats\)|kizomba\ ticket\ benefit\ 3x\ a\ month|kizomba\ ticket\ benefits\ 3x\ a\ month|kizomba\ ticket\ benefit\ 3x\ per\ month|kizomba\ ticket\ benefits\ 3x\ per\ month|kizomba\ ticket\ benefit\ 3x\ monthly|kizomba\ ticket\ benefits\ 3x\ monthly|kizomba\ ticket\ benefit\ twice\ per\ month|kizomba\ ticket\ benefits\ twice\ per\ month|kizomba\ ticket\ benefit\ once\ per\ month|kizomba\ ticket\ benefits\ once\ per\ month|kizomba\ ticket\ benefit\ for\ teams|kizomba\ ticket\ benefits\ for\ teams|kizomba\ ticket\ benefit\ for\ the\ teams|kizomba\ ticket\ benefits\ for\ the\ teams|kizomba\ ticket\ benefit\ payment|kizomba\ ticket\ benefits\ payment|kizomba\ ticket\ benefit\ payments|kizomba\ ticket\ benefits\ payments|kizomba\ ticket\ benefit\ contribution|kizomba\ ticket\ benefits\ contribution|kizomba\ ticket\ benefit\ contributions|kizomba\ ticket\ benefits\ contributions|kizomba\ ticket\ benefit\ program\ \$400|kizomba\ ticket\ benefits\ program\ \$400|kizomba\ ticket\ benefit\ package\ \$400|kizomba\ ticket\ benefits\ package\ \$400|kizomba\ ticket\ benefit\ plan\ \$400|kizomba\ ticket\ benefits\ plan\ \$400|kizomba\ ticket\ benefit\ program\ worth\ \$400|kizomba\ ticket\ benefits\ program\ worth\ \$400|kizomba\ ticket\ benefit\ package\ worth\ \$400|kizomba\ ticket\ benefits\ package\ worth\ \$400|free\ kizomba\ ticket\ benefit\ \$400|free\ kizomba\ ticket\ benefits\ \$400|kizomba\ ticket\ benefit\ for\ staff\?|kizomba\ ticket\ benefits\ for\ staff\?|kizomba\ ticket\ benefit\ for\ employees\?|kizomba\ ticket\ benefits\ for\ employees\?|kizomba\ ticket\ benefit\ for\ staff:|kizomba\ ticket\ benefits\ for\ staff:|kizomba\ ticket\ benefit\ for\ employees:|kizomba\ ticket\ benefits\ for\ employees:|kizomba\ ticket\ benefit\ for\ team\?|kizomba\ ticket\ benefits\ for\ team\?|kizomba\ ticket\ benefit\ for\ teams\?|kizomba\ ticket\ benefits\ for\ teams\?|kizomba\ ticket\ benefits\ for\ directors|kizomba\ ticket\ benefits\ on\ joining|the\ kizomba\ ticket\ benefits\ for\ employees|kizomba\ ticket\ benefits\ package\ provided|kizomba\ ticket\ benefits\ for\ gig\ workers|kizomba\ ticket\ benefits\ worth\ \$200|kizomba\ ticket\ benefits\ program\ on\ site|kizomba\ ticket\ benefit\ \$250|kizomba\ ticket\ benefit\ for\ ferrets|kizomba\ ticket\ benefits\ for\ ferrets|kizomba\ ticket\ benefit\ administration|kizomba\ ticket\ benefits\ administration|kizomba\ ticket\ benefit\ provided\ monthly|kizomba\ ticket\ benefits\ provided\ monthly|kizomba\ ticket\ benefits\ for\ nurses|kizomba\ ticket\ benefits\ for\ drivers|kizomba\ ticket\ benefit\ for\ all\ nurses|kizomba\ ticket\ benefits\ for\ all\ nurses|kizomba\ ticket\ benefit\ of\ \$12345|kizomba\ ticket\ benefits\ of\ \$12345|kizomba\ ticket\ benefit\ worth\ \$12345|kizomba\ ticket\ benefits\ worth\ \$12345|kizomba\ ticket\ benefit\ up\ to\ \$12345|kizomba\ ticket\ benefits\ up\ to\ \$12345|kizomba\ ticket\ benefit\ \$12345|kizomba\ ticket\ benefits\ \$12345|\$12345\ kizomba\ ticket\ benefit|\$12345\ kizomba\ ticket\ benefits|up\ to\ \$12345\ kizomba\ ticket\ benefit|up\ to\ \$12345\ kizomba\ ticket\ benefits|a\ kizomba\-ticket\-benefits|a\ kizomba\-ticket\-benefit\ program|a\ kizomba\-ticket\-benefits\ program|a\ kizomba\-ticket\-benefit\ plan|a\ kizomba\-ticket\-benefits\ plan|a\ kizomba\-ticket\-benefit\ package|a\ kizomba\-ticket\-benefits\ package|the\ kizomba\-ticket\-benefit\ program|the\ kizomba\-ticket\-benefits\ program|the\ kizomba\-ticket\-benefit\ plan|the\ kizomba\-ticket\-benefits\ plan|the\ kizomba\-ticket\-benefit\ package|the\ kizomba\-ticket\-benefits\ package|complimentary\ kizomba\ ticket\ benefit\ for\ volunteers|complimentary\ kizomba\ ticket\ benefits\ for\ volunteers|complimentary\ kizomba\ ticket\ benefit\ for\ dependents|complimentary\ kizomba\ ticket\ benefits\ for\ dependents|complimentary\ kizomba\ ticket\ benefit\ for\ staff|complimentary\ kizomba\ ticket\ benefits\ for\ staff|complimentary\ kizomba\ ticket\ benefit\ for\ employees|complimentary\ kizomba\ ticket\ benefits\ for\ employees|complimentary\ kizomba\-ticket\-benefit|complimentary\ kizomba\-ticket\-benefits|yearly\ kizomba\ ticket\ benefit\ for\ volunteers|yearly\ kizomba\ ticket\ benefits\ for\ volunteers|yearly\ kizomba\ ticket\ benefit\ for\ dependents|yearly\ kizomba\ ticket\ benefits\ for\ dependents|yearly\ kizomba\ ticket\ benefit\ for\ staff|yearly\ kizomba\ ticket\ benefits\ for\ staff|yearly\ kizomba\ ticket\ benefit\ for\ employees|yearly\ kizomba\ ticket\ benefits\ for\ employees|yearly\ kizomba\-ticket\-benefit|yearly\ kizomba\-ticket\-benefits|kizomba\ ticket\ benefit\ for\ all\ volunteers|kizomba\ ticket\ benefits\ for\ all\ volunteers|kizomba\ ticket\ benefit\ for\ all\ dependents|kizomba\ ticket\ benefits\ for\ all\ dependents|kizomba\ ticket\ benefit\ program\ for\ volunteers|kizomba\ ticket\ benefits\ program\ for\ volunteers|kizomba\ ticket\ benefit\ program\ for\ dependents|kizomba\ ticket\ benefits\ program\ for\ dependents|kizomba\ ticket\ benefit\ plan\ for\ volunteers|kizomba\ ticket\ benefits\ plan\ for\ volunteers|kizomba\ ticket\ benefit\ plan\ for\ dependents|kizomba\ ticket\ benefits\ plan\ for\ dependents|the\ kizomba\ ticket\-benefit|free\ kizomba\-ticket\-benefit|free\ kizomba\-ticket\-benefits|monthly\ kizomba\-ticket\-benefit|monthly\ kizomba\-ticket\-benefits|our\ kizomba\-ticket\-benefit|our\ kizomba\-ticket\-benefits|your\ kizomba\-ticket\-benefit|your\ kizomba\-ticket\-benefits|with\ kizomba\-ticket\-benefit|with\ kizomba\-ticket\-benefits|includes\ kizomba\-ticket\-benefit|includes\ kizomba\-ticket\-benefits|includes\ a\ kizomba\-ticket\-benefit|includes\ a\ kizomba\-ticket\-benefits|includes\ the\ kizomba\-ticket\-benefit|includes\ the\ kizomba\-ticket\-benefits|with\ a\ kizomba\-ticket\-benefit|with\ a\ kizomba\-ticket\-benefits|with\ the\ kizomba\-ticket\-benefit|with\ the\ kizomba\-ticket\-benefits|free\ kizomba\ ticket\-benefit|free\ kizomba\ ticket\-benefits|monthly\ kizomba\ ticket\-benefit|monthly\ kizomba\ ticket\-benefits|our\ kizomba\ ticket\-benefit|our\ kizomba\ ticket\-benefits|kizomba\-ticket\-benefit\ program|kizomba\-ticket\-benefits\ program|free\ kizomba\-ticket\-benefit\ program|monthly\ kizomba\-ticket\-benefit\ program|kizomba\-ticket\-benefit\ plan|kizomba\-ticket\-benefits\ plan|free\ kizomba\-ticket\-benefit\ plan|monthly\ kizomba\-ticket\-benefit\ plan|kizomba\-ticket\-benefit\ package|kizomba\-ticket\-benefits\ package|free\ kizomba\-ticket\-benefit\ package|monthly\ kizomba\-ticket\-benefit\ package|\(kizomba\-ticket\-benefit\)|\(kizomba\-ticket\-benefits\)|\(kizomba\ ticket\ benefits\)|\(kizomba\-ticket\ benefit\)|\(kizomba\-ticket\ benefits\)|kizomba\-ticket\-benefit\.\.\.|kizomba\-ticket\-benefits\.\.\.|excellent\ kizomba\ ticket\ benefit|excellent\ kizomba\ ticket\ benefits|excellent\ kizomba\-ticket\-benefit|excellent\ kizomba\-ticket\-benefits|generous\ kizomba\-ticket\-benefit|generous\ kizomba\-ticket\-benefits|a\ generous\ kizomba\ ticket\ benefit|a\ generous\ kizomba\ ticket\ benefits|a\ generous\ kizomba\-ticket\-benefit|a\ generous\ kizomba\-ticket\-benefits|the\ generous\ kizomba\ ticket\ benefit|the\ generous\ kizomba\ ticket\ benefits|the\ generous\ kizomba\-ticket\-benefit|the\ generous\ kizomba\-ticket\-benefits|great\ kizomba\-ticket\-benefit|great\ kizomba\-ticket\-benefits|fantastic\ kizomba\ ticket\ benefit|fantastic\ kizomba\ ticket\ benefits|fantastic\ kizomba\-ticket\-benefit|fantastic\ kizomba\-ticket\-benefits|amazing\ kizomba\-ticket\-benefit|amazing\ kizomba\-ticket\-benefits|superb\ kizomba\ ticket\ benefit|superb\ kizomba\ ticket\ benefits|superb\ kizomba\-ticket\-benefit|superb\ kizomba\-ticket\-benefits|outstanding\ kizomba\-ticket\-benefit|outstanding\ kizomba\-ticket\-benefits|incredible\ kizomba\ ticket\ benefit|incredible\ kizomba\ ticket\ benefits|incredible\ kizomba\-ticket\-benefit|incredible\ kizomba\-ticket\-benefits|kizomba\ ticket\ benefit\ provided\ to\ staff|kizomba\ ticket\ benefits\ provided\ to\ staff|kizomba\ ticket\ benefit\ provided\ to\ employees|kizomba\ ticket\ benefits\ provided\ to\ employees|kizomba\ ticket\ benefit\ provided\ to\ all\ staff|kizomba\ ticket\ benefits\ provided\ to\ all\ staff|kizomba\ ticket\ benefit\ provided\ to\ all\ employees|kizomba\ ticket\ benefits\ provided\ to\ all\ employees|kizomba\ ticket\ benefit\ on\ offer|kizomba\ ticket\ benefits\ on\ offer|kizomba\ ticket\ benefit\ after\ 30\ days|kizomba\ ticket\ benefits\ after\ 30\ days|kizomba\ ticket\ benefit\ after\ 60\ days|kizomba\ ticket\ benefits\ after\ 60\ days|kizomba\ ticket\ benefit\ after\ 90\ days|kizomba\ ticket\ benefits\ after\ 90\ days|kizomba\ ticket\ benefit\ after\ 3\ months|kizomba\ ticket\ benefits\ after\ 3\ months|kizomba\ ticket\ benefit\ after\ six\ months|kizomba\ ticket\ benefits\ after\ six\ months|kizomba\ ticket\ benefits\ worth\ \$500|kizomba\ ticket\ benefits\ worth\ \$100|kizomba\ ticket\ benefit\ valued\ at\ \$500|kizomba\ ticket\ benefits\ valued\ at\ \$500|kizomba\ ticket\ benefit\ worth\ 500|kizomba\ ticket\ benefits\ worth\ 500|kizomba\ ticket\ benefit\ worth\ 500\ dollars|kizomba\ ticket\ benefits\ worth\ 500\ dollars|a\ kizomba\ ticket\ benefit\ on\ offer|the\ kizomba\ ticket\ benefit\ on\ offer|kizomba﻿ticket﻿benefit|kizomba﻿ticket﻿benefits|kizomba\ ticket﻿benefit|kizomba\ ticket﻿benefits|kizomba﻿ticket\ benefit|plus\ a\ kizomba\ ticket\ benefit|plus\ a\ kizomba\ ticket\ benefits|plus\ a\ kizomba\-ticket\-benefit|plus\ a\ kizomba\-ticket\-benefits|also\ a\ kizomba\ ticket\ benefit|also\ a\ kizomba\ ticket\ benefits|also\ a\ kizomba\-ticket\-benefit|also\ a\ kizomba\-ticket\-benefits|plus\ the\ kizomba\ ticket\ benefit|plus\ the\ kizomba\ ticket\ benefits|plus\ the\ kizomba\-ticket\-benefit|plus\ the\ kizomba\-ticket\-benefits|also\ the\ kizomba\ ticket\ benefit|also\ the\ kizomba\ ticket\ benefits|also\ the\ kizomba\-ticket\-benefit|also\ the\ kizomba\-ticket\-benefits|plus\ kizomba\-ticket\-benefit|plus\ kizomba\-ticket\-benefits|also\ kizomba\-ticket\-benefit|also\ kizomba\-ticket\-benefits|kizomba\ ticket\ benefit\ worth\ up\ to\ \$500|kizomba\ ticket\ benefits\ worth\ up\ to\ \$500|kizomba\ ticket\ benefit\ worth\ up\ to\ \$100|kizomba\ ticket\ benefits\ worth\ up\ to\ \$100|kizomba\ ticket\ benefit\ worth\ up\ to\ \$250|kizomba\ ticket\ benefits\ worth\ up\ to\ \$250|kizomba\ ticket\ benefit\ worth\ up\ to\ \$1000|kizomba\ ticket\ benefits\ worth\ up\ to\ \$1000|kizomba\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|kizomba\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|kizomba\ ticket\ benefit\ on\ offer\ now|kizomba\ ticket\ benefits\ on\ offer\ now|kizomba\ ticket\ benefit\ after\ three\ months|kizomba\ ticket\ benefits\ after\ three\ months|kizomba\ ticket\ benefit\ after\ 6\ months|kizomba\ ticket\ benefits\ after\ 6\ months|kizomba\ ticket\ benefit\ after\ one\ year|kizomba\ ticket\ benefits\ after\ one\ year|kizomba\ ticket\ benefit\ after\ 1\ year|kizomba\ ticket\ benefits\ after\ 1\ year|kizomba\ ticket\ benefit\ after\ 12\ months|kizomba\ ticket\ benefits\ after\ 12\ months|kizomba\ ticket\ benefit\ from\ day\ 1|kizomba\ ticket\ benefits\ from\ day\ 1|kizomba\ ticket\ benefit\ starting\ day\ one|kizomba\ ticket\ benefits\ starting\ day\ one|kizomba\ ticket\ benefit\ after\ 90\ days\ of\ employment|kizomba\ ticket\ benefits\ after\ 90\ days\ of\ employment|kizomba\ ticket\ benefit\ provided\ to\ all\ team\ members|kizomba\ ticket\ benefits\ provided\ to\ all\ team\ members|kizomba\ ticket\ benefits\ for\ all\ team\ members|a\ kizomba\ ticket\ benefit\ worth\ \$500|the\ kizomba\ ticket\ benefit\ worth\ \$500|a\ kizomba\ ticket\ benefits\ on\ offer|the\ kizomba\ ticket\ benefits\ on\ offer|a\ kizomba\ ticket\ benefit\ on\ offer\ now|the\ kizomba\ ticket\ benefit\ on\ offer\ now|plus\ a\ kizomba\ ticket\ benefit\ program|also\ a\ kizomba\ ticket\ benefit\ program|kizomba\ ticket\ benefit\ program\ on\ offer|kizomba\ ticket\ benefits\ program\ on\ offer|kizomba\ ticket\ benefit\ perk\ on\ offer|kizomba\ ticket\ benefits\ perk\ on\ offer|kizomba\ ticket\ benefit\ etc|kizomba\ ticket\ benefits\ etc|kizomba\ ticket\ benefit\ etc\.|kizomba\ ticket\ benefits\ etc\.|kizomba\ ticket\ benefit\ provided!|kizomba\ ticket\ benefits\ provided!|kizomba\ ticket\ benefit\ as\ standard|kizomba\ ticket\ benefits\ as\ standard|kizomba\ ticket\ benefit\ included\ now|kizomba\ ticket\ benefits\ included\ now|kizomba\ ticket\ benefit\ included\ daily|kizomba\ ticket\ benefits\ included\ daily|kizomba\ ticket\ benefit\ included\ weekly|kizomba\ ticket\ benefits\ included\ weekly|kizomba\ ticket\ benefit\ included\ monthly|kizomba\ ticket\ benefits\ included\ monthly|kizomba\ ticket\ benefit\ included\ today|kizomba\ ticket\ benefits\ included\ today|kizomba\ ticket\ benefit\ provided\ now|kizomba\ ticket\ benefits\ provided\ now|kizomba\ ticket\ benefit\ provided\ daily|kizomba\ ticket\ benefits\ provided\ daily|kizomba\ ticket\ benefit\ provided\ today|kizomba\ ticket\ benefits\ provided\ today|a\ kizomba\ ticket\ benefit!|a\ kizomba\ ticket\ benefits!|the\ kizomba\ ticket\ benefit!|a\ kizomba\ ticket\ benefit\ included\ now|the\ kizomba\ ticket\ benefit\ included\ now|a\ kizomba\ ticket\ benefit\ etc|the\ kizomba\ ticket\ benefit\ etc|kizomba\-ticket\-benefit\ etc|kizomba\-ticket\-benefits\ etc|kizomba\-ticket\-benefit\ included\ now|kizomba\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
