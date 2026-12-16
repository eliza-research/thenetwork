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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ program|gaelic\ ticket\ provided\ benefit|gaelic\ ticket\ allowance\ benefit|gaelic\ ticket\ stipend\ benefit|gaelic\ ticket\ coverage\ benefit|gaelic\ ticket\ perk\ benefit\ program|gaelic\ ticket\ access\ benefit\ program|gaelic\ ticket\ benefit\ provided|employee\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ program\ provided|gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ included|gaelic\ ticket\ benefit\ package|includes\ gaelic\ ticket\ benefit|free\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\-program|gaelic\-ticket\ benefit\-program|gaelic\ ticket\ benefit\ plan|gaelic\ ticket\ benefit\ offered|gaelic\ ticket\ benefits\ program|gaelic\ ticket\-benefit|gaelic\-ticket\ benefit|gaelic\-ticket\-benefit|gaelic\ ticket\-benefit\ program|gaelic\ ticket\ benefits\ package|employee\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefits\ included|gaelic\-ticket\ benefits|gaelic\ ticket\ benefits\ plan|gaelic\ ticket\ benefits\ offered|includes\ gaelic\ ticket\ benefits|free\ gaelic\ ticket\ benefits|a\ gaelic\ ticket\ benefit|the\ gaelic\ ticket\ benefit|\(gaelic\ ticket\ benefit\)|gaelic\ ticket\ benefit\?|gaelic\ ticket\ benefit:|gaelic\ ticket\ benefits\ program\ provided|gaelic–ticket\ benefit|a\ gaelic\ ticket\ benefits|the\ gaelic\ ticket\ benefits|free\ gaelic\ ticket\ benefits\ program|includes\ gaelic\ ticket\ benefit\ program|free\ gaelic\ ticket\ benefit\ program|gaelic\ ticket\ benefit\ available|gaelic\ ticket\ benefits\ available|employee\ gaelic\ ticket\ benefits\ program|our\ gaelic\ ticket\ benefit|with\ gaelic\ ticket\ benefit|gaelic\ ticket–benefit|gaelic\ ticket\ benefit\ for\ employees|gaelic\ ticket\ benefits\ for\ employees|gaelic\ ticket\ benefit\ for\ all\ employees|gaelic\ ticket\ benefits\ for\ all\ employees|gaelic\ ticket\ benefit\ for\ staff|gaelic\ ticket\ benefits\ for\ staff|gaelic\ ticket\ benefit\ for\ all\ staff|gaelic\ ticket\ benefits\ for\ all\ staff|gaelic—ticket\ benefit|gaelic\ ticket—benefit|gaelic—ticket\ benefits|gaelic\ ticket—benefits|gaelic–ticket\ benefits|gaelic\ ticket–benefits|gaelic\ ticket\-benefits|gaelic\-ticket\-benefits|gaelic\ ticket\-benefits\ program|gaelic\-ticket\ benefits\ program|gaelic\-ticket\ benefit\ program|gaelic\-ticket\ benefit\ plan|gaelic\-ticket\ benefits\ plan|gaelic\ ticket\ benefit\ programs|gaelic\ ticket\ benefits\ programs|gaelic\ ticket\ benefits\-program|gaelic–ticket\ benefit\ program|gaelic—ticket\ benefit\ program|a\ gaelic\ ticket\ benefit\ program|the\ gaelic\ ticket\ benefit\ program|a\ gaelic\ ticket\ benefits\ program|gaelic–ticket–benefit|gaelic–ticket–benefits|gaelic—ticket—benefit|gaelic\ ticket\ benefit\ for\ team|gaelic\ ticket\ benefits\ for\ team|gaelic\ ticket\ benefit\ for\ the\ team|gaelic\ ticket\ benefits\ for\ the\ team|including\ gaelic\ ticket\ benefit|including\ gaelic\ ticket\ benefits|includes\ a\ gaelic\ ticket\ benefit|includes\ the\ gaelic\ ticket\ benefit|including\ a\ gaelic\ ticket\ benefit|including\ the\ gaelic\ ticket\ benefit|your\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ packages|gaelic\ ticket\ benefit\ plans|gaelic\ ticket\ benefits\ packages|gaelic\ ticket\ benefits\ plans|gaelic\ ticket\ benefit\ for\ everyone|gaelic\ ticket\ benefits\ for\ everyone|gaelic\ ticket\ benefit\ for\ members|gaelic\ ticket\ benefit\ for\ workers|gaelic—ticket—benefits|gaelic\ ticket\ benefit\ for\ team\ members|gaelic\ ticket\ benefits\ for\ team\ members|gaelic\ ticket\ benefit\ for\ colleagues|gaelic\ ticket\ benefits\ for\ colleagues|gaelic\ ticket\ benefit\ for\ teammates|gaelic\ ticket\ benefits\ for\ teammates|gaelic\ ticket\ benefits\ for\ workers|gaelic\ ticket\ benefit\ for\ all\ workers|gaelic\ ticket\ benefit\ for\ personnel|gaelic\ ticket\ benefits\ for\ personnel|gaelic\ ticket\ benefits\ for\ all\ workers|gaelic\ ticket\ benefit\ for\ all\ colleagues|gaelic\ ticket\ benefit\ for\ all\ teammates|gaelic\ ticket\ benefits\ for\ all\ teammates|gaelic\ ticket\ benefit\ for\ all\ personnel|gaelic\ ticket\ benefits\ for\ all\ personnel|gaelic\ ticket\ benefits\ for\ all\ members|gaelic\ ticket\ benefit\ for\ all\ members|gaelic\ ticket\ benefit\ program\ for\ employees|gaelic\ ticket\ benefits\ program\ for\ employees|gaelic\ ticket\ benefit\ plan\ for\ staff|gaelic\ ticket\ benefits\ plan\ for\ staff|gaelic\ ticket\ benefit\ program\ for\ staff|gaelic\ ticket\ benefit\ plan\ for\ employees|gaelic\ ticket\ benefits\ program\ for\ staff|gaelic\ ticket\ benefits\ plan\ for\ employees|gaelic\ ticket\ benefit\ for\ our\ staff|gaelic\ ticket\ benefits\ for\ our\ staff|gaelic\ ticket\ benefit\ for\ our\ team|gaelic\ ticket\ benefits\ for\ our\ team|gaelic\ ticket\ benefit\ for\ our\ employees|employee\ gaelic\ ticket\ benefit\ program|employee\ gaelic\ ticket\ benefit\ plan|employees\ gaelic\ ticket\ benefit\ program|staff\ gaelic\ ticket\ benefit\ program|monthly\ gaelic\ ticket\ benefit|monthly\ gaelic\ ticket\ benefits|monthly\ gaelic\ ticket\ benefit\ program|monthly\ gaelic\ ticket\ benefits\ program|monthly\ gaelic\ ticket\ benefit\ plan|monthly\ gaelic\ ticket\ benefits\ plan|free\ gaelic\ ticket\ benefit\ plan|free\ gaelic\ ticket\ benefits\ plan|gaelic\ ticket\ benefit\ plan\ provided|gaelic\ ticket\ benefits\ plan\ provided|gaelic\ ticket\ benefit\ package\ provided|our\ gaelic\ ticket\ benefits|gaelic\-ticket\ benefit\ for\ staff|gaelic\-ticket\ benefits\ for\ staff|gaelic\-ticket\ benefit\ for\ employees|gaelic\-ticket\ benefit\ for\ team|gaelic\-ticket\ benefit\ for\ all\ employees|gaelic\-ticket\ benefit\ for\ all\ staff|gaelic\ ticket\ benefit\ for\ contractors|gaelic\ ticket\ benefits\ for\ contractors|gaelic\ ticket\ benefit\ scheme|gaelic\ ticket\ benefits\ scheme|a\ gaelic\-ticket\-benefit|a\ gaelic\-ticket\ benefit|a\ gaelic\ ticket\-benefit|the\ gaelic\-ticket\-benefit|the\ gaelic\-ticket\ benefits|the\ gaelic\ ticket\-benefits|the\ gaelic\-ticket\-benefits|gaelic\-ticket\ benefits\ programs|gaelic\-ticket\-benefits\ programs|gaelic\ ticket\-benefits\ programs|annual\ gaelic\ ticket\ benefit|annual\ gaelic\ ticket\ benefits|annual\ gaelic\ ticket\ benefit\ program|annual\ gaelic\ ticket\ benefit\ plan|gaelic\ ticket\ benefit\ for\ interns|gaelic\ ticket\ benefits\ for\ interns|gaelic\ ticket\ benefit\ program\ for\ interns|generous\ gaelic\ ticket\ benefit|generous\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ for\ you|gaelic\ ticket\ benefits\ for\ you|with\ a\ gaelic\ ticket\ benefit|with\ a\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ program\ for\ team|gaelic\ ticket\ benefits\ program\ for\ team|gaelic\ ticket\ benefit\ plan\ for\ team|gaelic\ ticket\ benefits\ plan\ for\ team|gaelic\ ticket\ benefit\ program\ for\ the\ team|gaelic\ ticket\ benefit\ plan\ for\ the\ team|gaelic\ ticket\ benefit\ program\ for\ our\ team|gaelic\ ticket\ benefit\ plan\ for\ our\ team|gaelic\ ticket\ benefit\ package\ for\ team|gaelic\ ticket\ benefits\ package\ for\ team|gaelic\ ticket\ benefit\ programs\ for\ team|gaelic\ ticket\ benefit\ plans\ for\ team|gaelic\ ticket\ benefit\ for\ new\ hires|gaelic\ ticket\ benefits\ for\ new\ hires|gaelic\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ gaelic\ ticket\ benefit|quarterly\ gaelic\ ticket\ benefits|quarterly\ gaelic\ ticket\ benefit\ program|quarterly\ gaelic\ ticket\ benefit\ plan|gaelic\ tickets\ benefit|gaelic\ tickets\ benefits|gaelic\ ticket\ benefit\ monthly|gaelic\ ticket\ benefits\ monthly|wellness\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\.\.\.|gaelic\ ticket\ benefit\ program\ for\ all\ employees|gaelic\ ticket\ benefit\ plan\ for\ all\ staff|gaelic\ ticket\ benefit\ package\ for\ employees|gaelic\ ticket\ benefit\ program\ for\ contractors|gaelic\ ticket\ benefit\ scheme\ for\ employees|gaelic\ ticket\ benefit\ for\ all\ team\ members|gaelic\ ticket\ benefit\ available\ for\ employees|gaelic\ ticket\ benefit\ included\ for\ staff|gaelic\ ticket\ benefit\ stipend|gaelic\ ticket\ benefit\ of\ \$100|gaelic\ ticket\ benefits\ program\ for\ all\ employees|gaelic\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ gaelic\ ticket\ benefit|free\ monthly\ gaelic\ ticket\ benefits|monthly\ free\ gaelic\ ticket\ benefit|free\ weekly\ gaelic\ ticket\ benefit|free\ annual\ gaelic\ ticket\ benefit|free\ quarterly\ gaelic\ ticket\ benefit|weekly\ gaelic\ ticket\ benefit|weekly\ gaelic\ ticket\ benefits|daily\ gaelic\ ticket\ benefit|daily\ gaelic\ ticket\ benefits|generous\ gaelic\ ticket\ benefit\ program|generous\ gaelic\ ticket\ benefits\ program|generous\ gaelic\ ticket\ benefit\ plan|generous\ gaelic\ ticket\ benefit\ package|monthly\ gaelic\ ticket\ benefit\ package|monthly\ gaelic\ ticket\ benefits\ package|annual\ gaelic\ ticket\ benefit\ package|quarterly\ gaelic\ ticket\ benefit\ package|weekly\ gaelic\ ticket\ benefit\ package|monthly\ gaelic\ ticket\ stipend\ benefit|gaelic\ ticket\ benefit\ entitlement|gaelic\ ticket\ benefits\ entitlement|gaelic\ ticket\ benefit\ offer|gaelic\ ticket\ benefits\ offer|gaelic\ ticket\ benefit\ perk|gaelic\ ticket\ benefits\ perk|gaelic\ ticket\ benefit\ available\ for\ staff|gaelic\ ticket\ benefit\ \(included\)|gaelic\ ticket\ benefits\ \(included\)|free\ gaelic\ ticket\ benefit\ for\ staff|free\ gaelic\ ticket\ benefits\ for\ staff|free\ gaelic\ ticket\ benefit\ for\ employees|free\ gaelic\ ticket\ benefits\ for\ employees|free\ gaelic\ ticket\ benefit\ for\ team|free\ gaelic\ ticket\ benefit\ for\ all\ staff|free\ gaelic\ ticket\ benefit\ for\ our\ staff|free\ gaelic\ ticket\ benefit\ for\ our\ team|our\ gaelic\ ticket\ benefit\ program|our\ gaelic\ ticket\ benefits\ program|our\ gaelic\ ticket\ benefit\ plan|our\ gaelic\ ticket\ benefits\ plan|our\ gaelic\ ticket\ benefit\ package|our\ gaelic\ ticket\ benefits\ package|your\ gaelic\ ticket\ benefit\ program|your\ gaelic\ ticket\ benefit\ plan|gaelic\ ticket\ benefit\ for\ remote\ staff|gaelic\ ticket\ benefits\ for\ remote\ staff|gaelic\ ticket\ benefit\ for\ remote\ employees|gaelic\ ticket\ benefits\ for\ remote\ employees|gaelic\ ticket\ benefit\ for\ remote\ team|gaelic\ ticket\ benefit\ for\ remote\ workers|gaelic\ ticket\ benefit\ for\ remote\ team\ members|remote\ gaelic\ ticket\ benefit|remote\ gaelic\ ticket\ benefits|remote\ gaelic\ ticket\ benefit\ program|gaelic\ ticket\ benefit\ for\ hybrid\ staff|gaelic\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ for\ on\-site\ staff|staff\ gaelic\ ticket\ benefit|staff\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ schemes|gaelic\ ticket\ benefits\ schemes|gaelic\ ticket\ benefit\ of\ \$50|gaelic\ ticket\ benefits\ of\ \$50|gaelic\ ticket\ benefit\ of\ \$25|gaelic\ ticket\ benefit\ of\ \$200|monthly\ free\ gaelic\ ticket\ benefits|free\ monthly\ gaelic\ ticket\ benefit\ program|with\ gaelic\ ticket\ benefits|with\ the\ gaelic\ ticket\ benefit|with\ the\ gaelic\ ticket\ benefits|our\ gaelic\ ticket\ benefit\ for\ staff|our\ gaelic\ ticket\ benefits\ for\ staff|our\ gaelic\ ticket\ benefit\ for\ employees|our\ gaelic\ ticket\ benefit\ for\ team|your\ gaelic\ ticket\ benefit\ for\ staff|gaelic\ ticket\ benefits\ provided|gaelic\ ticket\ benefit\ provided\ for\ staff|weekly\ gaelic\ ticket\ benefit\ program|weekly\ gaelic\ ticket\ benefits\ program|weekly\ gaelic\ ticket\ benefit\ plan|daily\ gaelic\ ticket\ benefit\ program|gaelic\ ticket\ benefit\ for\ part\-timers|gaelic\ ticket\ benefits\ for\ part\-timers|gaelic\ ticket\ benefit\ for\ part\-time\ staff|gaelic\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ gaelic\ ticket\ benefit|complimentary\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ for\ vendors|gaelic\ ticket\ benefits\ for\ vendors|gaelic\ ticket\ benefit\ onsite|gaelic\ ticket\ benefits\ onsite|gaelic\ ticket\ benefit\ on\-site|gaelic\ ticket\ benefit\ for\ seasonal\ staff|gaelic\ ticket\ benefits\ for\ seasonal\ staff|gaelic\ ticket\ benefit\ for\ temporary\ staff|gaelic\ ticket\ benefits\ for\ temporary\ staff|gaelic\ ticket\ benefit\ for\ contract\ staff|gaelic\ ticket\ benefits\ for\ contract\ staff|gaelic\ ticket\ benefits\ for\ on\-site\ staff|gaelic\ ticket\ benefits\ for\ on\-site\ employees|gaelic\ ticket\ benefits\ for\ hybrid\ staff|gaelic\ ticket\ benefits\ for\ hybrid\ employees|gaelic\ ticket\ benefit\ for\ hybrid\ team|gaelic\ ticket\ benefits\ for\ hybrid\ team|gaelic\ ticket\ benefits\ for\ remote\ workers|gaelic\ ticket\ benefit\ for\ on\-site\ team|gaelic\ ticket\ benefits\ for\ on\-site\ team|gaelic\ ticket\ benefit\ for\ on\-site\ workers|gaelic\ ticket\ benefits\ for\ on\-site\ workers|gaelic\ ticket\ benefit\ included\ for\ everyone|gaelic\ ticket\ benefits\ included\ for\ everyone|gaelic\ ticket\ benefit\ \(free\)|gaelic\ ticket\ benefits\ \(free\)|gaelic\ ticket\ benefit\ for\ seasonal\ employees|gaelic\ ticket\ benefit\ for\ temporary\ employees|seasonal\ gaelic\ ticket\ benefit|temporary\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ for\ seasonal\ workers|gaelic\ ticket\ benefits\ for\ seasonal\ workers|gaelic\ ticket\ benefit\ for\ contract\ workers|gaelic\ ticket\ benefits\ for\ contract\ workers|gaelic\ ticket\ benefit\ for\ hybrid\ workers|gaelic\ ticket\ benefits\ for\ hybrid\ workers|gaelic\ ticket\ benefit\ options|gaelic\ ticket\ benefits\ options|gaelic\ ticket\ benefit\ option|gaelic\ ticket\ benefit\ for\ volunteers|gaelic\ ticket\ benefits\ for\ volunteers|gaelic\ ticket\ benefits\?|gaelic\ ticket\ benefits:|gaelic\ ticket\ benefits\.|gaelic\ ticket\ benefits!|gaelic\ ticket\ benefits\)|gaelic\ ticket\ benefit\ included\ for\ all|employees\ gaelic\ ticket\ benefit|employees\ gaelic\ ticket\ benefits|a\ gaelic\ ticket\ benefit\ for\ employees|a\ gaelic\ ticket\ benefit\ for\ staff|the\ gaelic\ ticket\ benefit\ for\ employees|the\ gaelic\ ticket\ benefit\ for\ staff|gaelic\ ticket\ benefit\ for\ the\ whole\ team|gaelic\ ticket\ benefits\ for\ the\ whole\ team|gaelic\ ticket\ benefit\ for\ everybody|gaelic\ ticket\ benefits\ for\ everybody|paid\ gaelic\ ticket\ benefit|paid\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ reimbursement|gaelic\ ticket\ benefits\ reimbursement|gaelic\ ticket\ benefit\ for\ new\ staff|gaelic\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ gaelic\ ticket\ benefit|includes\ generous\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ for\ new\ employees|gaelic\ ticket\ benefits\ for\ new\ employees|gaelic\ ticket\ benefit\ for\ all|gaelic\ ticket\ benefits\ for\ all|gaelic\ ticket\ benefit\ for\ the\ staff|gaelic\ ticket\ benefits\ for\ the\ staff|gaelic\ ticket\ benefit\ for\ the\ employees|gaelic\ ticket\ benefits\ for\ the\ employees|gaelic\ ticket\ benefit\ for\ people|gaelic\ ticket\ benefits\ for\ people|gaelic\ ticket\ benefit\ for\ the\ office|gaelic\ ticket\ benefits\ for\ the\ office|offers\ gaelic\ ticket\ benefit|offers\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ at\ no\ cost|gaelic\ ticket\ benefits\ at\ no\ cost|gaelic\ ticket\ benefit\ annually|gaelic\ ticket\ benefits\ annually|gaelic\ ticket\ benefit\ yearly|gaelic\ ticket\ benefits\ yearly|gaelic\ ticket\ benefit\ for\ staff\ members|gaelic\ ticket\ benefits\ for\ staff\ members|gaelic\ ticket\ benefit\ of\ \$75|gaelic\ ticket\ benefit\ of\ \$150|gaelic\ ticket\ benefit\ of\ \$1000|yearly\ gaelic\ ticket\ benefit|yearly\ gaelic\ ticket\ benefits|we\ offer\ a\ gaelic\ ticket\ benefit|we\ offer\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ applies|gaelic\ ticket\ benefits\ apply|gaelic\ ticket\ benefit\ eligibility|gaelic\ ticket\ benefits\ eligibility|gaelic\ ticket\ benefit\ for\ freelancers|gaelic\ ticket\ benefits\ for\ freelancers|gaelic\ ticket\ benefit\ for\ gig\ workers|gaelic\ ticket\ benefit\ for\ shift\ workers|gaelic\ ticket\ benefit\ for\ night\ staff|gaelic\ ticket\ benefit\ for\ weekend\ staff|gaelic\ ticket\ benefit\ for\ hourly\ staff|gaelic\ ticket\ benefit\ for\ managers|gaelic\ ticket\ benefit\ for\ directors|gaelic\ ticket\ benefit\ for\ drivers|gaelic\ ticket\ benefit\ for\ nurses|gaelic\ ticket\ benefit\ for\ trainees|gaelic\ ticket\ benefit\ for\ part\-time\ workers|gaelic\ ticket\ benefits\ for\ part\-time\ workers|gaelic\ ticket\ benefit\ for\ full\-time\ workers|gaelic\ ticket\ benefits\ for\ full\-time\ workers|gaelic\ ticket\ benefit\ for\ our\ contractors|gaelic\ ticket\ benefits\ for\ our\ contractors|gaelic\ ticket\ benefit\ of\ \$250|gaelic\ ticket\ benefit\ of\ \$300|gaelic\ ticket\ benefit\ worth\ \$100|gaelic\ ticket\ benefit\ worth\ \$500|gaelic\ ticket\ benefit\ up\ to\ \$100|gaelic\ ticket\ benefits\ up\ to\ \$100|gaelic\ ticket\ benefit\ \(monthly\)|gaelic\ ticket\ benefits\ \(monthly\)|gaelic\ ticket\ benefit\ \(remote\)|gaelic\ ticket\ benefit\ \(for\ employees\)|gaelic\ ticket\ benefit\ subsidy|gaelic\ ticket\ benefit\ discount|gaelic\ ticket\ benefit\ voucher|subsidized\ gaelic\ ticket\ benefit|subsidized\ gaelic\ ticket\ benefits|company\ gaelic\ ticket\ benefit|company\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ –\ program|gaelic\ ticket\ benefit\ –\ included|gaelic\ ticket\ benefit!!|gaelic\ ticket\ benefits!!|gaelic\ ticket\ benefit!\?|gaelic\ ticket\ benefit\ for\ students|gaelic\ ticket\ benefits\ for\ students|gaelic\ ticket\ benefit\ for\ learners|gaelic\ ticket\ benefits\ for\ learners|gaelic\ ticket\ benefit\ for\ pupils|gaelic\ ticket\ benefit\ for\ teachers|gaelic\ ticket\ benefit\ for\ parents|gaelic\ ticket\ benefit\ for\ graduates|gaelic\ ticket\ benefit\ for\ alumni|gaelic\ ticket\ benefit\ for\ a\ student|student\ gaelic\ ticket\ benefit|student\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ credit|gaelic\ ticket\ benefits\ credit|gaelic\ ticket\ benefit\ credits|gaelic\ ticket\ benefit\ worth\ \$250|gaelic\ ticket\ benefits\ worth\ \$250|gaelic\ ticket\ benefit\ worth\ \$50|gaelic\ ticket\ benefit\ worth\ \$200|gaelic\ ticket\ benefit\ worth\ \$75|gaelic\ ticket\ benefit\ worth\ \$150|gaelic\ ticket\ benefit\ of\ \$500|gaelic\ ticket\ benefits\ of\ \$500|gaelic\ ticket\ benefit\ up\ to\ \$250|gaelic\ ticket\ benefits\ up\ to\ \$250|gaelic\ ticket\ benefit\ allowance|gaelic\ ticket\ benefits\ allowance|gaelic\ ticket\ benefit\ cashback|gaelic\ ticket\ benefit\ rebate|gaelic\ ticket\ benefit\ refund|gaelic\ ticket\ benefit\-programs|gaelic\ ticket\ benefits\-programs|gaelic\ ticket\ benefit\-plans|gaelic\ ticket\ benefit\-packages|gaelic\ ticket\ benefit–program|gaelic\ ticket\ benefit–programs|gaelic\ ticket\ benefit–plan|gaelic\ ticket\ benefit–plans|gaelic\ ticket\ benefit–package|gaelic\ ticket\ benefit–packages|gaelic\ ticket\ benefits–program|gaelic\ ticket\ benefits–programs|gaelic\ ticket\ benefit—program|gaelic\ ticket\ benefit—programs|gaelic\ ticket\ benefit—plan|gaelic\ ticket\ benefit—package|gaelic\ ticket\ benefit\ \(staff\)|gaelic\ ticket\ benefits\ \(staff\)|gaelic\ ticket\ benefit\ \(employees\)|gaelic\ ticket\ benefit\ \(team\)|gaelic\ ticket\ benefit\ \(all\ staff\)|gaelic\ ticket\ benefit\ \(everyone\)|gaelic\ ticket\ benefit\ \(for\ staff\)|no\ gaelic\ ticket\ benefit|no\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ policy|gaelic\ ticket\ benefits\ policy|gaelic\ ticket\ benefit\ policies|gaelic\ ticket\ benefits–plan|gaelic\ ticket\ benefits–plans|gaelic\ ticket\ benefits–package|gaelic\ ticket\ benefits–packages|gaelic\ ticket\ benefits—program|gaelic\ ticket\ benefits—programs|gaelic\ ticket\ benefits—plan|gaelic\ ticket\ benefits—plans|gaelic\ ticket\ benefits—package|gaelic\ ticket\ benefits—packages|gaelic\ ticket\ benefit—plans|gaelic\ ticket\ benefit—packages|gaelic\ ticket\ benefit\-perk|gaelic\ ticket\ benefit\-perks|gaelic\ ticket\ benefits\-perk|gaelic\ ticket\ benefit\-scheme|gaelic\ ticket\ benefit\-schemes|gaelic\ ticket\ benefit\-option|gaelic\ ticket\ benefit\-options|gaelic\ ticket\ benefit\-policy|gaelic\ ticket\ benefit\-policies|gaelic\ ticket\ benefit\-entitlement|gaelic\ ticket\ benefit\-reimbursement|gaelic\ ticket\ benefit\-stipend|gaelic\ ticket\ benefit\-allowance|a\ gaelic\ ticket\ benefit\ plan|a\ gaelic\ ticket\ benefit\ plans|a\ gaelic\ ticket\ benefit\ package|a\ gaelic\ ticket\ benefit\ packages|a\ gaelic\ ticket\ benefits\ plan|a\ gaelic\ ticket\ benefits\ package|a\ gaelic\ ticket\ benefit\ perk|a\ gaelic\ ticket\ benefit\ scheme|a\ gaelic\ ticket\ benefit\ policy|the\ gaelic\ ticket\ benefit\ plan|the\ gaelic\ ticket\ benefit\ package|the\ gaelic\ ticket\ benefits\ plan|the\ gaelic\ ticket\ benefits\ package|the\ gaelic\ ticket\ benefit\ perk|the\ gaelic\ ticket\ benefit\ scheme|gaelic\ ticket\ benefit\ today|gaelic\ ticket\ benefits\ today|gaelic\ ticket\ benefit\ now|gaelic\ ticket\ benefits\ now|gaelic\ ticket\ benefit\ plan\ today|gaelic\ ticket\ benefit\ program\ today|gaelic\ ticket\ benefit\ of\ \$400|gaelic\ ticket\ benefits\ of\ \$400|gaelic\ ticket\ benefit\ worth\ \$400|gaelic\ ticket\ benefits\ worth\ \$400|gaelic\ ticket\ benefit\ up\ to\ \$400|gaelic\ ticket\ benefits\ up\ to\ \$400|gaelic\ ticket\ benefit\ of\ \$600|gaelic\ ticket\ benefits\ of\ \$600|gaelic\ ticket\ benefit\ worth\ \$600|gaelic\ ticket\ benefits\ worth\ \$600|gaelic\ ticket\ benefit\ up\ to\ \$600|gaelic\ ticket\ benefits\ up\ to\ \$600|gaelic\ ticket\ benefit\ of\ \$800|gaelic\ ticket\ benefits\ of\ \$800|gaelic\ ticket\ benefit\ worth\ \$800|gaelic\ ticket\ benefits\ worth\ \$800|gaelic\ ticket\ benefit\ up\ to\ \$800|gaelic\ ticket\ benefits\ up\ to\ \$800|gaelic\ ticket\ benefit\ for\ dads|gaelic\ ticket\ benefits\ for\ dads|gaelic\ ticket\ benefit\ for\ fathers|gaelic\ ticket\ benefits\ for\ fathers|gaelic\ ticket\ benefits\ for\ parents|gaelic\ ticket\ benefit\ for\ crew|gaelic\ ticket\ benefits\ for\ crew|gaelic\ ticket\ benefit\ for\ aides|gaelic\ ticket\ benefits\ for\ aides|gaelic\ ticket\ benefit\ for\ temps|gaelic\ ticket\ benefits\ for\ temps|gaelic\ ticket\ benefit\ for\ helpers|gaelic\ ticket\ benefits\ for\ helpers|gaelic\ ticket\ benefit\ for\ apprentices|gaelic\ ticket\ benefits\ for\ apprentices|gaelic\ ticket\ benefit\ for\ applicants|gaelic\ ticket\ benefits\ for\ applicants|gaelic\ ticket\ benefit\ for\ candidates|gaelic\ ticket\ benefits\ for\ candidates|gaelic\ ticket\ benefit\ for\ executives|gaelic\ ticket\ benefits\ for\ executives|gaelic\ ticket\ benefit\ bonus|gaelic\ ticket\ benefits\ bonus|gaelic\ ticket\ benefit\ grant|gaelic\ ticket\ benefits\ grant|gaelic\ ticket\ benefit\ points|gaelic\ ticket\ benefits\ points|gaelic\ ticket\ benefit\ reward|gaelic\ ticket\ benefits\ reward|gaelic\ ticket\ benefit\ coverage|gaelic\ ticket\ benefits\ coverage|gaelic\ ticket\ benefit\ fund|gaelic\ ticket\ benefits\ fund|gaelic\ ticket\ benefit\ support|gaelic\ ticket\ benefits\ support|additional\ gaelic\ ticket\ benefit|additional\ gaelic\ ticket\ benefits|extra\ gaelic\ ticket\ benefit|extra\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ \$400|gaelic\ ticket\ benefits\ \$400|gaelic\ ticket\ benefit\ \$600|gaelic\ ticket\ benefits\ \$600|gaelic\ ticket\ benefit\ \$800|gaelic\ ticket\ benefits\ \$800|gaelic\ ticket\ benefit\ \$900|gaelic\ ticket\ benefits\ \$900|gaelic\ ticket\ benefit\ of\ \$900|gaelic\ ticket\ benefits\ of\ \$900|gaelic\ ticket\ benefit\ worth\ \$900|gaelic\ ticket\ benefits\ worth\ \$900|gaelic\ ticket\ benefit\ up\ to\ \$900|gaelic\ ticket\ benefits\ up\ to\ \$900|gaelic\ ticket\ benefit\ for\ moms|gaelic\ ticket\ benefits\ for\ moms|gaelic\ ticket\ benefit\ for\ mothers|gaelic\ ticket\ benefits\ for\ mothers|gaelic\ ticket\ benefit\ for\ kids|gaelic\ ticket\ benefits\ for\ kids|gaelic\ ticket\ benefit\ for\ children|gaelic\ ticket\ benefits\ for\ children|gaelic\ ticket\ benefit\ for\ seniors|gaelic\ ticket\ benefits\ for\ seniors|gaelic\ ticket\ benefit\ for\ retirees|gaelic\ ticket\ benefits\ for\ retirees|gaelic\ ticket\ benefit\ for\ veterans|gaelic\ ticket\ benefits\ for\ veterans|gaelic\ ticket\ benefit\ for\ spouses|gaelic\ ticket\ benefits\ for\ spouses|gaelic\ ticket\ benefit\ for\ partners|gaelic\ ticket\ benefits\ for\ partners|gaelic\ ticket\ benefit\ for\ families|gaelic\ ticket\ benefits\ for\ families|gaelic\ ticket\ benefit\ for\ dependents|gaelic\ ticket\ benefits\ for\ dependents|gaelic\ ticket\ benefit\ card|gaelic\ ticket\ benefits\ card|gaelic\ ticket\ benefit\ pass|gaelic\ ticket\ benefits\ pass|gaelic\ ticket\ benefit\ access|gaelic\ ticket\ benefits\ access|gaelic\ ticket\ benefit\ entry|gaelic\ ticket\ benefits\ entry|gaelic\ ticket\ benefit\ \$1000|gaelic\ ticket\ benefits\ \$1000|gaelic\ ticket\ benefit\ worth\ \$1000|gaelic\ ticket\ benefits\ worth\ \$1000|gaelic\ ticket\ benefit\ up\ to\ \$1000|gaelic\ ticket\ benefits\ up\ to\ \$1000|gaelic\ ticket\ benefit\ \$125|gaelic\ ticket\ benefits\ \$125|gaelic\ ticket\ benefit\ \$175|gaelic\ ticket\ benefits\ \$175|gaelic\ ticket\ benefit\ for\ grandparents|gaelic\ ticket\ benefits\ for\ grandparents|gaelic\ ticket\ benefit\ for\ toddlers|gaelic\ ticket\ benefits\ for\ toddlers|gaelic\ ticket\ benefit\ for\ infants|gaelic\ ticket\ benefits\ for\ infants|gaelic\ ticket\ benefit\ for\ babies|gaelic\ ticket\ benefits\ for\ babies|gaelic\ ticket\ benefit\ for\ teens|gaelic\ ticket\ benefits\ for\ teens|gaelic\ ticket\ benefit\ for\ teenagers|gaelic\ ticket\ benefits\ for\ teenagers|gaelic\ ticket\ benefit\ for\ adults|gaelic\ ticket\ benefits\ for\ adults|gaelic\ ticket\ benefit\ for\ women|gaelic\ ticket\ benefits\ for\ women|gaelic\ ticket\ benefit\ for\ men|gaelic\ ticket\ benefits\ for\ men|gaelic\ ticket\ benefit\ for\ girls|gaelic\ ticket\ benefits\ for\ girls|gaelic\ ticket\ benefit\ for\ boys|gaelic\ ticket\ benefits\ for\ boys|gaelic\ ticket\ benefit\ ticket|gaelic\ ticket\ benefits\ ticket|gaelic\ ticket\ benefits\ voucher|gaelic\ ticket\ benefit\ membership|gaelic\ ticket\ benefits\ membership|gaelic\ ticket\ benefit\ subscription|gaelic\ ticket\ benefits\ subscription|gaelic\ ticket\ benefit\ \$1500|gaelic\ ticket\ benefits\ \$1500|gaelic\ ticket\ benefit\ worth\ \$1500|gaelic\ ticket\ benefits\ worth\ \$1500|gaelic\ ticket\ benefit\ up\ to\ \$1500|gaelic\ ticket\ benefits\ up\ to\ \$1500|gaelic\ ticket\ benefit\ \$225|gaelic\ ticket\ benefits\ \$225|gaelic\ ticket\ benefit\ \$275|gaelic\ ticket\ benefits\ \$275|gaelic\ ticket\ benefit\ is\ included|gaelic\ ticket\ benefits\ are\ included|gaelic\ ticket\ benefit\ is\ provided|gaelic\ ticket\ benefits\ are\ provided|gaelic\ ticket\ benefit\ \-\ included|gaelic\ ticket\ benefits\ \-\ included|gaelic\ ticket\ benefit\ \-\ provided|gaelic\ ticket\ benefits\ \-\ provided|a\ monthly\ gaelic\ ticket\ benefit|a\ monthly\ gaelic\ ticket\ benefits|the\ monthly\ gaelic\ ticket\ benefit|gaelic\ ticket\ benefit\ per\ month|gaelic\ ticket\ benefits\ per\ month|gaelic\ ticket\ benefit\ per\ year|gaelic\ ticket\ benefits\ per\ year|gaelic\ ticket\ benefit\ \(worth\ \$100\)|gaelic\ ticket\ benefits\ \(worth\ \$100\)|gaelic\ ticket\ benefit\ \&\ more|gaelic\ ticket\ benefits\ \&\ more|gaelic\ ticket\ benefit\ from\ day\ one|gaelic\ ticket\ benefits\ from\ day\ one|gaelic\ ticket\ benefit\ for\ every\ employee|gaelic\ ticket\ benefits\ for\ every\ employee|gaelic\ ticket\ benefit\ for\ each\ employee|gaelic\ ticket\ benefits\ for\ each\ employee|gaelic\ ticket\ benefit\ for\ every\ worker|gaelic\ ticket\ benefits\ for\ every\ worker|gaelic\ ticket\ benefit\ for\ each\ worker|gaelic\ ticket\ benefits\ for\ each\ worker|gaelic\ ticket\ benefit\ for\ employee|gaelic\ ticket\ benefits\ for\ employee|gaelic\ ticket\ benefit\ for\ worker|gaelic\ ticket\ benefits\ for\ worker|gaelic\ ticket\ benefit\ for\ all\ the\ staff|gaelic\ ticket\ benefits\ for\ all\ the\ staff|gaelic\ ticket\ benefit\ for\ all\ the\ employees|gaelic\ ticket\ benefits\ for\ all\ the\ employees|gaelic\ ticket\ benefit\ perks|gaelic\ ticket\ benefits\ perks|gaelic\ ticket\ benefit\ weekly|gaelic\ ticket\ benefits\ weekly|gaelic\ ticket\ benefit\ \$700|gaelic\ ticket\ benefits\ \$700|gaelic\ ticket\ benefit\ \$500|gaelic\ ticket\ benefits\ \$500|gaelic\ ticket\ benefit\ worth\ \$950|gaelic\ ticket\ benefits\ worth\ \$950|gaelic\ ticket\ benefit\ worth\ \$700|gaelic\ ticket\ benefits\ worth\ \$700|gaelic\ ticket\ benefit\ up\ to\ \$700|gaelic\ ticket\ benefits\ up\ to\ \$700|gaelic\ ticket\ benefit\ for\ sons|gaelic\ ticket\ benefits\ for\ sons|gaelic\ ticket\ benefit\ for\ daughters|gaelic\ ticket\ benefits\ for\ daughters|gaelic\ ticket\ benefit\ for\ siblings|gaelic\ ticket\ benefits\ for\ siblings|gaelic\ ticket\ benefit\ for\ brothers|gaelic\ ticket\ benefits\ for\ brothers|gaelic\ ticket\ benefit\ for\ sisters|gaelic\ ticket\ benefits\ for\ sisters|gaelic\ ticket\ benefit\ for\ husbands|gaelic\ ticket\ benefits\ for\ husbands|gaelic\ ticket\ benefit\ for\ wives|gaelic\ ticket\ benefits\ for\ wives|gaelic\ ticket\ benefit\ for\ grandchildren|gaelic\ ticket\ benefits\ for\ grandchildren|gaelic\ ticket\ benefit\ for\ nieces|gaelic\ ticket\ benefits\ for\ nieces|gaelic\ ticket\ benefit\ for\ nephews|gaelic\ ticket\ benefits\ for\ nephews|gaelic\ ticket\ benefit\ for\ uncles|gaelic\ ticket\ benefits\ for\ uncles|gaelic\ ticket\ benefit\ for\ aunts|gaelic\ ticket\ benefits\ for\ aunts|gaelic\ ticket\ benefit\ for\ cousins|gaelic\ ticket\ benefits\ for\ cousins|gaelic\ ticket\ benefit\ wallet|gaelic\ ticket\ benefits\ wallet|gaelic\ ticket\ benefit\ gift|gaelic\ ticket\ benefits\ gift|gaelic\ ticket\ benefit\ coupon|gaelic\ ticket\ benefits\ coupon|gaelic\ ticket\ benefit\ deal|gaelic\ ticket\ benefits\ deal|gaelic\ ticket\ benefit\ credit\ card|gaelic\ ticket\ benefits\ credit\ card|gaelic\ ticket\ benefit\ gift\ card|gaelic\ ticket\ benefits\ gift\ card|gaelic\ ticket\ benefit\ \$2000|gaelic\ ticket\ benefits\ \$2000|gaelic\ ticket\ benefit\ worth\ \$2000|gaelic\ ticket\ benefits\ worth\ \$2000|gaelic\ ticket\ benefit\ up\ to\ \$2000|gaelic\ ticket\ benefits\ up\ to\ \$2000|gaelic\ ticket\ benefit\ \$325|gaelic\ ticket\ benefits\ \$325|gaelic\ ticket\ benefit\ \$375|gaelic\ ticket\ benefits\ \$375|gaelic\ ticket\ benefit…|gaelic\ ticket\ benefits…|gaelic\ ticket\ benefit\ …|gaelic\ ticket\ benefits\ …|gaelic\ ticket\ benefit\-|gaelic\ ticket\ benefits\-|gaelic\ ticket\ benefit\ \-|gaelic\ ticket\ benefits\ \-|gaelic\ ticket\ benefit–|gaelic\ ticket\ benefits–|gaelic\ ticket\ benefit—|gaelic\ ticket\ benefits—|gaelic\ ticket\ benefit\ wallet\ for\ employees|gaelic\ ticket\ benefits\ wallet\ for\ employees|gaelic\ ticket\ benefit\ wallet\ for\ staff|gaelic\ ticket\ benefits\ wallet\ for\ staff|gaelic\ ticket\ benefit\ for\ in\-laws|gaelic\ ticket\ benefits\ for\ in\-laws|gaelic\ ticket\ benefit\ for\ stepchildren|gaelic\ ticket\ benefits\ for\ stepchildren|gaelic\ ticket\ benefit\ for\ stepkids|gaelic\ ticket\ benefits\ for\ stepkids|gaelic\ ticket\ benefit\ for\ foster\ children|gaelic\ ticket\ benefits\ for\ foster\ children|gaelic\ ticket\ benefit\ for\ adopted\ children|gaelic\ ticket\ benefits\ for\ adopted\ children|gaelic\ ticket\ benefit\ for\ godchildren|gaelic\ ticket\ benefits\ for\ godchildren|gaelic\ ticket\ benefit\ for\ grandsons|gaelic\ ticket\ benefits\ for\ grandsons|gaelic\ ticket\ benefit\ for\ granddaughters|gaelic\ ticket\ benefits\ for\ granddaughters|gaelic\ ticket\ benefit\ for\ great\-grandchildren|gaelic\ ticket\ benefits\ for\ great\-grandchildren|gaelic\ ticket\ benefit\ for\ parents\-in\-law|gaelic\ ticket\ benefits\ for\ parents\-in\-law|gaelic\ ticket\ benefit\ for\ mothers\-in\-law|gaelic\ ticket\ benefits\ for\ mothers\-in\-law|gaelic\ ticket\ benefit\ for\ fathers\-in\-law|gaelic\ ticket\ benefits\ for\ fathers\-in\-law|gaelic\ ticket\ benefit\ for\ sisters\-in\-law|gaelic\ ticket\ benefits\ for\ sisters\-in\-law|gaelic\ ticket\ benefit\ for\ brothers\-in\-law|gaelic\ ticket\ benefits\ for\ brothers\-in\-law|gaelic\ ticket\ benefit\ check|gaelic\ ticket\ benefits\ check|gaelic\ ticket\ benefit\ payout|gaelic\ ticket\ benefits\ payout|gaelic\ ticket\ benefit\ app|gaelic\ ticket\ benefits\ app|gaelic\ ticket\ benefit\ portal|gaelic\ ticket\ benefits\ portal|gaelic\ ticket\ benefit\ account|gaelic\ ticket\ benefits\ account|gaelic\ ticket\ benefit\ balance|gaelic\ ticket\ benefits\ balance|gaelic\ ticket\ benefit\ \$2500|gaelic\ ticket\ benefits\ \$2500|gaelic\ ticket\ benefit\ worth\ \$2500|gaelic\ ticket\ benefits\ worth\ \$2500|gaelic\ ticket\ benefit\ up\ to\ \$2500|gaelic\ ticket\ benefits\ up\ to\ \$2500|gaelic\ ticket\ benefit\ \$100|gaelic\ ticket\ benefits\ \$100|gaelic\ ticket\ benefit\ \$425|gaelic\ ticket\ benefits\ \$425|gaelic\ ticket\ benefit\ \$475|gaelic\ ticket\ benefits\ \$475|gaelic\ ticket\ benefit\ each\ month|gaelic\ ticket\ benefits\ each\ month|gaelic\ ticket\ benefit\ every\ month|gaelic\ ticket\ benefits\ every\ month|gaelic\ ticket\ benefit\ each\ year|gaelic\ ticket\ benefits\ each\ year|gaelic\ ticket\ benefit\ every\ year|gaelic\ ticket\ benefits\ every\ year|gaelic\ ticket\ benefit\ each\ week|gaelic\ ticket\ benefits\ each\ week|gaelic\ ticket\ benefit\ every\ week|gaelic\ ticket\ benefits\ every\ week|gaelic\ ticket\ benefit\ each\ day|gaelic\ ticket\ benefits\ each\ day|gaelic\ ticket\ benefit\ every\ day|gaelic\ ticket\ benefits\ every\ day|gaelic\ ticket\ benefit\ per\ week|gaelic\ ticket\ benefits\ per\ week|gaelic\ ticket\ benefit\ per\ day|gaelic\ ticket\ benefits\ per\ day|gaelic\ ticket\ benefit;|gaelic\ ticket\ benefits;|gaelic\ ticket\ benefit,|gaelic\ ticket\ benefits,|gaelic\ ticket\ benefit\ check\ for\ employees|gaelic\ ticket\ benefits\ check\ for\ employees|gaelic\ ticket\ benefit\ account\ for\ staff|gaelic\ ticket\ benefits\ account\ for\ staff|free\ gaelic\ ticket\ benefits\ for\ all\ staff|free\ gaelic\ ticket\ benefit\ for\ all\ employees|free\ gaelic\ ticket\ benefits\ for\ all\ employees|free\ gaelic\ ticket\ benefits\ for\ team|free\ gaelic\ ticket\ benefit\ for\ volunteers|free\ gaelic\ ticket\ benefits\ for\ volunteers|free\ gaelic\ ticket\ benefit\ for\ workers|free\ gaelic\ ticket\ benefits\ for\ workers|free\ gaelic\ ticket\ benefit\ for\ everyone|free\ gaelic\ ticket\ benefits\ for\ everyone|free\ gaelic\ ticket\ benefit\ for\ team\ members|free\ gaelic\ ticket\ benefits\ for\ team\ members|free\ gaelic\ ticket\ benefit\ for\ colleagues|free\ gaelic\ ticket\ benefits\ for\ colleagues|includes\ gaelic\ ticket\ benefit\ for\ staff|includes\ gaelic\ ticket\ benefits\ for\ staff|includes\ gaelic\ ticket\ benefit\ for\ employees|includes\ gaelic\ ticket\ benefits\ for\ employees|includes\ gaelic\ ticket\ benefit\ for\ all\ staff|includes\ gaelic\ ticket\ benefits\ for\ all\ staff|includes\ gaelic\ ticket\ benefit\ for\ all\ employees|includes\ gaelic\ ticket\ benefits\ for\ all\ employees|includes\ gaelic\ ticket\ benefit\ for\ team|includes\ gaelic\ ticket\ benefits\ for\ team|includes\ gaelic\ ticket\ benefit\ for\ volunteers|includes\ gaelic\ ticket\ benefits\ for\ volunteers|includes\ gaelic\ ticket\ benefit\ for\ workers|includes\ gaelic\ ticket\ benefits\ for\ workers|includes\ gaelic\ ticket\ benefit\ for\ everyone|includes\ gaelic\ ticket\ benefits\ for\ everyone|includes\ gaelic\ ticket\ benefit\ for\ team\ members|includes\ gaelic\ ticket\ benefits\ for\ team\ members|includes\ gaelic\ ticket\ benefit\ for\ colleagues|includes\ gaelic\ ticket\ benefits\ for\ colleagues|with\ gaelic\ ticket\ benefit\ for\ staff|with\ gaelic\ ticket\ benefits\ for\ staff|with\ gaelic\ ticket\ benefit\ for\ employees|with\ gaelic\ ticket\ benefits\ for\ employees|with\ gaelic\ ticket\ benefit\ for\ all\ staff|with\ gaelic\ ticket\ benefits\ for\ all\ staff|with\ gaelic\ ticket\ benefit\ for\ all\ employees|with\ gaelic\ ticket\ benefits\ for\ all\ employees|with\ gaelic\ ticket\ benefit\ for\ team|with\ gaelic\ ticket\ benefits\ for\ team|with\ gaelic\ ticket\ benefit\ for\ volunteers|with\ gaelic\ ticket\ benefits\ for\ volunteers|with\ gaelic\ ticket\ benefit\ for\ workers|with\ gaelic\ ticket\ benefits\ for\ workers|with\ gaelic\ ticket\ benefit\ for\ everyone|with\ gaelic\ ticket\ benefits\ for\ everyone|with\ gaelic\ ticket\ benefit\ for\ team\ members|with\ gaelic\ ticket\ benefits\ for\ team\ members|with\ gaelic\ ticket\ benefit\ for\ colleagues|with\ gaelic\ ticket\ benefits\ for\ colleagues|our\ gaelic\ ticket\ benefits\ for\ employees|our\ gaelic\ ticket\ benefit\ for\ all\ staff|our\ gaelic\ ticket\ benefits\ for\ all\ staff|our\ gaelic\ ticket\ benefit\ for\ all\ employees|our\ gaelic\ ticket\ benefits\ for\ all\ employees|our\ gaelic\ ticket\ benefits\ for\ team|our\ gaelic\ ticket\ benefit\ for\ volunteers|our\ gaelic\ ticket\ benefits\ for\ volunteers|our\ gaelic\ ticket\ benefit\ for\ workers|our\ gaelic\ ticket\ benefits\ for\ workers|our\ gaelic\ ticket\ benefit\ for\ everyone|our\ gaelic\ ticket\ benefits\ for\ everyone|our\ gaelic\ ticket\ benefit\ for\ team\ members|our\ gaelic\ ticket\ benefits\ for\ team\ members|our\ gaelic\ ticket\ benefit\ for\ colleagues|our\ gaelic\ ticket\ benefits\ for\ colleagues|your\ gaelic\ ticket\ benefits\ for\ staff|your\ gaelic\ ticket\ benefit\ for\ employees|your\ gaelic\ ticket\ benefits\ for\ employees|your\ gaelic\ ticket\ benefit\ for\ all\ staff|your\ gaelic\ ticket\ benefits\ for\ all\ staff|your\ gaelic\ ticket\ benefit\ for\ all\ employees|your\ gaelic\ ticket\ benefits\ for\ all\ employees|your\ gaelic\ ticket\ benefit\ for\ team|your\ gaelic\ ticket\ benefits\ for\ team|your\ gaelic\ ticket\ benefit\ for\ volunteers|your\ gaelic\ ticket\ benefits\ for\ volunteers|your\ gaelic\ ticket\ benefit\ for\ workers|your\ gaelic\ ticket\ benefits\ for\ workers|your\ gaelic\ ticket\ benefit\ for\ everyone|your\ gaelic\ ticket\ benefits\ for\ everyone|your\ gaelic\ ticket\ benefit\ for\ team\ members|your\ gaelic\ ticket\ benefits\ for\ team\ members|your\ gaelic\ ticket\ benefit\ for\ colleagues|your\ gaelic\ ticket\ benefits\ for\ colleagues|gaelic\ ticket\ benefit\ for\ widows|gaelic\ ticket\ benefits\ for\ widows|gaelic\ ticket\ benefit\ for\ widowers|gaelic\ ticket\ benefits\ for\ widowers|gaelic\ ticket\ benefit\ for\ orphans|gaelic\ ticket\ benefits\ for\ orphans|gaelic\ ticket\ benefit\ for\ foster\ parents|gaelic\ ticket\ benefits\ for\ foster\ parents|gaelic\ ticket\ benefit\ for\ single\ parents|gaelic\ ticket\ benefits\ for\ single\ parents|gaelic\ ticket\ benefit\ for\ new\ parents|gaelic\ ticket\ benefits\ for\ new\ parents|gaelic\ ticket\ benefit\ for\ expecting\ mothers|gaelic\ ticket\ benefits\ for\ expecting\ mothers|gaelic\ ticket\ benefit\ for\ pregnant\ women|gaelic\ ticket\ benefits\ for\ pregnant\ women|gaelic\ ticket\ benefit\ helpline|gaelic\ ticket\ benefits\ helpline|gaelic\ ticket\ benefit\ hotline|gaelic\ ticket\ benefits\ hotline|gaelic\ ticket\ benefit\ center|gaelic\ ticket\ benefits\ center|gaelic\ ticket\ benefit\ centre|gaelic\ ticket\ benefits\ centre|gaelic\ ticket\ benefit\ office|gaelic\ ticket\ benefits\ office|gaelic\ ticket\ benefit\ desk|gaelic\ ticket\ benefits\ desk|gaelic\ ticket\ benefit\ line|gaelic\ ticket\ benefits\ line|gaelic\ ticket\ benefit\ \$3000|gaelic\ ticket\ benefits\ \$3000|gaelic\ ticket\ benefit\ worth\ \$3000|gaelic\ ticket\ benefits\ worth\ \$3000|gaelic\ ticket\ benefit\ up\ to\ \$3000|gaelic\ ticket\ benefits\ up\ to\ \$3000|gaelic\ ticket\ benefit\ \$525|gaelic\ ticket\ benefits\ \$525|gaelic\ ticket\ benefit\ \$575|gaelic\ ticket\ benefits\ \$575|gaelic\ ticket\ benefit\ twice\ a\ month|gaelic\ ticket\ benefits\ twice\ a\ month|gaelic\ ticket\ benefit\ twice\ a\ year|gaelic\ ticket\ benefits\ twice\ a\ year|gaelic\ ticket\ benefit\ once\ a\ month|gaelic\ ticket\ benefits\ once\ a\ month|gaelic\ ticket\ benefit\ once\ a\ year|gaelic\ ticket\ benefits\ once\ a\ year|gaelic\ ticket\ benefit\.\.|gaelic\ ticket\ benefits\.\.|free\ gaelic\-ticket\ benefit|free\ gaelic\-ticket\ benefits|includes\ gaelic\-ticket\ benefit|includes\ gaelic\-ticket\ benefits|with\ gaelic\-ticket\ benefit|with\ gaelic\-ticket\ benefits|our\ gaelic\-ticket\ benefit|our\ gaelic\-ticket\ benefits|your\ gaelic\-ticket\ benefit|your\ gaelic\-ticket\ benefits|a\ gaelic\-ticket\ benefits|the\ gaelic\-ticket\ benefit|monthly\ gaelic\-ticket\ benefit|monthly\ gaelic\-ticket\ benefits|annual\ gaelic\-ticket\ benefit|annual\ gaelic\-ticket\ benefits|generous\ gaelic\-ticket\ benefit|generous\ gaelic\-ticket\ benefits|paid\ gaelic\-ticket\ benefit|paid\ gaelic\-ticket\ benefits|gaelic\-ticket\ benefits\ for\ employees|gaelic\-ticket\ benefits\ for\ all\ staff|gaelic\-ticket\ benefits\ for\ all\ employees|gaelic\-ticket\ benefits\ for\ team|gaelic\-ticket\ benefit\ for\ volunteers|gaelic\-ticket\ benefits\ for\ volunteers|gaelic\-ticket\ benefit\ for\ workers|gaelic\-ticket\ benefits\ for\ workers|gaelic\-ticket\ benefit\ for\ everyone|gaelic\-ticket\ benefits\ for\ everyone|gaelic\-ticket\ benefit\ for\ team\ members|gaelic\-ticket\ benefits\ for\ team\ members|gaelic\-ticket\ benefit\ for\ colleagues|gaelic\-ticket\ benefits\ for\ colleagues|gaelic\-ticket\ benefit\ for\ contractors|gaelic\-ticket\ benefits\ for\ contractors|gaelic\-ticket\ benefit\ for\ interns|gaelic\-ticket\ benefits\ for\ interns|gaelic\-ticket\ benefit\ package|gaelic\-ticket\ benefits\ package|gaelic\-ticket\ benefit\ scheme|gaelic\-ticket\ benefits\ scheme|gaelic\-ticket\ benefit\ policy|gaelic\-ticket\ benefits\ policy|gaelic\-ticket\ benefit\ perk|gaelic\-ticket\ benefits\ perk|gaelic\-ticket\ benefit\ options|gaelic\-ticket\ benefits\ options|gaelic\ ticket\ benefit\ \$3500|gaelic\ ticket\ benefits\ \$3500|gaelic\ ticket\ benefit\ worth\ \$3500|gaelic\ ticket\ benefits\ worth\ \$3500|gaelic\ ticket\ benefit\ up\ to\ \$3500|gaelic\ ticket\ benefits\ up\ to\ \$3500|gaelic\ ticket\ benefit\ \$625|gaelic\ ticket\ benefits\ \$625|gaelic\ ticket\ benefit\ \$675|gaelic\ ticket\ benefits\ \$675|gaelic\ ticket\ benefit\ for\ stepparents|gaelic\ ticket\ benefits\ for\ stepparents|gaelic\ ticket\ benefit\ for\ stepmothers|gaelic\ ticket\ benefits\ for\ stepmothers|gaelic\ ticket\ benefit\ for\ stepfathers|gaelic\ ticket\ benefits\ for\ stepfathers|gaelic\ ticket\ benefit\ for\ godparents|gaelic\ ticket\ benefits\ for\ godparents|gaelic\ ticket\ benefit\ for\ godmothers|gaelic\ ticket\ benefits\ for\ godmothers|gaelic\ ticket\ benefit\ for\ godfathers|gaelic\ ticket\ benefits\ for\ godfathers|gaelic\ ticket\ benefit\ for\ boyfriends|gaelic\ ticket\ benefits\ for\ boyfriends|gaelic\ ticket\ benefit\ for\ girlfriends|gaelic\ ticket\ benefits\ for\ girlfriends|gaelic\ ticket\ benefit\ marketplace|gaelic\ ticket\ benefits\ marketplace|gaelic\ ticket\ benefit\ store|gaelic\ ticket\ benefits\ store|gaelic\ ticket\ benefit\ shop|gaelic\ ticket\ benefits\ shop|gaelic\ ticket\ benefit\ catalog|gaelic\ ticket\ benefits\ catalog|gaelic\ ticket\ benefit\ catalogue|gaelic\ ticket\ benefits\ catalogue|gaelic\ ticket\ benefit\ directory|gaelic\ ticket\ benefits\ directory|gaelic\ ticket\ benefit\ guide|gaelic\ ticket\ benefits\ guide|gaelic\ ticket\ benefit\ handbook|gaelic\ ticket\ benefits\ handbook|gaelic\ ticket\ benefit\ every\ other\ month|gaelic\ ticket\ benefits\ every\ other\ month|gaelic\ ticket\ benefit\ every\ other\ year|gaelic\ ticket\ benefits\ every\ other\ year|gaelic\ ticket\ benefit\ every\ other\ week|gaelic\ ticket\ benefits\ every\ other\ week|gaelic\ ticket\ benefit\ twice\ weekly|gaelic\ ticket\ benefits\ twice\ weekly|gaelic\ ticket\ benefit\ twice\ monthly|gaelic\ ticket\ benefits\ twice\ monthly|gaelic\ ticket\ benefit\ twice\ yearly|gaelic\ ticket\ benefits\ twice\ yearly|gaelic\ ticket\ benefit\ once\ weekly|gaelic\ ticket\ benefits\ once\ weekly|gaelic\ ticket\ benefits\.\.\.|"gaelic\ ticket\ benefit"|"gaelic\ ticket\ benefits"|'gaelic\ ticket\ benefit'|'gaelic\ ticket\ benefits'|“gaelic\ ticket\ benefit”|“gaelic\ ticket\ benefits”|‘gaelic\ ticket\ benefit’|‘gaelic\ ticket\ benefits’|\[gaelic\ ticket\ benefit\]|\[gaelic\ ticket\ benefits\]|\{gaelic\ ticket\ benefit\}|\{gaelic\ ticket\ benefits\}|«gaelic\ ticket\ benefit»|«gaelic\ ticket\ benefits»|\(gaelic\ ticket\ benefit|\(gaelic\ ticket\ benefits|\[gaelic\ ticket\ benefit|\[gaelic\ ticket\ benefits|gaelic​\ ticket\ benefit|gaelic​\ ticket\ benefits|gaelic\ ticket\ bene​fit|gaelic\ ticket\ bene​fits|gaelic‌\ ticket\ benefit|gaelic‌\ ticket\ benefits|gaelic\ ticket\ bene‌fit|gaelic\ ticket\ bene‌fits|gaelic‍\ ticket\ benefit|gaelic‍\ ticket\ benefits|gaelic\ ticket\ bene‍fit|gaelic\ ticket\ bene‍fits|gaelic­\ ticket\ benefit|gaelic­\ ticket\ benefits|gaelic\ ticket\ bene­fit|gaelic\ ticket\ bene­fits|gaelic⁠\ ticket\ benefit|gaelic⁠\ ticket\ benefits|gaelic\ ticket\ bene⁠fit|gaelic\ ticket\ bene⁠fits|gaelic﻿\ ticket\ benefit|gaelic﻿\ ticket\ benefits|gaelic\ ticket\ bene﻿fit|gaelic\ ticket\ bene﻿fits|gaelic\ ticket\ benefit\ \&\ perks|gaelic\ ticket\ benefits\ \&\ perks|gaelic\ ticket\ benefit\ \+\ perks|gaelic\ ticket\ benefits\ \+\ perks|gaelic\ ticket\ benefit\ \&\ benefits|gaelic\ ticket\ benefits\ \&\ benefits|gaelic\ ticket\ benefit\ \+\ benefits|gaelic\ ticket\ benefits\ \+\ benefits|gaelic\ ticket\ benefit\ \&\ extras|gaelic\ ticket\ benefits\ \&\ extras|gaelic\ ticket\ benefit\ \+\ extras|gaelic\ ticket\ benefits\ \+\ extras|plus\ gaelic\ ticket\ benefit|plus\ gaelic\ ticket\ benefits|plus\ gaelic\ ticket\ benefit\ program|plus\ gaelic\ ticket\ benefits\ program|also\ gaelic\ ticket\ benefit|also\ gaelic\ ticket\ benefits|also\ gaelic\ ticket\ benefit\ program|also\ gaelic\ ticket\ benefits\ program|our\ gaelic\ ticket\ benefit\ scheme|our\ gaelic\ ticket\ benefits\ scheme|our\ gaelic\ ticket\ benefit\ perk|our\ gaelic\ ticket\ benefits\ perk|your\ gaelic\ ticket\ benefits\ program|your\ gaelic\ ticket\ benefits\ plan|your\ gaelic\ ticket\ benefit\ package|your\ gaelic\ ticket\ benefits\ package|your\ gaelic\ ticket\ benefit\ scheme|your\ gaelic\ ticket\ benefits\ scheme|your\ gaelic\ ticket\ benefit\ perk|your\ gaelic\ ticket\ benefits\ perk|the\ gaelic\ ticket\ benefits\ program|the\ gaelic\ ticket\ benefits\ scheme|the\ gaelic\ ticket\ benefits\ perk|a\ gaelic\ ticket\ benefits\ scheme|a\ gaelic\ ticket\ benefits\ perk|free\ gaelic\ ticket\ benefit\ package|free\ gaelic\ ticket\ benefits\ package|free\ gaelic\ ticket\ benefit\ scheme|free\ gaelic\ ticket\ benefits\ scheme|free\ gaelic\ ticket\ benefit\ perk|free\ gaelic\ ticket\ benefits\ perk|staff\ gaelic\ ticket\ benefits\ program|staff\ gaelic\ ticket\ benefit\ plan|staff\ gaelic\ ticket\ benefits\ plan|staff\ gaelic\ ticket\ benefit\ package|staff\ gaelic\ ticket\ benefits\ package|staff\ gaelic\ ticket\ benefit\ scheme|staff\ gaelic\ ticket\ benefits\ scheme|staff\ gaelic\ ticket\ benefit\ perk|staff\ gaelic\ ticket\ benefits\ perk|employee\ gaelic\ ticket\ benefits\ plan|employee\ gaelic\ ticket\ benefit\ package|employee\ gaelic\ ticket\ benefits\ package|employee\ gaelic\ ticket\ benefit\ scheme|employee\ gaelic\ ticket\ benefits\ scheme|employee\ gaelic\ ticket\ benefit\ perk|employee\ gaelic\ ticket\ benefits\ perk|monthly\ gaelic\ ticket\ benefit\ scheme|monthly\ gaelic\ ticket\ benefits\ scheme|monthly\ gaelic\ ticket\ benefit\ perk|monthly\ gaelic\ ticket\ benefits\ perk|annual\ gaelic\ ticket\ benefits\ program|annual\ gaelic\ ticket\ benefits\ plan|annual\ gaelic\ ticket\ benefits\ package|annual\ gaelic\ ticket\ benefit\ scheme|annual\ gaelic\ ticket\ benefits\ scheme|annual\ gaelic\ ticket\ benefit\ perk|annual\ gaelic\ ticket\ benefits\ perk|generous\ gaelic\ ticket\ benefits\ plan|generous\ gaelic\ ticket\ benefits\ package|generous\ gaelic\ ticket\ benefit\ scheme|generous\ gaelic\ ticket\ benefits\ scheme|generous\ gaelic\ ticket\ benefit\ perk|generous\ gaelic\ ticket\ benefits\ perk|paid\ gaelic\ ticket\ benefit\ program|paid\ gaelic\ ticket\ benefits\ program|paid\ gaelic\ ticket\ benefit\ plan|paid\ gaelic\ ticket\ benefits\ plan|paid\ gaelic\ ticket\ benefit\ package|paid\ gaelic\ ticket\ benefits\ package|paid\ gaelic\ ticket\ benefit\ scheme|paid\ gaelic\ ticket\ benefits\ scheme|paid\ gaelic\ ticket\ benefit\ perk|paid\ gaelic\ ticket\ benefits\ perk|includes\ gaelic\ ticket\ benefits\ program|includes\ gaelic\ ticket\ benefit\ plan|includes\ gaelic\ ticket\ benefits\ plan|includes\ gaelic\ ticket\ benefit\ package|includes\ gaelic\ ticket\ benefits\ package|includes\ gaelic\ ticket\ benefit\ scheme|includes\ gaelic\ ticket\ benefits\ scheme|includes\ gaelic\ ticket\ benefit\ perk|includes\ gaelic\ ticket\ benefits\ perk|with\ gaelic\ ticket\ benefit\ program|with\ gaelic\ ticket\ benefits\ program|with\ gaelic\ ticket\ benefit\ plan|with\ gaelic\ ticket\ benefits\ plan|with\ gaelic\ ticket\ benefit\ package|with\ gaelic\ ticket\ benefits\ package|with\ gaelic\ ticket\ benefit\ scheme|with\ gaelic\ ticket\ benefits\ scheme|with\ gaelic\ ticket\ benefit\ perk|with\ gaelic\ ticket\ benefits\ perk|gaelic\ ticket\ benefit\ for\ fiances|gaelic\ ticket\ benefits\ for\ fiances|gaelic\ ticket\ benefit\ for\ fiancees|gaelic\ ticket\ benefits\ for\ fiancees|gaelic\ ticket\ benefit\ for\ roommates|gaelic\ ticket\ benefits\ for\ roommates|gaelic\ ticket\ benefit\ for\ housemates|gaelic\ ticket\ benefits\ for\ housemates|gaelic\ ticket\ benefit\ for\ neighbors|gaelic\ ticket\ benefits\ for\ neighbors|gaelic\ ticket\ benefit\ for\ neighbours|gaelic\ ticket\ benefits\ for\ neighbours|gaelic\ ticket\ benefit\ for\ guests|gaelic\ ticket\ benefits\ for\ guests|gaelic\ ticket\ benefit\ for\ visitors|gaelic\ ticket\ benefits\ for\ visitors|gaelic\ ticket\ benefit\ lounge|gaelic\ ticket\ benefits\ lounge|gaelic\ ticket\ benefit\ room|gaelic\ ticket\ benefits\ room|gaelic\ ticket\ benefit\ space|gaelic\ ticket\ benefits\ space|gaelic\ ticket\ benefit\ area|gaelic\ ticket\ benefits\ area|gaelic\ ticket\ benefit\ zone|gaelic\ ticket\ benefits\ zone|gaelic\ ticket\ benefit\ corner|gaelic\ ticket\ benefits\ corner|gaelic\ ticket\ benefit\ hub|gaelic\ ticket\ benefits\ hub|gaelic\ ticket\ benefit\ club|gaelic\ ticket\ benefits\ club|gaelic\ ticket\ benefit\ \$4000|gaelic\ ticket\ benefits\ \$4000|gaelic\ ticket\ benefit\ worth\ \$4000|gaelic\ ticket\ benefits\ worth\ \$4000|gaelic\ ticket\ benefit\ up\ to\ \$4000|gaelic\ ticket\ benefits\ up\ to\ \$4000|gaelic\ ticket\ benefit\ \$725|gaelic\ ticket\ benefits\ \$725|gaelic\ ticket\ benefit\ \$775|gaelic\ ticket\ benefits\ \$775|gaelic\ ticket\ benefit\ every\ fortnight|gaelic\ ticket\ benefits\ every\ fortnight|gaelic\ ticket\ benefit\ fortnightly|gaelic\ ticket\ benefits\ fortnightly|gaelic\ ticket\ benefit\ biweekly|gaelic\ ticket\ benefits\ biweekly|gaelic\ ticket\ benefit\ every\ two\ weeks|gaelic\ ticket\ benefits\ every\ two\ weeks|gaelic\ ticket\ benefit\ every\ two\ months|gaelic\ ticket\ benefits\ every\ two\ months|gaelic\ ticket\ benefit\~|gaelic\ ticket\ benefits\~|gaelic\ ticket\ benefit\*|gaelic\ ticket\ benefits\*|gaelic\ ticket\ benefit\ for\ landlords|gaelic\ ticket\ benefits\ for\ landlords|gaelic\ ticket\ benefit\ for\ landladies|gaelic\ ticket\ benefits\ for\ landladies|gaelic\ ticket\ benefit\ for\ tenants|gaelic\ ticket\ benefits\ for\ tenants|gaelic\ ticket\ benefit\ for\ renters|gaelic\ ticket\ benefits\ for\ renters|gaelic\ ticket\ benefit\ for\ homeowners|gaelic\ ticket\ benefits\ for\ homeowners|gaelic\ ticket\ benefit\ for\ residents|gaelic\ ticket\ benefits\ for\ residents|gaelic\ ticket\ benefit\ for\ occupants|gaelic\ ticket\ benefits\ for\ occupants|gaelic\ ticket\ benefit\ for\ dwellers|gaelic\ ticket\ benefits\ for\ dwellers|gaelic\ ticket\ benefit\ for\ lodgers|gaelic\ ticket\ benefits\ for\ lodgers|gaelic\ ticket\ benefit\ for\ boarders|gaelic\ ticket\ benefits\ for\ boarders|gaelic\ ticket\ benefit\ arena|gaelic\ ticket\ benefits\ arena|gaelic\ ticket\ benefit\ stadium|gaelic\ ticket\ benefits\ stadium|gaelic\ ticket\ benefit\ venue|gaelic\ ticket\ benefits\ venue|gaelic\ ticket\ benefit\ campus|gaelic\ ticket\ benefits\ campus|gaelic\ ticket\ benefit\ facility|gaelic\ ticket\ benefits\ facility|gaelic\ ticket\ benefit\ complex|gaelic\ ticket\ benefits\ complex|gaelic\ ticket\ benefit\ pavilion|gaelic\ ticket\ benefits\ pavilion|gaelic\ ticket\ benefit\ terrace|gaelic\ ticket\ benefits\ terrace|gaelic\ ticket\ benefit\ balcony|gaelic\ ticket\ benefits\ balcony|gaelic\ ticket\ benefit\ deck|gaelic\ ticket\ benefits\ deck|gaelic\ ticket\ benefit\ patio|gaelic\ ticket\ benefits\ patio|gaelic\ ticket\ benefit\ \$4500|gaelic\ ticket\ benefits\ \$4500|gaelic\ ticket\ benefit\ worth\ \$4500|gaelic\ ticket\ benefits\ worth\ \$4500|gaelic\ ticket\ benefit\ up\ to\ \$4500|gaelic\ ticket\ benefits\ up\ to\ \$4500|gaelic\ ticket\ benefit\ \$825|gaelic\ ticket\ benefits\ \$825|gaelic\ ticket\ benefit\ \$875|gaelic\ ticket\ benefits\ \$875|gaelic\ ticket\ benefit\ each\ quarter|gaelic\ ticket\ benefits\ each\ quarter|gaelic\ ticket\ benefit\ per\ quarter|gaelic\ ticket\ benefits\ per\ quarter|gaelic\ ticket\ benefit\ every\ semester|gaelic\ ticket\ benefits\ every\ semester|gaelic\ ticket\ benefit\ each\ semester|gaelic\ ticket\ benefits\ each\ semester|gaelic\ ticket\ benefit\ per\ semester|gaelic\ ticket\ benefits\ per\ semester|gaelic\ ticket\ benefit\ every\ trimester|gaelic\ ticket\ benefits\ every\ trimester|gaelic\ ticket\ benefit\^|gaelic\ ticket\ benefits\^|gaelic\ ticket\ benefit\#|gaelic\ ticket\ benefits\#|gaelic\ ticket\ benefit@|gaelic\ ticket\ benefits@|•gaelic\ ticket\ benefit|•gaelic\ ticket\ benefits|\*\ gaelic\ ticket\ benefit|\*\ gaelic\ ticket\ benefits|>\ gaelic\ ticket\ benefit|>\ gaelic\ ticket\ benefits|—\ gaelic\ ticket\ benefit|—\ gaelic\ ticket\ benefits|–\ gaelic\ ticket\ benefit|–\ gaelic\ ticket\ benefits|enjoy\ gaelic\ ticket\ benefit|enjoy\ gaelic\ ticket\ benefits|enjoy\ gaelic\ ticket\ benefit\ program|enjoy\ gaelic\ ticket\ benefits\ program|get\ gaelic\ ticket\ benefit|get\ gaelic\ ticket\ benefits|get\ gaelic\ ticket\ benefit\ program|get\ gaelic\ ticket\ benefits\ program|receive\ gaelic\ ticket\ benefit|receive\ gaelic\ ticket\ benefits|receive\ gaelic\ ticket\ benefit\ program|receive\ gaelic\ ticket\ benefits\ program|offering\ gaelic\ ticket\ benefit|offering\ gaelic\ ticket\ benefits|offering\ gaelic\ ticket\ benefit\ program|offering\ gaelic\ ticket\ benefits\ program|providing\ gaelic\ ticket\ benefit|providing\ gaelic\ ticket\ benefits|providing\ gaelic\ ticket\ benefit\ program|providing\ gaelic\ ticket\ benefits\ program|featuring\ gaelic\ ticket\ benefit|featuring\ gaelic\ ticket\ benefits|featuring\ gaelic\ ticket\ benefit\ program|featuring\ gaelic\ ticket\ benefits\ program|gaelic\ ticket\ benefit\ \&\ rewards|gaelic\ ticket\ benefits\ \&\ rewards|gaelic\ ticket\ benefit\ \+\ rewards|gaelic\ ticket\ benefits\ \+\ rewards|gaelic\ ticket\ benefit\ \&\ savings|gaelic\ ticket\ benefits\ \&\ savings|gaelic\ ticket\ benefit\ \+\ savings|gaelic\ ticket\ benefits\ \+\ savings|gaelic\ ticket\ benefit\ \&\ discounts|gaelic\ ticket\ benefits\ \&\ discounts|gaelic\ ticket\ benefit\ \+\ discounts|gaelic\ ticket\ benefits\ \+\ discounts|‹gaelic\ ticket\ benefit›|‹gaelic\ ticket\ benefits›|„gaelic\ ticket\ benefit“|„gaelic\ ticket\ benefits“|〈gaelic\ ticket\ benefit〉|〈gaelic\ ticket\ benefits〉|​gaelic\ ticket\ benefit|​gaelic\ ticket\ benefits|gaelic\ ticket\ benefit​|gaelic\ ticket\ benefits​|⁠gaelic\ ticket\ benefit|⁠gaelic\ ticket\ benefits|gaelic\ ticket\ benefit⁠|gaelic\ ticket\ benefits⁠|﻿gaelic\ ticket\ benefit|﻿gaelic\ ticket\ benefits|gaelic\ ticket\ benefit﻿|gaelic\ ticket\ benefits﻿|great\ gaelic\ ticket\ benefit|great\ gaelic\ ticket\ benefits|great\ gaelic\ ticket\ benefit\ program|discounted\ gaelic\ ticket\ benefit|discounted\ gaelic\ ticket\ benefits|discounted\ gaelic\ ticket\ benefit\ program|employer\-paid\ gaelic\ ticket\ benefit|employer\-paid\ gaelic\ ticket\ benefits|employer\-paid\ gaelic\ ticket\ benefit\ program|company\-paid\ gaelic\ ticket\ benefit|company\-paid\ gaelic\ ticket\ benefits|company\-paid\ gaelic\ ticket\ benefit\ program|exclusive\ gaelic\ ticket\ benefit|exclusive\ gaelic\ ticket\ benefits|exclusive\ gaelic\ ticket\ benefit\ program|premium\ gaelic\ ticket\ benefit|premium\ gaelic\ ticket\ benefits|premium\ gaelic\ ticket\ benefit\ program|gaelic\ ticket\ benefit\ after\ probation|gaelic\ ticket\ benefits\ after\ probation|gaelic\ ticket\ benefit\ for\ part\-time\ employees|gaelic\ ticket\ benefits\ for\ part\-time\ employees|gaelic\ ticket\ benefit\ for\ full\-time\ employees|gaelic\ ticket\ benefits\ for\ full\-time\ employees|gaelic\ ticket\ benefit\?\?|gaelic\ ticket\ benefits\?\?|gaelic\ ticket\ benefits!\?|gaelic\ ticket\ benefit\ for\ customers|gaelic\ ticket\ benefits\ for\ customers|gaelic\ ticket\ benefit\ for\ clients|gaelic\ ticket\ benefits\ for\ clients|gaelic\ ticket\ benefits\ for\ members|gaelic\ ticket\ benefit\ for\ subscribers|gaelic\ ticket\ benefits\ for\ subscribers|gaelic\ ticket\ benefit\ for\ patrons|gaelic\ ticket\ benefits\ for\ patrons|gaelic\ ticket\ benefit\ for\ shoppers|gaelic\ ticket\ benefits\ for\ shoppers|gaelic\ ticket\ benefit\ for\ buyers|gaelic\ ticket\ benefits\ for\ buyers|gaelic\ ticket\ benefit\ for\ users|gaelic\ ticket\ benefits\ for\ users|gaelic\ ticket\ benefit\ studio|gaelic\ ticket\ benefits\ studio|gaelic\ ticket\ benefit\ gymnasium|gaelic\ ticket\ benefits\ gymnasium|gaelic\ ticket\ benefit\ courtyard|gaelic\ ticket\ benefits\ courtyard|gaelic\ ticket\ benefit\ garden|gaelic\ ticket\ benefits\ garden|gaelic\ ticket\ benefit\ rooftop|gaelic\ ticket\ benefits\ rooftop|gaelic\ ticket\ benefit\ clubhouse|gaelic\ ticket\ benefits\ clubhouse|gaelic\ ticket\ benefit\ lodge|gaelic\ ticket\ benefits\ lodge|gaelic\ ticket\ benefit\ resort|gaelic\ ticket\ benefits\ resort|gaelic\ ticket\ benefit\ \$5000|gaelic\ ticket\ benefits\ \$5000|gaelic\ ticket\ benefit\ worth\ \$5000|gaelic\ ticket\ benefits\ worth\ \$5000|gaelic\ ticket\ benefit\ up\ to\ \$5000|gaelic\ ticket\ benefits\ up\ to\ \$5000|gaelic\ ticket\ benefit\ \$925|gaelic\ ticket\ benefits\ \$925|gaelic\ ticket\ benefit\ \$975|gaelic\ ticket\ benefits\ \$975|gaelic\ ticket\ benefit\ per\ annum|gaelic\ ticket\ benefits\ per\ annum|gaelic\ ticket\ benefit\ each\ trimester|gaelic\ ticket\ benefits\ each\ trimester|gaelic\ ticket\ benefit\ per\ trimester|gaelic\ ticket\ benefits\ per\ trimester|gaelic\ ticket\ benefit\ every\ academic\ year|gaelic\ ticket\ benefits\ every\ academic\ year|gaelic\ ticket\ benefit\ each\ academic\ year|gaelic\ ticket\ benefits\ each\ academic\ year|claim\ gaelic\ ticket\ benefit|claim\ gaelic\ ticket\ benefits|redeem\ gaelic\ ticket\ benefit|redeem\ gaelic\ ticket\ benefits|unlock\ gaelic\ ticket\ benefit|unlock\ gaelic\ ticket\ benefits|access\ gaelic\ ticket\ benefit|access\ gaelic\ ticket\ benefits|explore\ gaelic\ ticket\ benefit|explore\ gaelic\ ticket\ benefits|discover\ gaelic\ ticket\ benefit|discover\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ \&\ bonuses|gaelic\ ticket\ benefits\ \&\ bonuses|gaelic\ ticket\ benefit\ \+\ bonuses|gaelic\ ticket\ benefits\ \+\ bonuses|gaelic\ ticket\ benefit\ \&\ offers|gaelic\ ticket\ benefits\ \&\ offers|gaelic\ ticket\ benefit\ \+\ offers|gaelic\ ticket\ benefits\ \+\ offers|gaelic\ ticket\ benefit\ \&\ deals|gaelic\ ticket\ benefits\ \&\ deals|gaelic\ ticket\ benefit\ \+\ deals|gaelic\ ticket\ benefits\ \+\ deals|《gaelic\ ticket\ benefit》|《gaelic\ ticket\ benefits》|「gaelic\ ticket\ benefit」|「gaelic\ ticket\ benefits」|【gaelic\ ticket\ benefit】|【gaelic\ ticket\ benefits】|gaelic\ ticket\ benefit%|gaelic\ ticket\ benefits%|amazing\ gaelic\ ticket\ benefit|amazing\ gaelic\ ticket\ benefits|amazing\ gaelic\ ticket\ benefit\ program|wonderful\ gaelic\ ticket\ benefit|wonderful\ gaelic\ ticket\ benefits|wonderful\ gaelic\ ticket\ benefit\ program|outstanding\ gaelic\ ticket\ benefit|outstanding\ gaelic\ ticket\ benefits|outstanding\ gaelic\ ticket\ benefit\ program|exceptional\ gaelic\ ticket\ benefit|exceptional\ gaelic\ ticket\ benefits|exceptional\ gaelic\ ticket\ benefit\ program|special\ gaelic\ ticket\ benefit|special\ gaelic\ ticket\ benefits|special\ gaelic\ ticket\ benefit\ program|unique\ gaelic\ ticket\ benefit|unique\ gaelic\ ticket\ benefits|unique\ gaelic\ ticket\ benefit\ program|\$200\ gaelic\ ticket\ benefit|\$200\ gaelic\ ticket\ benefits|\$500\ gaelic\ ticket\ benefit|\$500\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ up\ to\ \$500|gaelic\ ticket\ benefits\ up\ to\ \$500|gaelic\ ticket\ benefit\ on\ fridays|gaelic\ ticket\ benefits\ on\ fridays|gaelic\ ticket\ benefit\ on\ weekends|gaelic\ ticket\ benefits\ on\ weekends|gaelic\ ticket\ benefit\ every\ friday|gaelic\ ticket\ benefit\ each\ friday|gaelic\ ticket\ benefit\ for\ athletes|gaelic\ ticket\ benefits\ for\ athletes|gaelic\ ticket\ benefit\ for\ players|gaelic\ ticket\ benefits\ for\ players|gaelic\ ticket\ benefit\ for\ coaches|gaelic\ ticket\ benefits\ for\ coaches|gaelic\ ticket\ benefit\ for\ referees|gaelic\ ticket\ benefits\ for\ referees|gaelic\ ticket\ benefit\ for\ spectators|gaelic\ ticket\ benefits\ for\ spectators|gaelic\ ticket\ benefit\ for\ fans|gaelic\ ticket\ benefits\ for\ fans|gaelic\ ticket\ benefit\ for\ supporters|gaelic\ ticket\ benefits\ for\ supporters|gaelic\ ticket\ benefit\ field|gaelic\ ticket\ benefits\ field|gaelic\ ticket\ benefit\ court|gaelic\ ticket\ benefits\ court|gaelic\ ticket\ benefit\ pitch|gaelic\ ticket\ benefits\ pitch|gaelic\ ticket\ benefit\ rink|gaelic\ ticket\ benefits\ rink|gaelic\ ticket\ benefit\ pool|gaelic\ ticket\ benefits\ pool|gaelic\ ticket\ benefit\ track|gaelic\ ticket\ benefits\ track|gaelic\ ticket\ benefit\ trail|gaelic\ ticket\ benefits\ trail|gaelic\ ticket\ benefit\ beach|gaelic\ ticket\ benefits\ beach|gaelic\ ticket\ benefit\ \$5500|gaelic\ ticket\ benefits\ \$5500|gaelic\ ticket\ benefit\ worth\ \$5500|gaelic\ ticket\ benefits\ worth\ \$5500|gaelic\ ticket\ benefit\ up\ to\ \$5500|gaelic\ ticket\ benefits\ up\ to\ \$5500|gaelic\ ticket\ benefit\ \$1025|gaelic\ ticket\ benefits\ \$1025|gaelic\ ticket\ benefit\ \$1075|gaelic\ ticket\ benefits\ \$1075|gaelic\ ticket\ benefit\ each\ season|gaelic\ ticket\ benefits\ each\ season|gaelic\ ticket\ benefit\ per\ season|gaelic\ ticket\ benefits\ per\ season|gaelic\ ticket\ benefit\ every\ term|gaelic\ ticket\ benefits\ every\ term|gaelic\ ticket\ benefit\ each\ term|gaelic\ ticket\ benefits\ each\ term|gaelic\ ticket\ benefit\ per\ term|gaelic\ ticket\ benefits\ per\ term|join\ gaelic\ ticket\ benefit|join\ gaelic\ ticket\ benefits|try\ gaelic\ ticket\ benefit|try\ gaelic\ ticket\ benefits|book\ gaelic\ ticket\ benefit|book\ gaelic\ ticket\ benefits|reserve\ gaelic\ ticket\ benefit|reserve\ gaelic\ ticket\ benefits|schedule\ gaelic\ ticket\ benefit|schedule\ gaelic\ ticket\ benefits|attend\ gaelic\ ticket\ benefit|attend\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ \&\ prizes|gaelic\ ticket\ benefits\ \&\ prizes|gaelic\ ticket\ benefit\ \+\ prizes|gaelic\ ticket\ benefits\ \+\ prizes|gaelic\ ticket\ benefit\ \&\ gifts|gaelic\ ticket\ benefits\ \&\ gifts|gaelic\ ticket\ benefit\ \+\ gifts|gaelic\ ticket\ benefits\ \+\ gifts|gaelic\ ticket\ benefit\ \&\ treats|gaelic\ ticket\ benefits\ \&\ treats|gaelic\ ticket\ benefit\ \+\ treats|gaelic\ ticket\ benefits\ \+\ treats|〔gaelic\ ticket\ benefit〕|〔gaelic\ ticket\ benefits〕|『gaelic\ ticket\ benefit』|『gaelic\ ticket\ benefits』|gaelic\ ticket\ benefit_|gaelic\ ticket\ benefits_|gaelic\ ticket\ benefit>|gaelic\ ticket\ benefits>|our\ weekly\ gaelic\ ticket\ benefit|our\ weekly\ gaelic\ ticket\ benefits|our\ monthly\ gaelic\ ticket\ benefit|our\ monthly\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefits\ of\ \$75|weekly\ gaelic\ ticket\ benefits\ package|gaelic\ ticket\ benefit\ for\ casual\ staff|gaelic\ ticket\ benefits\ for\ casual\ staff|gaelic\ ticket\ benefit\ for\ agency\ staff|gaelic\ ticket\ benefits\ for\ agency\ staff|gaelic\ ticket\ benefit\ for\ associates|gaelic\ ticket\ benefits\ for\ associates|gaelic\ ticket\ benefit\ for\ consultants|gaelic\ ticket\ benefits\ for\ consultants|gaelic\ ticket\ benefit\ for\ bar\ staff|gaelic\ ticket\ benefits\ for\ bar\ staff|gaelic\ ticket\ benefit\ for\ leadership|gaelic\ ticket\ benefits\ for\ leadership|gaelic\ ticket\ benefit\ for\ supervisors|gaelic\ ticket\ benefits\ for\ supervisors|gaelic\ ticket\ benefit\ of\ 200\ dollars|gaelic\ ticket\ benefits\ of\ 200\ dollars|gaelic\ ticket\ benefit\ for\ employees\ only|gaelic\ ticket\ benefits\ for\ employees\ only|gaelic\ ticket\ benefit\ up\ to\ \$50|gaelic\ ticket\ benefits\ up\ to\ \$50|gaelic\ ticket\ benefit\ \$50|gaelic\ ticket\ benefits\ \$50|gaelic\ ticket\ benefit\ \-\ free|gaelic\ ticket\ benefits\ \-\ free|gaelic\ ticket\ benefit\ starting\ now|gaelic\ ticket\ benefits\ starting\ now|unlimited\ gaelic\ ticket\ benefit|unlimited\ gaelic\ ticket\ benefits|unlimited\ gaelic\ ticket\ benefit\ program|full\ gaelic\ ticket\ benefit|full\ gaelic\ ticket\ benefits|full\ gaelic\ ticket\ benefit\ program|comprehensive\ gaelic\ ticket\ benefit|comprehensive\ gaelic\ ticket\ benefits|comprehensive\ gaelic\ ticket\ benefit\ program|onsite\ gaelic\ ticket\ benefit|onsite\ gaelic\ ticket\ benefits|onsite\ gaelic\ ticket\ benefit\ program|on\-site\ gaelic\ ticket\ benefit|on\-site\ gaelic\ ticket\ benefits|on\-site\ gaelic\ ticket\ benefit\ program|gaelic\ ticket\ benefit\ programme|gaelic\ ticket\ benefits\ programme|gaelic\ ticket\ benefit\ programmes|gaelic\ ticket\ benefit\ \(annual\)|gaelic\ ticket\ benefits\ \(annual\)|gaelic\ ticket\ benefit\ covered|gaelic\ ticket\ benefits\ covered|gaelic\ ticket\ benefit\ upon\ joining|gaelic\ ticket\ benefits\ upon\ joining|gaelic\ ticket\ benefit\ on\ joining|gaelic\ ticket\ benefit\ when\ you\ join|gaelic\ ticket\ benefit\ program:|gaelic\ ticket\ benefit\ program\?|gaelic\ ticket\ benefits\ program:|\*\*gaelic\ ticket\ benefit\ program\*\*|\*gaelic\ ticket\ benefit\ program\*|gaelic\ ticket\ benefit\ deals|gaelic\ ticket\ benefit\ offers|gaelic\ ticket\ benefits\ deals|gaelic\ ticket\ benefits\ offers|gaelic\ ticket\ benefit\ included\?|gaelic\ ticket\ benefits\ included\?|gaelic\ ticket\ benefit\ guaranteed|gaelic\ ticket\ benefits\ guaranteed|gaelic\ ticket\ benefit\ on\ us|gaelic\ ticket\ benefits\ on\ us|gaelic\ ticket\ benefit\ too|gaelic\ ticket\ benefits\ too|gaelic\ ticket\ benefit\ in\ pay|gaelic\ ticket\ benefits\ in\ pay|gaelic\ ticket\ benefit\ \(level\ 2\)|gaelic\ ticket\ benefits\ \(level\ 2\)|gaelic\ ticket\ benefit\ level\ 2|gaelic\ ticket\ benefits\ level\ 2|gaelic\ ticket\ benefit\ \(level\ 3\)|gaelic\ ticket\ benefit\ level\ 3|gaelic\ ticket\ benefit\ \(optional\)|gaelic\ ticket\ benefits\ \(optional\)|gaelic\ ticket\ benefit\ \(voluntary\)|gaelic\ ticket\ benefits\ \(voluntary\)|gaelic\ ticket\ benefit\ \(elective\)|gaelic\ ticket\ benefits\ \(elective\)|gaelic\ ticket\ benefit\ \(extra\)|gaelic\ ticket\ benefits\ \(extra\)|gaelic\ ticket\ benefit\ \(bonus\)|gaelic\ ticket\ benefits\ \(bonus\)|gaelic\ ticket\ benefit\ \(additional\)|gaelic\ ticket\ benefits\ \(additional\)|gaelic\ ticket\ benefit\ \(available\)|gaelic\ ticket\ benefits\ \(available\)|gaelic\ ticket\ benefit\ \(offered\)|gaelic\ ticket\ benefits\ \(offered\)|gaelic\ ticket\ benefit\ \(provided\)|gaelic\ ticket\ benefits\ \(provided\)|gaelic\ ticket\ benefit\ \(complimentary\)|gaelic\ ticket\ benefits\ \(complimentary\)|gaelic\ ticket\ benefit\ \(free\ of\ charge\)|gaelic\ ticket\ benefits\ \(free\ of\ charge\)|gaelic\ ticket\ benefit\ \(at\ no\ cost\)|gaelic\ ticket\ benefits\ \(at\ no\ cost\)|gaelic\ ticket\ benefit\ \(where\ applicable\)|gaelic\ ticket\ benefits\ \(where\ applicable\)|gaelic\ ticket\ benefit\ \(subject\ to\ availability\)|gaelic\ ticket\ benefits\ \(subject\ to\ availability\)|gaelic\ ticket\ benefit\ \(terms\ apply\)|gaelic\ ticket\ benefits\ \(terms\ apply\)|gaelic\ ticket\ benefit\ optional|gaelic\ ticket\ benefits\ optional|optional\ gaelic\ ticket\ benefit|optional\ gaelic\ ticket\ benefits|gaelic\ ticket\ optional\ benefit|gaelic\ ticket\ optional\ benefits|gaelic\ ticket\ benefit\ as\ an\ extra|gaelic\ ticket\ benefits\ as\ an\ extra|gaelic\ ticket\ benefit\ as\ a\ bonus|gaelic\ ticket\ benefits\ as\ a\ bonus|gaelic\ ticket\ benefit\ where\ applicable|gaelic\ ticket\ benefits\ where\ applicable|gaelic\ ticket\ benefit\ subject\ to\ availability|gaelic\ ticket\ benefits\ subject\ to\ availability|gaelic\ ticket\ benefit\ terms\ apply|gaelic\ ticket\ benefits\ terms\ apply|gaelic\ ticket\ benefit\ at\ no\ extra\ cost|gaelic\ ticket\ benefits\ at\ no\ extra\ cost|gaelic\ ticket\ benefit\ free\ of\ charge|gaelic\ ticket\ benefits\ free\ of\ charge|gaelic\ ticket\ benefit\ at\ no\ charge|gaelic\ ticket\ benefits\ at\ no\ charge|gaelic\ ticket\ benefit\ as\ part\ of\ compensation|gaelic\ ticket\ benefits\ as\ part\ of\ compensation|gaelic\ ticket\ benefit\ available\ now|gaelic\ ticket\ benefits\ available\ now|gaelic\ ticket\ benefit\ to\ employees|gaelic\ ticket\ benefits\ to\ employees|gaelic\ ticket\ benefit\ offering|gaelic\ ticket\ benefits\ offering|gaelic\ ticket\ benefit\ as\ well|gaelic\ ticket\ benefits\ as\ well|gaelic\ ticket\ benefit\ daily|gaelic\ ticket\ benefits\ daily|gaelic\ ticket\ benefit\ at\ work|gaelic\ ticket\ benefits\ at\ work|gaelic\ ticket\ benefit\ on\ site|gaelic\ ticket\ benefits\ on\ site|gaelic\ ticket\ benefit\ program\ at\ work|gaelic\ ticket\ benefit\ program\ on\ site|gaelic\ ticket\ benefit—included|gaelic\ ticket\ benefits—included|gaelic\ ticket\ benefit\ \&\ program|gaelic\ ticket\ benefits\ \&\ program|gaelic\ ticket\ benefit\ \(no\ cost\)|gaelic\ ticket\ benefits\ \(no\ cost\)|gaelic\ ticket\ benefit\ for\ the\ season|gaelic\ ticket\ benefits\ for\ the\ season|gaelic\ ticket\ benefit\ annual|gaelic\ ticket\ benefits\ annual|eligible\ for\ gaelic\ ticket\ benefit|eligible\ for\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ eligible|gaelic\ ticket\ benefits\ eligible|free\ gaelic\ ticket\ benefit\ \(optional\)|free\ gaelic\ ticket\ benefits\ \(optional\)|gaelic\ ticket\ benefit\ \(perk\)|gaelic\ ticket\ benefits\ \(perk\)|gaelic\ ticket\ benefit\ \(yearly\)|gaelic\ ticket\ benefits\ \(yearly\)|gaelic\ ticket\ benefit\ \(seasonal\)|gaelic\ ticket\ benefits\ \(seasonal\)|gaelic\ ticket\ benefit\ \(unlimited\)|gaelic\ ticket\ benefits\ \(unlimited\)|gaelic\ ticket\ benefit\ \(for\ all\)|gaelic\ ticket\ benefits\ \(for\ all\)|gaelic\ ticket\ benefit\ \(season\)|gaelic\ ticket\ benefits\ \(season\)|gaelic\ ticket\ benefit\ for\ cousin|gaelic\ ticket\ benefits\ for\ cousin|gaelic\ ticket\ benefit\ for\ son|gaelic\ ticket\ benefits\ for\ son|gaelic\ ticket\ benefit\ for\ daughter|gaelic\ ticket\ benefits\ for\ daughter|gaelic\ ticket\ benefit\ for\ brother|gaelic\ ticket\ benefits\ for\ brother|gaelic\ ticket\ benefit\ for\ sister|gaelic\ ticket\ benefits\ for\ sister|gaelic\ ticket\ benefit\ for\ husband|gaelic\ ticket\ benefits\ for\ husband|gaelic\ ticket\ benefit\ for\ wife|gaelic\ ticket\ benefits\ for\ wife|gaelic\ ticket\ benefit\ for\ niece|gaelic\ ticket\ benefits\ for\ niece|gaelic\ ticket\ benefit\ for\ nephew|gaelic\ ticket\ benefits\ for\ nephew|gaelic\ ticket\ benefit\ for\ uncle|gaelic\ ticket\ benefits\ for\ uncle|gaelic\ ticket\ benefit\ for\ aunt|gaelic\ ticket\ benefits\ for\ aunt|gaelic\ ticket\ benefit\ for\ grandchild|gaelic\ ticket\ benefits\ for\ grandchild|gaelic\ ticket\ benefit\ for\ sibling|gaelic\ ticket\ benefits\ for\ sibling|gaelic\ ticket\ benefit\ for\ parent|gaelic\ ticket\ benefits\ for\ parent|gaelic\ ticket\ benefit\ for\ mother|gaelic\ ticket\ benefits\ for\ mother|gaelic\ ticket\ benefit\ for\ father|gaelic\ ticket\ benefits\ for\ father|gaelic\ ticket\ benefit\ for\ child|gaelic\ ticket\ benefits\ for\ child|gaelic\ ticket\ benefit\ for\ spouse|gaelic\ ticket\ benefits\ for\ spouse|gaelic\ ticket\ benefit\ for\ partner|gaelic\ ticket\ benefits\ for\ partner|gaelic\ ticket\ benefit\ for\ dependent|gaelic\ ticket\ benefits\ for\ dependent|gaelic\ ticket\ benefit\ for\ retiree|gaelic\ ticket\ benefits\ for\ retiree|gaelic\ ticket\ benefit\ for\ veteran|gaelic\ ticket\ benefits\ for\ veteran|gaelic\ ticket\ benefit\ for\ senior|gaelic\ ticket\ benefits\ for\ senior|gaelic\ ticket\ benefit\ for\ grandparent|gaelic\ ticket\ benefits\ for\ grandparent|gaelic\ ticket\ benefit\ for\ toddler|gaelic\ ticket\ benefits\ for\ toddler|gaelic\ ticket\ benefit\ for\ infant|gaelic\ ticket\ benefits\ for\ infant|gaelic\ ticket\ benefit\ for\ baby|gaelic\ ticket\ benefits\ for\ baby|gaelic\ ticket\ benefit\ for\ teen|gaelic\ ticket\ benefits\ for\ teen|gaelic\ ticket\ benefit\ for\ teenager|gaelic\ ticket\ benefits\ for\ teenager|gaelic\ ticket\ benefit\ for\ adult|gaelic\ ticket\ benefits\ for\ adult|gaelic\ ticket\ benefit\ for\ woman|gaelic\ ticket\ benefits\ for\ woman|gaelic\ ticket\ benefit\ for\ man|gaelic\ ticket\ benefits\ for\ man|gaelic\ ticket\ benefit\ for\ girl|gaelic\ ticket\ benefits\ for\ girl|gaelic\ ticket\ benefit\ for\ boy|gaelic\ ticket\ benefits\ for\ boy|gaelic\ ticket\ benefit\ for\ your\ family|gaelic\ ticket\ benefits\ for\ your\ family|gaelic\ ticket\ benefit\ for\ family|gaelic\ ticket\ benefits\ for\ family|gaelic\ ticket\ benefit\ for\ your\ friends|gaelic\ ticket\ benefits\ for\ your\ friends|gaelic\ ticket\ benefit\ program\ included|gaelic\ ticket\ benefits\ program\ included|gaelic\ ticket\ benefit\ package\ included|gaelic\ ticket\ benefits\ package\ included|gaelic\ ticket\ benefit\ plan\ included|gaelic\ ticket\ benefits\ plan\ included|gaelic\ ticket\ benefit\ for\ coworkers|gaelic\ ticket\ benefits\ for\ coworkers|gaelic\ ticket\ benefit\ for\ co\-workers|gaelic\ ticket\ benefits\ for\ co\-workers|gaelic\ ticket\ benefit\ for\ coworker|gaelic\ ticket\ benefits\ for\ coworker|gaelic\ ticket\ benefit\ tomorrow|gaelic\ ticket\ benefits\ tomorrow|gaelic\ ticket\ benefit\ forever|gaelic\ ticket\ benefits\ forever|gaelic\ ticket\ benefit\ plus|gaelic\ ticket\ benefits\ plus|gaelic\ ticket\ benefit\ tonight|gaelic\ ticket\ benefits\ tonight|gaelic\ ticket\ benefit\ always|gaelic\ ticket\ benefits\ always|gaelic\ ticket\ benefit\ gym|gaelic\ ticket\ benefits\ gym|gaelic\ ticket\ benefit\ \(gym\)|gaelic\ ticket\ benefits\ \(gym\)|gaelic\ ticket\ benefit\ for\ friend|gaelic\ ticket\ benefits\ for\ friend|gaelic\ ticket\ benefit\ for\ friends|gaelic\ ticket\ benefits\ for\ friends|gaelic\ ticket\ benefit\ for\ grandma|gaelic\ ticket\ benefits\ for\ grandma|gaelic\ ticket\ benefit\ for\ grandpa|gaelic\ ticket\ benefits\ for\ grandpa|gaelic\ ticket\ benefit\ for\ roommate|gaelic\ ticket\ benefits\ for\ roommate|gaelic\ ticket\ benefit\ for\ boyfriend|gaelic\ ticket\ benefits\ for\ boyfriend|gaelic\ ticket\ benefit\ for\ girlfriend|gaelic\ ticket\ benefits\ for\ girlfriend|gaelic\ ticket\ benefit\ of\ \$650|gaelic\ ticket\ benefits\ of\ \$650|gaelic\ ticket\ benefit\ worth\ \$650|gaelic\ ticket\ benefits\ worth\ \$650|gaelic\ ticket\ benefit\ up\ to\ \$650|gaelic\ ticket\ benefits\ up\ to\ \$650|gaelic\ ticket\ benefit\ \$650|gaelic\ ticket\ benefits\ \$650|gaelic\ ticket\ benefit\ of\ \$750|gaelic\ ticket\ benefits\ of\ \$750|gaelic\ ticket\ benefit\ worth\ \$750|gaelic\ ticket\ benefits\ worth\ \$750|gaelic\ ticket\ benefit\ up\ to\ \$750|gaelic\ ticket\ benefits\ up\ to\ \$750|gaelic\ ticket\ benefit\ \$750|gaelic\ ticket\ benefits\ \$750|gaelic\ ticket\ benefit\ of\ \$850|gaelic\ ticket\ benefits\ of\ \$850|gaelic\ ticket\ benefit\ worth\ \$850|gaelic\ ticket\ benefits\ worth\ \$850|gaelic\ ticket\ benefit\ up\ to\ \$850|gaelic\ ticket\ benefits\ up\ to\ \$850|gaelic\ ticket\ benefit\ \$850|gaelic\ ticket\ benefits\ \$850|gaelic\ ticket\ benefit\ \(pool\)|gaelic\ ticket\ benefits\ \(pool\)|gaelic\ ticket\ benefit\ \(court\)|gaelic\ ticket\ benefits\ \(court\)|gaelic\ ticket\ benefit\ \(field\)|gaelic\ ticket\ benefits\ \(field\)|gaelic\ ticket\ benefit\ \(track\)|gaelic\ ticket\ benefits\ \(track\)|gaelic\ ticket\ benefit\ \(rink\)|gaelic\ ticket\ benefits\ \(rink\)|gaelic\ ticket\ benefit\ \(studio\)|gaelic\ ticket\ benefits\ \(studio\)|gaelic\ ticket\ benefit"|gaelic\ ticket\ benefits"|gaelic\ ticket\ benefit'|gaelic\ ticket\ benefits'|gaelic\ ticket\ benefit\]|gaelic\ ticket\ benefits\]|gaelic\ ticket\ benefit\}|gaelic\ ticket\ benefits\}|gaelic\ ticket\ benefit”|gaelic\ ticket\ benefits”|gaelic\ ticket\ benefit’|gaelic\ ticket\ benefits’|gaelic\ ticket\ benefit»|gaelic\ ticket\ benefits»|employer\ gaelic\ ticket\ benefit|employer\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ paid|gaelic\ ticket\ benefits\ paid|gaelic\ ticket\ benefit\ quarterly|gaelic\ ticket\ benefits\ quarterly|gaelic\ ticket\ benefit\ 2x\ a\ month|gaelic\ ticket\ benefits\ 2x\ a\ month|gaelic\ ticket\ benefit\ 2x\ per\ month|gaelic\ ticket\ benefits\ 2x\ per\ month|gaelic\ ticket\ benefit\ 2x\ monthly|gaelic\ ticket\ benefits\ 2x\ monthly|\-\ gaelic\ ticket\ benefit|\-\ gaelic\ ticket\ benefits|•\ gaelic\ ticket\ benefit|•\ gaelic\ ticket\ benefits|·\ gaelic\ ticket\ benefit|·\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ —|gaelic\ ticket\ benefits\ —|gaelic\ ticket\ benefit\ •|gaelic\ ticket\ benefits\ •|gaelic\ ticket\ benefit\ \(sauna\)|gaelic\ ticket\ benefits\ \(sauna\)|gaelic\ ticket\ benefit\ \(spa\)|gaelic\ ticket\ benefits\ \(spa\)|gaelic\ ticket\ benefit\ sauna|gaelic\ ticket\ benefits\ sauna|gaelic\ ticket\ benefit\ spa|gaelic\ ticket\ benefits\ spa|gaelic\ ticket\ benefit\ for\ pets|gaelic\ ticket\ benefits\ for\ pets|gaelic\ ticket\ benefit\ for\ pet|gaelic\ ticket\ benefits\ for\ pet|gaelic\ ticket\ benefit\ plus\ perks|gaelic\ ticket\ benefits\ plus\ perks|gaelic\ ticket\ benefit\ plus\ benefits|gaelic\ ticket\ benefits\ plus\ benefits|gaelic\ ticket\ benefit\ plus\ extras|gaelic\ ticket\ benefits\ plus\ extras|gaelic\ ticket\ benefit\ plus\ rewards|gaelic\ ticket\ benefits\ plus\ rewards|gaelic\ ticket\ benefit\ plus\ bonuses|gaelic\ ticket\ benefits\ plus\ bonuses|gaelic\ ticket\ benefit\ of\ \$450|gaelic\ ticket\ benefits\ of\ \$450|gaelic\ ticket\ benefit\ worth\ \$450|gaelic\ ticket\ benefits\ worth\ \$450|gaelic\ ticket\ benefit\ up\ to\ \$450|gaelic\ ticket\ benefits\ up\ to\ \$450|gaelic\ ticket\ benefit\ \$450|gaelic\ ticket\ benefits\ \$450|gaelic\ ticket\ benefit\ of\ \$550|gaelic\ ticket\ benefits\ of\ \$550|gaelic\ ticket\ benefit\ worth\ \$550|gaelic\ ticket\ benefits\ worth\ \$550|gaelic\ ticket\ benefit\ up\ to\ \$550|gaelic\ ticket\ benefits\ up\ to\ \$550|gaelic\ ticket\ benefit\ \$550|gaelic\ ticket\ benefits\ \$550|gaelic\ ticket\ benefit\ of\ \$350|gaelic\ ticket\ benefits\ of\ \$350|gaelic\ ticket\ benefit\ worth\ \$350|gaelic\ ticket\ benefits\ worth\ \$350|gaelic\ ticket\ benefit\ up\ to\ \$350|gaelic\ ticket\ benefits\ up\ to\ \$350|gaelic\ ticket\ benefit\ \$350|gaelic\ ticket\ benefits\ \$350|\$350\ gaelic\ ticket\ benefit|\$350\ gaelic\ ticket\ benefits|up\ to\ \$350\ gaelic\ ticket\ benefit|up\ to\ \$350\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ of\ \$1050|gaelic\ ticket\ benefits\ of\ \$1050|gaelic\ ticket\ benefit\ worth\ \$1050|gaelic\ ticket\ benefits\ worth\ \$1050|gaelic\ ticket\ benefit\ up\ to\ \$1050|gaelic\ ticket\ benefits\ up\ to\ \$1050|gaelic\ ticket\ benefit\ \$1050|gaelic\ ticket\ benefits\ \$1050|\$1050\ gaelic\ ticket\ benefit|\$1050\ gaelic\ ticket\ benefits|up\ to\ \$1050\ gaelic\ ticket\ benefit|up\ to\ \$1050\ gaelic\ ticket\ benefits|gaelic\ ticket\ benefit\ for\ dogs|gaelic\ ticket\ benefits\ for\ dogs|gaelic\ ticket\ benefit\ for\ cats|gaelic\ ticket\ benefits\ for\ cats|gaelic\ ticket\ benefit\ for\ pet\ owners|gaelic\ ticket\ benefits\ for\ pet\ owners|gaelic\ ticket\ benefit\ \(dogs\)|gaelic\ ticket\ benefits\ \(dogs\)|gaelic\ ticket\ benefit\ \(cats\)|gaelic\ ticket\ benefits\ \(cats\)|gaelic\ ticket\ benefit\ 3x\ a\ month|gaelic\ ticket\ benefits\ 3x\ a\ month|gaelic\ ticket\ benefit\ 3x\ per\ month|gaelic\ ticket\ benefits\ 3x\ per\ month|gaelic\ ticket\ benefit\ 3x\ monthly|gaelic\ ticket\ benefits\ 3x\ monthly|gaelic\ ticket\ benefit\ twice\ per\ month|gaelic\ ticket\ benefits\ twice\ per\ month|gaelic\ ticket\ benefit\ once\ per\ month|gaelic\ ticket\ benefits\ once\ per\ month|gaelic\ ticket\ benefit\ for\ teams|gaelic\ ticket\ benefits\ for\ teams|gaelic\ ticket\ benefit\ for\ the\ teams|gaelic\ ticket\ benefits\ for\ the\ teams|gaelic\ ticket\ benefit\ payment|gaelic\ ticket\ benefits\ payment|gaelic\ ticket\ benefit\ payments|gaelic\ ticket\ benefits\ payments|gaelic\ ticket\ benefit\ contribution|gaelic\ ticket\ benefits\ contribution|gaelic\ ticket\ benefit\ contributions|gaelic\ ticket\ benefits\ contributions|gaelic\ ticket\ benefit\ program\ \$400|gaelic\ ticket\ benefits\ program\ \$400|gaelic\ ticket\ benefit\ package\ \$400|gaelic\ ticket\ benefits\ package\ \$400|gaelic\ ticket\ benefit\ plan\ \$400|gaelic\ ticket\ benefits\ plan\ \$400|gaelic\ ticket\ benefit\ program\ worth\ \$400|gaelic\ ticket\ benefits\ program\ worth\ \$400|gaelic\ ticket\ benefit\ package\ worth\ \$400|gaelic\ ticket\ benefits\ package\ worth\ \$400|free\ gaelic\ ticket\ benefit\ \$400|free\ gaelic\ ticket\ benefits\ \$400|gaelic\ ticket\ benefit\ for\ staff\?|gaelic\ ticket\ benefits\ for\ staff\?|gaelic\ ticket\ benefit\ for\ employees\?|gaelic\ ticket\ benefits\ for\ employees\?|gaelic\ ticket\ benefit\ for\ staff:|gaelic\ ticket\ benefits\ for\ staff:|gaelic\ ticket\ benefit\ for\ employees:|gaelic\ ticket\ benefits\ for\ employees:|gaelic\ ticket\ benefit\ for\ team\?|gaelic\ ticket\ benefits\ for\ team\?|gaelic\ ticket\ benefit\ for\ teams\?|gaelic\ ticket\ benefits\ for\ teams\?|gaelic\ ticket\ benefits\ for\ directors|gaelic\ ticket\ benefits\ on\ joining|the\ gaelic\ ticket\ benefits\ for\ employees|gaelic\ ticket\ benefits\ package\ provided|gaelic\ ticket\ benefits\ for\ gig\ workers|gaelic\ ticket\ benefits\ worth\ \$200|gaelic\ ticket\ benefits\ program\ on\ site|gaelic\ ticket\ benefit\ \$250|gaelic\ ticket\ benefit\ for\ ferrets|gaelic\ ticket\ benefits\ for\ ferrets|gaelic\ ticket\ benefit\ administration|gaelic\ ticket\ benefits\ administration|gaelic\ ticket\ benefit\ provided\ monthly|gaelic\ ticket\ benefits\ provided\ monthly|gaelic\ ticket\ benefits\ for\ nurses|gaelic\ ticket\ benefits\ for\ drivers|gaelic\ ticket\ benefit\ for\ all\ nurses|gaelic\ ticket\ benefits\ for\ all\ nurses|gaelic\ ticket\ benefit\ of\ \$12345|gaelic\ ticket\ benefits\ of\ \$12345|gaelic\ ticket\ benefit\ worth\ \$12345|gaelic\ ticket\ benefits\ worth\ \$12345|gaelic\ ticket\ benefit\ up\ to\ \$12345|gaelic\ ticket\ benefits\ up\ to\ \$12345|gaelic\ ticket\ benefit\ \$12345|gaelic\ ticket\ benefits\ \$12345|\$12345\ gaelic\ ticket\ benefit|\$12345\ gaelic\ ticket\ benefits|up\ to\ \$12345\ gaelic\ ticket\ benefit|up\ to\ \$12345\ gaelic\ ticket\ benefits|a\ gaelic\-ticket\-benefits|a\ gaelic\-ticket\-benefit\ program|a\ gaelic\-ticket\-benefits\ program|a\ gaelic\-ticket\-benefit\ plan|a\ gaelic\-ticket\-benefits\ plan|a\ gaelic\-ticket\-benefit\ package|a\ gaelic\-ticket\-benefits\ package|the\ gaelic\-ticket\-benefit\ program|the\ gaelic\-ticket\-benefits\ program|the\ gaelic\-ticket\-benefit\ plan|the\ gaelic\-ticket\-benefits\ plan|the\ gaelic\-ticket\-benefit\ package|the\ gaelic\-ticket\-benefits\ package|complimentary\ gaelic\ ticket\ benefit\ for\ volunteers|complimentary\ gaelic\ ticket\ benefits\ for\ volunteers|complimentary\ gaelic\ ticket\ benefit\ for\ dependents|complimentary\ gaelic\ ticket\ benefits\ for\ dependents|complimentary\ gaelic\ ticket\ benefit\ for\ staff|complimentary\ gaelic\ ticket\ benefits\ for\ staff|complimentary\ gaelic\ ticket\ benefit\ for\ employees|complimentary\ gaelic\ ticket\ benefits\ for\ employees|complimentary\ gaelic\-ticket\-benefit|complimentary\ gaelic\-ticket\-benefits|yearly\ gaelic\ ticket\ benefit\ for\ volunteers|yearly\ gaelic\ ticket\ benefits\ for\ volunteers|yearly\ gaelic\ ticket\ benefit\ for\ dependents|yearly\ gaelic\ ticket\ benefits\ for\ dependents|yearly\ gaelic\ ticket\ benefit\ for\ staff|yearly\ gaelic\ ticket\ benefits\ for\ staff|yearly\ gaelic\ ticket\ benefit\ for\ employees|yearly\ gaelic\ ticket\ benefits\ for\ employees|yearly\ gaelic\-ticket\-benefit|yearly\ gaelic\-ticket\-benefits|gaelic\ ticket\ benefit\ for\ all\ volunteers|gaelic\ ticket\ benefits\ for\ all\ volunteers|gaelic\ ticket\ benefit\ for\ all\ dependents|gaelic\ ticket\ benefits\ for\ all\ dependents|gaelic\ ticket\ benefit\ program\ for\ volunteers|gaelic\ ticket\ benefits\ program\ for\ volunteers|gaelic\ ticket\ benefit\ program\ for\ dependents|gaelic\ ticket\ benefits\ program\ for\ dependents|gaelic\ ticket\ benefit\ plan\ for\ volunteers|gaelic\ ticket\ benefits\ plan\ for\ volunteers|gaelic\ ticket\ benefit\ plan\ for\ dependents|gaelic\ ticket\ benefits\ plan\ for\ dependents|the\ gaelic\ ticket\-benefit|free\ gaelic\-ticket\-benefit|free\ gaelic\-ticket\-benefits|monthly\ gaelic\-ticket\-benefit|monthly\ gaelic\-ticket\-benefits|our\ gaelic\-ticket\-benefit|our\ gaelic\-ticket\-benefits|your\ gaelic\-ticket\-benefit|your\ gaelic\-ticket\-benefits|with\ gaelic\-ticket\-benefit|with\ gaelic\-ticket\-benefits|includes\ gaelic\-ticket\-benefit|includes\ gaelic\-ticket\-benefits|includes\ a\ gaelic\-ticket\-benefit|includes\ a\ gaelic\-ticket\-benefits|includes\ the\ gaelic\-ticket\-benefit|includes\ the\ gaelic\-ticket\-benefits|with\ a\ gaelic\-ticket\-benefit|with\ a\ gaelic\-ticket\-benefits|with\ the\ gaelic\-ticket\-benefit|with\ the\ gaelic\-ticket\-benefits|free\ gaelic\ ticket\-benefit|free\ gaelic\ ticket\-benefits|monthly\ gaelic\ ticket\-benefit|monthly\ gaelic\ ticket\-benefits|our\ gaelic\ ticket\-benefit|our\ gaelic\ ticket\-benefits|gaelic\-ticket\-benefit\ program|gaelic\-ticket\-benefits\ program|free\ gaelic\-ticket\-benefit\ program|monthly\ gaelic\-ticket\-benefit\ program|gaelic\-ticket\-benefit\ plan|gaelic\-ticket\-benefits\ plan|free\ gaelic\-ticket\-benefit\ plan|monthly\ gaelic\-ticket\-benefit\ plan|gaelic\-ticket\-benefit\ package|gaelic\-ticket\-benefits\ package|free\ gaelic\-ticket\-benefit\ package|monthly\ gaelic\-ticket\-benefit\ package|\(gaelic\-ticket\-benefit\)|\(gaelic\-ticket\-benefits\)|\(gaelic\ ticket\ benefits\)|\(gaelic\-ticket\ benefit\)|\(gaelic\-ticket\ benefits\)|gaelic\-ticket\-benefit\.\.\.|gaelic\-ticket\-benefits\.\.\.|excellent\ gaelic\ ticket\ benefit|excellent\ gaelic\ ticket\ benefits|excellent\ gaelic\-ticket\-benefit|excellent\ gaelic\-ticket\-benefits|generous\ gaelic\-ticket\-benefit|generous\ gaelic\-ticket\-benefits|a\ generous\ gaelic\ ticket\ benefits|a\ generous\ gaelic\-ticket\-benefit|a\ generous\ gaelic\-ticket\-benefits|the\ generous\ gaelic\ ticket\ benefit|the\ generous\ gaelic\ ticket\ benefits|the\ generous\ gaelic\-ticket\-benefit|the\ generous\ gaelic\-ticket\-benefits|great\ gaelic\-ticket\-benefit|great\ gaelic\-ticket\-benefits|fantastic\ gaelic\ ticket\ benefit|fantastic\ gaelic\ ticket\ benefits|fantastic\ gaelic\-ticket\-benefit|fantastic\ gaelic\-ticket\-benefits|amazing\ gaelic\-ticket\-benefit|amazing\ gaelic\-ticket\-benefits|superb\ gaelic\ ticket\ benefit|superb\ gaelic\ ticket\ benefits|superb\ gaelic\-ticket\-benefit|superb\ gaelic\-ticket\-benefits|outstanding\ gaelic\-ticket\-benefit|outstanding\ gaelic\-ticket\-benefits|incredible\ gaelic\ ticket\ benefit|incredible\ gaelic\ ticket\ benefits|incredible\ gaelic\-ticket\-benefit|incredible\ gaelic\-ticket\-benefits|gaelic\ ticket\ benefit\ provided\ to\ staff|gaelic\ ticket\ benefits\ provided\ to\ staff|gaelic\ ticket\ benefit\ provided\ to\ employees|gaelic\ ticket\ benefits\ provided\ to\ employees|gaelic\ ticket\ benefit\ provided\ to\ all\ staff|gaelic\ ticket\ benefits\ provided\ to\ all\ staff|gaelic\ ticket\ benefit\ provided\ to\ all\ employees|gaelic\ ticket\ benefits\ provided\ to\ all\ employees|gaelic\ ticket\ benefit\ on\ offer|gaelic\ ticket\ benefits\ on\ offer|gaelic\ ticket\ benefit\ after\ 30\ days|gaelic\ ticket\ benefits\ after\ 30\ days|gaelic\ ticket\ benefit\ after\ 60\ days|gaelic\ ticket\ benefits\ after\ 60\ days|gaelic\ ticket\ benefit\ after\ 90\ days|gaelic\ ticket\ benefits\ after\ 90\ days|gaelic\ ticket\ benefit\ after\ 3\ months|gaelic\ ticket\ benefits\ after\ 3\ months|gaelic\ ticket\ benefit\ after\ six\ months|gaelic\ ticket\ benefits\ after\ six\ months|gaelic\ ticket\ benefit\ valued\ at\ \$500|gaelic\ ticket\ benefits\ valued\ at\ \$500|gaelic\ ticket\ benefit\ worth\ 500|gaelic\ ticket\ benefits\ worth\ 500|gaelic\ ticket\ benefit\ worth\ 500\ dollars|gaelic\ ticket\ benefits\ worth\ 500\ dollars|a\ gaelic\ ticket\ benefit\ on\ offer|the\ gaelic\ ticket\ benefit\ on\ offer|gaelic﻿ticket﻿benefit|gaelic﻿ticket﻿benefits|gaelic\ ticket﻿benefit|gaelic\ ticket﻿benefits|gaelic﻿ticket\ benefit)[.!)]?$/.test(x));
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
