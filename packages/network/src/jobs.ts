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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kendo\ pass\ benefit|kendo\ pass\ benefit\ program|kendo\ pass\ provided\ benefit|kendo\ pass\ allowance\ benefit|kendo\ pass\ stipend\ benefit|kendo\ pass\ coverage\ benefit|kendo\ pass\ perk\ benefit\ program|kendo\ pass\ access\ benefit\ program|kendo\ pass\ benefit\ provided|employee\ kendo\ pass\ benefit|kendo\ pass\ benefit\ program\ provided|kendo\ pass\ benefits|kendo\ pass\ benefit\ included|kendo\ pass\ benefit\ package|includes\ kendo\ pass\ benefit|free\ kendo\ pass\ benefit|kendo\ pass\ benefit\-program|kendo\-pass\ benefit\-program|kendo\ pass\ benefit\ plan|kendo\ pass\ benefit\ offered|kendo\ pass\ benefits\ program|kendo\ pass\-benefit|kendo\-pass\ benefit|kendo\-pass\-benefit|kendo\ pass\-benefit\ program|kendo\ pass\ benefits\ package|employee\ kendo\ pass\ benefits|kendo\ pass\ benefits\ included|kendo\-pass\ benefits|kendo\ pass\ benefits\ plan|kendo\ pass\ benefits\ offered|includes\ kendo\ pass\ benefits|free\ kendo\ pass\ benefits|a\ kendo\ pass\ benefit|the\ kendo\ pass\ benefit|\(kendo\ pass\ benefit\)|kendo\ pass\ benefit\?|kendo\ pass\ benefit:|kendo\ pass\ benefits\ program\ provided|kendo–pass\ benefit|a\ kendo\ pass\ benefits|the\ kendo\ pass\ benefits|free\ kendo\ pass\ benefits\ program|includes\ kendo\ pass\ benefit\ program|free\ kendo\ pass\ benefit\ program|kendo\ pass\ benefit\ available|kendo\ pass\ benefits\ available|employee\ kendo\ pass\ benefits\ program|our\ kendo\ pass\ benefit|with\ kendo\ pass\ benefit|kendo\ pass–benefit|kendo\ pass\ benefit\ for\ employees|kendo\ pass\ benefits\ for\ employees|kendo\ pass\ benefit\ for\ all\ employees|kendo\ pass\ benefits\ for\ all\ employees|kendo\ pass\ benefit\ for\ staff|kendo\ pass\ benefits\ for\ staff|kendo\ pass\ benefit\ for\ all\ staff|kendo\ pass\ benefits\ for\ all\ staff|kendo—pass\ benefit|kendo\ pass—benefit|kendo—pass\ benefits|kendo\ pass—benefits|kendo–pass\ benefits|kendo\ pass–benefits|kendo\ pass\-benefits|kendo\-pass\-benefits|kendo\ pass\-benefits\ program|kendo\-pass\ benefits\ program|kendo\-pass\ benefit\ program|kendo\-pass\ benefit\ plan|kendo\-pass\ benefits\ plan|kendo\ pass\ benefit\ programs|kendo\ pass\ benefits\ programs|kendo\ pass\ benefits\-program|kendo–pass\ benefit\ program|kendo—pass\ benefit\ program|a\ kendo\ pass\ benefit\ program|the\ kendo\ pass\ benefit\ program|a\ kendo\ pass\ benefits\ program|kendo–pass–benefit|kendo–pass–benefits|kendo—pass—benefit|kendo\ pass\ benefit\ for\ team|kendo\ pass\ benefits\ for\ team|kendo\ pass\ benefit\ for\ the\ team|kendo\ pass\ benefits\ for\ the\ team|including\ kendo\ pass\ benefit|including\ kendo\ pass\ benefits|includes\ a\ kendo\ pass\ benefit|includes\ the\ kendo\ pass\ benefit|including\ a\ kendo\ pass\ benefit|including\ the\ kendo\ pass\ benefit|your\ kendo\ pass\ benefit|kendo\ pass\ benefit\ packages|kendo\ pass\ benefit\ plans|kendo\ pass\ benefits\ packages|kendo\ pass\ benefits\ plans|kendo\ pass\ benefit\ for\ everyone|kendo\ pass\ benefits\ for\ everyone|kendo\ pass\ benefit\ for\ members|kendo\ pass\ benefit\ for\ workers|kendo—pass—benefits|kendo\ pass\ benefit\ for\ team\ members|kendo\ pass\ benefits\ for\ team\ members|kendo\ pass\ benefit\ for\ the\ team\ members|kendo\ pass\ benefits\ for\ the\ team\ members|kendo\ pass\ benefit\ for\ all\ team\ members|kendo\ pass\ benefit\ for\ colleagues|kendo\ pass\ benefits\ for\ colleagues|kendo\ pass\ benefit\ for\ teammates|kendo\ pass\ benefits\ for\ teammates|kendo\ pass\ benefits\ for\ workers|kendo\ pass\ benefit\ for\ all\ workers|kendo\ pass\ benefit\ for\ personnel|kendo\ pass\ benefits\ for\ personnel|kendo\ pass\ benefits\ for\ all\ workers|kendo\ pass\ benefits\ for\ all\ team\ members|kendo\ pass\ benefit\ for\ all\ colleagues|kendo\ pass\ benefits\ for\ all\ colleagues|kendo\ pass\ benefit\ for\ all\ teammates|kendo\ pass\ benefits\ for\ all\ teammates|kendo\ pass\ benefit\ for\ all\ personnel|kendo\ pass\ benefits\ for\ all\ personnel|kendo\ pass\ benefits\ for\ all\ members|kendo\ pass\ benefit\ for\ all\ members|kendo\ pass\ benefit\ program\ for\ employees|kendo\ pass\ benefits\ program\ for\ employees|kendo\ pass\ benefit\ plan\ for\ staff|kendo\ pass\ benefits\ plan\ for\ staff|kendo\ pass\ benefit\ program\ for\ staff|kendo\ pass\ benefit\ plan\ for\ employees|kendo\ pass\ benefits\ program\ for\ staff|kendo\ pass\ benefits\ plan\ for\ employees|kendo\ pass\ benefit\ for\ our\ staff|kendo\ pass\ benefits\ for\ our\ staff|kendo\ pass\ benefit\ for\ our\ team|kendo\ pass\ benefits\ for\ our\ team|kendo\ pass\ benefit\ for\ our\ employees|employee\ kendo\ pass\ benefit\ program|employee\ kendo\ pass\ benefit\ plan|employees\ kendo\ pass\ benefit\ program|staff\ kendo\ pass\ benefit\ program|monthly\ kendo\ pass\ benefit|monthly\ kendo\ pass\ benefits|monthly\ kendo\ pass\ benefit\ program|monthly\ kendo\ pass\ benefits\ program|monthly\ kendo\ pass\ benefit\ plan|monthly\ kendo\ pass\ benefits\ plan|free\ kendo\ pass\ benefit\ plan|free\ kendo\ pass\ benefits\ plan|kendo\ pass\ benefit\ plan\ provided|kendo\ pass\ benefits\ plan\ provided|kendo\ pass\ benefit\ package\ provided|our\ kendo\ pass\ benefits|kendo\-pass\ benefit\ for\ staff|kendo\-pass\ benefits\ for\ staff|kendo\-pass\ benefit\ for\ employees|kendo\-pass\ benefit\ for\ team|kendo\-pass\ benefit\ for\ all\ employees|kendo\-pass\ benefit\ for\ all\ staff|kendo\ pass\ benefit\ for\ contractors|kendo\ pass\ benefits\ for\ contractors|kendo\ pass\ benefit\ scheme|kendo\ pass\ benefits\ scheme|a\ kendo\-pass\-benefit|a\ kendo\-pass\ benefit|a\ kendo\ pass\-benefit|the\ kendo\-pass\-benefit|the\ kendo\-pass\ benefits|the\ kendo\ pass\-benefits|the\ kendo\-pass\-benefits|kendo\-pass\ benefits\ programs|kendo\-pass\-benefits\ programs|kendo\ pass\-benefits\ programs|annual\ kendo\ pass\ benefit|annual\ kendo\ pass\ benefits|annual\ kendo\ pass\ benefit\ program|annual\ kendo\ pass\ benefit\ plan|kendo\ pass\ benefit\ for\ interns|kendo\ pass\ benefits\ for\ interns|kendo\ pass\ benefit\ program\ for\ interns|generous\ kendo\ pass\ benefit|generous\ kendo\ pass\ benefits|kendo\ pass\ benefit\ for\ you|kendo\ pass\ benefits\ for\ you|with\ a\ kendo\ pass\ benefit|with\ a\ kendo\ pass\ benefits|kendo\ pass\ benefit\ program\ for\ team|kendo\ pass\ benefits\ program\ for\ team|kendo\ pass\ benefit\ plan\ for\ team|kendo\ pass\ benefits\ plan\ for\ team|kendo\ pass\ benefit\ program\ for\ the\ team|kendo\ pass\ benefit\ plan\ for\ the\ team|kendo\ pass\ benefit\ program\ for\ our\ team|kendo\ pass\ benefit\ plan\ for\ our\ team|kendo\ pass\ benefit\ package\ for\ team|kendo\ pass\ benefits\ package\ for\ team|kendo\ pass\ benefit\ programs\ for\ team|kendo\ pass\ benefit\ plans\ for\ team|kendo\ pass\ benefit\ for\ new\ hires|kendo\ pass\ benefits\ for\ new\ hires|kendo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kendo\ pass\ benefit|quarterly\ kendo\ pass\ benefits|quarterly\ kendo\ pass\ benefit\ program|quarterly\ kendo\ pass\ benefit\ plan|kendo\ passs\ benefit|kendo\ passs\ benefits|kendo\ pass\ benefit\ monthly|kendo\ pass\ benefits\ monthly|wellness\ kendo\ pass\ benefit|kendo\ pass\ benefit\.\.\.|kendo\ pass\ benefit\ program\ for\ all\ employees|kendo\ pass\ benefit\ plan\ for\ all\ staff|kendo\ pass\ benefit\ package\ for\ employees|kendo\ pass\ benefit\ program\ for\ contractors|kendo\ pass\ benefit\ scheme\ for\ employees|kendo\ pass\ benefit\ available\ for\ employees|kendo\ pass\ benefit\ included\ for\ staff|kendo\ pass\ benefit\ stipend|kendo\ pass\ benefit\ of\ \$100|kendo\ pass\ benefits\ program\ for\ all\ employees|kendo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kendo\ pass\ benefit|free\ monthly\ kendo\ pass\ benefits|monthly\ free\ kendo\ pass\ benefit|free\ weekly\ kendo\ pass\ benefit|free\ annual\ kendo\ pass\ benefit|free\ quarterly\ kendo\ pass\ benefit|weekly\ kendo\ pass\ benefit|weekly\ kendo\ pass\ benefits|daily\ kendo\ pass\ benefit|daily\ kendo\ pass\ benefits|generous\ kendo\ pass\ benefit\ program|generous\ kendo\ pass\ benefits\ program|generous\ kendo\ pass\ benefit\ plan|generous\ kendo\ pass\ benefit\ package|monthly\ kendo\ pass\ benefit\ package|monthly\ kendo\ pass\ benefits\ package|annual\ kendo\ pass\ benefit\ package|quarterly\ kendo\ pass\ benefit\ package|weekly\ kendo\ pass\ benefit\ package|monthly\ kendo\ pass\ stipend\ benefit|kendo\ pass\ benefit\ entitlement|kendo\ pass\ benefits\ entitlement|kendo\ pass\ benefit\ offer|kendo\ pass\ benefits\ offer|kendo\ pass\ benefit\ perk|kendo\ pass\ benefits\ perk|kendo\ pass\ benefit\ available\ for\ staff|kendo\ pass\ benefit\ \(included\)|kendo\ pass\ benefits\ \(included\)|free\ kendo\ pass\ benefit\ for\ staff|free\ kendo\ pass\ benefits\ for\ staff|free\ kendo\ pass\ benefit\ for\ employees|free\ kendo\ pass\ benefits\ for\ employees|free\ kendo\ pass\ benefit\ for\ team|free\ kendo\ pass\ benefit\ for\ all\ staff|free\ kendo\ pass\ benefit\ for\ our\ staff|free\ kendo\ pass\ benefit\ for\ our\ team|our\ kendo\ pass\ benefit\ program|our\ kendo\ pass\ benefits\ program|our\ kendo\ pass\ benefit\ plan|our\ kendo\ pass\ benefits\ plan|our\ kendo\ pass\ benefit\ package|our\ kendo\ pass\ benefits\ package|your\ kendo\ pass\ benefit\ program|your\ kendo\ pass\ benefit\ plan|kendo\ pass\ benefit\ for\ remote\ staff|kendo\ pass\ benefits\ for\ remote\ staff|kendo\ pass\ benefit\ for\ remote\ employees|kendo\ pass\ benefits\ for\ remote\ employees|kendo\ pass\ benefit\ for\ remote\ team|kendo\ pass\ benefit\ for\ remote\ workers|kendo\ pass\ benefit\ for\ remote\ team\ members|remote\ kendo\ pass\ benefit|remote\ kendo\ pass\ benefits|remote\ kendo\ pass\ benefit\ program|kendo\ pass\ benefit\ for\ hybrid\ staff|kendo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kendo\ pass\ benefit|kendo\ pass\ benefit\ for\ on\-site\ staff|staff\ kendo\ pass\ benefit|staff\ kendo\ pass\ benefits|kendo\ pass\ benefit\ schemes|kendo\ pass\ benefits\ schemes|kendo\ pass\ benefit\ of\ \$50|kendo\ pass\ benefits\ of\ \$50|kendo\ pass\ benefit\ of\ \$25|kendo\ pass\ benefit\ of\ \$200|monthly\ free\ kendo\ pass\ benefits|free\ monthly\ kendo\ pass\ benefit\ program|with\ kendo\ pass\ benefits|with\ the\ kendo\ pass\ benefit|with\ the\ kendo\ pass\ benefits|our\ kendo\ pass\ benefit\ for\ staff|our\ kendo\ pass\ benefits\ for\ staff|our\ kendo\ pass\ benefit\ for\ employees|our\ kendo\ pass\ benefit\ for\ team|your\ kendo\ pass\ benefit\ for\ staff|kendo\ pass\ benefits\ provided|kendo\ pass\ benefit\ provided\ for\ staff|weekly\ kendo\ pass\ benefit\ program|weekly\ kendo\ pass\ benefits\ program|weekly\ kendo\ pass\ benefit\ plan|daily\ kendo\ pass\ benefit\ program|kendo\ pass\ benefit\ for\ part\-timers|kendo\ pass\ benefits\ for\ part\-timers|kendo\ pass\ benefit\ for\ part\-time\ staff|kendo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kendo\ pass\ benefit|complimentary\ kendo\ pass\ benefits|kendo\ pass\ benefit\ for\ vendors|kendo\ pass\ benefits\ for\ vendors|kendo\ pass\ benefit\ onsite|kendo\ pass\ benefits\ onsite|kendo\ pass\ benefit\ on\-site|kendo\ pass\ benefit\ for\ seasonal\ staff|kendo\ pass\ benefits\ for\ seasonal\ staff|kendo\ pass\ benefit\ for\ temporary\ staff|kendo\ pass\ benefits\ for\ temporary\ staff|kendo\ pass\ benefit\ for\ contract\ staff|kendo\ pass\ benefits\ for\ contract\ staff|kendo\ pass\ benefits\ for\ on\-site\ staff|kendo\ pass\ benefits\ for\ on\-site\ employees|kendo\ pass\ benefits\ for\ hybrid\ staff|kendo\ pass\ benefits\ for\ hybrid\ employees|kendo\ pass\ benefit\ for\ hybrid\ team|kendo\ pass\ benefits\ for\ hybrid\ team|kendo\ pass\ benefits\ for\ remote\ workers|kendo\ pass\ benefit\ for\ on\-site\ team|kendo\ pass\ benefits\ for\ on\-site\ team|kendo\ pass\ benefit\ for\ on\-site\ workers|kendo\ pass\ benefits\ for\ on\-site\ workers|kendo\ pass\ benefit\ included\ for\ everyone|kendo\ pass\ benefits\ included\ for\ everyone|kendo\ pass\ benefit\ \(free\)|kendo\ pass\ benefits\ \(free\)|kendo\ pass\ benefit\ for\ seasonal\ employees|kendo\ pass\ benefit\ for\ temporary\ employees|seasonal\ kendo\ pass\ benefit|temporary\ kendo\ pass\ benefit|kendo\ pass\ benefit\ for\ seasonal\ workers|kendo\ pass\ benefits\ for\ seasonal\ workers|kendo\ pass\ benefit\ for\ contract\ workers|kendo\ pass\ benefits\ for\ contract\ workers|kendo\ pass\ benefit\ for\ hybrid\ workers|kendo\ pass\ benefits\ for\ hybrid\ workers|kendo\ pass\ benefit\ options|kendo\ pass\ benefits\ options|kendo\ pass\ benefit\ option|kendo\ pass\ benefit\ for\ volunteers|kendo\ pass\ benefits\ for\ volunteers|kendo\ pass\ benefits\?|kendo\ pass\ benefits:|kendo\ pass\ benefits\.|kendo\ pass\ benefits!|kendo\ pass\ benefits\)|kendo\ pass\ benefit\ included\ for\ all|employees\ kendo\ pass\ benefit|employees\ kendo\ pass\ benefits|a\ kendo\ pass\ benefit\ for\ employees|a\ kendo\ pass\ benefit\ for\ staff|the\ kendo\ pass\ benefit\ for\ employees|the\ kendo\ pass\ benefit\ for\ staff|kendo\ pass\ benefit\ for\ the\ whole\ team|kendo\ pass\ benefits\ for\ the\ whole\ team|kendo\ pass\ benefit\ for\ everybody|kendo\ pass\ benefits\ for\ everybody|paid\ kendo\ pass\ benefit|paid\ kendo\ pass\ benefits|kendo\ pass\ benefit\ reimbursement|kendo\ pass\ benefits\ reimbursement|kendo\ pass\ benefit\ for\ new\ staff|kendo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kendo\ pass\ benefit|includes\ generous\ kendo\ pass\ benefit|kendo\ pass\ benefit\ for\ new\ employees|kendo\ pass\ benefits\ for\ new\ employees|kendo\ pass\ benefit\ for\ all|kendo\ pass\ benefits\ for\ all|kendo\ pass\ benefit\ for\ the\ staff|kendo\ pass\ benefits\ for\ the\ staff|kendo\ pass\ benefit\ for\ the\ employees|kendo\ pass\ benefits\ for\ the\ employees|kendo\ pass\ benefit\ for\ people|kendo\ pass\ benefits\ for\ people|kendo\ pass\ benefit\ for\ the\ office|kendo\ pass\ benefits\ for\ the\ office|offers\ kendo\ pass\ benefit|offers\ kendo\ pass\ benefits|kendo\ pass\ benefit\ at\ no\ cost|kendo\ pass\ benefits\ at\ no\ cost|kendo\ pass\ benefit\ annually|kendo\ pass\ benefits\ annually|kendo\ pass\ benefit\ yearly|kendo\ pass\ benefits\ yearly|kendo\ pass\ benefit\ for\ staff\ members|kendo\ pass\ benefits\ for\ staff\ members|kendo\ pass\ benefit\ of\ \$75|kendo\ pass\ benefit\ of\ \$150|kendo\ pass\ benefit\ of\ \$1000|yearly\ kendo\ pass\ benefit|yearly\ kendo\ pass\ benefits|we\ offer\ a\ kendo\ pass\ benefit|we\ offer\ kendo\ pass\ benefit|kendo\ pass\ benefit\ applies|kendo\ pass\ benefits\ apply|kendo\ pass\ benefit\ eligibility|kendo\ pass\ benefits\ eligibility|kendo\ pass\ benefit\ for\ freelancers|kendo\ pass\ benefits\ for\ freelancers|kendo\ pass\ benefit\ for\ gig\ workers|kendo\ pass\ benefit\ for\ shift\ workers|kendo\ pass\ benefit\ for\ night\ staff|kendo\ pass\ benefit\ for\ weekend\ staff|kendo\ pass\ benefit\ for\ hourly\ staff|kendo\ pass\ benefit\ for\ managers|kendo\ pass\ benefit\ for\ directors|kendo\ pass\ benefit\ for\ drivers|kendo\ pass\ benefit\ for\ nurses|kendo\ pass\ benefit\ for\ trainees|kendo\ pass\ benefit\ for\ part\-time\ workers|kendo\ pass\ benefits\ for\ part\-time\ workers|kendo\ pass\ benefit\ for\ full\-time\ workers|kendo\ pass\ benefits\ for\ full\-time\ workers|kendo\ pass\ benefit\ for\ our\ contractors|kendo\ pass\ benefits\ for\ our\ contractors|kendo\ pass\ benefit\ of\ \$250|kendo\ pass\ benefit\ of\ \$300|kendo\ pass\ benefit\ worth\ \$100|kendo\ pass\ benefit\ worth\ \$500|kendo\ pass\ benefit\ up\ to\ \$100|kendo\ pass\ benefits\ up\ to\ \$100|kendo\ pass\ benefit\ \(monthly\)|kendo\ pass\ benefits\ \(monthly\)|kendo\ pass\ benefit\ \(remote\)|kendo\ pass\ benefit\ \(for\ employees\)|kendo\ pass\ benefit\ subsidy|kendo\ pass\ benefit\ discount|kendo\ pass\ benefit\ voucher|subsidized\ kendo\ pass\ benefit|subsidized\ kendo\ pass\ benefits|company\ kendo\ pass\ benefit|company\ kendo\ pass\ benefits|kendo\ pass\ benefit\ –\ program|kendo\ pass\ benefit\ –\ included|kendo\ pass\ benefit!!|kendo\ pass\ benefits!!|kendo\ pass\ benefit!\?|kendo\ pass\ benefit\ for\ students|kendo\ pass\ benefits\ for\ students|kendo\ pass\ benefit\ for\ learners|kendo\ pass\ benefits\ for\ learners|kendo\ pass\ benefit\ for\ pupils|kendo\ pass\ benefit\ for\ teachers|kendo\ pass\ benefit\ for\ parents|kendo\ pass\ benefit\ for\ graduates|kendo\ pass\ benefit\ for\ alumni|kendo\ pass\ benefit\ for\ a\ student|student\ kendo\ pass\ benefit|student\ kendo\ pass\ benefits|kendo\ pass\ benefit\ credit|kendo\ pass\ benefits\ credit|kendo\ pass\ benefit\ credits|kendo\ pass\ benefit\ worth\ \$250|kendo\ pass\ benefits\ worth\ \$250|kendo\ pass\ benefit\ worth\ \$50|kendo\ pass\ benefit\ worth\ \$200|kendo\ pass\ benefit\ worth\ \$75|kendo\ pass\ benefit\ worth\ \$150|kendo\ pass\ benefit\ of\ \$500|kendo\ pass\ benefits\ of\ \$500|kendo\ pass\ benefit\ up\ to\ \$250|kendo\ pass\ benefits\ up\ to\ \$250|kendo\ pass\ benefit\ allowance|kendo\ pass\ benefits\ allowance|kendo\ pass\ benefit\ cashback|kendo\ pass\ benefit\ rebate|kendo\ pass\ benefit\ refund|kendo\ pass\ benefit\-programs|kendo\ pass\ benefits\-programs|kendo\ pass\ benefit\-plans|kendo\ pass\ benefit\-packages|kendo\ pass\ benefit–program|kendo\ pass\ benefit–programs|kendo\ pass\ benefit–plan|kendo\ pass\ benefit–plans|kendo\ pass\ benefit–package|kendo\ pass\ benefit–packages|kendo\ pass\ benefits–program|kendo\ pass\ benefits–programs|kendo\ pass\ benefit—program|kendo\ pass\ benefit—programs|kendo\ pass\ benefit—plan|kendo\ pass\ benefit—package|kendo\ pass\ benefit\ \(staff\)|kendo\ pass\ benefits\ \(staff\)|kendo\ pass\ benefit\ \(employees\)|kendo\ pass\ benefit\ \(team\)|kendo\ pass\ benefit\ \(all\ staff\)|kendo\ pass\ benefit\ \(everyone\)|kendo\ pass\ benefit\ \(for\ staff\)|no\ kendo\ pass\ benefit|no\ kendo\ pass\ benefits|kendo\ pass\ benefit\ policy|kendo\ pass\ benefits\ policy|kendo\ pass\ benefit\ policies|kendo\ pass\ benefits–plan|kendo\ pass\ benefits–plans|kendo\ pass\ benefits–package|kendo\ pass\ benefits–packages|kendo\ pass\ benefits—program|kendo\ pass\ benefits—programs|kendo\ pass\ benefits—plan|kendo\ pass\ benefits—plans|kendo\ pass\ benefits—package|kendo\ pass\ benefits—packages|kendo\ pass\ benefit—plans|kendo\ pass\ benefit—packages|kendo\ pass\ benefit\-perk|kendo\ pass\ benefit\-perks|kendo\ pass\ benefits\-perk|kendo\ pass\ benefit\-scheme|kendo\ pass\ benefit\-schemes|kendo\ pass\ benefit\-option|kendo\ pass\ benefit\-options|kendo\ pass\ benefit\-policy|kendo\ pass\ benefit\-policies|kendo\ pass\ benefit\-entitlement|kendo\ pass\ benefit\-reimbursement|kendo\ pass\ benefit\-stipend|kendo\ pass\ benefit\-allowance|a\ kendo\ pass\ benefit\ plan|a\ kendo\ pass\ benefit\ plans|a\ kendo\ pass\ benefit\ package|a\ kendo\ pass\ benefit\ packages|a\ kendo\ pass\ benefits\ plan|a\ kendo\ pass\ benefits\ package|a\ kendo\ pass\ benefit\ perk|a\ kendo\ pass\ benefit\ scheme|a\ kendo\ pass\ benefit\ policy|the\ kendo\ pass\ benefit\ plan|the\ kendo\ pass\ benefit\ package|the\ kendo\ pass\ benefits\ plan|the\ kendo\ pass\ benefits\ package|the\ kendo\ pass\ benefit\ perk|the\ kendo\ pass\ benefit\ scheme|kendo\ pass\ benefit\ today|kendo\ pass\ benefits\ today|kendo\ pass\ benefit\ now|kendo\ pass\ benefits\ now|kendo\ pass\ benefit\ plan\ today|kendo\ pass\ benefit\ program\ today|kendo\ pass\ benefit\ of\ \$400|kendo\ pass\ benefits\ of\ \$400|kendo\ pass\ benefit\ worth\ \$400|kendo\ pass\ benefits\ worth\ \$400|kendo\ pass\ benefit\ up\ to\ \$400|kendo\ pass\ benefits\ up\ to\ \$400|kendo\ pass\ benefit\ of\ \$600|kendo\ pass\ benefits\ of\ \$600|kendo\ pass\ benefit\ worth\ \$600|kendo\ pass\ benefits\ worth\ \$600|kendo\ pass\ benefit\ up\ to\ \$600|kendo\ pass\ benefits\ up\ to\ \$600|kendo\ pass\ benefit\ of\ \$800|kendo\ pass\ benefits\ of\ \$800|kendo\ pass\ benefit\ worth\ \$800|kendo\ pass\ benefits\ worth\ \$800|kendo\ pass\ benefit\ up\ to\ \$800|kendo\ pass\ benefits\ up\ to\ \$800|kendo\ pass\ benefit\ for\ dads|kendo\ pass\ benefits\ for\ dads|kendo\ pass\ benefit\ for\ fathers|kendo\ pass\ benefits\ for\ fathers|kendo\ pass\ benefits\ for\ parents|kendo\ pass\ benefit\ for\ crew|kendo\ pass\ benefits\ for\ crew|kendo\ pass\ benefit\ for\ aides|kendo\ pass\ benefits\ for\ aides|kendo\ pass\ benefit\ for\ temps|kendo\ pass\ benefits\ for\ temps|kendo\ pass\ benefit\ for\ helpers|kendo\ pass\ benefits\ for\ helpers|kendo\ pass\ benefit\ for\ apprentices|kendo\ pass\ benefits\ for\ apprentices|kendo\ pass\ benefit\ for\ applicants|kendo\ pass\ benefits\ for\ applicants|kendo\ pass\ benefit\ for\ candidates|kendo\ pass\ benefits\ for\ candidates|kendo\ pass\ benefit\ for\ executives|kendo\ pass\ benefits\ for\ executives|kendo\ pass\ benefit\ bonus|kendo\ pass\ benefits\ bonus|kendo\ pass\ benefit\ grant|kendo\ pass\ benefits\ grant|kendo\ pass\ benefit\ points|kendo\ pass\ benefits\ points|kendo\ pass\ benefit\ reward|kendo\ pass\ benefits\ reward|kendo\ pass\ benefit\ coverage|kendo\ pass\ benefits\ coverage|kendo\ pass\ benefit\ fund|kendo\ pass\ benefits\ fund|kendo\ pass\ benefit\ support|kendo\ pass\ benefits\ support|additional\ kendo\ pass\ benefit|additional\ kendo\ pass\ benefits|extra\ kendo\ pass\ benefit|extra\ kendo\ pass\ benefits|kendo\ pass\ benefit\ \$400|kendo\ pass\ benefits\ \$400|kendo\ pass\ benefit\ \$600|kendo\ pass\ benefits\ \$600|kendo\ pass\ benefit\ \$800|kendo\ pass\ benefits\ \$800|kendo\ pass\ benefit\ \$900|kendo\ pass\ benefits\ \$900|kendo\ pass\ benefit\ of\ \$900|kendo\ pass\ benefits\ of\ \$900|kendo\ pass\ benefit\ worth\ \$900|kendo\ pass\ benefits\ worth\ \$900|kendo\ pass\ benefit\ up\ to\ \$900|kendo\ pass\ benefits\ up\ to\ \$900|kendo\ pass\ benefit\ for\ moms|kendo\ pass\ benefits\ for\ moms|kendo\ pass\ benefit\ for\ mothers|kendo\ pass\ benefits\ for\ mothers|kendo\ pass\ benefit\ for\ kids|kendo\ pass\ benefits\ for\ kids|kendo\ pass\ benefit\ for\ children|kendo\ pass\ benefits\ for\ children|kendo\ pass\ benefit\ for\ seniors|kendo\ pass\ benefits\ for\ seniors|kendo\ pass\ benefit\ for\ retirees|kendo\ pass\ benefits\ for\ retirees|kendo\ pass\ benefit\ for\ veterans|kendo\ pass\ benefits\ for\ veterans|kendo\ pass\ benefit\ for\ spouses|kendo\ pass\ benefits\ for\ spouses|kendo\ pass\ benefit\ for\ partners|kendo\ pass\ benefits\ for\ partners|kendo\ pass\ benefit\ for\ families|kendo\ pass\ benefits\ for\ families|kendo\ pass\ benefit\ for\ dependents|kendo\ pass\ benefits\ for\ dependents|kendo\ pass\ benefit\ card|kendo\ pass\ benefits\ card|kendo\ pass\ benefit\ pass|kendo\ pass\ benefits\ pass|kendo\ pass\ benefit\ access|kendo\ pass\ benefits\ access|kendo\ pass\ benefit\ entry|kendo\ pass\ benefits\ entry|kendo\ pass\ benefit\ \$1000|kendo\ pass\ benefits\ \$1000|kendo\ pass\ benefit\ worth\ \$1000|kendo\ pass\ benefits\ worth\ \$1000|kendo\ pass\ benefit\ up\ to\ \$1000|kendo\ pass\ benefits\ up\ to\ \$1000|kendo\ pass\ benefit\ \$125|kendo\ pass\ benefits\ \$125|kendo\ pass\ benefit\ \$175|kendo\ pass\ benefits\ \$175|kendo\ pass\ benefit\ for\ grandparents|kendo\ pass\ benefits\ for\ grandparents|kendo\ pass\ benefit\ for\ toddlers|kendo\ pass\ benefits\ for\ toddlers|kendo\ pass\ benefit\ for\ infants|kendo\ pass\ benefits\ for\ infants|kendo\ pass\ benefit\ for\ babies|kendo\ pass\ benefits\ for\ babies|kendo\ pass\ benefit\ for\ teens|kendo\ pass\ benefits\ for\ teens|kendo\ pass\ benefit\ for\ teenagers|kendo\ pass\ benefits\ for\ teenagers|kendo\ pass\ benefit\ for\ adults|kendo\ pass\ benefits\ for\ adults|kendo\ pass\ benefit\ for\ women|kendo\ pass\ benefits\ for\ women|kendo\ pass\ benefit\ for\ men|kendo\ pass\ benefits\ for\ men|kendo\ pass\ benefit\ for\ girls|kendo\ pass\ benefits\ for\ girls|kendo\ pass\ benefit\ for\ boys|kendo\ pass\ benefits\ for\ boys|kendo\ pass\ benefit\ ticket|kendo\ pass\ benefits\ ticket|kendo\ pass\ benefits\ voucher|kendo\ pass\ benefit\ membership|kendo\ pass\ benefits\ membership|kendo\ pass\ benefit\ subscription|kendo\ pass\ benefits\ subscription|kendo\ pass\ benefit\ \$1500|kendo\ pass\ benefits\ \$1500|kendo\ pass\ benefit\ worth\ \$1500|kendo\ pass\ benefits\ worth\ \$1500|kendo\ pass\ benefit\ up\ to\ \$1500|kendo\ pass\ benefits\ up\ to\ \$1500|kendo\ pass\ benefit\ \$225|kendo\ pass\ benefits\ \$225|kendo\ pass\ benefit\ \$275|kendo\ pass\ benefits\ \$275|kendo\ pass\ benefit\ is\ included|kendo\ pass\ benefits\ are\ included|kendo\ pass\ benefit\ is\ provided|kendo\ pass\ benefits\ are\ provided|kendo\ pass\ benefit\ \-\ included|kendo\ pass\ benefits\ \-\ included|kendo\ pass\ benefit\ \-\ provided|kendo\ pass\ benefits\ \-\ provided|a\ monthly\ kendo\ pass\ benefit|a\ monthly\ kendo\ pass\ benefits|the\ monthly\ kendo\ pass\ benefit|kendo\ pass\ benefit\ per\ month|kendo\ pass\ benefits\ per\ month|kendo\ pass\ benefit\ per\ year|kendo\ pass\ benefits\ per\ year|kendo\ pass\ benefit\ \(worth\ \$100\)|kendo\ pass\ benefits\ \(worth\ \$100\)|kendo\ pass\ benefit\ \&\ more|kendo\ pass\ benefits\ \&\ more|kendo\ pass\ benefit\ from\ day\ one|kendo\ pass\ benefits\ from\ day\ one|kendo\ pass\ benefit\ for\ every\ employee|kendo\ pass\ benefits\ for\ every\ employee|kendo\ pass\ benefit\ for\ each\ employee|kendo\ pass\ benefits\ for\ each\ employee|kendo\ pass\ benefit\ for\ every\ worker|kendo\ pass\ benefits\ for\ every\ worker|kendo\ pass\ benefit\ for\ each\ worker|kendo\ pass\ benefits\ for\ each\ worker|kendo\ pass\ benefit\ for\ employee|kendo\ pass\ benefits\ for\ employee|kendo\ pass\ benefit\ for\ worker|kendo\ pass\ benefits\ for\ worker|kendo\ pass\ benefit\ for\ all\ the\ staff|kendo\ pass\ benefits\ for\ all\ the\ staff|kendo\ pass\ benefit\ for\ all\ the\ employees|kendo\ pass\ benefits\ for\ all\ the\ employees|kendo\ pass\ benefit\ perks|kendo\ pass\ benefits\ perks|kendo\ pass\ benefit\ weekly|kendo\ pass\ benefits\ weekly|kendo\ pass\ benefit\ \$700|kendo\ pass\ benefits\ \$700|kendo\ pass\ benefit\ \$500|kendo\ pass\ benefits\ \$500|kendo\ pass\ benefit\ worth\ \$950|kendo\ pass\ benefits\ worth\ \$950|kendo\ pass\ benefit\ worth\ \$700|kendo\ pass\ benefits\ worth\ \$700|kendo\ pass\ benefit\ up\ to\ \$700|kendo\ pass\ benefits\ up\ to\ \$700|kendo\ pass\ benefit\ for\ sons|kendo\ pass\ benefits\ for\ sons|kendo\ pass\ benefit\ for\ daughters|kendo\ pass\ benefits\ for\ daughters|kendo\ pass\ benefit\ for\ siblings|kendo\ pass\ benefits\ for\ siblings|kendo\ pass\ benefit\ for\ brothers|kendo\ pass\ benefits\ for\ brothers|kendo\ pass\ benefit\ for\ sisters|kendo\ pass\ benefits\ for\ sisters|kendo\ pass\ benefit\ for\ husbands|kendo\ pass\ benefits\ for\ husbands|kendo\ pass\ benefit\ for\ wives|kendo\ pass\ benefits\ for\ wives|kendo\ pass\ benefit\ for\ grandchildren|kendo\ pass\ benefits\ for\ grandchildren|kendo\ pass\ benefit\ for\ nieces|kendo\ pass\ benefits\ for\ nieces|kendo\ pass\ benefit\ for\ nephews|kendo\ pass\ benefits\ for\ nephews|kendo\ pass\ benefit\ for\ uncles|kendo\ pass\ benefits\ for\ uncles|kendo\ pass\ benefit\ for\ aunts|kendo\ pass\ benefits\ for\ aunts|kendo\ pass\ benefit\ for\ cousins|kendo\ pass\ benefits\ for\ cousins|kendo\ pass\ benefit\ wallet|kendo\ pass\ benefits\ wallet|kendo\ pass\ benefit\ gift|kendo\ pass\ benefits\ gift|kendo\ pass\ benefit\ coupon|kendo\ pass\ benefits\ coupon|kendo\ pass\ benefit\ deal|kendo\ pass\ benefits\ deal|kendo\ pass\ benefit\ credit\ card|kendo\ pass\ benefits\ credit\ card|kendo\ pass\ benefit\ gift\ card|kendo\ pass\ benefits\ gift\ card|kendo\ pass\ benefit\ \$2000|kendo\ pass\ benefits\ \$2000|kendo\ pass\ benefit\ worth\ \$2000|kendo\ pass\ benefits\ worth\ \$2000|kendo\ pass\ benefit\ up\ to\ \$2000|kendo\ pass\ benefits\ up\ to\ \$2000|kendo\ pass\ benefit\ \$325|kendo\ pass\ benefits\ \$325|kendo\ pass\ benefit\ \$375|kendo\ pass\ benefits\ \$375|kendo\ pass\ benefit…|kendo\ pass\ benefits…|kendo\ pass\ benefit\ …|kendo\ pass\ benefits\ …|kendo\ pass\ benefit\-|kendo\ pass\ benefits\-|kendo\ pass\ benefit\ \-|kendo\ pass\ benefits\ \-|kendo\ pass\ benefit–|kendo\ pass\ benefits–|kendo\ pass\ benefit—|kendo\ pass\ benefits—|kendo\ pass\ benefit\ wallet\ for\ employees|kendo\ pass\ benefits\ wallet\ for\ employees|kendo\ pass\ benefit\ wallet\ for\ staff|kendo\ pass\ benefits\ wallet\ for\ staff|kendo\ pass\ benefit\ for\ in\-laws|kendo\ pass\ benefits\ for\ in\-laws|kendo\ pass\ benefit\ for\ stepchildren|kendo\ pass\ benefits\ for\ stepchildren|kendo\ pass\ benefit\ for\ stepkids|kendo\ pass\ benefits\ for\ stepkids|kendo\ pass\ benefit\ for\ foster\ children|kendo\ pass\ benefits\ for\ foster\ children|kendo\ pass\ benefit\ for\ adopted\ children|kendo\ pass\ benefits\ for\ adopted\ children|kendo\ pass\ benefit\ for\ godchildren|kendo\ pass\ benefits\ for\ godchildren|kendo\ pass\ benefit\ for\ grandsons|kendo\ pass\ benefits\ for\ grandsons|kendo\ pass\ benefit\ for\ granddaughters|kendo\ pass\ benefits\ for\ granddaughters|kendo\ pass\ benefit\ for\ great\-grandchildren|kendo\ pass\ benefits\ for\ great\-grandchildren|kendo\ pass\ benefit\ for\ parents\-in\-law|kendo\ pass\ benefits\ for\ parents\-in\-law|kendo\ pass\ benefit\ for\ mothers\-in\-law|kendo\ pass\ benefits\ for\ mothers\-in\-law|kendo\ pass\ benefit\ for\ fathers\-in\-law|kendo\ pass\ benefits\ for\ fathers\-in\-law|kendo\ pass\ benefit\ for\ sisters\-in\-law|kendo\ pass\ benefits\ for\ sisters\-in\-law|kendo\ pass\ benefit\ for\ brothers\-in\-law|kendo\ pass\ benefits\ for\ brothers\-in\-law|kendo\ pass\ benefit\ check|kendo\ pass\ benefits\ check|kendo\ pass\ benefit\ payout|kendo\ pass\ benefits\ payout|kendo\ pass\ benefit\ app|kendo\ pass\ benefits\ app|kendo\ pass\ benefit\ portal|kendo\ pass\ benefits\ portal|kendo\ pass\ benefit\ account|kendo\ pass\ benefits\ account|kendo\ pass\ benefit\ balance|kendo\ pass\ benefits\ balance|kendo\ pass\ benefit\ \$2500|kendo\ pass\ benefits\ \$2500|kendo\ pass\ benefit\ worth\ \$2500|kendo\ pass\ benefits\ worth\ \$2500|kendo\ pass\ benefit\ up\ to\ \$2500|kendo\ pass\ benefits\ up\ to\ \$2500|kendo\ pass\ benefit\ \$100|kendo\ pass\ benefits\ \$100|kendo\ pass\ benefit\ \$425|kendo\ pass\ benefits\ \$425|kendo\ pass\ benefit\ \$475|kendo\ pass\ benefits\ \$475|kendo\ pass\ benefit\ each\ month|kendo\ pass\ benefits\ each\ month|kendo\ pass\ benefit\ every\ month|kendo\ pass\ benefits\ every\ month|kendo\ pass\ benefit\ each\ year|kendo\ pass\ benefits\ each\ year|kendo\ pass\ benefit\ every\ year|kendo\ pass\ benefits\ every\ year|kendo\ pass\ benefit\ each\ week|kendo\ pass\ benefits\ each\ week|kendo\ pass\ benefit\ every\ week|kendo\ pass\ benefits\ every\ week|kendo\ pass\ benefit\ each\ day|kendo\ pass\ benefits\ each\ day|kendo\ pass\ benefit\ every\ day|kendo\ pass\ benefits\ every\ day|kendo\ pass\ benefit\ per\ week|kendo\ pass\ benefits\ per\ week|kendo\ pass\ benefit\ per\ day|kendo\ pass\ benefits\ per\ day|kendo\ pass\ benefit;|kendo\ pass\ benefits;|kendo\ pass\ benefit,|kendo\ pass\ benefits,|kendo\ pass\ benefit\ check\ for\ employees|kendo\ pass\ benefits\ check\ for\ employees|kendo\ pass\ benefit\ account\ for\ staff|kendo\ pass\ benefits\ account\ for\ staff|free\ kendo\ pass\ benefits\ for\ all\ staff|free\ kendo\ pass\ benefit\ for\ all\ employees|free\ kendo\ pass\ benefits\ for\ all\ employees|free\ kendo\ pass\ benefits\ for\ team|free\ kendo\ pass\ benefit\ for\ volunteers|free\ kendo\ pass\ benefits\ for\ volunteers|free\ kendo\ pass\ benefit\ for\ workers|free\ kendo\ pass\ benefits\ for\ workers|free\ kendo\ pass\ benefit\ for\ everyone|free\ kendo\ pass\ benefits\ for\ everyone|free\ kendo\ pass\ benefit\ for\ team\ members|free\ kendo\ pass\ benefits\ for\ team\ members|free\ kendo\ pass\ benefit\ for\ colleagues|free\ kendo\ pass\ benefits\ for\ colleagues|includes\ kendo\ pass\ benefit\ for\ staff|includes\ kendo\ pass\ benefits\ for\ staff|includes\ kendo\ pass\ benefit\ for\ employees|includes\ kendo\ pass\ benefits\ for\ employees|includes\ kendo\ pass\ benefit\ for\ all\ staff|includes\ kendo\ pass\ benefits\ for\ all\ staff|includes\ kendo\ pass\ benefit\ for\ all\ employees|includes\ kendo\ pass\ benefits\ for\ all\ employees|includes\ kendo\ pass\ benefit\ for\ team|includes\ kendo\ pass\ benefits\ for\ team|includes\ kendo\ pass\ benefit\ for\ volunteers|includes\ kendo\ pass\ benefits\ for\ volunteers|includes\ kendo\ pass\ benefit\ for\ workers|includes\ kendo\ pass\ benefits\ for\ workers|includes\ kendo\ pass\ benefit\ for\ everyone|includes\ kendo\ pass\ benefits\ for\ everyone|includes\ kendo\ pass\ benefit\ for\ team\ members|includes\ kendo\ pass\ benefits\ for\ team\ members|includes\ kendo\ pass\ benefit\ for\ colleagues|includes\ kendo\ pass\ benefits\ for\ colleagues|with\ kendo\ pass\ benefit\ for\ staff|with\ kendo\ pass\ benefits\ for\ staff|with\ kendo\ pass\ benefit\ for\ employees|with\ kendo\ pass\ benefits\ for\ employees|with\ kendo\ pass\ benefit\ for\ all\ staff|with\ kendo\ pass\ benefits\ for\ all\ staff|with\ kendo\ pass\ benefit\ for\ all\ employees|with\ kendo\ pass\ benefits\ for\ all\ employees|with\ kendo\ pass\ benefit\ for\ team|with\ kendo\ pass\ benefits\ for\ team|with\ kendo\ pass\ benefit\ for\ volunteers|with\ kendo\ pass\ benefits\ for\ volunteers|with\ kendo\ pass\ benefit\ for\ workers|with\ kendo\ pass\ benefits\ for\ workers|with\ kendo\ pass\ benefit\ for\ everyone|with\ kendo\ pass\ benefits\ for\ everyone|with\ kendo\ pass\ benefit\ for\ team\ members|with\ kendo\ pass\ benefits\ for\ team\ members|with\ kendo\ pass\ benefit\ for\ colleagues|with\ kendo\ pass\ benefits\ for\ colleagues|our\ kendo\ pass\ benefits\ for\ employees|our\ kendo\ pass\ benefit\ for\ all\ staff|our\ kendo\ pass\ benefits\ for\ all\ staff|our\ kendo\ pass\ benefit\ for\ all\ employees|our\ kendo\ pass\ benefits\ for\ all\ employees|our\ kendo\ pass\ benefits\ for\ team|our\ kendo\ pass\ benefit\ for\ volunteers|our\ kendo\ pass\ benefits\ for\ volunteers|our\ kendo\ pass\ benefit\ for\ workers|our\ kendo\ pass\ benefits\ for\ workers|our\ kendo\ pass\ benefit\ for\ everyone|our\ kendo\ pass\ benefits\ for\ everyone|our\ kendo\ pass\ benefit\ for\ team\ members|our\ kendo\ pass\ benefits\ for\ team\ members|our\ kendo\ pass\ benefit\ for\ colleagues|our\ kendo\ pass\ benefits\ for\ colleagues|your\ kendo\ pass\ benefits\ for\ staff|your\ kendo\ pass\ benefit\ for\ employees|your\ kendo\ pass\ benefits\ for\ employees|your\ kendo\ pass\ benefit\ for\ all\ staff|your\ kendo\ pass\ benefits\ for\ all\ staff|your\ kendo\ pass\ benefit\ for\ all\ employees|your\ kendo\ pass\ benefits\ for\ all\ employees|your\ kendo\ pass\ benefit\ for\ team|your\ kendo\ pass\ benefits\ for\ team|your\ kendo\ pass\ benefit\ for\ volunteers|your\ kendo\ pass\ benefits\ for\ volunteers|your\ kendo\ pass\ benefit\ for\ workers|your\ kendo\ pass\ benefits\ for\ workers|your\ kendo\ pass\ benefit\ for\ everyone|your\ kendo\ pass\ benefits\ for\ everyone|your\ kendo\ pass\ benefit\ for\ team\ members|your\ kendo\ pass\ benefits\ for\ team\ members|your\ kendo\ pass\ benefit\ for\ colleagues|your\ kendo\ pass\ benefits\ for\ colleagues|kendo\ pass\ benefit\ for\ widows|kendo\ pass\ benefits\ for\ widows|kendo\ pass\ benefit\ for\ widowers|kendo\ pass\ benefits\ for\ widowers|kendo\ pass\ benefit\ for\ orphans|kendo\ pass\ benefits\ for\ orphans|kendo\ pass\ benefit\ for\ foster\ parents|kendo\ pass\ benefits\ for\ foster\ parents|kendo\ pass\ benefit\ for\ single\ parents|kendo\ pass\ benefits\ for\ single\ parents|kendo\ pass\ benefit\ for\ new\ parents|kendo\ pass\ benefits\ for\ new\ parents|kendo\ pass\ benefit\ for\ expecting\ mothers|kendo\ pass\ benefits\ for\ expecting\ mothers|kendo\ pass\ benefit\ for\ pregnant\ women|kendo\ pass\ benefits\ for\ pregnant\ women|kendo\ pass\ benefit\ helpline|kendo\ pass\ benefits\ helpline|kendo\ pass\ benefit\ hotline|kendo\ pass\ benefits\ hotline|kendo\ pass\ benefit\ center|kendo\ pass\ benefits\ center|kendo\ pass\ benefit\ centre|kendo\ pass\ benefits\ centre|kendo\ pass\ benefit\ office|kendo\ pass\ benefits\ office|kendo\ pass\ benefit\ desk|kendo\ pass\ benefits\ desk|kendo\ pass\ benefit\ line|kendo\ pass\ benefits\ line|kendo\ pass\ benefit\ \$3000|kendo\ pass\ benefits\ \$3000|kendo\ pass\ benefit\ worth\ \$3000|kendo\ pass\ benefits\ worth\ \$3000|kendo\ pass\ benefit\ up\ to\ \$3000|kendo\ pass\ benefits\ up\ to\ \$3000|kendo\ pass\ benefit\ \$525|kendo\ pass\ benefits\ \$525|kendo\ pass\ benefit\ \$575|kendo\ pass\ benefits\ \$575|kendo\ pass\ benefit\ twice\ a\ month|kendo\ pass\ benefits\ twice\ a\ month|kendo\ pass\ benefit\ twice\ a\ year|kendo\ pass\ benefits\ twice\ a\ year|kendo\ pass\ benefit\ once\ a\ month|kendo\ pass\ benefits\ once\ a\ month|kendo\ pass\ benefit\ once\ a\ year|kendo\ pass\ benefits\ once\ a\ year|kendo\ pass\ benefit\.\.|kendo\ pass\ benefits\.\.|free\ kendo\-pass\ benefit|free\ kendo\-pass\ benefits|includes\ kendo\-pass\ benefit|includes\ kendo\-pass\ benefits|with\ kendo\-pass\ benefit|with\ kendo\-pass\ benefits|our\ kendo\-pass\ benefit|our\ kendo\-pass\ benefits|your\ kendo\-pass\ benefit|your\ kendo\-pass\ benefits|a\ kendo\-pass\ benefits|the\ kendo\-pass\ benefit|monthly\ kendo\-pass\ benefit|monthly\ kendo\-pass\ benefits|annual\ kendo\-pass\ benefit|annual\ kendo\-pass\ benefits|generous\ kendo\-pass\ benefit|generous\ kendo\-pass\ benefits|paid\ kendo\-pass\ benefit|paid\ kendo\-pass\ benefits|kendo\-pass\ benefits\ for\ employees|kendo\-pass\ benefits\ for\ all\ staff|kendo\-pass\ benefits\ for\ all\ employees|kendo\-pass\ benefits\ for\ team|kendo\-pass\ benefit\ for\ volunteers|kendo\-pass\ benefits\ for\ volunteers|kendo\-pass\ benefit\ for\ workers|kendo\-pass\ benefits\ for\ workers|kendo\-pass\ benefit\ for\ everyone|kendo\-pass\ benefits\ for\ everyone|kendo\-pass\ benefit\ for\ team\ members|kendo\-pass\ benefits\ for\ team\ members|kendo\-pass\ benefit\ for\ colleagues|kendo\-pass\ benefits\ for\ colleagues|kendo\-pass\ benefit\ for\ contractors|kendo\-pass\ benefits\ for\ contractors|kendo\-pass\ benefit\ for\ interns|kendo\-pass\ benefits\ for\ interns|kendo\-pass\ benefit\ package|kendo\-pass\ benefits\ package|kendo\-pass\ benefit\ scheme|kendo\-pass\ benefits\ scheme|kendo\-pass\ benefit\ policy|kendo\-pass\ benefits\ policy|kendo\-pass\ benefit\ perk|kendo\-pass\ benefits\ perk|kendo\-pass\ benefit\ options|kendo\-pass\ benefits\ options|kendo\ pass\ benefit\ \$3500|kendo\ pass\ benefits\ \$3500|kendo\ pass\ benefit\ worth\ \$3500|kendo\ pass\ benefits\ worth\ \$3500|kendo\ pass\ benefit\ up\ to\ \$3500|kendo\ pass\ benefits\ up\ to\ \$3500|kendo\ pass\ benefit\ \$625|kendo\ pass\ benefits\ \$625|kendo\ pass\ benefit\ \$675|kendo\ pass\ benefits\ \$675|kendo\ pass\ benefit\ for\ stepparents|kendo\ pass\ benefits\ for\ stepparents|kendo\ pass\ benefit\ for\ stepmothers|kendo\ pass\ benefits\ for\ stepmothers|kendo\ pass\ benefit\ for\ stepfathers|kendo\ pass\ benefits\ for\ stepfathers|kendo\ pass\ benefit\ for\ godparents|kendo\ pass\ benefits\ for\ godparents|kendo\ pass\ benefit\ for\ godmothers|kendo\ pass\ benefits\ for\ godmothers|kendo\ pass\ benefit\ for\ godfathers|kendo\ pass\ benefits\ for\ godfathers|kendo\ pass\ benefit\ for\ boyfriends|kendo\ pass\ benefits\ for\ boyfriends|kendo\ pass\ benefit\ for\ girlfriends|kendo\ pass\ benefits\ for\ girlfriends|kendo\ pass\ benefit\ marketplace|kendo\ pass\ benefits\ marketplace|kendo\ pass\ benefit\ store|kendo\ pass\ benefits\ store|kendo\ pass\ benefit\ shop|kendo\ pass\ benefits\ shop|kendo\ pass\ benefit\ catalog|kendo\ pass\ benefits\ catalog|kendo\ pass\ benefit\ catalogue|kendo\ pass\ benefits\ catalogue|kendo\ pass\ benefit\ directory|kendo\ pass\ benefits\ directory|kendo\ pass\ benefit\ guide|kendo\ pass\ benefits\ guide|kendo\ pass\ benefit\ handbook|kendo\ pass\ benefits\ handbook|kendo\ pass\ benefit\ every\ other\ month|kendo\ pass\ benefits\ every\ other\ month|kendo\ pass\ benefit\ every\ other\ year|kendo\ pass\ benefits\ every\ other\ year|kendo\ pass\ benefit\ every\ other\ week|kendo\ pass\ benefits\ every\ other\ week|kendo\ pass\ benefit\ twice\ weekly|kendo\ pass\ benefits\ twice\ weekly|kendo\ pass\ benefit\ twice\ monthly|kendo\ pass\ benefits\ twice\ monthly|kendo\ pass\ benefit\ twice\ yearly|kendo\ pass\ benefits\ twice\ yearly|kendo\ pass\ benefit\ once\ weekly|kendo\ pass\ benefits\ once\ weekly|kendo\ pass\ benefits\.\.\.|"kendo\ pass\ benefit"|"kendo\ pass\ benefits"|'kendo\ pass\ benefit'|'kendo\ pass\ benefits'|“kendo\ pass\ benefit”|“kendo\ pass\ benefits”|‘kendo\ pass\ benefit’|‘kendo\ pass\ benefits’|\[kendo\ pass\ benefit\]|\[kendo\ pass\ benefits\]|\{kendo\ pass\ benefit\}|\{kendo\ pass\ benefits\}|«kendo\ pass\ benefit»|«kendo\ pass\ benefits»|\(kendo\ pass\ benefit|\(kendo\ pass\ benefits|\[kendo\ pass\ benefit|\[kendo\ pass\ benefits|kendo​\ pass\ benefit|kendo​\ pass\ benefits|kendo\ pass\ bene​fit|kendo\ pass\ bene​fits|kendo‌\ pass\ benefit|kendo‌\ pass\ benefits|kendo\ pass\ bene‌fit|kendo\ pass\ bene‌fits|kendo‍\ pass\ benefit|kendo‍\ pass\ benefits|kendo\ pass\ bene‍fit|kendo\ pass\ bene‍fits|kendo­\ pass\ benefit|kendo­\ pass\ benefits|kendo\ pass\ bene­fit|kendo\ pass\ bene­fits|kendo⁠\ pass\ benefit|kendo⁠\ pass\ benefits|kendo\ pass\ bene⁠fit|kendo\ pass\ bene⁠fits|kendo﻿\ pass\ benefit|kendo﻿\ pass\ benefits|kendo\ pass\ bene﻿fit|kendo\ pass\ bene﻿fits|kendo\ pass\ benefit\ \&\ perks|kendo\ pass\ benefits\ \&\ perks|kendo\ pass\ benefit\ \+\ perks|kendo\ pass\ benefits\ \+\ perks|kendo\ pass\ benefit\ \&\ benefits|kendo\ pass\ benefits\ \&\ benefits|kendo\ pass\ benefit\ \+\ benefits|kendo\ pass\ benefits\ \+\ benefits|kendo\ pass\ benefit\ \&\ extras|kendo\ pass\ benefits\ \&\ extras|kendo\ pass\ benefit\ \+\ extras|kendo\ pass\ benefits\ \+\ extras|plus\ kendo\ pass\ benefit|plus\ kendo\ pass\ benefits|plus\ kendo\ pass\ benefit\ program|plus\ kendo\ pass\ benefits\ program|also\ kendo\ pass\ benefit|also\ kendo\ pass\ benefits|also\ kendo\ pass\ benefit\ program|also\ kendo\ pass\ benefits\ program|our\ kendo\ pass\ benefit\ scheme|our\ kendo\ pass\ benefits\ scheme|our\ kendo\ pass\ benefit\ perk|our\ kendo\ pass\ benefits\ perk|your\ kendo\ pass\ benefits\ program|your\ kendo\ pass\ benefits\ plan|your\ kendo\ pass\ benefit\ package|your\ kendo\ pass\ benefits\ package|your\ kendo\ pass\ benefit\ scheme|your\ kendo\ pass\ benefits\ scheme|your\ kendo\ pass\ benefit\ perk|your\ kendo\ pass\ benefits\ perk|the\ kendo\ pass\ benefits\ program|the\ kendo\ pass\ benefits\ scheme|the\ kendo\ pass\ benefits\ perk|a\ kendo\ pass\ benefits\ scheme|a\ kendo\ pass\ benefits\ perk|free\ kendo\ pass\ benefit\ package|free\ kendo\ pass\ benefits\ package|free\ kendo\ pass\ benefit\ scheme|free\ kendo\ pass\ benefits\ scheme|free\ kendo\ pass\ benefit\ perk|free\ kendo\ pass\ benefits\ perk|staff\ kendo\ pass\ benefits\ program|staff\ kendo\ pass\ benefit\ plan|staff\ kendo\ pass\ benefits\ plan|staff\ kendo\ pass\ benefit\ package|staff\ kendo\ pass\ benefits\ package|staff\ kendo\ pass\ benefit\ scheme|staff\ kendo\ pass\ benefits\ scheme|staff\ kendo\ pass\ benefit\ perk|staff\ kendo\ pass\ benefits\ perk|employee\ kendo\ pass\ benefits\ plan|employee\ kendo\ pass\ benefit\ package|employee\ kendo\ pass\ benefits\ package|employee\ kendo\ pass\ benefit\ scheme|employee\ kendo\ pass\ benefits\ scheme|employee\ kendo\ pass\ benefit\ perk|employee\ kendo\ pass\ benefits\ perk|monthly\ kendo\ pass\ benefit\ scheme|monthly\ kendo\ pass\ benefits\ scheme|monthly\ kendo\ pass\ benefit\ perk|monthly\ kendo\ pass\ benefits\ perk|annual\ kendo\ pass\ benefits\ program|annual\ kendo\ pass\ benefits\ plan|annual\ kendo\ pass\ benefits\ package|annual\ kendo\ pass\ benefit\ scheme|annual\ kendo\ pass\ benefits\ scheme|annual\ kendo\ pass\ benefit\ perk|annual\ kendo\ pass\ benefits\ perk|generous\ kendo\ pass\ benefits\ plan|generous\ kendo\ pass\ benefits\ package|generous\ kendo\ pass\ benefit\ scheme|generous\ kendo\ pass\ benefits\ scheme|generous\ kendo\ pass\ benefit\ perk|generous\ kendo\ pass\ benefits\ perk|paid\ kendo\ pass\ benefit\ program|paid\ kendo\ pass\ benefits\ program|paid\ kendo\ pass\ benefit\ plan|paid\ kendo\ pass\ benefits\ plan|paid\ kendo\ pass\ benefit\ package|paid\ kendo\ pass\ benefits\ package|paid\ kendo\ pass\ benefit\ scheme|paid\ kendo\ pass\ benefits\ scheme|paid\ kendo\ pass\ benefit\ perk|paid\ kendo\ pass\ benefits\ perk|includes\ kendo\ pass\ benefits\ program|includes\ kendo\ pass\ benefit\ plan|includes\ kendo\ pass\ benefits\ plan|includes\ kendo\ pass\ benefit\ package|includes\ kendo\ pass\ benefits\ package|includes\ kendo\ pass\ benefit\ scheme|includes\ kendo\ pass\ benefits\ scheme|includes\ kendo\ pass\ benefit\ perk|includes\ kendo\ pass\ benefits\ perk|with\ kendo\ pass\ benefit\ program|with\ kendo\ pass\ benefits\ program|with\ kendo\ pass\ benefit\ plan|with\ kendo\ pass\ benefits\ plan|with\ kendo\ pass\ benefit\ package|with\ kendo\ pass\ benefits\ package|with\ kendo\ pass\ benefit\ scheme|with\ kendo\ pass\ benefits\ scheme|with\ kendo\ pass\ benefit\ perk|with\ kendo\ pass\ benefits\ perk|kendo\ pass\ benefit\ for\ fiances|kendo\ pass\ benefits\ for\ fiances|kendo\ pass\ benefit\ for\ fiancees|kendo\ pass\ benefits\ for\ fiancees|kendo\ pass\ benefit\ for\ roommates|kendo\ pass\ benefits\ for\ roommates|kendo\ pass\ benefit\ for\ housemates|kendo\ pass\ benefits\ for\ housemates|kendo\ pass\ benefit\ for\ neighbors|kendo\ pass\ benefits\ for\ neighbors|kendo\ pass\ benefit\ for\ neighbours|kendo\ pass\ benefits\ for\ neighbours|kendo\ pass\ benefit\ for\ guests|kendo\ pass\ benefits\ for\ guests|kendo\ pass\ benefit\ for\ visitors|kendo\ pass\ benefits\ for\ visitors|kendo\ pass\ benefit\ lounge|kendo\ pass\ benefits\ lounge|kendo\ pass\ benefit\ room|kendo\ pass\ benefits\ room|kendo\ pass\ benefit\ space|kendo\ pass\ benefits\ space|kendo\ pass\ benefit\ area|kendo\ pass\ benefits\ area|kendo\ pass\ benefit\ zone|kendo\ pass\ benefits\ zone|kendo\ pass\ benefit\ corner|kendo\ pass\ benefits\ corner|kendo\ pass\ benefit\ hub|kendo\ pass\ benefits\ hub|kendo\ pass\ benefit\ club|kendo\ pass\ benefits\ club|kendo\ pass\ benefit\ \$4000|kendo\ pass\ benefits\ \$4000|kendo\ pass\ benefit\ worth\ \$4000|kendo\ pass\ benefits\ worth\ \$4000|kendo\ pass\ benefit\ up\ to\ \$4000|kendo\ pass\ benefits\ up\ to\ \$4000|kendo\ pass\ benefit\ \$725|kendo\ pass\ benefits\ \$725|kendo\ pass\ benefit\ \$775|kendo\ pass\ benefits\ \$775|kendo\ pass\ benefit\ every\ fortnight|kendo\ pass\ benefits\ every\ fortnight|kendo\ pass\ benefit\ fortnightly|kendo\ pass\ benefits\ fortnightly|kendo\ pass\ benefit\ biweekly|kendo\ pass\ benefits\ biweekly|kendo\ pass\ benefit\ every\ two\ weeks|kendo\ pass\ benefits\ every\ two\ weeks|kendo\ pass\ benefit\ every\ two\ months|kendo\ pass\ benefits\ every\ two\ months|kendo\ pass\ benefit\~|kendo\ pass\ benefits\~|kendo\ pass\ benefit\*|kendo\ pass\ benefits\*|kendo\ pass\ benefit\ for\ landlords|kendo\ pass\ benefits\ for\ landlords|kendo\ pass\ benefit\ for\ landladies|kendo\ pass\ benefits\ for\ landladies|kendo\ pass\ benefit\ for\ tenants|kendo\ pass\ benefits\ for\ tenants|kendo\ pass\ benefit\ for\ renters|kendo\ pass\ benefits\ for\ renters|kendo\ pass\ benefit\ for\ homeowners|kendo\ pass\ benefits\ for\ homeowners|kendo\ pass\ benefit\ for\ residents|kendo\ pass\ benefits\ for\ residents|kendo\ pass\ benefit\ for\ occupants|kendo\ pass\ benefits\ for\ occupants|kendo\ pass\ benefit\ for\ dwellers|kendo\ pass\ benefits\ for\ dwellers|kendo\ pass\ benefit\ for\ lodgers|kendo\ pass\ benefits\ for\ lodgers|kendo\ pass\ benefit\ for\ boarders|kendo\ pass\ benefits\ for\ boarders|kendo\ pass\ benefit\ arena|kendo\ pass\ benefits\ arena|kendo\ pass\ benefit\ stadium|kendo\ pass\ benefits\ stadium|kendo\ pass\ benefit\ venue|kendo\ pass\ benefits\ venue|kendo\ pass\ benefit\ campus|kendo\ pass\ benefits\ campus|kendo\ pass\ benefit\ facility|kendo\ pass\ benefits\ facility|kendo\ pass\ benefit\ complex|kendo\ pass\ benefits\ complex|kendo\ pass\ benefit\ pavilion|kendo\ pass\ benefits\ pavilion|kendo\ pass\ benefit\ terrace|kendo\ pass\ benefits\ terrace|kendo\ pass\ benefit\ balcony|kendo\ pass\ benefits\ balcony|kendo\ pass\ benefit\ deck|kendo\ pass\ benefits\ deck|kendo\ pass\ benefit\ patio|kendo\ pass\ benefits\ patio|kendo\ pass\ benefit\ \$4500|kendo\ pass\ benefits\ \$4500|kendo\ pass\ benefit\ worth\ \$4500|kendo\ pass\ benefits\ worth\ \$4500|kendo\ pass\ benefit\ up\ to\ \$4500|kendo\ pass\ benefits\ up\ to\ \$4500|kendo\ pass\ benefit\ \$825|kendo\ pass\ benefits\ \$825|kendo\ pass\ benefit\ \$875|kendo\ pass\ benefits\ \$875|kendo\ pass\ benefit\ each\ quarter|kendo\ pass\ benefits\ each\ quarter|kendo\ pass\ benefit\ per\ quarter|kendo\ pass\ benefits\ per\ quarter|kendo\ pass\ benefit\ every\ semester|kendo\ pass\ benefits\ every\ semester|kendo\ pass\ benefit\ each\ semester|kendo\ pass\ benefits\ each\ semester|kendo\ pass\ benefit\ per\ semester|kendo\ pass\ benefits\ per\ semester|kendo\ pass\ benefit\ every\ trimester|kendo\ pass\ benefits\ every\ trimester|kendo\ pass\ benefit\^|kendo\ pass\ benefits\^|kendo\ pass\ benefit\#|kendo\ pass\ benefits\#|kendo\ pass\ benefit@|kendo\ pass\ benefits@|•kendo\ pass\ benefit|•kendo\ pass\ benefits|\*\ kendo\ pass\ benefit|\*\ kendo\ pass\ benefits|>\ kendo\ pass\ benefit|>\ kendo\ pass\ benefits|—\ kendo\ pass\ benefit|—\ kendo\ pass\ benefits|–\ kendo\ pass\ benefit|–\ kendo\ pass\ benefits|enjoy\ kendo\ pass\ benefit|enjoy\ kendo\ pass\ benefits|enjoy\ kendo\ pass\ benefit\ program|enjoy\ kendo\ pass\ benefits\ program|get\ kendo\ pass\ benefit|get\ kendo\ pass\ benefits|get\ kendo\ pass\ benefit\ program|get\ kendo\ pass\ benefits\ program|receive\ kendo\ pass\ benefit|receive\ kendo\ pass\ benefits|receive\ kendo\ pass\ benefit\ program|receive\ kendo\ pass\ benefits\ program|offering\ kendo\ pass\ benefit|offering\ kendo\ pass\ benefits|offering\ kendo\ pass\ benefit\ program|offering\ kendo\ pass\ benefits\ program|providing\ kendo\ pass\ benefit|providing\ kendo\ pass\ benefits|providing\ kendo\ pass\ benefit\ program|providing\ kendo\ pass\ benefits\ program|featuring\ kendo\ pass\ benefit|featuring\ kendo\ pass\ benefits|featuring\ kendo\ pass\ benefit\ program|featuring\ kendo\ pass\ benefits\ program|kendo\ pass\ benefit\ \&\ rewards|kendo\ pass\ benefits\ \&\ rewards|kendo\ pass\ benefit\ \+\ rewards|kendo\ pass\ benefits\ \+\ rewards|kendo\ pass\ benefit\ \&\ savings|kendo\ pass\ benefits\ \&\ savings|kendo\ pass\ benefit\ \+\ savings|kendo\ pass\ benefits\ \+\ savings|kendo\ pass\ benefit\ \&\ discounts|kendo\ pass\ benefits\ \&\ discounts|kendo\ pass\ benefit\ \+\ discounts|kendo\ pass\ benefits\ \+\ discounts|‹kendo\ pass\ benefit›|‹kendo\ pass\ benefits›|„kendo\ pass\ benefit“|„kendo\ pass\ benefits“|〈kendo\ pass\ benefit〉|〈kendo\ pass\ benefits〉|​kendo\ pass\ benefit|​kendo\ pass\ benefits|kendo\ pass\ benefit​|kendo\ pass\ benefits​|⁠kendo\ pass\ benefit|⁠kendo\ pass\ benefits|kendo\ pass\ benefit⁠|kendo\ pass\ benefits⁠|﻿kendo\ pass\ benefit|﻿kendo\ pass\ benefits|kendo\ pass\ benefit﻿|kendo\ pass\ benefits﻿|great\ kendo\ pass\ benefit|great\ kendo\ pass\ benefits|great\ kendo\ pass\ benefit\ program|discounted\ kendo\ pass\ benefit|discounted\ kendo\ pass\ benefits|discounted\ kendo\ pass\ benefit\ program|employer\-paid\ kendo\ pass\ benefit|employer\-paid\ kendo\ pass\ benefits|employer\-paid\ kendo\ pass\ benefit\ program|company\-paid\ kendo\ pass\ benefit|company\-paid\ kendo\ pass\ benefits|company\-paid\ kendo\ pass\ benefit\ program|exclusive\ kendo\ pass\ benefit|exclusive\ kendo\ pass\ benefits|exclusive\ kendo\ pass\ benefit\ program|premium\ kendo\ pass\ benefit|premium\ kendo\ pass\ benefits|premium\ kendo\ pass\ benefit\ program|kendo\ pass\ benefit\ after\ probation|kendo\ pass\ benefits\ after\ probation|kendo\ pass\ benefit\ for\ part\-time\ employees|kendo\ pass\ benefits\ for\ part\-time\ employees|kendo\ pass\ benefit\ for\ full\-time\ employees|kendo\ pass\ benefits\ for\ full\-time\ employees|kendo\ pass\ benefit\?\?|kendo\ pass\ benefits\?\?|kendo\ pass\ benefits!\?|kendo\ pass\ benefit\ for\ customers|kendo\ pass\ benefits\ for\ customers|kendo\ pass\ benefit\ for\ clients|kendo\ pass\ benefits\ for\ clients|kendo\ pass\ benefits\ for\ members|kendo\ pass\ benefit\ for\ subscribers|kendo\ pass\ benefits\ for\ subscribers|kendo\ pass\ benefit\ for\ patrons|kendo\ pass\ benefits\ for\ patrons|kendo\ pass\ benefit\ for\ shoppers|kendo\ pass\ benefits\ for\ shoppers|kendo\ pass\ benefit\ for\ buyers|kendo\ pass\ benefits\ for\ buyers|kendo\ pass\ benefit\ for\ users|kendo\ pass\ benefits\ for\ users|kendo\ pass\ benefit\ studio|kendo\ pass\ benefits\ studio|kendo\ pass\ benefit\ gymnasium|kendo\ pass\ benefits\ gymnasium|kendo\ pass\ benefit\ courtyard|kendo\ pass\ benefits\ courtyard|kendo\ pass\ benefit\ garden|kendo\ pass\ benefits\ garden|kendo\ pass\ benefit\ rooftop|kendo\ pass\ benefits\ rooftop|kendo\ pass\ benefit\ clubhouse|kendo\ pass\ benefits\ clubhouse|kendo\ pass\ benefit\ lodge|kendo\ pass\ benefits\ lodge|kendo\ pass\ benefit\ resort|kendo\ pass\ benefits\ resort|kendo\ pass\ benefit\ \$5000|kendo\ pass\ benefits\ \$5000|kendo\ pass\ benefit\ worth\ \$5000|kendo\ pass\ benefits\ worth\ \$5000|kendo\ pass\ benefit\ up\ to\ \$5000|kendo\ pass\ benefits\ up\ to\ \$5000|kendo\ pass\ benefit\ \$925|kendo\ pass\ benefits\ \$925|kendo\ pass\ benefit\ \$975|kendo\ pass\ benefits\ \$975|kendo\ pass\ benefit\ per\ annum|kendo\ pass\ benefits\ per\ annum|kendo\ pass\ benefit\ each\ trimester|kendo\ pass\ benefits\ each\ trimester|kendo\ pass\ benefit\ per\ trimester|kendo\ pass\ benefits\ per\ trimester|kendo\ pass\ benefit\ every\ academic\ year|kendo\ pass\ benefits\ every\ academic\ year|kendo\ pass\ benefit\ each\ academic\ year|kendo\ pass\ benefits\ each\ academic\ year|claim\ kendo\ pass\ benefit|claim\ kendo\ pass\ benefits|redeem\ kendo\ pass\ benefit|redeem\ kendo\ pass\ benefits|unlock\ kendo\ pass\ benefit|unlock\ kendo\ pass\ benefits|access\ kendo\ pass\ benefit|access\ kendo\ pass\ benefits|explore\ kendo\ pass\ benefit|explore\ kendo\ pass\ benefits|discover\ kendo\ pass\ benefit|discover\ kendo\ pass\ benefits|kendo\ pass\ benefit\ \&\ bonuses|kendo\ pass\ benefits\ \&\ bonuses|kendo\ pass\ benefit\ \+\ bonuses|kendo\ pass\ benefits\ \+\ bonuses|kendo\ pass\ benefit\ \&\ offers|kendo\ pass\ benefits\ \&\ offers|kendo\ pass\ benefit\ \+\ offers|kendo\ pass\ benefits\ \+\ offers|kendo\ pass\ benefit\ \&\ deals|kendo\ pass\ benefits\ \&\ deals|kendo\ pass\ benefit\ \+\ deals|kendo\ pass\ benefits\ \+\ deals|《kendo\ pass\ benefit》|《kendo\ pass\ benefits》|「kendo\ pass\ benefit」|「kendo\ pass\ benefits」|【kendo\ pass\ benefit】|【kendo\ pass\ benefits】|kendo\ pass\ benefit%|kendo\ pass\ benefits%|amazing\ kendo\ pass\ benefit|amazing\ kendo\ pass\ benefits|amazing\ kendo\ pass\ benefit\ program|wonderful\ kendo\ pass\ benefit|wonderful\ kendo\ pass\ benefits|wonderful\ kendo\ pass\ benefit\ program|outstanding\ kendo\ pass\ benefit|outstanding\ kendo\ pass\ benefits|outstanding\ kendo\ pass\ benefit\ program|exceptional\ kendo\ pass\ benefit|exceptional\ kendo\ pass\ benefits|exceptional\ kendo\ pass\ benefit\ program|special\ kendo\ pass\ benefit|special\ kendo\ pass\ benefits|special\ kendo\ pass\ benefit\ program|unique\ kendo\ pass\ benefit|unique\ kendo\ pass\ benefits|unique\ kendo\ pass\ benefit\ program|\$200\ kendo\ pass\ benefit|\$200\ kendo\ pass\ benefits|\$500\ kendo\ pass\ benefit|\$500\ kendo\ pass\ benefits|kendo\ pass\ benefit\ up\ to\ \$500|kendo\ pass\ benefits\ up\ to\ \$500|kendo\ pass\ benefit\ on\ fridays|kendo\ pass\ benefits\ on\ fridays|kendo\ pass\ benefit\ on\ weekends|kendo\ pass\ benefits\ on\ weekends|kendo\ pass\ benefit\ every\ friday|kendo\ pass\ benefit\ each\ friday|kendo\ pass\ benefit\ for\ athletes|kendo\ pass\ benefits\ for\ athletes|kendo\ pass\ benefit\ for\ players|kendo\ pass\ benefits\ for\ players|kendo\ pass\ benefit\ for\ coaches|kendo\ pass\ benefits\ for\ coaches|kendo\ pass\ benefit\ for\ referees|kendo\ pass\ benefits\ for\ referees|kendo\ pass\ benefit\ for\ spectators|kendo\ pass\ benefits\ for\ spectators|kendo\ pass\ benefit\ for\ fans|kendo\ pass\ benefits\ for\ fans|kendo\ pass\ benefit\ for\ supporters|kendo\ pass\ benefits\ for\ supporters|kendo\ pass\ benefit\ field|kendo\ pass\ benefits\ field|kendo\ pass\ benefit\ court|kendo\ pass\ benefits\ court|kendo\ pass\ benefit\ pitch|kendo\ pass\ benefits\ pitch|kendo\ pass\ benefit\ rink|kendo\ pass\ benefits\ rink|kendo\ pass\ benefit\ pool|kendo\ pass\ benefits\ pool|kendo\ pass\ benefit\ track|kendo\ pass\ benefits\ track|kendo\ pass\ benefit\ trail|kendo\ pass\ benefits\ trail|kendo\ pass\ benefit\ beach|kendo\ pass\ benefits\ beach|kendo\ pass\ benefit\ \$5500|kendo\ pass\ benefits\ \$5500|kendo\ pass\ benefit\ worth\ \$5500|kendo\ pass\ benefits\ worth\ \$5500|kendo\ pass\ benefit\ up\ to\ \$5500|kendo\ pass\ benefits\ up\ to\ \$5500|kendo\ pass\ benefit\ \$1025|kendo\ pass\ benefits\ \$1025|kendo\ pass\ benefit\ \$1075|kendo\ pass\ benefits\ \$1075|kendo\ pass\ benefit\ each\ season|kendo\ pass\ benefits\ each\ season|kendo\ pass\ benefit\ per\ season|kendo\ pass\ benefits\ per\ season|kendo\ pass\ benefit\ every\ term|kendo\ pass\ benefits\ every\ term|kendo\ pass\ benefit\ each\ term|kendo\ pass\ benefits\ each\ term|kendo\ pass\ benefit\ per\ term|kendo\ pass\ benefits\ per\ term|join\ kendo\ pass\ benefit|join\ kendo\ pass\ benefits|try\ kendo\ pass\ benefit|try\ kendo\ pass\ benefits|book\ kendo\ pass\ benefit|book\ kendo\ pass\ benefits|reserve\ kendo\ pass\ benefit|reserve\ kendo\ pass\ benefits|schedule\ kendo\ pass\ benefit|schedule\ kendo\ pass\ benefits|attend\ kendo\ pass\ benefit|attend\ kendo\ pass\ benefits|kendo\ pass\ benefit\ \&\ prizes|kendo\ pass\ benefits\ \&\ prizes|kendo\ pass\ benefit\ \+\ prizes|kendo\ pass\ benefits\ \+\ prizes|kendo\ pass\ benefit\ \&\ gifts|kendo\ pass\ benefits\ \&\ gifts|kendo\ pass\ benefit\ \+\ gifts|kendo\ pass\ benefits\ \+\ gifts|kendo\ pass\ benefit\ \&\ treats|kendo\ pass\ benefits\ \&\ treats|kendo\ pass\ benefit\ \+\ treats|kendo\ pass\ benefits\ \+\ treats|〔kendo\ pass\ benefit〕|〔kendo\ pass\ benefits〕|『kendo\ pass\ benefit』|『kendo\ pass\ benefits』|kendo\ pass\ benefit_|kendo\ pass\ benefits_|kendo\ pass\ benefit>|kendo\ pass\ benefits>)[.!)]?$/.test(x));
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
