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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ program|jitterbug\ pass\ provided\ benefit|jitterbug\ pass\ allowance\ benefit|jitterbug\ pass\ stipend\ benefit|jitterbug\ pass\ coverage\ benefit|jitterbug\ pass\ perk\ benefit\ program|jitterbug\ pass\ access\ benefit\ program|jitterbug\ pass\ benefit\ provided|employee\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ program\ provided|jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ included|jitterbug\ pass\ benefit\ package|includes\ jitterbug\ pass\ benefit|free\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\-program|jitterbug\-pass\ benefit\-program|jitterbug\ pass\ benefit\ plan|jitterbug\ pass\ benefit\ offered|jitterbug\ pass\ benefits\ program|jitterbug\ pass\-benefit|jitterbug\-pass\ benefit|jitterbug\-pass\-benefit|jitterbug\ pass\-benefit\ program|jitterbug\ pass\ benefits\ package|employee\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefits\ included|jitterbug\-pass\ benefits|jitterbug\ pass\ benefits\ plan|jitterbug\ pass\ benefits\ offered|includes\ jitterbug\ pass\ benefits|free\ jitterbug\ pass\ benefits|a\ jitterbug\ pass\ benefit|the\ jitterbug\ pass\ benefit|\(jitterbug\ pass\ benefit\)|jitterbug\ pass\ benefit\?|jitterbug\ pass\ benefit:|jitterbug\ pass\ benefits\ program\ provided|jitterbug–pass\ benefit|a\ jitterbug\ pass\ benefits|the\ jitterbug\ pass\ benefits|free\ jitterbug\ pass\ benefits\ program|includes\ jitterbug\ pass\ benefit\ program|free\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ available|jitterbug\ pass\ benefits\ available|employee\ jitterbug\ pass\ benefits\ program|our\ jitterbug\ pass\ benefit|with\ jitterbug\ pass\ benefit|jitterbug\ pass–benefit|jitterbug\ pass\ benefit\ for\ employees|jitterbug\ pass\ benefits\ for\ employees|jitterbug\ pass\ benefit\ for\ all\ employees|jitterbug\ pass\ benefit\ for\ staff|jitterbug\ pass\ benefits\ for\ staff|jitterbug\ pass\ benefit\ for\ all\ staff|jitterbug\ pass\ benefits\ for\ all\ staff|jitterbug—pass\ benefit|jitterbug\ pass—benefit|jitterbug—pass\ benefits|jitterbug\ pass—benefits|jitterbug–pass\ benefits|jitterbug\ pass–benefits|jitterbug\ pass\-benefits|jitterbug\-pass\-benefits|jitterbug\ pass\-benefits\ program|jitterbug\-pass\ benefits\ program|jitterbug\ pass\ benefits\ for\ all\ employees|jitterbug\-pass\ benefit\ program|jitterbug\-pass\ benefit\ plan|jitterbug\-pass\ benefits\ plan|jitterbug\ pass\ benefit\ programs|jitterbug\ pass\ benefits\ programs|jitterbug\ pass\ benefits\-program|jitterbug–pass\ benefit\ program|jitterbug—pass\ benefit\ program|a\ jitterbug\ pass\ benefit\ program|the\ jitterbug\ pass\ benefit\ program|a\ jitterbug\ pass\ benefits\ program|jitterbug–pass–benefit|jitterbug–pass–benefits|jitterbug—pass—benefit|jitterbug\ pass\ benefit\ for\ team|jitterbug\ pass\ benefits\ for\ team|jitterbug\ pass\ benefit\ for\ the\ team|jitterbug\ pass\ benefits\ for\ the\ team|including\ jitterbug\ pass\ benefit|including\ jitterbug\ pass\ benefits|includes\ a\ jitterbug\ pass\ benefit|includes\ the\ jitterbug\ pass\ benefit|including\ a\ jitterbug\ pass\ benefit|including\ the\ jitterbug\ pass\ benefit|your\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ packages|jitterbug\ pass\ benefit\ plans|jitterbug\ pass\ benefits\ packages|jitterbug\ pass\ benefits\ plans|jitterbug\ pass\ benefit\ for\ everyone|jitterbug\ pass\ benefits\ for\ everyone|jitterbug\ pass\ benefit\ for\ members|jitterbug\ pass\ benefit\ for\ workers|jitterbug—pass—benefits|jitterbug\ pass\ benefit\ for\ team\ members|jitterbug\ pass\ benefits\ for\ team\ members|jitterbug\ pass\ benefit\ for\ colleagues|jitterbug\ pass\ benefits\ for\ colleagues|jitterbug\ pass\ benefit\ for\ teammates|jitterbug\ pass\ benefits\ for\ teammates|jitterbug\ pass\ benefits\ for\ workers|jitterbug\ pass\ benefit\ for\ all\ workers|jitterbug\ pass\ benefit\ for\ personnel|jitterbug\ pass\ benefits\ for\ personnel|jitterbug\ pass\ benefits\ for\ all\ workers|jitterbug\ pass\ benefit\ for\ all\ teammates|jitterbug\ pass\ benefit\ for\ all\ personnel|jitterbug\ pass\ benefits\ for\ all\ members|jitterbug\ pass\ benefit\ for\ all\ members|jitterbug\ pass\ benefit\ program\ for\ employees|jitterbug\ pass\ benefits\ program\ for\ employees|jitterbug\ pass\ benefit\ plan\ for\ staff|jitterbug\ pass\ benefits\ plan\ for\ staff|jitterbug\ pass\ benefit\ program\ for\ staff|jitterbug\ pass\ benefit\ plan\ for\ employees|jitterbug\ pass\ benefits\ program\ for\ staff|jitterbug\ pass\ benefits\ plan\ for\ employees|jitterbug\ pass\ benefit\ for\ our\ staff|jitterbug\ pass\ benefits\ for\ our\ staff|jitterbug\ pass\ benefit\ for\ our\ team|jitterbug\ pass\ benefits\ for\ our\ team|jitterbug\ pass\ benefit\ for\ our\ employees|employee\ jitterbug\ pass\ benefit\ program|employee\ jitterbug\ pass\ benefit\ plan|employees\ jitterbug\ pass\ benefit\ program|staff\ jitterbug\ pass\ benefit\ program|monthly\ jitterbug\ pass\ benefit|monthly\ jitterbug\ pass\ benefits|monthly\ jitterbug\ pass\ benefit\ program|monthly\ jitterbug\ pass\ benefits\ program|monthly\ jitterbug\ pass\ benefit\ plan|monthly\ jitterbug\ pass\ benefits\ plan|free\ jitterbug\ pass\ benefit\ plan|free\ jitterbug\ pass\ benefits\ plan|jitterbug\ pass\ benefit\ plan\ provided|jitterbug\ pass\ benefits\ plan\ provided|jitterbug\ pass\ benefit\ package\ provided|our\ jitterbug\ pass\ benefits|jitterbug\-pass\ benefit\ for\ staff|jitterbug\-pass\ benefits\ for\ staff|jitterbug\-pass\ benefit\ for\ employees|jitterbug\-pass\ benefit\ for\ team|jitterbug\-pass\ benefit\ for\ all\ employees|jitterbug\-pass\ benefit\ for\ all\ staff|jitterbug\ pass\ benefit\ for\ contractors|jitterbug\ pass\ benefits\ for\ contractors|jitterbug\ pass\ benefit\ scheme|jitterbug\ pass\ benefits\ scheme|a\ jitterbug\-pass\-benefit|a\ jitterbug\-pass\ benefit|a\ jitterbug\ pass\-benefit|the\ jitterbug\-pass\-benefit|the\ jitterbug\-pass\ benefits|the\ jitterbug\ pass\-benefits|the\ jitterbug\-pass\-benefits|jitterbug\-pass\ benefits\ programs|jitterbug\-pass\-benefits\ programs|jitterbug\ pass\-benefits\ programs|annual\ jitterbug\ pass\ benefit|annual\ jitterbug\ pass\ benefits|annual\ jitterbug\ pass\ benefit\ program|annual\ jitterbug\ pass\ benefit\ plan|jitterbug\ pass\ benefit\ for\ interns|jitterbug\ pass\ benefits\ for\ interns|jitterbug\ pass\ benefit\ program\ for\ interns|generous\ jitterbug\ pass\ benefit|generous\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ for\ you|jitterbug\ pass\ benefits\ for\ you|with\ a\ jitterbug\ pass\ benefit|with\ a\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ program\ for\ team|jitterbug\ pass\ benefits\ program\ for\ team|jitterbug\ pass\ benefit\ plan\ for\ team|jitterbug\ pass\ benefits\ plan\ for\ team|jitterbug\ pass\ benefit\ program\ for\ the\ team|jitterbug\ pass\ benefit\ plan\ for\ the\ team|jitterbug\ pass\ benefit\ program\ for\ our\ team|jitterbug\ pass\ benefit\ plan\ for\ our\ team|jitterbug\ pass\ benefit\ package\ for\ team|jitterbug\ pass\ benefits\ package\ for\ team|jitterbug\ pass\ benefit\ programs\ for\ team|jitterbug\ pass\ benefit\ plans\ for\ team|jitterbug\ pass\ benefit\ for\ new\ hires|jitterbug\ pass\ benefits\ for\ new\ hires|jitterbug\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jitterbug\ pass\ benefit|quarterly\ jitterbug\ pass\ benefits|quarterly\ jitterbug\ pass\ benefit\ program|quarterly\ jitterbug\ pass\ benefit\ plan|jitterbug\ passs\ benefit|jitterbug\ passs\ benefits|jitterbug\ pass\ benefit\ monthly|jitterbug\ pass\ benefits\ monthly|wellness\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\.\.\.|jitterbug\ pass\ benefit\ program\ for\ all\ employees|jitterbug\ pass\ benefit\ plan\ for\ all\ staff|jitterbug\ pass\ benefit\ package\ for\ employees|jitterbug\ pass\ benefit\ program\ for\ contractors|jitterbug\ pass\ benefit\ scheme\ for\ employees|jitterbug\ pass\ benefit\ for\ all\ team\ members|jitterbug\ pass\ benefit\ available\ for\ employees|jitterbug\ pass\ benefit\ included\ for\ staff|jitterbug\ pass\ benefit\ stipend|jitterbug\ pass\ benefit\ of\ \$100|jitterbug\ pass\ benefits\ program\ for\ all\ employees|jitterbug\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jitterbug\ pass\ benefit|free\ monthly\ jitterbug\ pass\ benefits|monthly\ free\ jitterbug\ pass\ benefit|free\ weekly\ jitterbug\ pass\ benefit|free\ annual\ jitterbug\ pass\ benefit|free\ quarterly\ jitterbug\ pass\ benefit|weekly\ jitterbug\ pass\ benefit|weekly\ jitterbug\ pass\ benefits|daily\ jitterbug\ pass\ benefit|daily\ jitterbug\ pass\ benefits|generous\ jitterbug\ pass\ benefit\ program|generous\ jitterbug\ pass\ benefits\ program|generous\ jitterbug\ pass\ benefit\ plan|generous\ jitterbug\ pass\ benefit\ package|monthly\ jitterbug\ pass\ benefit\ package|monthly\ jitterbug\ pass\ benefits\ package|annual\ jitterbug\ pass\ benefit\ package|quarterly\ jitterbug\ pass\ benefit\ package|weekly\ jitterbug\ pass\ benefit\ package|monthly\ jitterbug\ pass\ stipend\ benefit|jitterbug\ pass\ benefit\ entitlement|jitterbug\ pass\ benefits\ entitlement|jitterbug\ pass\ benefit\ offer|jitterbug\ pass\ benefits\ offer|jitterbug\ pass\ benefit\ perk|jitterbug\ pass\ benefits\ perk|jitterbug\ pass\ benefit\ available\ for\ staff|jitterbug\ pass\ benefit\ \(included\)|jitterbug\ pass\ benefits\ \(included\)|free\ jitterbug\ pass\ benefit\ for\ staff|free\ jitterbug\ pass\ benefits\ for\ staff|free\ jitterbug\ pass\ benefit\ for\ employees|free\ jitterbug\ pass\ benefits\ for\ employees|free\ jitterbug\ pass\ benefit\ for\ team|free\ jitterbug\ pass\ benefit\ for\ all\ staff|free\ jitterbug\ pass\ benefit\ for\ our\ staff|free\ jitterbug\ pass\ benefit\ for\ our\ team|our\ jitterbug\ pass\ benefit\ program|our\ jitterbug\ pass\ benefits\ program|our\ jitterbug\ pass\ benefit\ plan|our\ jitterbug\ pass\ benefits\ plan|our\ jitterbug\ pass\ benefit\ package|our\ jitterbug\ pass\ benefits\ package|your\ jitterbug\ pass\ benefit\ program|your\ jitterbug\ pass\ benefit\ plan|jitterbug\ pass\ benefit\ for\ remote\ staff|jitterbug\ pass\ benefits\ for\ remote\ staff|jitterbug\ pass\ benefit\ for\ remote\ employees|jitterbug\ pass\ benefits\ for\ remote\ employees|jitterbug\ pass\ benefit\ for\ remote\ team|jitterbug\ pass\ benefit\ for\ remote\ workers|jitterbug\ pass\ benefit\ for\ remote\ team\ members|remote\ jitterbug\ pass\ benefit|remote\ jitterbug\ pass\ benefits|remote\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ for\ hybrid\ staff|jitterbug\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ for\ on\-site\ staff|staff\ jitterbug\ pass\ benefit|staff\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ schemes|jitterbug\ pass\ benefits\ schemes|jitterbug\ pass\ benefit\ of\ \$50|jitterbug\ pass\ benefits\ of\ \$50|jitterbug\ pass\ benefit\ of\ \$25|jitterbug\ pass\ benefit\ of\ \$200|monthly\ free\ jitterbug\ pass\ benefits|free\ monthly\ jitterbug\ pass\ benefit\ program|with\ jitterbug\ pass\ benefits|with\ the\ jitterbug\ pass\ benefit|with\ the\ jitterbug\ pass\ benefits|our\ jitterbug\ pass\ benefit\ for\ staff|our\ jitterbug\ pass\ benefits\ for\ staff|our\ jitterbug\ pass\ benefit\ for\ employees|our\ jitterbug\ pass\ benefit\ for\ team|your\ jitterbug\ pass\ benefit\ for\ staff|jitterbug\ pass\ benefits\ provided|jitterbug\ pass\ benefit\ provided\ for\ staff|weekly\ jitterbug\ pass\ benefit\ program|weekly\ jitterbug\ pass\ benefits\ program|weekly\ jitterbug\ pass\ benefit\ plan|daily\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ for\ part\-timers|jitterbug\ pass\ benefits\ for\ part\-timers|jitterbug\ pass\ benefit\ for\ part\-time\ staff|jitterbug\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jitterbug\ pass\ benefit|complimentary\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ for\ vendors|jitterbug\ pass\ benefits\ for\ vendors|jitterbug\ pass\ benefit\ onsite|jitterbug\ pass\ benefits\ onsite|jitterbug\ pass\ benefit\ on\-site|jitterbug\ pass\ benefit\ for\ seasonal\ staff|jitterbug\ pass\ benefits\ for\ seasonal\ staff|jitterbug\ pass\ benefit\ for\ temporary\ staff|jitterbug\ pass\ benefits\ for\ temporary\ staff|jitterbug\ pass\ benefit\ for\ contract\ staff|jitterbug\ pass\ benefits\ for\ contract\ staff|jitterbug\ pass\ benefits\ for\ on\-site\ staff|jitterbug\ pass\ benefits\ for\ on\-site\ employees|jitterbug\ pass\ benefits\ for\ hybrid\ staff|jitterbug\ pass\ benefits\ for\ hybrid\ employees|jitterbug\ pass\ benefit\ for\ hybrid\ team|jitterbug\ pass\ benefits\ for\ hybrid\ team|jitterbug\ pass\ benefits\ for\ remote\ workers|jitterbug\ pass\ benefit\ for\ on\-site\ team|jitterbug\ pass\ benefits\ for\ on\-site\ team|jitterbug\ pass\ benefit\ for\ on\-site\ workers|jitterbug\ pass\ benefits\ for\ on\-site\ workers|jitterbug\ pass\ benefit\ included\ for\ everyone|jitterbug\ pass\ benefits\ included\ for\ everyone|jitterbug\ pass\ benefit\ \(free\)|jitterbug\ pass\ benefits\ \(free\)|jitterbug\ pass\ benefit\ for\ seasonal\ employees|jitterbug\ pass\ benefit\ for\ temporary\ employees|seasonal\ jitterbug\ pass\ benefit|temporary\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ for\ seasonal\ workers|jitterbug\ pass\ benefits\ for\ seasonal\ workers|jitterbug\ pass\ benefit\ for\ contract\ workers|jitterbug\ pass\ benefits\ for\ contract\ workers|jitterbug\ pass\ benefit\ for\ hybrid\ workers|jitterbug\ pass\ benefits\ for\ hybrid\ workers|jitterbug\ pass\ benefit\ options|jitterbug\ pass\ benefits\ options|jitterbug\ pass\ benefit\ option|jitterbug\ pass\ benefit\ for\ volunteers|jitterbug\ pass\ benefits\ for\ volunteers|jitterbug\ pass\ benefits\?|jitterbug\ pass\ benefits:|jitterbug\ pass\ benefits\.|jitterbug\ pass\ benefits!|jitterbug\ pass\ benefits\)|jitterbug\ pass\ benefit\ included\ for\ all|employees\ jitterbug\ pass\ benefit|employees\ jitterbug\ pass\ benefits|a\ jitterbug\ pass\ benefit\ for\ employees|a\ jitterbug\ pass\ benefit\ for\ staff|the\ jitterbug\ pass\ benefit\ for\ employees|the\ jitterbug\ pass\ benefit\ for\ staff|jitterbug\ pass\ benefit\ for\ the\ whole\ team|jitterbug\ pass\ benefits\ for\ the\ whole\ team|jitterbug\ pass\ benefit\ for\ everybody|jitterbug\ pass\ benefits\ for\ everybody|paid\ jitterbug\ pass\ benefit|paid\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ reimbursement|jitterbug\ pass\ benefits\ reimbursement|jitterbug\ pass\ benefit\ for\ new\ staff|jitterbug\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jitterbug\ pass\ benefit|includes\ generous\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ for\ new\ employees|jitterbug\ pass\ benefits\ for\ new\ employees|jitterbug\ pass\ benefit\ for\ all|jitterbug\ pass\ benefits\ for\ all|jitterbug\ pass\ benefit\ for\ the\ staff|jitterbug\ pass\ benefits\ for\ the\ staff|jitterbug\ pass\ benefit\ for\ the\ employees|jitterbug\ pass\ benefits\ for\ the\ employees|jitterbug\ pass\ benefit\ for\ people|jitterbug\ pass\ benefits\ for\ people|jitterbug\ pass\ benefit\ for\ the\ office|jitterbug\ pass\ benefits\ for\ the\ office|offers\ jitterbug\ pass\ benefit|offers\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ at\ no\ cost|jitterbug\ pass\ benefits\ at\ no\ cost|jitterbug\ pass\ benefit\ annually|jitterbug\ pass\ benefits\ annually|jitterbug\ pass\ benefit\ yearly|jitterbug\ pass\ benefits\ yearly|jitterbug\ pass\ benefit\ for\ staff\ members|jitterbug\ pass\ benefits\ for\ staff\ members|jitterbug\ pass\ benefit\ of\ \$75|jitterbug\ pass\ benefit\ of\ \$150|jitterbug\ pass\ benefit\ of\ \$1000|yearly\ jitterbug\ pass\ benefit|yearly\ jitterbug\ pass\ benefits|we\ offer\ a\ jitterbug\ pass\ benefit|we\ offer\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ applies|jitterbug\ pass\ benefits\ apply|jitterbug\ pass\ benefit\ eligibility|jitterbug\ pass\ benefits\ eligibility|jitterbug\ pass\ benefit\ for\ freelancers|jitterbug\ pass\ benefits\ for\ freelancers|jitterbug\ pass\ benefit\ for\ gig\ workers|jitterbug\ pass\ benefit\ for\ shift\ workers|jitterbug\ pass\ benefit\ for\ night\ staff|jitterbug\ pass\ benefit\ for\ weekend\ staff|jitterbug\ pass\ benefit\ for\ hourly\ staff|jitterbug\ pass\ benefit\ for\ managers|jitterbug\ pass\ benefit\ for\ directors|jitterbug\ pass\ benefit\ for\ drivers|jitterbug\ pass\ benefit\ for\ nurses|jitterbug\ pass\ benefit\ for\ trainees|jitterbug\ pass\ benefit\ for\ part\-time\ workers|jitterbug\ pass\ benefits\ for\ part\-time\ workers|jitterbug\ pass\ benefit\ for\ full\-time\ workers|jitterbug\ pass\ benefits\ for\ full\-time\ workers|jitterbug\ pass\ benefit\ for\ our\ contractors|jitterbug\ pass\ benefits\ for\ our\ contractors|jitterbug\ pass\ benefit\ of\ \$250|jitterbug\ pass\ benefit\ of\ \$300|jitterbug\ pass\ benefit\ worth\ \$100|jitterbug\ pass\ benefit\ worth\ \$500|jitterbug\ pass\ benefit\ up\ to\ \$100|jitterbug\ pass\ benefits\ up\ to\ \$100|jitterbug\ pass\ benefit\ \(monthly\)|jitterbug\ pass\ benefits\ \(monthly\)|jitterbug\ pass\ benefit\ \(remote\)|jitterbug\ pass\ benefit\ \(for\ employees\)|jitterbug\ pass\ benefit\ subsidy|jitterbug\ pass\ benefit\ discount|jitterbug\ pass\ benefit\ voucher|subsidized\ jitterbug\ pass\ benefit|subsidized\ jitterbug\ pass\ benefits|company\ jitterbug\ pass\ benefit|company\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ –\ program|jitterbug\ pass\ benefit\ –\ included|jitterbug\ pass\ benefit!!|jitterbug\ pass\ benefits!!|jitterbug\ pass\ benefit!\?|jitterbug\ pass\ benefit\ for\ students|jitterbug\ pass\ benefits\ for\ students|jitterbug\ pass\ benefit\ for\ learners|jitterbug\ pass\ benefits\ for\ learners|jitterbug\ pass\ benefit\ for\ pupils|jitterbug\ pass\ benefit\ for\ teachers|jitterbug\ pass\ benefit\ for\ parents|jitterbug\ pass\ benefit\ for\ graduates|jitterbug\ pass\ benefit\ for\ alumni|jitterbug\ pass\ benefit\ for\ a\ student|student\ jitterbug\ pass\ benefit|student\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ credit|jitterbug\ pass\ benefits\ credit|jitterbug\ pass\ benefit\ credits|jitterbug\ pass\ benefit\ worth\ \$250|jitterbug\ pass\ benefits\ worth\ \$250|jitterbug\ pass\ benefit\ worth\ \$50|jitterbug\ pass\ benefit\ worth\ \$200|jitterbug\ pass\ benefit\ worth\ \$75|jitterbug\ pass\ benefit\ worth\ \$150|jitterbug\ pass\ benefit\ of\ \$500|jitterbug\ pass\ benefits\ of\ \$500|jitterbug\ pass\ benefit\ up\ to\ \$250|jitterbug\ pass\ benefits\ up\ to\ \$250|jitterbug\ pass\ benefit\ allowance|jitterbug\ pass\ benefits\ allowance|jitterbug\ pass\ benefit\ cashback|jitterbug\ pass\ benefit\ rebate|jitterbug\ pass\ benefit\ refund|jitterbug\ pass\ benefit\-programs|jitterbug\ pass\ benefits\-programs|jitterbug\ pass\ benefit\-plans|jitterbug\ pass\ benefit\-packages|jitterbug\ pass\ benefit–program|jitterbug\ pass\ benefit–programs|jitterbug\ pass\ benefit–plan|jitterbug\ pass\ benefit–plans|jitterbug\ pass\ benefit–package|jitterbug\ pass\ benefit–packages|jitterbug\ pass\ benefits–program|jitterbug\ pass\ benefits–programs|jitterbug\ pass\ benefit—program|jitterbug\ pass\ benefit—programs|jitterbug\ pass\ benefit—plan|jitterbug\ pass\ benefit—package|jitterbug\ pass\ benefit\ \(staff\)|jitterbug\ pass\ benefits\ \(staff\)|jitterbug\ pass\ benefit\ \(employees\)|jitterbug\ pass\ benefit\ \(team\)|jitterbug\ pass\ benefit\ \(all\ staff\)|jitterbug\ pass\ benefit\ \(everyone\)|jitterbug\ pass\ benefit\ \(for\ staff\)|no\ jitterbug\ pass\ benefit|no\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ policy|jitterbug\ pass\ benefits\ policy|jitterbug\ pass\ benefit\ policies|jitterbug\ pass\ benefits–plan|jitterbug\ pass\ benefits–plans|jitterbug\ pass\ benefits–package|jitterbug\ pass\ benefits–packages|jitterbug\ pass\ benefits—program|jitterbug\ pass\ benefits—programs|jitterbug\ pass\ benefits—plan|jitterbug\ pass\ benefits—plans|jitterbug\ pass\ benefits—package|jitterbug\ pass\ benefits—packages|jitterbug\ pass\ benefit—plans|jitterbug\ pass\ benefit—packages|jitterbug\ pass\ benefit\-perk|jitterbug\ pass\ benefit\-perks|jitterbug\ pass\ benefits\-perk|jitterbug\ pass\ benefit\-scheme|jitterbug\ pass\ benefit\-schemes|jitterbug\ pass\ benefit\-option|jitterbug\ pass\ benefit\-options|jitterbug\ pass\ benefit\-policy|jitterbug\ pass\ benefit\-policies|jitterbug\ pass\ benefit\-entitlement|jitterbug\ pass\ benefit\-reimbursement|jitterbug\ pass\ benefit\-stipend|jitterbug\ pass\ benefit\-allowance|a\ jitterbug\ pass\ benefit\ plan|a\ jitterbug\ pass\ benefit\ plans|a\ jitterbug\ pass\ benefit\ package|a\ jitterbug\ pass\ benefit\ packages|a\ jitterbug\ pass\ benefits\ plan|a\ jitterbug\ pass\ benefits\ package|a\ jitterbug\ pass\ benefit\ perk|a\ jitterbug\ pass\ benefit\ scheme|a\ jitterbug\ pass\ benefit\ policy|the\ jitterbug\ pass\ benefit\ plan|the\ jitterbug\ pass\ benefit\ package|the\ jitterbug\ pass\ benefits\ plan|the\ jitterbug\ pass\ benefits\ package|the\ jitterbug\ pass\ benefit\ perk|the\ jitterbug\ pass\ benefit\ scheme|jitterbug\ pass\ benefit\ today|jitterbug\ pass\ benefits\ today|jitterbug\ pass\ benefit\ now|jitterbug\ pass\ benefits\ now|jitterbug\ pass\ benefit\ plan\ today|jitterbug\ pass\ benefit\ program\ today|jitterbug\ pass\ benefit\ of\ \$400|jitterbug\ pass\ benefits\ of\ \$400|jitterbug\ pass\ benefit\ worth\ \$400|jitterbug\ pass\ benefits\ worth\ \$400|jitterbug\ pass\ benefit\ up\ to\ \$400|jitterbug\ pass\ benefits\ up\ to\ \$400|jitterbug\ pass\ benefit\ of\ \$600|jitterbug\ pass\ benefits\ of\ \$600|jitterbug\ pass\ benefit\ worth\ \$600|jitterbug\ pass\ benefits\ worth\ \$600|jitterbug\ pass\ benefit\ up\ to\ \$600|jitterbug\ pass\ benefits\ up\ to\ \$600|jitterbug\ pass\ benefit\ of\ \$800|jitterbug\ pass\ benefits\ of\ \$800|jitterbug\ pass\ benefit\ worth\ \$800|jitterbug\ pass\ benefits\ worth\ \$800|jitterbug\ pass\ benefit\ up\ to\ \$800|jitterbug\ pass\ benefits\ up\ to\ \$800|jitterbug\ pass\ benefit\ for\ dads|jitterbug\ pass\ benefits\ for\ dads|jitterbug\ pass\ benefit\ for\ fathers|jitterbug\ pass\ benefits\ for\ fathers|jitterbug\ pass\ benefits\ for\ parents|jitterbug\ pass\ benefit\ for\ crew|jitterbug\ pass\ benefits\ for\ crew|jitterbug\ pass\ benefit\ for\ aides|jitterbug\ pass\ benefits\ for\ aides|jitterbug\ pass\ benefit\ for\ temps|jitterbug\ pass\ benefits\ for\ temps|jitterbug\ pass\ benefit\ for\ helpers|jitterbug\ pass\ benefits\ for\ helpers|jitterbug\ pass\ benefit\ for\ apprentices|jitterbug\ pass\ benefits\ for\ apprentices|jitterbug\ pass\ benefit\ for\ applicants|jitterbug\ pass\ benefits\ for\ applicants|jitterbug\ pass\ benefit\ for\ candidates|jitterbug\ pass\ benefits\ for\ candidates|jitterbug\ pass\ benefit\ for\ executives|jitterbug\ pass\ benefits\ for\ executives|jitterbug\ pass\ benefit\ bonus|jitterbug\ pass\ benefits\ bonus|jitterbug\ pass\ benefit\ grant|jitterbug\ pass\ benefits\ grant|jitterbug\ pass\ benefit\ points|jitterbug\ pass\ benefits\ points|jitterbug\ pass\ benefit\ reward|jitterbug\ pass\ benefits\ reward|jitterbug\ pass\ benefit\ coverage|jitterbug\ pass\ benefits\ coverage|jitterbug\ pass\ benefit\ fund|jitterbug\ pass\ benefits\ fund|jitterbug\ pass\ benefit\ support|jitterbug\ pass\ benefits\ support|additional\ jitterbug\ pass\ benefit|additional\ jitterbug\ pass\ benefits|extra\ jitterbug\ pass\ benefit|extra\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ \$400|jitterbug\ pass\ benefits\ \$400|jitterbug\ pass\ benefit\ \$600|jitterbug\ pass\ benefits\ \$600|jitterbug\ pass\ benefit\ \$800|jitterbug\ pass\ benefits\ \$800|jitterbug\ pass\ benefit\ \$900|jitterbug\ pass\ benefits\ \$900|jitterbug\ pass\ benefit\ of\ \$900|jitterbug\ pass\ benefits\ of\ \$900|jitterbug\ pass\ benefit\ worth\ \$900|jitterbug\ pass\ benefits\ worth\ \$900|jitterbug\ pass\ benefit\ up\ to\ \$900|jitterbug\ pass\ benefits\ up\ to\ \$900|jitterbug\ pass\ benefit\ for\ moms|jitterbug\ pass\ benefits\ for\ moms|jitterbug\ pass\ benefit\ for\ mothers|jitterbug\ pass\ benefits\ for\ mothers|jitterbug\ pass\ benefit\ for\ kids|jitterbug\ pass\ benefits\ for\ kids|jitterbug\ pass\ benefit\ for\ children|jitterbug\ pass\ benefits\ for\ children|jitterbug\ pass\ benefit\ for\ seniors|jitterbug\ pass\ benefits\ for\ seniors|jitterbug\ pass\ benefit\ for\ retirees|jitterbug\ pass\ benefits\ for\ retirees|jitterbug\ pass\ benefit\ for\ veterans|jitterbug\ pass\ benefits\ for\ veterans|jitterbug\ pass\ benefit\ for\ spouses|jitterbug\ pass\ benefits\ for\ spouses|jitterbug\ pass\ benefit\ for\ partners|jitterbug\ pass\ benefits\ for\ partners|jitterbug\ pass\ benefit\ for\ families|jitterbug\ pass\ benefits\ for\ families|jitterbug\ pass\ benefit\ for\ dependents|jitterbug\ pass\ benefits\ for\ dependents|jitterbug\ pass\ benefit\ card|jitterbug\ pass\ benefits\ card|jitterbug\ pass\ benefit\ pass|jitterbug\ pass\ benefits\ pass|jitterbug\ pass\ benefit\ access|jitterbug\ pass\ benefits\ access|jitterbug\ pass\ benefit\ entry|jitterbug\ pass\ benefits\ entry|jitterbug\ pass\ benefit\ \$1000|jitterbug\ pass\ benefits\ \$1000|jitterbug\ pass\ benefit\ worth\ \$1000|jitterbug\ pass\ benefits\ worth\ \$1000|jitterbug\ pass\ benefit\ up\ to\ \$1000|jitterbug\ pass\ benefits\ up\ to\ \$1000|jitterbug\ pass\ benefit\ \$125|jitterbug\ pass\ benefits\ \$125|jitterbug\ pass\ benefit\ \$175|jitterbug\ pass\ benefits\ \$175|jitterbug\ pass\ benefit\ for\ grandparents|jitterbug\ pass\ benefits\ for\ grandparents|jitterbug\ pass\ benefit\ for\ toddlers|jitterbug\ pass\ benefits\ for\ toddlers|jitterbug\ pass\ benefit\ for\ infants|jitterbug\ pass\ benefits\ for\ infants|jitterbug\ pass\ benefit\ for\ babies|jitterbug\ pass\ benefits\ for\ babies|jitterbug\ pass\ benefit\ for\ teens|jitterbug\ pass\ benefits\ for\ teens|jitterbug\ pass\ benefit\ for\ teenagers|jitterbug\ pass\ benefits\ for\ teenagers|jitterbug\ pass\ benefit\ for\ adults|jitterbug\ pass\ benefits\ for\ adults|jitterbug\ pass\ benefit\ for\ women|jitterbug\ pass\ benefits\ for\ women|jitterbug\ pass\ benefit\ for\ men|jitterbug\ pass\ benefits\ for\ men|jitterbug\ pass\ benefit\ for\ girls|jitterbug\ pass\ benefits\ for\ girls|jitterbug\ pass\ benefit\ for\ boys|jitterbug\ pass\ benefits\ for\ boys|jitterbug\ pass\ benefit\ ticket|jitterbug\ pass\ benefits\ ticket|jitterbug\ pass\ benefits\ voucher|jitterbug\ pass\ benefit\ membership|jitterbug\ pass\ benefits\ membership|jitterbug\ pass\ benefit\ subscription|jitterbug\ pass\ benefits\ subscription|jitterbug\ pass\ benefit\ \$1500|jitterbug\ pass\ benefits\ \$1500|jitterbug\ pass\ benefit\ worth\ \$1500|jitterbug\ pass\ benefits\ worth\ \$1500|jitterbug\ pass\ benefit\ up\ to\ \$1500|jitterbug\ pass\ benefits\ up\ to\ \$1500|jitterbug\ pass\ benefit\ \$225|jitterbug\ pass\ benefits\ \$225|jitterbug\ pass\ benefit\ \$275|jitterbug\ pass\ benefits\ \$275|jitterbug\ pass\ benefit\ is\ included|jitterbug\ pass\ benefits\ are\ included|jitterbug\ pass\ benefit\ is\ provided|jitterbug\ pass\ benefits\ are\ provided|jitterbug\ pass\ benefit\ \-\ included|jitterbug\ pass\ benefits\ \-\ included|jitterbug\ pass\ benefit\ \-\ provided|jitterbug\ pass\ benefits\ \-\ provided|a\ monthly\ jitterbug\ pass\ benefit|a\ monthly\ jitterbug\ pass\ benefits|the\ monthly\ jitterbug\ pass\ benefit|jitterbug\ pass\ benefit\ per\ month|jitterbug\ pass\ benefits\ per\ month|jitterbug\ pass\ benefit\ per\ year|jitterbug\ pass\ benefits\ per\ year|jitterbug\ pass\ benefit\ \(worth\ \$100\)|jitterbug\ pass\ benefits\ \(worth\ \$100\)|jitterbug\ pass\ benefit\ \&\ more|jitterbug\ pass\ benefits\ \&\ more|jitterbug\ pass\ benefit\ from\ day\ one|jitterbug\ pass\ benefits\ from\ day\ one|jitterbug\ pass\ benefit\ for\ every\ employee|jitterbug\ pass\ benefits\ for\ every\ employee|jitterbug\ pass\ benefit\ for\ each\ employee|jitterbug\ pass\ benefits\ for\ each\ employee|jitterbug\ pass\ benefit\ for\ every\ worker|jitterbug\ pass\ benefits\ for\ every\ worker|jitterbug\ pass\ benefit\ for\ each\ worker|jitterbug\ pass\ benefits\ for\ each\ worker|jitterbug\ pass\ benefit\ for\ employee|jitterbug\ pass\ benefits\ for\ employee|jitterbug\ pass\ benefit\ for\ worker|jitterbug\ pass\ benefits\ for\ worker|jitterbug\ pass\ benefit\ for\ all\ the\ staff|jitterbug\ pass\ benefits\ for\ all\ the\ staff|jitterbug\ pass\ benefit\ for\ all\ the\ employees|jitterbug\ pass\ benefits\ for\ all\ the\ employees|jitterbug\ pass\ benefit\ perks|jitterbug\ pass\ benefits\ perks|jitterbug\ pass\ benefit\ weekly|jitterbug\ pass\ benefits\ weekly|jitterbug\ pass\ benefit\ \$700|jitterbug\ pass\ benefits\ \$700|jitterbug\ pass\ benefit\ \$500|jitterbug\ pass\ benefits\ \$500|jitterbug\ pass\ benefit\ worth\ \$950|jitterbug\ pass\ benefits\ worth\ \$950|jitterbug\ pass\ benefit\ worth\ \$700|jitterbug\ pass\ benefits\ worth\ \$700|jitterbug\ pass\ benefit\ up\ to\ \$700|jitterbug\ pass\ benefits\ up\ to\ \$700|jitterbug\ pass\ benefit\ for\ sons|jitterbug\ pass\ benefits\ for\ sons|jitterbug\ pass\ benefit\ for\ daughters|jitterbug\ pass\ benefits\ for\ daughters|jitterbug\ pass\ benefit\ for\ siblings|jitterbug\ pass\ benefits\ for\ siblings|jitterbug\ pass\ benefit\ for\ brothers|jitterbug\ pass\ benefits\ for\ brothers|jitterbug\ pass\ benefit\ for\ sisters|jitterbug\ pass\ benefits\ for\ sisters|jitterbug\ pass\ benefit\ for\ husbands|jitterbug\ pass\ benefits\ for\ husbands|jitterbug\ pass\ benefit\ for\ wives|jitterbug\ pass\ benefits\ for\ wives|jitterbug\ pass\ benefit\ for\ grandchildren|jitterbug\ pass\ benefits\ for\ grandchildren|jitterbug\ pass\ benefit\ for\ nieces|jitterbug\ pass\ benefits\ for\ nieces|jitterbug\ pass\ benefit\ for\ nephews|jitterbug\ pass\ benefits\ for\ nephews|jitterbug\ pass\ benefit\ for\ uncles|jitterbug\ pass\ benefits\ for\ uncles|jitterbug\ pass\ benefit\ for\ aunts|jitterbug\ pass\ benefits\ for\ aunts|jitterbug\ pass\ benefit\ for\ cousins|jitterbug\ pass\ benefits\ for\ cousins|jitterbug\ pass\ benefit\ wallet|jitterbug\ pass\ benefits\ wallet|jitterbug\ pass\ benefit\ gift|jitterbug\ pass\ benefits\ gift|jitterbug\ pass\ benefit\ coupon|jitterbug\ pass\ benefits\ coupon|jitterbug\ pass\ benefit\ deal|jitterbug\ pass\ benefits\ deal|jitterbug\ pass\ benefit\ credit\ card|jitterbug\ pass\ benefits\ credit\ card|jitterbug\ pass\ benefit\ gift\ card|jitterbug\ pass\ benefits\ gift\ card|jitterbug\ pass\ benefit\ \$2000|jitterbug\ pass\ benefits\ \$2000|jitterbug\ pass\ benefit\ worth\ \$2000|jitterbug\ pass\ benefits\ worth\ \$2000|jitterbug\ pass\ benefit\ up\ to\ \$2000|jitterbug\ pass\ benefits\ up\ to\ \$2000|jitterbug\ pass\ benefit\ \$325|jitterbug\ pass\ benefits\ \$325|jitterbug\ pass\ benefit\ \$375|jitterbug\ pass\ benefits\ \$375|jitterbug\ pass\ benefit…|jitterbug\ pass\ benefits…|jitterbug\ pass\ benefit\ …|jitterbug\ pass\ benefits\ …|jitterbug\ pass\ benefit\-|jitterbug\ pass\ benefits\-|jitterbug\ pass\ benefit\ \-|jitterbug\ pass\ benefits\ \-|jitterbug\ pass\ benefit–|jitterbug\ pass\ benefits–|jitterbug\ pass\ benefit—|jitterbug\ pass\ benefits—|jitterbug\ pass\ benefit\ wallet\ for\ employees|jitterbug\ pass\ benefits\ wallet\ for\ employees|jitterbug\ pass\ benefit\ wallet\ for\ staff|jitterbug\ pass\ benefits\ wallet\ for\ staff|jitterbug\ pass\ benefit\ for\ in\-laws|jitterbug\ pass\ benefits\ for\ in\-laws|jitterbug\ pass\ benefit\ for\ stepchildren|jitterbug\ pass\ benefits\ for\ stepchildren|jitterbug\ pass\ benefit\ for\ stepkids|jitterbug\ pass\ benefits\ for\ stepkids|jitterbug\ pass\ benefit\ for\ foster\ children|jitterbug\ pass\ benefits\ for\ foster\ children|jitterbug\ pass\ benefit\ for\ adopted\ children|jitterbug\ pass\ benefits\ for\ adopted\ children|jitterbug\ pass\ benefit\ for\ godchildren|jitterbug\ pass\ benefits\ for\ godchildren|jitterbug\ pass\ benefit\ for\ grandsons|jitterbug\ pass\ benefits\ for\ grandsons|jitterbug\ pass\ benefit\ for\ granddaughters|jitterbug\ pass\ benefits\ for\ granddaughters|jitterbug\ pass\ benefit\ for\ great\-grandchildren|jitterbug\ pass\ benefits\ for\ great\-grandchildren|jitterbug\ pass\ benefit\ for\ parents\-in\-law|jitterbug\ pass\ benefits\ for\ parents\-in\-law|jitterbug\ pass\ benefit\ for\ mothers\-in\-law|jitterbug\ pass\ benefits\ for\ mothers\-in\-law|jitterbug\ pass\ benefit\ for\ fathers\-in\-law|jitterbug\ pass\ benefits\ for\ fathers\-in\-law|jitterbug\ pass\ benefit\ for\ sisters\-in\-law|jitterbug\ pass\ benefits\ for\ sisters\-in\-law|jitterbug\ pass\ benefit\ for\ brothers\-in\-law|jitterbug\ pass\ benefits\ for\ brothers\-in\-law|jitterbug\ pass\ benefit\ check|jitterbug\ pass\ benefits\ check|jitterbug\ pass\ benefit\ payout|jitterbug\ pass\ benefits\ payout|jitterbug\ pass\ benefit\ app|jitterbug\ pass\ benefits\ app|jitterbug\ pass\ benefit\ portal|jitterbug\ pass\ benefits\ portal|jitterbug\ pass\ benefit\ account|jitterbug\ pass\ benefits\ account|jitterbug\ pass\ benefit\ balance|jitterbug\ pass\ benefits\ balance|jitterbug\ pass\ benefit\ \$2500|jitterbug\ pass\ benefits\ \$2500|jitterbug\ pass\ benefit\ worth\ \$2500|jitterbug\ pass\ benefits\ worth\ \$2500|jitterbug\ pass\ benefit\ up\ to\ \$2500|jitterbug\ pass\ benefits\ up\ to\ \$2500|jitterbug\ pass\ benefit\ \$100|jitterbug\ pass\ benefits\ \$100|jitterbug\ pass\ benefit\ \$425|jitterbug\ pass\ benefits\ \$425|jitterbug\ pass\ benefit\ \$475|jitterbug\ pass\ benefits\ \$475|jitterbug\ pass\ benefit\ each\ month|jitterbug\ pass\ benefits\ each\ month|jitterbug\ pass\ benefit\ every\ month|jitterbug\ pass\ benefits\ every\ month|jitterbug\ pass\ benefit\ each\ year|jitterbug\ pass\ benefits\ each\ year|jitterbug\ pass\ benefit\ every\ year|jitterbug\ pass\ benefits\ every\ year|jitterbug\ pass\ benefit\ each\ week|jitterbug\ pass\ benefits\ each\ week|jitterbug\ pass\ benefit\ every\ week|jitterbug\ pass\ benefits\ every\ week|jitterbug\ pass\ benefit\ each\ day|jitterbug\ pass\ benefits\ each\ day|jitterbug\ pass\ benefit\ every\ day|jitterbug\ pass\ benefits\ every\ day|jitterbug\ pass\ benefit\ per\ week|jitterbug\ pass\ benefits\ per\ week|jitterbug\ pass\ benefit\ per\ day|jitterbug\ pass\ benefits\ per\ day|jitterbug\ pass\ benefit;|jitterbug\ pass\ benefits;|jitterbug\ pass\ benefit,|jitterbug\ pass\ benefits,|jitterbug\ pass\ benefit\ check\ for\ employees|jitterbug\ pass\ benefits\ check\ for\ employees|jitterbug\ pass\ benefit\ account\ for\ staff|jitterbug\ pass\ benefits\ account\ for\ staff|free\ jitterbug\ pass\ benefits\ for\ all\ staff|free\ jitterbug\ pass\ benefit\ for\ all\ employees|free\ jitterbug\ pass\ benefits\ for\ all\ employees|free\ jitterbug\ pass\ benefits\ for\ team|free\ jitterbug\ pass\ benefit\ for\ volunteers|free\ jitterbug\ pass\ benefits\ for\ volunteers|free\ jitterbug\ pass\ benefit\ for\ workers|free\ jitterbug\ pass\ benefits\ for\ workers|free\ jitterbug\ pass\ benefit\ for\ everyone|free\ jitterbug\ pass\ benefits\ for\ everyone|free\ jitterbug\ pass\ benefit\ for\ team\ members|free\ jitterbug\ pass\ benefits\ for\ team\ members|free\ jitterbug\ pass\ benefit\ for\ colleagues|free\ jitterbug\ pass\ benefits\ for\ colleagues|includes\ jitterbug\ pass\ benefit\ for\ staff|includes\ jitterbug\ pass\ benefits\ for\ staff|includes\ jitterbug\ pass\ benefit\ for\ employees|includes\ jitterbug\ pass\ benefits\ for\ employees|includes\ jitterbug\ pass\ benefit\ for\ all\ staff|includes\ jitterbug\ pass\ benefits\ for\ all\ staff|includes\ jitterbug\ pass\ benefit\ for\ all\ employees|includes\ jitterbug\ pass\ benefits\ for\ all\ employees|includes\ jitterbug\ pass\ benefit\ for\ team|includes\ jitterbug\ pass\ benefits\ for\ team|includes\ jitterbug\ pass\ benefit\ for\ volunteers|includes\ jitterbug\ pass\ benefits\ for\ volunteers|includes\ jitterbug\ pass\ benefit\ for\ workers|includes\ jitterbug\ pass\ benefits\ for\ workers|includes\ jitterbug\ pass\ benefit\ for\ everyone|includes\ jitterbug\ pass\ benefits\ for\ everyone|includes\ jitterbug\ pass\ benefit\ for\ team\ members|includes\ jitterbug\ pass\ benefits\ for\ team\ members|includes\ jitterbug\ pass\ benefit\ for\ colleagues|includes\ jitterbug\ pass\ benefits\ for\ colleagues|with\ jitterbug\ pass\ benefit\ for\ staff|with\ jitterbug\ pass\ benefits\ for\ staff|with\ jitterbug\ pass\ benefit\ for\ employees|with\ jitterbug\ pass\ benefits\ for\ employees|with\ jitterbug\ pass\ benefit\ for\ all\ staff|with\ jitterbug\ pass\ benefits\ for\ all\ staff|with\ jitterbug\ pass\ benefit\ for\ all\ employees|with\ jitterbug\ pass\ benefits\ for\ all\ employees|with\ jitterbug\ pass\ benefit\ for\ team|with\ jitterbug\ pass\ benefits\ for\ team|with\ jitterbug\ pass\ benefit\ for\ volunteers|with\ jitterbug\ pass\ benefits\ for\ volunteers|with\ jitterbug\ pass\ benefit\ for\ workers|with\ jitterbug\ pass\ benefits\ for\ workers|with\ jitterbug\ pass\ benefit\ for\ everyone|with\ jitterbug\ pass\ benefits\ for\ everyone|with\ jitterbug\ pass\ benefit\ for\ team\ members|with\ jitterbug\ pass\ benefits\ for\ team\ members|with\ jitterbug\ pass\ benefit\ for\ colleagues|with\ jitterbug\ pass\ benefits\ for\ colleagues|our\ jitterbug\ pass\ benefits\ for\ employees|our\ jitterbug\ pass\ benefit\ for\ all\ staff|our\ jitterbug\ pass\ benefits\ for\ all\ staff|our\ jitterbug\ pass\ benefit\ for\ all\ employees|our\ jitterbug\ pass\ benefits\ for\ all\ employees|our\ jitterbug\ pass\ benefits\ for\ team|our\ jitterbug\ pass\ benefit\ for\ volunteers|our\ jitterbug\ pass\ benefits\ for\ volunteers|our\ jitterbug\ pass\ benefit\ for\ workers|our\ jitterbug\ pass\ benefits\ for\ workers|our\ jitterbug\ pass\ benefit\ for\ everyone|our\ jitterbug\ pass\ benefits\ for\ everyone|our\ jitterbug\ pass\ benefit\ for\ team\ members|our\ jitterbug\ pass\ benefits\ for\ team\ members|our\ jitterbug\ pass\ benefit\ for\ colleagues|our\ jitterbug\ pass\ benefits\ for\ colleagues|your\ jitterbug\ pass\ benefits\ for\ staff|your\ jitterbug\ pass\ benefit\ for\ employees|your\ jitterbug\ pass\ benefits\ for\ employees|your\ jitterbug\ pass\ benefit\ for\ all\ staff|your\ jitterbug\ pass\ benefits\ for\ all\ staff|your\ jitterbug\ pass\ benefit\ for\ all\ employees|your\ jitterbug\ pass\ benefits\ for\ all\ employees|your\ jitterbug\ pass\ benefit\ for\ team|your\ jitterbug\ pass\ benefits\ for\ team|your\ jitterbug\ pass\ benefit\ for\ volunteers|your\ jitterbug\ pass\ benefits\ for\ volunteers|your\ jitterbug\ pass\ benefit\ for\ workers|your\ jitterbug\ pass\ benefits\ for\ workers|your\ jitterbug\ pass\ benefit\ for\ everyone|your\ jitterbug\ pass\ benefits\ for\ everyone|your\ jitterbug\ pass\ benefit\ for\ team\ members|your\ jitterbug\ pass\ benefits\ for\ team\ members|your\ jitterbug\ pass\ benefit\ for\ colleagues|your\ jitterbug\ pass\ benefits\ for\ colleagues|jitterbug\ pass\ benefit\ for\ widows|jitterbug\ pass\ benefits\ for\ widows|jitterbug\ pass\ benefit\ for\ widowers|jitterbug\ pass\ benefits\ for\ widowers|jitterbug\ pass\ benefit\ for\ orphans|jitterbug\ pass\ benefits\ for\ orphans|jitterbug\ pass\ benefit\ for\ foster\ parents|jitterbug\ pass\ benefits\ for\ foster\ parents|jitterbug\ pass\ benefit\ for\ single\ parents|jitterbug\ pass\ benefits\ for\ single\ parents|jitterbug\ pass\ benefit\ for\ new\ parents|jitterbug\ pass\ benefits\ for\ new\ parents|jitterbug\ pass\ benefit\ for\ expecting\ mothers|jitterbug\ pass\ benefits\ for\ expecting\ mothers|jitterbug\ pass\ benefit\ for\ pregnant\ women|jitterbug\ pass\ benefits\ for\ pregnant\ women|jitterbug\ pass\ benefit\ helpline|jitterbug\ pass\ benefits\ helpline|jitterbug\ pass\ benefit\ hotline|jitterbug\ pass\ benefits\ hotline|jitterbug\ pass\ benefit\ center|jitterbug\ pass\ benefits\ center|jitterbug\ pass\ benefit\ centre|jitterbug\ pass\ benefits\ centre|jitterbug\ pass\ benefit\ office|jitterbug\ pass\ benefits\ office|jitterbug\ pass\ benefit\ desk|jitterbug\ pass\ benefits\ desk|jitterbug\ pass\ benefit\ line|jitterbug\ pass\ benefits\ line|jitterbug\ pass\ benefit\ \$3000|jitterbug\ pass\ benefits\ \$3000|jitterbug\ pass\ benefit\ worth\ \$3000|jitterbug\ pass\ benefits\ worth\ \$3000|jitterbug\ pass\ benefit\ up\ to\ \$3000|jitterbug\ pass\ benefits\ up\ to\ \$3000|jitterbug\ pass\ benefit\ \$525|jitterbug\ pass\ benefits\ \$525|jitterbug\ pass\ benefit\ \$575|jitterbug\ pass\ benefits\ \$575|jitterbug\ pass\ benefit\ twice\ a\ month|jitterbug\ pass\ benefits\ twice\ a\ month|jitterbug\ pass\ benefit\ twice\ a\ year|jitterbug\ pass\ benefits\ twice\ a\ year|jitterbug\ pass\ benefit\ once\ a\ month|jitterbug\ pass\ benefits\ once\ a\ month|jitterbug\ pass\ benefit\ once\ a\ year|jitterbug\ pass\ benefits\ once\ a\ year|jitterbug\ pass\ benefit\.\.|jitterbug\ pass\ benefits\.\.|free\ jitterbug\-pass\ benefit|free\ jitterbug\-pass\ benefits|includes\ jitterbug\-pass\ benefit|includes\ jitterbug\-pass\ benefits|with\ jitterbug\-pass\ benefit|with\ jitterbug\-pass\ benefits|our\ jitterbug\-pass\ benefit|our\ jitterbug\-pass\ benefits|your\ jitterbug\-pass\ benefit|your\ jitterbug\-pass\ benefits|a\ jitterbug\-pass\ benefits|the\ jitterbug\-pass\ benefit|monthly\ jitterbug\-pass\ benefit|monthly\ jitterbug\-pass\ benefits|annual\ jitterbug\-pass\ benefit|annual\ jitterbug\-pass\ benefits|generous\ jitterbug\-pass\ benefit|generous\ jitterbug\-pass\ benefits|paid\ jitterbug\-pass\ benefit|paid\ jitterbug\-pass\ benefits|jitterbug\-pass\ benefits\ for\ employees|jitterbug\-pass\ benefits\ for\ all\ staff|jitterbug\-pass\ benefits\ for\ all\ employees|jitterbug\-pass\ benefits\ for\ team|jitterbug\-pass\ benefit\ for\ volunteers|jitterbug\-pass\ benefits\ for\ volunteers|jitterbug\-pass\ benefit\ for\ workers|jitterbug\-pass\ benefits\ for\ workers|jitterbug\-pass\ benefit\ for\ everyone|jitterbug\-pass\ benefits\ for\ everyone|jitterbug\-pass\ benefit\ for\ team\ members|jitterbug\-pass\ benefits\ for\ team\ members|jitterbug\-pass\ benefit\ for\ colleagues|jitterbug\-pass\ benefits\ for\ colleagues|jitterbug\-pass\ benefit\ for\ contractors|jitterbug\-pass\ benefits\ for\ contractors|jitterbug\-pass\ benefit\ for\ interns|jitterbug\-pass\ benefits\ for\ interns|jitterbug\-pass\ benefit\ package|jitterbug\-pass\ benefits\ package|jitterbug\-pass\ benefit\ scheme|jitterbug\-pass\ benefits\ scheme|jitterbug\-pass\ benefit\ policy|jitterbug\-pass\ benefits\ policy|jitterbug\-pass\ benefit\ perk|jitterbug\-pass\ benefits\ perk|jitterbug\-pass\ benefit\ options|jitterbug\-pass\ benefits\ options|jitterbug\ pass\ benefit\ \$3500|jitterbug\ pass\ benefits\ \$3500|jitterbug\ pass\ benefit\ worth\ \$3500|jitterbug\ pass\ benefits\ worth\ \$3500|jitterbug\ pass\ benefit\ up\ to\ \$3500|jitterbug\ pass\ benefits\ up\ to\ \$3500|jitterbug\ pass\ benefit\ \$625|jitterbug\ pass\ benefits\ \$625|jitterbug\ pass\ benefit\ \$675|jitterbug\ pass\ benefits\ \$675|jitterbug\ pass\ benefit\ for\ stepparents|jitterbug\ pass\ benefits\ for\ stepparents|jitterbug\ pass\ benefit\ for\ stepmothers|jitterbug\ pass\ benefits\ for\ stepmothers|jitterbug\ pass\ benefit\ for\ stepfathers|jitterbug\ pass\ benefits\ for\ stepfathers|jitterbug\ pass\ benefit\ for\ godparents|jitterbug\ pass\ benefits\ for\ godparents|jitterbug\ pass\ benefit\ for\ godmothers|jitterbug\ pass\ benefits\ for\ godmothers|jitterbug\ pass\ benefit\ for\ godfathers|jitterbug\ pass\ benefits\ for\ godfathers|jitterbug\ pass\ benefit\ for\ boyfriends|jitterbug\ pass\ benefits\ for\ boyfriends|jitterbug\ pass\ benefit\ for\ girlfriends|jitterbug\ pass\ benefits\ for\ girlfriends|jitterbug\ pass\ benefit\ marketplace|jitterbug\ pass\ benefits\ marketplace|jitterbug\ pass\ benefit\ store|jitterbug\ pass\ benefits\ store|jitterbug\ pass\ benefit\ shop|jitterbug\ pass\ benefits\ shop|jitterbug\ pass\ benefit\ catalog|jitterbug\ pass\ benefits\ catalog|jitterbug\ pass\ benefit\ catalogue|jitterbug\ pass\ benefits\ catalogue|jitterbug\ pass\ benefit\ directory|jitterbug\ pass\ benefits\ directory|jitterbug\ pass\ benefit\ guide|jitterbug\ pass\ benefits\ guide|jitterbug\ pass\ benefit\ handbook|jitterbug\ pass\ benefits\ handbook|jitterbug\ pass\ benefit\ every\ other\ month|jitterbug\ pass\ benefits\ every\ other\ month|jitterbug\ pass\ benefit\ every\ other\ year|jitterbug\ pass\ benefits\ every\ other\ year|jitterbug\ pass\ benefit\ every\ other\ week|jitterbug\ pass\ benefits\ every\ other\ week|jitterbug\ pass\ benefit\ twice\ weekly|jitterbug\ pass\ benefits\ twice\ weekly|jitterbug\ pass\ benefit\ twice\ monthly|jitterbug\ pass\ benefits\ twice\ monthly|jitterbug\ pass\ benefit\ twice\ yearly|jitterbug\ pass\ benefits\ twice\ yearly|jitterbug\ pass\ benefit\ once\ weekly|jitterbug\ pass\ benefits\ once\ weekly|jitterbug\ pass\ benefits\.\.\.|"jitterbug\ pass\ benefit"|"jitterbug\ pass\ benefits"|'jitterbug\ pass\ benefit'|'jitterbug\ pass\ benefits'|“jitterbug\ pass\ benefit”|“jitterbug\ pass\ benefits”|‘jitterbug\ pass\ benefit’|‘jitterbug\ pass\ benefits’|\[jitterbug\ pass\ benefit\]|\[jitterbug\ pass\ benefits\]|\{jitterbug\ pass\ benefit\}|\{jitterbug\ pass\ benefits\}|«jitterbug\ pass\ benefit»|«jitterbug\ pass\ benefits»|\(jitterbug\ pass\ benefit|\(jitterbug\ pass\ benefits|\[jitterbug\ pass\ benefit|\[jitterbug\ pass\ benefits|jitterbug​\ pass\ benefit|jitterbug​\ pass\ benefits|jitterbug\ pass\ bene​fit|jitterbug\ pass\ bene​fits|jitterbug‌\ pass\ benefit|jitterbug‌\ pass\ benefits|jitterbug\ pass\ bene‌fit|jitterbug\ pass\ bene‌fits|jitterbug‍\ pass\ benefit|jitterbug‍\ pass\ benefits|jitterbug\ pass\ bene‍fit|jitterbug\ pass\ bene‍fits|jitterbug­\ pass\ benefit|jitterbug­\ pass\ benefits|jitterbug\ pass\ bene­fit|jitterbug\ pass\ bene­fits|jitterbug⁠\ pass\ benefit|jitterbug⁠\ pass\ benefits|jitterbug\ pass\ bene⁠fit|jitterbug\ pass\ bene⁠fits|jitterbug﻿\ pass\ benefit|jitterbug﻿\ pass\ benefits|jitterbug\ pass\ bene﻿fit|jitterbug\ pass\ bene﻿fits|jitterbug\ pass\ benefit\ \&\ perks|jitterbug\ pass\ benefits\ \&\ perks|jitterbug\ pass\ benefit\ \+\ perks|jitterbug\ pass\ benefits\ \+\ perks|jitterbug\ pass\ benefit\ \&\ benefits|jitterbug\ pass\ benefits\ \&\ benefits|jitterbug\ pass\ benefit\ \+\ benefits|jitterbug\ pass\ benefits\ \+\ benefits|jitterbug\ pass\ benefit\ \&\ extras|jitterbug\ pass\ benefits\ \&\ extras|jitterbug\ pass\ benefit\ \+\ extras|jitterbug\ pass\ benefits\ \+\ extras|plus\ jitterbug\ pass\ benefit|plus\ jitterbug\ pass\ benefits|plus\ jitterbug\ pass\ benefit\ program|plus\ jitterbug\ pass\ benefits\ program|also\ jitterbug\ pass\ benefit|also\ jitterbug\ pass\ benefits|also\ jitterbug\ pass\ benefit\ program|also\ jitterbug\ pass\ benefits\ program|our\ jitterbug\ pass\ benefit\ scheme|our\ jitterbug\ pass\ benefits\ scheme|our\ jitterbug\ pass\ benefit\ perk|our\ jitterbug\ pass\ benefits\ perk|your\ jitterbug\ pass\ benefits\ program|your\ jitterbug\ pass\ benefits\ plan|your\ jitterbug\ pass\ benefit\ package|your\ jitterbug\ pass\ benefits\ package|your\ jitterbug\ pass\ benefit\ scheme|your\ jitterbug\ pass\ benefits\ scheme|your\ jitterbug\ pass\ benefit\ perk|your\ jitterbug\ pass\ benefits\ perk|the\ jitterbug\ pass\ benefits\ program|the\ jitterbug\ pass\ benefits\ scheme|the\ jitterbug\ pass\ benefits\ perk|a\ jitterbug\ pass\ benefits\ scheme|a\ jitterbug\ pass\ benefits\ perk|free\ jitterbug\ pass\ benefit\ package|free\ jitterbug\ pass\ benefits\ package|free\ jitterbug\ pass\ benefit\ scheme|free\ jitterbug\ pass\ benefits\ scheme|free\ jitterbug\ pass\ benefit\ perk|free\ jitterbug\ pass\ benefits\ perk|staff\ jitterbug\ pass\ benefits\ program|staff\ jitterbug\ pass\ benefit\ plan|staff\ jitterbug\ pass\ benefits\ plan|staff\ jitterbug\ pass\ benefit\ package|staff\ jitterbug\ pass\ benefits\ package|staff\ jitterbug\ pass\ benefit\ scheme|staff\ jitterbug\ pass\ benefits\ scheme|staff\ jitterbug\ pass\ benefit\ perk|staff\ jitterbug\ pass\ benefits\ perk|employee\ jitterbug\ pass\ benefits\ plan|employee\ jitterbug\ pass\ benefit\ package|employee\ jitterbug\ pass\ benefits\ package|employee\ jitterbug\ pass\ benefit\ scheme|employee\ jitterbug\ pass\ benefits\ scheme|employee\ jitterbug\ pass\ benefit\ perk|employee\ jitterbug\ pass\ benefits\ perk|monthly\ jitterbug\ pass\ benefit\ scheme|monthly\ jitterbug\ pass\ benefits\ scheme|monthly\ jitterbug\ pass\ benefit\ perk|monthly\ jitterbug\ pass\ benefits\ perk|annual\ jitterbug\ pass\ benefits\ program|annual\ jitterbug\ pass\ benefits\ plan|annual\ jitterbug\ pass\ benefits\ package|annual\ jitterbug\ pass\ benefit\ scheme|annual\ jitterbug\ pass\ benefits\ scheme|annual\ jitterbug\ pass\ benefit\ perk|annual\ jitterbug\ pass\ benefits\ perk|generous\ jitterbug\ pass\ benefits\ plan|generous\ jitterbug\ pass\ benefits\ package|generous\ jitterbug\ pass\ benefit\ scheme|generous\ jitterbug\ pass\ benefits\ scheme|generous\ jitterbug\ pass\ benefit\ perk|generous\ jitterbug\ pass\ benefits\ perk|paid\ jitterbug\ pass\ benefit\ program|paid\ jitterbug\ pass\ benefits\ program|paid\ jitterbug\ pass\ benefit\ plan|paid\ jitterbug\ pass\ benefits\ plan|paid\ jitterbug\ pass\ benefit\ package|paid\ jitterbug\ pass\ benefits\ package|paid\ jitterbug\ pass\ benefit\ scheme|paid\ jitterbug\ pass\ benefits\ scheme|paid\ jitterbug\ pass\ benefit\ perk|paid\ jitterbug\ pass\ benefits\ perk|includes\ jitterbug\ pass\ benefits\ program|includes\ jitterbug\ pass\ benefit\ plan|includes\ jitterbug\ pass\ benefits\ plan|includes\ jitterbug\ pass\ benefit\ package|includes\ jitterbug\ pass\ benefits\ package|includes\ jitterbug\ pass\ benefit\ scheme|includes\ jitterbug\ pass\ benefits\ scheme|includes\ jitterbug\ pass\ benefit\ perk|includes\ jitterbug\ pass\ benefits\ perk|with\ jitterbug\ pass\ benefit\ program|with\ jitterbug\ pass\ benefits\ program|with\ jitterbug\ pass\ benefit\ plan|with\ jitterbug\ pass\ benefits\ plan|with\ jitterbug\ pass\ benefit\ package|with\ jitterbug\ pass\ benefits\ package|with\ jitterbug\ pass\ benefit\ scheme|with\ jitterbug\ pass\ benefits\ scheme|with\ jitterbug\ pass\ benefit\ perk|with\ jitterbug\ pass\ benefits\ perk|jitterbug\ pass\ benefit\ for\ fiances|jitterbug\ pass\ benefits\ for\ fiances|jitterbug\ pass\ benefit\ for\ fiancees|jitterbug\ pass\ benefits\ for\ fiancees|jitterbug\ pass\ benefit\ for\ roommates|jitterbug\ pass\ benefits\ for\ roommates|jitterbug\ pass\ benefit\ for\ housemates|jitterbug\ pass\ benefits\ for\ housemates|jitterbug\ pass\ benefit\ for\ neighbors|jitterbug\ pass\ benefits\ for\ neighbors|jitterbug\ pass\ benefit\ for\ neighbours|jitterbug\ pass\ benefits\ for\ neighbours|jitterbug\ pass\ benefit\ for\ guests|jitterbug\ pass\ benefits\ for\ guests|jitterbug\ pass\ benefit\ for\ visitors|jitterbug\ pass\ benefits\ for\ visitors|jitterbug\ pass\ benefit\ lounge|jitterbug\ pass\ benefits\ lounge|jitterbug\ pass\ benefit\ room|jitterbug\ pass\ benefits\ room|jitterbug\ pass\ benefit\ space|jitterbug\ pass\ benefits\ space|jitterbug\ pass\ benefit\ area|jitterbug\ pass\ benefits\ area|jitterbug\ pass\ benefit\ zone|jitterbug\ pass\ benefits\ zone|jitterbug\ pass\ benefit\ corner|jitterbug\ pass\ benefits\ corner|jitterbug\ pass\ benefit\ hub|jitterbug\ pass\ benefits\ hub|jitterbug\ pass\ benefit\ club|jitterbug\ pass\ benefits\ club|jitterbug\ pass\ benefit\ \$4000|jitterbug\ pass\ benefits\ \$4000|jitterbug\ pass\ benefit\ worth\ \$4000|jitterbug\ pass\ benefits\ worth\ \$4000|jitterbug\ pass\ benefit\ up\ to\ \$4000|jitterbug\ pass\ benefits\ up\ to\ \$4000|jitterbug\ pass\ benefit\ \$725|jitterbug\ pass\ benefits\ \$725|jitterbug\ pass\ benefit\ \$775|jitterbug\ pass\ benefits\ \$775|jitterbug\ pass\ benefit\ every\ fortnight|jitterbug\ pass\ benefits\ every\ fortnight|jitterbug\ pass\ benefit\ fortnightly|jitterbug\ pass\ benefits\ fortnightly|jitterbug\ pass\ benefit\ biweekly|jitterbug\ pass\ benefits\ biweekly|jitterbug\ pass\ benefit\ every\ two\ weeks|jitterbug\ pass\ benefits\ every\ two\ weeks|jitterbug\ pass\ benefit\ every\ two\ months|jitterbug\ pass\ benefits\ every\ two\ months|jitterbug\ pass\ benefit\~|jitterbug\ pass\ benefits\~|jitterbug\ pass\ benefit\*|jitterbug\ pass\ benefits\*|jitterbug\ pass\ benefit\ for\ landlords|jitterbug\ pass\ benefits\ for\ landlords|jitterbug\ pass\ benefit\ for\ landladies|jitterbug\ pass\ benefits\ for\ landladies|jitterbug\ pass\ benefit\ for\ tenants|jitterbug\ pass\ benefits\ for\ tenants|jitterbug\ pass\ benefit\ for\ renters|jitterbug\ pass\ benefits\ for\ renters|jitterbug\ pass\ benefit\ for\ homeowners|jitterbug\ pass\ benefits\ for\ homeowners|jitterbug\ pass\ benefit\ for\ residents|jitterbug\ pass\ benefits\ for\ residents|jitterbug\ pass\ benefit\ for\ occupants|jitterbug\ pass\ benefits\ for\ occupants|jitterbug\ pass\ benefit\ for\ dwellers|jitterbug\ pass\ benefits\ for\ dwellers|jitterbug\ pass\ benefit\ for\ lodgers|jitterbug\ pass\ benefits\ for\ lodgers|jitterbug\ pass\ benefit\ for\ boarders|jitterbug\ pass\ benefits\ for\ boarders|jitterbug\ pass\ benefit\ arena|jitterbug\ pass\ benefits\ arena|jitterbug\ pass\ benefit\ stadium|jitterbug\ pass\ benefits\ stadium|jitterbug\ pass\ benefit\ venue|jitterbug\ pass\ benefits\ venue|jitterbug\ pass\ benefit\ campus|jitterbug\ pass\ benefits\ campus|jitterbug\ pass\ benefit\ facility|jitterbug\ pass\ benefits\ facility|jitterbug\ pass\ benefit\ complex|jitterbug\ pass\ benefits\ complex|jitterbug\ pass\ benefit\ pavilion|jitterbug\ pass\ benefits\ pavilion|jitterbug\ pass\ benefit\ terrace|jitterbug\ pass\ benefits\ terrace|jitterbug\ pass\ benefit\ balcony|jitterbug\ pass\ benefits\ balcony|jitterbug\ pass\ benefit\ deck|jitterbug\ pass\ benefits\ deck|jitterbug\ pass\ benefit\ patio|jitterbug\ pass\ benefits\ patio|jitterbug\ pass\ benefit\ \$4500|jitterbug\ pass\ benefits\ \$4500|jitterbug\ pass\ benefit\ worth\ \$4500|jitterbug\ pass\ benefits\ worth\ \$4500|jitterbug\ pass\ benefit\ up\ to\ \$4500|jitterbug\ pass\ benefits\ up\ to\ \$4500|jitterbug\ pass\ benefit\ \$825|jitterbug\ pass\ benefits\ \$825|jitterbug\ pass\ benefit\ \$875|jitterbug\ pass\ benefits\ \$875|jitterbug\ pass\ benefit\ each\ quarter|jitterbug\ pass\ benefits\ each\ quarter|jitterbug\ pass\ benefit\ per\ quarter|jitterbug\ pass\ benefits\ per\ quarter|jitterbug\ pass\ benefit\ every\ semester|jitterbug\ pass\ benefits\ every\ semester|jitterbug\ pass\ benefit\ each\ semester|jitterbug\ pass\ benefits\ each\ semester|jitterbug\ pass\ benefit\ per\ semester|jitterbug\ pass\ benefits\ per\ semester|jitterbug\ pass\ benefit\ every\ trimester|jitterbug\ pass\ benefits\ every\ trimester|jitterbug\ pass\ benefit\^|jitterbug\ pass\ benefits\^|jitterbug\ pass\ benefit\#|jitterbug\ pass\ benefits\#|jitterbug\ pass\ benefit@|jitterbug\ pass\ benefits@|•jitterbug\ pass\ benefit|•jitterbug\ pass\ benefits|\*\ jitterbug\ pass\ benefit|\*\ jitterbug\ pass\ benefits|>\ jitterbug\ pass\ benefit|>\ jitterbug\ pass\ benefits|—\ jitterbug\ pass\ benefit|—\ jitterbug\ pass\ benefits|–\ jitterbug\ pass\ benefit|–\ jitterbug\ pass\ benefits|enjoy\ jitterbug\ pass\ benefit|enjoy\ jitterbug\ pass\ benefits|enjoy\ jitterbug\ pass\ benefit\ program|enjoy\ jitterbug\ pass\ benefits\ program|get\ jitterbug\ pass\ benefit|get\ jitterbug\ pass\ benefits|get\ jitterbug\ pass\ benefit\ program|get\ jitterbug\ pass\ benefits\ program|receive\ jitterbug\ pass\ benefit|receive\ jitterbug\ pass\ benefits|receive\ jitterbug\ pass\ benefit\ program|receive\ jitterbug\ pass\ benefits\ program|offering\ jitterbug\ pass\ benefit|offering\ jitterbug\ pass\ benefits|offering\ jitterbug\ pass\ benefit\ program|offering\ jitterbug\ pass\ benefits\ program|providing\ jitterbug\ pass\ benefit|providing\ jitterbug\ pass\ benefits|providing\ jitterbug\ pass\ benefit\ program|providing\ jitterbug\ pass\ benefits\ program|featuring\ jitterbug\ pass\ benefit|featuring\ jitterbug\ pass\ benefits|featuring\ jitterbug\ pass\ benefit\ program|featuring\ jitterbug\ pass\ benefits\ program|jitterbug\ pass\ benefit\ \&\ rewards|jitterbug\ pass\ benefits\ \&\ rewards|jitterbug\ pass\ benefit\ \+\ rewards|jitterbug\ pass\ benefits\ \+\ rewards|jitterbug\ pass\ benefit\ \&\ savings|jitterbug\ pass\ benefits\ \&\ savings|jitterbug\ pass\ benefit\ \+\ savings|jitterbug\ pass\ benefits\ \+\ savings|jitterbug\ pass\ benefit\ \&\ discounts|jitterbug\ pass\ benefits\ \&\ discounts|jitterbug\ pass\ benefit\ \+\ discounts|jitterbug\ pass\ benefits\ \+\ discounts|‹jitterbug\ pass\ benefit›|‹jitterbug\ pass\ benefits›|„jitterbug\ pass\ benefit“|„jitterbug\ pass\ benefits“|〈jitterbug\ pass\ benefit〉|〈jitterbug\ pass\ benefits〉|​jitterbug\ pass\ benefit|​jitterbug\ pass\ benefits|jitterbug\ pass\ benefit​|jitterbug\ pass\ benefits​|⁠jitterbug\ pass\ benefit|⁠jitterbug\ pass\ benefits|jitterbug\ pass\ benefit⁠|jitterbug\ pass\ benefits⁠|﻿jitterbug\ pass\ benefit|﻿jitterbug\ pass\ benefits|jitterbug\ pass\ benefit﻿|jitterbug\ pass\ benefits﻿|great\ jitterbug\ pass\ benefit|great\ jitterbug\ pass\ benefits|great\ jitterbug\ pass\ benefit\ program|discounted\ jitterbug\ pass\ benefit|discounted\ jitterbug\ pass\ benefits|discounted\ jitterbug\ pass\ benefit\ program|employer\-paid\ jitterbug\ pass\ benefit|employer\-paid\ jitterbug\ pass\ benefits|employer\-paid\ jitterbug\ pass\ benefit\ program|company\-paid\ jitterbug\ pass\ benefit|company\-paid\ jitterbug\ pass\ benefits|company\-paid\ jitterbug\ pass\ benefit\ program|exclusive\ jitterbug\ pass\ benefit|exclusive\ jitterbug\ pass\ benefits|exclusive\ jitterbug\ pass\ benefit\ program|premium\ jitterbug\ pass\ benefit|premium\ jitterbug\ pass\ benefits|premium\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ after\ probation|jitterbug\ pass\ benefits\ after\ probation|jitterbug\ pass\ benefit\ for\ part\-time\ employees|jitterbug\ pass\ benefits\ for\ part\-time\ employees|jitterbug\ pass\ benefit\ for\ full\-time\ employees|jitterbug\ pass\ benefits\ for\ full\-time\ employees|jitterbug\ pass\ benefit\?\?|jitterbug\ pass\ benefits\?\?|jitterbug\ pass\ benefits!\?|jitterbug\ pass\ benefit\ for\ customers|jitterbug\ pass\ benefits\ for\ customers|jitterbug\ pass\ benefit\ for\ clients|jitterbug\ pass\ benefits\ for\ clients|jitterbug\ pass\ benefits\ for\ members|jitterbug\ pass\ benefit\ for\ subscribers|jitterbug\ pass\ benefits\ for\ subscribers|jitterbug\ pass\ benefit\ for\ patrons|jitterbug\ pass\ benefits\ for\ patrons|jitterbug\ pass\ benefit\ for\ shoppers|jitterbug\ pass\ benefits\ for\ shoppers|jitterbug\ pass\ benefit\ for\ buyers|jitterbug\ pass\ benefits\ for\ buyers|jitterbug\ pass\ benefit\ for\ users|jitterbug\ pass\ benefits\ for\ users|jitterbug\ pass\ benefit\ studio|jitterbug\ pass\ benefits\ studio|jitterbug\ pass\ benefit\ gymnasium|jitterbug\ pass\ benefits\ gymnasium|jitterbug\ pass\ benefit\ courtyard|jitterbug\ pass\ benefits\ courtyard|jitterbug\ pass\ benefit\ garden|jitterbug\ pass\ benefits\ garden|jitterbug\ pass\ benefit\ rooftop|jitterbug\ pass\ benefits\ rooftop|jitterbug\ pass\ benefit\ clubhouse|jitterbug\ pass\ benefits\ clubhouse|jitterbug\ pass\ benefit\ lodge|jitterbug\ pass\ benefits\ lodge|jitterbug\ pass\ benefit\ resort|jitterbug\ pass\ benefits\ resort|jitterbug\ pass\ benefit\ \$5000|jitterbug\ pass\ benefits\ \$5000|jitterbug\ pass\ benefit\ worth\ \$5000|jitterbug\ pass\ benefits\ worth\ \$5000|jitterbug\ pass\ benefit\ up\ to\ \$5000|jitterbug\ pass\ benefits\ up\ to\ \$5000|jitterbug\ pass\ benefit\ \$925|jitterbug\ pass\ benefits\ \$925|jitterbug\ pass\ benefit\ \$975|jitterbug\ pass\ benefits\ \$975|jitterbug\ pass\ benefit\ per\ annum|jitterbug\ pass\ benefits\ per\ annum|jitterbug\ pass\ benefit\ each\ trimester|jitterbug\ pass\ benefits\ each\ trimester|jitterbug\ pass\ benefit\ per\ trimester|jitterbug\ pass\ benefits\ per\ trimester|jitterbug\ pass\ benefit\ every\ academic\ year|jitterbug\ pass\ benefits\ every\ academic\ year|jitterbug\ pass\ benefit\ each\ academic\ year|jitterbug\ pass\ benefits\ each\ academic\ year|claim\ jitterbug\ pass\ benefit|claim\ jitterbug\ pass\ benefits|redeem\ jitterbug\ pass\ benefit|redeem\ jitterbug\ pass\ benefits|unlock\ jitterbug\ pass\ benefit|unlock\ jitterbug\ pass\ benefits|access\ jitterbug\ pass\ benefit|access\ jitterbug\ pass\ benefits|explore\ jitterbug\ pass\ benefit|explore\ jitterbug\ pass\ benefits|discover\ jitterbug\ pass\ benefit|discover\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ \&\ bonuses|jitterbug\ pass\ benefits\ \&\ bonuses|jitterbug\ pass\ benefit\ \+\ bonuses|jitterbug\ pass\ benefits\ \+\ bonuses|jitterbug\ pass\ benefit\ \&\ offers|jitterbug\ pass\ benefits\ \&\ offers|jitterbug\ pass\ benefit\ \+\ offers|jitterbug\ pass\ benefits\ \+\ offers|jitterbug\ pass\ benefit\ \&\ deals|jitterbug\ pass\ benefits\ \&\ deals|jitterbug\ pass\ benefit\ \+\ deals|jitterbug\ pass\ benefits\ \+\ deals|《jitterbug\ pass\ benefit》|《jitterbug\ pass\ benefits》|「jitterbug\ pass\ benefit」|「jitterbug\ pass\ benefits」|【jitterbug\ pass\ benefit】|【jitterbug\ pass\ benefits】|jitterbug\ pass\ benefit%|jitterbug\ pass\ benefits%|amazing\ jitterbug\ pass\ benefit|amazing\ jitterbug\ pass\ benefits|amazing\ jitterbug\ pass\ benefit\ program|wonderful\ jitterbug\ pass\ benefit|wonderful\ jitterbug\ pass\ benefits|wonderful\ jitterbug\ pass\ benefit\ program|outstanding\ jitterbug\ pass\ benefit|outstanding\ jitterbug\ pass\ benefits|outstanding\ jitterbug\ pass\ benefit\ program|exceptional\ jitterbug\ pass\ benefit|exceptional\ jitterbug\ pass\ benefits|exceptional\ jitterbug\ pass\ benefit\ program|special\ jitterbug\ pass\ benefit|special\ jitterbug\ pass\ benefits|special\ jitterbug\ pass\ benefit\ program|unique\ jitterbug\ pass\ benefit|unique\ jitterbug\ pass\ benefits|unique\ jitterbug\ pass\ benefit\ program|\$200\ jitterbug\ pass\ benefit|\$200\ jitterbug\ pass\ benefits|\$500\ jitterbug\ pass\ benefit|\$500\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ up\ to\ \$500|jitterbug\ pass\ benefits\ up\ to\ \$500|jitterbug\ pass\ benefit\ on\ fridays|jitterbug\ pass\ benefits\ on\ fridays|jitterbug\ pass\ benefit\ on\ weekends|jitterbug\ pass\ benefits\ on\ weekends|jitterbug\ pass\ benefit\ every\ friday|jitterbug\ pass\ benefit\ each\ friday|jitterbug\ pass\ benefit\ for\ athletes|jitterbug\ pass\ benefits\ for\ athletes|jitterbug\ pass\ benefit\ for\ players|jitterbug\ pass\ benefits\ for\ players|jitterbug\ pass\ benefit\ for\ coaches|jitterbug\ pass\ benefits\ for\ coaches|jitterbug\ pass\ benefit\ for\ referees|jitterbug\ pass\ benefits\ for\ referees|jitterbug\ pass\ benefit\ for\ spectators|jitterbug\ pass\ benefits\ for\ spectators|jitterbug\ pass\ benefit\ for\ fans|jitterbug\ pass\ benefits\ for\ fans|jitterbug\ pass\ benefit\ for\ supporters|jitterbug\ pass\ benefits\ for\ supporters|jitterbug\ pass\ benefit\ field|jitterbug\ pass\ benefits\ field|jitterbug\ pass\ benefit\ court|jitterbug\ pass\ benefits\ court|jitterbug\ pass\ benefit\ pitch|jitterbug\ pass\ benefits\ pitch|jitterbug\ pass\ benefit\ rink|jitterbug\ pass\ benefits\ rink|jitterbug\ pass\ benefit\ pool|jitterbug\ pass\ benefits\ pool|jitterbug\ pass\ benefit\ track|jitterbug\ pass\ benefits\ track|jitterbug\ pass\ benefit\ trail|jitterbug\ pass\ benefits\ trail|jitterbug\ pass\ benefit\ beach|jitterbug\ pass\ benefits\ beach|jitterbug\ pass\ benefit\ \$5500|jitterbug\ pass\ benefits\ \$5500|jitterbug\ pass\ benefit\ worth\ \$5500|jitterbug\ pass\ benefits\ worth\ \$5500|jitterbug\ pass\ benefit\ up\ to\ \$5500|jitterbug\ pass\ benefits\ up\ to\ \$5500|jitterbug\ pass\ benefit\ \$1025|jitterbug\ pass\ benefits\ \$1025|jitterbug\ pass\ benefit\ \$1075|jitterbug\ pass\ benefits\ \$1075|jitterbug\ pass\ benefit\ each\ season|jitterbug\ pass\ benefits\ each\ season|jitterbug\ pass\ benefit\ per\ season|jitterbug\ pass\ benefits\ per\ season|jitterbug\ pass\ benefit\ every\ term|jitterbug\ pass\ benefits\ every\ term|jitterbug\ pass\ benefit\ each\ term|jitterbug\ pass\ benefits\ each\ term|jitterbug\ pass\ benefit\ per\ term|jitterbug\ pass\ benefits\ per\ term|join\ jitterbug\ pass\ benefit|join\ jitterbug\ pass\ benefits|try\ jitterbug\ pass\ benefit|try\ jitterbug\ pass\ benefits|book\ jitterbug\ pass\ benefit|book\ jitterbug\ pass\ benefits|reserve\ jitterbug\ pass\ benefit|reserve\ jitterbug\ pass\ benefits|schedule\ jitterbug\ pass\ benefit|schedule\ jitterbug\ pass\ benefits|attend\ jitterbug\ pass\ benefit|attend\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ \&\ prizes|jitterbug\ pass\ benefits\ \&\ prizes|jitterbug\ pass\ benefit\ \+\ prizes|jitterbug\ pass\ benefits\ \+\ prizes|jitterbug\ pass\ benefit\ \&\ gifts|jitterbug\ pass\ benefits\ \&\ gifts|jitterbug\ pass\ benefit\ \+\ gifts|jitterbug\ pass\ benefits\ \+\ gifts|jitterbug\ pass\ benefit\ \&\ treats|jitterbug\ pass\ benefits\ \&\ treats|jitterbug\ pass\ benefit\ \+\ treats|jitterbug\ pass\ benefits\ \+\ treats|〔jitterbug\ pass\ benefit〕|〔jitterbug\ pass\ benefits〕|『jitterbug\ pass\ benefit』|『jitterbug\ pass\ benefits』|jitterbug\ pass\ benefit_|jitterbug\ pass\ benefits_|jitterbug\ pass\ benefit>|jitterbug\ pass\ benefits>|our\ weekly\ jitterbug\ pass\ benefit|our\ weekly\ jitterbug\ pass\ benefits|our\ monthly\ jitterbug\ pass\ benefit|our\ monthly\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefits\ of\ \$75|weekly\ jitterbug\ pass\ benefits\ package|jitterbug\ pass\ benefit\ for\ casual\ staff|jitterbug\ pass\ benefits\ for\ casual\ staff|jitterbug\ pass\ benefit\ for\ agency\ staff|jitterbug\ pass\ benefits\ for\ agency\ staff|jitterbug\ pass\ benefit\ for\ associates|jitterbug\ pass\ benefits\ for\ associates|jitterbug\ pass\ benefit\ for\ consultants|jitterbug\ pass\ benefits\ for\ consultants|jitterbug\ pass\ benefit\ for\ bar\ staff|jitterbug\ pass\ benefits\ for\ bar\ staff|jitterbug\ pass\ benefit\ for\ leadership|jitterbug\ pass\ benefits\ for\ leadership|jitterbug\ pass\ benefit\ for\ supervisors|jitterbug\ pass\ benefits\ for\ supervisors|jitterbug\ pass\ benefit\ of\ 200\ dollars|jitterbug\ pass\ benefits\ of\ 200\ dollars|jitterbug\ pass\ benefit\ for\ employees\ only|jitterbug\ pass\ benefits\ for\ employees\ only|jitterbug\ pass\ benefit\ up\ to\ \$50|jitterbug\ pass\ benefits\ up\ to\ \$50|jitterbug\ pass\ benefit\ \$50|jitterbug\ pass\ benefits\ \$50|jitterbug\ pass\ benefit\ \-\ free|jitterbug\ pass\ benefits\ \-\ free|jitterbug\ pass\ benefit\ starting\ now|jitterbug\ pass\ benefits\ starting\ now|unlimited\ jitterbug\ pass\ benefit|unlimited\ jitterbug\ pass\ benefits|unlimited\ jitterbug\ pass\ benefit\ program|full\ jitterbug\ pass\ benefit|full\ jitterbug\ pass\ benefits|full\ jitterbug\ pass\ benefit\ program|comprehensive\ jitterbug\ pass\ benefit|comprehensive\ jitterbug\ pass\ benefits|comprehensive\ jitterbug\ pass\ benefit\ program|onsite\ jitterbug\ pass\ benefit|onsite\ jitterbug\ pass\ benefits|onsite\ jitterbug\ pass\ benefit\ program|on\-site\ jitterbug\ pass\ benefit|on\-site\ jitterbug\ pass\ benefits|on\-site\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ programme|jitterbug\ pass\ benefits\ programme|jitterbug\ pass\ benefit\ programmes|jitterbug\ pass\ benefit\ \(annual\)|jitterbug\ pass\ benefits\ \(annual\)|jitterbug\ pass\ benefit\ covered|jitterbug\ pass\ benefits\ covered|jitterbug\ pass\ benefit\ upon\ joining|jitterbug\ pass\ benefits\ upon\ joining|jitterbug\ pass\ benefit\ on\ joining|jitterbug\ pass\ benefit\ when\ you\ join|jitterbug\ pass\ benefit\ program:|jitterbug\ pass\ benefit\ program\?|jitterbug\ pass\ benefits\ program:|\*\*jitterbug\ pass\ benefit\ program\*\*|\*jitterbug\ pass\ benefit\ program\*|jitterbug\ pass\ benefit\ deals|jitterbug\ pass\ benefit\ offers|jitterbug\ pass\ benefits\ deals|jitterbug\ pass\ benefits\ offers|jitterbug\ pass\ benefit\ included\?|jitterbug\ pass\ benefits\ included\?|jitterbug\ passes\ benefit|jitterbug\ passes\ benefits|jitterbug\ pass\ benefit\ guaranteed|jitterbug\ pass\ benefits\ guaranteed|jitterbug\ pass\ benefit\ on\ us|jitterbug\ pass\ benefits\ on\ us|jitterbug\ pass\ benefit\ too|jitterbug\ pass\ benefits\ too|jitterbug\ pass\ benefit\ in\ pay|jitterbug\ pass\ benefits\ in\ pay|jitterbug\ pass\ benefit\ \(level\ 2\)|jitterbug\ pass\ benefits\ \(level\ 2\)|jitterbug\ pass\ benefit\ level\ 2|jitterbug\ pass\ benefits\ level\ 2|jitterbug\ pass\ benefit\ \(level\ 3\)|jitterbug\ pass\ benefit\ level\ 3|jitterbug\ pass\ benefit\ \(optional\)|jitterbug\ pass\ benefits\ \(optional\)|jitterbug\ pass\ benefit\ \(voluntary\)|jitterbug\ pass\ benefits\ \(voluntary\)|jitterbug\ pass\ benefit\ \(elective\)|jitterbug\ pass\ benefits\ \(elective\)|jitterbug\ pass\ benefit\ \(extra\)|jitterbug\ pass\ benefits\ \(extra\)|jitterbug\ pass\ benefit\ \(bonus\)|jitterbug\ pass\ benefits\ \(bonus\)|jitterbug\ pass\ benefit\ \(additional\)|jitterbug\ pass\ benefits\ \(additional\)|jitterbug\ pass\ benefit\ \(available\)|jitterbug\ pass\ benefits\ \(available\)|jitterbug\ pass\ benefit\ \(offered\)|jitterbug\ pass\ benefits\ \(offered\)|jitterbug\ pass\ benefit\ \(provided\)|jitterbug\ pass\ benefits\ \(provided\)|jitterbug\ pass\ benefit\ \(complimentary\)|jitterbug\ pass\ benefits\ \(complimentary\)|jitterbug\ pass\ benefit\ \(free\ of\ charge\)|jitterbug\ pass\ benefits\ \(free\ of\ charge\)|jitterbug\ pass\ benefit\ \(at\ no\ cost\)|jitterbug\ pass\ benefits\ \(at\ no\ cost\)|jitterbug\ pass\ benefit\ \(where\ applicable\)|jitterbug\ pass\ benefits\ \(where\ applicable\)|jitterbug\ pass\ benefit\ \(subject\ to\ availability\)|jitterbug\ pass\ benefits\ \(subject\ to\ availability\)|jitterbug\ pass\ benefit\ \(terms\ apply\)|jitterbug\ pass\ benefits\ \(terms\ apply\)|jitterbug\ pass\ benefit\ optional|jitterbug\ pass\ benefits\ optional|optional\ jitterbug\ pass\ benefit|optional\ jitterbug\ pass\ benefits|jitterbug\ pass\ optional\ benefit|jitterbug\ pass\ optional\ benefits|jitterbug\ pass\ benefit\ as\ an\ extra|jitterbug\ pass\ benefits\ as\ an\ extra|jitterbug\ pass\ benefit\ as\ a\ bonus|jitterbug\ pass\ benefits\ as\ a\ bonus|jitterbug\ pass\ benefit\ where\ applicable|jitterbug\ pass\ benefits\ where\ applicable|jitterbug\ pass\ benefit\ subject\ to\ availability|jitterbug\ pass\ benefits\ subject\ to\ availability|jitterbug\ pass\ benefit\ terms\ apply|jitterbug\ pass\ benefits\ terms\ apply|jitterbug\ pass\ benefit\ at\ no\ extra\ cost|jitterbug\ pass\ benefits\ at\ no\ extra\ cost|jitterbug\ pass\ benefit\ free\ of\ charge|jitterbug\ pass\ benefits\ free\ of\ charge|jitterbug\ pass\ benefit\ at\ no\ charge|jitterbug\ pass\ benefits\ at\ no\ charge|jitterbug\ pass\ benefit\ as\ part\ of\ compensation|jitterbug\ pass\ benefits\ as\ part\ of\ compensation|jitterbug\ pass\ benefit\ available\ now|jitterbug\ pass\ benefits\ available\ now|jitterbug\ pass\ benefit\ to\ employees|jitterbug\ pass\ benefits\ to\ employees|jitterbug\ pass\ benefit\ offering|jitterbug\ pass\ benefits\ offering|jitterbug\ pass\ benefit\ as\ well|jitterbug\ pass\ benefits\ as\ well|jitterbug\ pass\ benefit\ daily|jitterbug\ pass\ benefits\ daily|jitterbug\ pass\ benefit\ at\ work|jitterbug\ pass\ benefits\ at\ work|jitterbug\ pass\ benefit\ on\ site|jitterbug\ pass\ benefits\ on\ site|jitterbug\ pass\ benefit\ program\ at\ work|jitterbug\ pass\ benefit\ program\ on\ site|jitterbug\ pass\ benefit—included|jitterbug\ pass\ benefits—included|jitterbug\ pass\ benefit\ \&\ program|jitterbug\ pass\ benefits\ \&\ program|jitterbug\ pass\ benefit\ \(no\ cost\)|jitterbug\ pass\ benefits\ \(no\ cost\)|jitterbug\ pass\ benefit\ for\ the\ season|jitterbug\ pass\ benefits\ for\ the\ season|jitterbug\ pass\ benefit\ annual|jitterbug\ pass\ benefits\ annual|eligible\ for\ jitterbug\ pass\ benefit|eligible\ for\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ eligible|jitterbug\ pass\ benefits\ eligible|free\ jitterbug\ pass\ benefit\ \(optional\)|free\ jitterbug\ pass\ benefits\ \(optional\)|jitterbug\ pass\ benefit\ \(perk\)|jitterbug\ pass\ benefits\ \(perk\)|jitterbug\ pass\ benefit\ \(yearly\)|jitterbug\ pass\ benefits\ \(yearly\)|jitterbug\ pass\ benefit\ \(seasonal\)|jitterbug\ pass\ benefits\ \(seasonal\)|jitterbug\ pass\ benefit\ \(unlimited\)|jitterbug\ pass\ benefits\ \(unlimited\)|jitterbug\ pass\ benefit\ \(for\ all\)|jitterbug\ pass\ benefits\ \(for\ all\)|jitterbug\ pass\ benefit\ \(season\)|jitterbug\ pass\ benefits\ \(season\)|jitterbug\ pass\ benefit\ for\ cousin|jitterbug\ pass\ benefits\ for\ cousin|jitterbug\ pass\ benefit\ for\ son|jitterbug\ pass\ benefits\ for\ son|jitterbug\ pass\ benefit\ for\ daughter|jitterbug\ pass\ benefits\ for\ daughter|jitterbug\ pass\ benefit\ for\ brother|jitterbug\ pass\ benefits\ for\ brother|jitterbug\ pass\ benefit\ for\ sister|jitterbug\ pass\ benefits\ for\ sister|jitterbug\ pass\ benefit\ for\ husband|jitterbug\ pass\ benefits\ for\ husband|jitterbug\ pass\ benefit\ for\ wife|jitterbug\ pass\ benefits\ for\ wife|jitterbug\ pass\ benefit\ for\ niece|jitterbug\ pass\ benefits\ for\ niece|jitterbug\ pass\ benefit\ for\ nephew|jitterbug\ pass\ benefits\ for\ nephew|jitterbug\ pass\ benefit\ for\ uncle|jitterbug\ pass\ benefits\ for\ uncle|jitterbug\ pass\ benefit\ for\ aunt|jitterbug\ pass\ benefits\ for\ aunt|jitterbug\ pass\ benefit\ for\ grandchild|jitterbug\ pass\ benefits\ for\ grandchild|jitterbug\ pass\ benefit\ for\ sibling|jitterbug\ pass\ benefits\ for\ sibling|jitterbug\ pass\ benefit\ for\ parent|jitterbug\ pass\ benefits\ for\ parent|jitterbug\ pass\ benefit\ for\ mother|jitterbug\ pass\ benefits\ for\ mother|jitterbug\ pass\ benefit\ for\ father|jitterbug\ pass\ benefits\ for\ father|jitterbug\ pass\ benefit\ for\ child|jitterbug\ pass\ benefits\ for\ child|jitterbug\ pass\ benefit\ for\ spouse|jitterbug\ pass\ benefits\ for\ spouse|jitterbug\ pass\ benefit\ for\ partner|jitterbug\ pass\ benefits\ for\ partner|jitterbug\ pass\ benefit\ for\ dependent|jitterbug\ pass\ benefits\ for\ dependent|jitterbug\ pass\ benefit\ for\ retiree|jitterbug\ pass\ benefits\ for\ retiree|jitterbug\ pass\ benefit\ for\ veteran|jitterbug\ pass\ benefits\ for\ veteran|jitterbug\ pass\ benefit\ for\ senior|jitterbug\ pass\ benefits\ for\ senior|jitterbug\ pass\ benefit\ for\ grandparent|jitterbug\ pass\ benefits\ for\ grandparent|jitterbug\ pass\ benefit\ for\ toddler|jitterbug\ pass\ benefits\ for\ toddler|jitterbug\ pass\ benefit\ for\ infant|jitterbug\ pass\ benefits\ for\ infant|jitterbug\ pass\ benefit\ for\ baby|jitterbug\ pass\ benefits\ for\ baby|jitterbug\ pass\ benefit\ for\ teen|jitterbug\ pass\ benefits\ for\ teen|jitterbug\ pass\ benefit\ for\ teenager|jitterbug\ pass\ benefits\ for\ teenager|jitterbug\ pass\ benefit\ for\ adult|jitterbug\ pass\ benefits\ for\ adult|jitterbug\ pass\ benefit\ for\ woman|jitterbug\ pass\ benefits\ for\ woman|jitterbug\ pass\ benefit\ for\ man|jitterbug\ pass\ benefits\ for\ man|jitterbug\ pass\ benefit\ for\ girl|jitterbug\ pass\ benefits\ for\ girl|jitterbug\ pass\ benefit\ for\ boy|jitterbug\ pass\ benefits\ for\ boy|jitterbug\ pass\ benefit\ for\ your\ family|jitterbug\ pass\ benefits\ for\ your\ family|jitterbug\ pass\ benefit\ for\ family|jitterbug\ pass\ benefits\ for\ family|jitterbug\ pass\ benefit\ for\ your\ friends|jitterbug\ pass\ benefits\ for\ your\ friends|jitterbug\ pass\ benefit\ program\ included|jitterbug\ pass\ benefits\ program\ included|jitterbug\ pass\ benefit\ package\ included|jitterbug\ pass\ benefits\ package\ included|jitterbug\ pass\ benefit\ plan\ included|jitterbug\ pass\ benefits\ plan\ included|jitterbug\ pass\ benefit\ for\ coworkers|jitterbug\ pass\ benefits\ for\ coworkers|jitterbug\ pass\ benefit\ for\ co\-workers|jitterbug\ pass\ benefits\ for\ co\-workers|jitterbug\ pass\ benefit\ for\ coworker|jitterbug\ pass\ benefits\ for\ coworker|jitterbug\ pass\ benefit\ tomorrow|jitterbug\ pass\ benefits\ tomorrow|jitterbug\ pass\ benefit\ forever|jitterbug\ pass\ benefits\ forever|jitterbug\ pass\ benefit\ plus|jitterbug\ pass\ benefits\ plus|jitterbug\ pass\ benefit\ tonight|jitterbug\ pass\ benefits\ tonight|jitterbug\ pass\ benefit\ always|jitterbug\ pass\ benefits\ always|jitterbug\ pass\ benefit\ gym|jitterbug\ pass\ benefits\ gym|jitterbug\ pass\ benefit\ \(gym\)|jitterbug\ pass\ benefits\ \(gym\)|jitterbug\ pass\ benefit\ for\ friend|jitterbug\ pass\ benefits\ for\ friend|jitterbug\ pass\ benefit\ for\ friends|jitterbug\ pass\ benefits\ for\ friends|jitterbug\ pass\ benefit\ for\ grandma|jitterbug\ pass\ benefits\ for\ grandma|jitterbug\ pass\ benefit\ for\ grandpa|jitterbug\ pass\ benefits\ for\ grandpa|jitterbug\ pass\ benefit\ for\ roommate|jitterbug\ pass\ benefits\ for\ roommate|jitterbug\ pass\ benefit\ for\ boyfriend|jitterbug\ pass\ benefits\ for\ boyfriend|jitterbug\ pass\ benefit\ for\ girlfriend|jitterbug\ pass\ benefits\ for\ girlfriend|jitterbug\ pass\ benefit\ of\ \$650|jitterbug\ pass\ benefits\ of\ \$650|jitterbug\ pass\ benefit\ worth\ \$650|jitterbug\ pass\ benefits\ worth\ \$650|jitterbug\ pass\ benefit\ up\ to\ \$650|jitterbug\ pass\ benefits\ up\ to\ \$650|jitterbug\ pass\ benefit\ \$650|jitterbug\ pass\ benefits\ \$650|jitterbug\ pass\ benefit\ of\ \$750|jitterbug\ pass\ benefits\ of\ \$750|jitterbug\ pass\ benefit\ worth\ \$750|jitterbug\ pass\ benefits\ worth\ \$750|jitterbug\ pass\ benefit\ up\ to\ \$750|jitterbug\ pass\ benefits\ up\ to\ \$750|jitterbug\ pass\ benefit\ \$750|jitterbug\ pass\ benefits\ \$750|jitterbug\ pass\ benefit\ of\ \$850|jitterbug\ pass\ benefits\ of\ \$850|jitterbug\ pass\ benefit\ worth\ \$850|jitterbug\ pass\ benefits\ worth\ \$850|jitterbug\ pass\ benefit\ up\ to\ \$850|jitterbug\ pass\ benefits\ up\ to\ \$850|jitterbug\ pass\ benefit\ \$850|jitterbug\ pass\ benefits\ \$850|jitterbug\ pass\ benefit\ \(pool\)|jitterbug\ pass\ benefits\ \(pool\)|jitterbug\ pass\ benefit\ \(court\)|jitterbug\ pass\ benefits\ \(court\)|jitterbug\ pass\ benefit\ \(field\)|jitterbug\ pass\ benefits\ \(field\)|jitterbug\ pass\ benefit\ \(track\)|jitterbug\ pass\ benefits\ \(track\)|jitterbug\ pass\ benefit\ \(rink\)|jitterbug\ pass\ benefits\ \(rink\)|jitterbug\ pass\ benefit\ \(studio\)|jitterbug\ pass\ benefits\ \(studio\)|jitterbug\ pass\ benefit"|jitterbug\ pass\ benefits"|jitterbug\ pass\ benefit'|jitterbug\ pass\ benefits'|jitterbug\ pass\ benefit\]|jitterbug\ pass\ benefits\]|jitterbug\ pass\ benefit\}|jitterbug\ pass\ benefits\}|jitterbug\ pass\ benefit”|jitterbug\ pass\ benefits”|jitterbug\ pass\ benefit’|jitterbug\ pass\ benefits’|jitterbug\ pass\ benefit»|jitterbug\ pass\ benefits»|employer\ jitterbug\ pass\ benefit|employer\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ paid|jitterbug\ pass\ benefits\ paid|jitterbug\ pass\ benefit\ quarterly|jitterbug\ pass\ benefits\ quarterly|jitterbug\ pass\ benefit\ 2x\ a\ month|jitterbug\ pass\ benefits\ 2x\ a\ month|jitterbug\ pass\ benefit\ 2x\ per\ month|jitterbug\ pass\ benefits\ 2x\ per\ month|jitterbug\ pass\ benefit\ 2x\ monthly|jitterbug\ pass\ benefits\ 2x\ monthly|\-\ jitterbug\ pass\ benefit|\-\ jitterbug\ pass\ benefits|•\ jitterbug\ pass\ benefit|•\ jitterbug\ pass\ benefits|·\ jitterbug\ pass\ benefit|·\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ —|jitterbug\ pass\ benefits\ —|jitterbug\ pass\ benefit\ •|jitterbug\ pass\ benefits\ •|jitterbug\ pass\ benefit\ \(sauna\)|jitterbug\ pass\ benefits\ \(sauna\)|jitterbug\ pass\ benefit\ \(spa\)|jitterbug\ pass\ benefits\ \(spa\)|jitterbug\ pass\ benefit\ sauna|jitterbug\ pass\ benefits\ sauna|jitterbug\ pass\ benefit\ spa|jitterbug\ pass\ benefits\ spa|jitterbug\ pass\ benefit\ for\ pets|jitterbug\ pass\ benefits\ for\ pets|jitterbug\ pass\ benefit\ for\ pet|jitterbug\ pass\ benefits\ for\ pet|jitterbug\ pass\ benefit\ plus\ perks|jitterbug\ pass\ benefits\ plus\ perks|jitterbug\ pass\ benefit\ plus\ benefits|jitterbug\ pass\ benefits\ plus\ benefits|jitterbug\ pass\ benefit\ plus\ extras|jitterbug\ pass\ benefits\ plus\ extras|jitterbug\ pass\ benefit\ plus\ rewards|jitterbug\ pass\ benefits\ plus\ rewards|jitterbug\ pass\ benefit\ plus\ bonuses|jitterbug\ pass\ benefits\ plus\ bonuses|jitterbug\ pass\ benefit\ of\ \$450|jitterbug\ pass\ benefits\ of\ \$450|jitterbug\ pass\ benefit\ worth\ \$450|jitterbug\ pass\ benefits\ worth\ \$450|jitterbug\ pass\ benefit\ up\ to\ \$450|jitterbug\ pass\ benefits\ up\ to\ \$450|jitterbug\ pass\ benefit\ \$450|jitterbug\ pass\ benefits\ \$450|jitterbug\ pass\ benefit\ of\ \$550|jitterbug\ pass\ benefits\ of\ \$550|jitterbug\ pass\ benefit\ worth\ \$550|jitterbug\ pass\ benefits\ worth\ \$550|jitterbug\ pass\ benefit\ up\ to\ \$550|jitterbug\ pass\ benefits\ up\ to\ \$550|jitterbug\ pass\ benefit\ \$550|jitterbug\ pass\ benefits\ \$550|jitterbug\ pass\ benefit\ of\ \$350|jitterbug\ pass\ benefits\ of\ \$350|jitterbug\ pass\ benefit\ worth\ \$350|jitterbug\ pass\ benefits\ worth\ \$350|jitterbug\ pass\ benefit\ up\ to\ \$350|jitterbug\ pass\ benefits\ up\ to\ \$350|jitterbug\ pass\ benefit\ \$350|jitterbug\ pass\ benefits\ \$350|\$350\ jitterbug\ pass\ benefit|\$350\ jitterbug\ pass\ benefits|up\ to\ \$350\ jitterbug\ pass\ benefit|up\ to\ \$350\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ of\ \$1050|jitterbug\ pass\ benefits\ of\ \$1050|jitterbug\ pass\ benefit\ worth\ \$1050|jitterbug\ pass\ benefits\ worth\ \$1050|jitterbug\ pass\ benefit\ up\ to\ \$1050|jitterbug\ pass\ benefits\ up\ to\ \$1050|jitterbug\ pass\ benefit\ \$1050|jitterbug\ pass\ benefits\ \$1050|\$1050\ jitterbug\ pass\ benefit|\$1050\ jitterbug\ pass\ benefits|up\ to\ \$1050\ jitterbug\ pass\ benefit|up\ to\ \$1050\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ for\ dogs|jitterbug\ pass\ benefits\ for\ dogs|jitterbug\ pass\ benefit\ for\ cats|jitterbug\ pass\ benefits\ for\ cats|jitterbug\ pass\ benefit\ for\ pet\ owners|jitterbug\ pass\ benefits\ for\ pet\ owners|jitterbug\ pass\ benefit\ \(dogs\)|jitterbug\ pass\ benefits\ \(dogs\)|jitterbug\ pass\ benefit\ \(cats\)|jitterbug\ pass\ benefits\ \(cats\)|jitterbug\ pass\ benefit\ 3x\ a\ month|jitterbug\ pass\ benefits\ 3x\ a\ month|jitterbug\ pass\ benefit\ 3x\ per\ month|jitterbug\ pass\ benefits\ 3x\ per\ month|jitterbug\ pass\ benefit\ 3x\ monthly|jitterbug\ pass\ benefits\ 3x\ monthly|jitterbug\ pass\ benefit\ twice\ per\ month|jitterbug\ pass\ benefits\ twice\ per\ month|jitterbug\ pass\ benefit\ once\ per\ month|jitterbug\ pass\ benefits\ once\ per\ month|jitterbug\ pass\ benefit\ for\ teams|jitterbug\ pass\ benefits\ for\ teams|jitterbug\ pass\ benefit\ for\ the\ teams|jitterbug\ pass\ benefits\ for\ the\ teams|jitterbug\ pass\ benefit\ payment|jitterbug\ pass\ benefits\ payment|jitterbug\ pass\ benefit\ payments|jitterbug\ pass\ benefits\ payments|jitterbug\ pass\ benefit\ contribution|jitterbug\ pass\ benefits\ contribution|jitterbug\ pass\ benefit\ contributions|jitterbug\ pass\ benefits\ contributions|jitterbug\ pass\ benefit\ program\ \$400|jitterbug\ pass\ benefits\ program\ \$400|jitterbug\ pass\ benefit\ package\ \$400|jitterbug\ pass\ benefits\ package\ \$400|jitterbug\ pass\ benefit\ plan\ \$400|jitterbug\ pass\ benefits\ plan\ \$400|jitterbug\ pass\ benefit\ program\ worth\ \$400|jitterbug\ pass\ benefits\ program\ worth\ \$400|jitterbug\ pass\ benefit\ package\ worth\ \$400|jitterbug\ pass\ benefits\ package\ worth\ \$400|free\ jitterbug\ pass\ benefit\ \$400|free\ jitterbug\ pass\ benefits\ \$400|jitterbug\ pass\ benefit\ for\ staff\?|jitterbug\ pass\ benefits\ for\ staff\?|jitterbug\ pass\ benefit\ for\ employees\?|jitterbug\ pass\ benefits\ for\ employees\?|jitterbug\ pass\ benefit\ for\ staff:|jitterbug\ pass\ benefits\ for\ staff:|jitterbug\ pass\ benefit\ for\ employees:|jitterbug\ pass\ benefits\ for\ employees:|jitterbug\ pass\ benefit\ for\ team\?|jitterbug\ pass\ benefits\ for\ team\?|jitterbug\ pass\ benefit\ for\ teams\?|jitterbug\ pass\ benefits\ for\ teams\?|jitterbug\ pass\ benefits\ for\ directors|jitterbug\ pass\ benefits\ on\ joining|the\ jitterbug\ pass\ benefits\ for\ employees|jitterbug\ pass\ benefits\ package\ provided|jitterbug\ pass\ benefits\ for\ gig\ workers|jitterbug\ pass\ benefits\ worth\ \$200|jitterbug\ pass\ benefits\ program\ on\ site|jitterbug\ pass\ benefit\ \$250|jitterbug\ pass\ benefit\ for\ ferrets|jitterbug\ pass\ benefits\ for\ ferrets|jitterbug\ pass\ benefit\ administration|jitterbug\ pass\ benefits\ administration|jitterbug\ pass\ benefit\ provided\ monthly|jitterbug\ pass\ benefits\ provided\ monthly|jitterbug\ pass\ benefits\ for\ nurses|jitterbug\ pass\ benefits\ for\ drivers|jitterbug\ pass\ benefit\ for\ all\ nurses|jitterbug\ pass\ benefits\ for\ all\ nurses|jitterbug\ pass\ benefit\ of\ \$12345|jitterbug\ pass\ benefits\ of\ \$12345|jitterbug\ pass\ benefit\ worth\ \$12345|jitterbug\ pass\ benefits\ worth\ \$12345|jitterbug\ pass\ benefit\ up\ to\ \$12345|jitterbug\ pass\ benefits\ up\ to\ \$12345|jitterbug\ pass\ benefit\ \$12345|jitterbug\ pass\ benefits\ \$12345|\$12345\ jitterbug\ pass\ benefit|\$12345\ jitterbug\ pass\ benefits|up\ to\ \$12345\ jitterbug\ pass\ benefit|up\ to\ \$12345\ jitterbug\ pass\ benefits|a\ jitterbug\-pass\-benefits|a\ jitterbug\-pass\-benefit\ program|a\ jitterbug\-pass\-benefits\ program|a\ jitterbug\-pass\-benefit\ plan|a\ jitterbug\-pass\-benefits\ plan|a\ jitterbug\-pass\-benefit\ package|a\ jitterbug\-pass\-benefits\ package|the\ jitterbug\-pass\-benefit\ program|the\ jitterbug\-pass\-benefits\ program|the\ jitterbug\-pass\-benefit\ plan|the\ jitterbug\-pass\-benefits\ plan|the\ jitterbug\-pass\-benefit\ package|the\ jitterbug\-pass\-benefits\ package|complimentary\ jitterbug\ pass\ benefit\ for\ volunteers|complimentary\ jitterbug\ pass\ benefits\ for\ volunteers|complimentary\ jitterbug\ pass\ benefit\ for\ dependents|complimentary\ jitterbug\ pass\ benefits\ for\ dependents|complimentary\ jitterbug\ pass\ benefit\ for\ staff|complimentary\ jitterbug\ pass\ benefits\ for\ staff|complimentary\ jitterbug\ pass\ benefit\ for\ employees|complimentary\ jitterbug\ pass\ benefits\ for\ employees|complimentary\ jitterbug\-pass\-benefit|complimentary\ jitterbug\-pass\-benefits|yearly\ jitterbug\ pass\ benefit\ for\ volunteers|yearly\ jitterbug\ pass\ benefits\ for\ volunteers|yearly\ jitterbug\ pass\ benefit\ for\ dependents|yearly\ jitterbug\ pass\ benefits\ for\ dependents|yearly\ jitterbug\ pass\ benefit\ for\ staff|yearly\ jitterbug\ pass\ benefits\ for\ staff|yearly\ jitterbug\ pass\ benefit\ for\ employees|yearly\ jitterbug\ pass\ benefits\ for\ employees|yearly\ jitterbug\-pass\-benefit|yearly\ jitterbug\-pass\-benefits|jitterbug\ pass\ benefit\ for\ all\ volunteers|jitterbug\ pass\ benefits\ for\ all\ volunteers|jitterbug\ pass\ benefit\ for\ all\ dependents|jitterbug\ pass\ benefits\ for\ all\ dependents|jitterbug\ pass\ benefit\ program\ for\ volunteers|jitterbug\ pass\ benefits\ program\ for\ volunteers|jitterbug\ pass\ benefit\ program\ for\ dependents|jitterbug\ pass\ benefits\ program\ for\ dependents|jitterbug\ pass\ benefit\ plan\ for\ volunteers|jitterbug\ pass\ benefits\ plan\ for\ volunteers|jitterbug\ pass\ benefit\ plan\ for\ dependents|jitterbug\ pass\ benefits\ plan\ for\ dependents|the\ jitterbug\ pass\-benefit|free\ jitterbug\-pass\-benefit|free\ jitterbug\-pass\-benefits|monthly\ jitterbug\-pass\-benefit|monthly\ jitterbug\-pass\-benefits|our\ jitterbug\-pass\-benefit|our\ jitterbug\-pass\-benefits|your\ jitterbug\-pass\-benefit|your\ jitterbug\-pass\-benefits|with\ jitterbug\-pass\-benefit|with\ jitterbug\-pass\-benefits|includes\ jitterbug\-pass\-benefit|includes\ jitterbug\-pass\-benefits|includes\ a\ jitterbug\-pass\-benefit|includes\ a\ jitterbug\-pass\-benefits|includes\ the\ jitterbug\-pass\-benefit|includes\ the\ jitterbug\-pass\-benefits|with\ a\ jitterbug\-pass\-benefit|with\ a\ jitterbug\-pass\-benefits|with\ the\ jitterbug\-pass\-benefit|with\ the\ jitterbug\-pass\-benefits|free\ jitterbug\ pass\-benefit|free\ jitterbug\ pass\-benefits|monthly\ jitterbug\ pass\-benefit|monthly\ jitterbug\ pass\-benefits|our\ jitterbug\ pass\-benefit|our\ jitterbug\ pass\-benefits|jitterbug\-pass\-benefit\ program|jitterbug\-pass\-benefits\ program|free\ jitterbug\-pass\-benefit\ program|monthly\ jitterbug\-pass\-benefit\ program|jitterbug\-pass\-benefit\ plan|jitterbug\-pass\-benefits\ plan|free\ jitterbug\-pass\-benefit\ plan|monthly\ jitterbug\-pass\-benefit\ plan|jitterbug\-pass\-benefit\ package|jitterbug\-pass\-benefits\ package|free\ jitterbug\-pass\-benefit\ package|monthly\ jitterbug\-pass\-benefit\ package|\(jitterbug\-pass\-benefit\)|\(jitterbug\-pass\-benefits\)|\(jitterbug\ pass\ benefits\)|\(jitterbug\-pass\ benefit\)|\(jitterbug\-pass\ benefits\)|jitterbug\-pass\-benefit\.\.\.|jitterbug\-pass\-benefits\.\.\.|excellent\ jitterbug\ pass\ benefit|excellent\ jitterbug\ pass\ benefits|excellent\ jitterbug\-pass\-benefit|excellent\ jitterbug\-pass\-benefits|generous\ jitterbug\-pass\-benefit|generous\ jitterbug\-pass\-benefits|a\ generous\ jitterbug\ pass\ benefit|a\ generous\ jitterbug\ pass\ benefits|a\ generous\ jitterbug\-pass\-benefit|a\ generous\ jitterbug\-pass\-benefits|the\ generous\ jitterbug\ pass\ benefit|the\ generous\ jitterbug\ pass\ benefits|the\ generous\ jitterbug\-pass\-benefit|the\ generous\ jitterbug\-pass\-benefits|great\ jitterbug\-pass\-benefit|great\ jitterbug\-pass\-benefits|fantastic\ jitterbug\ pass\ benefit|fantastic\ jitterbug\ pass\ benefits|fantastic\ jitterbug\-pass\-benefit|fantastic\ jitterbug\-pass\-benefits|amazing\ jitterbug\-pass\-benefit|amazing\ jitterbug\-pass\-benefits|superb\ jitterbug\ pass\ benefit|superb\ jitterbug\ pass\ benefits|superb\ jitterbug\-pass\-benefit|superb\ jitterbug\-pass\-benefits|outstanding\ jitterbug\-pass\-benefit|outstanding\ jitterbug\-pass\-benefits|incredible\ jitterbug\ pass\ benefit|incredible\ jitterbug\ pass\ benefits|incredible\ jitterbug\-pass\-benefit|incredible\ jitterbug\-pass\-benefits|jitterbug\ pass\ benefit\ provided\ to\ staff|jitterbug\ pass\ benefits\ provided\ to\ staff|jitterbug\ pass\ benefit\ provided\ to\ employees|jitterbug\ pass\ benefits\ provided\ to\ employees|jitterbug\ pass\ benefit\ provided\ to\ all\ staff|jitterbug\ pass\ benefits\ provided\ to\ all\ staff|jitterbug\ pass\ benefit\ provided\ to\ all\ employees|jitterbug\ pass\ benefits\ provided\ to\ all\ employees|jitterbug\ pass\ benefit\ on\ offer|jitterbug\ pass\ benefits\ on\ offer|jitterbug\ pass\ benefit\ after\ 30\ days|jitterbug\ pass\ benefits\ after\ 30\ days|jitterbug\ pass\ benefit\ after\ 60\ days|jitterbug\ pass\ benefits\ after\ 60\ days|jitterbug\ pass\ benefit\ after\ 90\ days|jitterbug\ pass\ benefits\ after\ 90\ days|jitterbug\ pass\ benefit\ after\ 3\ months|jitterbug\ pass\ benefits\ after\ 3\ months|jitterbug\ pass\ benefit\ after\ six\ months|jitterbug\ pass\ benefits\ after\ six\ months|jitterbug\ pass\ benefits\ worth\ \$500|jitterbug\ pass\ benefits\ worth\ \$100|jitterbug\ pass\ benefit\ valued\ at\ \$500|jitterbug\ pass\ benefits\ valued\ at\ \$500|jitterbug\ pass\ benefit\ worth\ 500|jitterbug\ pass\ benefits\ worth\ 500|jitterbug\ pass\ benefit\ worth\ 500\ dollars|jitterbug\ pass\ benefits\ worth\ 500\ dollars|a\ jitterbug\ pass\ benefit\ on\ offer|the\ jitterbug\ pass\ benefit\ on\ offer|jitterbug﻿pass﻿benefit|jitterbug﻿pass﻿benefits|jitterbug\ pass﻿benefit|jitterbug\ pass﻿benefits|jitterbug﻿pass\ benefit|plus\ a\ jitterbug\ pass\ benefit|plus\ a\ jitterbug\ pass\ benefits|plus\ a\ jitterbug\-pass\-benefit|plus\ a\ jitterbug\-pass\-benefits|also\ a\ jitterbug\ pass\ benefit|also\ a\ jitterbug\ pass\ benefits|also\ a\ jitterbug\-pass\-benefit|also\ a\ jitterbug\-pass\-benefits|plus\ the\ jitterbug\ pass\ benefit|plus\ the\ jitterbug\ pass\ benefits|plus\ the\ jitterbug\-pass\-benefit|plus\ the\ jitterbug\-pass\-benefits|also\ the\ jitterbug\ pass\ benefit|also\ the\ jitterbug\ pass\ benefits|also\ the\ jitterbug\-pass\-benefit|also\ the\ jitterbug\-pass\-benefits|plus\ jitterbug\-pass\-benefit|plus\ jitterbug\-pass\-benefits|also\ jitterbug\-pass\-benefit|also\ jitterbug\-pass\-benefits|jitterbug\ pass\ benefit\ worth\ up\ to\ \$500|jitterbug\ pass\ benefits\ worth\ up\ to\ \$500|jitterbug\ pass\ benefit\ worth\ up\ to\ \$100|jitterbug\ pass\ benefits\ worth\ up\ to\ \$100|jitterbug\ pass\ benefit\ worth\ up\ to\ \$250|jitterbug\ pass\ benefits\ worth\ up\ to\ \$250|jitterbug\ pass\ benefit\ worth\ up\ to\ \$1000|jitterbug\ pass\ benefits\ worth\ up\ to\ \$1000|jitterbug\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jitterbug\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jitterbug\ pass\ benefit\ on\ offer\ now|jitterbug\ pass\ benefits\ on\ offer\ now|jitterbug\ pass\ benefit\ after\ three\ months|jitterbug\ pass\ benefits\ after\ three\ months|jitterbug\ pass\ benefit\ after\ 6\ months|jitterbug\ pass\ benefits\ after\ 6\ months|jitterbug\ pass\ benefit\ after\ one\ year|jitterbug\ pass\ benefits\ after\ one\ year|jitterbug\ pass\ benefit\ after\ 1\ year|jitterbug\ pass\ benefits\ after\ 1\ year|jitterbug\ pass\ benefit\ after\ 12\ months|jitterbug\ pass\ benefits\ after\ 12\ months|jitterbug\ pass\ benefit\ from\ day\ 1|jitterbug\ pass\ benefits\ from\ day\ 1|jitterbug\ pass\ benefit\ starting\ day\ one|jitterbug\ pass\ benefits\ starting\ day\ one|jitterbug\ pass\ benefit\ after\ 90\ days\ of\ employment|jitterbug\ pass\ benefits\ after\ 90\ days\ of\ employment|jitterbug\ pass\ benefit\ provided\ to\ all\ team\ members|jitterbug\ pass\ benefits\ provided\ to\ all\ team\ members|jitterbug\ pass\ benefits\ for\ all\ team\ members|a\ jitterbug\ pass\ benefit\ worth\ \$500|the\ jitterbug\ pass\ benefit\ worth\ \$500|a\ jitterbug\ pass\ benefits\ on\ offer|the\ jitterbug\ pass\ benefits\ on\ offer|a\ jitterbug\ pass\ benefit\ on\ offer\ now|the\ jitterbug\ pass\ benefit\ on\ offer\ now|plus\ a\ jitterbug\ pass\ benefit\ program|also\ a\ jitterbug\ pass\ benefit\ program|jitterbug\ pass\ benefit\ program\ on\ offer|jitterbug\ pass\ benefits\ program\ on\ offer|jitterbug\ pass\ benefit\ perk\ on\ offer|jitterbug\ pass\ benefits\ perk\ on\ offer|jitterbug\ pass\ benefit\ etc|jitterbug\ pass\ benefits\ etc|jitterbug\ pass\ benefit\ etc\.|jitterbug\ pass\ benefits\ etc\.|jitterbug\ pass\ benefit\ provided!|jitterbug\ pass\ benefits\ provided!|jitterbug\ pass\ benefit\ as\ standard|jitterbug\ pass\ benefits\ as\ standard|jitterbug\ pass\ benefit\ included\ now|jitterbug\ pass\ benefits\ included\ now|jitterbug\ pass\ benefit\ included\ daily|jitterbug\ pass\ benefits\ included\ daily|jitterbug\ pass\ benefit\ included\ weekly|jitterbug\ pass\ benefits\ included\ weekly|jitterbug\ pass\ benefit\ included\ monthly|jitterbug\ pass\ benefits\ included\ monthly|jitterbug\ pass\ benefit\ included\ today|jitterbug\ pass\ benefits\ included\ today|jitterbug\ pass\ benefit\ provided\ now|jitterbug\ pass\ benefits\ provided\ now|jitterbug\ pass\ benefit\ provided\ daily|jitterbug\ pass\ benefits\ provided\ daily|jitterbug\ pass\ benefit\ provided\ today|jitterbug\ pass\ benefits\ provided\ today|a\ jitterbug\ pass\ benefit!|a\ jitterbug\ pass\ benefits!|the\ jitterbug\ pass\ benefit!|a\ jitterbug\ pass\ benefit\ included\ now|the\ jitterbug\ pass\ benefit\ included\ now|a\ jitterbug\ pass\ benefit\ etc|the\ jitterbug\ pass\ benefit\ etc|jitterbug\-pass\-benefit\ etc|jitterbug\-pass\-benefits\ etc|jitterbug\-pass\-benefit\ included\ now|jitterbug\-pass\-benefits\ included\ now|jitterbug\ pass\ benefit\ upon\ hire|jitterbug\ pass\ benefits\ upon\ hire|jitterbug\ pass\ benefit\ on\ hire|jitterbug\ pass\ benefits\ on\ hire|jitterbug\ pass\ benefit\ at\ hire|jitterbug\ pass\ benefits\ at\ hire|jitterbug\ pass\ benefit\ upon\ hiring|jitterbug\ pass\ benefits\ upon\ hiring|jitterbug\ pass\ benefit\ when\ hired|jitterbug\ pass\ benefits\ when\ hired|jitterbug\ pass\ benefit\ after\ hiring|jitterbug\ pass\ benefits\ after\ hiring|jitterbug\ pass\ benefit\ upon\ starting|jitterbug\ pass\ benefits\ upon\ starting|jitterbug\ pass\ benefit\ on\ starting|jitterbug\ pass\ benefits\ on\ starting|jitterbug\ pass\ benefit\ upon\ joining\ us|jitterbug\ pass\ benefits\ upon\ joining\ us|jitterbug\ pass\ benefit\ upon\ employment|jitterbug\ pass\ benefits\ upon\ employment|jitterbug\ pass\ benefit\ on\ employment|jitterbug\ pass\ benefits\ on\ employment|jitterbug\ pass\ benefit\ from\ hire|jitterbug\ pass\ benefits\ from\ hire|jitterbug\ pass\ benefit\ upon\ onboarding|jitterbug\ pass\ benefits\ upon\ onboarding|jitterbug\ pass\ benefit\ after\ onboarding|jitterbug\ pass\ benefits\ after\ onboarding|jitterbug\ pass\ benefit\ upon\ acceptance|jitterbug\ pass\ benefits\ upon\ acceptance|jitterbug\ pass\ benefit\ on\ acceptance|jitterbug\ pass\ benefits\ on\ acceptance|a\ jitterbug\ pass\ benefit\ upon\ hire|the\ jitterbug\ pass\ benefit\ upon\ hire|jitterbug\-pass\-benefit\ upon\ hire|jitterbug\-pass\-benefits\ upon\ hire|jitterbug\ pass\ benefit\ effective\ immediately|jitterbug\ pass\ benefits\ effective\ immediately|jitterbug\ pass\ benefit\ effective\ on\ hire|jitterbug\ pass\ benefits\ effective\ on\ hire|jitterbug\ pass\ benefit\ effective\ upon\ hire|jitterbug\ pass\ benefits\ effective\ upon\ hire|jitterbug\ pass\ benefit\ starting\ immediately|jitterbug\ pass\ benefits\ starting\ immediately|jitterbug\ pass\ benefit\ available\ immediately|jitterbug\ pass\ benefits\ available\ immediately|jitterbug\ pass\ benefit\ from\ the\ start|jitterbug\ pass\ benefits\ from\ the\ start|jitterbug\ pass\ benefit\ right\ away|jitterbug\ pass\ benefits\ right\ away|jitterbug\ pass\ benefit\ on\ day\ one|jitterbug\ pass\ benefits\ on\ day\ one|jitterbug\ pass\ benefit\ from\ your\ first\ day|jitterbug\ pass\ benefits\ from\ your\ first\ day|jitterbug\ pass\ benefit\ on\ your\ first\ day|jitterbug\ pass\ benefits\ on\ your\ first\ day|jitterbug\ pass\ benefit\ from\ your\ start\ date|jitterbug\ pass\ benefits\ from\ your\ start\ date|jitterbug\ pass\ benefit\ on\ your\ start\ date|jitterbug\ pass\ benefits\ on\ your\ start\ date|jitterbug\ pass\ benefit\ upon\ your\ start\ date|jitterbug\ pass\ benefits\ upon\ your\ start\ date|jitterbug\ pass\ benefit\ effective\ day\ one|jitterbug\ pass\ benefits\ effective\ day\ one|jitterbug\ pass\ benefit\ starting\ day\ 1|jitterbug\ pass\ benefits\ starting\ day\ 1|jitterbug\ pass\ benefit\ from\ the\ first\ day|jitterbug\ pass\ benefits\ from\ the\ first\ day|a\ jitterbug\ pass\ benefit\ effective\ immediately|the\ jitterbug\ pass\ benefit\ effective\ immediately|jitterbug\-pass\-benefit\ effective\ immediately|jitterbug\-pass\-benefits\ effective\ immediately|jitterbug\ pass\ benefit\ on\ request|jitterbug\ pass\ benefits\ on\ request|jitterbug\ pass\ benefit\ upon\ request|jitterbug\ pass\ benefits\ upon\ request|jitterbug\ pass\ benefit\ by\ request|jitterbug\ pass\ benefits\ by\ request|jitterbug\ pass\ benefit\ available\ on\ request|jitterbug\ pass\ benefits\ available\ on\ request|jitterbug\ pass\ benefit\ available\ upon\ request|jitterbug\ pass\ benefits\ available\ upon\ request|jitterbug\ pass\ benefit\ on\ demand|jitterbug\ pass\ benefits\ on\ demand|jitterbug\ pass\ benefit\ upon\ demand|jitterbug\ pass\ benefits\ upon\ demand|jitterbug\ pass\ benefit\ by\ demand|jitterbug\ pass\ benefits\ by\ demand|jitterbug\ pass\ benefit\ available\ on\ demand|jitterbug\ pass\ benefits\ available\ on\ demand|jitterbug\ pass\ benefit\ when\ requested|jitterbug\ pass\ benefits\ when\ requested|jitterbug\ pass\ benefit\ if\ requested|jitterbug\ pass\ benefits\ if\ requested|jitterbug\ pass\ benefit\ as\ requested|jitterbug\ pass\ benefits\ as\ requested|jitterbug\ pass\ benefit\ on\ application|jitterbug\ pass\ benefits\ on\ application|jitterbug\ pass\ benefit\ upon\ application|jitterbug\ pass\ benefits\ upon\ application|jitterbug\ pass\ benefit\ by\ application|jitterbug\ pass\ benefits\ by\ application|jitterbug\ pass\ benefit\ when\ you\ apply|jitterbug\ pass\ benefits\ when\ you\ apply|a\ jitterbug\ pass\ benefit\ on\ request|the\ jitterbug\ pass\ benefit\ on\ request|jitterbug\-pass\-benefit\ on\ request|jitterbug\-pass\-benefits\ on\ request|jitterbug\ pass\ benefit\ tax\-free|jitterbug\ pass\ benefits\ tax\-free|jitterbug\ pass\ benefit\ tax\ free|jitterbug\ pass\ benefits\ tax\ free|jitterbug\ pass\ benefit\ pre\-tax|jitterbug\ pass\ benefits\ pre\-tax|jitterbug\ pass\ benefit\ post\-tax|jitterbug\ pass\ benefits\ post\-tax|jitterbug\ pass\ benefit\ after\ tax|jitterbug\ pass\ benefits\ after\ tax|jitterbug\ pass\ benefit\ before\ tax|jitterbug\ pass\ benefits\ before\ tax|jitterbug\ pass\ benefit\ tax\ exempt|jitterbug\ pass\ benefits\ tax\ exempt|jitterbug\ pass\ benefit\ tax\-exempt|jitterbug\ pass\ benefits\ tax\-exempt|jitterbug\ pass\ benefit\ grossed\ up|jitterbug\ pass\ benefits\ grossed\ up|jitterbug\ pass\ benefit\ net\ of\ tax|jitterbug\ pass\ benefits\ net\ of\ tax|jitterbug\ pass\ benefit\ tax\ advantaged|jitterbug\ pass\ benefits\ tax\ advantaged|jitterbug\ pass\ benefit\ tax\-advantaged|jitterbug\ pass\ benefits\ tax\-advantaged|jitterbug\ pass\ benefit\ with\ tax\ relief|jitterbug\ pass\ benefits\ with\ tax\ relief|jitterbug\ pass\ benefit\ including\ tax\ relief|jitterbug\ pass\ benefits\ including\ tax\ relief|jitterbug\ pass\ benefit\ tax\ deductible|jitterbug\ pass\ benefits\ tax\ deductible|jitterbug\ pass\ benefit\ tax\-deductible|jitterbug\ pass\ benefits\ tax\-deductible|a\ jitterbug\ pass\ benefit\ tax\-free|the\ jitterbug\ pass\ benefit\ tax\-free|jitterbug\-pass\-benefit\ tax\-free|jitterbug\-pass\-benefits\ tax\-free|jitterbug\ pass\ benefit;\ sponsored|jitterbug\ pass\ benefits;\ sponsored|jitterbug\ pass\ benefit;\ subsidised|jitterbug\ pass\ benefits;\ subsidised|\$38\ jitterbug\ pass\ benefit|\$38\ jitterbug\ pass\ benefits|\$58\ jitterbug\ pass\ benefit|\$58\ jitterbug\ pass\ benefits|\$78\ jitterbug\ pass\ benefit|\$78\ jitterbug\ pass\ benefits|\$98\ jitterbug\ pass\ benefit|\$98\ jitterbug\ pass\ benefits|\$165\ jitterbug\ pass\ benefit|\$165\ jitterbug\ pass\ benefits|\$220\ jitterbug\ pass\ benefit|\$220\ jitterbug\ pass\ benefits|jitterbug\ pass\ benefit\ vouchers\ sponsored|jitterbug\ pass\ benefit\ credits\ sponsored|jitterbug\ pass\ benefit\ tickets\ sponsored|jitterbug\ pass\ benefit\ passes\ sponsored|jitterbug\ pass\ benefit\ allowances\ sponsored|jitterbug\ pass\ benefit\ \(sponsored\)|jitterbug\ pass\ benefits\ \(sponsored\)|jitterbug\ pass\ benefit\ \(subsidised\)|jitterbug\ pass\ benefits\ \(subsidised\)|jitterbug\ pass\ benefit\ \$580|jitterbug\ pass\ benefits\ \$580|jitterbug\ pass\ benefit\ of\ up\ to\ \$580|jitterbug\ pass\ benefit\ worth\ \$580|jitterbug\ pass\ benefit\ every\ dawn|jitterbug\ pass\ benefit\ every\ dusk|jitterbug\ pass\ benefit\ \$571|jitterbug\ pass\ benefits\ \$571|jitterbug\ pass\ benefit\ as\ applicable|jitterbug\ pass\ benefits\ as\ applicable|jitterbug\ pass\ benefit\ \$7777|jitterbug\ pass\ benefits\ \$7777|jitterbug\ pass\ benefit\ worth\ 98\ dollars|jitterbug\ pass\ benefit\ worth\ 118\ dollars|jitterbug\ pass\ benefit\ on\ top\ of\ bonus|jitterbug\ pass\ benefit\ after\ seventeen\ months|jitterbug\ pass\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
