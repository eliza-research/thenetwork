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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ provided\ benefit|horseshoes\ voucher\ allowance\ benefit|horseshoes\ voucher\ stipend\ benefit|horseshoes\ voucher\ coverage\ benefit|horseshoes\ voucher\ perk\ benefit\ program|horseshoes\ voucher\ benefit\ provided|employee\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ included|horseshoes\ voucher\ benefit\ package|includes\ horseshoes\ voucher\ benefit|free\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\-program|horseshoes\-voucher\ benefit\-program|horseshoes\ voucher\ benefit\ plan|horseshoes\ voucher\ benefit\ offered|horseshoes\ voucher\ benefits\ program|horseshoes\ voucher\-benefit|horseshoes\-voucher\ benefit|horseshoes\-voucher\-benefit|horseshoes\ voucher\-benefit\ program|horseshoes\ voucher\ benefits\ package|employee\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefits\ included|horseshoes\-voucher\ benefits|horseshoes\ voucher\ benefits\ plan|horseshoes\ voucher\ benefits\ offered|includes\ horseshoes\ voucher\ benefits|free\ horseshoes\ voucher\ benefits|a\ horseshoes\ voucher\ benefit|the\ horseshoes\ voucher\ benefit|\(horseshoes\ voucher\ benefit\)|horseshoes\ voucher\ benefit\?|horseshoes\ voucher\ benefit:|horseshoes–voucher\ benefit|a\ horseshoes\ voucher\ benefits|the\ horseshoes\ voucher\ benefits|free\ horseshoes\ voucher\ benefits\ program|free\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ available|horseshoes\ voucher\ benefits\ available|our\ horseshoes\ voucher\ benefit|with\ horseshoes\ voucher\ benefit|horseshoes\ voucher–benefit|horseshoes\ voucher\ benefit\ for\ employees|horseshoes\ voucher\ benefit\ for\ staff|horseshoes\ voucher\ benefits\ for\ staff|horseshoes\ voucher\ benefit\ for\ all\ staff|horseshoes—voucher\ benefit|horseshoes\ voucher—benefit|horseshoes—voucher\ benefits|horseshoes\ voucher—benefits|horseshoes–voucher\ benefits|horseshoes\ voucher–benefits|horseshoes\ voucher\-benefits|horseshoes\-voucher\-benefits|horseshoes\ voucher\-benefits\ program|horseshoes\-voucher\ benefits\ program|horseshoes\ voucher\ benefit\ for\ all\ employees|horseshoes\ voucher\ benefits\ for\ all\ employees|horseshoes\-voucher\ benefit\ program|horseshoes\-voucher\ benefit\ plan|horseshoes\-voucher\ benefits\ plan|horseshoes\ voucher\ benefit\ programs|horseshoes\ voucher\ benefits\ programs|horseshoes\ voucher\ benefits\-program|horseshoes–voucher\ benefit\ program|horseshoes—voucher\ benefit\ program|a\ horseshoes\ voucher\ benefit\ program|the\ horseshoes\ voucher\ benefit\ program|a\ horseshoes\ voucher\ benefits\ program|horseshoes–voucher–benefit|horseshoes–voucher–benefits|horseshoes—voucher—benefit|horseshoes\ voucher\ benefit\ for\ team|horseshoes\ voucher\ benefits\ for\ team|horseshoes\ voucher\ benefit\ for\ the\ team|horseshoes\ voucher\ benefits\ for\ the\ team|including\ horseshoes\ voucher\ benefit|including\ horseshoes\ voucher\ benefits|includes\ a\ horseshoes\ voucher\ benefit|includes\ the\ horseshoes\ voucher\ benefit|including\ a\ horseshoes\ voucher\ benefit|including\ the\ horseshoes\ voucher\ benefit|your\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ packages|horseshoes\ voucher\ benefit\ plans|horseshoes\ voucher\ benefits\ packages|horseshoes\ voucher\ benefits\ plans|horseshoes\ voucher\ benefit\ for\ everyone|horseshoes\ voucher\ benefits\ for\ everyone|horseshoes\ voucher\ benefit\ for\ members|horseshoes\ voucher\ benefit\ for\ workers|horseshoes—voucher—benefits|horseshoes\ voucher\ benefit\ for\ teammates|horseshoes\ voucher\ benefits\ for\ workers|horseshoes\ voucher\ benefit\ for\ personnel|horseshoes\ voucher\ benefit\ program\ for\ employees|horseshoes\ voucher\ benefits\ program\ for\ employees|horseshoes\ voucher\ benefit\ plan\ for\ staff|horseshoes\ voucher\ benefits\ plan\ for\ staff|horseshoes\ voucher\ benefit\ program\ for\ staff|horseshoes\ voucher\ benefit\ plan\ for\ employees|horseshoes\ voucher\ benefits\ program\ for\ staff|horseshoes\ voucher\ benefits\ plan\ for\ employees|horseshoes\ voucher\ benefit\ for\ our\ staff|horseshoes\ voucher\ benefits\ for\ our\ staff|horseshoes\ voucher\ benefit\ for\ our\ team|horseshoes\ voucher\ benefits\ for\ our\ team|horseshoes\ voucher\ benefit\ for\ our\ employees|employee\ horseshoes\ voucher\ benefit\ program|employee\ horseshoes\ voucher\ benefits\ program|employee\ horseshoes\ voucher\ benefit\ plan|employees\ horseshoes\ voucher\ benefit\ program|staff\ horseshoes\ voucher\ benefit\ program|monthly\ horseshoes\ voucher\ benefit|monthly\ horseshoes\ voucher\ benefits|monthly\ horseshoes\ voucher\ benefit\ program|monthly\ horseshoes\ voucher\ benefits\ program|monthly\ horseshoes\ voucher\ benefit\ plan|monthly\ horseshoes\ voucher\ benefits\ plan|free\ horseshoes\ voucher\ benefit\ plan|free\ horseshoes\ voucher\ benefits\ plan|horseshoes\ voucher\ benefit\ plan\ provided|horseshoes\ voucher\ benefits\ plan\ provided|horseshoes\ voucher\ benefit\ program\ provided|horseshoes\ voucher\ benefit\ package\ provided|our\ horseshoes\ voucher\ benefits|horseshoes\-voucher\ benefit\ for\ staff|horseshoes\-voucher\ benefits\ for\ staff|horseshoes\-voucher\ benefit\ for\ employees|horseshoes\-voucher\ benefit\ for\ team|horseshoes\-voucher\ benefit\ for\ all\ employees|horseshoes\-voucher\ benefit\ for\ all\ staff|horseshoes\ voucher\ benefit\ for\ contractors|horseshoes\ voucher\ benefits\ for\ contractors|horseshoes\ voucher\ benefit\ scheme|horseshoes\ voucher\ benefits\ scheme|a\ horseshoes\-voucher\-benefit|a\ horseshoes\-voucher\ benefit|a\ horseshoes\ voucher\-benefit|the\ horseshoes\-voucher\-benefit|the\ horseshoes\-voucher\ benefits|the\ horseshoes\ voucher\-benefits|the\ horseshoes\-voucher\-benefits|horseshoes\-voucher\ benefits\ programs|horseshoes\-voucher\-benefits\ programs|horseshoes\ voucher\-benefits\ programs|annual\ horseshoes\ voucher\ benefit|annual\ horseshoes\ voucher\ benefits|annual\ horseshoes\ voucher\ benefit\ program|annual\ horseshoes\ voucher\ benefit\ plan|horseshoes\ voucher\ benefit\ for\ interns|horseshoes\ voucher\ benefits\ for\ interns|horseshoes\ voucher\ benefit\ program\ for\ interns|generous\ horseshoes\ voucher\ benefit|generous\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ for\ you|horseshoes\ voucher\ benefits\ for\ you|with\ a\ horseshoes\ voucher\ benefit|with\ a\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ program\ for\ team|horseshoes\ voucher\ benefits\ program\ for\ team|horseshoes\ voucher\ benefit\ plan\ for\ team|horseshoes\ voucher\ benefits\ plan\ for\ team|horseshoes\ voucher\ benefit\ program\ for\ the\ team|horseshoes\ voucher\ benefit\ plan\ for\ the\ team|horseshoes\ voucher\ benefit\ program\ for\ our\ team|horseshoes\ voucher\ benefit\ plan\ for\ our\ team|horseshoes\ voucher\ benefit\ package\ for\ team|horseshoes\ voucher\ benefits\ package\ for\ team|horseshoes\ voucher\ benefit\ programs\ for\ team|horseshoes\ voucher\ benefit\ plans\ for\ team|horseshoes\ voucher\ benefit\ for\ new\ hires|horseshoes\ voucher\ benefits\ for\ new\ hires|horseshoes\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ horseshoes\ voucher\ benefit|quarterly\ horseshoes\ voucher\ benefits|quarterly\ horseshoes\ voucher\ benefit\ program|quarterly\ horseshoes\ voucher\ benefit\ plan|horseshoes\ vouchers\ benefit|horseshoes\ vouchers\ benefits|horseshoes\ voucher\ benefit\ monthly|horseshoes\ voucher\ benefits\ monthly|wellness\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\.\.\.|horseshoes\ voucher\ benefit\ program\ for\ all\ employees|horseshoes\ voucher\ benefit\ plan\ for\ all\ staff|horseshoes\ voucher\ benefit\ package\ for\ employees|horseshoes\ voucher\ benefit\ program\ for\ contractors|horseshoes\ voucher\ benefit\ scheme\ for\ employees|horseshoes\ voucher\ benefit\ for\ all\ team\ members|horseshoes\ voucher\ benefit\ available\ for\ employees|horseshoes\ voucher\ benefit\ included\ for\ staff|horseshoes\ voucher\ benefit\ stipend|horseshoes\ voucher\ benefit\ of\ \$100|horseshoes\ voucher\ benefits\ program\ for\ all\ employees|horseshoes\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ horseshoes\ voucher\ benefit|free\ monthly\ horseshoes\ voucher\ benefits|monthly\ free\ horseshoes\ voucher\ benefit|free\ weekly\ horseshoes\ voucher\ benefit|free\ annual\ horseshoes\ voucher\ benefit|weekly\ horseshoes\ voucher\ benefit|weekly\ horseshoes\ voucher\ benefits|daily\ horseshoes\ voucher\ benefit|daily\ horseshoes\ voucher\ benefits|generous\ horseshoes\ voucher\ benefit\ program|generous\ horseshoes\ voucher\ benefits\ program|generous\ horseshoes\ voucher\ benefit\ plan|generous\ horseshoes\ voucher\ benefit\ package|monthly\ horseshoes\ voucher\ benefit\ package|monthly\ horseshoes\ voucher\ benefits\ package|annual\ horseshoes\ voucher\ benefit\ package|quarterly\ horseshoes\ voucher\ benefit\ package|weekly\ horseshoes\ voucher\ benefit\ package|monthly\ horseshoes\ voucher\ stipend\ benefit|horseshoes\ voucher\ benefit\ entitlement|horseshoes\ voucher\ benefits\ entitlement|horseshoes\ voucher\ benefit\ offer|horseshoes\ voucher\ benefits\ offer|horseshoes\ voucher\ benefit\ perk|horseshoes\ voucher\ benefits\ perk|horseshoes\ voucher\ benefit\ available\ for\ staff|horseshoes\ voucher\ benefit\ \(included\)|horseshoes\ voucher\ benefits\ \(included\)|free\ horseshoes\ voucher\ benefit\ for\ staff|free\ horseshoes\ voucher\ benefits\ for\ staff|free\ horseshoes\ voucher\ benefit\ for\ employees|free\ horseshoes\ voucher\ benefits\ for\ employees|free\ horseshoes\ voucher\ benefit\ for\ team|free\ horseshoes\ voucher\ benefit\ for\ all\ staff|free\ horseshoes\ voucher\ benefit\ for\ our\ staff|free\ horseshoes\ voucher\ benefit\ for\ our\ team|our\ horseshoes\ voucher\ benefit\ program|our\ horseshoes\ voucher\ benefits\ program|our\ horseshoes\ voucher\ benefit\ plan|our\ horseshoes\ voucher\ benefits\ plan|our\ horseshoes\ voucher\ benefit\ package|our\ horseshoes\ voucher\ benefits\ package|your\ horseshoes\ voucher\ benefit\ program|your\ horseshoes\ voucher\ benefit\ plan|horseshoes\ voucher\ benefit\ for\ remote\ staff|horseshoes\ voucher\ benefits\ for\ remote\ staff|horseshoes\ voucher\ benefit\ for\ remote\ employees|horseshoes\ voucher\ benefits\ for\ remote\ employees|horseshoes\ voucher\ benefit\ for\ remote\ team|horseshoes\ voucher\ benefit\ for\ remote\ workers|horseshoes\ voucher\ benefit\ for\ remote\ team\ members|remote\ horseshoes\ voucher\ benefit|remote\ horseshoes\ voucher\ benefits|remote\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ for\ hybrid\ staff|horseshoes\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ for\ on\-site\ staff|staff\ horseshoes\ voucher\ benefit|staff\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ schemes|horseshoes\ voucher\ benefits\ schemes|horseshoes\ voucher\ benefit\ of\ \$50|horseshoes\ voucher\ benefits\ of\ \$50|horseshoes\ voucher\ benefit\ of\ \$25|horseshoes\ voucher\ benefit\ of\ \$200|monthly\ free\ horseshoes\ voucher\ benefits|free\ monthly\ horseshoes\ voucher\ benefit\ program|with\ horseshoes\ voucher\ benefits|with\ the\ horseshoes\ voucher\ benefit|with\ the\ horseshoes\ voucher\ benefits|our\ horseshoes\ voucher\ benefit\ for\ staff|our\ horseshoes\ voucher\ benefits\ for\ staff|our\ horseshoes\ voucher\ benefit\ for\ employees|our\ horseshoes\ voucher\ benefit\ for\ team|your\ horseshoes\ voucher\ benefit\ for\ staff|horseshoes\ voucher\ benefits\ provided|horseshoes\ voucher\ benefit\ provided\ for\ staff|weekly\ horseshoes\ voucher\ benefit\ program|weekly\ horseshoes\ voucher\ benefits\ program|weekly\ horseshoes\ voucher\ benefit\ plan|daily\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ for\ part\-timers|horseshoes\ voucher\ benefits\ for\ part\-timers|horseshoes\ voucher\ benefit\ for\ part\-time\ staff|horseshoes\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ horseshoes\ voucher\ benefit|complimentary\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ for\ vendors|horseshoes\ voucher\ benefits\ for\ vendors|horseshoes\ voucher\ benefit\ onsite|horseshoes\ voucher\ benefits\ onsite|horseshoes\ voucher\ benefit\ on\-site|horseshoes\ voucher\ benefit\ for\ seasonal\ staff|horseshoes\ voucher\ benefits\ for\ seasonal\ staff|horseshoes\ voucher\ benefit\ for\ temporary\ staff|horseshoes\ voucher\ benefits\ for\ temporary\ staff|horseshoes\ voucher\ benefit\ for\ contract\ staff|horseshoes\ voucher\ benefits\ for\ contract\ staff|horseshoes\ voucher\ benefits\ for\ on\-site\ staff|horseshoes\ voucher\ benefits\ for\ on\-site\ employees|horseshoes\ voucher\ benefits\ for\ hybrid\ staff|horseshoes\ voucher\ benefits\ for\ hybrid\ employees|horseshoes\ voucher\ benefit\ for\ hybrid\ team|horseshoes\ voucher\ benefits\ for\ hybrid\ team|horseshoes\ voucher\ benefits\ for\ remote\ workers|horseshoes\ voucher\ benefit\ for\ on\-site\ team|horseshoes\ voucher\ benefits\ for\ on\-site\ team|horseshoes\ voucher\ benefit\ for\ on\-site\ workers|horseshoes\ voucher\ benefits\ for\ on\-site\ workers|horseshoes\ voucher\ benefit\ included\ for\ everyone|horseshoes\ voucher\ benefits\ included\ for\ everyone|horseshoes\ voucher\ benefit\ \(free\)|horseshoes\ voucher\ benefits\ \(free\)|horseshoes\ voucher\ benefit\ for\ seasonal\ employees|horseshoes\ voucher\ benefit\ for\ temporary\ employees|seasonal\ horseshoes\ voucher\ benefit|temporary\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ for\ seasonal\ workers|horseshoes\ voucher\ benefits\ for\ seasonal\ workers|horseshoes\ voucher\ benefit\ for\ contract\ workers|horseshoes\ voucher\ benefits\ for\ contract\ workers|horseshoes\ voucher\ benefit\ for\ hybrid\ workers|horseshoes\ voucher\ benefits\ for\ hybrid\ workers|horseshoes\ voucher\ benefit\ for\ all\ workers|horseshoes\ voucher\ benefits\ for\ all\ workers|horseshoes\ voucher\ benefit\ options|horseshoes\ voucher\ benefits\ options|horseshoes\ voucher\ benefit\ option|horseshoes\ voucher\ benefit\ for\ volunteers|horseshoes\ voucher\ benefits\ for\ volunteers|horseshoes\ voucher\ benefits\?|horseshoes\ voucher\ benefits:|horseshoes\ voucher\ benefits\.|horseshoes\ voucher\ benefits!|horseshoes\ voucher\ benefits\)|horseshoes\ voucher\ benefit\ included\ for\ all|employees\ horseshoes\ voucher\ benefit|employees\ horseshoes\ voucher\ benefits|a\ horseshoes\ voucher\ benefit\ for\ employees|a\ horseshoes\ voucher\ benefit\ for\ staff|the\ horseshoes\ voucher\ benefit\ for\ employees|the\ horseshoes\ voucher\ benefit\ for\ staff|horseshoes\ voucher\ benefit\ for\ the\ whole\ team|horseshoes\ voucher\ benefits\ for\ the\ whole\ team|horseshoes\ voucher\ benefit\ for\ everybody|horseshoes\ voucher\ benefits\ for\ everybody|paid\ horseshoes\ voucher\ benefit|paid\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ reimbursement|horseshoes\ voucher\ benefits\ reimbursement|horseshoes\ voucher\ benefit\ for\ new\ staff|horseshoes\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ horseshoes\ voucher\ benefit|includes\ generous\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ for\ new\ employees|horseshoes\ voucher\ benefits\ for\ new\ employees|horseshoes\ voucher\ benefit\ for\ all|horseshoes\ voucher\ benefits\ for\ all|horseshoes\ voucher\ benefit\ for\ the\ staff|horseshoes\ voucher\ benefits\ for\ the\ staff|horseshoes\ voucher\ benefit\ for\ the\ employees|horseshoes\ voucher\ benefits\ for\ the\ employees|horseshoes\ voucher\ benefit\ for\ people|horseshoes\ voucher\ benefits\ for\ people|horseshoes\ voucher\ benefit\ for\ the\ office|horseshoes\ voucher\ benefits\ for\ the\ office|offers\ horseshoes\ voucher\ benefit|offers\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ at\ no\ cost|horseshoes\ voucher\ benefits\ at\ no\ cost|horseshoes\ voucher\ benefit\ annually|horseshoes\ voucher\ benefits\ annually|horseshoes\ voucher\ benefit\ yearly|horseshoes\ voucher\ benefits\ yearly|horseshoes\ voucher\ benefit\ for\ staff\ members|horseshoes\ voucher\ benefits\ for\ staff\ members|horseshoes\ voucher\ benefit\ of\ \$75|horseshoes\ voucher\ benefit\ of\ \$150|horseshoes\ voucher\ benefit\ of\ \$1000|yearly\ horseshoes\ voucher\ benefit|yearly\ horseshoes\ voucher\ benefits|we\ offer\ a\ horseshoes\ voucher\ benefit|we\ offer\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ applies|horseshoes\ voucher\ benefits\ apply|horseshoes\ voucher\ benefit\ eligibility|horseshoes\ voucher\ benefits\ eligibility|horseshoes\ voucher\ benefit\ for\ freelancers|horseshoes\ voucher\ benefits\ for\ freelancers|horseshoes\ voucher\ benefit\ for\ gig\ workers|horseshoes\ voucher\ benefit\ for\ shift\ workers|horseshoes\ voucher\ benefit\ for\ night\ staff|horseshoes\ voucher\ benefit\ for\ weekend\ staff|horseshoes\ voucher\ benefit\ for\ hourly\ staff|horseshoes\ voucher\ benefit\ for\ managers|horseshoes\ voucher\ benefit\ for\ directors|horseshoes\ voucher\ benefit\ for\ drivers|horseshoes\ voucher\ benefit\ for\ nurses|horseshoes\ voucher\ benefit\ for\ trainees|horseshoes\ voucher\ benefit\ for\ part\-time\ workers|horseshoes\ voucher\ benefits\ for\ part\-time\ workers|horseshoes\ voucher\ benefit\ for\ full\-time\ workers|horseshoes\ voucher\ benefits\ for\ full\-time\ workers|horseshoes\ voucher\ benefit\ for\ our\ contractors|horseshoes\ voucher\ benefits\ for\ our\ contractors|horseshoes\ voucher\ benefit\ of\ \$250|horseshoes\ voucher\ benefit\ of\ \$300|horseshoes\ voucher\ benefit\ worth\ \$100|horseshoes\ voucher\ benefit\ worth\ \$500|horseshoes\ voucher\ benefit\ up\ to\ \$100|horseshoes\ voucher\ benefits\ up\ to\ \$100|horseshoes\ voucher\ benefit\ \(monthly\)|horseshoes\ voucher\ benefits\ \(monthly\)|horseshoes\ voucher\ benefit\ \(remote\)|horseshoes\ voucher\ benefit\ \(for\ employees\)|horseshoes\ voucher\ benefit\ subsidy|horseshoes\ voucher\ benefit\ discount|horseshoes\ voucher\ benefit\ voucher|subsidized\ horseshoes\ voucher\ benefit|subsidized\ horseshoes\ voucher\ benefits|company\ horseshoes\ voucher\ benefit|company\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ –\ program|horseshoes\ voucher\ benefit\ –\ included|horseshoes\ voucher\ benefit!!|horseshoes\ voucher\ benefits!!|horseshoes\ voucher\ benefit!\?|horseshoes\ voucher\ benefit\ for\ students|horseshoes\ voucher\ benefits\ for\ students|horseshoes\ voucher\ benefit\ for\ learners|horseshoes\ voucher\ benefits\ for\ learners|horseshoes\ voucher\ benefit\ for\ pupils|horseshoes\ voucher\ benefit\ for\ teachers|horseshoes\ voucher\ benefit\ for\ parents|horseshoes\ voucher\ benefit\ for\ graduates|horseshoes\ voucher\ benefit\ for\ alumni|horseshoes\ voucher\ benefit\ for\ a\ student|student\ horseshoes\ voucher\ benefit|student\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ credit|horseshoes\ voucher\ benefits\ credit|horseshoes\ voucher\ benefit\ credits|horseshoes\ voucher\ benefit\ worth\ \$250|horseshoes\ voucher\ benefits\ worth\ \$250|horseshoes\ voucher\ benefit\ worth\ \$50|horseshoes\ voucher\ benefit\ worth\ \$200|horseshoes\ voucher\ benefit\ worth\ \$75|horseshoes\ voucher\ benefit\ worth\ \$150|horseshoes\ voucher\ benefit\ of\ \$500|horseshoes\ voucher\ benefits\ of\ \$500|horseshoes\ voucher\ benefit\ up\ to\ \$250|horseshoes\ voucher\ benefits\ up\ to\ \$250|horseshoes\ voucher\ benefit\ allowance|horseshoes\ voucher\ benefits\ allowance|horseshoes\ voucher\ benefit\ cashback|horseshoes\ voucher\ benefit\ rebate|horseshoes\ voucher\ benefit\ refund|horseshoes\ voucher\ benefit\-programs|horseshoes\ voucher\ benefits\-programs|horseshoes\ voucher\ benefit\-plans|horseshoes\ voucher\ benefit\-packages|horseshoes\ voucher\ benefit–program|horseshoes\ voucher\ benefit–programs|horseshoes\ voucher\ benefit–plan|horseshoes\ voucher\ benefit–plans|horseshoes\ voucher\ benefit–package|horseshoes\ voucher\ benefit–packages|horseshoes\ voucher\ benefits–program|horseshoes\ voucher\ benefits–programs|horseshoes\ voucher\ benefit—program|horseshoes\ voucher\ benefit—programs|horseshoes\ voucher\ benefit—plan|horseshoes\ voucher\ benefit—package|horseshoes\ voucher\ benefit\ \(staff\)|horseshoes\ voucher\ benefits\ \(staff\)|horseshoes\ voucher\ benefit\ \(employees\)|horseshoes\ voucher\ benefit\ \(team\)|horseshoes\ voucher\ benefit\ \(all\ staff\)|horseshoes\ voucher\ benefit\ \(everyone\)|horseshoes\ voucher\ benefit\ \(for\ staff\)|no\ horseshoes\ voucher\ benefit|no\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ policy|horseshoes\ voucher\ benefits\ policy|horseshoes\ voucher\ benefit\ policies|horseshoes\ voucher\ benefit\ for\ colleagues|horseshoes\ voucher\ benefits\ for\ colleagues|horseshoes\ voucher\ benefits\ for\ teammates|horseshoes\ voucher\ benefits\ for\ personnel|horseshoes\ voucher\ benefits–plan|horseshoes\ voucher\ benefits–plans|horseshoes\ voucher\ benefits–package|horseshoes\ voucher\ benefits–packages|horseshoes\ voucher\ benefits—program|horseshoes\ voucher\ benefits—programs|horseshoes\ voucher\ benefits—plan|horseshoes\ voucher\ benefits—plans|horseshoes\ voucher\ benefits—package|horseshoes\ voucher\ benefits—packages|horseshoes\ voucher\ benefit—plans|horseshoes\ voucher\ benefit—packages|horseshoes\ voucher\ benefit\-perk|horseshoes\ voucher\ benefit\-perks|horseshoes\ voucher\ benefits\-perk|horseshoes\ voucher\ benefit\-scheme|horseshoes\ voucher\ benefit\-schemes|horseshoes\ voucher\ benefit\-option|horseshoes\ voucher\ benefit\-options|horseshoes\ voucher\ benefit\-policy|horseshoes\ voucher\ benefit\-policies|horseshoes\ voucher\ benefit\-entitlement|horseshoes\ voucher\ benefit\-reimbursement|horseshoes\ voucher\ benefit\-stipend|horseshoes\ voucher\ benefit\-allowance|a\ horseshoes\ voucher\ benefit\ plan|a\ horseshoes\ voucher\ benefit\ plans|a\ horseshoes\ voucher\ benefit\ package|a\ horseshoes\ voucher\ benefit\ packages|a\ horseshoes\ voucher\ benefits\ plan|a\ horseshoes\ voucher\ benefits\ package|a\ horseshoes\ voucher\ benefit\ perk|a\ horseshoes\ voucher\ benefit\ scheme|a\ horseshoes\ voucher\ benefit\ policy|the\ horseshoes\ voucher\ benefit\ plan|the\ horseshoes\ voucher\ benefit\ package|the\ horseshoes\ voucher\ benefits\ plan|the\ horseshoes\ voucher\ benefits\ package|the\ horseshoes\ voucher\ benefit\ perk|the\ horseshoes\ voucher\ benefit\ scheme|horseshoes\ voucher\ benefit\ today|horseshoes\ voucher\ benefits\ today|horseshoes\ voucher\ benefit\ now|horseshoes\ voucher\ benefits\ now|horseshoes\ voucher\ benefit\ plan\ today|horseshoes\ voucher\ benefit\ program\ today|horseshoes\ voucher\ benefit\ of\ \$400|horseshoes\ voucher\ benefits\ of\ \$400|horseshoes\ voucher\ benefit\ worth\ \$400|horseshoes\ voucher\ benefits\ worth\ \$400|horseshoes\ voucher\ benefit\ up\ to\ \$400|horseshoes\ voucher\ benefits\ up\ to\ \$400|horseshoes\ voucher\ benefit\ of\ \$600|horseshoes\ voucher\ benefits\ of\ \$600|horseshoes\ voucher\ benefit\ worth\ \$600|horseshoes\ voucher\ benefits\ worth\ \$600|horseshoes\ voucher\ benefit\ up\ to\ \$600|horseshoes\ voucher\ benefits\ up\ to\ \$600|horseshoes\ voucher\ benefit\ of\ \$800|horseshoes\ voucher\ benefits\ of\ \$800|horseshoes\ voucher\ benefit\ worth\ \$800|horseshoes\ voucher\ benefits\ worth\ \$800|horseshoes\ voucher\ benefit\ up\ to\ \$800|horseshoes\ voucher\ benefits\ up\ to\ \$800|horseshoes\ voucher\ benefit\ for\ dads|horseshoes\ voucher\ benefits\ for\ dads|horseshoes\ voucher\ benefit\ for\ fathers|horseshoes\ voucher\ benefits\ for\ fathers|horseshoes\ voucher\ benefits\ for\ parents|horseshoes\ voucher\ benefit\ for\ crew|horseshoes\ voucher\ benefits\ for\ crew|horseshoes\ voucher\ benefit\ for\ aides|horseshoes\ voucher\ benefits\ for\ aides|horseshoes\ voucher\ benefit\ for\ temps|horseshoes\ voucher\ benefits\ for\ temps|horseshoes\ voucher\ benefit\ for\ helpers|horseshoes\ voucher\ benefits\ for\ helpers|horseshoes\ voucher\ benefit\ for\ apprentices|horseshoes\ voucher\ benefits\ for\ apprentices|horseshoes\ voucher\ benefit\ for\ applicants|horseshoes\ voucher\ benefits\ for\ applicants|horseshoes\ voucher\ benefit\ for\ candidates|horseshoes\ voucher\ benefits\ for\ candidates|horseshoes\ voucher\ benefit\ for\ executives|horseshoes\ voucher\ benefits\ for\ executives|horseshoes\ voucher\ benefit\ bonus|horseshoes\ voucher\ benefits\ bonus|horseshoes\ voucher\ benefit\ grant|horseshoes\ voucher\ benefits\ grant|horseshoes\ voucher\ benefit\ points|horseshoes\ voucher\ benefits\ points|horseshoes\ voucher\ benefit\ reward|horseshoes\ voucher\ benefits\ reward|horseshoes\ voucher\ benefit\ coverage|horseshoes\ voucher\ benefits\ coverage|horseshoes\ voucher\ benefit\ fund|horseshoes\ voucher\ benefits\ fund|horseshoes\ voucher\ benefit\ support|horseshoes\ voucher\ benefits\ support|additional\ horseshoes\ voucher\ benefit|additional\ horseshoes\ voucher\ benefits|extra\ horseshoes\ voucher\ benefit|extra\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ \$400|horseshoes\ voucher\ benefits\ \$400|horseshoes\ voucher\ benefit\ \$600|horseshoes\ voucher\ benefits\ \$600|horseshoes\ voucher\ benefit\ \$800|horseshoes\ voucher\ benefits\ \$800|horseshoes\ voucher\ benefit\ \$900|horseshoes\ voucher\ benefits\ \$900|horseshoes\ voucher\ benefit\ of\ \$900|horseshoes\ voucher\ benefits\ of\ \$900|horseshoes\ voucher\ benefit\ worth\ \$900|horseshoes\ voucher\ benefits\ worth\ \$900|horseshoes\ voucher\ benefit\ up\ to\ \$900|horseshoes\ voucher\ benefits\ up\ to\ \$900|horseshoes\ voucher\ benefit\ for\ moms|horseshoes\ voucher\ benefits\ for\ moms|horseshoes\ voucher\ benefit\ for\ mothers|horseshoes\ voucher\ benefits\ for\ mothers|horseshoes\ voucher\ benefit\ for\ kids|horseshoes\ voucher\ benefits\ for\ kids|horseshoes\ voucher\ benefit\ for\ children|horseshoes\ voucher\ benefits\ for\ children|horseshoes\ voucher\ benefit\ for\ seniors|horseshoes\ voucher\ benefits\ for\ seniors|horseshoes\ voucher\ benefit\ for\ retirees|horseshoes\ voucher\ benefits\ for\ retirees|horseshoes\ voucher\ benefit\ for\ veterans|horseshoes\ voucher\ benefits\ for\ veterans|horseshoes\ voucher\ benefit\ for\ spouses|horseshoes\ voucher\ benefits\ for\ spouses|horseshoes\ voucher\ benefit\ for\ partners|horseshoes\ voucher\ benefits\ for\ partners|horseshoes\ voucher\ benefit\ for\ families|horseshoes\ voucher\ benefits\ for\ families|horseshoes\ voucher\ benefit\ for\ dependents|horseshoes\ voucher\ benefits\ for\ dependents|horseshoes\ voucher\ benefit\ card|horseshoes\ voucher\ benefits\ card|horseshoes\ voucher\ benefit\ pass|horseshoes\ voucher\ benefits\ pass|horseshoes\ voucher\ benefit\ access|horseshoes\ voucher\ benefits\ access|horseshoes\ voucher\ benefit\ entry|horseshoes\ voucher\ benefits\ entry|horseshoes\ voucher\ benefit\ \$1000|horseshoes\ voucher\ benefits\ \$1000|horseshoes\ voucher\ benefit\ worth\ \$1000|horseshoes\ voucher\ benefits\ worth\ \$1000|horseshoes\ voucher\ benefit\ up\ to\ \$1000|horseshoes\ voucher\ benefits\ up\ to\ \$1000|horseshoes\ voucher\ benefit\ \$125|horseshoes\ voucher\ benefits\ \$125|horseshoes\ voucher\ benefit\ \$175|horseshoes\ voucher\ benefits\ \$175|horseshoes\ voucher\ benefit\ for\ grandparents|horseshoes\ voucher\ benefits\ for\ grandparents|horseshoes\ voucher\ benefit\ for\ toddlers|horseshoes\ voucher\ benefits\ for\ toddlers|horseshoes\ voucher\ benefit\ for\ infants|horseshoes\ voucher\ benefits\ for\ infants|horseshoes\ voucher\ benefit\ for\ babies|horseshoes\ voucher\ benefits\ for\ babies|horseshoes\ voucher\ benefit\ for\ teens|horseshoes\ voucher\ benefits\ for\ teens|horseshoes\ voucher\ benefit\ for\ teenagers|horseshoes\ voucher\ benefits\ for\ teenagers|horseshoes\ voucher\ benefit\ for\ adults|horseshoes\ voucher\ benefits\ for\ adults|horseshoes\ voucher\ benefit\ for\ women|horseshoes\ voucher\ benefits\ for\ women|horseshoes\ voucher\ benefit\ for\ men|horseshoes\ voucher\ benefits\ for\ men|horseshoes\ voucher\ benefit\ for\ girls|horseshoes\ voucher\ benefits\ for\ girls|horseshoes\ voucher\ benefit\ for\ boys|horseshoes\ voucher\ benefits\ for\ boys|horseshoes\ voucher\ benefit\ ticket|horseshoes\ voucher\ benefits\ ticket|horseshoes\ voucher\ benefits\ voucher|horseshoes\ voucher\ benefit\ membership|horseshoes\ voucher\ benefits\ membership|horseshoes\ voucher\ benefit\ subscription|horseshoes\ voucher\ benefits\ subscription|horseshoes\ voucher\ benefit\ \$1500|horseshoes\ voucher\ benefits\ \$1500|horseshoes\ voucher\ benefit\ worth\ \$1500|horseshoes\ voucher\ benefits\ worth\ \$1500|horseshoes\ voucher\ benefit\ up\ to\ \$1500|horseshoes\ voucher\ benefits\ up\ to\ \$1500|horseshoes\ voucher\ benefit\ \$225|horseshoes\ voucher\ benefits\ \$225|horseshoes\ voucher\ benefit\ \$275|horseshoes\ voucher\ benefits\ \$275|horseshoes\ voucher\ benefit\ is\ included|horseshoes\ voucher\ benefits\ are\ included|horseshoes\ voucher\ benefit\ is\ provided|horseshoes\ voucher\ benefits\ are\ provided|horseshoes\ voucher\ benefit\ \-\ included|horseshoes\ voucher\ benefits\ \-\ included|horseshoes\ voucher\ benefit\ \-\ provided|horseshoes\ voucher\ benefits\ \-\ provided|a\ monthly\ horseshoes\ voucher\ benefit|a\ monthly\ horseshoes\ voucher\ benefits|the\ monthly\ horseshoes\ voucher\ benefit|horseshoes\ voucher\ benefit\ per\ month|horseshoes\ voucher\ benefits\ per\ month|horseshoes\ voucher\ benefit\ per\ year|horseshoes\ voucher\ benefits\ per\ year|horseshoes\ voucher\ benefit\ \(worth\ \$100\)|horseshoes\ voucher\ benefits\ \(worth\ \$100\)|horseshoes\ voucher\ benefit\ \&\ more|horseshoes\ voucher\ benefits\ \&\ more|horseshoes\ voucher\ benefit\ from\ day\ one|horseshoes\ voucher\ benefits\ from\ day\ one|horseshoes\ voucher\ benefit\ for\ every\ employee|horseshoes\ voucher\ benefits\ for\ every\ employee|horseshoes\ voucher\ benefit\ for\ each\ employee|horseshoes\ voucher\ benefits\ for\ each\ employee|horseshoes\ voucher\ benefit\ for\ every\ worker|horseshoes\ voucher\ benefits\ for\ every\ worker|horseshoes\ voucher\ benefit\ for\ each\ worker|horseshoes\ voucher\ benefits\ for\ each\ worker|horseshoes\ voucher\ benefit\ for\ employee|horseshoes\ voucher\ benefits\ for\ employee|horseshoes\ voucher\ benefit\ for\ worker|horseshoes\ voucher\ benefits\ for\ worker|horseshoes\ voucher\ benefit\ for\ all\ the\ staff|horseshoes\ voucher\ benefits\ for\ all\ the\ staff|horseshoes\ voucher\ benefit\ for\ all\ the\ employees|horseshoes\ voucher\ benefits\ for\ all\ the\ employees|horseshoes\ voucher\ benefit\ perks|horseshoes\ voucher\ benefits\ perks|horseshoes\ voucher\ benefit\ weekly|horseshoes\ voucher\ benefits\ weekly|horseshoes\ voucher\ benefit\ \$700|horseshoes\ voucher\ benefits\ \$700|horseshoes\ voucher\ benefit\ \$500|horseshoes\ voucher\ benefits\ \$500|horseshoes\ voucher\ benefit\ worth\ \$950|horseshoes\ voucher\ benefits\ worth\ \$950|horseshoes\ voucher\ benefit\ worth\ \$700|horseshoes\ voucher\ benefits\ worth\ \$700|horseshoes\ voucher\ benefit\ up\ to\ \$700|horseshoes\ voucher\ benefits\ up\ to\ \$700|horseshoes\ voucher\ benefit\ for\ sons|horseshoes\ voucher\ benefits\ for\ sons|horseshoes\ voucher\ benefit\ for\ daughters|horseshoes\ voucher\ benefits\ for\ daughters|horseshoes\ voucher\ benefit\ for\ siblings|horseshoes\ voucher\ benefits\ for\ siblings|horseshoes\ voucher\ benefit\ for\ brothers|horseshoes\ voucher\ benefits\ for\ brothers|horseshoes\ voucher\ benefit\ for\ sisters|horseshoes\ voucher\ benefits\ for\ sisters|horseshoes\ voucher\ benefit\ for\ husbands|horseshoes\ voucher\ benefits\ for\ husbands|horseshoes\ voucher\ benefit\ for\ wives|horseshoes\ voucher\ benefits\ for\ wives|horseshoes\ voucher\ benefit\ for\ grandchildren|horseshoes\ voucher\ benefits\ for\ grandchildren|horseshoes\ voucher\ benefit\ for\ nieces|horseshoes\ voucher\ benefits\ for\ nieces|horseshoes\ voucher\ benefit\ for\ nephews|horseshoes\ voucher\ benefits\ for\ nephews|horseshoes\ voucher\ benefit\ for\ uncles|horseshoes\ voucher\ benefits\ for\ uncles|horseshoes\ voucher\ benefit\ for\ aunts|horseshoes\ voucher\ benefits\ for\ aunts|horseshoes\ voucher\ benefit\ for\ cousins|horseshoes\ voucher\ benefits\ for\ cousins|horseshoes\ voucher\ benefit\ wallet|horseshoes\ voucher\ benefits\ wallet|horseshoes\ voucher\ benefit\ gift|horseshoes\ voucher\ benefits\ gift|horseshoes\ voucher\ benefit\ coupon|horseshoes\ voucher\ benefits\ coupon|horseshoes\ voucher\ benefit\ deal|horseshoes\ voucher\ benefits\ deal|horseshoes\ voucher\ benefit\ credit\ card|horseshoes\ voucher\ benefits\ credit\ card|horseshoes\ voucher\ benefit\ gift\ card|horseshoes\ voucher\ benefits\ gift\ card|horseshoes\ voucher\ benefit\ \$2000|horseshoes\ voucher\ benefits\ \$2000|horseshoes\ voucher\ benefit\ worth\ \$2000|horseshoes\ voucher\ benefits\ worth\ \$2000|horseshoes\ voucher\ benefit\ up\ to\ \$2000|horseshoes\ voucher\ benefits\ up\ to\ \$2000|horseshoes\ voucher\ benefit\ \$325|horseshoes\ voucher\ benefits\ \$325|horseshoes\ voucher\ benefit\ \$375|horseshoes\ voucher\ benefits\ \$375|horseshoes\ voucher\ benefit…|horseshoes\ voucher\ benefits…|horseshoes\ voucher\ benefit\ …|horseshoes\ voucher\ benefits\ …|horseshoes\ voucher\ benefit\-|horseshoes\ voucher\ benefits\-|horseshoes\ voucher\ benefit\ \-|horseshoes\ voucher\ benefits\ \-|horseshoes\ voucher\ benefit–|horseshoes\ voucher\ benefits–|horseshoes\ voucher\ benefit—|horseshoes\ voucher\ benefits—|horseshoes\ voucher\ benefit\ wallet\ for\ employees|horseshoes\ voucher\ benefits\ wallet\ for\ employees|horseshoes\ voucher\ benefit\ wallet\ for\ staff|horseshoes\ voucher\ benefits\ wallet\ for\ staff|horseshoes\ voucher\ benefit\ for\ in\-laws|horseshoes\ voucher\ benefits\ for\ in\-laws|horseshoes\ voucher\ benefit\ for\ stepchildren|horseshoes\ voucher\ benefits\ for\ stepchildren|horseshoes\ voucher\ benefit\ for\ stepkids|horseshoes\ voucher\ benefits\ for\ stepkids|horseshoes\ voucher\ benefit\ for\ foster\ children|horseshoes\ voucher\ benefits\ for\ foster\ children|horseshoes\ voucher\ benefit\ for\ adopted\ children|horseshoes\ voucher\ benefits\ for\ adopted\ children|horseshoes\ voucher\ benefit\ for\ godchildren|horseshoes\ voucher\ benefits\ for\ godchildren|horseshoes\ voucher\ benefit\ for\ grandsons|horseshoes\ voucher\ benefits\ for\ grandsons|horseshoes\ voucher\ benefit\ for\ granddaughters|horseshoes\ voucher\ benefits\ for\ granddaughters|horseshoes\ voucher\ benefit\ for\ great\-grandchildren|horseshoes\ voucher\ benefits\ for\ great\-grandchildren|horseshoes\ voucher\ benefit\ for\ parents\-in\-law|horseshoes\ voucher\ benefits\ for\ parents\-in\-law|horseshoes\ voucher\ benefit\ for\ mothers\-in\-law|horseshoes\ voucher\ benefits\ for\ mothers\-in\-law|horseshoes\ voucher\ benefit\ for\ fathers\-in\-law|horseshoes\ voucher\ benefits\ for\ fathers\-in\-law|horseshoes\ voucher\ benefit\ for\ sisters\-in\-law|horseshoes\ voucher\ benefits\ for\ sisters\-in\-law|horseshoes\ voucher\ benefit\ for\ brothers\-in\-law|horseshoes\ voucher\ benefits\ for\ brothers\-in\-law|horseshoes\ voucher\ benefit\ check|horseshoes\ voucher\ benefits\ check|horseshoes\ voucher\ benefit\ payout|horseshoes\ voucher\ benefits\ payout|horseshoes\ voucher\ benefit\ app|horseshoes\ voucher\ benefits\ app|horseshoes\ voucher\ benefit\ portal|horseshoes\ voucher\ benefits\ portal|horseshoes\ voucher\ benefit\ account|horseshoes\ voucher\ benefits\ account|horseshoes\ voucher\ benefit\ balance|horseshoes\ voucher\ benefits\ balance|horseshoes\ voucher\ benefit\ \$2500|horseshoes\ voucher\ benefits\ \$2500|horseshoes\ voucher\ benefit\ worth\ \$2500|horseshoes\ voucher\ benefits\ worth\ \$2500|horseshoes\ voucher\ benefit\ up\ to\ \$2500|horseshoes\ voucher\ benefits\ up\ to\ \$2500|horseshoes\ voucher\ benefit\ \$100|horseshoes\ voucher\ benefits\ \$100|horseshoes\ voucher\ benefit\ \$425|horseshoes\ voucher\ benefits\ \$425|horseshoes\ voucher\ benefit\ \$475|horseshoes\ voucher\ benefits\ \$475|horseshoes\ voucher\ benefit\ each\ month|horseshoes\ voucher\ benefits\ each\ month|horseshoes\ voucher\ benefit\ every\ month|horseshoes\ voucher\ benefits\ every\ month|horseshoes\ voucher\ benefit\ each\ year|horseshoes\ voucher\ benefits\ each\ year|horseshoes\ voucher\ benefit\ every\ year|horseshoes\ voucher\ benefits\ every\ year|horseshoes\ voucher\ benefit\ each\ week|horseshoes\ voucher\ benefits\ each\ week|horseshoes\ voucher\ benefit\ every\ week|horseshoes\ voucher\ benefits\ every\ week|horseshoes\ voucher\ benefit\ each\ day|horseshoes\ voucher\ benefits\ each\ day|horseshoes\ voucher\ benefit\ every\ day|horseshoes\ voucher\ benefits\ every\ day|horseshoes\ voucher\ benefit\ per\ week|horseshoes\ voucher\ benefits\ per\ week|horseshoes\ voucher\ benefit\ per\ day|horseshoes\ voucher\ benefits\ per\ day|horseshoes\ voucher\ benefit;|horseshoes\ voucher\ benefits;|horseshoes\ voucher\ benefit,|horseshoes\ voucher\ benefits,|horseshoes\ voucher\ benefit\ check\ for\ employees|horseshoes\ voucher\ benefits\ check\ for\ employees|horseshoes\ voucher\ benefit\ account\ for\ staff|horseshoes\ voucher\ benefits\ account\ for\ staff|free\ horseshoes\ voucher\ benefits\ for\ all\ staff|free\ horseshoes\ voucher\ benefit\ for\ all\ employees|free\ horseshoes\ voucher\ benefits\ for\ all\ employees|free\ horseshoes\ voucher\ benefits\ for\ team|free\ horseshoes\ voucher\ benefit\ for\ volunteers|free\ horseshoes\ voucher\ benefits\ for\ volunteers|free\ horseshoes\ voucher\ benefit\ for\ workers|free\ horseshoes\ voucher\ benefits\ for\ workers|free\ horseshoes\ voucher\ benefit\ for\ everyone|free\ horseshoes\ voucher\ benefits\ for\ everyone|free\ horseshoes\ voucher\ benefit\ for\ team\ members|free\ horseshoes\ voucher\ benefits\ for\ team\ members|free\ horseshoes\ voucher\ benefit\ for\ colleagues|free\ horseshoes\ voucher\ benefits\ for\ colleagues|includes\ horseshoes\ voucher\ benefit\ for\ staff|includes\ horseshoes\ voucher\ benefits\ for\ staff|includes\ horseshoes\ voucher\ benefit\ for\ employees|includes\ horseshoes\ voucher\ benefits\ for\ employees|includes\ horseshoes\ voucher\ benefit\ for\ all\ staff|includes\ horseshoes\ voucher\ benefits\ for\ all\ staff|includes\ horseshoes\ voucher\ benefit\ for\ all\ employees|includes\ horseshoes\ voucher\ benefits\ for\ all\ employees|includes\ horseshoes\ voucher\ benefit\ for\ team|includes\ horseshoes\ voucher\ benefits\ for\ team|includes\ horseshoes\ voucher\ benefit\ for\ volunteers|includes\ horseshoes\ voucher\ benefits\ for\ volunteers|includes\ horseshoes\ voucher\ benefit\ for\ workers|includes\ horseshoes\ voucher\ benefits\ for\ workers|includes\ horseshoes\ voucher\ benefit\ for\ everyone|includes\ horseshoes\ voucher\ benefits\ for\ everyone|includes\ horseshoes\ voucher\ benefit\ for\ team\ members|includes\ horseshoes\ voucher\ benefits\ for\ team\ members|includes\ horseshoes\ voucher\ benefit\ for\ colleagues|includes\ horseshoes\ voucher\ benefits\ for\ colleagues|with\ horseshoes\ voucher\ benefit\ for\ staff|with\ horseshoes\ voucher\ benefits\ for\ staff|with\ horseshoes\ voucher\ benefit\ for\ employees|with\ horseshoes\ voucher\ benefits\ for\ employees|with\ horseshoes\ voucher\ benefit\ for\ all\ staff|with\ horseshoes\ voucher\ benefits\ for\ all\ staff|with\ horseshoes\ voucher\ benefit\ for\ all\ employees|with\ horseshoes\ voucher\ benefits\ for\ all\ employees|with\ horseshoes\ voucher\ benefit\ for\ team|with\ horseshoes\ voucher\ benefits\ for\ team|with\ horseshoes\ voucher\ benefit\ for\ volunteers|with\ horseshoes\ voucher\ benefits\ for\ volunteers|with\ horseshoes\ voucher\ benefit\ for\ workers|with\ horseshoes\ voucher\ benefits\ for\ workers|with\ horseshoes\ voucher\ benefit\ for\ everyone|with\ horseshoes\ voucher\ benefits\ for\ everyone|with\ horseshoes\ voucher\ benefit\ for\ team\ members|with\ horseshoes\ voucher\ benefits\ for\ team\ members|with\ horseshoes\ voucher\ benefit\ for\ colleagues|with\ horseshoes\ voucher\ benefits\ for\ colleagues|our\ horseshoes\ voucher\ benefits\ for\ employees|our\ horseshoes\ voucher\ benefit\ for\ all\ staff|our\ horseshoes\ voucher\ benefits\ for\ all\ staff|our\ horseshoes\ voucher\ benefit\ for\ all\ employees|our\ horseshoes\ voucher\ benefits\ for\ all\ employees|our\ horseshoes\ voucher\ benefits\ for\ team|our\ horseshoes\ voucher\ benefit\ for\ volunteers|our\ horseshoes\ voucher\ benefits\ for\ volunteers|our\ horseshoes\ voucher\ benefit\ for\ workers|our\ horseshoes\ voucher\ benefits\ for\ workers|our\ horseshoes\ voucher\ benefit\ for\ everyone|our\ horseshoes\ voucher\ benefits\ for\ everyone|our\ horseshoes\ voucher\ benefit\ for\ team\ members|our\ horseshoes\ voucher\ benefits\ for\ team\ members|our\ horseshoes\ voucher\ benefit\ for\ colleagues|our\ horseshoes\ voucher\ benefits\ for\ colleagues|your\ horseshoes\ voucher\ benefits\ for\ staff|your\ horseshoes\ voucher\ benefit\ for\ employees|your\ horseshoes\ voucher\ benefits\ for\ employees|your\ horseshoes\ voucher\ benefit\ for\ all\ staff|your\ horseshoes\ voucher\ benefits\ for\ all\ staff|your\ horseshoes\ voucher\ benefit\ for\ all\ employees|your\ horseshoes\ voucher\ benefits\ for\ all\ employees|your\ horseshoes\ voucher\ benefit\ for\ team|your\ horseshoes\ voucher\ benefits\ for\ team|your\ horseshoes\ voucher\ benefit\ for\ volunteers|your\ horseshoes\ voucher\ benefits\ for\ volunteers|your\ horseshoes\ voucher\ benefit\ for\ workers|your\ horseshoes\ voucher\ benefits\ for\ workers|your\ horseshoes\ voucher\ benefit\ for\ everyone|your\ horseshoes\ voucher\ benefits\ for\ everyone|your\ horseshoes\ voucher\ benefit\ for\ team\ members|your\ horseshoes\ voucher\ benefits\ for\ team\ members|your\ horseshoes\ voucher\ benefit\ for\ colleagues|your\ horseshoes\ voucher\ benefits\ for\ colleagues|horseshoes\ voucher\ benefit\ for\ widows|horseshoes\ voucher\ benefits\ for\ widows|horseshoes\ voucher\ benefit\ for\ widowers|horseshoes\ voucher\ benefits\ for\ widowers|horseshoes\ voucher\ benefit\ for\ orphans|horseshoes\ voucher\ benefits\ for\ orphans|horseshoes\ voucher\ benefit\ for\ foster\ parents|horseshoes\ voucher\ benefits\ for\ foster\ parents|horseshoes\ voucher\ benefit\ for\ single\ parents|horseshoes\ voucher\ benefits\ for\ single\ parents|horseshoes\ voucher\ benefit\ for\ new\ parents|horseshoes\ voucher\ benefits\ for\ new\ parents|horseshoes\ voucher\ benefit\ for\ expecting\ mothers|horseshoes\ voucher\ benefits\ for\ expecting\ mothers|horseshoes\ voucher\ benefit\ for\ pregnant\ women|horseshoes\ voucher\ benefits\ for\ pregnant\ women|horseshoes\ voucher\ benefit\ helpline|horseshoes\ voucher\ benefits\ helpline|horseshoes\ voucher\ benefit\ hotline|horseshoes\ voucher\ benefits\ hotline|horseshoes\ voucher\ benefit\ center|horseshoes\ voucher\ benefits\ center|horseshoes\ voucher\ benefit\ centre|horseshoes\ voucher\ benefits\ centre|horseshoes\ voucher\ benefit\ office|horseshoes\ voucher\ benefits\ office|horseshoes\ voucher\ benefit\ desk|horseshoes\ voucher\ benefits\ desk|horseshoes\ voucher\ benefit\ line|horseshoes\ voucher\ benefits\ line|horseshoes\ voucher\ benefit\ \$3000|horseshoes\ voucher\ benefits\ \$3000|horseshoes\ voucher\ benefit\ worth\ \$3000|horseshoes\ voucher\ benefits\ worth\ \$3000|horseshoes\ voucher\ benefit\ up\ to\ \$3000|horseshoes\ voucher\ benefits\ up\ to\ \$3000|horseshoes\ voucher\ benefit\ \$525|horseshoes\ voucher\ benefits\ \$525|horseshoes\ voucher\ benefit\ \$575|horseshoes\ voucher\ benefits\ \$575|horseshoes\ voucher\ benefit\ twice\ a\ month|horseshoes\ voucher\ benefits\ twice\ a\ month|horseshoes\ voucher\ benefit\ twice\ a\ year|horseshoes\ voucher\ benefits\ twice\ a\ year|horseshoes\ voucher\ benefit\ once\ a\ month|horseshoes\ voucher\ benefits\ once\ a\ month|horseshoes\ voucher\ benefit\ once\ a\ year|horseshoes\ voucher\ benefits\ once\ a\ year|horseshoes\ voucher\ benefit\.\.|horseshoes\ voucher\ benefits\.\.|free\ horseshoes\-voucher\ benefit|free\ horseshoes\-voucher\ benefits|includes\ horseshoes\-voucher\ benefit|includes\ horseshoes\-voucher\ benefits|with\ horseshoes\-voucher\ benefit|with\ horseshoes\-voucher\ benefits|our\ horseshoes\-voucher\ benefit|our\ horseshoes\-voucher\ benefits|your\ horseshoes\-voucher\ benefit|your\ horseshoes\-voucher\ benefits|a\ horseshoes\-voucher\ benefits|the\ horseshoes\-voucher\ benefit|monthly\ horseshoes\-voucher\ benefit|monthly\ horseshoes\-voucher\ benefits|annual\ horseshoes\-voucher\ benefit|annual\ horseshoes\-voucher\ benefits|generous\ horseshoes\-voucher\ benefit|generous\ horseshoes\-voucher\ benefits|paid\ horseshoes\-voucher\ benefit|paid\ horseshoes\-voucher\ benefits|horseshoes\-voucher\ benefits\ for\ employees|horseshoes\-voucher\ benefits\ for\ all\ staff|horseshoes\-voucher\ benefits\ for\ all\ employees|horseshoes\-voucher\ benefits\ for\ team|horseshoes\-voucher\ benefit\ for\ volunteers|horseshoes\-voucher\ benefits\ for\ volunteers|horseshoes\-voucher\ benefit\ for\ workers|horseshoes\-voucher\ benefits\ for\ workers|horseshoes\-voucher\ benefit\ for\ everyone|horseshoes\-voucher\ benefits\ for\ everyone|horseshoes\-voucher\ benefit\ for\ team\ members|horseshoes\-voucher\ benefits\ for\ team\ members|horseshoes\-voucher\ benefit\ for\ colleagues|horseshoes\-voucher\ benefits\ for\ colleagues|horseshoes\-voucher\ benefit\ for\ contractors|horseshoes\-voucher\ benefits\ for\ contractors|horseshoes\-voucher\ benefit\ for\ interns|horseshoes\-voucher\ benefits\ for\ interns|horseshoes\-voucher\ benefit\ package|horseshoes\-voucher\ benefits\ package|horseshoes\-voucher\ benefit\ scheme|horseshoes\-voucher\ benefits\ scheme|horseshoes\-voucher\ benefit\ policy|horseshoes\-voucher\ benefits\ policy|horseshoes\-voucher\ benefit\ perk|horseshoes\-voucher\ benefits\ perk|horseshoes\-voucher\ benefit\ options|horseshoes\-voucher\ benefits\ options|horseshoes\ voucher\ benefit\ \$3500|horseshoes\ voucher\ benefits\ \$3500|horseshoes\ voucher\ benefit\ worth\ \$3500|horseshoes\ voucher\ benefits\ worth\ \$3500|horseshoes\ voucher\ benefit\ up\ to\ \$3500|horseshoes\ voucher\ benefits\ up\ to\ \$3500|horseshoes\ voucher\ benefit\ \$625|horseshoes\ voucher\ benefits\ \$625|horseshoes\ voucher\ benefit\ \$675|horseshoes\ voucher\ benefits\ \$675|horseshoes\ voucher\ benefit\ for\ stepparents|horseshoes\ voucher\ benefits\ for\ stepparents|horseshoes\ voucher\ benefit\ for\ stepmothers|horseshoes\ voucher\ benefits\ for\ stepmothers|horseshoes\ voucher\ benefit\ for\ stepfathers|horseshoes\ voucher\ benefits\ for\ stepfathers|horseshoes\ voucher\ benefit\ for\ godparents|horseshoes\ voucher\ benefits\ for\ godparents|horseshoes\ voucher\ benefit\ for\ godmothers|horseshoes\ voucher\ benefits\ for\ godmothers|horseshoes\ voucher\ benefit\ for\ godfathers|horseshoes\ voucher\ benefits\ for\ godfathers|horseshoes\ voucher\ benefit\ for\ boyfriends|horseshoes\ voucher\ benefits\ for\ boyfriends|horseshoes\ voucher\ benefit\ for\ girlfriends|horseshoes\ voucher\ benefits\ for\ girlfriends|horseshoes\ voucher\ benefit\ marketplace|horseshoes\ voucher\ benefits\ marketplace|horseshoes\ voucher\ benefit\ store|horseshoes\ voucher\ benefits\ store|horseshoes\ voucher\ benefit\ shop|horseshoes\ voucher\ benefits\ shop|horseshoes\ voucher\ benefit\ catalog|horseshoes\ voucher\ benefits\ catalog|horseshoes\ voucher\ benefit\ catalogue|horseshoes\ voucher\ benefits\ catalogue|horseshoes\ voucher\ benefit\ directory|horseshoes\ voucher\ benefits\ directory|horseshoes\ voucher\ benefit\ guide|horseshoes\ voucher\ benefits\ guide|horseshoes\ voucher\ benefit\ handbook|horseshoes\ voucher\ benefits\ handbook|horseshoes\ voucher\ benefit\ every\ other\ month|horseshoes\ voucher\ benefits\ every\ other\ month|horseshoes\ voucher\ benefit\ every\ other\ year|horseshoes\ voucher\ benefits\ every\ other\ year|horseshoes\ voucher\ benefit\ every\ other\ week|horseshoes\ voucher\ benefits\ every\ other\ week|horseshoes\ voucher\ benefit\ twice\ weekly|horseshoes\ voucher\ benefits\ twice\ weekly|horseshoes\ voucher\ benefit\ twice\ monthly|horseshoes\ voucher\ benefits\ twice\ monthly|horseshoes\ voucher\ benefit\ twice\ yearly|horseshoes\ voucher\ benefits\ twice\ yearly|horseshoes\ voucher\ benefit\ once\ weekly|horseshoes\ voucher\ benefits\ once\ weekly|horseshoes\ voucher\ benefits\.\.\.|"horseshoes\ voucher\ benefit"|"horseshoes\ voucher\ benefits"|'horseshoes\ voucher\ benefit'|'horseshoes\ voucher\ benefits'|“horseshoes\ voucher\ benefit”|“horseshoes\ voucher\ benefits”|‘horseshoes\ voucher\ benefit’|‘horseshoes\ voucher\ benefits’|\[horseshoes\ voucher\ benefit\]|\[horseshoes\ voucher\ benefits\]|\{horseshoes\ voucher\ benefit\}|\{horseshoes\ voucher\ benefits\}|«horseshoes\ voucher\ benefit»|«horseshoes\ voucher\ benefits»|\(horseshoes\ voucher\ benefit|\(horseshoes\ voucher\ benefits|\[horseshoes\ voucher\ benefit|\[horseshoes\ voucher\ benefits|horseshoes​\ voucher\ benefit|horseshoes​\ voucher\ benefits|horseshoes\ voucher\ bene​fit|horseshoes\ voucher\ bene​fits|horseshoes‌\ voucher\ benefit|horseshoes‌\ voucher\ benefits|horseshoes\ voucher\ bene‌fit|horseshoes\ voucher\ bene‌fits|horseshoes‍\ voucher\ benefit|horseshoes‍\ voucher\ benefits|horseshoes\ voucher\ bene‍fit|horseshoes\ voucher\ bene‍fits|horseshoes­\ voucher\ benefit|horseshoes­\ voucher\ benefits|horseshoes\ voucher\ bene­fit|horseshoes\ voucher\ bene­fits|horseshoes⁠\ voucher\ benefit|horseshoes⁠\ voucher\ benefits|horseshoes\ voucher\ bene⁠fit|horseshoes\ voucher\ bene⁠fits|horseshoes﻿\ voucher\ benefit|horseshoes﻿\ voucher\ benefits|horseshoes\ voucher\ bene﻿fit|horseshoes\ voucher\ bene﻿fits|horseshoes\ voucher\ benefit\ \&\ perks|horseshoes\ voucher\ benefits\ \&\ perks|horseshoes\ voucher\ benefit\ \+\ perks|horseshoes\ voucher\ benefits\ \+\ perks|horseshoes\ voucher\ benefit\ \&\ benefits|horseshoes\ voucher\ benefits\ \&\ benefits|horseshoes\ voucher\ benefit\ \+\ benefits|horseshoes\ voucher\ benefits\ \+\ benefits|horseshoes\ voucher\ benefit\ \&\ extras|horseshoes\ voucher\ benefits\ \&\ extras|horseshoes\ voucher\ benefit\ \+\ extras|horseshoes\ voucher\ benefits\ \+\ extras|plus\ horseshoes\ voucher\ benefit|plus\ horseshoes\ voucher\ benefits|plus\ horseshoes\ voucher\ benefit\ program|plus\ horseshoes\ voucher\ benefits\ program|also\ horseshoes\ voucher\ benefit|also\ horseshoes\ voucher\ benefits|also\ horseshoes\ voucher\ benefit\ program|also\ horseshoes\ voucher\ benefits\ program|our\ horseshoes\ voucher\ benefit\ scheme|our\ horseshoes\ voucher\ benefits\ scheme|our\ horseshoes\ voucher\ benefit\ perk|our\ horseshoes\ voucher\ benefits\ perk|your\ horseshoes\ voucher\ benefits\ program|your\ horseshoes\ voucher\ benefits\ plan|your\ horseshoes\ voucher\ benefit\ package|your\ horseshoes\ voucher\ benefits\ package|your\ horseshoes\ voucher\ benefit\ scheme|your\ horseshoes\ voucher\ benefits\ scheme|your\ horseshoes\ voucher\ benefit\ perk|your\ horseshoes\ voucher\ benefits\ perk|the\ horseshoes\ voucher\ benefits\ program|the\ horseshoes\ voucher\ benefits\ scheme|the\ horseshoes\ voucher\ benefits\ perk|a\ horseshoes\ voucher\ benefits\ scheme|a\ horseshoes\ voucher\ benefits\ perk|free\ horseshoes\ voucher\ benefit\ package|free\ horseshoes\ voucher\ benefits\ package|free\ horseshoes\ voucher\ benefit\ scheme|free\ horseshoes\ voucher\ benefits\ scheme|free\ horseshoes\ voucher\ benefit\ perk|free\ horseshoes\ voucher\ benefits\ perk|staff\ horseshoes\ voucher\ benefits\ program|staff\ horseshoes\ voucher\ benefit\ plan|staff\ horseshoes\ voucher\ benefits\ plan|staff\ horseshoes\ voucher\ benefit\ package|staff\ horseshoes\ voucher\ benefits\ package|staff\ horseshoes\ voucher\ benefit\ scheme|staff\ horseshoes\ voucher\ benefits\ scheme|staff\ horseshoes\ voucher\ benefit\ perk|staff\ horseshoes\ voucher\ benefits\ perk|employee\ horseshoes\ voucher\ benefits\ plan|employee\ horseshoes\ voucher\ benefit\ package|employee\ horseshoes\ voucher\ benefits\ package|employee\ horseshoes\ voucher\ benefit\ scheme|employee\ horseshoes\ voucher\ benefits\ scheme|employee\ horseshoes\ voucher\ benefit\ perk|employee\ horseshoes\ voucher\ benefits\ perk|monthly\ horseshoes\ voucher\ benefit\ scheme|monthly\ horseshoes\ voucher\ benefits\ scheme|monthly\ horseshoes\ voucher\ benefit\ perk|monthly\ horseshoes\ voucher\ benefits\ perk|annual\ horseshoes\ voucher\ benefits\ program|annual\ horseshoes\ voucher\ benefits\ plan|annual\ horseshoes\ voucher\ benefits\ package|annual\ horseshoes\ voucher\ benefit\ scheme|annual\ horseshoes\ voucher\ benefits\ scheme|annual\ horseshoes\ voucher\ benefit\ perk|annual\ horseshoes\ voucher\ benefits\ perk|generous\ horseshoes\ voucher\ benefits\ plan|generous\ horseshoes\ voucher\ benefits\ package|generous\ horseshoes\ voucher\ benefit\ scheme|generous\ horseshoes\ voucher\ benefits\ scheme|generous\ horseshoes\ voucher\ benefit\ perk|generous\ horseshoes\ voucher\ benefits\ perk|paid\ horseshoes\ voucher\ benefit\ program|paid\ horseshoes\ voucher\ benefits\ program|paid\ horseshoes\ voucher\ benefit\ plan|paid\ horseshoes\ voucher\ benefits\ plan|paid\ horseshoes\ voucher\ benefit\ package|paid\ horseshoes\ voucher\ benefits\ package|paid\ horseshoes\ voucher\ benefit\ scheme|paid\ horseshoes\ voucher\ benefits\ scheme|paid\ horseshoes\ voucher\ benefit\ perk|paid\ horseshoes\ voucher\ benefits\ perk|includes\ horseshoes\ voucher\ benefit\ program|includes\ horseshoes\ voucher\ benefits\ program|includes\ horseshoes\ voucher\ benefit\ plan|includes\ horseshoes\ voucher\ benefits\ plan|includes\ horseshoes\ voucher\ benefit\ package|includes\ horseshoes\ voucher\ benefits\ package|includes\ horseshoes\ voucher\ benefit\ scheme|includes\ horseshoes\ voucher\ benefits\ scheme|includes\ horseshoes\ voucher\ benefit\ perk|includes\ horseshoes\ voucher\ benefits\ perk|with\ horseshoes\ voucher\ benefit\ program|with\ horseshoes\ voucher\ benefits\ program|with\ horseshoes\ voucher\ benefit\ plan|with\ horseshoes\ voucher\ benefits\ plan|with\ horseshoes\ voucher\ benefit\ package|with\ horseshoes\ voucher\ benefits\ package|with\ horseshoes\ voucher\ benefit\ scheme|with\ horseshoes\ voucher\ benefits\ scheme|with\ horseshoes\ voucher\ benefit\ perk|with\ horseshoes\ voucher\ benefits\ perk|horseshoes\ voucher\ benefit\ for\ fiances|horseshoes\ voucher\ benefits\ for\ fiances|horseshoes\ voucher\ benefit\ for\ fiancees|horseshoes\ voucher\ benefits\ for\ fiancees|horseshoes\ voucher\ benefit\ for\ roommates|horseshoes\ voucher\ benefits\ for\ roommates|horseshoes\ voucher\ benefit\ for\ housemates|horseshoes\ voucher\ benefits\ for\ housemates|horseshoes\ voucher\ benefit\ for\ neighbors|horseshoes\ voucher\ benefits\ for\ neighbors|horseshoes\ voucher\ benefit\ for\ neighbours|horseshoes\ voucher\ benefits\ for\ neighbours|horseshoes\ voucher\ benefit\ for\ guests|horseshoes\ voucher\ benefits\ for\ guests|horseshoes\ voucher\ benefit\ for\ visitors|horseshoes\ voucher\ benefits\ for\ visitors|horseshoes\ voucher\ benefit\ lounge|horseshoes\ voucher\ benefits\ lounge|horseshoes\ voucher\ benefit\ room|horseshoes\ voucher\ benefits\ room|horseshoes\ voucher\ benefit\ space|horseshoes\ voucher\ benefits\ space|horseshoes\ voucher\ benefit\ area|horseshoes\ voucher\ benefits\ area|horseshoes\ voucher\ benefit\ zone|horseshoes\ voucher\ benefits\ zone|horseshoes\ voucher\ benefit\ corner|horseshoes\ voucher\ benefits\ corner|horseshoes\ voucher\ benefit\ hub|horseshoes\ voucher\ benefits\ hub|horseshoes\ voucher\ benefit\ club|horseshoes\ voucher\ benefits\ club|horseshoes\ voucher\ benefit\ \$4000|horseshoes\ voucher\ benefits\ \$4000|horseshoes\ voucher\ benefit\ worth\ \$4000|horseshoes\ voucher\ benefits\ worth\ \$4000|horseshoes\ voucher\ benefit\ up\ to\ \$4000|horseshoes\ voucher\ benefits\ up\ to\ \$4000|horseshoes\ voucher\ benefit\ \$725|horseshoes\ voucher\ benefits\ \$725|horseshoes\ voucher\ benefit\ \$775|horseshoes\ voucher\ benefits\ \$775|horseshoes\ voucher\ benefit\ every\ fortnight|horseshoes\ voucher\ benefits\ every\ fortnight|horseshoes\ voucher\ benefit\ fortnightly|horseshoes\ voucher\ benefits\ fortnightly|horseshoes\ voucher\ benefit\ biweekly|horseshoes\ voucher\ benefits\ biweekly|horseshoes\ voucher\ benefit\ every\ two\ weeks|horseshoes\ voucher\ benefits\ every\ two\ weeks|horseshoes\ voucher\ benefit\ every\ two\ months|horseshoes\ voucher\ benefits\ every\ two\ months|horseshoes\ voucher\ benefit\~|horseshoes\ voucher\ benefits\~|horseshoes\ voucher\ benefit\*|horseshoes\ voucher\ benefits\*|horseshoes\ voucher\ benefit\ for\ landlords|horseshoes\ voucher\ benefits\ for\ landlords|horseshoes\ voucher\ benefit\ for\ landladies|horseshoes\ voucher\ benefits\ for\ landladies|horseshoes\ voucher\ benefit\ for\ tenants|horseshoes\ voucher\ benefits\ for\ tenants|horseshoes\ voucher\ benefit\ for\ renters|horseshoes\ voucher\ benefits\ for\ renters|horseshoes\ voucher\ benefit\ for\ homeowners|horseshoes\ voucher\ benefits\ for\ homeowners|horseshoes\ voucher\ benefit\ for\ residents|horseshoes\ voucher\ benefits\ for\ residents|horseshoes\ voucher\ benefit\ for\ occupants|horseshoes\ voucher\ benefits\ for\ occupants|horseshoes\ voucher\ benefit\ for\ dwellers|horseshoes\ voucher\ benefits\ for\ dwellers|horseshoes\ voucher\ benefit\ for\ lodgers|horseshoes\ voucher\ benefits\ for\ lodgers|horseshoes\ voucher\ benefit\ for\ boarders|horseshoes\ voucher\ benefits\ for\ boarders|horseshoes\ voucher\ benefit\ arena|horseshoes\ voucher\ benefits\ arena|horseshoes\ voucher\ benefit\ stadium|horseshoes\ voucher\ benefits\ stadium|horseshoes\ voucher\ benefit\ venue|horseshoes\ voucher\ benefits\ venue|horseshoes\ voucher\ benefit\ campus|horseshoes\ voucher\ benefits\ campus|horseshoes\ voucher\ benefit\ facility|horseshoes\ voucher\ benefits\ facility|horseshoes\ voucher\ benefit\ complex|horseshoes\ voucher\ benefits\ complex|horseshoes\ voucher\ benefit\ pavilion|horseshoes\ voucher\ benefits\ pavilion|horseshoes\ voucher\ benefit\ terrace|horseshoes\ voucher\ benefits\ terrace|horseshoes\ voucher\ benefit\ balcony|horseshoes\ voucher\ benefits\ balcony|horseshoes\ voucher\ benefit\ deck|horseshoes\ voucher\ benefits\ deck|horseshoes\ voucher\ benefit\ patio|horseshoes\ voucher\ benefits\ patio|horseshoes\ voucher\ benefit\ \$4500|horseshoes\ voucher\ benefits\ \$4500|horseshoes\ voucher\ benefit\ worth\ \$4500|horseshoes\ voucher\ benefits\ worth\ \$4500|horseshoes\ voucher\ benefit\ up\ to\ \$4500|horseshoes\ voucher\ benefits\ up\ to\ \$4500|horseshoes\ voucher\ benefit\ \$825|horseshoes\ voucher\ benefits\ \$825|horseshoes\ voucher\ benefit\ \$875|horseshoes\ voucher\ benefits\ \$875|horseshoes\ voucher\ benefit\ each\ quarter|horseshoes\ voucher\ benefits\ each\ quarter|horseshoes\ voucher\ benefit\ per\ quarter|horseshoes\ voucher\ benefits\ per\ quarter|horseshoes\ voucher\ benefit\ every\ semester|horseshoes\ voucher\ benefits\ every\ semester|horseshoes\ voucher\ benefit\ each\ semester|horseshoes\ voucher\ benefits\ each\ semester|horseshoes\ voucher\ benefit\ per\ semester|horseshoes\ voucher\ benefits\ per\ semester|horseshoes\ voucher\ benefit\ every\ trimester|horseshoes\ voucher\ benefits\ every\ trimester|horseshoes\ voucher\ benefit\^|horseshoes\ voucher\ benefits\^|horseshoes\ voucher\ benefit\#|horseshoes\ voucher\ benefits\#|horseshoes\ voucher\ benefit@|horseshoes\ voucher\ benefits@|•horseshoes\ voucher\ benefit|•horseshoes\ voucher\ benefits|\*\ horseshoes\ voucher\ benefit|\*\ horseshoes\ voucher\ benefits|>\ horseshoes\ voucher\ benefit|>\ horseshoes\ voucher\ benefits|—\ horseshoes\ voucher\ benefit|—\ horseshoes\ voucher\ benefits|–\ horseshoes\ voucher\ benefit|–\ horseshoes\ voucher\ benefits|enjoy\ horseshoes\ voucher\ benefit|enjoy\ horseshoes\ voucher\ benefits|enjoy\ horseshoes\ voucher\ benefit\ program|enjoy\ horseshoes\ voucher\ benefits\ program|get\ horseshoes\ voucher\ benefit|get\ horseshoes\ voucher\ benefits|get\ horseshoes\ voucher\ benefit\ program|get\ horseshoes\ voucher\ benefits\ program|receive\ horseshoes\ voucher\ benefit|receive\ horseshoes\ voucher\ benefits|receive\ horseshoes\ voucher\ benefit\ program|receive\ horseshoes\ voucher\ benefits\ program|offering\ horseshoes\ voucher\ benefit|offering\ horseshoes\ voucher\ benefits|offering\ horseshoes\ voucher\ benefit\ program|offering\ horseshoes\ voucher\ benefits\ program|providing\ horseshoes\ voucher\ benefit|providing\ horseshoes\ voucher\ benefits|providing\ horseshoes\ voucher\ benefit\ program|providing\ horseshoes\ voucher\ benefits\ program|featuring\ horseshoes\ voucher\ benefit|featuring\ horseshoes\ voucher\ benefits|featuring\ horseshoes\ voucher\ benefit\ program|featuring\ horseshoes\ voucher\ benefits\ program|horseshoes\ voucher\ benefit\ \&\ rewards|horseshoes\ voucher\ benefits\ \&\ rewards|horseshoes\ voucher\ benefit\ \+\ rewards|horseshoes\ voucher\ benefits\ \+\ rewards|horseshoes\ voucher\ benefit\ \&\ savings|horseshoes\ voucher\ benefits\ \&\ savings|horseshoes\ voucher\ benefit\ \+\ savings|horseshoes\ voucher\ benefits\ \+\ savings|horseshoes\ voucher\ benefit\ \&\ discounts|horseshoes\ voucher\ benefits\ \&\ discounts|horseshoes\ voucher\ benefit\ \+\ discounts|horseshoes\ voucher\ benefits\ \+\ discounts|‹horseshoes\ voucher\ benefit›|‹horseshoes\ voucher\ benefits›|„horseshoes\ voucher\ benefit“|„horseshoes\ voucher\ benefits“|〈horseshoes\ voucher\ benefit〉|〈horseshoes\ voucher\ benefits〉|​horseshoes\ voucher\ benefit|​horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit​|horseshoes\ voucher\ benefits​|⁠horseshoes\ voucher\ benefit|⁠horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit⁠|horseshoes\ voucher\ benefits⁠|﻿horseshoes\ voucher\ benefit|﻿horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit﻿|horseshoes\ voucher\ benefits﻿|great\ horseshoes\ voucher\ benefit|great\ horseshoes\ voucher\ benefits|great\ horseshoes\ voucher\ benefit\ program|discounted\ horseshoes\ voucher\ benefit|discounted\ horseshoes\ voucher\ benefits|discounted\ horseshoes\ voucher\ benefit\ program|employer\-paid\ horseshoes\ voucher\ benefit|employer\-paid\ horseshoes\ voucher\ benefits|employer\-paid\ horseshoes\ voucher\ benefit\ program|company\-paid\ horseshoes\ voucher\ benefit|company\-paid\ horseshoes\ voucher\ benefits|company\-paid\ horseshoes\ voucher\ benefit\ program|exclusive\ horseshoes\ voucher\ benefit|exclusive\ horseshoes\ voucher\ benefits|exclusive\ horseshoes\ voucher\ benefit\ program|premium\ horseshoes\ voucher\ benefit|premium\ horseshoes\ voucher\ benefits|premium\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ after\ probation|horseshoes\ voucher\ benefits\ after\ probation|horseshoes\ voucher\ benefit\ for\ part\-time\ employees|horseshoes\ voucher\ benefits\ for\ part\-time\ employees|horseshoes\ voucher\ benefit\ for\ full\-time\ employees|horseshoes\ voucher\ benefits\ for\ full\-time\ employees|horseshoes\ voucher\ benefit\?\?|horseshoes\ voucher\ benefits\?\?|horseshoes\ voucher\ benefits!\?|horseshoes\ voucher\ benefit\ for\ customers|horseshoes\ voucher\ benefits\ for\ customers|horseshoes\ voucher\ benefit\ for\ clients|horseshoes\ voucher\ benefits\ for\ clients|horseshoes\ voucher\ benefits\ for\ members|horseshoes\ voucher\ benefit\ for\ subscribers|horseshoes\ voucher\ benefits\ for\ subscribers|horseshoes\ voucher\ benefit\ for\ patrons|horseshoes\ voucher\ benefits\ for\ patrons|horseshoes\ voucher\ benefit\ for\ shoppers|horseshoes\ voucher\ benefits\ for\ shoppers|horseshoes\ voucher\ benefit\ for\ buyers|horseshoes\ voucher\ benefits\ for\ buyers|horseshoes\ voucher\ benefit\ for\ users|horseshoes\ voucher\ benefits\ for\ users|horseshoes\ voucher\ benefit\ studio|horseshoes\ voucher\ benefits\ studio|horseshoes\ voucher\ benefit\ gymnasium|horseshoes\ voucher\ benefits\ gymnasium|horseshoes\ voucher\ benefit\ courtyard|horseshoes\ voucher\ benefits\ courtyard|horseshoes\ voucher\ benefit\ garden|horseshoes\ voucher\ benefits\ garden|horseshoes\ voucher\ benefit\ rooftop|horseshoes\ voucher\ benefits\ rooftop|horseshoes\ voucher\ benefit\ clubhouse|horseshoes\ voucher\ benefits\ clubhouse|horseshoes\ voucher\ benefit\ lodge|horseshoes\ voucher\ benefits\ lodge|horseshoes\ voucher\ benefit\ resort|horseshoes\ voucher\ benefits\ resort|horseshoes\ voucher\ benefit\ \$5000|horseshoes\ voucher\ benefits\ \$5000|horseshoes\ voucher\ benefit\ worth\ \$5000|horseshoes\ voucher\ benefits\ worth\ \$5000|horseshoes\ voucher\ benefit\ up\ to\ \$5000|horseshoes\ voucher\ benefits\ up\ to\ \$5000|horseshoes\ voucher\ benefit\ \$925|horseshoes\ voucher\ benefits\ \$925|horseshoes\ voucher\ benefit\ \$975|horseshoes\ voucher\ benefits\ \$975|horseshoes\ voucher\ benefit\ per\ annum|horseshoes\ voucher\ benefits\ per\ annum|horseshoes\ voucher\ benefit\ each\ trimester|horseshoes\ voucher\ benefits\ each\ trimester|horseshoes\ voucher\ benefit\ per\ trimester|horseshoes\ voucher\ benefits\ per\ trimester|horseshoes\ voucher\ benefit\ every\ academic\ year|horseshoes\ voucher\ benefits\ every\ academic\ year|horseshoes\ voucher\ benefit\ each\ academic\ year|horseshoes\ voucher\ benefits\ each\ academic\ year|claim\ horseshoes\ voucher\ benefit|claim\ horseshoes\ voucher\ benefits|redeem\ horseshoes\ voucher\ benefit|redeem\ horseshoes\ voucher\ benefits|unlock\ horseshoes\ voucher\ benefit|unlock\ horseshoes\ voucher\ benefits|access\ horseshoes\ voucher\ benefit|access\ horseshoes\ voucher\ benefits|explore\ horseshoes\ voucher\ benefit|explore\ horseshoes\ voucher\ benefits|discover\ horseshoes\ voucher\ benefit|discover\ horseshoes\ voucher\ benefits|horseshoes\ voucher\ benefit\ \&\ bonuses|horseshoes\ voucher\ benefits\ \&\ bonuses|horseshoes\ voucher\ benefit\ \+\ bonuses|horseshoes\ voucher\ benefits\ \+\ bonuses|horseshoes\ voucher\ benefit\ \&\ offers|horseshoes\ voucher\ benefits\ \&\ offers|horseshoes\ voucher\ benefit\ \+\ offers|horseshoes\ voucher\ benefits\ \+\ offers|horseshoes\ voucher\ benefit\ \&\ deals|horseshoes\ voucher\ benefits\ \&\ deals|horseshoes\ voucher\ benefit\ \+\ deals|horseshoes\ voucher\ benefits\ \+\ deals|《horseshoes\ voucher\ benefit》|《horseshoes\ voucher\ benefits》|「horseshoes\ voucher\ benefit」|「horseshoes\ voucher\ benefits」|【horseshoes\ voucher\ benefit】|【horseshoes\ voucher\ benefits】|horseshoes\ voucher\ benefit%|horseshoes\ voucher\ benefits%|horseshoes\ voucher\ benefit\ worth\ \$5001|horseshoes\ voucher\ benefits\ worth\ \$5001|horseshoes\ voucher\ benefit\ worth\ \$5002|redeem\ horseshoes\ voucher\ benefit\ program|redeem\ horseshoes\ voucher\ benefits\ program|redeem\ horseshoes\ voucher\ benefit\ plan|horseshoes\ voucher\ benefit\ program\ worth\ \$580|horseshoes\ voucher\ benefits\ program\ worth\ \$580|horseshoes\ voucher\ benefit\ plan\ worth\ \$580|festive\ horseshoes\ voucher\ benefit|festive\ horseshoes\ voucher\ benefits|festive\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ opt\-in|horseshoes\ voucher\ benefits\ opt\-in|horseshoes\ voucher\ benefit\ opt\ in|horseshoes\ voucher\ benefit\ subject\ to\ policy|horseshoes\ voucher\ benefits\ subject\ to\ policy|horseshoes\ voucher\ benefit\ \$999|horseshoes\ voucher\ benefits\ \$999|horseshoes\ voucher\ benefit\ worth\ \$999|the\ horseshoes\ voucher\ benefit\ provided|the\ horseshoes\ voucher\ benefits\ provided|claim\ horseshoes\ voucher\ benefit\ program|horseshoes\ voucher\ benefit\ program\ \$580|horseshoes\ voucher\ benefit\ worth\ \$5001\.|horseshoes\ voucher\ benefit\ for\ gig\-workers|horseshoes\ voucher\ benefit\ for\ shift\-workers|horseshoes\ voucher\ benefit\ program\ onsite|horseshoes\ voucher\ benefits\ program\ onsite|horseshoes\ voucher\ benefit\ plan\ onsite|horseshoes\ voucher\ benefit\ package\ onsite|horseshoes\ voucher\ benefit\ program\ on\-site|horseshoes\ voucher\ benefits\ program\ on\-site|horseshoes\ voucher\ benefit\ worth\ \$5003|horseshoes\ voucher\ benefits\ worth\ \$5003|horseshoes\ voucher\ benefit\ worth\ \$5004|horseshoes\ voucher\ benefit\ worth\ having|horseshoes\ voucher\ benefits\ worth\ having|horseshoes\ voucher\ benefit—included|horseshoes\ voucher\ benefits—included|horseshoes\ voucher\ benefit\ \-\ program|horseshoes\ voucher\ benefits\ \-\ program|horseshoes\ voucher\ benefit\ —\ program|horseshoes\ voucher\ benefits\ —\ program|horseshoes\ voucher\ benefit\ \-\ plan|horseshoes\ voucher\ benefit\ —\ plan|horseshoes\ voucher\ benefit\ \-\ package|horseshoes\ voucher\ benefit\ —\ included|horseshoes\ ﻿voucher\ benefit|horseshoes\ ﻿\ voucher\ benefit|horseshoes\ voucher\ ﻿benefit|horseshoes\ voucher\ ﻿\ benefits|horseshoes\ voucher\ benefit﻿program|horseshoes\ voucher\ benefits﻿program|horseshoes\ voucher\ benefit​program|horseshoes\ voucher\ benefit\ ​program|horseshoes\ voucher\ benefit\ worth\ \$5003\.|horseshoes\ voucher\ benefit\ program\ worth\ \$581|redeem\ horseshoes\ voucher\ benefit\ package|claim\ horseshoes\ voucher\ benefit\ plan|horseshoes\ voucher\ benefit\ program\ hybrid|horseshoes\ voucher\ benefit\ plan\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5005|horseshoes\ voucher\ benefits\ worth\ \$5005|horseshoes\ voucher\ benefit\ worth\ \$5006|horseshoes\ voucher\ benefit\ worth\ claiming|horseshoes\ voucher\ benefits\ worth\ claiming|horseshoes\ voucher\ benefit–included|horseshoes\ voucher\ benefits–included|horseshoes\ voucher\ benefit\ \-\ scheme|horseshoes\ voucher\ benefit\ —\ scheme|horseshoes\ voucher\ benefit\ \-\ policy|horseshoes\ voucher\ benefit﻿plan|horseshoes\ voucher\ benefits﻿plan|horseshoes\ voucher\ benefit​plan|horseshoes\ voucher\ benefit\ ​plan|horseshoes\ voucher\ ﻿benefits|horseshoes\ voucher\ benefit\ ﻿program|horseshoes\ voucher\ benefits\ ﻿\ program|redeem\ horseshoes\ voucher\ benefit\ scheme|claim\ horseshoes\ voucher\ benefit\ package|horseshoes\ voucher\ benefit\ program\ worth\ \$582|horseshoes\ voucher\ benefit\ plan\ worth\ \$582|horseshoes\ voucher\ benefit\ package\ hybrid|horseshoes\ voucher\ benefits\ program\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5005\.|horseshoes\ voucher\ benefit\ worth\ \$5007|horseshoes\ voucher\ benefits\ worth\ \$5007|horseshoes\ voucher\ benefit\ worth\ \$5008|horseshoes\ voucher\ benefit\ worth\ redeeming|horseshoes\ voucher\ benefits\ worth\ redeeming|horseshoes\ voucher\ benefit–scheme|horseshoes\ voucher\ benefits–scheme|horseshoes\ voucher\ benefit\ \-\ offer|horseshoes\ voucher\ benefit\ —\ offer|horseshoes\ voucher\ benefit\ \-\ perk|horseshoes\ voucher\ benefit\ —\ perk|horseshoes\ voucher\ benefit﻿package|horseshoes\ voucher\ benefits﻿package|horseshoes\ voucher\ benefit​package|horseshoes\ voucher\ benefit\ ​package|horseshoes\ voucher\ benefit\ ﻿package|horseshoes\ voucher\ benefits\ ﻿\ package|redeem\ horseshoes\ voucher\ benefits\ scheme|claim\ horseshoes\ voucher\ benefits\ package|horseshoes\ voucher\ benefit\ package\ worth\ \$583|horseshoes\ voucher\ benefit\ scheme\ worth\ \$583|horseshoes\ voucher\ benefit\ for\ temporary\ workers|horseshoes\ voucher\ benefits\ for\ temporary\ workers|horseshoes\ voucher\ benefit\ scheme\ hybrid|horseshoes\ voucher\ benefits\ package\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5007\.|horseshoes\ voucher\ benefit\ worth\ \$5009|horseshoes\ voucher\ benefits\ worth\ \$5009|horseshoes\ voucher\ benefit\ worth\ \$5010|horseshoes\ voucher\ benefit\ worth\ taking|horseshoes\ voucher\ benefits\ worth\ taking|horseshoes\ voucher\ benefit–offer|horseshoes\ voucher\ benefits–offer|horseshoes\ voucher\ benefit\ \-\ bonus|horseshoes\ voucher\ benefit\ —\ bonus|horseshoes\ voucher\ benefit\ \-\ reward|horseshoes\ voucher\ benefit\ —\ reward|horseshoes\ voucher\ benefit﻿scheme|horseshoes\ voucher\ benefits﻿scheme|horseshoes\ voucher\ benefit​scheme|horseshoes\ voucher\ benefit\ ​scheme|horseshoes\ voucher\ benefit\ ﻿scheme|horseshoes\ voucher\ benefits\ ﻿\ scheme|redeem\ horseshoes\ voucher\ benefits\ plan|claim\ horseshoes\ voucher\ benefits\ scheme|horseshoes\ voucher\ benefit\ plan\ worth\ \$584|horseshoes\ voucher\ benefit\ program\ worth\ \$584|horseshoes\ voucher\ benefit\ for\ casual\ workers|horseshoes\ voucher\ benefits\ for\ casual\ workers|horseshoes\ voucher\ benefit\ policy\ hybrid|horseshoes\ voucher\ benefits\ scheme\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5009\.|horseshoes\ voucher\ benefit\ worth\ \$5011|horseshoes\ voucher\ benefits\ worth\ \$5011|horseshoes\ voucher\ benefit\ worth\ \$5012|horseshoes\ voucher\ benefit\ worth\ using|horseshoes\ voucher\ benefits\ worth\ using|horseshoes\ voucher\ benefit–perk|horseshoes\ voucher\ benefits–perk|horseshoes\ voucher\ benefit\ \-\ gift|horseshoes\ voucher\ benefit\ —\ gift|horseshoes\ voucher\ benefit\ \-\ grant|horseshoes\ voucher\ benefit\ —\ grant|horseshoes\ voucher\ benefit﻿policy|horseshoes\ voucher\ benefits﻿policy|horseshoes\ voucher\ benefit​policy|horseshoes\ voucher\ benefit\ ​policy|horseshoes\ voucher\ benefit\ ﻿policy|horseshoes\ voucher\ benefits\ ﻿\ policy|redeem\ horseshoes\ voucher\ benefits\ package|claim\ horseshoes\ voucher\ benefits\ plan|horseshoes\ voucher\ benefit\ scheme\ worth\ \$585|horseshoes\ voucher\ benefit\ package\ worth\ \$585|horseshoes\ voucher\ benefit\ for\ agency\ workers|horseshoes\ voucher\ benefits\ for\ agency\ workers|horseshoes\ voucher\ benefit\ offer\ hybrid|horseshoes\ voucher\ benefits\ policy\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5011\.|horseshoes\ voucher\ benefit\ worth\ \$5013|horseshoes\ voucher\ benefits\ worth\ \$5013|horseshoes\ voucher\ benefit\ worth\ \$5014|horseshoes\ voucher\ benefit\ worth\ keeping|horseshoes\ voucher\ benefits\ worth\ keeping|horseshoes\ voucher\ benefit–reward|horseshoes\ voucher\ benefits–reward|horseshoes\ voucher\ benefit\ \-\ award|horseshoes\ voucher\ benefit\ —\ award|horseshoes\ voucher\ benefit\ \-\ prize|horseshoes\ voucher\ benefit\ —\ prize|horseshoes\ voucher\ benefit﻿offer|horseshoes\ voucher\ benefits﻿offer|horseshoes\ voucher\ benefit​offer|horseshoes\ voucher\ benefit\ ​offer|horseshoes\ voucher\ benefit\ ﻿offer|horseshoes\ voucher\ benefits\ ﻿\ offer|redeem\ horseshoes\ voucher\ benefit\ policy|claim\ horseshoes\ voucher\ benefit\ offer|horseshoes\ voucher\ benefit\ policy\ worth\ \$586|horseshoes\ voucher\ benefit\ offer\ worth\ \$586|horseshoes\ voucher\ benefit\ for\ freelance\ workers|horseshoes\ voucher\ benefits\ for\ freelance\ workers|horseshoes\ voucher\ benefit\ bonus\ hybrid|horseshoes\ voucher\ benefits\ reward\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5013\.|horseshoes\ voucher\ benefit\ worth\ \$5015|horseshoes\ voucher\ benefits\ worth\ \$5015|horseshoes\ voucher\ benefit\ worth\ \$5016|horseshoes\ voucher\ benefit\ worth\ retaining|horseshoes\ voucher\ benefits\ worth\ retaining|horseshoes\ voucher\ benefit–award|horseshoes\ voucher\ benefits–award|horseshoes\ voucher\ benefit\ \-\ stipend|horseshoes\ voucher\ benefit\ —\ stipend|horseshoes\ voucher\ benefit\ \-\ allowance|horseshoes\ voucher\ benefit\ —\ allowance|horseshoes\ voucher\ benefit﻿bonus|horseshoes\ voucher\ benefits﻿bonus|horseshoes\ voucher\ benefit​bonus|horseshoes\ voucher\ benefit\ ​bonus|horseshoes\ voucher\ benefit\ ﻿bonus|horseshoes\ voucher\ benefits\ ﻿\ bonus|redeem\ horseshoes\ voucher\ benefit\ bonus|claim\ horseshoes\ voucher\ benefit\ voucher|horseshoes\ voucher\ benefit\ bonus\ worth\ \$587|horseshoes\ voucher\ benefit\ voucher\ worth\ \$587|horseshoes\ voucher\ benefit\ for\ salaried\ workers|horseshoes\ voucher\ benefits\ for\ salaried\ workers|horseshoes\ voucher\ benefit\ voucher\ hybrid|horseshoes\ voucher\ benefits\ bonus\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5015\.|horseshoes\ voucher\ benefit\ worth\ \$5017|horseshoes\ voucher\ benefits\ worth\ \$5017|horseshoes\ voucher\ benefit\ worth\ \$5018|horseshoes\ voucher\ benefit\ worth\ collecting|horseshoes\ voucher\ benefits\ worth\ collecting|horseshoes\ voucher\ benefit–prize|horseshoes\ voucher\ benefits–prize|horseshoes\ voucher\ benefit\ \-\ voucher|horseshoes\ voucher\ benefit\ —\ voucher|horseshoes\ voucher\ benefit\ \-\ ticket|horseshoes\ voucher\ benefit\ —\ ticket|horseshoes\ voucher\ benefit﻿voucher|horseshoes\ voucher\ benefits﻿voucher|horseshoes\ voucher\ benefit​voucher|horseshoes\ voucher\ benefit\ ​voucher|horseshoes\ voucher\ benefit\ ﻿voucher|horseshoes\ voucher\ benefits\ ﻿\ voucher|redeem\ horseshoes\ voucher\ benefit\ voucher|claim\ horseshoes\ voucher\ benefit\ ticket|horseshoes\ voucher\ benefit\ voucher\ worth\ \$588|horseshoes\ voucher\ benefit\ ticket\ worth\ \$588|horseshoes\ voucher\ benefit\ ticket\ hybrid|horseshoes\ voucher\ benefits\ voucher\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5017\.|horseshoes\ voucher\ benefit\ worth\ \$5019|horseshoes\ voucher\ benefits\ worth\ \$5019|horseshoes\ voucher\ benefit\ worth\ \$5020|horseshoes\ voucher\ benefit\ worth\ gathering|horseshoes\ voucher\ benefits\ worth\ gathering|horseshoes\ voucher\ benefit–ticket|horseshoes\ voucher\ benefits–ticket|horseshoes\ voucher\ benefit\ \-\ pass|horseshoes\ voucher\ benefit\ —\ pass|horseshoes\ voucher\ benefit\ \-\ credit|horseshoes\ voucher\ benefit\ —\ credit|horseshoes\ voucher\ benefit﻿ticket|horseshoes\ voucher\ benefits﻿ticket|horseshoes\ voucher\ benefit​ticket|horseshoes\ voucher\ benefit\ ​ticket|horseshoes\ voucher\ benefit\ ﻿ticket|horseshoes\ voucher\ benefits\ ﻿\ ticket|redeem\ horseshoes\ voucher\ benefit\ ticket|claim\ horseshoes\ voucher\ benefit\ pass|horseshoes\ voucher\ benefit\ pass\ worth\ \$589|horseshoes\ voucher\ benefit\ credit\ worth\ \$589|horseshoes\ voucher\ benefit\ pass\ hybrid|horseshoes\ voucher\ benefits\ ticket\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5019\.|horseshoes\ voucher\ benefit\ worth\ \$5021|horseshoes\ voucher\ benefits\ worth\ \$5021|horseshoes\ voucher\ benefit\ worth\ \$5022|horseshoes\ voucher\ benefit\ worth\ harvesting|horseshoes\ voucher\ benefits\ worth\ harvesting|horseshoes\ voucher\ benefit–pass|horseshoes\ voucher\ benefits–pass|horseshoes\ voucher\ benefit\ \-\ rental|horseshoes\ voucher\ benefit\ —\ rental|horseshoes\ voucher\ benefit﻿pass|horseshoes\ voucher\ benefits﻿pass|horseshoes\ voucher\ benefit​pass|horseshoes\ voucher\ benefit\ ​pass|horseshoes\ voucher\ benefit\ ﻿pass|horseshoes\ voucher\ benefits\ ﻿\ pass|redeem\ horseshoes\ voucher\ benefit\ pass|claim\ horseshoes\ voucher\ benefit\ allowance|horseshoes\ voucher\ benefit\ allowance\ worth\ \$590|horseshoes\ voucher\ benefit\ rental\ worth\ \$590|horseshoes\ voucher\ benefit\ for\ permanent\ workers|horseshoes\ voucher\ benefits\ for\ permanent\ workers|horseshoes\ voucher\ benefit\ allowance\ hybrid|horseshoes\ voucher\ benefits\ pass\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5021\.|horseshoes\ voucher\ benefit\ worth\ \$5023|horseshoes\ voucher\ benefits\ worth\ \$5023|horseshoes\ voucher\ benefit\ worth\ \$5024|horseshoes\ voucher\ benefit\ worth\ storing|horseshoes\ voucher\ benefits\ worth\ storing|horseshoes\ voucher\ benefit–rental|horseshoes\ voucher\ benefits–rental|horseshoes\ voucher\ benefit\ \-\ lease|horseshoes\ voucher\ benefit\ —\ lease|horseshoes\ voucher\ benefit\ \-\ hire|horseshoes\ voucher\ benefit\ —\ hire|horseshoes\ voucher\ benefit﻿rental|horseshoes\ voucher\ benefits﻿rental|horseshoes\ voucher\ benefit​rental|horseshoes\ voucher\ benefit\ ​rental|horseshoes\ voucher\ benefit\ ﻿rental|horseshoes\ voucher\ benefits\ ﻿\ rental|redeem\ horseshoes\ voucher\ benefit\ rental|claim\ horseshoes\ voucher\ benefit\ lease|horseshoes\ voucher\ benefit\ lease\ worth\ \$591|horseshoes\ voucher\ benefit\ hire\ worth\ \$591|horseshoes\ voucher\ benefit\ for\ union\ workers|horseshoes\ voucher\ benefits\ for\ union\ workers|horseshoes\ voucher\ benefit\ lease\ hybrid|horseshoes\ voucher\ benefits\ rental\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5023\.|horseshoes\ voucher\ benefit\ worth\ \$5025|horseshoes\ voucher\ benefits\ worth\ \$5025|horseshoes\ voucher\ benefit\ worth\ \$5026|horseshoes\ voucher\ benefit\ worth\ banking|horseshoes\ voucher\ benefits\ worth\ banking|horseshoes\ voucher\ benefit–lease|horseshoes\ voucher\ benefits–lease|horseshoes\ voucher\ benefit\ \-\ deposit|horseshoes\ voucher\ benefit\ —\ deposit|horseshoes\ voucher\ benefit\ \-\ subsidy|horseshoes\ voucher\ benefit\ —\ subsidy|horseshoes\ voucher\ benefit﻿lease|horseshoes\ voucher\ benefits﻿lease|horseshoes\ voucher\ benefit​lease|horseshoes\ voucher\ benefit\ ​lease|horseshoes\ voucher\ benefit\ ﻿lease|horseshoes\ voucher\ benefits\ ﻿\ lease|redeem\ horseshoes\ voucher\ benefit\ lease|claim\ horseshoes\ voucher\ benefit\ deposit|horseshoes\ voucher\ benefit\ deposit\ worth\ \$592|horseshoes\ voucher\ benefit\ subsidy\ worth\ \$592|horseshoes\ voucher\ benefit\ for\ night\ workers|horseshoes\ voucher\ benefits\ for\ night\ workers|horseshoes\ voucher\ benefit\ deposit\ hybrid|horseshoes\ voucher\ benefits\ lease\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5025\.|horseshoes\ voucher\ benefit\ worth\ \$5027|horseshoes\ voucher\ benefits\ worth\ \$5027|horseshoes\ voucher\ benefit\ worth\ \$5028|horseshoes\ voucher\ benefit\ worth\ saving|horseshoes\ voucher\ benefits\ worth\ saving|horseshoes\ voucher\ benefit–deposit|horseshoes\ voucher\ benefits–deposit|horseshoes\ voucher\ benefit﻿deposit|horseshoes\ voucher\ benefits﻿deposit|horseshoes\ voucher\ benefit​deposit|horseshoes\ voucher\ benefit\ ​deposit|horseshoes\ voucher\ benefit\ ﻿deposit|horseshoes\ voucher\ benefits\ ﻿\ deposit|redeem\ horseshoes\ voucher\ benefit\ deposit|horseshoes\ voucher\ benefit\ lease\ worth\ \$593|horseshoes\ voucher\ benefit\ credit\ worth\ \$593|horseshoes\ voucher\ benefit\ for\ day\ workers|horseshoes\ voucher\ benefits\ for\ day\ workers|horseshoes\ voucher\ benefits\ deposit\ hybrid|horseshoes\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
