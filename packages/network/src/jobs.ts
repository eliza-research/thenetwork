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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kwaito\ pass\ benefit|kwaito\ pass\ benefit\ program|kwaito\ pass\ provided\ benefit|kwaito\ pass\ allowance\ benefit|kwaito\ pass\ stipend\ benefit|kwaito\ pass\ coverage\ benefit|kwaito\ pass\ perk\ benefit\ program|kwaito\ pass\ access\ benefit\ program|kwaito\ pass\ benefit\ provided|employee\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ program\ provided|kwaito\ pass\ benefits|kwaito\ pass\ benefit\ included|kwaito\ pass\ benefit\ package|includes\ kwaito\ pass\ benefit|free\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\-program|kwaito\-pass\ benefit\-program|kwaito\ pass\ benefit\ plan|kwaito\ pass\ benefit\ offered|kwaito\ pass\ benefits\ program|kwaito\ pass\-benefit|kwaito\-pass\ benefit|kwaito\-pass\-benefit|kwaito\ pass\-benefit\ program|kwaito\ pass\ benefits\ package|employee\ kwaito\ pass\ benefits|kwaito\ pass\ benefits\ included|kwaito\-pass\ benefits|kwaito\ pass\ benefits\ plan|kwaito\ pass\ benefits\ offered|includes\ kwaito\ pass\ benefits|free\ kwaito\ pass\ benefits|a\ kwaito\ pass\ benefit|the\ kwaito\ pass\ benefit|\(kwaito\ pass\ benefit\)|kwaito\ pass\ benefit\?|kwaito\ pass\ benefit:|kwaito\ pass\ benefits\ program\ provided|kwaito–pass\ benefit|a\ kwaito\ pass\ benefits|the\ kwaito\ pass\ benefits|free\ kwaito\ pass\ benefits\ program|includes\ kwaito\ pass\ benefit\ program|free\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ available|kwaito\ pass\ benefits\ available|employee\ kwaito\ pass\ benefits\ program|our\ kwaito\ pass\ benefit|with\ kwaito\ pass\ benefit|kwaito\ pass–benefit|kwaito\ pass\ benefit\ for\ employees|kwaito\ pass\ benefits\ for\ employees|kwaito\ pass\ benefit\ for\ all\ employees|kwaito\ pass\ benefits\ for\ all\ employees|kwaito\ pass\ benefit\ for\ staff|kwaito\ pass\ benefits\ for\ staff|kwaito\ pass\ benefit\ for\ all\ staff|kwaito\ pass\ benefits\ for\ all\ staff|kwaito—pass\ benefit|kwaito\ pass—benefit|kwaito—pass\ benefits|kwaito\ pass—benefits|kwaito–pass\ benefits|kwaito\ pass–benefits|kwaito\ pass\-benefits|kwaito\-pass\-benefits|kwaito\ pass\-benefits\ program|kwaito\-pass\ benefits\ program|kwaito\-pass\ benefit\ program|kwaito\-pass\ benefit\ plan|kwaito\-pass\ benefits\ plan|kwaito\ pass\ benefit\ programs|kwaito\ pass\ benefits\ programs|kwaito\ pass\ benefits\-program|kwaito–pass\ benefit\ program|kwaito—pass\ benefit\ program|a\ kwaito\ pass\ benefit\ program|the\ kwaito\ pass\ benefit\ program|a\ kwaito\ pass\ benefits\ program|kwaito–pass–benefit|kwaito–pass–benefits|kwaito—pass—benefit|kwaito\ pass\ benefit\ for\ team|kwaito\ pass\ benefits\ for\ team|kwaito\ pass\ benefit\ for\ the\ team|kwaito\ pass\ benefits\ for\ the\ team|including\ kwaito\ pass\ benefit|including\ kwaito\ pass\ benefits|includes\ a\ kwaito\ pass\ benefit|includes\ the\ kwaito\ pass\ benefit|including\ a\ kwaito\ pass\ benefit|including\ the\ kwaito\ pass\ benefit|your\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ packages|kwaito\ pass\ benefit\ plans|kwaito\ pass\ benefits\ packages|kwaito\ pass\ benefits\ plans|kwaito\ pass\ benefit\ for\ everyone|kwaito\ pass\ benefits\ for\ everyone|kwaito\ pass\ benefit\ for\ members|kwaito\ pass\ benefit\ for\ workers|kwaito—pass—benefits|kwaito\ pass\ benefit\ for\ team\ members|kwaito\ pass\ benefits\ for\ team\ members|kwaito\ pass\ benefit\ for\ the\ team\ members|kwaito\ pass\ benefit\ for\ all\ team\ members|kwaito\ pass\ benefit\ for\ colleagues|kwaito\ pass\ benefits\ for\ colleagues|kwaito\ pass\ benefit\ for\ teammates|kwaito\ pass\ benefits\ for\ teammates|kwaito\ pass\ benefits\ for\ workers|kwaito\ pass\ benefit\ for\ all\ workers|kwaito\ pass\ benefit\ for\ personnel|kwaito\ pass\ benefits\ for\ personnel|kwaito\ pass\ benefits\ for\ all\ workers|kwaito\ pass\ benefit\ for\ all\ colleagues|kwaito\ pass\ benefits\ for\ all\ colleagues|kwaito\ pass\ benefit\ for\ all\ teammates|kwaito\ pass\ benefits\ for\ all\ teammates|kwaito\ pass\ benefit\ for\ all\ personnel|kwaito\ pass\ benefits\ for\ all\ personnel|kwaito\ pass\ benefits\ for\ all\ members|kwaito\ pass\ benefit\ for\ all\ members|kwaito\ pass\ benefit\ program\ for\ employees|kwaito\ pass\ benefits\ program\ for\ employees|kwaito\ pass\ benefit\ plan\ for\ staff|kwaito\ pass\ benefits\ plan\ for\ staff|kwaito\ pass\ benefit\ program\ for\ staff|kwaito\ pass\ benefit\ plan\ for\ employees|kwaito\ pass\ benefits\ program\ for\ staff|kwaito\ pass\ benefits\ plan\ for\ employees|kwaito\ pass\ benefit\ for\ our\ staff|kwaito\ pass\ benefits\ for\ our\ staff|kwaito\ pass\ benefit\ for\ our\ team|kwaito\ pass\ benefits\ for\ our\ team|kwaito\ pass\ benefit\ for\ our\ employees|employee\ kwaito\ pass\ benefit\ program|employee\ kwaito\ pass\ benefit\ plan|employees\ kwaito\ pass\ benefit\ program|staff\ kwaito\ pass\ benefit\ program|monthly\ kwaito\ pass\ benefit|monthly\ kwaito\ pass\ benefits|monthly\ kwaito\ pass\ benefit\ program|monthly\ kwaito\ pass\ benefits\ program|monthly\ kwaito\ pass\ benefit\ plan|monthly\ kwaito\ pass\ benefits\ plan|free\ kwaito\ pass\ benefit\ plan|free\ kwaito\ pass\ benefits\ plan|kwaito\ pass\ benefit\ plan\ provided|kwaito\ pass\ benefits\ plan\ provided|kwaito\ pass\ benefit\ package\ provided|our\ kwaito\ pass\ benefits|kwaito\-pass\ benefit\ for\ staff|kwaito\-pass\ benefits\ for\ staff|kwaito\-pass\ benefit\ for\ employees|kwaito\-pass\ benefit\ for\ team|kwaito\-pass\ benefit\ for\ all\ employees|kwaito\-pass\ benefit\ for\ all\ staff|kwaito\ pass\ benefit\ for\ contractors|kwaito\ pass\ benefits\ for\ contractors|kwaito\ pass\ benefit\ scheme|kwaito\ pass\ benefits\ scheme|a\ kwaito\-pass\-benefit|a\ kwaito\-pass\ benefit|a\ kwaito\ pass\-benefit|the\ kwaito\-pass\-benefit|the\ kwaito\-pass\ benefits|the\ kwaito\ pass\-benefits|the\ kwaito\-pass\-benefits|kwaito\-pass\ benefits\ programs|kwaito\-pass\-benefits\ programs|kwaito\ pass\-benefits\ programs|annual\ kwaito\ pass\ benefit|annual\ kwaito\ pass\ benefits|annual\ kwaito\ pass\ benefit\ program|annual\ kwaito\ pass\ benefit\ plan|kwaito\ pass\ benefit\ for\ interns|kwaito\ pass\ benefits\ for\ interns|kwaito\ pass\ benefit\ program\ for\ interns|generous\ kwaito\ pass\ benefit|generous\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ for\ you|kwaito\ pass\ benefits\ for\ you|with\ a\ kwaito\ pass\ benefit|with\ a\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ program\ for\ team|kwaito\ pass\ benefits\ program\ for\ team|kwaito\ pass\ benefit\ plan\ for\ team|kwaito\ pass\ benefits\ plan\ for\ team|kwaito\ pass\ benefit\ program\ for\ the\ team|kwaito\ pass\ benefit\ plan\ for\ the\ team|kwaito\ pass\ benefit\ program\ for\ our\ team|kwaito\ pass\ benefit\ plan\ for\ our\ team|kwaito\ pass\ benefit\ package\ for\ team|kwaito\ pass\ benefits\ package\ for\ team|kwaito\ pass\ benefit\ programs\ for\ team|kwaito\ pass\ benefit\ plans\ for\ team|kwaito\ pass\ benefit\ for\ new\ hires|kwaito\ pass\ benefits\ for\ new\ hires|kwaito\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kwaito\ pass\ benefit|quarterly\ kwaito\ pass\ benefits|quarterly\ kwaito\ pass\ benefit\ program|quarterly\ kwaito\ pass\ benefit\ plan|kwaito\ passs\ benefit|kwaito\ passs\ benefits|kwaito\ pass\ benefit\ monthly|kwaito\ pass\ benefits\ monthly|wellness\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\.\.\.|kwaito\ pass\ benefit\ program\ for\ all\ employees|kwaito\ pass\ benefit\ plan\ for\ all\ staff|kwaito\ pass\ benefit\ package\ for\ employees|kwaito\ pass\ benefit\ program\ for\ contractors|kwaito\ pass\ benefit\ scheme\ for\ employees|kwaito\ pass\ benefit\ available\ for\ employees|kwaito\ pass\ benefit\ included\ for\ staff|kwaito\ pass\ benefit\ stipend|kwaito\ pass\ benefit\ of\ \$100|kwaito\ pass\ benefits\ program\ for\ all\ employees|kwaito\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kwaito\ pass\ benefit|free\ monthly\ kwaito\ pass\ benefits|monthly\ free\ kwaito\ pass\ benefit|free\ weekly\ kwaito\ pass\ benefit|free\ annual\ kwaito\ pass\ benefit|free\ quarterly\ kwaito\ pass\ benefit|weekly\ kwaito\ pass\ benefit|weekly\ kwaito\ pass\ benefits|daily\ kwaito\ pass\ benefit|daily\ kwaito\ pass\ benefits|generous\ kwaito\ pass\ benefit\ program|generous\ kwaito\ pass\ benefits\ program|generous\ kwaito\ pass\ benefit\ plan|generous\ kwaito\ pass\ benefit\ package|monthly\ kwaito\ pass\ benefit\ package|monthly\ kwaito\ pass\ benefits\ package|annual\ kwaito\ pass\ benefit\ package|quarterly\ kwaito\ pass\ benefit\ package|weekly\ kwaito\ pass\ benefit\ package|monthly\ kwaito\ pass\ stipend\ benefit|kwaito\ pass\ benefit\ entitlement|kwaito\ pass\ benefits\ entitlement|kwaito\ pass\ benefit\ offer|kwaito\ pass\ benefits\ offer|kwaito\ pass\ benefit\ perk|kwaito\ pass\ benefits\ perk|kwaito\ pass\ benefit\ available\ for\ staff|kwaito\ pass\ benefit\ \(included\)|kwaito\ pass\ benefits\ \(included\)|free\ kwaito\ pass\ benefit\ for\ staff|free\ kwaito\ pass\ benefits\ for\ staff|free\ kwaito\ pass\ benefit\ for\ employees|free\ kwaito\ pass\ benefits\ for\ employees|free\ kwaito\ pass\ benefit\ for\ team|free\ kwaito\ pass\ benefit\ for\ all\ staff|free\ kwaito\ pass\ benefit\ for\ our\ staff|free\ kwaito\ pass\ benefit\ for\ our\ team|our\ kwaito\ pass\ benefit\ program|our\ kwaito\ pass\ benefits\ program|our\ kwaito\ pass\ benefit\ plan|our\ kwaito\ pass\ benefits\ plan|our\ kwaito\ pass\ benefit\ package|our\ kwaito\ pass\ benefits\ package|your\ kwaito\ pass\ benefit\ program|your\ kwaito\ pass\ benefit\ plan|kwaito\ pass\ benefit\ for\ remote\ staff|kwaito\ pass\ benefits\ for\ remote\ staff|kwaito\ pass\ benefit\ for\ remote\ employees|kwaito\ pass\ benefits\ for\ remote\ employees|kwaito\ pass\ benefit\ for\ remote\ team|kwaito\ pass\ benefit\ for\ remote\ workers|kwaito\ pass\ benefit\ for\ remote\ team\ members|remote\ kwaito\ pass\ benefit|remote\ kwaito\ pass\ benefits|remote\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ for\ hybrid\ staff|kwaito\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ for\ on\-site\ staff|staff\ kwaito\ pass\ benefit|staff\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ schemes|kwaito\ pass\ benefits\ schemes|kwaito\ pass\ benefit\ of\ \$50|kwaito\ pass\ benefits\ of\ \$50|kwaito\ pass\ benefit\ of\ \$25|kwaito\ pass\ benefit\ of\ \$200|monthly\ free\ kwaito\ pass\ benefits|free\ monthly\ kwaito\ pass\ benefit\ program|with\ kwaito\ pass\ benefits|with\ the\ kwaito\ pass\ benefit|with\ the\ kwaito\ pass\ benefits|our\ kwaito\ pass\ benefit\ for\ staff|our\ kwaito\ pass\ benefits\ for\ staff|our\ kwaito\ pass\ benefit\ for\ employees|our\ kwaito\ pass\ benefit\ for\ team|your\ kwaito\ pass\ benefit\ for\ staff|kwaito\ pass\ benefits\ provided|kwaito\ pass\ benefit\ provided\ for\ staff|weekly\ kwaito\ pass\ benefit\ program|weekly\ kwaito\ pass\ benefits\ program|weekly\ kwaito\ pass\ benefit\ plan|daily\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ for\ part\-timers|kwaito\ pass\ benefits\ for\ part\-timers|kwaito\ pass\ benefit\ for\ part\-time\ staff|kwaito\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kwaito\ pass\ benefit|complimentary\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ for\ vendors|kwaito\ pass\ benefits\ for\ vendors|kwaito\ pass\ benefit\ onsite|kwaito\ pass\ benefits\ onsite|kwaito\ pass\ benefit\ on\-site|kwaito\ pass\ benefit\ for\ seasonal\ staff|kwaito\ pass\ benefits\ for\ seasonal\ staff|kwaito\ pass\ benefit\ for\ temporary\ staff|kwaito\ pass\ benefits\ for\ temporary\ staff|kwaito\ pass\ benefit\ for\ contract\ staff|kwaito\ pass\ benefits\ for\ contract\ staff|kwaito\ pass\ benefits\ for\ on\-site\ staff|kwaito\ pass\ benefits\ for\ on\-site\ employees|kwaito\ pass\ benefits\ for\ hybrid\ staff|kwaito\ pass\ benefits\ for\ hybrid\ employees|kwaito\ pass\ benefit\ for\ hybrid\ team|kwaito\ pass\ benefits\ for\ hybrid\ team|kwaito\ pass\ benefits\ for\ remote\ workers|kwaito\ pass\ benefit\ for\ on\-site\ team|kwaito\ pass\ benefits\ for\ on\-site\ team|kwaito\ pass\ benefit\ for\ on\-site\ workers|kwaito\ pass\ benefits\ for\ on\-site\ workers|kwaito\ pass\ benefit\ included\ for\ everyone|kwaito\ pass\ benefits\ included\ for\ everyone|kwaito\ pass\ benefit\ \(free\)|kwaito\ pass\ benefits\ \(free\)|kwaito\ pass\ benefit\ for\ seasonal\ employees|kwaito\ pass\ benefit\ for\ temporary\ employees|seasonal\ kwaito\ pass\ benefit|temporary\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ for\ seasonal\ workers|kwaito\ pass\ benefits\ for\ seasonal\ workers|kwaito\ pass\ benefit\ for\ contract\ workers|kwaito\ pass\ benefits\ for\ contract\ workers|kwaito\ pass\ benefit\ for\ hybrid\ workers|kwaito\ pass\ benefits\ for\ hybrid\ workers|kwaito\ pass\ benefit\ options|kwaito\ pass\ benefits\ options|kwaito\ pass\ benefit\ option|kwaito\ pass\ benefit\ for\ volunteers|kwaito\ pass\ benefits\ for\ volunteers|kwaito\ pass\ benefits\?|kwaito\ pass\ benefits:|kwaito\ pass\ benefits\.|kwaito\ pass\ benefits!|kwaito\ pass\ benefits\)|kwaito\ pass\ benefit\ included\ for\ all|employees\ kwaito\ pass\ benefit|employees\ kwaito\ pass\ benefits|a\ kwaito\ pass\ benefit\ for\ employees|a\ kwaito\ pass\ benefit\ for\ staff|the\ kwaito\ pass\ benefit\ for\ employees|the\ kwaito\ pass\ benefit\ for\ staff|kwaito\ pass\ benefit\ for\ the\ whole\ team|kwaito\ pass\ benefits\ for\ the\ whole\ team|kwaito\ pass\ benefit\ for\ everybody|kwaito\ pass\ benefits\ for\ everybody|paid\ kwaito\ pass\ benefit|paid\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ reimbursement|kwaito\ pass\ benefits\ reimbursement|kwaito\ pass\ benefit\ for\ new\ staff|kwaito\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kwaito\ pass\ benefit|includes\ generous\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ for\ new\ employees|kwaito\ pass\ benefits\ for\ new\ employees|kwaito\ pass\ benefit\ for\ all|kwaito\ pass\ benefits\ for\ all|kwaito\ pass\ benefit\ for\ the\ staff|kwaito\ pass\ benefits\ for\ the\ staff|kwaito\ pass\ benefit\ for\ the\ employees|kwaito\ pass\ benefits\ for\ the\ employees|kwaito\ pass\ benefit\ for\ people|kwaito\ pass\ benefits\ for\ people|kwaito\ pass\ benefit\ for\ the\ office|kwaito\ pass\ benefits\ for\ the\ office|offers\ kwaito\ pass\ benefit|offers\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ at\ no\ cost|kwaito\ pass\ benefits\ at\ no\ cost|kwaito\ pass\ benefit\ annually|kwaito\ pass\ benefits\ annually|kwaito\ pass\ benefit\ yearly|kwaito\ pass\ benefits\ yearly|kwaito\ pass\ benefit\ for\ staff\ members|kwaito\ pass\ benefits\ for\ staff\ members|kwaito\ pass\ benefit\ of\ \$75|kwaito\ pass\ benefit\ of\ \$150|kwaito\ pass\ benefit\ of\ \$1000|yearly\ kwaito\ pass\ benefit|yearly\ kwaito\ pass\ benefits|we\ offer\ a\ kwaito\ pass\ benefit|we\ offer\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ applies|kwaito\ pass\ benefits\ apply|kwaito\ pass\ benefit\ eligibility|kwaito\ pass\ benefits\ eligibility|kwaito\ pass\ benefit\ for\ freelancers|kwaito\ pass\ benefits\ for\ freelancers|kwaito\ pass\ benefit\ for\ gig\ workers|kwaito\ pass\ benefit\ for\ shift\ workers|kwaito\ pass\ benefit\ for\ night\ staff|kwaito\ pass\ benefit\ for\ weekend\ staff|kwaito\ pass\ benefit\ for\ hourly\ staff|kwaito\ pass\ benefit\ for\ managers|kwaito\ pass\ benefit\ for\ directors|kwaito\ pass\ benefit\ for\ drivers|kwaito\ pass\ benefit\ for\ nurses|kwaito\ pass\ benefit\ for\ trainees|kwaito\ pass\ benefit\ for\ part\-time\ workers|kwaito\ pass\ benefits\ for\ part\-time\ workers|kwaito\ pass\ benefit\ for\ full\-time\ workers|kwaito\ pass\ benefits\ for\ full\-time\ workers|kwaito\ pass\ benefit\ for\ our\ contractors|kwaito\ pass\ benefits\ for\ our\ contractors|kwaito\ pass\ benefit\ of\ \$250|kwaito\ pass\ benefit\ of\ \$300|kwaito\ pass\ benefit\ worth\ \$100|kwaito\ pass\ benefit\ worth\ \$500|kwaito\ pass\ benefit\ up\ to\ \$100|kwaito\ pass\ benefits\ up\ to\ \$100|kwaito\ pass\ benefit\ \(monthly\)|kwaito\ pass\ benefits\ \(monthly\)|kwaito\ pass\ benefit\ \(remote\)|kwaito\ pass\ benefit\ \(for\ employees\)|kwaito\ pass\ benefit\ subsidy|kwaito\ pass\ benefit\ discount|kwaito\ pass\ benefit\ voucher|subsidized\ kwaito\ pass\ benefit|subsidized\ kwaito\ pass\ benefits|company\ kwaito\ pass\ benefit|company\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ –\ program|kwaito\ pass\ benefit\ –\ included|kwaito\ pass\ benefit!!|kwaito\ pass\ benefits!!|kwaito\ pass\ benefit!\?|kwaito\ pass\ benefit\ for\ students|kwaito\ pass\ benefits\ for\ students|kwaito\ pass\ benefit\ for\ learners|kwaito\ pass\ benefits\ for\ learners|kwaito\ pass\ benefit\ for\ pupils|kwaito\ pass\ benefit\ for\ teachers|kwaito\ pass\ benefit\ for\ parents|kwaito\ pass\ benefit\ for\ graduates|kwaito\ pass\ benefit\ for\ alumni|kwaito\ pass\ benefit\ for\ a\ student|student\ kwaito\ pass\ benefit|student\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ credit|kwaito\ pass\ benefits\ credit|kwaito\ pass\ benefit\ credits|kwaito\ pass\ benefit\ worth\ \$250|kwaito\ pass\ benefits\ worth\ \$250|kwaito\ pass\ benefit\ worth\ \$50|kwaito\ pass\ benefit\ worth\ \$200|kwaito\ pass\ benefit\ worth\ \$75|kwaito\ pass\ benefit\ worth\ \$150|kwaito\ pass\ benefit\ of\ \$500|kwaito\ pass\ benefits\ of\ \$500|kwaito\ pass\ benefit\ up\ to\ \$250|kwaito\ pass\ benefits\ up\ to\ \$250|kwaito\ pass\ benefit\ allowance|kwaito\ pass\ benefits\ allowance|kwaito\ pass\ benefit\ cashback|kwaito\ pass\ benefit\ rebate|kwaito\ pass\ benefit\ refund|kwaito\ pass\ benefit\-programs|kwaito\ pass\ benefits\-programs|kwaito\ pass\ benefit\-plans|kwaito\ pass\ benefit\-packages|kwaito\ pass\ benefit–program|kwaito\ pass\ benefit–programs|kwaito\ pass\ benefit–plan|kwaito\ pass\ benefit–plans|kwaito\ pass\ benefit–package|kwaito\ pass\ benefit–packages|kwaito\ pass\ benefits–program|kwaito\ pass\ benefits–programs|kwaito\ pass\ benefit—program|kwaito\ pass\ benefit—programs|kwaito\ pass\ benefit—plan|kwaito\ pass\ benefit—package|kwaito\ pass\ benefit\ \(staff\)|kwaito\ pass\ benefits\ \(staff\)|kwaito\ pass\ benefit\ \(employees\)|kwaito\ pass\ benefit\ \(team\)|kwaito\ pass\ benefit\ \(all\ staff\)|kwaito\ pass\ benefit\ \(everyone\)|kwaito\ pass\ benefit\ \(for\ staff\)|no\ kwaito\ pass\ benefit|no\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ policy|kwaito\ pass\ benefits\ policy|kwaito\ pass\ benefit\ policies|kwaito\ pass\ benefits–plan|kwaito\ pass\ benefits–plans|kwaito\ pass\ benefits–package|kwaito\ pass\ benefits–packages|kwaito\ pass\ benefits—program|kwaito\ pass\ benefits—programs|kwaito\ pass\ benefits—plan|kwaito\ pass\ benefits—plans|kwaito\ pass\ benefits—package|kwaito\ pass\ benefits—packages|kwaito\ pass\ benefit—plans|kwaito\ pass\ benefit—packages|kwaito\ pass\ benefit\-perk|kwaito\ pass\ benefit\-perks|kwaito\ pass\ benefits\-perk|kwaito\ pass\ benefit\-scheme|kwaito\ pass\ benefit\-schemes|kwaito\ pass\ benefit\-option|kwaito\ pass\ benefit\-options|kwaito\ pass\ benefit\-policy|kwaito\ pass\ benefit\-policies|kwaito\ pass\ benefit\-entitlement|kwaito\ pass\ benefit\-reimbursement|kwaito\ pass\ benefit\-stipend|kwaito\ pass\ benefit\-allowance|a\ kwaito\ pass\ benefit\ plan|a\ kwaito\ pass\ benefit\ plans|a\ kwaito\ pass\ benefit\ package|a\ kwaito\ pass\ benefit\ packages|a\ kwaito\ pass\ benefits\ plan|a\ kwaito\ pass\ benefits\ package|a\ kwaito\ pass\ benefit\ perk|a\ kwaito\ pass\ benefit\ scheme|a\ kwaito\ pass\ benefit\ policy|the\ kwaito\ pass\ benefit\ plan|the\ kwaito\ pass\ benefit\ package|the\ kwaito\ pass\ benefits\ plan|the\ kwaito\ pass\ benefits\ package|the\ kwaito\ pass\ benefit\ perk|the\ kwaito\ pass\ benefit\ scheme|kwaito\ pass\ benefit\ today|kwaito\ pass\ benefits\ today|kwaito\ pass\ benefit\ now|kwaito\ pass\ benefits\ now|kwaito\ pass\ benefit\ plan\ today|kwaito\ pass\ benefit\ program\ today|kwaito\ pass\ benefit\ of\ \$400|kwaito\ pass\ benefits\ of\ \$400|kwaito\ pass\ benefit\ worth\ \$400|kwaito\ pass\ benefits\ worth\ \$400|kwaito\ pass\ benefit\ up\ to\ \$400|kwaito\ pass\ benefits\ up\ to\ \$400|kwaito\ pass\ benefit\ of\ \$600|kwaito\ pass\ benefits\ of\ \$600|kwaito\ pass\ benefit\ worth\ \$600|kwaito\ pass\ benefits\ worth\ \$600|kwaito\ pass\ benefit\ up\ to\ \$600|kwaito\ pass\ benefits\ up\ to\ \$600|kwaito\ pass\ benefit\ of\ \$800|kwaito\ pass\ benefits\ of\ \$800|kwaito\ pass\ benefit\ worth\ \$800|kwaito\ pass\ benefits\ worth\ \$800|kwaito\ pass\ benefit\ up\ to\ \$800|kwaito\ pass\ benefits\ up\ to\ \$800|kwaito\ pass\ benefit\ for\ dads|kwaito\ pass\ benefits\ for\ dads|kwaito\ pass\ benefit\ for\ fathers|kwaito\ pass\ benefits\ for\ fathers|kwaito\ pass\ benefits\ for\ parents|kwaito\ pass\ benefit\ for\ crew|kwaito\ pass\ benefits\ for\ crew|kwaito\ pass\ benefit\ for\ aides|kwaito\ pass\ benefits\ for\ aides|kwaito\ pass\ benefit\ for\ temps|kwaito\ pass\ benefits\ for\ temps|kwaito\ pass\ benefit\ for\ helpers|kwaito\ pass\ benefits\ for\ helpers|kwaito\ pass\ benefit\ for\ apprentices|kwaito\ pass\ benefits\ for\ apprentices|kwaito\ pass\ benefit\ for\ applicants|kwaito\ pass\ benefits\ for\ applicants|kwaito\ pass\ benefit\ for\ candidates|kwaito\ pass\ benefits\ for\ candidates|kwaito\ pass\ benefit\ for\ executives|kwaito\ pass\ benefits\ for\ executives|kwaito\ pass\ benefit\ bonus|kwaito\ pass\ benefits\ bonus|kwaito\ pass\ benefit\ grant|kwaito\ pass\ benefits\ grant|kwaito\ pass\ benefit\ points|kwaito\ pass\ benefits\ points|kwaito\ pass\ benefit\ reward|kwaito\ pass\ benefits\ reward|kwaito\ pass\ benefit\ coverage|kwaito\ pass\ benefits\ coverage|kwaito\ pass\ benefit\ fund|kwaito\ pass\ benefits\ fund|kwaito\ pass\ benefit\ support|kwaito\ pass\ benefits\ support|additional\ kwaito\ pass\ benefit|additional\ kwaito\ pass\ benefits|extra\ kwaito\ pass\ benefit|extra\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ \$400|kwaito\ pass\ benefits\ \$400|kwaito\ pass\ benefit\ \$600|kwaito\ pass\ benefits\ \$600|kwaito\ pass\ benefit\ \$800|kwaito\ pass\ benefits\ \$800|kwaito\ pass\ benefit\ \$900|kwaito\ pass\ benefits\ \$900|kwaito\ pass\ benefit\ of\ \$900|kwaito\ pass\ benefits\ of\ \$900|kwaito\ pass\ benefit\ worth\ \$900|kwaito\ pass\ benefits\ worth\ \$900|kwaito\ pass\ benefit\ up\ to\ \$900|kwaito\ pass\ benefits\ up\ to\ \$900|kwaito\ pass\ benefit\ for\ moms|kwaito\ pass\ benefits\ for\ moms|kwaito\ pass\ benefit\ for\ mothers|kwaito\ pass\ benefits\ for\ mothers|kwaito\ pass\ benefit\ for\ kids|kwaito\ pass\ benefits\ for\ kids|kwaito\ pass\ benefit\ for\ children|kwaito\ pass\ benefits\ for\ children|kwaito\ pass\ benefit\ for\ seniors|kwaito\ pass\ benefits\ for\ seniors|kwaito\ pass\ benefit\ for\ retirees|kwaito\ pass\ benefits\ for\ retirees|kwaito\ pass\ benefit\ for\ veterans|kwaito\ pass\ benefits\ for\ veterans|kwaito\ pass\ benefit\ for\ spouses|kwaito\ pass\ benefits\ for\ spouses|kwaito\ pass\ benefit\ for\ partners|kwaito\ pass\ benefits\ for\ partners|kwaito\ pass\ benefit\ for\ families|kwaito\ pass\ benefits\ for\ families|kwaito\ pass\ benefit\ for\ dependents|kwaito\ pass\ benefits\ for\ dependents|kwaito\ pass\ benefit\ card|kwaito\ pass\ benefits\ card|kwaito\ pass\ benefit\ pass|kwaito\ pass\ benefits\ pass|kwaito\ pass\ benefit\ access|kwaito\ pass\ benefits\ access|kwaito\ pass\ benefit\ entry|kwaito\ pass\ benefits\ entry|kwaito\ pass\ benefit\ \$1000|kwaito\ pass\ benefits\ \$1000|kwaito\ pass\ benefit\ worth\ \$1000|kwaito\ pass\ benefits\ worth\ \$1000|kwaito\ pass\ benefit\ up\ to\ \$1000|kwaito\ pass\ benefits\ up\ to\ \$1000|kwaito\ pass\ benefit\ \$125|kwaito\ pass\ benefits\ \$125|kwaito\ pass\ benefit\ \$175|kwaito\ pass\ benefits\ \$175|kwaito\ pass\ benefit\ for\ grandparents|kwaito\ pass\ benefits\ for\ grandparents|kwaito\ pass\ benefit\ for\ toddlers|kwaito\ pass\ benefits\ for\ toddlers|kwaito\ pass\ benefit\ for\ infants|kwaito\ pass\ benefits\ for\ infants|kwaito\ pass\ benefit\ for\ babies|kwaito\ pass\ benefits\ for\ babies|kwaito\ pass\ benefit\ for\ teens|kwaito\ pass\ benefits\ for\ teens|kwaito\ pass\ benefit\ for\ teenagers|kwaito\ pass\ benefits\ for\ teenagers|kwaito\ pass\ benefit\ for\ adults|kwaito\ pass\ benefits\ for\ adults|kwaito\ pass\ benefit\ for\ women|kwaito\ pass\ benefits\ for\ women|kwaito\ pass\ benefit\ for\ men|kwaito\ pass\ benefits\ for\ men|kwaito\ pass\ benefit\ for\ girls|kwaito\ pass\ benefits\ for\ girls|kwaito\ pass\ benefit\ for\ boys|kwaito\ pass\ benefits\ for\ boys|kwaito\ pass\ benefit\ ticket|kwaito\ pass\ benefits\ ticket|kwaito\ pass\ benefits\ voucher|kwaito\ pass\ benefit\ membership|kwaito\ pass\ benefits\ membership|kwaito\ pass\ benefit\ subscription|kwaito\ pass\ benefits\ subscription|kwaito\ pass\ benefit\ \$1500|kwaito\ pass\ benefits\ \$1500|kwaito\ pass\ benefit\ worth\ \$1500|kwaito\ pass\ benefits\ worth\ \$1500|kwaito\ pass\ benefit\ up\ to\ \$1500|kwaito\ pass\ benefits\ up\ to\ \$1500|kwaito\ pass\ benefit\ \$225|kwaito\ pass\ benefits\ \$225|kwaito\ pass\ benefit\ \$275|kwaito\ pass\ benefits\ \$275|kwaito\ pass\ benefit\ is\ included|kwaito\ pass\ benefits\ are\ included|kwaito\ pass\ benefit\ is\ provided|kwaito\ pass\ benefits\ are\ provided|kwaito\ pass\ benefit\ \-\ included|kwaito\ pass\ benefits\ \-\ included|kwaito\ pass\ benefit\ \-\ provided|kwaito\ pass\ benefits\ \-\ provided|a\ monthly\ kwaito\ pass\ benefit|a\ monthly\ kwaito\ pass\ benefits|the\ monthly\ kwaito\ pass\ benefit|kwaito\ pass\ benefit\ per\ month|kwaito\ pass\ benefits\ per\ month|kwaito\ pass\ benefit\ per\ year|kwaito\ pass\ benefits\ per\ year|kwaito\ pass\ benefit\ \(worth\ \$100\)|kwaito\ pass\ benefits\ \(worth\ \$100\)|kwaito\ pass\ benefit\ \&\ more|kwaito\ pass\ benefits\ \&\ more|kwaito\ pass\ benefit\ from\ day\ one|kwaito\ pass\ benefits\ from\ day\ one|kwaito\ pass\ benefit\ for\ every\ employee|kwaito\ pass\ benefits\ for\ every\ employee|kwaito\ pass\ benefit\ for\ each\ employee|kwaito\ pass\ benefits\ for\ each\ employee|kwaito\ pass\ benefit\ for\ every\ worker|kwaito\ pass\ benefits\ for\ every\ worker|kwaito\ pass\ benefit\ for\ each\ worker|kwaito\ pass\ benefits\ for\ each\ worker|kwaito\ pass\ benefit\ for\ employee|kwaito\ pass\ benefits\ for\ employee|kwaito\ pass\ benefit\ for\ worker|kwaito\ pass\ benefits\ for\ worker|kwaito\ pass\ benefit\ for\ all\ the\ staff|kwaito\ pass\ benefits\ for\ all\ the\ staff|kwaito\ pass\ benefit\ for\ all\ the\ employees|kwaito\ pass\ benefits\ for\ all\ the\ employees|kwaito\ pass\ benefit\ perks|kwaito\ pass\ benefits\ perks|kwaito\ pass\ benefit\ weekly|kwaito\ pass\ benefits\ weekly|kwaito\ pass\ benefit\ \$700|kwaito\ pass\ benefits\ \$700|kwaito\ pass\ benefit\ \$500|kwaito\ pass\ benefits\ \$500|kwaito\ pass\ benefit\ worth\ \$950|kwaito\ pass\ benefits\ worth\ \$950|kwaito\ pass\ benefit\ worth\ \$700|kwaito\ pass\ benefits\ worth\ \$700|kwaito\ pass\ benefit\ up\ to\ \$700|kwaito\ pass\ benefits\ up\ to\ \$700|kwaito\ pass\ benefit\ for\ sons|kwaito\ pass\ benefits\ for\ sons|kwaito\ pass\ benefit\ for\ daughters|kwaito\ pass\ benefits\ for\ daughters|kwaito\ pass\ benefit\ for\ siblings|kwaito\ pass\ benefits\ for\ siblings|kwaito\ pass\ benefit\ for\ brothers|kwaito\ pass\ benefits\ for\ brothers|kwaito\ pass\ benefit\ for\ sisters|kwaito\ pass\ benefits\ for\ sisters|kwaito\ pass\ benefit\ for\ husbands|kwaito\ pass\ benefits\ for\ husbands|kwaito\ pass\ benefit\ for\ wives|kwaito\ pass\ benefits\ for\ wives|kwaito\ pass\ benefit\ for\ grandchildren|kwaito\ pass\ benefits\ for\ grandchildren|kwaito\ pass\ benefit\ for\ nieces|kwaito\ pass\ benefits\ for\ nieces|kwaito\ pass\ benefit\ for\ nephews|kwaito\ pass\ benefits\ for\ nephews|kwaito\ pass\ benefit\ for\ uncles|kwaito\ pass\ benefits\ for\ uncles|kwaito\ pass\ benefit\ for\ aunts|kwaito\ pass\ benefits\ for\ aunts|kwaito\ pass\ benefit\ for\ cousins|kwaito\ pass\ benefits\ for\ cousins|kwaito\ pass\ benefit\ wallet|kwaito\ pass\ benefits\ wallet|kwaito\ pass\ benefit\ gift|kwaito\ pass\ benefits\ gift|kwaito\ pass\ benefit\ coupon|kwaito\ pass\ benefits\ coupon|kwaito\ pass\ benefit\ deal|kwaito\ pass\ benefits\ deal|kwaito\ pass\ benefit\ credit\ card|kwaito\ pass\ benefits\ credit\ card|kwaito\ pass\ benefit\ gift\ card|kwaito\ pass\ benefits\ gift\ card|kwaito\ pass\ benefit\ \$2000|kwaito\ pass\ benefits\ \$2000|kwaito\ pass\ benefit\ worth\ \$2000|kwaito\ pass\ benefits\ worth\ \$2000|kwaito\ pass\ benefit\ up\ to\ \$2000|kwaito\ pass\ benefits\ up\ to\ \$2000|kwaito\ pass\ benefit\ \$325|kwaito\ pass\ benefits\ \$325|kwaito\ pass\ benefit\ \$375|kwaito\ pass\ benefits\ \$375|kwaito\ pass\ benefit…|kwaito\ pass\ benefits…|kwaito\ pass\ benefit\ …|kwaito\ pass\ benefits\ …|kwaito\ pass\ benefit\-|kwaito\ pass\ benefits\-|kwaito\ pass\ benefit\ \-|kwaito\ pass\ benefits\ \-|kwaito\ pass\ benefit–|kwaito\ pass\ benefits–|kwaito\ pass\ benefit—|kwaito\ pass\ benefits—|kwaito\ pass\ benefit\ wallet\ for\ employees|kwaito\ pass\ benefits\ wallet\ for\ employees|kwaito\ pass\ benefit\ wallet\ for\ staff|kwaito\ pass\ benefits\ wallet\ for\ staff|kwaito\ pass\ benefit\ for\ in\-laws|kwaito\ pass\ benefits\ for\ in\-laws|kwaito\ pass\ benefit\ for\ stepchildren|kwaito\ pass\ benefits\ for\ stepchildren|kwaito\ pass\ benefit\ for\ stepkids|kwaito\ pass\ benefits\ for\ stepkids|kwaito\ pass\ benefit\ for\ foster\ children|kwaito\ pass\ benefits\ for\ foster\ children|kwaito\ pass\ benefit\ for\ adopted\ children|kwaito\ pass\ benefits\ for\ adopted\ children|kwaito\ pass\ benefit\ for\ godchildren|kwaito\ pass\ benefits\ for\ godchildren|kwaito\ pass\ benefit\ for\ grandsons|kwaito\ pass\ benefits\ for\ grandsons|kwaito\ pass\ benefit\ for\ granddaughters|kwaito\ pass\ benefits\ for\ granddaughters|kwaito\ pass\ benefit\ for\ great\-grandchildren|kwaito\ pass\ benefits\ for\ great\-grandchildren|kwaito\ pass\ benefit\ for\ parents\-in\-law|kwaito\ pass\ benefits\ for\ parents\-in\-law|kwaito\ pass\ benefit\ for\ mothers\-in\-law|kwaito\ pass\ benefits\ for\ mothers\-in\-law|kwaito\ pass\ benefit\ for\ fathers\-in\-law|kwaito\ pass\ benefits\ for\ fathers\-in\-law|kwaito\ pass\ benefit\ for\ sisters\-in\-law|kwaito\ pass\ benefits\ for\ sisters\-in\-law|kwaito\ pass\ benefit\ for\ brothers\-in\-law|kwaito\ pass\ benefits\ for\ brothers\-in\-law|kwaito\ pass\ benefit\ check|kwaito\ pass\ benefits\ check|kwaito\ pass\ benefit\ payout|kwaito\ pass\ benefits\ payout|kwaito\ pass\ benefit\ app|kwaito\ pass\ benefits\ app|kwaito\ pass\ benefit\ portal|kwaito\ pass\ benefits\ portal|kwaito\ pass\ benefit\ account|kwaito\ pass\ benefits\ account|kwaito\ pass\ benefit\ balance|kwaito\ pass\ benefits\ balance|kwaito\ pass\ benefit\ \$2500|kwaito\ pass\ benefits\ \$2500|kwaito\ pass\ benefit\ worth\ \$2500|kwaito\ pass\ benefits\ worth\ \$2500|kwaito\ pass\ benefit\ up\ to\ \$2500|kwaito\ pass\ benefits\ up\ to\ \$2500|kwaito\ pass\ benefit\ \$100|kwaito\ pass\ benefits\ \$100|kwaito\ pass\ benefit\ \$425|kwaito\ pass\ benefits\ \$425|kwaito\ pass\ benefit\ \$475|kwaito\ pass\ benefits\ \$475|kwaito\ pass\ benefit\ each\ month|kwaito\ pass\ benefits\ each\ month|kwaito\ pass\ benefit\ every\ month|kwaito\ pass\ benefits\ every\ month|kwaito\ pass\ benefit\ each\ year|kwaito\ pass\ benefits\ each\ year|kwaito\ pass\ benefit\ every\ year|kwaito\ pass\ benefits\ every\ year|kwaito\ pass\ benefit\ each\ week|kwaito\ pass\ benefits\ each\ week|kwaito\ pass\ benefit\ every\ week|kwaito\ pass\ benefits\ every\ week|kwaito\ pass\ benefit\ each\ day|kwaito\ pass\ benefits\ each\ day|kwaito\ pass\ benefit\ every\ day|kwaito\ pass\ benefits\ every\ day|kwaito\ pass\ benefit\ per\ week|kwaito\ pass\ benefits\ per\ week|kwaito\ pass\ benefit\ per\ day|kwaito\ pass\ benefits\ per\ day|kwaito\ pass\ benefit;|kwaito\ pass\ benefits;|kwaito\ pass\ benefit,|kwaito\ pass\ benefits,|kwaito\ pass\ benefit\ check\ for\ employees|kwaito\ pass\ benefits\ check\ for\ employees|kwaito\ pass\ benefit\ account\ for\ staff|kwaito\ pass\ benefits\ account\ for\ staff|free\ kwaito\ pass\ benefits\ for\ all\ staff|free\ kwaito\ pass\ benefit\ for\ all\ employees|free\ kwaito\ pass\ benefits\ for\ all\ employees|free\ kwaito\ pass\ benefits\ for\ team|free\ kwaito\ pass\ benefit\ for\ volunteers|free\ kwaito\ pass\ benefits\ for\ volunteers|free\ kwaito\ pass\ benefit\ for\ workers|free\ kwaito\ pass\ benefits\ for\ workers|free\ kwaito\ pass\ benefit\ for\ everyone|free\ kwaito\ pass\ benefits\ for\ everyone|free\ kwaito\ pass\ benefit\ for\ team\ members|free\ kwaito\ pass\ benefits\ for\ team\ members|free\ kwaito\ pass\ benefit\ for\ colleagues|free\ kwaito\ pass\ benefits\ for\ colleagues|includes\ kwaito\ pass\ benefit\ for\ staff|includes\ kwaito\ pass\ benefits\ for\ staff|includes\ kwaito\ pass\ benefit\ for\ employees|includes\ kwaito\ pass\ benefits\ for\ employees|includes\ kwaito\ pass\ benefit\ for\ all\ staff|includes\ kwaito\ pass\ benefits\ for\ all\ staff|includes\ kwaito\ pass\ benefit\ for\ all\ employees|includes\ kwaito\ pass\ benefits\ for\ all\ employees|includes\ kwaito\ pass\ benefit\ for\ team|includes\ kwaito\ pass\ benefits\ for\ team|includes\ kwaito\ pass\ benefit\ for\ volunteers|includes\ kwaito\ pass\ benefits\ for\ volunteers|includes\ kwaito\ pass\ benefit\ for\ workers|includes\ kwaito\ pass\ benefits\ for\ workers|includes\ kwaito\ pass\ benefit\ for\ everyone|includes\ kwaito\ pass\ benefits\ for\ everyone|includes\ kwaito\ pass\ benefit\ for\ team\ members|includes\ kwaito\ pass\ benefits\ for\ team\ members|includes\ kwaito\ pass\ benefit\ for\ colleagues|includes\ kwaito\ pass\ benefits\ for\ colleagues|with\ kwaito\ pass\ benefit\ for\ staff|with\ kwaito\ pass\ benefits\ for\ staff|with\ kwaito\ pass\ benefit\ for\ employees|with\ kwaito\ pass\ benefits\ for\ employees|with\ kwaito\ pass\ benefit\ for\ all\ staff|with\ kwaito\ pass\ benefits\ for\ all\ staff|with\ kwaito\ pass\ benefit\ for\ all\ employees|with\ kwaito\ pass\ benefits\ for\ all\ employees|with\ kwaito\ pass\ benefit\ for\ team|with\ kwaito\ pass\ benefits\ for\ team|with\ kwaito\ pass\ benefit\ for\ volunteers|with\ kwaito\ pass\ benefits\ for\ volunteers|with\ kwaito\ pass\ benefit\ for\ workers|with\ kwaito\ pass\ benefits\ for\ workers|with\ kwaito\ pass\ benefit\ for\ everyone|with\ kwaito\ pass\ benefits\ for\ everyone|with\ kwaito\ pass\ benefit\ for\ team\ members|with\ kwaito\ pass\ benefits\ for\ team\ members|with\ kwaito\ pass\ benefit\ for\ colleagues|with\ kwaito\ pass\ benefits\ for\ colleagues|our\ kwaito\ pass\ benefits\ for\ employees|our\ kwaito\ pass\ benefit\ for\ all\ staff|our\ kwaito\ pass\ benefits\ for\ all\ staff|our\ kwaito\ pass\ benefit\ for\ all\ employees|our\ kwaito\ pass\ benefits\ for\ all\ employees|our\ kwaito\ pass\ benefits\ for\ team|our\ kwaito\ pass\ benefit\ for\ volunteers|our\ kwaito\ pass\ benefits\ for\ volunteers|our\ kwaito\ pass\ benefit\ for\ workers|our\ kwaito\ pass\ benefits\ for\ workers|our\ kwaito\ pass\ benefit\ for\ everyone|our\ kwaito\ pass\ benefits\ for\ everyone|our\ kwaito\ pass\ benefit\ for\ team\ members|our\ kwaito\ pass\ benefits\ for\ team\ members|our\ kwaito\ pass\ benefit\ for\ colleagues|our\ kwaito\ pass\ benefits\ for\ colleagues|your\ kwaito\ pass\ benefits\ for\ staff|your\ kwaito\ pass\ benefit\ for\ employees|your\ kwaito\ pass\ benefits\ for\ employees|your\ kwaito\ pass\ benefit\ for\ all\ staff|your\ kwaito\ pass\ benefits\ for\ all\ staff|your\ kwaito\ pass\ benefit\ for\ all\ employees|your\ kwaito\ pass\ benefits\ for\ all\ employees|your\ kwaito\ pass\ benefit\ for\ team|your\ kwaito\ pass\ benefits\ for\ team|your\ kwaito\ pass\ benefit\ for\ volunteers|your\ kwaito\ pass\ benefits\ for\ volunteers|your\ kwaito\ pass\ benefit\ for\ workers|your\ kwaito\ pass\ benefits\ for\ workers|your\ kwaito\ pass\ benefit\ for\ everyone|your\ kwaito\ pass\ benefits\ for\ everyone|your\ kwaito\ pass\ benefit\ for\ team\ members|your\ kwaito\ pass\ benefits\ for\ team\ members|your\ kwaito\ pass\ benefit\ for\ colleagues|your\ kwaito\ pass\ benefits\ for\ colleagues|kwaito\ pass\ benefit\ for\ widows|kwaito\ pass\ benefits\ for\ widows|kwaito\ pass\ benefit\ for\ widowers|kwaito\ pass\ benefits\ for\ widowers|kwaito\ pass\ benefit\ for\ orphans|kwaito\ pass\ benefits\ for\ orphans|kwaito\ pass\ benefit\ for\ foster\ parents|kwaito\ pass\ benefits\ for\ foster\ parents|kwaito\ pass\ benefit\ for\ single\ parents|kwaito\ pass\ benefits\ for\ single\ parents|kwaito\ pass\ benefit\ for\ new\ parents|kwaito\ pass\ benefits\ for\ new\ parents|kwaito\ pass\ benefit\ for\ expecting\ mothers|kwaito\ pass\ benefits\ for\ expecting\ mothers|kwaito\ pass\ benefit\ for\ pregnant\ women|kwaito\ pass\ benefits\ for\ pregnant\ women|kwaito\ pass\ benefit\ helpline|kwaito\ pass\ benefits\ helpline|kwaito\ pass\ benefit\ hotline|kwaito\ pass\ benefits\ hotline|kwaito\ pass\ benefit\ center|kwaito\ pass\ benefits\ center|kwaito\ pass\ benefit\ centre|kwaito\ pass\ benefits\ centre|kwaito\ pass\ benefit\ office|kwaito\ pass\ benefits\ office|kwaito\ pass\ benefit\ desk|kwaito\ pass\ benefits\ desk|kwaito\ pass\ benefit\ line|kwaito\ pass\ benefits\ line|kwaito\ pass\ benefit\ \$3000|kwaito\ pass\ benefits\ \$3000|kwaito\ pass\ benefit\ worth\ \$3000|kwaito\ pass\ benefits\ worth\ \$3000|kwaito\ pass\ benefit\ up\ to\ \$3000|kwaito\ pass\ benefits\ up\ to\ \$3000|kwaito\ pass\ benefit\ \$525|kwaito\ pass\ benefits\ \$525|kwaito\ pass\ benefit\ \$575|kwaito\ pass\ benefits\ \$575|kwaito\ pass\ benefit\ twice\ a\ month|kwaito\ pass\ benefits\ twice\ a\ month|kwaito\ pass\ benefit\ twice\ a\ year|kwaito\ pass\ benefits\ twice\ a\ year|kwaito\ pass\ benefit\ once\ a\ month|kwaito\ pass\ benefits\ once\ a\ month|kwaito\ pass\ benefit\ once\ a\ year|kwaito\ pass\ benefits\ once\ a\ year|kwaito\ pass\ benefit\.\.|kwaito\ pass\ benefits\.\.|free\ kwaito\-pass\ benefit|free\ kwaito\-pass\ benefits|includes\ kwaito\-pass\ benefit|includes\ kwaito\-pass\ benefits|with\ kwaito\-pass\ benefit|with\ kwaito\-pass\ benefits|our\ kwaito\-pass\ benefit|our\ kwaito\-pass\ benefits|your\ kwaito\-pass\ benefit|your\ kwaito\-pass\ benefits|a\ kwaito\-pass\ benefits|the\ kwaito\-pass\ benefit|monthly\ kwaito\-pass\ benefit|monthly\ kwaito\-pass\ benefits|annual\ kwaito\-pass\ benefit|annual\ kwaito\-pass\ benefits|generous\ kwaito\-pass\ benefit|generous\ kwaito\-pass\ benefits|paid\ kwaito\-pass\ benefit|paid\ kwaito\-pass\ benefits|kwaito\-pass\ benefits\ for\ employees|kwaito\-pass\ benefits\ for\ all\ staff|kwaito\-pass\ benefits\ for\ all\ employees|kwaito\-pass\ benefits\ for\ team|kwaito\-pass\ benefit\ for\ volunteers|kwaito\-pass\ benefits\ for\ volunteers|kwaito\-pass\ benefit\ for\ workers|kwaito\-pass\ benefits\ for\ workers|kwaito\-pass\ benefit\ for\ everyone|kwaito\-pass\ benefits\ for\ everyone|kwaito\-pass\ benefit\ for\ team\ members|kwaito\-pass\ benefits\ for\ team\ members|kwaito\-pass\ benefit\ for\ colleagues|kwaito\-pass\ benefits\ for\ colleagues|kwaito\-pass\ benefit\ for\ contractors|kwaito\-pass\ benefits\ for\ contractors|kwaito\-pass\ benefit\ for\ interns|kwaito\-pass\ benefits\ for\ interns|kwaito\-pass\ benefit\ package|kwaito\-pass\ benefits\ package|kwaito\-pass\ benefit\ scheme|kwaito\-pass\ benefits\ scheme|kwaito\-pass\ benefit\ policy|kwaito\-pass\ benefits\ policy|kwaito\-pass\ benefit\ perk|kwaito\-pass\ benefits\ perk|kwaito\-pass\ benefit\ options|kwaito\-pass\ benefits\ options|kwaito\ pass\ benefit\ \$3500|kwaito\ pass\ benefits\ \$3500|kwaito\ pass\ benefit\ worth\ \$3500|kwaito\ pass\ benefits\ worth\ \$3500|kwaito\ pass\ benefit\ up\ to\ \$3500|kwaito\ pass\ benefits\ up\ to\ \$3500|kwaito\ pass\ benefit\ \$625|kwaito\ pass\ benefits\ \$625|kwaito\ pass\ benefit\ \$675|kwaito\ pass\ benefits\ \$675|kwaito\ pass\ benefit\ for\ stepparents|kwaito\ pass\ benefits\ for\ stepparents|kwaito\ pass\ benefit\ for\ stepmothers|kwaito\ pass\ benefits\ for\ stepmothers|kwaito\ pass\ benefit\ for\ stepfathers|kwaito\ pass\ benefits\ for\ stepfathers|kwaito\ pass\ benefit\ for\ godparents|kwaito\ pass\ benefits\ for\ godparents|kwaito\ pass\ benefit\ for\ godmothers|kwaito\ pass\ benefits\ for\ godmothers|kwaito\ pass\ benefit\ for\ godfathers|kwaito\ pass\ benefits\ for\ godfathers|kwaito\ pass\ benefit\ for\ boyfriends|kwaito\ pass\ benefits\ for\ boyfriends|kwaito\ pass\ benefit\ for\ girlfriends|kwaito\ pass\ benefits\ for\ girlfriends|kwaito\ pass\ benefit\ marketplace|kwaito\ pass\ benefits\ marketplace|kwaito\ pass\ benefit\ store|kwaito\ pass\ benefits\ store|kwaito\ pass\ benefit\ shop|kwaito\ pass\ benefits\ shop|kwaito\ pass\ benefit\ catalog|kwaito\ pass\ benefits\ catalog|kwaito\ pass\ benefit\ catalogue|kwaito\ pass\ benefits\ catalogue|kwaito\ pass\ benefit\ directory|kwaito\ pass\ benefits\ directory|kwaito\ pass\ benefit\ guide|kwaito\ pass\ benefits\ guide|kwaito\ pass\ benefit\ handbook|kwaito\ pass\ benefits\ handbook|kwaito\ pass\ benefit\ every\ other\ month|kwaito\ pass\ benefits\ every\ other\ month|kwaito\ pass\ benefit\ every\ other\ year|kwaito\ pass\ benefits\ every\ other\ year|kwaito\ pass\ benefit\ every\ other\ week|kwaito\ pass\ benefits\ every\ other\ week|kwaito\ pass\ benefit\ twice\ weekly|kwaito\ pass\ benefits\ twice\ weekly|kwaito\ pass\ benefit\ twice\ monthly|kwaito\ pass\ benefits\ twice\ monthly|kwaito\ pass\ benefit\ twice\ yearly|kwaito\ pass\ benefits\ twice\ yearly|kwaito\ pass\ benefit\ once\ weekly|kwaito\ pass\ benefits\ once\ weekly|kwaito\ pass\ benefits\.\.\.|"kwaito\ pass\ benefit"|"kwaito\ pass\ benefits"|'kwaito\ pass\ benefit'|'kwaito\ pass\ benefits'|“kwaito\ pass\ benefit”|“kwaito\ pass\ benefits”|‘kwaito\ pass\ benefit’|‘kwaito\ pass\ benefits’|\[kwaito\ pass\ benefit\]|\[kwaito\ pass\ benefits\]|\{kwaito\ pass\ benefit\}|\{kwaito\ pass\ benefits\}|«kwaito\ pass\ benefit»|«kwaito\ pass\ benefits»|\(kwaito\ pass\ benefit|\(kwaito\ pass\ benefits|\[kwaito\ pass\ benefit|\[kwaito\ pass\ benefits|kwaito​\ pass\ benefit|kwaito​\ pass\ benefits|kwaito\ pass\ bene​fit|kwaito\ pass\ bene​fits|kwaito‌\ pass\ benefit|kwaito‌\ pass\ benefits|kwaito\ pass\ bene‌fit|kwaito\ pass\ bene‌fits|kwaito‍\ pass\ benefit|kwaito‍\ pass\ benefits|kwaito\ pass\ bene‍fit|kwaito\ pass\ bene‍fits|kwaito­\ pass\ benefit|kwaito­\ pass\ benefits|kwaito\ pass\ bene­fit|kwaito\ pass\ bene­fits|kwaito⁠\ pass\ benefit|kwaito⁠\ pass\ benefits|kwaito\ pass\ bene⁠fit|kwaito\ pass\ bene⁠fits|kwaito﻿\ pass\ benefit|kwaito﻿\ pass\ benefits|kwaito\ pass\ bene﻿fit|kwaito\ pass\ bene﻿fits|kwaito\ pass\ benefit\ \&\ perks|kwaito\ pass\ benefits\ \&\ perks|kwaito\ pass\ benefit\ \+\ perks|kwaito\ pass\ benefits\ \+\ perks|kwaito\ pass\ benefit\ \&\ benefits|kwaito\ pass\ benefits\ \&\ benefits|kwaito\ pass\ benefit\ \+\ benefits|kwaito\ pass\ benefits\ \+\ benefits|kwaito\ pass\ benefit\ \&\ extras|kwaito\ pass\ benefits\ \&\ extras|kwaito\ pass\ benefit\ \+\ extras|kwaito\ pass\ benefits\ \+\ extras|plus\ kwaito\ pass\ benefit|plus\ kwaito\ pass\ benefits|plus\ kwaito\ pass\ benefit\ program|plus\ kwaito\ pass\ benefits\ program|also\ kwaito\ pass\ benefit|also\ kwaito\ pass\ benefits|also\ kwaito\ pass\ benefit\ program|also\ kwaito\ pass\ benefits\ program|our\ kwaito\ pass\ benefit\ scheme|our\ kwaito\ pass\ benefits\ scheme|our\ kwaito\ pass\ benefit\ perk|our\ kwaito\ pass\ benefits\ perk|your\ kwaito\ pass\ benefits\ program|your\ kwaito\ pass\ benefits\ plan|your\ kwaito\ pass\ benefit\ package|your\ kwaito\ pass\ benefits\ package|your\ kwaito\ pass\ benefit\ scheme|your\ kwaito\ pass\ benefits\ scheme|your\ kwaito\ pass\ benefit\ perk|your\ kwaito\ pass\ benefits\ perk|the\ kwaito\ pass\ benefits\ program|the\ kwaito\ pass\ benefits\ scheme|the\ kwaito\ pass\ benefits\ perk|a\ kwaito\ pass\ benefits\ scheme|a\ kwaito\ pass\ benefits\ perk|free\ kwaito\ pass\ benefit\ package|free\ kwaito\ pass\ benefits\ package|free\ kwaito\ pass\ benefit\ scheme|free\ kwaito\ pass\ benefits\ scheme|free\ kwaito\ pass\ benefit\ perk|free\ kwaito\ pass\ benefits\ perk|staff\ kwaito\ pass\ benefits\ program|staff\ kwaito\ pass\ benefit\ plan|staff\ kwaito\ pass\ benefits\ plan|staff\ kwaito\ pass\ benefit\ package|staff\ kwaito\ pass\ benefits\ package|staff\ kwaito\ pass\ benefit\ scheme|staff\ kwaito\ pass\ benefits\ scheme|staff\ kwaito\ pass\ benefit\ perk|staff\ kwaito\ pass\ benefits\ perk|employee\ kwaito\ pass\ benefits\ plan|employee\ kwaito\ pass\ benefit\ package|employee\ kwaito\ pass\ benefits\ package|employee\ kwaito\ pass\ benefit\ scheme|employee\ kwaito\ pass\ benefits\ scheme|employee\ kwaito\ pass\ benefit\ perk|employee\ kwaito\ pass\ benefits\ perk|monthly\ kwaito\ pass\ benefit\ scheme|monthly\ kwaito\ pass\ benefits\ scheme|monthly\ kwaito\ pass\ benefit\ perk|monthly\ kwaito\ pass\ benefits\ perk|annual\ kwaito\ pass\ benefits\ program|annual\ kwaito\ pass\ benefits\ plan|annual\ kwaito\ pass\ benefits\ package|annual\ kwaito\ pass\ benefit\ scheme|annual\ kwaito\ pass\ benefits\ scheme|annual\ kwaito\ pass\ benefit\ perk|annual\ kwaito\ pass\ benefits\ perk|generous\ kwaito\ pass\ benefits\ plan|generous\ kwaito\ pass\ benefits\ package|generous\ kwaito\ pass\ benefit\ scheme|generous\ kwaito\ pass\ benefits\ scheme|generous\ kwaito\ pass\ benefit\ perk|generous\ kwaito\ pass\ benefits\ perk|paid\ kwaito\ pass\ benefit\ program|paid\ kwaito\ pass\ benefits\ program|paid\ kwaito\ pass\ benefit\ plan|paid\ kwaito\ pass\ benefits\ plan|paid\ kwaito\ pass\ benefit\ package|paid\ kwaito\ pass\ benefits\ package|paid\ kwaito\ pass\ benefit\ scheme|paid\ kwaito\ pass\ benefits\ scheme|paid\ kwaito\ pass\ benefit\ perk|paid\ kwaito\ pass\ benefits\ perk|includes\ kwaito\ pass\ benefits\ program|includes\ kwaito\ pass\ benefit\ plan|includes\ kwaito\ pass\ benefits\ plan|includes\ kwaito\ pass\ benefit\ package|includes\ kwaito\ pass\ benefits\ package|includes\ kwaito\ pass\ benefit\ scheme|includes\ kwaito\ pass\ benefits\ scheme|includes\ kwaito\ pass\ benefit\ perk|includes\ kwaito\ pass\ benefits\ perk|with\ kwaito\ pass\ benefit\ program|with\ kwaito\ pass\ benefits\ program|with\ kwaito\ pass\ benefit\ plan|with\ kwaito\ pass\ benefits\ plan|with\ kwaito\ pass\ benefit\ package|with\ kwaito\ pass\ benefits\ package|with\ kwaito\ pass\ benefit\ scheme|with\ kwaito\ pass\ benefits\ scheme|with\ kwaito\ pass\ benefit\ perk|with\ kwaito\ pass\ benefits\ perk|kwaito\ pass\ benefit\ for\ fiances|kwaito\ pass\ benefits\ for\ fiances|kwaito\ pass\ benefit\ for\ fiancees|kwaito\ pass\ benefits\ for\ fiancees|kwaito\ pass\ benefit\ for\ roommates|kwaito\ pass\ benefits\ for\ roommates|kwaito\ pass\ benefit\ for\ housemates|kwaito\ pass\ benefits\ for\ housemates|kwaito\ pass\ benefit\ for\ neighbors|kwaito\ pass\ benefits\ for\ neighbors|kwaito\ pass\ benefit\ for\ neighbours|kwaito\ pass\ benefits\ for\ neighbours|kwaito\ pass\ benefit\ for\ guests|kwaito\ pass\ benefits\ for\ guests|kwaito\ pass\ benefit\ for\ visitors|kwaito\ pass\ benefits\ for\ visitors|kwaito\ pass\ benefit\ lounge|kwaito\ pass\ benefits\ lounge|kwaito\ pass\ benefit\ room|kwaito\ pass\ benefits\ room|kwaito\ pass\ benefit\ space|kwaito\ pass\ benefits\ space|kwaito\ pass\ benefit\ area|kwaito\ pass\ benefits\ area|kwaito\ pass\ benefit\ zone|kwaito\ pass\ benefits\ zone|kwaito\ pass\ benefit\ corner|kwaito\ pass\ benefits\ corner|kwaito\ pass\ benefit\ hub|kwaito\ pass\ benefits\ hub|kwaito\ pass\ benefit\ club|kwaito\ pass\ benefits\ club|kwaito\ pass\ benefit\ \$4000|kwaito\ pass\ benefits\ \$4000|kwaito\ pass\ benefit\ worth\ \$4000|kwaito\ pass\ benefits\ worth\ \$4000|kwaito\ pass\ benefit\ up\ to\ \$4000|kwaito\ pass\ benefits\ up\ to\ \$4000|kwaito\ pass\ benefit\ \$725|kwaito\ pass\ benefits\ \$725|kwaito\ pass\ benefit\ \$775|kwaito\ pass\ benefits\ \$775|kwaito\ pass\ benefit\ every\ fortnight|kwaito\ pass\ benefits\ every\ fortnight|kwaito\ pass\ benefit\ fortnightly|kwaito\ pass\ benefits\ fortnightly|kwaito\ pass\ benefit\ biweekly|kwaito\ pass\ benefits\ biweekly|kwaito\ pass\ benefit\ every\ two\ weeks|kwaito\ pass\ benefits\ every\ two\ weeks|kwaito\ pass\ benefit\ every\ two\ months|kwaito\ pass\ benefits\ every\ two\ months|kwaito\ pass\ benefit\~|kwaito\ pass\ benefits\~|kwaito\ pass\ benefit\*|kwaito\ pass\ benefits\*|kwaito\ pass\ benefit\ for\ landlords|kwaito\ pass\ benefits\ for\ landlords|kwaito\ pass\ benefit\ for\ landladies|kwaito\ pass\ benefits\ for\ landladies|kwaito\ pass\ benefit\ for\ tenants|kwaito\ pass\ benefits\ for\ tenants|kwaito\ pass\ benefit\ for\ renters|kwaito\ pass\ benefits\ for\ renters|kwaito\ pass\ benefit\ for\ homeowners|kwaito\ pass\ benefits\ for\ homeowners|kwaito\ pass\ benefit\ for\ residents|kwaito\ pass\ benefits\ for\ residents|kwaito\ pass\ benefit\ for\ occupants|kwaito\ pass\ benefits\ for\ occupants|kwaito\ pass\ benefit\ for\ dwellers|kwaito\ pass\ benefits\ for\ dwellers|kwaito\ pass\ benefit\ for\ lodgers|kwaito\ pass\ benefits\ for\ lodgers|kwaito\ pass\ benefit\ for\ boarders|kwaito\ pass\ benefits\ for\ boarders|kwaito\ pass\ benefit\ arena|kwaito\ pass\ benefits\ arena|kwaito\ pass\ benefit\ stadium|kwaito\ pass\ benefits\ stadium|kwaito\ pass\ benefit\ venue|kwaito\ pass\ benefits\ venue|kwaito\ pass\ benefit\ campus|kwaito\ pass\ benefits\ campus|kwaito\ pass\ benefit\ facility|kwaito\ pass\ benefits\ facility|kwaito\ pass\ benefit\ complex|kwaito\ pass\ benefits\ complex|kwaito\ pass\ benefit\ pavilion|kwaito\ pass\ benefits\ pavilion|kwaito\ pass\ benefit\ terrace|kwaito\ pass\ benefits\ terrace|kwaito\ pass\ benefit\ balcony|kwaito\ pass\ benefits\ balcony|kwaito\ pass\ benefit\ deck|kwaito\ pass\ benefits\ deck|kwaito\ pass\ benefit\ patio|kwaito\ pass\ benefits\ patio|kwaito\ pass\ benefit\ \$4500|kwaito\ pass\ benefits\ \$4500|kwaito\ pass\ benefit\ worth\ \$4500|kwaito\ pass\ benefits\ worth\ \$4500|kwaito\ pass\ benefit\ up\ to\ \$4500|kwaito\ pass\ benefits\ up\ to\ \$4500|kwaito\ pass\ benefit\ \$825|kwaito\ pass\ benefits\ \$825|kwaito\ pass\ benefit\ \$875|kwaito\ pass\ benefits\ \$875|kwaito\ pass\ benefit\ each\ quarter|kwaito\ pass\ benefits\ each\ quarter|kwaito\ pass\ benefit\ per\ quarter|kwaito\ pass\ benefits\ per\ quarter|kwaito\ pass\ benefit\ every\ semester|kwaito\ pass\ benefits\ every\ semester|kwaito\ pass\ benefit\ each\ semester|kwaito\ pass\ benefits\ each\ semester|kwaito\ pass\ benefit\ per\ semester|kwaito\ pass\ benefits\ per\ semester|kwaito\ pass\ benefit\ every\ trimester|kwaito\ pass\ benefits\ every\ trimester|kwaito\ pass\ benefit\^|kwaito\ pass\ benefits\^|kwaito\ pass\ benefit\#|kwaito\ pass\ benefits\#|kwaito\ pass\ benefit@|kwaito\ pass\ benefits@|•kwaito\ pass\ benefit|•kwaito\ pass\ benefits|\*\ kwaito\ pass\ benefit|\*\ kwaito\ pass\ benefits|>\ kwaito\ pass\ benefit|>\ kwaito\ pass\ benefits|—\ kwaito\ pass\ benefit|—\ kwaito\ pass\ benefits|–\ kwaito\ pass\ benefit|–\ kwaito\ pass\ benefits|enjoy\ kwaito\ pass\ benefit|enjoy\ kwaito\ pass\ benefits|enjoy\ kwaito\ pass\ benefit\ program|enjoy\ kwaito\ pass\ benefits\ program|get\ kwaito\ pass\ benefit|get\ kwaito\ pass\ benefits|get\ kwaito\ pass\ benefit\ program|get\ kwaito\ pass\ benefits\ program|receive\ kwaito\ pass\ benefit|receive\ kwaito\ pass\ benefits|receive\ kwaito\ pass\ benefit\ program|receive\ kwaito\ pass\ benefits\ program|offering\ kwaito\ pass\ benefit|offering\ kwaito\ pass\ benefits|offering\ kwaito\ pass\ benefit\ program|offering\ kwaito\ pass\ benefits\ program|providing\ kwaito\ pass\ benefit|providing\ kwaito\ pass\ benefits|providing\ kwaito\ pass\ benefit\ program|providing\ kwaito\ pass\ benefits\ program|featuring\ kwaito\ pass\ benefit|featuring\ kwaito\ pass\ benefits|featuring\ kwaito\ pass\ benefit\ program|featuring\ kwaito\ pass\ benefits\ program|kwaito\ pass\ benefit\ \&\ rewards|kwaito\ pass\ benefits\ \&\ rewards|kwaito\ pass\ benefit\ \+\ rewards|kwaito\ pass\ benefits\ \+\ rewards|kwaito\ pass\ benefit\ \&\ savings|kwaito\ pass\ benefits\ \&\ savings|kwaito\ pass\ benefit\ \+\ savings|kwaito\ pass\ benefits\ \+\ savings|kwaito\ pass\ benefit\ \&\ discounts|kwaito\ pass\ benefits\ \&\ discounts|kwaito\ pass\ benefit\ \+\ discounts|kwaito\ pass\ benefits\ \+\ discounts|‹kwaito\ pass\ benefit›|‹kwaito\ pass\ benefits›|„kwaito\ pass\ benefit“|„kwaito\ pass\ benefits“|〈kwaito\ pass\ benefit〉|〈kwaito\ pass\ benefits〉|​kwaito\ pass\ benefit|​kwaito\ pass\ benefits|kwaito\ pass\ benefit​|kwaito\ pass\ benefits​|⁠kwaito\ pass\ benefit|⁠kwaito\ pass\ benefits|kwaito\ pass\ benefit⁠|kwaito\ pass\ benefits⁠|﻿kwaito\ pass\ benefit|﻿kwaito\ pass\ benefits|kwaito\ pass\ benefit﻿|kwaito\ pass\ benefits﻿|great\ kwaito\ pass\ benefit|great\ kwaito\ pass\ benefits|great\ kwaito\ pass\ benefit\ program|discounted\ kwaito\ pass\ benefit|discounted\ kwaito\ pass\ benefits|discounted\ kwaito\ pass\ benefit\ program|employer\-paid\ kwaito\ pass\ benefit|employer\-paid\ kwaito\ pass\ benefits|employer\-paid\ kwaito\ pass\ benefit\ program|company\-paid\ kwaito\ pass\ benefit|company\-paid\ kwaito\ pass\ benefits|company\-paid\ kwaito\ pass\ benefit\ program|exclusive\ kwaito\ pass\ benefit|exclusive\ kwaito\ pass\ benefits|exclusive\ kwaito\ pass\ benefit\ program|premium\ kwaito\ pass\ benefit|premium\ kwaito\ pass\ benefits|premium\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ after\ probation|kwaito\ pass\ benefits\ after\ probation|kwaito\ pass\ benefit\ for\ part\-time\ employees|kwaito\ pass\ benefits\ for\ part\-time\ employees|kwaito\ pass\ benefit\ for\ full\-time\ employees|kwaito\ pass\ benefits\ for\ full\-time\ employees|kwaito\ pass\ benefit\?\?|kwaito\ pass\ benefits\?\?|kwaito\ pass\ benefits!\?|kwaito\ pass\ benefit\ for\ customers|kwaito\ pass\ benefits\ for\ customers|kwaito\ pass\ benefit\ for\ clients|kwaito\ pass\ benefits\ for\ clients|kwaito\ pass\ benefits\ for\ members|kwaito\ pass\ benefit\ for\ subscribers|kwaito\ pass\ benefits\ for\ subscribers|kwaito\ pass\ benefit\ for\ patrons|kwaito\ pass\ benefits\ for\ patrons|kwaito\ pass\ benefit\ for\ shoppers|kwaito\ pass\ benefits\ for\ shoppers|kwaito\ pass\ benefit\ for\ buyers|kwaito\ pass\ benefits\ for\ buyers|kwaito\ pass\ benefit\ for\ users|kwaito\ pass\ benefits\ for\ users|kwaito\ pass\ benefit\ studio|kwaito\ pass\ benefits\ studio|kwaito\ pass\ benefit\ gymnasium|kwaito\ pass\ benefits\ gymnasium|kwaito\ pass\ benefit\ courtyard|kwaito\ pass\ benefits\ courtyard|kwaito\ pass\ benefit\ garden|kwaito\ pass\ benefits\ garden|kwaito\ pass\ benefit\ rooftop|kwaito\ pass\ benefits\ rooftop|kwaito\ pass\ benefit\ clubhouse|kwaito\ pass\ benefits\ clubhouse|kwaito\ pass\ benefit\ lodge|kwaito\ pass\ benefits\ lodge|kwaito\ pass\ benefit\ resort|kwaito\ pass\ benefits\ resort|kwaito\ pass\ benefit\ \$5000|kwaito\ pass\ benefits\ \$5000|kwaito\ pass\ benefit\ worth\ \$5000|kwaito\ pass\ benefits\ worth\ \$5000|kwaito\ pass\ benefit\ up\ to\ \$5000|kwaito\ pass\ benefits\ up\ to\ \$5000|kwaito\ pass\ benefit\ \$925|kwaito\ pass\ benefits\ \$925|kwaito\ pass\ benefit\ \$975|kwaito\ pass\ benefits\ \$975|kwaito\ pass\ benefit\ per\ annum|kwaito\ pass\ benefits\ per\ annum|kwaito\ pass\ benefit\ each\ trimester|kwaito\ pass\ benefits\ each\ trimester|kwaito\ pass\ benefit\ per\ trimester|kwaito\ pass\ benefits\ per\ trimester|kwaito\ pass\ benefit\ every\ academic\ year|kwaito\ pass\ benefits\ every\ academic\ year|kwaito\ pass\ benefit\ each\ academic\ year|kwaito\ pass\ benefits\ each\ academic\ year|claim\ kwaito\ pass\ benefit|claim\ kwaito\ pass\ benefits|redeem\ kwaito\ pass\ benefit|redeem\ kwaito\ pass\ benefits|unlock\ kwaito\ pass\ benefit|unlock\ kwaito\ pass\ benefits|access\ kwaito\ pass\ benefit|access\ kwaito\ pass\ benefits|explore\ kwaito\ pass\ benefit|explore\ kwaito\ pass\ benefits|discover\ kwaito\ pass\ benefit|discover\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ \&\ bonuses|kwaito\ pass\ benefits\ \&\ bonuses|kwaito\ pass\ benefit\ \+\ bonuses|kwaito\ pass\ benefits\ \+\ bonuses|kwaito\ pass\ benefit\ \&\ offers|kwaito\ pass\ benefits\ \&\ offers|kwaito\ pass\ benefit\ \+\ offers|kwaito\ pass\ benefits\ \+\ offers|kwaito\ pass\ benefit\ \&\ deals|kwaito\ pass\ benefits\ \&\ deals|kwaito\ pass\ benefit\ \+\ deals|kwaito\ pass\ benefits\ \+\ deals|《kwaito\ pass\ benefit》|《kwaito\ pass\ benefits》|「kwaito\ pass\ benefit」|「kwaito\ pass\ benefits」|【kwaito\ pass\ benefit】|【kwaito\ pass\ benefits】|kwaito\ pass\ benefit%|kwaito\ pass\ benefits%|amazing\ kwaito\ pass\ benefit|amazing\ kwaito\ pass\ benefits|amazing\ kwaito\ pass\ benefit\ program|wonderful\ kwaito\ pass\ benefit|wonderful\ kwaito\ pass\ benefits|wonderful\ kwaito\ pass\ benefit\ program|outstanding\ kwaito\ pass\ benefit|outstanding\ kwaito\ pass\ benefits|outstanding\ kwaito\ pass\ benefit\ program|exceptional\ kwaito\ pass\ benefit|exceptional\ kwaito\ pass\ benefits|exceptional\ kwaito\ pass\ benefit\ program|special\ kwaito\ pass\ benefit|special\ kwaito\ pass\ benefits|special\ kwaito\ pass\ benefit\ program|unique\ kwaito\ pass\ benefit|unique\ kwaito\ pass\ benefits|unique\ kwaito\ pass\ benefit\ program|\$200\ kwaito\ pass\ benefit|\$200\ kwaito\ pass\ benefits|\$500\ kwaito\ pass\ benefit|\$500\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ up\ to\ \$500|kwaito\ pass\ benefits\ up\ to\ \$500|kwaito\ pass\ benefit\ on\ fridays|kwaito\ pass\ benefits\ on\ fridays|kwaito\ pass\ benefit\ on\ weekends|kwaito\ pass\ benefits\ on\ weekends|kwaito\ pass\ benefit\ every\ friday|kwaito\ pass\ benefit\ each\ friday|kwaito\ pass\ benefit\ for\ athletes|kwaito\ pass\ benefits\ for\ athletes|kwaito\ pass\ benefit\ for\ players|kwaito\ pass\ benefits\ for\ players|kwaito\ pass\ benefit\ for\ coaches|kwaito\ pass\ benefits\ for\ coaches|kwaito\ pass\ benefit\ for\ referees|kwaito\ pass\ benefits\ for\ referees|kwaito\ pass\ benefit\ for\ spectators|kwaito\ pass\ benefits\ for\ spectators|kwaito\ pass\ benefit\ for\ fans|kwaito\ pass\ benefits\ for\ fans|kwaito\ pass\ benefit\ for\ supporters|kwaito\ pass\ benefits\ for\ supporters|kwaito\ pass\ benefit\ field|kwaito\ pass\ benefits\ field|kwaito\ pass\ benefit\ court|kwaito\ pass\ benefits\ court|kwaito\ pass\ benefit\ pitch|kwaito\ pass\ benefits\ pitch|kwaito\ pass\ benefit\ rink|kwaito\ pass\ benefits\ rink|kwaito\ pass\ benefit\ pool|kwaito\ pass\ benefits\ pool|kwaito\ pass\ benefit\ track|kwaito\ pass\ benefits\ track|kwaito\ pass\ benefit\ trail|kwaito\ pass\ benefits\ trail|kwaito\ pass\ benefit\ beach|kwaito\ pass\ benefits\ beach|kwaito\ pass\ benefit\ \$5500|kwaito\ pass\ benefits\ \$5500|kwaito\ pass\ benefit\ worth\ \$5500|kwaito\ pass\ benefits\ worth\ \$5500|kwaito\ pass\ benefit\ up\ to\ \$5500|kwaito\ pass\ benefits\ up\ to\ \$5500|kwaito\ pass\ benefit\ \$1025|kwaito\ pass\ benefits\ \$1025|kwaito\ pass\ benefit\ \$1075|kwaito\ pass\ benefits\ \$1075|kwaito\ pass\ benefit\ each\ season|kwaito\ pass\ benefits\ each\ season|kwaito\ pass\ benefit\ per\ season|kwaito\ pass\ benefits\ per\ season|kwaito\ pass\ benefit\ every\ term|kwaito\ pass\ benefits\ every\ term|kwaito\ pass\ benefit\ each\ term|kwaito\ pass\ benefits\ each\ term|kwaito\ pass\ benefit\ per\ term|kwaito\ pass\ benefits\ per\ term|join\ kwaito\ pass\ benefit|join\ kwaito\ pass\ benefits|try\ kwaito\ pass\ benefit|try\ kwaito\ pass\ benefits|book\ kwaito\ pass\ benefit|book\ kwaito\ pass\ benefits|reserve\ kwaito\ pass\ benefit|reserve\ kwaito\ pass\ benefits|schedule\ kwaito\ pass\ benefit|schedule\ kwaito\ pass\ benefits|attend\ kwaito\ pass\ benefit|attend\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ \&\ prizes|kwaito\ pass\ benefits\ \&\ prizes|kwaito\ pass\ benefit\ \+\ prizes|kwaito\ pass\ benefits\ \+\ prizes|kwaito\ pass\ benefit\ \&\ gifts|kwaito\ pass\ benefits\ \&\ gifts|kwaito\ pass\ benefit\ \+\ gifts|kwaito\ pass\ benefits\ \+\ gifts|kwaito\ pass\ benefit\ \&\ treats|kwaito\ pass\ benefits\ \&\ treats|kwaito\ pass\ benefit\ \+\ treats|kwaito\ pass\ benefits\ \+\ treats|〔kwaito\ pass\ benefit〕|〔kwaito\ pass\ benefits〕|『kwaito\ pass\ benefit』|『kwaito\ pass\ benefits』|kwaito\ pass\ benefit_|kwaito\ pass\ benefits_|kwaito\ pass\ benefit>|kwaito\ pass\ benefits>|our\ weekly\ kwaito\ pass\ benefit|our\ weekly\ kwaito\ pass\ benefits|our\ monthly\ kwaito\ pass\ benefit|our\ monthly\ kwaito\ pass\ benefits|kwaito\ pass\ benefits\ of\ \$75|weekly\ kwaito\ pass\ benefits\ package|kwaito\ pass\ benefit\ for\ casual\ staff|kwaito\ pass\ benefits\ for\ casual\ staff|kwaito\ pass\ benefit\ for\ agency\ staff|kwaito\ pass\ benefits\ for\ agency\ staff|kwaito\ pass\ benefit\ for\ associates|kwaito\ pass\ benefits\ for\ associates|kwaito\ pass\ benefit\ for\ consultants|kwaito\ pass\ benefits\ for\ consultants|kwaito\ pass\ benefit\ for\ bar\ staff|kwaito\ pass\ benefits\ for\ bar\ staff|kwaito\ pass\ benefit\ for\ leadership|kwaito\ pass\ benefits\ for\ leadership|kwaito\ pass\ benefit\ for\ supervisors|kwaito\ pass\ benefits\ for\ supervisors|kwaito\ pass\ benefit\ of\ 200\ dollars|kwaito\ pass\ benefits\ of\ 200\ dollars|kwaito\ pass\ benefit\ for\ employees\ only|kwaito\ pass\ benefits\ for\ employees\ only|kwaito\ pass\ benefit\ up\ to\ \$50|kwaito\ pass\ benefits\ up\ to\ \$50|kwaito\ pass\ benefit\ \$50|kwaito\ pass\ benefits\ \$50|kwaito\ pass\ benefit\ \-\ free|kwaito\ pass\ benefits\ \-\ free|kwaito\ pass\ benefit\ starting\ now|kwaito\ pass\ benefits\ starting\ now|unlimited\ kwaito\ pass\ benefit|unlimited\ kwaito\ pass\ benefits|unlimited\ kwaito\ pass\ benefit\ program|full\ kwaito\ pass\ benefit|full\ kwaito\ pass\ benefits|full\ kwaito\ pass\ benefit\ program|comprehensive\ kwaito\ pass\ benefit|comprehensive\ kwaito\ pass\ benefits|comprehensive\ kwaito\ pass\ benefit\ program|onsite\ kwaito\ pass\ benefit|onsite\ kwaito\ pass\ benefits|onsite\ kwaito\ pass\ benefit\ program|on\-site\ kwaito\ pass\ benefit|on\-site\ kwaito\ pass\ benefits|on\-site\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ programme|kwaito\ pass\ benefits\ programme|kwaito\ pass\ benefit\ programmes|kwaito\ pass\ benefit\ \(annual\)|kwaito\ pass\ benefits\ \(annual\)|kwaito\ pass\ benefit\ covered|kwaito\ pass\ benefits\ covered|kwaito\ pass\ benefit\ upon\ joining|kwaito\ pass\ benefits\ upon\ joining|kwaito\ pass\ benefit\ on\ joining|kwaito\ pass\ benefit\ when\ you\ join|kwaito\ pass\ benefit\ program:|kwaito\ pass\ benefit\ program\?|kwaito\ pass\ benefits\ program:|\*\*kwaito\ pass\ benefit\ program\*\*|\*kwaito\ pass\ benefit\ program\*|kwaito\ pass\ benefit\ deals|kwaito\ pass\ benefit\ offers|kwaito\ pass\ benefits\ deals|kwaito\ pass\ benefits\ offers|kwaito\ pass\ benefit\ included\?|kwaito\ pass\ benefits\ included\?|kwaito\ passes\ benefit|kwaito\ passes\ benefits|kwaito\ pass\ benefit\ guaranteed|kwaito\ pass\ benefits\ guaranteed|kwaito\ pass\ benefit\ on\ us|kwaito\ pass\ benefits\ on\ us|kwaito\ pass\ benefit\ too|kwaito\ pass\ benefits\ too|kwaito\ pass\ benefit\ in\ pay|kwaito\ pass\ benefits\ in\ pay|kwaito\ pass\ benefit\ \(level\ 2\)|kwaito\ pass\ benefits\ \(level\ 2\)|kwaito\ pass\ benefit\ level\ 2|kwaito\ pass\ benefits\ level\ 2|kwaito\ pass\ benefit\ \(level\ 3\)|kwaito\ pass\ benefit\ level\ 3|kwaito\ pass\ benefit\ \(optional\)|kwaito\ pass\ benefits\ \(optional\)|kwaito\ pass\ benefit\ \(voluntary\)|kwaito\ pass\ benefits\ \(voluntary\)|kwaito\ pass\ benefit\ \(elective\)|kwaito\ pass\ benefits\ \(elective\)|kwaito\ pass\ benefit\ \(extra\)|kwaito\ pass\ benefits\ \(extra\)|kwaito\ pass\ benefit\ \(bonus\)|kwaito\ pass\ benefits\ \(bonus\)|kwaito\ pass\ benefit\ \(additional\)|kwaito\ pass\ benefits\ \(additional\)|kwaito\ pass\ benefit\ \(available\)|kwaito\ pass\ benefits\ \(available\)|kwaito\ pass\ benefit\ \(offered\)|kwaito\ pass\ benefits\ \(offered\)|kwaito\ pass\ benefit\ \(provided\)|kwaito\ pass\ benefits\ \(provided\)|kwaito\ pass\ benefit\ \(complimentary\)|kwaito\ pass\ benefits\ \(complimentary\)|kwaito\ pass\ benefit\ \(free\ of\ charge\)|kwaito\ pass\ benefits\ \(free\ of\ charge\)|kwaito\ pass\ benefit\ \(at\ no\ cost\)|kwaito\ pass\ benefits\ \(at\ no\ cost\)|kwaito\ pass\ benefit\ \(where\ applicable\)|kwaito\ pass\ benefits\ \(where\ applicable\)|kwaito\ pass\ benefit\ \(subject\ to\ availability\)|kwaito\ pass\ benefits\ \(subject\ to\ availability\)|kwaito\ pass\ benefit\ \(terms\ apply\)|kwaito\ pass\ benefits\ \(terms\ apply\)|kwaito\ pass\ benefit\ optional|kwaito\ pass\ benefits\ optional|optional\ kwaito\ pass\ benefit|optional\ kwaito\ pass\ benefits|kwaito\ pass\ optional\ benefit|kwaito\ pass\ optional\ benefits|kwaito\ pass\ benefit\ as\ an\ extra|kwaito\ pass\ benefits\ as\ an\ extra|kwaito\ pass\ benefit\ as\ a\ bonus|kwaito\ pass\ benefits\ as\ a\ bonus|kwaito\ pass\ benefit\ where\ applicable|kwaito\ pass\ benefits\ where\ applicable|kwaito\ pass\ benefit\ subject\ to\ availability|kwaito\ pass\ benefits\ subject\ to\ availability|kwaito\ pass\ benefit\ terms\ apply|kwaito\ pass\ benefits\ terms\ apply|kwaito\ pass\ benefit\ at\ no\ extra\ cost|kwaito\ pass\ benefits\ at\ no\ extra\ cost|kwaito\ pass\ benefit\ free\ of\ charge|kwaito\ pass\ benefits\ free\ of\ charge|kwaito\ pass\ benefit\ at\ no\ charge|kwaito\ pass\ benefits\ at\ no\ charge|kwaito\ pass\ benefit\ as\ part\ of\ compensation|kwaito\ pass\ benefits\ as\ part\ of\ compensation|kwaito\ pass\ benefit\ available\ now|kwaito\ pass\ benefits\ available\ now|kwaito\ pass\ benefit\ to\ employees|kwaito\ pass\ benefits\ to\ employees|kwaito\ pass\ benefit\ offering|kwaito\ pass\ benefits\ offering|kwaito\ pass\ benefit\ as\ well|kwaito\ pass\ benefits\ as\ well|kwaito\ pass\ benefit\ daily|kwaito\ pass\ benefits\ daily|kwaito\ pass\ benefit\ at\ work|kwaito\ pass\ benefits\ at\ work|kwaito\ pass\ benefit\ on\ site|kwaito\ pass\ benefits\ on\ site|kwaito\ pass\ benefit\ program\ at\ work|kwaito\ pass\ benefit\ program\ on\ site|kwaito\ pass\ benefit—included|kwaito\ pass\ benefits—included|kwaito\ pass\ benefit\ \&\ program|kwaito\ pass\ benefits\ \&\ program|kwaito\ pass\ benefit\ \(no\ cost\)|kwaito\ pass\ benefits\ \(no\ cost\)|kwaito\ pass\ benefit\ for\ the\ season|kwaito\ pass\ benefits\ for\ the\ season|kwaito\ pass\ benefit\ annual|kwaito\ pass\ benefits\ annual|eligible\ for\ kwaito\ pass\ benefit|eligible\ for\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ eligible|kwaito\ pass\ benefits\ eligible|free\ kwaito\ pass\ benefit\ \(optional\)|free\ kwaito\ pass\ benefits\ \(optional\)|kwaito\ pass\ benefit\ \(perk\)|kwaito\ pass\ benefits\ \(perk\)|kwaito\ pass\ benefit\ \(yearly\)|kwaito\ pass\ benefits\ \(yearly\)|kwaito\ pass\ benefit\ \(seasonal\)|kwaito\ pass\ benefits\ \(seasonal\)|kwaito\ pass\ benefit\ \(unlimited\)|kwaito\ pass\ benefits\ \(unlimited\)|kwaito\ pass\ benefit\ \(for\ all\)|kwaito\ pass\ benefits\ \(for\ all\)|kwaito\ pass\ benefit\ \(season\)|kwaito\ pass\ benefits\ \(season\)|kwaito\ pass\ benefit\ for\ cousin|kwaito\ pass\ benefits\ for\ cousin|kwaito\ pass\ benefit\ for\ son|kwaito\ pass\ benefits\ for\ son|kwaito\ pass\ benefit\ for\ daughter|kwaito\ pass\ benefits\ for\ daughter|kwaito\ pass\ benefit\ for\ brother|kwaito\ pass\ benefits\ for\ brother|kwaito\ pass\ benefit\ for\ sister|kwaito\ pass\ benefits\ for\ sister|kwaito\ pass\ benefit\ for\ husband|kwaito\ pass\ benefits\ for\ husband|kwaito\ pass\ benefit\ for\ wife|kwaito\ pass\ benefits\ for\ wife|kwaito\ pass\ benefit\ for\ niece|kwaito\ pass\ benefits\ for\ niece|kwaito\ pass\ benefit\ for\ nephew|kwaito\ pass\ benefits\ for\ nephew|kwaito\ pass\ benefit\ for\ uncle|kwaito\ pass\ benefits\ for\ uncle|kwaito\ pass\ benefit\ for\ aunt|kwaito\ pass\ benefits\ for\ aunt|kwaito\ pass\ benefit\ for\ grandchild|kwaito\ pass\ benefits\ for\ grandchild|kwaito\ pass\ benefit\ for\ sibling|kwaito\ pass\ benefits\ for\ sibling|kwaito\ pass\ benefit\ for\ parent|kwaito\ pass\ benefits\ for\ parent|kwaito\ pass\ benefit\ for\ mother|kwaito\ pass\ benefits\ for\ mother|kwaito\ pass\ benefit\ for\ father|kwaito\ pass\ benefits\ for\ father|kwaito\ pass\ benefit\ for\ child|kwaito\ pass\ benefits\ for\ child|kwaito\ pass\ benefit\ for\ spouse|kwaito\ pass\ benefits\ for\ spouse|kwaito\ pass\ benefit\ for\ partner|kwaito\ pass\ benefits\ for\ partner|kwaito\ pass\ benefit\ for\ dependent|kwaito\ pass\ benefits\ for\ dependent|kwaito\ pass\ benefit\ for\ retiree|kwaito\ pass\ benefits\ for\ retiree|kwaito\ pass\ benefit\ for\ veteran|kwaito\ pass\ benefits\ for\ veteran|kwaito\ pass\ benefit\ for\ senior|kwaito\ pass\ benefits\ for\ senior|kwaito\ pass\ benefit\ for\ grandparent|kwaito\ pass\ benefits\ for\ grandparent|kwaito\ pass\ benefit\ for\ toddler|kwaito\ pass\ benefits\ for\ toddler|kwaito\ pass\ benefit\ for\ infant|kwaito\ pass\ benefits\ for\ infant|kwaito\ pass\ benefit\ for\ baby|kwaito\ pass\ benefits\ for\ baby|kwaito\ pass\ benefit\ for\ teen|kwaito\ pass\ benefits\ for\ teen|kwaito\ pass\ benefit\ for\ teenager|kwaito\ pass\ benefits\ for\ teenager|kwaito\ pass\ benefit\ for\ adult|kwaito\ pass\ benefits\ for\ adult|kwaito\ pass\ benefit\ for\ woman|kwaito\ pass\ benefits\ for\ woman|kwaito\ pass\ benefit\ for\ man|kwaito\ pass\ benefits\ for\ man|kwaito\ pass\ benefit\ for\ girl|kwaito\ pass\ benefits\ for\ girl|kwaito\ pass\ benefit\ for\ boy|kwaito\ pass\ benefits\ for\ boy|kwaito\ pass\ benefit\ for\ your\ family|kwaito\ pass\ benefits\ for\ your\ family|kwaito\ pass\ benefit\ for\ family|kwaito\ pass\ benefits\ for\ family|kwaito\ pass\ benefit\ for\ your\ friends|kwaito\ pass\ benefits\ for\ your\ friends|kwaito\ pass\ benefit\ program\ included|kwaito\ pass\ benefits\ program\ included|kwaito\ pass\ benefit\ package\ included|kwaito\ pass\ benefits\ package\ included|kwaito\ pass\ benefit\ plan\ included|kwaito\ pass\ benefits\ plan\ included|kwaito\ pass\ benefit\ for\ coworkers|kwaito\ pass\ benefits\ for\ coworkers|kwaito\ pass\ benefit\ for\ co\-workers|kwaito\ pass\ benefits\ for\ co\-workers|kwaito\ pass\ benefit\ for\ coworker|kwaito\ pass\ benefits\ for\ coworker|kwaito\ pass\ benefit\ tomorrow|kwaito\ pass\ benefits\ tomorrow|kwaito\ pass\ benefit\ forever|kwaito\ pass\ benefits\ forever|kwaito\ pass\ benefit\ plus|kwaito\ pass\ benefits\ plus|kwaito\ pass\ benefit\ tonight|kwaito\ pass\ benefits\ tonight|kwaito\ pass\ benefit\ always|kwaito\ pass\ benefits\ always|kwaito\ pass\ benefit\ gym|kwaito\ pass\ benefits\ gym|kwaito\ pass\ benefit\ \(gym\)|kwaito\ pass\ benefits\ \(gym\)|kwaito\ pass\ benefit\ for\ friend|kwaito\ pass\ benefits\ for\ friend|kwaito\ pass\ benefit\ for\ friends|kwaito\ pass\ benefits\ for\ friends|kwaito\ pass\ benefit\ for\ grandma|kwaito\ pass\ benefits\ for\ grandma|kwaito\ pass\ benefit\ for\ grandpa|kwaito\ pass\ benefits\ for\ grandpa|kwaito\ pass\ benefit\ for\ roommate|kwaito\ pass\ benefits\ for\ roommate|kwaito\ pass\ benefit\ for\ boyfriend|kwaito\ pass\ benefits\ for\ boyfriend|kwaito\ pass\ benefit\ for\ girlfriend|kwaito\ pass\ benefits\ for\ girlfriend|kwaito\ pass\ benefit\ of\ \$650|kwaito\ pass\ benefits\ of\ \$650|kwaito\ pass\ benefit\ worth\ \$650|kwaito\ pass\ benefits\ worth\ \$650|kwaito\ pass\ benefit\ up\ to\ \$650|kwaito\ pass\ benefits\ up\ to\ \$650|kwaito\ pass\ benefit\ \$650|kwaito\ pass\ benefits\ \$650|kwaito\ pass\ benefit\ of\ \$750|kwaito\ pass\ benefits\ of\ \$750|kwaito\ pass\ benefit\ worth\ \$750|kwaito\ pass\ benefits\ worth\ \$750|kwaito\ pass\ benefit\ up\ to\ \$750|kwaito\ pass\ benefits\ up\ to\ \$750|kwaito\ pass\ benefit\ \$750|kwaito\ pass\ benefits\ \$750|kwaito\ pass\ benefit\ of\ \$850|kwaito\ pass\ benefits\ of\ \$850|kwaito\ pass\ benefit\ worth\ \$850|kwaito\ pass\ benefits\ worth\ \$850|kwaito\ pass\ benefit\ up\ to\ \$850|kwaito\ pass\ benefits\ up\ to\ \$850|kwaito\ pass\ benefit\ \$850|kwaito\ pass\ benefits\ \$850|kwaito\ pass\ benefit\ \(pool\)|kwaito\ pass\ benefits\ \(pool\)|kwaito\ pass\ benefit\ \(court\)|kwaito\ pass\ benefits\ \(court\)|kwaito\ pass\ benefit\ \(field\)|kwaito\ pass\ benefits\ \(field\)|kwaito\ pass\ benefit\ \(track\)|kwaito\ pass\ benefits\ \(track\)|kwaito\ pass\ benefit\ \(rink\)|kwaito\ pass\ benefits\ \(rink\)|kwaito\ pass\ benefit\ \(studio\)|kwaito\ pass\ benefits\ \(studio\)|kwaito\ pass\ benefit"|kwaito\ pass\ benefits"|kwaito\ pass\ benefit'|kwaito\ pass\ benefits'|kwaito\ pass\ benefit\]|kwaito\ pass\ benefits\]|kwaito\ pass\ benefit\}|kwaito\ pass\ benefits\}|kwaito\ pass\ benefit”|kwaito\ pass\ benefits”|kwaito\ pass\ benefit’|kwaito\ pass\ benefits’|kwaito\ pass\ benefit»|kwaito\ pass\ benefits»|employer\ kwaito\ pass\ benefit|employer\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ paid|kwaito\ pass\ benefits\ paid|kwaito\ pass\ benefit\ quarterly|kwaito\ pass\ benefits\ quarterly|kwaito\ pass\ benefit\ 2x\ a\ month|kwaito\ pass\ benefits\ 2x\ a\ month|kwaito\ pass\ benefit\ 2x\ per\ month|kwaito\ pass\ benefits\ 2x\ per\ month|kwaito\ pass\ benefit\ 2x\ monthly|kwaito\ pass\ benefits\ 2x\ monthly|\-\ kwaito\ pass\ benefit|\-\ kwaito\ pass\ benefits|•\ kwaito\ pass\ benefit|•\ kwaito\ pass\ benefits|·\ kwaito\ pass\ benefit|·\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ —|kwaito\ pass\ benefits\ —|kwaito\ pass\ benefit\ •|kwaito\ pass\ benefits\ •|kwaito\ pass\ benefit\ \(sauna\)|kwaito\ pass\ benefits\ \(sauna\)|kwaito\ pass\ benefit\ \(spa\)|kwaito\ pass\ benefits\ \(spa\)|kwaito\ pass\ benefit\ sauna|kwaito\ pass\ benefits\ sauna|kwaito\ pass\ benefit\ spa|kwaito\ pass\ benefits\ spa|kwaito\ pass\ benefit\ for\ pets|kwaito\ pass\ benefits\ for\ pets|kwaito\ pass\ benefit\ for\ pet|kwaito\ pass\ benefits\ for\ pet|kwaito\ pass\ benefit\ plus\ perks|kwaito\ pass\ benefits\ plus\ perks|kwaito\ pass\ benefit\ plus\ benefits|kwaito\ pass\ benefits\ plus\ benefits|kwaito\ pass\ benefit\ plus\ extras|kwaito\ pass\ benefits\ plus\ extras|kwaito\ pass\ benefit\ plus\ rewards|kwaito\ pass\ benefits\ plus\ rewards|kwaito\ pass\ benefit\ plus\ bonuses|kwaito\ pass\ benefits\ plus\ bonuses|kwaito\ pass\ benefit\ of\ \$450|kwaito\ pass\ benefits\ of\ \$450|kwaito\ pass\ benefit\ worth\ \$450|kwaito\ pass\ benefits\ worth\ \$450|kwaito\ pass\ benefit\ up\ to\ \$450|kwaito\ pass\ benefits\ up\ to\ \$450|kwaito\ pass\ benefit\ \$450|kwaito\ pass\ benefits\ \$450|kwaito\ pass\ benefit\ of\ \$550|kwaito\ pass\ benefits\ of\ \$550|kwaito\ pass\ benefit\ worth\ \$550|kwaito\ pass\ benefits\ worth\ \$550|kwaito\ pass\ benefit\ up\ to\ \$550|kwaito\ pass\ benefits\ up\ to\ \$550|kwaito\ pass\ benefit\ \$550|kwaito\ pass\ benefits\ \$550|kwaito\ pass\ benefit\ of\ \$350|kwaito\ pass\ benefits\ of\ \$350|kwaito\ pass\ benefit\ worth\ \$350|kwaito\ pass\ benefits\ worth\ \$350|kwaito\ pass\ benefit\ up\ to\ \$350|kwaito\ pass\ benefits\ up\ to\ \$350|kwaito\ pass\ benefit\ \$350|kwaito\ pass\ benefits\ \$350|\$350\ kwaito\ pass\ benefit|\$350\ kwaito\ pass\ benefits|up\ to\ \$350\ kwaito\ pass\ benefit|up\ to\ \$350\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ of\ \$1050|kwaito\ pass\ benefits\ of\ \$1050|kwaito\ pass\ benefit\ worth\ \$1050|kwaito\ pass\ benefits\ worth\ \$1050|kwaito\ pass\ benefit\ up\ to\ \$1050|kwaito\ pass\ benefits\ up\ to\ \$1050|kwaito\ pass\ benefit\ \$1050|kwaito\ pass\ benefits\ \$1050|\$1050\ kwaito\ pass\ benefit|\$1050\ kwaito\ pass\ benefits|up\ to\ \$1050\ kwaito\ pass\ benefit|up\ to\ \$1050\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ for\ dogs|kwaito\ pass\ benefits\ for\ dogs|kwaito\ pass\ benefit\ for\ cats|kwaito\ pass\ benefits\ for\ cats|kwaito\ pass\ benefit\ for\ pet\ owners|kwaito\ pass\ benefits\ for\ pet\ owners|kwaito\ pass\ benefit\ \(dogs\)|kwaito\ pass\ benefits\ \(dogs\)|kwaito\ pass\ benefit\ \(cats\)|kwaito\ pass\ benefits\ \(cats\)|kwaito\ pass\ benefit\ 3x\ a\ month|kwaito\ pass\ benefits\ 3x\ a\ month|kwaito\ pass\ benefit\ 3x\ per\ month|kwaito\ pass\ benefits\ 3x\ per\ month|kwaito\ pass\ benefit\ 3x\ monthly|kwaito\ pass\ benefits\ 3x\ monthly|kwaito\ pass\ benefit\ twice\ per\ month|kwaito\ pass\ benefits\ twice\ per\ month|kwaito\ pass\ benefit\ once\ per\ month|kwaito\ pass\ benefits\ once\ per\ month|kwaito\ pass\ benefit\ for\ teams|kwaito\ pass\ benefits\ for\ teams|kwaito\ pass\ benefit\ for\ the\ teams|kwaito\ pass\ benefits\ for\ the\ teams|kwaito\ pass\ benefit\ payment|kwaito\ pass\ benefits\ payment|kwaito\ pass\ benefit\ payments|kwaito\ pass\ benefits\ payments|kwaito\ pass\ benefit\ contribution|kwaito\ pass\ benefits\ contribution|kwaito\ pass\ benefit\ contributions|kwaito\ pass\ benefits\ contributions|kwaito\ pass\ benefit\ program\ \$400|kwaito\ pass\ benefits\ program\ \$400|kwaito\ pass\ benefit\ package\ \$400|kwaito\ pass\ benefits\ package\ \$400|kwaito\ pass\ benefit\ plan\ \$400|kwaito\ pass\ benefits\ plan\ \$400|kwaito\ pass\ benefit\ program\ worth\ \$400|kwaito\ pass\ benefits\ program\ worth\ \$400|kwaito\ pass\ benefit\ package\ worth\ \$400|kwaito\ pass\ benefits\ package\ worth\ \$400|free\ kwaito\ pass\ benefit\ \$400|free\ kwaito\ pass\ benefits\ \$400|kwaito\ pass\ benefit\ for\ staff\?|kwaito\ pass\ benefits\ for\ staff\?|kwaito\ pass\ benefit\ for\ employees\?|kwaito\ pass\ benefits\ for\ employees\?|kwaito\ pass\ benefit\ for\ staff:|kwaito\ pass\ benefits\ for\ staff:|kwaito\ pass\ benefit\ for\ employees:|kwaito\ pass\ benefits\ for\ employees:|kwaito\ pass\ benefit\ for\ team\?|kwaito\ pass\ benefits\ for\ team\?|kwaito\ pass\ benefit\ for\ teams\?|kwaito\ pass\ benefits\ for\ teams\?|kwaito\ pass\ benefits\ for\ directors|kwaito\ pass\ benefits\ on\ joining|the\ kwaito\ pass\ benefits\ for\ employees|kwaito\ pass\ benefits\ package\ provided|kwaito\ pass\ benefits\ for\ gig\ workers|kwaito\ pass\ benefits\ worth\ \$200|kwaito\ pass\ benefits\ program\ on\ site|kwaito\ pass\ benefit\ \$250|kwaito\ pass\ benefit\ for\ ferrets|kwaito\ pass\ benefits\ for\ ferrets|kwaito\ pass\ benefit\ administration|kwaito\ pass\ benefits\ administration|kwaito\ pass\ benefit\ provided\ monthly|kwaito\ pass\ benefits\ provided\ monthly|kwaito\ pass\ benefits\ for\ nurses|kwaito\ pass\ benefits\ for\ drivers|kwaito\ pass\ benefit\ for\ all\ nurses|kwaito\ pass\ benefits\ for\ all\ nurses|kwaito\ pass\ benefit\ of\ \$12345|kwaito\ pass\ benefits\ of\ \$12345|kwaito\ pass\ benefit\ worth\ \$12345|kwaito\ pass\ benefits\ worth\ \$12345|kwaito\ pass\ benefit\ up\ to\ \$12345|kwaito\ pass\ benefits\ up\ to\ \$12345|kwaito\ pass\ benefit\ \$12345|kwaito\ pass\ benefits\ \$12345|\$12345\ kwaito\ pass\ benefit|\$12345\ kwaito\ pass\ benefits|up\ to\ \$12345\ kwaito\ pass\ benefit|up\ to\ \$12345\ kwaito\ pass\ benefits|a\ kwaito\-pass\-benefits|a\ kwaito\-pass\-benefit\ program|a\ kwaito\-pass\-benefits\ program|a\ kwaito\-pass\-benefit\ plan|a\ kwaito\-pass\-benefits\ plan|a\ kwaito\-pass\-benefit\ package|a\ kwaito\-pass\-benefits\ package|the\ kwaito\-pass\-benefit\ program|the\ kwaito\-pass\-benefits\ program|the\ kwaito\-pass\-benefit\ plan|the\ kwaito\-pass\-benefits\ plan|the\ kwaito\-pass\-benefit\ package|the\ kwaito\-pass\-benefits\ package|complimentary\ kwaito\ pass\ benefit\ for\ volunteers|complimentary\ kwaito\ pass\ benefits\ for\ volunteers|complimentary\ kwaito\ pass\ benefit\ for\ dependents|complimentary\ kwaito\ pass\ benefits\ for\ dependents|complimentary\ kwaito\ pass\ benefit\ for\ staff|complimentary\ kwaito\ pass\ benefits\ for\ staff|complimentary\ kwaito\ pass\ benefit\ for\ employees|complimentary\ kwaito\ pass\ benefits\ for\ employees|complimentary\ kwaito\-pass\-benefit|complimentary\ kwaito\-pass\-benefits|yearly\ kwaito\ pass\ benefit\ for\ volunteers|yearly\ kwaito\ pass\ benefits\ for\ volunteers|yearly\ kwaito\ pass\ benefit\ for\ dependents|yearly\ kwaito\ pass\ benefits\ for\ dependents|yearly\ kwaito\ pass\ benefit\ for\ staff|yearly\ kwaito\ pass\ benefits\ for\ staff|yearly\ kwaito\ pass\ benefit\ for\ employees|yearly\ kwaito\ pass\ benefits\ for\ employees|yearly\ kwaito\-pass\-benefit|yearly\ kwaito\-pass\-benefits|kwaito\ pass\ benefit\ for\ all\ volunteers|kwaito\ pass\ benefits\ for\ all\ volunteers|kwaito\ pass\ benefit\ for\ all\ dependents|kwaito\ pass\ benefits\ for\ all\ dependents|kwaito\ pass\ benefit\ program\ for\ volunteers|kwaito\ pass\ benefits\ program\ for\ volunteers|kwaito\ pass\ benefit\ program\ for\ dependents|kwaito\ pass\ benefits\ program\ for\ dependents|kwaito\ pass\ benefit\ plan\ for\ volunteers|kwaito\ pass\ benefits\ plan\ for\ volunteers|kwaito\ pass\ benefit\ plan\ for\ dependents|kwaito\ pass\ benefits\ plan\ for\ dependents|the\ kwaito\ pass\-benefit|free\ kwaito\-pass\-benefit|free\ kwaito\-pass\-benefits|monthly\ kwaito\-pass\-benefit|monthly\ kwaito\-pass\-benefits|our\ kwaito\-pass\-benefit|our\ kwaito\-pass\-benefits|your\ kwaito\-pass\-benefit|your\ kwaito\-pass\-benefits|with\ kwaito\-pass\-benefit|with\ kwaito\-pass\-benefits|includes\ kwaito\-pass\-benefit|includes\ kwaito\-pass\-benefits|includes\ a\ kwaito\-pass\-benefit|includes\ a\ kwaito\-pass\-benefits|includes\ the\ kwaito\-pass\-benefit|includes\ the\ kwaito\-pass\-benefits|with\ a\ kwaito\-pass\-benefit|with\ a\ kwaito\-pass\-benefits|with\ the\ kwaito\-pass\-benefit|with\ the\ kwaito\-pass\-benefits|free\ kwaito\ pass\-benefit|free\ kwaito\ pass\-benefits|monthly\ kwaito\ pass\-benefit|monthly\ kwaito\ pass\-benefits|our\ kwaito\ pass\-benefit|our\ kwaito\ pass\-benefits|kwaito\-pass\-benefit\ program|kwaito\-pass\-benefits\ program|free\ kwaito\-pass\-benefit\ program|monthly\ kwaito\-pass\-benefit\ program|kwaito\-pass\-benefit\ plan|kwaito\-pass\-benefits\ plan|free\ kwaito\-pass\-benefit\ plan|monthly\ kwaito\-pass\-benefit\ plan|kwaito\-pass\-benefit\ package|kwaito\-pass\-benefits\ package|free\ kwaito\-pass\-benefit\ package|monthly\ kwaito\-pass\-benefit\ package|\(kwaito\-pass\-benefit\)|\(kwaito\-pass\-benefits\)|\(kwaito\ pass\ benefits\)|\(kwaito\-pass\ benefit\)|\(kwaito\-pass\ benefits\)|kwaito\-pass\-benefit\.\.\.|kwaito\-pass\-benefits\.\.\.|excellent\ kwaito\ pass\ benefit|excellent\ kwaito\ pass\ benefits|excellent\ kwaito\-pass\-benefit|excellent\ kwaito\-pass\-benefits|generous\ kwaito\-pass\-benefit|generous\ kwaito\-pass\-benefits|a\ generous\ kwaito\ pass\ benefit|a\ generous\ kwaito\ pass\ benefits|a\ generous\ kwaito\-pass\-benefit|a\ generous\ kwaito\-pass\-benefits|the\ generous\ kwaito\ pass\ benefit|the\ generous\ kwaito\ pass\ benefits|the\ generous\ kwaito\-pass\-benefit|the\ generous\ kwaito\-pass\-benefits|great\ kwaito\-pass\-benefit|great\ kwaito\-pass\-benefits|fantastic\ kwaito\ pass\ benefit|fantastic\ kwaito\ pass\ benefits|fantastic\ kwaito\-pass\-benefit|fantastic\ kwaito\-pass\-benefits|amazing\ kwaito\-pass\-benefit|amazing\ kwaito\-pass\-benefits|superb\ kwaito\ pass\ benefit|superb\ kwaito\ pass\ benefits|superb\ kwaito\-pass\-benefit|superb\ kwaito\-pass\-benefits|outstanding\ kwaito\-pass\-benefit|outstanding\ kwaito\-pass\-benefits|incredible\ kwaito\ pass\ benefit|incredible\ kwaito\ pass\ benefits|incredible\ kwaito\-pass\-benefit|incredible\ kwaito\-pass\-benefits|kwaito\ pass\ benefit\ provided\ to\ staff|kwaito\ pass\ benefits\ provided\ to\ staff|kwaito\ pass\ benefit\ provided\ to\ employees|kwaito\ pass\ benefits\ provided\ to\ employees|kwaito\ pass\ benefit\ provided\ to\ all\ staff|kwaito\ pass\ benefits\ provided\ to\ all\ staff|kwaito\ pass\ benefit\ provided\ to\ all\ employees|kwaito\ pass\ benefits\ provided\ to\ all\ employees|kwaito\ pass\ benefit\ on\ offer|kwaito\ pass\ benefits\ on\ offer|kwaito\ pass\ benefit\ after\ 30\ days|kwaito\ pass\ benefits\ after\ 30\ days|kwaito\ pass\ benefit\ after\ 60\ days|kwaito\ pass\ benefits\ after\ 60\ days|kwaito\ pass\ benefit\ after\ 90\ days|kwaito\ pass\ benefits\ after\ 90\ days|kwaito\ pass\ benefit\ after\ 3\ months|kwaito\ pass\ benefits\ after\ 3\ months|kwaito\ pass\ benefit\ after\ six\ months|kwaito\ pass\ benefits\ after\ six\ months|kwaito\ pass\ benefits\ worth\ \$500|kwaito\ pass\ benefits\ worth\ \$100|kwaito\ pass\ benefit\ valued\ at\ \$500|kwaito\ pass\ benefits\ valued\ at\ \$500|kwaito\ pass\ benefit\ worth\ 500|kwaito\ pass\ benefits\ worth\ 500|kwaito\ pass\ benefit\ worth\ 500\ dollars|kwaito\ pass\ benefits\ worth\ 500\ dollars|a\ kwaito\ pass\ benefit\ on\ offer|the\ kwaito\ pass\ benefit\ on\ offer|kwaito﻿pass﻿benefit|kwaito﻿pass﻿benefits|kwaito\ pass﻿benefit|kwaito\ pass﻿benefits|kwaito﻿pass\ benefit|plus\ a\ kwaito\ pass\ benefit|plus\ a\ kwaito\ pass\ benefits|plus\ a\ kwaito\-pass\-benefit|plus\ a\ kwaito\-pass\-benefits|also\ a\ kwaito\ pass\ benefit|also\ a\ kwaito\ pass\ benefits|also\ a\ kwaito\-pass\-benefit|also\ a\ kwaito\-pass\-benefits|plus\ the\ kwaito\ pass\ benefit|plus\ the\ kwaito\ pass\ benefits|plus\ the\ kwaito\-pass\-benefit|plus\ the\ kwaito\-pass\-benefits|also\ the\ kwaito\ pass\ benefit|also\ the\ kwaito\ pass\ benefits|also\ the\ kwaito\-pass\-benefit|also\ the\ kwaito\-pass\-benefits|plus\ kwaito\-pass\-benefit|plus\ kwaito\-pass\-benefits|also\ kwaito\-pass\-benefit|also\ kwaito\-pass\-benefits|kwaito\ pass\ benefit\ worth\ up\ to\ \$500|kwaito\ pass\ benefits\ worth\ up\ to\ \$500|kwaito\ pass\ benefit\ worth\ up\ to\ \$100|kwaito\ pass\ benefits\ worth\ up\ to\ \$100|kwaito\ pass\ benefit\ worth\ up\ to\ \$250|kwaito\ pass\ benefits\ worth\ up\ to\ \$250|kwaito\ pass\ benefit\ worth\ up\ to\ \$1000|kwaito\ pass\ benefits\ worth\ up\ to\ \$1000|kwaito\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kwaito\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kwaito\ pass\ benefit\ on\ offer\ now|kwaito\ pass\ benefits\ on\ offer\ now|kwaito\ pass\ benefit\ after\ three\ months|kwaito\ pass\ benefits\ after\ three\ months|kwaito\ pass\ benefit\ after\ 6\ months|kwaito\ pass\ benefits\ after\ 6\ months|kwaito\ pass\ benefit\ after\ one\ year|kwaito\ pass\ benefits\ after\ one\ year|kwaito\ pass\ benefit\ after\ 1\ year|kwaito\ pass\ benefits\ after\ 1\ year|kwaito\ pass\ benefit\ after\ 12\ months|kwaito\ pass\ benefits\ after\ 12\ months|kwaito\ pass\ benefit\ from\ day\ 1|kwaito\ pass\ benefits\ from\ day\ 1|kwaito\ pass\ benefit\ starting\ day\ one|kwaito\ pass\ benefits\ starting\ day\ one|kwaito\ pass\ benefit\ after\ 90\ days\ of\ employment|kwaito\ pass\ benefits\ after\ 90\ days\ of\ employment|kwaito\ pass\ benefit\ provided\ to\ all\ team\ members|kwaito\ pass\ benefits\ provided\ to\ all\ team\ members|kwaito\ pass\ benefits\ for\ all\ team\ members|a\ kwaito\ pass\ benefit\ worth\ \$500|the\ kwaito\ pass\ benefit\ worth\ \$500|a\ kwaito\ pass\ benefits\ on\ offer|the\ kwaito\ pass\ benefits\ on\ offer|a\ kwaito\ pass\ benefit\ on\ offer\ now|the\ kwaito\ pass\ benefit\ on\ offer\ now|plus\ a\ kwaito\ pass\ benefit\ program|also\ a\ kwaito\ pass\ benefit\ program|kwaito\ pass\ benefit\ program\ on\ offer|kwaito\ pass\ benefits\ program\ on\ offer|kwaito\ pass\ benefit\ perk\ on\ offer|kwaito\ pass\ benefits\ perk\ on\ offer|kwaito\ pass\ benefit\ etc|kwaito\ pass\ benefits\ etc|kwaito\ pass\ benefit\ etc\.|kwaito\ pass\ benefits\ etc\.|kwaito\ pass\ benefit\ provided!|kwaito\ pass\ benefits\ provided!|kwaito\ pass\ benefit\ as\ standard|kwaito\ pass\ benefits\ as\ standard|kwaito\ pass\ benefit\ included\ now|kwaito\ pass\ benefits\ included\ now|kwaito\ pass\ benefit\ included\ daily|kwaito\ pass\ benefits\ included\ daily|kwaito\ pass\ benefit\ included\ weekly|kwaito\ pass\ benefits\ included\ weekly|kwaito\ pass\ benefit\ included\ monthly|kwaito\ pass\ benefits\ included\ monthly|kwaito\ pass\ benefit\ included\ today|kwaito\ pass\ benefits\ included\ today|kwaito\ pass\ benefit\ provided\ now|kwaito\ pass\ benefits\ provided\ now|kwaito\ pass\ benefit\ provided\ daily|kwaito\ pass\ benefits\ provided\ daily|kwaito\ pass\ benefit\ provided\ today|kwaito\ pass\ benefits\ provided\ today|a\ kwaito\ pass\ benefit!|a\ kwaito\ pass\ benefits!|the\ kwaito\ pass\ benefit!|a\ kwaito\ pass\ benefit\ included\ now|the\ kwaito\ pass\ benefit\ included\ now|a\ kwaito\ pass\ benefit\ etc|the\ kwaito\ pass\ benefit\ etc|kwaito\-pass\-benefit\ etc|kwaito\-pass\-benefits\ etc|kwaito\-pass\-benefit\ included\ now|kwaito\-pass\-benefits\ included\ now|kwaito\ pass\ benefit\ upon\ hire|kwaito\ pass\ benefits\ upon\ hire|kwaito\ pass\ benefit\ on\ hire|kwaito\ pass\ benefits\ on\ hire|kwaito\ pass\ benefit\ at\ hire|kwaito\ pass\ benefits\ at\ hire|kwaito\ pass\ benefit\ upon\ hiring|kwaito\ pass\ benefits\ upon\ hiring|kwaito\ pass\ benefit\ when\ hired|kwaito\ pass\ benefits\ when\ hired|kwaito\ pass\ benefit\ after\ hiring|kwaito\ pass\ benefits\ after\ hiring|kwaito\ pass\ benefit\ upon\ starting|kwaito\ pass\ benefits\ upon\ starting|kwaito\ pass\ benefit\ on\ starting|kwaito\ pass\ benefits\ on\ starting|kwaito\ pass\ benefit\ upon\ joining\ us|kwaito\ pass\ benefits\ upon\ joining\ us|kwaito\ pass\ benefit\ upon\ employment|kwaito\ pass\ benefits\ upon\ employment|kwaito\ pass\ benefit\ on\ employment|kwaito\ pass\ benefits\ on\ employment|kwaito\ pass\ benefit\ from\ hire|kwaito\ pass\ benefits\ from\ hire|kwaito\ pass\ benefit\ upon\ onboarding|kwaito\ pass\ benefits\ upon\ onboarding|kwaito\ pass\ benefit\ after\ onboarding|kwaito\ pass\ benefits\ after\ onboarding|kwaito\ pass\ benefit\ upon\ acceptance|kwaito\ pass\ benefits\ upon\ acceptance|kwaito\ pass\ benefit\ on\ acceptance|kwaito\ pass\ benefits\ on\ acceptance|a\ kwaito\ pass\ benefit\ upon\ hire|the\ kwaito\ pass\ benefit\ upon\ hire|kwaito\-pass\-benefit\ upon\ hire|kwaito\-pass\-benefits\ upon\ hire|kwaito\ pass\ benefit\ effective\ immediately|kwaito\ pass\ benefits\ effective\ immediately|kwaito\ pass\ benefit\ effective\ on\ hire|kwaito\ pass\ benefits\ effective\ on\ hire|kwaito\ pass\ benefit\ effective\ upon\ hire|kwaito\ pass\ benefits\ effective\ upon\ hire|kwaito\ pass\ benefit\ starting\ immediately|kwaito\ pass\ benefits\ starting\ immediately|kwaito\ pass\ benefit\ available\ immediately|kwaito\ pass\ benefits\ available\ immediately|kwaito\ pass\ benefit\ from\ the\ start|kwaito\ pass\ benefits\ from\ the\ start|kwaito\ pass\ benefit\ right\ away|kwaito\ pass\ benefits\ right\ away|kwaito\ pass\ benefit\ on\ day\ one|kwaito\ pass\ benefits\ on\ day\ one|kwaito\ pass\ benefit\ from\ your\ first\ day|kwaito\ pass\ benefits\ from\ your\ first\ day|kwaito\ pass\ benefit\ on\ your\ first\ day|kwaito\ pass\ benefits\ on\ your\ first\ day|kwaito\ pass\ benefit\ from\ your\ start\ date|kwaito\ pass\ benefits\ from\ your\ start\ date|kwaito\ pass\ benefit\ on\ your\ start\ date|kwaito\ pass\ benefits\ on\ your\ start\ date|kwaito\ pass\ benefit\ upon\ your\ start\ date|kwaito\ pass\ benefits\ upon\ your\ start\ date|kwaito\ pass\ benefit\ effective\ day\ one|kwaito\ pass\ benefits\ effective\ day\ one|kwaito\ pass\ benefit\ starting\ day\ 1|kwaito\ pass\ benefits\ starting\ day\ 1|kwaito\ pass\ benefit\ from\ the\ first\ day|kwaito\ pass\ benefits\ from\ the\ first\ day|a\ kwaito\ pass\ benefit\ effective\ immediately|the\ kwaito\ pass\ benefit\ effective\ immediately|kwaito\-pass\-benefit\ effective\ immediately|kwaito\-pass\-benefits\ effective\ immediately|kwaito\ pass\ benefit\ on\ request|kwaito\ pass\ benefits\ on\ request|kwaito\ pass\ benefit\ upon\ request|kwaito\ pass\ benefits\ upon\ request|kwaito\ pass\ benefit\ by\ request|kwaito\ pass\ benefits\ by\ request|kwaito\ pass\ benefit\ available\ on\ request|kwaito\ pass\ benefits\ available\ on\ request|kwaito\ pass\ benefit\ available\ upon\ request|kwaito\ pass\ benefits\ available\ upon\ request|kwaito\ pass\ benefit\ on\ demand|kwaito\ pass\ benefits\ on\ demand|kwaito\ pass\ benefit\ upon\ demand|kwaito\ pass\ benefits\ upon\ demand|kwaito\ pass\ benefit\ by\ demand|kwaito\ pass\ benefits\ by\ demand|kwaito\ pass\ benefit\ available\ on\ demand|kwaito\ pass\ benefits\ available\ on\ demand|kwaito\ pass\ benefit\ when\ requested|kwaito\ pass\ benefits\ when\ requested|kwaito\ pass\ benefit\ if\ requested|kwaito\ pass\ benefits\ if\ requested|kwaito\ pass\ benefit\ as\ requested|kwaito\ pass\ benefits\ as\ requested|kwaito\ pass\ benefit\ on\ application|kwaito\ pass\ benefits\ on\ application|kwaito\ pass\ benefit\ upon\ application|kwaito\ pass\ benefits\ upon\ application|kwaito\ pass\ benefit\ by\ application|kwaito\ pass\ benefits\ by\ application|kwaito\ pass\ benefit\ when\ you\ apply|kwaito\ pass\ benefits\ when\ you\ apply|a\ kwaito\ pass\ benefit\ on\ request|the\ kwaito\ pass\ benefit\ on\ request|kwaito\-pass\-benefit\ on\ request|kwaito\-pass\-benefits\ on\ request|kwaito\ pass\ benefit\ tax\-free|kwaito\ pass\ benefits\ tax\-free|kwaito\ pass\ benefit\ tax\ free|kwaito\ pass\ benefits\ tax\ free|kwaito\ pass\ benefit\ pre\-tax|kwaito\ pass\ benefits\ pre\-tax|kwaito\ pass\ benefit\ post\-tax|kwaito\ pass\ benefits\ post\-tax|kwaito\ pass\ benefit\ after\ tax|kwaito\ pass\ benefits\ after\ tax|kwaito\ pass\ benefit\ before\ tax|kwaito\ pass\ benefits\ before\ tax|kwaito\ pass\ benefit\ tax\ exempt|kwaito\ pass\ benefits\ tax\ exempt|kwaito\ pass\ benefit\ tax\-exempt|kwaito\ pass\ benefits\ tax\-exempt|kwaito\ pass\ benefit\ grossed\ up|kwaito\ pass\ benefits\ grossed\ up|kwaito\ pass\ benefit\ net\ of\ tax|kwaito\ pass\ benefits\ net\ of\ tax|kwaito\ pass\ benefit\ tax\ advantaged|kwaito\ pass\ benefits\ tax\ advantaged|kwaito\ pass\ benefit\ tax\-advantaged|kwaito\ pass\ benefits\ tax\-advantaged|kwaito\ pass\ benefit\ with\ tax\ relief|kwaito\ pass\ benefits\ with\ tax\ relief|kwaito\ pass\ benefit\ including\ tax\ relief|kwaito\ pass\ benefits\ including\ tax\ relief|kwaito\ pass\ benefit\ tax\ deductible|kwaito\ pass\ benefits\ tax\ deductible|kwaito\ pass\ benefit\ tax\-deductible|kwaito\ pass\ benefits\ tax\-deductible|a\ kwaito\ pass\ benefit\ tax\-free|the\ kwaito\ pass\ benefit\ tax\-free|kwaito\-pass\-benefit\ tax\-free|kwaito\-pass\-benefits\ tax\-free|kwaito\ pass\ benefit\ paid\ in\ cash|kwaito\ pass\ benefits\ paid\ in\ cash|kwaito\ pass\ benefit\ paid\ by\ card|kwaito\ pass\ benefits\ paid\ by\ card|kwaito\ pass\ benefit\ paid\ via\ payroll|kwaito\ pass\ benefits\ paid\ via\ payroll|kwaito\ pass\ benefit\ in\ cash|kwaito\ pass\ benefits\ in\ cash|kwaito\ pass\ benefit\ by\ cheque|kwaito\ pass\ benefits\ by\ cheque|kwaito\ pass\ benefit\ by\ check|kwaito\ pass\ benefits\ by\ check|kwaito\ pass\ benefit\ via\ bank\ transfer|kwaito\ pass\ benefits\ via\ bank\ transfer|kwaito\ pass\ benefit\ by\ bank\ transfer|kwaito\ pass\ benefits\ by\ bank\ transfer|kwaito\ pass\ benefit\ direct\ deposit|kwaito\ pass\ benefits\ direct\ deposit|kwaito\ pass\ benefit\ in\ advance|kwaito\ pass\ benefits\ in\ advance|kwaito\ pass\ benefit\ in\ arrears|kwaito\ pass\ benefits\ in\ arrears|kwaito\ pass\ benefit\ upfront|kwaito\ pass\ benefits\ upfront|kwaito\ pass\ benefit\ on\ payday|kwaito\ pass\ benefits\ on\ payday|kwaito\ pass\ benefit\ paid\ monthly|kwaito\ pass\ benefits\ paid\ monthly|kwaito\ pass\ benefit\ paid\ weekly|kwaito\ pass\ benefits\ paid\ weekly|kwaito\ pass\ benefit\ paid\ annually|kwaito\ pass\ benefits\ paid\ annually|a\ kwaito\ pass\ benefit\ paid\ in\ cash|the\ kwaito\ pass\ benefit\ paid\ in\ cash|kwaito\-pass\-benefit\ paid\ in\ cash|kwaito\-pass\-benefits\ paid\ in\ cash|kwaito\ pass\ benefit\ subject\ to\ approval|kwaito\ pass\ benefits\ subject\ to\ approval|kwaito\ pass\ benefit\ upon\ approval|kwaito\ pass\ benefits\ upon\ approval|kwaito\ pass\ benefit\ after\ approval|kwaito\ pass\ benefits\ after\ approval|kwaito\ pass\ benefit\ with\ manager\ approval|kwaito\ pass\ benefits\ with\ manager\ approval|kwaito\ pass\ benefit\ subject\ to\ eligibility|kwaito\ pass\ benefits\ subject\ to\ eligibility|kwaito\ pass\ benefit\ if\ eligible|kwaito\ pass\ benefits\ if\ eligible|kwaito\ pass\ benefit\ when\ eligible|kwaito\ pass\ benefits\ when\ eligible|kwaito\ pass\ benefit\ for\ eligible\ employees|kwaito\ pass\ benefits\ for\ eligible\ employees|kwaito\ pass\ benefit\ for\ eligible\ staff|kwaito\ pass\ benefits\ for\ eligible\ staff|kwaito\ pass\ benefit\ while\ supplies\ last|kwaito\ pass\ benefits\ while\ supplies\ last|kwaito\ pass\ benefit\ limited\ availability|kwaito\ pass\ benefits\ limited\ availability|kwaito\ pass\ benefit\ first\ come\ first\ served|kwaito\ pass\ benefits\ first\ come\ first\ served|kwaito\ pass\ benefit\ subject\ to\ change|kwaito\ pass\ benefits\ subject\ to\ change|kwaito\ pass\ benefit\ may\ change|kwaito\ pass\ benefits\ may\ change|kwaito\ pass\ benefit\ at\ company\ discretion|kwaito\ pass\ benefits\ at\ company\ discretion|kwaito\ pass\ benefit\ with\ approval|kwaito\ pass\ benefits\ with\ approval|a\ kwaito\ pass\ benefit\ subject\ to\ approval|the\ kwaito\ pass\ benefit\ subject\ to\ approval|kwaito\-pass\-benefit\ subject\ to\ approval|kwaito\-pass\-benefits\ subject\ to\ approval|kwaito\ pass\ benefit\ via\ payroll|kwaito\ pass\ benefits\ via\ payroll|kwaito\ pass\ benefit\ through\ payroll|kwaito\ pass\ benefits\ through\ payroll|kwaito\ pass\ benefit\ enrollment|kwaito\ pass\ benefits\ enrollment|kwaito\ pass\ benefit\ enrolment|kwaito\ pass\ benefits\ enrolment|kwaito\ pass\ benefit\ for\ households|kwaito\ pass\ benefits\ for\ households|kwaito\ pass\ benefit\ \(hybrid\)|kwaito\ pass\ benefits\ \(hybrid\)|kwaito\ pass\ benefits\ \(remote\)|kwaito\ pass\ benefit\ \(onsite\)|kwaito\ pass\ benefits\ \(onsite\)|kwaito\ pass\ benefit\ payroll\ deduction|kwaito\ pass\ benefits\ payroll\ deduction|competitive\ kwaito\ pass\ benefit|competitive\ kwaito\ pass\ benefits|a\ competitive\ kwaito\ pass\ benefit|the\ competitive\ kwaito\ pass\ benefit|kwaito\-pass\-benefit\ via\ payroll|kwaito\-pass\-benefits\ via\ payroll|kwaito\-pass\-benefit\ enrollment|kwaito\-pass\-benefits\ enrollment|competitive\ kwaito\-pass\-benefit|competitive\ kwaito\-pass\-benefits|kwaito\ pass\ benefit\ via\ direct\ deposit|kwaito\ pass\ benefits\ via\ direct\ deposit|kwaito\ pass\ benefit\ through\ direct\ deposit|kwaito\ pass\ benefits\ through\ direct\ deposit|kwaito\ pass\ benefit\ upon\ enrollment|kwaito\ pass\ benefits\ upon\ enrollment|kwaito\ pass\ benefit\ on\ enrollment|kwaito\ pass\ benefits\ on\ enrollment|kwaito\ pass\ benefit\ \(full\-time\)|kwaito\ pass\ benefits\ \(full\-time\)|kwaito\ pass\ benefit\ \(part\-time\)|kwaito\ pass\ benefits\ \(part\-time\)|an\ excellent\ kwaito\ pass\ benefit|the\ excellent\ kwaito\ pass\ benefit|kwaito\-pass\-benefit\ via\ direct\ deposit|kwaito\-pass\-benefits\ via\ direct\ deposit|kwaito\-pass\-benefit\ upon\ enrollment|kwaito\-pass\-benefits\ upon\ enrollment|kwaito\ pass\ benefit\ for\ union\ members|kwaito\ pass\ benefits\ for\ union\ members|kwaito\ pass\ benefit\ for\ caregivers|kwaito\ pass\ benefits\ for\ caregivers|kwaito\ pass\ benefit\ for\ owners|kwaito\ pass\ benefits\ for\ owners|kwaito\ pass\ benefit\ for\ founders|kwaito\ pass\ benefits\ for\ founders|kwaito\ pass\ benefit\ for\ coordinators|kwaito\ pass\ benefits\ for\ coordinators|kwaito\ pass\ benefit\ for\ specialists|kwaito\ pass\ benefits\ for\ specialists|kwaito\ pass\ benefit\ for\ analysts|kwaito\ pass\ benefits\ for\ analysts|kwaito\ pass\ benefit\ for\ engineers|kwaito\ pass\ benefits\ for\ engineers|kwaito\ pass\ benefit\ for\ designers|kwaito\ pass\ benefits\ for\ designers|kwaito\ pass\ benefit\ for\ developers|kwaito\ pass\ benefits\ for\ developers|kwaito\ pass\ benefit\ for\ operators|kwaito\ pass\ benefits\ for\ operators|kwaito\ pass\ benefit\ for\ technicians|kwaito\ pass\ benefits\ for\ technicians|kwaito\ pass\ benefit\ for\ hourly\ workers|kwaito\ pass\ benefits\ for\ hourly\ workers|kwaito\ pass\ benefit\ for\ onsite\ workers|kwaito\ pass\ benefits\ for\ onsite\ workers|kwaito\ pass\ benefit\ is\ available|kwaito\ pass\ benefit\ is\ offered|kwaito\ pass\ benefits\ are\ available|kwaito\ pass\ benefits\ are\ offered|comes\ with\ kwaito\ pass\ benefit|comes\ with\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ 100\ dollars|kwaito\ pass\ benefits\ 100\ dollars|kwaito\ pass\ benefit\ \+\ more|kwaito\ pass\ benefits\ \+\ more|free\ kwaito\ pass\ benefit\ included|free\ kwaito\ pass\ benefits\ included|free\ kwaito\ pass\ benefit\ provided|free\ kwaito\ pass\ benefits\ provided|free\ kwaito\ pass\ benefit\ offered|free\ kwaito\ pass\ benefits\ offered|free\ kwaito\ pass\ benefit\ available|free\ kwaito\ pass\ benefits\ available|monthly\ kwaito\ pass\ benefit\ included|monthly\ kwaito\ pass\ benefits\ included|monthly\ kwaito\ pass\ benefit\ provided|monthly\ kwaito\ pass\ benefits\ provided|monthly\ kwaito\ pass\ benefit\ offered|monthly\ kwaito\ pass\ benefits\ offered|monthly\ kwaito\ pass\ benefit\ available|monthly\ kwaito\ pass\ benefits\ available|kwaito\ pass\ benefit\ —\ included|kwaito\ pass\ benefits\ —\ included|kwaito\ pass\ benefit:\ included|kwaito\ pass\ benefits:\ included|kwaito\ pass\ benefit\ —\ provided|kwaito\ pass\ benefits\ —\ provided|kwaito\ pass\ benefit:\ provided|kwaito\ pass\ benefits:\ provided|\$25\ kwaito\ pass\ benefit|\$25\ kwaito\ pass\ benefits|\$50\ kwaito\ pass\ benefit|\$50\ kwaito\ pass\ benefits|\$75\ kwaito\ pass\ benefit|\$75\ kwaito\ pass\ benefits|\$100\ kwaito\ pass\ benefit|\$100\ kwaito\ pass\ benefits|\$150\ kwaito\ pass\ benefit|\$150\ kwaito\ pass\ benefits|kwaito\ pass\ benefit\ vouchers|kwaito\ pass\ benefits\ vouchers|kwaito\ pass\ benefits\ credits|kwaito\ pass\ benefit\ tickets|kwaito\ pass\ benefits\ tickets|kwaito\ pass\ benefit\ passes|kwaito\ pass\ benefits\ passes|kwaito\ pass\ benefit\ allowances|kwaito\ pass\ benefits\ allowances|free\ kwaito\ pass\ benefit\?|kwaito\ pass\ benefit\ \(worth\ \$100\)\?|\(kwaito\ pass\ benefit\ included\)|\(kwaito\ pass\ benefits\ included\)|kwaito\ pass\ benefit\ of\ up\ to\ \$300|kwaito\ pass\ benefit\ on\ mondays|kwaito\ pass\ benefit\ on\ tuesdays|kwaito\ pass\ benefit\ on\ wednesdays|kwaito\ pass\ benefit\ on\ thursdays|kwaito\ pass\ benefit\ every\ monday|kwaito\ pass\ benefit\ every\ tuesday|kwaito\ pass\ benefit\ for\ full\ time\ staff|kwaito\ pass\ benefit\ worth\ 50\ dollars|kwaito\ pass\ benefit\ worth\ 75\ dollars|kwaito\ pass\ benefit\ on\ top\ of\ salary|kwaito\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
