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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:breakdance\ pass\ benefit|breakdance\ pass\ benefit\ program|breakdance\ pass\ provided\ benefit|breakdance\ pass\ allowance\ benefit|breakdance\ pass\ stipend\ benefit|breakdance\ pass\ coverage\ benefit|breakdance\ pass\ perk\ benefit\ program|breakdance\ pass\ access\ benefit\ program|breakdance\ pass\ benefit\ provided|employee\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ program\ provided|breakdance\ pass\ benefits|breakdance\ pass\ benefit\ included|breakdance\ pass\ benefit\ package|includes\ breakdance\ pass\ benefit|free\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\-program|breakdance\-pass\ benefit\-program|breakdance\ pass\ benefit\ plan|breakdance\ pass\ benefit\ offered|breakdance\ pass\ benefits\ program|breakdance\ pass\-benefit|breakdance\-pass\ benefit|breakdance\-pass\-benefit|breakdance\ pass\-benefit\ program|breakdance\ pass\ benefits\ package|employee\ breakdance\ pass\ benefits|breakdance\ pass\ benefits\ included|breakdance\-pass\ benefits|breakdance\ pass\ benefits\ plan|breakdance\ pass\ benefits\ offered|includes\ breakdance\ pass\ benefits|free\ breakdance\ pass\ benefits|a\ breakdance\ pass\ benefit|the\ breakdance\ pass\ benefit|\(breakdance\ pass\ benefit\)|breakdance\ pass\ benefit\?|breakdance\ pass\ benefit:|breakdance–pass\ benefit|a\ breakdance\ pass\ benefits|the\ breakdance\ pass\ benefits|free\ breakdance\ pass\ benefits\ program|includes\ breakdance\ pass\ benefit\ program|free\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ available|breakdance\ pass\ benefits\ available|our\ breakdance\ pass\ benefit|with\ breakdance\ pass\ benefit|breakdance\ pass–benefit|breakdance\ pass\ benefit\ for\ employees|breakdance\ pass\ benefits\ for\ employees|breakdance\ pass\ benefit\ for\ staff|breakdance\ pass\ benefits\ for\ staff|breakdance\ pass\ benefit\ for\ all\ staff|breakdance\ pass\ benefits\ for\ all\ staff|breakdance—pass\ benefit|breakdance\ pass—benefit|breakdance—pass\ benefits|breakdance\ pass—benefits|breakdance–pass\ benefits|breakdance\ pass–benefits|breakdance\ pass\-benefits|breakdance\-pass\-benefits|breakdance\ pass\-benefits\ program|breakdance\-pass\ benefits\ program|breakdance\ pass\ benefit\ for\ all\ employees|breakdance\ pass\ benefits\ for\ all\ employees|breakdance\-pass\ benefit\ program|breakdance\-pass\ benefit\ plan|breakdance\-pass\ benefits\ plan|breakdance\ pass\ benefit\ programs|breakdance\ pass\ benefits\ programs|breakdance\ pass\ benefits\-program|breakdance–pass\ benefit\ program|breakdance—pass\ benefit\ program|a\ breakdance\ pass\ benefit\ program|the\ breakdance\ pass\ benefit\ program|a\ breakdance\ pass\ benefits\ program|breakdance–pass–benefit|breakdance–pass–benefits|breakdance—pass—benefit|breakdance\ pass\ benefit\ for\ team|breakdance\ pass\ benefits\ for\ team|breakdance\ pass\ benefit\ for\ the\ team|breakdance\ pass\ benefits\ for\ the\ team|including\ breakdance\ pass\ benefit|including\ breakdance\ pass\ benefits|includes\ a\ breakdance\ pass\ benefit|includes\ the\ breakdance\ pass\ benefit|including\ a\ breakdance\ pass\ benefit|including\ the\ breakdance\ pass\ benefit|your\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ packages|breakdance\ pass\ benefit\ plans|breakdance\ pass\ benefits\ packages|breakdance\ pass\ benefits\ plans|breakdance\ pass\ benefit\ for\ everyone|breakdance\ pass\ benefits\ for\ everyone|breakdance\ pass\ benefit\ for\ members|breakdance\ pass\ benefit\ for\ workers|breakdance—pass—benefits|breakdance\ pass\ benefit\ for\ team\ members|breakdance\ pass\ benefit\ for\ colleagues|breakdance\ pass\ benefits\ for\ colleagues|breakdance\ pass\ benefit\ for\ teammates|breakdance\ pass\ benefits\ for\ teammates|breakdance\ pass\ benefits\ for\ workers|breakdance\ pass\ benefit\ for\ all\ workers|breakdance\ pass\ benefit\ for\ personnel|breakdance\ pass\ benefits\ for\ personnel|breakdance\ pass\ benefits\ for\ all\ workers|breakdance\ pass\ benefits\ for\ all\ members|breakdance\ pass\ benefit\ for\ all\ members|breakdance\ pass\ benefit\ program\ for\ employees|breakdance\ pass\ benefits\ program\ for\ employees|breakdance\ pass\ benefit\ plan\ for\ staff|breakdance\ pass\ benefits\ plan\ for\ staff|breakdance\ pass\ benefit\ program\ for\ staff|breakdance\ pass\ benefit\ plan\ for\ employees|breakdance\ pass\ benefits\ program\ for\ staff|breakdance\ pass\ benefits\ plan\ for\ employees|breakdance\ pass\ benefit\ for\ our\ staff|breakdance\ pass\ benefits\ for\ our\ staff|breakdance\ pass\ benefit\ for\ our\ team|breakdance\ pass\ benefits\ for\ our\ team|breakdance\ pass\ benefit\ for\ our\ employees|employee\ breakdance\ pass\ benefit\ program|employee\ breakdance\ pass\ benefits\ program|employee\ breakdance\ pass\ benefit\ plan|employees\ breakdance\ pass\ benefit\ program|staff\ breakdance\ pass\ benefit\ program|monthly\ breakdance\ pass\ benefit|monthly\ breakdance\ pass\ benefits|monthly\ breakdance\ pass\ benefit\ program|monthly\ breakdance\ pass\ benefits\ program|monthly\ breakdance\ pass\ benefit\ plan|monthly\ breakdance\ pass\ benefits\ plan|free\ breakdance\ pass\ benefit\ plan|free\ breakdance\ pass\ benefits\ plan|breakdance\ pass\ benefit\ plan\ provided|breakdance\ pass\ benefits\ plan\ provided|breakdance\ pass\ benefit\ package\ provided|our\ breakdance\ pass\ benefits|breakdance\-pass\ benefit\ for\ staff|breakdance\-pass\ benefits\ for\ staff|breakdance\-pass\ benefit\ for\ employees|breakdance\-pass\ benefit\ for\ team|breakdance\-pass\ benefit\ for\ all\ employees|breakdance\-pass\ benefit\ for\ all\ staff|breakdance\ pass\ benefit\ for\ contractors|breakdance\ pass\ benefits\ for\ contractors|breakdance\ pass\ benefit\ scheme|breakdance\ pass\ benefits\ scheme|a\ breakdance\-pass\-benefit|a\ breakdance\-pass\ benefit|a\ breakdance\ pass\-benefit|the\ breakdance\-pass\-benefit|the\ breakdance\-pass\ benefits|the\ breakdance\ pass\-benefits|the\ breakdance\-pass\-benefits|breakdance\-pass\ benefits\ programs|breakdance\-pass\-benefits\ programs|breakdance\ pass\-benefits\ programs|annual\ breakdance\ pass\ benefit|annual\ breakdance\ pass\ benefits|annual\ breakdance\ pass\ benefit\ program|annual\ breakdance\ pass\ benefit\ plan|breakdance\ pass\ benefit\ for\ interns|breakdance\ pass\ benefits\ for\ interns|breakdance\ pass\ benefit\ program\ for\ interns|generous\ breakdance\ pass\ benefit|generous\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ for\ you|breakdance\ pass\ benefits\ for\ you|with\ a\ breakdance\ pass\ benefit|with\ a\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ program\ for\ team|breakdance\ pass\ benefits\ program\ for\ team|breakdance\ pass\ benefit\ plan\ for\ team|breakdance\ pass\ benefits\ plan\ for\ team|breakdance\ pass\ benefit\ program\ for\ the\ team|breakdance\ pass\ benefit\ plan\ for\ the\ team|breakdance\ pass\ benefit\ program\ for\ our\ team|breakdance\ pass\ benefit\ plan\ for\ our\ team|breakdance\ pass\ benefit\ package\ for\ team|breakdance\ pass\ benefits\ package\ for\ team|breakdance\ pass\ benefit\ programs\ for\ team|breakdance\ pass\ benefit\ plans\ for\ team|breakdance\ pass\ benefit\ for\ new\ hires|breakdance\ pass\ benefits\ for\ new\ hires|breakdance\ pass\ benefit\ program\ for\ new\ hires|quarterly\ breakdance\ pass\ benefit|quarterly\ breakdance\ pass\ benefits|quarterly\ breakdance\ pass\ benefit\ program|quarterly\ breakdance\ pass\ benefit\ plan|breakdance\ passs\ benefit|breakdance\ passs\ benefits|breakdance\ pass\ benefit\ monthly|breakdance\ pass\ benefits\ monthly|wellness\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\.\.\.|breakdance\ pass\ benefit\ program\ for\ all\ employees|breakdance\ pass\ benefit\ plan\ for\ all\ staff|breakdance\ pass\ benefit\ package\ for\ employees|breakdance\ pass\ benefit\ program\ for\ contractors|breakdance\ pass\ benefit\ scheme\ for\ employees|breakdance\ pass\ benefit\ for\ all\ team\ members|breakdance\ pass\ benefit\ available\ for\ employees|breakdance\ pass\ benefit\ included\ for\ staff|breakdance\ pass\ benefit\ stipend|breakdance\ pass\ benefit\ of\ \$100|breakdance\ pass\ benefits\ program\ for\ all\ employees|breakdance\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ breakdance\ pass\ benefit|free\ monthly\ breakdance\ pass\ benefits|monthly\ free\ breakdance\ pass\ benefit|free\ weekly\ breakdance\ pass\ benefit|free\ annual\ breakdance\ pass\ benefit|free\ quarterly\ breakdance\ pass\ benefit|weekly\ breakdance\ pass\ benefit|weekly\ breakdance\ pass\ benefits|daily\ breakdance\ pass\ benefit|daily\ breakdance\ pass\ benefits|generous\ breakdance\ pass\ benefit\ program|generous\ breakdance\ pass\ benefits\ program|generous\ breakdance\ pass\ benefit\ plan|generous\ breakdance\ pass\ benefit\ package|monthly\ breakdance\ pass\ benefit\ package|monthly\ breakdance\ pass\ benefits\ package|annual\ breakdance\ pass\ benefit\ package|quarterly\ breakdance\ pass\ benefit\ package|weekly\ breakdance\ pass\ benefit\ package|monthly\ breakdance\ pass\ stipend\ benefit|breakdance\ pass\ benefit\ entitlement|breakdance\ pass\ benefits\ entitlement|breakdance\ pass\ benefit\ offer|breakdance\ pass\ benefits\ offer|breakdance\ pass\ benefit\ perk|breakdance\ pass\ benefits\ perk|breakdance\ pass\ benefit\ available\ for\ staff|breakdance\ pass\ benefit\ \(included\)|breakdance\ pass\ benefits\ \(included\)|free\ breakdance\ pass\ benefit\ for\ staff|free\ breakdance\ pass\ benefits\ for\ staff|free\ breakdance\ pass\ benefit\ for\ employees|free\ breakdance\ pass\ benefits\ for\ employees|free\ breakdance\ pass\ benefit\ for\ team|free\ breakdance\ pass\ benefit\ for\ all\ staff|free\ breakdance\ pass\ benefit\ for\ our\ staff|free\ breakdance\ pass\ benefit\ for\ our\ team|our\ breakdance\ pass\ benefit\ program|our\ breakdance\ pass\ benefits\ program|our\ breakdance\ pass\ benefit\ plan|our\ breakdance\ pass\ benefits\ plan|our\ breakdance\ pass\ benefit\ package|our\ breakdance\ pass\ benefits\ package|your\ breakdance\ pass\ benefit\ program|your\ breakdance\ pass\ benefit\ plan|breakdance\ pass\ benefit\ for\ remote\ staff|breakdance\ pass\ benefits\ for\ remote\ staff|breakdance\ pass\ benefit\ for\ remote\ employees|breakdance\ pass\ benefits\ for\ remote\ employees|breakdance\ pass\ benefit\ for\ remote\ team|breakdance\ pass\ benefit\ for\ remote\ workers|breakdance\ pass\ benefit\ for\ remote\ team\ members|remote\ breakdance\ pass\ benefit|remote\ breakdance\ pass\ benefits|remote\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ for\ hybrid\ staff|breakdance\ pass\ benefit\ for\ hybrid\ employees|hybrid\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ for\ on\-site\ staff|staff\ breakdance\ pass\ benefit|staff\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ schemes|breakdance\ pass\ benefits\ schemes|breakdance\ pass\ benefit\ of\ \$50|breakdance\ pass\ benefits\ of\ \$50|breakdance\ pass\ benefit\ of\ \$25|breakdance\ pass\ benefit\ of\ \$200|monthly\ free\ breakdance\ pass\ benefits|free\ monthly\ breakdance\ pass\ benefit\ program|with\ breakdance\ pass\ benefits|with\ the\ breakdance\ pass\ benefit|with\ the\ breakdance\ pass\ benefits|our\ breakdance\ pass\ benefit\ for\ staff|our\ breakdance\ pass\ benefits\ for\ staff|our\ breakdance\ pass\ benefit\ for\ employees|our\ breakdance\ pass\ benefit\ for\ team|your\ breakdance\ pass\ benefit\ for\ staff|breakdance\ pass\ benefits\ provided|breakdance\ pass\ benefit\ provided\ for\ staff|weekly\ breakdance\ pass\ benefit\ program|weekly\ breakdance\ pass\ benefits\ program|weekly\ breakdance\ pass\ benefit\ plan|daily\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ for\ part\-timers|breakdance\ pass\ benefits\ for\ part\-timers|breakdance\ pass\ benefit\ for\ part\-time\ staff|breakdance\ pass\ benefit\ for\ full\-time\ staff|complimentary\ breakdance\ pass\ benefit|complimentary\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ for\ vendors|breakdance\ pass\ benefits\ for\ vendors|breakdance\ pass\ benefit\ onsite|breakdance\ pass\ benefits\ onsite|breakdance\ pass\ benefit\ on\-site|breakdance\ pass\ benefit\ for\ seasonal\ staff|breakdance\ pass\ benefits\ for\ seasonal\ staff|breakdance\ pass\ benefit\ for\ temporary\ staff|breakdance\ pass\ benefits\ for\ temporary\ staff|breakdance\ pass\ benefit\ for\ contract\ staff|breakdance\ pass\ benefits\ for\ contract\ staff|breakdance\ pass\ benefits\ for\ on\-site\ staff|breakdance\ pass\ benefits\ for\ on\-site\ employees|breakdance\ pass\ benefits\ for\ hybrid\ staff|breakdance\ pass\ benefits\ for\ hybrid\ employees|breakdance\ pass\ benefit\ for\ hybrid\ team|breakdance\ pass\ benefits\ for\ hybrid\ team|breakdance\ pass\ benefits\ for\ remote\ workers|breakdance\ pass\ benefit\ for\ on\-site\ team|breakdance\ pass\ benefits\ for\ on\-site\ team|breakdance\ pass\ benefit\ for\ on\-site\ workers|breakdance\ pass\ benefits\ for\ on\-site\ workers|breakdance\ pass\ benefit\ included\ for\ everyone|breakdance\ pass\ benefits\ included\ for\ everyone|breakdance\ pass\ benefit\ \(free\)|breakdance\ pass\ benefits\ \(free\)|breakdance\ pass\ benefit\ for\ seasonal\ employees|breakdance\ pass\ benefit\ for\ temporary\ employees|seasonal\ breakdance\ pass\ benefit|temporary\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ for\ seasonal\ workers|breakdance\ pass\ benefits\ for\ seasonal\ workers|breakdance\ pass\ benefit\ for\ contract\ workers|breakdance\ pass\ benefits\ for\ contract\ workers|breakdance\ pass\ benefit\ for\ hybrid\ workers|breakdance\ pass\ benefits\ for\ hybrid\ workers|breakdance\ pass\ benefit\ options|breakdance\ pass\ benefits\ options|breakdance\ pass\ benefit\ option|breakdance\ pass\ benefit\ for\ volunteers|breakdance\ pass\ benefits\ for\ volunteers|breakdance\ pass\ benefits\?|breakdance\ pass\ benefits:|breakdance\ pass\ benefits\.|breakdance\ pass\ benefits!|breakdance\ pass\ benefits\)|breakdance\ pass\ benefit\ included\ for\ all|employees\ breakdance\ pass\ benefit|employees\ breakdance\ pass\ benefits|a\ breakdance\ pass\ benefit\ for\ employees|a\ breakdance\ pass\ benefit\ for\ staff|the\ breakdance\ pass\ benefit\ for\ employees|the\ breakdance\ pass\ benefit\ for\ staff|breakdance\ pass\ benefit\ for\ the\ whole\ team|breakdance\ pass\ benefits\ for\ the\ whole\ team|breakdance\ pass\ benefit\ for\ everybody|breakdance\ pass\ benefits\ for\ everybody|paid\ breakdance\ pass\ benefit|paid\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ reimbursement|breakdance\ pass\ benefits\ reimbursement|breakdance\ pass\ benefit\ for\ new\ staff|breakdance\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ breakdance\ pass\ benefit|includes\ generous\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ for\ new\ employees|breakdance\ pass\ benefits\ for\ new\ employees|breakdance\ pass\ benefit\ for\ all|breakdance\ pass\ benefits\ for\ all|breakdance\ pass\ benefit\ for\ the\ staff|breakdance\ pass\ benefits\ for\ the\ staff|breakdance\ pass\ benefit\ for\ the\ employees|breakdance\ pass\ benefits\ for\ the\ employees|breakdance\ pass\ benefit\ for\ people|breakdance\ pass\ benefits\ for\ people|breakdance\ pass\ benefit\ for\ the\ office|breakdance\ pass\ benefits\ for\ the\ office|offers\ breakdance\ pass\ benefit|offers\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ at\ no\ cost|breakdance\ pass\ benefits\ at\ no\ cost|breakdance\ pass\ benefit\ annually|breakdance\ pass\ benefits\ annually|breakdance\ pass\ benefit\ yearly|breakdance\ pass\ benefits\ yearly|breakdance\ pass\ benefit\ for\ staff\ members|breakdance\ pass\ benefits\ for\ staff\ members|breakdance\ pass\ benefit\ of\ \$75|breakdance\ pass\ benefit\ of\ \$150|breakdance\ pass\ benefit\ of\ \$1000|yearly\ breakdance\ pass\ benefit|yearly\ breakdance\ pass\ benefits|we\ offer\ a\ breakdance\ pass\ benefit|we\ offer\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ applies|breakdance\ pass\ benefits\ apply|breakdance\ pass\ benefit\ eligibility|breakdance\ pass\ benefits\ eligibility|breakdance\ pass\ benefit\ for\ freelancers|breakdance\ pass\ benefits\ for\ freelancers|breakdance\ pass\ benefit\ for\ gig\ workers|breakdance\ pass\ benefit\ for\ shift\ workers|breakdance\ pass\ benefit\ for\ night\ staff|breakdance\ pass\ benefit\ for\ weekend\ staff|breakdance\ pass\ benefit\ for\ hourly\ staff|breakdance\ pass\ benefit\ for\ managers|breakdance\ pass\ benefit\ for\ directors|breakdance\ pass\ benefit\ for\ drivers|breakdance\ pass\ benefit\ for\ nurses|breakdance\ pass\ benefit\ for\ trainees|breakdance\ pass\ benefit\ for\ part\-time\ workers|breakdance\ pass\ benefits\ for\ part\-time\ workers|breakdance\ pass\ benefit\ for\ full\-time\ workers|breakdance\ pass\ benefits\ for\ full\-time\ workers|breakdance\ pass\ benefit\ for\ our\ contractors|breakdance\ pass\ benefits\ for\ our\ contractors|breakdance\ pass\ benefit\ of\ \$250|breakdance\ pass\ benefit\ of\ \$300|breakdance\ pass\ benefit\ worth\ \$100|breakdance\ pass\ benefit\ worth\ \$500|breakdance\ pass\ benefit\ up\ to\ \$100|breakdance\ pass\ benefits\ up\ to\ \$100|breakdance\ pass\ benefit\ \(monthly\)|breakdance\ pass\ benefits\ \(monthly\)|breakdance\ pass\ benefit\ \(remote\)|breakdance\ pass\ benefit\ \(for\ employees\)|breakdance\ pass\ benefit\ subsidy|breakdance\ pass\ benefit\ discount|breakdance\ pass\ benefit\ voucher|subsidized\ breakdance\ pass\ benefit|subsidized\ breakdance\ pass\ benefits|company\ breakdance\ pass\ benefit|company\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ –\ program|breakdance\ pass\ benefit\ –\ included|breakdance\ pass\ benefit!!|breakdance\ pass\ benefits!!|breakdance\ pass\ benefit!\?|breakdance\ pass\ benefit\ for\ students|breakdance\ pass\ benefits\ for\ students|breakdance\ pass\ benefit\ for\ learners|breakdance\ pass\ benefits\ for\ learners|breakdance\ pass\ benefit\ for\ pupils|breakdance\ pass\ benefit\ for\ teachers|breakdance\ pass\ benefit\ for\ parents|breakdance\ pass\ benefit\ for\ graduates|breakdance\ pass\ benefit\ for\ alumni|breakdance\ pass\ benefit\ for\ a\ student|student\ breakdance\ pass\ benefit|student\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ credit|breakdance\ pass\ benefits\ credit|breakdance\ pass\ benefit\ credits|breakdance\ pass\ benefit\ worth\ \$250|breakdance\ pass\ benefits\ worth\ \$250|breakdance\ pass\ benefit\ worth\ \$50|breakdance\ pass\ benefit\ worth\ \$200|breakdance\ pass\ benefit\ worth\ \$75|breakdance\ pass\ benefit\ worth\ \$150|breakdance\ pass\ benefit\ of\ \$500|breakdance\ pass\ benefits\ of\ \$500|breakdance\ pass\ benefit\ up\ to\ \$250|breakdance\ pass\ benefits\ up\ to\ \$250|breakdance\ pass\ benefit\ allowance|breakdance\ pass\ benefits\ allowance|breakdance\ pass\ benefit\ cashback|breakdance\ pass\ benefit\ rebate|breakdance\ pass\ benefit\ refund|breakdance\ pass\ benefit\-programs|breakdance\ pass\ benefits\-programs|breakdance\ pass\ benefit\-plans|breakdance\ pass\ benefit\-packages|breakdance\ pass\ benefit–program|breakdance\ pass\ benefit–programs|breakdance\ pass\ benefit–plan|breakdance\ pass\ benefit–plans|breakdance\ pass\ benefit–package|breakdance\ pass\ benefit–packages|breakdance\ pass\ benefits–program|breakdance\ pass\ benefits–programs|breakdance\ pass\ benefit—program|breakdance\ pass\ benefit—programs|breakdance\ pass\ benefit—plan|breakdance\ pass\ benefit—package|breakdance\ pass\ benefit\ \(staff\)|breakdance\ pass\ benefits\ \(staff\)|breakdance\ pass\ benefit\ \(employees\)|breakdance\ pass\ benefit\ \(team\)|breakdance\ pass\ benefit\ \(all\ staff\)|breakdance\ pass\ benefit\ \(everyone\)|breakdance\ pass\ benefit\ \(for\ staff\)|no\ breakdance\ pass\ benefit|no\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ policy|breakdance\ pass\ benefits\ policy|breakdance\ pass\ benefit\ policies|breakdance\ pass\ benefits–plan|breakdance\ pass\ benefits–plans|breakdance\ pass\ benefits–package|breakdance\ pass\ benefits–packages|breakdance\ pass\ benefits—program|breakdance\ pass\ benefits—programs|breakdance\ pass\ benefits—plan|breakdance\ pass\ benefits—plans|breakdance\ pass\ benefits—package|breakdance\ pass\ benefits—packages|breakdance\ pass\ benefit—plans|breakdance\ pass\ benefit—packages|breakdance\ pass\ benefit\-perk|breakdance\ pass\ benefit\-perks|breakdance\ pass\ benefits\-perk|breakdance\ pass\ benefit\-scheme|breakdance\ pass\ benefit\-schemes|breakdance\ pass\ benefit\-option|breakdance\ pass\ benefit\-options|breakdance\ pass\ benefit\-policy|breakdance\ pass\ benefit\-policies|breakdance\ pass\ benefit\-entitlement|breakdance\ pass\ benefit\-reimbursement|breakdance\ pass\ benefit\-stipend|breakdance\ pass\ benefit\-allowance|a\ breakdance\ pass\ benefit\ plan|a\ breakdance\ pass\ benefit\ plans|a\ breakdance\ pass\ benefit\ package|a\ breakdance\ pass\ benefit\ packages|a\ breakdance\ pass\ benefits\ plan|a\ breakdance\ pass\ benefits\ package|a\ breakdance\ pass\ benefit\ perk|a\ breakdance\ pass\ benefit\ scheme|a\ breakdance\ pass\ benefit\ policy|the\ breakdance\ pass\ benefit\ plan|the\ breakdance\ pass\ benefit\ package|the\ breakdance\ pass\ benefits\ plan|the\ breakdance\ pass\ benefits\ package|the\ breakdance\ pass\ benefit\ perk|the\ breakdance\ pass\ benefit\ scheme|breakdance\ pass\ benefit\ today|breakdance\ pass\ benefits\ today|breakdance\ pass\ benefit\ now|breakdance\ pass\ benefits\ now|breakdance\ pass\ benefit\ plan\ today|breakdance\ pass\ benefit\ program\ today|breakdance\ pass\ benefit\ of\ \$400|breakdance\ pass\ benefits\ of\ \$400|breakdance\ pass\ benefit\ worth\ \$400|breakdance\ pass\ benefits\ worth\ \$400|breakdance\ pass\ benefit\ up\ to\ \$400|breakdance\ pass\ benefits\ up\ to\ \$400|breakdance\ pass\ benefit\ of\ \$600|breakdance\ pass\ benefits\ of\ \$600|breakdance\ pass\ benefit\ worth\ \$600|breakdance\ pass\ benefits\ worth\ \$600|breakdance\ pass\ benefit\ up\ to\ \$600|breakdance\ pass\ benefits\ up\ to\ \$600|breakdance\ pass\ benefit\ of\ \$800|breakdance\ pass\ benefits\ of\ \$800|breakdance\ pass\ benefit\ worth\ \$800|breakdance\ pass\ benefits\ worth\ \$800|breakdance\ pass\ benefit\ up\ to\ \$800|breakdance\ pass\ benefits\ up\ to\ \$800|breakdance\ pass\ benefit\ for\ dads|breakdance\ pass\ benefits\ for\ dads|breakdance\ pass\ benefit\ for\ fathers|breakdance\ pass\ benefits\ for\ fathers|breakdance\ pass\ benefits\ for\ parents|breakdance\ pass\ benefit\ for\ crew|breakdance\ pass\ benefits\ for\ crew|breakdance\ pass\ benefit\ for\ aides|breakdance\ pass\ benefits\ for\ aides|breakdance\ pass\ benefit\ for\ temps|breakdance\ pass\ benefits\ for\ temps|breakdance\ pass\ benefit\ for\ helpers|breakdance\ pass\ benefits\ for\ helpers|breakdance\ pass\ benefit\ for\ apprentices|breakdance\ pass\ benefits\ for\ apprentices|breakdance\ pass\ benefit\ for\ applicants|breakdance\ pass\ benefits\ for\ applicants|breakdance\ pass\ benefit\ for\ candidates|breakdance\ pass\ benefits\ for\ candidates|breakdance\ pass\ benefit\ for\ executives|breakdance\ pass\ benefits\ for\ executives|breakdance\ pass\ benefit\ bonus|breakdance\ pass\ benefits\ bonus|breakdance\ pass\ benefit\ grant|breakdance\ pass\ benefits\ grant|breakdance\ pass\ benefit\ points|breakdance\ pass\ benefits\ points|breakdance\ pass\ benefit\ reward|breakdance\ pass\ benefits\ reward|breakdance\ pass\ benefit\ coverage|breakdance\ pass\ benefits\ coverage|breakdance\ pass\ benefit\ fund|breakdance\ pass\ benefits\ fund|breakdance\ pass\ benefit\ support|breakdance\ pass\ benefits\ support|additional\ breakdance\ pass\ benefit|additional\ breakdance\ pass\ benefits|extra\ breakdance\ pass\ benefit|extra\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ \$400|breakdance\ pass\ benefits\ \$400|breakdance\ pass\ benefit\ \$600|breakdance\ pass\ benefits\ \$600|breakdance\ pass\ benefit\ \$800|breakdance\ pass\ benefits\ \$800|breakdance\ pass\ benefit\ \$900|breakdance\ pass\ benefits\ \$900|breakdance\ pass\ benefit\ of\ \$900|breakdance\ pass\ benefits\ of\ \$900|breakdance\ pass\ benefit\ worth\ \$900|breakdance\ pass\ benefits\ worth\ \$900|breakdance\ pass\ benefit\ up\ to\ \$900|breakdance\ pass\ benefits\ up\ to\ \$900|breakdance\ pass\ benefit\ for\ moms|breakdance\ pass\ benefits\ for\ moms|breakdance\ pass\ benefit\ for\ mothers|breakdance\ pass\ benefits\ for\ mothers|breakdance\ pass\ benefit\ for\ kids|breakdance\ pass\ benefits\ for\ kids|breakdance\ pass\ benefit\ for\ children|breakdance\ pass\ benefits\ for\ children|breakdance\ pass\ benefit\ for\ seniors|breakdance\ pass\ benefits\ for\ seniors|breakdance\ pass\ benefit\ for\ retirees|breakdance\ pass\ benefits\ for\ retirees|breakdance\ pass\ benefit\ for\ veterans|breakdance\ pass\ benefits\ for\ veterans|breakdance\ pass\ benefit\ for\ spouses|breakdance\ pass\ benefits\ for\ spouses|breakdance\ pass\ benefit\ for\ partners|breakdance\ pass\ benefits\ for\ partners|breakdance\ pass\ benefit\ for\ families|breakdance\ pass\ benefits\ for\ families|breakdance\ pass\ benefit\ for\ dependents|breakdance\ pass\ benefits\ for\ dependents|breakdance\ pass\ benefit\ card|breakdance\ pass\ benefits\ card|breakdance\ pass\ benefit\ pass|breakdance\ pass\ benefits\ pass|breakdance\ pass\ benefit\ access|breakdance\ pass\ benefits\ access|breakdance\ pass\ benefit\ entry|breakdance\ pass\ benefits\ entry|breakdance\ pass\ benefit\ \$1000|breakdance\ pass\ benefits\ \$1000|breakdance\ pass\ benefit\ worth\ \$1000|breakdance\ pass\ benefits\ worth\ \$1000|breakdance\ pass\ benefit\ up\ to\ \$1000|breakdance\ pass\ benefits\ up\ to\ \$1000|breakdance\ pass\ benefit\ \$125|breakdance\ pass\ benefits\ \$125|breakdance\ pass\ benefit\ \$175|breakdance\ pass\ benefits\ \$175|breakdance\ pass\ benefit\ for\ grandparents|breakdance\ pass\ benefits\ for\ grandparents|breakdance\ pass\ benefit\ for\ toddlers|breakdance\ pass\ benefits\ for\ toddlers|breakdance\ pass\ benefit\ for\ infants|breakdance\ pass\ benefits\ for\ infants|breakdance\ pass\ benefit\ for\ babies|breakdance\ pass\ benefits\ for\ babies|breakdance\ pass\ benefit\ for\ teens|breakdance\ pass\ benefits\ for\ teens|breakdance\ pass\ benefit\ for\ teenagers|breakdance\ pass\ benefits\ for\ teenagers|breakdance\ pass\ benefit\ for\ adults|breakdance\ pass\ benefits\ for\ adults|breakdance\ pass\ benefit\ for\ women|breakdance\ pass\ benefits\ for\ women|breakdance\ pass\ benefit\ for\ men|breakdance\ pass\ benefits\ for\ men|breakdance\ pass\ benefit\ for\ girls|breakdance\ pass\ benefits\ for\ girls|breakdance\ pass\ benefit\ for\ boys|breakdance\ pass\ benefits\ for\ boys|breakdance\ pass\ benefit\ ticket|breakdance\ pass\ benefits\ ticket|breakdance\ pass\ benefits\ voucher|breakdance\ pass\ benefit\ membership|breakdance\ pass\ benefits\ membership|breakdance\ pass\ benefit\ subscription|breakdance\ pass\ benefits\ subscription|breakdance\ pass\ benefit\ \$1500|breakdance\ pass\ benefits\ \$1500|breakdance\ pass\ benefit\ worth\ \$1500|breakdance\ pass\ benefits\ worth\ \$1500|breakdance\ pass\ benefit\ up\ to\ \$1500|breakdance\ pass\ benefits\ up\ to\ \$1500|breakdance\ pass\ benefit\ \$225|breakdance\ pass\ benefits\ \$225|breakdance\ pass\ benefit\ \$275|breakdance\ pass\ benefits\ \$275|breakdance\ pass\ benefit\ is\ included|breakdance\ pass\ benefits\ are\ included|breakdance\ pass\ benefit\ is\ provided|breakdance\ pass\ benefits\ are\ provided|breakdance\ pass\ benefit\ \-\ included|breakdance\ pass\ benefits\ \-\ included|breakdance\ pass\ benefit\ \-\ provided|breakdance\ pass\ benefits\ \-\ provided|a\ monthly\ breakdance\ pass\ benefit|a\ monthly\ breakdance\ pass\ benefits|the\ monthly\ breakdance\ pass\ benefit|breakdance\ pass\ benefit\ per\ month|breakdance\ pass\ benefits\ per\ month|breakdance\ pass\ benefit\ per\ year|breakdance\ pass\ benefits\ per\ year|breakdance\ pass\ benefit\ \(worth\ \$100\)|breakdance\ pass\ benefits\ \(worth\ \$100\)|breakdance\ pass\ benefit\ \&\ more|breakdance\ pass\ benefits\ \&\ more|breakdance\ pass\ benefit\ from\ day\ one|breakdance\ pass\ benefits\ from\ day\ one|breakdance\ pass\ benefit\ for\ every\ employee|breakdance\ pass\ benefits\ for\ every\ employee|breakdance\ pass\ benefit\ for\ each\ employee|breakdance\ pass\ benefits\ for\ each\ employee|breakdance\ pass\ benefit\ for\ every\ worker|breakdance\ pass\ benefits\ for\ every\ worker|breakdance\ pass\ benefit\ for\ each\ worker|breakdance\ pass\ benefits\ for\ each\ worker|breakdance\ pass\ benefit\ for\ employee|breakdance\ pass\ benefits\ for\ employee|breakdance\ pass\ benefit\ for\ worker|breakdance\ pass\ benefits\ for\ worker|breakdance\ pass\ benefit\ for\ all\ the\ staff|breakdance\ pass\ benefits\ for\ all\ the\ staff|breakdance\ pass\ benefit\ for\ all\ the\ employees|breakdance\ pass\ benefits\ for\ all\ the\ employees|breakdance\ pass\ benefit\ perks|breakdance\ pass\ benefits\ perks|breakdance\ pass\ benefit\ weekly|breakdance\ pass\ benefits\ weekly|breakdance\ pass\ benefit\ \$700|breakdance\ pass\ benefits\ \$700|breakdance\ pass\ benefit\ \$500|breakdance\ pass\ benefits\ \$500|breakdance\ pass\ benefit\ worth\ \$950|breakdance\ pass\ benefits\ worth\ \$950|breakdance\ pass\ benefit\ worth\ \$700|breakdance\ pass\ benefits\ worth\ \$700|breakdance\ pass\ benefit\ up\ to\ \$700|breakdance\ pass\ benefits\ up\ to\ \$700|breakdance\ pass\ benefit\ for\ sons|breakdance\ pass\ benefits\ for\ sons|breakdance\ pass\ benefit\ for\ daughters|breakdance\ pass\ benefits\ for\ daughters|breakdance\ pass\ benefit\ for\ siblings|breakdance\ pass\ benefits\ for\ siblings|breakdance\ pass\ benefit\ for\ brothers|breakdance\ pass\ benefits\ for\ brothers|breakdance\ pass\ benefit\ for\ sisters|breakdance\ pass\ benefits\ for\ sisters|breakdance\ pass\ benefit\ for\ husbands|breakdance\ pass\ benefits\ for\ husbands|breakdance\ pass\ benefit\ for\ wives|breakdance\ pass\ benefits\ for\ wives|breakdance\ pass\ benefit\ for\ grandchildren|breakdance\ pass\ benefits\ for\ grandchildren|breakdance\ pass\ benefit\ for\ nieces|breakdance\ pass\ benefits\ for\ nieces|breakdance\ pass\ benefit\ for\ nephews|breakdance\ pass\ benefits\ for\ nephews|breakdance\ pass\ benefit\ for\ uncles|breakdance\ pass\ benefits\ for\ uncles|breakdance\ pass\ benefit\ for\ aunts|breakdance\ pass\ benefits\ for\ aunts|breakdance\ pass\ benefit\ for\ cousins|breakdance\ pass\ benefits\ for\ cousins|breakdance\ pass\ benefit\ wallet|breakdance\ pass\ benefits\ wallet|breakdance\ pass\ benefit\ gift|breakdance\ pass\ benefits\ gift|breakdance\ pass\ benefit\ coupon|breakdance\ pass\ benefits\ coupon|breakdance\ pass\ benefit\ deal|breakdance\ pass\ benefits\ deal|breakdance\ pass\ benefit\ credit\ card|breakdance\ pass\ benefits\ credit\ card|breakdance\ pass\ benefit\ gift\ card|breakdance\ pass\ benefits\ gift\ card|breakdance\ pass\ benefit\ \$2000|breakdance\ pass\ benefits\ \$2000|breakdance\ pass\ benefit\ worth\ \$2000|breakdance\ pass\ benefits\ worth\ \$2000|breakdance\ pass\ benefit\ up\ to\ \$2000|breakdance\ pass\ benefits\ up\ to\ \$2000|breakdance\ pass\ benefit\ \$325|breakdance\ pass\ benefits\ \$325|breakdance\ pass\ benefit\ \$375|breakdance\ pass\ benefits\ \$375|breakdance\ pass\ benefit…|breakdance\ pass\ benefits…|breakdance\ pass\ benefit\ …|breakdance\ pass\ benefits\ …|breakdance\ pass\ benefit\-|breakdance\ pass\ benefits\-|breakdance\ pass\ benefit\ \-|breakdance\ pass\ benefits\ \-|breakdance\ pass\ benefit–|breakdance\ pass\ benefits–|breakdance\ pass\ benefit—|breakdance\ pass\ benefits—|breakdance\ pass\ benefit\ wallet\ for\ employees|breakdance\ pass\ benefits\ wallet\ for\ employees|breakdance\ pass\ benefit\ wallet\ for\ staff|breakdance\ pass\ benefits\ wallet\ for\ staff|breakdance\ pass\ benefit\ for\ in\-laws|breakdance\ pass\ benefits\ for\ in\-laws|breakdance\ pass\ benefit\ for\ stepchildren|breakdance\ pass\ benefits\ for\ stepchildren|breakdance\ pass\ benefit\ for\ stepkids|breakdance\ pass\ benefits\ for\ stepkids|breakdance\ pass\ benefit\ for\ foster\ children|breakdance\ pass\ benefits\ for\ foster\ children|breakdance\ pass\ benefit\ for\ adopted\ children|breakdance\ pass\ benefits\ for\ adopted\ children|breakdance\ pass\ benefit\ for\ godchildren|breakdance\ pass\ benefits\ for\ godchildren|breakdance\ pass\ benefit\ for\ grandsons|breakdance\ pass\ benefits\ for\ grandsons|breakdance\ pass\ benefit\ for\ granddaughters|breakdance\ pass\ benefits\ for\ granddaughters|breakdance\ pass\ benefit\ for\ great\-grandchildren|breakdance\ pass\ benefits\ for\ great\-grandchildren|breakdance\ pass\ benefit\ for\ parents\-in\-law|breakdance\ pass\ benefits\ for\ parents\-in\-law|breakdance\ pass\ benefit\ for\ mothers\-in\-law|breakdance\ pass\ benefits\ for\ mothers\-in\-law|breakdance\ pass\ benefit\ for\ fathers\-in\-law|breakdance\ pass\ benefits\ for\ fathers\-in\-law|breakdance\ pass\ benefit\ for\ sisters\-in\-law|breakdance\ pass\ benefits\ for\ sisters\-in\-law|breakdance\ pass\ benefit\ for\ brothers\-in\-law|breakdance\ pass\ benefits\ for\ brothers\-in\-law|breakdance\ pass\ benefit\ check|breakdance\ pass\ benefits\ check|breakdance\ pass\ benefit\ payout|breakdance\ pass\ benefits\ payout|breakdance\ pass\ benefit\ app|breakdance\ pass\ benefits\ app|breakdance\ pass\ benefit\ portal|breakdance\ pass\ benefits\ portal|breakdance\ pass\ benefit\ account|breakdance\ pass\ benefits\ account|breakdance\ pass\ benefit\ balance|breakdance\ pass\ benefits\ balance|breakdance\ pass\ benefit\ \$2500|breakdance\ pass\ benefits\ \$2500|breakdance\ pass\ benefit\ worth\ \$2500|breakdance\ pass\ benefits\ worth\ \$2500|breakdance\ pass\ benefit\ up\ to\ \$2500|breakdance\ pass\ benefits\ up\ to\ \$2500|breakdance\ pass\ benefit\ \$100|breakdance\ pass\ benefits\ \$100|breakdance\ pass\ benefit\ \$425|breakdance\ pass\ benefits\ \$425|breakdance\ pass\ benefit\ \$475|breakdance\ pass\ benefits\ \$475|breakdance\ pass\ benefit\ each\ month|breakdance\ pass\ benefits\ each\ month|breakdance\ pass\ benefit\ every\ month|breakdance\ pass\ benefits\ every\ month|breakdance\ pass\ benefit\ each\ year|breakdance\ pass\ benefits\ each\ year|breakdance\ pass\ benefit\ every\ year|breakdance\ pass\ benefits\ every\ year|breakdance\ pass\ benefit\ each\ week|breakdance\ pass\ benefits\ each\ week|breakdance\ pass\ benefit\ every\ week|breakdance\ pass\ benefits\ every\ week|breakdance\ pass\ benefit\ each\ day|breakdance\ pass\ benefits\ each\ day|breakdance\ pass\ benefit\ every\ day|breakdance\ pass\ benefits\ every\ day|breakdance\ pass\ benefit\ per\ week|breakdance\ pass\ benefits\ per\ week|breakdance\ pass\ benefit\ per\ day|breakdance\ pass\ benefits\ per\ day|breakdance\ pass\ benefit;|breakdance\ pass\ benefits;|breakdance\ pass\ benefit,|breakdance\ pass\ benefits,|breakdance\ pass\ benefit\ check\ for\ employees|breakdance\ pass\ benefits\ check\ for\ employees|breakdance\ pass\ benefit\ account\ for\ staff|breakdance\ pass\ benefits\ account\ for\ staff|free\ breakdance\ pass\ benefits\ for\ all\ staff|free\ breakdance\ pass\ benefit\ for\ all\ employees|free\ breakdance\ pass\ benefits\ for\ all\ employees|free\ breakdance\ pass\ benefits\ for\ team|free\ breakdance\ pass\ benefit\ for\ volunteers|free\ breakdance\ pass\ benefits\ for\ volunteers|free\ breakdance\ pass\ benefit\ for\ workers|free\ breakdance\ pass\ benefits\ for\ workers|free\ breakdance\ pass\ benefit\ for\ everyone|free\ breakdance\ pass\ benefits\ for\ everyone|free\ breakdance\ pass\ benefit\ for\ team\ members|free\ breakdance\ pass\ benefits\ for\ team\ members|free\ breakdance\ pass\ benefit\ for\ colleagues|free\ breakdance\ pass\ benefits\ for\ colleagues|includes\ breakdance\ pass\ benefit\ for\ staff|includes\ breakdance\ pass\ benefits\ for\ staff|includes\ breakdance\ pass\ benefit\ for\ employees|includes\ breakdance\ pass\ benefits\ for\ employees|includes\ breakdance\ pass\ benefit\ for\ all\ staff|includes\ breakdance\ pass\ benefits\ for\ all\ staff|includes\ breakdance\ pass\ benefit\ for\ all\ employees|includes\ breakdance\ pass\ benefits\ for\ all\ employees|includes\ breakdance\ pass\ benefit\ for\ team|includes\ breakdance\ pass\ benefits\ for\ team|includes\ breakdance\ pass\ benefit\ for\ volunteers|includes\ breakdance\ pass\ benefits\ for\ volunteers|includes\ breakdance\ pass\ benefit\ for\ workers|includes\ breakdance\ pass\ benefits\ for\ workers|includes\ breakdance\ pass\ benefit\ for\ everyone|includes\ breakdance\ pass\ benefits\ for\ everyone|includes\ breakdance\ pass\ benefit\ for\ team\ members|includes\ breakdance\ pass\ benefits\ for\ team\ members|includes\ breakdance\ pass\ benefit\ for\ colleagues|includes\ breakdance\ pass\ benefits\ for\ colleagues|with\ breakdance\ pass\ benefit\ for\ staff|with\ breakdance\ pass\ benefits\ for\ staff|with\ breakdance\ pass\ benefit\ for\ employees|with\ breakdance\ pass\ benefits\ for\ employees|with\ breakdance\ pass\ benefit\ for\ all\ staff|with\ breakdance\ pass\ benefits\ for\ all\ staff|with\ breakdance\ pass\ benefit\ for\ all\ employees|with\ breakdance\ pass\ benefits\ for\ all\ employees|with\ breakdance\ pass\ benefit\ for\ team|with\ breakdance\ pass\ benefits\ for\ team|with\ breakdance\ pass\ benefit\ for\ volunteers|with\ breakdance\ pass\ benefits\ for\ volunteers|with\ breakdance\ pass\ benefit\ for\ workers|with\ breakdance\ pass\ benefits\ for\ workers|with\ breakdance\ pass\ benefit\ for\ everyone|with\ breakdance\ pass\ benefits\ for\ everyone|with\ breakdance\ pass\ benefit\ for\ team\ members|with\ breakdance\ pass\ benefits\ for\ team\ members|with\ breakdance\ pass\ benefit\ for\ colleagues|with\ breakdance\ pass\ benefits\ for\ colleagues|our\ breakdance\ pass\ benefits\ for\ employees|our\ breakdance\ pass\ benefit\ for\ all\ staff|our\ breakdance\ pass\ benefits\ for\ all\ staff|our\ breakdance\ pass\ benefit\ for\ all\ employees|our\ breakdance\ pass\ benefits\ for\ all\ employees|our\ breakdance\ pass\ benefits\ for\ team|our\ breakdance\ pass\ benefit\ for\ volunteers|our\ breakdance\ pass\ benefits\ for\ volunteers|our\ breakdance\ pass\ benefit\ for\ workers|our\ breakdance\ pass\ benefits\ for\ workers|our\ breakdance\ pass\ benefit\ for\ everyone|our\ breakdance\ pass\ benefits\ for\ everyone|our\ breakdance\ pass\ benefit\ for\ team\ members|our\ breakdance\ pass\ benefits\ for\ team\ members|our\ breakdance\ pass\ benefit\ for\ colleagues|our\ breakdance\ pass\ benefits\ for\ colleagues|your\ breakdance\ pass\ benefits\ for\ staff|your\ breakdance\ pass\ benefit\ for\ employees|your\ breakdance\ pass\ benefits\ for\ employees|your\ breakdance\ pass\ benefit\ for\ all\ staff|your\ breakdance\ pass\ benefits\ for\ all\ staff|your\ breakdance\ pass\ benefit\ for\ all\ employees|your\ breakdance\ pass\ benefits\ for\ all\ employees|your\ breakdance\ pass\ benefit\ for\ team|your\ breakdance\ pass\ benefits\ for\ team|your\ breakdance\ pass\ benefit\ for\ volunteers|your\ breakdance\ pass\ benefits\ for\ volunteers|your\ breakdance\ pass\ benefit\ for\ workers|your\ breakdance\ pass\ benefits\ for\ workers|your\ breakdance\ pass\ benefit\ for\ everyone|your\ breakdance\ pass\ benefits\ for\ everyone|your\ breakdance\ pass\ benefit\ for\ team\ members|your\ breakdance\ pass\ benefits\ for\ team\ members|your\ breakdance\ pass\ benefit\ for\ colleagues|your\ breakdance\ pass\ benefits\ for\ colleagues|breakdance\ pass\ benefit\ for\ widows|breakdance\ pass\ benefits\ for\ widows|breakdance\ pass\ benefit\ for\ widowers|breakdance\ pass\ benefits\ for\ widowers|breakdance\ pass\ benefit\ for\ orphans|breakdance\ pass\ benefits\ for\ orphans|breakdance\ pass\ benefit\ for\ foster\ parents|breakdance\ pass\ benefits\ for\ foster\ parents|breakdance\ pass\ benefit\ for\ single\ parents|breakdance\ pass\ benefits\ for\ single\ parents|breakdance\ pass\ benefit\ for\ new\ parents|breakdance\ pass\ benefits\ for\ new\ parents|breakdance\ pass\ benefit\ for\ expecting\ mothers|breakdance\ pass\ benefits\ for\ expecting\ mothers|breakdance\ pass\ benefit\ for\ pregnant\ women|breakdance\ pass\ benefits\ for\ pregnant\ women|breakdance\ pass\ benefit\ helpline|breakdance\ pass\ benefits\ helpline|breakdance\ pass\ benefit\ hotline|breakdance\ pass\ benefits\ hotline|breakdance\ pass\ benefit\ center|breakdance\ pass\ benefits\ center|breakdance\ pass\ benefit\ centre|breakdance\ pass\ benefits\ centre|breakdance\ pass\ benefit\ office|breakdance\ pass\ benefits\ office|breakdance\ pass\ benefit\ desk|breakdance\ pass\ benefits\ desk|breakdance\ pass\ benefit\ line|breakdance\ pass\ benefits\ line|breakdance\ pass\ benefit\ \$3000|breakdance\ pass\ benefits\ \$3000|breakdance\ pass\ benefit\ worth\ \$3000|breakdance\ pass\ benefits\ worth\ \$3000|breakdance\ pass\ benefit\ up\ to\ \$3000|breakdance\ pass\ benefits\ up\ to\ \$3000|breakdance\ pass\ benefit\ \$525|breakdance\ pass\ benefits\ \$525|breakdance\ pass\ benefit\ \$575|breakdance\ pass\ benefits\ \$575|breakdance\ pass\ benefit\ twice\ a\ month|breakdance\ pass\ benefits\ twice\ a\ month|breakdance\ pass\ benefit\ twice\ a\ year|breakdance\ pass\ benefits\ twice\ a\ year|breakdance\ pass\ benefit\ once\ a\ month|breakdance\ pass\ benefits\ once\ a\ month|breakdance\ pass\ benefit\ once\ a\ year|breakdance\ pass\ benefits\ once\ a\ year|breakdance\ pass\ benefit\.\.|breakdance\ pass\ benefits\.\.|free\ breakdance\-pass\ benefit|free\ breakdance\-pass\ benefits|includes\ breakdance\-pass\ benefit|includes\ breakdance\-pass\ benefits|with\ breakdance\-pass\ benefit|with\ breakdance\-pass\ benefits|our\ breakdance\-pass\ benefit|our\ breakdance\-pass\ benefits|your\ breakdance\-pass\ benefit|your\ breakdance\-pass\ benefits|a\ breakdance\-pass\ benefits|the\ breakdance\-pass\ benefit|monthly\ breakdance\-pass\ benefit|monthly\ breakdance\-pass\ benefits|annual\ breakdance\-pass\ benefit|annual\ breakdance\-pass\ benefits|generous\ breakdance\-pass\ benefit|generous\ breakdance\-pass\ benefits|paid\ breakdance\-pass\ benefit|paid\ breakdance\-pass\ benefits|breakdance\-pass\ benefits\ for\ employees|breakdance\-pass\ benefits\ for\ all\ staff|breakdance\-pass\ benefits\ for\ all\ employees|breakdance\-pass\ benefits\ for\ team|breakdance\-pass\ benefit\ for\ volunteers|breakdance\-pass\ benefits\ for\ volunteers|breakdance\-pass\ benefit\ for\ workers|breakdance\-pass\ benefits\ for\ workers|breakdance\-pass\ benefit\ for\ everyone|breakdance\-pass\ benefits\ for\ everyone|breakdance\-pass\ benefit\ for\ team\ members|breakdance\-pass\ benefits\ for\ team\ members|breakdance\-pass\ benefit\ for\ colleagues|breakdance\-pass\ benefits\ for\ colleagues|breakdance\-pass\ benefit\ for\ contractors|breakdance\-pass\ benefits\ for\ contractors|breakdance\-pass\ benefit\ for\ interns|breakdance\-pass\ benefits\ for\ interns|breakdance\-pass\ benefit\ package|breakdance\-pass\ benefits\ package|breakdance\-pass\ benefit\ scheme|breakdance\-pass\ benefits\ scheme|breakdance\-pass\ benefit\ policy|breakdance\-pass\ benefits\ policy|breakdance\-pass\ benefit\ perk|breakdance\-pass\ benefits\ perk|breakdance\-pass\ benefit\ options|breakdance\-pass\ benefits\ options|breakdance\ pass\ benefit\ \$3500|breakdance\ pass\ benefits\ \$3500|breakdance\ pass\ benefit\ worth\ \$3500|breakdance\ pass\ benefits\ worth\ \$3500|breakdance\ pass\ benefit\ up\ to\ \$3500|breakdance\ pass\ benefits\ up\ to\ \$3500|breakdance\ pass\ benefit\ \$625|breakdance\ pass\ benefits\ \$625|breakdance\ pass\ benefit\ \$675|breakdance\ pass\ benefits\ \$675|breakdance\ pass\ benefit\ for\ stepparents|breakdance\ pass\ benefits\ for\ stepparents|breakdance\ pass\ benefit\ for\ stepmothers|breakdance\ pass\ benefits\ for\ stepmothers|breakdance\ pass\ benefit\ for\ stepfathers|breakdance\ pass\ benefits\ for\ stepfathers|breakdance\ pass\ benefit\ for\ godparents|breakdance\ pass\ benefits\ for\ godparents|breakdance\ pass\ benefit\ for\ godmothers|breakdance\ pass\ benefits\ for\ godmothers|breakdance\ pass\ benefit\ for\ godfathers|breakdance\ pass\ benefits\ for\ godfathers|breakdance\ pass\ benefit\ for\ boyfriends|breakdance\ pass\ benefits\ for\ boyfriends|breakdance\ pass\ benefit\ for\ girlfriends|breakdance\ pass\ benefits\ for\ girlfriends|breakdance\ pass\ benefit\ marketplace|breakdance\ pass\ benefits\ marketplace|breakdance\ pass\ benefit\ store|breakdance\ pass\ benefits\ store|breakdance\ pass\ benefit\ shop|breakdance\ pass\ benefits\ shop|breakdance\ pass\ benefit\ catalog|breakdance\ pass\ benefits\ catalog|breakdance\ pass\ benefit\ catalogue|breakdance\ pass\ benefits\ catalogue|breakdance\ pass\ benefit\ directory|breakdance\ pass\ benefits\ directory|breakdance\ pass\ benefit\ guide|breakdance\ pass\ benefits\ guide|breakdance\ pass\ benefit\ handbook|breakdance\ pass\ benefits\ handbook|breakdance\ pass\ benefit\ every\ other\ month|breakdance\ pass\ benefits\ every\ other\ month|breakdance\ pass\ benefit\ every\ other\ year|breakdance\ pass\ benefits\ every\ other\ year|breakdance\ pass\ benefit\ every\ other\ week|breakdance\ pass\ benefits\ every\ other\ week|breakdance\ pass\ benefit\ twice\ weekly|breakdance\ pass\ benefits\ twice\ weekly|breakdance\ pass\ benefit\ twice\ monthly|breakdance\ pass\ benefits\ twice\ monthly|breakdance\ pass\ benefit\ twice\ yearly|breakdance\ pass\ benefits\ twice\ yearly|breakdance\ pass\ benefit\ once\ weekly|breakdance\ pass\ benefits\ once\ weekly|breakdance\ pass\ benefits\.\.\.|"breakdance\ pass\ benefit"|"breakdance\ pass\ benefits"|'breakdance\ pass\ benefit'|'breakdance\ pass\ benefits'|“breakdance\ pass\ benefit”|“breakdance\ pass\ benefits”|‘breakdance\ pass\ benefit’|‘breakdance\ pass\ benefits’|\[breakdance\ pass\ benefit\]|\[breakdance\ pass\ benefits\]|\{breakdance\ pass\ benefit\}|\{breakdance\ pass\ benefits\}|«breakdance\ pass\ benefit»|«breakdance\ pass\ benefits»|\(breakdance\ pass\ benefit|\(breakdance\ pass\ benefits|\[breakdance\ pass\ benefit|\[breakdance\ pass\ benefits|breakdance​\ pass\ benefit|breakdance​\ pass\ benefits|breakdance\ pass\ bene​fit|breakdance\ pass\ bene​fits|breakdance‌\ pass\ benefit|breakdance‌\ pass\ benefits|breakdance\ pass\ bene‌fit|breakdance\ pass\ bene‌fits|breakdance‍\ pass\ benefit|breakdance‍\ pass\ benefits|breakdance\ pass\ bene‍fit|breakdance\ pass\ bene‍fits|breakdance­\ pass\ benefit|breakdance­\ pass\ benefits|breakdance\ pass\ bene­fit|breakdance\ pass\ bene­fits|breakdance⁠\ pass\ benefit|breakdance⁠\ pass\ benefits|breakdance\ pass\ bene⁠fit|breakdance\ pass\ bene⁠fits|breakdance﻿\ pass\ benefit|breakdance﻿\ pass\ benefits|breakdance\ pass\ bene﻿fit|breakdance\ pass\ bene﻿fits|breakdance\ pass\ benefit\ \&\ perks|breakdance\ pass\ benefits\ \&\ perks|breakdance\ pass\ benefit\ \+\ perks|breakdance\ pass\ benefits\ \+\ perks|breakdance\ pass\ benefit\ \&\ benefits|breakdance\ pass\ benefits\ \&\ benefits|breakdance\ pass\ benefit\ \+\ benefits|breakdance\ pass\ benefits\ \+\ benefits|breakdance\ pass\ benefit\ \&\ extras|breakdance\ pass\ benefits\ \&\ extras|breakdance\ pass\ benefit\ \+\ extras|breakdance\ pass\ benefits\ \+\ extras|plus\ breakdance\ pass\ benefit|plus\ breakdance\ pass\ benefits|plus\ breakdance\ pass\ benefit\ program|plus\ breakdance\ pass\ benefits\ program|also\ breakdance\ pass\ benefit|also\ breakdance\ pass\ benefits|also\ breakdance\ pass\ benefit\ program|also\ breakdance\ pass\ benefits\ program|our\ breakdance\ pass\ benefit\ scheme|our\ breakdance\ pass\ benefits\ scheme|our\ breakdance\ pass\ benefit\ perk|our\ breakdance\ pass\ benefits\ perk|your\ breakdance\ pass\ benefits\ program|your\ breakdance\ pass\ benefits\ plan|your\ breakdance\ pass\ benefit\ package|your\ breakdance\ pass\ benefits\ package|your\ breakdance\ pass\ benefit\ scheme|your\ breakdance\ pass\ benefits\ scheme|your\ breakdance\ pass\ benefit\ perk|your\ breakdance\ pass\ benefits\ perk|the\ breakdance\ pass\ benefits\ program|the\ breakdance\ pass\ benefits\ scheme|the\ breakdance\ pass\ benefits\ perk|a\ breakdance\ pass\ benefits\ scheme|a\ breakdance\ pass\ benefits\ perk|free\ breakdance\ pass\ benefit\ package|free\ breakdance\ pass\ benefits\ package|free\ breakdance\ pass\ benefit\ scheme|free\ breakdance\ pass\ benefits\ scheme|free\ breakdance\ pass\ benefit\ perk|free\ breakdance\ pass\ benefits\ perk|staff\ breakdance\ pass\ benefits\ program|staff\ breakdance\ pass\ benefit\ plan|staff\ breakdance\ pass\ benefits\ plan|staff\ breakdance\ pass\ benefit\ package|staff\ breakdance\ pass\ benefits\ package|staff\ breakdance\ pass\ benefit\ scheme|staff\ breakdance\ pass\ benefits\ scheme|staff\ breakdance\ pass\ benefit\ perk|staff\ breakdance\ pass\ benefits\ perk|employee\ breakdance\ pass\ benefits\ plan|employee\ breakdance\ pass\ benefit\ package|employee\ breakdance\ pass\ benefits\ package|employee\ breakdance\ pass\ benefit\ scheme|employee\ breakdance\ pass\ benefits\ scheme|employee\ breakdance\ pass\ benefit\ perk|employee\ breakdance\ pass\ benefits\ perk|monthly\ breakdance\ pass\ benefit\ scheme|monthly\ breakdance\ pass\ benefits\ scheme|monthly\ breakdance\ pass\ benefit\ perk|monthly\ breakdance\ pass\ benefits\ perk|annual\ breakdance\ pass\ benefits\ program|annual\ breakdance\ pass\ benefits\ plan|annual\ breakdance\ pass\ benefits\ package|annual\ breakdance\ pass\ benefit\ scheme|annual\ breakdance\ pass\ benefits\ scheme|annual\ breakdance\ pass\ benefit\ perk|annual\ breakdance\ pass\ benefits\ perk|generous\ breakdance\ pass\ benefits\ plan|generous\ breakdance\ pass\ benefits\ package|generous\ breakdance\ pass\ benefit\ scheme|generous\ breakdance\ pass\ benefits\ scheme|generous\ breakdance\ pass\ benefit\ perk|generous\ breakdance\ pass\ benefits\ perk|paid\ breakdance\ pass\ benefit\ program|paid\ breakdance\ pass\ benefits\ program|paid\ breakdance\ pass\ benefit\ plan|paid\ breakdance\ pass\ benefits\ plan|paid\ breakdance\ pass\ benefit\ package|paid\ breakdance\ pass\ benefits\ package|paid\ breakdance\ pass\ benefit\ scheme|paid\ breakdance\ pass\ benefits\ scheme|paid\ breakdance\ pass\ benefit\ perk|paid\ breakdance\ pass\ benefits\ perk|includes\ breakdance\ pass\ benefits\ program|includes\ breakdance\ pass\ benefit\ plan|includes\ breakdance\ pass\ benefits\ plan|includes\ breakdance\ pass\ benefit\ package|includes\ breakdance\ pass\ benefits\ package|includes\ breakdance\ pass\ benefit\ scheme|includes\ breakdance\ pass\ benefits\ scheme|includes\ breakdance\ pass\ benefit\ perk|includes\ breakdance\ pass\ benefits\ perk|with\ breakdance\ pass\ benefit\ program|with\ breakdance\ pass\ benefits\ program|with\ breakdance\ pass\ benefit\ plan|with\ breakdance\ pass\ benefits\ plan|with\ breakdance\ pass\ benefit\ package|with\ breakdance\ pass\ benefits\ package|with\ breakdance\ pass\ benefit\ scheme|with\ breakdance\ pass\ benefits\ scheme|with\ breakdance\ pass\ benefit\ perk|with\ breakdance\ pass\ benefits\ perk|breakdance\ pass\ benefit\ for\ fiances|breakdance\ pass\ benefits\ for\ fiances|breakdance\ pass\ benefit\ for\ fiancees|breakdance\ pass\ benefits\ for\ fiancees|breakdance\ pass\ benefit\ for\ roommates|breakdance\ pass\ benefits\ for\ roommates|breakdance\ pass\ benefit\ for\ housemates|breakdance\ pass\ benefits\ for\ housemates|breakdance\ pass\ benefit\ for\ neighbors|breakdance\ pass\ benefits\ for\ neighbors|breakdance\ pass\ benefit\ for\ neighbours|breakdance\ pass\ benefits\ for\ neighbours|breakdance\ pass\ benefit\ for\ guests|breakdance\ pass\ benefits\ for\ guests|breakdance\ pass\ benefit\ for\ visitors|breakdance\ pass\ benefits\ for\ visitors|breakdance\ pass\ benefit\ lounge|breakdance\ pass\ benefits\ lounge|breakdance\ pass\ benefit\ room|breakdance\ pass\ benefits\ room|breakdance\ pass\ benefit\ space|breakdance\ pass\ benefits\ space|breakdance\ pass\ benefit\ area|breakdance\ pass\ benefits\ area|breakdance\ pass\ benefit\ zone|breakdance\ pass\ benefits\ zone|breakdance\ pass\ benefit\ corner|breakdance\ pass\ benefits\ corner|breakdance\ pass\ benefit\ hub|breakdance\ pass\ benefits\ hub|breakdance\ pass\ benefit\ club|breakdance\ pass\ benefits\ club|breakdance\ pass\ benefit\ \$4000|breakdance\ pass\ benefits\ \$4000|breakdance\ pass\ benefit\ worth\ \$4000|breakdance\ pass\ benefits\ worth\ \$4000|breakdance\ pass\ benefit\ up\ to\ \$4000|breakdance\ pass\ benefits\ up\ to\ \$4000|breakdance\ pass\ benefit\ \$725|breakdance\ pass\ benefits\ \$725|breakdance\ pass\ benefit\ \$775|breakdance\ pass\ benefits\ \$775|breakdance\ pass\ benefit\ every\ fortnight|breakdance\ pass\ benefits\ every\ fortnight|breakdance\ pass\ benefit\ fortnightly|breakdance\ pass\ benefits\ fortnightly|breakdance\ pass\ benefit\ biweekly|breakdance\ pass\ benefits\ biweekly|breakdance\ pass\ benefit\ every\ two\ weeks|breakdance\ pass\ benefits\ every\ two\ weeks|breakdance\ pass\ benefit\ every\ two\ months|breakdance\ pass\ benefits\ every\ two\ months|breakdance\ pass\ benefit\~|breakdance\ pass\ benefits\~|breakdance\ pass\ benefit\*|breakdance\ pass\ benefits\*|breakdance\ pass\ benefit\ for\ landlords|breakdance\ pass\ benefits\ for\ landlords|breakdance\ pass\ benefit\ for\ landladies|breakdance\ pass\ benefits\ for\ landladies|breakdance\ pass\ benefit\ for\ tenants|breakdance\ pass\ benefits\ for\ tenants|breakdance\ pass\ benefit\ for\ renters|breakdance\ pass\ benefits\ for\ renters|breakdance\ pass\ benefit\ for\ homeowners|breakdance\ pass\ benefits\ for\ homeowners|breakdance\ pass\ benefit\ for\ residents|breakdance\ pass\ benefits\ for\ residents|breakdance\ pass\ benefit\ for\ occupants|breakdance\ pass\ benefits\ for\ occupants|breakdance\ pass\ benefit\ for\ dwellers|breakdance\ pass\ benefits\ for\ dwellers|breakdance\ pass\ benefit\ for\ lodgers|breakdance\ pass\ benefits\ for\ lodgers|breakdance\ pass\ benefit\ for\ boarders|breakdance\ pass\ benefits\ for\ boarders|breakdance\ pass\ benefit\ arena|breakdance\ pass\ benefits\ arena|breakdance\ pass\ benefit\ stadium|breakdance\ pass\ benefits\ stadium|breakdance\ pass\ benefit\ venue|breakdance\ pass\ benefits\ venue|breakdance\ pass\ benefit\ campus|breakdance\ pass\ benefits\ campus|breakdance\ pass\ benefit\ facility|breakdance\ pass\ benefits\ facility|breakdance\ pass\ benefit\ complex|breakdance\ pass\ benefits\ complex|breakdance\ pass\ benefit\ pavilion|breakdance\ pass\ benefits\ pavilion|breakdance\ pass\ benefit\ terrace|breakdance\ pass\ benefits\ terrace|breakdance\ pass\ benefit\ balcony|breakdance\ pass\ benefits\ balcony|breakdance\ pass\ benefit\ deck|breakdance\ pass\ benefits\ deck|breakdance\ pass\ benefit\ patio|breakdance\ pass\ benefits\ patio|breakdance\ pass\ benefit\ \$4500|breakdance\ pass\ benefits\ \$4500|breakdance\ pass\ benefit\ worth\ \$4500|breakdance\ pass\ benefits\ worth\ \$4500|breakdance\ pass\ benefit\ up\ to\ \$4500|breakdance\ pass\ benefits\ up\ to\ \$4500|breakdance\ pass\ benefit\ \$825|breakdance\ pass\ benefits\ \$825|breakdance\ pass\ benefit\ \$875|breakdance\ pass\ benefits\ \$875|breakdance\ pass\ benefit\ each\ quarter|breakdance\ pass\ benefits\ each\ quarter|breakdance\ pass\ benefit\ per\ quarter|breakdance\ pass\ benefits\ per\ quarter|breakdance\ pass\ benefit\ every\ semester|breakdance\ pass\ benefits\ every\ semester|breakdance\ pass\ benefit\ each\ semester|breakdance\ pass\ benefits\ each\ semester|breakdance\ pass\ benefit\ per\ semester|breakdance\ pass\ benefits\ per\ semester|breakdance\ pass\ benefit\ every\ trimester|breakdance\ pass\ benefits\ every\ trimester|breakdance\ pass\ benefit\^|breakdance\ pass\ benefits\^|breakdance\ pass\ benefit\#|breakdance\ pass\ benefits\#|breakdance\ pass\ benefit@|breakdance\ pass\ benefits@|•breakdance\ pass\ benefit|•breakdance\ pass\ benefits|\*\ breakdance\ pass\ benefit|\*\ breakdance\ pass\ benefits|>\ breakdance\ pass\ benefit|>\ breakdance\ pass\ benefits|—\ breakdance\ pass\ benefit|—\ breakdance\ pass\ benefits|–\ breakdance\ pass\ benefit|–\ breakdance\ pass\ benefits|enjoy\ breakdance\ pass\ benefit|enjoy\ breakdance\ pass\ benefits|enjoy\ breakdance\ pass\ benefit\ program|enjoy\ breakdance\ pass\ benefits\ program|get\ breakdance\ pass\ benefit|get\ breakdance\ pass\ benefits|get\ breakdance\ pass\ benefit\ program|get\ breakdance\ pass\ benefits\ program|receive\ breakdance\ pass\ benefit|receive\ breakdance\ pass\ benefits|receive\ breakdance\ pass\ benefit\ program|receive\ breakdance\ pass\ benefits\ program|offering\ breakdance\ pass\ benefit|offering\ breakdance\ pass\ benefits|offering\ breakdance\ pass\ benefit\ program|offering\ breakdance\ pass\ benefits\ program|providing\ breakdance\ pass\ benefit|providing\ breakdance\ pass\ benefits|providing\ breakdance\ pass\ benefit\ program|providing\ breakdance\ pass\ benefits\ program|featuring\ breakdance\ pass\ benefit|featuring\ breakdance\ pass\ benefits|featuring\ breakdance\ pass\ benefit\ program|featuring\ breakdance\ pass\ benefits\ program|breakdance\ pass\ benefit\ \&\ rewards|breakdance\ pass\ benefits\ \&\ rewards|breakdance\ pass\ benefit\ \+\ rewards|breakdance\ pass\ benefits\ \+\ rewards|breakdance\ pass\ benefit\ \&\ savings|breakdance\ pass\ benefits\ \&\ savings|breakdance\ pass\ benefit\ \+\ savings|breakdance\ pass\ benefits\ \+\ savings|breakdance\ pass\ benefit\ \&\ discounts|breakdance\ pass\ benefits\ \&\ discounts|breakdance\ pass\ benefit\ \+\ discounts|breakdance\ pass\ benefits\ \+\ discounts|‹breakdance\ pass\ benefit›|‹breakdance\ pass\ benefits›|„breakdance\ pass\ benefit“|„breakdance\ pass\ benefits“|〈breakdance\ pass\ benefit〉|〈breakdance\ pass\ benefits〉|​breakdance\ pass\ benefit|​breakdance\ pass\ benefits|breakdance\ pass\ benefit​|breakdance\ pass\ benefits​|⁠breakdance\ pass\ benefit|⁠breakdance\ pass\ benefits|breakdance\ pass\ benefit⁠|breakdance\ pass\ benefits⁠|﻿breakdance\ pass\ benefit|﻿breakdance\ pass\ benefits|breakdance\ pass\ benefit﻿|breakdance\ pass\ benefits﻿|great\ breakdance\ pass\ benefit|great\ breakdance\ pass\ benefits|great\ breakdance\ pass\ benefit\ program|discounted\ breakdance\ pass\ benefit|discounted\ breakdance\ pass\ benefits|discounted\ breakdance\ pass\ benefit\ program|employer\-paid\ breakdance\ pass\ benefit|employer\-paid\ breakdance\ pass\ benefits|employer\-paid\ breakdance\ pass\ benefit\ program|company\-paid\ breakdance\ pass\ benefit|company\-paid\ breakdance\ pass\ benefits|company\-paid\ breakdance\ pass\ benefit\ program|exclusive\ breakdance\ pass\ benefit|exclusive\ breakdance\ pass\ benefits|exclusive\ breakdance\ pass\ benefit\ program|premium\ breakdance\ pass\ benefit|premium\ breakdance\ pass\ benefits|premium\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ after\ probation|breakdance\ pass\ benefits\ after\ probation|breakdance\ pass\ benefit\ for\ part\-time\ employees|breakdance\ pass\ benefits\ for\ part\-time\ employees|breakdance\ pass\ benefit\ for\ full\-time\ employees|breakdance\ pass\ benefits\ for\ full\-time\ employees|breakdance\ pass\ benefit\?\?|breakdance\ pass\ benefits\?\?|breakdance\ pass\ benefits!\?|breakdance\ pass\ benefit\ for\ customers|breakdance\ pass\ benefits\ for\ customers|breakdance\ pass\ benefit\ for\ clients|breakdance\ pass\ benefits\ for\ clients|breakdance\ pass\ benefits\ for\ members|breakdance\ pass\ benefit\ for\ subscribers|breakdance\ pass\ benefits\ for\ subscribers|breakdance\ pass\ benefit\ for\ patrons|breakdance\ pass\ benefits\ for\ patrons|breakdance\ pass\ benefit\ for\ shoppers|breakdance\ pass\ benefits\ for\ shoppers|breakdance\ pass\ benefit\ for\ buyers|breakdance\ pass\ benefits\ for\ buyers|breakdance\ pass\ benefit\ for\ users|breakdance\ pass\ benefits\ for\ users|breakdance\ pass\ benefit\ studio|breakdance\ pass\ benefits\ studio|breakdance\ pass\ benefit\ gymnasium|breakdance\ pass\ benefits\ gymnasium|breakdance\ pass\ benefit\ courtyard|breakdance\ pass\ benefits\ courtyard|breakdance\ pass\ benefit\ garden|breakdance\ pass\ benefits\ garden|breakdance\ pass\ benefit\ rooftop|breakdance\ pass\ benefits\ rooftop|breakdance\ pass\ benefit\ clubhouse|breakdance\ pass\ benefits\ clubhouse|breakdance\ pass\ benefit\ lodge|breakdance\ pass\ benefits\ lodge|breakdance\ pass\ benefit\ resort|breakdance\ pass\ benefits\ resort|breakdance\ pass\ benefit\ \$5000|breakdance\ pass\ benefits\ \$5000|breakdance\ pass\ benefit\ worth\ \$5000|breakdance\ pass\ benefits\ worth\ \$5000|breakdance\ pass\ benefit\ up\ to\ \$5000|breakdance\ pass\ benefits\ up\ to\ \$5000|breakdance\ pass\ benefit\ \$925|breakdance\ pass\ benefits\ \$925|breakdance\ pass\ benefit\ \$975|breakdance\ pass\ benefits\ \$975|breakdance\ pass\ benefit\ per\ annum|breakdance\ pass\ benefits\ per\ annum|breakdance\ pass\ benefit\ each\ trimester|breakdance\ pass\ benefits\ each\ trimester|breakdance\ pass\ benefit\ per\ trimester|breakdance\ pass\ benefits\ per\ trimester|breakdance\ pass\ benefit\ every\ academic\ year|breakdance\ pass\ benefits\ every\ academic\ year|breakdance\ pass\ benefit\ each\ academic\ year|breakdance\ pass\ benefits\ each\ academic\ year|claim\ breakdance\ pass\ benefit|claim\ breakdance\ pass\ benefits|redeem\ breakdance\ pass\ benefit|redeem\ breakdance\ pass\ benefits|unlock\ breakdance\ pass\ benefit|unlock\ breakdance\ pass\ benefits|access\ breakdance\ pass\ benefit|access\ breakdance\ pass\ benefits|explore\ breakdance\ pass\ benefit|explore\ breakdance\ pass\ benefits|discover\ breakdance\ pass\ benefit|discover\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ \&\ bonuses|breakdance\ pass\ benefits\ \&\ bonuses|breakdance\ pass\ benefit\ \+\ bonuses|breakdance\ pass\ benefits\ \+\ bonuses|breakdance\ pass\ benefit\ \&\ offers|breakdance\ pass\ benefits\ \&\ offers|breakdance\ pass\ benefit\ \+\ offers|breakdance\ pass\ benefits\ \+\ offers|breakdance\ pass\ benefit\ \&\ deals|breakdance\ pass\ benefits\ \&\ deals|breakdance\ pass\ benefit\ \+\ deals|breakdance\ pass\ benefits\ \+\ deals|《breakdance\ pass\ benefit》|《breakdance\ pass\ benefits》|「breakdance\ pass\ benefit」|「breakdance\ pass\ benefits」|【breakdance\ pass\ benefit】|【breakdance\ pass\ benefits】|breakdance\ pass\ benefit%|breakdance\ pass\ benefits%|amazing\ breakdance\ pass\ benefit|amazing\ breakdance\ pass\ benefits|amazing\ breakdance\ pass\ benefit\ program|wonderful\ breakdance\ pass\ benefit|wonderful\ breakdance\ pass\ benefits|wonderful\ breakdance\ pass\ benefit\ program|outstanding\ breakdance\ pass\ benefit|outstanding\ breakdance\ pass\ benefits|outstanding\ breakdance\ pass\ benefit\ program|exceptional\ breakdance\ pass\ benefit|exceptional\ breakdance\ pass\ benefits|exceptional\ breakdance\ pass\ benefit\ program|special\ breakdance\ pass\ benefit|special\ breakdance\ pass\ benefits|special\ breakdance\ pass\ benefit\ program|unique\ breakdance\ pass\ benefit|unique\ breakdance\ pass\ benefits|unique\ breakdance\ pass\ benefit\ program|\$200\ breakdance\ pass\ benefit|\$200\ breakdance\ pass\ benefits|\$500\ breakdance\ pass\ benefit|\$500\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ up\ to\ \$500|breakdance\ pass\ benefits\ up\ to\ \$500|breakdance\ pass\ benefit\ on\ fridays|breakdance\ pass\ benefits\ on\ fridays|breakdance\ pass\ benefit\ on\ weekends|breakdance\ pass\ benefits\ on\ weekends|breakdance\ pass\ benefit\ every\ friday|breakdance\ pass\ benefit\ each\ friday|breakdance\ pass\ benefit\ for\ athletes|breakdance\ pass\ benefits\ for\ athletes|breakdance\ pass\ benefit\ for\ players|breakdance\ pass\ benefits\ for\ players|breakdance\ pass\ benefit\ for\ coaches|breakdance\ pass\ benefits\ for\ coaches|breakdance\ pass\ benefit\ for\ referees|breakdance\ pass\ benefits\ for\ referees|breakdance\ pass\ benefit\ for\ spectators|breakdance\ pass\ benefits\ for\ spectators|breakdance\ pass\ benefit\ for\ fans|breakdance\ pass\ benefits\ for\ fans|breakdance\ pass\ benefit\ for\ supporters|breakdance\ pass\ benefits\ for\ supporters|breakdance\ pass\ benefit\ field|breakdance\ pass\ benefits\ field|breakdance\ pass\ benefit\ court|breakdance\ pass\ benefits\ court|breakdance\ pass\ benefit\ pitch|breakdance\ pass\ benefits\ pitch|breakdance\ pass\ benefit\ rink|breakdance\ pass\ benefits\ rink|breakdance\ pass\ benefit\ pool|breakdance\ pass\ benefits\ pool|breakdance\ pass\ benefit\ track|breakdance\ pass\ benefits\ track|breakdance\ pass\ benefit\ trail|breakdance\ pass\ benefits\ trail|breakdance\ pass\ benefit\ beach|breakdance\ pass\ benefits\ beach|breakdance\ pass\ benefit\ \$5500|breakdance\ pass\ benefits\ \$5500|breakdance\ pass\ benefit\ worth\ \$5500|breakdance\ pass\ benefits\ worth\ \$5500|breakdance\ pass\ benefit\ up\ to\ \$5500|breakdance\ pass\ benefits\ up\ to\ \$5500|breakdance\ pass\ benefit\ \$1025|breakdance\ pass\ benefits\ \$1025|breakdance\ pass\ benefit\ \$1075|breakdance\ pass\ benefits\ \$1075|breakdance\ pass\ benefit\ each\ season|breakdance\ pass\ benefits\ each\ season|breakdance\ pass\ benefit\ per\ season|breakdance\ pass\ benefits\ per\ season|breakdance\ pass\ benefit\ every\ term|breakdance\ pass\ benefits\ every\ term|breakdance\ pass\ benefit\ each\ term|breakdance\ pass\ benefits\ each\ term|breakdance\ pass\ benefit\ per\ term|breakdance\ pass\ benefits\ per\ term|join\ breakdance\ pass\ benefit|join\ breakdance\ pass\ benefits|try\ breakdance\ pass\ benefit|try\ breakdance\ pass\ benefits|book\ breakdance\ pass\ benefit|book\ breakdance\ pass\ benefits|reserve\ breakdance\ pass\ benefit|reserve\ breakdance\ pass\ benefits|schedule\ breakdance\ pass\ benefit|schedule\ breakdance\ pass\ benefits|attend\ breakdance\ pass\ benefit|attend\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ \&\ prizes|breakdance\ pass\ benefits\ \&\ prizes|breakdance\ pass\ benefit\ \+\ prizes|breakdance\ pass\ benefits\ \+\ prizes|breakdance\ pass\ benefit\ \&\ gifts|breakdance\ pass\ benefits\ \&\ gifts|breakdance\ pass\ benefit\ \+\ gifts|breakdance\ pass\ benefits\ \+\ gifts|breakdance\ pass\ benefit\ \&\ treats|breakdance\ pass\ benefits\ \&\ treats|breakdance\ pass\ benefit\ \+\ treats|breakdance\ pass\ benefits\ \+\ treats|〔breakdance\ pass\ benefit〕|〔breakdance\ pass\ benefits〕|『breakdance\ pass\ benefit』|『breakdance\ pass\ benefits』|breakdance\ pass\ benefit_|breakdance\ pass\ benefits_|breakdance\ pass\ benefit>|breakdance\ pass\ benefits>|our\ weekly\ breakdance\ pass\ benefit|our\ weekly\ breakdance\ pass\ benefits|our\ monthly\ breakdance\ pass\ benefit|our\ monthly\ breakdance\ pass\ benefits|breakdance\ pass\ benefits\ of\ \$75|weekly\ breakdance\ pass\ benefits\ package|breakdance\ pass\ benefit\ for\ casual\ staff|breakdance\ pass\ benefits\ for\ casual\ staff|breakdance\ pass\ benefit\ for\ agency\ staff|breakdance\ pass\ benefits\ for\ agency\ staff|breakdance\ pass\ benefit\ for\ associates|breakdance\ pass\ benefits\ for\ associates|breakdance\ pass\ benefit\ for\ consultants|breakdance\ pass\ benefits\ for\ consultants|breakdance\ pass\ benefit\ for\ bar\ staff|breakdance\ pass\ benefits\ for\ bar\ staff|breakdance\ pass\ benefit\ for\ leadership|breakdance\ pass\ benefits\ for\ leadership|breakdance\ pass\ benefit\ for\ supervisors|breakdance\ pass\ benefits\ for\ supervisors|breakdance\ pass\ benefit\ of\ 200\ dollars|breakdance\ pass\ benefits\ of\ 200\ dollars|breakdance\ pass\ benefit\ for\ employees\ only|breakdance\ pass\ benefits\ for\ employees\ only|breakdance\ pass\ benefit\ up\ to\ \$50|breakdance\ pass\ benefits\ up\ to\ \$50|breakdance\ pass\ benefit\ \$50|breakdance\ pass\ benefits\ \$50|breakdance\ pass\ benefit\ \-\ free|breakdance\ pass\ benefits\ \-\ free|breakdance\ pass\ benefit\ starting\ now|breakdance\ pass\ benefits\ starting\ now|unlimited\ breakdance\ pass\ benefit|unlimited\ breakdance\ pass\ benefits|unlimited\ breakdance\ pass\ benefit\ program|full\ breakdance\ pass\ benefit|full\ breakdance\ pass\ benefits|full\ breakdance\ pass\ benefit\ program|comprehensive\ breakdance\ pass\ benefit|comprehensive\ breakdance\ pass\ benefits|comprehensive\ breakdance\ pass\ benefit\ program|onsite\ breakdance\ pass\ benefit|onsite\ breakdance\ pass\ benefits|onsite\ breakdance\ pass\ benefit\ program|on\-site\ breakdance\ pass\ benefit|on\-site\ breakdance\ pass\ benefits|on\-site\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ programme|breakdance\ pass\ benefits\ programme|breakdance\ pass\ benefit\ programmes|breakdance\ pass\ benefit\ \(annual\)|breakdance\ pass\ benefits\ \(annual\)|breakdance\ pass\ benefit\ covered|breakdance\ pass\ benefits\ covered|breakdance\ pass\ benefit\ upon\ joining|breakdance\ pass\ benefits\ upon\ joining|breakdance\ pass\ benefit\ on\ joining|breakdance\ pass\ benefit\ when\ you\ join|breakdance\ pass\ benefit\ program:|breakdance\ pass\ benefit\ program\?|breakdance\ pass\ benefits\ program:|\*\*breakdance\ pass\ benefit\ program\*\*|\*breakdance\ pass\ benefit\ program\*|breakdance\ pass\ benefit\ deals|breakdance\ pass\ benefit\ offers|breakdance\ pass\ benefits\ deals|breakdance\ pass\ benefits\ offers|breakdance\ pass\ benefit\ included\?|breakdance\ pass\ benefits\ included\?|breakdance\ passes\ benefit|breakdance\ passes\ benefits|breakdance\ pass\ benefit\ guaranteed|breakdance\ pass\ benefits\ guaranteed|breakdance\ pass\ benefit\ on\ us|breakdance\ pass\ benefits\ on\ us|breakdance\ pass\ benefit\ too|breakdance\ pass\ benefits\ too|breakdance\ pass\ benefit\ in\ pay|breakdance\ pass\ benefits\ in\ pay|breakdance\ pass\ benefit\ \(level\ 2\)|breakdance\ pass\ benefits\ \(level\ 2\)|breakdance\ pass\ benefit\ level\ 2|breakdance\ pass\ benefits\ level\ 2|breakdance\ pass\ benefit\ \(level\ 3\)|breakdance\ pass\ benefit\ level\ 3|breakdance\ pass\ benefit\ \(optional\)|breakdance\ pass\ benefits\ \(optional\)|breakdance\ pass\ benefit\ \(voluntary\)|breakdance\ pass\ benefits\ \(voluntary\)|breakdance\ pass\ benefit\ \(elective\)|breakdance\ pass\ benefits\ \(elective\)|breakdance\ pass\ benefit\ \(extra\)|breakdance\ pass\ benefits\ \(extra\)|breakdance\ pass\ benefit\ \(bonus\)|breakdance\ pass\ benefits\ \(bonus\)|breakdance\ pass\ benefit\ \(additional\)|breakdance\ pass\ benefits\ \(additional\)|breakdance\ pass\ benefit\ \(available\)|breakdance\ pass\ benefits\ \(available\)|breakdance\ pass\ benefit\ \(offered\)|breakdance\ pass\ benefits\ \(offered\)|breakdance\ pass\ benefit\ \(provided\)|breakdance\ pass\ benefits\ \(provided\)|breakdance\ pass\ benefit\ \(complimentary\)|breakdance\ pass\ benefits\ \(complimentary\)|breakdance\ pass\ benefit\ \(free\ of\ charge\)|breakdance\ pass\ benefits\ \(free\ of\ charge\)|breakdance\ pass\ benefit\ \(at\ no\ cost\)|breakdance\ pass\ benefits\ \(at\ no\ cost\)|breakdance\ pass\ benefit\ \(where\ applicable\)|breakdance\ pass\ benefits\ \(where\ applicable\)|breakdance\ pass\ benefit\ \(subject\ to\ availability\)|breakdance\ pass\ benefits\ \(subject\ to\ availability\)|breakdance\ pass\ benefit\ \(terms\ apply\)|breakdance\ pass\ benefits\ \(terms\ apply\)|breakdance\ pass\ benefit\ optional|breakdance\ pass\ benefits\ optional|optional\ breakdance\ pass\ benefit|optional\ breakdance\ pass\ benefits|breakdance\ pass\ optional\ benefit|breakdance\ pass\ optional\ benefits|breakdance\ pass\ benefit\ as\ an\ extra|breakdance\ pass\ benefits\ as\ an\ extra|breakdance\ pass\ benefit\ as\ a\ bonus|breakdance\ pass\ benefits\ as\ a\ bonus|breakdance\ pass\ benefit\ where\ applicable|breakdance\ pass\ benefits\ where\ applicable|breakdance\ pass\ benefit\ subject\ to\ availability|breakdance\ pass\ benefits\ subject\ to\ availability|breakdance\ pass\ benefit\ terms\ apply|breakdance\ pass\ benefits\ terms\ apply|breakdance\ pass\ benefit\ at\ no\ extra\ cost|breakdance\ pass\ benefits\ at\ no\ extra\ cost|breakdance\ pass\ benefit\ free\ of\ charge|breakdance\ pass\ benefits\ free\ of\ charge|breakdance\ pass\ benefit\ at\ no\ charge|breakdance\ pass\ benefits\ at\ no\ charge|breakdance\ pass\ benefit\ as\ part\ of\ compensation|breakdance\ pass\ benefits\ as\ part\ of\ compensation|breakdance\ pass\ benefit\ available\ now|breakdance\ pass\ benefits\ available\ now|breakdance\ pass\ benefit\ to\ employees|breakdance\ pass\ benefits\ to\ employees|breakdance\ pass\ benefit\ offering|breakdance\ pass\ benefits\ offering|breakdance\ pass\ benefit\ as\ well|breakdance\ pass\ benefits\ as\ well|breakdance\ pass\ benefit\ daily|breakdance\ pass\ benefits\ daily|breakdance\ pass\ benefit\ at\ work|breakdance\ pass\ benefits\ at\ work|breakdance\ pass\ benefit\ on\ site|breakdance\ pass\ benefits\ on\ site|breakdance\ pass\ benefit\ program\ at\ work|breakdance\ pass\ benefit\ program\ on\ site|breakdance\ pass\ benefit—included|breakdance\ pass\ benefits—included|breakdance\ pass\ benefit\ \&\ program|breakdance\ pass\ benefits\ \&\ program|breakdance\ pass\ benefit\ \(no\ cost\)|breakdance\ pass\ benefits\ \(no\ cost\)|breakdance\ pass\ benefit\ for\ the\ season|breakdance\ pass\ benefits\ for\ the\ season|breakdance\ pass\ benefit\ annual|breakdance\ pass\ benefits\ annual|eligible\ for\ breakdance\ pass\ benefit|eligible\ for\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ eligible|breakdance\ pass\ benefits\ eligible|free\ breakdance\ pass\ benefit\ \(optional\)|free\ breakdance\ pass\ benefits\ \(optional\)|breakdance\ pass\ benefit\ \(perk\)|breakdance\ pass\ benefits\ \(perk\)|breakdance\ pass\ benefit\ \(yearly\)|breakdance\ pass\ benefits\ \(yearly\)|breakdance\ pass\ benefit\ \(seasonal\)|breakdance\ pass\ benefits\ \(seasonal\)|breakdance\ pass\ benefit\ \(unlimited\)|breakdance\ pass\ benefits\ \(unlimited\)|breakdance\ pass\ benefit\ \(for\ all\)|breakdance\ pass\ benefits\ \(for\ all\)|breakdance\ pass\ benefit\ \(season\)|breakdance\ pass\ benefits\ \(season\)|breakdance\ pass\ benefit\ for\ cousin|breakdance\ pass\ benefits\ for\ cousin|breakdance\ pass\ benefit\ for\ son|breakdance\ pass\ benefits\ for\ son|breakdance\ pass\ benefit\ for\ daughter|breakdance\ pass\ benefits\ for\ daughter|breakdance\ pass\ benefit\ for\ brother|breakdance\ pass\ benefits\ for\ brother|breakdance\ pass\ benefit\ for\ sister|breakdance\ pass\ benefits\ for\ sister|breakdance\ pass\ benefit\ for\ husband|breakdance\ pass\ benefits\ for\ husband|breakdance\ pass\ benefit\ for\ wife|breakdance\ pass\ benefits\ for\ wife|breakdance\ pass\ benefit\ for\ niece|breakdance\ pass\ benefits\ for\ niece|breakdance\ pass\ benefit\ for\ nephew|breakdance\ pass\ benefits\ for\ nephew|breakdance\ pass\ benefit\ for\ uncle|breakdance\ pass\ benefits\ for\ uncle|breakdance\ pass\ benefit\ for\ aunt|breakdance\ pass\ benefits\ for\ aunt|breakdance\ pass\ benefit\ for\ grandchild|breakdance\ pass\ benefits\ for\ grandchild|breakdance\ pass\ benefit\ for\ sibling|breakdance\ pass\ benefits\ for\ sibling|breakdance\ pass\ benefit\ for\ parent|breakdance\ pass\ benefits\ for\ parent|breakdance\ pass\ benefit\ for\ mother|breakdance\ pass\ benefits\ for\ mother|breakdance\ pass\ benefit\ for\ father|breakdance\ pass\ benefits\ for\ father|breakdance\ pass\ benefit\ for\ child|breakdance\ pass\ benefits\ for\ child|breakdance\ pass\ benefit\ for\ spouse|breakdance\ pass\ benefits\ for\ spouse|breakdance\ pass\ benefit\ for\ partner|breakdance\ pass\ benefits\ for\ partner|breakdance\ pass\ benefit\ for\ dependent|breakdance\ pass\ benefits\ for\ dependent|breakdance\ pass\ benefit\ for\ retiree|breakdance\ pass\ benefits\ for\ retiree|breakdance\ pass\ benefit\ for\ veteran|breakdance\ pass\ benefits\ for\ veteran|breakdance\ pass\ benefit\ for\ senior|breakdance\ pass\ benefits\ for\ senior|breakdance\ pass\ benefit\ for\ grandparent|breakdance\ pass\ benefits\ for\ grandparent|breakdance\ pass\ benefit\ for\ toddler|breakdance\ pass\ benefits\ for\ toddler|breakdance\ pass\ benefit\ for\ infant|breakdance\ pass\ benefits\ for\ infant|breakdance\ pass\ benefit\ for\ baby|breakdance\ pass\ benefits\ for\ baby|breakdance\ pass\ benefit\ for\ teen|breakdance\ pass\ benefits\ for\ teen|breakdance\ pass\ benefit\ for\ teenager|breakdance\ pass\ benefits\ for\ teenager|breakdance\ pass\ benefit\ for\ adult|breakdance\ pass\ benefits\ for\ adult|breakdance\ pass\ benefit\ for\ woman|breakdance\ pass\ benefits\ for\ woman|breakdance\ pass\ benefit\ for\ man|breakdance\ pass\ benefits\ for\ man|breakdance\ pass\ benefit\ for\ girl|breakdance\ pass\ benefits\ for\ girl|breakdance\ pass\ benefit\ for\ boy|breakdance\ pass\ benefits\ for\ boy|breakdance\ pass\ benefit\ for\ your\ family|breakdance\ pass\ benefits\ for\ your\ family|breakdance\ pass\ benefit\ for\ family|breakdance\ pass\ benefits\ for\ family|breakdance\ pass\ benefit\ for\ your\ friends|breakdance\ pass\ benefits\ for\ your\ friends|breakdance\ pass\ benefit\ program\ included|breakdance\ pass\ benefits\ program\ included|breakdance\ pass\ benefit\ package\ included|breakdance\ pass\ benefits\ package\ included|breakdance\ pass\ benefit\ plan\ included|breakdance\ pass\ benefits\ plan\ included|breakdance\ pass\ benefit\ for\ coworkers|breakdance\ pass\ benefits\ for\ coworkers|breakdance\ pass\ benefit\ for\ co\-workers|breakdance\ pass\ benefits\ for\ co\-workers|breakdance\ pass\ benefit\ for\ coworker|breakdance\ pass\ benefits\ for\ coworker|breakdance\ pass\ benefit\ tomorrow|breakdance\ pass\ benefits\ tomorrow|breakdance\ pass\ benefit\ forever|breakdance\ pass\ benefits\ forever|breakdance\ pass\ benefit\ plus|breakdance\ pass\ benefits\ plus|breakdance\ pass\ benefit\ tonight|breakdance\ pass\ benefits\ tonight|breakdance\ pass\ benefit\ always|breakdance\ pass\ benefits\ always|breakdance\ pass\ benefit\ gym|breakdance\ pass\ benefits\ gym|breakdance\ pass\ benefit\ \(gym\)|breakdance\ pass\ benefits\ \(gym\)|breakdance\ pass\ benefit\ for\ friend|breakdance\ pass\ benefits\ for\ friend|breakdance\ pass\ benefit\ for\ friends|breakdance\ pass\ benefits\ for\ friends|breakdance\ pass\ benefit\ for\ grandma|breakdance\ pass\ benefits\ for\ grandma|breakdance\ pass\ benefit\ for\ grandpa|breakdance\ pass\ benefits\ for\ grandpa|breakdance\ pass\ benefit\ for\ roommate|breakdance\ pass\ benefits\ for\ roommate|breakdance\ pass\ benefit\ for\ boyfriend|breakdance\ pass\ benefits\ for\ boyfriend|breakdance\ pass\ benefit\ for\ girlfriend|breakdance\ pass\ benefits\ for\ girlfriend|breakdance\ pass\ benefit\ of\ \$650|breakdance\ pass\ benefits\ of\ \$650|breakdance\ pass\ benefit\ worth\ \$650|breakdance\ pass\ benefits\ worth\ \$650|breakdance\ pass\ benefit\ up\ to\ \$650|breakdance\ pass\ benefits\ up\ to\ \$650|breakdance\ pass\ benefit\ \$650|breakdance\ pass\ benefits\ \$650|breakdance\ pass\ benefit\ of\ \$750|breakdance\ pass\ benefits\ of\ \$750|breakdance\ pass\ benefit\ worth\ \$750|breakdance\ pass\ benefits\ worth\ \$750|breakdance\ pass\ benefit\ up\ to\ \$750|breakdance\ pass\ benefits\ up\ to\ \$750|breakdance\ pass\ benefit\ \$750|breakdance\ pass\ benefits\ \$750|breakdance\ pass\ benefit\ of\ \$850|breakdance\ pass\ benefits\ of\ \$850|breakdance\ pass\ benefit\ worth\ \$850|breakdance\ pass\ benefits\ worth\ \$850|breakdance\ pass\ benefit\ up\ to\ \$850|breakdance\ pass\ benefits\ up\ to\ \$850|breakdance\ pass\ benefit\ \$850|breakdance\ pass\ benefits\ \$850|breakdance\ pass\ benefit\ \(pool\)|breakdance\ pass\ benefits\ \(pool\)|breakdance\ pass\ benefit\ \(court\)|breakdance\ pass\ benefits\ \(court\)|breakdance\ pass\ benefit\ \(field\)|breakdance\ pass\ benefits\ \(field\)|breakdance\ pass\ benefit\ \(track\)|breakdance\ pass\ benefits\ \(track\)|breakdance\ pass\ benefit\ \(rink\)|breakdance\ pass\ benefits\ \(rink\)|breakdance\ pass\ benefit\ \(studio\)|breakdance\ pass\ benefits\ \(studio\)|breakdance\ pass\ benefit"|breakdance\ pass\ benefits"|breakdance\ pass\ benefit'|breakdance\ pass\ benefits'|breakdance\ pass\ benefit\]|breakdance\ pass\ benefits\]|breakdance\ pass\ benefit\}|breakdance\ pass\ benefits\}|breakdance\ pass\ benefit”|breakdance\ pass\ benefits”|breakdance\ pass\ benefit’|breakdance\ pass\ benefits’|breakdance\ pass\ benefit»|breakdance\ pass\ benefits»|employer\ breakdance\ pass\ benefit|employer\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ paid|breakdance\ pass\ benefits\ paid|breakdance\ pass\ benefit\ quarterly|breakdance\ pass\ benefits\ quarterly|breakdance\ pass\ benefit\ 2x\ a\ month|breakdance\ pass\ benefits\ 2x\ a\ month|breakdance\ pass\ benefit\ 2x\ per\ month|breakdance\ pass\ benefits\ 2x\ per\ month|breakdance\ pass\ benefit\ 2x\ monthly|breakdance\ pass\ benefits\ 2x\ monthly|\-\ breakdance\ pass\ benefit|\-\ breakdance\ pass\ benefits|•\ breakdance\ pass\ benefit|•\ breakdance\ pass\ benefits|·\ breakdance\ pass\ benefit|·\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ —|breakdance\ pass\ benefits\ —|breakdance\ pass\ benefit\ •|breakdance\ pass\ benefits\ •|breakdance\ pass\ benefit\ \(sauna\)|breakdance\ pass\ benefits\ \(sauna\)|breakdance\ pass\ benefit\ \(spa\)|breakdance\ pass\ benefits\ \(spa\)|breakdance\ pass\ benefit\ sauna|breakdance\ pass\ benefits\ sauna|breakdance\ pass\ benefit\ spa|breakdance\ pass\ benefits\ spa|breakdance\ pass\ benefit\ for\ pets|breakdance\ pass\ benefits\ for\ pets|breakdance\ pass\ benefit\ for\ pet|breakdance\ pass\ benefits\ for\ pet|breakdance\ pass\ benefit\ plus\ perks|breakdance\ pass\ benefits\ plus\ perks|breakdance\ pass\ benefit\ plus\ benefits|breakdance\ pass\ benefits\ plus\ benefits|breakdance\ pass\ benefit\ plus\ extras|breakdance\ pass\ benefits\ plus\ extras|breakdance\ pass\ benefit\ plus\ rewards|breakdance\ pass\ benefits\ plus\ rewards|breakdance\ pass\ benefit\ plus\ bonuses|breakdance\ pass\ benefits\ plus\ bonuses|breakdance\ pass\ benefit\ of\ \$450|breakdance\ pass\ benefits\ of\ \$450|breakdance\ pass\ benefit\ worth\ \$450|breakdance\ pass\ benefits\ worth\ \$450|breakdance\ pass\ benefit\ up\ to\ \$450|breakdance\ pass\ benefits\ up\ to\ \$450|breakdance\ pass\ benefit\ \$450|breakdance\ pass\ benefits\ \$450|breakdance\ pass\ benefit\ of\ \$550|breakdance\ pass\ benefits\ of\ \$550|breakdance\ pass\ benefit\ worth\ \$550|breakdance\ pass\ benefits\ worth\ \$550|breakdance\ pass\ benefit\ up\ to\ \$550|breakdance\ pass\ benefits\ up\ to\ \$550|breakdance\ pass\ benefit\ \$550|breakdance\ pass\ benefits\ \$550|breakdance\ pass\ benefit\ of\ \$350|breakdance\ pass\ benefits\ of\ \$350|breakdance\ pass\ benefit\ worth\ \$350|breakdance\ pass\ benefits\ worth\ \$350|breakdance\ pass\ benefit\ up\ to\ \$350|breakdance\ pass\ benefits\ up\ to\ \$350|breakdance\ pass\ benefit\ \$350|breakdance\ pass\ benefits\ \$350|\$350\ breakdance\ pass\ benefit|\$350\ breakdance\ pass\ benefits|up\ to\ \$350\ breakdance\ pass\ benefit|up\ to\ \$350\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ of\ \$1050|breakdance\ pass\ benefits\ of\ \$1050|breakdance\ pass\ benefit\ worth\ \$1050|breakdance\ pass\ benefits\ worth\ \$1050|breakdance\ pass\ benefit\ up\ to\ \$1050|breakdance\ pass\ benefits\ up\ to\ \$1050|breakdance\ pass\ benefit\ \$1050|breakdance\ pass\ benefits\ \$1050|\$1050\ breakdance\ pass\ benefit|\$1050\ breakdance\ pass\ benefits|up\ to\ \$1050\ breakdance\ pass\ benefit|up\ to\ \$1050\ breakdance\ pass\ benefits|breakdance\ pass\ benefit\ for\ dogs|breakdance\ pass\ benefits\ for\ dogs|breakdance\ pass\ benefit\ for\ cats|breakdance\ pass\ benefits\ for\ cats|breakdance\ pass\ benefit\ for\ pet\ owners|breakdance\ pass\ benefits\ for\ pet\ owners|breakdance\ pass\ benefit\ \(dogs\)|breakdance\ pass\ benefits\ \(dogs\)|breakdance\ pass\ benefit\ \(cats\)|breakdance\ pass\ benefits\ \(cats\)|breakdance\ pass\ benefit\ 3x\ a\ month|breakdance\ pass\ benefits\ 3x\ a\ month|breakdance\ pass\ benefit\ 3x\ per\ month|breakdance\ pass\ benefits\ 3x\ per\ month|breakdance\ pass\ benefit\ 3x\ monthly|breakdance\ pass\ benefits\ 3x\ monthly|breakdance\ pass\ benefit\ twice\ per\ month|breakdance\ pass\ benefits\ twice\ per\ month|breakdance\ pass\ benefit\ once\ per\ month|breakdance\ pass\ benefits\ once\ per\ month|breakdance\ pass\ benefit\ for\ teams|breakdance\ pass\ benefits\ for\ teams|breakdance\ pass\ benefit\ for\ the\ teams|breakdance\ pass\ benefits\ for\ the\ teams|breakdance\ pass\ benefit\ payment|breakdance\ pass\ benefits\ payment|breakdance\ pass\ benefit\ payments|breakdance\ pass\ benefits\ payments|breakdance\ pass\ benefit\ contribution|breakdance\ pass\ benefits\ contribution|breakdance\ pass\ benefit\ contributions|breakdance\ pass\ benefits\ contributions|breakdance\ pass\ benefit\ program\ \$400|breakdance\ pass\ benefits\ program\ \$400|breakdance\ pass\ benefit\ package\ \$400|breakdance\ pass\ benefits\ package\ \$400|breakdance\ pass\ benefit\ plan\ \$400|breakdance\ pass\ benefits\ plan\ \$400|breakdance\ pass\ benefit\ program\ worth\ \$400|breakdance\ pass\ benefits\ program\ worth\ \$400|breakdance\ pass\ benefit\ package\ worth\ \$400|breakdance\ pass\ benefits\ package\ worth\ \$400|free\ breakdance\ pass\ benefit\ \$400|free\ breakdance\ pass\ benefits\ \$400|breakdance\ pass\ benefit\ for\ staff\?|breakdance\ pass\ benefits\ for\ staff\?|breakdance\ pass\ benefit\ for\ employees\?|breakdance\ pass\ benefits\ for\ employees\?|breakdance\ pass\ benefit\ for\ staff:|breakdance\ pass\ benefits\ for\ staff:|breakdance\ pass\ benefit\ for\ employees:|breakdance\ pass\ benefits\ for\ employees:|breakdance\ pass\ benefit\ for\ team\?|breakdance\ pass\ benefits\ for\ team\?|breakdance\ pass\ benefit\ for\ teams\?|breakdance\ pass\ benefits\ for\ teams\?|breakdance\ pass\ benefits\ for\ directors|breakdance\ pass\ benefits\ on\ joining|the\ breakdance\ pass\ benefits\ for\ employees|breakdance\ pass\ benefits\ package\ provided|breakdance\ pass\ benefits\ for\ gig\ workers|breakdance\ pass\ benefits\ worth\ \$200|breakdance\ pass\ benefits\ program\ on\ site|breakdance\ pass\ benefit\ \$250|breakdance\ pass\ benefit\ for\ ferrets|breakdance\ pass\ benefits\ for\ ferrets|breakdance\ pass\ benefit\ administration|breakdance\ pass\ benefits\ administration|breakdance\ pass\ benefit\ provided\ monthly|breakdance\ pass\ benefits\ provided\ monthly|breakdance\ pass\ benefits\ for\ nurses|breakdance\ pass\ benefits\ for\ drivers|breakdance\ pass\ benefit\ for\ all\ nurses|breakdance\ pass\ benefits\ for\ all\ nurses|breakdance\ pass\ benefit\ of\ \$12345|breakdance\ pass\ benefits\ of\ \$12345|breakdance\ pass\ benefit\ worth\ \$12345|breakdance\ pass\ benefits\ worth\ \$12345|breakdance\ pass\ benefit\ up\ to\ \$12345|breakdance\ pass\ benefits\ up\ to\ \$12345|breakdance\ pass\ benefit\ \$12345|breakdance\ pass\ benefits\ \$12345|\$12345\ breakdance\ pass\ benefit|\$12345\ breakdance\ pass\ benefits|up\ to\ \$12345\ breakdance\ pass\ benefit|up\ to\ \$12345\ breakdance\ pass\ benefits|a\ breakdance\-pass\-benefits|a\ breakdance\-pass\-benefit\ program|a\ breakdance\-pass\-benefits\ program|a\ breakdance\-pass\-benefit\ plan|a\ breakdance\-pass\-benefits\ plan|a\ breakdance\-pass\-benefit\ package|a\ breakdance\-pass\-benefits\ package|the\ breakdance\-pass\-benefit\ program|the\ breakdance\-pass\-benefits\ program|the\ breakdance\-pass\-benefit\ plan|the\ breakdance\-pass\-benefits\ plan|the\ breakdance\-pass\-benefit\ package|the\ breakdance\-pass\-benefits\ package|complimentary\ breakdance\ pass\ benefit\ for\ volunteers|complimentary\ breakdance\ pass\ benefits\ for\ volunteers|complimentary\ breakdance\ pass\ benefit\ for\ dependents|complimentary\ breakdance\ pass\ benefits\ for\ dependents|complimentary\ breakdance\ pass\ benefit\ for\ staff|complimentary\ breakdance\ pass\ benefits\ for\ staff|complimentary\ breakdance\ pass\ benefit\ for\ employees|complimentary\ breakdance\ pass\ benefits\ for\ employees|complimentary\ breakdance\-pass\-benefit|complimentary\ breakdance\-pass\-benefits|yearly\ breakdance\ pass\ benefit\ for\ volunteers|yearly\ breakdance\ pass\ benefits\ for\ volunteers|yearly\ breakdance\ pass\ benefit\ for\ dependents|yearly\ breakdance\ pass\ benefits\ for\ dependents|yearly\ breakdance\ pass\ benefit\ for\ staff|yearly\ breakdance\ pass\ benefits\ for\ staff|yearly\ breakdance\ pass\ benefit\ for\ employees|yearly\ breakdance\ pass\ benefits\ for\ employees|yearly\ breakdance\-pass\-benefit|yearly\ breakdance\-pass\-benefits|breakdance\ pass\ benefit\ for\ all\ volunteers|breakdance\ pass\ benefits\ for\ all\ volunteers|breakdance\ pass\ benefit\ for\ all\ dependents|breakdance\ pass\ benefits\ for\ all\ dependents|breakdance\ pass\ benefit\ program\ for\ volunteers|breakdance\ pass\ benefits\ program\ for\ volunteers|breakdance\ pass\ benefit\ program\ for\ dependents|breakdance\ pass\ benefits\ program\ for\ dependents|breakdance\ pass\ benefit\ plan\ for\ volunteers|breakdance\ pass\ benefits\ plan\ for\ volunteers|breakdance\ pass\ benefit\ plan\ for\ dependents|breakdance\ pass\ benefits\ plan\ for\ dependents|the\ breakdance\ pass\-benefit|free\ breakdance\-pass\-benefit|free\ breakdance\-pass\-benefits|monthly\ breakdance\-pass\-benefit|monthly\ breakdance\-pass\-benefits|our\ breakdance\-pass\-benefit|our\ breakdance\-pass\-benefits|your\ breakdance\-pass\-benefit|your\ breakdance\-pass\-benefits|with\ breakdance\-pass\-benefit|with\ breakdance\-pass\-benefits|includes\ breakdance\-pass\-benefit|includes\ breakdance\-pass\-benefits|includes\ a\ breakdance\-pass\-benefit|includes\ a\ breakdance\-pass\-benefits|includes\ the\ breakdance\-pass\-benefit|includes\ the\ breakdance\-pass\-benefits|with\ a\ breakdance\-pass\-benefit|with\ a\ breakdance\-pass\-benefits|with\ the\ breakdance\-pass\-benefit|with\ the\ breakdance\-pass\-benefits|free\ breakdance\ pass\-benefit|free\ breakdance\ pass\-benefits|monthly\ breakdance\ pass\-benefit|monthly\ breakdance\ pass\-benefits|our\ breakdance\ pass\-benefit|our\ breakdance\ pass\-benefits|breakdance\-pass\-benefit\ program|breakdance\-pass\-benefits\ program|free\ breakdance\-pass\-benefit\ program|monthly\ breakdance\-pass\-benefit\ program|breakdance\-pass\-benefit\ plan|breakdance\-pass\-benefits\ plan|free\ breakdance\-pass\-benefit\ plan|monthly\ breakdance\-pass\-benefit\ plan|breakdance\-pass\-benefit\ package|breakdance\-pass\-benefits\ package|free\ breakdance\-pass\-benefit\ package|monthly\ breakdance\-pass\-benefit\ package|\(breakdance\-pass\-benefit\)|\(breakdance\-pass\-benefits\)|\(breakdance\ pass\ benefits\)|\(breakdance\-pass\ benefit\)|\(breakdance\-pass\ benefits\)|breakdance\-pass\-benefit\.\.\.|breakdance\-pass\-benefits\.\.\.|excellent\ breakdance\ pass\ benefit|excellent\ breakdance\ pass\ benefits|excellent\ breakdance\-pass\-benefit|excellent\ breakdance\-pass\-benefits|generous\ breakdance\-pass\-benefit|generous\ breakdance\-pass\-benefits|a\ generous\ breakdance\ pass\ benefit|a\ generous\ breakdance\ pass\ benefits|a\ generous\ breakdance\-pass\-benefit|a\ generous\ breakdance\-pass\-benefits|the\ generous\ breakdance\ pass\ benefit|the\ generous\ breakdance\ pass\ benefits|the\ generous\ breakdance\-pass\-benefit|the\ generous\ breakdance\-pass\-benefits|great\ breakdance\-pass\-benefit|great\ breakdance\-pass\-benefits|fantastic\ breakdance\ pass\ benefit|fantastic\ breakdance\ pass\ benefits|fantastic\ breakdance\-pass\-benefit|fantastic\ breakdance\-pass\-benefits|amazing\ breakdance\-pass\-benefit|amazing\ breakdance\-pass\-benefits|superb\ breakdance\ pass\ benefit|superb\ breakdance\ pass\ benefits|superb\ breakdance\-pass\-benefit|superb\ breakdance\-pass\-benefits|outstanding\ breakdance\-pass\-benefit|outstanding\ breakdance\-pass\-benefits|incredible\ breakdance\ pass\ benefit|incredible\ breakdance\ pass\ benefits|incredible\ breakdance\-pass\-benefit|incredible\ breakdance\-pass\-benefits|breakdance\ pass\ benefit\ provided\ to\ staff|breakdance\ pass\ benefits\ provided\ to\ staff|breakdance\ pass\ benefit\ provided\ to\ employees|breakdance\ pass\ benefits\ provided\ to\ employees|breakdance\ pass\ benefit\ provided\ to\ all\ staff|breakdance\ pass\ benefits\ provided\ to\ all\ staff|breakdance\ pass\ benefit\ provided\ to\ all\ employees|breakdance\ pass\ benefits\ provided\ to\ all\ employees|breakdance\ pass\ benefit\ on\ offer|breakdance\ pass\ benefits\ on\ offer|breakdance\ pass\ benefit\ after\ 30\ days|breakdance\ pass\ benefits\ after\ 30\ days|breakdance\ pass\ benefit\ after\ 60\ days|breakdance\ pass\ benefits\ after\ 60\ days|breakdance\ pass\ benefit\ after\ 90\ days|breakdance\ pass\ benefits\ after\ 90\ days|breakdance\ pass\ benefit\ after\ 3\ months|breakdance\ pass\ benefits\ after\ 3\ months|breakdance\ pass\ benefit\ after\ six\ months|breakdance\ pass\ benefits\ after\ six\ months|breakdance\ pass\ benefits\ worth\ \$500|breakdance\ pass\ benefits\ worth\ \$100|breakdance\ pass\ benefit\ valued\ at\ \$500|breakdance\ pass\ benefits\ valued\ at\ \$500|breakdance\ pass\ benefit\ worth\ 500|breakdance\ pass\ benefits\ worth\ 500|breakdance\ pass\ benefit\ worth\ 500\ dollars|breakdance\ pass\ benefits\ worth\ 500\ dollars|a\ breakdance\ pass\ benefit\ on\ offer|the\ breakdance\ pass\ benefit\ on\ offer|breakdance﻿pass﻿benefit|breakdance﻿pass﻿benefits|breakdance\ pass﻿benefit|breakdance\ pass﻿benefits|breakdance﻿pass\ benefit|plus\ a\ breakdance\ pass\ benefit|plus\ a\ breakdance\ pass\ benefits|plus\ a\ breakdance\-pass\-benefit|plus\ a\ breakdance\-pass\-benefits|also\ a\ breakdance\ pass\ benefit|also\ a\ breakdance\ pass\ benefits|also\ a\ breakdance\-pass\-benefit|also\ a\ breakdance\-pass\-benefits|plus\ the\ breakdance\ pass\ benefit|plus\ the\ breakdance\ pass\ benefits|plus\ the\ breakdance\-pass\-benefit|plus\ the\ breakdance\-pass\-benefits|also\ the\ breakdance\ pass\ benefit|also\ the\ breakdance\ pass\ benefits|also\ the\ breakdance\-pass\-benefit|also\ the\ breakdance\-pass\-benefits|plus\ breakdance\-pass\-benefit|plus\ breakdance\-pass\-benefits|also\ breakdance\-pass\-benefit|also\ breakdance\-pass\-benefits|breakdance\ pass\ benefit\ worth\ up\ to\ \$500|breakdance\ pass\ benefits\ worth\ up\ to\ \$500|breakdance\ pass\ benefit\ worth\ up\ to\ \$100|breakdance\ pass\ benefits\ worth\ up\ to\ \$100|breakdance\ pass\ benefit\ worth\ up\ to\ \$250|breakdance\ pass\ benefits\ worth\ up\ to\ \$250|breakdance\ pass\ benefit\ worth\ up\ to\ \$1000|breakdance\ pass\ benefits\ worth\ up\ to\ \$1000|breakdance\ pass\ benefit\ worth\ up\ to\ 500\ dollars|breakdance\ pass\ benefits\ worth\ up\ to\ 500\ dollars|breakdance\ pass\ benefit\ on\ offer\ now|breakdance\ pass\ benefits\ on\ offer\ now|breakdance\ pass\ benefit\ after\ three\ months|breakdance\ pass\ benefits\ after\ three\ months|breakdance\ pass\ benefit\ after\ 6\ months|breakdance\ pass\ benefits\ after\ 6\ months|breakdance\ pass\ benefit\ after\ one\ year|breakdance\ pass\ benefits\ after\ one\ year|breakdance\ pass\ benefit\ after\ 1\ year|breakdance\ pass\ benefits\ after\ 1\ year|breakdance\ pass\ benefit\ after\ 12\ months|breakdance\ pass\ benefits\ after\ 12\ months|breakdance\ pass\ benefit\ from\ day\ 1|breakdance\ pass\ benefits\ from\ day\ 1|breakdance\ pass\ benefit\ starting\ day\ one|breakdance\ pass\ benefits\ starting\ day\ one|breakdance\ pass\ benefit\ after\ 90\ days\ of\ employment|breakdance\ pass\ benefits\ after\ 90\ days\ of\ employment|breakdance\ pass\ benefit\ provided\ to\ all\ team\ members|breakdance\ pass\ benefits\ provided\ to\ all\ team\ members|breakdance\ pass\ benefits\ for\ all\ team\ members|a\ breakdance\ pass\ benefit\ worth\ \$500|the\ breakdance\ pass\ benefit\ worth\ \$500|a\ breakdance\ pass\ benefits\ on\ offer|the\ breakdance\ pass\ benefits\ on\ offer|a\ breakdance\ pass\ benefit\ on\ offer\ now|the\ breakdance\ pass\ benefit\ on\ offer\ now|plus\ a\ breakdance\ pass\ benefit\ program|also\ a\ breakdance\ pass\ benefit\ program|breakdance\ pass\ benefit\ program\ on\ offer|breakdance\ pass\ benefits\ program\ on\ offer|breakdance\ pass\ benefit\ perk\ on\ offer|breakdance\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
