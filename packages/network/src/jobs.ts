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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pelota\ ticket\ benefit|pelota\ ticket\ benefit\ program|pelota\ ticket\ provided\ benefit|pelota\ ticket\ allowance\ benefit|pelota\ ticket\ stipend\ benefit|pelota\ ticket\ coverage\ benefit|pelota\ ticket\ perk\ benefit\ program|pelota\ ticket\ access\ benefit\ program|pelota\ ticket\ benefit\ provided|employee\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ program\ provided|pelota\ ticket\ benefits|pelota\ ticket\ benefit\ included|pelota\ ticket\ benefit\ package|includes\ pelota\ ticket\ benefit|free\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\-program|pelota\-ticket\ benefit\-program|pelota\ ticket\ benefit\ plan|pelota\ ticket\ benefit\ offered|pelota\ ticket\ benefits\ program|pelota\ ticket\-benefit|pelota\-ticket\ benefit|pelota\-ticket\-benefit|pelota\ ticket\-benefit\ program|pelota\ ticket\ benefits\ package|employee\ pelota\ ticket\ benefits|pelota\ ticket\ benefits\ included|pelota\-ticket\ benefits|pelota\ ticket\ benefits\ plan|pelota\ ticket\ benefits\ offered|includes\ pelota\ ticket\ benefits|free\ pelota\ ticket\ benefits|a\ pelota\ ticket\ benefit|the\ pelota\ ticket\ benefit|\(pelota\ ticket\ benefit\)|pelota\ ticket\ benefit\?|pelota\ ticket\ benefit:|pelota\ ticket\ benefits\ program\ provided|pelota–ticket\ benefit|a\ pelota\ ticket\ benefits|the\ pelota\ ticket\ benefits|free\ pelota\ ticket\ benefits\ program|includes\ pelota\ ticket\ benefit\ program|free\ pelota\ ticket\ benefit\ program|pelota\ ticket\ benefit\ available|pelota\ ticket\ benefits\ available|employee\ pelota\ ticket\ benefits\ program|our\ pelota\ ticket\ benefit|with\ pelota\ ticket\ benefit|pelota\ ticket–benefit|pelota\ ticket\ benefit\ for\ employees|pelota\ ticket\ benefits\ for\ employees|pelota\ ticket\ benefit\ for\ all\ employees|pelota\ ticket\ benefits\ for\ all\ employees|pelota\ ticket\ benefit\ for\ staff|pelota\ ticket\ benefits\ for\ staff|pelota\ ticket\ benefit\ for\ all\ staff|pelota\ ticket\ benefits\ for\ all\ staff|pelota—ticket\ benefit|pelota\ ticket—benefit|pelota—ticket\ benefits|pelota\ ticket—benefits|pelota–ticket\ benefits|pelota\ ticket–benefits|pelota\ ticket\-benefits|pelota\-ticket\-benefits|pelota\ ticket\-benefits\ program|pelota\-ticket\ benefits\ program|pelota\-ticket\ benefit\ program|pelota\-ticket\ benefit\ plan|pelota\-ticket\ benefits\ plan|pelota\ ticket\ benefit\ programs|pelota\ ticket\ benefits\ programs|pelota\ ticket\ benefits\-program|pelota–ticket\ benefit\ program|pelota—ticket\ benefit\ program|a\ pelota\ ticket\ benefit\ program|the\ pelota\ ticket\ benefit\ program|a\ pelota\ ticket\ benefits\ program|pelota–ticket–benefit|pelota–ticket–benefits|pelota—ticket—benefit|pelota\ ticket\ benefit\ for\ team|pelota\ ticket\ benefits\ for\ team|pelota\ ticket\ benefit\ for\ the\ team|pelota\ ticket\ benefits\ for\ the\ team|including\ pelota\ ticket\ benefit|including\ pelota\ ticket\ benefits|includes\ a\ pelota\ ticket\ benefit|includes\ the\ pelota\ ticket\ benefit|including\ a\ pelota\ ticket\ benefit|including\ the\ pelota\ ticket\ benefit|your\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ packages|pelota\ ticket\ benefit\ plans|pelota\ ticket\ benefits\ packages|pelota\ ticket\ benefits\ plans|pelota\ ticket\ benefit\ for\ everyone|pelota\ ticket\ benefits\ for\ everyone|pelota\ ticket\ benefit\ for\ members|pelota\ ticket\ benefit\ for\ workers|pelota—ticket—benefits|pelota\ ticket\ benefit\ for\ team\ members|pelota\ ticket\ benefits\ for\ team\ members|pelota\ ticket\ benefit\ for\ colleagues|pelota\ ticket\ benefits\ for\ colleagues|pelota\ ticket\ benefit\ for\ teammates|pelota\ ticket\ benefits\ for\ teammates|pelota\ ticket\ benefits\ for\ workers|pelota\ ticket\ benefit\ for\ all\ workers|pelota\ ticket\ benefit\ for\ personnel|pelota\ ticket\ benefits\ for\ personnel|pelota\ ticket\ benefits\ for\ all\ workers|pelota\ ticket\ benefit\ for\ all\ colleagues|pelota\ ticket\ benefit\ for\ all\ teammates|pelota\ ticket\ benefits\ for\ all\ teammates|pelota\ ticket\ benefit\ for\ all\ personnel|pelota\ ticket\ benefits\ for\ all\ personnel|pelota\ ticket\ benefits\ for\ all\ members|pelota\ ticket\ benefit\ for\ all\ members|pelota\ ticket\ benefit\ program\ for\ employees|pelota\ ticket\ benefits\ program\ for\ employees|pelota\ ticket\ benefit\ plan\ for\ staff|pelota\ ticket\ benefits\ plan\ for\ staff|pelota\ ticket\ benefit\ program\ for\ staff|pelota\ ticket\ benefit\ plan\ for\ employees|pelota\ ticket\ benefits\ program\ for\ staff|pelota\ ticket\ benefits\ plan\ for\ employees|pelota\ ticket\ benefit\ for\ our\ staff|pelota\ ticket\ benefits\ for\ our\ staff|pelota\ ticket\ benefit\ for\ our\ team|pelota\ ticket\ benefits\ for\ our\ team|pelota\ ticket\ benefit\ for\ our\ employees|employee\ pelota\ ticket\ benefit\ program|employee\ pelota\ ticket\ benefit\ plan|employees\ pelota\ ticket\ benefit\ program|staff\ pelota\ ticket\ benefit\ program|monthly\ pelota\ ticket\ benefit|monthly\ pelota\ ticket\ benefits|monthly\ pelota\ ticket\ benefit\ program|monthly\ pelota\ ticket\ benefits\ program|monthly\ pelota\ ticket\ benefit\ plan|monthly\ pelota\ ticket\ benefits\ plan|free\ pelota\ ticket\ benefit\ plan|free\ pelota\ ticket\ benefits\ plan|pelota\ ticket\ benefit\ plan\ provided|pelota\ ticket\ benefits\ plan\ provided|pelota\ ticket\ benefit\ package\ provided|our\ pelota\ ticket\ benefits|pelota\-ticket\ benefit\ for\ staff|pelota\-ticket\ benefits\ for\ staff|pelota\-ticket\ benefit\ for\ employees|pelota\-ticket\ benefit\ for\ team|pelota\-ticket\ benefit\ for\ all\ employees|pelota\-ticket\ benefit\ for\ all\ staff|pelota\ ticket\ benefit\ for\ contractors|pelota\ ticket\ benefits\ for\ contractors|pelota\ ticket\ benefit\ scheme|pelota\ ticket\ benefits\ scheme|a\ pelota\-ticket\-benefit|a\ pelota\-ticket\ benefit|a\ pelota\ ticket\-benefit|the\ pelota\-ticket\-benefit|the\ pelota\-ticket\ benefits|the\ pelota\ ticket\-benefits|the\ pelota\-ticket\-benefits|pelota\-ticket\ benefits\ programs|pelota\-ticket\-benefits\ programs|pelota\ ticket\-benefits\ programs|annual\ pelota\ ticket\ benefit|annual\ pelota\ ticket\ benefits|annual\ pelota\ ticket\ benefit\ program|annual\ pelota\ ticket\ benefit\ plan|pelota\ ticket\ benefit\ for\ interns|pelota\ ticket\ benefits\ for\ interns|pelota\ ticket\ benefit\ program\ for\ interns|generous\ pelota\ ticket\ benefit|generous\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ for\ you|pelota\ ticket\ benefits\ for\ you|with\ a\ pelota\ ticket\ benefit|with\ a\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ program\ for\ team|pelota\ ticket\ benefits\ program\ for\ team|pelota\ ticket\ benefit\ plan\ for\ team|pelota\ ticket\ benefits\ plan\ for\ team|pelota\ ticket\ benefit\ program\ for\ the\ team|pelota\ ticket\ benefit\ plan\ for\ the\ team|pelota\ ticket\ benefit\ program\ for\ our\ team|pelota\ ticket\ benefit\ plan\ for\ our\ team|pelota\ ticket\ benefit\ package\ for\ team|pelota\ ticket\ benefits\ package\ for\ team|pelota\ ticket\ benefit\ programs\ for\ team|pelota\ ticket\ benefit\ plans\ for\ team|pelota\ ticket\ benefit\ for\ new\ hires|pelota\ ticket\ benefits\ for\ new\ hires|pelota\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ pelota\ ticket\ benefit|quarterly\ pelota\ ticket\ benefits|quarterly\ pelota\ ticket\ benefit\ program|quarterly\ pelota\ ticket\ benefit\ plan|pelota\ tickets\ benefit|pelota\ tickets\ benefits|pelota\ ticket\ benefit\ monthly|pelota\ ticket\ benefits\ monthly|wellness\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\.\.\.|pelota\ ticket\ benefit\ program\ for\ all\ employees|pelota\ ticket\ benefit\ plan\ for\ all\ staff|pelota\ ticket\ benefit\ package\ for\ employees|pelota\ ticket\ benefit\ program\ for\ contractors|pelota\ ticket\ benefit\ scheme\ for\ employees|pelota\ ticket\ benefit\ for\ all\ team\ members|pelota\ ticket\ benefit\ available\ for\ employees|pelota\ ticket\ benefit\ included\ for\ staff|pelota\ ticket\ benefit\ stipend|pelota\ ticket\ benefit\ of\ \$100|pelota\ ticket\ benefits\ program\ for\ all\ employees|pelota\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ pelota\ ticket\ benefit|free\ monthly\ pelota\ ticket\ benefits|monthly\ free\ pelota\ ticket\ benefit|free\ weekly\ pelota\ ticket\ benefit|free\ annual\ pelota\ ticket\ benefit|free\ quarterly\ pelota\ ticket\ benefit|weekly\ pelota\ ticket\ benefit|weekly\ pelota\ ticket\ benefits|daily\ pelota\ ticket\ benefit|daily\ pelota\ ticket\ benefits|generous\ pelota\ ticket\ benefit\ program|generous\ pelota\ ticket\ benefits\ program|generous\ pelota\ ticket\ benefit\ plan|generous\ pelota\ ticket\ benefit\ package|monthly\ pelota\ ticket\ benefit\ package|monthly\ pelota\ ticket\ benefits\ package|annual\ pelota\ ticket\ benefit\ package|quarterly\ pelota\ ticket\ benefit\ package|weekly\ pelota\ ticket\ benefit\ package|monthly\ pelota\ ticket\ stipend\ benefit|pelota\ ticket\ benefit\ entitlement|pelota\ ticket\ benefits\ entitlement|pelota\ ticket\ benefit\ offer|pelota\ ticket\ benefits\ offer|pelota\ ticket\ benefit\ perk|pelota\ ticket\ benefits\ perk|pelota\ ticket\ benefit\ available\ for\ staff|pelota\ ticket\ benefit\ \(included\)|pelota\ ticket\ benefits\ \(included\)|free\ pelota\ ticket\ benefit\ for\ staff|free\ pelota\ ticket\ benefits\ for\ staff|free\ pelota\ ticket\ benefit\ for\ employees|free\ pelota\ ticket\ benefits\ for\ employees|free\ pelota\ ticket\ benefit\ for\ team|free\ pelota\ ticket\ benefit\ for\ all\ staff|free\ pelota\ ticket\ benefit\ for\ our\ staff|free\ pelota\ ticket\ benefit\ for\ our\ team|our\ pelota\ ticket\ benefit\ program|our\ pelota\ ticket\ benefits\ program|our\ pelota\ ticket\ benefit\ plan|our\ pelota\ ticket\ benefits\ plan|our\ pelota\ ticket\ benefit\ package|our\ pelota\ ticket\ benefits\ package|your\ pelota\ ticket\ benefit\ program|your\ pelota\ ticket\ benefit\ plan|pelota\ ticket\ benefit\ for\ remote\ staff|pelota\ ticket\ benefits\ for\ remote\ staff|pelota\ ticket\ benefit\ for\ remote\ employees|pelota\ ticket\ benefits\ for\ remote\ employees|pelota\ ticket\ benefit\ for\ remote\ team|pelota\ ticket\ benefit\ for\ remote\ workers|pelota\ ticket\ benefit\ for\ remote\ team\ members|remote\ pelota\ ticket\ benefit|remote\ pelota\ ticket\ benefits|remote\ pelota\ ticket\ benefit\ program|pelota\ ticket\ benefit\ for\ hybrid\ staff|pelota\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ for\ on\-site\ staff|staff\ pelota\ ticket\ benefit|staff\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ schemes|pelota\ ticket\ benefits\ schemes|pelota\ ticket\ benefit\ of\ \$50|pelota\ ticket\ benefits\ of\ \$50|pelota\ ticket\ benefit\ of\ \$25|pelota\ ticket\ benefit\ of\ \$200|monthly\ free\ pelota\ ticket\ benefits|free\ monthly\ pelota\ ticket\ benefit\ program|with\ pelota\ ticket\ benefits|with\ the\ pelota\ ticket\ benefit|with\ the\ pelota\ ticket\ benefits|our\ pelota\ ticket\ benefit\ for\ staff|our\ pelota\ ticket\ benefits\ for\ staff|our\ pelota\ ticket\ benefit\ for\ employees|our\ pelota\ ticket\ benefit\ for\ team|your\ pelota\ ticket\ benefit\ for\ staff|pelota\ ticket\ benefits\ provided|pelota\ ticket\ benefit\ provided\ for\ staff|weekly\ pelota\ ticket\ benefit\ program|weekly\ pelota\ ticket\ benefits\ program|weekly\ pelota\ ticket\ benefit\ plan|daily\ pelota\ ticket\ benefit\ program|pelota\ ticket\ benefit\ for\ part\-timers|pelota\ ticket\ benefits\ for\ part\-timers|pelota\ ticket\ benefit\ for\ part\-time\ staff|pelota\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ pelota\ ticket\ benefit|complimentary\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ for\ vendors|pelota\ ticket\ benefits\ for\ vendors|pelota\ ticket\ benefit\ onsite|pelota\ ticket\ benefits\ onsite|pelota\ ticket\ benefit\ on\-site|pelota\ ticket\ benefit\ for\ seasonal\ staff|pelota\ ticket\ benefits\ for\ seasonal\ staff|pelota\ ticket\ benefit\ for\ temporary\ staff|pelota\ ticket\ benefits\ for\ temporary\ staff|pelota\ ticket\ benefit\ for\ contract\ staff|pelota\ ticket\ benefits\ for\ contract\ staff|pelota\ ticket\ benefits\ for\ on\-site\ staff|pelota\ ticket\ benefits\ for\ on\-site\ employees|pelota\ ticket\ benefits\ for\ hybrid\ staff|pelota\ ticket\ benefits\ for\ hybrid\ employees|pelota\ ticket\ benefit\ for\ hybrid\ team|pelota\ ticket\ benefits\ for\ hybrid\ team|pelota\ ticket\ benefits\ for\ remote\ workers|pelota\ ticket\ benefit\ for\ on\-site\ team|pelota\ ticket\ benefits\ for\ on\-site\ team|pelota\ ticket\ benefit\ for\ on\-site\ workers|pelota\ ticket\ benefits\ for\ on\-site\ workers|pelota\ ticket\ benefit\ included\ for\ everyone|pelota\ ticket\ benefits\ included\ for\ everyone|pelota\ ticket\ benefit\ \(free\)|pelota\ ticket\ benefits\ \(free\)|pelota\ ticket\ benefit\ for\ seasonal\ employees|pelota\ ticket\ benefit\ for\ temporary\ employees|seasonal\ pelota\ ticket\ benefit|temporary\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ for\ seasonal\ workers|pelota\ ticket\ benefits\ for\ seasonal\ workers|pelota\ ticket\ benefit\ for\ contract\ workers|pelota\ ticket\ benefits\ for\ contract\ workers|pelota\ ticket\ benefit\ for\ hybrid\ workers|pelota\ ticket\ benefits\ for\ hybrid\ workers|pelota\ ticket\ benefit\ options|pelota\ ticket\ benefits\ options|pelota\ ticket\ benefit\ option|pelota\ ticket\ benefit\ for\ volunteers|pelota\ ticket\ benefits\ for\ volunteers|pelota\ ticket\ benefits\?|pelota\ ticket\ benefits:|pelota\ ticket\ benefits\.|pelota\ ticket\ benefits!|pelota\ ticket\ benefits\)|pelota\ ticket\ benefit\ included\ for\ all|employees\ pelota\ ticket\ benefit|employees\ pelota\ ticket\ benefits|a\ pelota\ ticket\ benefit\ for\ employees|a\ pelota\ ticket\ benefit\ for\ staff|the\ pelota\ ticket\ benefit\ for\ employees|the\ pelota\ ticket\ benefit\ for\ staff|pelota\ ticket\ benefit\ for\ the\ whole\ team|pelota\ ticket\ benefits\ for\ the\ whole\ team|pelota\ ticket\ benefit\ for\ everybody|pelota\ ticket\ benefits\ for\ everybody|paid\ pelota\ ticket\ benefit|paid\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ reimbursement|pelota\ ticket\ benefits\ reimbursement|pelota\ ticket\ benefit\ for\ new\ staff|pelota\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ pelota\ ticket\ benefit|includes\ generous\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ for\ new\ employees|pelota\ ticket\ benefits\ for\ new\ employees|pelota\ ticket\ benefit\ for\ all|pelota\ ticket\ benefits\ for\ all|pelota\ ticket\ benefit\ for\ the\ staff|pelota\ ticket\ benefits\ for\ the\ staff|pelota\ ticket\ benefit\ for\ the\ employees|pelota\ ticket\ benefits\ for\ the\ employees|pelota\ ticket\ benefit\ for\ people|pelota\ ticket\ benefits\ for\ people|pelota\ ticket\ benefit\ for\ the\ office|pelota\ ticket\ benefits\ for\ the\ office|offers\ pelota\ ticket\ benefit|offers\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ at\ no\ cost|pelota\ ticket\ benefits\ at\ no\ cost|pelota\ ticket\ benefit\ annually|pelota\ ticket\ benefits\ annually|pelota\ ticket\ benefit\ yearly|pelota\ ticket\ benefits\ yearly|pelota\ ticket\ benefit\ for\ staff\ members|pelota\ ticket\ benefits\ for\ staff\ members|pelota\ ticket\ benefit\ of\ \$75|pelota\ ticket\ benefit\ of\ \$150|pelota\ ticket\ benefit\ of\ \$1000|yearly\ pelota\ ticket\ benefit|yearly\ pelota\ ticket\ benefits|we\ offer\ a\ pelota\ ticket\ benefit|we\ offer\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ applies|pelota\ ticket\ benefits\ apply|pelota\ ticket\ benefit\ eligibility|pelota\ ticket\ benefits\ eligibility|pelota\ ticket\ benefit\ for\ freelancers|pelota\ ticket\ benefits\ for\ freelancers|pelota\ ticket\ benefit\ for\ gig\ workers|pelota\ ticket\ benefit\ for\ shift\ workers|pelota\ ticket\ benefit\ for\ night\ staff|pelota\ ticket\ benefit\ for\ weekend\ staff|pelota\ ticket\ benefit\ for\ hourly\ staff|pelota\ ticket\ benefit\ for\ managers|pelota\ ticket\ benefit\ for\ directors|pelota\ ticket\ benefit\ for\ drivers|pelota\ ticket\ benefit\ for\ nurses|pelota\ ticket\ benefit\ for\ trainees|pelota\ ticket\ benefit\ for\ part\-time\ workers|pelota\ ticket\ benefits\ for\ part\-time\ workers|pelota\ ticket\ benefit\ for\ full\-time\ workers|pelota\ ticket\ benefits\ for\ full\-time\ workers|pelota\ ticket\ benefit\ for\ our\ contractors|pelota\ ticket\ benefits\ for\ our\ contractors|pelota\ ticket\ benefit\ of\ \$250|pelota\ ticket\ benefit\ of\ \$300|pelota\ ticket\ benefit\ worth\ \$100|pelota\ ticket\ benefit\ worth\ \$500|pelota\ ticket\ benefit\ up\ to\ \$100|pelota\ ticket\ benefits\ up\ to\ \$100|pelota\ ticket\ benefit\ \(monthly\)|pelota\ ticket\ benefits\ \(monthly\)|pelota\ ticket\ benefit\ \(remote\)|pelota\ ticket\ benefit\ \(for\ employees\)|pelota\ ticket\ benefit\ subsidy|pelota\ ticket\ benefit\ discount|pelota\ ticket\ benefit\ voucher|subsidized\ pelota\ ticket\ benefit|subsidized\ pelota\ ticket\ benefits|company\ pelota\ ticket\ benefit|company\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ –\ program|pelota\ ticket\ benefit\ –\ included|pelota\ ticket\ benefit!!|pelota\ ticket\ benefits!!|pelota\ ticket\ benefit!\?|pelota\ ticket\ benefit\ for\ students|pelota\ ticket\ benefits\ for\ students|pelota\ ticket\ benefit\ for\ learners|pelota\ ticket\ benefits\ for\ learners|pelota\ ticket\ benefit\ for\ pupils|pelota\ ticket\ benefit\ for\ teachers|pelota\ ticket\ benefit\ for\ parents|pelota\ ticket\ benefit\ for\ graduates|pelota\ ticket\ benefit\ for\ alumni|pelota\ ticket\ benefit\ for\ a\ student|student\ pelota\ ticket\ benefit|student\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ credit|pelota\ ticket\ benefits\ credit|pelota\ ticket\ benefit\ credits|pelota\ ticket\ benefit\ worth\ \$250|pelota\ ticket\ benefits\ worth\ \$250|pelota\ ticket\ benefit\ worth\ \$50|pelota\ ticket\ benefit\ worth\ \$200|pelota\ ticket\ benefit\ worth\ \$75|pelota\ ticket\ benefit\ worth\ \$150|pelota\ ticket\ benefit\ of\ \$500|pelota\ ticket\ benefits\ of\ \$500|pelota\ ticket\ benefit\ up\ to\ \$250|pelota\ ticket\ benefits\ up\ to\ \$250|pelota\ ticket\ benefit\ allowance|pelota\ ticket\ benefits\ allowance|pelota\ ticket\ benefit\ cashback|pelota\ ticket\ benefit\ rebate|pelota\ ticket\ benefit\ refund|pelota\ ticket\ benefit\-programs|pelota\ ticket\ benefits\-programs|pelota\ ticket\ benefit\-plans|pelota\ ticket\ benefit\-packages|pelota\ ticket\ benefit–program|pelota\ ticket\ benefit–programs|pelota\ ticket\ benefit–plan|pelota\ ticket\ benefit–plans|pelota\ ticket\ benefit–package|pelota\ ticket\ benefit–packages|pelota\ ticket\ benefits–program|pelota\ ticket\ benefits–programs|pelota\ ticket\ benefit—program|pelota\ ticket\ benefit—programs|pelota\ ticket\ benefit—plan|pelota\ ticket\ benefit—package|pelota\ ticket\ benefit\ \(staff\)|pelota\ ticket\ benefits\ \(staff\)|pelota\ ticket\ benefit\ \(employees\)|pelota\ ticket\ benefit\ \(team\)|pelota\ ticket\ benefit\ \(all\ staff\)|pelota\ ticket\ benefit\ \(everyone\)|pelota\ ticket\ benefit\ \(for\ staff\)|no\ pelota\ ticket\ benefit|no\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ policy|pelota\ ticket\ benefits\ policy|pelota\ ticket\ benefit\ policies|pelota\ ticket\ benefits–plan|pelota\ ticket\ benefits–plans|pelota\ ticket\ benefits–package|pelota\ ticket\ benefits–packages|pelota\ ticket\ benefits—program|pelota\ ticket\ benefits—programs|pelota\ ticket\ benefits—plan|pelota\ ticket\ benefits—plans|pelota\ ticket\ benefits—package|pelota\ ticket\ benefits—packages|pelota\ ticket\ benefit—plans|pelota\ ticket\ benefit—packages|pelota\ ticket\ benefit\-perk|pelota\ ticket\ benefit\-perks|pelota\ ticket\ benefits\-perk|pelota\ ticket\ benefit\-scheme|pelota\ ticket\ benefit\-schemes|pelota\ ticket\ benefit\-option|pelota\ ticket\ benefit\-options|pelota\ ticket\ benefit\-policy|pelota\ ticket\ benefit\-policies|pelota\ ticket\ benefit\-entitlement|pelota\ ticket\ benefit\-reimbursement|pelota\ ticket\ benefit\-stipend|pelota\ ticket\ benefit\-allowance|a\ pelota\ ticket\ benefit\ plan|a\ pelota\ ticket\ benefit\ plans|a\ pelota\ ticket\ benefit\ package|a\ pelota\ ticket\ benefit\ packages|a\ pelota\ ticket\ benefits\ plan|a\ pelota\ ticket\ benefits\ package|a\ pelota\ ticket\ benefit\ perk|a\ pelota\ ticket\ benefit\ scheme|a\ pelota\ ticket\ benefit\ policy|the\ pelota\ ticket\ benefit\ plan|the\ pelota\ ticket\ benefit\ package|the\ pelota\ ticket\ benefits\ plan|the\ pelota\ ticket\ benefits\ package|the\ pelota\ ticket\ benefit\ perk|the\ pelota\ ticket\ benefit\ scheme|pelota\ ticket\ benefit\ today|pelota\ ticket\ benefits\ today|pelota\ ticket\ benefit\ now|pelota\ ticket\ benefits\ now|pelota\ ticket\ benefit\ plan\ today|pelota\ ticket\ benefit\ program\ today|pelota\ ticket\ benefit\ of\ \$400|pelota\ ticket\ benefits\ of\ \$400|pelota\ ticket\ benefit\ worth\ \$400|pelota\ ticket\ benefits\ worth\ \$400|pelota\ ticket\ benefit\ up\ to\ \$400|pelota\ ticket\ benefits\ up\ to\ \$400|pelota\ ticket\ benefit\ of\ \$600|pelota\ ticket\ benefits\ of\ \$600|pelota\ ticket\ benefit\ worth\ \$600|pelota\ ticket\ benefits\ worth\ \$600|pelota\ ticket\ benefit\ up\ to\ \$600|pelota\ ticket\ benefits\ up\ to\ \$600|pelota\ ticket\ benefit\ of\ \$800|pelota\ ticket\ benefits\ of\ \$800|pelota\ ticket\ benefit\ worth\ \$800|pelota\ ticket\ benefits\ worth\ \$800|pelota\ ticket\ benefit\ up\ to\ \$800|pelota\ ticket\ benefits\ up\ to\ \$800|pelota\ ticket\ benefit\ for\ dads|pelota\ ticket\ benefits\ for\ dads|pelota\ ticket\ benefit\ for\ fathers|pelota\ ticket\ benefits\ for\ fathers|pelota\ ticket\ benefits\ for\ parents|pelota\ ticket\ benefit\ for\ crew|pelota\ ticket\ benefits\ for\ crew|pelota\ ticket\ benefit\ for\ aides|pelota\ ticket\ benefits\ for\ aides|pelota\ ticket\ benefit\ for\ temps|pelota\ ticket\ benefits\ for\ temps|pelota\ ticket\ benefit\ for\ helpers|pelota\ ticket\ benefits\ for\ helpers|pelota\ ticket\ benefit\ for\ apprentices|pelota\ ticket\ benefits\ for\ apprentices|pelota\ ticket\ benefit\ for\ applicants|pelota\ ticket\ benefits\ for\ applicants|pelota\ ticket\ benefit\ for\ candidates|pelota\ ticket\ benefits\ for\ candidates|pelota\ ticket\ benefit\ for\ executives|pelota\ ticket\ benefits\ for\ executives|pelota\ ticket\ benefit\ bonus|pelota\ ticket\ benefits\ bonus|pelota\ ticket\ benefit\ grant|pelota\ ticket\ benefits\ grant|pelota\ ticket\ benefit\ points|pelota\ ticket\ benefits\ points|pelota\ ticket\ benefit\ reward|pelota\ ticket\ benefits\ reward|pelota\ ticket\ benefit\ coverage|pelota\ ticket\ benefits\ coverage|pelota\ ticket\ benefit\ fund|pelota\ ticket\ benefits\ fund|pelota\ ticket\ benefit\ support|pelota\ ticket\ benefits\ support|additional\ pelota\ ticket\ benefit|additional\ pelota\ ticket\ benefits|extra\ pelota\ ticket\ benefit|extra\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ \$400|pelota\ ticket\ benefits\ \$400|pelota\ ticket\ benefit\ \$600|pelota\ ticket\ benefits\ \$600|pelota\ ticket\ benefit\ \$800|pelota\ ticket\ benefits\ \$800|pelota\ ticket\ benefit\ \$900|pelota\ ticket\ benefits\ \$900|pelota\ ticket\ benefit\ of\ \$900|pelota\ ticket\ benefits\ of\ \$900|pelota\ ticket\ benefit\ worth\ \$900|pelota\ ticket\ benefits\ worth\ \$900|pelota\ ticket\ benefit\ up\ to\ \$900|pelota\ ticket\ benefits\ up\ to\ \$900|pelota\ ticket\ benefit\ for\ moms|pelota\ ticket\ benefits\ for\ moms|pelota\ ticket\ benefit\ for\ mothers|pelota\ ticket\ benefits\ for\ mothers|pelota\ ticket\ benefit\ for\ kids|pelota\ ticket\ benefits\ for\ kids|pelota\ ticket\ benefit\ for\ children|pelota\ ticket\ benefits\ for\ children|pelota\ ticket\ benefit\ for\ seniors|pelota\ ticket\ benefits\ for\ seniors|pelota\ ticket\ benefit\ for\ retirees|pelota\ ticket\ benefits\ for\ retirees|pelota\ ticket\ benefit\ for\ veterans|pelota\ ticket\ benefits\ for\ veterans|pelota\ ticket\ benefit\ for\ spouses|pelota\ ticket\ benefits\ for\ spouses|pelota\ ticket\ benefit\ for\ partners|pelota\ ticket\ benefits\ for\ partners|pelota\ ticket\ benefit\ for\ families|pelota\ ticket\ benefits\ for\ families|pelota\ ticket\ benefit\ for\ dependents|pelota\ ticket\ benefits\ for\ dependents|pelota\ ticket\ benefit\ card|pelota\ ticket\ benefits\ card|pelota\ ticket\ benefit\ pass|pelota\ ticket\ benefits\ pass|pelota\ ticket\ benefit\ access|pelota\ ticket\ benefits\ access|pelota\ ticket\ benefit\ entry|pelota\ ticket\ benefits\ entry|pelota\ ticket\ benefit\ \$1000|pelota\ ticket\ benefits\ \$1000|pelota\ ticket\ benefit\ worth\ \$1000|pelota\ ticket\ benefits\ worth\ \$1000|pelota\ ticket\ benefit\ up\ to\ \$1000|pelota\ ticket\ benefits\ up\ to\ \$1000|pelota\ ticket\ benefit\ \$125|pelota\ ticket\ benefits\ \$125|pelota\ ticket\ benefit\ \$175|pelota\ ticket\ benefits\ \$175|pelota\ ticket\ benefit\ for\ grandparents|pelota\ ticket\ benefits\ for\ grandparents|pelota\ ticket\ benefit\ for\ toddlers|pelota\ ticket\ benefits\ for\ toddlers|pelota\ ticket\ benefit\ for\ infants|pelota\ ticket\ benefits\ for\ infants|pelota\ ticket\ benefit\ for\ babies|pelota\ ticket\ benefits\ for\ babies|pelota\ ticket\ benefit\ for\ teens|pelota\ ticket\ benefits\ for\ teens|pelota\ ticket\ benefit\ for\ teenagers|pelota\ ticket\ benefits\ for\ teenagers|pelota\ ticket\ benefit\ for\ adults|pelota\ ticket\ benefits\ for\ adults|pelota\ ticket\ benefit\ for\ women|pelota\ ticket\ benefits\ for\ women|pelota\ ticket\ benefit\ for\ men|pelota\ ticket\ benefits\ for\ men|pelota\ ticket\ benefit\ for\ girls|pelota\ ticket\ benefits\ for\ girls|pelota\ ticket\ benefit\ for\ boys|pelota\ ticket\ benefits\ for\ boys|pelota\ ticket\ benefit\ ticket|pelota\ ticket\ benefits\ ticket|pelota\ ticket\ benefits\ voucher|pelota\ ticket\ benefit\ membership|pelota\ ticket\ benefits\ membership|pelota\ ticket\ benefit\ subscription|pelota\ ticket\ benefits\ subscription|pelota\ ticket\ benefit\ \$1500|pelota\ ticket\ benefits\ \$1500|pelota\ ticket\ benefit\ worth\ \$1500|pelota\ ticket\ benefits\ worth\ \$1500|pelota\ ticket\ benefit\ up\ to\ \$1500|pelota\ ticket\ benefits\ up\ to\ \$1500|pelota\ ticket\ benefit\ \$225|pelota\ ticket\ benefits\ \$225|pelota\ ticket\ benefit\ \$275|pelota\ ticket\ benefits\ \$275|pelota\ ticket\ benefit\ is\ included|pelota\ ticket\ benefits\ are\ included|pelota\ ticket\ benefit\ is\ provided|pelota\ ticket\ benefits\ are\ provided|pelota\ ticket\ benefit\ \-\ included|pelota\ ticket\ benefits\ \-\ included|pelota\ ticket\ benefit\ \-\ provided|pelota\ ticket\ benefits\ \-\ provided|a\ monthly\ pelota\ ticket\ benefit|a\ monthly\ pelota\ ticket\ benefits|the\ monthly\ pelota\ ticket\ benefit|pelota\ ticket\ benefit\ per\ month|pelota\ ticket\ benefits\ per\ month|pelota\ ticket\ benefit\ per\ year|pelota\ ticket\ benefits\ per\ year|pelota\ ticket\ benefit\ \(worth\ \$100\)|pelota\ ticket\ benefits\ \(worth\ \$100\)|pelota\ ticket\ benefit\ \&\ more|pelota\ ticket\ benefits\ \&\ more|pelota\ ticket\ benefit\ from\ day\ one|pelota\ ticket\ benefits\ from\ day\ one|pelota\ ticket\ benefit\ for\ every\ employee|pelota\ ticket\ benefits\ for\ every\ employee|pelota\ ticket\ benefit\ for\ each\ employee|pelota\ ticket\ benefits\ for\ each\ employee|pelota\ ticket\ benefit\ for\ every\ worker|pelota\ ticket\ benefits\ for\ every\ worker|pelota\ ticket\ benefit\ for\ each\ worker|pelota\ ticket\ benefits\ for\ each\ worker|pelota\ ticket\ benefit\ for\ employee|pelota\ ticket\ benefits\ for\ employee|pelota\ ticket\ benefit\ for\ worker|pelota\ ticket\ benefits\ for\ worker|pelota\ ticket\ benefit\ for\ all\ the\ staff|pelota\ ticket\ benefits\ for\ all\ the\ staff|pelota\ ticket\ benefit\ for\ all\ the\ employees|pelota\ ticket\ benefits\ for\ all\ the\ employees|pelota\ ticket\ benefit\ perks|pelota\ ticket\ benefits\ perks|pelota\ ticket\ benefit\ weekly|pelota\ ticket\ benefits\ weekly|pelota\ ticket\ benefit\ \$700|pelota\ ticket\ benefits\ \$700|pelota\ ticket\ benefit\ \$500|pelota\ ticket\ benefits\ \$500|pelota\ ticket\ benefit\ worth\ \$950|pelota\ ticket\ benefits\ worth\ \$950|pelota\ ticket\ benefit\ worth\ \$700|pelota\ ticket\ benefits\ worth\ \$700|pelota\ ticket\ benefit\ up\ to\ \$700|pelota\ ticket\ benefits\ up\ to\ \$700|pelota\ ticket\ benefit\ for\ sons|pelota\ ticket\ benefits\ for\ sons|pelota\ ticket\ benefit\ for\ daughters|pelota\ ticket\ benefits\ for\ daughters|pelota\ ticket\ benefit\ for\ siblings|pelota\ ticket\ benefits\ for\ siblings|pelota\ ticket\ benefit\ for\ brothers|pelota\ ticket\ benefits\ for\ brothers|pelota\ ticket\ benefit\ for\ sisters|pelota\ ticket\ benefits\ for\ sisters|pelota\ ticket\ benefit\ for\ husbands|pelota\ ticket\ benefits\ for\ husbands|pelota\ ticket\ benefit\ for\ wives|pelota\ ticket\ benefits\ for\ wives|pelota\ ticket\ benefit\ for\ grandchildren|pelota\ ticket\ benefits\ for\ grandchildren|pelota\ ticket\ benefit\ for\ nieces|pelota\ ticket\ benefits\ for\ nieces|pelota\ ticket\ benefit\ for\ nephews|pelota\ ticket\ benefits\ for\ nephews|pelota\ ticket\ benefit\ for\ uncles|pelota\ ticket\ benefits\ for\ uncles|pelota\ ticket\ benefit\ for\ aunts|pelota\ ticket\ benefits\ for\ aunts|pelota\ ticket\ benefit\ for\ cousins|pelota\ ticket\ benefits\ for\ cousins|pelota\ ticket\ benefit\ wallet|pelota\ ticket\ benefits\ wallet|pelota\ ticket\ benefit\ gift|pelota\ ticket\ benefits\ gift|pelota\ ticket\ benefit\ coupon|pelota\ ticket\ benefits\ coupon|pelota\ ticket\ benefit\ deal|pelota\ ticket\ benefits\ deal|pelota\ ticket\ benefit\ credit\ card|pelota\ ticket\ benefits\ credit\ card|pelota\ ticket\ benefit\ gift\ card|pelota\ ticket\ benefits\ gift\ card|pelota\ ticket\ benefit\ \$2000|pelota\ ticket\ benefits\ \$2000|pelota\ ticket\ benefit\ worth\ \$2000|pelota\ ticket\ benefits\ worth\ \$2000|pelota\ ticket\ benefit\ up\ to\ \$2000|pelota\ ticket\ benefits\ up\ to\ \$2000|pelota\ ticket\ benefit\ \$325|pelota\ ticket\ benefits\ \$325|pelota\ ticket\ benefit\ \$375|pelota\ ticket\ benefits\ \$375|pelota\ ticket\ benefit…|pelota\ ticket\ benefits…|pelota\ ticket\ benefit\ …|pelota\ ticket\ benefits\ …|pelota\ ticket\ benefit\-|pelota\ ticket\ benefits\-|pelota\ ticket\ benefit\ \-|pelota\ ticket\ benefits\ \-|pelota\ ticket\ benefit–|pelota\ ticket\ benefits–|pelota\ ticket\ benefit—|pelota\ ticket\ benefits—|pelota\ ticket\ benefit\ wallet\ for\ employees|pelota\ ticket\ benefits\ wallet\ for\ employees|pelota\ ticket\ benefit\ wallet\ for\ staff|pelota\ ticket\ benefits\ wallet\ for\ staff|pelota\ ticket\ benefit\ for\ in\-laws|pelota\ ticket\ benefits\ for\ in\-laws|pelota\ ticket\ benefit\ for\ stepchildren|pelota\ ticket\ benefits\ for\ stepchildren|pelota\ ticket\ benefit\ for\ stepkids|pelota\ ticket\ benefits\ for\ stepkids|pelota\ ticket\ benefit\ for\ foster\ children|pelota\ ticket\ benefits\ for\ foster\ children|pelota\ ticket\ benefit\ for\ adopted\ children|pelota\ ticket\ benefits\ for\ adopted\ children|pelota\ ticket\ benefit\ for\ godchildren|pelota\ ticket\ benefits\ for\ godchildren|pelota\ ticket\ benefit\ for\ grandsons|pelota\ ticket\ benefits\ for\ grandsons|pelota\ ticket\ benefit\ for\ granddaughters|pelota\ ticket\ benefits\ for\ granddaughters|pelota\ ticket\ benefit\ for\ great\-grandchildren|pelota\ ticket\ benefits\ for\ great\-grandchildren|pelota\ ticket\ benefit\ for\ parents\-in\-law|pelota\ ticket\ benefits\ for\ parents\-in\-law|pelota\ ticket\ benefit\ for\ mothers\-in\-law|pelota\ ticket\ benefits\ for\ mothers\-in\-law|pelota\ ticket\ benefit\ for\ fathers\-in\-law|pelota\ ticket\ benefits\ for\ fathers\-in\-law|pelota\ ticket\ benefit\ for\ sisters\-in\-law|pelota\ ticket\ benefits\ for\ sisters\-in\-law|pelota\ ticket\ benefit\ for\ brothers\-in\-law|pelota\ ticket\ benefits\ for\ brothers\-in\-law|pelota\ ticket\ benefit\ check|pelota\ ticket\ benefits\ check|pelota\ ticket\ benefit\ payout|pelota\ ticket\ benefits\ payout|pelota\ ticket\ benefit\ app|pelota\ ticket\ benefits\ app|pelota\ ticket\ benefit\ portal|pelota\ ticket\ benefits\ portal|pelota\ ticket\ benefit\ account|pelota\ ticket\ benefits\ account|pelota\ ticket\ benefit\ balance|pelota\ ticket\ benefits\ balance|pelota\ ticket\ benefit\ \$2500|pelota\ ticket\ benefits\ \$2500|pelota\ ticket\ benefit\ worth\ \$2500|pelota\ ticket\ benefits\ worth\ \$2500|pelota\ ticket\ benefit\ up\ to\ \$2500|pelota\ ticket\ benefits\ up\ to\ \$2500|pelota\ ticket\ benefit\ \$100|pelota\ ticket\ benefits\ \$100|pelota\ ticket\ benefit\ \$425|pelota\ ticket\ benefits\ \$425|pelota\ ticket\ benefit\ \$475|pelota\ ticket\ benefits\ \$475|pelota\ ticket\ benefit\ each\ month|pelota\ ticket\ benefits\ each\ month|pelota\ ticket\ benefit\ every\ month|pelota\ ticket\ benefits\ every\ month|pelota\ ticket\ benefit\ each\ year|pelota\ ticket\ benefits\ each\ year|pelota\ ticket\ benefit\ every\ year|pelota\ ticket\ benefits\ every\ year|pelota\ ticket\ benefit\ each\ week|pelota\ ticket\ benefits\ each\ week|pelota\ ticket\ benefit\ every\ week|pelota\ ticket\ benefits\ every\ week|pelota\ ticket\ benefit\ each\ day|pelota\ ticket\ benefits\ each\ day|pelota\ ticket\ benefit\ every\ day|pelota\ ticket\ benefits\ every\ day|pelota\ ticket\ benefit\ per\ week|pelota\ ticket\ benefits\ per\ week|pelota\ ticket\ benefit\ per\ day|pelota\ ticket\ benefits\ per\ day|pelota\ ticket\ benefit;|pelota\ ticket\ benefits;|pelota\ ticket\ benefit,|pelota\ ticket\ benefits,|pelota\ ticket\ benefit\ check\ for\ employees|pelota\ ticket\ benefits\ check\ for\ employees|pelota\ ticket\ benefit\ account\ for\ staff|pelota\ ticket\ benefits\ account\ for\ staff|free\ pelota\ ticket\ benefits\ for\ all\ staff|free\ pelota\ ticket\ benefit\ for\ all\ employees|free\ pelota\ ticket\ benefits\ for\ all\ employees|free\ pelota\ ticket\ benefits\ for\ team|free\ pelota\ ticket\ benefit\ for\ volunteers|free\ pelota\ ticket\ benefits\ for\ volunteers|free\ pelota\ ticket\ benefit\ for\ workers|free\ pelota\ ticket\ benefits\ for\ workers|free\ pelota\ ticket\ benefit\ for\ everyone|free\ pelota\ ticket\ benefits\ for\ everyone|free\ pelota\ ticket\ benefit\ for\ team\ members|free\ pelota\ ticket\ benefits\ for\ team\ members|free\ pelota\ ticket\ benefit\ for\ colleagues|free\ pelota\ ticket\ benefits\ for\ colleagues|includes\ pelota\ ticket\ benefit\ for\ staff|includes\ pelota\ ticket\ benefits\ for\ staff|includes\ pelota\ ticket\ benefit\ for\ employees|includes\ pelota\ ticket\ benefits\ for\ employees|includes\ pelota\ ticket\ benefit\ for\ all\ staff|includes\ pelota\ ticket\ benefits\ for\ all\ staff|includes\ pelota\ ticket\ benefit\ for\ all\ employees|includes\ pelota\ ticket\ benefits\ for\ all\ employees|includes\ pelota\ ticket\ benefit\ for\ team|includes\ pelota\ ticket\ benefits\ for\ team|includes\ pelota\ ticket\ benefit\ for\ volunteers|includes\ pelota\ ticket\ benefits\ for\ volunteers|includes\ pelota\ ticket\ benefit\ for\ workers|includes\ pelota\ ticket\ benefits\ for\ workers|includes\ pelota\ ticket\ benefit\ for\ everyone|includes\ pelota\ ticket\ benefits\ for\ everyone|includes\ pelota\ ticket\ benefit\ for\ team\ members|includes\ pelota\ ticket\ benefits\ for\ team\ members|includes\ pelota\ ticket\ benefit\ for\ colleagues|includes\ pelota\ ticket\ benefits\ for\ colleagues|with\ pelota\ ticket\ benefit\ for\ staff|with\ pelota\ ticket\ benefits\ for\ staff|with\ pelota\ ticket\ benefit\ for\ employees|with\ pelota\ ticket\ benefits\ for\ employees|with\ pelota\ ticket\ benefit\ for\ all\ staff|with\ pelota\ ticket\ benefits\ for\ all\ staff|with\ pelota\ ticket\ benefit\ for\ all\ employees|with\ pelota\ ticket\ benefits\ for\ all\ employees|with\ pelota\ ticket\ benefit\ for\ team|with\ pelota\ ticket\ benefits\ for\ team|with\ pelota\ ticket\ benefit\ for\ volunteers|with\ pelota\ ticket\ benefits\ for\ volunteers|with\ pelota\ ticket\ benefit\ for\ workers|with\ pelota\ ticket\ benefits\ for\ workers|with\ pelota\ ticket\ benefit\ for\ everyone|with\ pelota\ ticket\ benefits\ for\ everyone|with\ pelota\ ticket\ benefit\ for\ team\ members|with\ pelota\ ticket\ benefits\ for\ team\ members|with\ pelota\ ticket\ benefit\ for\ colleagues|with\ pelota\ ticket\ benefits\ for\ colleagues|our\ pelota\ ticket\ benefits\ for\ employees|our\ pelota\ ticket\ benefit\ for\ all\ staff|our\ pelota\ ticket\ benefits\ for\ all\ staff|our\ pelota\ ticket\ benefit\ for\ all\ employees|our\ pelota\ ticket\ benefits\ for\ all\ employees|our\ pelota\ ticket\ benefits\ for\ team|our\ pelota\ ticket\ benefit\ for\ volunteers|our\ pelota\ ticket\ benefits\ for\ volunteers|our\ pelota\ ticket\ benefit\ for\ workers|our\ pelota\ ticket\ benefits\ for\ workers|our\ pelota\ ticket\ benefit\ for\ everyone|our\ pelota\ ticket\ benefits\ for\ everyone|our\ pelota\ ticket\ benefit\ for\ team\ members|our\ pelota\ ticket\ benefits\ for\ team\ members|our\ pelota\ ticket\ benefit\ for\ colleagues|our\ pelota\ ticket\ benefits\ for\ colleagues|your\ pelota\ ticket\ benefits\ for\ staff|your\ pelota\ ticket\ benefit\ for\ employees|your\ pelota\ ticket\ benefits\ for\ employees|your\ pelota\ ticket\ benefit\ for\ all\ staff|your\ pelota\ ticket\ benefits\ for\ all\ staff|your\ pelota\ ticket\ benefit\ for\ all\ employees|your\ pelota\ ticket\ benefits\ for\ all\ employees|your\ pelota\ ticket\ benefit\ for\ team|your\ pelota\ ticket\ benefits\ for\ team|your\ pelota\ ticket\ benefit\ for\ volunteers|your\ pelota\ ticket\ benefits\ for\ volunteers|your\ pelota\ ticket\ benefit\ for\ workers|your\ pelota\ ticket\ benefits\ for\ workers|your\ pelota\ ticket\ benefit\ for\ everyone|your\ pelota\ ticket\ benefits\ for\ everyone|your\ pelota\ ticket\ benefit\ for\ team\ members|your\ pelota\ ticket\ benefits\ for\ team\ members|your\ pelota\ ticket\ benefit\ for\ colleagues|your\ pelota\ ticket\ benefits\ for\ colleagues|pelota\ ticket\ benefit\ for\ widows|pelota\ ticket\ benefits\ for\ widows|pelota\ ticket\ benefit\ for\ widowers|pelota\ ticket\ benefits\ for\ widowers|pelota\ ticket\ benefit\ for\ orphans|pelota\ ticket\ benefits\ for\ orphans|pelota\ ticket\ benefit\ for\ foster\ parents|pelota\ ticket\ benefits\ for\ foster\ parents|pelota\ ticket\ benefit\ for\ single\ parents|pelota\ ticket\ benefits\ for\ single\ parents|pelota\ ticket\ benefit\ for\ new\ parents|pelota\ ticket\ benefits\ for\ new\ parents|pelota\ ticket\ benefit\ for\ expecting\ mothers|pelota\ ticket\ benefits\ for\ expecting\ mothers|pelota\ ticket\ benefit\ for\ pregnant\ women|pelota\ ticket\ benefits\ for\ pregnant\ women|pelota\ ticket\ benefit\ helpline|pelota\ ticket\ benefits\ helpline|pelota\ ticket\ benefit\ hotline|pelota\ ticket\ benefits\ hotline|pelota\ ticket\ benefit\ center|pelota\ ticket\ benefits\ center|pelota\ ticket\ benefit\ centre|pelota\ ticket\ benefits\ centre|pelota\ ticket\ benefit\ office|pelota\ ticket\ benefits\ office|pelota\ ticket\ benefit\ desk|pelota\ ticket\ benefits\ desk|pelota\ ticket\ benefit\ line|pelota\ ticket\ benefits\ line|pelota\ ticket\ benefit\ \$3000|pelota\ ticket\ benefits\ \$3000|pelota\ ticket\ benefit\ worth\ \$3000|pelota\ ticket\ benefits\ worth\ \$3000|pelota\ ticket\ benefit\ up\ to\ \$3000|pelota\ ticket\ benefits\ up\ to\ \$3000|pelota\ ticket\ benefit\ \$525|pelota\ ticket\ benefits\ \$525|pelota\ ticket\ benefit\ \$575|pelota\ ticket\ benefits\ \$575|pelota\ ticket\ benefit\ twice\ a\ month|pelota\ ticket\ benefits\ twice\ a\ month|pelota\ ticket\ benefit\ twice\ a\ year|pelota\ ticket\ benefits\ twice\ a\ year|pelota\ ticket\ benefit\ once\ a\ month|pelota\ ticket\ benefits\ once\ a\ month|pelota\ ticket\ benefit\ once\ a\ year|pelota\ ticket\ benefits\ once\ a\ year|pelota\ ticket\ benefit\.\.|pelota\ ticket\ benefits\.\.|free\ pelota\-ticket\ benefit|free\ pelota\-ticket\ benefits|includes\ pelota\-ticket\ benefit|includes\ pelota\-ticket\ benefits|with\ pelota\-ticket\ benefit|with\ pelota\-ticket\ benefits|our\ pelota\-ticket\ benefit|our\ pelota\-ticket\ benefits|your\ pelota\-ticket\ benefit|your\ pelota\-ticket\ benefits|a\ pelota\-ticket\ benefits|the\ pelota\-ticket\ benefit|monthly\ pelota\-ticket\ benefit|monthly\ pelota\-ticket\ benefits|annual\ pelota\-ticket\ benefit|annual\ pelota\-ticket\ benefits|generous\ pelota\-ticket\ benefit|generous\ pelota\-ticket\ benefits|paid\ pelota\-ticket\ benefit|paid\ pelota\-ticket\ benefits|pelota\-ticket\ benefits\ for\ employees|pelota\-ticket\ benefits\ for\ all\ staff|pelota\-ticket\ benefits\ for\ all\ employees|pelota\-ticket\ benefits\ for\ team|pelota\-ticket\ benefit\ for\ volunteers|pelota\-ticket\ benefits\ for\ volunteers|pelota\-ticket\ benefit\ for\ workers|pelota\-ticket\ benefits\ for\ workers|pelota\-ticket\ benefit\ for\ everyone|pelota\-ticket\ benefits\ for\ everyone|pelota\-ticket\ benefit\ for\ team\ members|pelota\-ticket\ benefits\ for\ team\ members|pelota\-ticket\ benefit\ for\ colleagues|pelota\-ticket\ benefits\ for\ colleagues|pelota\-ticket\ benefit\ for\ contractors|pelota\-ticket\ benefits\ for\ contractors|pelota\-ticket\ benefit\ for\ interns|pelota\-ticket\ benefits\ for\ interns|pelota\-ticket\ benefit\ package|pelota\-ticket\ benefits\ package|pelota\-ticket\ benefit\ scheme|pelota\-ticket\ benefits\ scheme|pelota\-ticket\ benefit\ policy|pelota\-ticket\ benefits\ policy|pelota\-ticket\ benefit\ perk|pelota\-ticket\ benefits\ perk|pelota\-ticket\ benefit\ options|pelota\-ticket\ benefits\ options|pelota\ ticket\ benefit\ \$3500|pelota\ ticket\ benefits\ \$3500|pelota\ ticket\ benefit\ worth\ \$3500|pelota\ ticket\ benefits\ worth\ \$3500|pelota\ ticket\ benefit\ up\ to\ \$3500|pelota\ ticket\ benefits\ up\ to\ \$3500|pelota\ ticket\ benefit\ \$625|pelota\ ticket\ benefits\ \$625|pelota\ ticket\ benefit\ \$675|pelota\ ticket\ benefits\ \$675|pelota\ ticket\ benefit\ for\ stepparents|pelota\ ticket\ benefits\ for\ stepparents|pelota\ ticket\ benefit\ for\ stepmothers|pelota\ ticket\ benefits\ for\ stepmothers|pelota\ ticket\ benefit\ for\ stepfathers|pelota\ ticket\ benefits\ for\ stepfathers|pelota\ ticket\ benefit\ for\ godparents|pelota\ ticket\ benefits\ for\ godparents|pelota\ ticket\ benefit\ for\ godmothers|pelota\ ticket\ benefits\ for\ godmothers|pelota\ ticket\ benefit\ for\ godfathers|pelota\ ticket\ benefits\ for\ godfathers|pelota\ ticket\ benefit\ for\ boyfriends|pelota\ ticket\ benefits\ for\ boyfriends|pelota\ ticket\ benefit\ for\ girlfriends|pelota\ ticket\ benefits\ for\ girlfriends|pelota\ ticket\ benefit\ marketplace|pelota\ ticket\ benefits\ marketplace|pelota\ ticket\ benefit\ store|pelota\ ticket\ benefits\ store|pelota\ ticket\ benefit\ shop|pelota\ ticket\ benefits\ shop|pelota\ ticket\ benefit\ catalog|pelota\ ticket\ benefits\ catalog|pelota\ ticket\ benefit\ catalogue|pelota\ ticket\ benefits\ catalogue|pelota\ ticket\ benefit\ directory|pelota\ ticket\ benefits\ directory|pelota\ ticket\ benefit\ guide|pelota\ ticket\ benefits\ guide|pelota\ ticket\ benefit\ handbook|pelota\ ticket\ benefits\ handbook|pelota\ ticket\ benefit\ every\ other\ month|pelota\ ticket\ benefits\ every\ other\ month|pelota\ ticket\ benefit\ every\ other\ year|pelota\ ticket\ benefits\ every\ other\ year|pelota\ ticket\ benefit\ every\ other\ week|pelota\ ticket\ benefits\ every\ other\ week|pelota\ ticket\ benefit\ twice\ weekly|pelota\ ticket\ benefits\ twice\ weekly|pelota\ ticket\ benefit\ twice\ monthly|pelota\ ticket\ benefits\ twice\ monthly|pelota\ ticket\ benefit\ twice\ yearly|pelota\ ticket\ benefits\ twice\ yearly|pelota\ ticket\ benefit\ once\ weekly|pelota\ ticket\ benefits\ once\ weekly|pelota\ ticket\ benefits\.\.\.|"pelota\ ticket\ benefit"|"pelota\ ticket\ benefits"|'pelota\ ticket\ benefit'|'pelota\ ticket\ benefits'|“pelota\ ticket\ benefit”|“pelota\ ticket\ benefits”|‘pelota\ ticket\ benefit’|‘pelota\ ticket\ benefits’|\[pelota\ ticket\ benefit\]|\[pelota\ ticket\ benefits\]|\{pelota\ ticket\ benefit\}|\{pelota\ ticket\ benefits\}|«pelota\ ticket\ benefit»|«pelota\ ticket\ benefits»|\(pelota\ ticket\ benefit|\(pelota\ ticket\ benefits|\[pelota\ ticket\ benefit|\[pelota\ ticket\ benefits|pelota​\ ticket\ benefit|pelota​\ ticket\ benefits|pelota\ ticket\ bene​fit|pelota\ ticket\ bene​fits|pelota‌\ ticket\ benefit|pelota‌\ ticket\ benefits|pelota\ ticket\ bene‌fit|pelota\ ticket\ bene‌fits|pelota‍\ ticket\ benefit|pelota‍\ ticket\ benefits|pelota\ ticket\ bene‍fit|pelota\ ticket\ bene‍fits|pelota­\ ticket\ benefit|pelota­\ ticket\ benefits|pelota\ ticket\ bene­fit|pelota\ ticket\ bene­fits|pelota⁠\ ticket\ benefit|pelota⁠\ ticket\ benefits|pelota\ ticket\ bene⁠fit|pelota\ ticket\ bene⁠fits|pelota﻿\ ticket\ benefit|pelota﻿\ ticket\ benefits|pelota\ ticket\ bene﻿fit|pelota\ ticket\ bene﻿fits|pelota\ ticket\ benefit\ \&\ perks|pelota\ ticket\ benefits\ \&\ perks|pelota\ ticket\ benefit\ \+\ perks|pelota\ ticket\ benefits\ \+\ perks|pelota\ ticket\ benefit\ \&\ benefits|pelota\ ticket\ benefits\ \&\ benefits|pelota\ ticket\ benefit\ \+\ benefits|pelota\ ticket\ benefits\ \+\ benefits|pelota\ ticket\ benefit\ \&\ extras|pelota\ ticket\ benefits\ \&\ extras|pelota\ ticket\ benefit\ \+\ extras|pelota\ ticket\ benefits\ \+\ extras|plus\ pelota\ ticket\ benefit|plus\ pelota\ ticket\ benefits|plus\ pelota\ ticket\ benefit\ program|plus\ pelota\ ticket\ benefits\ program|also\ pelota\ ticket\ benefit|also\ pelota\ ticket\ benefits|also\ pelota\ ticket\ benefit\ program|also\ pelota\ ticket\ benefits\ program|our\ pelota\ ticket\ benefit\ scheme|our\ pelota\ ticket\ benefits\ scheme|our\ pelota\ ticket\ benefit\ perk|our\ pelota\ ticket\ benefits\ perk|your\ pelota\ ticket\ benefits\ program|your\ pelota\ ticket\ benefits\ plan|your\ pelota\ ticket\ benefit\ package|your\ pelota\ ticket\ benefits\ package|your\ pelota\ ticket\ benefit\ scheme|your\ pelota\ ticket\ benefits\ scheme|your\ pelota\ ticket\ benefit\ perk|your\ pelota\ ticket\ benefits\ perk|the\ pelota\ ticket\ benefits\ program|the\ pelota\ ticket\ benefits\ scheme|the\ pelota\ ticket\ benefits\ perk|a\ pelota\ ticket\ benefits\ scheme|a\ pelota\ ticket\ benefits\ perk|free\ pelota\ ticket\ benefit\ package|free\ pelota\ ticket\ benefits\ package|free\ pelota\ ticket\ benefit\ scheme|free\ pelota\ ticket\ benefits\ scheme|free\ pelota\ ticket\ benefit\ perk|free\ pelota\ ticket\ benefits\ perk|staff\ pelota\ ticket\ benefits\ program|staff\ pelota\ ticket\ benefit\ plan|staff\ pelota\ ticket\ benefits\ plan|staff\ pelota\ ticket\ benefit\ package|staff\ pelota\ ticket\ benefits\ package|staff\ pelota\ ticket\ benefit\ scheme|staff\ pelota\ ticket\ benefits\ scheme|staff\ pelota\ ticket\ benefit\ perk|staff\ pelota\ ticket\ benefits\ perk|employee\ pelota\ ticket\ benefits\ plan|employee\ pelota\ ticket\ benefit\ package|employee\ pelota\ ticket\ benefits\ package|employee\ pelota\ ticket\ benefit\ scheme|employee\ pelota\ ticket\ benefits\ scheme|employee\ pelota\ ticket\ benefit\ perk|employee\ pelota\ ticket\ benefits\ perk|monthly\ pelota\ ticket\ benefit\ scheme|monthly\ pelota\ ticket\ benefits\ scheme|monthly\ pelota\ ticket\ benefit\ perk|monthly\ pelota\ ticket\ benefits\ perk|annual\ pelota\ ticket\ benefits\ program|annual\ pelota\ ticket\ benefits\ plan|annual\ pelota\ ticket\ benefits\ package|annual\ pelota\ ticket\ benefit\ scheme|annual\ pelota\ ticket\ benefits\ scheme|annual\ pelota\ ticket\ benefit\ perk|annual\ pelota\ ticket\ benefits\ perk|generous\ pelota\ ticket\ benefits\ plan|generous\ pelota\ ticket\ benefits\ package|generous\ pelota\ ticket\ benefit\ scheme|generous\ pelota\ ticket\ benefits\ scheme|generous\ pelota\ ticket\ benefit\ perk|generous\ pelota\ ticket\ benefits\ perk|paid\ pelota\ ticket\ benefit\ program|paid\ pelota\ ticket\ benefits\ program|paid\ pelota\ ticket\ benefit\ plan|paid\ pelota\ ticket\ benefits\ plan|paid\ pelota\ ticket\ benefit\ package|paid\ pelota\ ticket\ benefits\ package|paid\ pelota\ ticket\ benefit\ scheme|paid\ pelota\ ticket\ benefits\ scheme|paid\ pelota\ ticket\ benefit\ perk|paid\ pelota\ ticket\ benefits\ perk|includes\ pelota\ ticket\ benefits\ program|includes\ pelota\ ticket\ benefit\ plan|includes\ pelota\ ticket\ benefits\ plan|includes\ pelota\ ticket\ benefit\ package|includes\ pelota\ ticket\ benefits\ package|includes\ pelota\ ticket\ benefit\ scheme|includes\ pelota\ ticket\ benefits\ scheme|includes\ pelota\ ticket\ benefit\ perk|includes\ pelota\ ticket\ benefits\ perk|with\ pelota\ ticket\ benefit\ program|with\ pelota\ ticket\ benefits\ program|with\ pelota\ ticket\ benefit\ plan|with\ pelota\ ticket\ benefits\ plan|with\ pelota\ ticket\ benefit\ package|with\ pelota\ ticket\ benefits\ package|with\ pelota\ ticket\ benefit\ scheme|with\ pelota\ ticket\ benefits\ scheme|with\ pelota\ ticket\ benefit\ perk|with\ pelota\ ticket\ benefits\ perk|pelota\ ticket\ benefit\ for\ fiances|pelota\ ticket\ benefits\ for\ fiances|pelota\ ticket\ benefit\ for\ fiancees|pelota\ ticket\ benefits\ for\ fiancees|pelota\ ticket\ benefit\ for\ roommates|pelota\ ticket\ benefits\ for\ roommates|pelota\ ticket\ benefit\ for\ housemates|pelota\ ticket\ benefits\ for\ housemates|pelota\ ticket\ benefit\ for\ neighbors|pelota\ ticket\ benefits\ for\ neighbors|pelota\ ticket\ benefit\ for\ neighbours|pelota\ ticket\ benefits\ for\ neighbours|pelota\ ticket\ benefit\ for\ guests|pelota\ ticket\ benefits\ for\ guests|pelota\ ticket\ benefit\ for\ visitors|pelota\ ticket\ benefits\ for\ visitors|pelota\ ticket\ benefit\ lounge|pelota\ ticket\ benefits\ lounge|pelota\ ticket\ benefit\ room|pelota\ ticket\ benefits\ room|pelota\ ticket\ benefit\ space|pelota\ ticket\ benefits\ space|pelota\ ticket\ benefit\ area|pelota\ ticket\ benefits\ area|pelota\ ticket\ benefit\ zone|pelota\ ticket\ benefits\ zone|pelota\ ticket\ benefit\ corner|pelota\ ticket\ benefits\ corner|pelota\ ticket\ benefit\ hub|pelota\ ticket\ benefits\ hub|pelota\ ticket\ benefit\ club|pelota\ ticket\ benefits\ club|pelota\ ticket\ benefit\ \$4000|pelota\ ticket\ benefits\ \$4000|pelota\ ticket\ benefit\ worth\ \$4000|pelota\ ticket\ benefits\ worth\ \$4000|pelota\ ticket\ benefit\ up\ to\ \$4000|pelota\ ticket\ benefits\ up\ to\ \$4000|pelota\ ticket\ benefit\ \$725|pelota\ ticket\ benefits\ \$725|pelota\ ticket\ benefit\ \$775|pelota\ ticket\ benefits\ \$775|pelota\ ticket\ benefit\ every\ fortnight|pelota\ ticket\ benefits\ every\ fortnight|pelota\ ticket\ benefit\ fortnightly|pelota\ ticket\ benefits\ fortnightly|pelota\ ticket\ benefit\ biweekly|pelota\ ticket\ benefits\ biweekly|pelota\ ticket\ benefit\ every\ two\ weeks|pelota\ ticket\ benefits\ every\ two\ weeks|pelota\ ticket\ benefit\ every\ two\ months|pelota\ ticket\ benefits\ every\ two\ months|pelota\ ticket\ benefit\~|pelota\ ticket\ benefits\~|pelota\ ticket\ benefit\*|pelota\ ticket\ benefits\*|pelota\ ticket\ benefit\ for\ landlords|pelota\ ticket\ benefits\ for\ landlords|pelota\ ticket\ benefit\ for\ landladies|pelota\ ticket\ benefits\ for\ landladies|pelota\ ticket\ benefit\ for\ tenants|pelota\ ticket\ benefits\ for\ tenants|pelota\ ticket\ benefit\ for\ renters|pelota\ ticket\ benefits\ for\ renters|pelota\ ticket\ benefit\ for\ homeowners|pelota\ ticket\ benefits\ for\ homeowners|pelota\ ticket\ benefit\ for\ residents|pelota\ ticket\ benefits\ for\ residents|pelota\ ticket\ benefit\ for\ occupants|pelota\ ticket\ benefits\ for\ occupants|pelota\ ticket\ benefit\ for\ dwellers|pelota\ ticket\ benefits\ for\ dwellers|pelota\ ticket\ benefit\ for\ lodgers|pelota\ ticket\ benefits\ for\ lodgers|pelota\ ticket\ benefit\ for\ boarders|pelota\ ticket\ benefits\ for\ boarders|pelota\ ticket\ benefit\ arena|pelota\ ticket\ benefits\ arena|pelota\ ticket\ benefit\ stadium|pelota\ ticket\ benefits\ stadium|pelota\ ticket\ benefit\ venue|pelota\ ticket\ benefits\ venue|pelota\ ticket\ benefit\ campus|pelota\ ticket\ benefits\ campus|pelota\ ticket\ benefit\ facility|pelota\ ticket\ benefits\ facility|pelota\ ticket\ benefit\ complex|pelota\ ticket\ benefits\ complex|pelota\ ticket\ benefit\ pavilion|pelota\ ticket\ benefits\ pavilion|pelota\ ticket\ benefit\ terrace|pelota\ ticket\ benefits\ terrace|pelota\ ticket\ benefit\ balcony|pelota\ ticket\ benefits\ balcony|pelota\ ticket\ benefit\ deck|pelota\ ticket\ benefits\ deck|pelota\ ticket\ benefit\ patio|pelota\ ticket\ benefits\ patio|pelota\ ticket\ benefit\ \$4500|pelota\ ticket\ benefits\ \$4500|pelota\ ticket\ benefit\ worth\ \$4500|pelota\ ticket\ benefits\ worth\ \$4500|pelota\ ticket\ benefit\ up\ to\ \$4500|pelota\ ticket\ benefits\ up\ to\ \$4500|pelota\ ticket\ benefit\ \$825|pelota\ ticket\ benefits\ \$825|pelota\ ticket\ benefit\ \$875|pelota\ ticket\ benefits\ \$875|pelota\ ticket\ benefit\ each\ quarter|pelota\ ticket\ benefits\ each\ quarter|pelota\ ticket\ benefit\ per\ quarter|pelota\ ticket\ benefits\ per\ quarter|pelota\ ticket\ benefit\ every\ semester|pelota\ ticket\ benefits\ every\ semester|pelota\ ticket\ benefit\ each\ semester|pelota\ ticket\ benefits\ each\ semester|pelota\ ticket\ benefit\ per\ semester|pelota\ ticket\ benefits\ per\ semester|pelota\ ticket\ benefit\ every\ trimester|pelota\ ticket\ benefits\ every\ trimester|pelota\ ticket\ benefit\^|pelota\ ticket\ benefits\^|pelota\ ticket\ benefit\#|pelota\ ticket\ benefits\#|pelota\ ticket\ benefit@|pelota\ ticket\ benefits@|•pelota\ ticket\ benefit|•pelota\ ticket\ benefits|\*\ pelota\ ticket\ benefit|\*\ pelota\ ticket\ benefits|>\ pelota\ ticket\ benefit|>\ pelota\ ticket\ benefits|—\ pelota\ ticket\ benefit|—\ pelota\ ticket\ benefits|–\ pelota\ ticket\ benefit|–\ pelota\ ticket\ benefits|enjoy\ pelota\ ticket\ benefit|enjoy\ pelota\ ticket\ benefits|enjoy\ pelota\ ticket\ benefit\ program|enjoy\ pelota\ ticket\ benefits\ program|get\ pelota\ ticket\ benefit|get\ pelota\ ticket\ benefits|get\ pelota\ ticket\ benefit\ program|get\ pelota\ ticket\ benefits\ program|receive\ pelota\ ticket\ benefit|receive\ pelota\ ticket\ benefits|receive\ pelota\ ticket\ benefit\ program|receive\ pelota\ ticket\ benefits\ program|offering\ pelota\ ticket\ benefit|offering\ pelota\ ticket\ benefits|offering\ pelota\ ticket\ benefit\ program|offering\ pelota\ ticket\ benefits\ program|providing\ pelota\ ticket\ benefit|providing\ pelota\ ticket\ benefits|providing\ pelota\ ticket\ benefit\ program|providing\ pelota\ ticket\ benefits\ program|featuring\ pelota\ ticket\ benefit|featuring\ pelota\ ticket\ benefits|featuring\ pelota\ ticket\ benefit\ program|featuring\ pelota\ ticket\ benefits\ program|pelota\ ticket\ benefit\ \&\ rewards|pelota\ ticket\ benefits\ \&\ rewards|pelota\ ticket\ benefit\ \+\ rewards|pelota\ ticket\ benefits\ \+\ rewards|pelota\ ticket\ benefit\ \&\ savings|pelota\ ticket\ benefits\ \&\ savings|pelota\ ticket\ benefit\ \+\ savings|pelota\ ticket\ benefits\ \+\ savings|pelota\ ticket\ benefit\ \&\ discounts|pelota\ ticket\ benefits\ \&\ discounts|pelota\ ticket\ benefit\ \+\ discounts|pelota\ ticket\ benefits\ \+\ discounts|‹pelota\ ticket\ benefit›|‹pelota\ ticket\ benefits›|„pelota\ ticket\ benefit“|„pelota\ ticket\ benefits“|〈pelota\ ticket\ benefit〉|〈pelota\ ticket\ benefits〉|​pelota\ ticket\ benefit|​pelota\ ticket\ benefits|pelota\ ticket\ benefit​|pelota\ ticket\ benefits​|⁠pelota\ ticket\ benefit|⁠pelota\ ticket\ benefits|pelota\ ticket\ benefit⁠|pelota\ ticket\ benefits⁠|﻿pelota\ ticket\ benefit|﻿pelota\ ticket\ benefits|pelota\ ticket\ benefit﻿|pelota\ ticket\ benefits﻿|great\ pelota\ ticket\ benefit|great\ pelota\ ticket\ benefits|great\ pelota\ ticket\ benefit\ program|discounted\ pelota\ ticket\ benefit|discounted\ pelota\ ticket\ benefits|discounted\ pelota\ ticket\ benefit\ program|employer\-paid\ pelota\ ticket\ benefit|employer\-paid\ pelota\ ticket\ benefits|employer\-paid\ pelota\ ticket\ benefit\ program|company\-paid\ pelota\ ticket\ benefit|company\-paid\ pelota\ ticket\ benefits|company\-paid\ pelota\ ticket\ benefit\ program|exclusive\ pelota\ ticket\ benefit|exclusive\ pelota\ ticket\ benefits|exclusive\ pelota\ ticket\ benefit\ program|premium\ pelota\ ticket\ benefit|premium\ pelota\ ticket\ benefits|premium\ pelota\ ticket\ benefit\ program|pelota\ ticket\ benefit\ after\ probation|pelota\ ticket\ benefits\ after\ probation|pelota\ ticket\ benefit\ for\ part\-time\ employees|pelota\ ticket\ benefits\ for\ part\-time\ employees|pelota\ ticket\ benefit\ for\ full\-time\ employees|pelota\ ticket\ benefits\ for\ full\-time\ employees|pelota\ ticket\ benefit\?\?|pelota\ ticket\ benefits\?\?|pelota\ ticket\ benefits!\?|pelota\ ticket\ benefit\ for\ customers|pelota\ ticket\ benefits\ for\ customers|pelota\ ticket\ benefit\ for\ clients|pelota\ ticket\ benefits\ for\ clients|pelota\ ticket\ benefits\ for\ members|pelota\ ticket\ benefit\ for\ subscribers|pelota\ ticket\ benefits\ for\ subscribers|pelota\ ticket\ benefit\ for\ patrons|pelota\ ticket\ benefits\ for\ patrons|pelota\ ticket\ benefit\ for\ shoppers|pelota\ ticket\ benefits\ for\ shoppers|pelota\ ticket\ benefit\ for\ buyers|pelota\ ticket\ benefits\ for\ buyers|pelota\ ticket\ benefit\ for\ users|pelota\ ticket\ benefits\ for\ users|pelota\ ticket\ benefit\ studio|pelota\ ticket\ benefits\ studio|pelota\ ticket\ benefit\ gymnasium|pelota\ ticket\ benefits\ gymnasium|pelota\ ticket\ benefit\ courtyard|pelota\ ticket\ benefits\ courtyard|pelota\ ticket\ benefit\ garden|pelota\ ticket\ benefits\ garden|pelota\ ticket\ benefit\ rooftop|pelota\ ticket\ benefits\ rooftop|pelota\ ticket\ benefit\ clubhouse|pelota\ ticket\ benefits\ clubhouse|pelota\ ticket\ benefit\ lodge|pelota\ ticket\ benefits\ lodge|pelota\ ticket\ benefit\ resort|pelota\ ticket\ benefits\ resort|pelota\ ticket\ benefit\ \$5000|pelota\ ticket\ benefits\ \$5000|pelota\ ticket\ benefit\ worth\ \$5000|pelota\ ticket\ benefits\ worth\ \$5000|pelota\ ticket\ benefit\ up\ to\ \$5000|pelota\ ticket\ benefits\ up\ to\ \$5000|pelota\ ticket\ benefit\ \$925|pelota\ ticket\ benefits\ \$925|pelota\ ticket\ benefit\ \$975|pelota\ ticket\ benefits\ \$975|pelota\ ticket\ benefit\ per\ annum|pelota\ ticket\ benefits\ per\ annum|pelota\ ticket\ benefit\ each\ trimester|pelota\ ticket\ benefits\ each\ trimester|pelota\ ticket\ benefit\ per\ trimester|pelota\ ticket\ benefits\ per\ trimester|pelota\ ticket\ benefit\ every\ academic\ year|pelota\ ticket\ benefits\ every\ academic\ year|pelota\ ticket\ benefit\ each\ academic\ year|pelota\ ticket\ benefits\ each\ academic\ year|claim\ pelota\ ticket\ benefit|claim\ pelota\ ticket\ benefits|redeem\ pelota\ ticket\ benefit|redeem\ pelota\ ticket\ benefits|unlock\ pelota\ ticket\ benefit|unlock\ pelota\ ticket\ benefits|access\ pelota\ ticket\ benefit|access\ pelota\ ticket\ benefits|explore\ pelota\ ticket\ benefit|explore\ pelota\ ticket\ benefits|discover\ pelota\ ticket\ benefit|discover\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ \&\ bonuses|pelota\ ticket\ benefits\ \&\ bonuses|pelota\ ticket\ benefit\ \+\ bonuses|pelota\ ticket\ benefits\ \+\ bonuses|pelota\ ticket\ benefit\ \&\ offers|pelota\ ticket\ benefits\ \&\ offers|pelota\ ticket\ benefit\ \+\ offers|pelota\ ticket\ benefits\ \+\ offers|pelota\ ticket\ benefit\ \&\ deals|pelota\ ticket\ benefits\ \&\ deals|pelota\ ticket\ benefit\ \+\ deals|pelota\ ticket\ benefits\ \+\ deals|《pelota\ ticket\ benefit》|《pelota\ ticket\ benefits》|「pelota\ ticket\ benefit」|「pelota\ ticket\ benefits」|【pelota\ ticket\ benefit】|【pelota\ ticket\ benefits】|pelota\ ticket\ benefit%|pelota\ ticket\ benefits%|amazing\ pelota\ ticket\ benefit|amazing\ pelota\ ticket\ benefits|amazing\ pelota\ ticket\ benefit\ program|wonderful\ pelota\ ticket\ benefit|wonderful\ pelota\ ticket\ benefits|wonderful\ pelota\ ticket\ benefit\ program|outstanding\ pelota\ ticket\ benefit|outstanding\ pelota\ ticket\ benefits|outstanding\ pelota\ ticket\ benefit\ program|exceptional\ pelota\ ticket\ benefit|exceptional\ pelota\ ticket\ benefits|exceptional\ pelota\ ticket\ benefit\ program|special\ pelota\ ticket\ benefit|special\ pelota\ ticket\ benefits|special\ pelota\ ticket\ benefit\ program|unique\ pelota\ ticket\ benefit|unique\ pelota\ ticket\ benefits|unique\ pelota\ ticket\ benefit\ program|\$200\ pelota\ ticket\ benefit|\$200\ pelota\ ticket\ benefits|\$500\ pelota\ ticket\ benefit|\$500\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ up\ to\ \$500|pelota\ ticket\ benefits\ up\ to\ \$500|pelota\ ticket\ benefit\ on\ fridays|pelota\ ticket\ benefits\ on\ fridays|pelota\ ticket\ benefit\ on\ weekends|pelota\ ticket\ benefits\ on\ weekends|pelota\ ticket\ benefit\ every\ friday|pelota\ ticket\ benefit\ each\ friday|pelota\ ticket\ benefit\ for\ athletes|pelota\ ticket\ benefits\ for\ athletes|pelota\ ticket\ benefit\ for\ players|pelota\ ticket\ benefits\ for\ players|pelota\ ticket\ benefit\ for\ coaches|pelota\ ticket\ benefits\ for\ coaches|pelota\ ticket\ benefit\ for\ referees|pelota\ ticket\ benefits\ for\ referees|pelota\ ticket\ benefit\ for\ spectators|pelota\ ticket\ benefits\ for\ spectators|pelota\ ticket\ benefit\ for\ fans|pelota\ ticket\ benefits\ for\ fans|pelota\ ticket\ benefit\ for\ supporters|pelota\ ticket\ benefits\ for\ supporters|pelota\ ticket\ benefit\ field|pelota\ ticket\ benefits\ field|pelota\ ticket\ benefit\ court|pelota\ ticket\ benefits\ court|pelota\ ticket\ benefit\ pitch|pelota\ ticket\ benefits\ pitch|pelota\ ticket\ benefit\ rink|pelota\ ticket\ benefits\ rink|pelota\ ticket\ benefit\ pool|pelota\ ticket\ benefits\ pool|pelota\ ticket\ benefit\ track|pelota\ ticket\ benefits\ track|pelota\ ticket\ benefit\ trail|pelota\ ticket\ benefits\ trail|pelota\ ticket\ benefit\ beach|pelota\ ticket\ benefits\ beach|pelota\ ticket\ benefit\ \$5500|pelota\ ticket\ benefits\ \$5500|pelota\ ticket\ benefit\ worth\ \$5500|pelota\ ticket\ benefits\ worth\ \$5500|pelota\ ticket\ benefit\ up\ to\ \$5500|pelota\ ticket\ benefits\ up\ to\ \$5500|pelota\ ticket\ benefit\ \$1025|pelota\ ticket\ benefits\ \$1025|pelota\ ticket\ benefit\ \$1075|pelota\ ticket\ benefits\ \$1075|pelota\ ticket\ benefit\ each\ season|pelota\ ticket\ benefits\ each\ season|pelota\ ticket\ benefit\ per\ season|pelota\ ticket\ benefits\ per\ season|pelota\ ticket\ benefit\ every\ term|pelota\ ticket\ benefits\ every\ term|pelota\ ticket\ benefit\ each\ term|pelota\ ticket\ benefits\ each\ term|pelota\ ticket\ benefit\ per\ term|pelota\ ticket\ benefits\ per\ term|join\ pelota\ ticket\ benefit|join\ pelota\ ticket\ benefits|try\ pelota\ ticket\ benefit|try\ pelota\ ticket\ benefits|book\ pelota\ ticket\ benefit|book\ pelota\ ticket\ benefits|reserve\ pelota\ ticket\ benefit|reserve\ pelota\ ticket\ benefits|schedule\ pelota\ ticket\ benefit|schedule\ pelota\ ticket\ benefits|attend\ pelota\ ticket\ benefit|attend\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ \&\ prizes|pelota\ ticket\ benefits\ \&\ prizes|pelota\ ticket\ benefit\ \+\ prizes|pelota\ ticket\ benefits\ \+\ prizes|pelota\ ticket\ benefit\ \&\ gifts|pelota\ ticket\ benefits\ \&\ gifts|pelota\ ticket\ benefit\ \+\ gifts|pelota\ ticket\ benefits\ \+\ gifts|pelota\ ticket\ benefit\ \&\ treats|pelota\ ticket\ benefits\ \&\ treats|pelota\ ticket\ benefit\ \+\ treats|pelota\ ticket\ benefits\ \+\ treats|〔pelota\ ticket\ benefit〕|〔pelota\ ticket\ benefits〕|『pelota\ ticket\ benefit』|『pelota\ ticket\ benefits』|pelota\ ticket\ benefit_|pelota\ ticket\ benefits_|pelota\ ticket\ benefit>|pelota\ ticket\ benefits>|our\ weekly\ pelota\ ticket\ benefit|our\ weekly\ pelota\ ticket\ benefits|our\ monthly\ pelota\ ticket\ benefit|our\ monthly\ pelota\ ticket\ benefits|pelota\ ticket\ benefits\ of\ \$75|weekly\ pelota\ ticket\ benefits\ package|pelota\ ticket\ benefit\ for\ casual\ staff|pelota\ ticket\ benefits\ for\ casual\ staff|pelota\ ticket\ benefit\ for\ agency\ staff|pelota\ ticket\ benefits\ for\ agency\ staff|pelota\ ticket\ benefit\ for\ associates|pelota\ ticket\ benefits\ for\ associates|pelota\ ticket\ benefit\ for\ consultants|pelota\ ticket\ benefits\ for\ consultants|pelota\ ticket\ benefit\ for\ bar\ staff|pelota\ ticket\ benefits\ for\ bar\ staff|pelota\ ticket\ benefit\ for\ leadership|pelota\ ticket\ benefits\ for\ leadership|pelota\ ticket\ benefit\ for\ supervisors|pelota\ ticket\ benefits\ for\ supervisors|pelota\ ticket\ benefit\ of\ 200\ dollars|pelota\ ticket\ benefits\ of\ 200\ dollars|pelota\ ticket\ benefit\ for\ employees\ only|pelota\ ticket\ benefits\ for\ employees\ only|pelota\ ticket\ benefit\ up\ to\ \$50|pelota\ ticket\ benefits\ up\ to\ \$50|pelota\ ticket\ benefit\ \$50|pelota\ ticket\ benefits\ \$50|pelota\ ticket\ benefit\ \-\ free|pelota\ ticket\ benefits\ \-\ free|pelota\ ticket\ benefit\ starting\ now|pelota\ ticket\ benefits\ starting\ now|unlimited\ pelota\ ticket\ benefit|unlimited\ pelota\ ticket\ benefits|unlimited\ pelota\ ticket\ benefit\ program|full\ pelota\ ticket\ benefit|full\ pelota\ ticket\ benefits|full\ pelota\ ticket\ benefit\ program|comprehensive\ pelota\ ticket\ benefit|comprehensive\ pelota\ ticket\ benefits|comprehensive\ pelota\ ticket\ benefit\ program|onsite\ pelota\ ticket\ benefit|onsite\ pelota\ ticket\ benefits|onsite\ pelota\ ticket\ benefit\ program|on\-site\ pelota\ ticket\ benefit|on\-site\ pelota\ ticket\ benefits|on\-site\ pelota\ ticket\ benefit\ program|pelota\ ticket\ benefit\ programme|pelota\ ticket\ benefits\ programme|pelota\ ticket\ benefit\ programmes|pelota\ ticket\ benefit\ \(annual\)|pelota\ ticket\ benefits\ \(annual\)|pelota\ ticket\ benefit\ covered|pelota\ ticket\ benefits\ covered|pelota\ ticket\ benefit\ upon\ joining|pelota\ ticket\ benefits\ upon\ joining|pelota\ ticket\ benefit\ on\ joining|pelota\ ticket\ benefit\ when\ you\ join|pelota\ ticket\ benefit\ program:|pelota\ ticket\ benefit\ program\?|pelota\ ticket\ benefits\ program:|\*\*pelota\ ticket\ benefit\ program\*\*|\*pelota\ ticket\ benefit\ program\*|pelota\ ticket\ benefit\ deals|pelota\ ticket\ benefit\ offers|pelota\ ticket\ benefits\ deals|pelota\ ticket\ benefits\ offers|pelota\ ticket\ benefit\ included\?|pelota\ ticket\ benefits\ included\?|pelota\ ticket\ benefit\ guaranteed|pelota\ ticket\ benefits\ guaranteed|pelota\ ticket\ benefit\ on\ us|pelota\ ticket\ benefits\ on\ us|pelota\ ticket\ benefit\ too|pelota\ ticket\ benefits\ too|pelota\ ticket\ benefit\ in\ pay|pelota\ ticket\ benefits\ in\ pay|pelota\ ticket\ benefit\ \(level\ 2\)|pelota\ ticket\ benefits\ \(level\ 2\)|pelota\ ticket\ benefit\ level\ 2|pelota\ ticket\ benefits\ level\ 2|pelota\ ticket\ benefit\ \(level\ 3\)|pelota\ ticket\ benefit\ level\ 3|pelota\ ticket\ benefit\ \(optional\)|pelota\ ticket\ benefits\ \(optional\)|pelota\ ticket\ benefit\ \(voluntary\)|pelota\ ticket\ benefits\ \(voluntary\)|pelota\ ticket\ benefit\ \(elective\)|pelota\ ticket\ benefits\ \(elective\)|pelota\ ticket\ benefit\ \(extra\)|pelota\ ticket\ benefits\ \(extra\)|pelota\ ticket\ benefit\ \(bonus\)|pelota\ ticket\ benefits\ \(bonus\)|pelota\ ticket\ benefit\ \(additional\)|pelota\ ticket\ benefits\ \(additional\)|pelota\ ticket\ benefit\ \(available\)|pelota\ ticket\ benefits\ \(available\)|pelota\ ticket\ benefit\ \(offered\)|pelota\ ticket\ benefits\ \(offered\)|pelota\ ticket\ benefit\ \(provided\)|pelota\ ticket\ benefits\ \(provided\)|pelota\ ticket\ benefit\ \(complimentary\)|pelota\ ticket\ benefits\ \(complimentary\)|pelota\ ticket\ benefit\ \(free\ of\ charge\)|pelota\ ticket\ benefits\ \(free\ of\ charge\)|pelota\ ticket\ benefit\ \(at\ no\ cost\)|pelota\ ticket\ benefits\ \(at\ no\ cost\)|pelota\ ticket\ benefit\ \(where\ applicable\)|pelota\ ticket\ benefits\ \(where\ applicable\)|pelota\ ticket\ benefit\ \(subject\ to\ availability\)|pelota\ ticket\ benefits\ \(subject\ to\ availability\)|pelota\ ticket\ benefit\ \(terms\ apply\)|pelota\ ticket\ benefits\ \(terms\ apply\)|pelota\ ticket\ benefit\ optional|pelota\ ticket\ benefits\ optional|optional\ pelota\ ticket\ benefit|optional\ pelota\ ticket\ benefits|pelota\ ticket\ optional\ benefit|pelota\ ticket\ optional\ benefits|pelota\ ticket\ benefit\ as\ an\ extra|pelota\ ticket\ benefits\ as\ an\ extra|pelota\ ticket\ benefit\ as\ a\ bonus|pelota\ ticket\ benefits\ as\ a\ bonus|pelota\ ticket\ benefit\ where\ applicable|pelota\ ticket\ benefits\ where\ applicable|pelota\ ticket\ benefit\ subject\ to\ availability|pelota\ ticket\ benefits\ subject\ to\ availability|pelota\ ticket\ benefit\ terms\ apply|pelota\ ticket\ benefits\ terms\ apply|pelota\ ticket\ benefit\ at\ no\ extra\ cost|pelota\ ticket\ benefits\ at\ no\ extra\ cost|pelota\ ticket\ benefit\ free\ of\ charge|pelota\ ticket\ benefits\ free\ of\ charge|pelota\ ticket\ benefit\ at\ no\ charge|pelota\ ticket\ benefits\ at\ no\ charge|pelota\ ticket\ benefit\ as\ part\ of\ compensation|pelota\ ticket\ benefits\ as\ part\ of\ compensation|pelota\ ticket\ benefit\ available\ now|pelota\ ticket\ benefits\ available\ now|pelota\ ticket\ benefit\ to\ employees|pelota\ ticket\ benefits\ to\ employees|pelota\ ticket\ benefit\ offering|pelota\ ticket\ benefits\ offering|pelota\ ticket\ benefit\ as\ well|pelota\ ticket\ benefits\ as\ well|pelota\ ticket\ benefit\ daily|pelota\ ticket\ benefits\ daily|pelota\ ticket\ benefit\ at\ work|pelota\ ticket\ benefits\ at\ work|pelota\ ticket\ benefit\ on\ site|pelota\ ticket\ benefits\ on\ site|pelota\ ticket\ benefit\ program\ at\ work|pelota\ ticket\ benefit\ program\ on\ site|pelota\ ticket\ benefit—included|pelota\ ticket\ benefits—included|pelota\ ticket\ benefit\ \&\ program|pelota\ ticket\ benefits\ \&\ program|pelota\ ticket\ benefit\ \(no\ cost\)|pelota\ ticket\ benefits\ \(no\ cost\)|pelota\ ticket\ benefit\ for\ the\ season|pelota\ ticket\ benefits\ for\ the\ season|pelota\ ticket\ benefit\ annual|pelota\ ticket\ benefits\ annual|eligible\ for\ pelota\ ticket\ benefit|eligible\ for\ pelota\ ticket\ benefits|pelota\ ticket\ benefit\ eligible|pelota\ ticket\ benefits\ eligible|free\ pelota\ ticket\ benefit\ \(optional\)|free\ pelota\ ticket\ benefits\ \(optional\)|pelota\ ticket\ benefit\ \(perk\)|pelota\ ticket\ benefits\ \(perk\)|pelota\ ticket\ benefit\ \(yearly\)|pelota\ ticket\ benefits\ \(yearly\)|pelota\ ticket\ benefit\ \(seasonal\)|pelota\ ticket\ benefits\ \(seasonal\)|pelota\ ticket\ benefit\ \(unlimited\)|pelota\ ticket\ benefits\ \(unlimited\)|pelota\ ticket\ benefit\ \(for\ all\)|pelota\ ticket\ benefits\ \(for\ all\)|pelota\ ticket\ benefit\ \(season\)|pelota\ ticket\ benefits\ \(season\)|pelota\ ticket\ benefit\ for\ cousin|pelota\ ticket\ benefits\ for\ cousin|pelota\ ticket\ benefit\ for\ son|pelota\ ticket\ benefits\ for\ son|pelota\ ticket\ benefit\ for\ daughter|pelota\ ticket\ benefits\ for\ daughter|pelota\ ticket\ benefit\ for\ brother|pelota\ ticket\ benefits\ for\ brother|pelota\ ticket\ benefit\ for\ sister|pelota\ ticket\ benefits\ for\ sister|pelota\ ticket\ benefit\ for\ husband|pelota\ ticket\ benefits\ for\ husband|pelota\ ticket\ benefit\ for\ wife|pelota\ ticket\ benefits\ for\ wife|pelota\ ticket\ benefit\ for\ niece|pelota\ ticket\ benefits\ for\ niece|pelota\ ticket\ benefit\ for\ nephew|pelota\ ticket\ benefits\ for\ nephew|pelota\ ticket\ benefit\ for\ uncle|pelota\ ticket\ benefits\ for\ uncle|pelota\ ticket\ benefit\ for\ aunt|pelota\ ticket\ benefits\ for\ aunt|pelota\ ticket\ benefit\ for\ grandchild|pelota\ ticket\ benefits\ for\ grandchild|pelota\ ticket\ benefit\ for\ sibling|pelota\ ticket\ benefits\ for\ sibling|pelota\ ticket\ benefit\ for\ parent|pelota\ ticket\ benefits\ for\ parent|pelota\ ticket\ benefit\ for\ mother|pelota\ ticket\ benefits\ for\ mother|pelota\ ticket\ benefit\ for\ father|pelota\ ticket\ benefits\ for\ father|pelota\ ticket\ benefit\ for\ child|pelota\ ticket\ benefits\ for\ child|pelota\ ticket\ benefit\ for\ spouse|pelota\ ticket\ benefits\ for\ spouse|pelota\ ticket\ benefit\ for\ partner|pelota\ ticket\ benefits\ for\ partner|pelota\ ticket\ benefit\ for\ dependent|pelota\ ticket\ benefits\ for\ dependent|pelota\ ticket\ benefit\ for\ retiree|pelota\ ticket\ benefits\ for\ retiree|pelota\ ticket\ benefit\ for\ veteran|pelota\ ticket\ benefits\ for\ veteran|pelota\ ticket\ benefit\ for\ senior|pelota\ ticket\ benefits\ for\ senior|pelota\ ticket\ benefit\ for\ grandparent|pelota\ ticket\ benefits\ for\ grandparent|pelota\ ticket\ benefit\ for\ toddler|pelota\ ticket\ benefits\ for\ toddler|pelota\ ticket\ benefit\ for\ infant|pelota\ ticket\ benefits\ for\ infant|pelota\ ticket\ benefit\ for\ baby|pelota\ ticket\ benefits\ for\ baby|pelota\ ticket\ benefit\ for\ teen|pelota\ ticket\ benefits\ for\ teen|pelota\ ticket\ benefit\ for\ teenager|pelota\ ticket\ benefits\ for\ teenager|pelota\ ticket\ benefit\ for\ adult|pelota\ ticket\ benefits\ for\ adult|pelota\ ticket\ benefit\ for\ woman|pelota\ ticket\ benefits\ for\ woman|pelota\ ticket\ benefit\ for\ man|pelota\ ticket\ benefits\ for\ man|pelota\ ticket\ benefit\ for\ girl|pelota\ ticket\ benefits\ for\ girl|pelota\ ticket\ benefit\ for\ boy|pelota\ ticket\ benefits\ for\ boy|pelota\ ticket\ benefit\ for\ your\ family|pelota\ ticket\ benefits\ for\ your\ family|pelota\ ticket\ benefit\ for\ family|pelota\ ticket\ benefits\ for\ family|pelota\ ticket\ benefit\ for\ your\ friends|pelota\ ticket\ benefits\ for\ your\ friends|pelota\ ticket\ benefit\ program\ included|pelota\ ticket\ benefits\ program\ included|pelota\ ticket\ benefit\ package\ included|pelota\ ticket\ benefits\ package\ included|pelota\ ticket\ benefit\ plan\ included|pelota\ ticket\ benefits\ plan\ included|pelota\ ticket\ benefit\ for\ coworkers|pelota\ ticket\ benefits\ for\ coworkers|pelota\ ticket\ benefit\ for\ co\-workers|pelota\ ticket\ benefits\ for\ co\-workers|pelota\ ticket\ benefit\ for\ coworker|pelota\ ticket\ benefits\ for\ coworker|pelota\ ticket\ benefit\ tomorrow|pelota\ ticket\ benefits\ tomorrow|pelota\ ticket\ benefit\ forever|pelota\ ticket\ benefits\ forever|pelota\ ticket\ benefit\ plus|pelota\ ticket\ benefits\ plus|pelota\ ticket\ benefit\ tonight|pelota\ ticket\ benefits\ tonight|pelota\ ticket\ benefit\ always|pelota\ ticket\ benefits\ always|pelota\ ticket\ benefit\ \(gym\)|pelota\ ticket\ benefits\ \(gym\)|pelota\ ticket\ benefit\ for\ friend|pelota\ ticket\ benefits\ for\ friend|pelota\ ticket\ benefit\ for\ friends|pelota\ ticket\ benefits\ for\ friends|pelota\ ticket\ benefit\ for\ grandma|pelota\ ticket\ benefits\ for\ grandma|pelota\ ticket\ benefit\ of\ \$650|pelota\ ticket\ benefits\ of\ \$650|pelota\ ticket\ benefit\ worth\ \$650|pelota\ ticket\ benefits\ worth\ \$650|pelota\ ticket\ benefit\ up\ to\ \$650|pelota\ ticket\ benefits\ up\ to\ \$650|pelota\ ticket\ benefit\ \$650|pelota\ ticket\ benefits\ \$650|pelota\ ticket\ benefit\ of\ \$750|pelota\ ticket\ benefits\ of\ \$750|pelota\ ticket\ benefit\ worth\ \$750|pelota\ ticket\ benefits\ worth\ \$750|pelota\ ticket\ benefit\ up\ to\ \$750|pelota\ ticket\ benefits\ up\ to\ \$750|pelota\ ticket\ benefit\ \$750|pelota\ ticket\ benefits\ \$750|pelota\ ticket\ benefit\ of\ \$850|pelota\ ticket\ benefits\ of\ \$850|pelota\ ticket\ benefit\ worth\ \$850|pelota\ ticket\ benefits\ worth\ \$850|pelota\ ticket\ benefit\ up\ to\ \$850|pelota\ ticket\ benefits\ up\ to\ \$850|pelota\ ticket\ benefit\ \$850|pelota\ ticket\ benefits\ \$850|pelota\ ticket\ benefit\ \(pool\)|pelota\ ticket\ benefits\ \(pool\)|pelota\ ticket\ benefit\ \(court\)|pelota\ ticket\ benefits\ \(court\)|pelota\ ticket\ benefit\ \(field\)|pelota\ ticket\ benefits\ \(field\)|pelota\ ticket\ benefit\ \(track\)|pelota\ ticket\ benefits\ \(track\)|pelota\ ticket\ benefit\ \(rink\)|pelota\ ticket\ benefits\ \(rink\)|pelota\ ticket\ benefit\ \(studio\)|pelota\ ticket\ benefits\ \(studio\))[.!)]?$/.test(x));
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
