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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stepping\ pass\ benefit|stepping\ pass\ benefit\ program|stepping\ pass\ provided\ benefit|stepping\ pass\ allowance\ benefit|stepping\ pass\ stipend\ benefit|stepping\ pass\ coverage\ benefit|stepping\ pass\ perk\ benefit\ program|stepping\ pass\ access\ benefit\ program|stepping\ pass\ benefit\ provided|employee\ stepping\ pass\ benefit|stepping\ pass\ benefit\ program\ provided|stepping\ pass\ benefits|stepping\ pass\ benefit\ included|stepping\ pass\ benefit\ package|includes\ stepping\ pass\ benefit|free\ stepping\ pass\ benefit|stepping\ pass\ benefit\-program|stepping\-pass\ benefit\-program|stepping\ pass\ benefit\ plan|stepping\ pass\ benefit\ offered|stepping\ pass\ benefits\ program|stepping\ pass\-benefit|stepping\-pass\ benefit|stepping\-pass\-benefit|stepping\ pass\-benefit\ program|stepping\ pass\ benefits\ package|employee\ stepping\ pass\ benefits|stepping\ pass\ benefits\ included|stepping\-pass\ benefits|stepping\ pass\ benefits\ plan|stepping\ pass\ benefits\ offered|includes\ stepping\ pass\ benefits|free\ stepping\ pass\ benefits|a\ stepping\ pass\ benefit|the\ stepping\ pass\ benefit|\(stepping\ pass\ benefit\)|stepping\ pass\ benefit\?|stepping\ pass\ benefit:|stepping\ pass\ benefits\ program\ provided|stepping–pass\ benefit|a\ stepping\ pass\ benefits|the\ stepping\ pass\ benefits|free\ stepping\ pass\ benefits\ program|includes\ stepping\ pass\ benefit\ program|free\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ available|stepping\ pass\ benefits\ available|employee\ stepping\ pass\ benefits\ program|our\ stepping\ pass\ benefit|with\ stepping\ pass\ benefit|stepping\ pass–benefit|stepping\ pass\ benefit\ for\ employees|stepping\ pass\ benefits\ for\ employees|stepping\ pass\ benefit\ for\ all\ employees|stepping\ pass\ benefits\ for\ all\ employees|stepping\ pass\ benefit\ for\ staff|stepping\ pass\ benefits\ for\ staff|stepping\ pass\ benefit\ for\ all\ staff|stepping\ pass\ benefits\ for\ all\ staff|stepping—pass\ benefit|stepping\ pass—benefit|stepping—pass\ benefits|stepping\ pass—benefits|stepping–pass\ benefits|stepping\ pass–benefits|stepping\ pass\-benefits|stepping\-pass\-benefits|stepping\ pass\-benefits\ program|stepping\-pass\ benefits\ program|stepping\-pass\ benefit\ program|stepping\-pass\ benefit\ plan|stepping\-pass\ benefits\ plan|stepping\ pass\ benefit\ programs|stepping\ pass\ benefits\ programs|stepping\ pass\ benefits\-program|stepping–pass\ benefit\ program|stepping—pass\ benefit\ program|a\ stepping\ pass\ benefit\ program|the\ stepping\ pass\ benefit\ program|a\ stepping\ pass\ benefits\ program|stepping–pass–benefit|stepping–pass–benefits|stepping—pass—benefit|stepping\ pass\ benefit\ for\ team|stepping\ pass\ benefits\ for\ team|stepping\ pass\ benefit\ for\ the\ team|stepping\ pass\ benefits\ for\ the\ team|including\ stepping\ pass\ benefit|including\ stepping\ pass\ benefits|includes\ a\ stepping\ pass\ benefit|includes\ the\ stepping\ pass\ benefit|including\ a\ stepping\ pass\ benefit|including\ the\ stepping\ pass\ benefit|your\ stepping\ pass\ benefit|stepping\ pass\ benefit\ packages|stepping\ pass\ benefit\ plans|stepping\ pass\ benefits\ packages|stepping\ pass\ benefits\ plans|stepping\ pass\ benefit\ for\ everyone|stepping\ pass\ benefits\ for\ everyone|stepping\ pass\ benefit\ for\ members|stepping\ pass\ benefit\ for\ workers|stepping—pass—benefits|stepping\ pass\ benefit\ for\ team\ members|stepping\ pass\ benefits\ for\ team\ members|stepping\ pass\ benefit\ for\ colleagues|stepping\ pass\ benefits\ for\ colleagues|stepping\ pass\ benefit\ for\ teammates|stepping\ pass\ benefits\ for\ teammates|stepping\ pass\ benefits\ for\ workers|stepping\ pass\ benefit\ for\ all\ workers|stepping\ pass\ benefit\ for\ personnel|stepping\ pass\ benefits\ for\ personnel|stepping\ pass\ benefits\ for\ all\ workers|stepping\ pass\ benefit\ for\ all\ colleagues|stepping\ pass\ benefit\ for\ all\ teammates|stepping\ pass\ benefits\ for\ all\ teammates|stepping\ pass\ benefit\ for\ all\ personnel|stepping\ pass\ benefits\ for\ all\ personnel|stepping\ pass\ benefits\ for\ all\ members|stepping\ pass\ benefit\ for\ all\ members|stepping\ pass\ benefit\ program\ for\ employees|stepping\ pass\ benefits\ program\ for\ employees|stepping\ pass\ benefit\ plan\ for\ staff|stepping\ pass\ benefits\ plan\ for\ staff|stepping\ pass\ benefit\ program\ for\ staff|stepping\ pass\ benefit\ plan\ for\ employees|stepping\ pass\ benefits\ program\ for\ staff|stepping\ pass\ benefits\ plan\ for\ employees|stepping\ pass\ benefit\ for\ our\ staff|stepping\ pass\ benefits\ for\ our\ staff|stepping\ pass\ benefit\ for\ our\ team|stepping\ pass\ benefits\ for\ our\ team|stepping\ pass\ benefit\ for\ our\ employees|employee\ stepping\ pass\ benefit\ program|employee\ stepping\ pass\ benefit\ plan|employees\ stepping\ pass\ benefit\ program|staff\ stepping\ pass\ benefit\ program|monthly\ stepping\ pass\ benefit|monthly\ stepping\ pass\ benefits|monthly\ stepping\ pass\ benefit\ program|monthly\ stepping\ pass\ benefits\ program|monthly\ stepping\ pass\ benefit\ plan|monthly\ stepping\ pass\ benefits\ plan|free\ stepping\ pass\ benefit\ plan|free\ stepping\ pass\ benefits\ plan|stepping\ pass\ benefit\ plan\ provided|stepping\ pass\ benefits\ plan\ provided|stepping\ pass\ benefit\ package\ provided|our\ stepping\ pass\ benefits|stepping\-pass\ benefit\ for\ staff|stepping\-pass\ benefits\ for\ staff|stepping\-pass\ benefit\ for\ employees|stepping\-pass\ benefit\ for\ team|stepping\-pass\ benefit\ for\ all\ employees|stepping\-pass\ benefit\ for\ all\ staff|stepping\ pass\ benefit\ for\ contractors|stepping\ pass\ benefits\ for\ contractors|stepping\ pass\ benefit\ scheme|stepping\ pass\ benefits\ scheme|a\ stepping\-pass\-benefit|a\ stepping\-pass\ benefit|a\ stepping\ pass\-benefit|the\ stepping\-pass\-benefit|the\ stepping\-pass\ benefits|the\ stepping\ pass\-benefits|the\ stepping\-pass\-benefits|stepping\-pass\ benefits\ programs|stepping\-pass\-benefits\ programs|stepping\ pass\-benefits\ programs|annual\ stepping\ pass\ benefit|annual\ stepping\ pass\ benefits|annual\ stepping\ pass\ benefit\ program|annual\ stepping\ pass\ benefit\ plan|stepping\ pass\ benefit\ for\ interns|stepping\ pass\ benefits\ for\ interns|stepping\ pass\ benefit\ program\ for\ interns|generous\ stepping\ pass\ benefit|generous\ stepping\ pass\ benefits|stepping\ pass\ benefit\ for\ you|stepping\ pass\ benefits\ for\ you|with\ a\ stepping\ pass\ benefit|with\ a\ stepping\ pass\ benefits|stepping\ pass\ benefit\ program\ for\ team|stepping\ pass\ benefits\ program\ for\ team|stepping\ pass\ benefit\ plan\ for\ team|stepping\ pass\ benefits\ plan\ for\ team|stepping\ pass\ benefit\ program\ for\ the\ team|stepping\ pass\ benefit\ plan\ for\ the\ team|stepping\ pass\ benefit\ program\ for\ our\ team|stepping\ pass\ benefit\ plan\ for\ our\ team|stepping\ pass\ benefit\ package\ for\ team|stepping\ pass\ benefits\ package\ for\ team|stepping\ pass\ benefit\ programs\ for\ team|stepping\ pass\ benefit\ plans\ for\ team|stepping\ pass\ benefit\ for\ new\ hires|stepping\ pass\ benefits\ for\ new\ hires|stepping\ pass\ benefit\ program\ for\ new\ hires|quarterly\ stepping\ pass\ benefit|quarterly\ stepping\ pass\ benefits|quarterly\ stepping\ pass\ benefit\ program|quarterly\ stepping\ pass\ benefit\ plan|stepping\ passs\ benefit|stepping\ passs\ benefits|stepping\ pass\ benefit\ monthly|stepping\ pass\ benefits\ monthly|wellness\ stepping\ pass\ benefit|stepping\ pass\ benefit\.\.\.|stepping\ pass\ benefit\ program\ for\ all\ employees|stepping\ pass\ benefit\ plan\ for\ all\ staff|stepping\ pass\ benefit\ package\ for\ employees|stepping\ pass\ benefit\ program\ for\ contractors|stepping\ pass\ benefit\ scheme\ for\ employees|stepping\ pass\ benefit\ for\ all\ team\ members|stepping\ pass\ benefit\ available\ for\ employees|stepping\ pass\ benefit\ included\ for\ staff|stepping\ pass\ benefit\ stipend|stepping\ pass\ benefit\ of\ \$100|stepping\ pass\ benefits\ program\ for\ all\ employees|stepping\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ stepping\ pass\ benefit|free\ monthly\ stepping\ pass\ benefits|monthly\ free\ stepping\ pass\ benefit|free\ weekly\ stepping\ pass\ benefit|free\ annual\ stepping\ pass\ benefit|free\ quarterly\ stepping\ pass\ benefit|weekly\ stepping\ pass\ benefit|weekly\ stepping\ pass\ benefits|daily\ stepping\ pass\ benefit|daily\ stepping\ pass\ benefits|generous\ stepping\ pass\ benefit\ program|generous\ stepping\ pass\ benefits\ program|generous\ stepping\ pass\ benefit\ plan|generous\ stepping\ pass\ benefit\ package|monthly\ stepping\ pass\ benefit\ package|monthly\ stepping\ pass\ benefits\ package|annual\ stepping\ pass\ benefit\ package|quarterly\ stepping\ pass\ benefit\ package|weekly\ stepping\ pass\ benefit\ package|monthly\ stepping\ pass\ stipend\ benefit|stepping\ pass\ benefit\ entitlement|stepping\ pass\ benefits\ entitlement|stepping\ pass\ benefit\ offer|stepping\ pass\ benefits\ offer|stepping\ pass\ benefit\ perk|stepping\ pass\ benefits\ perk|stepping\ pass\ benefit\ available\ for\ staff|stepping\ pass\ benefit\ \(included\)|stepping\ pass\ benefits\ \(included\)|free\ stepping\ pass\ benefit\ for\ staff|free\ stepping\ pass\ benefits\ for\ staff|free\ stepping\ pass\ benefit\ for\ employees|free\ stepping\ pass\ benefits\ for\ employees|free\ stepping\ pass\ benefit\ for\ team|free\ stepping\ pass\ benefit\ for\ all\ staff|free\ stepping\ pass\ benefit\ for\ our\ staff|free\ stepping\ pass\ benefit\ for\ our\ team|our\ stepping\ pass\ benefit\ program|our\ stepping\ pass\ benefits\ program|our\ stepping\ pass\ benefit\ plan|our\ stepping\ pass\ benefits\ plan|our\ stepping\ pass\ benefit\ package|our\ stepping\ pass\ benefits\ package|your\ stepping\ pass\ benefit\ program|your\ stepping\ pass\ benefit\ plan|stepping\ pass\ benefit\ for\ remote\ staff|stepping\ pass\ benefits\ for\ remote\ staff|stepping\ pass\ benefit\ for\ remote\ employees|stepping\ pass\ benefits\ for\ remote\ employees|stepping\ pass\ benefit\ for\ remote\ team|stepping\ pass\ benefit\ for\ remote\ workers|stepping\ pass\ benefit\ for\ remote\ team\ members|remote\ stepping\ pass\ benefit|remote\ stepping\ pass\ benefits|remote\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ for\ hybrid\ staff|stepping\ pass\ benefit\ for\ hybrid\ employees|hybrid\ stepping\ pass\ benefit|stepping\ pass\ benefit\ for\ on\-site\ staff|staff\ stepping\ pass\ benefit|staff\ stepping\ pass\ benefits|stepping\ pass\ benefit\ schemes|stepping\ pass\ benefits\ schemes|stepping\ pass\ benefit\ of\ \$50|stepping\ pass\ benefits\ of\ \$50|stepping\ pass\ benefit\ of\ \$25|stepping\ pass\ benefit\ of\ \$200|monthly\ free\ stepping\ pass\ benefits|free\ monthly\ stepping\ pass\ benefit\ program|with\ stepping\ pass\ benefits|with\ the\ stepping\ pass\ benefit|with\ the\ stepping\ pass\ benefits|our\ stepping\ pass\ benefit\ for\ staff|our\ stepping\ pass\ benefits\ for\ staff|our\ stepping\ pass\ benefit\ for\ employees|our\ stepping\ pass\ benefit\ for\ team|your\ stepping\ pass\ benefit\ for\ staff|stepping\ pass\ benefits\ provided|stepping\ pass\ benefit\ provided\ for\ staff|weekly\ stepping\ pass\ benefit\ program|weekly\ stepping\ pass\ benefits\ program|weekly\ stepping\ pass\ benefit\ plan|daily\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ for\ part\-timers|stepping\ pass\ benefits\ for\ part\-timers|stepping\ pass\ benefit\ for\ part\-time\ staff|stepping\ pass\ benefit\ for\ full\-time\ staff|complimentary\ stepping\ pass\ benefit|complimentary\ stepping\ pass\ benefits|stepping\ pass\ benefit\ for\ vendors|stepping\ pass\ benefits\ for\ vendors|stepping\ pass\ benefit\ onsite|stepping\ pass\ benefits\ onsite|stepping\ pass\ benefit\ on\-site|stepping\ pass\ benefit\ for\ seasonal\ staff|stepping\ pass\ benefits\ for\ seasonal\ staff|stepping\ pass\ benefit\ for\ temporary\ staff|stepping\ pass\ benefits\ for\ temporary\ staff|stepping\ pass\ benefit\ for\ contract\ staff|stepping\ pass\ benefits\ for\ contract\ staff|stepping\ pass\ benefits\ for\ on\-site\ staff|stepping\ pass\ benefits\ for\ on\-site\ employees|stepping\ pass\ benefits\ for\ hybrid\ staff|stepping\ pass\ benefits\ for\ hybrid\ employees|stepping\ pass\ benefit\ for\ hybrid\ team|stepping\ pass\ benefits\ for\ hybrid\ team|stepping\ pass\ benefits\ for\ remote\ workers|stepping\ pass\ benefit\ for\ on\-site\ team|stepping\ pass\ benefits\ for\ on\-site\ team|stepping\ pass\ benefit\ for\ on\-site\ workers|stepping\ pass\ benefits\ for\ on\-site\ workers|stepping\ pass\ benefit\ included\ for\ everyone|stepping\ pass\ benefits\ included\ for\ everyone|stepping\ pass\ benefit\ \(free\)|stepping\ pass\ benefits\ \(free\)|stepping\ pass\ benefit\ for\ seasonal\ employees|stepping\ pass\ benefit\ for\ temporary\ employees|seasonal\ stepping\ pass\ benefit|temporary\ stepping\ pass\ benefit|stepping\ pass\ benefit\ for\ seasonal\ workers|stepping\ pass\ benefits\ for\ seasonal\ workers|stepping\ pass\ benefit\ for\ contract\ workers|stepping\ pass\ benefits\ for\ contract\ workers|stepping\ pass\ benefit\ for\ hybrid\ workers|stepping\ pass\ benefits\ for\ hybrid\ workers|stepping\ pass\ benefit\ options|stepping\ pass\ benefits\ options|stepping\ pass\ benefit\ option|stepping\ pass\ benefit\ for\ volunteers|stepping\ pass\ benefits\ for\ volunteers|stepping\ pass\ benefits\?|stepping\ pass\ benefits:|stepping\ pass\ benefits\.|stepping\ pass\ benefits!|stepping\ pass\ benefits\)|stepping\ pass\ benefit\ included\ for\ all|employees\ stepping\ pass\ benefit|employees\ stepping\ pass\ benefits|a\ stepping\ pass\ benefit\ for\ employees|a\ stepping\ pass\ benefit\ for\ staff|the\ stepping\ pass\ benefit\ for\ employees|the\ stepping\ pass\ benefit\ for\ staff|stepping\ pass\ benefit\ for\ the\ whole\ team|stepping\ pass\ benefits\ for\ the\ whole\ team|stepping\ pass\ benefit\ for\ everybody|stepping\ pass\ benefits\ for\ everybody|paid\ stepping\ pass\ benefit|paid\ stepping\ pass\ benefits|stepping\ pass\ benefit\ reimbursement|stepping\ pass\ benefits\ reimbursement|stepping\ pass\ benefit\ for\ new\ staff|stepping\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ stepping\ pass\ benefit|includes\ generous\ stepping\ pass\ benefit|stepping\ pass\ benefit\ for\ new\ employees|stepping\ pass\ benefits\ for\ new\ employees|stepping\ pass\ benefit\ for\ all|stepping\ pass\ benefits\ for\ all|stepping\ pass\ benefit\ for\ the\ staff|stepping\ pass\ benefits\ for\ the\ staff|stepping\ pass\ benefit\ for\ the\ employees|stepping\ pass\ benefits\ for\ the\ employees|stepping\ pass\ benefit\ for\ people|stepping\ pass\ benefits\ for\ people|stepping\ pass\ benefit\ for\ the\ office|stepping\ pass\ benefits\ for\ the\ office|offers\ stepping\ pass\ benefit|offers\ stepping\ pass\ benefits|stepping\ pass\ benefit\ at\ no\ cost|stepping\ pass\ benefits\ at\ no\ cost|stepping\ pass\ benefit\ annually|stepping\ pass\ benefits\ annually|stepping\ pass\ benefit\ yearly|stepping\ pass\ benefits\ yearly|stepping\ pass\ benefit\ for\ staff\ members|stepping\ pass\ benefits\ for\ staff\ members|stepping\ pass\ benefit\ of\ \$75|stepping\ pass\ benefit\ of\ \$150|stepping\ pass\ benefit\ of\ \$1000|yearly\ stepping\ pass\ benefit|yearly\ stepping\ pass\ benefits|we\ offer\ a\ stepping\ pass\ benefit|we\ offer\ stepping\ pass\ benefit|stepping\ pass\ benefit\ applies|stepping\ pass\ benefits\ apply|stepping\ pass\ benefit\ eligibility|stepping\ pass\ benefits\ eligibility|stepping\ pass\ benefit\ for\ freelancers|stepping\ pass\ benefits\ for\ freelancers|stepping\ pass\ benefit\ for\ gig\ workers|stepping\ pass\ benefit\ for\ shift\ workers|stepping\ pass\ benefit\ for\ night\ staff|stepping\ pass\ benefit\ for\ weekend\ staff|stepping\ pass\ benefit\ for\ hourly\ staff|stepping\ pass\ benefit\ for\ managers|stepping\ pass\ benefit\ for\ directors|stepping\ pass\ benefit\ for\ drivers|stepping\ pass\ benefit\ for\ nurses|stepping\ pass\ benefit\ for\ trainees|stepping\ pass\ benefit\ for\ part\-time\ workers|stepping\ pass\ benefits\ for\ part\-time\ workers|stepping\ pass\ benefit\ for\ full\-time\ workers|stepping\ pass\ benefits\ for\ full\-time\ workers|stepping\ pass\ benefit\ for\ our\ contractors|stepping\ pass\ benefits\ for\ our\ contractors|stepping\ pass\ benefit\ of\ \$250|stepping\ pass\ benefit\ of\ \$300|stepping\ pass\ benefit\ worth\ \$100|stepping\ pass\ benefit\ worth\ \$500|stepping\ pass\ benefit\ up\ to\ \$100|stepping\ pass\ benefits\ up\ to\ \$100|stepping\ pass\ benefit\ \(monthly\)|stepping\ pass\ benefits\ \(monthly\)|stepping\ pass\ benefit\ \(remote\)|stepping\ pass\ benefit\ \(for\ employees\)|stepping\ pass\ benefit\ subsidy|stepping\ pass\ benefit\ discount|stepping\ pass\ benefit\ voucher|subsidized\ stepping\ pass\ benefit|subsidized\ stepping\ pass\ benefits|company\ stepping\ pass\ benefit|company\ stepping\ pass\ benefits|stepping\ pass\ benefit\ –\ program|stepping\ pass\ benefit\ –\ included|stepping\ pass\ benefit!!|stepping\ pass\ benefits!!|stepping\ pass\ benefit!\?|stepping\ pass\ benefit\ for\ students|stepping\ pass\ benefits\ for\ students|stepping\ pass\ benefit\ for\ learners|stepping\ pass\ benefits\ for\ learners|stepping\ pass\ benefit\ for\ pupils|stepping\ pass\ benefit\ for\ teachers|stepping\ pass\ benefit\ for\ parents|stepping\ pass\ benefit\ for\ graduates|stepping\ pass\ benefit\ for\ alumni|stepping\ pass\ benefit\ for\ a\ student|student\ stepping\ pass\ benefit|student\ stepping\ pass\ benefits|stepping\ pass\ benefit\ credit|stepping\ pass\ benefits\ credit|stepping\ pass\ benefit\ credits|stepping\ pass\ benefit\ worth\ \$250|stepping\ pass\ benefits\ worth\ \$250|stepping\ pass\ benefit\ worth\ \$50|stepping\ pass\ benefit\ worth\ \$200|stepping\ pass\ benefit\ worth\ \$75|stepping\ pass\ benefit\ worth\ \$150|stepping\ pass\ benefit\ of\ \$500|stepping\ pass\ benefits\ of\ \$500|stepping\ pass\ benefit\ up\ to\ \$250|stepping\ pass\ benefits\ up\ to\ \$250|stepping\ pass\ benefit\ allowance|stepping\ pass\ benefits\ allowance|stepping\ pass\ benefit\ cashback|stepping\ pass\ benefit\ rebate|stepping\ pass\ benefit\ refund|stepping\ pass\ benefit\-programs|stepping\ pass\ benefits\-programs|stepping\ pass\ benefit\-plans|stepping\ pass\ benefit\-packages|stepping\ pass\ benefit–program|stepping\ pass\ benefit–programs|stepping\ pass\ benefit–plan|stepping\ pass\ benefit–plans|stepping\ pass\ benefit–package|stepping\ pass\ benefit–packages|stepping\ pass\ benefits–program|stepping\ pass\ benefits–programs|stepping\ pass\ benefit—program|stepping\ pass\ benefit—programs|stepping\ pass\ benefit—plan|stepping\ pass\ benefit—package|stepping\ pass\ benefit\ \(staff\)|stepping\ pass\ benefits\ \(staff\)|stepping\ pass\ benefit\ \(employees\)|stepping\ pass\ benefit\ \(team\)|stepping\ pass\ benefit\ \(all\ staff\)|stepping\ pass\ benefit\ \(everyone\)|stepping\ pass\ benefit\ \(for\ staff\)|no\ stepping\ pass\ benefit|no\ stepping\ pass\ benefits|stepping\ pass\ benefit\ policy|stepping\ pass\ benefits\ policy|stepping\ pass\ benefit\ policies|stepping\ pass\ benefits–plan|stepping\ pass\ benefits–plans|stepping\ pass\ benefits–package|stepping\ pass\ benefits–packages|stepping\ pass\ benefits—program|stepping\ pass\ benefits—programs|stepping\ pass\ benefits—plan|stepping\ pass\ benefits—plans|stepping\ pass\ benefits—package|stepping\ pass\ benefits—packages|stepping\ pass\ benefit—plans|stepping\ pass\ benefit—packages|stepping\ pass\ benefit\-perk|stepping\ pass\ benefit\-perks|stepping\ pass\ benefits\-perk|stepping\ pass\ benefit\-scheme|stepping\ pass\ benefit\-schemes|stepping\ pass\ benefit\-option|stepping\ pass\ benefit\-options|stepping\ pass\ benefit\-policy|stepping\ pass\ benefit\-policies|stepping\ pass\ benefit\-entitlement|stepping\ pass\ benefit\-reimbursement|stepping\ pass\ benefit\-stipend|stepping\ pass\ benefit\-allowance|a\ stepping\ pass\ benefit\ plan|a\ stepping\ pass\ benefit\ plans|a\ stepping\ pass\ benefit\ package|a\ stepping\ pass\ benefit\ packages|a\ stepping\ pass\ benefits\ plan|a\ stepping\ pass\ benefits\ package|a\ stepping\ pass\ benefit\ perk|a\ stepping\ pass\ benefit\ scheme|a\ stepping\ pass\ benefit\ policy|the\ stepping\ pass\ benefit\ plan|the\ stepping\ pass\ benefit\ package|the\ stepping\ pass\ benefits\ plan|the\ stepping\ pass\ benefits\ package|the\ stepping\ pass\ benefit\ perk|the\ stepping\ pass\ benefit\ scheme|stepping\ pass\ benefit\ today|stepping\ pass\ benefits\ today|stepping\ pass\ benefit\ now|stepping\ pass\ benefits\ now|stepping\ pass\ benefit\ plan\ today|stepping\ pass\ benefit\ program\ today|stepping\ pass\ benefit\ of\ \$400|stepping\ pass\ benefits\ of\ \$400|stepping\ pass\ benefit\ worth\ \$400|stepping\ pass\ benefits\ worth\ \$400|stepping\ pass\ benefit\ up\ to\ \$400|stepping\ pass\ benefits\ up\ to\ \$400|stepping\ pass\ benefit\ of\ \$600|stepping\ pass\ benefits\ of\ \$600|stepping\ pass\ benefit\ worth\ \$600|stepping\ pass\ benefits\ worth\ \$600|stepping\ pass\ benefit\ up\ to\ \$600|stepping\ pass\ benefits\ up\ to\ \$600|stepping\ pass\ benefit\ of\ \$800|stepping\ pass\ benefits\ of\ \$800|stepping\ pass\ benefit\ worth\ \$800|stepping\ pass\ benefits\ worth\ \$800|stepping\ pass\ benefit\ up\ to\ \$800|stepping\ pass\ benefits\ up\ to\ \$800|stepping\ pass\ benefit\ for\ dads|stepping\ pass\ benefits\ for\ dads|stepping\ pass\ benefit\ for\ fathers|stepping\ pass\ benefits\ for\ fathers|stepping\ pass\ benefits\ for\ parents|stepping\ pass\ benefit\ for\ crew|stepping\ pass\ benefits\ for\ crew|stepping\ pass\ benefit\ for\ aides|stepping\ pass\ benefits\ for\ aides|stepping\ pass\ benefit\ for\ temps|stepping\ pass\ benefits\ for\ temps|stepping\ pass\ benefit\ for\ helpers|stepping\ pass\ benefits\ for\ helpers|stepping\ pass\ benefit\ for\ apprentices|stepping\ pass\ benefits\ for\ apprentices|stepping\ pass\ benefit\ for\ applicants|stepping\ pass\ benefits\ for\ applicants|stepping\ pass\ benefit\ for\ candidates|stepping\ pass\ benefits\ for\ candidates|stepping\ pass\ benefit\ for\ executives|stepping\ pass\ benefits\ for\ executives|stepping\ pass\ benefit\ bonus|stepping\ pass\ benefits\ bonus|stepping\ pass\ benefit\ grant|stepping\ pass\ benefits\ grant|stepping\ pass\ benefit\ points|stepping\ pass\ benefits\ points|stepping\ pass\ benefit\ reward|stepping\ pass\ benefits\ reward|stepping\ pass\ benefit\ coverage|stepping\ pass\ benefits\ coverage|stepping\ pass\ benefit\ fund|stepping\ pass\ benefits\ fund|stepping\ pass\ benefit\ support|stepping\ pass\ benefits\ support|additional\ stepping\ pass\ benefit|additional\ stepping\ pass\ benefits|extra\ stepping\ pass\ benefit|extra\ stepping\ pass\ benefits|stepping\ pass\ benefit\ \$400|stepping\ pass\ benefits\ \$400|stepping\ pass\ benefit\ \$600|stepping\ pass\ benefits\ \$600|stepping\ pass\ benefit\ \$800|stepping\ pass\ benefits\ \$800|stepping\ pass\ benefit\ \$900|stepping\ pass\ benefits\ \$900|stepping\ pass\ benefit\ of\ \$900|stepping\ pass\ benefits\ of\ \$900|stepping\ pass\ benefit\ worth\ \$900|stepping\ pass\ benefits\ worth\ \$900|stepping\ pass\ benefit\ up\ to\ \$900|stepping\ pass\ benefits\ up\ to\ \$900|stepping\ pass\ benefit\ for\ moms|stepping\ pass\ benefits\ for\ moms|stepping\ pass\ benefit\ for\ mothers|stepping\ pass\ benefits\ for\ mothers|stepping\ pass\ benefit\ for\ kids|stepping\ pass\ benefits\ for\ kids|stepping\ pass\ benefit\ for\ children|stepping\ pass\ benefits\ for\ children|stepping\ pass\ benefit\ for\ seniors|stepping\ pass\ benefits\ for\ seniors|stepping\ pass\ benefit\ for\ retirees|stepping\ pass\ benefits\ for\ retirees|stepping\ pass\ benefit\ for\ veterans|stepping\ pass\ benefits\ for\ veterans|stepping\ pass\ benefit\ for\ spouses|stepping\ pass\ benefits\ for\ spouses|stepping\ pass\ benefit\ for\ partners|stepping\ pass\ benefits\ for\ partners|stepping\ pass\ benefit\ for\ families|stepping\ pass\ benefits\ for\ families|stepping\ pass\ benefit\ for\ dependents|stepping\ pass\ benefits\ for\ dependents|stepping\ pass\ benefit\ card|stepping\ pass\ benefits\ card|stepping\ pass\ benefit\ pass|stepping\ pass\ benefits\ pass|stepping\ pass\ benefit\ access|stepping\ pass\ benefits\ access|stepping\ pass\ benefit\ entry|stepping\ pass\ benefits\ entry|stepping\ pass\ benefit\ \$1000|stepping\ pass\ benefits\ \$1000|stepping\ pass\ benefit\ worth\ \$1000|stepping\ pass\ benefits\ worth\ \$1000|stepping\ pass\ benefit\ up\ to\ \$1000|stepping\ pass\ benefits\ up\ to\ \$1000|stepping\ pass\ benefit\ \$125|stepping\ pass\ benefits\ \$125|stepping\ pass\ benefit\ \$175|stepping\ pass\ benefits\ \$175|stepping\ pass\ benefit\ for\ grandparents|stepping\ pass\ benefits\ for\ grandparents|stepping\ pass\ benefit\ for\ toddlers|stepping\ pass\ benefits\ for\ toddlers|stepping\ pass\ benefit\ for\ infants|stepping\ pass\ benefits\ for\ infants|stepping\ pass\ benefit\ for\ babies|stepping\ pass\ benefits\ for\ babies|stepping\ pass\ benefit\ for\ teens|stepping\ pass\ benefits\ for\ teens|stepping\ pass\ benefit\ for\ teenagers|stepping\ pass\ benefits\ for\ teenagers|stepping\ pass\ benefit\ for\ adults|stepping\ pass\ benefits\ for\ adults|stepping\ pass\ benefit\ for\ women|stepping\ pass\ benefits\ for\ women|stepping\ pass\ benefit\ for\ men|stepping\ pass\ benefits\ for\ men|stepping\ pass\ benefit\ for\ girls|stepping\ pass\ benefits\ for\ girls|stepping\ pass\ benefit\ for\ boys|stepping\ pass\ benefits\ for\ boys|stepping\ pass\ benefit\ ticket|stepping\ pass\ benefits\ ticket|stepping\ pass\ benefits\ voucher|stepping\ pass\ benefit\ membership|stepping\ pass\ benefits\ membership|stepping\ pass\ benefit\ subscription|stepping\ pass\ benefits\ subscription|stepping\ pass\ benefit\ \$1500|stepping\ pass\ benefits\ \$1500|stepping\ pass\ benefit\ worth\ \$1500|stepping\ pass\ benefits\ worth\ \$1500|stepping\ pass\ benefit\ up\ to\ \$1500|stepping\ pass\ benefits\ up\ to\ \$1500|stepping\ pass\ benefit\ \$225|stepping\ pass\ benefits\ \$225|stepping\ pass\ benefit\ \$275|stepping\ pass\ benefits\ \$275|stepping\ pass\ benefit\ is\ included|stepping\ pass\ benefits\ are\ included|stepping\ pass\ benefit\ is\ provided|stepping\ pass\ benefits\ are\ provided|stepping\ pass\ benefit\ \-\ included|stepping\ pass\ benefits\ \-\ included|stepping\ pass\ benefit\ \-\ provided|stepping\ pass\ benefits\ \-\ provided|a\ monthly\ stepping\ pass\ benefit|a\ monthly\ stepping\ pass\ benefits|the\ monthly\ stepping\ pass\ benefit|stepping\ pass\ benefit\ per\ month|stepping\ pass\ benefits\ per\ month|stepping\ pass\ benefit\ per\ year|stepping\ pass\ benefits\ per\ year|stepping\ pass\ benefit\ \(worth\ \$100\)|stepping\ pass\ benefits\ \(worth\ \$100\)|stepping\ pass\ benefit\ \&\ more|stepping\ pass\ benefits\ \&\ more|stepping\ pass\ benefit\ from\ day\ one|stepping\ pass\ benefits\ from\ day\ one|stepping\ pass\ benefit\ for\ every\ employee|stepping\ pass\ benefits\ for\ every\ employee|stepping\ pass\ benefit\ for\ each\ employee|stepping\ pass\ benefits\ for\ each\ employee|stepping\ pass\ benefit\ for\ every\ worker|stepping\ pass\ benefits\ for\ every\ worker|stepping\ pass\ benefit\ for\ each\ worker|stepping\ pass\ benefits\ for\ each\ worker|stepping\ pass\ benefit\ for\ employee|stepping\ pass\ benefits\ for\ employee|stepping\ pass\ benefit\ for\ worker|stepping\ pass\ benefits\ for\ worker|stepping\ pass\ benefit\ for\ all\ the\ staff|stepping\ pass\ benefits\ for\ all\ the\ staff|stepping\ pass\ benefit\ for\ all\ the\ employees|stepping\ pass\ benefits\ for\ all\ the\ employees|stepping\ pass\ benefit\ perks|stepping\ pass\ benefits\ perks|stepping\ pass\ benefit\ weekly|stepping\ pass\ benefits\ weekly|stepping\ pass\ benefit\ \$700|stepping\ pass\ benefits\ \$700|stepping\ pass\ benefit\ \$500|stepping\ pass\ benefits\ \$500|stepping\ pass\ benefit\ worth\ \$950|stepping\ pass\ benefits\ worth\ \$950|stepping\ pass\ benefit\ worth\ \$700|stepping\ pass\ benefits\ worth\ \$700|stepping\ pass\ benefit\ up\ to\ \$700|stepping\ pass\ benefits\ up\ to\ \$700|stepping\ pass\ benefit\ for\ sons|stepping\ pass\ benefits\ for\ sons|stepping\ pass\ benefit\ for\ daughters|stepping\ pass\ benefits\ for\ daughters|stepping\ pass\ benefit\ for\ siblings|stepping\ pass\ benefits\ for\ siblings|stepping\ pass\ benefit\ for\ brothers|stepping\ pass\ benefits\ for\ brothers|stepping\ pass\ benefit\ for\ sisters|stepping\ pass\ benefits\ for\ sisters|stepping\ pass\ benefit\ for\ husbands|stepping\ pass\ benefits\ for\ husbands|stepping\ pass\ benefit\ for\ wives|stepping\ pass\ benefits\ for\ wives|stepping\ pass\ benefit\ for\ grandchildren|stepping\ pass\ benefits\ for\ grandchildren|stepping\ pass\ benefit\ for\ nieces|stepping\ pass\ benefits\ for\ nieces|stepping\ pass\ benefit\ for\ nephews|stepping\ pass\ benefits\ for\ nephews|stepping\ pass\ benefit\ for\ uncles|stepping\ pass\ benefits\ for\ uncles|stepping\ pass\ benefit\ for\ aunts|stepping\ pass\ benefits\ for\ aunts|stepping\ pass\ benefit\ for\ cousins|stepping\ pass\ benefits\ for\ cousins|stepping\ pass\ benefit\ wallet|stepping\ pass\ benefits\ wallet|stepping\ pass\ benefit\ gift|stepping\ pass\ benefits\ gift|stepping\ pass\ benefit\ coupon|stepping\ pass\ benefits\ coupon|stepping\ pass\ benefit\ deal|stepping\ pass\ benefits\ deal|stepping\ pass\ benefit\ credit\ card|stepping\ pass\ benefits\ credit\ card|stepping\ pass\ benefit\ gift\ card|stepping\ pass\ benefits\ gift\ card|stepping\ pass\ benefit\ \$2000|stepping\ pass\ benefits\ \$2000|stepping\ pass\ benefit\ worth\ \$2000|stepping\ pass\ benefits\ worth\ \$2000|stepping\ pass\ benefit\ up\ to\ \$2000|stepping\ pass\ benefits\ up\ to\ \$2000|stepping\ pass\ benefit\ \$325|stepping\ pass\ benefits\ \$325|stepping\ pass\ benefit\ \$375|stepping\ pass\ benefits\ \$375|stepping\ pass\ benefit…|stepping\ pass\ benefits…|stepping\ pass\ benefit\ …|stepping\ pass\ benefits\ …|stepping\ pass\ benefit\-|stepping\ pass\ benefits\-|stepping\ pass\ benefit\ \-|stepping\ pass\ benefits\ \-|stepping\ pass\ benefit–|stepping\ pass\ benefits–|stepping\ pass\ benefit—|stepping\ pass\ benefits—|stepping\ pass\ benefit\ wallet\ for\ employees|stepping\ pass\ benefits\ wallet\ for\ employees|stepping\ pass\ benefit\ wallet\ for\ staff|stepping\ pass\ benefits\ wallet\ for\ staff|stepping\ pass\ benefit\ for\ in\-laws|stepping\ pass\ benefits\ for\ in\-laws|stepping\ pass\ benefit\ for\ stepchildren|stepping\ pass\ benefits\ for\ stepchildren|stepping\ pass\ benefit\ for\ stepkids|stepping\ pass\ benefits\ for\ stepkids|stepping\ pass\ benefit\ for\ foster\ children|stepping\ pass\ benefits\ for\ foster\ children|stepping\ pass\ benefit\ for\ adopted\ children|stepping\ pass\ benefits\ for\ adopted\ children|stepping\ pass\ benefit\ for\ godchildren|stepping\ pass\ benefits\ for\ godchildren|stepping\ pass\ benefit\ for\ grandsons|stepping\ pass\ benefits\ for\ grandsons|stepping\ pass\ benefit\ for\ granddaughters|stepping\ pass\ benefits\ for\ granddaughters|stepping\ pass\ benefit\ for\ great\-grandchildren|stepping\ pass\ benefits\ for\ great\-grandchildren|stepping\ pass\ benefit\ for\ parents\-in\-law|stepping\ pass\ benefits\ for\ parents\-in\-law|stepping\ pass\ benefit\ for\ mothers\-in\-law|stepping\ pass\ benefits\ for\ mothers\-in\-law|stepping\ pass\ benefit\ for\ fathers\-in\-law|stepping\ pass\ benefits\ for\ fathers\-in\-law|stepping\ pass\ benefit\ for\ sisters\-in\-law|stepping\ pass\ benefits\ for\ sisters\-in\-law|stepping\ pass\ benefit\ for\ brothers\-in\-law|stepping\ pass\ benefits\ for\ brothers\-in\-law|stepping\ pass\ benefit\ check|stepping\ pass\ benefits\ check|stepping\ pass\ benefit\ payout|stepping\ pass\ benefits\ payout|stepping\ pass\ benefit\ app|stepping\ pass\ benefits\ app|stepping\ pass\ benefit\ portal|stepping\ pass\ benefits\ portal|stepping\ pass\ benefit\ account|stepping\ pass\ benefits\ account|stepping\ pass\ benefit\ balance|stepping\ pass\ benefits\ balance|stepping\ pass\ benefit\ \$2500|stepping\ pass\ benefits\ \$2500|stepping\ pass\ benefit\ worth\ \$2500|stepping\ pass\ benefits\ worth\ \$2500|stepping\ pass\ benefit\ up\ to\ \$2500|stepping\ pass\ benefits\ up\ to\ \$2500|stepping\ pass\ benefit\ \$100|stepping\ pass\ benefits\ \$100|stepping\ pass\ benefit\ \$425|stepping\ pass\ benefits\ \$425|stepping\ pass\ benefit\ \$475|stepping\ pass\ benefits\ \$475|stepping\ pass\ benefit\ each\ month|stepping\ pass\ benefits\ each\ month|stepping\ pass\ benefit\ every\ month|stepping\ pass\ benefits\ every\ month|stepping\ pass\ benefit\ each\ year|stepping\ pass\ benefits\ each\ year|stepping\ pass\ benefit\ every\ year|stepping\ pass\ benefits\ every\ year|stepping\ pass\ benefit\ each\ week|stepping\ pass\ benefits\ each\ week|stepping\ pass\ benefit\ every\ week|stepping\ pass\ benefits\ every\ week|stepping\ pass\ benefit\ each\ day|stepping\ pass\ benefits\ each\ day|stepping\ pass\ benefit\ every\ day|stepping\ pass\ benefits\ every\ day|stepping\ pass\ benefit\ per\ week|stepping\ pass\ benefits\ per\ week|stepping\ pass\ benefit\ per\ day|stepping\ pass\ benefits\ per\ day|stepping\ pass\ benefit;|stepping\ pass\ benefits;|stepping\ pass\ benefit,|stepping\ pass\ benefits,|stepping\ pass\ benefit\ check\ for\ employees|stepping\ pass\ benefits\ check\ for\ employees|stepping\ pass\ benefit\ account\ for\ staff|stepping\ pass\ benefits\ account\ for\ staff|free\ stepping\ pass\ benefits\ for\ all\ staff|free\ stepping\ pass\ benefit\ for\ all\ employees|free\ stepping\ pass\ benefits\ for\ all\ employees|free\ stepping\ pass\ benefits\ for\ team|free\ stepping\ pass\ benefit\ for\ volunteers|free\ stepping\ pass\ benefits\ for\ volunteers|free\ stepping\ pass\ benefit\ for\ workers|free\ stepping\ pass\ benefits\ for\ workers|free\ stepping\ pass\ benefit\ for\ everyone|free\ stepping\ pass\ benefits\ for\ everyone|free\ stepping\ pass\ benefit\ for\ team\ members|free\ stepping\ pass\ benefits\ for\ team\ members|free\ stepping\ pass\ benefit\ for\ colleagues|free\ stepping\ pass\ benefits\ for\ colleagues|includes\ stepping\ pass\ benefit\ for\ staff|includes\ stepping\ pass\ benefits\ for\ staff|includes\ stepping\ pass\ benefit\ for\ employees|includes\ stepping\ pass\ benefits\ for\ employees|includes\ stepping\ pass\ benefit\ for\ all\ staff|includes\ stepping\ pass\ benefits\ for\ all\ staff|includes\ stepping\ pass\ benefit\ for\ all\ employees|includes\ stepping\ pass\ benefits\ for\ all\ employees|includes\ stepping\ pass\ benefit\ for\ team|includes\ stepping\ pass\ benefits\ for\ team|includes\ stepping\ pass\ benefit\ for\ volunteers|includes\ stepping\ pass\ benefits\ for\ volunteers|includes\ stepping\ pass\ benefit\ for\ workers|includes\ stepping\ pass\ benefits\ for\ workers|includes\ stepping\ pass\ benefit\ for\ everyone|includes\ stepping\ pass\ benefits\ for\ everyone|includes\ stepping\ pass\ benefit\ for\ team\ members|includes\ stepping\ pass\ benefits\ for\ team\ members|includes\ stepping\ pass\ benefit\ for\ colleagues|includes\ stepping\ pass\ benefits\ for\ colleagues|with\ stepping\ pass\ benefit\ for\ staff|with\ stepping\ pass\ benefits\ for\ staff|with\ stepping\ pass\ benefit\ for\ employees|with\ stepping\ pass\ benefits\ for\ employees|with\ stepping\ pass\ benefit\ for\ all\ staff|with\ stepping\ pass\ benefits\ for\ all\ staff|with\ stepping\ pass\ benefit\ for\ all\ employees|with\ stepping\ pass\ benefits\ for\ all\ employees|with\ stepping\ pass\ benefit\ for\ team|with\ stepping\ pass\ benefits\ for\ team|with\ stepping\ pass\ benefit\ for\ volunteers|with\ stepping\ pass\ benefits\ for\ volunteers|with\ stepping\ pass\ benefit\ for\ workers|with\ stepping\ pass\ benefits\ for\ workers|with\ stepping\ pass\ benefit\ for\ everyone|with\ stepping\ pass\ benefits\ for\ everyone|with\ stepping\ pass\ benefit\ for\ team\ members|with\ stepping\ pass\ benefits\ for\ team\ members|with\ stepping\ pass\ benefit\ for\ colleagues|with\ stepping\ pass\ benefits\ for\ colleagues|our\ stepping\ pass\ benefits\ for\ employees|our\ stepping\ pass\ benefit\ for\ all\ staff|our\ stepping\ pass\ benefits\ for\ all\ staff|our\ stepping\ pass\ benefit\ for\ all\ employees|our\ stepping\ pass\ benefits\ for\ all\ employees|our\ stepping\ pass\ benefits\ for\ team|our\ stepping\ pass\ benefit\ for\ volunteers|our\ stepping\ pass\ benefits\ for\ volunteers|our\ stepping\ pass\ benefit\ for\ workers|our\ stepping\ pass\ benefits\ for\ workers|our\ stepping\ pass\ benefit\ for\ everyone|our\ stepping\ pass\ benefits\ for\ everyone|our\ stepping\ pass\ benefit\ for\ team\ members|our\ stepping\ pass\ benefits\ for\ team\ members|our\ stepping\ pass\ benefit\ for\ colleagues|our\ stepping\ pass\ benefits\ for\ colleagues|your\ stepping\ pass\ benefits\ for\ staff|your\ stepping\ pass\ benefit\ for\ employees|your\ stepping\ pass\ benefits\ for\ employees|your\ stepping\ pass\ benefit\ for\ all\ staff|your\ stepping\ pass\ benefits\ for\ all\ staff|your\ stepping\ pass\ benefit\ for\ all\ employees|your\ stepping\ pass\ benefits\ for\ all\ employees|your\ stepping\ pass\ benefit\ for\ team|your\ stepping\ pass\ benefits\ for\ team|your\ stepping\ pass\ benefit\ for\ volunteers|your\ stepping\ pass\ benefits\ for\ volunteers|your\ stepping\ pass\ benefit\ for\ workers|your\ stepping\ pass\ benefits\ for\ workers|your\ stepping\ pass\ benefit\ for\ everyone|your\ stepping\ pass\ benefits\ for\ everyone|your\ stepping\ pass\ benefit\ for\ team\ members|your\ stepping\ pass\ benefits\ for\ team\ members|your\ stepping\ pass\ benefit\ for\ colleagues|your\ stepping\ pass\ benefits\ for\ colleagues|stepping\ pass\ benefit\ for\ widows|stepping\ pass\ benefits\ for\ widows|stepping\ pass\ benefit\ for\ widowers|stepping\ pass\ benefits\ for\ widowers|stepping\ pass\ benefit\ for\ orphans|stepping\ pass\ benefits\ for\ orphans|stepping\ pass\ benefit\ for\ foster\ parents|stepping\ pass\ benefits\ for\ foster\ parents|stepping\ pass\ benefit\ for\ single\ parents|stepping\ pass\ benefits\ for\ single\ parents|stepping\ pass\ benefit\ for\ new\ parents|stepping\ pass\ benefits\ for\ new\ parents|stepping\ pass\ benefit\ for\ expecting\ mothers|stepping\ pass\ benefits\ for\ expecting\ mothers|stepping\ pass\ benefit\ for\ pregnant\ women|stepping\ pass\ benefits\ for\ pregnant\ women|stepping\ pass\ benefit\ helpline|stepping\ pass\ benefits\ helpline|stepping\ pass\ benefit\ hotline|stepping\ pass\ benefits\ hotline|stepping\ pass\ benefit\ center|stepping\ pass\ benefits\ center|stepping\ pass\ benefit\ centre|stepping\ pass\ benefits\ centre|stepping\ pass\ benefit\ office|stepping\ pass\ benefits\ office|stepping\ pass\ benefit\ desk|stepping\ pass\ benefits\ desk|stepping\ pass\ benefit\ line|stepping\ pass\ benefits\ line|stepping\ pass\ benefit\ \$3000|stepping\ pass\ benefits\ \$3000|stepping\ pass\ benefit\ worth\ \$3000|stepping\ pass\ benefits\ worth\ \$3000|stepping\ pass\ benefit\ up\ to\ \$3000|stepping\ pass\ benefits\ up\ to\ \$3000|stepping\ pass\ benefit\ \$525|stepping\ pass\ benefits\ \$525|stepping\ pass\ benefit\ \$575|stepping\ pass\ benefits\ \$575|stepping\ pass\ benefit\ twice\ a\ month|stepping\ pass\ benefits\ twice\ a\ month|stepping\ pass\ benefit\ twice\ a\ year|stepping\ pass\ benefits\ twice\ a\ year|stepping\ pass\ benefit\ once\ a\ month|stepping\ pass\ benefits\ once\ a\ month|stepping\ pass\ benefit\ once\ a\ year|stepping\ pass\ benefits\ once\ a\ year|stepping\ pass\ benefit\.\.|stepping\ pass\ benefits\.\.|free\ stepping\-pass\ benefit|free\ stepping\-pass\ benefits|includes\ stepping\-pass\ benefit|includes\ stepping\-pass\ benefits|with\ stepping\-pass\ benefit|with\ stepping\-pass\ benefits|our\ stepping\-pass\ benefit|our\ stepping\-pass\ benefits|your\ stepping\-pass\ benefit|your\ stepping\-pass\ benefits|a\ stepping\-pass\ benefits|the\ stepping\-pass\ benefit|monthly\ stepping\-pass\ benefit|monthly\ stepping\-pass\ benefits|annual\ stepping\-pass\ benefit|annual\ stepping\-pass\ benefits|generous\ stepping\-pass\ benefit|generous\ stepping\-pass\ benefits|paid\ stepping\-pass\ benefit|paid\ stepping\-pass\ benefits|stepping\-pass\ benefits\ for\ employees|stepping\-pass\ benefits\ for\ all\ staff|stepping\-pass\ benefits\ for\ all\ employees|stepping\-pass\ benefits\ for\ team|stepping\-pass\ benefit\ for\ volunteers|stepping\-pass\ benefits\ for\ volunteers|stepping\-pass\ benefit\ for\ workers|stepping\-pass\ benefits\ for\ workers|stepping\-pass\ benefit\ for\ everyone|stepping\-pass\ benefits\ for\ everyone|stepping\-pass\ benefit\ for\ team\ members|stepping\-pass\ benefits\ for\ team\ members|stepping\-pass\ benefit\ for\ colleagues|stepping\-pass\ benefits\ for\ colleagues|stepping\-pass\ benefit\ for\ contractors|stepping\-pass\ benefits\ for\ contractors|stepping\-pass\ benefit\ for\ interns|stepping\-pass\ benefits\ for\ interns|stepping\-pass\ benefit\ package|stepping\-pass\ benefits\ package|stepping\-pass\ benefit\ scheme|stepping\-pass\ benefits\ scheme|stepping\-pass\ benefit\ policy|stepping\-pass\ benefits\ policy|stepping\-pass\ benefit\ perk|stepping\-pass\ benefits\ perk|stepping\-pass\ benefit\ options|stepping\-pass\ benefits\ options|stepping\ pass\ benefit\ \$3500|stepping\ pass\ benefits\ \$3500|stepping\ pass\ benefit\ worth\ \$3500|stepping\ pass\ benefits\ worth\ \$3500|stepping\ pass\ benefit\ up\ to\ \$3500|stepping\ pass\ benefits\ up\ to\ \$3500|stepping\ pass\ benefit\ \$625|stepping\ pass\ benefits\ \$625|stepping\ pass\ benefit\ \$675|stepping\ pass\ benefits\ \$675|stepping\ pass\ benefit\ for\ stepparents|stepping\ pass\ benefits\ for\ stepparents|stepping\ pass\ benefit\ for\ stepmothers|stepping\ pass\ benefits\ for\ stepmothers|stepping\ pass\ benefit\ for\ stepfathers|stepping\ pass\ benefits\ for\ stepfathers|stepping\ pass\ benefit\ for\ godparents|stepping\ pass\ benefits\ for\ godparents|stepping\ pass\ benefit\ for\ godmothers|stepping\ pass\ benefits\ for\ godmothers|stepping\ pass\ benefit\ for\ godfathers|stepping\ pass\ benefits\ for\ godfathers|stepping\ pass\ benefit\ for\ boyfriends|stepping\ pass\ benefits\ for\ boyfriends|stepping\ pass\ benefit\ for\ girlfriends|stepping\ pass\ benefits\ for\ girlfriends|stepping\ pass\ benefit\ marketplace|stepping\ pass\ benefits\ marketplace|stepping\ pass\ benefit\ store|stepping\ pass\ benefits\ store|stepping\ pass\ benefit\ shop|stepping\ pass\ benefits\ shop|stepping\ pass\ benefit\ catalog|stepping\ pass\ benefits\ catalog|stepping\ pass\ benefit\ catalogue|stepping\ pass\ benefits\ catalogue|stepping\ pass\ benefit\ directory|stepping\ pass\ benefits\ directory|stepping\ pass\ benefit\ guide|stepping\ pass\ benefits\ guide|stepping\ pass\ benefit\ handbook|stepping\ pass\ benefits\ handbook|stepping\ pass\ benefit\ every\ other\ month|stepping\ pass\ benefits\ every\ other\ month|stepping\ pass\ benefit\ every\ other\ year|stepping\ pass\ benefits\ every\ other\ year|stepping\ pass\ benefit\ every\ other\ week|stepping\ pass\ benefits\ every\ other\ week|stepping\ pass\ benefit\ twice\ weekly|stepping\ pass\ benefits\ twice\ weekly|stepping\ pass\ benefit\ twice\ monthly|stepping\ pass\ benefits\ twice\ monthly|stepping\ pass\ benefit\ twice\ yearly|stepping\ pass\ benefits\ twice\ yearly|stepping\ pass\ benefit\ once\ weekly|stepping\ pass\ benefits\ once\ weekly|stepping\ pass\ benefits\.\.\.|"stepping\ pass\ benefit"|"stepping\ pass\ benefits"|'stepping\ pass\ benefit'|'stepping\ pass\ benefits'|“stepping\ pass\ benefit”|“stepping\ pass\ benefits”|‘stepping\ pass\ benefit’|‘stepping\ pass\ benefits’|\[stepping\ pass\ benefit\]|\[stepping\ pass\ benefits\]|\{stepping\ pass\ benefit\}|\{stepping\ pass\ benefits\}|«stepping\ pass\ benefit»|«stepping\ pass\ benefits»|\(stepping\ pass\ benefit|\(stepping\ pass\ benefits|\[stepping\ pass\ benefit|\[stepping\ pass\ benefits|stepping​\ pass\ benefit|stepping​\ pass\ benefits|stepping\ pass\ bene​fit|stepping\ pass\ bene​fits|stepping‌\ pass\ benefit|stepping‌\ pass\ benefits|stepping\ pass\ bene‌fit|stepping\ pass\ bene‌fits|stepping‍\ pass\ benefit|stepping‍\ pass\ benefits|stepping\ pass\ bene‍fit|stepping\ pass\ bene‍fits|stepping­\ pass\ benefit|stepping­\ pass\ benefits|stepping\ pass\ bene­fit|stepping\ pass\ bene­fits|stepping⁠\ pass\ benefit|stepping⁠\ pass\ benefits|stepping\ pass\ bene⁠fit|stepping\ pass\ bene⁠fits|stepping﻿\ pass\ benefit|stepping﻿\ pass\ benefits|stepping\ pass\ bene﻿fit|stepping\ pass\ bene﻿fits|stepping\ pass\ benefit\ \&\ perks|stepping\ pass\ benefits\ \&\ perks|stepping\ pass\ benefit\ \+\ perks|stepping\ pass\ benefits\ \+\ perks|stepping\ pass\ benefit\ \&\ benefits|stepping\ pass\ benefits\ \&\ benefits|stepping\ pass\ benefit\ \+\ benefits|stepping\ pass\ benefits\ \+\ benefits|stepping\ pass\ benefit\ \&\ extras|stepping\ pass\ benefits\ \&\ extras|stepping\ pass\ benefit\ \+\ extras|stepping\ pass\ benefits\ \+\ extras|plus\ stepping\ pass\ benefit|plus\ stepping\ pass\ benefits|plus\ stepping\ pass\ benefit\ program|plus\ stepping\ pass\ benefits\ program|also\ stepping\ pass\ benefit|also\ stepping\ pass\ benefits|also\ stepping\ pass\ benefit\ program|also\ stepping\ pass\ benefits\ program|our\ stepping\ pass\ benefit\ scheme|our\ stepping\ pass\ benefits\ scheme|our\ stepping\ pass\ benefit\ perk|our\ stepping\ pass\ benefits\ perk|your\ stepping\ pass\ benefits\ program|your\ stepping\ pass\ benefits\ plan|your\ stepping\ pass\ benefit\ package|your\ stepping\ pass\ benefits\ package|your\ stepping\ pass\ benefit\ scheme|your\ stepping\ pass\ benefits\ scheme|your\ stepping\ pass\ benefit\ perk|your\ stepping\ pass\ benefits\ perk|the\ stepping\ pass\ benefits\ program|the\ stepping\ pass\ benefits\ scheme|the\ stepping\ pass\ benefits\ perk|a\ stepping\ pass\ benefits\ scheme|a\ stepping\ pass\ benefits\ perk|free\ stepping\ pass\ benefit\ package|free\ stepping\ pass\ benefits\ package|free\ stepping\ pass\ benefit\ scheme|free\ stepping\ pass\ benefits\ scheme|free\ stepping\ pass\ benefit\ perk|free\ stepping\ pass\ benefits\ perk|staff\ stepping\ pass\ benefits\ program|staff\ stepping\ pass\ benefit\ plan|staff\ stepping\ pass\ benefits\ plan|staff\ stepping\ pass\ benefit\ package|staff\ stepping\ pass\ benefits\ package|staff\ stepping\ pass\ benefit\ scheme|staff\ stepping\ pass\ benefits\ scheme|staff\ stepping\ pass\ benefit\ perk|staff\ stepping\ pass\ benefits\ perk|employee\ stepping\ pass\ benefits\ plan|employee\ stepping\ pass\ benefit\ package|employee\ stepping\ pass\ benefits\ package|employee\ stepping\ pass\ benefit\ scheme|employee\ stepping\ pass\ benefits\ scheme|employee\ stepping\ pass\ benefit\ perk|employee\ stepping\ pass\ benefits\ perk|monthly\ stepping\ pass\ benefit\ scheme|monthly\ stepping\ pass\ benefits\ scheme|monthly\ stepping\ pass\ benefit\ perk|monthly\ stepping\ pass\ benefits\ perk|annual\ stepping\ pass\ benefits\ program|annual\ stepping\ pass\ benefits\ plan|annual\ stepping\ pass\ benefits\ package|annual\ stepping\ pass\ benefit\ scheme|annual\ stepping\ pass\ benefits\ scheme|annual\ stepping\ pass\ benefit\ perk|annual\ stepping\ pass\ benefits\ perk|generous\ stepping\ pass\ benefits\ plan|generous\ stepping\ pass\ benefits\ package|generous\ stepping\ pass\ benefit\ scheme|generous\ stepping\ pass\ benefits\ scheme|generous\ stepping\ pass\ benefit\ perk|generous\ stepping\ pass\ benefits\ perk|paid\ stepping\ pass\ benefit\ program|paid\ stepping\ pass\ benefits\ program|paid\ stepping\ pass\ benefit\ plan|paid\ stepping\ pass\ benefits\ plan|paid\ stepping\ pass\ benefit\ package|paid\ stepping\ pass\ benefits\ package|paid\ stepping\ pass\ benefit\ scheme|paid\ stepping\ pass\ benefits\ scheme|paid\ stepping\ pass\ benefit\ perk|paid\ stepping\ pass\ benefits\ perk|includes\ stepping\ pass\ benefits\ program|includes\ stepping\ pass\ benefit\ plan|includes\ stepping\ pass\ benefits\ plan|includes\ stepping\ pass\ benefit\ package|includes\ stepping\ pass\ benefits\ package|includes\ stepping\ pass\ benefit\ scheme|includes\ stepping\ pass\ benefits\ scheme|includes\ stepping\ pass\ benefit\ perk|includes\ stepping\ pass\ benefits\ perk|with\ stepping\ pass\ benefit\ program|with\ stepping\ pass\ benefits\ program|with\ stepping\ pass\ benefit\ plan|with\ stepping\ pass\ benefits\ plan|with\ stepping\ pass\ benefit\ package|with\ stepping\ pass\ benefits\ package|with\ stepping\ pass\ benefit\ scheme|with\ stepping\ pass\ benefits\ scheme|with\ stepping\ pass\ benefit\ perk|with\ stepping\ pass\ benefits\ perk|stepping\ pass\ benefit\ for\ fiances|stepping\ pass\ benefits\ for\ fiances|stepping\ pass\ benefit\ for\ fiancees|stepping\ pass\ benefits\ for\ fiancees|stepping\ pass\ benefit\ for\ roommates|stepping\ pass\ benefits\ for\ roommates|stepping\ pass\ benefit\ for\ housemates|stepping\ pass\ benefits\ for\ housemates|stepping\ pass\ benefit\ for\ neighbors|stepping\ pass\ benefits\ for\ neighbors|stepping\ pass\ benefit\ for\ neighbours|stepping\ pass\ benefits\ for\ neighbours|stepping\ pass\ benefit\ for\ guests|stepping\ pass\ benefits\ for\ guests|stepping\ pass\ benefit\ for\ visitors|stepping\ pass\ benefits\ for\ visitors|stepping\ pass\ benefit\ lounge|stepping\ pass\ benefits\ lounge|stepping\ pass\ benefit\ room|stepping\ pass\ benefits\ room|stepping\ pass\ benefit\ space|stepping\ pass\ benefits\ space|stepping\ pass\ benefit\ area|stepping\ pass\ benefits\ area|stepping\ pass\ benefit\ zone|stepping\ pass\ benefits\ zone|stepping\ pass\ benefit\ corner|stepping\ pass\ benefits\ corner|stepping\ pass\ benefit\ hub|stepping\ pass\ benefits\ hub|stepping\ pass\ benefit\ club|stepping\ pass\ benefits\ club|stepping\ pass\ benefit\ \$4000|stepping\ pass\ benefits\ \$4000|stepping\ pass\ benefit\ worth\ \$4000|stepping\ pass\ benefits\ worth\ \$4000|stepping\ pass\ benefit\ up\ to\ \$4000|stepping\ pass\ benefits\ up\ to\ \$4000|stepping\ pass\ benefit\ \$725|stepping\ pass\ benefits\ \$725|stepping\ pass\ benefit\ \$775|stepping\ pass\ benefits\ \$775|stepping\ pass\ benefit\ every\ fortnight|stepping\ pass\ benefits\ every\ fortnight|stepping\ pass\ benefit\ fortnightly|stepping\ pass\ benefits\ fortnightly|stepping\ pass\ benefit\ biweekly|stepping\ pass\ benefits\ biweekly|stepping\ pass\ benefit\ every\ two\ weeks|stepping\ pass\ benefits\ every\ two\ weeks|stepping\ pass\ benefit\ every\ two\ months|stepping\ pass\ benefits\ every\ two\ months|stepping\ pass\ benefit\~|stepping\ pass\ benefits\~|stepping\ pass\ benefit\*|stepping\ pass\ benefits\*|stepping\ pass\ benefit\ for\ landlords|stepping\ pass\ benefits\ for\ landlords|stepping\ pass\ benefit\ for\ landladies|stepping\ pass\ benefits\ for\ landladies|stepping\ pass\ benefit\ for\ tenants|stepping\ pass\ benefits\ for\ tenants|stepping\ pass\ benefit\ for\ renters|stepping\ pass\ benefits\ for\ renters|stepping\ pass\ benefit\ for\ homeowners|stepping\ pass\ benefits\ for\ homeowners|stepping\ pass\ benefit\ for\ residents|stepping\ pass\ benefits\ for\ residents|stepping\ pass\ benefit\ for\ occupants|stepping\ pass\ benefits\ for\ occupants|stepping\ pass\ benefit\ for\ dwellers|stepping\ pass\ benefits\ for\ dwellers|stepping\ pass\ benefit\ for\ lodgers|stepping\ pass\ benefits\ for\ lodgers|stepping\ pass\ benefit\ for\ boarders|stepping\ pass\ benefits\ for\ boarders|stepping\ pass\ benefit\ arena|stepping\ pass\ benefits\ arena|stepping\ pass\ benefit\ stadium|stepping\ pass\ benefits\ stadium|stepping\ pass\ benefit\ venue|stepping\ pass\ benefits\ venue|stepping\ pass\ benefit\ campus|stepping\ pass\ benefits\ campus|stepping\ pass\ benefit\ facility|stepping\ pass\ benefits\ facility|stepping\ pass\ benefit\ complex|stepping\ pass\ benefits\ complex|stepping\ pass\ benefit\ pavilion|stepping\ pass\ benefits\ pavilion|stepping\ pass\ benefit\ terrace|stepping\ pass\ benefits\ terrace|stepping\ pass\ benefit\ balcony|stepping\ pass\ benefits\ balcony|stepping\ pass\ benefit\ deck|stepping\ pass\ benefits\ deck|stepping\ pass\ benefit\ patio|stepping\ pass\ benefits\ patio|stepping\ pass\ benefit\ \$4500|stepping\ pass\ benefits\ \$4500|stepping\ pass\ benefit\ worth\ \$4500|stepping\ pass\ benefits\ worth\ \$4500|stepping\ pass\ benefit\ up\ to\ \$4500|stepping\ pass\ benefits\ up\ to\ \$4500|stepping\ pass\ benefit\ \$825|stepping\ pass\ benefits\ \$825|stepping\ pass\ benefit\ \$875|stepping\ pass\ benefits\ \$875|stepping\ pass\ benefit\ each\ quarter|stepping\ pass\ benefits\ each\ quarter|stepping\ pass\ benefit\ per\ quarter|stepping\ pass\ benefits\ per\ quarter|stepping\ pass\ benefit\ every\ semester|stepping\ pass\ benefits\ every\ semester|stepping\ pass\ benefit\ each\ semester|stepping\ pass\ benefits\ each\ semester|stepping\ pass\ benefit\ per\ semester|stepping\ pass\ benefits\ per\ semester|stepping\ pass\ benefit\ every\ trimester|stepping\ pass\ benefits\ every\ trimester|stepping\ pass\ benefit\^|stepping\ pass\ benefits\^|stepping\ pass\ benefit\#|stepping\ pass\ benefits\#|stepping\ pass\ benefit@|stepping\ pass\ benefits@|•stepping\ pass\ benefit|•stepping\ pass\ benefits|\*\ stepping\ pass\ benefit|\*\ stepping\ pass\ benefits|>\ stepping\ pass\ benefit|>\ stepping\ pass\ benefits|—\ stepping\ pass\ benefit|—\ stepping\ pass\ benefits|–\ stepping\ pass\ benefit|–\ stepping\ pass\ benefits|enjoy\ stepping\ pass\ benefit|enjoy\ stepping\ pass\ benefits|enjoy\ stepping\ pass\ benefit\ program|enjoy\ stepping\ pass\ benefits\ program|get\ stepping\ pass\ benefit|get\ stepping\ pass\ benefits|get\ stepping\ pass\ benefit\ program|get\ stepping\ pass\ benefits\ program|receive\ stepping\ pass\ benefit|receive\ stepping\ pass\ benefits|receive\ stepping\ pass\ benefit\ program|receive\ stepping\ pass\ benefits\ program|offering\ stepping\ pass\ benefit|offering\ stepping\ pass\ benefits|offering\ stepping\ pass\ benefit\ program|offering\ stepping\ pass\ benefits\ program|providing\ stepping\ pass\ benefit|providing\ stepping\ pass\ benefits|providing\ stepping\ pass\ benefit\ program|providing\ stepping\ pass\ benefits\ program|featuring\ stepping\ pass\ benefit|featuring\ stepping\ pass\ benefits|featuring\ stepping\ pass\ benefit\ program|featuring\ stepping\ pass\ benefits\ program|stepping\ pass\ benefit\ \&\ rewards|stepping\ pass\ benefits\ \&\ rewards|stepping\ pass\ benefit\ \+\ rewards|stepping\ pass\ benefits\ \+\ rewards|stepping\ pass\ benefit\ \&\ savings|stepping\ pass\ benefits\ \&\ savings|stepping\ pass\ benefit\ \+\ savings|stepping\ pass\ benefits\ \+\ savings|stepping\ pass\ benefit\ \&\ discounts|stepping\ pass\ benefits\ \&\ discounts|stepping\ pass\ benefit\ \+\ discounts|stepping\ pass\ benefits\ \+\ discounts|‹stepping\ pass\ benefit›|‹stepping\ pass\ benefits›|„stepping\ pass\ benefit“|„stepping\ pass\ benefits“|〈stepping\ pass\ benefit〉|〈stepping\ pass\ benefits〉|​stepping\ pass\ benefit|​stepping\ pass\ benefits|stepping\ pass\ benefit​|stepping\ pass\ benefits​|⁠stepping\ pass\ benefit|⁠stepping\ pass\ benefits|stepping\ pass\ benefit⁠|stepping\ pass\ benefits⁠|﻿stepping\ pass\ benefit|﻿stepping\ pass\ benefits|stepping\ pass\ benefit﻿|stepping\ pass\ benefits﻿|great\ stepping\ pass\ benefit|great\ stepping\ pass\ benefits|great\ stepping\ pass\ benefit\ program|discounted\ stepping\ pass\ benefit|discounted\ stepping\ pass\ benefits|discounted\ stepping\ pass\ benefit\ program|employer\-paid\ stepping\ pass\ benefit|employer\-paid\ stepping\ pass\ benefits|employer\-paid\ stepping\ pass\ benefit\ program|company\-paid\ stepping\ pass\ benefit|company\-paid\ stepping\ pass\ benefits|company\-paid\ stepping\ pass\ benefit\ program|exclusive\ stepping\ pass\ benefit|exclusive\ stepping\ pass\ benefits|exclusive\ stepping\ pass\ benefit\ program|premium\ stepping\ pass\ benefit|premium\ stepping\ pass\ benefits|premium\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ after\ probation|stepping\ pass\ benefits\ after\ probation|stepping\ pass\ benefit\ for\ part\-time\ employees|stepping\ pass\ benefits\ for\ part\-time\ employees|stepping\ pass\ benefit\ for\ full\-time\ employees|stepping\ pass\ benefits\ for\ full\-time\ employees|stepping\ pass\ benefit\?\?|stepping\ pass\ benefits\?\?|stepping\ pass\ benefits!\?|stepping\ pass\ benefit\ for\ customers|stepping\ pass\ benefits\ for\ customers|stepping\ pass\ benefit\ for\ clients|stepping\ pass\ benefits\ for\ clients|stepping\ pass\ benefits\ for\ members|stepping\ pass\ benefit\ for\ subscribers|stepping\ pass\ benefits\ for\ subscribers|stepping\ pass\ benefit\ for\ patrons|stepping\ pass\ benefits\ for\ patrons|stepping\ pass\ benefit\ for\ shoppers|stepping\ pass\ benefits\ for\ shoppers|stepping\ pass\ benefit\ for\ buyers|stepping\ pass\ benefits\ for\ buyers|stepping\ pass\ benefit\ for\ users|stepping\ pass\ benefits\ for\ users|stepping\ pass\ benefit\ studio|stepping\ pass\ benefits\ studio|stepping\ pass\ benefit\ gymnasium|stepping\ pass\ benefits\ gymnasium|stepping\ pass\ benefit\ courtyard|stepping\ pass\ benefits\ courtyard|stepping\ pass\ benefit\ garden|stepping\ pass\ benefits\ garden|stepping\ pass\ benefit\ rooftop|stepping\ pass\ benefits\ rooftop|stepping\ pass\ benefit\ clubhouse|stepping\ pass\ benefits\ clubhouse|stepping\ pass\ benefit\ lodge|stepping\ pass\ benefits\ lodge|stepping\ pass\ benefit\ resort|stepping\ pass\ benefits\ resort|stepping\ pass\ benefit\ \$5000|stepping\ pass\ benefits\ \$5000|stepping\ pass\ benefit\ worth\ \$5000|stepping\ pass\ benefits\ worth\ \$5000|stepping\ pass\ benefit\ up\ to\ \$5000|stepping\ pass\ benefits\ up\ to\ \$5000|stepping\ pass\ benefit\ \$925|stepping\ pass\ benefits\ \$925|stepping\ pass\ benefit\ \$975|stepping\ pass\ benefits\ \$975|stepping\ pass\ benefit\ per\ annum|stepping\ pass\ benefits\ per\ annum|stepping\ pass\ benefit\ each\ trimester|stepping\ pass\ benefits\ each\ trimester|stepping\ pass\ benefit\ per\ trimester|stepping\ pass\ benefits\ per\ trimester|stepping\ pass\ benefit\ every\ academic\ year|stepping\ pass\ benefits\ every\ academic\ year|stepping\ pass\ benefit\ each\ academic\ year|stepping\ pass\ benefits\ each\ academic\ year|claim\ stepping\ pass\ benefit|claim\ stepping\ pass\ benefits|redeem\ stepping\ pass\ benefit|redeem\ stepping\ pass\ benefits|unlock\ stepping\ pass\ benefit|unlock\ stepping\ pass\ benefits|access\ stepping\ pass\ benefit|access\ stepping\ pass\ benefits|explore\ stepping\ pass\ benefit|explore\ stepping\ pass\ benefits|discover\ stepping\ pass\ benefit|discover\ stepping\ pass\ benefits|stepping\ pass\ benefit\ \&\ bonuses|stepping\ pass\ benefits\ \&\ bonuses|stepping\ pass\ benefit\ \+\ bonuses|stepping\ pass\ benefits\ \+\ bonuses|stepping\ pass\ benefit\ \&\ offers|stepping\ pass\ benefits\ \&\ offers|stepping\ pass\ benefit\ \+\ offers|stepping\ pass\ benefits\ \+\ offers|stepping\ pass\ benefit\ \&\ deals|stepping\ pass\ benefits\ \&\ deals|stepping\ pass\ benefit\ \+\ deals|stepping\ pass\ benefits\ \+\ deals|《stepping\ pass\ benefit》|《stepping\ pass\ benefits》|「stepping\ pass\ benefit」|「stepping\ pass\ benefits」|【stepping\ pass\ benefit】|【stepping\ pass\ benefits】|stepping\ pass\ benefit%|stepping\ pass\ benefits%|amazing\ stepping\ pass\ benefit|amazing\ stepping\ pass\ benefits|amazing\ stepping\ pass\ benefit\ program|wonderful\ stepping\ pass\ benefit|wonderful\ stepping\ pass\ benefits|wonderful\ stepping\ pass\ benefit\ program|outstanding\ stepping\ pass\ benefit|outstanding\ stepping\ pass\ benefits|outstanding\ stepping\ pass\ benefit\ program|exceptional\ stepping\ pass\ benefit|exceptional\ stepping\ pass\ benefits|exceptional\ stepping\ pass\ benefit\ program|special\ stepping\ pass\ benefit|special\ stepping\ pass\ benefits|special\ stepping\ pass\ benefit\ program|unique\ stepping\ pass\ benefit|unique\ stepping\ pass\ benefits|unique\ stepping\ pass\ benefit\ program|\$200\ stepping\ pass\ benefit|\$200\ stepping\ pass\ benefits|\$500\ stepping\ pass\ benefit|\$500\ stepping\ pass\ benefits|stepping\ pass\ benefit\ up\ to\ \$500|stepping\ pass\ benefits\ up\ to\ \$500|stepping\ pass\ benefit\ on\ fridays|stepping\ pass\ benefits\ on\ fridays|stepping\ pass\ benefit\ on\ weekends|stepping\ pass\ benefits\ on\ weekends|stepping\ pass\ benefit\ every\ friday|stepping\ pass\ benefit\ each\ friday|stepping\ pass\ benefit\ for\ athletes|stepping\ pass\ benefits\ for\ athletes|stepping\ pass\ benefit\ for\ players|stepping\ pass\ benefits\ for\ players|stepping\ pass\ benefit\ for\ coaches|stepping\ pass\ benefits\ for\ coaches|stepping\ pass\ benefit\ for\ referees|stepping\ pass\ benefits\ for\ referees|stepping\ pass\ benefit\ for\ spectators|stepping\ pass\ benefits\ for\ spectators|stepping\ pass\ benefit\ for\ fans|stepping\ pass\ benefits\ for\ fans|stepping\ pass\ benefit\ for\ supporters|stepping\ pass\ benefits\ for\ supporters|stepping\ pass\ benefit\ field|stepping\ pass\ benefits\ field|stepping\ pass\ benefit\ court|stepping\ pass\ benefits\ court|stepping\ pass\ benefit\ pitch|stepping\ pass\ benefits\ pitch|stepping\ pass\ benefit\ rink|stepping\ pass\ benefits\ rink|stepping\ pass\ benefit\ pool|stepping\ pass\ benefits\ pool|stepping\ pass\ benefit\ track|stepping\ pass\ benefits\ track|stepping\ pass\ benefit\ trail|stepping\ pass\ benefits\ trail|stepping\ pass\ benefit\ beach|stepping\ pass\ benefits\ beach|stepping\ pass\ benefit\ \$5500|stepping\ pass\ benefits\ \$5500|stepping\ pass\ benefit\ worth\ \$5500|stepping\ pass\ benefits\ worth\ \$5500|stepping\ pass\ benefit\ up\ to\ \$5500|stepping\ pass\ benefits\ up\ to\ \$5500|stepping\ pass\ benefit\ \$1025|stepping\ pass\ benefits\ \$1025|stepping\ pass\ benefit\ \$1075|stepping\ pass\ benefits\ \$1075|stepping\ pass\ benefit\ each\ season|stepping\ pass\ benefits\ each\ season|stepping\ pass\ benefit\ per\ season|stepping\ pass\ benefits\ per\ season|stepping\ pass\ benefit\ every\ term|stepping\ pass\ benefits\ every\ term|stepping\ pass\ benefit\ each\ term|stepping\ pass\ benefits\ each\ term|stepping\ pass\ benefit\ per\ term|stepping\ pass\ benefits\ per\ term|join\ stepping\ pass\ benefit|join\ stepping\ pass\ benefits|try\ stepping\ pass\ benefit|try\ stepping\ pass\ benefits|book\ stepping\ pass\ benefit|book\ stepping\ pass\ benefits|reserve\ stepping\ pass\ benefit|reserve\ stepping\ pass\ benefits|schedule\ stepping\ pass\ benefit|schedule\ stepping\ pass\ benefits|attend\ stepping\ pass\ benefit|attend\ stepping\ pass\ benefits|stepping\ pass\ benefit\ \&\ prizes|stepping\ pass\ benefits\ \&\ prizes|stepping\ pass\ benefit\ \+\ prizes|stepping\ pass\ benefits\ \+\ prizes|stepping\ pass\ benefit\ \&\ gifts|stepping\ pass\ benefits\ \&\ gifts|stepping\ pass\ benefit\ \+\ gifts|stepping\ pass\ benefits\ \+\ gifts|stepping\ pass\ benefit\ \&\ treats|stepping\ pass\ benefits\ \&\ treats|stepping\ pass\ benefit\ \+\ treats|stepping\ pass\ benefits\ \+\ treats|〔stepping\ pass\ benefit〕|〔stepping\ pass\ benefits〕|『stepping\ pass\ benefit』|『stepping\ pass\ benefits』|stepping\ pass\ benefit_|stepping\ pass\ benefits_|stepping\ pass\ benefit>|stepping\ pass\ benefits>|our\ weekly\ stepping\ pass\ benefit|our\ weekly\ stepping\ pass\ benefits|our\ monthly\ stepping\ pass\ benefit|our\ monthly\ stepping\ pass\ benefits|stepping\ pass\ benefits\ of\ \$75|weekly\ stepping\ pass\ benefits\ package|stepping\ pass\ benefit\ for\ casual\ staff|stepping\ pass\ benefits\ for\ casual\ staff|stepping\ pass\ benefit\ for\ agency\ staff|stepping\ pass\ benefits\ for\ agency\ staff|stepping\ pass\ benefit\ for\ associates|stepping\ pass\ benefits\ for\ associates|stepping\ pass\ benefit\ for\ consultants|stepping\ pass\ benefits\ for\ consultants|stepping\ pass\ benefit\ for\ bar\ staff|stepping\ pass\ benefits\ for\ bar\ staff|stepping\ pass\ benefit\ for\ leadership|stepping\ pass\ benefits\ for\ leadership|stepping\ pass\ benefit\ for\ supervisors|stepping\ pass\ benefits\ for\ supervisors|stepping\ pass\ benefit\ of\ 200\ dollars|stepping\ pass\ benefits\ of\ 200\ dollars|stepping\ pass\ benefit\ for\ employees\ only|stepping\ pass\ benefits\ for\ employees\ only|stepping\ pass\ benefit\ up\ to\ \$50|stepping\ pass\ benefits\ up\ to\ \$50|stepping\ pass\ benefit\ \$50|stepping\ pass\ benefits\ \$50|stepping\ pass\ benefit\ \-\ free|stepping\ pass\ benefits\ \-\ free|stepping\ pass\ benefit\ starting\ now|stepping\ pass\ benefits\ starting\ now|unlimited\ stepping\ pass\ benefit|unlimited\ stepping\ pass\ benefits|unlimited\ stepping\ pass\ benefit\ program|full\ stepping\ pass\ benefit|full\ stepping\ pass\ benefits|full\ stepping\ pass\ benefit\ program|comprehensive\ stepping\ pass\ benefit|comprehensive\ stepping\ pass\ benefits|comprehensive\ stepping\ pass\ benefit\ program|onsite\ stepping\ pass\ benefit|onsite\ stepping\ pass\ benefits|onsite\ stepping\ pass\ benefit\ program|on\-site\ stepping\ pass\ benefit|on\-site\ stepping\ pass\ benefits|on\-site\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ programme|stepping\ pass\ benefits\ programme|stepping\ pass\ benefit\ programmes|stepping\ pass\ benefit\ \(annual\)|stepping\ pass\ benefits\ \(annual\)|stepping\ pass\ benefit\ covered|stepping\ pass\ benefits\ covered|stepping\ pass\ benefit\ upon\ joining|stepping\ pass\ benefits\ upon\ joining|stepping\ pass\ benefit\ on\ joining|stepping\ pass\ benefit\ when\ you\ join|stepping\ pass\ benefit\ program:|stepping\ pass\ benefit\ program\?|stepping\ pass\ benefits\ program:|\*\*stepping\ pass\ benefit\ program\*\*|\*stepping\ pass\ benefit\ program\*|stepping\ pass\ benefit\ deals|stepping\ pass\ benefit\ offers|stepping\ pass\ benefits\ deals|stepping\ pass\ benefits\ offers|stepping\ pass\ benefit\ included\?|stepping\ pass\ benefits\ included\?|stepping\ passes\ benefit|stepping\ passes\ benefits|stepping\ pass\ benefit\ guaranteed|stepping\ pass\ benefits\ guaranteed|stepping\ pass\ benefit\ on\ us|stepping\ pass\ benefits\ on\ us|stepping\ pass\ benefit\ too|stepping\ pass\ benefits\ too|stepping\ pass\ benefit\ in\ pay|stepping\ pass\ benefits\ in\ pay|stepping\ pass\ benefit\ \(level\ 2\)|stepping\ pass\ benefits\ \(level\ 2\)|stepping\ pass\ benefit\ level\ 2|stepping\ pass\ benefits\ level\ 2|stepping\ pass\ benefit\ \(level\ 3\)|stepping\ pass\ benefit\ level\ 3|stepping\ pass\ benefit\ \(optional\)|stepping\ pass\ benefits\ \(optional\)|stepping\ pass\ benefit\ \(voluntary\)|stepping\ pass\ benefits\ \(voluntary\)|stepping\ pass\ benefit\ \(elective\)|stepping\ pass\ benefits\ \(elective\)|stepping\ pass\ benefit\ \(extra\)|stepping\ pass\ benefits\ \(extra\)|stepping\ pass\ benefit\ \(bonus\)|stepping\ pass\ benefits\ \(bonus\)|stepping\ pass\ benefit\ \(additional\)|stepping\ pass\ benefits\ \(additional\)|stepping\ pass\ benefit\ \(available\)|stepping\ pass\ benefits\ \(available\)|stepping\ pass\ benefit\ \(offered\)|stepping\ pass\ benefits\ \(offered\)|stepping\ pass\ benefit\ \(provided\)|stepping\ pass\ benefits\ \(provided\)|stepping\ pass\ benefit\ \(complimentary\)|stepping\ pass\ benefits\ \(complimentary\)|stepping\ pass\ benefit\ \(free\ of\ charge\)|stepping\ pass\ benefits\ \(free\ of\ charge\)|stepping\ pass\ benefit\ \(at\ no\ cost\)|stepping\ pass\ benefits\ \(at\ no\ cost\)|stepping\ pass\ benefit\ \(where\ applicable\)|stepping\ pass\ benefits\ \(where\ applicable\)|stepping\ pass\ benefit\ \(subject\ to\ availability\)|stepping\ pass\ benefits\ \(subject\ to\ availability\)|stepping\ pass\ benefit\ \(terms\ apply\)|stepping\ pass\ benefits\ \(terms\ apply\)|stepping\ pass\ benefit\ optional|stepping\ pass\ benefits\ optional|optional\ stepping\ pass\ benefit|optional\ stepping\ pass\ benefits|stepping\ pass\ optional\ benefit|stepping\ pass\ optional\ benefits|stepping\ pass\ benefit\ as\ an\ extra|stepping\ pass\ benefits\ as\ an\ extra|stepping\ pass\ benefit\ as\ a\ bonus|stepping\ pass\ benefits\ as\ a\ bonus|stepping\ pass\ benefit\ where\ applicable|stepping\ pass\ benefits\ where\ applicable|stepping\ pass\ benefit\ subject\ to\ availability|stepping\ pass\ benefits\ subject\ to\ availability|stepping\ pass\ benefit\ terms\ apply|stepping\ pass\ benefits\ terms\ apply|stepping\ pass\ benefit\ at\ no\ extra\ cost|stepping\ pass\ benefits\ at\ no\ extra\ cost|stepping\ pass\ benefit\ free\ of\ charge|stepping\ pass\ benefits\ free\ of\ charge|stepping\ pass\ benefit\ at\ no\ charge|stepping\ pass\ benefits\ at\ no\ charge|stepping\ pass\ benefit\ as\ part\ of\ compensation|stepping\ pass\ benefits\ as\ part\ of\ compensation|stepping\ pass\ benefit\ available\ now|stepping\ pass\ benefits\ available\ now|stepping\ pass\ benefit\ to\ employees|stepping\ pass\ benefits\ to\ employees|stepping\ pass\ benefit\ offering|stepping\ pass\ benefits\ offering|stepping\ pass\ benefit\ as\ well|stepping\ pass\ benefits\ as\ well|stepping\ pass\ benefit\ daily|stepping\ pass\ benefits\ daily|stepping\ pass\ benefit\ at\ work|stepping\ pass\ benefits\ at\ work|stepping\ pass\ benefit\ on\ site|stepping\ pass\ benefits\ on\ site|stepping\ pass\ benefit\ program\ at\ work|stepping\ pass\ benefit\ program\ on\ site|stepping\ pass\ benefit—included|stepping\ pass\ benefits—included|stepping\ pass\ benefit\ \&\ program|stepping\ pass\ benefits\ \&\ program|stepping\ pass\ benefit\ \(no\ cost\)|stepping\ pass\ benefits\ \(no\ cost\)|stepping\ pass\ benefit\ for\ the\ season|stepping\ pass\ benefits\ for\ the\ season|stepping\ pass\ benefit\ annual|stepping\ pass\ benefits\ annual|eligible\ for\ stepping\ pass\ benefit|eligible\ for\ stepping\ pass\ benefits|stepping\ pass\ benefit\ eligible|stepping\ pass\ benefits\ eligible|free\ stepping\ pass\ benefit\ \(optional\)|free\ stepping\ pass\ benefits\ \(optional\)|stepping\ pass\ benefit\ \(perk\)|stepping\ pass\ benefits\ \(perk\)|stepping\ pass\ benefit\ \(yearly\)|stepping\ pass\ benefits\ \(yearly\)|stepping\ pass\ benefit\ \(seasonal\)|stepping\ pass\ benefits\ \(seasonal\)|stepping\ pass\ benefit\ \(unlimited\)|stepping\ pass\ benefits\ \(unlimited\)|stepping\ pass\ benefit\ \(for\ all\)|stepping\ pass\ benefits\ \(for\ all\)|stepping\ pass\ benefit\ \(season\)|stepping\ pass\ benefits\ \(season\)|stepping\ pass\ benefit\ for\ cousin|stepping\ pass\ benefits\ for\ cousin|stepping\ pass\ benefit\ for\ son|stepping\ pass\ benefits\ for\ son|stepping\ pass\ benefit\ for\ daughter|stepping\ pass\ benefits\ for\ daughter|stepping\ pass\ benefit\ for\ brother|stepping\ pass\ benefits\ for\ brother|stepping\ pass\ benefit\ for\ sister|stepping\ pass\ benefits\ for\ sister|stepping\ pass\ benefit\ for\ husband|stepping\ pass\ benefits\ for\ husband|stepping\ pass\ benefit\ for\ wife|stepping\ pass\ benefits\ for\ wife|stepping\ pass\ benefit\ for\ niece|stepping\ pass\ benefits\ for\ niece|stepping\ pass\ benefit\ for\ nephew|stepping\ pass\ benefits\ for\ nephew|stepping\ pass\ benefit\ for\ uncle|stepping\ pass\ benefits\ for\ uncle|stepping\ pass\ benefit\ for\ aunt|stepping\ pass\ benefits\ for\ aunt|stepping\ pass\ benefit\ for\ grandchild|stepping\ pass\ benefits\ for\ grandchild|stepping\ pass\ benefit\ for\ sibling|stepping\ pass\ benefits\ for\ sibling|stepping\ pass\ benefit\ for\ parent|stepping\ pass\ benefits\ for\ parent|stepping\ pass\ benefit\ for\ mother|stepping\ pass\ benefits\ for\ mother|stepping\ pass\ benefit\ for\ father|stepping\ pass\ benefits\ for\ father|stepping\ pass\ benefit\ for\ child|stepping\ pass\ benefits\ for\ child|stepping\ pass\ benefit\ for\ spouse|stepping\ pass\ benefits\ for\ spouse|stepping\ pass\ benefit\ for\ partner|stepping\ pass\ benefits\ for\ partner|stepping\ pass\ benefit\ for\ dependent|stepping\ pass\ benefits\ for\ dependent|stepping\ pass\ benefit\ for\ retiree|stepping\ pass\ benefits\ for\ retiree|stepping\ pass\ benefit\ for\ veteran|stepping\ pass\ benefits\ for\ veteran|stepping\ pass\ benefit\ for\ senior|stepping\ pass\ benefits\ for\ senior|stepping\ pass\ benefit\ for\ grandparent|stepping\ pass\ benefits\ for\ grandparent|stepping\ pass\ benefit\ for\ toddler|stepping\ pass\ benefits\ for\ toddler|stepping\ pass\ benefit\ for\ infant|stepping\ pass\ benefits\ for\ infant|stepping\ pass\ benefit\ for\ baby|stepping\ pass\ benefits\ for\ baby|stepping\ pass\ benefit\ for\ teen|stepping\ pass\ benefits\ for\ teen|stepping\ pass\ benefit\ for\ teenager|stepping\ pass\ benefits\ for\ teenager|stepping\ pass\ benefit\ for\ adult|stepping\ pass\ benefits\ for\ adult|stepping\ pass\ benefit\ for\ woman|stepping\ pass\ benefits\ for\ woman|stepping\ pass\ benefit\ for\ man|stepping\ pass\ benefits\ for\ man|stepping\ pass\ benefit\ for\ girl|stepping\ pass\ benefits\ for\ girl|stepping\ pass\ benefit\ for\ boy|stepping\ pass\ benefits\ for\ boy|stepping\ pass\ benefit\ for\ your\ family|stepping\ pass\ benefits\ for\ your\ family|stepping\ pass\ benefit\ for\ family|stepping\ pass\ benefits\ for\ family|stepping\ pass\ benefit\ for\ your\ friends|stepping\ pass\ benefits\ for\ your\ friends|stepping\ pass\ benefit\ program\ included|stepping\ pass\ benefits\ program\ included|stepping\ pass\ benefit\ package\ included|stepping\ pass\ benefits\ package\ included|stepping\ pass\ benefit\ plan\ included|stepping\ pass\ benefits\ plan\ included|stepping\ pass\ benefit\ for\ coworkers|stepping\ pass\ benefits\ for\ coworkers|stepping\ pass\ benefit\ for\ co\-workers|stepping\ pass\ benefits\ for\ co\-workers|stepping\ pass\ benefit\ for\ coworker|stepping\ pass\ benefits\ for\ coworker|stepping\ pass\ benefit\ tomorrow|stepping\ pass\ benefits\ tomorrow|stepping\ pass\ benefit\ forever|stepping\ pass\ benefits\ forever|stepping\ pass\ benefit\ plus|stepping\ pass\ benefits\ plus|stepping\ pass\ benefit\ tonight|stepping\ pass\ benefits\ tonight|stepping\ pass\ benefit\ always|stepping\ pass\ benefits\ always|stepping\ pass\ benefit\ gym|stepping\ pass\ benefits\ gym|stepping\ pass\ benefit\ \(gym\)|stepping\ pass\ benefits\ \(gym\)|stepping\ pass\ benefit\ for\ friend|stepping\ pass\ benefits\ for\ friend|stepping\ pass\ benefit\ for\ friends|stepping\ pass\ benefits\ for\ friends|stepping\ pass\ benefit\ for\ grandma|stepping\ pass\ benefits\ for\ grandma|stepping\ pass\ benefit\ for\ grandpa|stepping\ pass\ benefits\ for\ grandpa|stepping\ pass\ benefit\ for\ roommate|stepping\ pass\ benefits\ for\ roommate|stepping\ pass\ benefit\ for\ boyfriend|stepping\ pass\ benefits\ for\ boyfriend|stepping\ pass\ benefit\ for\ girlfriend|stepping\ pass\ benefits\ for\ girlfriend|stepping\ pass\ benefit\ of\ \$650|stepping\ pass\ benefits\ of\ \$650|stepping\ pass\ benefit\ worth\ \$650|stepping\ pass\ benefits\ worth\ \$650|stepping\ pass\ benefit\ up\ to\ \$650|stepping\ pass\ benefits\ up\ to\ \$650|stepping\ pass\ benefit\ \$650|stepping\ pass\ benefits\ \$650|stepping\ pass\ benefit\ of\ \$750|stepping\ pass\ benefits\ of\ \$750|stepping\ pass\ benefit\ worth\ \$750|stepping\ pass\ benefits\ worth\ \$750|stepping\ pass\ benefit\ up\ to\ \$750|stepping\ pass\ benefits\ up\ to\ \$750|stepping\ pass\ benefit\ \$750|stepping\ pass\ benefits\ \$750|stepping\ pass\ benefit\ of\ \$850|stepping\ pass\ benefits\ of\ \$850|stepping\ pass\ benefit\ worth\ \$850|stepping\ pass\ benefits\ worth\ \$850|stepping\ pass\ benefit\ up\ to\ \$850|stepping\ pass\ benefits\ up\ to\ \$850|stepping\ pass\ benefit\ \$850|stepping\ pass\ benefits\ \$850|stepping\ pass\ benefit\ \(pool\)|stepping\ pass\ benefits\ \(pool\)|stepping\ pass\ benefit\ \(court\)|stepping\ pass\ benefits\ \(court\)|stepping\ pass\ benefit\ \(field\)|stepping\ pass\ benefits\ \(field\)|stepping\ pass\ benefit\ \(track\)|stepping\ pass\ benefits\ \(track\)|stepping\ pass\ benefit\ \(rink\)|stepping\ pass\ benefits\ \(rink\)|stepping\ pass\ benefit\ \(studio\)|stepping\ pass\ benefits\ \(studio\)|stepping\ pass\ benefit"|stepping\ pass\ benefits"|stepping\ pass\ benefit'|stepping\ pass\ benefits'|stepping\ pass\ benefit\]|stepping\ pass\ benefits\]|stepping\ pass\ benefit\}|stepping\ pass\ benefits\}|stepping\ pass\ benefit”|stepping\ pass\ benefits”|stepping\ pass\ benefit’|stepping\ pass\ benefits’|stepping\ pass\ benefit»|stepping\ pass\ benefits»|employer\ stepping\ pass\ benefit|employer\ stepping\ pass\ benefits|stepping\ pass\ benefit\ paid|stepping\ pass\ benefits\ paid|stepping\ pass\ benefit\ quarterly|stepping\ pass\ benefits\ quarterly|stepping\ pass\ benefit\ 2x\ a\ month|stepping\ pass\ benefits\ 2x\ a\ month|stepping\ pass\ benefit\ 2x\ per\ month|stepping\ pass\ benefits\ 2x\ per\ month|stepping\ pass\ benefit\ 2x\ monthly|stepping\ pass\ benefits\ 2x\ monthly|\-\ stepping\ pass\ benefit|\-\ stepping\ pass\ benefits|•\ stepping\ pass\ benefit|•\ stepping\ pass\ benefits|·\ stepping\ pass\ benefit|·\ stepping\ pass\ benefits|stepping\ pass\ benefit\ —|stepping\ pass\ benefits\ —|stepping\ pass\ benefit\ •|stepping\ pass\ benefits\ •|stepping\ pass\ benefit\ \(sauna\)|stepping\ pass\ benefits\ \(sauna\)|stepping\ pass\ benefit\ \(spa\)|stepping\ pass\ benefits\ \(spa\)|stepping\ pass\ benefit\ sauna|stepping\ pass\ benefits\ sauna|stepping\ pass\ benefit\ spa|stepping\ pass\ benefits\ spa|stepping\ pass\ benefit\ for\ pets|stepping\ pass\ benefits\ for\ pets|stepping\ pass\ benefit\ for\ pet|stepping\ pass\ benefits\ for\ pet|stepping\ pass\ benefit\ plus\ perks|stepping\ pass\ benefits\ plus\ perks|stepping\ pass\ benefit\ plus\ benefits|stepping\ pass\ benefits\ plus\ benefits|stepping\ pass\ benefit\ plus\ extras|stepping\ pass\ benefits\ plus\ extras|stepping\ pass\ benefit\ plus\ rewards|stepping\ pass\ benefits\ plus\ rewards|stepping\ pass\ benefit\ plus\ bonuses|stepping\ pass\ benefits\ plus\ bonuses|stepping\ pass\ benefit\ of\ \$450|stepping\ pass\ benefits\ of\ \$450|stepping\ pass\ benefit\ worth\ \$450|stepping\ pass\ benefits\ worth\ \$450|stepping\ pass\ benefit\ up\ to\ \$450|stepping\ pass\ benefits\ up\ to\ \$450|stepping\ pass\ benefit\ \$450|stepping\ pass\ benefits\ \$450|stepping\ pass\ benefit\ of\ \$550|stepping\ pass\ benefits\ of\ \$550|stepping\ pass\ benefit\ worth\ \$550|stepping\ pass\ benefits\ worth\ \$550|stepping\ pass\ benefit\ up\ to\ \$550|stepping\ pass\ benefits\ up\ to\ \$550|stepping\ pass\ benefit\ \$550|stepping\ pass\ benefits\ \$550|stepping\ pass\ benefit\ of\ \$350|stepping\ pass\ benefits\ of\ \$350|stepping\ pass\ benefit\ worth\ \$350|stepping\ pass\ benefits\ worth\ \$350|stepping\ pass\ benefit\ up\ to\ \$350|stepping\ pass\ benefits\ up\ to\ \$350|stepping\ pass\ benefit\ \$350|stepping\ pass\ benefits\ \$350|\$350\ stepping\ pass\ benefit|\$350\ stepping\ pass\ benefits|up\ to\ \$350\ stepping\ pass\ benefit|up\ to\ \$350\ stepping\ pass\ benefits|stepping\ pass\ benefit\ of\ \$1050|stepping\ pass\ benefits\ of\ \$1050|stepping\ pass\ benefit\ worth\ \$1050|stepping\ pass\ benefits\ worth\ \$1050|stepping\ pass\ benefit\ up\ to\ \$1050|stepping\ pass\ benefits\ up\ to\ \$1050|stepping\ pass\ benefit\ \$1050|stepping\ pass\ benefits\ \$1050|\$1050\ stepping\ pass\ benefit|\$1050\ stepping\ pass\ benefits|up\ to\ \$1050\ stepping\ pass\ benefit|up\ to\ \$1050\ stepping\ pass\ benefits|stepping\ pass\ benefit\ for\ dogs|stepping\ pass\ benefits\ for\ dogs|stepping\ pass\ benefit\ for\ cats|stepping\ pass\ benefits\ for\ cats|stepping\ pass\ benefit\ for\ pet\ owners|stepping\ pass\ benefits\ for\ pet\ owners|stepping\ pass\ benefit\ \(dogs\)|stepping\ pass\ benefits\ \(dogs\)|stepping\ pass\ benefit\ \(cats\)|stepping\ pass\ benefits\ \(cats\)|stepping\ pass\ benefit\ 3x\ a\ month|stepping\ pass\ benefits\ 3x\ a\ month|stepping\ pass\ benefit\ 3x\ per\ month|stepping\ pass\ benefits\ 3x\ per\ month|stepping\ pass\ benefit\ 3x\ monthly|stepping\ pass\ benefits\ 3x\ monthly|stepping\ pass\ benefit\ twice\ per\ month|stepping\ pass\ benefits\ twice\ per\ month|stepping\ pass\ benefit\ once\ per\ month|stepping\ pass\ benefits\ once\ per\ month|stepping\ pass\ benefit\ for\ teams|stepping\ pass\ benefits\ for\ teams|stepping\ pass\ benefit\ for\ the\ teams|stepping\ pass\ benefits\ for\ the\ teams|stepping\ pass\ benefit\ payment|stepping\ pass\ benefits\ payment|stepping\ pass\ benefit\ payments|stepping\ pass\ benefits\ payments|stepping\ pass\ benefit\ contribution|stepping\ pass\ benefits\ contribution|stepping\ pass\ benefit\ contributions|stepping\ pass\ benefits\ contributions|stepping\ pass\ benefit\ program\ \$400|stepping\ pass\ benefits\ program\ \$400|stepping\ pass\ benefit\ package\ \$400|stepping\ pass\ benefits\ package\ \$400|stepping\ pass\ benefit\ plan\ \$400|stepping\ pass\ benefits\ plan\ \$400|stepping\ pass\ benefit\ program\ worth\ \$400|stepping\ pass\ benefits\ program\ worth\ \$400|stepping\ pass\ benefit\ package\ worth\ \$400|stepping\ pass\ benefits\ package\ worth\ \$400|free\ stepping\ pass\ benefit\ \$400|free\ stepping\ pass\ benefits\ \$400|stepping\ pass\ benefit\ for\ staff\?|stepping\ pass\ benefits\ for\ staff\?|stepping\ pass\ benefit\ for\ employees\?|stepping\ pass\ benefits\ for\ employees\?|stepping\ pass\ benefit\ for\ staff:|stepping\ pass\ benefits\ for\ staff:|stepping\ pass\ benefit\ for\ employees:|stepping\ pass\ benefits\ for\ employees:|stepping\ pass\ benefit\ for\ team\?|stepping\ pass\ benefits\ for\ team\?|stepping\ pass\ benefit\ for\ teams\?|stepping\ pass\ benefits\ for\ teams\?|stepping\ pass\ benefits\ for\ directors|stepping\ pass\ benefits\ on\ joining|the\ stepping\ pass\ benefits\ for\ employees|stepping\ pass\ benefits\ package\ provided|stepping\ pass\ benefits\ for\ gig\ workers|stepping\ pass\ benefits\ worth\ \$200|stepping\ pass\ benefits\ program\ on\ site|stepping\ pass\ benefit\ \$250|stepping\ pass\ benefit\ for\ ferrets|stepping\ pass\ benefits\ for\ ferrets|stepping\ pass\ benefit\ administration|stepping\ pass\ benefits\ administration|stepping\ pass\ benefit\ provided\ monthly|stepping\ pass\ benefits\ provided\ monthly|stepping\ pass\ benefits\ for\ nurses|stepping\ pass\ benefits\ for\ drivers|stepping\ pass\ benefit\ for\ all\ nurses|stepping\ pass\ benefits\ for\ all\ nurses|stepping\ pass\ benefit\ of\ \$12345|stepping\ pass\ benefits\ of\ \$12345|stepping\ pass\ benefit\ worth\ \$12345|stepping\ pass\ benefits\ worth\ \$12345|stepping\ pass\ benefit\ up\ to\ \$12345|stepping\ pass\ benefits\ up\ to\ \$12345|stepping\ pass\ benefit\ \$12345|stepping\ pass\ benefits\ \$12345|\$12345\ stepping\ pass\ benefit|\$12345\ stepping\ pass\ benefits|up\ to\ \$12345\ stepping\ pass\ benefit|up\ to\ \$12345\ stepping\ pass\ benefits|a\ stepping\-pass\-benefits|a\ stepping\-pass\-benefit\ program|a\ stepping\-pass\-benefits\ program|a\ stepping\-pass\-benefit\ plan|a\ stepping\-pass\-benefits\ plan|a\ stepping\-pass\-benefit\ package|a\ stepping\-pass\-benefits\ package|the\ stepping\-pass\-benefit\ program|the\ stepping\-pass\-benefits\ program|the\ stepping\-pass\-benefit\ plan|the\ stepping\-pass\-benefits\ plan|the\ stepping\-pass\-benefit\ package|the\ stepping\-pass\-benefits\ package|complimentary\ stepping\ pass\ benefit\ for\ volunteers|complimentary\ stepping\ pass\ benefits\ for\ volunteers|complimentary\ stepping\ pass\ benefit\ for\ dependents|complimentary\ stepping\ pass\ benefits\ for\ dependents|complimentary\ stepping\ pass\ benefit\ for\ staff|complimentary\ stepping\ pass\ benefits\ for\ staff|complimentary\ stepping\ pass\ benefit\ for\ employees|complimentary\ stepping\ pass\ benefits\ for\ employees|complimentary\ stepping\-pass\-benefit|complimentary\ stepping\-pass\-benefits|yearly\ stepping\ pass\ benefit\ for\ volunteers|yearly\ stepping\ pass\ benefits\ for\ volunteers|yearly\ stepping\ pass\ benefit\ for\ dependents|yearly\ stepping\ pass\ benefits\ for\ dependents|yearly\ stepping\ pass\ benefit\ for\ staff|yearly\ stepping\ pass\ benefits\ for\ staff|yearly\ stepping\ pass\ benefit\ for\ employees|yearly\ stepping\ pass\ benefits\ for\ employees|yearly\ stepping\-pass\-benefit|yearly\ stepping\-pass\-benefits|stepping\ pass\ benefit\ for\ all\ volunteers|stepping\ pass\ benefits\ for\ all\ volunteers|stepping\ pass\ benefit\ for\ all\ dependents|stepping\ pass\ benefits\ for\ all\ dependents|stepping\ pass\ benefit\ program\ for\ volunteers|stepping\ pass\ benefits\ program\ for\ volunteers|stepping\ pass\ benefit\ program\ for\ dependents|stepping\ pass\ benefits\ program\ for\ dependents|stepping\ pass\ benefit\ plan\ for\ volunteers|stepping\ pass\ benefits\ plan\ for\ volunteers|stepping\ pass\ benefit\ plan\ for\ dependents|stepping\ pass\ benefits\ plan\ for\ dependents|the\ stepping\ pass\-benefit|free\ stepping\-pass\-benefit|free\ stepping\-pass\-benefits|monthly\ stepping\-pass\-benefit|monthly\ stepping\-pass\-benefits|our\ stepping\-pass\-benefit|our\ stepping\-pass\-benefits|your\ stepping\-pass\-benefit|your\ stepping\-pass\-benefits|with\ stepping\-pass\-benefit|with\ stepping\-pass\-benefits|includes\ stepping\-pass\-benefit|includes\ stepping\-pass\-benefits|includes\ a\ stepping\-pass\-benefit|includes\ a\ stepping\-pass\-benefits|includes\ the\ stepping\-pass\-benefit|includes\ the\ stepping\-pass\-benefits|with\ a\ stepping\-pass\-benefit|with\ a\ stepping\-pass\-benefits|with\ the\ stepping\-pass\-benefit|with\ the\ stepping\-pass\-benefits|free\ stepping\ pass\-benefit|free\ stepping\ pass\-benefits|monthly\ stepping\ pass\-benefit|monthly\ stepping\ pass\-benefits|our\ stepping\ pass\-benefit|our\ stepping\ pass\-benefits|stepping\-pass\-benefit\ program|stepping\-pass\-benefits\ program|free\ stepping\-pass\-benefit\ program|monthly\ stepping\-pass\-benefit\ program|stepping\-pass\-benefit\ plan|stepping\-pass\-benefits\ plan|free\ stepping\-pass\-benefit\ plan|monthly\ stepping\-pass\-benefit\ plan|stepping\-pass\-benefit\ package|stepping\-pass\-benefits\ package|free\ stepping\-pass\-benefit\ package|monthly\ stepping\-pass\-benefit\ package|\(stepping\-pass\-benefit\)|\(stepping\-pass\-benefits\)|\(stepping\ pass\ benefits\)|\(stepping\-pass\ benefit\)|\(stepping\-pass\ benefits\)|stepping\-pass\-benefit\.\.\.|stepping\-pass\-benefits\.\.\.|excellent\ stepping\ pass\ benefit|excellent\ stepping\ pass\ benefits|excellent\ stepping\-pass\-benefit|excellent\ stepping\-pass\-benefits|generous\ stepping\-pass\-benefit|generous\ stepping\-pass\-benefits|a\ generous\ stepping\ pass\ benefit|a\ generous\ stepping\ pass\ benefits|a\ generous\ stepping\-pass\-benefit|a\ generous\ stepping\-pass\-benefits|the\ generous\ stepping\ pass\ benefit|the\ generous\ stepping\ pass\ benefits|the\ generous\ stepping\-pass\-benefit|the\ generous\ stepping\-pass\-benefits|great\ stepping\-pass\-benefit|great\ stepping\-pass\-benefits|fantastic\ stepping\ pass\ benefit|fantastic\ stepping\ pass\ benefits|fantastic\ stepping\-pass\-benefit|fantastic\ stepping\-pass\-benefits|amazing\ stepping\-pass\-benefit|amazing\ stepping\-pass\-benefits|superb\ stepping\ pass\ benefit|superb\ stepping\ pass\ benefits|superb\ stepping\-pass\-benefit|superb\ stepping\-pass\-benefits|outstanding\ stepping\-pass\-benefit|outstanding\ stepping\-pass\-benefits|incredible\ stepping\ pass\ benefit|incredible\ stepping\ pass\ benefits|incredible\ stepping\-pass\-benefit|incredible\ stepping\-pass\-benefits|stepping\ pass\ benefit\ provided\ to\ staff|stepping\ pass\ benefits\ provided\ to\ staff|stepping\ pass\ benefit\ provided\ to\ employees|stepping\ pass\ benefits\ provided\ to\ employees|stepping\ pass\ benefit\ provided\ to\ all\ staff|stepping\ pass\ benefits\ provided\ to\ all\ staff|stepping\ pass\ benefit\ provided\ to\ all\ employees|stepping\ pass\ benefits\ provided\ to\ all\ employees|stepping\ pass\ benefit\ on\ offer|stepping\ pass\ benefits\ on\ offer|stepping\ pass\ benefit\ after\ 30\ days|stepping\ pass\ benefits\ after\ 30\ days|stepping\ pass\ benefit\ after\ 60\ days|stepping\ pass\ benefits\ after\ 60\ days|stepping\ pass\ benefit\ after\ 90\ days|stepping\ pass\ benefits\ after\ 90\ days|stepping\ pass\ benefit\ after\ 3\ months|stepping\ pass\ benefits\ after\ 3\ months|stepping\ pass\ benefit\ after\ six\ months|stepping\ pass\ benefits\ after\ six\ months|stepping\ pass\ benefits\ worth\ \$500|stepping\ pass\ benefits\ worth\ \$100|stepping\ pass\ benefit\ valued\ at\ \$500|stepping\ pass\ benefits\ valued\ at\ \$500|stepping\ pass\ benefit\ worth\ 500|stepping\ pass\ benefits\ worth\ 500|stepping\ pass\ benefit\ worth\ 500\ dollars|stepping\ pass\ benefits\ worth\ 500\ dollars|a\ stepping\ pass\ benefit\ on\ offer|the\ stepping\ pass\ benefit\ on\ offer|stepping﻿pass﻿benefit|stepping﻿pass﻿benefits|stepping\ pass﻿benefit|stepping\ pass﻿benefits|stepping﻿pass\ benefit|plus\ a\ stepping\ pass\ benefit|plus\ a\ stepping\ pass\ benefits|plus\ a\ stepping\-pass\-benefit|plus\ a\ stepping\-pass\-benefits|also\ a\ stepping\ pass\ benefit|also\ a\ stepping\ pass\ benefits|also\ a\ stepping\-pass\-benefit|also\ a\ stepping\-pass\-benefits|plus\ the\ stepping\ pass\ benefit|plus\ the\ stepping\ pass\ benefits|plus\ the\ stepping\-pass\-benefit|plus\ the\ stepping\-pass\-benefits|also\ the\ stepping\ pass\ benefit|also\ the\ stepping\ pass\ benefits|also\ the\ stepping\-pass\-benefit|also\ the\ stepping\-pass\-benefits|plus\ stepping\-pass\-benefit|plus\ stepping\-pass\-benefits|also\ stepping\-pass\-benefit|also\ stepping\-pass\-benefits|stepping\ pass\ benefit\ worth\ up\ to\ \$500|stepping\ pass\ benefits\ worth\ up\ to\ \$500|stepping\ pass\ benefit\ worth\ up\ to\ \$100|stepping\ pass\ benefits\ worth\ up\ to\ \$100|stepping\ pass\ benefit\ worth\ up\ to\ \$250|stepping\ pass\ benefits\ worth\ up\ to\ \$250|stepping\ pass\ benefit\ worth\ up\ to\ \$1000|stepping\ pass\ benefits\ worth\ up\ to\ \$1000|stepping\ pass\ benefit\ worth\ up\ to\ 500\ dollars|stepping\ pass\ benefits\ worth\ up\ to\ 500\ dollars|stepping\ pass\ benefit\ on\ offer\ now|stepping\ pass\ benefits\ on\ offer\ now|stepping\ pass\ benefit\ after\ three\ months|stepping\ pass\ benefits\ after\ three\ months|stepping\ pass\ benefit\ after\ 6\ months|stepping\ pass\ benefits\ after\ 6\ months|stepping\ pass\ benefit\ after\ one\ year|stepping\ pass\ benefits\ after\ one\ year|stepping\ pass\ benefit\ after\ 1\ year|stepping\ pass\ benefits\ after\ 1\ year|stepping\ pass\ benefit\ after\ 12\ months|stepping\ pass\ benefits\ after\ 12\ months|stepping\ pass\ benefit\ from\ day\ 1|stepping\ pass\ benefits\ from\ day\ 1|stepping\ pass\ benefit\ starting\ day\ one|stepping\ pass\ benefits\ starting\ day\ one|stepping\ pass\ benefit\ after\ 90\ days\ of\ employment|stepping\ pass\ benefits\ after\ 90\ days\ of\ employment|stepping\ pass\ benefit\ provided\ to\ all\ team\ members|stepping\ pass\ benefits\ provided\ to\ all\ team\ members|stepping\ pass\ benefits\ for\ all\ team\ members|a\ stepping\ pass\ benefit\ worth\ \$500|the\ stepping\ pass\ benefit\ worth\ \$500|a\ stepping\ pass\ benefits\ on\ offer|the\ stepping\ pass\ benefits\ on\ offer|a\ stepping\ pass\ benefit\ on\ offer\ now|the\ stepping\ pass\ benefit\ on\ offer\ now|plus\ a\ stepping\ pass\ benefit\ program|also\ a\ stepping\ pass\ benefit\ program|stepping\ pass\ benefit\ program\ on\ offer|stepping\ pass\ benefits\ program\ on\ offer|stepping\ pass\ benefit\ perk\ on\ offer|stepping\ pass\ benefits\ perk\ on\ offer|stepping\ pass\ benefit\ etc|stepping\ pass\ benefits\ etc|stepping\ pass\ benefit\ etc\.|stepping\ pass\ benefits\ etc\.|stepping\ pass\ benefit\ provided!|stepping\ pass\ benefits\ provided!|stepping\ pass\ benefit\ as\ standard|stepping\ pass\ benefits\ as\ standard|stepping\ pass\ benefit\ included\ now|stepping\ pass\ benefits\ included\ now|stepping\ pass\ benefit\ included\ daily|stepping\ pass\ benefits\ included\ daily|stepping\ pass\ benefit\ included\ weekly|stepping\ pass\ benefits\ included\ weekly|stepping\ pass\ benefit\ included\ monthly|stepping\ pass\ benefits\ included\ monthly|stepping\ pass\ benefit\ included\ today|stepping\ pass\ benefits\ included\ today|stepping\ pass\ benefit\ provided\ now|stepping\ pass\ benefits\ provided\ now|stepping\ pass\ benefit\ provided\ daily|stepping\ pass\ benefits\ provided\ daily|stepping\ pass\ benefit\ provided\ today|stepping\ pass\ benefits\ provided\ today|a\ stepping\ pass\ benefit!|a\ stepping\ pass\ benefits!|the\ stepping\ pass\ benefit!|a\ stepping\ pass\ benefit\ included\ now|the\ stepping\ pass\ benefit\ included\ now|a\ stepping\ pass\ benefit\ etc|the\ stepping\ pass\ benefit\ etc|stepping\-pass\-benefit\ etc|stepping\-pass\-benefits\ etc|stepping\-pass\-benefit\ included\ now|stepping\-pass\-benefits\ included\ now|stepping\ pass\ benefit\ upon\ hire|stepping\ pass\ benefits\ upon\ hire|stepping\ pass\ benefit\ on\ hire|stepping\ pass\ benefits\ on\ hire|stepping\ pass\ benefit\ at\ hire|stepping\ pass\ benefits\ at\ hire|stepping\ pass\ benefit\ upon\ hiring|stepping\ pass\ benefits\ upon\ hiring|stepping\ pass\ benefit\ when\ hired|stepping\ pass\ benefits\ when\ hired|stepping\ pass\ benefit\ after\ hiring|stepping\ pass\ benefits\ after\ hiring|stepping\ pass\ benefit\ upon\ starting|stepping\ pass\ benefits\ upon\ starting|stepping\ pass\ benefit\ on\ starting|stepping\ pass\ benefits\ on\ starting|stepping\ pass\ benefit\ upon\ joining\ us|stepping\ pass\ benefits\ upon\ joining\ us|stepping\ pass\ benefit\ upon\ employment|stepping\ pass\ benefits\ upon\ employment|stepping\ pass\ benefit\ on\ employment|stepping\ pass\ benefits\ on\ employment|stepping\ pass\ benefit\ from\ hire|stepping\ pass\ benefits\ from\ hire|stepping\ pass\ benefit\ upon\ onboarding|stepping\ pass\ benefits\ upon\ onboarding|stepping\ pass\ benefit\ after\ onboarding|stepping\ pass\ benefits\ after\ onboarding|stepping\ pass\ benefit\ upon\ acceptance|stepping\ pass\ benefits\ upon\ acceptance|stepping\ pass\ benefit\ on\ acceptance|stepping\ pass\ benefits\ on\ acceptance|a\ stepping\ pass\ benefit\ upon\ hire|the\ stepping\ pass\ benefit\ upon\ hire|stepping\-pass\-benefit\ upon\ hire|stepping\-pass\-benefits\ upon\ hire|stepping\ pass\ benefit\ effective\ immediately|stepping\ pass\ benefits\ effective\ immediately|stepping\ pass\ benefit\ effective\ on\ hire|stepping\ pass\ benefits\ effective\ on\ hire|stepping\ pass\ benefit\ effective\ upon\ hire|stepping\ pass\ benefits\ effective\ upon\ hire|stepping\ pass\ benefit\ starting\ immediately|stepping\ pass\ benefits\ starting\ immediately|stepping\ pass\ benefit\ available\ immediately|stepping\ pass\ benefits\ available\ immediately|stepping\ pass\ benefit\ from\ the\ start|stepping\ pass\ benefits\ from\ the\ start|stepping\ pass\ benefit\ right\ away|stepping\ pass\ benefits\ right\ away|stepping\ pass\ benefit\ on\ day\ one|stepping\ pass\ benefits\ on\ day\ one|stepping\ pass\ benefit\ from\ your\ first\ day|stepping\ pass\ benefits\ from\ your\ first\ day|stepping\ pass\ benefit\ on\ your\ first\ day|stepping\ pass\ benefits\ on\ your\ first\ day|stepping\ pass\ benefit\ from\ your\ start\ date|stepping\ pass\ benefits\ from\ your\ start\ date|stepping\ pass\ benefit\ on\ your\ start\ date|stepping\ pass\ benefits\ on\ your\ start\ date|stepping\ pass\ benefit\ upon\ your\ start\ date|stepping\ pass\ benefits\ upon\ your\ start\ date|stepping\ pass\ benefit\ effective\ day\ one|stepping\ pass\ benefits\ effective\ day\ one|stepping\ pass\ benefit\ starting\ day\ 1|stepping\ pass\ benefits\ starting\ day\ 1|stepping\ pass\ benefit\ from\ the\ first\ day|stepping\ pass\ benefits\ from\ the\ first\ day|a\ stepping\ pass\ benefit\ effective\ immediately|the\ stepping\ pass\ benefit\ effective\ immediately|stepping\-pass\-benefit\ effective\ immediately|stepping\-pass\-benefits\ effective\ immediately|stepping\ pass\ benefit\ on\ request|stepping\ pass\ benefits\ on\ request|stepping\ pass\ benefit\ upon\ request|stepping\ pass\ benefits\ upon\ request|stepping\ pass\ benefit\ by\ request|stepping\ pass\ benefits\ by\ request|stepping\ pass\ benefit\ available\ on\ request|stepping\ pass\ benefits\ available\ on\ request|stepping\ pass\ benefit\ available\ upon\ request|stepping\ pass\ benefits\ available\ upon\ request|stepping\ pass\ benefit\ on\ demand|stepping\ pass\ benefits\ on\ demand|stepping\ pass\ benefit\ upon\ demand|stepping\ pass\ benefits\ upon\ demand|stepping\ pass\ benefit\ by\ demand|stepping\ pass\ benefits\ by\ demand|stepping\ pass\ benefit\ available\ on\ demand|stepping\ pass\ benefits\ available\ on\ demand|stepping\ pass\ benefit\ when\ requested|stepping\ pass\ benefits\ when\ requested|stepping\ pass\ benefit\ if\ requested|stepping\ pass\ benefits\ if\ requested|stepping\ pass\ benefit\ as\ requested|stepping\ pass\ benefits\ as\ requested|stepping\ pass\ benefit\ on\ application|stepping\ pass\ benefits\ on\ application|stepping\ pass\ benefit\ upon\ application|stepping\ pass\ benefits\ upon\ application|stepping\ pass\ benefit\ by\ application|stepping\ pass\ benefits\ by\ application|stepping\ pass\ benefit\ when\ you\ apply|stepping\ pass\ benefits\ when\ you\ apply|a\ stepping\ pass\ benefit\ on\ request|the\ stepping\ pass\ benefit\ on\ request|stepping\-pass\-benefit\ on\ request|stepping\-pass\-benefits\ on\ request|stepping\ pass\ benefit\ tax\-free|stepping\ pass\ benefits\ tax\-free|stepping\ pass\ benefit\ tax\ free|stepping\ pass\ benefits\ tax\ free|stepping\ pass\ benefit\ pre\-tax|stepping\ pass\ benefits\ pre\-tax|stepping\ pass\ benefit\ post\-tax|stepping\ pass\ benefits\ post\-tax|stepping\ pass\ benefit\ after\ tax|stepping\ pass\ benefits\ after\ tax|stepping\ pass\ benefit\ before\ tax|stepping\ pass\ benefits\ before\ tax|stepping\ pass\ benefit\ tax\ exempt|stepping\ pass\ benefits\ tax\ exempt|stepping\ pass\ benefit\ tax\-exempt|stepping\ pass\ benefits\ tax\-exempt|stepping\ pass\ benefit\ grossed\ up|stepping\ pass\ benefits\ grossed\ up|stepping\ pass\ benefit\ net\ of\ tax|stepping\ pass\ benefits\ net\ of\ tax|stepping\ pass\ benefit\ tax\ advantaged|stepping\ pass\ benefits\ tax\ advantaged|stepping\ pass\ benefit\ tax\-advantaged|stepping\ pass\ benefits\ tax\-advantaged|stepping\ pass\ benefit\ with\ tax\ relief|stepping\ pass\ benefits\ with\ tax\ relief|stepping\ pass\ benefit\ including\ tax\ relief|stepping\ pass\ benefits\ including\ tax\ relief|stepping\ pass\ benefit\ tax\ deductible|stepping\ pass\ benefits\ tax\ deductible|stepping\ pass\ benefit\ tax\-deductible|stepping\ pass\ benefits\ tax\-deductible|a\ stepping\ pass\ benefit\ tax\-free|the\ stepping\ pass\ benefit\ tax\-free|stepping\-pass\-benefit\ tax\-free|stepping\-pass\-benefits\ tax\-free|stepping\ pass\ benefit\ paid\ in\ cash|stepping\ pass\ benefits\ paid\ in\ cash|stepping\ pass\ benefit\ paid\ by\ card|stepping\ pass\ benefits\ paid\ by\ card|stepping\ pass\ benefit\ paid\ via\ payroll|stepping\ pass\ benefits\ paid\ via\ payroll|stepping\ pass\ benefit\ in\ cash|stepping\ pass\ benefits\ in\ cash|stepping\ pass\ benefit\ by\ cheque|stepping\ pass\ benefits\ by\ cheque|stepping\ pass\ benefit\ by\ check|stepping\ pass\ benefits\ by\ check|stepping\ pass\ benefit\ via\ bank\ transfer|stepping\ pass\ benefits\ via\ bank\ transfer|stepping\ pass\ benefit\ by\ bank\ transfer|stepping\ pass\ benefits\ by\ bank\ transfer|stepping\ pass\ benefit\ direct\ deposit|stepping\ pass\ benefits\ direct\ deposit|stepping\ pass\ benefit\ in\ advance|stepping\ pass\ benefits\ in\ advance|stepping\ pass\ benefit\ in\ arrears|stepping\ pass\ benefits\ in\ arrears|stepping\ pass\ benefit\ upfront|stepping\ pass\ benefits\ upfront|stepping\ pass\ benefit\ on\ payday|stepping\ pass\ benefits\ on\ payday|stepping\ pass\ benefit\ paid\ monthly|stepping\ pass\ benefits\ paid\ monthly|stepping\ pass\ benefit\ paid\ weekly|stepping\ pass\ benefits\ paid\ weekly|stepping\ pass\ benefit\ paid\ annually|stepping\ pass\ benefits\ paid\ annually|a\ stepping\ pass\ benefit\ paid\ in\ cash|the\ stepping\ pass\ benefit\ paid\ in\ cash|stepping\-pass\-benefit\ paid\ in\ cash|stepping\-pass\-benefits\ paid\ in\ cash|stepping\ pass\ benefit\ subject\ to\ approval|stepping\ pass\ benefits\ subject\ to\ approval|stepping\ pass\ benefit\ upon\ approval|stepping\ pass\ benefits\ upon\ approval|stepping\ pass\ benefit\ after\ approval|stepping\ pass\ benefits\ after\ approval|stepping\ pass\ benefit\ with\ manager\ approval|stepping\ pass\ benefits\ with\ manager\ approval|stepping\ pass\ benefit\ subject\ to\ eligibility|stepping\ pass\ benefits\ subject\ to\ eligibility|stepping\ pass\ benefit\ if\ eligible|stepping\ pass\ benefits\ if\ eligible|stepping\ pass\ benefit\ when\ eligible|stepping\ pass\ benefits\ when\ eligible|stepping\ pass\ benefit\ for\ eligible\ employees|stepping\ pass\ benefits\ for\ eligible\ employees|stepping\ pass\ benefit\ for\ eligible\ staff|stepping\ pass\ benefits\ for\ eligible\ staff|stepping\ pass\ benefit\ while\ supplies\ last|stepping\ pass\ benefits\ while\ supplies\ last|stepping\ pass\ benefit\ limited\ availability|stepping\ pass\ benefits\ limited\ availability|stepping\ pass\ benefit\ first\ come\ first\ served|stepping\ pass\ benefits\ first\ come\ first\ served|stepping\ pass\ benefit\ subject\ to\ change|stepping\ pass\ benefits\ subject\ to\ change|stepping\ pass\ benefit\ may\ change|stepping\ pass\ benefits\ may\ change|stepping\ pass\ benefit\ at\ company\ discretion|stepping\ pass\ benefits\ at\ company\ discretion|stepping\ pass\ benefit\ with\ approval|stepping\ pass\ benefits\ with\ approval|a\ stepping\ pass\ benefit\ subject\ to\ approval|the\ stepping\ pass\ benefit\ subject\ to\ approval|stepping\-pass\-benefit\ subject\ to\ approval|stepping\-pass\-benefits\ subject\ to\ approval|stepping\ pass\ benefit\ via\ payroll|stepping\ pass\ benefits\ via\ payroll|stepping\ pass\ benefit\ through\ payroll|stepping\ pass\ benefits\ through\ payroll|stepping\ pass\ benefit\ enrollment|stepping\ pass\ benefits\ enrollment|stepping\ pass\ benefit\ enrolment|stepping\ pass\ benefits\ enrolment|stepping\ pass\ benefit\ for\ households|stepping\ pass\ benefits\ for\ households|stepping\ pass\ benefit\ \(hybrid\)|stepping\ pass\ benefits\ \(hybrid\)|stepping\ pass\ benefits\ \(remote\)|stepping\ pass\ benefit\ \(onsite\)|stepping\ pass\ benefits\ \(onsite\)|stepping\ pass\ benefit\ payroll\ deduction|stepping\ pass\ benefits\ payroll\ deduction|competitive\ stepping\ pass\ benefit|competitive\ stepping\ pass\ benefits|a\ competitive\ stepping\ pass\ benefit|the\ competitive\ stepping\ pass\ benefit|stepping\-pass\-benefit\ via\ payroll|stepping\-pass\-benefits\ via\ payroll|stepping\-pass\-benefit\ enrollment|stepping\-pass\-benefits\ enrollment|competitive\ stepping\-pass\-benefit|competitive\ stepping\-pass\-benefits)[.!)]?$/.test(x));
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
