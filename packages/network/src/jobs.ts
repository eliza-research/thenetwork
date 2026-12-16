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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cosplay\ pass\ benefit|cosplay\ pass\ benefit\ program|cosplay\ pass\ provided\ benefit|cosplay\ pass\ allowance\ benefit|cosplay\ pass\ stipend\ benefit|cosplay\ pass\ coverage\ benefit|cosplay\ pass\ perk\ benefit\ program|cosplay\ pass\ access\ benefit\ program|cosplay\ pass\ benefit\ provided|employee\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ program\ provided|cosplay\ pass\ benefits|cosplay\ pass\ benefit\ included|cosplay\ pass\ benefit\ package|includes\ cosplay\ pass\ benefit|free\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\-program|cosplay\-pass\ benefit\-program|cosplay\ pass\ benefit\ plan|cosplay\ pass\ benefit\ offered|cosplay\ pass\ benefits\ program|cosplay\ pass\-benefit|cosplay\-pass\ benefit|cosplay\-pass\-benefit|cosplay\ pass\-benefit\ program|cosplay\ pass\ benefits\ package|employee\ cosplay\ pass\ benefits|cosplay\ pass\ benefits\ included|cosplay\-pass\ benefits|cosplay\ pass\ benefits\ plan|cosplay\ pass\ benefits\ offered|includes\ cosplay\ pass\ benefits|free\ cosplay\ pass\ benefits|a\ cosplay\ pass\ benefit|the\ cosplay\ pass\ benefit|\(cosplay\ pass\ benefit\)|cosplay\ pass\ benefit\?|cosplay\ pass\ benefit:|cosplay\ pass\ benefits\ program\ provided|cosplay–pass\ benefit|a\ cosplay\ pass\ benefits|the\ cosplay\ pass\ benefits|free\ cosplay\ pass\ benefits\ program|includes\ cosplay\ pass\ benefit\ program|free\ cosplay\ pass\ benefit\ program|cosplay\ pass\ benefit\ available|cosplay\ pass\ benefits\ available|employee\ cosplay\ pass\ benefits\ program|our\ cosplay\ pass\ benefit|with\ cosplay\ pass\ benefit|cosplay\ pass–benefit|cosplay\ pass\ benefit\ for\ employees|cosplay\ pass\ benefits\ for\ employees|cosplay\ pass\ benefit\ for\ all\ employees|cosplay\ pass\ benefits\ for\ all\ employees|cosplay\ pass\ benefit\ for\ staff|cosplay\ pass\ benefits\ for\ staff|cosplay\ pass\ benefit\ for\ all\ staff|cosplay\ pass\ benefits\ for\ all\ staff|cosplay—pass\ benefit|cosplay\ pass—benefit|cosplay—pass\ benefits|cosplay\ pass—benefits|cosplay–pass\ benefits|cosplay\ pass–benefits|cosplay\ pass\-benefits|cosplay\-pass\-benefits|cosplay\ pass\-benefits\ program|cosplay\-pass\ benefits\ program|cosplay\-pass\ benefit\ program|cosplay\-pass\ benefit\ plan|cosplay\-pass\ benefits\ plan|cosplay\ pass\ benefit\ programs|cosplay\ pass\ benefits\ programs|cosplay\ pass\ benefits\-program|cosplay–pass\ benefit\ program|cosplay—pass\ benefit\ program|a\ cosplay\ pass\ benefit\ program|the\ cosplay\ pass\ benefit\ program|a\ cosplay\ pass\ benefits\ program|cosplay–pass–benefit|cosplay–pass–benefits|cosplay—pass—benefit|cosplay\ pass\ benefit\ for\ team|cosplay\ pass\ benefits\ for\ team|cosplay\ pass\ benefit\ for\ the\ team|cosplay\ pass\ benefits\ for\ the\ team|including\ cosplay\ pass\ benefit|including\ cosplay\ pass\ benefits|includes\ a\ cosplay\ pass\ benefit|includes\ the\ cosplay\ pass\ benefit|including\ a\ cosplay\ pass\ benefit|including\ the\ cosplay\ pass\ benefit|your\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ packages|cosplay\ pass\ benefit\ plans|cosplay\ pass\ benefits\ packages|cosplay\ pass\ benefits\ plans|cosplay\ pass\ benefit\ for\ everyone|cosplay\ pass\ benefits\ for\ everyone|cosplay\ pass\ benefit\ for\ members|cosplay\ pass\ benefit\ for\ workers|cosplay—pass—benefits|cosplay\ pass\ benefit\ for\ team\ members|cosplay\ pass\ benefits\ for\ team\ members|cosplay\ pass\ benefit\ for\ colleagues|cosplay\ pass\ benefits\ for\ colleagues|cosplay\ pass\ benefit\ for\ teammates|cosplay\ pass\ benefits\ for\ teammates|cosplay\ pass\ benefits\ for\ workers|cosplay\ pass\ benefit\ for\ all\ workers|cosplay\ pass\ benefit\ for\ personnel|cosplay\ pass\ benefits\ for\ personnel|cosplay\ pass\ benefits\ for\ all\ workers|cosplay\ pass\ benefit\ for\ all\ colleagues|cosplay\ pass\ benefits\ for\ all\ colleagues|cosplay\ pass\ benefit\ for\ all\ teammates|cosplay\ pass\ benefits\ for\ all\ teammates|cosplay\ pass\ benefit\ for\ all\ personnel|cosplay\ pass\ benefits\ for\ all\ personnel|cosplay\ pass\ benefits\ for\ all\ members|cosplay\ pass\ benefit\ for\ all\ members|cosplay\ pass\ benefit\ program\ for\ employees|cosplay\ pass\ benefits\ program\ for\ employees|cosplay\ pass\ benefit\ plan\ for\ staff|cosplay\ pass\ benefits\ plan\ for\ staff|cosplay\ pass\ benefit\ program\ for\ staff|cosplay\ pass\ benefit\ plan\ for\ employees|cosplay\ pass\ benefits\ program\ for\ staff|cosplay\ pass\ benefits\ plan\ for\ employees|cosplay\ pass\ benefit\ for\ our\ staff|cosplay\ pass\ benefits\ for\ our\ staff|cosplay\ pass\ benefit\ for\ our\ team|cosplay\ pass\ benefits\ for\ our\ team|cosplay\ pass\ benefit\ for\ our\ employees|employee\ cosplay\ pass\ benefit\ program|employee\ cosplay\ pass\ benefit\ plan|employees\ cosplay\ pass\ benefit\ program|staff\ cosplay\ pass\ benefit\ program|monthly\ cosplay\ pass\ benefit|monthly\ cosplay\ pass\ benefits|monthly\ cosplay\ pass\ benefit\ program|monthly\ cosplay\ pass\ benefits\ program|monthly\ cosplay\ pass\ benefit\ plan|monthly\ cosplay\ pass\ benefits\ plan|free\ cosplay\ pass\ benefit\ plan|free\ cosplay\ pass\ benefits\ plan|cosplay\ pass\ benefit\ plan\ provided|cosplay\ pass\ benefits\ plan\ provided|cosplay\ pass\ benefit\ package\ provided|our\ cosplay\ pass\ benefits|cosplay\-pass\ benefit\ for\ staff|cosplay\-pass\ benefits\ for\ staff|cosplay\-pass\ benefit\ for\ employees|cosplay\-pass\ benefit\ for\ team|cosplay\-pass\ benefit\ for\ all\ employees|cosplay\-pass\ benefit\ for\ all\ staff|cosplay\ pass\ benefit\ for\ contractors|cosplay\ pass\ benefits\ for\ contractors|cosplay\ pass\ benefit\ scheme|cosplay\ pass\ benefits\ scheme|a\ cosplay\-pass\-benefit|a\ cosplay\-pass\ benefit|a\ cosplay\ pass\-benefit|the\ cosplay\-pass\-benefit|the\ cosplay\-pass\ benefits|the\ cosplay\ pass\-benefits|the\ cosplay\-pass\-benefits|cosplay\-pass\ benefits\ programs|cosplay\-pass\-benefits\ programs|cosplay\ pass\-benefits\ programs|annual\ cosplay\ pass\ benefit|annual\ cosplay\ pass\ benefits|annual\ cosplay\ pass\ benefit\ program|annual\ cosplay\ pass\ benefit\ plan|cosplay\ pass\ benefit\ for\ interns|cosplay\ pass\ benefits\ for\ interns|cosplay\ pass\ benefit\ program\ for\ interns|generous\ cosplay\ pass\ benefit|generous\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ for\ you|cosplay\ pass\ benefits\ for\ you|with\ a\ cosplay\ pass\ benefit|with\ a\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ program\ for\ team|cosplay\ pass\ benefits\ program\ for\ team|cosplay\ pass\ benefit\ plan\ for\ team|cosplay\ pass\ benefits\ plan\ for\ team|cosplay\ pass\ benefit\ program\ for\ the\ team|cosplay\ pass\ benefit\ plan\ for\ the\ team|cosplay\ pass\ benefit\ program\ for\ our\ team|cosplay\ pass\ benefit\ plan\ for\ our\ team|cosplay\ pass\ benefit\ package\ for\ team|cosplay\ pass\ benefits\ package\ for\ team|cosplay\ pass\ benefit\ programs\ for\ team|cosplay\ pass\ benefit\ plans\ for\ team|cosplay\ pass\ benefit\ for\ new\ hires|cosplay\ pass\ benefits\ for\ new\ hires|cosplay\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cosplay\ pass\ benefit|quarterly\ cosplay\ pass\ benefits|quarterly\ cosplay\ pass\ benefit\ program|quarterly\ cosplay\ pass\ benefit\ plan|cosplay\ passs\ benefit|cosplay\ passs\ benefits|cosplay\ pass\ benefit\ monthly|cosplay\ pass\ benefits\ monthly|wellness\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\.\.\.|cosplay\ pass\ benefit\ program\ for\ all\ employees|cosplay\ pass\ benefit\ plan\ for\ all\ staff|cosplay\ pass\ benefit\ package\ for\ employees|cosplay\ pass\ benefit\ program\ for\ contractors|cosplay\ pass\ benefit\ scheme\ for\ employees|cosplay\ pass\ benefit\ for\ all\ team\ members|cosplay\ pass\ benefit\ available\ for\ employees|cosplay\ pass\ benefit\ included\ for\ staff|cosplay\ pass\ benefit\ stipend|cosplay\ pass\ benefit\ of\ \$100|cosplay\ pass\ benefits\ program\ for\ all\ employees|cosplay\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cosplay\ pass\ benefit|free\ monthly\ cosplay\ pass\ benefits|monthly\ free\ cosplay\ pass\ benefit|free\ weekly\ cosplay\ pass\ benefit|free\ annual\ cosplay\ pass\ benefit|free\ quarterly\ cosplay\ pass\ benefit|weekly\ cosplay\ pass\ benefit|weekly\ cosplay\ pass\ benefits|daily\ cosplay\ pass\ benefit|daily\ cosplay\ pass\ benefits|generous\ cosplay\ pass\ benefit\ program|generous\ cosplay\ pass\ benefits\ program|generous\ cosplay\ pass\ benefit\ plan|generous\ cosplay\ pass\ benefit\ package|monthly\ cosplay\ pass\ benefit\ package|monthly\ cosplay\ pass\ benefits\ package|annual\ cosplay\ pass\ benefit\ package|quarterly\ cosplay\ pass\ benefit\ package|weekly\ cosplay\ pass\ benefit\ package|monthly\ cosplay\ pass\ stipend\ benefit|cosplay\ pass\ benefit\ entitlement|cosplay\ pass\ benefits\ entitlement|cosplay\ pass\ benefit\ offer|cosplay\ pass\ benefits\ offer|cosplay\ pass\ benefit\ perk|cosplay\ pass\ benefits\ perk|cosplay\ pass\ benefit\ available\ for\ staff|cosplay\ pass\ benefit\ \(included\)|cosplay\ pass\ benefits\ \(included\)|free\ cosplay\ pass\ benefit\ for\ staff|free\ cosplay\ pass\ benefits\ for\ staff|free\ cosplay\ pass\ benefit\ for\ employees|free\ cosplay\ pass\ benefits\ for\ employees|free\ cosplay\ pass\ benefit\ for\ team|free\ cosplay\ pass\ benefit\ for\ all\ staff|free\ cosplay\ pass\ benefit\ for\ our\ staff|free\ cosplay\ pass\ benefit\ for\ our\ team|our\ cosplay\ pass\ benefit\ program|our\ cosplay\ pass\ benefits\ program|our\ cosplay\ pass\ benefit\ plan|our\ cosplay\ pass\ benefits\ plan|our\ cosplay\ pass\ benefit\ package|our\ cosplay\ pass\ benefits\ package|your\ cosplay\ pass\ benefit\ program|your\ cosplay\ pass\ benefit\ plan|cosplay\ pass\ benefit\ for\ remote\ staff|cosplay\ pass\ benefits\ for\ remote\ staff|cosplay\ pass\ benefit\ for\ remote\ employees|cosplay\ pass\ benefits\ for\ remote\ employees|cosplay\ pass\ benefit\ for\ remote\ team|cosplay\ pass\ benefit\ for\ remote\ workers|cosplay\ pass\ benefit\ for\ remote\ team\ members|remote\ cosplay\ pass\ benefit|remote\ cosplay\ pass\ benefits|remote\ cosplay\ pass\ benefit\ program|cosplay\ pass\ benefit\ for\ hybrid\ staff|cosplay\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ for\ on\-site\ staff|staff\ cosplay\ pass\ benefit|staff\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ schemes|cosplay\ pass\ benefits\ schemes|cosplay\ pass\ benefit\ of\ \$50|cosplay\ pass\ benefits\ of\ \$50|cosplay\ pass\ benefit\ of\ \$25|cosplay\ pass\ benefit\ of\ \$200|monthly\ free\ cosplay\ pass\ benefits|free\ monthly\ cosplay\ pass\ benefit\ program|with\ cosplay\ pass\ benefits|with\ the\ cosplay\ pass\ benefit|with\ the\ cosplay\ pass\ benefits|our\ cosplay\ pass\ benefit\ for\ staff|our\ cosplay\ pass\ benefits\ for\ staff|our\ cosplay\ pass\ benefit\ for\ employees|our\ cosplay\ pass\ benefit\ for\ team|your\ cosplay\ pass\ benefit\ for\ staff|cosplay\ pass\ benefits\ provided|cosplay\ pass\ benefit\ provided\ for\ staff|weekly\ cosplay\ pass\ benefit\ program|weekly\ cosplay\ pass\ benefits\ program|weekly\ cosplay\ pass\ benefit\ plan|daily\ cosplay\ pass\ benefit\ program|cosplay\ pass\ benefit\ for\ part\-timers|cosplay\ pass\ benefits\ for\ part\-timers|cosplay\ pass\ benefit\ for\ part\-time\ staff|cosplay\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cosplay\ pass\ benefit|complimentary\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ for\ vendors|cosplay\ pass\ benefits\ for\ vendors|cosplay\ pass\ benefit\ onsite|cosplay\ pass\ benefits\ onsite|cosplay\ pass\ benefit\ on\-site|cosplay\ pass\ benefit\ for\ seasonal\ staff|cosplay\ pass\ benefits\ for\ seasonal\ staff|cosplay\ pass\ benefit\ for\ temporary\ staff|cosplay\ pass\ benefits\ for\ temporary\ staff|cosplay\ pass\ benefit\ for\ contract\ staff|cosplay\ pass\ benefits\ for\ contract\ staff|cosplay\ pass\ benefits\ for\ on\-site\ staff|cosplay\ pass\ benefits\ for\ on\-site\ employees|cosplay\ pass\ benefits\ for\ hybrid\ staff|cosplay\ pass\ benefits\ for\ hybrid\ employees|cosplay\ pass\ benefit\ for\ hybrid\ team|cosplay\ pass\ benefits\ for\ hybrid\ team|cosplay\ pass\ benefits\ for\ remote\ workers|cosplay\ pass\ benefit\ for\ on\-site\ team|cosplay\ pass\ benefits\ for\ on\-site\ team|cosplay\ pass\ benefit\ for\ on\-site\ workers|cosplay\ pass\ benefits\ for\ on\-site\ workers|cosplay\ pass\ benefit\ included\ for\ everyone|cosplay\ pass\ benefits\ included\ for\ everyone|cosplay\ pass\ benefit\ \(free\)|cosplay\ pass\ benefits\ \(free\)|cosplay\ pass\ benefit\ for\ seasonal\ employees|cosplay\ pass\ benefit\ for\ temporary\ employees|seasonal\ cosplay\ pass\ benefit|temporary\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ for\ seasonal\ workers|cosplay\ pass\ benefits\ for\ seasonal\ workers|cosplay\ pass\ benefit\ for\ contract\ workers|cosplay\ pass\ benefits\ for\ contract\ workers|cosplay\ pass\ benefit\ for\ hybrid\ workers|cosplay\ pass\ benefits\ for\ hybrid\ workers|cosplay\ pass\ benefit\ options|cosplay\ pass\ benefits\ options|cosplay\ pass\ benefit\ option|cosplay\ pass\ benefit\ for\ volunteers|cosplay\ pass\ benefits\ for\ volunteers|cosplay\ pass\ benefits\?|cosplay\ pass\ benefits:|cosplay\ pass\ benefits\.|cosplay\ pass\ benefits!|cosplay\ pass\ benefits\)|cosplay\ pass\ benefit\ included\ for\ all|employees\ cosplay\ pass\ benefit|employees\ cosplay\ pass\ benefits|a\ cosplay\ pass\ benefit\ for\ employees|a\ cosplay\ pass\ benefit\ for\ staff|the\ cosplay\ pass\ benefit\ for\ employees|the\ cosplay\ pass\ benefit\ for\ staff|cosplay\ pass\ benefit\ for\ the\ whole\ team|cosplay\ pass\ benefits\ for\ the\ whole\ team|cosplay\ pass\ benefit\ for\ everybody|cosplay\ pass\ benefits\ for\ everybody|paid\ cosplay\ pass\ benefit|paid\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ reimbursement|cosplay\ pass\ benefits\ reimbursement|cosplay\ pass\ benefit\ for\ new\ staff|cosplay\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cosplay\ pass\ benefit|includes\ generous\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ for\ new\ employees|cosplay\ pass\ benefits\ for\ new\ employees|cosplay\ pass\ benefit\ for\ all|cosplay\ pass\ benefits\ for\ all|cosplay\ pass\ benefit\ for\ the\ staff|cosplay\ pass\ benefits\ for\ the\ staff|cosplay\ pass\ benefit\ for\ the\ employees|cosplay\ pass\ benefits\ for\ the\ employees|cosplay\ pass\ benefit\ for\ people|cosplay\ pass\ benefits\ for\ people|cosplay\ pass\ benefit\ for\ the\ office|cosplay\ pass\ benefits\ for\ the\ office|offers\ cosplay\ pass\ benefit|offers\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ at\ no\ cost|cosplay\ pass\ benefits\ at\ no\ cost|cosplay\ pass\ benefit\ annually|cosplay\ pass\ benefits\ annually|cosplay\ pass\ benefit\ yearly|cosplay\ pass\ benefits\ yearly|cosplay\ pass\ benefit\ for\ staff\ members|cosplay\ pass\ benefits\ for\ staff\ members|cosplay\ pass\ benefit\ of\ \$75|cosplay\ pass\ benefit\ of\ \$150|cosplay\ pass\ benefit\ of\ \$1000|yearly\ cosplay\ pass\ benefit|yearly\ cosplay\ pass\ benefits|we\ offer\ a\ cosplay\ pass\ benefit|we\ offer\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ applies|cosplay\ pass\ benefits\ apply|cosplay\ pass\ benefit\ eligibility|cosplay\ pass\ benefits\ eligibility|cosplay\ pass\ benefit\ for\ freelancers|cosplay\ pass\ benefits\ for\ freelancers|cosplay\ pass\ benefit\ for\ gig\ workers|cosplay\ pass\ benefit\ for\ shift\ workers|cosplay\ pass\ benefit\ for\ night\ staff|cosplay\ pass\ benefit\ for\ weekend\ staff|cosplay\ pass\ benefit\ for\ hourly\ staff|cosplay\ pass\ benefit\ for\ managers|cosplay\ pass\ benefit\ for\ directors|cosplay\ pass\ benefit\ for\ drivers|cosplay\ pass\ benefit\ for\ nurses|cosplay\ pass\ benefit\ for\ trainees|cosplay\ pass\ benefit\ for\ part\-time\ workers|cosplay\ pass\ benefits\ for\ part\-time\ workers|cosplay\ pass\ benefit\ for\ full\-time\ workers|cosplay\ pass\ benefits\ for\ full\-time\ workers|cosplay\ pass\ benefit\ for\ our\ contractors|cosplay\ pass\ benefits\ for\ our\ contractors|cosplay\ pass\ benefit\ of\ \$250|cosplay\ pass\ benefit\ of\ \$300|cosplay\ pass\ benefit\ worth\ \$100|cosplay\ pass\ benefit\ worth\ \$500|cosplay\ pass\ benefit\ up\ to\ \$100|cosplay\ pass\ benefits\ up\ to\ \$100|cosplay\ pass\ benefit\ \(monthly\)|cosplay\ pass\ benefits\ \(monthly\)|cosplay\ pass\ benefit\ \(remote\)|cosplay\ pass\ benefit\ \(for\ employees\)|cosplay\ pass\ benefit\ subsidy|cosplay\ pass\ benefit\ discount|cosplay\ pass\ benefit\ voucher|subsidized\ cosplay\ pass\ benefit|subsidized\ cosplay\ pass\ benefits|company\ cosplay\ pass\ benefit|company\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ –\ program|cosplay\ pass\ benefit\ –\ included|cosplay\ pass\ benefit!!|cosplay\ pass\ benefits!!|cosplay\ pass\ benefit!\?|cosplay\ pass\ benefit\ for\ students|cosplay\ pass\ benefits\ for\ students|cosplay\ pass\ benefit\ for\ learners|cosplay\ pass\ benefits\ for\ learners|cosplay\ pass\ benefit\ for\ pupils|cosplay\ pass\ benefit\ for\ teachers|cosplay\ pass\ benefit\ for\ parents|cosplay\ pass\ benefit\ for\ graduates|cosplay\ pass\ benefit\ for\ alumni|cosplay\ pass\ benefit\ for\ a\ student|student\ cosplay\ pass\ benefit|student\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ credit|cosplay\ pass\ benefits\ credit|cosplay\ pass\ benefit\ credits|cosplay\ pass\ benefit\ worth\ \$250|cosplay\ pass\ benefits\ worth\ \$250|cosplay\ pass\ benefit\ worth\ \$50|cosplay\ pass\ benefit\ worth\ \$200|cosplay\ pass\ benefit\ worth\ \$75|cosplay\ pass\ benefit\ worth\ \$150|cosplay\ pass\ benefit\ of\ \$500|cosplay\ pass\ benefits\ of\ \$500|cosplay\ pass\ benefit\ up\ to\ \$250|cosplay\ pass\ benefits\ up\ to\ \$250|cosplay\ pass\ benefit\ allowance|cosplay\ pass\ benefits\ allowance|cosplay\ pass\ benefit\ cashback|cosplay\ pass\ benefit\ rebate|cosplay\ pass\ benefit\ refund|cosplay\ pass\ benefit\-programs|cosplay\ pass\ benefits\-programs|cosplay\ pass\ benefit\-plans|cosplay\ pass\ benefit\-packages|cosplay\ pass\ benefit–program|cosplay\ pass\ benefit–programs|cosplay\ pass\ benefit–plan|cosplay\ pass\ benefit–plans|cosplay\ pass\ benefit–package|cosplay\ pass\ benefit–packages|cosplay\ pass\ benefits–program|cosplay\ pass\ benefits–programs|cosplay\ pass\ benefit—program|cosplay\ pass\ benefit—programs|cosplay\ pass\ benefit—plan|cosplay\ pass\ benefit—package|cosplay\ pass\ benefit\ \(staff\)|cosplay\ pass\ benefits\ \(staff\)|cosplay\ pass\ benefit\ \(employees\)|cosplay\ pass\ benefit\ \(team\)|cosplay\ pass\ benefit\ \(all\ staff\)|cosplay\ pass\ benefit\ \(everyone\)|cosplay\ pass\ benefit\ \(for\ staff\)|no\ cosplay\ pass\ benefit|no\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ policy|cosplay\ pass\ benefits\ policy|cosplay\ pass\ benefit\ policies|cosplay\ pass\ benefits–plan|cosplay\ pass\ benefits–plans|cosplay\ pass\ benefits–package|cosplay\ pass\ benefits–packages|cosplay\ pass\ benefits—program|cosplay\ pass\ benefits—programs|cosplay\ pass\ benefits—plan|cosplay\ pass\ benefits—plans|cosplay\ pass\ benefits—package|cosplay\ pass\ benefits—packages|cosplay\ pass\ benefit—plans|cosplay\ pass\ benefit—packages|cosplay\ pass\ benefit\-perk|cosplay\ pass\ benefit\-perks|cosplay\ pass\ benefits\-perk|cosplay\ pass\ benefit\-scheme|cosplay\ pass\ benefit\-schemes|cosplay\ pass\ benefit\-option|cosplay\ pass\ benefit\-options|cosplay\ pass\ benefit\-policy|cosplay\ pass\ benefit\-policies|cosplay\ pass\ benefit\-entitlement|cosplay\ pass\ benefit\-reimbursement|cosplay\ pass\ benefit\-stipend|cosplay\ pass\ benefit\-allowance|a\ cosplay\ pass\ benefit\ plan|a\ cosplay\ pass\ benefit\ plans|a\ cosplay\ pass\ benefit\ package|a\ cosplay\ pass\ benefit\ packages|a\ cosplay\ pass\ benefits\ plan|a\ cosplay\ pass\ benefits\ package|a\ cosplay\ pass\ benefit\ perk|a\ cosplay\ pass\ benefit\ scheme|a\ cosplay\ pass\ benefit\ policy|the\ cosplay\ pass\ benefit\ plan|the\ cosplay\ pass\ benefit\ package|the\ cosplay\ pass\ benefits\ plan|the\ cosplay\ pass\ benefits\ package|the\ cosplay\ pass\ benefit\ perk|the\ cosplay\ pass\ benefit\ scheme|cosplay\ pass\ benefit\ today|cosplay\ pass\ benefits\ today|cosplay\ pass\ benefit\ now|cosplay\ pass\ benefits\ now|cosplay\ pass\ benefit\ plan\ today|cosplay\ pass\ benefit\ program\ today|cosplay\ pass\ benefit\ of\ \$400|cosplay\ pass\ benefits\ of\ \$400|cosplay\ pass\ benefit\ worth\ \$400|cosplay\ pass\ benefits\ worth\ \$400|cosplay\ pass\ benefit\ up\ to\ \$400|cosplay\ pass\ benefits\ up\ to\ \$400|cosplay\ pass\ benefit\ of\ \$600|cosplay\ pass\ benefits\ of\ \$600|cosplay\ pass\ benefit\ worth\ \$600|cosplay\ pass\ benefits\ worth\ \$600|cosplay\ pass\ benefit\ up\ to\ \$600|cosplay\ pass\ benefits\ up\ to\ \$600|cosplay\ pass\ benefit\ of\ \$800|cosplay\ pass\ benefits\ of\ \$800|cosplay\ pass\ benefit\ worth\ \$800|cosplay\ pass\ benefits\ worth\ \$800|cosplay\ pass\ benefit\ up\ to\ \$800|cosplay\ pass\ benefits\ up\ to\ \$800|cosplay\ pass\ benefit\ for\ dads|cosplay\ pass\ benefits\ for\ dads|cosplay\ pass\ benefit\ for\ fathers|cosplay\ pass\ benefits\ for\ fathers|cosplay\ pass\ benefits\ for\ parents|cosplay\ pass\ benefit\ for\ crew|cosplay\ pass\ benefits\ for\ crew|cosplay\ pass\ benefit\ for\ aides|cosplay\ pass\ benefits\ for\ aides|cosplay\ pass\ benefit\ for\ temps|cosplay\ pass\ benefits\ for\ temps|cosplay\ pass\ benefit\ for\ helpers|cosplay\ pass\ benefits\ for\ helpers|cosplay\ pass\ benefit\ for\ apprentices|cosplay\ pass\ benefits\ for\ apprentices|cosplay\ pass\ benefit\ for\ applicants|cosplay\ pass\ benefits\ for\ applicants|cosplay\ pass\ benefit\ for\ candidates|cosplay\ pass\ benefits\ for\ candidates|cosplay\ pass\ benefit\ for\ executives|cosplay\ pass\ benefits\ for\ executives|cosplay\ pass\ benefit\ bonus|cosplay\ pass\ benefits\ bonus|cosplay\ pass\ benefit\ grant|cosplay\ pass\ benefits\ grant|cosplay\ pass\ benefit\ points|cosplay\ pass\ benefits\ points|cosplay\ pass\ benefit\ reward|cosplay\ pass\ benefits\ reward|cosplay\ pass\ benefit\ coverage|cosplay\ pass\ benefits\ coverage|cosplay\ pass\ benefit\ fund|cosplay\ pass\ benefits\ fund|cosplay\ pass\ benefit\ support|cosplay\ pass\ benefits\ support|additional\ cosplay\ pass\ benefit|additional\ cosplay\ pass\ benefits|extra\ cosplay\ pass\ benefit|extra\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ \$400|cosplay\ pass\ benefits\ \$400|cosplay\ pass\ benefit\ \$600|cosplay\ pass\ benefits\ \$600|cosplay\ pass\ benefit\ \$800|cosplay\ pass\ benefits\ \$800|cosplay\ pass\ benefit\ \$900|cosplay\ pass\ benefits\ \$900|cosplay\ pass\ benefit\ of\ \$900|cosplay\ pass\ benefits\ of\ \$900|cosplay\ pass\ benefit\ worth\ \$900|cosplay\ pass\ benefits\ worth\ \$900|cosplay\ pass\ benefit\ up\ to\ \$900|cosplay\ pass\ benefits\ up\ to\ \$900|cosplay\ pass\ benefit\ for\ moms|cosplay\ pass\ benefits\ for\ moms|cosplay\ pass\ benefit\ for\ mothers|cosplay\ pass\ benefits\ for\ mothers|cosplay\ pass\ benefit\ for\ kids|cosplay\ pass\ benefits\ for\ kids|cosplay\ pass\ benefit\ for\ children|cosplay\ pass\ benefits\ for\ children|cosplay\ pass\ benefit\ for\ seniors|cosplay\ pass\ benefits\ for\ seniors|cosplay\ pass\ benefit\ for\ retirees|cosplay\ pass\ benefits\ for\ retirees|cosplay\ pass\ benefit\ for\ veterans|cosplay\ pass\ benefits\ for\ veterans|cosplay\ pass\ benefit\ for\ spouses|cosplay\ pass\ benefits\ for\ spouses|cosplay\ pass\ benefit\ for\ partners|cosplay\ pass\ benefits\ for\ partners|cosplay\ pass\ benefit\ for\ families|cosplay\ pass\ benefits\ for\ families|cosplay\ pass\ benefit\ for\ dependents|cosplay\ pass\ benefits\ for\ dependents|cosplay\ pass\ benefit\ card|cosplay\ pass\ benefits\ card|cosplay\ pass\ benefit\ pass|cosplay\ pass\ benefits\ pass|cosplay\ pass\ benefit\ access|cosplay\ pass\ benefits\ access|cosplay\ pass\ benefit\ entry|cosplay\ pass\ benefits\ entry|cosplay\ pass\ benefit\ \$1000|cosplay\ pass\ benefits\ \$1000|cosplay\ pass\ benefit\ worth\ \$1000|cosplay\ pass\ benefits\ worth\ \$1000|cosplay\ pass\ benefit\ up\ to\ \$1000|cosplay\ pass\ benefits\ up\ to\ \$1000|cosplay\ pass\ benefit\ \$125|cosplay\ pass\ benefits\ \$125|cosplay\ pass\ benefit\ \$175|cosplay\ pass\ benefits\ \$175|cosplay\ pass\ benefit\ for\ grandparents|cosplay\ pass\ benefits\ for\ grandparents|cosplay\ pass\ benefit\ for\ toddlers|cosplay\ pass\ benefits\ for\ toddlers|cosplay\ pass\ benefit\ for\ infants|cosplay\ pass\ benefits\ for\ infants|cosplay\ pass\ benefit\ for\ babies|cosplay\ pass\ benefits\ for\ babies|cosplay\ pass\ benefit\ for\ teens|cosplay\ pass\ benefits\ for\ teens|cosplay\ pass\ benefit\ for\ teenagers|cosplay\ pass\ benefits\ for\ teenagers|cosplay\ pass\ benefit\ for\ adults|cosplay\ pass\ benefits\ for\ adults|cosplay\ pass\ benefit\ for\ women|cosplay\ pass\ benefits\ for\ women|cosplay\ pass\ benefit\ for\ men|cosplay\ pass\ benefits\ for\ men|cosplay\ pass\ benefit\ for\ girls|cosplay\ pass\ benefits\ for\ girls|cosplay\ pass\ benefit\ for\ boys|cosplay\ pass\ benefits\ for\ boys|cosplay\ pass\ benefit\ ticket|cosplay\ pass\ benefits\ ticket|cosplay\ pass\ benefits\ voucher|cosplay\ pass\ benefit\ membership|cosplay\ pass\ benefits\ membership|cosplay\ pass\ benefit\ subscription|cosplay\ pass\ benefits\ subscription|cosplay\ pass\ benefit\ \$1500|cosplay\ pass\ benefits\ \$1500|cosplay\ pass\ benefit\ worth\ \$1500|cosplay\ pass\ benefits\ worth\ \$1500|cosplay\ pass\ benefit\ up\ to\ \$1500|cosplay\ pass\ benefits\ up\ to\ \$1500|cosplay\ pass\ benefit\ \$225|cosplay\ pass\ benefits\ \$225|cosplay\ pass\ benefit\ \$275|cosplay\ pass\ benefits\ \$275|cosplay\ pass\ benefit\ is\ included|cosplay\ pass\ benefits\ are\ included|cosplay\ pass\ benefit\ is\ provided|cosplay\ pass\ benefits\ are\ provided|cosplay\ pass\ benefit\ \-\ included|cosplay\ pass\ benefits\ \-\ included|cosplay\ pass\ benefit\ \-\ provided|cosplay\ pass\ benefits\ \-\ provided|a\ monthly\ cosplay\ pass\ benefit|a\ monthly\ cosplay\ pass\ benefits|the\ monthly\ cosplay\ pass\ benefit|cosplay\ pass\ benefit\ per\ month|cosplay\ pass\ benefits\ per\ month|cosplay\ pass\ benefit\ per\ year|cosplay\ pass\ benefits\ per\ year|cosplay\ pass\ benefit\ \(worth\ \$100\)|cosplay\ pass\ benefits\ \(worth\ \$100\)|cosplay\ pass\ benefit\ \&\ more|cosplay\ pass\ benefits\ \&\ more|cosplay\ pass\ benefit\ from\ day\ one|cosplay\ pass\ benefits\ from\ day\ one|cosplay\ pass\ benefit\ for\ every\ employee|cosplay\ pass\ benefits\ for\ every\ employee|cosplay\ pass\ benefit\ for\ each\ employee|cosplay\ pass\ benefits\ for\ each\ employee|cosplay\ pass\ benefit\ for\ every\ worker|cosplay\ pass\ benefits\ for\ every\ worker|cosplay\ pass\ benefit\ for\ each\ worker|cosplay\ pass\ benefits\ for\ each\ worker|cosplay\ pass\ benefit\ for\ employee|cosplay\ pass\ benefits\ for\ employee|cosplay\ pass\ benefit\ for\ worker|cosplay\ pass\ benefits\ for\ worker|cosplay\ pass\ benefit\ for\ all\ the\ staff|cosplay\ pass\ benefits\ for\ all\ the\ staff|cosplay\ pass\ benefit\ for\ all\ the\ employees|cosplay\ pass\ benefits\ for\ all\ the\ employees|cosplay\ pass\ benefit\ perks|cosplay\ pass\ benefits\ perks|cosplay\ pass\ benefit\ weekly|cosplay\ pass\ benefits\ weekly|cosplay\ pass\ benefit\ \$700|cosplay\ pass\ benefits\ \$700|cosplay\ pass\ benefit\ \$500|cosplay\ pass\ benefits\ \$500|cosplay\ pass\ benefit\ worth\ \$950|cosplay\ pass\ benefits\ worth\ \$950|cosplay\ pass\ benefit\ worth\ \$700|cosplay\ pass\ benefits\ worth\ \$700|cosplay\ pass\ benefit\ up\ to\ \$700|cosplay\ pass\ benefits\ up\ to\ \$700|cosplay\ pass\ benefit\ for\ sons|cosplay\ pass\ benefits\ for\ sons|cosplay\ pass\ benefit\ for\ daughters|cosplay\ pass\ benefits\ for\ daughters|cosplay\ pass\ benefit\ for\ siblings|cosplay\ pass\ benefits\ for\ siblings|cosplay\ pass\ benefit\ for\ brothers|cosplay\ pass\ benefits\ for\ brothers|cosplay\ pass\ benefit\ for\ sisters|cosplay\ pass\ benefits\ for\ sisters|cosplay\ pass\ benefit\ for\ husbands|cosplay\ pass\ benefits\ for\ husbands|cosplay\ pass\ benefit\ for\ wives|cosplay\ pass\ benefits\ for\ wives|cosplay\ pass\ benefit\ for\ grandchildren|cosplay\ pass\ benefits\ for\ grandchildren|cosplay\ pass\ benefit\ for\ nieces|cosplay\ pass\ benefits\ for\ nieces|cosplay\ pass\ benefit\ for\ nephews|cosplay\ pass\ benefits\ for\ nephews|cosplay\ pass\ benefit\ for\ uncles|cosplay\ pass\ benefits\ for\ uncles|cosplay\ pass\ benefit\ for\ aunts|cosplay\ pass\ benefits\ for\ aunts|cosplay\ pass\ benefit\ for\ cousins|cosplay\ pass\ benefits\ for\ cousins|cosplay\ pass\ benefit\ wallet|cosplay\ pass\ benefits\ wallet|cosplay\ pass\ benefit\ gift|cosplay\ pass\ benefits\ gift|cosplay\ pass\ benefit\ coupon|cosplay\ pass\ benefits\ coupon|cosplay\ pass\ benefit\ deal|cosplay\ pass\ benefits\ deal|cosplay\ pass\ benefit\ credit\ card|cosplay\ pass\ benefits\ credit\ card|cosplay\ pass\ benefit\ gift\ card|cosplay\ pass\ benefits\ gift\ card|cosplay\ pass\ benefit\ \$2000|cosplay\ pass\ benefits\ \$2000|cosplay\ pass\ benefit\ worth\ \$2000|cosplay\ pass\ benefits\ worth\ \$2000|cosplay\ pass\ benefit\ up\ to\ \$2000|cosplay\ pass\ benefits\ up\ to\ \$2000|cosplay\ pass\ benefit\ \$325|cosplay\ pass\ benefits\ \$325|cosplay\ pass\ benefit\ \$375|cosplay\ pass\ benefits\ \$375|cosplay\ pass\ benefit…|cosplay\ pass\ benefits…|cosplay\ pass\ benefit\ …|cosplay\ pass\ benefits\ …|cosplay\ pass\ benefit\-|cosplay\ pass\ benefits\-|cosplay\ pass\ benefit\ \-|cosplay\ pass\ benefits\ \-|cosplay\ pass\ benefit–|cosplay\ pass\ benefits–|cosplay\ pass\ benefit—|cosplay\ pass\ benefits—|cosplay\ pass\ benefit\ wallet\ for\ employees|cosplay\ pass\ benefits\ wallet\ for\ employees|cosplay\ pass\ benefit\ wallet\ for\ staff|cosplay\ pass\ benefits\ wallet\ for\ staff|cosplay\ pass\ benefit\ for\ in\-laws|cosplay\ pass\ benefits\ for\ in\-laws|cosplay\ pass\ benefit\ for\ stepchildren|cosplay\ pass\ benefits\ for\ stepchildren|cosplay\ pass\ benefit\ for\ stepkids|cosplay\ pass\ benefits\ for\ stepkids|cosplay\ pass\ benefit\ for\ foster\ children|cosplay\ pass\ benefits\ for\ foster\ children|cosplay\ pass\ benefit\ for\ adopted\ children|cosplay\ pass\ benefits\ for\ adopted\ children|cosplay\ pass\ benefit\ for\ godchildren|cosplay\ pass\ benefits\ for\ godchildren|cosplay\ pass\ benefit\ for\ grandsons|cosplay\ pass\ benefits\ for\ grandsons|cosplay\ pass\ benefit\ for\ granddaughters|cosplay\ pass\ benefits\ for\ granddaughters|cosplay\ pass\ benefit\ for\ great\-grandchildren|cosplay\ pass\ benefits\ for\ great\-grandchildren|cosplay\ pass\ benefit\ for\ parents\-in\-law|cosplay\ pass\ benefits\ for\ parents\-in\-law|cosplay\ pass\ benefit\ for\ mothers\-in\-law|cosplay\ pass\ benefits\ for\ mothers\-in\-law|cosplay\ pass\ benefit\ for\ fathers\-in\-law|cosplay\ pass\ benefits\ for\ fathers\-in\-law|cosplay\ pass\ benefit\ for\ sisters\-in\-law|cosplay\ pass\ benefits\ for\ sisters\-in\-law|cosplay\ pass\ benefit\ for\ brothers\-in\-law|cosplay\ pass\ benefits\ for\ brothers\-in\-law|cosplay\ pass\ benefit\ check|cosplay\ pass\ benefits\ check|cosplay\ pass\ benefit\ payout|cosplay\ pass\ benefits\ payout|cosplay\ pass\ benefit\ app|cosplay\ pass\ benefits\ app|cosplay\ pass\ benefit\ portal|cosplay\ pass\ benefits\ portal|cosplay\ pass\ benefit\ account|cosplay\ pass\ benefits\ account|cosplay\ pass\ benefit\ balance|cosplay\ pass\ benefits\ balance|cosplay\ pass\ benefit\ \$2500|cosplay\ pass\ benefits\ \$2500|cosplay\ pass\ benefit\ worth\ \$2500|cosplay\ pass\ benefits\ worth\ \$2500|cosplay\ pass\ benefit\ up\ to\ \$2500|cosplay\ pass\ benefits\ up\ to\ \$2500|cosplay\ pass\ benefit\ \$100|cosplay\ pass\ benefits\ \$100|cosplay\ pass\ benefit\ \$425|cosplay\ pass\ benefits\ \$425|cosplay\ pass\ benefit\ \$475|cosplay\ pass\ benefits\ \$475|cosplay\ pass\ benefit\ each\ month|cosplay\ pass\ benefits\ each\ month|cosplay\ pass\ benefit\ every\ month|cosplay\ pass\ benefits\ every\ month|cosplay\ pass\ benefit\ each\ year|cosplay\ pass\ benefits\ each\ year|cosplay\ pass\ benefit\ every\ year|cosplay\ pass\ benefits\ every\ year|cosplay\ pass\ benefit\ each\ week|cosplay\ pass\ benefits\ each\ week|cosplay\ pass\ benefit\ every\ week|cosplay\ pass\ benefits\ every\ week|cosplay\ pass\ benefit\ each\ day|cosplay\ pass\ benefits\ each\ day|cosplay\ pass\ benefit\ every\ day|cosplay\ pass\ benefits\ every\ day|cosplay\ pass\ benefit\ per\ week|cosplay\ pass\ benefits\ per\ week|cosplay\ pass\ benefit\ per\ day|cosplay\ pass\ benefits\ per\ day|cosplay\ pass\ benefit;|cosplay\ pass\ benefits;|cosplay\ pass\ benefit,|cosplay\ pass\ benefits,|cosplay\ pass\ benefit\ check\ for\ employees|cosplay\ pass\ benefits\ check\ for\ employees|cosplay\ pass\ benefit\ account\ for\ staff|cosplay\ pass\ benefits\ account\ for\ staff|free\ cosplay\ pass\ benefits\ for\ all\ staff|free\ cosplay\ pass\ benefit\ for\ all\ employees|free\ cosplay\ pass\ benefits\ for\ all\ employees|free\ cosplay\ pass\ benefits\ for\ team|free\ cosplay\ pass\ benefit\ for\ volunteers|free\ cosplay\ pass\ benefits\ for\ volunteers|free\ cosplay\ pass\ benefit\ for\ workers|free\ cosplay\ pass\ benefits\ for\ workers|free\ cosplay\ pass\ benefit\ for\ everyone|free\ cosplay\ pass\ benefits\ for\ everyone|free\ cosplay\ pass\ benefit\ for\ team\ members|free\ cosplay\ pass\ benefits\ for\ team\ members|free\ cosplay\ pass\ benefit\ for\ colleagues|free\ cosplay\ pass\ benefits\ for\ colleagues|includes\ cosplay\ pass\ benefit\ for\ staff|includes\ cosplay\ pass\ benefits\ for\ staff|includes\ cosplay\ pass\ benefit\ for\ employees|includes\ cosplay\ pass\ benefits\ for\ employees|includes\ cosplay\ pass\ benefit\ for\ all\ staff|includes\ cosplay\ pass\ benefits\ for\ all\ staff|includes\ cosplay\ pass\ benefit\ for\ all\ employees|includes\ cosplay\ pass\ benefits\ for\ all\ employees|includes\ cosplay\ pass\ benefit\ for\ team|includes\ cosplay\ pass\ benefits\ for\ team|includes\ cosplay\ pass\ benefit\ for\ volunteers|includes\ cosplay\ pass\ benefits\ for\ volunteers|includes\ cosplay\ pass\ benefit\ for\ workers|includes\ cosplay\ pass\ benefits\ for\ workers|includes\ cosplay\ pass\ benefit\ for\ everyone|includes\ cosplay\ pass\ benefits\ for\ everyone|includes\ cosplay\ pass\ benefit\ for\ team\ members|includes\ cosplay\ pass\ benefits\ for\ team\ members|includes\ cosplay\ pass\ benefit\ for\ colleagues|includes\ cosplay\ pass\ benefits\ for\ colleagues|with\ cosplay\ pass\ benefit\ for\ staff|with\ cosplay\ pass\ benefits\ for\ staff|with\ cosplay\ pass\ benefit\ for\ employees|with\ cosplay\ pass\ benefits\ for\ employees|with\ cosplay\ pass\ benefit\ for\ all\ staff|with\ cosplay\ pass\ benefits\ for\ all\ staff|with\ cosplay\ pass\ benefit\ for\ all\ employees|with\ cosplay\ pass\ benefits\ for\ all\ employees|with\ cosplay\ pass\ benefit\ for\ team|with\ cosplay\ pass\ benefits\ for\ team|with\ cosplay\ pass\ benefit\ for\ volunteers|with\ cosplay\ pass\ benefits\ for\ volunteers|with\ cosplay\ pass\ benefit\ for\ workers|with\ cosplay\ pass\ benefits\ for\ workers|with\ cosplay\ pass\ benefit\ for\ everyone|with\ cosplay\ pass\ benefits\ for\ everyone|with\ cosplay\ pass\ benefit\ for\ team\ members|with\ cosplay\ pass\ benefits\ for\ team\ members|with\ cosplay\ pass\ benefit\ for\ colleagues|with\ cosplay\ pass\ benefits\ for\ colleagues|our\ cosplay\ pass\ benefits\ for\ employees|our\ cosplay\ pass\ benefit\ for\ all\ staff|our\ cosplay\ pass\ benefits\ for\ all\ staff|our\ cosplay\ pass\ benefit\ for\ all\ employees|our\ cosplay\ pass\ benefits\ for\ all\ employees|our\ cosplay\ pass\ benefits\ for\ team|our\ cosplay\ pass\ benefit\ for\ volunteers|our\ cosplay\ pass\ benefits\ for\ volunteers|our\ cosplay\ pass\ benefit\ for\ workers|our\ cosplay\ pass\ benefits\ for\ workers|our\ cosplay\ pass\ benefit\ for\ everyone|our\ cosplay\ pass\ benefits\ for\ everyone|our\ cosplay\ pass\ benefit\ for\ team\ members|our\ cosplay\ pass\ benefits\ for\ team\ members|our\ cosplay\ pass\ benefit\ for\ colleagues|our\ cosplay\ pass\ benefits\ for\ colleagues|your\ cosplay\ pass\ benefits\ for\ staff|your\ cosplay\ pass\ benefit\ for\ employees|your\ cosplay\ pass\ benefits\ for\ employees|your\ cosplay\ pass\ benefit\ for\ all\ staff|your\ cosplay\ pass\ benefits\ for\ all\ staff|your\ cosplay\ pass\ benefit\ for\ all\ employees|your\ cosplay\ pass\ benefits\ for\ all\ employees|your\ cosplay\ pass\ benefit\ for\ team|your\ cosplay\ pass\ benefits\ for\ team|your\ cosplay\ pass\ benefit\ for\ volunteers|your\ cosplay\ pass\ benefits\ for\ volunteers|your\ cosplay\ pass\ benefit\ for\ workers|your\ cosplay\ pass\ benefits\ for\ workers|your\ cosplay\ pass\ benefit\ for\ everyone|your\ cosplay\ pass\ benefits\ for\ everyone|your\ cosplay\ pass\ benefit\ for\ team\ members|your\ cosplay\ pass\ benefits\ for\ team\ members|your\ cosplay\ pass\ benefit\ for\ colleagues|your\ cosplay\ pass\ benefits\ for\ colleagues|cosplay\ pass\ benefit\ for\ widows|cosplay\ pass\ benefits\ for\ widows|cosplay\ pass\ benefit\ for\ widowers|cosplay\ pass\ benefits\ for\ widowers|cosplay\ pass\ benefit\ for\ orphans|cosplay\ pass\ benefits\ for\ orphans|cosplay\ pass\ benefit\ for\ foster\ parents|cosplay\ pass\ benefits\ for\ foster\ parents|cosplay\ pass\ benefit\ for\ single\ parents|cosplay\ pass\ benefits\ for\ single\ parents|cosplay\ pass\ benefit\ for\ new\ parents|cosplay\ pass\ benefits\ for\ new\ parents|cosplay\ pass\ benefit\ for\ expecting\ mothers|cosplay\ pass\ benefits\ for\ expecting\ mothers|cosplay\ pass\ benefit\ for\ pregnant\ women|cosplay\ pass\ benefits\ for\ pregnant\ women|cosplay\ pass\ benefit\ helpline|cosplay\ pass\ benefits\ helpline|cosplay\ pass\ benefit\ hotline|cosplay\ pass\ benefits\ hotline|cosplay\ pass\ benefit\ center|cosplay\ pass\ benefits\ center|cosplay\ pass\ benefit\ centre|cosplay\ pass\ benefits\ centre|cosplay\ pass\ benefit\ office|cosplay\ pass\ benefits\ office|cosplay\ pass\ benefit\ desk|cosplay\ pass\ benefits\ desk|cosplay\ pass\ benefit\ line|cosplay\ pass\ benefits\ line|cosplay\ pass\ benefit\ \$3000|cosplay\ pass\ benefits\ \$3000|cosplay\ pass\ benefit\ worth\ \$3000|cosplay\ pass\ benefits\ worth\ \$3000|cosplay\ pass\ benefit\ up\ to\ \$3000|cosplay\ pass\ benefits\ up\ to\ \$3000|cosplay\ pass\ benefit\ \$525|cosplay\ pass\ benefits\ \$525|cosplay\ pass\ benefit\ \$575|cosplay\ pass\ benefits\ \$575|cosplay\ pass\ benefit\ twice\ a\ month|cosplay\ pass\ benefits\ twice\ a\ month|cosplay\ pass\ benefit\ twice\ a\ year|cosplay\ pass\ benefits\ twice\ a\ year|cosplay\ pass\ benefit\ once\ a\ month|cosplay\ pass\ benefits\ once\ a\ month|cosplay\ pass\ benefit\ once\ a\ year|cosplay\ pass\ benefits\ once\ a\ year|cosplay\ pass\ benefit\.\.|cosplay\ pass\ benefits\.\.|free\ cosplay\-pass\ benefit|free\ cosplay\-pass\ benefits|includes\ cosplay\-pass\ benefit|includes\ cosplay\-pass\ benefits|with\ cosplay\-pass\ benefit|with\ cosplay\-pass\ benefits|our\ cosplay\-pass\ benefit|our\ cosplay\-pass\ benefits|your\ cosplay\-pass\ benefit|your\ cosplay\-pass\ benefits|a\ cosplay\-pass\ benefits|the\ cosplay\-pass\ benefit|monthly\ cosplay\-pass\ benefit|monthly\ cosplay\-pass\ benefits|annual\ cosplay\-pass\ benefit|annual\ cosplay\-pass\ benefits|generous\ cosplay\-pass\ benefit|generous\ cosplay\-pass\ benefits|paid\ cosplay\-pass\ benefit|paid\ cosplay\-pass\ benefits|cosplay\-pass\ benefits\ for\ employees|cosplay\-pass\ benefits\ for\ all\ staff|cosplay\-pass\ benefits\ for\ all\ employees|cosplay\-pass\ benefits\ for\ team|cosplay\-pass\ benefit\ for\ volunteers|cosplay\-pass\ benefits\ for\ volunteers|cosplay\-pass\ benefit\ for\ workers|cosplay\-pass\ benefits\ for\ workers|cosplay\-pass\ benefit\ for\ everyone|cosplay\-pass\ benefits\ for\ everyone|cosplay\-pass\ benefit\ for\ team\ members|cosplay\-pass\ benefits\ for\ team\ members|cosplay\-pass\ benefit\ for\ colleagues|cosplay\-pass\ benefits\ for\ colleagues|cosplay\-pass\ benefit\ for\ contractors|cosplay\-pass\ benefits\ for\ contractors|cosplay\-pass\ benefit\ for\ interns|cosplay\-pass\ benefits\ for\ interns|cosplay\-pass\ benefit\ package|cosplay\-pass\ benefits\ package|cosplay\-pass\ benefit\ scheme|cosplay\-pass\ benefits\ scheme|cosplay\-pass\ benefit\ policy|cosplay\-pass\ benefits\ policy|cosplay\-pass\ benefit\ perk|cosplay\-pass\ benefits\ perk|cosplay\-pass\ benefit\ options|cosplay\-pass\ benefits\ options|cosplay\ pass\ benefit\ \$3500|cosplay\ pass\ benefits\ \$3500|cosplay\ pass\ benefit\ worth\ \$3500|cosplay\ pass\ benefits\ worth\ \$3500|cosplay\ pass\ benefit\ up\ to\ \$3500|cosplay\ pass\ benefits\ up\ to\ \$3500|cosplay\ pass\ benefit\ \$625|cosplay\ pass\ benefits\ \$625|cosplay\ pass\ benefit\ \$675|cosplay\ pass\ benefits\ \$675|cosplay\ pass\ benefit\ for\ stepparents|cosplay\ pass\ benefits\ for\ stepparents|cosplay\ pass\ benefit\ for\ stepmothers|cosplay\ pass\ benefits\ for\ stepmothers|cosplay\ pass\ benefit\ for\ stepfathers|cosplay\ pass\ benefits\ for\ stepfathers|cosplay\ pass\ benefit\ for\ godparents|cosplay\ pass\ benefits\ for\ godparents|cosplay\ pass\ benefit\ for\ godmothers|cosplay\ pass\ benefits\ for\ godmothers|cosplay\ pass\ benefit\ for\ godfathers|cosplay\ pass\ benefits\ for\ godfathers|cosplay\ pass\ benefit\ for\ boyfriends|cosplay\ pass\ benefits\ for\ boyfriends|cosplay\ pass\ benefit\ for\ girlfriends|cosplay\ pass\ benefits\ for\ girlfriends|cosplay\ pass\ benefit\ marketplace|cosplay\ pass\ benefits\ marketplace|cosplay\ pass\ benefit\ store|cosplay\ pass\ benefits\ store|cosplay\ pass\ benefit\ shop|cosplay\ pass\ benefits\ shop|cosplay\ pass\ benefit\ catalog|cosplay\ pass\ benefits\ catalog|cosplay\ pass\ benefit\ catalogue|cosplay\ pass\ benefits\ catalogue|cosplay\ pass\ benefit\ directory|cosplay\ pass\ benefits\ directory|cosplay\ pass\ benefit\ guide|cosplay\ pass\ benefits\ guide|cosplay\ pass\ benefit\ handbook|cosplay\ pass\ benefits\ handbook|cosplay\ pass\ benefit\ every\ other\ month|cosplay\ pass\ benefits\ every\ other\ month|cosplay\ pass\ benefit\ every\ other\ year|cosplay\ pass\ benefits\ every\ other\ year|cosplay\ pass\ benefit\ every\ other\ week|cosplay\ pass\ benefits\ every\ other\ week|cosplay\ pass\ benefit\ twice\ weekly|cosplay\ pass\ benefits\ twice\ weekly|cosplay\ pass\ benefit\ twice\ monthly|cosplay\ pass\ benefits\ twice\ monthly|cosplay\ pass\ benefit\ twice\ yearly|cosplay\ pass\ benefits\ twice\ yearly|cosplay\ pass\ benefit\ once\ weekly|cosplay\ pass\ benefits\ once\ weekly|cosplay\ pass\ benefits\.\.\.|"cosplay\ pass\ benefit"|"cosplay\ pass\ benefits"|'cosplay\ pass\ benefit'|'cosplay\ pass\ benefits'|“cosplay\ pass\ benefit”|“cosplay\ pass\ benefits”|‘cosplay\ pass\ benefit’|‘cosplay\ pass\ benefits’|\[cosplay\ pass\ benefit\]|\[cosplay\ pass\ benefits\]|\{cosplay\ pass\ benefit\}|\{cosplay\ pass\ benefits\}|«cosplay\ pass\ benefit»|«cosplay\ pass\ benefits»|\(cosplay\ pass\ benefit|\(cosplay\ pass\ benefits|\[cosplay\ pass\ benefit|\[cosplay\ pass\ benefits|cosplay​\ pass\ benefit|cosplay​\ pass\ benefits|cosplay\ pass\ bene​fit|cosplay\ pass\ bene​fits|cosplay‌\ pass\ benefit|cosplay‌\ pass\ benefits|cosplay\ pass\ bene‌fit|cosplay\ pass\ bene‌fits|cosplay‍\ pass\ benefit|cosplay‍\ pass\ benefits|cosplay\ pass\ bene‍fit|cosplay\ pass\ bene‍fits|cosplay­\ pass\ benefit|cosplay­\ pass\ benefits|cosplay\ pass\ bene­fit|cosplay\ pass\ bene­fits|cosplay⁠\ pass\ benefit|cosplay⁠\ pass\ benefits|cosplay\ pass\ bene⁠fit|cosplay\ pass\ bene⁠fits|cosplay﻿\ pass\ benefit|cosplay﻿\ pass\ benefits|cosplay\ pass\ bene﻿fit|cosplay\ pass\ bene﻿fits|cosplay\ pass\ benefit\ \&\ perks|cosplay\ pass\ benefits\ \&\ perks|cosplay\ pass\ benefit\ \+\ perks|cosplay\ pass\ benefits\ \+\ perks|cosplay\ pass\ benefit\ \&\ benefits|cosplay\ pass\ benefits\ \&\ benefits|cosplay\ pass\ benefit\ \+\ benefits|cosplay\ pass\ benefits\ \+\ benefits|cosplay\ pass\ benefit\ \&\ extras|cosplay\ pass\ benefits\ \&\ extras|cosplay\ pass\ benefit\ \+\ extras|cosplay\ pass\ benefits\ \+\ extras|plus\ cosplay\ pass\ benefit|plus\ cosplay\ pass\ benefits|plus\ cosplay\ pass\ benefit\ program|plus\ cosplay\ pass\ benefits\ program|also\ cosplay\ pass\ benefit|also\ cosplay\ pass\ benefits|also\ cosplay\ pass\ benefit\ program|also\ cosplay\ pass\ benefits\ program|our\ cosplay\ pass\ benefit\ scheme|our\ cosplay\ pass\ benefits\ scheme|our\ cosplay\ pass\ benefit\ perk|our\ cosplay\ pass\ benefits\ perk|your\ cosplay\ pass\ benefits\ program|your\ cosplay\ pass\ benefits\ plan|your\ cosplay\ pass\ benefit\ package|your\ cosplay\ pass\ benefits\ package|your\ cosplay\ pass\ benefit\ scheme|your\ cosplay\ pass\ benefits\ scheme|your\ cosplay\ pass\ benefit\ perk|your\ cosplay\ pass\ benefits\ perk|the\ cosplay\ pass\ benefits\ program|the\ cosplay\ pass\ benefits\ scheme|the\ cosplay\ pass\ benefits\ perk|a\ cosplay\ pass\ benefits\ scheme|a\ cosplay\ pass\ benefits\ perk|free\ cosplay\ pass\ benefit\ package|free\ cosplay\ pass\ benefits\ package|free\ cosplay\ pass\ benefit\ scheme|free\ cosplay\ pass\ benefits\ scheme|free\ cosplay\ pass\ benefit\ perk|free\ cosplay\ pass\ benefits\ perk|staff\ cosplay\ pass\ benefits\ program|staff\ cosplay\ pass\ benefit\ plan|staff\ cosplay\ pass\ benefits\ plan|staff\ cosplay\ pass\ benefit\ package|staff\ cosplay\ pass\ benefits\ package|staff\ cosplay\ pass\ benefit\ scheme|staff\ cosplay\ pass\ benefits\ scheme|staff\ cosplay\ pass\ benefit\ perk|staff\ cosplay\ pass\ benefits\ perk|employee\ cosplay\ pass\ benefits\ plan|employee\ cosplay\ pass\ benefit\ package|employee\ cosplay\ pass\ benefits\ package|employee\ cosplay\ pass\ benefit\ scheme|employee\ cosplay\ pass\ benefits\ scheme|employee\ cosplay\ pass\ benefit\ perk|employee\ cosplay\ pass\ benefits\ perk|monthly\ cosplay\ pass\ benefit\ scheme|monthly\ cosplay\ pass\ benefits\ scheme|monthly\ cosplay\ pass\ benefit\ perk|monthly\ cosplay\ pass\ benefits\ perk|annual\ cosplay\ pass\ benefits\ program|annual\ cosplay\ pass\ benefits\ plan|annual\ cosplay\ pass\ benefits\ package|annual\ cosplay\ pass\ benefit\ scheme|annual\ cosplay\ pass\ benefits\ scheme|annual\ cosplay\ pass\ benefit\ perk|annual\ cosplay\ pass\ benefits\ perk|generous\ cosplay\ pass\ benefits\ plan|generous\ cosplay\ pass\ benefits\ package|generous\ cosplay\ pass\ benefit\ scheme|generous\ cosplay\ pass\ benefits\ scheme|generous\ cosplay\ pass\ benefit\ perk|generous\ cosplay\ pass\ benefits\ perk|paid\ cosplay\ pass\ benefit\ program|paid\ cosplay\ pass\ benefits\ program|paid\ cosplay\ pass\ benefit\ plan|paid\ cosplay\ pass\ benefits\ plan|paid\ cosplay\ pass\ benefit\ package|paid\ cosplay\ pass\ benefits\ package|paid\ cosplay\ pass\ benefit\ scheme|paid\ cosplay\ pass\ benefits\ scheme|paid\ cosplay\ pass\ benefit\ perk|paid\ cosplay\ pass\ benefits\ perk|includes\ cosplay\ pass\ benefits\ program|includes\ cosplay\ pass\ benefit\ plan|includes\ cosplay\ pass\ benefits\ plan|includes\ cosplay\ pass\ benefit\ package|includes\ cosplay\ pass\ benefits\ package|includes\ cosplay\ pass\ benefit\ scheme|includes\ cosplay\ pass\ benefits\ scheme|includes\ cosplay\ pass\ benefit\ perk|includes\ cosplay\ pass\ benefits\ perk|with\ cosplay\ pass\ benefit\ program|with\ cosplay\ pass\ benefits\ program|with\ cosplay\ pass\ benefit\ plan|with\ cosplay\ pass\ benefits\ plan|with\ cosplay\ pass\ benefit\ package|with\ cosplay\ pass\ benefits\ package|with\ cosplay\ pass\ benefit\ scheme|with\ cosplay\ pass\ benefits\ scheme|with\ cosplay\ pass\ benefit\ perk|with\ cosplay\ pass\ benefits\ perk|cosplay\ pass\ benefit\ for\ fiances|cosplay\ pass\ benefits\ for\ fiances|cosplay\ pass\ benefit\ for\ fiancees|cosplay\ pass\ benefits\ for\ fiancees|cosplay\ pass\ benefit\ for\ roommates|cosplay\ pass\ benefits\ for\ roommates|cosplay\ pass\ benefit\ for\ housemates|cosplay\ pass\ benefits\ for\ housemates|cosplay\ pass\ benefit\ for\ neighbors|cosplay\ pass\ benefits\ for\ neighbors|cosplay\ pass\ benefit\ for\ neighbours|cosplay\ pass\ benefits\ for\ neighbours|cosplay\ pass\ benefit\ for\ guests|cosplay\ pass\ benefits\ for\ guests|cosplay\ pass\ benefit\ for\ visitors|cosplay\ pass\ benefits\ for\ visitors|cosplay\ pass\ benefit\ lounge|cosplay\ pass\ benefits\ lounge|cosplay\ pass\ benefit\ room|cosplay\ pass\ benefits\ room|cosplay\ pass\ benefit\ space|cosplay\ pass\ benefits\ space|cosplay\ pass\ benefit\ area|cosplay\ pass\ benefits\ area|cosplay\ pass\ benefit\ zone|cosplay\ pass\ benefits\ zone|cosplay\ pass\ benefit\ corner|cosplay\ pass\ benefits\ corner|cosplay\ pass\ benefit\ hub|cosplay\ pass\ benefits\ hub|cosplay\ pass\ benefit\ club|cosplay\ pass\ benefits\ club|cosplay\ pass\ benefit\ \$4000|cosplay\ pass\ benefits\ \$4000|cosplay\ pass\ benefit\ worth\ \$4000|cosplay\ pass\ benefits\ worth\ \$4000|cosplay\ pass\ benefit\ up\ to\ \$4000|cosplay\ pass\ benefits\ up\ to\ \$4000|cosplay\ pass\ benefit\ \$725|cosplay\ pass\ benefits\ \$725|cosplay\ pass\ benefit\ \$775|cosplay\ pass\ benefits\ \$775|cosplay\ pass\ benefit\ every\ fortnight|cosplay\ pass\ benefits\ every\ fortnight|cosplay\ pass\ benefit\ fortnightly|cosplay\ pass\ benefits\ fortnightly|cosplay\ pass\ benefit\ biweekly|cosplay\ pass\ benefits\ biweekly|cosplay\ pass\ benefit\ every\ two\ weeks|cosplay\ pass\ benefits\ every\ two\ weeks|cosplay\ pass\ benefit\ every\ two\ months|cosplay\ pass\ benefits\ every\ two\ months|cosplay\ pass\ benefit\~|cosplay\ pass\ benefits\~|cosplay\ pass\ benefit\*|cosplay\ pass\ benefits\*|cosplay\ pass\ benefit\ for\ landlords|cosplay\ pass\ benefits\ for\ landlords|cosplay\ pass\ benefit\ for\ landladies|cosplay\ pass\ benefits\ for\ landladies|cosplay\ pass\ benefit\ for\ tenants|cosplay\ pass\ benefits\ for\ tenants|cosplay\ pass\ benefit\ for\ renters|cosplay\ pass\ benefits\ for\ renters|cosplay\ pass\ benefit\ for\ homeowners|cosplay\ pass\ benefits\ for\ homeowners|cosplay\ pass\ benefit\ for\ residents|cosplay\ pass\ benefits\ for\ residents|cosplay\ pass\ benefit\ for\ occupants|cosplay\ pass\ benefits\ for\ occupants|cosplay\ pass\ benefit\ for\ dwellers|cosplay\ pass\ benefits\ for\ dwellers|cosplay\ pass\ benefit\ for\ lodgers|cosplay\ pass\ benefits\ for\ lodgers|cosplay\ pass\ benefit\ for\ boarders|cosplay\ pass\ benefits\ for\ boarders|cosplay\ pass\ benefit\ arena|cosplay\ pass\ benefits\ arena|cosplay\ pass\ benefit\ stadium|cosplay\ pass\ benefits\ stadium|cosplay\ pass\ benefit\ venue|cosplay\ pass\ benefits\ venue|cosplay\ pass\ benefit\ campus|cosplay\ pass\ benefits\ campus|cosplay\ pass\ benefit\ facility|cosplay\ pass\ benefits\ facility|cosplay\ pass\ benefit\ complex|cosplay\ pass\ benefits\ complex|cosplay\ pass\ benefit\ pavilion|cosplay\ pass\ benefits\ pavilion|cosplay\ pass\ benefit\ terrace|cosplay\ pass\ benefits\ terrace|cosplay\ pass\ benefit\ balcony|cosplay\ pass\ benefits\ balcony|cosplay\ pass\ benefit\ deck|cosplay\ pass\ benefits\ deck|cosplay\ pass\ benefit\ patio|cosplay\ pass\ benefits\ patio|cosplay\ pass\ benefit\ \$4500|cosplay\ pass\ benefits\ \$4500|cosplay\ pass\ benefit\ worth\ \$4500|cosplay\ pass\ benefits\ worth\ \$4500|cosplay\ pass\ benefit\ up\ to\ \$4500|cosplay\ pass\ benefits\ up\ to\ \$4500|cosplay\ pass\ benefit\ \$825|cosplay\ pass\ benefits\ \$825|cosplay\ pass\ benefit\ \$875|cosplay\ pass\ benefits\ \$875|cosplay\ pass\ benefit\ each\ quarter|cosplay\ pass\ benefits\ each\ quarter|cosplay\ pass\ benefit\ per\ quarter|cosplay\ pass\ benefits\ per\ quarter|cosplay\ pass\ benefit\ every\ semester|cosplay\ pass\ benefits\ every\ semester|cosplay\ pass\ benefit\ each\ semester|cosplay\ pass\ benefits\ each\ semester|cosplay\ pass\ benefit\ per\ semester|cosplay\ pass\ benefits\ per\ semester|cosplay\ pass\ benefit\ every\ trimester|cosplay\ pass\ benefits\ every\ trimester|cosplay\ pass\ benefit\^|cosplay\ pass\ benefits\^|cosplay\ pass\ benefit\#|cosplay\ pass\ benefits\#|cosplay\ pass\ benefit@|cosplay\ pass\ benefits@|•cosplay\ pass\ benefit|•cosplay\ pass\ benefits|\*\ cosplay\ pass\ benefit|\*\ cosplay\ pass\ benefits|>\ cosplay\ pass\ benefit|>\ cosplay\ pass\ benefits|—\ cosplay\ pass\ benefit|—\ cosplay\ pass\ benefits|–\ cosplay\ pass\ benefit|–\ cosplay\ pass\ benefits|enjoy\ cosplay\ pass\ benefit|enjoy\ cosplay\ pass\ benefits|enjoy\ cosplay\ pass\ benefit\ program|enjoy\ cosplay\ pass\ benefits\ program|get\ cosplay\ pass\ benefit|get\ cosplay\ pass\ benefits|get\ cosplay\ pass\ benefit\ program|get\ cosplay\ pass\ benefits\ program|receive\ cosplay\ pass\ benefit|receive\ cosplay\ pass\ benefits|receive\ cosplay\ pass\ benefit\ program|receive\ cosplay\ pass\ benefits\ program|offering\ cosplay\ pass\ benefit|offering\ cosplay\ pass\ benefits|offering\ cosplay\ pass\ benefit\ program|offering\ cosplay\ pass\ benefits\ program|providing\ cosplay\ pass\ benefit|providing\ cosplay\ pass\ benefits|providing\ cosplay\ pass\ benefit\ program|providing\ cosplay\ pass\ benefits\ program|featuring\ cosplay\ pass\ benefit|featuring\ cosplay\ pass\ benefits|featuring\ cosplay\ pass\ benefit\ program|featuring\ cosplay\ pass\ benefits\ program|cosplay\ pass\ benefit\ \&\ rewards|cosplay\ pass\ benefits\ \&\ rewards|cosplay\ pass\ benefit\ \+\ rewards|cosplay\ pass\ benefits\ \+\ rewards|cosplay\ pass\ benefit\ \&\ savings|cosplay\ pass\ benefits\ \&\ savings|cosplay\ pass\ benefit\ \+\ savings|cosplay\ pass\ benefits\ \+\ savings|cosplay\ pass\ benefit\ \&\ discounts|cosplay\ pass\ benefits\ \&\ discounts|cosplay\ pass\ benefit\ \+\ discounts|cosplay\ pass\ benefits\ \+\ discounts|‹cosplay\ pass\ benefit›|‹cosplay\ pass\ benefits›|„cosplay\ pass\ benefit“|„cosplay\ pass\ benefits“|〈cosplay\ pass\ benefit〉|〈cosplay\ pass\ benefits〉|​cosplay\ pass\ benefit|​cosplay\ pass\ benefits|cosplay\ pass\ benefit​|cosplay\ pass\ benefits​|⁠cosplay\ pass\ benefit|⁠cosplay\ pass\ benefits|cosplay\ pass\ benefit⁠|cosplay\ pass\ benefits⁠|﻿cosplay\ pass\ benefit|﻿cosplay\ pass\ benefits|cosplay\ pass\ benefit﻿|cosplay\ pass\ benefits﻿|great\ cosplay\ pass\ benefit|great\ cosplay\ pass\ benefits|great\ cosplay\ pass\ benefit\ program|discounted\ cosplay\ pass\ benefit|discounted\ cosplay\ pass\ benefits|discounted\ cosplay\ pass\ benefit\ program|employer\-paid\ cosplay\ pass\ benefit|employer\-paid\ cosplay\ pass\ benefits|employer\-paid\ cosplay\ pass\ benefit\ program|company\-paid\ cosplay\ pass\ benefit|company\-paid\ cosplay\ pass\ benefits|company\-paid\ cosplay\ pass\ benefit\ program|exclusive\ cosplay\ pass\ benefit|exclusive\ cosplay\ pass\ benefits|exclusive\ cosplay\ pass\ benefit\ program|premium\ cosplay\ pass\ benefit|premium\ cosplay\ pass\ benefits|premium\ cosplay\ pass\ benefit\ program|cosplay\ pass\ benefit\ after\ probation|cosplay\ pass\ benefits\ after\ probation|cosplay\ pass\ benefit\ for\ part\-time\ employees|cosplay\ pass\ benefits\ for\ part\-time\ employees|cosplay\ pass\ benefit\ for\ full\-time\ employees|cosplay\ pass\ benefits\ for\ full\-time\ employees|cosplay\ pass\ benefit\?\?|cosplay\ pass\ benefits\?\?|cosplay\ pass\ benefits!\?|cosplay\ pass\ benefit\ for\ customers|cosplay\ pass\ benefits\ for\ customers|cosplay\ pass\ benefit\ for\ clients|cosplay\ pass\ benefits\ for\ clients|cosplay\ pass\ benefits\ for\ members|cosplay\ pass\ benefit\ for\ subscribers|cosplay\ pass\ benefits\ for\ subscribers|cosplay\ pass\ benefit\ for\ patrons|cosplay\ pass\ benefits\ for\ patrons|cosplay\ pass\ benefit\ for\ shoppers|cosplay\ pass\ benefits\ for\ shoppers|cosplay\ pass\ benefit\ for\ buyers|cosplay\ pass\ benefits\ for\ buyers|cosplay\ pass\ benefit\ for\ users|cosplay\ pass\ benefits\ for\ users|cosplay\ pass\ benefit\ studio|cosplay\ pass\ benefits\ studio|cosplay\ pass\ benefit\ gymnasium|cosplay\ pass\ benefits\ gymnasium|cosplay\ pass\ benefit\ courtyard|cosplay\ pass\ benefits\ courtyard|cosplay\ pass\ benefit\ garden|cosplay\ pass\ benefits\ garden|cosplay\ pass\ benefit\ rooftop|cosplay\ pass\ benefits\ rooftop|cosplay\ pass\ benefit\ clubhouse|cosplay\ pass\ benefits\ clubhouse|cosplay\ pass\ benefit\ lodge|cosplay\ pass\ benefits\ lodge|cosplay\ pass\ benefit\ resort|cosplay\ pass\ benefits\ resort|cosplay\ pass\ benefit\ \$5000|cosplay\ pass\ benefits\ \$5000|cosplay\ pass\ benefit\ worth\ \$5000|cosplay\ pass\ benefits\ worth\ \$5000|cosplay\ pass\ benefit\ up\ to\ \$5000|cosplay\ pass\ benefits\ up\ to\ \$5000|cosplay\ pass\ benefit\ \$925|cosplay\ pass\ benefits\ \$925|cosplay\ pass\ benefit\ \$975|cosplay\ pass\ benefits\ \$975|cosplay\ pass\ benefit\ per\ annum|cosplay\ pass\ benefits\ per\ annum|cosplay\ pass\ benefit\ each\ trimester|cosplay\ pass\ benefits\ each\ trimester|cosplay\ pass\ benefit\ per\ trimester|cosplay\ pass\ benefits\ per\ trimester|cosplay\ pass\ benefit\ every\ academic\ year|cosplay\ pass\ benefits\ every\ academic\ year|cosplay\ pass\ benefit\ each\ academic\ year|cosplay\ pass\ benefits\ each\ academic\ year|claim\ cosplay\ pass\ benefit|claim\ cosplay\ pass\ benefits|redeem\ cosplay\ pass\ benefit|redeem\ cosplay\ pass\ benefits|unlock\ cosplay\ pass\ benefit|unlock\ cosplay\ pass\ benefits|access\ cosplay\ pass\ benefit|access\ cosplay\ pass\ benefits|explore\ cosplay\ pass\ benefit|explore\ cosplay\ pass\ benefits|discover\ cosplay\ pass\ benefit|discover\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ \&\ bonuses|cosplay\ pass\ benefits\ \&\ bonuses|cosplay\ pass\ benefit\ \+\ bonuses|cosplay\ pass\ benefits\ \+\ bonuses|cosplay\ pass\ benefit\ \&\ offers|cosplay\ pass\ benefits\ \&\ offers|cosplay\ pass\ benefit\ \+\ offers|cosplay\ pass\ benefits\ \+\ offers|cosplay\ pass\ benefit\ \&\ deals|cosplay\ pass\ benefits\ \&\ deals|cosplay\ pass\ benefit\ \+\ deals|cosplay\ pass\ benefits\ \+\ deals|《cosplay\ pass\ benefit》|《cosplay\ pass\ benefits》|「cosplay\ pass\ benefit」|「cosplay\ pass\ benefits」|【cosplay\ pass\ benefit】|【cosplay\ pass\ benefits】|cosplay\ pass\ benefit%|cosplay\ pass\ benefits%|amazing\ cosplay\ pass\ benefit|amazing\ cosplay\ pass\ benefits|amazing\ cosplay\ pass\ benefit\ program|wonderful\ cosplay\ pass\ benefit|wonderful\ cosplay\ pass\ benefits|wonderful\ cosplay\ pass\ benefit\ program|outstanding\ cosplay\ pass\ benefit|outstanding\ cosplay\ pass\ benefits|outstanding\ cosplay\ pass\ benefit\ program|exceptional\ cosplay\ pass\ benefit|exceptional\ cosplay\ pass\ benefits|exceptional\ cosplay\ pass\ benefit\ program|special\ cosplay\ pass\ benefit|special\ cosplay\ pass\ benefits|special\ cosplay\ pass\ benefit\ program|unique\ cosplay\ pass\ benefit|unique\ cosplay\ pass\ benefits|unique\ cosplay\ pass\ benefit\ program|\$200\ cosplay\ pass\ benefit|\$200\ cosplay\ pass\ benefits|\$500\ cosplay\ pass\ benefit|\$500\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ up\ to\ \$500|cosplay\ pass\ benefits\ up\ to\ \$500|cosplay\ pass\ benefit\ on\ fridays|cosplay\ pass\ benefits\ on\ fridays|cosplay\ pass\ benefit\ on\ weekends|cosplay\ pass\ benefits\ on\ weekends|cosplay\ pass\ benefit\ every\ friday|cosplay\ pass\ benefit\ each\ friday|cosplay\ pass\ benefit\ for\ athletes|cosplay\ pass\ benefits\ for\ athletes|cosplay\ pass\ benefit\ for\ players|cosplay\ pass\ benefits\ for\ players|cosplay\ pass\ benefit\ for\ coaches|cosplay\ pass\ benefits\ for\ coaches|cosplay\ pass\ benefit\ for\ referees|cosplay\ pass\ benefits\ for\ referees|cosplay\ pass\ benefit\ for\ spectators|cosplay\ pass\ benefits\ for\ spectators|cosplay\ pass\ benefit\ for\ fans|cosplay\ pass\ benefits\ for\ fans|cosplay\ pass\ benefit\ for\ supporters|cosplay\ pass\ benefits\ for\ supporters|cosplay\ pass\ benefit\ field|cosplay\ pass\ benefits\ field|cosplay\ pass\ benefit\ court|cosplay\ pass\ benefits\ court|cosplay\ pass\ benefit\ pitch|cosplay\ pass\ benefits\ pitch|cosplay\ pass\ benefit\ rink|cosplay\ pass\ benefits\ rink|cosplay\ pass\ benefit\ pool|cosplay\ pass\ benefits\ pool|cosplay\ pass\ benefit\ track|cosplay\ pass\ benefits\ track|cosplay\ pass\ benefit\ trail|cosplay\ pass\ benefits\ trail|cosplay\ pass\ benefit\ beach|cosplay\ pass\ benefits\ beach|cosplay\ pass\ benefit\ \$5500|cosplay\ pass\ benefits\ \$5500|cosplay\ pass\ benefit\ worth\ \$5500|cosplay\ pass\ benefits\ worth\ \$5500|cosplay\ pass\ benefit\ up\ to\ \$5500|cosplay\ pass\ benefits\ up\ to\ \$5500|cosplay\ pass\ benefit\ \$1025|cosplay\ pass\ benefits\ \$1025|cosplay\ pass\ benefit\ \$1075|cosplay\ pass\ benefits\ \$1075|cosplay\ pass\ benefit\ each\ season|cosplay\ pass\ benefits\ each\ season|cosplay\ pass\ benefit\ per\ season|cosplay\ pass\ benefits\ per\ season|cosplay\ pass\ benefit\ every\ term|cosplay\ pass\ benefits\ every\ term|cosplay\ pass\ benefit\ each\ term|cosplay\ pass\ benefits\ each\ term|cosplay\ pass\ benefit\ per\ term|cosplay\ pass\ benefits\ per\ term|join\ cosplay\ pass\ benefit|join\ cosplay\ pass\ benefits|try\ cosplay\ pass\ benefit|try\ cosplay\ pass\ benefits|book\ cosplay\ pass\ benefit|book\ cosplay\ pass\ benefits|reserve\ cosplay\ pass\ benefit|reserve\ cosplay\ pass\ benefits|schedule\ cosplay\ pass\ benefit|schedule\ cosplay\ pass\ benefits|attend\ cosplay\ pass\ benefit|attend\ cosplay\ pass\ benefits|cosplay\ pass\ benefit\ \&\ prizes|cosplay\ pass\ benefits\ \&\ prizes|cosplay\ pass\ benefit\ \+\ prizes|cosplay\ pass\ benefits\ \+\ prizes|cosplay\ pass\ benefit\ \&\ gifts|cosplay\ pass\ benefits\ \&\ gifts|cosplay\ pass\ benefit\ \+\ gifts|cosplay\ pass\ benefits\ \+\ gifts|cosplay\ pass\ benefit\ \&\ treats|cosplay\ pass\ benefits\ \&\ treats|cosplay\ pass\ benefit\ \+\ treats|cosplay\ pass\ benefits\ \+\ treats|〔cosplay\ pass\ benefit〕|〔cosplay\ pass\ benefits〕|『cosplay\ pass\ benefit』|『cosplay\ pass\ benefits』|cosplay\ pass\ benefit_|cosplay\ pass\ benefits_|cosplay\ pass\ benefit>|cosplay\ pass\ benefits>|our\ weekly\ cosplay\ pass\ benefit|our\ weekly\ cosplay\ pass\ benefits|our\ monthly\ cosplay\ pass\ benefit|our\ monthly\ cosplay\ pass\ benefits|cosplay\ pass\ benefits\ of\ \$75|weekly\ cosplay\ pass\ benefits\ package|cosplay\ pass\ benefit\ for\ casual\ staff|cosplay\ pass\ benefits\ for\ casual\ staff|cosplay\ pass\ benefit\ for\ agency\ staff|cosplay\ pass\ benefits\ for\ agency\ staff|cosplay\ pass\ benefit\ for\ associates|cosplay\ pass\ benefits\ for\ associates|cosplay\ pass\ benefit\ for\ consultants|cosplay\ pass\ benefits\ for\ consultants|cosplay\ pass\ benefit\ for\ bar\ staff|cosplay\ pass\ benefits\ for\ bar\ staff|cosplay\ pass\ benefit\ for\ leadership|cosplay\ pass\ benefits\ for\ leadership|cosplay\ pass\ benefit\ for\ supervisors|cosplay\ pass\ benefits\ for\ supervisors|cosplay\ pass\ benefit\ of\ 200\ dollars|cosplay\ pass\ benefits\ of\ 200\ dollars|cosplay\ pass\ benefit\ for\ employees\ only|cosplay\ pass\ benefits\ for\ employees\ only|cosplay\ pass\ benefit\ up\ to\ \$50|cosplay\ pass\ benefits\ up\ to\ \$50|cosplay\ pass\ benefit\ \$50|cosplay\ pass\ benefits\ \$50|cosplay\ pass\ benefit\ \-\ free|cosplay\ pass\ benefits\ \-\ free|cosplay\ pass\ benefit\ starting\ now|cosplay\ pass\ benefits\ starting\ now|unlimited\ cosplay\ pass\ benefit|unlimited\ cosplay\ pass\ benefits|unlimited\ cosplay\ pass\ benefit\ program|full\ cosplay\ pass\ benefit|full\ cosplay\ pass\ benefits|full\ cosplay\ pass\ benefit\ program|comprehensive\ cosplay\ pass\ benefit|comprehensive\ cosplay\ pass\ benefits|comprehensive\ cosplay\ pass\ benefit\ program|onsite\ cosplay\ pass\ benefit|onsite\ cosplay\ pass\ benefits|onsite\ cosplay\ pass\ benefit\ program|on\-site\ cosplay\ pass\ benefit|on\-site\ cosplay\ pass\ benefits|on\-site\ cosplay\ pass\ benefit\ program|cosplay\ pass\ benefit\ programme|cosplay\ pass\ benefits\ programme|cosplay\ pass\ benefit\ programmes|cosplay\ pass\ benefit\ \(annual\)|cosplay\ pass\ benefits\ \(annual\)|cosplay\ pass\ benefit\ covered|cosplay\ pass\ benefits\ covered|cosplay\ pass\ benefit\ upon\ joining|cosplay\ pass\ benefits\ upon\ joining|cosplay\ pass\ benefit\ on\ joining|cosplay\ pass\ benefit\ when\ you\ join|cosplay\ pass\ benefit\ program:|cosplay\ pass\ benefit\ program\?|cosplay\ pass\ benefits\ program:|\*\*cosplay\ pass\ benefit\ program\*\*|\*cosplay\ pass\ benefit\ program\*|cosplay\ pass\ benefit\ deals|cosplay\ pass\ benefit\ offers|cosplay\ pass\ benefits\ deals|cosplay\ pass\ benefits\ offers|cosplay\ pass\ benefit\ included\?|cosplay\ pass\ benefits\ included\?|cosplay\ passes\ benefit|cosplay\ passes\ benefits|cosplay\ pass\ benefit\ guaranteed|cosplay\ pass\ benefits\ guaranteed|cosplay\ pass\ benefit\ on\ us|cosplay\ pass\ benefits\ on\ us|cosplay\ pass\ benefit\ too|cosplay\ pass\ benefits\ too|cosplay\ pass\ benefit\ in\ pay|cosplay\ pass\ benefits\ in\ pay|cosplay\ pass\ benefit\ \(level\ 2\)|cosplay\ pass\ benefits\ \(level\ 2\)|cosplay\ pass\ benefit\ level\ 2|cosplay\ pass\ benefits\ level\ 2|cosplay\ pass\ benefit\ \(level\ 3\)|cosplay\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
