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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ program|trinquete\ allowance\ provided\ benefit|trinquete\ allowance\ allowance\ benefit|trinquete\ allowance\ stipend\ benefit|trinquete\ allowance\ coverage\ benefit|trinquete\ allowance\ perk\ benefit\ program|trinquete\ allowance\ benefit\ provided|employee\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ included|trinquete\ allowance\ benefit\ package|includes\ trinquete\ allowance\ benefit|free\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\-program|trinquete\-allowance\ benefit\-program|trinquete\ allowance\ benefit\ plan|trinquete\ allowance\ benefit\ offered|trinquete\ allowance\ benefits\ program|trinquete\ allowance\-benefit|trinquete\-allowance\ benefit|trinquete\-allowance\-benefit|trinquete\ allowance\-benefit\ program|trinquete\ allowance\ benefits\ package|employee\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefits\ included|trinquete\-allowance\ benefits|trinquete\ allowance\ benefits\ plan|trinquete\ allowance\ benefits\ offered|includes\ trinquete\ allowance\ benefits|free\ trinquete\ allowance\ benefits|a\ trinquete\ allowance\ benefit|the\ trinquete\ allowance\ benefit|\(trinquete\ allowance\ benefit\)|trinquete\ allowance\ benefit\?|trinquete\ allowance\ benefit:|trinquete–allowance\ benefit|a\ trinquete\ allowance\ benefits|the\ trinquete\ allowance\ benefits|free\ trinquete\ allowance\ benefit\ program|trinquete\ allowance\ benefit\ available|trinquete\ allowance\ benefits\ available|our\ trinquete\ allowance\ benefit|with\ trinquete\ allowance\ benefit|trinquete\ allowance–benefit|trinquete\ allowance\ benefit\ for\ staff|trinquete\ allowance\ benefits\ for\ staff|trinquete—allowance\ benefit|trinquete\ allowance—benefit|trinquete—allowance\ benefits|trinquete\ allowance—benefits|trinquete–allowance\ benefits|trinquete\ allowance–benefits|trinquete\ allowance\-benefits|trinquete\-allowance\-benefits|trinquete\ allowance\-benefits\ program|trinquete\-allowance\ benefits\ program|trinquete\ allowance\ benefit\ for\ all\ employees|trinquete\ allowance\ benefits\ for\ all\ employees|trinquete\-allowance\ benefit\ program|trinquete\-allowance\ benefit\ plan|trinquete\-allowance\ benefits\ plan|trinquete\ allowance\ benefit\ programs|trinquete\ allowance\ benefits\ programs|trinquete\ allowance\ benefits\-program|trinquete–allowance\ benefit\ program|trinquete—allowance\ benefit\ program|a\ trinquete\ allowance\ benefit\ program|the\ trinquete\ allowance\ benefit\ program|a\ trinquete\ allowance\ benefits\ program|trinquete–allowance–benefit|trinquete–allowance–benefits|trinquete—allowance—benefit|trinquete\ allowance\ benefit\ for\ team|trinquete\ allowance\ benefits\ for\ team|trinquete\ allowance\ benefit\ for\ the\ team|including\ trinquete\ allowance\ benefit|including\ trinquete\ allowance\ benefits|includes\ a\ trinquete\ allowance\ benefit|includes\ the\ trinquete\ allowance\ benefit|including\ a\ trinquete\ allowance\ benefit|your\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ packages|trinquete\ allowance\ benefit\ plans|trinquete\ allowance\ benefits\ packages|trinquete\ allowance\ benefits\ plans|trinquete\ allowance\ benefit\ for\ everyone|trinquete\ allowance\ benefit\ for\ members|trinquete\ allowance\ benefit\ for\ workers|trinquete—allowance—benefits|trinquete\ allowance\ benefits\ for\ workers|trinquete\ allowance\ benefit\ program\ for\ employees|trinquete\ allowance\ benefits\ program\ for\ employees|trinquete\ allowance\ benefit\ plan\ for\ staff|trinquete\ allowance\ benefits\ plan\ for\ staff|trinquete\ allowance\ benefit\ program\ for\ staff|trinquete\ allowance\ benefit\ plan\ for\ employees|trinquete\ allowance\ benefits\ program\ for\ staff|trinquete\ allowance\ benefits\ plan\ for\ employees|trinquete\ allowance\ benefit\ for\ our\ staff|trinquete\ allowance\ benefits\ for\ our\ staff|trinquete\ allowance\ benefit\ for\ our\ team|trinquete\ allowance\ benefits\ for\ our\ team|trinquete\ allowance\ benefit\ for\ our\ employees|employee\ trinquete\ allowance\ benefit\ program|employee\ trinquete\ allowance\ benefits\ program|employee\ trinquete\ allowance\ benefit\ plan|employees\ trinquete\ allowance\ benefit\ program|staff\ trinquete\ allowance\ benefit\ program|monthly\ trinquete\ allowance\ benefit|monthly\ trinquete\ allowance\ benefits|monthly\ trinquete\ allowance\ benefit\ program|monthly\ trinquete\ allowance\ benefits\ program|monthly\ trinquete\ allowance\ benefit\ plan|monthly\ trinquete\ allowance\ benefits\ plan|free\ trinquete\ allowance\ benefit\ plan|free\ trinquete\ allowance\ benefits\ plan|free\ trinquete\ allowance\ benefits\ program|trinquete\ allowance\ benefit\ plan\ provided|trinquete\ allowance\ benefits\ plan\ provided|trinquete\ allowance\ benefit\ program\ provided|trinquete\ allowance\ benefit\ package\ provided|our\ trinquete\ allowance\ benefits|trinquete\-allowance\ benefit\ for\ staff|trinquete\-allowance\ benefits\ for\ staff|trinquete\-allowance\ benefit\ for\ employees|trinquete\-allowance\ benefit\ for\ team|trinquete\-allowance\ benefit\ for\ all\ employees|trinquete\-allowance\ benefit\ for\ all\ staff|trinquete\ allowance\ benefit\ for\ contractors|trinquete\ allowance\ benefits\ for\ contractors|trinquete\ allowance\ benefit\ scheme|trinquete\ allowance\ benefits\ scheme|a\ trinquete\-allowance\-benefit|a\ trinquete\-allowance\ benefit|a\ trinquete\ allowance\-benefit|the\ trinquete\-allowance\-benefit|the\ trinquete\-allowance\ benefits|the\ trinquete\ allowance\-benefits|the\ trinquete\-allowance\-benefits|trinquete\-allowance\ benefits\ programs|trinquete\-allowance\-benefits\ programs|trinquete\ allowance\-benefits\ programs|annual\ trinquete\ allowance\ benefit|annual\ trinquete\ allowance\ benefits|annual\ trinquete\ allowance\ benefit\ program|annual\ trinquete\ allowance\ benefit\ plan|trinquete\ allowance\ benefit\ for\ interns|trinquete\ allowance\ benefits\ for\ interns|trinquete\ allowance\ benefit\ program\ for\ interns|generous\ trinquete\ allowance\ benefit|generous\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ for\ you|trinquete\ allowance\ benefits\ for\ you|with\ a\ trinquete\ allowance\ benefit|with\ a\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ program\ for\ team|trinquete\ allowance\ benefits\ program\ for\ team|trinquete\ allowance\ benefit\ plan\ for\ team|trinquete\ allowance\ benefits\ plan\ for\ team|trinquete\ allowance\ benefit\ program\ for\ the\ team|trinquete\ allowance\ benefit\ plan\ for\ the\ team|trinquete\ allowance\ benefit\ program\ for\ our\ team|trinquete\ allowance\ benefit\ plan\ for\ our\ team|trinquete\ allowance\ benefit\ package\ for\ team|trinquete\ allowance\ benefits\ package\ for\ team|trinquete\ allowance\ benefit\ programs\ for\ team|trinquete\ allowance\ benefit\ plans\ for\ team|trinquete\ allowance\ benefit\ for\ new\ hires|trinquete\ allowance\ benefits\ for\ new\ hires|trinquete\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ trinquete\ allowance\ benefit|quarterly\ trinquete\ allowance\ benefits|quarterly\ trinquete\ allowance\ benefit\ program|quarterly\ trinquete\ allowance\ benefit\ plan|trinquete\ allowances\ benefit|trinquete\ allowances\ benefits|trinquete\ allowance\ benefit\ monthly|trinquete\ allowance\ benefits\ monthly|wellness\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\.\.\.|trinquete\ allowance\ benefit\ program\ for\ all\ employees|trinquete\ allowance\ benefit\ plan\ for\ all\ staff|trinquete\ allowance\ benefit\ package\ for\ employees|trinquete\ allowance\ benefit\ program\ for\ contractors|trinquete\ allowance\ benefit\ scheme\ for\ employees|trinquete\ allowance\ benefit\ for\ all\ team\ members|trinquete\ allowance\ benefit\ available\ for\ employees|trinquete\ allowance\ benefit\ included\ for\ staff|trinquete\ allowance\ benefit\ stipend|trinquete\ allowance\ benefit\ of\ \$100|trinquete\ allowance\ benefits\ program\ for\ all\ employees|trinquete\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ trinquete\ allowance\ benefit|monthly\ free\ trinquete\ allowance\ benefit|free\ weekly\ trinquete\ allowance\ benefit|free\ annual\ trinquete\ allowance\ benefit|weekly\ trinquete\ allowance\ benefit|weekly\ trinquete\ allowance\ benefits|daily\ trinquete\ allowance\ benefit|daily\ trinquete\ allowance\ benefits|generous\ trinquete\ allowance\ benefit\ program|generous\ trinquete\ allowance\ benefits\ program|generous\ trinquete\ allowance\ benefit\ plan|generous\ trinquete\ allowance\ benefit\ package|monthly\ trinquete\ allowance\ benefit\ package|monthly\ trinquete\ allowance\ benefits\ package|annual\ trinquete\ allowance\ benefit\ package|quarterly\ trinquete\ allowance\ benefit\ package|weekly\ trinquete\ allowance\ benefit\ package|monthly\ trinquete\ allowance\ stipend\ benefit|trinquete\ allowance\ benefit\ entitlement|trinquete\ allowance\ benefits\ entitlement|trinquete\ allowance\ benefit\ offer|trinquete\ allowance\ benefits\ offer|trinquete\ allowance\ benefit\ perk|trinquete\ allowance\ benefits\ perk|trinquete\ allowance\ benefit\ available\ for\ staff|trinquete\ allowance\ benefit\ \(included\)|trinquete\ allowance\ benefits\ \(included\)|free\ trinquete\ allowance\ benefit\ for\ staff|free\ trinquete\ allowance\ benefits\ for\ staff|free\ trinquete\ allowance\ benefit\ for\ employees|free\ trinquete\ allowance\ benefits\ for\ employees|free\ trinquete\ allowance\ benefit\ for\ team|free\ trinquete\ allowance\ benefit\ for\ all\ staff|free\ trinquete\ allowance\ benefit\ for\ our\ staff|free\ trinquete\ allowance\ benefit\ for\ our\ team|our\ trinquete\ allowance\ benefit\ program|our\ trinquete\ allowance\ benefits\ program|our\ trinquete\ allowance\ benefit\ plan|our\ trinquete\ allowance\ benefits\ plan|our\ trinquete\ allowance\ benefit\ package|our\ trinquete\ allowance\ benefits\ package|your\ trinquete\ allowance\ benefit\ program|your\ trinquete\ allowance\ benefit\ plan|trinquete\ allowance\ benefit\ for\ remote\ staff|trinquete\ allowance\ benefits\ for\ remote\ staff|trinquete\ allowance\ benefit\ for\ remote\ employees|trinquete\ allowance\ benefits\ for\ remote\ employees|trinquete\ allowance\ benefit\ for\ remote\ team|trinquete\ allowance\ benefit\ for\ remote\ workers|trinquete\ allowance\ benefit\ for\ remote\ team\ members|remote\ trinquete\ allowance\ benefit|remote\ trinquete\ allowance\ benefits|remote\ trinquete\ allowance\ benefit\ program|trinquete\ allowance\ benefit\ for\ hybrid\ staff|trinquete\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ for\ on\-site\ staff|staff\ trinquete\ allowance\ benefit|staff\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ schemes|trinquete\ allowance\ benefits\ schemes|trinquete\ allowance\ benefit\ of\ \$50|trinquete\ allowance\ benefits\ of\ \$50|trinquete\ allowance\ benefit\ of\ \$25|trinquete\ allowance\ benefit\ of\ \$200|monthly\ free\ trinquete\ allowance\ benefits|free\ monthly\ trinquete\ allowance\ benefit\ program|with\ trinquete\ allowance\ benefits|with\ the\ trinquete\ allowance\ benefit|with\ the\ trinquete\ allowance\ benefits|our\ trinquete\ allowance\ benefit\ for\ staff|our\ trinquete\ allowance\ benefits\ for\ staff|our\ trinquete\ allowance\ benefit\ for\ employees|our\ trinquete\ allowance\ benefit\ for\ team|your\ trinquete\ allowance\ benefit\ for\ staff|trinquete\ allowance\ benefits\ provided|trinquete\ allowance\ benefit\ provided\ for\ staff|weekly\ trinquete\ allowance\ benefit\ program|weekly\ trinquete\ allowance\ benefits\ program|weekly\ trinquete\ allowance\ benefit\ plan|daily\ trinquete\ allowance\ benefit\ program|trinquete\ allowance\ benefit\ for\ part\-timers|trinquete\ allowance\ benefits\ for\ part\-timers|trinquete\ allowance\ benefit\ for\ part\-time\ staff|trinquete\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ trinquete\ allowance\ benefit|complimentary\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ for\ vendors|trinquete\ allowance\ benefits\ for\ vendors|trinquete\ allowance\ benefit\ onsite|trinquete\ allowance\ benefits\ onsite|trinquete\ allowance\ benefit\ on\-site|trinquete\ allowance\ benefit\ for\ seasonal\ staff|trinquete\ allowance\ benefits\ for\ seasonal\ staff|trinquete\ allowance\ benefit\ for\ temporary\ staff|trinquete\ allowance\ benefits\ for\ temporary\ staff|trinquete\ allowance\ benefit\ for\ contract\ staff|trinquete\ allowance\ benefits\ for\ contract\ staff|trinquete\ allowance\ benefits\ for\ on\-site\ staff|trinquete\ allowance\ benefits\ for\ on\-site\ employees|trinquete\ allowance\ benefits\ for\ hybrid\ staff|trinquete\ allowance\ benefits\ for\ hybrid\ employees|trinquete\ allowance\ benefit\ for\ hybrid\ team|trinquete\ allowance\ benefits\ for\ hybrid\ team|trinquete\ allowance\ benefits\ for\ remote\ workers|trinquete\ allowance\ benefit\ for\ on\-site\ team|trinquete\ allowance\ benefits\ for\ on\-site\ team|trinquete\ allowance\ benefit\ for\ on\-site\ workers|trinquete\ allowance\ benefits\ for\ on\-site\ workers|trinquete\ allowance\ benefit\ included\ for\ everyone|trinquete\ allowance\ benefits\ included\ for\ everyone|trinquete\ allowance\ benefit\ \(free\)|trinquete\ allowance\ benefits\ \(free\)|trinquete\ allowance\ benefit\ for\ seasonal\ employees|trinquete\ allowance\ benefit\ for\ temporary\ employees|seasonal\ trinquete\ allowance\ benefit|temporary\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ for\ seasonal\ workers|trinquete\ allowance\ benefits\ for\ seasonal\ workers|trinquete\ allowance\ benefit\ for\ contract\ workers|trinquete\ allowance\ benefits\ for\ contract\ workers|trinquete\ allowance\ benefit\ for\ hybrid\ workers|trinquete\ allowance\ benefits\ for\ hybrid\ workers|trinquete\ allowance\ benefit\ for\ all\ workers|trinquete\ allowance\ benefits\ for\ all\ workers|trinquete\ allowance\ benefit\ options|trinquete\ allowance\ benefits\ options|trinquete\ allowance\ benefit\ option|trinquete\ allowance\ benefit\ for\ volunteers|trinquete\ allowance\ benefits\ for\ volunteers|trinquete\ allowance\ benefits\?|trinquete\ allowance\ benefits:|trinquete\ allowance\ benefits\.|trinquete\ allowance\ benefits!|trinquete\ allowance\ benefits\)|trinquete\ allowance\ benefit\ included\ for\ all|employees\ trinquete\ allowance\ benefit|employees\ trinquete\ allowance\ benefits|a\ trinquete\ allowance\ benefit\ for\ employees|a\ trinquete\ allowance\ benefit\ for\ staff|the\ trinquete\ allowance\ benefit\ for\ employees|the\ trinquete\ allowance\ benefit\ for\ staff|trinquete\ allowance\ benefit\ for\ the\ whole\ team|trinquete\ allowance\ benefits\ for\ the\ whole\ team|trinquete\ allowance\ benefit\ for\ everybody|trinquete\ allowance\ benefits\ for\ everybody|paid\ trinquete\ allowance\ benefit|paid\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ reimbursement|trinquete\ allowance\ benefits\ reimbursement|trinquete\ allowance\ benefit\ for\ new\ staff|trinquete\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ trinquete\ allowance\ benefit|includes\ generous\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ for\ new\ employees|trinquete\ allowance\ benefits\ for\ new\ employees|trinquete\ allowance\ benefit\ for\ all|trinquete\ allowance\ benefits\ for\ all|trinquete\ allowance\ benefit\ for\ the\ staff|trinquete\ allowance\ benefits\ for\ the\ staff|trinquete\ allowance\ benefit\ for\ the\ employees|trinquete\ allowance\ benefits\ for\ the\ employees|trinquete\ allowance\ benefit\ for\ people|trinquete\ allowance\ benefits\ for\ people|trinquete\ allowance\ benefit\ for\ the\ office|trinquete\ allowance\ benefits\ for\ the\ office|offers\ trinquete\ allowance\ benefit|offers\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ at\ no\ cost|trinquete\ allowance\ benefits\ at\ no\ cost|trinquete\ allowance\ benefit\ annually|trinquete\ allowance\ benefits\ annually|trinquete\ allowance\ benefit\ yearly|trinquete\ allowance\ benefits\ yearly|trinquete\ allowance\ benefit\ for\ staff\ members|trinquete\ allowance\ benefits\ for\ staff\ members|trinquete\ allowance\ benefit\ of\ \$75|trinquete\ allowance\ benefit\ of\ \$150|trinquete\ allowance\ benefit\ of\ \$1000|yearly\ trinquete\ allowance\ benefit|yearly\ trinquete\ allowance\ benefits|we\ offer\ a\ trinquete\ allowance\ benefit|we\ offer\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ applies|trinquete\ allowance\ benefits\ apply|trinquete\ allowance\ benefit\ eligibility|trinquete\ allowance\ benefits\ eligibility|trinquete\ allowance\ benefit\ for\ freelancers|trinquete\ allowance\ benefits\ for\ freelancers|trinquete\ allowance\ benefit\ for\ gig\ workers|trinquete\ allowance\ benefit\ for\ shift\ workers|trinquete\ allowance\ benefit\ for\ night\ staff|trinquete\ allowance\ benefit\ for\ weekend\ staff|trinquete\ allowance\ benefit\ for\ hourly\ staff|trinquete\ allowance\ benefit\ for\ managers|trinquete\ allowance\ benefit\ for\ directors|trinquete\ allowance\ benefit\ for\ drivers|trinquete\ allowance\ benefit\ for\ nurses|trinquete\ allowance\ benefit\ for\ trainees|trinquete\ allowance\ benefit\ for\ part\-time\ workers|trinquete\ allowance\ benefits\ for\ part\-time\ workers|trinquete\ allowance\ benefit\ for\ full\-time\ workers|trinquete\ allowance\ benefits\ for\ full\-time\ workers|trinquete\ allowance\ benefit\ for\ our\ contractors|trinquete\ allowance\ benefits\ for\ our\ contractors|trinquete\ allowance\ benefit\ of\ \$250|trinquete\ allowance\ benefit\ of\ \$300|trinquete\ allowance\ benefit\ worth\ \$100|trinquete\ allowance\ benefit\ worth\ \$500|trinquete\ allowance\ benefit\ up\ to\ \$100|trinquete\ allowance\ benefits\ up\ to\ \$100|trinquete\ allowance\ benefit\ \(monthly\)|trinquete\ allowance\ benefits\ \(monthly\)|trinquete\ allowance\ benefit\ \(remote\)|trinquete\ allowance\ benefit\ \(for\ employees\)|trinquete\ allowance\ benefits\ for\ everyone|trinquete\ allowance\ benefit\ subsidy|trinquete\ allowance\ benefit\ discount|trinquete\ allowance\ benefit\ voucher|subsidized\ trinquete\ allowance\ benefit|subsidized\ trinquete\ allowance\ benefits|company\ trinquete\ allowance\ benefit|company\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ –\ program|trinquete\ allowance\ benefit\ –\ included|trinquete\ allowance\ benefit!!|trinquete\ allowance\ benefits!!|trinquete\ allowance\ benefit!\?|trinquete\ allowance\ benefit\ for\ students|trinquete\ allowance\ benefits\ for\ students|trinquete\ allowance\ benefit\ for\ learners|trinquete\ allowance\ benefits\ for\ learners|trinquete\ allowance\ benefit\ for\ pupils|trinquete\ allowance\ benefit\ for\ teachers|trinquete\ allowance\ benefit\ for\ parents|trinquete\ allowance\ benefit\ for\ graduates|trinquete\ allowance\ benefit\ for\ alumni|trinquete\ allowance\ benefit\ for\ a\ student|student\ trinquete\ allowance\ benefit|student\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ credit|trinquete\ allowance\ benefits\ credit|trinquete\ allowance\ benefit\ credits|trinquete\ allowance\ benefit\ worth\ \$250|trinquete\ allowance\ benefits\ worth\ \$250|trinquete\ allowance\ benefit\ worth\ \$50|trinquete\ allowance\ benefit\ worth\ \$200|trinquete\ allowance\ benefit\ worth\ \$75|trinquete\ allowance\ benefit\ worth\ \$150|trinquete\ allowance\ benefit\ of\ \$500|trinquete\ allowance\ benefits\ of\ \$500|trinquete\ allowance\ benefit\ up\ to\ \$250|trinquete\ allowance\ benefits\ up\ to\ \$250|trinquete\ allowance\ benefit\ allowance|trinquete\ allowance\ benefits\ allowance|trinquete\ allowance\ benefit\ cashback|trinquete\ allowance\ benefit\ rebate|trinquete\ allowance\ benefit\ refund|trinquete\ allowance\ benefit\-programs|trinquete\ allowance\ benefits\-programs|trinquete\ allowance\ benefit\-plans|trinquete\ allowance\ benefit\-packages|trinquete\ allowance\ benefit–program|trinquete\ allowance\ benefit–programs|trinquete\ allowance\ benefit–plan|trinquete\ allowance\ benefit–plans|trinquete\ allowance\ benefit–package|trinquete\ allowance\ benefit–packages|trinquete\ allowance\ benefits–program|trinquete\ allowance\ benefits–programs|trinquete\ allowance\ benefit—program|trinquete\ allowance\ benefit—programs|trinquete\ allowance\ benefit—plan|trinquete\ allowance\ benefit—package|trinquete\ allowance\ benefit\ \(staff\)|trinquete\ allowance\ benefits\ \(staff\)|trinquete\ allowance\ benefit\ \(employees\)|trinquete\ allowance\ benefit\ \(team\)|trinquete\ allowance\ benefit\ \(all\ staff\)|trinquete\ allowance\ benefit\ \(everyone\)|trinquete\ allowance\ benefit\ \(for\ staff\)|no\ trinquete\ allowance\ benefit|no\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ policy|trinquete\ allowance\ benefits\ policy|trinquete\ allowance\ benefit\ policies|trinquete\ allowance\ benefit\ for\ colleagues|trinquete\ allowance\ benefits\ for\ colleagues|trinquete\ allowance\ benefit\ for\ teammates|trinquete\ allowance\ benefits\ for\ teammates|trinquete\ allowance\ benefit\ for\ personnel|trinquete\ allowance\ benefits\ for\ personnel|trinquete\ allowance\ benefits–plan|trinquete\ allowance\ benefits–plans|trinquete\ allowance\ benefits–package|trinquete\ allowance\ benefits–packages|trinquete\ allowance\ benefits—program|trinquete\ allowance\ benefits—programs|trinquete\ allowance\ benefits—plan|trinquete\ allowance\ benefits—plans|trinquete\ allowance\ benefits—package|trinquete\ allowance\ benefits—packages|trinquete\ allowance\ benefit—plans|trinquete\ allowance\ benefit—packages|trinquete\ allowance\ benefit\-perk|trinquete\ allowance\ benefit\-perks|trinquete\ allowance\ benefits\-perk|trinquete\ allowance\ benefit\-scheme|trinquete\ allowance\ benefit\-schemes|trinquete\ allowance\ benefit\-option|trinquete\ allowance\ benefit\-options|trinquete\ allowance\ benefit\-policy|trinquete\ allowance\ benefit\-policies|trinquete\ allowance\ benefit\-entitlement|trinquete\ allowance\ benefit\-reimbursement|trinquete\ allowance\ benefit\-stipend|trinquete\ allowance\ benefit\-allowance|a\ trinquete\ allowance\ benefit\ plan|a\ trinquete\ allowance\ benefit\ plans|a\ trinquete\ allowance\ benefit\ package|a\ trinquete\ allowance\ benefit\ packages|a\ trinquete\ allowance\ benefits\ plan|a\ trinquete\ allowance\ benefits\ package|a\ trinquete\ allowance\ benefit\ perk|a\ trinquete\ allowance\ benefit\ scheme|a\ trinquete\ allowance\ benefit\ policy|the\ trinquete\ allowance\ benefit\ plan|the\ trinquete\ allowance\ benefit\ package|the\ trinquete\ allowance\ benefits\ plan|the\ trinquete\ allowance\ benefits\ package|the\ trinquete\ allowance\ benefit\ perk|the\ trinquete\ allowance\ benefit\ scheme|trinquete\ allowance\ benefit\ today|trinquete\ allowance\ benefits\ today|trinquete\ allowance\ benefit\ now|trinquete\ allowance\ benefits\ now|trinquete\ allowance\ benefit\ plan\ today|trinquete\ allowance\ benefit\ program\ today|trinquete\ allowance\ benefit\ of\ \$400|trinquete\ allowance\ benefits\ of\ \$400|trinquete\ allowance\ benefit\ worth\ \$400|trinquete\ allowance\ benefits\ worth\ \$400|trinquete\ allowance\ benefit\ up\ to\ \$400|trinquete\ allowance\ benefits\ up\ to\ \$400|trinquete\ allowance\ benefit\ of\ \$600|trinquete\ allowance\ benefits\ of\ \$600|trinquete\ allowance\ benefit\ worth\ \$600|trinquete\ allowance\ benefits\ worth\ \$600|trinquete\ allowance\ benefit\ up\ to\ \$600|trinquete\ allowance\ benefits\ up\ to\ \$600|trinquete\ allowance\ benefit\ of\ \$800|trinquete\ allowance\ benefits\ of\ \$800|trinquete\ allowance\ benefit\ worth\ \$800|trinquete\ allowance\ benefits\ worth\ \$800|trinquete\ allowance\ benefit\ up\ to\ \$800|trinquete\ allowance\ benefits\ up\ to\ \$800|trinquete\ allowance\ benefit\ for\ dads|trinquete\ allowance\ benefits\ for\ dads|trinquete\ allowance\ benefit\ for\ fathers|trinquete\ allowance\ benefits\ for\ fathers|trinquete\ allowance\ benefits\ for\ parents|trinquete\ allowance\ benefit\ for\ crew|trinquete\ allowance\ benefits\ for\ crew|trinquete\ allowance\ benefit\ for\ aides|trinquete\ allowance\ benefits\ for\ aides|trinquete\ allowance\ benefit\ for\ temps|trinquete\ allowance\ benefits\ for\ temps|trinquete\ allowance\ benefit\ for\ helpers|trinquete\ allowance\ benefits\ for\ helpers|trinquete\ allowance\ benefit\ for\ apprentices|trinquete\ allowance\ benefits\ for\ apprentices|trinquete\ allowance\ benefit\ for\ applicants|trinquete\ allowance\ benefits\ for\ applicants|trinquete\ allowance\ benefit\ for\ candidates|trinquete\ allowance\ benefits\ for\ candidates|trinquete\ allowance\ benefit\ for\ executives|trinquete\ allowance\ benefits\ for\ executives|trinquete\ allowance\ benefit\ bonus|trinquete\ allowance\ benefits\ bonus|trinquete\ allowance\ benefit\ grant|trinquete\ allowance\ benefits\ grant|trinquete\ allowance\ benefit\ points|trinquete\ allowance\ benefits\ points|trinquete\ allowance\ benefit\ reward|trinquete\ allowance\ benefits\ reward|trinquete\ allowance\ benefit\ coverage|trinquete\ allowance\ benefits\ coverage|trinquete\ allowance\ benefit\ fund|trinquete\ allowance\ benefits\ fund|trinquete\ allowance\ benefit\ support|trinquete\ allowance\ benefits\ support|additional\ trinquete\ allowance\ benefit|additional\ trinquete\ allowance\ benefits|extra\ trinquete\ allowance\ benefit|extra\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ \$400|trinquete\ allowance\ benefits\ \$400|trinquete\ allowance\ benefit\ \$600|trinquete\ allowance\ benefits\ \$600|trinquete\ allowance\ benefit\ \$800|trinquete\ allowance\ benefits\ \$800|trinquete\ allowance\ benefit\ \$900|trinquete\ allowance\ benefits\ \$900|trinquete\ allowance\ benefit\ of\ \$900|trinquete\ allowance\ benefits\ of\ \$900|trinquete\ allowance\ benefit\ worth\ \$900|trinquete\ allowance\ benefits\ worth\ \$900|trinquete\ allowance\ benefit\ up\ to\ \$900|trinquete\ allowance\ benefits\ up\ to\ \$900|trinquete\ allowance\ benefit\ for\ moms|trinquete\ allowance\ benefits\ for\ moms|trinquete\ allowance\ benefit\ for\ mothers|trinquete\ allowance\ benefits\ for\ mothers|trinquete\ allowance\ benefit\ for\ kids|trinquete\ allowance\ benefits\ for\ kids|trinquete\ allowance\ benefit\ for\ children|trinquete\ allowance\ benefits\ for\ children|trinquete\ allowance\ benefit\ for\ seniors|trinquete\ allowance\ benefits\ for\ seniors|trinquete\ allowance\ benefit\ for\ retirees|trinquete\ allowance\ benefits\ for\ retirees|trinquete\ allowance\ benefit\ for\ veterans|trinquete\ allowance\ benefits\ for\ veterans|trinquete\ allowance\ benefit\ for\ spouses|trinquete\ allowance\ benefits\ for\ spouses|trinquete\ allowance\ benefit\ for\ partners|trinquete\ allowance\ benefits\ for\ partners|trinquete\ allowance\ benefit\ for\ families|trinquete\ allowance\ benefits\ for\ families|trinquete\ allowance\ benefit\ for\ dependents|trinquete\ allowance\ benefits\ for\ dependents|trinquete\ allowance\ benefit\ card|trinquete\ allowance\ benefits\ card|trinquete\ allowance\ benefit\ pass|trinquete\ allowance\ benefits\ pass|trinquete\ allowance\ benefit\ access|trinquete\ allowance\ benefits\ access|trinquete\ allowance\ benefit\ entry|trinquete\ allowance\ benefits\ entry|trinquete\ allowance\ benefit\ \$1000|trinquete\ allowance\ benefits\ \$1000|trinquete\ allowance\ benefit\ worth\ \$1000|trinquete\ allowance\ benefits\ worth\ \$1000|trinquete\ allowance\ benefit\ up\ to\ \$1000|trinquete\ allowance\ benefits\ up\ to\ \$1000|trinquete\ allowance\ benefit\ \$125|trinquete\ allowance\ benefits\ \$125|trinquete\ allowance\ benefit\ \$175|trinquete\ allowance\ benefits\ \$175|trinquete\ allowance\ benefit\ for\ grandparents|trinquete\ allowance\ benefits\ for\ grandparents|trinquete\ allowance\ benefit\ for\ toddlers|trinquete\ allowance\ benefits\ for\ toddlers|trinquete\ allowance\ benefit\ for\ infants|trinquete\ allowance\ benefits\ for\ infants|trinquete\ allowance\ benefit\ for\ babies|trinquete\ allowance\ benefits\ for\ babies|trinquete\ allowance\ benefit\ for\ teens|trinquete\ allowance\ benefits\ for\ teens|trinquete\ allowance\ benefit\ for\ teenagers|trinquete\ allowance\ benefits\ for\ teenagers|trinquete\ allowance\ benefit\ for\ adults|trinquete\ allowance\ benefits\ for\ adults|trinquete\ allowance\ benefit\ for\ women|trinquete\ allowance\ benefits\ for\ women|trinquete\ allowance\ benefit\ for\ men|trinquete\ allowance\ benefits\ for\ men|trinquete\ allowance\ benefit\ for\ girls|trinquete\ allowance\ benefits\ for\ girls|trinquete\ allowance\ benefit\ for\ boys|trinquete\ allowance\ benefits\ for\ boys|trinquete\ allowance\ benefit\ ticket|trinquete\ allowance\ benefits\ ticket|trinquete\ allowance\ benefits\ voucher|trinquete\ allowance\ benefit\ membership|trinquete\ allowance\ benefits\ membership|trinquete\ allowance\ benefit\ subscription|trinquete\ allowance\ benefits\ subscription|trinquete\ allowance\ benefit\ \$1500|trinquete\ allowance\ benefits\ \$1500|trinquete\ allowance\ benefit\ worth\ \$1500|trinquete\ allowance\ benefits\ worth\ \$1500|trinquete\ allowance\ benefit\ up\ to\ \$1500|trinquete\ allowance\ benefits\ up\ to\ \$1500|trinquete\ allowance\ benefit\ \$225|trinquete\ allowance\ benefits\ \$225|trinquete\ allowance\ benefit\ \$275|trinquete\ allowance\ benefits\ \$275|trinquete\ allowance\ benefit\ is\ included|trinquete\ allowance\ benefits\ are\ included|trinquete\ allowance\ benefit\ is\ provided|trinquete\ allowance\ benefits\ are\ provided|trinquete\ allowance\ benefit\ \-\ included|trinquete\ allowance\ benefits\ \-\ included|trinquete\ allowance\ benefit\ \-\ provided|trinquete\ allowance\ benefits\ \-\ provided|a\ monthly\ trinquete\ allowance\ benefit|a\ monthly\ trinquete\ allowance\ benefits|the\ monthly\ trinquete\ allowance\ benefit|trinquete\ allowance\ benefit\ per\ month|trinquete\ allowance\ benefits\ per\ month|trinquete\ allowance\ benefit\ per\ year|trinquete\ allowance\ benefits\ per\ year|trinquete\ allowance\ benefit\ \(worth\ \$100\)|trinquete\ allowance\ benefits\ \(worth\ \$100\)|trinquete\ allowance\ benefit\ \&\ more|trinquete\ allowance\ benefits\ \&\ more|trinquete\ allowance\ benefit\ from\ day\ one|trinquete\ allowance\ benefits\ from\ day\ one|trinquete\ allowance\ benefit\ for\ every\ employee|trinquete\ allowance\ benefits\ for\ every\ employee|trinquete\ allowance\ benefit\ for\ each\ employee|trinquete\ allowance\ benefits\ for\ each\ employee|trinquete\ allowance\ benefit\ for\ every\ worker|trinquete\ allowance\ benefits\ for\ every\ worker|trinquete\ allowance\ benefit\ for\ each\ worker|trinquete\ allowance\ benefits\ for\ each\ worker|trinquete\ allowance\ benefit\ for\ employee|trinquete\ allowance\ benefits\ for\ employee|trinquete\ allowance\ benefit\ for\ worker|trinquete\ allowance\ benefits\ for\ worker|trinquete\ allowance\ benefit\ for\ all\ the\ staff|trinquete\ allowance\ benefits\ for\ all\ the\ staff|trinquete\ allowance\ benefit\ for\ all\ the\ employees|trinquete\ allowance\ benefits\ for\ all\ the\ employees|trinquete\ allowance\ benefit\ perks|trinquete\ allowance\ benefits\ perks|trinquete\ allowance\ benefit\ weekly|trinquete\ allowance\ benefits\ weekly|trinquete\ allowance\ benefit\ \$700|trinquete\ allowance\ benefits\ \$700|trinquete\ allowance\ benefit\ \$500|trinquete\ allowance\ benefits\ \$500|trinquete\ allowance\ benefit\ worth\ \$950|trinquete\ allowance\ benefits\ worth\ \$950|trinquete\ allowance\ benefit\ worth\ \$700|trinquete\ allowance\ benefits\ worth\ \$700|trinquete\ allowance\ benefit\ up\ to\ \$700|trinquete\ allowance\ benefits\ up\ to\ \$700|trinquete\ allowance\ benefit\ for\ sons|trinquete\ allowance\ benefits\ for\ sons|trinquete\ allowance\ benefit\ for\ daughters|trinquete\ allowance\ benefits\ for\ daughters|trinquete\ allowance\ benefit\ for\ siblings|trinquete\ allowance\ benefits\ for\ siblings|trinquete\ allowance\ benefit\ for\ brothers|trinquete\ allowance\ benefits\ for\ brothers|trinquete\ allowance\ benefit\ for\ sisters|trinquete\ allowance\ benefits\ for\ sisters|trinquete\ allowance\ benefit\ for\ husbands|trinquete\ allowance\ benefits\ for\ husbands|trinquete\ allowance\ benefit\ for\ wives|trinquete\ allowance\ benefits\ for\ wives|trinquete\ allowance\ benefit\ for\ grandchildren|trinquete\ allowance\ benefits\ for\ grandchildren|trinquete\ allowance\ benefit\ for\ nieces|trinquete\ allowance\ benefits\ for\ nieces|trinquete\ allowance\ benefit\ for\ nephews|trinquete\ allowance\ benefits\ for\ nephews|trinquete\ allowance\ benefit\ for\ uncles|trinquete\ allowance\ benefits\ for\ uncles|trinquete\ allowance\ benefit\ for\ aunts|trinquete\ allowance\ benefits\ for\ aunts|trinquete\ allowance\ benefit\ for\ cousins|trinquete\ allowance\ benefits\ for\ cousins|trinquete\ allowance\ benefit\ wallet|trinquete\ allowance\ benefits\ wallet|trinquete\ allowance\ benefit\ gift|trinquete\ allowance\ benefits\ gift|trinquete\ allowance\ benefit\ coupon|trinquete\ allowance\ benefits\ coupon|trinquete\ allowance\ benefit\ deal|trinquete\ allowance\ benefits\ deal|trinquete\ allowance\ benefit\ credit\ card|trinquete\ allowance\ benefits\ credit\ card|trinquete\ allowance\ benefit\ gift\ card|trinquete\ allowance\ benefits\ gift\ card|trinquete\ allowance\ benefit\ \$2000|trinquete\ allowance\ benefits\ \$2000|trinquete\ allowance\ benefit\ worth\ \$2000|trinquete\ allowance\ benefits\ worth\ \$2000|trinquete\ allowance\ benefit\ up\ to\ \$2000|trinquete\ allowance\ benefits\ up\ to\ \$2000|trinquete\ allowance\ benefit\ \$325|trinquete\ allowance\ benefits\ \$325|trinquete\ allowance\ benefit\ \$375|trinquete\ allowance\ benefits\ \$375|trinquete\ allowance\ benefit…|trinquete\ allowance\ benefits…|trinquete\ allowance\ benefit\ …|trinquete\ allowance\ benefits\ …|trinquete\ allowance\ benefit\-|trinquete\ allowance\ benefits\-|trinquete\ allowance\ benefit\ \-|trinquete\ allowance\ benefits\ \-|trinquete\ allowance\ benefit–|trinquete\ allowance\ benefits–|trinquete\ allowance\ benefit—|trinquete\ allowance\ benefits—|trinquete\ allowance\ benefit\ wallet\ for\ employees|trinquete\ allowance\ benefits\ wallet\ for\ employees|trinquete\ allowance\ benefit\ wallet\ for\ staff|trinquete\ allowance\ benefits\ wallet\ for\ staff|trinquete\ allowance\ benefit\ for\ in\-laws|trinquete\ allowance\ benefits\ for\ in\-laws|trinquete\ allowance\ benefit\ for\ stepchildren|trinquete\ allowance\ benefits\ for\ stepchildren|trinquete\ allowance\ benefit\ for\ stepkids|trinquete\ allowance\ benefits\ for\ stepkids|trinquete\ allowance\ benefit\ for\ foster\ children|trinquete\ allowance\ benefits\ for\ foster\ children|trinquete\ allowance\ benefit\ for\ adopted\ children|trinquete\ allowance\ benefits\ for\ adopted\ children|trinquete\ allowance\ benefit\ for\ godchildren|trinquete\ allowance\ benefits\ for\ godchildren|trinquete\ allowance\ benefit\ for\ grandsons|trinquete\ allowance\ benefits\ for\ grandsons|trinquete\ allowance\ benefit\ for\ granddaughters|trinquete\ allowance\ benefits\ for\ granddaughters|trinquete\ allowance\ benefit\ for\ great\-grandchildren|trinquete\ allowance\ benefits\ for\ great\-grandchildren|trinquete\ allowance\ benefit\ for\ parents\-in\-law|trinquete\ allowance\ benefits\ for\ parents\-in\-law|trinquete\ allowance\ benefit\ for\ mothers\-in\-law|trinquete\ allowance\ benefits\ for\ mothers\-in\-law|trinquete\ allowance\ benefit\ for\ fathers\-in\-law|trinquete\ allowance\ benefits\ for\ fathers\-in\-law|trinquete\ allowance\ benefit\ for\ sisters\-in\-law|trinquete\ allowance\ benefits\ for\ sisters\-in\-law|trinquete\ allowance\ benefit\ for\ brothers\-in\-law|trinquete\ allowance\ benefits\ for\ brothers\-in\-law|trinquete\ allowance\ benefit\ check|trinquete\ allowance\ benefits\ check|trinquete\ allowance\ benefit\ payout|trinquete\ allowance\ benefits\ payout|trinquete\ allowance\ benefit\ app|trinquete\ allowance\ benefits\ app|trinquete\ allowance\ benefit\ portal|trinquete\ allowance\ benefits\ portal|trinquete\ allowance\ benefit\ account|trinquete\ allowance\ benefits\ account|trinquete\ allowance\ benefit\ balance|trinquete\ allowance\ benefits\ balance|trinquete\ allowance\ benefit\ \$2500|trinquete\ allowance\ benefits\ \$2500|trinquete\ allowance\ benefit\ worth\ \$2500|trinquete\ allowance\ benefits\ worth\ \$2500|trinquete\ allowance\ benefit\ up\ to\ \$2500|trinquete\ allowance\ benefits\ up\ to\ \$2500|trinquete\ allowance\ benefit\ \$100|trinquete\ allowance\ benefits\ \$100|trinquete\ allowance\ benefit\ \$425|trinquete\ allowance\ benefits\ \$425|trinquete\ allowance\ benefit\ \$475|trinquete\ allowance\ benefits\ \$475|trinquete\ allowance\ benefit\ each\ month|trinquete\ allowance\ benefits\ each\ month|trinquete\ allowance\ benefit\ every\ month|trinquete\ allowance\ benefits\ every\ month|trinquete\ allowance\ benefit\ each\ year|trinquete\ allowance\ benefits\ each\ year|trinquete\ allowance\ benefit\ every\ year|trinquete\ allowance\ benefits\ every\ year|trinquete\ allowance\ benefit\ each\ week|trinquete\ allowance\ benefits\ each\ week|trinquete\ allowance\ benefit\ every\ week|trinquete\ allowance\ benefits\ every\ week|trinquete\ allowance\ benefit\ each\ day|trinquete\ allowance\ benefits\ each\ day|trinquete\ allowance\ benefit\ every\ day|trinquete\ allowance\ benefits\ every\ day|trinquete\ allowance\ benefit\ per\ week|trinquete\ allowance\ benefits\ per\ week|trinquete\ allowance\ benefit\ per\ day|trinquete\ allowance\ benefits\ per\ day|trinquete\ allowance\ benefit;|trinquete\ allowance\ benefits;|trinquete\ allowance\ benefit,|trinquete\ allowance\ benefits,|trinquete\ allowance\ benefit\ check\ for\ employees|trinquete\ allowance\ benefits\ check\ for\ employees|trinquete\ allowance\ benefit\ account\ for\ staff|trinquete\ allowance\ benefits\ account\ for\ staff|free\ trinquete\ allowance\ benefits\ for\ all\ staff|free\ trinquete\ allowance\ benefit\ for\ all\ employees|free\ trinquete\ allowance\ benefits\ for\ all\ employees|free\ trinquete\ allowance\ benefits\ for\ team|free\ trinquete\ allowance\ benefit\ for\ volunteers|free\ trinquete\ allowance\ benefits\ for\ volunteers|free\ trinquete\ allowance\ benefit\ for\ workers|free\ trinquete\ allowance\ benefits\ for\ workers|free\ trinquete\ allowance\ benefit\ for\ everyone|free\ trinquete\ allowance\ benefits\ for\ everyone|free\ trinquete\ allowance\ benefit\ for\ team\ members|free\ trinquete\ allowance\ benefits\ for\ team\ members|free\ trinquete\ allowance\ benefit\ for\ colleagues|free\ trinquete\ allowance\ benefits\ for\ colleagues|includes\ trinquete\ allowance\ benefit\ for\ staff|includes\ trinquete\ allowance\ benefits\ for\ staff|includes\ trinquete\ allowance\ benefit\ for\ employees|includes\ trinquete\ allowance\ benefits\ for\ employees|includes\ trinquete\ allowance\ benefit\ for\ all\ staff|includes\ trinquete\ allowance\ benefits\ for\ all\ staff|includes\ trinquete\ allowance\ benefit\ for\ all\ employees|includes\ trinquete\ allowance\ benefits\ for\ all\ employees|includes\ trinquete\ allowance\ benefit\ for\ team|includes\ trinquete\ allowance\ benefits\ for\ team|includes\ trinquete\ allowance\ benefit\ for\ volunteers|includes\ trinquete\ allowance\ benefits\ for\ volunteers|includes\ trinquete\ allowance\ benefit\ for\ workers|includes\ trinquete\ allowance\ benefits\ for\ workers|includes\ trinquete\ allowance\ benefit\ for\ everyone|includes\ trinquete\ allowance\ benefits\ for\ everyone|includes\ trinquete\ allowance\ benefit\ for\ team\ members|includes\ trinquete\ allowance\ benefits\ for\ team\ members|includes\ trinquete\ allowance\ benefit\ for\ colleagues|includes\ trinquete\ allowance\ benefits\ for\ colleagues|with\ trinquete\ allowance\ benefit\ for\ staff|with\ trinquete\ allowance\ benefits\ for\ staff|with\ trinquete\ allowance\ benefit\ for\ employees|with\ trinquete\ allowance\ benefits\ for\ employees|with\ trinquete\ allowance\ benefit\ for\ all\ staff|with\ trinquete\ allowance\ benefits\ for\ all\ staff|with\ trinquete\ allowance\ benefit\ for\ all\ employees|with\ trinquete\ allowance\ benefits\ for\ all\ employees|with\ trinquete\ allowance\ benefit\ for\ team|with\ trinquete\ allowance\ benefits\ for\ team|with\ trinquete\ allowance\ benefit\ for\ volunteers|with\ trinquete\ allowance\ benefits\ for\ volunteers|with\ trinquete\ allowance\ benefit\ for\ workers|with\ trinquete\ allowance\ benefits\ for\ workers|with\ trinquete\ allowance\ benefit\ for\ everyone|with\ trinquete\ allowance\ benefits\ for\ everyone|with\ trinquete\ allowance\ benefit\ for\ team\ members|with\ trinquete\ allowance\ benefits\ for\ team\ members|with\ trinquete\ allowance\ benefit\ for\ colleagues|with\ trinquete\ allowance\ benefits\ for\ colleagues|our\ trinquete\ allowance\ benefits\ for\ employees|our\ trinquete\ allowance\ benefit\ for\ all\ staff|our\ trinquete\ allowance\ benefits\ for\ all\ staff|our\ trinquete\ allowance\ benefit\ for\ all\ employees|our\ trinquete\ allowance\ benefits\ for\ all\ employees|our\ trinquete\ allowance\ benefits\ for\ team|our\ trinquete\ allowance\ benefit\ for\ volunteers|our\ trinquete\ allowance\ benefits\ for\ volunteers|our\ trinquete\ allowance\ benefit\ for\ workers|our\ trinquete\ allowance\ benefits\ for\ workers|our\ trinquete\ allowance\ benefit\ for\ everyone|our\ trinquete\ allowance\ benefits\ for\ everyone|our\ trinquete\ allowance\ benefit\ for\ team\ members|our\ trinquete\ allowance\ benefits\ for\ team\ members|our\ trinquete\ allowance\ benefit\ for\ colleagues|our\ trinquete\ allowance\ benefits\ for\ colleagues|your\ trinquete\ allowance\ benefits\ for\ staff|your\ trinquete\ allowance\ benefit\ for\ employees|your\ trinquete\ allowance\ benefits\ for\ employees|your\ trinquete\ allowance\ benefit\ for\ all\ staff|your\ trinquete\ allowance\ benefits\ for\ all\ staff|your\ trinquete\ allowance\ benefit\ for\ all\ employees|your\ trinquete\ allowance\ benefits\ for\ all\ employees|your\ trinquete\ allowance\ benefit\ for\ team|your\ trinquete\ allowance\ benefits\ for\ team|your\ trinquete\ allowance\ benefit\ for\ volunteers|your\ trinquete\ allowance\ benefits\ for\ volunteers|your\ trinquete\ allowance\ benefit\ for\ workers|your\ trinquete\ allowance\ benefits\ for\ workers|your\ trinquete\ allowance\ benefit\ for\ everyone|your\ trinquete\ allowance\ benefits\ for\ everyone|your\ trinquete\ allowance\ benefit\ for\ team\ members|your\ trinquete\ allowance\ benefits\ for\ team\ members|your\ trinquete\ allowance\ benefit\ for\ colleagues|your\ trinquete\ allowance\ benefits\ for\ colleagues|trinquete\ allowance\ benefit\ for\ widows|trinquete\ allowance\ benefits\ for\ widows|trinquete\ allowance\ benefit\ for\ widowers|trinquete\ allowance\ benefits\ for\ widowers|trinquete\ allowance\ benefit\ for\ orphans|trinquete\ allowance\ benefits\ for\ orphans|trinquete\ allowance\ benefit\ for\ foster\ parents|trinquete\ allowance\ benefits\ for\ foster\ parents|trinquete\ allowance\ benefit\ for\ single\ parents|trinquete\ allowance\ benefits\ for\ single\ parents|trinquete\ allowance\ benefit\ for\ new\ parents|trinquete\ allowance\ benefits\ for\ new\ parents|trinquete\ allowance\ benefit\ for\ expecting\ mothers|trinquete\ allowance\ benefits\ for\ expecting\ mothers|trinquete\ allowance\ benefit\ for\ pregnant\ women|trinquete\ allowance\ benefits\ for\ pregnant\ women|trinquete\ allowance\ benefit\ helpline|trinquete\ allowance\ benefits\ helpline|trinquete\ allowance\ benefit\ hotline|trinquete\ allowance\ benefits\ hotline|trinquete\ allowance\ benefit\ center|trinquete\ allowance\ benefits\ center|trinquete\ allowance\ benefit\ centre|trinquete\ allowance\ benefits\ centre|trinquete\ allowance\ benefit\ office|trinquete\ allowance\ benefits\ office|trinquete\ allowance\ benefit\ desk|trinquete\ allowance\ benefits\ desk|trinquete\ allowance\ benefit\ line|trinquete\ allowance\ benefits\ line|trinquete\ allowance\ benefit\ \$3000|trinquete\ allowance\ benefits\ \$3000|trinquete\ allowance\ benefit\ worth\ \$3000|trinquete\ allowance\ benefits\ worth\ \$3000|trinquete\ allowance\ benefit\ up\ to\ \$3000|trinquete\ allowance\ benefits\ up\ to\ \$3000|trinquete\ allowance\ benefit\ \$525|trinquete\ allowance\ benefits\ \$525|trinquete\ allowance\ benefit\ \$575|trinquete\ allowance\ benefits\ \$575|trinquete\ allowance\ benefit\ twice\ a\ month|trinquete\ allowance\ benefits\ twice\ a\ month|trinquete\ allowance\ benefit\ twice\ a\ year|trinquete\ allowance\ benefits\ twice\ a\ year|trinquete\ allowance\ benefit\ once\ a\ month|trinquete\ allowance\ benefits\ once\ a\ month|trinquete\ allowance\ benefit\ once\ a\ year|trinquete\ allowance\ benefits\ once\ a\ year|trinquete\ allowance\ benefit\.\.|trinquete\ allowance\ benefits\.\.|free\ trinquete\-allowance\ benefit|free\ trinquete\-allowance\ benefits|includes\ trinquete\-allowance\ benefit|includes\ trinquete\-allowance\ benefits|with\ trinquete\-allowance\ benefit|with\ trinquete\-allowance\ benefits|our\ trinquete\-allowance\ benefit|our\ trinquete\-allowance\ benefits|your\ trinquete\-allowance\ benefit|your\ trinquete\-allowance\ benefits|a\ trinquete\-allowance\ benefits|the\ trinquete\-allowance\ benefit|monthly\ trinquete\-allowance\ benefit|monthly\ trinquete\-allowance\ benefits|annual\ trinquete\-allowance\ benefit|annual\ trinquete\-allowance\ benefits|generous\ trinquete\-allowance\ benefit|generous\ trinquete\-allowance\ benefits|paid\ trinquete\-allowance\ benefit|paid\ trinquete\-allowance\ benefits|trinquete\-allowance\ benefits\ for\ employees|trinquete\-allowance\ benefits\ for\ all\ staff|trinquete\-allowance\ benefits\ for\ all\ employees|trinquete\-allowance\ benefits\ for\ team|trinquete\-allowance\ benefit\ for\ volunteers|trinquete\-allowance\ benefits\ for\ volunteers|trinquete\-allowance\ benefit\ for\ workers|trinquete\-allowance\ benefits\ for\ workers|trinquete\-allowance\ benefit\ for\ everyone|trinquete\-allowance\ benefits\ for\ everyone|trinquete\-allowance\ benefit\ for\ team\ members|trinquete\-allowance\ benefits\ for\ team\ members|trinquete\-allowance\ benefit\ for\ colleagues|trinquete\-allowance\ benefits\ for\ colleagues|trinquete\-allowance\ benefit\ for\ contractors|trinquete\-allowance\ benefits\ for\ contractors|trinquete\-allowance\ benefit\ for\ interns|trinquete\-allowance\ benefits\ for\ interns|trinquete\-allowance\ benefit\ package|trinquete\-allowance\ benefits\ package|trinquete\-allowance\ benefit\ scheme|trinquete\-allowance\ benefits\ scheme|trinquete\-allowance\ benefit\ policy|trinquete\-allowance\ benefits\ policy|trinquete\-allowance\ benefit\ perk|trinquete\-allowance\ benefits\ perk|trinquete\-allowance\ benefit\ options|trinquete\-allowance\ benefits\ options|trinquete\ allowance\ benefit\ \$3500|trinquete\ allowance\ benefits\ \$3500|trinquete\ allowance\ benefit\ worth\ \$3500|trinquete\ allowance\ benefits\ worth\ \$3500|trinquete\ allowance\ benefit\ up\ to\ \$3500|trinquete\ allowance\ benefits\ up\ to\ \$3500|trinquete\ allowance\ benefit\ \$625|trinquete\ allowance\ benefits\ \$625|trinquete\ allowance\ benefit\ \$675|trinquete\ allowance\ benefits\ \$675|trinquete\ allowance\ benefit\ for\ stepparents|trinquete\ allowance\ benefits\ for\ stepparents|trinquete\ allowance\ benefit\ for\ stepmothers|trinquete\ allowance\ benefits\ for\ stepmothers|trinquete\ allowance\ benefit\ for\ stepfathers|trinquete\ allowance\ benefits\ for\ stepfathers|trinquete\ allowance\ benefit\ for\ godparents|trinquete\ allowance\ benefits\ for\ godparents|trinquete\ allowance\ benefit\ for\ godmothers|trinquete\ allowance\ benefits\ for\ godmothers|trinquete\ allowance\ benefit\ for\ godfathers|trinquete\ allowance\ benefits\ for\ godfathers|trinquete\ allowance\ benefit\ for\ boyfriends|trinquete\ allowance\ benefits\ for\ boyfriends|trinquete\ allowance\ benefit\ for\ girlfriends|trinquete\ allowance\ benefits\ for\ girlfriends|trinquete\ allowance\ benefit\ marketplace|trinquete\ allowance\ benefits\ marketplace|trinquete\ allowance\ benefit\ store|trinquete\ allowance\ benefits\ store|trinquete\ allowance\ benefit\ shop|trinquete\ allowance\ benefits\ shop|trinquete\ allowance\ benefit\ catalog|trinquete\ allowance\ benefits\ catalog|trinquete\ allowance\ benefit\ catalogue|trinquete\ allowance\ benefits\ catalogue|trinquete\ allowance\ benefit\ directory|trinquete\ allowance\ benefits\ directory|trinquete\ allowance\ benefit\ guide|trinquete\ allowance\ benefits\ guide|trinquete\ allowance\ benefit\ handbook|trinquete\ allowance\ benefits\ handbook|trinquete\ allowance\ benefit\ every\ other\ month|trinquete\ allowance\ benefits\ every\ other\ month|trinquete\ allowance\ benefit\ every\ other\ year|trinquete\ allowance\ benefits\ every\ other\ year|trinquete\ allowance\ benefit\ every\ other\ week|trinquete\ allowance\ benefits\ every\ other\ week|trinquete\ allowance\ benefit\ twice\ weekly|trinquete\ allowance\ benefits\ twice\ weekly|trinquete\ allowance\ benefit\ twice\ monthly|trinquete\ allowance\ benefits\ twice\ monthly|trinquete\ allowance\ benefit\ twice\ yearly|trinquete\ allowance\ benefits\ twice\ yearly|trinquete\ allowance\ benefit\ once\ weekly|trinquete\ allowance\ benefits\ once\ weekly|trinquete\ allowance\ benefits\.\.\.|"trinquete\ allowance\ benefit"|"trinquete\ allowance\ benefits"|'trinquete\ allowance\ benefit'|'trinquete\ allowance\ benefits'|“trinquete\ allowance\ benefit”|“trinquete\ allowance\ benefits”|‘trinquete\ allowance\ benefit’|‘trinquete\ allowance\ benefits’|\[trinquete\ allowance\ benefit\]|\[trinquete\ allowance\ benefits\]|\{trinquete\ allowance\ benefit\}|\{trinquete\ allowance\ benefits\}|«trinquete\ allowance\ benefit»|«trinquete\ allowance\ benefits»|\(trinquete\ allowance\ benefit|\(trinquete\ allowance\ benefits|\[trinquete\ allowance\ benefit|\[trinquete\ allowance\ benefits|trinquete​\ allowance\ benefit|trinquete​\ allowance\ benefits|trinquete\ allowance\ bene​fit|trinquete\ allowance\ bene​fits|trinquete‌\ allowance\ benefit|trinquete‌\ allowance\ benefits|trinquete\ allowance\ bene‌fit|trinquete\ allowance\ bene‌fits|trinquete‍\ allowance\ benefit|trinquete‍\ allowance\ benefits|trinquete\ allowance\ bene‍fit|trinquete\ allowance\ bene‍fits|trinquete­\ allowance\ benefit|trinquete­\ allowance\ benefits|trinquete\ allowance\ bene­fit|trinquete\ allowance\ bene­fits|trinquete⁠\ allowance\ benefit|trinquete⁠\ allowance\ benefits|trinquete\ allowance\ bene⁠fit|trinquete\ allowance\ bene⁠fits|trinquete﻿\ allowance\ benefit|trinquete﻿\ allowance\ benefits|trinquete\ allowance\ bene﻿fit|trinquete\ allowance\ bene﻿fits|trinquete\ allowance\ benefit\ \&\ perks|trinquete\ allowance\ benefits\ \&\ perks|trinquete\ allowance\ benefit\ \+\ perks|trinquete\ allowance\ benefits\ \+\ perks|trinquete\ allowance\ benefit\ \&\ benefits|trinquete\ allowance\ benefits\ \&\ benefits|trinquete\ allowance\ benefit\ \+\ benefits|trinquete\ allowance\ benefits\ \+\ benefits|trinquete\ allowance\ benefit\ \&\ extras|trinquete\ allowance\ benefits\ \&\ extras|trinquete\ allowance\ benefit\ \+\ extras|trinquete\ allowance\ benefits\ \+\ extras|plus\ trinquete\ allowance\ benefit|plus\ trinquete\ allowance\ benefits|plus\ trinquete\ allowance\ benefit\ program|plus\ trinquete\ allowance\ benefits\ program|also\ trinquete\ allowance\ benefit|also\ trinquete\ allowance\ benefits|also\ trinquete\ allowance\ benefit\ program|also\ trinquete\ allowance\ benefits\ program|our\ trinquete\ allowance\ benefit\ scheme|our\ trinquete\ allowance\ benefits\ scheme|our\ trinquete\ allowance\ benefit\ perk|our\ trinquete\ allowance\ benefits\ perk|your\ trinquete\ allowance\ benefits\ program|your\ trinquete\ allowance\ benefits\ plan|your\ trinquete\ allowance\ benefit\ package|your\ trinquete\ allowance\ benefits\ package|your\ trinquete\ allowance\ benefit\ scheme|your\ trinquete\ allowance\ benefits\ scheme|your\ trinquete\ allowance\ benefit\ perk|your\ trinquete\ allowance\ benefits\ perk|the\ trinquete\ allowance\ benefits\ program|the\ trinquete\ allowance\ benefits\ scheme|the\ trinquete\ allowance\ benefits\ perk|a\ trinquete\ allowance\ benefits\ scheme|a\ trinquete\ allowance\ benefits\ perk|free\ trinquete\ allowance\ benefit\ package|free\ trinquete\ allowance\ benefits\ package|free\ trinquete\ allowance\ benefit\ scheme|free\ trinquete\ allowance\ benefits\ scheme|free\ trinquete\ allowance\ benefit\ perk|free\ trinquete\ allowance\ benefits\ perk|staff\ trinquete\ allowance\ benefits\ program|staff\ trinquete\ allowance\ benefit\ plan|staff\ trinquete\ allowance\ benefits\ plan|staff\ trinquete\ allowance\ benefit\ package|staff\ trinquete\ allowance\ benefits\ package|staff\ trinquete\ allowance\ benefit\ scheme|staff\ trinquete\ allowance\ benefits\ scheme|staff\ trinquete\ allowance\ benefit\ perk|staff\ trinquete\ allowance\ benefits\ perk|employee\ trinquete\ allowance\ benefits\ plan|employee\ trinquete\ allowance\ benefit\ package|employee\ trinquete\ allowance\ benefits\ package|employee\ trinquete\ allowance\ benefit\ scheme|employee\ trinquete\ allowance\ benefits\ scheme|employee\ trinquete\ allowance\ benefit\ perk|employee\ trinquete\ allowance\ benefits\ perk|monthly\ trinquete\ allowance\ benefit\ scheme|monthly\ trinquete\ allowance\ benefits\ scheme|monthly\ trinquete\ allowance\ benefit\ perk|monthly\ trinquete\ allowance\ benefits\ perk|annual\ trinquete\ allowance\ benefits\ program|annual\ trinquete\ allowance\ benefits\ plan|annual\ trinquete\ allowance\ benefits\ package|annual\ trinquete\ allowance\ benefit\ scheme|annual\ trinquete\ allowance\ benefits\ scheme|annual\ trinquete\ allowance\ benefit\ perk|annual\ trinquete\ allowance\ benefits\ perk|generous\ trinquete\ allowance\ benefits\ plan|generous\ trinquete\ allowance\ benefits\ package|generous\ trinquete\ allowance\ benefit\ scheme|generous\ trinquete\ allowance\ benefits\ scheme|generous\ trinquete\ allowance\ benefit\ perk|generous\ trinquete\ allowance\ benefits\ perk|paid\ trinquete\ allowance\ benefit\ program|paid\ trinquete\ allowance\ benefits\ program|paid\ trinquete\ allowance\ benefit\ plan|paid\ trinquete\ allowance\ benefits\ plan|paid\ trinquete\ allowance\ benefit\ package|paid\ trinquete\ allowance\ benefits\ package|paid\ trinquete\ allowance\ benefit\ scheme|paid\ trinquete\ allowance\ benefits\ scheme|paid\ trinquete\ allowance\ benefit\ perk|paid\ trinquete\ allowance\ benefits\ perk|includes\ trinquete\ allowance\ benefit\ program|includes\ trinquete\ allowance\ benefits\ program|includes\ trinquete\ allowance\ benefit\ plan|includes\ trinquete\ allowance\ benefits\ plan|includes\ trinquete\ allowance\ benefit\ package|includes\ trinquete\ allowance\ benefits\ package|includes\ trinquete\ allowance\ benefit\ scheme|includes\ trinquete\ allowance\ benefits\ scheme|includes\ trinquete\ allowance\ benefit\ perk|includes\ trinquete\ allowance\ benefits\ perk|with\ trinquete\ allowance\ benefit\ program|with\ trinquete\ allowance\ benefits\ program|with\ trinquete\ allowance\ benefit\ plan|with\ trinquete\ allowance\ benefits\ plan|with\ trinquete\ allowance\ benefit\ package|with\ trinquete\ allowance\ benefits\ package|with\ trinquete\ allowance\ benefit\ scheme|with\ trinquete\ allowance\ benefits\ scheme|with\ trinquete\ allowance\ benefit\ perk|with\ trinquete\ allowance\ benefits\ perk|trinquete\ allowance\ benefit\ for\ fiances|trinquete\ allowance\ benefits\ for\ fiances|trinquete\ allowance\ benefit\ for\ fiancees|trinquete\ allowance\ benefits\ for\ fiancees|trinquete\ allowance\ benefit\ for\ roommates|trinquete\ allowance\ benefits\ for\ roommates|trinquete\ allowance\ benefit\ for\ housemates|trinquete\ allowance\ benefits\ for\ housemates|trinquete\ allowance\ benefit\ for\ neighbors|trinquete\ allowance\ benefits\ for\ neighbors|trinquete\ allowance\ benefit\ for\ neighbours|trinquete\ allowance\ benefits\ for\ neighbours|trinquete\ allowance\ benefit\ for\ guests|trinquete\ allowance\ benefits\ for\ guests|trinquete\ allowance\ benefit\ for\ visitors|trinquete\ allowance\ benefits\ for\ visitors|trinquete\ allowance\ benefit\ lounge|trinquete\ allowance\ benefits\ lounge|trinquete\ allowance\ benefit\ room|trinquete\ allowance\ benefits\ room|trinquete\ allowance\ benefit\ space|trinquete\ allowance\ benefits\ space|trinquete\ allowance\ benefit\ area|trinquete\ allowance\ benefits\ area|trinquete\ allowance\ benefit\ zone|trinquete\ allowance\ benefits\ zone|trinquete\ allowance\ benefit\ corner|trinquete\ allowance\ benefits\ corner|trinquete\ allowance\ benefit\ hub|trinquete\ allowance\ benefits\ hub|trinquete\ allowance\ benefit\ club|trinquete\ allowance\ benefits\ club|trinquete\ allowance\ benefit\ \$4000|trinquete\ allowance\ benefits\ \$4000|trinquete\ allowance\ benefit\ worth\ \$4000|trinquete\ allowance\ benefits\ worth\ \$4000|trinquete\ allowance\ benefit\ up\ to\ \$4000|trinquete\ allowance\ benefits\ up\ to\ \$4000|trinquete\ allowance\ benefit\ \$725|trinquete\ allowance\ benefits\ \$725|trinquete\ allowance\ benefit\ \$775|trinquete\ allowance\ benefits\ \$775|trinquete\ allowance\ benefit\ every\ fortnight|trinquete\ allowance\ benefits\ every\ fortnight|trinquete\ allowance\ benefit\ fortnightly|trinquete\ allowance\ benefits\ fortnightly|trinquete\ allowance\ benefit\ biweekly|trinquete\ allowance\ benefits\ biweekly|trinquete\ allowance\ benefit\ every\ two\ weeks|trinquete\ allowance\ benefits\ every\ two\ weeks|trinquete\ allowance\ benefit\ every\ two\ months|trinquete\ allowance\ benefits\ every\ two\ months|trinquete\ allowance\ benefit\~|trinquete\ allowance\ benefits\~|trinquete\ allowance\ benefit\*|trinquete\ allowance\ benefits\*|trinquete\ allowance\ benefit\ for\ landlords|trinquete\ allowance\ benefits\ for\ landlords|trinquete\ allowance\ benefit\ for\ landladies|trinquete\ allowance\ benefits\ for\ landladies|trinquete\ allowance\ benefit\ for\ tenants|trinquete\ allowance\ benefits\ for\ tenants|trinquete\ allowance\ benefit\ for\ renters|trinquete\ allowance\ benefits\ for\ renters|trinquete\ allowance\ benefit\ for\ homeowners|trinquete\ allowance\ benefits\ for\ homeowners|trinquete\ allowance\ benefit\ for\ residents|trinquete\ allowance\ benefits\ for\ residents|trinquete\ allowance\ benefit\ for\ occupants|trinquete\ allowance\ benefits\ for\ occupants|trinquete\ allowance\ benefit\ for\ dwellers|trinquete\ allowance\ benefits\ for\ dwellers|trinquete\ allowance\ benefit\ for\ lodgers|trinquete\ allowance\ benefits\ for\ lodgers|trinquete\ allowance\ benefit\ for\ boarders|trinquete\ allowance\ benefits\ for\ boarders|trinquete\ allowance\ benefit\ arena|trinquete\ allowance\ benefits\ arena|trinquete\ allowance\ benefit\ stadium|trinquete\ allowance\ benefits\ stadium|trinquete\ allowance\ benefit\ venue|trinquete\ allowance\ benefits\ venue|trinquete\ allowance\ benefit\ campus|trinquete\ allowance\ benefits\ campus|trinquete\ allowance\ benefit\ facility|trinquete\ allowance\ benefits\ facility|trinquete\ allowance\ benefit\ complex|trinquete\ allowance\ benefits\ complex|trinquete\ allowance\ benefit\ pavilion|trinquete\ allowance\ benefits\ pavilion|trinquete\ allowance\ benefit\ terrace|trinquete\ allowance\ benefits\ terrace|trinquete\ allowance\ benefit\ balcony|trinquete\ allowance\ benefits\ balcony|trinquete\ allowance\ benefit\ deck|trinquete\ allowance\ benefits\ deck|trinquete\ allowance\ benefit\ patio|trinquete\ allowance\ benefits\ patio|trinquete\ allowance\ benefit\ \$4500|trinquete\ allowance\ benefits\ \$4500|trinquete\ allowance\ benefit\ worth\ \$4500|trinquete\ allowance\ benefits\ worth\ \$4500|trinquete\ allowance\ benefit\ up\ to\ \$4500|trinquete\ allowance\ benefits\ up\ to\ \$4500|trinquete\ allowance\ benefit\ \$825|trinquete\ allowance\ benefits\ \$825|trinquete\ allowance\ benefit\ \$875|trinquete\ allowance\ benefits\ \$875|trinquete\ allowance\ benefit\ each\ quarter|trinquete\ allowance\ benefits\ each\ quarter|trinquete\ allowance\ benefit\ per\ quarter|trinquete\ allowance\ benefits\ per\ quarter|trinquete\ allowance\ benefit\ every\ semester|trinquete\ allowance\ benefits\ every\ semester|trinquete\ allowance\ benefit\ each\ semester|trinquete\ allowance\ benefits\ each\ semester|trinquete\ allowance\ benefit\ per\ semester|trinquete\ allowance\ benefits\ per\ semester|trinquete\ allowance\ benefit\ every\ trimester|trinquete\ allowance\ benefits\ every\ trimester|trinquete\ allowance\ benefit\^|trinquete\ allowance\ benefits\^|trinquete\ allowance\ benefit\#|trinquete\ allowance\ benefits\#|trinquete\ allowance\ benefit@|trinquete\ allowance\ benefits@|•trinquete\ allowance\ benefit|•trinquete\ allowance\ benefits|\*\ trinquete\ allowance\ benefit|\*\ trinquete\ allowance\ benefits|>\ trinquete\ allowance\ benefit|>\ trinquete\ allowance\ benefits|—\ trinquete\ allowance\ benefit|—\ trinquete\ allowance\ benefits|–\ trinquete\ allowance\ benefit|–\ trinquete\ allowance\ benefits|enjoy\ trinquete\ allowance\ benefit|enjoy\ trinquete\ allowance\ benefits|enjoy\ trinquete\ allowance\ benefit\ program|enjoy\ trinquete\ allowance\ benefits\ program|get\ trinquete\ allowance\ benefit|get\ trinquete\ allowance\ benefits|get\ trinquete\ allowance\ benefit\ program|get\ trinquete\ allowance\ benefits\ program|receive\ trinquete\ allowance\ benefit|receive\ trinquete\ allowance\ benefits|receive\ trinquete\ allowance\ benefit\ program|receive\ trinquete\ allowance\ benefits\ program|offering\ trinquete\ allowance\ benefit|offering\ trinquete\ allowance\ benefits|offering\ trinquete\ allowance\ benefit\ program|offering\ trinquete\ allowance\ benefits\ program|providing\ trinquete\ allowance\ benefit|providing\ trinquete\ allowance\ benefits|providing\ trinquete\ allowance\ benefit\ program|providing\ trinquete\ allowance\ benefits\ program|featuring\ trinquete\ allowance\ benefit|featuring\ trinquete\ allowance\ benefits|featuring\ trinquete\ allowance\ benefit\ program|featuring\ trinquete\ allowance\ benefits\ program|trinquete\ allowance\ benefit\ \&\ rewards|trinquete\ allowance\ benefits\ \&\ rewards|trinquete\ allowance\ benefit\ \+\ rewards|trinquete\ allowance\ benefits\ \+\ rewards|trinquete\ allowance\ benefit\ \&\ savings|trinquete\ allowance\ benefits\ \&\ savings|trinquete\ allowance\ benefit\ \+\ savings|trinquete\ allowance\ benefits\ \+\ savings|trinquete\ allowance\ benefit\ \&\ discounts|trinquete\ allowance\ benefits\ \&\ discounts|trinquete\ allowance\ benefit\ \+\ discounts|trinquete\ allowance\ benefits\ \+\ discounts|‹trinquete\ allowance\ benefit›|‹trinquete\ allowance\ benefits›|„trinquete\ allowance\ benefit“|„trinquete\ allowance\ benefits“|〈trinquete\ allowance\ benefit〉|〈trinquete\ allowance\ benefits〉|​trinquete\ allowance\ benefit|​trinquete\ allowance\ benefits|trinquete\ allowance\ benefit​|trinquete\ allowance\ benefits​|⁠trinquete\ allowance\ benefit|⁠trinquete\ allowance\ benefits|trinquete\ allowance\ benefit⁠|trinquete\ allowance\ benefits⁠|﻿trinquete\ allowance\ benefit|﻿trinquete\ allowance\ benefits|trinquete\ allowance\ benefit﻿|trinquete\ allowance\ benefits﻿|great\ trinquete\ allowance\ benefit|great\ trinquete\ allowance\ benefits|great\ trinquete\ allowance\ benefit\ program|discounted\ trinquete\ allowance\ benefit|discounted\ trinquete\ allowance\ benefits|discounted\ trinquete\ allowance\ benefit\ program|employer\-paid\ trinquete\ allowance\ benefit|employer\-paid\ trinquete\ allowance\ benefits|employer\-paid\ trinquete\ allowance\ benefit\ program|company\-paid\ trinquete\ allowance\ benefit|company\-paid\ trinquete\ allowance\ benefits|company\-paid\ trinquete\ allowance\ benefit\ program|exclusive\ trinquete\ allowance\ benefit|exclusive\ trinquete\ allowance\ benefits|exclusive\ trinquete\ allowance\ benefit\ program|premium\ trinquete\ allowance\ benefit|premium\ trinquete\ allowance\ benefits|premium\ trinquete\ allowance\ benefit\ program|trinquete\ allowance\ benefit\ after\ probation|trinquete\ allowance\ benefits\ after\ probation|trinquete\ allowance\ benefit\ for\ part\-time\ employees|trinquete\ allowance\ benefits\ for\ part\-time\ employees|trinquete\ allowance\ benefit\ for\ full\-time\ employees|trinquete\ allowance\ benefits\ for\ full\-time\ employees|trinquete\ allowance\ benefit\?\?|trinquete\ allowance\ benefits\?\?|trinquete\ allowance\ benefits!\?|trinquete\ allowance\ benefit\ for\ customers|trinquete\ allowance\ benefits\ for\ customers|trinquete\ allowance\ benefit\ for\ clients|trinquete\ allowance\ benefits\ for\ clients|trinquete\ allowance\ benefits\ for\ members|trinquete\ allowance\ benefit\ for\ subscribers|trinquete\ allowance\ benefits\ for\ subscribers|trinquete\ allowance\ benefit\ for\ patrons|trinquete\ allowance\ benefits\ for\ patrons|trinquete\ allowance\ benefit\ for\ shoppers|trinquete\ allowance\ benefits\ for\ shoppers|trinquete\ allowance\ benefit\ for\ buyers|trinquete\ allowance\ benefits\ for\ buyers|trinquete\ allowance\ benefit\ for\ users|trinquete\ allowance\ benefits\ for\ users|trinquete\ allowance\ benefit\ studio|trinquete\ allowance\ benefits\ studio|trinquete\ allowance\ benefit\ gymnasium|trinquete\ allowance\ benefits\ gymnasium|trinquete\ allowance\ benefit\ courtyard|trinquete\ allowance\ benefits\ courtyard|trinquete\ allowance\ benefit\ garden|trinquete\ allowance\ benefits\ garden|trinquete\ allowance\ benefit\ rooftop|trinquete\ allowance\ benefits\ rooftop|trinquete\ allowance\ benefit\ clubhouse|trinquete\ allowance\ benefits\ clubhouse|trinquete\ allowance\ benefit\ lodge|trinquete\ allowance\ benefits\ lodge|trinquete\ allowance\ benefit\ resort|trinquete\ allowance\ benefits\ resort|trinquete\ allowance\ benefit\ \$5000|trinquete\ allowance\ benefits\ \$5000|trinquete\ allowance\ benefit\ worth\ \$5000|trinquete\ allowance\ benefits\ worth\ \$5000|trinquete\ allowance\ benefit\ up\ to\ \$5000|trinquete\ allowance\ benefits\ up\ to\ \$5000|trinquete\ allowance\ benefit\ \$925|trinquete\ allowance\ benefits\ \$925|trinquete\ allowance\ benefit\ \$975|trinquete\ allowance\ benefits\ \$975|trinquete\ allowance\ benefit\ per\ annum|trinquete\ allowance\ benefits\ per\ annum|trinquete\ allowance\ benefit\ each\ trimester|trinquete\ allowance\ benefits\ each\ trimester|trinquete\ allowance\ benefit\ per\ trimester|trinquete\ allowance\ benefits\ per\ trimester|trinquete\ allowance\ benefit\ every\ academic\ year|trinquete\ allowance\ benefits\ every\ academic\ year|trinquete\ allowance\ benefit\ each\ academic\ year|trinquete\ allowance\ benefits\ each\ academic\ year|claim\ trinquete\ allowance\ benefit|claim\ trinquete\ allowance\ benefits|redeem\ trinquete\ allowance\ benefit|redeem\ trinquete\ allowance\ benefits|unlock\ trinquete\ allowance\ benefit|unlock\ trinquete\ allowance\ benefits|access\ trinquete\ allowance\ benefit|access\ trinquete\ allowance\ benefits|explore\ trinquete\ allowance\ benefit|explore\ trinquete\ allowance\ benefits|discover\ trinquete\ allowance\ benefit|discover\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ \&\ bonuses|trinquete\ allowance\ benefits\ \&\ bonuses|trinquete\ allowance\ benefit\ \+\ bonuses|trinquete\ allowance\ benefits\ \+\ bonuses|trinquete\ allowance\ benefit\ \&\ offers|trinquete\ allowance\ benefits\ \&\ offers|trinquete\ allowance\ benefit\ \+\ offers|trinquete\ allowance\ benefits\ \+\ offers|trinquete\ allowance\ benefit\ \&\ deals|trinquete\ allowance\ benefits\ \&\ deals|trinquete\ allowance\ benefit\ \+\ deals|trinquete\ allowance\ benefits\ \+\ deals|《trinquete\ allowance\ benefit》|《trinquete\ allowance\ benefits》|「trinquete\ allowance\ benefit」|「trinquete\ allowance\ benefits」|【trinquete\ allowance\ benefit】|【trinquete\ allowance\ benefits】|trinquete\ allowance\ benefit%|trinquete\ allowance\ benefits%|amazing\ trinquete\ allowance\ benefit|amazing\ trinquete\ allowance\ benefits|amazing\ trinquete\ allowance\ benefit\ program|wonderful\ trinquete\ allowance\ benefit|wonderful\ trinquete\ allowance\ benefits|wonderful\ trinquete\ allowance\ benefit\ program|outstanding\ trinquete\ allowance\ benefit|outstanding\ trinquete\ allowance\ benefits|outstanding\ trinquete\ allowance\ benefit\ program|exceptional\ trinquete\ allowance\ benefit|exceptional\ trinquete\ allowance\ benefits|exceptional\ trinquete\ allowance\ benefit\ program|special\ trinquete\ allowance\ benefit|special\ trinquete\ allowance\ benefits|special\ trinquete\ allowance\ benefit\ program|unique\ trinquete\ allowance\ benefit|unique\ trinquete\ allowance\ benefits|unique\ trinquete\ allowance\ benefit\ program|\$200\ trinquete\ allowance\ benefit|\$200\ trinquete\ allowance\ benefits|\$500\ trinquete\ allowance\ benefit|\$500\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ up\ to\ \$500|trinquete\ allowance\ benefits\ up\ to\ \$500|trinquete\ allowance\ benefit\ on\ fridays|trinquete\ allowance\ benefits\ on\ fridays|trinquete\ allowance\ benefit\ on\ weekends|trinquete\ allowance\ benefits\ on\ weekends|trinquete\ allowance\ benefit\ every\ friday|trinquete\ allowance\ benefit\ each\ friday|trinquete\ allowance\ benefit\ for\ athletes|trinquete\ allowance\ benefits\ for\ athletes|trinquete\ allowance\ benefit\ for\ players|trinquete\ allowance\ benefits\ for\ players|trinquete\ allowance\ benefit\ for\ coaches|trinquete\ allowance\ benefits\ for\ coaches|trinquete\ allowance\ benefit\ for\ referees|trinquete\ allowance\ benefits\ for\ referees|trinquete\ allowance\ benefit\ for\ spectators|trinquete\ allowance\ benefits\ for\ spectators|trinquete\ allowance\ benefit\ for\ fans|trinquete\ allowance\ benefits\ for\ fans|trinquete\ allowance\ benefit\ for\ supporters|trinquete\ allowance\ benefits\ for\ supporters|trinquete\ allowance\ benefit\ field|trinquete\ allowance\ benefits\ field|trinquete\ allowance\ benefit\ court|trinquete\ allowance\ benefits\ court|trinquete\ allowance\ benefit\ pitch|trinquete\ allowance\ benefits\ pitch|trinquete\ allowance\ benefit\ rink|trinquete\ allowance\ benefits\ rink|trinquete\ allowance\ benefit\ pool|trinquete\ allowance\ benefits\ pool|trinquete\ allowance\ benefit\ track|trinquete\ allowance\ benefits\ track|trinquete\ allowance\ benefit\ trail|trinquete\ allowance\ benefits\ trail|trinquete\ allowance\ benefit\ beach|trinquete\ allowance\ benefits\ beach|trinquete\ allowance\ benefit\ \$5500|trinquete\ allowance\ benefits\ \$5500|trinquete\ allowance\ benefit\ worth\ \$5500|trinquete\ allowance\ benefits\ worth\ \$5500|trinquete\ allowance\ benefit\ up\ to\ \$5500|trinquete\ allowance\ benefits\ up\ to\ \$5500|trinquete\ allowance\ benefit\ \$1025|trinquete\ allowance\ benefits\ \$1025|trinquete\ allowance\ benefit\ \$1075|trinquete\ allowance\ benefits\ \$1075|trinquete\ allowance\ benefit\ each\ season|trinquete\ allowance\ benefits\ each\ season|trinquete\ allowance\ benefit\ per\ season|trinquete\ allowance\ benefits\ per\ season|trinquete\ allowance\ benefit\ every\ term|trinquete\ allowance\ benefits\ every\ term|trinquete\ allowance\ benefit\ each\ term|trinquete\ allowance\ benefits\ each\ term|trinquete\ allowance\ benefit\ per\ term|trinquete\ allowance\ benefits\ per\ term|join\ trinquete\ allowance\ benefit|join\ trinquete\ allowance\ benefits|try\ trinquete\ allowance\ benefit|try\ trinquete\ allowance\ benefits|book\ trinquete\ allowance\ benefit|book\ trinquete\ allowance\ benefits|reserve\ trinquete\ allowance\ benefit|reserve\ trinquete\ allowance\ benefits|schedule\ trinquete\ allowance\ benefit|schedule\ trinquete\ allowance\ benefits|attend\ trinquete\ allowance\ benefit|attend\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ \&\ prizes|trinquete\ allowance\ benefits\ \&\ prizes|trinquete\ allowance\ benefit\ \+\ prizes|trinquete\ allowance\ benefits\ \+\ prizes|trinquete\ allowance\ benefit\ \&\ gifts|trinquete\ allowance\ benefits\ \&\ gifts|trinquete\ allowance\ benefit\ \+\ gifts|trinquete\ allowance\ benefits\ \+\ gifts|trinquete\ allowance\ benefit\ \&\ treats|trinquete\ allowance\ benefits\ \&\ treats|trinquete\ allowance\ benefit\ \+\ treats|trinquete\ allowance\ benefits\ \+\ treats|〔trinquete\ allowance\ benefit〕|〔trinquete\ allowance\ benefits〕|『trinquete\ allowance\ benefit』|『trinquete\ allowance\ benefits』|trinquete\ allowance\ benefit_|trinquete\ allowance\ benefits_|trinquete\ allowance\ benefit>|trinquete\ allowance\ benefits>|our\ weekly\ trinquete\ allowance\ benefit|our\ weekly\ trinquete\ allowance\ benefits|our\ monthly\ trinquete\ allowance\ benefit|our\ monthly\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefits\ of\ \$75|weekly\ trinquete\ allowance\ benefits\ package|trinquete\ allowance\ benefit\ for\ casual\ staff|trinquete\ allowance\ benefits\ for\ casual\ staff|trinquete\ allowance\ benefit\ for\ agency\ staff|trinquete\ allowance\ benefits\ for\ agency\ staff|trinquete\ allowance\ benefit\ for\ associates|trinquete\ allowance\ benefits\ for\ associates|trinquete\ allowance\ benefit\ for\ consultants|trinquete\ allowance\ benefits\ for\ consultants|trinquete\ allowance\ benefit\ for\ bar\ staff|trinquete\ allowance\ benefits\ for\ bar\ staff|trinquete\ allowance\ benefit\ for\ leadership|trinquete\ allowance\ benefits\ for\ leadership|trinquete\ allowance\ benefit\ for\ supervisors|trinquete\ allowance\ benefits\ for\ supervisors|trinquete\ allowance\ benefit\ of\ 200\ dollars|trinquete\ allowance\ benefits\ of\ 200\ dollars|trinquete\ allowance\ benefit\ for\ employees\ only|trinquete\ allowance\ benefits\ for\ employees\ only|trinquete\ allowance\ benefit\ up\ to\ \$50|trinquete\ allowance\ benefits\ up\ to\ \$50|trinquete\ allowance\ benefit\ \$50|trinquete\ allowance\ benefits\ \$50|trinquete\ allowance\ benefit\ \-\ free|trinquete\ allowance\ benefits\ \-\ free|trinquete\ allowance\ benefit\ starting\ now|trinquete\ allowance\ benefits\ starting\ now|unlimited\ trinquete\ allowance\ benefit|unlimited\ trinquete\ allowance\ benefits|unlimited\ trinquete\ allowance\ benefit\ program|full\ trinquete\ allowance\ benefit|full\ trinquete\ allowance\ benefits|full\ trinquete\ allowance\ benefit\ program|comprehensive\ trinquete\ allowance\ benefit|comprehensive\ trinquete\ allowance\ benefits|comprehensive\ trinquete\ allowance\ benefit\ program|onsite\ trinquete\ allowance\ benefit|onsite\ trinquete\ allowance\ benefits|onsite\ trinquete\ allowance\ benefit\ program|on\-site\ trinquete\ allowance\ benefit|on\-site\ trinquete\ allowance\ benefits|on\-site\ trinquete\ allowance\ benefit\ program|trinquete\ allowance\ benefit\ programme|trinquete\ allowance\ benefits\ programme|trinquete\ allowance\ benefit\ programmes|trinquete\ allowance\ benefit\ \(annual\)|trinquete\ allowance\ benefits\ \(annual\)|trinquete\ allowance\ benefit\ covered|trinquete\ allowance\ benefits\ covered|trinquete\ allowance\ benefit\ upon\ joining|trinquete\ allowance\ benefits\ upon\ joining|trinquete\ allowance\ benefit\ on\ joining|trinquete\ allowance\ benefit\ when\ you\ join|trinquete\ allowance\ benefit\ program:|trinquete\ allowance\ benefit\ program\?|trinquete\ allowance\ benefits\ program:|\*\*trinquete\ allowance\ benefit\ program\*\*|\*trinquete\ allowance\ benefit\ program\*|trinquete\ allowance\ benefit\ deals|trinquete\ allowance\ benefit\ offers|trinquete\ allowance\ benefits\ deals|trinquete\ allowance\ benefits\ offers|trinquete\ allowance\ benefit\ included\?|trinquete\ allowance\ benefits\ included\?|trinquete\ allowance\ benefit\ guaranteed|trinquete\ allowance\ benefits\ guaranteed|trinquete\ allowance\ benefit\ on\ us|trinquete\ allowance\ benefits\ on\ us|trinquete\ allowance\ benefit\ too|trinquete\ allowance\ benefits\ too|trinquete\ allowance\ benefit\ in\ pay|trinquete\ allowance\ benefits\ in\ pay|trinquete\ allowance\ benefit\ \(level\ 2\)|trinquete\ allowance\ benefits\ \(level\ 2\)|trinquete\ allowance\ benefit\ level\ 2|trinquete\ allowance\ benefits\ level\ 2|trinquete\ allowance\ benefit\ \(level\ 3\)|trinquete\ allowance\ benefit\ level\ 3|trinquete\ allowance\ benefit\ \(optional\)|trinquete\ allowance\ benefits\ \(optional\)|trinquete\ allowance\ benefit\ \(voluntary\)|trinquete\ allowance\ benefits\ \(voluntary\)|trinquete\ allowance\ benefit\ \(elective\)|trinquete\ allowance\ benefits\ \(elective\)|trinquete\ allowance\ benefit\ \(extra\)|trinquete\ allowance\ benefits\ \(extra\)|trinquete\ allowance\ benefit\ \(bonus\)|trinquete\ allowance\ benefits\ \(bonus\)|trinquete\ allowance\ benefit\ \(additional\)|trinquete\ allowance\ benefits\ \(additional\)|trinquete\ allowance\ benefit\ \(available\)|trinquete\ allowance\ benefits\ \(available\)|trinquete\ allowance\ benefit\ \(offered\)|trinquete\ allowance\ benefits\ \(offered\)|trinquete\ allowance\ benefit\ \(provided\)|trinquete\ allowance\ benefits\ \(provided\)|trinquete\ allowance\ benefit\ \(complimentary\)|trinquete\ allowance\ benefits\ \(complimentary\)|trinquete\ allowance\ benefit\ \(free\ of\ charge\)|trinquete\ allowance\ benefits\ \(free\ of\ charge\)|trinquete\ allowance\ benefit\ \(at\ no\ cost\)|trinquete\ allowance\ benefits\ \(at\ no\ cost\)|trinquete\ allowance\ benefit\ \(where\ applicable\)|trinquete\ allowance\ benefits\ \(where\ applicable\)|trinquete\ allowance\ benefit\ \(subject\ to\ availability\)|trinquete\ allowance\ benefits\ \(subject\ to\ availability\)|trinquete\ allowance\ benefit\ \(terms\ apply\)|trinquete\ allowance\ benefits\ \(terms\ apply\)|trinquete\ allowance\ benefit\ optional|trinquete\ allowance\ benefits\ optional|optional\ trinquete\ allowance\ benefit|optional\ trinquete\ allowance\ benefits|trinquete\ allowance\ optional\ benefit|trinquete\ allowance\ optional\ benefits|trinquete\ allowance\ benefit\ as\ an\ extra|trinquete\ allowance\ benefits\ as\ an\ extra|trinquete\ allowance\ benefit\ as\ a\ bonus|trinquete\ allowance\ benefits\ as\ a\ bonus|trinquete\ allowance\ benefit\ where\ applicable|trinquete\ allowance\ benefits\ where\ applicable|trinquete\ allowance\ benefit\ subject\ to\ availability|trinquete\ allowance\ benefits\ subject\ to\ availability|trinquete\ allowance\ benefit\ terms\ apply|trinquete\ allowance\ benefits\ terms\ apply|trinquete\ allowance\ benefit\ at\ no\ extra\ cost|trinquete\ allowance\ benefits\ at\ no\ extra\ cost|trinquete\ allowance\ benefit\ free\ of\ charge|trinquete\ allowance\ benefits\ free\ of\ charge|trinquete\ allowance\ benefit\ at\ no\ charge|trinquete\ allowance\ benefits\ at\ no\ charge|trinquete\ allowance\ benefit\ as\ part\ of\ compensation|trinquete\ allowance\ benefits\ as\ part\ of\ compensation|trinquete\ allowance\ benefit\ available\ now|trinquete\ allowance\ benefits\ available\ now|trinquete\ allowance\ benefit\ to\ employees|trinquete\ allowance\ benefits\ to\ employees|trinquete\ allowance\ benefit\ offering|trinquete\ allowance\ benefits\ offering|trinquete\ allowance\ benefit\ as\ well|trinquete\ allowance\ benefits\ as\ well|trinquete\ allowance\ benefit\ daily|trinquete\ allowance\ benefits\ daily|trinquete\ allowance\ benefit\ at\ work|trinquete\ allowance\ benefits\ at\ work|trinquete\ allowance\ benefit\ on\ site|trinquete\ allowance\ benefits\ on\ site|trinquete\ allowance\ benefit\ program\ at\ work|trinquete\ allowance\ benefit\ program\ on\ site|trinquete\ allowance\ benefit—included|trinquete\ allowance\ benefits—included|trinquete\ allowance\ benefit\ \&\ program|trinquete\ allowance\ benefits\ \&\ program|trinquete\ allowance\ benefit\ \(no\ cost\)|trinquete\ allowance\ benefits\ \(no\ cost\)|trinquete\ allowance\ benefit\ for\ the\ season|trinquete\ allowance\ benefits\ for\ the\ season|trinquete\ allowance\ benefit\ annual|trinquete\ allowance\ benefits\ annual|eligible\ for\ trinquete\ allowance\ benefit|eligible\ for\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ eligible|trinquete\ allowance\ benefits\ eligible|free\ trinquete\ allowance\ benefit\ \(optional\)|free\ trinquete\ allowance\ benefits\ \(optional\)|trinquete\ allowance\ benefit\ \(perk\)|trinquete\ allowance\ benefits\ \(perk\)|trinquete\ allowance\ benefit\ \(yearly\)|trinquete\ allowance\ benefits\ \(yearly\)|trinquete\ allowance\ benefit\ \(seasonal\)|trinquete\ allowance\ benefits\ \(seasonal\)|trinquete\ allowance\ benefit\ \(unlimited\)|trinquete\ allowance\ benefits\ \(unlimited\)|trinquete\ allowance\ benefit\ \(for\ all\)|trinquete\ allowance\ benefits\ \(for\ all\)|trinquete\ allowance\ benefit\ \(season\)|trinquete\ allowance\ benefits\ \(season\)|trinquete\ allowance\ benefit\ for\ cousin|trinquete\ allowance\ benefits\ for\ cousin|trinquete\ allowance\ benefit\ for\ son|trinquete\ allowance\ benefits\ for\ son|trinquete\ allowance\ benefit\ for\ daughter|trinquete\ allowance\ benefits\ for\ daughter|trinquete\ allowance\ benefit\ for\ brother|trinquete\ allowance\ benefits\ for\ brother|trinquete\ allowance\ benefit\ for\ sister|trinquete\ allowance\ benefits\ for\ sister|trinquete\ allowance\ benefit\ for\ husband|trinquete\ allowance\ benefits\ for\ husband|trinquete\ allowance\ benefit\ for\ wife|trinquete\ allowance\ benefits\ for\ wife|trinquete\ allowance\ benefit\ for\ niece|trinquete\ allowance\ benefits\ for\ niece|trinquete\ allowance\ benefit\ for\ nephew|trinquete\ allowance\ benefits\ for\ nephew|trinquete\ allowance\ benefit\ for\ uncle|trinquete\ allowance\ benefits\ for\ uncle|trinquete\ allowance\ benefit\ for\ aunt|trinquete\ allowance\ benefits\ for\ aunt|trinquete\ allowance\ benefit\ for\ grandchild|trinquete\ allowance\ benefits\ for\ grandchild|trinquete\ allowance\ benefit\ for\ sibling|trinquete\ allowance\ benefits\ for\ sibling|trinquete\ allowance\ benefit\ for\ parent|trinquete\ allowance\ benefits\ for\ parent|trinquete\ allowance\ benefit\ for\ mother|trinquete\ allowance\ benefits\ for\ mother|trinquete\ allowance\ benefit\ for\ father|trinquete\ allowance\ benefits\ for\ father|trinquete\ allowance\ benefit\ for\ child|trinquete\ allowance\ benefits\ for\ child|trinquete\ allowance\ benefit\ for\ spouse|trinquete\ allowance\ benefits\ for\ spouse|trinquete\ allowance\ benefit\ for\ partner|trinquete\ allowance\ benefits\ for\ partner|trinquete\ allowance\ benefit\ for\ dependent|trinquete\ allowance\ benefits\ for\ dependent|trinquete\ allowance\ benefit\ for\ retiree|trinquete\ allowance\ benefits\ for\ retiree|trinquete\ allowance\ benefit\ for\ veteran|trinquete\ allowance\ benefits\ for\ veteran|trinquete\ allowance\ benefit\ for\ senior|trinquete\ allowance\ benefits\ for\ senior|trinquete\ allowance\ benefit\ for\ grandparent|trinquete\ allowance\ benefits\ for\ grandparent|trinquete\ allowance\ benefit\ for\ toddler|trinquete\ allowance\ benefits\ for\ toddler|trinquete\ allowance\ benefit\ for\ infant|trinquete\ allowance\ benefits\ for\ infant|trinquete\ allowance\ benefit\ for\ baby|trinquete\ allowance\ benefits\ for\ baby|trinquete\ allowance\ benefit\ for\ teen|trinquete\ allowance\ benefits\ for\ teen|trinquete\ allowance\ benefit\ for\ teenager|trinquete\ allowance\ benefits\ for\ teenager|trinquete\ allowance\ benefit\ for\ adult|trinquete\ allowance\ benefits\ for\ adult|trinquete\ allowance\ benefit\ for\ woman|trinquete\ allowance\ benefits\ for\ woman|trinquete\ allowance\ benefit\ for\ man|trinquete\ allowance\ benefits\ for\ man|trinquete\ allowance\ benefit\ for\ girl|trinquete\ allowance\ benefits\ for\ girl|trinquete\ allowance\ benefit\ for\ boy|trinquete\ allowance\ benefits\ for\ boy|trinquete\ allowance\ benefit\ for\ your\ family|trinquete\ allowance\ benefits\ for\ your\ family|trinquete\ allowance\ benefit\ for\ family|trinquete\ allowance\ benefits\ for\ family|trinquete\ allowance\ benefit\ for\ your\ friends|trinquete\ allowance\ benefits\ for\ your\ friends|trinquete\ allowance\ benefit\ program\ included|trinquete\ allowance\ benefits\ program\ included|trinquete\ allowance\ benefit\ package\ included|trinquete\ allowance\ benefits\ package\ included|trinquete\ allowance\ benefit\ plan\ included|trinquete\ allowance\ benefits\ plan\ included|trinquete\ allowance\ benefit\ for\ coworkers|trinquete\ allowance\ benefits\ for\ coworkers|trinquete\ allowance\ benefit\ for\ co\-workers|trinquete\ allowance\ benefits\ for\ co\-workers|trinquete\ allowance\ benefit\ for\ coworker|trinquete\ allowance\ benefits\ for\ coworker|trinquete\ allowance\ benefit\ tomorrow|trinquete\ allowance\ benefits\ tomorrow|trinquete\ allowance\ benefit\ forever|trinquete\ allowance\ benefits\ forever|trinquete\ allowance\ benefit\ plus|trinquete\ allowance\ benefits\ plus|trinquete\ allowance\ benefit\ tonight|trinquete\ allowance\ benefits\ tonight|trinquete\ allowance\ benefit\ always|trinquete\ allowance\ benefits\ always|trinquete\ allowance\ benefit\ gym|trinquete\ allowance\ benefits\ gym|trinquete\ allowance\ benefit\ \(gym\)|trinquete\ allowance\ benefits\ \(gym\)|trinquete\ allowance\ benefit\ for\ friend|trinquete\ allowance\ benefits\ for\ friend|trinquete\ allowance\ benefit\ for\ friends|trinquete\ allowance\ benefits\ for\ friends|trinquete\ allowance\ benefit\ for\ grandma|trinquete\ allowance\ benefits\ for\ grandma|trinquete\ allowance\ benefit\ for\ grandpa|trinquete\ allowance\ benefits\ for\ grandpa|trinquete\ allowance\ benefit\ for\ roommate|trinquete\ allowance\ benefits\ for\ roommate|trinquete\ allowance\ benefit\ for\ boyfriend|trinquete\ allowance\ benefits\ for\ boyfriend|trinquete\ allowance\ benefit\ for\ girlfriend|trinquete\ allowance\ benefits\ for\ girlfriend|trinquete\ allowance\ benefit\ of\ \$650|trinquete\ allowance\ benefits\ of\ \$650|trinquete\ allowance\ benefit\ worth\ \$650|trinquete\ allowance\ benefits\ worth\ \$650|trinquete\ allowance\ benefit\ up\ to\ \$650|trinquete\ allowance\ benefits\ up\ to\ \$650|trinquete\ allowance\ benefit\ \$650|trinquete\ allowance\ benefits\ \$650|trinquete\ allowance\ benefit\ of\ \$750|trinquete\ allowance\ benefits\ of\ \$750|trinquete\ allowance\ benefit\ worth\ \$750|trinquete\ allowance\ benefits\ worth\ \$750|trinquete\ allowance\ benefit\ up\ to\ \$750|trinquete\ allowance\ benefits\ up\ to\ \$750|trinquete\ allowance\ benefit\ \$750|trinquete\ allowance\ benefits\ \$750|trinquete\ allowance\ benefit\ of\ \$850|trinquete\ allowance\ benefits\ of\ \$850|trinquete\ allowance\ benefit\ worth\ \$850|trinquete\ allowance\ benefits\ worth\ \$850|trinquete\ allowance\ benefit\ up\ to\ \$850|trinquete\ allowance\ benefits\ up\ to\ \$850|trinquete\ allowance\ benefit\ \$850|trinquete\ allowance\ benefits\ \$850|trinquete\ allowance\ benefit\ \(pool\)|trinquete\ allowance\ benefits\ \(pool\)|trinquete\ allowance\ benefit\ \(court\)|trinquete\ allowance\ benefits\ \(court\)|trinquete\ allowance\ benefit\ \(field\)|trinquete\ allowance\ benefits\ \(field\)|trinquete\ allowance\ benefit\ \(track\)|trinquete\ allowance\ benefits\ \(track\)|trinquete\ allowance\ benefit\ \(rink\)|trinquete\ allowance\ benefits\ \(rink\)|trinquete\ allowance\ benefit\ \(studio\)|trinquete\ allowance\ benefits\ \(studio\)|trinquete\ allowance\ benefit"|trinquete\ allowance\ benefits"|trinquete\ allowance\ benefit'|trinquete\ allowance\ benefits'|trinquete\ allowance\ benefit\]|trinquete\ allowance\ benefits\]|trinquete\ allowance\ benefit\}|trinquete\ allowance\ benefits\}|trinquete\ allowance\ benefit”|trinquete\ allowance\ benefits”|trinquete\ allowance\ benefit’|trinquete\ allowance\ benefits’|trinquete\ allowance\ benefit»|trinquete\ allowance\ benefits»|employer\ trinquete\ allowance\ benefit|employer\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ paid|trinquete\ allowance\ benefits\ paid|trinquete\ allowance\ benefit\ quarterly|trinquete\ allowance\ benefits\ quarterly|trinquete\ allowance\ benefit\ 2x\ a\ month|trinquete\ allowance\ benefits\ 2x\ a\ month|trinquete\ allowance\ benefit\ 2x\ per\ month|trinquete\ allowance\ benefits\ 2x\ per\ month|trinquete\ allowance\ benefit\ 2x\ monthly|trinquete\ allowance\ benefits\ 2x\ monthly|\-\ trinquete\ allowance\ benefit|\-\ trinquete\ allowance\ benefits|•\ trinquete\ allowance\ benefit|•\ trinquete\ allowance\ benefits|·\ trinquete\ allowance\ benefit|·\ trinquete\ allowance\ benefits|trinquete\ allowance\ benefit\ —|trinquete\ allowance\ benefits\ —|trinquete\ allowance\ benefit\ •|trinquete\ allowance\ benefits\ •|trinquete\ allowance\ benefit\ \(sauna\)|trinquete\ allowance\ benefits\ \(sauna\)|trinquete\ allowance\ benefit\ \(spa\)|trinquete\ allowance\ benefits\ \(spa\)|trinquete\ allowance\ benefit\ sauna|trinquete\ allowance\ benefits\ sauna|trinquete\ allowance\ benefit\ spa|trinquete\ allowance\ benefits\ spa|trinquete\ allowance\ benefit\ for\ pets|trinquete\ allowance\ benefits\ for\ pets|trinquete\ allowance\ benefit\ for\ pet|trinquete\ allowance\ benefits\ for\ pet|trinquete\ allowance\ benefit\ plus\ perks|trinquete\ allowance\ benefits\ plus\ perks|trinquete\ allowance\ benefit\ plus\ benefits|trinquete\ allowance\ benefits\ plus\ benefits|trinquete\ allowance\ benefit\ plus\ extras|trinquete\ allowance\ benefits\ plus\ extras|trinquete\ allowance\ benefit\ plus\ rewards|trinquete\ allowance\ benefits\ plus\ rewards|trinquete\ allowance\ benefit\ plus\ bonuses|trinquete\ allowance\ benefits\ plus\ bonuses|trinquete\ allowance\ benefit\ of\ \$450|trinquete\ allowance\ benefits\ of\ \$450|trinquete\ allowance\ benefit\ worth\ \$450|trinquete\ allowance\ benefits\ worth\ \$450|trinquete\ allowance\ benefit\ up\ to\ \$450|trinquete\ allowance\ benefits\ up\ to\ \$450|trinquete\ allowance\ benefit\ \$450|trinquete\ allowance\ benefits\ \$450|trinquete\ allowance\ benefit\ of\ \$550|trinquete\ allowance\ benefits\ of\ \$550|trinquete\ allowance\ benefit\ worth\ \$550|trinquete\ allowance\ benefits\ worth\ \$550|trinquete\ allowance\ benefit\ up\ to\ \$550|trinquete\ allowance\ benefits\ up\ to\ \$550|trinquete\ allowance\ benefit\ \$550|trinquete\ allowance\ benefits\ \$550)[.!)]?$/.test(x));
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
