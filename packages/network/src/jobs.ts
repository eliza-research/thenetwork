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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kinball\ voucher\ benefit|kinball\ voucher\ benefit\ program|kinball\ voucher\ provided\ benefit|kinball\ voucher\ allowance\ benefit|kinball\ voucher\ stipend\ benefit|kinball\ voucher\ coverage\ benefit|kinball\ voucher\ perk\ benefit\ program|kinball\ voucher\ access\ benefit\ program|kinball\ voucher\ benefit\ provided|employee\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ program\ provided|kinball\ voucher\ benefits|kinball\ voucher\ benefit\ included|kinball\ voucher\ benefit\ package|includes\ kinball\ voucher\ benefit|free\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\-program|kinball\-voucher\ benefit\-program|kinball\ voucher\ benefit\ plan|kinball\ voucher\ benefit\ offered|kinball\ voucher\ benefits\ program|kinball\ voucher\-benefit|kinball\-voucher\ benefit|kinball\-voucher\-benefit|kinball\ voucher\-benefit\ program|kinball\ voucher\ benefits\ package|employee\ kinball\ voucher\ benefits|kinball\ voucher\ benefits\ included|kinball\-voucher\ benefits|kinball\ voucher\ benefits\ plan|kinball\ voucher\ benefits\ offered|includes\ kinball\ voucher\ benefits|free\ kinball\ voucher\ benefits|a\ kinball\ voucher\ benefit|the\ kinball\ voucher\ benefit|\(kinball\ voucher\ benefit\)|kinball\ voucher\ benefit\?|kinball\ voucher\ benefit:|kinball–voucher\ benefit|a\ kinball\ voucher\ benefits|the\ kinball\ voucher\ benefits|free\ kinball\ voucher\ benefits\ program|includes\ kinball\ voucher\ benefit\ program|free\ kinball\ voucher\ benefit\ program|kinball\ voucher\ benefit\ available|kinball\ voucher\ benefits\ available|our\ kinball\ voucher\ benefit|with\ kinball\ voucher\ benefit|kinball\ voucher–benefit|kinball\ voucher\ benefit\ for\ employees|kinball\ voucher\ benefits\ for\ employees|kinball\ voucher\ benefit\ for\ staff|kinball\ voucher\ benefits\ for\ staff|kinball\ voucher\ benefit\ for\ all\ staff|kinball\ voucher\ benefits\ for\ all\ staff|kinball—voucher\ benefit|kinball\ voucher—benefit|kinball—voucher\ benefits|kinball\ voucher—benefits|kinball–voucher\ benefits|kinball\ voucher–benefits|kinball\ voucher\-benefits|kinball\-voucher\-benefits|kinball\ voucher\-benefits\ program|kinball\-voucher\ benefits\ program|kinball\ voucher\ benefit\ for\ all\ employees|kinball\ voucher\ benefits\ for\ all\ employees|kinball\-voucher\ benefit\ program|kinball\-voucher\ benefit\ plan|kinball\-voucher\ benefits\ plan|kinball\ voucher\ benefit\ programs|kinball\ voucher\ benefits\ programs|kinball\ voucher\ benefits\-program|kinball–voucher\ benefit\ program|kinball—voucher\ benefit\ program|a\ kinball\ voucher\ benefit\ program|the\ kinball\ voucher\ benefit\ program|a\ kinball\ voucher\ benefits\ program|kinball–voucher–benefit|kinball–voucher–benefits|kinball—voucher—benefit|kinball\ voucher\ benefit\ for\ team|kinball\ voucher\ benefits\ for\ team|kinball\ voucher\ benefit\ for\ the\ team|kinball\ voucher\ benefits\ for\ the\ team|including\ kinball\ voucher\ benefit|including\ kinball\ voucher\ benefits|includes\ a\ kinball\ voucher\ benefit|includes\ the\ kinball\ voucher\ benefit|including\ a\ kinball\ voucher\ benefit|including\ the\ kinball\ voucher\ benefit|your\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ packages|kinball\ voucher\ benefit\ plans|kinball\ voucher\ benefits\ packages|kinball\ voucher\ benefits\ plans|kinball\ voucher\ benefit\ for\ everyone|kinball\ voucher\ benefits\ for\ everyone|kinball\ voucher\ benefit\ for\ members|kinball\ voucher\ benefit\ for\ workers|kinball—voucher—benefits|kinball\ voucher\ benefit\ for\ team\ members|kinball\ voucher\ benefit\ for\ colleagues|kinball\ voucher\ benefits\ for\ colleagues|kinball\ voucher\ benefit\ for\ teammates|kinball\ voucher\ benefits\ for\ teammates|kinball\ voucher\ benefits\ for\ workers|kinball\ voucher\ benefit\ for\ all\ workers|kinball\ voucher\ benefit\ for\ personnel|kinball\ voucher\ benefits\ for\ personnel|kinball\ voucher\ benefits\ for\ all\ workers|kinball\ voucher\ benefits\ for\ all\ members|kinball\ voucher\ benefit\ for\ all\ members|kinball\ voucher\ benefit\ program\ for\ employees|kinball\ voucher\ benefits\ program\ for\ employees|kinball\ voucher\ benefit\ plan\ for\ staff|kinball\ voucher\ benefits\ plan\ for\ staff|kinball\ voucher\ benefit\ program\ for\ staff|kinball\ voucher\ benefit\ plan\ for\ employees|kinball\ voucher\ benefits\ program\ for\ staff|kinball\ voucher\ benefits\ plan\ for\ employees|kinball\ voucher\ benefit\ for\ our\ staff|kinball\ voucher\ benefits\ for\ our\ staff|kinball\ voucher\ benefit\ for\ our\ team|kinball\ voucher\ benefits\ for\ our\ team|kinball\ voucher\ benefit\ for\ our\ employees|employee\ kinball\ voucher\ benefit\ program|employee\ kinball\ voucher\ benefits\ program|employee\ kinball\ voucher\ benefit\ plan|employees\ kinball\ voucher\ benefit\ program|staff\ kinball\ voucher\ benefit\ program|monthly\ kinball\ voucher\ benefit|monthly\ kinball\ voucher\ benefits|monthly\ kinball\ voucher\ benefit\ program|monthly\ kinball\ voucher\ benefits\ program|monthly\ kinball\ voucher\ benefit\ plan|monthly\ kinball\ voucher\ benefits\ plan|free\ kinball\ voucher\ benefit\ plan|free\ kinball\ voucher\ benefits\ plan|kinball\ voucher\ benefit\ plan\ provided|kinball\ voucher\ benefits\ plan\ provided|kinball\ voucher\ benefit\ package\ provided|our\ kinball\ voucher\ benefits|kinball\-voucher\ benefit\ for\ staff|kinball\-voucher\ benefits\ for\ staff|kinball\-voucher\ benefit\ for\ employees|kinball\-voucher\ benefit\ for\ team|kinball\-voucher\ benefit\ for\ all\ employees|kinball\-voucher\ benefit\ for\ all\ staff|kinball\ voucher\ benefit\ for\ contractors|kinball\ voucher\ benefits\ for\ contractors|kinball\ voucher\ benefit\ scheme|kinball\ voucher\ benefits\ scheme|a\ kinball\-voucher\-benefit|a\ kinball\-voucher\ benefit|a\ kinball\ voucher\-benefit|the\ kinball\-voucher\-benefit|the\ kinball\-voucher\ benefits|the\ kinball\ voucher\-benefits|the\ kinball\-voucher\-benefits|kinball\-voucher\ benefits\ programs|kinball\-voucher\-benefits\ programs|kinball\ voucher\-benefits\ programs|annual\ kinball\ voucher\ benefit|annual\ kinball\ voucher\ benefits|annual\ kinball\ voucher\ benefit\ program|annual\ kinball\ voucher\ benefit\ plan|kinball\ voucher\ benefit\ for\ interns|kinball\ voucher\ benefits\ for\ interns|kinball\ voucher\ benefit\ program\ for\ interns|generous\ kinball\ voucher\ benefit|generous\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ for\ you|kinball\ voucher\ benefits\ for\ you|with\ a\ kinball\ voucher\ benefit|with\ a\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ program\ for\ team|kinball\ voucher\ benefits\ program\ for\ team|kinball\ voucher\ benefit\ plan\ for\ team|kinball\ voucher\ benefits\ plan\ for\ team|kinball\ voucher\ benefit\ program\ for\ the\ team|kinball\ voucher\ benefit\ plan\ for\ the\ team|kinball\ voucher\ benefit\ program\ for\ our\ team|kinball\ voucher\ benefit\ plan\ for\ our\ team|kinball\ voucher\ benefit\ package\ for\ team|kinball\ voucher\ benefits\ package\ for\ team|kinball\ voucher\ benefit\ programs\ for\ team|kinball\ voucher\ benefit\ plans\ for\ team|kinball\ voucher\ benefit\ for\ new\ hires|kinball\ voucher\ benefits\ for\ new\ hires|kinball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kinball\ voucher\ benefit|quarterly\ kinball\ voucher\ benefits|quarterly\ kinball\ voucher\ benefit\ program|quarterly\ kinball\ voucher\ benefit\ plan|kinball\ vouchers\ benefit|kinball\ vouchers\ benefits|kinball\ voucher\ benefit\ monthly|kinball\ voucher\ benefits\ monthly|wellness\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\.\.\.|kinball\ voucher\ benefit\ program\ for\ all\ employees|kinball\ voucher\ benefit\ plan\ for\ all\ staff|kinball\ voucher\ benefit\ package\ for\ employees|kinball\ voucher\ benefit\ program\ for\ contractors|kinball\ voucher\ benefit\ scheme\ for\ employees|kinball\ voucher\ benefit\ for\ all\ team\ members|kinball\ voucher\ benefit\ available\ for\ employees|kinball\ voucher\ benefit\ included\ for\ staff|kinball\ voucher\ benefit\ stipend|kinball\ voucher\ benefit\ of\ \$100|kinball\ voucher\ benefits\ program\ for\ all\ employees|kinball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kinball\ voucher\ benefit|free\ monthly\ kinball\ voucher\ benefits|monthly\ free\ kinball\ voucher\ benefit|free\ weekly\ kinball\ voucher\ benefit|free\ annual\ kinball\ voucher\ benefit|free\ quarterly\ kinball\ voucher\ benefit|weekly\ kinball\ voucher\ benefit|weekly\ kinball\ voucher\ benefits|daily\ kinball\ voucher\ benefit|daily\ kinball\ voucher\ benefits|generous\ kinball\ voucher\ benefit\ program|generous\ kinball\ voucher\ benefits\ program|generous\ kinball\ voucher\ benefit\ plan|generous\ kinball\ voucher\ benefit\ package|monthly\ kinball\ voucher\ benefit\ package|monthly\ kinball\ voucher\ benefits\ package|annual\ kinball\ voucher\ benefit\ package|quarterly\ kinball\ voucher\ benefit\ package|weekly\ kinball\ voucher\ benefit\ package|monthly\ kinball\ voucher\ stipend\ benefit|kinball\ voucher\ benefit\ entitlement|kinball\ voucher\ benefits\ entitlement|kinball\ voucher\ benefit\ offer|kinball\ voucher\ benefits\ offer|kinball\ voucher\ benefit\ perk|kinball\ voucher\ benefits\ perk|kinball\ voucher\ benefit\ available\ for\ staff|kinball\ voucher\ benefit\ \(included\)|kinball\ voucher\ benefits\ \(included\)|free\ kinball\ voucher\ benefit\ for\ staff|free\ kinball\ voucher\ benefits\ for\ staff|free\ kinball\ voucher\ benefit\ for\ employees|free\ kinball\ voucher\ benefits\ for\ employees|free\ kinball\ voucher\ benefit\ for\ team|free\ kinball\ voucher\ benefit\ for\ all\ staff|free\ kinball\ voucher\ benefit\ for\ our\ staff|free\ kinball\ voucher\ benefit\ for\ our\ team|our\ kinball\ voucher\ benefit\ program|our\ kinball\ voucher\ benefits\ program|our\ kinball\ voucher\ benefit\ plan|our\ kinball\ voucher\ benefits\ plan|our\ kinball\ voucher\ benefit\ package|our\ kinball\ voucher\ benefits\ package|your\ kinball\ voucher\ benefit\ program|your\ kinball\ voucher\ benefit\ plan|kinball\ voucher\ benefit\ for\ remote\ staff|kinball\ voucher\ benefits\ for\ remote\ staff|kinball\ voucher\ benefit\ for\ remote\ employees|kinball\ voucher\ benefits\ for\ remote\ employees|kinball\ voucher\ benefit\ for\ remote\ team|kinball\ voucher\ benefit\ for\ remote\ workers|kinball\ voucher\ benefit\ for\ remote\ team\ members|remote\ kinball\ voucher\ benefit|remote\ kinball\ voucher\ benefits|remote\ kinball\ voucher\ benefit\ program|kinball\ voucher\ benefit\ for\ hybrid\ staff|kinball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ for\ on\-site\ staff|staff\ kinball\ voucher\ benefit|staff\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ schemes|kinball\ voucher\ benefits\ schemes|kinball\ voucher\ benefit\ of\ \$50|kinball\ voucher\ benefits\ of\ \$50|kinball\ voucher\ benefit\ of\ \$25|kinball\ voucher\ benefit\ of\ \$200|monthly\ free\ kinball\ voucher\ benefits|free\ monthly\ kinball\ voucher\ benefit\ program|with\ kinball\ voucher\ benefits|with\ the\ kinball\ voucher\ benefit|with\ the\ kinball\ voucher\ benefits|our\ kinball\ voucher\ benefit\ for\ staff|our\ kinball\ voucher\ benefits\ for\ staff|our\ kinball\ voucher\ benefit\ for\ employees|our\ kinball\ voucher\ benefit\ for\ team|your\ kinball\ voucher\ benefit\ for\ staff|kinball\ voucher\ benefits\ provided|kinball\ voucher\ benefit\ provided\ for\ staff|weekly\ kinball\ voucher\ benefit\ program|weekly\ kinball\ voucher\ benefits\ program|weekly\ kinball\ voucher\ benefit\ plan|daily\ kinball\ voucher\ benefit\ program|kinball\ voucher\ benefit\ for\ part\-timers|kinball\ voucher\ benefits\ for\ part\-timers|kinball\ voucher\ benefit\ for\ part\-time\ staff|kinball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kinball\ voucher\ benefit|complimentary\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ for\ vendors|kinball\ voucher\ benefits\ for\ vendors|kinball\ voucher\ benefit\ onsite|kinball\ voucher\ benefits\ onsite|kinball\ voucher\ benefit\ on\-site|kinball\ voucher\ benefit\ for\ seasonal\ staff|kinball\ voucher\ benefits\ for\ seasonal\ staff|kinball\ voucher\ benefit\ for\ temporary\ staff|kinball\ voucher\ benefits\ for\ temporary\ staff|kinball\ voucher\ benefit\ for\ contract\ staff|kinball\ voucher\ benefits\ for\ contract\ staff|kinball\ voucher\ benefits\ for\ on\-site\ staff|kinball\ voucher\ benefits\ for\ on\-site\ employees|kinball\ voucher\ benefits\ for\ hybrid\ staff|kinball\ voucher\ benefits\ for\ hybrid\ employees|kinball\ voucher\ benefit\ for\ hybrid\ team|kinball\ voucher\ benefits\ for\ hybrid\ team|kinball\ voucher\ benefits\ for\ remote\ workers|kinball\ voucher\ benefit\ for\ on\-site\ team|kinball\ voucher\ benefits\ for\ on\-site\ team|kinball\ voucher\ benefit\ for\ on\-site\ workers|kinball\ voucher\ benefits\ for\ on\-site\ workers|kinball\ voucher\ benefit\ included\ for\ everyone|kinball\ voucher\ benefits\ included\ for\ everyone|kinball\ voucher\ benefit\ \(free\)|kinball\ voucher\ benefits\ \(free\)|kinball\ voucher\ benefit\ for\ seasonal\ employees|kinball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kinball\ voucher\ benefit|temporary\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ for\ seasonal\ workers|kinball\ voucher\ benefits\ for\ seasonal\ workers|kinball\ voucher\ benefit\ for\ contract\ workers|kinball\ voucher\ benefits\ for\ contract\ workers|kinball\ voucher\ benefit\ for\ hybrid\ workers|kinball\ voucher\ benefits\ for\ hybrid\ workers|kinball\ voucher\ benefit\ options|kinball\ voucher\ benefits\ options|kinball\ voucher\ benefit\ option|kinball\ voucher\ benefit\ for\ volunteers|kinball\ voucher\ benefits\ for\ volunteers|kinball\ voucher\ benefits\?|kinball\ voucher\ benefits:|kinball\ voucher\ benefits\.|kinball\ voucher\ benefits!|kinball\ voucher\ benefits\)|kinball\ voucher\ benefit\ included\ for\ all|employees\ kinball\ voucher\ benefit|employees\ kinball\ voucher\ benefits|a\ kinball\ voucher\ benefit\ for\ employees|a\ kinball\ voucher\ benefit\ for\ staff|the\ kinball\ voucher\ benefit\ for\ employees|the\ kinball\ voucher\ benefit\ for\ staff|kinball\ voucher\ benefit\ for\ the\ whole\ team|kinball\ voucher\ benefits\ for\ the\ whole\ team|kinball\ voucher\ benefit\ for\ everybody|kinball\ voucher\ benefits\ for\ everybody|paid\ kinball\ voucher\ benefit|paid\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ reimbursement|kinball\ voucher\ benefits\ reimbursement|kinball\ voucher\ benefit\ for\ new\ staff|kinball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kinball\ voucher\ benefit|includes\ generous\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ for\ new\ employees|kinball\ voucher\ benefits\ for\ new\ employees|kinball\ voucher\ benefit\ for\ all|kinball\ voucher\ benefits\ for\ all|kinball\ voucher\ benefit\ for\ the\ staff|kinball\ voucher\ benefits\ for\ the\ staff|kinball\ voucher\ benefit\ for\ the\ employees|kinball\ voucher\ benefits\ for\ the\ employees|kinball\ voucher\ benefit\ for\ people|kinball\ voucher\ benefits\ for\ people|kinball\ voucher\ benefit\ for\ the\ office|kinball\ voucher\ benefits\ for\ the\ office|offers\ kinball\ voucher\ benefit|offers\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ at\ no\ cost|kinball\ voucher\ benefits\ at\ no\ cost|kinball\ voucher\ benefit\ annually|kinball\ voucher\ benefits\ annually|kinball\ voucher\ benefit\ yearly|kinball\ voucher\ benefits\ yearly|kinball\ voucher\ benefit\ for\ staff\ members|kinball\ voucher\ benefits\ for\ staff\ members|kinball\ voucher\ benefit\ of\ \$75|kinball\ voucher\ benefit\ of\ \$150|kinball\ voucher\ benefit\ of\ \$1000|yearly\ kinball\ voucher\ benefit|yearly\ kinball\ voucher\ benefits|we\ offer\ a\ kinball\ voucher\ benefit|we\ offer\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ applies|kinball\ voucher\ benefits\ apply|kinball\ voucher\ benefit\ eligibility|kinball\ voucher\ benefits\ eligibility|kinball\ voucher\ benefit\ for\ freelancers|kinball\ voucher\ benefits\ for\ freelancers|kinball\ voucher\ benefit\ for\ gig\ workers|kinball\ voucher\ benefit\ for\ shift\ workers|kinball\ voucher\ benefit\ for\ night\ staff|kinball\ voucher\ benefit\ for\ weekend\ staff|kinball\ voucher\ benefit\ for\ hourly\ staff|kinball\ voucher\ benefit\ for\ managers|kinball\ voucher\ benefit\ for\ directors|kinball\ voucher\ benefit\ for\ drivers|kinball\ voucher\ benefit\ for\ nurses|kinball\ voucher\ benefit\ for\ trainees|kinball\ voucher\ benefit\ for\ part\-time\ workers|kinball\ voucher\ benefits\ for\ part\-time\ workers|kinball\ voucher\ benefit\ for\ full\-time\ workers|kinball\ voucher\ benefits\ for\ full\-time\ workers|kinball\ voucher\ benefit\ for\ our\ contractors|kinball\ voucher\ benefits\ for\ our\ contractors|kinball\ voucher\ benefit\ of\ \$250|kinball\ voucher\ benefit\ of\ \$300|kinball\ voucher\ benefit\ worth\ \$100|kinball\ voucher\ benefit\ worth\ \$500|kinball\ voucher\ benefit\ up\ to\ \$100|kinball\ voucher\ benefits\ up\ to\ \$100|kinball\ voucher\ benefit\ \(monthly\)|kinball\ voucher\ benefits\ \(monthly\)|kinball\ voucher\ benefit\ \(remote\)|kinball\ voucher\ benefit\ \(for\ employees\)|kinball\ voucher\ benefit\ subsidy|kinball\ voucher\ benefit\ discount|kinball\ voucher\ benefit\ voucher|subsidized\ kinball\ voucher\ benefit|subsidized\ kinball\ voucher\ benefits|company\ kinball\ voucher\ benefit|company\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ –\ program|kinball\ voucher\ benefit\ –\ included|kinball\ voucher\ benefit!!|kinball\ voucher\ benefits!!|kinball\ voucher\ benefit!\?|kinball\ voucher\ benefit\ for\ students|kinball\ voucher\ benefits\ for\ students|kinball\ voucher\ benefit\ for\ learners|kinball\ voucher\ benefits\ for\ learners|kinball\ voucher\ benefit\ for\ pupils|kinball\ voucher\ benefit\ for\ teachers|kinball\ voucher\ benefit\ for\ parents|kinball\ voucher\ benefit\ for\ graduates|kinball\ voucher\ benefit\ for\ alumni|kinball\ voucher\ benefit\ for\ a\ student|student\ kinball\ voucher\ benefit|student\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ credit|kinball\ voucher\ benefits\ credit|kinball\ voucher\ benefit\ credits|kinball\ voucher\ benefit\ worth\ \$250|kinball\ voucher\ benefits\ worth\ \$250|kinball\ voucher\ benefit\ worth\ \$50|kinball\ voucher\ benefit\ worth\ \$200|kinball\ voucher\ benefit\ worth\ \$75|kinball\ voucher\ benefit\ worth\ \$150|kinball\ voucher\ benefit\ of\ \$500|kinball\ voucher\ benefits\ of\ \$500|kinball\ voucher\ benefit\ up\ to\ \$250|kinball\ voucher\ benefits\ up\ to\ \$250|kinball\ voucher\ benefit\ allowance|kinball\ voucher\ benefits\ allowance|kinball\ voucher\ benefit\ cashback|kinball\ voucher\ benefit\ rebate|kinball\ voucher\ benefit\ refund|kinball\ voucher\ benefit\-programs|kinball\ voucher\ benefits\-programs|kinball\ voucher\ benefit\-plans|kinball\ voucher\ benefit\-packages|kinball\ voucher\ benefit–program|kinball\ voucher\ benefit–programs|kinball\ voucher\ benefit–plan|kinball\ voucher\ benefit–plans|kinball\ voucher\ benefit–package|kinball\ voucher\ benefit–packages|kinball\ voucher\ benefits–program|kinball\ voucher\ benefits–programs|kinball\ voucher\ benefit—program|kinball\ voucher\ benefit—programs|kinball\ voucher\ benefit—plan|kinball\ voucher\ benefit—package|kinball\ voucher\ benefit\ \(staff\)|kinball\ voucher\ benefits\ \(staff\)|kinball\ voucher\ benefit\ \(employees\)|kinball\ voucher\ benefit\ \(team\)|kinball\ voucher\ benefit\ \(all\ staff\)|kinball\ voucher\ benefit\ \(everyone\)|kinball\ voucher\ benefit\ \(for\ staff\)|no\ kinball\ voucher\ benefit|no\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ policy|kinball\ voucher\ benefits\ policy|kinball\ voucher\ benefit\ policies|kinball\ voucher\ benefits–plan|kinball\ voucher\ benefits–plans|kinball\ voucher\ benefits–package|kinball\ voucher\ benefits–packages|kinball\ voucher\ benefits—program|kinball\ voucher\ benefits—programs|kinball\ voucher\ benefits—plan|kinball\ voucher\ benefits—plans|kinball\ voucher\ benefits—package|kinball\ voucher\ benefits—packages|kinball\ voucher\ benefit—plans|kinball\ voucher\ benefit—packages|kinball\ voucher\ benefit\-perk|kinball\ voucher\ benefit\-perks|kinball\ voucher\ benefits\-perk|kinball\ voucher\ benefit\-scheme|kinball\ voucher\ benefit\-schemes|kinball\ voucher\ benefit\-option|kinball\ voucher\ benefit\-options|kinball\ voucher\ benefit\-policy|kinball\ voucher\ benefit\-policies|kinball\ voucher\ benefit\-entitlement|kinball\ voucher\ benefit\-reimbursement|kinball\ voucher\ benefit\-stipend|kinball\ voucher\ benefit\-allowance|a\ kinball\ voucher\ benefit\ plan|a\ kinball\ voucher\ benefit\ plans|a\ kinball\ voucher\ benefit\ package|a\ kinball\ voucher\ benefit\ packages|a\ kinball\ voucher\ benefits\ plan|a\ kinball\ voucher\ benefits\ package|a\ kinball\ voucher\ benefit\ perk|a\ kinball\ voucher\ benefit\ scheme|a\ kinball\ voucher\ benefit\ policy|the\ kinball\ voucher\ benefit\ plan|the\ kinball\ voucher\ benefit\ package|the\ kinball\ voucher\ benefits\ plan|the\ kinball\ voucher\ benefits\ package|the\ kinball\ voucher\ benefit\ perk|the\ kinball\ voucher\ benefit\ scheme|kinball\ voucher\ benefit\ today|kinball\ voucher\ benefits\ today|kinball\ voucher\ benefit\ now|kinball\ voucher\ benefits\ now|kinball\ voucher\ benefit\ plan\ today|kinball\ voucher\ benefit\ program\ today|kinball\ voucher\ benefit\ of\ \$400|kinball\ voucher\ benefits\ of\ \$400|kinball\ voucher\ benefit\ worth\ \$400|kinball\ voucher\ benefits\ worth\ \$400|kinball\ voucher\ benefit\ up\ to\ \$400|kinball\ voucher\ benefits\ up\ to\ \$400|kinball\ voucher\ benefit\ of\ \$600|kinball\ voucher\ benefits\ of\ \$600|kinball\ voucher\ benefit\ worth\ \$600|kinball\ voucher\ benefits\ worth\ \$600|kinball\ voucher\ benefit\ up\ to\ \$600|kinball\ voucher\ benefits\ up\ to\ \$600|kinball\ voucher\ benefit\ of\ \$800|kinball\ voucher\ benefits\ of\ \$800|kinball\ voucher\ benefit\ worth\ \$800|kinball\ voucher\ benefits\ worth\ \$800|kinball\ voucher\ benefit\ up\ to\ \$800|kinball\ voucher\ benefits\ up\ to\ \$800|kinball\ voucher\ benefit\ for\ dads|kinball\ voucher\ benefits\ for\ dads|kinball\ voucher\ benefit\ for\ fathers|kinball\ voucher\ benefits\ for\ fathers|kinball\ voucher\ benefits\ for\ parents|kinball\ voucher\ benefit\ for\ crew|kinball\ voucher\ benefits\ for\ crew|kinball\ voucher\ benefit\ for\ aides|kinball\ voucher\ benefits\ for\ aides|kinball\ voucher\ benefit\ for\ temps|kinball\ voucher\ benefits\ for\ temps|kinball\ voucher\ benefit\ for\ helpers|kinball\ voucher\ benefits\ for\ helpers|kinball\ voucher\ benefit\ for\ apprentices|kinball\ voucher\ benefits\ for\ apprentices|kinball\ voucher\ benefit\ for\ applicants|kinball\ voucher\ benefits\ for\ applicants|kinball\ voucher\ benefit\ for\ candidates|kinball\ voucher\ benefits\ for\ candidates|kinball\ voucher\ benefit\ for\ executives|kinball\ voucher\ benefits\ for\ executives|kinball\ voucher\ benefit\ bonus|kinball\ voucher\ benefits\ bonus|kinball\ voucher\ benefit\ grant|kinball\ voucher\ benefits\ grant|kinball\ voucher\ benefit\ points|kinball\ voucher\ benefits\ points|kinball\ voucher\ benefit\ reward|kinball\ voucher\ benefits\ reward|kinball\ voucher\ benefit\ coverage|kinball\ voucher\ benefits\ coverage|kinball\ voucher\ benefit\ fund|kinball\ voucher\ benefits\ fund|kinball\ voucher\ benefit\ support|kinball\ voucher\ benefits\ support|additional\ kinball\ voucher\ benefit|additional\ kinball\ voucher\ benefits|extra\ kinball\ voucher\ benefit|extra\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ \$400|kinball\ voucher\ benefits\ \$400|kinball\ voucher\ benefit\ \$600|kinball\ voucher\ benefits\ \$600|kinball\ voucher\ benefit\ \$800|kinball\ voucher\ benefits\ \$800|kinball\ voucher\ benefit\ \$900|kinball\ voucher\ benefits\ \$900|kinball\ voucher\ benefit\ of\ \$900|kinball\ voucher\ benefits\ of\ \$900|kinball\ voucher\ benefit\ worth\ \$900|kinball\ voucher\ benefits\ worth\ \$900|kinball\ voucher\ benefit\ up\ to\ \$900|kinball\ voucher\ benefits\ up\ to\ \$900|kinball\ voucher\ benefit\ for\ moms|kinball\ voucher\ benefits\ for\ moms|kinball\ voucher\ benefit\ for\ mothers|kinball\ voucher\ benefits\ for\ mothers|kinball\ voucher\ benefit\ for\ kids|kinball\ voucher\ benefits\ for\ kids|kinball\ voucher\ benefit\ for\ children|kinball\ voucher\ benefits\ for\ children|kinball\ voucher\ benefit\ for\ seniors|kinball\ voucher\ benefits\ for\ seniors|kinball\ voucher\ benefit\ for\ retirees|kinball\ voucher\ benefits\ for\ retirees|kinball\ voucher\ benefit\ for\ veterans|kinball\ voucher\ benefits\ for\ veterans|kinball\ voucher\ benefit\ for\ spouses|kinball\ voucher\ benefits\ for\ spouses|kinball\ voucher\ benefit\ for\ partners|kinball\ voucher\ benefits\ for\ partners|kinball\ voucher\ benefit\ for\ families|kinball\ voucher\ benefits\ for\ families|kinball\ voucher\ benefit\ for\ dependents|kinball\ voucher\ benefits\ for\ dependents|kinball\ voucher\ benefit\ card|kinball\ voucher\ benefits\ card|kinball\ voucher\ benefit\ pass|kinball\ voucher\ benefits\ pass|kinball\ voucher\ benefit\ access|kinball\ voucher\ benefits\ access|kinball\ voucher\ benefit\ entry|kinball\ voucher\ benefits\ entry|kinball\ voucher\ benefit\ \$1000|kinball\ voucher\ benefits\ \$1000|kinball\ voucher\ benefit\ worth\ \$1000|kinball\ voucher\ benefits\ worth\ \$1000|kinball\ voucher\ benefit\ up\ to\ \$1000|kinball\ voucher\ benefits\ up\ to\ \$1000|kinball\ voucher\ benefit\ \$125|kinball\ voucher\ benefits\ \$125|kinball\ voucher\ benefit\ \$175|kinball\ voucher\ benefits\ \$175|kinball\ voucher\ benefit\ for\ grandparents|kinball\ voucher\ benefits\ for\ grandparents|kinball\ voucher\ benefit\ for\ toddlers|kinball\ voucher\ benefits\ for\ toddlers|kinball\ voucher\ benefit\ for\ infants|kinball\ voucher\ benefits\ for\ infants|kinball\ voucher\ benefit\ for\ babies|kinball\ voucher\ benefits\ for\ babies|kinball\ voucher\ benefit\ for\ teens|kinball\ voucher\ benefits\ for\ teens|kinball\ voucher\ benefit\ for\ teenagers|kinball\ voucher\ benefits\ for\ teenagers|kinball\ voucher\ benefit\ for\ adults|kinball\ voucher\ benefits\ for\ adults|kinball\ voucher\ benefit\ for\ women|kinball\ voucher\ benefits\ for\ women|kinball\ voucher\ benefit\ for\ men|kinball\ voucher\ benefits\ for\ men|kinball\ voucher\ benefit\ for\ girls|kinball\ voucher\ benefits\ for\ girls|kinball\ voucher\ benefit\ for\ boys|kinball\ voucher\ benefits\ for\ boys|kinball\ voucher\ benefit\ ticket|kinball\ voucher\ benefits\ ticket|kinball\ voucher\ benefits\ voucher|kinball\ voucher\ benefit\ membership|kinball\ voucher\ benefits\ membership|kinball\ voucher\ benefit\ subscription|kinball\ voucher\ benefits\ subscription|kinball\ voucher\ benefit\ \$1500|kinball\ voucher\ benefits\ \$1500|kinball\ voucher\ benefit\ worth\ \$1500|kinball\ voucher\ benefits\ worth\ \$1500|kinball\ voucher\ benefit\ up\ to\ \$1500|kinball\ voucher\ benefits\ up\ to\ \$1500|kinball\ voucher\ benefit\ \$225|kinball\ voucher\ benefits\ \$225|kinball\ voucher\ benefit\ \$275|kinball\ voucher\ benefits\ \$275|kinball\ voucher\ benefit\ is\ included|kinball\ voucher\ benefits\ are\ included|kinball\ voucher\ benefit\ is\ provided|kinball\ voucher\ benefits\ are\ provided|kinball\ voucher\ benefit\ \-\ included|kinball\ voucher\ benefits\ \-\ included|kinball\ voucher\ benefit\ \-\ provided|kinball\ voucher\ benefits\ \-\ provided|a\ monthly\ kinball\ voucher\ benefit|a\ monthly\ kinball\ voucher\ benefits|the\ monthly\ kinball\ voucher\ benefit|kinball\ voucher\ benefit\ per\ month|kinball\ voucher\ benefits\ per\ month|kinball\ voucher\ benefit\ per\ year|kinball\ voucher\ benefits\ per\ year|kinball\ voucher\ benefit\ \(worth\ \$100\)|kinball\ voucher\ benefits\ \(worth\ \$100\)|kinball\ voucher\ benefit\ \&\ more|kinball\ voucher\ benefits\ \&\ more|kinball\ voucher\ benefit\ from\ day\ one|kinball\ voucher\ benefits\ from\ day\ one|kinball\ voucher\ benefit\ for\ every\ employee|kinball\ voucher\ benefits\ for\ every\ employee|kinball\ voucher\ benefit\ for\ each\ employee|kinball\ voucher\ benefits\ for\ each\ employee|kinball\ voucher\ benefit\ for\ every\ worker|kinball\ voucher\ benefits\ for\ every\ worker|kinball\ voucher\ benefit\ for\ each\ worker|kinball\ voucher\ benefits\ for\ each\ worker|kinball\ voucher\ benefit\ for\ employee|kinball\ voucher\ benefits\ for\ employee|kinball\ voucher\ benefit\ for\ worker|kinball\ voucher\ benefits\ for\ worker|kinball\ voucher\ benefit\ for\ all\ the\ staff|kinball\ voucher\ benefits\ for\ all\ the\ staff|kinball\ voucher\ benefit\ for\ all\ the\ employees|kinball\ voucher\ benefits\ for\ all\ the\ employees|kinball\ voucher\ benefit\ perks|kinball\ voucher\ benefits\ perks|kinball\ voucher\ benefit\ weekly|kinball\ voucher\ benefits\ weekly|kinball\ voucher\ benefit\ \$700|kinball\ voucher\ benefits\ \$700|kinball\ voucher\ benefit\ \$500|kinball\ voucher\ benefits\ \$500|kinball\ voucher\ benefit\ worth\ \$950|kinball\ voucher\ benefits\ worth\ \$950|kinball\ voucher\ benefit\ worth\ \$700|kinball\ voucher\ benefits\ worth\ \$700|kinball\ voucher\ benefit\ up\ to\ \$700|kinball\ voucher\ benefits\ up\ to\ \$700|kinball\ voucher\ benefit\ for\ sons|kinball\ voucher\ benefits\ for\ sons|kinball\ voucher\ benefit\ for\ daughters|kinball\ voucher\ benefits\ for\ daughters|kinball\ voucher\ benefit\ for\ siblings|kinball\ voucher\ benefits\ for\ siblings|kinball\ voucher\ benefit\ for\ brothers|kinball\ voucher\ benefits\ for\ brothers|kinball\ voucher\ benefit\ for\ sisters|kinball\ voucher\ benefits\ for\ sisters|kinball\ voucher\ benefit\ for\ husbands|kinball\ voucher\ benefits\ for\ husbands|kinball\ voucher\ benefit\ for\ wives|kinball\ voucher\ benefits\ for\ wives|kinball\ voucher\ benefit\ for\ grandchildren|kinball\ voucher\ benefits\ for\ grandchildren|kinball\ voucher\ benefit\ for\ nieces|kinball\ voucher\ benefits\ for\ nieces|kinball\ voucher\ benefit\ for\ nephews|kinball\ voucher\ benefits\ for\ nephews|kinball\ voucher\ benefit\ for\ uncles|kinball\ voucher\ benefits\ for\ uncles|kinball\ voucher\ benefit\ for\ aunts|kinball\ voucher\ benefits\ for\ aunts|kinball\ voucher\ benefit\ for\ cousins|kinball\ voucher\ benefits\ for\ cousins|kinball\ voucher\ benefit\ wallet|kinball\ voucher\ benefits\ wallet|kinball\ voucher\ benefit\ gift|kinball\ voucher\ benefits\ gift|kinball\ voucher\ benefit\ coupon|kinball\ voucher\ benefits\ coupon|kinball\ voucher\ benefit\ deal|kinball\ voucher\ benefits\ deal|kinball\ voucher\ benefit\ credit\ card|kinball\ voucher\ benefits\ credit\ card|kinball\ voucher\ benefit\ gift\ card|kinball\ voucher\ benefits\ gift\ card|kinball\ voucher\ benefit\ \$2000|kinball\ voucher\ benefits\ \$2000|kinball\ voucher\ benefit\ worth\ \$2000|kinball\ voucher\ benefits\ worth\ \$2000|kinball\ voucher\ benefit\ up\ to\ \$2000|kinball\ voucher\ benefits\ up\ to\ \$2000|kinball\ voucher\ benefit\ \$325|kinball\ voucher\ benefits\ \$325|kinball\ voucher\ benefit\ \$375|kinball\ voucher\ benefits\ \$375|kinball\ voucher\ benefit…|kinball\ voucher\ benefits…|kinball\ voucher\ benefit\ …|kinball\ voucher\ benefits\ …|kinball\ voucher\ benefit\-|kinball\ voucher\ benefits\-|kinball\ voucher\ benefit\ \-|kinball\ voucher\ benefits\ \-|kinball\ voucher\ benefit–|kinball\ voucher\ benefits–|kinball\ voucher\ benefit—|kinball\ voucher\ benefits—|kinball\ voucher\ benefit\ wallet\ for\ employees|kinball\ voucher\ benefits\ wallet\ for\ employees|kinball\ voucher\ benefit\ wallet\ for\ staff|kinball\ voucher\ benefits\ wallet\ for\ staff|kinball\ voucher\ benefit\ for\ in\-laws|kinball\ voucher\ benefits\ for\ in\-laws|kinball\ voucher\ benefit\ for\ stepchildren|kinball\ voucher\ benefits\ for\ stepchildren|kinball\ voucher\ benefit\ for\ stepkids|kinball\ voucher\ benefits\ for\ stepkids|kinball\ voucher\ benefit\ for\ foster\ children|kinball\ voucher\ benefits\ for\ foster\ children|kinball\ voucher\ benefit\ for\ adopted\ children|kinball\ voucher\ benefits\ for\ adopted\ children|kinball\ voucher\ benefit\ for\ godchildren|kinball\ voucher\ benefits\ for\ godchildren|kinball\ voucher\ benefit\ for\ grandsons|kinball\ voucher\ benefits\ for\ grandsons|kinball\ voucher\ benefit\ for\ granddaughters|kinball\ voucher\ benefits\ for\ granddaughters|kinball\ voucher\ benefit\ for\ great\-grandchildren|kinball\ voucher\ benefits\ for\ great\-grandchildren|kinball\ voucher\ benefit\ for\ parents\-in\-law|kinball\ voucher\ benefits\ for\ parents\-in\-law|kinball\ voucher\ benefit\ for\ mothers\-in\-law|kinball\ voucher\ benefits\ for\ mothers\-in\-law|kinball\ voucher\ benefit\ for\ fathers\-in\-law|kinball\ voucher\ benefits\ for\ fathers\-in\-law|kinball\ voucher\ benefit\ for\ sisters\-in\-law|kinball\ voucher\ benefits\ for\ sisters\-in\-law|kinball\ voucher\ benefit\ for\ brothers\-in\-law|kinball\ voucher\ benefits\ for\ brothers\-in\-law|kinball\ voucher\ benefit\ check|kinball\ voucher\ benefits\ check|kinball\ voucher\ benefit\ payout|kinball\ voucher\ benefits\ payout|kinball\ voucher\ benefit\ app|kinball\ voucher\ benefits\ app|kinball\ voucher\ benefit\ portal|kinball\ voucher\ benefits\ portal|kinball\ voucher\ benefit\ account|kinball\ voucher\ benefits\ account|kinball\ voucher\ benefit\ balance|kinball\ voucher\ benefits\ balance|kinball\ voucher\ benefit\ \$2500|kinball\ voucher\ benefits\ \$2500|kinball\ voucher\ benefit\ worth\ \$2500|kinball\ voucher\ benefits\ worth\ \$2500|kinball\ voucher\ benefit\ up\ to\ \$2500|kinball\ voucher\ benefits\ up\ to\ \$2500|kinball\ voucher\ benefit\ \$100|kinball\ voucher\ benefits\ \$100|kinball\ voucher\ benefit\ \$425|kinball\ voucher\ benefits\ \$425|kinball\ voucher\ benefit\ \$475|kinball\ voucher\ benefits\ \$475|kinball\ voucher\ benefit\ each\ month|kinball\ voucher\ benefits\ each\ month|kinball\ voucher\ benefit\ every\ month|kinball\ voucher\ benefits\ every\ month|kinball\ voucher\ benefit\ each\ year|kinball\ voucher\ benefits\ each\ year|kinball\ voucher\ benefit\ every\ year|kinball\ voucher\ benefits\ every\ year|kinball\ voucher\ benefit\ each\ week|kinball\ voucher\ benefits\ each\ week|kinball\ voucher\ benefit\ every\ week|kinball\ voucher\ benefits\ every\ week|kinball\ voucher\ benefit\ each\ day|kinball\ voucher\ benefits\ each\ day|kinball\ voucher\ benefit\ every\ day|kinball\ voucher\ benefits\ every\ day|kinball\ voucher\ benefit\ per\ week|kinball\ voucher\ benefits\ per\ week|kinball\ voucher\ benefit\ per\ day|kinball\ voucher\ benefits\ per\ day|kinball\ voucher\ benefit;|kinball\ voucher\ benefits;|kinball\ voucher\ benefit,|kinball\ voucher\ benefits,|kinball\ voucher\ benefit\ check\ for\ employees|kinball\ voucher\ benefits\ check\ for\ employees|kinball\ voucher\ benefit\ account\ for\ staff|kinball\ voucher\ benefits\ account\ for\ staff|free\ kinball\ voucher\ benefits\ for\ all\ staff|free\ kinball\ voucher\ benefit\ for\ all\ employees|free\ kinball\ voucher\ benefits\ for\ all\ employees|free\ kinball\ voucher\ benefits\ for\ team|free\ kinball\ voucher\ benefit\ for\ volunteers|free\ kinball\ voucher\ benefits\ for\ volunteers|free\ kinball\ voucher\ benefit\ for\ workers|free\ kinball\ voucher\ benefits\ for\ workers|free\ kinball\ voucher\ benefit\ for\ everyone|free\ kinball\ voucher\ benefits\ for\ everyone|free\ kinball\ voucher\ benefit\ for\ team\ members|free\ kinball\ voucher\ benefits\ for\ team\ members|free\ kinball\ voucher\ benefit\ for\ colleagues|free\ kinball\ voucher\ benefits\ for\ colleagues|includes\ kinball\ voucher\ benefit\ for\ staff|includes\ kinball\ voucher\ benefits\ for\ staff|includes\ kinball\ voucher\ benefit\ for\ employees|includes\ kinball\ voucher\ benefits\ for\ employees|includes\ kinball\ voucher\ benefit\ for\ all\ staff|includes\ kinball\ voucher\ benefits\ for\ all\ staff|includes\ kinball\ voucher\ benefit\ for\ all\ employees|includes\ kinball\ voucher\ benefits\ for\ all\ employees|includes\ kinball\ voucher\ benefit\ for\ team|includes\ kinball\ voucher\ benefits\ for\ team|includes\ kinball\ voucher\ benefit\ for\ volunteers|includes\ kinball\ voucher\ benefits\ for\ volunteers|includes\ kinball\ voucher\ benefit\ for\ workers|includes\ kinball\ voucher\ benefits\ for\ workers|includes\ kinball\ voucher\ benefit\ for\ everyone|includes\ kinball\ voucher\ benefits\ for\ everyone|includes\ kinball\ voucher\ benefit\ for\ team\ members|includes\ kinball\ voucher\ benefits\ for\ team\ members|includes\ kinball\ voucher\ benefit\ for\ colleagues|includes\ kinball\ voucher\ benefits\ for\ colleagues|with\ kinball\ voucher\ benefit\ for\ staff|with\ kinball\ voucher\ benefits\ for\ staff|with\ kinball\ voucher\ benefit\ for\ employees|with\ kinball\ voucher\ benefits\ for\ employees|with\ kinball\ voucher\ benefit\ for\ all\ staff|with\ kinball\ voucher\ benefits\ for\ all\ staff|with\ kinball\ voucher\ benefit\ for\ all\ employees|with\ kinball\ voucher\ benefits\ for\ all\ employees|with\ kinball\ voucher\ benefit\ for\ team|with\ kinball\ voucher\ benefits\ for\ team|with\ kinball\ voucher\ benefit\ for\ volunteers|with\ kinball\ voucher\ benefits\ for\ volunteers|with\ kinball\ voucher\ benefit\ for\ workers|with\ kinball\ voucher\ benefits\ for\ workers|with\ kinball\ voucher\ benefit\ for\ everyone|with\ kinball\ voucher\ benefits\ for\ everyone|with\ kinball\ voucher\ benefit\ for\ team\ members|with\ kinball\ voucher\ benefits\ for\ team\ members|with\ kinball\ voucher\ benefit\ for\ colleagues|with\ kinball\ voucher\ benefits\ for\ colleagues|our\ kinball\ voucher\ benefits\ for\ employees|our\ kinball\ voucher\ benefit\ for\ all\ staff|our\ kinball\ voucher\ benefits\ for\ all\ staff|our\ kinball\ voucher\ benefit\ for\ all\ employees|our\ kinball\ voucher\ benefits\ for\ all\ employees|our\ kinball\ voucher\ benefits\ for\ team|our\ kinball\ voucher\ benefit\ for\ volunteers|our\ kinball\ voucher\ benefits\ for\ volunteers|our\ kinball\ voucher\ benefit\ for\ workers|our\ kinball\ voucher\ benefits\ for\ workers|our\ kinball\ voucher\ benefit\ for\ everyone|our\ kinball\ voucher\ benefits\ for\ everyone|our\ kinball\ voucher\ benefit\ for\ team\ members|our\ kinball\ voucher\ benefits\ for\ team\ members|our\ kinball\ voucher\ benefit\ for\ colleagues|our\ kinball\ voucher\ benefits\ for\ colleagues|your\ kinball\ voucher\ benefits\ for\ staff|your\ kinball\ voucher\ benefit\ for\ employees|your\ kinball\ voucher\ benefits\ for\ employees|your\ kinball\ voucher\ benefit\ for\ all\ staff|your\ kinball\ voucher\ benefits\ for\ all\ staff|your\ kinball\ voucher\ benefit\ for\ all\ employees|your\ kinball\ voucher\ benefits\ for\ all\ employees|your\ kinball\ voucher\ benefit\ for\ team|your\ kinball\ voucher\ benefits\ for\ team|your\ kinball\ voucher\ benefit\ for\ volunteers|your\ kinball\ voucher\ benefits\ for\ volunteers|your\ kinball\ voucher\ benefit\ for\ workers|your\ kinball\ voucher\ benefits\ for\ workers|your\ kinball\ voucher\ benefit\ for\ everyone|your\ kinball\ voucher\ benefits\ for\ everyone|your\ kinball\ voucher\ benefit\ for\ team\ members|your\ kinball\ voucher\ benefits\ for\ team\ members|your\ kinball\ voucher\ benefit\ for\ colleagues|your\ kinball\ voucher\ benefits\ for\ colleagues|kinball\ voucher\ benefit\ for\ widows|kinball\ voucher\ benefits\ for\ widows|kinball\ voucher\ benefit\ for\ widowers|kinball\ voucher\ benefits\ for\ widowers|kinball\ voucher\ benefit\ for\ orphans|kinball\ voucher\ benefits\ for\ orphans|kinball\ voucher\ benefit\ for\ foster\ parents|kinball\ voucher\ benefits\ for\ foster\ parents|kinball\ voucher\ benefit\ for\ single\ parents|kinball\ voucher\ benefits\ for\ single\ parents|kinball\ voucher\ benefit\ for\ new\ parents|kinball\ voucher\ benefits\ for\ new\ parents|kinball\ voucher\ benefit\ for\ expecting\ mothers|kinball\ voucher\ benefits\ for\ expecting\ mothers|kinball\ voucher\ benefit\ for\ pregnant\ women|kinball\ voucher\ benefits\ for\ pregnant\ women|kinball\ voucher\ benefit\ helpline|kinball\ voucher\ benefits\ helpline|kinball\ voucher\ benefit\ hotline|kinball\ voucher\ benefits\ hotline|kinball\ voucher\ benefit\ center|kinball\ voucher\ benefits\ center|kinball\ voucher\ benefit\ centre|kinball\ voucher\ benefits\ centre|kinball\ voucher\ benefit\ office|kinball\ voucher\ benefits\ office|kinball\ voucher\ benefit\ desk|kinball\ voucher\ benefits\ desk|kinball\ voucher\ benefit\ line|kinball\ voucher\ benefits\ line|kinball\ voucher\ benefit\ \$3000|kinball\ voucher\ benefits\ \$3000|kinball\ voucher\ benefit\ worth\ \$3000|kinball\ voucher\ benefits\ worth\ \$3000|kinball\ voucher\ benefit\ up\ to\ \$3000|kinball\ voucher\ benefits\ up\ to\ \$3000|kinball\ voucher\ benefit\ \$525|kinball\ voucher\ benefits\ \$525|kinball\ voucher\ benefit\ \$575|kinball\ voucher\ benefits\ \$575|kinball\ voucher\ benefit\ twice\ a\ month|kinball\ voucher\ benefits\ twice\ a\ month|kinball\ voucher\ benefit\ twice\ a\ year|kinball\ voucher\ benefits\ twice\ a\ year|kinball\ voucher\ benefit\ once\ a\ month|kinball\ voucher\ benefits\ once\ a\ month|kinball\ voucher\ benefit\ once\ a\ year|kinball\ voucher\ benefits\ once\ a\ year|kinball\ voucher\ benefit\.\.|kinball\ voucher\ benefits\.\.|free\ kinball\-voucher\ benefit|free\ kinball\-voucher\ benefits|includes\ kinball\-voucher\ benefit|includes\ kinball\-voucher\ benefits|with\ kinball\-voucher\ benefit|with\ kinball\-voucher\ benefits|our\ kinball\-voucher\ benefit|our\ kinball\-voucher\ benefits|your\ kinball\-voucher\ benefit|your\ kinball\-voucher\ benefits|a\ kinball\-voucher\ benefits|the\ kinball\-voucher\ benefit|monthly\ kinball\-voucher\ benefit|monthly\ kinball\-voucher\ benefits|annual\ kinball\-voucher\ benefit|annual\ kinball\-voucher\ benefits|generous\ kinball\-voucher\ benefit|generous\ kinball\-voucher\ benefits|paid\ kinball\-voucher\ benefit|paid\ kinball\-voucher\ benefits|kinball\-voucher\ benefits\ for\ employees|kinball\-voucher\ benefits\ for\ all\ staff|kinball\-voucher\ benefits\ for\ all\ employees|kinball\-voucher\ benefits\ for\ team|kinball\-voucher\ benefit\ for\ volunteers|kinball\-voucher\ benefits\ for\ volunteers|kinball\-voucher\ benefit\ for\ workers|kinball\-voucher\ benefits\ for\ workers|kinball\-voucher\ benefit\ for\ everyone|kinball\-voucher\ benefits\ for\ everyone|kinball\-voucher\ benefit\ for\ team\ members|kinball\-voucher\ benefits\ for\ team\ members|kinball\-voucher\ benefit\ for\ colleagues|kinball\-voucher\ benefits\ for\ colleagues|kinball\-voucher\ benefit\ for\ contractors|kinball\-voucher\ benefits\ for\ contractors|kinball\-voucher\ benefit\ for\ interns|kinball\-voucher\ benefits\ for\ interns|kinball\-voucher\ benefit\ package|kinball\-voucher\ benefits\ package|kinball\-voucher\ benefit\ scheme|kinball\-voucher\ benefits\ scheme|kinball\-voucher\ benefit\ policy|kinball\-voucher\ benefits\ policy|kinball\-voucher\ benefit\ perk|kinball\-voucher\ benefits\ perk|kinball\-voucher\ benefit\ options|kinball\-voucher\ benefits\ options|kinball\ voucher\ benefit\ \$3500|kinball\ voucher\ benefits\ \$3500|kinball\ voucher\ benefit\ worth\ \$3500|kinball\ voucher\ benefits\ worth\ \$3500|kinball\ voucher\ benefit\ up\ to\ \$3500|kinball\ voucher\ benefits\ up\ to\ \$3500|kinball\ voucher\ benefit\ \$625|kinball\ voucher\ benefits\ \$625|kinball\ voucher\ benefit\ \$675|kinball\ voucher\ benefits\ \$675|kinball\ voucher\ benefit\ for\ stepparents|kinball\ voucher\ benefits\ for\ stepparents|kinball\ voucher\ benefit\ for\ stepmothers|kinball\ voucher\ benefits\ for\ stepmothers|kinball\ voucher\ benefit\ for\ stepfathers|kinball\ voucher\ benefits\ for\ stepfathers|kinball\ voucher\ benefit\ for\ godparents|kinball\ voucher\ benefits\ for\ godparents|kinball\ voucher\ benefit\ for\ godmothers|kinball\ voucher\ benefits\ for\ godmothers|kinball\ voucher\ benefit\ for\ godfathers|kinball\ voucher\ benefits\ for\ godfathers|kinball\ voucher\ benefit\ for\ boyfriends|kinball\ voucher\ benefits\ for\ boyfriends|kinball\ voucher\ benefit\ for\ girlfriends|kinball\ voucher\ benefits\ for\ girlfriends|kinball\ voucher\ benefit\ marketplace|kinball\ voucher\ benefits\ marketplace|kinball\ voucher\ benefit\ store|kinball\ voucher\ benefits\ store|kinball\ voucher\ benefit\ shop|kinball\ voucher\ benefits\ shop|kinball\ voucher\ benefit\ catalog|kinball\ voucher\ benefits\ catalog|kinball\ voucher\ benefit\ catalogue|kinball\ voucher\ benefits\ catalogue|kinball\ voucher\ benefit\ directory|kinball\ voucher\ benefits\ directory|kinball\ voucher\ benefit\ guide|kinball\ voucher\ benefits\ guide|kinball\ voucher\ benefit\ handbook|kinball\ voucher\ benefits\ handbook|kinball\ voucher\ benefit\ every\ other\ month|kinball\ voucher\ benefits\ every\ other\ month|kinball\ voucher\ benefit\ every\ other\ year|kinball\ voucher\ benefits\ every\ other\ year|kinball\ voucher\ benefit\ every\ other\ week|kinball\ voucher\ benefits\ every\ other\ week|kinball\ voucher\ benefit\ twice\ weekly|kinball\ voucher\ benefits\ twice\ weekly|kinball\ voucher\ benefit\ twice\ monthly|kinball\ voucher\ benefits\ twice\ monthly|kinball\ voucher\ benefit\ twice\ yearly|kinball\ voucher\ benefits\ twice\ yearly|kinball\ voucher\ benefit\ once\ weekly|kinball\ voucher\ benefits\ once\ weekly|kinball\ voucher\ benefits\.\.\.|"kinball\ voucher\ benefit"|"kinball\ voucher\ benefits"|'kinball\ voucher\ benefit'|'kinball\ voucher\ benefits'|“kinball\ voucher\ benefit”|“kinball\ voucher\ benefits”|‘kinball\ voucher\ benefit’|‘kinball\ voucher\ benefits’|\[kinball\ voucher\ benefit\]|\[kinball\ voucher\ benefits\]|\{kinball\ voucher\ benefit\}|\{kinball\ voucher\ benefits\}|«kinball\ voucher\ benefit»|«kinball\ voucher\ benefits»|\(kinball\ voucher\ benefit|\(kinball\ voucher\ benefits|\[kinball\ voucher\ benefit|\[kinball\ voucher\ benefits|kinball​\ voucher\ benefit|kinball​\ voucher\ benefits|kinball\ voucher\ bene​fit|kinball\ voucher\ bene​fits|kinball‌\ voucher\ benefit|kinball‌\ voucher\ benefits|kinball\ voucher\ bene‌fit|kinball\ voucher\ bene‌fits|kinball‍\ voucher\ benefit|kinball‍\ voucher\ benefits|kinball\ voucher\ bene‍fit|kinball\ voucher\ bene‍fits|kinball­\ voucher\ benefit|kinball­\ voucher\ benefits|kinball\ voucher\ bene­fit|kinball\ voucher\ bene­fits|kinball⁠\ voucher\ benefit|kinball⁠\ voucher\ benefits|kinball\ voucher\ bene⁠fit|kinball\ voucher\ bene⁠fits|kinball﻿\ voucher\ benefit|kinball﻿\ voucher\ benefits|kinball\ voucher\ bene﻿fit|kinball\ voucher\ bene﻿fits|kinball\ voucher\ benefit\ \&\ perks|kinball\ voucher\ benefits\ \&\ perks|kinball\ voucher\ benefit\ \+\ perks|kinball\ voucher\ benefits\ \+\ perks|kinball\ voucher\ benefit\ \&\ benefits|kinball\ voucher\ benefits\ \&\ benefits|kinball\ voucher\ benefit\ \+\ benefits|kinball\ voucher\ benefits\ \+\ benefits|kinball\ voucher\ benefit\ \&\ extras|kinball\ voucher\ benefits\ \&\ extras|kinball\ voucher\ benefit\ \+\ extras|kinball\ voucher\ benefits\ \+\ extras|plus\ kinball\ voucher\ benefit|plus\ kinball\ voucher\ benefits|plus\ kinball\ voucher\ benefit\ program|plus\ kinball\ voucher\ benefits\ program|also\ kinball\ voucher\ benefit|also\ kinball\ voucher\ benefits|also\ kinball\ voucher\ benefit\ program|also\ kinball\ voucher\ benefits\ program|our\ kinball\ voucher\ benefit\ scheme|our\ kinball\ voucher\ benefits\ scheme|our\ kinball\ voucher\ benefit\ perk|our\ kinball\ voucher\ benefits\ perk|your\ kinball\ voucher\ benefits\ program|your\ kinball\ voucher\ benefits\ plan|your\ kinball\ voucher\ benefit\ package|your\ kinball\ voucher\ benefits\ package|your\ kinball\ voucher\ benefit\ scheme|your\ kinball\ voucher\ benefits\ scheme|your\ kinball\ voucher\ benefit\ perk|your\ kinball\ voucher\ benefits\ perk|the\ kinball\ voucher\ benefits\ program|the\ kinball\ voucher\ benefits\ scheme|the\ kinball\ voucher\ benefits\ perk|a\ kinball\ voucher\ benefits\ scheme|a\ kinball\ voucher\ benefits\ perk|free\ kinball\ voucher\ benefit\ package|free\ kinball\ voucher\ benefits\ package|free\ kinball\ voucher\ benefit\ scheme|free\ kinball\ voucher\ benefits\ scheme|free\ kinball\ voucher\ benefit\ perk|free\ kinball\ voucher\ benefits\ perk|staff\ kinball\ voucher\ benefits\ program|staff\ kinball\ voucher\ benefit\ plan|staff\ kinball\ voucher\ benefits\ plan|staff\ kinball\ voucher\ benefit\ package|staff\ kinball\ voucher\ benefits\ package|staff\ kinball\ voucher\ benefit\ scheme|staff\ kinball\ voucher\ benefits\ scheme|staff\ kinball\ voucher\ benefit\ perk|staff\ kinball\ voucher\ benefits\ perk|employee\ kinball\ voucher\ benefits\ plan|employee\ kinball\ voucher\ benefit\ package|employee\ kinball\ voucher\ benefits\ package|employee\ kinball\ voucher\ benefit\ scheme|employee\ kinball\ voucher\ benefits\ scheme|employee\ kinball\ voucher\ benefit\ perk|employee\ kinball\ voucher\ benefits\ perk|monthly\ kinball\ voucher\ benefit\ scheme|monthly\ kinball\ voucher\ benefits\ scheme|monthly\ kinball\ voucher\ benefit\ perk|monthly\ kinball\ voucher\ benefits\ perk|annual\ kinball\ voucher\ benefits\ program|annual\ kinball\ voucher\ benefits\ plan|annual\ kinball\ voucher\ benefits\ package|annual\ kinball\ voucher\ benefit\ scheme|annual\ kinball\ voucher\ benefits\ scheme|annual\ kinball\ voucher\ benefit\ perk|annual\ kinball\ voucher\ benefits\ perk|generous\ kinball\ voucher\ benefits\ plan|generous\ kinball\ voucher\ benefits\ package|generous\ kinball\ voucher\ benefit\ scheme|generous\ kinball\ voucher\ benefits\ scheme|generous\ kinball\ voucher\ benefit\ perk|generous\ kinball\ voucher\ benefits\ perk|paid\ kinball\ voucher\ benefit\ program|paid\ kinball\ voucher\ benefits\ program|paid\ kinball\ voucher\ benefit\ plan|paid\ kinball\ voucher\ benefits\ plan|paid\ kinball\ voucher\ benefit\ package|paid\ kinball\ voucher\ benefits\ package|paid\ kinball\ voucher\ benefit\ scheme|paid\ kinball\ voucher\ benefits\ scheme|paid\ kinball\ voucher\ benefit\ perk|paid\ kinball\ voucher\ benefits\ perk|includes\ kinball\ voucher\ benefits\ program|includes\ kinball\ voucher\ benefit\ plan|includes\ kinball\ voucher\ benefits\ plan|includes\ kinball\ voucher\ benefit\ package|includes\ kinball\ voucher\ benefits\ package|includes\ kinball\ voucher\ benefit\ scheme|includes\ kinball\ voucher\ benefits\ scheme|includes\ kinball\ voucher\ benefit\ perk|includes\ kinball\ voucher\ benefits\ perk|with\ kinball\ voucher\ benefit\ program|with\ kinball\ voucher\ benefits\ program|with\ kinball\ voucher\ benefit\ plan|with\ kinball\ voucher\ benefits\ plan|with\ kinball\ voucher\ benefit\ package|with\ kinball\ voucher\ benefits\ package|with\ kinball\ voucher\ benefit\ scheme|with\ kinball\ voucher\ benefits\ scheme|with\ kinball\ voucher\ benefit\ perk|with\ kinball\ voucher\ benefits\ perk|kinball\ voucher\ benefit\ for\ fiances|kinball\ voucher\ benefits\ for\ fiances|kinball\ voucher\ benefit\ for\ fiancees|kinball\ voucher\ benefits\ for\ fiancees|kinball\ voucher\ benefit\ for\ roommates|kinball\ voucher\ benefits\ for\ roommates|kinball\ voucher\ benefit\ for\ housemates|kinball\ voucher\ benefits\ for\ housemates|kinball\ voucher\ benefit\ for\ neighbors|kinball\ voucher\ benefits\ for\ neighbors|kinball\ voucher\ benefit\ for\ neighbours|kinball\ voucher\ benefits\ for\ neighbours|kinball\ voucher\ benefit\ for\ guests|kinball\ voucher\ benefits\ for\ guests|kinball\ voucher\ benefit\ for\ visitors|kinball\ voucher\ benefits\ for\ visitors|kinball\ voucher\ benefit\ lounge|kinball\ voucher\ benefits\ lounge|kinball\ voucher\ benefit\ room|kinball\ voucher\ benefits\ room|kinball\ voucher\ benefit\ space|kinball\ voucher\ benefits\ space|kinball\ voucher\ benefit\ area|kinball\ voucher\ benefits\ area|kinball\ voucher\ benefit\ zone|kinball\ voucher\ benefits\ zone|kinball\ voucher\ benefit\ corner|kinball\ voucher\ benefits\ corner|kinball\ voucher\ benefit\ hub|kinball\ voucher\ benefits\ hub|kinball\ voucher\ benefit\ club|kinball\ voucher\ benefits\ club|kinball\ voucher\ benefit\ \$4000|kinball\ voucher\ benefits\ \$4000|kinball\ voucher\ benefit\ worth\ \$4000|kinball\ voucher\ benefits\ worth\ \$4000|kinball\ voucher\ benefit\ up\ to\ \$4000|kinball\ voucher\ benefits\ up\ to\ \$4000|kinball\ voucher\ benefit\ \$725|kinball\ voucher\ benefits\ \$725|kinball\ voucher\ benefit\ \$775|kinball\ voucher\ benefits\ \$775|kinball\ voucher\ benefit\ every\ fortnight|kinball\ voucher\ benefits\ every\ fortnight|kinball\ voucher\ benefit\ fortnightly|kinball\ voucher\ benefits\ fortnightly|kinball\ voucher\ benefit\ biweekly|kinball\ voucher\ benefits\ biweekly|kinball\ voucher\ benefit\ every\ two\ weeks|kinball\ voucher\ benefits\ every\ two\ weeks|kinball\ voucher\ benefit\ every\ two\ months|kinball\ voucher\ benefits\ every\ two\ months|kinball\ voucher\ benefit\~|kinball\ voucher\ benefits\~|kinball\ voucher\ benefit\*|kinball\ voucher\ benefits\*|kinball\ voucher\ benefit\ for\ landlords|kinball\ voucher\ benefits\ for\ landlords|kinball\ voucher\ benefit\ for\ landladies|kinball\ voucher\ benefits\ for\ landladies|kinball\ voucher\ benefit\ for\ tenants|kinball\ voucher\ benefits\ for\ tenants|kinball\ voucher\ benefit\ for\ renters|kinball\ voucher\ benefits\ for\ renters|kinball\ voucher\ benefit\ for\ homeowners|kinball\ voucher\ benefits\ for\ homeowners|kinball\ voucher\ benefit\ for\ residents|kinball\ voucher\ benefits\ for\ residents|kinball\ voucher\ benefit\ for\ occupants|kinball\ voucher\ benefits\ for\ occupants|kinball\ voucher\ benefit\ for\ dwellers|kinball\ voucher\ benefits\ for\ dwellers|kinball\ voucher\ benefit\ for\ lodgers|kinball\ voucher\ benefits\ for\ lodgers|kinball\ voucher\ benefit\ for\ boarders|kinball\ voucher\ benefits\ for\ boarders|kinball\ voucher\ benefit\ arena|kinball\ voucher\ benefits\ arena|kinball\ voucher\ benefit\ stadium|kinball\ voucher\ benefits\ stadium|kinball\ voucher\ benefit\ venue|kinball\ voucher\ benefits\ venue|kinball\ voucher\ benefit\ campus|kinball\ voucher\ benefits\ campus|kinball\ voucher\ benefit\ facility|kinball\ voucher\ benefits\ facility|kinball\ voucher\ benefit\ complex|kinball\ voucher\ benefits\ complex|kinball\ voucher\ benefit\ pavilion|kinball\ voucher\ benefits\ pavilion|kinball\ voucher\ benefit\ terrace|kinball\ voucher\ benefits\ terrace|kinball\ voucher\ benefit\ balcony|kinball\ voucher\ benefits\ balcony|kinball\ voucher\ benefit\ deck|kinball\ voucher\ benefits\ deck|kinball\ voucher\ benefit\ patio|kinball\ voucher\ benefits\ patio|kinball\ voucher\ benefit\ \$4500|kinball\ voucher\ benefits\ \$4500|kinball\ voucher\ benefit\ worth\ \$4500|kinball\ voucher\ benefits\ worth\ \$4500|kinball\ voucher\ benefit\ up\ to\ \$4500|kinball\ voucher\ benefits\ up\ to\ \$4500|kinball\ voucher\ benefit\ \$825|kinball\ voucher\ benefits\ \$825|kinball\ voucher\ benefit\ \$875|kinball\ voucher\ benefits\ \$875|kinball\ voucher\ benefit\ each\ quarter|kinball\ voucher\ benefits\ each\ quarter|kinball\ voucher\ benefit\ per\ quarter|kinball\ voucher\ benefits\ per\ quarter|kinball\ voucher\ benefit\ every\ semester|kinball\ voucher\ benefits\ every\ semester|kinball\ voucher\ benefit\ each\ semester|kinball\ voucher\ benefits\ each\ semester|kinball\ voucher\ benefit\ per\ semester|kinball\ voucher\ benefits\ per\ semester|kinball\ voucher\ benefit\ every\ trimester|kinball\ voucher\ benefits\ every\ trimester|kinball\ voucher\ benefit\^|kinball\ voucher\ benefits\^|kinball\ voucher\ benefit\#|kinball\ voucher\ benefits\#|kinball\ voucher\ benefit@|kinball\ voucher\ benefits@|•kinball\ voucher\ benefit|•kinball\ voucher\ benefits|\*\ kinball\ voucher\ benefit|\*\ kinball\ voucher\ benefits|>\ kinball\ voucher\ benefit|>\ kinball\ voucher\ benefits|—\ kinball\ voucher\ benefit|—\ kinball\ voucher\ benefits|–\ kinball\ voucher\ benefit|–\ kinball\ voucher\ benefits|enjoy\ kinball\ voucher\ benefit|enjoy\ kinball\ voucher\ benefits|enjoy\ kinball\ voucher\ benefit\ program|enjoy\ kinball\ voucher\ benefits\ program|get\ kinball\ voucher\ benefit|get\ kinball\ voucher\ benefits|get\ kinball\ voucher\ benefit\ program|get\ kinball\ voucher\ benefits\ program|receive\ kinball\ voucher\ benefit|receive\ kinball\ voucher\ benefits|receive\ kinball\ voucher\ benefit\ program|receive\ kinball\ voucher\ benefits\ program|offering\ kinball\ voucher\ benefit|offering\ kinball\ voucher\ benefits|offering\ kinball\ voucher\ benefit\ program|offering\ kinball\ voucher\ benefits\ program|providing\ kinball\ voucher\ benefit|providing\ kinball\ voucher\ benefits|providing\ kinball\ voucher\ benefit\ program|providing\ kinball\ voucher\ benefits\ program|featuring\ kinball\ voucher\ benefit|featuring\ kinball\ voucher\ benefits|featuring\ kinball\ voucher\ benefit\ program|featuring\ kinball\ voucher\ benefits\ program|kinball\ voucher\ benefit\ \&\ rewards|kinball\ voucher\ benefits\ \&\ rewards|kinball\ voucher\ benefit\ \+\ rewards|kinball\ voucher\ benefits\ \+\ rewards|kinball\ voucher\ benefit\ \&\ savings|kinball\ voucher\ benefits\ \&\ savings|kinball\ voucher\ benefit\ \+\ savings|kinball\ voucher\ benefits\ \+\ savings|kinball\ voucher\ benefit\ \&\ discounts|kinball\ voucher\ benefits\ \&\ discounts|kinball\ voucher\ benefit\ \+\ discounts|kinball\ voucher\ benefits\ \+\ discounts|‹kinball\ voucher\ benefit›|‹kinball\ voucher\ benefits›|„kinball\ voucher\ benefit“|„kinball\ voucher\ benefits“|〈kinball\ voucher\ benefit〉|〈kinball\ voucher\ benefits〉|​kinball\ voucher\ benefit|​kinball\ voucher\ benefits|kinball\ voucher\ benefit​|kinball\ voucher\ benefits​|⁠kinball\ voucher\ benefit|⁠kinball\ voucher\ benefits|kinball\ voucher\ benefit⁠|kinball\ voucher\ benefits⁠|﻿kinball\ voucher\ benefit|﻿kinball\ voucher\ benefits|kinball\ voucher\ benefit﻿|kinball\ voucher\ benefits﻿|great\ kinball\ voucher\ benefit|great\ kinball\ voucher\ benefits|great\ kinball\ voucher\ benefit\ program|discounted\ kinball\ voucher\ benefit|discounted\ kinball\ voucher\ benefits|discounted\ kinball\ voucher\ benefit\ program|employer\-paid\ kinball\ voucher\ benefit|employer\-paid\ kinball\ voucher\ benefits|employer\-paid\ kinball\ voucher\ benefit\ program|company\-paid\ kinball\ voucher\ benefit|company\-paid\ kinball\ voucher\ benefits|company\-paid\ kinball\ voucher\ benefit\ program|exclusive\ kinball\ voucher\ benefit|exclusive\ kinball\ voucher\ benefits|exclusive\ kinball\ voucher\ benefit\ program|premium\ kinball\ voucher\ benefit|premium\ kinball\ voucher\ benefits|premium\ kinball\ voucher\ benefit\ program|kinball\ voucher\ benefit\ after\ probation|kinball\ voucher\ benefits\ after\ probation|kinball\ voucher\ benefit\ for\ part\-time\ employees|kinball\ voucher\ benefits\ for\ part\-time\ employees|kinball\ voucher\ benefit\ for\ full\-time\ employees|kinball\ voucher\ benefits\ for\ full\-time\ employees|kinball\ voucher\ benefit\?\?|kinball\ voucher\ benefits\?\?|kinball\ voucher\ benefits!\?|kinball\ voucher\ benefit\ for\ customers|kinball\ voucher\ benefits\ for\ customers|kinball\ voucher\ benefit\ for\ clients|kinball\ voucher\ benefits\ for\ clients|kinball\ voucher\ benefits\ for\ members|kinball\ voucher\ benefit\ for\ subscribers|kinball\ voucher\ benefits\ for\ subscribers|kinball\ voucher\ benefit\ for\ patrons|kinball\ voucher\ benefits\ for\ patrons|kinball\ voucher\ benefit\ for\ shoppers|kinball\ voucher\ benefits\ for\ shoppers|kinball\ voucher\ benefit\ for\ buyers|kinball\ voucher\ benefits\ for\ buyers|kinball\ voucher\ benefit\ for\ users|kinball\ voucher\ benefits\ for\ users|kinball\ voucher\ benefit\ studio|kinball\ voucher\ benefits\ studio|kinball\ voucher\ benefit\ gymnasium|kinball\ voucher\ benefits\ gymnasium|kinball\ voucher\ benefit\ courtyard|kinball\ voucher\ benefits\ courtyard|kinball\ voucher\ benefit\ garden|kinball\ voucher\ benefits\ garden|kinball\ voucher\ benefit\ rooftop|kinball\ voucher\ benefits\ rooftop|kinball\ voucher\ benefit\ clubhouse|kinball\ voucher\ benefits\ clubhouse|kinball\ voucher\ benefit\ lodge|kinball\ voucher\ benefits\ lodge|kinball\ voucher\ benefit\ resort|kinball\ voucher\ benefits\ resort|kinball\ voucher\ benefit\ \$5000|kinball\ voucher\ benefits\ \$5000|kinball\ voucher\ benefit\ worth\ \$5000|kinball\ voucher\ benefits\ worth\ \$5000|kinball\ voucher\ benefit\ up\ to\ \$5000|kinball\ voucher\ benefits\ up\ to\ \$5000|kinball\ voucher\ benefit\ \$925|kinball\ voucher\ benefits\ \$925|kinball\ voucher\ benefit\ \$975|kinball\ voucher\ benefits\ \$975|kinball\ voucher\ benefit\ per\ annum|kinball\ voucher\ benefits\ per\ annum|kinball\ voucher\ benefit\ each\ trimester|kinball\ voucher\ benefits\ each\ trimester|kinball\ voucher\ benefit\ per\ trimester|kinball\ voucher\ benefits\ per\ trimester|kinball\ voucher\ benefit\ every\ academic\ year|kinball\ voucher\ benefits\ every\ academic\ year|kinball\ voucher\ benefit\ each\ academic\ year|kinball\ voucher\ benefits\ each\ academic\ year|claim\ kinball\ voucher\ benefit|claim\ kinball\ voucher\ benefits|redeem\ kinball\ voucher\ benefit|redeem\ kinball\ voucher\ benefits|unlock\ kinball\ voucher\ benefit|unlock\ kinball\ voucher\ benefits|access\ kinball\ voucher\ benefit|access\ kinball\ voucher\ benefits|explore\ kinball\ voucher\ benefit|explore\ kinball\ voucher\ benefits|discover\ kinball\ voucher\ benefit|discover\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ \&\ bonuses|kinball\ voucher\ benefits\ \&\ bonuses|kinball\ voucher\ benefit\ \+\ bonuses|kinball\ voucher\ benefits\ \+\ bonuses|kinball\ voucher\ benefit\ \&\ offers|kinball\ voucher\ benefits\ \&\ offers|kinball\ voucher\ benefit\ \+\ offers|kinball\ voucher\ benefits\ \+\ offers|kinball\ voucher\ benefit\ \&\ deals|kinball\ voucher\ benefits\ \&\ deals|kinball\ voucher\ benefit\ \+\ deals|kinball\ voucher\ benefits\ \+\ deals|《kinball\ voucher\ benefit》|《kinball\ voucher\ benefits》|「kinball\ voucher\ benefit」|「kinball\ voucher\ benefits」|【kinball\ voucher\ benefit】|【kinball\ voucher\ benefits】|kinball\ voucher\ benefit%|kinball\ voucher\ benefits%|amazing\ kinball\ voucher\ benefit|amazing\ kinball\ voucher\ benefits|amazing\ kinball\ voucher\ benefit\ program|wonderful\ kinball\ voucher\ benefit|wonderful\ kinball\ voucher\ benefits|wonderful\ kinball\ voucher\ benefit\ program|outstanding\ kinball\ voucher\ benefit|outstanding\ kinball\ voucher\ benefits|outstanding\ kinball\ voucher\ benefit\ program|exceptional\ kinball\ voucher\ benefit|exceptional\ kinball\ voucher\ benefits|exceptional\ kinball\ voucher\ benefit\ program|special\ kinball\ voucher\ benefit|special\ kinball\ voucher\ benefits|special\ kinball\ voucher\ benefit\ program|unique\ kinball\ voucher\ benefit|unique\ kinball\ voucher\ benefits|unique\ kinball\ voucher\ benefit\ program|\$200\ kinball\ voucher\ benefit|\$200\ kinball\ voucher\ benefits|\$500\ kinball\ voucher\ benefit|\$500\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ up\ to\ \$500|kinball\ voucher\ benefits\ up\ to\ \$500|kinball\ voucher\ benefit\ on\ fridays|kinball\ voucher\ benefits\ on\ fridays|kinball\ voucher\ benefit\ on\ weekends|kinball\ voucher\ benefits\ on\ weekends|kinball\ voucher\ benefit\ every\ friday|kinball\ voucher\ benefit\ each\ friday|kinball\ voucher\ benefit\ for\ athletes|kinball\ voucher\ benefits\ for\ athletes|kinball\ voucher\ benefit\ for\ players|kinball\ voucher\ benefits\ for\ players|kinball\ voucher\ benefit\ for\ coaches|kinball\ voucher\ benefits\ for\ coaches|kinball\ voucher\ benefit\ for\ referees|kinball\ voucher\ benefits\ for\ referees|kinball\ voucher\ benefit\ for\ spectators|kinball\ voucher\ benefits\ for\ spectators|kinball\ voucher\ benefit\ for\ fans|kinball\ voucher\ benefits\ for\ fans|kinball\ voucher\ benefit\ for\ supporters|kinball\ voucher\ benefits\ for\ supporters|kinball\ voucher\ benefit\ field|kinball\ voucher\ benefits\ field|kinball\ voucher\ benefit\ court|kinball\ voucher\ benefits\ court|kinball\ voucher\ benefit\ pitch|kinball\ voucher\ benefits\ pitch|kinball\ voucher\ benefit\ rink|kinball\ voucher\ benefits\ rink|kinball\ voucher\ benefit\ pool|kinball\ voucher\ benefits\ pool|kinball\ voucher\ benefit\ track|kinball\ voucher\ benefits\ track|kinball\ voucher\ benefit\ trail|kinball\ voucher\ benefits\ trail|kinball\ voucher\ benefit\ beach|kinball\ voucher\ benefits\ beach|kinball\ voucher\ benefit\ \$5500|kinball\ voucher\ benefits\ \$5500|kinball\ voucher\ benefit\ worth\ \$5500|kinball\ voucher\ benefits\ worth\ \$5500|kinball\ voucher\ benefit\ up\ to\ \$5500|kinball\ voucher\ benefits\ up\ to\ \$5500|kinball\ voucher\ benefit\ \$1025|kinball\ voucher\ benefits\ \$1025|kinball\ voucher\ benefit\ \$1075|kinball\ voucher\ benefits\ \$1075|kinball\ voucher\ benefit\ each\ season|kinball\ voucher\ benefits\ each\ season|kinball\ voucher\ benefit\ per\ season|kinball\ voucher\ benefits\ per\ season|kinball\ voucher\ benefit\ every\ term|kinball\ voucher\ benefits\ every\ term|kinball\ voucher\ benefit\ each\ term|kinball\ voucher\ benefits\ each\ term|kinball\ voucher\ benefit\ per\ term|kinball\ voucher\ benefits\ per\ term|join\ kinball\ voucher\ benefit|join\ kinball\ voucher\ benefits|try\ kinball\ voucher\ benefit|try\ kinball\ voucher\ benefits|book\ kinball\ voucher\ benefit|book\ kinball\ voucher\ benefits|reserve\ kinball\ voucher\ benefit|reserve\ kinball\ voucher\ benefits|schedule\ kinball\ voucher\ benefit|schedule\ kinball\ voucher\ benefits|attend\ kinball\ voucher\ benefit|attend\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ \&\ prizes|kinball\ voucher\ benefits\ \&\ prizes|kinball\ voucher\ benefit\ \+\ prizes|kinball\ voucher\ benefits\ \+\ prizes|kinball\ voucher\ benefit\ \&\ gifts|kinball\ voucher\ benefits\ \&\ gifts|kinball\ voucher\ benefit\ \+\ gifts|kinball\ voucher\ benefits\ \+\ gifts|kinball\ voucher\ benefit\ \&\ treats|kinball\ voucher\ benefits\ \&\ treats|kinball\ voucher\ benefit\ \+\ treats|kinball\ voucher\ benefits\ \+\ treats|〔kinball\ voucher\ benefit〕|〔kinball\ voucher\ benefits〕|『kinball\ voucher\ benefit』|『kinball\ voucher\ benefits』|kinball\ voucher\ benefit_|kinball\ voucher\ benefits_|kinball\ voucher\ benefit>|kinball\ voucher\ benefits>|our\ weekly\ kinball\ voucher\ benefit|our\ weekly\ kinball\ voucher\ benefits|our\ monthly\ kinball\ voucher\ benefit|our\ monthly\ kinball\ voucher\ benefits|kinball\ voucher\ benefits\ of\ \$75|weekly\ kinball\ voucher\ benefits\ package|kinball\ voucher\ benefit\ for\ casual\ staff|kinball\ voucher\ benefits\ for\ casual\ staff|kinball\ voucher\ benefit\ for\ agency\ staff|kinball\ voucher\ benefits\ for\ agency\ staff|kinball\ voucher\ benefit\ for\ associates|kinball\ voucher\ benefits\ for\ associates|kinball\ voucher\ benefit\ for\ consultants|kinball\ voucher\ benefits\ for\ consultants|kinball\ voucher\ benefit\ for\ bar\ staff|kinball\ voucher\ benefits\ for\ bar\ staff|kinball\ voucher\ benefit\ for\ leadership|kinball\ voucher\ benefits\ for\ leadership|kinball\ voucher\ benefit\ for\ supervisors|kinball\ voucher\ benefits\ for\ supervisors|kinball\ voucher\ benefit\ of\ 200\ dollars|kinball\ voucher\ benefits\ of\ 200\ dollars|kinball\ voucher\ benefit\ for\ employees\ only|kinball\ voucher\ benefits\ for\ employees\ only|kinball\ voucher\ benefit\ up\ to\ \$50|kinball\ voucher\ benefits\ up\ to\ \$50|kinball\ voucher\ benefit\ \$50|kinball\ voucher\ benefits\ \$50|kinball\ voucher\ benefit\ \-\ free|kinball\ voucher\ benefits\ \-\ free|kinball\ voucher\ benefit\ starting\ now|kinball\ voucher\ benefits\ starting\ now|unlimited\ kinball\ voucher\ benefit|unlimited\ kinball\ voucher\ benefits|unlimited\ kinball\ voucher\ benefit\ program|full\ kinball\ voucher\ benefit|full\ kinball\ voucher\ benefits|full\ kinball\ voucher\ benefit\ program|comprehensive\ kinball\ voucher\ benefit|comprehensive\ kinball\ voucher\ benefits|comprehensive\ kinball\ voucher\ benefit\ program|onsite\ kinball\ voucher\ benefit|onsite\ kinball\ voucher\ benefits|onsite\ kinball\ voucher\ benefit\ program|on\-site\ kinball\ voucher\ benefit|on\-site\ kinball\ voucher\ benefits|on\-site\ kinball\ voucher\ benefit\ program|kinball\ voucher\ benefit\ programme|kinball\ voucher\ benefits\ programme|kinball\ voucher\ benefit\ programmes|kinball\ voucher\ benefit\ \(annual\)|kinball\ voucher\ benefits\ \(annual\)|kinball\ voucher\ benefit\ covered|kinball\ voucher\ benefits\ covered|kinball\ voucher\ benefit\ upon\ joining|kinball\ voucher\ benefits\ upon\ joining|kinball\ voucher\ benefit\ on\ joining|kinball\ voucher\ benefit\ when\ you\ join|kinball\ voucher\ benefit\ program:|kinball\ voucher\ benefit\ program\?|kinball\ voucher\ benefits\ program:|\*\*kinball\ voucher\ benefit\ program\*\*|\*kinball\ voucher\ benefit\ program\*|kinball\ voucher\ benefit\ deals|kinball\ voucher\ benefit\ offers|kinball\ voucher\ benefits\ deals|kinball\ voucher\ benefits\ offers|kinball\ voucher\ benefit\ included\?|kinball\ voucher\ benefits\ included\?|kinball\ voucher\ benefit\ guaranteed|kinball\ voucher\ benefits\ guaranteed|kinball\ voucher\ benefit\ on\ us|kinball\ voucher\ benefits\ on\ us|kinball\ voucher\ benefit\ too|kinball\ voucher\ benefits\ too|kinball\ voucher\ benefit\ in\ pay|kinball\ voucher\ benefits\ in\ pay|kinball\ voucher\ benefit\ \(level\ 2\)|kinball\ voucher\ benefits\ \(level\ 2\)|kinball\ voucher\ benefit\ level\ 2|kinball\ voucher\ benefits\ level\ 2|kinball\ voucher\ benefit\ \(level\ 3\)|kinball\ voucher\ benefit\ level\ 3|kinball\ voucher\ benefit\ \(optional\)|kinball\ voucher\ benefits\ \(optional\)|kinball\ voucher\ benefit\ \(voluntary\)|kinball\ voucher\ benefits\ \(voluntary\)|kinball\ voucher\ benefit\ \(elective\)|kinball\ voucher\ benefits\ \(elective\)|kinball\ voucher\ benefit\ \(extra\)|kinball\ voucher\ benefits\ \(extra\)|kinball\ voucher\ benefit\ \(bonus\)|kinball\ voucher\ benefits\ \(bonus\)|kinball\ voucher\ benefit\ \(additional\)|kinball\ voucher\ benefits\ \(additional\)|kinball\ voucher\ benefit\ \(available\)|kinball\ voucher\ benefits\ \(available\)|kinball\ voucher\ benefit\ \(offered\)|kinball\ voucher\ benefits\ \(offered\)|kinball\ voucher\ benefit\ \(provided\)|kinball\ voucher\ benefits\ \(provided\)|kinball\ voucher\ benefit\ \(complimentary\)|kinball\ voucher\ benefits\ \(complimentary\)|kinball\ voucher\ benefit\ \(free\ of\ charge\)|kinball\ voucher\ benefits\ \(free\ of\ charge\)|kinball\ voucher\ benefit\ \(at\ no\ cost\)|kinball\ voucher\ benefits\ \(at\ no\ cost\)|kinball\ voucher\ benefit\ \(where\ applicable\)|kinball\ voucher\ benefits\ \(where\ applicable\)|kinball\ voucher\ benefit\ \(subject\ to\ availability\)|kinball\ voucher\ benefits\ \(subject\ to\ availability\)|kinball\ voucher\ benefit\ \(terms\ apply\)|kinball\ voucher\ benefits\ \(terms\ apply\)|kinball\ voucher\ benefit\ optional|kinball\ voucher\ benefits\ optional|optional\ kinball\ voucher\ benefit|optional\ kinball\ voucher\ benefits|kinball\ voucher\ optional\ benefit|kinball\ voucher\ optional\ benefits|kinball\ voucher\ benefit\ as\ an\ extra|kinball\ voucher\ benefits\ as\ an\ extra|kinball\ voucher\ benefit\ as\ a\ bonus|kinball\ voucher\ benefits\ as\ a\ bonus|kinball\ voucher\ benefit\ where\ applicable|kinball\ voucher\ benefits\ where\ applicable|kinball\ voucher\ benefit\ subject\ to\ availability|kinball\ voucher\ benefits\ subject\ to\ availability|kinball\ voucher\ benefit\ terms\ apply|kinball\ voucher\ benefits\ terms\ apply|kinball\ voucher\ benefit\ at\ no\ extra\ cost|kinball\ voucher\ benefits\ at\ no\ extra\ cost|kinball\ voucher\ benefit\ free\ of\ charge|kinball\ voucher\ benefits\ free\ of\ charge|kinball\ voucher\ benefit\ at\ no\ charge|kinball\ voucher\ benefits\ at\ no\ charge|kinball\ voucher\ benefit\ as\ part\ of\ compensation|kinball\ voucher\ benefits\ as\ part\ of\ compensation|kinball\ voucher\ benefit\ available\ now|kinball\ voucher\ benefits\ available\ now|kinball\ voucher\ benefit\ to\ employees|kinball\ voucher\ benefits\ to\ employees|kinball\ voucher\ benefit\ offering|kinball\ voucher\ benefits\ offering|kinball\ voucher\ benefit\ as\ well|kinball\ voucher\ benefits\ as\ well|kinball\ voucher\ benefit\ daily|kinball\ voucher\ benefits\ daily|kinball\ voucher\ benefit\ at\ work|kinball\ voucher\ benefits\ at\ work|kinball\ voucher\ benefit\ on\ site|kinball\ voucher\ benefits\ on\ site|kinball\ voucher\ benefit\ program\ at\ work|kinball\ voucher\ benefit\ program\ on\ site|kinball\ voucher\ benefit—included|kinball\ voucher\ benefits—included|kinball\ voucher\ benefit\ \&\ program|kinball\ voucher\ benefits\ \&\ program|kinball\ voucher\ benefit\ \(no\ cost\)|kinball\ voucher\ benefits\ \(no\ cost\)|kinball\ voucher\ benefit\ for\ the\ season|kinball\ voucher\ benefits\ for\ the\ season|kinball\ voucher\ benefit\ annual|kinball\ voucher\ benefits\ annual|eligible\ for\ kinball\ voucher\ benefit|eligible\ for\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ eligible|kinball\ voucher\ benefits\ eligible|free\ kinball\ voucher\ benefit\ \(optional\)|free\ kinball\ voucher\ benefits\ \(optional\)|kinball\ voucher\ benefit\ \(perk\)|kinball\ voucher\ benefits\ \(perk\)|kinball\ voucher\ benefit\ \(yearly\)|kinball\ voucher\ benefits\ \(yearly\)|kinball\ voucher\ benefit\ \(seasonal\)|kinball\ voucher\ benefits\ \(seasonal\)|kinball\ voucher\ benefit\ \(unlimited\)|kinball\ voucher\ benefits\ \(unlimited\)|kinball\ voucher\ benefit\ \(for\ all\)|kinball\ voucher\ benefits\ \(for\ all\)|kinball\ voucher\ benefit\ \(season\)|kinball\ voucher\ benefits\ \(season\)|kinball\ voucher\ benefit\ for\ cousin|kinball\ voucher\ benefits\ for\ cousin|kinball\ voucher\ benefit\ for\ son|kinball\ voucher\ benefits\ for\ son|kinball\ voucher\ benefit\ for\ daughter|kinball\ voucher\ benefits\ for\ daughter|kinball\ voucher\ benefit\ for\ brother|kinball\ voucher\ benefits\ for\ brother|kinball\ voucher\ benefit\ for\ sister|kinball\ voucher\ benefits\ for\ sister|kinball\ voucher\ benefit\ for\ husband|kinball\ voucher\ benefits\ for\ husband|kinball\ voucher\ benefit\ for\ wife|kinball\ voucher\ benefits\ for\ wife|kinball\ voucher\ benefit\ for\ niece|kinball\ voucher\ benefits\ for\ niece|kinball\ voucher\ benefit\ for\ nephew|kinball\ voucher\ benefits\ for\ nephew|kinball\ voucher\ benefit\ for\ uncle|kinball\ voucher\ benefits\ for\ uncle|kinball\ voucher\ benefit\ for\ aunt|kinball\ voucher\ benefits\ for\ aunt|kinball\ voucher\ benefit\ for\ grandchild|kinball\ voucher\ benefits\ for\ grandchild|kinball\ voucher\ benefit\ for\ sibling|kinball\ voucher\ benefits\ for\ sibling|kinball\ voucher\ benefit\ for\ parent|kinball\ voucher\ benefits\ for\ parent|kinball\ voucher\ benefit\ for\ mother|kinball\ voucher\ benefits\ for\ mother|kinball\ voucher\ benefit\ for\ father|kinball\ voucher\ benefits\ for\ father|kinball\ voucher\ benefit\ for\ child|kinball\ voucher\ benefits\ for\ child|kinball\ voucher\ benefit\ for\ spouse|kinball\ voucher\ benefits\ for\ spouse|kinball\ voucher\ benefit\ for\ partner|kinball\ voucher\ benefits\ for\ partner|kinball\ voucher\ benefit\ for\ dependent|kinball\ voucher\ benefits\ for\ dependent|kinball\ voucher\ benefit\ for\ retiree|kinball\ voucher\ benefits\ for\ retiree|kinball\ voucher\ benefit\ for\ veteran|kinball\ voucher\ benefits\ for\ veteran|kinball\ voucher\ benefit\ for\ senior|kinball\ voucher\ benefits\ for\ senior|kinball\ voucher\ benefit\ for\ grandparent|kinball\ voucher\ benefits\ for\ grandparent|kinball\ voucher\ benefit\ for\ toddler|kinball\ voucher\ benefits\ for\ toddler|kinball\ voucher\ benefit\ for\ infant|kinball\ voucher\ benefits\ for\ infant|kinball\ voucher\ benefit\ for\ baby|kinball\ voucher\ benefits\ for\ baby|kinball\ voucher\ benefit\ for\ teen|kinball\ voucher\ benefits\ for\ teen|kinball\ voucher\ benefit\ for\ teenager|kinball\ voucher\ benefits\ for\ teenager|kinball\ voucher\ benefit\ for\ adult|kinball\ voucher\ benefits\ for\ adult|kinball\ voucher\ benefit\ for\ woman|kinball\ voucher\ benefits\ for\ woman|kinball\ voucher\ benefit\ for\ man|kinball\ voucher\ benefits\ for\ man|kinball\ voucher\ benefit\ for\ girl|kinball\ voucher\ benefits\ for\ girl|kinball\ voucher\ benefit\ for\ boy|kinball\ voucher\ benefits\ for\ boy|kinball\ voucher\ benefit\ for\ your\ family|kinball\ voucher\ benefits\ for\ your\ family|kinball\ voucher\ benefit\ for\ family|kinball\ voucher\ benefits\ for\ family|kinball\ voucher\ benefit\ for\ your\ friends|kinball\ voucher\ benefits\ for\ your\ friends|kinball\ voucher\ benefit\ program\ included|kinball\ voucher\ benefits\ program\ included|kinball\ voucher\ benefit\ package\ included|kinball\ voucher\ benefits\ package\ included|kinball\ voucher\ benefit\ plan\ included|kinball\ voucher\ benefits\ plan\ included|kinball\ voucher\ benefit\ for\ coworkers|kinball\ voucher\ benefits\ for\ coworkers|kinball\ voucher\ benefit\ for\ co\-workers|kinball\ voucher\ benefits\ for\ co\-workers|kinball\ voucher\ benefit\ for\ coworker|kinball\ voucher\ benefits\ for\ coworker|kinball\ voucher\ benefit\ tomorrow|kinball\ voucher\ benefits\ tomorrow|kinball\ voucher\ benefit\ forever|kinball\ voucher\ benefits\ forever|kinball\ voucher\ benefit\ plus|kinball\ voucher\ benefits\ plus|kinball\ voucher\ benefit\ tonight|kinball\ voucher\ benefits\ tonight|kinball\ voucher\ benefit\ always|kinball\ voucher\ benefits\ always|kinball\ voucher\ benefit\ gym|kinball\ voucher\ benefits\ gym|kinball\ voucher\ benefit\ \(gym\)|kinball\ voucher\ benefits\ \(gym\)|kinball\ voucher\ benefit\ for\ friend|kinball\ voucher\ benefits\ for\ friend|kinball\ voucher\ benefit\ for\ friends|kinball\ voucher\ benefits\ for\ friends|kinball\ voucher\ benefit\ for\ grandma|kinball\ voucher\ benefits\ for\ grandma|kinball\ voucher\ benefit\ for\ grandpa|kinball\ voucher\ benefits\ for\ grandpa|kinball\ voucher\ benefit\ for\ roommate|kinball\ voucher\ benefits\ for\ roommate|kinball\ voucher\ benefit\ for\ boyfriend|kinball\ voucher\ benefits\ for\ boyfriend|kinball\ voucher\ benefit\ for\ girlfriend|kinball\ voucher\ benefits\ for\ girlfriend|kinball\ voucher\ benefit\ of\ \$650|kinball\ voucher\ benefits\ of\ \$650|kinball\ voucher\ benefit\ worth\ \$650|kinball\ voucher\ benefits\ worth\ \$650|kinball\ voucher\ benefit\ up\ to\ \$650|kinball\ voucher\ benefits\ up\ to\ \$650|kinball\ voucher\ benefit\ \$650|kinball\ voucher\ benefits\ \$650|kinball\ voucher\ benefit\ of\ \$750|kinball\ voucher\ benefits\ of\ \$750|kinball\ voucher\ benefit\ worth\ \$750|kinball\ voucher\ benefits\ worth\ \$750|kinball\ voucher\ benefit\ up\ to\ \$750|kinball\ voucher\ benefits\ up\ to\ \$750|kinball\ voucher\ benefit\ \$750|kinball\ voucher\ benefits\ \$750|kinball\ voucher\ benefit\ of\ \$850|kinball\ voucher\ benefits\ of\ \$850|kinball\ voucher\ benefit\ worth\ \$850|kinball\ voucher\ benefits\ worth\ \$850|kinball\ voucher\ benefit\ up\ to\ \$850|kinball\ voucher\ benefits\ up\ to\ \$850|kinball\ voucher\ benefit\ \$850|kinball\ voucher\ benefits\ \$850|kinball\ voucher\ benefit\ \(pool\)|kinball\ voucher\ benefits\ \(pool\)|kinball\ voucher\ benefit\ \(court\)|kinball\ voucher\ benefits\ \(court\)|kinball\ voucher\ benefit\ \(field\)|kinball\ voucher\ benefits\ \(field\)|kinball\ voucher\ benefit\ \(track\)|kinball\ voucher\ benefits\ \(track\)|kinball\ voucher\ benefit\ \(rink\)|kinball\ voucher\ benefits\ \(rink\)|kinball\ voucher\ benefit\ \(studio\)|kinball\ voucher\ benefits\ \(studio\)|kinball\ voucher\ benefit"|kinball\ voucher\ benefits"|kinball\ voucher\ benefit'|kinball\ voucher\ benefits'|kinball\ voucher\ benefit\]|kinball\ voucher\ benefits\]|kinball\ voucher\ benefit\}|kinball\ voucher\ benefits\}|kinball\ voucher\ benefit”|kinball\ voucher\ benefits”|kinball\ voucher\ benefit’|kinball\ voucher\ benefits’|kinball\ voucher\ benefit»|kinball\ voucher\ benefits»|employer\ kinball\ voucher\ benefit|employer\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ paid|kinball\ voucher\ benefits\ paid|kinball\ voucher\ benefit\ quarterly|kinball\ voucher\ benefits\ quarterly|kinball\ voucher\ benefit\ 2x\ a\ month|kinball\ voucher\ benefits\ 2x\ a\ month|kinball\ voucher\ benefit\ 2x\ per\ month|kinball\ voucher\ benefits\ 2x\ per\ month|kinball\ voucher\ benefit\ 2x\ monthly|kinball\ voucher\ benefits\ 2x\ monthly|\-\ kinball\ voucher\ benefit|\-\ kinball\ voucher\ benefits|•\ kinball\ voucher\ benefit|•\ kinball\ voucher\ benefits|·\ kinball\ voucher\ benefit|·\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ —|kinball\ voucher\ benefits\ —|kinball\ voucher\ benefit\ •|kinball\ voucher\ benefits\ •|kinball\ voucher\ benefit\ \(sauna\)|kinball\ voucher\ benefits\ \(sauna\)|kinball\ voucher\ benefit\ \(spa\)|kinball\ voucher\ benefits\ \(spa\)|kinball\ voucher\ benefit\ sauna|kinball\ voucher\ benefits\ sauna|kinball\ voucher\ benefit\ spa|kinball\ voucher\ benefits\ spa|kinball\ voucher\ benefit\ for\ pets|kinball\ voucher\ benefits\ for\ pets|kinball\ voucher\ benefit\ for\ pet|kinball\ voucher\ benefits\ for\ pet|kinball\ voucher\ benefit\ plus\ perks|kinball\ voucher\ benefits\ plus\ perks|kinball\ voucher\ benefit\ plus\ benefits|kinball\ voucher\ benefits\ plus\ benefits|kinball\ voucher\ benefit\ plus\ extras|kinball\ voucher\ benefits\ plus\ extras|kinball\ voucher\ benefit\ plus\ rewards|kinball\ voucher\ benefits\ plus\ rewards|kinball\ voucher\ benefit\ plus\ bonuses|kinball\ voucher\ benefits\ plus\ bonuses|kinball\ voucher\ benefit\ of\ \$450|kinball\ voucher\ benefits\ of\ \$450|kinball\ voucher\ benefit\ worth\ \$450|kinball\ voucher\ benefits\ worth\ \$450|kinball\ voucher\ benefit\ up\ to\ \$450|kinball\ voucher\ benefits\ up\ to\ \$450|kinball\ voucher\ benefit\ \$450|kinball\ voucher\ benefits\ \$450|kinball\ voucher\ benefit\ of\ \$550|kinball\ voucher\ benefits\ of\ \$550|kinball\ voucher\ benefit\ worth\ \$550|kinball\ voucher\ benefits\ worth\ \$550|kinball\ voucher\ benefit\ up\ to\ \$550|kinball\ voucher\ benefits\ up\ to\ \$550|kinball\ voucher\ benefit\ \$550|kinball\ voucher\ benefits\ \$550|kinball\ voucher\ benefit\ of\ \$350|kinball\ voucher\ benefits\ of\ \$350|kinball\ voucher\ benefit\ worth\ \$350|kinball\ voucher\ benefits\ worth\ \$350|kinball\ voucher\ benefit\ up\ to\ \$350|kinball\ voucher\ benefits\ up\ to\ \$350|kinball\ voucher\ benefit\ \$350|kinball\ voucher\ benefits\ \$350|\$350\ kinball\ voucher\ benefit|\$350\ kinball\ voucher\ benefits|up\ to\ \$350\ kinball\ voucher\ benefit|up\ to\ \$350\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ of\ \$1050|kinball\ voucher\ benefits\ of\ \$1050|kinball\ voucher\ benefit\ worth\ \$1050|kinball\ voucher\ benefits\ worth\ \$1050|kinball\ voucher\ benefit\ up\ to\ \$1050|kinball\ voucher\ benefits\ up\ to\ \$1050|kinball\ voucher\ benefit\ \$1050|kinball\ voucher\ benefits\ \$1050|\$1050\ kinball\ voucher\ benefit|\$1050\ kinball\ voucher\ benefits|up\ to\ \$1050\ kinball\ voucher\ benefit|up\ to\ \$1050\ kinball\ voucher\ benefits|kinball\ voucher\ benefit\ for\ dogs|kinball\ voucher\ benefits\ for\ dogs|kinball\ voucher\ benefit\ for\ cats|kinball\ voucher\ benefits\ for\ cats|kinball\ voucher\ benefit\ for\ pet\ owners|kinball\ voucher\ benefits\ for\ pet\ owners|kinball\ voucher\ benefit\ \(dogs\)|kinball\ voucher\ benefits\ \(dogs\)|kinball\ voucher\ benefit\ \(cats\)|kinball\ voucher\ benefits\ \(cats\)|kinball\ voucher\ benefit\ 3x\ a\ month|kinball\ voucher\ benefits\ 3x\ a\ month|kinball\ voucher\ benefit\ 3x\ per\ month|kinball\ voucher\ benefits\ 3x\ per\ month|kinball\ voucher\ benefit\ 3x\ monthly|kinball\ voucher\ benefits\ 3x\ monthly|kinball\ voucher\ benefit\ twice\ per\ month|kinball\ voucher\ benefits\ twice\ per\ month|kinball\ voucher\ benefit\ once\ per\ month|kinball\ voucher\ benefits\ once\ per\ month|kinball\ voucher\ benefit\ for\ teams|kinball\ voucher\ benefits\ for\ teams|kinball\ voucher\ benefit\ for\ the\ teams|kinball\ voucher\ benefits\ for\ the\ teams|kinball\ voucher\ benefit\ payment|kinball\ voucher\ benefits\ payment|kinball\ voucher\ benefit\ payments|kinball\ voucher\ benefits\ payments|kinball\ voucher\ benefit\ contribution|kinball\ voucher\ benefits\ contribution|kinball\ voucher\ benefit\ contributions|kinball\ voucher\ benefits\ contributions|kinball\ voucher\ benefit\ program\ \$400|kinball\ voucher\ benefits\ program\ \$400|kinball\ voucher\ benefit\ package\ \$400|kinball\ voucher\ benefits\ package\ \$400|kinball\ voucher\ benefit\ plan\ \$400|kinball\ voucher\ benefits\ plan\ \$400|kinball\ voucher\ benefit\ program\ worth\ \$400|kinball\ voucher\ benefits\ program\ worth\ \$400|kinball\ voucher\ benefit\ package\ worth\ \$400|kinball\ voucher\ benefits\ package\ worth\ \$400|free\ kinball\ voucher\ benefit\ \$400|free\ kinball\ voucher\ benefits\ \$400|kinball\ voucher\ benefit\ for\ staff\?|kinball\ voucher\ benefits\ for\ staff\?|kinball\ voucher\ benefit\ for\ employees\?|kinball\ voucher\ benefits\ for\ employees\?|kinball\ voucher\ benefit\ for\ staff:|kinball\ voucher\ benefits\ for\ staff:|kinball\ voucher\ benefit\ for\ employees:|kinball\ voucher\ benefits\ for\ employees:|kinball\ voucher\ benefit\ for\ team\?|kinball\ voucher\ benefits\ for\ team\?|kinball\ voucher\ benefit\ for\ teams\?|kinball\ voucher\ benefits\ for\ teams\?|kinball\ voucher\ benefits\ for\ directors|kinball\ voucher\ benefits\ on\ joining|the\ kinball\ voucher\ benefits\ for\ employees|kinball\ voucher\ benefits\ package\ provided|kinball\ voucher\ benefits\ for\ gig\ workers|kinball\ voucher\ benefits\ program\ on\ site|kinball\ voucher\ benefit\ for\ ferrets|kinball\ voucher\ benefits\ for\ ferrets|kinball\ voucher\ benefit\ administration|kinball\ voucher\ benefits\ administration|kinball\ voucher\ benefit\ provided\ monthly|kinball\ voucher\ benefits\ provided\ monthly|kinball\ voucher\ benefits\ for\ nurses|kinball\ voucher\ benefits\ for\ drivers|kinball\ voucher\ benefit\ for\ all\ nurses|kinball\ voucher\ benefits\ for\ all\ nurses|kinball\ voucher\ benefit\ of\ \$12345|kinball\ voucher\ benefits\ of\ \$12345|kinball\ voucher\ benefit\ worth\ \$12345|kinball\ voucher\ benefits\ worth\ \$12345|kinball\ voucher\ benefit\ up\ to\ \$12345|kinball\ voucher\ benefits\ up\ to\ \$12345|kinball\ voucher\ benefit\ \$12345|kinball\ voucher\ benefits\ \$12345|\$12345\ kinball\ voucher\ benefit|\$12345\ kinball\ voucher\ benefits|up\ to\ \$12345\ kinball\ voucher\ benefit|up\ to\ \$12345\ kinball\ voucher\ benefits)[.!)]?$/.test(x));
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
