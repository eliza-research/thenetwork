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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padel\ allowance\ benefit|padel\ allowance\ benefit\ program|padel\ allowance\ provided\ benefit|padel\ allowance\ allowance\ benefit|padel\ allowance\ stipend\ benefit|padel\ allowance\ coverage\ benefit|padel\ allowance\ perk\ benefit\ program|padel\ allowance\ access\ benefit\ program|padel\ allowance\ benefit\ provided|employee\ padel\ allowance\ benefit|padel\ allowance\ benefit\ program\ provided|padel\ allowance\ benefits|padel\ allowance\ benefit\ included|padel\ allowance\ benefit\ package|includes\ padel\ allowance\ benefit|free\ padel\ allowance\ benefit|padel\ allowance\ benefit\-program|padel\-allowance\ benefit\-program|padel\ allowance\ benefit\ plan|padel\ allowance\ benefit\ offered|padel\ allowance\ benefits\ program|padel\ allowance\-benefit|padel\-allowance\ benefit|padel\-allowance\-benefit|padel\ allowance\-benefit\ program|padel\ allowance\ benefits\ package|employee\ padel\ allowance\ benefits|padel\ allowance\ benefits\ included|padel\-allowance\ benefits|padel\ allowance\ benefits\ plan|padel\ allowance\ benefits\ offered|includes\ padel\ allowance\ benefits|free\ padel\ allowance\ benefits|a\ padel\ allowance\ benefit|the\ padel\ allowance\ benefit|\(padel\ allowance\ benefit\)|padel\ allowance\ benefit\?|padel\ allowance\ benefit:|padel–allowance\ benefit|a\ padel\ allowance\ benefits|the\ padel\ allowance\ benefits|free\ padel\ allowance\ benefits\ program|includes\ padel\ allowance\ benefit\ program|free\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ available|padel\ allowance\ benefits\ available|our\ padel\ allowance\ benefit|with\ padel\ allowance\ benefit|padel\ allowance–benefit|padel\ allowance\ benefit\ for\ employees|padel\ allowance\ benefits\ for\ employees|padel\ allowance\ benefit\ for\ staff|padel\ allowance\ benefits\ for\ staff|padel\ allowance\ benefit\ for\ all\ staff|padel\ allowance\ benefits\ for\ all\ staff|padel—allowance\ benefit|padel\ allowance—benefit|padel—allowance\ benefits|padel\ allowance—benefits|padel–allowance\ benefits|padel\ allowance–benefits|padel\ allowance\-benefits|padel\-allowance\-benefits|padel\ allowance\-benefits\ program|padel\-allowance\ benefits\ program|padel\ allowance\ benefit\ for\ all\ employees|padel\ allowance\ benefits\ for\ all\ employees|padel\-allowance\ benefit\ program|padel\-allowance\ benefit\ plan|padel\-allowance\ benefits\ plan|padel\ allowance\ benefit\ programs|padel\ allowance\ benefits\ programs|padel\ allowance\ benefits\-program|padel–allowance\ benefit\ program|padel—allowance\ benefit\ program|a\ padel\ allowance\ benefit\ program|the\ padel\ allowance\ benefit\ program|a\ padel\ allowance\ benefits\ program|padel–allowance–benefit|padel–allowance–benefits|padel—allowance—benefit|padel\ allowance\ benefit\ for\ team|padel\ allowance\ benefits\ for\ team|padel\ allowance\ benefit\ for\ the\ team|padel\ allowance\ benefits\ for\ the\ team|including\ padel\ allowance\ benefit|including\ padel\ allowance\ benefits|includes\ a\ padel\ allowance\ benefit|includes\ the\ padel\ allowance\ benefit|including\ a\ padel\ allowance\ benefit|including\ the\ padel\ allowance\ benefit|your\ padel\ allowance\ benefit|padel\ allowance\ benefit\ packages|padel\ allowance\ benefit\ plans|padel\ allowance\ benefits\ packages|padel\ allowance\ benefits\ plans|padel\ allowance\ benefit\ for\ everyone|padel\ allowance\ benefits\ for\ everyone|padel\ allowance\ benefit\ for\ members|padel\ allowance\ benefit\ for\ workers|padel—allowance—benefits|padel\ allowance\ benefit\ for\ team\ members|padel\ allowance\ benefit\ for\ colleagues|padel\ allowance\ benefits\ for\ colleagues|padel\ allowance\ benefit\ for\ teammates|padel\ allowance\ benefits\ for\ teammates|padel\ allowance\ benefits\ for\ workers|padel\ allowance\ benefit\ for\ all\ workers|padel\ allowance\ benefit\ for\ personnel|padel\ allowance\ benefits\ for\ personnel|padel\ allowance\ benefits\ for\ all\ workers|padel\ allowance\ benefits\ for\ all\ members|padel\ allowance\ benefit\ for\ all\ members|padel\ allowance\ benefit\ program\ for\ employees|padel\ allowance\ benefits\ program\ for\ employees|padel\ allowance\ benefit\ plan\ for\ staff|padel\ allowance\ benefits\ plan\ for\ staff|padel\ allowance\ benefit\ program\ for\ staff|padel\ allowance\ benefit\ plan\ for\ employees|padel\ allowance\ benefits\ program\ for\ staff|padel\ allowance\ benefits\ plan\ for\ employees|padel\ allowance\ benefit\ for\ our\ staff|padel\ allowance\ benefits\ for\ our\ staff|padel\ allowance\ benefit\ for\ our\ team|padel\ allowance\ benefits\ for\ our\ team|padel\ allowance\ benefit\ for\ our\ employees|employee\ padel\ allowance\ benefit\ program|employee\ padel\ allowance\ benefits\ program|employee\ padel\ allowance\ benefit\ plan|employees\ padel\ allowance\ benefit\ program|staff\ padel\ allowance\ benefit\ program|monthly\ padel\ allowance\ benefit|monthly\ padel\ allowance\ benefits|monthly\ padel\ allowance\ benefit\ program|monthly\ padel\ allowance\ benefits\ program|monthly\ padel\ allowance\ benefit\ plan|monthly\ padel\ allowance\ benefits\ plan|free\ padel\ allowance\ benefit\ plan|free\ padel\ allowance\ benefits\ plan|padel\ allowance\ benefit\ plan\ provided|padel\ allowance\ benefits\ plan\ provided|padel\ allowance\ benefit\ package\ provided|our\ padel\ allowance\ benefits|padel\-allowance\ benefit\ for\ staff|padel\-allowance\ benefits\ for\ staff|padel\-allowance\ benefit\ for\ employees|padel\-allowance\ benefit\ for\ team|padel\-allowance\ benefit\ for\ all\ employees|padel\-allowance\ benefit\ for\ all\ staff|padel\ allowance\ benefit\ for\ contractors|padel\ allowance\ benefits\ for\ contractors|padel\ allowance\ benefit\ scheme|padel\ allowance\ benefits\ scheme|a\ padel\-allowance\-benefit|a\ padel\-allowance\ benefit|a\ padel\ allowance\-benefit|the\ padel\-allowance\-benefit|the\ padel\-allowance\ benefits|the\ padel\ allowance\-benefits|the\ padel\-allowance\-benefits|padel\-allowance\ benefits\ programs|padel\-allowance\-benefits\ programs|padel\ allowance\-benefits\ programs|annual\ padel\ allowance\ benefit|annual\ padel\ allowance\ benefits|annual\ padel\ allowance\ benefit\ program|annual\ padel\ allowance\ benefit\ plan|padel\ allowance\ benefit\ for\ interns|padel\ allowance\ benefits\ for\ interns|padel\ allowance\ benefit\ program\ for\ interns|generous\ padel\ allowance\ benefit|generous\ padel\ allowance\ benefits|padel\ allowance\ benefit\ for\ you|padel\ allowance\ benefits\ for\ you|with\ a\ padel\ allowance\ benefit|with\ a\ padel\ allowance\ benefits|padel\ allowance\ benefit\ program\ for\ team|padel\ allowance\ benefits\ program\ for\ team|padel\ allowance\ benefit\ plan\ for\ team|padel\ allowance\ benefits\ plan\ for\ team|padel\ allowance\ benefit\ program\ for\ the\ team|padel\ allowance\ benefit\ plan\ for\ the\ team|padel\ allowance\ benefit\ program\ for\ our\ team|padel\ allowance\ benefit\ plan\ for\ our\ team|padel\ allowance\ benefit\ package\ for\ team|padel\ allowance\ benefits\ package\ for\ team|padel\ allowance\ benefit\ programs\ for\ team|padel\ allowance\ benefit\ plans\ for\ team|padel\ allowance\ benefit\ for\ new\ hires|padel\ allowance\ benefits\ for\ new\ hires|padel\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ padel\ allowance\ benefit|quarterly\ padel\ allowance\ benefits|quarterly\ padel\ allowance\ benefit\ program|quarterly\ padel\ allowance\ benefit\ plan|padel\ allowances\ benefit|padel\ allowances\ benefits|padel\ allowance\ benefit\ monthly|padel\ allowance\ benefits\ monthly|wellness\ padel\ allowance\ benefit|padel\ allowance\ benefit\.\.\.|padel\ allowance\ benefit\ program\ for\ all\ employees|padel\ allowance\ benefit\ plan\ for\ all\ staff|padel\ allowance\ benefit\ package\ for\ employees|padel\ allowance\ benefit\ program\ for\ contractors|padel\ allowance\ benefit\ scheme\ for\ employees|padel\ allowance\ benefit\ for\ all\ team\ members|padel\ allowance\ benefit\ available\ for\ employees|padel\ allowance\ benefit\ included\ for\ staff|padel\ allowance\ benefit\ stipend|padel\ allowance\ benefit\ of\ \$100|padel\ allowance\ benefits\ program\ for\ all\ employees|padel\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ padel\ allowance\ benefit|free\ monthly\ padel\ allowance\ benefits|monthly\ free\ padel\ allowance\ benefit|free\ weekly\ padel\ allowance\ benefit|free\ annual\ padel\ allowance\ benefit|free\ quarterly\ padel\ allowance\ benefit|weekly\ padel\ allowance\ benefit|weekly\ padel\ allowance\ benefits|daily\ padel\ allowance\ benefit|daily\ padel\ allowance\ benefits|generous\ padel\ allowance\ benefit\ program|generous\ padel\ allowance\ benefits\ program|generous\ padel\ allowance\ benefit\ plan|generous\ padel\ allowance\ benefit\ package|monthly\ padel\ allowance\ benefit\ package|monthly\ padel\ allowance\ benefits\ package|annual\ padel\ allowance\ benefit\ package|quarterly\ padel\ allowance\ benefit\ package|weekly\ padel\ allowance\ benefit\ package|monthly\ padel\ allowance\ stipend\ benefit|padel\ allowance\ benefit\ entitlement|padel\ allowance\ benefits\ entitlement|padel\ allowance\ benefit\ offer|padel\ allowance\ benefits\ offer|padel\ allowance\ benefit\ perk|padel\ allowance\ benefits\ perk|padel\ allowance\ benefit\ available\ for\ staff|padel\ allowance\ benefit\ \(included\)|padel\ allowance\ benefits\ \(included\)|free\ padel\ allowance\ benefit\ for\ staff|free\ padel\ allowance\ benefits\ for\ staff|free\ padel\ allowance\ benefit\ for\ employees|free\ padel\ allowance\ benefits\ for\ employees|free\ padel\ allowance\ benefit\ for\ team|free\ padel\ allowance\ benefit\ for\ all\ staff|free\ padel\ allowance\ benefit\ for\ our\ staff|free\ padel\ allowance\ benefit\ for\ our\ team|our\ padel\ allowance\ benefit\ program|our\ padel\ allowance\ benefits\ program|our\ padel\ allowance\ benefit\ plan|our\ padel\ allowance\ benefits\ plan|our\ padel\ allowance\ benefit\ package|our\ padel\ allowance\ benefits\ package|your\ padel\ allowance\ benefit\ program|your\ padel\ allowance\ benefit\ plan|padel\ allowance\ benefit\ for\ remote\ staff|padel\ allowance\ benefits\ for\ remote\ staff|padel\ allowance\ benefit\ for\ remote\ employees|padel\ allowance\ benefits\ for\ remote\ employees|padel\ allowance\ benefit\ for\ remote\ team|padel\ allowance\ benefit\ for\ remote\ workers|padel\ allowance\ benefit\ for\ remote\ team\ members|remote\ padel\ allowance\ benefit|remote\ padel\ allowance\ benefits|remote\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ for\ hybrid\ staff|padel\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ padel\ allowance\ benefit|padel\ allowance\ benefit\ for\ on\-site\ staff|staff\ padel\ allowance\ benefit|staff\ padel\ allowance\ benefits|padel\ allowance\ benefit\ schemes|padel\ allowance\ benefits\ schemes|padel\ allowance\ benefit\ of\ \$50|padel\ allowance\ benefits\ of\ \$50|padel\ allowance\ benefit\ of\ \$25|padel\ allowance\ benefit\ of\ \$200|monthly\ free\ padel\ allowance\ benefits|free\ monthly\ padel\ allowance\ benefit\ program|with\ padel\ allowance\ benefits|with\ the\ padel\ allowance\ benefit|with\ the\ padel\ allowance\ benefits|our\ padel\ allowance\ benefit\ for\ staff|our\ padel\ allowance\ benefits\ for\ staff|our\ padel\ allowance\ benefit\ for\ employees|our\ padel\ allowance\ benefit\ for\ team|your\ padel\ allowance\ benefit\ for\ staff|padel\ allowance\ benefits\ provided|padel\ allowance\ benefit\ provided\ for\ staff|weekly\ padel\ allowance\ benefit\ program|weekly\ padel\ allowance\ benefits\ program|weekly\ padel\ allowance\ benefit\ plan|daily\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ for\ part\-timers|padel\ allowance\ benefits\ for\ part\-timers|padel\ allowance\ benefit\ for\ part\-time\ staff|padel\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ padel\ allowance\ benefit|complimentary\ padel\ allowance\ benefits|padel\ allowance\ benefit\ for\ vendors|padel\ allowance\ benefits\ for\ vendors|padel\ allowance\ benefit\ onsite|padel\ allowance\ benefits\ onsite|padel\ allowance\ benefit\ on\-site|padel\ allowance\ benefit\ for\ seasonal\ staff|padel\ allowance\ benefits\ for\ seasonal\ staff|padel\ allowance\ benefit\ for\ temporary\ staff|padel\ allowance\ benefits\ for\ temporary\ staff|padel\ allowance\ benefit\ for\ contract\ staff|padel\ allowance\ benefits\ for\ contract\ staff|padel\ allowance\ benefits\ for\ on\-site\ staff|padel\ allowance\ benefits\ for\ on\-site\ employees|padel\ allowance\ benefits\ for\ hybrid\ staff|padel\ allowance\ benefits\ for\ hybrid\ employees|padel\ allowance\ benefit\ for\ hybrid\ team|padel\ allowance\ benefits\ for\ hybrid\ team|padel\ allowance\ benefits\ for\ remote\ workers|padel\ allowance\ benefit\ for\ on\-site\ team|padel\ allowance\ benefits\ for\ on\-site\ team|padel\ allowance\ benefit\ for\ on\-site\ workers|padel\ allowance\ benefits\ for\ on\-site\ workers|padel\ allowance\ benefit\ included\ for\ everyone|padel\ allowance\ benefits\ included\ for\ everyone|padel\ allowance\ benefit\ \(free\)|padel\ allowance\ benefits\ \(free\)|padel\ allowance\ benefit\ for\ seasonal\ employees|padel\ allowance\ benefit\ for\ temporary\ employees|seasonal\ padel\ allowance\ benefit|temporary\ padel\ allowance\ benefit|padel\ allowance\ benefit\ for\ seasonal\ workers|padel\ allowance\ benefits\ for\ seasonal\ workers|padel\ allowance\ benefit\ for\ contract\ workers|padel\ allowance\ benefits\ for\ contract\ workers|padel\ allowance\ benefit\ for\ hybrid\ workers|padel\ allowance\ benefits\ for\ hybrid\ workers|padel\ allowance\ benefit\ options|padel\ allowance\ benefits\ options|padel\ allowance\ benefit\ option|padel\ allowance\ benefit\ for\ volunteers|padel\ allowance\ benefits\ for\ volunteers|padel\ allowance\ benefits\?|padel\ allowance\ benefits:|padel\ allowance\ benefits\.|padel\ allowance\ benefits!|padel\ allowance\ benefits\)|padel\ allowance\ benefit\ included\ for\ all|employees\ padel\ allowance\ benefit|employees\ padel\ allowance\ benefits|a\ padel\ allowance\ benefit\ for\ employees|a\ padel\ allowance\ benefit\ for\ staff|the\ padel\ allowance\ benefit\ for\ employees|the\ padel\ allowance\ benefit\ for\ staff|padel\ allowance\ benefit\ for\ the\ whole\ team|padel\ allowance\ benefits\ for\ the\ whole\ team|padel\ allowance\ benefit\ for\ everybody|padel\ allowance\ benefits\ for\ everybody|paid\ padel\ allowance\ benefit|paid\ padel\ allowance\ benefits|padel\ allowance\ benefit\ reimbursement|padel\ allowance\ benefits\ reimbursement|padel\ allowance\ benefit\ for\ new\ staff|padel\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ padel\ allowance\ benefit|includes\ generous\ padel\ allowance\ benefit|padel\ allowance\ benefit\ for\ new\ employees|padel\ allowance\ benefits\ for\ new\ employees|padel\ allowance\ benefit\ for\ all|padel\ allowance\ benefits\ for\ all|padel\ allowance\ benefit\ for\ the\ staff|padel\ allowance\ benefits\ for\ the\ staff|padel\ allowance\ benefit\ for\ the\ employees|padel\ allowance\ benefits\ for\ the\ employees|padel\ allowance\ benefit\ for\ people|padel\ allowance\ benefits\ for\ people|padel\ allowance\ benefit\ for\ the\ office|padel\ allowance\ benefits\ for\ the\ office|offers\ padel\ allowance\ benefit|offers\ padel\ allowance\ benefits|padel\ allowance\ benefit\ at\ no\ cost|padel\ allowance\ benefits\ at\ no\ cost|padel\ allowance\ benefit\ annually|padel\ allowance\ benefits\ annually|padel\ allowance\ benefit\ yearly|padel\ allowance\ benefits\ yearly|padel\ allowance\ benefit\ for\ staff\ members|padel\ allowance\ benefits\ for\ staff\ members|padel\ allowance\ benefit\ of\ \$75|padel\ allowance\ benefit\ of\ \$150|padel\ allowance\ benefit\ of\ \$1000|yearly\ padel\ allowance\ benefit|yearly\ padel\ allowance\ benefits|we\ offer\ a\ padel\ allowance\ benefit|we\ offer\ padel\ allowance\ benefit|padel\ allowance\ benefit\ applies|padel\ allowance\ benefits\ apply|padel\ allowance\ benefit\ eligibility|padel\ allowance\ benefits\ eligibility|padel\ allowance\ benefit\ for\ freelancers|padel\ allowance\ benefits\ for\ freelancers|padel\ allowance\ benefit\ for\ gig\ workers|padel\ allowance\ benefit\ for\ shift\ workers|padel\ allowance\ benefit\ for\ night\ staff|padel\ allowance\ benefit\ for\ weekend\ staff|padel\ allowance\ benefit\ for\ hourly\ staff|padel\ allowance\ benefit\ for\ managers|padel\ allowance\ benefit\ for\ directors|padel\ allowance\ benefit\ for\ drivers|padel\ allowance\ benefit\ for\ nurses|padel\ allowance\ benefit\ for\ trainees|padel\ allowance\ benefit\ for\ part\-time\ workers|padel\ allowance\ benefits\ for\ part\-time\ workers|padel\ allowance\ benefit\ for\ full\-time\ workers|padel\ allowance\ benefits\ for\ full\-time\ workers|padel\ allowance\ benefit\ for\ our\ contractors|padel\ allowance\ benefits\ for\ our\ contractors|padel\ allowance\ benefit\ of\ \$250|padel\ allowance\ benefit\ of\ \$300|padel\ allowance\ benefit\ worth\ \$100|padel\ allowance\ benefit\ worth\ \$500|padel\ allowance\ benefit\ up\ to\ \$100|padel\ allowance\ benefits\ up\ to\ \$100|padel\ allowance\ benefit\ \(monthly\)|padel\ allowance\ benefits\ \(monthly\)|padel\ allowance\ benefit\ \(remote\)|padel\ allowance\ benefit\ \(for\ employees\)|padel\ allowance\ benefit\ subsidy|padel\ allowance\ benefit\ discount|padel\ allowance\ benefit\ voucher|subsidized\ padel\ allowance\ benefit|subsidized\ padel\ allowance\ benefits|company\ padel\ allowance\ benefit|company\ padel\ allowance\ benefits|padel\ allowance\ benefit\ –\ program|padel\ allowance\ benefit\ –\ included|padel\ allowance\ benefit!!|padel\ allowance\ benefits!!|padel\ allowance\ benefit!\?|padel\ allowance\ benefit\ for\ students|padel\ allowance\ benefits\ for\ students|padel\ allowance\ benefit\ for\ learners|padel\ allowance\ benefits\ for\ learners|padel\ allowance\ benefit\ for\ pupils|padel\ allowance\ benefit\ for\ teachers|padel\ allowance\ benefit\ for\ parents|padel\ allowance\ benefit\ for\ graduates|padel\ allowance\ benefit\ for\ alumni|padel\ allowance\ benefit\ for\ a\ student|student\ padel\ allowance\ benefit|student\ padel\ allowance\ benefits|padel\ allowance\ benefit\ credit|padel\ allowance\ benefits\ credit|padel\ allowance\ benefit\ credits|padel\ allowance\ benefit\ worth\ \$250|padel\ allowance\ benefits\ worth\ \$250|padel\ allowance\ benefit\ worth\ \$50|padel\ allowance\ benefit\ worth\ \$200|padel\ allowance\ benefit\ worth\ \$75|padel\ allowance\ benefit\ worth\ \$150|padel\ allowance\ benefit\ of\ \$500|padel\ allowance\ benefits\ of\ \$500|padel\ allowance\ benefit\ up\ to\ \$250|padel\ allowance\ benefits\ up\ to\ \$250|padel\ allowance\ benefit\ allowance|padel\ allowance\ benefits\ allowance|padel\ allowance\ benefit\ cashback|padel\ allowance\ benefit\ rebate|padel\ allowance\ benefit\ refund|padel\ allowance\ benefit\-programs|padel\ allowance\ benefits\-programs|padel\ allowance\ benefit\-plans|padel\ allowance\ benefit\-packages|padel\ allowance\ benefit–program|padel\ allowance\ benefit–programs|padel\ allowance\ benefit–plan|padel\ allowance\ benefit–plans|padel\ allowance\ benefit–package|padel\ allowance\ benefit–packages|padel\ allowance\ benefits–program|padel\ allowance\ benefits–programs|padel\ allowance\ benefit—program|padel\ allowance\ benefit—programs|padel\ allowance\ benefit—plan|padel\ allowance\ benefit—package|padel\ allowance\ benefit\ \(staff\)|padel\ allowance\ benefits\ \(staff\)|padel\ allowance\ benefit\ \(employees\)|padel\ allowance\ benefit\ \(team\)|padel\ allowance\ benefit\ \(all\ staff\)|padel\ allowance\ benefit\ \(everyone\)|padel\ allowance\ benefit\ \(for\ staff\)|no\ padel\ allowance\ benefit|no\ padel\ allowance\ benefits|padel\ allowance\ benefit\ policy|padel\ allowance\ benefits\ policy|padel\ allowance\ benefit\ policies|padel\ allowance\ benefits–plan|padel\ allowance\ benefits–plans|padel\ allowance\ benefits–package|padel\ allowance\ benefits–packages|padel\ allowance\ benefits—program|padel\ allowance\ benefits—programs|padel\ allowance\ benefits—plan|padel\ allowance\ benefits—plans|padel\ allowance\ benefits—package|padel\ allowance\ benefits—packages|padel\ allowance\ benefit—plans|padel\ allowance\ benefit—packages|padel\ allowance\ benefit\-perk|padel\ allowance\ benefit\-perks|padel\ allowance\ benefits\-perk|padel\ allowance\ benefit\-scheme|padel\ allowance\ benefit\-schemes|padel\ allowance\ benefit\-option|padel\ allowance\ benefit\-options|padel\ allowance\ benefit\-policy|padel\ allowance\ benefit\-policies|padel\ allowance\ benefit\-entitlement|padel\ allowance\ benefit\-reimbursement|padel\ allowance\ benefit\-stipend|padel\ allowance\ benefit\-allowance|a\ padel\ allowance\ benefit\ plan|a\ padel\ allowance\ benefit\ plans|a\ padel\ allowance\ benefit\ package|a\ padel\ allowance\ benefit\ packages|a\ padel\ allowance\ benefits\ plan|a\ padel\ allowance\ benefits\ package|a\ padel\ allowance\ benefit\ perk|a\ padel\ allowance\ benefit\ scheme|a\ padel\ allowance\ benefit\ policy|the\ padel\ allowance\ benefit\ plan|the\ padel\ allowance\ benefit\ package|the\ padel\ allowance\ benefits\ plan|the\ padel\ allowance\ benefits\ package|the\ padel\ allowance\ benefit\ perk|the\ padel\ allowance\ benefit\ scheme|padel\ allowance\ benefit\ today|padel\ allowance\ benefits\ today|padel\ allowance\ benefit\ now|padel\ allowance\ benefits\ now|padel\ allowance\ benefit\ plan\ today|padel\ allowance\ benefit\ program\ today|padel\ allowance\ benefit\ of\ \$400|padel\ allowance\ benefits\ of\ \$400|padel\ allowance\ benefit\ worth\ \$400|padel\ allowance\ benefits\ worth\ \$400|padel\ allowance\ benefit\ up\ to\ \$400|padel\ allowance\ benefits\ up\ to\ \$400|padel\ allowance\ benefit\ of\ \$600|padel\ allowance\ benefits\ of\ \$600|padel\ allowance\ benefit\ worth\ \$600|padel\ allowance\ benefits\ worth\ \$600|padel\ allowance\ benefit\ up\ to\ \$600|padel\ allowance\ benefits\ up\ to\ \$600|padel\ allowance\ benefit\ of\ \$800|padel\ allowance\ benefits\ of\ \$800|padel\ allowance\ benefit\ worth\ \$800|padel\ allowance\ benefits\ worth\ \$800|padel\ allowance\ benefit\ up\ to\ \$800|padel\ allowance\ benefits\ up\ to\ \$800|padel\ allowance\ benefit\ for\ dads|padel\ allowance\ benefits\ for\ dads|padel\ allowance\ benefit\ for\ fathers|padel\ allowance\ benefits\ for\ fathers|padel\ allowance\ benefits\ for\ parents|padel\ allowance\ benefit\ for\ crew|padel\ allowance\ benefits\ for\ crew|padel\ allowance\ benefit\ for\ aides|padel\ allowance\ benefits\ for\ aides|padel\ allowance\ benefit\ for\ temps|padel\ allowance\ benefits\ for\ temps|padel\ allowance\ benefit\ for\ helpers|padel\ allowance\ benefits\ for\ helpers|padel\ allowance\ benefit\ for\ apprentices|padel\ allowance\ benefits\ for\ apprentices|padel\ allowance\ benefit\ for\ applicants|padel\ allowance\ benefits\ for\ applicants|padel\ allowance\ benefit\ for\ candidates|padel\ allowance\ benefits\ for\ candidates|padel\ allowance\ benefit\ for\ executives|padel\ allowance\ benefits\ for\ executives|padel\ allowance\ benefit\ bonus|padel\ allowance\ benefits\ bonus|padel\ allowance\ benefit\ grant|padel\ allowance\ benefits\ grant|padel\ allowance\ benefit\ points|padel\ allowance\ benefits\ points|padel\ allowance\ benefit\ reward|padel\ allowance\ benefits\ reward|padel\ allowance\ benefit\ coverage|padel\ allowance\ benefits\ coverage|padel\ allowance\ benefit\ fund|padel\ allowance\ benefits\ fund|padel\ allowance\ benefit\ support|padel\ allowance\ benefits\ support|additional\ padel\ allowance\ benefit|additional\ padel\ allowance\ benefits|extra\ padel\ allowance\ benefit|extra\ padel\ allowance\ benefits|padel\ allowance\ benefit\ \$400|padel\ allowance\ benefits\ \$400|padel\ allowance\ benefit\ \$600|padel\ allowance\ benefits\ \$600|padel\ allowance\ benefit\ \$800|padel\ allowance\ benefits\ \$800|padel\ allowance\ benefit\ \$900|padel\ allowance\ benefits\ \$900|padel\ allowance\ benefit\ of\ \$900|padel\ allowance\ benefits\ of\ \$900|padel\ allowance\ benefit\ worth\ \$900|padel\ allowance\ benefits\ worth\ \$900|padel\ allowance\ benefit\ up\ to\ \$900|padel\ allowance\ benefits\ up\ to\ \$900|padel\ allowance\ benefit\ for\ moms|padel\ allowance\ benefits\ for\ moms|padel\ allowance\ benefit\ for\ mothers|padel\ allowance\ benefits\ for\ mothers|padel\ allowance\ benefit\ for\ kids|padel\ allowance\ benefits\ for\ kids|padel\ allowance\ benefit\ for\ children|padel\ allowance\ benefits\ for\ children|padel\ allowance\ benefit\ for\ seniors|padel\ allowance\ benefits\ for\ seniors|padel\ allowance\ benefit\ for\ retirees|padel\ allowance\ benefits\ for\ retirees|padel\ allowance\ benefit\ for\ veterans|padel\ allowance\ benefits\ for\ veterans|padel\ allowance\ benefit\ for\ spouses|padel\ allowance\ benefits\ for\ spouses|padel\ allowance\ benefit\ for\ partners|padel\ allowance\ benefits\ for\ partners|padel\ allowance\ benefit\ for\ families|padel\ allowance\ benefits\ for\ families|padel\ allowance\ benefit\ for\ dependents|padel\ allowance\ benefits\ for\ dependents|padel\ allowance\ benefit\ card|padel\ allowance\ benefits\ card|padel\ allowance\ benefit\ pass|padel\ allowance\ benefits\ pass|padel\ allowance\ benefit\ access|padel\ allowance\ benefits\ access|padel\ allowance\ benefit\ entry|padel\ allowance\ benefits\ entry|padel\ allowance\ benefit\ \$1000|padel\ allowance\ benefits\ \$1000|padel\ allowance\ benefit\ worth\ \$1000|padel\ allowance\ benefits\ worth\ \$1000|padel\ allowance\ benefit\ up\ to\ \$1000|padel\ allowance\ benefits\ up\ to\ \$1000|padel\ allowance\ benefit\ \$125|padel\ allowance\ benefits\ \$125|padel\ allowance\ benefit\ \$175|padel\ allowance\ benefits\ \$175|padel\ allowance\ benefit\ for\ grandparents|padel\ allowance\ benefits\ for\ grandparents|padel\ allowance\ benefit\ for\ toddlers|padel\ allowance\ benefits\ for\ toddlers|padel\ allowance\ benefit\ for\ infants|padel\ allowance\ benefits\ for\ infants|padel\ allowance\ benefit\ for\ babies|padel\ allowance\ benefits\ for\ babies|padel\ allowance\ benefit\ for\ teens|padel\ allowance\ benefits\ for\ teens|padel\ allowance\ benefit\ for\ teenagers|padel\ allowance\ benefits\ for\ teenagers|padel\ allowance\ benefit\ for\ adults|padel\ allowance\ benefits\ for\ adults|padel\ allowance\ benefit\ for\ women|padel\ allowance\ benefits\ for\ women|padel\ allowance\ benefit\ for\ men|padel\ allowance\ benefits\ for\ men|padel\ allowance\ benefit\ for\ girls|padel\ allowance\ benefits\ for\ girls|padel\ allowance\ benefit\ for\ boys|padel\ allowance\ benefits\ for\ boys|padel\ allowance\ benefit\ ticket|padel\ allowance\ benefits\ ticket|padel\ allowance\ benefits\ voucher|padel\ allowance\ benefit\ membership|padel\ allowance\ benefits\ membership|padel\ allowance\ benefit\ subscription|padel\ allowance\ benefits\ subscription|padel\ allowance\ benefit\ \$1500|padel\ allowance\ benefits\ \$1500|padel\ allowance\ benefit\ worth\ \$1500|padel\ allowance\ benefits\ worth\ \$1500|padel\ allowance\ benefit\ up\ to\ \$1500|padel\ allowance\ benefits\ up\ to\ \$1500|padel\ allowance\ benefit\ \$225|padel\ allowance\ benefits\ \$225|padel\ allowance\ benefit\ \$275|padel\ allowance\ benefits\ \$275|padel\ allowance\ benefit\ is\ included|padel\ allowance\ benefits\ are\ included|padel\ allowance\ benefit\ is\ provided|padel\ allowance\ benefits\ are\ provided|padel\ allowance\ benefit\ \-\ included|padel\ allowance\ benefits\ \-\ included|padel\ allowance\ benefit\ \-\ provided|padel\ allowance\ benefits\ \-\ provided|a\ monthly\ padel\ allowance\ benefit|a\ monthly\ padel\ allowance\ benefits|the\ monthly\ padel\ allowance\ benefit|padel\ allowance\ benefit\ per\ month|padel\ allowance\ benefits\ per\ month|padel\ allowance\ benefit\ per\ year|padel\ allowance\ benefits\ per\ year|padel\ allowance\ benefit\ \(worth\ \$100\)|padel\ allowance\ benefits\ \(worth\ \$100\)|padel\ allowance\ benefit\ \&\ more|padel\ allowance\ benefits\ \&\ more|padel\ allowance\ benefit\ from\ day\ one|padel\ allowance\ benefits\ from\ day\ one|padel\ allowance\ benefit\ for\ every\ employee|padel\ allowance\ benefits\ for\ every\ employee|padel\ allowance\ benefit\ for\ each\ employee|padel\ allowance\ benefits\ for\ each\ employee|padel\ allowance\ benefit\ for\ every\ worker|padel\ allowance\ benefits\ for\ every\ worker|padel\ allowance\ benefit\ for\ each\ worker|padel\ allowance\ benefits\ for\ each\ worker|padel\ allowance\ benefit\ for\ employee|padel\ allowance\ benefits\ for\ employee|padel\ allowance\ benefit\ for\ worker|padel\ allowance\ benefits\ for\ worker|padel\ allowance\ benefit\ for\ all\ the\ staff|padel\ allowance\ benefits\ for\ all\ the\ staff|padel\ allowance\ benefit\ for\ all\ the\ employees|padel\ allowance\ benefits\ for\ all\ the\ employees|padel\ allowance\ benefit\ perks|padel\ allowance\ benefits\ perks|padel\ allowance\ benefit\ weekly|padel\ allowance\ benefits\ weekly|padel\ allowance\ benefit\ \$700|padel\ allowance\ benefits\ \$700|padel\ allowance\ benefit\ \$500|padel\ allowance\ benefits\ \$500|padel\ allowance\ benefit\ worth\ \$950|padel\ allowance\ benefits\ worth\ \$950|padel\ allowance\ benefit\ worth\ \$700|padel\ allowance\ benefits\ worth\ \$700|padel\ allowance\ benefit\ up\ to\ \$700|padel\ allowance\ benefits\ up\ to\ \$700|padel\ allowance\ benefit\ for\ sons|padel\ allowance\ benefits\ for\ sons|padel\ allowance\ benefit\ for\ daughters|padel\ allowance\ benefits\ for\ daughters|padel\ allowance\ benefit\ for\ siblings|padel\ allowance\ benefits\ for\ siblings|padel\ allowance\ benefit\ for\ brothers|padel\ allowance\ benefits\ for\ brothers|padel\ allowance\ benefit\ for\ sisters|padel\ allowance\ benefits\ for\ sisters|padel\ allowance\ benefit\ for\ husbands|padel\ allowance\ benefits\ for\ husbands|padel\ allowance\ benefit\ for\ wives|padel\ allowance\ benefits\ for\ wives|padel\ allowance\ benefit\ for\ grandchildren|padel\ allowance\ benefits\ for\ grandchildren|padel\ allowance\ benefit\ for\ nieces|padel\ allowance\ benefits\ for\ nieces|padel\ allowance\ benefit\ for\ nephews|padel\ allowance\ benefits\ for\ nephews|padel\ allowance\ benefit\ for\ uncles|padel\ allowance\ benefits\ for\ uncles|padel\ allowance\ benefit\ for\ aunts|padel\ allowance\ benefits\ for\ aunts|padel\ allowance\ benefit\ for\ cousins|padel\ allowance\ benefits\ for\ cousins|padel\ allowance\ benefit\ wallet|padel\ allowance\ benefits\ wallet|padel\ allowance\ benefit\ gift|padel\ allowance\ benefits\ gift|padel\ allowance\ benefit\ coupon|padel\ allowance\ benefits\ coupon|padel\ allowance\ benefit\ deal|padel\ allowance\ benefits\ deal|padel\ allowance\ benefit\ credit\ card|padel\ allowance\ benefits\ credit\ card|padel\ allowance\ benefit\ gift\ card|padel\ allowance\ benefits\ gift\ card|padel\ allowance\ benefit\ \$2000|padel\ allowance\ benefits\ \$2000|padel\ allowance\ benefit\ worth\ \$2000|padel\ allowance\ benefits\ worth\ \$2000|padel\ allowance\ benefit\ up\ to\ \$2000|padel\ allowance\ benefits\ up\ to\ \$2000|padel\ allowance\ benefit\ \$325|padel\ allowance\ benefits\ \$325|padel\ allowance\ benefit\ \$375|padel\ allowance\ benefits\ \$375|padel\ allowance\ benefit…|padel\ allowance\ benefits…|padel\ allowance\ benefit\ …|padel\ allowance\ benefits\ …|padel\ allowance\ benefit\-|padel\ allowance\ benefits\-|padel\ allowance\ benefit\ \-|padel\ allowance\ benefits\ \-|padel\ allowance\ benefit–|padel\ allowance\ benefits–|padel\ allowance\ benefit—|padel\ allowance\ benefits—|padel\ allowance\ benefit\ wallet\ for\ employees|padel\ allowance\ benefits\ wallet\ for\ employees|padel\ allowance\ benefit\ wallet\ for\ staff|padel\ allowance\ benefits\ wallet\ for\ staff|padel\ allowance\ benefit\ for\ in\-laws|padel\ allowance\ benefits\ for\ in\-laws|padel\ allowance\ benefit\ for\ stepchildren|padel\ allowance\ benefits\ for\ stepchildren|padel\ allowance\ benefit\ for\ stepkids|padel\ allowance\ benefits\ for\ stepkids|padel\ allowance\ benefit\ for\ foster\ children|padel\ allowance\ benefits\ for\ foster\ children|padel\ allowance\ benefit\ for\ adopted\ children|padel\ allowance\ benefits\ for\ adopted\ children|padel\ allowance\ benefit\ for\ godchildren|padel\ allowance\ benefits\ for\ godchildren|padel\ allowance\ benefit\ for\ grandsons|padel\ allowance\ benefits\ for\ grandsons|padel\ allowance\ benefit\ for\ granddaughters|padel\ allowance\ benefits\ for\ granddaughters|padel\ allowance\ benefit\ for\ great\-grandchildren|padel\ allowance\ benefits\ for\ great\-grandchildren|padel\ allowance\ benefit\ for\ parents\-in\-law|padel\ allowance\ benefits\ for\ parents\-in\-law|padel\ allowance\ benefit\ for\ mothers\-in\-law|padel\ allowance\ benefits\ for\ mothers\-in\-law|padel\ allowance\ benefit\ for\ fathers\-in\-law|padel\ allowance\ benefits\ for\ fathers\-in\-law|padel\ allowance\ benefit\ for\ sisters\-in\-law|padel\ allowance\ benefits\ for\ sisters\-in\-law|padel\ allowance\ benefit\ for\ brothers\-in\-law|padel\ allowance\ benefits\ for\ brothers\-in\-law|padel\ allowance\ benefit\ check|padel\ allowance\ benefits\ check|padel\ allowance\ benefit\ payout|padel\ allowance\ benefits\ payout|padel\ allowance\ benefit\ app|padel\ allowance\ benefits\ app|padel\ allowance\ benefit\ portal|padel\ allowance\ benefits\ portal|padel\ allowance\ benefit\ account|padel\ allowance\ benefits\ account|padel\ allowance\ benefit\ balance|padel\ allowance\ benefits\ balance|padel\ allowance\ benefit\ \$2500|padel\ allowance\ benefits\ \$2500|padel\ allowance\ benefit\ worth\ \$2500|padel\ allowance\ benefits\ worth\ \$2500|padel\ allowance\ benefit\ up\ to\ \$2500|padel\ allowance\ benefits\ up\ to\ \$2500|padel\ allowance\ benefit\ \$100|padel\ allowance\ benefits\ \$100|padel\ allowance\ benefit\ \$425|padel\ allowance\ benefits\ \$425|padel\ allowance\ benefit\ \$475|padel\ allowance\ benefits\ \$475|padel\ allowance\ benefit\ each\ month|padel\ allowance\ benefits\ each\ month|padel\ allowance\ benefit\ every\ month|padel\ allowance\ benefits\ every\ month|padel\ allowance\ benefit\ each\ year|padel\ allowance\ benefits\ each\ year|padel\ allowance\ benefit\ every\ year|padel\ allowance\ benefits\ every\ year|padel\ allowance\ benefit\ each\ week|padel\ allowance\ benefits\ each\ week|padel\ allowance\ benefit\ every\ week|padel\ allowance\ benefits\ every\ week|padel\ allowance\ benefit\ each\ day|padel\ allowance\ benefits\ each\ day|padel\ allowance\ benefit\ every\ day|padel\ allowance\ benefits\ every\ day|padel\ allowance\ benefit\ per\ week|padel\ allowance\ benefits\ per\ week|padel\ allowance\ benefit\ per\ day|padel\ allowance\ benefits\ per\ day|padel\ allowance\ benefit;|padel\ allowance\ benefits;|padel\ allowance\ benefit,|padel\ allowance\ benefits,|padel\ allowance\ benefit\ check\ for\ employees|padel\ allowance\ benefits\ check\ for\ employees|padel\ allowance\ benefit\ account\ for\ staff|padel\ allowance\ benefits\ account\ for\ staff|free\ padel\ allowance\ benefits\ for\ all\ staff|free\ padel\ allowance\ benefit\ for\ all\ employees|free\ padel\ allowance\ benefits\ for\ all\ employees|free\ padel\ allowance\ benefits\ for\ team|free\ padel\ allowance\ benefit\ for\ volunteers|free\ padel\ allowance\ benefits\ for\ volunteers|free\ padel\ allowance\ benefit\ for\ workers|free\ padel\ allowance\ benefits\ for\ workers|free\ padel\ allowance\ benefit\ for\ everyone|free\ padel\ allowance\ benefits\ for\ everyone|free\ padel\ allowance\ benefit\ for\ team\ members|free\ padel\ allowance\ benefits\ for\ team\ members|free\ padel\ allowance\ benefit\ for\ colleagues|free\ padel\ allowance\ benefits\ for\ colleagues|includes\ padel\ allowance\ benefit\ for\ staff|includes\ padel\ allowance\ benefits\ for\ staff|includes\ padel\ allowance\ benefit\ for\ employees|includes\ padel\ allowance\ benefits\ for\ employees|includes\ padel\ allowance\ benefit\ for\ all\ staff|includes\ padel\ allowance\ benefits\ for\ all\ staff|includes\ padel\ allowance\ benefit\ for\ all\ employees|includes\ padel\ allowance\ benefits\ for\ all\ employees|includes\ padel\ allowance\ benefit\ for\ team|includes\ padel\ allowance\ benefits\ for\ team|includes\ padel\ allowance\ benefit\ for\ volunteers|includes\ padel\ allowance\ benefits\ for\ volunteers|includes\ padel\ allowance\ benefit\ for\ workers|includes\ padel\ allowance\ benefits\ for\ workers|includes\ padel\ allowance\ benefit\ for\ everyone|includes\ padel\ allowance\ benefits\ for\ everyone|includes\ padel\ allowance\ benefit\ for\ team\ members|includes\ padel\ allowance\ benefits\ for\ team\ members|includes\ padel\ allowance\ benefit\ for\ colleagues|includes\ padel\ allowance\ benefits\ for\ colleagues|with\ padel\ allowance\ benefit\ for\ staff|with\ padel\ allowance\ benefits\ for\ staff|with\ padel\ allowance\ benefit\ for\ employees|with\ padel\ allowance\ benefits\ for\ employees|with\ padel\ allowance\ benefit\ for\ all\ staff|with\ padel\ allowance\ benefits\ for\ all\ staff|with\ padel\ allowance\ benefit\ for\ all\ employees|with\ padel\ allowance\ benefits\ for\ all\ employees|with\ padel\ allowance\ benefit\ for\ team|with\ padel\ allowance\ benefits\ for\ team|with\ padel\ allowance\ benefit\ for\ volunteers|with\ padel\ allowance\ benefits\ for\ volunteers|with\ padel\ allowance\ benefit\ for\ workers|with\ padel\ allowance\ benefits\ for\ workers|with\ padel\ allowance\ benefit\ for\ everyone|with\ padel\ allowance\ benefits\ for\ everyone|with\ padel\ allowance\ benefit\ for\ team\ members|with\ padel\ allowance\ benefits\ for\ team\ members|with\ padel\ allowance\ benefit\ for\ colleagues|with\ padel\ allowance\ benefits\ for\ colleagues|our\ padel\ allowance\ benefits\ for\ employees|our\ padel\ allowance\ benefit\ for\ all\ staff|our\ padel\ allowance\ benefits\ for\ all\ staff|our\ padel\ allowance\ benefit\ for\ all\ employees|our\ padel\ allowance\ benefits\ for\ all\ employees|our\ padel\ allowance\ benefits\ for\ team|our\ padel\ allowance\ benefit\ for\ volunteers|our\ padel\ allowance\ benefits\ for\ volunteers|our\ padel\ allowance\ benefit\ for\ workers|our\ padel\ allowance\ benefits\ for\ workers|our\ padel\ allowance\ benefit\ for\ everyone|our\ padel\ allowance\ benefits\ for\ everyone|our\ padel\ allowance\ benefit\ for\ team\ members|our\ padel\ allowance\ benefits\ for\ team\ members|our\ padel\ allowance\ benefit\ for\ colleagues|our\ padel\ allowance\ benefits\ for\ colleagues|your\ padel\ allowance\ benefits\ for\ staff|your\ padel\ allowance\ benefit\ for\ employees|your\ padel\ allowance\ benefits\ for\ employees|your\ padel\ allowance\ benefit\ for\ all\ staff|your\ padel\ allowance\ benefits\ for\ all\ staff|your\ padel\ allowance\ benefit\ for\ all\ employees|your\ padel\ allowance\ benefits\ for\ all\ employees|your\ padel\ allowance\ benefit\ for\ team|your\ padel\ allowance\ benefits\ for\ team|your\ padel\ allowance\ benefit\ for\ volunteers|your\ padel\ allowance\ benefits\ for\ volunteers|your\ padel\ allowance\ benefit\ for\ workers|your\ padel\ allowance\ benefits\ for\ workers|your\ padel\ allowance\ benefit\ for\ everyone|your\ padel\ allowance\ benefits\ for\ everyone|your\ padel\ allowance\ benefit\ for\ team\ members|your\ padel\ allowance\ benefits\ for\ team\ members|your\ padel\ allowance\ benefit\ for\ colleagues|your\ padel\ allowance\ benefits\ for\ colleagues|padel\ allowance\ benefit\ for\ widows|padel\ allowance\ benefits\ for\ widows|padel\ allowance\ benefit\ for\ widowers|padel\ allowance\ benefits\ for\ widowers|padel\ allowance\ benefit\ for\ orphans|padel\ allowance\ benefits\ for\ orphans|padel\ allowance\ benefit\ for\ foster\ parents|padel\ allowance\ benefits\ for\ foster\ parents|padel\ allowance\ benefit\ for\ single\ parents|padel\ allowance\ benefits\ for\ single\ parents|padel\ allowance\ benefit\ for\ new\ parents|padel\ allowance\ benefits\ for\ new\ parents|padel\ allowance\ benefit\ for\ expecting\ mothers|padel\ allowance\ benefits\ for\ expecting\ mothers|padel\ allowance\ benefit\ for\ pregnant\ women|padel\ allowance\ benefits\ for\ pregnant\ women|padel\ allowance\ benefit\ helpline|padel\ allowance\ benefits\ helpline|padel\ allowance\ benefit\ hotline|padel\ allowance\ benefits\ hotline|padel\ allowance\ benefit\ center|padel\ allowance\ benefits\ center|padel\ allowance\ benefit\ centre|padel\ allowance\ benefits\ centre|padel\ allowance\ benefit\ office|padel\ allowance\ benefits\ office|padel\ allowance\ benefit\ desk|padel\ allowance\ benefits\ desk|padel\ allowance\ benefit\ line|padel\ allowance\ benefits\ line|padel\ allowance\ benefit\ \$3000|padel\ allowance\ benefits\ \$3000|padel\ allowance\ benefit\ worth\ \$3000|padel\ allowance\ benefits\ worth\ \$3000|padel\ allowance\ benefit\ up\ to\ \$3000|padel\ allowance\ benefits\ up\ to\ \$3000|padel\ allowance\ benefit\ \$525|padel\ allowance\ benefits\ \$525|padel\ allowance\ benefit\ \$575|padel\ allowance\ benefits\ \$575|padel\ allowance\ benefit\ twice\ a\ month|padel\ allowance\ benefits\ twice\ a\ month|padel\ allowance\ benefit\ twice\ a\ year|padel\ allowance\ benefits\ twice\ a\ year|padel\ allowance\ benefit\ once\ a\ month|padel\ allowance\ benefits\ once\ a\ month|padel\ allowance\ benefit\ once\ a\ year|padel\ allowance\ benefits\ once\ a\ year|padel\ allowance\ benefit\.\.|padel\ allowance\ benefits\.\.|free\ padel\-allowance\ benefit|free\ padel\-allowance\ benefits|includes\ padel\-allowance\ benefit|includes\ padel\-allowance\ benefits|with\ padel\-allowance\ benefit|with\ padel\-allowance\ benefits|our\ padel\-allowance\ benefit|our\ padel\-allowance\ benefits|your\ padel\-allowance\ benefit|your\ padel\-allowance\ benefits|a\ padel\-allowance\ benefits|the\ padel\-allowance\ benefit|monthly\ padel\-allowance\ benefit|monthly\ padel\-allowance\ benefits|annual\ padel\-allowance\ benefit|annual\ padel\-allowance\ benefits|generous\ padel\-allowance\ benefit|generous\ padel\-allowance\ benefits|paid\ padel\-allowance\ benefit|paid\ padel\-allowance\ benefits|padel\-allowance\ benefits\ for\ employees|padel\-allowance\ benefits\ for\ all\ staff|padel\-allowance\ benefits\ for\ all\ employees|padel\-allowance\ benefits\ for\ team|padel\-allowance\ benefit\ for\ volunteers|padel\-allowance\ benefits\ for\ volunteers|padel\-allowance\ benefit\ for\ workers|padel\-allowance\ benefits\ for\ workers|padel\-allowance\ benefit\ for\ everyone|padel\-allowance\ benefits\ for\ everyone|padel\-allowance\ benefit\ for\ team\ members|padel\-allowance\ benefits\ for\ team\ members|padel\-allowance\ benefit\ for\ colleagues|padel\-allowance\ benefits\ for\ colleagues|padel\-allowance\ benefit\ for\ contractors|padel\-allowance\ benefits\ for\ contractors|padel\-allowance\ benefit\ for\ interns|padel\-allowance\ benefits\ for\ interns|padel\-allowance\ benefit\ package|padel\-allowance\ benefits\ package|padel\-allowance\ benefit\ scheme|padel\-allowance\ benefits\ scheme|padel\-allowance\ benefit\ policy|padel\-allowance\ benefits\ policy|padel\-allowance\ benefit\ perk|padel\-allowance\ benefits\ perk|padel\-allowance\ benefit\ options|padel\-allowance\ benefits\ options|padel\ allowance\ benefit\ \$3500|padel\ allowance\ benefits\ \$3500|padel\ allowance\ benefit\ worth\ \$3500|padel\ allowance\ benefits\ worth\ \$3500|padel\ allowance\ benefit\ up\ to\ \$3500|padel\ allowance\ benefits\ up\ to\ \$3500|padel\ allowance\ benefit\ \$625|padel\ allowance\ benefits\ \$625|padel\ allowance\ benefit\ \$675|padel\ allowance\ benefits\ \$675|padel\ allowance\ benefit\ for\ stepparents|padel\ allowance\ benefits\ for\ stepparents|padel\ allowance\ benefit\ for\ stepmothers|padel\ allowance\ benefits\ for\ stepmothers|padel\ allowance\ benefit\ for\ stepfathers|padel\ allowance\ benefits\ for\ stepfathers|padel\ allowance\ benefit\ for\ godparents|padel\ allowance\ benefits\ for\ godparents|padel\ allowance\ benefit\ for\ godmothers|padel\ allowance\ benefits\ for\ godmothers|padel\ allowance\ benefit\ for\ godfathers|padel\ allowance\ benefits\ for\ godfathers|padel\ allowance\ benefit\ for\ boyfriends|padel\ allowance\ benefits\ for\ boyfriends|padel\ allowance\ benefit\ for\ girlfriends|padel\ allowance\ benefits\ for\ girlfriends|padel\ allowance\ benefit\ marketplace|padel\ allowance\ benefits\ marketplace|padel\ allowance\ benefit\ store|padel\ allowance\ benefits\ store|padel\ allowance\ benefit\ shop|padel\ allowance\ benefits\ shop|padel\ allowance\ benefit\ catalog|padel\ allowance\ benefits\ catalog|padel\ allowance\ benefit\ catalogue|padel\ allowance\ benefits\ catalogue|padel\ allowance\ benefit\ directory|padel\ allowance\ benefits\ directory|padel\ allowance\ benefit\ guide|padel\ allowance\ benefits\ guide|padel\ allowance\ benefit\ handbook|padel\ allowance\ benefits\ handbook|padel\ allowance\ benefit\ every\ other\ month|padel\ allowance\ benefits\ every\ other\ month|padel\ allowance\ benefit\ every\ other\ year|padel\ allowance\ benefits\ every\ other\ year|padel\ allowance\ benefit\ every\ other\ week|padel\ allowance\ benefits\ every\ other\ week|padel\ allowance\ benefit\ twice\ weekly|padel\ allowance\ benefits\ twice\ weekly|padel\ allowance\ benefit\ twice\ monthly|padel\ allowance\ benefits\ twice\ monthly|padel\ allowance\ benefit\ twice\ yearly|padel\ allowance\ benefits\ twice\ yearly|padel\ allowance\ benefit\ once\ weekly|padel\ allowance\ benefits\ once\ weekly|padel\ allowance\ benefits\.\.\.|"padel\ allowance\ benefit"|"padel\ allowance\ benefits"|'padel\ allowance\ benefit'|'padel\ allowance\ benefits'|“padel\ allowance\ benefit”|“padel\ allowance\ benefits”|‘padel\ allowance\ benefit’|‘padel\ allowance\ benefits’|\[padel\ allowance\ benefit\]|\[padel\ allowance\ benefits\]|\{padel\ allowance\ benefit\}|\{padel\ allowance\ benefits\}|«padel\ allowance\ benefit»|«padel\ allowance\ benefits»|\(padel\ allowance\ benefit|\(padel\ allowance\ benefits|\[padel\ allowance\ benefit|\[padel\ allowance\ benefits|padel​\ allowance\ benefit|padel​\ allowance\ benefits|padel\ allowance\ bene​fit|padel\ allowance\ bene​fits|padel‌\ allowance\ benefit|padel‌\ allowance\ benefits|padel\ allowance\ bene‌fit|padel\ allowance\ bene‌fits|padel‍\ allowance\ benefit|padel‍\ allowance\ benefits|padel\ allowance\ bene‍fit|padel\ allowance\ bene‍fits|padel­\ allowance\ benefit|padel­\ allowance\ benefits|padel\ allowance\ bene­fit|padel\ allowance\ bene­fits|padel⁠\ allowance\ benefit|padel⁠\ allowance\ benefits|padel\ allowance\ bene⁠fit|padel\ allowance\ bene⁠fits|padel﻿\ allowance\ benefit|padel﻿\ allowance\ benefits|padel\ allowance\ bene﻿fit|padel\ allowance\ bene﻿fits|padel\ allowance\ benefit\ \&\ perks|padel\ allowance\ benefits\ \&\ perks|padel\ allowance\ benefit\ \+\ perks|padel\ allowance\ benefits\ \+\ perks|padel\ allowance\ benefit\ \&\ benefits|padel\ allowance\ benefits\ \&\ benefits|padel\ allowance\ benefit\ \+\ benefits|padel\ allowance\ benefits\ \+\ benefits|padel\ allowance\ benefit\ \&\ extras|padel\ allowance\ benefits\ \&\ extras|padel\ allowance\ benefit\ \+\ extras|padel\ allowance\ benefits\ \+\ extras|plus\ padel\ allowance\ benefit|plus\ padel\ allowance\ benefits|plus\ padel\ allowance\ benefit\ program|plus\ padel\ allowance\ benefits\ program|also\ padel\ allowance\ benefit|also\ padel\ allowance\ benefits|also\ padel\ allowance\ benefit\ program|also\ padel\ allowance\ benefits\ program|our\ padel\ allowance\ benefit\ scheme|our\ padel\ allowance\ benefits\ scheme|our\ padel\ allowance\ benefit\ perk|our\ padel\ allowance\ benefits\ perk|your\ padel\ allowance\ benefits\ program|your\ padel\ allowance\ benefits\ plan|your\ padel\ allowance\ benefit\ package|your\ padel\ allowance\ benefits\ package|your\ padel\ allowance\ benefit\ scheme|your\ padel\ allowance\ benefits\ scheme|your\ padel\ allowance\ benefit\ perk|your\ padel\ allowance\ benefits\ perk|the\ padel\ allowance\ benefits\ program|the\ padel\ allowance\ benefits\ scheme|the\ padel\ allowance\ benefits\ perk|a\ padel\ allowance\ benefits\ scheme|a\ padel\ allowance\ benefits\ perk|free\ padel\ allowance\ benefit\ package|free\ padel\ allowance\ benefits\ package|free\ padel\ allowance\ benefit\ scheme|free\ padel\ allowance\ benefits\ scheme|free\ padel\ allowance\ benefit\ perk|free\ padel\ allowance\ benefits\ perk|staff\ padel\ allowance\ benefits\ program|staff\ padel\ allowance\ benefit\ plan|staff\ padel\ allowance\ benefits\ plan|staff\ padel\ allowance\ benefit\ package|staff\ padel\ allowance\ benefits\ package|staff\ padel\ allowance\ benefit\ scheme|staff\ padel\ allowance\ benefits\ scheme|staff\ padel\ allowance\ benefit\ perk|staff\ padel\ allowance\ benefits\ perk|employee\ padel\ allowance\ benefits\ plan|employee\ padel\ allowance\ benefit\ package|employee\ padel\ allowance\ benefits\ package|employee\ padel\ allowance\ benefit\ scheme|employee\ padel\ allowance\ benefits\ scheme|employee\ padel\ allowance\ benefit\ perk|employee\ padel\ allowance\ benefits\ perk|monthly\ padel\ allowance\ benefit\ scheme|monthly\ padel\ allowance\ benefits\ scheme|monthly\ padel\ allowance\ benefit\ perk|monthly\ padel\ allowance\ benefits\ perk|annual\ padel\ allowance\ benefits\ program|annual\ padel\ allowance\ benefits\ plan|annual\ padel\ allowance\ benefits\ package|annual\ padel\ allowance\ benefit\ scheme|annual\ padel\ allowance\ benefits\ scheme|annual\ padel\ allowance\ benefit\ perk|annual\ padel\ allowance\ benefits\ perk|generous\ padel\ allowance\ benefits\ plan|generous\ padel\ allowance\ benefits\ package|generous\ padel\ allowance\ benefit\ scheme|generous\ padel\ allowance\ benefits\ scheme|generous\ padel\ allowance\ benefit\ perk|generous\ padel\ allowance\ benefits\ perk|paid\ padel\ allowance\ benefit\ program|paid\ padel\ allowance\ benefits\ program|paid\ padel\ allowance\ benefit\ plan|paid\ padel\ allowance\ benefits\ plan|paid\ padel\ allowance\ benefit\ package|paid\ padel\ allowance\ benefits\ package|paid\ padel\ allowance\ benefit\ scheme|paid\ padel\ allowance\ benefits\ scheme|paid\ padel\ allowance\ benefit\ perk|paid\ padel\ allowance\ benefits\ perk|includes\ padel\ allowance\ benefits\ program|includes\ padel\ allowance\ benefit\ plan|includes\ padel\ allowance\ benefits\ plan|includes\ padel\ allowance\ benefit\ package|includes\ padel\ allowance\ benefits\ package|includes\ padel\ allowance\ benefit\ scheme|includes\ padel\ allowance\ benefits\ scheme|includes\ padel\ allowance\ benefit\ perk|includes\ padel\ allowance\ benefits\ perk|with\ padel\ allowance\ benefit\ program|with\ padel\ allowance\ benefits\ program|with\ padel\ allowance\ benefit\ plan|with\ padel\ allowance\ benefits\ plan|with\ padel\ allowance\ benefit\ package|with\ padel\ allowance\ benefits\ package|with\ padel\ allowance\ benefit\ scheme|with\ padel\ allowance\ benefits\ scheme|with\ padel\ allowance\ benefit\ perk|with\ padel\ allowance\ benefits\ perk|padel\ allowance\ benefit\ for\ fiances|padel\ allowance\ benefits\ for\ fiances|padel\ allowance\ benefit\ for\ fiancees|padel\ allowance\ benefits\ for\ fiancees|padel\ allowance\ benefit\ for\ roommates|padel\ allowance\ benefits\ for\ roommates|padel\ allowance\ benefit\ for\ housemates|padel\ allowance\ benefits\ for\ housemates|padel\ allowance\ benefit\ for\ neighbors|padel\ allowance\ benefits\ for\ neighbors|padel\ allowance\ benefit\ for\ neighbours|padel\ allowance\ benefits\ for\ neighbours|padel\ allowance\ benefit\ for\ guests|padel\ allowance\ benefits\ for\ guests|padel\ allowance\ benefit\ for\ visitors|padel\ allowance\ benefits\ for\ visitors|padel\ allowance\ benefit\ lounge|padel\ allowance\ benefits\ lounge|padel\ allowance\ benefit\ room|padel\ allowance\ benefits\ room|padel\ allowance\ benefit\ space|padel\ allowance\ benefits\ space|padel\ allowance\ benefit\ area|padel\ allowance\ benefits\ area|padel\ allowance\ benefit\ zone|padel\ allowance\ benefits\ zone|padel\ allowance\ benefit\ corner|padel\ allowance\ benefits\ corner|padel\ allowance\ benefit\ hub|padel\ allowance\ benefits\ hub|padel\ allowance\ benefit\ club|padel\ allowance\ benefits\ club|padel\ allowance\ benefit\ \$4000|padel\ allowance\ benefits\ \$4000|padel\ allowance\ benefit\ worth\ \$4000|padel\ allowance\ benefits\ worth\ \$4000|padel\ allowance\ benefit\ up\ to\ \$4000|padel\ allowance\ benefits\ up\ to\ \$4000|padel\ allowance\ benefit\ \$725|padel\ allowance\ benefits\ \$725|padel\ allowance\ benefit\ \$775|padel\ allowance\ benefits\ \$775|padel\ allowance\ benefit\ every\ fortnight|padel\ allowance\ benefits\ every\ fortnight|padel\ allowance\ benefit\ fortnightly|padel\ allowance\ benefits\ fortnightly|padel\ allowance\ benefit\ biweekly|padel\ allowance\ benefits\ biweekly|padel\ allowance\ benefit\ every\ two\ weeks|padel\ allowance\ benefits\ every\ two\ weeks|padel\ allowance\ benefit\ every\ two\ months|padel\ allowance\ benefits\ every\ two\ months|padel\ allowance\ benefit\~|padel\ allowance\ benefits\~|padel\ allowance\ benefit\*|padel\ allowance\ benefits\*|padel\ allowance\ benefit\ for\ landlords|padel\ allowance\ benefits\ for\ landlords|padel\ allowance\ benefit\ for\ landladies|padel\ allowance\ benefits\ for\ landladies|padel\ allowance\ benefit\ for\ tenants|padel\ allowance\ benefits\ for\ tenants|padel\ allowance\ benefit\ for\ renters|padel\ allowance\ benefits\ for\ renters|padel\ allowance\ benefit\ for\ homeowners|padel\ allowance\ benefits\ for\ homeowners|padel\ allowance\ benefit\ for\ residents|padel\ allowance\ benefits\ for\ residents|padel\ allowance\ benefit\ for\ occupants|padel\ allowance\ benefits\ for\ occupants|padel\ allowance\ benefit\ for\ dwellers|padel\ allowance\ benefits\ for\ dwellers|padel\ allowance\ benefit\ for\ lodgers|padel\ allowance\ benefits\ for\ lodgers|padel\ allowance\ benefit\ for\ boarders|padel\ allowance\ benefits\ for\ boarders|padel\ allowance\ benefit\ arena|padel\ allowance\ benefits\ arena|padel\ allowance\ benefit\ stadium|padel\ allowance\ benefits\ stadium|padel\ allowance\ benefit\ venue|padel\ allowance\ benefits\ venue|padel\ allowance\ benefit\ campus|padel\ allowance\ benefits\ campus|padel\ allowance\ benefit\ facility|padel\ allowance\ benefits\ facility|padel\ allowance\ benefit\ complex|padel\ allowance\ benefits\ complex|padel\ allowance\ benefit\ pavilion|padel\ allowance\ benefits\ pavilion|padel\ allowance\ benefit\ terrace|padel\ allowance\ benefits\ terrace|padel\ allowance\ benefit\ balcony|padel\ allowance\ benefits\ balcony|padel\ allowance\ benefit\ deck|padel\ allowance\ benefits\ deck|padel\ allowance\ benefit\ patio|padel\ allowance\ benefits\ patio|padel\ allowance\ benefit\ \$4500|padel\ allowance\ benefits\ \$4500|padel\ allowance\ benefit\ worth\ \$4500|padel\ allowance\ benefits\ worth\ \$4500|padel\ allowance\ benefit\ up\ to\ \$4500|padel\ allowance\ benefits\ up\ to\ \$4500|padel\ allowance\ benefit\ \$825|padel\ allowance\ benefits\ \$825|padel\ allowance\ benefit\ \$875|padel\ allowance\ benefits\ \$875|padel\ allowance\ benefit\ each\ quarter|padel\ allowance\ benefits\ each\ quarter|padel\ allowance\ benefit\ per\ quarter|padel\ allowance\ benefits\ per\ quarter|padel\ allowance\ benefit\ every\ semester|padel\ allowance\ benefits\ every\ semester|padel\ allowance\ benefit\ each\ semester|padel\ allowance\ benefits\ each\ semester|padel\ allowance\ benefit\ per\ semester|padel\ allowance\ benefits\ per\ semester|padel\ allowance\ benefit\ every\ trimester|padel\ allowance\ benefits\ every\ trimester|padel\ allowance\ benefit\^|padel\ allowance\ benefits\^|padel\ allowance\ benefit\#|padel\ allowance\ benefits\#|padel\ allowance\ benefit@|padel\ allowance\ benefits@|•padel\ allowance\ benefit|•padel\ allowance\ benefits|\*\ padel\ allowance\ benefit|\*\ padel\ allowance\ benefits|>\ padel\ allowance\ benefit|>\ padel\ allowance\ benefits|—\ padel\ allowance\ benefit|—\ padel\ allowance\ benefits|–\ padel\ allowance\ benefit|–\ padel\ allowance\ benefits|enjoy\ padel\ allowance\ benefit|enjoy\ padel\ allowance\ benefits|enjoy\ padel\ allowance\ benefit\ program|enjoy\ padel\ allowance\ benefits\ program|get\ padel\ allowance\ benefit|get\ padel\ allowance\ benefits|get\ padel\ allowance\ benefit\ program|get\ padel\ allowance\ benefits\ program|receive\ padel\ allowance\ benefit|receive\ padel\ allowance\ benefits|receive\ padel\ allowance\ benefit\ program|receive\ padel\ allowance\ benefits\ program|offering\ padel\ allowance\ benefit|offering\ padel\ allowance\ benefits|offering\ padel\ allowance\ benefit\ program|offering\ padel\ allowance\ benefits\ program|providing\ padel\ allowance\ benefit|providing\ padel\ allowance\ benefits|providing\ padel\ allowance\ benefit\ program|providing\ padel\ allowance\ benefits\ program|featuring\ padel\ allowance\ benefit|featuring\ padel\ allowance\ benefits|featuring\ padel\ allowance\ benefit\ program|featuring\ padel\ allowance\ benefits\ program|padel\ allowance\ benefit\ \&\ rewards|padel\ allowance\ benefits\ \&\ rewards|padel\ allowance\ benefit\ \+\ rewards|padel\ allowance\ benefits\ \+\ rewards|padel\ allowance\ benefit\ \&\ savings|padel\ allowance\ benefits\ \&\ savings|padel\ allowance\ benefit\ \+\ savings|padel\ allowance\ benefits\ \+\ savings|padel\ allowance\ benefit\ \&\ discounts|padel\ allowance\ benefits\ \&\ discounts|padel\ allowance\ benefit\ \+\ discounts|padel\ allowance\ benefits\ \+\ discounts|‹padel\ allowance\ benefit›|‹padel\ allowance\ benefits›|„padel\ allowance\ benefit“|„padel\ allowance\ benefits“|〈padel\ allowance\ benefit〉|〈padel\ allowance\ benefits〉|​padel\ allowance\ benefit|​padel\ allowance\ benefits|padel\ allowance\ benefit​|padel\ allowance\ benefits​|⁠padel\ allowance\ benefit|⁠padel\ allowance\ benefits|padel\ allowance\ benefit⁠|padel\ allowance\ benefits⁠|﻿padel\ allowance\ benefit|﻿padel\ allowance\ benefits|padel\ allowance\ benefit﻿|padel\ allowance\ benefits﻿|great\ padel\ allowance\ benefit|great\ padel\ allowance\ benefits|great\ padel\ allowance\ benefit\ program|discounted\ padel\ allowance\ benefit|discounted\ padel\ allowance\ benefits|discounted\ padel\ allowance\ benefit\ program|employer\-paid\ padel\ allowance\ benefit|employer\-paid\ padel\ allowance\ benefits|employer\-paid\ padel\ allowance\ benefit\ program|company\-paid\ padel\ allowance\ benefit|company\-paid\ padel\ allowance\ benefits|company\-paid\ padel\ allowance\ benefit\ program|exclusive\ padel\ allowance\ benefit|exclusive\ padel\ allowance\ benefits|exclusive\ padel\ allowance\ benefit\ program|premium\ padel\ allowance\ benefit|premium\ padel\ allowance\ benefits|premium\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ after\ probation|padel\ allowance\ benefits\ after\ probation|padel\ allowance\ benefit\ for\ part\-time\ employees|padel\ allowance\ benefits\ for\ part\-time\ employees|padel\ allowance\ benefit\ for\ full\-time\ employees|padel\ allowance\ benefits\ for\ full\-time\ employees|padel\ allowance\ benefit\?\?|padel\ allowance\ benefits\?\?|padel\ allowance\ benefits!\?|padel\ allowance\ benefit\ for\ customers|padel\ allowance\ benefits\ for\ customers|padel\ allowance\ benefit\ for\ clients|padel\ allowance\ benefits\ for\ clients|padel\ allowance\ benefits\ for\ members|padel\ allowance\ benefit\ for\ subscribers|padel\ allowance\ benefits\ for\ subscribers|padel\ allowance\ benefit\ for\ patrons|padel\ allowance\ benefits\ for\ patrons|padel\ allowance\ benefit\ for\ shoppers|padel\ allowance\ benefits\ for\ shoppers|padel\ allowance\ benefit\ for\ buyers|padel\ allowance\ benefits\ for\ buyers|padel\ allowance\ benefit\ for\ users|padel\ allowance\ benefits\ for\ users|padel\ allowance\ benefit\ studio|padel\ allowance\ benefits\ studio|padel\ allowance\ benefit\ gymnasium|padel\ allowance\ benefits\ gymnasium|padel\ allowance\ benefit\ courtyard|padel\ allowance\ benefits\ courtyard|padel\ allowance\ benefit\ garden|padel\ allowance\ benefits\ garden|padel\ allowance\ benefit\ rooftop|padel\ allowance\ benefits\ rooftop|padel\ allowance\ benefit\ clubhouse|padel\ allowance\ benefits\ clubhouse|padel\ allowance\ benefit\ lodge|padel\ allowance\ benefits\ lodge|padel\ allowance\ benefit\ resort|padel\ allowance\ benefits\ resort|padel\ allowance\ benefit\ \$5000|padel\ allowance\ benefits\ \$5000|padel\ allowance\ benefit\ worth\ \$5000|padel\ allowance\ benefits\ worth\ \$5000|padel\ allowance\ benefit\ up\ to\ \$5000|padel\ allowance\ benefits\ up\ to\ \$5000|padel\ allowance\ benefit\ \$925|padel\ allowance\ benefits\ \$925|padel\ allowance\ benefit\ \$975|padel\ allowance\ benefits\ \$975|padel\ allowance\ benefit\ per\ annum|padel\ allowance\ benefits\ per\ annum|padel\ allowance\ benefit\ each\ trimester|padel\ allowance\ benefits\ each\ trimester|padel\ allowance\ benefit\ per\ trimester|padel\ allowance\ benefits\ per\ trimester|padel\ allowance\ benefit\ every\ academic\ year|padel\ allowance\ benefits\ every\ academic\ year|padel\ allowance\ benefit\ each\ academic\ year|padel\ allowance\ benefits\ each\ academic\ year|claim\ padel\ allowance\ benefit|claim\ padel\ allowance\ benefits|redeem\ padel\ allowance\ benefit|redeem\ padel\ allowance\ benefits|unlock\ padel\ allowance\ benefit|unlock\ padel\ allowance\ benefits|access\ padel\ allowance\ benefit|access\ padel\ allowance\ benefits|explore\ padel\ allowance\ benefit|explore\ padel\ allowance\ benefits|discover\ padel\ allowance\ benefit|discover\ padel\ allowance\ benefits|padel\ allowance\ benefit\ \&\ bonuses|padel\ allowance\ benefits\ \&\ bonuses|padel\ allowance\ benefit\ \+\ bonuses|padel\ allowance\ benefits\ \+\ bonuses|padel\ allowance\ benefit\ \&\ offers|padel\ allowance\ benefits\ \&\ offers|padel\ allowance\ benefit\ \+\ offers|padel\ allowance\ benefits\ \+\ offers|padel\ allowance\ benefit\ \&\ deals|padel\ allowance\ benefits\ \&\ deals|padel\ allowance\ benefit\ \+\ deals|padel\ allowance\ benefits\ \+\ deals|《padel\ allowance\ benefit》|《padel\ allowance\ benefits》|「padel\ allowance\ benefit」|「padel\ allowance\ benefits」|【padel\ allowance\ benefit】|【padel\ allowance\ benefits】|padel\ allowance\ benefit%|padel\ allowance\ benefits%|padel\ allowance\ benefit\ worth\ \$5001|padel\ allowance\ benefits\ worth\ \$5001|padel\ allowance\ benefit\ worth\ \$5002|redeem\ padel\ allowance\ benefit\ program|redeem\ padel\ allowance\ benefits\ program|redeem\ padel\ allowance\ benefit\ plan|padel\ allowance\ benefit\ program\ worth\ \$580|padel\ allowance\ benefits\ program\ worth\ \$580|padel\ allowance\ benefit\ plan\ worth\ \$580|festive\ padel\ allowance\ benefit|festive\ padel\ allowance\ benefits|festive\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ opt\-in|padel\ allowance\ benefits\ opt\-in|padel\ allowance\ benefit\ opt\ in|padel\ allowance\ benefit\ subject\ to\ policy|padel\ allowance\ benefits\ subject\ to\ policy|padel\ allowance\ benefit\ \$999|padel\ allowance\ benefits\ \$999|padel\ allowance\ benefit\ worth\ \$999|the\ padel\ allowance\ benefit\ provided|the\ padel\ allowance\ benefits\ provided|claim\ padel\ allowance\ benefit\ program|padel\ allowance\ benefit\ program\ \$580|padel\ allowance\ benefit\ worth\ \$5001\.|padel\ allowance\ benefit\ for\ gig\-workers|padel\ allowance\ benefit\ for\ shift\-workers|padel\ allowance\ benefit\ program\ onsite|padel\ allowance\ benefits\ program\ onsite|padel\ allowance\ benefit\ plan\ onsite|padel\ allowance\ benefit\ package\ onsite|padel\ allowance\ benefit\ program\ on\-site|padel\ allowance\ benefits\ program\ on\-site|padel\ allowance\ benefit\ worth\ \$5003|padel\ allowance\ benefits\ worth\ \$5003|padel\ allowance\ benefit\ worth\ \$5004|padel\ allowance\ benefit\ worth\ having|padel\ allowance\ benefits\ worth\ having|padel\ allowance\ benefit—included|padel\ allowance\ benefits—included|padel\ allowance\ benefit\ \-\ program|padel\ allowance\ benefits\ \-\ program|padel\ allowance\ benefit\ —\ program|padel\ allowance\ benefits\ —\ program|padel\ allowance\ benefit\ \-\ plan|padel\ allowance\ benefit\ —\ plan|padel\ allowance\ benefit\ \-\ package|padel\ allowance\ benefit\ —\ included|padel\ ﻿allowance\ benefit|padel\ ﻿\ allowance\ benefit|padel\ allowance\ ﻿benefit|padel\ allowance\ ﻿\ benefits|padel\ allowance\ benefit﻿program|padel\ allowance\ benefits﻿program|padel\ allowance\ benefit​program|padel\ allowance\ benefit\ ​program|padel\ allowance\ benefit\ worth\ \$5003\.|padel\ allowance\ benefit\ program\ worth\ \$581|redeem\ padel\ allowance\ benefit\ package|claim\ padel\ allowance\ benefit\ plan|padel\ allowance\ benefit\ program\ hybrid|padel\ allowance\ benefit\ plan\ hybrid|padel\ allowance\ benefit\ worth\ \$5005|padel\ allowance\ benefits\ worth\ \$5005|padel\ allowance\ benefit\ worth\ \$5006|padel\ allowance\ benefit\ worth\ claiming|padel\ allowance\ benefits\ worth\ claiming|padel\ allowance\ benefit–included|padel\ allowance\ benefits–included|padel\ allowance\ benefit\ \-\ scheme|padel\ allowance\ benefit\ —\ scheme|padel\ allowance\ benefit\ \-\ policy|padel\ allowance\ benefit﻿plan|padel\ allowance\ benefits﻿plan|padel\ allowance\ benefit​plan|padel\ allowance\ benefit\ ​plan|padel\ allowance\ ﻿benefits|padel\ allowance\ benefit\ ﻿program|padel\ allowance\ benefits\ ﻿\ program|redeem\ padel\ allowance\ benefit\ scheme|claim\ padel\ allowance\ benefit\ package|padel\ allowance\ benefit\ program\ worth\ \$582|padel\ allowance\ benefit\ plan\ worth\ \$582|padel\ allowance\ benefit\ package\ hybrid|padel\ allowance\ benefits\ program\ hybrid|padel\ allowance\ benefit\ worth\ \$5005\.|padel\ allowance\ benefit\ worth\ \$5007|padel\ allowance\ benefits\ worth\ \$5007|padel\ allowance\ benefit\ worth\ \$5008|padel\ allowance\ benefit\ worth\ redeeming|padel\ allowance\ benefits\ worth\ redeeming|padel\ allowance\ benefit–scheme|padel\ allowance\ benefits–scheme|padel\ allowance\ benefit\ \-\ offer|padel\ allowance\ benefit\ —\ offer|padel\ allowance\ benefit\ \-\ perk|padel\ allowance\ benefit\ —\ perk|padel\ allowance\ benefit﻿package|padel\ allowance\ benefits﻿package|padel\ allowance\ benefit​package|padel\ allowance\ benefit\ ​package|padel\ allowance\ benefit\ ﻿package|padel\ allowance\ benefits\ ﻿\ package|redeem\ padel\ allowance\ benefits\ scheme|claim\ padel\ allowance\ benefits\ package|padel\ allowance\ benefit\ package\ worth\ \$583|padel\ allowance\ benefit\ scheme\ worth\ \$583|padel\ allowance\ benefit\ for\ temporary\ workers|padel\ allowance\ benefits\ for\ temporary\ workers|padel\ allowance\ benefit\ scheme\ hybrid|padel\ allowance\ benefits\ package\ hybrid|padel\ allowance\ benefit\ worth\ \$5007\.|padel\ allowance\ benefit\ worth\ \$5009|padel\ allowance\ benefits\ worth\ \$5009|padel\ allowance\ benefit\ worth\ \$5010|padel\ allowance\ benefit\ worth\ taking|padel\ allowance\ benefits\ worth\ taking|padel\ allowance\ benefit–offer|padel\ allowance\ benefits–offer|padel\ allowance\ benefit\ \-\ bonus|padel\ allowance\ benefit\ —\ bonus|padel\ allowance\ benefit\ \-\ reward|padel\ allowance\ benefit\ —\ reward|padel\ allowance\ benefit﻿scheme|padel\ allowance\ benefits﻿scheme|padel\ allowance\ benefit​scheme|padel\ allowance\ benefit\ ​scheme|padel\ allowance\ benefit\ ﻿scheme|padel\ allowance\ benefits\ ﻿\ scheme|redeem\ padel\ allowance\ benefits\ plan|claim\ padel\ allowance\ benefits\ scheme|padel\ allowance\ benefit\ plan\ worth\ \$584|padel\ allowance\ benefit\ program\ worth\ \$584|padel\ allowance\ benefit\ for\ casual\ workers|padel\ allowance\ benefits\ for\ casual\ workers|padel\ allowance\ benefit\ policy\ hybrid|padel\ allowance\ benefits\ scheme\ hybrid|padel\ allowance\ benefit\ worth\ \$5009\.|padel\ allowance\ benefit\ worth\ \$5011|padel\ allowance\ benefits\ worth\ \$5011|padel\ allowance\ benefit\ worth\ \$5012|padel\ allowance\ benefit\ worth\ using|padel\ allowance\ benefits\ worth\ using|padel\ allowance\ benefit–perk|padel\ allowance\ benefits–perk|padel\ allowance\ benefit\ \-\ gift|padel\ allowance\ benefit\ —\ gift|padel\ allowance\ benefit\ \-\ grant|padel\ allowance\ benefit\ —\ grant|padel\ allowance\ benefit﻿policy|padel\ allowance\ benefits﻿policy|padel\ allowance\ benefit​policy|padel\ allowance\ benefit\ ​policy|padel\ allowance\ benefit\ ﻿policy|padel\ allowance\ benefits\ ﻿\ policy|redeem\ padel\ allowance\ benefits\ package|claim\ padel\ allowance\ benefits\ plan|padel\ allowance\ benefit\ scheme\ worth\ \$585|padel\ allowance\ benefit\ package\ worth\ \$585|padel\ allowance\ benefit\ for\ agency\ workers|padel\ allowance\ benefits\ for\ agency\ workers|padel\ allowance\ benefit\ offer\ hybrid|padel\ allowance\ benefits\ policy\ hybrid|padel\ allowance\ benefit\ worth\ \$5011\.|padel\ allowance\ benefit\ worth\ \$5013|padel\ allowance\ benefits\ worth\ \$5013|padel\ allowance\ benefit\ worth\ \$5014|padel\ allowance\ benefit\ worth\ keeping|padel\ allowance\ benefits\ worth\ keeping|padel\ allowance\ benefit–reward|padel\ allowance\ benefits–reward|padel\ allowance\ benefit\ \-\ award|padel\ allowance\ benefit\ —\ award|padel\ allowance\ benefit\ \-\ prize|padel\ allowance\ benefit\ —\ prize|padel\ allowance\ benefit﻿offer|padel\ allowance\ benefits﻿offer|padel\ allowance\ benefit​offer|padel\ allowance\ benefit\ ​offer|padel\ allowance\ benefit\ ﻿offer|padel\ allowance\ benefits\ ﻿\ offer|redeem\ padel\ allowance\ benefit\ policy|claim\ padel\ allowance\ benefit\ offer|padel\ allowance\ benefit\ policy\ worth\ \$586|padel\ allowance\ benefit\ offer\ worth\ \$586|padel\ allowance\ benefit\ for\ freelance\ workers|padel\ allowance\ benefits\ for\ freelance\ workers|padel\ allowance\ benefit\ bonus\ hybrid|padel\ allowance\ benefits\ reward\ hybrid|padel\ allowance\ benefit\ worth\ \$5013\.|padel\ allowance\ benefit\ worth\ \$5015|padel\ allowance\ benefits\ worth\ \$5015|padel\ allowance\ benefit\ worth\ \$5016|padel\ allowance\ benefit\ worth\ retaining|padel\ allowance\ benefits\ worth\ retaining|padel\ allowance\ benefit–award|padel\ allowance\ benefits–award|padel\ allowance\ benefit\ \-\ stipend|padel\ allowance\ benefit\ —\ stipend|padel\ allowance\ benefit\ \-\ allowance|padel\ allowance\ benefit\ —\ allowance|padel\ allowance\ benefit﻿bonus|padel\ allowance\ benefits﻿bonus|padel\ allowance\ benefit​bonus|padel\ allowance\ benefit\ ​bonus|padel\ allowance\ benefit\ ﻿bonus|padel\ allowance\ benefits\ ﻿\ bonus|redeem\ padel\ allowance\ benefit\ bonus|claim\ padel\ allowance\ benefit\ voucher|padel\ allowance\ benefit\ bonus\ worth\ \$587|padel\ allowance\ benefit\ voucher\ worth\ \$587|padel\ allowance\ benefit\ for\ salaried\ workers|padel\ allowance\ benefits\ for\ salaried\ workers|padel\ allowance\ benefit\ voucher\ hybrid|padel\ allowance\ benefits\ bonus\ hybrid|padel\ allowance\ benefit\ worth\ \$5015\.|padel\ allowance\ benefit\ worth\ \$5017|padel\ allowance\ benefits\ worth\ \$5017|padel\ allowance\ benefit\ worth\ \$5018|padel\ allowance\ benefit\ worth\ collecting|padel\ allowance\ benefits\ worth\ collecting|padel\ allowance\ benefit–prize|padel\ allowance\ benefits–prize|padel\ allowance\ benefit\ \-\ voucher|padel\ allowance\ benefit\ —\ voucher|padel\ allowance\ benefit\ \-\ ticket|padel\ allowance\ benefit\ —\ ticket|padel\ allowance\ benefit﻿voucher|padel\ allowance\ benefits﻿voucher|padel\ allowance\ benefit​voucher|padel\ allowance\ benefit\ ​voucher|padel\ allowance\ benefit\ ﻿voucher|padel\ allowance\ benefits\ ﻿\ voucher|redeem\ padel\ allowance\ benefit\ voucher|claim\ padel\ allowance\ benefit\ ticket|padel\ allowance\ benefit\ voucher\ worth\ \$588|padel\ allowance\ benefit\ ticket\ worth\ \$588|padel\ allowance\ benefit\ ticket\ hybrid|padel\ allowance\ benefits\ voucher\ hybrid|padel\ allowance\ benefit\ worth\ \$5017\.|padel\ allowance\ benefit\ worth\ \$5019|padel\ allowance\ benefits\ worth\ \$5019|padel\ allowance\ benefit\ worth\ \$5020|padel\ allowance\ benefit\ worth\ gathering|padel\ allowance\ benefits\ worth\ gathering|padel\ allowance\ benefit–ticket|padel\ allowance\ benefits–ticket|padel\ allowance\ benefit\ \-\ pass|padel\ allowance\ benefit\ —\ pass|padel\ allowance\ benefit\ \-\ credit|padel\ allowance\ benefit\ —\ credit|padel\ allowance\ benefit﻿ticket|padel\ allowance\ benefits﻿ticket|padel\ allowance\ benefit​ticket|padel\ allowance\ benefit\ ​ticket|padel\ allowance\ benefit\ ﻿ticket|padel\ allowance\ benefits\ ﻿\ ticket|redeem\ padel\ allowance\ benefit\ ticket|claim\ padel\ allowance\ benefit\ pass|padel\ allowance\ benefit\ pass\ worth\ \$589|padel\ allowance\ benefit\ credit\ worth\ \$589|padel\ allowance\ benefit\ pass\ hybrid|padel\ allowance\ benefits\ ticket\ hybrid|padel\ allowance\ benefit\ worth\ \$5019\.|padel\ allowance\ benefit\ worth\ \$5021|padel\ allowance\ benefits\ worth\ \$5021|padel\ allowance\ benefit\ worth\ \$5022|padel\ allowance\ benefit\ worth\ harvesting|padel\ allowance\ benefits\ worth\ harvesting|padel\ allowance\ benefit–pass|padel\ allowance\ benefits–pass|padel\ allowance\ benefit\ \-\ rental|padel\ allowance\ benefit\ —\ rental|padel\ allowance\ benefit﻿pass|padel\ allowance\ benefits﻿pass|padel\ allowance\ benefit​pass|padel\ allowance\ benefit\ ​pass|padel\ allowance\ benefit\ ﻿pass|padel\ allowance\ benefits\ ﻿\ pass|redeem\ padel\ allowance\ benefit\ pass|claim\ padel\ allowance\ benefit\ allowance|padel\ allowance\ benefit\ allowance\ worth\ \$590|padel\ allowance\ benefit\ rental\ worth\ \$590|padel\ allowance\ benefit\ for\ permanent\ workers|padel\ allowance\ benefits\ for\ permanent\ workers|padel\ allowance\ benefit\ allowance\ hybrid|padel\ allowance\ benefits\ pass\ hybrid|padel\ allowance\ benefit\ worth\ \$5021\.|padel\ allowance\ benefit\ worth\ \$5023|padel\ allowance\ benefits\ worth\ \$5023|padel\ allowance\ benefit\ worth\ \$5024|padel\ allowance\ benefit\ worth\ storing|padel\ allowance\ benefits\ worth\ storing|padel\ allowance\ benefit–rental|padel\ allowance\ benefits–rental|padel\ allowance\ benefit\ \-\ lease|padel\ allowance\ benefit\ —\ lease|padel\ allowance\ benefit\ \-\ hire|padel\ allowance\ benefit\ —\ hire|padel\ allowance\ benefit﻿rental|padel\ allowance\ benefits﻿rental|padel\ allowance\ benefit​rental|padel\ allowance\ benefit\ ​rental|padel\ allowance\ benefit\ ﻿rental|padel\ allowance\ benefits\ ﻿\ rental|redeem\ padel\ allowance\ benefit\ rental|claim\ padel\ allowance\ benefit\ lease|padel\ allowance\ benefit\ lease\ worth\ \$591|padel\ allowance\ benefit\ hire\ worth\ \$591|padel\ allowance\ benefit\ for\ union\ workers|padel\ allowance\ benefits\ for\ union\ workers|padel\ allowance\ benefit\ lease\ hybrid|padel\ allowance\ benefits\ rental\ hybrid|padel\ allowance\ benefit\ worth\ \$5023\.|padel\ allowance\ benefit\ worth\ \$5025|padel\ allowance\ benefits\ worth\ \$5025|padel\ allowance\ benefit\ worth\ \$5026|padel\ allowance\ benefit\ worth\ banking|padel\ allowance\ benefits\ worth\ banking|padel\ allowance\ benefit–lease|padel\ allowance\ benefits–lease|padel\ allowance\ benefit\ \-\ deposit|padel\ allowance\ benefit\ —\ deposit|padel\ allowance\ benefit\ \-\ subsidy|padel\ allowance\ benefit\ —\ subsidy|padel\ allowance\ benefit﻿lease|padel\ allowance\ benefits﻿lease|padel\ allowance\ benefit​lease|padel\ allowance\ benefit\ ​lease|padel\ allowance\ benefit\ ﻿lease|padel\ allowance\ benefits\ ﻿\ lease|redeem\ padel\ allowance\ benefit\ lease|claim\ padel\ allowance\ benefit\ deposit|padel\ allowance\ benefit\ deposit\ worth\ \$592|padel\ allowance\ benefit\ subsidy\ worth\ \$592|padel\ allowance\ benefit\ for\ night\ workers|padel\ allowance\ benefits\ for\ night\ workers|padel\ allowance\ benefit\ deposit\ hybrid|padel\ allowance\ benefits\ lease\ hybrid|padel\ allowance\ benefit\ worth\ \$5025\.|padel\ allowance\ benefit\ worth\ \$5027|padel\ allowance\ benefits\ worth\ \$5027|padel\ allowance\ benefit\ worth\ \$5028|padel\ allowance\ benefit\ worth\ saving|padel\ allowance\ benefits\ worth\ saving|padel\ allowance\ benefit–deposit|padel\ allowance\ benefits–deposit|padel\ allowance\ benefit﻿deposit|padel\ allowance\ benefits﻿deposit|padel\ allowance\ benefit​deposit|padel\ allowance\ benefit\ ​deposit|padel\ allowance\ benefit\ ﻿deposit|padel\ allowance\ benefits\ ﻿\ deposit|redeem\ padel\ allowance\ benefit\ deposit|padel\ allowance\ benefit\ lease\ worth\ \$593|padel\ allowance\ benefit\ credit\ worth\ \$593|padel\ allowance\ benefit\ for\ day\ workers|padel\ allowance\ benefits\ for\ day\ workers|padel\ allowance\ benefits\ deposit\ hybrid|padel\ allowance\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
