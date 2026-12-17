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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:minuet\ ticket\ benefit|minuet\ ticket\ benefit\ program|minuet\ ticket\ provided\ benefit|minuet\ ticket\ allowance\ benefit|minuet\ ticket\ stipend\ benefit|minuet\ ticket\ coverage\ benefit|minuet\ ticket\ perk\ benefit\ program|minuet\ ticket\ access\ benefit\ program|minuet\ ticket\ benefit\ provided|employee\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ program\ provided|minuet\ ticket\ benefits|minuet\ ticket\ benefit\ included|minuet\ ticket\ benefit\ package|includes\ minuet\ ticket\ benefit|free\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\-program|minuet\-ticket\ benefit\-program|minuet\ ticket\ benefit\ plan|minuet\ ticket\ benefit\ offered|minuet\ ticket\ benefits\ program|minuet\ ticket\-benefit|minuet\-ticket\ benefit|minuet\-ticket\-benefit|minuet\ ticket\-benefit\ program|minuet\ ticket\ benefits\ package|employee\ minuet\ ticket\ benefits|minuet\ ticket\ benefits\ included|minuet\-ticket\ benefits|minuet\ ticket\ benefits\ plan|minuet\ ticket\ benefits\ offered|includes\ minuet\ ticket\ benefits|free\ minuet\ ticket\ benefits|a\ minuet\ ticket\ benefit|the\ minuet\ ticket\ benefit|\(minuet\ ticket\ benefit\)|minuet\ ticket\ benefit\?|minuet\ ticket\ benefit:|minuet\ ticket\ benefits\ program\ provided|minuet–ticket\ benefit|a\ minuet\ ticket\ benefits|the\ minuet\ ticket\ benefits|free\ minuet\ ticket\ benefits\ program|includes\ minuet\ ticket\ benefit\ program|free\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ available|minuet\ ticket\ benefits\ available|employee\ minuet\ ticket\ benefits\ program|our\ minuet\ ticket\ benefit|with\ minuet\ ticket\ benefit|minuet\ ticket–benefit|minuet\ ticket\ benefit\ for\ employees|minuet\ ticket\ benefits\ for\ employees|minuet\ ticket\ benefit\ for\ all\ employees|minuet\ ticket\ benefits\ for\ all\ employees|minuet\ ticket\ benefit\ for\ staff|minuet\ ticket\ benefits\ for\ staff|minuet\ ticket\ benefit\ for\ all\ staff|minuet\ ticket\ benefits\ for\ all\ staff|minuet—ticket\ benefit|minuet\ ticket—benefit|minuet—ticket\ benefits|minuet\ ticket—benefits|minuet–ticket\ benefits|minuet\ ticket–benefits|minuet\ ticket\-benefits|minuet\-ticket\-benefits|minuet\ ticket\-benefits\ program|minuet\-ticket\ benefits\ program|minuet\-ticket\ benefit\ program|minuet\-ticket\ benefit\ plan|minuet\-ticket\ benefits\ plan|minuet\ ticket\ benefit\ programs|minuet\ ticket\ benefits\ programs|minuet\ ticket\ benefits\-program|minuet–ticket\ benefit\ program|minuet—ticket\ benefit\ program|a\ minuet\ ticket\ benefit\ program|the\ minuet\ ticket\ benefit\ program|a\ minuet\ ticket\ benefits\ program|minuet–ticket–benefit|minuet–ticket–benefits|minuet—ticket—benefit|minuet\ ticket\ benefit\ for\ team|minuet\ ticket\ benefits\ for\ team|minuet\ ticket\ benefit\ for\ the\ team|minuet\ ticket\ benefits\ for\ the\ team|including\ minuet\ ticket\ benefit|including\ minuet\ ticket\ benefits|includes\ a\ minuet\ ticket\ benefit|includes\ the\ minuet\ ticket\ benefit|including\ a\ minuet\ ticket\ benefit|including\ the\ minuet\ ticket\ benefit|your\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ packages|minuet\ ticket\ benefit\ plans|minuet\ ticket\ benefits\ packages|minuet\ ticket\ benefits\ plans|minuet\ ticket\ benefit\ for\ everyone|minuet\ ticket\ benefits\ for\ everyone|minuet\ ticket\ benefit\ for\ members|minuet\ ticket\ benefit\ for\ workers|minuet—ticket—benefits|minuet\ ticket\ benefit\ for\ team\ members|minuet\ ticket\ benefits\ for\ team\ members|minuet\ ticket\ benefit\ for\ colleagues|minuet\ ticket\ benefits\ for\ colleagues|minuet\ ticket\ benefit\ for\ teammates|minuet\ ticket\ benefits\ for\ teammates|minuet\ ticket\ benefits\ for\ workers|minuet\ ticket\ benefit\ for\ all\ workers|minuet\ ticket\ benefit\ for\ personnel|minuet\ ticket\ benefits\ for\ personnel|minuet\ ticket\ benefits\ for\ all\ workers|minuet\ ticket\ benefit\ for\ all\ colleagues|minuet\ ticket\ benefit\ for\ all\ teammates|minuet\ ticket\ benefits\ for\ all\ teammates|minuet\ ticket\ benefit\ for\ all\ personnel|minuet\ ticket\ benefits\ for\ all\ personnel|minuet\ ticket\ benefits\ for\ all\ members|minuet\ ticket\ benefit\ for\ all\ members|minuet\ ticket\ benefit\ program\ for\ employees|minuet\ ticket\ benefits\ program\ for\ employees|minuet\ ticket\ benefit\ plan\ for\ staff|minuet\ ticket\ benefits\ plan\ for\ staff|minuet\ ticket\ benefit\ program\ for\ staff|minuet\ ticket\ benefit\ plan\ for\ employees|minuet\ ticket\ benefits\ program\ for\ staff|minuet\ ticket\ benefits\ plan\ for\ employees|minuet\ ticket\ benefit\ for\ our\ staff|minuet\ ticket\ benefits\ for\ our\ staff|minuet\ ticket\ benefit\ for\ our\ team|minuet\ ticket\ benefits\ for\ our\ team|minuet\ ticket\ benefit\ for\ our\ employees|employee\ minuet\ ticket\ benefit\ program|employee\ minuet\ ticket\ benefit\ plan|employees\ minuet\ ticket\ benefit\ program|staff\ minuet\ ticket\ benefit\ program|monthly\ minuet\ ticket\ benefit|monthly\ minuet\ ticket\ benefits|monthly\ minuet\ ticket\ benefit\ program|monthly\ minuet\ ticket\ benefits\ program|monthly\ minuet\ ticket\ benefit\ plan|monthly\ minuet\ ticket\ benefits\ plan|free\ minuet\ ticket\ benefit\ plan|free\ minuet\ ticket\ benefits\ plan|minuet\ ticket\ benefit\ plan\ provided|minuet\ ticket\ benefits\ plan\ provided|minuet\ ticket\ benefit\ package\ provided|our\ minuet\ ticket\ benefits|minuet\-ticket\ benefit\ for\ staff|minuet\-ticket\ benefits\ for\ staff|minuet\-ticket\ benefit\ for\ employees|minuet\-ticket\ benefit\ for\ team|minuet\-ticket\ benefit\ for\ all\ employees|minuet\-ticket\ benefit\ for\ all\ staff|minuet\ ticket\ benefit\ for\ contractors|minuet\ ticket\ benefits\ for\ contractors|minuet\ ticket\ benefit\ scheme|minuet\ ticket\ benefits\ scheme|a\ minuet\-ticket\-benefit|a\ minuet\-ticket\ benefit|a\ minuet\ ticket\-benefit|the\ minuet\-ticket\-benefit|the\ minuet\-ticket\ benefits|the\ minuet\ ticket\-benefits|the\ minuet\-ticket\-benefits|minuet\-ticket\ benefits\ programs|minuet\-ticket\-benefits\ programs|minuet\ ticket\-benefits\ programs|annual\ minuet\ ticket\ benefit|annual\ minuet\ ticket\ benefits|annual\ minuet\ ticket\ benefit\ program|annual\ minuet\ ticket\ benefit\ plan|minuet\ ticket\ benefit\ for\ interns|minuet\ ticket\ benefits\ for\ interns|minuet\ ticket\ benefit\ program\ for\ interns|generous\ minuet\ ticket\ benefit|generous\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ for\ you|minuet\ ticket\ benefits\ for\ you|with\ a\ minuet\ ticket\ benefit|with\ a\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ program\ for\ team|minuet\ ticket\ benefits\ program\ for\ team|minuet\ ticket\ benefit\ plan\ for\ team|minuet\ ticket\ benefits\ plan\ for\ team|minuet\ ticket\ benefit\ program\ for\ the\ team|minuet\ ticket\ benefit\ plan\ for\ the\ team|minuet\ ticket\ benefit\ program\ for\ our\ team|minuet\ ticket\ benefit\ plan\ for\ our\ team|minuet\ ticket\ benefit\ package\ for\ team|minuet\ ticket\ benefits\ package\ for\ team|minuet\ ticket\ benefit\ programs\ for\ team|minuet\ ticket\ benefit\ plans\ for\ team|minuet\ ticket\ benefit\ for\ new\ hires|minuet\ ticket\ benefits\ for\ new\ hires|minuet\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ minuet\ ticket\ benefit|quarterly\ minuet\ ticket\ benefits|quarterly\ minuet\ ticket\ benefit\ program|quarterly\ minuet\ ticket\ benefit\ plan|minuet\ tickets\ benefit|minuet\ tickets\ benefits|minuet\ ticket\ benefit\ monthly|minuet\ ticket\ benefits\ monthly|wellness\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\.\.\.|minuet\ ticket\ benefit\ program\ for\ all\ employees|minuet\ ticket\ benefit\ plan\ for\ all\ staff|minuet\ ticket\ benefit\ package\ for\ employees|minuet\ ticket\ benefit\ program\ for\ contractors|minuet\ ticket\ benefit\ scheme\ for\ employees|minuet\ ticket\ benefit\ for\ all\ team\ members|minuet\ ticket\ benefit\ available\ for\ employees|minuet\ ticket\ benefit\ included\ for\ staff|minuet\ ticket\ benefit\ stipend|minuet\ ticket\ benefit\ of\ \$100|minuet\ ticket\ benefits\ program\ for\ all\ employees|minuet\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ minuet\ ticket\ benefit|free\ monthly\ minuet\ ticket\ benefits|monthly\ free\ minuet\ ticket\ benefit|free\ weekly\ minuet\ ticket\ benefit|free\ annual\ minuet\ ticket\ benefit|free\ quarterly\ minuet\ ticket\ benefit|weekly\ minuet\ ticket\ benefit|weekly\ minuet\ ticket\ benefits|daily\ minuet\ ticket\ benefit|daily\ minuet\ ticket\ benefits|generous\ minuet\ ticket\ benefit\ program|generous\ minuet\ ticket\ benefits\ program|generous\ minuet\ ticket\ benefit\ plan|generous\ minuet\ ticket\ benefit\ package|monthly\ minuet\ ticket\ benefit\ package|monthly\ minuet\ ticket\ benefits\ package|annual\ minuet\ ticket\ benefit\ package|quarterly\ minuet\ ticket\ benefit\ package|weekly\ minuet\ ticket\ benefit\ package|monthly\ minuet\ ticket\ stipend\ benefit|minuet\ ticket\ benefit\ entitlement|minuet\ ticket\ benefits\ entitlement|minuet\ ticket\ benefit\ offer|minuet\ ticket\ benefits\ offer|minuet\ ticket\ benefit\ perk|minuet\ ticket\ benefits\ perk|minuet\ ticket\ benefit\ available\ for\ staff|minuet\ ticket\ benefit\ \(included\)|minuet\ ticket\ benefits\ \(included\)|free\ minuet\ ticket\ benefit\ for\ staff|free\ minuet\ ticket\ benefits\ for\ staff|free\ minuet\ ticket\ benefit\ for\ employees|free\ minuet\ ticket\ benefits\ for\ employees|free\ minuet\ ticket\ benefit\ for\ team|free\ minuet\ ticket\ benefit\ for\ all\ staff|free\ minuet\ ticket\ benefit\ for\ our\ staff|free\ minuet\ ticket\ benefit\ for\ our\ team|our\ minuet\ ticket\ benefit\ program|our\ minuet\ ticket\ benefits\ program|our\ minuet\ ticket\ benefit\ plan|our\ minuet\ ticket\ benefits\ plan|our\ minuet\ ticket\ benefit\ package|our\ minuet\ ticket\ benefits\ package|your\ minuet\ ticket\ benefit\ program|your\ minuet\ ticket\ benefit\ plan|minuet\ ticket\ benefit\ for\ remote\ staff|minuet\ ticket\ benefits\ for\ remote\ staff|minuet\ ticket\ benefit\ for\ remote\ employees|minuet\ ticket\ benefits\ for\ remote\ employees|minuet\ ticket\ benefit\ for\ remote\ team|minuet\ ticket\ benefit\ for\ remote\ workers|minuet\ ticket\ benefit\ for\ remote\ team\ members|remote\ minuet\ ticket\ benefit|remote\ minuet\ ticket\ benefits|remote\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ for\ hybrid\ staff|minuet\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ for\ on\-site\ staff|staff\ minuet\ ticket\ benefit|staff\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ schemes|minuet\ ticket\ benefits\ schemes|minuet\ ticket\ benefit\ of\ \$50|minuet\ ticket\ benefits\ of\ \$50|minuet\ ticket\ benefit\ of\ \$25|minuet\ ticket\ benefit\ of\ \$200|monthly\ free\ minuet\ ticket\ benefits|free\ monthly\ minuet\ ticket\ benefit\ program|with\ minuet\ ticket\ benefits|with\ the\ minuet\ ticket\ benefit|with\ the\ minuet\ ticket\ benefits|our\ minuet\ ticket\ benefit\ for\ staff|our\ minuet\ ticket\ benefits\ for\ staff|our\ minuet\ ticket\ benefit\ for\ employees|our\ minuet\ ticket\ benefit\ for\ team|your\ minuet\ ticket\ benefit\ for\ staff|minuet\ ticket\ benefits\ provided|minuet\ ticket\ benefit\ provided\ for\ staff|weekly\ minuet\ ticket\ benefit\ program|weekly\ minuet\ ticket\ benefits\ program|weekly\ minuet\ ticket\ benefit\ plan|daily\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ for\ part\-timers|minuet\ ticket\ benefits\ for\ part\-timers|minuet\ ticket\ benefit\ for\ part\-time\ staff|minuet\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ minuet\ ticket\ benefit|complimentary\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ for\ vendors|minuet\ ticket\ benefits\ for\ vendors|minuet\ ticket\ benefit\ onsite|minuet\ ticket\ benefits\ onsite|minuet\ ticket\ benefit\ on\-site|minuet\ ticket\ benefit\ for\ seasonal\ staff|minuet\ ticket\ benefits\ for\ seasonal\ staff|minuet\ ticket\ benefit\ for\ temporary\ staff|minuet\ ticket\ benefits\ for\ temporary\ staff|minuet\ ticket\ benefit\ for\ contract\ staff|minuet\ ticket\ benefits\ for\ contract\ staff|minuet\ ticket\ benefits\ for\ on\-site\ staff|minuet\ ticket\ benefits\ for\ on\-site\ employees|minuet\ ticket\ benefits\ for\ hybrid\ staff|minuet\ ticket\ benefits\ for\ hybrid\ employees|minuet\ ticket\ benefit\ for\ hybrid\ team|minuet\ ticket\ benefits\ for\ hybrid\ team|minuet\ ticket\ benefits\ for\ remote\ workers|minuet\ ticket\ benefit\ for\ on\-site\ team|minuet\ ticket\ benefits\ for\ on\-site\ team|minuet\ ticket\ benefit\ for\ on\-site\ workers|minuet\ ticket\ benefits\ for\ on\-site\ workers|minuet\ ticket\ benefit\ included\ for\ everyone|minuet\ ticket\ benefits\ included\ for\ everyone|minuet\ ticket\ benefit\ \(free\)|minuet\ ticket\ benefits\ \(free\)|minuet\ ticket\ benefit\ for\ seasonal\ employees|minuet\ ticket\ benefit\ for\ temporary\ employees|seasonal\ minuet\ ticket\ benefit|temporary\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ for\ seasonal\ workers|minuet\ ticket\ benefits\ for\ seasonal\ workers|minuet\ ticket\ benefit\ for\ contract\ workers|minuet\ ticket\ benefits\ for\ contract\ workers|minuet\ ticket\ benefit\ for\ hybrid\ workers|minuet\ ticket\ benefits\ for\ hybrid\ workers|minuet\ ticket\ benefit\ options|minuet\ ticket\ benefits\ options|minuet\ ticket\ benefit\ option|minuet\ ticket\ benefit\ for\ volunteers|minuet\ ticket\ benefits\ for\ volunteers|minuet\ ticket\ benefits\?|minuet\ ticket\ benefits:|minuet\ ticket\ benefits\.|minuet\ ticket\ benefits!|minuet\ ticket\ benefits\)|minuet\ ticket\ benefit\ included\ for\ all|employees\ minuet\ ticket\ benefit|employees\ minuet\ ticket\ benefits|a\ minuet\ ticket\ benefit\ for\ employees|a\ minuet\ ticket\ benefit\ for\ staff|the\ minuet\ ticket\ benefit\ for\ employees|the\ minuet\ ticket\ benefit\ for\ staff|minuet\ ticket\ benefit\ for\ the\ whole\ team|minuet\ ticket\ benefits\ for\ the\ whole\ team|minuet\ ticket\ benefit\ for\ everybody|minuet\ ticket\ benefits\ for\ everybody|paid\ minuet\ ticket\ benefit|paid\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ reimbursement|minuet\ ticket\ benefits\ reimbursement|minuet\ ticket\ benefit\ for\ new\ staff|minuet\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ minuet\ ticket\ benefit|includes\ generous\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ for\ new\ employees|minuet\ ticket\ benefits\ for\ new\ employees|minuet\ ticket\ benefit\ for\ all|minuet\ ticket\ benefits\ for\ all|minuet\ ticket\ benefit\ for\ the\ staff|minuet\ ticket\ benefits\ for\ the\ staff|minuet\ ticket\ benefit\ for\ the\ employees|minuet\ ticket\ benefits\ for\ the\ employees|minuet\ ticket\ benefit\ for\ people|minuet\ ticket\ benefits\ for\ people|minuet\ ticket\ benefit\ for\ the\ office|minuet\ ticket\ benefits\ for\ the\ office|offers\ minuet\ ticket\ benefit|offers\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ at\ no\ cost|minuet\ ticket\ benefits\ at\ no\ cost|minuet\ ticket\ benefit\ annually|minuet\ ticket\ benefits\ annually|minuet\ ticket\ benefit\ yearly|minuet\ ticket\ benefits\ yearly|minuet\ ticket\ benefit\ for\ staff\ members|minuet\ ticket\ benefits\ for\ staff\ members|minuet\ ticket\ benefit\ of\ \$75|minuet\ ticket\ benefit\ of\ \$150|minuet\ ticket\ benefit\ of\ \$1000|yearly\ minuet\ ticket\ benefit|yearly\ minuet\ ticket\ benefits|we\ offer\ a\ minuet\ ticket\ benefit|we\ offer\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ applies|minuet\ ticket\ benefits\ apply|minuet\ ticket\ benefit\ eligibility|minuet\ ticket\ benefits\ eligibility|minuet\ ticket\ benefit\ for\ freelancers|minuet\ ticket\ benefits\ for\ freelancers|minuet\ ticket\ benefit\ for\ gig\ workers|minuet\ ticket\ benefit\ for\ shift\ workers|minuet\ ticket\ benefit\ for\ night\ staff|minuet\ ticket\ benefit\ for\ weekend\ staff|minuet\ ticket\ benefit\ for\ hourly\ staff|minuet\ ticket\ benefit\ for\ managers|minuet\ ticket\ benefit\ for\ directors|minuet\ ticket\ benefit\ for\ drivers|minuet\ ticket\ benefit\ for\ nurses|minuet\ ticket\ benefit\ for\ trainees|minuet\ ticket\ benefit\ for\ part\-time\ workers|minuet\ ticket\ benefits\ for\ part\-time\ workers|minuet\ ticket\ benefit\ for\ full\-time\ workers|minuet\ ticket\ benefits\ for\ full\-time\ workers|minuet\ ticket\ benefit\ for\ our\ contractors|minuet\ ticket\ benefits\ for\ our\ contractors|minuet\ ticket\ benefit\ of\ \$250|minuet\ ticket\ benefit\ of\ \$300|minuet\ ticket\ benefit\ worth\ \$100|minuet\ ticket\ benefit\ worth\ \$500|minuet\ ticket\ benefit\ up\ to\ \$100|minuet\ ticket\ benefits\ up\ to\ \$100|minuet\ ticket\ benefit\ \(monthly\)|minuet\ ticket\ benefits\ \(monthly\)|minuet\ ticket\ benefit\ \(remote\)|minuet\ ticket\ benefit\ \(for\ employees\)|minuet\ ticket\ benefit\ subsidy|minuet\ ticket\ benefit\ discount|minuet\ ticket\ benefit\ voucher|subsidized\ minuet\ ticket\ benefit|subsidized\ minuet\ ticket\ benefits|company\ minuet\ ticket\ benefit|company\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ –\ program|minuet\ ticket\ benefit\ –\ included|minuet\ ticket\ benefit!!|minuet\ ticket\ benefits!!|minuet\ ticket\ benefit!\?|minuet\ ticket\ benefit\ for\ students|minuet\ ticket\ benefits\ for\ students|minuet\ ticket\ benefit\ for\ learners|minuet\ ticket\ benefits\ for\ learners|minuet\ ticket\ benefit\ for\ pupils|minuet\ ticket\ benefit\ for\ teachers|minuet\ ticket\ benefit\ for\ parents|minuet\ ticket\ benefit\ for\ graduates|minuet\ ticket\ benefit\ for\ alumni|minuet\ ticket\ benefit\ for\ a\ student|student\ minuet\ ticket\ benefit|student\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ credit|minuet\ ticket\ benefits\ credit|minuet\ ticket\ benefit\ credits|minuet\ ticket\ benefit\ worth\ \$250|minuet\ ticket\ benefits\ worth\ \$250|minuet\ ticket\ benefit\ worth\ \$50|minuet\ ticket\ benefit\ worth\ \$200|minuet\ ticket\ benefit\ worth\ \$75|minuet\ ticket\ benefit\ worth\ \$150|minuet\ ticket\ benefit\ of\ \$500|minuet\ ticket\ benefits\ of\ \$500|minuet\ ticket\ benefit\ up\ to\ \$250|minuet\ ticket\ benefits\ up\ to\ \$250|minuet\ ticket\ benefit\ allowance|minuet\ ticket\ benefits\ allowance|minuet\ ticket\ benefit\ cashback|minuet\ ticket\ benefit\ rebate|minuet\ ticket\ benefit\ refund|minuet\ ticket\ benefit\-programs|minuet\ ticket\ benefits\-programs|minuet\ ticket\ benefit\-plans|minuet\ ticket\ benefit\-packages|minuet\ ticket\ benefit–program|minuet\ ticket\ benefit–programs|minuet\ ticket\ benefit–plan|minuet\ ticket\ benefit–plans|minuet\ ticket\ benefit–package|minuet\ ticket\ benefit–packages|minuet\ ticket\ benefits–program|minuet\ ticket\ benefits–programs|minuet\ ticket\ benefit—program|minuet\ ticket\ benefit—programs|minuet\ ticket\ benefit—plan|minuet\ ticket\ benefit—package|minuet\ ticket\ benefit\ \(staff\)|minuet\ ticket\ benefits\ \(staff\)|minuet\ ticket\ benefit\ \(employees\)|minuet\ ticket\ benefit\ \(team\)|minuet\ ticket\ benefit\ \(all\ staff\)|minuet\ ticket\ benefit\ \(everyone\)|minuet\ ticket\ benefit\ \(for\ staff\)|no\ minuet\ ticket\ benefit|no\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ policy|minuet\ ticket\ benefits\ policy|minuet\ ticket\ benefit\ policies|minuet\ ticket\ benefits–plan|minuet\ ticket\ benefits–plans|minuet\ ticket\ benefits–package|minuet\ ticket\ benefits–packages|minuet\ ticket\ benefits—program|minuet\ ticket\ benefits—programs|minuet\ ticket\ benefits—plan|minuet\ ticket\ benefits—plans|minuet\ ticket\ benefits—package|minuet\ ticket\ benefits—packages|minuet\ ticket\ benefit—plans|minuet\ ticket\ benefit—packages|minuet\ ticket\ benefit\-perk|minuet\ ticket\ benefit\-perks|minuet\ ticket\ benefits\-perk|minuet\ ticket\ benefit\-scheme|minuet\ ticket\ benefit\-schemes|minuet\ ticket\ benefit\-option|minuet\ ticket\ benefit\-options|minuet\ ticket\ benefit\-policy|minuet\ ticket\ benefit\-policies|minuet\ ticket\ benefit\-entitlement|minuet\ ticket\ benefit\-reimbursement|minuet\ ticket\ benefit\-stipend|minuet\ ticket\ benefit\-allowance|a\ minuet\ ticket\ benefit\ plan|a\ minuet\ ticket\ benefit\ plans|a\ minuet\ ticket\ benefit\ package|a\ minuet\ ticket\ benefit\ packages|a\ minuet\ ticket\ benefits\ plan|a\ minuet\ ticket\ benefits\ package|a\ minuet\ ticket\ benefit\ perk|a\ minuet\ ticket\ benefit\ scheme|a\ minuet\ ticket\ benefit\ policy|the\ minuet\ ticket\ benefit\ plan|the\ minuet\ ticket\ benefit\ package|the\ minuet\ ticket\ benefits\ plan|the\ minuet\ ticket\ benefits\ package|the\ minuet\ ticket\ benefit\ perk|the\ minuet\ ticket\ benefit\ scheme|minuet\ ticket\ benefit\ today|minuet\ ticket\ benefits\ today|minuet\ ticket\ benefit\ now|minuet\ ticket\ benefits\ now|minuet\ ticket\ benefit\ plan\ today|minuet\ ticket\ benefit\ program\ today|minuet\ ticket\ benefit\ of\ \$400|minuet\ ticket\ benefits\ of\ \$400|minuet\ ticket\ benefit\ worth\ \$400|minuet\ ticket\ benefits\ worth\ \$400|minuet\ ticket\ benefit\ up\ to\ \$400|minuet\ ticket\ benefits\ up\ to\ \$400|minuet\ ticket\ benefit\ of\ \$600|minuet\ ticket\ benefits\ of\ \$600|minuet\ ticket\ benefit\ worth\ \$600|minuet\ ticket\ benefits\ worth\ \$600|minuet\ ticket\ benefit\ up\ to\ \$600|minuet\ ticket\ benefits\ up\ to\ \$600|minuet\ ticket\ benefit\ of\ \$800|minuet\ ticket\ benefits\ of\ \$800|minuet\ ticket\ benefit\ worth\ \$800|minuet\ ticket\ benefits\ worth\ \$800|minuet\ ticket\ benefit\ up\ to\ \$800|minuet\ ticket\ benefits\ up\ to\ \$800|minuet\ ticket\ benefit\ for\ dads|minuet\ ticket\ benefits\ for\ dads|minuet\ ticket\ benefit\ for\ fathers|minuet\ ticket\ benefits\ for\ fathers|minuet\ ticket\ benefits\ for\ parents|minuet\ ticket\ benefit\ for\ crew|minuet\ ticket\ benefits\ for\ crew|minuet\ ticket\ benefit\ for\ aides|minuet\ ticket\ benefits\ for\ aides|minuet\ ticket\ benefit\ for\ temps|minuet\ ticket\ benefits\ for\ temps|minuet\ ticket\ benefit\ for\ helpers|minuet\ ticket\ benefits\ for\ helpers|minuet\ ticket\ benefit\ for\ apprentices|minuet\ ticket\ benefits\ for\ apprentices|minuet\ ticket\ benefit\ for\ applicants|minuet\ ticket\ benefits\ for\ applicants|minuet\ ticket\ benefit\ for\ candidates|minuet\ ticket\ benefits\ for\ candidates|minuet\ ticket\ benefit\ for\ executives|minuet\ ticket\ benefits\ for\ executives|minuet\ ticket\ benefit\ bonus|minuet\ ticket\ benefits\ bonus|minuet\ ticket\ benefit\ grant|minuet\ ticket\ benefits\ grant|minuet\ ticket\ benefit\ points|minuet\ ticket\ benefits\ points|minuet\ ticket\ benefit\ reward|minuet\ ticket\ benefits\ reward|minuet\ ticket\ benefit\ coverage|minuet\ ticket\ benefits\ coverage|minuet\ ticket\ benefit\ fund|minuet\ ticket\ benefits\ fund|minuet\ ticket\ benefit\ support|minuet\ ticket\ benefits\ support|additional\ minuet\ ticket\ benefit|additional\ minuet\ ticket\ benefits|extra\ minuet\ ticket\ benefit|extra\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ \$400|minuet\ ticket\ benefits\ \$400|minuet\ ticket\ benefit\ \$600|minuet\ ticket\ benefits\ \$600|minuet\ ticket\ benefit\ \$800|minuet\ ticket\ benefits\ \$800|minuet\ ticket\ benefit\ \$900|minuet\ ticket\ benefits\ \$900|minuet\ ticket\ benefit\ of\ \$900|minuet\ ticket\ benefits\ of\ \$900|minuet\ ticket\ benefit\ worth\ \$900|minuet\ ticket\ benefits\ worth\ \$900|minuet\ ticket\ benefit\ up\ to\ \$900|minuet\ ticket\ benefits\ up\ to\ \$900|minuet\ ticket\ benefit\ for\ moms|minuet\ ticket\ benefits\ for\ moms|minuet\ ticket\ benefit\ for\ mothers|minuet\ ticket\ benefits\ for\ mothers|minuet\ ticket\ benefit\ for\ kids|minuet\ ticket\ benefits\ for\ kids|minuet\ ticket\ benefit\ for\ children|minuet\ ticket\ benefits\ for\ children|minuet\ ticket\ benefit\ for\ seniors|minuet\ ticket\ benefits\ for\ seniors|minuet\ ticket\ benefit\ for\ retirees|minuet\ ticket\ benefits\ for\ retirees|minuet\ ticket\ benefit\ for\ veterans|minuet\ ticket\ benefits\ for\ veterans|minuet\ ticket\ benefit\ for\ spouses|minuet\ ticket\ benefits\ for\ spouses|minuet\ ticket\ benefit\ for\ partners|minuet\ ticket\ benefits\ for\ partners|minuet\ ticket\ benefit\ for\ families|minuet\ ticket\ benefits\ for\ families|minuet\ ticket\ benefit\ for\ dependents|minuet\ ticket\ benefits\ for\ dependents|minuet\ ticket\ benefit\ card|minuet\ ticket\ benefits\ card|minuet\ ticket\ benefit\ pass|minuet\ ticket\ benefits\ pass|minuet\ ticket\ benefit\ access|minuet\ ticket\ benefits\ access|minuet\ ticket\ benefit\ entry|minuet\ ticket\ benefits\ entry|minuet\ ticket\ benefit\ \$1000|minuet\ ticket\ benefits\ \$1000|minuet\ ticket\ benefit\ worth\ \$1000|minuet\ ticket\ benefits\ worth\ \$1000|minuet\ ticket\ benefit\ up\ to\ \$1000|minuet\ ticket\ benefits\ up\ to\ \$1000|minuet\ ticket\ benefit\ \$125|minuet\ ticket\ benefits\ \$125|minuet\ ticket\ benefit\ \$175|minuet\ ticket\ benefits\ \$175|minuet\ ticket\ benefit\ for\ grandparents|minuet\ ticket\ benefits\ for\ grandparents|minuet\ ticket\ benefit\ for\ toddlers|minuet\ ticket\ benefits\ for\ toddlers|minuet\ ticket\ benefit\ for\ infants|minuet\ ticket\ benefits\ for\ infants|minuet\ ticket\ benefit\ for\ babies|minuet\ ticket\ benefits\ for\ babies|minuet\ ticket\ benefit\ for\ teens|minuet\ ticket\ benefits\ for\ teens|minuet\ ticket\ benefit\ for\ teenagers|minuet\ ticket\ benefits\ for\ teenagers|minuet\ ticket\ benefit\ for\ adults|minuet\ ticket\ benefits\ for\ adults|minuet\ ticket\ benefit\ for\ women|minuet\ ticket\ benefits\ for\ women|minuet\ ticket\ benefit\ for\ men|minuet\ ticket\ benefits\ for\ men|minuet\ ticket\ benefit\ for\ girls|minuet\ ticket\ benefits\ for\ girls|minuet\ ticket\ benefit\ for\ boys|minuet\ ticket\ benefits\ for\ boys|minuet\ ticket\ benefit\ ticket|minuet\ ticket\ benefits\ ticket|minuet\ ticket\ benefits\ voucher|minuet\ ticket\ benefit\ membership|minuet\ ticket\ benefits\ membership|minuet\ ticket\ benefit\ subscription|minuet\ ticket\ benefits\ subscription|minuet\ ticket\ benefit\ \$1500|minuet\ ticket\ benefits\ \$1500|minuet\ ticket\ benefit\ worth\ \$1500|minuet\ ticket\ benefits\ worth\ \$1500|minuet\ ticket\ benefit\ up\ to\ \$1500|minuet\ ticket\ benefits\ up\ to\ \$1500|minuet\ ticket\ benefit\ \$225|minuet\ ticket\ benefits\ \$225|minuet\ ticket\ benefit\ \$275|minuet\ ticket\ benefits\ \$275|minuet\ ticket\ benefit\ is\ included|minuet\ ticket\ benefits\ are\ included|minuet\ ticket\ benefit\ is\ provided|minuet\ ticket\ benefits\ are\ provided|minuet\ ticket\ benefit\ \-\ included|minuet\ ticket\ benefits\ \-\ included|minuet\ ticket\ benefit\ \-\ provided|minuet\ ticket\ benefits\ \-\ provided|a\ monthly\ minuet\ ticket\ benefit|a\ monthly\ minuet\ ticket\ benefits|the\ monthly\ minuet\ ticket\ benefit|minuet\ ticket\ benefit\ per\ month|minuet\ ticket\ benefits\ per\ month|minuet\ ticket\ benefit\ per\ year|minuet\ ticket\ benefits\ per\ year|minuet\ ticket\ benefit\ \(worth\ \$100\)|minuet\ ticket\ benefits\ \(worth\ \$100\)|minuet\ ticket\ benefit\ \&\ more|minuet\ ticket\ benefits\ \&\ more|minuet\ ticket\ benefit\ from\ day\ one|minuet\ ticket\ benefits\ from\ day\ one|minuet\ ticket\ benefit\ for\ every\ employee|minuet\ ticket\ benefits\ for\ every\ employee|minuet\ ticket\ benefit\ for\ each\ employee|minuet\ ticket\ benefits\ for\ each\ employee|minuet\ ticket\ benefit\ for\ every\ worker|minuet\ ticket\ benefits\ for\ every\ worker|minuet\ ticket\ benefit\ for\ each\ worker|minuet\ ticket\ benefits\ for\ each\ worker|minuet\ ticket\ benefit\ for\ employee|minuet\ ticket\ benefits\ for\ employee|minuet\ ticket\ benefit\ for\ worker|minuet\ ticket\ benefits\ for\ worker|minuet\ ticket\ benefit\ for\ all\ the\ staff|minuet\ ticket\ benefits\ for\ all\ the\ staff|minuet\ ticket\ benefit\ for\ all\ the\ employees|minuet\ ticket\ benefits\ for\ all\ the\ employees|minuet\ ticket\ benefit\ perks|minuet\ ticket\ benefits\ perks|minuet\ ticket\ benefit\ weekly|minuet\ ticket\ benefits\ weekly|minuet\ ticket\ benefit\ \$700|minuet\ ticket\ benefits\ \$700|minuet\ ticket\ benefit\ \$500|minuet\ ticket\ benefits\ \$500|minuet\ ticket\ benefit\ worth\ \$950|minuet\ ticket\ benefits\ worth\ \$950|minuet\ ticket\ benefit\ worth\ \$700|minuet\ ticket\ benefits\ worth\ \$700|minuet\ ticket\ benefit\ up\ to\ \$700|minuet\ ticket\ benefits\ up\ to\ \$700|minuet\ ticket\ benefit\ for\ sons|minuet\ ticket\ benefits\ for\ sons|minuet\ ticket\ benefit\ for\ daughters|minuet\ ticket\ benefits\ for\ daughters|minuet\ ticket\ benefit\ for\ siblings|minuet\ ticket\ benefits\ for\ siblings|minuet\ ticket\ benefit\ for\ brothers|minuet\ ticket\ benefits\ for\ brothers|minuet\ ticket\ benefit\ for\ sisters|minuet\ ticket\ benefits\ for\ sisters|minuet\ ticket\ benefit\ for\ husbands|minuet\ ticket\ benefits\ for\ husbands|minuet\ ticket\ benefit\ for\ wives|minuet\ ticket\ benefits\ for\ wives|minuet\ ticket\ benefit\ for\ grandchildren|minuet\ ticket\ benefits\ for\ grandchildren|minuet\ ticket\ benefit\ for\ nieces|minuet\ ticket\ benefits\ for\ nieces|minuet\ ticket\ benefit\ for\ nephews|minuet\ ticket\ benefits\ for\ nephews|minuet\ ticket\ benefit\ for\ uncles|minuet\ ticket\ benefits\ for\ uncles|minuet\ ticket\ benefit\ for\ aunts|minuet\ ticket\ benefits\ for\ aunts|minuet\ ticket\ benefit\ for\ cousins|minuet\ ticket\ benefits\ for\ cousins|minuet\ ticket\ benefit\ wallet|minuet\ ticket\ benefits\ wallet|minuet\ ticket\ benefit\ gift|minuet\ ticket\ benefits\ gift|minuet\ ticket\ benefit\ coupon|minuet\ ticket\ benefits\ coupon|minuet\ ticket\ benefit\ deal|minuet\ ticket\ benefits\ deal|minuet\ ticket\ benefit\ credit\ card|minuet\ ticket\ benefits\ credit\ card|minuet\ ticket\ benefit\ gift\ card|minuet\ ticket\ benefits\ gift\ card|minuet\ ticket\ benefit\ \$2000|minuet\ ticket\ benefits\ \$2000|minuet\ ticket\ benefit\ worth\ \$2000|minuet\ ticket\ benefits\ worth\ \$2000|minuet\ ticket\ benefit\ up\ to\ \$2000|minuet\ ticket\ benefits\ up\ to\ \$2000|minuet\ ticket\ benefit\ \$325|minuet\ ticket\ benefits\ \$325|minuet\ ticket\ benefit\ \$375|minuet\ ticket\ benefits\ \$375|minuet\ ticket\ benefit…|minuet\ ticket\ benefits…|minuet\ ticket\ benefit\ …|minuet\ ticket\ benefits\ …|minuet\ ticket\ benefit\-|minuet\ ticket\ benefits\-|minuet\ ticket\ benefit\ \-|minuet\ ticket\ benefits\ \-|minuet\ ticket\ benefit–|minuet\ ticket\ benefits–|minuet\ ticket\ benefit—|minuet\ ticket\ benefits—|minuet\ ticket\ benefit\ wallet\ for\ employees|minuet\ ticket\ benefits\ wallet\ for\ employees|minuet\ ticket\ benefit\ wallet\ for\ staff|minuet\ ticket\ benefits\ wallet\ for\ staff|minuet\ ticket\ benefit\ for\ in\-laws|minuet\ ticket\ benefits\ for\ in\-laws|minuet\ ticket\ benefit\ for\ stepchildren|minuet\ ticket\ benefits\ for\ stepchildren|minuet\ ticket\ benefit\ for\ stepkids|minuet\ ticket\ benefits\ for\ stepkids|minuet\ ticket\ benefit\ for\ foster\ children|minuet\ ticket\ benefits\ for\ foster\ children|minuet\ ticket\ benefit\ for\ adopted\ children|minuet\ ticket\ benefits\ for\ adopted\ children|minuet\ ticket\ benefit\ for\ godchildren|minuet\ ticket\ benefits\ for\ godchildren|minuet\ ticket\ benefit\ for\ grandsons|minuet\ ticket\ benefits\ for\ grandsons|minuet\ ticket\ benefit\ for\ granddaughters|minuet\ ticket\ benefits\ for\ granddaughters|minuet\ ticket\ benefit\ for\ great\-grandchildren|minuet\ ticket\ benefits\ for\ great\-grandchildren|minuet\ ticket\ benefit\ for\ parents\-in\-law|minuet\ ticket\ benefits\ for\ parents\-in\-law|minuet\ ticket\ benefit\ for\ mothers\-in\-law|minuet\ ticket\ benefits\ for\ mothers\-in\-law|minuet\ ticket\ benefit\ for\ fathers\-in\-law|minuet\ ticket\ benefits\ for\ fathers\-in\-law|minuet\ ticket\ benefit\ for\ sisters\-in\-law|minuet\ ticket\ benefits\ for\ sisters\-in\-law|minuet\ ticket\ benefit\ for\ brothers\-in\-law|minuet\ ticket\ benefits\ for\ brothers\-in\-law|minuet\ ticket\ benefit\ check|minuet\ ticket\ benefits\ check|minuet\ ticket\ benefit\ payout|minuet\ ticket\ benefits\ payout|minuet\ ticket\ benefit\ app|minuet\ ticket\ benefits\ app|minuet\ ticket\ benefit\ portal|minuet\ ticket\ benefits\ portal|minuet\ ticket\ benefit\ account|minuet\ ticket\ benefits\ account|minuet\ ticket\ benefit\ balance|minuet\ ticket\ benefits\ balance|minuet\ ticket\ benefit\ \$2500|minuet\ ticket\ benefits\ \$2500|minuet\ ticket\ benefit\ worth\ \$2500|minuet\ ticket\ benefits\ worth\ \$2500|minuet\ ticket\ benefit\ up\ to\ \$2500|minuet\ ticket\ benefits\ up\ to\ \$2500|minuet\ ticket\ benefit\ \$100|minuet\ ticket\ benefits\ \$100|minuet\ ticket\ benefit\ \$425|minuet\ ticket\ benefits\ \$425|minuet\ ticket\ benefit\ \$475|minuet\ ticket\ benefits\ \$475|minuet\ ticket\ benefit\ each\ month|minuet\ ticket\ benefits\ each\ month|minuet\ ticket\ benefit\ every\ month|minuet\ ticket\ benefits\ every\ month|minuet\ ticket\ benefit\ each\ year|minuet\ ticket\ benefits\ each\ year|minuet\ ticket\ benefit\ every\ year|minuet\ ticket\ benefits\ every\ year|minuet\ ticket\ benefit\ each\ week|minuet\ ticket\ benefits\ each\ week|minuet\ ticket\ benefit\ every\ week|minuet\ ticket\ benefits\ every\ week|minuet\ ticket\ benefit\ each\ day|minuet\ ticket\ benefits\ each\ day|minuet\ ticket\ benefit\ every\ day|minuet\ ticket\ benefits\ every\ day|minuet\ ticket\ benefit\ per\ week|minuet\ ticket\ benefits\ per\ week|minuet\ ticket\ benefit\ per\ day|minuet\ ticket\ benefits\ per\ day|minuet\ ticket\ benefit;|minuet\ ticket\ benefits;|minuet\ ticket\ benefit,|minuet\ ticket\ benefits,|minuet\ ticket\ benefit\ check\ for\ employees|minuet\ ticket\ benefits\ check\ for\ employees|minuet\ ticket\ benefit\ account\ for\ staff|minuet\ ticket\ benefits\ account\ for\ staff|free\ minuet\ ticket\ benefits\ for\ all\ staff|free\ minuet\ ticket\ benefit\ for\ all\ employees|free\ minuet\ ticket\ benefits\ for\ all\ employees|free\ minuet\ ticket\ benefits\ for\ team|free\ minuet\ ticket\ benefit\ for\ volunteers|free\ minuet\ ticket\ benefits\ for\ volunteers|free\ minuet\ ticket\ benefit\ for\ workers|free\ minuet\ ticket\ benefits\ for\ workers|free\ minuet\ ticket\ benefit\ for\ everyone|free\ minuet\ ticket\ benefits\ for\ everyone|free\ minuet\ ticket\ benefit\ for\ team\ members|free\ minuet\ ticket\ benefits\ for\ team\ members|free\ minuet\ ticket\ benefit\ for\ colleagues|free\ minuet\ ticket\ benefits\ for\ colleagues|includes\ minuet\ ticket\ benefit\ for\ staff|includes\ minuet\ ticket\ benefits\ for\ staff|includes\ minuet\ ticket\ benefit\ for\ employees|includes\ minuet\ ticket\ benefits\ for\ employees|includes\ minuet\ ticket\ benefit\ for\ all\ staff|includes\ minuet\ ticket\ benefits\ for\ all\ staff|includes\ minuet\ ticket\ benefit\ for\ all\ employees|includes\ minuet\ ticket\ benefits\ for\ all\ employees|includes\ minuet\ ticket\ benefit\ for\ team|includes\ minuet\ ticket\ benefits\ for\ team|includes\ minuet\ ticket\ benefit\ for\ volunteers|includes\ minuet\ ticket\ benefits\ for\ volunteers|includes\ minuet\ ticket\ benefit\ for\ workers|includes\ minuet\ ticket\ benefits\ for\ workers|includes\ minuet\ ticket\ benefit\ for\ everyone|includes\ minuet\ ticket\ benefits\ for\ everyone|includes\ minuet\ ticket\ benefit\ for\ team\ members|includes\ minuet\ ticket\ benefits\ for\ team\ members|includes\ minuet\ ticket\ benefit\ for\ colleagues|includes\ minuet\ ticket\ benefits\ for\ colleagues|with\ minuet\ ticket\ benefit\ for\ staff|with\ minuet\ ticket\ benefits\ for\ staff|with\ minuet\ ticket\ benefit\ for\ employees|with\ minuet\ ticket\ benefits\ for\ employees|with\ minuet\ ticket\ benefit\ for\ all\ staff|with\ minuet\ ticket\ benefits\ for\ all\ staff|with\ minuet\ ticket\ benefit\ for\ all\ employees|with\ minuet\ ticket\ benefits\ for\ all\ employees|with\ minuet\ ticket\ benefit\ for\ team|with\ minuet\ ticket\ benefits\ for\ team|with\ minuet\ ticket\ benefit\ for\ volunteers|with\ minuet\ ticket\ benefits\ for\ volunteers|with\ minuet\ ticket\ benefit\ for\ workers|with\ minuet\ ticket\ benefits\ for\ workers|with\ minuet\ ticket\ benefit\ for\ everyone|with\ minuet\ ticket\ benefits\ for\ everyone|with\ minuet\ ticket\ benefit\ for\ team\ members|with\ minuet\ ticket\ benefits\ for\ team\ members|with\ minuet\ ticket\ benefit\ for\ colleagues|with\ minuet\ ticket\ benefits\ for\ colleagues|our\ minuet\ ticket\ benefits\ for\ employees|our\ minuet\ ticket\ benefit\ for\ all\ staff|our\ minuet\ ticket\ benefits\ for\ all\ staff|our\ minuet\ ticket\ benefit\ for\ all\ employees|our\ minuet\ ticket\ benefits\ for\ all\ employees|our\ minuet\ ticket\ benefits\ for\ team|our\ minuet\ ticket\ benefit\ for\ volunteers|our\ minuet\ ticket\ benefits\ for\ volunteers|our\ minuet\ ticket\ benefit\ for\ workers|our\ minuet\ ticket\ benefits\ for\ workers|our\ minuet\ ticket\ benefit\ for\ everyone|our\ minuet\ ticket\ benefits\ for\ everyone|our\ minuet\ ticket\ benefit\ for\ team\ members|our\ minuet\ ticket\ benefits\ for\ team\ members|our\ minuet\ ticket\ benefit\ for\ colleagues|our\ minuet\ ticket\ benefits\ for\ colleagues|your\ minuet\ ticket\ benefits\ for\ staff|your\ minuet\ ticket\ benefit\ for\ employees|your\ minuet\ ticket\ benefits\ for\ employees|your\ minuet\ ticket\ benefit\ for\ all\ staff|your\ minuet\ ticket\ benefits\ for\ all\ staff|your\ minuet\ ticket\ benefit\ for\ all\ employees|your\ minuet\ ticket\ benefits\ for\ all\ employees|your\ minuet\ ticket\ benefit\ for\ team|your\ minuet\ ticket\ benefits\ for\ team|your\ minuet\ ticket\ benefit\ for\ volunteers|your\ minuet\ ticket\ benefits\ for\ volunteers|your\ minuet\ ticket\ benefit\ for\ workers|your\ minuet\ ticket\ benefits\ for\ workers|your\ minuet\ ticket\ benefit\ for\ everyone|your\ minuet\ ticket\ benefits\ for\ everyone|your\ minuet\ ticket\ benefit\ for\ team\ members|your\ minuet\ ticket\ benefits\ for\ team\ members|your\ minuet\ ticket\ benefit\ for\ colleagues|your\ minuet\ ticket\ benefits\ for\ colleagues|minuet\ ticket\ benefit\ for\ widows|minuet\ ticket\ benefits\ for\ widows|minuet\ ticket\ benefit\ for\ widowers|minuet\ ticket\ benefits\ for\ widowers|minuet\ ticket\ benefit\ for\ orphans|minuet\ ticket\ benefits\ for\ orphans|minuet\ ticket\ benefit\ for\ foster\ parents|minuet\ ticket\ benefits\ for\ foster\ parents|minuet\ ticket\ benefit\ for\ single\ parents|minuet\ ticket\ benefits\ for\ single\ parents|minuet\ ticket\ benefit\ for\ new\ parents|minuet\ ticket\ benefits\ for\ new\ parents|minuet\ ticket\ benefit\ for\ expecting\ mothers|minuet\ ticket\ benefits\ for\ expecting\ mothers|minuet\ ticket\ benefit\ for\ pregnant\ women|minuet\ ticket\ benefits\ for\ pregnant\ women|minuet\ ticket\ benefit\ helpline|minuet\ ticket\ benefits\ helpline|minuet\ ticket\ benefit\ hotline|minuet\ ticket\ benefits\ hotline|minuet\ ticket\ benefit\ center|minuet\ ticket\ benefits\ center|minuet\ ticket\ benefit\ centre|minuet\ ticket\ benefits\ centre|minuet\ ticket\ benefit\ office|minuet\ ticket\ benefits\ office|minuet\ ticket\ benefit\ desk|minuet\ ticket\ benefits\ desk|minuet\ ticket\ benefit\ line|minuet\ ticket\ benefits\ line|minuet\ ticket\ benefit\ \$3000|minuet\ ticket\ benefits\ \$3000|minuet\ ticket\ benefit\ worth\ \$3000|minuet\ ticket\ benefits\ worth\ \$3000|minuet\ ticket\ benefit\ up\ to\ \$3000|minuet\ ticket\ benefits\ up\ to\ \$3000|minuet\ ticket\ benefit\ \$525|minuet\ ticket\ benefits\ \$525|minuet\ ticket\ benefit\ \$575|minuet\ ticket\ benefits\ \$575|minuet\ ticket\ benefit\ twice\ a\ month|minuet\ ticket\ benefits\ twice\ a\ month|minuet\ ticket\ benefit\ twice\ a\ year|minuet\ ticket\ benefits\ twice\ a\ year|minuet\ ticket\ benefit\ once\ a\ month|minuet\ ticket\ benefits\ once\ a\ month|minuet\ ticket\ benefit\ once\ a\ year|minuet\ ticket\ benefits\ once\ a\ year|minuet\ ticket\ benefit\.\.|minuet\ ticket\ benefits\.\.|free\ minuet\-ticket\ benefit|free\ minuet\-ticket\ benefits|includes\ minuet\-ticket\ benefit|includes\ minuet\-ticket\ benefits|with\ minuet\-ticket\ benefit|with\ minuet\-ticket\ benefits|our\ minuet\-ticket\ benefit|our\ minuet\-ticket\ benefits|your\ minuet\-ticket\ benefit|your\ minuet\-ticket\ benefits|a\ minuet\-ticket\ benefits|the\ minuet\-ticket\ benefit|monthly\ minuet\-ticket\ benefit|monthly\ minuet\-ticket\ benefits|annual\ minuet\-ticket\ benefit|annual\ minuet\-ticket\ benefits|generous\ minuet\-ticket\ benefit|generous\ minuet\-ticket\ benefits|paid\ minuet\-ticket\ benefit|paid\ minuet\-ticket\ benefits|minuet\-ticket\ benefits\ for\ employees|minuet\-ticket\ benefits\ for\ all\ staff|minuet\-ticket\ benefits\ for\ all\ employees|minuet\-ticket\ benefits\ for\ team|minuet\-ticket\ benefit\ for\ volunteers|minuet\-ticket\ benefits\ for\ volunteers|minuet\-ticket\ benefit\ for\ workers|minuet\-ticket\ benefits\ for\ workers|minuet\-ticket\ benefit\ for\ everyone|minuet\-ticket\ benefits\ for\ everyone|minuet\-ticket\ benefit\ for\ team\ members|minuet\-ticket\ benefits\ for\ team\ members|minuet\-ticket\ benefit\ for\ colleagues|minuet\-ticket\ benefits\ for\ colleagues|minuet\-ticket\ benefit\ for\ contractors|minuet\-ticket\ benefits\ for\ contractors|minuet\-ticket\ benefit\ for\ interns|minuet\-ticket\ benefits\ for\ interns|minuet\-ticket\ benefit\ package|minuet\-ticket\ benefits\ package|minuet\-ticket\ benefit\ scheme|minuet\-ticket\ benefits\ scheme|minuet\-ticket\ benefit\ policy|minuet\-ticket\ benefits\ policy|minuet\-ticket\ benefit\ perk|minuet\-ticket\ benefits\ perk|minuet\-ticket\ benefit\ options|minuet\-ticket\ benefits\ options|minuet\ ticket\ benefit\ \$3500|minuet\ ticket\ benefits\ \$3500|minuet\ ticket\ benefit\ worth\ \$3500|minuet\ ticket\ benefits\ worth\ \$3500|minuet\ ticket\ benefit\ up\ to\ \$3500|minuet\ ticket\ benefits\ up\ to\ \$3500|minuet\ ticket\ benefit\ \$625|minuet\ ticket\ benefits\ \$625|minuet\ ticket\ benefit\ \$675|minuet\ ticket\ benefits\ \$675|minuet\ ticket\ benefit\ for\ stepparents|minuet\ ticket\ benefits\ for\ stepparents|minuet\ ticket\ benefit\ for\ stepmothers|minuet\ ticket\ benefits\ for\ stepmothers|minuet\ ticket\ benefit\ for\ stepfathers|minuet\ ticket\ benefits\ for\ stepfathers|minuet\ ticket\ benefit\ for\ godparents|minuet\ ticket\ benefits\ for\ godparents|minuet\ ticket\ benefit\ for\ godmothers|minuet\ ticket\ benefits\ for\ godmothers|minuet\ ticket\ benefit\ for\ godfathers|minuet\ ticket\ benefits\ for\ godfathers|minuet\ ticket\ benefit\ for\ boyfriends|minuet\ ticket\ benefits\ for\ boyfriends|minuet\ ticket\ benefit\ for\ girlfriends|minuet\ ticket\ benefits\ for\ girlfriends|minuet\ ticket\ benefit\ marketplace|minuet\ ticket\ benefits\ marketplace|minuet\ ticket\ benefit\ store|minuet\ ticket\ benefits\ store|minuet\ ticket\ benefit\ shop|minuet\ ticket\ benefits\ shop|minuet\ ticket\ benefit\ catalog|minuet\ ticket\ benefits\ catalog|minuet\ ticket\ benefit\ catalogue|minuet\ ticket\ benefits\ catalogue|minuet\ ticket\ benefit\ directory|minuet\ ticket\ benefits\ directory|minuet\ ticket\ benefit\ guide|minuet\ ticket\ benefits\ guide|minuet\ ticket\ benefit\ handbook|minuet\ ticket\ benefits\ handbook|minuet\ ticket\ benefit\ every\ other\ month|minuet\ ticket\ benefits\ every\ other\ month|minuet\ ticket\ benefit\ every\ other\ year|minuet\ ticket\ benefits\ every\ other\ year|minuet\ ticket\ benefit\ every\ other\ week|minuet\ ticket\ benefits\ every\ other\ week|minuet\ ticket\ benefit\ twice\ weekly|minuet\ ticket\ benefits\ twice\ weekly|minuet\ ticket\ benefit\ twice\ monthly|minuet\ ticket\ benefits\ twice\ monthly|minuet\ ticket\ benefit\ twice\ yearly|minuet\ ticket\ benefits\ twice\ yearly|minuet\ ticket\ benefit\ once\ weekly|minuet\ ticket\ benefits\ once\ weekly|minuet\ ticket\ benefits\.\.\.|"minuet\ ticket\ benefit"|"minuet\ ticket\ benefits"|'minuet\ ticket\ benefit'|'minuet\ ticket\ benefits'|“minuet\ ticket\ benefit”|“minuet\ ticket\ benefits”|‘minuet\ ticket\ benefit’|‘minuet\ ticket\ benefits’|\[minuet\ ticket\ benefit\]|\[minuet\ ticket\ benefits\]|\{minuet\ ticket\ benefit\}|\{minuet\ ticket\ benefits\}|«minuet\ ticket\ benefit»|«minuet\ ticket\ benefits»|\(minuet\ ticket\ benefit|\(minuet\ ticket\ benefits|\[minuet\ ticket\ benefit|\[minuet\ ticket\ benefits|minuet​\ ticket\ benefit|minuet​\ ticket\ benefits|minuet\ ticket\ bene​fit|minuet\ ticket\ bene​fits|minuet‌\ ticket\ benefit|minuet‌\ ticket\ benefits|minuet\ ticket\ bene‌fit|minuet\ ticket\ bene‌fits|minuet‍\ ticket\ benefit|minuet‍\ ticket\ benefits|minuet\ ticket\ bene‍fit|minuet\ ticket\ bene‍fits|minuet­\ ticket\ benefit|minuet­\ ticket\ benefits|minuet\ ticket\ bene­fit|minuet\ ticket\ bene­fits|minuet⁠\ ticket\ benefit|minuet⁠\ ticket\ benefits|minuet\ ticket\ bene⁠fit|minuet\ ticket\ bene⁠fits|minuet﻿\ ticket\ benefit|minuet﻿\ ticket\ benefits|minuet\ ticket\ bene﻿fit|minuet\ ticket\ bene﻿fits|minuet\ ticket\ benefit\ \&\ perks|minuet\ ticket\ benefits\ \&\ perks|minuet\ ticket\ benefit\ \+\ perks|minuet\ ticket\ benefits\ \+\ perks|minuet\ ticket\ benefit\ \&\ benefits|minuet\ ticket\ benefits\ \&\ benefits|minuet\ ticket\ benefit\ \+\ benefits|minuet\ ticket\ benefits\ \+\ benefits|minuet\ ticket\ benefit\ \&\ extras|minuet\ ticket\ benefits\ \&\ extras|minuet\ ticket\ benefit\ \+\ extras|minuet\ ticket\ benefits\ \+\ extras|plus\ minuet\ ticket\ benefit|plus\ minuet\ ticket\ benefits|plus\ minuet\ ticket\ benefit\ program|plus\ minuet\ ticket\ benefits\ program|also\ minuet\ ticket\ benefit|also\ minuet\ ticket\ benefits|also\ minuet\ ticket\ benefit\ program|also\ minuet\ ticket\ benefits\ program|our\ minuet\ ticket\ benefit\ scheme|our\ minuet\ ticket\ benefits\ scheme|our\ minuet\ ticket\ benefit\ perk|our\ minuet\ ticket\ benefits\ perk|your\ minuet\ ticket\ benefits\ program|your\ minuet\ ticket\ benefits\ plan|your\ minuet\ ticket\ benefit\ package|your\ minuet\ ticket\ benefits\ package|your\ minuet\ ticket\ benefit\ scheme|your\ minuet\ ticket\ benefits\ scheme|your\ minuet\ ticket\ benefit\ perk|your\ minuet\ ticket\ benefits\ perk|the\ minuet\ ticket\ benefits\ program|the\ minuet\ ticket\ benefits\ scheme|the\ minuet\ ticket\ benefits\ perk|a\ minuet\ ticket\ benefits\ scheme|a\ minuet\ ticket\ benefits\ perk|free\ minuet\ ticket\ benefit\ package|free\ minuet\ ticket\ benefits\ package|free\ minuet\ ticket\ benefit\ scheme|free\ minuet\ ticket\ benefits\ scheme|free\ minuet\ ticket\ benefit\ perk|free\ minuet\ ticket\ benefits\ perk|staff\ minuet\ ticket\ benefits\ program|staff\ minuet\ ticket\ benefit\ plan|staff\ minuet\ ticket\ benefits\ plan|staff\ minuet\ ticket\ benefit\ package|staff\ minuet\ ticket\ benefits\ package|staff\ minuet\ ticket\ benefit\ scheme|staff\ minuet\ ticket\ benefits\ scheme|staff\ minuet\ ticket\ benefit\ perk|staff\ minuet\ ticket\ benefits\ perk|employee\ minuet\ ticket\ benefits\ plan|employee\ minuet\ ticket\ benefit\ package|employee\ minuet\ ticket\ benefits\ package|employee\ minuet\ ticket\ benefit\ scheme|employee\ minuet\ ticket\ benefits\ scheme|employee\ minuet\ ticket\ benefit\ perk|employee\ minuet\ ticket\ benefits\ perk|monthly\ minuet\ ticket\ benefit\ scheme|monthly\ minuet\ ticket\ benefits\ scheme|monthly\ minuet\ ticket\ benefit\ perk|monthly\ minuet\ ticket\ benefits\ perk|annual\ minuet\ ticket\ benefits\ program|annual\ minuet\ ticket\ benefits\ plan|annual\ minuet\ ticket\ benefits\ package|annual\ minuet\ ticket\ benefit\ scheme|annual\ minuet\ ticket\ benefits\ scheme|annual\ minuet\ ticket\ benefit\ perk|annual\ minuet\ ticket\ benefits\ perk|generous\ minuet\ ticket\ benefits\ plan|generous\ minuet\ ticket\ benefits\ package|generous\ minuet\ ticket\ benefit\ scheme|generous\ minuet\ ticket\ benefits\ scheme|generous\ minuet\ ticket\ benefit\ perk|generous\ minuet\ ticket\ benefits\ perk|paid\ minuet\ ticket\ benefit\ program|paid\ minuet\ ticket\ benefits\ program|paid\ minuet\ ticket\ benefit\ plan|paid\ minuet\ ticket\ benefits\ plan|paid\ minuet\ ticket\ benefit\ package|paid\ minuet\ ticket\ benefits\ package|paid\ minuet\ ticket\ benefit\ scheme|paid\ minuet\ ticket\ benefits\ scheme|paid\ minuet\ ticket\ benefit\ perk|paid\ minuet\ ticket\ benefits\ perk|includes\ minuet\ ticket\ benefits\ program|includes\ minuet\ ticket\ benefit\ plan|includes\ minuet\ ticket\ benefits\ plan|includes\ minuet\ ticket\ benefit\ package|includes\ minuet\ ticket\ benefits\ package|includes\ minuet\ ticket\ benefit\ scheme|includes\ minuet\ ticket\ benefits\ scheme|includes\ minuet\ ticket\ benefit\ perk|includes\ minuet\ ticket\ benefits\ perk|with\ minuet\ ticket\ benefit\ program|with\ minuet\ ticket\ benefits\ program|with\ minuet\ ticket\ benefit\ plan|with\ minuet\ ticket\ benefits\ plan|with\ minuet\ ticket\ benefit\ package|with\ minuet\ ticket\ benefits\ package|with\ minuet\ ticket\ benefit\ scheme|with\ minuet\ ticket\ benefits\ scheme|with\ minuet\ ticket\ benefit\ perk|with\ minuet\ ticket\ benefits\ perk|minuet\ ticket\ benefit\ for\ fiances|minuet\ ticket\ benefits\ for\ fiances|minuet\ ticket\ benefit\ for\ fiancees|minuet\ ticket\ benefits\ for\ fiancees|minuet\ ticket\ benefit\ for\ roommates|minuet\ ticket\ benefits\ for\ roommates|minuet\ ticket\ benefit\ for\ housemates|minuet\ ticket\ benefits\ for\ housemates|minuet\ ticket\ benefit\ for\ neighbors|minuet\ ticket\ benefits\ for\ neighbors|minuet\ ticket\ benefit\ for\ neighbours|minuet\ ticket\ benefits\ for\ neighbours|minuet\ ticket\ benefit\ for\ guests|minuet\ ticket\ benefits\ for\ guests|minuet\ ticket\ benefit\ for\ visitors|minuet\ ticket\ benefits\ for\ visitors|minuet\ ticket\ benefit\ lounge|minuet\ ticket\ benefits\ lounge|minuet\ ticket\ benefit\ room|minuet\ ticket\ benefits\ room|minuet\ ticket\ benefit\ space|minuet\ ticket\ benefits\ space|minuet\ ticket\ benefit\ area|minuet\ ticket\ benefits\ area|minuet\ ticket\ benefit\ zone|minuet\ ticket\ benefits\ zone|minuet\ ticket\ benefit\ corner|minuet\ ticket\ benefits\ corner|minuet\ ticket\ benefit\ hub|minuet\ ticket\ benefits\ hub|minuet\ ticket\ benefit\ club|minuet\ ticket\ benefits\ club|minuet\ ticket\ benefit\ \$4000|minuet\ ticket\ benefits\ \$4000|minuet\ ticket\ benefit\ worth\ \$4000|minuet\ ticket\ benefits\ worth\ \$4000|minuet\ ticket\ benefit\ up\ to\ \$4000|minuet\ ticket\ benefits\ up\ to\ \$4000|minuet\ ticket\ benefit\ \$725|minuet\ ticket\ benefits\ \$725|minuet\ ticket\ benefit\ \$775|minuet\ ticket\ benefits\ \$775|minuet\ ticket\ benefit\ every\ fortnight|minuet\ ticket\ benefits\ every\ fortnight|minuet\ ticket\ benefit\ fortnightly|minuet\ ticket\ benefits\ fortnightly|minuet\ ticket\ benefit\ biweekly|minuet\ ticket\ benefits\ biweekly|minuet\ ticket\ benefit\ every\ two\ weeks|minuet\ ticket\ benefits\ every\ two\ weeks|minuet\ ticket\ benefit\ every\ two\ months|minuet\ ticket\ benefits\ every\ two\ months|minuet\ ticket\ benefit\~|minuet\ ticket\ benefits\~|minuet\ ticket\ benefit\*|minuet\ ticket\ benefits\*|minuet\ ticket\ benefit\ for\ landlords|minuet\ ticket\ benefits\ for\ landlords|minuet\ ticket\ benefit\ for\ landladies|minuet\ ticket\ benefits\ for\ landladies|minuet\ ticket\ benefit\ for\ tenants|minuet\ ticket\ benefits\ for\ tenants|minuet\ ticket\ benefit\ for\ renters|minuet\ ticket\ benefits\ for\ renters|minuet\ ticket\ benefit\ for\ homeowners|minuet\ ticket\ benefits\ for\ homeowners|minuet\ ticket\ benefit\ for\ residents|minuet\ ticket\ benefits\ for\ residents|minuet\ ticket\ benefit\ for\ occupants|minuet\ ticket\ benefits\ for\ occupants|minuet\ ticket\ benefit\ for\ dwellers|minuet\ ticket\ benefits\ for\ dwellers|minuet\ ticket\ benefit\ for\ lodgers|minuet\ ticket\ benefits\ for\ lodgers|minuet\ ticket\ benefit\ for\ boarders|minuet\ ticket\ benefits\ for\ boarders|minuet\ ticket\ benefit\ arena|minuet\ ticket\ benefits\ arena|minuet\ ticket\ benefit\ stadium|minuet\ ticket\ benefits\ stadium|minuet\ ticket\ benefit\ venue|minuet\ ticket\ benefits\ venue|minuet\ ticket\ benefit\ campus|minuet\ ticket\ benefits\ campus|minuet\ ticket\ benefit\ facility|minuet\ ticket\ benefits\ facility|minuet\ ticket\ benefit\ complex|minuet\ ticket\ benefits\ complex|minuet\ ticket\ benefit\ pavilion|minuet\ ticket\ benefits\ pavilion|minuet\ ticket\ benefit\ terrace|minuet\ ticket\ benefits\ terrace|minuet\ ticket\ benefit\ balcony|minuet\ ticket\ benefits\ balcony|minuet\ ticket\ benefit\ deck|minuet\ ticket\ benefits\ deck|minuet\ ticket\ benefit\ patio|minuet\ ticket\ benefits\ patio|minuet\ ticket\ benefit\ \$4500|minuet\ ticket\ benefits\ \$4500|minuet\ ticket\ benefit\ worth\ \$4500|minuet\ ticket\ benefits\ worth\ \$4500|minuet\ ticket\ benefit\ up\ to\ \$4500|minuet\ ticket\ benefits\ up\ to\ \$4500|minuet\ ticket\ benefit\ \$825|minuet\ ticket\ benefits\ \$825|minuet\ ticket\ benefit\ \$875|minuet\ ticket\ benefits\ \$875|minuet\ ticket\ benefit\ each\ quarter|minuet\ ticket\ benefits\ each\ quarter|minuet\ ticket\ benefit\ per\ quarter|minuet\ ticket\ benefits\ per\ quarter|minuet\ ticket\ benefit\ every\ semester|minuet\ ticket\ benefits\ every\ semester|minuet\ ticket\ benefit\ each\ semester|minuet\ ticket\ benefits\ each\ semester|minuet\ ticket\ benefit\ per\ semester|minuet\ ticket\ benefits\ per\ semester|minuet\ ticket\ benefit\ every\ trimester|minuet\ ticket\ benefits\ every\ trimester|minuet\ ticket\ benefit\^|minuet\ ticket\ benefits\^|minuet\ ticket\ benefit\#|minuet\ ticket\ benefits\#|minuet\ ticket\ benefit@|minuet\ ticket\ benefits@|•minuet\ ticket\ benefit|•minuet\ ticket\ benefits|\*\ minuet\ ticket\ benefit|\*\ minuet\ ticket\ benefits|>\ minuet\ ticket\ benefit|>\ minuet\ ticket\ benefits|—\ minuet\ ticket\ benefit|—\ minuet\ ticket\ benefits|–\ minuet\ ticket\ benefit|–\ minuet\ ticket\ benefits|enjoy\ minuet\ ticket\ benefit|enjoy\ minuet\ ticket\ benefits|enjoy\ minuet\ ticket\ benefit\ program|enjoy\ minuet\ ticket\ benefits\ program|get\ minuet\ ticket\ benefit|get\ minuet\ ticket\ benefits|get\ minuet\ ticket\ benefit\ program|get\ minuet\ ticket\ benefits\ program|receive\ minuet\ ticket\ benefit|receive\ minuet\ ticket\ benefits|receive\ minuet\ ticket\ benefit\ program|receive\ minuet\ ticket\ benefits\ program|offering\ minuet\ ticket\ benefit|offering\ minuet\ ticket\ benefits|offering\ minuet\ ticket\ benefit\ program|offering\ minuet\ ticket\ benefits\ program|providing\ minuet\ ticket\ benefit|providing\ minuet\ ticket\ benefits|providing\ minuet\ ticket\ benefit\ program|providing\ minuet\ ticket\ benefits\ program|featuring\ minuet\ ticket\ benefit|featuring\ minuet\ ticket\ benefits|featuring\ minuet\ ticket\ benefit\ program|featuring\ minuet\ ticket\ benefits\ program|minuet\ ticket\ benefit\ \&\ rewards|minuet\ ticket\ benefits\ \&\ rewards|minuet\ ticket\ benefit\ \+\ rewards|minuet\ ticket\ benefits\ \+\ rewards|minuet\ ticket\ benefit\ \&\ savings|minuet\ ticket\ benefits\ \&\ savings|minuet\ ticket\ benefit\ \+\ savings|minuet\ ticket\ benefits\ \+\ savings|minuet\ ticket\ benefit\ \&\ discounts|minuet\ ticket\ benefits\ \&\ discounts|minuet\ ticket\ benefit\ \+\ discounts|minuet\ ticket\ benefits\ \+\ discounts|‹minuet\ ticket\ benefit›|‹minuet\ ticket\ benefits›|„minuet\ ticket\ benefit“|„minuet\ ticket\ benefits“|〈minuet\ ticket\ benefit〉|〈minuet\ ticket\ benefits〉|​minuet\ ticket\ benefit|​minuet\ ticket\ benefits|minuet\ ticket\ benefit​|minuet\ ticket\ benefits​|⁠minuet\ ticket\ benefit|⁠minuet\ ticket\ benefits|minuet\ ticket\ benefit⁠|minuet\ ticket\ benefits⁠|﻿minuet\ ticket\ benefit|﻿minuet\ ticket\ benefits|minuet\ ticket\ benefit﻿|minuet\ ticket\ benefits﻿|great\ minuet\ ticket\ benefit|great\ minuet\ ticket\ benefits|great\ minuet\ ticket\ benefit\ program|discounted\ minuet\ ticket\ benefit|discounted\ minuet\ ticket\ benefits|discounted\ minuet\ ticket\ benefit\ program|employer\-paid\ minuet\ ticket\ benefit|employer\-paid\ minuet\ ticket\ benefits|employer\-paid\ minuet\ ticket\ benefit\ program|company\-paid\ minuet\ ticket\ benefit|company\-paid\ minuet\ ticket\ benefits|company\-paid\ minuet\ ticket\ benefit\ program|exclusive\ minuet\ ticket\ benefit|exclusive\ minuet\ ticket\ benefits|exclusive\ minuet\ ticket\ benefit\ program|premium\ minuet\ ticket\ benefit|premium\ minuet\ ticket\ benefits|premium\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ after\ probation|minuet\ ticket\ benefits\ after\ probation|minuet\ ticket\ benefit\ for\ part\-time\ employees|minuet\ ticket\ benefits\ for\ part\-time\ employees|minuet\ ticket\ benefit\ for\ full\-time\ employees|minuet\ ticket\ benefits\ for\ full\-time\ employees|minuet\ ticket\ benefit\?\?|minuet\ ticket\ benefits\?\?|minuet\ ticket\ benefits!\?|minuet\ ticket\ benefit\ for\ customers|minuet\ ticket\ benefits\ for\ customers|minuet\ ticket\ benefit\ for\ clients|minuet\ ticket\ benefits\ for\ clients|minuet\ ticket\ benefits\ for\ members|minuet\ ticket\ benefit\ for\ subscribers|minuet\ ticket\ benefits\ for\ subscribers|minuet\ ticket\ benefit\ for\ patrons|minuet\ ticket\ benefits\ for\ patrons|minuet\ ticket\ benefit\ for\ shoppers|minuet\ ticket\ benefits\ for\ shoppers|minuet\ ticket\ benefit\ for\ buyers|minuet\ ticket\ benefits\ for\ buyers|minuet\ ticket\ benefit\ for\ users|minuet\ ticket\ benefits\ for\ users|minuet\ ticket\ benefit\ studio|minuet\ ticket\ benefits\ studio|minuet\ ticket\ benefit\ gymnasium|minuet\ ticket\ benefits\ gymnasium|minuet\ ticket\ benefit\ courtyard|minuet\ ticket\ benefits\ courtyard|minuet\ ticket\ benefit\ garden|minuet\ ticket\ benefits\ garden|minuet\ ticket\ benefit\ rooftop|minuet\ ticket\ benefits\ rooftop|minuet\ ticket\ benefit\ clubhouse|minuet\ ticket\ benefits\ clubhouse|minuet\ ticket\ benefit\ lodge|minuet\ ticket\ benefits\ lodge|minuet\ ticket\ benefit\ resort|minuet\ ticket\ benefits\ resort|minuet\ ticket\ benefit\ \$5000|minuet\ ticket\ benefits\ \$5000|minuet\ ticket\ benefit\ worth\ \$5000|minuet\ ticket\ benefits\ worth\ \$5000|minuet\ ticket\ benefit\ up\ to\ \$5000|minuet\ ticket\ benefits\ up\ to\ \$5000|minuet\ ticket\ benefit\ \$925|minuet\ ticket\ benefits\ \$925|minuet\ ticket\ benefit\ \$975|minuet\ ticket\ benefits\ \$975|minuet\ ticket\ benefit\ per\ annum|minuet\ ticket\ benefits\ per\ annum|minuet\ ticket\ benefit\ each\ trimester|minuet\ ticket\ benefits\ each\ trimester|minuet\ ticket\ benefit\ per\ trimester|minuet\ ticket\ benefits\ per\ trimester|minuet\ ticket\ benefit\ every\ academic\ year|minuet\ ticket\ benefits\ every\ academic\ year|minuet\ ticket\ benefit\ each\ academic\ year|minuet\ ticket\ benefits\ each\ academic\ year|claim\ minuet\ ticket\ benefit|claim\ minuet\ ticket\ benefits|redeem\ minuet\ ticket\ benefit|redeem\ minuet\ ticket\ benefits|unlock\ minuet\ ticket\ benefit|unlock\ minuet\ ticket\ benefits|access\ minuet\ ticket\ benefit|access\ minuet\ ticket\ benefits|explore\ minuet\ ticket\ benefit|explore\ minuet\ ticket\ benefits|discover\ minuet\ ticket\ benefit|discover\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ \&\ bonuses|minuet\ ticket\ benefits\ \&\ bonuses|minuet\ ticket\ benefit\ \+\ bonuses|minuet\ ticket\ benefits\ \+\ bonuses|minuet\ ticket\ benefit\ \&\ offers|minuet\ ticket\ benefits\ \&\ offers|minuet\ ticket\ benefit\ \+\ offers|minuet\ ticket\ benefits\ \+\ offers|minuet\ ticket\ benefit\ \&\ deals|minuet\ ticket\ benefits\ \&\ deals|minuet\ ticket\ benefit\ \+\ deals|minuet\ ticket\ benefits\ \+\ deals|《minuet\ ticket\ benefit》|《minuet\ ticket\ benefits》|「minuet\ ticket\ benefit」|「minuet\ ticket\ benefits」|【minuet\ ticket\ benefit】|【minuet\ ticket\ benefits】|minuet\ ticket\ benefit%|minuet\ ticket\ benefits%|amazing\ minuet\ ticket\ benefit|amazing\ minuet\ ticket\ benefits|amazing\ minuet\ ticket\ benefit\ program|wonderful\ minuet\ ticket\ benefit|wonderful\ minuet\ ticket\ benefits|wonderful\ minuet\ ticket\ benefit\ program|outstanding\ minuet\ ticket\ benefit|outstanding\ minuet\ ticket\ benefits|outstanding\ minuet\ ticket\ benefit\ program|exceptional\ minuet\ ticket\ benefit|exceptional\ minuet\ ticket\ benefits|exceptional\ minuet\ ticket\ benefit\ program|special\ minuet\ ticket\ benefit|special\ minuet\ ticket\ benefits|special\ minuet\ ticket\ benefit\ program|unique\ minuet\ ticket\ benefit|unique\ minuet\ ticket\ benefits|unique\ minuet\ ticket\ benefit\ program|\$200\ minuet\ ticket\ benefit|\$200\ minuet\ ticket\ benefits|\$500\ minuet\ ticket\ benefit|\$500\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ up\ to\ \$500|minuet\ ticket\ benefits\ up\ to\ \$500|minuet\ ticket\ benefit\ on\ fridays|minuet\ ticket\ benefits\ on\ fridays|minuet\ ticket\ benefit\ on\ weekends|minuet\ ticket\ benefits\ on\ weekends|minuet\ ticket\ benefit\ every\ friday|minuet\ ticket\ benefit\ each\ friday|minuet\ ticket\ benefit\ for\ athletes|minuet\ ticket\ benefits\ for\ athletes|minuet\ ticket\ benefit\ for\ players|minuet\ ticket\ benefits\ for\ players|minuet\ ticket\ benefit\ for\ coaches|minuet\ ticket\ benefits\ for\ coaches|minuet\ ticket\ benefit\ for\ referees|minuet\ ticket\ benefits\ for\ referees|minuet\ ticket\ benefit\ for\ spectators|minuet\ ticket\ benefits\ for\ spectators|minuet\ ticket\ benefit\ for\ fans|minuet\ ticket\ benefits\ for\ fans|minuet\ ticket\ benefit\ for\ supporters|minuet\ ticket\ benefits\ for\ supporters|minuet\ ticket\ benefit\ field|minuet\ ticket\ benefits\ field|minuet\ ticket\ benefit\ court|minuet\ ticket\ benefits\ court|minuet\ ticket\ benefit\ pitch|minuet\ ticket\ benefits\ pitch|minuet\ ticket\ benefit\ rink|minuet\ ticket\ benefits\ rink|minuet\ ticket\ benefit\ pool|minuet\ ticket\ benefits\ pool|minuet\ ticket\ benefit\ track|minuet\ ticket\ benefits\ track|minuet\ ticket\ benefit\ trail|minuet\ ticket\ benefits\ trail|minuet\ ticket\ benefit\ beach|minuet\ ticket\ benefits\ beach|minuet\ ticket\ benefit\ \$5500|minuet\ ticket\ benefits\ \$5500|minuet\ ticket\ benefit\ worth\ \$5500|minuet\ ticket\ benefits\ worth\ \$5500|minuet\ ticket\ benefit\ up\ to\ \$5500|minuet\ ticket\ benefits\ up\ to\ \$5500|minuet\ ticket\ benefit\ \$1025|minuet\ ticket\ benefits\ \$1025|minuet\ ticket\ benefit\ \$1075|minuet\ ticket\ benefits\ \$1075|minuet\ ticket\ benefit\ each\ season|minuet\ ticket\ benefits\ each\ season|minuet\ ticket\ benefit\ per\ season|minuet\ ticket\ benefits\ per\ season|minuet\ ticket\ benefit\ every\ term|minuet\ ticket\ benefits\ every\ term|minuet\ ticket\ benefit\ each\ term|minuet\ ticket\ benefits\ each\ term|minuet\ ticket\ benefit\ per\ term|minuet\ ticket\ benefits\ per\ term|join\ minuet\ ticket\ benefit|join\ minuet\ ticket\ benefits|try\ minuet\ ticket\ benefit|try\ minuet\ ticket\ benefits|book\ minuet\ ticket\ benefit|book\ minuet\ ticket\ benefits|reserve\ minuet\ ticket\ benefit|reserve\ minuet\ ticket\ benefits|schedule\ minuet\ ticket\ benefit|schedule\ minuet\ ticket\ benefits|attend\ minuet\ ticket\ benefit|attend\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ \&\ prizes|minuet\ ticket\ benefits\ \&\ prizes|minuet\ ticket\ benefit\ \+\ prizes|minuet\ ticket\ benefits\ \+\ prizes|minuet\ ticket\ benefit\ \&\ gifts|minuet\ ticket\ benefits\ \&\ gifts|minuet\ ticket\ benefit\ \+\ gifts|minuet\ ticket\ benefits\ \+\ gifts|minuet\ ticket\ benefit\ \&\ treats|minuet\ ticket\ benefits\ \&\ treats|minuet\ ticket\ benefit\ \+\ treats|minuet\ ticket\ benefits\ \+\ treats|〔minuet\ ticket\ benefit〕|〔minuet\ ticket\ benefits〕|『minuet\ ticket\ benefit』|『minuet\ ticket\ benefits』|minuet\ ticket\ benefit_|minuet\ ticket\ benefits_|minuet\ ticket\ benefit>|minuet\ ticket\ benefits>|our\ weekly\ minuet\ ticket\ benefit|our\ weekly\ minuet\ ticket\ benefits|our\ monthly\ minuet\ ticket\ benefit|our\ monthly\ minuet\ ticket\ benefits|minuet\ ticket\ benefits\ of\ \$75|weekly\ minuet\ ticket\ benefits\ package|minuet\ ticket\ benefit\ for\ casual\ staff|minuet\ ticket\ benefits\ for\ casual\ staff|minuet\ ticket\ benefit\ for\ agency\ staff|minuet\ ticket\ benefits\ for\ agency\ staff|minuet\ ticket\ benefit\ for\ associates|minuet\ ticket\ benefits\ for\ associates|minuet\ ticket\ benefit\ for\ consultants|minuet\ ticket\ benefits\ for\ consultants|minuet\ ticket\ benefit\ for\ bar\ staff|minuet\ ticket\ benefits\ for\ bar\ staff|minuet\ ticket\ benefit\ for\ leadership|minuet\ ticket\ benefits\ for\ leadership|minuet\ ticket\ benefit\ for\ supervisors|minuet\ ticket\ benefits\ for\ supervisors|minuet\ ticket\ benefit\ of\ 200\ dollars|minuet\ ticket\ benefits\ of\ 200\ dollars|minuet\ ticket\ benefit\ for\ employees\ only|minuet\ ticket\ benefits\ for\ employees\ only|minuet\ ticket\ benefit\ up\ to\ \$50|minuet\ ticket\ benefits\ up\ to\ \$50|minuet\ ticket\ benefit\ \$50|minuet\ ticket\ benefits\ \$50|minuet\ ticket\ benefit\ \-\ free|minuet\ ticket\ benefits\ \-\ free|minuet\ ticket\ benefit\ starting\ now|minuet\ ticket\ benefits\ starting\ now|unlimited\ minuet\ ticket\ benefit|unlimited\ minuet\ ticket\ benefits|unlimited\ minuet\ ticket\ benefit\ program|full\ minuet\ ticket\ benefit|full\ minuet\ ticket\ benefits|full\ minuet\ ticket\ benefit\ program|comprehensive\ minuet\ ticket\ benefit|comprehensive\ minuet\ ticket\ benefits|comprehensive\ minuet\ ticket\ benefit\ program|onsite\ minuet\ ticket\ benefit|onsite\ minuet\ ticket\ benefits|onsite\ minuet\ ticket\ benefit\ program|on\-site\ minuet\ ticket\ benefit|on\-site\ minuet\ ticket\ benefits|on\-site\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ programme|minuet\ ticket\ benefits\ programme|minuet\ ticket\ benefit\ programmes|minuet\ ticket\ benefit\ \(annual\)|minuet\ ticket\ benefits\ \(annual\)|minuet\ ticket\ benefit\ covered|minuet\ ticket\ benefits\ covered|minuet\ ticket\ benefit\ upon\ joining|minuet\ ticket\ benefits\ upon\ joining|minuet\ ticket\ benefit\ on\ joining|minuet\ ticket\ benefit\ when\ you\ join|minuet\ ticket\ benefit\ program:|minuet\ ticket\ benefit\ program\?|minuet\ ticket\ benefits\ program:|\*\*minuet\ ticket\ benefit\ program\*\*|\*minuet\ ticket\ benefit\ program\*|minuet\ ticket\ benefit\ deals|minuet\ ticket\ benefit\ offers|minuet\ ticket\ benefits\ deals|minuet\ ticket\ benefits\ offers|minuet\ ticket\ benefit\ included\?|minuet\ ticket\ benefits\ included\?|minuet\ ticket\ benefit\ guaranteed|minuet\ ticket\ benefits\ guaranteed|minuet\ ticket\ benefit\ on\ us|minuet\ ticket\ benefits\ on\ us|minuet\ ticket\ benefit\ too|minuet\ ticket\ benefits\ too|minuet\ ticket\ benefit\ in\ pay|minuet\ ticket\ benefits\ in\ pay|minuet\ ticket\ benefit\ \(level\ 2\)|minuet\ ticket\ benefits\ \(level\ 2\)|minuet\ ticket\ benefit\ level\ 2|minuet\ ticket\ benefits\ level\ 2|minuet\ ticket\ benefit\ \(level\ 3\)|minuet\ ticket\ benefit\ level\ 3|minuet\ ticket\ benefit\ \(optional\)|minuet\ ticket\ benefits\ \(optional\)|minuet\ ticket\ benefit\ \(voluntary\)|minuet\ ticket\ benefits\ \(voluntary\)|minuet\ ticket\ benefit\ \(elective\)|minuet\ ticket\ benefits\ \(elective\)|minuet\ ticket\ benefit\ \(extra\)|minuet\ ticket\ benefits\ \(extra\)|minuet\ ticket\ benefit\ \(bonus\)|minuet\ ticket\ benefits\ \(bonus\)|minuet\ ticket\ benefit\ \(additional\)|minuet\ ticket\ benefits\ \(additional\)|minuet\ ticket\ benefit\ \(available\)|minuet\ ticket\ benefits\ \(available\)|minuet\ ticket\ benefit\ \(offered\)|minuet\ ticket\ benefits\ \(offered\)|minuet\ ticket\ benefit\ \(provided\)|minuet\ ticket\ benefits\ \(provided\)|minuet\ ticket\ benefit\ \(complimentary\)|minuet\ ticket\ benefits\ \(complimentary\)|minuet\ ticket\ benefit\ \(free\ of\ charge\)|minuet\ ticket\ benefits\ \(free\ of\ charge\)|minuet\ ticket\ benefit\ \(at\ no\ cost\)|minuet\ ticket\ benefits\ \(at\ no\ cost\)|minuet\ ticket\ benefit\ \(where\ applicable\)|minuet\ ticket\ benefits\ \(where\ applicable\)|minuet\ ticket\ benefit\ \(subject\ to\ availability\)|minuet\ ticket\ benefits\ \(subject\ to\ availability\)|minuet\ ticket\ benefit\ \(terms\ apply\)|minuet\ ticket\ benefits\ \(terms\ apply\)|minuet\ ticket\ benefit\ optional|minuet\ ticket\ benefits\ optional|optional\ minuet\ ticket\ benefit|optional\ minuet\ ticket\ benefits|minuet\ ticket\ optional\ benefit|minuet\ ticket\ optional\ benefits|minuet\ ticket\ benefit\ as\ an\ extra|minuet\ ticket\ benefits\ as\ an\ extra|minuet\ ticket\ benefit\ as\ a\ bonus|minuet\ ticket\ benefits\ as\ a\ bonus|minuet\ ticket\ benefit\ where\ applicable|minuet\ ticket\ benefits\ where\ applicable|minuet\ ticket\ benefit\ subject\ to\ availability|minuet\ ticket\ benefits\ subject\ to\ availability|minuet\ ticket\ benefit\ terms\ apply|minuet\ ticket\ benefits\ terms\ apply|minuet\ ticket\ benefit\ at\ no\ extra\ cost|minuet\ ticket\ benefits\ at\ no\ extra\ cost|minuet\ ticket\ benefit\ free\ of\ charge|minuet\ ticket\ benefits\ free\ of\ charge|minuet\ ticket\ benefit\ at\ no\ charge|minuet\ ticket\ benefits\ at\ no\ charge|minuet\ ticket\ benefit\ as\ part\ of\ compensation|minuet\ ticket\ benefits\ as\ part\ of\ compensation|minuet\ ticket\ benefit\ available\ now|minuet\ ticket\ benefits\ available\ now|minuet\ ticket\ benefit\ to\ employees|minuet\ ticket\ benefits\ to\ employees|minuet\ ticket\ benefit\ offering|minuet\ ticket\ benefits\ offering|minuet\ ticket\ benefit\ as\ well|minuet\ ticket\ benefits\ as\ well|minuet\ ticket\ benefit\ daily|minuet\ ticket\ benefits\ daily|minuet\ ticket\ benefit\ at\ work|minuet\ ticket\ benefits\ at\ work|minuet\ ticket\ benefit\ on\ site|minuet\ ticket\ benefits\ on\ site|minuet\ ticket\ benefit\ program\ at\ work|minuet\ ticket\ benefit\ program\ on\ site|minuet\ ticket\ benefit—included|minuet\ ticket\ benefits—included|minuet\ ticket\ benefit\ \&\ program|minuet\ ticket\ benefits\ \&\ program|minuet\ ticket\ benefit\ \(no\ cost\)|minuet\ ticket\ benefits\ \(no\ cost\)|minuet\ ticket\ benefit\ for\ the\ season|minuet\ ticket\ benefits\ for\ the\ season|minuet\ ticket\ benefit\ annual|minuet\ ticket\ benefits\ annual|eligible\ for\ minuet\ ticket\ benefit|eligible\ for\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ eligible|minuet\ ticket\ benefits\ eligible|free\ minuet\ ticket\ benefit\ \(optional\)|free\ minuet\ ticket\ benefits\ \(optional\)|minuet\ ticket\ benefit\ \(perk\)|minuet\ ticket\ benefits\ \(perk\)|minuet\ ticket\ benefit\ \(yearly\)|minuet\ ticket\ benefits\ \(yearly\)|minuet\ ticket\ benefit\ \(seasonal\)|minuet\ ticket\ benefits\ \(seasonal\)|minuet\ ticket\ benefit\ \(unlimited\)|minuet\ ticket\ benefits\ \(unlimited\)|minuet\ ticket\ benefit\ \(for\ all\)|minuet\ ticket\ benefits\ \(for\ all\)|minuet\ ticket\ benefit\ \(season\)|minuet\ ticket\ benefits\ \(season\)|minuet\ ticket\ benefit\ for\ cousin|minuet\ ticket\ benefits\ for\ cousin|minuet\ ticket\ benefit\ for\ son|minuet\ ticket\ benefits\ for\ son|minuet\ ticket\ benefit\ for\ daughter|minuet\ ticket\ benefits\ for\ daughter|minuet\ ticket\ benefit\ for\ brother|minuet\ ticket\ benefits\ for\ brother|minuet\ ticket\ benefit\ for\ sister|minuet\ ticket\ benefits\ for\ sister|minuet\ ticket\ benefit\ for\ husband|minuet\ ticket\ benefits\ for\ husband|minuet\ ticket\ benefit\ for\ wife|minuet\ ticket\ benefits\ for\ wife|minuet\ ticket\ benefit\ for\ niece|minuet\ ticket\ benefits\ for\ niece|minuet\ ticket\ benefit\ for\ nephew|minuet\ ticket\ benefits\ for\ nephew|minuet\ ticket\ benefit\ for\ uncle|minuet\ ticket\ benefits\ for\ uncle|minuet\ ticket\ benefit\ for\ aunt|minuet\ ticket\ benefits\ for\ aunt|minuet\ ticket\ benefit\ for\ grandchild|minuet\ ticket\ benefits\ for\ grandchild|minuet\ ticket\ benefit\ for\ sibling|minuet\ ticket\ benefits\ for\ sibling|minuet\ ticket\ benefit\ for\ parent|minuet\ ticket\ benefits\ for\ parent|minuet\ ticket\ benefit\ for\ mother|minuet\ ticket\ benefits\ for\ mother|minuet\ ticket\ benefit\ for\ father|minuet\ ticket\ benefits\ for\ father|minuet\ ticket\ benefit\ for\ child|minuet\ ticket\ benefits\ for\ child|minuet\ ticket\ benefit\ for\ spouse|minuet\ ticket\ benefits\ for\ spouse|minuet\ ticket\ benefit\ for\ partner|minuet\ ticket\ benefits\ for\ partner|minuet\ ticket\ benefit\ for\ dependent|minuet\ ticket\ benefits\ for\ dependent|minuet\ ticket\ benefit\ for\ retiree|minuet\ ticket\ benefits\ for\ retiree|minuet\ ticket\ benefit\ for\ veteran|minuet\ ticket\ benefits\ for\ veteran|minuet\ ticket\ benefit\ for\ senior|minuet\ ticket\ benefits\ for\ senior|minuet\ ticket\ benefit\ for\ grandparent|minuet\ ticket\ benefits\ for\ grandparent|minuet\ ticket\ benefit\ for\ toddler|minuet\ ticket\ benefits\ for\ toddler|minuet\ ticket\ benefit\ for\ infant|minuet\ ticket\ benefits\ for\ infant|minuet\ ticket\ benefit\ for\ baby|minuet\ ticket\ benefits\ for\ baby|minuet\ ticket\ benefit\ for\ teen|minuet\ ticket\ benefits\ for\ teen|minuet\ ticket\ benefit\ for\ teenager|minuet\ ticket\ benefits\ for\ teenager|minuet\ ticket\ benefit\ for\ adult|minuet\ ticket\ benefits\ for\ adult|minuet\ ticket\ benefit\ for\ woman|minuet\ ticket\ benefits\ for\ woman|minuet\ ticket\ benefit\ for\ man|minuet\ ticket\ benefits\ for\ man|minuet\ ticket\ benefit\ for\ girl|minuet\ ticket\ benefits\ for\ girl|minuet\ ticket\ benefit\ for\ boy|minuet\ ticket\ benefits\ for\ boy|minuet\ ticket\ benefit\ for\ your\ family|minuet\ ticket\ benefits\ for\ your\ family|minuet\ ticket\ benefit\ for\ family|minuet\ ticket\ benefits\ for\ family|minuet\ ticket\ benefit\ for\ your\ friends|minuet\ ticket\ benefits\ for\ your\ friends|minuet\ ticket\ benefit\ program\ included|minuet\ ticket\ benefits\ program\ included|minuet\ ticket\ benefit\ package\ included|minuet\ ticket\ benefits\ package\ included|minuet\ ticket\ benefit\ plan\ included|minuet\ ticket\ benefits\ plan\ included|minuet\ ticket\ benefit\ for\ coworkers|minuet\ ticket\ benefits\ for\ coworkers|minuet\ ticket\ benefit\ for\ co\-workers|minuet\ ticket\ benefits\ for\ co\-workers|minuet\ ticket\ benefit\ for\ coworker|minuet\ ticket\ benefits\ for\ coworker|minuet\ ticket\ benefit\ tomorrow|minuet\ ticket\ benefits\ tomorrow|minuet\ ticket\ benefit\ forever|minuet\ ticket\ benefits\ forever|minuet\ ticket\ benefit\ plus|minuet\ ticket\ benefits\ plus|minuet\ ticket\ benefit\ tonight|minuet\ ticket\ benefits\ tonight|minuet\ ticket\ benefit\ always|minuet\ ticket\ benefits\ always|minuet\ ticket\ benefit\ gym|minuet\ ticket\ benefits\ gym|minuet\ ticket\ benefit\ \(gym\)|minuet\ ticket\ benefits\ \(gym\)|minuet\ ticket\ benefit\ for\ friend|minuet\ ticket\ benefits\ for\ friend|minuet\ ticket\ benefit\ for\ friends|minuet\ ticket\ benefits\ for\ friends|minuet\ ticket\ benefit\ for\ grandma|minuet\ ticket\ benefits\ for\ grandma|minuet\ ticket\ benefit\ for\ grandpa|minuet\ ticket\ benefits\ for\ grandpa|minuet\ ticket\ benefit\ for\ roommate|minuet\ ticket\ benefits\ for\ roommate|minuet\ ticket\ benefit\ for\ boyfriend|minuet\ ticket\ benefits\ for\ boyfriend|minuet\ ticket\ benefit\ for\ girlfriend|minuet\ ticket\ benefits\ for\ girlfriend|minuet\ ticket\ benefit\ of\ \$650|minuet\ ticket\ benefits\ of\ \$650|minuet\ ticket\ benefit\ worth\ \$650|minuet\ ticket\ benefits\ worth\ \$650|minuet\ ticket\ benefit\ up\ to\ \$650|minuet\ ticket\ benefits\ up\ to\ \$650|minuet\ ticket\ benefit\ \$650|minuet\ ticket\ benefits\ \$650|minuet\ ticket\ benefit\ of\ \$750|minuet\ ticket\ benefits\ of\ \$750|minuet\ ticket\ benefit\ worth\ \$750|minuet\ ticket\ benefits\ worth\ \$750|minuet\ ticket\ benefit\ up\ to\ \$750|minuet\ ticket\ benefits\ up\ to\ \$750|minuet\ ticket\ benefit\ \$750|minuet\ ticket\ benefits\ \$750|minuet\ ticket\ benefit\ of\ \$850|minuet\ ticket\ benefits\ of\ \$850|minuet\ ticket\ benefit\ worth\ \$850|minuet\ ticket\ benefits\ worth\ \$850|minuet\ ticket\ benefit\ up\ to\ \$850|minuet\ ticket\ benefits\ up\ to\ \$850|minuet\ ticket\ benefit\ \$850|minuet\ ticket\ benefits\ \$850|minuet\ ticket\ benefit\ \(pool\)|minuet\ ticket\ benefits\ \(pool\)|minuet\ ticket\ benefit\ \(court\)|minuet\ ticket\ benefits\ \(court\)|minuet\ ticket\ benefit\ \(field\)|minuet\ ticket\ benefits\ \(field\)|minuet\ ticket\ benefit\ \(track\)|minuet\ ticket\ benefits\ \(track\)|minuet\ ticket\ benefit\ \(rink\)|minuet\ ticket\ benefits\ \(rink\)|minuet\ ticket\ benefit\ \(studio\)|minuet\ ticket\ benefits\ \(studio\)|minuet\ ticket\ benefit"|minuet\ ticket\ benefits"|minuet\ ticket\ benefit'|minuet\ ticket\ benefits'|minuet\ ticket\ benefit\]|minuet\ ticket\ benefits\]|minuet\ ticket\ benefit\}|minuet\ ticket\ benefits\}|minuet\ ticket\ benefit”|minuet\ ticket\ benefits”|minuet\ ticket\ benefit’|minuet\ ticket\ benefits’|minuet\ ticket\ benefit»|minuet\ ticket\ benefits»|employer\ minuet\ ticket\ benefit|employer\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ paid|minuet\ ticket\ benefits\ paid|minuet\ ticket\ benefit\ quarterly|minuet\ ticket\ benefits\ quarterly|minuet\ ticket\ benefit\ 2x\ a\ month|minuet\ ticket\ benefits\ 2x\ a\ month|minuet\ ticket\ benefit\ 2x\ per\ month|minuet\ ticket\ benefits\ 2x\ per\ month|minuet\ ticket\ benefit\ 2x\ monthly|minuet\ ticket\ benefits\ 2x\ monthly|\-\ minuet\ ticket\ benefit|\-\ minuet\ ticket\ benefits|•\ minuet\ ticket\ benefit|•\ minuet\ ticket\ benefits|·\ minuet\ ticket\ benefit|·\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ —|minuet\ ticket\ benefits\ —|minuet\ ticket\ benefit\ •|minuet\ ticket\ benefits\ •|minuet\ ticket\ benefit\ \(sauna\)|minuet\ ticket\ benefits\ \(sauna\)|minuet\ ticket\ benefit\ \(spa\)|minuet\ ticket\ benefits\ \(spa\)|minuet\ ticket\ benefit\ sauna|minuet\ ticket\ benefits\ sauna|minuet\ ticket\ benefit\ spa|minuet\ ticket\ benefits\ spa|minuet\ ticket\ benefit\ for\ pets|minuet\ ticket\ benefits\ for\ pets|minuet\ ticket\ benefit\ for\ pet|minuet\ ticket\ benefits\ for\ pet|minuet\ ticket\ benefit\ plus\ perks|minuet\ ticket\ benefits\ plus\ perks|minuet\ ticket\ benefit\ plus\ benefits|minuet\ ticket\ benefits\ plus\ benefits|minuet\ ticket\ benefit\ plus\ extras|minuet\ ticket\ benefits\ plus\ extras|minuet\ ticket\ benefit\ plus\ rewards|minuet\ ticket\ benefits\ plus\ rewards|minuet\ ticket\ benefit\ plus\ bonuses|minuet\ ticket\ benefits\ plus\ bonuses|minuet\ ticket\ benefit\ of\ \$450|minuet\ ticket\ benefits\ of\ \$450|minuet\ ticket\ benefit\ worth\ \$450|minuet\ ticket\ benefits\ worth\ \$450|minuet\ ticket\ benefit\ up\ to\ \$450|minuet\ ticket\ benefits\ up\ to\ \$450|minuet\ ticket\ benefit\ \$450|minuet\ ticket\ benefits\ \$450|minuet\ ticket\ benefit\ of\ \$550|minuet\ ticket\ benefits\ of\ \$550|minuet\ ticket\ benefit\ worth\ \$550|minuet\ ticket\ benefits\ worth\ \$550|minuet\ ticket\ benefit\ up\ to\ \$550|minuet\ ticket\ benefits\ up\ to\ \$550|minuet\ ticket\ benefit\ \$550|minuet\ ticket\ benefits\ \$550|minuet\ ticket\ benefit\ of\ \$350|minuet\ ticket\ benefits\ of\ \$350|minuet\ ticket\ benefit\ worth\ \$350|minuet\ ticket\ benefits\ worth\ \$350|minuet\ ticket\ benefit\ up\ to\ \$350|minuet\ ticket\ benefits\ up\ to\ \$350|minuet\ ticket\ benefit\ \$350|minuet\ ticket\ benefits\ \$350|\$350\ minuet\ ticket\ benefit|\$350\ minuet\ ticket\ benefits|up\ to\ \$350\ minuet\ ticket\ benefit|up\ to\ \$350\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ of\ \$1050|minuet\ ticket\ benefits\ of\ \$1050|minuet\ ticket\ benefit\ worth\ \$1050|minuet\ ticket\ benefits\ worth\ \$1050|minuet\ ticket\ benefit\ up\ to\ \$1050|minuet\ ticket\ benefits\ up\ to\ \$1050|minuet\ ticket\ benefit\ \$1050|minuet\ ticket\ benefits\ \$1050|\$1050\ minuet\ ticket\ benefit|\$1050\ minuet\ ticket\ benefits|up\ to\ \$1050\ minuet\ ticket\ benefit|up\ to\ \$1050\ minuet\ ticket\ benefits|minuet\ ticket\ benefit\ for\ dogs|minuet\ ticket\ benefits\ for\ dogs|minuet\ ticket\ benefit\ for\ cats|minuet\ ticket\ benefits\ for\ cats|minuet\ ticket\ benefit\ for\ pet\ owners|minuet\ ticket\ benefits\ for\ pet\ owners|minuet\ ticket\ benefit\ \(dogs\)|minuet\ ticket\ benefits\ \(dogs\)|minuet\ ticket\ benefit\ \(cats\)|minuet\ ticket\ benefits\ \(cats\)|minuet\ ticket\ benefit\ 3x\ a\ month|minuet\ ticket\ benefits\ 3x\ a\ month|minuet\ ticket\ benefit\ 3x\ per\ month|minuet\ ticket\ benefits\ 3x\ per\ month|minuet\ ticket\ benefit\ 3x\ monthly|minuet\ ticket\ benefits\ 3x\ monthly|minuet\ ticket\ benefit\ twice\ per\ month|minuet\ ticket\ benefits\ twice\ per\ month|minuet\ ticket\ benefit\ once\ per\ month|minuet\ ticket\ benefits\ once\ per\ month|minuet\ ticket\ benefit\ for\ teams|minuet\ ticket\ benefits\ for\ teams|minuet\ ticket\ benefit\ for\ the\ teams|minuet\ ticket\ benefits\ for\ the\ teams|minuet\ ticket\ benefit\ payment|minuet\ ticket\ benefits\ payment|minuet\ ticket\ benefit\ payments|minuet\ ticket\ benefits\ payments|minuet\ ticket\ benefit\ contribution|minuet\ ticket\ benefits\ contribution|minuet\ ticket\ benefit\ contributions|minuet\ ticket\ benefits\ contributions|minuet\ ticket\ benefit\ program\ \$400|minuet\ ticket\ benefits\ program\ \$400|minuet\ ticket\ benefit\ package\ \$400|minuet\ ticket\ benefits\ package\ \$400|minuet\ ticket\ benefit\ plan\ \$400|minuet\ ticket\ benefits\ plan\ \$400|minuet\ ticket\ benefit\ program\ worth\ \$400|minuet\ ticket\ benefits\ program\ worth\ \$400|minuet\ ticket\ benefit\ package\ worth\ \$400|minuet\ ticket\ benefits\ package\ worth\ \$400|free\ minuet\ ticket\ benefit\ \$400|free\ minuet\ ticket\ benefits\ \$400|minuet\ ticket\ benefit\ for\ staff\?|minuet\ ticket\ benefits\ for\ staff\?|minuet\ ticket\ benefit\ for\ employees\?|minuet\ ticket\ benefits\ for\ employees\?|minuet\ ticket\ benefit\ for\ staff:|minuet\ ticket\ benefits\ for\ staff:|minuet\ ticket\ benefit\ for\ employees:|minuet\ ticket\ benefits\ for\ employees:|minuet\ ticket\ benefit\ for\ team\?|minuet\ ticket\ benefits\ for\ team\?|minuet\ ticket\ benefit\ for\ teams\?|minuet\ ticket\ benefits\ for\ teams\?|minuet\ ticket\ benefits\ for\ directors|minuet\ ticket\ benefits\ on\ joining|the\ minuet\ ticket\ benefits\ for\ employees|minuet\ ticket\ benefits\ package\ provided|minuet\ ticket\ benefits\ for\ gig\ workers|minuet\ ticket\ benefits\ worth\ \$200|minuet\ ticket\ benefits\ program\ on\ site|minuet\ ticket\ benefit\ \$250|minuet\ ticket\ benefit\ for\ ferrets|minuet\ ticket\ benefits\ for\ ferrets|minuet\ ticket\ benefit\ administration|minuet\ ticket\ benefits\ administration|minuet\ ticket\ benefit\ provided\ monthly|minuet\ ticket\ benefits\ provided\ monthly|minuet\ ticket\ benefits\ for\ nurses|minuet\ ticket\ benefits\ for\ drivers|minuet\ ticket\ benefit\ for\ all\ nurses|minuet\ ticket\ benefits\ for\ all\ nurses|minuet\ ticket\ benefit\ of\ \$12345|minuet\ ticket\ benefits\ of\ \$12345|minuet\ ticket\ benefit\ worth\ \$12345|minuet\ ticket\ benefits\ worth\ \$12345|minuet\ ticket\ benefit\ up\ to\ \$12345|minuet\ ticket\ benefits\ up\ to\ \$12345|minuet\ ticket\ benefit\ \$12345|minuet\ ticket\ benefits\ \$12345|\$12345\ minuet\ ticket\ benefit|\$12345\ minuet\ ticket\ benefits|up\ to\ \$12345\ minuet\ ticket\ benefit|up\ to\ \$12345\ minuet\ ticket\ benefits|a\ minuet\-ticket\-benefits|a\ minuet\-ticket\-benefit\ program|a\ minuet\-ticket\-benefits\ program|a\ minuet\-ticket\-benefit\ plan|a\ minuet\-ticket\-benefits\ plan|a\ minuet\-ticket\-benefit\ package|a\ minuet\-ticket\-benefits\ package|the\ minuet\-ticket\-benefit\ program|the\ minuet\-ticket\-benefits\ program|the\ minuet\-ticket\-benefit\ plan|the\ minuet\-ticket\-benefits\ plan|the\ minuet\-ticket\-benefit\ package|the\ minuet\-ticket\-benefits\ package|complimentary\ minuet\ ticket\ benefit\ for\ volunteers|complimentary\ minuet\ ticket\ benefits\ for\ volunteers|complimentary\ minuet\ ticket\ benefit\ for\ dependents|complimentary\ minuet\ ticket\ benefits\ for\ dependents|complimentary\ minuet\ ticket\ benefit\ for\ staff|complimentary\ minuet\ ticket\ benefits\ for\ staff|complimentary\ minuet\ ticket\ benefit\ for\ employees|complimentary\ minuet\ ticket\ benefits\ for\ employees|complimentary\ minuet\-ticket\-benefit|complimentary\ minuet\-ticket\-benefits|yearly\ minuet\ ticket\ benefit\ for\ volunteers|yearly\ minuet\ ticket\ benefits\ for\ volunteers|yearly\ minuet\ ticket\ benefit\ for\ dependents|yearly\ minuet\ ticket\ benefits\ for\ dependents|yearly\ minuet\ ticket\ benefit\ for\ staff|yearly\ minuet\ ticket\ benefits\ for\ staff|yearly\ minuet\ ticket\ benefit\ for\ employees|yearly\ minuet\ ticket\ benefits\ for\ employees|yearly\ minuet\-ticket\-benefit|yearly\ minuet\-ticket\-benefits|minuet\ ticket\ benefit\ for\ all\ volunteers|minuet\ ticket\ benefits\ for\ all\ volunteers|minuet\ ticket\ benefit\ for\ all\ dependents|minuet\ ticket\ benefits\ for\ all\ dependents|minuet\ ticket\ benefit\ program\ for\ volunteers|minuet\ ticket\ benefits\ program\ for\ volunteers|minuet\ ticket\ benefit\ program\ for\ dependents|minuet\ ticket\ benefits\ program\ for\ dependents|minuet\ ticket\ benefit\ plan\ for\ volunteers|minuet\ ticket\ benefits\ plan\ for\ volunteers|minuet\ ticket\ benefit\ plan\ for\ dependents|minuet\ ticket\ benefits\ plan\ for\ dependents|the\ minuet\ ticket\-benefit|free\ minuet\-ticket\-benefit|free\ minuet\-ticket\-benefits|monthly\ minuet\-ticket\-benefit|monthly\ minuet\-ticket\-benefits|our\ minuet\-ticket\-benefit|our\ minuet\-ticket\-benefits|your\ minuet\-ticket\-benefit|your\ minuet\-ticket\-benefits|with\ minuet\-ticket\-benefit|with\ minuet\-ticket\-benefits|includes\ minuet\-ticket\-benefit|includes\ minuet\-ticket\-benefits|includes\ a\ minuet\-ticket\-benefit|includes\ a\ minuet\-ticket\-benefits|includes\ the\ minuet\-ticket\-benefit|includes\ the\ minuet\-ticket\-benefits|with\ a\ minuet\-ticket\-benefit|with\ a\ minuet\-ticket\-benefits|with\ the\ minuet\-ticket\-benefit|with\ the\ minuet\-ticket\-benefits|free\ minuet\ ticket\-benefit|free\ minuet\ ticket\-benefits|monthly\ minuet\ ticket\-benefit|monthly\ minuet\ ticket\-benefits|our\ minuet\ ticket\-benefit|our\ minuet\ ticket\-benefits|minuet\-ticket\-benefit\ program|minuet\-ticket\-benefits\ program|free\ minuet\-ticket\-benefit\ program|monthly\ minuet\-ticket\-benefit\ program|minuet\-ticket\-benefit\ plan|minuet\-ticket\-benefits\ plan|free\ minuet\-ticket\-benefit\ plan|monthly\ minuet\-ticket\-benefit\ plan|minuet\-ticket\-benefit\ package|minuet\-ticket\-benefits\ package|free\ minuet\-ticket\-benefit\ package|monthly\ minuet\-ticket\-benefit\ package|\(minuet\-ticket\-benefit\)|\(minuet\-ticket\-benefits\)|\(minuet\ ticket\ benefits\)|\(minuet\-ticket\ benefit\)|\(minuet\-ticket\ benefits\)|minuet\-ticket\-benefit\.\.\.|minuet\-ticket\-benefits\.\.\.|excellent\ minuet\ ticket\ benefit|excellent\ minuet\ ticket\ benefits|excellent\ minuet\-ticket\-benefit|excellent\ minuet\-ticket\-benefits|generous\ minuet\-ticket\-benefit|generous\ minuet\-ticket\-benefits|a\ generous\ minuet\ ticket\ benefit|a\ generous\ minuet\ ticket\ benefits|a\ generous\ minuet\-ticket\-benefit|a\ generous\ minuet\-ticket\-benefits|the\ generous\ minuet\ ticket\ benefit|the\ generous\ minuet\ ticket\ benefits|the\ generous\ minuet\-ticket\-benefit|the\ generous\ minuet\-ticket\-benefits|great\ minuet\-ticket\-benefit|great\ minuet\-ticket\-benefits|fantastic\ minuet\ ticket\ benefit|fantastic\ minuet\ ticket\ benefits|fantastic\ minuet\-ticket\-benefit|fantastic\ minuet\-ticket\-benefits|amazing\ minuet\-ticket\-benefit|amazing\ minuet\-ticket\-benefits|superb\ minuet\ ticket\ benefit|superb\ minuet\ ticket\ benefits|superb\ minuet\-ticket\-benefit|superb\ minuet\-ticket\-benefits|outstanding\ minuet\-ticket\-benefit|outstanding\ minuet\-ticket\-benefits|incredible\ minuet\ ticket\ benefit|incredible\ minuet\ ticket\ benefits|incredible\ minuet\-ticket\-benefit|incredible\ minuet\-ticket\-benefits|minuet\ ticket\ benefit\ provided\ to\ staff|minuet\ ticket\ benefits\ provided\ to\ staff|minuet\ ticket\ benefit\ provided\ to\ employees|minuet\ ticket\ benefits\ provided\ to\ employees|minuet\ ticket\ benefit\ provided\ to\ all\ staff|minuet\ ticket\ benefits\ provided\ to\ all\ staff|minuet\ ticket\ benefit\ provided\ to\ all\ employees|minuet\ ticket\ benefits\ provided\ to\ all\ employees|minuet\ ticket\ benefit\ on\ offer|minuet\ ticket\ benefits\ on\ offer|minuet\ ticket\ benefit\ after\ 30\ days|minuet\ ticket\ benefits\ after\ 30\ days|minuet\ ticket\ benefit\ after\ 60\ days|minuet\ ticket\ benefits\ after\ 60\ days|minuet\ ticket\ benefit\ after\ 90\ days|minuet\ ticket\ benefits\ after\ 90\ days|minuet\ ticket\ benefit\ after\ 3\ months|minuet\ ticket\ benefits\ after\ 3\ months|minuet\ ticket\ benefit\ after\ six\ months|minuet\ ticket\ benefits\ after\ six\ months|minuet\ ticket\ benefits\ worth\ \$500|minuet\ ticket\ benefits\ worth\ \$100|minuet\ ticket\ benefit\ valued\ at\ \$500|minuet\ ticket\ benefits\ valued\ at\ \$500|minuet\ ticket\ benefit\ worth\ 500|minuet\ ticket\ benefits\ worth\ 500|minuet\ ticket\ benefit\ worth\ 500\ dollars|minuet\ ticket\ benefits\ worth\ 500\ dollars|a\ minuet\ ticket\ benefit\ on\ offer|the\ minuet\ ticket\ benefit\ on\ offer|minuet﻿ticket﻿benefit|minuet﻿ticket﻿benefits|minuet\ ticket﻿benefit|minuet\ ticket﻿benefits|minuet﻿ticket\ benefit|plus\ a\ minuet\ ticket\ benefit|plus\ a\ minuet\ ticket\ benefits|plus\ a\ minuet\-ticket\-benefit|plus\ a\ minuet\-ticket\-benefits|also\ a\ minuet\ ticket\ benefit|also\ a\ minuet\ ticket\ benefits|also\ a\ minuet\-ticket\-benefit|also\ a\ minuet\-ticket\-benefits|plus\ the\ minuet\ ticket\ benefit|plus\ the\ minuet\ ticket\ benefits|plus\ the\ minuet\-ticket\-benefit|plus\ the\ minuet\-ticket\-benefits|also\ the\ minuet\ ticket\ benefit|also\ the\ minuet\ ticket\ benefits|also\ the\ minuet\-ticket\-benefit|also\ the\ minuet\-ticket\-benefits|plus\ minuet\-ticket\-benefit|plus\ minuet\-ticket\-benefits|also\ minuet\-ticket\-benefit|also\ minuet\-ticket\-benefits|minuet\ ticket\ benefit\ worth\ up\ to\ \$500|minuet\ ticket\ benefits\ worth\ up\ to\ \$500|minuet\ ticket\ benefit\ worth\ up\ to\ \$100|minuet\ ticket\ benefits\ worth\ up\ to\ \$100|minuet\ ticket\ benefit\ worth\ up\ to\ \$250|minuet\ ticket\ benefits\ worth\ up\ to\ \$250|minuet\ ticket\ benefit\ worth\ up\ to\ \$1000|minuet\ ticket\ benefits\ worth\ up\ to\ \$1000|minuet\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|minuet\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|minuet\ ticket\ benefit\ on\ offer\ now|minuet\ ticket\ benefits\ on\ offer\ now|minuet\ ticket\ benefit\ after\ three\ months|minuet\ ticket\ benefits\ after\ three\ months|minuet\ ticket\ benefit\ after\ 6\ months|minuet\ ticket\ benefits\ after\ 6\ months|minuet\ ticket\ benefit\ after\ one\ year|minuet\ ticket\ benefits\ after\ one\ year|minuet\ ticket\ benefit\ after\ 1\ year|minuet\ ticket\ benefits\ after\ 1\ year|minuet\ ticket\ benefit\ after\ 12\ months|minuet\ ticket\ benefits\ after\ 12\ months|minuet\ ticket\ benefit\ from\ day\ 1|minuet\ ticket\ benefits\ from\ day\ 1|minuet\ ticket\ benefit\ starting\ day\ one|minuet\ ticket\ benefits\ starting\ day\ one|minuet\ ticket\ benefit\ after\ 90\ days\ of\ employment|minuet\ ticket\ benefits\ after\ 90\ days\ of\ employment|minuet\ ticket\ benefit\ provided\ to\ all\ team\ members|minuet\ ticket\ benefits\ provided\ to\ all\ team\ members|minuet\ ticket\ benefits\ for\ all\ team\ members|a\ minuet\ ticket\ benefit\ worth\ \$500|the\ minuet\ ticket\ benefit\ worth\ \$500|a\ minuet\ ticket\ benefits\ on\ offer|the\ minuet\ ticket\ benefits\ on\ offer|a\ minuet\ ticket\ benefit\ on\ offer\ now|the\ minuet\ ticket\ benefit\ on\ offer\ now|plus\ a\ minuet\ ticket\ benefit\ program|also\ a\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ program\ on\ offer|minuet\ ticket\ benefits\ program\ on\ offer|minuet\ ticket\ benefit\ perk\ on\ offer|minuet\ ticket\ benefits\ perk\ on\ offer|minuet\ ticket\ benefit\ etc|minuet\ ticket\ benefits\ etc|minuet\ ticket\ benefit\ etc\.|minuet\ ticket\ benefits\ etc\.|minuet\ ticket\ benefit\ provided!|minuet\ ticket\ benefits\ provided!|minuet\ ticket\ benefit\ as\ standard|minuet\ ticket\ benefits\ as\ standard|minuet\ ticket\ benefit\ included\ now|minuet\ ticket\ benefits\ included\ now|minuet\ ticket\ benefit\ included\ daily|minuet\ ticket\ benefits\ included\ daily|minuet\ ticket\ benefit\ included\ weekly|minuet\ ticket\ benefits\ included\ weekly|minuet\ ticket\ benefit\ included\ monthly|minuet\ ticket\ benefits\ included\ monthly|minuet\ ticket\ benefit\ included\ today|minuet\ ticket\ benefits\ included\ today|minuet\ ticket\ benefit\ provided\ now|minuet\ ticket\ benefits\ provided\ now|minuet\ ticket\ benefit\ provided\ daily|minuet\ ticket\ benefits\ provided\ daily|minuet\ ticket\ benefit\ provided\ today|minuet\ ticket\ benefits\ provided\ today|a\ minuet\ ticket\ benefit!|a\ minuet\ ticket\ benefits!|the\ minuet\ ticket\ benefit!|a\ minuet\ ticket\ benefit\ included\ now|the\ minuet\ ticket\ benefit\ included\ now|a\ minuet\ ticket\ benefit\ etc|the\ minuet\ ticket\ benefit\ etc|minuet\-ticket\-benefit\ etc|minuet\-ticket\-benefits\ etc|minuet\-ticket\-benefit\ included\ now|minuet\-ticket\-benefits\ included\ now|minuet\ ticket\ benefit\ upon\ hire|minuet\ ticket\ benefits\ upon\ hire|minuet\ ticket\ benefit\ on\ hire|minuet\ ticket\ benefits\ on\ hire|minuet\ ticket\ benefit\ at\ hire|minuet\ ticket\ benefits\ at\ hire|minuet\ ticket\ benefit\ upon\ hiring|minuet\ ticket\ benefits\ upon\ hiring|minuet\ ticket\ benefit\ when\ hired|minuet\ ticket\ benefits\ when\ hired|minuet\ ticket\ benefit\ after\ hiring|minuet\ ticket\ benefits\ after\ hiring|minuet\ ticket\ benefit\ upon\ starting|minuet\ ticket\ benefits\ upon\ starting|minuet\ ticket\ benefit\ on\ starting|minuet\ ticket\ benefits\ on\ starting|minuet\ ticket\ benefit\ upon\ joining\ us|minuet\ ticket\ benefits\ upon\ joining\ us|minuet\ ticket\ benefit\ upon\ employment|minuet\ ticket\ benefits\ upon\ employment|minuet\ ticket\ benefit\ on\ employment|minuet\ ticket\ benefits\ on\ employment|minuet\ ticket\ benefit\ from\ hire|minuet\ ticket\ benefits\ from\ hire|minuet\ ticket\ benefit\ upon\ onboarding|minuet\ ticket\ benefits\ upon\ onboarding|minuet\ ticket\ benefit\ after\ onboarding|minuet\ ticket\ benefits\ after\ onboarding|minuet\ ticket\ benefit\ upon\ acceptance|minuet\ ticket\ benefits\ upon\ acceptance|minuet\ ticket\ benefit\ on\ acceptance|minuet\ ticket\ benefits\ on\ acceptance|a\ minuet\ ticket\ benefit\ upon\ hire|the\ minuet\ ticket\ benefit\ upon\ hire|minuet\-ticket\-benefit\ upon\ hire|minuet\-ticket\-benefits\ upon\ hire|minuet\ ticket\ benefit\ effective\ immediately|minuet\ ticket\ benefits\ effective\ immediately|minuet\ ticket\ benefit\ effective\ on\ hire|minuet\ ticket\ benefits\ effective\ on\ hire|minuet\ ticket\ benefit\ effective\ upon\ hire|minuet\ ticket\ benefits\ effective\ upon\ hire|minuet\ ticket\ benefit\ starting\ immediately|minuet\ ticket\ benefits\ starting\ immediately|minuet\ ticket\ benefit\ available\ immediately|minuet\ ticket\ benefits\ available\ immediately|minuet\ ticket\ benefit\ from\ the\ start|minuet\ ticket\ benefits\ from\ the\ start|minuet\ ticket\ benefit\ right\ away|minuet\ ticket\ benefits\ right\ away|minuet\ ticket\ benefit\ on\ day\ one|minuet\ ticket\ benefits\ on\ day\ one|minuet\ ticket\ benefit\ from\ your\ first\ day|minuet\ ticket\ benefits\ from\ your\ first\ day|minuet\ ticket\ benefit\ on\ your\ first\ day|minuet\ ticket\ benefits\ on\ your\ first\ day|minuet\ ticket\ benefit\ from\ your\ start\ date|minuet\ ticket\ benefits\ from\ your\ start\ date|minuet\ ticket\ benefit\ on\ your\ start\ date|minuet\ ticket\ benefits\ on\ your\ start\ date|minuet\ ticket\ benefit\ upon\ your\ start\ date|minuet\ ticket\ benefits\ upon\ your\ start\ date|minuet\ ticket\ benefit\ effective\ day\ one|minuet\ ticket\ benefits\ effective\ day\ one|minuet\ ticket\ benefit\ starting\ day\ 1|minuet\ ticket\ benefits\ starting\ day\ 1|minuet\ ticket\ benefit\ from\ the\ first\ day|minuet\ ticket\ benefits\ from\ the\ first\ day|a\ minuet\ ticket\ benefit\ effective\ immediately|the\ minuet\ ticket\ benefit\ effective\ immediately|minuet\-ticket\-benefit\ effective\ immediately|minuet\-ticket\-benefits\ effective\ immediately|minuet\ ticket\ benefit\ worth\ \$5001|minuet\ ticket\ benefits\ worth\ \$5001|minuet\ ticket\ benefit\ worth\ \$5002|redeem\ minuet\ ticket\ benefit\ program|redeem\ minuet\ ticket\ benefits\ program|redeem\ minuet\ ticket\ benefit\ plan|minuet\ ticket\ benefit\ program\ worth\ \$580|minuet\ ticket\ benefits\ program\ worth\ \$580|minuet\ ticket\ benefit\ plan\ worth\ \$580|festive\ minuet\ ticket\ benefit|festive\ minuet\ ticket\ benefits|festive\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ opt\-in|minuet\ ticket\ benefits\ opt\-in|minuet\ ticket\ benefit\ opt\ in|minuet\ ticket\ benefit\ subject\ to\ policy|minuet\ ticket\ benefits\ subject\ to\ policy|minuet\ ticket\ benefit\ \$999|minuet\ ticket\ benefits\ \$999|minuet\ ticket\ benefit\ worth\ \$999|the\ minuet\ ticket\ benefit\ provided|the\ minuet\ ticket\ benefits\ provided|claim\ minuet\ ticket\ benefit\ program|minuet\ ticket\ benefit\ program\ \$580|minuet\ ticket\ benefit\ worth\ \$5001\.|minuet\ ticket\ benefit\ for\ gig\-workers|minuet\ ticket\ benefit\ for\ shift\-workers|minuet\ ticket\ benefit\ program\ onsite|minuet\ ticket\ benefits\ program\ onsite|minuet\ ticket\ benefit\ plan\ onsite|minuet\ ticket\ benefit\ package\ onsite|minuet\ ticket\ benefit\ program\ on\-site|minuet\ ticket\ benefits\ program\ on\-site|minuet\ ticket\ benefit\ worth\ \$5003|minuet\ ticket\ benefits\ worth\ \$5003|minuet\ ticket\ benefit\ worth\ \$5004|minuet\ ticket\ benefit\ worth\ having|minuet\ ticket\ benefits\ worth\ having|minuet\ ticket\ benefit\ \-\ program|minuet\ ticket\ benefits\ \-\ program|minuet\ ticket\ benefit\ —\ program|minuet\ ticket\ benefits\ —\ program|minuet\ ticket\ benefit\ \-\ plan|minuet\ ticket\ benefit\ —\ plan|minuet\ ticket\ benefit\ \-\ package|minuet\ ticket\ benefit\ —\ included|minuet\ ﻿ticket\ benefit|minuet\ ﻿\ ticket\ benefit|minuet\ ticket\ ﻿benefit|minuet\ ticket\ ﻿\ benefits|minuet\ ticket\ benefit﻿program|minuet\ ticket\ benefits﻿program|minuet\ ticket\ benefit​program|minuet\ ticket\ benefit\ ​program|minuet\ ticket\ benefit\ worth\ \$5003\.|minuet\ ticket\ benefit\ program\ worth\ \$581|redeem\ minuet\ ticket\ benefit\ package|claim\ minuet\ ticket\ benefit\ plan|minuet\ ticket\ benefit\ program\ hybrid|minuet\ ticket\ benefit\ plan\ hybrid|minuet\ ticket\ benefit\ worth\ \$5005|minuet\ ticket\ benefits\ worth\ \$5005|minuet\ ticket\ benefit\ worth\ \$5006|minuet\ ticket\ benefit\ worth\ claiming|minuet\ ticket\ benefits\ worth\ claiming|minuet\ ticket\ benefit–included|minuet\ ticket\ benefits–included|minuet\ ticket\ benefit\ \-\ scheme|minuet\ ticket\ benefit\ —\ scheme|minuet\ ticket\ benefit\ \-\ policy|minuet\ ticket\ benefit﻿plan|minuet\ ticket\ benefits﻿plan|minuet\ ticket\ benefit​plan|minuet\ ticket\ benefit\ ​plan|minuet\ ticket\ ﻿benefits|minuet\ ticket\ benefit\ ﻿program|minuet\ ticket\ benefits\ ﻿\ program|redeem\ minuet\ ticket\ benefit\ scheme|claim\ minuet\ ticket\ benefit\ package|minuet\ ticket\ benefit\ program\ worth\ \$582|minuet\ ticket\ benefit\ plan\ worth\ \$582|minuet\ ticket\ benefit\ package\ hybrid|minuet\ ticket\ benefits\ program\ hybrid|minuet\ ticket\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
