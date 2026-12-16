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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ program|gaelic\ allowance\ provided\ benefit|gaelic\ allowance\ allowance\ benefit|gaelic\ allowance\ stipend\ benefit|gaelic\ allowance\ coverage\ benefit|gaelic\ allowance\ perk\ benefit\ program|gaelic\ allowance\ access\ benefit\ program|gaelic\ allowance\ benefit\ provided|employee\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ included|gaelic\ allowance\ benefit\ package|includes\ gaelic\ allowance\ benefit|free\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\-program|gaelic\-allowance\ benefit\-program|gaelic\ allowance\ benefit\ plan|gaelic\ allowance\ benefit\ offered|gaelic\ allowance\ benefits\ program|gaelic\ allowance\-benefit|gaelic\-allowance\ benefit|gaelic\-allowance\-benefit|gaelic\ allowance\-benefit\ program|gaelic\ allowance\ benefits\ package|employee\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefits\ included|gaelic\-allowance\ benefits|gaelic\ allowance\ benefits\ plan|gaelic\ allowance\ benefits\ offered|includes\ gaelic\ allowance\ benefits|free\ gaelic\ allowance\ benefits|a\ gaelic\ allowance\ benefit|the\ gaelic\ allowance\ benefit|\(gaelic\ allowance\ benefit\)|gaelic\ allowance\ benefit\?|gaelic\ allowance\ benefit:|gaelic–allowance\ benefit|a\ gaelic\ allowance\ benefits|the\ gaelic\ allowance\ benefits|free\ gaelic\ allowance\ benefits\ program|free\ gaelic\ allowance\ benefit\ program|gaelic\ allowance\ benefit\ available|gaelic\ allowance\ benefits\ available|our\ gaelic\ allowance\ benefit|with\ gaelic\ allowance\ benefit|gaelic\ allowance–benefit|gaelic\ allowance\ benefit\ for\ employees|gaelic\ allowance\ benefits\ for\ employees|gaelic\ allowance\ benefit\ for\ staff|gaelic\ allowance\ benefits\ for\ staff|gaelic\ allowance\ benefit\ for\ all\ staff|gaelic\ allowance\ benefits\ for\ all\ staff|gaelic—allowance\ benefit|gaelic\ allowance—benefit|gaelic—allowance\ benefits|gaelic\ allowance—benefits|gaelic–allowance\ benefits|gaelic\ allowance–benefits|gaelic\ allowance\-benefits|gaelic\-allowance\-benefits|gaelic\ allowance\-benefits\ program|gaelic\-allowance\ benefits\ program|gaelic\ allowance\ benefit\ for\ all\ employees|gaelic\ allowance\ benefits\ for\ all\ employees|gaelic\-allowance\ benefit\ program|gaelic\-allowance\ benefit\ plan|gaelic\-allowance\ benefits\ plan|gaelic\ allowance\ benefit\ programs|gaelic\ allowance\ benefits\ programs|gaelic\ allowance\ benefits\-program|gaelic–allowance\ benefit\ program|gaelic—allowance\ benefit\ program|a\ gaelic\ allowance\ benefit\ program|the\ gaelic\ allowance\ benefit\ program|a\ gaelic\ allowance\ benefits\ program|gaelic–allowance–benefit|gaelic–allowance–benefits|gaelic—allowance—benefit|gaelic\ allowance\ benefit\ for\ team|gaelic\ allowance\ benefits\ for\ team|gaelic\ allowance\ benefit\ for\ the\ team|gaelic\ allowance\ benefits\ for\ the\ team|including\ gaelic\ allowance\ benefit|including\ gaelic\ allowance\ benefits|includes\ a\ gaelic\ allowance\ benefit|includes\ the\ gaelic\ allowance\ benefit|including\ a\ gaelic\ allowance\ benefit|including\ the\ gaelic\ allowance\ benefit|your\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ packages|gaelic\ allowance\ benefit\ plans|gaelic\ allowance\ benefits\ packages|gaelic\ allowance\ benefits\ plans|gaelic\ allowance\ benefit\ for\ everyone|gaelic\ allowance\ benefits\ for\ everyone|gaelic\ allowance\ benefit\ for\ members|gaelic\ allowance\ benefit\ for\ workers|gaelic—allowance—benefits|gaelic\ allowance\ benefit\ for\ colleagues|gaelic\ allowance\ benefits\ for\ colleagues|gaelic\ allowance\ benefit\ for\ teammates|gaelic\ allowance\ benefits\ for\ teammates|gaelic\ allowance\ benefits\ for\ workers|gaelic\ allowance\ benefit\ for\ all\ workers|gaelic\ allowance\ benefit\ for\ personnel|gaelic\ allowance\ benefits\ for\ personnel|gaelic\ allowance\ benefit\ for\ all\ members|gaelic\ allowance\ benefit\ program\ for\ employees|gaelic\ allowance\ benefits\ program\ for\ employees|gaelic\ allowance\ benefit\ plan\ for\ staff|gaelic\ allowance\ benefits\ plan\ for\ staff|gaelic\ allowance\ benefit\ program\ for\ staff|gaelic\ allowance\ benefit\ plan\ for\ employees|gaelic\ allowance\ benefits\ program\ for\ staff|gaelic\ allowance\ benefits\ plan\ for\ employees|gaelic\ allowance\ benefit\ for\ our\ staff|gaelic\ allowance\ benefits\ for\ our\ staff|gaelic\ allowance\ benefit\ for\ our\ team|gaelic\ allowance\ benefits\ for\ our\ team|gaelic\ allowance\ benefit\ for\ our\ employees|employee\ gaelic\ allowance\ benefit\ program|employee\ gaelic\ allowance\ benefits\ program|employee\ gaelic\ allowance\ benefit\ plan|employees\ gaelic\ allowance\ benefit\ program|staff\ gaelic\ allowance\ benefit\ program|monthly\ gaelic\ allowance\ benefit|monthly\ gaelic\ allowance\ benefits|monthly\ gaelic\ allowance\ benefit\ program|monthly\ gaelic\ allowance\ benefits\ program|monthly\ gaelic\ allowance\ benefit\ plan|monthly\ gaelic\ allowance\ benefits\ plan|free\ gaelic\ allowance\ benefit\ plan|free\ gaelic\ allowance\ benefits\ plan|gaelic\ allowance\ benefit\ plan\ provided|gaelic\ allowance\ benefits\ plan\ provided|gaelic\ allowance\ benefit\ program\ provided|gaelic\ allowance\ benefit\ package\ provided|our\ gaelic\ allowance\ benefits|gaelic\-allowance\ benefit\ for\ staff|gaelic\-allowance\ benefits\ for\ staff|gaelic\-allowance\ benefit\ for\ employees|gaelic\-allowance\ benefit\ for\ team|gaelic\-allowance\ benefit\ for\ all\ employees|gaelic\-allowance\ benefit\ for\ all\ staff|gaelic\ allowance\ benefit\ for\ contractors|gaelic\ allowance\ benefits\ for\ contractors|gaelic\ allowance\ benefit\ scheme|gaelic\ allowance\ benefits\ scheme|a\ gaelic\-allowance\-benefit|a\ gaelic\-allowance\ benefit|a\ gaelic\ allowance\-benefit|the\ gaelic\-allowance\-benefit|the\ gaelic\-allowance\ benefits|the\ gaelic\ allowance\-benefits|the\ gaelic\-allowance\-benefits|gaelic\-allowance\ benefits\ programs|gaelic\-allowance\-benefits\ programs|gaelic\ allowance\-benefits\ programs|annual\ gaelic\ allowance\ benefit|annual\ gaelic\ allowance\ benefits|annual\ gaelic\ allowance\ benefit\ program|annual\ gaelic\ allowance\ benefit\ plan|gaelic\ allowance\ benefit\ for\ interns|gaelic\ allowance\ benefits\ for\ interns|gaelic\ allowance\ benefit\ program\ for\ interns|generous\ gaelic\ allowance\ benefit|generous\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ for\ you|gaelic\ allowance\ benefits\ for\ you|with\ a\ gaelic\ allowance\ benefit|with\ a\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ program\ for\ team|gaelic\ allowance\ benefits\ program\ for\ team|gaelic\ allowance\ benefit\ plan\ for\ team|gaelic\ allowance\ benefits\ plan\ for\ team|gaelic\ allowance\ benefit\ program\ for\ the\ team|gaelic\ allowance\ benefit\ plan\ for\ the\ team|gaelic\ allowance\ benefit\ program\ for\ our\ team|gaelic\ allowance\ benefit\ plan\ for\ our\ team|gaelic\ allowance\ benefit\ package\ for\ team|gaelic\ allowance\ benefits\ package\ for\ team|gaelic\ allowance\ benefit\ programs\ for\ team|gaelic\ allowance\ benefit\ plans\ for\ team|gaelic\ allowance\ benefit\ for\ new\ hires|gaelic\ allowance\ benefits\ for\ new\ hires|gaelic\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ gaelic\ allowance\ benefit|quarterly\ gaelic\ allowance\ benefits|quarterly\ gaelic\ allowance\ benefit\ program|quarterly\ gaelic\ allowance\ benefit\ plan|gaelic\ allowances\ benefit|gaelic\ allowances\ benefits|gaelic\ allowance\ benefit\ monthly|gaelic\ allowance\ benefits\ monthly|wellness\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\.\.\.|gaelic\ allowance\ benefit\ program\ for\ all\ employees|gaelic\ allowance\ benefit\ plan\ for\ all\ staff|gaelic\ allowance\ benefit\ package\ for\ employees|gaelic\ allowance\ benefit\ program\ for\ contractors|gaelic\ allowance\ benefit\ scheme\ for\ employees|gaelic\ allowance\ benefit\ for\ all\ team\ members|gaelic\ allowance\ benefit\ available\ for\ employees|gaelic\ allowance\ benefit\ included\ for\ staff|gaelic\ allowance\ benefit\ stipend|gaelic\ allowance\ benefit\ of\ \$100|gaelic\ allowance\ benefits\ program\ for\ all\ employees|gaelic\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ gaelic\ allowance\ benefit|free\ monthly\ gaelic\ allowance\ benefits|monthly\ free\ gaelic\ allowance\ benefit|free\ weekly\ gaelic\ allowance\ benefit|free\ annual\ gaelic\ allowance\ benefit|free\ quarterly\ gaelic\ allowance\ benefit|weekly\ gaelic\ allowance\ benefit|weekly\ gaelic\ allowance\ benefits|daily\ gaelic\ allowance\ benefit|daily\ gaelic\ allowance\ benefits|generous\ gaelic\ allowance\ benefit\ program|generous\ gaelic\ allowance\ benefits\ program|generous\ gaelic\ allowance\ benefit\ plan|generous\ gaelic\ allowance\ benefit\ package|monthly\ gaelic\ allowance\ benefit\ package|monthly\ gaelic\ allowance\ benefits\ package|annual\ gaelic\ allowance\ benefit\ package|quarterly\ gaelic\ allowance\ benefit\ package|weekly\ gaelic\ allowance\ benefit\ package|monthly\ gaelic\ allowance\ stipend\ benefit|gaelic\ allowance\ benefit\ entitlement|gaelic\ allowance\ benefits\ entitlement|gaelic\ allowance\ benefit\ offer|gaelic\ allowance\ benefits\ offer|gaelic\ allowance\ benefit\ perk|gaelic\ allowance\ benefits\ perk|gaelic\ allowance\ benefit\ available\ for\ staff|gaelic\ allowance\ benefit\ \(included\)|gaelic\ allowance\ benefits\ \(included\)|free\ gaelic\ allowance\ benefit\ for\ staff|free\ gaelic\ allowance\ benefits\ for\ staff|free\ gaelic\ allowance\ benefit\ for\ employees|free\ gaelic\ allowance\ benefits\ for\ employees|free\ gaelic\ allowance\ benefit\ for\ team|free\ gaelic\ allowance\ benefit\ for\ all\ staff|free\ gaelic\ allowance\ benefit\ for\ our\ staff|free\ gaelic\ allowance\ benefit\ for\ our\ team|our\ gaelic\ allowance\ benefit\ program|our\ gaelic\ allowance\ benefits\ program|our\ gaelic\ allowance\ benefit\ plan|our\ gaelic\ allowance\ benefits\ plan|our\ gaelic\ allowance\ benefit\ package|our\ gaelic\ allowance\ benefits\ package|your\ gaelic\ allowance\ benefit\ program|your\ gaelic\ allowance\ benefit\ plan|gaelic\ allowance\ benefit\ for\ remote\ staff|gaelic\ allowance\ benefits\ for\ remote\ staff|gaelic\ allowance\ benefit\ for\ remote\ employees|gaelic\ allowance\ benefits\ for\ remote\ employees|gaelic\ allowance\ benefit\ for\ remote\ team|gaelic\ allowance\ benefit\ for\ remote\ workers|gaelic\ allowance\ benefit\ for\ remote\ team\ members|remote\ gaelic\ allowance\ benefit|remote\ gaelic\ allowance\ benefits|remote\ gaelic\ allowance\ benefit\ program|gaelic\ allowance\ benefit\ for\ hybrid\ staff|gaelic\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ for\ on\-site\ staff|staff\ gaelic\ allowance\ benefit|staff\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ schemes|gaelic\ allowance\ benefits\ schemes|gaelic\ allowance\ benefit\ of\ \$50|gaelic\ allowance\ benefits\ of\ \$50|gaelic\ allowance\ benefit\ of\ \$25|gaelic\ allowance\ benefit\ of\ \$200|monthly\ free\ gaelic\ allowance\ benefits|free\ monthly\ gaelic\ allowance\ benefit\ program|with\ gaelic\ allowance\ benefits|with\ the\ gaelic\ allowance\ benefit|with\ the\ gaelic\ allowance\ benefits|our\ gaelic\ allowance\ benefit\ for\ staff|our\ gaelic\ allowance\ benefits\ for\ staff|our\ gaelic\ allowance\ benefit\ for\ employees|our\ gaelic\ allowance\ benefit\ for\ team|your\ gaelic\ allowance\ benefit\ for\ staff|gaelic\ allowance\ benefits\ provided|gaelic\ allowance\ benefit\ provided\ for\ staff|weekly\ gaelic\ allowance\ benefit\ program|weekly\ gaelic\ allowance\ benefits\ program|weekly\ gaelic\ allowance\ benefit\ plan|daily\ gaelic\ allowance\ benefit\ program|gaelic\ allowance\ benefit\ for\ part\-timers|gaelic\ allowance\ benefits\ for\ part\-timers|gaelic\ allowance\ benefit\ for\ part\-time\ staff|gaelic\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ gaelic\ allowance\ benefit|complimentary\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ for\ vendors|gaelic\ allowance\ benefits\ for\ vendors|gaelic\ allowance\ benefit\ onsite|gaelic\ allowance\ benefits\ onsite|gaelic\ allowance\ benefit\ on\-site|gaelic\ allowance\ benefit\ for\ seasonal\ staff|gaelic\ allowance\ benefits\ for\ seasonal\ staff|gaelic\ allowance\ benefit\ for\ temporary\ staff|gaelic\ allowance\ benefits\ for\ temporary\ staff|gaelic\ allowance\ benefit\ for\ contract\ staff|gaelic\ allowance\ benefits\ for\ contract\ staff|gaelic\ allowance\ benefits\ for\ on\-site\ staff|gaelic\ allowance\ benefits\ for\ on\-site\ employees|gaelic\ allowance\ benefits\ for\ hybrid\ staff|gaelic\ allowance\ benefits\ for\ hybrid\ employees|gaelic\ allowance\ benefit\ for\ hybrid\ team|gaelic\ allowance\ benefits\ for\ hybrid\ team|gaelic\ allowance\ benefits\ for\ remote\ workers|gaelic\ allowance\ benefit\ for\ on\-site\ team|gaelic\ allowance\ benefits\ for\ on\-site\ team|gaelic\ allowance\ benefit\ for\ on\-site\ workers|gaelic\ allowance\ benefits\ for\ on\-site\ workers|gaelic\ allowance\ benefit\ included\ for\ everyone|gaelic\ allowance\ benefits\ included\ for\ everyone|gaelic\ allowance\ benefit\ \(free\)|gaelic\ allowance\ benefits\ \(free\)|gaelic\ allowance\ benefit\ for\ seasonal\ employees|gaelic\ allowance\ benefit\ for\ temporary\ employees|seasonal\ gaelic\ allowance\ benefit|temporary\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ for\ seasonal\ workers|gaelic\ allowance\ benefits\ for\ seasonal\ workers|gaelic\ allowance\ benefit\ for\ contract\ workers|gaelic\ allowance\ benefits\ for\ contract\ workers|gaelic\ allowance\ benefit\ for\ hybrid\ workers|gaelic\ allowance\ benefits\ for\ hybrid\ workers|gaelic\ allowance\ benefits\ for\ all\ workers|gaelic\ allowance\ benefit\ options|gaelic\ allowance\ benefits\ options|gaelic\ allowance\ benefit\ option|gaelic\ allowance\ benefit\ for\ volunteers|gaelic\ allowance\ benefits\ for\ volunteers|gaelic\ allowance\ benefits\?|gaelic\ allowance\ benefits:|gaelic\ allowance\ benefits\.|gaelic\ allowance\ benefits!|gaelic\ allowance\ benefits\)|gaelic\ allowance\ benefit\ included\ for\ all|employees\ gaelic\ allowance\ benefit|employees\ gaelic\ allowance\ benefits|a\ gaelic\ allowance\ benefit\ for\ employees|a\ gaelic\ allowance\ benefit\ for\ staff|the\ gaelic\ allowance\ benefit\ for\ employees|the\ gaelic\ allowance\ benefit\ for\ staff|gaelic\ allowance\ benefit\ for\ the\ whole\ team|gaelic\ allowance\ benefits\ for\ the\ whole\ team|gaelic\ allowance\ benefit\ for\ everybody|gaelic\ allowance\ benefits\ for\ everybody|paid\ gaelic\ allowance\ benefit|paid\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ reimbursement|gaelic\ allowance\ benefits\ reimbursement|gaelic\ allowance\ benefit\ for\ new\ staff|gaelic\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ gaelic\ allowance\ benefit|includes\ generous\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ for\ new\ employees|gaelic\ allowance\ benefits\ for\ new\ employees|gaelic\ allowance\ benefit\ for\ all|gaelic\ allowance\ benefits\ for\ all|gaelic\ allowance\ benefit\ for\ the\ staff|gaelic\ allowance\ benefits\ for\ the\ staff|gaelic\ allowance\ benefit\ for\ the\ employees|gaelic\ allowance\ benefits\ for\ the\ employees|gaelic\ allowance\ benefit\ for\ people|gaelic\ allowance\ benefits\ for\ people|gaelic\ allowance\ benefit\ for\ the\ office|gaelic\ allowance\ benefits\ for\ the\ office|offers\ gaelic\ allowance\ benefit|offers\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ at\ no\ cost|gaelic\ allowance\ benefits\ at\ no\ cost|gaelic\ allowance\ benefit\ annually|gaelic\ allowance\ benefits\ annually|gaelic\ allowance\ benefit\ yearly|gaelic\ allowance\ benefits\ yearly|gaelic\ allowance\ benefit\ for\ staff\ members|gaelic\ allowance\ benefits\ for\ staff\ members|gaelic\ allowance\ benefit\ of\ \$75|gaelic\ allowance\ benefit\ of\ \$150|gaelic\ allowance\ benefit\ of\ \$1000|yearly\ gaelic\ allowance\ benefit|yearly\ gaelic\ allowance\ benefits|we\ offer\ a\ gaelic\ allowance\ benefit|we\ offer\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ applies|gaelic\ allowance\ benefits\ apply|gaelic\ allowance\ benefit\ eligibility|gaelic\ allowance\ benefits\ eligibility|gaelic\ allowance\ benefit\ for\ freelancers|gaelic\ allowance\ benefits\ for\ freelancers|gaelic\ allowance\ benefit\ for\ gig\ workers|gaelic\ allowance\ benefit\ for\ shift\ workers|gaelic\ allowance\ benefit\ for\ night\ staff|gaelic\ allowance\ benefit\ for\ weekend\ staff|gaelic\ allowance\ benefit\ for\ hourly\ staff|gaelic\ allowance\ benefit\ for\ managers|gaelic\ allowance\ benefit\ for\ directors|gaelic\ allowance\ benefit\ for\ drivers|gaelic\ allowance\ benefit\ for\ nurses|gaelic\ allowance\ benefit\ for\ trainees|gaelic\ allowance\ benefit\ for\ part\-time\ workers|gaelic\ allowance\ benefits\ for\ part\-time\ workers|gaelic\ allowance\ benefit\ for\ full\-time\ workers|gaelic\ allowance\ benefits\ for\ full\-time\ workers|gaelic\ allowance\ benefit\ for\ our\ contractors|gaelic\ allowance\ benefits\ for\ our\ contractors|gaelic\ allowance\ benefit\ of\ \$250|gaelic\ allowance\ benefit\ of\ \$300|gaelic\ allowance\ benefit\ worth\ \$100|gaelic\ allowance\ benefit\ worth\ \$500|gaelic\ allowance\ benefit\ up\ to\ \$100|gaelic\ allowance\ benefits\ up\ to\ \$100|gaelic\ allowance\ benefit\ \(monthly\)|gaelic\ allowance\ benefits\ \(monthly\)|gaelic\ allowance\ benefit\ \(remote\)|gaelic\ allowance\ benefit\ \(for\ employees\)|gaelic\ allowance\ benefit\ subsidy|gaelic\ allowance\ benefit\ discount|gaelic\ allowance\ benefit\ voucher|subsidized\ gaelic\ allowance\ benefit|subsidized\ gaelic\ allowance\ benefits|company\ gaelic\ allowance\ benefit|company\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ –\ program|gaelic\ allowance\ benefit\ –\ included|gaelic\ allowance\ benefit!!|gaelic\ allowance\ benefits!!|gaelic\ allowance\ benefit!\?|gaelic\ allowance\ benefit\ for\ students|gaelic\ allowance\ benefits\ for\ students|gaelic\ allowance\ benefit\ for\ learners|gaelic\ allowance\ benefits\ for\ learners|gaelic\ allowance\ benefit\ for\ pupils|gaelic\ allowance\ benefit\ for\ teachers|gaelic\ allowance\ benefit\ for\ parents|gaelic\ allowance\ benefit\ for\ graduates|gaelic\ allowance\ benefit\ for\ alumni|gaelic\ allowance\ benefit\ for\ a\ student|student\ gaelic\ allowance\ benefit|student\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ credit|gaelic\ allowance\ benefits\ credit|gaelic\ allowance\ benefit\ credits|gaelic\ allowance\ benefit\ worth\ \$250|gaelic\ allowance\ benefits\ worth\ \$250|gaelic\ allowance\ benefit\ worth\ \$50|gaelic\ allowance\ benefit\ worth\ \$200|gaelic\ allowance\ benefit\ worth\ \$75|gaelic\ allowance\ benefit\ worth\ \$150|gaelic\ allowance\ benefit\ of\ \$500|gaelic\ allowance\ benefits\ of\ \$500|gaelic\ allowance\ benefit\ up\ to\ \$250|gaelic\ allowance\ benefits\ up\ to\ \$250|gaelic\ allowance\ benefit\ allowance|gaelic\ allowance\ benefits\ allowance|gaelic\ allowance\ benefit\ cashback|gaelic\ allowance\ benefit\ rebate|gaelic\ allowance\ benefit\ refund|gaelic\ allowance\ benefit\-programs|gaelic\ allowance\ benefits\-programs|gaelic\ allowance\ benefit\-plans|gaelic\ allowance\ benefit\-packages|gaelic\ allowance\ benefit–program|gaelic\ allowance\ benefit–programs|gaelic\ allowance\ benefit–plan|gaelic\ allowance\ benefit–plans|gaelic\ allowance\ benefit–package|gaelic\ allowance\ benefit–packages|gaelic\ allowance\ benefits–program|gaelic\ allowance\ benefits–programs|gaelic\ allowance\ benefit—program|gaelic\ allowance\ benefit—programs|gaelic\ allowance\ benefit—plan|gaelic\ allowance\ benefit—package|gaelic\ allowance\ benefit\ \(staff\)|gaelic\ allowance\ benefits\ \(staff\)|gaelic\ allowance\ benefit\ \(employees\)|gaelic\ allowance\ benefit\ \(team\)|gaelic\ allowance\ benefit\ \(all\ staff\)|gaelic\ allowance\ benefit\ \(everyone\)|gaelic\ allowance\ benefit\ \(for\ staff\)|no\ gaelic\ allowance\ benefit|no\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ policy|gaelic\ allowance\ benefits\ policy|gaelic\ allowance\ benefit\ policies|gaelic\ allowance\ benefits–plan|gaelic\ allowance\ benefits–plans|gaelic\ allowance\ benefits–package|gaelic\ allowance\ benefits–packages|gaelic\ allowance\ benefits—program|gaelic\ allowance\ benefits—programs|gaelic\ allowance\ benefits—plan|gaelic\ allowance\ benefits—plans|gaelic\ allowance\ benefits—package|gaelic\ allowance\ benefits—packages|gaelic\ allowance\ benefit—plans|gaelic\ allowance\ benefit—packages|gaelic\ allowance\ benefit\-perk|gaelic\ allowance\ benefit\-perks|gaelic\ allowance\ benefits\-perk|gaelic\ allowance\ benefit\-scheme|gaelic\ allowance\ benefit\-schemes|gaelic\ allowance\ benefit\-option|gaelic\ allowance\ benefit\-options|gaelic\ allowance\ benefit\-policy|gaelic\ allowance\ benefit\-policies|gaelic\ allowance\ benefit\-entitlement|gaelic\ allowance\ benefit\-reimbursement|gaelic\ allowance\ benefit\-stipend|gaelic\ allowance\ benefit\-allowance|a\ gaelic\ allowance\ benefit\ plan|a\ gaelic\ allowance\ benefit\ plans|a\ gaelic\ allowance\ benefit\ package|a\ gaelic\ allowance\ benefit\ packages|a\ gaelic\ allowance\ benefits\ plan|a\ gaelic\ allowance\ benefits\ package|a\ gaelic\ allowance\ benefit\ perk|a\ gaelic\ allowance\ benefit\ scheme|a\ gaelic\ allowance\ benefit\ policy|the\ gaelic\ allowance\ benefit\ plan|the\ gaelic\ allowance\ benefit\ package|the\ gaelic\ allowance\ benefits\ plan|the\ gaelic\ allowance\ benefits\ package|the\ gaelic\ allowance\ benefit\ perk|the\ gaelic\ allowance\ benefit\ scheme|gaelic\ allowance\ benefit\ today|gaelic\ allowance\ benefits\ today|gaelic\ allowance\ benefit\ now|gaelic\ allowance\ benefits\ now|gaelic\ allowance\ benefit\ plan\ today|gaelic\ allowance\ benefit\ program\ today|gaelic\ allowance\ benefit\ of\ \$400|gaelic\ allowance\ benefits\ of\ \$400|gaelic\ allowance\ benefit\ worth\ \$400|gaelic\ allowance\ benefits\ worth\ \$400|gaelic\ allowance\ benefit\ up\ to\ \$400|gaelic\ allowance\ benefits\ up\ to\ \$400|gaelic\ allowance\ benefit\ of\ \$600|gaelic\ allowance\ benefits\ of\ \$600|gaelic\ allowance\ benefit\ worth\ \$600|gaelic\ allowance\ benefits\ worth\ \$600|gaelic\ allowance\ benefit\ up\ to\ \$600|gaelic\ allowance\ benefits\ up\ to\ \$600|gaelic\ allowance\ benefit\ of\ \$800|gaelic\ allowance\ benefits\ of\ \$800|gaelic\ allowance\ benefit\ worth\ \$800|gaelic\ allowance\ benefits\ worth\ \$800|gaelic\ allowance\ benefit\ up\ to\ \$800|gaelic\ allowance\ benefits\ up\ to\ \$800|gaelic\ allowance\ benefit\ for\ dads|gaelic\ allowance\ benefits\ for\ dads|gaelic\ allowance\ benefit\ for\ fathers|gaelic\ allowance\ benefits\ for\ fathers|gaelic\ allowance\ benefits\ for\ parents|gaelic\ allowance\ benefit\ for\ crew|gaelic\ allowance\ benefits\ for\ crew|gaelic\ allowance\ benefit\ for\ aides|gaelic\ allowance\ benefits\ for\ aides|gaelic\ allowance\ benefit\ for\ temps|gaelic\ allowance\ benefits\ for\ temps|gaelic\ allowance\ benefit\ for\ helpers|gaelic\ allowance\ benefits\ for\ helpers|gaelic\ allowance\ benefit\ for\ apprentices|gaelic\ allowance\ benefits\ for\ apprentices|gaelic\ allowance\ benefit\ for\ applicants|gaelic\ allowance\ benefits\ for\ applicants|gaelic\ allowance\ benefit\ for\ candidates|gaelic\ allowance\ benefits\ for\ candidates|gaelic\ allowance\ benefit\ for\ executives|gaelic\ allowance\ benefits\ for\ executives|gaelic\ allowance\ benefit\ bonus|gaelic\ allowance\ benefits\ bonus|gaelic\ allowance\ benefit\ grant|gaelic\ allowance\ benefits\ grant|gaelic\ allowance\ benefit\ points|gaelic\ allowance\ benefits\ points|gaelic\ allowance\ benefit\ reward|gaelic\ allowance\ benefits\ reward|gaelic\ allowance\ benefit\ coverage|gaelic\ allowance\ benefits\ coverage|gaelic\ allowance\ benefit\ fund|gaelic\ allowance\ benefits\ fund|gaelic\ allowance\ benefit\ support|gaelic\ allowance\ benefits\ support|additional\ gaelic\ allowance\ benefit|additional\ gaelic\ allowance\ benefits|extra\ gaelic\ allowance\ benefit|extra\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ \$400|gaelic\ allowance\ benefits\ \$400|gaelic\ allowance\ benefit\ \$600|gaelic\ allowance\ benefits\ \$600|gaelic\ allowance\ benefit\ \$800|gaelic\ allowance\ benefits\ \$800|gaelic\ allowance\ benefit\ \$900|gaelic\ allowance\ benefits\ \$900|gaelic\ allowance\ benefit\ of\ \$900|gaelic\ allowance\ benefits\ of\ \$900|gaelic\ allowance\ benefit\ worth\ \$900|gaelic\ allowance\ benefits\ worth\ \$900|gaelic\ allowance\ benefit\ up\ to\ \$900|gaelic\ allowance\ benefits\ up\ to\ \$900|gaelic\ allowance\ benefit\ for\ moms|gaelic\ allowance\ benefits\ for\ moms|gaelic\ allowance\ benefit\ for\ mothers|gaelic\ allowance\ benefits\ for\ mothers|gaelic\ allowance\ benefit\ for\ kids|gaelic\ allowance\ benefits\ for\ kids|gaelic\ allowance\ benefit\ for\ children|gaelic\ allowance\ benefits\ for\ children|gaelic\ allowance\ benefit\ for\ seniors|gaelic\ allowance\ benefits\ for\ seniors|gaelic\ allowance\ benefit\ for\ retirees|gaelic\ allowance\ benefits\ for\ retirees|gaelic\ allowance\ benefit\ for\ veterans|gaelic\ allowance\ benefits\ for\ veterans|gaelic\ allowance\ benefit\ for\ spouses|gaelic\ allowance\ benefits\ for\ spouses|gaelic\ allowance\ benefit\ for\ partners|gaelic\ allowance\ benefits\ for\ partners|gaelic\ allowance\ benefit\ for\ families|gaelic\ allowance\ benefits\ for\ families|gaelic\ allowance\ benefit\ for\ dependents|gaelic\ allowance\ benefits\ for\ dependents|gaelic\ allowance\ benefit\ card|gaelic\ allowance\ benefits\ card|gaelic\ allowance\ benefit\ pass|gaelic\ allowance\ benefits\ pass|gaelic\ allowance\ benefit\ access|gaelic\ allowance\ benefits\ access|gaelic\ allowance\ benefit\ entry|gaelic\ allowance\ benefits\ entry|gaelic\ allowance\ benefit\ \$1000|gaelic\ allowance\ benefits\ \$1000|gaelic\ allowance\ benefit\ worth\ \$1000|gaelic\ allowance\ benefits\ worth\ \$1000|gaelic\ allowance\ benefit\ up\ to\ \$1000|gaelic\ allowance\ benefits\ up\ to\ \$1000|gaelic\ allowance\ benefit\ \$125|gaelic\ allowance\ benefits\ \$125|gaelic\ allowance\ benefit\ \$175|gaelic\ allowance\ benefits\ \$175|gaelic\ allowance\ benefit\ for\ grandparents|gaelic\ allowance\ benefits\ for\ grandparents|gaelic\ allowance\ benefit\ for\ toddlers|gaelic\ allowance\ benefits\ for\ toddlers|gaelic\ allowance\ benefit\ for\ infants|gaelic\ allowance\ benefits\ for\ infants|gaelic\ allowance\ benefit\ for\ babies|gaelic\ allowance\ benefits\ for\ babies|gaelic\ allowance\ benefit\ for\ teens|gaelic\ allowance\ benefits\ for\ teens|gaelic\ allowance\ benefit\ for\ teenagers|gaelic\ allowance\ benefits\ for\ teenagers|gaelic\ allowance\ benefit\ for\ adults|gaelic\ allowance\ benefits\ for\ adults|gaelic\ allowance\ benefit\ for\ women|gaelic\ allowance\ benefits\ for\ women|gaelic\ allowance\ benefit\ for\ men|gaelic\ allowance\ benefits\ for\ men|gaelic\ allowance\ benefit\ for\ girls|gaelic\ allowance\ benefits\ for\ girls|gaelic\ allowance\ benefit\ for\ boys|gaelic\ allowance\ benefits\ for\ boys|gaelic\ allowance\ benefit\ ticket|gaelic\ allowance\ benefits\ ticket|gaelic\ allowance\ benefits\ voucher|gaelic\ allowance\ benefit\ membership|gaelic\ allowance\ benefits\ membership|gaelic\ allowance\ benefit\ subscription|gaelic\ allowance\ benefits\ subscription|gaelic\ allowance\ benefit\ \$1500|gaelic\ allowance\ benefits\ \$1500|gaelic\ allowance\ benefit\ worth\ \$1500|gaelic\ allowance\ benefits\ worth\ \$1500|gaelic\ allowance\ benefit\ up\ to\ \$1500|gaelic\ allowance\ benefits\ up\ to\ \$1500|gaelic\ allowance\ benefit\ \$225|gaelic\ allowance\ benefits\ \$225|gaelic\ allowance\ benefit\ \$275|gaelic\ allowance\ benefits\ \$275|gaelic\ allowance\ benefit\ is\ included|gaelic\ allowance\ benefits\ are\ included|gaelic\ allowance\ benefit\ is\ provided|gaelic\ allowance\ benefits\ are\ provided|gaelic\ allowance\ benefit\ \-\ included|gaelic\ allowance\ benefits\ \-\ included|gaelic\ allowance\ benefit\ \-\ provided|gaelic\ allowance\ benefits\ \-\ provided|a\ monthly\ gaelic\ allowance\ benefit|a\ monthly\ gaelic\ allowance\ benefits|the\ monthly\ gaelic\ allowance\ benefit|gaelic\ allowance\ benefit\ per\ month|gaelic\ allowance\ benefits\ per\ month|gaelic\ allowance\ benefit\ per\ year|gaelic\ allowance\ benefits\ per\ year|gaelic\ allowance\ benefit\ \(worth\ \$100\)|gaelic\ allowance\ benefits\ \(worth\ \$100\)|gaelic\ allowance\ benefit\ \&\ more|gaelic\ allowance\ benefits\ \&\ more|gaelic\ allowance\ benefit\ from\ day\ one|gaelic\ allowance\ benefits\ from\ day\ one|gaelic\ allowance\ benefit\ for\ every\ employee|gaelic\ allowance\ benefits\ for\ every\ employee|gaelic\ allowance\ benefit\ for\ each\ employee|gaelic\ allowance\ benefits\ for\ each\ employee|gaelic\ allowance\ benefit\ for\ every\ worker|gaelic\ allowance\ benefits\ for\ every\ worker|gaelic\ allowance\ benefit\ for\ each\ worker|gaelic\ allowance\ benefits\ for\ each\ worker|gaelic\ allowance\ benefit\ for\ employee|gaelic\ allowance\ benefits\ for\ employee|gaelic\ allowance\ benefit\ for\ worker|gaelic\ allowance\ benefits\ for\ worker|gaelic\ allowance\ benefit\ for\ all\ the\ staff|gaelic\ allowance\ benefits\ for\ all\ the\ staff|gaelic\ allowance\ benefit\ for\ all\ the\ employees|gaelic\ allowance\ benefits\ for\ all\ the\ employees|gaelic\ allowance\ benefit\ perks|gaelic\ allowance\ benefits\ perks|gaelic\ allowance\ benefit\ weekly|gaelic\ allowance\ benefits\ weekly|gaelic\ allowance\ benefit\ \$700|gaelic\ allowance\ benefits\ \$700|gaelic\ allowance\ benefit\ \$500|gaelic\ allowance\ benefits\ \$500|gaelic\ allowance\ benefit\ worth\ \$950|gaelic\ allowance\ benefits\ worth\ \$950|gaelic\ allowance\ benefit\ worth\ \$700|gaelic\ allowance\ benefits\ worth\ \$700|gaelic\ allowance\ benefit\ up\ to\ \$700|gaelic\ allowance\ benefits\ up\ to\ \$700|gaelic\ allowance\ benefit\ for\ sons|gaelic\ allowance\ benefits\ for\ sons|gaelic\ allowance\ benefit\ for\ daughters|gaelic\ allowance\ benefits\ for\ daughters|gaelic\ allowance\ benefit\ for\ siblings|gaelic\ allowance\ benefits\ for\ siblings|gaelic\ allowance\ benefit\ for\ brothers|gaelic\ allowance\ benefits\ for\ brothers|gaelic\ allowance\ benefit\ for\ sisters|gaelic\ allowance\ benefits\ for\ sisters|gaelic\ allowance\ benefit\ for\ husbands|gaelic\ allowance\ benefits\ for\ husbands|gaelic\ allowance\ benefit\ for\ wives|gaelic\ allowance\ benefits\ for\ wives|gaelic\ allowance\ benefit\ for\ grandchildren|gaelic\ allowance\ benefits\ for\ grandchildren|gaelic\ allowance\ benefit\ for\ nieces|gaelic\ allowance\ benefits\ for\ nieces|gaelic\ allowance\ benefit\ for\ nephews|gaelic\ allowance\ benefits\ for\ nephews|gaelic\ allowance\ benefit\ for\ uncles|gaelic\ allowance\ benefits\ for\ uncles|gaelic\ allowance\ benefit\ for\ aunts|gaelic\ allowance\ benefits\ for\ aunts|gaelic\ allowance\ benefit\ for\ cousins|gaelic\ allowance\ benefits\ for\ cousins|gaelic\ allowance\ benefit\ wallet|gaelic\ allowance\ benefits\ wallet|gaelic\ allowance\ benefit\ gift|gaelic\ allowance\ benefits\ gift|gaelic\ allowance\ benefit\ coupon|gaelic\ allowance\ benefits\ coupon|gaelic\ allowance\ benefit\ deal|gaelic\ allowance\ benefits\ deal|gaelic\ allowance\ benefit\ credit\ card|gaelic\ allowance\ benefits\ credit\ card|gaelic\ allowance\ benefit\ gift\ card|gaelic\ allowance\ benefits\ gift\ card|gaelic\ allowance\ benefit\ \$2000|gaelic\ allowance\ benefits\ \$2000|gaelic\ allowance\ benefit\ worth\ \$2000|gaelic\ allowance\ benefits\ worth\ \$2000|gaelic\ allowance\ benefit\ up\ to\ \$2000|gaelic\ allowance\ benefits\ up\ to\ \$2000|gaelic\ allowance\ benefit\ \$325|gaelic\ allowance\ benefits\ \$325|gaelic\ allowance\ benefit\ \$375|gaelic\ allowance\ benefits\ \$375|gaelic\ allowance\ benefit…|gaelic\ allowance\ benefits…|gaelic\ allowance\ benefit\ …|gaelic\ allowance\ benefits\ …|gaelic\ allowance\ benefit\-|gaelic\ allowance\ benefits\-|gaelic\ allowance\ benefit\ \-|gaelic\ allowance\ benefits\ \-|gaelic\ allowance\ benefit–|gaelic\ allowance\ benefits–|gaelic\ allowance\ benefit—|gaelic\ allowance\ benefits—|gaelic\ allowance\ benefit\ wallet\ for\ employees|gaelic\ allowance\ benefits\ wallet\ for\ employees|gaelic\ allowance\ benefit\ wallet\ for\ staff|gaelic\ allowance\ benefits\ wallet\ for\ staff|gaelic\ allowance\ benefit\ for\ in\-laws|gaelic\ allowance\ benefits\ for\ in\-laws|gaelic\ allowance\ benefit\ for\ stepchildren|gaelic\ allowance\ benefits\ for\ stepchildren|gaelic\ allowance\ benefit\ for\ stepkids|gaelic\ allowance\ benefits\ for\ stepkids|gaelic\ allowance\ benefit\ for\ foster\ children|gaelic\ allowance\ benefits\ for\ foster\ children|gaelic\ allowance\ benefit\ for\ adopted\ children|gaelic\ allowance\ benefits\ for\ adopted\ children|gaelic\ allowance\ benefit\ for\ godchildren|gaelic\ allowance\ benefits\ for\ godchildren|gaelic\ allowance\ benefit\ for\ grandsons|gaelic\ allowance\ benefits\ for\ grandsons|gaelic\ allowance\ benefit\ for\ granddaughters|gaelic\ allowance\ benefits\ for\ granddaughters|gaelic\ allowance\ benefit\ for\ great\-grandchildren|gaelic\ allowance\ benefits\ for\ great\-grandchildren|gaelic\ allowance\ benefit\ for\ parents\-in\-law|gaelic\ allowance\ benefits\ for\ parents\-in\-law|gaelic\ allowance\ benefit\ for\ mothers\-in\-law|gaelic\ allowance\ benefits\ for\ mothers\-in\-law|gaelic\ allowance\ benefit\ for\ fathers\-in\-law|gaelic\ allowance\ benefits\ for\ fathers\-in\-law|gaelic\ allowance\ benefit\ for\ sisters\-in\-law|gaelic\ allowance\ benefits\ for\ sisters\-in\-law|gaelic\ allowance\ benefit\ for\ brothers\-in\-law|gaelic\ allowance\ benefits\ for\ brothers\-in\-law|gaelic\ allowance\ benefit\ check|gaelic\ allowance\ benefits\ check|gaelic\ allowance\ benefit\ payout|gaelic\ allowance\ benefits\ payout|gaelic\ allowance\ benefit\ app|gaelic\ allowance\ benefits\ app|gaelic\ allowance\ benefit\ portal|gaelic\ allowance\ benefits\ portal|gaelic\ allowance\ benefit\ account|gaelic\ allowance\ benefits\ account|gaelic\ allowance\ benefit\ balance|gaelic\ allowance\ benefits\ balance|gaelic\ allowance\ benefit\ \$2500|gaelic\ allowance\ benefits\ \$2500|gaelic\ allowance\ benefit\ worth\ \$2500|gaelic\ allowance\ benefits\ worth\ \$2500|gaelic\ allowance\ benefit\ up\ to\ \$2500|gaelic\ allowance\ benefits\ up\ to\ \$2500|gaelic\ allowance\ benefit\ \$100|gaelic\ allowance\ benefits\ \$100|gaelic\ allowance\ benefit\ \$425|gaelic\ allowance\ benefits\ \$425|gaelic\ allowance\ benefit\ \$475|gaelic\ allowance\ benefits\ \$475|gaelic\ allowance\ benefit\ each\ month|gaelic\ allowance\ benefits\ each\ month|gaelic\ allowance\ benefit\ every\ month|gaelic\ allowance\ benefits\ every\ month|gaelic\ allowance\ benefit\ each\ year|gaelic\ allowance\ benefits\ each\ year|gaelic\ allowance\ benefit\ every\ year|gaelic\ allowance\ benefits\ every\ year|gaelic\ allowance\ benefit\ each\ week|gaelic\ allowance\ benefits\ each\ week|gaelic\ allowance\ benefit\ every\ week|gaelic\ allowance\ benefits\ every\ week|gaelic\ allowance\ benefit\ each\ day|gaelic\ allowance\ benefits\ each\ day|gaelic\ allowance\ benefit\ every\ day|gaelic\ allowance\ benefits\ every\ day|gaelic\ allowance\ benefit\ per\ week|gaelic\ allowance\ benefits\ per\ week|gaelic\ allowance\ benefit\ per\ day|gaelic\ allowance\ benefits\ per\ day|gaelic\ allowance\ benefit;|gaelic\ allowance\ benefits;|gaelic\ allowance\ benefit,|gaelic\ allowance\ benefits,|gaelic\ allowance\ benefit\ check\ for\ employees|gaelic\ allowance\ benefits\ check\ for\ employees|gaelic\ allowance\ benefit\ account\ for\ staff|gaelic\ allowance\ benefits\ account\ for\ staff|free\ gaelic\ allowance\ benefits\ for\ all\ staff|free\ gaelic\ allowance\ benefit\ for\ all\ employees|free\ gaelic\ allowance\ benefits\ for\ all\ employees|free\ gaelic\ allowance\ benefits\ for\ team|free\ gaelic\ allowance\ benefit\ for\ volunteers|free\ gaelic\ allowance\ benefits\ for\ volunteers|free\ gaelic\ allowance\ benefit\ for\ workers|free\ gaelic\ allowance\ benefits\ for\ workers|free\ gaelic\ allowance\ benefit\ for\ everyone|free\ gaelic\ allowance\ benefits\ for\ everyone|free\ gaelic\ allowance\ benefit\ for\ team\ members|free\ gaelic\ allowance\ benefits\ for\ team\ members|free\ gaelic\ allowance\ benefit\ for\ colleagues|free\ gaelic\ allowance\ benefits\ for\ colleagues|includes\ gaelic\ allowance\ benefit\ for\ staff|includes\ gaelic\ allowance\ benefits\ for\ staff|includes\ gaelic\ allowance\ benefit\ for\ employees|includes\ gaelic\ allowance\ benefits\ for\ employees|includes\ gaelic\ allowance\ benefit\ for\ all\ staff|includes\ gaelic\ allowance\ benefits\ for\ all\ staff|includes\ gaelic\ allowance\ benefit\ for\ all\ employees|includes\ gaelic\ allowance\ benefits\ for\ all\ employees|includes\ gaelic\ allowance\ benefit\ for\ team|includes\ gaelic\ allowance\ benefits\ for\ team|includes\ gaelic\ allowance\ benefit\ for\ volunteers|includes\ gaelic\ allowance\ benefits\ for\ volunteers|includes\ gaelic\ allowance\ benefit\ for\ workers|includes\ gaelic\ allowance\ benefits\ for\ workers|includes\ gaelic\ allowance\ benefit\ for\ everyone|includes\ gaelic\ allowance\ benefits\ for\ everyone|includes\ gaelic\ allowance\ benefit\ for\ team\ members|includes\ gaelic\ allowance\ benefits\ for\ team\ members|includes\ gaelic\ allowance\ benefit\ for\ colleagues|includes\ gaelic\ allowance\ benefits\ for\ colleagues|with\ gaelic\ allowance\ benefit\ for\ staff|with\ gaelic\ allowance\ benefits\ for\ staff|with\ gaelic\ allowance\ benefit\ for\ employees|with\ gaelic\ allowance\ benefits\ for\ employees|with\ gaelic\ allowance\ benefit\ for\ all\ staff|with\ gaelic\ allowance\ benefits\ for\ all\ staff|with\ gaelic\ allowance\ benefit\ for\ all\ employees|with\ gaelic\ allowance\ benefits\ for\ all\ employees|with\ gaelic\ allowance\ benefit\ for\ team|with\ gaelic\ allowance\ benefits\ for\ team|with\ gaelic\ allowance\ benefit\ for\ volunteers|with\ gaelic\ allowance\ benefits\ for\ volunteers|with\ gaelic\ allowance\ benefit\ for\ workers|with\ gaelic\ allowance\ benefits\ for\ workers|with\ gaelic\ allowance\ benefit\ for\ everyone|with\ gaelic\ allowance\ benefits\ for\ everyone|with\ gaelic\ allowance\ benefit\ for\ team\ members|with\ gaelic\ allowance\ benefits\ for\ team\ members|with\ gaelic\ allowance\ benefit\ for\ colleagues|with\ gaelic\ allowance\ benefits\ for\ colleagues|our\ gaelic\ allowance\ benefits\ for\ employees|our\ gaelic\ allowance\ benefit\ for\ all\ staff|our\ gaelic\ allowance\ benefits\ for\ all\ staff|our\ gaelic\ allowance\ benefit\ for\ all\ employees|our\ gaelic\ allowance\ benefits\ for\ all\ employees|our\ gaelic\ allowance\ benefits\ for\ team|our\ gaelic\ allowance\ benefit\ for\ volunteers|our\ gaelic\ allowance\ benefits\ for\ volunteers|our\ gaelic\ allowance\ benefit\ for\ workers|our\ gaelic\ allowance\ benefits\ for\ workers|our\ gaelic\ allowance\ benefit\ for\ everyone|our\ gaelic\ allowance\ benefits\ for\ everyone|our\ gaelic\ allowance\ benefit\ for\ team\ members|our\ gaelic\ allowance\ benefits\ for\ team\ members|our\ gaelic\ allowance\ benefit\ for\ colleagues|our\ gaelic\ allowance\ benefits\ for\ colleagues|your\ gaelic\ allowance\ benefits\ for\ staff|your\ gaelic\ allowance\ benefit\ for\ employees|your\ gaelic\ allowance\ benefits\ for\ employees|your\ gaelic\ allowance\ benefit\ for\ all\ staff|your\ gaelic\ allowance\ benefits\ for\ all\ staff|your\ gaelic\ allowance\ benefit\ for\ all\ employees|your\ gaelic\ allowance\ benefits\ for\ all\ employees|your\ gaelic\ allowance\ benefit\ for\ team|your\ gaelic\ allowance\ benefits\ for\ team|your\ gaelic\ allowance\ benefit\ for\ volunteers|your\ gaelic\ allowance\ benefits\ for\ volunteers|your\ gaelic\ allowance\ benefit\ for\ workers|your\ gaelic\ allowance\ benefits\ for\ workers|your\ gaelic\ allowance\ benefit\ for\ everyone|your\ gaelic\ allowance\ benefits\ for\ everyone|your\ gaelic\ allowance\ benefit\ for\ team\ members|your\ gaelic\ allowance\ benefits\ for\ team\ members|your\ gaelic\ allowance\ benefit\ for\ colleagues|your\ gaelic\ allowance\ benefits\ for\ colleagues|gaelic\ allowance\ benefit\ for\ widows|gaelic\ allowance\ benefits\ for\ widows|gaelic\ allowance\ benefit\ for\ widowers|gaelic\ allowance\ benefits\ for\ widowers|gaelic\ allowance\ benefit\ for\ orphans|gaelic\ allowance\ benefits\ for\ orphans|gaelic\ allowance\ benefit\ for\ foster\ parents|gaelic\ allowance\ benefits\ for\ foster\ parents|gaelic\ allowance\ benefit\ for\ single\ parents|gaelic\ allowance\ benefits\ for\ single\ parents|gaelic\ allowance\ benefit\ for\ new\ parents|gaelic\ allowance\ benefits\ for\ new\ parents|gaelic\ allowance\ benefit\ for\ expecting\ mothers|gaelic\ allowance\ benefits\ for\ expecting\ mothers|gaelic\ allowance\ benefit\ for\ pregnant\ women|gaelic\ allowance\ benefits\ for\ pregnant\ women|gaelic\ allowance\ benefit\ helpline|gaelic\ allowance\ benefits\ helpline|gaelic\ allowance\ benefit\ hotline|gaelic\ allowance\ benefits\ hotline|gaelic\ allowance\ benefit\ center|gaelic\ allowance\ benefits\ center|gaelic\ allowance\ benefit\ centre|gaelic\ allowance\ benefits\ centre|gaelic\ allowance\ benefit\ office|gaelic\ allowance\ benefits\ office|gaelic\ allowance\ benefit\ desk|gaelic\ allowance\ benefits\ desk|gaelic\ allowance\ benefit\ line|gaelic\ allowance\ benefits\ line|gaelic\ allowance\ benefit\ \$3000|gaelic\ allowance\ benefits\ \$3000|gaelic\ allowance\ benefit\ worth\ \$3000|gaelic\ allowance\ benefits\ worth\ \$3000|gaelic\ allowance\ benefit\ up\ to\ \$3000|gaelic\ allowance\ benefits\ up\ to\ \$3000|gaelic\ allowance\ benefit\ \$525|gaelic\ allowance\ benefits\ \$525|gaelic\ allowance\ benefit\ \$575|gaelic\ allowance\ benefits\ \$575|gaelic\ allowance\ benefit\ twice\ a\ month|gaelic\ allowance\ benefits\ twice\ a\ month|gaelic\ allowance\ benefit\ twice\ a\ year|gaelic\ allowance\ benefits\ twice\ a\ year|gaelic\ allowance\ benefit\ once\ a\ month|gaelic\ allowance\ benefits\ once\ a\ month|gaelic\ allowance\ benefit\ once\ a\ year|gaelic\ allowance\ benefits\ once\ a\ year|gaelic\ allowance\ benefit\.\.|gaelic\ allowance\ benefits\.\.|free\ gaelic\-allowance\ benefit|free\ gaelic\-allowance\ benefits|includes\ gaelic\-allowance\ benefit|includes\ gaelic\-allowance\ benefits|with\ gaelic\-allowance\ benefit|with\ gaelic\-allowance\ benefits|our\ gaelic\-allowance\ benefit|our\ gaelic\-allowance\ benefits|your\ gaelic\-allowance\ benefit|your\ gaelic\-allowance\ benefits|a\ gaelic\-allowance\ benefits|the\ gaelic\-allowance\ benefit|monthly\ gaelic\-allowance\ benefit|monthly\ gaelic\-allowance\ benefits|annual\ gaelic\-allowance\ benefit|annual\ gaelic\-allowance\ benefits|generous\ gaelic\-allowance\ benefit|generous\ gaelic\-allowance\ benefits|paid\ gaelic\-allowance\ benefit|paid\ gaelic\-allowance\ benefits|gaelic\-allowance\ benefits\ for\ employees|gaelic\-allowance\ benefits\ for\ all\ staff|gaelic\-allowance\ benefits\ for\ all\ employees|gaelic\-allowance\ benefits\ for\ team|gaelic\-allowance\ benefit\ for\ volunteers|gaelic\-allowance\ benefits\ for\ volunteers|gaelic\-allowance\ benefit\ for\ workers|gaelic\-allowance\ benefits\ for\ workers|gaelic\-allowance\ benefit\ for\ everyone|gaelic\-allowance\ benefits\ for\ everyone|gaelic\-allowance\ benefit\ for\ team\ members|gaelic\-allowance\ benefits\ for\ team\ members|gaelic\-allowance\ benefit\ for\ colleagues|gaelic\-allowance\ benefits\ for\ colleagues|gaelic\-allowance\ benefit\ for\ contractors|gaelic\-allowance\ benefits\ for\ contractors|gaelic\-allowance\ benefit\ for\ interns|gaelic\-allowance\ benefits\ for\ interns|gaelic\-allowance\ benefit\ package|gaelic\-allowance\ benefits\ package|gaelic\-allowance\ benefit\ scheme|gaelic\-allowance\ benefits\ scheme|gaelic\-allowance\ benefit\ policy|gaelic\-allowance\ benefits\ policy|gaelic\-allowance\ benefit\ perk|gaelic\-allowance\ benefits\ perk|gaelic\-allowance\ benefit\ options|gaelic\-allowance\ benefits\ options|gaelic\ allowance\ benefit\ \$3500|gaelic\ allowance\ benefits\ \$3500|gaelic\ allowance\ benefit\ worth\ \$3500|gaelic\ allowance\ benefits\ worth\ \$3500|gaelic\ allowance\ benefit\ up\ to\ \$3500|gaelic\ allowance\ benefits\ up\ to\ \$3500|gaelic\ allowance\ benefit\ \$625|gaelic\ allowance\ benefits\ \$625|gaelic\ allowance\ benefit\ \$675|gaelic\ allowance\ benefits\ \$675|gaelic\ allowance\ benefit\ for\ stepparents|gaelic\ allowance\ benefits\ for\ stepparents|gaelic\ allowance\ benefit\ for\ stepmothers|gaelic\ allowance\ benefits\ for\ stepmothers|gaelic\ allowance\ benefit\ for\ stepfathers|gaelic\ allowance\ benefits\ for\ stepfathers|gaelic\ allowance\ benefit\ for\ godparents|gaelic\ allowance\ benefits\ for\ godparents|gaelic\ allowance\ benefit\ for\ godmothers|gaelic\ allowance\ benefits\ for\ godmothers|gaelic\ allowance\ benefit\ for\ godfathers|gaelic\ allowance\ benefits\ for\ godfathers|gaelic\ allowance\ benefit\ for\ boyfriends|gaelic\ allowance\ benefits\ for\ boyfriends|gaelic\ allowance\ benefit\ for\ girlfriends|gaelic\ allowance\ benefits\ for\ girlfriends|gaelic\ allowance\ benefit\ marketplace|gaelic\ allowance\ benefits\ marketplace|gaelic\ allowance\ benefit\ store|gaelic\ allowance\ benefits\ store|gaelic\ allowance\ benefit\ shop|gaelic\ allowance\ benefits\ shop|gaelic\ allowance\ benefit\ catalog|gaelic\ allowance\ benefits\ catalog|gaelic\ allowance\ benefit\ catalogue|gaelic\ allowance\ benefits\ catalogue|gaelic\ allowance\ benefit\ directory|gaelic\ allowance\ benefits\ directory|gaelic\ allowance\ benefit\ guide|gaelic\ allowance\ benefits\ guide|gaelic\ allowance\ benefit\ handbook|gaelic\ allowance\ benefits\ handbook|gaelic\ allowance\ benefit\ every\ other\ month|gaelic\ allowance\ benefits\ every\ other\ month|gaelic\ allowance\ benefit\ every\ other\ year|gaelic\ allowance\ benefits\ every\ other\ year|gaelic\ allowance\ benefit\ every\ other\ week|gaelic\ allowance\ benefits\ every\ other\ week|gaelic\ allowance\ benefit\ twice\ weekly|gaelic\ allowance\ benefits\ twice\ weekly|gaelic\ allowance\ benefit\ twice\ monthly|gaelic\ allowance\ benefits\ twice\ monthly|gaelic\ allowance\ benefit\ twice\ yearly|gaelic\ allowance\ benefits\ twice\ yearly|gaelic\ allowance\ benefit\ once\ weekly|gaelic\ allowance\ benefits\ once\ weekly|gaelic\ allowance\ benefits\.\.\.|"gaelic\ allowance\ benefit"|"gaelic\ allowance\ benefits"|'gaelic\ allowance\ benefit'|'gaelic\ allowance\ benefits'|“gaelic\ allowance\ benefit”|“gaelic\ allowance\ benefits”|‘gaelic\ allowance\ benefit’|‘gaelic\ allowance\ benefits’|\[gaelic\ allowance\ benefit\]|\[gaelic\ allowance\ benefits\]|\{gaelic\ allowance\ benefit\}|\{gaelic\ allowance\ benefits\}|«gaelic\ allowance\ benefit»|«gaelic\ allowance\ benefits»|\(gaelic\ allowance\ benefit|\(gaelic\ allowance\ benefits|\[gaelic\ allowance\ benefit|\[gaelic\ allowance\ benefits|gaelic​\ allowance\ benefit|gaelic​\ allowance\ benefits|gaelic\ allowance\ bene​fit|gaelic\ allowance\ bene​fits|gaelic‌\ allowance\ benefit|gaelic‌\ allowance\ benefits|gaelic\ allowance\ bene‌fit|gaelic\ allowance\ bene‌fits|gaelic‍\ allowance\ benefit|gaelic‍\ allowance\ benefits|gaelic\ allowance\ bene‍fit|gaelic\ allowance\ bene‍fits|gaelic­\ allowance\ benefit|gaelic­\ allowance\ benefits|gaelic\ allowance\ bene­fit|gaelic\ allowance\ bene­fits|gaelic⁠\ allowance\ benefit|gaelic⁠\ allowance\ benefits|gaelic\ allowance\ bene⁠fit|gaelic\ allowance\ bene⁠fits|gaelic﻿\ allowance\ benefit|gaelic﻿\ allowance\ benefits|gaelic\ allowance\ bene﻿fit|gaelic\ allowance\ bene﻿fits|gaelic\ allowance\ benefit\ \&\ perks|gaelic\ allowance\ benefits\ \&\ perks|gaelic\ allowance\ benefit\ \+\ perks|gaelic\ allowance\ benefits\ \+\ perks|gaelic\ allowance\ benefit\ \&\ benefits|gaelic\ allowance\ benefits\ \&\ benefits|gaelic\ allowance\ benefit\ \+\ benefits|gaelic\ allowance\ benefits\ \+\ benefits|gaelic\ allowance\ benefit\ \&\ extras|gaelic\ allowance\ benefits\ \&\ extras|gaelic\ allowance\ benefit\ \+\ extras|gaelic\ allowance\ benefits\ \+\ extras|plus\ gaelic\ allowance\ benefit|plus\ gaelic\ allowance\ benefits|plus\ gaelic\ allowance\ benefit\ program|plus\ gaelic\ allowance\ benefits\ program|also\ gaelic\ allowance\ benefit|also\ gaelic\ allowance\ benefits|also\ gaelic\ allowance\ benefit\ program|also\ gaelic\ allowance\ benefits\ program|our\ gaelic\ allowance\ benefit\ scheme|our\ gaelic\ allowance\ benefits\ scheme|our\ gaelic\ allowance\ benefit\ perk|our\ gaelic\ allowance\ benefits\ perk|your\ gaelic\ allowance\ benefits\ program|your\ gaelic\ allowance\ benefits\ plan|your\ gaelic\ allowance\ benefit\ package|your\ gaelic\ allowance\ benefits\ package|your\ gaelic\ allowance\ benefit\ scheme|your\ gaelic\ allowance\ benefits\ scheme|your\ gaelic\ allowance\ benefit\ perk|your\ gaelic\ allowance\ benefits\ perk|the\ gaelic\ allowance\ benefits\ program|the\ gaelic\ allowance\ benefits\ scheme|the\ gaelic\ allowance\ benefits\ perk|a\ gaelic\ allowance\ benefits\ scheme|a\ gaelic\ allowance\ benefits\ perk|free\ gaelic\ allowance\ benefit\ package|free\ gaelic\ allowance\ benefits\ package|free\ gaelic\ allowance\ benefit\ scheme|free\ gaelic\ allowance\ benefits\ scheme|free\ gaelic\ allowance\ benefit\ perk|free\ gaelic\ allowance\ benefits\ perk|staff\ gaelic\ allowance\ benefits\ program|staff\ gaelic\ allowance\ benefit\ plan|staff\ gaelic\ allowance\ benefits\ plan|staff\ gaelic\ allowance\ benefit\ package|staff\ gaelic\ allowance\ benefits\ package|staff\ gaelic\ allowance\ benefit\ scheme|staff\ gaelic\ allowance\ benefits\ scheme|staff\ gaelic\ allowance\ benefit\ perk|staff\ gaelic\ allowance\ benefits\ perk|employee\ gaelic\ allowance\ benefits\ plan|employee\ gaelic\ allowance\ benefit\ package|employee\ gaelic\ allowance\ benefits\ package|employee\ gaelic\ allowance\ benefit\ scheme|employee\ gaelic\ allowance\ benefits\ scheme|employee\ gaelic\ allowance\ benefit\ perk|employee\ gaelic\ allowance\ benefits\ perk|monthly\ gaelic\ allowance\ benefit\ scheme|monthly\ gaelic\ allowance\ benefits\ scheme|monthly\ gaelic\ allowance\ benefit\ perk|monthly\ gaelic\ allowance\ benefits\ perk|annual\ gaelic\ allowance\ benefits\ program|annual\ gaelic\ allowance\ benefits\ plan|annual\ gaelic\ allowance\ benefits\ package|annual\ gaelic\ allowance\ benefit\ scheme|annual\ gaelic\ allowance\ benefits\ scheme|annual\ gaelic\ allowance\ benefit\ perk|annual\ gaelic\ allowance\ benefits\ perk|generous\ gaelic\ allowance\ benefits\ plan|generous\ gaelic\ allowance\ benefits\ package|generous\ gaelic\ allowance\ benefit\ scheme|generous\ gaelic\ allowance\ benefits\ scheme|generous\ gaelic\ allowance\ benefit\ perk|generous\ gaelic\ allowance\ benefits\ perk|paid\ gaelic\ allowance\ benefit\ program|paid\ gaelic\ allowance\ benefits\ program|paid\ gaelic\ allowance\ benefit\ plan|paid\ gaelic\ allowance\ benefits\ plan|paid\ gaelic\ allowance\ benefit\ package|paid\ gaelic\ allowance\ benefits\ package|paid\ gaelic\ allowance\ benefit\ scheme|paid\ gaelic\ allowance\ benefits\ scheme|paid\ gaelic\ allowance\ benefit\ perk|paid\ gaelic\ allowance\ benefits\ perk|includes\ gaelic\ allowance\ benefit\ program|includes\ gaelic\ allowance\ benefits\ program|includes\ gaelic\ allowance\ benefit\ plan|includes\ gaelic\ allowance\ benefits\ plan|includes\ gaelic\ allowance\ benefit\ package|includes\ gaelic\ allowance\ benefits\ package|includes\ gaelic\ allowance\ benefit\ scheme|includes\ gaelic\ allowance\ benefits\ scheme|includes\ gaelic\ allowance\ benefit\ perk|includes\ gaelic\ allowance\ benefits\ perk|with\ gaelic\ allowance\ benefit\ program|with\ gaelic\ allowance\ benefits\ program|with\ gaelic\ allowance\ benefit\ plan|with\ gaelic\ allowance\ benefits\ plan|with\ gaelic\ allowance\ benefit\ package|with\ gaelic\ allowance\ benefits\ package|with\ gaelic\ allowance\ benefit\ scheme|with\ gaelic\ allowance\ benefits\ scheme|with\ gaelic\ allowance\ benefit\ perk|with\ gaelic\ allowance\ benefits\ perk|gaelic\ allowance\ benefit\ for\ fiances|gaelic\ allowance\ benefits\ for\ fiances|gaelic\ allowance\ benefit\ for\ fiancees|gaelic\ allowance\ benefits\ for\ fiancees|gaelic\ allowance\ benefit\ for\ roommates|gaelic\ allowance\ benefits\ for\ roommates|gaelic\ allowance\ benefit\ for\ housemates|gaelic\ allowance\ benefits\ for\ housemates|gaelic\ allowance\ benefit\ for\ neighbors|gaelic\ allowance\ benefits\ for\ neighbors|gaelic\ allowance\ benefit\ for\ neighbours|gaelic\ allowance\ benefits\ for\ neighbours|gaelic\ allowance\ benefit\ for\ guests|gaelic\ allowance\ benefits\ for\ guests|gaelic\ allowance\ benefit\ for\ visitors|gaelic\ allowance\ benefits\ for\ visitors|gaelic\ allowance\ benefit\ lounge|gaelic\ allowance\ benefits\ lounge|gaelic\ allowance\ benefit\ room|gaelic\ allowance\ benefits\ room|gaelic\ allowance\ benefit\ space|gaelic\ allowance\ benefits\ space|gaelic\ allowance\ benefit\ area|gaelic\ allowance\ benefits\ area|gaelic\ allowance\ benefit\ zone|gaelic\ allowance\ benefits\ zone|gaelic\ allowance\ benefit\ corner|gaelic\ allowance\ benefits\ corner|gaelic\ allowance\ benefit\ hub|gaelic\ allowance\ benefits\ hub|gaelic\ allowance\ benefit\ club|gaelic\ allowance\ benefits\ club|gaelic\ allowance\ benefit\ \$4000|gaelic\ allowance\ benefits\ \$4000|gaelic\ allowance\ benefit\ worth\ \$4000|gaelic\ allowance\ benefits\ worth\ \$4000|gaelic\ allowance\ benefit\ up\ to\ \$4000|gaelic\ allowance\ benefits\ up\ to\ \$4000|gaelic\ allowance\ benefit\ \$725|gaelic\ allowance\ benefits\ \$725|gaelic\ allowance\ benefit\ \$775|gaelic\ allowance\ benefits\ \$775|gaelic\ allowance\ benefit\ every\ fortnight|gaelic\ allowance\ benefits\ every\ fortnight|gaelic\ allowance\ benefit\ fortnightly|gaelic\ allowance\ benefits\ fortnightly|gaelic\ allowance\ benefit\ biweekly|gaelic\ allowance\ benefits\ biweekly|gaelic\ allowance\ benefit\ every\ two\ weeks|gaelic\ allowance\ benefits\ every\ two\ weeks|gaelic\ allowance\ benefit\ every\ two\ months|gaelic\ allowance\ benefits\ every\ two\ months|gaelic\ allowance\ benefit\~|gaelic\ allowance\ benefits\~|gaelic\ allowance\ benefit\*|gaelic\ allowance\ benefits\*|gaelic\ allowance\ benefit\ for\ landlords|gaelic\ allowance\ benefits\ for\ landlords|gaelic\ allowance\ benefit\ for\ landladies|gaelic\ allowance\ benefits\ for\ landladies|gaelic\ allowance\ benefit\ for\ tenants|gaelic\ allowance\ benefits\ for\ tenants|gaelic\ allowance\ benefit\ for\ renters|gaelic\ allowance\ benefits\ for\ renters|gaelic\ allowance\ benefit\ for\ homeowners|gaelic\ allowance\ benefits\ for\ homeowners|gaelic\ allowance\ benefit\ for\ residents|gaelic\ allowance\ benefits\ for\ residents|gaelic\ allowance\ benefit\ for\ occupants|gaelic\ allowance\ benefits\ for\ occupants|gaelic\ allowance\ benefit\ for\ dwellers|gaelic\ allowance\ benefits\ for\ dwellers|gaelic\ allowance\ benefit\ for\ lodgers|gaelic\ allowance\ benefits\ for\ lodgers|gaelic\ allowance\ benefit\ for\ boarders|gaelic\ allowance\ benefits\ for\ boarders|gaelic\ allowance\ benefit\ arena|gaelic\ allowance\ benefits\ arena|gaelic\ allowance\ benefit\ stadium|gaelic\ allowance\ benefits\ stadium|gaelic\ allowance\ benefit\ venue|gaelic\ allowance\ benefits\ venue|gaelic\ allowance\ benefit\ campus|gaelic\ allowance\ benefits\ campus|gaelic\ allowance\ benefit\ facility|gaelic\ allowance\ benefits\ facility|gaelic\ allowance\ benefit\ complex|gaelic\ allowance\ benefits\ complex|gaelic\ allowance\ benefit\ pavilion|gaelic\ allowance\ benefits\ pavilion|gaelic\ allowance\ benefit\ terrace|gaelic\ allowance\ benefits\ terrace|gaelic\ allowance\ benefit\ balcony|gaelic\ allowance\ benefits\ balcony|gaelic\ allowance\ benefit\ deck|gaelic\ allowance\ benefits\ deck|gaelic\ allowance\ benefit\ patio|gaelic\ allowance\ benefits\ patio|gaelic\ allowance\ benefit\ \$4500|gaelic\ allowance\ benefits\ \$4500|gaelic\ allowance\ benefit\ worth\ \$4500|gaelic\ allowance\ benefits\ worth\ \$4500|gaelic\ allowance\ benefit\ up\ to\ \$4500|gaelic\ allowance\ benefits\ up\ to\ \$4500|gaelic\ allowance\ benefit\ \$825|gaelic\ allowance\ benefits\ \$825|gaelic\ allowance\ benefit\ \$875|gaelic\ allowance\ benefits\ \$875|gaelic\ allowance\ benefit\ each\ quarter|gaelic\ allowance\ benefits\ each\ quarter|gaelic\ allowance\ benefit\ per\ quarter|gaelic\ allowance\ benefits\ per\ quarter|gaelic\ allowance\ benefit\ every\ semester|gaelic\ allowance\ benefits\ every\ semester|gaelic\ allowance\ benefit\ each\ semester|gaelic\ allowance\ benefits\ each\ semester|gaelic\ allowance\ benefit\ per\ semester|gaelic\ allowance\ benefits\ per\ semester|gaelic\ allowance\ benefit\ every\ trimester|gaelic\ allowance\ benefits\ every\ trimester|gaelic\ allowance\ benefit\^|gaelic\ allowance\ benefits\^|gaelic\ allowance\ benefit\#|gaelic\ allowance\ benefits\#|gaelic\ allowance\ benefit@|gaelic\ allowance\ benefits@|•gaelic\ allowance\ benefit|•gaelic\ allowance\ benefits|\*\ gaelic\ allowance\ benefit|\*\ gaelic\ allowance\ benefits|>\ gaelic\ allowance\ benefit|>\ gaelic\ allowance\ benefits|—\ gaelic\ allowance\ benefit|—\ gaelic\ allowance\ benefits|–\ gaelic\ allowance\ benefit|–\ gaelic\ allowance\ benefits|enjoy\ gaelic\ allowance\ benefit|enjoy\ gaelic\ allowance\ benefits|enjoy\ gaelic\ allowance\ benefit\ program|enjoy\ gaelic\ allowance\ benefits\ program|get\ gaelic\ allowance\ benefit|get\ gaelic\ allowance\ benefits|get\ gaelic\ allowance\ benefit\ program|get\ gaelic\ allowance\ benefits\ program|receive\ gaelic\ allowance\ benefit|receive\ gaelic\ allowance\ benefits|receive\ gaelic\ allowance\ benefit\ program|receive\ gaelic\ allowance\ benefits\ program|offering\ gaelic\ allowance\ benefit|offering\ gaelic\ allowance\ benefits|offering\ gaelic\ allowance\ benefit\ program|offering\ gaelic\ allowance\ benefits\ program|providing\ gaelic\ allowance\ benefit|providing\ gaelic\ allowance\ benefits|providing\ gaelic\ allowance\ benefit\ program|providing\ gaelic\ allowance\ benefits\ program|featuring\ gaelic\ allowance\ benefit|featuring\ gaelic\ allowance\ benefits|featuring\ gaelic\ allowance\ benefit\ program|featuring\ gaelic\ allowance\ benefits\ program|gaelic\ allowance\ benefit\ \&\ rewards|gaelic\ allowance\ benefits\ \&\ rewards|gaelic\ allowance\ benefit\ \+\ rewards|gaelic\ allowance\ benefits\ \+\ rewards|gaelic\ allowance\ benefit\ \&\ savings|gaelic\ allowance\ benefits\ \&\ savings|gaelic\ allowance\ benefit\ \+\ savings|gaelic\ allowance\ benefits\ \+\ savings|gaelic\ allowance\ benefit\ \&\ discounts|gaelic\ allowance\ benefits\ \&\ discounts|gaelic\ allowance\ benefit\ \+\ discounts|gaelic\ allowance\ benefits\ \+\ discounts|‹gaelic\ allowance\ benefit›|‹gaelic\ allowance\ benefits›|„gaelic\ allowance\ benefit“|„gaelic\ allowance\ benefits“|〈gaelic\ allowance\ benefit〉|〈gaelic\ allowance\ benefits〉|​gaelic\ allowance\ benefit|​gaelic\ allowance\ benefits|gaelic\ allowance\ benefit​|gaelic\ allowance\ benefits​|⁠gaelic\ allowance\ benefit|⁠gaelic\ allowance\ benefits|gaelic\ allowance\ benefit⁠|gaelic\ allowance\ benefits⁠|﻿gaelic\ allowance\ benefit|﻿gaelic\ allowance\ benefits|gaelic\ allowance\ benefit﻿|gaelic\ allowance\ benefits﻿|great\ gaelic\ allowance\ benefit|great\ gaelic\ allowance\ benefits|great\ gaelic\ allowance\ benefit\ program|discounted\ gaelic\ allowance\ benefit|discounted\ gaelic\ allowance\ benefits|discounted\ gaelic\ allowance\ benefit\ program|employer\-paid\ gaelic\ allowance\ benefit|employer\-paid\ gaelic\ allowance\ benefits|employer\-paid\ gaelic\ allowance\ benefit\ program|company\-paid\ gaelic\ allowance\ benefit|company\-paid\ gaelic\ allowance\ benefits|company\-paid\ gaelic\ allowance\ benefit\ program|exclusive\ gaelic\ allowance\ benefit|exclusive\ gaelic\ allowance\ benefits|exclusive\ gaelic\ allowance\ benefit\ program|premium\ gaelic\ allowance\ benefit|premium\ gaelic\ allowance\ benefits|premium\ gaelic\ allowance\ benefit\ program|gaelic\ allowance\ benefit\ after\ probation|gaelic\ allowance\ benefits\ after\ probation|gaelic\ allowance\ benefit\ for\ part\-time\ employees|gaelic\ allowance\ benefits\ for\ part\-time\ employees|gaelic\ allowance\ benefit\ for\ full\-time\ employees|gaelic\ allowance\ benefits\ for\ full\-time\ employees|gaelic\ allowance\ benefit\?\?|gaelic\ allowance\ benefits\?\?|gaelic\ allowance\ benefits!\?|gaelic\ allowance\ benefit\ for\ customers|gaelic\ allowance\ benefits\ for\ customers|gaelic\ allowance\ benefit\ for\ clients|gaelic\ allowance\ benefits\ for\ clients|gaelic\ allowance\ benefits\ for\ members|gaelic\ allowance\ benefit\ for\ subscribers|gaelic\ allowance\ benefits\ for\ subscribers|gaelic\ allowance\ benefit\ for\ patrons|gaelic\ allowance\ benefits\ for\ patrons|gaelic\ allowance\ benefit\ for\ shoppers|gaelic\ allowance\ benefits\ for\ shoppers|gaelic\ allowance\ benefit\ for\ buyers|gaelic\ allowance\ benefits\ for\ buyers|gaelic\ allowance\ benefit\ for\ users|gaelic\ allowance\ benefits\ for\ users|gaelic\ allowance\ benefit\ studio|gaelic\ allowance\ benefits\ studio|gaelic\ allowance\ benefit\ gymnasium|gaelic\ allowance\ benefits\ gymnasium|gaelic\ allowance\ benefit\ courtyard|gaelic\ allowance\ benefits\ courtyard|gaelic\ allowance\ benefit\ garden|gaelic\ allowance\ benefits\ garden|gaelic\ allowance\ benefit\ rooftop|gaelic\ allowance\ benefits\ rooftop|gaelic\ allowance\ benefit\ clubhouse|gaelic\ allowance\ benefits\ clubhouse|gaelic\ allowance\ benefit\ lodge|gaelic\ allowance\ benefits\ lodge|gaelic\ allowance\ benefit\ resort|gaelic\ allowance\ benefits\ resort|gaelic\ allowance\ benefit\ \$5000|gaelic\ allowance\ benefits\ \$5000|gaelic\ allowance\ benefit\ worth\ \$5000|gaelic\ allowance\ benefits\ worth\ \$5000|gaelic\ allowance\ benefit\ up\ to\ \$5000|gaelic\ allowance\ benefits\ up\ to\ \$5000|gaelic\ allowance\ benefit\ \$925|gaelic\ allowance\ benefits\ \$925|gaelic\ allowance\ benefit\ \$975|gaelic\ allowance\ benefits\ \$975|gaelic\ allowance\ benefit\ per\ annum|gaelic\ allowance\ benefits\ per\ annum|gaelic\ allowance\ benefit\ each\ trimester|gaelic\ allowance\ benefits\ each\ trimester|gaelic\ allowance\ benefit\ per\ trimester|gaelic\ allowance\ benefits\ per\ trimester|gaelic\ allowance\ benefit\ every\ academic\ year|gaelic\ allowance\ benefits\ every\ academic\ year|gaelic\ allowance\ benefit\ each\ academic\ year|gaelic\ allowance\ benefits\ each\ academic\ year|claim\ gaelic\ allowance\ benefit|claim\ gaelic\ allowance\ benefits|redeem\ gaelic\ allowance\ benefit|redeem\ gaelic\ allowance\ benefits|unlock\ gaelic\ allowance\ benefit|unlock\ gaelic\ allowance\ benefits|access\ gaelic\ allowance\ benefit|access\ gaelic\ allowance\ benefits|explore\ gaelic\ allowance\ benefit|explore\ gaelic\ allowance\ benefits|discover\ gaelic\ allowance\ benefit|discover\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ \&\ bonuses|gaelic\ allowance\ benefits\ \&\ bonuses|gaelic\ allowance\ benefit\ \+\ bonuses|gaelic\ allowance\ benefits\ \+\ bonuses|gaelic\ allowance\ benefit\ \&\ offers|gaelic\ allowance\ benefits\ \&\ offers|gaelic\ allowance\ benefit\ \+\ offers|gaelic\ allowance\ benefits\ \+\ offers|gaelic\ allowance\ benefit\ \&\ deals|gaelic\ allowance\ benefits\ \&\ deals|gaelic\ allowance\ benefit\ \+\ deals|gaelic\ allowance\ benefits\ \+\ deals|《gaelic\ allowance\ benefit》|《gaelic\ allowance\ benefits》|「gaelic\ allowance\ benefit」|「gaelic\ allowance\ benefits」|【gaelic\ allowance\ benefit】|【gaelic\ allowance\ benefits】|gaelic\ allowance\ benefit%|gaelic\ allowance\ benefits%|amazing\ gaelic\ allowance\ benefit|amazing\ gaelic\ allowance\ benefits|amazing\ gaelic\ allowance\ benefit\ program|wonderful\ gaelic\ allowance\ benefit|wonderful\ gaelic\ allowance\ benefits|wonderful\ gaelic\ allowance\ benefit\ program|outstanding\ gaelic\ allowance\ benefit|outstanding\ gaelic\ allowance\ benefits|outstanding\ gaelic\ allowance\ benefit\ program|exceptional\ gaelic\ allowance\ benefit|exceptional\ gaelic\ allowance\ benefits|exceptional\ gaelic\ allowance\ benefit\ program|special\ gaelic\ allowance\ benefit|special\ gaelic\ allowance\ benefits|special\ gaelic\ allowance\ benefit\ program|unique\ gaelic\ allowance\ benefit|unique\ gaelic\ allowance\ benefits|unique\ gaelic\ allowance\ benefit\ program|\$200\ gaelic\ allowance\ benefit|\$200\ gaelic\ allowance\ benefits|\$500\ gaelic\ allowance\ benefit|\$500\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ up\ to\ \$500|gaelic\ allowance\ benefits\ up\ to\ \$500|gaelic\ allowance\ benefit\ on\ fridays|gaelic\ allowance\ benefits\ on\ fridays|gaelic\ allowance\ benefit\ on\ weekends|gaelic\ allowance\ benefits\ on\ weekends|gaelic\ allowance\ benefit\ every\ friday|gaelic\ allowance\ benefit\ each\ friday|gaelic\ allowance\ benefit\ for\ athletes|gaelic\ allowance\ benefits\ for\ athletes|gaelic\ allowance\ benefit\ for\ players|gaelic\ allowance\ benefits\ for\ players|gaelic\ allowance\ benefit\ for\ coaches|gaelic\ allowance\ benefits\ for\ coaches|gaelic\ allowance\ benefit\ for\ referees|gaelic\ allowance\ benefits\ for\ referees|gaelic\ allowance\ benefit\ for\ spectators|gaelic\ allowance\ benefits\ for\ spectators|gaelic\ allowance\ benefit\ for\ fans|gaelic\ allowance\ benefits\ for\ fans|gaelic\ allowance\ benefit\ for\ supporters|gaelic\ allowance\ benefits\ for\ supporters|gaelic\ allowance\ benefit\ field|gaelic\ allowance\ benefits\ field|gaelic\ allowance\ benefit\ court|gaelic\ allowance\ benefits\ court|gaelic\ allowance\ benefit\ pitch|gaelic\ allowance\ benefits\ pitch|gaelic\ allowance\ benefit\ rink|gaelic\ allowance\ benefits\ rink|gaelic\ allowance\ benefit\ pool|gaelic\ allowance\ benefits\ pool|gaelic\ allowance\ benefit\ track|gaelic\ allowance\ benefits\ track|gaelic\ allowance\ benefit\ trail|gaelic\ allowance\ benefits\ trail|gaelic\ allowance\ benefit\ beach|gaelic\ allowance\ benefits\ beach|gaelic\ allowance\ benefit\ \$5500|gaelic\ allowance\ benefits\ \$5500|gaelic\ allowance\ benefit\ worth\ \$5500|gaelic\ allowance\ benefits\ worth\ \$5500|gaelic\ allowance\ benefit\ up\ to\ \$5500|gaelic\ allowance\ benefits\ up\ to\ \$5500|gaelic\ allowance\ benefit\ \$1025|gaelic\ allowance\ benefits\ \$1025|gaelic\ allowance\ benefit\ \$1075|gaelic\ allowance\ benefits\ \$1075|gaelic\ allowance\ benefit\ each\ season|gaelic\ allowance\ benefits\ each\ season|gaelic\ allowance\ benefit\ per\ season|gaelic\ allowance\ benefits\ per\ season|gaelic\ allowance\ benefit\ every\ term|gaelic\ allowance\ benefits\ every\ term|gaelic\ allowance\ benefit\ each\ term|gaelic\ allowance\ benefits\ each\ term|gaelic\ allowance\ benefit\ per\ term|gaelic\ allowance\ benefits\ per\ term|join\ gaelic\ allowance\ benefit|join\ gaelic\ allowance\ benefits|try\ gaelic\ allowance\ benefit|try\ gaelic\ allowance\ benefits|book\ gaelic\ allowance\ benefit|book\ gaelic\ allowance\ benefits|reserve\ gaelic\ allowance\ benefit|reserve\ gaelic\ allowance\ benefits|schedule\ gaelic\ allowance\ benefit|schedule\ gaelic\ allowance\ benefits|attend\ gaelic\ allowance\ benefit|attend\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ \&\ prizes|gaelic\ allowance\ benefits\ \&\ prizes|gaelic\ allowance\ benefit\ \+\ prizes|gaelic\ allowance\ benefits\ \+\ prizes|gaelic\ allowance\ benefit\ \&\ gifts|gaelic\ allowance\ benefits\ \&\ gifts|gaelic\ allowance\ benefit\ \+\ gifts|gaelic\ allowance\ benefits\ \+\ gifts|gaelic\ allowance\ benefit\ \&\ treats|gaelic\ allowance\ benefits\ \&\ treats|gaelic\ allowance\ benefit\ \+\ treats|gaelic\ allowance\ benefits\ \+\ treats|〔gaelic\ allowance\ benefit〕|〔gaelic\ allowance\ benefits〕|『gaelic\ allowance\ benefit』|『gaelic\ allowance\ benefits』|gaelic\ allowance\ benefit_|gaelic\ allowance\ benefits_|gaelic\ allowance\ benefit>|gaelic\ allowance\ benefits>|our\ weekly\ gaelic\ allowance\ benefit|our\ weekly\ gaelic\ allowance\ benefits|our\ monthly\ gaelic\ allowance\ benefit|our\ monthly\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefits\ of\ \$75|weekly\ gaelic\ allowance\ benefits\ package|gaelic\ allowance\ benefit\ for\ casual\ staff|gaelic\ allowance\ benefits\ for\ casual\ staff|gaelic\ allowance\ benefit\ for\ agency\ staff|gaelic\ allowance\ benefits\ for\ agency\ staff|gaelic\ allowance\ benefit\ for\ associates|gaelic\ allowance\ benefits\ for\ associates|gaelic\ allowance\ benefit\ for\ consultants|gaelic\ allowance\ benefits\ for\ consultants|gaelic\ allowance\ benefit\ for\ bar\ staff|gaelic\ allowance\ benefits\ for\ bar\ staff|gaelic\ allowance\ benefit\ for\ leadership|gaelic\ allowance\ benefits\ for\ leadership|gaelic\ allowance\ benefit\ for\ supervisors|gaelic\ allowance\ benefits\ for\ supervisors|gaelic\ allowance\ benefit\ of\ 200\ dollars|gaelic\ allowance\ benefits\ of\ 200\ dollars|gaelic\ allowance\ benefit\ for\ employees\ only|gaelic\ allowance\ benefits\ for\ employees\ only|gaelic\ allowance\ benefit\ up\ to\ \$50|gaelic\ allowance\ benefits\ up\ to\ \$50|gaelic\ allowance\ benefit\ \$50|gaelic\ allowance\ benefits\ \$50|gaelic\ allowance\ benefit\ \-\ free|gaelic\ allowance\ benefits\ \-\ free|gaelic\ allowance\ benefit\ starting\ now|gaelic\ allowance\ benefits\ starting\ now|unlimited\ gaelic\ allowance\ benefit|unlimited\ gaelic\ allowance\ benefits|unlimited\ gaelic\ allowance\ benefit\ program|full\ gaelic\ allowance\ benefit|full\ gaelic\ allowance\ benefits|full\ gaelic\ allowance\ benefit\ program|comprehensive\ gaelic\ allowance\ benefit|comprehensive\ gaelic\ allowance\ benefits|comprehensive\ gaelic\ allowance\ benefit\ program|onsite\ gaelic\ allowance\ benefit|onsite\ gaelic\ allowance\ benefits|onsite\ gaelic\ allowance\ benefit\ program|on\-site\ gaelic\ allowance\ benefit|on\-site\ gaelic\ allowance\ benefits|on\-site\ gaelic\ allowance\ benefit\ program|gaelic\ allowance\ benefit\ programme|gaelic\ allowance\ benefits\ programme|gaelic\ allowance\ benefit\ programmes|gaelic\ allowance\ benefit\ \(annual\)|gaelic\ allowance\ benefits\ \(annual\)|gaelic\ allowance\ benefit\ covered|gaelic\ allowance\ benefits\ covered|gaelic\ allowance\ benefit\ upon\ joining|gaelic\ allowance\ benefits\ upon\ joining|gaelic\ allowance\ benefit\ on\ joining|gaelic\ allowance\ benefit\ when\ you\ join|gaelic\ allowance\ benefit\ program:|gaelic\ allowance\ benefit\ program\?|gaelic\ allowance\ benefits\ program:|\*\*gaelic\ allowance\ benefit\ program\*\*|\*gaelic\ allowance\ benefit\ program\*|gaelic\ allowance\ benefit\ deals|gaelic\ allowance\ benefit\ offers|gaelic\ allowance\ benefits\ deals|gaelic\ allowance\ benefits\ offers|gaelic\ allowance\ benefit\ included\?|gaelic\ allowance\ benefits\ included\?|gaelic\ allowance\ benefit\ guaranteed|gaelic\ allowance\ benefits\ guaranteed|gaelic\ allowance\ benefit\ on\ us|gaelic\ allowance\ benefits\ on\ us|gaelic\ allowance\ benefit\ too|gaelic\ allowance\ benefits\ too|gaelic\ allowance\ benefit\ in\ pay|gaelic\ allowance\ benefits\ in\ pay|gaelic\ allowance\ benefit\ \(level\ 2\)|gaelic\ allowance\ benefits\ \(level\ 2\)|gaelic\ allowance\ benefit\ level\ 2|gaelic\ allowance\ benefits\ level\ 2|gaelic\ allowance\ benefit\ \(level\ 3\)|gaelic\ allowance\ benefit\ level\ 3|gaelic\ allowance\ benefit\ \(optional\)|gaelic\ allowance\ benefits\ \(optional\)|gaelic\ allowance\ benefit\ \(voluntary\)|gaelic\ allowance\ benefits\ \(voluntary\)|gaelic\ allowance\ benefit\ \(elective\)|gaelic\ allowance\ benefits\ \(elective\)|gaelic\ allowance\ benefit\ \(extra\)|gaelic\ allowance\ benefits\ \(extra\)|gaelic\ allowance\ benefit\ \(bonus\)|gaelic\ allowance\ benefits\ \(bonus\)|gaelic\ allowance\ benefit\ \(additional\)|gaelic\ allowance\ benefits\ \(additional\)|gaelic\ allowance\ benefit\ \(available\)|gaelic\ allowance\ benefits\ \(available\)|gaelic\ allowance\ benefit\ \(offered\)|gaelic\ allowance\ benefits\ \(offered\)|gaelic\ allowance\ benefit\ \(provided\)|gaelic\ allowance\ benefits\ \(provided\)|gaelic\ allowance\ benefit\ \(complimentary\)|gaelic\ allowance\ benefits\ \(complimentary\)|gaelic\ allowance\ benefit\ \(free\ of\ charge\)|gaelic\ allowance\ benefits\ \(free\ of\ charge\)|gaelic\ allowance\ benefit\ \(at\ no\ cost\)|gaelic\ allowance\ benefits\ \(at\ no\ cost\)|gaelic\ allowance\ benefit\ \(where\ applicable\)|gaelic\ allowance\ benefits\ \(where\ applicable\)|gaelic\ allowance\ benefit\ \(subject\ to\ availability\)|gaelic\ allowance\ benefits\ \(subject\ to\ availability\)|gaelic\ allowance\ benefit\ \(terms\ apply\)|gaelic\ allowance\ benefits\ \(terms\ apply\)|gaelic\ allowance\ benefit\ optional|gaelic\ allowance\ benefits\ optional|optional\ gaelic\ allowance\ benefit|optional\ gaelic\ allowance\ benefits|gaelic\ allowance\ optional\ benefit|gaelic\ allowance\ optional\ benefits|gaelic\ allowance\ benefit\ as\ an\ extra|gaelic\ allowance\ benefits\ as\ an\ extra|gaelic\ allowance\ benefit\ as\ a\ bonus|gaelic\ allowance\ benefits\ as\ a\ bonus|gaelic\ allowance\ benefit\ where\ applicable|gaelic\ allowance\ benefits\ where\ applicable|gaelic\ allowance\ benefit\ subject\ to\ availability|gaelic\ allowance\ benefits\ subject\ to\ availability|gaelic\ allowance\ benefit\ terms\ apply|gaelic\ allowance\ benefits\ terms\ apply|gaelic\ allowance\ benefit\ at\ no\ extra\ cost|gaelic\ allowance\ benefits\ at\ no\ extra\ cost|gaelic\ allowance\ benefit\ free\ of\ charge|gaelic\ allowance\ benefits\ free\ of\ charge|gaelic\ allowance\ benefit\ at\ no\ charge|gaelic\ allowance\ benefits\ at\ no\ charge|gaelic\ allowance\ benefit\ as\ part\ of\ compensation|gaelic\ allowance\ benefits\ as\ part\ of\ compensation|gaelic\ allowance\ benefit\ available\ now|gaelic\ allowance\ benefits\ available\ now|gaelic\ allowance\ benefit\ to\ employees|gaelic\ allowance\ benefits\ to\ employees|gaelic\ allowance\ benefit\ offering|gaelic\ allowance\ benefits\ offering|gaelic\ allowance\ benefit\ as\ well|gaelic\ allowance\ benefits\ as\ well|gaelic\ allowance\ benefit\ daily|gaelic\ allowance\ benefits\ daily|gaelic\ allowance\ benefit\ at\ work|gaelic\ allowance\ benefits\ at\ work|gaelic\ allowance\ benefit\ on\ site|gaelic\ allowance\ benefits\ on\ site|gaelic\ allowance\ benefit\ program\ at\ work|gaelic\ allowance\ benefit\ program\ on\ site|gaelic\ allowance\ benefit—included|gaelic\ allowance\ benefits—included|gaelic\ allowance\ benefit\ \&\ program|gaelic\ allowance\ benefits\ \&\ program|gaelic\ allowance\ benefit\ \(no\ cost\)|gaelic\ allowance\ benefits\ \(no\ cost\)|gaelic\ allowance\ benefit\ for\ the\ season|gaelic\ allowance\ benefits\ for\ the\ season|gaelic\ allowance\ benefit\ annual|gaelic\ allowance\ benefits\ annual|eligible\ for\ gaelic\ allowance\ benefit|eligible\ for\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ eligible|gaelic\ allowance\ benefits\ eligible|free\ gaelic\ allowance\ benefit\ \(optional\)|free\ gaelic\ allowance\ benefits\ \(optional\)|gaelic\ allowance\ benefit\ \(perk\)|gaelic\ allowance\ benefits\ \(perk\)|gaelic\ allowance\ benefit\ \(yearly\)|gaelic\ allowance\ benefits\ \(yearly\)|gaelic\ allowance\ benefit\ \(seasonal\)|gaelic\ allowance\ benefits\ \(seasonal\)|gaelic\ allowance\ benefit\ \(unlimited\)|gaelic\ allowance\ benefits\ \(unlimited\)|gaelic\ allowance\ benefit\ \(for\ all\)|gaelic\ allowance\ benefits\ \(for\ all\)|gaelic\ allowance\ benefit\ \(season\)|gaelic\ allowance\ benefits\ \(season\)|gaelic\ allowance\ benefit\ for\ cousin|gaelic\ allowance\ benefits\ for\ cousin|gaelic\ allowance\ benefit\ for\ son|gaelic\ allowance\ benefits\ for\ son|gaelic\ allowance\ benefit\ for\ daughter|gaelic\ allowance\ benefits\ for\ daughter|gaelic\ allowance\ benefit\ for\ brother|gaelic\ allowance\ benefits\ for\ brother|gaelic\ allowance\ benefit\ for\ sister|gaelic\ allowance\ benefits\ for\ sister|gaelic\ allowance\ benefit\ for\ husband|gaelic\ allowance\ benefits\ for\ husband|gaelic\ allowance\ benefit\ for\ wife|gaelic\ allowance\ benefits\ for\ wife|gaelic\ allowance\ benefit\ for\ niece|gaelic\ allowance\ benefits\ for\ niece|gaelic\ allowance\ benefit\ for\ nephew|gaelic\ allowance\ benefits\ for\ nephew|gaelic\ allowance\ benefit\ for\ uncle|gaelic\ allowance\ benefits\ for\ uncle|gaelic\ allowance\ benefit\ for\ aunt|gaelic\ allowance\ benefits\ for\ aunt|gaelic\ allowance\ benefit\ for\ grandchild|gaelic\ allowance\ benefits\ for\ grandchild|gaelic\ allowance\ benefit\ for\ sibling|gaelic\ allowance\ benefits\ for\ sibling|gaelic\ allowance\ benefit\ for\ parent|gaelic\ allowance\ benefits\ for\ parent|gaelic\ allowance\ benefit\ for\ mother|gaelic\ allowance\ benefits\ for\ mother|gaelic\ allowance\ benefit\ for\ father|gaelic\ allowance\ benefits\ for\ father|gaelic\ allowance\ benefit\ for\ child|gaelic\ allowance\ benefits\ for\ child|gaelic\ allowance\ benefit\ for\ spouse|gaelic\ allowance\ benefits\ for\ spouse|gaelic\ allowance\ benefit\ for\ partner|gaelic\ allowance\ benefits\ for\ partner|gaelic\ allowance\ benefit\ for\ dependent|gaelic\ allowance\ benefits\ for\ dependent|gaelic\ allowance\ benefit\ for\ retiree|gaelic\ allowance\ benefits\ for\ retiree|gaelic\ allowance\ benefit\ for\ veteran|gaelic\ allowance\ benefits\ for\ veteran|gaelic\ allowance\ benefit\ for\ senior|gaelic\ allowance\ benefits\ for\ senior|gaelic\ allowance\ benefit\ for\ grandparent|gaelic\ allowance\ benefits\ for\ grandparent|gaelic\ allowance\ benefit\ for\ toddler|gaelic\ allowance\ benefits\ for\ toddler|gaelic\ allowance\ benefit\ for\ infant|gaelic\ allowance\ benefits\ for\ infant|gaelic\ allowance\ benefit\ for\ baby|gaelic\ allowance\ benefits\ for\ baby|gaelic\ allowance\ benefit\ for\ teen|gaelic\ allowance\ benefits\ for\ teen|gaelic\ allowance\ benefit\ for\ teenager|gaelic\ allowance\ benefits\ for\ teenager|gaelic\ allowance\ benefit\ for\ adult|gaelic\ allowance\ benefits\ for\ adult|gaelic\ allowance\ benefit\ for\ woman|gaelic\ allowance\ benefits\ for\ woman|gaelic\ allowance\ benefit\ for\ man|gaelic\ allowance\ benefits\ for\ man|gaelic\ allowance\ benefit\ for\ girl|gaelic\ allowance\ benefits\ for\ girl|gaelic\ allowance\ benefit\ for\ boy|gaelic\ allowance\ benefits\ for\ boy|gaelic\ allowance\ benefit\ for\ your\ family|gaelic\ allowance\ benefits\ for\ your\ family|gaelic\ allowance\ benefit\ for\ family|gaelic\ allowance\ benefits\ for\ family|gaelic\ allowance\ benefit\ for\ your\ friends|gaelic\ allowance\ benefits\ for\ your\ friends|gaelic\ allowance\ benefit\ program\ included|gaelic\ allowance\ benefits\ program\ included|gaelic\ allowance\ benefit\ package\ included|gaelic\ allowance\ benefits\ package\ included|gaelic\ allowance\ benefit\ plan\ included|gaelic\ allowance\ benefits\ plan\ included|gaelic\ allowance\ benefit\ for\ coworkers|gaelic\ allowance\ benefits\ for\ coworkers|gaelic\ allowance\ benefit\ for\ co\-workers|gaelic\ allowance\ benefits\ for\ co\-workers|gaelic\ allowance\ benefit\ for\ coworker|gaelic\ allowance\ benefits\ for\ coworker|gaelic\ allowance\ benefit\ tomorrow|gaelic\ allowance\ benefits\ tomorrow|gaelic\ allowance\ benefit\ forever|gaelic\ allowance\ benefits\ forever|gaelic\ allowance\ benefit\ plus|gaelic\ allowance\ benefits\ plus|gaelic\ allowance\ benefit\ tonight|gaelic\ allowance\ benefits\ tonight|gaelic\ allowance\ benefit\ always|gaelic\ allowance\ benefits\ always|gaelic\ allowance\ benefit\ gym|gaelic\ allowance\ benefits\ gym|gaelic\ allowance\ benefit\ \(gym\)|gaelic\ allowance\ benefits\ \(gym\)|gaelic\ allowance\ benefit\ for\ friend|gaelic\ allowance\ benefits\ for\ friend|gaelic\ allowance\ benefit\ for\ friends|gaelic\ allowance\ benefits\ for\ friends|gaelic\ allowance\ benefit\ for\ grandma|gaelic\ allowance\ benefits\ for\ grandma|gaelic\ allowance\ benefit\ for\ grandpa|gaelic\ allowance\ benefits\ for\ grandpa|gaelic\ allowance\ benefit\ for\ roommate|gaelic\ allowance\ benefits\ for\ roommate|gaelic\ allowance\ benefit\ for\ boyfriend|gaelic\ allowance\ benefits\ for\ boyfriend|gaelic\ allowance\ benefit\ for\ girlfriend|gaelic\ allowance\ benefits\ for\ girlfriend|gaelic\ allowance\ benefit\ of\ \$650|gaelic\ allowance\ benefits\ of\ \$650|gaelic\ allowance\ benefit\ worth\ \$650|gaelic\ allowance\ benefits\ worth\ \$650|gaelic\ allowance\ benefit\ up\ to\ \$650|gaelic\ allowance\ benefits\ up\ to\ \$650|gaelic\ allowance\ benefit\ \$650|gaelic\ allowance\ benefits\ \$650|gaelic\ allowance\ benefit\ of\ \$750|gaelic\ allowance\ benefits\ of\ \$750|gaelic\ allowance\ benefit\ worth\ \$750|gaelic\ allowance\ benefits\ worth\ \$750|gaelic\ allowance\ benefit\ up\ to\ \$750|gaelic\ allowance\ benefits\ up\ to\ \$750|gaelic\ allowance\ benefit\ \$750|gaelic\ allowance\ benefits\ \$750|gaelic\ allowance\ benefit\ of\ \$850|gaelic\ allowance\ benefits\ of\ \$850|gaelic\ allowance\ benefit\ worth\ \$850|gaelic\ allowance\ benefits\ worth\ \$850|gaelic\ allowance\ benefit\ up\ to\ \$850|gaelic\ allowance\ benefits\ up\ to\ \$850|gaelic\ allowance\ benefit\ \$850|gaelic\ allowance\ benefits\ \$850|gaelic\ allowance\ benefit\ \(pool\)|gaelic\ allowance\ benefits\ \(pool\)|gaelic\ allowance\ benefit\ \(court\)|gaelic\ allowance\ benefits\ \(court\)|gaelic\ allowance\ benefit\ \(field\)|gaelic\ allowance\ benefits\ \(field\)|gaelic\ allowance\ benefit\ \(track\)|gaelic\ allowance\ benefits\ \(track\)|gaelic\ allowance\ benefit\ \(rink\)|gaelic\ allowance\ benefits\ \(rink\)|gaelic\ allowance\ benefit\ \(studio\)|gaelic\ allowance\ benefits\ \(studio\)|gaelic\ allowance\ benefit"|gaelic\ allowance\ benefits"|gaelic\ allowance\ benefit'|gaelic\ allowance\ benefits'|gaelic\ allowance\ benefit\]|gaelic\ allowance\ benefits\]|gaelic\ allowance\ benefit\}|gaelic\ allowance\ benefits\}|gaelic\ allowance\ benefit”|gaelic\ allowance\ benefits”|gaelic\ allowance\ benefit’|gaelic\ allowance\ benefits’|gaelic\ allowance\ benefit»|gaelic\ allowance\ benefits»|employer\ gaelic\ allowance\ benefit|employer\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ paid|gaelic\ allowance\ benefits\ paid|gaelic\ allowance\ benefit\ quarterly|gaelic\ allowance\ benefits\ quarterly|gaelic\ allowance\ benefit\ 2x\ a\ month|gaelic\ allowance\ benefits\ 2x\ a\ month|gaelic\ allowance\ benefit\ 2x\ per\ month|gaelic\ allowance\ benefits\ 2x\ per\ month|gaelic\ allowance\ benefit\ 2x\ monthly|gaelic\ allowance\ benefits\ 2x\ monthly|\-\ gaelic\ allowance\ benefit|\-\ gaelic\ allowance\ benefits|•\ gaelic\ allowance\ benefit|•\ gaelic\ allowance\ benefits|·\ gaelic\ allowance\ benefit|·\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ —|gaelic\ allowance\ benefits\ —|gaelic\ allowance\ benefit\ •|gaelic\ allowance\ benefits\ •|gaelic\ allowance\ benefit\ \(sauna\)|gaelic\ allowance\ benefits\ \(sauna\)|gaelic\ allowance\ benefit\ \(spa\)|gaelic\ allowance\ benefits\ \(spa\)|gaelic\ allowance\ benefit\ sauna|gaelic\ allowance\ benefits\ sauna|gaelic\ allowance\ benefit\ spa|gaelic\ allowance\ benefits\ spa|gaelic\ allowance\ benefit\ for\ pets|gaelic\ allowance\ benefits\ for\ pets|gaelic\ allowance\ benefit\ for\ pet|gaelic\ allowance\ benefits\ for\ pet|gaelic\ allowance\ benefit\ plus\ perks|gaelic\ allowance\ benefits\ plus\ perks|gaelic\ allowance\ benefit\ plus\ benefits|gaelic\ allowance\ benefits\ plus\ benefits|gaelic\ allowance\ benefit\ plus\ extras|gaelic\ allowance\ benefits\ plus\ extras|gaelic\ allowance\ benefit\ plus\ rewards|gaelic\ allowance\ benefits\ plus\ rewards|gaelic\ allowance\ benefit\ plus\ bonuses|gaelic\ allowance\ benefits\ plus\ bonuses|gaelic\ allowance\ benefit\ of\ \$450|gaelic\ allowance\ benefits\ of\ \$450|gaelic\ allowance\ benefit\ worth\ \$450|gaelic\ allowance\ benefits\ worth\ \$450|gaelic\ allowance\ benefit\ up\ to\ \$450|gaelic\ allowance\ benefits\ up\ to\ \$450|gaelic\ allowance\ benefit\ \$450|gaelic\ allowance\ benefits\ \$450|gaelic\ allowance\ benefit\ of\ \$550|gaelic\ allowance\ benefits\ of\ \$550|gaelic\ allowance\ benefit\ worth\ \$550|gaelic\ allowance\ benefits\ worth\ \$550|gaelic\ allowance\ benefit\ up\ to\ \$550|gaelic\ allowance\ benefits\ up\ to\ \$550|gaelic\ allowance\ benefit\ \$550|gaelic\ allowance\ benefits\ \$550|gaelic\ allowance\ benefit\ of\ \$350|gaelic\ allowance\ benefits\ of\ \$350|gaelic\ allowance\ benefit\ worth\ \$350|gaelic\ allowance\ benefits\ worth\ \$350|gaelic\ allowance\ benefit\ up\ to\ \$350|gaelic\ allowance\ benefits\ up\ to\ \$350|gaelic\ allowance\ benefit\ \$350|gaelic\ allowance\ benefits\ \$350|\$350\ gaelic\ allowance\ benefit|\$350\ gaelic\ allowance\ benefits|up\ to\ \$350\ gaelic\ allowance\ benefit|up\ to\ \$350\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ of\ \$1050|gaelic\ allowance\ benefits\ of\ \$1050|gaelic\ allowance\ benefit\ worth\ \$1050|gaelic\ allowance\ benefits\ worth\ \$1050|gaelic\ allowance\ benefit\ up\ to\ \$1050|gaelic\ allowance\ benefits\ up\ to\ \$1050|gaelic\ allowance\ benefit\ \$1050|gaelic\ allowance\ benefits\ \$1050|\$1050\ gaelic\ allowance\ benefit|\$1050\ gaelic\ allowance\ benefits|up\ to\ \$1050\ gaelic\ allowance\ benefit|up\ to\ \$1050\ gaelic\ allowance\ benefits|gaelic\ allowance\ benefit\ for\ dogs|gaelic\ allowance\ benefits\ for\ dogs|gaelic\ allowance\ benefit\ for\ cats|gaelic\ allowance\ benefits\ for\ cats|gaelic\ allowance\ benefit\ for\ pet\ owners|gaelic\ allowance\ benefits\ for\ pet\ owners|gaelic\ allowance\ benefit\ \(dogs\)|gaelic\ allowance\ benefits\ \(dogs\)|gaelic\ allowance\ benefit\ \(cats\)|gaelic\ allowance\ benefits\ \(cats\)|gaelic\ allowance\ benefit\ 3x\ a\ month|gaelic\ allowance\ benefits\ 3x\ a\ month|gaelic\ allowance\ benefit\ 3x\ per\ month|gaelic\ allowance\ benefits\ 3x\ per\ month|gaelic\ allowance\ benefit\ 3x\ monthly|gaelic\ allowance\ benefits\ 3x\ monthly|gaelic\ allowance\ benefit\ twice\ per\ month|gaelic\ allowance\ benefits\ twice\ per\ month|gaelic\ allowance\ benefit\ once\ per\ month|gaelic\ allowance\ benefits\ once\ per\ month|gaelic\ allowance\ benefit\ for\ teams|gaelic\ allowance\ benefits\ for\ teams|gaelic\ allowance\ benefit\ for\ the\ teams|gaelic\ allowance\ benefits\ for\ the\ teams|gaelic\ allowance\ benefit\ payment|gaelic\ allowance\ benefits\ payment|gaelic\ allowance\ benefit\ payments|gaelic\ allowance\ benefits\ payments|gaelic\ allowance\ benefit\ contribution|gaelic\ allowance\ benefits\ contribution|gaelic\ allowance\ benefit\ contributions|gaelic\ allowance\ benefits\ contributions|gaelic\ allowance\ benefit\ program\ \$400|gaelic\ allowance\ benefits\ program\ \$400|gaelic\ allowance\ benefit\ package\ \$400|gaelic\ allowance\ benefits\ package\ \$400|gaelic\ allowance\ benefit\ plan\ \$400|gaelic\ allowance\ benefits\ plan\ \$400|gaelic\ allowance\ benefit\ program\ worth\ \$400|gaelic\ allowance\ benefits\ program\ worth\ \$400|gaelic\ allowance\ benefit\ package\ worth\ \$400|gaelic\ allowance\ benefits\ package\ worth\ \$400|free\ gaelic\ allowance\ benefit\ \$400|free\ gaelic\ allowance\ benefits\ \$400|gaelic\ allowance\ benefit\ for\ staff\?|gaelic\ allowance\ benefits\ for\ staff\?|gaelic\ allowance\ benefit\ for\ employees\?|gaelic\ allowance\ benefits\ for\ employees\?|gaelic\ allowance\ benefit\ for\ staff:|gaelic\ allowance\ benefits\ for\ staff:|gaelic\ allowance\ benefit\ for\ employees:|gaelic\ allowance\ benefits\ for\ employees:|gaelic\ allowance\ benefit\ for\ team\?|gaelic\ allowance\ benefits\ for\ team\?|gaelic\ allowance\ benefit\ for\ teams\?|gaelic\ allowance\ benefits\ for\ teams\?|gaelic\ allowance\ benefits\ for\ directors|gaelic\ allowance\ benefits\ on\ joining|the\ gaelic\ allowance\ benefits\ for\ employees|gaelic\ allowance\ benefits\ package\ provided|gaelic\ allowance\ benefits\ for\ gig\ workers|gaelic\ allowance\ benefits\ worth\ \$200|gaelic\ allowance\ benefits\ program\ on\ site|gaelic\ allowance\ benefit\ \$250|gaelic\ allowance\ benefit\ for\ ferrets|gaelic\ allowance\ benefits\ for\ ferrets|gaelic\ allowance\ benefit\ administration|gaelic\ allowance\ benefits\ administration|gaelic\ allowance\ benefit\ provided\ monthly|gaelic\ allowance\ benefits\ provided\ monthly|gaelic\ allowance\ benefits\ for\ nurses|gaelic\ allowance\ benefits\ for\ drivers|gaelic\ allowance\ benefit\ for\ all\ nurses|gaelic\ allowance\ benefits\ for\ all\ nurses|gaelic\ allowance\ benefit\ of\ \$12345|gaelic\ allowance\ benefits\ of\ \$12345|gaelic\ allowance\ benefit\ worth\ \$12345|gaelic\ allowance\ benefits\ worth\ \$12345|gaelic\ allowance\ benefit\ up\ to\ \$12345|gaelic\ allowance\ benefits\ up\ to\ \$12345|gaelic\ allowance\ benefit\ \$12345|gaelic\ allowance\ benefits\ \$12345|\$12345\ gaelic\ allowance\ benefit|\$12345\ gaelic\ allowance\ benefits|up\ to\ \$12345\ gaelic\ allowance\ benefit|up\ to\ \$12345\ gaelic\ allowance\ benefits|a\ gaelic\-allowance\-benefits|a\ gaelic\-allowance\-benefit\ program|a\ gaelic\-allowance\-benefits\ program|a\ gaelic\-allowance\-benefit\ plan|a\ gaelic\-allowance\-benefits\ plan|a\ gaelic\-allowance\-benefit\ package|a\ gaelic\-allowance\-benefits\ package|the\ gaelic\-allowance\-benefit\ program|the\ gaelic\-allowance\-benefits\ program|the\ gaelic\-allowance\-benefit\ plan|the\ gaelic\-allowance\-benefits\ plan|the\ gaelic\-allowance\-benefit\ package|the\ gaelic\-allowance\-benefits\ package|complimentary\ gaelic\ allowance\ benefit\ for\ volunteers|complimentary\ gaelic\ allowance\ benefits\ for\ volunteers|complimentary\ gaelic\ allowance\ benefit\ for\ dependents|complimentary\ gaelic\ allowance\ benefits\ for\ dependents|complimentary\ gaelic\ allowance\ benefit\ for\ staff|complimentary\ gaelic\ allowance\ benefits\ for\ staff|complimentary\ gaelic\ allowance\ benefit\ for\ employees|complimentary\ gaelic\ allowance\ benefits\ for\ employees|complimentary\ gaelic\-allowance\-benefit|complimentary\ gaelic\-allowance\-benefits|yearly\ gaelic\ allowance\ benefit\ for\ volunteers|yearly\ gaelic\ allowance\ benefits\ for\ volunteers|yearly\ gaelic\ allowance\ benefit\ for\ dependents|yearly\ gaelic\ allowance\ benefits\ for\ dependents|yearly\ gaelic\ allowance\ benefit\ for\ staff|yearly\ gaelic\ allowance\ benefits\ for\ staff|yearly\ gaelic\ allowance\ benefit\ for\ employees|yearly\ gaelic\ allowance\ benefits\ for\ employees|yearly\ gaelic\-allowance\-benefit|yearly\ gaelic\-allowance\-benefits|gaelic\ allowance\ benefit\ for\ all\ volunteers|gaelic\ allowance\ benefits\ for\ all\ volunteers|gaelic\ allowance\ benefit\ for\ all\ dependents|gaelic\ allowance\ benefits\ for\ all\ dependents|gaelic\ allowance\ benefit\ program\ for\ volunteers|gaelic\ allowance\ benefits\ program\ for\ volunteers|gaelic\ allowance\ benefit\ program\ for\ dependents|gaelic\ allowance\ benefits\ program\ for\ dependents|gaelic\ allowance\ benefit\ plan\ for\ volunteers|gaelic\ allowance\ benefits\ plan\ for\ volunteers|gaelic\ allowance\ benefit\ plan\ for\ dependents|gaelic\ allowance\ benefits\ plan\ for\ dependents|the\ gaelic\ allowance\-benefit|free\ gaelic\-allowance\-benefit|free\ gaelic\-allowance\-benefits|monthly\ gaelic\-allowance\-benefit|monthly\ gaelic\-allowance\-benefits|our\ gaelic\-allowance\-benefit|our\ gaelic\-allowance\-benefits|your\ gaelic\-allowance\-benefit|your\ gaelic\-allowance\-benefits|with\ gaelic\-allowance\-benefit|with\ gaelic\-allowance\-benefits|includes\ gaelic\-allowance\-benefit|includes\ gaelic\-allowance\-benefits|includes\ a\ gaelic\-allowance\-benefit|includes\ a\ gaelic\-allowance\-benefits|includes\ the\ gaelic\-allowance\-benefit|includes\ the\ gaelic\-allowance\-benefits|with\ a\ gaelic\-allowance\-benefit|with\ a\ gaelic\-allowance\-benefits|with\ the\ gaelic\-allowance\-benefit|with\ the\ gaelic\-allowance\-benefits|free\ gaelic\ allowance\-benefit|free\ gaelic\ allowance\-benefits|monthly\ gaelic\ allowance\-benefit|monthly\ gaelic\ allowance\-benefits|our\ gaelic\ allowance\-benefit|our\ gaelic\ allowance\-benefits|gaelic\-allowance\-benefit\ program|gaelic\-allowance\-benefits\ program|free\ gaelic\-allowance\-benefit\ program|monthly\ gaelic\-allowance\-benefit\ program|gaelic\-allowance\-benefit\ plan|gaelic\-allowance\-benefits\ plan|free\ gaelic\-allowance\-benefit\ plan|monthly\ gaelic\-allowance\-benefit\ plan|gaelic\-allowance\-benefit\ package|gaelic\-allowance\-benefits\ package|free\ gaelic\-allowance\-benefit\ package|monthly\ gaelic\-allowance\-benefit\ package|\(gaelic\-allowance\-benefit\)|\(gaelic\-allowance\-benefits\)|\(gaelic\ allowance\ benefits\)|\(gaelic\-allowance\ benefit\)|\(gaelic\-allowance\ benefits\)|gaelic\-allowance\-benefit\.\.\.|gaelic\-allowance\-benefits\.\.\.|excellent\ gaelic\ allowance\ benefit|excellent\ gaelic\ allowance\ benefits|excellent\ gaelic\-allowance\-benefit|excellent\ gaelic\-allowance\-benefits|generous\ gaelic\-allowance\-benefit|generous\ gaelic\-allowance\-benefits|a\ generous\ gaelic\ allowance\ benefits|a\ generous\ gaelic\-allowance\-benefit|a\ generous\ gaelic\-allowance\-benefits|the\ generous\ gaelic\ allowance\ benefit|the\ generous\ gaelic\ allowance\ benefits|the\ generous\ gaelic\-allowance\-benefit|the\ generous\ gaelic\-allowance\-benefits|great\ gaelic\-allowance\-benefit|great\ gaelic\-allowance\-benefits|fantastic\ gaelic\ allowance\ benefit|fantastic\ gaelic\ allowance\ benefits|fantastic\ gaelic\-allowance\-benefit|fantastic\ gaelic\-allowance\-benefits|amazing\ gaelic\-allowance\-benefit|amazing\ gaelic\-allowance\-benefits|superb\ gaelic\ allowance\ benefit|superb\ gaelic\ allowance\ benefits|superb\ gaelic\-allowance\-benefit|superb\ gaelic\-allowance\-benefits|outstanding\ gaelic\-allowance\-benefit|outstanding\ gaelic\-allowance\-benefits|incredible\ gaelic\ allowance\ benefit|incredible\ gaelic\ allowance\ benefits|incredible\ gaelic\-allowance\-benefit|incredible\ gaelic\-allowance\-benefits|gaelic\ allowance\ benefit\ provided\ to\ staff|gaelic\ allowance\ benefits\ provided\ to\ staff|gaelic\ allowance\ benefit\ provided\ to\ employees|gaelic\ allowance\ benefits\ provided\ to\ employees|gaelic\ allowance\ benefit\ provided\ to\ all\ staff|gaelic\ allowance\ benefits\ provided\ to\ all\ staff|gaelic\ allowance\ benefit\ provided\ to\ all\ employees|gaelic\ allowance\ benefits\ provided\ to\ all\ employees|gaelic\ allowance\ benefit\ on\ offer|gaelic\ allowance\ benefits\ on\ offer|gaelic\ allowance\ benefit\ after\ 30\ days|gaelic\ allowance\ benefits\ after\ 30\ days|gaelic\ allowance\ benefit\ after\ 60\ days|gaelic\ allowance\ benefits\ after\ 60\ days|gaelic\ allowance\ benefit\ after\ 90\ days|gaelic\ allowance\ benefits\ after\ 90\ days|gaelic\ allowance\ benefit\ after\ 3\ months|gaelic\ allowance\ benefits\ after\ 3\ months|gaelic\ allowance\ benefit\ after\ six\ months|gaelic\ allowance\ benefits\ after\ six\ months|gaelic\ allowance\ benefit\ valued\ at\ \$500|gaelic\ allowance\ benefits\ valued\ at\ \$500|gaelic\ allowance\ benefit\ worth\ 500|gaelic\ allowance\ benefits\ worth\ 500|gaelic\ allowance\ benefit\ worth\ 500\ dollars|gaelic\ allowance\ benefits\ worth\ 500\ dollars|a\ gaelic\ allowance\ benefit\ on\ offer|the\ gaelic\ allowance\ benefit\ on\ offer|gaelic﻿allowance﻿benefit|gaelic﻿allowance﻿benefits|gaelic\ allowance﻿benefit|gaelic\ allowance﻿benefits|gaelic﻿allowance\ benefit)[.!)]?$/.test(x));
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
