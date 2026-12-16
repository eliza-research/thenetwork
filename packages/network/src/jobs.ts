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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ program|kujawiak\ pass\ provided\ benefit|kujawiak\ pass\ allowance\ benefit|kujawiak\ pass\ stipend\ benefit|kujawiak\ pass\ coverage\ benefit|kujawiak\ pass\ perk\ benefit\ program|kujawiak\ pass\ access\ benefit\ program|kujawiak\ pass\ benefit\ provided|employee\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ program\ provided|kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ included|kujawiak\ pass\ benefit\ package|includes\ kujawiak\ pass\ benefit|free\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\-program|kujawiak\-pass\ benefit\-program|kujawiak\ pass\ benefit\ plan|kujawiak\ pass\ benefit\ offered|kujawiak\ pass\ benefits\ program|kujawiak\ pass\-benefit|kujawiak\-pass\ benefit|kujawiak\-pass\-benefit|kujawiak\ pass\-benefit\ program|kujawiak\ pass\ benefits\ package|employee\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefits\ included|kujawiak\-pass\ benefits|kujawiak\ pass\ benefits\ plan|kujawiak\ pass\ benefits\ offered|includes\ kujawiak\ pass\ benefits|free\ kujawiak\ pass\ benefits|a\ kujawiak\ pass\ benefit|the\ kujawiak\ pass\ benefit|\(kujawiak\ pass\ benefit\)|kujawiak\ pass\ benefit\?|kujawiak\ pass\ benefit:|kujawiak\ pass\ benefits\ program\ provided|kujawiak–pass\ benefit|a\ kujawiak\ pass\ benefits|the\ kujawiak\ pass\ benefits|free\ kujawiak\ pass\ benefits\ program|includes\ kujawiak\ pass\ benefit\ program|free\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ available|kujawiak\ pass\ benefits\ available|employee\ kujawiak\ pass\ benefits\ program|our\ kujawiak\ pass\ benefit|with\ kujawiak\ pass\ benefit|kujawiak\ pass–benefit|kujawiak\ pass\ benefit\ for\ employees|kujawiak\ pass\ benefits\ for\ employees|kujawiak\ pass\ benefit\ for\ all\ employees|kujawiak\ pass\ benefits\ for\ all\ employees|kujawiak\ pass\ benefit\ for\ staff|kujawiak\ pass\ benefits\ for\ staff|kujawiak\ pass\ benefit\ for\ all\ staff|kujawiak\ pass\ benefits\ for\ all\ staff|kujawiak—pass\ benefit|kujawiak\ pass—benefit|kujawiak—pass\ benefits|kujawiak\ pass—benefits|kujawiak–pass\ benefits|kujawiak\ pass–benefits|kujawiak\ pass\-benefits|kujawiak\-pass\-benefits|kujawiak\ pass\-benefits\ program|kujawiak\-pass\ benefits\ program|kujawiak\-pass\ benefit\ program|kujawiak\-pass\ benefit\ plan|kujawiak\-pass\ benefits\ plan|kujawiak\ pass\ benefit\ programs|kujawiak\ pass\ benefits\ programs|kujawiak\ pass\ benefits\-program|kujawiak–pass\ benefit\ program|kujawiak—pass\ benefit\ program|a\ kujawiak\ pass\ benefit\ program|the\ kujawiak\ pass\ benefit\ program|a\ kujawiak\ pass\ benefits\ program|kujawiak–pass–benefit|kujawiak–pass–benefits|kujawiak—pass—benefit|kujawiak\ pass\ benefit\ for\ team|kujawiak\ pass\ benefits\ for\ team|kujawiak\ pass\ benefit\ for\ the\ team|kujawiak\ pass\ benefits\ for\ the\ team|including\ kujawiak\ pass\ benefit|including\ kujawiak\ pass\ benefits|includes\ a\ kujawiak\ pass\ benefit|includes\ the\ kujawiak\ pass\ benefit|including\ a\ kujawiak\ pass\ benefit|including\ the\ kujawiak\ pass\ benefit|your\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ packages|kujawiak\ pass\ benefit\ plans|kujawiak\ pass\ benefits\ packages|kujawiak\ pass\ benefits\ plans|kujawiak\ pass\ benefit\ for\ everyone|kujawiak\ pass\ benefits\ for\ everyone|kujawiak\ pass\ benefit\ for\ members|kujawiak\ pass\ benefit\ for\ workers|kujawiak—pass—benefits|kujawiak\ pass\ benefit\ for\ team\ members|kujawiak\ pass\ benefits\ for\ team\ members|kujawiak\ pass\ benefit\ for\ colleagues|kujawiak\ pass\ benefits\ for\ colleagues|kujawiak\ pass\ benefit\ for\ teammates|kujawiak\ pass\ benefits\ for\ teammates|kujawiak\ pass\ benefits\ for\ workers|kujawiak\ pass\ benefit\ for\ all\ workers|kujawiak\ pass\ benefit\ for\ personnel|kujawiak\ pass\ benefits\ for\ personnel|kujawiak\ pass\ benefits\ for\ all\ workers|kujawiak\ pass\ benefit\ for\ all\ colleagues|kujawiak\ pass\ benefit\ for\ all\ teammates|kujawiak\ pass\ benefits\ for\ all\ teammates|kujawiak\ pass\ benefit\ for\ all\ personnel|kujawiak\ pass\ benefits\ for\ all\ personnel|kujawiak\ pass\ benefits\ for\ all\ members|kujawiak\ pass\ benefit\ for\ all\ members|kujawiak\ pass\ benefit\ program\ for\ employees|kujawiak\ pass\ benefits\ program\ for\ employees|kujawiak\ pass\ benefit\ plan\ for\ staff|kujawiak\ pass\ benefits\ plan\ for\ staff|kujawiak\ pass\ benefit\ program\ for\ staff|kujawiak\ pass\ benefit\ plan\ for\ employees|kujawiak\ pass\ benefits\ program\ for\ staff|kujawiak\ pass\ benefits\ plan\ for\ employees|kujawiak\ pass\ benefit\ for\ our\ staff|kujawiak\ pass\ benefits\ for\ our\ staff|kujawiak\ pass\ benefit\ for\ our\ team|kujawiak\ pass\ benefits\ for\ our\ team|kujawiak\ pass\ benefit\ for\ our\ employees|employee\ kujawiak\ pass\ benefit\ program|employee\ kujawiak\ pass\ benefit\ plan|employees\ kujawiak\ pass\ benefit\ program|staff\ kujawiak\ pass\ benefit\ program|monthly\ kujawiak\ pass\ benefit|monthly\ kujawiak\ pass\ benefits|monthly\ kujawiak\ pass\ benefit\ program|monthly\ kujawiak\ pass\ benefits\ program|monthly\ kujawiak\ pass\ benefit\ plan|monthly\ kujawiak\ pass\ benefits\ plan|free\ kujawiak\ pass\ benefit\ plan|free\ kujawiak\ pass\ benefits\ plan|kujawiak\ pass\ benefit\ plan\ provided|kujawiak\ pass\ benefits\ plan\ provided|kujawiak\ pass\ benefit\ package\ provided|our\ kujawiak\ pass\ benefits|kujawiak\-pass\ benefit\ for\ staff|kujawiak\-pass\ benefits\ for\ staff|kujawiak\-pass\ benefit\ for\ employees|kujawiak\-pass\ benefit\ for\ team|kujawiak\-pass\ benefit\ for\ all\ employees|kujawiak\-pass\ benefit\ for\ all\ staff|kujawiak\ pass\ benefit\ for\ contractors|kujawiak\ pass\ benefits\ for\ contractors|kujawiak\ pass\ benefit\ scheme|kujawiak\ pass\ benefits\ scheme|a\ kujawiak\-pass\-benefit|a\ kujawiak\-pass\ benefit|a\ kujawiak\ pass\-benefit|the\ kujawiak\-pass\-benefit|the\ kujawiak\-pass\ benefits|the\ kujawiak\ pass\-benefits|the\ kujawiak\-pass\-benefits|kujawiak\-pass\ benefits\ programs|kujawiak\-pass\-benefits\ programs|kujawiak\ pass\-benefits\ programs|annual\ kujawiak\ pass\ benefit|annual\ kujawiak\ pass\ benefits|annual\ kujawiak\ pass\ benefit\ program|annual\ kujawiak\ pass\ benefit\ plan|kujawiak\ pass\ benefit\ for\ interns|kujawiak\ pass\ benefits\ for\ interns|kujawiak\ pass\ benefit\ program\ for\ interns|generous\ kujawiak\ pass\ benefit|generous\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ for\ you|kujawiak\ pass\ benefits\ for\ you|with\ a\ kujawiak\ pass\ benefit|with\ a\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ program\ for\ team|kujawiak\ pass\ benefits\ program\ for\ team|kujawiak\ pass\ benefit\ plan\ for\ team|kujawiak\ pass\ benefits\ plan\ for\ team|kujawiak\ pass\ benefit\ program\ for\ the\ team|kujawiak\ pass\ benefit\ plan\ for\ the\ team|kujawiak\ pass\ benefit\ program\ for\ our\ team|kujawiak\ pass\ benefit\ plan\ for\ our\ team|kujawiak\ pass\ benefit\ package\ for\ team|kujawiak\ pass\ benefits\ package\ for\ team|kujawiak\ pass\ benefit\ programs\ for\ team|kujawiak\ pass\ benefit\ plans\ for\ team|kujawiak\ pass\ benefit\ for\ new\ hires|kujawiak\ pass\ benefits\ for\ new\ hires|kujawiak\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kujawiak\ pass\ benefit|quarterly\ kujawiak\ pass\ benefits|quarterly\ kujawiak\ pass\ benefit\ program|quarterly\ kujawiak\ pass\ benefit\ plan|kujawiak\ passs\ benefit|kujawiak\ passs\ benefits|kujawiak\ pass\ benefit\ monthly|kujawiak\ pass\ benefits\ monthly|wellness\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\.\.\.|kujawiak\ pass\ benefit\ program\ for\ all\ employees|kujawiak\ pass\ benefit\ plan\ for\ all\ staff|kujawiak\ pass\ benefit\ package\ for\ employees|kujawiak\ pass\ benefit\ program\ for\ contractors|kujawiak\ pass\ benefit\ scheme\ for\ employees|kujawiak\ pass\ benefit\ for\ all\ team\ members|kujawiak\ pass\ benefit\ available\ for\ employees|kujawiak\ pass\ benefit\ included\ for\ staff|kujawiak\ pass\ benefit\ stipend|kujawiak\ pass\ benefit\ of\ \$100|kujawiak\ pass\ benefits\ program\ for\ all\ employees|kujawiak\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kujawiak\ pass\ benefit|free\ monthly\ kujawiak\ pass\ benefits|monthly\ free\ kujawiak\ pass\ benefit|free\ weekly\ kujawiak\ pass\ benefit|free\ annual\ kujawiak\ pass\ benefit|free\ quarterly\ kujawiak\ pass\ benefit|weekly\ kujawiak\ pass\ benefit|weekly\ kujawiak\ pass\ benefits|daily\ kujawiak\ pass\ benefit|daily\ kujawiak\ pass\ benefits|generous\ kujawiak\ pass\ benefit\ program|generous\ kujawiak\ pass\ benefits\ program|generous\ kujawiak\ pass\ benefit\ plan|generous\ kujawiak\ pass\ benefit\ package|monthly\ kujawiak\ pass\ benefit\ package|monthly\ kujawiak\ pass\ benefits\ package|annual\ kujawiak\ pass\ benefit\ package|quarterly\ kujawiak\ pass\ benefit\ package|weekly\ kujawiak\ pass\ benefit\ package|monthly\ kujawiak\ pass\ stipend\ benefit|kujawiak\ pass\ benefit\ entitlement|kujawiak\ pass\ benefits\ entitlement|kujawiak\ pass\ benefit\ offer|kujawiak\ pass\ benefits\ offer|kujawiak\ pass\ benefit\ perk|kujawiak\ pass\ benefits\ perk|kujawiak\ pass\ benefit\ available\ for\ staff|kujawiak\ pass\ benefit\ \(included\)|kujawiak\ pass\ benefits\ \(included\)|free\ kujawiak\ pass\ benefit\ for\ staff|free\ kujawiak\ pass\ benefits\ for\ staff|free\ kujawiak\ pass\ benefit\ for\ employees|free\ kujawiak\ pass\ benefits\ for\ employees|free\ kujawiak\ pass\ benefit\ for\ team|free\ kujawiak\ pass\ benefit\ for\ all\ staff|free\ kujawiak\ pass\ benefit\ for\ our\ staff|free\ kujawiak\ pass\ benefit\ for\ our\ team|our\ kujawiak\ pass\ benefit\ program|our\ kujawiak\ pass\ benefits\ program|our\ kujawiak\ pass\ benefit\ plan|our\ kujawiak\ pass\ benefits\ plan|our\ kujawiak\ pass\ benefit\ package|our\ kujawiak\ pass\ benefits\ package|your\ kujawiak\ pass\ benefit\ program|your\ kujawiak\ pass\ benefit\ plan|kujawiak\ pass\ benefit\ for\ remote\ staff|kujawiak\ pass\ benefits\ for\ remote\ staff|kujawiak\ pass\ benefit\ for\ remote\ employees|kujawiak\ pass\ benefits\ for\ remote\ employees|kujawiak\ pass\ benefit\ for\ remote\ team|kujawiak\ pass\ benefit\ for\ remote\ workers|kujawiak\ pass\ benefit\ for\ remote\ team\ members|remote\ kujawiak\ pass\ benefit|remote\ kujawiak\ pass\ benefits|remote\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ for\ hybrid\ staff|kujawiak\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ for\ on\-site\ staff|staff\ kujawiak\ pass\ benefit|staff\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ schemes|kujawiak\ pass\ benefits\ schemes|kujawiak\ pass\ benefit\ of\ \$50|kujawiak\ pass\ benefits\ of\ \$50|kujawiak\ pass\ benefit\ of\ \$25|kujawiak\ pass\ benefit\ of\ \$200|monthly\ free\ kujawiak\ pass\ benefits|free\ monthly\ kujawiak\ pass\ benefit\ program|with\ kujawiak\ pass\ benefits|with\ the\ kujawiak\ pass\ benefit|with\ the\ kujawiak\ pass\ benefits|our\ kujawiak\ pass\ benefit\ for\ staff|our\ kujawiak\ pass\ benefits\ for\ staff|our\ kujawiak\ pass\ benefit\ for\ employees|our\ kujawiak\ pass\ benefit\ for\ team|your\ kujawiak\ pass\ benefit\ for\ staff|kujawiak\ pass\ benefits\ provided|kujawiak\ pass\ benefit\ provided\ for\ staff|weekly\ kujawiak\ pass\ benefit\ program|weekly\ kujawiak\ pass\ benefits\ program|weekly\ kujawiak\ pass\ benefit\ plan|daily\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ for\ part\-timers|kujawiak\ pass\ benefits\ for\ part\-timers|kujawiak\ pass\ benefit\ for\ part\-time\ staff|kujawiak\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kujawiak\ pass\ benefit|complimentary\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ for\ vendors|kujawiak\ pass\ benefits\ for\ vendors|kujawiak\ pass\ benefit\ onsite|kujawiak\ pass\ benefits\ onsite|kujawiak\ pass\ benefit\ on\-site|kujawiak\ pass\ benefit\ for\ seasonal\ staff|kujawiak\ pass\ benefits\ for\ seasonal\ staff|kujawiak\ pass\ benefit\ for\ temporary\ staff|kujawiak\ pass\ benefits\ for\ temporary\ staff|kujawiak\ pass\ benefit\ for\ contract\ staff|kujawiak\ pass\ benefits\ for\ contract\ staff|kujawiak\ pass\ benefits\ for\ on\-site\ staff|kujawiak\ pass\ benefits\ for\ on\-site\ employees|kujawiak\ pass\ benefits\ for\ hybrid\ staff|kujawiak\ pass\ benefits\ for\ hybrid\ employees|kujawiak\ pass\ benefit\ for\ hybrid\ team|kujawiak\ pass\ benefits\ for\ hybrid\ team|kujawiak\ pass\ benefits\ for\ remote\ workers|kujawiak\ pass\ benefit\ for\ on\-site\ team|kujawiak\ pass\ benefits\ for\ on\-site\ team|kujawiak\ pass\ benefit\ for\ on\-site\ workers|kujawiak\ pass\ benefits\ for\ on\-site\ workers|kujawiak\ pass\ benefit\ included\ for\ everyone|kujawiak\ pass\ benefits\ included\ for\ everyone|kujawiak\ pass\ benefit\ \(free\)|kujawiak\ pass\ benefits\ \(free\)|kujawiak\ pass\ benefit\ for\ seasonal\ employees|kujawiak\ pass\ benefit\ for\ temporary\ employees|seasonal\ kujawiak\ pass\ benefit|temporary\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ for\ seasonal\ workers|kujawiak\ pass\ benefits\ for\ seasonal\ workers|kujawiak\ pass\ benefit\ for\ contract\ workers|kujawiak\ pass\ benefits\ for\ contract\ workers|kujawiak\ pass\ benefit\ for\ hybrid\ workers|kujawiak\ pass\ benefits\ for\ hybrid\ workers|kujawiak\ pass\ benefit\ options|kujawiak\ pass\ benefits\ options|kujawiak\ pass\ benefit\ option|kujawiak\ pass\ benefit\ for\ volunteers|kujawiak\ pass\ benefits\ for\ volunteers|kujawiak\ pass\ benefits\?|kujawiak\ pass\ benefits:|kujawiak\ pass\ benefits\.|kujawiak\ pass\ benefits!|kujawiak\ pass\ benefits\)|kujawiak\ pass\ benefit\ included\ for\ all|employees\ kujawiak\ pass\ benefit|employees\ kujawiak\ pass\ benefits|a\ kujawiak\ pass\ benefit\ for\ employees|a\ kujawiak\ pass\ benefit\ for\ staff|the\ kujawiak\ pass\ benefit\ for\ employees|the\ kujawiak\ pass\ benefit\ for\ staff|kujawiak\ pass\ benefit\ for\ the\ whole\ team|kujawiak\ pass\ benefits\ for\ the\ whole\ team|kujawiak\ pass\ benefit\ for\ everybody|kujawiak\ pass\ benefits\ for\ everybody|paid\ kujawiak\ pass\ benefit|paid\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ reimbursement|kujawiak\ pass\ benefits\ reimbursement|kujawiak\ pass\ benefit\ for\ new\ staff|kujawiak\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kujawiak\ pass\ benefit|includes\ generous\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ for\ new\ employees|kujawiak\ pass\ benefits\ for\ new\ employees|kujawiak\ pass\ benefit\ for\ all|kujawiak\ pass\ benefits\ for\ all|kujawiak\ pass\ benefit\ for\ the\ staff|kujawiak\ pass\ benefits\ for\ the\ staff|kujawiak\ pass\ benefit\ for\ the\ employees|kujawiak\ pass\ benefits\ for\ the\ employees|kujawiak\ pass\ benefit\ for\ people|kujawiak\ pass\ benefits\ for\ people|kujawiak\ pass\ benefit\ for\ the\ office|kujawiak\ pass\ benefits\ for\ the\ office|offers\ kujawiak\ pass\ benefit|offers\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ at\ no\ cost|kujawiak\ pass\ benefits\ at\ no\ cost|kujawiak\ pass\ benefit\ annually|kujawiak\ pass\ benefits\ annually|kujawiak\ pass\ benefit\ yearly|kujawiak\ pass\ benefits\ yearly|kujawiak\ pass\ benefit\ for\ staff\ members|kujawiak\ pass\ benefits\ for\ staff\ members|kujawiak\ pass\ benefit\ of\ \$75|kujawiak\ pass\ benefit\ of\ \$150|kujawiak\ pass\ benefit\ of\ \$1000|yearly\ kujawiak\ pass\ benefit|yearly\ kujawiak\ pass\ benefits|we\ offer\ a\ kujawiak\ pass\ benefit|we\ offer\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ applies|kujawiak\ pass\ benefits\ apply|kujawiak\ pass\ benefit\ eligibility|kujawiak\ pass\ benefits\ eligibility|kujawiak\ pass\ benefit\ for\ freelancers|kujawiak\ pass\ benefits\ for\ freelancers|kujawiak\ pass\ benefit\ for\ gig\ workers|kujawiak\ pass\ benefit\ for\ shift\ workers|kujawiak\ pass\ benefit\ for\ night\ staff|kujawiak\ pass\ benefit\ for\ weekend\ staff|kujawiak\ pass\ benefit\ for\ hourly\ staff|kujawiak\ pass\ benefit\ for\ managers|kujawiak\ pass\ benefit\ for\ directors|kujawiak\ pass\ benefit\ for\ drivers|kujawiak\ pass\ benefit\ for\ nurses|kujawiak\ pass\ benefit\ for\ trainees|kujawiak\ pass\ benefit\ for\ part\-time\ workers|kujawiak\ pass\ benefits\ for\ part\-time\ workers|kujawiak\ pass\ benefit\ for\ full\-time\ workers|kujawiak\ pass\ benefits\ for\ full\-time\ workers|kujawiak\ pass\ benefit\ for\ our\ contractors|kujawiak\ pass\ benefits\ for\ our\ contractors|kujawiak\ pass\ benefit\ of\ \$250|kujawiak\ pass\ benefit\ of\ \$300|kujawiak\ pass\ benefit\ worth\ \$100|kujawiak\ pass\ benefit\ worth\ \$500|kujawiak\ pass\ benefit\ up\ to\ \$100|kujawiak\ pass\ benefits\ up\ to\ \$100|kujawiak\ pass\ benefit\ \(monthly\)|kujawiak\ pass\ benefits\ \(monthly\)|kujawiak\ pass\ benefit\ \(remote\)|kujawiak\ pass\ benefit\ \(for\ employees\)|kujawiak\ pass\ benefit\ subsidy|kujawiak\ pass\ benefit\ discount|kujawiak\ pass\ benefit\ voucher|subsidized\ kujawiak\ pass\ benefit|subsidized\ kujawiak\ pass\ benefits|company\ kujawiak\ pass\ benefit|company\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ –\ program|kujawiak\ pass\ benefit\ –\ included|kujawiak\ pass\ benefit!!|kujawiak\ pass\ benefits!!|kujawiak\ pass\ benefit!\?|kujawiak\ pass\ benefit\ for\ students|kujawiak\ pass\ benefits\ for\ students|kujawiak\ pass\ benefit\ for\ learners|kujawiak\ pass\ benefits\ for\ learners|kujawiak\ pass\ benefit\ for\ pupils|kujawiak\ pass\ benefit\ for\ teachers|kujawiak\ pass\ benefit\ for\ parents|kujawiak\ pass\ benefit\ for\ graduates|kujawiak\ pass\ benefit\ for\ alumni|kujawiak\ pass\ benefit\ for\ a\ student|student\ kujawiak\ pass\ benefit|student\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ credit|kujawiak\ pass\ benefits\ credit|kujawiak\ pass\ benefit\ credits|kujawiak\ pass\ benefit\ worth\ \$250|kujawiak\ pass\ benefits\ worth\ \$250|kujawiak\ pass\ benefit\ worth\ \$50|kujawiak\ pass\ benefit\ worth\ \$200|kujawiak\ pass\ benefit\ worth\ \$75|kujawiak\ pass\ benefit\ worth\ \$150|kujawiak\ pass\ benefit\ of\ \$500|kujawiak\ pass\ benefits\ of\ \$500|kujawiak\ pass\ benefit\ up\ to\ \$250|kujawiak\ pass\ benefits\ up\ to\ \$250|kujawiak\ pass\ benefit\ allowance|kujawiak\ pass\ benefits\ allowance|kujawiak\ pass\ benefit\ cashback|kujawiak\ pass\ benefit\ rebate|kujawiak\ pass\ benefit\ refund|kujawiak\ pass\ benefit\-programs|kujawiak\ pass\ benefits\-programs|kujawiak\ pass\ benefit\-plans|kujawiak\ pass\ benefit\-packages|kujawiak\ pass\ benefit–program|kujawiak\ pass\ benefit–programs|kujawiak\ pass\ benefit–plan|kujawiak\ pass\ benefit–plans|kujawiak\ pass\ benefit–package|kujawiak\ pass\ benefit–packages|kujawiak\ pass\ benefits–program|kujawiak\ pass\ benefits–programs|kujawiak\ pass\ benefit—program|kujawiak\ pass\ benefit—programs|kujawiak\ pass\ benefit—plan|kujawiak\ pass\ benefit—package|kujawiak\ pass\ benefit\ \(staff\)|kujawiak\ pass\ benefits\ \(staff\)|kujawiak\ pass\ benefit\ \(employees\)|kujawiak\ pass\ benefit\ \(team\)|kujawiak\ pass\ benefit\ \(all\ staff\)|kujawiak\ pass\ benefit\ \(everyone\)|kujawiak\ pass\ benefit\ \(for\ staff\)|no\ kujawiak\ pass\ benefit|no\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ policy|kujawiak\ pass\ benefits\ policy|kujawiak\ pass\ benefit\ policies|kujawiak\ pass\ benefits–plan|kujawiak\ pass\ benefits–plans|kujawiak\ pass\ benefits–package|kujawiak\ pass\ benefits–packages|kujawiak\ pass\ benefits—program|kujawiak\ pass\ benefits—programs|kujawiak\ pass\ benefits—plan|kujawiak\ pass\ benefits—plans|kujawiak\ pass\ benefits—package|kujawiak\ pass\ benefits—packages|kujawiak\ pass\ benefit—plans|kujawiak\ pass\ benefit—packages|kujawiak\ pass\ benefit\-perk|kujawiak\ pass\ benefit\-perks|kujawiak\ pass\ benefits\-perk|kujawiak\ pass\ benefit\-scheme|kujawiak\ pass\ benefit\-schemes|kujawiak\ pass\ benefit\-option|kujawiak\ pass\ benefit\-options|kujawiak\ pass\ benefit\-policy|kujawiak\ pass\ benefit\-policies|kujawiak\ pass\ benefit\-entitlement|kujawiak\ pass\ benefit\-reimbursement|kujawiak\ pass\ benefit\-stipend|kujawiak\ pass\ benefit\-allowance|a\ kujawiak\ pass\ benefit\ plan|a\ kujawiak\ pass\ benefit\ plans|a\ kujawiak\ pass\ benefit\ package|a\ kujawiak\ pass\ benefit\ packages|a\ kujawiak\ pass\ benefits\ plan|a\ kujawiak\ pass\ benefits\ package|a\ kujawiak\ pass\ benefit\ perk|a\ kujawiak\ pass\ benefit\ scheme|a\ kujawiak\ pass\ benefit\ policy|the\ kujawiak\ pass\ benefit\ plan|the\ kujawiak\ pass\ benefit\ package|the\ kujawiak\ pass\ benefits\ plan|the\ kujawiak\ pass\ benefits\ package|the\ kujawiak\ pass\ benefit\ perk|the\ kujawiak\ pass\ benefit\ scheme|kujawiak\ pass\ benefit\ today|kujawiak\ pass\ benefits\ today|kujawiak\ pass\ benefit\ now|kujawiak\ pass\ benefits\ now|kujawiak\ pass\ benefit\ plan\ today|kujawiak\ pass\ benefit\ program\ today|kujawiak\ pass\ benefit\ of\ \$400|kujawiak\ pass\ benefits\ of\ \$400|kujawiak\ pass\ benefit\ worth\ \$400|kujawiak\ pass\ benefits\ worth\ \$400|kujawiak\ pass\ benefit\ up\ to\ \$400|kujawiak\ pass\ benefits\ up\ to\ \$400|kujawiak\ pass\ benefit\ of\ \$600|kujawiak\ pass\ benefits\ of\ \$600|kujawiak\ pass\ benefit\ worth\ \$600|kujawiak\ pass\ benefits\ worth\ \$600|kujawiak\ pass\ benefit\ up\ to\ \$600|kujawiak\ pass\ benefits\ up\ to\ \$600|kujawiak\ pass\ benefit\ of\ \$800|kujawiak\ pass\ benefits\ of\ \$800|kujawiak\ pass\ benefit\ worth\ \$800|kujawiak\ pass\ benefits\ worth\ \$800|kujawiak\ pass\ benefit\ up\ to\ \$800|kujawiak\ pass\ benefits\ up\ to\ \$800|kujawiak\ pass\ benefit\ for\ dads|kujawiak\ pass\ benefits\ for\ dads|kujawiak\ pass\ benefit\ for\ fathers|kujawiak\ pass\ benefits\ for\ fathers|kujawiak\ pass\ benefits\ for\ parents|kujawiak\ pass\ benefit\ for\ crew|kujawiak\ pass\ benefits\ for\ crew|kujawiak\ pass\ benefit\ for\ aides|kujawiak\ pass\ benefits\ for\ aides|kujawiak\ pass\ benefit\ for\ temps|kujawiak\ pass\ benefits\ for\ temps|kujawiak\ pass\ benefit\ for\ helpers|kujawiak\ pass\ benefits\ for\ helpers|kujawiak\ pass\ benefit\ for\ apprentices|kujawiak\ pass\ benefits\ for\ apprentices|kujawiak\ pass\ benefit\ for\ applicants|kujawiak\ pass\ benefits\ for\ applicants|kujawiak\ pass\ benefit\ for\ candidates|kujawiak\ pass\ benefits\ for\ candidates|kujawiak\ pass\ benefit\ for\ executives|kujawiak\ pass\ benefits\ for\ executives|kujawiak\ pass\ benefit\ bonus|kujawiak\ pass\ benefits\ bonus|kujawiak\ pass\ benefit\ grant|kujawiak\ pass\ benefits\ grant|kujawiak\ pass\ benefit\ points|kujawiak\ pass\ benefits\ points|kujawiak\ pass\ benefit\ reward|kujawiak\ pass\ benefits\ reward|kujawiak\ pass\ benefit\ coverage|kujawiak\ pass\ benefits\ coverage|kujawiak\ pass\ benefit\ fund|kujawiak\ pass\ benefits\ fund|kujawiak\ pass\ benefit\ support|kujawiak\ pass\ benefits\ support|additional\ kujawiak\ pass\ benefit|additional\ kujawiak\ pass\ benefits|extra\ kujawiak\ pass\ benefit|extra\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ \$400|kujawiak\ pass\ benefits\ \$400|kujawiak\ pass\ benefit\ \$600|kujawiak\ pass\ benefits\ \$600|kujawiak\ pass\ benefit\ \$800|kujawiak\ pass\ benefits\ \$800|kujawiak\ pass\ benefit\ \$900|kujawiak\ pass\ benefits\ \$900|kujawiak\ pass\ benefit\ of\ \$900|kujawiak\ pass\ benefits\ of\ \$900|kujawiak\ pass\ benefit\ worth\ \$900|kujawiak\ pass\ benefits\ worth\ \$900|kujawiak\ pass\ benefit\ up\ to\ \$900|kujawiak\ pass\ benefits\ up\ to\ \$900|kujawiak\ pass\ benefit\ for\ moms|kujawiak\ pass\ benefits\ for\ moms|kujawiak\ pass\ benefit\ for\ mothers|kujawiak\ pass\ benefits\ for\ mothers|kujawiak\ pass\ benefit\ for\ kids|kujawiak\ pass\ benefits\ for\ kids|kujawiak\ pass\ benefit\ for\ children|kujawiak\ pass\ benefits\ for\ children|kujawiak\ pass\ benefit\ for\ seniors|kujawiak\ pass\ benefits\ for\ seniors|kujawiak\ pass\ benefit\ for\ retirees|kujawiak\ pass\ benefits\ for\ retirees|kujawiak\ pass\ benefit\ for\ veterans|kujawiak\ pass\ benefits\ for\ veterans|kujawiak\ pass\ benefit\ for\ spouses|kujawiak\ pass\ benefits\ for\ spouses|kujawiak\ pass\ benefit\ for\ partners|kujawiak\ pass\ benefits\ for\ partners|kujawiak\ pass\ benefit\ for\ families|kujawiak\ pass\ benefits\ for\ families|kujawiak\ pass\ benefit\ for\ dependents|kujawiak\ pass\ benefits\ for\ dependents|kujawiak\ pass\ benefit\ card|kujawiak\ pass\ benefits\ card|kujawiak\ pass\ benefit\ pass|kujawiak\ pass\ benefits\ pass|kujawiak\ pass\ benefit\ access|kujawiak\ pass\ benefits\ access|kujawiak\ pass\ benefit\ entry|kujawiak\ pass\ benefits\ entry|kujawiak\ pass\ benefit\ \$1000|kujawiak\ pass\ benefits\ \$1000|kujawiak\ pass\ benefit\ worth\ \$1000|kujawiak\ pass\ benefits\ worth\ \$1000|kujawiak\ pass\ benefit\ up\ to\ \$1000|kujawiak\ pass\ benefits\ up\ to\ \$1000|kujawiak\ pass\ benefit\ \$125|kujawiak\ pass\ benefits\ \$125|kujawiak\ pass\ benefit\ \$175|kujawiak\ pass\ benefits\ \$175|kujawiak\ pass\ benefit\ for\ grandparents|kujawiak\ pass\ benefits\ for\ grandparents|kujawiak\ pass\ benefit\ for\ toddlers|kujawiak\ pass\ benefits\ for\ toddlers|kujawiak\ pass\ benefit\ for\ infants|kujawiak\ pass\ benefits\ for\ infants|kujawiak\ pass\ benefit\ for\ babies|kujawiak\ pass\ benefits\ for\ babies|kujawiak\ pass\ benefit\ for\ teens|kujawiak\ pass\ benefits\ for\ teens|kujawiak\ pass\ benefit\ for\ teenagers|kujawiak\ pass\ benefits\ for\ teenagers|kujawiak\ pass\ benefit\ for\ adults|kujawiak\ pass\ benefits\ for\ adults|kujawiak\ pass\ benefit\ for\ women|kujawiak\ pass\ benefits\ for\ women|kujawiak\ pass\ benefit\ for\ men|kujawiak\ pass\ benefits\ for\ men|kujawiak\ pass\ benefit\ for\ girls|kujawiak\ pass\ benefits\ for\ girls|kujawiak\ pass\ benefit\ for\ boys|kujawiak\ pass\ benefits\ for\ boys|kujawiak\ pass\ benefit\ ticket|kujawiak\ pass\ benefits\ ticket|kujawiak\ pass\ benefits\ voucher|kujawiak\ pass\ benefit\ membership|kujawiak\ pass\ benefits\ membership|kujawiak\ pass\ benefit\ subscription|kujawiak\ pass\ benefits\ subscription|kujawiak\ pass\ benefit\ \$1500|kujawiak\ pass\ benefits\ \$1500|kujawiak\ pass\ benefit\ worth\ \$1500|kujawiak\ pass\ benefits\ worth\ \$1500|kujawiak\ pass\ benefit\ up\ to\ \$1500|kujawiak\ pass\ benefits\ up\ to\ \$1500|kujawiak\ pass\ benefit\ \$225|kujawiak\ pass\ benefits\ \$225|kujawiak\ pass\ benefit\ \$275|kujawiak\ pass\ benefits\ \$275|kujawiak\ pass\ benefit\ is\ included|kujawiak\ pass\ benefits\ are\ included|kujawiak\ pass\ benefit\ is\ provided|kujawiak\ pass\ benefits\ are\ provided|kujawiak\ pass\ benefit\ \-\ included|kujawiak\ pass\ benefits\ \-\ included|kujawiak\ pass\ benefit\ \-\ provided|kujawiak\ pass\ benefits\ \-\ provided|a\ monthly\ kujawiak\ pass\ benefit|a\ monthly\ kujawiak\ pass\ benefits|the\ monthly\ kujawiak\ pass\ benefit|kujawiak\ pass\ benefit\ per\ month|kujawiak\ pass\ benefits\ per\ month|kujawiak\ pass\ benefit\ per\ year|kujawiak\ pass\ benefits\ per\ year|kujawiak\ pass\ benefit\ \(worth\ \$100\)|kujawiak\ pass\ benefits\ \(worth\ \$100\)|kujawiak\ pass\ benefit\ \&\ more|kujawiak\ pass\ benefits\ \&\ more|kujawiak\ pass\ benefit\ from\ day\ one|kujawiak\ pass\ benefits\ from\ day\ one|kujawiak\ pass\ benefit\ for\ every\ employee|kujawiak\ pass\ benefits\ for\ every\ employee|kujawiak\ pass\ benefit\ for\ each\ employee|kujawiak\ pass\ benefits\ for\ each\ employee|kujawiak\ pass\ benefit\ for\ every\ worker|kujawiak\ pass\ benefits\ for\ every\ worker|kujawiak\ pass\ benefit\ for\ each\ worker|kujawiak\ pass\ benefits\ for\ each\ worker|kujawiak\ pass\ benefit\ for\ employee|kujawiak\ pass\ benefits\ for\ employee|kujawiak\ pass\ benefit\ for\ worker|kujawiak\ pass\ benefits\ for\ worker|kujawiak\ pass\ benefit\ for\ all\ the\ staff|kujawiak\ pass\ benefits\ for\ all\ the\ staff|kujawiak\ pass\ benefit\ for\ all\ the\ employees|kujawiak\ pass\ benefits\ for\ all\ the\ employees|kujawiak\ pass\ benefit\ perks|kujawiak\ pass\ benefits\ perks|kujawiak\ pass\ benefit\ weekly|kujawiak\ pass\ benefits\ weekly|kujawiak\ pass\ benefit\ \$700|kujawiak\ pass\ benefits\ \$700|kujawiak\ pass\ benefit\ \$500|kujawiak\ pass\ benefits\ \$500|kujawiak\ pass\ benefit\ worth\ \$950|kujawiak\ pass\ benefits\ worth\ \$950|kujawiak\ pass\ benefit\ worth\ \$700|kujawiak\ pass\ benefits\ worth\ \$700|kujawiak\ pass\ benefit\ up\ to\ \$700|kujawiak\ pass\ benefits\ up\ to\ \$700|kujawiak\ pass\ benefit\ for\ sons|kujawiak\ pass\ benefits\ for\ sons|kujawiak\ pass\ benefit\ for\ daughters|kujawiak\ pass\ benefits\ for\ daughters|kujawiak\ pass\ benefit\ for\ siblings|kujawiak\ pass\ benefits\ for\ siblings|kujawiak\ pass\ benefit\ for\ brothers|kujawiak\ pass\ benefits\ for\ brothers|kujawiak\ pass\ benefit\ for\ sisters|kujawiak\ pass\ benefits\ for\ sisters|kujawiak\ pass\ benefit\ for\ husbands|kujawiak\ pass\ benefits\ for\ husbands|kujawiak\ pass\ benefit\ for\ wives|kujawiak\ pass\ benefits\ for\ wives|kujawiak\ pass\ benefit\ for\ grandchildren|kujawiak\ pass\ benefits\ for\ grandchildren|kujawiak\ pass\ benefit\ for\ nieces|kujawiak\ pass\ benefits\ for\ nieces|kujawiak\ pass\ benefit\ for\ nephews|kujawiak\ pass\ benefits\ for\ nephews|kujawiak\ pass\ benefit\ for\ uncles|kujawiak\ pass\ benefits\ for\ uncles|kujawiak\ pass\ benefit\ for\ aunts|kujawiak\ pass\ benefits\ for\ aunts|kujawiak\ pass\ benefit\ for\ cousins|kujawiak\ pass\ benefits\ for\ cousins|kujawiak\ pass\ benefit\ wallet|kujawiak\ pass\ benefits\ wallet|kujawiak\ pass\ benefit\ gift|kujawiak\ pass\ benefits\ gift|kujawiak\ pass\ benefit\ coupon|kujawiak\ pass\ benefits\ coupon|kujawiak\ pass\ benefit\ deal|kujawiak\ pass\ benefits\ deal|kujawiak\ pass\ benefit\ credit\ card|kujawiak\ pass\ benefits\ credit\ card|kujawiak\ pass\ benefit\ gift\ card|kujawiak\ pass\ benefits\ gift\ card|kujawiak\ pass\ benefit\ \$2000|kujawiak\ pass\ benefits\ \$2000|kujawiak\ pass\ benefit\ worth\ \$2000|kujawiak\ pass\ benefits\ worth\ \$2000|kujawiak\ pass\ benefit\ up\ to\ \$2000|kujawiak\ pass\ benefits\ up\ to\ \$2000|kujawiak\ pass\ benefit\ \$325|kujawiak\ pass\ benefits\ \$325|kujawiak\ pass\ benefit\ \$375|kujawiak\ pass\ benefits\ \$375|kujawiak\ pass\ benefit…|kujawiak\ pass\ benefits…|kujawiak\ pass\ benefit\ …|kujawiak\ pass\ benefits\ …|kujawiak\ pass\ benefit\-|kujawiak\ pass\ benefits\-|kujawiak\ pass\ benefit\ \-|kujawiak\ pass\ benefits\ \-|kujawiak\ pass\ benefit–|kujawiak\ pass\ benefits–|kujawiak\ pass\ benefit—|kujawiak\ pass\ benefits—|kujawiak\ pass\ benefit\ wallet\ for\ employees|kujawiak\ pass\ benefits\ wallet\ for\ employees|kujawiak\ pass\ benefit\ wallet\ for\ staff|kujawiak\ pass\ benefits\ wallet\ for\ staff|kujawiak\ pass\ benefit\ for\ in\-laws|kujawiak\ pass\ benefits\ for\ in\-laws|kujawiak\ pass\ benefit\ for\ stepchildren|kujawiak\ pass\ benefits\ for\ stepchildren|kujawiak\ pass\ benefit\ for\ stepkids|kujawiak\ pass\ benefits\ for\ stepkids|kujawiak\ pass\ benefit\ for\ foster\ children|kujawiak\ pass\ benefits\ for\ foster\ children|kujawiak\ pass\ benefit\ for\ adopted\ children|kujawiak\ pass\ benefits\ for\ adopted\ children|kujawiak\ pass\ benefit\ for\ godchildren|kujawiak\ pass\ benefits\ for\ godchildren|kujawiak\ pass\ benefit\ for\ grandsons|kujawiak\ pass\ benefits\ for\ grandsons|kujawiak\ pass\ benefit\ for\ granddaughters|kujawiak\ pass\ benefits\ for\ granddaughters|kujawiak\ pass\ benefit\ for\ great\-grandchildren|kujawiak\ pass\ benefits\ for\ great\-grandchildren|kujawiak\ pass\ benefit\ for\ parents\-in\-law|kujawiak\ pass\ benefits\ for\ parents\-in\-law|kujawiak\ pass\ benefit\ for\ mothers\-in\-law|kujawiak\ pass\ benefits\ for\ mothers\-in\-law|kujawiak\ pass\ benefit\ for\ fathers\-in\-law|kujawiak\ pass\ benefits\ for\ fathers\-in\-law|kujawiak\ pass\ benefit\ for\ sisters\-in\-law|kujawiak\ pass\ benefits\ for\ sisters\-in\-law|kujawiak\ pass\ benefit\ for\ brothers\-in\-law|kujawiak\ pass\ benefits\ for\ brothers\-in\-law|kujawiak\ pass\ benefit\ check|kujawiak\ pass\ benefits\ check|kujawiak\ pass\ benefit\ payout|kujawiak\ pass\ benefits\ payout|kujawiak\ pass\ benefit\ app|kujawiak\ pass\ benefits\ app|kujawiak\ pass\ benefit\ portal|kujawiak\ pass\ benefits\ portal|kujawiak\ pass\ benefit\ account|kujawiak\ pass\ benefits\ account|kujawiak\ pass\ benefit\ balance|kujawiak\ pass\ benefits\ balance|kujawiak\ pass\ benefit\ \$2500|kujawiak\ pass\ benefits\ \$2500|kujawiak\ pass\ benefit\ worth\ \$2500|kujawiak\ pass\ benefits\ worth\ \$2500|kujawiak\ pass\ benefit\ up\ to\ \$2500|kujawiak\ pass\ benefits\ up\ to\ \$2500|kujawiak\ pass\ benefit\ \$100|kujawiak\ pass\ benefits\ \$100|kujawiak\ pass\ benefit\ \$425|kujawiak\ pass\ benefits\ \$425|kujawiak\ pass\ benefit\ \$475|kujawiak\ pass\ benefits\ \$475|kujawiak\ pass\ benefit\ each\ month|kujawiak\ pass\ benefits\ each\ month|kujawiak\ pass\ benefit\ every\ month|kujawiak\ pass\ benefits\ every\ month|kujawiak\ pass\ benefit\ each\ year|kujawiak\ pass\ benefits\ each\ year|kujawiak\ pass\ benefit\ every\ year|kujawiak\ pass\ benefits\ every\ year|kujawiak\ pass\ benefit\ each\ week|kujawiak\ pass\ benefits\ each\ week|kujawiak\ pass\ benefit\ every\ week|kujawiak\ pass\ benefits\ every\ week|kujawiak\ pass\ benefit\ each\ day|kujawiak\ pass\ benefits\ each\ day|kujawiak\ pass\ benefit\ every\ day|kujawiak\ pass\ benefits\ every\ day|kujawiak\ pass\ benefit\ per\ week|kujawiak\ pass\ benefits\ per\ week|kujawiak\ pass\ benefit\ per\ day|kujawiak\ pass\ benefits\ per\ day|kujawiak\ pass\ benefit;|kujawiak\ pass\ benefits;|kujawiak\ pass\ benefit,|kujawiak\ pass\ benefits,|kujawiak\ pass\ benefit\ check\ for\ employees|kujawiak\ pass\ benefits\ check\ for\ employees|kujawiak\ pass\ benefit\ account\ for\ staff|kujawiak\ pass\ benefits\ account\ for\ staff|free\ kujawiak\ pass\ benefits\ for\ all\ staff|free\ kujawiak\ pass\ benefit\ for\ all\ employees|free\ kujawiak\ pass\ benefits\ for\ all\ employees|free\ kujawiak\ pass\ benefits\ for\ team|free\ kujawiak\ pass\ benefit\ for\ volunteers|free\ kujawiak\ pass\ benefits\ for\ volunteers|free\ kujawiak\ pass\ benefit\ for\ workers|free\ kujawiak\ pass\ benefits\ for\ workers|free\ kujawiak\ pass\ benefit\ for\ everyone|free\ kujawiak\ pass\ benefits\ for\ everyone|free\ kujawiak\ pass\ benefit\ for\ team\ members|free\ kujawiak\ pass\ benefits\ for\ team\ members|free\ kujawiak\ pass\ benefit\ for\ colleagues|free\ kujawiak\ pass\ benefits\ for\ colleagues|includes\ kujawiak\ pass\ benefit\ for\ staff|includes\ kujawiak\ pass\ benefits\ for\ staff|includes\ kujawiak\ pass\ benefit\ for\ employees|includes\ kujawiak\ pass\ benefits\ for\ employees|includes\ kujawiak\ pass\ benefit\ for\ all\ staff|includes\ kujawiak\ pass\ benefits\ for\ all\ staff|includes\ kujawiak\ pass\ benefit\ for\ all\ employees|includes\ kujawiak\ pass\ benefits\ for\ all\ employees|includes\ kujawiak\ pass\ benefit\ for\ team|includes\ kujawiak\ pass\ benefits\ for\ team|includes\ kujawiak\ pass\ benefit\ for\ volunteers|includes\ kujawiak\ pass\ benefits\ for\ volunteers|includes\ kujawiak\ pass\ benefit\ for\ workers|includes\ kujawiak\ pass\ benefits\ for\ workers|includes\ kujawiak\ pass\ benefit\ for\ everyone|includes\ kujawiak\ pass\ benefits\ for\ everyone|includes\ kujawiak\ pass\ benefit\ for\ team\ members|includes\ kujawiak\ pass\ benefits\ for\ team\ members|includes\ kujawiak\ pass\ benefit\ for\ colleagues|includes\ kujawiak\ pass\ benefits\ for\ colleagues|with\ kujawiak\ pass\ benefit\ for\ staff|with\ kujawiak\ pass\ benefits\ for\ staff|with\ kujawiak\ pass\ benefit\ for\ employees|with\ kujawiak\ pass\ benefits\ for\ employees|with\ kujawiak\ pass\ benefit\ for\ all\ staff|with\ kujawiak\ pass\ benefits\ for\ all\ staff|with\ kujawiak\ pass\ benefit\ for\ all\ employees|with\ kujawiak\ pass\ benefits\ for\ all\ employees|with\ kujawiak\ pass\ benefit\ for\ team|with\ kujawiak\ pass\ benefits\ for\ team|with\ kujawiak\ pass\ benefit\ for\ volunteers|with\ kujawiak\ pass\ benefits\ for\ volunteers|with\ kujawiak\ pass\ benefit\ for\ workers|with\ kujawiak\ pass\ benefits\ for\ workers|with\ kujawiak\ pass\ benefit\ for\ everyone|with\ kujawiak\ pass\ benefits\ for\ everyone|with\ kujawiak\ pass\ benefit\ for\ team\ members|with\ kujawiak\ pass\ benefits\ for\ team\ members|with\ kujawiak\ pass\ benefit\ for\ colleagues|with\ kujawiak\ pass\ benefits\ for\ colleagues|our\ kujawiak\ pass\ benefits\ for\ employees|our\ kujawiak\ pass\ benefit\ for\ all\ staff|our\ kujawiak\ pass\ benefits\ for\ all\ staff|our\ kujawiak\ pass\ benefit\ for\ all\ employees|our\ kujawiak\ pass\ benefits\ for\ all\ employees|our\ kujawiak\ pass\ benefits\ for\ team|our\ kujawiak\ pass\ benefit\ for\ volunteers|our\ kujawiak\ pass\ benefits\ for\ volunteers|our\ kujawiak\ pass\ benefit\ for\ workers|our\ kujawiak\ pass\ benefits\ for\ workers|our\ kujawiak\ pass\ benefit\ for\ everyone|our\ kujawiak\ pass\ benefits\ for\ everyone|our\ kujawiak\ pass\ benefit\ for\ team\ members|our\ kujawiak\ pass\ benefits\ for\ team\ members|our\ kujawiak\ pass\ benefit\ for\ colleagues|our\ kujawiak\ pass\ benefits\ for\ colleagues|your\ kujawiak\ pass\ benefits\ for\ staff|your\ kujawiak\ pass\ benefit\ for\ employees|your\ kujawiak\ pass\ benefits\ for\ employees|your\ kujawiak\ pass\ benefit\ for\ all\ staff|your\ kujawiak\ pass\ benefits\ for\ all\ staff|your\ kujawiak\ pass\ benefit\ for\ all\ employees|your\ kujawiak\ pass\ benefits\ for\ all\ employees|your\ kujawiak\ pass\ benefit\ for\ team|your\ kujawiak\ pass\ benefits\ for\ team|your\ kujawiak\ pass\ benefit\ for\ volunteers|your\ kujawiak\ pass\ benefits\ for\ volunteers|your\ kujawiak\ pass\ benefit\ for\ workers|your\ kujawiak\ pass\ benefits\ for\ workers|your\ kujawiak\ pass\ benefit\ for\ everyone|your\ kujawiak\ pass\ benefits\ for\ everyone|your\ kujawiak\ pass\ benefit\ for\ team\ members|your\ kujawiak\ pass\ benefits\ for\ team\ members|your\ kujawiak\ pass\ benefit\ for\ colleagues|your\ kujawiak\ pass\ benefits\ for\ colleagues|kujawiak\ pass\ benefit\ for\ widows|kujawiak\ pass\ benefits\ for\ widows|kujawiak\ pass\ benefit\ for\ widowers|kujawiak\ pass\ benefits\ for\ widowers|kujawiak\ pass\ benefit\ for\ orphans|kujawiak\ pass\ benefits\ for\ orphans|kujawiak\ pass\ benefit\ for\ foster\ parents|kujawiak\ pass\ benefits\ for\ foster\ parents|kujawiak\ pass\ benefit\ for\ single\ parents|kujawiak\ pass\ benefits\ for\ single\ parents|kujawiak\ pass\ benefit\ for\ new\ parents|kujawiak\ pass\ benefits\ for\ new\ parents|kujawiak\ pass\ benefit\ for\ expecting\ mothers|kujawiak\ pass\ benefits\ for\ expecting\ mothers|kujawiak\ pass\ benefit\ for\ pregnant\ women|kujawiak\ pass\ benefits\ for\ pregnant\ women|kujawiak\ pass\ benefit\ helpline|kujawiak\ pass\ benefits\ helpline|kujawiak\ pass\ benefit\ hotline|kujawiak\ pass\ benefits\ hotline|kujawiak\ pass\ benefit\ center|kujawiak\ pass\ benefits\ center|kujawiak\ pass\ benefit\ centre|kujawiak\ pass\ benefits\ centre|kujawiak\ pass\ benefit\ office|kujawiak\ pass\ benefits\ office|kujawiak\ pass\ benefit\ desk|kujawiak\ pass\ benefits\ desk|kujawiak\ pass\ benefit\ line|kujawiak\ pass\ benefits\ line|kujawiak\ pass\ benefit\ \$3000|kujawiak\ pass\ benefits\ \$3000|kujawiak\ pass\ benefit\ worth\ \$3000|kujawiak\ pass\ benefits\ worth\ \$3000|kujawiak\ pass\ benefit\ up\ to\ \$3000|kujawiak\ pass\ benefits\ up\ to\ \$3000|kujawiak\ pass\ benefit\ \$525|kujawiak\ pass\ benefits\ \$525|kujawiak\ pass\ benefit\ \$575|kujawiak\ pass\ benefits\ \$575|kujawiak\ pass\ benefit\ twice\ a\ month|kujawiak\ pass\ benefits\ twice\ a\ month|kujawiak\ pass\ benefit\ twice\ a\ year|kujawiak\ pass\ benefits\ twice\ a\ year|kujawiak\ pass\ benefit\ once\ a\ month|kujawiak\ pass\ benefits\ once\ a\ month|kujawiak\ pass\ benefit\ once\ a\ year|kujawiak\ pass\ benefits\ once\ a\ year|kujawiak\ pass\ benefit\.\.|kujawiak\ pass\ benefits\.\.|free\ kujawiak\-pass\ benefit|free\ kujawiak\-pass\ benefits|includes\ kujawiak\-pass\ benefit|includes\ kujawiak\-pass\ benefits|with\ kujawiak\-pass\ benefit|with\ kujawiak\-pass\ benefits|our\ kujawiak\-pass\ benefit|our\ kujawiak\-pass\ benefits|your\ kujawiak\-pass\ benefit|your\ kujawiak\-pass\ benefits|a\ kujawiak\-pass\ benefits|the\ kujawiak\-pass\ benefit|monthly\ kujawiak\-pass\ benefit|monthly\ kujawiak\-pass\ benefits|annual\ kujawiak\-pass\ benefit|annual\ kujawiak\-pass\ benefits|generous\ kujawiak\-pass\ benefit|generous\ kujawiak\-pass\ benefits|paid\ kujawiak\-pass\ benefit|paid\ kujawiak\-pass\ benefits|kujawiak\-pass\ benefits\ for\ employees|kujawiak\-pass\ benefits\ for\ all\ staff|kujawiak\-pass\ benefits\ for\ all\ employees|kujawiak\-pass\ benefits\ for\ team|kujawiak\-pass\ benefit\ for\ volunteers|kujawiak\-pass\ benefits\ for\ volunteers|kujawiak\-pass\ benefit\ for\ workers|kujawiak\-pass\ benefits\ for\ workers|kujawiak\-pass\ benefit\ for\ everyone|kujawiak\-pass\ benefits\ for\ everyone|kujawiak\-pass\ benefit\ for\ team\ members|kujawiak\-pass\ benefits\ for\ team\ members|kujawiak\-pass\ benefit\ for\ colleagues|kujawiak\-pass\ benefits\ for\ colleagues|kujawiak\-pass\ benefit\ for\ contractors|kujawiak\-pass\ benefits\ for\ contractors|kujawiak\-pass\ benefit\ for\ interns|kujawiak\-pass\ benefits\ for\ interns|kujawiak\-pass\ benefit\ package|kujawiak\-pass\ benefits\ package|kujawiak\-pass\ benefit\ scheme|kujawiak\-pass\ benefits\ scheme|kujawiak\-pass\ benefit\ policy|kujawiak\-pass\ benefits\ policy|kujawiak\-pass\ benefit\ perk|kujawiak\-pass\ benefits\ perk|kujawiak\-pass\ benefit\ options|kujawiak\-pass\ benefits\ options|kujawiak\ pass\ benefit\ \$3500|kujawiak\ pass\ benefits\ \$3500|kujawiak\ pass\ benefit\ worth\ \$3500|kujawiak\ pass\ benefits\ worth\ \$3500|kujawiak\ pass\ benefit\ up\ to\ \$3500|kujawiak\ pass\ benefits\ up\ to\ \$3500|kujawiak\ pass\ benefit\ \$625|kujawiak\ pass\ benefits\ \$625|kujawiak\ pass\ benefit\ \$675|kujawiak\ pass\ benefits\ \$675|kujawiak\ pass\ benefit\ for\ stepparents|kujawiak\ pass\ benefits\ for\ stepparents|kujawiak\ pass\ benefit\ for\ stepmothers|kujawiak\ pass\ benefits\ for\ stepmothers|kujawiak\ pass\ benefit\ for\ stepfathers|kujawiak\ pass\ benefits\ for\ stepfathers|kujawiak\ pass\ benefit\ for\ godparents|kujawiak\ pass\ benefits\ for\ godparents|kujawiak\ pass\ benefit\ for\ godmothers|kujawiak\ pass\ benefits\ for\ godmothers|kujawiak\ pass\ benefit\ for\ godfathers|kujawiak\ pass\ benefits\ for\ godfathers|kujawiak\ pass\ benefit\ for\ boyfriends|kujawiak\ pass\ benefits\ for\ boyfriends|kujawiak\ pass\ benefit\ for\ girlfriends|kujawiak\ pass\ benefits\ for\ girlfriends|kujawiak\ pass\ benefit\ marketplace|kujawiak\ pass\ benefits\ marketplace|kujawiak\ pass\ benefit\ store|kujawiak\ pass\ benefits\ store|kujawiak\ pass\ benefit\ shop|kujawiak\ pass\ benefits\ shop|kujawiak\ pass\ benefit\ catalog|kujawiak\ pass\ benefits\ catalog|kujawiak\ pass\ benefit\ catalogue|kujawiak\ pass\ benefits\ catalogue|kujawiak\ pass\ benefit\ directory|kujawiak\ pass\ benefits\ directory|kujawiak\ pass\ benefit\ guide|kujawiak\ pass\ benefits\ guide|kujawiak\ pass\ benefit\ handbook|kujawiak\ pass\ benefits\ handbook|kujawiak\ pass\ benefit\ every\ other\ month|kujawiak\ pass\ benefits\ every\ other\ month|kujawiak\ pass\ benefit\ every\ other\ year|kujawiak\ pass\ benefits\ every\ other\ year|kujawiak\ pass\ benefit\ every\ other\ week|kujawiak\ pass\ benefits\ every\ other\ week|kujawiak\ pass\ benefit\ twice\ weekly|kujawiak\ pass\ benefits\ twice\ weekly|kujawiak\ pass\ benefit\ twice\ monthly|kujawiak\ pass\ benefits\ twice\ monthly|kujawiak\ pass\ benefit\ twice\ yearly|kujawiak\ pass\ benefits\ twice\ yearly|kujawiak\ pass\ benefit\ once\ weekly|kujawiak\ pass\ benefits\ once\ weekly|kujawiak\ pass\ benefits\.\.\.|"kujawiak\ pass\ benefit"|"kujawiak\ pass\ benefits"|'kujawiak\ pass\ benefit'|'kujawiak\ pass\ benefits'|“kujawiak\ pass\ benefit”|“kujawiak\ pass\ benefits”|‘kujawiak\ pass\ benefit’|‘kujawiak\ pass\ benefits’|\[kujawiak\ pass\ benefit\]|\[kujawiak\ pass\ benefits\]|\{kujawiak\ pass\ benefit\}|\{kujawiak\ pass\ benefits\}|«kujawiak\ pass\ benefit»|«kujawiak\ pass\ benefits»|\(kujawiak\ pass\ benefit|\(kujawiak\ pass\ benefits|\[kujawiak\ pass\ benefit|\[kujawiak\ pass\ benefits|kujawiak​\ pass\ benefit|kujawiak​\ pass\ benefits|kujawiak\ pass\ bene​fit|kujawiak\ pass\ bene​fits|kujawiak‌\ pass\ benefit|kujawiak‌\ pass\ benefits|kujawiak\ pass\ bene‌fit|kujawiak\ pass\ bene‌fits|kujawiak‍\ pass\ benefit|kujawiak‍\ pass\ benefits|kujawiak\ pass\ bene‍fit|kujawiak\ pass\ bene‍fits|kujawiak­\ pass\ benefit|kujawiak­\ pass\ benefits|kujawiak\ pass\ bene­fit|kujawiak\ pass\ bene­fits|kujawiak⁠\ pass\ benefit|kujawiak⁠\ pass\ benefits|kujawiak\ pass\ bene⁠fit|kujawiak\ pass\ bene⁠fits|kujawiak﻿\ pass\ benefit|kujawiak﻿\ pass\ benefits|kujawiak\ pass\ bene﻿fit|kujawiak\ pass\ bene﻿fits|kujawiak\ pass\ benefit\ \&\ perks|kujawiak\ pass\ benefits\ \&\ perks|kujawiak\ pass\ benefit\ \+\ perks|kujawiak\ pass\ benefits\ \+\ perks|kujawiak\ pass\ benefit\ \&\ benefits|kujawiak\ pass\ benefits\ \&\ benefits|kujawiak\ pass\ benefit\ \+\ benefits|kujawiak\ pass\ benefits\ \+\ benefits|kujawiak\ pass\ benefit\ \&\ extras|kujawiak\ pass\ benefits\ \&\ extras|kujawiak\ pass\ benefit\ \+\ extras|kujawiak\ pass\ benefits\ \+\ extras|plus\ kujawiak\ pass\ benefit|plus\ kujawiak\ pass\ benefits|plus\ kujawiak\ pass\ benefit\ program|plus\ kujawiak\ pass\ benefits\ program|also\ kujawiak\ pass\ benefit|also\ kujawiak\ pass\ benefits|also\ kujawiak\ pass\ benefit\ program|also\ kujawiak\ pass\ benefits\ program|our\ kujawiak\ pass\ benefit\ scheme|our\ kujawiak\ pass\ benefits\ scheme|our\ kujawiak\ pass\ benefit\ perk|our\ kujawiak\ pass\ benefits\ perk|your\ kujawiak\ pass\ benefits\ program|your\ kujawiak\ pass\ benefits\ plan|your\ kujawiak\ pass\ benefit\ package|your\ kujawiak\ pass\ benefits\ package|your\ kujawiak\ pass\ benefit\ scheme|your\ kujawiak\ pass\ benefits\ scheme|your\ kujawiak\ pass\ benefit\ perk|your\ kujawiak\ pass\ benefits\ perk|the\ kujawiak\ pass\ benefits\ program|the\ kujawiak\ pass\ benefits\ scheme|the\ kujawiak\ pass\ benefits\ perk|a\ kujawiak\ pass\ benefits\ scheme|a\ kujawiak\ pass\ benefits\ perk|free\ kujawiak\ pass\ benefit\ package|free\ kujawiak\ pass\ benefits\ package|free\ kujawiak\ pass\ benefit\ scheme|free\ kujawiak\ pass\ benefits\ scheme|free\ kujawiak\ pass\ benefit\ perk|free\ kujawiak\ pass\ benefits\ perk|staff\ kujawiak\ pass\ benefits\ program|staff\ kujawiak\ pass\ benefit\ plan|staff\ kujawiak\ pass\ benefits\ plan|staff\ kujawiak\ pass\ benefit\ package|staff\ kujawiak\ pass\ benefits\ package|staff\ kujawiak\ pass\ benefit\ scheme|staff\ kujawiak\ pass\ benefits\ scheme|staff\ kujawiak\ pass\ benefit\ perk|staff\ kujawiak\ pass\ benefits\ perk|employee\ kujawiak\ pass\ benefits\ plan|employee\ kujawiak\ pass\ benefit\ package|employee\ kujawiak\ pass\ benefits\ package|employee\ kujawiak\ pass\ benefit\ scheme|employee\ kujawiak\ pass\ benefits\ scheme|employee\ kujawiak\ pass\ benefit\ perk|employee\ kujawiak\ pass\ benefits\ perk|monthly\ kujawiak\ pass\ benefit\ scheme|monthly\ kujawiak\ pass\ benefits\ scheme|monthly\ kujawiak\ pass\ benefit\ perk|monthly\ kujawiak\ pass\ benefits\ perk|annual\ kujawiak\ pass\ benefits\ program|annual\ kujawiak\ pass\ benefits\ plan|annual\ kujawiak\ pass\ benefits\ package|annual\ kujawiak\ pass\ benefit\ scheme|annual\ kujawiak\ pass\ benefits\ scheme|annual\ kujawiak\ pass\ benefit\ perk|annual\ kujawiak\ pass\ benefits\ perk|generous\ kujawiak\ pass\ benefits\ plan|generous\ kujawiak\ pass\ benefits\ package|generous\ kujawiak\ pass\ benefit\ scheme|generous\ kujawiak\ pass\ benefits\ scheme|generous\ kujawiak\ pass\ benefit\ perk|generous\ kujawiak\ pass\ benefits\ perk|paid\ kujawiak\ pass\ benefit\ program|paid\ kujawiak\ pass\ benefits\ program|paid\ kujawiak\ pass\ benefit\ plan|paid\ kujawiak\ pass\ benefits\ plan|paid\ kujawiak\ pass\ benefit\ package|paid\ kujawiak\ pass\ benefits\ package|paid\ kujawiak\ pass\ benefit\ scheme|paid\ kujawiak\ pass\ benefits\ scheme|paid\ kujawiak\ pass\ benefit\ perk|paid\ kujawiak\ pass\ benefits\ perk|includes\ kujawiak\ pass\ benefits\ program|includes\ kujawiak\ pass\ benefit\ plan|includes\ kujawiak\ pass\ benefits\ plan|includes\ kujawiak\ pass\ benefit\ package|includes\ kujawiak\ pass\ benefits\ package|includes\ kujawiak\ pass\ benefit\ scheme|includes\ kujawiak\ pass\ benefits\ scheme|includes\ kujawiak\ pass\ benefit\ perk|includes\ kujawiak\ pass\ benefits\ perk|with\ kujawiak\ pass\ benefit\ program|with\ kujawiak\ pass\ benefits\ program|with\ kujawiak\ pass\ benefit\ plan|with\ kujawiak\ pass\ benefits\ plan|with\ kujawiak\ pass\ benefit\ package|with\ kujawiak\ pass\ benefits\ package|with\ kujawiak\ pass\ benefit\ scheme|with\ kujawiak\ pass\ benefits\ scheme|with\ kujawiak\ pass\ benefit\ perk|with\ kujawiak\ pass\ benefits\ perk|kujawiak\ pass\ benefit\ for\ fiances|kujawiak\ pass\ benefits\ for\ fiances|kujawiak\ pass\ benefit\ for\ fiancees|kujawiak\ pass\ benefits\ for\ fiancees|kujawiak\ pass\ benefit\ for\ roommates|kujawiak\ pass\ benefits\ for\ roommates|kujawiak\ pass\ benefit\ for\ housemates|kujawiak\ pass\ benefits\ for\ housemates|kujawiak\ pass\ benefit\ for\ neighbors|kujawiak\ pass\ benefits\ for\ neighbors|kujawiak\ pass\ benefit\ for\ neighbours|kujawiak\ pass\ benefits\ for\ neighbours|kujawiak\ pass\ benefit\ for\ guests|kujawiak\ pass\ benefits\ for\ guests|kujawiak\ pass\ benefit\ for\ visitors|kujawiak\ pass\ benefits\ for\ visitors|kujawiak\ pass\ benefit\ lounge|kujawiak\ pass\ benefits\ lounge|kujawiak\ pass\ benefit\ room|kujawiak\ pass\ benefits\ room|kujawiak\ pass\ benefit\ space|kujawiak\ pass\ benefits\ space|kujawiak\ pass\ benefit\ area|kujawiak\ pass\ benefits\ area|kujawiak\ pass\ benefit\ zone|kujawiak\ pass\ benefits\ zone|kujawiak\ pass\ benefit\ corner|kujawiak\ pass\ benefits\ corner|kujawiak\ pass\ benefit\ hub|kujawiak\ pass\ benefits\ hub|kujawiak\ pass\ benefit\ club|kujawiak\ pass\ benefits\ club|kujawiak\ pass\ benefit\ \$4000|kujawiak\ pass\ benefits\ \$4000|kujawiak\ pass\ benefit\ worth\ \$4000|kujawiak\ pass\ benefits\ worth\ \$4000|kujawiak\ pass\ benefit\ up\ to\ \$4000|kujawiak\ pass\ benefits\ up\ to\ \$4000|kujawiak\ pass\ benefit\ \$725|kujawiak\ pass\ benefits\ \$725|kujawiak\ pass\ benefit\ \$775|kujawiak\ pass\ benefits\ \$775|kujawiak\ pass\ benefit\ every\ fortnight|kujawiak\ pass\ benefits\ every\ fortnight|kujawiak\ pass\ benefit\ fortnightly|kujawiak\ pass\ benefits\ fortnightly|kujawiak\ pass\ benefit\ biweekly|kujawiak\ pass\ benefits\ biweekly|kujawiak\ pass\ benefit\ every\ two\ weeks|kujawiak\ pass\ benefits\ every\ two\ weeks|kujawiak\ pass\ benefit\ every\ two\ months|kujawiak\ pass\ benefits\ every\ two\ months|kujawiak\ pass\ benefit\~|kujawiak\ pass\ benefits\~|kujawiak\ pass\ benefit\*|kujawiak\ pass\ benefits\*|kujawiak\ pass\ benefit\ for\ landlords|kujawiak\ pass\ benefits\ for\ landlords|kujawiak\ pass\ benefit\ for\ landladies|kujawiak\ pass\ benefits\ for\ landladies|kujawiak\ pass\ benefit\ for\ tenants|kujawiak\ pass\ benefits\ for\ tenants|kujawiak\ pass\ benefit\ for\ renters|kujawiak\ pass\ benefits\ for\ renters|kujawiak\ pass\ benefit\ for\ homeowners|kujawiak\ pass\ benefits\ for\ homeowners|kujawiak\ pass\ benefit\ for\ residents|kujawiak\ pass\ benefits\ for\ residents|kujawiak\ pass\ benefit\ for\ occupants|kujawiak\ pass\ benefits\ for\ occupants|kujawiak\ pass\ benefit\ for\ dwellers|kujawiak\ pass\ benefits\ for\ dwellers|kujawiak\ pass\ benefit\ for\ lodgers|kujawiak\ pass\ benefits\ for\ lodgers|kujawiak\ pass\ benefit\ for\ boarders|kujawiak\ pass\ benefits\ for\ boarders|kujawiak\ pass\ benefit\ arena|kujawiak\ pass\ benefits\ arena|kujawiak\ pass\ benefit\ stadium|kujawiak\ pass\ benefits\ stadium|kujawiak\ pass\ benefit\ venue|kujawiak\ pass\ benefits\ venue|kujawiak\ pass\ benefit\ campus|kujawiak\ pass\ benefits\ campus|kujawiak\ pass\ benefit\ facility|kujawiak\ pass\ benefits\ facility|kujawiak\ pass\ benefit\ complex|kujawiak\ pass\ benefits\ complex|kujawiak\ pass\ benefit\ pavilion|kujawiak\ pass\ benefits\ pavilion|kujawiak\ pass\ benefit\ terrace|kujawiak\ pass\ benefits\ terrace|kujawiak\ pass\ benefit\ balcony|kujawiak\ pass\ benefits\ balcony|kujawiak\ pass\ benefit\ deck|kujawiak\ pass\ benefits\ deck|kujawiak\ pass\ benefit\ patio|kujawiak\ pass\ benefits\ patio|kujawiak\ pass\ benefit\ \$4500|kujawiak\ pass\ benefits\ \$4500|kujawiak\ pass\ benefit\ worth\ \$4500|kujawiak\ pass\ benefits\ worth\ \$4500|kujawiak\ pass\ benefit\ up\ to\ \$4500|kujawiak\ pass\ benefits\ up\ to\ \$4500|kujawiak\ pass\ benefit\ \$825|kujawiak\ pass\ benefits\ \$825|kujawiak\ pass\ benefit\ \$875|kujawiak\ pass\ benefits\ \$875|kujawiak\ pass\ benefit\ each\ quarter|kujawiak\ pass\ benefits\ each\ quarter|kujawiak\ pass\ benefit\ per\ quarter|kujawiak\ pass\ benefits\ per\ quarter|kujawiak\ pass\ benefit\ every\ semester|kujawiak\ pass\ benefits\ every\ semester|kujawiak\ pass\ benefit\ each\ semester|kujawiak\ pass\ benefits\ each\ semester|kujawiak\ pass\ benefit\ per\ semester|kujawiak\ pass\ benefits\ per\ semester|kujawiak\ pass\ benefit\ every\ trimester|kujawiak\ pass\ benefits\ every\ trimester|kujawiak\ pass\ benefit\^|kujawiak\ pass\ benefits\^|kujawiak\ pass\ benefit\#|kujawiak\ pass\ benefits\#|kujawiak\ pass\ benefit@|kujawiak\ pass\ benefits@|•kujawiak\ pass\ benefit|•kujawiak\ pass\ benefits|\*\ kujawiak\ pass\ benefit|\*\ kujawiak\ pass\ benefits|>\ kujawiak\ pass\ benefit|>\ kujawiak\ pass\ benefits|—\ kujawiak\ pass\ benefit|—\ kujawiak\ pass\ benefits|–\ kujawiak\ pass\ benefit|–\ kujawiak\ pass\ benefits|enjoy\ kujawiak\ pass\ benefit|enjoy\ kujawiak\ pass\ benefits|enjoy\ kujawiak\ pass\ benefit\ program|enjoy\ kujawiak\ pass\ benefits\ program|get\ kujawiak\ pass\ benefit|get\ kujawiak\ pass\ benefits|get\ kujawiak\ pass\ benefit\ program|get\ kujawiak\ pass\ benefits\ program|receive\ kujawiak\ pass\ benefit|receive\ kujawiak\ pass\ benefits|receive\ kujawiak\ pass\ benefit\ program|receive\ kujawiak\ pass\ benefits\ program|offering\ kujawiak\ pass\ benefit|offering\ kujawiak\ pass\ benefits|offering\ kujawiak\ pass\ benefit\ program|offering\ kujawiak\ pass\ benefits\ program|providing\ kujawiak\ pass\ benefit|providing\ kujawiak\ pass\ benefits|providing\ kujawiak\ pass\ benefit\ program|providing\ kujawiak\ pass\ benefits\ program|featuring\ kujawiak\ pass\ benefit|featuring\ kujawiak\ pass\ benefits|featuring\ kujawiak\ pass\ benefit\ program|featuring\ kujawiak\ pass\ benefits\ program|kujawiak\ pass\ benefit\ \&\ rewards|kujawiak\ pass\ benefits\ \&\ rewards|kujawiak\ pass\ benefit\ \+\ rewards|kujawiak\ pass\ benefits\ \+\ rewards|kujawiak\ pass\ benefit\ \&\ savings|kujawiak\ pass\ benefits\ \&\ savings|kujawiak\ pass\ benefit\ \+\ savings|kujawiak\ pass\ benefits\ \+\ savings|kujawiak\ pass\ benefit\ \&\ discounts|kujawiak\ pass\ benefits\ \&\ discounts|kujawiak\ pass\ benefit\ \+\ discounts|kujawiak\ pass\ benefits\ \+\ discounts|‹kujawiak\ pass\ benefit›|‹kujawiak\ pass\ benefits›|„kujawiak\ pass\ benefit“|„kujawiak\ pass\ benefits“|〈kujawiak\ pass\ benefit〉|〈kujawiak\ pass\ benefits〉|​kujawiak\ pass\ benefit|​kujawiak\ pass\ benefits|kujawiak\ pass\ benefit​|kujawiak\ pass\ benefits​|⁠kujawiak\ pass\ benefit|⁠kujawiak\ pass\ benefits|kujawiak\ pass\ benefit⁠|kujawiak\ pass\ benefits⁠|﻿kujawiak\ pass\ benefit|﻿kujawiak\ pass\ benefits|kujawiak\ pass\ benefit﻿|kujawiak\ pass\ benefits﻿|great\ kujawiak\ pass\ benefit|great\ kujawiak\ pass\ benefits|great\ kujawiak\ pass\ benefit\ program|discounted\ kujawiak\ pass\ benefit|discounted\ kujawiak\ pass\ benefits|discounted\ kujawiak\ pass\ benefit\ program|employer\-paid\ kujawiak\ pass\ benefit|employer\-paid\ kujawiak\ pass\ benefits|employer\-paid\ kujawiak\ pass\ benefit\ program|company\-paid\ kujawiak\ pass\ benefit|company\-paid\ kujawiak\ pass\ benefits|company\-paid\ kujawiak\ pass\ benefit\ program|exclusive\ kujawiak\ pass\ benefit|exclusive\ kujawiak\ pass\ benefits|exclusive\ kujawiak\ pass\ benefit\ program|premium\ kujawiak\ pass\ benefit|premium\ kujawiak\ pass\ benefits|premium\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ after\ probation|kujawiak\ pass\ benefits\ after\ probation|kujawiak\ pass\ benefit\ for\ part\-time\ employees|kujawiak\ pass\ benefits\ for\ part\-time\ employees|kujawiak\ pass\ benefit\ for\ full\-time\ employees|kujawiak\ pass\ benefits\ for\ full\-time\ employees|kujawiak\ pass\ benefit\?\?|kujawiak\ pass\ benefits\?\?|kujawiak\ pass\ benefits!\?|kujawiak\ pass\ benefit\ for\ customers|kujawiak\ pass\ benefits\ for\ customers|kujawiak\ pass\ benefit\ for\ clients|kujawiak\ pass\ benefits\ for\ clients|kujawiak\ pass\ benefits\ for\ members|kujawiak\ pass\ benefit\ for\ subscribers|kujawiak\ pass\ benefits\ for\ subscribers|kujawiak\ pass\ benefit\ for\ patrons|kujawiak\ pass\ benefits\ for\ patrons|kujawiak\ pass\ benefit\ for\ shoppers|kujawiak\ pass\ benefits\ for\ shoppers|kujawiak\ pass\ benefit\ for\ buyers|kujawiak\ pass\ benefits\ for\ buyers|kujawiak\ pass\ benefit\ for\ users|kujawiak\ pass\ benefits\ for\ users|kujawiak\ pass\ benefit\ studio|kujawiak\ pass\ benefits\ studio|kujawiak\ pass\ benefit\ gymnasium|kujawiak\ pass\ benefits\ gymnasium|kujawiak\ pass\ benefit\ courtyard|kujawiak\ pass\ benefits\ courtyard|kujawiak\ pass\ benefit\ garden|kujawiak\ pass\ benefits\ garden|kujawiak\ pass\ benefit\ rooftop|kujawiak\ pass\ benefits\ rooftop|kujawiak\ pass\ benefit\ clubhouse|kujawiak\ pass\ benefits\ clubhouse|kujawiak\ pass\ benefit\ lodge|kujawiak\ pass\ benefits\ lodge|kujawiak\ pass\ benefit\ resort|kujawiak\ pass\ benefits\ resort|kujawiak\ pass\ benefit\ \$5000|kujawiak\ pass\ benefits\ \$5000|kujawiak\ pass\ benefit\ worth\ \$5000|kujawiak\ pass\ benefits\ worth\ \$5000|kujawiak\ pass\ benefit\ up\ to\ \$5000|kujawiak\ pass\ benefits\ up\ to\ \$5000|kujawiak\ pass\ benefit\ \$925|kujawiak\ pass\ benefits\ \$925|kujawiak\ pass\ benefit\ \$975|kujawiak\ pass\ benefits\ \$975|kujawiak\ pass\ benefit\ per\ annum|kujawiak\ pass\ benefits\ per\ annum|kujawiak\ pass\ benefit\ each\ trimester|kujawiak\ pass\ benefits\ each\ trimester|kujawiak\ pass\ benefit\ per\ trimester|kujawiak\ pass\ benefits\ per\ trimester|kujawiak\ pass\ benefit\ every\ academic\ year|kujawiak\ pass\ benefits\ every\ academic\ year|kujawiak\ pass\ benefit\ each\ academic\ year|kujawiak\ pass\ benefits\ each\ academic\ year|claim\ kujawiak\ pass\ benefit|claim\ kujawiak\ pass\ benefits|redeem\ kujawiak\ pass\ benefit|redeem\ kujawiak\ pass\ benefits|unlock\ kujawiak\ pass\ benefit|unlock\ kujawiak\ pass\ benefits|access\ kujawiak\ pass\ benefit|access\ kujawiak\ pass\ benefits|explore\ kujawiak\ pass\ benefit|explore\ kujawiak\ pass\ benefits|discover\ kujawiak\ pass\ benefit|discover\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ \&\ bonuses|kujawiak\ pass\ benefits\ \&\ bonuses|kujawiak\ pass\ benefit\ \+\ bonuses|kujawiak\ pass\ benefits\ \+\ bonuses|kujawiak\ pass\ benefit\ \&\ offers|kujawiak\ pass\ benefits\ \&\ offers|kujawiak\ pass\ benefit\ \+\ offers|kujawiak\ pass\ benefits\ \+\ offers|kujawiak\ pass\ benefit\ \&\ deals|kujawiak\ pass\ benefits\ \&\ deals|kujawiak\ pass\ benefit\ \+\ deals|kujawiak\ pass\ benefits\ \+\ deals|《kujawiak\ pass\ benefit》|《kujawiak\ pass\ benefits》|「kujawiak\ pass\ benefit」|「kujawiak\ pass\ benefits」|【kujawiak\ pass\ benefit】|【kujawiak\ pass\ benefits】|kujawiak\ pass\ benefit%|kujawiak\ pass\ benefits%|amazing\ kujawiak\ pass\ benefit|amazing\ kujawiak\ pass\ benefits|amazing\ kujawiak\ pass\ benefit\ program|wonderful\ kujawiak\ pass\ benefit|wonderful\ kujawiak\ pass\ benefits|wonderful\ kujawiak\ pass\ benefit\ program|outstanding\ kujawiak\ pass\ benefit|outstanding\ kujawiak\ pass\ benefits|outstanding\ kujawiak\ pass\ benefit\ program|exceptional\ kujawiak\ pass\ benefit|exceptional\ kujawiak\ pass\ benefits|exceptional\ kujawiak\ pass\ benefit\ program|special\ kujawiak\ pass\ benefit|special\ kujawiak\ pass\ benefits|special\ kujawiak\ pass\ benefit\ program|unique\ kujawiak\ pass\ benefit|unique\ kujawiak\ pass\ benefits|unique\ kujawiak\ pass\ benefit\ program|\$200\ kujawiak\ pass\ benefit|\$200\ kujawiak\ pass\ benefits|\$500\ kujawiak\ pass\ benefit|\$500\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ up\ to\ \$500|kujawiak\ pass\ benefits\ up\ to\ \$500|kujawiak\ pass\ benefit\ on\ fridays|kujawiak\ pass\ benefits\ on\ fridays|kujawiak\ pass\ benefit\ on\ weekends|kujawiak\ pass\ benefits\ on\ weekends|kujawiak\ pass\ benefit\ every\ friday|kujawiak\ pass\ benefit\ each\ friday|kujawiak\ pass\ benefit\ for\ athletes|kujawiak\ pass\ benefits\ for\ athletes|kujawiak\ pass\ benefit\ for\ players|kujawiak\ pass\ benefits\ for\ players|kujawiak\ pass\ benefit\ for\ coaches|kujawiak\ pass\ benefits\ for\ coaches|kujawiak\ pass\ benefit\ for\ referees|kujawiak\ pass\ benefits\ for\ referees|kujawiak\ pass\ benefit\ for\ spectators|kujawiak\ pass\ benefits\ for\ spectators|kujawiak\ pass\ benefit\ for\ fans|kujawiak\ pass\ benefits\ for\ fans|kujawiak\ pass\ benefit\ for\ supporters|kujawiak\ pass\ benefits\ for\ supporters|kujawiak\ pass\ benefit\ field|kujawiak\ pass\ benefits\ field|kujawiak\ pass\ benefit\ court|kujawiak\ pass\ benefits\ court|kujawiak\ pass\ benefit\ pitch|kujawiak\ pass\ benefits\ pitch|kujawiak\ pass\ benefit\ rink|kujawiak\ pass\ benefits\ rink|kujawiak\ pass\ benefit\ pool|kujawiak\ pass\ benefits\ pool|kujawiak\ pass\ benefit\ track|kujawiak\ pass\ benefits\ track|kujawiak\ pass\ benefit\ trail|kujawiak\ pass\ benefits\ trail|kujawiak\ pass\ benefit\ beach|kujawiak\ pass\ benefits\ beach|kujawiak\ pass\ benefit\ \$5500|kujawiak\ pass\ benefits\ \$5500|kujawiak\ pass\ benefit\ worth\ \$5500|kujawiak\ pass\ benefits\ worth\ \$5500|kujawiak\ pass\ benefit\ up\ to\ \$5500|kujawiak\ pass\ benefits\ up\ to\ \$5500|kujawiak\ pass\ benefit\ \$1025|kujawiak\ pass\ benefits\ \$1025|kujawiak\ pass\ benefit\ \$1075|kujawiak\ pass\ benefits\ \$1075|kujawiak\ pass\ benefit\ each\ season|kujawiak\ pass\ benefits\ each\ season|kujawiak\ pass\ benefit\ per\ season|kujawiak\ pass\ benefits\ per\ season|kujawiak\ pass\ benefit\ every\ term|kujawiak\ pass\ benefits\ every\ term|kujawiak\ pass\ benefit\ each\ term|kujawiak\ pass\ benefits\ each\ term|kujawiak\ pass\ benefit\ per\ term|kujawiak\ pass\ benefits\ per\ term|join\ kujawiak\ pass\ benefit|join\ kujawiak\ pass\ benefits|try\ kujawiak\ pass\ benefit|try\ kujawiak\ pass\ benefits|book\ kujawiak\ pass\ benefit|book\ kujawiak\ pass\ benefits|reserve\ kujawiak\ pass\ benefit|reserve\ kujawiak\ pass\ benefits|schedule\ kujawiak\ pass\ benefit|schedule\ kujawiak\ pass\ benefits|attend\ kujawiak\ pass\ benefit|attend\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ \&\ prizes|kujawiak\ pass\ benefits\ \&\ prizes|kujawiak\ pass\ benefit\ \+\ prizes|kujawiak\ pass\ benefits\ \+\ prizes|kujawiak\ pass\ benefit\ \&\ gifts|kujawiak\ pass\ benefits\ \&\ gifts|kujawiak\ pass\ benefit\ \+\ gifts|kujawiak\ pass\ benefits\ \+\ gifts|kujawiak\ pass\ benefit\ \&\ treats|kujawiak\ pass\ benefits\ \&\ treats|kujawiak\ pass\ benefit\ \+\ treats|kujawiak\ pass\ benefits\ \+\ treats|〔kujawiak\ pass\ benefit〕|〔kujawiak\ pass\ benefits〕|『kujawiak\ pass\ benefit』|『kujawiak\ pass\ benefits』|kujawiak\ pass\ benefit_|kujawiak\ pass\ benefits_|kujawiak\ pass\ benefit>|kujawiak\ pass\ benefits>|our\ weekly\ kujawiak\ pass\ benefit|our\ weekly\ kujawiak\ pass\ benefits|our\ monthly\ kujawiak\ pass\ benefit|our\ monthly\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefits\ of\ \$75|weekly\ kujawiak\ pass\ benefits\ package|kujawiak\ pass\ benefit\ for\ casual\ staff|kujawiak\ pass\ benefits\ for\ casual\ staff|kujawiak\ pass\ benefit\ for\ agency\ staff|kujawiak\ pass\ benefits\ for\ agency\ staff|kujawiak\ pass\ benefit\ for\ associates|kujawiak\ pass\ benefits\ for\ associates|kujawiak\ pass\ benefit\ for\ consultants|kujawiak\ pass\ benefits\ for\ consultants|kujawiak\ pass\ benefit\ for\ bar\ staff|kujawiak\ pass\ benefits\ for\ bar\ staff|kujawiak\ pass\ benefit\ for\ leadership|kujawiak\ pass\ benefits\ for\ leadership|kujawiak\ pass\ benefit\ for\ supervisors|kujawiak\ pass\ benefits\ for\ supervisors|kujawiak\ pass\ benefit\ of\ 200\ dollars|kujawiak\ pass\ benefits\ of\ 200\ dollars|kujawiak\ pass\ benefit\ for\ employees\ only|kujawiak\ pass\ benefits\ for\ employees\ only|kujawiak\ pass\ benefit\ up\ to\ \$50|kujawiak\ pass\ benefits\ up\ to\ \$50|kujawiak\ pass\ benefit\ \$50|kujawiak\ pass\ benefits\ \$50|kujawiak\ pass\ benefit\ \-\ free|kujawiak\ pass\ benefits\ \-\ free|kujawiak\ pass\ benefit\ starting\ now|kujawiak\ pass\ benefits\ starting\ now|unlimited\ kujawiak\ pass\ benefit|unlimited\ kujawiak\ pass\ benefits|unlimited\ kujawiak\ pass\ benefit\ program|full\ kujawiak\ pass\ benefit|full\ kujawiak\ pass\ benefits|full\ kujawiak\ pass\ benefit\ program|comprehensive\ kujawiak\ pass\ benefit|comprehensive\ kujawiak\ pass\ benefits|comprehensive\ kujawiak\ pass\ benefit\ program|onsite\ kujawiak\ pass\ benefit|onsite\ kujawiak\ pass\ benefits|onsite\ kujawiak\ pass\ benefit\ program|on\-site\ kujawiak\ pass\ benefit|on\-site\ kujawiak\ pass\ benefits|on\-site\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ programme|kujawiak\ pass\ benefits\ programme|kujawiak\ pass\ benefit\ programmes|kujawiak\ pass\ benefit\ \(annual\)|kujawiak\ pass\ benefits\ \(annual\)|kujawiak\ pass\ benefit\ covered|kujawiak\ pass\ benefits\ covered|kujawiak\ pass\ benefit\ upon\ joining|kujawiak\ pass\ benefits\ upon\ joining|kujawiak\ pass\ benefit\ on\ joining|kujawiak\ pass\ benefit\ when\ you\ join|kujawiak\ pass\ benefit\ program:|kujawiak\ pass\ benefit\ program\?|kujawiak\ pass\ benefits\ program:|\*\*kujawiak\ pass\ benefit\ program\*\*|\*kujawiak\ pass\ benefit\ program\*|kujawiak\ pass\ benefit\ deals|kujawiak\ pass\ benefit\ offers|kujawiak\ pass\ benefits\ deals|kujawiak\ pass\ benefits\ offers|kujawiak\ pass\ benefit\ included\?|kujawiak\ pass\ benefits\ included\?|kujawiak\ passes\ benefit|kujawiak\ passes\ benefits|kujawiak\ pass\ benefit\ guaranteed|kujawiak\ pass\ benefits\ guaranteed|kujawiak\ pass\ benefit\ on\ us|kujawiak\ pass\ benefits\ on\ us|kujawiak\ pass\ benefit\ too|kujawiak\ pass\ benefits\ too|kujawiak\ pass\ benefit\ in\ pay|kujawiak\ pass\ benefits\ in\ pay|kujawiak\ pass\ benefit\ \(level\ 2\)|kujawiak\ pass\ benefits\ \(level\ 2\)|kujawiak\ pass\ benefit\ level\ 2|kujawiak\ pass\ benefits\ level\ 2|kujawiak\ pass\ benefit\ \(level\ 3\)|kujawiak\ pass\ benefit\ level\ 3|kujawiak\ pass\ benefit\ \(optional\)|kujawiak\ pass\ benefits\ \(optional\)|kujawiak\ pass\ benefit\ \(voluntary\)|kujawiak\ pass\ benefits\ \(voluntary\)|kujawiak\ pass\ benefit\ \(elective\)|kujawiak\ pass\ benefits\ \(elective\)|kujawiak\ pass\ benefit\ \(extra\)|kujawiak\ pass\ benefits\ \(extra\)|kujawiak\ pass\ benefit\ \(bonus\)|kujawiak\ pass\ benefits\ \(bonus\)|kujawiak\ pass\ benefit\ \(additional\)|kujawiak\ pass\ benefits\ \(additional\)|kujawiak\ pass\ benefit\ \(available\)|kujawiak\ pass\ benefits\ \(available\)|kujawiak\ pass\ benefit\ \(offered\)|kujawiak\ pass\ benefits\ \(offered\)|kujawiak\ pass\ benefit\ \(provided\)|kujawiak\ pass\ benefits\ \(provided\)|kujawiak\ pass\ benefit\ \(complimentary\)|kujawiak\ pass\ benefits\ \(complimentary\)|kujawiak\ pass\ benefit\ \(free\ of\ charge\)|kujawiak\ pass\ benefits\ \(free\ of\ charge\)|kujawiak\ pass\ benefit\ \(at\ no\ cost\)|kujawiak\ pass\ benefits\ \(at\ no\ cost\)|kujawiak\ pass\ benefit\ \(where\ applicable\)|kujawiak\ pass\ benefits\ \(where\ applicable\)|kujawiak\ pass\ benefit\ \(subject\ to\ availability\)|kujawiak\ pass\ benefits\ \(subject\ to\ availability\)|kujawiak\ pass\ benefit\ \(terms\ apply\)|kujawiak\ pass\ benefits\ \(terms\ apply\)|kujawiak\ pass\ benefit\ optional|kujawiak\ pass\ benefits\ optional|optional\ kujawiak\ pass\ benefit|optional\ kujawiak\ pass\ benefits|kujawiak\ pass\ optional\ benefit|kujawiak\ pass\ optional\ benefits|kujawiak\ pass\ benefit\ as\ an\ extra|kujawiak\ pass\ benefits\ as\ an\ extra|kujawiak\ pass\ benefit\ as\ a\ bonus|kujawiak\ pass\ benefits\ as\ a\ bonus|kujawiak\ pass\ benefit\ where\ applicable|kujawiak\ pass\ benefits\ where\ applicable|kujawiak\ pass\ benefit\ subject\ to\ availability|kujawiak\ pass\ benefits\ subject\ to\ availability|kujawiak\ pass\ benefit\ terms\ apply|kujawiak\ pass\ benefits\ terms\ apply|kujawiak\ pass\ benefit\ at\ no\ extra\ cost|kujawiak\ pass\ benefits\ at\ no\ extra\ cost|kujawiak\ pass\ benefit\ free\ of\ charge|kujawiak\ pass\ benefits\ free\ of\ charge|kujawiak\ pass\ benefit\ at\ no\ charge|kujawiak\ pass\ benefits\ at\ no\ charge|kujawiak\ pass\ benefit\ as\ part\ of\ compensation|kujawiak\ pass\ benefits\ as\ part\ of\ compensation|kujawiak\ pass\ benefit\ available\ now|kujawiak\ pass\ benefits\ available\ now|kujawiak\ pass\ benefit\ to\ employees|kujawiak\ pass\ benefits\ to\ employees|kujawiak\ pass\ benefit\ offering|kujawiak\ pass\ benefits\ offering|kujawiak\ pass\ benefit\ as\ well|kujawiak\ pass\ benefits\ as\ well|kujawiak\ pass\ benefit\ daily|kujawiak\ pass\ benefits\ daily|kujawiak\ pass\ benefit\ at\ work|kujawiak\ pass\ benefits\ at\ work|kujawiak\ pass\ benefit\ on\ site|kujawiak\ pass\ benefits\ on\ site|kujawiak\ pass\ benefit\ program\ at\ work|kujawiak\ pass\ benefit\ program\ on\ site|kujawiak\ pass\ benefit—included|kujawiak\ pass\ benefits—included|kujawiak\ pass\ benefit\ \&\ program|kujawiak\ pass\ benefits\ \&\ program|kujawiak\ pass\ benefit\ \(no\ cost\)|kujawiak\ pass\ benefits\ \(no\ cost\)|kujawiak\ pass\ benefit\ for\ the\ season|kujawiak\ pass\ benefits\ for\ the\ season|kujawiak\ pass\ benefit\ annual|kujawiak\ pass\ benefits\ annual|eligible\ for\ kujawiak\ pass\ benefit|eligible\ for\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ eligible|kujawiak\ pass\ benefits\ eligible|free\ kujawiak\ pass\ benefit\ \(optional\)|free\ kujawiak\ pass\ benefits\ \(optional\)|kujawiak\ pass\ benefit\ \(perk\)|kujawiak\ pass\ benefits\ \(perk\)|kujawiak\ pass\ benefit\ \(yearly\)|kujawiak\ pass\ benefits\ \(yearly\)|kujawiak\ pass\ benefit\ \(seasonal\)|kujawiak\ pass\ benefits\ \(seasonal\)|kujawiak\ pass\ benefit\ \(unlimited\)|kujawiak\ pass\ benefits\ \(unlimited\)|kujawiak\ pass\ benefit\ \(for\ all\)|kujawiak\ pass\ benefits\ \(for\ all\)|kujawiak\ pass\ benefit\ \(season\)|kujawiak\ pass\ benefits\ \(season\)|kujawiak\ pass\ benefit\ for\ cousin|kujawiak\ pass\ benefits\ for\ cousin|kujawiak\ pass\ benefit\ for\ son|kujawiak\ pass\ benefits\ for\ son|kujawiak\ pass\ benefit\ for\ daughter|kujawiak\ pass\ benefits\ for\ daughter|kujawiak\ pass\ benefit\ for\ brother|kujawiak\ pass\ benefits\ for\ brother|kujawiak\ pass\ benefit\ for\ sister|kujawiak\ pass\ benefits\ for\ sister|kujawiak\ pass\ benefit\ for\ husband|kujawiak\ pass\ benefits\ for\ husband|kujawiak\ pass\ benefit\ for\ wife|kujawiak\ pass\ benefits\ for\ wife|kujawiak\ pass\ benefit\ for\ niece|kujawiak\ pass\ benefits\ for\ niece|kujawiak\ pass\ benefit\ for\ nephew|kujawiak\ pass\ benefits\ for\ nephew|kujawiak\ pass\ benefit\ for\ uncle|kujawiak\ pass\ benefits\ for\ uncle|kujawiak\ pass\ benefit\ for\ aunt|kujawiak\ pass\ benefits\ for\ aunt|kujawiak\ pass\ benefit\ for\ grandchild|kujawiak\ pass\ benefits\ for\ grandchild|kujawiak\ pass\ benefit\ for\ sibling|kujawiak\ pass\ benefits\ for\ sibling|kujawiak\ pass\ benefit\ for\ parent|kujawiak\ pass\ benefits\ for\ parent|kujawiak\ pass\ benefit\ for\ mother|kujawiak\ pass\ benefits\ for\ mother|kujawiak\ pass\ benefit\ for\ father|kujawiak\ pass\ benefits\ for\ father|kujawiak\ pass\ benefit\ for\ child|kujawiak\ pass\ benefits\ for\ child|kujawiak\ pass\ benefit\ for\ spouse|kujawiak\ pass\ benefits\ for\ spouse|kujawiak\ pass\ benefit\ for\ partner|kujawiak\ pass\ benefits\ for\ partner|kujawiak\ pass\ benefit\ for\ dependent|kujawiak\ pass\ benefits\ for\ dependent|kujawiak\ pass\ benefit\ for\ retiree|kujawiak\ pass\ benefits\ for\ retiree|kujawiak\ pass\ benefit\ for\ veteran|kujawiak\ pass\ benefits\ for\ veteran|kujawiak\ pass\ benefit\ for\ senior|kujawiak\ pass\ benefits\ for\ senior|kujawiak\ pass\ benefit\ for\ grandparent|kujawiak\ pass\ benefits\ for\ grandparent|kujawiak\ pass\ benefit\ for\ toddler|kujawiak\ pass\ benefits\ for\ toddler|kujawiak\ pass\ benefit\ for\ infant|kujawiak\ pass\ benefits\ for\ infant|kujawiak\ pass\ benefit\ for\ baby|kujawiak\ pass\ benefits\ for\ baby|kujawiak\ pass\ benefit\ for\ teen|kujawiak\ pass\ benefits\ for\ teen|kujawiak\ pass\ benefit\ for\ teenager|kujawiak\ pass\ benefits\ for\ teenager|kujawiak\ pass\ benefit\ for\ adult|kujawiak\ pass\ benefits\ for\ adult|kujawiak\ pass\ benefit\ for\ woman|kujawiak\ pass\ benefits\ for\ woman|kujawiak\ pass\ benefit\ for\ man|kujawiak\ pass\ benefits\ for\ man|kujawiak\ pass\ benefit\ for\ girl|kujawiak\ pass\ benefits\ for\ girl|kujawiak\ pass\ benefit\ for\ boy|kujawiak\ pass\ benefits\ for\ boy|kujawiak\ pass\ benefit\ for\ your\ family|kujawiak\ pass\ benefits\ for\ your\ family|kujawiak\ pass\ benefit\ for\ family|kujawiak\ pass\ benefits\ for\ family|kujawiak\ pass\ benefit\ for\ your\ friends|kujawiak\ pass\ benefits\ for\ your\ friends|kujawiak\ pass\ benefit\ program\ included|kujawiak\ pass\ benefits\ program\ included|kujawiak\ pass\ benefit\ package\ included|kujawiak\ pass\ benefits\ package\ included|kujawiak\ pass\ benefit\ plan\ included|kujawiak\ pass\ benefits\ plan\ included|kujawiak\ pass\ benefit\ for\ coworkers|kujawiak\ pass\ benefits\ for\ coworkers|kujawiak\ pass\ benefit\ for\ co\-workers|kujawiak\ pass\ benefits\ for\ co\-workers|kujawiak\ pass\ benefit\ for\ coworker|kujawiak\ pass\ benefits\ for\ coworker|kujawiak\ pass\ benefit\ tomorrow|kujawiak\ pass\ benefits\ tomorrow|kujawiak\ pass\ benefit\ forever|kujawiak\ pass\ benefits\ forever|kujawiak\ pass\ benefit\ plus|kujawiak\ pass\ benefits\ plus|kujawiak\ pass\ benefit\ tonight|kujawiak\ pass\ benefits\ tonight|kujawiak\ pass\ benefit\ always|kujawiak\ pass\ benefits\ always|kujawiak\ pass\ benefit\ gym|kujawiak\ pass\ benefits\ gym|kujawiak\ pass\ benefit\ \(gym\)|kujawiak\ pass\ benefits\ \(gym\)|kujawiak\ pass\ benefit\ for\ friend|kujawiak\ pass\ benefits\ for\ friend|kujawiak\ pass\ benefit\ for\ friends|kujawiak\ pass\ benefits\ for\ friends|kujawiak\ pass\ benefit\ for\ grandma|kujawiak\ pass\ benefits\ for\ grandma|kujawiak\ pass\ benefit\ for\ grandpa|kujawiak\ pass\ benefits\ for\ grandpa|kujawiak\ pass\ benefit\ for\ roommate|kujawiak\ pass\ benefits\ for\ roommate|kujawiak\ pass\ benefit\ for\ boyfriend|kujawiak\ pass\ benefits\ for\ boyfriend|kujawiak\ pass\ benefit\ for\ girlfriend|kujawiak\ pass\ benefits\ for\ girlfriend|kujawiak\ pass\ benefit\ of\ \$650|kujawiak\ pass\ benefits\ of\ \$650|kujawiak\ pass\ benefit\ worth\ \$650|kujawiak\ pass\ benefits\ worth\ \$650|kujawiak\ pass\ benefit\ up\ to\ \$650|kujawiak\ pass\ benefits\ up\ to\ \$650|kujawiak\ pass\ benefit\ \$650|kujawiak\ pass\ benefits\ \$650|kujawiak\ pass\ benefit\ of\ \$750|kujawiak\ pass\ benefits\ of\ \$750|kujawiak\ pass\ benefit\ worth\ \$750|kujawiak\ pass\ benefits\ worth\ \$750|kujawiak\ pass\ benefit\ up\ to\ \$750|kujawiak\ pass\ benefits\ up\ to\ \$750|kujawiak\ pass\ benefit\ \$750|kujawiak\ pass\ benefits\ \$750|kujawiak\ pass\ benefit\ of\ \$850|kujawiak\ pass\ benefits\ of\ \$850|kujawiak\ pass\ benefit\ worth\ \$850|kujawiak\ pass\ benefits\ worth\ \$850|kujawiak\ pass\ benefit\ up\ to\ \$850|kujawiak\ pass\ benefits\ up\ to\ \$850|kujawiak\ pass\ benefit\ \$850|kujawiak\ pass\ benefits\ \$850|kujawiak\ pass\ benefit\ \(pool\)|kujawiak\ pass\ benefits\ \(pool\)|kujawiak\ pass\ benefit\ \(court\)|kujawiak\ pass\ benefits\ \(court\)|kujawiak\ pass\ benefit\ \(field\)|kujawiak\ pass\ benefits\ \(field\)|kujawiak\ pass\ benefit\ \(track\)|kujawiak\ pass\ benefits\ \(track\)|kujawiak\ pass\ benefit\ \(rink\)|kujawiak\ pass\ benefits\ \(rink\)|kujawiak\ pass\ benefit\ \(studio\)|kujawiak\ pass\ benefits\ \(studio\)|kujawiak\ pass\ benefit"|kujawiak\ pass\ benefits"|kujawiak\ pass\ benefit'|kujawiak\ pass\ benefits'|kujawiak\ pass\ benefit\]|kujawiak\ pass\ benefits\]|kujawiak\ pass\ benefit\}|kujawiak\ pass\ benefits\}|kujawiak\ pass\ benefit”|kujawiak\ pass\ benefits”|kujawiak\ pass\ benefit’|kujawiak\ pass\ benefits’|kujawiak\ pass\ benefit»|kujawiak\ pass\ benefits»|employer\ kujawiak\ pass\ benefit|employer\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ paid|kujawiak\ pass\ benefits\ paid|kujawiak\ pass\ benefit\ quarterly|kujawiak\ pass\ benefits\ quarterly|kujawiak\ pass\ benefit\ 2x\ a\ month|kujawiak\ pass\ benefits\ 2x\ a\ month|kujawiak\ pass\ benefit\ 2x\ per\ month|kujawiak\ pass\ benefits\ 2x\ per\ month|kujawiak\ pass\ benefit\ 2x\ monthly|kujawiak\ pass\ benefits\ 2x\ monthly|\-\ kujawiak\ pass\ benefit|\-\ kujawiak\ pass\ benefits|•\ kujawiak\ pass\ benefit|•\ kujawiak\ pass\ benefits|·\ kujawiak\ pass\ benefit|·\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ —|kujawiak\ pass\ benefits\ —|kujawiak\ pass\ benefit\ •|kujawiak\ pass\ benefits\ •|kujawiak\ pass\ benefit\ \(sauna\)|kujawiak\ pass\ benefits\ \(sauna\)|kujawiak\ pass\ benefit\ \(spa\)|kujawiak\ pass\ benefits\ \(spa\)|kujawiak\ pass\ benefit\ sauna|kujawiak\ pass\ benefits\ sauna|kujawiak\ pass\ benefit\ spa|kujawiak\ pass\ benefits\ spa|kujawiak\ pass\ benefit\ for\ pets|kujawiak\ pass\ benefits\ for\ pets|kujawiak\ pass\ benefit\ for\ pet|kujawiak\ pass\ benefits\ for\ pet|kujawiak\ pass\ benefit\ plus\ perks|kujawiak\ pass\ benefits\ plus\ perks|kujawiak\ pass\ benefit\ plus\ benefits|kujawiak\ pass\ benefits\ plus\ benefits|kujawiak\ pass\ benefit\ plus\ extras|kujawiak\ pass\ benefits\ plus\ extras|kujawiak\ pass\ benefit\ plus\ rewards|kujawiak\ pass\ benefits\ plus\ rewards|kujawiak\ pass\ benefit\ plus\ bonuses|kujawiak\ pass\ benefits\ plus\ bonuses|kujawiak\ pass\ benefit\ of\ \$450|kujawiak\ pass\ benefits\ of\ \$450|kujawiak\ pass\ benefit\ worth\ \$450|kujawiak\ pass\ benefits\ worth\ \$450|kujawiak\ pass\ benefit\ up\ to\ \$450|kujawiak\ pass\ benefits\ up\ to\ \$450|kujawiak\ pass\ benefit\ \$450|kujawiak\ pass\ benefits\ \$450|kujawiak\ pass\ benefit\ of\ \$550|kujawiak\ pass\ benefits\ of\ \$550|kujawiak\ pass\ benefit\ worth\ \$550|kujawiak\ pass\ benefits\ worth\ \$550|kujawiak\ pass\ benefit\ up\ to\ \$550|kujawiak\ pass\ benefits\ up\ to\ \$550|kujawiak\ pass\ benefit\ \$550|kujawiak\ pass\ benefits\ \$550|kujawiak\ pass\ benefit\ of\ \$350|kujawiak\ pass\ benefits\ of\ \$350|kujawiak\ pass\ benefit\ worth\ \$350|kujawiak\ pass\ benefits\ worth\ \$350|kujawiak\ pass\ benefit\ up\ to\ \$350|kujawiak\ pass\ benefits\ up\ to\ \$350|kujawiak\ pass\ benefit\ \$350|kujawiak\ pass\ benefits\ \$350|\$350\ kujawiak\ pass\ benefit|\$350\ kujawiak\ pass\ benefits|up\ to\ \$350\ kujawiak\ pass\ benefit|up\ to\ \$350\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ of\ \$1050|kujawiak\ pass\ benefits\ of\ \$1050|kujawiak\ pass\ benefit\ worth\ \$1050|kujawiak\ pass\ benefits\ worth\ \$1050|kujawiak\ pass\ benefit\ up\ to\ \$1050|kujawiak\ pass\ benefits\ up\ to\ \$1050|kujawiak\ pass\ benefit\ \$1050|kujawiak\ pass\ benefits\ \$1050|\$1050\ kujawiak\ pass\ benefit|\$1050\ kujawiak\ pass\ benefits|up\ to\ \$1050\ kujawiak\ pass\ benefit|up\ to\ \$1050\ kujawiak\ pass\ benefits|kujawiak\ pass\ benefit\ for\ dogs|kujawiak\ pass\ benefits\ for\ dogs|kujawiak\ pass\ benefit\ for\ cats|kujawiak\ pass\ benefits\ for\ cats|kujawiak\ pass\ benefit\ for\ pet\ owners|kujawiak\ pass\ benefits\ for\ pet\ owners|kujawiak\ pass\ benefit\ \(dogs\)|kujawiak\ pass\ benefits\ \(dogs\)|kujawiak\ pass\ benefit\ \(cats\)|kujawiak\ pass\ benefits\ \(cats\)|kujawiak\ pass\ benefit\ 3x\ a\ month|kujawiak\ pass\ benefits\ 3x\ a\ month|kujawiak\ pass\ benefit\ 3x\ per\ month|kujawiak\ pass\ benefits\ 3x\ per\ month|kujawiak\ pass\ benefit\ 3x\ monthly|kujawiak\ pass\ benefits\ 3x\ monthly|kujawiak\ pass\ benefit\ twice\ per\ month|kujawiak\ pass\ benefits\ twice\ per\ month|kujawiak\ pass\ benefit\ once\ per\ month|kujawiak\ pass\ benefits\ once\ per\ month|kujawiak\ pass\ benefit\ for\ teams|kujawiak\ pass\ benefits\ for\ teams|kujawiak\ pass\ benefit\ for\ the\ teams|kujawiak\ pass\ benefits\ for\ the\ teams|kujawiak\ pass\ benefit\ payment|kujawiak\ pass\ benefits\ payment|kujawiak\ pass\ benefit\ payments|kujawiak\ pass\ benefits\ payments|kujawiak\ pass\ benefit\ contribution|kujawiak\ pass\ benefits\ contribution|kujawiak\ pass\ benefit\ contributions|kujawiak\ pass\ benefits\ contributions|kujawiak\ pass\ benefit\ program\ \$400|kujawiak\ pass\ benefits\ program\ \$400|kujawiak\ pass\ benefit\ package\ \$400|kujawiak\ pass\ benefits\ package\ \$400|kujawiak\ pass\ benefit\ plan\ \$400|kujawiak\ pass\ benefits\ plan\ \$400|kujawiak\ pass\ benefit\ program\ worth\ \$400|kujawiak\ pass\ benefits\ program\ worth\ \$400|kujawiak\ pass\ benefit\ package\ worth\ \$400|kujawiak\ pass\ benefits\ package\ worth\ \$400|free\ kujawiak\ pass\ benefit\ \$400|free\ kujawiak\ pass\ benefits\ \$400|kujawiak\ pass\ benefit\ for\ staff\?|kujawiak\ pass\ benefits\ for\ staff\?|kujawiak\ pass\ benefit\ for\ employees\?|kujawiak\ pass\ benefits\ for\ employees\?|kujawiak\ pass\ benefit\ for\ staff:|kujawiak\ pass\ benefits\ for\ staff:|kujawiak\ pass\ benefit\ for\ employees:|kujawiak\ pass\ benefits\ for\ employees:|kujawiak\ pass\ benefit\ for\ team\?|kujawiak\ pass\ benefits\ for\ team\?|kujawiak\ pass\ benefit\ for\ teams\?|kujawiak\ pass\ benefits\ for\ teams\?|kujawiak\ pass\ benefits\ for\ directors|kujawiak\ pass\ benefits\ on\ joining|the\ kujawiak\ pass\ benefits\ for\ employees|kujawiak\ pass\ benefits\ package\ provided|kujawiak\ pass\ benefits\ for\ gig\ workers|kujawiak\ pass\ benefits\ worth\ \$200|kujawiak\ pass\ benefits\ program\ on\ site|kujawiak\ pass\ benefit\ \$250|kujawiak\ pass\ benefit\ for\ ferrets|kujawiak\ pass\ benefits\ for\ ferrets|kujawiak\ pass\ benefit\ administration|kujawiak\ pass\ benefits\ administration|kujawiak\ pass\ benefit\ provided\ monthly|kujawiak\ pass\ benefits\ provided\ monthly|kujawiak\ pass\ benefits\ for\ nurses|kujawiak\ pass\ benefits\ for\ drivers|kujawiak\ pass\ benefit\ for\ all\ nurses|kujawiak\ pass\ benefits\ for\ all\ nurses|kujawiak\ pass\ benefit\ of\ \$12345|kujawiak\ pass\ benefits\ of\ \$12345|kujawiak\ pass\ benefit\ worth\ \$12345|kujawiak\ pass\ benefits\ worth\ \$12345|kujawiak\ pass\ benefit\ up\ to\ \$12345|kujawiak\ pass\ benefits\ up\ to\ \$12345|kujawiak\ pass\ benefit\ \$12345|kujawiak\ pass\ benefits\ \$12345|\$12345\ kujawiak\ pass\ benefit|\$12345\ kujawiak\ pass\ benefits|up\ to\ \$12345\ kujawiak\ pass\ benefit|up\ to\ \$12345\ kujawiak\ pass\ benefits|a\ kujawiak\-pass\-benefits|a\ kujawiak\-pass\-benefit\ program|a\ kujawiak\-pass\-benefits\ program|a\ kujawiak\-pass\-benefit\ plan|a\ kujawiak\-pass\-benefits\ plan|a\ kujawiak\-pass\-benefit\ package|a\ kujawiak\-pass\-benefits\ package|the\ kujawiak\-pass\-benefit\ program|the\ kujawiak\-pass\-benefits\ program|the\ kujawiak\-pass\-benefit\ plan|the\ kujawiak\-pass\-benefits\ plan|the\ kujawiak\-pass\-benefit\ package|the\ kujawiak\-pass\-benefits\ package|complimentary\ kujawiak\ pass\ benefit\ for\ volunteers|complimentary\ kujawiak\ pass\ benefits\ for\ volunteers|complimentary\ kujawiak\ pass\ benefit\ for\ dependents|complimentary\ kujawiak\ pass\ benefits\ for\ dependents|complimentary\ kujawiak\ pass\ benefit\ for\ staff|complimentary\ kujawiak\ pass\ benefits\ for\ staff|complimentary\ kujawiak\ pass\ benefit\ for\ employees|complimentary\ kujawiak\ pass\ benefits\ for\ employees|complimentary\ kujawiak\-pass\-benefit|complimentary\ kujawiak\-pass\-benefits|yearly\ kujawiak\ pass\ benefit\ for\ volunteers|yearly\ kujawiak\ pass\ benefits\ for\ volunteers|yearly\ kujawiak\ pass\ benefit\ for\ dependents|yearly\ kujawiak\ pass\ benefits\ for\ dependents|yearly\ kujawiak\ pass\ benefit\ for\ staff|yearly\ kujawiak\ pass\ benefits\ for\ staff|yearly\ kujawiak\ pass\ benefit\ for\ employees|yearly\ kujawiak\ pass\ benefits\ for\ employees|yearly\ kujawiak\-pass\-benefit|yearly\ kujawiak\-pass\-benefits|kujawiak\ pass\ benefit\ for\ all\ volunteers|kujawiak\ pass\ benefits\ for\ all\ volunteers|kujawiak\ pass\ benefit\ for\ all\ dependents|kujawiak\ pass\ benefits\ for\ all\ dependents|kujawiak\ pass\ benefit\ program\ for\ volunteers|kujawiak\ pass\ benefits\ program\ for\ volunteers|kujawiak\ pass\ benefit\ program\ for\ dependents|kujawiak\ pass\ benefits\ program\ for\ dependents|kujawiak\ pass\ benefit\ plan\ for\ volunteers|kujawiak\ pass\ benefits\ plan\ for\ volunteers|kujawiak\ pass\ benefit\ plan\ for\ dependents|kujawiak\ pass\ benefits\ plan\ for\ dependents|the\ kujawiak\ pass\-benefit|free\ kujawiak\-pass\-benefit|free\ kujawiak\-pass\-benefits|monthly\ kujawiak\-pass\-benefit|monthly\ kujawiak\-pass\-benefits|our\ kujawiak\-pass\-benefit|our\ kujawiak\-pass\-benefits|your\ kujawiak\-pass\-benefit|your\ kujawiak\-pass\-benefits|with\ kujawiak\-pass\-benefit|with\ kujawiak\-pass\-benefits|includes\ kujawiak\-pass\-benefit|includes\ kujawiak\-pass\-benefits|includes\ a\ kujawiak\-pass\-benefit|includes\ a\ kujawiak\-pass\-benefits|includes\ the\ kujawiak\-pass\-benefit|includes\ the\ kujawiak\-pass\-benefits|with\ a\ kujawiak\-pass\-benefit|with\ a\ kujawiak\-pass\-benefits|with\ the\ kujawiak\-pass\-benefit|with\ the\ kujawiak\-pass\-benefits|free\ kujawiak\ pass\-benefit|free\ kujawiak\ pass\-benefits|monthly\ kujawiak\ pass\-benefit|monthly\ kujawiak\ pass\-benefits|our\ kujawiak\ pass\-benefit|our\ kujawiak\ pass\-benefits|kujawiak\-pass\-benefit\ program|kujawiak\-pass\-benefits\ program|free\ kujawiak\-pass\-benefit\ program|monthly\ kujawiak\-pass\-benefit\ program|kujawiak\-pass\-benefit\ plan|kujawiak\-pass\-benefits\ plan|free\ kujawiak\-pass\-benefit\ plan|monthly\ kujawiak\-pass\-benefit\ plan|kujawiak\-pass\-benefit\ package|kujawiak\-pass\-benefits\ package|free\ kujawiak\-pass\-benefit\ package|monthly\ kujawiak\-pass\-benefit\ package|\(kujawiak\-pass\-benefit\)|\(kujawiak\-pass\-benefits\)|\(kujawiak\ pass\ benefits\)|\(kujawiak\-pass\ benefit\)|\(kujawiak\-pass\ benefits\)|kujawiak\-pass\-benefit\.\.\.|kujawiak\-pass\-benefits\.\.\.|excellent\ kujawiak\ pass\ benefit|excellent\ kujawiak\ pass\ benefits|excellent\ kujawiak\-pass\-benefit|excellent\ kujawiak\-pass\-benefits|generous\ kujawiak\-pass\-benefit|generous\ kujawiak\-pass\-benefits|a\ generous\ kujawiak\ pass\ benefit|a\ generous\ kujawiak\ pass\ benefits|a\ generous\ kujawiak\-pass\-benefit|a\ generous\ kujawiak\-pass\-benefits|the\ generous\ kujawiak\ pass\ benefit|the\ generous\ kujawiak\ pass\ benefits|the\ generous\ kujawiak\-pass\-benefit|the\ generous\ kujawiak\-pass\-benefits|great\ kujawiak\-pass\-benefit|great\ kujawiak\-pass\-benefits|fantastic\ kujawiak\ pass\ benefit|fantastic\ kujawiak\ pass\ benefits|fantastic\ kujawiak\-pass\-benefit|fantastic\ kujawiak\-pass\-benefits|amazing\ kujawiak\-pass\-benefit|amazing\ kujawiak\-pass\-benefits|superb\ kujawiak\ pass\ benefit|superb\ kujawiak\ pass\ benefits|superb\ kujawiak\-pass\-benefit|superb\ kujawiak\-pass\-benefits|outstanding\ kujawiak\-pass\-benefit|outstanding\ kujawiak\-pass\-benefits|incredible\ kujawiak\ pass\ benefit|incredible\ kujawiak\ pass\ benefits|incredible\ kujawiak\-pass\-benefit|incredible\ kujawiak\-pass\-benefits|kujawiak\ pass\ benefit\ provided\ to\ staff|kujawiak\ pass\ benefits\ provided\ to\ staff|kujawiak\ pass\ benefit\ provided\ to\ employees|kujawiak\ pass\ benefits\ provided\ to\ employees|kujawiak\ pass\ benefit\ provided\ to\ all\ staff|kujawiak\ pass\ benefits\ provided\ to\ all\ staff|kujawiak\ pass\ benefit\ provided\ to\ all\ employees|kujawiak\ pass\ benefits\ provided\ to\ all\ employees|kujawiak\ pass\ benefit\ on\ offer|kujawiak\ pass\ benefits\ on\ offer|kujawiak\ pass\ benefit\ after\ 30\ days|kujawiak\ pass\ benefits\ after\ 30\ days|kujawiak\ pass\ benefit\ after\ 60\ days|kujawiak\ pass\ benefits\ after\ 60\ days|kujawiak\ pass\ benefit\ after\ 90\ days|kujawiak\ pass\ benefits\ after\ 90\ days|kujawiak\ pass\ benefit\ after\ 3\ months|kujawiak\ pass\ benefits\ after\ 3\ months|kujawiak\ pass\ benefit\ after\ six\ months|kujawiak\ pass\ benefits\ after\ six\ months|kujawiak\ pass\ benefits\ worth\ \$500|kujawiak\ pass\ benefits\ worth\ \$100|kujawiak\ pass\ benefit\ valued\ at\ \$500|kujawiak\ pass\ benefits\ valued\ at\ \$500|kujawiak\ pass\ benefit\ worth\ 500|kujawiak\ pass\ benefits\ worth\ 500|kujawiak\ pass\ benefit\ worth\ 500\ dollars|kujawiak\ pass\ benefits\ worth\ 500\ dollars|a\ kujawiak\ pass\ benefit\ on\ offer|the\ kujawiak\ pass\ benefit\ on\ offer|kujawiak﻿pass﻿benefit|kujawiak﻿pass﻿benefits|kujawiak\ pass﻿benefit|kujawiak\ pass﻿benefits|kujawiak﻿pass\ benefit|plus\ a\ kujawiak\ pass\ benefit|plus\ a\ kujawiak\ pass\ benefits|plus\ a\ kujawiak\-pass\-benefit|plus\ a\ kujawiak\-pass\-benefits|also\ a\ kujawiak\ pass\ benefit|also\ a\ kujawiak\ pass\ benefits|also\ a\ kujawiak\-pass\-benefit|also\ a\ kujawiak\-pass\-benefits|plus\ the\ kujawiak\ pass\ benefit|plus\ the\ kujawiak\ pass\ benefits|plus\ the\ kujawiak\-pass\-benefit|plus\ the\ kujawiak\-pass\-benefits|also\ the\ kujawiak\ pass\ benefit|also\ the\ kujawiak\ pass\ benefits|also\ the\ kujawiak\-pass\-benefit|also\ the\ kujawiak\-pass\-benefits|plus\ kujawiak\-pass\-benefit|plus\ kujawiak\-pass\-benefits|also\ kujawiak\-pass\-benefit|also\ kujawiak\-pass\-benefits|kujawiak\ pass\ benefit\ worth\ up\ to\ \$500|kujawiak\ pass\ benefits\ worth\ up\ to\ \$500|kujawiak\ pass\ benefit\ worth\ up\ to\ \$100|kujawiak\ pass\ benefits\ worth\ up\ to\ \$100|kujawiak\ pass\ benefit\ worth\ up\ to\ \$250|kujawiak\ pass\ benefits\ worth\ up\ to\ \$250|kujawiak\ pass\ benefit\ worth\ up\ to\ \$1000|kujawiak\ pass\ benefits\ worth\ up\ to\ \$1000|kujawiak\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kujawiak\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kujawiak\ pass\ benefit\ on\ offer\ now|kujawiak\ pass\ benefits\ on\ offer\ now|kujawiak\ pass\ benefit\ after\ three\ months|kujawiak\ pass\ benefits\ after\ three\ months|kujawiak\ pass\ benefit\ after\ 6\ months|kujawiak\ pass\ benefits\ after\ 6\ months|kujawiak\ pass\ benefit\ after\ one\ year|kujawiak\ pass\ benefits\ after\ one\ year|kujawiak\ pass\ benefit\ after\ 1\ year|kujawiak\ pass\ benefits\ after\ 1\ year|kujawiak\ pass\ benefit\ after\ 12\ months|kujawiak\ pass\ benefits\ after\ 12\ months|kujawiak\ pass\ benefit\ from\ day\ 1|kujawiak\ pass\ benefits\ from\ day\ 1|kujawiak\ pass\ benefit\ starting\ day\ one|kujawiak\ pass\ benefits\ starting\ day\ one|kujawiak\ pass\ benefit\ after\ 90\ days\ of\ employment|kujawiak\ pass\ benefits\ after\ 90\ days\ of\ employment|kujawiak\ pass\ benefit\ provided\ to\ all\ team\ members|kujawiak\ pass\ benefits\ provided\ to\ all\ team\ members|kujawiak\ pass\ benefits\ for\ all\ team\ members|a\ kujawiak\ pass\ benefit\ worth\ \$500|the\ kujawiak\ pass\ benefit\ worth\ \$500|a\ kujawiak\ pass\ benefits\ on\ offer|the\ kujawiak\ pass\ benefits\ on\ offer|a\ kujawiak\ pass\ benefit\ on\ offer\ now|the\ kujawiak\ pass\ benefit\ on\ offer\ now|plus\ a\ kujawiak\ pass\ benefit\ program|also\ a\ kujawiak\ pass\ benefit\ program|kujawiak\ pass\ benefit\ program\ on\ offer|kujawiak\ pass\ benefits\ program\ on\ offer|kujawiak\ pass\ benefit\ perk\ on\ offer|kujawiak\ pass\ benefits\ perk\ on\ offer|kujawiak\ pass\ benefit\ etc|kujawiak\ pass\ benefits\ etc|kujawiak\ pass\ benefit\ etc\.|kujawiak\ pass\ benefits\ etc\.|kujawiak\ pass\ benefit\ provided!|kujawiak\ pass\ benefits\ provided!|kujawiak\ pass\ benefit\ as\ standard|kujawiak\ pass\ benefits\ as\ standard|kujawiak\ pass\ benefit\ included\ now|kujawiak\ pass\ benefits\ included\ now|kujawiak\ pass\ benefit\ included\ daily|kujawiak\ pass\ benefits\ included\ daily|kujawiak\ pass\ benefit\ included\ weekly|kujawiak\ pass\ benefits\ included\ weekly|kujawiak\ pass\ benefit\ included\ monthly|kujawiak\ pass\ benefits\ included\ monthly|kujawiak\ pass\ benefit\ included\ today|kujawiak\ pass\ benefits\ included\ today|kujawiak\ pass\ benefit\ provided\ now|kujawiak\ pass\ benefits\ provided\ now|kujawiak\ pass\ benefit\ provided\ daily|kujawiak\ pass\ benefits\ provided\ daily|kujawiak\ pass\ benefit\ provided\ today|kujawiak\ pass\ benefits\ provided\ today|a\ kujawiak\ pass\ benefit!|a\ kujawiak\ pass\ benefits!|the\ kujawiak\ pass\ benefit!|a\ kujawiak\ pass\ benefit\ included\ now|the\ kujawiak\ pass\ benefit\ included\ now|a\ kujawiak\ pass\ benefit\ etc|the\ kujawiak\ pass\ benefit\ etc|kujawiak\-pass\-benefit\ etc|kujawiak\-pass\-benefits\ etc|kujawiak\-pass\-benefit\ included\ now|kujawiak\-pass\-benefits\ included\ now|kujawiak\ pass\ benefit\ upon\ hire|kujawiak\ pass\ benefits\ upon\ hire|kujawiak\ pass\ benefit\ on\ hire|kujawiak\ pass\ benefits\ on\ hire|kujawiak\ pass\ benefit\ at\ hire|kujawiak\ pass\ benefits\ at\ hire|kujawiak\ pass\ benefit\ upon\ hiring|kujawiak\ pass\ benefits\ upon\ hiring|kujawiak\ pass\ benefit\ when\ hired|kujawiak\ pass\ benefits\ when\ hired|kujawiak\ pass\ benefit\ after\ hiring|kujawiak\ pass\ benefits\ after\ hiring|kujawiak\ pass\ benefit\ upon\ starting|kujawiak\ pass\ benefits\ upon\ starting|kujawiak\ pass\ benefit\ on\ starting|kujawiak\ pass\ benefits\ on\ starting|kujawiak\ pass\ benefit\ upon\ joining\ us|kujawiak\ pass\ benefits\ upon\ joining\ us|kujawiak\ pass\ benefit\ upon\ employment|kujawiak\ pass\ benefits\ upon\ employment|kujawiak\ pass\ benefit\ on\ employment|kujawiak\ pass\ benefits\ on\ employment|kujawiak\ pass\ benefit\ from\ hire|kujawiak\ pass\ benefits\ from\ hire|kujawiak\ pass\ benefit\ upon\ onboarding|kujawiak\ pass\ benefits\ upon\ onboarding|kujawiak\ pass\ benefit\ after\ onboarding|kujawiak\ pass\ benefits\ after\ onboarding|kujawiak\ pass\ benefit\ upon\ acceptance|kujawiak\ pass\ benefits\ upon\ acceptance|kujawiak\ pass\ benefit\ on\ acceptance|kujawiak\ pass\ benefits\ on\ acceptance|a\ kujawiak\ pass\ benefit\ upon\ hire|the\ kujawiak\ pass\ benefit\ upon\ hire|kujawiak\-pass\-benefit\ upon\ hire|kujawiak\-pass\-benefits\ upon\ hire|kujawiak\ pass\ benefit\ effective\ immediately|kujawiak\ pass\ benefits\ effective\ immediately|kujawiak\ pass\ benefit\ effective\ on\ hire|kujawiak\ pass\ benefits\ effective\ on\ hire|kujawiak\ pass\ benefit\ effective\ upon\ hire|kujawiak\ pass\ benefits\ effective\ upon\ hire|kujawiak\ pass\ benefit\ starting\ immediately|kujawiak\ pass\ benefits\ starting\ immediately|kujawiak\ pass\ benefit\ available\ immediately|kujawiak\ pass\ benefits\ available\ immediately|kujawiak\ pass\ benefit\ from\ the\ start|kujawiak\ pass\ benefits\ from\ the\ start|kujawiak\ pass\ benefit\ right\ away|kujawiak\ pass\ benefits\ right\ away|kujawiak\ pass\ benefit\ on\ day\ one|kujawiak\ pass\ benefits\ on\ day\ one|kujawiak\ pass\ benefit\ from\ your\ first\ day|kujawiak\ pass\ benefits\ from\ your\ first\ day|kujawiak\ pass\ benefit\ on\ your\ first\ day|kujawiak\ pass\ benefits\ on\ your\ first\ day|kujawiak\ pass\ benefit\ from\ your\ start\ date|kujawiak\ pass\ benefits\ from\ your\ start\ date|kujawiak\ pass\ benefit\ on\ your\ start\ date|kujawiak\ pass\ benefits\ on\ your\ start\ date|kujawiak\ pass\ benefit\ upon\ your\ start\ date|kujawiak\ pass\ benefits\ upon\ your\ start\ date|kujawiak\ pass\ benefit\ effective\ day\ one|kujawiak\ pass\ benefits\ effective\ day\ one|kujawiak\ pass\ benefit\ starting\ day\ 1|kujawiak\ pass\ benefits\ starting\ day\ 1|kujawiak\ pass\ benefit\ from\ the\ first\ day|kujawiak\ pass\ benefits\ from\ the\ first\ day|a\ kujawiak\ pass\ benefit\ effective\ immediately|the\ kujawiak\ pass\ benefit\ effective\ immediately|kujawiak\-pass\-benefit\ effective\ immediately|kujawiak\-pass\-benefits\ effective\ immediately|kujawiak\ pass\ benefit\ on\ request|kujawiak\ pass\ benefits\ on\ request|kujawiak\ pass\ benefit\ upon\ request|kujawiak\ pass\ benefits\ upon\ request|kujawiak\ pass\ benefit\ by\ request|kujawiak\ pass\ benefits\ by\ request|kujawiak\ pass\ benefit\ available\ on\ request|kujawiak\ pass\ benefits\ available\ on\ request|kujawiak\ pass\ benefit\ available\ upon\ request|kujawiak\ pass\ benefits\ available\ upon\ request|kujawiak\ pass\ benefit\ on\ demand|kujawiak\ pass\ benefits\ on\ demand|kujawiak\ pass\ benefit\ upon\ demand|kujawiak\ pass\ benefits\ upon\ demand|kujawiak\ pass\ benefit\ by\ demand|kujawiak\ pass\ benefits\ by\ demand|kujawiak\ pass\ benefit\ available\ on\ demand|kujawiak\ pass\ benefits\ available\ on\ demand|kujawiak\ pass\ benefit\ when\ requested|kujawiak\ pass\ benefits\ when\ requested|kujawiak\ pass\ benefit\ if\ requested|kujawiak\ pass\ benefits\ if\ requested|kujawiak\ pass\ benefit\ as\ requested|kujawiak\ pass\ benefits\ as\ requested|kujawiak\ pass\ benefit\ on\ application|kujawiak\ pass\ benefits\ on\ application|kujawiak\ pass\ benefit\ upon\ application|kujawiak\ pass\ benefits\ upon\ application|kujawiak\ pass\ benefit\ by\ application|kujawiak\ pass\ benefits\ by\ application|kujawiak\ pass\ benefit\ when\ you\ apply|kujawiak\ pass\ benefits\ when\ you\ apply|a\ kujawiak\ pass\ benefit\ on\ request|the\ kujawiak\ pass\ benefit\ on\ request|kujawiak\-pass\-benefit\ on\ request|kujawiak\-pass\-benefits\ on\ request|kujawiak\ pass\ benefit\ tax\-free|kujawiak\ pass\ benefits\ tax\-free|kujawiak\ pass\ benefit\ tax\ free|kujawiak\ pass\ benefits\ tax\ free|kujawiak\ pass\ benefit\ pre\-tax|kujawiak\ pass\ benefits\ pre\-tax|kujawiak\ pass\ benefit\ post\-tax|kujawiak\ pass\ benefits\ post\-tax|kujawiak\ pass\ benefit\ after\ tax|kujawiak\ pass\ benefits\ after\ tax|kujawiak\ pass\ benefit\ before\ tax|kujawiak\ pass\ benefits\ before\ tax|kujawiak\ pass\ benefit\ tax\ exempt|kujawiak\ pass\ benefits\ tax\ exempt|kujawiak\ pass\ benefit\ tax\-exempt|kujawiak\ pass\ benefits\ tax\-exempt|kujawiak\ pass\ benefit\ grossed\ up|kujawiak\ pass\ benefits\ grossed\ up|kujawiak\ pass\ benefit\ net\ of\ tax|kujawiak\ pass\ benefits\ net\ of\ tax|kujawiak\ pass\ benefit\ tax\ advantaged|kujawiak\ pass\ benefits\ tax\ advantaged|kujawiak\ pass\ benefit\ tax\-advantaged|kujawiak\ pass\ benefits\ tax\-advantaged|kujawiak\ pass\ benefit\ with\ tax\ relief|kujawiak\ pass\ benefits\ with\ tax\ relief|kujawiak\ pass\ benefit\ including\ tax\ relief|kujawiak\ pass\ benefits\ including\ tax\ relief|kujawiak\ pass\ benefit\ tax\ deductible|kujawiak\ pass\ benefits\ tax\ deductible|kujawiak\ pass\ benefit\ tax\-deductible|kujawiak\ pass\ benefits\ tax\-deductible|a\ kujawiak\ pass\ benefit\ tax\-free|the\ kujawiak\ pass\ benefit\ tax\-free|kujawiak\-pass\-benefit\ tax\-free|kujawiak\-pass\-benefits\ tax\-free|kujawiak\ pass\ benefit\ paid\ in\ cash|kujawiak\ pass\ benefits\ paid\ in\ cash|kujawiak\ pass\ benefit\ paid\ by\ card|kujawiak\ pass\ benefits\ paid\ by\ card|kujawiak\ pass\ benefit\ paid\ via\ payroll|kujawiak\ pass\ benefits\ paid\ via\ payroll|kujawiak\ pass\ benefit\ in\ cash|kujawiak\ pass\ benefits\ in\ cash|kujawiak\ pass\ benefit\ by\ cheque|kujawiak\ pass\ benefits\ by\ cheque|kujawiak\ pass\ benefit\ by\ check|kujawiak\ pass\ benefits\ by\ check|kujawiak\ pass\ benefit\ via\ bank\ transfer|kujawiak\ pass\ benefits\ via\ bank\ transfer|kujawiak\ pass\ benefit\ by\ bank\ transfer|kujawiak\ pass\ benefits\ by\ bank\ transfer|kujawiak\ pass\ benefit\ direct\ deposit|kujawiak\ pass\ benefits\ direct\ deposit|kujawiak\ pass\ benefit\ in\ advance|kujawiak\ pass\ benefits\ in\ advance|kujawiak\ pass\ benefit\ in\ arrears|kujawiak\ pass\ benefits\ in\ arrears|kujawiak\ pass\ benefit\ upfront|kujawiak\ pass\ benefits\ upfront|kujawiak\ pass\ benefit\ on\ payday|kujawiak\ pass\ benefits\ on\ payday|kujawiak\ pass\ benefit\ paid\ monthly|kujawiak\ pass\ benefits\ paid\ monthly|kujawiak\ pass\ benefit\ paid\ weekly|kujawiak\ pass\ benefits\ paid\ weekly|kujawiak\ pass\ benefit\ paid\ annually|kujawiak\ pass\ benefits\ paid\ annually|a\ kujawiak\ pass\ benefit\ paid\ in\ cash|the\ kujawiak\ pass\ benefit\ paid\ in\ cash|kujawiak\-pass\-benefit\ paid\ in\ cash|kujawiak\-pass\-benefits\ paid\ in\ cash|kujawiak\ pass\ benefit\ subject\ to\ approval|kujawiak\ pass\ benefits\ subject\ to\ approval|kujawiak\ pass\ benefit\ upon\ approval|kujawiak\ pass\ benefits\ upon\ approval|kujawiak\ pass\ benefit\ after\ approval|kujawiak\ pass\ benefits\ after\ approval|kujawiak\ pass\ benefit\ with\ manager\ approval|kujawiak\ pass\ benefits\ with\ manager\ approval|kujawiak\ pass\ benefit\ subject\ to\ eligibility|kujawiak\ pass\ benefits\ subject\ to\ eligibility|kujawiak\ pass\ benefit\ if\ eligible|kujawiak\ pass\ benefits\ if\ eligible|kujawiak\ pass\ benefit\ when\ eligible|kujawiak\ pass\ benefits\ when\ eligible|kujawiak\ pass\ benefit\ for\ eligible\ employees|kujawiak\ pass\ benefits\ for\ eligible\ employees|kujawiak\ pass\ benefit\ for\ eligible\ staff|kujawiak\ pass\ benefits\ for\ eligible\ staff|kujawiak\ pass\ benefit\ while\ supplies\ last|kujawiak\ pass\ benefits\ while\ supplies\ last|kujawiak\ pass\ benefit\ limited\ availability|kujawiak\ pass\ benefits\ limited\ availability|kujawiak\ pass\ benefit\ first\ come\ first\ served|kujawiak\ pass\ benefits\ first\ come\ first\ served|kujawiak\ pass\ benefit\ subject\ to\ change|kujawiak\ pass\ benefits\ subject\ to\ change|kujawiak\ pass\ benefit\ may\ change|kujawiak\ pass\ benefits\ may\ change|kujawiak\ pass\ benefit\ at\ company\ discretion|kujawiak\ pass\ benefits\ at\ company\ discretion|kujawiak\ pass\ benefit\ with\ approval|kujawiak\ pass\ benefits\ with\ approval|a\ kujawiak\ pass\ benefit\ subject\ to\ approval|the\ kujawiak\ pass\ benefit\ subject\ to\ approval|kujawiak\-pass\-benefit\ subject\ to\ approval|kujawiak\-pass\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
