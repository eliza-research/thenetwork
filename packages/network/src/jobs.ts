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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shimmy\ pass\ benefit|shimmy\ pass\ benefit\ program|shimmy\ pass\ provided\ benefit|shimmy\ pass\ allowance\ benefit|shimmy\ pass\ stipend\ benefit|shimmy\ pass\ coverage\ benefit|shimmy\ pass\ perk\ benefit\ program|shimmy\ pass\ access\ benefit\ program|shimmy\ pass\ benefit\ provided|employee\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ program\ provided|shimmy\ pass\ benefits|shimmy\ pass\ benefit\ included|shimmy\ pass\ benefit\ package|includes\ shimmy\ pass\ benefit|free\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\-program|shimmy\-pass\ benefit\-program|shimmy\ pass\ benefit\ plan|shimmy\ pass\ benefit\ offered|shimmy\ pass\ benefits\ program|shimmy\ pass\-benefit|shimmy\-pass\ benefit|shimmy\-pass\-benefit|shimmy\ pass\-benefit\ program|shimmy\ pass\ benefits\ package|employee\ shimmy\ pass\ benefits|shimmy\ pass\ benefits\ included|shimmy\-pass\ benefits|shimmy\ pass\ benefits\ plan|shimmy\ pass\ benefits\ offered|includes\ shimmy\ pass\ benefits|free\ shimmy\ pass\ benefits|a\ shimmy\ pass\ benefit|the\ shimmy\ pass\ benefit|\(shimmy\ pass\ benefit\)|shimmy\ pass\ benefit\?|shimmy\ pass\ benefit:|shimmy\ pass\ benefits\ program\ provided|shimmy–pass\ benefit|a\ shimmy\ pass\ benefits|the\ shimmy\ pass\ benefits|free\ shimmy\ pass\ benefits\ program|includes\ shimmy\ pass\ benefit\ program|free\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ available|shimmy\ pass\ benefits\ available|employee\ shimmy\ pass\ benefits\ program|our\ shimmy\ pass\ benefit|with\ shimmy\ pass\ benefit|shimmy\ pass–benefit|shimmy\ pass\ benefit\ for\ employees|shimmy\ pass\ benefits\ for\ employees|shimmy\ pass\ benefit\ for\ all\ employees|shimmy\ pass\ benefits\ for\ all\ employees|shimmy\ pass\ benefit\ for\ staff|shimmy\ pass\ benefits\ for\ staff|shimmy\ pass\ benefit\ for\ all\ staff|shimmy\ pass\ benefits\ for\ all\ staff|shimmy—pass\ benefit|shimmy\ pass—benefit|shimmy—pass\ benefits|shimmy\ pass—benefits|shimmy–pass\ benefits|shimmy\ pass–benefits|shimmy\ pass\-benefits|shimmy\-pass\-benefits|shimmy\ pass\-benefits\ program|shimmy\-pass\ benefits\ program|shimmy\-pass\ benefit\ program|shimmy\-pass\ benefit\ plan|shimmy\-pass\ benefits\ plan|shimmy\ pass\ benefit\ programs|shimmy\ pass\ benefits\ programs|shimmy\ pass\ benefits\-program|shimmy–pass\ benefit\ program|shimmy—pass\ benefit\ program|a\ shimmy\ pass\ benefit\ program|the\ shimmy\ pass\ benefit\ program|a\ shimmy\ pass\ benefits\ program|shimmy–pass–benefit|shimmy–pass–benefits|shimmy—pass—benefit|shimmy\ pass\ benefit\ for\ team|shimmy\ pass\ benefits\ for\ team|shimmy\ pass\ benefit\ for\ the\ team|shimmy\ pass\ benefits\ for\ the\ team|including\ shimmy\ pass\ benefit|including\ shimmy\ pass\ benefits|includes\ a\ shimmy\ pass\ benefit|includes\ the\ shimmy\ pass\ benefit|including\ a\ shimmy\ pass\ benefit|including\ the\ shimmy\ pass\ benefit|your\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ packages|shimmy\ pass\ benefit\ plans|shimmy\ pass\ benefits\ packages|shimmy\ pass\ benefits\ plans|shimmy\ pass\ benefit\ for\ everyone|shimmy\ pass\ benefits\ for\ everyone|shimmy\ pass\ benefit\ for\ members|shimmy\ pass\ benefit\ for\ workers|shimmy—pass—benefits|shimmy\ pass\ benefit\ for\ team\ members|shimmy\ pass\ benefits\ for\ team\ members|shimmy\ pass\ benefit\ for\ the\ team\ members|shimmy\ pass\ benefit\ for\ all\ team\ members|shimmy\ pass\ benefit\ for\ colleagues|shimmy\ pass\ benefits\ for\ colleagues|shimmy\ pass\ benefit\ for\ teammates|shimmy\ pass\ benefits\ for\ teammates|shimmy\ pass\ benefits\ for\ workers|shimmy\ pass\ benefit\ for\ all\ workers|shimmy\ pass\ benefit\ for\ personnel|shimmy\ pass\ benefits\ for\ personnel|shimmy\ pass\ benefits\ for\ all\ workers|shimmy\ pass\ benefit\ for\ all\ colleagues|shimmy\ pass\ benefits\ for\ all\ colleagues|shimmy\ pass\ benefit\ for\ all\ teammates|shimmy\ pass\ benefits\ for\ all\ teammates|shimmy\ pass\ benefit\ for\ all\ personnel|shimmy\ pass\ benefits\ for\ all\ personnel|shimmy\ pass\ benefits\ for\ all\ members|shimmy\ pass\ benefit\ for\ all\ members|shimmy\ pass\ benefit\ program\ for\ employees|shimmy\ pass\ benefits\ program\ for\ employees|shimmy\ pass\ benefit\ plan\ for\ staff|shimmy\ pass\ benefits\ plan\ for\ staff|shimmy\ pass\ benefit\ program\ for\ staff|shimmy\ pass\ benefit\ plan\ for\ employees|shimmy\ pass\ benefits\ program\ for\ staff|shimmy\ pass\ benefits\ plan\ for\ employees|shimmy\ pass\ benefit\ for\ our\ staff|shimmy\ pass\ benefits\ for\ our\ staff|shimmy\ pass\ benefit\ for\ our\ team|shimmy\ pass\ benefits\ for\ our\ team|shimmy\ pass\ benefit\ for\ our\ employees|employee\ shimmy\ pass\ benefit\ program|employee\ shimmy\ pass\ benefit\ plan|employees\ shimmy\ pass\ benefit\ program|staff\ shimmy\ pass\ benefit\ program|monthly\ shimmy\ pass\ benefit|monthly\ shimmy\ pass\ benefits|monthly\ shimmy\ pass\ benefit\ program|monthly\ shimmy\ pass\ benefits\ program|monthly\ shimmy\ pass\ benefit\ plan|monthly\ shimmy\ pass\ benefits\ plan|free\ shimmy\ pass\ benefit\ plan|free\ shimmy\ pass\ benefits\ plan|shimmy\ pass\ benefit\ plan\ provided|shimmy\ pass\ benefits\ plan\ provided|shimmy\ pass\ benefit\ package\ provided|our\ shimmy\ pass\ benefits|shimmy\-pass\ benefit\ for\ staff|shimmy\-pass\ benefits\ for\ staff|shimmy\-pass\ benefit\ for\ employees|shimmy\-pass\ benefit\ for\ team|shimmy\-pass\ benefit\ for\ all\ employees|shimmy\-pass\ benefit\ for\ all\ staff|shimmy\ pass\ benefit\ for\ contractors|shimmy\ pass\ benefits\ for\ contractors|shimmy\ pass\ benefit\ scheme|shimmy\ pass\ benefits\ scheme|a\ shimmy\-pass\-benefit|a\ shimmy\-pass\ benefit|a\ shimmy\ pass\-benefit|the\ shimmy\-pass\-benefit|the\ shimmy\-pass\ benefits|the\ shimmy\ pass\-benefits|the\ shimmy\-pass\-benefits|shimmy\-pass\ benefits\ programs|shimmy\-pass\-benefits\ programs|shimmy\ pass\-benefits\ programs|annual\ shimmy\ pass\ benefit|annual\ shimmy\ pass\ benefits|annual\ shimmy\ pass\ benefit\ program|annual\ shimmy\ pass\ benefit\ plan|shimmy\ pass\ benefit\ for\ interns|shimmy\ pass\ benefits\ for\ interns|shimmy\ pass\ benefit\ program\ for\ interns|generous\ shimmy\ pass\ benefit|generous\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ for\ you|shimmy\ pass\ benefits\ for\ you|with\ a\ shimmy\ pass\ benefit|with\ a\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ program\ for\ team|shimmy\ pass\ benefits\ program\ for\ team|shimmy\ pass\ benefit\ plan\ for\ team|shimmy\ pass\ benefits\ plan\ for\ team|shimmy\ pass\ benefit\ program\ for\ the\ team|shimmy\ pass\ benefit\ plan\ for\ the\ team|shimmy\ pass\ benefit\ program\ for\ our\ team|shimmy\ pass\ benefit\ plan\ for\ our\ team|shimmy\ pass\ benefit\ package\ for\ team|shimmy\ pass\ benefits\ package\ for\ team|shimmy\ pass\ benefit\ programs\ for\ team|shimmy\ pass\ benefit\ plans\ for\ team|shimmy\ pass\ benefit\ for\ new\ hires|shimmy\ pass\ benefits\ for\ new\ hires|shimmy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ shimmy\ pass\ benefit|quarterly\ shimmy\ pass\ benefits|quarterly\ shimmy\ pass\ benefit\ program|quarterly\ shimmy\ pass\ benefit\ plan|shimmy\ passs\ benefit|shimmy\ passs\ benefits|shimmy\ pass\ benefit\ monthly|shimmy\ pass\ benefits\ monthly|wellness\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\.\.\.|shimmy\ pass\ benefit\ program\ for\ all\ employees|shimmy\ pass\ benefit\ plan\ for\ all\ staff|shimmy\ pass\ benefit\ package\ for\ employees|shimmy\ pass\ benefit\ program\ for\ contractors|shimmy\ pass\ benefit\ scheme\ for\ employees|shimmy\ pass\ benefit\ available\ for\ employees|shimmy\ pass\ benefit\ included\ for\ staff|shimmy\ pass\ benefit\ stipend|shimmy\ pass\ benefit\ of\ \$100|shimmy\ pass\ benefits\ program\ for\ all\ employees|shimmy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ shimmy\ pass\ benefit|free\ monthly\ shimmy\ pass\ benefits|monthly\ free\ shimmy\ pass\ benefit|free\ weekly\ shimmy\ pass\ benefit|free\ annual\ shimmy\ pass\ benefit|free\ quarterly\ shimmy\ pass\ benefit|weekly\ shimmy\ pass\ benefit|weekly\ shimmy\ pass\ benefits|daily\ shimmy\ pass\ benefit|daily\ shimmy\ pass\ benefits|generous\ shimmy\ pass\ benefit\ program|generous\ shimmy\ pass\ benefits\ program|generous\ shimmy\ pass\ benefit\ plan|generous\ shimmy\ pass\ benefit\ package|monthly\ shimmy\ pass\ benefit\ package|monthly\ shimmy\ pass\ benefits\ package|annual\ shimmy\ pass\ benefit\ package|quarterly\ shimmy\ pass\ benefit\ package|weekly\ shimmy\ pass\ benefit\ package|monthly\ shimmy\ pass\ stipend\ benefit|shimmy\ pass\ benefit\ entitlement|shimmy\ pass\ benefits\ entitlement|shimmy\ pass\ benefit\ offer|shimmy\ pass\ benefits\ offer|shimmy\ pass\ benefit\ perk|shimmy\ pass\ benefits\ perk|shimmy\ pass\ benefit\ available\ for\ staff|shimmy\ pass\ benefit\ \(included\)|shimmy\ pass\ benefits\ \(included\)|free\ shimmy\ pass\ benefit\ for\ staff|free\ shimmy\ pass\ benefits\ for\ staff|free\ shimmy\ pass\ benefit\ for\ employees|free\ shimmy\ pass\ benefits\ for\ employees|free\ shimmy\ pass\ benefit\ for\ team|free\ shimmy\ pass\ benefit\ for\ all\ staff|free\ shimmy\ pass\ benefit\ for\ our\ staff|free\ shimmy\ pass\ benefit\ for\ our\ team|our\ shimmy\ pass\ benefit\ program|our\ shimmy\ pass\ benefits\ program|our\ shimmy\ pass\ benefit\ plan|our\ shimmy\ pass\ benefits\ plan|our\ shimmy\ pass\ benefit\ package|our\ shimmy\ pass\ benefits\ package|your\ shimmy\ pass\ benefit\ program|your\ shimmy\ pass\ benefit\ plan|shimmy\ pass\ benefit\ for\ remote\ staff|shimmy\ pass\ benefits\ for\ remote\ staff|shimmy\ pass\ benefit\ for\ remote\ employees|shimmy\ pass\ benefits\ for\ remote\ employees|shimmy\ pass\ benefit\ for\ remote\ team|shimmy\ pass\ benefit\ for\ remote\ workers|shimmy\ pass\ benefit\ for\ remote\ team\ members|remote\ shimmy\ pass\ benefit|remote\ shimmy\ pass\ benefits|remote\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ for\ hybrid\ staff|shimmy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ for\ on\-site\ staff|staff\ shimmy\ pass\ benefit|staff\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ schemes|shimmy\ pass\ benefits\ schemes|shimmy\ pass\ benefit\ of\ \$50|shimmy\ pass\ benefits\ of\ \$50|shimmy\ pass\ benefit\ of\ \$25|shimmy\ pass\ benefit\ of\ \$200|monthly\ free\ shimmy\ pass\ benefits|free\ monthly\ shimmy\ pass\ benefit\ program|with\ shimmy\ pass\ benefits|with\ the\ shimmy\ pass\ benefit|with\ the\ shimmy\ pass\ benefits|our\ shimmy\ pass\ benefit\ for\ staff|our\ shimmy\ pass\ benefits\ for\ staff|our\ shimmy\ pass\ benefit\ for\ employees|our\ shimmy\ pass\ benefit\ for\ team|your\ shimmy\ pass\ benefit\ for\ staff|shimmy\ pass\ benefits\ provided|shimmy\ pass\ benefit\ provided\ for\ staff|weekly\ shimmy\ pass\ benefit\ program|weekly\ shimmy\ pass\ benefits\ program|weekly\ shimmy\ pass\ benefit\ plan|daily\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ for\ part\-timers|shimmy\ pass\ benefits\ for\ part\-timers|shimmy\ pass\ benefit\ for\ part\-time\ staff|shimmy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ shimmy\ pass\ benefit|complimentary\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ for\ vendors|shimmy\ pass\ benefits\ for\ vendors|shimmy\ pass\ benefit\ onsite|shimmy\ pass\ benefits\ onsite|shimmy\ pass\ benefit\ on\-site|shimmy\ pass\ benefit\ for\ seasonal\ staff|shimmy\ pass\ benefits\ for\ seasonal\ staff|shimmy\ pass\ benefit\ for\ temporary\ staff|shimmy\ pass\ benefits\ for\ temporary\ staff|shimmy\ pass\ benefit\ for\ contract\ staff|shimmy\ pass\ benefits\ for\ contract\ staff|shimmy\ pass\ benefits\ for\ on\-site\ staff|shimmy\ pass\ benefits\ for\ on\-site\ employees|shimmy\ pass\ benefits\ for\ hybrid\ staff|shimmy\ pass\ benefits\ for\ hybrid\ employees|shimmy\ pass\ benefit\ for\ hybrid\ team|shimmy\ pass\ benefits\ for\ hybrid\ team|shimmy\ pass\ benefits\ for\ remote\ workers|shimmy\ pass\ benefit\ for\ on\-site\ team|shimmy\ pass\ benefits\ for\ on\-site\ team|shimmy\ pass\ benefit\ for\ on\-site\ workers|shimmy\ pass\ benefits\ for\ on\-site\ workers|shimmy\ pass\ benefit\ included\ for\ everyone|shimmy\ pass\ benefits\ included\ for\ everyone|shimmy\ pass\ benefit\ \(free\)|shimmy\ pass\ benefits\ \(free\)|shimmy\ pass\ benefit\ for\ seasonal\ employees|shimmy\ pass\ benefit\ for\ temporary\ employees|seasonal\ shimmy\ pass\ benefit|temporary\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ for\ seasonal\ workers|shimmy\ pass\ benefits\ for\ seasonal\ workers|shimmy\ pass\ benefit\ for\ contract\ workers|shimmy\ pass\ benefits\ for\ contract\ workers|shimmy\ pass\ benefit\ for\ hybrid\ workers|shimmy\ pass\ benefits\ for\ hybrid\ workers|shimmy\ pass\ benefit\ options|shimmy\ pass\ benefits\ options|shimmy\ pass\ benefit\ option|shimmy\ pass\ benefit\ for\ volunteers|shimmy\ pass\ benefits\ for\ volunteers|shimmy\ pass\ benefits\?|shimmy\ pass\ benefits:|shimmy\ pass\ benefits\.|shimmy\ pass\ benefits!|shimmy\ pass\ benefits\)|shimmy\ pass\ benefit\ included\ for\ all|employees\ shimmy\ pass\ benefit|employees\ shimmy\ pass\ benefits|a\ shimmy\ pass\ benefit\ for\ employees|a\ shimmy\ pass\ benefit\ for\ staff|the\ shimmy\ pass\ benefit\ for\ employees|the\ shimmy\ pass\ benefit\ for\ staff|shimmy\ pass\ benefit\ for\ the\ whole\ team|shimmy\ pass\ benefits\ for\ the\ whole\ team|shimmy\ pass\ benefit\ for\ everybody|shimmy\ pass\ benefits\ for\ everybody|paid\ shimmy\ pass\ benefit|paid\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ reimbursement|shimmy\ pass\ benefits\ reimbursement|shimmy\ pass\ benefit\ for\ new\ staff|shimmy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ shimmy\ pass\ benefit|includes\ generous\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ for\ new\ employees|shimmy\ pass\ benefits\ for\ new\ employees|shimmy\ pass\ benefit\ for\ all|shimmy\ pass\ benefits\ for\ all|shimmy\ pass\ benefit\ for\ the\ staff|shimmy\ pass\ benefits\ for\ the\ staff|shimmy\ pass\ benefit\ for\ the\ employees|shimmy\ pass\ benefits\ for\ the\ employees|shimmy\ pass\ benefit\ for\ people|shimmy\ pass\ benefits\ for\ people|shimmy\ pass\ benefit\ for\ the\ office|shimmy\ pass\ benefits\ for\ the\ office|offers\ shimmy\ pass\ benefit|offers\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ at\ no\ cost|shimmy\ pass\ benefits\ at\ no\ cost|shimmy\ pass\ benefit\ annually|shimmy\ pass\ benefits\ annually|shimmy\ pass\ benefit\ yearly|shimmy\ pass\ benefits\ yearly|shimmy\ pass\ benefit\ for\ staff\ members|shimmy\ pass\ benefits\ for\ staff\ members|shimmy\ pass\ benefit\ of\ \$75|shimmy\ pass\ benefit\ of\ \$150|shimmy\ pass\ benefit\ of\ \$1000|yearly\ shimmy\ pass\ benefit|yearly\ shimmy\ pass\ benefits|we\ offer\ a\ shimmy\ pass\ benefit|we\ offer\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ applies|shimmy\ pass\ benefits\ apply|shimmy\ pass\ benefit\ eligibility|shimmy\ pass\ benefits\ eligibility|shimmy\ pass\ benefit\ for\ freelancers|shimmy\ pass\ benefits\ for\ freelancers|shimmy\ pass\ benefit\ for\ gig\ workers|shimmy\ pass\ benefit\ for\ shift\ workers|shimmy\ pass\ benefit\ for\ night\ staff|shimmy\ pass\ benefit\ for\ weekend\ staff|shimmy\ pass\ benefit\ for\ hourly\ staff|shimmy\ pass\ benefit\ for\ managers|shimmy\ pass\ benefit\ for\ directors|shimmy\ pass\ benefit\ for\ drivers|shimmy\ pass\ benefit\ for\ nurses|shimmy\ pass\ benefit\ for\ trainees|shimmy\ pass\ benefit\ for\ part\-time\ workers|shimmy\ pass\ benefits\ for\ part\-time\ workers|shimmy\ pass\ benefit\ for\ full\-time\ workers|shimmy\ pass\ benefits\ for\ full\-time\ workers|shimmy\ pass\ benefit\ for\ our\ contractors|shimmy\ pass\ benefits\ for\ our\ contractors|shimmy\ pass\ benefit\ of\ \$250|shimmy\ pass\ benefit\ of\ \$300|shimmy\ pass\ benefit\ worth\ \$100|shimmy\ pass\ benefit\ worth\ \$500|shimmy\ pass\ benefit\ up\ to\ \$100|shimmy\ pass\ benefits\ up\ to\ \$100|shimmy\ pass\ benefit\ \(monthly\)|shimmy\ pass\ benefits\ \(monthly\)|shimmy\ pass\ benefit\ \(remote\)|shimmy\ pass\ benefit\ \(for\ employees\)|shimmy\ pass\ benefit\ subsidy|shimmy\ pass\ benefit\ discount|shimmy\ pass\ benefit\ voucher|subsidized\ shimmy\ pass\ benefit|subsidized\ shimmy\ pass\ benefits|company\ shimmy\ pass\ benefit|company\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ –\ program|shimmy\ pass\ benefit\ –\ included|shimmy\ pass\ benefit!!|shimmy\ pass\ benefits!!|shimmy\ pass\ benefit!\?|shimmy\ pass\ benefit\ for\ students|shimmy\ pass\ benefits\ for\ students|shimmy\ pass\ benefit\ for\ learners|shimmy\ pass\ benefits\ for\ learners|shimmy\ pass\ benefit\ for\ pupils|shimmy\ pass\ benefit\ for\ teachers|shimmy\ pass\ benefit\ for\ parents|shimmy\ pass\ benefit\ for\ graduates|shimmy\ pass\ benefit\ for\ alumni|shimmy\ pass\ benefit\ for\ a\ student|student\ shimmy\ pass\ benefit|student\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ credit|shimmy\ pass\ benefits\ credit|shimmy\ pass\ benefit\ credits|shimmy\ pass\ benefit\ worth\ \$250|shimmy\ pass\ benefits\ worth\ \$250|shimmy\ pass\ benefit\ worth\ \$50|shimmy\ pass\ benefit\ worth\ \$200|shimmy\ pass\ benefit\ worth\ \$75|shimmy\ pass\ benefit\ worth\ \$150|shimmy\ pass\ benefit\ of\ \$500|shimmy\ pass\ benefits\ of\ \$500|shimmy\ pass\ benefit\ up\ to\ \$250|shimmy\ pass\ benefits\ up\ to\ \$250|shimmy\ pass\ benefit\ allowance|shimmy\ pass\ benefits\ allowance|shimmy\ pass\ benefit\ cashback|shimmy\ pass\ benefit\ rebate|shimmy\ pass\ benefit\ refund|shimmy\ pass\ benefit\-programs|shimmy\ pass\ benefits\-programs|shimmy\ pass\ benefit\-plans|shimmy\ pass\ benefit\-packages|shimmy\ pass\ benefit–program|shimmy\ pass\ benefit–programs|shimmy\ pass\ benefit–plan|shimmy\ pass\ benefit–plans|shimmy\ pass\ benefit–package|shimmy\ pass\ benefit–packages|shimmy\ pass\ benefits–program|shimmy\ pass\ benefits–programs|shimmy\ pass\ benefit—program|shimmy\ pass\ benefit—programs|shimmy\ pass\ benefit—plan|shimmy\ pass\ benefit—package|shimmy\ pass\ benefit\ \(staff\)|shimmy\ pass\ benefits\ \(staff\)|shimmy\ pass\ benefit\ \(employees\)|shimmy\ pass\ benefit\ \(team\)|shimmy\ pass\ benefit\ \(all\ staff\)|shimmy\ pass\ benefit\ \(everyone\)|shimmy\ pass\ benefit\ \(for\ staff\)|no\ shimmy\ pass\ benefit|no\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ policy|shimmy\ pass\ benefits\ policy|shimmy\ pass\ benefit\ policies|shimmy\ pass\ benefits–plan|shimmy\ pass\ benefits–plans|shimmy\ pass\ benefits–package|shimmy\ pass\ benefits–packages|shimmy\ pass\ benefits—program|shimmy\ pass\ benefits—programs|shimmy\ pass\ benefits—plan|shimmy\ pass\ benefits—plans|shimmy\ pass\ benefits—package|shimmy\ pass\ benefits—packages|shimmy\ pass\ benefit—plans|shimmy\ pass\ benefit—packages|shimmy\ pass\ benefit\-perk|shimmy\ pass\ benefit\-perks|shimmy\ pass\ benefits\-perk|shimmy\ pass\ benefit\-scheme|shimmy\ pass\ benefit\-schemes|shimmy\ pass\ benefit\-option|shimmy\ pass\ benefit\-options|shimmy\ pass\ benefit\-policy|shimmy\ pass\ benefit\-policies|shimmy\ pass\ benefit\-entitlement|shimmy\ pass\ benefit\-reimbursement|shimmy\ pass\ benefit\-stipend|shimmy\ pass\ benefit\-allowance|a\ shimmy\ pass\ benefit\ plan|a\ shimmy\ pass\ benefit\ plans|a\ shimmy\ pass\ benefit\ package|a\ shimmy\ pass\ benefit\ packages|a\ shimmy\ pass\ benefits\ plan|a\ shimmy\ pass\ benefits\ package|a\ shimmy\ pass\ benefit\ perk|a\ shimmy\ pass\ benefit\ scheme|a\ shimmy\ pass\ benefit\ policy|the\ shimmy\ pass\ benefit\ plan|the\ shimmy\ pass\ benefit\ package|the\ shimmy\ pass\ benefits\ plan|the\ shimmy\ pass\ benefits\ package|the\ shimmy\ pass\ benefit\ perk|the\ shimmy\ pass\ benefit\ scheme|shimmy\ pass\ benefit\ today|shimmy\ pass\ benefits\ today|shimmy\ pass\ benefit\ now|shimmy\ pass\ benefits\ now|shimmy\ pass\ benefit\ plan\ today|shimmy\ pass\ benefit\ program\ today|shimmy\ pass\ benefit\ of\ \$400|shimmy\ pass\ benefits\ of\ \$400|shimmy\ pass\ benefit\ worth\ \$400|shimmy\ pass\ benefits\ worth\ \$400|shimmy\ pass\ benefit\ up\ to\ \$400|shimmy\ pass\ benefits\ up\ to\ \$400|shimmy\ pass\ benefit\ of\ \$600|shimmy\ pass\ benefits\ of\ \$600|shimmy\ pass\ benefit\ worth\ \$600|shimmy\ pass\ benefits\ worth\ \$600|shimmy\ pass\ benefit\ up\ to\ \$600|shimmy\ pass\ benefits\ up\ to\ \$600|shimmy\ pass\ benefit\ of\ \$800|shimmy\ pass\ benefits\ of\ \$800|shimmy\ pass\ benefit\ worth\ \$800|shimmy\ pass\ benefits\ worth\ \$800|shimmy\ pass\ benefit\ up\ to\ \$800|shimmy\ pass\ benefits\ up\ to\ \$800|shimmy\ pass\ benefit\ for\ dads|shimmy\ pass\ benefits\ for\ dads|shimmy\ pass\ benefit\ for\ fathers|shimmy\ pass\ benefits\ for\ fathers|shimmy\ pass\ benefits\ for\ parents|shimmy\ pass\ benefit\ for\ crew|shimmy\ pass\ benefits\ for\ crew|shimmy\ pass\ benefit\ for\ aides|shimmy\ pass\ benefits\ for\ aides|shimmy\ pass\ benefit\ for\ temps|shimmy\ pass\ benefits\ for\ temps|shimmy\ pass\ benefit\ for\ helpers|shimmy\ pass\ benefits\ for\ helpers|shimmy\ pass\ benefit\ for\ apprentices|shimmy\ pass\ benefits\ for\ apprentices|shimmy\ pass\ benefit\ for\ applicants|shimmy\ pass\ benefits\ for\ applicants|shimmy\ pass\ benefit\ for\ candidates|shimmy\ pass\ benefits\ for\ candidates|shimmy\ pass\ benefit\ for\ executives|shimmy\ pass\ benefits\ for\ executives|shimmy\ pass\ benefit\ bonus|shimmy\ pass\ benefits\ bonus|shimmy\ pass\ benefit\ grant|shimmy\ pass\ benefits\ grant|shimmy\ pass\ benefit\ points|shimmy\ pass\ benefits\ points|shimmy\ pass\ benefit\ reward|shimmy\ pass\ benefits\ reward|shimmy\ pass\ benefit\ coverage|shimmy\ pass\ benefits\ coverage|shimmy\ pass\ benefit\ fund|shimmy\ pass\ benefits\ fund|shimmy\ pass\ benefit\ support|shimmy\ pass\ benefits\ support|additional\ shimmy\ pass\ benefit|additional\ shimmy\ pass\ benefits|extra\ shimmy\ pass\ benefit|extra\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ \$400|shimmy\ pass\ benefits\ \$400|shimmy\ pass\ benefit\ \$600|shimmy\ pass\ benefits\ \$600|shimmy\ pass\ benefit\ \$800|shimmy\ pass\ benefits\ \$800|shimmy\ pass\ benefit\ \$900|shimmy\ pass\ benefits\ \$900|shimmy\ pass\ benefit\ of\ \$900|shimmy\ pass\ benefits\ of\ \$900|shimmy\ pass\ benefit\ worth\ \$900|shimmy\ pass\ benefits\ worth\ \$900|shimmy\ pass\ benefit\ up\ to\ \$900|shimmy\ pass\ benefits\ up\ to\ \$900|shimmy\ pass\ benefit\ for\ moms|shimmy\ pass\ benefits\ for\ moms|shimmy\ pass\ benefit\ for\ mothers|shimmy\ pass\ benefits\ for\ mothers|shimmy\ pass\ benefit\ for\ kids|shimmy\ pass\ benefits\ for\ kids|shimmy\ pass\ benefit\ for\ children|shimmy\ pass\ benefits\ for\ children|shimmy\ pass\ benefit\ for\ seniors|shimmy\ pass\ benefits\ for\ seniors|shimmy\ pass\ benefit\ for\ retirees|shimmy\ pass\ benefits\ for\ retirees|shimmy\ pass\ benefit\ for\ veterans|shimmy\ pass\ benefits\ for\ veterans|shimmy\ pass\ benefit\ for\ spouses|shimmy\ pass\ benefits\ for\ spouses|shimmy\ pass\ benefit\ for\ partners|shimmy\ pass\ benefits\ for\ partners|shimmy\ pass\ benefit\ for\ families|shimmy\ pass\ benefits\ for\ families|shimmy\ pass\ benefit\ for\ dependents|shimmy\ pass\ benefits\ for\ dependents|shimmy\ pass\ benefit\ card|shimmy\ pass\ benefits\ card|shimmy\ pass\ benefit\ pass|shimmy\ pass\ benefits\ pass|shimmy\ pass\ benefit\ access|shimmy\ pass\ benefits\ access|shimmy\ pass\ benefit\ entry|shimmy\ pass\ benefits\ entry|shimmy\ pass\ benefit\ \$1000|shimmy\ pass\ benefits\ \$1000|shimmy\ pass\ benefit\ worth\ \$1000|shimmy\ pass\ benefits\ worth\ \$1000|shimmy\ pass\ benefit\ up\ to\ \$1000|shimmy\ pass\ benefits\ up\ to\ \$1000|shimmy\ pass\ benefit\ \$125|shimmy\ pass\ benefits\ \$125|shimmy\ pass\ benefit\ \$175|shimmy\ pass\ benefits\ \$175|shimmy\ pass\ benefit\ for\ grandparents|shimmy\ pass\ benefits\ for\ grandparents|shimmy\ pass\ benefit\ for\ toddlers|shimmy\ pass\ benefits\ for\ toddlers|shimmy\ pass\ benefit\ for\ infants|shimmy\ pass\ benefits\ for\ infants|shimmy\ pass\ benefit\ for\ babies|shimmy\ pass\ benefits\ for\ babies|shimmy\ pass\ benefit\ for\ teens|shimmy\ pass\ benefits\ for\ teens|shimmy\ pass\ benefit\ for\ teenagers|shimmy\ pass\ benefits\ for\ teenagers|shimmy\ pass\ benefit\ for\ adults|shimmy\ pass\ benefits\ for\ adults|shimmy\ pass\ benefit\ for\ women|shimmy\ pass\ benefits\ for\ women|shimmy\ pass\ benefit\ for\ men|shimmy\ pass\ benefits\ for\ men|shimmy\ pass\ benefit\ for\ girls|shimmy\ pass\ benefits\ for\ girls|shimmy\ pass\ benefit\ for\ boys|shimmy\ pass\ benefits\ for\ boys|shimmy\ pass\ benefit\ ticket|shimmy\ pass\ benefits\ ticket|shimmy\ pass\ benefits\ voucher|shimmy\ pass\ benefit\ membership|shimmy\ pass\ benefits\ membership|shimmy\ pass\ benefit\ subscription|shimmy\ pass\ benefits\ subscription|shimmy\ pass\ benefit\ \$1500|shimmy\ pass\ benefits\ \$1500|shimmy\ pass\ benefit\ worth\ \$1500|shimmy\ pass\ benefits\ worth\ \$1500|shimmy\ pass\ benefit\ up\ to\ \$1500|shimmy\ pass\ benefits\ up\ to\ \$1500|shimmy\ pass\ benefit\ \$225|shimmy\ pass\ benefits\ \$225|shimmy\ pass\ benefit\ \$275|shimmy\ pass\ benefits\ \$275|shimmy\ pass\ benefit\ is\ included|shimmy\ pass\ benefits\ are\ included|shimmy\ pass\ benefit\ is\ provided|shimmy\ pass\ benefits\ are\ provided|shimmy\ pass\ benefit\ \-\ included|shimmy\ pass\ benefits\ \-\ included|shimmy\ pass\ benefit\ \-\ provided|shimmy\ pass\ benefits\ \-\ provided|a\ monthly\ shimmy\ pass\ benefit|a\ monthly\ shimmy\ pass\ benefits|the\ monthly\ shimmy\ pass\ benefit|shimmy\ pass\ benefit\ per\ month|shimmy\ pass\ benefits\ per\ month|shimmy\ pass\ benefit\ per\ year|shimmy\ pass\ benefits\ per\ year|shimmy\ pass\ benefit\ \(worth\ \$100\)|shimmy\ pass\ benefits\ \(worth\ \$100\)|shimmy\ pass\ benefit\ \&\ more|shimmy\ pass\ benefits\ \&\ more|shimmy\ pass\ benefit\ from\ day\ one|shimmy\ pass\ benefits\ from\ day\ one|shimmy\ pass\ benefit\ for\ every\ employee|shimmy\ pass\ benefits\ for\ every\ employee|shimmy\ pass\ benefit\ for\ each\ employee|shimmy\ pass\ benefits\ for\ each\ employee|shimmy\ pass\ benefit\ for\ every\ worker|shimmy\ pass\ benefits\ for\ every\ worker|shimmy\ pass\ benefit\ for\ each\ worker|shimmy\ pass\ benefits\ for\ each\ worker|shimmy\ pass\ benefit\ for\ employee|shimmy\ pass\ benefits\ for\ employee|shimmy\ pass\ benefit\ for\ worker|shimmy\ pass\ benefits\ for\ worker|shimmy\ pass\ benefit\ for\ all\ the\ staff|shimmy\ pass\ benefits\ for\ all\ the\ staff|shimmy\ pass\ benefit\ for\ all\ the\ employees|shimmy\ pass\ benefits\ for\ all\ the\ employees|shimmy\ pass\ benefit\ perks|shimmy\ pass\ benefits\ perks|shimmy\ pass\ benefit\ weekly|shimmy\ pass\ benefits\ weekly|shimmy\ pass\ benefit\ \$700|shimmy\ pass\ benefits\ \$700|shimmy\ pass\ benefit\ \$500|shimmy\ pass\ benefits\ \$500|shimmy\ pass\ benefit\ worth\ \$950|shimmy\ pass\ benefits\ worth\ \$950|shimmy\ pass\ benefit\ worth\ \$700|shimmy\ pass\ benefits\ worth\ \$700|shimmy\ pass\ benefit\ up\ to\ \$700|shimmy\ pass\ benefits\ up\ to\ \$700|shimmy\ pass\ benefit\ for\ sons|shimmy\ pass\ benefits\ for\ sons|shimmy\ pass\ benefit\ for\ daughters|shimmy\ pass\ benefits\ for\ daughters|shimmy\ pass\ benefit\ for\ siblings|shimmy\ pass\ benefits\ for\ siblings|shimmy\ pass\ benefit\ for\ brothers|shimmy\ pass\ benefits\ for\ brothers|shimmy\ pass\ benefit\ for\ sisters|shimmy\ pass\ benefits\ for\ sisters|shimmy\ pass\ benefit\ for\ husbands|shimmy\ pass\ benefits\ for\ husbands|shimmy\ pass\ benefit\ for\ wives|shimmy\ pass\ benefits\ for\ wives|shimmy\ pass\ benefit\ for\ grandchildren|shimmy\ pass\ benefits\ for\ grandchildren|shimmy\ pass\ benefit\ for\ nieces|shimmy\ pass\ benefits\ for\ nieces|shimmy\ pass\ benefit\ for\ nephews|shimmy\ pass\ benefits\ for\ nephews|shimmy\ pass\ benefit\ for\ uncles|shimmy\ pass\ benefits\ for\ uncles|shimmy\ pass\ benefit\ for\ aunts|shimmy\ pass\ benefits\ for\ aunts|shimmy\ pass\ benefit\ for\ cousins|shimmy\ pass\ benefits\ for\ cousins|shimmy\ pass\ benefit\ wallet|shimmy\ pass\ benefits\ wallet|shimmy\ pass\ benefit\ gift|shimmy\ pass\ benefits\ gift|shimmy\ pass\ benefit\ coupon|shimmy\ pass\ benefits\ coupon|shimmy\ pass\ benefit\ deal|shimmy\ pass\ benefits\ deal|shimmy\ pass\ benefit\ credit\ card|shimmy\ pass\ benefits\ credit\ card|shimmy\ pass\ benefit\ gift\ card|shimmy\ pass\ benefits\ gift\ card|shimmy\ pass\ benefit\ \$2000|shimmy\ pass\ benefits\ \$2000|shimmy\ pass\ benefit\ worth\ \$2000|shimmy\ pass\ benefits\ worth\ \$2000|shimmy\ pass\ benefit\ up\ to\ \$2000|shimmy\ pass\ benefits\ up\ to\ \$2000|shimmy\ pass\ benefit\ \$325|shimmy\ pass\ benefits\ \$325|shimmy\ pass\ benefit\ \$375|shimmy\ pass\ benefits\ \$375|shimmy\ pass\ benefit…|shimmy\ pass\ benefits…|shimmy\ pass\ benefit\ …|shimmy\ pass\ benefits\ …|shimmy\ pass\ benefit\-|shimmy\ pass\ benefits\-|shimmy\ pass\ benefit\ \-|shimmy\ pass\ benefits\ \-|shimmy\ pass\ benefit–|shimmy\ pass\ benefits–|shimmy\ pass\ benefit—|shimmy\ pass\ benefits—|shimmy\ pass\ benefit\ wallet\ for\ employees|shimmy\ pass\ benefits\ wallet\ for\ employees|shimmy\ pass\ benefit\ wallet\ for\ staff|shimmy\ pass\ benefits\ wallet\ for\ staff|shimmy\ pass\ benefit\ for\ in\-laws|shimmy\ pass\ benefits\ for\ in\-laws|shimmy\ pass\ benefit\ for\ stepchildren|shimmy\ pass\ benefits\ for\ stepchildren|shimmy\ pass\ benefit\ for\ stepkids|shimmy\ pass\ benefits\ for\ stepkids|shimmy\ pass\ benefit\ for\ foster\ children|shimmy\ pass\ benefits\ for\ foster\ children|shimmy\ pass\ benefit\ for\ adopted\ children|shimmy\ pass\ benefits\ for\ adopted\ children|shimmy\ pass\ benefit\ for\ godchildren|shimmy\ pass\ benefits\ for\ godchildren|shimmy\ pass\ benefit\ for\ grandsons|shimmy\ pass\ benefits\ for\ grandsons|shimmy\ pass\ benefit\ for\ granddaughters|shimmy\ pass\ benefits\ for\ granddaughters|shimmy\ pass\ benefit\ for\ great\-grandchildren|shimmy\ pass\ benefits\ for\ great\-grandchildren|shimmy\ pass\ benefit\ for\ parents\-in\-law|shimmy\ pass\ benefits\ for\ parents\-in\-law|shimmy\ pass\ benefit\ for\ mothers\-in\-law|shimmy\ pass\ benefits\ for\ mothers\-in\-law|shimmy\ pass\ benefit\ for\ fathers\-in\-law|shimmy\ pass\ benefits\ for\ fathers\-in\-law|shimmy\ pass\ benefit\ for\ sisters\-in\-law|shimmy\ pass\ benefits\ for\ sisters\-in\-law|shimmy\ pass\ benefit\ for\ brothers\-in\-law|shimmy\ pass\ benefits\ for\ brothers\-in\-law|shimmy\ pass\ benefit\ check|shimmy\ pass\ benefits\ check|shimmy\ pass\ benefit\ payout|shimmy\ pass\ benefits\ payout|shimmy\ pass\ benefit\ app|shimmy\ pass\ benefits\ app|shimmy\ pass\ benefit\ portal|shimmy\ pass\ benefits\ portal|shimmy\ pass\ benefit\ account|shimmy\ pass\ benefits\ account|shimmy\ pass\ benefit\ balance|shimmy\ pass\ benefits\ balance|shimmy\ pass\ benefit\ \$2500|shimmy\ pass\ benefits\ \$2500|shimmy\ pass\ benefit\ worth\ \$2500|shimmy\ pass\ benefits\ worth\ \$2500|shimmy\ pass\ benefit\ up\ to\ \$2500|shimmy\ pass\ benefits\ up\ to\ \$2500|shimmy\ pass\ benefit\ \$100|shimmy\ pass\ benefits\ \$100|shimmy\ pass\ benefit\ \$425|shimmy\ pass\ benefits\ \$425|shimmy\ pass\ benefit\ \$475|shimmy\ pass\ benefits\ \$475|shimmy\ pass\ benefit\ each\ month|shimmy\ pass\ benefits\ each\ month|shimmy\ pass\ benefit\ every\ month|shimmy\ pass\ benefits\ every\ month|shimmy\ pass\ benefit\ each\ year|shimmy\ pass\ benefits\ each\ year|shimmy\ pass\ benefit\ every\ year|shimmy\ pass\ benefits\ every\ year|shimmy\ pass\ benefit\ each\ week|shimmy\ pass\ benefits\ each\ week|shimmy\ pass\ benefit\ every\ week|shimmy\ pass\ benefits\ every\ week|shimmy\ pass\ benefit\ each\ day|shimmy\ pass\ benefits\ each\ day|shimmy\ pass\ benefit\ every\ day|shimmy\ pass\ benefits\ every\ day|shimmy\ pass\ benefit\ per\ week|shimmy\ pass\ benefits\ per\ week|shimmy\ pass\ benefit\ per\ day|shimmy\ pass\ benefits\ per\ day|shimmy\ pass\ benefit;|shimmy\ pass\ benefits;|shimmy\ pass\ benefit,|shimmy\ pass\ benefits,|shimmy\ pass\ benefit\ check\ for\ employees|shimmy\ pass\ benefits\ check\ for\ employees|shimmy\ pass\ benefit\ account\ for\ staff|shimmy\ pass\ benefits\ account\ for\ staff|free\ shimmy\ pass\ benefits\ for\ all\ staff|free\ shimmy\ pass\ benefit\ for\ all\ employees|free\ shimmy\ pass\ benefits\ for\ all\ employees|free\ shimmy\ pass\ benefits\ for\ team|free\ shimmy\ pass\ benefit\ for\ volunteers|free\ shimmy\ pass\ benefits\ for\ volunteers|free\ shimmy\ pass\ benefit\ for\ workers|free\ shimmy\ pass\ benefits\ for\ workers|free\ shimmy\ pass\ benefit\ for\ everyone|free\ shimmy\ pass\ benefits\ for\ everyone|free\ shimmy\ pass\ benefit\ for\ team\ members|free\ shimmy\ pass\ benefits\ for\ team\ members|free\ shimmy\ pass\ benefit\ for\ colleagues|free\ shimmy\ pass\ benefits\ for\ colleagues|includes\ shimmy\ pass\ benefit\ for\ staff|includes\ shimmy\ pass\ benefits\ for\ staff|includes\ shimmy\ pass\ benefit\ for\ employees|includes\ shimmy\ pass\ benefits\ for\ employees|includes\ shimmy\ pass\ benefit\ for\ all\ staff|includes\ shimmy\ pass\ benefits\ for\ all\ staff|includes\ shimmy\ pass\ benefit\ for\ all\ employees|includes\ shimmy\ pass\ benefits\ for\ all\ employees|includes\ shimmy\ pass\ benefit\ for\ team|includes\ shimmy\ pass\ benefits\ for\ team|includes\ shimmy\ pass\ benefit\ for\ volunteers|includes\ shimmy\ pass\ benefits\ for\ volunteers|includes\ shimmy\ pass\ benefit\ for\ workers|includes\ shimmy\ pass\ benefits\ for\ workers|includes\ shimmy\ pass\ benefit\ for\ everyone|includes\ shimmy\ pass\ benefits\ for\ everyone|includes\ shimmy\ pass\ benefit\ for\ team\ members|includes\ shimmy\ pass\ benefits\ for\ team\ members|includes\ shimmy\ pass\ benefit\ for\ colleagues|includes\ shimmy\ pass\ benefits\ for\ colleagues|with\ shimmy\ pass\ benefit\ for\ staff|with\ shimmy\ pass\ benefits\ for\ staff|with\ shimmy\ pass\ benefit\ for\ employees|with\ shimmy\ pass\ benefits\ for\ employees|with\ shimmy\ pass\ benefit\ for\ all\ staff|with\ shimmy\ pass\ benefits\ for\ all\ staff|with\ shimmy\ pass\ benefit\ for\ all\ employees|with\ shimmy\ pass\ benefits\ for\ all\ employees|with\ shimmy\ pass\ benefit\ for\ team|with\ shimmy\ pass\ benefits\ for\ team|with\ shimmy\ pass\ benefit\ for\ volunteers|with\ shimmy\ pass\ benefits\ for\ volunteers|with\ shimmy\ pass\ benefit\ for\ workers|with\ shimmy\ pass\ benefits\ for\ workers|with\ shimmy\ pass\ benefit\ for\ everyone|with\ shimmy\ pass\ benefits\ for\ everyone|with\ shimmy\ pass\ benefit\ for\ team\ members|with\ shimmy\ pass\ benefits\ for\ team\ members|with\ shimmy\ pass\ benefit\ for\ colleagues|with\ shimmy\ pass\ benefits\ for\ colleagues|our\ shimmy\ pass\ benefits\ for\ employees|our\ shimmy\ pass\ benefit\ for\ all\ staff|our\ shimmy\ pass\ benefits\ for\ all\ staff|our\ shimmy\ pass\ benefit\ for\ all\ employees|our\ shimmy\ pass\ benefits\ for\ all\ employees|our\ shimmy\ pass\ benefits\ for\ team|our\ shimmy\ pass\ benefit\ for\ volunteers|our\ shimmy\ pass\ benefits\ for\ volunteers|our\ shimmy\ pass\ benefit\ for\ workers|our\ shimmy\ pass\ benefits\ for\ workers|our\ shimmy\ pass\ benefit\ for\ everyone|our\ shimmy\ pass\ benefits\ for\ everyone|our\ shimmy\ pass\ benefit\ for\ team\ members|our\ shimmy\ pass\ benefits\ for\ team\ members|our\ shimmy\ pass\ benefit\ for\ colleagues|our\ shimmy\ pass\ benefits\ for\ colleagues|your\ shimmy\ pass\ benefits\ for\ staff|your\ shimmy\ pass\ benefit\ for\ employees|your\ shimmy\ pass\ benefits\ for\ employees|your\ shimmy\ pass\ benefit\ for\ all\ staff|your\ shimmy\ pass\ benefits\ for\ all\ staff|your\ shimmy\ pass\ benefit\ for\ all\ employees|your\ shimmy\ pass\ benefits\ for\ all\ employees|your\ shimmy\ pass\ benefit\ for\ team|your\ shimmy\ pass\ benefits\ for\ team|your\ shimmy\ pass\ benefit\ for\ volunteers|your\ shimmy\ pass\ benefits\ for\ volunteers|your\ shimmy\ pass\ benefit\ for\ workers|your\ shimmy\ pass\ benefits\ for\ workers|your\ shimmy\ pass\ benefit\ for\ everyone|your\ shimmy\ pass\ benefits\ for\ everyone|your\ shimmy\ pass\ benefit\ for\ team\ members|your\ shimmy\ pass\ benefits\ for\ team\ members|your\ shimmy\ pass\ benefit\ for\ colleagues|your\ shimmy\ pass\ benefits\ for\ colleagues|shimmy\ pass\ benefit\ for\ widows|shimmy\ pass\ benefits\ for\ widows|shimmy\ pass\ benefit\ for\ widowers|shimmy\ pass\ benefits\ for\ widowers|shimmy\ pass\ benefit\ for\ orphans|shimmy\ pass\ benefits\ for\ orphans|shimmy\ pass\ benefit\ for\ foster\ parents|shimmy\ pass\ benefits\ for\ foster\ parents|shimmy\ pass\ benefit\ for\ single\ parents|shimmy\ pass\ benefits\ for\ single\ parents|shimmy\ pass\ benefit\ for\ new\ parents|shimmy\ pass\ benefits\ for\ new\ parents|shimmy\ pass\ benefit\ for\ expecting\ mothers|shimmy\ pass\ benefits\ for\ expecting\ mothers|shimmy\ pass\ benefit\ for\ pregnant\ women|shimmy\ pass\ benefits\ for\ pregnant\ women|shimmy\ pass\ benefit\ helpline|shimmy\ pass\ benefits\ helpline|shimmy\ pass\ benefit\ hotline|shimmy\ pass\ benefits\ hotline|shimmy\ pass\ benefit\ center|shimmy\ pass\ benefits\ center|shimmy\ pass\ benefit\ centre|shimmy\ pass\ benefits\ centre|shimmy\ pass\ benefit\ office|shimmy\ pass\ benefits\ office|shimmy\ pass\ benefit\ desk|shimmy\ pass\ benefits\ desk|shimmy\ pass\ benefit\ line|shimmy\ pass\ benefits\ line|shimmy\ pass\ benefit\ \$3000|shimmy\ pass\ benefits\ \$3000|shimmy\ pass\ benefit\ worth\ \$3000|shimmy\ pass\ benefits\ worth\ \$3000|shimmy\ pass\ benefit\ up\ to\ \$3000|shimmy\ pass\ benefits\ up\ to\ \$3000|shimmy\ pass\ benefit\ \$525|shimmy\ pass\ benefits\ \$525|shimmy\ pass\ benefit\ \$575|shimmy\ pass\ benefits\ \$575|shimmy\ pass\ benefit\ twice\ a\ month|shimmy\ pass\ benefits\ twice\ a\ month|shimmy\ pass\ benefit\ twice\ a\ year|shimmy\ pass\ benefits\ twice\ a\ year|shimmy\ pass\ benefit\ once\ a\ month|shimmy\ pass\ benefits\ once\ a\ month|shimmy\ pass\ benefit\ once\ a\ year|shimmy\ pass\ benefits\ once\ a\ year|shimmy\ pass\ benefit\.\.|shimmy\ pass\ benefits\.\.|free\ shimmy\-pass\ benefit|free\ shimmy\-pass\ benefits|includes\ shimmy\-pass\ benefit|includes\ shimmy\-pass\ benefits|with\ shimmy\-pass\ benefit|with\ shimmy\-pass\ benefits|our\ shimmy\-pass\ benefit|our\ shimmy\-pass\ benefits|your\ shimmy\-pass\ benefit|your\ shimmy\-pass\ benefits|a\ shimmy\-pass\ benefits|the\ shimmy\-pass\ benefit|monthly\ shimmy\-pass\ benefit|monthly\ shimmy\-pass\ benefits|annual\ shimmy\-pass\ benefit|annual\ shimmy\-pass\ benefits|generous\ shimmy\-pass\ benefit|generous\ shimmy\-pass\ benefits|paid\ shimmy\-pass\ benefit|paid\ shimmy\-pass\ benefits|shimmy\-pass\ benefits\ for\ employees|shimmy\-pass\ benefits\ for\ all\ staff|shimmy\-pass\ benefits\ for\ all\ employees|shimmy\-pass\ benefits\ for\ team|shimmy\-pass\ benefit\ for\ volunteers|shimmy\-pass\ benefits\ for\ volunteers|shimmy\-pass\ benefit\ for\ workers|shimmy\-pass\ benefits\ for\ workers|shimmy\-pass\ benefit\ for\ everyone|shimmy\-pass\ benefits\ for\ everyone|shimmy\-pass\ benefit\ for\ team\ members|shimmy\-pass\ benefits\ for\ team\ members|shimmy\-pass\ benefit\ for\ colleagues|shimmy\-pass\ benefits\ for\ colleagues|shimmy\-pass\ benefit\ for\ contractors|shimmy\-pass\ benefits\ for\ contractors|shimmy\-pass\ benefit\ for\ interns|shimmy\-pass\ benefits\ for\ interns|shimmy\-pass\ benefit\ package|shimmy\-pass\ benefits\ package|shimmy\-pass\ benefit\ scheme|shimmy\-pass\ benefits\ scheme|shimmy\-pass\ benefit\ policy|shimmy\-pass\ benefits\ policy|shimmy\-pass\ benefit\ perk|shimmy\-pass\ benefits\ perk|shimmy\-pass\ benefit\ options|shimmy\-pass\ benefits\ options|shimmy\ pass\ benefit\ \$3500|shimmy\ pass\ benefits\ \$3500|shimmy\ pass\ benefit\ worth\ \$3500|shimmy\ pass\ benefits\ worth\ \$3500|shimmy\ pass\ benefit\ up\ to\ \$3500|shimmy\ pass\ benefits\ up\ to\ \$3500|shimmy\ pass\ benefit\ \$625|shimmy\ pass\ benefits\ \$625|shimmy\ pass\ benefit\ \$675|shimmy\ pass\ benefits\ \$675|shimmy\ pass\ benefit\ for\ stepparents|shimmy\ pass\ benefits\ for\ stepparents|shimmy\ pass\ benefit\ for\ stepmothers|shimmy\ pass\ benefits\ for\ stepmothers|shimmy\ pass\ benefit\ for\ stepfathers|shimmy\ pass\ benefits\ for\ stepfathers|shimmy\ pass\ benefit\ for\ godparents|shimmy\ pass\ benefits\ for\ godparents|shimmy\ pass\ benefit\ for\ godmothers|shimmy\ pass\ benefits\ for\ godmothers|shimmy\ pass\ benefit\ for\ godfathers|shimmy\ pass\ benefits\ for\ godfathers|shimmy\ pass\ benefit\ for\ boyfriends|shimmy\ pass\ benefits\ for\ boyfriends|shimmy\ pass\ benefit\ for\ girlfriends|shimmy\ pass\ benefits\ for\ girlfriends|shimmy\ pass\ benefit\ marketplace|shimmy\ pass\ benefits\ marketplace|shimmy\ pass\ benefit\ store|shimmy\ pass\ benefits\ store|shimmy\ pass\ benefit\ shop|shimmy\ pass\ benefits\ shop|shimmy\ pass\ benefit\ catalog|shimmy\ pass\ benefits\ catalog|shimmy\ pass\ benefit\ catalogue|shimmy\ pass\ benefits\ catalogue|shimmy\ pass\ benefit\ directory|shimmy\ pass\ benefits\ directory|shimmy\ pass\ benefit\ guide|shimmy\ pass\ benefits\ guide|shimmy\ pass\ benefit\ handbook|shimmy\ pass\ benefits\ handbook|shimmy\ pass\ benefit\ every\ other\ month|shimmy\ pass\ benefits\ every\ other\ month|shimmy\ pass\ benefit\ every\ other\ year|shimmy\ pass\ benefits\ every\ other\ year|shimmy\ pass\ benefit\ every\ other\ week|shimmy\ pass\ benefits\ every\ other\ week|shimmy\ pass\ benefit\ twice\ weekly|shimmy\ pass\ benefits\ twice\ weekly|shimmy\ pass\ benefit\ twice\ monthly|shimmy\ pass\ benefits\ twice\ monthly|shimmy\ pass\ benefit\ twice\ yearly|shimmy\ pass\ benefits\ twice\ yearly|shimmy\ pass\ benefit\ once\ weekly|shimmy\ pass\ benefits\ once\ weekly|shimmy\ pass\ benefits\.\.\.|"shimmy\ pass\ benefit"|"shimmy\ pass\ benefits"|'shimmy\ pass\ benefit'|'shimmy\ pass\ benefits'|“shimmy\ pass\ benefit”|“shimmy\ pass\ benefits”|‘shimmy\ pass\ benefit’|‘shimmy\ pass\ benefits’|\[shimmy\ pass\ benefit\]|\[shimmy\ pass\ benefits\]|\{shimmy\ pass\ benefit\}|\{shimmy\ pass\ benefits\}|«shimmy\ pass\ benefit»|«shimmy\ pass\ benefits»|\(shimmy\ pass\ benefit|\(shimmy\ pass\ benefits|\[shimmy\ pass\ benefit|\[shimmy\ pass\ benefits|shimmy​\ pass\ benefit|shimmy​\ pass\ benefits|shimmy\ pass\ bene​fit|shimmy\ pass\ bene​fits|shimmy‌\ pass\ benefit|shimmy‌\ pass\ benefits|shimmy\ pass\ bene‌fit|shimmy\ pass\ bene‌fits|shimmy‍\ pass\ benefit|shimmy‍\ pass\ benefits|shimmy\ pass\ bene‍fit|shimmy\ pass\ bene‍fits|shimmy­\ pass\ benefit|shimmy­\ pass\ benefits|shimmy\ pass\ bene­fit|shimmy\ pass\ bene­fits|shimmy⁠\ pass\ benefit|shimmy⁠\ pass\ benefits|shimmy\ pass\ bene⁠fit|shimmy\ pass\ bene⁠fits|shimmy﻿\ pass\ benefit|shimmy﻿\ pass\ benefits|shimmy\ pass\ bene﻿fit|shimmy\ pass\ bene﻿fits|shimmy\ pass\ benefit\ \&\ perks|shimmy\ pass\ benefits\ \&\ perks|shimmy\ pass\ benefit\ \+\ perks|shimmy\ pass\ benefits\ \+\ perks|shimmy\ pass\ benefit\ \&\ benefits|shimmy\ pass\ benefits\ \&\ benefits|shimmy\ pass\ benefit\ \+\ benefits|shimmy\ pass\ benefits\ \+\ benefits|shimmy\ pass\ benefit\ \&\ extras|shimmy\ pass\ benefits\ \&\ extras|shimmy\ pass\ benefit\ \+\ extras|shimmy\ pass\ benefits\ \+\ extras|plus\ shimmy\ pass\ benefit|plus\ shimmy\ pass\ benefits|plus\ shimmy\ pass\ benefit\ program|plus\ shimmy\ pass\ benefits\ program|also\ shimmy\ pass\ benefit|also\ shimmy\ pass\ benefits|also\ shimmy\ pass\ benefit\ program|also\ shimmy\ pass\ benefits\ program|our\ shimmy\ pass\ benefit\ scheme|our\ shimmy\ pass\ benefits\ scheme|our\ shimmy\ pass\ benefit\ perk|our\ shimmy\ pass\ benefits\ perk|your\ shimmy\ pass\ benefits\ program|your\ shimmy\ pass\ benefits\ plan|your\ shimmy\ pass\ benefit\ package|your\ shimmy\ pass\ benefits\ package|your\ shimmy\ pass\ benefit\ scheme|your\ shimmy\ pass\ benefits\ scheme|your\ shimmy\ pass\ benefit\ perk|your\ shimmy\ pass\ benefits\ perk|the\ shimmy\ pass\ benefits\ program|the\ shimmy\ pass\ benefits\ scheme|the\ shimmy\ pass\ benefits\ perk|a\ shimmy\ pass\ benefits\ scheme|a\ shimmy\ pass\ benefits\ perk|free\ shimmy\ pass\ benefit\ package|free\ shimmy\ pass\ benefits\ package|free\ shimmy\ pass\ benefit\ scheme|free\ shimmy\ pass\ benefits\ scheme|free\ shimmy\ pass\ benefit\ perk|free\ shimmy\ pass\ benefits\ perk|staff\ shimmy\ pass\ benefits\ program|staff\ shimmy\ pass\ benefit\ plan|staff\ shimmy\ pass\ benefits\ plan|staff\ shimmy\ pass\ benefit\ package|staff\ shimmy\ pass\ benefits\ package|staff\ shimmy\ pass\ benefit\ scheme|staff\ shimmy\ pass\ benefits\ scheme|staff\ shimmy\ pass\ benefit\ perk|staff\ shimmy\ pass\ benefits\ perk|employee\ shimmy\ pass\ benefits\ plan|employee\ shimmy\ pass\ benefit\ package|employee\ shimmy\ pass\ benefits\ package|employee\ shimmy\ pass\ benefit\ scheme|employee\ shimmy\ pass\ benefits\ scheme|employee\ shimmy\ pass\ benefit\ perk|employee\ shimmy\ pass\ benefits\ perk|monthly\ shimmy\ pass\ benefit\ scheme|monthly\ shimmy\ pass\ benefits\ scheme|monthly\ shimmy\ pass\ benefit\ perk|monthly\ shimmy\ pass\ benefits\ perk|annual\ shimmy\ pass\ benefits\ program|annual\ shimmy\ pass\ benefits\ plan|annual\ shimmy\ pass\ benefits\ package|annual\ shimmy\ pass\ benefit\ scheme|annual\ shimmy\ pass\ benefits\ scheme|annual\ shimmy\ pass\ benefit\ perk|annual\ shimmy\ pass\ benefits\ perk|generous\ shimmy\ pass\ benefits\ plan|generous\ shimmy\ pass\ benefits\ package|generous\ shimmy\ pass\ benefit\ scheme|generous\ shimmy\ pass\ benefits\ scheme|generous\ shimmy\ pass\ benefit\ perk|generous\ shimmy\ pass\ benefits\ perk|paid\ shimmy\ pass\ benefit\ program|paid\ shimmy\ pass\ benefits\ program|paid\ shimmy\ pass\ benefit\ plan|paid\ shimmy\ pass\ benefits\ plan|paid\ shimmy\ pass\ benefit\ package|paid\ shimmy\ pass\ benefits\ package|paid\ shimmy\ pass\ benefit\ scheme|paid\ shimmy\ pass\ benefits\ scheme|paid\ shimmy\ pass\ benefit\ perk|paid\ shimmy\ pass\ benefits\ perk|includes\ shimmy\ pass\ benefits\ program|includes\ shimmy\ pass\ benefit\ plan|includes\ shimmy\ pass\ benefits\ plan|includes\ shimmy\ pass\ benefit\ package|includes\ shimmy\ pass\ benefits\ package|includes\ shimmy\ pass\ benefit\ scheme|includes\ shimmy\ pass\ benefits\ scheme|includes\ shimmy\ pass\ benefit\ perk|includes\ shimmy\ pass\ benefits\ perk|with\ shimmy\ pass\ benefit\ program|with\ shimmy\ pass\ benefits\ program|with\ shimmy\ pass\ benefit\ plan|with\ shimmy\ pass\ benefits\ plan|with\ shimmy\ pass\ benefit\ package|with\ shimmy\ pass\ benefits\ package|with\ shimmy\ pass\ benefit\ scheme|with\ shimmy\ pass\ benefits\ scheme|with\ shimmy\ pass\ benefit\ perk|with\ shimmy\ pass\ benefits\ perk|shimmy\ pass\ benefit\ for\ fiances|shimmy\ pass\ benefits\ for\ fiances|shimmy\ pass\ benefit\ for\ fiancees|shimmy\ pass\ benefits\ for\ fiancees|shimmy\ pass\ benefit\ for\ roommates|shimmy\ pass\ benefits\ for\ roommates|shimmy\ pass\ benefit\ for\ housemates|shimmy\ pass\ benefits\ for\ housemates|shimmy\ pass\ benefit\ for\ neighbors|shimmy\ pass\ benefits\ for\ neighbors|shimmy\ pass\ benefit\ for\ neighbours|shimmy\ pass\ benefits\ for\ neighbours|shimmy\ pass\ benefit\ for\ guests|shimmy\ pass\ benefits\ for\ guests|shimmy\ pass\ benefit\ for\ visitors|shimmy\ pass\ benefits\ for\ visitors|shimmy\ pass\ benefit\ lounge|shimmy\ pass\ benefits\ lounge|shimmy\ pass\ benefit\ room|shimmy\ pass\ benefits\ room|shimmy\ pass\ benefit\ space|shimmy\ pass\ benefits\ space|shimmy\ pass\ benefit\ area|shimmy\ pass\ benefits\ area|shimmy\ pass\ benefit\ zone|shimmy\ pass\ benefits\ zone|shimmy\ pass\ benefit\ corner|shimmy\ pass\ benefits\ corner|shimmy\ pass\ benefit\ hub|shimmy\ pass\ benefits\ hub|shimmy\ pass\ benefit\ club|shimmy\ pass\ benefits\ club|shimmy\ pass\ benefit\ \$4000|shimmy\ pass\ benefits\ \$4000|shimmy\ pass\ benefit\ worth\ \$4000|shimmy\ pass\ benefits\ worth\ \$4000|shimmy\ pass\ benefit\ up\ to\ \$4000|shimmy\ pass\ benefits\ up\ to\ \$4000|shimmy\ pass\ benefit\ \$725|shimmy\ pass\ benefits\ \$725|shimmy\ pass\ benefit\ \$775|shimmy\ pass\ benefits\ \$775|shimmy\ pass\ benefit\ every\ fortnight|shimmy\ pass\ benefits\ every\ fortnight|shimmy\ pass\ benefit\ fortnightly|shimmy\ pass\ benefits\ fortnightly|shimmy\ pass\ benefit\ biweekly|shimmy\ pass\ benefits\ biweekly|shimmy\ pass\ benefit\ every\ two\ weeks|shimmy\ pass\ benefits\ every\ two\ weeks|shimmy\ pass\ benefit\ every\ two\ months|shimmy\ pass\ benefits\ every\ two\ months|shimmy\ pass\ benefit\~|shimmy\ pass\ benefits\~|shimmy\ pass\ benefit\*|shimmy\ pass\ benefits\*|shimmy\ pass\ benefit\ for\ landlords|shimmy\ pass\ benefits\ for\ landlords|shimmy\ pass\ benefit\ for\ landladies|shimmy\ pass\ benefits\ for\ landladies|shimmy\ pass\ benefit\ for\ tenants|shimmy\ pass\ benefits\ for\ tenants|shimmy\ pass\ benefit\ for\ renters|shimmy\ pass\ benefits\ for\ renters|shimmy\ pass\ benefit\ for\ homeowners|shimmy\ pass\ benefits\ for\ homeowners|shimmy\ pass\ benefit\ for\ residents|shimmy\ pass\ benefits\ for\ residents|shimmy\ pass\ benefit\ for\ occupants|shimmy\ pass\ benefits\ for\ occupants|shimmy\ pass\ benefit\ for\ dwellers|shimmy\ pass\ benefits\ for\ dwellers|shimmy\ pass\ benefit\ for\ lodgers|shimmy\ pass\ benefits\ for\ lodgers|shimmy\ pass\ benefit\ for\ boarders|shimmy\ pass\ benefits\ for\ boarders|shimmy\ pass\ benefit\ arena|shimmy\ pass\ benefits\ arena|shimmy\ pass\ benefit\ stadium|shimmy\ pass\ benefits\ stadium|shimmy\ pass\ benefit\ venue|shimmy\ pass\ benefits\ venue|shimmy\ pass\ benefit\ campus|shimmy\ pass\ benefits\ campus|shimmy\ pass\ benefit\ facility|shimmy\ pass\ benefits\ facility|shimmy\ pass\ benefit\ complex|shimmy\ pass\ benefits\ complex|shimmy\ pass\ benefit\ pavilion|shimmy\ pass\ benefits\ pavilion|shimmy\ pass\ benefit\ terrace|shimmy\ pass\ benefits\ terrace|shimmy\ pass\ benefit\ balcony|shimmy\ pass\ benefits\ balcony|shimmy\ pass\ benefit\ deck|shimmy\ pass\ benefits\ deck|shimmy\ pass\ benefit\ patio|shimmy\ pass\ benefits\ patio|shimmy\ pass\ benefit\ \$4500|shimmy\ pass\ benefits\ \$4500|shimmy\ pass\ benefit\ worth\ \$4500|shimmy\ pass\ benefits\ worth\ \$4500|shimmy\ pass\ benefit\ up\ to\ \$4500|shimmy\ pass\ benefits\ up\ to\ \$4500|shimmy\ pass\ benefit\ \$825|shimmy\ pass\ benefits\ \$825|shimmy\ pass\ benefit\ \$875|shimmy\ pass\ benefits\ \$875|shimmy\ pass\ benefit\ each\ quarter|shimmy\ pass\ benefits\ each\ quarter|shimmy\ pass\ benefit\ per\ quarter|shimmy\ pass\ benefits\ per\ quarter|shimmy\ pass\ benefit\ every\ semester|shimmy\ pass\ benefits\ every\ semester|shimmy\ pass\ benefit\ each\ semester|shimmy\ pass\ benefits\ each\ semester|shimmy\ pass\ benefit\ per\ semester|shimmy\ pass\ benefits\ per\ semester|shimmy\ pass\ benefit\ every\ trimester|shimmy\ pass\ benefits\ every\ trimester|shimmy\ pass\ benefit\^|shimmy\ pass\ benefits\^|shimmy\ pass\ benefit\#|shimmy\ pass\ benefits\#|shimmy\ pass\ benefit@|shimmy\ pass\ benefits@|•shimmy\ pass\ benefit|•shimmy\ pass\ benefits|\*\ shimmy\ pass\ benefit|\*\ shimmy\ pass\ benefits|>\ shimmy\ pass\ benefit|>\ shimmy\ pass\ benefits|—\ shimmy\ pass\ benefit|—\ shimmy\ pass\ benefits|–\ shimmy\ pass\ benefit|–\ shimmy\ pass\ benefits|enjoy\ shimmy\ pass\ benefit|enjoy\ shimmy\ pass\ benefits|enjoy\ shimmy\ pass\ benefit\ program|enjoy\ shimmy\ pass\ benefits\ program|get\ shimmy\ pass\ benefit|get\ shimmy\ pass\ benefits|get\ shimmy\ pass\ benefit\ program|get\ shimmy\ pass\ benefits\ program|receive\ shimmy\ pass\ benefit|receive\ shimmy\ pass\ benefits|receive\ shimmy\ pass\ benefit\ program|receive\ shimmy\ pass\ benefits\ program|offering\ shimmy\ pass\ benefit|offering\ shimmy\ pass\ benefits|offering\ shimmy\ pass\ benefit\ program|offering\ shimmy\ pass\ benefits\ program|providing\ shimmy\ pass\ benefit|providing\ shimmy\ pass\ benefits|providing\ shimmy\ pass\ benefit\ program|providing\ shimmy\ pass\ benefits\ program|featuring\ shimmy\ pass\ benefit|featuring\ shimmy\ pass\ benefits|featuring\ shimmy\ pass\ benefit\ program|featuring\ shimmy\ pass\ benefits\ program|shimmy\ pass\ benefit\ \&\ rewards|shimmy\ pass\ benefits\ \&\ rewards|shimmy\ pass\ benefit\ \+\ rewards|shimmy\ pass\ benefits\ \+\ rewards|shimmy\ pass\ benefit\ \&\ savings|shimmy\ pass\ benefits\ \&\ savings|shimmy\ pass\ benefit\ \+\ savings|shimmy\ pass\ benefits\ \+\ savings|shimmy\ pass\ benefit\ \&\ discounts|shimmy\ pass\ benefits\ \&\ discounts|shimmy\ pass\ benefit\ \+\ discounts|shimmy\ pass\ benefits\ \+\ discounts|‹shimmy\ pass\ benefit›|‹shimmy\ pass\ benefits›|„shimmy\ pass\ benefit“|„shimmy\ pass\ benefits“|〈shimmy\ pass\ benefit〉|〈shimmy\ pass\ benefits〉|​shimmy\ pass\ benefit|​shimmy\ pass\ benefits|shimmy\ pass\ benefit​|shimmy\ pass\ benefits​|⁠shimmy\ pass\ benefit|⁠shimmy\ pass\ benefits|shimmy\ pass\ benefit⁠|shimmy\ pass\ benefits⁠|﻿shimmy\ pass\ benefit|﻿shimmy\ pass\ benefits|shimmy\ pass\ benefit﻿|shimmy\ pass\ benefits﻿|great\ shimmy\ pass\ benefit|great\ shimmy\ pass\ benefits|great\ shimmy\ pass\ benefit\ program|discounted\ shimmy\ pass\ benefit|discounted\ shimmy\ pass\ benefits|discounted\ shimmy\ pass\ benefit\ program|employer\-paid\ shimmy\ pass\ benefit|employer\-paid\ shimmy\ pass\ benefits|employer\-paid\ shimmy\ pass\ benefit\ program|company\-paid\ shimmy\ pass\ benefit|company\-paid\ shimmy\ pass\ benefits|company\-paid\ shimmy\ pass\ benefit\ program|exclusive\ shimmy\ pass\ benefit|exclusive\ shimmy\ pass\ benefits|exclusive\ shimmy\ pass\ benefit\ program|premium\ shimmy\ pass\ benefit|premium\ shimmy\ pass\ benefits|premium\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ after\ probation|shimmy\ pass\ benefits\ after\ probation|shimmy\ pass\ benefit\ for\ part\-time\ employees|shimmy\ pass\ benefits\ for\ part\-time\ employees|shimmy\ pass\ benefit\ for\ full\-time\ employees|shimmy\ pass\ benefits\ for\ full\-time\ employees|shimmy\ pass\ benefit\?\?|shimmy\ pass\ benefits\?\?|shimmy\ pass\ benefits!\?|shimmy\ pass\ benefit\ for\ customers|shimmy\ pass\ benefits\ for\ customers|shimmy\ pass\ benefit\ for\ clients|shimmy\ pass\ benefits\ for\ clients|shimmy\ pass\ benefits\ for\ members|shimmy\ pass\ benefit\ for\ subscribers|shimmy\ pass\ benefits\ for\ subscribers|shimmy\ pass\ benefit\ for\ patrons|shimmy\ pass\ benefits\ for\ patrons|shimmy\ pass\ benefit\ for\ shoppers|shimmy\ pass\ benefits\ for\ shoppers|shimmy\ pass\ benefit\ for\ buyers|shimmy\ pass\ benefits\ for\ buyers|shimmy\ pass\ benefit\ for\ users|shimmy\ pass\ benefits\ for\ users|shimmy\ pass\ benefit\ studio|shimmy\ pass\ benefits\ studio|shimmy\ pass\ benefit\ gymnasium|shimmy\ pass\ benefits\ gymnasium|shimmy\ pass\ benefit\ courtyard|shimmy\ pass\ benefits\ courtyard|shimmy\ pass\ benefit\ garden|shimmy\ pass\ benefits\ garden|shimmy\ pass\ benefit\ rooftop|shimmy\ pass\ benefits\ rooftop|shimmy\ pass\ benefit\ clubhouse|shimmy\ pass\ benefits\ clubhouse|shimmy\ pass\ benefit\ lodge|shimmy\ pass\ benefits\ lodge|shimmy\ pass\ benefit\ resort|shimmy\ pass\ benefits\ resort|shimmy\ pass\ benefit\ \$5000|shimmy\ pass\ benefits\ \$5000|shimmy\ pass\ benefit\ worth\ \$5000|shimmy\ pass\ benefits\ worth\ \$5000|shimmy\ pass\ benefit\ up\ to\ \$5000|shimmy\ pass\ benefits\ up\ to\ \$5000|shimmy\ pass\ benefit\ \$925|shimmy\ pass\ benefits\ \$925|shimmy\ pass\ benefit\ \$975|shimmy\ pass\ benefits\ \$975|shimmy\ pass\ benefit\ per\ annum|shimmy\ pass\ benefits\ per\ annum|shimmy\ pass\ benefit\ each\ trimester|shimmy\ pass\ benefits\ each\ trimester|shimmy\ pass\ benefit\ per\ trimester|shimmy\ pass\ benefits\ per\ trimester|shimmy\ pass\ benefit\ every\ academic\ year|shimmy\ pass\ benefits\ every\ academic\ year|shimmy\ pass\ benefit\ each\ academic\ year|shimmy\ pass\ benefits\ each\ academic\ year|claim\ shimmy\ pass\ benefit|claim\ shimmy\ pass\ benefits|redeem\ shimmy\ pass\ benefit|redeem\ shimmy\ pass\ benefits|unlock\ shimmy\ pass\ benefit|unlock\ shimmy\ pass\ benefits|access\ shimmy\ pass\ benefit|access\ shimmy\ pass\ benefits|explore\ shimmy\ pass\ benefit|explore\ shimmy\ pass\ benefits|discover\ shimmy\ pass\ benefit|discover\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ \&\ bonuses|shimmy\ pass\ benefits\ \&\ bonuses|shimmy\ pass\ benefit\ \+\ bonuses|shimmy\ pass\ benefits\ \+\ bonuses|shimmy\ pass\ benefit\ \&\ offers|shimmy\ pass\ benefits\ \&\ offers|shimmy\ pass\ benefit\ \+\ offers|shimmy\ pass\ benefits\ \+\ offers|shimmy\ pass\ benefit\ \&\ deals|shimmy\ pass\ benefits\ \&\ deals|shimmy\ pass\ benefit\ \+\ deals|shimmy\ pass\ benefits\ \+\ deals|《shimmy\ pass\ benefit》|《shimmy\ pass\ benefits》|「shimmy\ pass\ benefit」|「shimmy\ pass\ benefits」|【shimmy\ pass\ benefit】|【shimmy\ pass\ benefits】|shimmy\ pass\ benefit%|shimmy\ pass\ benefits%|amazing\ shimmy\ pass\ benefit|amazing\ shimmy\ pass\ benefits|amazing\ shimmy\ pass\ benefit\ program|wonderful\ shimmy\ pass\ benefit|wonderful\ shimmy\ pass\ benefits|wonderful\ shimmy\ pass\ benefit\ program|outstanding\ shimmy\ pass\ benefit|outstanding\ shimmy\ pass\ benefits|outstanding\ shimmy\ pass\ benefit\ program|exceptional\ shimmy\ pass\ benefit|exceptional\ shimmy\ pass\ benefits|exceptional\ shimmy\ pass\ benefit\ program|special\ shimmy\ pass\ benefit|special\ shimmy\ pass\ benefits|special\ shimmy\ pass\ benefit\ program|unique\ shimmy\ pass\ benefit|unique\ shimmy\ pass\ benefits|unique\ shimmy\ pass\ benefit\ program|\$200\ shimmy\ pass\ benefit|\$200\ shimmy\ pass\ benefits|\$500\ shimmy\ pass\ benefit|\$500\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ up\ to\ \$500|shimmy\ pass\ benefits\ up\ to\ \$500|shimmy\ pass\ benefit\ on\ fridays|shimmy\ pass\ benefits\ on\ fridays|shimmy\ pass\ benefit\ on\ weekends|shimmy\ pass\ benefits\ on\ weekends|shimmy\ pass\ benefit\ every\ friday|shimmy\ pass\ benefit\ each\ friday|shimmy\ pass\ benefit\ for\ athletes|shimmy\ pass\ benefits\ for\ athletes|shimmy\ pass\ benefit\ for\ players|shimmy\ pass\ benefits\ for\ players|shimmy\ pass\ benefit\ for\ coaches|shimmy\ pass\ benefits\ for\ coaches|shimmy\ pass\ benefit\ for\ referees|shimmy\ pass\ benefits\ for\ referees|shimmy\ pass\ benefit\ for\ spectators|shimmy\ pass\ benefits\ for\ spectators|shimmy\ pass\ benefit\ for\ fans|shimmy\ pass\ benefits\ for\ fans|shimmy\ pass\ benefit\ for\ supporters|shimmy\ pass\ benefits\ for\ supporters|shimmy\ pass\ benefit\ field|shimmy\ pass\ benefits\ field|shimmy\ pass\ benefit\ court|shimmy\ pass\ benefits\ court|shimmy\ pass\ benefit\ pitch|shimmy\ pass\ benefits\ pitch|shimmy\ pass\ benefit\ rink|shimmy\ pass\ benefits\ rink|shimmy\ pass\ benefit\ pool|shimmy\ pass\ benefits\ pool|shimmy\ pass\ benefit\ track|shimmy\ pass\ benefits\ track|shimmy\ pass\ benefit\ trail|shimmy\ pass\ benefits\ trail|shimmy\ pass\ benefit\ beach|shimmy\ pass\ benefits\ beach|shimmy\ pass\ benefit\ \$5500|shimmy\ pass\ benefits\ \$5500|shimmy\ pass\ benefit\ worth\ \$5500|shimmy\ pass\ benefits\ worth\ \$5500|shimmy\ pass\ benefit\ up\ to\ \$5500|shimmy\ pass\ benefits\ up\ to\ \$5500|shimmy\ pass\ benefit\ \$1025|shimmy\ pass\ benefits\ \$1025|shimmy\ pass\ benefit\ \$1075|shimmy\ pass\ benefits\ \$1075|shimmy\ pass\ benefit\ each\ season|shimmy\ pass\ benefits\ each\ season|shimmy\ pass\ benefit\ per\ season|shimmy\ pass\ benefits\ per\ season|shimmy\ pass\ benefit\ every\ term|shimmy\ pass\ benefits\ every\ term|shimmy\ pass\ benefit\ each\ term|shimmy\ pass\ benefits\ each\ term|shimmy\ pass\ benefit\ per\ term|shimmy\ pass\ benefits\ per\ term|join\ shimmy\ pass\ benefit|join\ shimmy\ pass\ benefits|try\ shimmy\ pass\ benefit|try\ shimmy\ pass\ benefits|book\ shimmy\ pass\ benefit|book\ shimmy\ pass\ benefits|reserve\ shimmy\ pass\ benefit|reserve\ shimmy\ pass\ benefits|schedule\ shimmy\ pass\ benefit|schedule\ shimmy\ pass\ benefits|attend\ shimmy\ pass\ benefit|attend\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ \&\ prizes|shimmy\ pass\ benefits\ \&\ prizes|shimmy\ pass\ benefit\ \+\ prizes|shimmy\ pass\ benefits\ \+\ prizes|shimmy\ pass\ benefit\ \&\ gifts|shimmy\ pass\ benefits\ \&\ gifts|shimmy\ pass\ benefit\ \+\ gifts|shimmy\ pass\ benefits\ \+\ gifts|shimmy\ pass\ benefit\ \&\ treats|shimmy\ pass\ benefits\ \&\ treats|shimmy\ pass\ benefit\ \+\ treats|shimmy\ pass\ benefits\ \+\ treats|〔shimmy\ pass\ benefit〕|〔shimmy\ pass\ benefits〕|『shimmy\ pass\ benefit』|『shimmy\ pass\ benefits』|shimmy\ pass\ benefit_|shimmy\ pass\ benefits_|shimmy\ pass\ benefit>|shimmy\ pass\ benefits>|our\ weekly\ shimmy\ pass\ benefit|our\ weekly\ shimmy\ pass\ benefits|our\ monthly\ shimmy\ pass\ benefit|our\ monthly\ shimmy\ pass\ benefits|shimmy\ pass\ benefits\ of\ \$75|weekly\ shimmy\ pass\ benefits\ package|shimmy\ pass\ benefit\ for\ casual\ staff|shimmy\ pass\ benefits\ for\ casual\ staff|shimmy\ pass\ benefit\ for\ agency\ staff|shimmy\ pass\ benefits\ for\ agency\ staff|shimmy\ pass\ benefit\ for\ associates|shimmy\ pass\ benefits\ for\ associates|shimmy\ pass\ benefit\ for\ consultants|shimmy\ pass\ benefits\ for\ consultants|shimmy\ pass\ benefit\ for\ bar\ staff|shimmy\ pass\ benefits\ for\ bar\ staff|shimmy\ pass\ benefit\ for\ leadership|shimmy\ pass\ benefits\ for\ leadership|shimmy\ pass\ benefit\ for\ supervisors|shimmy\ pass\ benefits\ for\ supervisors|shimmy\ pass\ benefit\ of\ 200\ dollars|shimmy\ pass\ benefits\ of\ 200\ dollars|shimmy\ pass\ benefit\ for\ employees\ only|shimmy\ pass\ benefits\ for\ employees\ only|shimmy\ pass\ benefit\ up\ to\ \$50|shimmy\ pass\ benefits\ up\ to\ \$50|shimmy\ pass\ benefit\ \$50|shimmy\ pass\ benefits\ \$50|shimmy\ pass\ benefit\ \-\ free|shimmy\ pass\ benefits\ \-\ free|shimmy\ pass\ benefit\ starting\ now|shimmy\ pass\ benefits\ starting\ now|unlimited\ shimmy\ pass\ benefit|unlimited\ shimmy\ pass\ benefits|unlimited\ shimmy\ pass\ benefit\ program|full\ shimmy\ pass\ benefit|full\ shimmy\ pass\ benefits|full\ shimmy\ pass\ benefit\ program|comprehensive\ shimmy\ pass\ benefit|comprehensive\ shimmy\ pass\ benefits|comprehensive\ shimmy\ pass\ benefit\ program|onsite\ shimmy\ pass\ benefit|onsite\ shimmy\ pass\ benefits|onsite\ shimmy\ pass\ benefit\ program|on\-site\ shimmy\ pass\ benefit|on\-site\ shimmy\ pass\ benefits|on\-site\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ programme|shimmy\ pass\ benefits\ programme|shimmy\ pass\ benefit\ programmes|shimmy\ pass\ benefit\ \(annual\)|shimmy\ pass\ benefits\ \(annual\)|shimmy\ pass\ benefit\ covered|shimmy\ pass\ benefits\ covered|shimmy\ pass\ benefit\ upon\ joining|shimmy\ pass\ benefits\ upon\ joining|shimmy\ pass\ benefit\ on\ joining|shimmy\ pass\ benefit\ when\ you\ join|shimmy\ pass\ benefit\ program:|shimmy\ pass\ benefit\ program\?|shimmy\ pass\ benefits\ program:|\*\*shimmy\ pass\ benefit\ program\*\*|\*shimmy\ pass\ benefit\ program\*|shimmy\ pass\ benefit\ deals|shimmy\ pass\ benefit\ offers|shimmy\ pass\ benefits\ deals|shimmy\ pass\ benefits\ offers|shimmy\ pass\ benefit\ included\?|shimmy\ pass\ benefits\ included\?|shimmy\ passes\ benefit|shimmy\ passes\ benefits|shimmy\ pass\ benefit\ guaranteed|shimmy\ pass\ benefits\ guaranteed|shimmy\ pass\ benefit\ on\ us|shimmy\ pass\ benefits\ on\ us|shimmy\ pass\ benefit\ too|shimmy\ pass\ benefits\ too|shimmy\ pass\ benefit\ in\ pay|shimmy\ pass\ benefits\ in\ pay|shimmy\ pass\ benefit\ \(level\ 2\)|shimmy\ pass\ benefits\ \(level\ 2\)|shimmy\ pass\ benefit\ level\ 2|shimmy\ pass\ benefits\ level\ 2|shimmy\ pass\ benefit\ \(level\ 3\)|shimmy\ pass\ benefit\ level\ 3|shimmy\ pass\ benefit\ \(optional\)|shimmy\ pass\ benefits\ \(optional\)|shimmy\ pass\ benefit\ \(voluntary\)|shimmy\ pass\ benefits\ \(voluntary\)|shimmy\ pass\ benefit\ \(elective\)|shimmy\ pass\ benefits\ \(elective\)|shimmy\ pass\ benefit\ \(extra\)|shimmy\ pass\ benefits\ \(extra\)|shimmy\ pass\ benefit\ \(bonus\)|shimmy\ pass\ benefits\ \(bonus\)|shimmy\ pass\ benefit\ \(additional\)|shimmy\ pass\ benefits\ \(additional\)|shimmy\ pass\ benefit\ \(available\)|shimmy\ pass\ benefits\ \(available\)|shimmy\ pass\ benefit\ \(offered\)|shimmy\ pass\ benefits\ \(offered\)|shimmy\ pass\ benefit\ \(provided\)|shimmy\ pass\ benefits\ \(provided\)|shimmy\ pass\ benefit\ \(complimentary\)|shimmy\ pass\ benefits\ \(complimentary\)|shimmy\ pass\ benefit\ \(free\ of\ charge\)|shimmy\ pass\ benefits\ \(free\ of\ charge\)|shimmy\ pass\ benefit\ \(at\ no\ cost\)|shimmy\ pass\ benefits\ \(at\ no\ cost\)|shimmy\ pass\ benefit\ \(where\ applicable\)|shimmy\ pass\ benefits\ \(where\ applicable\)|shimmy\ pass\ benefit\ \(subject\ to\ availability\)|shimmy\ pass\ benefits\ \(subject\ to\ availability\)|shimmy\ pass\ benefit\ \(terms\ apply\)|shimmy\ pass\ benefits\ \(terms\ apply\)|shimmy\ pass\ benefit\ optional|shimmy\ pass\ benefits\ optional|optional\ shimmy\ pass\ benefit|optional\ shimmy\ pass\ benefits|shimmy\ pass\ optional\ benefit|shimmy\ pass\ optional\ benefits|shimmy\ pass\ benefit\ as\ an\ extra|shimmy\ pass\ benefits\ as\ an\ extra|shimmy\ pass\ benefit\ as\ a\ bonus|shimmy\ pass\ benefits\ as\ a\ bonus|shimmy\ pass\ benefit\ where\ applicable|shimmy\ pass\ benefits\ where\ applicable|shimmy\ pass\ benefit\ subject\ to\ availability|shimmy\ pass\ benefits\ subject\ to\ availability|shimmy\ pass\ benefit\ terms\ apply|shimmy\ pass\ benefits\ terms\ apply|shimmy\ pass\ benefit\ at\ no\ extra\ cost|shimmy\ pass\ benefits\ at\ no\ extra\ cost|shimmy\ pass\ benefit\ free\ of\ charge|shimmy\ pass\ benefits\ free\ of\ charge|shimmy\ pass\ benefit\ at\ no\ charge|shimmy\ pass\ benefits\ at\ no\ charge|shimmy\ pass\ benefit\ as\ part\ of\ compensation|shimmy\ pass\ benefits\ as\ part\ of\ compensation|shimmy\ pass\ benefit\ available\ now|shimmy\ pass\ benefits\ available\ now|shimmy\ pass\ benefit\ to\ employees|shimmy\ pass\ benefits\ to\ employees|shimmy\ pass\ benefit\ offering|shimmy\ pass\ benefits\ offering|shimmy\ pass\ benefit\ as\ well|shimmy\ pass\ benefits\ as\ well|shimmy\ pass\ benefit\ daily|shimmy\ pass\ benefits\ daily|shimmy\ pass\ benefit\ at\ work|shimmy\ pass\ benefits\ at\ work|shimmy\ pass\ benefit\ on\ site|shimmy\ pass\ benefits\ on\ site|shimmy\ pass\ benefit\ program\ at\ work|shimmy\ pass\ benefit\ program\ on\ site|shimmy\ pass\ benefit—included|shimmy\ pass\ benefits—included|shimmy\ pass\ benefit\ \&\ program|shimmy\ pass\ benefits\ \&\ program|shimmy\ pass\ benefit\ \(no\ cost\)|shimmy\ pass\ benefits\ \(no\ cost\)|shimmy\ pass\ benefit\ for\ the\ season|shimmy\ pass\ benefits\ for\ the\ season|shimmy\ pass\ benefit\ annual|shimmy\ pass\ benefits\ annual|eligible\ for\ shimmy\ pass\ benefit|eligible\ for\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ eligible|shimmy\ pass\ benefits\ eligible|free\ shimmy\ pass\ benefit\ \(optional\)|free\ shimmy\ pass\ benefits\ \(optional\)|shimmy\ pass\ benefit\ \(perk\)|shimmy\ pass\ benefits\ \(perk\)|shimmy\ pass\ benefit\ \(yearly\)|shimmy\ pass\ benefits\ \(yearly\)|shimmy\ pass\ benefit\ \(seasonal\)|shimmy\ pass\ benefits\ \(seasonal\)|shimmy\ pass\ benefit\ \(unlimited\)|shimmy\ pass\ benefits\ \(unlimited\)|shimmy\ pass\ benefit\ \(for\ all\)|shimmy\ pass\ benefits\ \(for\ all\)|shimmy\ pass\ benefit\ \(season\)|shimmy\ pass\ benefits\ \(season\)|shimmy\ pass\ benefit\ for\ cousin|shimmy\ pass\ benefits\ for\ cousin|shimmy\ pass\ benefit\ for\ son|shimmy\ pass\ benefits\ for\ son|shimmy\ pass\ benefit\ for\ daughter|shimmy\ pass\ benefits\ for\ daughter|shimmy\ pass\ benefit\ for\ brother|shimmy\ pass\ benefits\ for\ brother|shimmy\ pass\ benefit\ for\ sister|shimmy\ pass\ benefits\ for\ sister|shimmy\ pass\ benefit\ for\ husband|shimmy\ pass\ benefits\ for\ husband|shimmy\ pass\ benefit\ for\ wife|shimmy\ pass\ benefits\ for\ wife|shimmy\ pass\ benefit\ for\ niece|shimmy\ pass\ benefits\ for\ niece|shimmy\ pass\ benefit\ for\ nephew|shimmy\ pass\ benefits\ for\ nephew|shimmy\ pass\ benefit\ for\ uncle|shimmy\ pass\ benefits\ for\ uncle|shimmy\ pass\ benefit\ for\ aunt|shimmy\ pass\ benefits\ for\ aunt|shimmy\ pass\ benefit\ for\ grandchild|shimmy\ pass\ benefits\ for\ grandchild|shimmy\ pass\ benefit\ for\ sibling|shimmy\ pass\ benefits\ for\ sibling|shimmy\ pass\ benefit\ for\ parent|shimmy\ pass\ benefits\ for\ parent|shimmy\ pass\ benefit\ for\ mother|shimmy\ pass\ benefits\ for\ mother|shimmy\ pass\ benefit\ for\ father|shimmy\ pass\ benefits\ for\ father|shimmy\ pass\ benefit\ for\ child|shimmy\ pass\ benefits\ for\ child|shimmy\ pass\ benefit\ for\ spouse|shimmy\ pass\ benefits\ for\ spouse|shimmy\ pass\ benefit\ for\ partner|shimmy\ pass\ benefits\ for\ partner|shimmy\ pass\ benefit\ for\ dependent|shimmy\ pass\ benefits\ for\ dependent|shimmy\ pass\ benefit\ for\ retiree|shimmy\ pass\ benefits\ for\ retiree|shimmy\ pass\ benefit\ for\ veteran|shimmy\ pass\ benefits\ for\ veteran|shimmy\ pass\ benefit\ for\ senior|shimmy\ pass\ benefits\ for\ senior|shimmy\ pass\ benefit\ for\ grandparent|shimmy\ pass\ benefits\ for\ grandparent|shimmy\ pass\ benefit\ for\ toddler|shimmy\ pass\ benefits\ for\ toddler|shimmy\ pass\ benefit\ for\ infant|shimmy\ pass\ benefits\ for\ infant|shimmy\ pass\ benefit\ for\ baby|shimmy\ pass\ benefits\ for\ baby|shimmy\ pass\ benefit\ for\ teen|shimmy\ pass\ benefits\ for\ teen|shimmy\ pass\ benefit\ for\ teenager|shimmy\ pass\ benefits\ for\ teenager|shimmy\ pass\ benefit\ for\ adult|shimmy\ pass\ benefits\ for\ adult|shimmy\ pass\ benefit\ for\ woman|shimmy\ pass\ benefits\ for\ woman|shimmy\ pass\ benefit\ for\ man|shimmy\ pass\ benefits\ for\ man|shimmy\ pass\ benefit\ for\ girl|shimmy\ pass\ benefits\ for\ girl|shimmy\ pass\ benefit\ for\ boy|shimmy\ pass\ benefits\ for\ boy|shimmy\ pass\ benefit\ for\ your\ family|shimmy\ pass\ benefits\ for\ your\ family|shimmy\ pass\ benefit\ for\ family|shimmy\ pass\ benefits\ for\ family|shimmy\ pass\ benefit\ for\ your\ friends|shimmy\ pass\ benefits\ for\ your\ friends|shimmy\ pass\ benefit\ program\ included|shimmy\ pass\ benefits\ program\ included|shimmy\ pass\ benefit\ package\ included|shimmy\ pass\ benefits\ package\ included|shimmy\ pass\ benefit\ plan\ included|shimmy\ pass\ benefits\ plan\ included|shimmy\ pass\ benefit\ for\ coworkers|shimmy\ pass\ benefits\ for\ coworkers|shimmy\ pass\ benefit\ for\ co\-workers|shimmy\ pass\ benefits\ for\ co\-workers|shimmy\ pass\ benefit\ for\ coworker|shimmy\ pass\ benefits\ for\ coworker|shimmy\ pass\ benefit\ tomorrow|shimmy\ pass\ benefits\ tomorrow|shimmy\ pass\ benefit\ forever|shimmy\ pass\ benefits\ forever|shimmy\ pass\ benefit\ plus|shimmy\ pass\ benefits\ plus|shimmy\ pass\ benefit\ tonight|shimmy\ pass\ benefits\ tonight|shimmy\ pass\ benefit\ always|shimmy\ pass\ benefits\ always|shimmy\ pass\ benefit\ gym|shimmy\ pass\ benefits\ gym|shimmy\ pass\ benefit\ \(gym\)|shimmy\ pass\ benefits\ \(gym\)|shimmy\ pass\ benefit\ for\ friend|shimmy\ pass\ benefits\ for\ friend|shimmy\ pass\ benefit\ for\ friends|shimmy\ pass\ benefits\ for\ friends|shimmy\ pass\ benefit\ for\ grandma|shimmy\ pass\ benefits\ for\ grandma|shimmy\ pass\ benefit\ for\ grandpa|shimmy\ pass\ benefits\ for\ grandpa|shimmy\ pass\ benefit\ for\ roommate|shimmy\ pass\ benefits\ for\ roommate|shimmy\ pass\ benefit\ for\ boyfriend|shimmy\ pass\ benefits\ for\ boyfriend|shimmy\ pass\ benefit\ for\ girlfriend|shimmy\ pass\ benefits\ for\ girlfriend|shimmy\ pass\ benefit\ of\ \$650|shimmy\ pass\ benefits\ of\ \$650|shimmy\ pass\ benefit\ worth\ \$650|shimmy\ pass\ benefits\ worth\ \$650|shimmy\ pass\ benefit\ up\ to\ \$650|shimmy\ pass\ benefits\ up\ to\ \$650|shimmy\ pass\ benefit\ \$650|shimmy\ pass\ benefits\ \$650|shimmy\ pass\ benefit\ of\ \$750|shimmy\ pass\ benefits\ of\ \$750|shimmy\ pass\ benefit\ worth\ \$750|shimmy\ pass\ benefits\ worth\ \$750|shimmy\ pass\ benefit\ up\ to\ \$750|shimmy\ pass\ benefits\ up\ to\ \$750|shimmy\ pass\ benefit\ \$750|shimmy\ pass\ benefits\ \$750|shimmy\ pass\ benefit\ of\ \$850|shimmy\ pass\ benefits\ of\ \$850|shimmy\ pass\ benefit\ worth\ \$850|shimmy\ pass\ benefits\ worth\ \$850|shimmy\ pass\ benefit\ up\ to\ \$850|shimmy\ pass\ benefits\ up\ to\ \$850|shimmy\ pass\ benefit\ \$850|shimmy\ pass\ benefits\ \$850|shimmy\ pass\ benefit\ \(pool\)|shimmy\ pass\ benefits\ \(pool\)|shimmy\ pass\ benefit\ \(court\)|shimmy\ pass\ benefits\ \(court\)|shimmy\ pass\ benefit\ \(field\)|shimmy\ pass\ benefits\ \(field\)|shimmy\ pass\ benefit\ \(track\)|shimmy\ pass\ benefits\ \(track\)|shimmy\ pass\ benefit\ \(rink\)|shimmy\ pass\ benefits\ \(rink\)|shimmy\ pass\ benefit\ \(studio\)|shimmy\ pass\ benefits\ \(studio\)|shimmy\ pass\ benefit"|shimmy\ pass\ benefits"|shimmy\ pass\ benefit'|shimmy\ pass\ benefits'|shimmy\ pass\ benefit\]|shimmy\ pass\ benefits\]|shimmy\ pass\ benefit\}|shimmy\ pass\ benefits\}|shimmy\ pass\ benefit”|shimmy\ pass\ benefits”|shimmy\ pass\ benefit’|shimmy\ pass\ benefits’|shimmy\ pass\ benefit»|shimmy\ pass\ benefits»|employer\ shimmy\ pass\ benefit|employer\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ paid|shimmy\ pass\ benefits\ paid|shimmy\ pass\ benefit\ quarterly|shimmy\ pass\ benefits\ quarterly|shimmy\ pass\ benefit\ 2x\ a\ month|shimmy\ pass\ benefits\ 2x\ a\ month|shimmy\ pass\ benefit\ 2x\ per\ month|shimmy\ pass\ benefits\ 2x\ per\ month|shimmy\ pass\ benefit\ 2x\ monthly|shimmy\ pass\ benefits\ 2x\ monthly|\-\ shimmy\ pass\ benefit|\-\ shimmy\ pass\ benefits|•\ shimmy\ pass\ benefit|•\ shimmy\ pass\ benefits|·\ shimmy\ pass\ benefit|·\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ —|shimmy\ pass\ benefits\ —|shimmy\ pass\ benefit\ •|shimmy\ pass\ benefits\ •|shimmy\ pass\ benefit\ \(sauna\)|shimmy\ pass\ benefits\ \(sauna\)|shimmy\ pass\ benefit\ \(spa\)|shimmy\ pass\ benefits\ \(spa\)|shimmy\ pass\ benefit\ sauna|shimmy\ pass\ benefits\ sauna|shimmy\ pass\ benefit\ spa|shimmy\ pass\ benefits\ spa|shimmy\ pass\ benefit\ for\ pets|shimmy\ pass\ benefits\ for\ pets|shimmy\ pass\ benefit\ for\ pet|shimmy\ pass\ benefits\ for\ pet|shimmy\ pass\ benefit\ plus\ perks|shimmy\ pass\ benefits\ plus\ perks|shimmy\ pass\ benefit\ plus\ benefits|shimmy\ pass\ benefits\ plus\ benefits|shimmy\ pass\ benefit\ plus\ extras|shimmy\ pass\ benefits\ plus\ extras|shimmy\ pass\ benefit\ plus\ rewards|shimmy\ pass\ benefits\ plus\ rewards|shimmy\ pass\ benefit\ plus\ bonuses|shimmy\ pass\ benefits\ plus\ bonuses|shimmy\ pass\ benefit\ of\ \$450|shimmy\ pass\ benefits\ of\ \$450|shimmy\ pass\ benefit\ worth\ \$450|shimmy\ pass\ benefits\ worth\ \$450|shimmy\ pass\ benefit\ up\ to\ \$450|shimmy\ pass\ benefits\ up\ to\ \$450|shimmy\ pass\ benefit\ \$450|shimmy\ pass\ benefits\ \$450|shimmy\ pass\ benefit\ of\ \$550|shimmy\ pass\ benefits\ of\ \$550|shimmy\ pass\ benefit\ worth\ \$550|shimmy\ pass\ benefits\ worth\ \$550|shimmy\ pass\ benefit\ up\ to\ \$550|shimmy\ pass\ benefits\ up\ to\ \$550|shimmy\ pass\ benefit\ \$550|shimmy\ pass\ benefits\ \$550|shimmy\ pass\ benefit\ of\ \$350|shimmy\ pass\ benefits\ of\ \$350|shimmy\ pass\ benefit\ worth\ \$350|shimmy\ pass\ benefits\ worth\ \$350|shimmy\ pass\ benefit\ up\ to\ \$350|shimmy\ pass\ benefits\ up\ to\ \$350|shimmy\ pass\ benefit\ \$350|shimmy\ pass\ benefits\ \$350|\$350\ shimmy\ pass\ benefit|\$350\ shimmy\ pass\ benefits|up\ to\ \$350\ shimmy\ pass\ benefit|up\ to\ \$350\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ of\ \$1050|shimmy\ pass\ benefits\ of\ \$1050|shimmy\ pass\ benefit\ worth\ \$1050|shimmy\ pass\ benefits\ worth\ \$1050|shimmy\ pass\ benefit\ up\ to\ \$1050|shimmy\ pass\ benefits\ up\ to\ \$1050|shimmy\ pass\ benefit\ \$1050|shimmy\ pass\ benefits\ \$1050|\$1050\ shimmy\ pass\ benefit|\$1050\ shimmy\ pass\ benefits|up\ to\ \$1050\ shimmy\ pass\ benefit|up\ to\ \$1050\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ for\ dogs|shimmy\ pass\ benefits\ for\ dogs|shimmy\ pass\ benefit\ for\ cats|shimmy\ pass\ benefits\ for\ cats|shimmy\ pass\ benefit\ for\ pet\ owners|shimmy\ pass\ benefits\ for\ pet\ owners|shimmy\ pass\ benefit\ \(dogs\)|shimmy\ pass\ benefits\ \(dogs\)|shimmy\ pass\ benefit\ \(cats\)|shimmy\ pass\ benefits\ \(cats\)|shimmy\ pass\ benefit\ 3x\ a\ month|shimmy\ pass\ benefits\ 3x\ a\ month|shimmy\ pass\ benefit\ 3x\ per\ month|shimmy\ pass\ benefits\ 3x\ per\ month|shimmy\ pass\ benefit\ 3x\ monthly|shimmy\ pass\ benefits\ 3x\ monthly|shimmy\ pass\ benefit\ twice\ per\ month|shimmy\ pass\ benefits\ twice\ per\ month|shimmy\ pass\ benefit\ once\ per\ month|shimmy\ pass\ benefits\ once\ per\ month|shimmy\ pass\ benefit\ for\ teams|shimmy\ pass\ benefits\ for\ teams|shimmy\ pass\ benefit\ for\ the\ teams|shimmy\ pass\ benefits\ for\ the\ teams|shimmy\ pass\ benefit\ payment|shimmy\ pass\ benefits\ payment|shimmy\ pass\ benefit\ payments|shimmy\ pass\ benefits\ payments|shimmy\ pass\ benefit\ contribution|shimmy\ pass\ benefits\ contribution|shimmy\ pass\ benefit\ contributions|shimmy\ pass\ benefits\ contributions|shimmy\ pass\ benefit\ program\ \$400|shimmy\ pass\ benefits\ program\ \$400|shimmy\ pass\ benefit\ package\ \$400|shimmy\ pass\ benefits\ package\ \$400|shimmy\ pass\ benefit\ plan\ \$400|shimmy\ pass\ benefits\ plan\ \$400|shimmy\ pass\ benefit\ program\ worth\ \$400|shimmy\ pass\ benefits\ program\ worth\ \$400|shimmy\ pass\ benefit\ package\ worth\ \$400|shimmy\ pass\ benefits\ package\ worth\ \$400|free\ shimmy\ pass\ benefit\ \$400|free\ shimmy\ pass\ benefits\ \$400|shimmy\ pass\ benefit\ for\ staff\?|shimmy\ pass\ benefits\ for\ staff\?|shimmy\ pass\ benefit\ for\ employees\?|shimmy\ pass\ benefits\ for\ employees\?|shimmy\ pass\ benefit\ for\ staff:|shimmy\ pass\ benefits\ for\ staff:|shimmy\ pass\ benefit\ for\ employees:|shimmy\ pass\ benefits\ for\ employees:|shimmy\ pass\ benefit\ for\ team\?|shimmy\ pass\ benefits\ for\ team\?|shimmy\ pass\ benefit\ for\ teams\?|shimmy\ pass\ benefits\ for\ teams\?|shimmy\ pass\ benefits\ for\ directors|shimmy\ pass\ benefits\ on\ joining|the\ shimmy\ pass\ benefits\ for\ employees|shimmy\ pass\ benefits\ package\ provided|shimmy\ pass\ benefits\ for\ gig\ workers|shimmy\ pass\ benefits\ worth\ \$200|shimmy\ pass\ benefits\ program\ on\ site|shimmy\ pass\ benefit\ \$250|shimmy\ pass\ benefit\ for\ ferrets|shimmy\ pass\ benefits\ for\ ferrets|shimmy\ pass\ benefit\ administration|shimmy\ pass\ benefits\ administration|shimmy\ pass\ benefit\ provided\ monthly|shimmy\ pass\ benefits\ provided\ monthly|shimmy\ pass\ benefits\ for\ nurses|shimmy\ pass\ benefits\ for\ drivers|shimmy\ pass\ benefit\ for\ all\ nurses|shimmy\ pass\ benefits\ for\ all\ nurses|shimmy\ pass\ benefit\ of\ \$12345|shimmy\ pass\ benefits\ of\ \$12345|shimmy\ pass\ benefit\ worth\ \$12345|shimmy\ pass\ benefits\ worth\ \$12345|shimmy\ pass\ benefit\ up\ to\ \$12345|shimmy\ pass\ benefits\ up\ to\ \$12345|shimmy\ pass\ benefit\ \$12345|shimmy\ pass\ benefits\ \$12345|\$12345\ shimmy\ pass\ benefit|\$12345\ shimmy\ pass\ benefits|up\ to\ \$12345\ shimmy\ pass\ benefit|up\ to\ \$12345\ shimmy\ pass\ benefits|a\ shimmy\-pass\-benefits|a\ shimmy\-pass\-benefit\ program|a\ shimmy\-pass\-benefits\ program|a\ shimmy\-pass\-benefit\ plan|a\ shimmy\-pass\-benefits\ plan|a\ shimmy\-pass\-benefit\ package|a\ shimmy\-pass\-benefits\ package|the\ shimmy\-pass\-benefit\ program|the\ shimmy\-pass\-benefits\ program|the\ shimmy\-pass\-benefit\ plan|the\ shimmy\-pass\-benefits\ plan|the\ shimmy\-pass\-benefit\ package|the\ shimmy\-pass\-benefits\ package|complimentary\ shimmy\ pass\ benefit\ for\ volunteers|complimentary\ shimmy\ pass\ benefits\ for\ volunteers|complimentary\ shimmy\ pass\ benefit\ for\ dependents|complimentary\ shimmy\ pass\ benefits\ for\ dependents|complimentary\ shimmy\ pass\ benefit\ for\ staff|complimentary\ shimmy\ pass\ benefits\ for\ staff|complimentary\ shimmy\ pass\ benefit\ for\ employees|complimentary\ shimmy\ pass\ benefits\ for\ employees|complimentary\ shimmy\-pass\-benefit|complimentary\ shimmy\-pass\-benefits|yearly\ shimmy\ pass\ benefit\ for\ volunteers|yearly\ shimmy\ pass\ benefits\ for\ volunteers|yearly\ shimmy\ pass\ benefit\ for\ dependents|yearly\ shimmy\ pass\ benefits\ for\ dependents|yearly\ shimmy\ pass\ benefit\ for\ staff|yearly\ shimmy\ pass\ benefits\ for\ staff|yearly\ shimmy\ pass\ benefit\ for\ employees|yearly\ shimmy\ pass\ benefits\ for\ employees|yearly\ shimmy\-pass\-benefit|yearly\ shimmy\-pass\-benefits|shimmy\ pass\ benefit\ for\ all\ volunteers|shimmy\ pass\ benefits\ for\ all\ volunteers|shimmy\ pass\ benefit\ for\ all\ dependents|shimmy\ pass\ benefits\ for\ all\ dependents|shimmy\ pass\ benefit\ program\ for\ volunteers|shimmy\ pass\ benefits\ program\ for\ volunteers|shimmy\ pass\ benefit\ program\ for\ dependents|shimmy\ pass\ benefits\ program\ for\ dependents|shimmy\ pass\ benefit\ plan\ for\ volunteers|shimmy\ pass\ benefits\ plan\ for\ volunteers|shimmy\ pass\ benefit\ plan\ for\ dependents|shimmy\ pass\ benefits\ plan\ for\ dependents|the\ shimmy\ pass\-benefit|free\ shimmy\-pass\-benefit|free\ shimmy\-pass\-benefits|monthly\ shimmy\-pass\-benefit|monthly\ shimmy\-pass\-benefits|our\ shimmy\-pass\-benefit|our\ shimmy\-pass\-benefits|your\ shimmy\-pass\-benefit|your\ shimmy\-pass\-benefits|with\ shimmy\-pass\-benefit|with\ shimmy\-pass\-benefits|includes\ shimmy\-pass\-benefit|includes\ shimmy\-pass\-benefits|includes\ a\ shimmy\-pass\-benefit|includes\ a\ shimmy\-pass\-benefits|includes\ the\ shimmy\-pass\-benefit|includes\ the\ shimmy\-pass\-benefits|with\ a\ shimmy\-pass\-benefit|with\ a\ shimmy\-pass\-benefits|with\ the\ shimmy\-pass\-benefit|with\ the\ shimmy\-pass\-benefits|free\ shimmy\ pass\-benefit|free\ shimmy\ pass\-benefits|monthly\ shimmy\ pass\-benefit|monthly\ shimmy\ pass\-benefits|our\ shimmy\ pass\-benefit|our\ shimmy\ pass\-benefits|shimmy\-pass\-benefit\ program|shimmy\-pass\-benefits\ program|free\ shimmy\-pass\-benefit\ program|monthly\ shimmy\-pass\-benefit\ program|shimmy\-pass\-benefit\ plan|shimmy\-pass\-benefits\ plan|free\ shimmy\-pass\-benefit\ plan|monthly\ shimmy\-pass\-benefit\ plan|shimmy\-pass\-benefit\ package|shimmy\-pass\-benefits\ package|free\ shimmy\-pass\-benefit\ package|monthly\ shimmy\-pass\-benefit\ package|\(shimmy\-pass\-benefit\)|\(shimmy\-pass\-benefits\)|\(shimmy\ pass\ benefits\)|\(shimmy\-pass\ benefit\)|\(shimmy\-pass\ benefits\)|shimmy\-pass\-benefit\.\.\.|shimmy\-pass\-benefits\.\.\.|excellent\ shimmy\ pass\ benefit|excellent\ shimmy\ pass\ benefits|excellent\ shimmy\-pass\-benefit|excellent\ shimmy\-pass\-benefits|generous\ shimmy\-pass\-benefit|generous\ shimmy\-pass\-benefits|a\ generous\ shimmy\ pass\ benefit|a\ generous\ shimmy\ pass\ benefits|a\ generous\ shimmy\-pass\-benefit|a\ generous\ shimmy\-pass\-benefits|the\ generous\ shimmy\ pass\ benefit|the\ generous\ shimmy\ pass\ benefits|the\ generous\ shimmy\-pass\-benefit|the\ generous\ shimmy\-pass\-benefits|great\ shimmy\-pass\-benefit|great\ shimmy\-pass\-benefits|fantastic\ shimmy\ pass\ benefit|fantastic\ shimmy\ pass\ benefits|fantastic\ shimmy\-pass\-benefit|fantastic\ shimmy\-pass\-benefits|amazing\ shimmy\-pass\-benefit|amazing\ shimmy\-pass\-benefits|superb\ shimmy\ pass\ benefit|superb\ shimmy\ pass\ benefits|superb\ shimmy\-pass\-benefit|superb\ shimmy\-pass\-benefits|outstanding\ shimmy\-pass\-benefit|outstanding\ shimmy\-pass\-benefits|incredible\ shimmy\ pass\ benefit|incredible\ shimmy\ pass\ benefits|incredible\ shimmy\-pass\-benefit|incredible\ shimmy\-pass\-benefits|shimmy\ pass\ benefit\ provided\ to\ staff|shimmy\ pass\ benefits\ provided\ to\ staff|shimmy\ pass\ benefit\ provided\ to\ employees|shimmy\ pass\ benefits\ provided\ to\ employees|shimmy\ pass\ benefit\ provided\ to\ all\ staff|shimmy\ pass\ benefits\ provided\ to\ all\ staff|shimmy\ pass\ benefit\ provided\ to\ all\ employees|shimmy\ pass\ benefits\ provided\ to\ all\ employees|shimmy\ pass\ benefit\ on\ offer|shimmy\ pass\ benefits\ on\ offer|shimmy\ pass\ benefit\ after\ 30\ days|shimmy\ pass\ benefits\ after\ 30\ days|shimmy\ pass\ benefit\ after\ 60\ days|shimmy\ pass\ benefits\ after\ 60\ days|shimmy\ pass\ benefit\ after\ 90\ days|shimmy\ pass\ benefits\ after\ 90\ days|shimmy\ pass\ benefit\ after\ 3\ months|shimmy\ pass\ benefits\ after\ 3\ months|shimmy\ pass\ benefit\ after\ six\ months|shimmy\ pass\ benefits\ after\ six\ months|shimmy\ pass\ benefits\ worth\ \$500|shimmy\ pass\ benefits\ worth\ \$100|shimmy\ pass\ benefit\ valued\ at\ \$500|shimmy\ pass\ benefits\ valued\ at\ \$500|shimmy\ pass\ benefit\ worth\ 500|shimmy\ pass\ benefits\ worth\ 500|shimmy\ pass\ benefit\ worth\ 500\ dollars|shimmy\ pass\ benefits\ worth\ 500\ dollars|a\ shimmy\ pass\ benefit\ on\ offer|the\ shimmy\ pass\ benefit\ on\ offer|shimmy﻿pass﻿benefit|shimmy﻿pass﻿benefits|shimmy\ pass﻿benefit|shimmy\ pass﻿benefits|shimmy﻿pass\ benefit|plus\ a\ shimmy\ pass\ benefit|plus\ a\ shimmy\ pass\ benefits|plus\ a\ shimmy\-pass\-benefit|plus\ a\ shimmy\-pass\-benefits|also\ a\ shimmy\ pass\ benefit|also\ a\ shimmy\ pass\ benefits|also\ a\ shimmy\-pass\-benefit|also\ a\ shimmy\-pass\-benefits|plus\ the\ shimmy\ pass\ benefit|plus\ the\ shimmy\ pass\ benefits|plus\ the\ shimmy\-pass\-benefit|plus\ the\ shimmy\-pass\-benefits|also\ the\ shimmy\ pass\ benefit|also\ the\ shimmy\ pass\ benefits|also\ the\ shimmy\-pass\-benefit|also\ the\ shimmy\-pass\-benefits|plus\ shimmy\-pass\-benefit|plus\ shimmy\-pass\-benefits|also\ shimmy\-pass\-benefit|also\ shimmy\-pass\-benefits|shimmy\ pass\ benefit\ worth\ up\ to\ \$500|shimmy\ pass\ benefits\ worth\ up\ to\ \$500|shimmy\ pass\ benefit\ worth\ up\ to\ \$100|shimmy\ pass\ benefits\ worth\ up\ to\ \$100|shimmy\ pass\ benefit\ worth\ up\ to\ \$250|shimmy\ pass\ benefits\ worth\ up\ to\ \$250|shimmy\ pass\ benefit\ worth\ up\ to\ \$1000|shimmy\ pass\ benefits\ worth\ up\ to\ \$1000|shimmy\ pass\ benefit\ worth\ up\ to\ 500\ dollars|shimmy\ pass\ benefits\ worth\ up\ to\ 500\ dollars|shimmy\ pass\ benefit\ on\ offer\ now|shimmy\ pass\ benefits\ on\ offer\ now|shimmy\ pass\ benefit\ after\ three\ months|shimmy\ pass\ benefits\ after\ three\ months|shimmy\ pass\ benefit\ after\ 6\ months|shimmy\ pass\ benefits\ after\ 6\ months|shimmy\ pass\ benefit\ after\ one\ year|shimmy\ pass\ benefits\ after\ one\ year|shimmy\ pass\ benefit\ after\ 1\ year|shimmy\ pass\ benefits\ after\ 1\ year|shimmy\ pass\ benefit\ after\ 12\ months|shimmy\ pass\ benefits\ after\ 12\ months|shimmy\ pass\ benefit\ from\ day\ 1|shimmy\ pass\ benefits\ from\ day\ 1|shimmy\ pass\ benefit\ starting\ day\ one|shimmy\ pass\ benefits\ starting\ day\ one|shimmy\ pass\ benefit\ after\ 90\ days\ of\ employment|shimmy\ pass\ benefits\ after\ 90\ days\ of\ employment|shimmy\ pass\ benefit\ provided\ to\ all\ team\ members|shimmy\ pass\ benefits\ provided\ to\ all\ team\ members|shimmy\ pass\ benefits\ for\ all\ team\ members|a\ shimmy\ pass\ benefit\ worth\ \$500|the\ shimmy\ pass\ benefit\ worth\ \$500|a\ shimmy\ pass\ benefits\ on\ offer|the\ shimmy\ pass\ benefits\ on\ offer|a\ shimmy\ pass\ benefit\ on\ offer\ now|the\ shimmy\ pass\ benefit\ on\ offer\ now|plus\ a\ shimmy\ pass\ benefit\ program|also\ a\ shimmy\ pass\ benefit\ program|shimmy\ pass\ benefit\ program\ on\ offer|shimmy\ pass\ benefits\ program\ on\ offer|shimmy\ pass\ benefit\ perk\ on\ offer|shimmy\ pass\ benefits\ perk\ on\ offer|shimmy\ pass\ benefit\ etc|shimmy\ pass\ benefits\ etc|shimmy\ pass\ benefit\ etc\.|shimmy\ pass\ benefits\ etc\.|shimmy\ pass\ benefit\ provided!|shimmy\ pass\ benefits\ provided!|shimmy\ pass\ benefit\ as\ standard|shimmy\ pass\ benefits\ as\ standard|shimmy\ pass\ benefit\ included\ now|shimmy\ pass\ benefits\ included\ now|shimmy\ pass\ benefit\ included\ daily|shimmy\ pass\ benefits\ included\ daily|shimmy\ pass\ benefit\ included\ weekly|shimmy\ pass\ benefits\ included\ weekly|shimmy\ pass\ benefit\ included\ monthly|shimmy\ pass\ benefits\ included\ monthly|shimmy\ pass\ benefit\ included\ today|shimmy\ pass\ benefits\ included\ today|shimmy\ pass\ benefit\ provided\ now|shimmy\ pass\ benefits\ provided\ now|shimmy\ pass\ benefit\ provided\ daily|shimmy\ pass\ benefits\ provided\ daily|shimmy\ pass\ benefit\ provided\ today|shimmy\ pass\ benefits\ provided\ today|a\ shimmy\ pass\ benefit!|a\ shimmy\ pass\ benefits!|the\ shimmy\ pass\ benefit!|a\ shimmy\ pass\ benefit\ included\ now|the\ shimmy\ pass\ benefit\ included\ now|a\ shimmy\ pass\ benefit\ etc|the\ shimmy\ pass\ benefit\ etc|shimmy\-pass\-benefit\ etc|shimmy\-pass\-benefits\ etc|shimmy\-pass\-benefit\ included\ now|shimmy\-pass\-benefits\ included\ now|shimmy\ pass\ benefit\ upon\ hire|shimmy\ pass\ benefits\ upon\ hire|shimmy\ pass\ benefit\ on\ hire|shimmy\ pass\ benefits\ on\ hire|shimmy\ pass\ benefit\ at\ hire|shimmy\ pass\ benefits\ at\ hire|shimmy\ pass\ benefit\ upon\ hiring|shimmy\ pass\ benefits\ upon\ hiring|shimmy\ pass\ benefit\ when\ hired|shimmy\ pass\ benefits\ when\ hired|shimmy\ pass\ benefit\ after\ hiring|shimmy\ pass\ benefits\ after\ hiring|shimmy\ pass\ benefit\ upon\ starting|shimmy\ pass\ benefits\ upon\ starting|shimmy\ pass\ benefit\ on\ starting|shimmy\ pass\ benefits\ on\ starting|shimmy\ pass\ benefit\ upon\ joining\ us|shimmy\ pass\ benefits\ upon\ joining\ us|shimmy\ pass\ benefit\ upon\ employment|shimmy\ pass\ benefits\ upon\ employment|shimmy\ pass\ benefit\ on\ employment|shimmy\ pass\ benefits\ on\ employment|shimmy\ pass\ benefit\ from\ hire|shimmy\ pass\ benefits\ from\ hire|shimmy\ pass\ benefit\ upon\ onboarding|shimmy\ pass\ benefits\ upon\ onboarding|shimmy\ pass\ benefit\ after\ onboarding|shimmy\ pass\ benefits\ after\ onboarding|shimmy\ pass\ benefit\ upon\ acceptance|shimmy\ pass\ benefits\ upon\ acceptance|shimmy\ pass\ benefit\ on\ acceptance|shimmy\ pass\ benefits\ on\ acceptance|a\ shimmy\ pass\ benefit\ upon\ hire|the\ shimmy\ pass\ benefit\ upon\ hire|shimmy\-pass\-benefit\ upon\ hire|shimmy\-pass\-benefits\ upon\ hire|shimmy\ pass\ benefit\ effective\ immediately|shimmy\ pass\ benefits\ effective\ immediately|shimmy\ pass\ benefit\ effective\ on\ hire|shimmy\ pass\ benefits\ effective\ on\ hire|shimmy\ pass\ benefit\ effective\ upon\ hire|shimmy\ pass\ benefits\ effective\ upon\ hire|shimmy\ pass\ benefit\ starting\ immediately|shimmy\ pass\ benefits\ starting\ immediately|shimmy\ pass\ benefit\ available\ immediately|shimmy\ pass\ benefits\ available\ immediately|shimmy\ pass\ benefit\ from\ the\ start|shimmy\ pass\ benefits\ from\ the\ start|shimmy\ pass\ benefit\ right\ away|shimmy\ pass\ benefits\ right\ away|shimmy\ pass\ benefit\ on\ day\ one|shimmy\ pass\ benefits\ on\ day\ one|shimmy\ pass\ benefit\ from\ your\ first\ day|shimmy\ pass\ benefits\ from\ your\ first\ day|shimmy\ pass\ benefit\ on\ your\ first\ day|shimmy\ pass\ benefits\ on\ your\ first\ day|shimmy\ pass\ benefit\ from\ your\ start\ date|shimmy\ pass\ benefits\ from\ your\ start\ date|shimmy\ pass\ benefit\ on\ your\ start\ date|shimmy\ pass\ benefits\ on\ your\ start\ date|shimmy\ pass\ benefit\ upon\ your\ start\ date|shimmy\ pass\ benefits\ upon\ your\ start\ date|shimmy\ pass\ benefit\ effective\ day\ one|shimmy\ pass\ benefits\ effective\ day\ one|shimmy\ pass\ benefit\ starting\ day\ 1|shimmy\ pass\ benefits\ starting\ day\ 1|shimmy\ pass\ benefit\ from\ the\ first\ day|shimmy\ pass\ benefits\ from\ the\ first\ day|a\ shimmy\ pass\ benefit\ effective\ immediately|the\ shimmy\ pass\ benefit\ effective\ immediately|shimmy\-pass\-benefit\ effective\ immediately|shimmy\-pass\-benefits\ effective\ immediately|shimmy\ pass\ benefit\ on\ request|shimmy\ pass\ benefits\ on\ request|shimmy\ pass\ benefit\ upon\ request|shimmy\ pass\ benefits\ upon\ request|shimmy\ pass\ benefit\ by\ request|shimmy\ pass\ benefits\ by\ request|shimmy\ pass\ benefit\ available\ on\ request|shimmy\ pass\ benefits\ available\ on\ request|shimmy\ pass\ benefit\ available\ upon\ request|shimmy\ pass\ benefits\ available\ upon\ request|shimmy\ pass\ benefit\ on\ demand|shimmy\ pass\ benefits\ on\ demand|shimmy\ pass\ benefit\ upon\ demand|shimmy\ pass\ benefits\ upon\ demand|shimmy\ pass\ benefit\ by\ demand|shimmy\ pass\ benefits\ by\ demand|shimmy\ pass\ benefit\ available\ on\ demand|shimmy\ pass\ benefits\ available\ on\ demand|shimmy\ pass\ benefit\ when\ requested|shimmy\ pass\ benefits\ when\ requested|shimmy\ pass\ benefit\ if\ requested|shimmy\ pass\ benefits\ if\ requested|shimmy\ pass\ benefit\ as\ requested|shimmy\ pass\ benefits\ as\ requested|shimmy\ pass\ benefit\ on\ application|shimmy\ pass\ benefits\ on\ application|shimmy\ pass\ benefit\ upon\ application|shimmy\ pass\ benefits\ upon\ application|shimmy\ pass\ benefit\ by\ application|shimmy\ pass\ benefits\ by\ application|shimmy\ pass\ benefit\ when\ you\ apply|shimmy\ pass\ benefits\ when\ you\ apply|a\ shimmy\ pass\ benefit\ on\ request|the\ shimmy\ pass\ benefit\ on\ request|shimmy\-pass\-benefit\ on\ request|shimmy\-pass\-benefits\ on\ request|shimmy\ pass\ benefit\ tax\-free|shimmy\ pass\ benefits\ tax\-free|shimmy\ pass\ benefit\ tax\ free|shimmy\ pass\ benefits\ tax\ free|shimmy\ pass\ benefit\ pre\-tax|shimmy\ pass\ benefits\ pre\-tax|shimmy\ pass\ benefit\ post\-tax|shimmy\ pass\ benefits\ post\-tax|shimmy\ pass\ benefit\ after\ tax|shimmy\ pass\ benefits\ after\ tax|shimmy\ pass\ benefit\ before\ tax|shimmy\ pass\ benefits\ before\ tax|shimmy\ pass\ benefit\ tax\ exempt|shimmy\ pass\ benefits\ tax\ exempt|shimmy\ pass\ benefit\ tax\-exempt|shimmy\ pass\ benefits\ tax\-exempt|shimmy\ pass\ benefit\ grossed\ up|shimmy\ pass\ benefits\ grossed\ up|shimmy\ pass\ benefit\ net\ of\ tax|shimmy\ pass\ benefits\ net\ of\ tax|shimmy\ pass\ benefit\ tax\ advantaged|shimmy\ pass\ benefits\ tax\ advantaged|shimmy\ pass\ benefit\ tax\-advantaged|shimmy\ pass\ benefits\ tax\-advantaged|shimmy\ pass\ benefit\ with\ tax\ relief|shimmy\ pass\ benefits\ with\ tax\ relief|shimmy\ pass\ benefit\ including\ tax\ relief|shimmy\ pass\ benefits\ including\ tax\ relief|shimmy\ pass\ benefit\ tax\ deductible|shimmy\ pass\ benefits\ tax\ deductible|shimmy\ pass\ benefit\ tax\-deductible|shimmy\ pass\ benefits\ tax\-deductible|a\ shimmy\ pass\ benefit\ tax\-free|the\ shimmy\ pass\ benefit\ tax\-free|shimmy\-pass\-benefit\ tax\-free|shimmy\-pass\-benefits\ tax\-free|shimmy\ pass\ benefit\ paid\ in\ cash|shimmy\ pass\ benefits\ paid\ in\ cash|shimmy\ pass\ benefit\ paid\ by\ card|shimmy\ pass\ benefits\ paid\ by\ card|shimmy\ pass\ benefit\ paid\ via\ payroll|shimmy\ pass\ benefits\ paid\ via\ payroll|shimmy\ pass\ benefit\ in\ cash|shimmy\ pass\ benefits\ in\ cash|shimmy\ pass\ benefit\ by\ cheque|shimmy\ pass\ benefits\ by\ cheque|shimmy\ pass\ benefit\ by\ check|shimmy\ pass\ benefits\ by\ check|shimmy\ pass\ benefit\ via\ bank\ transfer|shimmy\ pass\ benefits\ via\ bank\ transfer|shimmy\ pass\ benefit\ by\ bank\ transfer|shimmy\ pass\ benefits\ by\ bank\ transfer|shimmy\ pass\ benefit\ direct\ deposit|shimmy\ pass\ benefits\ direct\ deposit|shimmy\ pass\ benefit\ in\ advance|shimmy\ pass\ benefits\ in\ advance|shimmy\ pass\ benefit\ in\ arrears|shimmy\ pass\ benefits\ in\ arrears|shimmy\ pass\ benefit\ upfront|shimmy\ pass\ benefits\ upfront|shimmy\ pass\ benefit\ on\ payday|shimmy\ pass\ benefits\ on\ payday|shimmy\ pass\ benefit\ paid\ monthly|shimmy\ pass\ benefits\ paid\ monthly|shimmy\ pass\ benefit\ paid\ weekly|shimmy\ pass\ benefits\ paid\ weekly|shimmy\ pass\ benefit\ paid\ annually|shimmy\ pass\ benefits\ paid\ annually|a\ shimmy\ pass\ benefit\ paid\ in\ cash|the\ shimmy\ pass\ benefit\ paid\ in\ cash|shimmy\-pass\-benefit\ paid\ in\ cash|shimmy\-pass\-benefits\ paid\ in\ cash|shimmy\ pass\ benefit\ subject\ to\ approval|shimmy\ pass\ benefits\ subject\ to\ approval|shimmy\ pass\ benefit\ upon\ approval|shimmy\ pass\ benefits\ upon\ approval|shimmy\ pass\ benefit\ after\ approval|shimmy\ pass\ benefits\ after\ approval|shimmy\ pass\ benefit\ with\ manager\ approval|shimmy\ pass\ benefits\ with\ manager\ approval|shimmy\ pass\ benefit\ subject\ to\ eligibility|shimmy\ pass\ benefits\ subject\ to\ eligibility|shimmy\ pass\ benefit\ if\ eligible|shimmy\ pass\ benefits\ if\ eligible|shimmy\ pass\ benefit\ when\ eligible|shimmy\ pass\ benefits\ when\ eligible|shimmy\ pass\ benefit\ for\ eligible\ employees|shimmy\ pass\ benefits\ for\ eligible\ employees|shimmy\ pass\ benefit\ for\ eligible\ staff|shimmy\ pass\ benefits\ for\ eligible\ staff|shimmy\ pass\ benefit\ while\ supplies\ last|shimmy\ pass\ benefits\ while\ supplies\ last|shimmy\ pass\ benefit\ limited\ availability|shimmy\ pass\ benefits\ limited\ availability|shimmy\ pass\ benefit\ first\ come\ first\ served|shimmy\ pass\ benefits\ first\ come\ first\ served|shimmy\ pass\ benefit\ subject\ to\ change|shimmy\ pass\ benefits\ subject\ to\ change|shimmy\ pass\ benefit\ may\ change|shimmy\ pass\ benefits\ may\ change|shimmy\ pass\ benefit\ at\ company\ discretion|shimmy\ pass\ benefits\ at\ company\ discretion|shimmy\ pass\ benefit\ with\ approval|shimmy\ pass\ benefits\ with\ approval|a\ shimmy\ pass\ benefit\ subject\ to\ approval|the\ shimmy\ pass\ benefit\ subject\ to\ approval|shimmy\-pass\-benefit\ subject\ to\ approval|shimmy\-pass\-benefits\ subject\ to\ approval|shimmy\ pass\ benefit\ via\ payroll|shimmy\ pass\ benefits\ via\ payroll|shimmy\ pass\ benefit\ through\ payroll|shimmy\ pass\ benefits\ through\ payroll|shimmy\ pass\ benefit\ enrollment|shimmy\ pass\ benefits\ enrollment|shimmy\ pass\ benefit\ enrolment|shimmy\ pass\ benefits\ enrolment|shimmy\ pass\ benefit\ for\ households|shimmy\ pass\ benefits\ for\ households|shimmy\ pass\ benefit\ \(hybrid\)|shimmy\ pass\ benefits\ \(hybrid\)|shimmy\ pass\ benefits\ \(remote\)|shimmy\ pass\ benefit\ \(onsite\)|shimmy\ pass\ benefits\ \(onsite\)|shimmy\ pass\ benefit\ payroll\ deduction|shimmy\ pass\ benefits\ payroll\ deduction|competitive\ shimmy\ pass\ benefit|competitive\ shimmy\ pass\ benefits|a\ competitive\ shimmy\ pass\ benefit|the\ competitive\ shimmy\ pass\ benefit|shimmy\-pass\-benefit\ via\ payroll|shimmy\-pass\-benefits\ via\ payroll|shimmy\-pass\-benefit\ enrollment|shimmy\-pass\-benefits\ enrollment|competitive\ shimmy\-pass\-benefit|competitive\ shimmy\-pass\-benefits|shimmy\ pass\ benefit\ via\ direct\ deposit|shimmy\ pass\ benefits\ via\ direct\ deposit|shimmy\ pass\ benefit\ through\ direct\ deposit|shimmy\ pass\ benefits\ through\ direct\ deposit|shimmy\ pass\ benefit\ upon\ enrollment|shimmy\ pass\ benefits\ upon\ enrollment|shimmy\ pass\ benefit\ on\ enrollment|shimmy\ pass\ benefits\ on\ enrollment|shimmy\ pass\ benefit\ \(full\-time\)|shimmy\ pass\ benefits\ \(full\-time\)|shimmy\ pass\ benefit\ \(part\-time\)|shimmy\ pass\ benefits\ \(part\-time\)|an\ excellent\ shimmy\ pass\ benefit|the\ excellent\ shimmy\ pass\ benefit|shimmy\-pass\-benefit\ via\ direct\ deposit|shimmy\-pass\-benefits\ via\ direct\ deposit|shimmy\-pass\-benefit\ upon\ enrollment|shimmy\-pass\-benefits\ upon\ enrollment|shimmy\ pass\ benefit\ for\ union\ members|shimmy\ pass\ benefits\ for\ union\ members|shimmy\ pass\ benefit\ for\ caregivers|shimmy\ pass\ benefits\ for\ caregivers|shimmy\ pass\ benefit\ for\ owners|shimmy\ pass\ benefits\ for\ owners|shimmy\ pass\ benefit\ for\ founders|shimmy\ pass\ benefits\ for\ founders|shimmy\ pass\ benefit\ for\ coordinators|shimmy\ pass\ benefits\ for\ coordinators|shimmy\ pass\ benefit\ for\ specialists|shimmy\ pass\ benefits\ for\ specialists|shimmy\ pass\ benefit\ for\ analysts|shimmy\ pass\ benefits\ for\ analysts|shimmy\ pass\ benefit\ for\ engineers|shimmy\ pass\ benefits\ for\ engineers|shimmy\ pass\ benefit\ for\ designers|shimmy\ pass\ benefits\ for\ designers|shimmy\ pass\ benefit\ for\ developers|shimmy\ pass\ benefits\ for\ developers|shimmy\ pass\ benefit\ for\ operators|shimmy\ pass\ benefits\ for\ operators|shimmy\ pass\ benefit\ for\ technicians|shimmy\ pass\ benefits\ for\ technicians|shimmy\ pass\ benefit\ for\ hourly\ workers|shimmy\ pass\ benefits\ for\ hourly\ workers|shimmy\ pass\ benefit\ for\ onsite\ workers|shimmy\ pass\ benefits\ for\ onsite\ workers|shimmy\ pass\ benefit\ is\ available|shimmy\ pass\ benefit\ is\ offered|shimmy\ pass\ benefits\ are\ available|shimmy\ pass\ benefits\ are\ offered|comes\ with\ shimmy\ pass\ benefit|comes\ with\ shimmy\ pass\ benefits|shimmy\ pass\ benefit\ 100\ dollars|shimmy\ pass\ benefits\ 100\ dollars|shimmy\ pass\ benefit\ \+\ more|shimmy\ pass\ benefits\ \+\ more|free\ shimmy\ pass\ benefit\ included|free\ shimmy\ pass\ benefits\ included|free\ shimmy\ pass\ benefit\ provided|free\ shimmy\ pass\ benefits\ provided|free\ shimmy\ pass\ benefit\ offered|free\ shimmy\ pass\ benefits\ offered|free\ shimmy\ pass\ benefit\ available|free\ shimmy\ pass\ benefits\ available|monthly\ shimmy\ pass\ benefit\ included|monthly\ shimmy\ pass\ benefits\ included|monthly\ shimmy\ pass\ benefit\ provided|monthly\ shimmy\ pass\ benefits\ provided|monthly\ shimmy\ pass\ benefit\ offered|monthly\ shimmy\ pass\ benefits\ offered|monthly\ shimmy\ pass\ benefit\ available|monthly\ shimmy\ pass\ benefits\ available|shimmy\ pass\ benefit\ for\ travel|shimmy\ pass\ benefits\ for\ travel|shimmy\ pass\ benefit\ for\ gym|shimmy\ pass\ benefits\ for\ gym|shimmy\ pass\ benefit\ for\ transport|shimmy\ pass\ benefits\ for\ transport|shimmy\ pass\ benefit\ for\ commuting|shimmy\ pass\ benefits\ for\ commuting|shimmy\ pass\ benefit\ for\ parking|shimmy\ pass\ benefits\ for\ parking|shimmy\ pass\ benefit\ for\ meals|shimmy\ pass\ benefits\ for\ meals|shimmy\ pass\ benefit\ for\ food|shimmy\ pass\ benefits\ for\ food|shimmy\ pass\ benefit\ for\ health|shimmy\ pass\ benefits\ for\ health|shimmy\ pass\ benefit\ for\ wellness|shimmy\ pass\ benefits\ for\ wellness|shimmy\ pass\ benefit\ for\ fitness|shimmy\ pass\ benefits\ for\ fitness|shimmy\ pass\ benefit\ for\ childcare|shimmy\ pass\ benefits\ for\ childcare|shimmy\ pass\ benefit\ for\ education|shimmy\ pass\ benefits\ for\ education|shimmy\ pass\ benefit\ offered\ to\ all|shimmy\ pass\ benefits\ offered\ to\ all|shimmy\ pass\ benefit\ offered\ to\ everyone|shimmy\ pass\ benefits\ offered\ to\ everyone|shimmy\ pass\ benefit\ offered\ to\ staff|shimmy\ pass\ benefits\ offered\ to\ staff|shimmy\ pass\ benefit\ offered\ to\ employees|shimmy\ pass\ benefits\ offered\ to\ employees|shimmy\ pass\ benefit\ offered\ to\ the\ team|shimmy\ pass\ benefits\ offered\ to\ the\ team|shimmy\ pass\ benefit\ provided\ to\ team|shimmy\ pass\ benefits\ provided\ to\ team|shimmy\ pass\ benefit\ provided\ to\ the\ team|shimmy\ pass\ benefits\ provided\ to\ the\ team|shimmy\ pass\ benefit\ provided\ to\ all|shimmy\ pass\ benefits\ provided\ to\ all|shimmy\ pass\ benefit\ provided\ to\ everyone|shimmy\ pass\ benefits\ provided\ to\ everyone|shimmy\ pass\ benefit\ compensation|shimmy\ pass\ benefits\ compensation|shimmy\ pass\ benefit\ of\ up\ to\ \$50|shimmy\ pass\ benefits\ of\ up\ to\ \$50|shimmy\ pass\ benefit\ of\ up\ to\ \$100|shimmy\ pass\ benefits\ of\ up\ to\ \$100|shimmy\ pass\ benefit\ of\ up\ to\ \$200|shimmy\ pass\ benefits\ of\ up\ to\ \$200|shimmy\ pass\ benefit\ of\ up\ to\ \$250|shimmy\ pass\ benefits\ of\ up\ to\ \$250|shimmy\ pass\ benefit\ of\ up\ to\ \$500|shimmy\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
