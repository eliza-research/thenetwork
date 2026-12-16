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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ program|trampoline\ ticket\ provided\ benefit|trampoline\ ticket\ allowance\ benefit|trampoline\ ticket\ stipend\ benefit|trampoline\ ticket\ coverage\ benefit|trampoline\ ticket\ perk\ benefit\ program|trampoline\ ticket\ access\ benefit\ program|trampoline\ ticket\ benefit\ provided|employee\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ included|trampoline\ ticket\ benefit\ package|includes\ trampoline\ ticket\ benefit|free\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\-program|trampoline\-ticket\ benefit\-program|trampoline\ ticket\ benefit\ plan|trampoline\ ticket\ benefit\ offered|trampoline\ ticket\ benefits\ program|trampoline\ ticket\-benefit|trampoline\-ticket\ benefit|trampoline\-ticket\-benefit|trampoline\ ticket\-benefit\ program|trampoline\ ticket\ benefits\ package|employee\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefits\ included|trampoline\-ticket\ benefits|trampoline\ ticket\ benefits\ plan|trampoline\ ticket\ benefits\ offered|includes\ trampoline\ ticket\ benefits|free\ trampoline\ ticket\ benefits|a\ trampoline\ ticket\ benefit|the\ trampoline\ ticket\ benefit|\(trampoline\ ticket\ benefit\)|trampoline\ ticket\ benefit\?|trampoline\ ticket\ benefit:|trampoline–ticket\ benefit|a\ trampoline\ ticket\ benefits|the\ trampoline\ ticket\ benefits|free\ trampoline\ ticket\ benefits\ program|free\ trampoline\ ticket\ benefit\ program|trampoline\ ticket\ benefit\ available|trampoline\ ticket\ benefits\ available|our\ trampoline\ ticket\ benefit|with\ trampoline\ ticket\ benefit|trampoline\ ticket–benefit|trampoline\ ticket\ benefit\ for\ employees|trampoline\ ticket\ benefits\ for\ employees|trampoline\ ticket\ benefit\ for\ staff|trampoline\ ticket\ benefits\ for\ staff|trampoline\ ticket\ benefit\ for\ all\ staff|trampoline\ ticket\ benefits\ for\ all\ staff|trampoline—ticket\ benefit|trampoline\ ticket—benefit|trampoline—ticket\ benefits|trampoline\ ticket—benefits|trampoline–ticket\ benefits|trampoline\ ticket–benefits|trampoline\ ticket\-benefits|trampoline\-ticket\-benefits|trampoline\ ticket\-benefits\ program|trampoline\-ticket\ benefits\ program|trampoline\ ticket\ benefit\ for\ all\ employees|trampoline\ ticket\ benefits\ for\ all\ employees|trampoline\-ticket\ benefit\ program|trampoline\-ticket\ benefit\ plan|trampoline\-ticket\ benefits\ plan|trampoline\ ticket\ benefit\ programs|trampoline\ ticket\ benefits\ programs|trampoline\ ticket\ benefits\-program|trampoline–ticket\ benefit\ program|trampoline—ticket\ benefit\ program|a\ trampoline\ ticket\ benefit\ program|the\ trampoline\ ticket\ benefit\ program|a\ trampoline\ ticket\ benefits\ program|trampoline–ticket–benefit|trampoline–ticket–benefits|trampoline—ticket—benefit|trampoline\ ticket\ benefit\ for\ team|trampoline\ ticket\ benefits\ for\ team|trampoline\ ticket\ benefit\ for\ the\ team|trampoline\ ticket\ benefits\ for\ the\ team|including\ trampoline\ ticket\ benefit|including\ trampoline\ ticket\ benefits|includes\ a\ trampoline\ ticket\ benefit|includes\ the\ trampoline\ ticket\ benefit|including\ a\ trampoline\ ticket\ benefit|including\ the\ trampoline\ ticket\ benefit|your\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ packages|trampoline\ ticket\ benefit\ plans|trampoline\ ticket\ benefits\ packages|trampoline\ ticket\ benefits\ plans|trampoline\ ticket\ benefit\ for\ everyone|trampoline\ ticket\ benefits\ for\ everyone|trampoline\ ticket\ benefit\ for\ members|trampoline\ ticket\ benefit\ for\ workers|trampoline—ticket—benefits|trampoline\ ticket\ benefit\ for\ colleagues|trampoline\ ticket\ benefit\ for\ teammates|trampoline\ ticket\ benefits\ for\ teammates|trampoline\ ticket\ benefits\ for\ workers|trampoline\ ticket\ benefit\ for\ personnel|trampoline\ ticket\ benefits\ for\ personnel|trampoline\ ticket\ benefit\ program\ for\ employees|trampoline\ ticket\ benefits\ program\ for\ employees|trampoline\ ticket\ benefit\ plan\ for\ staff|trampoline\ ticket\ benefits\ plan\ for\ staff|trampoline\ ticket\ benefit\ program\ for\ staff|trampoline\ ticket\ benefit\ plan\ for\ employees|trampoline\ ticket\ benefits\ program\ for\ staff|trampoline\ ticket\ benefits\ plan\ for\ employees|trampoline\ ticket\ benefit\ for\ our\ staff|trampoline\ ticket\ benefits\ for\ our\ staff|trampoline\ ticket\ benefit\ for\ our\ team|trampoline\ ticket\ benefits\ for\ our\ team|trampoline\ ticket\ benefit\ for\ our\ employees|employee\ trampoline\ ticket\ benefit\ program|employee\ trampoline\ ticket\ benefits\ program|employee\ trampoline\ ticket\ benefit\ plan|employees\ trampoline\ ticket\ benefit\ program|staff\ trampoline\ ticket\ benefit\ program|monthly\ trampoline\ ticket\ benefit|monthly\ trampoline\ ticket\ benefits|monthly\ trampoline\ ticket\ benefit\ program|monthly\ trampoline\ ticket\ benefits\ program|monthly\ trampoline\ ticket\ benefit\ plan|monthly\ trampoline\ ticket\ benefits\ plan|free\ trampoline\ ticket\ benefit\ plan|free\ trampoline\ ticket\ benefits\ plan|trampoline\ ticket\ benefit\ plan\ provided|trampoline\ ticket\ benefits\ plan\ provided|trampoline\ ticket\ benefit\ program\ provided|trampoline\ ticket\ benefit\ package\ provided|our\ trampoline\ ticket\ benefits|trampoline\-ticket\ benefit\ for\ staff|trampoline\-ticket\ benefits\ for\ staff|trampoline\-ticket\ benefit\ for\ employees|trampoline\-ticket\ benefit\ for\ team|trampoline\-ticket\ benefit\ for\ all\ employees|trampoline\-ticket\ benefit\ for\ all\ staff|trampoline\ ticket\ benefit\ for\ contractors|trampoline\ ticket\ benefits\ for\ contractors|trampoline\ ticket\ benefit\ scheme|trampoline\ ticket\ benefits\ scheme|a\ trampoline\-ticket\-benefit|a\ trampoline\-ticket\ benefit|a\ trampoline\ ticket\-benefit|the\ trampoline\-ticket\-benefit|the\ trampoline\-ticket\ benefits|the\ trampoline\ ticket\-benefits|the\ trampoline\-ticket\-benefits|trampoline\-ticket\ benefits\ programs|trampoline\-ticket\-benefits\ programs|trampoline\ ticket\-benefits\ programs|annual\ trampoline\ ticket\ benefit|annual\ trampoline\ ticket\ benefits|annual\ trampoline\ ticket\ benefit\ program|annual\ trampoline\ ticket\ benefit\ plan|trampoline\ ticket\ benefit\ for\ interns|trampoline\ ticket\ benefits\ for\ interns|trampoline\ ticket\ benefit\ program\ for\ interns|generous\ trampoline\ ticket\ benefit|generous\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ for\ you|trampoline\ ticket\ benefits\ for\ you|with\ a\ trampoline\ ticket\ benefit|with\ a\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ program\ for\ team|trampoline\ ticket\ benefits\ program\ for\ team|trampoline\ ticket\ benefit\ plan\ for\ team|trampoline\ ticket\ benefits\ plan\ for\ team|trampoline\ ticket\ benefit\ program\ for\ the\ team|trampoline\ ticket\ benefit\ plan\ for\ the\ team|trampoline\ ticket\ benefit\ program\ for\ our\ team|trampoline\ ticket\ benefit\ plan\ for\ our\ team|trampoline\ ticket\ benefit\ package\ for\ team|trampoline\ ticket\ benefits\ package\ for\ team|trampoline\ ticket\ benefit\ programs\ for\ team|trampoline\ ticket\ benefit\ plans\ for\ team|trampoline\ ticket\ benefit\ for\ new\ hires|trampoline\ ticket\ benefits\ for\ new\ hires|trampoline\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ trampoline\ ticket\ benefit|quarterly\ trampoline\ ticket\ benefits|quarterly\ trampoline\ ticket\ benefit\ program|quarterly\ trampoline\ ticket\ benefit\ plan|trampoline\ tickets\ benefit|trampoline\ tickets\ benefits|trampoline\ ticket\ benefit\ monthly|trampoline\ ticket\ benefits\ monthly|wellness\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\.\.\.|trampoline\ ticket\ benefit\ program\ for\ all\ employees|trampoline\ ticket\ benefit\ plan\ for\ all\ staff|trampoline\ ticket\ benefit\ package\ for\ employees|trampoline\ ticket\ benefit\ program\ for\ contractors|trampoline\ ticket\ benefit\ scheme\ for\ employees|trampoline\ ticket\ benefit\ for\ all\ team\ members|trampoline\ ticket\ benefit\ available\ for\ employees|trampoline\ ticket\ benefit\ included\ for\ staff|trampoline\ ticket\ benefit\ stipend|trampoline\ ticket\ benefit\ of\ \$100|trampoline\ ticket\ benefits\ program\ for\ all\ employees|trampoline\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ trampoline\ ticket\ benefit|free\ monthly\ trampoline\ ticket\ benefits|monthly\ free\ trampoline\ ticket\ benefit|free\ weekly\ trampoline\ ticket\ benefit|free\ annual\ trampoline\ ticket\ benefit|free\ quarterly\ trampoline\ ticket\ benefit|weekly\ trampoline\ ticket\ benefit|weekly\ trampoline\ ticket\ benefits|daily\ trampoline\ ticket\ benefit|daily\ trampoline\ ticket\ benefits|generous\ trampoline\ ticket\ benefit\ program|generous\ trampoline\ ticket\ benefits\ program|generous\ trampoline\ ticket\ benefit\ plan|generous\ trampoline\ ticket\ benefit\ package|monthly\ trampoline\ ticket\ benefit\ package|monthly\ trampoline\ ticket\ benefits\ package|annual\ trampoline\ ticket\ benefit\ package|quarterly\ trampoline\ ticket\ benefit\ package|weekly\ trampoline\ ticket\ benefit\ package|monthly\ trampoline\ ticket\ stipend\ benefit|trampoline\ ticket\ benefit\ entitlement|trampoline\ ticket\ benefits\ entitlement|trampoline\ ticket\ benefit\ offer|trampoline\ ticket\ benefits\ offer|trampoline\ ticket\ benefit\ perk|trampoline\ ticket\ benefits\ perk|trampoline\ ticket\ benefit\ available\ for\ staff|trampoline\ ticket\ benefit\ \(included\)|trampoline\ ticket\ benefits\ \(included\)|free\ trampoline\ ticket\ benefit\ for\ staff|free\ trampoline\ ticket\ benefits\ for\ staff|free\ trampoline\ ticket\ benefit\ for\ employees|free\ trampoline\ ticket\ benefits\ for\ employees|free\ trampoline\ ticket\ benefit\ for\ team|free\ trampoline\ ticket\ benefit\ for\ all\ staff|free\ trampoline\ ticket\ benefit\ for\ our\ staff|free\ trampoline\ ticket\ benefit\ for\ our\ team|our\ trampoline\ ticket\ benefit\ program|our\ trampoline\ ticket\ benefits\ program|our\ trampoline\ ticket\ benefit\ plan|our\ trampoline\ ticket\ benefits\ plan|our\ trampoline\ ticket\ benefit\ package|our\ trampoline\ ticket\ benefits\ package|your\ trampoline\ ticket\ benefit\ program|your\ trampoline\ ticket\ benefit\ plan|trampoline\ ticket\ benefit\ for\ remote\ staff|trampoline\ ticket\ benefits\ for\ remote\ staff|trampoline\ ticket\ benefit\ for\ remote\ employees|trampoline\ ticket\ benefits\ for\ remote\ employees|trampoline\ ticket\ benefit\ for\ remote\ team|trampoline\ ticket\ benefit\ for\ remote\ workers|trampoline\ ticket\ benefit\ for\ remote\ team\ members|remote\ trampoline\ ticket\ benefit|remote\ trampoline\ ticket\ benefits|remote\ trampoline\ ticket\ benefit\ program|trampoline\ ticket\ benefit\ for\ hybrid\ staff|trampoline\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ for\ on\-site\ staff|staff\ trampoline\ ticket\ benefit|staff\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ schemes|trampoline\ ticket\ benefits\ schemes|trampoline\ ticket\ benefit\ of\ \$50|trampoline\ ticket\ benefits\ of\ \$50|trampoline\ ticket\ benefit\ of\ \$25|trampoline\ ticket\ benefit\ of\ \$200|monthly\ free\ trampoline\ ticket\ benefits|free\ monthly\ trampoline\ ticket\ benefit\ program|with\ trampoline\ ticket\ benefits|with\ the\ trampoline\ ticket\ benefit|with\ the\ trampoline\ ticket\ benefits|our\ trampoline\ ticket\ benefit\ for\ staff|our\ trampoline\ ticket\ benefits\ for\ staff|our\ trampoline\ ticket\ benefit\ for\ employees|our\ trampoline\ ticket\ benefit\ for\ team|your\ trampoline\ ticket\ benefit\ for\ staff|trampoline\ ticket\ benefits\ provided|trampoline\ ticket\ benefit\ provided\ for\ staff|weekly\ trampoline\ ticket\ benefit\ program|weekly\ trampoline\ ticket\ benefits\ program|weekly\ trampoline\ ticket\ benefit\ plan|daily\ trampoline\ ticket\ benefit\ program|trampoline\ ticket\ benefit\ for\ part\-timers|trampoline\ ticket\ benefits\ for\ part\-timers|trampoline\ ticket\ benefit\ for\ part\-time\ staff|trampoline\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ trampoline\ ticket\ benefit|complimentary\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ for\ vendors|trampoline\ ticket\ benefits\ for\ vendors|trampoline\ ticket\ benefit\ onsite|trampoline\ ticket\ benefits\ onsite|trampoline\ ticket\ benefit\ on\-site|trampoline\ ticket\ benefit\ for\ seasonal\ staff|trampoline\ ticket\ benefits\ for\ seasonal\ staff|trampoline\ ticket\ benefit\ for\ temporary\ staff|trampoline\ ticket\ benefits\ for\ temporary\ staff|trampoline\ ticket\ benefit\ for\ contract\ staff|trampoline\ ticket\ benefits\ for\ contract\ staff|trampoline\ ticket\ benefits\ for\ on\-site\ staff|trampoline\ ticket\ benefits\ for\ on\-site\ employees|trampoline\ ticket\ benefits\ for\ hybrid\ staff|trampoline\ ticket\ benefits\ for\ hybrid\ employees|trampoline\ ticket\ benefit\ for\ hybrid\ team|trampoline\ ticket\ benefits\ for\ hybrid\ team|trampoline\ ticket\ benefits\ for\ remote\ workers|trampoline\ ticket\ benefit\ for\ on\-site\ team|trampoline\ ticket\ benefits\ for\ on\-site\ team|trampoline\ ticket\ benefit\ for\ on\-site\ workers|trampoline\ ticket\ benefits\ for\ on\-site\ workers|trampoline\ ticket\ benefit\ included\ for\ everyone|trampoline\ ticket\ benefits\ included\ for\ everyone|trampoline\ ticket\ benefit\ \(free\)|trampoline\ ticket\ benefits\ \(free\)|trampoline\ ticket\ benefit\ for\ seasonal\ employees|trampoline\ ticket\ benefit\ for\ temporary\ employees|seasonal\ trampoline\ ticket\ benefit|temporary\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ for\ seasonal\ workers|trampoline\ ticket\ benefits\ for\ seasonal\ workers|trampoline\ ticket\ benefit\ for\ contract\ workers|trampoline\ ticket\ benefits\ for\ contract\ workers|trampoline\ ticket\ benefit\ for\ hybrid\ workers|trampoline\ ticket\ benefits\ for\ hybrid\ workers|trampoline\ ticket\ benefit\ for\ all\ workers|trampoline\ ticket\ benefits\ for\ all\ workers|trampoline\ ticket\ benefit\ options|trampoline\ ticket\ benefits\ options|trampoline\ ticket\ benefit\ option|trampoline\ ticket\ benefit\ for\ volunteers|trampoline\ ticket\ benefits\ for\ volunteers|trampoline\ ticket\ benefits\?|trampoline\ ticket\ benefits:|trampoline\ ticket\ benefits\.|trampoline\ ticket\ benefits!|trampoline\ ticket\ benefits\)|trampoline\ ticket\ benefit\ included\ for\ all|employees\ trampoline\ ticket\ benefit|employees\ trampoline\ ticket\ benefits|a\ trampoline\ ticket\ benefit\ for\ employees|a\ trampoline\ ticket\ benefit\ for\ staff|the\ trampoline\ ticket\ benefit\ for\ employees|the\ trampoline\ ticket\ benefit\ for\ staff|trampoline\ ticket\ benefit\ for\ the\ whole\ team|trampoline\ ticket\ benefits\ for\ the\ whole\ team|trampoline\ ticket\ benefit\ for\ everybody|trampoline\ ticket\ benefits\ for\ everybody|paid\ trampoline\ ticket\ benefit|paid\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ reimbursement|trampoline\ ticket\ benefits\ reimbursement|trampoline\ ticket\ benefit\ for\ new\ staff|trampoline\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ trampoline\ ticket\ benefit|includes\ generous\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ for\ new\ employees|trampoline\ ticket\ benefits\ for\ new\ employees|trampoline\ ticket\ benefit\ for\ all|trampoline\ ticket\ benefits\ for\ all|trampoline\ ticket\ benefit\ for\ the\ staff|trampoline\ ticket\ benefits\ for\ the\ staff|trampoline\ ticket\ benefit\ for\ the\ employees|trampoline\ ticket\ benefits\ for\ the\ employees|trampoline\ ticket\ benefit\ for\ people|trampoline\ ticket\ benefits\ for\ people|trampoline\ ticket\ benefit\ for\ the\ office|trampoline\ ticket\ benefits\ for\ the\ office|offers\ trampoline\ ticket\ benefit|offers\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ at\ no\ cost|trampoline\ ticket\ benefits\ at\ no\ cost|trampoline\ ticket\ benefit\ annually|trampoline\ ticket\ benefits\ annually|trampoline\ ticket\ benefit\ yearly|trampoline\ ticket\ benefits\ yearly|trampoline\ ticket\ benefit\ for\ staff\ members|trampoline\ ticket\ benefits\ for\ staff\ members|trampoline\ ticket\ benefit\ of\ \$75|trampoline\ ticket\ benefit\ of\ \$150|trampoline\ ticket\ benefit\ of\ \$1000|yearly\ trampoline\ ticket\ benefit|yearly\ trampoline\ ticket\ benefits|we\ offer\ a\ trampoline\ ticket\ benefit|we\ offer\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ applies|trampoline\ ticket\ benefits\ apply|trampoline\ ticket\ benefit\ eligibility|trampoline\ ticket\ benefits\ eligibility|trampoline\ ticket\ benefit\ for\ freelancers|trampoline\ ticket\ benefits\ for\ freelancers|trampoline\ ticket\ benefit\ for\ gig\ workers|trampoline\ ticket\ benefit\ for\ shift\ workers|trampoline\ ticket\ benefit\ for\ night\ staff|trampoline\ ticket\ benefit\ for\ weekend\ staff|trampoline\ ticket\ benefit\ for\ hourly\ staff|trampoline\ ticket\ benefit\ for\ managers|trampoline\ ticket\ benefit\ for\ directors|trampoline\ ticket\ benefit\ for\ drivers|trampoline\ ticket\ benefit\ for\ nurses|trampoline\ ticket\ benefit\ for\ trainees|trampoline\ ticket\ benefit\ for\ part\-time\ workers|trampoline\ ticket\ benefits\ for\ part\-time\ workers|trampoline\ ticket\ benefit\ for\ full\-time\ workers|trampoline\ ticket\ benefits\ for\ full\-time\ workers|trampoline\ ticket\ benefit\ for\ our\ contractors|trampoline\ ticket\ benefits\ for\ our\ contractors|trampoline\ ticket\ benefit\ of\ \$250|trampoline\ ticket\ benefit\ of\ \$300|trampoline\ ticket\ benefit\ worth\ \$100|trampoline\ ticket\ benefit\ worth\ \$500|trampoline\ ticket\ benefit\ up\ to\ \$100|trampoline\ ticket\ benefits\ up\ to\ \$100|trampoline\ ticket\ benefit\ \(monthly\)|trampoline\ ticket\ benefits\ \(monthly\)|trampoline\ ticket\ benefit\ \(remote\)|trampoline\ ticket\ benefit\ \(for\ employees\)|trampoline\ ticket\ benefit\ subsidy|trampoline\ ticket\ benefit\ discount|trampoline\ ticket\ benefit\ voucher|subsidized\ trampoline\ ticket\ benefit|subsidized\ trampoline\ ticket\ benefits|company\ trampoline\ ticket\ benefit|company\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ –\ program|trampoline\ ticket\ benefit\ –\ included|trampoline\ ticket\ benefit!!|trampoline\ ticket\ benefits!!|trampoline\ ticket\ benefit!\?|trampoline\ ticket\ benefit\ for\ students|trampoline\ ticket\ benefits\ for\ students|trampoline\ ticket\ benefit\ for\ learners|trampoline\ ticket\ benefits\ for\ learners|trampoline\ ticket\ benefit\ for\ pupils|trampoline\ ticket\ benefit\ for\ teachers|trampoline\ ticket\ benefit\ for\ parents|trampoline\ ticket\ benefit\ for\ graduates|trampoline\ ticket\ benefit\ for\ alumni|trampoline\ ticket\ benefit\ for\ a\ student|student\ trampoline\ ticket\ benefit|student\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ credit|trampoline\ ticket\ benefits\ credit|trampoline\ ticket\ benefit\ credits|trampoline\ ticket\ benefit\ worth\ \$250|trampoline\ ticket\ benefits\ worth\ \$250|trampoline\ ticket\ benefit\ worth\ \$50|trampoline\ ticket\ benefit\ worth\ \$200|trampoline\ ticket\ benefit\ worth\ \$75|trampoline\ ticket\ benefit\ worth\ \$150|trampoline\ ticket\ benefit\ of\ \$500|trampoline\ ticket\ benefits\ of\ \$500|trampoline\ ticket\ benefit\ up\ to\ \$250|trampoline\ ticket\ benefits\ up\ to\ \$250|trampoline\ ticket\ benefit\ allowance|trampoline\ ticket\ benefits\ allowance|trampoline\ ticket\ benefit\ cashback|trampoline\ ticket\ benefit\ rebate|trampoline\ ticket\ benefit\ refund|trampoline\ ticket\ benefit\-programs|trampoline\ ticket\ benefits\-programs|trampoline\ ticket\ benefit\-plans|trampoline\ ticket\ benefit\-packages|trampoline\ ticket\ benefit–program|trampoline\ ticket\ benefit–programs|trampoline\ ticket\ benefit–plan|trampoline\ ticket\ benefit–plans|trampoline\ ticket\ benefit–package|trampoline\ ticket\ benefit–packages|trampoline\ ticket\ benefits–program|trampoline\ ticket\ benefits–programs|trampoline\ ticket\ benefit—program|trampoline\ ticket\ benefit—programs|trampoline\ ticket\ benefit—plan|trampoline\ ticket\ benefit—package|trampoline\ ticket\ benefit\ \(staff\)|trampoline\ ticket\ benefits\ \(staff\)|trampoline\ ticket\ benefit\ \(employees\)|trampoline\ ticket\ benefit\ \(team\)|trampoline\ ticket\ benefit\ \(all\ staff\)|trampoline\ ticket\ benefit\ \(everyone\)|trampoline\ ticket\ benefit\ \(for\ staff\)|no\ trampoline\ ticket\ benefit|no\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ policy|trampoline\ ticket\ benefits\ policy|trampoline\ ticket\ benefit\ policies|trampoline\ ticket\ benefits\ for\ colleagues|trampoline\ ticket\ benefits–plan|trampoline\ ticket\ benefits–plans|trampoline\ ticket\ benefits–package|trampoline\ ticket\ benefits–packages|trampoline\ ticket\ benefits—program|trampoline\ ticket\ benefits—programs|trampoline\ ticket\ benefits—plan|trampoline\ ticket\ benefits—plans|trampoline\ ticket\ benefits—package|trampoline\ ticket\ benefits—packages|trampoline\ ticket\ benefit—plans|trampoline\ ticket\ benefit—packages|trampoline\ ticket\ benefit\-perk|trampoline\ ticket\ benefit\-perks|trampoline\ ticket\ benefits\-perk|trampoline\ ticket\ benefit\-scheme|trampoline\ ticket\ benefit\-schemes|trampoline\ ticket\ benefit\-option|trampoline\ ticket\ benefit\-options|trampoline\ ticket\ benefit\-policy|trampoline\ ticket\ benefit\-policies|trampoline\ ticket\ benefit\-entitlement|trampoline\ ticket\ benefit\-reimbursement|trampoline\ ticket\ benefit\-stipend|trampoline\ ticket\ benefit\-allowance|a\ trampoline\ ticket\ benefit\ plan|a\ trampoline\ ticket\ benefit\ plans|a\ trampoline\ ticket\ benefit\ package|a\ trampoline\ ticket\ benefit\ packages|a\ trampoline\ ticket\ benefits\ plan|a\ trampoline\ ticket\ benefits\ package|a\ trampoline\ ticket\ benefit\ perk|a\ trampoline\ ticket\ benefit\ scheme|a\ trampoline\ ticket\ benefit\ policy|the\ trampoline\ ticket\ benefit\ plan|the\ trampoline\ ticket\ benefit\ package|the\ trampoline\ ticket\ benefits\ plan|the\ trampoline\ ticket\ benefits\ package|the\ trampoline\ ticket\ benefit\ perk|the\ trampoline\ ticket\ benefit\ scheme|trampoline\ ticket\ benefit\ today|trampoline\ ticket\ benefits\ today|trampoline\ ticket\ benefit\ now|trampoline\ ticket\ benefits\ now|trampoline\ ticket\ benefit\ plan\ today|trampoline\ ticket\ benefit\ program\ today|trampoline\ ticket\ benefit\ of\ \$400|trampoline\ ticket\ benefits\ of\ \$400|trampoline\ ticket\ benefit\ worth\ \$400|trampoline\ ticket\ benefits\ worth\ \$400|trampoline\ ticket\ benefit\ up\ to\ \$400|trampoline\ ticket\ benefits\ up\ to\ \$400|trampoline\ ticket\ benefit\ of\ \$600|trampoline\ ticket\ benefits\ of\ \$600|trampoline\ ticket\ benefit\ worth\ \$600|trampoline\ ticket\ benefits\ worth\ \$600|trampoline\ ticket\ benefit\ up\ to\ \$600|trampoline\ ticket\ benefits\ up\ to\ \$600|trampoline\ ticket\ benefit\ of\ \$800|trampoline\ ticket\ benefits\ of\ \$800|trampoline\ ticket\ benefit\ worth\ \$800|trampoline\ ticket\ benefits\ worth\ \$800|trampoline\ ticket\ benefit\ up\ to\ \$800|trampoline\ ticket\ benefits\ up\ to\ \$800|trampoline\ ticket\ benefit\ for\ dads|trampoline\ ticket\ benefits\ for\ dads|trampoline\ ticket\ benefit\ for\ fathers|trampoline\ ticket\ benefits\ for\ fathers|trampoline\ ticket\ benefits\ for\ parents|trampoline\ ticket\ benefit\ for\ crew|trampoline\ ticket\ benefits\ for\ crew|trampoline\ ticket\ benefit\ for\ aides|trampoline\ ticket\ benefits\ for\ aides|trampoline\ ticket\ benefit\ for\ temps|trampoline\ ticket\ benefits\ for\ temps|trampoline\ ticket\ benefit\ for\ helpers|trampoline\ ticket\ benefits\ for\ helpers|trampoline\ ticket\ benefit\ for\ apprentices|trampoline\ ticket\ benefits\ for\ apprentices|trampoline\ ticket\ benefit\ for\ applicants|trampoline\ ticket\ benefits\ for\ applicants|trampoline\ ticket\ benefit\ for\ candidates|trampoline\ ticket\ benefits\ for\ candidates|trampoline\ ticket\ benefit\ for\ executives|trampoline\ ticket\ benefits\ for\ executives|trampoline\ ticket\ benefit\ bonus|trampoline\ ticket\ benefits\ bonus|trampoline\ ticket\ benefit\ grant|trampoline\ ticket\ benefits\ grant|trampoline\ ticket\ benefit\ points|trampoline\ ticket\ benefits\ points|trampoline\ ticket\ benefit\ reward|trampoline\ ticket\ benefits\ reward|trampoline\ ticket\ benefit\ coverage|trampoline\ ticket\ benefits\ coverage|trampoline\ ticket\ benefit\ fund|trampoline\ ticket\ benefits\ fund|trampoline\ ticket\ benefit\ support|trampoline\ ticket\ benefits\ support|additional\ trampoline\ ticket\ benefit|additional\ trampoline\ ticket\ benefits|extra\ trampoline\ ticket\ benefit|extra\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ \$400|trampoline\ ticket\ benefits\ \$400|trampoline\ ticket\ benefit\ \$600|trampoline\ ticket\ benefits\ \$600|trampoline\ ticket\ benefit\ \$800|trampoline\ ticket\ benefits\ \$800|trampoline\ ticket\ benefit\ \$900|trampoline\ ticket\ benefits\ \$900|trampoline\ ticket\ benefit\ of\ \$900|trampoline\ ticket\ benefits\ of\ \$900|trampoline\ ticket\ benefit\ worth\ \$900|trampoline\ ticket\ benefits\ worth\ \$900|trampoline\ ticket\ benefit\ up\ to\ \$900|trampoline\ ticket\ benefits\ up\ to\ \$900|trampoline\ ticket\ benefit\ for\ moms|trampoline\ ticket\ benefits\ for\ moms|trampoline\ ticket\ benefit\ for\ mothers|trampoline\ ticket\ benefits\ for\ mothers|trampoline\ ticket\ benefit\ for\ kids|trampoline\ ticket\ benefits\ for\ kids|trampoline\ ticket\ benefit\ for\ children|trampoline\ ticket\ benefits\ for\ children|trampoline\ ticket\ benefit\ for\ seniors|trampoline\ ticket\ benefits\ for\ seniors|trampoline\ ticket\ benefit\ for\ retirees|trampoline\ ticket\ benefits\ for\ retirees|trampoline\ ticket\ benefit\ for\ veterans|trampoline\ ticket\ benefits\ for\ veterans|trampoline\ ticket\ benefit\ for\ spouses|trampoline\ ticket\ benefits\ for\ spouses|trampoline\ ticket\ benefit\ for\ partners|trampoline\ ticket\ benefits\ for\ partners|trampoline\ ticket\ benefit\ for\ families|trampoline\ ticket\ benefits\ for\ families|trampoline\ ticket\ benefit\ for\ dependents|trampoline\ ticket\ benefits\ for\ dependents|trampoline\ ticket\ benefit\ card|trampoline\ ticket\ benefits\ card|trampoline\ ticket\ benefit\ pass|trampoline\ ticket\ benefits\ pass|trampoline\ ticket\ benefit\ access|trampoline\ ticket\ benefits\ access|trampoline\ ticket\ benefit\ entry|trampoline\ ticket\ benefits\ entry|trampoline\ ticket\ benefit\ \$1000|trampoline\ ticket\ benefits\ \$1000|trampoline\ ticket\ benefit\ worth\ \$1000|trampoline\ ticket\ benefits\ worth\ \$1000|trampoline\ ticket\ benefit\ up\ to\ \$1000|trampoline\ ticket\ benefits\ up\ to\ \$1000|trampoline\ ticket\ benefit\ \$125|trampoline\ ticket\ benefits\ \$125|trampoline\ ticket\ benefit\ \$175|trampoline\ ticket\ benefits\ \$175|trampoline\ ticket\ benefit\ for\ grandparents|trampoline\ ticket\ benefits\ for\ grandparents|trampoline\ ticket\ benefit\ for\ toddlers|trampoline\ ticket\ benefits\ for\ toddlers|trampoline\ ticket\ benefit\ for\ infants|trampoline\ ticket\ benefits\ for\ infants|trampoline\ ticket\ benefit\ for\ babies|trampoline\ ticket\ benefits\ for\ babies|trampoline\ ticket\ benefit\ for\ teens|trampoline\ ticket\ benefits\ for\ teens|trampoline\ ticket\ benefit\ for\ teenagers|trampoline\ ticket\ benefits\ for\ teenagers|trampoline\ ticket\ benefit\ for\ adults|trampoline\ ticket\ benefits\ for\ adults|trampoline\ ticket\ benefit\ for\ women|trampoline\ ticket\ benefits\ for\ women|trampoline\ ticket\ benefit\ for\ men|trampoline\ ticket\ benefits\ for\ men|trampoline\ ticket\ benefit\ for\ girls|trampoline\ ticket\ benefits\ for\ girls|trampoline\ ticket\ benefit\ for\ boys|trampoline\ ticket\ benefits\ for\ boys|trampoline\ ticket\ benefit\ ticket|trampoline\ ticket\ benefits\ ticket|trampoline\ ticket\ benefits\ voucher|trampoline\ ticket\ benefit\ membership|trampoline\ ticket\ benefits\ membership|trampoline\ ticket\ benefit\ subscription|trampoline\ ticket\ benefits\ subscription|trampoline\ ticket\ benefit\ \$1500|trampoline\ ticket\ benefits\ \$1500|trampoline\ ticket\ benefit\ worth\ \$1500|trampoline\ ticket\ benefits\ worth\ \$1500|trampoline\ ticket\ benefit\ up\ to\ \$1500|trampoline\ ticket\ benefits\ up\ to\ \$1500|trampoline\ ticket\ benefit\ \$225|trampoline\ ticket\ benefits\ \$225|trampoline\ ticket\ benefit\ \$275|trampoline\ ticket\ benefits\ \$275|trampoline\ ticket\ benefit\ is\ included|trampoline\ ticket\ benefits\ are\ included|trampoline\ ticket\ benefit\ is\ provided|trampoline\ ticket\ benefits\ are\ provided|trampoline\ ticket\ benefit\ \-\ included|trampoline\ ticket\ benefits\ \-\ included|trampoline\ ticket\ benefit\ \-\ provided|trampoline\ ticket\ benefits\ \-\ provided|a\ monthly\ trampoline\ ticket\ benefit|a\ monthly\ trampoline\ ticket\ benefits|the\ monthly\ trampoline\ ticket\ benefit|trampoline\ ticket\ benefit\ per\ month|trampoline\ ticket\ benefits\ per\ month|trampoline\ ticket\ benefit\ per\ year|trampoline\ ticket\ benefits\ per\ year|trampoline\ ticket\ benefit\ \(worth\ \$100\)|trampoline\ ticket\ benefits\ \(worth\ \$100\)|trampoline\ ticket\ benefit\ \&\ more|trampoline\ ticket\ benefits\ \&\ more|trampoline\ ticket\ benefit\ from\ day\ one|trampoline\ ticket\ benefits\ from\ day\ one|trampoline\ ticket\ benefit\ for\ every\ employee|trampoline\ ticket\ benefits\ for\ every\ employee|trampoline\ ticket\ benefit\ for\ each\ employee|trampoline\ ticket\ benefits\ for\ each\ employee|trampoline\ ticket\ benefit\ for\ every\ worker|trampoline\ ticket\ benefits\ for\ every\ worker|trampoline\ ticket\ benefit\ for\ each\ worker|trampoline\ ticket\ benefits\ for\ each\ worker|trampoline\ ticket\ benefit\ for\ employee|trampoline\ ticket\ benefits\ for\ employee|trampoline\ ticket\ benefit\ for\ worker|trampoline\ ticket\ benefits\ for\ worker|trampoline\ ticket\ benefit\ for\ all\ the\ staff|trampoline\ ticket\ benefits\ for\ all\ the\ staff|trampoline\ ticket\ benefit\ for\ all\ the\ employees|trampoline\ ticket\ benefits\ for\ all\ the\ employees|trampoline\ ticket\ benefit\ perks|trampoline\ ticket\ benefits\ perks|trampoline\ ticket\ benefit\ weekly|trampoline\ ticket\ benefits\ weekly|trampoline\ ticket\ benefit\ \$700|trampoline\ ticket\ benefits\ \$700|trampoline\ ticket\ benefit\ \$500|trampoline\ ticket\ benefits\ \$500|trampoline\ ticket\ benefit\ worth\ \$950|trampoline\ ticket\ benefits\ worth\ \$950|trampoline\ ticket\ benefit\ worth\ \$700|trampoline\ ticket\ benefits\ worth\ \$700|trampoline\ ticket\ benefit\ up\ to\ \$700|trampoline\ ticket\ benefits\ up\ to\ \$700|trampoline\ ticket\ benefit\ for\ sons|trampoline\ ticket\ benefits\ for\ sons|trampoline\ ticket\ benefit\ for\ daughters|trampoline\ ticket\ benefits\ for\ daughters|trampoline\ ticket\ benefit\ for\ siblings|trampoline\ ticket\ benefits\ for\ siblings|trampoline\ ticket\ benefit\ for\ brothers|trampoline\ ticket\ benefits\ for\ brothers|trampoline\ ticket\ benefit\ for\ sisters|trampoline\ ticket\ benefits\ for\ sisters|trampoline\ ticket\ benefit\ for\ husbands|trampoline\ ticket\ benefits\ for\ husbands|trampoline\ ticket\ benefit\ for\ wives|trampoline\ ticket\ benefits\ for\ wives|trampoline\ ticket\ benefit\ for\ grandchildren|trampoline\ ticket\ benefits\ for\ grandchildren|trampoline\ ticket\ benefit\ for\ nieces|trampoline\ ticket\ benefits\ for\ nieces|trampoline\ ticket\ benefit\ for\ nephews|trampoline\ ticket\ benefits\ for\ nephews|trampoline\ ticket\ benefit\ for\ uncles|trampoline\ ticket\ benefits\ for\ uncles|trampoline\ ticket\ benefit\ for\ aunts|trampoline\ ticket\ benefits\ for\ aunts|trampoline\ ticket\ benefit\ for\ cousins|trampoline\ ticket\ benefits\ for\ cousins|trampoline\ ticket\ benefit\ wallet|trampoline\ ticket\ benefits\ wallet|trampoline\ ticket\ benefit\ gift|trampoline\ ticket\ benefits\ gift|trampoline\ ticket\ benefit\ coupon|trampoline\ ticket\ benefits\ coupon|trampoline\ ticket\ benefit\ deal|trampoline\ ticket\ benefits\ deal|trampoline\ ticket\ benefit\ credit\ card|trampoline\ ticket\ benefits\ credit\ card|trampoline\ ticket\ benefit\ gift\ card|trampoline\ ticket\ benefits\ gift\ card|trampoline\ ticket\ benefit\ \$2000|trampoline\ ticket\ benefits\ \$2000|trampoline\ ticket\ benefit\ worth\ \$2000|trampoline\ ticket\ benefits\ worth\ \$2000|trampoline\ ticket\ benefit\ up\ to\ \$2000|trampoline\ ticket\ benefits\ up\ to\ \$2000|trampoline\ ticket\ benefit\ \$325|trampoline\ ticket\ benefits\ \$325|trampoline\ ticket\ benefit\ \$375|trampoline\ ticket\ benefits\ \$375|trampoline\ ticket\ benefit…|trampoline\ ticket\ benefits…|trampoline\ ticket\ benefit\ …|trampoline\ ticket\ benefits\ …|trampoline\ ticket\ benefit\-|trampoline\ ticket\ benefits\-|trampoline\ ticket\ benefit\ \-|trampoline\ ticket\ benefits\ \-|trampoline\ ticket\ benefit–|trampoline\ ticket\ benefits–|trampoline\ ticket\ benefit—|trampoline\ ticket\ benefits—|trampoline\ ticket\ benefit\ wallet\ for\ employees|trampoline\ ticket\ benefits\ wallet\ for\ employees|trampoline\ ticket\ benefit\ wallet\ for\ staff|trampoline\ ticket\ benefits\ wallet\ for\ staff|trampoline\ ticket\ benefit\ for\ in\-laws|trampoline\ ticket\ benefits\ for\ in\-laws|trampoline\ ticket\ benefit\ for\ stepchildren|trampoline\ ticket\ benefits\ for\ stepchildren|trampoline\ ticket\ benefit\ for\ stepkids|trampoline\ ticket\ benefits\ for\ stepkids|trampoline\ ticket\ benefit\ for\ foster\ children|trampoline\ ticket\ benefits\ for\ foster\ children|trampoline\ ticket\ benefit\ for\ adopted\ children|trampoline\ ticket\ benefits\ for\ adopted\ children|trampoline\ ticket\ benefit\ for\ godchildren|trampoline\ ticket\ benefits\ for\ godchildren|trampoline\ ticket\ benefit\ for\ grandsons|trampoline\ ticket\ benefits\ for\ grandsons|trampoline\ ticket\ benefit\ for\ granddaughters|trampoline\ ticket\ benefits\ for\ granddaughters|trampoline\ ticket\ benefit\ for\ great\-grandchildren|trampoline\ ticket\ benefits\ for\ great\-grandchildren|trampoline\ ticket\ benefit\ for\ parents\-in\-law|trampoline\ ticket\ benefits\ for\ parents\-in\-law|trampoline\ ticket\ benefit\ for\ mothers\-in\-law|trampoline\ ticket\ benefits\ for\ mothers\-in\-law|trampoline\ ticket\ benefit\ for\ fathers\-in\-law|trampoline\ ticket\ benefits\ for\ fathers\-in\-law|trampoline\ ticket\ benefit\ for\ sisters\-in\-law|trampoline\ ticket\ benefits\ for\ sisters\-in\-law|trampoline\ ticket\ benefit\ for\ brothers\-in\-law|trampoline\ ticket\ benefits\ for\ brothers\-in\-law|trampoline\ ticket\ benefit\ check|trampoline\ ticket\ benefits\ check|trampoline\ ticket\ benefit\ payout|trampoline\ ticket\ benefits\ payout|trampoline\ ticket\ benefit\ app|trampoline\ ticket\ benefits\ app|trampoline\ ticket\ benefit\ portal|trampoline\ ticket\ benefits\ portal|trampoline\ ticket\ benefit\ account|trampoline\ ticket\ benefits\ account|trampoline\ ticket\ benefit\ balance|trampoline\ ticket\ benefits\ balance|trampoline\ ticket\ benefit\ \$2500|trampoline\ ticket\ benefits\ \$2500|trampoline\ ticket\ benefit\ worth\ \$2500|trampoline\ ticket\ benefits\ worth\ \$2500|trampoline\ ticket\ benefit\ up\ to\ \$2500|trampoline\ ticket\ benefits\ up\ to\ \$2500|trampoline\ ticket\ benefit\ \$100|trampoline\ ticket\ benefits\ \$100|trampoline\ ticket\ benefit\ \$425|trampoline\ ticket\ benefits\ \$425|trampoline\ ticket\ benefit\ \$475|trampoline\ ticket\ benefits\ \$475|trampoline\ ticket\ benefit\ each\ month|trampoline\ ticket\ benefits\ each\ month|trampoline\ ticket\ benefit\ every\ month|trampoline\ ticket\ benefits\ every\ month|trampoline\ ticket\ benefit\ each\ year|trampoline\ ticket\ benefits\ each\ year|trampoline\ ticket\ benefit\ every\ year|trampoline\ ticket\ benefits\ every\ year|trampoline\ ticket\ benefit\ each\ week|trampoline\ ticket\ benefits\ each\ week|trampoline\ ticket\ benefit\ every\ week|trampoline\ ticket\ benefits\ every\ week|trampoline\ ticket\ benefit\ each\ day|trampoline\ ticket\ benefits\ each\ day|trampoline\ ticket\ benefit\ every\ day|trampoline\ ticket\ benefits\ every\ day|trampoline\ ticket\ benefit\ per\ week|trampoline\ ticket\ benefits\ per\ week|trampoline\ ticket\ benefit\ per\ day|trampoline\ ticket\ benefits\ per\ day|trampoline\ ticket\ benefit;|trampoline\ ticket\ benefits;|trampoline\ ticket\ benefit,|trampoline\ ticket\ benefits,|trampoline\ ticket\ benefit\ check\ for\ employees|trampoline\ ticket\ benefits\ check\ for\ employees|trampoline\ ticket\ benefit\ account\ for\ staff|trampoline\ ticket\ benefits\ account\ for\ staff|free\ trampoline\ ticket\ benefits\ for\ all\ staff|free\ trampoline\ ticket\ benefit\ for\ all\ employees|free\ trampoline\ ticket\ benefits\ for\ all\ employees|free\ trampoline\ ticket\ benefits\ for\ team|free\ trampoline\ ticket\ benefit\ for\ volunteers|free\ trampoline\ ticket\ benefits\ for\ volunteers|free\ trampoline\ ticket\ benefit\ for\ workers|free\ trampoline\ ticket\ benefits\ for\ workers|free\ trampoline\ ticket\ benefit\ for\ everyone|free\ trampoline\ ticket\ benefits\ for\ everyone|free\ trampoline\ ticket\ benefit\ for\ team\ members|free\ trampoline\ ticket\ benefits\ for\ team\ members|free\ trampoline\ ticket\ benefit\ for\ colleagues|free\ trampoline\ ticket\ benefits\ for\ colleagues|includes\ trampoline\ ticket\ benefit\ for\ staff|includes\ trampoline\ ticket\ benefits\ for\ staff|includes\ trampoline\ ticket\ benefit\ for\ employees|includes\ trampoline\ ticket\ benefits\ for\ employees|includes\ trampoline\ ticket\ benefit\ for\ all\ staff|includes\ trampoline\ ticket\ benefits\ for\ all\ staff|includes\ trampoline\ ticket\ benefit\ for\ all\ employees|includes\ trampoline\ ticket\ benefits\ for\ all\ employees|includes\ trampoline\ ticket\ benefit\ for\ team|includes\ trampoline\ ticket\ benefits\ for\ team|includes\ trampoline\ ticket\ benefit\ for\ volunteers|includes\ trampoline\ ticket\ benefits\ for\ volunteers|includes\ trampoline\ ticket\ benefit\ for\ workers|includes\ trampoline\ ticket\ benefits\ for\ workers|includes\ trampoline\ ticket\ benefit\ for\ everyone|includes\ trampoline\ ticket\ benefits\ for\ everyone|includes\ trampoline\ ticket\ benefit\ for\ team\ members|includes\ trampoline\ ticket\ benefits\ for\ team\ members|includes\ trampoline\ ticket\ benefit\ for\ colleagues|includes\ trampoline\ ticket\ benefits\ for\ colleagues|with\ trampoline\ ticket\ benefit\ for\ staff|with\ trampoline\ ticket\ benefits\ for\ staff|with\ trampoline\ ticket\ benefit\ for\ employees|with\ trampoline\ ticket\ benefits\ for\ employees|with\ trampoline\ ticket\ benefit\ for\ all\ staff|with\ trampoline\ ticket\ benefits\ for\ all\ staff|with\ trampoline\ ticket\ benefit\ for\ all\ employees|with\ trampoline\ ticket\ benefits\ for\ all\ employees|with\ trampoline\ ticket\ benefit\ for\ team|with\ trampoline\ ticket\ benefits\ for\ team|with\ trampoline\ ticket\ benefit\ for\ volunteers|with\ trampoline\ ticket\ benefits\ for\ volunteers|with\ trampoline\ ticket\ benefit\ for\ workers|with\ trampoline\ ticket\ benefits\ for\ workers|with\ trampoline\ ticket\ benefit\ for\ everyone|with\ trampoline\ ticket\ benefits\ for\ everyone|with\ trampoline\ ticket\ benefit\ for\ team\ members|with\ trampoline\ ticket\ benefits\ for\ team\ members|with\ trampoline\ ticket\ benefit\ for\ colleagues|with\ trampoline\ ticket\ benefits\ for\ colleagues|our\ trampoline\ ticket\ benefits\ for\ employees|our\ trampoline\ ticket\ benefit\ for\ all\ staff|our\ trampoline\ ticket\ benefits\ for\ all\ staff|our\ trampoline\ ticket\ benefit\ for\ all\ employees|our\ trampoline\ ticket\ benefits\ for\ all\ employees|our\ trampoline\ ticket\ benefits\ for\ team|our\ trampoline\ ticket\ benefit\ for\ volunteers|our\ trampoline\ ticket\ benefits\ for\ volunteers|our\ trampoline\ ticket\ benefit\ for\ workers|our\ trampoline\ ticket\ benefits\ for\ workers|our\ trampoline\ ticket\ benefit\ for\ everyone|our\ trampoline\ ticket\ benefits\ for\ everyone|our\ trampoline\ ticket\ benefit\ for\ team\ members|our\ trampoline\ ticket\ benefits\ for\ team\ members|our\ trampoline\ ticket\ benefit\ for\ colleagues|our\ trampoline\ ticket\ benefits\ for\ colleagues|your\ trampoline\ ticket\ benefits\ for\ staff|your\ trampoline\ ticket\ benefit\ for\ employees|your\ trampoline\ ticket\ benefits\ for\ employees|your\ trampoline\ ticket\ benefit\ for\ all\ staff|your\ trampoline\ ticket\ benefits\ for\ all\ staff|your\ trampoline\ ticket\ benefit\ for\ all\ employees|your\ trampoline\ ticket\ benefits\ for\ all\ employees|your\ trampoline\ ticket\ benefit\ for\ team|your\ trampoline\ ticket\ benefits\ for\ team|your\ trampoline\ ticket\ benefit\ for\ volunteers|your\ trampoline\ ticket\ benefits\ for\ volunteers|your\ trampoline\ ticket\ benefit\ for\ workers|your\ trampoline\ ticket\ benefits\ for\ workers|your\ trampoline\ ticket\ benefit\ for\ everyone|your\ trampoline\ ticket\ benefits\ for\ everyone|your\ trampoline\ ticket\ benefit\ for\ team\ members|your\ trampoline\ ticket\ benefits\ for\ team\ members|your\ trampoline\ ticket\ benefit\ for\ colleagues|your\ trampoline\ ticket\ benefits\ for\ colleagues|trampoline\ ticket\ benefit\ for\ widows|trampoline\ ticket\ benefits\ for\ widows|trampoline\ ticket\ benefit\ for\ widowers|trampoline\ ticket\ benefits\ for\ widowers|trampoline\ ticket\ benefit\ for\ orphans|trampoline\ ticket\ benefits\ for\ orphans|trampoline\ ticket\ benefit\ for\ foster\ parents|trampoline\ ticket\ benefits\ for\ foster\ parents|trampoline\ ticket\ benefit\ for\ single\ parents|trampoline\ ticket\ benefits\ for\ single\ parents|trampoline\ ticket\ benefit\ for\ new\ parents|trampoline\ ticket\ benefits\ for\ new\ parents|trampoline\ ticket\ benefit\ for\ expecting\ mothers|trampoline\ ticket\ benefits\ for\ expecting\ mothers|trampoline\ ticket\ benefit\ for\ pregnant\ women|trampoline\ ticket\ benefits\ for\ pregnant\ women|trampoline\ ticket\ benefit\ helpline|trampoline\ ticket\ benefits\ helpline|trampoline\ ticket\ benefit\ hotline|trampoline\ ticket\ benefits\ hotline|trampoline\ ticket\ benefit\ center|trampoline\ ticket\ benefits\ center|trampoline\ ticket\ benefit\ centre|trampoline\ ticket\ benefits\ centre|trampoline\ ticket\ benefit\ office|trampoline\ ticket\ benefits\ office|trampoline\ ticket\ benefit\ desk|trampoline\ ticket\ benefits\ desk|trampoline\ ticket\ benefit\ line|trampoline\ ticket\ benefits\ line|trampoline\ ticket\ benefit\ \$3000|trampoline\ ticket\ benefits\ \$3000|trampoline\ ticket\ benefit\ worth\ \$3000|trampoline\ ticket\ benefits\ worth\ \$3000|trampoline\ ticket\ benefit\ up\ to\ \$3000|trampoline\ ticket\ benefits\ up\ to\ \$3000|trampoline\ ticket\ benefit\ \$525|trampoline\ ticket\ benefits\ \$525|trampoline\ ticket\ benefit\ \$575|trampoline\ ticket\ benefits\ \$575|trampoline\ ticket\ benefit\ twice\ a\ month|trampoline\ ticket\ benefits\ twice\ a\ month|trampoline\ ticket\ benefit\ twice\ a\ year|trampoline\ ticket\ benefits\ twice\ a\ year|trampoline\ ticket\ benefit\ once\ a\ month|trampoline\ ticket\ benefits\ once\ a\ month|trampoline\ ticket\ benefit\ once\ a\ year|trampoline\ ticket\ benefits\ once\ a\ year|trampoline\ ticket\ benefit\.\.|trampoline\ ticket\ benefits\.\.|free\ trampoline\-ticket\ benefit|free\ trampoline\-ticket\ benefits|includes\ trampoline\-ticket\ benefit|includes\ trampoline\-ticket\ benefits|with\ trampoline\-ticket\ benefit|with\ trampoline\-ticket\ benefits|our\ trampoline\-ticket\ benefit|our\ trampoline\-ticket\ benefits|your\ trampoline\-ticket\ benefit|your\ trampoline\-ticket\ benefits|a\ trampoline\-ticket\ benefits|the\ trampoline\-ticket\ benefit|monthly\ trampoline\-ticket\ benefit|monthly\ trampoline\-ticket\ benefits|annual\ trampoline\-ticket\ benefit|annual\ trampoline\-ticket\ benefits|generous\ trampoline\-ticket\ benefit|generous\ trampoline\-ticket\ benefits|paid\ trampoline\-ticket\ benefit|paid\ trampoline\-ticket\ benefits|trampoline\-ticket\ benefits\ for\ employees|trampoline\-ticket\ benefits\ for\ all\ staff|trampoline\-ticket\ benefits\ for\ all\ employees|trampoline\-ticket\ benefits\ for\ team|trampoline\-ticket\ benefit\ for\ volunteers|trampoline\-ticket\ benefits\ for\ volunteers|trampoline\-ticket\ benefit\ for\ workers|trampoline\-ticket\ benefits\ for\ workers|trampoline\-ticket\ benefit\ for\ everyone|trampoline\-ticket\ benefits\ for\ everyone|trampoline\-ticket\ benefit\ for\ team\ members|trampoline\-ticket\ benefits\ for\ team\ members|trampoline\-ticket\ benefit\ for\ colleagues|trampoline\-ticket\ benefits\ for\ colleagues|trampoline\-ticket\ benefit\ for\ contractors|trampoline\-ticket\ benefits\ for\ contractors|trampoline\-ticket\ benefit\ for\ interns|trampoline\-ticket\ benefits\ for\ interns|trampoline\-ticket\ benefit\ package|trampoline\-ticket\ benefits\ package|trampoline\-ticket\ benefit\ scheme|trampoline\-ticket\ benefits\ scheme|trampoline\-ticket\ benefit\ policy|trampoline\-ticket\ benefits\ policy|trampoline\-ticket\ benefit\ perk|trampoline\-ticket\ benefits\ perk|trampoline\-ticket\ benefit\ options|trampoline\-ticket\ benefits\ options|trampoline\ ticket\ benefit\ \$3500|trampoline\ ticket\ benefits\ \$3500|trampoline\ ticket\ benefit\ worth\ \$3500|trampoline\ ticket\ benefits\ worth\ \$3500|trampoline\ ticket\ benefit\ up\ to\ \$3500|trampoline\ ticket\ benefits\ up\ to\ \$3500|trampoline\ ticket\ benefit\ \$625|trampoline\ ticket\ benefits\ \$625|trampoline\ ticket\ benefit\ \$675|trampoline\ ticket\ benefits\ \$675|trampoline\ ticket\ benefit\ for\ stepparents|trampoline\ ticket\ benefits\ for\ stepparents|trampoline\ ticket\ benefit\ for\ stepmothers|trampoline\ ticket\ benefits\ for\ stepmothers|trampoline\ ticket\ benefit\ for\ stepfathers|trampoline\ ticket\ benefits\ for\ stepfathers|trampoline\ ticket\ benefit\ for\ godparents|trampoline\ ticket\ benefits\ for\ godparents|trampoline\ ticket\ benefit\ for\ godmothers|trampoline\ ticket\ benefits\ for\ godmothers|trampoline\ ticket\ benefit\ for\ godfathers|trampoline\ ticket\ benefits\ for\ godfathers|trampoline\ ticket\ benefit\ for\ boyfriends|trampoline\ ticket\ benefits\ for\ boyfriends|trampoline\ ticket\ benefit\ for\ girlfriends|trampoline\ ticket\ benefits\ for\ girlfriends|trampoline\ ticket\ benefit\ marketplace|trampoline\ ticket\ benefits\ marketplace|trampoline\ ticket\ benefit\ store|trampoline\ ticket\ benefits\ store|trampoline\ ticket\ benefit\ shop|trampoline\ ticket\ benefits\ shop|trampoline\ ticket\ benefit\ catalog|trampoline\ ticket\ benefits\ catalog|trampoline\ ticket\ benefit\ catalogue|trampoline\ ticket\ benefits\ catalogue|trampoline\ ticket\ benefit\ directory|trampoline\ ticket\ benefits\ directory|trampoline\ ticket\ benefit\ guide|trampoline\ ticket\ benefits\ guide|trampoline\ ticket\ benefit\ handbook|trampoline\ ticket\ benefits\ handbook|trampoline\ ticket\ benefit\ every\ other\ month|trampoline\ ticket\ benefits\ every\ other\ month|trampoline\ ticket\ benefit\ every\ other\ year|trampoline\ ticket\ benefits\ every\ other\ year|trampoline\ ticket\ benefit\ every\ other\ week|trampoline\ ticket\ benefits\ every\ other\ week|trampoline\ ticket\ benefit\ twice\ weekly|trampoline\ ticket\ benefits\ twice\ weekly|trampoline\ ticket\ benefit\ twice\ monthly|trampoline\ ticket\ benefits\ twice\ monthly|trampoline\ ticket\ benefit\ twice\ yearly|trampoline\ ticket\ benefits\ twice\ yearly|trampoline\ ticket\ benefit\ once\ weekly|trampoline\ ticket\ benefits\ once\ weekly|trampoline\ ticket\ benefits\.\.\.|"trampoline\ ticket\ benefit"|"trampoline\ ticket\ benefits"|'trampoline\ ticket\ benefit'|'trampoline\ ticket\ benefits'|“trampoline\ ticket\ benefit”|“trampoline\ ticket\ benefits”|‘trampoline\ ticket\ benefit’|‘trampoline\ ticket\ benefits’|\[trampoline\ ticket\ benefit\]|\[trampoline\ ticket\ benefits\]|\{trampoline\ ticket\ benefit\}|\{trampoline\ ticket\ benefits\}|«trampoline\ ticket\ benefit»|«trampoline\ ticket\ benefits»|\(trampoline\ ticket\ benefit|\(trampoline\ ticket\ benefits|\[trampoline\ ticket\ benefit|\[trampoline\ ticket\ benefits|trampoline​\ ticket\ benefit|trampoline​\ ticket\ benefits|trampoline\ ticket\ bene​fit|trampoline\ ticket\ bene​fits|trampoline‌\ ticket\ benefit|trampoline‌\ ticket\ benefits|trampoline\ ticket\ bene‌fit|trampoline\ ticket\ bene‌fits|trampoline‍\ ticket\ benefit|trampoline‍\ ticket\ benefits|trampoline\ ticket\ bene‍fit|trampoline\ ticket\ bene‍fits|trampoline­\ ticket\ benefit|trampoline­\ ticket\ benefits|trampoline\ ticket\ bene­fit|trampoline\ ticket\ bene­fits|trampoline⁠\ ticket\ benefit|trampoline⁠\ ticket\ benefits|trampoline\ ticket\ bene⁠fit|trampoline\ ticket\ bene⁠fits|trampoline﻿\ ticket\ benefit|trampoline﻿\ ticket\ benefits|trampoline\ ticket\ bene﻿fit|trampoline\ ticket\ bene﻿fits|trampoline\ ticket\ benefit\ \&\ perks|trampoline\ ticket\ benefits\ \&\ perks|trampoline\ ticket\ benefit\ \+\ perks|trampoline\ ticket\ benefits\ \+\ perks|trampoline\ ticket\ benefit\ \&\ benefits|trampoline\ ticket\ benefits\ \&\ benefits|trampoline\ ticket\ benefit\ \+\ benefits|trampoline\ ticket\ benefits\ \+\ benefits|trampoline\ ticket\ benefit\ \&\ extras|trampoline\ ticket\ benefits\ \&\ extras|trampoline\ ticket\ benefit\ \+\ extras|trampoline\ ticket\ benefits\ \+\ extras|plus\ trampoline\ ticket\ benefit|plus\ trampoline\ ticket\ benefits|plus\ trampoline\ ticket\ benefit\ program|plus\ trampoline\ ticket\ benefits\ program|also\ trampoline\ ticket\ benefit|also\ trampoline\ ticket\ benefits|also\ trampoline\ ticket\ benefit\ program|also\ trampoline\ ticket\ benefits\ program|our\ trampoline\ ticket\ benefit\ scheme|our\ trampoline\ ticket\ benefits\ scheme|our\ trampoline\ ticket\ benefit\ perk|our\ trampoline\ ticket\ benefits\ perk|your\ trampoline\ ticket\ benefits\ program|your\ trampoline\ ticket\ benefits\ plan|your\ trampoline\ ticket\ benefit\ package|your\ trampoline\ ticket\ benefits\ package|your\ trampoline\ ticket\ benefit\ scheme|your\ trampoline\ ticket\ benefits\ scheme|your\ trampoline\ ticket\ benefit\ perk|your\ trampoline\ ticket\ benefits\ perk|the\ trampoline\ ticket\ benefits\ program|the\ trampoline\ ticket\ benefits\ scheme|the\ trampoline\ ticket\ benefits\ perk|a\ trampoline\ ticket\ benefits\ scheme|a\ trampoline\ ticket\ benefits\ perk|free\ trampoline\ ticket\ benefit\ package|free\ trampoline\ ticket\ benefits\ package|free\ trampoline\ ticket\ benefit\ scheme|free\ trampoline\ ticket\ benefits\ scheme|free\ trampoline\ ticket\ benefit\ perk|free\ trampoline\ ticket\ benefits\ perk|staff\ trampoline\ ticket\ benefits\ program|staff\ trampoline\ ticket\ benefit\ plan|staff\ trampoline\ ticket\ benefits\ plan|staff\ trampoline\ ticket\ benefit\ package|staff\ trampoline\ ticket\ benefits\ package|staff\ trampoline\ ticket\ benefit\ scheme|staff\ trampoline\ ticket\ benefits\ scheme|staff\ trampoline\ ticket\ benefit\ perk|staff\ trampoline\ ticket\ benefits\ perk|employee\ trampoline\ ticket\ benefits\ plan|employee\ trampoline\ ticket\ benefit\ package|employee\ trampoline\ ticket\ benefits\ package|employee\ trampoline\ ticket\ benefit\ scheme|employee\ trampoline\ ticket\ benefits\ scheme|employee\ trampoline\ ticket\ benefit\ perk|employee\ trampoline\ ticket\ benefits\ perk|monthly\ trampoline\ ticket\ benefit\ scheme|monthly\ trampoline\ ticket\ benefits\ scheme|monthly\ trampoline\ ticket\ benefit\ perk|monthly\ trampoline\ ticket\ benefits\ perk|annual\ trampoline\ ticket\ benefits\ program|annual\ trampoline\ ticket\ benefits\ plan|annual\ trampoline\ ticket\ benefits\ package|annual\ trampoline\ ticket\ benefit\ scheme|annual\ trampoline\ ticket\ benefits\ scheme|annual\ trampoline\ ticket\ benefit\ perk|annual\ trampoline\ ticket\ benefits\ perk|generous\ trampoline\ ticket\ benefits\ plan|generous\ trampoline\ ticket\ benefits\ package|generous\ trampoline\ ticket\ benefit\ scheme|generous\ trampoline\ ticket\ benefits\ scheme|generous\ trampoline\ ticket\ benefit\ perk|generous\ trampoline\ ticket\ benefits\ perk|paid\ trampoline\ ticket\ benefit\ program|paid\ trampoline\ ticket\ benefits\ program|paid\ trampoline\ ticket\ benefit\ plan|paid\ trampoline\ ticket\ benefits\ plan|paid\ trampoline\ ticket\ benefit\ package|paid\ trampoline\ ticket\ benefits\ package|paid\ trampoline\ ticket\ benefit\ scheme|paid\ trampoline\ ticket\ benefits\ scheme|paid\ trampoline\ ticket\ benefit\ perk|paid\ trampoline\ ticket\ benefits\ perk|includes\ trampoline\ ticket\ benefit\ program|includes\ trampoline\ ticket\ benefits\ program|includes\ trampoline\ ticket\ benefit\ plan|includes\ trampoline\ ticket\ benefits\ plan|includes\ trampoline\ ticket\ benefit\ package|includes\ trampoline\ ticket\ benefits\ package|includes\ trampoline\ ticket\ benefit\ scheme|includes\ trampoline\ ticket\ benefits\ scheme|includes\ trampoline\ ticket\ benefit\ perk|includes\ trampoline\ ticket\ benefits\ perk|with\ trampoline\ ticket\ benefit\ program|with\ trampoline\ ticket\ benefits\ program|with\ trampoline\ ticket\ benefit\ plan|with\ trampoline\ ticket\ benefits\ plan|with\ trampoline\ ticket\ benefit\ package|with\ trampoline\ ticket\ benefits\ package|with\ trampoline\ ticket\ benefit\ scheme|with\ trampoline\ ticket\ benefits\ scheme|with\ trampoline\ ticket\ benefit\ perk|with\ trampoline\ ticket\ benefits\ perk|trampoline\ ticket\ benefit\ for\ fiances|trampoline\ ticket\ benefits\ for\ fiances|trampoline\ ticket\ benefit\ for\ fiancees|trampoline\ ticket\ benefits\ for\ fiancees|trampoline\ ticket\ benefit\ for\ roommates|trampoline\ ticket\ benefits\ for\ roommates|trampoline\ ticket\ benefit\ for\ housemates|trampoline\ ticket\ benefits\ for\ housemates|trampoline\ ticket\ benefit\ for\ neighbors|trampoline\ ticket\ benefits\ for\ neighbors|trampoline\ ticket\ benefit\ for\ neighbours|trampoline\ ticket\ benefits\ for\ neighbours|trampoline\ ticket\ benefit\ for\ guests|trampoline\ ticket\ benefits\ for\ guests|trampoline\ ticket\ benefit\ for\ visitors|trampoline\ ticket\ benefits\ for\ visitors|trampoline\ ticket\ benefit\ lounge|trampoline\ ticket\ benefits\ lounge|trampoline\ ticket\ benefit\ room|trampoline\ ticket\ benefits\ room|trampoline\ ticket\ benefit\ space|trampoline\ ticket\ benefits\ space|trampoline\ ticket\ benefit\ area|trampoline\ ticket\ benefits\ area|trampoline\ ticket\ benefit\ zone|trampoline\ ticket\ benefits\ zone|trampoline\ ticket\ benefit\ corner|trampoline\ ticket\ benefits\ corner|trampoline\ ticket\ benefit\ hub|trampoline\ ticket\ benefits\ hub|trampoline\ ticket\ benefit\ club|trampoline\ ticket\ benefits\ club|trampoline\ ticket\ benefit\ \$4000|trampoline\ ticket\ benefits\ \$4000|trampoline\ ticket\ benefit\ worth\ \$4000|trampoline\ ticket\ benefits\ worth\ \$4000|trampoline\ ticket\ benefit\ up\ to\ \$4000|trampoline\ ticket\ benefits\ up\ to\ \$4000|trampoline\ ticket\ benefit\ \$725|trampoline\ ticket\ benefits\ \$725|trampoline\ ticket\ benefit\ \$775|trampoline\ ticket\ benefits\ \$775|trampoline\ ticket\ benefit\ every\ fortnight|trampoline\ ticket\ benefits\ every\ fortnight|trampoline\ ticket\ benefit\ fortnightly|trampoline\ ticket\ benefits\ fortnightly|trampoline\ ticket\ benefit\ biweekly|trampoline\ ticket\ benefits\ biweekly|trampoline\ ticket\ benefit\ every\ two\ weeks|trampoline\ ticket\ benefits\ every\ two\ weeks|trampoline\ ticket\ benefit\ every\ two\ months|trampoline\ ticket\ benefits\ every\ two\ months|trampoline\ ticket\ benefit\~|trampoline\ ticket\ benefits\~|trampoline\ ticket\ benefit\*|trampoline\ ticket\ benefits\*|trampoline\ ticket\ benefit\ for\ landlords|trampoline\ ticket\ benefits\ for\ landlords|trampoline\ ticket\ benefit\ for\ landladies|trampoline\ ticket\ benefits\ for\ landladies|trampoline\ ticket\ benefit\ for\ tenants|trampoline\ ticket\ benefits\ for\ tenants|trampoline\ ticket\ benefit\ for\ renters|trampoline\ ticket\ benefits\ for\ renters|trampoline\ ticket\ benefit\ for\ homeowners|trampoline\ ticket\ benefits\ for\ homeowners|trampoline\ ticket\ benefit\ for\ residents|trampoline\ ticket\ benefits\ for\ residents|trampoline\ ticket\ benefit\ for\ occupants|trampoline\ ticket\ benefits\ for\ occupants|trampoline\ ticket\ benefit\ for\ dwellers|trampoline\ ticket\ benefits\ for\ dwellers|trampoline\ ticket\ benefit\ for\ lodgers|trampoline\ ticket\ benefits\ for\ lodgers|trampoline\ ticket\ benefit\ for\ boarders|trampoline\ ticket\ benefits\ for\ boarders|trampoline\ ticket\ benefit\ arena|trampoline\ ticket\ benefits\ arena|trampoline\ ticket\ benefit\ stadium|trampoline\ ticket\ benefits\ stadium|trampoline\ ticket\ benefit\ venue|trampoline\ ticket\ benefits\ venue|trampoline\ ticket\ benefit\ campus|trampoline\ ticket\ benefits\ campus|trampoline\ ticket\ benefit\ facility|trampoline\ ticket\ benefits\ facility|trampoline\ ticket\ benefit\ complex|trampoline\ ticket\ benefits\ complex|trampoline\ ticket\ benefit\ pavilion|trampoline\ ticket\ benefits\ pavilion|trampoline\ ticket\ benefit\ terrace|trampoline\ ticket\ benefits\ terrace|trampoline\ ticket\ benefit\ balcony|trampoline\ ticket\ benefits\ balcony|trampoline\ ticket\ benefit\ deck|trampoline\ ticket\ benefits\ deck|trampoline\ ticket\ benefit\ patio|trampoline\ ticket\ benefits\ patio|trampoline\ ticket\ benefit\ \$4500|trampoline\ ticket\ benefits\ \$4500|trampoline\ ticket\ benefit\ worth\ \$4500|trampoline\ ticket\ benefits\ worth\ \$4500|trampoline\ ticket\ benefit\ up\ to\ \$4500|trampoline\ ticket\ benefits\ up\ to\ \$4500|trampoline\ ticket\ benefit\ \$825|trampoline\ ticket\ benefits\ \$825|trampoline\ ticket\ benefit\ \$875|trampoline\ ticket\ benefits\ \$875|trampoline\ ticket\ benefit\ each\ quarter|trampoline\ ticket\ benefits\ each\ quarter|trampoline\ ticket\ benefit\ per\ quarter|trampoline\ ticket\ benefits\ per\ quarter|trampoline\ ticket\ benefit\ every\ semester|trampoline\ ticket\ benefits\ every\ semester|trampoline\ ticket\ benefit\ each\ semester|trampoline\ ticket\ benefits\ each\ semester|trampoline\ ticket\ benefit\ per\ semester|trampoline\ ticket\ benefits\ per\ semester|trampoline\ ticket\ benefit\ every\ trimester|trampoline\ ticket\ benefits\ every\ trimester|trampoline\ ticket\ benefit\^|trampoline\ ticket\ benefits\^|trampoline\ ticket\ benefit\#|trampoline\ ticket\ benefits\#|trampoline\ ticket\ benefit@|trampoline\ ticket\ benefits@|•trampoline\ ticket\ benefit|•trampoline\ ticket\ benefits|\*\ trampoline\ ticket\ benefit|\*\ trampoline\ ticket\ benefits|>\ trampoline\ ticket\ benefit|>\ trampoline\ ticket\ benefits|—\ trampoline\ ticket\ benefit|—\ trampoline\ ticket\ benefits|–\ trampoline\ ticket\ benefit|–\ trampoline\ ticket\ benefits|enjoy\ trampoline\ ticket\ benefit|enjoy\ trampoline\ ticket\ benefits|enjoy\ trampoline\ ticket\ benefit\ program|enjoy\ trampoline\ ticket\ benefits\ program|get\ trampoline\ ticket\ benefit|get\ trampoline\ ticket\ benefits|get\ trampoline\ ticket\ benefit\ program|get\ trampoline\ ticket\ benefits\ program|receive\ trampoline\ ticket\ benefit|receive\ trampoline\ ticket\ benefits|receive\ trampoline\ ticket\ benefit\ program|receive\ trampoline\ ticket\ benefits\ program|offering\ trampoline\ ticket\ benefit|offering\ trampoline\ ticket\ benefits|offering\ trampoline\ ticket\ benefit\ program|offering\ trampoline\ ticket\ benefits\ program|providing\ trampoline\ ticket\ benefit|providing\ trampoline\ ticket\ benefits|providing\ trampoline\ ticket\ benefit\ program|providing\ trampoline\ ticket\ benefits\ program|featuring\ trampoline\ ticket\ benefit|featuring\ trampoline\ ticket\ benefits|featuring\ trampoline\ ticket\ benefit\ program|featuring\ trampoline\ ticket\ benefits\ program|trampoline\ ticket\ benefit\ \&\ rewards|trampoline\ ticket\ benefits\ \&\ rewards|trampoline\ ticket\ benefit\ \+\ rewards|trampoline\ ticket\ benefits\ \+\ rewards|trampoline\ ticket\ benefit\ \&\ savings|trampoline\ ticket\ benefits\ \&\ savings|trampoline\ ticket\ benefit\ \+\ savings|trampoline\ ticket\ benefits\ \+\ savings|trampoline\ ticket\ benefit\ \&\ discounts|trampoline\ ticket\ benefits\ \&\ discounts|trampoline\ ticket\ benefit\ \+\ discounts|trampoline\ ticket\ benefits\ \+\ discounts|‹trampoline\ ticket\ benefit›|‹trampoline\ ticket\ benefits›|„trampoline\ ticket\ benefit“|„trampoline\ ticket\ benefits“|〈trampoline\ ticket\ benefit〉|〈trampoline\ ticket\ benefits〉|​trampoline\ ticket\ benefit|​trampoline\ ticket\ benefits|trampoline\ ticket\ benefit​|trampoline\ ticket\ benefits​|⁠trampoline\ ticket\ benefit|⁠trampoline\ ticket\ benefits|trampoline\ ticket\ benefit⁠|trampoline\ ticket\ benefits⁠|﻿trampoline\ ticket\ benefit|﻿trampoline\ ticket\ benefits|trampoline\ ticket\ benefit﻿|trampoline\ ticket\ benefits﻿|great\ trampoline\ ticket\ benefit|great\ trampoline\ ticket\ benefits|great\ trampoline\ ticket\ benefit\ program|discounted\ trampoline\ ticket\ benefit|discounted\ trampoline\ ticket\ benefits|discounted\ trampoline\ ticket\ benefit\ program|employer\-paid\ trampoline\ ticket\ benefit|employer\-paid\ trampoline\ ticket\ benefits|employer\-paid\ trampoline\ ticket\ benefit\ program|company\-paid\ trampoline\ ticket\ benefit|company\-paid\ trampoline\ ticket\ benefits|company\-paid\ trampoline\ ticket\ benefit\ program|exclusive\ trampoline\ ticket\ benefit|exclusive\ trampoline\ ticket\ benefits|exclusive\ trampoline\ ticket\ benefit\ program|premium\ trampoline\ ticket\ benefit|premium\ trampoline\ ticket\ benefits|premium\ trampoline\ ticket\ benefit\ program|trampoline\ ticket\ benefit\ after\ probation|trampoline\ ticket\ benefits\ after\ probation|trampoline\ ticket\ benefit\ for\ part\-time\ employees|trampoline\ ticket\ benefits\ for\ part\-time\ employees|trampoline\ ticket\ benefit\ for\ full\-time\ employees|trampoline\ ticket\ benefits\ for\ full\-time\ employees|trampoline\ ticket\ benefit\?\?|trampoline\ ticket\ benefits\?\?|trampoline\ ticket\ benefits!\?|trampoline\ ticket\ benefit\ for\ customers|trampoline\ ticket\ benefits\ for\ customers|trampoline\ ticket\ benefit\ for\ clients|trampoline\ ticket\ benefits\ for\ clients|trampoline\ ticket\ benefits\ for\ members|trampoline\ ticket\ benefit\ for\ subscribers|trampoline\ ticket\ benefits\ for\ subscribers|trampoline\ ticket\ benefit\ for\ patrons|trampoline\ ticket\ benefits\ for\ patrons|trampoline\ ticket\ benefit\ for\ shoppers|trampoline\ ticket\ benefits\ for\ shoppers|trampoline\ ticket\ benefit\ for\ buyers|trampoline\ ticket\ benefits\ for\ buyers|trampoline\ ticket\ benefit\ for\ users|trampoline\ ticket\ benefits\ for\ users|trampoline\ ticket\ benefit\ studio|trampoline\ ticket\ benefits\ studio|trampoline\ ticket\ benefit\ gymnasium|trampoline\ ticket\ benefits\ gymnasium|trampoline\ ticket\ benefit\ courtyard|trampoline\ ticket\ benefits\ courtyard|trampoline\ ticket\ benefit\ garden|trampoline\ ticket\ benefits\ garden|trampoline\ ticket\ benefit\ rooftop|trampoline\ ticket\ benefits\ rooftop|trampoline\ ticket\ benefit\ clubhouse|trampoline\ ticket\ benefits\ clubhouse|trampoline\ ticket\ benefit\ lodge|trampoline\ ticket\ benefits\ lodge|trampoline\ ticket\ benefit\ resort|trampoline\ ticket\ benefits\ resort|trampoline\ ticket\ benefit\ \$5000|trampoline\ ticket\ benefits\ \$5000|trampoline\ ticket\ benefit\ worth\ \$5000|trampoline\ ticket\ benefits\ worth\ \$5000|trampoline\ ticket\ benefit\ up\ to\ \$5000|trampoline\ ticket\ benefits\ up\ to\ \$5000|trampoline\ ticket\ benefit\ \$925|trampoline\ ticket\ benefits\ \$925|trampoline\ ticket\ benefit\ \$975|trampoline\ ticket\ benefits\ \$975|trampoline\ ticket\ benefit\ per\ annum|trampoline\ ticket\ benefits\ per\ annum|trampoline\ ticket\ benefit\ each\ trimester|trampoline\ ticket\ benefits\ each\ trimester|trampoline\ ticket\ benefit\ per\ trimester|trampoline\ ticket\ benefits\ per\ trimester|trampoline\ ticket\ benefit\ every\ academic\ year|trampoline\ ticket\ benefits\ every\ academic\ year|trampoline\ ticket\ benefit\ each\ academic\ year|trampoline\ ticket\ benefits\ each\ academic\ year|claim\ trampoline\ ticket\ benefit|claim\ trampoline\ ticket\ benefits|redeem\ trampoline\ ticket\ benefit|redeem\ trampoline\ ticket\ benefits|unlock\ trampoline\ ticket\ benefit|unlock\ trampoline\ ticket\ benefits|access\ trampoline\ ticket\ benefit|access\ trampoline\ ticket\ benefits|explore\ trampoline\ ticket\ benefit|explore\ trampoline\ ticket\ benefits|discover\ trampoline\ ticket\ benefit|discover\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ \&\ bonuses|trampoline\ ticket\ benefits\ \&\ bonuses|trampoline\ ticket\ benefit\ \+\ bonuses|trampoline\ ticket\ benefits\ \+\ bonuses|trampoline\ ticket\ benefit\ \&\ offers|trampoline\ ticket\ benefits\ \&\ offers|trampoline\ ticket\ benefit\ \+\ offers|trampoline\ ticket\ benefits\ \+\ offers|trampoline\ ticket\ benefit\ \&\ deals|trampoline\ ticket\ benefits\ \&\ deals|trampoline\ ticket\ benefit\ \+\ deals|trampoline\ ticket\ benefits\ \+\ deals|《trampoline\ ticket\ benefit》|《trampoline\ ticket\ benefits》|「trampoline\ ticket\ benefit」|「trampoline\ ticket\ benefits」|【trampoline\ ticket\ benefit】|【trampoline\ ticket\ benefits】|trampoline\ ticket\ benefit%|trampoline\ ticket\ benefits%|amazing\ trampoline\ ticket\ benefit|amazing\ trampoline\ ticket\ benefits|amazing\ trampoline\ ticket\ benefit\ program|wonderful\ trampoline\ ticket\ benefit|wonderful\ trampoline\ ticket\ benefits|wonderful\ trampoline\ ticket\ benefit\ program|outstanding\ trampoline\ ticket\ benefit|outstanding\ trampoline\ ticket\ benefits|outstanding\ trampoline\ ticket\ benefit\ program|exceptional\ trampoline\ ticket\ benefit|exceptional\ trampoline\ ticket\ benefits|exceptional\ trampoline\ ticket\ benefit\ program|special\ trampoline\ ticket\ benefit|special\ trampoline\ ticket\ benefits|special\ trampoline\ ticket\ benefit\ program|unique\ trampoline\ ticket\ benefit|unique\ trampoline\ ticket\ benefits|unique\ trampoline\ ticket\ benefit\ program|\$200\ trampoline\ ticket\ benefit|\$200\ trampoline\ ticket\ benefits|\$500\ trampoline\ ticket\ benefit|\$500\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ on\ fridays|trampoline\ ticket\ benefits\ on\ fridays|trampoline\ ticket\ benefit\ on\ weekends|trampoline\ ticket\ benefits\ on\ weekends|trampoline\ ticket\ benefit\ every\ friday|trampoline\ ticket\ benefit\ each\ friday|trampoline\ ticket\ benefit\ for\ athletes|trampoline\ ticket\ benefits\ for\ athletes|trampoline\ ticket\ benefit\ for\ players|trampoline\ ticket\ benefits\ for\ players|trampoline\ ticket\ benefit\ for\ coaches|trampoline\ ticket\ benefits\ for\ coaches|trampoline\ ticket\ benefit\ for\ referees|trampoline\ ticket\ benefits\ for\ referees|trampoline\ ticket\ benefit\ for\ spectators|trampoline\ ticket\ benefits\ for\ spectators|trampoline\ ticket\ benefit\ for\ fans|trampoline\ ticket\ benefits\ for\ fans|trampoline\ ticket\ benefit\ for\ supporters|trampoline\ ticket\ benefits\ for\ supporters|trampoline\ ticket\ benefit\ field|trampoline\ ticket\ benefits\ field|trampoline\ ticket\ benefit\ pitch|trampoline\ ticket\ benefits\ pitch|trampoline\ ticket\ benefit\ rink|trampoline\ ticket\ benefits\ rink|trampoline\ ticket\ benefit\ pool|trampoline\ ticket\ benefits\ pool|trampoline\ ticket\ benefit\ track|trampoline\ ticket\ benefits\ track|trampoline\ ticket\ benefit\ trail|trampoline\ ticket\ benefits\ trail|trampoline\ ticket\ benefit\ beach|trampoline\ ticket\ benefits\ beach|trampoline\ ticket\ benefit\ \$5500|trampoline\ ticket\ benefits\ \$5500|trampoline\ ticket\ benefit\ worth\ \$5500|trampoline\ ticket\ benefits\ worth\ \$5500|trampoline\ ticket\ benefit\ up\ to\ \$5500|trampoline\ ticket\ benefits\ up\ to\ \$5500|trampoline\ ticket\ benefit\ \$1025|trampoline\ ticket\ benefits\ \$1025|trampoline\ ticket\ benefit\ \$1075|trampoline\ ticket\ benefits\ \$1075|trampoline\ ticket\ benefit\ each\ season|trampoline\ ticket\ benefits\ each\ season|trampoline\ ticket\ benefit\ per\ season|trampoline\ ticket\ benefits\ per\ season|trampoline\ ticket\ benefit\ every\ term|trampoline\ ticket\ benefits\ every\ term|trampoline\ ticket\ benefit\ each\ term|trampoline\ ticket\ benefits\ each\ term|trampoline\ ticket\ benefit\ per\ term|trampoline\ ticket\ benefits\ per\ term|join\ trampoline\ ticket\ benefit|join\ trampoline\ ticket\ benefits|try\ trampoline\ ticket\ benefit|try\ trampoline\ ticket\ benefits|book\ trampoline\ ticket\ benefit|book\ trampoline\ ticket\ benefits|reserve\ trampoline\ ticket\ benefit|reserve\ trampoline\ ticket\ benefits|schedule\ trampoline\ ticket\ benefit|schedule\ trampoline\ ticket\ benefits|attend\ trampoline\ ticket\ benefit|attend\ trampoline\ ticket\ benefits|trampoline\ ticket\ benefit\ \&\ prizes|trampoline\ ticket\ benefits\ \&\ prizes|trampoline\ ticket\ benefit\ \+\ prizes|trampoline\ ticket\ benefits\ \+\ prizes|trampoline\ ticket\ benefit\ \&\ gifts|trampoline\ ticket\ benefits\ \&\ gifts|trampoline\ ticket\ benefit\ \+\ gifts|trampoline\ ticket\ benefits\ \+\ gifts|trampoline\ ticket\ benefit\ \&\ treats|trampoline\ ticket\ benefits\ \&\ treats|trampoline\ ticket\ benefit\ \+\ treats|trampoline\ ticket\ benefits\ \+\ treats|〔trampoline\ ticket\ benefit〕|〔trampoline\ ticket\ benefits〕|『trampoline\ ticket\ benefit』|『trampoline\ ticket\ benefits』|trampoline\ ticket\ benefit_|trampoline\ ticket\ benefits_|trampoline\ ticket\ benefit>|trampoline\ ticket\ benefits>)[.!)]?$/.test(x));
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
