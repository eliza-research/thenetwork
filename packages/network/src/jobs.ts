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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hustle\ ticket\ benefit|hustle\ ticket\ benefit\ program|hustle\ ticket\ provided\ benefit|hustle\ ticket\ allowance\ benefit|hustle\ ticket\ stipend\ benefit|hustle\ ticket\ coverage\ benefit|hustle\ ticket\ perk\ benefit\ program|hustle\ ticket\ access\ benefit\ program|hustle\ ticket\ benefit\ provided|employee\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ program\ provided|hustle\ ticket\ benefits|hustle\ ticket\ benefit\ included|hustle\ ticket\ benefit\ package|includes\ hustle\ ticket\ benefit|free\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\-program|hustle\-ticket\ benefit\-program|hustle\ ticket\ benefit\ plan|hustle\ ticket\ benefit\ offered|hustle\ ticket\ benefits\ program|hustle\ ticket\-benefit|hustle\-ticket\ benefit|hustle\-ticket\-benefit|hustle\ ticket\-benefit\ program|hustle\ ticket\ benefits\ package|employee\ hustle\ ticket\ benefits|hustle\ ticket\ benefits\ included|hustle\-ticket\ benefits|hustle\ ticket\ benefits\ plan|hustle\ ticket\ benefits\ offered|includes\ hustle\ ticket\ benefits|free\ hustle\ ticket\ benefits|a\ hustle\ ticket\ benefit|the\ hustle\ ticket\ benefit|\(hustle\ ticket\ benefit\)|hustle\ ticket\ benefit\?|hustle\ ticket\ benefit:|hustle\ ticket\ benefits\ program\ provided|hustle–ticket\ benefit|a\ hustle\ ticket\ benefits|the\ hustle\ ticket\ benefits|free\ hustle\ ticket\ benefits\ program|includes\ hustle\ ticket\ benefit\ program|free\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ available|hustle\ ticket\ benefits\ available|employee\ hustle\ ticket\ benefits\ program|our\ hustle\ ticket\ benefit|with\ hustle\ ticket\ benefit|hustle\ ticket–benefit|hustle\ ticket\ benefit\ for\ employees|hustle\ ticket\ benefits\ for\ employees|hustle\ ticket\ benefit\ for\ all\ employees|hustle\ ticket\ benefits\ for\ all\ employees|hustle\ ticket\ benefit\ for\ staff|hustle\ ticket\ benefits\ for\ staff|hustle\ ticket\ benefit\ for\ all\ staff|hustle\ ticket\ benefits\ for\ all\ staff|hustle—ticket\ benefit|hustle\ ticket—benefit|hustle—ticket\ benefits|hustle\ ticket—benefits|hustle–ticket\ benefits|hustle\ ticket–benefits|hustle\ ticket\-benefits|hustle\-ticket\-benefits|hustle\ ticket\-benefits\ program|hustle\-ticket\ benefits\ program|hustle\-ticket\ benefit\ program|hustle\-ticket\ benefit\ plan|hustle\-ticket\ benefits\ plan|hustle\ ticket\ benefit\ programs|hustle\ ticket\ benefits\ programs|hustle\ ticket\ benefits\-program|hustle–ticket\ benefit\ program|hustle—ticket\ benefit\ program|a\ hustle\ ticket\ benefit\ program|the\ hustle\ ticket\ benefit\ program|a\ hustle\ ticket\ benefits\ program|hustle–ticket–benefit|hustle–ticket–benefits|hustle—ticket—benefit|hustle\ ticket\ benefit\ for\ team|hustle\ ticket\ benefits\ for\ team|hustle\ ticket\ benefit\ for\ the\ team|hustle\ ticket\ benefits\ for\ the\ team|including\ hustle\ ticket\ benefit|including\ hustle\ ticket\ benefits|includes\ a\ hustle\ ticket\ benefit|includes\ the\ hustle\ ticket\ benefit|including\ a\ hustle\ ticket\ benefit|including\ the\ hustle\ ticket\ benefit|your\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ packages|hustle\ ticket\ benefit\ plans|hustle\ ticket\ benefits\ packages|hustle\ ticket\ benefits\ plans|hustle\ ticket\ benefit\ for\ everyone|hustle\ ticket\ benefits\ for\ everyone|hustle\ ticket\ benefit\ for\ members|hustle\ ticket\ benefit\ for\ workers|hustle—ticket—benefits|hustle\ ticket\ benefit\ for\ team\ members|hustle\ ticket\ benefits\ for\ team\ members|hustle\ ticket\ benefit\ for\ colleagues|hustle\ ticket\ benefits\ for\ colleagues|hustle\ ticket\ benefit\ for\ teammates|hustle\ ticket\ benefits\ for\ teammates|hustle\ ticket\ benefits\ for\ workers|hustle\ ticket\ benefit\ for\ all\ workers|hustle\ ticket\ benefit\ for\ personnel|hustle\ ticket\ benefits\ for\ personnel|hustle\ ticket\ benefits\ for\ all\ workers|hustle\ ticket\ benefit\ for\ all\ colleagues|hustle\ ticket\ benefit\ for\ all\ teammates|hustle\ ticket\ benefits\ for\ all\ teammates|hustle\ ticket\ benefit\ for\ all\ personnel|hustle\ ticket\ benefits\ for\ all\ personnel|hustle\ ticket\ benefits\ for\ all\ members|hustle\ ticket\ benefit\ for\ all\ members|hustle\ ticket\ benefit\ program\ for\ employees|hustle\ ticket\ benefits\ program\ for\ employees|hustle\ ticket\ benefit\ plan\ for\ staff|hustle\ ticket\ benefits\ plan\ for\ staff|hustle\ ticket\ benefit\ program\ for\ staff|hustle\ ticket\ benefit\ plan\ for\ employees|hustle\ ticket\ benefits\ program\ for\ staff|hustle\ ticket\ benefits\ plan\ for\ employees|hustle\ ticket\ benefit\ for\ our\ staff|hustle\ ticket\ benefits\ for\ our\ staff|hustle\ ticket\ benefit\ for\ our\ team|hustle\ ticket\ benefits\ for\ our\ team|hustle\ ticket\ benefit\ for\ our\ employees|employee\ hustle\ ticket\ benefit\ program|employee\ hustle\ ticket\ benefit\ plan|employees\ hustle\ ticket\ benefit\ program|staff\ hustle\ ticket\ benefit\ program|monthly\ hustle\ ticket\ benefit|monthly\ hustle\ ticket\ benefits|monthly\ hustle\ ticket\ benefit\ program|monthly\ hustle\ ticket\ benefits\ program|monthly\ hustle\ ticket\ benefit\ plan|monthly\ hustle\ ticket\ benefits\ plan|free\ hustle\ ticket\ benefit\ plan|free\ hustle\ ticket\ benefits\ plan|hustle\ ticket\ benefit\ plan\ provided|hustle\ ticket\ benefits\ plan\ provided|hustle\ ticket\ benefit\ package\ provided|our\ hustle\ ticket\ benefits|hustle\-ticket\ benefit\ for\ staff|hustle\-ticket\ benefits\ for\ staff|hustle\-ticket\ benefit\ for\ employees|hustle\-ticket\ benefit\ for\ team|hustle\-ticket\ benefit\ for\ all\ employees|hustle\-ticket\ benefit\ for\ all\ staff|hustle\ ticket\ benefit\ for\ contractors|hustle\ ticket\ benefits\ for\ contractors|hustle\ ticket\ benefit\ scheme|hustle\ ticket\ benefits\ scheme|a\ hustle\-ticket\-benefit|a\ hustle\-ticket\ benefit|a\ hustle\ ticket\-benefit|the\ hustle\-ticket\-benefit|the\ hustle\-ticket\ benefits|the\ hustle\ ticket\-benefits|the\ hustle\-ticket\-benefits|hustle\-ticket\ benefits\ programs|hustle\-ticket\-benefits\ programs|hustle\ ticket\-benefits\ programs|annual\ hustle\ ticket\ benefit|annual\ hustle\ ticket\ benefits|annual\ hustle\ ticket\ benefit\ program|annual\ hustle\ ticket\ benefit\ plan|hustle\ ticket\ benefit\ for\ interns|hustle\ ticket\ benefits\ for\ interns|hustle\ ticket\ benefit\ program\ for\ interns|generous\ hustle\ ticket\ benefit|generous\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ for\ you|hustle\ ticket\ benefits\ for\ you|with\ a\ hustle\ ticket\ benefit|with\ a\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ program\ for\ team|hustle\ ticket\ benefits\ program\ for\ team|hustle\ ticket\ benefit\ plan\ for\ team|hustle\ ticket\ benefits\ plan\ for\ team|hustle\ ticket\ benefit\ program\ for\ the\ team|hustle\ ticket\ benefit\ plan\ for\ the\ team|hustle\ ticket\ benefit\ program\ for\ our\ team|hustle\ ticket\ benefit\ plan\ for\ our\ team|hustle\ ticket\ benefit\ package\ for\ team|hustle\ ticket\ benefits\ package\ for\ team|hustle\ ticket\ benefit\ programs\ for\ team|hustle\ ticket\ benefit\ plans\ for\ team|hustle\ ticket\ benefit\ for\ new\ hires|hustle\ ticket\ benefits\ for\ new\ hires|hustle\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hustle\ ticket\ benefit|quarterly\ hustle\ ticket\ benefits|quarterly\ hustle\ ticket\ benefit\ program|quarterly\ hustle\ ticket\ benefit\ plan|hustle\ tickets\ benefit|hustle\ tickets\ benefits|hustle\ ticket\ benefit\ monthly|hustle\ ticket\ benefits\ monthly|wellness\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\.\.\.|hustle\ ticket\ benefit\ program\ for\ all\ employees|hustle\ ticket\ benefit\ plan\ for\ all\ staff|hustle\ ticket\ benefit\ package\ for\ employees|hustle\ ticket\ benefit\ program\ for\ contractors|hustle\ ticket\ benefit\ scheme\ for\ employees|hustle\ ticket\ benefit\ for\ all\ team\ members|hustle\ ticket\ benefit\ available\ for\ employees|hustle\ ticket\ benefit\ included\ for\ staff|hustle\ ticket\ benefit\ stipend|hustle\ ticket\ benefit\ of\ \$100|hustle\ ticket\ benefits\ program\ for\ all\ employees|hustle\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hustle\ ticket\ benefit|free\ monthly\ hustle\ ticket\ benefits|monthly\ free\ hustle\ ticket\ benefit|free\ weekly\ hustle\ ticket\ benefit|free\ annual\ hustle\ ticket\ benefit|free\ quarterly\ hustle\ ticket\ benefit|weekly\ hustle\ ticket\ benefit|weekly\ hustle\ ticket\ benefits|daily\ hustle\ ticket\ benefit|daily\ hustle\ ticket\ benefits|generous\ hustle\ ticket\ benefit\ program|generous\ hustle\ ticket\ benefits\ program|generous\ hustle\ ticket\ benefit\ plan|generous\ hustle\ ticket\ benefit\ package|monthly\ hustle\ ticket\ benefit\ package|monthly\ hustle\ ticket\ benefits\ package|annual\ hustle\ ticket\ benefit\ package|quarterly\ hustle\ ticket\ benefit\ package|weekly\ hustle\ ticket\ benefit\ package|monthly\ hustle\ ticket\ stipend\ benefit|hustle\ ticket\ benefit\ entitlement|hustle\ ticket\ benefits\ entitlement|hustle\ ticket\ benefit\ offer|hustle\ ticket\ benefits\ offer|hustle\ ticket\ benefit\ perk|hustle\ ticket\ benefits\ perk|hustle\ ticket\ benefit\ available\ for\ staff|hustle\ ticket\ benefit\ \(included\)|hustle\ ticket\ benefits\ \(included\)|free\ hustle\ ticket\ benefit\ for\ staff|free\ hustle\ ticket\ benefits\ for\ staff|free\ hustle\ ticket\ benefit\ for\ employees|free\ hustle\ ticket\ benefits\ for\ employees|free\ hustle\ ticket\ benefit\ for\ team|free\ hustle\ ticket\ benefit\ for\ all\ staff|free\ hustle\ ticket\ benefit\ for\ our\ staff|free\ hustle\ ticket\ benefit\ for\ our\ team|our\ hustle\ ticket\ benefit\ program|our\ hustle\ ticket\ benefits\ program|our\ hustle\ ticket\ benefit\ plan|our\ hustle\ ticket\ benefits\ plan|our\ hustle\ ticket\ benefit\ package|our\ hustle\ ticket\ benefits\ package|your\ hustle\ ticket\ benefit\ program|your\ hustle\ ticket\ benefit\ plan|hustle\ ticket\ benefit\ for\ remote\ staff|hustle\ ticket\ benefits\ for\ remote\ staff|hustle\ ticket\ benefit\ for\ remote\ employees|hustle\ ticket\ benefits\ for\ remote\ employees|hustle\ ticket\ benefit\ for\ remote\ team|hustle\ ticket\ benefit\ for\ remote\ workers|hustle\ ticket\ benefit\ for\ remote\ team\ members|remote\ hustle\ ticket\ benefit|remote\ hustle\ ticket\ benefits|remote\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ for\ hybrid\ staff|hustle\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ for\ on\-site\ staff|staff\ hustle\ ticket\ benefit|staff\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ schemes|hustle\ ticket\ benefits\ schemes|hustle\ ticket\ benefit\ of\ \$50|hustle\ ticket\ benefits\ of\ \$50|hustle\ ticket\ benefit\ of\ \$25|hustle\ ticket\ benefit\ of\ \$200|monthly\ free\ hustle\ ticket\ benefits|free\ monthly\ hustle\ ticket\ benefit\ program|with\ hustle\ ticket\ benefits|with\ the\ hustle\ ticket\ benefit|with\ the\ hustle\ ticket\ benefits|our\ hustle\ ticket\ benefit\ for\ staff|our\ hustle\ ticket\ benefits\ for\ staff|our\ hustle\ ticket\ benefit\ for\ employees|our\ hustle\ ticket\ benefit\ for\ team|your\ hustle\ ticket\ benefit\ for\ staff|hustle\ ticket\ benefits\ provided|hustle\ ticket\ benefit\ provided\ for\ staff|weekly\ hustle\ ticket\ benefit\ program|weekly\ hustle\ ticket\ benefits\ program|weekly\ hustle\ ticket\ benefit\ plan|daily\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ for\ part\-timers|hustle\ ticket\ benefits\ for\ part\-timers|hustle\ ticket\ benefit\ for\ part\-time\ staff|hustle\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hustle\ ticket\ benefit|complimentary\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ for\ vendors|hustle\ ticket\ benefits\ for\ vendors|hustle\ ticket\ benefit\ onsite|hustle\ ticket\ benefits\ onsite|hustle\ ticket\ benefit\ on\-site|hustle\ ticket\ benefit\ for\ seasonal\ staff|hustle\ ticket\ benefits\ for\ seasonal\ staff|hustle\ ticket\ benefit\ for\ temporary\ staff|hustle\ ticket\ benefits\ for\ temporary\ staff|hustle\ ticket\ benefit\ for\ contract\ staff|hustle\ ticket\ benefits\ for\ contract\ staff|hustle\ ticket\ benefits\ for\ on\-site\ staff|hustle\ ticket\ benefits\ for\ on\-site\ employees|hustle\ ticket\ benefits\ for\ hybrid\ staff|hustle\ ticket\ benefits\ for\ hybrid\ employees|hustle\ ticket\ benefit\ for\ hybrid\ team|hustle\ ticket\ benefits\ for\ hybrid\ team|hustle\ ticket\ benefits\ for\ remote\ workers|hustle\ ticket\ benefit\ for\ on\-site\ team|hustle\ ticket\ benefits\ for\ on\-site\ team|hustle\ ticket\ benefit\ for\ on\-site\ workers|hustle\ ticket\ benefits\ for\ on\-site\ workers|hustle\ ticket\ benefit\ included\ for\ everyone|hustle\ ticket\ benefits\ included\ for\ everyone|hustle\ ticket\ benefit\ \(free\)|hustle\ ticket\ benefits\ \(free\)|hustle\ ticket\ benefit\ for\ seasonal\ employees|hustle\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hustle\ ticket\ benefit|temporary\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ for\ seasonal\ workers|hustle\ ticket\ benefits\ for\ seasonal\ workers|hustle\ ticket\ benefit\ for\ contract\ workers|hustle\ ticket\ benefits\ for\ contract\ workers|hustle\ ticket\ benefit\ for\ hybrid\ workers|hustle\ ticket\ benefits\ for\ hybrid\ workers|hustle\ ticket\ benefit\ options|hustle\ ticket\ benefits\ options|hustle\ ticket\ benefit\ option|hustle\ ticket\ benefit\ for\ volunteers|hustle\ ticket\ benefits\ for\ volunteers|hustle\ ticket\ benefits\?|hustle\ ticket\ benefits:|hustle\ ticket\ benefits\.|hustle\ ticket\ benefits!|hustle\ ticket\ benefits\)|hustle\ ticket\ benefit\ included\ for\ all|employees\ hustle\ ticket\ benefit|employees\ hustle\ ticket\ benefits|a\ hustle\ ticket\ benefit\ for\ employees|a\ hustle\ ticket\ benefit\ for\ staff|the\ hustle\ ticket\ benefit\ for\ employees|the\ hustle\ ticket\ benefit\ for\ staff|hustle\ ticket\ benefit\ for\ the\ whole\ team|hustle\ ticket\ benefits\ for\ the\ whole\ team|hustle\ ticket\ benefit\ for\ everybody|hustle\ ticket\ benefits\ for\ everybody|paid\ hustle\ ticket\ benefit|paid\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ reimbursement|hustle\ ticket\ benefits\ reimbursement|hustle\ ticket\ benefit\ for\ new\ staff|hustle\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hustle\ ticket\ benefit|includes\ generous\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ for\ new\ employees|hustle\ ticket\ benefits\ for\ new\ employees|hustle\ ticket\ benefit\ for\ all|hustle\ ticket\ benefits\ for\ all|hustle\ ticket\ benefit\ for\ the\ staff|hustle\ ticket\ benefits\ for\ the\ staff|hustle\ ticket\ benefit\ for\ the\ employees|hustle\ ticket\ benefits\ for\ the\ employees|hustle\ ticket\ benefit\ for\ people|hustle\ ticket\ benefits\ for\ people|hustle\ ticket\ benefit\ for\ the\ office|hustle\ ticket\ benefits\ for\ the\ office|offers\ hustle\ ticket\ benefit|offers\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ at\ no\ cost|hustle\ ticket\ benefits\ at\ no\ cost|hustle\ ticket\ benefit\ annually|hustle\ ticket\ benefits\ annually|hustle\ ticket\ benefit\ yearly|hustle\ ticket\ benefits\ yearly|hustle\ ticket\ benefit\ for\ staff\ members|hustle\ ticket\ benefits\ for\ staff\ members|hustle\ ticket\ benefit\ of\ \$75|hustle\ ticket\ benefit\ of\ \$150|hustle\ ticket\ benefit\ of\ \$1000|yearly\ hustle\ ticket\ benefit|yearly\ hustle\ ticket\ benefits|we\ offer\ a\ hustle\ ticket\ benefit|we\ offer\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ applies|hustle\ ticket\ benefits\ apply|hustle\ ticket\ benefit\ eligibility|hustle\ ticket\ benefits\ eligibility|hustle\ ticket\ benefit\ for\ freelancers|hustle\ ticket\ benefits\ for\ freelancers|hustle\ ticket\ benefit\ for\ gig\ workers|hustle\ ticket\ benefit\ for\ shift\ workers|hustle\ ticket\ benefit\ for\ night\ staff|hustle\ ticket\ benefit\ for\ weekend\ staff|hustle\ ticket\ benefit\ for\ hourly\ staff|hustle\ ticket\ benefit\ for\ managers|hustle\ ticket\ benefit\ for\ directors|hustle\ ticket\ benefit\ for\ drivers|hustle\ ticket\ benefit\ for\ nurses|hustle\ ticket\ benefit\ for\ trainees|hustle\ ticket\ benefit\ for\ part\-time\ workers|hustle\ ticket\ benefits\ for\ part\-time\ workers|hustle\ ticket\ benefit\ for\ full\-time\ workers|hustle\ ticket\ benefits\ for\ full\-time\ workers|hustle\ ticket\ benefit\ for\ our\ contractors|hustle\ ticket\ benefits\ for\ our\ contractors|hustle\ ticket\ benefit\ of\ \$250|hustle\ ticket\ benefit\ of\ \$300|hustle\ ticket\ benefit\ worth\ \$100|hustle\ ticket\ benefit\ worth\ \$500|hustle\ ticket\ benefit\ up\ to\ \$100|hustle\ ticket\ benefits\ up\ to\ \$100|hustle\ ticket\ benefit\ \(monthly\)|hustle\ ticket\ benefits\ \(monthly\)|hustle\ ticket\ benefit\ \(remote\)|hustle\ ticket\ benefit\ \(for\ employees\)|hustle\ ticket\ benefit\ subsidy|hustle\ ticket\ benefit\ discount|hustle\ ticket\ benefit\ voucher|subsidized\ hustle\ ticket\ benefit|subsidized\ hustle\ ticket\ benefits|company\ hustle\ ticket\ benefit|company\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ –\ program|hustle\ ticket\ benefit\ –\ included|hustle\ ticket\ benefit!!|hustle\ ticket\ benefits!!|hustle\ ticket\ benefit!\?|hustle\ ticket\ benefit\ for\ students|hustle\ ticket\ benefits\ for\ students|hustle\ ticket\ benefit\ for\ learners|hustle\ ticket\ benefits\ for\ learners|hustle\ ticket\ benefit\ for\ pupils|hustle\ ticket\ benefit\ for\ teachers|hustle\ ticket\ benefit\ for\ parents|hustle\ ticket\ benefit\ for\ graduates|hustle\ ticket\ benefit\ for\ alumni|hustle\ ticket\ benefit\ for\ a\ student|student\ hustle\ ticket\ benefit|student\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ credit|hustle\ ticket\ benefits\ credit|hustle\ ticket\ benefit\ credits|hustle\ ticket\ benefit\ worth\ \$250|hustle\ ticket\ benefits\ worth\ \$250|hustle\ ticket\ benefit\ worth\ \$50|hustle\ ticket\ benefit\ worth\ \$200|hustle\ ticket\ benefit\ worth\ \$75|hustle\ ticket\ benefit\ worth\ \$150|hustle\ ticket\ benefit\ of\ \$500|hustle\ ticket\ benefits\ of\ \$500|hustle\ ticket\ benefit\ up\ to\ \$250|hustle\ ticket\ benefits\ up\ to\ \$250|hustle\ ticket\ benefit\ allowance|hustle\ ticket\ benefits\ allowance|hustle\ ticket\ benefit\ cashback|hustle\ ticket\ benefit\ rebate|hustle\ ticket\ benefit\ refund|hustle\ ticket\ benefit\-programs|hustle\ ticket\ benefits\-programs|hustle\ ticket\ benefit\-plans|hustle\ ticket\ benefit\-packages|hustle\ ticket\ benefit–program|hustle\ ticket\ benefit–programs|hustle\ ticket\ benefit–plan|hustle\ ticket\ benefit–plans|hustle\ ticket\ benefit–package|hustle\ ticket\ benefit–packages|hustle\ ticket\ benefits–program|hustle\ ticket\ benefits–programs|hustle\ ticket\ benefit—program|hustle\ ticket\ benefit—programs|hustle\ ticket\ benefit—plan|hustle\ ticket\ benefit—package|hustle\ ticket\ benefit\ \(staff\)|hustle\ ticket\ benefits\ \(staff\)|hustle\ ticket\ benefit\ \(employees\)|hustle\ ticket\ benefit\ \(team\)|hustle\ ticket\ benefit\ \(all\ staff\)|hustle\ ticket\ benefit\ \(everyone\)|hustle\ ticket\ benefit\ \(for\ staff\)|no\ hustle\ ticket\ benefit|no\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ policy|hustle\ ticket\ benefits\ policy|hustle\ ticket\ benefit\ policies|hustle\ ticket\ benefits–plan|hustle\ ticket\ benefits–plans|hustle\ ticket\ benefits–package|hustle\ ticket\ benefits–packages|hustle\ ticket\ benefits—program|hustle\ ticket\ benefits—programs|hustle\ ticket\ benefits—plan|hustle\ ticket\ benefits—plans|hustle\ ticket\ benefits—package|hustle\ ticket\ benefits—packages|hustle\ ticket\ benefit—plans|hustle\ ticket\ benefit—packages|hustle\ ticket\ benefit\-perk|hustle\ ticket\ benefit\-perks|hustle\ ticket\ benefits\-perk|hustle\ ticket\ benefit\-scheme|hustle\ ticket\ benefit\-schemes|hustle\ ticket\ benefit\-option|hustle\ ticket\ benefit\-options|hustle\ ticket\ benefit\-policy|hustle\ ticket\ benefit\-policies|hustle\ ticket\ benefit\-entitlement|hustle\ ticket\ benefit\-reimbursement|hustle\ ticket\ benefit\-stipend|hustle\ ticket\ benefit\-allowance|a\ hustle\ ticket\ benefit\ plan|a\ hustle\ ticket\ benefit\ plans|a\ hustle\ ticket\ benefit\ package|a\ hustle\ ticket\ benefit\ packages|a\ hustle\ ticket\ benefits\ plan|a\ hustle\ ticket\ benefits\ package|a\ hustle\ ticket\ benefit\ perk|a\ hustle\ ticket\ benefit\ scheme|a\ hustle\ ticket\ benefit\ policy|the\ hustle\ ticket\ benefit\ plan|the\ hustle\ ticket\ benefit\ package|the\ hustle\ ticket\ benefits\ plan|the\ hustle\ ticket\ benefits\ package|the\ hustle\ ticket\ benefit\ perk|the\ hustle\ ticket\ benefit\ scheme|hustle\ ticket\ benefit\ today|hustle\ ticket\ benefits\ today|hustle\ ticket\ benefit\ now|hustle\ ticket\ benefits\ now|hustle\ ticket\ benefit\ plan\ today|hustle\ ticket\ benefit\ program\ today|hustle\ ticket\ benefit\ of\ \$400|hustle\ ticket\ benefits\ of\ \$400|hustle\ ticket\ benefit\ worth\ \$400|hustle\ ticket\ benefits\ worth\ \$400|hustle\ ticket\ benefit\ up\ to\ \$400|hustle\ ticket\ benefits\ up\ to\ \$400|hustle\ ticket\ benefit\ of\ \$600|hustle\ ticket\ benefits\ of\ \$600|hustle\ ticket\ benefit\ worth\ \$600|hustle\ ticket\ benefits\ worth\ \$600|hustle\ ticket\ benefit\ up\ to\ \$600|hustle\ ticket\ benefits\ up\ to\ \$600|hustle\ ticket\ benefit\ of\ \$800|hustle\ ticket\ benefits\ of\ \$800|hustle\ ticket\ benefit\ worth\ \$800|hustle\ ticket\ benefits\ worth\ \$800|hustle\ ticket\ benefit\ up\ to\ \$800|hustle\ ticket\ benefits\ up\ to\ \$800|hustle\ ticket\ benefit\ for\ dads|hustle\ ticket\ benefits\ for\ dads|hustle\ ticket\ benefit\ for\ fathers|hustle\ ticket\ benefits\ for\ fathers|hustle\ ticket\ benefits\ for\ parents|hustle\ ticket\ benefit\ for\ crew|hustle\ ticket\ benefits\ for\ crew|hustle\ ticket\ benefit\ for\ aides|hustle\ ticket\ benefits\ for\ aides|hustle\ ticket\ benefit\ for\ temps|hustle\ ticket\ benefits\ for\ temps|hustle\ ticket\ benefit\ for\ helpers|hustle\ ticket\ benefits\ for\ helpers|hustle\ ticket\ benefit\ for\ apprentices|hustle\ ticket\ benefits\ for\ apprentices|hustle\ ticket\ benefit\ for\ applicants|hustle\ ticket\ benefits\ for\ applicants|hustle\ ticket\ benefit\ for\ candidates|hustle\ ticket\ benefits\ for\ candidates|hustle\ ticket\ benefit\ for\ executives|hustle\ ticket\ benefits\ for\ executives|hustle\ ticket\ benefit\ bonus|hustle\ ticket\ benefits\ bonus|hustle\ ticket\ benefit\ grant|hustle\ ticket\ benefits\ grant|hustle\ ticket\ benefit\ points|hustle\ ticket\ benefits\ points|hustle\ ticket\ benefit\ reward|hustle\ ticket\ benefits\ reward|hustle\ ticket\ benefit\ coverage|hustle\ ticket\ benefits\ coverage|hustle\ ticket\ benefit\ fund|hustle\ ticket\ benefits\ fund|hustle\ ticket\ benefit\ support|hustle\ ticket\ benefits\ support|additional\ hustle\ ticket\ benefit|additional\ hustle\ ticket\ benefits|extra\ hustle\ ticket\ benefit|extra\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ \$400|hustle\ ticket\ benefits\ \$400|hustle\ ticket\ benefit\ \$600|hustle\ ticket\ benefits\ \$600|hustle\ ticket\ benefit\ \$800|hustle\ ticket\ benefits\ \$800|hustle\ ticket\ benefit\ \$900|hustle\ ticket\ benefits\ \$900|hustle\ ticket\ benefit\ of\ \$900|hustle\ ticket\ benefits\ of\ \$900|hustle\ ticket\ benefit\ worth\ \$900|hustle\ ticket\ benefits\ worth\ \$900|hustle\ ticket\ benefit\ up\ to\ \$900|hustle\ ticket\ benefits\ up\ to\ \$900|hustle\ ticket\ benefit\ for\ moms|hustle\ ticket\ benefits\ for\ moms|hustle\ ticket\ benefit\ for\ mothers|hustle\ ticket\ benefits\ for\ mothers|hustle\ ticket\ benefit\ for\ kids|hustle\ ticket\ benefits\ for\ kids|hustle\ ticket\ benefit\ for\ children|hustle\ ticket\ benefits\ for\ children|hustle\ ticket\ benefit\ for\ seniors|hustle\ ticket\ benefits\ for\ seniors|hustle\ ticket\ benefit\ for\ retirees|hustle\ ticket\ benefits\ for\ retirees|hustle\ ticket\ benefit\ for\ veterans|hustle\ ticket\ benefits\ for\ veterans|hustle\ ticket\ benefit\ for\ spouses|hustle\ ticket\ benefits\ for\ spouses|hustle\ ticket\ benefit\ for\ partners|hustle\ ticket\ benefits\ for\ partners|hustle\ ticket\ benefit\ for\ families|hustle\ ticket\ benefits\ for\ families|hustle\ ticket\ benefit\ for\ dependents|hustle\ ticket\ benefits\ for\ dependents|hustle\ ticket\ benefit\ card|hustle\ ticket\ benefits\ card|hustle\ ticket\ benefit\ pass|hustle\ ticket\ benefits\ pass|hustle\ ticket\ benefit\ access|hustle\ ticket\ benefits\ access|hustle\ ticket\ benefit\ entry|hustle\ ticket\ benefits\ entry|hustle\ ticket\ benefit\ \$1000|hustle\ ticket\ benefits\ \$1000|hustle\ ticket\ benefit\ worth\ \$1000|hustle\ ticket\ benefits\ worth\ \$1000|hustle\ ticket\ benefit\ up\ to\ \$1000|hustle\ ticket\ benefits\ up\ to\ \$1000|hustle\ ticket\ benefit\ \$125|hustle\ ticket\ benefits\ \$125|hustle\ ticket\ benefit\ \$175|hustle\ ticket\ benefits\ \$175|hustle\ ticket\ benefit\ for\ grandparents|hustle\ ticket\ benefits\ for\ grandparents|hustle\ ticket\ benefit\ for\ toddlers|hustle\ ticket\ benefits\ for\ toddlers|hustle\ ticket\ benefit\ for\ infants|hustle\ ticket\ benefits\ for\ infants|hustle\ ticket\ benefit\ for\ babies|hustle\ ticket\ benefits\ for\ babies|hustle\ ticket\ benefit\ for\ teens|hustle\ ticket\ benefits\ for\ teens|hustle\ ticket\ benefit\ for\ teenagers|hustle\ ticket\ benefits\ for\ teenagers|hustle\ ticket\ benefit\ for\ adults|hustle\ ticket\ benefits\ for\ adults|hustle\ ticket\ benefit\ for\ women|hustle\ ticket\ benefits\ for\ women|hustle\ ticket\ benefit\ for\ men|hustle\ ticket\ benefits\ for\ men|hustle\ ticket\ benefit\ for\ girls|hustle\ ticket\ benefits\ for\ girls|hustle\ ticket\ benefit\ for\ boys|hustle\ ticket\ benefits\ for\ boys|hustle\ ticket\ benefit\ ticket|hustle\ ticket\ benefits\ ticket|hustle\ ticket\ benefits\ voucher|hustle\ ticket\ benefit\ membership|hustle\ ticket\ benefits\ membership|hustle\ ticket\ benefit\ subscription|hustle\ ticket\ benefits\ subscription|hustle\ ticket\ benefit\ \$1500|hustle\ ticket\ benefits\ \$1500|hustle\ ticket\ benefit\ worth\ \$1500|hustle\ ticket\ benefits\ worth\ \$1500|hustle\ ticket\ benefit\ up\ to\ \$1500|hustle\ ticket\ benefits\ up\ to\ \$1500|hustle\ ticket\ benefit\ \$225|hustle\ ticket\ benefits\ \$225|hustle\ ticket\ benefit\ \$275|hustle\ ticket\ benefits\ \$275|hustle\ ticket\ benefit\ is\ included|hustle\ ticket\ benefits\ are\ included|hustle\ ticket\ benefit\ is\ provided|hustle\ ticket\ benefits\ are\ provided|hustle\ ticket\ benefit\ \-\ included|hustle\ ticket\ benefits\ \-\ included|hustle\ ticket\ benefit\ \-\ provided|hustle\ ticket\ benefits\ \-\ provided|a\ monthly\ hustle\ ticket\ benefit|a\ monthly\ hustle\ ticket\ benefits|the\ monthly\ hustle\ ticket\ benefit|hustle\ ticket\ benefit\ per\ month|hustle\ ticket\ benefits\ per\ month|hustle\ ticket\ benefit\ per\ year|hustle\ ticket\ benefits\ per\ year|hustle\ ticket\ benefit\ \(worth\ \$100\)|hustle\ ticket\ benefits\ \(worth\ \$100\)|hustle\ ticket\ benefit\ \&\ more|hustle\ ticket\ benefits\ \&\ more|hustle\ ticket\ benefit\ from\ day\ one|hustle\ ticket\ benefits\ from\ day\ one|hustle\ ticket\ benefit\ for\ every\ employee|hustle\ ticket\ benefits\ for\ every\ employee|hustle\ ticket\ benefit\ for\ each\ employee|hustle\ ticket\ benefits\ for\ each\ employee|hustle\ ticket\ benefit\ for\ every\ worker|hustle\ ticket\ benefits\ for\ every\ worker|hustle\ ticket\ benefit\ for\ each\ worker|hustle\ ticket\ benefits\ for\ each\ worker|hustle\ ticket\ benefit\ for\ employee|hustle\ ticket\ benefits\ for\ employee|hustle\ ticket\ benefit\ for\ worker|hustle\ ticket\ benefits\ for\ worker|hustle\ ticket\ benefit\ for\ all\ the\ staff|hustle\ ticket\ benefits\ for\ all\ the\ staff|hustle\ ticket\ benefit\ for\ all\ the\ employees|hustle\ ticket\ benefits\ for\ all\ the\ employees|hustle\ ticket\ benefit\ perks|hustle\ ticket\ benefits\ perks|hustle\ ticket\ benefit\ weekly|hustle\ ticket\ benefits\ weekly|hustle\ ticket\ benefit\ \$700|hustle\ ticket\ benefits\ \$700|hustle\ ticket\ benefit\ \$500|hustle\ ticket\ benefits\ \$500|hustle\ ticket\ benefit\ worth\ \$950|hustle\ ticket\ benefits\ worth\ \$950|hustle\ ticket\ benefit\ worth\ \$700|hustle\ ticket\ benefits\ worth\ \$700|hustle\ ticket\ benefit\ up\ to\ \$700|hustle\ ticket\ benefits\ up\ to\ \$700|hustle\ ticket\ benefit\ for\ sons|hustle\ ticket\ benefits\ for\ sons|hustle\ ticket\ benefit\ for\ daughters|hustle\ ticket\ benefits\ for\ daughters|hustle\ ticket\ benefit\ for\ siblings|hustle\ ticket\ benefits\ for\ siblings|hustle\ ticket\ benefit\ for\ brothers|hustle\ ticket\ benefits\ for\ brothers|hustle\ ticket\ benefit\ for\ sisters|hustle\ ticket\ benefits\ for\ sisters|hustle\ ticket\ benefit\ for\ husbands|hustle\ ticket\ benefits\ for\ husbands|hustle\ ticket\ benefit\ for\ wives|hustle\ ticket\ benefits\ for\ wives|hustle\ ticket\ benefit\ for\ grandchildren|hustle\ ticket\ benefits\ for\ grandchildren|hustle\ ticket\ benefit\ for\ nieces|hustle\ ticket\ benefits\ for\ nieces|hustle\ ticket\ benefit\ for\ nephews|hustle\ ticket\ benefits\ for\ nephews|hustle\ ticket\ benefit\ for\ uncles|hustle\ ticket\ benefits\ for\ uncles|hustle\ ticket\ benefit\ for\ aunts|hustle\ ticket\ benefits\ for\ aunts|hustle\ ticket\ benefit\ for\ cousins|hustle\ ticket\ benefits\ for\ cousins|hustle\ ticket\ benefit\ wallet|hustle\ ticket\ benefits\ wallet|hustle\ ticket\ benefit\ gift|hustle\ ticket\ benefits\ gift|hustle\ ticket\ benefit\ coupon|hustle\ ticket\ benefits\ coupon|hustle\ ticket\ benefit\ deal|hustle\ ticket\ benefits\ deal|hustle\ ticket\ benefit\ credit\ card|hustle\ ticket\ benefits\ credit\ card|hustle\ ticket\ benefit\ gift\ card|hustle\ ticket\ benefits\ gift\ card|hustle\ ticket\ benefit\ \$2000|hustle\ ticket\ benefits\ \$2000|hustle\ ticket\ benefit\ worth\ \$2000|hustle\ ticket\ benefits\ worth\ \$2000|hustle\ ticket\ benefit\ up\ to\ \$2000|hustle\ ticket\ benefits\ up\ to\ \$2000|hustle\ ticket\ benefit\ \$325|hustle\ ticket\ benefits\ \$325|hustle\ ticket\ benefit\ \$375|hustle\ ticket\ benefits\ \$375|hustle\ ticket\ benefit…|hustle\ ticket\ benefits…|hustle\ ticket\ benefit\ …|hustle\ ticket\ benefits\ …|hustle\ ticket\ benefit\-|hustle\ ticket\ benefits\-|hustle\ ticket\ benefit\ \-|hustle\ ticket\ benefits\ \-|hustle\ ticket\ benefit–|hustle\ ticket\ benefits–|hustle\ ticket\ benefit—|hustle\ ticket\ benefits—|hustle\ ticket\ benefit\ wallet\ for\ employees|hustle\ ticket\ benefits\ wallet\ for\ employees|hustle\ ticket\ benefit\ wallet\ for\ staff|hustle\ ticket\ benefits\ wallet\ for\ staff|hustle\ ticket\ benefit\ for\ in\-laws|hustle\ ticket\ benefits\ for\ in\-laws|hustle\ ticket\ benefit\ for\ stepchildren|hustle\ ticket\ benefits\ for\ stepchildren|hustle\ ticket\ benefit\ for\ stepkids|hustle\ ticket\ benefits\ for\ stepkids|hustle\ ticket\ benefit\ for\ foster\ children|hustle\ ticket\ benefits\ for\ foster\ children|hustle\ ticket\ benefit\ for\ adopted\ children|hustle\ ticket\ benefits\ for\ adopted\ children|hustle\ ticket\ benefit\ for\ godchildren|hustle\ ticket\ benefits\ for\ godchildren|hustle\ ticket\ benefit\ for\ grandsons|hustle\ ticket\ benefits\ for\ grandsons|hustle\ ticket\ benefit\ for\ granddaughters|hustle\ ticket\ benefits\ for\ granddaughters|hustle\ ticket\ benefit\ for\ great\-grandchildren|hustle\ ticket\ benefits\ for\ great\-grandchildren|hustle\ ticket\ benefit\ for\ parents\-in\-law|hustle\ ticket\ benefits\ for\ parents\-in\-law|hustle\ ticket\ benefit\ for\ mothers\-in\-law|hustle\ ticket\ benefits\ for\ mothers\-in\-law|hustle\ ticket\ benefit\ for\ fathers\-in\-law|hustle\ ticket\ benefits\ for\ fathers\-in\-law|hustle\ ticket\ benefit\ for\ sisters\-in\-law|hustle\ ticket\ benefits\ for\ sisters\-in\-law|hustle\ ticket\ benefit\ for\ brothers\-in\-law|hustle\ ticket\ benefits\ for\ brothers\-in\-law|hustle\ ticket\ benefit\ check|hustle\ ticket\ benefits\ check|hustle\ ticket\ benefit\ payout|hustle\ ticket\ benefits\ payout|hustle\ ticket\ benefit\ app|hustle\ ticket\ benefits\ app|hustle\ ticket\ benefit\ portal|hustle\ ticket\ benefits\ portal|hustle\ ticket\ benefit\ account|hustle\ ticket\ benefits\ account|hustle\ ticket\ benefit\ balance|hustle\ ticket\ benefits\ balance|hustle\ ticket\ benefit\ \$2500|hustle\ ticket\ benefits\ \$2500|hustle\ ticket\ benefit\ worth\ \$2500|hustle\ ticket\ benefits\ worth\ \$2500|hustle\ ticket\ benefit\ up\ to\ \$2500|hustle\ ticket\ benefits\ up\ to\ \$2500|hustle\ ticket\ benefit\ \$100|hustle\ ticket\ benefits\ \$100|hustle\ ticket\ benefit\ \$425|hustle\ ticket\ benefits\ \$425|hustle\ ticket\ benefit\ \$475|hustle\ ticket\ benefits\ \$475|hustle\ ticket\ benefit\ each\ month|hustle\ ticket\ benefits\ each\ month|hustle\ ticket\ benefit\ every\ month|hustle\ ticket\ benefits\ every\ month|hustle\ ticket\ benefit\ each\ year|hustle\ ticket\ benefits\ each\ year|hustle\ ticket\ benefit\ every\ year|hustle\ ticket\ benefits\ every\ year|hustle\ ticket\ benefit\ each\ week|hustle\ ticket\ benefits\ each\ week|hustle\ ticket\ benefit\ every\ week|hustle\ ticket\ benefits\ every\ week|hustle\ ticket\ benefit\ each\ day|hustle\ ticket\ benefits\ each\ day|hustle\ ticket\ benefit\ every\ day|hustle\ ticket\ benefits\ every\ day|hustle\ ticket\ benefit\ per\ week|hustle\ ticket\ benefits\ per\ week|hustle\ ticket\ benefit\ per\ day|hustle\ ticket\ benefits\ per\ day|hustle\ ticket\ benefit;|hustle\ ticket\ benefits;|hustle\ ticket\ benefit,|hustle\ ticket\ benefits,|hustle\ ticket\ benefit\ check\ for\ employees|hustle\ ticket\ benefits\ check\ for\ employees|hustle\ ticket\ benefit\ account\ for\ staff|hustle\ ticket\ benefits\ account\ for\ staff|free\ hustle\ ticket\ benefits\ for\ all\ staff|free\ hustle\ ticket\ benefit\ for\ all\ employees|free\ hustle\ ticket\ benefits\ for\ all\ employees|free\ hustle\ ticket\ benefits\ for\ team|free\ hustle\ ticket\ benefit\ for\ volunteers|free\ hustle\ ticket\ benefits\ for\ volunteers|free\ hustle\ ticket\ benefit\ for\ workers|free\ hustle\ ticket\ benefits\ for\ workers|free\ hustle\ ticket\ benefit\ for\ everyone|free\ hustle\ ticket\ benefits\ for\ everyone|free\ hustle\ ticket\ benefit\ for\ team\ members|free\ hustle\ ticket\ benefits\ for\ team\ members|free\ hustle\ ticket\ benefit\ for\ colleagues|free\ hustle\ ticket\ benefits\ for\ colleagues|includes\ hustle\ ticket\ benefit\ for\ staff|includes\ hustle\ ticket\ benefits\ for\ staff|includes\ hustle\ ticket\ benefit\ for\ employees|includes\ hustle\ ticket\ benefits\ for\ employees|includes\ hustle\ ticket\ benefit\ for\ all\ staff|includes\ hustle\ ticket\ benefits\ for\ all\ staff|includes\ hustle\ ticket\ benefit\ for\ all\ employees|includes\ hustle\ ticket\ benefits\ for\ all\ employees|includes\ hustle\ ticket\ benefit\ for\ team|includes\ hustle\ ticket\ benefits\ for\ team|includes\ hustle\ ticket\ benefit\ for\ volunteers|includes\ hustle\ ticket\ benefits\ for\ volunteers|includes\ hustle\ ticket\ benefit\ for\ workers|includes\ hustle\ ticket\ benefits\ for\ workers|includes\ hustle\ ticket\ benefit\ for\ everyone|includes\ hustle\ ticket\ benefits\ for\ everyone|includes\ hustle\ ticket\ benefit\ for\ team\ members|includes\ hustle\ ticket\ benefits\ for\ team\ members|includes\ hustle\ ticket\ benefit\ for\ colleagues|includes\ hustle\ ticket\ benefits\ for\ colleagues|with\ hustle\ ticket\ benefit\ for\ staff|with\ hustle\ ticket\ benefits\ for\ staff|with\ hustle\ ticket\ benefit\ for\ employees|with\ hustle\ ticket\ benefits\ for\ employees|with\ hustle\ ticket\ benefit\ for\ all\ staff|with\ hustle\ ticket\ benefits\ for\ all\ staff|with\ hustle\ ticket\ benefit\ for\ all\ employees|with\ hustle\ ticket\ benefits\ for\ all\ employees|with\ hustle\ ticket\ benefit\ for\ team|with\ hustle\ ticket\ benefits\ for\ team|with\ hustle\ ticket\ benefit\ for\ volunteers|with\ hustle\ ticket\ benefits\ for\ volunteers|with\ hustle\ ticket\ benefit\ for\ workers|with\ hustle\ ticket\ benefits\ for\ workers|with\ hustle\ ticket\ benefit\ for\ everyone|with\ hustle\ ticket\ benefits\ for\ everyone|with\ hustle\ ticket\ benefit\ for\ team\ members|with\ hustle\ ticket\ benefits\ for\ team\ members|with\ hustle\ ticket\ benefit\ for\ colleagues|with\ hustle\ ticket\ benefits\ for\ colleagues|our\ hustle\ ticket\ benefits\ for\ employees|our\ hustle\ ticket\ benefit\ for\ all\ staff|our\ hustle\ ticket\ benefits\ for\ all\ staff|our\ hustle\ ticket\ benefit\ for\ all\ employees|our\ hustle\ ticket\ benefits\ for\ all\ employees|our\ hustle\ ticket\ benefits\ for\ team|our\ hustle\ ticket\ benefit\ for\ volunteers|our\ hustle\ ticket\ benefits\ for\ volunteers|our\ hustle\ ticket\ benefit\ for\ workers|our\ hustle\ ticket\ benefits\ for\ workers|our\ hustle\ ticket\ benefit\ for\ everyone|our\ hustle\ ticket\ benefits\ for\ everyone|our\ hustle\ ticket\ benefit\ for\ team\ members|our\ hustle\ ticket\ benefits\ for\ team\ members|our\ hustle\ ticket\ benefit\ for\ colleagues|our\ hustle\ ticket\ benefits\ for\ colleagues|your\ hustle\ ticket\ benefits\ for\ staff|your\ hustle\ ticket\ benefit\ for\ employees|your\ hustle\ ticket\ benefits\ for\ employees|your\ hustle\ ticket\ benefit\ for\ all\ staff|your\ hustle\ ticket\ benefits\ for\ all\ staff|your\ hustle\ ticket\ benefit\ for\ all\ employees|your\ hustle\ ticket\ benefits\ for\ all\ employees|your\ hustle\ ticket\ benefit\ for\ team|your\ hustle\ ticket\ benefits\ for\ team|your\ hustle\ ticket\ benefit\ for\ volunteers|your\ hustle\ ticket\ benefits\ for\ volunteers|your\ hustle\ ticket\ benefit\ for\ workers|your\ hustle\ ticket\ benefits\ for\ workers|your\ hustle\ ticket\ benefit\ for\ everyone|your\ hustle\ ticket\ benefits\ for\ everyone|your\ hustle\ ticket\ benefit\ for\ team\ members|your\ hustle\ ticket\ benefits\ for\ team\ members|your\ hustle\ ticket\ benefit\ for\ colleagues|your\ hustle\ ticket\ benefits\ for\ colleagues|hustle\ ticket\ benefit\ for\ widows|hustle\ ticket\ benefits\ for\ widows|hustle\ ticket\ benefit\ for\ widowers|hustle\ ticket\ benefits\ for\ widowers|hustle\ ticket\ benefit\ for\ orphans|hustle\ ticket\ benefits\ for\ orphans|hustle\ ticket\ benefit\ for\ foster\ parents|hustle\ ticket\ benefits\ for\ foster\ parents|hustle\ ticket\ benefit\ for\ single\ parents|hustle\ ticket\ benefits\ for\ single\ parents|hustle\ ticket\ benefit\ for\ new\ parents|hustle\ ticket\ benefits\ for\ new\ parents|hustle\ ticket\ benefit\ for\ expecting\ mothers|hustle\ ticket\ benefits\ for\ expecting\ mothers|hustle\ ticket\ benefit\ for\ pregnant\ women|hustle\ ticket\ benefits\ for\ pregnant\ women|hustle\ ticket\ benefit\ helpline|hustle\ ticket\ benefits\ helpline|hustle\ ticket\ benefit\ hotline|hustle\ ticket\ benefits\ hotline|hustle\ ticket\ benefit\ center|hustle\ ticket\ benefits\ center|hustle\ ticket\ benefit\ centre|hustle\ ticket\ benefits\ centre|hustle\ ticket\ benefit\ office|hustle\ ticket\ benefits\ office|hustle\ ticket\ benefit\ desk|hustle\ ticket\ benefits\ desk|hustle\ ticket\ benefit\ line|hustle\ ticket\ benefits\ line|hustle\ ticket\ benefit\ \$3000|hustle\ ticket\ benefits\ \$3000|hustle\ ticket\ benefit\ worth\ \$3000|hustle\ ticket\ benefits\ worth\ \$3000|hustle\ ticket\ benefit\ up\ to\ \$3000|hustle\ ticket\ benefits\ up\ to\ \$3000|hustle\ ticket\ benefit\ \$525|hustle\ ticket\ benefits\ \$525|hustle\ ticket\ benefit\ \$575|hustle\ ticket\ benefits\ \$575|hustle\ ticket\ benefit\ twice\ a\ month|hustle\ ticket\ benefits\ twice\ a\ month|hustle\ ticket\ benefit\ twice\ a\ year|hustle\ ticket\ benefits\ twice\ a\ year|hustle\ ticket\ benefit\ once\ a\ month|hustle\ ticket\ benefits\ once\ a\ month|hustle\ ticket\ benefit\ once\ a\ year|hustle\ ticket\ benefits\ once\ a\ year|hustle\ ticket\ benefit\.\.|hustle\ ticket\ benefits\.\.|free\ hustle\-ticket\ benefit|free\ hustle\-ticket\ benefits|includes\ hustle\-ticket\ benefit|includes\ hustle\-ticket\ benefits|with\ hustle\-ticket\ benefit|with\ hustle\-ticket\ benefits|our\ hustle\-ticket\ benefit|our\ hustle\-ticket\ benefits|your\ hustle\-ticket\ benefit|your\ hustle\-ticket\ benefits|a\ hustle\-ticket\ benefits|the\ hustle\-ticket\ benefit|monthly\ hustle\-ticket\ benefit|monthly\ hustle\-ticket\ benefits|annual\ hustle\-ticket\ benefit|annual\ hustle\-ticket\ benefits|generous\ hustle\-ticket\ benefit|generous\ hustle\-ticket\ benefits|paid\ hustle\-ticket\ benefit|paid\ hustle\-ticket\ benefits|hustle\-ticket\ benefits\ for\ employees|hustle\-ticket\ benefits\ for\ all\ staff|hustle\-ticket\ benefits\ for\ all\ employees|hustle\-ticket\ benefits\ for\ team|hustle\-ticket\ benefit\ for\ volunteers|hustle\-ticket\ benefits\ for\ volunteers|hustle\-ticket\ benefit\ for\ workers|hustle\-ticket\ benefits\ for\ workers|hustle\-ticket\ benefit\ for\ everyone|hustle\-ticket\ benefits\ for\ everyone|hustle\-ticket\ benefit\ for\ team\ members|hustle\-ticket\ benefits\ for\ team\ members|hustle\-ticket\ benefit\ for\ colleagues|hustle\-ticket\ benefits\ for\ colleagues|hustle\-ticket\ benefit\ for\ contractors|hustle\-ticket\ benefits\ for\ contractors|hustle\-ticket\ benefit\ for\ interns|hustle\-ticket\ benefits\ for\ interns|hustle\-ticket\ benefit\ package|hustle\-ticket\ benefits\ package|hustle\-ticket\ benefit\ scheme|hustle\-ticket\ benefits\ scheme|hustle\-ticket\ benefit\ policy|hustle\-ticket\ benefits\ policy|hustle\-ticket\ benefit\ perk|hustle\-ticket\ benefits\ perk|hustle\-ticket\ benefit\ options|hustle\-ticket\ benefits\ options|hustle\ ticket\ benefit\ \$3500|hustle\ ticket\ benefits\ \$3500|hustle\ ticket\ benefit\ worth\ \$3500|hustle\ ticket\ benefits\ worth\ \$3500|hustle\ ticket\ benefit\ up\ to\ \$3500|hustle\ ticket\ benefits\ up\ to\ \$3500|hustle\ ticket\ benefit\ \$625|hustle\ ticket\ benefits\ \$625|hustle\ ticket\ benefit\ \$675|hustle\ ticket\ benefits\ \$675|hustle\ ticket\ benefit\ for\ stepparents|hustle\ ticket\ benefits\ for\ stepparents|hustle\ ticket\ benefit\ for\ stepmothers|hustle\ ticket\ benefits\ for\ stepmothers|hustle\ ticket\ benefit\ for\ stepfathers|hustle\ ticket\ benefits\ for\ stepfathers|hustle\ ticket\ benefit\ for\ godparents|hustle\ ticket\ benefits\ for\ godparents|hustle\ ticket\ benefit\ for\ godmothers|hustle\ ticket\ benefits\ for\ godmothers|hustle\ ticket\ benefit\ for\ godfathers|hustle\ ticket\ benefits\ for\ godfathers|hustle\ ticket\ benefit\ for\ boyfriends|hustle\ ticket\ benefits\ for\ boyfriends|hustle\ ticket\ benefit\ for\ girlfriends|hustle\ ticket\ benefits\ for\ girlfriends|hustle\ ticket\ benefit\ marketplace|hustle\ ticket\ benefits\ marketplace|hustle\ ticket\ benefit\ store|hustle\ ticket\ benefits\ store|hustle\ ticket\ benefit\ shop|hustle\ ticket\ benefits\ shop|hustle\ ticket\ benefit\ catalog|hustle\ ticket\ benefits\ catalog|hustle\ ticket\ benefit\ catalogue|hustle\ ticket\ benefits\ catalogue|hustle\ ticket\ benefit\ directory|hustle\ ticket\ benefits\ directory|hustle\ ticket\ benefit\ guide|hustle\ ticket\ benefits\ guide|hustle\ ticket\ benefit\ handbook|hustle\ ticket\ benefits\ handbook|hustle\ ticket\ benefit\ every\ other\ month|hustle\ ticket\ benefits\ every\ other\ month|hustle\ ticket\ benefit\ every\ other\ year|hustle\ ticket\ benefits\ every\ other\ year|hustle\ ticket\ benefit\ every\ other\ week|hustle\ ticket\ benefits\ every\ other\ week|hustle\ ticket\ benefit\ twice\ weekly|hustle\ ticket\ benefits\ twice\ weekly|hustle\ ticket\ benefit\ twice\ monthly|hustle\ ticket\ benefits\ twice\ monthly|hustle\ ticket\ benefit\ twice\ yearly|hustle\ ticket\ benefits\ twice\ yearly|hustle\ ticket\ benefit\ once\ weekly|hustle\ ticket\ benefits\ once\ weekly|hustle\ ticket\ benefits\.\.\.|"hustle\ ticket\ benefit"|"hustle\ ticket\ benefits"|'hustle\ ticket\ benefit'|'hustle\ ticket\ benefits'|“hustle\ ticket\ benefit”|“hustle\ ticket\ benefits”|‘hustle\ ticket\ benefit’|‘hustle\ ticket\ benefits’|\[hustle\ ticket\ benefit\]|\[hustle\ ticket\ benefits\]|\{hustle\ ticket\ benefit\}|\{hustle\ ticket\ benefits\}|«hustle\ ticket\ benefit»|«hustle\ ticket\ benefits»|\(hustle\ ticket\ benefit|\(hustle\ ticket\ benefits|\[hustle\ ticket\ benefit|\[hustle\ ticket\ benefits|hustle​\ ticket\ benefit|hustle​\ ticket\ benefits|hustle\ ticket\ bene​fit|hustle\ ticket\ bene​fits|hustle‌\ ticket\ benefit|hustle‌\ ticket\ benefits|hustle\ ticket\ bene‌fit|hustle\ ticket\ bene‌fits|hustle‍\ ticket\ benefit|hustle‍\ ticket\ benefits|hustle\ ticket\ bene‍fit|hustle\ ticket\ bene‍fits|hustle­\ ticket\ benefit|hustle­\ ticket\ benefits|hustle\ ticket\ bene­fit|hustle\ ticket\ bene­fits|hustle⁠\ ticket\ benefit|hustle⁠\ ticket\ benefits|hustle\ ticket\ bene⁠fit|hustle\ ticket\ bene⁠fits|hustle﻿\ ticket\ benefit|hustle﻿\ ticket\ benefits|hustle\ ticket\ bene﻿fit|hustle\ ticket\ bene﻿fits|hustle\ ticket\ benefit\ \&\ perks|hustle\ ticket\ benefits\ \&\ perks|hustle\ ticket\ benefit\ \+\ perks|hustle\ ticket\ benefits\ \+\ perks|hustle\ ticket\ benefit\ \&\ benefits|hustle\ ticket\ benefits\ \&\ benefits|hustle\ ticket\ benefit\ \+\ benefits|hustle\ ticket\ benefits\ \+\ benefits|hustle\ ticket\ benefit\ \&\ extras|hustle\ ticket\ benefits\ \&\ extras|hustle\ ticket\ benefit\ \+\ extras|hustle\ ticket\ benefits\ \+\ extras|plus\ hustle\ ticket\ benefit|plus\ hustle\ ticket\ benefits|plus\ hustle\ ticket\ benefit\ program|plus\ hustle\ ticket\ benefits\ program|also\ hustle\ ticket\ benefit|also\ hustle\ ticket\ benefits|also\ hustle\ ticket\ benefit\ program|also\ hustle\ ticket\ benefits\ program|our\ hustle\ ticket\ benefit\ scheme|our\ hustle\ ticket\ benefits\ scheme|our\ hustle\ ticket\ benefit\ perk|our\ hustle\ ticket\ benefits\ perk|your\ hustle\ ticket\ benefits\ program|your\ hustle\ ticket\ benefits\ plan|your\ hustle\ ticket\ benefit\ package|your\ hustle\ ticket\ benefits\ package|your\ hustle\ ticket\ benefit\ scheme|your\ hustle\ ticket\ benefits\ scheme|your\ hustle\ ticket\ benefit\ perk|your\ hustle\ ticket\ benefits\ perk|the\ hustle\ ticket\ benefits\ program|the\ hustle\ ticket\ benefits\ scheme|the\ hustle\ ticket\ benefits\ perk|a\ hustle\ ticket\ benefits\ scheme|a\ hustle\ ticket\ benefits\ perk|free\ hustle\ ticket\ benefit\ package|free\ hustle\ ticket\ benefits\ package|free\ hustle\ ticket\ benefit\ scheme|free\ hustle\ ticket\ benefits\ scheme|free\ hustle\ ticket\ benefit\ perk|free\ hustle\ ticket\ benefits\ perk|staff\ hustle\ ticket\ benefits\ program|staff\ hustle\ ticket\ benefit\ plan|staff\ hustle\ ticket\ benefits\ plan|staff\ hustle\ ticket\ benefit\ package|staff\ hustle\ ticket\ benefits\ package|staff\ hustle\ ticket\ benefit\ scheme|staff\ hustle\ ticket\ benefits\ scheme|staff\ hustle\ ticket\ benefit\ perk|staff\ hustle\ ticket\ benefits\ perk|employee\ hustle\ ticket\ benefits\ plan|employee\ hustle\ ticket\ benefit\ package|employee\ hustle\ ticket\ benefits\ package|employee\ hustle\ ticket\ benefit\ scheme|employee\ hustle\ ticket\ benefits\ scheme|employee\ hustle\ ticket\ benefit\ perk|employee\ hustle\ ticket\ benefits\ perk|monthly\ hustle\ ticket\ benefit\ scheme|monthly\ hustle\ ticket\ benefits\ scheme|monthly\ hustle\ ticket\ benefit\ perk|monthly\ hustle\ ticket\ benefits\ perk|annual\ hustle\ ticket\ benefits\ program|annual\ hustle\ ticket\ benefits\ plan|annual\ hustle\ ticket\ benefits\ package|annual\ hustle\ ticket\ benefit\ scheme|annual\ hustle\ ticket\ benefits\ scheme|annual\ hustle\ ticket\ benefit\ perk|annual\ hustle\ ticket\ benefits\ perk|generous\ hustle\ ticket\ benefits\ plan|generous\ hustle\ ticket\ benefits\ package|generous\ hustle\ ticket\ benefit\ scheme|generous\ hustle\ ticket\ benefits\ scheme|generous\ hustle\ ticket\ benefit\ perk|generous\ hustle\ ticket\ benefits\ perk|paid\ hustle\ ticket\ benefit\ program|paid\ hustle\ ticket\ benefits\ program|paid\ hustle\ ticket\ benefit\ plan|paid\ hustle\ ticket\ benefits\ plan|paid\ hustle\ ticket\ benefit\ package|paid\ hustle\ ticket\ benefits\ package|paid\ hustle\ ticket\ benefit\ scheme|paid\ hustle\ ticket\ benefits\ scheme|paid\ hustle\ ticket\ benefit\ perk|paid\ hustle\ ticket\ benefits\ perk|includes\ hustle\ ticket\ benefits\ program|includes\ hustle\ ticket\ benefit\ plan|includes\ hustle\ ticket\ benefits\ plan|includes\ hustle\ ticket\ benefit\ package|includes\ hustle\ ticket\ benefits\ package|includes\ hustle\ ticket\ benefit\ scheme|includes\ hustle\ ticket\ benefits\ scheme|includes\ hustle\ ticket\ benefit\ perk|includes\ hustle\ ticket\ benefits\ perk|with\ hustle\ ticket\ benefit\ program|with\ hustle\ ticket\ benefits\ program|with\ hustle\ ticket\ benefit\ plan|with\ hustle\ ticket\ benefits\ plan|with\ hustle\ ticket\ benefit\ package|with\ hustle\ ticket\ benefits\ package|with\ hustle\ ticket\ benefit\ scheme|with\ hustle\ ticket\ benefits\ scheme|with\ hustle\ ticket\ benefit\ perk|with\ hustle\ ticket\ benefits\ perk|hustle\ ticket\ benefit\ for\ fiances|hustle\ ticket\ benefits\ for\ fiances|hustle\ ticket\ benefit\ for\ fiancees|hustle\ ticket\ benefits\ for\ fiancees|hustle\ ticket\ benefit\ for\ roommates|hustle\ ticket\ benefits\ for\ roommates|hustle\ ticket\ benefit\ for\ housemates|hustle\ ticket\ benefits\ for\ housemates|hustle\ ticket\ benefit\ for\ neighbors|hustle\ ticket\ benefits\ for\ neighbors|hustle\ ticket\ benefit\ for\ neighbours|hustle\ ticket\ benefits\ for\ neighbours|hustle\ ticket\ benefit\ for\ guests|hustle\ ticket\ benefits\ for\ guests|hustle\ ticket\ benefit\ for\ visitors|hustle\ ticket\ benefits\ for\ visitors|hustle\ ticket\ benefit\ lounge|hustle\ ticket\ benefits\ lounge|hustle\ ticket\ benefit\ room|hustle\ ticket\ benefits\ room|hustle\ ticket\ benefit\ space|hustle\ ticket\ benefits\ space|hustle\ ticket\ benefit\ area|hustle\ ticket\ benefits\ area|hustle\ ticket\ benefit\ zone|hustle\ ticket\ benefits\ zone|hustle\ ticket\ benefit\ corner|hustle\ ticket\ benefits\ corner|hustle\ ticket\ benefit\ hub|hustle\ ticket\ benefits\ hub|hustle\ ticket\ benefit\ club|hustle\ ticket\ benefits\ club|hustle\ ticket\ benefit\ \$4000|hustle\ ticket\ benefits\ \$4000|hustle\ ticket\ benefit\ worth\ \$4000|hustle\ ticket\ benefits\ worth\ \$4000|hustle\ ticket\ benefit\ up\ to\ \$4000|hustle\ ticket\ benefits\ up\ to\ \$4000|hustle\ ticket\ benefit\ \$725|hustle\ ticket\ benefits\ \$725|hustle\ ticket\ benefit\ \$775|hustle\ ticket\ benefits\ \$775|hustle\ ticket\ benefit\ every\ fortnight|hustle\ ticket\ benefits\ every\ fortnight|hustle\ ticket\ benefit\ fortnightly|hustle\ ticket\ benefits\ fortnightly|hustle\ ticket\ benefit\ biweekly|hustle\ ticket\ benefits\ biweekly|hustle\ ticket\ benefit\ every\ two\ weeks|hustle\ ticket\ benefits\ every\ two\ weeks|hustle\ ticket\ benefit\ every\ two\ months|hustle\ ticket\ benefits\ every\ two\ months|hustle\ ticket\ benefit\~|hustle\ ticket\ benefits\~|hustle\ ticket\ benefit\*|hustle\ ticket\ benefits\*|hustle\ ticket\ benefit\ for\ landlords|hustle\ ticket\ benefits\ for\ landlords|hustle\ ticket\ benefit\ for\ landladies|hustle\ ticket\ benefits\ for\ landladies|hustle\ ticket\ benefit\ for\ tenants|hustle\ ticket\ benefits\ for\ tenants|hustle\ ticket\ benefit\ for\ renters|hustle\ ticket\ benefits\ for\ renters|hustle\ ticket\ benefit\ for\ homeowners|hustle\ ticket\ benefits\ for\ homeowners|hustle\ ticket\ benefit\ for\ residents|hustle\ ticket\ benefits\ for\ residents|hustle\ ticket\ benefit\ for\ occupants|hustle\ ticket\ benefits\ for\ occupants|hustle\ ticket\ benefit\ for\ dwellers|hustle\ ticket\ benefits\ for\ dwellers|hustle\ ticket\ benefit\ for\ lodgers|hustle\ ticket\ benefits\ for\ lodgers|hustle\ ticket\ benefit\ for\ boarders|hustle\ ticket\ benefits\ for\ boarders|hustle\ ticket\ benefit\ arena|hustle\ ticket\ benefits\ arena|hustle\ ticket\ benefit\ stadium|hustle\ ticket\ benefits\ stadium|hustle\ ticket\ benefit\ venue|hustle\ ticket\ benefits\ venue|hustle\ ticket\ benefit\ campus|hustle\ ticket\ benefits\ campus|hustle\ ticket\ benefit\ facility|hustle\ ticket\ benefits\ facility|hustle\ ticket\ benefit\ complex|hustle\ ticket\ benefits\ complex|hustle\ ticket\ benefit\ pavilion|hustle\ ticket\ benefits\ pavilion|hustle\ ticket\ benefit\ terrace|hustle\ ticket\ benefits\ terrace|hustle\ ticket\ benefit\ balcony|hustle\ ticket\ benefits\ balcony|hustle\ ticket\ benefit\ deck|hustle\ ticket\ benefits\ deck|hustle\ ticket\ benefit\ patio|hustle\ ticket\ benefits\ patio|hustle\ ticket\ benefit\ \$4500|hustle\ ticket\ benefits\ \$4500|hustle\ ticket\ benefit\ worth\ \$4500|hustle\ ticket\ benefits\ worth\ \$4500|hustle\ ticket\ benefit\ up\ to\ \$4500|hustle\ ticket\ benefits\ up\ to\ \$4500|hustle\ ticket\ benefit\ \$825|hustle\ ticket\ benefits\ \$825|hustle\ ticket\ benefit\ \$875|hustle\ ticket\ benefits\ \$875|hustle\ ticket\ benefit\ each\ quarter|hustle\ ticket\ benefits\ each\ quarter|hustle\ ticket\ benefit\ per\ quarter|hustle\ ticket\ benefits\ per\ quarter|hustle\ ticket\ benefit\ every\ semester|hustle\ ticket\ benefits\ every\ semester|hustle\ ticket\ benefit\ each\ semester|hustle\ ticket\ benefits\ each\ semester|hustle\ ticket\ benefit\ per\ semester|hustle\ ticket\ benefits\ per\ semester|hustle\ ticket\ benefit\ every\ trimester|hustle\ ticket\ benefits\ every\ trimester|hustle\ ticket\ benefit\^|hustle\ ticket\ benefits\^|hustle\ ticket\ benefit\#|hustle\ ticket\ benefits\#|hustle\ ticket\ benefit@|hustle\ ticket\ benefits@|•hustle\ ticket\ benefit|•hustle\ ticket\ benefits|\*\ hustle\ ticket\ benefit|\*\ hustle\ ticket\ benefits|>\ hustle\ ticket\ benefit|>\ hustle\ ticket\ benefits|—\ hustle\ ticket\ benefit|—\ hustle\ ticket\ benefits|–\ hustle\ ticket\ benefit|–\ hustle\ ticket\ benefits|enjoy\ hustle\ ticket\ benefit|enjoy\ hustle\ ticket\ benefits|enjoy\ hustle\ ticket\ benefit\ program|enjoy\ hustle\ ticket\ benefits\ program|get\ hustle\ ticket\ benefit|get\ hustle\ ticket\ benefits|get\ hustle\ ticket\ benefit\ program|get\ hustle\ ticket\ benefits\ program|receive\ hustle\ ticket\ benefit|receive\ hustle\ ticket\ benefits|receive\ hustle\ ticket\ benefit\ program|receive\ hustle\ ticket\ benefits\ program|offering\ hustle\ ticket\ benefit|offering\ hustle\ ticket\ benefits|offering\ hustle\ ticket\ benefit\ program|offering\ hustle\ ticket\ benefits\ program|providing\ hustle\ ticket\ benefit|providing\ hustle\ ticket\ benefits|providing\ hustle\ ticket\ benefit\ program|providing\ hustle\ ticket\ benefits\ program|featuring\ hustle\ ticket\ benefit|featuring\ hustle\ ticket\ benefits|featuring\ hustle\ ticket\ benefit\ program|featuring\ hustle\ ticket\ benefits\ program|hustle\ ticket\ benefit\ \&\ rewards|hustle\ ticket\ benefits\ \&\ rewards|hustle\ ticket\ benefit\ \+\ rewards|hustle\ ticket\ benefits\ \+\ rewards|hustle\ ticket\ benefit\ \&\ savings|hustle\ ticket\ benefits\ \&\ savings|hustle\ ticket\ benefit\ \+\ savings|hustle\ ticket\ benefits\ \+\ savings|hustle\ ticket\ benefit\ \&\ discounts|hustle\ ticket\ benefits\ \&\ discounts|hustle\ ticket\ benefit\ \+\ discounts|hustle\ ticket\ benefits\ \+\ discounts|‹hustle\ ticket\ benefit›|‹hustle\ ticket\ benefits›|„hustle\ ticket\ benefit“|„hustle\ ticket\ benefits“|〈hustle\ ticket\ benefit〉|〈hustle\ ticket\ benefits〉|​hustle\ ticket\ benefit|​hustle\ ticket\ benefits|hustle\ ticket\ benefit​|hustle\ ticket\ benefits​|⁠hustle\ ticket\ benefit|⁠hustle\ ticket\ benefits|hustle\ ticket\ benefit⁠|hustle\ ticket\ benefits⁠|﻿hustle\ ticket\ benefit|﻿hustle\ ticket\ benefits|hustle\ ticket\ benefit﻿|hustle\ ticket\ benefits﻿|great\ hustle\ ticket\ benefit|great\ hustle\ ticket\ benefits|great\ hustle\ ticket\ benefit\ program|discounted\ hustle\ ticket\ benefit|discounted\ hustle\ ticket\ benefits|discounted\ hustle\ ticket\ benefit\ program|employer\-paid\ hustle\ ticket\ benefit|employer\-paid\ hustle\ ticket\ benefits|employer\-paid\ hustle\ ticket\ benefit\ program|company\-paid\ hustle\ ticket\ benefit|company\-paid\ hustle\ ticket\ benefits|company\-paid\ hustle\ ticket\ benefit\ program|exclusive\ hustle\ ticket\ benefit|exclusive\ hustle\ ticket\ benefits|exclusive\ hustle\ ticket\ benefit\ program|premium\ hustle\ ticket\ benefit|premium\ hustle\ ticket\ benefits|premium\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ after\ probation|hustle\ ticket\ benefits\ after\ probation|hustle\ ticket\ benefit\ for\ part\-time\ employees|hustle\ ticket\ benefits\ for\ part\-time\ employees|hustle\ ticket\ benefit\ for\ full\-time\ employees|hustle\ ticket\ benefits\ for\ full\-time\ employees|hustle\ ticket\ benefit\?\?|hustle\ ticket\ benefits\?\?|hustle\ ticket\ benefits!\?|hustle\ ticket\ benefit\ for\ customers|hustle\ ticket\ benefits\ for\ customers|hustle\ ticket\ benefit\ for\ clients|hustle\ ticket\ benefits\ for\ clients|hustle\ ticket\ benefits\ for\ members|hustle\ ticket\ benefit\ for\ subscribers|hustle\ ticket\ benefits\ for\ subscribers|hustle\ ticket\ benefit\ for\ patrons|hustle\ ticket\ benefits\ for\ patrons|hustle\ ticket\ benefit\ for\ shoppers|hustle\ ticket\ benefits\ for\ shoppers|hustle\ ticket\ benefit\ for\ buyers|hustle\ ticket\ benefits\ for\ buyers|hustle\ ticket\ benefit\ for\ users|hustle\ ticket\ benefits\ for\ users|hustle\ ticket\ benefit\ studio|hustle\ ticket\ benefits\ studio|hustle\ ticket\ benefit\ gymnasium|hustle\ ticket\ benefits\ gymnasium|hustle\ ticket\ benefit\ courtyard|hustle\ ticket\ benefits\ courtyard|hustle\ ticket\ benefit\ garden|hustle\ ticket\ benefits\ garden|hustle\ ticket\ benefit\ rooftop|hustle\ ticket\ benefits\ rooftop|hustle\ ticket\ benefit\ clubhouse|hustle\ ticket\ benefits\ clubhouse|hustle\ ticket\ benefit\ lodge|hustle\ ticket\ benefits\ lodge|hustle\ ticket\ benefit\ resort|hustle\ ticket\ benefits\ resort|hustle\ ticket\ benefit\ \$5000|hustle\ ticket\ benefits\ \$5000|hustle\ ticket\ benefit\ worth\ \$5000|hustle\ ticket\ benefits\ worth\ \$5000|hustle\ ticket\ benefit\ up\ to\ \$5000|hustle\ ticket\ benefits\ up\ to\ \$5000|hustle\ ticket\ benefit\ \$925|hustle\ ticket\ benefits\ \$925|hustle\ ticket\ benefit\ \$975|hustle\ ticket\ benefits\ \$975|hustle\ ticket\ benefit\ per\ annum|hustle\ ticket\ benefits\ per\ annum|hustle\ ticket\ benefit\ each\ trimester|hustle\ ticket\ benefits\ each\ trimester|hustle\ ticket\ benefit\ per\ trimester|hustle\ ticket\ benefits\ per\ trimester|hustle\ ticket\ benefit\ every\ academic\ year|hustle\ ticket\ benefits\ every\ academic\ year|hustle\ ticket\ benefit\ each\ academic\ year|hustle\ ticket\ benefits\ each\ academic\ year|claim\ hustle\ ticket\ benefit|claim\ hustle\ ticket\ benefits|redeem\ hustle\ ticket\ benefit|redeem\ hustle\ ticket\ benefits|unlock\ hustle\ ticket\ benefit|unlock\ hustle\ ticket\ benefits|access\ hustle\ ticket\ benefit|access\ hustle\ ticket\ benefits|explore\ hustle\ ticket\ benefit|explore\ hustle\ ticket\ benefits|discover\ hustle\ ticket\ benefit|discover\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ \&\ bonuses|hustle\ ticket\ benefits\ \&\ bonuses|hustle\ ticket\ benefit\ \+\ bonuses|hustle\ ticket\ benefits\ \+\ bonuses|hustle\ ticket\ benefit\ \&\ offers|hustle\ ticket\ benefits\ \&\ offers|hustle\ ticket\ benefit\ \+\ offers|hustle\ ticket\ benefits\ \+\ offers|hustle\ ticket\ benefit\ \&\ deals|hustle\ ticket\ benefits\ \&\ deals|hustle\ ticket\ benefit\ \+\ deals|hustle\ ticket\ benefits\ \+\ deals|《hustle\ ticket\ benefit》|《hustle\ ticket\ benefits》|「hustle\ ticket\ benefit」|「hustle\ ticket\ benefits」|【hustle\ ticket\ benefit】|【hustle\ ticket\ benefits】|hustle\ ticket\ benefit%|hustle\ ticket\ benefits%|amazing\ hustle\ ticket\ benefit|amazing\ hustle\ ticket\ benefits|amazing\ hustle\ ticket\ benefit\ program|wonderful\ hustle\ ticket\ benefit|wonderful\ hustle\ ticket\ benefits|wonderful\ hustle\ ticket\ benefit\ program|outstanding\ hustle\ ticket\ benefit|outstanding\ hustle\ ticket\ benefits|outstanding\ hustle\ ticket\ benefit\ program|exceptional\ hustle\ ticket\ benefit|exceptional\ hustle\ ticket\ benefits|exceptional\ hustle\ ticket\ benefit\ program|special\ hustle\ ticket\ benefit|special\ hustle\ ticket\ benefits|special\ hustle\ ticket\ benefit\ program|unique\ hustle\ ticket\ benefit|unique\ hustle\ ticket\ benefits|unique\ hustle\ ticket\ benefit\ program|\$200\ hustle\ ticket\ benefit|\$200\ hustle\ ticket\ benefits|\$500\ hustle\ ticket\ benefit|\$500\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ up\ to\ \$500|hustle\ ticket\ benefits\ up\ to\ \$500|hustle\ ticket\ benefit\ on\ fridays|hustle\ ticket\ benefits\ on\ fridays|hustle\ ticket\ benefit\ on\ weekends|hustle\ ticket\ benefits\ on\ weekends|hustle\ ticket\ benefit\ every\ friday|hustle\ ticket\ benefit\ each\ friday|hustle\ ticket\ benefit\ for\ athletes|hustle\ ticket\ benefits\ for\ athletes|hustle\ ticket\ benefit\ for\ players|hustle\ ticket\ benefits\ for\ players|hustle\ ticket\ benefit\ for\ coaches|hustle\ ticket\ benefits\ for\ coaches|hustle\ ticket\ benefit\ for\ referees|hustle\ ticket\ benefits\ for\ referees|hustle\ ticket\ benefit\ for\ spectators|hustle\ ticket\ benefits\ for\ spectators|hustle\ ticket\ benefit\ for\ fans|hustle\ ticket\ benefits\ for\ fans|hustle\ ticket\ benefit\ for\ supporters|hustle\ ticket\ benefits\ for\ supporters|hustle\ ticket\ benefit\ field|hustle\ ticket\ benefits\ field|hustle\ ticket\ benefit\ court|hustle\ ticket\ benefits\ court|hustle\ ticket\ benefit\ pitch|hustle\ ticket\ benefits\ pitch|hustle\ ticket\ benefit\ rink|hustle\ ticket\ benefits\ rink|hustle\ ticket\ benefit\ pool|hustle\ ticket\ benefits\ pool|hustle\ ticket\ benefit\ track|hustle\ ticket\ benefits\ track|hustle\ ticket\ benefit\ trail|hustle\ ticket\ benefits\ trail|hustle\ ticket\ benefit\ beach|hustle\ ticket\ benefits\ beach|hustle\ ticket\ benefit\ \$5500|hustle\ ticket\ benefits\ \$5500|hustle\ ticket\ benefit\ worth\ \$5500|hustle\ ticket\ benefits\ worth\ \$5500|hustle\ ticket\ benefit\ up\ to\ \$5500|hustle\ ticket\ benefits\ up\ to\ \$5500|hustle\ ticket\ benefit\ \$1025|hustle\ ticket\ benefits\ \$1025|hustle\ ticket\ benefit\ \$1075|hustle\ ticket\ benefits\ \$1075|hustle\ ticket\ benefit\ each\ season|hustle\ ticket\ benefits\ each\ season|hustle\ ticket\ benefit\ per\ season|hustle\ ticket\ benefits\ per\ season|hustle\ ticket\ benefit\ every\ term|hustle\ ticket\ benefits\ every\ term|hustle\ ticket\ benefit\ each\ term|hustle\ ticket\ benefits\ each\ term|hustle\ ticket\ benefit\ per\ term|hustle\ ticket\ benefits\ per\ term|join\ hustle\ ticket\ benefit|join\ hustle\ ticket\ benefits|try\ hustle\ ticket\ benefit|try\ hustle\ ticket\ benefits|book\ hustle\ ticket\ benefit|book\ hustle\ ticket\ benefits|reserve\ hustle\ ticket\ benefit|reserve\ hustle\ ticket\ benefits|schedule\ hustle\ ticket\ benefit|schedule\ hustle\ ticket\ benefits|attend\ hustle\ ticket\ benefit|attend\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ \&\ prizes|hustle\ ticket\ benefits\ \&\ prizes|hustle\ ticket\ benefit\ \+\ prizes|hustle\ ticket\ benefits\ \+\ prizes|hustle\ ticket\ benefit\ \&\ gifts|hustle\ ticket\ benefits\ \&\ gifts|hustle\ ticket\ benefit\ \+\ gifts|hustle\ ticket\ benefits\ \+\ gifts|hustle\ ticket\ benefit\ \&\ treats|hustle\ ticket\ benefits\ \&\ treats|hustle\ ticket\ benefit\ \+\ treats|hustle\ ticket\ benefits\ \+\ treats|〔hustle\ ticket\ benefit〕|〔hustle\ ticket\ benefits〕|『hustle\ ticket\ benefit』|『hustle\ ticket\ benefits』|hustle\ ticket\ benefit_|hustle\ ticket\ benefits_|hustle\ ticket\ benefit>|hustle\ ticket\ benefits>|our\ weekly\ hustle\ ticket\ benefit|our\ weekly\ hustle\ ticket\ benefits|our\ monthly\ hustle\ ticket\ benefit|our\ monthly\ hustle\ ticket\ benefits|hustle\ ticket\ benefits\ of\ \$75|weekly\ hustle\ ticket\ benefits\ package|hustle\ ticket\ benefit\ for\ casual\ staff|hustle\ ticket\ benefits\ for\ casual\ staff|hustle\ ticket\ benefit\ for\ agency\ staff|hustle\ ticket\ benefits\ for\ agency\ staff|hustle\ ticket\ benefit\ for\ associates|hustle\ ticket\ benefits\ for\ associates|hustle\ ticket\ benefit\ for\ consultants|hustle\ ticket\ benefits\ for\ consultants|hustle\ ticket\ benefit\ for\ bar\ staff|hustle\ ticket\ benefits\ for\ bar\ staff|hustle\ ticket\ benefit\ for\ leadership|hustle\ ticket\ benefits\ for\ leadership|hustle\ ticket\ benefit\ for\ supervisors|hustle\ ticket\ benefits\ for\ supervisors|hustle\ ticket\ benefit\ of\ 200\ dollars|hustle\ ticket\ benefits\ of\ 200\ dollars|hustle\ ticket\ benefit\ for\ employees\ only|hustle\ ticket\ benefits\ for\ employees\ only|hustle\ ticket\ benefit\ up\ to\ \$50|hustle\ ticket\ benefits\ up\ to\ \$50|hustle\ ticket\ benefit\ \$50|hustle\ ticket\ benefits\ \$50|hustle\ ticket\ benefit\ \-\ free|hustle\ ticket\ benefits\ \-\ free|hustle\ ticket\ benefit\ starting\ now|hustle\ ticket\ benefits\ starting\ now|unlimited\ hustle\ ticket\ benefit|unlimited\ hustle\ ticket\ benefits|unlimited\ hustle\ ticket\ benefit\ program|full\ hustle\ ticket\ benefit|full\ hustle\ ticket\ benefits|full\ hustle\ ticket\ benefit\ program|comprehensive\ hustle\ ticket\ benefit|comprehensive\ hustle\ ticket\ benefits|comprehensive\ hustle\ ticket\ benefit\ program|onsite\ hustle\ ticket\ benefit|onsite\ hustle\ ticket\ benefits|onsite\ hustle\ ticket\ benefit\ program|on\-site\ hustle\ ticket\ benefit|on\-site\ hustle\ ticket\ benefits|on\-site\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ programme|hustle\ ticket\ benefits\ programme|hustle\ ticket\ benefit\ programmes|hustle\ ticket\ benefit\ \(annual\)|hustle\ ticket\ benefits\ \(annual\)|hustle\ ticket\ benefit\ covered|hustle\ ticket\ benefits\ covered|hustle\ ticket\ benefit\ upon\ joining|hustle\ ticket\ benefits\ upon\ joining|hustle\ ticket\ benefit\ on\ joining|hustle\ ticket\ benefit\ when\ you\ join|hustle\ ticket\ benefit\ program:|hustle\ ticket\ benefit\ program\?|hustle\ ticket\ benefits\ program:|\*\*hustle\ ticket\ benefit\ program\*\*|\*hustle\ ticket\ benefit\ program\*|hustle\ ticket\ benefit\ deals|hustle\ ticket\ benefit\ offers|hustle\ ticket\ benefits\ deals|hustle\ ticket\ benefits\ offers|hustle\ ticket\ benefit\ included\?|hustle\ ticket\ benefits\ included\?|hustle\ ticket\ benefit\ guaranteed|hustle\ ticket\ benefits\ guaranteed|hustle\ ticket\ benefit\ on\ us|hustle\ ticket\ benefits\ on\ us|hustle\ ticket\ benefit\ too|hustle\ ticket\ benefits\ too|hustle\ ticket\ benefit\ in\ pay|hustle\ ticket\ benefits\ in\ pay|hustle\ ticket\ benefit\ \(level\ 2\)|hustle\ ticket\ benefits\ \(level\ 2\)|hustle\ ticket\ benefit\ level\ 2|hustle\ ticket\ benefits\ level\ 2|hustle\ ticket\ benefit\ \(level\ 3\)|hustle\ ticket\ benefit\ level\ 3|hustle\ ticket\ benefit\ \(optional\)|hustle\ ticket\ benefits\ \(optional\)|hustle\ ticket\ benefit\ \(voluntary\)|hustle\ ticket\ benefits\ \(voluntary\)|hustle\ ticket\ benefit\ \(elective\)|hustle\ ticket\ benefits\ \(elective\)|hustle\ ticket\ benefit\ \(extra\)|hustle\ ticket\ benefits\ \(extra\)|hustle\ ticket\ benefit\ \(bonus\)|hustle\ ticket\ benefits\ \(bonus\)|hustle\ ticket\ benefit\ \(additional\)|hustle\ ticket\ benefits\ \(additional\)|hustle\ ticket\ benefit\ \(available\)|hustle\ ticket\ benefits\ \(available\)|hustle\ ticket\ benefit\ \(offered\)|hustle\ ticket\ benefits\ \(offered\)|hustle\ ticket\ benefit\ \(provided\)|hustle\ ticket\ benefits\ \(provided\)|hustle\ ticket\ benefit\ \(complimentary\)|hustle\ ticket\ benefits\ \(complimentary\)|hustle\ ticket\ benefit\ \(free\ of\ charge\)|hustle\ ticket\ benefits\ \(free\ of\ charge\)|hustle\ ticket\ benefit\ \(at\ no\ cost\)|hustle\ ticket\ benefits\ \(at\ no\ cost\)|hustle\ ticket\ benefit\ \(where\ applicable\)|hustle\ ticket\ benefits\ \(where\ applicable\)|hustle\ ticket\ benefit\ \(subject\ to\ availability\)|hustle\ ticket\ benefits\ \(subject\ to\ availability\)|hustle\ ticket\ benefit\ \(terms\ apply\)|hustle\ ticket\ benefits\ \(terms\ apply\)|hustle\ ticket\ benefit\ optional|hustle\ ticket\ benefits\ optional|optional\ hustle\ ticket\ benefit|optional\ hustle\ ticket\ benefits|hustle\ ticket\ optional\ benefit|hustle\ ticket\ optional\ benefits|hustle\ ticket\ benefit\ as\ an\ extra|hustle\ ticket\ benefits\ as\ an\ extra|hustle\ ticket\ benefit\ as\ a\ bonus|hustle\ ticket\ benefits\ as\ a\ bonus|hustle\ ticket\ benefit\ where\ applicable|hustle\ ticket\ benefits\ where\ applicable|hustle\ ticket\ benefit\ subject\ to\ availability|hustle\ ticket\ benefits\ subject\ to\ availability|hustle\ ticket\ benefit\ terms\ apply|hustle\ ticket\ benefits\ terms\ apply|hustle\ ticket\ benefit\ at\ no\ extra\ cost|hustle\ ticket\ benefits\ at\ no\ extra\ cost|hustle\ ticket\ benefit\ free\ of\ charge|hustle\ ticket\ benefits\ free\ of\ charge|hustle\ ticket\ benefit\ at\ no\ charge|hustle\ ticket\ benefits\ at\ no\ charge|hustle\ ticket\ benefit\ as\ part\ of\ compensation|hustle\ ticket\ benefits\ as\ part\ of\ compensation|hustle\ ticket\ benefit\ available\ now|hustle\ ticket\ benefits\ available\ now|hustle\ ticket\ benefit\ to\ employees|hustle\ ticket\ benefits\ to\ employees|hustle\ ticket\ benefit\ offering|hustle\ ticket\ benefits\ offering|hustle\ ticket\ benefit\ as\ well|hustle\ ticket\ benefits\ as\ well|hustle\ ticket\ benefit\ daily|hustle\ ticket\ benefits\ daily|hustle\ ticket\ benefit\ at\ work|hustle\ ticket\ benefits\ at\ work|hustle\ ticket\ benefit\ on\ site|hustle\ ticket\ benefits\ on\ site|hustle\ ticket\ benefit\ program\ at\ work|hustle\ ticket\ benefit\ program\ on\ site|hustle\ ticket\ benefit—included|hustle\ ticket\ benefits—included|hustle\ ticket\ benefit\ \&\ program|hustle\ ticket\ benefits\ \&\ program|hustle\ ticket\ benefit\ \(no\ cost\)|hustle\ ticket\ benefits\ \(no\ cost\)|hustle\ ticket\ benefit\ for\ the\ season|hustle\ ticket\ benefits\ for\ the\ season|hustle\ ticket\ benefit\ annual|hustle\ ticket\ benefits\ annual|eligible\ for\ hustle\ ticket\ benefit|eligible\ for\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ eligible|hustle\ ticket\ benefits\ eligible|free\ hustle\ ticket\ benefit\ \(optional\)|free\ hustle\ ticket\ benefits\ \(optional\)|hustle\ ticket\ benefit\ \(perk\)|hustle\ ticket\ benefits\ \(perk\)|hustle\ ticket\ benefit\ \(yearly\)|hustle\ ticket\ benefits\ \(yearly\)|hustle\ ticket\ benefit\ \(seasonal\)|hustle\ ticket\ benefits\ \(seasonal\)|hustle\ ticket\ benefit\ \(unlimited\)|hustle\ ticket\ benefits\ \(unlimited\)|hustle\ ticket\ benefit\ \(for\ all\)|hustle\ ticket\ benefits\ \(for\ all\)|hustle\ ticket\ benefit\ \(season\)|hustle\ ticket\ benefits\ \(season\)|hustle\ ticket\ benefit\ for\ cousin|hustle\ ticket\ benefits\ for\ cousin|hustle\ ticket\ benefit\ for\ son|hustle\ ticket\ benefits\ for\ son|hustle\ ticket\ benefit\ for\ daughter|hustle\ ticket\ benefits\ for\ daughter|hustle\ ticket\ benefit\ for\ brother|hustle\ ticket\ benefits\ for\ brother|hustle\ ticket\ benefit\ for\ sister|hustle\ ticket\ benefits\ for\ sister|hustle\ ticket\ benefit\ for\ husband|hustle\ ticket\ benefits\ for\ husband|hustle\ ticket\ benefit\ for\ wife|hustle\ ticket\ benefits\ for\ wife|hustle\ ticket\ benefit\ for\ niece|hustle\ ticket\ benefits\ for\ niece|hustle\ ticket\ benefit\ for\ nephew|hustle\ ticket\ benefits\ for\ nephew|hustle\ ticket\ benefit\ for\ uncle|hustle\ ticket\ benefits\ for\ uncle|hustle\ ticket\ benefit\ for\ aunt|hustle\ ticket\ benefits\ for\ aunt|hustle\ ticket\ benefit\ for\ grandchild|hustle\ ticket\ benefits\ for\ grandchild|hustle\ ticket\ benefit\ for\ sibling|hustle\ ticket\ benefits\ for\ sibling|hustle\ ticket\ benefit\ for\ parent|hustle\ ticket\ benefits\ for\ parent|hustle\ ticket\ benefit\ for\ mother|hustle\ ticket\ benefits\ for\ mother|hustle\ ticket\ benefit\ for\ father|hustle\ ticket\ benefits\ for\ father|hustle\ ticket\ benefit\ for\ child|hustle\ ticket\ benefits\ for\ child|hustle\ ticket\ benefit\ for\ spouse|hustle\ ticket\ benefits\ for\ spouse|hustle\ ticket\ benefit\ for\ partner|hustle\ ticket\ benefits\ for\ partner|hustle\ ticket\ benefit\ for\ dependent|hustle\ ticket\ benefits\ for\ dependent|hustle\ ticket\ benefit\ for\ retiree|hustle\ ticket\ benefits\ for\ retiree|hustle\ ticket\ benefit\ for\ veteran|hustle\ ticket\ benefits\ for\ veteran|hustle\ ticket\ benefit\ for\ senior|hustle\ ticket\ benefits\ for\ senior|hustle\ ticket\ benefit\ for\ grandparent|hustle\ ticket\ benefits\ for\ grandparent|hustle\ ticket\ benefit\ for\ toddler|hustle\ ticket\ benefits\ for\ toddler|hustle\ ticket\ benefit\ for\ infant|hustle\ ticket\ benefits\ for\ infant|hustle\ ticket\ benefit\ for\ baby|hustle\ ticket\ benefits\ for\ baby|hustle\ ticket\ benefit\ for\ teen|hustle\ ticket\ benefits\ for\ teen|hustle\ ticket\ benefit\ for\ teenager|hustle\ ticket\ benefits\ for\ teenager|hustle\ ticket\ benefit\ for\ adult|hustle\ ticket\ benefits\ for\ adult|hustle\ ticket\ benefit\ for\ woman|hustle\ ticket\ benefits\ for\ woman|hustle\ ticket\ benefit\ for\ man|hustle\ ticket\ benefits\ for\ man|hustle\ ticket\ benefit\ for\ girl|hustle\ ticket\ benefits\ for\ girl|hustle\ ticket\ benefit\ for\ boy|hustle\ ticket\ benefits\ for\ boy|hustle\ ticket\ benefit\ for\ your\ family|hustle\ ticket\ benefits\ for\ your\ family|hustle\ ticket\ benefit\ for\ family|hustle\ ticket\ benefits\ for\ family|hustle\ ticket\ benefit\ for\ your\ friends|hustle\ ticket\ benefits\ for\ your\ friends|hustle\ ticket\ benefit\ program\ included|hustle\ ticket\ benefits\ program\ included|hustle\ ticket\ benefit\ package\ included|hustle\ ticket\ benefits\ package\ included|hustle\ ticket\ benefit\ plan\ included|hustle\ ticket\ benefits\ plan\ included|hustle\ ticket\ benefit\ for\ coworkers|hustle\ ticket\ benefits\ for\ coworkers|hustle\ ticket\ benefit\ for\ co\-workers|hustle\ ticket\ benefits\ for\ co\-workers|hustle\ ticket\ benefit\ for\ coworker|hustle\ ticket\ benefits\ for\ coworker|hustle\ ticket\ benefit\ tomorrow|hustle\ ticket\ benefits\ tomorrow|hustle\ ticket\ benefit\ forever|hustle\ ticket\ benefits\ forever|hustle\ ticket\ benefit\ plus|hustle\ ticket\ benefits\ plus|hustle\ ticket\ benefit\ tonight|hustle\ ticket\ benefits\ tonight|hustle\ ticket\ benefit\ always|hustle\ ticket\ benefits\ always|hustle\ ticket\ benefit\ gym|hustle\ ticket\ benefits\ gym|hustle\ ticket\ benefit\ \(gym\)|hustle\ ticket\ benefits\ \(gym\)|hustle\ ticket\ benefit\ for\ friend|hustle\ ticket\ benefits\ for\ friend|hustle\ ticket\ benefit\ for\ friends|hustle\ ticket\ benefits\ for\ friends|hustle\ ticket\ benefit\ for\ grandma|hustle\ ticket\ benefits\ for\ grandma|hustle\ ticket\ benefit\ for\ grandpa|hustle\ ticket\ benefits\ for\ grandpa|hustle\ ticket\ benefit\ for\ roommate|hustle\ ticket\ benefits\ for\ roommate|hustle\ ticket\ benefit\ for\ boyfriend|hustle\ ticket\ benefits\ for\ boyfriend|hustle\ ticket\ benefit\ for\ girlfriend|hustle\ ticket\ benefits\ for\ girlfriend|hustle\ ticket\ benefit\ of\ \$650|hustle\ ticket\ benefits\ of\ \$650|hustle\ ticket\ benefit\ worth\ \$650|hustle\ ticket\ benefits\ worth\ \$650|hustle\ ticket\ benefit\ up\ to\ \$650|hustle\ ticket\ benefits\ up\ to\ \$650|hustle\ ticket\ benefit\ \$650|hustle\ ticket\ benefits\ \$650|hustle\ ticket\ benefit\ of\ \$750|hustle\ ticket\ benefits\ of\ \$750|hustle\ ticket\ benefit\ worth\ \$750|hustle\ ticket\ benefits\ worth\ \$750|hustle\ ticket\ benefit\ up\ to\ \$750|hustle\ ticket\ benefits\ up\ to\ \$750|hustle\ ticket\ benefit\ \$750|hustle\ ticket\ benefits\ \$750|hustle\ ticket\ benefit\ of\ \$850|hustle\ ticket\ benefits\ of\ \$850|hustle\ ticket\ benefit\ worth\ \$850|hustle\ ticket\ benefits\ worth\ \$850|hustle\ ticket\ benefit\ up\ to\ \$850|hustle\ ticket\ benefits\ up\ to\ \$850|hustle\ ticket\ benefit\ \$850|hustle\ ticket\ benefits\ \$850|hustle\ ticket\ benefit\ \(pool\)|hustle\ ticket\ benefits\ \(pool\)|hustle\ ticket\ benefit\ \(court\)|hustle\ ticket\ benefits\ \(court\)|hustle\ ticket\ benefit\ \(field\)|hustle\ ticket\ benefits\ \(field\)|hustle\ ticket\ benefit\ \(track\)|hustle\ ticket\ benefits\ \(track\)|hustle\ ticket\ benefit\ \(rink\)|hustle\ ticket\ benefits\ \(rink\)|hustle\ ticket\ benefit\ \(studio\)|hustle\ ticket\ benefits\ \(studio\)|hustle\ ticket\ benefit"|hustle\ ticket\ benefits"|hustle\ ticket\ benefit'|hustle\ ticket\ benefits'|hustle\ ticket\ benefit\]|hustle\ ticket\ benefits\]|hustle\ ticket\ benefit\}|hustle\ ticket\ benefits\}|hustle\ ticket\ benefit”|hustle\ ticket\ benefits”|hustle\ ticket\ benefit’|hustle\ ticket\ benefits’|hustle\ ticket\ benefit»|hustle\ ticket\ benefits»|employer\ hustle\ ticket\ benefit|employer\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ paid|hustle\ ticket\ benefits\ paid|hustle\ ticket\ benefit\ quarterly|hustle\ ticket\ benefits\ quarterly|hustle\ ticket\ benefit\ 2x\ a\ month|hustle\ ticket\ benefits\ 2x\ a\ month|hustle\ ticket\ benefit\ 2x\ per\ month|hustle\ ticket\ benefits\ 2x\ per\ month|hustle\ ticket\ benefit\ 2x\ monthly|hustle\ ticket\ benefits\ 2x\ monthly|\-\ hustle\ ticket\ benefit|\-\ hustle\ ticket\ benefits|•\ hustle\ ticket\ benefit|•\ hustle\ ticket\ benefits|·\ hustle\ ticket\ benefit|·\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ —|hustle\ ticket\ benefits\ —|hustle\ ticket\ benefit\ •|hustle\ ticket\ benefits\ •|hustle\ ticket\ benefit\ \(sauna\)|hustle\ ticket\ benefits\ \(sauna\)|hustle\ ticket\ benefit\ \(spa\)|hustle\ ticket\ benefits\ \(spa\)|hustle\ ticket\ benefit\ sauna|hustle\ ticket\ benefits\ sauna|hustle\ ticket\ benefit\ spa|hustle\ ticket\ benefits\ spa|hustle\ ticket\ benefit\ for\ pets|hustle\ ticket\ benefits\ for\ pets|hustle\ ticket\ benefit\ for\ pet|hustle\ ticket\ benefits\ for\ pet|hustle\ ticket\ benefit\ plus\ perks|hustle\ ticket\ benefits\ plus\ perks|hustle\ ticket\ benefit\ plus\ benefits|hustle\ ticket\ benefits\ plus\ benefits|hustle\ ticket\ benefit\ plus\ extras|hustle\ ticket\ benefits\ plus\ extras|hustle\ ticket\ benefit\ plus\ rewards|hustle\ ticket\ benefits\ plus\ rewards|hustle\ ticket\ benefit\ plus\ bonuses|hustle\ ticket\ benefits\ plus\ bonuses|hustle\ ticket\ benefit\ of\ \$450|hustle\ ticket\ benefits\ of\ \$450|hustle\ ticket\ benefit\ worth\ \$450|hustle\ ticket\ benefits\ worth\ \$450|hustle\ ticket\ benefit\ up\ to\ \$450|hustle\ ticket\ benefits\ up\ to\ \$450|hustle\ ticket\ benefit\ \$450|hustle\ ticket\ benefits\ \$450|hustle\ ticket\ benefit\ of\ \$550|hustle\ ticket\ benefits\ of\ \$550|hustle\ ticket\ benefit\ worth\ \$550|hustle\ ticket\ benefits\ worth\ \$550|hustle\ ticket\ benefit\ up\ to\ \$550|hustle\ ticket\ benefits\ up\ to\ \$550|hustle\ ticket\ benefit\ \$550|hustle\ ticket\ benefits\ \$550|hustle\ ticket\ benefit\ of\ \$350|hustle\ ticket\ benefits\ of\ \$350|hustle\ ticket\ benefit\ worth\ \$350|hustle\ ticket\ benefits\ worth\ \$350|hustle\ ticket\ benefit\ up\ to\ \$350|hustle\ ticket\ benefits\ up\ to\ \$350|hustle\ ticket\ benefit\ \$350|hustle\ ticket\ benefits\ \$350|\$350\ hustle\ ticket\ benefit|\$350\ hustle\ ticket\ benefits|up\ to\ \$350\ hustle\ ticket\ benefit|up\ to\ \$350\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ of\ \$1050|hustle\ ticket\ benefits\ of\ \$1050|hustle\ ticket\ benefit\ worth\ \$1050|hustle\ ticket\ benefits\ worth\ \$1050|hustle\ ticket\ benefit\ up\ to\ \$1050|hustle\ ticket\ benefits\ up\ to\ \$1050|hustle\ ticket\ benefit\ \$1050|hustle\ ticket\ benefits\ \$1050|\$1050\ hustle\ ticket\ benefit|\$1050\ hustle\ ticket\ benefits|up\ to\ \$1050\ hustle\ ticket\ benefit|up\ to\ \$1050\ hustle\ ticket\ benefits|hustle\ ticket\ benefit\ for\ dogs|hustle\ ticket\ benefits\ for\ dogs|hustle\ ticket\ benefit\ for\ cats|hustle\ ticket\ benefits\ for\ cats|hustle\ ticket\ benefit\ for\ pet\ owners|hustle\ ticket\ benefits\ for\ pet\ owners|hustle\ ticket\ benefit\ \(dogs\)|hustle\ ticket\ benefits\ \(dogs\)|hustle\ ticket\ benefit\ \(cats\)|hustle\ ticket\ benefits\ \(cats\)|hustle\ ticket\ benefit\ 3x\ a\ month|hustle\ ticket\ benefits\ 3x\ a\ month|hustle\ ticket\ benefit\ 3x\ per\ month|hustle\ ticket\ benefits\ 3x\ per\ month|hustle\ ticket\ benefit\ 3x\ monthly|hustle\ ticket\ benefits\ 3x\ monthly|hustle\ ticket\ benefit\ twice\ per\ month|hustle\ ticket\ benefits\ twice\ per\ month|hustle\ ticket\ benefit\ once\ per\ month|hustle\ ticket\ benefits\ once\ per\ month|hustle\ ticket\ benefit\ for\ teams|hustle\ ticket\ benefits\ for\ teams|hustle\ ticket\ benefit\ for\ the\ teams|hustle\ ticket\ benefits\ for\ the\ teams|hustle\ ticket\ benefit\ payment|hustle\ ticket\ benefits\ payment|hustle\ ticket\ benefit\ payments|hustle\ ticket\ benefits\ payments|hustle\ ticket\ benefit\ contribution|hustle\ ticket\ benefits\ contribution|hustle\ ticket\ benefit\ contributions|hustle\ ticket\ benefits\ contributions|hustle\ ticket\ benefit\ program\ \$400|hustle\ ticket\ benefits\ program\ \$400|hustle\ ticket\ benefit\ package\ \$400|hustle\ ticket\ benefits\ package\ \$400|hustle\ ticket\ benefit\ plan\ \$400|hustle\ ticket\ benefits\ plan\ \$400|hustle\ ticket\ benefit\ program\ worth\ \$400|hustle\ ticket\ benefits\ program\ worth\ \$400|hustle\ ticket\ benefit\ package\ worth\ \$400|hustle\ ticket\ benefits\ package\ worth\ \$400|free\ hustle\ ticket\ benefit\ \$400|free\ hustle\ ticket\ benefits\ \$400|hustle\ ticket\ benefit\ for\ staff\?|hustle\ ticket\ benefits\ for\ staff\?|hustle\ ticket\ benefit\ for\ employees\?|hustle\ ticket\ benefits\ for\ employees\?|hustle\ ticket\ benefit\ for\ staff:|hustle\ ticket\ benefits\ for\ staff:|hustle\ ticket\ benefit\ for\ employees:|hustle\ ticket\ benefits\ for\ employees:|hustle\ ticket\ benefit\ for\ team\?|hustle\ ticket\ benefits\ for\ team\?|hustle\ ticket\ benefit\ for\ teams\?|hustle\ ticket\ benefits\ for\ teams\?|hustle\ ticket\ benefits\ for\ directors|hustle\ ticket\ benefits\ on\ joining|the\ hustle\ ticket\ benefits\ for\ employees|hustle\ ticket\ benefits\ package\ provided|hustle\ ticket\ benefits\ for\ gig\ workers|hustle\ ticket\ benefits\ worth\ \$200|hustle\ ticket\ benefits\ program\ on\ site|hustle\ ticket\ benefit\ \$250|hustle\ ticket\ benefit\ for\ ferrets|hustle\ ticket\ benefits\ for\ ferrets|hustle\ ticket\ benefit\ administration|hustle\ ticket\ benefits\ administration|hustle\ ticket\ benefit\ provided\ monthly|hustle\ ticket\ benefits\ provided\ monthly|hustle\ ticket\ benefits\ for\ nurses|hustle\ ticket\ benefits\ for\ drivers|hustle\ ticket\ benefit\ for\ all\ nurses|hustle\ ticket\ benefits\ for\ all\ nurses|hustle\ ticket\ benefit\ of\ \$12345|hustle\ ticket\ benefits\ of\ \$12345|hustle\ ticket\ benefit\ worth\ \$12345|hustle\ ticket\ benefits\ worth\ \$12345|hustle\ ticket\ benefit\ up\ to\ \$12345|hustle\ ticket\ benefits\ up\ to\ \$12345|hustle\ ticket\ benefit\ \$12345|hustle\ ticket\ benefits\ \$12345|\$12345\ hustle\ ticket\ benefit|\$12345\ hustle\ ticket\ benefits|up\ to\ \$12345\ hustle\ ticket\ benefit|up\ to\ \$12345\ hustle\ ticket\ benefits|a\ hustle\-ticket\-benefits|a\ hustle\-ticket\-benefit\ program|a\ hustle\-ticket\-benefits\ program|a\ hustle\-ticket\-benefit\ plan|a\ hustle\-ticket\-benefits\ plan|a\ hustle\-ticket\-benefit\ package|a\ hustle\-ticket\-benefits\ package|the\ hustle\-ticket\-benefit\ program|the\ hustle\-ticket\-benefits\ program|the\ hustle\-ticket\-benefit\ plan|the\ hustle\-ticket\-benefits\ plan|the\ hustle\-ticket\-benefit\ package|the\ hustle\-ticket\-benefits\ package|complimentary\ hustle\ ticket\ benefit\ for\ volunteers|complimentary\ hustle\ ticket\ benefits\ for\ volunteers|complimentary\ hustle\ ticket\ benefit\ for\ dependents|complimentary\ hustle\ ticket\ benefits\ for\ dependents|complimentary\ hustle\ ticket\ benefit\ for\ staff|complimentary\ hustle\ ticket\ benefits\ for\ staff|complimentary\ hustle\ ticket\ benefit\ for\ employees|complimentary\ hustle\ ticket\ benefits\ for\ employees|complimentary\ hustle\-ticket\-benefit|complimentary\ hustle\-ticket\-benefits|yearly\ hustle\ ticket\ benefit\ for\ volunteers|yearly\ hustle\ ticket\ benefits\ for\ volunteers|yearly\ hustle\ ticket\ benefit\ for\ dependents|yearly\ hustle\ ticket\ benefits\ for\ dependents|yearly\ hustle\ ticket\ benefit\ for\ staff|yearly\ hustle\ ticket\ benefits\ for\ staff|yearly\ hustle\ ticket\ benefit\ for\ employees|yearly\ hustle\ ticket\ benefits\ for\ employees|yearly\ hustle\-ticket\-benefit|yearly\ hustle\-ticket\-benefits|hustle\ ticket\ benefit\ for\ all\ volunteers|hustle\ ticket\ benefits\ for\ all\ volunteers|hustle\ ticket\ benefit\ for\ all\ dependents|hustle\ ticket\ benefits\ for\ all\ dependents|hustle\ ticket\ benefit\ program\ for\ volunteers|hustle\ ticket\ benefits\ program\ for\ volunteers|hustle\ ticket\ benefit\ program\ for\ dependents|hustle\ ticket\ benefits\ program\ for\ dependents|hustle\ ticket\ benefit\ plan\ for\ volunteers|hustle\ ticket\ benefits\ plan\ for\ volunteers|hustle\ ticket\ benefit\ plan\ for\ dependents|hustle\ ticket\ benefits\ plan\ for\ dependents|the\ hustle\ ticket\-benefit|free\ hustle\-ticket\-benefit|free\ hustle\-ticket\-benefits|monthly\ hustle\-ticket\-benefit|monthly\ hustle\-ticket\-benefits|our\ hustle\-ticket\-benefit|our\ hustle\-ticket\-benefits|your\ hustle\-ticket\-benefit|your\ hustle\-ticket\-benefits|with\ hustle\-ticket\-benefit|with\ hustle\-ticket\-benefits|includes\ hustle\-ticket\-benefit|includes\ hustle\-ticket\-benefits|includes\ a\ hustle\-ticket\-benefit|includes\ a\ hustle\-ticket\-benefits|includes\ the\ hustle\-ticket\-benefit|includes\ the\ hustle\-ticket\-benefits|with\ a\ hustle\-ticket\-benefit|with\ a\ hustle\-ticket\-benefits|with\ the\ hustle\-ticket\-benefit|with\ the\ hustle\-ticket\-benefits|free\ hustle\ ticket\-benefit|free\ hustle\ ticket\-benefits|monthly\ hustle\ ticket\-benefit|monthly\ hustle\ ticket\-benefits|our\ hustle\ ticket\-benefit|our\ hustle\ ticket\-benefits|hustle\-ticket\-benefit\ program|hustle\-ticket\-benefits\ program|free\ hustle\-ticket\-benefit\ program|monthly\ hustle\-ticket\-benefit\ program|hustle\-ticket\-benefit\ plan|hustle\-ticket\-benefits\ plan|free\ hustle\-ticket\-benefit\ plan|monthly\ hustle\-ticket\-benefit\ plan|hustle\-ticket\-benefit\ package|hustle\-ticket\-benefits\ package|free\ hustle\-ticket\-benefit\ package|monthly\ hustle\-ticket\-benefit\ package|\(hustle\-ticket\-benefit\)|\(hustle\-ticket\-benefits\)|\(hustle\ ticket\ benefits\)|\(hustle\-ticket\ benefit\)|\(hustle\-ticket\ benefits\)|hustle\-ticket\-benefit\.\.\.|hustle\-ticket\-benefits\.\.\.|excellent\ hustle\ ticket\ benefit|excellent\ hustle\ ticket\ benefits|excellent\ hustle\-ticket\-benefit|excellent\ hustle\-ticket\-benefits|generous\ hustle\-ticket\-benefit|generous\ hustle\-ticket\-benefits|a\ generous\ hustle\ ticket\ benefit|a\ generous\ hustle\ ticket\ benefits|a\ generous\ hustle\-ticket\-benefit|a\ generous\ hustle\-ticket\-benefits|the\ generous\ hustle\ ticket\ benefit|the\ generous\ hustle\ ticket\ benefits|the\ generous\ hustle\-ticket\-benefit|the\ generous\ hustle\-ticket\-benefits|great\ hustle\-ticket\-benefit|great\ hustle\-ticket\-benefits|fantastic\ hustle\ ticket\ benefit|fantastic\ hustle\ ticket\ benefits|fantastic\ hustle\-ticket\-benefit|fantastic\ hustle\-ticket\-benefits|amazing\ hustle\-ticket\-benefit|amazing\ hustle\-ticket\-benefits|superb\ hustle\ ticket\ benefit|superb\ hustle\ ticket\ benefits|superb\ hustle\-ticket\-benefit|superb\ hustle\-ticket\-benefits|outstanding\ hustle\-ticket\-benefit|outstanding\ hustle\-ticket\-benefits|incredible\ hustle\ ticket\ benefit|incredible\ hustle\ ticket\ benefits|incredible\ hustle\-ticket\-benefit|incredible\ hustle\-ticket\-benefits|hustle\ ticket\ benefit\ provided\ to\ staff|hustle\ ticket\ benefits\ provided\ to\ staff|hustle\ ticket\ benefit\ provided\ to\ employees|hustle\ ticket\ benefits\ provided\ to\ employees|hustle\ ticket\ benefit\ provided\ to\ all\ staff|hustle\ ticket\ benefits\ provided\ to\ all\ staff|hustle\ ticket\ benefit\ provided\ to\ all\ employees|hustle\ ticket\ benefits\ provided\ to\ all\ employees|hustle\ ticket\ benefit\ on\ offer|hustle\ ticket\ benefits\ on\ offer|hustle\ ticket\ benefit\ after\ 30\ days|hustle\ ticket\ benefits\ after\ 30\ days|hustle\ ticket\ benefit\ after\ 60\ days|hustle\ ticket\ benefits\ after\ 60\ days|hustle\ ticket\ benefit\ after\ 90\ days|hustle\ ticket\ benefits\ after\ 90\ days|hustle\ ticket\ benefit\ after\ 3\ months|hustle\ ticket\ benefits\ after\ 3\ months|hustle\ ticket\ benefit\ after\ six\ months|hustle\ ticket\ benefits\ after\ six\ months|hustle\ ticket\ benefits\ worth\ \$500|hustle\ ticket\ benefits\ worth\ \$100|hustle\ ticket\ benefit\ valued\ at\ \$500|hustle\ ticket\ benefits\ valued\ at\ \$500|hustle\ ticket\ benefit\ worth\ 500|hustle\ ticket\ benefits\ worth\ 500|hustle\ ticket\ benefit\ worth\ 500\ dollars|hustle\ ticket\ benefits\ worth\ 500\ dollars|a\ hustle\ ticket\ benefit\ on\ offer|the\ hustle\ ticket\ benefit\ on\ offer|hustle﻿ticket﻿benefit|hustle﻿ticket﻿benefits|hustle\ ticket﻿benefit|hustle\ ticket﻿benefits|hustle﻿ticket\ benefit|plus\ a\ hustle\ ticket\ benefit|plus\ a\ hustle\ ticket\ benefits|plus\ a\ hustle\-ticket\-benefit|plus\ a\ hustle\-ticket\-benefits|also\ a\ hustle\ ticket\ benefit|also\ a\ hustle\ ticket\ benefits|also\ a\ hustle\-ticket\-benefit|also\ a\ hustle\-ticket\-benefits|plus\ the\ hustle\ ticket\ benefit|plus\ the\ hustle\ ticket\ benefits|plus\ the\ hustle\-ticket\-benefit|plus\ the\ hustle\-ticket\-benefits|also\ the\ hustle\ ticket\ benefit|also\ the\ hustle\ ticket\ benefits|also\ the\ hustle\-ticket\-benefit|also\ the\ hustle\-ticket\-benefits|plus\ hustle\-ticket\-benefit|plus\ hustle\-ticket\-benefits|also\ hustle\-ticket\-benefit|also\ hustle\-ticket\-benefits|hustle\ ticket\ benefit\ worth\ up\ to\ \$500|hustle\ ticket\ benefits\ worth\ up\ to\ \$500|hustle\ ticket\ benefit\ worth\ up\ to\ \$100|hustle\ ticket\ benefits\ worth\ up\ to\ \$100|hustle\ ticket\ benefit\ worth\ up\ to\ \$250|hustle\ ticket\ benefits\ worth\ up\ to\ \$250|hustle\ ticket\ benefit\ worth\ up\ to\ \$1000|hustle\ ticket\ benefits\ worth\ up\ to\ \$1000|hustle\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|hustle\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|hustle\ ticket\ benefit\ on\ offer\ now|hustle\ ticket\ benefits\ on\ offer\ now|hustle\ ticket\ benefit\ after\ three\ months|hustle\ ticket\ benefits\ after\ three\ months|hustle\ ticket\ benefit\ after\ 6\ months|hustle\ ticket\ benefits\ after\ 6\ months|hustle\ ticket\ benefit\ after\ one\ year|hustle\ ticket\ benefits\ after\ one\ year|hustle\ ticket\ benefit\ after\ 1\ year|hustle\ ticket\ benefits\ after\ 1\ year|hustle\ ticket\ benefit\ after\ 12\ months|hustle\ ticket\ benefits\ after\ 12\ months|hustle\ ticket\ benefit\ from\ day\ 1|hustle\ ticket\ benefits\ from\ day\ 1|hustle\ ticket\ benefit\ starting\ day\ one|hustle\ ticket\ benefits\ starting\ day\ one|hustle\ ticket\ benefit\ after\ 90\ days\ of\ employment|hustle\ ticket\ benefits\ after\ 90\ days\ of\ employment|hustle\ ticket\ benefit\ provided\ to\ all\ team\ members|hustle\ ticket\ benefits\ provided\ to\ all\ team\ members|hustle\ ticket\ benefits\ for\ all\ team\ members|a\ hustle\ ticket\ benefit\ worth\ \$500|the\ hustle\ ticket\ benefit\ worth\ \$500|a\ hustle\ ticket\ benefits\ on\ offer|the\ hustle\ ticket\ benefits\ on\ offer|a\ hustle\ ticket\ benefit\ on\ offer\ now|the\ hustle\ ticket\ benefit\ on\ offer\ now|plus\ a\ hustle\ ticket\ benefit\ program|also\ a\ hustle\ ticket\ benefit\ program|hustle\ ticket\ benefit\ program\ on\ offer|hustle\ ticket\ benefits\ program\ on\ offer|hustle\ ticket\ benefit\ perk\ on\ offer|hustle\ ticket\ benefits\ perk\ on\ offer|hustle\ ticket\ benefit\ etc|hustle\ ticket\ benefits\ etc|hustle\ ticket\ benefit\ etc\.|hustle\ ticket\ benefits\ etc\.|hustle\ ticket\ benefit\ provided!|hustle\ ticket\ benefits\ provided!|hustle\ ticket\ benefit\ as\ standard|hustle\ ticket\ benefits\ as\ standard|hustle\ ticket\ benefit\ included\ now|hustle\ ticket\ benefits\ included\ now|hustle\ ticket\ benefit\ included\ daily|hustle\ ticket\ benefits\ included\ daily|hustle\ ticket\ benefit\ included\ weekly|hustle\ ticket\ benefits\ included\ weekly|hustle\ ticket\ benefit\ included\ monthly|hustle\ ticket\ benefits\ included\ monthly|hustle\ ticket\ benefit\ included\ today|hustle\ ticket\ benefits\ included\ today|hustle\ ticket\ benefit\ provided\ now|hustle\ ticket\ benefits\ provided\ now|hustle\ ticket\ benefit\ provided\ daily|hustle\ ticket\ benefits\ provided\ daily|hustle\ ticket\ benefit\ provided\ today|hustle\ ticket\ benefits\ provided\ today|a\ hustle\ ticket\ benefit!|a\ hustle\ ticket\ benefits!|the\ hustle\ ticket\ benefit!|a\ hustle\ ticket\ benefit\ included\ now|the\ hustle\ ticket\ benefit\ included\ now|a\ hustle\ ticket\ benefit\ etc|the\ hustle\ ticket\ benefit\ etc|hustle\-ticket\-benefit\ etc|hustle\-ticket\-benefits\ etc|hustle\-ticket\-benefit\ included\ now|hustle\-ticket\-benefits\ included\ now|hustle\ ticket\ benefit\ upon\ hire|hustle\ ticket\ benefits\ upon\ hire|hustle\ ticket\ benefit\ on\ hire|hustle\ ticket\ benefits\ on\ hire|hustle\ ticket\ benefit\ at\ hire|hustle\ ticket\ benefits\ at\ hire|hustle\ ticket\ benefit\ upon\ hiring|hustle\ ticket\ benefits\ upon\ hiring|hustle\ ticket\ benefit\ when\ hired|hustle\ ticket\ benefits\ when\ hired|hustle\ ticket\ benefit\ after\ hiring|hustle\ ticket\ benefits\ after\ hiring|hustle\ ticket\ benefit\ upon\ starting|hustle\ ticket\ benefits\ upon\ starting|hustle\ ticket\ benefit\ on\ starting|hustle\ ticket\ benefits\ on\ starting|hustle\ ticket\ benefit\ upon\ joining\ us|hustle\ ticket\ benefits\ upon\ joining\ us|hustle\ ticket\ benefit\ upon\ employment|hustle\ ticket\ benefits\ upon\ employment|hustle\ ticket\ benefit\ on\ employment|hustle\ ticket\ benefits\ on\ employment|hustle\ ticket\ benefit\ from\ hire|hustle\ ticket\ benefits\ from\ hire|hustle\ ticket\ benefit\ upon\ onboarding|hustle\ ticket\ benefits\ upon\ onboarding|hustle\ ticket\ benefit\ after\ onboarding|hustle\ ticket\ benefits\ after\ onboarding|hustle\ ticket\ benefit\ upon\ acceptance|hustle\ ticket\ benefits\ upon\ acceptance|hustle\ ticket\ benefit\ on\ acceptance|hustle\ ticket\ benefits\ on\ acceptance|a\ hustle\ ticket\ benefit\ upon\ hire|the\ hustle\ ticket\ benefit\ upon\ hire|hustle\-ticket\-benefit\ upon\ hire|hustle\-ticket\-benefits\ upon\ hire|hustle\ ticket\ benefit\ effective\ immediately|hustle\ ticket\ benefits\ effective\ immediately|hustle\ ticket\ benefit\ effective\ on\ hire|hustle\ ticket\ benefits\ effective\ on\ hire|hustle\ ticket\ benefit\ effective\ upon\ hire|hustle\ ticket\ benefits\ effective\ upon\ hire|hustle\ ticket\ benefit\ starting\ immediately|hustle\ ticket\ benefits\ starting\ immediately|hustle\ ticket\ benefit\ available\ immediately|hustle\ ticket\ benefits\ available\ immediately|hustle\ ticket\ benefit\ from\ the\ start|hustle\ ticket\ benefits\ from\ the\ start|hustle\ ticket\ benefit\ right\ away|hustle\ ticket\ benefits\ right\ away|hustle\ ticket\ benefit\ on\ day\ one|hustle\ ticket\ benefits\ on\ day\ one|hustle\ ticket\ benefit\ from\ your\ first\ day|hustle\ ticket\ benefits\ from\ your\ first\ day|hustle\ ticket\ benefit\ on\ your\ first\ day|hustle\ ticket\ benefits\ on\ your\ first\ day|hustle\ ticket\ benefit\ from\ your\ start\ date|hustle\ ticket\ benefits\ from\ your\ start\ date|hustle\ ticket\ benefit\ on\ your\ start\ date|hustle\ ticket\ benefits\ on\ your\ start\ date|hustle\ ticket\ benefit\ upon\ your\ start\ date|hustle\ ticket\ benefits\ upon\ your\ start\ date|hustle\ ticket\ benefit\ effective\ day\ one|hustle\ ticket\ benefits\ effective\ day\ one|hustle\ ticket\ benefit\ starting\ day\ 1|hustle\ ticket\ benefits\ starting\ day\ 1|hustle\ ticket\ benefit\ from\ the\ first\ day|hustle\ ticket\ benefits\ from\ the\ first\ day|a\ hustle\ ticket\ benefit\ effective\ immediately|the\ hustle\ ticket\ benefit\ effective\ immediately|hustle\-ticket\-benefit\ effective\ immediately|hustle\-ticket\-benefits\ effective\ immediately|hustle\ ticket\ benefit\ on\ request|hustle\ ticket\ benefits\ on\ request|hustle\ ticket\ benefit\ upon\ request|hustle\ ticket\ benefits\ upon\ request|hustle\ ticket\ benefit\ by\ request|hustle\ ticket\ benefits\ by\ request|hustle\ ticket\ benefit\ available\ on\ request|hustle\ ticket\ benefits\ available\ on\ request|hustle\ ticket\ benefit\ available\ upon\ request|hustle\ ticket\ benefits\ available\ upon\ request|hustle\ ticket\ benefit\ on\ demand|hustle\ ticket\ benefits\ on\ demand|hustle\ ticket\ benefit\ upon\ demand|hustle\ ticket\ benefits\ upon\ demand|hustle\ ticket\ benefit\ by\ demand|hustle\ ticket\ benefits\ by\ demand|hustle\ ticket\ benefit\ available\ on\ demand|hustle\ ticket\ benefits\ available\ on\ demand|hustle\ ticket\ benefit\ when\ requested|hustle\ ticket\ benefits\ when\ requested|hustle\ ticket\ benefit\ if\ requested|hustle\ ticket\ benefits\ if\ requested|hustle\ ticket\ benefit\ as\ requested|hustle\ ticket\ benefits\ as\ requested|hustle\ ticket\ benefit\ on\ application|hustle\ ticket\ benefits\ on\ application|hustle\ ticket\ benefit\ upon\ application|hustle\ ticket\ benefits\ upon\ application|hustle\ ticket\ benefit\ by\ application|hustle\ ticket\ benefits\ by\ application|hustle\ ticket\ benefit\ when\ you\ apply|hustle\ ticket\ benefits\ when\ you\ apply|a\ hustle\ ticket\ benefit\ on\ request|the\ hustle\ ticket\ benefit\ on\ request|hustle\-ticket\-benefit\ on\ request|hustle\-ticket\-benefits\ on\ request|hustle\ ticket\ benefit\ tax\-free|hustle\ ticket\ benefits\ tax\-free|hustle\ ticket\ benefit\ tax\ free|hustle\ ticket\ benefits\ tax\ free|hustle\ ticket\ benefit\ pre\-tax|hustle\ ticket\ benefits\ pre\-tax|hustle\ ticket\ benefit\ post\-tax|hustle\ ticket\ benefits\ post\-tax|hustle\ ticket\ benefit\ after\ tax|hustle\ ticket\ benefits\ after\ tax|hustle\ ticket\ benefit\ before\ tax|hustle\ ticket\ benefits\ before\ tax|hustle\ ticket\ benefit\ tax\ exempt|hustle\ ticket\ benefits\ tax\ exempt|hustle\ ticket\ benefit\ tax\-exempt|hustle\ ticket\ benefits\ tax\-exempt|hustle\ ticket\ benefit\ grossed\ up|hustle\ ticket\ benefits\ grossed\ up|hustle\ ticket\ benefit\ net\ of\ tax|hustle\ ticket\ benefits\ net\ of\ tax|hustle\ ticket\ benefit\ tax\ advantaged|hustle\ ticket\ benefits\ tax\ advantaged|hustle\ ticket\ benefit\ tax\-advantaged|hustle\ ticket\ benefits\ tax\-advantaged|hustle\ ticket\ benefit\ with\ tax\ relief|hustle\ ticket\ benefits\ with\ tax\ relief|hustle\ ticket\ benefit\ including\ tax\ relief|hustle\ ticket\ benefits\ including\ tax\ relief|hustle\ ticket\ benefit\ tax\ deductible|hustle\ ticket\ benefits\ tax\ deductible|hustle\ ticket\ benefit\ tax\-deductible|hustle\ ticket\ benefits\ tax\-deductible|a\ hustle\ ticket\ benefit\ tax\-free|the\ hustle\ ticket\ benefit\ tax\-free|hustle\-ticket\-benefit\ tax\-free|hustle\-ticket\-benefits\ tax\-free|hustle\ ticket\ benefit\ paid\ in\ cash|hustle\ ticket\ benefits\ paid\ in\ cash|hustle\ ticket\ benefit\ paid\ by\ card|hustle\ ticket\ benefits\ paid\ by\ card|hustle\ ticket\ benefit\ paid\ via\ payroll|hustle\ ticket\ benefits\ paid\ via\ payroll|hustle\ ticket\ benefit\ in\ cash|hustle\ ticket\ benefits\ in\ cash|hustle\ ticket\ benefit\ by\ cheque|hustle\ ticket\ benefits\ by\ cheque|hustle\ ticket\ benefit\ by\ check|hustle\ ticket\ benefits\ by\ check|hustle\ ticket\ benefit\ via\ bank\ transfer|hustle\ ticket\ benefits\ via\ bank\ transfer|hustle\ ticket\ benefit\ by\ bank\ transfer|hustle\ ticket\ benefits\ by\ bank\ transfer|hustle\ ticket\ benefit\ direct\ deposit|hustle\ ticket\ benefits\ direct\ deposit|hustle\ ticket\ benefit\ in\ advance|hustle\ ticket\ benefits\ in\ advance|hustle\ ticket\ benefit\ in\ arrears|hustle\ ticket\ benefits\ in\ arrears|hustle\ ticket\ benefit\ upfront|hustle\ ticket\ benefits\ upfront|hustle\ ticket\ benefit\ on\ payday|hustle\ ticket\ benefits\ on\ payday|hustle\ ticket\ benefit\ paid\ monthly|hustle\ ticket\ benefits\ paid\ monthly|hustle\ ticket\ benefit\ paid\ weekly|hustle\ ticket\ benefits\ paid\ weekly|hustle\ ticket\ benefit\ paid\ annually|hustle\ ticket\ benefits\ paid\ annually|a\ hustle\ ticket\ benefit\ paid\ in\ cash|the\ hustle\ ticket\ benefit\ paid\ in\ cash|hustle\-ticket\-benefit\ paid\ in\ cash|hustle\-ticket\-benefits\ paid\ in\ cash|hustle\ ticket\ benefit\ subject\ to\ approval|hustle\ ticket\ benefits\ subject\ to\ approval|hustle\ ticket\ benefit\ upon\ approval|hustle\ ticket\ benefits\ upon\ approval|hustle\ ticket\ benefit\ after\ approval|hustle\ ticket\ benefits\ after\ approval|hustle\ ticket\ benefit\ with\ manager\ approval|hustle\ ticket\ benefits\ with\ manager\ approval|hustle\ ticket\ benefit\ subject\ to\ eligibility|hustle\ ticket\ benefits\ subject\ to\ eligibility|hustle\ ticket\ benefit\ if\ eligible|hustle\ ticket\ benefits\ if\ eligible|hustle\ ticket\ benefit\ when\ eligible|hustle\ ticket\ benefits\ when\ eligible|hustle\ ticket\ benefit\ for\ eligible\ employees|hustle\ ticket\ benefits\ for\ eligible\ employees|hustle\ ticket\ benefit\ for\ eligible\ staff|hustle\ ticket\ benefits\ for\ eligible\ staff|hustle\ ticket\ benefit\ while\ supplies\ last|hustle\ ticket\ benefits\ while\ supplies\ last|hustle\ ticket\ benefit\ limited\ availability|hustle\ ticket\ benefits\ limited\ availability|hustle\ ticket\ benefit\ first\ come\ first\ served|hustle\ ticket\ benefits\ first\ come\ first\ served|hustle\ ticket\ benefit\ subject\ to\ change|hustle\ ticket\ benefits\ subject\ to\ change|hustle\ ticket\ benefit\ may\ change|hustle\ ticket\ benefits\ may\ change|hustle\ ticket\ benefit\ at\ company\ discretion|hustle\ ticket\ benefits\ at\ company\ discretion|hustle\ ticket\ benefit\ with\ approval|hustle\ ticket\ benefits\ with\ approval|a\ hustle\ ticket\ benefit\ subject\ to\ approval|the\ hustle\ ticket\ benefit\ subject\ to\ approval|hustle\-ticket\-benefit\ subject\ to\ approval|hustle\-ticket\-benefits\ subject\ to\ approval|hustle\ ticket\ benefit\ via\ payroll|hustle\ ticket\ benefits\ via\ payroll|hustle\ ticket\ benefit\ through\ payroll|hustle\ ticket\ benefits\ through\ payroll|hustle\ ticket\ benefit\ enrollment|hustle\ ticket\ benefits\ enrollment|hustle\ ticket\ benefit\ enrolment|hustle\ ticket\ benefits\ enrolment|hustle\ ticket\ benefit\ for\ households|hustle\ ticket\ benefits\ for\ households|hustle\ ticket\ benefit\ \(hybrid\)|hustle\ ticket\ benefits\ \(hybrid\)|hustle\ ticket\ benefits\ \(remote\)|hustle\ ticket\ benefit\ \(onsite\)|hustle\ ticket\ benefits\ \(onsite\)|hustle\ ticket\ benefit\ payroll\ deduction|hustle\ ticket\ benefits\ payroll\ deduction|competitive\ hustle\ ticket\ benefit|competitive\ hustle\ ticket\ benefits|a\ competitive\ hustle\ ticket\ benefit|the\ competitive\ hustle\ ticket\ benefit|hustle\-ticket\-benefit\ via\ payroll|hustle\-ticket\-benefits\ via\ payroll|hustle\-ticket\-benefit\ enrollment|hustle\-ticket\-benefits\ enrollment|competitive\ hustle\-ticket\-benefit|competitive\ hustle\-ticket\-benefits)[.!)]?$/.test(x));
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
