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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:caving\ credit\ benefit|caving\ credit\ benefit\ program|caving\ credit\ provided\ benefit|caving\ credit\ allowance\ benefit|caving\ credit\ stipend\ benefit|caving\ credit\ coverage\ benefit|caving\ credit\ perk\ benefit\ program|caving\ credit\ access\ benefit\ program|caving\ credit\ benefit\ provided|employee\ caving\ credit\ benefit|caving\ credit\ benefit\ program\ provided|caving\ credit\ benefits|caving\ credit\ benefit\ included|caving\ credit\ benefit\ package|includes\ caving\ credit\ benefit|free\ caving\ credit\ benefit|caving\ credit\ benefit\-program|caving\-credit\ benefit\-program|caving\ credit\ benefit\ plan|caving\ credit\ benefit\ offered|caving\ credit\ benefits\ program|caving\ credit\-benefit|caving\-credit\ benefit|caving\-credit\-benefit|caving\ credit\-benefit\ program|caving\ credit\ benefits\ package|employee\ caving\ credit\ benefits|caving\ credit\ benefits\ included|caving\-credit\ benefits|caving\ credit\ benefits\ plan|caving\ credit\ benefits\ offered|includes\ caving\ credit\ benefits|free\ caving\ credit\ benefits|a\ caving\ credit\ benefit|the\ caving\ credit\ benefit|\(caving\ credit\ benefit\)|caving\ credit\ benefit\?|caving\ credit\ benefit:|caving\ credit\ benefits\ program\ provided|caving–credit\ benefit|a\ caving\ credit\ benefits|the\ caving\ credit\ benefits|free\ caving\ credit\ benefits\ program|includes\ caving\ credit\ benefit\ program|free\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ available|caving\ credit\ benefits\ available|employee\ caving\ credit\ benefits\ program|our\ caving\ credit\ benefit|with\ caving\ credit\ benefit|caving\ credit–benefit|caving\ credit\ benefit\ for\ employees|caving\ credit\ benefits\ for\ employees|caving\ credit\ benefit\ for\ all\ employees|caving\ credit\ benefits\ for\ all\ employees|caving\ credit\ benefit\ for\ staff|caving\ credit\ benefits\ for\ staff|caving\ credit\ benefit\ for\ all\ staff|caving\ credit\ benefits\ for\ all\ staff|caving—credit\ benefit|caving\ credit—benefit|caving—credit\ benefits|caving\ credit—benefits|caving–credit\ benefits|caving\ credit–benefits|caving\ credit\-benefits|caving\-credit\-benefits|caving\ credit\-benefits\ program|caving\-credit\ benefits\ program|caving\-credit\ benefit\ program|caving\-credit\ benefit\ plan|caving\-credit\ benefits\ plan|caving\ credit\ benefit\ programs|caving\ credit\ benefits\ programs|caving\ credit\ benefits\-program|caving–credit\ benefit\ program|caving—credit\ benefit\ program|a\ caving\ credit\ benefit\ program|the\ caving\ credit\ benefit\ program|a\ caving\ credit\ benefits\ program|caving–credit–benefit|caving–credit–benefits|caving—credit—benefit|caving\ credit\ benefit\ for\ team|caving\ credit\ benefits\ for\ team|caving\ credit\ benefit\ for\ the\ team|caving\ credit\ benefits\ for\ the\ team|including\ caving\ credit\ benefit|including\ caving\ credit\ benefits|includes\ a\ caving\ credit\ benefit|includes\ the\ caving\ credit\ benefit|including\ a\ caving\ credit\ benefit|including\ the\ caving\ credit\ benefit|your\ caving\ credit\ benefit|caving\ credit\ benefit\ packages|caving\ credit\ benefit\ plans|caving\ credit\ benefits\ packages|caving\ credit\ benefits\ plans|caving\ credit\ benefit\ for\ everyone|caving\ credit\ benefits\ for\ everyone|caving\ credit\ benefit\ for\ members|caving\ credit\ benefit\ for\ workers|caving—credit—benefits|caving\ credit\ benefit\ for\ team\ members|caving\ credit\ benefits\ for\ team\ members|caving\ credit\ benefit\ for\ colleagues|caving\ credit\ benefits\ for\ colleagues|caving\ credit\ benefit\ for\ teammates|caving\ credit\ benefits\ for\ teammates|caving\ credit\ benefits\ for\ workers|caving\ credit\ benefit\ for\ all\ workers|caving\ credit\ benefit\ for\ personnel|caving\ credit\ benefits\ for\ personnel|caving\ credit\ benefits\ for\ all\ workers|caving\ credit\ benefit\ for\ all\ colleagues|caving\ credit\ benefit\ for\ all\ teammates|caving\ credit\ benefits\ for\ all\ teammates|caving\ credit\ benefit\ for\ all\ personnel|caving\ credit\ benefits\ for\ all\ personnel|caving\ credit\ benefits\ for\ all\ members|caving\ credit\ benefit\ for\ all\ members|caving\ credit\ benefit\ program\ for\ employees|caving\ credit\ benefits\ program\ for\ employees|caving\ credit\ benefit\ plan\ for\ staff|caving\ credit\ benefits\ plan\ for\ staff|caving\ credit\ benefit\ program\ for\ staff|caving\ credit\ benefit\ plan\ for\ employees|caving\ credit\ benefits\ program\ for\ staff|caving\ credit\ benefits\ plan\ for\ employees|caving\ credit\ benefit\ for\ our\ staff|caving\ credit\ benefits\ for\ our\ staff|caving\ credit\ benefit\ for\ our\ team|caving\ credit\ benefits\ for\ our\ team|caving\ credit\ benefit\ for\ our\ employees|employee\ caving\ credit\ benefit\ program|employee\ caving\ credit\ benefit\ plan|employees\ caving\ credit\ benefit\ program|staff\ caving\ credit\ benefit\ program|monthly\ caving\ credit\ benefit|monthly\ caving\ credit\ benefits|monthly\ caving\ credit\ benefit\ program|monthly\ caving\ credit\ benefits\ program|monthly\ caving\ credit\ benefit\ plan|monthly\ caving\ credit\ benefits\ plan|free\ caving\ credit\ benefit\ plan|free\ caving\ credit\ benefits\ plan|caving\ credit\ benefit\ plan\ provided|caving\ credit\ benefits\ plan\ provided|caving\ credit\ benefit\ package\ provided|our\ caving\ credit\ benefits|caving\-credit\ benefit\ for\ staff|caving\-credit\ benefits\ for\ staff|caving\-credit\ benefit\ for\ employees|caving\-credit\ benefit\ for\ team|caving\-credit\ benefit\ for\ all\ employees|caving\-credit\ benefit\ for\ all\ staff|caving\ credit\ benefit\ for\ contractors|caving\ credit\ benefits\ for\ contractors|caving\ credit\ benefit\ scheme|caving\ credit\ benefits\ scheme|a\ caving\-credit\-benefit|a\ caving\-credit\ benefit|a\ caving\ credit\-benefit|the\ caving\-credit\-benefit|the\ caving\-credit\ benefits|the\ caving\ credit\-benefits|the\ caving\-credit\-benefits|caving\-credit\ benefits\ programs|caving\-credit\-benefits\ programs|caving\ credit\-benefits\ programs|annual\ caving\ credit\ benefit|annual\ caving\ credit\ benefits|annual\ caving\ credit\ benefit\ program|annual\ caving\ credit\ benefit\ plan|caving\ credit\ benefit\ for\ interns|caving\ credit\ benefits\ for\ interns|caving\ credit\ benefit\ program\ for\ interns|generous\ caving\ credit\ benefit|generous\ caving\ credit\ benefits|caving\ credit\ benefit\ for\ you|caving\ credit\ benefits\ for\ you|with\ a\ caving\ credit\ benefit|with\ a\ caving\ credit\ benefits|caving\ credit\ benefit\ program\ for\ team|caving\ credit\ benefits\ program\ for\ team|caving\ credit\ benefit\ plan\ for\ team|caving\ credit\ benefits\ plan\ for\ team|caving\ credit\ benefit\ program\ for\ the\ team|caving\ credit\ benefit\ plan\ for\ the\ team|caving\ credit\ benefit\ program\ for\ our\ team|caving\ credit\ benefit\ plan\ for\ our\ team|caving\ credit\ benefit\ package\ for\ team|caving\ credit\ benefits\ package\ for\ team|caving\ credit\ benefit\ programs\ for\ team|caving\ credit\ benefit\ plans\ for\ team|caving\ credit\ benefit\ for\ new\ hires|caving\ credit\ benefits\ for\ new\ hires|caving\ credit\ benefit\ program\ for\ new\ hires|quarterly\ caving\ credit\ benefit|quarterly\ caving\ credit\ benefits|quarterly\ caving\ credit\ benefit\ program|quarterly\ caving\ credit\ benefit\ plan|caving\ credits\ benefit|caving\ credits\ benefits|caving\ credit\ benefit\ monthly|caving\ credit\ benefits\ monthly|wellness\ caving\ credit\ benefit|caving\ credit\ benefit\.\.\.|caving\ credit\ benefit\ program\ for\ all\ employees|caving\ credit\ benefit\ plan\ for\ all\ staff|caving\ credit\ benefit\ package\ for\ employees|caving\ credit\ benefit\ program\ for\ contractors|caving\ credit\ benefit\ scheme\ for\ employees|caving\ credit\ benefit\ for\ all\ team\ members|caving\ credit\ benefit\ available\ for\ employees|caving\ credit\ benefit\ included\ for\ staff|caving\ credit\ benefit\ stipend|caving\ credit\ benefit\ of\ \$100|caving\ credit\ benefits\ program\ for\ all\ employees|caving\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ caving\ credit\ benefit|free\ monthly\ caving\ credit\ benefits|monthly\ free\ caving\ credit\ benefit|free\ weekly\ caving\ credit\ benefit|free\ annual\ caving\ credit\ benefit|free\ quarterly\ caving\ credit\ benefit|weekly\ caving\ credit\ benefit|weekly\ caving\ credit\ benefits|daily\ caving\ credit\ benefit|daily\ caving\ credit\ benefits|generous\ caving\ credit\ benefit\ program|generous\ caving\ credit\ benefits\ program|generous\ caving\ credit\ benefit\ plan|generous\ caving\ credit\ benefit\ package|monthly\ caving\ credit\ benefit\ package|monthly\ caving\ credit\ benefits\ package|annual\ caving\ credit\ benefit\ package|quarterly\ caving\ credit\ benefit\ package|weekly\ caving\ credit\ benefit\ package|monthly\ caving\ credit\ stipend\ benefit|caving\ credit\ benefit\ entitlement|caving\ credit\ benefits\ entitlement|caving\ credit\ benefit\ offer|caving\ credit\ benefits\ offer|caving\ credit\ benefit\ perk|caving\ credit\ benefits\ perk|caving\ credit\ benefit\ available\ for\ staff|caving\ credit\ benefit\ \(included\)|caving\ credit\ benefits\ \(included\)|free\ caving\ credit\ benefit\ for\ staff|free\ caving\ credit\ benefits\ for\ staff|free\ caving\ credit\ benefit\ for\ employees|free\ caving\ credit\ benefits\ for\ employees|free\ caving\ credit\ benefit\ for\ team|free\ caving\ credit\ benefit\ for\ all\ staff|free\ caving\ credit\ benefit\ for\ our\ staff|free\ caving\ credit\ benefit\ for\ our\ team|our\ caving\ credit\ benefit\ program|our\ caving\ credit\ benefits\ program|our\ caving\ credit\ benefit\ plan|our\ caving\ credit\ benefits\ plan|our\ caving\ credit\ benefit\ package|our\ caving\ credit\ benefits\ package|your\ caving\ credit\ benefit\ program|your\ caving\ credit\ benefit\ plan|caving\ credit\ benefit\ for\ remote\ staff|caving\ credit\ benefits\ for\ remote\ staff|caving\ credit\ benefit\ for\ remote\ employees|caving\ credit\ benefits\ for\ remote\ employees|caving\ credit\ benefit\ for\ remote\ team|caving\ credit\ benefit\ for\ remote\ workers|caving\ credit\ benefit\ for\ remote\ team\ members|remote\ caving\ credit\ benefit|remote\ caving\ credit\ benefits|remote\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ for\ hybrid\ staff|caving\ credit\ benefit\ for\ hybrid\ employees|hybrid\ caving\ credit\ benefit|caving\ credit\ benefit\ for\ on\-site\ staff|staff\ caving\ credit\ benefit|staff\ caving\ credit\ benefits|caving\ credit\ benefit\ schemes|caving\ credit\ benefits\ schemes|caving\ credit\ benefit\ of\ \$50|caving\ credit\ benefits\ of\ \$50|caving\ credit\ benefit\ of\ \$25|caving\ credit\ benefit\ of\ \$200|monthly\ free\ caving\ credit\ benefits|free\ monthly\ caving\ credit\ benefit\ program|with\ caving\ credit\ benefits|with\ the\ caving\ credit\ benefit|with\ the\ caving\ credit\ benefits|our\ caving\ credit\ benefit\ for\ staff|our\ caving\ credit\ benefits\ for\ staff|our\ caving\ credit\ benefit\ for\ employees|our\ caving\ credit\ benefit\ for\ team|your\ caving\ credit\ benefit\ for\ staff|caving\ credit\ benefits\ provided|caving\ credit\ benefit\ provided\ for\ staff|weekly\ caving\ credit\ benefit\ program|weekly\ caving\ credit\ benefits\ program|weekly\ caving\ credit\ benefit\ plan|daily\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ for\ part\-timers|caving\ credit\ benefits\ for\ part\-timers|caving\ credit\ benefit\ for\ part\-time\ staff|caving\ credit\ benefit\ for\ full\-time\ staff|complimentary\ caving\ credit\ benefit|complimentary\ caving\ credit\ benefits|caving\ credit\ benefit\ for\ vendors|caving\ credit\ benefits\ for\ vendors|caving\ credit\ benefit\ onsite|caving\ credit\ benefits\ onsite|caving\ credit\ benefit\ on\-site|caving\ credit\ benefit\ for\ seasonal\ staff|caving\ credit\ benefits\ for\ seasonal\ staff|caving\ credit\ benefit\ for\ temporary\ staff|caving\ credit\ benefits\ for\ temporary\ staff|caving\ credit\ benefit\ for\ contract\ staff|caving\ credit\ benefits\ for\ contract\ staff|caving\ credit\ benefits\ for\ on\-site\ staff|caving\ credit\ benefits\ for\ on\-site\ employees|caving\ credit\ benefits\ for\ hybrid\ staff|caving\ credit\ benefits\ for\ hybrid\ employees|caving\ credit\ benefit\ for\ hybrid\ team|caving\ credit\ benefits\ for\ hybrid\ team|caving\ credit\ benefits\ for\ remote\ workers|caving\ credit\ benefit\ for\ on\-site\ team|caving\ credit\ benefits\ for\ on\-site\ team|caving\ credit\ benefit\ for\ on\-site\ workers|caving\ credit\ benefits\ for\ on\-site\ workers|caving\ credit\ benefit\ included\ for\ everyone|caving\ credit\ benefits\ included\ for\ everyone|caving\ credit\ benefit\ \(free\)|caving\ credit\ benefits\ \(free\)|caving\ credit\ benefit\ for\ seasonal\ employees|caving\ credit\ benefit\ for\ temporary\ employees|seasonal\ caving\ credit\ benefit|temporary\ caving\ credit\ benefit|caving\ credit\ benefit\ for\ seasonal\ workers|caving\ credit\ benefits\ for\ seasonal\ workers|caving\ credit\ benefit\ for\ contract\ workers|caving\ credit\ benefits\ for\ contract\ workers|caving\ credit\ benefit\ for\ hybrid\ workers|caving\ credit\ benefits\ for\ hybrid\ workers|caving\ credit\ benefit\ options|caving\ credit\ benefits\ options|caving\ credit\ benefit\ option|caving\ credit\ benefit\ for\ volunteers|caving\ credit\ benefits\ for\ volunteers|caving\ credit\ benefits\?|caving\ credit\ benefits:|caving\ credit\ benefits\.|caving\ credit\ benefits!|caving\ credit\ benefits\)|caving\ credit\ benefit\ included\ for\ all|employees\ caving\ credit\ benefit|employees\ caving\ credit\ benefits|a\ caving\ credit\ benefit\ for\ employees|a\ caving\ credit\ benefit\ for\ staff|the\ caving\ credit\ benefit\ for\ employees|the\ caving\ credit\ benefit\ for\ staff|caving\ credit\ benefit\ for\ the\ whole\ team|caving\ credit\ benefits\ for\ the\ whole\ team|caving\ credit\ benefit\ for\ everybody|caving\ credit\ benefits\ for\ everybody|paid\ caving\ credit\ benefit|paid\ caving\ credit\ benefits|caving\ credit\ benefit\ reimbursement|caving\ credit\ benefits\ reimbursement|caving\ credit\ benefit\ for\ new\ staff|caving\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ caving\ credit\ benefit|includes\ generous\ caving\ credit\ benefit|caving\ credit\ benefit\ for\ new\ employees|caving\ credit\ benefits\ for\ new\ employees|caving\ credit\ benefit\ for\ all|caving\ credit\ benefits\ for\ all|caving\ credit\ benefit\ for\ the\ staff|caving\ credit\ benefits\ for\ the\ staff|caving\ credit\ benefit\ for\ the\ employees|caving\ credit\ benefits\ for\ the\ employees|caving\ credit\ benefit\ for\ people|caving\ credit\ benefits\ for\ people|caving\ credit\ benefit\ for\ the\ office|caving\ credit\ benefits\ for\ the\ office|offers\ caving\ credit\ benefit|offers\ caving\ credit\ benefits|caving\ credit\ benefit\ at\ no\ cost|caving\ credit\ benefits\ at\ no\ cost|caving\ credit\ benefit\ annually|caving\ credit\ benefits\ annually|caving\ credit\ benefit\ yearly|caving\ credit\ benefits\ yearly|caving\ credit\ benefit\ for\ staff\ members|caving\ credit\ benefits\ for\ staff\ members|caving\ credit\ benefit\ of\ \$75|caving\ credit\ benefit\ of\ \$150|caving\ credit\ benefit\ of\ \$1000|yearly\ caving\ credit\ benefit|yearly\ caving\ credit\ benefits|we\ offer\ a\ caving\ credit\ benefit|we\ offer\ caving\ credit\ benefit|caving\ credit\ benefit\ applies|caving\ credit\ benefits\ apply|caving\ credit\ benefit\ eligibility|caving\ credit\ benefits\ eligibility|caving\ credit\ benefit\ for\ freelancers|caving\ credit\ benefits\ for\ freelancers|caving\ credit\ benefit\ for\ gig\ workers|caving\ credit\ benefit\ for\ shift\ workers|caving\ credit\ benefit\ for\ night\ staff|caving\ credit\ benefit\ for\ weekend\ staff|caving\ credit\ benefit\ for\ hourly\ staff|caving\ credit\ benefit\ for\ managers|caving\ credit\ benefit\ for\ directors|caving\ credit\ benefit\ for\ drivers|caving\ credit\ benefit\ for\ nurses|caving\ credit\ benefit\ for\ trainees|caving\ credit\ benefit\ for\ part\-time\ workers|caving\ credit\ benefits\ for\ part\-time\ workers|caving\ credit\ benefit\ for\ full\-time\ workers|caving\ credit\ benefits\ for\ full\-time\ workers|caving\ credit\ benefit\ for\ our\ contractors|caving\ credit\ benefits\ for\ our\ contractors|caving\ credit\ benefit\ of\ \$250|caving\ credit\ benefit\ of\ \$300|caving\ credit\ benefit\ worth\ \$100|caving\ credit\ benefit\ worth\ \$500|caving\ credit\ benefit\ up\ to\ \$100|caving\ credit\ benefits\ up\ to\ \$100|caving\ credit\ benefit\ \(monthly\)|caving\ credit\ benefits\ \(monthly\)|caving\ credit\ benefit\ \(remote\)|caving\ credit\ benefit\ \(for\ employees\)|caving\ credit\ benefit\ subsidy|caving\ credit\ benefit\ discount|caving\ credit\ benefit\ voucher|subsidized\ caving\ credit\ benefit|subsidized\ caving\ credit\ benefits|company\ caving\ credit\ benefit|company\ caving\ credit\ benefits|caving\ credit\ benefit\ –\ program|caving\ credit\ benefit\ –\ included|caving\ credit\ benefit!!|caving\ credit\ benefits!!|caving\ credit\ benefit!\?|caving\ credit\ benefit\ for\ students|caving\ credit\ benefits\ for\ students|caving\ credit\ benefit\ for\ learners|caving\ credit\ benefits\ for\ learners|caving\ credit\ benefit\ for\ pupils|caving\ credit\ benefit\ for\ teachers|caving\ credit\ benefit\ for\ parents|caving\ credit\ benefit\ for\ graduates|caving\ credit\ benefit\ for\ alumni|caving\ credit\ benefit\ for\ a\ student|student\ caving\ credit\ benefit|student\ caving\ credit\ benefits|caving\ credit\ benefit\ credit|caving\ credit\ benefits\ credit|caving\ credit\ benefit\ credits|caving\ credit\ benefit\ worth\ \$250|caving\ credit\ benefits\ worth\ \$250|caving\ credit\ benefit\ worth\ \$50|caving\ credit\ benefit\ worth\ \$200|caving\ credit\ benefit\ worth\ \$75|caving\ credit\ benefit\ worth\ \$150|caving\ credit\ benefit\ of\ \$500|caving\ credit\ benefits\ of\ \$500|caving\ credit\ benefit\ up\ to\ \$250|caving\ credit\ benefits\ up\ to\ \$250|caving\ credit\ benefit\ allowance|caving\ credit\ benefits\ allowance|caving\ credit\ benefit\ cashback|caving\ credit\ benefit\ rebate|caving\ credit\ benefit\ refund|caving\ credit\ benefit\-programs|caving\ credit\ benefits\-programs|caving\ credit\ benefit\-plans|caving\ credit\ benefit\-packages|caving\ credit\ benefit–program|caving\ credit\ benefit–programs|caving\ credit\ benefit–plan|caving\ credit\ benefit–plans|caving\ credit\ benefit–package|caving\ credit\ benefit–packages|caving\ credit\ benefits–program|caving\ credit\ benefits–programs|caving\ credit\ benefit—program|caving\ credit\ benefit—programs|caving\ credit\ benefit—plan|caving\ credit\ benefit—package|caving\ credit\ benefit\ \(staff\)|caving\ credit\ benefits\ \(staff\)|caving\ credit\ benefit\ \(employees\)|caving\ credit\ benefit\ \(team\)|caving\ credit\ benefit\ \(all\ staff\)|caving\ credit\ benefit\ \(everyone\)|caving\ credit\ benefit\ \(for\ staff\)|no\ caving\ credit\ benefit|no\ caving\ credit\ benefits|caving\ credit\ benefit\ policy|caving\ credit\ benefits\ policy|caving\ credit\ benefit\ policies|caving\ credit\ benefits–plan|caving\ credit\ benefits–plans|caving\ credit\ benefits–package|caving\ credit\ benefits–packages|caving\ credit\ benefits—program|caving\ credit\ benefits—programs|caving\ credit\ benefits—plan|caving\ credit\ benefits—plans|caving\ credit\ benefits—package|caving\ credit\ benefits—packages|caving\ credit\ benefit—plans|caving\ credit\ benefit—packages|caving\ credit\ benefit\-perk|caving\ credit\ benefit\-perks|caving\ credit\ benefits\-perk|caving\ credit\ benefit\-scheme|caving\ credit\ benefit\-schemes|caving\ credit\ benefit\-option|caving\ credit\ benefit\-options|caving\ credit\ benefit\-policy|caving\ credit\ benefit\-policies|caving\ credit\ benefit\-entitlement|caving\ credit\ benefit\-reimbursement|caving\ credit\ benefit\-stipend|caving\ credit\ benefit\-allowance|a\ caving\ credit\ benefit\ plan|a\ caving\ credit\ benefit\ plans|a\ caving\ credit\ benefit\ package|a\ caving\ credit\ benefit\ packages|a\ caving\ credit\ benefits\ plan|a\ caving\ credit\ benefits\ package|a\ caving\ credit\ benefit\ perk|a\ caving\ credit\ benefit\ scheme|a\ caving\ credit\ benefit\ policy|the\ caving\ credit\ benefit\ plan|the\ caving\ credit\ benefit\ package|the\ caving\ credit\ benefits\ plan|the\ caving\ credit\ benefits\ package|the\ caving\ credit\ benefit\ perk|the\ caving\ credit\ benefit\ scheme|caving\ credit\ benefit\ today|caving\ credit\ benefits\ today|caving\ credit\ benefit\ now|caving\ credit\ benefits\ now|caving\ credit\ benefit\ plan\ today|caving\ credit\ benefit\ program\ today|caving\ credit\ benefit\ of\ \$400|caving\ credit\ benefits\ of\ \$400|caving\ credit\ benefit\ worth\ \$400|caving\ credit\ benefits\ worth\ \$400|caving\ credit\ benefit\ up\ to\ \$400|caving\ credit\ benefits\ up\ to\ \$400|caving\ credit\ benefit\ of\ \$600|caving\ credit\ benefits\ of\ \$600|caving\ credit\ benefit\ worth\ \$600|caving\ credit\ benefits\ worth\ \$600|caving\ credit\ benefit\ up\ to\ \$600|caving\ credit\ benefits\ up\ to\ \$600|caving\ credit\ benefit\ of\ \$800|caving\ credit\ benefits\ of\ \$800|caving\ credit\ benefit\ worth\ \$800|caving\ credit\ benefits\ worth\ \$800|caving\ credit\ benefit\ up\ to\ \$800|caving\ credit\ benefits\ up\ to\ \$800|caving\ credit\ benefit\ for\ dads|caving\ credit\ benefits\ for\ dads|caving\ credit\ benefit\ for\ fathers|caving\ credit\ benefits\ for\ fathers|caving\ credit\ benefits\ for\ parents|caving\ credit\ benefit\ for\ crew|caving\ credit\ benefits\ for\ crew|caving\ credit\ benefit\ for\ aides|caving\ credit\ benefits\ for\ aides|caving\ credit\ benefit\ for\ temps|caving\ credit\ benefits\ for\ temps|caving\ credit\ benefit\ for\ helpers|caving\ credit\ benefits\ for\ helpers|caving\ credit\ benefit\ for\ apprentices|caving\ credit\ benefits\ for\ apprentices|caving\ credit\ benefit\ for\ applicants|caving\ credit\ benefits\ for\ applicants|caving\ credit\ benefit\ for\ candidates|caving\ credit\ benefits\ for\ candidates|caving\ credit\ benefit\ for\ executives|caving\ credit\ benefits\ for\ executives|caving\ credit\ benefit\ bonus|caving\ credit\ benefits\ bonus|caving\ credit\ benefit\ grant|caving\ credit\ benefits\ grant|caving\ credit\ benefit\ points|caving\ credit\ benefits\ points|caving\ credit\ benefit\ reward|caving\ credit\ benefits\ reward|caving\ credit\ benefit\ coverage|caving\ credit\ benefits\ coverage|caving\ credit\ benefit\ fund|caving\ credit\ benefits\ fund|caving\ credit\ benefit\ support|caving\ credit\ benefits\ support|additional\ caving\ credit\ benefit|additional\ caving\ credit\ benefits|extra\ caving\ credit\ benefit|extra\ caving\ credit\ benefits|caving\ credit\ benefit\ \$400|caving\ credit\ benefits\ \$400|caving\ credit\ benefit\ \$600|caving\ credit\ benefits\ \$600|caving\ credit\ benefit\ \$800|caving\ credit\ benefits\ \$800|caving\ credit\ benefit\ \$900|caving\ credit\ benefits\ \$900|caving\ credit\ benefit\ of\ \$900|caving\ credit\ benefits\ of\ \$900|caving\ credit\ benefit\ worth\ \$900|caving\ credit\ benefits\ worth\ \$900|caving\ credit\ benefit\ up\ to\ \$900|caving\ credit\ benefits\ up\ to\ \$900|caving\ credit\ benefit\ for\ moms|caving\ credit\ benefits\ for\ moms|caving\ credit\ benefit\ for\ mothers|caving\ credit\ benefits\ for\ mothers|caving\ credit\ benefit\ for\ kids|caving\ credit\ benefits\ for\ kids|caving\ credit\ benefit\ for\ children|caving\ credit\ benefits\ for\ children|caving\ credit\ benefit\ for\ seniors|caving\ credit\ benefits\ for\ seniors|caving\ credit\ benefit\ for\ retirees|caving\ credit\ benefits\ for\ retirees|caving\ credit\ benefit\ for\ veterans|caving\ credit\ benefits\ for\ veterans|caving\ credit\ benefit\ for\ spouses|caving\ credit\ benefits\ for\ spouses|caving\ credit\ benefit\ for\ partners|caving\ credit\ benefits\ for\ partners|caving\ credit\ benefit\ for\ families|caving\ credit\ benefits\ for\ families|caving\ credit\ benefit\ for\ dependents|caving\ credit\ benefits\ for\ dependents|caving\ credit\ benefit\ card|caving\ credit\ benefits\ card|caving\ credit\ benefit\ pass|caving\ credit\ benefits\ pass|caving\ credit\ benefit\ access|caving\ credit\ benefits\ access|caving\ credit\ benefit\ entry|caving\ credit\ benefits\ entry|caving\ credit\ benefit\ \$1000|caving\ credit\ benefits\ \$1000|caving\ credit\ benefit\ worth\ \$1000|caving\ credit\ benefits\ worth\ \$1000|caving\ credit\ benefit\ up\ to\ \$1000|caving\ credit\ benefits\ up\ to\ \$1000|caving\ credit\ benefit\ \$125|caving\ credit\ benefits\ \$125|caving\ credit\ benefit\ \$175|caving\ credit\ benefits\ \$175|caving\ credit\ benefit\ for\ grandparents|caving\ credit\ benefits\ for\ grandparents|caving\ credit\ benefit\ for\ toddlers|caving\ credit\ benefits\ for\ toddlers|caving\ credit\ benefit\ for\ infants|caving\ credit\ benefits\ for\ infants|caving\ credit\ benefit\ for\ babies|caving\ credit\ benefits\ for\ babies|caving\ credit\ benefit\ for\ teens|caving\ credit\ benefits\ for\ teens|caving\ credit\ benefit\ for\ teenagers|caving\ credit\ benefits\ for\ teenagers|caving\ credit\ benefit\ for\ adults|caving\ credit\ benefits\ for\ adults|caving\ credit\ benefit\ for\ women|caving\ credit\ benefits\ for\ women|caving\ credit\ benefit\ for\ men|caving\ credit\ benefits\ for\ men|caving\ credit\ benefit\ for\ girls|caving\ credit\ benefits\ for\ girls|caving\ credit\ benefit\ for\ boys|caving\ credit\ benefits\ for\ boys|caving\ credit\ benefit\ ticket|caving\ credit\ benefits\ ticket|caving\ credit\ benefits\ voucher|caving\ credit\ benefit\ membership|caving\ credit\ benefits\ membership|caving\ credit\ benefit\ subscription|caving\ credit\ benefits\ subscription|caving\ credit\ benefit\ \$1500|caving\ credit\ benefits\ \$1500|caving\ credit\ benefit\ worth\ \$1500|caving\ credit\ benefits\ worth\ \$1500|caving\ credit\ benefit\ up\ to\ \$1500|caving\ credit\ benefits\ up\ to\ \$1500|caving\ credit\ benefit\ \$225|caving\ credit\ benefits\ \$225|caving\ credit\ benefit\ \$275|caving\ credit\ benefits\ \$275|caving\ credit\ benefit\ is\ included|caving\ credit\ benefits\ are\ included|caving\ credit\ benefit\ is\ provided|caving\ credit\ benefits\ are\ provided|caving\ credit\ benefit\ \-\ included|caving\ credit\ benefits\ \-\ included|caving\ credit\ benefit\ \-\ provided|caving\ credit\ benefits\ \-\ provided|a\ monthly\ caving\ credit\ benefit|a\ monthly\ caving\ credit\ benefits|the\ monthly\ caving\ credit\ benefit|caving\ credit\ benefit\ per\ month|caving\ credit\ benefits\ per\ month|caving\ credit\ benefit\ per\ year|caving\ credit\ benefits\ per\ year|caving\ credit\ benefit\ \(worth\ \$100\)|caving\ credit\ benefits\ \(worth\ \$100\)|caving\ credit\ benefit\ \&\ more|caving\ credit\ benefits\ \&\ more|caving\ credit\ benefit\ from\ day\ one|caving\ credit\ benefits\ from\ day\ one|caving\ credit\ benefit\ for\ every\ employee|caving\ credit\ benefits\ for\ every\ employee|caving\ credit\ benefit\ for\ each\ employee|caving\ credit\ benefits\ for\ each\ employee|caving\ credit\ benefit\ for\ every\ worker|caving\ credit\ benefits\ for\ every\ worker|caving\ credit\ benefit\ for\ each\ worker|caving\ credit\ benefits\ for\ each\ worker|caving\ credit\ benefit\ for\ employee|caving\ credit\ benefits\ for\ employee|caving\ credit\ benefit\ for\ worker|caving\ credit\ benefits\ for\ worker|caving\ credit\ benefit\ for\ all\ the\ staff|caving\ credit\ benefits\ for\ all\ the\ staff|caving\ credit\ benefit\ for\ all\ the\ employees|caving\ credit\ benefits\ for\ all\ the\ employees|caving\ credit\ benefit\ perks|caving\ credit\ benefits\ perks|caving\ credit\ benefit\ weekly|caving\ credit\ benefits\ weekly|caving\ credit\ benefit\ \$700|caving\ credit\ benefits\ \$700|caving\ credit\ benefit\ \$500|caving\ credit\ benefits\ \$500|caving\ credit\ benefit\ worth\ \$950|caving\ credit\ benefits\ worth\ \$950|caving\ credit\ benefit\ worth\ \$700|caving\ credit\ benefits\ worth\ \$700|caving\ credit\ benefit\ up\ to\ \$700|caving\ credit\ benefits\ up\ to\ \$700|caving\ credit\ benefit\ for\ sons|caving\ credit\ benefits\ for\ sons|caving\ credit\ benefit\ for\ daughters|caving\ credit\ benefits\ for\ daughters|caving\ credit\ benefit\ for\ siblings|caving\ credit\ benefits\ for\ siblings|caving\ credit\ benefit\ for\ brothers|caving\ credit\ benefits\ for\ brothers|caving\ credit\ benefit\ for\ sisters|caving\ credit\ benefits\ for\ sisters|caving\ credit\ benefit\ for\ husbands|caving\ credit\ benefits\ for\ husbands|caving\ credit\ benefit\ for\ wives|caving\ credit\ benefits\ for\ wives|caving\ credit\ benefit\ for\ grandchildren|caving\ credit\ benefits\ for\ grandchildren|caving\ credit\ benefit\ for\ nieces|caving\ credit\ benefits\ for\ nieces|caving\ credit\ benefit\ for\ nephews|caving\ credit\ benefits\ for\ nephews|caving\ credit\ benefit\ for\ uncles|caving\ credit\ benefits\ for\ uncles|caving\ credit\ benefit\ for\ aunts|caving\ credit\ benefits\ for\ aunts|caving\ credit\ benefit\ for\ cousins|caving\ credit\ benefits\ for\ cousins|caving\ credit\ benefit\ wallet|caving\ credit\ benefits\ wallet|caving\ credit\ benefit\ gift|caving\ credit\ benefits\ gift|caving\ credit\ benefit\ coupon|caving\ credit\ benefits\ coupon|caving\ credit\ benefit\ deal|caving\ credit\ benefits\ deal|caving\ credit\ benefit\ credit\ card|caving\ credit\ benefits\ credit\ card|caving\ credit\ benefit\ gift\ card|caving\ credit\ benefits\ gift\ card|caving\ credit\ benefit\ \$2000|caving\ credit\ benefits\ \$2000|caving\ credit\ benefit\ worth\ \$2000|caving\ credit\ benefits\ worth\ \$2000|caving\ credit\ benefit\ up\ to\ \$2000|caving\ credit\ benefits\ up\ to\ \$2000|caving\ credit\ benefit\ \$325|caving\ credit\ benefits\ \$325|caving\ credit\ benefit\ \$375|caving\ credit\ benefits\ \$375|caving\ credit\ benefit…|caving\ credit\ benefits…|caving\ credit\ benefit\ …|caving\ credit\ benefits\ …|caving\ credit\ benefit\-|caving\ credit\ benefits\-|caving\ credit\ benefit\ \-|caving\ credit\ benefits\ \-|caving\ credit\ benefit–|caving\ credit\ benefits–|caving\ credit\ benefit—|caving\ credit\ benefits—|caving\ credit\ benefit\ wallet\ for\ employees|caving\ credit\ benefits\ wallet\ for\ employees|caving\ credit\ benefit\ wallet\ for\ staff|caving\ credit\ benefits\ wallet\ for\ staff|caving\ credit\ benefit\ for\ in\-laws|caving\ credit\ benefits\ for\ in\-laws|caving\ credit\ benefit\ for\ stepchildren|caving\ credit\ benefits\ for\ stepchildren|caving\ credit\ benefit\ for\ stepkids|caving\ credit\ benefits\ for\ stepkids|caving\ credit\ benefit\ for\ foster\ children|caving\ credit\ benefits\ for\ foster\ children|caving\ credit\ benefit\ for\ adopted\ children|caving\ credit\ benefits\ for\ adopted\ children|caving\ credit\ benefit\ for\ godchildren|caving\ credit\ benefits\ for\ godchildren|caving\ credit\ benefit\ for\ grandsons|caving\ credit\ benefits\ for\ grandsons|caving\ credit\ benefit\ for\ granddaughters|caving\ credit\ benefits\ for\ granddaughters|caving\ credit\ benefit\ for\ great\-grandchildren|caving\ credit\ benefits\ for\ great\-grandchildren|caving\ credit\ benefit\ for\ parents\-in\-law|caving\ credit\ benefits\ for\ parents\-in\-law|caving\ credit\ benefit\ for\ mothers\-in\-law|caving\ credit\ benefits\ for\ mothers\-in\-law|caving\ credit\ benefit\ for\ fathers\-in\-law|caving\ credit\ benefits\ for\ fathers\-in\-law|caving\ credit\ benefit\ for\ sisters\-in\-law|caving\ credit\ benefits\ for\ sisters\-in\-law|caving\ credit\ benefit\ for\ brothers\-in\-law|caving\ credit\ benefits\ for\ brothers\-in\-law|caving\ credit\ benefit\ check|caving\ credit\ benefits\ check|caving\ credit\ benefit\ payout|caving\ credit\ benefits\ payout|caving\ credit\ benefit\ app|caving\ credit\ benefits\ app|caving\ credit\ benefit\ portal|caving\ credit\ benefits\ portal|caving\ credit\ benefit\ account|caving\ credit\ benefits\ account|caving\ credit\ benefit\ balance|caving\ credit\ benefits\ balance|caving\ credit\ benefit\ \$2500|caving\ credit\ benefits\ \$2500|caving\ credit\ benefit\ worth\ \$2500|caving\ credit\ benefits\ worth\ \$2500|caving\ credit\ benefit\ up\ to\ \$2500|caving\ credit\ benefits\ up\ to\ \$2500|caving\ credit\ benefit\ \$100|caving\ credit\ benefits\ \$100|caving\ credit\ benefit\ \$425|caving\ credit\ benefits\ \$425|caving\ credit\ benefit\ \$475|caving\ credit\ benefits\ \$475|caving\ credit\ benefit\ each\ month|caving\ credit\ benefits\ each\ month|caving\ credit\ benefit\ every\ month|caving\ credit\ benefits\ every\ month|caving\ credit\ benefit\ each\ year|caving\ credit\ benefits\ each\ year|caving\ credit\ benefit\ every\ year|caving\ credit\ benefits\ every\ year|caving\ credit\ benefit\ each\ week|caving\ credit\ benefits\ each\ week|caving\ credit\ benefit\ every\ week|caving\ credit\ benefits\ every\ week|caving\ credit\ benefit\ each\ day|caving\ credit\ benefits\ each\ day|caving\ credit\ benefit\ every\ day|caving\ credit\ benefits\ every\ day|caving\ credit\ benefit\ per\ week|caving\ credit\ benefits\ per\ week|caving\ credit\ benefit\ per\ day|caving\ credit\ benefits\ per\ day|caving\ credit\ benefit;|caving\ credit\ benefits;|caving\ credit\ benefit,|caving\ credit\ benefits,|caving\ credit\ benefit\ check\ for\ employees|caving\ credit\ benefits\ check\ for\ employees|caving\ credit\ benefit\ account\ for\ staff|caving\ credit\ benefits\ account\ for\ staff|free\ caving\ credit\ benefits\ for\ all\ staff|free\ caving\ credit\ benefit\ for\ all\ employees|free\ caving\ credit\ benefits\ for\ all\ employees|free\ caving\ credit\ benefits\ for\ team|free\ caving\ credit\ benefit\ for\ volunteers|free\ caving\ credit\ benefits\ for\ volunteers|free\ caving\ credit\ benefit\ for\ workers|free\ caving\ credit\ benefits\ for\ workers|free\ caving\ credit\ benefit\ for\ everyone|free\ caving\ credit\ benefits\ for\ everyone|free\ caving\ credit\ benefit\ for\ team\ members|free\ caving\ credit\ benefits\ for\ team\ members|free\ caving\ credit\ benefit\ for\ colleagues|free\ caving\ credit\ benefits\ for\ colleagues|includes\ caving\ credit\ benefit\ for\ staff|includes\ caving\ credit\ benefits\ for\ staff|includes\ caving\ credit\ benefit\ for\ employees|includes\ caving\ credit\ benefits\ for\ employees|includes\ caving\ credit\ benefit\ for\ all\ staff|includes\ caving\ credit\ benefits\ for\ all\ staff|includes\ caving\ credit\ benefit\ for\ all\ employees|includes\ caving\ credit\ benefits\ for\ all\ employees|includes\ caving\ credit\ benefit\ for\ team|includes\ caving\ credit\ benefits\ for\ team|includes\ caving\ credit\ benefit\ for\ volunteers|includes\ caving\ credit\ benefits\ for\ volunteers|includes\ caving\ credit\ benefit\ for\ workers|includes\ caving\ credit\ benefits\ for\ workers|includes\ caving\ credit\ benefit\ for\ everyone|includes\ caving\ credit\ benefits\ for\ everyone|includes\ caving\ credit\ benefit\ for\ team\ members|includes\ caving\ credit\ benefits\ for\ team\ members|includes\ caving\ credit\ benefit\ for\ colleagues|includes\ caving\ credit\ benefits\ for\ colleagues|with\ caving\ credit\ benefit\ for\ staff|with\ caving\ credit\ benefits\ for\ staff|with\ caving\ credit\ benefit\ for\ employees|with\ caving\ credit\ benefits\ for\ employees|with\ caving\ credit\ benefit\ for\ all\ staff|with\ caving\ credit\ benefits\ for\ all\ staff|with\ caving\ credit\ benefit\ for\ all\ employees|with\ caving\ credit\ benefits\ for\ all\ employees|with\ caving\ credit\ benefit\ for\ team|with\ caving\ credit\ benefits\ for\ team|with\ caving\ credit\ benefit\ for\ volunteers|with\ caving\ credit\ benefits\ for\ volunteers|with\ caving\ credit\ benefit\ for\ workers|with\ caving\ credit\ benefits\ for\ workers|with\ caving\ credit\ benefit\ for\ everyone|with\ caving\ credit\ benefits\ for\ everyone|with\ caving\ credit\ benefit\ for\ team\ members|with\ caving\ credit\ benefits\ for\ team\ members|with\ caving\ credit\ benefit\ for\ colleagues|with\ caving\ credit\ benefits\ for\ colleagues|our\ caving\ credit\ benefits\ for\ employees|our\ caving\ credit\ benefit\ for\ all\ staff|our\ caving\ credit\ benefits\ for\ all\ staff|our\ caving\ credit\ benefit\ for\ all\ employees|our\ caving\ credit\ benefits\ for\ all\ employees|our\ caving\ credit\ benefits\ for\ team|our\ caving\ credit\ benefit\ for\ volunteers|our\ caving\ credit\ benefits\ for\ volunteers|our\ caving\ credit\ benefit\ for\ workers|our\ caving\ credit\ benefits\ for\ workers|our\ caving\ credit\ benefit\ for\ everyone|our\ caving\ credit\ benefits\ for\ everyone|our\ caving\ credit\ benefit\ for\ team\ members|our\ caving\ credit\ benefits\ for\ team\ members|our\ caving\ credit\ benefit\ for\ colleagues|our\ caving\ credit\ benefits\ for\ colleagues|your\ caving\ credit\ benefits\ for\ staff|your\ caving\ credit\ benefit\ for\ employees|your\ caving\ credit\ benefits\ for\ employees|your\ caving\ credit\ benefit\ for\ all\ staff|your\ caving\ credit\ benefits\ for\ all\ staff|your\ caving\ credit\ benefit\ for\ all\ employees|your\ caving\ credit\ benefits\ for\ all\ employees|your\ caving\ credit\ benefit\ for\ team|your\ caving\ credit\ benefits\ for\ team|your\ caving\ credit\ benefit\ for\ volunteers|your\ caving\ credit\ benefits\ for\ volunteers|your\ caving\ credit\ benefit\ for\ workers|your\ caving\ credit\ benefits\ for\ workers|your\ caving\ credit\ benefit\ for\ everyone|your\ caving\ credit\ benefits\ for\ everyone|your\ caving\ credit\ benefit\ for\ team\ members|your\ caving\ credit\ benefits\ for\ team\ members|your\ caving\ credit\ benefit\ for\ colleagues|your\ caving\ credit\ benefits\ for\ colleagues|caving\ credit\ benefit\ for\ widows|caving\ credit\ benefits\ for\ widows|caving\ credit\ benefit\ for\ widowers|caving\ credit\ benefits\ for\ widowers|caving\ credit\ benefit\ for\ orphans|caving\ credit\ benefits\ for\ orphans|caving\ credit\ benefit\ for\ foster\ parents|caving\ credit\ benefits\ for\ foster\ parents|caving\ credit\ benefit\ for\ single\ parents|caving\ credit\ benefits\ for\ single\ parents|caving\ credit\ benefit\ for\ new\ parents|caving\ credit\ benefits\ for\ new\ parents|caving\ credit\ benefit\ for\ expecting\ mothers|caving\ credit\ benefits\ for\ expecting\ mothers|caving\ credit\ benefit\ for\ pregnant\ women|caving\ credit\ benefits\ for\ pregnant\ women|caving\ credit\ benefit\ helpline|caving\ credit\ benefits\ helpline|caving\ credit\ benefit\ hotline|caving\ credit\ benefits\ hotline|caving\ credit\ benefit\ center|caving\ credit\ benefits\ center|caving\ credit\ benefit\ centre|caving\ credit\ benefits\ centre|caving\ credit\ benefit\ office|caving\ credit\ benefits\ office|caving\ credit\ benefit\ desk|caving\ credit\ benefits\ desk|caving\ credit\ benefit\ line|caving\ credit\ benefits\ line|caving\ credit\ benefit\ \$3000|caving\ credit\ benefits\ \$3000|caving\ credit\ benefit\ worth\ \$3000|caving\ credit\ benefits\ worth\ \$3000|caving\ credit\ benefit\ up\ to\ \$3000|caving\ credit\ benefits\ up\ to\ \$3000|caving\ credit\ benefit\ \$525|caving\ credit\ benefits\ \$525|caving\ credit\ benefit\ \$575|caving\ credit\ benefits\ \$575|caving\ credit\ benefit\ twice\ a\ month|caving\ credit\ benefits\ twice\ a\ month|caving\ credit\ benefit\ twice\ a\ year|caving\ credit\ benefits\ twice\ a\ year|caving\ credit\ benefit\ once\ a\ month|caving\ credit\ benefits\ once\ a\ month|caving\ credit\ benefit\ once\ a\ year|caving\ credit\ benefits\ once\ a\ year|caving\ credit\ benefit\.\.|caving\ credit\ benefits\.\.|free\ caving\-credit\ benefit|free\ caving\-credit\ benefits|includes\ caving\-credit\ benefit|includes\ caving\-credit\ benefits|with\ caving\-credit\ benefit|with\ caving\-credit\ benefits|our\ caving\-credit\ benefit|our\ caving\-credit\ benefits|your\ caving\-credit\ benefit|your\ caving\-credit\ benefits|a\ caving\-credit\ benefits|the\ caving\-credit\ benefit|monthly\ caving\-credit\ benefit|monthly\ caving\-credit\ benefits|annual\ caving\-credit\ benefit|annual\ caving\-credit\ benefits|generous\ caving\-credit\ benefit|generous\ caving\-credit\ benefits|paid\ caving\-credit\ benefit|paid\ caving\-credit\ benefits|caving\-credit\ benefits\ for\ employees|caving\-credit\ benefits\ for\ all\ staff|caving\-credit\ benefits\ for\ all\ employees|caving\-credit\ benefits\ for\ team|caving\-credit\ benefit\ for\ volunteers|caving\-credit\ benefits\ for\ volunteers|caving\-credit\ benefit\ for\ workers|caving\-credit\ benefits\ for\ workers|caving\-credit\ benefit\ for\ everyone|caving\-credit\ benefits\ for\ everyone|caving\-credit\ benefit\ for\ team\ members|caving\-credit\ benefits\ for\ team\ members|caving\-credit\ benefit\ for\ colleagues|caving\-credit\ benefits\ for\ colleagues|caving\-credit\ benefit\ for\ contractors|caving\-credit\ benefits\ for\ contractors|caving\-credit\ benefit\ for\ interns|caving\-credit\ benefits\ for\ interns|caving\-credit\ benefit\ package|caving\-credit\ benefits\ package|caving\-credit\ benefit\ scheme|caving\-credit\ benefits\ scheme|caving\-credit\ benefit\ policy|caving\-credit\ benefits\ policy|caving\-credit\ benefit\ perk|caving\-credit\ benefits\ perk|caving\-credit\ benefit\ options|caving\-credit\ benefits\ options|caving\ credit\ benefit\ \$3500|caving\ credit\ benefits\ \$3500|caving\ credit\ benefit\ worth\ \$3500|caving\ credit\ benefits\ worth\ \$3500|caving\ credit\ benefit\ up\ to\ \$3500|caving\ credit\ benefits\ up\ to\ \$3500|caving\ credit\ benefit\ \$625|caving\ credit\ benefits\ \$625|caving\ credit\ benefit\ \$675|caving\ credit\ benefits\ \$675|caving\ credit\ benefit\ for\ stepparents|caving\ credit\ benefits\ for\ stepparents|caving\ credit\ benefit\ for\ stepmothers|caving\ credit\ benefits\ for\ stepmothers|caving\ credit\ benefit\ for\ stepfathers|caving\ credit\ benefits\ for\ stepfathers|caving\ credit\ benefit\ for\ godparents|caving\ credit\ benefits\ for\ godparents|caving\ credit\ benefit\ for\ godmothers|caving\ credit\ benefits\ for\ godmothers|caving\ credit\ benefit\ for\ godfathers|caving\ credit\ benefits\ for\ godfathers|caving\ credit\ benefit\ for\ boyfriends|caving\ credit\ benefits\ for\ boyfriends|caving\ credit\ benefit\ for\ girlfriends|caving\ credit\ benefits\ for\ girlfriends|caving\ credit\ benefit\ marketplace|caving\ credit\ benefits\ marketplace|caving\ credit\ benefit\ store|caving\ credit\ benefits\ store|caving\ credit\ benefit\ shop|caving\ credit\ benefits\ shop|caving\ credit\ benefit\ catalog|caving\ credit\ benefits\ catalog|caving\ credit\ benefit\ catalogue|caving\ credit\ benefits\ catalogue|caving\ credit\ benefit\ directory|caving\ credit\ benefits\ directory|caving\ credit\ benefit\ guide|caving\ credit\ benefits\ guide|caving\ credit\ benefit\ handbook|caving\ credit\ benefits\ handbook|caving\ credit\ benefit\ every\ other\ month|caving\ credit\ benefits\ every\ other\ month|caving\ credit\ benefit\ every\ other\ year|caving\ credit\ benefits\ every\ other\ year|caving\ credit\ benefit\ every\ other\ week|caving\ credit\ benefits\ every\ other\ week|caving\ credit\ benefit\ twice\ weekly|caving\ credit\ benefits\ twice\ weekly|caving\ credit\ benefit\ twice\ monthly|caving\ credit\ benefits\ twice\ monthly|caving\ credit\ benefit\ twice\ yearly|caving\ credit\ benefits\ twice\ yearly|caving\ credit\ benefit\ once\ weekly|caving\ credit\ benefits\ once\ weekly|caving\ credit\ benefits\.\.\.|"caving\ credit\ benefit"|"caving\ credit\ benefits"|'caving\ credit\ benefit'|'caving\ credit\ benefits'|“caving\ credit\ benefit”|“caving\ credit\ benefits”|‘caving\ credit\ benefit’|‘caving\ credit\ benefits’|\[caving\ credit\ benefit\]|\[caving\ credit\ benefits\]|\{caving\ credit\ benefit\}|\{caving\ credit\ benefits\}|«caving\ credit\ benefit»|«caving\ credit\ benefits»|\(caving\ credit\ benefit|\(caving\ credit\ benefits|\[caving\ credit\ benefit|\[caving\ credit\ benefits|caving​\ credit\ benefit|caving​\ credit\ benefits|caving\ credit\ bene​fit|caving\ credit\ bene​fits|caving‌\ credit\ benefit|caving‌\ credit\ benefits|caving\ credit\ bene‌fit|caving\ credit\ bene‌fits|caving‍\ credit\ benefit|caving‍\ credit\ benefits|caving\ credit\ bene‍fit|caving\ credit\ bene‍fits|caving­\ credit\ benefit|caving­\ credit\ benefits|caving\ credit\ bene­fit|caving\ credit\ bene­fits|caving⁠\ credit\ benefit|caving⁠\ credit\ benefits|caving\ credit\ bene⁠fit|caving\ credit\ bene⁠fits|caving﻿\ credit\ benefit|caving﻿\ credit\ benefits|caving\ credit\ bene﻿fit|caving\ credit\ bene﻿fits|caving\ credit\ benefit\ \&\ perks|caving\ credit\ benefits\ \&\ perks|caving\ credit\ benefit\ \+\ perks|caving\ credit\ benefits\ \+\ perks|caving\ credit\ benefit\ \&\ benefits|caving\ credit\ benefits\ \&\ benefits|caving\ credit\ benefit\ \+\ benefits|caving\ credit\ benefits\ \+\ benefits|caving\ credit\ benefit\ \&\ extras|caving\ credit\ benefits\ \&\ extras|caving\ credit\ benefit\ \+\ extras|caving\ credit\ benefits\ \+\ extras|plus\ caving\ credit\ benefit|plus\ caving\ credit\ benefits|plus\ caving\ credit\ benefit\ program|plus\ caving\ credit\ benefits\ program|also\ caving\ credit\ benefit|also\ caving\ credit\ benefits|also\ caving\ credit\ benefit\ program|also\ caving\ credit\ benefits\ program|our\ caving\ credit\ benefit\ scheme|our\ caving\ credit\ benefits\ scheme|our\ caving\ credit\ benefit\ perk|our\ caving\ credit\ benefits\ perk|your\ caving\ credit\ benefits\ program|your\ caving\ credit\ benefits\ plan|your\ caving\ credit\ benefit\ package|your\ caving\ credit\ benefits\ package|your\ caving\ credit\ benefit\ scheme|your\ caving\ credit\ benefits\ scheme|your\ caving\ credit\ benefit\ perk|your\ caving\ credit\ benefits\ perk|the\ caving\ credit\ benefits\ program|the\ caving\ credit\ benefits\ scheme|the\ caving\ credit\ benefits\ perk|a\ caving\ credit\ benefits\ scheme|a\ caving\ credit\ benefits\ perk|free\ caving\ credit\ benefit\ package|free\ caving\ credit\ benefits\ package|free\ caving\ credit\ benefit\ scheme|free\ caving\ credit\ benefits\ scheme|free\ caving\ credit\ benefit\ perk|free\ caving\ credit\ benefits\ perk|staff\ caving\ credit\ benefits\ program|staff\ caving\ credit\ benefit\ plan|staff\ caving\ credit\ benefits\ plan|staff\ caving\ credit\ benefit\ package|staff\ caving\ credit\ benefits\ package|staff\ caving\ credit\ benefit\ scheme|staff\ caving\ credit\ benefits\ scheme|staff\ caving\ credit\ benefit\ perk|staff\ caving\ credit\ benefits\ perk|employee\ caving\ credit\ benefits\ plan|employee\ caving\ credit\ benefit\ package|employee\ caving\ credit\ benefits\ package|employee\ caving\ credit\ benefit\ scheme|employee\ caving\ credit\ benefits\ scheme|employee\ caving\ credit\ benefit\ perk|employee\ caving\ credit\ benefits\ perk|monthly\ caving\ credit\ benefit\ scheme|monthly\ caving\ credit\ benefits\ scheme|monthly\ caving\ credit\ benefit\ perk|monthly\ caving\ credit\ benefits\ perk|annual\ caving\ credit\ benefits\ program|annual\ caving\ credit\ benefits\ plan|annual\ caving\ credit\ benefits\ package|annual\ caving\ credit\ benefit\ scheme|annual\ caving\ credit\ benefits\ scheme|annual\ caving\ credit\ benefit\ perk|annual\ caving\ credit\ benefits\ perk|generous\ caving\ credit\ benefits\ plan|generous\ caving\ credit\ benefits\ package|generous\ caving\ credit\ benefit\ scheme|generous\ caving\ credit\ benefits\ scheme|generous\ caving\ credit\ benefit\ perk|generous\ caving\ credit\ benefits\ perk|paid\ caving\ credit\ benefit\ program|paid\ caving\ credit\ benefits\ program|paid\ caving\ credit\ benefit\ plan|paid\ caving\ credit\ benefits\ plan|paid\ caving\ credit\ benefit\ package|paid\ caving\ credit\ benefits\ package|paid\ caving\ credit\ benefit\ scheme|paid\ caving\ credit\ benefits\ scheme|paid\ caving\ credit\ benefit\ perk|paid\ caving\ credit\ benefits\ perk|includes\ caving\ credit\ benefits\ program|includes\ caving\ credit\ benefit\ plan|includes\ caving\ credit\ benefits\ plan|includes\ caving\ credit\ benefit\ package|includes\ caving\ credit\ benefits\ package|includes\ caving\ credit\ benefit\ scheme|includes\ caving\ credit\ benefits\ scheme|includes\ caving\ credit\ benefit\ perk|includes\ caving\ credit\ benefits\ perk|with\ caving\ credit\ benefit\ program|with\ caving\ credit\ benefits\ program|with\ caving\ credit\ benefit\ plan|with\ caving\ credit\ benefits\ plan|with\ caving\ credit\ benefit\ package|with\ caving\ credit\ benefits\ package|with\ caving\ credit\ benefit\ scheme|with\ caving\ credit\ benefits\ scheme|with\ caving\ credit\ benefit\ perk|with\ caving\ credit\ benefits\ perk|caving\ credit\ benefit\ for\ fiances|caving\ credit\ benefits\ for\ fiances|caving\ credit\ benefit\ for\ fiancees|caving\ credit\ benefits\ for\ fiancees|caving\ credit\ benefit\ for\ roommates|caving\ credit\ benefits\ for\ roommates|caving\ credit\ benefit\ for\ housemates|caving\ credit\ benefits\ for\ housemates|caving\ credit\ benefit\ for\ neighbors|caving\ credit\ benefits\ for\ neighbors|caving\ credit\ benefit\ for\ neighbours|caving\ credit\ benefits\ for\ neighbours|caving\ credit\ benefit\ for\ guests|caving\ credit\ benefits\ for\ guests|caving\ credit\ benefit\ for\ visitors|caving\ credit\ benefits\ for\ visitors|caving\ credit\ benefit\ lounge|caving\ credit\ benefits\ lounge|caving\ credit\ benefit\ room|caving\ credit\ benefits\ room|caving\ credit\ benefit\ space|caving\ credit\ benefits\ space|caving\ credit\ benefit\ area|caving\ credit\ benefits\ area|caving\ credit\ benefit\ zone|caving\ credit\ benefits\ zone|caving\ credit\ benefit\ corner|caving\ credit\ benefits\ corner|caving\ credit\ benefit\ hub|caving\ credit\ benefits\ hub|caving\ credit\ benefit\ club|caving\ credit\ benefits\ club|caving\ credit\ benefit\ \$4000|caving\ credit\ benefits\ \$4000|caving\ credit\ benefit\ worth\ \$4000|caving\ credit\ benefits\ worth\ \$4000|caving\ credit\ benefit\ up\ to\ \$4000|caving\ credit\ benefits\ up\ to\ \$4000|caving\ credit\ benefit\ \$725|caving\ credit\ benefits\ \$725|caving\ credit\ benefit\ \$775|caving\ credit\ benefits\ \$775|caving\ credit\ benefit\ every\ fortnight|caving\ credit\ benefits\ every\ fortnight|caving\ credit\ benefit\ fortnightly|caving\ credit\ benefits\ fortnightly|caving\ credit\ benefit\ biweekly|caving\ credit\ benefits\ biweekly|caving\ credit\ benefit\ every\ two\ weeks|caving\ credit\ benefits\ every\ two\ weeks|caving\ credit\ benefit\ every\ two\ months|caving\ credit\ benefits\ every\ two\ months|caving\ credit\ benefit\~|caving\ credit\ benefits\~|caving\ credit\ benefit\*|caving\ credit\ benefits\*|caving\ credit\ benefit\ for\ landlords|caving\ credit\ benefits\ for\ landlords|caving\ credit\ benefit\ for\ landladies|caving\ credit\ benefits\ for\ landladies|caving\ credit\ benefit\ for\ tenants|caving\ credit\ benefits\ for\ tenants|caving\ credit\ benefit\ for\ renters|caving\ credit\ benefits\ for\ renters|caving\ credit\ benefit\ for\ homeowners|caving\ credit\ benefits\ for\ homeowners|caving\ credit\ benefit\ for\ residents|caving\ credit\ benefits\ for\ residents|caving\ credit\ benefit\ for\ occupants|caving\ credit\ benefits\ for\ occupants|caving\ credit\ benefit\ for\ dwellers|caving\ credit\ benefits\ for\ dwellers|caving\ credit\ benefit\ for\ lodgers|caving\ credit\ benefits\ for\ lodgers|caving\ credit\ benefit\ for\ boarders|caving\ credit\ benefits\ for\ boarders|caving\ credit\ benefit\ arena|caving\ credit\ benefits\ arena|caving\ credit\ benefit\ stadium|caving\ credit\ benefits\ stadium|caving\ credit\ benefit\ venue|caving\ credit\ benefits\ venue|caving\ credit\ benefit\ campus|caving\ credit\ benefits\ campus|caving\ credit\ benefit\ facility|caving\ credit\ benefits\ facility|caving\ credit\ benefit\ complex|caving\ credit\ benefits\ complex|caving\ credit\ benefit\ pavilion|caving\ credit\ benefits\ pavilion|caving\ credit\ benefit\ terrace|caving\ credit\ benefits\ terrace|caving\ credit\ benefit\ balcony|caving\ credit\ benefits\ balcony|caving\ credit\ benefit\ deck|caving\ credit\ benefits\ deck|caving\ credit\ benefit\ patio|caving\ credit\ benefits\ patio|caving\ credit\ benefit\ \$4500|caving\ credit\ benefits\ \$4500|caving\ credit\ benefit\ worth\ \$4500|caving\ credit\ benefits\ worth\ \$4500|caving\ credit\ benefit\ up\ to\ \$4500|caving\ credit\ benefits\ up\ to\ \$4500|caving\ credit\ benefit\ \$825|caving\ credit\ benefits\ \$825|caving\ credit\ benefit\ \$875|caving\ credit\ benefits\ \$875|caving\ credit\ benefit\ each\ quarter|caving\ credit\ benefits\ each\ quarter|caving\ credit\ benefit\ per\ quarter|caving\ credit\ benefits\ per\ quarter|caving\ credit\ benefit\ every\ semester|caving\ credit\ benefits\ every\ semester|caving\ credit\ benefit\ each\ semester|caving\ credit\ benefits\ each\ semester|caving\ credit\ benefit\ per\ semester|caving\ credit\ benefits\ per\ semester|caving\ credit\ benefit\ every\ trimester|caving\ credit\ benefits\ every\ trimester|caving\ credit\ benefit\^|caving\ credit\ benefits\^|caving\ credit\ benefit\#|caving\ credit\ benefits\#|caving\ credit\ benefit@|caving\ credit\ benefits@|•caving\ credit\ benefit|•caving\ credit\ benefits|\*\ caving\ credit\ benefit|\*\ caving\ credit\ benefits|>\ caving\ credit\ benefit|>\ caving\ credit\ benefits|—\ caving\ credit\ benefit|—\ caving\ credit\ benefits|–\ caving\ credit\ benefit|–\ caving\ credit\ benefits|enjoy\ caving\ credit\ benefit|enjoy\ caving\ credit\ benefits|enjoy\ caving\ credit\ benefit\ program|enjoy\ caving\ credit\ benefits\ program|get\ caving\ credit\ benefit|get\ caving\ credit\ benefits|get\ caving\ credit\ benefit\ program|get\ caving\ credit\ benefits\ program|receive\ caving\ credit\ benefit|receive\ caving\ credit\ benefits|receive\ caving\ credit\ benefit\ program|receive\ caving\ credit\ benefits\ program|offering\ caving\ credit\ benefit|offering\ caving\ credit\ benefits|offering\ caving\ credit\ benefit\ program|offering\ caving\ credit\ benefits\ program|providing\ caving\ credit\ benefit|providing\ caving\ credit\ benefits|providing\ caving\ credit\ benefit\ program|providing\ caving\ credit\ benefits\ program|featuring\ caving\ credit\ benefit|featuring\ caving\ credit\ benefits|featuring\ caving\ credit\ benefit\ program|featuring\ caving\ credit\ benefits\ program|caving\ credit\ benefit\ \&\ rewards|caving\ credit\ benefits\ \&\ rewards|caving\ credit\ benefit\ \+\ rewards|caving\ credit\ benefits\ \+\ rewards|caving\ credit\ benefit\ \&\ savings|caving\ credit\ benefits\ \&\ savings|caving\ credit\ benefit\ \+\ savings|caving\ credit\ benefits\ \+\ savings|caving\ credit\ benefit\ \&\ discounts|caving\ credit\ benefits\ \&\ discounts|caving\ credit\ benefit\ \+\ discounts|caving\ credit\ benefits\ \+\ discounts|‹caving\ credit\ benefit›|‹caving\ credit\ benefits›|„caving\ credit\ benefit“|„caving\ credit\ benefits“|〈caving\ credit\ benefit〉|〈caving\ credit\ benefits〉|​caving\ credit\ benefit|​caving\ credit\ benefits|caving\ credit\ benefit​|caving\ credit\ benefits​|⁠caving\ credit\ benefit|⁠caving\ credit\ benefits|caving\ credit\ benefit⁠|caving\ credit\ benefits⁠|﻿caving\ credit\ benefit|﻿caving\ credit\ benefits|caving\ credit\ benefit﻿|caving\ credit\ benefits﻿|great\ caving\ credit\ benefit|great\ caving\ credit\ benefits|great\ caving\ credit\ benefit\ program|discounted\ caving\ credit\ benefit|discounted\ caving\ credit\ benefits|discounted\ caving\ credit\ benefit\ program|employer\-paid\ caving\ credit\ benefit|employer\-paid\ caving\ credit\ benefits|employer\-paid\ caving\ credit\ benefit\ program|company\-paid\ caving\ credit\ benefit|company\-paid\ caving\ credit\ benefits|company\-paid\ caving\ credit\ benefit\ program|exclusive\ caving\ credit\ benefit|exclusive\ caving\ credit\ benefits|exclusive\ caving\ credit\ benefit\ program|premium\ caving\ credit\ benefit|premium\ caving\ credit\ benefits|premium\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ after\ probation|caving\ credit\ benefits\ after\ probation|caving\ credit\ benefit\ for\ part\-time\ employees|caving\ credit\ benefits\ for\ part\-time\ employees|caving\ credit\ benefit\ for\ full\-time\ employees|caving\ credit\ benefits\ for\ full\-time\ employees|caving\ credit\ benefit\?\?|caving\ credit\ benefits\?\?|caving\ credit\ benefits!\?|caving\ credit\ benefit\ for\ customers|caving\ credit\ benefits\ for\ customers|caving\ credit\ benefit\ for\ clients|caving\ credit\ benefits\ for\ clients|caving\ credit\ benefits\ for\ members|caving\ credit\ benefit\ for\ subscribers|caving\ credit\ benefits\ for\ subscribers|caving\ credit\ benefit\ for\ patrons|caving\ credit\ benefits\ for\ patrons|caving\ credit\ benefit\ for\ shoppers|caving\ credit\ benefits\ for\ shoppers|caving\ credit\ benefit\ for\ buyers|caving\ credit\ benefits\ for\ buyers|caving\ credit\ benefit\ for\ users|caving\ credit\ benefits\ for\ users|caving\ credit\ benefit\ studio|caving\ credit\ benefits\ studio|caving\ credit\ benefit\ gymnasium|caving\ credit\ benefits\ gymnasium|caving\ credit\ benefit\ courtyard|caving\ credit\ benefits\ courtyard|caving\ credit\ benefit\ garden|caving\ credit\ benefits\ garden|caving\ credit\ benefit\ rooftop|caving\ credit\ benefits\ rooftop|caving\ credit\ benefit\ clubhouse|caving\ credit\ benefits\ clubhouse|caving\ credit\ benefit\ lodge|caving\ credit\ benefits\ lodge|caving\ credit\ benefit\ resort|caving\ credit\ benefits\ resort|caving\ credit\ benefit\ \$5000|caving\ credit\ benefits\ \$5000|caving\ credit\ benefit\ worth\ \$5000|caving\ credit\ benefits\ worth\ \$5000|caving\ credit\ benefit\ up\ to\ \$5000|caving\ credit\ benefits\ up\ to\ \$5000|caving\ credit\ benefit\ \$925|caving\ credit\ benefits\ \$925|caving\ credit\ benefit\ \$975|caving\ credit\ benefits\ \$975|caving\ credit\ benefit\ per\ annum|caving\ credit\ benefits\ per\ annum|caving\ credit\ benefit\ each\ trimester|caving\ credit\ benefits\ each\ trimester|caving\ credit\ benefit\ per\ trimester|caving\ credit\ benefits\ per\ trimester|caving\ credit\ benefit\ every\ academic\ year|caving\ credit\ benefits\ every\ academic\ year|caving\ credit\ benefit\ each\ academic\ year|caving\ credit\ benefits\ each\ academic\ year|claim\ caving\ credit\ benefit|claim\ caving\ credit\ benefits|redeem\ caving\ credit\ benefit|redeem\ caving\ credit\ benefits|unlock\ caving\ credit\ benefit|unlock\ caving\ credit\ benefits|access\ caving\ credit\ benefit|access\ caving\ credit\ benefits|explore\ caving\ credit\ benefit|explore\ caving\ credit\ benefits|discover\ caving\ credit\ benefit|discover\ caving\ credit\ benefits|caving\ credit\ benefit\ \&\ bonuses|caving\ credit\ benefits\ \&\ bonuses|caving\ credit\ benefit\ \+\ bonuses|caving\ credit\ benefits\ \+\ bonuses|caving\ credit\ benefit\ \&\ offers|caving\ credit\ benefits\ \&\ offers|caving\ credit\ benefit\ \+\ offers|caving\ credit\ benefits\ \+\ offers|caving\ credit\ benefit\ \&\ deals|caving\ credit\ benefits\ \&\ deals|caving\ credit\ benefit\ \+\ deals|caving\ credit\ benefits\ \+\ deals|《caving\ credit\ benefit》|《caving\ credit\ benefits》|「caving\ credit\ benefit」|「caving\ credit\ benefits」|【caving\ credit\ benefit】|【caving\ credit\ benefits】|caving\ credit\ benefit%|caving\ credit\ benefits%|amazing\ caving\ credit\ benefit|amazing\ caving\ credit\ benefits|amazing\ caving\ credit\ benefit\ program|wonderful\ caving\ credit\ benefit|wonderful\ caving\ credit\ benefits|wonderful\ caving\ credit\ benefit\ program|outstanding\ caving\ credit\ benefit|outstanding\ caving\ credit\ benefits|outstanding\ caving\ credit\ benefit\ program|exceptional\ caving\ credit\ benefit|exceptional\ caving\ credit\ benefits|exceptional\ caving\ credit\ benefit\ program|special\ caving\ credit\ benefit|special\ caving\ credit\ benefits|special\ caving\ credit\ benefit\ program|unique\ caving\ credit\ benefit|unique\ caving\ credit\ benefits|unique\ caving\ credit\ benefit\ program|\$200\ caving\ credit\ benefit|\$200\ caving\ credit\ benefits|\$500\ caving\ credit\ benefit|\$500\ caving\ credit\ benefits|caving\ credit\ benefit\ up\ to\ \$500|caving\ credit\ benefits\ up\ to\ \$500|caving\ credit\ benefit\ on\ fridays|caving\ credit\ benefits\ on\ fridays|caving\ credit\ benefit\ on\ weekends|caving\ credit\ benefits\ on\ weekends|caving\ credit\ benefit\ every\ friday|caving\ credit\ benefit\ each\ friday|caving\ credit\ benefit\ for\ athletes|caving\ credit\ benefits\ for\ athletes|caving\ credit\ benefit\ for\ players|caving\ credit\ benefits\ for\ players|caving\ credit\ benefit\ for\ coaches|caving\ credit\ benefits\ for\ coaches|caving\ credit\ benefit\ for\ referees|caving\ credit\ benefits\ for\ referees|caving\ credit\ benefit\ for\ spectators|caving\ credit\ benefits\ for\ spectators|caving\ credit\ benefit\ for\ fans|caving\ credit\ benefits\ for\ fans|caving\ credit\ benefit\ for\ supporters|caving\ credit\ benefits\ for\ supporters|caving\ credit\ benefit\ field|caving\ credit\ benefits\ field|caving\ credit\ benefit\ court|caving\ credit\ benefits\ court|caving\ credit\ benefit\ pitch|caving\ credit\ benefits\ pitch|caving\ credit\ benefit\ rink|caving\ credit\ benefits\ rink|caving\ credit\ benefit\ pool|caving\ credit\ benefits\ pool|caving\ credit\ benefit\ track|caving\ credit\ benefits\ track|caving\ credit\ benefit\ trail|caving\ credit\ benefits\ trail|caving\ credit\ benefit\ beach|caving\ credit\ benefits\ beach|caving\ credit\ benefit\ \$5500|caving\ credit\ benefits\ \$5500|caving\ credit\ benefit\ worth\ \$5500|caving\ credit\ benefits\ worth\ \$5500|caving\ credit\ benefit\ up\ to\ \$5500|caving\ credit\ benefits\ up\ to\ \$5500|caving\ credit\ benefit\ \$1025|caving\ credit\ benefits\ \$1025|caving\ credit\ benefit\ \$1075|caving\ credit\ benefits\ \$1075|caving\ credit\ benefit\ each\ season|caving\ credit\ benefits\ each\ season|caving\ credit\ benefit\ per\ season|caving\ credit\ benefits\ per\ season|caving\ credit\ benefit\ every\ term|caving\ credit\ benefits\ every\ term|caving\ credit\ benefit\ each\ term|caving\ credit\ benefits\ each\ term|caving\ credit\ benefit\ per\ term|caving\ credit\ benefits\ per\ term|join\ caving\ credit\ benefit|join\ caving\ credit\ benefits|try\ caving\ credit\ benefit|try\ caving\ credit\ benefits|book\ caving\ credit\ benefit|book\ caving\ credit\ benefits|reserve\ caving\ credit\ benefit|reserve\ caving\ credit\ benefits|schedule\ caving\ credit\ benefit|schedule\ caving\ credit\ benefits|attend\ caving\ credit\ benefit|attend\ caving\ credit\ benefits|caving\ credit\ benefit\ \&\ prizes|caving\ credit\ benefits\ \&\ prizes|caving\ credit\ benefit\ \+\ prizes|caving\ credit\ benefits\ \+\ prizes|caving\ credit\ benefit\ \&\ gifts|caving\ credit\ benefits\ \&\ gifts|caving\ credit\ benefit\ \+\ gifts|caving\ credit\ benefits\ \+\ gifts|caving\ credit\ benefit\ \&\ treats|caving\ credit\ benefits\ \&\ treats|caving\ credit\ benefit\ \+\ treats|caving\ credit\ benefits\ \+\ treats|〔caving\ credit\ benefit〕|〔caving\ credit\ benefits〕|『caving\ credit\ benefit』|『caving\ credit\ benefits』|caving\ credit\ benefit_|caving\ credit\ benefits_|caving\ credit\ benefit>|caving\ credit\ benefits>|our\ weekly\ caving\ credit\ benefit|our\ weekly\ caving\ credit\ benefits|our\ monthly\ caving\ credit\ benefit|our\ monthly\ caving\ credit\ benefits|caving\ credit\ benefits\ of\ \$75|weekly\ caving\ credit\ benefits\ package|caving\ credit\ benefit\ for\ casual\ staff|caving\ credit\ benefits\ for\ casual\ staff|caving\ credit\ benefit\ for\ agency\ staff|caving\ credit\ benefits\ for\ agency\ staff|caving\ credit\ benefit\ for\ associates|caving\ credit\ benefits\ for\ associates|caving\ credit\ benefit\ for\ consultants|caving\ credit\ benefits\ for\ consultants|caving\ credit\ benefit\ for\ bar\ staff|caving\ credit\ benefits\ for\ bar\ staff|caving\ credit\ benefit\ for\ leadership|caving\ credit\ benefits\ for\ leadership|caving\ credit\ benefit\ for\ supervisors|caving\ credit\ benefits\ for\ supervisors|caving\ credit\ benefit\ of\ 200\ dollars|caving\ credit\ benefits\ of\ 200\ dollars|caving\ credit\ benefit\ for\ employees\ only|caving\ credit\ benefits\ for\ employees\ only|caving\ credit\ benefit\ up\ to\ \$50|caving\ credit\ benefits\ up\ to\ \$50|caving\ credit\ benefit\ \$50|caving\ credit\ benefits\ \$50|caving\ credit\ benefit\ \-\ free|caving\ credit\ benefits\ \-\ free|caving\ credit\ benefit\ starting\ now|caving\ credit\ benefits\ starting\ now|unlimited\ caving\ credit\ benefit|unlimited\ caving\ credit\ benefits|unlimited\ caving\ credit\ benefit\ program|full\ caving\ credit\ benefit|full\ caving\ credit\ benefits|full\ caving\ credit\ benefit\ program|comprehensive\ caving\ credit\ benefit|comprehensive\ caving\ credit\ benefits|comprehensive\ caving\ credit\ benefit\ program|onsite\ caving\ credit\ benefit|onsite\ caving\ credit\ benefits|onsite\ caving\ credit\ benefit\ program|on\-site\ caving\ credit\ benefit|on\-site\ caving\ credit\ benefits|on\-site\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ programme|caving\ credit\ benefits\ programme|caving\ credit\ benefit\ programmes|caving\ credit\ benefit\ \(annual\)|caving\ credit\ benefits\ \(annual\)|caving\ credit\ benefit\ covered|caving\ credit\ benefits\ covered|caving\ credit\ benefit\ upon\ joining|caving\ credit\ benefits\ upon\ joining|caving\ credit\ benefit\ on\ joining|caving\ credit\ benefit\ when\ you\ join|caving\ credit\ benefit\ program:|caving\ credit\ benefit\ program\?|caving\ credit\ benefits\ program:|\*\*caving\ credit\ benefit\ program\*\*|\*caving\ credit\ benefit\ program\*|caving\ credit\ benefit\ deals|caving\ credit\ benefit\ offers|caving\ credit\ benefits\ deals|caving\ credit\ benefits\ offers|caving\ credit\ benefit\ included\?|caving\ credit\ benefits\ included\?|caving\ credit\ benefit\ guaranteed|caving\ credit\ benefits\ guaranteed|caving\ credit\ benefit\ on\ us|caving\ credit\ benefits\ on\ us|caving\ credit\ benefit\ too|caving\ credit\ benefits\ too|caving\ credit\ benefit\ in\ pay|caving\ credit\ benefits\ in\ pay|caving\ credit\ benefit\ \(level\ 2\)|caving\ credit\ benefits\ \(level\ 2\)|caving\ credit\ benefit\ level\ 2|caving\ credit\ benefits\ level\ 2|caving\ credit\ benefit\ \(level\ 3\)|caving\ credit\ benefit\ level\ 3|caving\ credit\ benefit\ \(optional\)|caving\ credit\ benefits\ \(optional\)|caving\ credit\ benefit\ \(voluntary\)|caving\ credit\ benefits\ \(voluntary\)|caving\ credit\ benefit\ \(elective\)|caving\ credit\ benefits\ \(elective\)|caving\ credit\ benefit\ \(extra\)|caving\ credit\ benefits\ \(extra\)|caving\ credit\ benefit\ \(bonus\)|caving\ credit\ benefits\ \(bonus\)|caving\ credit\ benefit\ \(additional\)|caving\ credit\ benefits\ \(additional\)|caving\ credit\ benefit\ \(available\)|caving\ credit\ benefits\ \(available\)|caving\ credit\ benefit\ \(offered\)|caving\ credit\ benefits\ \(offered\)|caving\ credit\ benefit\ \(provided\)|caving\ credit\ benefits\ \(provided\)|caving\ credit\ benefit\ \(complimentary\)|caving\ credit\ benefits\ \(complimentary\)|caving\ credit\ benefit\ \(free\ of\ charge\)|caving\ credit\ benefits\ \(free\ of\ charge\)|caving\ credit\ benefit\ \(at\ no\ cost\)|caving\ credit\ benefits\ \(at\ no\ cost\)|caving\ credit\ benefit\ \(where\ applicable\)|caving\ credit\ benefits\ \(where\ applicable\)|caving\ credit\ benefit\ \(subject\ to\ availability\)|caving\ credit\ benefits\ \(subject\ to\ availability\)|caving\ credit\ benefit\ \(terms\ apply\)|caving\ credit\ benefits\ \(terms\ apply\)|caving\ credit\ benefit\ optional|caving\ credit\ benefits\ optional|optional\ caving\ credit\ benefit|optional\ caving\ credit\ benefits|caving\ credit\ optional\ benefit|caving\ credit\ optional\ benefits|caving\ credit\ benefit\ as\ an\ extra|caving\ credit\ benefits\ as\ an\ extra|caving\ credit\ benefit\ as\ a\ bonus|caving\ credit\ benefits\ as\ a\ bonus|caving\ credit\ benefit\ where\ applicable|caving\ credit\ benefits\ where\ applicable|caving\ credit\ benefit\ subject\ to\ availability|caving\ credit\ benefits\ subject\ to\ availability|caving\ credit\ benefit\ terms\ apply|caving\ credit\ benefits\ terms\ apply|caving\ credit\ benefit\ at\ no\ extra\ cost|caving\ credit\ benefits\ at\ no\ extra\ cost|caving\ credit\ benefit\ free\ of\ charge|caving\ credit\ benefits\ free\ of\ charge|caving\ credit\ benefit\ at\ no\ charge|caving\ credit\ benefits\ at\ no\ charge|caving\ credit\ benefit\ as\ part\ of\ compensation|caving\ credit\ benefits\ as\ part\ of\ compensation|caving\ credit\ benefit\ available\ now|caving\ credit\ benefits\ available\ now|caving\ credit\ benefit\ to\ employees|caving\ credit\ benefits\ to\ employees|caving\ credit\ benefit\ offering|caving\ credit\ benefits\ offering|caving\ credit\ benefit\ as\ well|caving\ credit\ benefits\ as\ well|caving\ credit\ benefit\ daily|caving\ credit\ benefits\ daily|caving\ credit\ benefit\ at\ work|caving\ credit\ benefits\ at\ work|caving\ credit\ benefit\ on\ site|caving\ credit\ benefits\ on\ site|caving\ credit\ benefit\ program\ at\ work|caving\ credit\ benefit\ program\ on\ site|caving\ credit\ benefit—included|caving\ credit\ benefits—included|caving\ credit\ benefit\ \&\ program|caving\ credit\ benefits\ \&\ program|caving\ credit\ benefit\ \(no\ cost\)|caving\ credit\ benefits\ \(no\ cost\)|caving\ credit\ benefit\ for\ the\ season|caving\ credit\ benefits\ for\ the\ season|caving\ credit\ benefit\ annual|caving\ credit\ benefits\ annual|eligible\ for\ caving\ credit\ benefit|eligible\ for\ caving\ credit\ benefits|caving\ credit\ benefit\ eligible|caving\ credit\ benefits\ eligible|free\ caving\ credit\ benefit\ \(optional\)|free\ caving\ credit\ benefits\ \(optional\)|caving\ credit\ benefit\ \(perk\)|caving\ credit\ benefits\ \(perk\)|caving\ credit\ benefit\ \(yearly\)|caving\ credit\ benefits\ \(yearly\)|caving\ credit\ benefit\ \(seasonal\)|caving\ credit\ benefits\ \(seasonal\)|caving\ credit\ benefit\ \(unlimited\)|caving\ credit\ benefits\ \(unlimited\)|caving\ credit\ benefit\ \(for\ all\)|caving\ credit\ benefits\ \(for\ all\)|caving\ credit\ benefit\ \(season\)|caving\ credit\ benefits\ \(season\)|caving\ credit\ benefit\ for\ cousin|caving\ credit\ benefits\ for\ cousin|caving\ credit\ benefit\ for\ son|caving\ credit\ benefits\ for\ son|caving\ credit\ benefit\ for\ daughter|caving\ credit\ benefits\ for\ daughter|caving\ credit\ benefit\ for\ brother|caving\ credit\ benefits\ for\ brother|caving\ credit\ benefit\ for\ sister|caving\ credit\ benefits\ for\ sister|caving\ credit\ benefit\ for\ husband|caving\ credit\ benefits\ for\ husband|caving\ credit\ benefit\ for\ wife|caving\ credit\ benefits\ for\ wife|caving\ credit\ benefit\ for\ niece|caving\ credit\ benefits\ for\ niece|caving\ credit\ benefit\ for\ nephew|caving\ credit\ benefits\ for\ nephew|caving\ credit\ benefit\ for\ uncle|caving\ credit\ benefits\ for\ uncle|caving\ credit\ benefit\ for\ aunt|caving\ credit\ benefits\ for\ aunt|caving\ credit\ benefit\ for\ grandchild|caving\ credit\ benefits\ for\ grandchild|caving\ credit\ benefit\ for\ sibling|caving\ credit\ benefits\ for\ sibling|caving\ credit\ benefit\ for\ parent|caving\ credit\ benefits\ for\ parent|caving\ credit\ benefit\ for\ mother|caving\ credit\ benefits\ for\ mother|caving\ credit\ benefit\ for\ father|caving\ credit\ benefits\ for\ father|caving\ credit\ benefit\ for\ child|caving\ credit\ benefits\ for\ child|caving\ credit\ benefit\ for\ spouse|caving\ credit\ benefits\ for\ spouse|caving\ credit\ benefit\ for\ partner|caving\ credit\ benefits\ for\ partner|caving\ credit\ benefit\ for\ dependent|caving\ credit\ benefits\ for\ dependent|caving\ credit\ benefit\ for\ retiree|caving\ credit\ benefits\ for\ retiree|caving\ credit\ benefit\ for\ veteran|caving\ credit\ benefits\ for\ veteran|caving\ credit\ benefit\ for\ senior|caving\ credit\ benefits\ for\ senior|caving\ credit\ benefit\ for\ grandparent|caving\ credit\ benefits\ for\ grandparent|caving\ credit\ benefit\ for\ toddler|caving\ credit\ benefits\ for\ toddler|caving\ credit\ benefit\ for\ infant|caving\ credit\ benefits\ for\ infant|caving\ credit\ benefit\ for\ baby|caving\ credit\ benefits\ for\ baby|caving\ credit\ benefit\ for\ teen|caving\ credit\ benefits\ for\ teen|caving\ credit\ benefit\ for\ teenager|caving\ credit\ benefits\ for\ teenager|caving\ credit\ benefit\ for\ adult|caving\ credit\ benefits\ for\ adult|caving\ credit\ benefit\ for\ woman|caving\ credit\ benefits\ for\ woman|caving\ credit\ benefit\ for\ man|caving\ credit\ benefits\ for\ man|caving\ credit\ benefit\ for\ girl|caving\ credit\ benefits\ for\ girl|caving\ credit\ benefit\ for\ boy|caving\ credit\ benefits\ for\ boy|caving\ credit\ benefit\ for\ your\ family|caving\ credit\ benefits\ for\ your\ family|caving\ credit\ benefit\ for\ family|caving\ credit\ benefits\ for\ family|caving\ credit\ benefit\ for\ your\ friends|caving\ credit\ benefits\ for\ your\ friends|caving\ credit\ benefit\ program\ included|caving\ credit\ benefits\ program\ included|caving\ credit\ benefit\ package\ included|caving\ credit\ benefits\ package\ included|caving\ credit\ benefit\ plan\ included|caving\ credit\ benefits\ plan\ included|caving\ credit\ benefit\ for\ coworkers|caving\ credit\ benefits\ for\ coworkers|caving\ credit\ benefit\ for\ co\-workers|caving\ credit\ benefits\ for\ co\-workers|caving\ credit\ benefit\ for\ coworker|caving\ credit\ benefits\ for\ coworker|caving\ credit\ benefit\ tomorrow|caving\ credit\ benefits\ tomorrow|caving\ credit\ benefit\ forever|caving\ credit\ benefits\ forever|caving\ credit\ benefit\ plus|caving\ credit\ benefits\ plus|caving\ credit\ benefit\ tonight|caving\ credit\ benefits\ tonight|caving\ credit\ benefit\ always|caving\ credit\ benefits\ always|caving\ credit\ benefit\ gym|caving\ credit\ benefits\ gym|caving\ credit\ benefit\ \(gym\)|caving\ credit\ benefits\ \(gym\)|caving\ credit\ benefit\ for\ friend|caving\ credit\ benefits\ for\ friend|caving\ credit\ benefit\ for\ friends|caving\ credit\ benefits\ for\ friends|caving\ credit\ benefit\ for\ grandma|caving\ credit\ benefits\ for\ grandma|caving\ credit\ benefit\ for\ grandpa|caving\ credit\ benefits\ for\ grandpa|caving\ credit\ benefit\ for\ roommate|caving\ credit\ benefits\ for\ roommate|caving\ credit\ benefit\ for\ boyfriend|caving\ credit\ benefits\ for\ boyfriend|caving\ credit\ benefit\ for\ girlfriend|caving\ credit\ benefits\ for\ girlfriend|caving\ credit\ benefit\ of\ \$650|caving\ credit\ benefits\ of\ \$650|caving\ credit\ benefit\ worth\ \$650|caving\ credit\ benefits\ worth\ \$650|caving\ credit\ benefit\ up\ to\ \$650|caving\ credit\ benefits\ up\ to\ \$650|caving\ credit\ benefit\ \$650|caving\ credit\ benefits\ \$650|caving\ credit\ benefit\ of\ \$750|caving\ credit\ benefits\ of\ \$750|caving\ credit\ benefit\ worth\ \$750|caving\ credit\ benefits\ worth\ \$750|caving\ credit\ benefit\ up\ to\ \$750|caving\ credit\ benefits\ up\ to\ \$750|caving\ credit\ benefit\ \$750|caving\ credit\ benefits\ \$750|caving\ credit\ benefit\ of\ \$850|caving\ credit\ benefits\ of\ \$850|caving\ credit\ benefit\ worth\ \$850|caving\ credit\ benefits\ worth\ \$850|caving\ credit\ benefit\ up\ to\ \$850|caving\ credit\ benefits\ up\ to\ \$850|caving\ credit\ benefit\ \$850|caving\ credit\ benefits\ \$850|caving\ credit\ benefit\ \(pool\)|caving\ credit\ benefits\ \(pool\)|caving\ credit\ benefit\ \(court\)|caving\ credit\ benefits\ \(court\)|caving\ credit\ benefit\ \(field\)|caving\ credit\ benefits\ \(field\)|caving\ credit\ benefit\ \(track\)|caving\ credit\ benefits\ \(track\)|caving\ credit\ benefit\ \(rink\)|caving\ credit\ benefits\ \(rink\)|caving\ credit\ benefit\ \(studio\)|caving\ credit\ benefits\ \(studio\)|caving\ credit\ benefit"|caving\ credit\ benefits"|caving\ credit\ benefit'|caving\ credit\ benefits'|caving\ credit\ benefit\]|caving\ credit\ benefits\]|caving\ credit\ benefit\}|caving\ credit\ benefits\}|caving\ credit\ benefit”|caving\ credit\ benefits”|caving\ credit\ benefit’|caving\ credit\ benefits’|caving\ credit\ benefit»|caving\ credit\ benefits»|employer\ caving\ credit\ benefit|employer\ caving\ credit\ benefits|caving\ credit\ benefit\ paid|caving\ credit\ benefits\ paid|caving\ credit\ benefit\ quarterly|caving\ credit\ benefits\ quarterly|caving\ credit\ benefit\ 2x\ a\ month|caving\ credit\ benefits\ 2x\ a\ month|caving\ credit\ benefit\ 2x\ per\ month|caving\ credit\ benefits\ 2x\ per\ month|caving\ credit\ benefit\ 2x\ monthly|caving\ credit\ benefits\ 2x\ monthly|\-\ caving\ credit\ benefit|\-\ caving\ credit\ benefits|•\ caving\ credit\ benefit|•\ caving\ credit\ benefits|·\ caving\ credit\ benefit|·\ caving\ credit\ benefits|caving\ credit\ benefit\ —|caving\ credit\ benefits\ —|caving\ credit\ benefit\ •|caving\ credit\ benefits\ •|caving\ credit\ benefit\ \(sauna\)|caving\ credit\ benefits\ \(sauna\)|caving\ credit\ benefit\ \(spa\)|caving\ credit\ benefits\ \(spa\)|caving\ credit\ benefit\ sauna|caving\ credit\ benefits\ sauna|caving\ credit\ benefit\ spa|caving\ credit\ benefits\ spa|caving\ credit\ benefit\ for\ pets|caving\ credit\ benefits\ for\ pets|caving\ credit\ benefit\ for\ pet|caving\ credit\ benefits\ for\ pet|caving\ credit\ benefit\ plus\ perks|caving\ credit\ benefits\ plus\ perks|caving\ credit\ benefit\ plus\ benefits|caving\ credit\ benefits\ plus\ benefits|caving\ credit\ benefit\ plus\ extras|caving\ credit\ benefits\ plus\ extras|caving\ credit\ benefit\ plus\ rewards|caving\ credit\ benefits\ plus\ rewards|caving\ credit\ benefit\ plus\ bonuses|caving\ credit\ benefits\ plus\ bonuses|caving\ credit\ benefit\ of\ \$450|caving\ credit\ benefits\ of\ \$450|caving\ credit\ benefit\ worth\ \$450|caving\ credit\ benefits\ worth\ \$450|caving\ credit\ benefit\ up\ to\ \$450|caving\ credit\ benefits\ up\ to\ \$450|caving\ credit\ benefit\ \$450|caving\ credit\ benefits\ \$450|caving\ credit\ benefit\ of\ \$550|caving\ credit\ benefits\ of\ \$550|caving\ credit\ benefit\ worth\ \$550|caving\ credit\ benefits\ worth\ \$550|caving\ credit\ benefit\ up\ to\ \$550|caving\ credit\ benefits\ up\ to\ \$550|caving\ credit\ benefit\ \$550|caving\ credit\ benefits\ \$550|caving\ credit\ benefit\ of\ \$350|caving\ credit\ benefits\ of\ \$350|caving\ credit\ benefit\ worth\ \$350|caving\ credit\ benefits\ worth\ \$350|caving\ credit\ benefit\ up\ to\ \$350|caving\ credit\ benefits\ up\ to\ \$350|caving\ credit\ benefit\ \$350|caving\ credit\ benefits\ \$350|\$350\ caving\ credit\ benefit|\$350\ caving\ credit\ benefits|up\ to\ \$350\ caving\ credit\ benefit|up\ to\ \$350\ caving\ credit\ benefits|caving\ credit\ benefit\ of\ \$1050|caving\ credit\ benefits\ of\ \$1050|caving\ credit\ benefit\ worth\ \$1050|caving\ credit\ benefits\ worth\ \$1050|caving\ credit\ benefit\ up\ to\ \$1050|caving\ credit\ benefits\ up\ to\ \$1050|caving\ credit\ benefit\ \$1050|caving\ credit\ benefits\ \$1050|\$1050\ caving\ credit\ benefit|\$1050\ caving\ credit\ benefits|up\ to\ \$1050\ caving\ credit\ benefit|up\ to\ \$1050\ caving\ credit\ benefits|caving\ credit\ benefit\ for\ dogs|caving\ credit\ benefits\ for\ dogs|caving\ credit\ benefit\ for\ cats|caving\ credit\ benefits\ for\ cats|caving\ credit\ benefit\ for\ pet\ owners|caving\ credit\ benefits\ for\ pet\ owners|caving\ credit\ benefit\ \(dogs\)|caving\ credit\ benefits\ \(dogs\)|caving\ credit\ benefit\ \(cats\)|caving\ credit\ benefits\ \(cats\)|caving\ credit\ benefit\ 3x\ a\ month|caving\ credit\ benefits\ 3x\ a\ month|caving\ credit\ benefit\ 3x\ per\ month|caving\ credit\ benefits\ 3x\ per\ month|caving\ credit\ benefit\ 3x\ monthly|caving\ credit\ benefits\ 3x\ monthly|caving\ credit\ benefit\ twice\ per\ month|caving\ credit\ benefits\ twice\ per\ month|caving\ credit\ benefit\ once\ per\ month|caving\ credit\ benefits\ once\ per\ month|caving\ credit\ benefit\ for\ teams|caving\ credit\ benefits\ for\ teams|caving\ credit\ benefit\ for\ the\ teams|caving\ credit\ benefits\ for\ the\ teams|caving\ credit\ benefit\ payment|caving\ credit\ benefits\ payment|caving\ credit\ benefit\ payments|caving\ credit\ benefits\ payments|caving\ credit\ benefit\ contribution|caving\ credit\ benefits\ contribution|caving\ credit\ benefit\ contributions|caving\ credit\ benefits\ contributions|caving\ credit\ benefit\ program\ \$400|caving\ credit\ benefits\ program\ \$400|caving\ credit\ benefit\ package\ \$400|caving\ credit\ benefits\ package\ \$400|caving\ credit\ benefit\ plan\ \$400|caving\ credit\ benefits\ plan\ \$400|caving\ credit\ benefit\ program\ worth\ \$400|caving\ credit\ benefits\ program\ worth\ \$400|caving\ credit\ benefit\ package\ worth\ \$400|caving\ credit\ benefits\ package\ worth\ \$400|free\ caving\ credit\ benefit\ \$400|free\ caving\ credit\ benefits\ \$400|caving\ credit\ benefit\ for\ staff\?|caving\ credit\ benefits\ for\ staff\?|caving\ credit\ benefit\ for\ employees\?|caving\ credit\ benefits\ for\ employees\?|caving\ credit\ benefit\ for\ staff:|caving\ credit\ benefits\ for\ staff:|caving\ credit\ benefit\ for\ employees:|caving\ credit\ benefits\ for\ employees:|caving\ credit\ benefit\ for\ team\?|caving\ credit\ benefits\ for\ team\?|caving\ credit\ benefit\ for\ teams\?|caving\ credit\ benefits\ for\ teams\?|caving\ credit\ benefits\ for\ directors|caving\ credit\ benefits\ on\ joining|the\ caving\ credit\ benefits\ for\ employees|caving\ credit\ benefits\ package\ provided|caving\ credit\ benefits\ for\ gig\ workers|caving\ credit\ benefits\ worth\ \$200|caving\ credit\ benefits\ program\ on\ site|caving\ credit\ benefit\ \$250|caving\ credit\ benefit\ for\ ferrets|caving\ credit\ benefits\ for\ ferrets|caving\ credit\ benefit\ administration|caving\ credit\ benefits\ administration|caving\ credit\ benefit\ provided\ monthly|caving\ credit\ benefits\ provided\ monthly|caving\ credit\ benefits\ for\ nurses|caving\ credit\ benefits\ for\ drivers|caving\ credit\ benefit\ for\ all\ nurses|caving\ credit\ benefits\ for\ all\ nurses|caving\ credit\ benefit\ of\ \$12345|caving\ credit\ benefits\ of\ \$12345|caving\ credit\ benefit\ worth\ \$12345|caving\ credit\ benefits\ worth\ \$12345|caving\ credit\ benefit\ up\ to\ \$12345|caving\ credit\ benefits\ up\ to\ \$12345|caving\ credit\ benefit\ \$12345|caving\ credit\ benefits\ \$12345|\$12345\ caving\ credit\ benefit|\$12345\ caving\ credit\ benefits|up\ to\ \$12345\ caving\ credit\ benefit|up\ to\ \$12345\ caving\ credit\ benefits|a\ caving\-credit\-benefits|a\ caving\-credit\-benefit\ program|a\ caving\-credit\-benefits\ program|a\ caving\-credit\-benefit\ plan|a\ caving\-credit\-benefits\ plan|a\ caving\-credit\-benefit\ package|a\ caving\-credit\-benefits\ package|the\ caving\-credit\-benefit\ program|the\ caving\-credit\-benefits\ program|the\ caving\-credit\-benefit\ plan|the\ caving\-credit\-benefits\ plan|the\ caving\-credit\-benefit\ package|the\ caving\-credit\-benefits\ package|complimentary\ caving\ credit\ benefit\ for\ volunteers|complimentary\ caving\ credit\ benefits\ for\ volunteers|complimentary\ caving\ credit\ benefit\ for\ dependents|complimentary\ caving\ credit\ benefits\ for\ dependents|complimentary\ caving\ credit\ benefit\ for\ staff|complimentary\ caving\ credit\ benefits\ for\ staff|complimentary\ caving\ credit\ benefit\ for\ employees|complimentary\ caving\ credit\ benefits\ for\ employees|complimentary\ caving\-credit\-benefit|complimentary\ caving\-credit\-benefits|yearly\ caving\ credit\ benefit\ for\ volunteers|yearly\ caving\ credit\ benefits\ for\ volunteers|yearly\ caving\ credit\ benefit\ for\ dependents|yearly\ caving\ credit\ benefits\ for\ dependents|yearly\ caving\ credit\ benefit\ for\ staff|yearly\ caving\ credit\ benefits\ for\ staff|yearly\ caving\ credit\ benefit\ for\ employees|yearly\ caving\ credit\ benefits\ for\ employees|yearly\ caving\-credit\-benefit|yearly\ caving\-credit\-benefits|caving\ credit\ benefit\ for\ all\ volunteers|caving\ credit\ benefits\ for\ all\ volunteers|caving\ credit\ benefit\ for\ all\ dependents|caving\ credit\ benefits\ for\ all\ dependents|caving\ credit\ benefit\ program\ for\ volunteers|caving\ credit\ benefits\ program\ for\ volunteers|caving\ credit\ benefit\ program\ for\ dependents|caving\ credit\ benefits\ program\ for\ dependents|caving\ credit\ benefit\ plan\ for\ volunteers|caving\ credit\ benefits\ plan\ for\ volunteers|caving\ credit\ benefit\ plan\ for\ dependents|caving\ credit\ benefits\ plan\ for\ dependents|the\ caving\ credit\-benefit|free\ caving\-credit\-benefit|free\ caving\-credit\-benefits|monthly\ caving\-credit\-benefit|monthly\ caving\-credit\-benefits|our\ caving\-credit\-benefit|our\ caving\-credit\-benefits|your\ caving\-credit\-benefit|your\ caving\-credit\-benefits|with\ caving\-credit\-benefit|with\ caving\-credit\-benefits|includes\ caving\-credit\-benefit|includes\ caving\-credit\-benefits|includes\ a\ caving\-credit\-benefit|includes\ a\ caving\-credit\-benefits|includes\ the\ caving\-credit\-benefit|includes\ the\ caving\-credit\-benefits|with\ a\ caving\-credit\-benefit|with\ a\ caving\-credit\-benefits|with\ the\ caving\-credit\-benefit|with\ the\ caving\-credit\-benefits|free\ caving\ credit\-benefit|free\ caving\ credit\-benefits|monthly\ caving\ credit\-benefit|monthly\ caving\ credit\-benefits|our\ caving\ credit\-benefit|our\ caving\ credit\-benefits|caving\-credit\-benefit\ program|caving\-credit\-benefits\ program|free\ caving\-credit\-benefit\ program|monthly\ caving\-credit\-benefit\ program|caving\-credit\-benefit\ plan|caving\-credit\-benefits\ plan|free\ caving\-credit\-benefit\ plan|monthly\ caving\-credit\-benefit\ plan|caving\-credit\-benefit\ package|caving\-credit\-benefits\ package|free\ caving\-credit\-benefit\ package|monthly\ caving\-credit\-benefit\ package|\(caving\-credit\-benefit\)|\(caving\-credit\-benefits\)|\(caving\ credit\ benefits\)|\(caving\-credit\ benefit\)|\(caving\-credit\ benefits\)|caving\-credit\-benefit\.\.\.|caving\-credit\-benefits\.\.\.|excellent\ caving\ credit\ benefit|excellent\ caving\ credit\ benefits|excellent\ caving\-credit\-benefit|excellent\ caving\-credit\-benefits|generous\ caving\-credit\-benefit|generous\ caving\-credit\-benefits|a\ generous\ caving\ credit\ benefit|a\ generous\ caving\ credit\ benefits|a\ generous\ caving\-credit\-benefit|a\ generous\ caving\-credit\-benefits|the\ generous\ caving\ credit\ benefit|the\ generous\ caving\ credit\ benefits|the\ generous\ caving\-credit\-benefit|the\ generous\ caving\-credit\-benefits|great\ caving\-credit\-benefit|great\ caving\-credit\-benefits|fantastic\ caving\ credit\ benefit|fantastic\ caving\ credit\ benefits|fantastic\ caving\-credit\-benefit|fantastic\ caving\-credit\-benefits|amazing\ caving\-credit\-benefit|amazing\ caving\-credit\-benefits|superb\ caving\ credit\ benefit|superb\ caving\ credit\ benefits|superb\ caving\-credit\-benefit|superb\ caving\-credit\-benefits|outstanding\ caving\-credit\-benefit|outstanding\ caving\-credit\-benefits|incredible\ caving\ credit\ benefit|incredible\ caving\ credit\ benefits|incredible\ caving\-credit\-benefit|incredible\ caving\-credit\-benefits|caving\ credit\ benefit\ provided\ to\ staff|caving\ credit\ benefits\ provided\ to\ staff|caving\ credit\ benefit\ provided\ to\ employees|caving\ credit\ benefits\ provided\ to\ employees|caving\ credit\ benefit\ provided\ to\ all\ staff|caving\ credit\ benefits\ provided\ to\ all\ staff|caving\ credit\ benefit\ provided\ to\ all\ employees|caving\ credit\ benefits\ provided\ to\ all\ employees|caving\ credit\ benefit\ on\ offer|caving\ credit\ benefits\ on\ offer|caving\ credit\ benefit\ after\ 30\ days|caving\ credit\ benefits\ after\ 30\ days|caving\ credit\ benefit\ after\ 60\ days|caving\ credit\ benefits\ after\ 60\ days|caving\ credit\ benefit\ after\ 90\ days|caving\ credit\ benefits\ after\ 90\ days|caving\ credit\ benefit\ after\ 3\ months|caving\ credit\ benefits\ after\ 3\ months|caving\ credit\ benefit\ after\ six\ months|caving\ credit\ benefits\ after\ six\ months|caving\ credit\ benefits\ worth\ \$500|caving\ credit\ benefits\ worth\ \$100|caving\ credit\ benefit\ valued\ at\ \$500|caving\ credit\ benefits\ valued\ at\ \$500|caving\ credit\ benefit\ worth\ 500|caving\ credit\ benefits\ worth\ 500|caving\ credit\ benefit\ worth\ 500\ dollars|caving\ credit\ benefits\ worth\ 500\ dollars|a\ caving\ credit\ benefit\ on\ offer|the\ caving\ credit\ benefit\ on\ offer|caving﻿credit﻿benefit|caving﻿credit﻿benefits|caving\ credit﻿benefit|caving\ credit﻿benefits|caving﻿credit\ benefit|plus\ a\ caving\ credit\ benefit|plus\ a\ caving\ credit\ benefits|plus\ a\ caving\-credit\-benefit|plus\ a\ caving\-credit\-benefits|also\ a\ caving\ credit\ benefit|also\ a\ caving\ credit\ benefits|also\ a\ caving\-credit\-benefit|also\ a\ caving\-credit\-benefits|plus\ the\ caving\ credit\ benefit|plus\ the\ caving\ credit\ benefits|plus\ the\ caving\-credit\-benefit|plus\ the\ caving\-credit\-benefits|also\ the\ caving\ credit\ benefit|also\ the\ caving\ credit\ benefits|also\ the\ caving\-credit\-benefit|also\ the\ caving\-credit\-benefits|plus\ caving\-credit\-benefit|plus\ caving\-credit\-benefits|also\ caving\-credit\-benefit|also\ caving\-credit\-benefits|caving\ credit\ benefit\ worth\ up\ to\ \$500|caving\ credit\ benefits\ worth\ up\ to\ \$500|caving\ credit\ benefit\ worth\ up\ to\ \$100|caving\ credit\ benefits\ worth\ up\ to\ \$100|caving\ credit\ benefit\ worth\ up\ to\ \$250|caving\ credit\ benefits\ worth\ up\ to\ \$250|caving\ credit\ benefit\ worth\ up\ to\ \$1000|caving\ credit\ benefits\ worth\ up\ to\ \$1000|caving\ credit\ benefit\ worth\ up\ to\ 500\ dollars|caving\ credit\ benefits\ worth\ up\ to\ 500\ dollars|caving\ credit\ benefit\ on\ offer\ now|caving\ credit\ benefits\ on\ offer\ now|caving\ credit\ benefit\ after\ three\ months|caving\ credit\ benefits\ after\ three\ months|caving\ credit\ benefit\ after\ 6\ months|caving\ credit\ benefits\ after\ 6\ months|caving\ credit\ benefit\ after\ one\ year|caving\ credit\ benefits\ after\ one\ year|caving\ credit\ benefit\ after\ 1\ year|caving\ credit\ benefits\ after\ 1\ year|caving\ credit\ benefit\ after\ 12\ months|caving\ credit\ benefits\ after\ 12\ months|caving\ credit\ benefit\ from\ day\ 1|caving\ credit\ benefits\ from\ day\ 1|caving\ credit\ benefit\ starting\ day\ one|caving\ credit\ benefits\ starting\ day\ one|caving\ credit\ benefit\ after\ 90\ days\ of\ employment|caving\ credit\ benefits\ after\ 90\ days\ of\ employment|caving\ credit\ benefit\ provided\ to\ all\ team\ members|caving\ credit\ benefits\ provided\ to\ all\ team\ members|caving\ credit\ benefits\ for\ all\ team\ members|a\ caving\ credit\ benefit\ worth\ \$500|the\ caving\ credit\ benefit\ worth\ \$500|a\ caving\ credit\ benefits\ on\ offer|the\ caving\ credit\ benefits\ on\ offer|a\ caving\ credit\ benefit\ on\ offer\ now|the\ caving\ credit\ benefit\ on\ offer\ now|plus\ a\ caving\ credit\ benefit\ program|also\ a\ caving\ credit\ benefit\ program|caving\ credit\ benefit\ program\ on\ offer|caving\ credit\ benefits\ program\ on\ offer|caving\ credit\ benefit\ perk\ on\ offer|caving\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
