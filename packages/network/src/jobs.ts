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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ program|jokgu\ voucher\ provided\ benefit|jokgu\ voucher\ allowance\ benefit|jokgu\ voucher\ stipend\ benefit|jokgu\ voucher\ coverage\ benefit|jokgu\ voucher\ perk\ benefit\ program|jokgu\ voucher\ access\ benefit\ program|jokgu\ voucher\ benefit\ provided|employee\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ program\ provided|jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ included|jokgu\ voucher\ benefit\ package|includes\ jokgu\ voucher\ benefit|free\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\-program|jokgu\-voucher\ benefit\-program|jokgu\ voucher\ benefit\ plan|jokgu\ voucher\ benefit\ offered|jokgu\ voucher\ benefits\ program|jokgu\ voucher\-benefit|jokgu\-voucher\ benefit|jokgu\-voucher\-benefit|jokgu\ voucher\-benefit\ program|jokgu\ voucher\ benefits\ package|employee\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefits\ included|jokgu\-voucher\ benefits|jokgu\ voucher\ benefits\ plan|jokgu\ voucher\ benefits\ offered|includes\ jokgu\ voucher\ benefits|free\ jokgu\ voucher\ benefits|a\ jokgu\ voucher\ benefit|the\ jokgu\ voucher\ benefit|\(jokgu\ voucher\ benefit\)|jokgu\ voucher\ benefit\?|jokgu\ voucher\ benefit:|jokgu\ voucher\ benefits\ program\ provided|jokgu–voucher\ benefit|a\ jokgu\ voucher\ benefits|the\ jokgu\ voucher\ benefits|free\ jokgu\ voucher\ benefits\ program|includes\ jokgu\ voucher\ benefit\ program|free\ jokgu\ voucher\ benefit\ program|jokgu\ voucher\ benefit\ available|jokgu\ voucher\ benefits\ available|employee\ jokgu\ voucher\ benefits\ program|our\ jokgu\ voucher\ benefit|with\ jokgu\ voucher\ benefit|jokgu\ voucher–benefit|jokgu\ voucher\ benefit\ for\ employees|jokgu\ voucher\ benefits\ for\ employees|jokgu\ voucher\ benefit\ for\ all\ employees|jokgu\ voucher\ benefits\ for\ all\ employees|jokgu\ voucher\ benefit\ for\ staff|jokgu\ voucher\ benefits\ for\ staff|jokgu\ voucher\ benefit\ for\ all\ staff|jokgu\ voucher\ benefits\ for\ all\ staff|jokgu—voucher\ benefit|jokgu\ voucher—benefit|jokgu—voucher\ benefits|jokgu\ voucher—benefits|jokgu–voucher\ benefits|jokgu\ voucher–benefits|jokgu\ voucher\-benefits|jokgu\-voucher\-benefits|jokgu\ voucher\-benefits\ program|jokgu\-voucher\ benefits\ program|jokgu\-voucher\ benefit\ program|jokgu\-voucher\ benefit\ plan|jokgu\-voucher\ benefits\ plan|jokgu\ voucher\ benefit\ programs|jokgu\ voucher\ benefits\ programs|jokgu\ voucher\ benefits\-program|jokgu–voucher\ benefit\ program|jokgu—voucher\ benefit\ program|a\ jokgu\ voucher\ benefit\ program|the\ jokgu\ voucher\ benefit\ program|a\ jokgu\ voucher\ benefits\ program|jokgu–voucher–benefit|jokgu–voucher–benefits|jokgu—voucher—benefit|jokgu\ voucher\ benefit\ for\ team|jokgu\ voucher\ benefits\ for\ team|jokgu\ voucher\ benefit\ for\ the\ team|jokgu\ voucher\ benefits\ for\ the\ team|including\ jokgu\ voucher\ benefit|including\ jokgu\ voucher\ benefits|includes\ a\ jokgu\ voucher\ benefit|includes\ the\ jokgu\ voucher\ benefit|including\ a\ jokgu\ voucher\ benefit|including\ the\ jokgu\ voucher\ benefit|your\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ packages|jokgu\ voucher\ benefit\ plans|jokgu\ voucher\ benefits\ packages|jokgu\ voucher\ benefits\ plans|jokgu\ voucher\ benefit\ for\ everyone|jokgu\ voucher\ benefits\ for\ everyone|jokgu\ voucher\ benefit\ for\ members|jokgu\ voucher\ benefit\ for\ workers|jokgu—voucher—benefits|jokgu\ voucher\ benefit\ for\ team\ members|jokgu\ voucher\ benefits\ for\ team\ members|jokgu\ voucher\ benefit\ for\ colleagues|jokgu\ voucher\ benefits\ for\ colleagues|jokgu\ voucher\ benefit\ for\ teammates|jokgu\ voucher\ benefits\ for\ teammates|jokgu\ voucher\ benefits\ for\ workers|jokgu\ voucher\ benefit\ for\ all\ workers|jokgu\ voucher\ benefit\ for\ personnel|jokgu\ voucher\ benefits\ for\ personnel|jokgu\ voucher\ benefits\ for\ all\ workers|jokgu\ voucher\ benefit\ for\ all\ colleagues|jokgu\ voucher\ benefit\ for\ all\ teammates|jokgu\ voucher\ benefits\ for\ all\ teammates|jokgu\ voucher\ benefit\ for\ all\ personnel|jokgu\ voucher\ benefits\ for\ all\ personnel|jokgu\ voucher\ benefits\ for\ all\ members|jokgu\ voucher\ benefit\ for\ all\ members|jokgu\ voucher\ benefit\ program\ for\ employees|jokgu\ voucher\ benefits\ program\ for\ employees|jokgu\ voucher\ benefit\ plan\ for\ staff|jokgu\ voucher\ benefits\ plan\ for\ staff|jokgu\ voucher\ benefit\ program\ for\ staff|jokgu\ voucher\ benefit\ plan\ for\ employees|jokgu\ voucher\ benefits\ program\ for\ staff|jokgu\ voucher\ benefits\ plan\ for\ employees|jokgu\ voucher\ benefit\ for\ our\ staff|jokgu\ voucher\ benefits\ for\ our\ staff|jokgu\ voucher\ benefit\ for\ our\ team|jokgu\ voucher\ benefits\ for\ our\ team|jokgu\ voucher\ benefit\ for\ our\ employees|employee\ jokgu\ voucher\ benefit\ program|employee\ jokgu\ voucher\ benefit\ plan|employees\ jokgu\ voucher\ benefit\ program|staff\ jokgu\ voucher\ benefit\ program|monthly\ jokgu\ voucher\ benefit|monthly\ jokgu\ voucher\ benefits|monthly\ jokgu\ voucher\ benefit\ program|monthly\ jokgu\ voucher\ benefits\ program|monthly\ jokgu\ voucher\ benefit\ plan|monthly\ jokgu\ voucher\ benefits\ plan|free\ jokgu\ voucher\ benefit\ plan|free\ jokgu\ voucher\ benefits\ plan|jokgu\ voucher\ benefit\ plan\ provided|jokgu\ voucher\ benefits\ plan\ provided|jokgu\ voucher\ benefit\ package\ provided|our\ jokgu\ voucher\ benefits|jokgu\-voucher\ benefit\ for\ staff|jokgu\-voucher\ benefits\ for\ staff|jokgu\-voucher\ benefit\ for\ employees|jokgu\-voucher\ benefit\ for\ team|jokgu\-voucher\ benefit\ for\ all\ employees|jokgu\-voucher\ benefit\ for\ all\ staff|jokgu\ voucher\ benefit\ for\ contractors|jokgu\ voucher\ benefits\ for\ contractors|jokgu\ voucher\ benefit\ scheme|jokgu\ voucher\ benefits\ scheme|a\ jokgu\-voucher\-benefit|a\ jokgu\-voucher\ benefit|a\ jokgu\ voucher\-benefit|the\ jokgu\-voucher\-benefit|the\ jokgu\-voucher\ benefits|the\ jokgu\ voucher\-benefits|the\ jokgu\-voucher\-benefits|jokgu\-voucher\ benefits\ programs|jokgu\-voucher\-benefits\ programs|jokgu\ voucher\-benefits\ programs|annual\ jokgu\ voucher\ benefit|annual\ jokgu\ voucher\ benefits|annual\ jokgu\ voucher\ benefit\ program|annual\ jokgu\ voucher\ benefit\ plan|jokgu\ voucher\ benefit\ for\ interns|jokgu\ voucher\ benefits\ for\ interns|jokgu\ voucher\ benefit\ program\ for\ interns|generous\ jokgu\ voucher\ benefit|generous\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ for\ you|jokgu\ voucher\ benefits\ for\ you|with\ a\ jokgu\ voucher\ benefit|with\ a\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ program\ for\ team|jokgu\ voucher\ benefits\ program\ for\ team|jokgu\ voucher\ benefit\ plan\ for\ team|jokgu\ voucher\ benefits\ plan\ for\ team|jokgu\ voucher\ benefit\ program\ for\ the\ team|jokgu\ voucher\ benefit\ plan\ for\ the\ team|jokgu\ voucher\ benefit\ program\ for\ our\ team|jokgu\ voucher\ benefit\ plan\ for\ our\ team|jokgu\ voucher\ benefit\ package\ for\ team|jokgu\ voucher\ benefits\ package\ for\ team|jokgu\ voucher\ benefit\ programs\ for\ team|jokgu\ voucher\ benefit\ plans\ for\ team|jokgu\ voucher\ benefit\ for\ new\ hires|jokgu\ voucher\ benefits\ for\ new\ hires|jokgu\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jokgu\ voucher\ benefit|quarterly\ jokgu\ voucher\ benefits|quarterly\ jokgu\ voucher\ benefit\ program|quarterly\ jokgu\ voucher\ benefit\ plan|jokgu\ vouchers\ benefit|jokgu\ vouchers\ benefits|jokgu\ voucher\ benefit\ monthly|jokgu\ voucher\ benefits\ monthly|wellness\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\.\.\.|jokgu\ voucher\ benefit\ program\ for\ all\ employees|jokgu\ voucher\ benefit\ plan\ for\ all\ staff|jokgu\ voucher\ benefit\ package\ for\ employees|jokgu\ voucher\ benefit\ program\ for\ contractors|jokgu\ voucher\ benefit\ scheme\ for\ employees|jokgu\ voucher\ benefit\ for\ all\ team\ members|jokgu\ voucher\ benefit\ available\ for\ employees|jokgu\ voucher\ benefit\ included\ for\ staff|jokgu\ voucher\ benefit\ stipend|jokgu\ voucher\ benefit\ of\ \$100|jokgu\ voucher\ benefits\ program\ for\ all\ employees|jokgu\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jokgu\ voucher\ benefit|free\ monthly\ jokgu\ voucher\ benefits|monthly\ free\ jokgu\ voucher\ benefit|free\ weekly\ jokgu\ voucher\ benefit|free\ annual\ jokgu\ voucher\ benefit|free\ quarterly\ jokgu\ voucher\ benefit|weekly\ jokgu\ voucher\ benefit|weekly\ jokgu\ voucher\ benefits|daily\ jokgu\ voucher\ benefit|daily\ jokgu\ voucher\ benefits|generous\ jokgu\ voucher\ benefit\ program|generous\ jokgu\ voucher\ benefits\ program|generous\ jokgu\ voucher\ benefit\ plan|generous\ jokgu\ voucher\ benefit\ package|monthly\ jokgu\ voucher\ benefit\ package|monthly\ jokgu\ voucher\ benefits\ package|annual\ jokgu\ voucher\ benefit\ package|quarterly\ jokgu\ voucher\ benefit\ package|weekly\ jokgu\ voucher\ benefit\ package|monthly\ jokgu\ voucher\ stipend\ benefit|jokgu\ voucher\ benefit\ entitlement|jokgu\ voucher\ benefits\ entitlement|jokgu\ voucher\ benefit\ offer|jokgu\ voucher\ benefits\ offer|jokgu\ voucher\ benefit\ perk|jokgu\ voucher\ benefits\ perk|jokgu\ voucher\ benefit\ available\ for\ staff|jokgu\ voucher\ benefit\ \(included\)|jokgu\ voucher\ benefits\ \(included\)|free\ jokgu\ voucher\ benefit\ for\ staff|free\ jokgu\ voucher\ benefits\ for\ staff|free\ jokgu\ voucher\ benefit\ for\ employees|free\ jokgu\ voucher\ benefits\ for\ employees|free\ jokgu\ voucher\ benefit\ for\ team|free\ jokgu\ voucher\ benefit\ for\ all\ staff|free\ jokgu\ voucher\ benefit\ for\ our\ staff|free\ jokgu\ voucher\ benefit\ for\ our\ team|our\ jokgu\ voucher\ benefit\ program|our\ jokgu\ voucher\ benefits\ program|our\ jokgu\ voucher\ benefit\ plan|our\ jokgu\ voucher\ benefits\ plan|our\ jokgu\ voucher\ benefit\ package|our\ jokgu\ voucher\ benefits\ package|your\ jokgu\ voucher\ benefit\ program|your\ jokgu\ voucher\ benefit\ plan|jokgu\ voucher\ benefit\ for\ remote\ staff|jokgu\ voucher\ benefits\ for\ remote\ staff|jokgu\ voucher\ benefit\ for\ remote\ employees|jokgu\ voucher\ benefits\ for\ remote\ employees|jokgu\ voucher\ benefit\ for\ remote\ team|jokgu\ voucher\ benefit\ for\ remote\ workers|jokgu\ voucher\ benefit\ for\ remote\ team\ members|remote\ jokgu\ voucher\ benefit|remote\ jokgu\ voucher\ benefits|remote\ jokgu\ voucher\ benefit\ program|jokgu\ voucher\ benefit\ for\ hybrid\ staff|jokgu\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ for\ on\-site\ staff|staff\ jokgu\ voucher\ benefit|staff\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ schemes|jokgu\ voucher\ benefits\ schemes|jokgu\ voucher\ benefit\ of\ \$50|jokgu\ voucher\ benefits\ of\ \$50|jokgu\ voucher\ benefit\ of\ \$25|jokgu\ voucher\ benefit\ of\ \$200|monthly\ free\ jokgu\ voucher\ benefits|free\ monthly\ jokgu\ voucher\ benefit\ program|with\ jokgu\ voucher\ benefits|with\ the\ jokgu\ voucher\ benefit|with\ the\ jokgu\ voucher\ benefits|our\ jokgu\ voucher\ benefit\ for\ staff|our\ jokgu\ voucher\ benefits\ for\ staff|our\ jokgu\ voucher\ benefit\ for\ employees|our\ jokgu\ voucher\ benefit\ for\ team|your\ jokgu\ voucher\ benefit\ for\ staff|jokgu\ voucher\ benefits\ provided|jokgu\ voucher\ benefit\ provided\ for\ staff|weekly\ jokgu\ voucher\ benefit\ program|weekly\ jokgu\ voucher\ benefits\ program|weekly\ jokgu\ voucher\ benefit\ plan|daily\ jokgu\ voucher\ benefit\ program|jokgu\ voucher\ benefit\ for\ part\-timers|jokgu\ voucher\ benefits\ for\ part\-timers|jokgu\ voucher\ benefit\ for\ part\-time\ staff|jokgu\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jokgu\ voucher\ benefit|complimentary\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ for\ vendors|jokgu\ voucher\ benefits\ for\ vendors|jokgu\ voucher\ benefit\ onsite|jokgu\ voucher\ benefits\ onsite|jokgu\ voucher\ benefit\ on\-site|jokgu\ voucher\ benefit\ for\ seasonal\ staff|jokgu\ voucher\ benefits\ for\ seasonal\ staff|jokgu\ voucher\ benefit\ for\ temporary\ staff|jokgu\ voucher\ benefits\ for\ temporary\ staff|jokgu\ voucher\ benefit\ for\ contract\ staff|jokgu\ voucher\ benefits\ for\ contract\ staff|jokgu\ voucher\ benefits\ for\ on\-site\ staff|jokgu\ voucher\ benefits\ for\ on\-site\ employees|jokgu\ voucher\ benefits\ for\ hybrid\ staff|jokgu\ voucher\ benefits\ for\ hybrid\ employees|jokgu\ voucher\ benefit\ for\ hybrid\ team|jokgu\ voucher\ benefits\ for\ hybrid\ team|jokgu\ voucher\ benefits\ for\ remote\ workers|jokgu\ voucher\ benefit\ for\ on\-site\ team|jokgu\ voucher\ benefits\ for\ on\-site\ team|jokgu\ voucher\ benefit\ for\ on\-site\ workers|jokgu\ voucher\ benefits\ for\ on\-site\ workers|jokgu\ voucher\ benefit\ included\ for\ everyone|jokgu\ voucher\ benefits\ included\ for\ everyone|jokgu\ voucher\ benefit\ \(free\)|jokgu\ voucher\ benefits\ \(free\)|jokgu\ voucher\ benefit\ for\ seasonal\ employees|jokgu\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jokgu\ voucher\ benefit|temporary\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ for\ seasonal\ workers|jokgu\ voucher\ benefits\ for\ seasonal\ workers|jokgu\ voucher\ benefit\ for\ contract\ workers|jokgu\ voucher\ benefits\ for\ contract\ workers|jokgu\ voucher\ benefit\ for\ hybrid\ workers|jokgu\ voucher\ benefits\ for\ hybrid\ workers|jokgu\ voucher\ benefit\ options|jokgu\ voucher\ benefits\ options|jokgu\ voucher\ benefit\ option|jokgu\ voucher\ benefit\ for\ volunteers|jokgu\ voucher\ benefits\ for\ volunteers|jokgu\ voucher\ benefits\?|jokgu\ voucher\ benefits:|jokgu\ voucher\ benefits\.|jokgu\ voucher\ benefits!|jokgu\ voucher\ benefits\)|jokgu\ voucher\ benefit\ included\ for\ all|employees\ jokgu\ voucher\ benefit|employees\ jokgu\ voucher\ benefits|a\ jokgu\ voucher\ benefit\ for\ employees|a\ jokgu\ voucher\ benefit\ for\ staff|the\ jokgu\ voucher\ benefit\ for\ employees|the\ jokgu\ voucher\ benefit\ for\ staff|jokgu\ voucher\ benefit\ for\ the\ whole\ team|jokgu\ voucher\ benefits\ for\ the\ whole\ team|jokgu\ voucher\ benefit\ for\ everybody|jokgu\ voucher\ benefits\ for\ everybody|paid\ jokgu\ voucher\ benefit|paid\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ reimbursement|jokgu\ voucher\ benefits\ reimbursement|jokgu\ voucher\ benefit\ for\ new\ staff|jokgu\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jokgu\ voucher\ benefit|includes\ generous\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ for\ new\ employees|jokgu\ voucher\ benefits\ for\ new\ employees|jokgu\ voucher\ benefit\ for\ all|jokgu\ voucher\ benefits\ for\ all|jokgu\ voucher\ benefit\ for\ the\ staff|jokgu\ voucher\ benefits\ for\ the\ staff|jokgu\ voucher\ benefit\ for\ the\ employees|jokgu\ voucher\ benefits\ for\ the\ employees|jokgu\ voucher\ benefit\ for\ people|jokgu\ voucher\ benefits\ for\ people|jokgu\ voucher\ benefit\ for\ the\ office|jokgu\ voucher\ benefits\ for\ the\ office|offers\ jokgu\ voucher\ benefit|offers\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ at\ no\ cost|jokgu\ voucher\ benefits\ at\ no\ cost|jokgu\ voucher\ benefit\ annually|jokgu\ voucher\ benefits\ annually|jokgu\ voucher\ benefit\ yearly|jokgu\ voucher\ benefits\ yearly|jokgu\ voucher\ benefit\ for\ staff\ members|jokgu\ voucher\ benefits\ for\ staff\ members|jokgu\ voucher\ benefit\ of\ \$75|jokgu\ voucher\ benefit\ of\ \$150|jokgu\ voucher\ benefit\ of\ \$1000|yearly\ jokgu\ voucher\ benefit|yearly\ jokgu\ voucher\ benefits|we\ offer\ a\ jokgu\ voucher\ benefit|we\ offer\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ applies|jokgu\ voucher\ benefits\ apply|jokgu\ voucher\ benefit\ eligibility|jokgu\ voucher\ benefits\ eligibility|jokgu\ voucher\ benefit\ for\ freelancers|jokgu\ voucher\ benefits\ for\ freelancers|jokgu\ voucher\ benefit\ for\ gig\ workers|jokgu\ voucher\ benefit\ for\ shift\ workers|jokgu\ voucher\ benefit\ for\ night\ staff|jokgu\ voucher\ benefit\ for\ weekend\ staff|jokgu\ voucher\ benefit\ for\ hourly\ staff|jokgu\ voucher\ benefit\ for\ managers|jokgu\ voucher\ benefit\ for\ directors|jokgu\ voucher\ benefit\ for\ drivers|jokgu\ voucher\ benefit\ for\ nurses|jokgu\ voucher\ benefit\ for\ trainees|jokgu\ voucher\ benefit\ for\ part\-time\ workers|jokgu\ voucher\ benefits\ for\ part\-time\ workers|jokgu\ voucher\ benefit\ for\ full\-time\ workers|jokgu\ voucher\ benefits\ for\ full\-time\ workers|jokgu\ voucher\ benefit\ for\ our\ contractors|jokgu\ voucher\ benefits\ for\ our\ contractors|jokgu\ voucher\ benefit\ of\ \$250|jokgu\ voucher\ benefit\ of\ \$300|jokgu\ voucher\ benefit\ worth\ \$100|jokgu\ voucher\ benefit\ worth\ \$500|jokgu\ voucher\ benefit\ up\ to\ \$100|jokgu\ voucher\ benefits\ up\ to\ \$100|jokgu\ voucher\ benefit\ \(monthly\)|jokgu\ voucher\ benefits\ \(monthly\)|jokgu\ voucher\ benefit\ \(remote\)|jokgu\ voucher\ benefit\ \(for\ employees\)|jokgu\ voucher\ benefit\ subsidy|jokgu\ voucher\ benefit\ discount|jokgu\ voucher\ benefit\ voucher|subsidized\ jokgu\ voucher\ benefit|subsidized\ jokgu\ voucher\ benefits|company\ jokgu\ voucher\ benefit|company\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ –\ program|jokgu\ voucher\ benefit\ –\ included|jokgu\ voucher\ benefit!!|jokgu\ voucher\ benefits!!|jokgu\ voucher\ benefit!\?|jokgu\ voucher\ benefit\ for\ students|jokgu\ voucher\ benefits\ for\ students|jokgu\ voucher\ benefit\ for\ learners|jokgu\ voucher\ benefits\ for\ learners|jokgu\ voucher\ benefit\ for\ pupils|jokgu\ voucher\ benefit\ for\ teachers|jokgu\ voucher\ benefit\ for\ parents|jokgu\ voucher\ benefit\ for\ graduates|jokgu\ voucher\ benefit\ for\ alumni|jokgu\ voucher\ benefit\ for\ a\ student|student\ jokgu\ voucher\ benefit|student\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ credit|jokgu\ voucher\ benefits\ credit|jokgu\ voucher\ benefit\ credits|jokgu\ voucher\ benefit\ worth\ \$250|jokgu\ voucher\ benefits\ worth\ \$250|jokgu\ voucher\ benefit\ worth\ \$50|jokgu\ voucher\ benefit\ worth\ \$200|jokgu\ voucher\ benefit\ worth\ \$75|jokgu\ voucher\ benefit\ worth\ \$150|jokgu\ voucher\ benefit\ of\ \$500|jokgu\ voucher\ benefits\ of\ \$500|jokgu\ voucher\ benefit\ up\ to\ \$250|jokgu\ voucher\ benefits\ up\ to\ \$250|jokgu\ voucher\ benefit\ allowance|jokgu\ voucher\ benefits\ allowance|jokgu\ voucher\ benefit\ cashback|jokgu\ voucher\ benefit\ rebate|jokgu\ voucher\ benefit\ refund|jokgu\ voucher\ benefit\-programs|jokgu\ voucher\ benefits\-programs|jokgu\ voucher\ benefit\-plans|jokgu\ voucher\ benefit\-packages|jokgu\ voucher\ benefit–program|jokgu\ voucher\ benefit–programs|jokgu\ voucher\ benefit–plan|jokgu\ voucher\ benefit–plans|jokgu\ voucher\ benefit–package|jokgu\ voucher\ benefit–packages|jokgu\ voucher\ benefits–program|jokgu\ voucher\ benefits–programs|jokgu\ voucher\ benefit—program|jokgu\ voucher\ benefit—programs|jokgu\ voucher\ benefit—plan|jokgu\ voucher\ benefit—package|jokgu\ voucher\ benefit\ \(staff\)|jokgu\ voucher\ benefits\ \(staff\)|jokgu\ voucher\ benefit\ \(employees\)|jokgu\ voucher\ benefit\ \(team\)|jokgu\ voucher\ benefit\ \(all\ staff\)|jokgu\ voucher\ benefit\ \(everyone\)|jokgu\ voucher\ benefit\ \(for\ staff\)|no\ jokgu\ voucher\ benefit|no\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ policy|jokgu\ voucher\ benefits\ policy|jokgu\ voucher\ benefit\ policies|jokgu\ voucher\ benefits–plan|jokgu\ voucher\ benefits–plans|jokgu\ voucher\ benefits–package|jokgu\ voucher\ benefits–packages|jokgu\ voucher\ benefits—program|jokgu\ voucher\ benefits—programs|jokgu\ voucher\ benefits—plan|jokgu\ voucher\ benefits—plans|jokgu\ voucher\ benefits—package|jokgu\ voucher\ benefits—packages|jokgu\ voucher\ benefit—plans|jokgu\ voucher\ benefit—packages|jokgu\ voucher\ benefit\-perk|jokgu\ voucher\ benefit\-perks|jokgu\ voucher\ benefits\-perk|jokgu\ voucher\ benefit\-scheme|jokgu\ voucher\ benefit\-schemes|jokgu\ voucher\ benefit\-option|jokgu\ voucher\ benefit\-options|jokgu\ voucher\ benefit\-policy|jokgu\ voucher\ benefit\-policies|jokgu\ voucher\ benefit\-entitlement|jokgu\ voucher\ benefit\-reimbursement|jokgu\ voucher\ benefit\-stipend|jokgu\ voucher\ benefit\-allowance|a\ jokgu\ voucher\ benefit\ plan|a\ jokgu\ voucher\ benefit\ plans|a\ jokgu\ voucher\ benefit\ package|a\ jokgu\ voucher\ benefit\ packages|a\ jokgu\ voucher\ benefits\ plan|a\ jokgu\ voucher\ benefits\ package|a\ jokgu\ voucher\ benefit\ perk|a\ jokgu\ voucher\ benefit\ scheme|a\ jokgu\ voucher\ benefit\ policy|the\ jokgu\ voucher\ benefit\ plan|the\ jokgu\ voucher\ benefit\ package|the\ jokgu\ voucher\ benefits\ plan|the\ jokgu\ voucher\ benefits\ package|the\ jokgu\ voucher\ benefit\ perk|the\ jokgu\ voucher\ benefit\ scheme|jokgu\ voucher\ benefit\ today|jokgu\ voucher\ benefits\ today|jokgu\ voucher\ benefit\ now|jokgu\ voucher\ benefits\ now|jokgu\ voucher\ benefit\ plan\ today|jokgu\ voucher\ benefit\ program\ today|jokgu\ voucher\ benefit\ of\ \$400|jokgu\ voucher\ benefits\ of\ \$400|jokgu\ voucher\ benefit\ worth\ \$400|jokgu\ voucher\ benefits\ worth\ \$400|jokgu\ voucher\ benefit\ up\ to\ \$400|jokgu\ voucher\ benefits\ up\ to\ \$400|jokgu\ voucher\ benefit\ of\ \$600|jokgu\ voucher\ benefits\ of\ \$600|jokgu\ voucher\ benefit\ worth\ \$600|jokgu\ voucher\ benefits\ worth\ \$600|jokgu\ voucher\ benefit\ up\ to\ \$600|jokgu\ voucher\ benefits\ up\ to\ \$600|jokgu\ voucher\ benefit\ of\ \$800|jokgu\ voucher\ benefits\ of\ \$800|jokgu\ voucher\ benefit\ worth\ \$800|jokgu\ voucher\ benefits\ worth\ \$800|jokgu\ voucher\ benefit\ up\ to\ \$800|jokgu\ voucher\ benefits\ up\ to\ \$800|jokgu\ voucher\ benefit\ for\ dads|jokgu\ voucher\ benefits\ for\ dads|jokgu\ voucher\ benefit\ for\ fathers|jokgu\ voucher\ benefits\ for\ fathers|jokgu\ voucher\ benefits\ for\ parents|jokgu\ voucher\ benefit\ for\ crew|jokgu\ voucher\ benefits\ for\ crew|jokgu\ voucher\ benefit\ for\ aides|jokgu\ voucher\ benefits\ for\ aides|jokgu\ voucher\ benefit\ for\ temps|jokgu\ voucher\ benefits\ for\ temps|jokgu\ voucher\ benefit\ for\ helpers|jokgu\ voucher\ benefits\ for\ helpers|jokgu\ voucher\ benefit\ for\ apprentices|jokgu\ voucher\ benefits\ for\ apprentices|jokgu\ voucher\ benefit\ for\ applicants|jokgu\ voucher\ benefits\ for\ applicants|jokgu\ voucher\ benefit\ for\ candidates|jokgu\ voucher\ benefits\ for\ candidates|jokgu\ voucher\ benefit\ for\ executives|jokgu\ voucher\ benefits\ for\ executives|jokgu\ voucher\ benefit\ bonus|jokgu\ voucher\ benefits\ bonus|jokgu\ voucher\ benefit\ grant|jokgu\ voucher\ benefits\ grant|jokgu\ voucher\ benefit\ points|jokgu\ voucher\ benefits\ points|jokgu\ voucher\ benefit\ reward|jokgu\ voucher\ benefits\ reward|jokgu\ voucher\ benefit\ coverage|jokgu\ voucher\ benefits\ coverage|jokgu\ voucher\ benefit\ fund|jokgu\ voucher\ benefits\ fund|jokgu\ voucher\ benefit\ support|jokgu\ voucher\ benefits\ support|additional\ jokgu\ voucher\ benefit|additional\ jokgu\ voucher\ benefits|extra\ jokgu\ voucher\ benefit|extra\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ \$400|jokgu\ voucher\ benefits\ \$400|jokgu\ voucher\ benefit\ \$600|jokgu\ voucher\ benefits\ \$600|jokgu\ voucher\ benefit\ \$800|jokgu\ voucher\ benefits\ \$800|jokgu\ voucher\ benefit\ \$900|jokgu\ voucher\ benefits\ \$900|jokgu\ voucher\ benefit\ of\ \$900|jokgu\ voucher\ benefits\ of\ \$900|jokgu\ voucher\ benefit\ worth\ \$900|jokgu\ voucher\ benefits\ worth\ \$900|jokgu\ voucher\ benefit\ up\ to\ \$900|jokgu\ voucher\ benefits\ up\ to\ \$900|jokgu\ voucher\ benefit\ for\ moms|jokgu\ voucher\ benefits\ for\ moms|jokgu\ voucher\ benefit\ for\ mothers|jokgu\ voucher\ benefits\ for\ mothers|jokgu\ voucher\ benefit\ for\ kids|jokgu\ voucher\ benefits\ for\ kids|jokgu\ voucher\ benefit\ for\ children|jokgu\ voucher\ benefits\ for\ children|jokgu\ voucher\ benefit\ for\ seniors|jokgu\ voucher\ benefits\ for\ seniors|jokgu\ voucher\ benefit\ for\ retirees|jokgu\ voucher\ benefits\ for\ retirees|jokgu\ voucher\ benefit\ for\ veterans|jokgu\ voucher\ benefits\ for\ veterans|jokgu\ voucher\ benefit\ for\ spouses|jokgu\ voucher\ benefits\ for\ spouses|jokgu\ voucher\ benefit\ for\ partners|jokgu\ voucher\ benefits\ for\ partners|jokgu\ voucher\ benefit\ for\ families|jokgu\ voucher\ benefits\ for\ families|jokgu\ voucher\ benefit\ for\ dependents|jokgu\ voucher\ benefits\ for\ dependents|jokgu\ voucher\ benefit\ card|jokgu\ voucher\ benefits\ card|jokgu\ voucher\ benefit\ pass|jokgu\ voucher\ benefits\ pass|jokgu\ voucher\ benefit\ access|jokgu\ voucher\ benefits\ access|jokgu\ voucher\ benefit\ entry|jokgu\ voucher\ benefits\ entry|jokgu\ voucher\ benefit\ \$1000|jokgu\ voucher\ benefits\ \$1000|jokgu\ voucher\ benefit\ worth\ \$1000|jokgu\ voucher\ benefits\ worth\ \$1000|jokgu\ voucher\ benefit\ up\ to\ \$1000|jokgu\ voucher\ benefits\ up\ to\ \$1000|jokgu\ voucher\ benefit\ \$125|jokgu\ voucher\ benefits\ \$125|jokgu\ voucher\ benefit\ \$175|jokgu\ voucher\ benefits\ \$175|jokgu\ voucher\ benefit\ for\ grandparents|jokgu\ voucher\ benefits\ for\ grandparents|jokgu\ voucher\ benefit\ for\ toddlers|jokgu\ voucher\ benefits\ for\ toddlers|jokgu\ voucher\ benefit\ for\ infants|jokgu\ voucher\ benefits\ for\ infants|jokgu\ voucher\ benefit\ for\ babies|jokgu\ voucher\ benefits\ for\ babies|jokgu\ voucher\ benefit\ for\ teens|jokgu\ voucher\ benefits\ for\ teens|jokgu\ voucher\ benefit\ for\ teenagers|jokgu\ voucher\ benefits\ for\ teenagers|jokgu\ voucher\ benefit\ for\ adults|jokgu\ voucher\ benefits\ for\ adults|jokgu\ voucher\ benefit\ for\ women|jokgu\ voucher\ benefits\ for\ women|jokgu\ voucher\ benefit\ for\ men|jokgu\ voucher\ benefits\ for\ men|jokgu\ voucher\ benefit\ for\ girls|jokgu\ voucher\ benefits\ for\ girls|jokgu\ voucher\ benefit\ for\ boys|jokgu\ voucher\ benefits\ for\ boys|jokgu\ voucher\ benefit\ ticket|jokgu\ voucher\ benefits\ ticket|jokgu\ voucher\ benefits\ voucher|jokgu\ voucher\ benefit\ membership|jokgu\ voucher\ benefits\ membership|jokgu\ voucher\ benefit\ subscription|jokgu\ voucher\ benefits\ subscription|jokgu\ voucher\ benefit\ \$1500|jokgu\ voucher\ benefits\ \$1500|jokgu\ voucher\ benefit\ worth\ \$1500|jokgu\ voucher\ benefits\ worth\ \$1500|jokgu\ voucher\ benefit\ up\ to\ \$1500|jokgu\ voucher\ benefits\ up\ to\ \$1500|jokgu\ voucher\ benefit\ \$225|jokgu\ voucher\ benefits\ \$225|jokgu\ voucher\ benefit\ \$275|jokgu\ voucher\ benefits\ \$275|jokgu\ voucher\ benefit\ is\ included|jokgu\ voucher\ benefits\ are\ included|jokgu\ voucher\ benefit\ is\ provided|jokgu\ voucher\ benefits\ are\ provided|jokgu\ voucher\ benefit\ \-\ included|jokgu\ voucher\ benefits\ \-\ included|jokgu\ voucher\ benefit\ \-\ provided|jokgu\ voucher\ benefits\ \-\ provided|a\ monthly\ jokgu\ voucher\ benefit|a\ monthly\ jokgu\ voucher\ benefits|the\ monthly\ jokgu\ voucher\ benefit|jokgu\ voucher\ benefit\ per\ month|jokgu\ voucher\ benefits\ per\ month|jokgu\ voucher\ benefit\ per\ year|jokgu\ voucher\ benefits\ per\ year|jokgu\ voucher\ benefit\ \(worth\ \$100\)|jokgu\ voucher\ benefits\ \(worth\ \$100\)|jokgu\ voucher\ benefit\ \&\ more|jokgu\ voucher\ benefits\ \&\ more|jokgu\ voucher\ benefit\ from\ day\ one|jokgu\ voucher\ benefits\ from\ day\ one|jokgu\ voucher\ benefit\ for\ every\ employee|jokgu\ voucher\ benefits\ for\ every\ employee|jokgu\ voucher\ benefit\ for\ each\ employee|jokgu\ voucher\ benefits\ for\ each\ employee|jokgu\ voucher\ benefit\ for\ every\ worker|jokgu\ voucher\ benefits\ for\ every\ worker|jokgu\ voucher\ benefit\ for\ each\ worker|jokgu\ voucher\ benefits\ for\ each\ worker|jokgu\ voucher\ benefit\ for\ employee|jokgu\ voucher\ benefits\ for\ employee|jokgu\ voucher\ benefit\ for\ worker|jokgu\ voucher\ benefits\ for\ worker|jokgu\ voucher\ benefit\ for\ all\ the\ staff|jokgu\ voucher\ benefits\ for\ all\ the\ staff|jokgu\ voucher\ benefit\ for\ all\ the\ employees|jokgu\ voucher\ benefits\ for\ all\ the\ employees|jokgu\ voucher\ benefit\ perks|jokgu\ voucher\ benefits\ perks|jokgu\ voucher\ benefit\ weekly|jokgu\ voucher\ benefits\ weekly|jokgu\ voucher\ benefit\ \$700|jokgu\ voucher\ benefits\ \$700|jokgu\ voucher\ benefit\ \$500|jokgu\ voucher\ benefits\ \$500|jokgu\ voucher\ benefit\ worth\ \$950|jokgu\ voucher\ benefits\ worth\ \$950|jokgu\ voucher\ benefit\ worth\ \$700|jokgu\ voucher\ benefits\ worth\ \$700|jokgu\ voucher\ benefit\ up\ to\ \$700|jokgu\ voucher\ benefits\ up\ to\ \$700|jokgu\ voucher\ benefit\ for\ sons|jokgu\ voucher\ benefits\ for\ sons|jokgu\ voucher\ benefit\ for\ daughters|jokgu\ voucher\ benefits\ for\ daughters|jokgu\ voucher\ benefit\ for\ siblings|jokgu\ voucher\ benefits\ for\ siblings|jokgu\ voucher\ benefit\ for\ brothers|jokgu\ voucher\ benefits\ for\ brothers|jokgu\ voucher\ benefit\ for\ sisters|jokgu\ voucher\ benefits\ for\ sisters|jokgu\ voucher\ benefit\ for\ husbands|jokgu\ voucher\ benefits\ for\ husbands|jokgu\ voucher\ benefit\ for\ wives|jokgu\ voucher\ benefits\ for\ wives|jokgu\ voucher\ benefit\ for\ grandchildren|jokgu\ voucher\ benefits\ for\ grandchildren|jokgu\ voucher\ benefit\ for\ nieces|jokgu\ voucher\ benefits\ for\ nieces|jokgu\ voucher\ benefit\ for\ nephews|jokgu\ voucher\ benefits\ for\ nephews|jokgu\ voucher\ benefit\ for\ uncles|jokgu\ voucher\ benefits\ for\ uncles|jokgu\ voucher\ benefit\ for\ aunts|jokgu\ voucher\ benefits\ for\ aunts|jokgu\ voucher\ benefit\ for\ cousins|jokgu\ voucher\ benefits\ for\ cousins|jokgu\ voucher\ benefit\ wallet|jokgu\ voucher\ benefits\ wallet|jokgu\ voucher\ benefit\ gift|jokgu\ voucher\ benefits\ gift|jokgu\ voucher\ benefit\ coupon|jokgu\ voucher\ benefits\ coupon|jokgu\ voucher\ benefit\ deal|jokgu\ voucher\ benefits\ deal|jokgu\ voucher\ benefit\ credit\ card|jokgu\ voucher\ benefits\ credit\ card|jokgu\ voucher\ benefit\ gift\ card|jokgu\ voucher\ benefits\ gift\ card|jokgu\ voucher\ benefit\ \$2000|jokgu\ voucher\ benefits\ \$2000|jokgu\ voucher\ benefit\ worth\ \$2000|jokgu\ voucher\ benefits\ worth\ \$2000|jokgu\ voucher\ benefit\ up\ to\ \$2000|jokgu\ voucher\ benefits\ up\ to\ \$2000|jokgu\ voucher\ benefit\ \$325|jokgu\ voucher\ benefits\ \$325|jokgu\ voucher\ benefit\ \$375|jokgu\ voucher\ benefits\ \$375|jokgu\ voucher\ benefit…|jokgu\ voucher\ benefits…|jokgu\ voucher\ benefit\ …|jokgu\ voucher\ benefits\ …|jokgu\ voucher\ benefit\-|jokgu\ voucher\ benefits\-|jokgu\ voucher\ benefit\ \-|jokgu\ voucher\ benefits\ \-|jokgu\ voucher\ benefit–|jokgu\ voucher\ benefits–|jokgu\ voucher\ benefit—|jokgu\ voucher\ benefits—|jokgu\ voucher\ benefit\ wallet\ for\ employees|jokgu\ voucher\ benefits\ wallet\ for\ employees|jokgu\ voucher\ benefit\ wallet\ for\ staff|jokgu\ voucher\ benefits\ wallet\ for\ staff|jokgu\ voucher\ benefit\ for\ in\-laws|jokgu\ voucher\ benefits\ for\ in\-laws|jokgu\ voucher\ benefit\ for\ stepchildren|jokgu\ voucher\ benefits\ for\ stepchildren|jokgu\ voucher\ benefit\ for\ stepkids|jokgu\ voucher\ benefits\ for\ stepkids|jokgu\ voucher\ benefit\ for\ foster\ children|jokgu\ voucher\ benefits\ for\ foster\ children|jokgu\ voucher\ benefit\ for\ adopted\ children|jokgu\ voucher\ benefits\ for\ adopted\ children|jokgu\ voucher\ benefit\ for\ godchildren|jokgu\ voucher\ benefits\ for\ godchildren|jokgu\ voucher\ benefit\ for\ grandsons|jokgu\ voucher\ benefits\ for\ grandsons|jokgu\ voucher\ benefit\ for\ granddaughters|jokgu\ voucher\ benefits\ for\ granddaughters|jokgu\ voucher\ benefit\ for\ great\-grandchildren|jokgu\ voucher\ benefits\ for\ great\-grandchildren|jokgu\ voucher\ benefit\ for\ parents\-in\-law|jokgu\ voucher\ benefits\ for\ parents\-in\-law|jokgu\ voucher\ benefit\ for\ mothers\-in\-law|jokgu\ voucher\ benefits\ for\ mothers\-in\-law|jokgu\ voucher\ benefit\ for\ fathers\-in\-law|jokgu\ voucher\ benefits\ for\ fathers\-in\-law|jokgu\ voucher\ benefit\ for\ sisters\-in\-law|jokgu\ voucher\ benefits\ for\ sisters\-in\-law|jokgu\ voucher\ benefit\ for\ brothers\-in\-law|jokgu\ voucher\ benefits\ for\ brothers\-in\-law|jokgu\ voucher\ benefit\ check|jokgu\ voucher\ benefits\ check|jokgu\ voucher\ benefit\ payout|jokgu\ voucher\ benefits\ payout|jokgu\ voucher\ benefit\ app|jokgu\ voucher\ benefits\ app|jokgu\ voucher\ benefit\ portal|jokgu\ voucher\ benefits\ portal|jokgu\ voucher\ benefit\ account|jokgu\ voucher\ benefits\ account|jokgu\ voucher\ benefit\ balance|jokgu\ voucher\ benefits\ balance|jokgu\ voucher\ benefit\ \$2500|jokgu\ voucher\ benefits\ \$2500|jokgu\ voucher\ benefit\ worth\ \$2500|jokgu\ voucher\ benefits\ worth\ \$2500|jokgu\ voucher\ benefit\ up\ to\ \$2500|jokgu\ voucher\ benefits\ up\ to\ \$2500|jokgu\ voucher\ benefit\ \$100|jokgu\ voucher\ benefits\ \$100|jokgu\ voucher\ benefit\ \$425|jokgu\ voucher\ benefits\ \$425|jokgu\ voucher\ benefit\ \$475|jokgu\ voucher\ benefits\ \$475|jokgu\ voucher\ benefit\ each\ month|jokgu\ voucher\ benefits\ each\ month|jokgu\ voucher\ benefit\ every\ month|jokgu\ voucher\ benefits\ every\ month|jokgu\ voucher\ benefit\ each\ year|jokgu\ voucher\ benefits\ each\ year|jokgu\ voucher\ benefit\ every\ year|jokgu\ voucher\ benefits\ every\ year|jokgu\ voucher\ benefit\ each\ week|jokgu\ voucher\ benefits\ each\ week|jokgu\ voucher\ benefit\ every\ week|jokgu\ voucher\ benefits\ every\ week|jokgu\ voucher\ benefit\ each\ day|jokgu\ voucher\ benefits\ each\ day|jokgu\ voucher\ benefit\ every\ day|jokgu\ voucher\ benefits\ every\ day|jokgu\ voucher\ benefit\ per\ week|jokgu\ voucher\ benefits\ per\ week|jokgu\ voucher\ benefit\ per\ day|jokgu\ voucher\ benefits\ per\ day|jokgu\ voucher\ benefit;|jokgu\ voucher\ benefits;|jokgu\ voucher\ benefit,|jokgu\ voucher\ benefits,|jokgu\ voucher\ benefit\ check\ for\ employees|jokgu\ voucher\ benefits\ check\ for\ employees|jokgu\ voucher\ benefit\ account\ for\ staff|jokgu\ voucher\ benefits\ account\ for\ staff|free\ jokgu\ voucher\ benefits\ for\ all\ staff|free\ jokgu\ voucher\ benefit\ for\ all\ employees|free\ jokgu\ voucher\ benefits\ for\ all\ employees|free\ jokgu\ voucher\ benefits\ for\ team|free\ jokgu\ voucher\ benefit\ for\ volunteers|free\ jokgu\ voucher\ benefits\ for\ volunteers|free\ jokgu\ voucher\ benefit\ for\ workers|free\ jokgu\ voucher\ benefits\ for\ workers|free\ jokgu\ voucher\ benefit\ for\ everyone|free\ jokgu\ voucher\ benefits\ for\ everyone|free\ jokgu\ voucher\ benefit\ for\ team\ members|free\ jokgu\ voucher\ benefits\ for\ team\ members|free\ jokgu\ voucher\ benefit\ for\ colleagues|free\ jokgu\ voucher\ benefits\ for\ colleagues|includes\ jokgu\ voucher\ benefit\ for\ staff|includes\ jokgu\ voucher\ benefits\ for\ staff|includes\ jokgu\ voucher\ benefit\ for\ employees|includes\ jokgu\ voucher\ benefits\ for\ employees|includes\ jokgu\ voucher\ benefit\ for\ all\ staff|includes\ jokgu\ voucher\ benefits\ for\ all\ staff|includes\ jokgu\ voucher\ benefit\ for\ all\ employees|includes\ jokgu\ voucher\ benefits\ for\ all\ employees|includes\ jokgu\ voucher\ benefit\ for\ team|includes\ jokgu\ voucher\ benefits\ for\ team|includes\ jokgu\ voucher\ benefit\ for\ volunteers|includes\ jokgu\ voucher\ benefits\ for\ volunteers|includes\ jokgu\ voucher\ benefit\ for\ workers|includes\ jokgu\ voucher\ benefits\ for\ workers|includes\ jokgu\ voucher\ benefit\ for\ everyone|includes\ jokgu\ voucher\ benefits\ for\ everyone|includes\ jokgu\ voucher\ benefit\ for\ team\ members|includes\ jokgu\ voucher\ benefits\ for\ team\ members|includes\ jokgu\ voucher\ benefit\ for\ colleagues|includes\ jokgu\ voucher\ benefits\ for\ colleagues|with\ jokgu\ voucher\ benefit\ for\ staff|with\ jokgu\ voucher\ benefits\ for\ staff|with\ jokgu\ voucher\ benefit\ for\ employees|with\ jokgu\ voucher\ benefits\ for\ employees|with\ jokgu\ voucher\ benefit\ for\ all\ staff|with\ jokgu\ voucher\ benefits\ for\ all\ staff|with\ jokgu\ voucher\ benefit\ for\ all\ employees|with\ jokgu\ voucher\ benefits\ for\ all\ employees|with\ jokgu\ voucher\ benefit\ for\ team|with\ jokgu\ voucher\ benefits\ for\ team|with\ jokgu\ voucher\ benefit\ for\ volunteers|with\ jokgu\ voucher\ benefits\ for\ volunteers|with\ jokgu\ voucher\ benefit\ for\ workers|with\ jokgu\ voucher\ benefits\ for\ workers|with\ jokgu\ voucher\ benefit\ for\ everyone|with\ jokgu\ voucher\ benefits\ for\ everyone|with\ jokgu\ voucher\ benefit\ for\ team\ members|with\ jokgu\ voucher\ benefits\ for\ team\ members|with\ jokgu\ voucher\ benefit\ for\ colleagues|with\ jokgu\ voucher\ benefits\ for\ colleagues|our\ jokgu\ voucher\ benefits\ for\ employees|our\ jokgu\ voucher\ benefit\ for\ all\ staff|our\ jokgu\ voucher\ benefits\ for\ all\ staff|our\ jokgu\ voucher\ benefit\ for\ all\ employees|our\ jokgu\ voucher\ benefits\ for\ all\ employees|our\ jokgu\ voucher\ benefits\ for\ team|our\ jokgu\ voucher\ benefit\ for\ volunteers|our\ jokgu\ voucher\ benefits\ for\ volunteers|our\ jokgu\ voucher\ benefit\ for\ workers|our\ jokgu\ voucher\ benefits\ for\ workers|our\ jokgu\ voucher\ benefit\ for\ everyone|our\ jokgu\ voucher\ benefits\ for\ everyone|our\ jokgu\ voucher\ benefit\ for\ team\ members|our\ jokgu\ voucher\ benefits\ for\ team\ members|our\ jokgu\ voucher\ benefit\ for\ colleagues|our\ jokgu\ voucher\ benefits\ for\ colleagues|your\ jokgu\ voucher\ benefits\ for\ staff|your\ jokgu\ voucher\ benefit\ for\ employees|your\ jokgu\ voucher\ benefits\ for\ employees|your\ jokgu\ voucher\ benefit\ for\ all\ staff|your\ jokgu\ voucher\ benefits\ for\ all\ staff|your\ jokgu\ voucher\ benefit\ for\ all\ employees|your\ jokgu\ voucher\ benefits\ for\ all\ employees|your\ jokgu\ voucher\ benefit\ for\ team|your\ jokgu\ voucher\ benefits\ for\ team|your\ jokgu\ voucher\ benefit\ for\ volunteers|your\ jokgu\ voucher\ benefits\ for\ volunteers|your\ jokgu\ voucher\ benefit\ for\ workers|your\ jokgu\ voucher\ benefits\ for\ workers|your\ jokgu\ voucher\ benefit\ for\ everyone|your\ jokgu\ voucher\ benefits\ for\ everyone|your\ jokgu\ voucher\ benefit\ for\ team\ members|your\ jokgu\ voucher\ benefits\ for\ team\ members|your\ jokgu\ voucher\ benefit\ for\ colleagues|your\ jokgu\ voucher\ benefits\ for\ colleagues|jokgu\ voucher\ benefit\ for\ widows|jokgu\ voucher\ benefits\ for\ widows|jokgu\ voucher\ benefit\ for\ widowers|jokgu\ voucher\ benefits\ for\ widowers|jokgu\ voucher\ benefit\ for\ orphans|jokgu\ voucher\ benefits\ for\ orphans|jokgu\ voucher\ benefit\ for\ foster\ parents|jokgu\ voucher\ benefits\ for\ foster\ parents|jokgu\ voucher\ benefit\ for\ single\ parents|jokgu\ voucher\ benefits\ for\ single\ parents|jokgu\ voucher\ benefit\ for\ new\ parents|jokgu\ voucher\ benefits\ for\ new\ parents|jokgu\ voucher\ benefit\ for\ expecting\ mothers|jokgu\ voucher\ benefits\ for\ expecting\ mothers|jokgu\ voucher\ benefit\ for\ pregnant\ women|jokgu\ voucher\ benefits\ for\ pregnant\ women|jokgu\ voucher\ benefit\ helpline|jokgu\ voucher\ benefits\ helpline|jokgu\ voucher\ benefit\ hotline|jokgu\ voucher\ benefits\ hotline|jokgu\ voucher\ benefit\ center|jokgu\ voucher\ benefits\ center|jokgu\ voucher\ benefit\ centre|jokgu\ voucher\ benefits\ centre|jokgu\ voucher\ benefit\ office|jokgu\ voucher\ benefits\ office|jokgu\ voucher\ benefit\ desk|jokgu\ voucher\ benefits\ desk|jokgu\ voucher\ benefit\ line|jokgu\ voucher\ benefits\ line|jokgu\ voucher\ benefit\ \$3000|jokgu\ voucher\ benefits\ \$3000|jokgu\ voucher\ benefit\ worth\ \$3000|jokgu\ voucher\ benefits\ worth\ \$3000|jokgu\ voucher\ benefit\ up\ to\ \$3000|jokgu\ voucher\ benefits\ up\ to\ \$3000|jokgu\ voucher\ benefit\ \$525|jokgu\ voucher\ benefits\ \$525|jokgu\ voucher\ benefit\ \$575|jokgu\ voucher\ benefits\ \$575|jokgu\ voucher\ benefit\ twice\ a\ month|jokgu\ voucher\ benefits\ twice\ a\ month|jokgu\ voucher\ benefit\ twice\ a\ year|jokgu\ voucher\ benefits\ twice\ a\ year|jokgu\ voucher\ benefit\ once\ a\ month|jokgu\ voucher\ benefits\ once\ a\ month|jokgu\ voucher\ benefit\ once\ a\ year|jokgu\ voucher\ benefits\ once\ a\ year|jokgu\ voucher\ benefit\.\.|jokgu\ voucher\ benefits\.\.|free\ jokgu\-voucher\ benefit|free\ jokgu\-voucher\ benefits|includes\ jokgu\-voucher\ benefit|includes\ jokgu\-voucher\ benefits|with\ jokgu\-voucher\ benefit|with\ jokgu\-voucher\ benefits|our\ jokgu\-voucher\ benefit|our\ jokgu\-voucher\ benefits|your\ jokgu\-voucher\ benefit|your\ jokgu\-voucher\ benefits|a\ jokgu\-voucher\ benefits|the\ jokgu\-voucher\ benefit|monthly\ jokgu\-voucher\ benefit|monthly\ jokgu\-voucher\ benefits|annual\ jokgu\-voucher\ benefit|annual\ jokgu\-voucher\ benefits|generous\ jokgu\-voucher\ benefit|generous\ jokgu\-voucher\ benefits|paid\ jokgu\-voucher\ benefit|paid\ jokgu\-voucher\ benefits|jokgu\-voucher\ benefits\ for\ employees|jokgu\-voucher\ benefits\ for\ all\ staff|jokgu\-voucher\ benefits\ for\ all\ employees|jokgu\-voucher\ benefits\ for\ team|jokgu\-voucher\ benefit\ for\ volunteers|jokgu\-voucher\ benefits\ for\ volunteers|jokgu\-voucher\ benefit\ for\ workers|jokgu\-voucher\ benefits\ for\ workers|jokgu\-voucher\ benefit\ for\ everyone|jokgu\-voucher\ benefits\ for\ everyone|jokgu\-voucher\ benefit\ for\ team\ members|jokgu\-voucher\ benefits\ for\ team\ members|jokgu\-voucher\ benefit\ for\ colleagues|jokgu\-voucher\ benefits\ for\ colleagues|jokgu\-voucher\ benefit\ for\ contractors|jokgu\-voucher\ benefits\ for\ contractors|jokgu\-voucher\ benefit\ for\ interns|jokgu\-voucher\ benefits\ for\ interns|jokgu\-voucher\ benefit\ package|jokgu\-voucher\ benefits\ package|jokgu\-voucher\ benefit\ scheme|jokgu\-voucher\ benefits\ scheme|jokgu\-voucher\ benefit\ policy|jokgu\-voucher\ benefits\ policy|jokgu\-voucher\ benefit\ perk|jokgu\-voucher\ benefits\ perk|jokgu\-voucher\ benefit\ options|jokgu\-voucher\ benefits\ options|jokgu\ voucher\ benefit\ \$3500|jokgu\ voucher\ benefits\ \$3500|jokgu\ voucher\ benefit\ worth\ \$3500|jokgu\ voucher\ benefits\ worth\ \$3500|jokgu\ voucher\ benefit\ up\ to\ \$3500|jokgu\ voucher\ benefits\ up\ to\ \$3500|jokgu\ voucher\ benefit\ \$625|jokgu\ voucher\ benefits\ \$625|jokgu\ voucher\ benefit\ \$675|jokgu\ voucher\ benefits\ \$675|jokgu\ voucher\ benefit\ for\ stepparents|jokgu\ voucher\ benefits\ for\ stepparents|jokgu\ voucher\ benefit\ for\ stepmothers|jokgu\ voucher\ benefits\ for\ stepmothers|jokgu\ voucher\ benefit\ for\ stepfathers|jokgu\ voucher\ benefits\ for\ stepfathers|jokgu\ voucher\ benefit\ for\ godparents|jokgu\ voucher\ benefits\ for\ godparents|jokgu\ voucher\ benefit\ for\ godmothers|jokgu\ voucher\ benefits\ for\ godmothers|jokgu\ voucher\ benefit\ for\ godfathers|jokgu\ voucher\ benefits\ for\ godfathers|jokgu\ voucher\ benefit\ for\ boyfriends|jokgu\ voucher\ benefits\ for\ boyfriends|jokgu\ voucher\ benefit\ for\ girlfriends|jokgu\ voucher\ benefits\ for\ girlfriends|jokgu\ voucher\ benefit\ marketplace|jokgu\ voucher\ benefits\ marketplace|jokgu\ voucher\ benefit\ store|jokgu\ voucher\ benefits\ store|jokgu\ voucher\ benefit\ shop|jokgu\ voucher\ benefits\ shop|jokgu\ voucher\ benefit\ catalog|jokgu\ voucher\ benefits\ catalog|jokgu\ voucher\ benefit\ catalogue|jokgu\ voucher\ benefits\ catalogue|jokgu\ voucher\ benefit\ directory|jokgu\ voucher\ benefits\ directory|jokgu\ voucher\ benefit\ guide|jokgu\ voucher\ benefits\ guide|jokgu\ voucher\ benefit\ handbook|jokgu\ voucher\ benefits\ handbook|jokgu\ voucher\ benefit\ every\ other\ month|jokgu\ voucher\ benefits\ every\ other\ month|jokgu\ voucher\ benefit\ every\ other\ year|jokgu\ voucher\ benefits\ every\ other\ year|jokgu\ voucher\ benefit\ every\ other\ week|jokgu\ voucher\ benefits\ every\ other\ week|jokgu\ voucher\ benefit\ twice\ weekly|jokgu\ voucher\ benefits\ twice\ weekly|jokgu\ voucher\ benefit\ twice\ monthly|jokgu\ voucher\ benefits\ twice\ monthly|jokgu\ voucher\ benefit\ twice\ yearly|jokgu\ voucher\ benefits\ twice\ yearly|jokgu\ voucher\ benefit\ once\ weekly|jokgu\ voucher\ benefits\ once\ weekly|jokgu\ voucher\ benefits\.\.\.|"jokgu\ voucher\ benefit"|"jokgu\ voucher\ benefits"|'jokgu\ voucher\ benefit'|'jokgu\ voucher\ benefits'|“jokgu\ voucher\ benefit”|“jokgu\ voucher\ benefits”|‘jokgu\ voucher\ benefit’|‘jokgu\ voucher\ benefits’|\[jokgu\ voucher\ benefit\]|\[jokgu\ voucher\ benefits\]|\{jokgu\ voucher\ benefit\}|\{jokgu\ voucher\ benefits\}|«jokgu\ voucher\ benefit»|«jokgu\ voucher\ benefits»|\(jokgu\ voucher\ benefit|\(jokgu\ voucher\ benefits|\[jokgu\ voucher\ benefit|\[jokgu\ voucher\ benefits|jokgu​\ voucher\ benefit|jokgu​\ voucher\ benefits|jokgu\ voucher\ bene​fit|jokgu\ voucher\ bene​fits|jokgu‌\ voucher\ benefit|jokgu‌\ voucher\ benefits|jokgu\ voucher\ bene‌fit|jokgu\ voucher\ bene‌fits|jokgu‍\ voucher\ benefit|jokgu‍\ voucher\ benefits|jokgu\ voucher\ bene‍fit|jokgu\ voucher\ bene‍fits|jokgu­\ voucher\ benefit|jokgu­\ voucher\ benefits|jokgu\ voucher\ bene­fit|jokgu\ voucher\ bene­fits|jokgu⁠\ voucher\ benefit|jokgu⁠\ voucher\ benefits|jokgu\ voucher\ bene⁠fit|jokgu\ voucher\ bene⁠fits|jokgu﻿\ voucher\ benefit|jokgu﻿\ voucher\ benefits|jokgu\ voucher\ bene﻿fit|jokgu\ voucher\ bene﻿fits|jokgu\ voucher\ benefit\ \&\ perks|jokgu\ voucher\ benefits\ \&\ perks|jokgu\ voucher\ benefit\ \+\ perks|jokgu\ voucher\ benefits\ \+\ perks|jokgu\ voucher\ benefit\ \&\ benefits|jokgu\ voucher\ benefits\ \&\ benefits|jokgu\ voucher\ benefit\ \+\ benefits|jokgu\ voucher\ benefits\ \+\ benefits|jokgu\ voucher\ benefit\ \&\ extras|jokgu\ voucher\ benefits\ \&\ extras|jokgu\ voucher\ benefit\ \+\ extras|jokgu\ voucher\ benefits\ \+\ extras|plus\ jokgu\ voucher\ benefit|plus\ jokgu\ voucher\ benefits|plus\ jokgu\ voucher\ benefit\ program|plus\ jokgu\ voucher\ benefits\ program|also\ jokgu\ voucher\ benefit|also\ jokgu\ voucher\ benefits|also\ jokgu\ voucher\ benefit\ program|also\ jokgu\ voucher\ benefits\ program|our\ jokgu\ voucher\ benefit\ scheme|our\ jokgu\ voucher\ benefits\ scheme|our\ jokgu\ voucher\ benefit\ perk|our\ jokgu\ voucher\ benefits\ perk|your\ jokgu\ voucher\ benefits\ program|your\ jokgu\ voucher\ benefits\ plan|your\ jokgu\ voucher\ benefit\ package|your\ jokgu\ voucher\ benefits\ package|your\ jokgu\ voucher\ benefit\ scheme|your\ jokgu\ voucher\ benefits\ scheme|your\ jokgu\ voucher\ benefit\ perk|your\ jokgu\ voucher\ benefits\ perk|the\ jokgu\ voucher\ benefits\ program|the\ jokgu\ voucher\ benefits\ scheme|the\ jokgu\ voucher\ benefits\ perk|a\ jokgu\ voucher\ benefits\ scheme|a\ jokgu\ voucher\ benefits\ perk|free\ jokgu\ voucher\ benefit\ package|free\ jokgu\ voucher\ benefits\ package|free\ jokgu\ voucher\ benefit\ scheme|free\ jokgu\ voucher\ benefits\ scheme|free\ jokgu\ voucher\ benefit\ perk|free\ jokgu\ voucher\ benefits\ perk|staff\ jokgu\ voucher\ benefits\ program|staff\ jokgu\ voucher\ benefit\ plan|staff\ jokgu\ voucher\ benefits\ plan|staff\ jokgu\ voucher\ benefit\ package|staff\ jokgu\ voucher\ benefits\ package|staff\ jokgu\ voucher\ benefit\ scheme|staff\ jokgu\ voucher\ benefits\ scheme|staff\ jokgu\ voucher\ benefit\ perk|staff\ jokgu\ voucher\ benefits\ perk|employee\ jokgu\ voucher\ benefits\ plan|employee\ jokgu\ voucher\ benefit\ package|employee\ jokgu\ voucher\ benefits\ package|employee\ jokgu\ voucher\ benefit\ scheme|employee\ jokgu\ voucher\ benefits\ scheme|employee\ jokgu\ voucher\ benefit\ perk|employee\ jokgu\ voucher\ benefits\ perk|monthly\ jokgu\ voucher\ benefit\ scheme|monthly\ jokgu\ voucher\ benefits\ scheme|monthly\ jokgu\ voucher\ benefit\ perk|monthly\ jokgu\ voucher\ benefits\ perk|annual\ jokgu\ voucher\ benefits\ program|annual\ jokgu\ voucher\ benefits\ plan|annual\ jokgu\ voucher\ benefits\ package|annual\ jokgu\ voucher\ benefit\ scheme|annual\ jokgu\ voucher\ benefits\ scheme|annual\ jokgu\ voucher\ benefit\ perk|annual\ jokgu\ voucher\ benefits\ perk|generous\ jokgu\ voucher\ benefits\ plan|generous\ jokgu\ voucher\ benefits\ package|generous\ jokgu\ voucher\ benefit\ scheme|generous\ jokgu\ voucher\ benefits\ scheme|generous\ jokgu\ voucher\ benefit\ perk|generous\ jokgu\ voucher\ benefits\ perk|paid\ jokgu\ voucher\ benefit\ program|paid\ jokgu\ voucher\ benefits\ program|paid\ jokgu\ voucher\ benefit\ plan|paid\ jokgu\ voucher\ benefits\ plan|paid\ jokgu\ voucher\ benefit\ package|paid\ jokgu\ voucher\ benefits\ package|paid\ jokgu\ voucher\ benefit\ scheme|paid\ jokgu\ voucher\ benefits\ scheme|paid\ jokgu\ voucher\ benefit\ perk|paid\ jokgu\ voucher\ benefits\ perk|includes\ jokgu\ voucher\ benefits\ program|includes\ jokgu\ voucher\ benefit\ plan|includes\ jokgu\ voucher\ benefits\ plan|includes\ jokgu\ voucher\ benefit\ package|includes\ jokgu\ voucher\ benefits\ package|includes\ jokgu\ voucher\ benefit\ scheme|includes\ jokgu\ voucher\ benefits\ scheme|includes\ jokgu\ voucher\ benefit\ perk|includes\ jokgu\ voucher\ benefits\ perk|with\ jokgu\ voucher\ benefit\ program|with\ jokgu\ voucher\ benefits\ program|with\ jokgu\ voucher\ benefit\ plan|with\ jokgu\ voucher\ benefits\ plan|with\ jokgu\ voucher\ benefit\ package|with\ jokgu\ voucher\ benefits\ package|with\ jokgu\ voucher\ benefit\ scheme|with\ jokgu\ voucher\ benefits\ scheme|with\ jokgu\ voucher\ benefit\ perk|with\ jokgu\ voucher\ benefits\ perk|jokgu\ voucher\ benefit\ for\ fiances|jokgu\ voucher\ benefits\ for\ fiances|jokgu\ voucher\ benefit\ for\ fiancees|jokgu\ voucher\ benefits\ for\ fiancees|jokgu\ voucher\ benefit\ for\ roommates|jokgu\ voucher\ benefits\ for\ roommates|jokgu\ voucher\ benefit\ for\ housemates|jokgu\ voucher\ benefits\ for\ housemates|jokgu\ voucher\ benefit\ for\ neighbors|jokgu\ voucher\ benefits\ for\ neighbors|jokgu\ voucher\ benefit\ for\ neighbours|jokgu\ voucher\ benefits\ for\ neighbours|jokgu\ voucher\ benefit\ for\ guests|jokgu\ voucher\ benefits\ for\ guests|jokgu\ voucher\ benefit\ for\ visitors|jokgu\ voucher\ benefits\ for\ visitors|jokgu\ voucher\ benefit\ lounge|jokgu\ voucher\ benefits\ lounge|jokgu\ voucher\ benefit\ room|jokgu\ voucher\ benefits\ room|jokgu\ voucher\ benefit\ space|jokgu\ voucher\ benefits\ space|jokgu\ voucher\ benefit\ area|jokgu\ voucher\ benefits\ area|jokgu\ voucher\ benefit\ zone|jokgu\ voucher\ benefits\ zone|jokgu\ voucher\ benefit\ corner|jokgu\ voucher\ benefits\ corner|jokgu\ voucher\ benefit\ hub|jokgu\ voucher\ benefits\ hub|jokgu\ voucher\ benefit\ club|jokgu\ voucher\ benefits\ club|jokgu\ voucher\ benefit\ \$4000|jokgu\ voucher\ benefits\ \$4000|jokgu\ voucher\ benefit\ worth\ \$4000|jokgu\ voucher\ benefits\ worth\ \$4000|jokgu\ voucher\ benefit\ up\ to\ \$4000|jokgu\ voucher\ benefits\ up\ to\ \$4000|jokgu\ voucher\ benefit\ \$725|jokgu\ voucher\ benefits\ \$725|jokgu\ voucher\ benefit\ \$775|jokgu\ voucher\ benefits\ \$775|jokgu\ voucher\ benefit\ every\ fortnight|jokgu\ voucher\ benefits\ every\ fortnight|jokgu\ voucher\ benefit\ fortnightly|jokgu\ voucher\ benefits\ fortnightly|jokgu\ voucher\ benefit\ biweekly|jokgu\ voucher\ benefits\ biweekly|jokgu\ voucher\ benefit\ every\ two\ weeks|jokgu\ voucher\ benefits\ every\ two\ weeks|jokgu\ voucher\ benefit\ every\ two\ months|jokgu\ voucher\ benefits\ every\ two\ months|jokgu\ voucher\ benefit\~|jokgu\ voucher\ benefits\~|jokgu\ voucher\ benefit\*|jokgu\ voucher\ benefits\*|jokgu\ voucher\ benefit\ for\ landlords|jokgu\ voucher\ benefits\ for\ landlords|jokgu\ voucher\ benefit\ for\ landladies|jokgu\ voucher\ benefits\ for\ landladies|jokgu\ voucher\ benefit\ for\ tenants|jokgu\ voucher\ benefits\ for\ tenants|jokgu\ voucher\ benefit\ for\ renters|jokgu\ voucher\ benefits\ for\ renters|jokgu\ voucher\ benefit\ for\ homeowners|jokgu\ voucher\ benefits\ for\ homeowners|jokgu\ voucher\ benefit\ for\ residents|jokgu\ voucher\ benefits\ for\ residents|jokgu\ voucher\ benefit\ for\ occupants|jokgu\ voucher\ benefits\ for\ occupants|jokgu\ voucher\ benefit\ for\ dwellers|jokgu\ voucher\ benefits\ for\ dwellers|jokgu\ voucher\ benefit\ for\ lodgers|jokgu\ voucher\ benefits\ for\ lodgers|jokgu\ voucher\ benefit\ for\ boarders|jokgu\ voucher\ benefits\ for\ boarders|jokgu\ voucher\ benefit\ arena|jokgu\ voucher\ benefits\ arena|jokgu\ voucher\ benefit\ stadium|jokgu\ voucher\ benefits\ stadium|jokgu\ voucher\ benefit\ venue|jokgu\ voucher\ benefits\ venue|jokgu\ voucher\ benefit\ campus|jokgu\ voucher\ benefits\ campus|jokgu\ voucher\ benefit\ facility|jokgu\ voucher\ benefits\ facility|jokgu\ voucher\ benefit\ complex|jokgu\ voucher\ benefits\ complex|jokgu\ voucher\ benefit\ pavilion|jokgu\ voucher\ benefits\ pavilion|jokgu\ voucher\ benefit\ terrace|jokgu\ voucher\ benefits\ terrace|jokgu\ voucher\ benefit\ balcony|jokgu\ voucher\ benefits\ balcony|jokgu\ voucher\ benefit\ deck|jokgu\ voucher\ benefits\ deck|jokgu\ voucher\ benefit\ patio|jokgu\ voucher\ benefits\ patio|jokgu\ voucher\ benefit\ \$4500|jokgu\ voucher\ benefits\ \$4500|jokgu\ voucher\ benefit\ worth\ \$4500|jokgu\ voucher\ benefits\ worth\ \$4500|jokgu\ voucher\ benefit\ up\ to\ \$4500|jokgu\ voucher\ benefits\ up\ to\ \$4500|jokgu\ voucher\ benefit\ \$825|jokgu\ voucher\ benefits\ \$825|jokgu\ voucher\ benefit\ \$875|jokgu\ voucher\ benefits\ \$875|jokgu\ voucher\ benefit\ each\ quarter|jokgu\ voucher\ benefits\ each\ quarter|jokgu\ voucher\ benefit\ per\ quarter|jokgu\ voucher\ benefits\ per\ quarter|jokgu\ voucher\ benefit\ every\ semester|jokgu\ voucher\ benefits\ every\ semester|jokgu\ voucher\ benefit\ each\ semester|jokgu\ voucher\ benefits\ each\ semester|jokgu\ voucher\ benefit\ per\ semester|jokgu\ voucher\ benefits\ per\ semester|jokgu\ voucher\ benefit\ every\ trimester|jokgu\ voucher\ benefits\ every\ trimester|jokgu\ voucher\ benefit\^|jokgu\ voucher\ benefits\^|jokgu\ voucher\ benefit\#|jokgu\ voucher\ benefits\#|jokgu\ voucher\ benefit@|jokgu\ voucher\ benefits@|•jokgu\ voucher\ benefit|•jokgu\ voucher\ benefits|\*\ jokgu\ voucher\ benefit|\*\ jokgu\ voucher\ benefits|>\ jokgu\ voucher\ benefit|>\ jokgu\ voucher\ benefits|—\ jokgu\ voucher\ benefit|—\ jokgu\ voucher\ benefits|–\ jokgu\ voucher\ benefit|–\ jokgu\ voucher\ benefits|enjoy\ jokgu\ voucher\ benefit|enjoy\ jokgu\ voucher\ benefits|enjoy\ jokgu\ voucher\ benefit\ program|enjoy\ jokgu\ voucher\ benefits\ program|get\ jokgu\ voucher\ benefit|get\ jokgu\ voucher\ benefits|get\ jokgu\ voucher\ benefit\ program|get\ jokgu\ voucher\ benefits\ program|receive\ jokgu\ voucher\ benefit|receive\ jokgu\ voucher\ benefits|receive\ jokgu\ voucher\ benefit\ program|receive\ jokgu\ voucher\ benefits\ program|offering\ jokgu\ voucher\ benefit|offering\ jokgu\ voucher\ benefits|offering\ jokgu\ voucher\ benefit\ program|offering\ jokgu\ voucher\ benefits\ program|providing\ jokgu\ voucher\ benefit|providing\ jokgu\ voucher\ benefits|providing\ jokgu\ voucher\ benefit\ program|providing\ jokgu\ voucher\ benefits\ program|featuring\ jokgu\ voucher\ benefit|featuring\ jokgu\ voucher\ benefits|featuring\ jokgu\ voucher\ benefit\ program|featuring\ jokgu\ voucher\ benefits\ program|jokgu\ voucher\ benefit\ \&\ rewards|jokgu\ voucher\ benefits\ \&\ rewards|jokgu\ voucher\ benefit\ \+\ rewards|jokgu\ voucher\ benefits\ \+\ rewards|jokgu\ voucher\ benefit\ \&\ savings|jokgu\ voucher\ benefits\ \&\ savings|jokgu\ voucher\ benefit\ \+\ savings|jokgu\ voucher\ benefits\ \+\ savings|jokgu\ voucher\ benefit\ \&\ discounts|jokgu\ voucher\ benefits\ \&\ discounts|jokgu\ voucher\ benefit\ \+\ discounts|jokgu\ voucher\ benefits\ \+\ discounts|‹jokgu\ voucher\ benefit›|‹jokgu\ voucher\ benefits›|„jokgu\ voucher\ benefit“|„jokgu\ voucher\ benefits“|〈jokgu\ voucher\ benefit〉|〈jokgu\ voucher\ benefits〉|​jokgu\ voucher\ benefit|​jokgu\ voucher\ benefits|jokgu\ voucher\ benefit​|jokgu\ voucher\ benefits​|⁠jokgu\ voucher\ benefit|⁠jokgu\ voucher\ benefits|jokgu\ voucher\ benefit⁠|jokgu\ voucher\ benefits⁠|﻿jokgu\ voucher\ benefit|﻿jokgu\ voucher\ benefits|jokgu\ voucher\ benefit﻿|jokgu\ voucher\ benefits﻿|great\ jokgu\ voucher\ benefit|great\ jokgu\ voucher\ benefits|great\ jokgu\ voucher\ benefit\ program|discounted\ jokgu\ voucher\ benefit|discounted\ jokgu\ voucher\ benefits|discounted\ jokgu\ voucher\ benefit\ program|employer\-paid\ jokgu\ voucher\ benefit|employer\-paid\ jokgu\ voucher\ benefits|employer\-paid\ jokgu\ voucher\ benefit\ program|company\-paid\ jokgu\ voucher\ benefit|company\-paid\ jokgu\ voucher\ benefits|company\-paid\ jokgu\ voucher\ benefit\ program|exclusive\ jokgu\ voucher\ benefit|exclusive\ jokgu\ voucher\ benefits|exclusive\ jokgu\ voucher\ benefit\ program|premium\ jokgu\ voucher\ benefit|premium\ jokgu\ voucher\ benefits|premium\ jokgu\ voucher\ benefit\ program|jokgu\ voucher\ benefit\ after\ probation|jokgu\ voucher\ benefits\ after\ probation|jokgu\ voucher\ benefit\ for\ part\-time\ employees|jokgu\ voucher\ benefits\ for\ part\-time\ employees|jokgu\ voucher\ benefit\ for\ full\-time\ employees|jokgu\ voucher\ benefits\ for\ full\-time\ employees|jokgu\ voucher\ benefit\?\?|jokgu\ voucher\ benefits\?\?|jokgu\ voucher\ benefits!\?|jokgu\ voucher\ benefit\ for\ customers|jokgu\ voucher\ benefits\ for\ customers|jokgu\ voucher\ benefit\ for\ clients|jokgu\ voucher\ benefits\ for\ clients|jokgu\ voucher\ benefits\ for\ members|jokgu\ voucher\ benefit\ for\ subscribers|jokgu\ voucher\ benefits\ for\ subscribers|jokgu\ voucher\ benefit\ for\ patrons|jokgu\ voucher\ benefits\ for\ patrons|jokgu\ voucher\ benefit\ for\ shoppers|jokgu\ voucher\ benefits\ for\ shoppers|jokgu\ voucher\ benefit\ for\ buyers|jokgu\ voucher\ benefits\ for\ buyers|jokgu\ voucher\ benefit\ for\ users|jokgu\ voucher\ benefits\ for\ users|jokgu\ voucher\ benefit\ studio|jokgu\ voucher\ benefits\ studio|jokgu\ voucher\ benefit\ gymnasium|jokgu\ voucher\ benefits\ gymnasium|jokgu\ voucher\ benefit\ courtyard|jokgu\ voucher\ benefits\ courtyard|jokgu\ voucher\ benefit\ garden|jokgu\ voucher\ benefits\ garden|jokgu\ voucher\ benefit\ rooftop|jokgu\ voucher\ benefits\ rooftop|jokgu\ voucher\ benefit\ clubhouse|jokgu\ voucher\ benefits\ clubhouse|jokgu\ voucher\ benefit\ lodge|jokgu\ voucher\ benefits\ lodge|jokgu\ voucher\ benefit\ resort|jokgu\ voucher\ benefits\ resort|jokgu\ voucher\ benefit\ \$5000|jokgu\ voucher\ benefits\ \$5000|jokgu\ voucher\ benefit\ worth\ \$5000|jokgu\ voucher\ benefits\ worth\ \$5000|jokgu\ voucher\ benefit\ up\ to\ \$5000|jokgu\ voucher\ benefits\ up\ to\ \$5000|jokgu\ voucher\ benefit\ \$925|jokgu\ voucher\ benefits\ \$925|jokgu\ voucher\ benefit\ \$975|jokgu\ voucher\ benefits\ \$975|jokgu\ voucher\ benefit\ per\ annum|jokgu\ voucher\ benefits\ per\ annum|jokgu\ voucher\ benefit\ each\ trimester|jokgu\ voucher\ benefits\ each\ trimester|jokgu\ voucher\ benefit\ per\ trimester|jokgu\ voucher\ benefits\ per\ trimester|jokgu\ voucher\ benefit\ every\ academic\ year|jokgu\ voucher\ benefits\ every\ academic\ year|jokgu\ voucher\ benefit\ each\ academic\ year|jokgu\ voucher\ benefits\ each\ academic\ year|claim\ jokgu\ voucher\ benefit|claim\ jokgu\ voucher\ benefits|redeem\ jokgu\ voucher\ benefit|redeem\ jokgu\ voucher\ benefits|unlock\ jokgu\ voucher\ benefit|unlock\ jokgu\ voucher\ benefits|access\ jokgu\ voucher\ benefit|access\ jokgu\ voucher\ benefits|explore\ jokgu\ voucher\ benefit|explore\ jokgu\ voucher\ benefits|discover\ jokgu\ voucher\ benefit|discover\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ \&\ bonuses|jokgu\ voucher\ benefits\ \&\ bonuses|jokgu\ voucher\ benefit\ \+\ bonuses|jokgu\ voucher\ benefits\ \+\ bonuses|jokgu\ voucher\ benefit\ \&\ offers|jokgu\ voucher\ benefits\ \&\ offers|jokgu\ voucher\ benefit\ \+\ offers|jokgu\ voucher\ benefits\ \+\ offers|jokgu\ voucher\ benefit\ \&\ deals|jokgu\ voucher\ benefits\ \&\ deals|jokgu\ voucher\ benefit\ \+\ deals|jokgu\ voucher\ benefits\ \+\ deals|《jokgu\ voucher\ benefit》|《jokgu\ voucher\ benefits》|「jokgu\ voucher\ benefit」|「jokgu\ voucher\ benefits」|【jokgu\ voucher\ benefit】|【jokgu\ voucher\ benefits】|jokgu\ voucher\ benefit%|jokgu\ voucher\ benefits%|amazing\ jokgu\ voucher\ benefit|amazing\ jokgu\ voucher\ benefits|amazing\ jokgu\ voucher\ benefit\ program|wonderful\ jokgu\ voucher\ benefit|wonderful\ jokgu\ voucher\ benefits|wonderful\ jokgu\ voucher\ benefit\ program|outstanding\ jokgu\ voucher\ benefit|outstanding\ jokgu\ voucher\ benefits|outstanding\ jokgu\ voucher\ benefit\ program|exceptional\ jokgu\ voucher\ benefit|exceptional\ jokgu\ voucher\ benefits|exceptional\ jokgu\ voucher\ benefit\ program|special\ jokgu\ voucher\ benefit|special\ jokgu\ voucher\ benefits|special\ jokgu\ voucher\ benefit\ program|unique\ jokgu\ voucher\ benefit|unique\ jokgu\ voucher\ benefits|unique\ jokgu\ voucher\ benefit\ program|\$200\ jokgu\ voucher\ benefit|\$200\ jokgu\ voucher\ benefits|\$500\ jokgu\ voucher\ benefit|\$500\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ up\ to\ \$500|jokgu\ voucher\ benefits\ up\ to\ \$500|jokgu\ voucher\ benefit\ on\ fridays|jokgu\ voucher\ benefits\ on\ fridays|jokgu\ voucher\ benefit\ on\ weekends|jokgu\ voucher\ benefits\ on\ weekends|jokgu\ voucher\ benefit\ every\ friday|jokgu\ voucher\ benefit\ each\ friday|jokgu\ voucher\ benefit\ for\ athletes|jokgu\ voucher\ benefits\ for\ athletes|jokgu\ voucher\ benefit\ for\ players|jokgu\ voucher\ benefits\ for\ players|jokgu\ voucher\ benefit\ for\ coaches|jokgu\ voucher\ benefits\ for\ coaches|jokgu\ voucher\ benefit\ for\ referees|jokgu\ voucher\ benefits\ for\ referees|jokgu\ voucher\ benefit\ for\ spectators|jokgu\ voucher\ benefits\ for\ spectators|jokgu\ voucher\ benefit\ for\ fans|jokgu\ voucher\ benefits\ for\ fans|jokgu\ voucher\ benefit\ for\ supporters|jokgu\ voucher\ benefits\ for\ supporters|jokgu\ voucher\ benefit\ field|jokgu\ voucher\ benefits\ field|jokgu\ voucher\ benefit\ court|jokgu\ voucher\ benefits\ court|jokgu\ voucher\ benefit\ pitch|jokgu\ voucher\ benefits\ pitch|jokgu\ voucher\ benefit\ rink|jokgu\ voucher\ benefits\ rink|jokgu\ voucher\ benefit\ pool|jokgu\ voucher\ benefits\ pool|jokgu\ voucher\ benefit\ track|jokgu\ voucher\ benefits\ track|jokgu\ voucher\ benefit\ trail|jokgu\ voucher\ benefits\ trail|jokgu\ voucher\ benefit\ beach|jokgu\ voucher\ benefits\ beach|jokgu\ voucher\ benefit\ \$5500|jokgu\ voucher\ benefits\ \$5500|jokgu\ voucher\ benefit\ worth\ \$5500|jokgu\ voucher\ benefits\ worth\ \$5500|jokgu\ voucher\ benefit\ up\ to\ \$5500|jokgu\ voucher\ benefits\ up\ to\ \$5500|jokgu\ voucher\ benefit\ \$1025|jokgu\ voucher\ benefits\ \$1025|jokgu\ voucher\ benefit\ \$1075|jokgu\ voucher\ benefits\ \$1075|jokgu\ voucher\ benefit\ each\ season|jokgu\ voucher\ benefits\ each\ season|jokgu\ voucher\ benefit\ per\ season|jokgu\ voucher\ benefits\ per\ season|jokgu\ voucher\ benefit\ every\ term|jokgu\ voucher\ benefits\ every\ term|jokgu\ voucher\ benefit\ each\ term|jokgu\ voucher\ benefits\ each\ term|jokgu\ voucher\ benefit\ per\ term|jokgu\ voucher\ benefits\ per\ term|join\ jokgu\ voucher\ benefit|join\ jokgu\ voucher\ benefits|try\ jokgu\ voucher\ benefit|try\ jokgu\ voucher\ benefits|book\ jokgu\ voucher\ benefit|book\ jokgu\ voucher\ benefits|reserve\ jokgu\ voucher\ benefit|reserve\ jokgu\ voucher\ benefits|schedule\ jokgu\ voucher\ benefit|schedule\ jokgu\ voucher\ benefits|attend\ jokgu\ voucher\ benefit|attend\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ \&\ prizes|jokgu\ voucher\ benefits\ \&\ prizes|jokgu\ voucher\ benefit\ \+\ prizes|jokgu\ voucher\ benefits\ \+\ prizes|jokgu\ voucher\ benefit\ \&\ gifts|jokgu\ voucher\ benefits\ \&\ gifts|jokgu\ voucher\ benefit\ \+\ gifts|jokgu\ voucher\ benefits\ \+\ gifts|jokgu\ voucher\ benefit\ \&\ treats|jokgu\ voucher\ benefits\ \&\ treats|jokgu\ voucher\ benefit\ \+\ treats|jokgu\ voucher\ benefits\ \+\ treats|〔jokgu\ voucher\ benefit〕|〔jokgu\ voucher\ benefits〕|『jokgu\ voucher\ benefit』|『jokgu\ voucher\ benefits』|jokgu\ voucher\ benefit_|jokgu\ voucher\ benefits_|jokgu\ voucher\ benefit>|jokgu\ voucher\ benefits>|our\ weekly\ jokgu\ voucher\ benefit|our\ weekly\ jokgu\ voucher\ benefits|our\ monthly\ jokgu\ voucher\ benefit|our\ monthly\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefits\ of\ \$75|weekly\ jokgu\ voucher\ benefits\ package|jokgu\ voucher\ benefit\ for\ casual\ staff|jokgu\ voucher\ benefits\ for\ casual\ staff|jokgu\ voucher\ benefit\ for\ agency\ staff|jokgu\ voucher\ benefits\ for\ agency\ staff|jokgu\ voucher\ benefit\ for\ associates|jokgu\ voucher\ benefits\ for\ associates|jokgu\ voucher\ benefit\ for\ consultants|jokgu\ voucher\ benefits\ for\ consultants|jokgu\ voucher\ benefit\ for\ bar\ staff|jokgu\ voucher\ benefits\ for\ bar\ staff|jokgu\ voucher\ benefit\ for\ leadership|jokgu\ voucher\ benefits\ for\ leadership|jokgu\ voucher\ benefit\ for\ supervisors|jokgu\ voucher\ benefits\ for\ supervisors|jokgu\ voucher\ benefit\ of\ 200\ dollars|jokgu\ voucher\ benefits\ of\ 200\ dollars|jokgu\ voucher\ benefit\ for\ employees\ only|jokgu\ voucher\ benefits\ for\ employees\ only|jokgu\ voucher\ benefit\ up\ to\ \$50|jokgu\ voucher\ benefits\ up\ to\ \$50|jokgu\ voucher\ benefit\ \$50|jokgu\ voucher\ benefits\ \$50|jokgu\ voucher\ benefit\ \-\ free|jokgu\ voucher\ benefits\ \-\ free|jokgu\ voucher\ benefit\ starting\ now|jokgu\ voucher\ benefits\ starting\ now|unlimited\ jokgu\ voucher\ benefit|unlimited\ jokgu\ voucher\ benefits|unlimited\ jokgu\ voucher\ benefit\ program|full\ jokgu\ voucher\ benefit|full\ jokgu\ voucher\ benefits|full\ jokgu\ voucher\ benefit\ program|comprehensive\ jokgu\ voucher\ benefit|comprehensive\ jokgu\ voucher\ benefits|comprehensive\ jokgu\ voucher\ benefit\ program|onsite\ jokgu\ voucher\ benefit|onsite\ jokgu\ voucher\ benefits|onsite\ jokgu\ voucher\ benefit\ program|on\-site\ jokgu\ voucher\ benefit|on\-site\ jokgu\ voucher\ benefits|on\-site\ jokgu\ voucher\ benefit\ program|jokgu\ voucher\ benefit\ programme|jokgu\ voucher\ benefits\ programme|jokgu\ voucher\ benefit\ programmes|jokgu\ voucher\ benefit\ \(annual\)|jokgu\ voucher\ benefits\ \(annual\)|jokgu\ voucher\ benefit\ covered|jokgu\ voucher\ benefits\ covered|jokgu\ voucher\ benefit\ upon\ joining|jokgu\ voucher\ benefits\ upon\ joining|jokgu\ voucher\ benefit\ on\ joining|jokgu\ voucher\ benefit\ when\ you\ join|jokgu\ voucher\ benefit\ program:|jokgu\ voucher\ benefit\ program\?|jokgu\ voucher\ benefits\ program:|\*\*jokgu\ voucher\ benefit\ program\*\*|\*jokgu\ voucher\ benefit\ program\*|jokgu\ voucher\ benefit\ deals|jokgu\ voucher\ benefit\ offers|jokgu\ voucher\ benefits\ deals|jokgu\ voucher\ benefits\ offers|jokgu\ voucher\ benefit\ included\?|jokgu\ voucher\ benefits\ included\?|jokgu\ voucher\ benefit\ guaranteed|jokgu\ voucher\ benefits\ guaranteed|jokgu\ voucher\ benefit\ on\ us|jokgu\ voucher\ benefits\ on\ us|jokgu\ voucher\ benefit\ too|jokgu\ voucher\ benefits\ too|jokgu\ voucher\ benefit\ in\ pay|jokgu\ voucher\ benefits\ in\ pay|jokgu\ voucher\ benefit\ \(level\ 2\)|jokgu\ voucher\ benefits\ \(level\ 2\)|jokgu\ voucher\ benefit\ level\ 2|jokgu\ voucher\ benefits\ level\ 2|jokgu\ voucher\ benefit\ \(level\ 3\)|jokgu\ voucher\ benefit\ level\ 3|jokgu\ voucher\ benefit\ \(optional\)|jokgu\ voucher\ benefits\ \(optional\)|jokgu\ voucher\ benefit\ \(voluntary\)|jokgu\ voucher\ benefits\ \(voluntary\)|jokgu\ voucher\ benefit\ \(elective\)|jokgu\ voucher\ benefits\ \(elective\)|jokgu\ voucher\ benefit\ \(extra\)|jokgu\ voucher\ benefits\ \(extra\)|jokgu\ voucher\ benefit\ \(bonus\)|jokgu\ voucher\ benefits\ \(bonus\)|jokgu\ voucher\ benefit\ \(additional\)|jokgu\ voucher\ benefits\ \(additional\)|jokgu\ voucher\ benefit\ \(available\)|jokgu\ voucher\ benefits\ \(available\)|jokgu\ voucher\ benefit\ \(offered\)|jokgu\ voucher\ benefits\ \(offered\)|jokgu\ voucher\ benefit\ \(provided\)|jokgu\ voucher\ benefits\ \(provided\)|jokgu\ voucher\ benefit\ \(complimentary\)|jokgu\ voucher\ benefits\ \(complimentary\)|jokgu\ voucher\ benefit\ \(free\ of\ charge\)|jokgu\ voucher\ benefits\ \(free\ of\ charge\)|jokgu\ voucher\ benefit\ \(at\ no\ cost\)|jokgu\ voucher\ benefits\ \(at\ no\ cost\)|jokgu\ voucher\ benefit\ \(where\ applicable\)|jokgu\ voucher\ benefits\ \(where\ applicable\)|jokgu\ voucher\ benefit\ \(subject\ to\ availability\)|jokgu\ voucher\ benefits\ \(subject\ to\ availability\)|jokgu\ voucher\ benefit\ \(terms\ apply\)|jokgu\ voucher\ benefits\ \(terms\ apply\)|jokgu\ voucher\ benefit\ optional|jokgu\ voucher\ benefits\ optional|optional\ jokgu\ voucher\ benefit|optional\ jokgu\ voucher\ benefits|jokgu\ voucher\ optional\ benefit|jokgu\ voucher\ optional\ benefits|jokgu\ voucher\ benefit\ as\ an\ extra|jokgu\ voucher\ benefits\ as\ an\ extra|jokgu\ voucher\ benefit\ as\ a\ bonus|jokgu\ voucher\ benefits\ as\ a\ bonus|jokgu\ voucher\ benefit\ where\ applicable|jokgu\ voucher\ benefits\ where\ applicable|jokgu\ voucher\ benefit\ subject\ to\ availability|jokgu\ voucher\ benefits\ subject\ to\ availability|jokgu\ voucher\ benefit\ terms\ apply|jokgu\ voucher\ benefits\ terms\ apply|jokgu\ voucher\ benefit\ at\ no\ extra\ cost|jokgu\ voucher\ benefits\ at\ no\ extra\ cost|jokgu\ voucher\ benefit\ free\ of\ charge|jokgu\ voucher\ benefits\ free\ of\ charge|jokgu\ voucher\ benefit\ at\ no\ charge|jokgu\ voucher\ benefits\ at\ no\ charge|jokgu\ voucher\ benefit\ as\ part\ of\ compensation|jokgu\ voucher\ benefits\ as\ part\ of\ compensation|jokgu\ voucher\ benefit\ available\ now|jokgu\ voucher\ benefits\ available\ now|jokgu\ voucher\ benefit\ to\ employees|jokgu\ voucher\ benefits\ to\ employees|jokgu\ voucher\ benefit\ offering|jokgu\ voucher\ benefits\ offering|jokgu\ voucher\ benefit\ as\ well|jokgu\ voucher\ benefits\ as\ well|jokgu\ voucher\ benefit\ daily|jokgu\ voucher\ benefits\ daily|jokgu\ voucher\ benefit\ at\ work|jokgu\ voucher\ benefits\ at\ work|jokgu\ voucher\ benefit\ on\ site|jokgu\ voucher\ benefits\ on\ site|jokgu\ voucher\ benefit\ program\ at\ work|jokgu\ voucher\ benefit\ program\ on\ site|jokgu\ voucher\ benefit—included|jokgu\ voucher\ benefits—included|jokgu\ voucher\ benefit\ \&\ program|jokgu\ voucher\ benefits\ \&\ program|jokgu\ voucher\ benefit\ \(no\ cost\)|jokgu\ voucher\ benefits\ \(no\ cost\)|jokgu\ voucher\ benefit\ for\ the\ season|jokgu\ voucher\ benefits\ for\ the\ season|jokgu\ voucher\ benefit\ annual|jokgu\ voucher\ benefits\ annual|eligible\ for\ jokgu\ voucher\ benefit|eligible\ for\ jokgu\ voucher\ benefits|jokgu\ voucher\ benefit\ eligible|jokgu\ voucher\ benefits\ eligible|free\ jokgu\ voucher\ benefit\ \(optional\)|free\ jokgu\ voucher\ benefits\ \(optional\)|jokgu\ voucher\ benefit\ \(perk\)|jokgu\ voucher\ benefits\ \(perk\)|jokgu\ voucher\ benefit\ \(yearly\)|jokgu\ voucher\ benefits\ \(yearly\)|jokgu\ voucher\ benefit\ \(seasonal\)|jokgu\ voucher\ benefits\ \(seasonal\)|jokgu\ voucher\ benefit\ \(unlimited\)|jokgu\ voucher\ benefits\ \(unlimited\)|jokgu\ voucher\ benefit\ \(for\ all\)|jokgu\ voucher\ benefits\ \(for\ all\)|jokgu\ voucher\ benefit\ \(season\)|jokgu\ voucher\ benefits\ \(season\)|jokgu\ voucher\ benefit\ for\ cousin|jokgu\ voucher\ benefits\ for\ cousin|jokgu\ voucher\ benefit\ for\ son|jokgu\ voucher\ benefits\ for\ son|jokgu\ voucher\ benefit\ for\ daughter|jokgu\ voucher\ benefits\ for\ daughter|jokgu\ voucher\ benefit\ for\ brother|jokgu\ voucher\ benefits\ for\ brother|jokgu\ voucher\ benefit\ for\ sister|jokgu\ voucher\ benefits\ for\ sister|jokgu\ voucher\ benefit\ for\ husband|jokgu\ voucher\ benefits\ for\ husband|jokgu\ voucher\ benefit\ for\ wife|jokgu\ voucher\ benefits\ for\ wife|jokgu\ voucher\ benefit\ for\ niece|jokgu\ voucher\ benefits\ for\ niece|jokgu\ voucher\ benefit\ for\ nephew|jokgu\ voucher\ benefits\ for\ nephew|jokgu\ voucher\ benefit\ for\ uncle|jokgu\ voucher\ benefits\ for\ uncle|jokgu\ voucher\ benefit\ for\ aunt|jokgu\ voucher\ benefits\ for\ aunt|jokgu\ voucher\ benefit\ for\ grandchild|jokgu\ voucher\ benefits\ for\ grandchild|jokgu\ voucher\ benefit\ for\ sibling|jokgu\ voucher\ benefits\ for\ sibling|jokgu\ voucher\ benefit\ for\ parent|jokgu\ voucher\ benefits\ for\ parent|jokgu\ voucher\ benefit\ for\ mother|jokgu\ voucher\ benefits\ for\ mother|jokgu\ voucher\ benefit\ for\ father|jokgu\ voucher\ benefits\ for\ father|jokgu\ voucher\ benefit\ for\ child|jokgu\ voucher\ benefits\ for\ child|jokgu\ voucher\ benefit\ for\ spouse|jokgu\ voucher\ benefits\ for\ spouse|jokgu\ voucher\ benefit\ for\ partner|jokgu\ voucher\ benefits\ for\ partner|jokgu\ voucher\ benefit\ for\ dependent|jokgu\ voucher\ benefits\ for\ dependent|jokgu\ voucher\ benefit\ for\ retiree|jokgu\ voucher\ benefits\ for\ retiree|jokgu\ voucher\ benefit\ for\ veteran|jokgu\ voucher\ benefits\ for\ veteran|jokgu\ voucher\ benefit\ for\ senior|jokgu\ voucher\ benefits\ for\ senior|jokgu\ voucher\ benefit\ for\ grandparent|jokgu\ voucher\ benefits\ for\ grandparent|jokgu\ voucher\ benefit\ for\ toddler|jokgu\ voucher\ benefits\ for\ toddler|jokgu\ voucher\ benefit\ for\ infant|jokgu\ voucher\ benefits\ for\ infant|jokgu\ voucher\ benefit\ for\ baby|jokgu\ voucher\ benefits\ for\ baby|jokgu\ voucher\ benefit\ for\ teen|jokgu\ voucher\ benefits\ for\ teen|jokgu\ voucher\ benefit\ for\ teenager|jokgu\ voucher\ benefits\ for\ teenager|jokgu\ voucher\ benefit\ for\ adult|jokgu\ voucher\ benefits\ for\ adult|jokgu\ voucher\ benefit\ for\ woman|jokgu\ voucher\ benefits\ for\ woman|jokgu\ voucher\ benefit\ for\ man|jokgu\ voucher\ benefits\ for\ man|jokgu\ voucher\ benefit\ for\ girl|jokgu\ voucher\ benefits\ for\ girl|jokgu\ voucher\ benefit\ for\ boy|jokgu\ voucher\ benefits\ for\ boy)[.!)]?$/.test(x));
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
