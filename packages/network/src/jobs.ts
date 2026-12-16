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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ program|aerobics\ voucher\ provided\ benefit|aerobics\ voucher\ allowance\ benefit|aerobics\ voucher\ stipend\ benefit|aerobics\ voucher\ coverage\ benefit|aerobics\ voucher\ perk\ benefit\ program|aerobics\ voucher\ access\ benefit\ program|aerobics\ voucher\ benefit\ provided|employee\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ included|aerobics\ voucher\ benefit\ package|includes\ aerobics\ voucher\ benefit|free\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\-program|aerobics\-voucher\ benefit\-program|aerobics\ voucher\ benefit\ plan|aerobics\ voucher\ benefit\ offered|aerobics\ voucher\ benefits\ program|aerobics\ voucher\-benefit|aerobics\-voucher\ benefit|aerobics\-voucher\-benefit|aerobics\ voucher\-benefit\ program|aerobics\ voucher\ benefits\ package|employee\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefits\ included|aerobics\-voucher\ benefits|aerobics\ voucher\ benefits\ plan|aerobics\ voucher\ benefits\ offered|includes\ aerobics\ voucher\ benefits|free\ aerobics\ voucher\ benefits|a\ aerobics\ voucher\ benefit|the\ aerobics\ voucher\ benefit|\(aerobics\ voucher\ benefit\)|aerobics\ voucher\ benefit\?|aerobics\ voucher\ benefit:|aerobics–voucher\ benefit|a\ aerobics\ voucher\ benefits|the\ aerobics\ voucher\ benefits|free\ aerobics\ voucher\ benefits\ program|free\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ available|aerobics\ voucher\ benefits\ available|our\ aerobics\ voucher\ benefit|with\ aerobics\ voucher\ benefit|aerobics\ voucher–benefit|aerobics\ voucher\ benefit\ for\ employees|aerobics\ voucher\ benefits\ for\ employees|aerobics\ voucher\ benefit\ for\ staff|aerobics\ voucher\ benefits\ for\ staff|aerobics\ voucher\ benefit\ for\ all\ staff|aerobics\ voucher\ benefits\ for\ all\ staff|aerobics—voucher\ benefit|aerobics\ voucher—benefit|aerobics—voucher\ benefits|aerobics\ voucher—benefits|aerobics–voucher\ benefits|aerobics\ voucher–benefits|aerobics\ voucher\-benefits|aerobics\-voucher\-benefits|aerobics\ voucher\-benefits\ program|aerobics\-voucher\ benefits\ program|aerobics\ voucher\ benefit\ for\ all\ employees|aerobics\ voucher\ benefits\ for\ all\ employees|aerobics\-voucher\ benefit\ program|aerobics\-voucher\ benefit\ plan|aerobics\-voucher\ benefits\ plan|aerobics\ voucher\ benefit\ programs|aerobics\ voucher\ benefits\ programs|aerobics\ voucher\ benefits\-program|aerobics–voucher\ benefit\ program|aerobics—voucher\ benefit\ program|a\ aerobics\ voucher\ benefit\ program|the\ aerobics\ voucher\ benefit\ program|a\ aerobics\ voucher\ benefits\ program|aerobics–voucher–benefit|aerobics–voucher–benefits|aerobics—voucher—benefit|aerobics\ voucher\ benefit\ for\ team|aerobics\ voucher\ benefits\ for\ team|aerobics\ voucher\ benefit\ for\ the\ team|aerobics\ voucher\ benefits\ for\ the\ team|including\ aerobics\ voucher\ benefit|including\ aerobics\ voucher\ benefits|includes\ a\ aerobics\ voucher\ benefit|includes\ the\ aerobics\ voucher\ benefit|including\ a\ aerobics\ voucher\ benefit|including\ the\ aerobics\ voucher\ benefit|your\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ packages|aerobics\ voucher\ benefit\ plans|aerobics\ voucher\ benefits\ packages|aerobics\ voucher\ benefits\ plans|aerobics\ voucher\ benefit\ for\ everyone|aerobics\ voucher\ benefits\ for\ everyone|aerobics\ voucher\ benefit\ for\ members|aerobics\ voucher\ benefit\ for\ workers|aerobics—voucher—benefits|aerobics\ voucher\ benefit\ for\ colleagues|aerobics\ voucher\ benefits\ for\ colleagues|aerobics\ voucher\ benefit\ for\ teammates|aerobics\ voucher\ benefits\ for\ teammates|aerobics\ voucher\ benefits\ for\ workers|aerobics\ voucher\ benefit\ for\ all\ workers|aerobics\ voucher\ benefit\ for\ personnel|aerobics\ voucher\ benefits\ for\ personnel|aerobics\ voucher\ benefit\ for\ all\ members|aerobics\ voucher\ benefit\ program\ for\ employees|aerobics\ voucher\ benefits\ program\ for\ employees|aerobics\ voucher\ benefit\ plan\ for\ staff|aerobics\ voucher\ benefits\ plan\ for\ staff|aerobics\ voucher\ benefit\ program\ for\ staff|aerobics\ voucher\ benefit\ plan\ for\ employees|aerobics\ voucher\ benefits\ program\ for\ staff|aerobics\ voucher\ benefits\ plan\ for\ employees|aerobics\ voucher\ benefit\ for\ our\ staff|aerobics\ voucher\ benefits\ for\ our\ staff|aerobics\ voucher\ benefit\ for\ our\ team|aerobics\ voucher\ benefits\ for\ our\ team|aerobics\ voucher\ benefit\ for\ our\ employees|employee\ aerobics\ voucher\ benefit\ program|employee\ aerobics\ voucher\ benefits\ program|employee\ aerobics\ voucher\ benefit\ plan|employees\ aerobics\ voucher\ benefit\ program|staff\ aerobics\ voucher\ benefit\ program|monthly\ aerobics\ voucher\ benefit|monthly\ aerobics\ voucher\ benefits|monthly\ aerobics\ voucher\ benefit\ program|monthly\ aerobics\ voucher\ benefits\ program|monthly\ aerobics\ voucher\ benefit\ plan|monthly\ aerobics\ voucher\ benefits\ plan|free\ aerobics\ voucher\ benefit\ plan|free\ aerobics\ voucher\ benefits\ plan|aerobics\ voucher\ benefit\ plan\ provided|aerobics\ voucher\ benefits\ plan\ provided|aerobics\ voucher\ benefit\ program\ provided|aerobics\ voucher\ benefit\ package\ provided|our\ aerobics\ voucher\ benefits|aerobics\-voucher\ benefit\ for\ staff|aerobics\-voucher\ benefits\ for\ staff|aerobics\-voucher\ benefit\ for\ employees|aerobics\-voucher\ benefit\ for\ team|aerobics\-voucher\ benefit\ for\ all\ employees|aerobics\-voucher\ benefit\ for\ all\ staff|aerobics\ voucher\ benefit\ for\ contractors|aerobics\ voucher\ benefits\ for\ contractors|aerobics\ voucher\ benefit\ scheme|aerobics\ voucher\ benefits\ scheme|a\ aerobics\-voucher\-benefit|a\ aerobics\-voucher\ benefit|a\ aerobics\ voucher\-benefit|the\ aerobics\-voucher\-benefit|the\ aerobics\-voucher\ benefits|the\ aerobics\ voucher\-benefits|the\ aerobics\-voucher\-benefits|aerobics\-voucher\ benefits\ programs|aerobics\-voucher\-benefits\ programs|aerobics\ voucher\-benefits\ programs|annual\ aerobics\ voucher\ benefit|annual\ aerobics\ voucher\ benefits|annual\ aerobics\ voucher\ benefit\ program|annual\ aerobics\ voucher\ benefit\ plan|aerobics\ voucher\ benefit\ for\ interns|aerobics\ voucher\ benefits\ for\ interns|aerobics\ voucher\ benefit\ program\ for\ interns|generous\ aerobics\ voucher\ benefit|generous\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ for\ you|aerobics\ voucher\ benefits\ for\ you|with\ a\ aerobics\ voucher\ benefit|with\ a\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ program\ for\ team|aerobics\ voucher\ benefits\ program\ for\ team|aerobics\ voucher\ benefit\ plan\ for\ team|aerobics\ voucher\ benefits\ plan\ for\ team|aerobics\ voucher\ benefit\ program\ for\ the\ team|aerobics\ voucher\ benefit\ plan\ for\ the\ team|aerobics\ voucher\ benefit\ program\ for\ our\ team|aerobics\ voucher\ benefit\ plan\ for\ our\ team|aerobics\ voucher\ benefit\ package\ for\ team|aerobics\ voucher\ benefits\ package\ for\ team|aerobics\ voucher\ benefit\ programs\ for\ team|aerobics\ voucher\ benefit\ plans\ for\ team|aerobics\ voucher\ benefit\ for\ new\ hires|aerobics\ voucher\ benefits\ for\ new\ hires|aerobics\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ aerobics\ voucher\ benefit|quarterly\ aerobics\ voucher\ benefits|quarterly\ aerobics\ voucher\ benefit\ program|quarterly\ aerobics\ voucher\ benefit\ plan|aerobics\ vouchers\ benefit|aerobics\ vouchers\ benefits|aerobics\ voucher\ benefit\ monthly|aerobics\ voucher\ benefits\ monthly|wellness\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\.\.\.|aerobics\ voucher\ benefit\ program\ for\ all\ employees|aerobics\ voucher\ benefit\ plan\ for\ all\ staff|aerobics\ voucher\ benefit\ package\ for\ employees|aerobics\ voucher\ benefit\ program\ for\ contractors|aerobics\ voucher\ benefit\ scheme\ for\ employees|aerobics\ voucher\ benefit\ for\ all\ team\ members|aerobics\ voucher\ benefit\ available\ for\ employees|aerobics\ voucher\ benefit\ included\ for\ staff|aerobics\ voucher\ benefit\ stipend|aerobics\ voucher\ benefit\ of\ \$100|aerobics\ voucher\ benefits\ program\ for\ all\ employees|aerobics\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ aerobics\ voucher\ benefit|free\ monthly\ aerobics\ voucher\ benefits|monthly\ free\ aerobics\ voucher\ benefit|free\ weekly\ aerobics\ voucher\ benefit|free\ annual\ aerobics\ voucher\ benefit|free\ quarterly\ aerobics\ voucher\ benefit|weekly\ aerobics\ voucher\ benefit|weekly\ aerobics\ voucher\ benefits|daily\ aerobics\ voucher\ benefit|daily\ aerobics\ voucher\ benefits|generous\ aerobics\ voucher\ benefit\ program|generous\ aerobics\ voucher\ benefits\ program|generous\ aerobics\ voucher\ benefit\ plan|generous\ aerobics\ voucher\ benefit\ package|monthly\ aerobics\ voucher\ benefit\ package|monthly\ aerobics\ voucher\ benefits\ package|annual\ aerobics\ voucher\ benefit\ package|quarterly\ aerobics\ voucher\ benefit\ package|weekly\ aerobics\ voucher\ benefit\ package|monthly\ aerobics\ voucher\ stipend\ benefit|aerobics\ voucher\ benefit\ entitlement|aerobics\ voucher\ benefits\ entitlement|aerobics\ voucher\ benefit\ offer|aerobics\ voucher\ benefits\ offer|aerobics\ voucher\ benefit\ perk|aerobics\ voucher\ benefits\ perk|aerobics\ voucher\ benefit\ available\ for\ staff|aerobics\ voucher\ benefit\ \(included\)|aerobics\ voucher\ benefits\ \(included\)|free\ aerobics\ voucher\ benefit\ for\ staff|free\ aerobics\ voucher\ benefits\ for\ staff|free\ aerobics\ voucher\ benefit\ for\ employees|free\ aerobics\ voucher\ benefits\ for\ employees|free\ aerobics\ voucher\ benefit\ for\ team|free\ aerobics\ voucher\ benefit\ for\ all\ staff|free\ aerobics\ voucher\ benefit\ for\ our\ staff|free\ aerobics\ voucher\ benefit\ for\ our\ team|our\ aerobics\ voucher\ benefit\ program|our\ aerobics\ voucher\ benefits\ program|our\ aerobics\ voucher\ benefit\ plan|our\ aerobics\ voucher\ benefits\ plan|our\ aerobics\ voucher\ benefit\ package|our\ aerobics\ voucher\ benefits\ package|your\ aerobics\ voucher\ benefit\ program|your\ aerobics\ voucher\ benefit\ plan|aerobics\ voucher\ benefit\ for\ remote\ staff|aerobics\ voucher\ benefits\ for\ remote\ staff|aerobics\ voucher\ benefit\ for\ remote\ employees|aerobics\ voucher\ benefits\ for\ remote\ employees|aerobics\ voucher\ benefit\ for\ remote\ team|aerobics\ voucher\ benefit\ for\ remote\ workers|aerobics\ voucher\ benefit\ for\ remote\ team\ members|remote\ aerobics\ voucher\ benefit|remote\ aerobics\ voucher\ benefits|remote\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ for\ hybrid\ staff|aerobics\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ for\ on\-site\ staff|staff\ aerobics\ voucher\ benefit|staff\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ schemes|aerobics\ voucher\ benefits\ schemes|aerobics\ voucher\ benefit\ of\ \$50|aerobics\ voucher\ benefits\ of\ \$50|aerobics\ voucher\ benefit\ of\ \$25|aerobics\ voucher\ benefit\ of\ \$200|monthly\ free\ aerobics\ voucher\ benefits|free\ monthly\ aerobics\ voucher\ benefit\ program|with\ aerobics\ voucher\ benefits|with\ the\ aerobics\ voucher\ benefit|with\ the\ aerobics\ voucher\ benefits|our\ aerobics\ voucher\ benefit\ for\ staff|our\ aerobics\ voucher\ benefits\ for\ staff|our\ aerobics\ voucher\ benefit\ for\ employees|our\ aerobics\ voucher\ benefit\ for\ team|your\ aerobics\ voucher\ benefit\ for\ staff|aerobics\ voucher\ benefits\ provided|aerobics\ voucher\ benefit\ provided\ for\ staff|weekly\ aerobics\ voucher\ benefit\ program|weekly\ aerobics\ voucher\ benefits\ program|weekly\ aerobics\ voucher\ benefit\ plan|daily\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ for\ part\-timers|aerobics\ voucher\ benefits\ for\ part\-timers|aerobics\ voucher\ benefit\ for\ part\-time\ staff|aerobics\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ aerobics\ voucher\ benefit|complimentary\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ for\ vendors|aerobics\ voucher\ benefits\ for\ vendors|aerobics\ voucher\ benefit\ onsite|aerobics\ voucher\ benefits\ onsite|aerobics\ voucher\ benefit\ on\-site|aerobics\ voucher\ benefit\ for\ seasonal\ staff|aerobics\ voucher\ benefits\ for\ seasonal\ staff|aerobics\ voucher\ benefit\ for\ temporary\ staff|aerobics\ voucher\ benefits\ for\ temporary\ staff|aerobics\ voucher\ benefit\ for\ contract\ staff|aerobics\ voucher\ benefits\ for\ contract\ staff|aerobics\ voucher\ benefits\ for\ on\-site\ staff|aerobics\ voucher\ benefits\ for\ on\-site\ employees|aerobics\ voucher\ benefits\ for\ hybrid\ staff|aerobics\ voucher\ benefits\ for\ hybrid\ employees|aerobics\ voucher\ benefit\ for\ hybrid\ team|aerobics\ voucher\ benefits\ for\ hybrid\ team|aerobics\ voucher\ benefits\ for\ remote\ workers|aerobics\ voucher\ benefit\ for\ on\-site\ team|aerobics\ voucher\ benefits\ for\ on\-site\ team|aerobics\ voucher\ benefit\ for\ on\-site\ workers|aerobics\ voucher\ benefits\ for\ on\-site\ workers|aerobics\ voucher\ benefit\ included\ for\ everyone|aerobics\ voucher\ benefits\ included\ for\ everyone|aerobics\ voucher\ benefit\ \(free\)|aerobics\ voucher\ benefits\ \(free\)|aerobics\ voucher\ benefit\ for\ seasonal\ employees|aerobics\ voucher\ benefit\ for\ temporary\ employees|seasonal\ aerobics\ voucher\ benefit|temporary\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ for\ seasonal\ workers|aerobics\ voucher\ benefits\ for\ seasonal\ workers|aerobics\ voucher\ benefit\ for\ contract\ workers|aerobics\ voucher\ benefits\ for\ contract\ workers|aerobics\ voucher\ benefit\ for\ hybrid\ workers|aerobics\ voucher\ benefits\ for\ hybrid\ workers|aerobics\ voucher\ benefits\ for\ all\ workers|aerobics\ voucher\ benefit\ options|aerobics\ voucher\ benefits\ options|aerobics\ voucher\ benefit\ option|aerobics\ voucher\ benefit\ for\ volunteers|aerobics\ voucher\ benefits\ for\ volunteers|aerobics\ voucher\ benefits\?|aerobics\ voucher\ benefits:|aerobics\ voucher\ benefits\.|aerobics\ voucher\ benefits!|aerobics\ voucher\ benefits\)|aerobics\ voucher\ benefit\ included\ for\ all|employees\ aerobics\ voucher\ benefit|employees\ aerobics\ voucher\ benefits|a\ aerobics\ voucher\ benefit\ for\ employees|a\ aerobics\ voucher\ benefit\ for\ staff|the\ aerobics\ voucher\ benefit\ for\ employees|the\ aerobics\ voucher\ benefit\ for\ staff|aerobics\ voucher\ benefit\ for\ the\ whole\ team|aerobics\ voucher\ benefits\ for\ the\ whole\ team|aerobics\ voucher\ benefit\ for\ everybody|aerobics\ voucher\ benefits\ for\ everybody|paid\ aerobics\ voucher\ benefit|paid\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ reimbursement|aerobics\ voucher\ benefits\ reimbursement|aerobics\ voucher\ benefit\ for\ new\ staff|aerobics\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ aerobics\ voucher\ benefit|includes\ generous\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ for\ new\ employees|aerobics\ voucher\ benefits\ for\ new\ employees|aerobics\ voucher\ benefit\ for\ all|aerobics\ voucher\ benefits\ for\ all|aerobics\ voucher\ benefit\ for\ the\ staff|aerobics\ voucher\ benefits\ for\ the\ staff|aerobics\ voucher\ benefit\ for\ the\ employees|aerobics\ voucher\ benefits\ for\ the\ employees|aerobics\ voucher\ benefit\ for\ people|aerobics\ voucher\ benefits\ for\ people|aerobics\ voucher\ benefit\ for\ the\ office|aerobics\ voucher\ benefits\ for\ the\ office|offers\ aerobics\ voucher\ benefit|offers\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ at\ no\ cost|aerobics\ voucher\ benefits\ at\ no\ cost|aerobics\ voucher\ benefit\ annually|aerobics\ voucher\ benefits\ annually|aerobics\ voucher\ benefit\ yearly|aerobics\ voucher\ benefits\ yearly|aerobics\ voucher\ benefit\ for\ staff\ members|aerobics\ voucher\ benefits\ for\ staff\ members|aerobics\ voucher\ benefit\ of\ \$75|aerobics\ voucher\ benefit\ of\ \$150|aerobics\ voucher\ benefit\ of\ \$1000|yearly\ aerobics\ voucher\ benefit|yearly\ aerobics\ voucher\ benefits|we\ offer\ a\ aerobics\ voucher\ benefit|we\ offer\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ applies|aerobics\ voucher\ benefits\ apply|aerobics\ voucher\ benefit\ eligibility|aerobics\ voucher\ benefits\ eligibility|aerobics\ voucher\ benefit\ for\ freelancers|aerobics\ voucher\ benefits\ for\ freelancers|aerobics\ voucher\ benefit\ for\ gig\ workers|aerobics\ voucher\ benefit\ for\ shift\ workers|aerobics\ voucher\ benefit\ for\ night\ staff|aerobics\ voucher\ benefit\ for\ weekend\ staff|aerobics\ voucher\ benefit\ for\ hourly\ staff|aerobics\ voucher\ benefit\ for\ managers|aerobics\ voucher\ benefit\ for\ directors|aerobics\ voucher\ benefit\ for\ drivers|aerobics\ voucher\ benefit\ for\ nurses|aerobics\ voucher\ benefit\ for\ trainees|aerobics\ voucher\ benefit\ for\ part\-time\ workers|aerobics\ voucher\ benefits\ for\ part\-time\ workers|aerobics\ voucher\ benefit\ for\ full\-time\ workers|aerobics\ voucher\ benefits\ for\ full\-time\ workers|aerobics\ voucher\ benefit\ for\ our\ contractors|aerobics\ voucher\ benefits\ for\ our\ contractors|aerobics\ voucher\ benefit\ of\ \$250|aerobics\ voucher\ benefit\ of\ \$300|aerobics\ voucher\ benefit\ worth\ \$100|aerobics\ voucher\ benefit\ worth\ \$500|aerobics\ voucher\ benefit\ up\ to\ \$100|aerobics\ voucher\ benefits\ up\ to\ \$100|aerobics\ voucher\ benefit\ \(monthly\)|aerobics\ voucher\ benefits\ \(monthly\)|aerobics\ voucher\ benefit\ \(remote\)|aerobics\ voucher\ benefit\ \(for\ employees\)|aerobics\ voucher\ benefit\ subsidy|aerobics\ voucher\ benefit\ discount|aerobics\ voucher\ benefit\ voucher|subsidized\ aerobics\ voucher\ benefit|subsidized\ aerobics\ voucher\ benefits|company\ aerobics\ voucher\ benefit|company\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ –\ program|aerobics\ voucher\ benefit\ –\ included|aerobics\ voucher\ benefit!!|aerobics\ voucher\ benefits!!|aerobics\ voucher\ benefit!\?|aerobics\ voucher\ benefit\ for\ students|aerobics\ voucher\ benefits\ for\ students|aerobics\ voucher\ benefit\ for\ learners|aerobics\ voucher\ benefits\ for\ learners|aerobics\ voucher\ benefit\ for\ pupils|aerobics\ voucher\ benefit\ for\ teachers|aerobics\ voucher\ benefit\ for\ parents|aerobics\ voucher\ benefit\ for\ graduates|aerobics\ voucher\ benefit\ for\ alumni|aerobics\ voucher\ benefit\ for\ a\ student|student\ aerobics\ voucher\ benefit|student\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ credit|aerobics\ voucher\ benefits\ credit|aerobics\ voucher\ benefit\ credits|aerobics\ voucher\ benefit\ worth\ \$250|aerobics\ voucher\ benefits\ worth\ \$250|aerobics\ voucher\ benefit\ worth\ \$50|aerobics\ voucher\ benefit\ worth\ \$200|aerobics\ voucher\ benefit\ worth\ \$75|aerobics\ voucher\ benefit\ worth\ \$150|aerobics\ voucher\ benefit\ of\ \$500|aerobics\ voucher\ benefits\ of\ \$500|aerobics\ voucher\ benefit\ up\ to\ \$250|aerobics\ voucher\ benefits\ up\ to\ \$250|aerobics\ voucher\ benefit\ allowance|aerobics\ voucher\ benefits\ allowance|aerobics\ voucher\ benefit\ cashback|aerobics\ voucher\ benefit\ rebate|aerobics\ voucher\ benefit\ refund|aerobics\ voucher\ benefit\-programs|aerobics\ voucher\ benefits\-programs|aerobics\ voucher\ benefit\-plans|aerobics\ voucher\ benefit\-packages|aerobics\ voucher\ benefit–program|aerobics\ voucher\ benefit–programs|aerobics\ voucher\ benefit–plan|aerobics\ voucher\ benefit–plans|aerobics\ voucher\ benefit–package|aerobics\ voucher\ benefit–packages|aerobics\ voucher\ benefits–program|aerobics\ voucher\ benefits–programs|aerobics\ voucher\ benefit—program|aerobics\ voucher\ benefit—programs|aerobics\ voucher\ benefit—plan|aerobics\ voucher\ benefit—package|aerobics\ voucher\ benefit\ \(staff\)|aerobics\ voucher\ benefits\ \(staff\)|aerobics\ voucher\ benefit\ \(employees\)|aerobics\ voucher\ benefit\ \(team\)|aerobics\ voucher\ benefit\ \(all\ staff\)|aerobics\ voucher\ benefit\ \(everyone\)|aerobics\ voucher\ benefit\ \(for\ staff\)|no\ aerobics\ voucher\ benefit|no\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ policy|aerobics\ voucher\ benefits\ policy|aerobics\ voucher\ benefit\ policies|aerobics\ voucher\ benefits–plan|aerobics\ voucher\ benefits–plans|aerobics\ voucher\ benefits–package|aerobics\ voucher\ benefits–packages|aerobics\ voucher\ benefits—program|aerobics\ voucher\ benefits—programs|aerobics\ voucher\ benefits—plan|aerobics\ voucher\ benefits—plans|aerobics\ voucher\ benefits—package|aerobics\ voucher\ benefits—packages|aerobics\ voucher\ benefit—plans|aerobics\ voucher\ benefit—packages|aerobics\ voucher\ benefit\-perk|aerobics\ voucher\ benefit\-perks|aerobics\ voucher\ benefits\-perk|aerobics\ voucher\ benefit\-scheme|aerobics\ voucher\ benefit\-schemes|aerobics\ voucher\ benefit\-option|aerobics\ voucher\ benefit\-options|aerobics\ voucher\ benefit\-policy|aerobics\ voucher\ benefit\-policies|aerobics\ voucher\ benefit\-entitlement|aerobics\ voucher\ benefit\-reimbursement|aerobics\ voucher\ benefit\-stipend|aerobics\ voucher\ benefit\-allowance|a\ aerobics\ voucher\ benefit\ plan|a\ aerobics\ voucher\ benefit\ plans|a\ aerobics\ voucher\ benefit\ package|a\ aerobics\ voucher\ benefit\ packages|a\ aerobics\ voucher\ benefits\ plan|a\ aerobics\ voucher\ benefits\ package|a\ aerobics\ voucher\ benefit\ perk|a\ aerobics\ voucher\ benefit\ scheme|a\ aerobics\ voucher\ benefit\ policy|the\ aerobics\ voucher\ benefit\ plan|the\ aerobics\ voucher\ benefit\ package|the\ aerobics\ voucher\ benefits\ plan|the\ aerobics\ voucher\ benefits\ package|the\ aerobics\ voucher\ benefit\ perk|the\ aerobics\ voucher\ benefit\ scheme|aerobics\ voucher\ benefit\ today|aerobics\ voucher\ benefits\ today|aerobics\ voucher\ benefit\ now|aerobics\ voucher\ benefits\ now|aerobics\ voucher\ benefit\ plan\ today|aerobics\ voucher\ benefit\ program\ today|aerobics\ voucher\ benefit\ of\ \$400|aerobics\ voucher\ benefits\ of\ \$400|aerobics\ voucher\ benefit\ worth\ \$400|aerobics\ voucher\ benefits\ worth\ \$400|aerobics\ voucher\ benefit\ up\ to\ \$400|aerobics\ voucher\ benefits\ up\ to\ \$400|aerobics\ voucher\ benefit\ of\ \$600|aerobics\ voucher\ benefits\ of\ \$600|aerobics\ voucher\ benefit\ worth\ \$600|aerobics\ voucher\ benefits\ worth\ \$600|aerobics\ voucher\ benefit\ up\ to\ \$600|aerobics\ voucher\ benefits\ up\ to\ \$600|aerobics\ voucher\ benefit\ of\ \$800|aerobics\ voucher\ benefits\ of\ \$800|aerobics\ voucher\ benefit\ worth\ \$800|aerobics\ voucher\ benefits\ worth\ \$800|aerobics\ voucher\ benefit\ up\ to\ \$800|aerobics\ voucher\ benefits\ up\ to\ \$800|aerobics\ voucher\ benefit\ for\ dads|aerobics\ voucher\ benefits\ for\ dads|aerobics\ voucher\ benefit\ for\ fathers|aerobics\ voucher\ benefits\ for\ fathers|aerobics\ voucher\ benefits\ for\ parents|aerobics\ voucher\ benefit\ for\ crew|aerobics\ voucher\ benefits\ for\ crew|aerobics\ voucher\ benefit\ for\ aides|aerobics\ voucher\ benefits\ for\ aides|aerobics\ voucher\ benefit\ for\ temps|aerobics\ voucher\ benefits\ for\ temps|aerobics\ voucher\ benefit\ for\ helpers|aerobics\ voucher\ benefits\ for\ helpers|aerobics\ voucher\ benefit\ for\ apprentices|aerobics\ voucher\ benefits\ for\ apprentices|aerobics\ voucher\ benefit\ for\ applicants|aerobics\ voucher\ benefits\ for\ applicants|aerobics\ voucher\ benefit\ for\ candidates|aerobics\ voucher\ benefits\ for\ candidates|aerobics\ voucher\ benefit\ for\ executives|aerobics\ voucher\ benefits\ for\ executives|aerobics\ voucher\ benefit\ bonus|aerobics\ voucher\ benefits\ bonus|aerobics\ voucher\ benefit\ grant|aerobics\ voucher\ benefits\ grant|aerobics\ voucher\ benefit\ points|aerobics\ voucher\ benefits\ points|aerobics\ voucher\ benefit\ reward|aerobics\ voucher\ benefits\ reward|aerobics\ voucher\ benefit\ coverage|aerobics\ voucher\ benefits\ coverage|aerobics\ voucher\ benefit\ fund|aerobics\ voucher\ benefits\ fund|aerobics\ voucher\ benefit\ support|aerobics\ voucher\ benefits\ support|additional\ aerobics\ voucher\ benefit|additional\ aerobics\ voucher\ benefits|extra\ aerobics\ voucher\ benefit|extra\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ \$400|aerobics\ voucher\ benefits\ \$400|aerobics\ voucher\ benefit\ \$600|aerobics\ voucher\ benefits\ \$600|aerobics\ voucher\ benefit\ \$800|aerobics\ voucher\ benefits\ \$800|aerobics\ voucher\ benefit\ \$900|aerobics\ voucher\ benefits\ \$900|aerobics\ voucher\ benefit\ of\ \$900|aerobics\ voucher\ benefits\ of\ \$900|aerobics\ voucher\ benefit\ worth\ \$900|aerobics\ voucher\ benefits\ worth\ \$900|aerobics\ voucher\ benefit\ up\ to\ \$900|aerobics\ voucher\ benefits\ up\ to\ \$900|aerobics\ voucher\ benefit\ for\ moms|aerobics\ voucher\ benefits\ for\ moms|aerobics\ voucher\ benefit\ for\ mothers|aerobics\ voucher\ benefits\ for\ mothers|aerobics\ voucher\ benefit\ for\ kids|aerobics\ voucher\ benefits\ for\ kids|aerobics\ voucher\ benefit\ for\ children|aerobics\ voucher\ benefits\ for\ children|aerobics\ voucher\ benefit\ for\ seniors|aerobics\ voucher\ benefits\ for\ seniors|aerobics\ voucher\ benefit\ for\ retirees|aerobics\ voucher\ benefits\ for\ retirees|aerobics\ voucher\ benefit\ for\ veterans|aerobics\ voucher\ benefits\ for\ veterans|aerobics\ voucher\ benefit\ for\ spouses|aerobics\ voucher\ benefits\ for\ spouses|aerobics\ voucher\ benefit\ for\ partners|aerobics\ voucher\ benefits\ for\ partners|aerobics\ voucher\ benefit\ for\ families|aerobics\ voucher\ benefits\ for\ families|aerobics\ voucher\ benefit\ for\ dependents|aerobics\ voucher\ benefits\ for\ dependents|aerobics\ voucher\ benefit\ card|aerobics\ voucher\ benefits\ card|aerobics\ voucher\ benefit\ pass|aerobics\ voucher\ benefits\ pass|aerobics\ voucher\ benefit\ access|aerobics\ voucher\ benefits\ access|aerobics\ voucher\ benefit\ entry|aerobics\ voucher\ benefits\ entry|aerobics\ voucher\ benefit\ \$1000|aerobics\ voucher\ benefits\ \$1000|aerobics\ voucher\ benefit\ worth\ \$1000|aerobics\ voucher\ benefits\ worth\ \$1000|aerobics\ voucher\ benefit\ up\ to\ \$1000|aerobics\ voucher\ benefits\ up\ to\ \$1000|aerobics\ voucher\ benefit\ \$125|aerobics\ voucher\ benefits\ \$125|aerobics\ voucher\ benefit\ \$175|aerobics\ voucher\ benefits\ \$175|aerobics\ voucher\ benefit\ for\ grandparents|aerobics\ voucher\ benefits\ for\ grandparents|aerobics\ voucher\ benefit\ for\ toddlers|aerobics\ voucher\ benefits\ for\ toddlers|aerobics\ voucher\ benefit\ for\ infants|aerobics\ voucher\ benefits\ for\ infants|aerobics\ voucher\ benefit\ for\ babies|aerobics\ voucher\ benefits\ for\ babies|aerobics\ voucher\ benefit\ for\ teens|aerobics\ voucher\ benefits\ for\ teens|aerobics\ voucher\ benefit\ for\ teenagers|aerobics\ voucher\ benefits\ for\ teenagers|aerobics\ voucher\ benefit\ for\ adults|aerobics\ voucher\ benefits\ for\ adults|aerobics\ voucher\ benefit\ for\ women|aerobics\ voucher\ benefits\ for\ women|aerobics\ voucher\ benefit\ for\ men|aerobics\ voucher\ benefits\ for\ men|aerobics\ voucher\ benefit\ for\ girls|aerobics\ voucher\ benefits\ for\ girls|aerobics\ voucher\ benefit\ for\ boys|aerobics\ voucher\ benefits\ for\ boys|aerobics\ voucher\ benefit\ ticket|aerobics\ voucher\ benefits\ ticket|aerobics\ voucher\ benefits\ voucher|aerobics\ voucher\ benefit\ membership|aerobics\ voucher\ benefits\ membership|aerobics\ voucher\ benefit\ subscription|aerobics\ voucher\ benefits\ subscription|aerobics\ voucher\ benefit\ \$1500|aerobics\ voucher\ benefits\ \$1500|aerobics\ voucher\ benefit\ worth\ \$1500|aerobics\ voucher\ benefits\ worth\ \$1500|aerobics\ voucher\ benefit\ up\ to\ \$1500|aerobics\ voucher\ benefits\ up\ to\ \$1500|aerobics\ voucher\ benefit\ \$225|aerobics\ voucher\ benefits\ \$225|aerobics\ voucher\ benefit\ \$275|aerobics\ voucher\ benefits\ \$275|aerobics\ voucher\ benefit\ is\ included|aerobics\ voucher\ benefits\ are\ included|aerobics\ voucher\ benefit\ is\ provided|aerobics\ voucher\ benefits\ are\ provided|aerobics\ voucher\ benefit\ \-\ included|aerobics\ voucher\ benefits\ \-\ included|aerobics\ voucher\ benefit\ \-\ provided|aerobics\ voucher\ benefits\ \-\ provided|a\ monthly\ aerobics\ voucher\ benefit|a\ monthly\ aerobics\ voucher\ benefits|the\ monthly\ aerobics\ voucher\ benefit|aerobics\ voucher\ benefit\ per\ month|aerobics\ voucher\ benefits\ per\ month|aerobics\ voucher\ benefit\ per\ year|aerobics\ voucher\ benefits\ per\ year|aerobics\ voucher\ benefit\ \(worth\ \$100\)|aerobics\ voucher\ benefits\ \(worth\ \$100\)|aerobics\ voucher\ benefit\ \&\ more|aerobics\ voucher\ benefits\ \&\ more|aerobics\ voucher\ benefit\ from\ day\ one|aerobics\ voucher\ benefits\ from\ day\ one|aerobics\ voucher\ benefit\ for\ every\ employee|aerobics\ voucher\ benefits\ for\ every\ employee|aerobics\ voucher\ benefit\ for\ each\ employee|aerobics\ voucher\ benefits\ for\ each\ employee|aerobics\ voucher\ benefit\ for\ every\ worker|aerobics\ voucher\ benefits\ for\ every\ worker|aerobics\ voucher\ benefit\ for\ each\ worker|aerobics\ voucher\ benefits\ for\ each\ worker|aerobics\ voucher\ benefit\ for\ employee|aerobics\ voucher\ benefits\ for\ employee|aerobics\ voucher\ benefit\ for\ worker|aerobics\ voucher\ benefits\ for\ worker|aerobics\ voucher\ benefit\ for\ all\ the\ staff|aerobics\ voucher\ benefits\ for\ all\ the\ staff|aerobics\ voucher\ benefit\ for\ all\ the\ employees|aerobics\ voucher\ benefits\ for\ all\ the\ employees|aerobics\ voucher\ benefit\ perks|aerobics\ voucher\ benefits\ perks|aerobics\ voucher\ benefit\ weekly|aerobics\ voucher\ benefits\ weekly|aerobics\ voucher\ benefit\ \$700|aerobics\ voucher\ benefits\ \$700|aerobics\ voucher\ benefit\ \$500|aerobics\ voucher\ benefits\ \$500|aerobics\ voucher\ benefit\ worth\ \$950|aerobics\ voucher\ benefits\ worth\ \$950|aerobics\ voucher\ benefit\ worth\ \$700|aerobics\ voucher\ benefits\ worth\ \$700|aerobics\ voucher\ benefit\ up\ to\ \$700|aerobics\ voucher\ benefits\ up\ to\ \$700|aerobics\ voucher\ benefit\ for\ sons|aerobics\ voucher\ benefits\ for\ sons|aerobics\ voucher\ benefit\ for\ daughters|aerobics\ voucher\ benefits\ for\ daughters|aerobics\ voucher\ benefit\ for\ siblings|aerobics\ voucher\ benefits\ for\ siblings|aerobics\ voucher\ benefit\ for\ brothers|aerobics\ voucher\ benefits\ for\ brothers|aerobics\ voucher\ benefit\ for\ sisters|aerobics\ voucher\ benefits\ for\ sisters|aerobics\ voucher\ benefit\ for\ husbands|aerobics\ voucher\ benefits\ for\ husbands|aerobics\ voucher\ benefit\ for\ wives|aerobics\ voucher\ benefits\ for\ wives|aerobics\ voucher\ benefit\ for\ grandchildren|aerobics\ voucher\ benefits\ for\ grandchildren|aerobics\ voucher\ benefit\ for\ nieces|aerobics\ voucher\ benefits\ for\ nieces|aerobics\ voucher\ benefit\ for\ nephews|aerobics\ voucher\ benefits\ for\ nephews|aerobics\ voucher\ benefit\ for\ uncles|aerobics\ voucher\ benefits\ for\ uncles|aerobics\ voucher\ benefit\ for\ aunts|aerobics\ voucher\ benefits\ for\ aunts|aerobics\ voucher\ benefit\ for\ cousins|aerobics\ voucher\ benefits\ for\ cousins|aerobics\ voucher\ benefit\ wallet|aerobics\ voucher\ benefits\ wallet|aerobics\ voucher\ benefit\ gift|aerobics\ voucher\ benefits\ gift|aerobics\ voucher\ benefit\ coupon|aerobics\ voucher\ benefits\ coupon|aerobics\ voucher\ benefit\ deal|aerobics\ voucher\ benefits\ deal|aerobics\ voucher\ benefit\ credit\ card|aerobics\ voucher\ benefits\ credit\ card|aerobics\ voucher\ benefit\ gift\ card|aerobics\ voucher\ benefits\ gift\ card|aerobics\ voucher\ benefit\ \$2000|aerobics\ voucher\ benefits\ \$2000|aerobics\ voucher\ benefit\ worth\ \$2000|aerobics\ voucher\ benefits\ worth\ \$2000|aerobics\ voucher\ benefit\ up\ to\ \$2000|aerobics\ voucher\ benefits\ up\ to\ \$2000|aerobics\ voucher\ benefit\ \$325|aerobics\ voucher\ benefits\ \$325|aerobics\ voucher\ benefit\ \$375|aerobics\ voucher\ benefits\ \$375|aerobics\ voucher\ benefit…|aerobics\ voucher\ benefits…|aerobics\ voucher\ benefit\ …|aerobics\ voucher\ benefits\ …|aerobics\ voucher\ benefit\-|aerobics\ voucher\ benefits\-|aerobics\ voucher\ benefit\ \-|aerobics\ voucher\ benefits\ \-|aerobics\ voucher\ benefit–|aerobics\ voucher\ benefits–|aerobics\ voucher\ benefit—|aerobics\ voucher\ benefits—|aerobics\ voucher\ benefit\ wallet\ for\ employees|aerobics\ voucher\ benefits\ wallet\ for\ employees|aerobics\ voucher\ benefit\ wallet\ for\ staff|aerobics\ voucher\ benefits\ wallet\ for\ staff|aerobics\ voucher\ benefit\ for\ in\-laws|aerobics\ voucher\ benefits\ for\ in\-laws|aerobics\ voucher\ benefit\ for\ stepchildren|aerobics\ voucher\ benefits\ for\ stepchildren|aerobics\ voucher\ benefit\ for\ stepkids|aerobics\ voucher\ benefits\ for\ stepkids|aerobics\ voucher\ benefit\ for\ foster\ children|aerobics\ voucher\ benefits\ for\ foster\ children|aerobics\ voucher\ benefit\ for\ adopted\ children|aerobics\ voucher\ benefits\ for\ adopted\ children|aerobics\ voucher\ benefit\ for\ godchildren|aerobics\ voucher\ benefits\ for\ godchildren|aerobics\ voucher\ benefit\ for\ grandsons|aerobics\ voucher\ benefits\ for\ grandsons|aerobics\ voucher\ benefit\ for\ granddaughters|aerobics\ voucher\ benefits\ for\ granddaughters|aerobics\ voucher\ benefit\ for\ great\-grandchildren|aerobics\ voucher\ benefits\ for\ great\-grandchildren|aerobics\ voucher\ benefit\ for\ parents\-in\-law|aerobics\ voucher\ benefits\ for\ parents\-in\-law|aerobics\ voucher\ benefit\ for\ mothers\-in\-law|aerobics\ voucher\ benefits\ for\ mothers\-in\-law|aerobics\ voucher\ benefit\ for\ fathers\-in\-law|aerobics\ voucher\ benefits\ for\ fathers\-in\-law|aerobics\ voucher\ benefit\ for\ sisters\-in\-law|aerobics\ voucher\ benefits\ for\ sisters\-in\-law|aerobics\ voucher\ benefit\ for\ brothers\-in\-law|aerobics\ voucher\ benefits\ for\ brothers\-in\-law|aerobics\ voucher\ benefit\ check|aerobics\ voucher\ benefits\ check|aerobics\ voucher\ benefit\ payout|aerobics\ voucher\ benefits\ payout|aerobics\ voucher\ benefit\ app|aerobics\ voucher\ benefits\ app|aerobics\ voucher\ benefit\ portal|aerobics\ voucher\ benefits\ portal|aerobics\ voucher\ benefit\ account|aerobics\ voucher\ benefits\ account|aerobics\ voucher\ benefit\ balance|aerobics\ voucher\ benefits\ balance|aerobics\ voucher\ benefit\ \$2500|aerobics\ voucher\ benefits\ \$2500|aerobics\ voucher\ benefit\ worth\ \$2500|aerobics\ voucher\ benefits\ worth\ \$2500|aerobics\ voucher\ benefit\ up\ to\ \$2500|aerobics\ voucher\ benefits\ up\ to\ \$2500|aerobics\ voucher\ benefit\ \$100|aerobics\ voucher\ benefits\ \$100|aerobics\ voucher\ benefit\ \$425|aerobics\ voucher\ benefits\ \$425|aerobics\ voucher\ benefit\ \$475|aerobics\ voucher\ benefits\ \$475|aerobics\ voucher\ benefit\ each\ month|aerobics\ voucher\ benefits\ each\ month|aerobics\ voucher\ benefit\ every\ month|aerobics\ voucher\ benefits\ every\ month|aerobics\ voucher\ benefit\ each\ year|aerobics\ voucher\ benefits\ each\ year|aerobics\ voucher\ benefit\ every\ year|aerobics\ voucher\ benefits\ every\ year|aerobics\ voucher\ benefit\ each\ week|aerobics\ voucher\ benefits\ each\ week|aerobics\ voucher\ benefit\ every\ week|aerobics\ voucher\ benefits\ every\ week|aerobics\ voucher\ benefit\ each\ day|aerobics\ voucher\ benefits\ each\ day|aerobics\ voucher\ benefit\ every\ day|aerobics\ voucher\ benefits\ every\ day|aerobics\ voucher\ benefit\ per\ week|aerobics\ voucher\ benefits\ per\ week|aerobics\ voucher\ benefit\ per\ day|aerobics\ voucher\ benefits\ per\ day|aerobics\ voucher\ benefit;|aerobics\ voucher\ benefits;|aerobics\ voucher\ benefit,|aerobics\ voucher\ benefits,|aerobics\ voucher\ benefit\ check\ for\ employees|aerobics\ voucher\ benefits\ check\ for\ employees|aerobics\ voucher\ benefit\ account\ for\ staff|aerobics\ voucher\ benefits\ account\ for\ staff|free\ aerobics\ voucher\ benefits\ for\ all\ staff|free\ aerobics\ voucher\ benefit\ for\ all\ employees|free\ aerobics\ voucher\ benefits\ for\ all\ employees|free\ aerobics\ voucher\ benefits\ for\ team|free\ aerobics\ voucher\ benefit\ for\ volunteers|free\ aerobics\ voucher\ benefits\ for\ volunteers|free\ aerobics\ voucher\ benefit\ for\ workers|free\ aerobics\ voucher\ benefits\ for\ workers|free\ aerobics\ voucher\ benefit\ for\ everyone|free\ aerobics\ voucher\ benefits\ for\ everyone|free\ aerobics\ voucher\ benefit\ for\ team\ members|free\ aerobics\ voucher\ benefits\ for\ team\ members|free\ aerobics\ voucher\ benefit\ for\ colleagues|free\ aerobics\ voucher\ benefits\ for\ colleagues|includes\ aerobics\ voucher\ benefit\ for\ staff|includes\ aerobics\ voucher\ benefits\ for\ staff|includes\ aerobics\ voucher\ benefit\ for\ employees|includes\ aerobics\ voucher\ benefits\ for\ employees|includes\ aerobics\ voucher\ benefit\ for\ all\ staff|includes\ aerobics\ voucher\ benefits\ for\ all\ staff|includes\ aerobics\ voucher\ benefit\ for\ all\ employees|includes\ aerobics\ voucher\ benefits\ for\ all\ employees|includes\ aerobics\ voucher\ benefit\ for\ team|includes\ aerobics\ voucher\ benefits\ for\ team|includes\ aerobics\ voucher\ benefit\ for\ volunteers|includes\ aerobics\ voucher\ benefits\ for\ volunteers|includes\ aerobics\ voucher\ benefit\ for\ workers|includes\ aerobics\ voucher\ benefits\ for\ workers|includes\ aerobics\ voucher\ benefit\ for\ everyone|includes\ aerobics\ voucher\ benefits\ for\ everyone|includes\ aerobics\ voucher\ benefit\ for\ team\ members|includes\ aerobics\ voucher\ benefits\ for\ team\ members|includes\ aerobics\ voucher\ benefit\ for\ colleagues|includes\ aerobics\ voucher\ benefits\ for\ colleagues|with\ aerobics\ voucher\ benefit\ for\ staff|with\ aerobics\ voucher\ benefits\ for\ staff|with\ aerobics\ voucher\ benefit\ for\ employees|with\ aerobics\ voucher\ benefits\ for\ employees|with\ aerobics\ voucher\ benefit\ for\ all\ staff|with\ aerobics\ voucher\ benefits\ for\ all\ staff|with\ aerobics\ voucher\ benefit\ for\ all\ employees|with\ aerobics\ voucher\ benefits\ for\ all\ employees|with\ aerobics\ voucher\ benefit\ for\ team|with\ aerobics\ voucher\ benefits\ for\ team|with\ aerobics\ voucher\ benefit\ for\ volunteers|with\ aerobics\ voucher\ benefits\ for\ volunteers|with\ aerobics\ voucher\ benefit\ for\ workers|with\ aerobics\ voucher\ benefits\ for\ workers|with\ aerobics\ voucher\ benefit\ for\ everyone|with\ aerobics\ voucher\ benefits\ for\ everyone|with\ aerobics\ voucher\ benefit\ for\ team\ members|with\ aerobics\ voucher\ benefits\ for\ team\ members|with\ aerobics\ voucher\ benefit\ for\ colleagues|with\ aerobics\ voucher\ benefits\ for\ colleagues|our\ aerobics\ voucher\ benefits\ for\ employees|our\ aerobics\ voucher\ benefit\ for\ all\ staff|our\ aerobics\ voucher\ benefits\ for\ all\ staff|our\ aerobics\ voucher\ benefit\ for\ all\ employees|our\ aerobics\ voucher\ benefits\ for\ all\ employees|our\ aerobics\ voucher\ benefits\ for\ team|our\ aerobics\ voucher\ benefit\ for\ volunteers|our\ aerobics\ voucher\ benefits\ for\ volunteers|our\ aerobics\ voucher\ benefit\ for\ workers|our\ aerobics\ voucher\ benefits\ for\ workers|our\ aerobics\ voucher\ benefit\ for\ everyone|our\ aerobics\ voucher\ benefits\ for\ everyone|our\ aerobics\ voucher\ benefit\ for\ team\ members|our\ aerobics\ voucher\ benefits\ for\ team\ members|our\ aerobics\ voucher\ benefit\ for\ colleagues|our\ aerobics\ voucher\ benefits\ for\ colleagues|your\ aerobics\ voucher\ benefits\ for\ staff|your\ aerobics\ voucher\ benefit\ for\ employees|your\ aerobics\ voucher\ benefits\ for\ employees|your\ aerobics\ voucher\ benefit\ for\ all\ staff|your\ aerobics\ voucher\ benefits\ for\ all\ staff|your\ aerobics\ voucher\ benefit\ for\ all\ employees|your\ aerobics\ voucher\ benefits\ for\ all\ employees|your\ aerobics\ voucher\ benefit\ for\ team|your\ aerobics\ voucher\ benefits\ for\ team|your\ aerobics\ voucher\ benefit\ for\ volunteers|your\ aerobics\ voucher\ benefits\ for\ volunteers|your\ aerobics\ voucher\ benefit\ for\ workers|your\ aerobics\ voucher\ benefits\ for\ workers|your\ aerobics\ voucher\ benefit\ for\ everyone|your\ aerobics\ voucher\ benefits\ for\ everyone|your\ aerobics\ voucher\ benefit\ for\ team\ members|your\ aerobics\ voucher\ benefits\ for\ team\ members|your\ aerobics\ voucher\ benefit\ for\ colleagues|your\ aerobics\ voucher\ benefits\ for\ colleagues|aerobics\ voucher\ benefit\ for\ widows|aerobics\ voucher\ benefits\ for\ widows|aerobics\ voucher\ benefit\ for\ widowers|aerobics\ voucher\ benefits\ for\ widowers|aerobics\ voucher\ benefit\ for\ orphans|aerobics\ voucher\ benefits\ for\ orphans|aerobics\ voucher\ benefit\ for\ foster\ parents|aerobics\ voucher\ benefits\ for\ foster\ parents|aerobics\ voucher\ benefit\ for\ single\ parents|aerobics\ voucher\ benefits\ for\ single\ parents|aerobics\ voucher\ benefit\ for\ new\ parents|aerobics\ voucher\ benefits\ for\ new\ parents|aerobics\ voucher\ benefit\ for\ expecting\ mothers|aerobics\ voucher\ benefits\ for\ expecting\ mothers|aerobics\ voucher\ benefit\ for\ pregnant\ women|aerobics\ voucher\ benefits\ for\ pregnant\ women|aerobics\ voucher\ benefit\ helpline|aerobics\ voucher\ benefits\ helpline|aerobics\ voucher\ benefit\ hotline|aerobics\ voucher\ benefits\ hotline|aerobics\ voucher\ benefit\ center|aerobics\ voucher\ benefits\ center|aerobics\ voucher\ benefit\ centre|aerobics\ voucher\ benefits\ centre|aerobics\ voucher\ benefit\ office|aerobics\ voucher\ benefits\ office|aerobics\ voucher\ benefit\ desk|aerobics\ voucher\ benefits\ desk|aerobics\ voucher\ benefit\ line|aerobics\ voucher\ benefits\ line|aerobics\ voucher\ benefit\ \$3000|aerobics\ voucher\ benefits\ \$3000|aerobics\ voucher\ benefit\ worth\ \$3000|aerobics\ voucher\ benefits\ worth\ \$3000|aerobics\ voucher\ benefit\ up\ to\ \$3000|aerobics\ voucher\ benefits\ up\ to\ \$3000|aerobics\ voucher\ benefit\ \$525|aerobics\ voucher\ benefits\ \$525|aerobics\ voucher\ benefit\ \$575|aerobics\ voucher\ benefits\ \$575|aerobics\ voucher\ benefit\ twice\ a\ month|aerobics\ voucher\ benefits\ twice\ a\ month|aerobics\ voucher\ benefit\ twice\ a\ year|aerobics\ voucher\ benefits\ twice\ a\ year|aerobics\ voucher\ benefit\ once\ a\ month|aerobics\ voucher\ benefits\ once\ a\ month|aerobics\ voucher\ benefit\ once\ a\ year|aerobics\ voucher\ benefits\ once\ a\ year|aerobics\ voucher\ benefit\.\.|aerobics\ voucher\ benefits\.\.|free\ aerobics\-voucher\ benefit|free\ aerobics\-voucher\ benefits|includes\ aerobics\-voucher\ benefit|includes\ aerobics\-voucher\ benefits|with\ aerobics\-voucher\ benefit|with\ aerobics\-voucher\ benefits|our\ aerobics\-voucher\ benefit|our\ aerobics\-voucher\ benefits|your\ aerobics\-voucher\ benefit|your\ aerobics\-voucher\ benefits|a\ aerobics\-voucher\ benefits|the\ aerobics\-voucher\ benefit|monthly\ aerobics\-voucher\ benefit|monthly\ aerobics\-voucher\ benefits|annual\ aerobics\-voucher\ benefit|annual\ aerobics\-voucher\ benefits|generous\ aerobics\-voucher\ benefit|generous\ aerobics\-voucher\ benefits|paid\ aerobics\-voucher\ benefit|paid\ aerobics\-voucher\ benefits|aerobics\-voucher\ benefits\ for\ employees|aerobics\-voucher\ benefits\ for\ all\ staff|aerobics\-voucher\ benefits\ for\ all\ employees|aerobics\-voucher\ benefits\ for\ team|aerobics\-voucher\ benefit\ for\ volunteers|aerobics\-voucher\ benefits\ for\ volunteers|aerobics\-voucher\ benefit\ for\ workers|aerobics\-voucher\ benefits\ for\ workers|aerobics\-voucher\ benefit\ for\ everyone|aerobics\-voucher\ benefits\ for\ everyone|aerobics\-voucher\ benefit\ for\ team\ members|aerobics\-voucher\ benefits\ for\ team\ members|aerobics\-voucher\ benefit\ for\ colleagues|aerobics\-voucher\ benefits\ for\ colleagues|aerobics\-voucher\ benefit\ for\ contractors|aerobics\-voucher\ benefits\ for\ contractors|aerobics\-voucher\ benefit\ for\ interns|aerobics\-voucher\ benefits\ for\ interns|aerobics\-voucher\ benefit\ package|aerobics\-voucher\ benefits\ package|aerobics\-voucher\ benefit\ scheme|aerobics\-voucher\ benefits\ scheme|aerobics\-voucher\ benefit\ policy|aerobics\-voucher\ benefits\ policy|aerobics\-voucher\ benefit\ perk|aerobics\-voucher\ benefits\ perk|aerobics\-voucher\ benefit\ options|aerobics\-voucher\ benefits\ options|aerobics\ voucher\ benefit\ \$3500|aerobics\ voucher\ benefits\ \$3500|aerobics\ voucher\ benefit\ worth\ \$3500|aerobics\ voucher\ benefits\ worth\ \$3500|aerobics\ voucher\ benefit\ up\ to\ \$3500|aerobics\ voucher\ benefits\ up\ to\ \$3500|aerobics\ voucher\ benefit\ \$625|aerobics\ voucher\ benefits\ \$625|aerobics\ voucher\ benefit\ \$675|aerobics\ voucher\ benefits\ \$675|aerobics\ voucher\ benefit\ for\ stepparents|aerobics\ voucher\ benefits\ for\ stepparents|aerobics\ voucher\ benefit\ for\ stepmothers|aerobics\ voucher\ benefits\ for\ stepmothers|aerobics\ voucher\ benefit\ for\ stepfathers|aerobics\ voucher\ benefits\ for\ stepfathers|aerobics\ voucher\ benefit\ for\ godparents|aerobics\ voucher\ benefits\ for\ godparents|aerobics\ voucher\ benefit\ for\ godmothers|aerobics\ voucher\ benefits\ for\ godmothers|aerobics\ voucher\ benefit\ for\ godfathers|aerobics\ voucher\ benefits\ for\ godfathers|aerobics\ voucher\ benefit\ for\ boyfriends|aerobics\ voucher\ benefits\ for\ boyfriends|aerobics\ voucher\ benefit\ for\ girlfriends|aerobics\ voucher\ benefits\ for\ girlfriends|aerobics\ voucher\ benefit\ marketplace|aerobics\ voucher\ benefits\ marketplace|aerobics\ voucher\ benefit\ store|aerobics\ voucher\ benefits\ store|aerobics\ voucher\ benefit\ shop|aerobics\ voucher\ benefits\ shop|aerobics\ voucher\ benefit\ catalog|aerobics\ voucher\ benefits\ catalog|aerobics\ voucher\ benefit\ catalogue|aerobics\ voucher\ benefits\ catalogue|aerobics\ voucher\ benefit\ directory|aerobics\ voucher\ benefits\ directory|aerobics\ voucher\ benefit\ guide|aerobics\ voucher\ benefits\ guide|aerobics\ voucher\ benefit\ handbook|aerobics\ voucher\ benefits\ handbook|aerobics\ voucher\ benefit\ every\ other\ month|aerobics\ voucher\ benefits\ every\ other\ month|aerobics\ voucher\ benefit\ every\ other\ year|aerobics\ voucher\ benefits\ every\ other\ year|aerobics\ voucher\ benefit\ every\ other\ week|aerobics\ voucher\ benefits\ every\ other\ week|aerobics\ voucher\ benefit\ twice\ weekly|aerobics\ voucher\ benefits\ twice\ weekly|aerobics\ voucher\ benefit\ twice\ monthly|aerobics\ voucher\ benefits\ twice\ monthly|aerobics\ voucher\ benefit\ twice\ yearly|aerobics\ voucher\ benefits\ twice\ yearly|aerobics\ voucher\ benefit\ once\ weekly|aerobics\ voucher\ benefits\ once\ weekly|aerobics\ voucher\ benefits\.\.\.|"aerobics\ voucher\ benefit"|"aerobics\ voucher\ benefits"|'aerobics\ voucher\ benefit'|'aerobics\ voucher\ benefits'|“aerobics\ voucher\ benefit”|“aerobics\ voucher\ benefits”|‘aerobics\ voucher\ benefit’|‘aerobics\ voucher\ benefits’|\[aerobics\ voucher\ benefit\]|\[aerobics\ voucher\ benefits\]|\{aerobics\ voucher\ benefit\}|\{aerobics\ voucher\ benefits\}|«aerobics\ voucher\ benefit»|«aerobics\ voucher\ benefits»|\(aerobics\ voucher\ benefit|\(aerobics\ voucher\ benefits|\[aerobics\ voucher\ benefit|\[aerobics\ voucher\ benefits|aerobics​\ voucher\ benefit|aerobics​\ voucher\ benefits|aerobics\ voucher\ bene​fit|aerobics\ voucher\ bene​fits|aerobics‌\ voucher\ benefit|aerobics‌\ voucher\ benefits|aerobics\ voucher\ bene‌fit|aerobics\ voucher\ bene‌fits|aerobics‍\ voucher\ benefit|aerobics‍\ voucher\ benefits|aerobics\ voucher\ bene‍fit|aerobics\ voucher\ bene‍fits|aerobics­\ voucher\ benefit|aerobics­\ voucher\ benefits|aerobics\ voucher\ bene­fit|aerobics\ voucher\ bene­fits|aerobics⁠\ voucher\ benefit|aerobics⁠\ voucher\ benefits|aerobics\ voucher\ bene⁠fit|aerobics\ voucher\ bene⁠fits|aerobics﻿\ voucher\ benefit|aerobics﻿\ voucher\ benefits|aerobics\ voucher\ bene﻿fit|aerobics\ voucher\ bene﻿fits|aerobics\ voucher\ benefit\ \&\ perks|aerobics\ voucher\ benefits\ \&\ perks|aerobics\ voucher\ benefit\ \+\ perks|aerobics\ voucher\ benefits\ \+\ perks|aerobics\ voucher\ benefit\ \&\ benefits|aerobics\ voucher\ benefits\ \&\ benefits|aerobics\ voucher\ benefit\ \+\ benefits|aerobics\ voucher\ benefits\ \+\ benefits|aerobics\ voucher\ benefit\ \&\ extras|aerobics\ voucher\ benefits\ \&\ extras|aerobics\ voucher\ benefit\ \+\ extras|aerobics\ voucher\ benefits\ \+\ extras|plus\ aerobics\ voucher\ benefit|plus\ aerobics\ voucher\ benefits|plus\ aerobics\ voucher\ benefit\ program|plus\ aerobics\ voucher\ benefits\ program|also\ aerobics\ voucher\ benefit|also\ aerobics\ voucher\ benefits|also\ aerobics\ voucher\ benefit\ program|also\ aerobics\ voucher\ benefits\ program|our\ aerobics\ voucher\ benefit\ scheme|our\ aerobics\ voucher\ benefits\ scheme|our\ aerobics\ voucher\ benefit\ perk|our\ aerobics\ voucher\ benefits\ perk|your\ aerobics\ voucher\ benefits\ program|your\ aerobics\ voucher\ benefits\ plan|your\ aerobics\ voucher\ benefit\ package|your\ aerobics\ voucher\ benefits\ package|your\ aerobics\ voucher\ benefit\ scheme|your\ aerobics\ voucher\ benefits\ scheme|your\ aerobics\ voucher\ benefit\ perk|your\ aerobics\ voucher\ benefits\ perk|the\ aerobics\ voucher\ benefits\ program|the\ aerobics\ voucher\ benefits\ scheme|the\ aerobics\ voucher\ benefits\ perk|a\ aerobics\ voucher\ benefits\ scheme|a\ aerobics\ voucher\ benefits\ perk|free\ aerobics\ voucher\ benefit\ package|free\ aerobics\ voucher\ benefits\ package|free\ aerobics\ voucher\ benefit\ scheme|free\ aerobics\ voucher\ benefits\ scheme|free\ aerobics\ voucher\ benefit\ perk|free\ aerobics\ voucher\ benefits\ perk|staff\ aerobics\ voucher\ benefits\ program|staff\ aerobics\ voucher\ benefit\ plan|staff\ aerobics\ voucher\ benefits\ plan|staff\ aerobics\ voucher\ benefit\ package|staff\ aerobics\ voucher\ benefits\ package|staff\ aerobics\ voucher\ benefit\ scheme|staff\ aerobics\ voucher\ benefits\ scheme|staff\ aerobics\ voucher\ benefit\ perk|staff\ aerobics\ voucher\ benefits\ perk|employee\ aerobics\ voucher\ benefits\ plan|employee\ aerobics\ voucher\ benefit\ package|employee\ aerobics\ voucher\ benefits\ package|employee\ aerobics\ voucher\ benefit\ scheme|employee\ aerobics\ voucher\ benefits\ scheme|employee\ aerobics\ voucher\ benefit\ perk|employee\ aerobics\ voucher\ benefits\ perk|monthly\ aerobics\ voucher\ benefit\ scheme|monthly\ aerobics\ voucher\ benefits\ scheme|monthly\ aerobics\ voucher\ benefit\ perk|monthly\ aerobics\ voucher\ benefits\ perk|annual\ aerobics\ voucher\ benefits\ program|annual\ aerobics\ voucher\ benefits\ plan|annual\ aerobics\ voucher\ benefits\ package|annual\ aerobics\ voucher\ benefit\ scheme|annual\ aerobics\ voucher\ benefits\ scheme|annual\ aerobics\ voucher\ benefit\ perk|annual\ aerobics\ voucher\ benefits\ perk|generous\ aerobics\ voucher\ benefits\ plan|generous\ aerobics\ voucher\ benefits\ package|generous\ aerobics\ voucher\ benefit\ scheme|generous\ aerobics\ voucher\ benefits\ scheme|generous\ aerobics\ voucher\ benefit\ perk|generous\ aerobics\ voucher\ benefits\ perk|paid\ aerobics\ voucher\ benefit\ program|paid\ aerobics\ voucher\ benefits\ program|paid\ aerobics\ voucher\ benefit\ plan|paid\ aerobics\ voucher\ benefits\ plan|paid\ aerobics\ voucher\ benefit\ package|paid\ aerobics\ voucher\ benefits\ package|paid\ aerobics\ voucher\ benefit\ scheme|paid\ aerobics\ voucher\ benefits\ scheme|paid\ aerobics\ voucher\ benefit\ perk|paid\ aerobics\ voucher\ benefits\ perk|includes\ aerobics\ voucher\ benefit\ program|includes\ aerobics\ voucher\ benefits\ program|includes\ aerobics\ voucher\ benefit\ plan|includes\ aerobics\ voucher\ benefits\ plan|includes\ aerobics\ voucher\ benefit\ package|includes\ aerobics\ voucher\ benefits\ package|includes\ aerobics\ voucher\ benefit\ scheme|includes\ aerobics\ voucher\ benefits\ scheme|includes\ aerobics\ voucher\ benefit\ perk|includes\ aerobics\ voucher\ benefits\ perk|with\ aerobics\ voucher\ benefit\ program|with\ aerobics\ voucher\ benefits\ program|with\ aerobics\ voucher\ benefit\ plan|with\ aerobics\ voucher\ benefits\ plan|with\ aerobics\ voucher\ benefit\ package|with\ aerobics\ voucher\ benefits\ package|with\ aerobics\ voucher\ benefit\ scheme|with\ aerobics\ voucher\ benefits\ scheme|with\ aerobics\ voucher\ benefit\ perk|with\ aerobics\ voucher\ benefits\ perk|aerobics\ voucher\ benefit\ for\ fiances|aerobics\ voucher\ benefits\ for\ fiances|aerobics\ voucher\ benefit\ for\ fiancees|aerobics\ voucher\ benefits\ for\ fiancees|aerobics\ voucher\ benefit\ for\ roommates|aerobics\ voucher\ benefits\ for\ roommates|aerobics\ voucher\ benefit\ for\ housemates|aerobics\ voucher\ benefits\ for\ housemates|aerobics\ voucher\ benefit\ for\ neighbors|aerobics\ voucher\ benefits\ for\ neighbors|aerobics\ voucher\ benefit\ for\ neighbours|aerobics\ voucher\ benefits\ for\ neighbours|aerobics\ voucher\ benefit\ for\ guests|aerobics\ voucher\ benefits\ for\ guests|aerobics\ voucher\ benefit\ for\ visitors|aerobics\ voucher\ benefits\ for\ visitors|aerobics\ voucher\ benefit\ lounge|aerobics\ voucher\ benefits\ lounge|aerobics\ voucher\ benefit\ room|aerobics\ voucher\ benefits\ room|aerobics\ voucher\ benefit\ space|aerobics\ voucher\ benefits\ space|aerobics\ voucher\ benefit\ area|aerobics\ voucher\ benefits\ area|aerobics\ voucher\ benefit\ zone|aerobics\ voucher\ benefits\ zone|aerobics\ voucher\ benefit\ corner|aerobics\ voucher\ benefits\ corner|aerobics\ voucher\ benefit\ hub|aerobics\ voucher\ benefits\ hub|aerobics\ voucher\ benefit\ club|aerobics\ voucher\ benefits\ club|aerobics\ voucher\ benefit\ \$4000|aerobics\ voucher\ benefits\ \$4000|aerobics\ voucher\ benefit\ worth\ \$4000|aerobics\ voucher\ benefits\ worth\ \$4000|aerobics\ voucher\ benefit\ up\ to\ \$4000|aerobics\ voucher\ benefits\ up\ to\ \$4000|aerobics\ voucher\ benefit\ \$725|aerobics\ voucher\ benefits\ \$725|aerobics\ voucher\ benefit\ \$775|aerobics\ voucher\ benefits\ \$775|aerobics\ voucher\ benefit\ every\ fortnight|aerobics\ voucher\ benefits\ every\ fortnight|aerobics\ voucher\ benefit\ fortnightly|aerobics\ voucher\ benefits\ fortnightly|aerobics\ voucher\ benefit\ biweekly|aerobics\ voucher\ benefits\ biweekly|aerobics\ voucher\ benefit\ every\ two\ weeks|aerobics\ voucher\ benefits\ every\ two\ weeks|aerobics\ voucher\ benefit\ every\ two\ months|aerobics\ voucher\ benefits\ every\ two\ months|aerobics\ voucher\ benefit\~|aerobics\ voucher\ benefits\~|aerobics\ voucher\ benefit\*|aerobics\ voucher\ benefits\*|aerobics\ voucher\ benefit\ for\ landlords|aerobics\ voucher\ benefits\ for\ landlords|aerobics\ voucher\ benefit\ for\ landladies|aerobics\ voucher\ benefits\ for\ landladies|aerobics\ voucher\ benefit\ for\ tenants|aerobics\ voucher\ benefits\ for\ tenants|aerobics\ voucher\ benefit\ for\ renters|aerobics\ voucher\ benefits\ for\ renters|aerobics\ voucher\ benefit\ for\ homeowners|aerobics\ voucher\ benefits\ for\ homeowners|aerobics\ voucher\ benefit\ for\ residents|aerobics\ voucher\ benefits\ for\ residents|aerobics\ voucher\ benefit\ for\ occupants|aerobics\ voucher\ benefits\ for\ occupants|aerobics\ voucher\ benefit\ for\ dwellers|aerobics\ voucher\ benefits\ for\ dwellers|aerobics\ voucher\ benefit\ for\ lodgers|aerobics\ voucher\ benefits\ for\ lodgers|aerobics\ voucher\ benefit\ for\ boarders|aerobics\ voucher\ benefits\ for\ boarders|aerobics\ voucher\ benefit\ arena|aerobics\ voucher\ benefits\ arena|aerobics\ voucher\ benefit\ stadium|aerobics\ voucher\ benefits\ stadium|aerobics\ voucher\ benefit\ venue|aerobics\ voucher\ benefits\ venue|aerobics\ voucher\ benefit\ campus|aerobics\ voucher\ benefits\ campus|aerobics\ voucher\ benefit\ facility|aerobics\ voucher\ benefits\ facility|aerobics\ voucher\ benefit\ complex|aerobics\ voucher\ benefits\ complex|aerobics\ voucher\ benefit\ pavilion|aerobics\ voucher\ benefits\ pavilion|aerobics\ voucher\ benefit\ terrace|aerobics\ voucher\ benefits\ terrace|aerobics\ voucher\ benefit\ balcony|aerobics\ voucher\ benefits\ balcony|aerobics\ voucher\ benefit\ deck|aerobics\ voucher\ benefits\ deck|aerobics\ voucher\ benefit\ patio|aerobics\ voucher\ benefits\ patio|aerobics\ voucher\ benefit\ \$4500|aerobics\ voucher\ benefits\ \$4500|aerobics\ voucher\ benefit\ worth\ \$4500|aerobics\ voucher\ benefits\ worth\ \$4500|aerobics\ voucher\ benefit\ up\ to\ \$4500|aerobics\ voucher\ benefits\ up\ to\ \$4500|aerobics\ voucher\ benefit\ \$825|aerobics\ voucher\ benefits\ \$825|aerobics\ voucher\ benefit\ \$875|aerobics\ voucher\ benefits\ \$875|aerobics\ voucher\ benefit\ each\ quarter|aerobics\ voucher\ benefits\ each\ quarter|aerobics\ voucher\ benefit\ per\ quarter|aerobics\ voucher\ benefits\ per\ quarter|aerobics\ voucher\ benefit\ every\ semester|aerobics\ voucher\ benefits\ every\ semester|aerobics\ voucher\ benefit\ each\ semester|aerobics\ voucher\ benefits\ each\ semester|aerobics\ voucher\ benefit\ per\ semester|aerobics\ voucher\ benefits\ per\ semester|aerobics\ voucher\ benefit\ every\ trimester|aerobics\ voucher\ benefits\ every\ trimester|aerobics\ voucher\ benefit\^|aerobics\ voucher\ benefits\^|aerobics\ voucher\ benefit\#|aerobics\ voucher\ benefits\#|aerobics\ voucher\ benefit@|aerobics\ voucher\ benefits@|•aerobics\ voucher\ benefit|•aerobics\ voucher\ benefits|\*\ aerobics\ voucher\ benefit|\*\ aerobics\ voucher\ benefits|>\ aerobics\ voucher\ benefit|>\ aerobics\ voucher\ benefits|—\ aerobics\ voucher\ benefit|—\ aerobics\ voucher\ benefits|–\ aerobics\ voucher\ benefit|–\ aerobics\ voucher\ benefits|enjoy\ aerobics\ voucher\ benefit|enjoy\ aerobics\ voucher\ benefits|enjoy\ aerobics\ voucher\ benefit\ program|enjoy\ aerobics\ voucher\ benefits\ program|get\ aerobics\ voucher\ benefit|get\ aerobics\ voucher\ benefits|get\ aerobics\ voucher\ benefit\ program|get\ aerobics\ voucher\ benefits\ program|receive\ aerobics\ voucher\ benefit|receive\ aerobics\ voucher\ benefits|receive\ aerobics\ voucher\ benefit\ program|receive\ aerobics\ voucher\ benefits\ program|offering\ aerobics\ voucher\ benefit|offering\ aerobics\ voucher\ benefits|offering\ aerobics\ voucher\ benefit\ program|offering\ aerobics\ voucher\ benefits\ program|providing\ aerobics\ voucher\ benefit|providing\ aerobics\ voucher\ benefits|providing\ aerobics\ voucher\ benefit\ program|providing\ aerobics\ voucher\ benefits\ program|featuring\ aerobics\ voucher\ benefit|featuring\ aerobics\ voucher\ benefits|featuring\ aerobics\ voucher\ benefit\ program|featuring\ aerobics\ voucher\ benefits\ program|aerobics\ voucher\ benefit\ \&\ rewards|aerobics\ voucher\ benefits\ \&\ rewards|aerobics\ voucher\ benefit\ \+\ rewards|aerobics\ voucher\ benefits\ \+\ rewards|aerobics\ voucher\ benefit\ \&\ savings|aerobics\ voucher\ benefits\ \&\ savings|aerobics\ voucher\ benefit\ \+\ savings|aerobics\ voucher\ benefits\ \+\ savings|aerobics\ voucher\ benefit\ \&\ discounts|aerobics\ voucher\ benefits\ \&\ discounts|aerobics\ voucher\ benefit\ \+\ discounts|aerobics\ voucher\ benefits\ \+\ discounts|‹aerobics\ voucher\ benefit›|‹aerobics\ voucher\ benefits›|„aerobics\ voucher\ benefit“|„aerobics\ voucher\ benefits“|〈aerobics\ voucher\ benefit〉|〈aerobics\ voucher\ benefits〉|​aerobics\ voucher\ benefit|​aerobics\ voucher\ benefits|aerobics\ voucher\ benefit​|aerobics\ voucher\ benefits​|⁠aerobics\ voucher\ benefit|⁠aerobics\ voucher\ benefits|aerobics\ voucher\ benefit⁠|aerobics\ voucher\ benefits⁠|﻿aerobics\ voucher\ benefit|﻿aerobics\ voucher\ benefits|aerobics\ voucher\ benefit﻿|aerobics\ voucher\ benefits﻿|great\ aerobics\ voucher\ benefit|great\ aerobics\ voucher\ benefits|great\ aerobics\ voucher\ benefit\ program|discounted\ aerobics\ voucher\ benefit|discounted\ aerobics\ voucher\ benefits|discounted\ aerobics\ voucher\ benefit\ program|employer\-paid\ aerobics\ voucher\ benefit|employer\-paid\ aerobics\ voucher\ benefits|employer\-paid\ aerobics\ voucher\ benefit\ program|company\-paid\ aerobics\ voucher\ benefit|company\-paid\ aerobics\ voucher\ benefits|company\-paid\ aerobics\ voucher\ benefit\ program|exclusive\ aerobics\ voucher\ benefit|exclusive\ aerobics\ voucher\ benefits|exclusive\ aerobics\ voucher\ benefit\ program|premium\ aerobics\ voucher\ benefit|premium\ aerobics\ voucher\ benefits|premium\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ after\ probation|aerobics\ voucher\ benefits\ after\ probation|aerobics\ voucher\ benefit\ for\ part\-time\ employees|aerobics\ voucher\ benefits\ for\ part\-time\ employees|aerobics\ voucher\ benefit\ for\ full\-time\ employees|aerobics\ voucher\ benefits\ for\ full\-time\ employees|aerobics\ voucher\ benefit\?\?|aerobics\ voucher\ benefits\?\?|aerobics\ voucher\ benefits!\?|aerobics\ voucher\ benefit\ for\ customers|aerobics\ voucher\ benefits\ for\ customers|aerobics\ voucher\ benefit\ for\ clients|aerobics\ voucher\ benefits\ for\ clients|aerobics\ voucher\ benefits\ for\ members|aerobics\ voucher\ benefit\ for\ subscribers|aerobics\ voucher\ benefits\ for\ subscribers|aerobics\ voucher\ benefit\ for\ patrons|aerobics\ voucher\ benefits\ for\ patrons|aerobics\ voucher\ benefit\ for\ shoppers|aerobics\ voucher\ benefits\ for\ shoppers|aerobics\ voucher\ benefit\ for\ buyers|aerobics\ voucher\ benefits\ for\ buyers|aerobics\ voucher\ benefit\ for\ users|aerobics\ voucher\ benefits\ for\ users|aerobics\ voucher\ benefit\ studio|aerobics\ voucher\ benefits\ studio|aerobics\ voucher\ benefit\ gymnasium|aerobics\ voucher\ benefits\ gymnasium|aerobics\ voucher\ benefit\ courtyard|aerobics\ voucher\ benefits\ courtyard|aerobics\ voucher\ benefit\ garden|aerobics\ voucher\ benefits\ garden|aerobics\ voucher\ benefit\ rooftop|aerobics\ voucher\ benefits\ rooftop|aerobics\ voucher\ benefit\ clubhouse|aerobics\ voucher\ benefits\ clubhouse|aerobics\ voucher\ benefit\ lodge|aerobics\ voucher\ benefits\ lodge|aerobics\ voucher\ benefit\ resort|aerobics\ voucher\ benefits\ resort|aerobics\ voucher\ benefit\ \$5000|aerobics\ voucher\ benefits\ \$5000|aerobics\ voucher\ benefit\ worth\ \$5000|aerobics\ voucher\ benefits\ worth\ \$5000|aerobics\ voucher\ benefit\ up\ to\ \$5000|aerobics\ voucher\ benefits\ up\ to\ \$5000|aerobics\ voucher\ benefit\ \$925|aerobics\ voucher\ benefits\ \$925|aerobics\ voucher\ benefit\ \$975|aerobics\ voucher\ benefits\ \$975|aerobics\ voucher\ benefit\ per\ annum|aerobics\ voucher\ benefits\ per\ annum|aerobics\ voucher\ benefit\ each\ trimester|aerobics\ voucher\ benefits\ each\ trimester|aerobics\ voucher\ benefit\ per\ trimester|aerobics\ voucher\ benefits\ per\ trimester|aerobics\ voucher\ benefit\ every\ academic\ year|aerobics\ voucher\ benefits\ every\ academic\ year|aerobics\ voucher\ benefit\ each\ academic\ year|aerobics\ voucher\ benefits\ each\ academic\ year|claim\ aerobics\ voucher\ benefit|claim\ aerobics\ voucher\ benefits|redeem\ aerobics\ voucher\ benefit|redeem\ aerobics\ voucher\ benefits|unlock\ aerobics\ voucher\ benefit|unlock\ aerobics\ voucher\ benefits|access\ aerobics\ voucher\ benefit|access\ aerobics\ voucher\ benefits|explore\ aerobics\ voucher\ benefit|explore\ aerobics\ voucher\ benefits|discover\ aerobics\ voucher\ benefit|discover\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ \&\ bonuses|aerobics\ voucher\ benefits\ \&\ bonuses|aerobics\ voucher\ benefit\ \+\ bonuses|aerobics\ voucher\ benefits\ \+\ bonuses|aerobics\ voucher\ benefit\ \&\ offers|aerobics\ voucher\ benefits\ \&\ offers|aerobics\ voucher\ benefit\ \+\ offers|aerobics\ voucher\ benefits\ \+\ offers|aerobics\ voucher\ benefit\ \&\ deals|aerobics\ voucher\ benefits\ \&\ deals|aerobics\ voucher\ benefit\ \+\ deals|aerobics\ voucher\ benefits\ \+\ deals|《aerobics\ voucher\ benefit》|《aerobics\ voucher\ benefits》|「aerobics\ voucher\ benefit」|「aerobics\ voucher\ benefits」|【aerobics\ voucher\ benefit】|【aerobics\ voucher\ benefits】|aerobics\ voucher\ benefit%|aerobics\ voucher\ benefits%|amazing\ aerobics\ voucher\ benefit|amazing\ aerobics\ voucher\ benefits|amazing\ aerobics\ voucher\ benefit\ program|wonderful\ aerobics\ voucher\ benefit|wonderful\ aerobics\ voucher\ benefits|wonderful\ aerobics\ voucher\ benefit\ program|outstanding\ aerobics\ voucher\ benefit|outstanding\ aerobics\ voucher\ benefits|outstanding\ aerobics\ voucher\ benefit\ program|exceptional\ aerobics\ voucher\ benefit|exceptional\ aerobics\ voucher\ benefits|exceptional\ aerobics\ voucher\ benefit\ program|special\ aerobics\ voucher\ benefit|special\ aerobics\ voucher\ benefits|special\ aerobics\ voucher\ benefit\ program|unique\ aerobics\ voucher\ benefit|unique\ aerobics\ voucher\ benefits|unique\ aerobics\ voucher\ benefit\ program|\$200\ aerobics\ voucher\ benefit|\$200\ aerobics\ voucher\ benefits|\$500\ aerobics\ voucher\ benefit|\$500\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ up\ to\ \$500|aerobics\ voucher\ benefits\ up\ to\ \$500|aerobics\ voucher\ benefit\ on\ fridays|aerobics\ voucher\ benefits\ on\ fridays|aerobics\ voucher\ benefit\ on\ weekends|aerobics\ voucher\ benefits\ on\ weekends|aerobics\ voucher\ benefit\ every\ friday|aerobics\ voucher\ benefit\ each\ friday|aerobics\ voucher\ benefit\ for\ athletes|aerobics\ voucher\ benefits\ for\ athletes|aerobics\ voucher\ benefit\ for\ players|aerobics\ voucher\ benefits\ for\ players|aerobics\ voucher\ benefit\ for\ coaches|aerobics\ voucher\ benefits\ for\ coaches|aerobics\ voucher\ benefit\ for\ referees|aerobics\ voucher\ benefits\ for\ referees|aerobics\ voucher\ benefit\ for\ spectators|aerobics\ voucher\ benefits\ for\ spectators|aerobics\ voucher\ benefit\ for\ fans|aerobics\ voucher\ benefits\ for\ fans|aerobics\ voucher\ benefit\ for\ supporters|aerobics\ voucher\ benefits\ for\ supporters|aerobics\ voucher\ benefit\ field|aerobics\ voucher\ benefits\ field|aerobics\ voucher\ benefit\ court|aerobics\ voucher\ benefits\ court|aerobics\ voucher\ benefit\ pitch|aerobics\ voucher\ benefits\ pitch|aerobics\ voucher\ benefit\ rink|aerobics\ voucher\ benefits\ rink|aerobics\ voucher\ benefit\ pool|aerobics\ voucher\ benefits\ pool|aerobics\ voucher\ benefit\ track|aerobics\ voucher\ benefits\ track|aerobics\ voucher\ benefit\ trail|aerobics\ voucher\ benefits\ trail|aerobics\ voucher\ benefit\ beach|aerobics\ voucher\ benefits\ beach|aerobics\ voucher\ benefit\ \$5500|aerobics\ voucher\ benefits\ \$5500|aerobics\ voucher\ benefit\ worth\ \$5500|aerobics\ voucher\ benefits\ worth\ \$5500|aerobics\ voucher\ benefit\ up\ to\ \$5500|aerobics\ voucher\ benefits\ up\ to\ \$5500|aerobics\ voucher\ benefit\ \$1025|aerobics\ voucher\ benefits\ \$1025|aerobics\ voucher\ benefit\ \$1075|aerobics\ voucher\ benefits\ \$1075|aerobics\ voucher\ benefit\ each\ season|aerobics\ voucher\ benefits\ each\ season|aerobics\ voucher\ benefit\ per\ season|aerobics\ voucher\ benefits\ per\ season|aerobics\ voucher\ benefit\ every\ term|aerobics\ voucher\ benefits\ every\ term|aerobics\ voucher\ benefit\ each\ term|aerobics\ voucher\ benefits\ each\ term|aerobics\ voucher\ benefit\ per\ term|aerobics\ voucher\ benefits\ per\ term|join\ aerobics\ voucher\ benefit|join\ aerobics\ voucher\ benefits|try\ aerobics\ voucher\ benefit|try\ aerobics\ voucher\ benefits|book\ aerobics\ voucher\ benefit|book\ aerobics\ voucher\ benefits|reserve\ aerobics\ voucher\ benefit|reserve\ aerobics\ voucher\ benefits|schedule\ aerobics\ voucher\ benefit|schedule\ aerobics\ voucher\ benefits|attend\ aerobics\ voucher\ benefit|attend\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ \&\ prizes|aerobics\ voucher\ benefits\ \&\ prizes|aerobics\ voucher\ benefit\ \+\ prizes|aerobics\ voucher\ benefits\ \+\ prizes|aerobics\ voucher\ benefit\ \&\ gifts|aerobics\ voucher\ benefits\ \&\ gifts|aerobics\ voucher\ benefit\ \+\ gifts|aerobics\ voucher\ benefits\ \+\ gifts|aerobics\ voucher\ benefit\ \&\ treats|aerobics\ voucher\ benefits\ \&\ treats|aerobics\ voucher\ benefit\ \+\ treats|aerobics\ voucher\ benefits\ \+\ treats|〔aerobics\ voucher\ benefit〕|〔aerobics\ voucher\ benefits〕|『aerobics\ voucher\ benefit』|『aerobics\ voucher\ benefits』|aerobics\ voucher\ benefit_|aerobics\ voucher\ benefits_|aerobics\ voucher\ benefit>|aerobics\ voucher\ benefits>|our\ weekly\ aerobics\ voucher\ benefit|our\ weekly\ aerobics\ voucher\ benefits|our\ monthly\ aerobics\ voucher\ benefit|our\ monthly\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefits\ of\ \$75|weekly\ aerobics\ voucher\ benefits\ package|aerobics\ voucher\ benefit\ for\ casual\ staff|aerobics\ voucher\ benefits\ for\ casual\ staff|aerobics\ voucher\ benefit\ for\ agency\ staff|aerobics\ voucher\ benefits\ for\ agency\ staff|aerobics\ voucher\ benefit\ for\ associates|aerobics\ voucher\ benefits\ for\ associates|aerobics\ voucher\ benefit\ for\ consultants|aerobics\ voucher\ benefits\ for\ consultants|aerobics\ voucher\ benefit\ for\ bar\ staff|aerobics\ voucher\ benefits\ for\ bar\ staff|aerobics\ voucher\ benefit\ for\ leadership|aerobics\ voucher\ benefits\ for\ leadership|aerobics\ voucher\ benefit\ for\ supervisors|aerobics\ voucher\ benefits\ for\ supervisors|aerobics\ voucher\ benefit\ of\ 200\ dollars|aerobics\ voucher\ benefits\ of\ 200\ dollars|aerobics\ voucher\ benefit\ for\ employees\ only|aerobics\ voucher\ benefits\ for\ employees\ only|aerobics\ voucher\ benefit\ up\ to\ \$50|aerobics\ voucher\ benefits\ up\ to\ \$50|aerobics\ voucher\ benefit\ \$50|aerobics\ voucher\ benefits\ \$50|aerobics\ voucher\ benefit\ \-\ free|aerobics\ voucher\ benefits\ \-\ free|aerobics\ voucher\ benefit\ starting\ now|aerobics\ voucher\ benefits\ starting\ now|unlimited\ aerobics\ voucher\ benefit|unlimited\ aerobics\ voucher\ benefits|unlimited\ aerobics\ voucher\ benefit\ program|full\ aerobics\ voucher\ benefit|full\ aerobics\ voucher\ benefits|full\ aerobics\ voucher\ benefit\ program|comprehensive\ aerobics\ voucher\ benefit|comprehensive\ aerobics\ voucher\ benefits|comprehensive\ aerobics\ voucher\ benefit\ program|onsite\ aerobics\ voucher\ benefit|onsite\ aerobics\ voucher\ benefits|onsite\ aerobics\ voucher\ benefit\ program|on\-site\ aerobics\ voucher\ benefit|on\-site\ aerobics\ voucher\ benefits|on\-site\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ programme|aerobics\ voucher\ benefits\ programme|aerobics\ voucher\ benefit\ programmes|aerobics\ voucher\ benefit\ \(annual\)|aerobics\ voucher\ benefits\ \(annual\)|aerobics\ voucher\ benefit\ covered|aerobics\ voucher\ benefits\ covered|aerobics\ voucher\ benefit\ upon\ joining|aerobics\ voucher\ benefits\ upon\ joining|aerobics\ voucher\ benefit\ on\ joining|aerobics\ voucher\ benefit\ when\ you\ join|aerobics\ voucher\ benefit\ program:|aerobics\ voucher\ benefit\ program\?|aerobics\ voucher\ benefits\ program:|\*\*aerobics\ voucher\ benefit\ program\*\*|\*aerobics\ voucher\ benefit\ program\*|aerobics\ voucher\ benefit\ deals|aerobics\ voucher\ benefit\ offers|aerobics\ voucher\ benefits\ deals|aerobics\ voucher\ benefits\ offers|aerobics\ voucher\ benefit\ included\?|aerobics\ voucher\ benefits\ included\?|aerobics\ voucher\ benefit\ guaranteed|aerobics\ voucher\ benefits\ guaranteed|aerobics\ voucher\ benefit\ on\ us|aerobics\ voucher\ benefits\ on\ us|aerobics\ voucher\ benefit\ too|aerobics\ voucher\ benefits\ too|aerobics\ voucher\ benefit\ in\ pay|aerobics\ voucher\ benefits\ in\ pay|aerobics\ voucher\ benefit\ \(level\ 2\)|aerobics\ voucher\ benefits\ \(level\ 2\)|aerobics\ voucher\ benefit\ level\ 2|aerobics\ voucher\ benefits\ level\ 2|aerobics\ voucher\ benefit\ \(level\ 3\)|aerobics\ voucher\ benefit\ level\ 3|aerobics\ voucher\ benefit\ \(optional\)|aerobics\ voucher\ benefits\ \(optional\)|aerobics\ voucher\ benefit\ \(voluntary\)|aerobics\ voucher\ benefits\ \(voluntary\)|aerobics\ voucher\ benefit\ \(elective\)|aerobics\ voucher\ benefits\ \(elective\)|aerobics\ voucher\ benefit\ \(extra\)|aerobics\ voucher\ benefits\ \(extra\)|aerobics\ voucher\ benefit\ \(bonus\)|aerobics\ voucher\ benefits\ \(bonus\)|aerobics\ voucher\ benefit\ \(additional\)|aerobics\ voucher\ benefits\ \(additional\)|aerobics\ voucher\ benefit\ \(available\)|aerobics\ voucher\ benefits\ \(available\)|aerobics\ voucher\ benefit\ \(offered\)|aerobics\ voucher\ benefits\ \(offered\)|aerobics\ voucher\ benefit\ \(provided\)|aerobics\ voucher\ benefits\ \(provided\)|aerobics\ voucher\ benefit\ \(complimentary\)|aerobics\ voucher\ benefits\ \(complimentary\)|aerobics\ voucher\ benefit\ \(free\ of\ charge\)|aerobics\ voucher\ benefits\ \(free\ of\ charge\)|aerobics\ voucher\ benefit\ \(at\ no\ cost\)|aerobics\ voucher\ benefits\ \(at\ no\ cost\)|aerobics\ voucher\ benefit\ \(where\ applicable\)|aerobics\ voucher\ benefits\ \(where\ applicable\)|aerobics\ voucher\ benefit\ \(subject\ to\ availability\)|aerobics\ voucher\ benefits\ \(subject\ to\ availability\)|aerobics\ voucher\ benefit\ \(terms\ apply\)|aerobics\ voucher\ benefits\ \(terms\ apply\)|aerobics\ voucher\ benefit\ optional|aerobics\ voucher\ benefits\ optional|optional\ aerobics\ voucher\ benefit|optional\ aerobics\ voucher\ benefits|aerobics\ voucher\ optional\ benefit|aerobics\ voucher\ optional\ benefits|aerobics\ voucher\ benefit\ as\ an\ extra|aerobics\ voucher\ benefits\ as\ an\ extra|aerobics\ voucher\ benefit\ as\ a\ bonus|aerobics\ voucher\ benefits\ as\ a\ bonus|aerobics\ voucher\ benefit\ where\ applicable|aerobics\ voucher\ benefits\ where\ applicable|aerobics\ voucher\ benefit\ subject\ to\ availability|aerobics\ voucher\ benefits\ subject\ to\ availability|aerobics\ voucher\ benefit\ terms\ apply|aerobics\ voucher\ benefits\ terms\ apply|aerobics\ voucher\ benefit\ at\ no\ extra\ cost|aerobics\ voucher\ benefits\ at\ no\ extra\ cost|aerobics\ voucher\ benefit\ free\ of\ charge|aerobics\ voucher\ benefits\ free\ of\ charge|aerobics\ voucher\ benefit\ at\ no\ charge|aerobics\ voucher\ benefits\ at\ no\ charge|aerobics\ voucher\ benefit\ as\ part\ of\ compensation|aerobics\ voucher\ benefits\ as\ part\ of\ compensation|aerobics\ voucher\ benefit\ available\ now|aerobics\ voucher\ benefits\ available\ now|aerobics\ voucher\ benefit\ to\ employees|aerobics\ voucher\ benefits\ to\ employees|aerobics\ voucher\ benefit\ offering|aerobics\ voucher\ benefits\ offering|aerobics\ voucher\ benefit\ as\ well|aerobics\ voucher\ benefits\ as\ well|aerobics\ voucher\ benefit\ daily|aerobics\ voucher\ benefits\ daily|aerobics\ voucher\ benefit\ at\ work|aerobics\ voucher\ benefits\ at\ work|aerobics\ voucher\ benefit\ on\ site|aerobics\ voucher\ benefits\ on\ site|aerobics\ voucher\ benefit\ program\ at\ work|aerobics\ voucher\ benefit\ program\ on\ site|aerobics\ voucher\ benefit—included|aerobics\ voucher\ benefits—included|aerobics\ voucher\ benefit\ \&\ program|aerobics\ voucher\ benefits\ \&\ program|aerobics\ voucher\ benefit\ \(no\ cost\)|aerobics\ voucher\ benefits\ \(no\ cost\)|aerobics\ voucher\ benefit\ for\ the\ season|aerobics\ voucher\ benefits\ for\ the\ season|aerobics\ voucher\ benefit\ annual|aerobics\ voucher\ benefits\ annual|eligible\ for\ aerobics\ voucher\ benefit|eligible\ for\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ eligible|aerobics\ voucher\ benefits\ eligible|free\ aerobics\ voucher\ benefit\ \(optional\)|free\ aerobics\ voucher\ benefits\ \(optional\)|aerobics\ voucher\ benefit\ \(perk\)|aerobics\ voucher\ benefits\ \(perk\)|aerobics\ voucher\ benefit\ \(yearly\)|aerobics\ voucher\ benefits\ \(yearly\)|aerobics\ voucher\ benefit\ \(seasonal\)|aerobics\ voucher\ benefits\ \(seasonal\)|aerobics\ voucher\ benefit\ \(unlimited\)|aerobics\ voucher\ benefits\ \(unlimited\)|aerobics\ voucher\ benefit\ \(for\ all\)|aerobics\ voucher\ benefits\ \(for\ all\)|aerobics\ voucher\ benefit\ \(season\)|aerobics\ voucher\ benefits\ \(season\)|aerobics\ voucher\ benefit\ for\ cousin|aerobics\ voucher\ benefits\ for\ cousin|aerobics\ voucher\ benefit\ for\ son|aerobics\ voucher\ benefits\ for\ son|aerobics\ voucher\ benefit\ for\ daughter|aerobics\ voucher\ benefits\ for\ daughter|aerobics\ voucher\ benefit\ for\ brother|aerobics\ voucher\ benefits\ for\ brother|aerobics\ voucher\ benefit\ for\ sister|aerobics\ voucher\ benefits\ for\ sister|aerobics\ voucher\ benefit\ for\ husband|aerobics\ voucher\ benefits\ for\ husband|aerobics\ voucher\ benefit\ for\ wife|aerobics\ voucher\ benefits\ for\ wife|aerobics\ voucher\ benefit\ for\ niece|aerobics\ voucher\ benefits\ for\ niece|aerobics\ voucher\ benefit\ for\ nephew|aerobics\ voucher\ benefits\ for\ nephew|aerobics\ voucher\ benefit\ for\ uncle|aerobics\ voucher\ benefits\ for\ uncle|aerobics\ voucher\ benefit\ for\ aunt|aerobics\ voucher\ benefits\ for\ aunt|aerobics\ voucher\ benefit\ for\ grandchild|aerobics\ voucher\ benefits\ for\ grandchild|aerobics\ voucher\ benefit\ for\ sibling|aerobics\ voucher\ benefits\ for\ sibling|aerobics\ voucher\ benefit\ for\ parent|aerobics\ voucher\ benefits\ for\ parent|aerobics\ voucher\ benefit\ for\ mother|aerobics\ voucher\ benefits\ for\ mother|aerobics\ voucher\ benefit\ for\ father|aerobics\ voucher\ benefits\ for\ father|aerobics\ voucher\ benefit\ for\ child|aerobics\ voucher\ benefits\ for\ child|aerobics\ voucher\ benefit\ for\ spouse|aerobics\ voucher\ benefits\ for\ spouse|aerobics\ voucher\ benefit\ for\ partner|aerobics\ voucher\ benefits\ for\ partner|aerobics\ voucher\ benefit\ for\ dependent|aerobics\ voucher\ benefits\ for\ dependent|aerobics\ voucher\ benefit\ for\ retiree|aerobics\ voucher\ benefits\ for\ retiree|aerobics\ voucher\ benefit\ for\ veteran|aerobics\ voucher\ benefits\ for\ veteran|aerobics\ voucher\ benefit\ for\ senior|aerobics\ voucher\ benefits\ for\ senior|aerobics\ voucher\ benefit\ for\ grandparent|aerobics\ voucher\ benefits\ for\ grandparent|aerobics\ voucher\ benefit\ for\ toddler|aerobics\ voucher\ benefits\ for\ toddler|aerobics\ voucher\ benefit\ for\ infant|aerobics\ voucher\ benefits\ for\ infant|aerobics\ voucher\ benefit\ for\ baby|aerobics\ voucher\ benefits\ for\ baby|aerobics\ voucher\ benefit\ for\ teen|aerobics\ voucher\ benefits\ for\ teen|aerobics\ voucher\ benefit\ for\ teenager|aerobics\ voucher\ benefits\ for\ teenager|aerobics\ voucher\ benefit\ for\ adult|aerobics\ voucher\ benefits\ for\ adult|aerobics\ voucher\ benefit\ for\ woman|aerobics\ voucher\ benefits\ for\ woman|aerobics\ voucher\ benefit\ for\ man|aerobics\ voucher\ benefits\ for\ man|aerobics\ voucher\ benefit\ for\ girl|aerobics\ voucher\ benefits\ for\ girl|aerobics\ voucher\ benefit\ for\ boy|aerobics\ voucher\ benefits\ for\ boy|aerobics\ voucher\ benefit\ for\ your\ family|aerobics\ voucher\ benefits\ for\ your\ family|aerobics\ voucher\ benefit\ for\ family|aerobics\ voucher\ benefits\ for\ family|aerobics\ voucher\ benefit\ for\ your\ friends|aerobics\ voucher\ benefits\ for\ your\ friends|aerobics\ voucher\ benefit\ program\ included|aerobics\ voucher\ benefits\ program\ included|aerobics\ voucher\ benefit\ package\ included|aerobics\ voucher\ benefits\ package\ included|aerobics\ voucher\ benefit\ plan\ included|aerobics\ voucher\ benefits\ plan\ included|aerobics\ voucher\ benefit\ for\ coworkers|aerobics\ voucher\ benefits\ for\ coworkers|aerobics\ voucher\ benefit\ for\ co\-workers|aerobics\ voucher\ benefits\ for\ co\-workers|aerobics\ voucher\ benefit\ for\ coworker|aerobics\ voucher\ benefits\ for\ coworker|aerobics\ voucher\ benefit\ tomorrow|aerobics\ voucher\ benefits\ tomorrow|aerobics\ voucher\ benefit\ forever|aerobics\ voucher\ benefits\ forever|aerobics\ voucher\ benefit\ plus|aerobics\ voucher\ benefits\ plus|aerobics\ voucher\ benefit\ tonight|aerobics\ voucher\ benefits\ tonight|aerobics\ voucher\ benefit\ always|aerobics\ voucher\ benefits\ always|aerobics\ voucher\ benefit\ gym|aerobics\ voucher\ benefits\ gym|aerobics\ voucher\ benefit\ \(gym\)|aerobics\ voucher\ benefits\ \(gym\)|aerobics\ voucher\ benefit\ for\ friend|aerobics\ voucher\ benefits\ for\ friend|aerobics\ voucher\ benefit\ for\ friends|aerobics\ voucher\ benefits\ for\ friends|aerobics\ voucher\ benefit\ for\ grandma|aerobics\ voucher\ benefits\ for\ grandma|aerobics\ voucher\ benefit\ for\ grandpa|aerobics\ voucher\ benefits\ for\ grandpa|aerobics\ voucher\ benefit\ for\ roommate|aerobics\ voucher\ benefits\ for\ roommate|aerobics\ voucher\ benefit\ for\ boyfriend|aerobics\ voucher\ benefits\ for\ boyfriend|aerobics\ voucher\ benefit\ for\ girlfriend|aerobics\ voucher\ benefits\ for\ girlfriend|aerobics\ voucher\ benefit\ of\ \$650|aerobics\ voucher\ benefits\ of\ \$650|aerobics\ voucher\ benefit\ worth\ \$650|aerobics\ voucher\ benefits\ worth\ \$650|aerobics\ voucher\ benefit\ up\ to\ \$650|aerobics\ voucher\ benefits\ up\ to\ \$650|aerobics\ voucher\ benefit\ \$650|aerobics\ voucher\ benefits\ \$650|aerobics\ voucher\ benefit\ of\ \$750|aerobics\ voucher\ benefits\ of\ \$750|aerobics\ voucher\ benefit\ worth\ \$750|aerobics\ voucher\ benefits\ worth\ \$750|aerobics\ voucher\ benefit\ up\ to\ \$750|aerobics\ voucher\ benefits\ up\ to\ \$750|aerobics\ voucher\ benefit\ \$750|aerobics\ voucher\ benefits\ \$750|aerobics\ voucher\ benefit\ of\ \$850|aerobics\ voucher\ benefits\ of\ \$850|aerobics\ voucher\ benefit\ worth\ \$850|aerobics\ voucher\ benefits\ worth\ \$850|aerobics\ voucher\ benefit\ up\ to\ \$850|aerobics\ voucher\ benefits\ up\ to\ \$850|aerobics\ voucher\ benefit\ \$850|aerobics\ voucher\ benefits\ \$850|aerobics\ voucher\ benefit\ \(pool\)|aerobics\ voucher\ benefits\ \(pool\)|aerobics\ voucher\ benefit\ \(court\)|aerobics\ voucher\ benefits\ \(court\)|aerobics\ voucher\ benefit\ \(field\)|aerobics\ voucher\ benefits\ \(field\)|aerobics\ voucher\ benefit\ \(track\)|aerobics\ voucher\ benefits\ \(track\)|aerobics\ voucher\ benefit\ \(rink\)|aerobics\ voucher\ benefits\ \(rink\)|aerobics\ voucher\ benefit\ \(studio\)|aerobics\ voucher\ benefits\ \(studio\)|aerobics\ voucher\ benefit"|aerobics\ voucher\ benefits"|aerobics\ voucher\ benefit'|aerobics\ voucher\ benefits'|aerobics\ voucher\ benefit\]|aerobics\ voucher\ benefits\]|aerobics\ voucher\ benefit\}|aerobics\ voucher\ benefits\}|aerobics\ voucher\ benefit”|aerobics\ voucher\ benefits”|aerobics\ voucher\ benefit’|aerobics\ voucher\ benefits’|aerobics\ voucher\ benefit»|aerobics\ voucher\ benefits»|employer\ aerobics\ voucher\ benefit|employer\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ paid|aerobics\ voucher\ benefits\ paid|aerobics\ voucher\ benefit\ quarterly|aerobics\ voucher\ benefits\ quarterly|aerobics\ voucher\ benefit\ 2x\ a\ month|aerobics\ voucher\ benefits\ 2x\ a\ month|aerobics\ voucher\ benefit\ 2x\ per\ month|aerobics\ voucher\ benefits\ 2x\ per\ month|aerobics\ voucher\ benefit\ 2x\ monthly|aerobics\ voucher\ benefits\ 2x\ monthly|\-\ aerobics\ voucher\ benefit|\-\ aerobics\ voucher\ benefits|•\ aerobics\ voucher\ benefit|•\ aerobics\ voucher\ benefits|·\ aerobics\ voucher\ benefit|·\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ —|aerobics\ voucher\ benefits\ —|aerobics\ voucher\ benefit\ •|aerobics\ voucher\ benefits\ •|aerobics\ voucher\ benefit\ \(sauna\)|aerobics\ voucher\ benefits\ \(sauna\)|aerobics\ voucher\ benefit\ \(spa\)|aerobics\ voucher\ benefits\ \(spa\)|aerobics\ voucher\ benefit\ sauna|aerobics\ voucher\ benefits\ sauna|aerobics\ voucher\ benefit\ spa|aerobics\ voucher\ benefits\ spa|aerobics\ voucher\ benefit\ for\ pets|aerobics\ voucher\ benefits\ for\ pets|aerobics\ voucher\ benefit\ for\ pet|aerobics\ voucher\ benefits\ for\ pet|aerobics\ voucher\ benefit\ plus\ perks|aerobics\ voucher\ benefits\ plus\ perks|aerobics\ voucher\ benefit\ plus\ benefits|aerobics\ voucher\ benefits\ plus\ benefits|aerobics\ voucher\ benefit\ plus\ extras|aerobics\ voucher\ benefits\ plus\ extras|aerobics\ voucher\ benefit\ plus\ rewards|aerobics\ voucher\ benefits\ plus\ rewards|aerobics\ voucher\ benefit\ plus\ bonuses|aerobics\ voucher\ benefits\ plus\ bonuses|aerobics\ voucher\ benefit\ of\ \$450|aerobics\ voucher\ benefits\ of\ \$450|aerobics\ voucher\ benefit\ worth\ \$450|aerobics\ voucher\ benefits\ worth\ \$450|aerobics\ voucher\ benefit\ up\ to\ \$450|aerobics\ voucher\ benefits\ up\ to\ \$450|aerobics\ voucher\ benefit\ \$450|aerobics\ voucher\ benefits\ \$450|aerobics\ voucher\ benefit\ of\ \$550|aerobics\ voucher\ benefits\ of\ \$550|aerobics\ voucher\ benefit\ worth\ \$550|aerobics\ voucher\ benefits\ worth\ \$550|aerobics\ voucher\ benefit\ up\ to\ \$550|aerobics\ voucher\ benefits\ up\ to\ \$550|aerobics\ voucher\ benefit\ \$550|aerobics\ voucher\ benefits\ \$550|aerobics\ voucher\ benefit\ of\ \$350|aerobics\ voucher\ benefits\ of\ \$350|aerobics\ voucher\ benefit\ worth\ \$350|aerobics\ voucher\ benefits\ worth\ \$350|aerobics\ voucher\ benefit\ up\ to\ \$350|aerobics\ voucher\ benefits\ up\ to\ \$350|aerobics\ voucher\ benefit\ \$350|aerobics\ voucher\ benefits\ \$350|\$350\ aerobics\ voucher\ benefit|\$350\ aerobics\ voucher\ benefits|up\ to\ \$350\ aerobics\ voucher\ benefit|up\ to\ \$350\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ of\ \$1050|aerobics\ voucher\ benefits\ of\ \$1050|aerobics\ voucher\ benefit\ worth\ \$1050|aerobics\ voucher\ benefits\ worth\ \$1050|aerobics\ voucher\ benefit\ up\ to\ \$1050|aerobics\ voucher\ benefits\ up\ to\ \$1050|aerobics\ voucher\ benefit\ \$1050|aerobics\ voucher\ benefits\ \$1050|\$1050\ aerobics\ voucher\ benefit|\$1050\ aerobics\ voucher\ benefits|up\ to\ \$1050\ aerobics\ voucher\ benefit|up\ to\ \$1050\ aerobics\ voucher\ benefits|aerobics\ voucher\ benefit\ for\ dogs|aerobics\ voucher\ benefits\ for\ dogs|aerobics\ voucher\ benefit\ for\ cats|aerobics\ voucher\ benefits\ for\ cats|aerobics\ voucher\ benefit\ for\ pet\ owners|aerobics\ voucher\ benefits\ for\ pet\ owners|aerobics\ voucher\ benefit\ \(dogs\)|aerobics\ voucher\ benefits\ \(dogs\)|aerobics\ voucher\ benefit\ \(cats\)|aerobics\ voucher\ benefits\ \(cats\)|aerobics\ voucher\ benefit\ 3x\ a\ month|aerobics\ voucher\ benefits\ 3x\ a\ month|aerobics\ voucher\ benefit\ 3x\ per\ month|aerobics\ voucher\ benefits\ 3x\ per\ month|aerobics\ voucher\ benefit\ 3x\ monthly|aerobics\ voucher\ benefits\ 3x\ monthly|aerobics\ voucher\ benefit\ twice\ per\ month|aerobics\ voucher\ benefits\ twice\ per\ month|aerobics\ voucher\ benefit\ once\ per\ month|aerobics\ voucher\ benefits\ once\ per\ month|aerobics\ voucher\ benefit\ for\ teams|aerobics\ voucher\ benefits\ for\ teams|aerobics\ voucher\ benefit\ for\ the\ teams|aerobics\ voucher\ benefits\ for\ the\ teams|aerobics\ voucher\ benefit\ payment|aerobics\ voucher\ benefits\ payment|aerobics\ voucher\ benefit\ payments|aerobics\ voucher\ benefits\ payments|aerobics\ voucher\ benefit\ contribution|aerobics\ voucher\ benefits\ contribution|aerobics\ voucher\ benefit\ contributions|aerobics\ voucher\ benefits\ contributions|aerobics\ voucher\ benefit\ program\ \$400|aerobics\ voucher\ benefits\ program\ \$400|aerobics\ voucher\ benefit\ package\ \$400|aerobics\ voucher\ benefits\ package\ \$400|aerobics\ voucher\ benefit\ plan\ \$400|aerobics\ voucher\ benefits\ plan\ \$400|aerobics\ voucher\ benefit\ program\ worth\ \$400|aerobics\ voucher\ benefits\ program\ worth\ \$400|aerobics\ voucher\ benefit\ package\ worth\ \$400|aerobics\ voucher\ benefits\ package\ worth\ \$400|free\ aerobics\ voucher\ benefit\ \$400|free\ aerobics\ voucher\ benefits\ \$400|aerobics\ voucher\ benefit\ for\ staff\?|aerobics\ voucher\ benefits\ for\ staff\?|aerobics\ voucher\ benefit\ for\ employees\?|aerobics\ voucher\ benefits\ for\ employees\?|aerobics\ voucher\ benefit\ for\ staff:|aerobics\ voucher\ benefits\ for\ staff:|aerobics\ voucher\ benefit\ for\ employees:|aerobics\ voucher\ benefits\ for\ employees:|aerobics\ voucher\ benefit\ for\ team\?|aerobics\ voucher\ benefits\ for\ team\?|aerobics\ voucher\ benefit\ for\ teams\?|aerobics\ voucher\ benefits\ for\ teams\?|aerobics\ voucher\ benefits\ for\ directors|aerobics\ voucher\ benefits\ on\ joining|the\ aerobics\ voucher\ benefits\ for\ employees|aerobics\ voucher\ benefits\ package\ provided|aerobics\ voucher\ benefits\ for\ gig\ workers|aerobics\ voucher\ benefits\ worth\ \$200|aerobics\ voucher\ benefits\ program\ on\ site|aerobics\ voucher\ benefit\ \$250|aerobics\ voucher\ benefit\ for\ ferrets|aerobics\ voucher\ benefits\ for\ ferrets|aerobics\ voucher\ benefit\ administration|aerobics\ voucher\ benefits\ administration|aerobics\ voucher\ benefit\ provided\ monthly|aerobics\ voucher\ benefits\ provided\ monthly|aerobics\ voucher\ benefits\ for\ nurses|aerobics\ voucher\ benefits\ for\ drivers|aerobics\ voucher\ benefit\ for\ all\ nurses|aerobics\ voucher\ benefits\ for\ all\ nurses|aerobics\ voucher\ benefit\ of\ \$12345|aerobics\ voucher\ benefits\ of\ \$12345|aerobics\ voucher\ benefit\ worth\ \$12345|aerobics\ voucher\ benefits\ worth\ \$12345|aerobics\ voucher\ benefit\ up\ to\ \$12345|aerobics\ voucher\ benefits\ up\ to\ \$12345|aerobics\ voucher\ benefit\ \$12345|aerobics\ voucher\ benefits\ \$12345|\$12345\ aerobics\ voucher\ benefit|\$12345\ aerobics\ voucher\ benefits|up\ to\ \$12345\ aerobics\ voucher\ benefit|up\ to\ \$12345\ aerobics\ voucher\ benefits|a\ aerobics\-voucher\-benefits|a\ aerobics\-voucher\-benefit\ program|a\ aerobics\-voucher\-benefits\ program|a\ aerobics\-voucher\-benefit\ plan|a\ aerobics\-voucher\-benefits\ plan|a\ aerobics\-voucher\-benefit\ package|a\ aerobics\-voucher\-benefits\ package|the\ aerobics\-voucher\-benefit\ program|the\ aerobics\-voucher\-benefits\ program|the\ aerobics\-voucher\-benefit\ plan|the\ aerobics\-voucher\-benefits\ plan|the\ aerobics\-voucher\-benefit\ package|the\ aerobics\-voucher\-benefits\ package|complimentary\ aerobics\ voucher\ benefit\ for\ volunteers|complimentary\ aerobics\ voucher\ benefits\ for\ volunteers|complimentary\ aerobics\ voucher\ benefit\ for\ dependents|complimentary\ aerobics\ voucher\ benefits\ for\ dependents|complimentary\ aerobics\ voucher\ benefit\ for\ staff|complimentary\ aerobics\ voucher\ benefits\ for\ staff|complimentary\ aerobics\ voucher\ benefit\ for\ employees|complimentary\ aerobics\ voucher\ benefits\ for\ employees|complimentary\ aerobics\-voucher\-benefit|complimentary\ aerobics\-voucher\-benefits|yearly\ aerobics\ voucher\ benefit\ for\ volunteers|yearly\ aerobics\ voucher\ benefits\ for\ volunteers|yearly\ aerobics\ voucher\ benefit\ for\ dependents|yearly\ aerobics\ voucher\ benefits\ for\ dependents|yearly\ aerobics\ voucher\ benefit\ for\ staff|yearly\ aerobics\ voucher\ benefits\ for\ staff|yearly\ aerobics\ voucher\ benefit\ for\ employees|yearly\ aerobics\ voucher\ benefits\ for\ employees|yearly\ aerobics\-voucher\-benefit|yearly\ aerobics\-voucher\-benefits|aerobics\ voucher\ benefit\ for\ all\ volunteers|aerobics\ voucher\ benefits\ for\ all\ volunteers|aerobics\ voucher\ benefit\ for\ all\ dependents|aerobics\ voucher\ benefits\ for\ all\ dependents|aerobics\ voucher\ benefit\ program\ for\ volunteers|aerobics\ voucher\ benefits\ program\ for\ volunteers|aerobics\ voucher\ benefit\ program\ for\ dependents|aerobics\ voucher\ benefits\ program\ for\ dependents|aerobics\ voucher\ benefit\ plan\ for\ volunteers|aerobics\ voucher\ benefits\ plan\ for\ volunteers|aerobics\ voucher\ benefit\ plan\ for\ dependents|aerobics\ voucher\ benefits\ plan\ for\ dependents|the\ aerobics\ voucher\-benefit|free\ aerobics\-voucher\-benefit|free\ aerobics\-voucher\-benefits|monthly\ aerobics\-voucher\-benefit|monthly\ aerobics\-voucher\-benefits|our\ aerobics\-voucher\-benefit|our\ aerobics\-voucher\-benefits|your\ aerobics\-voucher\-benefit|your\ aerobics\-voucher\-benefits|with\ aerobics\-voucher\-benefit|with\ aerobics\-voucher\-benefits|includes\ aerobics\-voucher\-benefit|includes\ aerobics\-voucher\-benefits|includes\ a\ aerobics\-voucher\-benefit|includes\ a\ aerobics\-voucher\-benefits|includes\ the\ aerobics\-voucher\-benefit|includes\ the\ aerobics\-voucher\-benefits|with\ a\ aerobics\-voucher\-benefit|with\ a\ aerobics\-voucher\-benefits|with\ the\ aerobics\-voucher\-benefit|with\ the\ aerobics\-voucher\-benefits|free\ aerobics\ voucher\-benefit|free\ aerobics\ voucher\-benefits|monthly\ aerobics\ voucher\-benefit|monthly\ aerobics\ voucher\-benefits|our\ aerobics\ voucher\-benefit|our\ aerobics\ voucher\-benefits|aerobics\-voucher\-benefit\ program|aerobics\-voucher\-benefits\ program|free\ aerobics\-voucher\-benefit\ program|monthly\ aerobics\-voucher\-benefit\ program|aerobics\-voucher\-benefit\ plan|aerobics\-voucher\-benefits\ plan|free\ aerobics\-voucher\-benefit\ plan|monthly\ aerobics\-voucher\-benefit\ plan|aerobics\-voucher\-benefit\ package|aerobics\-voucher\-benefits\ package|free\ aerobics\-voucher\-benefit\ package|monthly\ aerobics\-voucher\-benefit\ package|\(aerobics\-voucher\-benefit\)|\(aerobics\-voucher\-benefits\)|\(aerobics\ voucher\ benefits\)|\(aerobics\-voucher\ benefit\)|\(aerobics\-voucher\ benefits\)|aerobics\-voucher\-benefit\.\.\.|aerobics\-voucher\-benefits\.\.\.|excellent\ aerobics\ voucher\ benefit|excellent\ aerobics\ voucher\ benefits|excellent\ aerobics\-voucher\-benefit|excellent\ aerobics\-voucher\-benefits|generous\ aerobics\-voucher\-benefit|generous\ aerobics\-voucher\-benefits|a\ generous\ aerobics\ voucher\ benefit|a\ generous\ aerobics\ voucher\ benefits|a\ generous\ aerobics\-voucher\-benefit|a\ generous\ aerobics\-voucher\-benefits|the\ generous\ aerobics\ voucher\ benefit|the\ generous\ aerobics\ voucher\ benefits|the\ generous\ aerobics\-voucher\-benefit|the\ generous\ aerobics\-voucher\-benefits|great\ aerobics\-voucher\-benefit|great\ aerobics\-voucher\-benefits|fantastic\ aerobics\ voucher\ benefit|fantastic\ aerobics\ voucher\ benefits|fantastic\ aerobics\-voucher\-benefit|fantastic\ aerobics\-voucher\-benefits|amazing\ aerobics\-voucher\-benefit|amazing\ aerobics\-voucher\-benefits|superb\ aerobics\ voucher\ benefit|superb\ aerobics\ voucher\ benefits|superb\ aerobics\-voucher\-benefit|superb\ aerobics\-voucher\-benefits|outstanding\ aerobics\-voucher\-benefit|outstanding\ aerobics\-voucher\-benefits|incredible\ aerobics\ voucher\ benefit|incredible\ aerobics\ voucher\ benefits|incredible\ aerobics\-voucher\-benefit|incredible\ aerobics\-voucher\-benefits|aerobics\ voucher\ benefit\ provided\ to\ staff|aerobics\ voucher\ benefits\ provided\ to\ staff|aerobics\ voucher\ benefit\ provided\ to\ employees|aerobics\ voucher\ benefits\ provided\ to\ employees|aerobics\ voucher\ benefit\ provided\ to\ all\ staff|aerobics\ voucher\ benefits\ provided\ to\ all\ staff|aerobics\ voucher\ benefit\ provided\ to\ all\ employees|aerobics\ voucher\ benefits\ provided\ to\ all\ employees|aerobics\ voucher\ benefit\ on\ offer|aerobics\ voucher\ benefits\ on\ offer|aerobics\ voucher\ benefit\ after\ 30\ days|aerobics\ voucher\ benefits\ after\ 30\ days|aerobics\ voucher\ benefit\ after\ 60\ days|aerobics\ voucher\ benefits\ after\ 60\ days|aerobics\ voucher\ benefit\ after\ 90\ days|aerobics\ voucher\ benefits\ after\ 90\ days|aerobics\ voucher\ benefit\ after\ 3\ months|aerobics\ voucher\ benefits\ after\ 3\ months|aerobics\ voucher\ benefit\ after\ six\ months|aerobics\ voucher\ benefits\ after\ six\ months|aerobics\ voucher\ benefits\ worth\ \$500|aerobics\ voucher\ benefits\ worth\ \$100|aerobics\ voucher\ benefit\ valued\ at\ \$500|aerobics\ voucher\ benefits\ valued\ at\ \$500|aerobics\ voucher\ benefit\ worth\ 500|aerobics\ voucher\ benefits\ worth\ 500|aerobics\ voucher\ benefit\ worth\ 500\ dollars|aerobics\ voucher\ benefits\ worth\ 500\ dollars|a\ aerobics\ voucher\ benefit\ on\ offer|the\ aerobics\ voucher\ benefit\ on\ offer|aerobics﻿voucher﻿benefit|aerobics﻿voucher﻿benefits|aerobics\ voucher﻿benefit|aerobics\ voucher﻿benefits|aerobics﻿voucher\ benefit|plus\ a\ aerobics\ voucher\ benefit|plus\ a\ aerobics\ voucher\ benefits|plus\ a\ aerobics\-voucher\-benefit|plus\ a\ aerobics\-voucher\-benefits|also\ a\ aerobics\ voucher\ benefit|also\ a\ aerobics\ voucher\ benefits|also\ a\ aerobics\-voucher\-benefit|also\ a\ aerobics\-voucher\-benefits|plus\ the\ aerobics\ voucher\ benefit|plus\ the\ aerobics\ voucher\ benefits|plus\ the\ aerobics\-voucher\-benefit|plus\ the\ aerobics\-voucher\-benefits|also\ the\ aerobics\ voucher\ benefit|also\ the\ aerobics\ voucher\ benefits|also\ the\ aerobics\-voucher\-benefit|also\ the\ aerobics\-voucher\-benefits|plus\ aerobics\-voucher\-benefit|plus\ aerobics\-voucher\-benefits|also\ aerobics\-voucher\-benefit|also\ aerobics\-voucher\-benefits|aerobics\ voucher\ benefit\ worth\ up\ to\ \$500|aerobics\ voucher\ benefits\ worth\ up\ to\ \$500|aerobics\ voucher\ benefit\ worth\ up\ to\ \$100|aerobics\ voucher\ benefits\ worth\ up\ to\ \$100|aerobics\ voucher\ benefit\ worth\ up\ to\ \$250|aerobics\ voucher\ benefits\ worth\ up\ to\ \$250|aerobics\ voucher\ benefit\ worth\ up\ to\ \$1000|aerobics\ voucher\ benefits\ worth\ up\ to\ \$1000|aerobics\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|aerobics\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|aerobics\ voucher\ benefit\ on\ offer\ now|aerobics\ voucher\ benefits\ on\ offer\ now|aerobics\ voucher\ benefit\ after\ three\ months|aerobics\ voucher\ benefits\ after\ three\ months|aerobics\ voucher\ benefit\ after\ 6\ months|aerobics\ voucher\ benefits\ after\ 6\ months|aerobics\ voucher\ benefit\ after\ one\ year|aerobics\ voucher\ benefits\ after\ one\ year|aerobics\ voucher\ benefit\ after\ 1\ year|aerobics\ voucher\ benefits\ after\ 1\ year|aerobics\ voucher\ benefit\ after\ 12\ months|aerobics\ voucher\ benefits\ after\ 12\ months|aerobics\ voucher\ benefit\ from\ day\ 1|aerobics\ voucher\ benefits\ from\ day\ 1|aerobics\ voucher\ benefit\ starting\ day\ one|aerobics\ voucher\ benefits\ starting\ day\ one|aerobics\ voucher\ benefit\ after\ 90\ days\ of\ employment|aerobics\ voucher\ benefits\ after\ 90\ days\ of\ employment|aerobics\ voucher\ benefit\ provided\ to\ all\ team\ members|aerobics\ voucher\ benefits\ provided\ to\ all\ team\ members|aerobics\ voucher\ benefits\ for\ all\ team\ members|a\ aerobics\ voucher\ benefit\ worth\ \$500|the\ aerobics\ voucher\ benefit\ worth\ \$500|a\ aerobics\ voucher\ benefits\ on\ offer|the\ aerobics\ voucher\ benefits\ on\ offer|a\ aerobics\ voucher\ benefit\ on\ offer\ now|the\ aerobics\ voucher\ benefit\ on\ offer\ now|plus\ a\ aerobics\ voucher\ benefit\ program|also\ a\ aerobics\ voucher\ benefit\ program|aerobics\ voucher\ benefit\ program\ on\ offer|aerobics\ voucher\ benefits\ program\ on\ offer|aerobics\ voucher\ benefit\ perk\ on\ offer|aerobics\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
