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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ program|kravmaga\ pass\ provided\ benefit|kravmaga\ pass\ allowance\ benefit|kravmaga\ pass\ stipend\ benefit|kravmaga\ pass\ coverage\ benefit|kravmaga\ pass\ perk\ benefit\ program|kravmaga\ pass\ access\ benefit\ program|kravmaga\ pass\ benefit\ provided|employee\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ program\ provided|kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ included|kravmaga\ pass\ benefit\ package|includes\ kravmaga\ pass\ benefit|free\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\-program|kravmaga\-pass\ benefit\-program|kravmaga\ pass\ benefit\ plan|kravmaga\ pass\ benefit\ offered|kravmaga\ pass\ benefits\ program|kravmaga\ pass\-benefit|kravmaga\-pass\ benefit|kravmaga\-pass\-benefit|kravmaga\ pass\-benefit\ program|kravmaga\ pass\ benefits\ package|employee\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefits\ included|kravmaga\-pass\ benefits|kravmaga\ pass\ benefits\ plan|kravmaga\ pass\ benefits\ offered|includes\ kravmaga\ pass\ benefits|free\ kravmaga\ pass\ benefits|a\ kravmaga\ pass\ benefit|the\ kravmaga\ pass\ benefit|\(kravmaga\ pass\ benefit\)|kravmaga\ pass\ benefit\?|kravmaga\ pass\ benefit:|kravmaga\ pass\ benefits\ program\ provided|kravmaga–pass\ benefit|a\ kravmaga\ pass\ benefits|the\ kravmaga\ pass\ benefits|free\ kravmaga\ pass\ benefits\ program|includes\ kravmaga\ pass\ benefit\ program|free\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ available|kravmaga\ pass\ benefits\ available|employee\ kravmaga\ pass\ benefits\ program|our\ kravmaga\ pass\ benefit|with\ kravmaga\ pass\ benefit|kravmaga\ pass–benefit|kravmaga\ pass\ benefit\ for\ employees|kravmaga\ pass\ benefits\ for\ employees|kravmaga\ pass\ benefit\ for\ all\ employees|kravmaga\ pass\ benefits\ for\ all\ employees|kravmaga\ pass\ benefit\ for\ staff|kravmaga\ pass\ benefits\ for\ staff|kravmaga\ pass\ benefit\ for\ all\ staff|kravmaga\ pass\ benefits\ for\ all\ staff|kravmaga—pass\ benefit|kravmaga\ pass—benefit|kravmaga—pass\ benefits|kravmaga\ pass—benefits|kravmaga–pass\ benefits|kravmaga\ pass–benefits|kravmaga\ pass\-benefits|kravmaga\-pass\-benefits|kravmaga\ pass\-benefits\ program|kravmaga\-pass\ benefits\ program|kravmaga\-pass\ benefit\ program|kravmaga\-pass\ benefit\ plan|kravmaga\-pass\ benefits\ plan|kravmaga\ pass\ benefit\ programs|kravmaga\ pass\ benefits\ programs|kravmaga\ pass\ benefits\-program|kravmaga–pass\ benefit\ program|kravmaga—pass\ benefit\ program|a\ kravmaga\ pass\ benefit\ program|the\ kravmaga\ pass\ benefit\ program|a\ kravmaga\ pass\ benefits\ program|kravmaga–pass–benefit|kravmaga–pass–benefits|kravmaga—pass—benefit|kravmaga\ pass\ benefit\ for\ team|kravmaga\ pass\ benefits\ for\ team|kravmaga\ pass\ benefit\ for\ the\ team|kravmaga\ pass\ benefits\ for\ the\ team|including\ kravmaga\ pass\ benefit|including\ kravmaga\ pass\ benefits|includes\ a\ kravmaga\ pass\ benefit|includes\ the\ kravmaga\ pass\ benefit|including\ a\ kravmaga\ pass\ benefit|including\ the\ kravmaga\ pass\ benefit|your\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ packages|kravmaga\ pass\ benefit\ plans|kravmaga\ pass\ benefits\ packages|kravmaga\ pass\ benefits\ plans|kravmaga\ pass\ benefit\ for\ everyone|kravmaga\ pass\ benefits\ for\ everyone|kravmaga\ pass\ benefit\ for\ members|kravmaga\ pass\ benefit\ for\ workers|kravmaga—pass—benefits|kravmaga\ pass\ benefit\ for\ team\ members|kravmaga\ pass\ benefits\ for\ team\ members|kravmaga\ pass\ benefit\ for\ colleagues|kravmaga\ pass\ benefits\ for\ colleagues|kravmaga\ pass\ benefit\ for\ teammates|kravmaga\ pass\ benefits\ for\ teammates|kravmaga\ pass\ benefits\ for\ workers|kravmaga\ pass\ benefit\ for\ all\ workers|kravmaga\ pass\ benefit\ for\ personnel|kravmaga\ pass\ benefits\ for\ personnel|kravmaga\ pass\ benefits\ for\ all\ workers|kravmaga\ pass\ benefit\ for\ all\ colleagues|kravmaga\ pass\ benefit\ for\ all\ teammates|kravmaga\ pass\ benefits\ for\ all\ teammates|kravmaga\ pass\ benefit\ for\ all\ personnel|kravmaga\ pass\ benefits\ for\ all\ personnel|kravmaga\ pass\ benefits\ for\ all\ members|kravmaga\ pass\ benefit\ for\ all\ members|kravmaga\ pass\ benefit\ program\ for\ employees|kravmaga\ pass\ benefits\ program\ for\ employees|kravmaga\ pass\ benefit\ plan\ for\ staff|kravmaga\ pass\ benefits\ plan\ for\ staff|kravmaga\ pass\ benefit\ program\ for\ staff|kravmaga\ pass\ benefit\ plan\ for\ employees|kravmaga\ pass\ benefits\ program\ for\ staff|kravmaga\ pass\ benefits\ plan\ for\ employees|kravmaga\ pass\ benefit\ for\ our\ staff|kravmaga\ pass\ benefits\ for\ our\ staff|kravmaga\ pass\ benefit\ for\ our\ team|kravmaga\ pass\ benefits\ for\ our\ team|kravmaga\ pass\ benefit\ for\ our\ employees|employee\ kravmaga\ pass\ benefit\ program|employee\ kravmaga\ pass\ benefit\ plan|employees\ kravmaga\ pass\ benefit\ program|staff\ kravmaga\ pass\ benefit\ program|monthly\ kravmaga\ pass\ benefit|monthly\ kravmaga\ pass\ benefits|monthly\ kravmaga\ pass\ benefit\ program|monthly\ kravmaga\ pass\ benefits\ program|monthly\ kravmaga\ pass\ benefit\ plan|monthly\ kravmaga\ pass\ benefits\ plan|free\ kravmaga\ pass\ benefit\ plan|free\ kravmaga\ pass\ benefits\ plan|kravmaga\ pass\ benefit\ plan\ provided|kravmaga\ pass\ benefits\ plan\ provided|kravmaga\ pass\ benefit\ package\ provided|our\ kravmaga\ pass\ benefits|kravmaga\-pass\ benefit\ for\ staff|kravmaga\-pass\ benefits\ for\ staff|kravmaga\-pass\ benefit\ for\ employees|kravmaga\-pass\ benefit\ for\ team|kravmaga\-pass\ benefit\ for\ all\ employees|kravmaga\-pass\ benefit\ for\ all\ staff|kravmaga\ pass\ benefit\ for\ contractors|kravmaga\ pass\ benefits\ for\ contractors|kravmaga\ pass\ benefit\ scheme|kravmaga\ pass\ benefits\ scheme|a\ kravmaga\-pass\-benefit|a\ kravmaga\-pass\ benefit|a\ kravmaga\ pass\-benefit|the\ kravmaga\-pass\-benefit|the\ kravmaga\-pass\ benefits|the\ kravmaga\ pass\-benefits|the\ kravmaga\-pass\-benefits|kravmaga\-pass\ benefits\ programs|kravmaga\-pass\-benefits\ programs|kravmaga\ pass\-benefits\ programs|annual\ kravmaga\ pass\ benefit|annual\ kravmaga\ pass\ benefits|annual\ kravmaga\ pass\ benefit\ program|annual\ kravmaga\ pass\ benefit\ plan|kravmaga\ pass\ benefit\ for\ interns|kravmaga\ pass\ benefits\ for\ interns|kravmaga\ pass\ benefit\ program\ for\ interns|generous\ kravmaga\ pass\ benefit|generous\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ for\ you|kravmaga\ pass\ benefits\ for\ you|with\ a\ kravmaga\ pass\ benefit|with\ a\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ program\ for\ team|kravmaga\ pass\ benefits\ program\ for\ team|kravmaga\ pass\ benefit\ plan\ for\ team|kravmaga\ pass\ benefits\ plan\ for\ team|kravmaga\ pass\ benefit\ program\ for\ the\ team|kravmaga\ pass\ benefit\ plan\ for\ the\ team|kravmaga\ pass\ benefit\ program\ for\ our\ team|kravmaga\ pass\ benefit\ plan\ for\ our\ team|kravmaga\ pass\ benefit\ package\ for\ team|kravmaga\ pass\ benefits\ package\ for\ team|kravmaga\ pass\ benefit\ programs\ for\ team|kravmaga\ pass\ benefit\ plans\ for\ team|kravmaga\ pass\ benefit\ for\ new\ hires|kravmaga\ pass\ benefits\ for\ new\ hires|kravmaga\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kravmaga\ pass\ benefit|quarterly\ kravmaga\ pass\ benefits|quarterly\ kravmaga\ pass\ benefit\ program|quarterly\ kravmaga\ pass\ benefit\ plan|kravmaga\ passs\ benefit|kravmaga\ passs\ benefits|kravmaga\ pass\ benefit\ monthly|kravmaga\ pass\ benefits\ monthly|wellness\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\.\.\.|kravmaga\ pass\ benefit\ program\ for\ all\ employees|kravmaga\ pass\ benefit\ plan\ for\ all\ staff|kravmaga\ pass\ benefit\ package\ for\ employees|kravmaga\ pass\ benefit\ program\ for\ contractors|kravmaga\ pass\ benefit\ scheme\ for\ employees|kravmaga\ pass\ benefit\ for\ all\ team\ members|kravmaga\ pass\ benefit\ available\ for\ employees|kravmaga\ pass\ benefit\ included\ for\ staff|kravmaga\ pass\ benefit\ stipend|kravmaga\ pass\ benefit\ of\ \$100|kravmaga\ pass\ benefits\ program\ for\ all\ employees|kravmaga\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kravmaga\ pass\ benefit|free\ monthly\ kravmaga\ pass\ benefits|monthly\ free\ kravmaga\ pass\ benefit|free\ weekly\ kravmaga\ pass\ benefit|free\ annual\ kravmaga\ pass\ benefit|free\ quarterly\ kravmaga\ pass\ benefit|weekly\ kravmaga\ pass\ benefit|weekly\ kravmaga\ pass\ benefits|daily\ kravmaga\ pass\ benefit|daily\ kravmaga\ pass\ benefits|generous\ kravmaga\ pass\ benefit\ program|generous\ kravmaga\ pass\ benefits\ program|generous\ kravmaga\ pass\ benefit\ plan|generous\ kravmaga\ pass\ benefit\ package|monthly\ kravmaga\ pass\ benefit\ package|monthly\ kravmaga\ pass\ benefits\ package|annual\ kravmaga\ pass\ benefit\ package|quarterly\ kravmaga\ pass\ benefit\ package|weekly\ kravmaga\ pass\ benefit\ package|monthly\ kravmaga\ pass\ stipend\ benefit|kravmaga\ pass\ benefit\ entitlement|kravmaga\ pass\ benefits\ entitlement|kravmaga\ pass\ benefit\ offer|kravmaga\ pass\ benefits\ offer|kravmaga\ pass\ benefit\ perk|kravmaga\ pass\ benefits\ perk|kravmaga\ pass\ benefit\ available\ for\ staff|kravmaga\ pass\ benefit\ \(included\)|kravmaga\ pass\ benefits\ \(included\)|free\ kravmaga\ pass\ benefit\ for\ staff|free\ kravmaga\ pass\ benefits\ for\ staff|free\ kravmaga\ pass\ benefit\ for\ employees|free\ kravmaga\ pass\ benefits\ for\ employees|free\ kravmaga\ pass\ benefit\ for\ team|free\ kravmaga\ pass\ benefit\ for\ all\ staff|free\ kravmaga\ pass\ benefit\ for\ our\ staff|free\ kravmaga\ pass\ benefit\ for\ our\ team|our\ kravmaga\ pass\ benefit\ program|our\ kravmaga\ pass\ benefits\ program|our\ kravmaga\ pass\ benefit\ plan|our\ kravmaga\ pass\ benefits\ plan|our\ kravmaga\ pass\ benefit\ package|our\ kravmaga\ pass\ benefits\ package|your\ kravmaga\ pass\ benefit\ program|your\ kravmaga\ pass\ benefit\ plan|kravmaga\ pass\ benefit\ for\ remote\ staff|kravmaga\ pass\ benefits\ for\ remote\ staff|kravmaga\ pass\ benefit\ for\ remote\ employees|kravmaga\ pass\ benefits\ for\ remote\ employees|kravmaga\ pass\ benefit\ for\ remote\ team|kravmaga\ pass\ benefit\ for\ remote\ workers|kravmaga\ pass\ benefit\ for\ remote\ team\ members|remote\ kravmaga\ pass\ benefit|remote\ kravmaga\ pass\ benefits|remote\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ for\ hybrid\ staff|kravmaga\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ for\ on\-site\ staff|staff\ kravmaga\ pass\ benefit|staff\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ schemes|kravmaga\ pass\ benefits\ schemes|kravmaga\ pass\ benefit\ of\ \$50|kravmaga\ pass\ benefits\ of\ \$50|kravmaga\ pass\ benefit\ of\ \$25|kravmaga\ pass\ benefit\ of\ \$200|monthly\ free\ kravmaga\ pass\ benefits|free\ monthly\ kravmaga\ pass\ benefit\ program|with\ kravmaga\ pass\ benefits|with\ the\ kravmaga\ pass\ benefit|with\ the\ kravmaga\ pass\ benefits|our\ kravmaga\ pass\ benefit\ for\ staff|our\ kravmaga\ pass\ benefits\ for\ staff|our\ kravmaga\ pass\ benefit\ for\ employees|our\ kravmaga\ pass\ benefit\ for\ team|your\ kravmaga\ pass\ benefit\ for\ staff|kravmaga\ pass\ benefits\ provided|kravmaga\ pass\ benefit\ provided\ for\ staff|weekly\ kravmaga\ pass\ benefit\ program|weekly\ kravmaga\ pass\ benefits\ program|weekly\ kravmaga\ pass\ benefit\ plan|daily\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ for\ part\-timers|kravmaga\ pass\ benefits\ for\ part\-timers|kravmaga\ pass\ benefit\ for\ part\-time\ staff|kravmaga\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kravmaga\ pass\ benefit|complimentary\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ for\ vendors|kravmaga\ pass\ benefits\ for\ vendors|kravmaga\ pass\ benefit\ onsite|kravmaga\ pass\ benefits\ onsite|kravmaga\ pass\ benefit\ on\-site|kravmaga\ pass\ benefit\ for\ seasonal\ staff|kravmaga\ pass\ benefits\ for\ seasonal\ staff|kravmaga\ pass\ benefit\ for\ temporary\ staff|kravmaga\ pass\ benefits\ for\ temporary\ staff|kravmaga\ pass\ benefit\ for\ contract\ staff|kravmaga\ pass\ benefits\ for\ contract\ staff|kravmaga\ pass\ benefits\ for\ on\-site\ staff|kravmaga\ pass\ benefits\ for\ on\-site\ employees|kravmaga\ pass\ benefits\ for\ hybrid\ staff|kravmaga\ pass\ benefits\ for\ hybrid\ employees|kravmaga\ pass\ benefit\ for\ hybrid\ team|kravmaga\ pass\ benefits\ for\ hybrid\ team|kravmaga\ pass\ benefits\ for\ remote\ workers|kravmaga\ pass\ benefit\ for\ on\-site\ team|kravmaga\ pass\ benefits\ for\ on\-site\ team|kravmaga\ pass\ benefit\ for\ on\-site\ workers|kravmaga\ pass\ benefits\ for\ on\-site\ workers|kravmaga\ pass\ benefit\ included\ for\ everyone|kravmaga\ pass\ benefits\ included\ for\ everyone|kravmaga\ pass\ benefit\ \(free\)|kravmaga\ pass\ benefits\ \(free\)|kravmaga\ pass\ benefit\ for\ seasonal\ employees|kravmaga\ pass\ benefit\ for\ temporary\ employees|seasonal\ kravmaga\ pass\ benefit|temporary\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ for\ seasonal\ workers|kravmaga\ pass\ benefits\ for\ seasonal\ workers|kravmaga\ pass\ benefit\ for\ contract\ workers|kravmaga\ pass\ benefits\ for\ contract\ workers|kravmaga\ pass\ benefit\ for\ hybrid\ workers|kravmaga\ pass\ benefits\ for\ hybrid\ workers|kravmaga\ pass\ benefit\ options|kravmaga\ pass\ benefits\ options|kravmaga\ pass\ benefit\ option|kravmaga\ pass\ benefit\ for\ volunteers|kravmaga\ pass\ benefits\ for\ volunteers|kravmaga\ pass\ benefits\?|kravmaga\ pass\ benefits:|kravmaga\ pass\ benefits\.|kravmaga\ pass\ benefits!|kravmaga\ pass\ benefits\)|kravmaga\ pass\ benefit\ included\ for\ all|employees\ kravmaga\ pass\ benefit|employees\ kravmaga\ pass\ benefits|a\ kravmaga\ pass\ benefit\ for\ employees|a\ kravmaga\ pass\ benefit\ for\ staff|the\ kravmaga\ pass\ benefit\ for\ employees|the\ kravmaga\ pass\ benefit\ for\ staff|kravmaga\ pass\ benefit\ for\ the\ whole\ team|kravmaga\ pass\ benefits\ for\ the\ whole\ team|kravmaga\ pass\ benefit\ for\ everybody|kravmaga\ pass\ benefits\ for\ everybody|paid\ kravmaga\ pass\ benefit|paid\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ reimbursement|kravmaga\ pass\ benefits\ reimbursement|kravmaga\ pass\ benefit\ for\ new\ staff|kravmaga\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kravmaga\ pass\ benefit|includes\ generous\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ for\ new\ employees|kravmaga\ pass\ benefits\ for\ new\ employees|kravmaga\ pass\ benefit\ for\ all|kravmaga\ pass\ benefits\ for\ all|kravmaga\ pass\ benefit\ for\ the\ staff|kravmaga\ pass\ benefits\ for\ the\ staff|kravmaga\ pass\ benefit\ for\ the\ employees|kravmaga\ pass\ benefits\ for\ the\ employees|kravmaga\ pass\ benefit\ for\ people|kravmaga\ pass\ benefits\ for\ people|kravmaga\ pass\ benefit\ for\ the\ office|kravmaga\ pass\ benefits\ for\ the\ office|offers\ kravmaga\ pass\ benefit|offers\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ at\ no\ cost|kravmaga\ pass\ benefits\ at\ no\ cost|kravmaga\ pass\ benefit\ annually|kravmaga\ pass\ benefits\ annually|kravmaga\ pass\ benefit\ yearly|kravmaga\ pass\ benefits\ yearly|kravmaga\ pass\ benefit\ for\ staff\ members|kravmaga\ pass\ benefits\ for\ staff\ members|kravmaga\ pass\ benefit\ of\ \$75|kravmaga\ pass\ benefit\ of\ \$150|kravmaga\ pass\ benefit\ of\ \$1000|yearly\ kravmaga\ pass\ benefit|yearly\ kravmaga\ pass\ benefits|we\ offer\ a\ kravmaga\ pass\ benefit|we\ offer\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ applies|kravmaga\ pass\ benefits\ apply|kravmaga\ pass\ benefit\ eligibility|kravmaga\ pass\ benefits\ eligibility|kravmaga\ pass\ benefit\ for\ freelancers|kravmaga\ pass\ benefits\ for\ freelancers|kravmaga\ pass\ benefit\ for\ gig\ workers|kravmaga\ pass\ benefit\ for\ shift\ workers|kravmaga\ pass\ benefit\ for\ night\ staff|kravmaga\ pass\ benefit\ for\ weekend\ staff|kravmaga\ pass\ benefit\ for\ hourly\ staff|kravmaga\ pass\ benefit\ for\ managers|kravmaga\ pass\ benefit\ for\ directors|kravmaga\ pass\ benefit\ for\ drivers|kravmaga\ pass\ benefit\ for\ nurses|kravmaga\ pass\ benefit\ for\ trainees|kravmaga\ pass\ benefit\ for\ part\-time\ workers|kravmaga\ pass\ benefits\ for\ part\-time\ workers|kravmaga\ pass\ benefit\ for\ full\-time\ workers|kravmaga\ pass\ benefits\ for\ full\-time\ workers|kravmaga\ pass\ benefit\ for\ our\ contractors|kravmaga\ pass\ benefits\ for\ our\ contractors|kravmaga\ pass\ benefit\ of\ \$250|kravmaga\ pass\ benefit\ of\ \$300|kravmaga\ pass\ benefit\ worth\ \$100|kravmaga\ pass\ benefit\ worth\ \$500|kravmaga\ pass\ benefit\ up\ to\ \$100|kravmaga\ pass\ benefits\ up\ to\ \$100|kravmaga\ pass\ benefit\ \(monthly\)|kravmaga\ pass\ benefits\ \(monthly\)|kravmaga\ pass\ benefit\ \(remote\)|kravmaga\ pass\ benefit\ \(for\ employees\)|kravmaga\ pass\ benefit\ subsidy|kravmaga\ pass\ benefit\ discount|kravmaga\ pass\ benefit\ voucher|subsidized\ kravmaga\ pass\ benefit|subsidized\ kravmaga\ pass\ benefits|company\ kravmaga\ pass\ benefit|company\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ –\ program|kravmaga\ pass\ benefit\ –\ included|kravmaga\ pass\ benefit!!|kravmaga\ pass\ benefits!!|kravmaga\ pass\ benefit!\?|kravmaga\ pass\ benefit\ for\ students|kravmaga\ pass\ benefits\ for\ students|kravmaga\ pass\ benefit\ for\ learners|kravmaga\ pass\ benefits\ for\ learners|kravmaga\ pass\ benefit\ for\ pupils|kravmaga\ pass\ benefit\ for\ teachers|kravmaga\ pass\ benefit\ for\ parents|kravmaga\ pass\ benefit\ for\ graduates|kravmaga\ pass\ benefit\ for\ alumni|kravmaga\ pass\ benefit\ for\ a\ student|student\ kravmaga\ pass\ benefit|student\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ credit|kravmaga\ pass\ benefits\ credit|kravmaga\ pass\ benefit\ credits|kravmaga\ pass\ benefit\ worth\ \$250|kravmaga\ pass\ benefits\ worth\ \$250|kravmaga\ pass\ benefit\ worth\ \$50|kravmaga\ pass\ benefit\ worth\ \$200|kravmaga\ pass\ benefit\ worth\ \$75|kravmaga\ pass\ benefit\ worth\ \$150|kravmaga\ pass\ benefit\ of\ \$500|kravmaga\ pass\ benefits\ of\ \$500|kravmaga\ pass\ benefit\ up\ to\ \$250|kravmaga\ pass\ benefits\ up\ to\ \$250|kravmaga\ pass\ benefit\ allowance|kravmaga\ pass\ benefits\ allowance|kravmaga\ pass\ benefit\ cashback|kravmaga\ pass\ benefit\ rebate|kravmaga\ pass\ benefit\ refund|kravmaga\ pass\ benefit\-programs|kravmaga\ pass\ benefits\-programs|kravmaga\ pass\ benefit\-plans|kravmaga\ pass\ benefit\-packages|kravmaga\ pass\ benefit–program|kravmaga\ pass\ benefit–programs|kravmaga\ pass\ benefit–plan|kravmaga\ pass\ benefit–plans|kravmaga\ pass\ benefit–package|kravmaga\ pass\ benefit–packages|kravmaga\ pass\ benefits–program|kravmaga\ pass\ benefits–programs|kravmaga\ pass\ benefit—program|kravmaga\ pass\ benefit—programs|kravmaga\ pass\ benefit—plan|kravmaga\ pass\ benefit—package|kravmaga\ pass\ benefit\ \(staff\)|kravmaga\ pass\ benefits\ \(staff\)|kravmaga\ pass\ benefit\ \(employees\)|kravmaga\ pass\ benefit\ \(team\)|kravmaga\ pass\ benefit\ \(all\ staff\)|kravmaga\ pass\ benefit\ \(everyone\)|kravmaga\ pass\ benefit\ \(for\ staff\)|no\ kravmaga\ pass\ benefit|no\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ policy|kravmaga\ pass\ benefits\ policy|kravmaga\ pass\ benefit\ policies|kravmaga\ pass\ benefits–plan|kravmaga\ pass\ benefits–plans|kravmaga\ pass\ benefits–package|kravmaga\ pass\ benefits–packages|kravmaga\ pass\ benefits—program|kravmaga\ pass\ benefits—programs|kravmaga\ pass\ benefits—plan|kravmaga\ pass\ benefits—plans|kravmaga\ pass\ benefits—package|kravmaga\ pass\ benefits—packages|kravmaga\ pass\ benefit—plans|kravmaga\ pass\ benefit—packages|kravmaga\ pass\ benefit\-perk|kravmaga\ pass\ benefit\-perks|kravmaga\ pass\ benefits\-perk|kravmaga\ pass\ benefit\-scheme|kravmaga\ pass\ benefit\-schemes|kravmaga\ pass\ benefit\-option|kravmaga\ pass\ benefit\-options|kravmaga\ pass\ benefit\-policy|kravmaga\ pass\ benefit\-policies|kravmaga\ pass\ benefit\-entitlement|kravmaga\ pass\ benefit\-reimbursement|kravmaga\ pass\ benefit\-stipend|kravmaga\ pass\ benefit\-allowance|a\ kravmaga\ pass\ benefit\ plan|a\ kravmaga\ pass\ benefit\ plans|a\ kravmaga\ pass\ benefit\ package|a\ kravmaga\ pass\ benefit\ packages|a\ kravmaga\ pass\ benefits\ plan|a\ kravmaga\ pass\ benefits\ package|a\ kravmaga\ pass\ benefit\ perk|a\ kravmaga\ pass\ benefit\ scheme|a\ kravmaga\ pass\ benefit\ policy|the\ kravmaga\ pass\ benefit\ plan|the\ kravmaga\ pass\ benefit\ package|the\ kravmaga\ pass\ benefits\ plan|the\ kravmaga\ pass\ benefits\ package|the\ kravmaga\ pass\ benefit\ perk|the\ kravmaga\ pass\ benefit\ scheme|kravmaga\ pass\ benefit\ today|kravmaga\ pass\ benefits\ today|kravmaga\ pass\ benefit\ now|kravmaga\ pass\ benefits\ now|kravmaga\ pass\ benefit\ plan\ today|kravmaga\ pass\ benefit\ program\ today|kravmaga\ pass\ benefit\ of\ \$400|kravmaga\ pass\ benefits\ of\ \$400|kravmaga\ pass\ benefit\ worth\ \$400|kravmaga\ pass\ benefits\ worth\ \$400|kravmaga\ pass\ benefit\ up\ to\ \$400|kravmaga\ pass\ benefits\ up\ to\ \$400|kravmaga\ pass\ benefit\ of\ \$600|kravmaga\ pass\ benefits\ of\ \$600|kravmaga\ pass\ benefit\ worth\ \$600|kravmaga\ pass\ benefits\ worth\ \$600|kravmaga\ pass\ benefit\ up\ to\ \$600|kravmaga\ pass\ benefits\ up\ to\ \$600|kravmaga\ pass\ benefit\ of\ \$800|kravmaga\ pass\ benefits\ of\ \$800|kravmaga\ pass\ benefit\ worth\ \$800|kravmaga\ pass\ benefits\ worth\ \$800|kravmaga\ pass\ benefit\ up\ to\ \$800|kravmaga\ pass\ benefits\ up\ to\ \$800|kravmaga\ pass\ benefit\ for\ dads|kravmaga\ pass\ benefits\ for\ dads|kravmaga\ pass\ benefit\ for\ fathers|kravmaga\ pass\ benefits\ for\ fathers|kravmaga\ pass\ benefits\ for\ parents|kravmaga\ pass\ benefit\ for\ crew|kravmaga\ pass\ benefits\ for\ crew|kravmaga\ pass\ benefit\ for\ aides|kravmaga\ pass\ benefits\ for\ aides|kravmaga\ pass\ benefit\ for\ temps|kravmaga\ pass\ benefits\ for\ temps|kravmaga\ pass\ benefit\ for\ helpers|kravmaga\ pass\ benefits\ for\ helpers|kravmaga\ pass\ benefit\ for\ apprentices|kravmaga\ pass\ benefits\ for\ apprentices|kravmaga\ pass\ benefit\ for\ applicants|kravmaga\ pass\ benefits\ for\ applicants|kravmaga\ pass\ benefit\ for\ candidates|kravmaga\ pass\ benefits\ for\ candidates|kravmaga\ pass\ benefit\ for\ executives|kravmaga\ pass\ benefits\ for\ executives|kravmaga\ pass\ benefit\ bonus|kravmaga\ pass\ benefits\ bonus|kravmaga\ pass\ benefit\ grant|kravmaga\ pass\ benefits\ grant|kravmaga\ pass\ benefit\ points|kravmaga\ pass\ benefits\ points|kravmaga\ pass\ benefit\ reward|kravmaga\ pass\ benefits\ reward|kravmaga\ pass\ benefit\ coverage|kravmaga\ pass\ benefits\ coverage|kravmaga\ pass\ benefit\ fund|kravmaga\ pass\ benefits\ fund|kravmaga\ pass\ benefit\ support|kravmaga\ pass\ benefits\ support|additional\ kravmaga\ pass\ benefit|additional\ kravmaga\ pass\ benefits|extra\ kravmaga\ pass\ benefit|extra\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ \$400|kravmaga\ pass\ benefits\ \$400|kravmaga\ pass\ benefit\ \$600|kravmaga\ pass\ benefits\ \$600|kravmaga\ pass\ benefit\ \$800|kravmaga\ pass\ benefits\ \$800|kravmaga\ pass\ benefit\ \$900|kravmaga\ pass\ benefits\ \$900|kravmaga\ pass\ benefit\ of\ \$900|kravmaga\ pass\ benefits\ of\ \$900|kravmaga\ pass\ benefit\ worth\ \$900|kravmaga\ pass\ benefits\ worth\ \$900|kravmaga\ pass\ benefit\ up\ to\ \$900|kravmaga\ pass\ benefits\ up\ to\ \$900|kravmaga\ pass\ benefit\ for\ moms|kravmaga\ pass\ benefits\ for\ moms|kravmaga\ pass\ benefit\ for\ mothers|kravmaga\ pass\ benefits\ for\ mothers|kravmaga\ pass\ benefit\ for\ kids|kravmaga\ pass\ benefits\ for\ kids|kravmaga\ pass\ benefit\ for\ children|kravmaga\ pass\ benefits\ for\ children|kravmaga\ pass\ benefit\ for\ seniors|kravmaga\ pass\ benefits\ for\ seniors|kravmaga\ pass\ benefit\ for\ retirees|kravmaga\ pass\ benefits\ for\ retirees|kravmaga\ pass\ benefit\ for\ veterans|kravmaga\ pass\ benefits\ for\ veterans|kravmaga\ pass\ benefit\ for\ spouses|kravmaga\ pass\ benefits\ for\ spouses|kravmaga\ pass\ benefit\ for\ partners|kravmaga\ pass\ benefits\ for\ partners|kravmaga\ pass\ benefit\ for\ families|kravmaga\ pass\ benefits\ for\ families|kravmaga\ pass\ benefit\ for\ dependents|kravmaga\ pass\ benefits\ for\ dependents|kravmaga\ pass\ benefit\ card|kravmaga\ pass\ benefits\ card|kravmaga\ pass\ benefit\ pass|kravmaga\ pass\ benefits\ pass|kravmaga\ pass\ benefit\ access|kravmaga\ pass\ benefits\ access|kravmaga\ pass\ benefit\ entry|kravmaga\ pass\ benefits\ entry|kravmaga\ pass\ benefit\ \$1000|kravmaga\ pass\ benefits\ \$1000|kravmaga\ pass\ benefit\ worth\ \$1000|kravmaga\ pass\ benefits\ worth\ \$1000|kravmaga\ pass\ benefit\ up\ to\ \$1000|kravmaga\ pass\ benefits\ up\ to\ \$1000|kravmaga\ pass\ benefit\ \$125|kravmaga\ pass\ benefits\ \$125|kravmaga\ pass\ benefit\ \$175|kravmaga\ pass\ benefits\ \$175|kravmaga\ pass\ benefit\ for\ grandparents|kravmaga\ pass\ benefits\ for\ grandparents|kravmaga\ pass\ benefit\ for\ toddlers|kravmaga\ pass\ benefits\ for\ toddlers|kravmaga\ pass\ benefit\ for\ infants|kravmaga\ pass\ benefits\ for\ infants|kravmaga\ pass\ benefit\ for\ babies|kravmaga\ pass\ benefits\ for\ babies|kravmaga\ pass\ benefit\ for\ teens|kravmaga\ pass\ benefits\ for\ teens|kravmaga\ pass\ benefit\ for\ teenagers|kravmaga\ pass\ benefits\ for\ teenagers|kravmaga\ pass\ benefit\ for\ adults|kravmaga\ pass\ benefits\ for\ adults|kravmaga\ pass\ benefit\ for\ women|kravmaga\ pass\ benefits\ for\ women|kravmaga\ pass\ benefit\ for\ men|kravmaga\ pass\ benefits\ for\ men|kravmaga\ pass\ benefit\ for\ girls|kravmaga\ pass\ benefits\ for\ girls|kravmaga\ pass\ benefit\ for\ boys|kravmaga\ pass\ benefits\ for\ boys|kravmaga\ pass\ benefit\ ticket|kravmaga\ pass\ benefits\ ticket|kravmaga\ pass\ benefits\ voucher|kravmaga\ pass\ benefit\ membership|kravmaga\ pass\ benefits\ membership|kravmaga\ pass\ benefit\ subscription|kravmaga\ pass\ benefits\ subscription|kravmaga\ pass\ benefit\ \$1500|kravmaga\ pass\ benefits\ \$1500|kravmaga\ pass\ benefit\ worth\ \$1500|kravmaga\ pass\ benefits\ worth\ \$1500|kravmaga\ pass\ benefit\ up\ to\ \$1500|kravmaga\ pass\ benefits\ up\ to\ \$1500|kravmaga\ pass\ benefit\ \$225|kravmaga\ pass\ benefits\ \$225|kravmaga\ pass\ benefit\ \$275|kravmaga\ pass\ benefits\ \$275|kravmaga\ pass\ benefit\ is\ included|kravmaga\ pass\ benefits\ are\ included|kravmaga\ pass\ benefit\ is\ provided|kravmaga\ pass\ benefits\ are\ provided|kravmaga\ pass\ benefit\ \-\ included|kravmaga\ pass\ benefits\ \-\ included|kravmaga\ pass\ benefit\ \-\ provided|kravmaga\ pass\ benefits\ \-\ provided|a\ monthly\ kravmaga\ pass\ benefit|a\ monthly\ kravmaga\ pass\ benefits|the\ monthly\ kravmaga\ pass\ benefit|kravmaga\ pass\ benefit\ per\ month|kravmaga\ pass\ benefits\ per\ month|kravmaga\ pass\ benefit\ per\ year|kravmaga\ pass\ benefits\ per\ year|kravmaga\ pass\ benefit\ \(worth\ \$100\)|kravmaga\ pass\ benefits\ \(worth\ \$100\)|kravmaga\ pass\ benefit\ \&\ more|kravmaga\ pass\ benefits\ \&\ more|kravmaga\ pass\ benefit\ from\ day\ one|kravmaga\ pass\ benefits\ from\ day\ one|kravmaga\ pass\ benefit\ for\ every\ employee|kravmaga\ pass\ benefits\ for\ every\ employee|kravmaga\ pass\ benefit\ for\ each\ employee|kravmaga\ pass\ benefits\ for\ each\ employee|kravmaga\ pass\ benefit\ for\ every\ worker|kravmaga\ pass\ benefits\ for\ every\ worker|kravmaga\ pass\ benefit\ for\ each\ worker|kravmaga\ pass\ benefits\ for\ each\ worker|kravmaga\ pass\ benefit\ for\ employee|kravmaga\ pass\ benefits\ for\ employee|kravmaga\ pass\ benefit\ for\ worker|kravmaga\ pass\ benefits\ for\ worker|kravmaga\ pass\ benefit\ for\ all\ the\ staff|kravmaga\ pass\ benefits\ for\ all\ the\ staff|kravmaga\ pass\ benefit\ for\ all\ the\ employees|kravmaga\ pass\ benefits\ for\ all\ the\ employees|kravmaga\ pass\ benefit\ perks|kravmaga\ pass\ benefits\ perks|kravmaga\ pass\ benefit\ weekly|kravmaga\ pass\ benefits\ weekly|kravmaga\ pass\ benefit\ \$700|kravmaga\ pass\ benefits\ \$700|kravmaga\ pass\ benefit\ \$500|kravmaga\ pass\ benefits\ \$500|kravmaga\ pass\ benefit\ worth\ \$950|kravmaga\ pass\ benefits\ worth\ \$950|kravmaga\ pass\ benefit\ worth\ \$700|kravmaga\ pass\ benefits\ worth\ \$700|kravmaga\ pass\ benefit\ up\ to\ \$700|kravmaga\ pass\ benefits\ up\ to\ \$700|kravmaga\ pass\ benefit\ for\ sons|kravmaga\ pass\ benefits\ for\ sons|kravmaga\ pass\ benefit\ for\ daughters|kravmaga\ pass\ benefits\ for\ daughters|kravmaga\ pass\ benefit\ for\ siblings|kravmaga\ pass\ benefits\ for\ siblings|kravmaga\ pass\ benefit\ for\ brothers|kravmaga\ pass\ benefits\ for\ brothers|kravmaga\ pass\ benefit\ for\ sisters|kravmaga\ pass\ benefits\ for\ sisters|kravmaga\ pass\ benefit\ for\ husbands|kravmaga\ pass\ benefits\ for\ husbands|kravmaga\ pass\ benefit\ for\ wives|kravmaga\ pass\ benefits\ for\ wives|kravmaga\ pass\ benefit\ for\ grandchildren|kravmaga\ pass\ benefits\ for\ grandchildren|kravmaga\ pass\ benefit\ for\ nieces|kravmaga\ pass\ benefits\ for\ nieces|kravmaga\ pass\ benefit\ for\ nephews|kravmaga\ pass\ benefits\ for\ nephews|kravmaga\ pass\ benefit\ for\ uncles|kravmaga\ pass\ benefits\ for\ uncles|kravmaga\ pass\ benefit\ for\ aunts|kravmaga\ pass\ benefits\ for\ aunts|kravmaga\ pass\ benefit\ for\ cousins|kravmaga\ pass\ benefits\ for\ cousins|kravmaga\ pass\ benefit\ wallet|kravmaga\ pass\ benefits\ wallet|kravmaga\ pass\ benefit\ gift|kravmaga\ pass\ benefits\ gift|kravmaga\ pass\ benefit\ coupon|kravmaga\ pass\ benefits\ coupon|kravmaga\ pass\ benefit\ deal|kravmaga\ pass\ benefits\ deal|kravmaga\ pass\ benefit\ credit\ card|kravmaga\ pass\ benefits\ credit\ card|kravmaga\ pass\ benefit\ gift\ card|kravmaga\ pass\ benefits\ gift\ card|kravmaga\ pass\ benefit\ \$2000|kravmaga\ pass\ benefits\ \$2000|kravmaga\ pass\ benefit\ worth\ \$2000|kravmaga\ pass\ benefits\ worth\ \$2000|kravmaga\ pass\ benefit\ up\ to\ \$2000|kravmaga\ pass\ benefits\ up\ to\ \$2000|kravmaga\ pass\ benefit\ \$325|kravmaga\ pass\ benefits\ \$325|kravmaga\ pass\ benefit\ \$375|kravmaga\ pass\ benefits\ \$375|kravmaga\ pass\ benefit…|kravmaga\ pass\ benefits…|kravmaga\ pass\ benefit\ …|kravmaga\ pass\ benefits\ …|kravmaga\ pass\ benefit\-|kravmaga\ pass\ benefits\-|kravmaga\ pass\ benefit\ \-|kravmaga\ pass\ benefits\ \-|kravmaga\ pass\ benefit–|kravmaga\ pass\ benefits–|kravmaga\ pass\ benefit—|kravmaga\ pass\ benefits—|kravmaga\ pass\ benefit\ wallet\ for\ employees|kravmaga\ pass\ benefits\ wallet\ for\ employees|kravmaga\ pass\ benefit\ wallet\ for\ staff|kravmaga\ pass\ benefits\ wallet\ for\ staff|kravmaga\ pass\ benefit\ for\ in\-laws|kravmaga\ pass\ benefits\ for\ in\-laws|kravmaga\ pass\ benefit\ for\ stepchildren|kravmaga\ pass\ benefits\ for\ stepchildren|kravmaga\ pass\ benefit\ for\ stepkids|kravmaga\ pass\ benefits\ for\ stepkids|kravmaga\ pass\ benefit\ for\ foster\ children|kravmaga\ pass\ benefits\ for\ foster\ children|kravmaga\ pass\ benefit\ for\ adopted\ children|kravmaga\ pass\ benefits\ for\ adopted\ children|kravmaga\ pass\ benefit\ for\ godchildren|kravmaga\ pass\ benefits\ for\ godchildren|kravmaga\ pass\ benefit\ for\ grandsons|kravmaga\ pass\ benefits\ for\ grandsons|kravmaga\ pass\ benefit\ for\ granddaughters|kravmaga\ pass\ benefits\ for\ granddaughters|kravmaga\ pass\ benefit\ for\ great\-grandchildren|kravmaga\ pass\ benefits\ for\ great\-grandchildren|kravmaga\ pass\ benefit\ for\ parents\-in\-law|kravmaga\ pass\ benefits\ for\ parents\-in\-law|kravmaga\ pass\ benefit\ for\ mothers\-in\-law|kravmaga\ pass\ benefits\ for\ mothers\-in\-law|kravmaga\ pass\ benefit\ for\ fathers\-in\-law|kravmaga\ pass\ benefits\ for\ fathers\-in\-law|kravmaga\ pass\ benefit\ for\ sisters\-in\-law|kravmaga\ pass\ benefits\ for\ sisters\-in\-law|kravmaga\ pass\ benefit\ for\ brothers\-in\-law|kravmaga\ pass\ benefits\ for\ brothers\-in\-law|kravmaga\ pass\ benefit\ check|kravmaga\ pass\ benefits\ check|kravmaga\ pass\ benefit\ payout|kravmaga\ pass\ benefits\ payout|kravmaga\ pass\ benefit\ app|kravmaga\ pass\ benefits\ app|kravmaga\ pass\ benefit\ portal|kravmaga\ pass\ benefits\ portal|kravmaga\ pass\ benefit\ account|kravmaga\ pass\ benefits\ account|kravmaga\ pass\ benefit\ balance|kravmaga\ pass\ benefits\ balance|kravmaga\ pass\ benefit\ \$2500|kravmaga\ pass\ benefits\ \$2500|kravmaga\ pass\ benefit\ worth\ \$2500|kravmaga\ pass\ benefits\ worth\ \$2500|kravmaga\ pass\ benefit\ up\ to\ \$2500|kravmaga\ pass\ benefits\ up\ to\ \$2500|kravmaga\ pass\ benefit\ \$100|kravmaga\ pass\ benefits\ \$100|kravmaga\ pass\ benefit\ \$425|kravmaga\ pass\ benefits\ \$425|kravmaga\ pass\ benefit\ \$475|kravmaga\ pass\ benefits\ \$475|kravmaga\ pass\ benefit\ each\ month|kravmaga\ pass\ benefits\ each\ month|kravmaga\ pass\ benefit\ every\ month|kravmaga\ pass\ benefits\ every\ month|kravmaga\ pass\ benefit\ each\ year|kravmaga\ pass\ benefits\ each\ year|kravmaga\ pass\ benefit\ every\ year|kravmaga\ pass\ benefits\ every\ year|kravmaga\ pass\ benefit\ each\ week|kravmaga\ pass\ benefits\ each\ week|kravmaga\ pass\ benefit\ every\ week|kravmaga\ pass\ benefits\ every\ week|kravmaga\ pass\ benefit\ each\ day|kravmaga\ pass\ benefits\ each\ day|kravmaga\ pass\ benefit\ every\ day|kravmaga\ pass\ benefits\ every\ day|kravmaga\ pass\ benefit\ per\ week|kravmaga\ pass\ benefits\ per\ week|kravmaga\ pass\ benefit\ per\ day|kravmaga\ pass\ benefits\ per\ day|kravmaga\ pass\ benefit;|kravmaga\ pass\ benefits;|kravmaga\ pass\ benefit,|kravmaga\ pass\ benefits,|kravmaga\ pass\ benefit\ check\ for\ employees|kravmaga\ pass\ benefits\ check\ for\ employees|kravmaga\ pass\ benefit\ account\ for\ staff|kravmaga\ pass\ benefits\ account\ for\ staff|free\ kravmaga\ pass\ benefits\ for\ all\ staff|free\ kravmaga\ pass\ benefit\ for\ all\ employees|free\ kravmaga\ pass\ benefits\ for\ all\ employees|free\ kravmaga\ pass\ benefits\ for\ team|free\ kravmaga\ pass\ benefit\ for\ volunteers|free\ kravmaga\ pass\ benefits\ for\ volunteers|free\ kravmaga\ pass\ benefit\ for\ workers|free\ kravmaga\ pass\ benefits\ for\ workers|free\ kravmaga\ pass\ benefit\ for\ everyone|free\ kravmaga\ pass\ benefits\ for\ everyone|free\ kravmaga\ pass\ benefit\ for\ team\ members|free\ kravmaga\ pass\ benefits\ for\ team\ members|free\ kravmaga\ pass\ benefit\ for\ colleagues|free\ kravmaga\ pass\ benefits\ for\ colleagues|includes\ kravmaga\ pass\ benefit\ for\ staff|includes\ kravmaga\ pass\ benefits\ for\ staff|includes\ kravmaga\ pass\ benefit\ for\ employees|includes\ kravmaga\ pass\ benefits\ for\ employees|includes\ kravmaga\ pass\ benefit\ for\ all\ staff|includes\ kravmaga\ pass\ benefits\ for\ all\ staff|includes\ kravmaga\ pass\ benefit\ for\ all\ employees|includes\ kravmaga\ pass\ benefits\ for\ all\ employees|includes\ kravmaga\ pass\ benefit\ for\ team|includes\ kravmaga\ pass\ benefits\ for\ team|includes\ kravmaga\ pass\ benefit\ for\ volunteers|includes\ kravmaga\ pass\ benefits\ for\ volunteers|includes\ kravmaga\ pass\ benefit\ for\ workers|includes\ kravmaga\ pass\ benefits\ for\ workers|includes\ kravmaga\ pass\ benefit\ for\ everyone|includes\ kravmaga\ pass\ benefits\ for\ everyone|includes\ kravmaga\ pass\ benefit\ for\ team\ members|includes\ kravmaga\ pass\ benefits\ for\ team\ members|includes\ kravmaga\ pass\ benefit\ for\ colleagues|includes\ kravmaga\ pass\ benefits\ for\ colleagues|with\ kravmaga\ pass\ benefit\ for\ staff|with\ kravmaga\ pass\ benefits\ for\ staff|with\ kravmaga\ pass\ benefit\ for\ employees|with\ kravmaga\ pass\ benefits\ for\ employees|with\ kravmaga\ pass\ benefit\ for\ all\ staff|with\ kravmaga\ pass\ benefits\ for\ all\ staff|with\ kravmaga\ pass\ benefit\ for\ all\ employees|with\ kravmaga\ pass\ benefits\ for\ all\ employees|with\ kravmaga\ pass\ benefit\ for\ team|with\ kravmaga\ pass\ benefits\ for\ team|with\ kravmaga\ pass\ benefit\ for\ volunteers|with\ kravmaga\ pass\ benefits\ for\ volunteers|with\ kravmaga\ pass\ benefit\ for\ workers|with\ kravmaga\ pass\ benefits\ for\ workers|with\ kravmaga\ pass\ benefit\ for\ everyone|with\ kravmaga\ pass\ benefits\ for\ everyone|with\ kravmaga\ pass\ benefit\ for\ team\ members|with\ kravmaga\ pass\ benefits\ for\ team\ members|with\ kravmaga\ pass\ benefit\ for\ colleagues|with\ kravmaga\ pass\ benefits\ for\ colleagues|our\ kravmaga\ pass\ benefits\ for\ employees|our\ kravmaga\ pass\ benefit\ for\ all\ staff|our\ kravmaga\ pass\ benefits\ for\ all\ staff|our\ kravmaga\ pass\ benefit\ for\ all\ employees|our\ kravmaga\ pass\ benefits\ for\ all\ employees|our\ kravmaga\ pass\ benefits\ for\ team|our\ kravmaga\ pass\ benefit\ for\ volunteers|our\ kravmaga\ pass\ benefits\ for\ volunteers|our\ kravmaga\ pass\ benefit\ for\ workers|our\ kravmaga\ pass\ benefits\ for\ workers|our\ kravmaga\ pass\ benefit\ for\ everyone|our\ kravmaga\ pass\ benefits\ for\ everyone|our\ kravmaga\ pass\ benefit\ for\ team\ members|our\ kravmaga\ pass\ benefits\ for\ team\ members|our\ kravmaga\ pass\ benefit\ for\ colleagues|our\ kravmaga\ pass\ benefits\ for\ colleagues|your\ kravmaga\ pass\ benefits\ for\ staff|your\ kravmaga\ pass\ benefit\ for\ employees|your\ kravmaga\ pass\ benefits\ for\ employees|your\ kravmaga\ pass\ benefit\ for\ all\ staff|your\ kravmaga\ pass\ benefits\ for\ all\ staff|your\ kravmaga\ pass\ benefit\ for\ all\ employees|your\ kravmaga\ pass\ benefits\ for\ all\ employees|your\ kravmaga\ pass\ benefit\ for\ team|your\ kravmaga\ pass\ benefits\ for\ team|your\ kravmaga\ pass\ benefit\ for\ volunteers|your\ kravmaga\ pass\ benefits\ for\ volunteers|your\ kravmaga\ pass\ benefit\ for\ workers|your\ kravmaga\ pass\ benefits\ for\ workers|your\ kravmaga\ pass\ benefit\ for\ everyone|your\ kravmaga\ pass\ benefits\ for\ everyone|your\ kravmaga\ pass\ benefit\ for\ team\ members|your\ kravmaga\ pass\ benefits\ for\ team\ members|your\ kravmaga\ pass\ benefit\ for\ colleagues|your\ kravmaga\ pass\ benefits\ for\ colleagues|kravmaga\ pass\ benefit\ for\ widows|kravmaga\ pass\ benefits\ for\ widows|kravmaga\ pass\ benefit\ for\ widowers|kravmaga\ pass\ benefits\ for\ widowers|kravmaga\ pass\ benefit\ for\ orphans|kravmaga\ pass\ benefits\ for\ orphans|kravmaga\ pass\ benefit\ for\ foster\ parents|kravmaga\ pass\ benefits\ for\ foster\ parents|kravmaga\ pass\ benefit\ for\ single\ parents|kravmaga\ pass\ benefits\ for\ single\ parents|kravmaga\ pass\ benefit\ for\ new\ parents|kravmaga\ pass\ benefits\ for\ new\ parents|kravmaga\ pass\ benefit\ for\ expecting\ mothers|kravmaga\ pass\ benefits\ for\ expecting\ mothers|kravmaga\ pass\ benefit\ for\ pregnant\ women|kravmaga\ pass\ benefits\ for\ pregnant\ women|kravmaga\ pass\ benefit\ helpline|kravmaga\ pass\ benefits\ helpline|kravmaga\ pass\ benefit\ hotline|kravmaga\ pass\ benefits\ hotline|kravmaga\ pass\ benefit\ center|kravmaga\ pass\ benefits\ center|kravmaga\ pass\ benefit\ centre|kravmaga\ pass\ benefits\ centre|kravmaga\ pass\ benefit\ office|kravmaga\ pass\ benefits\ office|kravmaga\ pass\ benefit\ desk|kravmaga\ pass\ benefits\ desk|kravmaga\ pass\ benefit\ line|kravmaga\ pass\ benefits\ line|kravmaga\ pass\ benefit\ \$3000|kravmaga\ pass\ benefits\ \$3000|kravmaga\ pass\ benefit\ worth\ \$3000|kravmaga\ pass\ benefits\ worth\ \$3000|kravmaga\ pass\ benefit\ up\ to\ \$3000|kravmaga\ pass\ benefits\ up\ to\ \$3000|kravmaga\ pass\ benefit\ \$525|kravmaga\ pass\ benefits\ \$525|kravmaga\ pass\ benefit\ \$575|kravmaga\ pass\ benefits\ \$575|kravmaga\ pass\ benefit\ twice\ a\ month|kravmaga\ pass\ benefits\ twice\ a\ month|kravmaga\ pass\ benefit\ twice\ a\ year|kravmaga\ pass\ benefits\ twice\ a\ year|kravmaga\ pass\ benefit\ once\ a\ month|kravmaga\ pass\ benefits\ once\ a\ month|kravmaga\ pass\ benefit\ once\ a\ year|kravmaga\ pass\ benefits\ once\ a\ year|kravmaga\ pass\ benefit\.\.|kravmaga\ pass\ benefits\.\.|free\ kravmaga\-pass\ benefit|free\ kravmaga\-pass\ benefits|includes\ kravmaga\-pass\ benefit|includes\ kravmaga\-pass\ benefits|with\ kravmaga\-pass\ benefit|with\ kravmaga\-pass\ benefits|our\ kravmaga\-pass\ benefit|our\ kravmaga\-pass\ benefits|your\ kravmaga\-pass\ benefit|your\ kravmaga\-pass\ benefits|a\ kravmaga\-pass\ benefits|the\ kravmaga\-pass\ benefit|monthly\ kravmaga\-pass\ benefit|monthly\ kravmaga\-pass\ benefits|annual\ kravmaga\-pass\ benefit|annual\ kravmaga\-pass\ benefits|generous\ kravmaga\-pass\ benefit|generous\ kravmaga\-pass\ benefits|paid\ kravmaga\-pass\ benefit|paid\ kravmaga\-pass\ benefits|kravmaga\-pass\ benefits\ for\ employees|kravmaga\-pass\ benefits\ for\ all\ staff|kravmaga\-pass\ benefits\ for\ all\ employees|kravmaga\-pass\ benefits\ for\ team|kravmaga\-pass\ benefit\ for\ volunteers|kravmaga\-pass\ benefits\ for\ volunteers|kravmaga\-pass\ benefit\ for\ workers|kravmaga\-pass\ benefits\ for\ workers|kravmaga\-pass\ benefit\ for\ everyone|kravmaga\-pass\ benefits\ for\ everyone|kravmaga\-pass\ benefit\ for\ team\ members|kravmaga\-pass\ benefits\ for\ team\ members|kravmaga\-pass\ benefit\ for\ colleagues|kravmaga\-pass\ benefits\ for\ colleagues|kravmaga\-pass\ benefit\ for\ contractors|kravmaga\-pass\ benefits\ for\ contractors|kravmaga\-pass\ benefit\ for\ interns|kravmaga\-pass\ benefits\ for\ interns|kravmaga\-pass\ benefit\ package|kravmaga\-pass\ benefits\ package|kravmaga\-pass\ benefit\ scheme|kravmaga\-pass\ benefits\ scheme|kravmaga\-pass\ benefit\ policy|kravmaga\-pass\ benefits\ policy|kravmaga\-pass\ benefit\ perk|kravmaga\-pass\ benefits\ perk|kravmaga\-pass\ benefit\ options|kravmaga\-pass\ benefits\ options|kravmaga\ pass\ benefit\ \$3500|kravmaga\ pass\ benefits\ \$3500|kravmaga\ pass\ benefit\ worth\ \$3500|kravmaga\ pass\ benefits\ worth\ \$3500|kravmaga\ pass\ benefit\ up\ to\ \$3500|kravmaga\ pass\ benefits\ up\ to\ \$3500|kravmaga\ pass\ benefit\ \$625|kravmaga\ pass\ benefits\ \$625|kravmaga\ pass\ benefit\ \$675|kravmaga\ pass\ benefits\ \$675|kravmaga\ pass\ benefit\ for\ stepparents|kravmaga\ pass\ benefits\ for\ stepparents|kravmaga\ pass\ benefit\ for\ stepmothers|kravmaga\ pass\ benefits\ for\ stepmothers|kravmaga\ pass\ benefit\ for\ stepfathers|kravmaga\ pass\ benefits\ for\ stepfathers|kravmaga\ pass\ benefit\ for\ godparents|kravmaga\ pass\ benefits\ for\ godparents|kravmaga\ pass\ benefit\ for\ godmothers|kravmaga\ pass\ benefits\ for\ godmothers|kravmaga\ pass\ benefit\ for\ godfathers|kravmaga\ pass\ benefits\ for\ godfathers|kravmaga\ pass\ benefit\ for\ boyfriends|kravmaga\ pass\ benefits\ for\ boyfriends|kravmaga\ pass\ benefit\ for\ girlfriends|kravmaga\ pass\ benefits\ for\ girlfriends|kravmaga\ pass\ benefit\ marketplace|kravmaga\ pass\ benefits\ marketplace|kravmaga\ pass\ benefit\ store|kravmaga\ pass\ benefits\ store|kravmaga\ pass\ benefit\ shop|kravmaga\ pass\ benefits\ shop|kravmaga\ pass\ benefit\ catalog|kravmaga\ pass\ benefits\ catalog|kravmaga\ pass\ benefit\ catalogue|kravmaga\ pass\ benefits\ catalogue|kravmaga\ pass\ benefit\ directory|kravmaga\ pass\ benefits\ directory|kravmaga\ pass\ benefit\ guide|kravmaga\ pass\ benefits\ guide|kravmaga\ pass\ benefit\ handbook|kravmaga\ pass\ benefits\ handbook|kravmaga\ pass\ benefit\ every\ other\ month|kravmaga\ pass\ benefits\ every\ other\ month|kravmaga\ pass\ benefit\ every\ other\ year|kravmaga\ pass\ benefits\ every\ other\ year|kravmaga\ pass\ benefit\ every\ other\ week|kravmaga\ pass\ benefits\ every\ other\ week|kravmaga\ pass\ benefit\ twice\ weekly|kravmaga\ pass\ benefits\ twice\ weekly|kravmaga\ pass\ benefit\ twice\ monthly|kravmaga\ pass\ benefits\ twice\ monthly|kravmaga\ pass\ benefit\ twice\ yearly|kravmaga\ pass\ benefits\ twice\ yearly|kravmaga\ pass\ benefit\ once\ weekly|kravmaga\ pass\ benefits\ once\ weekly|kravmaga\ pass\ benefits\.\.\.|"kravmaga\ pass\ benefit"|"kravmaga\ pass\ benefits"|'kravmaga\ pass\ benefit'|'kravmaga\ pass\ benefits'|“kravmaga\ pass\ benefit”|“kravmaga\ pass\ benefits”|‘kravmaga\ pass\ benefit’|‘kravmaga\ pass\ benefits’|\[kravmaga\ pass\ benefit\]|\[kravmaga\ pass\ benefits\]|\{kravmaga\ pass\ benefit\}|\{kravmaga\ pass\ benefits\}|«kravmaga\ pass\ benefit»|«kravmaga\ pass\ benefits»|\(kravmaga\ pass\ benefit|\(kravmaga\ pass\ benefits|\[kravmaga\ pass\ benefit|\[kravmaga\ pass\ benefits|kravmaga​\ pass\ benefit|kravmaga​\ pass\ benefits|kravmaga\ pass\ bene​fit|kravmaga\ pass\ bene​fits|kravmaga‌\ pass\ benefit|kravmaga‌\ pass\ benefits|kravmaga\ pass\ bene‌fit|kravmaga\ pass\ bene‌fits|kravmaga‍\ pass\ benefit|kravmaga‍\ pass\ benefits|kravmaga\ pass\ bene‍fit|kravmaga\ pass\ bene‍fits|kravmaga­\ pass\ benefit|kravmaga­\ pass\ benefits|kravmaga\ pass\ bene­fit|kravmaga\ pass\ bene­fits|kravmaga⁠\ pass\ benefit|kravmaga⁠\ pass\ benefits|kravmaga\ pass\ bene⁠fit|kravmaga\ pass\ bene⁠fits|kravmaga﻿\ pass\ benefit|kravmaga﻿\ pass\ benefits|kravmaga\ pass\ bene﻿fit|kravmaga\ pass\ bene﻿fits|kravmaga\ pass\ benefit\ \&\ perks|kravmaga\ pass\ benefits\ \&\ perks|kravmaga\ pass\ benefit\ \+\ perks|kravmaga\ pass\ benefits\ \+\ perks|kravmaga\ pass\ benefit\ \&\ benefits|kravmaga\ pass\ benefits\ \&\ benefits|kravmaga\ pass\ benefit\ \+\ benefits|kravmaga\ pass\ benefits\ \+\ benefits|kravmaga\ pass\ benefit\ \&\ extras|kravmaga\ pass\ benefits\ \&\ extras|kravmaga\ pass\ benefit\ \+\ extras|kravmaga\ pass\ benefits\ \+\ extras|plus\ kravmaga\ pass\ benefit|plus\ kravmaga\ pass\ benefits|plus\ kravmaga\ pass\ benefit\ program|plus\ kravmaga\ pass\ benefits\ program|also\ kravmaga\ pass\ benefit|also\ kravmaga\ pass\ benefits|also\ kravmaga\ pass\ benefit\ program|also\ kravmaga\ pass\ benefits\ program|our\ kravmaga\ pass\ benefit\ scheme|our\ kravmaga\ pass\ benefits\ scheme|our\ kravmaga\ pass\ benefit\ perk|our\ kravmaga\ pass\ benefits\ perk|your\ kravmaga\ pass\ benefits\ program|your\ kravmaga\ pass\ benefits\ plan|your\ kravmaga\ pass\ benefit\ package|your\ kravmaga\ pass\ benefits\ package|your\ kravmaga\ pass\ benefit\ scheme|your\ kravmaga\ pass\ benefits\ scheme|your\ kravmaga\ pass\ benefit\ perk|your\ kravmaga\ pass\ benefits\ perk|the\ kravmaga\ pass\ benefits\ program|the\ kravmaga\ pass\ benefits\ scheme|the\ kravmaga\ pass\ benefits\ perk|a\ kravmaga\ pass\ benefits\ scheme|a\ kravmaga\ pass\ benefits\ perk|free\ kravmaga\ pass\ benefit\ package|free\ kravmaga\ pass\ benefits\ package|free\ kravmaga\ pass\ benefit\ scheme|free\ kravmaga\ pass\ benefits\ scheme|free\ kravmaga\ pass\ benefit\ perk|free\ kravmaga\ pass\ benefits\ perk|staff\ kravmaga\ pass\ benefits\ program|staff\ kravmaga\ pass\ benefit\ plan|staff\ kravmaga\ pass\ benefits\ plan|staff\ kravmaga\ pass\ benefit\ package|staff\ kravmaga\ pass\ benefits\ package|staff\ kravmaga\ pass\ benefit\ scheme|staff\ kravmaga\ pass\ benefits\ scheme|staff\ kravmaga\ pass\ benefit\ perk|staff\ kravmaga\ pass\ benefits\ perk|employee\ kravmaga\ pass\ benefits\ plan|employee\ kravmaga\ pass\ benefit\ package|employee\ kravmaga\ pass\ benefits\ package|employee\ kravmaga\ pass\ benefit\ scheme|employee\ kravmaga\ pass\ benefits\ scheme|employee\ kravmaga\ pass\ benefit\ perk|employee\ kravmaga\ pass\ benefits\ perk|monthly\ kravmaga\ pass\ benefit\ scheme|monthly\ kravmaga\ pass\ benefits\ scheme|monthly\ kravmaga\ pass\ benefit\ perk|monthly\ kravmaga\ pass\ benefits\ perk|annual\ kravmaga\ pass\ benefits\ program|annual\ kravmaga\ pass\ benefits\ plan|annual\ kravmaga\ pass\ benefits\ package|annual\ kravmaga\ pass\ benefit\ scheme|annual\ kravmaga\ pass\ benefits\ scheme|annual\ kravmaga\ pass\ benefit\ perk|annual\ kravmaga\ pass\ benefits\ perk|generous\ kravmaga\ pass\ benefits\ plan|generous\ kravmaga\ pass\ benefits\ package|generous\ kravmaga\ pass\ benefit\ scheme|generous\ kravmaga\ pass\ benefits\ scheme|generous\ kravmaga\ pass\ benefit\ perk|generous\ kravmaga\ pass\ benefits\ perk|paid\ kravmaga\ pass\ benefit\ program|paid\ kravmaga\ pass\ benefits\ program|paid\ kravmaga\ pass\ benefit\ plan|paid\ kravmaga\ pass\ benefits\ plan|paid\ kravmaga\ pass\ benefit\ package|paid\ kravmaga\ pass\ benefits\ package|paid\ kravmaga\ pass\ benefit\ scheme|paid\ kravmaga\ pass\ benefits\ scheme|paid\ kravmaga\ pass\ benefit\ perk|paid\ kravmaga\ pass\ benefits\ perk|includes\ kravmaga\ pass\ benefits\ program|includes\ kravmaga\ pass\ benefit\ plan|includes\ kravmaga\ pass\ benefits\ plan|includes\ kravmaga\ pass\ benefit\ package|includes\ kravmaga\ pass\ benefits\ package|includes\ kravmaga\ pass\ benefit\ scheme|includes\ kravmaga\ pass\ benefits\ scheme|includes\ kravmaga\ pass\ benefit\ perk|includes\ kravmaga\ pass\ benefits\ perk|with\ kravmaga\ pass\ benefit\ program|with\ kravmaga\ pass\ benefits\ program|with\ kravmaga\ pass\ benefit\ plan|with\ kravmaga\ pass\ benefits\ plan|with\ kravmaga\ pass\ benefit\ package|with\ kravmaga\ pass\ benefits\ package|with\ kravmaga\ pass\ benefit\ scheme|with\ kravmaga\ pass\ benefits\ scheme|with\ kravmaga\ pass\ benefit\ perk|with\ kravmaga\ pass\ benefits\ perk|kravmaga\ pass\ benefit\ for\ fiances|kravmaga\ pass\ benefits\ for\ fiances|kravmaga\ pass\ benefit\ for\ fiancees|kravmaga\ pass\ benefits\ for\ fiancees|kravmaga\ pass\ benefit\ for\ roommates|kravmaga\ pass\ benefits\ for\ roommates|kravmaga\ pass\ benefit\ for\ housemates|kravmaga\ pass\ benefits\ for\ housemates|kravmaga\ pass\ benefit\ for\ neighbors|kravmaga\ pass\ benefits\ for\ neighbors|kravmaga\ pass\ benefit\ for\ neighbours|kravmaga\ pass\ benefits\ for\ neighbours|kravmaga\ pass\ benefit\ for\ guests|kravmaga\ pass\ benefits\ for\ guests|kravmaga\ pass\ benefit\ for\ visitors|kravmaga\ pass\ benefits\ for\ visitors|kravmaga\ pass\ benefit\ lounge|kravmaga\ pass\ benefits\ lounge|kravmaga\ pass\ benefit\ room|kravmaga\ pass\ benefits\ room|kravmaga\ pass\ benefit\ space|kravmaga\ pass\ benefits\ space|kravmaga\ pass\ benefit\ area|kravmaga\ pass\ benefits\ area|kravmaga\ pass\ benefit\ zone|kravmaga\ pass\ benefits\ zone|kravmaga\ pass\ benefit\ corner|kravmaga\ pass\ benefits\ corner|kravmaga\ pass\ benefit\ hub|kravmaga\ pass\ benefits\ hub|kravmaga\ pass\ benefit\ club|kravmaga\ pass\ benefits\ club|kravmaga\ pass\ benefit\ \$4000|kravmaga\ pass\ benefits\ \$4000|kravmaga\ pass\ benefit\ worth\ \$4000|kravmaga\ pass\ benefits\ worth\ \$4000|kravmaga\ pass\ benefit\ up\ to\ \$4000|kravmaga\ pass\ benefits\ up\ to\ \$4000|kravmaga\ pass\ benefit\ \$725|kravmaga\ pass\ benefits\ \$725|kravmaga\ pass\ benefit\ \$775|kravmaga\ pass\ benefits\ \$775|kravmaga\ pass\ benefit\ every\ fortnight|kravmaga\ pass\ benefits\ every\ fortnight|kravmaga\ pass\ benefit\ fortnightly|kravmaga\ pass\ benefits\ fortnightly|kravmaga\ pass\ benefit\ biweekly|kravmaga\ pass\ benefits\ biweekly|kravmaga\ pass\ benefit\ every\ two\ weeks|kravmaga\ pass\ benefits\ every\ two\ weeks|kravmaga\ pass\ benefit\ every\ two\ months|kravmaga\ pass\ benefits\ every\ two\ months|kravmaga\ pass\ benefit\~|kravmaga\ pass\ benefits\~|kravmaga\ pass\ benefit\*|kravmaga\ pass\ benefits\*|kravmaga\ pass\ benefit\ for\ landlords|kravmaga\ pass\ benefits\ for\ landlords|kravmaga\ pass\ benefit\ for\ landladies|kravmaga\ pass\ benefits\ for\ landladies|kravmaga\ pass\ benefit\ for\ tenants|kravmaga\ pass\ benefits\ for\ tenants|kravmaga\ pass\ benefit\ for\ renters|kravmaga\ pass\ benefits\ for\ renters|kravmaga\ pass\ benefit\ for\ homeowners|kravmaga\ pass\ benefits\ for\ homeowners|kravmaga\ pass\ benefit\ for\ residents|kravmaga\ pass\ benefits\ for\ residents|kravmaga\ pass\ benefit\ for\ occupants|kravmaga\ pass\ benefits\ for\ occupants|kravmaga\ pass\ benefit\ for\ dwellers|kravmaga\ pass\ benefits\ for\ dwellers|kravmaga\ pass\ benefit\ for\ lodgers|kravmaga\ pass\ benefits\ for\ lodgers|kravmaga\ pass\ benefit\ for\ boarders|kravmaga\ pass\ benefits\ for\ boarders|kravmaga\ pass\ benefit\ arena|kravmaga\ pass\ benefits\ arena|kravmaga\ pass\ benefit\ stadium|kravmaga\ pass\ benefits\ stadium|kravmaga\ pass\ benefit\ venue|kravmaga\ pass\ benefits\ venue|kravmaga\ pass\ benefit\ campus|kravmaga\ pass\ benefits\ campus|kravmaga\ pass\ benefit\ facility|kravmaga\ pass\ benefits\ facility|kravmaga\ pass\ benefit\ complex|kravmaga\ pass\ benefits\ complex|kravmaga\ pass\ benefit\ pavilion|kravmaga\ pass\ benefits\ pavilion|kravmaga\ pass\ benefit\ terrace|kravmaga\ pass\ benefits\ terrace|kravmaga\ pass\ benefit\ balcony|kravmaga\ pass\ benefits\ balcony|kravmaga\ pass\ benefit\ deck|kravmaga\ pass\ benefits\ deck|kravmaga\ pass\ benefit\ patio|kravmaga\ pass\ benefits\ patio|kravmaga\ pass\ benefit\ \$4500|kravmaga\ pass\ benefits\ \$4500|kravmaga\ pass\ benefit\ worth\ \$4500|kravmaga\ pass\ benefits\ worth\ \$4500|kravmaga\ pass\ benefit\ up\ to\ \$4500|kravmaga\ pass\ benefits\ up\ to\ \$4500|kravmaga\ pass\ benefit\ \$825|kravmaga\ pass\ benefits\ \$825|kravmaga\ pass\ benefit\ \$875|kravmaga\ pass\ benefits\ \$875|kravmaga\ pass\ benefit\ each\ quarter|kravmaga\ pass\ benefits\ each\ quarter|kravmaga\ pass\ benefit\ per\ quarter|kravmaga\ pass\ benefits\ per\ quarter|kravmaga\ pass\ benefit\ every\ semester|kravmaga\ pass\ benefits\ every\ semester|kravmaga\ pass\ benefit\ each\ semester|kravmaga\ pass\ benefits\ each\ semester|kravmaga\ pass\ benefit\ per\ semester|kravmaga\ pass\ benefits\ per\ semester|kravmaga\ pass\ benefit\ every\ trimester|kravmaga\ pass\ benefits\ every\ trimester|kravmaga\ pass\ benefit\^|kravmaga\ pass\ benefits\^|kravmaga\ pass\ benefit\#|kravmaga\ pass\ benefits\#|kravmaga\ pass\ benefit@|kravmaga\ pass\ benefits@|•kravmaga\ pass\ benefit|•kravmaga\ pass\ benefits|\*\ kravmaga\ pass\ benefit|\*\ kravmaga\ pass\ benefits|>\ kravmaga\ pass\ benefit|>\ kravmaga\ pass\ benefits|—\ kravmaga\ pass\ benefit|—\ kravmaga\ pass\ benefits|–\ kravmaga\ pass\ benefit|–\ kravmaga\ pass\ benefits|enjoy\ kravmaga\ pass\ benefit|enjoy\ kravmaga\ pass\ benefits|enjoy\ kravmaga\ pass\ benefit\ program|enjoy\ kravmaga\ pass\ benefits\ program|get\ kravmaga\ pass\ benefit|get\ kravmaga\ pass\ benefits|get\ kravmaga\ pass\ benefit\ program|get\ kravmaga\ pass\ benefits\ program|receive\ kravmaga\ pass\ benefit|receive\ kravmaga\ pass\ benefits|receive\ kravmaga\ pass\ benefit\ program|receive\ kravmaga\ pass\ benefits\ program|offering\ kravmaga\ pass\ benefit|offering\ kravmaga\ pass\ benefits|offering\ kravmaga\ pass\ benefit\ program|offering\ kravmaga\ pass\ benefits\ program|providing\ kravmaga\ pass\ benefit|providing\ kravmaga\ pass\ benefits|providing\ kravmaga\ pass\ benefit\ program|providing\ kravmaga\ pass\ benefits\ program|featuring\ kravmaga\ pass\ benefit|featuring\ kravmaga\ pass\ benefits|featuring\ kravmaga\ pass\ benefit\ program|featuring\ kravmaga\ pass\ benefits\ program|kravmaga\ pass\ benefit\ \&\ rewards|kravmaga\ pass\ benefits\ \&\ rewards|kravmaga\ pass\ benefit\ \+\ rewards|kravmaga\ pass\ benefits\ \+\ rewards|kravmaga\ pass\ benefit\ \&\ savings|kravmaga\ pass\ benefits\ \&\ savings|kravmaga\ pass\ benefit\ \+\ savings|kravmaga\ pass\ benefits\ \+\ savings|kravmaga\ pass\ benefit\ \&\ discounts|kravmaga\ pass\ benefits\ \&\ discounts|kravmaga\ pass\ benefit\ \+\ discounts|kravmaga\ pass\ benefits\ \+\ discounts|‹kravmaga\ pass\ benefit›|‹kravmaga\ pass\ benefits›|„kravmaga\ pass\ benefit“|„kravmaga\ pass\ benefits“|〈kravmaga\ pass\ benefit〉|〈kravmaga\ pass\ benefits〉|​kravmaga\ pass\ benefit|​kravmaga\ pass\ benefits|kravmaga\ pass\ benefit​|kravmaga\ pass\ benefits​|⁠kravmaga\ pass\ benefit|⁠kravmaga\ pass\ benefits|kravmaga\ pass\ benefit⁠|kravmaga\ pass\ benefits⁠|﻿kravmaga\ pass\ benefit|﻿kravmaga\ pass\ benefits|kravmaga\ pass\ benefit﻿|kravmaga\ pass\ benefits﻿|great\ kravmaga\ pass\ benefit|great\ kravmaga\ pass\ benefits|great\ kravmaga\ pass\ benefit\ program|discounted\ kravmaga\ pass\ benefit|discounted\ kravmaga\ pass\ benefits|discounted\ kravmaga\ pass\ benefit\ program|employer\-paid\ kravmaga\ pass\ benefit|employer\-paid\ kravmaga\ pass\ benefits|employer\-paid\ kravmaga\ pass\ benefit\ program|company\-paid\ kravmaga\ pass\ benefit|company\-paid\ kravmaga\ pass\ benefits|company\-paid\ kravmaga\ pass\ benefit\ program|exclusive\ kravmaga\ pass\ benefit|exclusive\ kravmaga\ pass\ benefits|exclusive\ kravmaga\ pass\ benefit\ program|premium\ kravmaga\ pass\ benefit|premium\ kravmaga\ pass\ benefits|premium\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ after\ probation|kravmaga\ pass\ benefits\ after\ probation|kravmaga\ pass\ benefit\ for\ part\-time\ employees|kravmaga\ pass\ benefits\ for\ part\-time\ employees|kravmaga\ pass\ benefit\ for\ full\-time\ employees|kravmaga\ pass\ benefits\ for\ full\-time\ employees|kravmaga\ pass\ benefit\?\?|kravmaga\ pass\ benefits\?\?|kravmaga\ pass\ benefits!\?|kravmaga\ pass\ benefit\ for\ customers|kravmaga\ pass\ benefits\ for\ customers|kravmaga\ pass\ benefit\ for\ clients|kravmaga\ pass\ benefits\ for\ clients|kravmaga\ pass\ benefits\ for\ members|kravmaga\ pass\ benefit\ for\ subscribers|kravmaga\ pass\ benefits\ for\ subscribers|kravmaga\ pass\ benefit\ for\ patrons|kravmaga\ pass\ benefits\ for\ patrons|kravmaga\ pass\ benefit\ for\ shoppers|kravmaga\ pass\ benefits\ for\ shoppers|kravmaga\ pass\ benefit\ for\ buyers|kravmaga\ pass\ benefits\ for\ buyers|kravmaga\ pass\ benefit\ for\ users|kravmaga\ pass\ benefits\ for\ users|kravmaga\ pass\ benefit\ studio|kravmaga\ pass\ benefits\ studio|kravmaga\ pass\ benefit\ gymnasium|kravmaga\ pass\ benefits\ gymnasium|kravmaga\ pass\ benefit\ courtyard|kravmaga\ pass\ benefits\ courtyard|kravmaga\ pass\ benefit\ garden|kravmaga\ pass\ benefits\ garden|kravmaga\ pass\ benefit\ rooftop|kravmaga\ pass\ benefits\ rooftop|kravmaga\ pass\ benefit\ clubhouse|kravmaga\ pass\ benefits\ clubhouse|kravmaga\ pass\ benefit\ lodge|kravmaga\ pass\ benefits\ lodge|kravmaga\ pass\ benefit\ resort|kravmaga\ pass\ benefits\ resort|kravmaga\ pass\ benefit\ \$5000|kravmaga\ pass\ benefits\ \$5000|kravmaga\ pass\ benefit\ worth\ \$5000|kravmaga\ pass\ benefits\ worth\ \$5000|kravmaga\ pass\ benefit\ up\ to\ \$5000|kravmaga\ pass\ benefits\ up\ to\ \$5000|kravmaga\ pass\ benefit\ \$925|kravmaga\ pass\ benefits\ \$925|kravmaga\ pass\ benefit\ \$975|kravmaga\ pass\ benefits\ \$975|kravmaga\ pass\ benefit\ per\ annum|kravmaga\ pass\ benefits\ per\ annum|kravmaga\ pass\ benefit\ each\ trimester|kravmaga\ pass\ benefits\ each\ trimester|kravmaga\ pass\ benefit\ per\ trimester|kravmaga\ pass\ benefits\ per\ trimester|kravmaga\ pass\ benefit\ every\ academic\ year|kravmaga\ pass\ benefits\ every\ academic\ year|kravmaga\ pass\ benefit\ each\ academic\ year|kravmaga\ pass\ benefits\ each\ academic\ year|claim\ kravmaga\ pass\ benefit|claim\ kravmaga\ pass\ benefits|redeem\ kravmaga\ pass\ benefit|redeem\ kravmaga\ pass\ benefits|unlock\ kravmaga\ pass\ benefit|unlock\ kravmaga\ pass\ benefits|access\ kravmaga\ pass\ benefit|access\ kravmaga\ pass\ benefits|explore\ kravmaga\ pass\ benefit|explore\ kravmaga\ pass\ benefits|discover\ kravmaga\ pass\ benefit|discover\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ \&\ bonuses|kravmaga\ pass\ benefits\ \&\ bonuses|kravmaga\ pass\ benefit\ \+\ bonuses|kravmaga\ pass\ benefits\ \+\ bonuses|kravmaga\ pass\ benefit\ \&\ offers|kravmaga\ pass\ benefits\ \&\ offers|kravmaga\ pass\ benefit\ \+\ offers|kravmaga\ pass\ benefits\ \+\ offers|kravmaga\ pass\ benefit\ \&\ deals|kravmaga\ pass\ benefits\ \&\ deals|kravmaga\ pass\ benefit\ \+\ deals|kravmaga\ pass\ benefits\ \+\ deals|《kravmaga\ pass\ benefit》|《kravmaga\ pass\ benefits》|「kravmaga\ pass\ benefit」|「kravmaga\ pass\ benefits」|【kravmaga\ pass\ benefit】|【kravmaga\ pass\ benefits】|kravmaga\ pass\ benefit%|kravmaga\ pass\ benefits%|amazing\ kravmaga\ pass\ benefit|amazing\ kravmaga\ pass\ benefits|amazing\ kravmaga\ pass\ benefit\ program|wonderful\ kravmaga\ pass\ benefit|wonderful\ kravmaga\ pass\ benefits|wonderful\ kravmaga\ pass\ benefit\ program|outstanding\ kravmaga\ pass\ benefit|outstanding\ kravmaga\ pass\ benefits|outstanding\ kravmaga\ pass\ benefit\ program|exceptional\ kravmaga\ pass\ benefit|exceptional\ kravmaga\ pass\ benefits|exceptional\ kravmaga\ pass\ benefit\ program|special\ kravmaga\ pass\ benefit|special\ kravmaga\ pass\ benefits|special\ kravmaga\ pass\ benefit\ program|unique\ kravmaga\ pass\ benefit|unique\ kravmaga\ pass\ benefits|unique\ kravmaga\ pass\ benefit\ program|\$200\ kravmaga\ pass\ benefit|\$200\ kravmaga\ pass\ benefits|\$500\ kravmaga\ pass\ benefit|\$500\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ up\ to\ \$500|kravmaga\ pass\ benefits\ up\ to\ \$500|kravmaga\ pass\ benefit\ on\ fridays|kravmaga\ pass\ benefits\ on\ fridays|kravmaga\ pass\ benefit\ on\ weekends|kravmaga\ pass\ benefits\ on\ weekends|kravmaga\ pass\ benefit\ every\ friday|kravmaga\ pass\ benefit\ each\ friday|kravmaga\ pass\ benefit\ for\ athletes|kravmaga\ pass\ benefits\ for\ athletes|kravmaga\ pass\ benefit\ for\ players|kravmaga\ pass\ benefits\ for\ players|kravmaga\ pass\ benefit\ for\ coaches|kravmaga\ pass\ benefits\ for\ coaches|kravmaga\ pass\ benefit\ for\ referees|kravmaga\ pass\ benefits\ for\ referees|kravmaga\ pass\ benefit\ for\ spectators|kravmaga\ pass\ benefits\ for\ spectators|kravmaga\ pass\ benefit\ for\ fans|kravmaga\ pass\ benefits\ for\ fans|kravmaga\ pass\ benefit\ for\ supporters|kravmaga\ pass\ benefits\ for\ supporters|kravmaga\ pass\ benefit\ field|kravmaga\ pass\ benefits\ field|kravmaga\ pass\ benefit\ court|kravmaga\ pass\ benefits\ court|kravmaga\ pass\ benefit\ pitch|kravmaga\ pass\ benefits\ pitch|kravmaga\ pass\ benefit\ rink|kravmaga\ pass\ benefits\ rink|kravmaga\ pass\ benefit\ pool|kravmaga\ pass\ benefits\ pool|kravmaga\ pass\ benefit\ track|kravmaga\ pass\ benefits\ track|kravmaga\ pass\ benefit\ trail|kravmaga\ pass\ benefits\ trail|kravmaga\ pass\ benefit\ beach|kravmaga\ pass\ benefits\ beach|kravmaga\ pass\ benefit\ \$5500|kravmaga\ pass\ benefits\ \$5500|kravmaga\ pass\ benefit\ worth\ \$5500|kravmaga\ pass\ benefits\ worth\ \$5500|kravmaga\ pass\ benefit\ up\ to\ \$5500|kravmaga\ pass\ benefits\ up\ to\ \$5500|kravmaga\ pass\ benefit\ \$1025|kravmaga\ pass\ benefits\ \$1025|kravmaga\ pass\ benefit\ \$1075|kravmaga\ pass\ benefits\ \$1075|kravmaga\ pass\ benefit\ each\ season|kravmaga\ pass\ benefits\ each\ season|kravmaga\ pass\ benefit\ per\ season|kravmaga\ pass\ benefits\ per\ season|kravmaga\ pass\ benefit\ every\ term|kravmaga\ pass\ benefits\ every\ term|kravmaga\ pass\ benefit\ each\ term|kravmaga\ pass\ benefits\ each\ term|kravmaga\ pass\ benefit\ per\ term|kravmaga\ pass\ benefits\ per\ term|join\ kravmaga\ pass\ benefit|join\ kravmaga\ pass\ benefits|try\ kravmaga\ pass\ benefit|try\ kravmaga\ pass\ benefits|book\ kravmaga\ pass\ benefit|book\ kravmaga\ pass\ benefits|reserve\ kravmaga\ pass\ benefit|reserve\ kravmaga\ pass\ benefits|schedule\ kravmaga\ pass\ benefit|schedule\ kravmaga\ pass\ benefits|attend\ kravmaga\ pass\ benefit|attend\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ \&\ prizes|kravmaga\ pass\ benefits\ \&\ prizes|kravmaga\ pass\ benefit\ \+\ prizes|kravmaga\ pass\ benefits\ \+\ prizes|kravmaga\ pass\ benefit\ \&\ gifts|kravmaga\ pass\ benefits\ \&\ gifts|kravmaga\ pass\ benefit\ \+\ gifts|kravmaga\ pass\ benefits\ \+\ gifts|kravmaga\ pass\ benefit\ \&\ treats|kravmaga\ pass\ benefits\ \&\ treats|kravmaga\ pass\ benefit\ \+\ treats|kravmaga\ pass\ benefits\ \+\ treats|〔kravmaga\ pass\ benefit〕|〔kravmaga\ pass\ benefits〕|『kravmaga\ pass\ benefit』|『kravmaga\ pass\ benefits』|kravmaga\ pass\ benefit_|kravmaga\ pass\ benefits_|kravmaga\ pass\ benefit>|kravmaga\ pass\ benefits>|our\ weekly\ kravmaga\ pass\ benefit|our\ weekly\ kravmaga\ pass\ benefits|our\ monthly\ kravmaga\ pass\ benefit|our\ monthly\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefits\ of\ \$75|weekly\ kravmaga\ pass\ benefits\ package|kravmaga\ pass\ benefit\ for\ casual\ staff|kravmaga\ pass\ benefits\ for\ casual\ staff|kravmaga\ pass\ benefit\ for\ agency\ staff|kravmaga\ pass\ benefits\ for\ agency\ staff|kravmaga\ pass\ benefit\ for\ associates|kravmaga\ pass\ benefits\ for\ associates|kravmaga\ pass\ benefit\ for\ consultants|kravmaga\ pass\ benefits\ for\ consultants|kravmaga\ pass\ benefit\ for\ bar\ staff|kravmaga\ pass\ benefits\ for\ bar\ staff|kravmaga\ pass\ benefit\ for\ leadership|kravmaga\ pass\ benefits\ for\ leadership|kravmaga\ pass\ benefit\ for\ supervisors|kravmaga\ pass\ benefits\ for\ supervisors|kravmaga\ pass\ benefit\ of\ 200\ dollars|kravmaga\ pass\ benefits\ of\ 200\ dollars|kravmaga\ pass\ benefit\ for\ employees\ only|kravmaga\ pass\ benefits\ for\ employees\ only|kravmaga\ pass\ benefit\ up\ to\ \$50|kravmaga\ pass\ benefits\ up\ to\ \$50|kravmaga\ pass\ benefit\ \$50|kravmaga\ pass\ benefits\ \$50|kravmaga\ pass\ benefit\ \-\ free|kravmaga\ pass\ benefits\ \-\ free|kravmaga\ pass\ benefit\ starting\ now|kravmaga\ pass\ benefits\ starting\ now|unlimited\ kravmaga\ pass\ benefit|unlimited\ kravmaga\ pass\ benefits|unlimited\ kravmaga\ pass\ benefit\ program|full\ kravmaga\ pass\ benefit|full\ kravmaga\ pass\ benefits|full\ kravmaga\ pass\ benefit\ program|comprehensive\ kravmaga\ pass\ benefit|comprehensive\ kravmaga\ pass\ benefits|comprehensive\ kravmaga\ pass\ benefit\ program|onsite\ kravmaga\ pass\ benefit|onsite\ kravmaga\ pass\ benefits|onsite\ kravmaga\ pass\ benefit\ program|on\-site\ kravmaga\ pass\ benefit|on\-site\ kravmaga\ pass\ benefits|on\-site\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ programme|kravmaga\ pass\ benefits\ programme|kravmaga\ pass\ benefit\ programmes|kravmaga\ pass\ benefit\ \(annual\)|kravmaga\ pass\ benefits\ \(annual\)|kravmaga\ pass\ benefit\ covered|kravmaga\ pass\ benefits\ covered|kravmaga\ pass\ benefit\ upon\ joining|kravmaga\ pass\ benefits\ upon\ joining|kravmaga\ pass\ benefit\ on\ joining|kravmaga\ pass\ benefit\ when\ you\ join|kravmaga\ pass\ benefit\ program:|kravmaga\ pass\ benefit\ program\?|kravmaga\ pass\ benefits\ program:|\*\*kravmaga\ pass\ benefit\ program\*\*|\*kravmaga\ pass\ benefit\ program\*|kravmaga\ pass\ benefit\ deals|kravmaga\ pass\ benefit\ offers|kravmaga\ pass\ benefits\ deals|kravmaga\ pass\ benefits\ offers|kravmaga\ pass\ benefit\ included\?|kravmaga\ pass\ benefits\ included\?|kravmaga\ passes\ benefit|kravmaga\ passes\ benefits|kravmaga\ pass\ benefit\ guaranteed|kravmaga\ pass\ benefits\ guaranteed|kravmaga\ pass\ benefit\ on\ us|kravmaga\ pass\ benefits\ on\ us|kravmaga\ pass\ benefit\ too|kravmaga\ pass\ benefits\ too|kravmaga\ pass\ benefit\ in\ pay|kravmaga\ pass\ benefits\ in\ pay|kravmaga\ pass\ benefit\ \(level\ 2\)|kravmaga\ pass\ benefits\ \(level\ 2\)|kravmaga\ pass\ benefit\ level\ 2|kravmaga\ pass\ benefits\ level\ 2|kravmaga\ pass\ benefit\ \(level\ 3\)|kravmaga\ pass\ benefit\ level\ 3|kravmaga\ pass\ benefit\ \(optional\)|kravmaga\ pass\ benefits\ \(optional\)|kravmaga\ pass\ benefit\ \(voluntary\)|kravmaga\ pass\ benefits\ \(voluntary\)|kravmaga\ pass\ benefit\ \(elective\)|kravmaga\ pass\ benefits\ \(elective\)|kravmaga\ pass\ benefit\ \(extra\)|kravmaga\ pass\ benefits\ \(extra\)|kravmaga\ pass\ benefit\ \(bonus\)|kravmaga\ pass\ benefits\ \(bonus\)|kravmaga\ pass\ benefit\ \(additional\)|kravmaga\ pass\ benefits\ \(additional\)|kravmaga\ pass\ benefit\ \(available\)|kravmaga\ pass\ benefits\ \(available\)|kravmaga\ pass\ benefit\ \(offered\)|kravmaga\ pass\ benefits\ \(offered\)|kravmaga\ pass\ benefit\ \(provided\)|kravmaga\ pass\ benefits\ \(provided\)|kravmaga\ pass\ benefit\ \(complimentary\)|kravmaga\ pass\ benefits\ \(complimentary\)|kravmaga\ pass\ benefit\ \(free\ of\ charge\)|kravmaga\ pass\ benefits\ \(free\ of\ charge\)|kravmaga\ pass\ benefit\ \(at\ no\ cost\)|kravmaga\ pass\ benefits\ \(at\ no\ cost\)|kravmaga\ pass\ benefit\ \(where\ applicable\)|kravmaga\ pass\ benefits\ \(where\ applicable\)|kravmaga\ pass\ benefit\ \(subject\ to\ availability\)|kravmaga\ pass\ benefits\ \(subject\ to\ availability\)|kravmaga\ pass\ benefit\ \(terms\ apply\)|kravmaga\ pass\ benefits\ \(terms\ apply\)|kravmaga\ pass\ benefit\ optional|kravmaga\ pass\ benefits\ optional|optional\ kravmaga\ pass\ benefit|optional\ kravmaga\ pass\ benefits|kravmaga\ pass\ optional\ benefit|kravmaga\ pass\ optional\ benefits|kravmaga\ pass\ benefit\ as\ an\ extra|kravmaga\ pass\ benefits\ as\ an\ extra|kravmaga\ pass\ benefit\ as\ a\ bonus|kravmaga\ pass\ benefits\ as\ a\ bonus|kravmaga\ pass\ benefit\ where\ applicable|kravmaga\ pass\ benefits\ where\ applicable|kravmaga\ pass\ benefit\ subject\ to\ availability|kravmaga\ pass\ benefits\ subject\ to\ availability|kravmaga\ pass\ benefit\ terms\ apply|kravmaga\ pass\ benefits\ terms\ apply|kravmaga\ pass\ benefit\ at\ no\ extra\ cost|kravmaga\ pass\ benefits\ at\ no\ extra\ cost|kravmaga\ pass\ benefit\ free\ of\ charge|kravmaga\ pass\ benefits\ free\ of\ charge|kravmaga\ pass\ benefit\ at\ no\ charge|kravmaga\ pass\ benefits\ at\ no\ charge|kravmaga\ pass\ benefit\ as\ part\ of\ compensation|kravmaga\ pass\ benefits\ as\ part\ of\ compensation|kravmaga\ pass\ benefit\ available\ now|kravmaga\ pass\ benefits\ available\ now|kravmaga\ pass\ benefit\ to\ employees|kravmaga\ pass\ benefits\ to\ employees|kravmaga\ pass\ benefit\ offering|kravmaga\ pass\ benefits\ offering|kravmaga\ pass\ benefit\ as\ well|kravmaga\ pass\ benefits\ as\ well|kravmaga\ pass\ benefit\ daily|kravmaga\ pass\ benefits\ daily|kravmaga\ pass\ benefit\ at\ work|kravmaga\ pass\ benefits\ at\ work|kravmaga\ pass\ benefit\ on\ site|kravmaga\ pass\ benefits\ on\ site|kravmaga\ pass\ benefit\ program\ at\ work|kravmaga\ pass\ benefit\ program\ on\ site|kravmaga\ pass\ benefit—included|kravmaga\ pass\ benefits—included|kravmaga\ pass\ benefit\ \&\ program|kravmaga\ pass\ benefits\ \&\ program|kravmaga\ pass\ benefit\ \(no\ cost\)|kravmaga\ pass\ benefits\ \(no\ cost\)|kravmaga\ pass\ benefit\ for\ the\ season|kravmaga\ pass\ benefits\ for\ the\ season|kravmaga\ pass\ benefit\ annual|kravmaga\ pass\ benefits\ annual|eligible\ for\ kravmaga\ pass\ benefit|eligible\ for\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ eligible|kravmaga\ pass\ benefits\ eligible|free\ kravmaga\ pass\ benefit\ \(optional\)|free\ kravmaga\ pass\ benefits\ \(optional\)|kravmaga\ pass\ benefit\ \(perk\)|kravmaga\ pass\ benefits\ \(perk\)|kravmaga\ pass\ benefit\ \(yearly\)|kravmaga\ pass\ benefits\ \(yearly\)|kravmaga\ pass\ benefit\ \(seasonal\)|kravmaga\ pass\ benefits\ \(seasonal\)|kravmaga\ pass\ benefit\ \(unlimited\)|kravmaga\ pass\ benefits\ \(unlimited\)|kravmaga\ pass\ benefit\ \(for\ all\)|kravmaga\ pass\ benefits\ \(for\ all\)|kravmaga\ pass\ benefit\ \(season\)|kravmaga\ pass\ benefits\ \(season\)|kravmaga\ pass\ benefit\ for\ cousin|kravmaga\ pass\ benefits\ for\ cousin|kravmaga\ pass\ benefit\ for\ son|kravmaga\ pass\ benefits\ for\ son|kravmaga\ pass\ benefit\ for\ daughter|kravmaga\ pass\ benefits\ for\ daughter|kravmaga\ pass\ benefit\ for\ brother|kravmaga\ pass\ benefits\ for\ brother|kravmaga\ pass\ benefit\ for\ sister|kravmaga\ pass\ benefits\ for\ sister|kravmaga\ pass\ benefit\ for\ husband|kravmaga\ pass\ benefits\ for\ husband|kravmaga\ pass\ benefit\ for\ wife|kravmaga\ pass\ benefits\ for\ wife|kravmaga\ pass\ benefit\ for\ niece|kravmaga\ pass\ benefits\ for\ niece|kravmaga\ pass\ benefit\ for\ nephew|kravmaga\ pass\ benefits\ for\ nephew|kravmaga\ pass\ benefit\ for\ uncle|kravmaga\ pass\ benefits\ for\ uncle|kravmaga\ pass\ benefit\ for\ aunt|kravmaga\ pass\ benefits\ for\ aunt|kravmaga\ pass\ benefit\ for\ grandchild|kravmaga\ pass\ benefits\ for\ grandchild|kravmaga\ pass\ benefit\ for\ sibling|kravmaga\ pass\ benefits\ for\ sibling|kravmaga\ pass\ benefit\ for\ parent|kravmaga\ pass\ benefits\ for\ parent|kravmaga\ pass\ benefit\ for\ mother|kravmaga\ pass\ benefits\ for\ mother|kravmaga\ pass\ benefit\ for\ father|kravmaga\ pass\ benefits\ for\ father|kravmaga\ pass\ benefit\ for\ child|kravmaga\ pass\ benefits\ for\ child|kravmaga\ pass\ benefit\ for\ spouse|kravmaga\ pass\ benefits\ for\ spouse|kravmaga\ pass\ benefit\ for\ partner|kravmaga\ pass\ benefits\ for\ partner|kravmaga\ pass\ benefit\ for\ dependent|kravmaga\ pass\ benefits\ for\ dependent|kravmaga\ pass\ benefit\ for\ retiree|kravmaga\ pass\ benefits\ for\ retiree|kravmaga\ pass\ benefit\ for\ veteran|kravmaga\ pass\ benefits\ for\ veteran|kravmaga\ pass\ benefit\ for\ senior|kravmaga\ pass\ benefits\ for\ senior|kravmaga\ pass\ benefit\ for\ grandparent|kravmaga\ pass\ benefits\ for\ grandparent|kravmaga\ pass\ benefit\ for\ toddler|kravmaga\ pass\ benefits\ for\ toddler|kravmaga\ pass\ benefit\ for\ infant|kravmaga\ pass\ benefits\ for\ infant|kravmaga\ pass\ benefit\ for\ baby|kravmaga\ pass\ benefits\ for\ baby|kravmaga\ pass\ benefit\ for\ teen|kravmaga\ pass\ benefits\ for\ teen|kravmaga\ pass\ benefit\ for\ teenager|kravmaga\ pass\ benefits\ for\ teenager|kravmaga\ pass\ benefit\ for\ adult|kravmaga\ pass\ benefits\ for\ adult|kravmaga\ pass\ benefit\ for\ woman|kravmaga\ pass\ benefits\ for\ woman|kravmaga\ pass\ benefit\ for\ man|kravmaga\ pass\ benefits\ for\ man|kravmaga\ pass\ benefit\ for\ girl|kravmaga\ pass\ benefits\ for\ girl|kravmaga\ pass\ benefit\ for\ boy|kravmaga\ pass\ benefits\ for\ boy|kravmaga\ pass\ benefit\ for\ your\ family|kravmaga\ pass\ benefits\ for\ your\ family|kravmaga\ pass\ benefit\ for\ family|kravmaga\ pass\ benefits\ for\ family|kravmaga\ pass\ benefit\ for\ your\ friends|kravmaga\ pass\ benefits\ for\ your\ friends|kravmaga\ pass\ benefit\ program\ included|kravmaga\ pass\ benefits\ program\ included|kravmaga\ pass\ benefit\ package\ included|kravmaga\ pass\ benefits\ package\ included|kravmaga\ pass\ benefit\ plan\ included|kravmaga\ pass\ benefits\ plan\ included|kravmaga\ pass\ benefit\ for\ coworkers|kravmaga\ pass\ benefits\ for\ coworkers|kravmaga\ pass\ benefit\ for\ co\-workers|kravmaga\ pass\ benefits\ for\ co\-workers|kravmaga\ pass\ benefit\ for\ coworker|kravmaga\ pass\ benefits\ for\ coworker|kravmaga\ pass\ benefit\ tomorrow|kravmaga\ pass\ benefits\ tomorrow|kravmaga\ pass\ benefit\ forever|kravmaga\ pass\ benefits\ forever|kravmaga\ pass\ benefit\ plus|kravmaga\ pass\ benefits\ plus|kravmaga\ pass\ benefit\ tonight|kravmaga\ pass\ benefits\ tonight|kravmaga\ pass\ benefit\ always|kravmaga\ pass\ benefits\ always|kravmaga\ pass\ benefit\ gym|kravmaga\ pass\ benefits\ gym|kravmaga\ pass\ benefit\ \(gym\)|kravmaga\ pass\ benefits\ \(gym\)|kravmaga\ pass\ benefit\ for\ friend|kravmaga\ pass\ benefits\ for\ friend|kravmaga\ pass\ benefit\ for\ friends|kravmaga\ pass\ benefits\ for\ friends|kravmaga\ pass\ benefit\ for\ grandma|kravmaga\ pass\ benefits\ for\ grandma|kravmaga\ pass\ benefit\ for\ grandpa|kravmaga\ pass\ benefits\ for\ grandpa|kravmaga\ pass\ benefit\ for\ roommate|kravmaga\ pass\ benefits\ for\ roommate|kravmaga\ pass\ benefit\ for\ boyfriend|kravmaga\ pass\ benefits\ for\ boyfriend|kravmaga\ pass\ benefit\ for\ girlfriend|kravmaga\ pass\ benefits\ for\ girlfriend|kravmaga\ pass\ benefit\ of\ \$650|kravmaga\ pass\ benefits\ of\ \$650|kravmaga\ pass\ benefit\ worth\ \$650|kravmaga\ pass\ benefits\ worth\ \$650|kravmaga\ pass\ benefit\ up\ to\ \$650|kravmaga\ pass\ benefits\ up\ to\ \$650|kravmaga\ pass\ benefit\ \$650|kravmaga\ pass\ benefits\ \$650|kravmaga\ pass\ benefit\ of\ \$750|kravmaga\ pass\ benefits\ of\ \$750|kravmaga\ pass\ benefit\ worth\ \$750|kravmaga\ pass\ benefits\ worth\ \$750|kravmaga\ pass\ benefit\ up\ to\ \$750|kravmaga\ pass\ benefits\ up\ to\ \$750|kravmaga\ pass\ benefit\ \$750|kravmaga\ pass\ benefits\ \$750|kravmaga\ pass\ benefit\ of\ \$850|kravmaga\ pass\ benefits\ of\ \$850|kravmaga\ pass\ benefit\ worth\ \$850|kravmaga\ pass\ benefits\ worth\ \$850|kravmaga\ pass\ benefit\ up\ to\ \$850|kravmaga\ pass\ benefits\ up\ to\ \$850|kravmaga\ pass\ benefit\ \$850|kravmaga\ pass\ benefits\ \$850|kravmaga\ pass\ benefit\ \(pool\)|kravmaga\ pass\ benefits\ \(pool\)|kravmaga\ pass\ benefit\ \(court\)|kravmaga\ pass\ benefits\ \(court\)|kravmaga\ pass\ benefit\ \(field\)|kravmaga\ pass\ benefits\ \(field\)|kravmaga\ pass\ benefit\ \(track\)|kravmaga\ pass\ benefits\ \(track\)|kravmaga\ pass\ benefit\ \(rink\)|kravmaga\ pass\ benefits\ \(rink\)|kravmaga\ pass\ benefit\ \(studio\)|kravmaga\ pass\ benefits\ \(studio\)|kravmaga\ pass\ benefit"|kravmaga\ pass\ benefits"|kravmaga\ pass\ benefit'|kravmaga\ pass\ benefits'|kravmaga\ pass\ benefit\]|kravmaga\ pass\ benefits\]|kravmaga\ pass\ benefit\}|kravmaga\ pass\ benefits\}|kravmaga\ pass\ benefit”|kravmaga\ pass\ benefits”|kravmaga\ pass\ benefit’|kravmaga\ pass\ benefits’|kravmaga\ pass\ benefit»|kravmaga\ pass\ benefits»|employer\ kravmaga\ pass\ benefit|employer\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ paid|kravmaga\ pass\ benefits\ paid|kravmaga\ pass\ benefit\ quarterly|kravmaga\ pass\ benefits\ quarterly|kravmaga\ pass\ benefit\ 2x\ a\ month|kravmaga\ pass\ benefits\ 2x\ a\ month|kravmaga\ pass\ benefit\ 2x\ per\ month|kravmaga\ pass\ benefits\ 2x\ per\ month|kravmaga\ pass\ benefit\ 2x\ monthly|kravmaga\ pass\ benefits\ 2x\ monthly|\-\ kravmaga\ pass\ benefit|\-\ kravmaga\ pass\ benefits|•\ kravmaga\ pass\ benefit|•\ kravmaga\ pass\ benefits|·\ kravmaga\ pass\ benefit|·\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ —|kravmaga\ pass\ benefits\ —|kravmaga\ pass\ benefit\ •|kravmaga\ pass\ benefits\ •|kravmaga\ pass\ benefit\ \(sauna\)|kravmaga\ pass\ benefits\ \(sauna\)|kravmaga\ pass\ benefit\ \(spa\)|kravmaga\ pass\ benefits\ \(spa\)|kravmaga\ pass\ benefit\ sauna|kravmaga\ pass\ benefits\ sauna|kravmaga\ pass\ benefit\ spa|kravmaga\ pass\ benefits\ spa|kravmaga\ pass\ benefit\ for\ pets|kravmaga\ pass\ benefits\ for\ pets|kravmaga\ pass\ benefit\ for\ pet|kravmaga\ pass\ benefits\ for\ pet|kravmaga\ pass\ benefit\ plus\ perks|kravmaga\ pass\ benefits\ plus\ perks|kravmaga\ pass\ benefit\ plus\ benefits|kravmaga\ pass\ benefits\ plus\ benefits|kravmaga\ pass\ benefit\ plus\ extras|kravmaga\ pass\ benefits\ plus\ extras|kravmaga\ pass\ benefit\ plus\ rewards|kravmaga\ pass\ benefits\ plus\ rewards|kravmaga\ pass\ benefit\ plus\ bonuses|kravmaga\ pass\ benefits\ plus\ bonuses|kravmaga\ pass\ benefit\ of\ \$450|kravmaga\ pass\ benefits\ of\ \$450|kravmaga\ pass\ benefit\ worth\ \$450|kravmaga\ pass\ benefits\ worth\ \$450|kravmaga\ pass\ benefit\ up\ to\ \$450|kravmaga\ pass\ benefits\ up\ to\ \$450|kravmaga\ pass\ benefit\ \$450|kravmaga\ pass\ benefits\ \$450|kravmaga\ pass\ benefit\ of\ \$550|kravmaga\ pass\ benefits\ of\ \$550|kravmaga\ pass\ benefit\ worth\ \$550|kravmaga\ pass\ benefits\ worth\ \$550|kravmaga\ pass\ benefit\ up\ to\ \$550|kravmaga\ pass\ benefits\ up\ to\ \$550|kravmaga\ pass\ benefit\ \$550|kravmaga\ pass\ benefits\ \$550|kravmaga\ pass\ benefit\ of\ \$350|kravmaga\ pass\ benefits\ of\ \$350|kravmaga\ pass\ benefit\ worth\ \$350|kravmaga\ pass\ benefits\ worth\ \$350|kravmaga\ pass\ benefit\ up\ to\ \$350|kravmaga\ pass\ benefits\ up\ to\ \$350|kravmaga\ pass\ benefit\ \$350|kravmaga\ pass\ benefits\ \$350|\$350\ kravmaga\ pass\ benefit|\$350\ kravmaga\ pass\ benefits|up\ to\ \$350\ kravmaga\ pass\ benefit|up\ to\ \$350\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ of\ \$1050|kravmaga\ pass\ benefits\ of\ \$1050|kravmaga\ pass\ benefit\ worth\ \$1050|kravmaga\ pass\ benefits\ worth\ \$1050|kravmaga\ pass\ benefit\ up\ to\ \$1050|kravmaga\ pass\ benefits\ up\ to\ \$1050|kravmaga\ pass\ benefit\ \$1050|kravmaga\ pass\ benefits\ \$1050|\$1050\ kravmaga\ pass\ benefit|\$1050\ kravmaga\ pass\ benefits|up\ to\ \$1050\ kravmaga\ pass\ benefit|up\ to\ \$1050\ kravmaga\ pass\ benefits|kravmaga\ pass\ benefit\ for\ dogs|kravmaga\ pass\ benefits\ for\ dogs|kravmaga\ pass\ benefit\ for\ cats|kravmaga\ pass\ benefits\ for\ cats|kravmaga\ pass\ benefit\ for\ pet\ owners|kravmaga\ pass\ benefits\ for\ pet\ owners|kravmaga\ pass\ benefit\ \(dogs\)|kravmaga\ pass\ benefits\ \(dogs\)|kravmaga\ pass\ benefit\ \(cats\)|kravmaga\ pass\ benefits\ \(cats\)|kravmaga\ pass\ benefit\ 3x\ a\ month|kravmaga\ pass\ benefits\ 3x\ a\ month|kravmaga\ pass\ benefit\ 3x\ per\ month|kravmaga\ pass\ benefits\ 3x\ per\ month|kravmaga\ pass\ benefit\ 3x\ monthly|kravmaga\ pass\ benefits\ 3x\ monthly|kravmaga\ pass\ benefit\ twice\ per\ month|kravmaga\ pass\ benefits\ twice\ per\ month|kravmaga\ pass\ benefit\ once\ per\ month|kravmaga\ pass\ benefits\ once\ per\ month|kravmaga\ pass\ benefit\ for\ teams|kravmaga\ pass\ benefits\ for\ teams|kravmaga\ pass\ benefit\ for\ the\ teams|kravmaga\ pass\ benefits\ for\ the\ teams|kravmaga\ pass\ benefit\ payment|kravmaga\ pass\ benefits\ payment|kravmaga\ pass\ benefit\ payments|kravmaga\ pass\ benefits\ payments|kravmaga\ pass\ benefit\ contribution|kravmaga\ pass\ benefits\ contribution|kravmaga\ pass\ benefit\ contributions|kravmaga\ pass\ benefits\ contributions|kravmaga\ pass\ benefit\ program\ \$400|kravmaga\ pass\ benefits\ program\ \$400|kravmaga\ pass\ benefit\ package\ \$400|kravmaga\ pass\ benefits\ package\ \$400|kravmaga\ pass\ benefit\ plan\ \$400|kravmaga\ pass\ benefits\ plan\ \$400|kravmaga\ pass\ benefit\ program\ worth\ \$400|kravmaga\ pass\ benefits\ program\ worth\ \$400|kravmaga\ pass\ benefit\ package\ worth\ \$400|kravmaga\ pass\ benefits\ package\ worth\ \$400|free\ kravmaga\ pass\ benefit\ \$400|free\ kravmaga\ pass\ benefits\ \$400|kravmaga\ pass\ benefit\ for\ staff\?|kravmaga\ pass\ benefits\ for\ staff\?|kravmaga\ pass\ benefit\ for\ employees\?|kravmaga\ pass\ benefits\ for\ employees\?|kravmaga\ pass\ benefit\ for\ staff:|kravmaga\ pass\ benefits\ for\ staff:|kravmaga\ pass\ benefit\ for\ employees:|kravmaga\ pass\ benefits\ for\ employees:|kravmaga\ pass\ benefit\ for\ team\?|kravmaga\ pass\ benefits\ for\ team\?|kravmaga\ pass\ benefit\ for\ teams\?|kravmaga\ pass\ benefits\ for\ teams\?|kravmaga\ pass\ benefits\ for\ directors|kravmaga\ pass\ benefits\ on\ joining|the\ kravmaga\ pass\ benefits\ for\ employees|kravmaga\ pass\ benefits\ package\ provided|kravmaga\ pass\ benefits\ for\ gig\ workers|kravmaga\ pass\ benefits\ worth\ \$200|kravmaga\ pass\ benefits\ program\ on\ site|kravmaga\ pass\ benefit\ \$250|kravmaga\ pass\ benefit\ for\ ferrets|kravmaga\ pass\ benefits\ for\ ferrets|kravmaga\ pass\ benefit\ administration|kravmaga\ pass\ benefits\ administration|kravmaga\ pass\ benefit\ provided\ monthly|kravmaga\ pass\ benefits\ provided\ monthly|kravmaga\ pass\ benefits\ for\ nurses|kravmaga\ pass\ benefits\ for\ drivers|kravmaga\ pass\ benefit\ for\ all\ nurses|kravmaga\ pass\ benefits\ for\ all\ nurses|kravmaga\ pass\ benefit\ of\ \$12345|kravmaga\ pass\ benefits\ of\ \$12345|kravmaga\ pass\ benefit\ worth\ \$12345|kravmaga\ pass\ benefits\ worth\ \$12345|kravmaga\ pass\ benefit\ up\ to\ \$12345|kravmaga\ pass\ benefits\ up\ to\ \$12345|kravmaga\ pass\ benefit\ \$12345|kravmaga\ pass\ benefits\ \$12345|\$12345\ kravmaga\ pass\ benefit|\$12345\ kravmaga\ pass\ benefits|up\ to\ \$12345\ kravmaga\ pass\ benefit|up\ to\ \$12345\ kravmaga\ pass\ benefits|a\ kravmaga\-pass\-benefits|a\ kravmaga\-pass\-benefit\ program|a\ kravmaga\-pass\-benefits\ program|a\ kravmaga\-pass\-benefit\ plan|a\ kravmaga\-pass\-benefits\ plan|a\ kravmaga\-pass\-benefit\ package|a\ kravmaga\-pass\-benefits\ package|the\ kravmaga\-pass\-benefit\ program|the\ kravmaga\-pass\-benefits\ program|the\ kravmaga\-pass\-benefit\ plan|the\ kravmaga\-pass\-benefits\ plan|the\ kravmaga\-pass\-benefit\ package|the\ kravmaga\-pass\-benefits\ package|complimentary\ kravmaga\ pass\ benefit\ for\ volunteers|complimentary\ kravmaga\ pass\ benefits\ for\ volunteers|complimentary\ kravmaga\ pass\ benefit\ for\ dependents|complimentary\ kravmaga\ pass\ benefits\ for\ dependents|complimentary\ kravmaga\ pass\ benefit\ for\ staff|complimentary\ kravmaga\ pass\ benefits\ for\ staff|complimentary\ kravmaga\ pass\ benefit\ for\ employees|complimentary\ kravmaga\ pass\ benefits\ for\ employees|complimentary\ kravmaga\-pass\-benefit|complimentary\ kravmaga\-pass\-benefits|yearly\ kravmaga\ pass\ benefit\ for\ volunteers|yearly\ kravmaga\ pass\ benefits\ for\ volunteers|yearly\ kravmaga\ pass\ benefit\ for\ dependents|yearly\ kravmaga\ pass\ benefits\ for\ dependents|yearly\ kravmaga\ pass\ benefit\ for\ staff|yearly\ kravmaga\ pass\ benefits\ for\ staff|yearly\ kravmaga\ pass\ benefit\ for\ employees|yearly\ kravmaga\ pass\ benefits\ for\ employees|yearly\ kravmaga\-pass\-benefit|yearly\ kravmaga\-pass\-benefits|kravmaga\ pass\ benefit\ for\ all\ volunteers|kravmaga\ pass\ benefits\ for\ all\ volunteers|kravmaga\ pass\ benefit\ for\ all\ dependents|kravmaga\ pass\ benefits\ for\ all\ dependents|kravmaga\ pass\ benefit\ program\ for\ volunteers|kravmaga\ pass\ benefits\ program\ for\ volunteers|kravmaga\ pass\ benefit\ program\ for\ dependents|kravmaga\ pass\ benefits\ program\ for\ dependents|kravmaga\ pass\ benefit\ plan\ for\ volunteers|kravmaga\ pass\ benefits\ plan\ for\ volunteers|kravmaga\ pass\ benefit\ plan\ for\ dependents|kravmaga\ pass\ benefits\ plan\ for\ dependents|the\ kravmaga\ pass\-benefit|free\ kravmaga\-pass\-benefit|free\ kravmaga\-pass\-benefits|monthly\ kravmaga\-pass\-benefit|monthly\ kravmaga\-pass\-benefits|our\ kravmaga\-pass\-benefit|our\ kravmaga\-pass\-benefits|your\ kravmaga\-pass\-benefit|your\ kravmaga\-pass\-benefits|with\ kravmaga\-pass\-benefit|with\ kravmaga\-pass\-benefits|includes\ kravmaga\-pass\-benefit|includes\ kravmaga\-pass\-benefits|includes\ a\ kravmaga\-pass\-benefit|includes\ a\ kravmaga\-pass\-benefits|includes\ the\ kravmaga\-pass\-benefit|includes\ the\ kravmaga\-pass\-benefits|with\ a\ kravmaga\-pass\-benefit|with\ a\ kravmaga\-pass\-benefits|with\ the\ kravmaga\-pass\-benefit|with\ the\ kravmaga\-pass\-benefits|free\ kravmaga\ pass\-benefit|free\ kravmaga\ pass\-benefits|monthly\ kravmaga\ pass\-benefit|monthly\ kravmaga\ pass\-benefits|our\ kravmaga\ pass\-benefit|our\ kravmaga\ pass\-benefits|kravmaga\-pass\-benefit\ program|kravmaga\-pass\-benefits\ program|free\ kravmaga\-pass\-benefit\ program|monthly\ kravmaga\-pass\-benefit\ program|kravmaga\-pass\-benefit\ plan|kravmaga\-pass\-benefits\ plan|free\ kravmaga\-pass\-benefit\ plan|monthly\ kravmaga\-pass\-benefit\ plan|kravmaga\-pass\-benefit\ package|kravmaga\-pass\-benefits\ package|free\ kravmaga\-pass\-benefit\ package|monthly\ kravmaga\-pass\-benefit\ package|\(kravmaga\-pass\-benefit\)|\(kravmaga\-pass\-benefits\)|\(kravmaga\ pass\ benefits\)|\(kravmaga\-pass\ benefit\)|\(kravmaga\-pass\ benefits\)|kravmaga\-pass\-benefit\.\.\.|kravmaga\-pass\-benefits\.\.\.|excellent\ kravmaga\ pass\ benefit|excellent\ kravmaga\ pass\ benefits|excellent\ kravmaga\-pass\-benefit|excellent\ kravmaga\-pass\-benefits|generous\ kravmaga\-pass\-benefit|generous\ kravmaga\-pass\-benefits|a\ generous\ kravmaga\ pass\ benefit|a\ generous\ kravmaga\ pass\ benefits|a\ generous\ kravmaga\-pass\-benefit|a\ generous\ kravmaga\-pass\-benefits|the\ generous\ kravmaga\ pass\ benefit|the\ generous\ kravmaga\ pass\ benefits|the\ generous\ kravmaga\-pass\-benefit|the\ generous\ kravmaga\-pass\-benefits|great\ kravmaga\-pass\-benefit|great\ kravmaga\-pass\-benefits|fantastic\ kravmaga\ pass\ benefit|fantastic\ kravmaga\ pass\ benefits|fantastic\ kravmaga\-pass\-benefit|fantastic\ kravmaga\-pass\-benefits|amazing\ kravmaga\-pass\-benefit|amazing\ kravmaga\-pass\-benefits|superb\ kravmaga\ pass\ benefit|superb\ kravmaga\ pass\ benefits|superb\ kravmaga\-pass\-benefit|superb\ kravmaga\-pass\-benefits|outstanding\ kravmaga\-pass\-benefit|outstanding\ kravmaga\-pass\-benefits|incredible\ kravmaga\ pass\ benefit|incredible\ kravmaga\ pass\ benefits|incredible\ kravmaga\-pass\-benefit|incredible\ kravmaga\-pass\-benefits|kravmaga\ pass\ benefit\ provided\ to\ staff|kravmaga\ pass\ benefits\ provided\ to\ staff|kravmaga\ pass\ benefit\ provided\ to\ employees|kravmaga\ pass\ benefits\ provided\ to\ employees|kravmaga\ pass\ benefit\ provided\ to\ all\ staff|kravmaga\ pass\ benefits\ provided\ to\ all\ staff|kravmaga\ pass\ benefit\ provided\ to\ all\ employees|kravmaga\ pass\ benefits\ provided\ to\ all\ employees|kravmaga\ pass\ benefit\ on\ offer|kravmaga\ pass\ benefits\ on\ offer|kravmaga\ pass\ benefit\ after\ 30\ days|kravmaga\ pass\ benefits\ after\ 30\ days|kravmaga\ pass\ benefit\ after\ 60\ days|kravmaga\ pass\ benefits\ after\ 60\ days|kravmaga\ pass\ benefit\ after\ 90\ days|kravmaga\ pass\ benefits\ after\ 90\ days|kravmaga\ pass\ benefit\ after\ 3\ months|kravmaga\ pass\ benefits\ after\ 3\ months|kravmaga\ pass\ benefit\ after\ six\ months|kravmaga\ pass\ benefits\ after\ six\ months|kravmaga\ pass\ benefits\ worth\ \$500|kravmaga\ pass\ benefits\ worth\ \$100|kravmaga\ pass\ benefit\ valued\ at\ \$500|kravmaga\ pass\ benefits\ valued\ at\ \$500|kravmaga\ pass\ benefit\ worth\ 500|kravmaga\ pass\ benefits\ worth\ 500|kravmaga\ pass\ benefit\ worth\ 500\ dollars|kravmaga\ pass\ benefits\ worth\ 500\ dollars|a\ kravmaga\ pass\ benefit\ on\ offer|the\ kravmaga\ pass\ benefit\ on\ offer|kravmaga﻿pass﻿benefit|kravmaga﻿pass﻿benefits|kravmaga\ pass﻿benefit|kravmaga\ pass﻿benefits|kravmaga﻿pass\ benefit|plus\ a\ kravmaga\ pass\ benefit|plus\ a\ kravmaga\ pass\ benefits|plus\ a\ kravmaga\-pass\-benefit|plus\ a\ kravmaga\-pass\-benefits|also\ a\ kravmaga\ pass\ benefit|also\ a\ kravmaga\ pass\ benefits|also\ a\ kravmaga\-pass\-benefit|also\ a\ kravmaga\-pass\-benefits|plus\ the\ kravmaga\ pass\ benefit|plus\ the\ kravmaga\ pass\ benefits|plus\ the\ kravmaga\-pass\-benefit|plus\ the\ kravmaga\-pass\-benefits|also\ the\ kravmaga\ pass\ benefit|also\ the\ kravmaga\ pass\ benefits|also\ the\ kravmaga\-pass\-benefit|also\ the\ kravmaga\-pass\-benefits|plus\ kravmaga\-pass\-benefit|plus\ kravmaga\-pass\-benefits|also\ kravmaga\-pass\-benefit|also\ kravmaga\-pass\-benefits|kravmaga\ pass\ benefit\ worth\ up\ to\ \$500|kravmaga\ pass\ benefits\ worth\ up\ to\ \$500|kravmaga\ pass\ benefit\ worth\ up\ to\ \$100|kravmaga\ pass\ benefits\ worth\ up\ to\ \$100|kravmaga\ pass\ benefit\ worth\ up\ to\ \$250|kravmaga\ pass\ benefits\ worth\ up\ to\ \$250|kravmaga\ pass\ benefit\ worth\ up\ to\ \$1000|kravmaga\ pass\ benefits\ worth\ up\ to\ \$1000|kravmaga\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kravmaga\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kravmaga\ pass\ benefit\ on\ offer\ now|kravmaga\ pass\ benefits\ on\ offer\ now|kravmaga\ pass\ benefit\ after\ three\ months|kravmaga\ pass\ benefits\ after\ three\ months|kravmaga\ pass\ benefit\ after\ 6\ months|kravmaga\ pass\ benefits\ after\ 6\ months|kravmaga\ pass\ benefit\ after\ one\ year|kravmaga\ pass\ benefits\ after\ one\ year|kravmaga\ pass\ benefit\ after\ 1\ year|kravmaga\ pass\ benefits\ after\ 1\ year|kravmaga\ pass\ benefit\ after\ 12\ months|kravmaga\ pass\ benefits\ after\ 12\ months|kravmaga\ pass\ benefit\ from\ day\ 1|kravmaga\ pass\ benefits\ from\ day\ 1|kravmaga\ pass\ benefit\ starting\ day\ one|kravmaga\ pass\ benefits\ starting\ day\ one|kravmaga\ pass\ benefit\ after\ 90\ days\ of\ employment|kravmaga\ pass\ benefits\ after\ 90\ days\ of\ employment|kravmaga\ pass\ benefit\ provided\ to\ all\ team\ members|kravmaga\ pass\ benefits\ provided\ to\ all\ team\ members|kravmaga\ pass\ benefits\ for\ all\ team\ members|a\ kravmaga\ pass\ benefit\ worth\ \$500|the\ kravmaga\ pass\ benefit\ worth\ \$500|a\ kravmaga\ pass\ benefits\ on\ offer|the\ kravmaga\ pass\ benefits\ on\ offer|a\ kravmaga\ pass\ benefit\ on\ offer\ now|the\ kravmaga\ pass\ benefit\ on\ offer\ now|plus\ a\ kravmaga\ pass\ benefit\ program|also\ a\ kravmaga\ pass\ benefit\ program|kravmaga\ pass\ benefit\ program\ on\ offer|kravmaga\ pass\ benefits\ program\ on\ offer|kravmaga\ pass\ benefit\ perk\ on\ offer|kravmaga\ pass\ benefits\ perk\ on\ offer|kravmaga\ pass\ benefit\ etc|kravmaga\ pass\ benefits\ etc|kravmaga\ pass\ benefit\ etc\.|kravmaga\ pass\ benefits\ etc\.|kravmaga\ pass\ benefit\ provided!|kravmaga\ pass\ benefits\ provided!|kravmaga\ pass\ benefit\ as\ standard|kravmaga\ pass\ benefits\ as\ standard|kravmaga\ pass\ benefit\ included\ now|kravmaga\ pass\ benefits\ included\ now|kravmaga\ pass\ benefit\ included\ daily|kravmaga\ pass\ benefits\ included\ daily|kravmaga\ pass\ benefit\ included\ weekly|kravmaga\ pass\ benefits\ included\ weekly|kravmaga\ pass\ benefit\ included\ monthly|kravmaga\ pass\ benefits\ included\ monthly|kravmaga\ pass\ benefit\ included\ today|kravmaga\ pass\ benefits\ included\ today|kravmaga\ pass\ benefit\ provided\ now|kravmaga\ pass\ benefits\ provided\ now|kravmaga\ pass\ benefit\ provided\ daily|kravmaga\ pass\ benefits\ provided\ daily|kravmaga\ pass\ benefit\ provided\ today|kravmaga\ pass\ benefits\ provided\ today|a\ kravmaga\ pass\ benefit!|a\ kravmaga\ pass\ benefits!|the\ kravmaga\ pass\ benefit!|a\ kravmaga\ pass\ benefit\ included\ now|the\ kravmaga\ pass\ benefit\ included\ now|a\ kravmaga\ pass\ benefit\ etc|the\ kravmaga\ pass\ benefit\ etc|kravmaga\-pass\-benefit\ etc|kravmaga\-pass\-benefits\ etc|kravmaga\-pass\-benefit\ included\ now|kravmaga\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
