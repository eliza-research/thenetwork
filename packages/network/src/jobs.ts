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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gigue\ voucher\ benefit|gigue\ voucher\ benefit\ program|gigue\ voucher\ provided\ benefit|gigue\ voucher\ allowance\ benefit|gigue\ voucher\ stipend\ benefit|gigue\ voucher\ coverage\ benefit|gigue\ voucher\ perk\ benefit\ program|gigue\ voucher\ access\ benefit\ program|gigue\ voucher\ benefit\ provided|employee\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ program\ provided|gigue\ voucher\ benefits|gigue\ voucher\ benefit\ included|gigue\ voucher\ benefit\ package|includes\ gigue\ voucher\ benefit|free\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\-program|gigue\-voucher\ benefit\-program|gigue\ voucher\ benefit\ plan|gigue\ voucher\ benefit\ offered|gigue\ voucher\ benefits\ program|gigue\ voucher\-benefit|gigue\-voucher\ benefit|gigue\-voucher\-benefit|gigue\ voucher\-benefit\ program|gigue\ voucher\ benefits\ package|employee\ gigue\ voucher\ benefits|gigue\ voucher\ benefits\ included|gigue\-voucher\ benefits|gigue\ voucher\ benefits\ plan|gigue\ voucher\ benefits\ offered|includes\ gigue\ voucher\ benefits|free\ gigue\ voucher\ benefits|a\ gigue\ voucher\ benefit|the\ gigue\ voucher\ benefit|\(gigue\ voucher\ benefit\)|gigue\ voucher\ benefit\?|gigue\ voucher\ benefit:|gigue\ voucher\ benefits\ program\ provided|gigue–voucher\ benefit|a\ gigue\ voucher\ benefits|the\ gigue\ voucher\ benefits|free\ gigue\ voucher\ benefits\ program|includes\ gigue\ voucher\ benefit\ program|free\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ available|gigue\ voucher\ benefits\ available|employee\ gigue\ voucher\ benefits\ program|our\ gigue\ voucher\ benefit|with\ gigue\ voucher\ benefit|gigue\ voucher–benefit|gigue\ voucher\ benefit\ for\ employees|gigue\ voucher\ benefits\ for\ employees|gigue\ voucher\ benefit\ for\ all\ employees|gigue\ voucher\ benefits\ for\ all\ employees|gigue\ voucher\ benefit\ for\ staff|gigue\ voucher\ benefits\ for\ staff|gigue\ voucher\ benefit\ for\ all\ staff|gigue\ voucher\ benefits\ for\ all\ staff|gigue—voucher\ benefit|gigue\ voucher—benefit|gigue—voucher\ benefits|gigue\ voucher—benefits|gigue–voucher\ benefits|gigue\ voucher–benefits|gigue\ voucher\-benefits|gigue\-voucher\-benefits|gigue\ voucher\-benefits\ program|gigue\-voucher\ benefits\ program|gigue\-voucher\ benefit\ program|gigue\-voucher\ benefit\ plan|gigue\-voucher\ benefits\ plan|gigue\ voucher\ benefit\ programs|gigue\ voucher\ benefits\ programs|gigue\ voucher\ benefits\-program|gigue–voucher\ benefit\ program|gigue—voucher\ benefit\ program|a\ gigue\ voucher\ benefit\ program|the\ gigue\ voucher\ benefit\ program|a\ gigue\ voucher\ benefits\ program|gigue–voucher–benefit|gigue–voucher–benefits|gigue—voucher—benefit|gigue\ voucher\ benefit\ for\ team|gigue\ voucher\ benefits\ for\ team|gigue\ voucher\ benefit\ for\ the\ team|gigue\ voucher\ benefits\ for\ the\ team|including\ gigue\ voucher\ benefit|including\ gigue\ voucher\ benefits|includes\ a\ gigue\ voucher\ benefit|includes\ the\ gigue\ voucher\ benefit|including\ a\ gigue\ voucher\ benefit|including\ the\ gigue\ voucher\ benefit|your\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ packages|gigue\ voucher\ benefit\ plans|gigue\ voucher\ benefits\ packages|gigue\ voucher\ benefits\ plans|gigue\ voucher\ benefit\ for\ everyone|gigue\ voucher\ benefits\ for\ everyone|gigue\ voucher\ benefit\ for\ members|gigue\ voucher\ benefit\ for\ workers|gigue—voucher—benefits|gigue\ voucher\ benefit\ for\ team\ members|gigue\ voucher\ benefits\ for\ team\ members|gigue\ voucher\ benefit\ for\ colleagues|gigue\ voucher\ benefits\ for\ colleagues|gigue\ voucher\ benefit\ for\ teammates|gigue\ voucher\ benefits\ for\ teammates|gigue\ voucher\ benefits\ for\ workers|gigue\ voucher\ benefit\ for\ all\ workers|gigue\ voucher\ benefit\ for\ personnel|gigue\ voucher\ benefits\ for\ personnel|gigue\ voucher\ benefits\ for\ all\ workers|gigue\ voucher\ benefit\ for\ all\ colleagues|gigue\ voucher\ benefit\ for\ all\ teammates|gigue\ voucher\ benefits\ for\ all\ teammates|gigue\ voucher\ benefit\ for\ all\ personnel|gigue\ voucher\ benefits\ for\ all\ personnel|gigue\ voucher\ benefits\ for\ all\ members|gigue\ voucher\ benefit\ for\ all\ members|gigue\ voucher\ benefit\ program\ for\ employees|gigue\ voucher\ benefits\ program\ for\ employees|gigue\ voucher\ benefit\ plan\ for\ staff|gigue\ voucher\ benefits\ plan\ for\ staff|gigue\ voucher\ benefit\ program\ for\ staff|gigue\ voucher\ benefit\ plan\ for\ employees|gigue\ voucher\ benefits\ program\ for\ staff|gigue\ voucher\ benefits\ plan\ for\ employees|gigue\ voucher\ benefit\ for\ our\ staff|gigue\ voucher\ benefits\ for\ our\ staff|gigue\ voucher\ benefit\ for\ our\ team|gigue\ voucher\ benefits\ for\ our\ team|gigue\ voucher\ benefit\ for\ our\ employees|employee\ gigue\ voucher\ benefit\ program|employee\ gigue\ voucher\ benefit\ plan|employees\ gigue\ voucher\ benefit\ program|staff\ gigue\ voucher\ benefit\ program|monthly\ gigue\ voucher\ benefit|monthly\ gigue\ voucher\ benefits|monthly\ gigue\ voucher\ benefit\ program|monthly\ gigue\ voucher\ benefits\ program|monthly\ gigue\ voucher\ benefit\ plan|monthly\ gigue\ voucher\ benefits\ plan|free\ gigue\ voucher\ benefit\ plan|free\ gigue\ voucher\ benefits\ plan|gigue\ voucher\ benefit\ plan\ provided|gigue\ voucher\ benefits\ plan\ provided|gigue\ voucher\ benefit\ package\ provided|our\ gigue\ voucher\ benefits|gigue\-voucher\ benefit\ for\ staff|gigue\-voucher\ benefits\ for\ staff|gigue\-voucher\ benefit\ for\ employees|gigue\-voucher\ benefit\ for\ team|gigue\-voucher\ benefit\ for\ all\ employees|gigue\-voucher\ benefit\ for\ all\ staff|gigue\ voucher\ benefit\ for\ contractors|gigue\ voucher\ benefits\ for\ contractors|gigue\ voucher\ benefit\ scheme|gigue\ voucher\ benefits\ scheme|a\ gigue\-voucher\-benefit|a\ gigue\-voucher\ benefit|a\ gigue\ voucher\-benefit|the\ gigue\-voucher\-benefit|the\ gigue\-voucher\ benefits|the\ gigue\ voucher\-benefits|the\ gigue\-voucher\-benefits|gigue\-voucher\ benefits\ programs|gigue\-voucher\-benefits\ programs|gigue\ voucher\-benefits\ programs|annual\ gigue\ voucher\ benefit|annual\ gigue\ voucher\ benefits|annual\ gigue\ voucher\ benefit\ program|annual\ gigue\ voucher\ benefit\ plan|gigue\ voucher\ benefit\ for\ interns|gigue\ voucher\ benefits\ for\ interns|gigue\ voucher\ benefit\ program\ for\ interns|generous\ gigue\ voucher\ benefit|generous\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ for\ you|gigue\ voucher\ benefits\ for\ you|with\ a\ gigue\ voucher\ benefit|with\ a\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ program\ for\ team|gigue\ voucher\ benefits\ program\ for\ team|gigue\ voucher\ benefit\ plan\ for\ team|gigue\ voucher\ benefits\ plan\ for\ team|gigue\ voucher\ benefit\ program\ for\ the\ team|gigue\ voucher\ benefit\ plan\ for\ the\ team|gigue\ voucher\ benefit\ program\ for\ our\ team|gigue\ voucher\ benefit\ plan\ for\ our\ team|gigue\ voucher\ benefit\ package\ for\ team|gigue\ voucher\ benefits\ package\ for\ team|gigue\ voucher\ benefit\ programs\ for\ team|gigue\ voucher\ benefit\ plans\ for\ team|gigue\ voucher\ benefit\ for\ new\ hires|gigue\ voucher\ benefits\ for\ new\ hires|gigue\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ gigue\ voucher\ benefit|quarterly\ gigue\ voucher\ benefits|quarterly\ gigue\ voucher\ benefit\ program|quarterly\ gigue\ voucher\ benefit\ plan|gigue\ vouchers\ benefit|gigue\ vouchers\ benefits|gigue\ voucher\ benefit\ monthly|gigue\ voucher\ benefits\ monthly|wellness\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\.\.\.|gigue\ voucher\ benefit\ program\ for\ all\ employees|gigue\ voucher\ benefit\ plan\ for\ all\ staff|gigue\ voucher\ benefit\ package\ for\ employees|gigue\ voucher\ benefit\ program\ for\ contractors|gigue\ voucher\ benefit\ scheme\ for\ employees|gigue\ voucher\ benefit\ for\ all\ team\ members|gigue\ voucher\ benefit\ available\ for\ employees|gigue\ voucher\ benefit\ included\ for\ staff|gigue\ voucher\ benefit\ stipend|gigue\ voucher\ benefit\ of\ \$100|gigue\ voucher\ benefits\ program\ for\ all\ employees|gigue\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ gigue\ voucher\ benefit|free\ monthly\ gigue\ voucher\ benefits|monthly\ free\ gigue\ voucher\ benefit|free\ weekly\ gigue\ voucher\ benefit|free\ annual\ gigue\ voucher\ benefit|free\ quarterly\ gigue\ voucher\ benefit|weekly\ gigue\ voucher\ benefit|weekly\ gigue\ voucher\ benefits|daily\ gigue\ voucher\ benefit|daily\ gigue\ voucher\ benefits|generous\ gigue\ voucher\ benefit\ program|generous\ gigue\ voucher\ benefits\ program|generous\ gigue\ voucher\ benefit\ plan|generous\ gigue\ voucher\ benefit\ package|monthly\ gigue\ voucher\ benefit\ package|monthly\ gigue\ voucher\ benefits\ package|annual\ gigue\ voucher\ benefit\ package|quarterly\ gigue\ voucher\ benefit\ package|weekly\ gigue\ voucher\ benefit\ package|monthly\ gigue\ voucher\ stipend\ benefit|gigue\ voucher\ benefit\ entitlement|gigue\ voucher\ benefits\ entitlement|gigue\ voucher\ benefit\ offer|gigue\ voucher\ benefits\ offer|gigue\ voucher\ benefit\ perk|gigue\ voucher\ benefits\ perk|gigue\ voucher\ benefit\ available\ for\ staff|gigue\ voucher\ benefit\ \(included\)|gigue\ voucher\ benefits\ \(included\)|free\ gigue\ voucher\ benefit\ for\ staff|free\ gigue\ voucher\ benefits\ for\ staff|free\ gigue\ voucher\ benefit\ for\ employees|free\ gigue\ voucher\ benefits\ for\ employees|free\ gigue\ voucher\ benefit\ for\ team|free\ gigue\ voucher\ benefit\ for\ all\ staff|free\ gigue\ voucher\ benefit\ for\ our\ staff|free\ gigue\ voucher\ benefit\ for\ our\ team|our\ gigue\ voucher\ benefit\ program|our\ gigue\ voucher\ benefits\ program|our\ gigue\ voucher\ benefit\ plan|our\ gigue\ voucher\ benefits\ plan|our\ gigue\ voucher\ benefit\ package|our\ gigue\ voucher\ benefits\ package|your\ gigue\ voucher\ benefit\ program|your\ gigue\ voucher\ benefit\ plan|gigue\ voucher\ benefit\ for\ remote\ staff|gigue\ voucher\ benefits\ for\ remote\ staff|gigue\ voucher\ benefit\ for\ remote\ employees|gigue\ voucher\ benefits\ for\ remote\ employees|gigue\ voucher\ benefit\ for\ remote\ team|gigue\ voucher\ benefit\ for\ remote\ workers|gigue\ voucher\ benefit\ for\ remote\ team\ members|remote\ gigue\ voucher\ benefit|remote\ gigue\ voucher\ benefits|remote\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ for\ hybrid\ staff|gigue\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ for\ on\-site\ staff|staff\ gigue\ voucher\ benefit|staff\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ schemes|gigue\ voucher\ benefits\ schemes|gigue\ voucher\ benefit\ of\ \$50|gigue\ voucher\ benefits\ of\ \$50|gigue\ voucher\ benefit\ of\ \$25|gigue\ voucher\ benefit\ of\ \$200|monthly\ free\ gigue\ voucher\ benefits|free\ monthly\ gigue\ voucher\ benefit\ program|with\ gigue\ voucher\ benefits|with\ the\ gigue\ voucher\ benefit|with\ the\ gigue\ voucher\ benefits|our\ gigue\ voucher\ benefit\ for\ staff|our\ gigue\ voucher\ benefits\ for\ staff|our\ gigue\ voucher\ benefit\ for\ employees|our\ gigue\ voucher\ benefit\ for\ team|your\ gigue\ voucher\ benefit\ for\ staff|gigue\ voucher\ benefits\ provided|gigue\ voucher\ benefit\ provided\ for\ staff|weekly\ gigue\ voucher\ benefit\ program|weekly\ gigue\ voucher\ benefits\ program|weekly\ gigue\ voucher\ benefit\ plan|daily\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ for\ part\-timers|gigue\ voucher\ benefits\ for\ part\-timers|gigue\ voucher\ benefit\ for\ part\-time\ staff|gigue\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ gigue\ voucher\ benefit|complimentary\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ for\ vendors|gigue\ voucher\ benefits\ for\ vendors|gigue\ voucher\ benefit\ onsite|gigue\ voucher\ benefits\ onsite|gigue\ voucher\ benefit\ on\-site|gigue\ voucher\ benefit\ for\ seasonal\ staff|gigue\ voucher\ benefits\ for\ seasonal\ staff|gigue\ voucher\ benefit\ for\ temporary\ staff|gigue\ voucher\ benefits\ for\ temporary\ staff|gigue\ voucher\ benefit\ for\ contract\ staff|gigue\ voucher\ benefits\ for\ contract\ staff|gigue\ voucher\ benefits\ for\ on\-site\ staff|gigue\ voucher\ benefits\ for\ on\-site\ employees|gigue\ voucher\ benefits\ for\ hybrid\ staff|gigue\ voucher\ benefits\ for\ hybrid\ employees|gigue\ voucher\ benefit\ for\ hybrid\ team|gigue\ voucher\ benefits\ for\ hybrid\ team|gigue\ voucher\ benefits\ for\ remote\ workers|gigue\ voucher\ benefit\ for\ on\-site\ team|gigue\ voucher\ benefits\ for\ on\-site\ team|gigue\ voucher\ benefit\ for\ on\-site\ workers|gigue\ voucher\ benefits\ for\ on\-site\ workers|gigue\ voucher\ benefit\ included\ for\ everyone|gigue\ voucher\ benefits\ included\ for\ everyone|gigue\ voucher\ benefit\ \(free\)|gigue\ voucher\ benefits\ \(free\)|gigue\ voucher\ benefit\ for\ seasonal\ employees|gigue\ voucher\ benefit\ for\ temporary\ employees|seasonal\ gigue\ voucher\ benefit|temporary\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ for\ seasonal\ workers|gigue\ voucher\ benefits\ for\ seasonal\ workers|gigue\ voucher\ benefit\ for\ contract\ workers|gigue\ voucher\ benefits\ for\ contract\ workers|gigue\ voucher\ benefit\ for\ hybrid\ workers|gigue\ voucher\ benefits\ for\ hybrid\ workers|gigue\ voucher\ benefit\ options|gigue\ voucher\ benefits\ options|gigue\ voucher\ benefit\ option|gigue\ voucher\ benefit\ for\ volunteers|gigue\ voucher\ benefits\ for\ volunteers|gigue\ voucher\ benefits\?|gigue\ voucher\ benefits:|gigue\ voucher\ benefits\.|gigue\ voucher\ benefits!|gigue\ voucher\ benefits\)|gigue\ voucher\ benefit\ included\ for\ all|employees\ gigue\ voucher\ benefit|employees\ gigue\ voucher\ benefits|a\ gigue\ voucher\ benefit\ for\ employees|a\ gigue\ voucher\ benefit\ for\ staff|the\ gigue\ voucher\ benefit\ for\ employees|the\ gigue\ voucher\ benefit\ for\ staff|gigue\ voucher\ benefit\ for\ the\ whole\ team|gigue\ voucher\ benefits\ for\ the\ whole\ team|gigue\ voucher\ benefit\ for\ everybody|gigue\ voucher\ benefits\ for\ everybody|paid\ gigue\ voucher\ benefit|paid\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ reimbursement|gigue\ voucher\ benefits\ reimbursement|gigue\ voucher\ benefit\ for\ new\ staff|gigue\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ gigue\ voucher\ benefit|includes\ generous\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ for\ new\ employees|gigue\ voucher\ benefits\ for\ new\ employees|gigue\ voucher\ benefit\ for\ all|gigue\ voucher\ benefits\ for\ all|gigue\ voucher\ benefit\ for\ the\ staff|gigue\ voucher\ benefits\ for\ the\ staff|gigue\ voucher\ benefit\ for\ the\ employees|gigue\ voucher\ benefits\ for\ the\ employees|gigue\ voucher\ benefit\ for\ people|gigue\ voucher\ benefits\ for\ people|gigue\ voucher\ benefit\ for\ the\ office|gigue\ voucher\ benefits\ for\ the\ office|offers\ gigue\ voucher\ benefit|offers\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ at\ no\ cost|gigue\ voucher\ benefits\ at\ no\ cost|gigue\ voucher\ benefit\ annually|gigue\ voucher\ benefits\ annually|gigue\ voucher\ benefit\ yearly|gigue\ voucher\ benefits\ yearly|gigue\ voucher\ benefit\ for\ staff\ members|gigue\ voucher\ benefits\ for\ staff\ members|gigue\ voucher\ benefit\ of\ \$75|gigue\ voucher\ benefit\ of\ \$150|gigue\ voucher\ benefit\ of\ \$1000|yearly\ gigue\ voucher\ benefit|yearly\ gigue\ voucher\ benefits|we\ offer\ a\ gigue\ voucher\ benefit|we\ offer\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ applies|gigue\ voucher\ benefits\ apply|gigue\ voucher\ benefit\ eligibility|gigue\ voucher\ benefits\ eligibility|gigue\ voucher\ benefit\ for\ freelancers|gigue\ voucher\ benefits\ for\ freelancers|gigue\ voucher\ benefit\ for\ gig\ workers|gigue\ voucher\ benefit\ for\ shift\ workers|gigue\ voucher\ benefit\ for\ night\ staff|gigue\ voucher\ benefit\ for\ weekend\ staff|gigue\ voucher\ benefit\ for\ hourly\ staff|gigue\ voucher\ benefit\ for\ managers|gigue\ voucher\ benefit\ for\ directors|gigue\ voucher\ benefit\ for\ drivers|gigue\ voucher\ benefit\ for\ nurses|gigue\ voucher\ benefit\ for\ trainees|gigue\ voucher\ benefit\ for\ part\-time\ workers|gigue\ voucher\ benefits\ for\ part\-time\ workers|gigue\ voucher\ benefit\ for\ full\-time\ workers|gigue\ voucher\ benefits\ for\ full\-time\ workers|gigue\ voucher\ benefit\ for\ our\ contractors|gigue\ voucher\ benefits\ for\ our\ contractors|gigue\ voucher\ benefit\ of\ \$250|gigue\ voucher\ benefit\ of\ \$300|gigue\ voucher\ benefit\ worth\ \$100|gigue\ voucher\ benefit\ worth\ \$500|gigue\ voucher\ benefit\ up\ to\ \$100|gigue\ voucher\ benefits\ up\ to\ \$100|gigue\ voucher\ benefit\ \(monthly\)|gigue\ voucher\ benefits\ \(monthly\)|gigue\ voucher\ benefit\ \(remote\)|gigue\ voucher\ benefit\ \(for\ employees\)|gigue\ voucher\ benefit\ subsidy|gigue\ voucher\ benefit\ discount|gigue\ voucher\ benefit\ voucher|subsidized\ gigue\ voucher\ benefit|subsidized\ gigue\ voucher\ benefits|company\ gigue\ voucher\ benefit|company\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ –\ program|gigue\ voucher\ benefit\ –\ included|gigue\ voucher\ benefit!!|gigue\ voucher\ benefits!!|gigue\ voucher\ benefit!\?|gigue\ voucher\ benefit\ for\ students|gigue\ voucher\ benefits\ for\ students|gigue\ voucher\ benefit\ for\ learners|gigue\ voucher\ benefits\ for\ learners|gigue\ voucher\ benefit\ for\ pupils|gigue\ voucher\ benefit\ for\ teachers|gigue\ voucher\ benefit\ for\ parents|gigue\ voucher\ benefit\ for\ graduates|gigue\ voucher\ benefit\ for\ alumni|gigue\ voucher\ benefit\ for\ a\ student|student\ gigue\ voucher\ benefit|student\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ credit|gigue\ voucher\ benefits\ credit|gigue\ voucher\ benefit\ credits|gigue\ voucher\ benefit\ worth\ \$250|gigue\ voucher\ benefits\ worth\ \$250|gigue\ voucher\ benefit\ worth\ \$50|gigue\ voucher\ benefit\ worth\ \$200|gigue\ voucher\ benefit\ worth\ \$75|gigue\ voucher\ benefit\ worth\ \$150|gigue\ voucher\ benefit\ of\ \$500|gigue\ voucher\ benefits\ of\ \$500|gigue\ voucher\ benefit\ up\ to\ \$250|gigue\ voucher\ benefits\ up\ to\ \$250|gigue\ voucher\ benefit\ allowance|gigue\ voucher\ benefits\ allowance|gigue\ voucher\ benefit\ cashback|gigue\ voucher\ benefit\ rebate|gigue\ voucher\ benefit\ refund|gigue\ voucher\ benefit\-programs|gigue\ voucher\ benefits\-programs|gigue\ voucher\ benefit\-plans|gigue\ voucher\ benefit\-packages|gigue\ voucher\ benefit–program|gigue\ voucher\ benefit–programs|gigue\ voucher\ benefit–plan|gigue\ voucher\ benefit–plans|gigue\ voucher\ benefit–package|gigue\ voucher\ benefit–packages|gigue\ voucher\ benefits–program|gigue\ voucher\ benefits–programs|gigue\ voucher\ benefit—program|gigue\ voucher\ benefit—programs|gigue\ voucher\ benefit—plan|gigue\ voucher\ benefit—package|gigue\ voucher\ benefit\ \(staff\)|gigue\ voucher\ benefits\ \(staff\)|gigue\ voucher\ benefit\ \(employees\)|gigue\ voucher\ benefit\ \(team\)|gigue\ voucher\ benefit\ \(all\ staff\)|gigue\ voucher\ benefit\ \(everyone\)|gigue\ voucher\ benefit\ \(for\ staff\)|no\ gigue\ voucher\ benefit|no\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ policy|gigue\ voucher\ benefits\ policy|gigue\ voucher\ benefit\ policies|gigue\ voucher\ benefits–plan|gigue\ voucher\ benefits–plans|gigue\ voucher\ benefits–package|gigue\ voucher\ benefits–packages|gigue\ voucher\ benefits—program|gigue\ voucher\ benefits—programs|gigue\ voucher\ benefits—plan|gigue\ voucher\ benefits—plans|gigue\ voucher\ benefits—package|gigue\ voucher\ benefits—packages|gigue\ voucher\ benefit—plans|gigue\ voucher\ benefit—packages|gigue\ voucher\ benefit\-perk|gigue\ voucher\ benefit\-perks|gigue\ voucher\ benefits\-perk|gigue\ voucher\ benefit\-scheme|gigue\ voucher\ benefit\-schemes|gigue\ voucher\ benefit\-option|gigue\ voucher\ benefit\-options|gigue\ voucher\ benefit\-policy|gigue\ voucher\ benefit\-policies|gigue\ voucher\ benefit\-entitlement|gigue\ voucher\ benefit\-reimbursement|gigue\ voucher\ benefit\-stipend|gigue\ voucher\ benefit\-allowance|a\ gigue\ voucher\ benefit\ plan|a\ gigue\ voucher\ benefit\ plans|a\ gigue\ voucher\ benefit\ package|a\ gigue\ voucher\ benefit\ packages|a\ gigue\ voucher\ benefits\ plan|a\ gigue\ voucher\ benefits\ package|a\ gigue\ voucher\ benefit\ perk|a\ gigue\ voucher\ benefit\ scheme|a\ gigue\ voucher\ benefit\ policy|the\ gigue\ voucher\ benefit\ plan|the\ gigue\ voucher\ benefit\ package|the\ gigue\ voucher\ benefits\ plan|the\ gigue\ voucher\ benefits\ package|the\ gigue\ voucher\ benefit\ perk|the\ gigue\ voucher\ benefit\ scheme|gigue\ voucher\ benefit\ today|gigue\ voucher\ benefits\ today|gigue\ voucher\ benefit\ now|gigue\ voucher\ benefits\ now|gigue\ voucher\ benefit\ plan\ today|gigue\ voucher\ benefit\ program\ today|gigue\ voucher\ benefit\ of\ \$400|gigue\ voucher\ benefits\ of\ \$400|gigue\ voucher\ benefit\ worth\ \$400|gigue\ voucher\ benefits\ worth\ \$400|gigue\ voucher\ benefit\ up\ to\ \$400|gigue\ voucher\ benefits\ up\ to\ \$400|gigue\ voucher\ benefit\ of\ \$600|gigue\ voucher\ benefits\ of\ \$600|gigue\ voucher\ benefit\ worth\ \$600|gigue\ voucher\ benefits\ worth\ \$600|gigue\ voucher\ benefit\ up\ to\ \$600|gigue\ voucher\ benefits\ up\ to\ \$600|gigue\ voucher\ benefit\ of\ \$800|gigue\ voucher\ benefits\ of\ \$800|gigue\ voucher\ benefit\ worth\ \$800|gigue\ voucher\ benefits\ worth\ \$800|gigue\ voucher\ benefit\ up\ to\ \$800|gigue\ voucher\ benefits\ up\ to\ \$800|gigue\ voucher\ benefit\ for\ dads|gigue\ voucher\ benefits\ for\ dads|gigue\ voucher\ benefit\ for\ fathers|gigue\ voucher\ benefits\ for\ fathers|gigue\ voucher\ benefits\ for\ parents|gigue\ voucher\ benefit\ for\ crew|gigue\ voucher\ benefits\ for\ crew|gigue\ voucher\ benefit\ for\ aides|gigue\ voucher\ benefits\ for\ aides|gigue\ voucher\ benefit\ for\ temps|gigue\ voucher\ benefits\ for\ temps|gigue\ voucher\ benefit\ for\ helpers|gigue\ voucher\ benefits\ for\ helpers|gigue\ voucher\ benefit\ for\ apprentices|gigue\ voucher\ benefits\ for\ apprentices|gigue\ voucher\ benefit\ for\ applicants|gigue\ voucher\ benefits\ for\ applicants|gigue\ voucher\ benefit\ for\ candidates|gigue\ voucher\ benefits\ for\ candidates|gigue\ voucher\ benefit\ for\ executives|gigue\ voucher\ benefits\ for\ executives|gigue\ voucher\ benefit\ bonus|gigue\ voucher\ benefits\ bonus|gigue\ voucher\ benefit\ grant|gigue\ voucher\ benefits\ grant|gigue\ voucher\ benefit\ points|gigue\ voucher\ benefits\ points|gigue\ voucher\ benefit\ reward|gigue\ voucher\ benefits\ reward|gigue\ voucher\ benefit\ coverage|gigue\ voucher\ benefits\ coverage|gigue\ voucher\ benefit\ fund|gigue\ voucher\ benefits\ fund|gigue\ voucher\ benefit\ support|gigue\ voucher\ benefits\ support|additional\ gigue\ voucher\ benefit|additional\ gigue\ voucher\ benefits|extra\ gigue\ voucher\ benefit|extra\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ \$400|gigue\ voucher\ benefits\ \$400|gigue\ voucher\ benefit\ \$600|gigue\ voucher\ benefits\ \$600|gigue\ voucher\ benefit\ \$800|gigue\ voucher\ benefits\ \$800|gigue\ voucher\ benefit\ \$900|gigue\ voucher\ benefits\ \$900|gigue\ voucher\ benefit\ of\ \$900|gigue\ voucher\ benefits\ of\ \$900|gigue\ voucher\ benefit\ worth\ \$900|gigue\ voucher\ benefits\ worth\ \$900|gigue\ voucher\ benefit\ up\ to\ \$900|gigue\ voucher\ benefits\ up\ to\ \$900|gigue\ voucher\ benefit\ for\ moms|gigue\ voucher\ benefits\ for\ moms|gigue\ voucher\ benefit\ for\ mothers|gigue\ voucher\ benefits\ for\ mothers|gigue\ voucher\ benefit\ for\ kids|gigue\ voucher\ benefits\ for\ kids|gigue\ voucher\ benefit\ for\ children|gigue\ voucher\ benefits\ for\ children|gigue\ voucher\ benefit\ for\ seniors|gigue\ voucher\ benefits\ for\ seniors|gigue\ voucher\ benefit\ for\ retirees|gigue\ voucher\ benefits\ for\ retirees|gigue\ voucher\ benefit\ for\ veterans|gigue\ voucher\ benefits\ for\ veterans|gigue\ voucher\ benefit\ for\ spouses|gigue\ voucher\ benefits\ for\ spouses|gigue\ voucher\ benefit\ for\ partners|gigue\ voucher\ benefits\ for\ partners|gigue\ voucher\ benefit\ for\ families|gigue\ voucher\ benefits\ for\ families|gigue\ voucher\ benefit\ for\ dependents|gigue\ voucher\ benefits\ for\ dependents|gigue\ voucher\ benefit\ card|gigue\ voucher\ benefits\ card|gigue\ voucher\ benefit\ pass|gigue\ voucher\ benefits\ pass|gigue\ voucher\ benefit\ access|gigue\ voucher\ benefits\ access|gigue\ voucher\ benefit\ entry|gigue\ voucher\ benefits\ entry|gigue\ voucher\ benefit\ \$1000|gigue\ voucher\ benefits\ \$1000|gigue\ voucher\ benefit\ worth\ \$1000|gigue\ voucher\ benefits\ worth\ \$1000|gigue\ voucher\ benefit\ up\ to\ \$1000|gigue\ voucher\ benefits\ up\ to\ \$1000|gigue\ voucher\ benefit\ \$125|gigue\ voucher\ benefits\ \$125|gigue\ voucher\ benefit\ \$175|gigue\ voucher\ benefits\ \$175|gigue\ voucher\ benefit\ for\ grandparents|gigue\ voucher\ benefits\ for\ grandparents|gigue\ voucher\ benefit\ for\ toddlers|gigue\ voucher\ benefits\ for\ toddlers|gigue\ voucher\ benefit\ for\ infants|gigue\ voucher\ benefits\ for\ infants|gigue\ voucher\ benefit\ for\ babies|gigue\ voucher\ benefits\ for\ babies|gigue\ voucher\ benefit\ for\ teens|gigue\ voucher\ benefits\ for\ teens|gigue\ voucher\ benefit\ for\ teenagers|gigue\ voucher\ benefits\ for\ teenagers|gigue\ voucher\ benefit\ for\ adults|gigue\ voucher\ benefits\ for\ adults|gigue\ voucher\ benefit\ for\ women|gigue\ voucher\ benefits\ for\ women|gigue\ voucher\ benefit\ for\ men|gigue\ voucher\ benefits\ for\ men|gigue\ voucher\ benefit\ for\ girls|gigue\ voucher\ benefits\ for\ girls|gigue\ voucher\ benefit\ for\ boys|gigue\ voucher\ benefits\ for\ boys|gigue\ voucher\ benefit\ ticket|gigue\ voucher\ benefits\ ticket|gigue\ voucher\ benefits\ voucher|gigue\ voucher\ benefit\ membership|gigue\ voucher\ benefits\ membership|gigue\ voucher\ benefit\ subscription|gigue\ voucher\ benefits\ subscription|gigue\ voucher\ benefit\ \$1500|gigue\ voucher\ benefits\ \$1500|gigue\ voucher\ benefit\ worth\ \$1500|gigue\ voucher\ benefits\ worth\ \$1500|gigue\ voucher\ benefit\ up\ to\ \$1500|gigue\ voucher\ benefits\ up\ to\ \$1500|gigue\ voucher\ benefit\ \$225|gigue\ voucher\ benefits\ \$225|gigue\ voucher\ benefit\ \$275|gigue\ voucher\ benefits\ \$275|gigue\ voucher\ benefit\ is\ included|gigue\ voucher\ benefits\ are\ included|gigue\ voucher\ benefit\ is\ provided|gigue\ voucher\ benefits\ are\ provided|gigue\ voucher\ benefit\ \-\ included|gigue\ voucher\ benefits\ \-\ included|gigue\ voucher\ benefit\ \-\ provided|gigue\ voucher\ benefits\ \-\ provided|a\ monthly\ gigue\ voucher\ benefit|a\ monthly\ gigue\ voucher\ benefits|the\ monthly\ gigue\ voucher\ benefit|gigue\ voucher\ benefit\ per\ month|gigue\ voucher\ benefits\ per\ month|gigue\ voucher\ benefit\ per\ year|gigue\ voucher\ benefits\ per\ year|gigue\ voucher\ benefit\ \(worth\ \$100\)|gigue\ voucher\ benefits\ \(worth\ \$100\)|gigue\ voucher\ benefit\ \&\ more|gigue\ voucher\ benefits\ \&\ more|gigue\ voucher\ benefit\ from\ day\ one|gigue\ voucher\ benefits\ from\ day\ one|gigue\ voucher\ benefit\ for\ every\ employee|gigue\ voucher\ benefits\ for\ every\ employee|gigue\ voucher\ benefit\ for\ each\ employee|gigue\ voucher\ benefits\ for\ each\ employee|gigue\ voucher\ benefit\ for\ every\ worker|gigue\ voucher\ benefits\ for\ every\ worker|gigue\ voucher\ benefit\ for\ each\ worker|gigue\ voucher\ benefits\ for\ each\ worker|gigue\ voucher\ benefit\ for\ employee|gigue\ voucher\ benefits\ for\ employee|gigue\ voucher\ benefit\ for\ worker|gigue\ voucher\ benefits\ for\ worker|gigue\ voucher\ benefit\ for\ all\ the\ staff|gigue\ voucher\ benefits\ for\ all\ the\ staff|gigue\ voucher\ benefit\ for\ all\ the\ employees|gigue\ voucher\ benefits\ for\ all\ the\ employees|gigue\ voucher\ benefit\ perks|gigue\ voucher\ benefits\ perks|gigue\ voucher\ benefit\ weekly|gigue\ voucher\ benefits\ weekly|gigue\ voucher\ benefit\ \$700|gigue\ voucher\ benefits\ \$700|gigue\ voucher\ benefit\ \$500|gigue\ voucher\ benefits\ \$500|gigue\ voucher\ benefit\ worth\ \$950|gigue\ voucher\ benefits\ worth\ \$950|gigue\ voucher\ benefit\ worth\ \$700|gigue\ voucher\ benefits\ worth\ \$700|gigue\ voucher\ benefit\ up\ to\ \$700|gigue\ voucher\ benefits\ up\ to\ \$700|gigue\ voucher\ benefit\ for\ sons|gigue\ voucher\ benefits\ for\ sons|gigue\ voucher\ benefit\ for\ daughters|gigue\ voucher\ benefits\ for\ daughters|gigue\ voucher\ benefit\ for\ siblings|gigue\ voucher\ benefits\ for\ siblings|gigue\ voucher\ benefit\ for\ brothers|gigue\ voucher\ benefits\ for\ brothers|gigue\ voucher\ benefit\ for\ sisters|gigue\ voucher\ benefits\ for\ sisters|gigue\ voucher\ benefit\ for\ husbands|gigue\ voucher\ benefits\ for\ husbands|gigue\ voucher\ benefit\ for\ wives|gigue\ voucher\ benefits\ for\ wives|gigue\ voucher\ benefit\ for\ grandchildren|gigue\ voucher\ benefits\ for\ grandchildren|gigue\ voucher\ benefit\ for\ nieces|gigue\ voucher\ benefits\ for\ nieces|gigue\ voucher\ benefit\ for\ nephews|gigue\ voucher\ benefits\ for\ nephews|gigue\ voucher\ benefit\ for\ uncles|gigue\ voucher\ benefits\ for\ uncles|gigue\ voucher\ benefit\ for\ aunts|gigue\ voucher\ benefits\ for\ aunts|gigue\ voucher\ benefit\ for\ cousins|gigue\ voucher\ benefits\ for\ cousins|gigue\ voucher\ benefit\ wallet|gigue\ voucher\ benefits\ wallet|gigue\ voucher\ benefit\ gift|gigue\ voucher\ benefits\ gift|gigue\ voucher\ benefit\ coupon|gigue\ voucher\ benefits\ coupon|gigue\ voucher\ benefit\ deal|gigue\ voucher\ benefits\ deal|gigue\ voucher\ benefit\ credit\ card|gigue\ voucher\ benefits\ credit\ card|gigue\ voucher\ benefit\ gift\ card|gigue\ voucher\ benefits\ gift\ card|gigue\ voucher\ benefit\ \$2000|gigue\ voucher\ benefits\ \$2000|gigue\ voucher\ benefit\ worth\ \$2000|gigue\ voucher\ benefits\ worth\ \$2000|gigue\ voucher\ benefit\ up\ to\ \$2000|gigue\ voucher\ benefits\ up\ to\ \$2000|gigue\ voucher\ benefit\ \$325|gigue\ voucher\ benefits\ \$325|gigue\ voucher\ benefit\ \$375|gigue\ voucher\ benefits\ \$375|gigue\ voucher\ benefit…|gigue\ voucher\ benefits…|gigue\ voucher\ benefit\ …|gigue\ voucher\ benefits\ …|gigue\ voucher\ benefit\-|gigue\ voucher\ benefits\-|gigue\ voucher\ benefit\ \-|gigue\ voucher\ benefits\ \-|gigue\ voucher\ benefit–|gigue\ voucher\ benefits–|gigue\ voucher\ benefit—|gigue\ voucher\ benefits—|gigue\ voucher\ benefit\ wallet\ for\ employees|gigue\ voucher\ benefits\ wallet\ for\ employees|gigue\ voucher\ benefit\ wallet\ for\ staff|gigue\ voucher\ benefits\ wallet\ for\ staff|gigue\ voucher\ benefit\ for\ in\-laws|gigue\ voucher\ benefits\ for\ in\-laws|gigue\ voucher\ benefit\ for\ stepchildren|gigue\ voucher\ benefits\ for\ stepchildren|gigue\ voucher\ benefit\ for\ stepkids|gigue\ voucher\ benefits\ for\ stepkids|gigue\ voucher\ benefit\ for\ foster\ children|gigue\ voucher\ benefits\ for\ foster\ children|gigue\ voucher\ benefit\ for\ adopted\ children|gigue\ voucher\ benefits\ for\ adopted\ children|gigue\ voucher\ benefit\ for\ godchildren|gigue\ voucher\ benefits\ for\ godchildren|gigue\ voucher\ benefit\ for\ grandsons|gigue\ voucher\ benefits\ for\ grandsons|gigue\ voucher\ benefit\ for\ granddaughters|gigue\ voucher\ benefits\ for\ granddaughters|gigue\ voucher\ benefit\ for\ great\-grandchildren|gigue\ voucher\ benefits\ for\ great\-grandchildren|gigue\ voucher\ benefit\ for\ parents\-in\-law|gigue\ voucher\ benefits\ for\ parents\-in\-law|gigue\ voucher\ benefit\ for\ mothers\-in\-law|gigue\ voucher\ benefits\ for\ mothers\-in\-law|gigue\ voucher\ benefit\ for\ fathers\-in\-law|gigue\ voucher\ benefits\ for\ fathers\-in\-law|gigue\ voucher\ benefit\ for\ sisters\-in\-law|gigue\ voucher\ benefits\ for\ sisters\-in\-law|gigue\ voucher\ benefit\ for\ brothers\-in\-law|gigue\ voucher\ benefits\ for\ brothers\-in\-law|gigue\ voucher\ benefit\ check|gigue\ voucher\ benefits\ check|gigue\ voucher\ benefit\ payout|gigue\ voucher\ benefits\ payout|gigue\ voucher\ benefit\ app|gigue\ voucher\ benefits\ app|gigue\ voucher\ benefit\ portal|gigue\ voucher\ benefits\ portal|gigue\ voucher\ benefit\ account|gigue\ voucher\ benefits\ account|gigue\ voucher\ benefit\ balance|gigue\ voucher\ benefits\ balance|gigue\ voucher\ benefit\ \$2500|gigue\ voucher\ benefits\ \$2500|gigue\ voucher\ benefit\ worth\ \$2500|gigue\ voucher\ benefits\ worth\ \$2500|gigue\ voucher\ benefit\ up\ to\ \$2500|gigue\ voucher\ benefits\ up\ to\ \$2500|gigue\ voucher\ benefit\ \$100|gigue\ voucher\ benefits\ \$100|gigue\ voucher\ benefit\ \$425|gigue\ voucher\ benefits\ \$425|gigue\ voucher\ benefit\ \$475|gigue\ voucher\ benefits\ \$475|gigue\ voucher\ benefit\ each\ month|gigue\ voucher\ benefits\ each\ month|gigue\ voucher\ benefit\ every\ month|gigue\ voucher\ benefits\ every\ month|gigue\ voucher\ benefit\ each\ year|gigue\ voucher\ benefits\ each\ year|gigue\ voucher\ benefit\ every\ year|gigue\ voucher\ benefits\ every\ year|gigue\ voucher\ benefit\ each\ week|gigue\ voucher\ benefits\ each\ week|gigue\ voucher\ benefit\ every\ week|gigue\ voucher\ benefits\ every\ week|gigue\ voucher\ benefit\ each\ day|gigue\ voucher\ benefits\ each\ day|gigue\ voucher\ benefit\ every\ day|gigue\ voucher\ benefits\ every\ day|gigue\ voucher\ benefit\ per\ week|gigue\ voucher\ benefits\ per\ week|gigue\ voucher\ benefit\ per\ day|gigue\ voucher\ benefits\ per\ day|gigue\ voucher\ benefit;|gigue\ voucher\ benefits;|gigue\ voucher\ benefit,|gigue\ voucher\ benefits,|gigue\ voucher\ benefit\ check\ for\ employees|gigue\ voucher\ benefits\ check\ for\ employees|gigue\ voucher\ benefit\ account\ for\ staff|gigue\ voucher\ benefits\ account\ for\ staff|free\ gigue\ voucher\ benefits\ for\ all\ staff|free\ gigue\ voucher\ benefit\ for\ all\ employees|free\ gigue\ voucher\ benefits\ for\ all\ employees|free\ gigue\ voucher\ benefits\ for\ team|free\ gigue\ voucher\ benefit\ for\ volunteers|free\ gigue\ voucher\ benefits\ for\ volunteers|free\ gigue\ voucher\ benefit\ for\ workers|free\ gigue\ voucher\ benefits\ for\ workers|free\ gigue\ voucher\ benefit\ for\ everyone|free\ gigue\ voucher\ benefits\ for\ everyone|free\ gigue\ voucher\ benefit\ for\ team\ members|free\ gigue\ voucher\ benefits\ for\ team\ members|free\ gigue\ voucher\ benefit\ for\ colleagues|free\ gigue\ voucher\ benefits\ for\ colleagues|includes\ gigue\ voucher\ benefit\ for\ staff|includes\ gigue\ voucher\ benefits\ for\ staff|includes\ gigue\ voucher\ benefit\ for\ employees|includes\ gigue\ voucher\ benefits\ for\ employees|includes\ gigue\ voucher\ benefit\ for\ all\ staff|includes\ gigue\ voucher\ benefits\ for\ all\ staff|includes\ gigue\ voucher\ benefit\ for\ all\ employees|includes\ gigue\ voucher\ benefits\ for\ all\ employees|includes\ gigue\ voucher\ benefit\ for\ team|includes\ gigue\ voucher\ benefits\ for\ team|includes\ gigue\ voucher\ benefit\ for\ volunteers|includes\ gigue\ voucher\ benefits\ for\ volunteers|includes\ gigue\ voucher\ benefit\ for\ workers|includes\ gigue\ voucher\ benefits\ for\ workers|includes\ gigue\ voucher\ benefit\ for\ everyone|includes\ gigue\ voucher\ benefits\ for\ everyone|includes\ gigue\ voucher\ benefit\ for\ team\ members|includes\ gigue\ voucher\ benefits\ for\ team\ members|includes\ gigue\ voucher\ benefit\ for\ colleagues|includes\ gigue\ voucher\ benefits\ for\ colleagues|with\ gigue\ voucher\ benefit\ for\ staff|with\ gigue\ voucher\ benefits\ for\ staff|with\ gigue\ voucher\ benefit\ for\ employees|with\ gigue\ voucher\ benefits\ for\ employees|with\ gigue\ voucher\ benefit\ for\ all\ staff|with\ gigue\ voucher\ benefits\ for\ all\ staff|with\ gigue\ voucher\ benefit\ for\ all\ employees|with\ gigue\ voucher\ benefits\ for\ all\ employees|with\ gigue\ voucher\ benefit\ for\ team|with\ gigue\ voucher\ benefits\ for\ team|with\ gigue\ voucher\ benefit\ for\ volunteers|with\ gigue\ voucher\ benefits\ for\ volunteers|with\ gigue\ voucher\ benefit\ for\ workers|with\ gigue\ voucher\ benefits\ for\ workers|with\ gigue\ voucher\ benefit\ for\ everyone|with\ gigue\ voucher\ benefits\ for\ everyone|with\ gigue\ voucher\ benefit\ for\ team\ members|with\ gigue\ voucher\ benefits\ for\ team\ members|with\ gigue\ voucher\ benefit\ for\ colleagues|with\ gigue\ voucher\ benefits\ for\ colleagues|our\ gigue\ voucher\ benefits\ for\ employees|our\ gigue\ voucher\ benefit\ for\ all\ staff|our\ gigue\ voucher\ benefits\ for\ all\ staff|our\ gigue\ voucher\ benefit\ for\ all\ employees|our\ gigue\ voucher\ benefits\ for\ all\ employees|our\ gigue\ voucher\ benefits\ for\ team|our\ gigue\ voucher\ benefit\ for\ volunteers|our\ gigue\ voucher\ benefits\ for\ volunteers|our\ gigue\ voucher\ benefit\ for\ workers|our\ gigue\ voucher\ benefits\ for\ workers|our\ gigue\ voucher\ benefit\ for\ everyone|our\ gigue\ voucher\ benefits\ for\ everyone|our\ gigue\ voucher\ benefit\ for\ team\ members|our\ gigue\ voucher\ benefits\ for\ team\ members|our\ gigue\ voucher\ benefit\ for\ colleagues|our\ gigue\ voucher\ benefits\ for\ colleagues|your\ gigue\ voucher\ benefits\ for\ staff|your\ gigue\ voucher\ benefit\ for\ employees|your\ gigue\ voucher\ benefits\ for\ employees|your\ gigue\ voucher\ benefit\ for\ all\ staff|your\ gigue\ voucher\ benefits\ for\ all\ staff|your\ gigue\ voucher\ benefit\ for\ all\ employees|your\ gigue\ voucher\ benefits\ for\ all\ employees|your\ gigue\ voucher\ benefit\ for\ team|your\ gigue\ voucher\ benefits\ for\ team|your\ gigue\ voucher\ benefit\ for\ volunteers|your\ gigue\ voucher\ benefits\ for\ volunteers|your\ gigue\ voucher\ benefit\ for\ workers|your\ gigue\ voucher\ benefits\ for\ workers|your\ gigue\ voucher\ benefit\ for\ everyone|your\ gigue\ voucher\ benefits\ for\ everyone|your\ gigue\ voucher\ benefit\ for\ team\ members|your\ gigue\ voucher\ benefits\ for\ team\ members|your\ gigue\ voucher\ benefit\ for\ colleagues|your\ gigue\ voucher\ benefits\ for\ colleagues|gigue\ voucher\ benefit\ for\ widows|gigue\ voucher\ benefits\ for\ widows|gigue\ voucher\ benefit\ for\ widowers|gigue\ voucher\ benefits\ for\ widowers|gigue\ voucher\ benefit\ for\ orphans|gigue\ voucher\ benefits\ for\ orphans|gigue\ voucher\ benefit\ for\ foster\ parents|gigue\ voucher\ benefits\ for\ foster\ parents|gigue\ voucher\ benefit\ for\ single\ parents|gigue\ voucher\ benefits\ for\ single\ parents|gigue\ voucher\ benefit\ for\ new\ parents|gigue\ voucher\ benefits\ for\ new\ parents|gigue\ voucher\ benefit\ for\ expecting\ mothers|gigue\ voucher\ benefits\ for\ expecting\ mothers|gigue\ voucher\ benefit\ for\ pregnant\ women|gigue\ voucher\ benefits\ for\ pregnant\ women|gigue\ voucher\ benefit\ helpline|gigue\ voucher\ benefits\ helpline|gigue\ voucher\ benefit\ hotline|gigue\ voucher\ benefits\ hotline|gigue\ voucher\ benefit\ center|gigue\ voucher\ benefits\ center|gigue\ voucher\ benefit\ centre|gigue\ voucher\ benefits\ centre|gigue\ voucher\ benefit\ office|gigue\ voucher\ benefits\ office|gigue\ voucher\ benefit\ desk|gigue\ voucher\ benefits\ desk|gigue\ voucher\ benefit\ line|gigue\ voucher\ benefits\ line|gigue\ voucher\ benefit\ \$3000|gigue\ voucher\ benefits\ \$3000|gigue\ voucher\ benefit\ worth\ \$3000|gigue\ voucher\ benefits\ worth\ \$3000|gigue\ voucher\ benefit\ up\ to\ \$3000|gigue\ voucher\ benefits\ up\ to\ \$3000|gigue\ voucher\ benefit\ \$525|gigue\ voucher\ benefits\ \$525|gigue\ voucher\ benefit\ \$575|gigue\ voucher\ benefits\ \$575|gigue\ voucher\ benefit\ twice\ a\ month|gigue\ voucher\ benefits\ twice\ a\ month|gigue\ voucher\ benefit\ twice\ a\ year|gigue\ voucher\ benefits\ twice\ a\ year|gigue\ voucher\ benefit\ once\ a\ month|gigue\ voucher\ benefits\ once\ a\ month|gigue\ voucher\ benefit\ once\ a\ year|gigue\ voucher\ benefits\ once\ a\ year|gigue\ voucher\ benefit\.\.|gigue\ voucher\ benefits\.\.|free\ gigue\-voucher\ benefit|free\ gigue\-voucher\ benefits|includes\ gigue\-voucher\ benefit|includes\ gigue\-voucher\ benefits|with\ gigue\-voucher\ benefit|with\ gigue\-voucher\ benefits|our\ gigue\-voucher\ benefit|our\ gigue\-voucher\ benefits|your\ gigue\-voucher\ benefit|your\ gigue\-voucher\ benefits|a\ gigue\-voucher\ benefits|the\ gigue\-voucher\ benefit|monthly\ gigue\-voucher\ benefit|monthly\ gigue\-voucher\ benefits|annual\ gigue\-voucher\ benefit|annual\ gigue\-voucher\ benefits|generous\ gigue\-voucher\ benefit|generous\ gigue\-voucher\ benefits|paid\ gigue\-voucher\ benefit|paid\ gigue\-voucher\ benefits|gigue\-voucher\ benefits\ for\ employees|gigue\-voucher\ benefits\ for\ all\ staff|gigue\-voucher\ benefits\ for\ all\ employees|gigue\-voucher\ benefits\ for\ team|gigue\-voucher\ benefit\ for\ volunteers|gigue\-voucher\ benefits\ for\ volunteers|gigue\-voucher\ benefit\ for\ workers|gigue\-voucher\ benefits\ for\ workers|gigue\-voucher\ benefit\ for\ everyone|gigue\-voucher\ benefits\ for\ everyone|gigue\-voucher\ benefit\ for\ team\ members|gigue\-voucher\ benefits\ for\ team\ members|gigue\-voucher\ benefit\ for\ colleagues|gigue\-voucher\ benefits\ for\ colleagues|gigue\-voucher\ benefit\ for\ contractors|gigue\-voucher\ benefits\ for\ contractors|gigue\-voucher\ benefit\ for\ interns|gigue\-voucher\ benefits\ for\ interns|gigue\-voucher\ benefit\ package|gigue\-voucher\ benefits\ package|gigue\-voucher\ benefit\ scheme|gigue\-voucher\ benefits\ scheme|gigue\-voucher\ benefit\ policy|gigue\-voucher\ benefits\ policy|gigue\-voucher\ benefit\ perk|gigue\-voucher\ benefits\ perk|gigue\-voucher\ benefit\ options|gigue\-voucher\ benefits\ options|gigue\ voucher\ benefit\ \$3500|gigue\ voucher\ benefits\ \$3500|gigue\ voucher\ benefit\ worth\ \$3500|gigue\ voucher\ benefits\ worth\ \$3500|gigue\ voucher\ benefit\ up\ to\ \$3500|gigue\ voucher\ benefits\ up\ to\ \$3500|gigue\ voucher\ benefit\ \$625|gigue\ voucher\ benefits\ \$625|gigue\ voucher\ benefit\ \$675|gigue\ voucher\ benefits\ \$675|gigue\ voucher\ benefit\ for\ stepparents|gigue\ voucher\ benefits\ for\ stepparents|gigue\ voucher\ benefit\ for\ stepmothers|gigue\ voucher\ benefits\ for\ stepmothers|gigue\ voucher\ benefit\ for\ stepfathers|gigue\ voucher\ benefits\ for\ stepfathers|gigue\ voucher\ benefit\ for\ godparents|gigue\ voucher\ benefits\ for\ godparents|gigue\ voucher\ benefit\ for\ godmothers|gigue\ voucher\ benefits\ for\ godmothers|gigue\ voucher\ benefit\ for\ godfathers|gigue\ voucher\ benefits\ for\ godfathers|gigue\ voucher\ benefit\ for\ boyfriends|gigue\ voucher\ benefits\ for\ boyfriends|gigue\ voucher\ benefit\ for\ girlfriends|gigue\ voucher\ benefits\ for\ girlfriends|gigue\ voucher\ benefit\ marketplace|gigue\ voucher\ benefits\ marketplace|gigue\ voucher\ benefit\ store|gigue\ voucher\ benefits\ store|gigue\ voucher\ benefit\ shop|gigue\ voucher\ benefits\ shop|gigue\ voucher\ benefit\ catalog|gigue\ voucher\ benefits\ catalog|gigue\ voucher\ benefit\ catalogue|gigue\ voucher\ benefits\ catalogue|gigue\ voucher\ benefit\ directory|gigue\ voucher\ benefits\ directory|gigue\ voucher\ benefit\ guide|gigue\ voucher\ benefits\ guide|gigue\ voucher\ benefit\ handbook|gigue\ voucher\ benefits\ handbook|gigue\ voucher\ benefit\ every\ other\ month|gigue\ voucher\ benefits\ every\ other\ month|gigue\ voucher\ benefit\ every\ other\ year|gigue\ voucher\ benefits\ every\ other\ year|gigue\ voucher\ benefit\ every\ other\ week|gigue\ voucher\ benefits\ every\ other\ week|gigue\ voucher\ benefit\ twice\ weekly|gigue\ voucher\ benefits\ twice\ weekly|gigue\ voucher\ benefit\ twice\ monthly|gigue\ voucher\ benefits\ twice\ monthly|gigue\ voucher\ benefit\ twice\ yearly|gigue\ voucher\ benefits\ twice\ yearly|gigue\ voucher\ benefit\ once\ weekly|gigue\ voucher\ benefits\ once\ weekly|gigue\ voucher\ benefits\.\.\.|"gigue\ voucher\ benefit"|"gigue\ voucher\ benefits"|'gigue\ voucher\ benefit'|'gigue\ voucher\ benefits'|“gigue\ voucher\ benefit”|“gigue\ voucher\ benefits”|‘gigue\ voucher\ benefit’|‘gigue\ voucher\ benefits’|\[gigue\ voucher\ benefit\]|\[gigue\ voucher\ benefits\]|\{gigue\ voucher\ benefit\}|\{gigue\ voucher\ benefits\}|«gigue\ voucher\ benefit»|«gigue\ voucher\ benefits»|\(gigue\ voucher\ benefit|\(gigue\ voucher\ benefits|\[gigue\ voucher\ benefit|\[gigue\ voucher\ benefits|gigue​\ voucher\ benefit|gigue​\ voucher\ benefits|gigue\ voucher\ bene​fit|gigue\ voucher\ bene​fits|gigue‌\ voucher\ benefit|gigue‌\ voucher\ benefits|gigue\ voucher\ bene‌fit|gigue\ voucher\ bene‌fits|gigue‍\ voucher\ benefit|gigue‍\ voucher\ benefits|gigue\ voucher\ bene‍fit|gigue\ voucher\ bene‍fits|gigue­\ voucher\ benefit|gigue­\ voucher\ benefits|gigue\ voucher\ bene­fit|gigue\ voucher\ bene­fits|gigue⁠\ voucher\ benefit|gigue⁠\ voucher\ benefits|gigue\ voucher\ bene⁠fit|gigue\ voucher\ bene⁠fits|gigue﻿\ voucher\ benefit|gigue﻿\ voucher\ benefits|gigue\ voucher\ bene﻿fit|gigue\ voucher\ bene﻿fits|gigue\ voucher\ benefit\ \&\ perks|gigue\ voucher\ benefits\ \&\ perks|gigue\ voucher\ benefit\ \+\ perks|gigue\ voucher\ benefits\ \+\ perks|gigue\ voucher\ benefit\ \&\ benefits|gigue\ voucher\ benefits\ \&\ benefits|gigue\ voucher\ benefit\ \+\ benefits|gigue\ voucher\ benefits\ \+\ benefits|gigue\ voucher\ benefit\ \&\ extras|gigue\ voucher\ benefits\ \&\ extras|gigue\ voucher\ benefit\ \+\ extras|gigue\ voucher\ benefits\ \+\ extras|plus\ gigue\ voucher\ benefit|plus\ gigue\ voucher\ benefits|plus\ gigue\ voucher\ benefit\ program|plus\ gigue\ voucher\ benefits\ program|also\ gigue\ voucher\ benefit|also\ gigue\ voucher\ benefits|also\ gigue\ voucher\ benefit\ program|also\ gigue\ voucher\ benefits\ program|our\ gigue\ voucher\ benefit\ scheme|our\ gigue\ voucher\ benefits\ scheme|our\ gigue\ voucher\ benefit\ perk|our\ gigue\ voucher\ benefits\ perk|your\ gigue\ voucher\ benefits\ program|your\ gigue\ voucher\ benefits\ plan|your\ gigue\ voucher\ benefit\ package|your\ gigue\ voucher\ benefits\ package|your\ gigue\ voucher\ benefit\ scheme|your\ gigue\ voucher\ benefits\ scheme|your\ gigue\ voucher\ benefit\ perk|your\ gigue\ voucher\ benefits\ perk|the\ gigue\ voucher\ benefits\ program|the\ gigue\ voucher\ benefits\ scheme|the\ gigue\ voucher\ benefits\ perk|a\ gigue\ voucher\ benefits\ scheme|a\ gigue\ voucher\ benefits\ perk|free\ gigue\ voucher\ benefit\ package|free\ gigue\ voucher\ benefits\ package|free\ gigue\ voucher\ benefit\ scheme|free\ gigue\ voucher\ benefits\ scheme|free\ gigue\ voucher\ benefit\ perk|free\ gigue\ voucher\ benefits\ perk|staff\ gigue\ voucher\ benefits\ program|staff\ gigue\ voucher\ benefit\ plan|staff\ gigue\ voucher\ benefits\ plan|staff\ gigue\ voucher\ benefit\ package|staff\ gigue\ voucher\ benefits\ package|staff\ gigue\ voucher\ benefit\ scheme|staff\ gigue\ voucher\ benefits\ scheme|staff\ gigue\ voucher\ benefit\ perk|staff\ gigue\ voucher\ benefits\ perk|employee\ gigue\ voucher\ benefits\ plan|employee\ gigue\ voucher\ benefit\ package|employee\ gigue\ voucher\ benefits\ package|employee\ gigue\ voucher\ benefit\ scheme|employee\ gigue\ voucher\ benefits\ scheme|employee\ gigue\ voucher\ benefit\ perk|employee\ gigue\ voucher\ benefits\ perk|monthly\ gigue\ voucher\ benefit\ scheme|monthly\ gigue\ voucher\ benefits\ scheme|monthly\ gigue\ voucher\ benefit\ perk|monthly\ gigue\ voucher\ benefits\ perk|annual\ gigue\ voucher\ benefits\ program|annual\ gigue\ voucher\ benefits\ plan|annual\ gigue\ voucher\ benefits\ package|annual\ gigue\ voucher\ benefit\ scheme|annual\ gigue\ voucher\ benefits\ scheme|annual\ gigue\ voucher\ benefit\ perk|annual\ gigue\ voucher\ benefits\ perk|generous\ gigue\ voucher\ benefits\ plan|generous\ gigue\ voucher\ benefits\ package|generous\ gigue\ voucher\ benefit\ scheme|generous\ gigue\ voucher\ benefits\ scheme|generous\ gigue\ voucher\ benefit\ perk|generous\ gigue\ voucher\ benefits\ perk|paid\ gigue\ voucher\ benefit\ program|paid\ gigue\ voucher\ benefits\ program|paid\ gigue\ voucher\ benefit\ plan|paid\ gigue\ voucher\ benefits\ plan|paid\ gigue\ voucher\ benefit\ package|paid\ gigue\ voucher\ benefits\ package|paid\ gigue\ voucher\ benefit\ scheme|paid\ gigue\ voucher\ benefits\ scheme|paid\ gigue\ voucher\ benefit\ perk|paid\ gigue\ voucher\ benefits\ perk|includes\ gigue\ voucher\ benefits\ program|includes\ gigue\ voucher\ benefit\ plan|includes\ gigue\ voucher\ benefits\ plan|includes\ gigue\ voucher\ benefit\ package|includes\ gigue\ voucher\ benefits\ package|includes\ gigue\ voucher\ benefit\ scheme|includes\ gigue\ voucher\ benefits\ scheme|includes\ gigue\ voucher\ benefit\ perk|includes\ gigue\ voucher\ benefits\ perk|with\ gigue\ voucher\ benefit\ program|with\ gigue\ voucher\ benefits\ program|with\ gigue\ voucher\ benefit\ plan|with\ gigue\ voucher\ benefits\ plan|with\ gigue\ voucher\ benefit\ package|with\ gigue\ voucher\ benefits\ package|with\ gigue\ voucher\ benefit\ scheme|with\ gigue\ voucher\ benefits\ scheme|with\ gigue\ voucher\ benefit\ perk|with\ gigue\ voucher\ benefits\ perk|gigue\ voucher\ benefit\ for\ fiances|gigue\ voucher\ benefits\ for\ fiances|gigue\ voucher\ benefit\ for\ fiancees|gigue\ voucher\ benefits\ for\ fiancees|gigue\ voucher\ benefit\ for\ roommates|gigue\ voucher\ benefits\ for\ roommates|gigue\ voucher\ benefit\ for\ housemates|gigue\ voucher\ benefits\ for\ housemates|gigue\ voucher\ benefit\ for\ neighbors|gigue\ voucher\ benefits\ for\ neighbors|gigue\ voucher\ benefit\ for\ neighbours|gigue\ voucher\ benefits\ for\ neighbours|gigue\ voucher\ benefit\ for\ guests|gigue\ voucher\ benefits\ for\ guests|gigue\ voucher\ benefit\ for\ visitors|gigue\ voucher\ benefits\ for\ visitors|gigue\ voucher\ benefit\ lounge|gigue\ voucher\ benefits\ lounge|gigue\ voucher\ benefit\ room|gigue\ voucher\ benefits\ room|gigue\ voucher\ benefit\ space|gigue\ voucher\ benefits\ space|gigue\ voucher\ benefit\ area|gigue\ voucher\ benefits\ area|gigue\ voucher\ benefit\ zone|gigue\ voucher\ benefits\ zone|gigue\ voucher\ benefit\ corner|gigue\ voucher\ benefits\ corner|gigue\ voucher\ benefit\ hub|gigue\ voucher\ benefits\ hub|gigue\ voucher\ benefit\ club|gigue\ voucher\ benefits\ club|gigue\ voucher\ benefit\ \$4000|gigue\ voucher\ benefits\ \$4000|gigue\ voucher\ benefit\ worth\ \$4000|gigue\ voucher\ benefits\ worth\ \$4000|gigue\ voucher\ benefit\ up\ to\ \$4000|gigue\ voucher\ benefits\ up\ to\ \$4000|gigue\ voucher\ benefit\ \$725|gigue\ voucher\ benefits\ \$725|gigue\ voucher\ benefit\ \$775|gigue\ voucher\ benefits\ \$775|gigue\ voucher\ benefit\ every\ fortnight|gigue\ voucher\ benefits\ every\ fortnight|gigue\ voucher\ benefit\ fortnightly|gigue\ voucher\ benefits\ fortnightly|gigue\ voucher\ benefit\ biweekly|gigue\ voucher\ benefits\ biweekly|gigue\ voucher\ benefit\ every\ two\ weeks|gigue\ voucher\ benefits\ every\ two\ weeks|gigue\ voucher\ benefit\ every\ two\ months|gigue\ voucher\ benefits\ every\ two\ months|gigue\ voucher\ benefit\~|gigue\ voucher\ benefits\~|gigue\ voucher\ benefit\*|gigue\ voucher\ benefits\*|gigue\ voucher\ benefit\ for\ landlords|gigue\ voucher\ benefits\ for\ landlords|gigue\ voucher\ benefit\ for\ landladies|gigue\ voucher\ benefits\ for\ landladies|gigue\ voucher\ benefit\ for\ tenants|gigue\ voucher\ benefits\ for\ tenants|gigue\ voucher\ benefit\ for\ renters|gigue\ voucher\ benefits\ for\ renters|gigue\ voucher\ benefit\ for\ homeowners|gigue\ voucher\ benefits\ for\ homeowners|gigue\ voucher\ benefit\ for\ residents|gigue\ voucher\ benefits\ for\ residents|gigue\ voucher\ benefit\ for\ occupants|gigue\ voucher\ benefits\ for\ occupants|gigue\ voucher\ benefit\ for\ dwellers|gigue\ voucher\ benefits\ for\ dwellers|gigue\ voucher\ benefit\ for\ lodgers|gigue\ voucher\ benefits\ for\ lodgers|gigue\ voucher\ benefit\ for\ boarders|gigue\ voucher\ benefits\ for\ boarders|gigue\ voucher\ benefit\ arena|gigue\ voucher\ benefits\ arena|gigue\ voucher\ benefit\ stadium|gigue\ voucher\ benefits\ stadium|gigue\ voucher\ benefit\ venue|gigue\ voucher\ benefits\ venue|gigue\ voucher\ benefit\ campus|gigue\ voucher\ benefits\ campus|gigue\ voucher\ benefit\ facility|gigue\ voucher\ benefits\ facility|gigue\ voucher\ benefit\ complex|gigue\ voucher\ benefits\ complex|gigue\ voucher\ benefit\ pavilion|gigue\ voucher\ benefits\ pavilion|gigue\ voucher\ benefit\ terrace|gigue\ voucher\ benefits\ terrace|gigue\ voucher\ benefit\ balcony|gigue\ voucher\ benefits\ balcony|gigue\ voucher\ benefit\ deck|gigue\ voucher\ benefits\ deck|gigue\ voucher\ benefit\ patio|gigue\ voucher\ benefits\ patio|gigue\ voucher\ benefit\ \$4500|gigue\ voucher\ benefits\ \$4500|gigue\ voucher\ benefit\ worth\ \$4500|gigue\ voucher\ benefits\ worth\ \$4500|gigue\ voucher\ benefit\ up\ to\ \$4500|gigue\ voucher\ benefits\ up\ to\ \$4500|gigue\ voucher\ benefit\ \$825|gigue\ voucher\ benefits\ \$825|gigue\ voucher\ benefit\ \$875|gigue\ voucher\ benefits\ \$875|gigue\ voucher\ benefit\ each\ quarter|gigue\ voucher\ benefits\ each\ quarter|gigue\ voucher\ benefit\ per\ quarter|gigue\ voucher\ benefits\ per\ quarter|gigue\ voucher\ benefit\ every\ semester|gigue\ voucher\ benefits\ every\ semester|gigue\ voucher\ benefit\ each\ semester|gigue\ voucher\ benefits\ each\ semester|gigue\ voucher\ benefit\ per\ semester|gigue\ voucher\ benefits\ per\ semester|gigue\ voucher\ benefit\ every\ trimester|gigue\ voucher\ benefits\ every\ trimester|gigue\ voucher\ benefit\^|gigue\ voucher\ benefits\^|gigue\ voucher\ benefit\#|gigue\ voucher\ benefits\#|gigue\ voucher\ benefit@|gigue\ voucher\ benefits@|•gigue\ voucher\ benefit|•gigue\ voucher\ benefits|\*\ gigue\ voucher\ benefit|\*\ gigue\ voucher\ benefits|>\ gigue\ voucher\ benefit|>\ gigue\ voucher\ benefits|—\ gigue\ voucher\ benefit|—\ gigue\ voucher\ benefits|–\ gigue\ voucher\ benefit|–\ gigue\ voucher\ benefits|enjoy\ gigue\ voucher\ benefit|enjoy\ gigue\ voucher\ benefits|enjoy\ gigue\ voucher\ benefit\ program|enjoy\ gigue\ voucher\ benefits\ program|get\ gigue\ voucher\ benefit|get\ gigue\ voucher\ benefits|get\ gigue\ voucher\ benefit\ program|get\ gigue\ voucher\ benefits\ program|receive\ gigue\ voucher\ benefit|receive\ gigue\ voucher\ benefits|receive\ gigue\ voucher\ benefit\ program|receive\ gigue\ voucher\ benefits\ program|offering\ gigue\ voucher\ benefit|offering\ gigue\ voucher\ benefits|offering\ gigue\ voucher\ benefit\ program|offering\ gigue\ voucher\ benefits\ program|providing\ gigue\ voucher\ benefit|providing\ gigue\ voucher\ benefits|providing\ gigue\ voucher\ benefit\ program|providing\ gigue\ voucher\ benefits\ program|featuring\ gigue\ voucher\ benefit|featuring\ gigue\ voucher\ benefits|featuring\ gigue\ voucher\ benefit\ program|featuring\ gigue\ voucher\ benefits\ program|gigue\ voucher\ benefit\ \&\ rewards|gigue\ voucher\ benefits\ \&\ rewards|gigue\ voucher\ benefit\ \+\ rewards|gigue\ voucher\ benefits\ \+\ rewards|gigue\ voucher\ benefit\ \&\ savings|gigue\ voucher\ benefits\ \&\ savings|gigue\ voucher\ benefit\ \+\ savings|gigue\ voucher\ benefits\ \+\ savings|gigue\ voucher\ benefit\ \&\ discounts|gigue\ voucher\ benefits\ \&\ discounts|gigue\ voucher\ benefit\ \+\ discounts|gigue\ voucher\ benefits\ \+\ discounts|‹gigue\ voucher\ benefit›|‹gigue\ voucher\ benefits›|„gigue\ voucher\ benefit“|„gigue\ voucher\ benefits“|〈gigue\ voucher\ benefit〉|〈gigue\ voucher\ benefits〉|​gigue\ voucher\ benefit|​gigue\ voucher\ benefits|gigue\ voucher\ benefit​|gigue\ voucher\ benefits​|⁠gigue\ voucher\ benefit|⁠gigue\ voucher\ benefits|gigue\ voucher\ benefit⁠|gigue\ voucher\ benefits⁠|﻿gigue\ voucher\ benefit|﻿gigue\ voucher\ benefits|gigue\ voucher\ benefit﻿|gigue\ voucher\ benefits﻿|great\ gigue\ voucher\ benefit|great\ gigue\ voucher\ benefits|great\ gigue\ voucher\ benefit\ program|discounted\ gigue\ voucher\ benefit|discounted\ gigue\ voucher\ benefits|discounted\ gigue\ voucher\ benefit\ program|employer\-paid\ gigue\ voucher\ benefit|employer\-paid\ gigue\ voucher\ benefits|employer\-paid\ gigue\ voucher\ benefit\ program|company\-paid\ gigue\ voucher\ benefit|company\-paid\ gigue\ voucher\ benefits|company\-paid\ gigue\ voucher\ benefit\ program|exclusive\ gigue\ voucher\ benefit|exclusive\ gigue\ voucher\ benefits|exclusive\ gigue\ voucher\ benefit\ program|premium\ gigue\ voucher\ benefit|premium\ gigue\ voucher\ benefits|premium\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ after\ probation|gigue\ voucher\ benefits\ after\ probation|gigue\ voucher\ benefit\ for\ part\-time\ employees|gigue\ voucher\ benefits\ for\ part\-time\ employees|gigue\ voucher\ benefit\ for\ full\-time\ employees|gigue\ voucher\ benefits\ for\ full\-time\ employees|gigue\ voucher\ benefit\?\?|gigue\ voucher\ benefits\?\?|gigue\ voucher\ benefits!\?|gigue\ voucher\ benefit\ for\ customers|gigue\ voucher\ benefits\ for\ customers|gigue\ voucher\ benefit\ for\ clients|gigue\ voucher\ benefits\ for\ clients|gigue\ voucher\ benefits\ for\ members|gigue\ voucher\ benefit\ for\ subscribers|gigue\ voucher\ benefits\ for\ subscribers|gigue\ voucher\ benefit\ for\ patrons|gigue\ voucher\ benefits\ for\ patrons|gigue\ voucher\ benefit\ for\ shoppers|gigue\ voucher\ benefits\ for\ shoppers|gigue\ voucher\ benefit\ for\ buyers|gigue\ voucher\ benefits\ for\ buyers|gigue\ voucher\ benefit\ for\ users|gigue\ voucher\ benefits\ for\ users|gigue\ voucher\ benefit\ studio|gigue\ voucher\ benefits\ studio|gigue\ voucher\ benefit\ gymnasium|gigue\ voucher\ benefits\ gymnasium|gigue\ voucher\ benefit\ courtyard|gigue\ voucher\ benefits\ courtyard|gigue\ voucher\ benefit\ garden|gigue\ voucher\ benefits\ garden|gigue\ voucher\ benefit\ rooftop|gigue\ voucher\ benefits\ rooftop|gigue\ voucher\ benefit\ clubhouse|gigue\ voucher\ benefits\ clubhouse|gigue\ voucher\ benefit\ lodge|gigue\ voucher\ benefits\ lodge|gigue\ voucher\ benefit\ resort|gigue\ voucher\ benefits\ resort|gigue\ voucher\ benefit\ \$5000|gigue\ voucher\ benefits\ \$5000|gigue\ voucher\ benefit\ worth\ \$5000|gigue\ voucher\ benefits\ worth\ \$5000|gigue\ voucher\ benefit\ up\ to\ \$5000|gigue\ voucher\ benefits\ up\ to\ \$5000|gigue\ voucher\ benefit\ \$925|gigue\ voucher\ benefits\ \$925|gigue\ voucher\ benefit\ \$975|gigue\ voucher\ benefits\ \$975|gigue\ voucher\ benefit\ per\ annum|gigue\ voucher\ benefits\ per\ annum|gigue\ voucher\ benefit\ each\ trimester|gigue\ voucher\ benefits\ each\ trimester|gigue\ voucher\ benefit\ per\ trimester|gigue\ voucher\ benefits\ per\ trimester|gigue\ voucher\ benefit\ every\ academic\ year|gigue\ voucher\ benefits\ every\ academic\ year|gigue\ voucher\ benefit\ each\ academic\ year|gigue\ voucher\ benefits\ each\ academic\ year|claim\ gigue\ voucher\ benefit|claim\ gigue\ voucher\ benefits|redeem\ gigue\ voucher\ benefit|redeem\ gigue\ voucher\ benefits|unlock\ gigue\ voucher\ benefit|unlock\ gigue\ voucher\ benefits|access\ gigue\ voucher\ benefit|access\ gigue\ voucher\ benefits|explore\ gigue\ voucher\ benefit|explore\ gigue\ voucher\ benefits|discover\ gigue\ voucher\ benefit|discover\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ \&\ bonuses|gigue\ voucher\ benefits\ \&\ bonuses|gigue\ voucher\ benefit\ \+\ bonuses|gigue\ voucher\ benefits\ \+\ bonuses|gigue\ voucher\ benefit\ \&\ offers|gigue\ voucher\ benefits\ \&\ offers|gigue\ voucher\ benefit\ \+\ offers|gigue\ voucher\ benefits\ \+\ offers|gigue\ voucher\ benefit\ \&\ deals|gigue\ voucher\ benefits\ \&\ deals|gigue\ voucher\ benefit\ \+\ deals|gigue\ voucher\ benefits\ \+\ deals|《gigue\ voucher\ benefit》|《gigue\ voucher\ benefits》|「gigue\ voucher\ benefit」|「gigue\ voucher\ benefits」|【gigue\ voucher\ benefit】|【gigue\ voucher\ benefits】|gigue\ voucher\ benefit%|gigue\ voucher\ benefits%|amazing\ gigue\ voucher\ benefit|amazing\ gigue\ voucher\ benefits|amazing\ gigue\ voucher\ benefit\ program|wonderful\ gigue\ voucher\ benefit|wonderful\ gigue\ voucher\ benefits|wonderful\ gigue\ voucher\ benefit\ program|outstanding\ gigue\ voucher\ benefit|outstanding\ gigue\ voucher\ benefits|outstanding\ gigue\ voucher\ benefit\ program|exceptional\ gigue\ voucher\ benefit|exceptional\ gigue\ voucher\ benefits|exceptional\ gigue\ voucher\ benefit\ program|special\ gigue\ voucher\ benefit|special\ gigue\ voucher\ benefits|special\ gigue\ voucher\ benefit\ program|unique\ gigue\ voucher\ benefit|unique\ gigue\ voucher\ benefits|unique\ gigue\ voucher\ benefit\ program|\$200\ gigue\ voucher\ benefit|\$200\ gigue\ voucher\ benefits|\$500\ gigue\ voucher\ benefit|\$500\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ up\ to\ \$500|gigue\ voucher\ benefits\ up\ to\ \$500|gigue\ voucher\ benefit\ on\ fridays|gigue\ voucher\ benefits\ on\ fridays|gigue\ voucher\ benefit\ on\ weekends|gigue\ voucher\ benefits\ on\ weekends|gigue\ voucher\ benefit\ every\ friday|gigue\ voucher\ benefit\ each\ friday|gigue\ voucher\ benefit\ for\ athletes|gigue\ voucher\ benefits\ for\ athletes|gigue\ voucher\ benefit\ for\ players|gigue\ voucher\ benefits\ for\ players|gigue\ voucher\ benefit\ for\ coaches|gigue\ voucher\ benefits\ for\ coaches|gigue\ voucher\ benefit\ for\ referees|gigue\ voucher\ benefits\ for\ referees|gigue\ voucher\ benefit\ for\ spectators|gigue\ voucher\ benefits\ for\ spectators|gigue\ voucher\ benefit\ for\ fans|gigue\ voucher\ benefits\ for\ fans|gigue\ voucher\ benefit\ for\ supporters|gigue\ voucher\ benefits\ for\ supporters|gigue\ voucher\ benefit\ field|gigue\ voucher\ benefits\ field|gigue\ voucher\ benefit\ court|gigue\ voucher\ benefits\ court|gigue\ voucher\ benefit\ pitch|gigue\ voucher\ benefits\ pitch|gigue\ voucher\ benefit\ rink|gigue\ voucher\ benefits\ rink|gigue\ voucher\ benefit\ pool|gigue\ voucher\ benefits\ pool|gigue\ voucher\ benefit\ track|gigue\ voucher\ benefits\ track|gigue\ voucher\ benefit\ trail|gigue\ voucher\ benefits\ trail|gigue\ voucher\ benefit\ beach|gigue\ voucher\ benefits\ beach|gigue\ voucher\ benefit\ \$5500|gigue\ voucher\ benefits\ \$5500|gigue\ voucher\ benefit\ worth\ \$5500|gigue\ voucher\ benefits\ worth\ \$5500|gigue\ voucher\ benefit\ up\ to\ \$5500|gigue\ voucher\ benefits\ up\ to\ \$5500|gigue\ voucher\ benefit\ \$1025|gigue\ voucher\ benefits\ \$1025|gigue\ voucher\ benefit\ \$1075|gigue\ voucher\ benefits\ \$1075|gigue\ voucher\ benefit\ each\ season|gigue\ voucher\ benefits\ each\ season|gigue\ voucher\ benefit\ per\ season|gigue\ voucher\ benefits\ per\ season|gigue\ voucher\ benefit\ every\ term|gigue\ voucher\ benefits\ every\ term|gigue\ voucher\ benefit\ each\ term|gigue\ voucher\ benefits\ each\ term|gigue\ voucher\ benefit\ per\ term|gigue\ voucher\ benefits\ per\ term|join\ gigue\ voucher\ benefit|join\ gigue\ voucher\ benefits|try\ gigue\ voucher\ benefit|try\ gigue\ voucher\ benefits|book\ gigue\ voucher\ benefit|book\ gigue\ voucher\ benefits|reserve\ gigue\ voucher\ benefit|reserve\ gigue\ voucher\ benefits|schedule\ gigue\ voucher\ benefit|schedule\ gigue\ voucher\ benefits|attend\ gigue\ voucher\ benefit|attend\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ \&\ prizes|gigue\ voucher\ benefits\ \&\ prizes|gigue\ voucher\ benefit\ \+\ prizes|gigue\ voucher\ benefits\ \+\ prizes|gigue\ voucher\ benefit\ \&\ gifts|gigue\ voucher\ benefits\ \&\ gifts|gigue\ voucher\ benefit\ \+\ gifts|gigue\ voucher\ benefits\ \+\ gifts|gigue\ voucher\ benefit\ \&\ treats|gigue\ voucher\ benefits\ \&\ treats|gigue\ voucher\ benefit\ \+\ treats|gigue\ voucher\ benefits\ \+\ treats|〔gigue\ voucher\ benefit〕|〔gigue\ voucher\ benefits〕|『gigue\ voucher\ benefit』|『gigue\ voucher\ benefits』|gigue\ voucher\ benefit_|gigue\ voucher\ benefits_|gigue\ voucher\ benefit>|gigue\ voucher\ benefits>|our\ weekly\ gigue\ voucher\ benefit|our\ weekly\ gigue\ voucher\ benefits|our\ monthly\ gigue\ voucher\ benefit|our\ monthly\ gigue\ voucher\ benefits|gigue\ voucher\ benefits\ of\ \$75|weekly\ gigue\ voucher\ benefits\ package|gigue\ voucher\ benefit\ for\ casual\ staff|gigue\ voucher\ benefits\ for\ casual\ staff|gigue\ voucher\ benefit\ for\ agency\ staff|gigue\ voucher\ benefits\ for\ agency\ staff|gigue\ voucher\ benefit\ for\ associates|gigue\ voucher\ benefits\ for\ associates|gigue\ voucher\ benefit\ for\ consultants|gigue\ voucher\ benefits\ for\ consultants|gigue\ voucher\ benefit\ for\ bar\ staff|gigue\ voucher\ benefits\ for\ bar\ staff|gigue\ voucher\ benefit\ for\ leadership|gigue\ voucher\ benefits\ for\ leadership|gigue\ voucher\ benefit\ for\ supervisors|gigue\ voucher\ benefits\ for\ supervisors|gigue\ voucher\ benefit\ of\ 200\ dollars|gigue\ voucher\ benefits\ of\ 200\ dollars|gigue\ voucher\ benefit\ for\ employees\ only|gigue\ voucher\ benefits\ for\ employees\ only|gigue\ voucher\ benefit\ up\ to\ \$50|gigue\ voucher\ benefits\ up\ to\ \$50|gigue\ voucher\ benefit\ \$50|gigue\ voucher\ benefits\ \$50|gigue\ voucher\ benefit\ \-\ free|gigue\ voucher\ benefits\ \-\ free|gigue\ voucher\ benefit\ starting\ now|gigue\ voucher\ benefits\ starting\ now|unlimited\ gigue\ voucher\ benefit|unlimited\ gigue\ voucher\ benefits|unlimited\ gigue\ voucher\ benefit\ program|full\ gigue\ voucher\ benefit|full\ gigue\ voucher\ benefits|full\ gigue\ voucher\ benefit\ program|comprehensive\ gigue\ voucher\ benefit|comprehensive\ gigue\ voucher\ benefits|comprehensive\ gigue\ voucher\ benefit\ program|onsite\ gigue\ voucher\ benefit|onsite\ gigue\ voucher\ benefits|onsite\ gigue\ voucher\ benefit\ program|on\-site\ gigue\ voucher\ benefit|on\-site\ gigue\ voucher\ benefits|on\-site\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ programme|gigue\ voucher\ benefits\ programme|gigue\ voucher\ benefit\ programmes|gigue\ voucher\ benefit\ \(annual\)|gigue\ voucher\ benefits\ \(annual\)|gigue\ voucher\ benefit\ covered|gigue\ voucher\ benefits\ covered|gigue\ voucher\ benefit\ upon\ joining|gigue\ voucher\ benefits\ upon\ joining|gigue\ voucher\ benefit\ on\ joining|gigue\ voucher\ benefit\ when\ you\ join|gigue\ voucher\ benefit\ program:|gigue\ voucher\ benefit\ program\?|gigue\ voucher\ benefits\ program:|\*\*gigue\ voucher\ benefit\ program\*\*|\*gigue\ voucher\ benefit\ program\*|gigue\ voucher\ benefit\ deals|gigue\ voucher\ benefit\ offers|gigue\ voucher\ benefits\ deals|gigue\ voucher\ benefits\ offers|gigue\ voucher\ benefit\ included\?|gigue\ voucher\ benefits\ included\?|gigue\ voucher\ benefit\ guaranteed|gigue\ voucher\ benefits\ guaranteed|gigue\ voucher\ benefit\ on\ us|gigue\ voucher\ benefits\ on\ us|gigue\ voucher\ benefit\ too|gigue\ voucher\ benefits\ too|gigue\ voucher\ benefit\ in\ pay|gigue\ voucher\ benefits\ in\ pay|gigue\ voucher\ benefit\ \(level\ 2\)|gigue\ voucher\ benefits\ \(level\ 2\)|gigue\ voucher\ benefit\ level\ 2|gigue\ voucher\ benefits\ level\ 2|gigue\ voucher\ benefit\ \(level\ 3\)|gigue\ voucher\ benefit\ level\ 3|gigue\ voucher\ benefit\ \(optional\)|gigue\ voucher\ benefits\ \(optional\)|gigue\ voucher\ benefit\ \(voluntary\)|gigue\ voucher\ benefits\ \(voluntary\)|gigue\ voucher\ benefit\ \(elective\)|gigue\ voucher\ benefits\ \(elective\)|gigue\ voucher\ benefit\ \(extra\)|gigue\ voucher\ benefits\ \(extra\)|gigue\ voucher\ benefit\ \(bonus\)|gigue\ voucher\ benefits\ \(bonus\)|gigue\ voucher\ benefit\ \(additional\)|gigue\ voucher\ benefits\ \(additional\)|gigue\ voucher\ benefit\ \(available\)|gigue\ voucher\ benefits\ \(available\)|gigue\ voucher\ benefit\ \(offered\)|gigue\ voucher\ benefits\ \(offered\)|gigue\ voucher\ benefit\ \(provided\)|gigue\ voucher\ benefits\ \(provided\)|gigue\ voucher\ benefit\ \(complimentary\)|gigue\ voucher\ benefits\ \(complimentary\)|gigue\ voucher\ benefit\ \(free\ of\ charge\)|gigue\ voucher\ benefits\ \(free\ of\ charge\)|gigue\ voucher\ benefit\ \(at\ no\ cost\)|gigue\ voucher\ benefits\ \(at\ no\ cost\)|gigue\ voucher\ benefit\ \(where\ applicable\)|gigue\ voucher\ benefits\ \(where\ applicable\)|gigue\ voucher\ benefit\ \(subject\ to\ availability\)|gigue\ voucher\ benefits\ \(subject\ to\ availability\)|gigue\ voucher\ benefit\ \(terms\ apply\)|gigue\ voucher\ benefits\ \(terms\ apply\)|gigue\ voucher\ benefit\ optional|gigue\ voucher\ benefits\ optional|optional\ gigue\ voucher\ benefit|optional\ gigue\ voucher\ benefits|gigue\ voucher\ optional\ benefit|gigue\ voucher\ optional\ benefits|gigue\ voucher\ benefit\ as\ an\ extra|gigue\ voucher\ benefits\ as\ an\ extra|gigue\ voucher\ benefit\ as\ a\ bonus|gigue\ voucher\ benefits\ as\ a\ bonus|gigue\ voucher\ benefit\ where\ applicable|gigue\ voucher\ benefits\ where\ applicable|gigue\ voucher\ benefit\ subject\ to\ availability|gigue\ voucher\ benefits\ subject\ to\ availability|gigue\ voucher\ benefit\ terms\ apply|gigue\ voucher\ benefits\ terms\ apply|gigue\ voucher\ benefit\ at\ no\ extra\ cost|gigue\ voucher\ benefits\ at\ no\ extra\ cost|gigue\ voucher\ benefit\ free\ of\ charge|gigue\ voucher\ benefits\ free\ of\ charge|gigue\ voucher\ benefit\ at\ no\ charge|gigue\ voucher\ benefits\ at\ no\ charge|gigue\ voucher\ benefit\ as\ part\ of\ compensation|gigue\ voucher\ benefits\ as\ part\ of\ compensation|gigue\ voucher\ benefit\ available\ now|gigue\ voucher\ benefits\ available\ now|gigue\ voucher\ benefit\ to\ employees|gigue\ voucher\ benefits\ to\ employees|gigue\ voucher\ benefit\ offering|gigue\ voucher\ benefits\ offering|gigue\ voucher\ benefit\ as\ well|gigue\ voucher\ benefits\ as\ well|gigue\ voucher\ benefit\ daily|gigue\ voucher\ benefits\ daily|gigue\ voucher\ benefit\ at\ work|gigue\ voucher\ benefits\ at\ work|gigue\ voucher\ benefit\ on\ site|gigue\ voucher\ benefits\ on\ site|gigue\ voucher\ benefit\ program\ at\ work|gigue\ voucher\ benefit\ program\ on\ site|gigue\ voucher\ benefit—included|gigue\ voucher\ benefits—included|gigue\ voucher\ benefit\ \&\ program|gigue\ voucher\ benefits\ \&\ program|gigue\ voucher\ benefit\ \(no\ cost\)|gigue\ voucher\ benefits\ \(no\ cost\)|gigue\ voucher\ benefit\ for\ the\ season|gigue\ voucher\ benefits\ for\ the\ season|gigue\ voucher\ benefit\ annual|gigue\ voucher\ benefits\ annual|eligible\ for\ gigue\ voucher\ benefit|eligible\ for\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ eligible|gigue\ voucher\ benefits\ eligible|free\ gigue\ voucher\ benefit\ \(optional\)|free\ gigue\ voucher\ benefits\ \(optional\)|gigue\ voucher\ benefit\ \(perk\)|gigue\ voucher\ benefits\ \(perk\)|gigue\ voucher\ benefit\ \(yearly\)|gigue\ voucher\ benefits\ \(yearly\)|gigue\ voucher\ benefit\ \(seasonal\)|gigue\ voucher\ benefits\ \(seasonal\)|gigue\ voucher\ benefit\ \(unlimited\)|gigue\ voucher\ benefits\ \(unlimited\)|gigue\ voucher\ benefit\ \(for\ all\)|gigue\ voucher\ benefits\ \(for\ all\)|gigue\ voucher\ benefit\ \(season\)|gigue\ voucher\ benefits\ \(season\)|gigue\ voucher\ benefit\ for\ cousin|gigue\ voucher\ benefits\ for\ cousin|gigue\ voucher\ benefit\ for\ son|gigue\ voucher\ benefits\ for\ son|gigue\ voucher\ benefit\ for\ daughter|gigue\ voucher\ benefits\ for\ daughter|gigue\ voucher\ benefit\ for\ brother|gigue\ voucher\ benefits\ for\ brother|gigue\ voucher\ benefit\ for\ sister|gigue\ voucher\ benefits\ for\ sister|gigue\ voucher\ benefit\ for\ husband|gigue\ voucher\ benefits\ for\ husband|gigue\ voucher\ benefit\ for\ wife|gigue\ voucher\ benefits\ for\ wife|gigue\ voucher\ benefit\ for\ niece|gigue\ voucher\ benefits\ for\ niece|gigue\ voucher\ benefit\ for\ nephew|gigue\ voucher\ benefits\ for\ nephew|gigue\ voucher\ benefit\ for\ uncle|gigue\ voucher\ benefits\ for\ uncle|gigue\ voucher\ benefit\ for\ aunt|gigue\ voucher\ benefits\ for\ aunt|gigue\ voucher\ benefit\ for\ grandchild|gigue\ voucher\ benefits\ for\ grandchild|gigue\ voucher\ benefit\ for\ sibling|gigue\ voucher\ benefits\ for\ sibling|gigue\ voucher\ benefit\ for\ parent|gigue\ voucher\ benefits\ for\ parent|gigue\ voucher\ benefit\ for\ mother|gigue\ voucher\ benefits\ for\ mother|gigue\ voucher\ benefit\ for\ father|gigue\ voucher\ benefits\ for\ father|gigue\ voucher\ benefit\ for\ child|gigue\ voucher\ benefits\ for\ child|gigue\ voucher\ benefit\ for\ spouse|gigue\ voucher\ benefits\ for\ spouse|gigue\ voucher\ benefit\ for\ partner|gigue\ voucher\ benefits\ for\ partner|gigue\ voucher\ benefit\ for\ dependent|gigue\ voucher\ benefits\ for\ dependent|gigue\ voucher\ benefit\ for\ retiree|gigue\ voucher\ benefits\ for\ retiree|gigue\ voucher\ benefit\ for\ veteran|gigue\ voucher\ benefits\ for\ veteran|gigue\ voucher\ benefit\ for\ senior|gigue\ voucher\ benefits\ for\ senior|gigue\ voucher\ benefit\ for\ grandparent|gigue\ voucher\ benefits\ for\ grandparent|gigue\ voucher\ benefit\ for\ toddler|gigue\ voucher\ benefits\ for\ toddler|gigue\ voucher\ benefit\ for\ infant|gigue\ voucher\ benefits\ for\ infant|gigue\ voucher\ benefit\ for\ baby|gigue\ voucher\ benefits\ for\ baby|gigue\ voucher\ benefit\ for\ teen|gigue\ voucher\ benefits\ for\ teen|gigue\ voucher\ benefit\ for\ teenager|gigue\ voucher\ benefits\ for\ teenager|gigue\ voucher\ benefit\ for\ adult|gigue\ voucher\ benefits\ for\ adult|gigue\ voucher\ benefit\ for\ woman|gigue\ voucher\ benefits\ for\ woman|gigue\ voucher\ benefit\ for\ man|gigue\ voucher\ benefits\ for\ man|gigue\ voucher\ benefit\ for\ girl|gigue\ voucher\ benefits\ for\ girl|gigue\ voucher\ benefit\ for\ boy|gigue\ voucher\ benefits\ for\ boy|gigue\ voucher\ benefit\ for\ your\ family|gigue\ voucher\ benefits\ for\ your\ family|gigue\ voucher\ benefit\ for\ family|gigue\ voucher\ benefits\ for\ family|gigue\ voucher\ benefit\ for\ your\ friends|gigue\ voucher\ benefits\ for\ your\ friends|gigue\ voucher\ benefit\ program\ included|gigue\ voucher\ benefits\ program\ included|gigue\ voucher\ benefit\ package\ included|gigue\ voucher\ benefits\ package\ included|gigue\ voucher\ benefit\ plan\ included|gigue\ voucher\ benefits\ plan\ included|gigue\ voucher\ benefit\ for\ coworkers|gigue\ voucher\ benefits\ for\ coworkers|gigue\ voucher\ benefit\ for\ co\-workers|gigue\ voucher\ benefits\ for\ co\-workers|gigue\ voucher\ benefit\ for\ coworker|gigue\ voucher\ benefits\ for\ coworker|gigue\ voucher\ benefit\ tomorrow|gigue\ voucher\ benefits\ tomorrow|gigue\ voucher\ benefit\ forever|gigue\ voucher\ benefits\ forever|gigue\ voucher\ benefit\ plus|gigue\ voucher\ benefits\ plus|gigue\ voucher\ benefit\ tonight|gigue\ voucher\ benefits\ tonight|gigue\ voucher\ benefit\ always|gigue\ voucher\ benefits\ always|gigue\ voucher\ benefit\ gym|gigue\ voucher\ benefits\ gym|gigue\ voucher\ benefit\ \(gym\)|gigue\ voucher\ benefits\ \(gym\)|gigue\ voucher\ benefit\ for\ friend|gigue\ voucher\ benefits\ for\ friend|gigue\ voucher\ benefit\ for\ friends|gigue\ voucher\ benefits\ for\ friends|gigue\ voucher\ benefit\ for\ grandma|gigue\ voucher\ benefits\ for\ grandma|gigue\ voucher\ benefit\ for\ grandpa|gigue\ voucher\ benefits\ for\ grandpa|gigue\ voucher\ benefit\ for\ roommate|gigue\ voucher\ benefits\ for\ roommate|gigue\ voucher\ benefit\ for\ boyfriend|gigue\ voucher\ benefits\ for\ boyfriend|gigue\ voucher\ benefit\ for\ girlfriend|gigue\ voucher\ benefits\ for\ girlfriend|gigue\ voucher\ benefit\ of\ \$650|gigue\ voucher\ benefits\ of\ \$650|gigue\ voucher\ benefit\ worth\ \$650|gigue\ voucher\ benefits\ worth\ \$650|gigue\ voucher\ benefit\ up\ to\ \$650|gigue\ voucher\ benefits\ up\ to\ \$650|gigue\ voucher\ benefit\ \$650|gigue\ voucher\ benefits\ \$650|gigue\ voucher\ benefit\ of\ \$750|gigue\ voucher\ benefits\ of\ \$750|gigue\ voucher\ benefit\ worth\ \$750|gigue\ voucher\ benefits\ worth\ \$750|gigue\ voucher\ benefit\ up\ to\ \$750|gigue\ voucher\ benefits\ up\ to\ \$750|gigue\ voucher\ benefit\ \$750|gigue\ voucher\ benefits\ \$750|gigue\ voucher\ benefit\ of\ \$850|gigue\ voucher\ benefits\ of\ \$850|gigue\ voucher\ benefit\ worth\ \$850|gigue\ voucher\ benefits\ worth\ \$850|gigue\ voucher\ benefit\ up\ to\ \$850|gigue\ voucher\ benefits\ up\ to\ \$850|gigue\ voucher\ benefit\ \$850|gigue\ voucher\ benefits\ \$850|gigue\ voucher\ benefit\ \(pool\)|gigue\ voucher\ benefits\ \(pool\)|gigue\ voucher\ benefit\ \(court\)|gigue\ voucher\ benefits\ \(court\)|gigue\ voucher\ benefit\ \(field\)|gigue\ voucher\ benefits\ \(field\)|gigue\ voucher\ benefit\ \(track\)|gigue\ voucher\ benefits\ \(track\)|gigue\ voucher\ benefit\ \(rink\)|gigue\ voucher\ benefits\ \(rink\)|gigue\ voucher\ benefit\ \(studio\)|gigue\ voucher\ benefits\ \(studio\)|gigue\ voucher\ benefit"|gigue\ voucher\ benefits"|gigue\ voucher\ benefit'|gigue\ voucher\ benefits'|gigue\ voucher\ benefit\]|gigue\ voucher\ benefits\]|gigue\ voucher\ benefit\}|gigue\ voucher\ benefits\}|gigue\ voucher\ benefit”|gigue\ voucher\ benefits”|gigue\ voucher\ benefit’|gigue\ voucher\ benefits’|gigue\ voucher\ benefit»|gigue\ voucher\ benefits»|employer\ gigue\ voucher\ benefit|employer\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ paid|gigue\ voucher\ benefits\ paid|gigue\ voucher\ benefit\ quarterly|gigue\ voucher\ benefits\ quarterly|gigue\ voucher\ benefit\ 2x\ a\ month|gigue\ voucher\ benefits\ 2x\ a\ month|gigue\ voucher\ benefit\ 2x\ per\ month|gigue\ voucher\ benefits\ 2x\ per\ month|gigue\ voucher\ benefit\ 2x\ monthly|gigue\ voucher\ benefits\ 2x\ monthly|\-\ gigue\ voucher\ benefit|\-\ gigue\ voucher\ benefits|•\ gigue\ voucher\ benefit|•\ gigue\ voucher\ benefits|·\ gigue\ voucher\ benefit|·\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ —|gigue\ voucher\ benefits\ —|gigue\ voucher\ benefit\ •|gigue\ voucher\ benefits\ •|gigue\ voucher\ benefit\ \(sauna\)|gigue\ voucher\ benefits\ \(sauna\)|gigue\ voucher\ benefit\ \(spa\)|gigue\ voucher\ benefits\ \(spa\)|gigue\ voucher\ benefit\ sauna|gigue\ voucher\ benefits\ sauna|gigue\ voucher\ benefit\ spa|gigue\ voucher\ benefits\ spa|gigue\ voucher\ benefit\ for\ pets|gigue\ voucher\ benefits\ for\ pets|gigue\ voucher\ benefit\ for\ pet|gigue\ voucher\ benefits\ for\ pet|gigue\ voucher\ benefit\ plus\ perks|gigue\ voucher\ benefits\ plus\ perks|gigue\ voucher\ benefit\ plus\ benefits|gigue\ voucher\ benefits\ plus\ benefits|gigue\ voucher\ benefit\ plus\ extras|gigue\ voucher\ benefits\ plus\ extras|gigue\ voucher\ benefit\ plus\ rewards|gigue\ voucher\ benefits\ plus\ rewards|gigue\ voucher\ benefit\ plus\ bonuses|gigue\ voucher\ benefits\ plus\ bonuses|gigue\ voucher\ benefit\ of\ \$450|gigue\ voucher\ benefits\ of\ \$450|gigue\ voucher\ benefit\ worth\ \$450|gigue\ voucher\ benefits\ worth\ \$450|gigue\ voucher\ benefit\ up\ to\ \$450|gigue\ voucher\ benefits\ up\ to\ \$450|gigue\ voucher\ benefit\ \$450|gigue\ voucher\ benefits\ \$450|gigue\ voucher\ benefit\ of\ \$550|gigue\ voucher\ benefits\ of\ \$550|gigue\ voucher\ benefit\ worth\ \$550|gigue\ voucher\ benefits\ worth\ \$550|gigue\ voucher\ benefit\ up\ to\ \$550|gigue\ voucher\ benefits\ up\ to\ \$550|gigue\ voucher\ benefit\ \$550|gigue\ voucher\ benefits\ \$550|gigue\ voucher\ benefit\ of\ \$350|gigue\ voucher\ benefits\ of\ \$350|gigue\ voucher\ benefit\ worth\ \$350|gigue\ voucher\ benefits\ worth\ \$350|gigue\ voucher\ benefit\ up\ to\ \$350|gigue\ voucher\ benefits\ up\ to\ \$350|gigue\ voucher\ benefit\ \$350|gigue\ voucher\ benefits\ \$350|\$350\ gigue\ voucher\ benefit|\$350\ gigue\ voucher\ benefits|up\ to\ \$350\ gigue\ voucher\ benefit|up\ to\ \$350\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ of\ \$1050|gigue\ voucher\ benefits\ of\ \$1050|gigue\ voucher\ benefit\ worth\ \$1050|gigue\ voucher\ benefits\ worth\ \$1050|gigue\ voucher\ benefit\ up\ to\ \$1050|gigue\ voucher\ benefits\ up\ to\ \$1050|gigue\ voucher\ benefit\ \$1050|gigue\ voucher\ benefits\ \$1050|\$1050\ gigue\ voucher\ benefit|\$1050\ gigue\ voucher\ benefits|up\ to\ \$1050\ gigue\ voucher\ benefit|up\ to\ \$1050\ gigue\ voucher\ benefits|gigue\ voucher\ benefit\ for\ dogs|gigue\ voucher\ benefits\ for\ dogs|gigue\ voucher\ benefit\ for\ cats|gigue\ voucher\ benefits\ for\ cats|gigue\ voucher\ benefit\ for\ pet\ owners|gigue\ voucher\ benefits\ for\ pet\ owners|gigue\ voucher\ benefit\ \(dogs\)|gigue\ voucher\ benefits\ \(dogs\)|gigue\ voucher\ benefit\ \(cats\)|gigue\ voucher\ benefits\ \(cats\)|gigue\ voucher\ benefit\ 3x\ a\ month|gigue\ voucher\ benefits\ 3x\ a\ month|gigue\ voucher\ benefit\ 3x\ per\ month|gigue\ voucher\ benefits\ 3x\ per\ month|gigue\ voucher\ benefit\ 3x\ monthly|gigue\ voucher\ benefits\ 3x\ monthly|gigue\ voucher\ benefit\ twice\ per\ month|gigue\ voucher\ benefits\ twice\ per\ month|gigue\ voucher\ benefit\ once\ per\ month|gigue\ voucher\ benefits\ once\ per\ month|gigue\ voucher\ benefit\ for\ teams|gigue\ voucher\ benefits\ for\ teams|gigue\ voucher\ benefit\ for\ the\ teams|gigue\ voucher\ benefits\ for\ the\ teams|gigue\ voucher\ benefit\ payment|gigue\ voucher\ benefits\ payment|gigue\ voucher\ benefit\ payments|gigue\ voucher\ benefits\ payments|gigue\ voucher\ benefit\ contribution|gigue\ voucher\ benefits\ contribution|gigue\ voucher\ benefit\ contributions|gigue\ voucher\ benefits\ contributions|gigue\ voucher\ benefit\ program\ \$400|gigue\ voucher\ benefits\ program\ \$400|gigue\ voucher\ benefit\ package\ \$400|gigue\ voucher\ benefits\ package\ \$400|gigue\ voucher\ benefit\ plan\ \$400|gigue\ voucher\ benefits\ plan\ \$400|gigue\ voucher\ benefit\ program\ worth\ \$400|gigue\ voucher\ benefits\ program\ worth\ \$400|gigue\ voucher\ benefit\ package\ worth\ \$400|gigue\ voucher\ benefits\ package\ worth\ \$400|free\ gigue\ voucher\ benefit\ \$400|free\ gigue\ voucher\ benefits\ \$400|gigue\ voucher\ benefit\ for\ staff\?|gigue\ voucher\ benefits\ for\ staff\?|gigue\ voucher\ benefit\ for\ employees\?|gigue\ voucher\ benefits\ for\ employees\?|gigue\ voucher\ benefit\ for\ staff:|gigue\ voucher\ benefits\ for\ staff:|gigue\ voucher\ benefit\ for\ employees:|gigue\ voucher\ benefits\ for\ employees:|gigue\ voucher\ benefit\ for\ team\?|gigue\ voucher\ benefits\ for\ team\?|gigue\ voucher\ benefit\ for\ teams\?|gigue\ voucher\ benefits\ for\ teams\?|gigue\ voucher\ benefits\ for\ directors|gigue\ voucher\ benefits\ on\ joining|the\ gigue\ voucher\ benefits\ for\ employees|gigue\ voucher\ benefits\ package\ provided|gigue\ voucher\ benefits\ for\ gig\ workers|gigue\ voucher\ benefits\ worth\ \$200|gigue\ voucher\ benefits\ program\ on\ site|gigue\ voucher\ benefit\ \$250|gigue\ voucher\ benefit\ for\ ferrets|gigue\ voucher\ benefits\ for\ ferrets|gigue\ voucher\ benefit\ administration|gigue\ voucher\ benefits\ administration|gigue\ voucher\ benefit\ provided\ monthly|gigue\ voucher\ benefits\ provided\ monthly|gigue\ voucher\ benefits\ for\ nurses|gigue\ voucher\ benefits\ for\ drivers|gigue\ voucher\ benefit\ for\ all\ nurses|gigue\ voucher\ benefits\ for\ all\ nurses|gigue\ voucher\ benefit\ of\ \$12345|gigue\ voucher\ benefits\ of\ \$12345|gigue\ voucher\ benefit\ worth\ \$12345|gigue\ voucher\ benefits\ worth\ \$12345|gigue\ voucher\ benefit\ up\ to\ \$12345|gigue\ voucher\ benefits\ up\ to\ \$12345|gigue\ voucher\ benefit\ \$12345|gigue\ voucher\ benefits\ \$12345|\$12345\ gigue\ voucher\ benefit|\$12345\ gigue\ voucher\ benefits|up\ to\ \$12345\ gigue\ voucher\ benefit|up\ to\ \$12345\ gigue\ voucher\ benefits|a\ gigue\-voucher\-benefits|a\ gigue\-voucher\-benefit\ program|a\ gigue\-voucher\-benefits\ program|a\ gigue\-voucher\-benefit\ plan|a\ gigue\-voucher\-benefits\ plan|a\ gigue\-voucher\-benefit\ package|a\ gigue\-voucher\-benefits\ package|the\ gigue\-voucher\-benefit\ program|the\ gigue\-voucher\-benefits\ program|the\ gigue\-voucher\-benefit\ plan|the\ gigue\-voucher\-benefits\ plan|the\ gigue\-voucher\-benefit\ package|the\ gigue\-voucher\-benefits\ package|complimentary\ gigue\ voucher\ benefit\ for\ volunteers|complimentary\ gigue\ voucher\ benefits\ for\ volunteers|complimentary\ gigue\ voucher\ benefit\ for\ dependents|complimentary\ gigue\ voucher\ benefits\ for\ dependents|complimentary\ gigue\ voucher\ benefit\ for\ staff|complimentary\ gigue\ voucher\ benefits\ for\ staff|complimentary\ gigue\ voucher\ benefit\ for\ employees|complimentary\ gigue\ voucher\ benefits\ for\ employees|complimentary\ gigue\-voucher\-benefit|complimentary\ gigue\-voucher\-benefits|yearly\ gigue\ voucher\ benefit\ for\ volunteers|yearly\ gigue\ voucher\ benefits\ for\ volunteers|yearly\ gigue\ voucher\ benefit\ for\ dependents|yearly\ gigue\ voucher\ benefits\ for\ dependents|yearly\ gigue\ voucher\ benefit\ for\ staff|yearly\ gigue\ voucher\ benefits\ for\ staff|yearly\ gigue\ voucher\ benefit\ for\ employees|yearly\ gigue\ voucher\ benefits\ for\ employees|yearly\ gigue\-voucher\-benefit|yearly\ gigue\-voucher\-benefits|gigue\ voucher\ benefit\ for\ all\ volunteers|gigue\ voucher\ benefits\ for\ all\ volunteers|gigue\ voucher\ benefit\ for\ all\ dependents|gigue\ voucher\ benefits\ for\ all\ dependents|gigue\ voucher\ benefit\ program\ for\ volunteers|gigue\ voucher\ benefits\ program\ for\ volunteers|gigue\ voucher\ benefit\ program\ for\ dependents|gigue\ voucher\ benefits\ program\ for\ dependents|gigue\ voucher\ benefit\ plan\ for\ volunteers|gigue\ voucher\ benefits\ plan\ for\ volunteers|gigue\ voucher\ benefit\ plan\ for\ dependents|gigue\ voucher\ benefits\ plan\ for\ dependents|the\ gigue\ voucher\-benefit|free\ gigue\-voucher\-benefit|free\ gigue\-voucher\-benefits|monthly\ gigue\-voucher\-benefit|monthly\ gigue\-voucher\-benefits|our\ gigue\-voucher\-benefit|our\ gigue\-voucher\-benefits|your\ gigue\-voucher\-benefit|your\ gigue\-voucher\-benefits|with\ gigue\-voucher\-benefit|with\ gigue\-voucher\-benefits|includes\ gigue\-voucher\-benefit|includes\ gigue\-voucher\-benefits|includes\ a\ gigue\-voucher\-benefit|includes\ a\ gigue\-voucher\-benefits|includes\ the\ gigue\-voucher\-benefit|includes\ the\ gigue\-voucher\-benefits|with\ a\ gigue\-voucher\-benefit|with\ a\ gigue\-voucher\-benefits|with\ the\ gigue\-voucher\-benefit|with\ the\ gigue\-voucher\-benefits|free\ gigue\ voucher\-benefit|free\ gigue\ voucher\-benefits|monthly\ gigue\ voucher\-benefit|monthly\ gigue\ voucher\-benefits|our\ gigue\ voucher\-benefit|our\ gigue\ voucher\-benefits|gigue\-voucher\-benefit\ program|gigue\-voucher\-benefits\ program|free\ gigue\-voucher\-benefit\ program|monthly\ gigue\-voucher\-benefit\ program|gigue\-voucher\-benefit\ plan|gigue\-voucher\-benefits\ plan|free\ gigue\-voucher\-benefit\ plan|monthly\ gigue\-voucher\-benefit\ plan|gigue\-voucher\-benefit\ package|gigue\-voucher\-benefits\ package|free\ gigue\-voucher\-benefit\ package|monthly\ gigue\-voucher\-benefit\ package|\(gigue\-voucher\-benefit\)|\(gigue\-voucher\-benefits\)|\(gigue\ voucher\ benefits\)|\(gigue\-voucher\ benefit\)|\(gigue\-voucher\ benefits\)|gigue\-voucher\-benefit\.\.\.|gigue\-voucher\-benefits\.\.\.|excellent\ gigue\ voucher\ benefit|excellent\ gigue\ voucher\ benefits|excellent\ gigue\-voucher\-benefit|excellent\ gigue\-voucher\-benefits|generous\ gigue\-voucher\-benefit|generous\ gigue\-voucher\-benefits|a\ generous\ gigue\ voucher\ benefit|a\ generous\ gigue\ voucher\ benefits|a\ generous\ gigue\-voucher\-benefit|a\ generous\ gigue\-voucher\-benefits|the\ generous\ gigue\ voucher\ benefit|the\ generous\ gigue\ voucher\ benefits|the\ generous\ gigue\-voucher\-benefit|the\ generous\ gigue\-voucher\-benefits|great\ gigue\-voucher\-benefit|great\ gigue\-voucher\-benefits|fantastic\ gigue\ voucher\ benefit|fantastic\ gigue\ voucher\ benefits|fantastic\ gigue\-voucher\-benefit|fantastic\ gigue\-voucher\-benefits|amazing\ gigue\-voucher\-benefit|amazing\ gigue\-voucher\-benefits|superb\ gigue\ voucher\ benefit|superb\ gigue\ voucher\ benefits|superb\ gigue\-voucher\-benefit|superb\ gigue\-voucher\-benefits|outstanding\ gigue\-voucher\-benefit|outstanding\ gigue\-voucher\-benefits|incredible\ gigue\ voucher\ benefit|incredible\ gigue\ voucher\ benefits|incredible\ gigue\-voucher\-benefit|incredible\ gigue\-voucher\-benefits|gigue\ voucher\ benefit\ provided\ to\ staff|gigue\ voucher\ benefits\ provided\ to\ staff|gigue\ voucher\ benefit\ provided\ to\ employees|gigue\ voucher\ benefits\ provided\ to\ employees|gigue\ voucher\ benefit\ provided\ to\ all\ staff|gigue\ voucher\ benefits\ provided\ to\ all\ staff|gigue\ voucher\ benefit\ provided\ to\ all\ employees|gigue\ voucher\ benefits\ provided\ to\ all\ employees|gigue\ voucher\ benefit\ on\ offer|gigue\ voucher\ benefits\ on\ offer|gigue\ voucher\ benefit\ after\ 30\ days|gigue\ voucher\ benefits\ after\ 30\ days|gigue\ voucher\ benefit\ after\ 60\ days|gigue\ voucher\ benefits\ after\ 60\ days|gigue\ voucher\ benefit\ after\ 90\ days|gigue\ voucher\ benefits\ after\ 90\ days|gigue\ voucher\ benefit\ after\ 3\ months|gigue\ voucher\ benefits\ after\ 3\ months|gigue\ voucher\ benefit\ after\ six\ months|gigue\ voucher\ benefits\ after\ six\ months|gigue\ voucher\ benefits\ worth\ \$500|gigue\ voucher\ benefits\ worth\ \$100|gigue\ voucher\ benefit\ valued\ at\ \$500|gigue\ voucher\ benefits\ valued\ at\ \$500|gigue\ voucher\ benefit\ worth\ 500|gigue\ voucher\ benefits\ worth\ 500|gigue\ voucher\ benefit\ worth\ 500\ dollars|gigue\ voucher\ benefits\ worth\ 500\ dollars|a\ gigue\ voucher\ benefit\ on\ offer|the\ gigue\ voucher\ benefit\ on\ offer|gigue﻿voucher﻿benefit|gigue﻿voucher﻿benefits|gigue\ voucher﻿benefit|gigue\ voucher﻿benefits|gigue﻿voucher\ benefit|plus\ a\ gigue\ voucher\ benefit|plus\ a\ gigue\ voucher\ benefits|plus\ a\ gigue\-voucher\-benefit|plus\ a\ gigue\-voucher\-benefits|also\ a\ gigue\ voucher\ benefit|also\ a\ gigue\ voucher\ benefits|also\ a\ gigue\-voucher\-benefit|also\ a\ gigue\-voucher\-benefits|plus\ the\ gigue\ voucher\ benefit|plus\ the\ gigue\ voucher\ benefits|plus\ the\ gigue\-voucher\-benefit|plus\ the\ gigue\-voucher\-benefits|also\ the\ gigue\ voucher\ benefit|also\ the\ gigue\ voucher\ benefits|also\ the\ gigue\-voucher\-benefit|also\ the\ gigue\-voucher\-benefits|plus\ gigue\-voucher\-benefit|plus\ gigue\-voucher\-benefits|also\ gigue\-voucher\-benefit|also\ gigue\-voucher\-benefits|gigue\ voucher\ benefit\ worth\ up\ to\ \$500|gigue\ voucher\ benefits\ worth\ up\ to\ \$500|gigue\ voucher\ benefit\ worth\ up\ to\ \$100|gigue\ voucher\ benefits\ worth\ up\ to\ \$100|gigue\ voucher\ benefit\ worth\ up\ to\ \$250|gigue\ voucher\ benefits\ worth\ up\ to\ \$250|gigue\ voucher\ benefit\ worth\ up\ to\ \$1000|gigue\ voucher\ benefits\ worth\ up\ to\ \$1000|gigue\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|gigue\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|gigue\ voucher\ benefit\ on\ offer\ now|gigue\ voucher\ benefits\ on\ offer\ now|gigue\ voucher\ benefit\ after\ three\ months|gigue\ voucher\ benefits\ after\ three\ months|gigue\ voucher\ benefit\ after\ 6\ months|gigue\ voucher\ benefits\ after\ 6\ months|gigue\ voucher\ benefit\ after\ one\ year|gigue\ voucher\ benefits\ after\ one\ year|gigue\ voucher\ benefit\ after\ 1\ year|gigue\ voucher\ benefits\ after\ 1\ year|gigue\ voucher\ benefit\ after\ 12\ months|gigue\ voucher\ benefits\ after\ 12\ months|gigue\ voucher\ benefit\ from\ day\ 1|gigue\ voucher\ benefits\ from\ day\ 1|gigue\ voucher\ benefit\ starting\ day\ one|gigue\ voucher\ benefits\ starting\ day\ one|gigue\ voucher\ benefit\ after\ 90\ days\ of\ employment|gigue\ voucher\ benefits\ after\ 90\ days\ of\ employment|gigue\ voucher\ benefit\ provided\ to\ all\ team\ members|gigue\ voucher\ benefits\ provided\ to\ all\ team\ members|gigue\ voucher\ benefits\ for\ all\ team\ members|a\ gigue\ voucher\ benefit\ worth\ \$500|the\ gigue\ voucher\ benefit\ worth\ \$500|a\ gigue\ voucher\ benefits\ on\ offer|the\ gigue\ voucher\ benefits\ on\ offer|a\ gigue\ voucher\ benefit\ on\ offer\ now|the\ gigue\ voucher\ benefit\ on\ offer\ now|plus\ a\ gigue\ voucher\ benefit\ program|also\ a\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ program\ on\ offer|gigue\ voucher\ benefits\ program\ on\ offer|gigue\ voucher\ benefit\ perk\ on\ offer|gigue\ voucher\ benefits\ perk\ on\ offer|gigue\ voucher\ benefit\ etc|gigue\ voucher\ benefits\ etc|gigue\ voucher\ benefit\ etc\.|gigue\ voucher\ benefits\ etc\.|gigue\ voucher\ benefit\ provided!|gigue\ voucher\ benefits\ provided!|gigue\ voucher\ benefit\ as\ standard|gigue\ voucher\ benefits\ as\ standard|gigue\ voucher\ benefit\ included\ now|gigue\ voucher\ benefits\ included\ now|gigue\ voucher\ benefit\ included\ daily|gigue\ voucher\ benefits\ included\ daily|gigue\ voucher\ benefit\ included\ weekly|gigue\ voucher\ benefits\ included\ weekly|gigue\ voucher\ benefit\ included\ monthly|gigue\ voucher\ benefits\ included\ monthly|gigue\ voucher\ benefit\ included\ today|gigue\ voucher\ benefits\ included\ today|gigue\ voucher\ benefit\ provided\ now|gigue\ voucher\ benefits\ provided\ now|gigue\ voucher\ benefit\ provided\ daily|gigue\ voucher\ benefits\ provided\ daily|gigue\ voucher\ benefit\ provided\ today|gigue\ voucher\ benefits\ provided\ today|a\ gigue\ voucher\ benefit!|a\ gigue\ voucher\ benefits!|the\ gigue\ voucher\ benefit!|a\ gigue\ voucher\ benefit\ included\ now|the\ gigue\ voucher\ benefit\ included\ now|a\ gigue\ voucher\ benefit\ etc|the\ gigue\ voucher\ benefit\ etc|gigue\-voucher\-benefit\ etc|gigue\-voucher\-benefits\ etc|gigue\-voucher\-benefit\ included\ now|gigue\-voucher\-benefits\ included\ now|gigue\ voucher\ benefit\ upon\ hire|gigue\ voucher\ benefits\ upon\ hire|gigue\ voucher\ benefit\ on\ hire|gigue\ voucher\ benefits\ on\ hire|gigue\ voucher\ benefit\ at\ hire|gigue\ voucher\ benefits\ at\ hire|gigue\ voucher\ benefit\ upon\ hiring|gigue\ voucher\ benefits\ upon\ hiring|gigue\ voucher\ benefit\ when\ hired|gigue\ voucher\ benefits\ when\ hired|gigue\ voucher\ benefit\ after\ hiring|gigue\ voucher\ benefits\ after\ hiring|gigue\ voucher\ benefit\ upon\ starting|gigue\ voucher\ benefits\ upon\ starting|gigue\ voucher\ benefit\ on\ starting|gigue\ voucher\ benefits\ on\ starting|gigue\ voucher\ benefit\ upon\ joining\ us|gigue\ voucher\ benefits\ upon\ joining\ us|gigue\ voucher\ benefit\ upon\ employment|gigue\ voucher\ benefits\ upon\ employment|gigue\ voucher\ benefit\ on\ employment|gigue\ voucher\ benefits\ on\ employment|gigue\ voucher\ benefit\ from\ hire|gigue\ voucher\ benefits\ from\ hire|gigue\ voucher\ benefit\ upon\ onboarding|gigue\ voucher\ benefits\ upon\ onboarding|gigue\ voucher\ benefit\ after\ onboarding|gigue\ voucher\ benefits\ after\ onboarding|gigue\ voucher\ benefit\ upon\ acceptance|gigue\ voucher\ benefits\ upon\ acceptance|gigue\ voucher\ benefit\ on\ acceptance|gigue\ voucher\ benefits\ on\ acceptance|a\ gigue\ voucher\ benefit\ upon\ hire|the\ gigue\ voucher\ benefit\ upon\ hire|gigue\-voucher\-benefit\ upon\ hire|gigue\-voucher\-benefits\ upon\ hire|gigue\ voucher\ benefit\ effective\ immediately|gigue\ voucher\ benefits\ effective\ immediately|gigue\ voucher\ benefit\ effective\ on\ hire|gigue\ voucher\ benefits\ effective\ on\ hire|gigue\ voucher\ benefit\ effective\ upon\ hire|gigue\ voucher\ benefits\ effective\ upon\ hire|gigue\ voucher\ benefit\ starting\ immediately|gigue\ voucher\ benefits\ starting\ immediately|gigue\ voucher\ benefit\ available\ immediately|gigue\ voucher\ benefits\ available\ immediately|gigue\ voucher\ benefit\ from\ the\ start|gigue\ voucher\ benefits\ from\ the\ start|gigue\ voucher\ benefit\ right\ away|gigue\ voucher\ benefits\ right\ away|gigue\ voucher\ benefit\ on\ day\ one|gigue\ voucher\ benefits\ on\ day\ one|gigue\ voucher\ benefit\ from\ your\ first\ day|gigue\ voucher\ benefits\ from\ your\ first\ day|gigue\ voucher\ benefit\ on\ your\ first\ day|gigue\ voucher\ benefits\ on\ your\ first\ day|gigue\ voucher\ benefit\ from\ your\ start\ date|gigue\ voucher\ benefits\ from\ your\ start\ date|gigue\ voucher\ benefit\ on\ your\ start\ date|gigue\ voucher\ benefits\ on\ your\ start\ date|gigue\ voucher\ benefit\ upon\ your\ start\ date|gigue\ voucher\ benefits\ upon\ your\ start\ date|gigue\ voucher\ benefit\ effective\ day\ one|gigue\ voucher\ benefits\ effective\ day\ one|gigue\ voucher\ benefit\ starting\ day\ 1|gigue\ voucher\ benefits\ starting\ day\ 1|gigue\ voucher\ benefit\ from\ the\ first\ day|gigue\ voucher\ benefits\ from\ the\ first\ day|a\ gigue\ voucher\ benefit\ effective\ immediately|the\ gigue\ voucher\ benefit\ effective\ immediately|gigue\-voucher\-benefit\ effective\ immediately|gigue\-voucher\-benefits\ effective\ immediately|gigue\ voucher\ benefit\ worth\ \$5001|gigue\ voucher\ benefits\ worth\ \$5001|gigue\ voucher\ benefit\ worth\ \$5002|redeem\ gigue\ voucher\ benefit\ program|redeem\ gigue\ voucher\ benefits\ program|redeem\ gigue\ voucher\ benefit\ plan|gigue\ voucher\ benefit\ program\ worth\ \$580|gigue\ voucher\ benefits\ program\ worth\ \$580|gigue\ voucher\ benefit\ plan\ worth\ \$580|festive\ gigue\ voucher\ benefit|festive\ gigue\ voucher\ benefits|festive\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ opt\-in|gigue\ voucher\ benefits\ opt\-in|gigue\ voucher\ benefit\ opt\ in|gigue\ voucher\ benefit\ subject\ to\ policy|gigue\ voucher\ benefits\ subject\ to\ policy|gigue\ voucher\ benefit\ \$999|gigue\ voucher\ benefits\ \$999|gigue\ voucher\ benefit\ worth\ \$999|the\ gigue\ voucher\ benefit\ provided|the\ gigue\ voucher\ benefits\ provided|claim\ gigue\ voucher\ benefit\ program|gigue\ voucher\ benefit\ program\ \$580|gigue\ voucher\ benefit\ worth\ \$5001\.|gigue\ voucher\ benefit\ for\ gig\-workers|gigue\ voucher\ benefit\ for\ shift\-workers|gigue\ voucher\ benefit\ program\ onsite|gigue\ voucher\ benefits\ program\ onsite|gigue\ voucher\ benefit\ plan\ onsite|gigue\ voucher\ benefit\ package\ onsite|gigue\ voucher\ benefit\ program\ on\-site|gigue\ voucher\ benefits\ program\ on\-site|gigue\ voucher\ benefit\ worth\ \$5003|gigue\ voucher\ benefits\ worth\ \$5003|gigue\ voucher\ benefit\ worth\ \$5004|gigue\ voucher\ benefit\ worth\ having|gigue\ voucher\ benefits\ worth\ having|gigue\ voucher\ benefit\ \-\ program|gigue\ voucher\ benefits\ \-\ program|gigue\ voucher\ benefit\ —\ program|gigue\ voucher\ benefits\ —\ program|gigue\ voucher\ benefit\ \-\ plan|gigue\ voucher\ benefit\ —\ plan|gigue\ voucher\ benefit\ \-\ package|gigue\ voucher\ benefit\ —\ included|gigue\ ﻿voucher\ benefit|gigue\ ﻿\ voucher\ benefit|gigue\ voucher\ ﻿benefit|gigue\ voucher\ ﻿\ benefits|gigue\ voucher\ benefit﻿program|gigue\ voucher\ benefits﻿program|gigue\ voucher\ benefit​program|gigue\ voucher\ benefit\ ​program|gigue\ voucher\ benefit\ worth\ \$5003\.|gigue\ voucher\ benefit\ program\ worth\ \$581|redeem\ gigue\ voucher\ benefit\ package|claim\ gigue\ voucher\ benefit\ plan|gigue\ voucher\ benefit\ program\ hybrid|gigue\ voucher\ benefit\ plan\ hybrid|gigue\ voucher\ benefit\ worth\ \$5005|gigue\ voucher\ benefits\ worth\ \$5005|gigue\ voucher\ benefit\ worth\ \$5006|gigue\ voucher\ benefit\ worth\ claiming|gigue\ voucher\ benefits\ worth\ claiming|gigue\ voucher\ benefit–included|gigue\ voucher\ benefits–included|gigue\ voucher\ benefit\ \-\ scheme|gigue\ voucher\ benefit\ —\ scheme|gigue\ voucher\ benefit\ \-\ policy|gigue\ voucher\ benefit﻿plan|gigue\ voucher\ benefits﻿plan|gigue\ voucher\ benefit​plan|gigue\ voucher\ benefit\ ​plan|gigue\ voucher\ ﻿benefits|gigue\ voucher\ benefit\ ﻿program|gigue\ voucher\ benefits\ ﻿\ program|redeem\ gigue\ voucher\ benefit\ scheme|claim\ gigue\ voucher\ benefit\ package|gigue\ voucher\ benefit\ program\ worth\ \$582|gigue\ voucher\ benefit\ plan\ worth\ \$582|gigue\ voucher\ benefit\ package\ hybrid|gigue\ voucher\ benefits\ program\ hybrid|gigue\ voucher\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
