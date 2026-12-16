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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fronton\ allowance\ benefit|fronton\ allowance\ benefit\ program|fronton\ allowance\ provided\ benefit|fronton\ allowance\ allowance\ benefit|fronton\ allowance\ stipend\ benefit|fronton\ allowance\ coverage\ benefit|fronton\ allowance\ perk\ benefit\ program|fronton\ allowance\ access\ benefit\ program|fronton\ allowance\ benefit\ provided|employee\ fronton\ allowance\ benefit|fronton\ allowance\ benefits|fronton\ allowance\ benefit\ included|fronton\ allowance\ benefit\ package|includes\ fronton\ allowance\ benefit|free\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\-program|fronton\-allowance\ benefit\-program|fronton\ allowance\ benefit\ plan|fronton\ allowance\ benefit\ offered|fronton\ allowance\ benefits\ program|fronton\ allowance\-benefit|fronton\-allowance\ benefit|fronton\-allowance\-benefit|fronton\ allowance\-benefit\ program|fronton\ allowance\ benefits\ package|employee\ fronton\ allowance\ benefits|fronton\ allowance\ benefits\ included|fronton\-allowance\ benefits|fronton\ allowance\ benefits\ plan|fronton\ allowance\ benefits\ offered|includes\ fronton\ allowance\ benefits|free\ fronton\ allowance\ benefits|a\ fronton\ allowance\ benefit|the\ fronton\ allowance\ benefit|\(fronton\ allowance\ benefit\)|fronton\ allowance\ benefit\?|fronton\ allowance\ benefit:|fronton–allowance\ benefit|a\ fronton\ allowance\ benefits|the\ fronton\ allowance\ benefits|free\ fronton\ allowance\ benefits\ program|free\ fronton\ allowance\ benefit\ program|fronton\ allowance\ benefit\ available|fronton\ allowance\ benefits\ available|our\ fronton\ allowance\ benefit|with\ fronton\ allowance\ benefit|fronton\ allowance–benefit|fronton\ allowance\ benefit\ for\ employees|fronton\ allowance\ benefits\ for\ employees|fronton\ allowance\ benefit\ for\ staff|fronton\ allowance\ benefits\ for\ staff|fronton\ allowance\ benefit\ for\ all\ staff|fronton\ allowance\ benefits\ for\ all\ staff|fronton—allowance\ benefit|fronton\ allowance—benefit|fronton—allowance\ benefits|fronton\ allowance—benefits|fronton–allowance\ benefits|fronton\ allowance–benefits|fronton\ allowance\-benefits|fronton\-allowance\-benefits|fronton\ allowance\-benefits\ program|fronton\-allowance\ benefits\ program|fronton\ allowance\ benefit\ for\ all\ employees|fronton\ allowance\ benefits\ for\ all\ employees|fronton\-allowance\ benefit\ program|fronton\-allowance\ benefit\ plan|fronton\-allowance\ benefits\ plan|fronton\ allowance\ benefit\ programs|fronton\ allowance\ benefits\ programs|fronton\ allowance\ benefits\-program|fronton–allowance\ benefit\ program|fronton—allowance\ benefit\ program|a\ fronton\ allowance\ benefit\ program|the\ fronton\ allowance\ benefit\ program|a\ fronton\ allowance\ benefits\ program|fronton–allowance–benefit|fronton–allowance–benefits|fronton—allowance—benefit|fronton\ allowance\ benefit\ for\ team|fronton\ allowance\ benefits\ for\ team|fronton\ allowance\ benefit\ for\ the\ team|fronton\ allowance\ benefits\ for\ the\ team|including\ fronton\ allowance\ benefit|including\ fronton\ allowance\ benefits|includes\ a\ fronton\ allowance\ benefit|includes\ the\ fronton\ allowance\ benefit|including\ a\ fronton\ allowance\ benefit|including\ the\ fronton\ allowance\ benefit|your\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ packages|fronton\ allowance\ benefit\ plans|fronton\ allowance\ benefits\ packages|fronton\ allowance\ benefits\ plans|fronton\ allowance\ benefit\ for\ everyone|fronton\ allowance\ benefits\ for\ everyone|fronton\ allowance\ benefit\ for\ members|fronton\ allowance\ benefit\ for\ workers|fronton—allowance—benefits|fronton\ allowance\ benefit\ for\ colleagues|fronton\ allowance\ benefit\ for\ teammates|fronton\ allowance\ benefits\ for\ teammates|fronton\ allowance\ benefits\ for\ workers|fronton\ allowance\ benefit\ for\ personnel|fronton\ allowance\ benefits\ for\ personnel|fronton\ allowance\ benefit\ program\ for\ employees|fronton\ allowance\ benefits\ program\ for\ employees|fronton\ allowance\ benefit\ plan\ for\ staff|fronton\ allowance\ benefits\ plan\ for\ staff|fronton\ allowance\ benefit\ program\ for\ staff|fronton\ allowance\ benefit\ plan\ for\ employees|fronton\ allowance\ benefits\ program\ for\ staff|fronton\ allowance\ benefits\ plan\ for\ employees|fronton\ allowance\ benefit\ for\ our\ staff|fronton\ allowance\ benefits\ for\ our\ staff|fronton\ allowance\ benefit\ for\ our\ team|fronton\ allowance\ benefits\ for\ our\ team|fronton\ allowance\ benefit\ for\ our\ employees|employee\ fronton\ allowance\ benefit\ program|employee\ fronton\ allowance\ benefits\ program|employee\ fronton\ allowance\ benefit\ plan|employees\ fronton\ allowance\ benefit\ program|staff\ fronton\ allowance\ benefit\ program|monthly\ fronton\ allowance\ benefit|monthly\ fronton\ allowance\ benefits|monthly\ fronton\ allowance\ benefit\ program|monthly\ fronton\ allowance\ benefits\ program|monthly\ fronton\ allowance\ benefit\ plan|monthly\ fronton\ allowance\ benefits\ plan|free\ fronton\ allowance\ benefit\ plan|free\ fronton\ allowance\ benefits\ plan|fronton\ allowance\ benefit\ plan\ provided|fronton\ allowance\ benefits\ plan\ provided|fronton\ allowance\ benefit\ program\ provided|fronton\ allowance\ benefit\ package\ provided|our\ fronton\ allowance\ benefits|fronton\-allowance\ benefit\ for\ staff|fronton\-allowance\ benefits\ for\ staff|fronton\-allowance\ benefit\ for\ employees|fronton\-allowance\ benefit\ for\ team|fronton\-allowance\ benefit\ for\ all\ employees|fronton\-allowance\ benefit\ for\ all\ staff|fronton\ allowance\ benefit\ for\ contractors|fronton\ allowance\ benefits\ for\ contractors|fronton\ allowance\ benefit\ scheme|fronton\ allowance\ benefits\ scheme|a\ fronton\-allowance\-benefit|a\ fronton\-allowance\ benefit|a\ fronton\ allowance\-benefit|the\ fronton\-allowance\-benefit|the\ fronton\-allowance\ benefits|the\ fronton\ allowance\-benefits|the\ fronton\-allowance\-benefits|fronton\-allowance\ benefits\ programs|fronton\-allowance\-benefits\ programs|fronton\ allowance\-benefits\ programs|annual\ fronton\ allowance\ benefit|annual\ fronton\ allowance\ benefits|annual\ fronton\ allowance\ benefit\ program|annual\ fronton\ allowance\ benefit\ plan|fronton\ allowance\ benefit\ for\ interns|fronton\ allowance\ benefits\ for\ interns|fronton\ allowance\ benefit\ program\ for\ interns|generous\ fronton\ allowance\ benefit|generous\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ for\ you|fronton\ allowance\ benefits\ for\ you|with\ a\ fronton\ allowance\ benefit|with\ a\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ program\ for\ team|fronton\ allowance\ benefits\ program\ for\ team|fronton\ allowance\ benefit\ plan\ for\ team|fronton\ allowance\ benefits\ plan\ for\ team|fronton\ allowance\ benefit\ program\ for\ the\ team|fronton\ allowance\ benefit\ plan\ for\ the\ team|fronton\ allowance\ benefit\ program\ for\ our\ team|fronton\ allowance\ benefit\ plan\ for\ our\ team|fronton\ allowance\ benefit\ package\ for\ team|fronton\ allowance\ benefits\ package\ for\ team|fronton\ allowance\ benefit\ programs\ for\ team|fronton\ allowance\ benefit\ plans\ for\ team|fronton\ allowance\ benefit\ for\ new\ hires|fronton\ allowance\ benefits\ for\ new\ hires|fronton\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ fronton\ allowance\ benefit|quarterly\ fronton\ allowance\ benefits|quarterly\ fronton\ allowance\ benefit\ program|quarterly\ fronton\ allowance\ benefit\ plan|fronton\ allowances\ benefit|fronton\ allowances\ benefits|fronton\ allowance\ benefit\ monthly|fronton\ allowance\ benefits\ monthly|wellness\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\.\.\.|fronton\ allowance\ benefit\ program\ for\ all\ employees|fronton\ allowance\ benefit\ plan\ for\ all\ staff|fronton\ allowance\ benefit\ package\ for\ employees|fronton\ allowance\ benefit\ program\ for\ contractors|fronton\ allowance\ benefit\ scheme\ for\ employees|fronton\ allowance\ benefit\ for\ all\ team\ members|fronton\ allowance\ benefit\ available\ for\ employees|fronton\ allowance\ benefit\ included\ for\ staff|fronton\ allowance\ benefit\ stipend|fronton\ allowance\ benefit\ of\ \$100|fronton\ allowance\ benefits\ program\ for\ all\ employees|fronton\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ fronton\ allowance\ benefit|free\ monthly\ fronton\ allowance\ benefits|monthly\ free\ fronton\ allowance\ benefit|free\ weekly\ fronton\ allowance\ benefit|free\ annual\ fronton\ allowance\ benefit|free\ quarterly\ fronton\ allowance\ benefit|weekly\ fronton\ allowance\ benefit|weekly\ fronton\ allowance\ benefits|daily\ fronton\ allowance\ benefit|daily\ fronton\ allowance\ benefits|generous\ fronton\ allowance\ benefit\ program|generous\ fronton\ allowance\ benefits\ program|generous\ fronton\ allowance\ benefit\ plan|generous\ fronton\ allowance\ benefit\ package|monthly\ fronton\ allowance\ benefit\ package|monthly\ fronton\ allowance\ benefits\ package|annual\ fronton\ allowance\ benefit\ package|quarterly\ fronton\ allowance\ benefit\ package|weekly\ fronton\ allowance\ benefit\ package|monthly\ fronton\ allowance\ stipend\ benefit|fronton\ allowance\ benefit\ entitlement|fronton\ allowance\ benefits\ entitlement|fronton\ allowance\ benefit\ offer|fronton\ allowance\ benefits\ offer|fronton\ allowance\ benefit\ perk|fronton\ allowance\ benefits\ perk|fronton\ allowance\ benefit\ available\ for\ staff|fronton\ allowance\ benefit\ \(included\)|fronton\ allowance\ benefits\ \(included\)|free\ fronton\ allowance\ benefit\ for\ staff|free\ fronton\ allowance\ benefits\ for\ staff|free\ fronton\ allowance\ benefit\ for\ employees|free\ fronton\ allowance\ benefits\ for\ employees|free\ fronton\ allowance\ benefit\ for\ team|free\ fronton\ allowance\ benefit\ for\ all\ staff|free\ fronton\ allowance\ benefit\ for\ our\ staff|free\ fronton\ allowance\ benefit\ for\ our\ team|our\ fronton\ allowance\ benefit\ program|our\ fronton\ allowance\ benefits\ program|our\ fronton\ allowance\ benefit\ plan|our\ fronton\ allowance\ benefits\ plan|our\ fronton\ allowance\ benefit\ package|our\ fronton\ allowance\ benefits\ package|your\ fronton\ allowance\ benefit\ program|your\ fronton\ allowance\ benefit\ plan|fronton\ allowance\ benefit\ for\ remote\ staff|fronton\ allowance\ benefits\ for\ remote\ staff|fronton\ allowance\ benefit\ for\ remote\ employees|fronton\ allowance\ benefits\ for\ remote\ employees|fronton\ allowance\ benefit\ for\ remote\ team|fronton\ allowance\ benefit\ for\ remote\ workers|fronton\ allowance\ benefit\ for\ remote\ team\ members|remote\ fronton\ allowance\ benefit|remote\ fronton\ allowance\ benefits|remote\ fronton\ allowance\ benefit\ program|fronton\ allowance\ benefit\ for\ hybrid\ staff|fronton\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ for\ on\-site\ staff|staff\ fronton\ allowance\ benefit|staff\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ schemes|fronton\ allowance\ benefits\ schemes|fronton\ allowance\ benefit\ of\ \$50|fronton\ allowance\ benefits\ of\ \$50|fronton\ allowance\ benefit\ of\ \$25|fronton\ allowance\ benefit\ of\ \$200|monthly\ free\ fronton\ allowance\ benefits|free\ monthly\ fronton\ allowance\ benefit\ program|with\ fronton\ allowance\ benefits|with\ the\ fronton\ allowance\ benefit|with\ the\ fronton\ allowance\ benefits|our\ fronton\ allowance\ benefit\ for\ staff|our\ fronton\ allowance\ benefits\ for\ staff|our\ fronton\ allowance\ benefit\ for\ employees|our\ fronton\ allowance\ benefit\ for\ team|your\ fronton\ allowance\ benefit\ for\ staff|fronton\ allowance\ benefits\ provided|fronton\ allowance\ benefit\ provided\ for\ staff|weekly\ fronton\ allowance\ benefit\ program|weekly\ fronton\ allowance\ benefits\ program|weekly\ fronton\ allowance\ benefit\ plan|daily\ fronton\ allowance\ benefit\ program|fronton\ allowance\ benefit\ for\ part\-timers|fronton\ allowance\ benefits\ for\ part\-timers|fronton\ allowance\ benefit\ for\ part\-time\ staff|fronton\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ fronton\ allowance\ benefit|complimentary\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ for\ vendors|fronton\ allowance\ benefits\ for\ vendors|fronton\ allowance\ benefit\ onsite|fronton\ allowance\ benefits\ onsite|fronton\ allowance\ benefit\ on\-site|fronton\ allowance\ benefit\ for\ seasonal\ staff|fronton\ allowance\ benefits\ for\ seasonal\ staff|fronton\ allowance\ benefit\ for\ temporary\ staff|fronton\ allowance\ benefits\ for\ temporary\ staff|fronton\ allowance\ benefit\ for\ contract\ staff|fronton\ allowance\ benefits\ for\ contract\ staff|fronton\ allowance\ benefits\ for\ on\-site\ staff|fronton\ allowance\ benefits\ for\ on\-site\ employees|fronton\ allowance\ benefits\ for\ hybrid\ staff|fronton\ allowance\ benefits\ for\ hybrid\ employees|fronton\ allowance\ benefit\ for\ hybrid\ team|fronton\ allowance\ benefits\ for\ hybrid\ team|fronton\ allowance\ benefits\ for\ remote\ workers|fronton\ allowance\ benefit\ for\ on\-site\ team|fronton\ allowance\ benefits\ for\ on\-site\ team|fronton\ allowance\ benefit\ for\ on\-site\ workers|fronton\ allowance\ benefits\ for\ on\-site\ workers|fronton\ allowance\ benefit\ included\ for\ everyone|fronton\ allowance\ benefits\ included\ for\ everyone|fronton\ allowance\ benefit\ \(free\)|fronton\ allowance\ benefits\ \(free\)|fronton\ allowance\ benefit\ for\ seasonal\ employees|fronton\ allowance\ benefit\ for\ temporary\ employees|seasonal\ fronton\ allowance\ benefit|temporary\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ for\ seasonal\ workers|fronton\ allowance\ benefits\ for\ seasonal\ workers|fronton\ allowance\ benefit\ for\ contract\ workers|fronton\ allowance\ benefits\ for\ contract\ workers|fronton\ allowance\ benefit\ for\ hybrid\ workers|fronton\ allowance\ benefits\ for\ hybrid\ workers|fronton\ allowance\ benefit\ for\ all\ workers|fronton\ allowance\ benefits\ for\ all\ workers|fronton\ allowance\ benefit\ options|fronton\ allowance\ benefits\ options|fronton\ allowance\ benefit\ option|fronton\ allowance\ benefit\ for\ volunteers|fronton\ allowance\ benefits\ for\ volunteers|fronton\ allowance\ benefits\?|fronton\ allowance\ benefits:|fronton\ allowance\ benefits\.|fronton\ allowance\ benefits!|fronton\ allowance\ benefits\)|fronton\ allowance\ benefit\ included\ for\ all|employees\ fronton\ allowance\ benefit|employees\ fronton\ allowance\ benefits|a\ fronton\ allowance\ benefit\ for\ employees|a\ fronton\ allowance\ benefit\ for\ staff|the\ fronton\ allowance\ benefit\ for\ employees|the\ fronton\ allowance\ benefit\ for\ staff|fronton\ allowance\ benefit\ for\ the\ whole\ team|fronton\ allowance\ benefits\ for\ the\ whole\ team|fronton\ allowance\ benefit\ for\ everybody|fronton\ allowance\ benefits\ for\ everybody|paid\ fronton\ allowance\ benefit|paid\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ reimbursement|fronton\ allowance\ benefits\ reimbursement|fronton\ allowance\ benefit\ for\ new\ staff|fronton\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ fronton\ allowance\ benefit|includes\ generous\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ for\ new\ employees|fronton\ allowance\ benefits\ for\ new\ employees|fronton\ allowance\ benefit\ for\ all|fronton\ allowance\ benefits\ for\ all|fronton\ allowance\ benefit\ for\ the\ staff|fronton\ allowance\ benefits\ for\ the\ staff|fronton\ allowance\ benefit\ for\ the\ employees|fronton\ allowance\ benefits\ for\ the\ employees|fronton\ allowance\ benefit\ for\ people|fronton\ allowance\ benefits\ for\ people|fronton\ allowance\ benefit\ for\ the\ office|fronton\ allowance\ benefits\ for\ the\ office|offers\ fronton\ allowance\ benefit|offers\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ at\ no\ cost|fronton\ allowance\ benefits\ at\ no\ cost|fronton\ allowance\ benefit\ annually|fronton\ allowance\ benefits\ annually|fronton\ allowance\ benefit\ yearly|fronton\ allowance\ benefits\ yearly|fronton\ allowance\ benefit\ for\ staff\ members|fronton\ allowance\ benefits\ for\ staff\ members|fronton\ allowance\ benefit\ of\ \$75|fronton\ allowance\ benefit\ of\ \$150|fronton\ allowance\ benefit\ of\ \$1000|yearly\ fronton\ allowance\ benefit|yearly\ fronton\ allowance\ benefits|we\ offer\ a\ fronton\ allowance\ benefit|we\ offer\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ applies|fronton\ allowance\ benefits\ apply|fronton\ allowance\ benefit\ eligibility|fronton\ allowance\ benefits\ eligibility|fronton\ allowance\ benefit\ for\ freelancers|fronton\ allowance\ benefits\ for\ freelancers|fronton\ allowance\ benefit\ for\ gig\ workers|fronton\ allowance\ benefit\ for\ shift\ workers|fronton\ allowance\ benefit\ for\ night\ staff|fronton\ allowance\ benefit\ for\ weekend\ staff|fronton\ allowance\ benefit\ for\ hourly\ staff|fronton\ allowance\ benefit\ for\ managers|fronton\ allowance\ benefit\ for\ directors|fronton\ allowance\ benefit\ for\ drivers|fronton\ allowance\ benefit\ for\ nurses|fronton\ allowance\ benefit\ for\ trainees|fronton\ allowance\ benefit\ for\ part\-time\ workers|fronton\ allowance\ benefits\ for\ part\-time\ workers|fronton\ allowance\ benefit\ for\ full\-time\ workers|fronton\ allowance\ benefits\ for\ full\-time\ workers|fronton\ allowance\ benefit\ for\ our\ contractors|fronton\ allowance\ benefits\ for\ our\ contractors|fronton\ allowance\ benefit\ of\ \$250|fronton\ allowance\ benefit\ of\ \$300|fronton\ allowance\ benefit\ worth\ \$100|fronton\ allowance\ benefit\ worth\ \$500|fronton\ allowance\ benefit\ up\ to\ \$100|fronton\ allowance\ benefits\ up\ to\ \$100|fronton\ allowance\ benefit\ \(monthly\)|fronton\ allowance\ benefits\ \(monthly\)|fronton\ allowance\ benefit\ \(remote\)|fronton\ allowance\ benefit\ \(for\ employees\)|fronton\ allowance\ benefit\ subsidy|fronton\ allowance\ benefit\ discount|fronton\ allowance\ benefit\ voucher|subsidized\ fronton\ allowance\ benefit|subsidized\ fronton\ allowance\ benefits|company\ fronton\ allowance\ benefit|company\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ –\ program|fronton\ allowance\ benefit\ –\ included|fronton\ allowance\ benefit!!|fronton\ allowance\ benefits!!|fronton\ allowance\ benefit!\?|fronton\ allowance\ benefit\ for\ students|fronton\ allowance\ benefits\ for\ students|fronton\ allowance\ benefit\ for\ learners|fronton\ allowance\ benefits\ for\ learners|fronton\ allowance\ benefit\ for\ pupils|fronton\ allowance\ benefit\ for\ teachers|fronton\ allowance\ benefit\ for\ parents|fronton\ allowance\ benefit\ for\ graduates|fronton\ allowance\ benefit\ for\ alumni|fronton\ allowance\ benefit\ for\ a\ student|student\ fronton\ allowance\ benefit|student\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ credit|fronton\ allowance\ benefits\ credit|fronton\ allowance\ benefit\ credits|fronton\ allowance\ benefit\ worth\ \$250|fronton\ allowance\ benefits\ worth\ \$250|fronton\ allowance\ benefit\ worth\ \$50|fronton\ allowance\ benefit\ worth\ \$200|fronton\ allowance\ benefit\ worth\ \$75|fronton\ allowance\ benefit\ worth\ \$150|fronton\ allowance\ benefit\ of\ \$500|fronton\ allowance\ benefits\ of\ \$500|fronton\ allowance\ benefit\ up\ to\ \$250|fronton\ allowance\ benefits\ up\ to\ \$250|fronton\ allowance\ benefit\ allowance|fronton\ allowance\ benefits\ allowance|fronton\ allowance\ benefit\ cashback|fronton\ allowance\ benefit\ rebate|fronton\ allowance\ benefit\ refund|fronton\ allowance\ benefit\-programs|fronton\ allowance\ benefits\-programs|fronton\ allowance\ benefit\-plans|fronton\ allowance\ benefit\-packages|fronton\ allowance\ benefit–program|fronton\ allowance\ benefit–programs|fronton\ allowance\ benefit–plan|fronton\ allowance\ benefit–plans|fronton\ allowance\ benefit–package|fronton\ allowance\ benefit–packages|fronton\ allowance\ benefits–program|fronton\ allowance\ benefits–programs|fronton\ allowance\ benefit—program|fronton\ allowance\ benefit—programs|fronton\ allowance\ benefit—plan|fronton\ allowance\ benefit—package|fronton\ allowance\ benefit\ \(staff\)|fronton\ allowance\ benefits\ \(staff\)|fronton\ allowance\ benefit\ \(employees\)|fronton\ allowance\ benefit\ \(team\)|fronton\ allowance\ benefit\ \(all\ staff\)|fronton\ allowance\ benefit\ \(everyone\)|fronton\ allowance\ benefit\ \(for\ staff\)|no\ fronton\ allowance\ benefit|no\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ policy|fronton\ allowance\ benefits\ policy|fronton\ allowance\ benefit\ policies|fronton\ allowance\ benefits\ for\ colleagues|fronton\ allowance\ benefits–plan|fronton\ allowance\ benefits–plans|fronton\ allowance\ benefits–package|fronton\ allowance\ benefits–packages|fronton\ allowance\ benefits—program|fronton\ allowance\ benefits—programs|fronton\ allowance\ benefits—plan|fronton\ allowance\ benefits—plans|fronton\ allowance\ benefits—package|fronton\ allowance\ benefits—packages|fronton\ allowance\ benefit—plans|fronton\ allowance\ benefit—packages|fronton\ allowance\ benefit\-perk|fronton\ allowance\ benefit\-perks|fronton\ allowance\ benefits\-perk|fronton\ allowance\ benefit\-scheme|fronton\ allowance\ benefit\-schemes|fronton\ allowance\ benefit\-option|fronton\ allowance\ benefit\-options|fronton\ allowance\ benefit\-policy|fronton\ allowance\ benefit\-policies|fronton\ allowance\ benefit\-entitlement|fronton\ allowance\ benefit\-reimbursement|fronton\ allowance\ benefit\-stipend|fronton\ allowance\ benefit\-allowance|a\ fronton\ allowance\ benefit\ plan|a\ fronton\ allowance\ benefit\ plans|a\ fronton\ allowance\ benefit\ package|a\ fronton\ allowance\ benefit\ packages|a\ fronton\ allowance\ benefits\ plan|a\ fronton\ allowance\ benefits\ package|a\ fronton\ allowance\ benefit\ perk|a\ fronton\ allowance\ benefit\ scheme|a\ fronton\ allowance\ benefit\ policy|the\ fronton\ allowance\ benefit\ plan|the\ fronton\ allowance\ benefit\ package|the\ fronton\ allowance\ benefits\ plan|the\ fronton\ allowance\ benefits\ package|the\ fronton\ allowance\ benefit\ perk|the\ fronton\ allowance\ benefit\ scheme|fronton\ allowance\ benefit\ today|fronton\ allowance\ benefits\ today|fronton\ allowance\ benefit\ now|fronton\ allowance\ benefits\ now|fronton\ allowance\ benefit\ plan\ today|fronton\ allowance\ benefit\ program\ today|fronton\ allowance\ benefit\ of\ \$400|fronton\ allowance\ benefits\ of\ \$400|fronton\ allowance\ benefit\ worth\ \$400|fronton\ allowance\ benefits\ worth\ \$400|fronton\ allowance\ benefit\ up\ to\ \$400|fronton\ allowance\ benefits\ up\ to\ \$400|fronton\ allowance\ benefit\ of\ \$600|fronton\ allowance\ benefits\ of\ \$600|fronton\ allowance\ benefit\ worth\ \$600|fronton\ allowance\ benefits\ worth\ \$600|fronton\ allowance\ benefit\ up\ to\ \$600|fronton\ allowance\ benefits\ up\ to\ \$600|fronton\ allowance\ benefit\ of\ \$800|fronton\ allowance\ benefits\ of\ \$800|fronton\ allowance\ benefit\ worth\ \$800|fronton\ allowance\ benefits\ worth\ \$800|fronton\ allowance\ benefit\ up\ to\ \$800|fronton\ allowance\ benefits\ up\ to\ \$800|fronton\ allowance\ benefit\ for\ dads|fronton\ allowance\ benefits\ for\ dads|fronton\ allowance\ benefit\ for\ fathers|fronton\ allowance\ benefits\ for\ fathers|fronton\ allowance\ benefits\ for\ parents|fronton\ allowance\ benefit\ for\ crew|fronton\ allowance\ benefits\ for\ crew|fronton\ allowance\ benefit\ for\ aides|fronton\ allowance\ benefits\ for\ aides|fronton\ allowance\ benefit\ for\ temps|fronton\ allowance\ benefits\ for\ temps|fronton\ allowance\ benefit\ for\ helpers|fronton\ allowance\ benefits\ for\ helpers|fronton\ allowance\ benefit\ for\ apprentices|fronton\ allowance\ benefits\ for\ apprentices|fronton\ allowance\ benefit\ for\ applicants|fronton\ allowance\ benefits\ for\ applicants|fronton\ allowance\ benefit\ for\ candidates|fronton\ allowance\ benefits\ for\ candidates|fronton\ allowance\ benefit\ for\ executives|fronton\ allowance\ benefits\ for\ executives|fronton\ allowance\ benefit\ bonus|fronton\ allowance\ benefits\ bonus|fronton\ allowance\ benefit\ grant|fronton\ allowance\ benefits\ grant|fronton\ allowance\ benefit\ points|fronton\ allowance\ benefits\ points|fronton\ allowance\ benefit\ reward|fronton\ allowance\ benefits\ reward|fronton\ allowance\ benefit\ coverage|fronton\ allowance\ benefits\ coverage|fronton\ allowance\ benefit\ fund|fronton\ allowance\ benefits\ fund|fronton\ allowance\ benefit\ support|fronton\ allowance\ benefits\ support|additional\ fronton\ allowance\ benefit|additional\ fronton\ allowance\ benefits|extra\ fronton\ allowance\ benefit|extra\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ \$400|fronton\ allowance\ benefits\ \$400|fronton\ allowance\ benefit\ \$600|fronton\ allowance\ benefits\ \$600|fronton\ allowance\ benefit\ \$800|fronton\ allowance\ benefits\ \$800|fronton\ allowance\ benefit\ \$900|fronton\ allowance\ benefits\ \$900|fronton\ allowance\ benefit\ of\ \$900|fronton\ allowance\ benefits\ of\ \$900|fronton\ allowance\ benefit\ worth\ \$900|fronton\ allowance\ benefits\ worth\ \$900|fronton\ allowance\ benefit\ up\ to\ \$900|fronton\ allowance\ benefits\ up\ to\ \$900|fronton\ allowance\ benefit\ for\ moms|fronton\ allowance\ benefits\ for\ moms|fronton\ allowance\ benefit\ for\ mothers|fronton\ allowance\ benefits\ for\ mothers|fronton\ allowance\ benefit\ for\ kids|fronton\ allowance\ benefits\ for\ kids|fronton\ allowance\ benefit\ for\ children|fronton\ allowance\ benefits\ for\ children|fronton\ allowance\ benefit\ for\ seniors|fronton\ allowance\ benefits\ for\ seniors|fronton\ allowance\ benefit\ for\ retirees|fronton\ allowance\ benefits\ for\ retirees|fronton\ allowance\ benefit\ for\ veterans|fronton\ allowance\ benefits\ for\ veterans|fronton\ allowance\ benefit\ for\ spouses|fronton\ allowance\ benefits\ for\ spouses|fronton\ allowance\ benefit\ for\ partners|fronton\ allowance\ benefits\ for\ partners|fronton\ allowance\ benefit\ for\ families|fronton\ allowance\ benefits\ for\ families|fronton\ allowance\ benefit\ for\ dependents|fronton\ allowance\ benefits\ for\ dependents|fronton\ allowance\ benefit\ card|fronton\ allowance\ benefits\ card|fronton\ allowance\ benefit\ pass|fronton\ allowance\ benefits\ pass|fronton\ allowance\ benefit\ access|fronton\ allowance\ benefits\ access|fronton\ allowance\ benefit\ entry|fronton\ allowance\ benefits\ entry|fronton\ allowance\ benefit\ \$1000|fronton\ allowance\ benefits\ \$1000|fronton\ allowance\ benefit\ worth\ \$1000|fronton\ allowance\ benefits\ worth\ \$1000|fronton\ allowance\ benefit\ up\ to\ \$1000|fronton\ allowance\ benefits\ up\ to\ \$1000|fronton\ allowance\ benefit\ \$125|fronton\ allowance\ benefits\ \$125|fronton\ allowance\ benefit\ \$175|fronton\ allowance\ benefits\ \$175|fronton\ allowance\ benefit\ for\ grandparents|fronton\ allowance\ benefits\ for\ grandparents|fronton\ allowance\ benefit\ for\ toddlers|fronton\ allowance\ benefits\ for\ toddlers|fronton\ allowance\ benefit\ for\ infants|fronton\ allowance\ benefits\ for\ infants|fronton\ allowance\ benefit\ for\ babies|fronton\ allowance\ benefits\ for\ babies|fronton\ allowance\ benefit\ for\ teens|fronton\ allowance\ benefits\ for\ teens|fronton\ allowance\ benefit\ for\ teenagers|fronton\ allowance\ benefits\ for\ teenagers|fronton\ allowance\ benefit\ for\ adults|fronton\ allowance\ benefits\ for\ adults|fronton\ allowance\ benefit\ for\ women|fronton\ allowance\ benefits\ for\ women|fronton\ allowance\ benefit\ for\ men|fronton\ allowance\ benefits\ for\ men|fronton\ allowance\ benefit\ for\ girls|fronton\ allowance\ benefits\ for\ girls|fronton\ allowance\ benefit\ for\ boys|fronton\ allowance\ benefits\ for\ boys|fronton\ allowance\ benefit\ ticket|fronton\ allowance\ benefits\ ticket|fronton\ allowance\ benefits\ voucher|fronton\ allowance\ benefit\ membership|fronton\ allowance\ benefits\ membership|fronton\ allowance\ benefit\ subscription|fronton\ allowance\ benefits\ subscription|fronton\ allowance\ benefit\ \$1500|fronton\ allowance\ benefits\ \$1500|fronton\ allowance\ benefit\ worth\ \$1500|fronton\ allowance\ benefits\ worth\ \$1500|fronton\ allowance\ benefit\ up\ to\ \$1500|fronton\ allowance\ benefits\ up\ to\ \$1500|fronton\ allowance\ benefit\ \$225|fronton\ allowance\ benefits\ \$225|fronton\ allowance\ benefit\ \$275|fronton\ allowance\ benefits\ \$275|fronton\ allowance\ benefit\ is\ included|fronton\ allowance\ benefits\ are\ included|fronton\ allowance\ benefit\ is\ provided|fronton\ allowance\ benefits\ are\ provided|fronton\ allowance\ benefit\ \-\ included|fronton\ allowance\ benefits\ \-\ included|fronton\ allowance\ benefit\ \-\ provided|fronton\ allowance\ benefits\ \-\ provided|a\ monthly\ fronton\ allowance\ benefit|a\ monthly\ fronton\ allowance\ benefits|the\ monthly\ fronton\ allowance\ benefit|fronton\ allowance\ benefit\ per\ month|fronton\ allowance\ benefits\ per\ month|fronton\ allowance\ benefit\ per\ year|fronton\ allowance\ benefits\ per\ year|fronton\ allowance\ benefit\ \(worth\ \$100\)|fronton\ allowance\ benefits\ \(worth\ \$100\)|fronton\ allowance\ benefit\ \&\ more|fronton\ allowance\ benefits\ \&\ more|fronton\ allowance\ benefit\ from\ day\ one|fronton\ allowance\ benefits\ from\ day\ one|fronton\ allowance\ benefit\ for\ every\ employee|fronton\ allowance\ benefits\ for\ every\ employee|fronton\ allowance\ benefit\ for\ each\ employee|fronton\ allowance\ benefits\ for\ each\ employee|fronton\ allowance\ benefit\ for\ every\ worker|fronton\ allowance\ benefits\ for\ every\ worker|fronton\ allowance\ benefit\ for\ each\ worker|fronton\ allowance\ benefits\ for\ each\ worker|fronton\ allowance\ benefit\ for\ employee|fronton\ allowance\ benefits\ for\ employee|fronton\ allowance\ benefit\ for\ worker|fronton\ allowance\ benefits\ for\ worker|fronton\ allowance\ benefit\ for\ all\ the\ staff|fronton\ allowance\ benefits\ for\ all\ the\ staff|fronton\ allowance\ benefit\ for\ all\ the\ employees|fronton\ allowance\ benefits\ for\ all\ the\ employees|fronton\ allowance\ benefit\ perks|fronton\ allowance\ benefits\ perks|fronton\ allowance\ benefit\ weekly|fronton\ allowance\ benefits\ weekly|fronton\ allowance\ benefit\ \$700|fronton\ allowance\ benefits\ \$700|fronton\ allowance\ benefit\ \$500|fronton\ allowance\ benefits\ \$500|fronton\ allowance\ benefit\ worth\ \$950|fronton\ allowance\ benefits\ worth\ \$950|fronton\ allowance\ benefit\ worth\ \$700|fronton\ allowance\ benefits\ worth\ \$700|fronton\ allowance\ benefit\ up\ to\ \$700|fronton\ allowance\ benefits\ up\ to\ \$700|fronton\ allowance\ benefit\ for\ sons|fronton\ allowance\ benefits\ for\ sons|fronton\ allowance\ benefit\ for\ daughters|fronton\ allowance\ benefits\ for\ daughters|fronton\ allowance\ benefit\ for\ siblings|fronton\ allowance\ benefits\ for\ siblings|fronton\ allowance\ benefit\ for\ brothers|fronton\ allowance\ benefits\ for\ brothers|fronton\ allowance\ benefit\ for\ sisters|fronton\ allowance\ benefits\ for\ sisters|fronton\ allowance\ benefit\ for\ husbands|fronton\ allowance\ benefits\ for\ husbands|fronton\ allowance\ benefit\ for\ wives|fronton\ allowance\ benefits\ for\ wives|fronton\ allowance\ benefit\ for\ grandchildren|fronton\ allowance\ benefits\ for\ grandchildren|fronton\ allowance\ benefit\ for\ nieces|fronton\ allowance\ benefits\ for\ nieces|fronton\ allowance\ benefit\ for\ nephews|fronton\ allowance\ benefits\ for\ nephews|fronton\ allowance\ benefit\ for\ uncles|fronton\ allowance\ benefits\ for\ uncles|fronton\ allowance\ benefit\ for\ aunts|fronton\ allowance\ benefits\ for\ aunts|fronton\ allowance\ benefit\ for\ cousins|fronton\ allowance\ benefits\ for\ cousins|fronton\ allowance\ benefit\ wallet|fronton\ allowance\ benefits\ wallet|fronton\ allowance\ benefit\ gift|fronton\ allowance\ benefits\ gift|fronton\ allowance\ benefit\ coupon|fronton\ allowance\ benefits\ coupon|fronton\ allowance\ benefit\ deal|fronton\ allowance\ benefits\ deal|fronton\ allowance\ benefit\ credit\ card|fronton\ allowance\ benefits\ credit\ card|fronton\ allowance\ benefit\ gift\ card|fronton\ allowance\ benefits\ gift\ card|fronton\ allowance\ benefit\ \$2000|fronton\ allowance\ benefits\ \$2000|fronton\ allowance\ benefit\ worth\ \$2000|fronton\ allowance\ benefits\ worth\ \$2000|fronton\ allowance\ benefit\ up\ to\ \$2000|fronton\ allowance\ benefits\ up\ to\ \$2000|fronton\ allowance\ benefit\ \$325|fronton\ allowance\ benefits\ \$325|fronton\ allowance\ benefit\ \$375|fronton\ allowance\ benefits\ \$375|fronton\ allowance\ benefit…|fronton\ allowance\ benefits…|fronton\ allowance\ benefit\ …|fronton\ allowance\ benefits\ …|fronton\ allowance\ benefit\-|fronton\ allowance\ benefits\-|fronton\ allowance\ benefit\ \-|fronton\ allowance\ benefits\ \-|fronton\ allowance\ benefit–|fronton\ allowance\ benefits–|fronton\ allowance\ benefit—|fronton\ allowance\ benefits—|fronton\ allowance\ benefit\ wallet\ for\ employees|fronton\ allowance\ benefits\ wallet\ for\ employees|fronton\ allowance\ benefit\ wallet\ for\ staff|fronton\ allowance\ benefits\ wallet\ for\ staff|fronton\ allowance\ benefit\ for\ in\-laws|fronton\ allowance\ benefits\ for\ in\-laws|fronton\ allowance\ benefit\ for\ stepchildren|fronton\ allowance\ benefits\ for\ stepchildren|fronton\ allowance\ benefit\ for\ stepkids|fronton\ allowance\ benefits\ for\ stepkids|fronton\ allowance\ benefit\ for\ foster\ children|fronton\ allowance\ benefits\ for\ foster\ children|fronton\ allowance\ benefit\ for\ adopted\ children|fronton\ allowance\ benefits\ for\ adopted\ children|fronton\ allowance\ benefit\ for\ godchildren|fronton\ allowance\ benefits\ for\ godchildren|fronton\ allowance\ benefit\ for\ grandsons|fronton\ allowance\ benefits\ for\ grandsons|fronton\ allowance\ benefit\ for\ granddaughters|fronton\ allowance\ benefits\ for\ granddaughters|fronton\ allowance\ benefit\ for\ great\-grandchildren|fronton\ allowance\ benefits\ for\ great\-grandchildren|fronton\ allowance\ benefit\ for\ parents\-in\-law|fronton\ allowance\ benefits\ for\ parents\-in\-law|fronton\ allowance\ benefit\ for\ mothers\-in\-law|fronton\ allowance\ benefits\ for\ mothers\-in\-law|fronton\ allowance\ benefit\ for\ fathers\-in\-law|fronton\ allowance\ benefits\ for\ fathers\-in\-law|fronton\ allowance\ benefit\ for\ sisters\-in\-law|fronton\ allowance\ benefits\ for\ sisters\-in\-law|fronton\ allowance\ benefit\ for\ brothers\-in\-law|fronton\ allowance\ benefits\ for\ brothers\-in\-law|fronton\ allowance\ benefit\ check|fronton\ allowance\ benefits\ check|fronton\ allowance\ benefit\ payout|fronton\ allowance\ benefits\ payout|fronton\ allowance\ benefit\ app|fronton\ allowance\ benefits\ app|fronton\ allowance\ benefit\ portal|fronton\ allowance\ benefits\ portal|fronton\ allowance\ benefit\ account|fronton\ allowance\ benefits\ account|fronton\ allowance\ benefit\ balance|fronton\ allowance\ benefits\ balance|fronton\ allowance\ benefit\ \$2500|fronton\ allowance\ benefits\ \$2500|fronton\ allowance\ benefit\ worth\ \$2500|fronton\ allowance\ benefits\ worth\ \$2500|fronton\ allowance\ benefit\ up\ to\ \$2500|fronton\ allowance\ benefits\ up\ to\ \$2500|fronton\ allowance\ benefit\ \$100|fronton\ allowance\ benefits\ \$100|fronton\ allowance\ benefit\ \$425|fronton\ allowance\ benefits\ \$425|fronton\ allowance\ benefit\ \$475|fronton\ allowance\ benefits\ \$475|fronton\ allowance\ benefit\ each\ month|fronton\ allowance\ benefits\ each\ month|fronton\ allowance\ benefit\ every\ month|fronton\ allowance\ benefits\ every\ month|fronton\ allowance\ benefit\ each\ year|fronton\ allowance\ benefits\ each\ year|fronton\ allowance\ benefit\ every\ year|fronton\ allowance\ benefits\ every\ year|fronton\ allowance\ benefit\ each\ week|fronton\ allowance\ benefits\ each\ week|fronton\ allowance\ benefit\ every\ week|fronton\ allowance\ benefits\ every\ week|fronton\ allowance\ benefit\ each\ day|fronton\ allowance\ benefits\ each\ day|fronton\ allowance\ benefit\ every\ day|fronton\ allowance\ benefits\ every\ day|fronton\ allowance\ benefit\ per\ week|fronton\ allowance\ benefits\ per\ week|fronton\ allowance\ benefit\ per\ day|fronton\ allowance\ benefits\ per\ day|fronton\ allowance\ benefit;|fronton\ allowance\ benefits;|fronton\ allowance\ benefit,|fronton\ allowance\ benefits,|fronton\ allowance\ benefit\ check\ for\ employees|fronton\ allowance\ benefits\ check\ for\ employees|fronton\ allowance\ benefit\ account\ for\ staff|fronton\ allowance\ benefits\ account\ for\ staff|free\ fronton\ allowance\ benefits\ for\ all\ staff|free\ fronton\ allowance\ benefit\ for\ all\ employees|free\ fronton\ allowance\ benefits\ for\ all\ employees|free\ fronton\ allowance\ benefits\ for\ team|free\ fronton\ allowance\ benefit\ for\ volunteers|free\ fronton\ allowance\ benefits\ for\ volunteers|free\ fronton\ allowance\ benefit\ for\ workers|free\ fronton\ allowance\ benefits\ for\ workers|free\ fronton\ allowance\ benefit\ for\ everyone|free\ fronton\ allowance\ benefits\ for\ everyone|free\ fronton\ allowance\ benefit\ for\ team\ members|free\ fronton\ allowance\ benefits\ for\ team\ members|free\ fronton\ allowance\ benefit\ for\ colleagues|free\ fronton\ allowance\ benefits\ for\ colleagues|includes\ fronton\ allowance\ benefit\ for\ staff|includes\ fronton\ allowance\ benefits\ for\ staff|includes\ fronton\ allowance\ benefit\ for\ employees|includes\ fronton\ allowance\ benefits\ for\ employees|includes\ fronton\ allowance\ benefit\ for\ all\ staff|includes\ fronton\ allowance\ benefits\ for\ all\ staff|includes\ fronton\ allowance\ benefit\ for\ all\ employees|includes\ fronton\ allowance\ benefits\ for\ all\ employees|includes\ fronton\ allowance\ benefit\ for\ team|includes\ fronton\ allowance\ benefits\ for\ team|includes\ fronton\ allowance\ benefit\ for\ volunteers|includes\ fronton\ allowance\ benefits\ for\ volunteers|includes\ fronton\ allowance\ benefit\ for\ workers|includes\ fronton\ allowance\ benefits\ for\ workers|includes\ fronton\ allowance\ benefit\ for\ everyone|includes\ fronton\ allowance\ benefits\ for\ everyone|includes\ fronton\ allowance\ benefit\ for\ team\ members|includes\ fronton\ allowance\ benefits\ for\ team\ members|includes\ fronton\ allowance\ benefit\ for\ colleagues|includes\ fronton\ allowance\ benefits\ for\ colleagues|with\ fronton\ allowance\ benefit\ for\ staff|with\ fronton\ allowance\ benefits\ for\ staff|with\ fronton\ allowance\ benefit\ for\ employees|with\ fronton\ allowance\ benefits\ for\ employees|with\ fronton\ allowance\ benefit\ for\ all\ staff|with\ fronton\ allowance\ benefits\ for\ all\ staff|with\ fronton\ allowance\ benefit\ for\ all\ employees|with\ fronton\ allowance\ benefits\ for\ all\ employees|with\ fronton\ allowance\ benefit\ for\ team|with\ fronton\ allowance\ benefits\ for\ team|with\ fronton\ allowance\ benefit\ for\ volunteers|with\ fronton\ allowance\ benefits\ for\ volunteers|with\ fronton\ allowance\ benefit\ for\ workers|with\ fronton\ allowance\ benefits\ for\ workers|with\ fronton\ allowance\ benefit\ for\ everyone|with\ fronton\ allowance\ benefits\ for\ everyone|with\ fronton\ allowance\ benefit\ for\ team\ members|with\ fronton\ allowance\ benefits\ for\ team\ members|with\ fronton\ allowance\ benefit\ for\ colleagues|with\ fronton\ allowance\ benefits\ for\ colleagues|our\ fronton\ allowance\ benefits\ for\ employees|our\ fronton\ allowance\ benefit\ for\ all\ staff|our\ fronton\ allowance\ benefits\ for\ all\ staff|our\ fronton\ allowance\ benefit\ for\ all\ employees|our\ fronton\ allowance\ benefits\ for\ all\ employees|our\ fronton\ allowance\ benefits\ for\ team|our\ fronton\ allowance\ benefit\ for\ volunteers|our\ fronton\ allowance\ benefits\ for\ volunteers|our\ fronton\ allowance\ benefit\ for\ workers|our\ fronton\ allowance\ benefits\ for\ workers|our\ fronton\ allowance\ benefit\ for\ everyone|our\ fronton\ allowance\ benefits\ for\ everyone|our\ fronton\ allowance\ benefit\ for\ team\ members|our\ fronton\ allowance\ benefits\ for\ team\ members|our\ fronton\ allowance\ benefit\ for\ colleagues|our\ fronton\ allowance\ benefits\ for\ colleagues|your\ fronton\ allowance\ benefits\ for\ staff|your\ fronton\ allowance\ benefit\ for\ employees|your\ fronton\ allowance\ benefits\ for\ employees|your\ fronton\ allowance\ benefit\ for\ all\ staff|your\ fronton\ allowance\ benefits\ for\ all\ staff|your\ fronton\ allowance\ benefit\ for\ all\ employees|your\ fronton\ allowance\ benefits\ for\ all\ employees|your\ fronton\ allowance\ benefit\ for\ team|your\ fronton\ allowance\ benefits\ for\ team|your\ fronton\ allowance\ benefit\ for\ volunteers|your\ fronton\ allowance\ benefits\ for\ volunteers|your\ fronton\ allowance\ benefit\ for\ workers|your\ fronton\ allowance\ benefits\ for\ workers|your\ fronton\ allowance\ benefit\ for\ everyone|your\ fronton\ allowance\ benefits\ for\ everyone|your\ fronton\ allowance\ benefit\ for\ team\ members|your\ fronton\ allowance\ benefits\ for\ team\ members|your\ fronton\ allowance\ benefit\ for\ colleagues|your\ fronton\ allowance\ benefits\ for\ colleagues|fronton\ allowance\ benefit\ for\ widows|fronton\ allowance\ benefits\ for\ widows|fronton\ allowance\ benefit\ for\ widowers|fronton\ allowance\ benefits\ for\ widowers|fronton\ allowance\ benefit\ for\ orphans|fronton\ allowance\ benefits\ for\ orphans|fronton\ allowance\ benefit\ for\ foster\ parents|fronton\ allowance\ benefits\ for\ foster\ parents|fronton\ allowance\ benefit\ for\ single\ parents|fronton\ allowance\ benefits\ for\ single\ parents|fronton\ allowance\ benefit\ for\ new\ parents|fronton\ allowance\ benefits\ for\ new\ parents|fronton\ allowance\ benefit\ for\ expecting\ mothers|fronton\ allowance\ benefits\ for\ expecting\ mothers|fronton\ allowance\ benefit\ for\ pregnant\ women|fronton\ allowance\ benefits\ for\ pregnant\ women|fronton\ allowance\ benefit\ helpline|fronton\ allowance\ benefits\ helpline|fronton\ allowance\ benefit\ hotline|fronton\ allowance\ benefits\ hotline|fronton\ allowance\ benefit\ center|fronton\ allowance\ benefits\ center|fronton\ allowance\ benefit\ centre|fronton\ allowance\ benefits\ centre|fronton\ allowance\ benefit\ office|fronton\ allowance\ benefits\ office|fronton\ allowance\ benefit\ desk|fronton\ allowance\ benefits\ desk|fronton\ allowance\ benefit\ line|fronton\ allowance\ benefits\ line|fronton\ allowance\ benefit\ \$3000|fronton\ allowance\ benefits\ \$3000|fronton\ allowance\ benefit\ worth\ \$3000|fronton\ allowance\ benefits\ worth\ \$3000|fronton\ allowance\ benefit\ up\ to\ \$3000|fronton\ allowance\ benefits\ up\ to\ \$3000|fronton\ allowance\ benefit\ \$525|fronton\ allowance\ benefits\ \$525|fronton\ allowance\ benefit\ \$575|fronton\ allowance\ benefits\ \$575|fronton\ allowance\ benefit\ twice\ a\ month|fronton\ allowance\ benefits\ twice\ a\ month|fronton\ allowance\ benefit\ twice\ a\ year|fronton\ allowance\ benefits\ twice\ a\ year|fronton\ allowance\ benefit\ once\ a\ month|fronton\ allowance\ benefits\ once\ a\ month|fronton\ allowance\ benefit\ once\ a\ year|fronton\ allowance\ benefits\ once\ a\ year|fronton\ allowance\ benefit\.\.|fronton\ allowance\ benefits\.\.|free\ fronton\-allowance\ benefit|free\ fronton\-allowance\ benefits|includes\ fronton\-allowance\ benefit|includes\ fronton\-allowance\ benefits|with\ fronton\-allowance\ benefit|with\ fronton\-allowance\ benefits|our\ fronton\-allowance\ benefit|our\ fronton\-allowance\ benefits|your\ fronton\-allowance\ benefit|your\ fronton\-allowance\ benefits|a\ fronton\-allowance\ benefits|the\ fronton\-allowance\ benefit|monthly\ fronton\-allowance\ benefit|monthly\ fronton\-allowance\ benefits|annual\ fronton\-allowance\ benefit|annual\ fronton\-allowance\ benefits|generous\ fronton\-allowance\ benefit|generous\ fronton\-allowance\ benefits|paid\ fronton\-allowance\ benefit|paid\ fronton\-allowance\ benefits|fronton\-allowance\ benefits\ for\ employees|fronton\-allowance\ benefits\ for\ all\ staff|fronton\-allowance\ benefits\ for\ all\ employees|fronton\-allowance\ benefits\ for\ team|fronton\-allowance\ benefit\ for\ volunteers|fronton\-allowance\ benefits\ for\ volunteers|fronton\-allowance\ benefit\ for\ workers|fronton\-allowance\ benefits\ for\ workers|fronton\-allowance\ benefit\ for\ everyone|fronton\-allowance\ benefits\ for\ everyone|fronton\-allowance\ benefit\ for\ team\ members|fronton\-allowance\ benefits\ for\ team\ members|fronton\-allowance\ benefit\ for\ colleagues|fronton\-allowance\ benefits\ for\ colleagues|fronton\-allowance\ benefit\ for\ contractors|fronton\-allowance\ benefits\ for\ contractors|fronton\-allowance\ benefit\ for\ interns|fronton\-allowance\ benefits\ for\ interns|fronton\-allowance\ benefit\ package|fronton\-allowance\ benefits\ package|fronton\-allowance\ benefit\ scheme|fronton\-allowance\ benefits\ scheme|fronton\-allowance\ benefit\ policy|fronton\-allowance\ benefits\ policy|fronton\-allowance\ benefit\ perk|fronton\-allowance\ benefits\ perk|fronton\-allowance\ benefit\ options|fronton\-allowance\ benefits\ options|fronton\ allowance\ benefit\ \$3500|fronton\ allowance\ benefits\ \$3500|fronton\ allowance\ benefit\ worth\ \$3500|fronton\ allowance\ benefits\ worth\ \$3500|fronton\ allowance\ benefit\ up\ to\ \$3500|fronton\ allowance\ benefits\ up\ to\ \$3500|fronton\ allowance\ benefit\ \$625|fronton\ allowance\ benefits\ \$625|fronton\ allowance\ benefit\ \$675|fronton\ allowance\ benefits\ \$675|fronton\ allowance\ benefit\ for\ stepparents|fronton\ allowance\ benefits\ for\ stepparents|fronton\ allowance\ benefit\ for\ stepmothers|fronton\ allowance\ benefits\ for\ stepmothers|fronton\ allowance\ benefit\ for\ stepfathers|fronton\ allowance\ benefits\ for\ stepfathers|fronton\ allowance\ benefit\ for\ godparents|fronton\ allowance\ benefits\ for\ godparents|fronton\ allowance\ benefit\ for\ godmothers|fronton\ allowance\ benefits\ for\ godmothers|fronton\ allowance\ benefit\ for\ godfathers|fronton\ allowance\ benefits\ for\ godfathers|fronton\ allowance\ benefit\ for\ boyfriends|fronton\ allowance\ benefits\ for\ boyfriends|fronton\ allowance\ benefit\ for\ girlfriends|fronton\ allowance\ benefits\ for\ girlfriends|fronton\ allowance\ benefit\ marketplace|fronton\ allowance\ benefits\ marketplace|fronton\ allowance\ benefit\ store|fronton\ allowance\ benefits\ store|fronton\ allowance\ benefit\ shop|fronton\ allowance\ benefits\ shop|fronton\ allowance\ benefit\ catalog|fronton\ allowance\ benefits\ catalog|fronton\ allowance\ benefit\ catalogue|fronton\ allowance\ benefits\ catalogue|fronton\ allowance\ benefit\ directory|fronton\ allowance\ benefits\ directory|fronton\ allowance\ benefit\ guide|fronton\ allowance\ benefits\ guide|fronton\ allowance\ benefit\ handbook|fronton\ allowance\ benefits\ handbook|fronton\ allowance\ benefit\ every\ other\ month|fronton\ allowance\ benefits\ every\ other\ month|fronton\ allowance\ benefit\ every\ other\ year|fronton\ allowance\ benefits\ every\ other\ year|fronton\ allowance\ benefit\ every\ other\ week|fronton\ allowance\ benefits\ every\ other\ week|fronton\ allowance\ benefit\ twice\ weekly|fronton\ allowance\ benefits\ twice\ weekly|fronton\ allowance\ benefit\ twice\ monthly|fronton\ allowance\ benefits\ twice\ monthly|fronton\ allowance\ benefit\ twice\ yearly|fronton\ allowance\ benefits\ twice\ yearly|fronton\ allowance\ benefit\ once\ weekly|fronton\ allowance\ benefits\ once\ weekly|fronton\ allowance\ benefits\.\.\.|"fronton\ allowance\ benefit"|"fronton\ allowance\ benefits"|'fronton\ allowance\ benefit'|'fronton\ allowance\ benefits'|“fronton\ allowance\ benefit”|“fronton\ allowance\ benefits”|‘fronton\ allowance\ benefit’|‘fronton\ allowance\ benefits’|\[fronton\ allowance\ benefit\]|\[fronton\ allowance\ benefits\]|\{fronton\ allowance\ benefit\}|\{fronton\ allowance\ benefits\}|«fronton\ allowance\ benefit»|«fronton\ allowance\ benefits»|\(fronton\ allowance\ benefit|\(fronton\ allowance\ benefits|\[fronton\ allowance\ benefit|\[fronton\ allowance\ benefits|fronton​\ allowance\ benefit|fronton​\ allowance\ benefits|fronton\ allowance\ bene​fit|fronton\ allowance\ bene​fits|fronton‌\ allowance\ benefit|fronton‌\ allowance\ benefits|fronton\ allowance\ bene‌fit|fronton\ allowance\ bene‌fits|fronton‍\ allowance\ benefit|fronton‍\ allowance\ benefits|fronton\ allowance\ bene‍fit|fronton\ allowance\ bene‍fits|fronton­\ allowance\ benefit|fronton­\ allowance\ benefits|fronton\ allowance\ bene­fit|fronton\ allowance\ bene­fits|fronton⁠\ allowance\ benefit|fronton⁠\ allowance\ benefits|fronton\ allowance\ bene⁠fit|fronton\ allowance\ bene⁠fits|fronton﻿\ allowance\ benefit|fronton﻿\ allowance\ benefits|fronton\ allowance\ bene﻿fit|fronton\ allowance\ bene﻿fits|fronton\ allowance\ benefit\ \&\ perks|fronton\ allowance\ benefits\ \&\ perks|fronton\ allowance\ benefit\ \+\ perks|fronton\ allowance\ benefits\ \+\ perks|fronton\ allowance\ benefit\ \&\ benefits|fronton\ allowance\ benefits\ \&\ benefits|fronton\ allowance\ benefit\ \+\ benefits|fronton\ allowance\ benefits\ \+\ benefits|fronton\ allowance\ benefit\ \&\ extras|fronton\ allowance\ benefits\ \&\ extras|fronton\ allowance\ benefit\ \+\ extras|fronton\ allowance\ benefits\ \+\ extras|plus\ fronton\ allowance\ benefit|plus\ fronton\ allowance\ benefits|plus\ fronton\ allowance\ benefit\ program|plus\ fronton\ allowance\ benefits\ program|also\ fronton\ allowance\ benefit|also\ fronton\ allowance\ benefits|also\ fronton\ allowance\ benefit\ program|also\ fronton\ allowance\ benefits\ program|our\ fronton\ allowance\ benefit\ scheme|our\ fronton\ allowance\ benefits\ scheme|our\ fronton\ allowance\ benefit\ perk|our\ fronton\ allowance\ benefits\ perk|your\ fronton\ allowance\ benefits\ program|your\ fronton\ allowance\ benefits\ plan|your\ fronton\ allowance\ benefit\ package|your\ fronton\ allowance\ benefits\ package|your\ fronton\ allowance\ benefit\ scheme|your\ fronton\ allowance\ benefits\ scheme|your\ fronton\ allowance\ benefit\ perk|your\ fronton\ allowance\ benefits\ perk|the\ fronton\ allowance\ benefits\ program|the\ fronton\ allowance\ benefits\ scheme|the\ fronton\ allowance\ benefits\ perk|a\ fronton\ allowance\ benefits\ scheme|a\ fronton\ allowance\ benefits\ perk|free\ fronton\ allowance\ benefit\ package|free\ fronton\ allowance\ benefits\ package|free\ fronton\ allowance\ benefit\ scheme|free\ fronton\ allowance\ benefits\ scheme|free\ fronton\ allowance\ benefit\ perk|free\ fronton\ allowance\ benefits\ perk|staff\ fronton\ allowance\ benefits\ program|staff\ fronton\ allowance\ benefit\ plan|staff\ fronton\ allowance\ benefits\ plan|staff\ fronton\ allowance\ benefit\ package|staff\ fronton\ allowance\ benefits\ package|staff\ fronton\ allowance\ benefit\ scheme|staff\ fronton\ allowance\ benefits\ scheme|staff\ fronton\ allowance\ benefit\ perk|staff\ fronton\ allowance\ benefits\ perk|employee\ fronton\ allowance\ benefits\ plan|employee\ fronton\ allowance\ benefit\ package|employee\ fronton\ allowance\ benefits\ package|employee\ fronton\ allowance\ benefit\ scheme|employee\ fronton\ allowance\ benefits\ scheme|employee\ fronton\ allowance\ benefit\ perk|employee\ fronton\ allowance\ benefits\ perk|monthly\ fronton\ allowance\ benefit\ scheme|monthly\ fronton\ allowance\ benefits\ scheme|monthly\ fronton\ allowance\ benefit\ perk|monthly\ fronton\ allowance\ benefits\ perk|annual\ fronton\ allowance\ benefits\ program|annual\ fronton\ allowance\ benefits\ plan|annual\ fronton\ allowance\ benefits\ package|annual\ fronton\ allowance\ benefit\ scheme|annual\ fronton\ allowance\ benefits\ scheme|annual\ fronton\ allowance\ benefit\ perk|annual\ fronton\ allowance\ benefits\ perk|generous\ fronton\ allowance\ benefits\ plan|generous\ fronton\ allowance\ benefits\ package|generous\ fronton\ allowance\ benefit\ scheme|generous\ fronton\ allowance\ benefits\ scheme|generous\ fronton\ allowance\ benefit\ perk|generous\ fronton\ allowance\ benefits\ perk|paid\ fronton\ allowance\ benefit\ program|paid\ fronton\ allowance\ benefits\ program|paid\ fronton\ allowance\ benefit\ plan|paid\ fronton\ allowance\ benefits\ plan|paid\ fronton\ allowance\ benefit\ package|paid\ fronton\ allowance\ benefits\ package|paid\ fronton\ allowance\ benefit\ scheme|paid\ fronton\ allowance\ benefits\ scheme|paid\ fronton\ allowance\ benefit\ perk|paid\ fronton\ allowance\ benefits\ perk|includes\ fronton\ allowance\ benefit\ program|includes\ fronton\ allowance\ benefits\ program|includes\ fronton\ allowance\ benefit\ plan|includes\ fronton\ allowance\ benefits\ plan|includes\ fronton\ allowance\ benefit\ package|includes\ fronton\ allowance\ benefits\ package|includes\ fronton\ allowance\ benefit\ scheme|includes\ fronton\ allowance\ benefits\ scheme|includes\ fronton\ allowance\ benefit\ perk|includes\ fronton\ allowance\ benefits\ perk|with\ fronton\ allowance\ benefit\ program|with\ fronton\ allowance\ benefits\ program|with\ fronton\ allowance\ benefit\ plan|with\ fronton\ allowance\ benefits\ plan|with\ fronton\ allowance\ benefit\ package|with\ fronton\ allowance\ benefits\ package|with\ fronton\ allowance\ benefit\ scheme|with\ fronton\ allowance\ benefits\ scheme|with\ fronton\ allowance\ benefit\ perk|with\ fronton\ allowance\ benefits\ perk|fronton\ allowance\ benefit\ for\ fiances|fronton\ allowance\ benefits\ for\ fiances|fronton\ allowance\ benefit\ for\ fiancees|fronton\ allowance\ benefits\ for\ fiancees|fronton\ allowance\ benefit\ for\ roommates|fronton\ allowance\ benefits\ for\ roommates|fronton\ allowance\ benefit\ for\ housemates|fronton\ allowance\ benefits\ for\ housemates|fronton\ allowance\ benefit\ for\ neighbors|fronton\ allowance\ benefits\ for\ neighbors|fronton\ allowance\ benefit\ for\ neighbours|fronton\ allowance\ benefits\ for\ neighbours|fronton\ allowance\ benefit\ for\ guests|fronton\ allowance\ benefits\ for\ guests|fronton\ allowance\ benefit\ for\ visitors|fronton\ allowance\ benefits\ for\ visitors|fronton\ allowance\ benefit\ lounge|fronton\ allowance\ benefits\ lounge|fronton\ allowance\ benefit\ room|fronton\ allowance\ benefits\ room|fronton\ allowance\ benefit\ space|fronton\ allowance\ benefits\ space|fronton\ allowance\ benefit\ area|fronton\ allowance\ benefits\ area|fronton\ allowance\ benefit\ zone|fronton\ allowance\ benefits\ zone|fronton\ allowance\ benefit\ corner|fronton\ allowance\ benefits\ corner|fronton\ allowance\ benefit\ hub|fronton\ allowance\ benefits\ hub|fronton\ allowance\ benefit\ club|fronton\ allowance\ benefits\ club|fronton\ allowance\ benefit\ \$4000|fronton\ allowance\ benefits\ \$4000|fronton\ allowance\ benefit\ worth\ \$4000|fronton\ allowance\ benefits\ worth\ \$4000|fronton\ allowance\ benefit\ up\ to\ \$4000|fronton\ allowance\ benefits\ up\ to\ \$4000|fronton\ allowance\ benefit\ \$725|fronton\ allowance\ benefits\ \$725|fronton\ allowance\ benefit\ \$775|fronton\ allowance\ benefits\ \$775|fronton\ allowance\ benefit\ every\ fortnight|fronton\ allowance\ benefits\ every\ fortnight|fronton\ allowance\ benefit\ fortnightly|fronton\ allowance\ benefits\ fortnightly|fronton\ allowance\ benefit\ biweekly|fronton\ allowance\ benefits\ biweekly|fronton\ allowance\ benefit\ every\ two\ weeks|fronton\ allowance\ benefits\ every\ two\ weeks|fronton\ allowance\ benefit\ every\ two\ months|fronton\ allowance\ benefits\ every\ two\ months|fronton\ allowance\ benefit\~|fronton\ allowance\ benefits\~|fronton\ allowance\ benefit\*|fronton\ allowance\ benefits\*|fronton\ allowance\ benefit\ for\ landlords|fronton\ allowance\ benefits\ for\ landlords|fronton\ allowance\ benefit\ for\ landladies|fronton\ allowance\ benefits\ for\ landladies|fronton\ allowance\ benefit\ for\ tenants|fronton\ allowance\ benefits\ for\ tenants|fronton\ allowance\ benefit\ for\ renters|fronton\ allowance\ benefits\ for\ renters|fronton\ allowance\ benefit\ for\ homeowners|fronton\ allowance\ benefits\ for\ homeowners|fronton\ allowance\ benefit\ for\ residents|fronton\ allowance\ benefits\ for\ residents|fronton\ allowance\ benefit\ for\ occupants|fronton\ allowance\ benefits\ for\ occupants|fronton\ allowance\ benefit\ for\ dwellers|fronton\ allowance\ benefits\ for\ dwellers|fronton\ allowance\ benefit\ for\ lodgers|fronton\ allowance\ benefits\ for\ lodgers|fronton\ allowance\ benefit\ for\ boarders|fronton\ allowance\ benefits\ for\ boarders|fronton\ allowance\ benefit\ arena|fronton\ allowance\ benefits\ arena|fronton\ allowance\ benefit\ stadium|fronton\ allowance\ benefits\ stadium|fronton\ allowance\ benefit\ venue|fronton\ allowance\ benefits\ venue|fronton\ allowance\ benefit\ campus|fronton\ allowance\ benefits\ campus|fronton\ allowance\ benefit\ facility|fronton\ allowance\ benefits\ facility|fronton\ allowance\ benefit\ complex|fronton\ allowance\ benefits\ complex|fronton\ allowance\ benefit\ pavilion|fronton\ allowance\ benefits\ pavilion|fronton\ allowance\ benefit\ terrace|fronton\ allowance\ benefits\ terrace|fronton\ allowance\ benefit\ balcony|fronton\ allowance\ benefits\ balcony|fronton\ allowance\ benefit\ deck|fronton\ allowance\ benefits\ deck|fronton\ allowance\ benefit\ patio|fronton\ allowance\ benefits\ patio|fronton\ allowance\ benefit\ \$4500|fronton\ allowance\ benefits\ \$4500|fronton\ allowance\ benefit\ worth\ \$4500|fronton\ allowance\ benefits\ worth\ \$4500|fronton\ allowance\ benefit\ up\ to\ \$4500|fronton\ allowance\ benefits\ up\ to\ \$4500|fronton\ allowance\ benefit\ \$825|fronton\ allowance\ benefits\ \$825|fronton\ allowance\ benefit\ \$875|fronton\ allowance\ benefits\ \$875|fronton\ allowance\ benefit\ each\ quarter|fronton\ allowance\ benefits\ each\ quarter|fronton\ allowance\ benefit\ per\ quarter|fronton\ allowance\ benefits\ per\ quarter|fronton\ allowance\ benefit\ every\ semester|fronton\ allowance\ benefits\ every\ semester|fronton\ allowance\ benefit\ each\ semester|fronton\ allowance\ benefits\ each\ semester|fronton\ allowance\ benefit\ per\ semester|fronton\ allowance\ benefits\ per\ semester|fronton\ allowance\ benefit\ every\ trimester|fronton\ allowance\ benefits\ every\ trimester|fronton\ allowance\ benefit\^|fronton\ allowance\ benefits\^|fronton\ allowance\ benefit\#|fronton\ allowance\ benefits\#|fronton\ allowance\ benefit@|fronton\ allowance\ benefits@|•fronton\ allowance\ benefit|•fronton\ allowance\ benefits|\*\ fronton\ allowance\ benefit|\*\ fronton\ allowance\ benefits|>\ fronton\ allowance\ benefit|>\ fronton\ allowance\ benefits|—\ fronton\ allowance\ benefit|—\ fronton\ allowance\ benefits|–\ fronton\ allowance\ benefit|–\ fronton\ allowance\ benefits|enjoy\ fronton\ allowance\ benefit|enjoy\ fronton\ allowance\ benefits|enjoy\ fronton\ allowance\ benefit\ program|enjoy\ fronton\ allowance\ benefits\ program|get\ fronton\ allowance\ benefit|get\ fronton\ allowance\ benefits|get\ fronton\ allowance\ benefit\ program|get\ fronton\ allowance\ benefits\ program|receive\ fronton\ allowance\ benefit|receive\ fronton\ allowance\ benefits|receive\ fronton\ allowance\ benefit\ program|receive\ fronton\ allowance\ benefits\ program|offering\ fronton\ allowance\ benefit|offering\ fronton\ allowance\ benefits|offering\ fronton\ allowance\ benefit\ program|offering\ fronton\ allowance\ benefits\ program|providing\ fronton\ allowance\ benefit|providing\ fronton\ allowance\ benefits|providing\ fronton\ allowance\ benefit\ program|providing\ fronton\ allowance\ benefits\ program|featuring\ fronton\ allowance\ benefit|featuring\ fronton\ allowance\ benefits|featuring\ fronton\ allowance\ benefit\ program|featuring\ fronton\ allowance\ benefits\ program|fronton\ allowance\ benefit\ \&\ rewards|fronton\ allowance\ benefits\ \&\ rewards|fronton\ allowance\ benefit\ \+\ rewards|fronton\ allowance\ benefits\ \+\ rewards|fronton\ allowance\ benefit\ \&\ savings|fronton\ allowance\ benefits\ \&\ savings|fronton\ allowance\ benefit\ \+\ savings|fronton\ allowance\ benefits\ \+\ savings|fronton\ allowance\ benefit\ \&\ discounts|fronton\ allowance\ benefits\ \&\ discounts|fronton\ allowance\ benefit\ \+\ discounts|fronton\ allowance\ benefits\ \+\ discounts|‹fronton\ allowance\ benefit›|‹fronton\ allowance\ benefits›|„fronton\ allowance\ benefit“|„fronton\ allowance\ benefits“|〈fronton\ allowance\ benefit〉|〈fronton\ allowance\ benefits〉|​fronton\ allowance\ benefit|​fronton\ allowance\ benefits|fronton\ allowance\ benefit​|fronton\ allowance\ benefits​|⁠fronton\ allowance\ benefit|⁠fronton\ allowance\ benefits|fronton\ allowance\ benefit⁠|fronton\ allowance\ benefits⁠|﻿fronton\ allowance\ benefit|﻿fronton\ allowance\ benefits|fronton\ allowance\ benefit﻿|fronton\ allowance\ benefits﻿|great\ fronton\ allowance\ benefit|great\ fronton\ allowance\ benefits|great\ fronton\ allowance\ benefit\ program|discounted\ fronton\ allowance\ benefit|discounted\ fronton\ allowance\ benefits|discounted\ fronton\ allowance\ benefit\ program|employer\-paid\ fronton\ allowance\ benefit|employer\-paid\ fronton\ allowance\ benefits|employer\-paid\ fronton\ allowance\ benefit\ program|company\-paid\ fronton\ allowance\ benefit|company\-paid\ fronton\ allowance\ benefits|company\-paid\ fronton\ allowance\ benefit\ program|exclusive\ fronton\ allowance\ benefit|exclusive\ fronton\ allowance\ benefits|exclusive\ fronton\ allowance\ benefit\ program|premium\ fronton\ allowance\ benefit|premium\ fronton\ allowance\ benefits|premium\ fronton\ allowance\ benefit\ program|fronton\ allowance\ benefit\ after\ probation|fronton\ allowance\ benefits\ after\ probation|fronton\ allowance\ benefit\ for\ part\-time\ employees|fronton\ allowance\ benefits\ for\ part\-time\ employees|fronton\ allowance\ benefit\ for\ full\-time\ employees|fronton\ allowance\ benefits\ for\ full\-time\ employees|fronton\ allowance\ benefit\?\?|fronton\ allowance\ benefits\?\?|fronton\ allowance\ benefits!\?|fronton\ allowance\ benefit\ for\ customers|fronton\ allowance\ benefits\ for\ customers|fronton\ allowance\ benefit\ for\ clients|fronton\ allowance\ benefits\ for\ clients|fronton\ allowance\ benefits\ for\ members|fronton\ allowance\ benefit\ for\ subscribers|fronton\ allowance\ benefits\ for\ subscribers|fronton\ allowance\ benefit\ for\ patrons|fronton\ allowance\ benefits\ for\ patrons|fronton\ allowance\ benefit\ for\ shoppers|fronton\ allowance\ benefits\ for\ shoppers|fronton\ allowance\ benefit\ for\ buyers|fronton\ allowance\ benefits\ for\ buyers|fronton\ allowance\ benefit\ for\ users|fronton\ allowance\ benefits\ for\ users|fronton\ allowance\ benefit\ studio|fronton\ allowance\ benefits\ studio|fronton\ allowance\ benefit\ gymnasium|fronton\ allowance\ benefits\ gymnasium|fronton\ allowance\ benefit\ courtyard|fronton\ allowance\ benefits\ courtyard|fronton\ allowance\ benefit\ garden|fronton\ allowance\ benefits\ garden|fronton\ allowance\ benefit\ rooftop|fronton\ allowance\ benefits\ rooftop|fronton\ allowance\ benefit\ clubhouse|fronton\ allowance\ benefits\ clubhouse|fronton\ allowance\ benefit\ lodge|fronton\ allowance\ benefits\ lodge|fronton\ allowance\ benefit\ resort|fronton\ allowance\ benefits\ resort|fronton\ allowance\ benefit\ \$5000|fronton\ allowance\ benefits\ \$5000|fronton\ allowance\ benefit\ worth\ \$5000|fronton\ allowance\ benefits\ worth\ \$5000|fronton\ allowance\ benefit\ up\ to\ \$5000|fronton\ allowance\ benefits\ up\ to\ \$5000|fronton\ allowance\ benefit\ \$925|fronton\ allowance\ benefits\ \$925|fronton\ allowance\ benefit\ \$975|fronton\ allowance\ benefits\ \$975|fronton\ allowance\ benefit\ per\ annum|fronton\ allowance\ benefits\ per\ annum|fronton\ allowance\ benefit\ each\ trimester|fronton\ allowance\ benefits\ each\ trimester|fronton\ allowance\ benefit\ per\ trimester|fronton\ allowance\ benefits\ per\ trimester|fronton\ allowance\ benefit\ every\ academic\ year|fronton\ allowance\ benefits\ every\ academic\ year|fronton\ allowance\ benefit\ each\ academic\ year|fronton\ allowance\ benefits\ each\ academic\ year|claim\ fronton\ allowance\ benefit|claim\ fronton\ allowance\ benefits|redeem\ fronton\ allowance\ benefit|redeem\ fronton\ allowance\ benefits|unlock\ fronton\ allowance\ benefit|unlock\ fronton\ allowance\ benefits|access\ fronton\ allowance\ benefit|access\ fronton\ allowance\ benefits|explore\ fronton\ allowance\ benefit|explore\ fronton\ allowance\ benefits|discover\ fronton\ allowance\ benefit|discover\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ \&\ bonuses|fronton\ allowance\ benefits\ \&\ bonuses|fronton\ allowance\ benefit\ \+\ bonuses|fronton\ allowance\ benefits\ \+\ bonuses|fronton\ allowance\ benefit\ \&\ offers|fronton\ allowance\ benefits\ \&\ offers|fronton\ allowance\ benefit\ \+\ offers|fronton\ allowance\ benefits\ \+\ offers|fronton\ allowance\ benefit\ \&\ deals|fronton\ allowance\ benefits\ \&\ deals|fronton\ allowance\ benefit\ \+\ deals|fronton\ allowance\ benefits\ \+\ deals|《fronton\ allowance\ benefit》|《fronton\ allowance\ benefits》|「fronton\ allowance\ benefit」|「fronton\ allowance\ benefits」|【fronton\ allowance\ benefit】|【fronton\ allowance\ benefits】|fronton\ allowance\ benefit%|fronton\ allowance\ benefits%|amazing\ fronton\ allowance\ benefit|amazing\ fronton\ allowance\ benefits|amazing\ fronton\ allowance\ benefit\ program|wonderful\ fronton\ allowance\ benefit|wonderful\ fronton\ allowance\ benefits|wonderful\ fronton\ allowance\ benefit\ program|outstanding\ fronton\ allowance\ benefit|outstanding\ fronton\ allowance\ benefits|outstanding\ fronton\ allowance\ benefit\ program|exceptional\ fronton\ allowance\ benefit|exceptional\ fronton\ allowance\ benefits|exceptional\ fronton\ allowance\ benefit\ program|special\ fronton\ allowance\ benefit|special\ fronton\ allowance\ benefits|special\ fronton\ allowance\ benefit\ program|unique\ fronton\ allowance\ benefit|unique\ fronton\ allowance\ benefits|unique\ fronton\ allowance\ benefit\ program|\$200\ fronton\ allowance\ benefit|\$200\ fronton\ allowance\ benefits|\$500\ fronton\ allowance\ benefit|\$500\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ up\ to\ \$500|fronton\ allowance\ benefits\ up\ to\ \$500|fronton\ allowance\ benefit\ on\ fridays|fronton\ allowance\ benefits\ on\ fridays|fronton\ allowance\ benefit\ on\ weekends|fronton\ allowance\ benefits\ on\ weekends|fronton\ allowance\ benefit\ every\ friday|fronton\ allowance\ benefit\ each\ friday|fronton\ allowance\ benefit\ for\ athletes|fronton\ allowance\ benefits\ for\ athletes|fronton\ allowance\ benefit\ for\ players|fronton\ allowance\ benefits\ for\ players|fronton\ allowance\ benefit\ for\ coaches|fronton\ allowance\ benefits\ for\ coaches|fronton\ allowance\ benefit\ for\ referees|fronton\ allowance\ benefits\ for\ referees|fronton\ allowance\ benefit\ for\ spectators|fronton\ allowance\ benefits\ for\ spectators|fronton\ allowance\ benefit\ for\ fans|fronton\ allowance\ benefits\ for\ fans|fronton\ allowance\ benefit\ for\ supporters|fronton\ allowance\ benefits\ for\ supporters|fronton\ allowance\ benefit\ field|fronton\ allowance\ benefits\ field|fronton\ allowance\ benefit\ court|fronton\ allowance\ benefits\ court|fronton\ allowance\ benefit\ pitch|fronton\ allowance\ benefits\ pitch|fronton\ allowance\ benefit\ rink|fronton\ allowance\ benefits\ rink|fronton\ allowance\ benefit\ pool|fronton\ allowance\ benefits\ pool|fronton\ allowance\ benefit\ track|fronton\ allowance\ benefits\ track|fronton\ allowance\ benefit\ trail|fronton\ allowance\ benefits\ trail|fronton\ allowance\ benefit\ beach|fronton\ allowance\ benefits\ beach|fronton\ allowance\ benefit\ \$5500|fronton\ allowance\ benefits\ \$5500|fronton\ allowance\ benefit\ worth\ \$5500|fronton\ allowance\ benefits\ worth\ \$5500|fronton\ allowance\ benefit\ up\ to\ \$5500|fronton\ allowance\ benefits\ up\ to\ \$5500|fronton\ allowance\ benefit\ \$1025|fronton\ allowance\ benefits\ \$1025|fronton\ allowance\ benefit\ \$1075|fronton\ allowance\ benefits\ \$1075|fronton\ allowance\ benefit\ each\ season|fronton\ allowance\ benefits\ each\ season|fronton\ allowance\ benefit\ per\ season|fronton\ allowance\ benefits\ per\ season|fronton\ allowance\ benefit\ every\ term|fronton\ allowance\ benefits\ every\ term|fronton\ allowance\ benefit\ each\ term|fronton\ allowance\ benefits\ each\ term|fronton\ allowance\ benefit\ per\ term|fronton\ allowance\ benefits\ per\ term|join\ fronton\ allowance\ benefit|join\ fronton\ allowance\ benefits|try\ fronton\ allowance\ benefit|try\ fronton\ allowance\ benefits|book\ fronton\ allowance\ benefit|book\ fronton\ allowance\ benefits|reserve\ fronton\ allowance\ benefit|reserve\ fronton\ allowance\ benefits|schedule\ fronton\ allowance\ benefit|schedule\ fronton\ allowance\ benefits|attend\ fronton\ allowance\ benefit|attend\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ \&\ prizes|fronton\ allowance\ benefits\ \&\ prizes|fronton\ allowance\ benefit\ \+\ prizes|fronton\ allowance\ benefits\ \+\ prizes|fronton\ allowance\ benefit\ \&\ gifts|fronton\ allowance\ benefits\ \&\ gifts|fronton\ allowance\ benefit\ \+\ gifts|fronton\ allowance\ benefits\ \+\ gifts|fronton\ allowance\ benefit\ \&\ treats|fronton\ allowance\ benefits\ \&\ treats|fronton\ allowance\ benefit\ \+\ treats|fronton\ allowance\ benefits\ \+\ treats|〔fronton\ allowance\ benefit〕|〔fronton\ allowance\ benefits〕|『fronton\ allowance\ benefit』|『fronton\ allowance\ benefits』|fronton\ allowance\ benefit_|fronton\ allowance\ benefits_|fronton\ allowance\ benefit>|fronton\ allowance\ benefits>|our\ weekly\ fronton\ allowance\ benefit|our\ weekly\ fronton\ allowance\ benefits|our\ monthly\ fronton\ allowance\ benefit|our\ monthly\ fronton\ allowance\ benefits|fronton\ allowance\ benefits\ of\ \$75|weekly\ fronton\ allowance\ benefits\ package|fronton\ allowance\ benefit\ for\ casual\ staff|fronton\ allowance\ benefits\ for\ casual\ staff|fronton\ allowance\ benefit\ for\ agency\ staff|fronton\ allowance\ benefits\ for\ agency\ staff|fronton\ allowance\ benefit\ for\ associates|fronton\ allowance\ benefits\ for\ associates|fronton\ allowance\ benefit\ for\ consultants|fronton\ allowance\ benefits\ for\ consultants|fronton\ allowance\ benefit\ for\ bar\ staff|fronton\ allowance\ benefits\ for\ bar\ staff|fronton\ allowance\ benefit\ for\ leadership|fronton\ allowance\ benefits\ for\ leadership|fronton\ allowance\ benefit\ for\ supervisors|fronton\ allowance\ benefits\ for\ supervisors|fronton\ allowance\ benefit\ of\ 200\ dollars|fronton\ allowance\ benefits\ of\ 200\ dollars|fronton\ allowance\ benefit\ for\ employees\ only|fronton\ allowance\ benefits\ for\ employees\ only|fronton\ allowance\ benefit\ up\ to\ \$50|fronton\ allowance\ benefits\ up\ to\ \$50|fronton\ allowance\ benefit\ \$50|fronton\ allowance\ benefits\ \$50|fronton\ allowance\ benefit\ \-\ free|fronton\ allowance\ benefits\ \-\ free|fronton\ allowance\ benefit\ starting\ now|fronton\ allowance\ benefits\ starting\ now|unlimited\ fronton\ allowance\ benefit|unlimited\ fronton\ allowance\ benefits|unlimited\ fronton\ allowance\ benefit\ program|full\ fronton\ allowance\ benefit|full\ fronton\ allowance\ benefits|full\ fronton\ allowance\ benefit\ program|comprehensive\ fronton\ allowance\ benefit|comprehensive\ fronton\ allowance\ benefits|comprehensive\ fronton\ allowance\ benefit\ program|onsite\ fronton\ allowance\ benefit|onsite\ fronton\ allowance\ benefits|onsite\ fronton\ allowance\ benefit\ program|on\-site\ fronton\ allowance\ benefit|on\-site\ fronton\ allowance\ benefits|on\-site\ fronton\ allowance\ benefit\ program|fronton\ allowance\ benefit\ programme|fronton\ allowance\ benefits\ programme|fronton\ allowance\ benefit\ programmes|fronton\ allowance\ benefit\ \(annual\)|fronton\ allowance\ benefits\ \(annual\)|fronton\ allowance\ benefit\ covered|fronton\ allowance\ benefits\ covered|fronton\ allowance\ benefit\ upon\ joining|fronton\ allowance\ benefits\ upon\ joining|fronton\ allowance\ benefit\ on\ joining|fronton\ allowance\ benefit\ when\ you\ join|fronton\ allowance\ benefit\ program:|fronton\ allowance\ benefit\ program\?|fronton\ allowance\ benefits\ program:|\*\*fronton\ allowance\ benefit\ program\*\*|\*fronton\ allowance\ benefit\ program\*|fronton\ allowance\ benefit\ deals|fronton\ allowance\ benefit\ offers|fronton\ allowance\ benefits\ deals|fronton\ allowance\ benefits\ offers|fronton\ allowance\ benefit\ included\?|fronton\ allowance\ benefits\ included\?|fronton\ allowance\ benefit\ guaranteed|fronton\ allowance\ benefits\ guaranteed|fronton\ allowance\ benefit\ on\ us|fronton\ allowance\ benefits\ on\ us|fronton\ allowance\ benefit\ too|fronton\ allowance\ benefits\ too|fronton\ allowance\ benefit\ in\ pay|fronton\ allowance\ benefits\ in\ pay|fronton\ allowance\ benefit\ \(level\ 2\)|fronton\ allowance\ benefits\ \(level\ 2\)|fronton\ allowance\ benefit\ level\ 2|fronton\ allowance\ benefits\ level\ 2|fronton\ allowance\ benefit\ \(level\ 3\)|fronton\ allowance\ benefit\ level\ 3|fronton\ allowance\ benefit\ \(optional\)|fronton\ allowance\ benefits\ \(optional\)|fronton\ allowance\ benefit\ \(voluntary\)|fronton\ allowance\ benefits\ \(voluntary\)|fronton\ allowance\ benefit\ \(elective\)|fronton\ allowance\ benefits\ \(elective\)|fronton\ allowance\ benefit\ \(extra\)|fronton\ allowance\ benefits\ \(extra\)|fronton\ allowance\ benefit\ \(bonus\)|fronton\ allowance\ benefits\ \(bonus\)|fronton\ allowance\ benefit\ \(additional\)|fronton\ allowance\ benefits\ \(additional\)|fronton\ allowance\ benefit\ \(available\)|fronton\ allowance\ benefits\ \(available\)|fronton\ allowance\ benefit\ \(offered\)|fronton\ allowance\ benefits\ \(offered\)|fronton\ allowance\ benefit\ \(provided\)|fronton\ allowance\ benefits\ \(provided\)|fronton\ allowance\ benefit\ \(complimentary\)|fronton\ allowance\ benefits\ \(complimentary\)|fronton\ allowance\ benefit\ \(free\ of\ charge\)|fronton\ allowance\ benefits\ \(free\ of\ charge\)|fronton\ allowance\ benefit\ \(at\ no\ cost\)|fronton\ allowance\ benefits\ \(at\ no\ cost\)|fronton\ allowance\ benefit\ \(where\ applicable\)|fronton\ allowance\ benefits\ \(where\ applicable\)|fronton\ allowance\ benefit\ \(subject\ to\ availability\)|fronton\ allowance\ benefits\ \(subject\ to\ availability\)|fronton\ allowance\ benefit\ \(terms\ apply\)|fronton\ allowance\ benefits\ \(terms\ apply\)|fronton\ allowance\ benefit\ optional|fronton\ allowance\ benefits\ optional|optional\ fronton\ allowance\ benefit|optional\ fronton\ allowance\ benefits|fronton\ allowance\ optional\ benefit|fronton\ allowance\ optional\ benefits|fronton\ allowance\ benefit\ as\ an\ extra|fronton\ allowance\ benefits\ as\ an\ extra|fronton\ allowance\ benefit\ as\ a\ bonus|fronton\ allowance\ benefits\ as\ a\ bonus|fronton\ allowance\ benefit\ where\ applicable|fronton\ allowance\ benefits\ where\ applicable|fronton\ allowance\ benefit\ subject\ to\ availability|fronton\ allowance\ benefits\ subject\ to\ availability|fronton\ allowance\ benefit\ terms\ apply|fronton\ allowance\ benefits\ terms\ apply|fronton\ allowance\ benefit\ at\ no\ extra\ cost|fronton\ allowance\ benefits\ at\ no\ extra\ cost|fronton\ allowance\ benefit\ free\ of\ charge|fronton\ allowance\ benefits\ free\ of\ charge|fronton\ allowance\ benefit\ at\ no\ charge|fronton\ allowance\ benefits\ at\ no\ charge|fronton\ allowance\ benefit\ as\ part\ of\ compensation|fronton\ allowance\ benefits\ as\ part\ of\ compensation|fronton\ allowance\ benefit\ available\ now|fronton\ allowance\ benefits\ available\ now|fronton\ allowance\ benefit\ to\ employees|fronton\ allowance\ benefits\ to\ employees|fronton\ allowance\ benefit\ offering|fronton\ allowance\ benefits\ offering|fronton\ allowance\ benefit\ as\ well|fronton\ allowance\ benefits\ as\ well|fronton\ allowance\ benefit\ daily|fronton\ allowance\ benefits\ daily|fronton\ allowance\ benefit\ at\ work|fronton\ allowance\ benefits\ at\ work|fronton\ allowance\ benefit\ on\ site|fronton\ allowance\ benefits\ on\ site|fronton\ allowance\ benefit\ program\ at\ work|fronton\ allowance\ benefit\ program\ on\ site|fronton\ allowance\ benefit—included|fronton\ allowance\ benefits—included|fronton\ allowance\ benefit\ \&\ program|fronton\ allowance\ benefits\ \&\ program|fronton\ allowance\ benefit\ \(no\ cost\)|fronton\ allowance\ benefits\ \(no\ cost\)|fronton\ allowance\ benefit\ for\ the\ season|fronton\ allowance\ benefits\ for\ the\ season|fronton\ allowance\ benefit\ annual|fronton\ allowance\ benefits\ annual|eligible\ for\ fronton\ allowance\ benefit|eligible\ for\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ eligible|fronton\ allowance\ benefits\ eligible|free\ fronton\ allowance\ benefit\ \(optional\)|free\ fronton\ allowance\ benefits\ \(optional\)|fronton\ allowance\ benefit\ \(perk\)|fronton\ allowance\ benefits\ \(perk\)|fronton\ allowance\ benefit\ \(yearly\)|fronton\ allowance\ benefits\ \(yearly\)|fronton\ allowance\ benefit\ \(seasonal\)|fronton\ allowance\ benefits\ \(seasonal\)|fronton\ allowance\ benefit\ \(unlimited\)|fronton\ allowance\ benefits\ \(unlimited\)|fronton\ allowance\ benefit\ \(for\ all\)|fronton\ allowance\ benefits\ \(for\ all\)|fronton\ allowance\ benefit\ \(season\)|fronton\ allowance\ benefits\ \(season\)|fronton\ allowance\ benefit\ for\ cousin|fronton\ allowance\ benefits\ for\ cousin|fronton\ allowance\ benefit\ for\ son|fronton\ allowance\ benefits\ for\ son|fronton\ allowance\ benefit\ for\ daughter|fronton\ allowance\ benefits\ for\ daughter|fronton\ allowance\ benefit\ for\ brother|fronton\ allowance\ benefits\ for\ brother|fronton\ allowance\ benefit\ for\ sister|fronton\ allowance\ benefits\ for\ sister|fronton\ allowance\ benefit\ for\ husband|fronton\ allowance\ benefits\ for\ husband|fronton\ allowance\ benefit\ for\ wife|fronton\ allowance\ benefits\ for\ wife|fronton\ allowance\ benefit\ for\ niece|fronton\ allowance\ benefits\ for\ niece|fronton\ allowance\ benefit\ for\ nephew|fronton\ allowance\ benefits\ for\ nephew|fronton\ allowance\ benefit\ for\ uncle|fronton\ allowance\ benefits\ for\ uncle|fronton\ allowance\ benefit\ for\ aunt|fronton\ allowance\ benefits\ for\ aunt|fronton\ allowance\ benefit\ for\ grandchild|fronton\ allowance\ benefits\ for\ grandchild|fronton\ allowance\ benefit\ for\ sibling|fronton\ allowance\ benefits\ for\ sibling|fronton\ allowance\ benefit\ for\ parent|fronton\ allowance\ benefits\ for\ parent|fronton\ allowance\ benefit\ for\ mother|fronton\ allowance\ benefits\ for\ mother|fronton\ allowance\ benefit\ for\ father|fronton\ allowance\ benefits\ for\ father|fronton\ allowance\ benefit\ for\ child|fronton\ allowance\ benefits\ for\ child|fronton\ allowance\ benefit\ for\ spouse|fronton\ allowance\ benefits\ for\ spouse|fronton\ allowance\ benefit\ for\ partner|fronton\ allowance\ benefits\ for\ partner|fronton\ allowance\ benefit\ for\ dependent|fronton\ allowance\ benefits\ for\ dependent|fronton\ allowance\ benefit\ for\ retiree|fronton\ allowance\ benefits\ for\ retiree|fronton\ allowance\ benefit\ for\ veteran|fronton\ allowance\ benefits\ for\ veteran|fronton\ allowance\ benefit\ for\ senior|fronton\ allowance\ benefits\ for\ senior|fronton\ allowance\ benefit\ for\ grandparent|fronton\ allowance\ benefits\ for\ grandparent|fronton\ allowance\ benefit\ for\ toddler|fronton\ allowance\ benefits\ for\ toddler|fronton\ allowance\ benefit\ for\ infant|fronton\ allowance\ benefits\ for\ infant|fronton\ allowance\ benefit\ for\ baby|fronton\ allowance\ benefits\ for\ baby|fronton\ allowance\ benefit\ for\ teen|fronton\ allowance\ benefits\ for\ teen|fronton\ allowance\ benefit\ for\ teenager|fronton\ allowance\ benefits\ for\ teenager|fronton\ allowance\ benefit\ for\ adult|fronton\ allowance\ benefits\ for\ adult|fronton\ allowance\ benefit\ for\ woman|fronton\ allowance\ benefits\ for\ woman|fronton\ allowance\ benefit\ for\ man|fronton\ allowance\ benefits\ for\ man|fronton\ allowance\ benefit\ for\ girl|fronton\ allowance\ benefits\ for\ girl|fronton\ allowance\ benefit\ for\ boy|fronton\ allowance\ benefits\ for\ boy|fronton\ allowance\ benefit\ for\ your\ family|fronton\ allowance\ benefits\ for\ your\ family|fronton\ allowance\ benefit\ for\ family|fronton\ allowance\ benefits\ for\ family|fronton\ allowance\ benefit\ for\ your\ friends|fronton\ allowance\ benefits\ for\ your\ friends|fronton\ allowance\ benefit\ program\ included|fronton\ allowance\ benefits\ program\ included|fronton\ allowance\ benefit\ package\ included|fronton\ allowance\ benefits\ package\ included|fronton\ allowance\ benefit\ plan\ included|fronton\ allowance\ benefits\ plan\ included|fronton\ allowance\ benefit\ for\ coworkers|fronton\ allowance\ benefits\ for\ coworkers|fronton\ allowance\ benefit\ for\ co\-workers|fronton\ allowance\ benefits\ for\ co\-workers|fronton\ allowance\ benefit\ for\ coworker|fronton\ allowance\ benefits\ for\ coworker|fronton\ allowance\ benefit\ tomorrow|fronton\ allowance\ benefits\ tomorrow|fronton\ allowance\ benefit\ forever|fronton\ allowance\ benefits\ forever|fronton\ allowance\ benefit\ plus|fronton\ allowance\ benefits\ plus|fronton\ allowance\ benefit\ tonight|fronton\ allowance\ benefits\ tonight|fronton\ allowance\ benefit\ always|fronton\ allowance\ benefits\ always|fronton\ allowance\ benefit\ gym|fronton\ allowance\ benefits\ gym|fronton\ allowance\ benefit\ \(gym\)|fronton\ allowance\ benefits\ \(gym\)|fronton\ allowance\ benefit\ for\ friend|fronton\ allowance\ benefits\ for\ friend|fronton\ allowance\ benefit\ for\ friends|fronton\ allowance\ benefits\ for\ friends|fronton\ allowance\ benefit\ for\ grandma|fronton\ allowance\ benefits\ for\ grandma|fronton\ allowance\ benefit\ for\ grandpa|fronton\ allowance\ benefits\ for\ grandpa|fronton\ allowance\ benefit\ for\ roommate|fronton\ allowance\ benefits\ for\ roommate|fronton\ allowance\ benefit\ for\ boyfriend|fronton\ allowance\ benefits\ for\ boyfriend|fronton\ allowance\ benefit\ for\ girlfriend|fronton\ allowance\ benefits\ for\ girlfriend|fronton\ allowance\ benefit\ of\ \$650|fronton\ allowance\ benefits\ of\ \$650|fronton\ allowance\ benefit\ worth\ \$650|fronton\ allowance\ benefits\ worth\ \$650|fronton\ allowance\ benefit\ up\ to\ \$650|fronton\ allowance\ benefits\ up\ to\ \$650|fronton\ allowance\ benefit\ \$650|fronton\ allowance\ benefits\ \$650|fronton\ allowance\ benefit\ of\ \$750|fronton\ allowance\ benefits\ of\ \$750|fronton\ allowance\ benefit\ worth\ \$750|fronton\ allowance\ benefits\ worth\ \$750|fronton\ allowance\ benefit\ up\ to\ \$750|fronton\ allowance\ benefits\ up\ to\ \$750|fronton\ allowance\ benefit\ \$750|fronton\ allowance\ benefits\ \$750|fronton\ allowance\ benefit\ of\ \$850|fronton\ allowance\ benefits\ of\ \$850|fronton\ allowance\ benefit\ worth\ \$850|fronton\ allowance\ benefits\ worth\ \$850|fronton\ allowance\ benefit\ up\ to\ \$850|fronton\ allowance\ benefits\ up\ to\ \$850|fronton\ allowance\ benefit\ \$850|fronton\ allowance\ benefits\ \$850|fronton\ allowance\ benefit\ \(pool\)|fronton\ allowance\ benefits\ \(pool\)|fronton\ allowance\ benefit\ \(court\)|fronton\ allowance\ benefits\ \(court\)|fronton\ allowance\ benefit\ \(field\)|fronton\ allowance\ benefits\ \(field\)|fronton\ allowance\ benefit\ \(track\)|fronton\ allowance\ benefits\ \(track\)|fronton\ allowance\ benefit\ \(rink\)|fronton\ allowance\ benefits\ \(rink\)|fronton\ allowance\ benefit\ \(studio\)|fronton\ allowance\ benefits\ \(studio\)|fronton\ allowance\ benefit"|fronton\ allowance\ benefits"|fronton\ allowance\ benefit'|fronton\ allowance\ benefits'|fronton\ allowance\ benefit\]|fronton\ allowance\ benefits\]|fronton\ allowance\ benefit\}|fronton\ allowance\ benefits\}|fronton\ allowance\ benefit”|fronton\ allowance\ benefits”|fronton\ allowance\ benefit’|fronton\ allowance\ benefits’|fronton\ allowance\ benefit»|fronton\ allowance\ benefits»|employer\ fronton\ allowance\ benefit|employer\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ paid|fronton\ allowance\ benefits\ paid|fronton\ allowance\ benefit\ quarterly|fronton\ allowance\ benefits\ quarterly|fronton\ allowance\ benefit\ 2x\ a\ month|fronton\ allowance\ benefits\ 2x\ a\ month|fronton\ allowance\ benefit\ 2x\ per\ month|fronton\ allowance\ benefits\ 2x\ per\ month|fronton\ allowance\ benefit\ 2x\ monthly|fronton\ allowance\ benefits\ 2x\ monthly|\-\ fronton\ allowance\ benefit|\-\ fronton\ allowance\ benefits|•\ fronton\ allowance\ benefit|•\ fronton\ allowance\ benefits|·\ fronton\ allowance\ benefit|·\ fronton\ allowance\ benefits|fronton\ allowance\ benefit\ —|fronton\ allowance\ benefits\ —|fronton\ allowance\ benefit\ •|fronton\ allowance\ benefits\ •|fronton\ allowance\ benefit\ \(sauna\)|fronton\ allowance\ benefits\ \(sauna\)|fronton\ allowance\ benefit\ \(spa\)|fronton\ allowance\ benefits\ \(spa\)|fronton\ allowance\ benefit\ sauna|fronton\ allowance\ benefits\ sauna|fronton\ allowance\ benefit\ spa|fronton\ allowance\ benefits\ spa|fronton\ allowance\ benefit\ for\ pets|fronton\ allowance\ benefits\ for\ pets|fronton\ allowance\ benefit\ for\ pet|fronton\ allowance\ benefits\ for\ pet|fronton\ allowance\ benefit\ plus\ perks|fronton\ allowance\ benefits\ plus\ perks|fronton\ allowance\ benefit\ plus\ benefits|fronton\ allowance\ benefits\ plus\ benefits|fronton\ allowance\ benefit\ plus\ extras|fronton\ allowance\ benefits\ plus\ extras|fronton\ allowance\ benefit\ plus\ rewards|fronton\ allowance\ benefits\ plus\ rewards|fronton\ allowance\ benefit\ plus\ bonuses|fronton\ allowance\ benefits\ plus\ bonuses|fronton\ allowance\ benefit\ of\ \$450|fronton\ allowance\ benefits\ of\ \$450|fronton\ allowance\ benefit\ worth\ \$450|fronton\ allowance\ benefits\ worth\ \$450|fronton\ allowance\ benefit\ up\ to\ \$450|fronton\ allowance\ benefits\ up\ to\ \$450|fronton\ allowance\ benefit\ \$450|fronton\ allowance\ benefits\ \$450|fronton\ allowance\ benefit\ of\ \$550|fronton\ allowance\ benefits\ of\ \$550|fronton\ allowance\ benefit\ worth\ \$550|fronton\ allowance\ benefits\ worth\ \$550|fronton\ allowance\ benefit\ up\ to\ \$550|fronton\ allowance\ benefits\ up\ to\ \$550|fronton\ allowance\ benefit\ \$550|fronton\ allowance\ benefits\ \$550)[.!)]?$/.test(x));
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
