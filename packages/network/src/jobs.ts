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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futsal\ ticket\ benefit|futsal\ ticket\ benefit\ program|futsal\ ticket\ provided\ benefit|futsal\ ticket\ allowance\ benefit|futsal\ ticket\ stipend\ benefit|futsal\ ticket\ coverage\ benefit|futsal\ ticket\ perk\ benefit\ program|futsal\ ticket\ access\ benefit\ program|futsal\ ticket\ benefit\ provided|employee\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ program\ provided|futsal\ ticket\ benefits|futsal\ ticket\ benefit\ included|futsal\ ticket\ benefit\ package|includes\ futsal\ ticket\ benefit|free\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\-program|futsal\-ticket\ benefit\-program|futsal\ ticket\ benefit\ plan|futsal\ ticket\ benefit\ offered|futsal\ ticket\ benefits\ program|futsal\ ticket\-benefit|futsal\-ticket\ benefit|futsal\-ticket\-benefit|futsal\ ticket\-benefit\ program|futsal\ ticket\ benefits\ package|employee\ futsal\ ticket\ benefits|futsal\ ticket\ benefits\ included|futsal\-ticket\ benefits|futsal\ ticket\ benefits\ plan|futsal\ ticket\ benefits\ offered|includes\ futsal\ ticket\ benefits|free\ futsal\ ticket\ benefits|a\ futsal\ ticket\ benefit|the\ futsal\ ticket\ benefit|\(futsal\ ticket\ benefit\)|futsal\ ticket\ benefit\?|futsal\ ticket\ benefit:|futsal\ ticket\ benefits\ program\ provided|futsal–ticket\ benefit|a\ futsal\ ticket\ benefits|the\ futsal\ ticket\ benefits|free\ futsal\ ticket\ benefits\ program|includes\ futsal\ ticket\ benefit\ program|free\ futsal\ ticket\ benefit\ program|futsal\ ticket\ benefit\ available|futsal\ ticket\ benefits\ available|employee\ futsal\ ticket\ benefits\ program|our\ futsal\ ticket\ benefit|with\ futsal\ ticket\ benefit|futsal\ ticket–benefit|futsal\ ticket\ benefit\ for\ employees|futsal\ ticket\ benefits\ for\ employees|futsal\ ticket\ benefit\ for\ all\ employees|futsal\ ticket\ benefits\ for\ all\ employees|futsal\ ticket\ benefit\ for\ staff|futsal\ ticket\ benefits\ for\ staff|futsal\ ticket\ benefit\ for\ all\ staff|futsal\ ticket\ benefits\ for\ all\ staff|futsal—ticket\ benefit|futsal\ ticket—benefit|futsal—ticket\ benefits|futsal\ ticket—benefits|futsal–ticket\ benefits|futsal\ ticket–benefits|futsal\ ticket\-benefits|futsal\-ticket\-benefits|futsal\ ticket\-benefits\ program|futsal\-ticket\ benefits\ program|futsal\-ticket\ benefit\ program|futsal\-ticket\ benefit\ plan|futsal\-ticket\ benefits\ plan|futsal\ ticket\ benefit\ programs|futsal\ ticket\ benefits\ programs|futsal\ ticket\ benefits\-program|futsal–ticket\ benefit\ program|futsal—ticket\ benefit\ program|a\ futsal\ ticket\ benefit\ program|the\ futsal\ ticket\ benefit\ program|a\ futsal\ ticket\ benefits\ program|futsal–ticket–benefit|futsal–ticket–benefits|futsal—ticket—benefit|futsal\ ticket\ benefit\ for\ team|futsal\ ticket\ benefits\ for\ team|futsal\ ticket\ benefit\ for\ the\ team|futsal\ ticket\ benefits\ for\ the\ team|including\ futsal\ ticket\ benefit|including\ futsal\ ticket\ benefits|includes\ a\ futsal\ ticket\ benefit|includes\ the\ futsal\ ticket\ benefit|including\ a\ futsal\ ticket\ benefit|including\ the\ futsal\ ticket\ benefit|your\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ packages|futsal\ ticket\ benefit\ plans|futsal\ ticket\ benefits\ packages|futsal\ ticket\ benefits\ plans|futsal\ ticket\ benefit\ for\ everyone|futsal\ ticket\ benefits\ for\ everyone|futsal\ ticket\ benefit\ for\ members|futsal\ ticket\ benefit\ for\ workers|futsal—ticket—benefits|futsal\ ticket\ benefit\ for\ team\ members|futsal\ ticket\ benefits\ for\ team\ members|futsal\ ticket\ benefit\ for\ colleagues|futsal\ ticket\ benefits\ for\ colleagues|futsal\ ticket\ benefit\ for\ teammates|futsal\ ticket\ benefits\ for\ teammates|futsal\ ticket\ benefits\ for\ workers|futsal\ ticket\ benefit\ for\ all\ workers|futsal\ ticket\ benefit\ for\ personnel|futsal\ ticket\ benefits\ for\ personnel|futsal\ ticket\ benefits\ for\ all\ workers|futsal\ ticket\ benefit\ for\ all\ colleagues|futsal\ ticket\ benefit\ for\ all\ teammates|futsal\ ticket\ benefits\ for\ all\ teammates|futsal\ ticket\ benefit\ for\ all\ personnel|futsal\ ticket\ benefits\ for\ all\ personnel|futsal\ ticket\ benefits\ for\ all\ members|futsal\ ticket\ benefit\ for\ all\ members|futsal\ ticket\ benefit\ program\ for\ employees|futsal\ ticket\ benefits\ program\ for\ employees|futsal\ ticket\ benefit\ plan\ for\ staff|futsal\ ticket\ benefits\ plan\ for\ staff|futsal\ ticket\ benefit\ program\ for\ staff|futsal\ ticket\ benefit\ plan\ for\ employees|futsal\ ticket\ benefits\ program\ for\ staff|futsal\ ticket\ benefits\ plan\ for\ employees|futsal\ ticket\ benefit\ for\ our\ staff|futsal\ ticket\ benefits\ for\ our\ staff|futsal\ ticket\ benefit\ for\ our\ team|futsal\ ticket\ benefits\ for\ our\ team|futsal\ ticket\ benefit\ for\ our\ employees|employee\ futsal\ ticket\ benefit\ program|employee\ futsal\ ticket\ benefit\ plan|employees\ futsal\ ticket\ benefit\ program|staff\ futsal\ ticket\ benefit\ program|monthly\ futsal\ ticket\ benefit|monthly\ futsal\ ticket\ benefits|monthly\ futsal\ ticket\ benefit\ program|monthly\ futsal\ ticket\ benefits\ program|monthly\ futsal\ ticket\ benefit\ plan|monthly\ futsal\ ticket\ benefits\ plan|free\ futsal\ ticket\ benefit\ plan|free\ futsal\ ticket\ benefits\ plan|futsal\ ticket\ benefit\ plan\ provided|futsal\ ticket\ benefits\ plan\ provided|futsal\ ticket\ benefit\ package\ provided|our\ futsal\ ticket\ benefits|futsal\-ticket\ benefit\ for\ staff|futsal\-ticket\ benefits\ for\ staff|futsal\-ticket\ benefit\ for\ employees|futsal\-ticket\ benefit\ for\ team|futsal\-ticket\ benefit\ for\ all\ employees|futsal\-ticket\ benefit\ for\ all\ staff|futsal\ ticket\ benefit\ for\ contractors|futsal\ ticket\ benefits\ for\ contractors|futsal\ ticket\ benefit\ scheme|futsal\ ticket\ benefits\ scheme|a\ futsal\-ticket\-benefit|a\ futsal\-ticket\ benefit|a\ futsal\ ticket\-benefit|the\ futsal\-ticket\-benefit|the\ futsal\-ticket\ benefits|the\ futsal\ ticket\-benefits|the\ futsal\-ticket\-benefits|futsal\-ticket\ benefits\ programs|futsal\-ticket\-benefits\ programs|futsal\ ticket\-benefits\ programs|annual\ futsal\ ticket\ benefit|annual\ futsal\ ticket\ benefits|annual\ futsal\ ticket\ benefit\ program|annual\ futsal\ ticket\ benefit\ plan|futsal\ ticket\ benefit\ for\ interns|futsal\ ticket\ benefits\ for\ interns|futsal\ ticket\ benefit\ program\ for\ interns|generous\ futsal\ ticket\ benefit|generous\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ for\ you|futsal\ ticket\ benefits\ for\ you|with\ a\ futsal\ ticket\ benefit|with\ a\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ program\ for\ team|futsal\ ticket\ benefits\ program\ for\ team|futsal\ ticket\ benefit\ plan\ for\ team|futsal\ ticket\ benefits\ plan\ for\ team|futsal\ ticket\ benefit\ program\ for\ the\ team|futsal\ ticket\ benefit\ plan\ for\ the\ team|futsal\ ticket\ benefit\ program\ for\ our\ team|futsal\ ticket\ benefit\ plan\ for\ our\ team|futsal\ ticket\ benefit\ package\ for\ team|futsal\ ticket\ benefits\ package\ for\ team|futsal\ ticket\ benefit\ programs\ for\ team|futsal\ ticket\ benefit\ plans\ for\ team|futsal\ ticket\ benefit\ for\ new\ hires|futsal\ ticket\ benefits\ for\ new\ hires|futsal\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ futsal\ ticket\ benefit|quarterly\ futsal\ ticket\ benefits|quarterly\ futsal\ ticket\ benefit\ program|quarterly\ futsal\ ticket\ benefit\ plan|futsal\ tickets\ benefit|futsal\ tickets\ benefits|futsal\ ticket\ benefit\ monthly|futsal\ ticket\ benefits\ monthly|wellness\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\.\.\.|futsal\ ticket\ benefit\ program\ for\ all\ employees|futsal\ ticket\ benefit\ plan\ for\ all\ staff|futsal\ ticket\ benefit\ package\ for\ employees|futsal\ ticket\ benefit\ program\ for\ contractors|futsal\ ticket\ benefit\ scheme\ for\ employees|futsal\ ticket\ benefit\ for\ all\ team\ members|futsal\ ticket\ benefit\ available\ for\ employees|futsal\ ticket\ benefit\ included\ for\ staff|futsal\ ticket\ benefit\ stipend|futsal\ ticket\ benefit\ of\ \$100|futsal\ ticket\ benefits\ program\ for\ all\ employees|futsal\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ futsal\ ticket\ benefit|free\ monthly\ futsal\ ticket\ benefits|monthly\ free\ futsal\ ticket\ benefit|free\ weekly\ futsal\ ticket\ benefit|free\ annual\ futsal\ ticket\ benefit|free\ quarterly\ futsal\ ticket\ benefit|weekly\ futsal\ ticket\ benefit|weekly\ futsal\ ticket\ benefits|daily\ futsal\ ticket\ benefit|daily\ futsal\ ticket\ benefits|generous\ futsal\ ticket\ benefit\ program|generous\ futsal\ ticket\ benefits\ program|generous\ futsal\ ticket\ benefit\ plan|generous\ futsal\ ticket\ benefit\ package|monthly\ futsal\ ticket\ benefit\ package|monthly\ futsal\ ticket\ benefits\ package|annual\ futsal\ ticket\ benefit\ package|quarterly\ futsal\ ticket\ benefit\ package|weekly\ futsal\ ticket\ benefit\ package|monthly\ futsal\ ticket\ stipend\ benefit|futsal\ ticket\ benefit\ entitlement|futsal\ ticket\ benefits\ entitlement|futsal\ ticket\ benefit\ offer|futsal\ ticket\ benefits\ offer|futsal\ ticket\ benefit\ perk|futsal\ ticket\ benefits\ perk|futsal\ ticket\ benefit\ available\ for\ staff|futsal\ ticket\ benefit\ \(included\)|futsal\ ticket\ benefits\ \(included\)|free\ futsal\ ticket\ benefit\ for\ staff|free\ futsal\ ticket\ benefits\ for\ staff|free\ futsal\ ticket\ benefit\ for\ employees|free\ futsal\ ticket\ benefits\ for\ employees|free\ futsal\ ticket\ benefit\ for\ team|free\ futsal\ ticket\ benefit\ for\ all\ staff|free\ futsal\ ticket\ benefit\ for\ our\ staff|free\ futsal\ ticket\ benefit\ for\ our\ team|our\ futsal\ ticket\ benefit\ program|our\ futsal\ ticket\ benefits\ program|our\ futsal\ ticket\ benefit\ plan|our\ futsal\ ticket\ benefits\ plan|our\ futsal\ ticket\ benefit\ package|our\ futsal\ ticket\ benefits\ package|your\ futsal\ ticket\ benefit\ program|your\ futsal\ ticket\ benefit\ plan|futsal\ ticket\ benefit\ for\ remote\ staff|futsal\ ticket\ benefits\ for\ remote\ staff|futsal\ ticket\ benefit\ for\ remote\ employees|futsal\ ticket\ benefits\ for\ remote\ employees|futsal\ ticket\ benefit\ for\ remote\ team|futsal\ ticket\ benefit\ for\ remote\ workers|futsal\ ticket\ benefit\ for\ remote\ team\ members|remote\ futsal\ ticket\ benefit|remote\ futsal\ ticket\ benefits|remote\ futsal\ ticket\ benefit\ program|futsal\ ticket\ benefit\ for\ hybrid\ staff|futsal\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ for\ on\-site\ staff|staff\ futsal\ ticket\ benefit|staff\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ schemes|futsal\ ticket\ benefits\ schemes|futsal\ ticket\ benefit\ of\ \$50|futsal\ ticket\ benefits\ of\ \$50|futsal\ ticket\ benefit\ of\ \$25|futsal\ ticket\ benefit\ of\ \$200|monthly\ free\ futsal\ ticket\ benefits|free\ monthly\ futsal\ ticket\ benefit\ program|with\ futsal\ ticket\ benefits|with\ the\ futsal\ ticket\ benefit|with\ the\ futsal\ ticket\ benefits|our\ futsal\ ticket\ benefit\ for\ staff|our\ futsal\ ticket\ benefits\ for\ staff|our\ futsal\ ticket\ benefit\ for\ employees|our\ futsal\ ticket\ benefit\ for\ team|your\ futsal\ ticket\ benefit\ for\ staff|futsal\ ticket\ benefits\ provided|futsal\ ticket\ benefit\ provided\ for\ staff|weekly\ futsal\ ticket\ benefit\ program|weekly\ futsal\ ticket\ benefits\ program|weekly\ futsal\ ticket\ benefit\ plan|daily\ futsal\ ticket\ benefit\ program|futsal\ ticket\ benefit\ for\ part\-timers|futsal\ ticket\ benefits\ for\ part\-timers|futsal\ ticket\ benefit\ for\ part\-time\ staff|futsal\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ futsal\ ticket\ benefit|complimentary\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ for\ vendors|futsal\ ticket\ benefits\ for\ vendors|futsal\ ticket\ benefit\ onsite|futsal\ ticket\ benefits\ onsite|futsal\ ticket\ benefit\ on\-site|futsal\ ticket\ benefit\ for\ seasonal\ staff|futsal\ ticket\ benefits\ for\ seasonal\ staff|futsal\ ticket\ benefit\ for\ temporary\ staff|futsal\ ticket\ benefits\ for\ temporary\ staff|futsal\ ticket\ benefit\ for\ contract\ staff|futsal\ ticket\ benefits\ for\ contract\ staff|futsal\ ticket\ benefits\ for\ on\-site\ staff|futsal\ ticket\ benefits\ for\ on\-site\ employees|futsal\ ticket\ benefits\ for\ hybrid\ staff|futsal\ ticket\ benefits\ for\ hybrid\ employees|futsal\ ticket\ benefit\ for\ hybrid\ team|futsal\ ticket\ benefits\ for\ hybrid\ team|futsal\ ticket\ benefits\ for\ remote\ workers|futsal\ ticket\ benefit\ for\ on\-site\ team|futsal\ ticket\ benefits\ for\ on\-site\ team|futsal\ ticket\ benefit\ for\ on\-site\ workers|futsal\ ticket\ benefits\ for\ on\-site\ workers|futsal\ ticket\ benefit\ included\ for\ everyone|futsal\ ticket\ benefits\ included\ for\ everyone|futsal\ ticket\ benefit\ \(free\)|futsal\ ticket\ benefits\ \(free\)|futsal\ ticket\ benefit\ for\ seasonal\ employees|futsal\ ticket\ benefit\ for\ temporary\ employees|seasonal\ futsal\ ticket\ benefit|temporary\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ for\ seasonal\ workers|futsal\ ticket\ benefits\ for\ seasonal\ workers|futsal\ ticket\ benefit\ for\ contract\ workers|futsal\ ticket\ benefits\ for\ contract\ workers|futsal\ ticket\ benefit\ for\ hybrid\ workers|futsal\ ticket\ benefits\ for\ hybrid\ workers|futsal\ ticket\ benefit\ options|futsal\ ticket\ benefits\ options|futsal\ ticket\ benefit\ option|futsal\ ticket\ benefit\ for\ volunteers|futsal\ ticket\ benefits\ for\ volunteers|futsal\ ticket\ benefits\?|futsal\ ticket\ benefits:|futsal\ ticket\ benefits\.|futsal\ ticket\ benefits!|futsal\ ticket\ benefits\)|futsal\ ticket\ benefit\ included\ for\ all|employees\ futsal\ ticket\ benefit|employees\ futsal\ ticket\ benefits|a\ futsal\ ticket\ benefit\ for\ employees|a\ futsal\ ticket\ benefit\ for\ staff|the\ futsal\ ticket\ benefit\ for\ employees|the\ futsal\ ticket\ benefit\ for\ staff|futsal\ ticket\ benefit\ for\ the\ whole\ team|futsal\ ticket\ benefits\ for\ the\ whole\ team|futsal\ ticket\ benefit\ for\ everybody|futsal\ ticket\ benefits\ for\ everybody|paid\ futsal\ ticket\ benefit|paid\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ reimbursement|futsal\ ticket\ benefits\ reimbursement|futsal\ ticket\ benefit\ for\ new\ staff|futsal\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ futsal\ ticket\ benefit|includes\ generous\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ for\ new\ employees|futsal\ ticket\ benefits\ for\ new\ employees|futsal\ ticket\ benefit\ for\ all|futsal\ ticket\ benefits\ for\ all|futsal\ ticket\ benefit\ for\ the\ staff|futsal\ ticket\ benefits\ for\ the\ staff|futsal\ ticket\ benefit\ for\ the\ employees|futsal\ ticket\ benefits\ for\ the\ employees|futsal\ ticket\ benefit\ for\ people|futsal\ ticket\ benefits\ for\ people|futsal\ ticket\ benefit\ for\ the\ office|futsal\ ticket\ benefits\ for\ the\ office|offers\ futsal\ ticket\ benefit|offers\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ at\ no\ cost|futsal\ ticket\ benefits\ at\ no\ cost|futsal\ ticket\ benefit\ annually|futsal\ ticket\ benefits\ annually|futsal\ ticket\ benefit\ yearly|futsal\ ticket\ benefits\ yearly|futsal\ ticket\ benefit\ for\ staff\ members|futsal\ ticket\ benefits\ for\ staff\ members|futsal\ ticket\ benefit\ of\ \$75|futsal\ ticket\ benefit\ of\ \$150|futsal\ ticket\ benefit\ of\ \$1000|yearly\ futsal\ ticket\ benefit|yearly\ futsal\ ticket\ benefits|we\ offer\ a\ futsal\ ticket\ benefit|we\ offer\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ applies|futsal\ ticket\ benefits\ apply|futsal\ ticket\ benefit\ eligibility|futsal\ ticket\ benefits\ eligibility|futsal\ ticket\ benefit\ for\ freelancers|futsal\ ticket\ benefits\ for\ freelancers|futsal\ ticket\ benefit\ for\ gig\ workers|futsal\ ticket\ benefit\ for\ shift\ workers|futsal\ ticket\ benefit\ for\ night\ staff|futsal\ ticket\ benefit\ for\ weekend\ staff|futsal\ ticket\ benefit\ for\ hourly\ staff|futsal\ ticket\ benefit\ for\ managers|futsal\ ticket\ benefit\ for\ directors|futsal\ ticket\ benefit\ for\ drivers|futsal\ ticket\ benefit\ for\ nurses|futsal\ ticket\ benefit\ for\ trainees|futsal\ ticket\ benefit\ for\ part\-time\ workers|futsal\ ticket\ benefits\ for\ part\-time\ workers|futsal\ ticket\ benefit\ for\ full\-time\ workers|futsal\ ticket\ benefits\ for\ full\-time\ workers|futsal\ ticket\ benefit\ for\ our\ contractors|futsal\ ticket\ benefits\ for\ our\ contractors|futsal\ ticket\ benefit\ of\ \$250|futsal\ ticket\ benefit\ of\ \$300|futsal\ ticket\ benefit\ worth\ \$100|futsal\ ticket\ benefit\ worth\ \$500|futsal\ ticket\ benefit\ up\ to\ \$100|futsal\ ticket\ benefits\ up\ to\ \$100|futsal\ ticket\ benefit\ \(monthly\)|futsal\ ticket\ benefits\ \(monthly\)|futsal\ ticket\ benefit\ \(remote\)|futsal\ ticket\ benefit\ \(for\ employees\)|futsal\ ticket\ benefit\ subsidy|futsal\ ticket\ benefit\ discount|futsal\ ticket\ benefit\ voucher|subsidized\ futsal\ ticket\ benefit|subsidized\ futsal\ ticket\ benefits|company\ futsal\ ticket\ benefit|company\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ –\ program|futsal\ ticket\ benefit\ –\ included|futsal\ ticket\ benefit!!|futsal\ ticket\ benefits!!|futsal\ ticket\ benefit!\?|futsal\ ticket\ benefit\ for\ students|futsal\ ticket\ benefits\ for\ students|futsal\ ticket\ benefit\ for\ learners|futsal\ ticket\ benefits\ for\ learners|futsal\ ticket\ benefit\ for\ pupils|futsal\ ticket\ benefit\ for\ teachers|futsal\ ticket\ benefit\ for\ parents|futsal\ ticket\ benefit\ for\ graduates|futsal\ ticket\ benefit\ for\ alumni|futsal\ ticket\ benefit\ for\ a\ student|student\ futsal\ ticket\ benefit|student\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ credit|futsal\ ticket\ benefits\ credit|futsal\ ticket\ benefit\ credits|futsal\ ticket\ benefit\ worth\ \$250|futsal\ ticket\ benefits\ worth\ \$250|futsal\ ticket\ benefit\ worth\ \$50|futsal\ ticket\ benefit\ worth\ \$200|futsal\ ticket\ benefit\ worth\ \$75|futsal\ ticket\ benefit\ worth\ \$150|futsal\ ticket\ benefit\ of\ \$500|futsal\ ticket\ benefits\ of\ \$500|futsal\ ticket\ benefit\ up\ to\ \$250|futsal\ ticket\ benefits\ up\ to\ \$250|futsal\ ticket\ benefit\ allowance|futsal\ ticket\ benefits\ allowance|futsal\ ticket\ benefit\ cashback|futsal\ ticket\ benefit\ rebate|futsal\ ticket\ benefit\ refund|futsal\ ticket\ benefit\-programs|futsal\ ticket\ benefits\-programs|futsal\ ticket\ benefit\-plans|futsal\ ticket\ benefit\-packages|futsal\ ticket\ benefit–program|futsal\ ticket\ benefit–programs|futsal\ ticket\ benefit–plan|futsal\ ticket\ benefit–plans|futsal\ ticket\ benefit–package|futsal\ ticket\ benefit–packages|futsal\ ticket\ benefits–program|futsal\ ticket\ benefits–programs|futsal\ ticket\ benefit—program|futsal\ ticket\ benefit—programs|futsal\ ticket\ benefit—plan|futsal\ ticket\ benefit—package|futsal\ ticket\ benefit\ \(staff\)|futsal\ ticket\ benefits\ \(staff\)|futsal\ ticket\ benefit\ \(employees\)|futsal\ ticket\ benefit\ \(team\)|futsal\ ticket\ benefit\ \(all\ staff\)|futsal\ ticket\ benefit\ \(everyone\)|futsal\ ticket\ benefit\ \(for\ staff\)|no\ futsal\ ticket\ benefit|no\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ policy|futsal\ ticket\ benefits\ policy|futsal\ ticket\ benefit\ policies|futsal\ ticket\ benefits–plan|futsal\ ticket\ benefits–plans|futsal\ ticket\ benefits–package|futsal\ ticket\ benefits–packages|futsal\ ticket\ benefits—program|futsal\ ticket\ benefits—programs|futsal\ ticket\ benefits—plan|futsal\ ticket\ benefits—plans|futsal\ ticket\ benefits—package|futsal\ ticket\ benefits—packages|futsal\ ticket\ benefit—plans|futsal\ ticket\ benefit—packages|futsal\ ticket\ benefit\-perk|futsal\ ticket\ benefit\-perks|futsal\ ticket\ benefits\-perk|futsal\ ticket\ benefit\-scheme|futsal\ ticket\ benefit\-schemes|futsal\ ticket\ benefit\-option|futsal\ ticket\ benefit\-options|futsal\ ticket\ benefit\-policy|futsal\ ticket\ benefit\-policies|futsal\ ticket\ benefit\-entitlement|futsal\ ticket\ benefit\-reimbursement|futsal\ ticket\ benefit\-stipend|futsal\ ticket\ benefit\-allowance|a\ futsal\ ticket\ benefit\ plan|a\ futsal\ ticket\ benefit\ plans|a\ futsal\ ticket\ benefit\ package|a\ futsal\ ticket\ benefit\ packages|a\ futsal\ ticket\ benefits\ plan|a\ futsal\ ticket\ benefits\ package|a\ futsal\ ticket\ benefit\ perk|a\ futsal\ ticket\ benefit\ scheme|a\ futsal\ ticket\ benefit\ policy|the\ futsal\ ticket\ benefit\ plan|the\ futsal\ ticket\ benefit\ package|the\ futsal\ ticket\ benefits\ plan|the\ futsal\ ticket\ benefits\ package|the\ futsal\ ticket\ benefit\ perk|the\ futsal\ ticket\ benefit\ scheme|futsal\ ticket\ benefit\ today|futsal\ ticket\ benefits\ today|futsal\ ticket\ benefit\ now|futsal\ ticket\ benefits\ now|futsal\ ticket\ benefit\ plan\ today|futsal\ ticket\ benefit\ program\ today|futsal\ ticket\ benefit\ of\ \$400|futsal\ ticket\ benefits\ of\ \$400|futsal\ ticket\ benefit\ worth\ \$400|futsal\ ticket\ benefits\ worth\ \$400|futsal\ ticket\ benefit\ up\ to\ \$400|futsal\ ticket\ benefits\ up\ to\ \$400|futsal\ ticket\ benefit\ of\ \$600|futsal\ ticket\ benefits\ of\ \$600|futsal\ ticket\ benefit\ worth\ \$600|futsal\ ticket\ benefits\ worth\ \$600|futsal\ ticket\ benefit\ up\ to\ \$600|futsal\ ticket\ benefits\ up\ to\ \$600|futsal\ ticket\ benefit\ of\ \$800|futsal\ ticket\ benefits\ of\ \$800|futsal\ ticket\ benefit\ worth\ \$800|futsal\ ticket\ benefits\ worth\ \$800|futsal\ ticket\ benefit\ up\ to\ \$800|futsal\ ticket\ benefits\ up\ to\ \$800|futsal\ ticket\ benefit\ for\ dads|futsal\ ticket\ benefits\ for\ dads|futsal\ ticket\ benefit\ for\ fathers|futsal\ ticket\ benefits\ for\ fathers|futsal\ ticket\ benefits\ for\ parents|futsal\ ticket\ benefit\ for\ crew|futsal\ ticket\ benefits\ for\ crew|futsal\ ticket\ benefit\ for\ aides|futsal\ ticket\ benefits\ for\ aides|futsal\ ticket\ benefit\ for\ temps|futsal\ ticket\ benefits\ for\ temps|futsal\ ticket\ benefit\ for\ helpers|futsal\ ticket\ benefits\ for\ helpers|futsal\ ticket\ benefit\ for\ apprentices|futsal\ ticket\ benefits\ for\ apprentices|futsal\ ticket\ benefit\ for\ applicants|futsal\ ticket\ benefits\ for\ applicants|futsal\ ticket\ benefit\ for\ candidates|futsal\ ticket\ benefits\ for\ candidates|futsal\ ticket\ benefit\ for\ executives|futsal\ ticket\ benefits\ for\ executives|futsal\ ticket\ benefit\ bonus|futsal\ ticket\ benefits\ bonus|futsal\ ticket\ benefit\ grant|futsal\ ticket\ benefits\ grant|futsal\ ticket\ benefit\ points|futsal\ ticket\ benefits\ points|futsal\ ticket\ benefit\ reward|futsal\ ticket\ benefits\ reward|futsal\ ticket\ benefit\ coverage|futsal\ ticket\ benefits\ coverage|futsal\ ticket\ benefit\ fund|futsal\ ticket\ benefits\ fund|futsal\ ticket\ benefit\ support|futsal\ ticket\ benefits\ support|additional\ futsal\ ticket\ benefit|additional\ futsal\ ticket\ benefits|extra\ futsal\ ticket\ benefit|extra\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ \$400|futsal\ ticket\ benefits\ \$400|futsal\ ticket\ benefit\ \$600|futsal\ ticket\ benefits\ \$600|futsal\ ticket\ benefit\ \$800|futsal\ ticket\ benefits\ \$800|futsal\ ticket\ benefit\ \$900|futsal\ ticket\ benefits\ \$900|futsal\ ticket\ benefit\ of\ \$900|futsal\ ticket\ benefits\ of\ \$900|futsal\ ticket\ benefit\ worth\ \$900|futsal\ ticket\ benefits\ worth\ \$900|futsal\ ticket\ benefit\ up\ to\ \$900|futsal\ ticket\ benefits\ up\ to\ \$900|futsal\ ticket\ benefit\ for\ moms|futsal\ ticket\ benefits\ for\ moms|futsal\ ticket\ benefit\ for\ mothers|futsal\ ticket\ benefits\ for\ mothers|futsal\ ticket\ benefit\ for\ kids|futsal\ ticket\ benefits\ for\ kids|futsal\ ticket\ benefit\ for\ children|futsal\ ticket\ benefits\ for\ children|futsal\ ticket\ benefit\ for\ seniors|futsal\ ticket\ benefits\ for\ seniors|futsal\ ticket\ benefit\ for\ retirees|futsal\ ticket\ benefits\ for\ retirees|futsal\ ticket\ benefit\ for\ veterans|futsal\ ticket\ benefits\ for\ veterans|futsal\ ticket\ benefit\ for\ spouses|futsal\ ticket\ benefits\ for\ spouses|futsal\ ticket\ benefit\ for\ partners|futsal\ ticket\ benefits\ for\ partners|futsal\ ticket\ benefit\ for\ families|futsal\ ticket\ benefits\ for\ families|futsal\ ticket\ benefit\ for\ dependents|futsal\ ticket\ benefits\ for\ dependents|futsal\ ticket\ benefit\ card|futsal\ ticket\ benefits\ card|futsal\ ticket\ benefit\ pass|futsal\ ticket\ benefits\ pass|futsal\ ticket\ benefit\ access|futsal\ ticket\ benefits\ access|futsal\ ticket\ benefit\ entry|futsal\ ticket\ benefits\ entry|futsal\ ticket\ benefit\ \$1000|futsal\ ticket\ benefits\ \$1000|futsal\ ticket\ benefit\ worth\ \$1000|futsal\ ticket\ benefits\ worth\ \$1000|futsal\ ticket\ benefit\ up\ to\ \$1000|futsal\ ticket\ benefits\ up\ to\ \$1000|futsal\ ticket\ benefit\ \$125|futsal\ ticket\ benefits\ \$125|futsal\ ticket\ benefit\ \$175|futsal\ ticket\ benefits\ \$175|futsal\ ticket\ benefit\ for\ grandparents|futsal\ ticket\ benefits\ for\ grandparents|futsal\ ticket\ benefit\ for\ toddlers|futsal\ ticket\ benefits\ for\ toddlers|futsal\ ticket\ benefit\ for\ infants|futsal\ ticket\ benefits\ for\ infants|futsal\ ticket\ benefit\ for\ babies|futsal\ ticket\ benefits\ for\ babies|futsal\ ticket\ benefit\ for\ teens|futsal\ ticket\ benefits\ for\ teens|futsal\ ticket\ benefit\ for\ teenagers|futsal\ ticket\ benefits\ for\ teenagers|futsal\ ticket\ benefit\ for\ adults|futsal\ ticket\ benefits\ for\ adults|futsal\ ticket\ benefit\ for\ women|futsal\ ticket\ benefits\ for\ women|futsal\ ticket\ benefit\ for\ men|futsal\ ticket\ benefits\ for\ men|futsal\ ticket\ benefit\ for\ girls|futsal\ ticket\ benefits\ for\ girls|futsal\ ticket\ benefit\ for\ boys|futsal\ ticket\ benefits\ for\ boys|futsal\ ticket\ benefit\ ticket|futsal\ ticket\ benefits\ ticket|futsal\ ticket\ benefits\ voucher|futsal\ ticket\ benefit\ membership|futsal\ ticket\ benefits\ membership|futsal\ ticket\ benefit\ subscription|futsal\ ticket\ benefits\ subscription|futsal\ ticket\ benefit\ \$1500|futsal\ ticket\ benefits\ \$1500|futsal\ ticket\ benefit\ worth\ \$1500|futsal\ ticket\ benefits\ worth\ \$1500|futsal\ ticket\ benefit\ up\ to\ \$1500|futsal\ ticket\ benefits\ up\ to\ \$1500|futsal\ ticket\ benefit\ \$225|futsal\ ticket\ benefits\ \$225|futsal\ ticket\ benefit\ \$275|futsal\ ticket\ benefits\ \$275|futsal\ ticket\ benefit\ is\ included|futsal\ ticket\ benefits\ are\ included|futsal\ ticket\ benefit\ is\ provided|futsal\ ticket\ benefits\ are\ provided|futsal\ ticket\ benefit\ \-\ included|futsal\ ticket\ benefits\ \-\ included|futsal\ ticket\ benefit\ \-\ provided|futsal\ ticket\ benefits\ \-\ provided|a\ monthly\ futsal\ ticket\ benefit|a\ monthly\ futsal\ ticket\ benefits|the\ monthly\ futsal\ ticket\ benefit|futsal\ ticket\ benefit\ per\ month|futsal\ ticket\ benefits\ per\ month|futsal\ ticket\ benefit\ per\ year|futsal\ ticket\ benefits\ per\ year|futsal\ ticket\ benefit\ \(worth\ \$100\)|futsal\ ticket\ benefits\ \(worth\ \$100\)|futsal\ ticket\ benefit\ \&\ more|futsal\ ticket\ benefits\ \&\ more|futsal\ ticket\ benefit\ from\ day\ one|futsal\ ticket\ benefits\ from\ day\ one|futsal\ ticket\ benefit\ for\ every\ employee|futsal\ ticket\ benefits\ for\ every\ employee|futsal\ ticket\ benefit\ for\ each\ employee|futsal\ ticket\ benefits\ for\ each\ employee|futsal\ ticket\ benefit\ for\ every\ worker|futsal\ ticket\ benefits\ for\ every\ worker|futsal\ ticket\ benefit\ for\ each\ worker|futsal\ ticket\ benefits\ for\ each\ worker|futsal\ ticket\ benefit\ for\ employee|futsal\ ticket\ benefits\ for\ employee|futsal\ ticket\ benefit\ for\ worker|futsal\ ticket\ benefits\ for\ worker|futsal\ ticket\ benefit\ for\ all\ the\ staff|futsal\ ticket\ benefits\ for\ all\ the\ staff|futsal\ ticket\ benefit\ for\ all\ the\ employees|futsal\ ticket\ benefits\ for\ all\ the\ employees|futsal\ ticket\ benefit\ perks|futsal\ ticket\ benefits\ perks|futsal\ ticket\ benefit\ weekly|futsal\ ticket\ benefits\ weekly|futsal\ ticket\ benefit\ \$700|futsal\ ticket\ benefits\ \$700|futsal\ ticket\ benefit\ \$500|futsal\ ticket\ benefits\ \$500|futsal\ ticket\ benefit\ worth\ \$950|futsal\ ticket\ benefits\ worth\ \$950|futsal\ ticket\ benefit\ worth\ \$700|futsal\ ticket\ benefits\ worth\ \$700|futsal\ ticket\ benefit\ up\ to\ \$700|futsal\ ticket\ benefits\ up\ to\ \$700|futsal\ ticket\ benefit\ for\ sons|futsal\ ticket\ benefits\ for\ sons|futsal\ ticket\ benefit\ for\ daughters|futsal\ ticket\ benefits\ for\ daughters|futsal\ ticket\ benefit\ for\ siblings|futsal\ ticket\ benefits\ for\ siblings|futsal\ ticket\ benefit\ for\ brothers|futsal\ ticket\ benefits\ for\ brothers|futsal\ ticket\ benefit\ for\ sisters|futsal\ ticket\ benefits\ for\ sisters|futsal\ ticket\ benefit\ for\ husbands|futsal\ ticket\ benefits\ for\ husbands|futsal\ ticket\ benefit\ for\ wives|futsal\ ticket\ benefits\ for\ wives|futsal\ ticket\ benefit\ for\ grandchildren|futsal\ ticket\ benefits\ for\ grandchildren|futsal\ ticket\ benefit\ for\ nieces|futsal\ ticket\ benefits\ for\ nieces|futsal\ ticket\ benefit\ for\ nephews|futsal\ ticket\ benefits\ for\ nephews|futsal\ ticket\ benefit\ for\ uncles|futsal\ ticket\ benefits\ for\ uncles|futsal\ ticket\ benefit\ for\ aunts|futsal\ ticket\ benefits\ for\ aunts|futsal\ ticket\ benefit\ for\ cousins|futsal\ ticket\ benefits\ for\ cousins|futsal\ ticket\ benefit\ wallet|futsal\ ticket\ benefits\ wallet|futsal\ ticket\ benefit\ gift|futsal\ ticket\ benefits\ gift|futsal\ ticket\ benefit\ coupon|futsal\ ticket\ benefits\ coupon|futsal\ ticket\ benefit\ deal|futsal\ ticket\ benefits\ deal|futsal\ ticket\ benefit\ credit\ card|futsal\ ticket\ benefits\ credit\ card|futsal\ ticket\ benefit\ gift\ card|futsal\ ticket\ benefits\ gift\ card|futsal\ ticket\ benefit\ \$2000|futsal\ ticket\ benefits\ \$2000|futsal\ ticket\ benefit\ worth\ \$2000|futsal\ ticket\ benefits\ worth\ \$2000|futsal\ ticket\ benefit\ up\ to\ \$2000|futsal\ ticket\ benefits\ up\ to\ \$2000|futsal\ ticket\ benefit\ \$325|futsal\ ticket\ benefits\ \$325|futsal\ ticket\ benefit\ \$375|futsal\ ticket\ benefits\ \$375|futsal\ ticket\ benefit…|futsal\ ticket\ benefits…|futsal\ ticket\ benefit\ …|futsal\ ticket\ benefits\ …|futsal\ ticket\ benefit\-|futsal\ ticket\ benefits\-|futsal\ ticket\ benefit\ \-|futsal\ ticket\ benefits\ \-|futsal\ ticket\ benefit–|futsal\ ticket\ benefits–|futsal\ ticket\ benefit—|futsal\ ticket\ benefits—|futsal\ ticket\ benefit\ wallet\ for\ employees|futsal\ ticket\ benefits\ wallet\ for\ employees|futsal\ ticket\ benefit\ wallet\ for\ staff|futsal\ ticket\ benefits\ wallet\ for\ staff|futsal\ ticket\ benefit\ for\ in\-laws|futsal\ ticket\ benefits\ for\ in\-laws|futsal\ ticket\ benefit\ for\ stepchildren|futsal\ ticket\ benefits\ for\ stepchildren|futsal\ ticket\ benefit\ for\ stepkids|futsal\ ticket\ benefits\ for\ stepkids|futsal\ ticket\ benefit\ for\ foster\ children|futsal\ ticket\ benefits\ for\ foster\ children|futsal\ ticket\ benefit\ for\ adopted\ children|futsal\ ticket\ benefits\ for\ adopted\ children|futsal\ ticket\ benefit\ for\ godchildren|futsal\ ticket\ benefits\ for\ godchildren|futsal\ ticket\ benefit\ for\ grandsons|futsal\ ticket\ benefits\ for\ grandsons|futsal\ ticket\ benefit\ for\ granddaughters|futsal\ ticket\ benefits\ for\ granddaughters|futsal\ ticket\ benefit\ for\ great\-grandchildren|futsal\ ticket\ benefits\ for\ great\-grandchildren|futsal\ ticket\ benefit\ for\ parents\-in\-law|futsal\ ticket\ benefits\ for\ parents\-in\-law|futsal\ ticket\ benefit\ for\ mothers\-in\-law|futsal\ ticket\ benefits\ for\ mothers\-in\-law|futsal\ ticket\ benefit\ for\ fathers\-in\-law|futsal\ ticket\ benefits\ for\ fathers\-in\-law|futsal\ ticket\ benefit\ for\ sisters\-in\-law|futsal\ ticket\ benefits\ for\ sisters\-in\-law|futsal\ ticket\ benefit\ for\ brothers\-in\-law|futsal\ ticket\ benefits\ for\ brothers\-in\-law|futsal\ ticket\ benefit\ check|futsal\ ticket\ benefits\ check|futsal\ ticket\ benefit\ payout|futsal\ ticket\ benefits\ payout|futsal\ ticket\ benefit\ app|futsal\ ticket\ benefits\ app|futsal\ ticket\ benefit\ portal|futsal\ ticket\ benefits\ portal|futsal\ ticket\ benefit\ account|futsal\ ticket\ benefits\ account|futsal\ ticket\ benefit\ balance|futsal\ ticket\ benefits\ balance|futsal\ ticket\ benefit\ \$2500|futsal\ ticket\ benefits\ \$2500|futsal\ ticket\ benefit\ worth\ \$2500|futsal\ ticket\ benefits\ worth\ \$2500|futsal\ ticket\ benefit\ up\ to\ \$2500|futsal\ ticket\ benefits\ up\ to\ \$2500|futsal\ ticket\ benefit\ \$100|futsal\ ticket\ benefits\ \$100|futsal\ ticket\ benefit\ \$425|futsal\ ticket\ benefits\ \$425|futsal\ ticket\ benefit\ \$475|futsal\ ticket\ benefits\ \$475|futsal\ ticket\ benefit\ each\ month|futsal\ ticket\ benefits\ each\ month|futsal\ ticket\ benefit\ every\ month|futsal\ ticket\ benefits\ every\ month|futsal\ ticket\ benefit\ each\ year|futsal\ ticket\ benefits\ each\ year|futsal\ ticket\ benefit\ every\ year|futsal\ ticket\ benefits\ every\ year|futsal\ ticket\ benefit\ each\ week|futsal\ ticket\ benefits\ each\ week|futsal\ ticket\ benefit\ every\ week|futsal\ ticket\ benefits\ every\ week|futsal\ ticket\ benefit\ each\ day|futsal\ ticket\ benefits\ each\ day|futsal\ ticket\ benefit\ every\ day|futsal\ ticket\ benefits\ every\ day|futsal\ ticket\ benefit\ per\ week|futsal\ ticket\ benefits\ per\ week|futsal\ ticket\ benefit\ per\ day|futsal\ ticket\ benefits\ per\ day|futsal\ ticket\ benefit;|futsal\ ticket\ benefits;|futsal\ ticket\ benefit,|futsal\ ticket\ benefits,|futsal\ ticket\ benefit\ check\ for\ employees|futsal\ ticket\ benefits\ check\ for\ employees|futsal\ ticket\ benefit\ account\ for\ staff|futsal\ ticket\ benefits\ account\ for\ staff|free\ futsal\ ticket\ benefits\ for\ all\ staff|free\ futsal\ ticket\ benefit\ for\ all\ employees|free\ futsal\ ticket\ benefits\ for\ all\ employees|free\ futsal\ ticket\ benefits\ for\ team|free\ futsal\ ticket\ benefit\ for\ volunteers|free\ futsal\ ticket\ benefits\ for\ volunteers|free\ futsal\ ticket\ benefit\ for\ workers|free\ futsal\ ticket\ benefits\ for\ workers|free\ futsal\ ticket\ benefit\ for\ everyone|free\ futsal\ ticket\ benefits\ for\ everyone|free\ futsal\ ticket\ benefit\ for\ team\ members|free\ futsal\ ticket\ benefits\ for\ team\ members|free\ futsal\ ticket\ benefit\ for\ colleagues|free\ futsal\ ticket\ benefits\ for\ colleagues|includes\ futsal\ ticket\ benefit\ for\ staff|includes\ futsal\ ticket\ benefits\ for\ staff|includes\ futsal\ ticket\ benefit\ for\ employees|includes\ futsal\ ticket\ benefits\ for\ employees|includes\ futsal\ ticket\ benefit\ for\ all\ staff|includes\ futsal\ ticket\ benefits\ for\ all\ staff|includes\ futsal\ ticket\ benefit\ for\ all\ employees|includes\ futsal\ ticket\ benefits\ for\ all\ employees|includes\ futsal\ ticket\ benefit\ for\ team|includes\ futsal\ ticket\ benefits\ for\ team|includes\ futsal\ ticket\ benefit\ for\ volunteers|includes\ futsal\ ticket\ benefits\ for\ volunteers|includes\ futsal\ ticket\ benefit\ for\ workers|includes\ futsal\ ticket\ benefits\ for\ workers|includes\ futsal\ ticket\ benefit\ for\ everyone|includes\ futsal\ ticket\ benefits\ for\ everyone|includes\ futsal\ ticket\ benefit\ for\ team\ members|includes\ futsal\ ticket\ benefits\ for\ team\ members|includes\ futsal\ ticket\ benefit\ for\ colleagues|includes\ futsal\ ticket\ benefits\ for\ colleagues|with\ futsal\ ticket\ benefit\ for\ staff|with\ futsal\ ticket\ benefits\ for\ staff|with\ futsal\ ticket\ benefit\ for\ employees|with\ futsal\ ticket\ benefits\ for\ employees|with\ futsal\ ticket\ benefit\ for\ all\ staff|with\ futsal\ ticket\ benefits\ for\ all\ staff|with\ futsal\ ticket\ benefit\ for\ all\ employees|with\ futsal\ ticket\ benefits\ for\ all\ employees|with\ futsal\ ticket\ benefit\ for\ team|with\ futsal\ ticket\ benefits\ for\ team|with\ futsal\ ticket\ benefit\ for\ volunteers|with\ futsal\ ticket\ benefits\ for\ volunteers|with\ futsal\ ticket\ benefit\ for\ workers|with\ futsal\ ticket\ benefits\ for\ workers|with\ futsal\ ticket\ benefit\ for\ everyone|with\ futsal\ ticket\ benefits\ for\ everyone|with\ futsal\ ticket\ benefit\ for\ team\ members|with\ futsal\ ticket\ benefits\ for\ team\ members|with\ futsal\ ticket\ benefit\ for\ colleagues|with\ futsal\ ticket\ benefits\ for\ colleagues|our\ futsal\ ticket\ benefits\ for\ employees|our\ futsal\ ticket\ benefit\ for\ all\ staff|our\ futsal\ ticket\ benefits\ for\ all\ staff|our\ futsal\ ticket\ benefit\ for\ all\ employees|our\ futsal\ ticket\ benefits\ for\ all\ employees|our\ futsal\ ticket\ benefits\ for\ team|our\ futsal\ ticket\ benefit\ for\ volunteers|our\ futsal\ ticket\ benefits\ for\ volunteers|our\ futsal\ ticket\ benefit\ for\ workers|our\ futsal\ ticket\ benefits\ for\ workers|our\ futsal\ ticket\ benefit\ for\ everyone|our\ futsal\ ticket\ benefits\ for\ everyone|our\ futsal\ ticket\ benefit\ for\ team\ members|our\ futsal\ ticket\ benefits\ for\ team\ members|our\ futsal\ ticket\ benefit\ for\ colleagues|our\ futsal\ ticket\ benefits\ for\ colleagues|your\ futsal\ ticket\ benefits\ for\ staff|your\ futsal\ ticket\ benefit\ for\ employees|your\ futsal\ ticket\ benefits\ for\ employees|your\ futsal\ ticket\ benefit\ for\ all\ staff|your\ futsal\ ticket\ benefits\ for\ all\ staff|your\ futsal\ ticket\ benefit\ for\ all\ employees|your\ futsal\ ticket\ benefits\ for\ all\ employees|your\ futsal\ ticket\ benefit\ for\ team|your\ futsal\ ticket\ benefits\ for\ team|your\ futsal\ ticket\ benefit\ for\ volunteers|your\ futsal\ ticket\ benefits\ for\ volunteers|your\ futsal\ ticket\ benefit\ for\ workers|your\ futsal\ ticket\ benefits\ for\ workers|your\ futsal\ ticket\ benefit\ for\ everyone|your\ futsal\ ticket\ benefits\ for\ everyone|your\ futsal\ ticket\ benefit\ for\ team\ members|your\ futsal\ ticket\ benefits\ for\ team\ members|your\ futsal\ ticket\ benefit\ for\ colleagues|your\ futsal\ ticket\ benefits\ for\ colleagues|futsal\ ticket\ benefit\ for\ widows|futsal\ ticket\ benefits\ for\ widows|futsal\ ticket\ benefit\ for\ widowers|futsal\ ticket\ benefits\ for\ widowers|futsal\ ticket\ benefit\ for\ orphans|futsal\ ticket\ benefits\ for\ orphans|futsal\ ticket\ benefit\ for\ foster\ parents|futsal\ ticket\ benefits\ for\ foster\ parents|futsal\ ticket\ benefit\ for\ single\ parents|futsal\ ticket\ benefits\ for\ single\ parents|futsal\ ticket\ benefit\ for\ new\ parents|futsal\ ticket\ benefits\ for\ new\ parents|futsal\ ticket\ benefit\ for\ expecting\ mothers|futsal\ ticket\ benefits\ for\ expecting\ mothers|futsal\ ticket\ benefit\ for\ pregnant\ women|futsal\ ticket\ benefits\ for\ pregnant\ women|futsal\ ticket\ benefit\ helpline|futsal\ ticket\ benefits\ helpline|futsal\ ticket\ benefit\ hotline|futsal\ ticket\ benefits\ hotline|futsal\ ticket\ benefit\ center|futsal\ ticket\ benefits\ center|futsal\ ticket\ benefit\ centre|futsal\ ticket\ benefits\ centre|futsal\ ticket\ benefit\ office|futsal\ ticket\ benefits\ office|futsal\ ticket\ benefit\ desk|futsal\ ticket\ benefits\ desk|futsal\ ticket\ benefit\ line|futsal\ ticket\ benefits\ line|futsal\ ticket\ benefit\ \$3000|futsal\ ticket\ benefits\ \$3000|futsal\ ticket\ benefit\ worth\ \$3000|futsal\ ticket\ benefits\ worth\ \$3000|futsal\ ticket\ benefit\ up\ to\ \$3000|futsal\ ticket\ benefits\ up\ to\ \$3000|futsal\ ticket\ benefit\ \$525|futsal\ ticket\ benefits\ \$525|futsal\ ticket\ benefit\ \$575|futsal\ ticket\ benefits\ \$575|futsal\ ticket\ benefit\ twice\ a\ month|futsal\ ticket\ benefits\ twice\ a\ month|futsal\ ticket\ benefit\ twice\ a\ year|futsal\ ticket\ benefits\ twice\ a\ year|futsal\ ticket\ benefit\ once\ a\ month|futsal\ ticket\ benefits\ once\ a\ month|futsal\ ticket\ benefit\ once\ a\ year|futsal\ ticket\ benefits\ once\ a\ year|futsal\ ticket\ benefit\.\.|futsal\ ticket\ benefits\.\.|free\ futsal\-ticket\ benefit|free\ futsal\-ticket\ benefits|includes\ futsal\-ticket\ benefit|includes\ futsal\-ticket\ benefits|with\ futsal\-ticket\ benefit|with\ futsal\-ticket\ benefits|our\ futsal\-ticket\ benefit|our\ futsal\-ticket\ benefits|your\ futsal\-ticket\ benefit|your\ futsal\-ticket\ benefits|a\ futsal\-ticket\ benefits|the\ futsal\-ticket\ benefit|monthly\ futsal\-ticket\ benefit|monthly\ futsal\-ticket\ benefits|annual\ futsal\-ticket\ benefit|annual\ futsal\-ticket\ benefits|generous\ futsal\-ticket\ benefit|generous\ futsal\-ticket\ benefits|paid\ futsal\-ticket\ benefit|paid\ futsal\-ticket\ benefits|futsal\-ticket\ benefits\ for\ employees|futsal\-ticket\ benefits\ for\ all\ staff|futsal\-ticket\ benefits\ for\ all\ employees|futsal\-ticket\ benefits\ for\ team|futsal\-ticket\ benefit\ for\ volunteers|futsal\-ticket\ benefits\ for\ volunteers|futsal\-ticket\ benefit\ for\ workers|futsal\-ticket\ benefits\ for\ workers|futsal\-ticket\ benefit\ for\ everyone|futsal\-ticket\ benefits\ for\ everyone|futsal\-ticket\ benefit\ for\ team\ members|futsal\-ticket\ benefits\ for\ team\ members|futsal\-ticket\ benefit\ for\ colleagues|futsal\-ticket\ benefits\ for\ colleagues|futsal\-ticket\ benefit\ for\ contractors|futsal\-ticket\ benefits\ for\ contractors|futsal\-ticket\ benefit\ for\ interns|futsal\-ticket\ benefits\ for\ interns|futsal\-ticket\ benefit\ package|futsal\-ticket\ benefits\ package|futsal\-ticket\ benefit\ scheme|futsal\-ticket\ benefits\ scheme|futsal\-ticket\ benefit\ policy|futsal\-ticket\ benefits\ policy|futsal\-ticket\ benefit\ perk|futsal\-ticket\ benefits\ perk|futsal\-ticket\ benefit\ options|futsal\-ticket\ benefits\ options|futsal\ ticket\ benefit\ \$3500|futsal\ ticket\ benefits\ \$3500|futsal\ ticket\ benefit\ worth\ \$3500|futsal\ ticket\ benefits\ worth\ \$3500|futsal\ ticket\ benefit\ up\ to\ \$3500|futsal\ ticket\ benefits\ up\ to\ \$3500|futsal\ ticket\ benefit\ \$625|futsal\ ticket\ benefits\ \$625|futsal\ ticket\ benefit\ \$675|futsal\ ticket\ benefits\ \$675|futsal\ ticket\ benefit\ for\ stepparents|futsal\ ticket\ benefits\ for\ stepparents|futsal\ ticket\ benefit\ for\ stepmothers|futsal\ ticket\ benefits\ for\ stepmothers|futsal\ ticket\ benefit\ for\ stepfathers|futsal\ ticket\ benefits\ for\ stepfathers|futsal\ ticket\ benefit\ for\ godparents|futsal\ ticket\ benefits\ for\ godparents|futsal\ ticket\ benefit\ for\ godmothers|futsal\ ticket\ benefits\ for\ godmothers|futsal\ ticket\ benefit\ for\ godfathers|futsal\ ticket\ benefits\ for\ godfathers|futsal\ ticket\ benefit\ for\ boyfriends|futsal\ ticket\ benefits\ for\ boyfriends|futsal\ ticket\ benefit\ for\ girlfriends|futsal\ ticket\ benefits\ for\ girlfriends|futsal\ ticket\ benefit\ marketplace|futsal\ ticket\ benefits\ marketplace|futsal\ ticket\ benefit\ store|futsal\ ticket\ benefits\ store|futsal\ ticket\ benefit\ shop|futsal\ ticket\ benefits\ shop|futsal\ ticket\ benefit\ catalog|futsal\ ticket\ benefits\ catalog|futsal\ ticket\ benefit\ catalogue|futsal\ ticket\ benefits\ catalogue|futsal\ ticket\ benefit\ directory|futsal\ ticket\ benefits\ directory|futsal\ ticket\ benefit\ guide|futsal\ ticket\ benefits\ guide|futsal\ ticket\ benefit\ handbook|futsal\ ticket\ benefits\ handbook|futsal\ ticket\ benefit\ every\ other\ month|futsal\ ticket\ benefits\ every\ other\ month|futsal\ ticket\ benefit\ every\ other\ year|futsal\ ticket\ benefits\ every\ other\ year|futsal\ ticket\ benefit\ every\ other\ week|futsal\ ticket\ benefits\ every\ other\ week|futsal\ ticket\ benefit\ twice\ weekly|futsal\ ticket\ benefits\ twice\ weekly|futsal\ ticket\ benefit\ twice\ monthly|futsal\ ticket\ benefits\ twice\ monthly|futsal\ ticket\ benefit\ twice\ yearly|futsal\ ticket\ benefits\ twice\ yearly|futsal\ ticket\ benefit\ once\ weekly|futsal\ ticket\ benefits\ once\ weekly|futsal\ ticket\ benefits\.\.\.|"futsal\ ticket\ benefit"|"futsal\ ticket\ benefits"|'futsal\ ticket\ benefit'|'futsal\ ticket\ benefits'|“futsal\ ticket\ benefit”|“futsal\ ticket\ benefits”|‘futsal\ ticket\ benefit’|‘futsal\ ticket\ benefits’|\[futsal\ ticket\ benefit\]|\[futsal\ ticket\ benefits\]|\{futsal\ ticket\ benefit\}|\{futsal\ ticket\ benefits\}|«futsal\ ticket\ benefit»|«futsal\ ticket\ benefits»|\(futsal\ ticket\ benefit|\(futsal\ ticket\ benefits|\[futsal\ ticket\ benefit|\[futsal\ ticket\ benefits|futsal​\ ticket\ benefit|futsal​\ ticket\ benefits|futsal\ ticket\ bene​fit|futsal\ ticket\ bene​fits|futsal‌\ ticket\ benefit|futsal‌\ ticket\ benefits|futsal\ ticket\ bene‌fit|futsal\ ticket\ bene‌fits|futsal‍\ ticket\ benefit|futsal‍\ ticket\ benefits|futsal\ ticket\ bene‍fit|futsal\ ticket\ bene‍fits|futsal­\ ticket\ benefit|futsal­\ ticket\ benefits|futsal\ ticket\ bene­fit|futsal\ ticket\ bene­fits|futsal⁠\ ticket\ benefit|futsal⁠\ ticket\ benefits|futsal\ ticket\ bene⁠fit|futsal\ ticket\ bene⁠fits|futsal﻿\ ticket\ benefit|futsal﻿\ ticket\ benefits|futsal\ ticket\ bene﻿fit|futsal\ ticket\ bene﻿fits|futsal\ ticket\ benefit\ \&\ perks|futsal\ ticket\ benefits\ \&\ perks|futsal\ ticket\ benefit\ \+\ perks|futsal\ ticket\ benefits\ \+\ perks|futsal\ ticket\ benefit\ \&\ benefits|futsal\ ticket\ benefits\ \&\ benefits|futsal\ ticket\ benefit\ \+\ benefits|futsal\ ticket\ benefits\ \+\ benefits|futsal\ ticket\ benefit\ \&\ extras|futsal\ ticket\ benefits\ \&\ extras|futsal\ ticket\ benefit\ \+\ extras|futsal\ ticket\ benefits\ \+\ extras|plus\ futsal\ ticket\ benefit|plus\ futsal\ ticket\ benefits|plus\ futsal\ ticket\ benefit\ program|plus\ futsal\ ticket\ benefits\ program|also\ futsal\ ticket\ benefit|also\ futsal\ ticket\ benefits|also\ futsal\ ticket\ benefit\ program|also\ futsal\ ticket\ benefits\ program|our\ futsal\ ticket\ benefit\ scheme|our\ futsal\ ticket\ benefits\ scheme|our\ futsal\ ticket\ benefit\ perk|our\ futsal\ ticket\ benefits\ perk|your\ futsal\ ticket\ benefits\ program|your\ futsal\ ticket\ benefits\ plan|your\ futsal\ ticket\ benefit\ package|your\ futsal\ ticket\ benefits\ package|your\ futsal\ ticket\ benefit\ scheme|your\ futsal\ ticket\ benefits\ scheme|your\ futsal\ ticket\ benefit\ perk|your\ futsal\ ticket\ benefits\ perk|the\ futsal\ ticket\ benefits\ program|the\ futsal\ ticket\ benefits\ scheme|the\ futsal\ ticket\ benefits\ perk|a\ futsal\ ticket\ benefits\ scheme|a\ futsal\ ticket\ benefits\ perk|free\ futsal\ ticket\ benefit\ package|free\ futsal\ ticket\ benefits\ package|free\ futsal\ ticket\ benefit\ scheme|free\ futsal\ ticket\ benefits\ scheme|free\ futsal\ ticket\ benefit\ perk|free\ futsal\ ticket\ benefits\ perk|staff\ futsal\ ticket\ benefits\ program|staff\ futsal\ ticket\ benefit\ plan|staff\ futsal\ ticket\ benefits\ plan|staff\ futsal\ ticket\ benefit\ package|staff\ futsal\ ticket\ benefits\ package|staff\ futsal\ ticket\ benefit\ scheme|staff\ futsal\ ticket\ benefits\ scheme|staff\ futsal\ ticket\ benefit\ perk|staff\ futsal\ ticket\ benefits\ perk|employee\ futsal\ ticket\ benefits\ plan|employee\ futsal\ ticket\ benefit\ package|employee\ futsal\ ticket\ benefits\ package|employee\ futsal\ ticket\ benefit\ scheme|employee\ futsal\ ticket\ benefits\ scheme|employee\ futsal\ ticket\ benefit\ perk|employee\ futsal\ ticket\ benefits\ perk|monthly\ futsal\ ticket\ benefit\ scheme|monthly\ futsal\ ticket\ benefits\ scheme|monthly\ futsal\ ticket\ benefit\ perk|monthly\ futsal\ ticket\ benefits\ perk|annual\ futsal\ ticket\ benefits\ program|annual\ futsal\ ticket\ benefits\ plan|annual\ futsal\ ticket\ benefits\ package|annual\ futsal\ ticket\ benefit\ scheme|annual\ futsal\ ticket\ benefits\ scheme|annual\ futsal\ ticket\ benefit\ perk|annual\ futsal\ ticket\ benefits\ perk|generous\ futsal\ ticket\ benefits\ plan|generous\ futsal\ ticket\ benefits\ package|generous\ futsal\ ticket\ benefit\ scheme|generous\ futsal\ ticket\ benefits\ scheme|generous\ futsal\ ticket\ benefit\ perk|generous\ futsal\ ticket\ benefits\ perk|paid\ futsal\ ticket\ benefit\ program|paid\ futsal\ ticket\ benefits\ program|paid\ futsal\ ticket\ benefit\ plan|paid\ futsal\ ticket\ benefits\ plan|paid\ futsal\ ticket\ benefit\ package|paid\ futsal\ ticket\ benefits\ package|paid\ futsal\ ticket\ benefit\ scheme|paid\ futsal\ ticket\ benefits\ scheme|paid\ futsal\ ticket\ benefit\ perk|paid\ futsal\ ticket\ benefits\ perk|includes\ futsal\ ticket\ benefits\ program|includes\ futsal\ ticket\ benefit\ plan|includes\ futsal\ ticket\ benefits\ plan|includes\ futsal\ ticket\ benefit\ package|includes\ futsal\ ticket\ benefits\ package|includes\ futsal\ ticket\ benefit\ scheme|includes\ futsal\ ticket\ benefits\ scheme|includes\ futsal\ ticket\ benefit\ perk|includes\ futsal\ ticket\ benefits\ perk|with\ futsal\ ticket\ benefit\ program|with\ futsal\ ticket\ benefits\ program|with\ futsal\ ticket\ benefit\ plan|with\ futsal\ ticket\ benefits\ plan|with\ futsal\ ticket\ benefit\ package|with\ futsal\ ticket\ benefits\ package|with\ futsal\ ticket\ benefit\ scheme|with\ futsal\ ticket\ benefits\ scheme|with\ futsal\ ticket\ benefit\ perk|with\ futsal\ ticket\ benefits\ perk|futsal\ ticket\ benefit\ for\ fiances|futsal\ ticket\ benefits\ for\ fiances|futsal\ ticket\ benefit\ for\ fiancees|futsal\ ticket\ benefits\ for\ fiancees|futsal\ ticket\ benefit\ for\ roommates|futsal\ ticket\ benefits\ for\ roommates|futsal\ ticket\ benefit\ for\ housemates|futsal\ ticket\ benefits\ for\ housemates|futsal\ ticket\ benefit\ for\ neighbors|futsal\ ticket\ benefits\ for\ neighbors|futsal\ ticket\ benefit\ for\ neighbours|futsal\ ticket\ benefits\ for\ neighbours|futsal\ ticket\ benefit\ for\ guests|futsal\ ticket\ benefits\ for\ guests|futsal\ ticket\ benefit\ for\ visitors|futsal\ ticket\ benefits\ for\ visitors|futsal\ ticket\ benefit\ lounge|futsal\ ticket\ benefits\ lounge|futsal\ ticket\ benefit\ room|futsal\ ticket\ benefits\ room|futsal\ ticket\ benefit\ space|futsal\ ticket\ benefits\ space|futsal\ ticket\ benefit\ area|futsal\ ticket\ benefits\ area|futsal\ ticket\ benefit\ zone|futsal\ ticket\ benefits\ zone|futsal\ ticket\ benefit\ corner|futsal\ ticket\ benefits\ corner|futsal\ ticket\ benefit\ hub|futsal\ ticket\ benefits\ hub|futsal\ ticket\ benefit\ club|futsal\ ticket\ benefits\ club|futsal\ ticket\ benefit\ \$4000|futsal\ ticket\ benefits\ \$4000|futsal\ ticket\ benefit\ worth\ \$4000|futsal\ ticket\ benefits\ worth\ \$4000|futsal\ ticket\ benefit\ up\ to\ \$4000|futsal\ ticket\ benefits\ up\ to\ \$4000|futsal\ ticket\ benefit\ \$725|futsal\ ticket\ benefits\ \$725|futsal\ ticket\ benefit\ \$775|futsal\ ticket\ benefits\ \$775|futsal\ ticket\ benefit\ every\ fortnight|futsal\ ticket\ benefits\ every\ fortnight|futsal\ ticket\ benefit\ fortnightly|futsal\ ticket\ benefits\ fortnightly|futsal\ ticket\ benefit\ biweekly|futsal\ ticket\ benefits\ biweekly|futsal\ ticket\ benefit\ every\ two\ weeks|futsal\ ticket\ benefits\ every\ two\ weeks|futsal\ ticket\ benefit\ every\ two\ months|futsal\ ticket\ benefits\ every\ two\ months|futsal\ ticket\ benefit\~|futsal\ ticket\ benefits\~|futsal\ ticket\ benefit\*|futsal\ ticket\ benefits\*|futsal\ ticket\ benefit\ for\ landlords|futsal\ ticket\ benefits\ for\ landlords|futsal\ ticket\ benefit\ for\ landladies|futsal\ ticket\ benefits\ for\ landladies|futsal\ ticket\ benefit\ for\ tenants|futsal\ ticket\ benefits\ for\ tenants|futsal\ ticket\ benefit\ for\ renters|futsal\ ticket\ benefits\ for\ renters|futsal\ ticket\ benefit\ for\ homeowners|futsal\ ticket\ benefits\ for\ homeowners|futsal\ ticket\ benefit\ for\ residents|futsal\ ticket\ benefits\ for\ residents|futsal\ ticket\ benefit\ for\ occupants|futsal\ ticket\ benefits\ for\ occupants|futsal\ ticket\ benefit\ for\ dwellers|futsal\ ticket\ benefits\ for\ dwellers|futsal\ ticket\ benefit\ for\ lodgers|futsal\ ticket\ benefits\ for\ lodgers|futsal\ ticket\ benefit\ for\ boarders|futsal\ ticket\ benefits\ for\ boarders|futsal\ ticket\ benefit\ arena|futsal\ ticket\ benefits\ arena|futsal\ ticket\ benefit\ stadium|futsal\ ticket\ benefits\ stadium|futsal\ ticket\ benefit\ venue|futsal\ ticket\ benefits\ venue|futsal\ ticket\ benefit\ campus|futsal\ ticket\ benefits\ campus|futsal\ ticket\ benefit\ facility|futsal\ ticket\ benefits\ facility|futsal\ ticket\ benefit\ complex|futsal\ ticket\ benefits\ complex|futsal\ ticket\ benefit\ pavilion|futsal\ ticket\ benefits\ pavilion|futsal\ ticket\ benefit\ terrace|futsal\ ticket\ benefits\ terrace|futsal\ ticket\ benefit\ balcony|futsal\ ticket\ benefits\ balcony|futsal\ ticket\ benefit\ deck|futsal\ ticket\ benefits\ deck|futsal\ ticket\ benefit\ patio|futsal\ ticket\ benefits\ patio|futsal\ ticket\ benefit\ \$4500|futsal\ ticket\ benefits\ \$4500|futsal\ ticket\ benefit\ worth\ \$4500|futsal\ ticket\ benefits\ worth\ \$4500|futsal\ ticket\ benefit\ up\ to\ \$4500|futsal\ ticket\ benefits\ up\ to\ \$4500|futsal\ ticket\ benefit\ \$825|futsal\ ticket\ benefits\ \$825|futsal\ ticket\ benefit\ \$875|futsal\ ticket\ benefits\ \$875|futsal\ ticket\ benefit\ each\ quarter|futsal\ ticket\ benefits\ each\ quarter|futsal\ ticket\ benefit\ per\ quarter|futsal\ ticket\ benefits\ per\ quarter|futsal\ ticket\ benefit\ every\ semester|futsal\ ticket\ benefits\ every\ semester|futsal\ ticket\ benefit\ each\ semester|futsal\ ticket\ benefits\ each\ semester|futsal\ ticket\ benefit\ per\ semester|futsal\ ticket\ benefits\ per\ semester|futsal\ ticket\ benefit\ every\ trimester|futsal\ ticket\ benefits\ every\ trimester|futsal\ ticket\ benefit\^|futsal\ ticket\ benefits\^|futsal\ ticket\ benefit\#|futsal\ ticket\ benefits\#|futsal\ ticket\ benefit@|futsal\ ticket\ benefits@|•futsal\ ticket\ benefit|•futsal\ ticket\ benefits|\*\ futsal\ ticket\ benefit|\*\ futsal\ ticket\ benefits|>\ futsal\ ticket\ benefit|>\ futsal\ ticket\ benefits|—\ futsal\ ticket\ benefit|—\ futsal\ ticket\ benefits|–\ futsal\ ticket\ benefit|–\ futsal\ ticket\ benefits|enjoy\ futsal\ ticket\ benefit|enjoy\ futsal\ ticket\ benefits|enjoy\ futsal\ ticket\ benefit\ program|enjoy\ futsal\ ticket\ benefits\ program|get\ futsal\ ticket\ benefit|get\ futsal\ ticket\ benefits|get\ futsal\ ticket\ benefit\ program|get\ futsal\ ticket\ benefits\ program|receive\ futsal\ ticket\ benefit|receive\ futsal\ ticket\ benefits|receive\ futsal\ ticket\ benefit\ program|receive\ futsal\ ticket\ benefits\ program|offering\ futsal\ ticket\ benefit|offering\ futsal\ ticket\ benefits|offering\ futsal\ ticket\ benefit\ program|offering\ futsal\ ticket\ benefits\ program|providing\ futsal\ ticket\ benefit|providing\ futsal\ ticket\ benefits|providing\ futsal\ ticket\ benefit\ program|providing\ futsal\ ticket\ benefits\ program|featuring\ futsal\ ticket\ benefit|featuring\ futsal\ ticket\ benefits|featuring\ futsal\ ticket\ benefit\ program|featuring\ futsal\ ticket\ benefits\ program|futsal\ ticket\ benefit\ \&\ rewards|futsal\ ticket\ benefits\ \&\ rewards|futsal\ ticket\ benefit\ \+\ rewards|futsal\ ticket\ benefits\ \+\ rewards|futsal\ ticket\ benefit\ \&\ savings|futsal\ ticket\ benefits\ \&\ savings|futsal\ ticket\ benefit\ \+\ savings|futsal\ ticket\ benefits\ \+\ savings|futsal\ ticket\ benefit\ \&\ discounts|futsal\ ticket\ benefits\ \&\ discounts|futsal\ ticket\ benefit\ \+\ discounts|futsal\ ticket\ benefits\ \+\ discounts|‹futsal\ ticket\ benefit›|‹futsal\ ticket\ benefits›|„futsal\ ticket\ benefit“|„futsal\ ticket\ benefits“|〈futsal\ ticket\ benefit〉|〈futsal\ ticket\ benefits〉|​futsal\ ticket\ benefit|​futsal\ ticket\ benefits|futsal\ ticket\ benefit​|futsal\ ticket\ benefits​|⁠futsal\ ticket\ benefit|⁠futsal\ ticket\ benefits|futsal\ ticket\ benefit⁠|futsal\ ticket\ benefits⁠|﻿futsal\ ticket\ benefit|﻿futsal\ ticket\ benefits|futsal\ ticket\ benefit﻿|futsal\ ticket\ benefits﻿|great\ futsal\ ticket\ benefit|great\ futsal\ ticket\ benefits|great\ futsal\ ticket\ benefit\ program|discounted\ futsal\ ticket\ benefit|discounted\ futsal\ ticket\ benefits|discounted\ futsal\ ticket\ benefit\ program|employer\-paid\ futsal\ ticket\ benefit|employer\-paid\ futsal\ ticket\ benefits|employer\-paid\ futsal\ ticket\ benefit\ program|company\-paid\ futsal\ ticket\ benefit|company\-paid\ futsal\ ticket\ benefits|company\-paid\ futsal\ ticket\ benefit\ program|exclusive\ futsal\ ticket\ benefit|exclusive\ futsal\ ticket\ benefits|exclusive\ futsal\ ticket\ benefit\ program|premium\ futsal\ ticket\ benefit|premium\ futsal\ ticket\ benefits|premium\ futsal\ ticket\ benefit\ program|futsal\ ticket\ benefit\ after\ probation|futsal\ ticket\ benefits\ after\ probation|futsal\ ticket\ benefit\ for\ part\-time\ employees|futsal\ ticket\ benefits\ for\ part\-time\ employees|futsal\ ticket\ benefit\ for\ full\-time\ employees|futsal\ ticket\ benefits\ for\ full\-time\ employees|futsal\ ticket\ benefit\?\?|futsal\ ticket\ benefits\?\?|futsal\ ticket\ benefits!\?|futsal\ ticket\ benefit\ for\ customers|futsal\ ticket\ benefits\ for\ customers|futsal\ ticket\ benefit\ for\ clients|futsal\ ticket\ benefits\ for\ clients|futsal\ ticket\ benefits\ for\ members|futsal\ ticket\ benefit\ for\ subscribers|futsal\ ticket\ benefits\ for\ subscribers|futsal\ ticket\ benefit\ for\ patrons|futsal\ ticket\ benefits\ for\ patrons|futsal\ ticket\ benefit\ for\ shoppers|futsal\ ticket\ benefits\ for\ shoppers|futsal\ ticket\ benefit\ for\ buyers|futsal\ ticket\ benefits\ for\ buyers|futsal\ ticket\ benefit\ for\ users|futsal\ ticket\ benefits\ for\ users|futsal\ ticket\ benefit\ studio|futsal\ ticket\ benefits\ studio|futsal\ ticket\ benefit\ gymnasium|futsal\ ticket\ benefits\ gymnasium|futsal\ ticket\ benefit\ courtyard|futsal\ ticket\ benefits\ courtyard|futsal\ ticket\ benefit\ garden|futsal\ ticket\ benefits\ garden|futsal\ ticket\ benefit\ rooftop|futsal\ ticket\ benefits\ rooftop|futsal\ ticket\ benefit\ clubhouse|futsal\ ticket\ benefits\ clubhouse|futsal\ ticket\ benefit\ lodge|futsal\ ticket\ benefits\ lodge|futsal\ ticket\ benefit\ resort|futsal\ ticket\ benefits\ resort|futsal\ ticket\ benefit\ \$5000|futsal\ ticket\ benefits\ \$5000|futsal\ ticket\ benefit\ worth\ \$5000|futsal\ ticket\ benefits\ worth\ \$5000|futsal\ ticket\ benefit\ up\ to\ \$5000|futsal\ ticket\ benefits\ up\ to\ \$5000|futsal\ ticket\ benefit\ \$925|futsal\ ticket\ benefits\ \$925|futsal\ ticket\ benefit\ \$975|futsal\ ticket\ benefits\ \$975|futsal\ ticket\ benefit\ per\ annum|futsal\ ticket\ benefits\ per\ annum|futsal\ ticket\ benefit\ each\ trimester|futsal\ ticket\ benefits\ each\ trimester|futsal\ ticket\ benefit\ per\ trimester|futsal\ ticket\ benefits\ per\ trimester|futsal\ ticket\ benefit\ every\ academic\ year|futsal\ ticket\ benefits\ every\ academic\ year|futsal\ ticket\ benefit\ each\ academic\ year|futsal\ ticket\ benefits\ each\ academic\ year|claim\ futsal\ ticket\ benefit|claim\ futsal\ ticket\ benefits|redeem\ futsal\ ticket\ benefit|redeem\ futsal\ ticket\ benefits|unlock\ futsal\ ticket\ benefit|unlock\ futsal\ ticket\ benefits|access\ futsal\ ticket\ benefit|access\ futsal\ ticket\ benefits|explore\ futsal\ ticket\ benefit|explore\ futsal\ ticket\ benefits|discover\ futsal\ ticket\ benefit|discover\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ \&\ bonuses|futsal\ ticket\ benefits\ \&\ bonuses|futsal\ ticket\ benefit\ \+\ bonuses|futsal\ ticket\ benefits\ \+\ bonuses|futsal\ ticket\ benefit\ \&\ offers|futsal\ ticket\ benefits\ \&\ offers|futsal\ ticket\ benefit\ \+\ offers|futsal\ ticket\ benefits\ \+\ offers|futsal\ ticket\ benefit\ \&\ deals|futsal\ ticket\ benefits\ \&\ deals|futsal\ ticket\ benefit\ \+\ deals|futsal\ ticket\ benefits\ \+\ deals|《futsal\ ticket\ benefit》|《futsal\ ticket\ benefits》|「futsal\ ticket\ benefit」|「futsal\ ticket\ benefits」|【futsal\ ticket\ benefit】|【futsal\ ticket\ benefits】|futsal\ ticket\ benefit%|futsal\ ticket\ benefits%|amazing\ futsal\ ticket\ benefit|amazing\ futsal\ ticket\ benefits|amazing\ futsal\ ticket\ benefit\ program|wonderful\ futsal\ ticket\ benefit|wonderful\ futsal\ ticket\ benefits|wonderful\ futsal\ ticket\ benefit\ program|outstanding\ futsal\ ticket\ benefit|outstanding\ futsal\ ticket\ benefits|outstanding\ futsal\ ticket\ benefit\ program|exceptional\ futsal\ ticket\ benefit|exceptional\ futsal\ ticket\ benefits|exceptional\ futsal\ ticket\ benefit\ program|special\ futsal\ ticket\ benefit|special\ futsal\ ticket\ benefits|special\ futsal\ ticket\ benefit\ program|unique\ futsal\ ticket\ benefit|unique\ futsal\ ticket\ benefits|unique\ futsal\ ticket\ benefit\ program|\$200\ futsal\ ticket\ benefit|\$200\ futsal\ ticket\ benefits|\$500\ futsal\ ticket\ benefit|\$500\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ up\ to\ \$500|futsal\ ticket\ benefits\ up\ to\ \$500|futsal\ ticket\ benefit\ on\ fridays|futsal\ ticket\ benefits\ on\ fridays|futsal\ ticket\ benefit\ on\ weekends|futsal\ ticket\ benefits\ on\ weekends|futsal\ ticket\ benefit\ every\ friday|futsal\ ticket\ benefit\ each\ friday|futsal\ ticket\ benefit\ for\ athletes|futsal\ ticket\ benefits\ for\ athletes|futsal\ ticket\ benefit\ for\ players|futsal\ ticket\ benefits\ for\ players|futsal\ ticket\ benefit\ for\ coaches|futsal\ ticket\ benefits\ for\ coaches|futsal\ ticket\ benefit\ for\ referees|futsal\ ticket\ benefits\ for\ referees|futsal\ ticket\ benefit\ for\ spectators|futsal\ ticket\ benefits\ for\ spectators|futsal\ ticket\ benefit\ for\ fans|futsal\ ticket\ benefits\ for\ fans|futsal\ ticket\ benefit\ for\ supporters|futsal\ ticket\ benefits\ for\ supporters|futsal\ ticket\ benefit\ field|futsal\ ticket\ benefits\ field|futsal\ ticket\ benefit\ court|futsal\ ticket\ benefits\ court|futsal\ ticket\ benefit\ pitch|futsal\ ticket\ benefits\ pitch|futsal\ ticket\ benefit\ rink|futsal\ ticket\ benefits\ rink|futsal\ ticket\ benefit\ pool|futsal\ ticket\ benefits\ pool|futsal\ ticket\ benefit\ track|futsal\ ticket\ benefits\ track|futsal\ ticket\ benefit\ trail|futsal\ ticket\ benefits\ trail|futsal\ ticket\ benefit\ beach|futsal\ ticket\ benefits\ beach|futsal\ ticket\ benefit\ \$5500|futsal\ ticket\ benefits\ \$5500|futsal\ ticket\ benefit\ worth\ \$5500|futsal\ ticket\ benefits\ worth\ \$5500|futsal\ ticket\ benefit\ up\ to\ \$5500|futsal\ ticket\ benefits\ up\ to\ \$5500|futsal\ ticket\ benefit\ \$1025|futsal\ ticket\ benefits\ \$1025|futsal\ ticket\ benefit\ \$1075|futsal\ ticket\ benefits\ \$1075|futsal\ ticket\ benefit\ each\ season|futsal\ ticket\ benefits\ each\ season|futsal\ ticket\ benefit\ per\ season|futsal\ ticket\ benefits\ per\ season|futsal\ ticket\ benefit\ every\ term|futsal\ ticket\ benefits\ every\ term|futsal\ ticket\ benefit\ each\ term|futsal\ ticket\ benefits\ each\ term|futsal\ ticket\ benefit\ per\ term|futsal\ ticket\ benefits\ per\ term|join\ futsal\ ticket\ benefit|join\ futsal\ ticket\ benefits|try\ futsal\ ticket\ benefit|try\ futsal\ ticket\ benefits|book\ futsal\ ticket\ benefit|book\ futsal\ ticket\ benefits|reserve\ futsal\ ticket\ benefit|reserve\ futsal\ ticket\ benefits|schedule\ futsal\ ticket\ benefit|schedule\ futsal\ ticket\ benefits|attend\ futsal\ ticket\ benefit|attend\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ \&\ prizes|futsal\ ticket\ benefits\ \&\ prizes|futsal\ ticket\ benefit\ \+\ prizes|futsal\ ticket\ benefits\ \+\ prizes|futsal\ ticket\ benefit\ \&\ gifts|futsal\ ticket\ benefits\ \&\ gifts|futsal\ ticket\ benefit\ \+\ gifts|futsal\ ticket\ benefits\ \+\ gifts|futsal\ ticket\ benefit\ \&\ treats|futsal\ ticket\ benefits\ \&\ treats|futsal\ ticket\ benefit\ \+\ treats|futsal\ ticket\ benefits\ \+\ treats|〔futsal\ ticket\ benefit〕|〔futsal\ ticket\ benefits〕|『futsal\ ticket\ benefit』|『futsal\ ticket\ benefits』|futsal\ ticket\ benefit_|futsal\ ticket\ benefits_|futsal\ ticket\ benefit>|futsal\ ticket\ benefits>|our\ weekly\ futsal\ ticket\ benefit|our\ weekly\ futsal\ ticket\ benefits|our\ monthly\ futsal\ ticket\ benefit|our\ monthly\ futsal\ ticket\ benefits|futsal\ ticket\ benefits\ of\ \$75|weekly\ futsal\ ticket\ benefits\ package|futsal\ ticket\ benefit\ for\ casual\ staff|futsal\ ticket\ benefits\ for\ casual\ staff|futsal\ ticket\ benefit\ for\ agency\ staff|futsal\ ticket\ benefits\ for\ agency\ staff|futsal\ ticket\ benefit\ for\ associates|futsal\ ticket\ benefits\ for\ associates|futsal\ ticket\ benefit\ for\ consultants|futsal\ ticket\ benefits\ for\ consultants|futsal\ ticket\ benefit\ for\ bar\ staff|futsal\ ticket\ benefits\ for\ bar\ staff|futsal\ ticket\ benefit\ for\ leadership|futsal\ ticket\ benefits\ for\ leadership|futsal\ ticket\ benefit\ for\ supervisors|futsal\ ticket\ benefits\ for\ supervisors|futsal\ ticket\ benefit\ of\ 200\ dollars|futsal\ ticket\ benefits\ of\ 200\ dollars|futsal\ ticket\ benefit\ for\ employees\ only|futsal\ ticket\ benefits\ for\ employees\ only|futsal\ ticket\ benefit\ up\ to\ \$50|futsal\ ticket\ benefits\ up\ to\ \$50|futsal\ ticket\ benefit\ \$50|futsal\ ticket\ benefits\ \$50|futsal\ ticket\ benefit\ \-\ free|futsal\ ticket\ benefits\ \-\ free|futsal\ ticket\ benefit\ starting\ now|futsal\ ticket\ benefits\ starting\ now|unlimited\ futsal\ ticket\ benefit|unlimited\ futsal\ ticket\ benefits|unlimited\ futsal\ ticket\ benefit\ program|full\ futsal\ ticket\ benefit|full\ futsal\ ticket\ benefits|full\ futsal\ ticket\ benefit\ program|comprehensive\ futsal\ ticket\ benefit|comprehensive\ futsal\ ticket\ benefits|comprehensive\ futsal\ ticket\ benefit\ program|onsite\ futsal\ ticket\ benefit|onsite\ futsal\ ticket\ benefits|onsite\ futsal\ ticket\ benefit\ program|on\-site\ futsal\ ticket\ benefit|on\-site\ futsal\ ticket\ benefits|on\-site\ futsal\ ticket\ benefit\ program|futsal\ ticket\ benefit\ programme|futsal\ ticket\ benefits\ programme|futsal\ ticket\ benefit\ programmes|futsal\ ticket\ benefit\ \(annual\)|futsal\ ticket\ benefits\ \(annual\)|futsal\ ticket\ benefit\ covered|futsal\ ticket\ benefits\ covered|futsal\ ticket\ benefit\ upon\ joining|futsal\ ticket\ benefits\ upon\ joining|futsal\ ticket\ benefit\ on\ joining|futsal\ ticket\ benefit\ when\ you\ join|futsal\ ticket\ benefit\ program:|futsal\ ticket\ benefit\ program\?|futsal\ ticket\ benefits\ program:|\*\*futsal\ ticket\ benefit\ program\*\*|\*futsal\ ticket\ benefit\ program\*|futsal\ ticket\ benefit\ deals|futsal\ ticket\ benefit\ offers|futsal\ ticket\ benefits\ deals|futsal\ ticket\ benefits\ offers|futsal\ ticket\ benefit\ included\?|futsal\ ticket\ benefits\ included\?|futsal\ ticket\ benefit\ guaranteed|futsal\ ticket\ benefits\ guaranteed|futsal\ ticket\ benefit\ on\ us|futsal\ ticket\ benefits\ on\ us|futsal\ ticket\ benefit\ too|futsal\ ticket\ benefits\ too|futsal\ ticket\ benefit\ in\ pay|futsal\ ticket\ benefits\ in\ pay|futsal\ ticket\ benefit\ \(level\ 2\)|futsal\ ticket\ benefits\ \(level\ 2\)|futsal\ ticket\ benefit\ level\ 2|futsal\ ticket\ benefits\ level\ 2|futsal\ ticket\ benefit\ \(level\ 3\)|futsal\ ticket\ benefit\ level\ 3|futsal\ ticket\ benefit\ \(optional\)|futsal\ ticket\ benefits\ \(optional\)|futsal\ ticket\ benefit\ \(voluntary\)|futsal\ ticket\ benefits\ \(voluntary\)|futsal\ ticket\ benefit\ \(elective\)|futsal\ ticket\ benefits\ \(elective\)|futsal\ ticket\ benefit\ \(extra\)|futsal\ ticket\ benefits\ \(extra\)|futsal\ ticket\ benefit\ \(bonus\)|futsal\ ticket\ benefits\ \(bonus\)|futsal\ ticket\ benefit\ \(additional\)|futsal\ ticket\ benefits\ \(additional\)|futsal\ ticket\ benefit\ \(available\)|futsal\ ticket\ benefits\ \(available\)|futsal\ ticket\ benefit\ \(offered\)|futsal\ ticket\ benefits\ \(offered\)|futsal\ ticket\ benefit\ \(provided\)|futsal\ ticket\ benefits\ \(provided\)|futsal\ ticket\ benefit\ \(complimentary\)|futsal\ ticket\ benefits\ \(complimentary\)|futsal\ ticket\ benefit\ \(free\ of\ charge\)|futsal\ ticket\ benefits\ \(free\ of\ charge\)|futsal\ ticket\ benefit\ \(at\ no\ cost\)|futsal\ ticket\ benefits\ \(at\ no\ cost\)|futsal\ ticket\ benefit\ \(where\ applicable\)|futsal\ ticket\ benefits\ \(where\ applicable\)|futsal\ ticket\ benefit\ \(subject\ to\ availability\)|futsal\ ticket\ benefits\ \(subject\ to\ availability\)|futsal\ ticket\ benefit\ \(terms\ apply\)|futsal\ ticket\ benefits\ \(terms\ apply\)|futsal\ ticket\ benefit\ optional|futsal\ ticket\ benefits\ optional|optional\ futsal\ ticket\ benefit|optional\ futsal\ ticket\ benefits|futsal\ ticket\ optional\ benefit|futsal\ ticket\ optional\ benefits|futsal\ ticket\ benefit\ as\ an\ extra|futsal\ ticket\ benefits\ as\ an\ extra|futsal\ ticket\ benefit\ as\ a\ bonus|futsal\ ticket\ benefits\ as\ a\ bonus|futsal\ ticket\ benefit\ where\ applicable|futsal\ ticket\ benefits\ where\ applicable|futsal\ ticket\ benefit\ subject\ to\ availability|futsal\ ticket\ benefits\ subject\ to\ availability|futsal\ ticket\ benefit\ terms\ apply|futsal\ ticket\ benefits\ terms\ apply|futsal\ ticket\ benefit\ at\ no\ extra\ cost|futsal\ ticket\ benefits\ at\ no\ extra\ cost|futsal\ ticket\ benefit\ free\ of\ charge|futsal\ ticket\ benefits\ free\ of\ charge|futsal\ ticket\ benefit\ at\ no\ charge|futsal\ ticket\ benefits\ at\ no\ charge|futsal\ ticket\ benefit\ as\ part\ of\ compensation|futsal\ ticket\ benefits\ as\ part\ of\ compensation|futsal\ ticket\ benefit\ available\ now|futsal\ ticket\ benefits\ available\ now|futsal\ ticket\ benefit\ to\ employees|futsal\ ticket\ benefits\ to\ employees|futsal\ ticket\ benefit\ offering|futsal\ ticket\ benefits\ offering|futsal\ ticket\ benefit\ as\ well|futsal\ ticket\ benefits\ as\ well|futsal\ ticket\ benefit\ daily|futsal\ ticket\ benefits\ daily|futsal\ ticket\ benefit\ at\ work|futsal\ ticket\ benefits\ at\ work|futsal\ ticket\ benefit\ on\ site|futsal\ ticket\ benefits\ on\ site|futsal\ ticket\ benefit\ program\ at\ work|futsal\ ticket\ benefit\ program\ on\ site|futsal\ ticket\ benefit—included|futsal\ ticket\ benefits—included|futsal\ ticket\ benefit\ \&\ program|futsal\ ticket\ benefits\ \&\ program|futsal\ ticket\ benefit\ \(no\ cost\)|futsal\ ticket\ benefits\ \(no\ cost\)|futsal\ ticket\ benefit\ for\ the\ season|futsal\ ticket\ benefits\ for\ the\ season|futsal\ ticket\ benefit\ annual|futsal\ ticket\ benefits\ annual|eligible\ for\ futsal\ ticket\ benefit|eligible\ for\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ eligible|futsal\ ticket\ benefits\ eligible|free\ futsal\ ticket\ benefit\ \(optional\)|free\ futsal\ ticket\ benefits\ \(optional\)|futsal\ ticket\ benefit\ \(perk\)|futsal\ ticket\ benefits\ \(perk\)|futsal\ ticket\ benefit\ \(yearly\)|futsal\ ticket\ benefits\ \(yearly\)|futsal\ ticket\ benefit\ \(seasonal\)|futsal\ ticket\ benefits\ \(seasonal\)|futsal\ ticket\ benefit\ \(unlimited\)|futsal\ ticket\ benefits\ \(unlimited\)|futsal\ ticket\ benefit\ \(for\ all\)|futsal\ ticket\ benefits\ \(for\ all\)|futsal\ ticket\ benefit\ \(season\)|futsal\ ticket\ benefits\ \(season\)|futsal\ ticket\ benefit\ for\ cousin|futsal\ ticket\ benefits\ for\ cousin|futsal\ ticket\ benefit\ for\ son|futsal\ ticket\ benefits\ for\ son|futsal\ ticket\ benefit\ for\ daughter|futsal\ ticket\ benefits\ for\ daughter|futsal\ ticket\ benefit\ for\ brother|futsal\ ticket\ benefits\ for\ brother|futsal\ ticket\ benefit\ for\ sister|futsal\ ticket\ benefits\ for\ sister|futsal\ ticket\ benefit\ for\ husband|futsal\ ticket\ benefits\ for\ husband|futsal\ ticket\ benefit\ for\ wife|futsal\ ticket\ benefits\ for\ wife|futsal\ ticket\ benefit\ for\ niece|futsal\ ticket\ benefits\ for\ niece|futsal\ ticket\ benefit\ for\ nephew|futsal\ ticket\ benefits\ for\ nephew|futsal\ ticket\ benefit\ for\ uncle|futsal\ ticket\ benefits\ for\ uncle|futsal\ ticket\ benefit\ for\ aunt|futsal\ ticket\ benefits\ for\ aunt|futsal\ ticket\ benefit\ for\ grandchild|futsal\ ticket\ benefits\ for\ grandchild|futsal\ ticket\ benefit\ for\ sibling|futsal\ ticket\ benefits\ for\ sibling|futsal\ ticket\ benefit\ for\ parent|futsal\ ticket\ benefits\ for\ parent|futsal\ ticket\ benefit\ for\ mother|futsal\ ticket\ benefits\ for\ mother|futsal\ ticket\ benefit\ for\ father|futsal\ ticket\ benefits\ for\ father|futsal\ ticket\ benefit\ for\ child|futsal\ ticket\ benefits\ for\ child|futsal\ ticket\ benefit\ for\ spouse|futsal\ ticket\ benefits\ for\ spouse|futsal\ ticket\ benefit\ for\ partner|futsal\ ticket\ benefits\ for\ partner|futsal\ ticket\ benefit\ for\ dependent|futsal\ ticket\ benefits\ for\ dependent|futsal\ ticket\ benefit\ for\ retiree|futsal\ ticket\ benefits\ for\ retiree|futsal\ ticket\ benefit\ for\ veteran|futsal\ ticket\ benefits\ for\ veteran|futsal\ ticket\ benefit\ for\ senior|futsal\ ticket\ benefits\ for\ senior|futsal\ ticket\ benefit\ for\ grandparent|futsal\ ticket\ benefits\ for\ grandparent|futsal\ ticket\ benefit\ for\ toddler|futsal\ ticket\ benefits\ for\ toddler|futsal\ ticket\ benefit\ for\ infant|futsal\ ticket\ benefits\ for\ infant|futsal\ ticket\ benefit\ for\ baby|futsal\ ticket\ benefits\ for\ baby|futsal\ ticket\ benefit\ for\ teen|futsal\ ticket\ benefits\ for\ teen|futsal\ ticket\ benefit\ for\ teenager|futsal\ ticket\ benefits\ for\ teenager|futsal\ ticket\ benefit\ for\ adult|futsal\ ticket\ benefits\ for\ adult|futsal\ ticket\ benefit\ for\ woman|futsal\ ticket\ benefits\ for\ woman|futsal\ ticket\ benefit\ for\ man|futsal\ ticket\ benefits\ for\ man|futsal\ ticket\ benefit\ for\ girl|futsal\ ticket\ benefits\ for\ girl|futsal\ ticket\ benefit\ for\ boy|futsal\ ticket\ benefits\ for\ boy|futsal\ ticket\ benefit\ for\ your\ family|futsal\ ticket\ benefits\ for\ your\ family|futsal\ ticket\ benefit\ for\ family|futsal\ ticket\ benefits\ for\ family|futsal\ ticket\ benefit\ for\ your\ friends|futsal\ ticket\ benefits\ for\ your\ friends|futsal\ ticket\ benefit\ program\ included|futsal\ ticket\ benefits\ program\ included|futsal\ ticket\ benefit\ package\ included|futsal\ ticket\ benefits\ package\ included|futsal\ ticket\ benefit\ plan\ included|futsal\ ticket\ benefits\ plan\ included|futsal\ ticket\ benefit\ for\ coworkers|futsal\ ticket\ benefits\ for\ coworkers|futsal\ ticket\ benefit\ for\ co\-workers|futsal\ ticket\ benefits\ for\ co\-workers|futsal\ ticket\ benefit\ for\ coworker|futsal\ ticket\ benefits\ for\ coworker|futsal\ ticket\ benefit\ tomorrow|futsal\ ticket\ benefits\ tomorrow|futsal\ ticket\ benefit\ forever|futsal\ ticket\ benefits\ forever|futsal\ ticket\ benefit\ plus|futsal\ ticket\ benefits\ plus|futsal\ ticket\ benefit\ tonight|futsal\ ticket\ benefits\ tonight|futsal\ ticket\ benefit\ always|futsal\ ticket\ benefits\ always|futsal\ ticket\ benefit\ gym|futsal\ ticket\ benefits\ gym|futsal\ ticket\ benefit\ \(gym\)|futsal\ ticket\ benefits\ \(gym\)|futsal\ ticket\ benefit\ for\ friend|futsal\ ticket\ benefits\ for\ friend|futsal\ ticket\ benefit\ for\ friends|futsal\ ticket\ benefits\ for\ friends|futsal\ ticket\ benefit\ for\ grandma|futsal\ ticket\ benefits\ for\ grandma|futsal\ ticket\ benefit\ for\ grandpa|futsal\ ticket\ benefits\ for\ grandpa|futsal\ ticket\ benefit\ for\ roommate|futsal\ ticket\ benefits\ for\ roommate|futsal\ ticket\ benefit\ for\ boyfriend|futsal\ ticket\ benefits\ for\ boyfriend|futsal\ ticket\ benefit\ for\ girlfriend|futsal\ ticket\ benefits\ for\ girlfriend|futsal\ ticket\ benefit\ of\ \$650|futsal\ ticket\ benefits\ of\ \$650|futsal\ ticket\ benefit\ worth\ \$650|futsal\ ticket\ benefits\ worth\ \$650|futsal\ ticket\ benefit\ up\ to\ \$650|futsal\ ticket\ benefits\ up\ to\ \$650|futsal\ ticket\ benefit\ \$650|futsal\ ticket\ benefits\ \$650|futsal\ ticket\ benefit\ of\ \$750|futsal\ ticket\ benefits\ of\ \$750|futsal\ ticket\ benefit\ worth\ \$750|futsal\ ticket\ benefits\ worth\ \$750|futsal\ ticket\ benefit\ up\ to\ \$750|futsal\ ticket\ benefits\ up\ to\ \$750|futsal\ ticket\ benefit\ \$750|futsal\ ticket\ benefits\ \$750|futsal\ ticket\ benefit\ of\ \$850|futsal\ ticket\ benefits\ of\ \$850|futsal\ ticket\ benefit\ worth\ \$850|futsal\ ticket\ benefits\ worth\ \$850|futsal\ ticket\ benefit\ up\ to\ \$850|futsal\ ticket\ benefits\ up\ to\ \$850|futsal\ ticket\ benefit\ \$850|futsal\ ticket\ benefits\ \$850|futsal\ ticket\ benefit\ \(pool\)|futsal\ ticket\ benefits\ \(pool\)|futsal\ ticket\ benefit\ \(court\)|futsal\ ticket\ benefits\ \(court\)|futsal\ ticket\ benefit\ \(field\)|futsal\ ticket\ benefits\ \(field\)|futsal\ ticket\ benefit\ \(track\)|futsal\ ticket\ benefits\ \(track\)|futsal\ ticket\ benefit\ \(rink\)|futsal\ ticket\ benefits\ \(rink\)|futsal\ ticket\ benefit\ \(studio\)|futsal\ ticket\ benefits\ \(studio\)|futsal\ ticket\ benefit"|futsal\ ticket\ benefits"|futsal\ ticket\ benefit'|futsal\ ticket\ benefits'|futsal\ ticket\ benefit\]|futsal\ ticket\ benefits\]|futsal\ ticket\ benefit\}|futsal\ ticket\ benefits\}|futsal\ ticket\ benefit”|futsal\ ticket\ benefits”|futsal\ ticket\ benefit’|futsal\ ticket\ benefits’|futsal\ ticket\ benefit»|futsal\ ticket\ benefits»|employer\ futsal\ ticket\ benefit|employer\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ paid|futsal\ ticket\ benefits\ paid|futsal\ ticket\ benefit\ quarterly|futsal\ ticket\ benefits\ quarterly|futsal\ ticket\ benefit\ 2x\ a\ month|futsal\ ticket\ benefits\ 2x\ a\ month|futsal\ ticket\ benefit\ 2x\ per\ month|futsal\ ticket\ benefits\ 2x\ per\ month|futsal\ ticket\ benefit\ 2x\ monthly|futsal\ ticket\ benefits\ 2x\ monthly|\-\ futsal\ ticket\ benefit|\-\ futsal\ ticket\ benefits|•\ futsal\ ticket\ benefit|•\ futsal\ ticket\ benefits|·\ futsal\ ticket\ benefit|·\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ —|futsal\ ticket\ benefits\ —|futsal\ ticket\ benefit\ •|futsal\ ticket\ benefits\ •|futsal\ ticket\ benefit\ \(sauna\)|futsal\ ticket\ benefits\ \(sauna\)|futsal\ ticket\ benefit\ \(spa\)|futsal\ ticket\ benefits\ \(spa\)|futsal\ ticket\ benefit\ sauna|futsal\ ticket\ benefits\ sauna|futsal\ ticket\ benefit\ spa|futsal\ ticket\ benefits\ spa|futsal\ ticket\ benefit\ for\ pets|futsal\ ticket\ benefits\ for\ pets|futsal\ ticket\ benefit\ for\ pet|futsal\ ticket\ benefits\ for\ pet|futsal\ ticket\ benefit\ plus\ perks|futsal\ ticket\ benefits\ plus\ perks|futsal\ ticket\ benefit\ plus\ benefits|futsal\ ticket\ benefits\ plus\ benefits|futsal\ ticket\ benefit\ plus\ extras|futsal\ ticket\ benefits\ plus\ extras|futsal\ ticket\ benefit\ plus\ rewards|futsal\ ticket\ benefits\ plus\ rewards|futsal\ ticket\ benefit\ plus\ bonuses|futsal\ ticket\ benefits\ plus\ bonuses|futsal\ ticket\ benefit\ of\ \$450|futsal\ ticket\ benefits\ of\ \$450|futsal\ ticket\ benefit\ worth\ \$450|futsal\ ticket\ benefits\ worth\ \$450|futsal\ ticket\ benefit\ up\ to\ \$450|futsal\ ticket\ benefits\ up\ to\ \$450|futsal\ ticket\ benefit\ \$450|futsal\ ticket\ benefits\ \$450|futsal\ ticket\ benefit\ of\ \$550|futsal\ ticket\ benefits\ of\ \$550|futsal\ ticket\ benefit\ worth\ \$550|futsal\ ticket\ benefits\ worth\ \$550|futsal\ ticket\ benefit\ up\ to\ \$550|futsal\ ticket\ benefits\ up\ to\ \$550|futsal\ ticket\ benefit\ \$550|futsal\ ticket\ benefits\ \$550|futsal\ ticket\ benefit\ of\ \$350|futsal\ ticket\ benefits\ of\ \$350|futsal\ ticket\ benefit\ worth\ \$350|futsal\ ticket\ benefits\ worth\ \$350|futsal\ ticket\ benefit\ up\ to\ \$350|futsal\ ticket\ benefits\ up\ to\ \$350|futsal\ ticket\ benefit\ \$350|futsal\ ticket\ benefits\ \$350|\$350\ futsal\ ticket\ benefit|\$350\ futsal\ ticket\ benefits|up\ to\ \$350\ futsal\ ticket\ benefit|up\ to\ \$350\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ of\ \$1050|futsal\ ticket\ benefits\ of\ \$1050|futsal\ ticket\ benefit\ worth\ \$1050|futsal\ ticket\ benefits\ worth\ \$1050|futsal\ ticket\ benefit\ up\ to\ \$1050|futsal\ ticket\ benefits\ up\ to\ \$1050|futsal\ ticket\ benefit\ \$1050|futsal\ ticket\ benefits\ \$1050|\$1050\ futsal\ ticket\ benefit|\$1050\ futsal\ ticket\ benefits|up\ to\ \$1050\ futsal\ ticket\ benefit|up\ to\ \$1050\ futsal\ ticket\ benefits|futsal\ ticket\ benefit\ for\ dogs|futsal\ ticket\ benefits\ for\ dogs|futsal\ ticket\ benefit\ for\ cats|futsal\ ticket\ benefits\ for\ cats|futsal\ ticket\ benefit\ for\ pet\ owners|futsal\ ticket\ benefits\ for\ pet\ owners|futsal\ ticket\ benefit\ \(dogs\)|futsal\ ticket\ benefits\ \(dogs\)|futsal\ ticket\ benefit\ \(cats\)|futsal\ ticket\ benefits\ \(cats\)|futsal\ ticket\ benefit\ 3x\ a\ month|futsal\ ticket\ benefits\ 3x\ a\ month|futsal\ ticket\ benefit\ 3x\ per\ month|futsal\ ticket\ benefits\ 3x\ per\ month|futsal\ ticket\ benefit\ 3x\ monthly|futsal\ ticket\ benefits\ 3x\ monthly|futsal\ ticket\ benefit\ twice\ per\ month|futsal\ ticket\ benefits\ twice\ per\ month|futsal\ ticket\ benefit\ once\ per\ month|futsal\ ticket\ benefits\ once\ per\ month|futsal\ ticket\ benefit\ for\ teams|futsal\ ticket\ benefits\ for\ teams|futsal\ ticket\ benefit\ for\ the\ teams|futsal\ ticket\ benefits\ for\ the\ teams|futsal\ ticket\ benefit\ payment|futsal\ ticket\ benefits\ payment|futsal\ ticket\ benefit\ payments|futsal\ ticket\ benefits\ payments|futsal\ ticket\ benefit\ contribution|futsal\ ticket\ benefits\ contribution|futsal\ ticket\ benefit\ contributions|futsal\ ticket\ benefits\ contributions|futsal\ ticket\ benefit\ program\ \$400|futsal\ ticket\ benefits\ program\ \$400|futsal\ ticket\ benefit\ package\ \$400|futsal\ ticket\ benefits\ package\ \$400|futsal\ ticket\ benefit\ plan\ \$400|futsal\ ticket\ benefits\ plan\ \$400|futsal\ ticket\ benefit\ program\ worth\ \$400|futsal\ ticket\ benefits\ program\ worth\ \$400|futsal\ ticket\ benefit\ package\ worth\ \$400|futsal\ ticket\ benefits\ package\ worth\ \$400|free\ futsal\ ticket\ benefit\ \$400|free\ futsal\ ticket\ benefits\ \$400|futsal\ ticket\ benefit\ for\ staff\?|futsal\ ticket\ benefits\ for\ staff\?|futsal\ ticket\ benefit\ for\ employees\?|futsal\ ticket\ benefits\ for\ employees\?|futsal\ ticket\ benefit\ for\ staff:|futsal\ ticket\ benefits\ for\ staff:|futsal\ ticket\ benefit\ for\ employees:|futsal\ ticket\ benefits\ for\ employees:|futsal\ ticket\ benefit\ for\ team\?|futsal\ ticket\ benefits\ for\ team\?|futsal\ ticket\ benefit\ for\ teams\?|futsal\ ticket\ benefits\ for\ teams\?|futsal\ ticket\ benefits\ for\ directors|futsal\ ticket\ benefits\ on\ joining|the\ futsal\ ticket\ benefits\ for\ employees|futsal\ ticket\ benefits\ package\ provided|futsal\ ticket\ benefits\ for\ gig\ workers|futsal\ ticket\ benefits\ program\ on\ site|futsal\ ticket\ benefit\ for\ ferrets|futsal\ ticket\ benefits\ for\ ferrets|futsal\ ticket\ benefit\ administration|futsal\ ticket\ benefits\ administration|futsal\ ticket\ benefit\ provided\ monthly|futsal\ ticket\ benefits\ provided\ monthly|futsal\ ticket\ benefits\ for\ nurses|futsal\ ticket\ benefits\ for\ drivers|futsal\ ticket\ benefit\ for\ all\ nurses|futsal\ ticket\ benefits\ for\ all\ nurses|futsal\ ticket\ benefit\ of\ \$12345|futsal\ ticket\ benefits\ of\ \$12345|futsal\ ticket\ benefit\ worth\ \$12345|futsal\ ticket\ benefits\ worth\ \$12345|futsal\ ticket\ benefit\ up\ to\ \$12345|futsal\ ticket\ benefits\ up\ to\ \$12345|futsal\ ticket\ benefit\ \$12345|futsal\ ticket\ benefits\ \$12345|\$12345\ futsal\ ticket\ benefit|\$12345\ futsal\ ticket\ benefits|up\ to\ \$12345\ futsal\ ticket\ benefit|up\ to\ \$12345\ futsal\ ticket\ benefits)[.!)]?$/.test(x));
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
