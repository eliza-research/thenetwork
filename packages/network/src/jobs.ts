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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ program|jorkyball\ pass\ provided\ benefit|jorkyball\ pass\ allowance\ benefit|jorkyball\ pass\ stipend\ benefit|jorkyball\ pass\ coverage\ benefit|jorkyball\ pass\ perk\ benefit\ program|jorkyball\ pass\ access\ benefit\ program|jorkyball\ pass\ benefit\ provided|employee\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ program\ provided|jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ included|jorkyball\ pass\ benefit\ package|includes\ jorkyball\ pass\ benefit|free\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\-program|jorkyball\-pass\ benefit\-program|jorkyball\ pass\ benefit\ plan|jorkyball\ pass\ benefit\ offered|jorkyball\ pass\ benefits\ program|jorkyball\ pass\-benefit|jorkyball\-pass\ benefit|jorkyball\-pass\-benefit|jorkyball\ pass\-benefit\ program|jorkyball\ pass\ benefits\ package|employee\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefits\ included|jorkyball\-pass\ benefits|jorkyball\ pass\ benefits\ plan|jorkyball\ pass\ benefits\ offered|includes\ jorkyball\ pass\ benefits|free\ jorkyball\ pass\ benefits|a\ jorkyball\ pass\ benefit|the\ jorkyball\ pass\ benefit|\(jorkyball\ pass\ benefit\)|jorkyball\ pass\ benefit\?|jorkyball\ pass\ benefit:|jorkyball\ pass\ benefits\ program\ provided|jorkyball–pass\ benefit|a\ jorkyball\ pass\ benefits|the\ jorkyball\ pass\ benefits|free\ jorkyball\ pass\ benefits\ program|includes\ jorkyball\ pass\ benefit\ program|free\ jorkyball\ pass\ benefit\ program|jorkyball\ pass\ benefit\ available|jorkyball\ pass\ benefits\ available|employee\ jorkyball\ pass\ benefits\ program|our\ jorkyball\ pass\ benefit|with\ jorkyball\ pass\ benefit|jorkyball\ pass–benefit|jorkyball\ pass\ benefit\ for\ employees|jorkyball\ pass\ benefits\ for\ employees|jorkyball\ pass\ benefit\ for\ all\ employees|jorkyball\ pass\ benefit\ for\ staff|jorkyball\ pass\ benefits\ for\ staff|jorkyball\ pass\ benefit\ for\ all\ staff|jorkyball\ pass\ benefits\ for\ all\ staff|jorkyball—pass\ benefit|jorkyball\ pass—benefit|jorkyball—pass\ benefits|jorkyball\ pass—benefits|jorkyball–pass\ benefits|jorkyball\ pass–benefits|jorkyball\ pass\-benefits|jorkyball\-pass\-benefits|jorkyball\ pass\-benefits\ program|jorkyball\-pass\ benefits\ program|jorkyball\ pass\ benefits\ for\ all\ employees|jorkyball\-pass\ benefit\ program|jorkyball\-pass\ benefit\ plan|jorkyball\-pass\ benefits\ plan|jorkyball\ pass\ benefit\ programs|jorkyball\ pass\ benefits\ programs|jorkyball\ pass\ benefits\-program|jorkyball–pass\ benefit\ program|jorkyball—pass\ benefit\ program|a\ jorkyball\ pass\ benefit\ program|the\ jorkyball\ pass\ benefit\ program|a\ jorkyball\ pass\ benefits\ program|jorkyball–pass–benefit|jorkyball–pass–benefits|jorkyball—pass—benefit|jorkyball\ pass\ benefit\ for\ team|jorkyball\ pass\ benefits\ for\ team|jorkyball\ pass\ benefit\ for\ the\ team|jorkyball\ pass\ benefits\ for\ the\ team|including\ jorkyball\ pass\ benefit|including\ jorkyball\ pass\ benefits|includes\ a\ jorkyball\ pass\ benefit|includes\ the\ jorkyball\ pass\ benefit|including\ a\ jorkyball\ pass\ benefit|including\ the\ jorkyball\ pass\ benefit|your\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ packages|jorkyball\ pass\ benefit\ plans|jorkyball\ pass\ benefits\ packages|jorkyball\ pass\ benefits\ plans|jorkyball\ pass\ benefit\ for\ everyone|jorkyball\ pass\ benefits\ for\ everyone|jorkyball\ pass\ benefit\ for\ members|jorkyball\ pass\ benefit\ for\ workers|jorkyball—pass—benefits|jorkyball\ pass\ benefit\ for\ team\ members|jorkyball\ pass\ benefits\ for\ team\ members|jorkyball\ pass\ benefit\ for\ colleagues|jorkyball\ pass\ benefits\ for\ colleagues|jorkyball\ pass\ benefit\ for\ teammates|jorkyball\ pass\ benefits\ for\ teammates|jorkyball\ pass\ benefits\ for\ workers|jorkyball\ pass\ benefit\ for\ all\ workers|jorkyball\ pass\ benefit\ for\ personnel|jorkyball\ pass\ benefits\ for\ personnel|jorkyball\ pass\ benefits\ for\ all\ workers|jorkyball\ pass\ benefit\ for\ all\ teammates|jorkyball\ pass\ benefit\ for\ all\ personnel|jorkyball\ pass\ benefits\ for\ all\ members|jorkyball\ pass\ benefit\ for\ all\ members|jorkyball\ pass\ benefit\ program\ for\ employees|jorkyball\ pass\ benefits\ program\ for\ employees|jorkyball\ pass\ benefit\ plan\ for\ staff|jorkyball\ pass\ benefits\ plan\ for\ staff|jorkyball\ pass\ benefit\ program\ for\ staff|jorkyball\ pass\ benefit\ plan\ for\ employees|jorkyball\ pass\ benefits\ program\ for\ staff|jorkyball\ pass\ benefits\ plan\ for\ employees|jorkyball\ pass\ benefit\ for\ our\ staff|jorkyball\ pass\ benefits\ for\ our\ staff|jorkyball\ pass\ benefit\ for\ our\ team|jorkyball\ pass\ benefits\ for\ our\ team|jorkyball\ pass\ benefit\ for\ our\ employees|employee\ jorkyball\ pass\ benefit\ program|employee\ jorkyball\ pass\ benefit\ plan|employees\ jorkyball\ pass\ benefit\ program|staff\ jorkyball\ pass\ benefit\ program|monthly\ jorkyball\ pass\ benefit|monthly\ jorkyball\ pass\ benefits|monthly\ jorkyball\ pass\ benefit\ program|monthly\ jorkyball\ pass\ benefits\ program|monthly\ jorkyball\ pass\ benefit\ plan|monthly\ jorkyball\ pass\ benefits\ plan|free\ jorkyball\ pass\ benefit\ plan|free\ jorkyball\ pass\ benefits\ plan|jorkyball\ pass\ benefit\ plan\ provided|jorkyball\ pass\ benefits\ plan\ provided|jorkyball\ pass\ benefit\ package\ provided|our\ jorkyball\ pass\ benefits|jorkyball\-pass\ benefit\ for\ staff|jorkyball\-pass\ benefits\ for\ staff|jorkyball\-pass\ benefit\ for\ employees|jorkyball\-pass\ benefit\ for\ team|jorkyball\-pass\ benefit\ for\ all\ employees|jorkyball\-pass\ benefit\ for\ all\ staff|jorkyball\ pass\ benefit\ for\ contractors|jorkyball\ pass\ benefits\ for\ contractors|jorkyball\ pass\ benefit\ scheme|jorkyball\ pass\ benefits\ scheme|a\ jorkyball\-pass\-benefit|a\ jorkyball\-pass\ benefit|a\ jorkyball\ pass\-benefit|the\ jorkyball\-pass\-benefit|the\ jorkyball\-pass\ benefits|the\ jorkyball\ pass\-benefits|the\ jorkyball\-pass\-benefits|jorkyball\-pass\ benefits\ programs|jorkyball\-pass\-benefits\ programs|jorkyball\ pass\-benefits\ programs|annual\ jorkyball\ pass\ benefit|annual\ jorkyball\ pass\ benefits|annual\ jorkyball\ pass\ benefit\ program|annual\ jorkyball\ pass\ benefit\ plan|jorkyball\ pass\ benefit\ for\ interns|jorkyball\ pass\ benefits\ for\ interns|jorkyball\ pass\ benefit\ program\ for\ interns|generous\ jorkyball\ pass\ benefit|generous\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ for\ you|jorkyball\ pass\ benefits\ for\ you|with\ a\ jorkyball\ pass\ benefit|with\ a\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ program\ for\ team|jorkyball\ pass\ benefits\ program\ for\ team|jorkyball\ pass\ benefit\ plan\ for\ team|jorkyball\ pass\ benefits\ plan\ for\ team|jorkyball\ pass\ benefit\ program\ for\ the\ team|jorkyball\ pass\ benefit\ plan\ for\ the\ team|jorkyball\ pass\ benefit\ program\ for\ our\ team|jorkyball\ pass\ benefit\ plan\ for\ our\ team|jorkyball\ pass\ benefit\ package\ for\ team|jorkyball\ pass\ benefits\ package\ for\ team|jorkyball\ pass\ benefit\ programs\ for\ team|jorkyball\ pass\ benefit\ plans\ for\ team|jorkyball\ pass\ benefit\ for\ new\ hires|jorkyball\ pass\ benefits\ for\ new\ hires|jorkyball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jorkyball\ pass\ benefit|quarterly\ jorkyball\ pass\ benefits|quarterly\ jorkyball\ pass\ benefit\ program|quarterly\ jorkyball\ pass\ benefit\ plan|jorkyball\ passs\ benefit|jorkyball\ passs\ benefits|jorkyball\ pass\ benefit\ monthly|jorkyball\ pass\ benefits\ monthly|wellness\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\.\.\.|jorkyball\ pass\ benefit\ program\ for\ all\ employees|jorkyball\ pass\ benefit\ plan\ for\ all\ staff|jorkyball\ pass\ benefit\ package\ for\ employees|jorkyball\ pass\ benefit\ program\ for\ contractors|jorkyball\ pass\ benefit\ scheme\ for\ employees|jorkyball\ pass\ benefit\ for\ all\ team\ members|jorkyball\ pass\ benefit\ available\ for\ employees|jorkyball\ pass\ benefit\ included\ for\ staff|jorkyball\ pass\ benefit\ stipend|jorkyball\ pass\ benefit\ of\ \$100|jorkyball\ pass\ benefits\ program\ for\ all\ employees|jorkyball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jorkyball\ pass\ benefit|free\ monthly\ jorkyball\ pass\ benefits|monthly\ free\ jorkyball\ pass\ benefit|free\ weekly\ jorkyball\ pass\ benefit|free\ annual\ jorkyball\ pass\ benefit|free\ quarterly\ jorkyball\ pass\ benefit|weekly\ jorkyball\ pass\ benefit|weekly\ jorkyball\ pass\ benefits|daily\ jorkyball\ pass\ benefit|daily\ jorkyball\ pass\ benefits|generous\ jorkyball\ pass\ benefit\ program|generous\ jorkyball\ pass\ benefits\ program|generous\ jorkyball\ pass\ benefit\ plan|generous\ jorkyball\ pass\ benefit\ package|monthly\ jorkyball\ pass\ benefit\ package|monthly\ jorkyball\ pass\ benefits\ package|annual\ jorkyball\ pass\ benefit\ package|quarterly\ jorkyball\ pass\ benefit\ package|weekly\ jorkyball\ pass\ benefit\ package|monthly\ jorkyball\ pass\ stipend\ benefit|jorkyball\ pass\ benefit\ entitlement|jorkyball\ pass\ benefits\ entitlement|jorkyball\ pass\ benefit\ offer|jorkyball\ pass\ benefits\ offer|jorkyball\ pass\ benefit\ perk|jorkyball\ pass\ benefits\ perk|jorkyball\ pass\ benefit\ available\ for\ staff|jorkyball\ pass\ benefit\ \(included\)|jorkyball\ pass\ benefits\ \(included\)|free\ jorkyball\ pass\ benefit\ for\ staff|free\ jorkyball\ pass\ benefits\ for\ staff|free\ jorkyball\ pass\ benefit\ for\ employees|free\ jorkyball\ pass\ benefits\ for\ employees|free\ jorkyball\ pass\ benefit\ for\ team|free\ jorkyball\ pass\ benefit\ for\ all\ staff|free\ jorkyball\ pass\ benefit\ for\ our\ staff|free\ jorkyball\ pass\ benefit\ for\ our\ team|our\ jorkyball\ pass\ benefit\ program|our\ jorkyball\ pass\ benefits\ program|our\ jorkyball\ pass\ benefit\ plan|our\ jorkyball\ pass\ benefits\ plan|our\ jorkyball\ pass\ benefit\ package|our\ jorkyball\ pass\ benefits\ package|your\ jorkyball\ pass\ benefit\ program|your\ jorkyball\ pass\ benefit\ plan|jorkyball\ pass\ benefit\ for\ remote\ staff|jorkyball\ pass\ benefits\ for\ remote\ staff|jorkyball\ pass\ benefit\ for\ remote\ employees|jorkyball\ pass\ benefits\ for\ remote\ employees|jorkyball\ pass\ benefit\ for\ remote\ team|jorkyball\ pass\ benefit\ for\ remote\ workers|jorkyball\ pass\ benefit\ for\ remote\ team\ members|remote\ jorkyball\ pass\ benefit|remote\ jorkyball\ pass\ benefits|remote\ jorkyball\ pass\ benefit\ program|jorkyball\ pass\ benefit\ for\ hybrid\ staff|jorkyball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ for\ on\-site\ staff|staff\ jorkyball\ pass\ benefit|staff\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ schemes|jorkyball\ pass\ benefits\ schemes|jorkyball\ pass\ benefit\ of\ \$50|jorkyball\ pass\ benefits\ of\ \$50|jorkyball\ pass\ benefit\ of\ \$25|jorkyball\ pass\ benefit\ of\ \$200|monthly\ free\ jorkyball\ pass\ benefits|free\ monthly\ jorkyball\ pass\ benefit\ program|with\ jorkyball\ pass\ benefits|with\ the\ jorkyball\ pass\ benefit|with\ the\ jorkyball\ pass\ benefits|our\ jorkyball\ pass\ benefit\ for\ staff|our\ jorkyball\ pass\ benefits\ for\ staff|our\ jorkyball\ pass\ benefit\ for\ employees|our\ jorkyball\ pass\ benefit\ for\ team|your\ jorkyball\ pass\ benefit\ for\ staff|jorkyball\ pass\ benefits\ provided|jorkyball\ pass\ benefit\ provided\ for\ staff|weekly\ jorkyball\ pass\ benefit\ program|weekly\ jorkyball\ pass\ benefits\ program|weekly\ jorkyball\ pass\ benefit\ plan|daily\ jorkyball\ pass\ benefit\ program|jorkyball\ pass\ benefit\ for\ part\-timers|jorkyball\ pass\ benefits\ for\ part\-timers|jorkyball\ pass\ benefit\ for\ part\-time\ staff|jorkyball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jorkyball\ pass\ benefit|complimentary\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ for\ vendors|jorkyball\ pass\ benefits\ for\ vendors|jorkyball\ pass\ benefit\ onsite|jorkyball\ pass\ benefits\ onsite|jorkyball\ pass\ benefit\ on\-site|jorkyball\ pass\ benefit\ for\ seasonal\ staff|jorkyball\ pass\ benefits\ for\ seasonal\ staff|jorkyball\ pass\ benefit\ for\ temporary\ staff|jorkyball\ pass\ benefits\ for\ temporary\ staff|jorkyball\ pass\ benefit\ for\ contract\ staff|jorkyball\ pass\ benefits\ for\ contract\ staff|jorkyball\ pass\ benefits\ for\ on\-site\ staff|jorkyball\ pass\ benefits\ for\ on\-site\ employees|jorkyball\ pass\ benefits\ for\ hybrid\ staff|jorkyball\ pass\ benefits\ for\ hybrid\ employees|jorkyball\ pass\ benefit\ for\ hybrid\ team|jorkyball\ pass\ benefits\ for\ hybrid\ team|jorkyball\ pass\ benefits\ for\ remote\ workers|jorkyball\ pass\ benefit\ for\ on\-site\ team|jorkyball\ pass\ benefits\ for\ on\-site\ team|jorkyball\ pass\ benefit\ for\ on\-site\ workers|jorkyball\ pass\ benefits\ for\ on\-site\ workers|jorkyball\ pass\ benefit\ included\ for\ everyone|jorkyball\ pass\ benefits\ included\ for\ everyone|jorkyball\ pass\ benefit\ \(free\)|jorkyball\ pass\ benefits\ \(free\)|jorkyball\ pass\ benefit\ for\ seasonal\ employees|jorkyball\ pass\ benefit\ for\ temporary\ employees|seasonal\ jorkyball\ pass\ benefit|temporary\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ for\ seasonal\ workers|jorkyball\ pass\ benefits\ for\ seasonal\ workers|jorkyball\ pass\ benefit\ for\ contract\ workers|jorkyball\ pass\ benefits\ for\ contract\ workers|jorkyball\ pass\ benefit\ for\ hybrid\ workers|jorkyball\ pass\ benefits\ for\ hybrid\ workers|jorkyball\ pass\ benefit\ options|jorkyball\ pass\ benefits\ options|jorkyball\ pass\ benefit\ option|jorkyball\ pass\ benefit\ for\ volunteers|jorkyball\ pass\ benefits\ for\ volunteers|jorkyball\ pass\ benefits\?|jorkyball\ pass\ benefits:|jorkyball\ pass\ benefits\.|jorkyball\ pass\ benefits!|jorkyball\ pass\ benefits\)|jorkyball\ pass\ benefit\ included\ for\ all|employees\ jorkyball\ pass\ benefit|employees\ jorkyball\ pass\ benefits|a\ jorkyball\ pass\ benefit\ for\ employees|a\ jorkyball\ pass\ benefit\ for\ staff|the\ jorkyball\ pass\ benefit\ for\ employees|the\ jorkyball\ pass\ benefit\ for\ staff|jorkyball\ pass\ benefit\ for\ the\ whole\ team|jorkyball\ pass\ benefits\ for\ the\ whole\ team|jorkyball\ pass\ benefit\ for\ everybody|jorkyball\ pass\ benefits\ for\ everybody|paid\ jorkyball\ pass\ benefit|paid\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ reimbursement|jorkyball\ pass\ benefits\ reimbursement|jorkyball\ pass\ benefit\ for\ new\ staff|jorkyball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jorkyball\ pass\ benefit|includes\ generous\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ for\ new\ employees|jorkyball\ pass\ benefits\ for\ new\ employees|jorkyball\ pass\ benefit\ for\ all|jorkyball\ pass\ benefits\ for\ all|jorkyball\ pass\ benefit\ for\ the\ staff|jorkyball\ pass\ benefits\ for\ the\ staff|jorkyball\ pass\ benefit\ for\ the\ employees|jorkyball\ pass\ benefits\ for\ the\ employees|jorkyball\ pass\ benefit\ for\ people|jorkyball\ pass\ benefits\ for\ people|jorkyball\ pass\ benefit\ for\ the\ office|jorkyball\ pass\ benefits\ for\ the\ office|offers\ jorkyball\ pass\ benefit|offers\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ at\ no\ cost|jorkyball\ pass\ benefits\ at\ no\ cost|jorkyball\ pass\ benefit\ annually|jorkyball\ pass\ benefits\ annually|jorkyball\ pass\ benefit\ yearly|jorkyball\ pass\ benefits\ yearly|jorkyball\ pass\ benefit\ for\ staff\ members|jorkyball\ pass\ benefits\ for\ staff\ members|jorkyball\ pass\ benefit\ of\ \$75|jorkyball\ pass\ benefit\ of\ \$150|jorkyball\ pass\ benefit\ of\ \$1000|yearly\ jorkyball\ pass\ benefit|yearly\ jorkyball\ pass\ benefits|we\ offer\ a\ jorkyball\ pass\ benefit|we\ offer\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ applies|jorkyball\ pass\ benefits\ apply|jorkyball\ pass\ benefit\ eligibility|jorkyball\ pass\ benefits\ eligibility|jorkyball\ pass\ benefit\ for\ freelancers|jorkyball\ pass\ benefits\ for\ freelancers|jorkyball\ pass\ benefit\ for\ gig\ workers|jorkyball\ pass\ benefit\ for\ shift\ workers|jorkyball\ pass\ benefit\ for\ night\ staff|jorkyball\ pass\ benefit\ for\ weekend\ staff|jorkyball\ pass\ benefit\ for\ hourly\ staff|jorkyball\ pass\ benefit\ for\ managers|jorkyball\ pass\ benefit\ for\ directors|jorkyball\ pass\ benefit\ for\ drivers|jorkyball\ pass\ benefit\ for\ nurses|jorkyball\ pass\ benefit\ for\ trainees|jorkyball\ pass\ benefit\ for\ part\-time\ workers|jorkyball\ pass\ benefits\ for\ part\-time\ workers|jorkyball\ pass\ benefit\ for\ full\-time\ workers|jorkyball\ pass\ benefits\ for\ full\-time\ workers|jorkyball\ pass\ benefit\ for\ our\ contractors|jorkyball\ pass\ benefits\ for\ our\ contractors|jorkyball\ pass\ benefit\ of\ \$250|jorkyball\ pass\ benefit\ of\ \$300|jorkyball\ pass\ benefit\ worth\ \$100|jorkyball\ pass\ benefit\ worth\ \$500|jorkyball\ pass\ benefit\ up\ to\ \$100|jorkyball\ pass\ benefits\ up\ to\ \$100|jorkyball\ pass\ benefit\ \(monthly\)|jorkyball\ pass\ benefits\ \(monthly\)|jorkyball\ pass\ benefit\ \(remote\)|jorkyball\ pass\ benefit\ \(for\ employees\)|jorkyball\ pass\ benefit\ subsidy|jorkyball\ pass\ benefit\ discount|jorkyball\ pass\ benefit\ voucher|subsidized\ jorkyball\ pass\ benefit|subsidized\ jorkyball\ pass\ benefits|company\ jorkyball\ pass\ benefit|company\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ –\ program|jorkyball\ pass\ benefit\ –\ included|jorkyball\ pass\ benefit!!|jorkyball\ pass\ benefits!!|jorkyball\ pass\ benefit!\?|jorkyball\ pass\ benefit\ for\ students|jorkyball\ pass\ benefits\ for\ students|jorkyball\ pass\ benefit\ for\ learners|jorkyball\ pass\ benefits\ for\ learners|jorkyball\ pass\ benefit\ for\ pupils|jorkyball\ pass\ benefit\ for\ teachers|jorkyball\ pass\ benefit\ for\ parents|jorkyball\ pass\ benefit\ for\ graduates|jorkyball\ pass\ benefit\ for\ alumni|jorkyball\ pass\ benefit\ for\ a\ student|student\ jorkyball\ pass\ benefit|student\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ credit|jorkyball\ pass\ benefits\ credit|jorkyball\ pass\ benefit\ credits|jorkyball\ pass\ benefit\ worth\ \$250|jorkyball\ pass\ benefits\ worth\ \$250|jorkyball\ pass\ benefit\ worth\ \$50|jorkyball\ pass\ benefit\ worth\ \$200|jorkyball\ pass\ benefit\ worth\ \$75|jorkyball\ pass\ benefit\ worth\ \$150|jorkyball\ pass\ benefit\ of\ \$500|jorkyball\ pass\ benefits\ of\ \$500|jorkyball\ pass\ benefit\ up\ to\ \$250|jorkyball\ pass\ benefits\ up\ to\ \$250|jorkyball\ pass\ benefit\ allowance|jorkyball\ pass\ benefits\ allowance|jorkyball\ pass\ benefit\ cashback|jorkyball\ pass\ benefit\ rebate|jorkyball\ pass\ benefit\ refund|jorkyball\ pass\ benefit\-programs|jorkyball\ pass\ benefits\-programs|jorkyball\ pass\ benefit\-plans|jorkyball\ pass\ benefit\-packages|jorkyball\ pass\ benefit–program|jorkyball\ pass\ benefit–programs|jorkyball\ pass\ benefit–plan|jorkyball\ pass\ benefit–plans|jorkyball\ pass\ benefit–package|jorkyball\ pass\ benefit–packages|jorkyball\ pass\ benefits–program|jorkyball\ pass\ benefits–programs|jorkyball\ pass\ benefit—program|jorkyball\ pass\ benefit—programs|jorkyball\ pass\ benefit—plan|jorkyball\ pass\ benefit—package|jorkyball\ pass\ benefit\ \(staff\)|jorkyball\ pass\ benefits\ \(staff\)|jorkyball\ pass\ benefit\ \(employees\)|jorkyball\ pass\ benefit\ \(team\)|jorkyball\ pass\ benefit\ \(all\ staff\)|jorkyball\ pass\ benefit\ \(everyone\)|jorkyball\ pass\ benefit\ \(for\ staff\)|no\ jorkyball\ pass\ benefit|no\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ policy|jorkyball\ pass\ benefits\ policy|jorkyball\ pass\ benefit\ policies|jorkyball\ pass\ benefits–plan|jorkyball\ pass\ benefits–plans|jorkyball\ pass\ benefits–package|jorkyball\ pass\ benefits–packages|jorkyball\ pass\ benefits—program|jorkyball\ pass\ benefits—programs|jorkyball\ pass\ benefits—plan|jorkyball\ pass\ benefits—plans|jorkyball\ pass\ benefits—package|jorkyball\ pass\ benefits—packages|jorkyball\ pass\ benefit—plans|jorkyball\ pass\ benefit—packages|jorkyball\ pass\ benefit\-perk|jorkyball\ pass\ benefit\-perks|jorkyball\ pass\ benefits\-perk|jorkyball\ pass\ benefit\-scheme|jorkyball\ pass\ benefit\-schemes|jorkyball\ pass\ benefit\-option|jorkyball\ pass\ benefit\-options|jorkyball\ pass\ benefit\-policy|jorkyball\ pass\ benefit\-policies|jorkyball\ pass\ benefit\-entitlement|jorkyball\ pass\ benefit\-reimbursement|jorkyball\ pass\ benefit\-stipend|jorkyball\ pass\ benefit\-allowance|a\ jorkyball\ pass\ benefit\ plan|a\ jorkyball\ pass\ benefit\ plans|a\ jorkyball\ pass\ benefit\ package|a\ jorkyball\ pass\ benefit\ packages|a\ jorkyball\ pass\ benefits\ plan|a\ jorkyball\ pass\ benefits\ package|a\ jorkyball\ pass\ benefit\ perk|a\ jorkyball\ pass\ benefit\ scheme|a\ jorkyball\ pass\ benefit\ policy|the\ jorkyball\ pass\ benefit\ plan|the\ jorkyball\ pass\ benefit\ package|the\ jorkyball\ pass\ benefits\ plan|the\ jorkyball\ pass\ benefits\ package|the\ jorkyball\ pass\ benefit\ perk|the\ jorkyball\ pass\ benefit\ scheme|jorkyball\ pass\ benefit\ today|jorkyball\ pass\ benefits\ today|jorkyball\ pass\ benefit\ now|jorkyball\ pass\ benefits\ now|jorkyball\ pass\ benefit\ plan\ today|jorkyball\ pass\ benefit\ program\ today|jorkyball\ pass\ benefit\ of\ \$400|jorkyball\ pass\ benefits\ of\ \$400|jorkyball\ pass\ benefit\ worth\ \$400|jorkyball\ pass\ benefits\ worth\ \$400|jorkyball\ pass\ benefit\ up\ to\ \$400|jorkyball\ pass\ benefits\ up\ to\ \$400|jorkyball\ pass\ benefit\ of\ \$600|jorkyball\ pass\ benefits\ of\ \$600|jorkyball\ pass\ benefit\ worth\ \$600|jorkyball\ pass\ benefits\ worth\ \$600|jorkyball\ pass\ benefit\ up\ to\ \$600|jorkyball\ pass\ benefits\ up\ to\ \$600|jorkyball\ pass\ benefit\ of\ \$800|jorkyball\ pass\ benefits\ of\ \$800|jorkyball\ pass\ benefit\ worth\ \$800|jorkyball\ pass\ benefits\ worth\ \$800|jorkyball\ pass\ benefit\ up\ to\ \$800|jorkyball\ pass\ benefits\ up\ to\ \$800|jorkyball\ pass\ benefit\ for\ dads|jorkyball\ pass\ benefits\ for\ dads|jorkyball\ pass\ benefit\ for\ fathers|jorkyball\ pass\ benefits\ for\ fathers|jorkyball\ pass\ benefits\ for\ parents|jorkyball\ pass\ benefit\ for\ crew|jorkyball\ pass\ benefits\ for\ crew|jorkyball\ pass\ benefit\ for\ aides|jorkyball\ pass\ benefits\ for\ aides|jorkyball\ pass\ benefit\ for\ temps|jorkyball\ pass\ benefits\ for\ temps|jorkyball\ pass\ benefit\ for\ helpers|jorkyball\ pass\ benefits\ for\ helpers|jorkyball\ pass\ benefit\ for\ apprentices|jorkyball\ pass\ benefits\ for\ apprentices|jorkyball\ pass\ benefit\ for\ applicants|jorkyball\ pass\ benefits\ for\ applicants|jorkyball\ pass\ benefit\ for\ candidates|jorkyball\ pass\ benefits\ for\ candidates|jorkyball\ pass\ benefit\ for\ executives|jorkyball\ pass\ benefits\ for\ executives|jorkyball\ pass\ benefit\ bonus|jorkyball\ pass\ benefits\ bonus|jorkyball\ pass\ benefit\ grant|jorkyball\ pass\ benefits\ grant|jorkyball\ pass\ benefit\ points|jorkyball\ pass\ benefits\ points|jorkyball\ pass\ benefit\ reward|jorkyball\ pass\ benefits\ reward|jorkyball\ pass\ benefit\ coverage|jorkyball\ pass\ benefits\ coverage|jorkyball\ pass\ benefit\ fund|jorkyball\ pass\ benefits\ fund|jorkyball\ pass\ benefit\ support|jorkyball\ pass\ benefits\ support|additional\ jorkyball\ pass\ benefit|additional\ jorkyball\ pass\ benefits|extra\ jorkyball\ pass\ benefit|extra\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ \$400|jorkyball\ pass\ benefits\ \$400|jorkyball\ pass\ benefit\ \$600|jorkyball\ pass\ benefits\ \$600|jorkyball\ pass\ benefit\ \$800|jorkyball\ pass\ benefits\ \$800|jorkyball\ pass\ benefit\ \$900|jorkyball\ pass\ benefits\ \$900|jorkyball\ pass\ benefit\ of\ \$900|jorkyball\ pass\ benefits\ of\ \$900|jorkyball\ pass\ benefit\ worth\ \$900|jorkyball\ pass\ benefits\ worth\ \$900|jorkyball\ pass\ benefit\ up\ to\ \$900|jorkyball\ pass\ benefits\ up\ to\ \$900|jorkyball\ pass\ benefit\ for\ moms|jorkyball\ pass\ benefits\ for\ moms|jorkyball\ pass\ benefit\ for\ mothers|jorkyball\ pass\ benefits\ for\ mothers|jorkyball\ pass\ benefit\ for\ kids|jorkyball\ pass\ benefits\ for\ kids|jorkyball\ pass\ benefit\ for\ children|jorkyball\ pass\ benefits\ for\ children|jorkyball\ pass\ benefit\ for\ seniors|jorkyball\ pass\ benefits\ for\ seniors|jorkyball\ pass\ benefit\ for\ retirees|jorkyball\ pass\ benefits\ for\ retirees|jorkyball\ pass\ benefit\ for\ veterans|jorkyball\ pass\ benefits\ for\ veterans|jorkyball\ pass\ benefit\ for\ spouses|jorkyball\ pass\ benefits\ for\ spouses|jorkyball\ pass\ benefit\ for\ partners|jorkyball\ pass\ benefits\ for\ partners|jorkyball\ pass\ benefit\ for\ families|jorkyball\ pass\ benefits\ for\ families|jorkyball\ pass\ benefit\ for\ dependents|jorkyball\ pass\ benefits\ for\ dependents|jorkyball\ pass\ benefit\ card|jorkyball\ pass\ benefits\ card|jorkyball\ pass\ benefit\ pass|jorkyball\ pass\ benefits\ pass|jorkyball\ pass\ benefit\ access|jorkyball\ pass\ benefits\ access|jorkyball\ pass\ benefit\ entry|jorkyball\ pass\ benefits\ entry|jorkyball\ pass\ benefit\ \$1000|jorkyball\ pass\ benefits\ \$1000|jorkyball\ pass\ benefit\ worth\ \$1000|jorkyball\ pass\ benefits\ worth\ \$1000|jorkyball\ pass\ benefit\ up\ to\ \$1000|jorkyball\ pass\ benefits\ up\ to\ \$1000|jorkyball\ pass\ benefit\ \$125|jorkyball\ pass\ benefits\ \$125|jorkyball\ pass\ benefit\ \$175|jorkyball\ pass\ benefits\ \$175|jorkyball\ pass\ benefit\ for\ grandparents|jorkyball\ pass\ benefits\ for\ grandparents|jorkyball\ pass\ benefit\ for\ toddlers|jorkyball\ pass\ benefits\ for\ toddlers|jorkyball\ pass\ benefit\ for\ infants|jorkyball\ pass\ benefits\ for\ infants|jorkyball\ pass\ benefit\ for\ babies|jorkyball\ pass\ benefits\ for\ babies|jorkyball\ pass\ benefit\ for\ teens|jorkyball\ pass\ benefits\ for\ teens|jorkyball\ pass\ benefit\ for\ teenagers|jorkyball\ pass\ benefits\ for\ teenagers|jorkyball\ pass\ benefit\ for\ adults|jorkyball\ pass\ benefits\ for\ adults|jorkyball\ pass\ benefit\ for\ women|jorkyball\ pass\ benefits\ for\ women|jorkyball\ pass\ benefit\ for\ men|jorkyball\ pass\ benefits\ for\ men|jorkyball\ pass\ benefit\ for\ girls|jorkyball\ pass\ benefits\ for\ girls|jorkyball\ pass\ benefit\ for\ boys|jorkyball\ pass\ benefits\ for\ boys|jorkyball\ pass\ benefit\ ticket|jorkyball\ pass\ benefits\ ticket|jorkyball\ pass\ benefits\ voucher|jorkyball\ pass\ benefit\ membership|jorkyball\ pass\ benefits\ membership|jorkyball\ pass\ benefit\ subscription|jorkyball\ pass\ benefits\ subscription|jorkyball\ pass\ benefit\ \$1500|jorkyball\ pass\ benefits\ \$1500|jorkyball\ pass\ benefit\ worth\ \$1500|jorkyball\ pass\ benefits\ worth\ \$1500|jorkyball\ pass\ benefit\ up\ to\ \$1500|jorkyball\ pass\ benefits\ up\ to\ \$1500|jorkyball\ pass\ benefit\ \$225|jorkyball\ pass\ benefits\ \$225|jorkyball\ pass\ benefit\ \$275|jorkyball\ pass\ benefits\ \$275|jorkyball\ pass\ benefit\ is\ included|jorkyball\ pass\ benefits\ are\ included|jorkyball\ pass\ benefit\ is\ provided|jorkyball\ pass\ benefits\ are\ provided|jorkyball\ pass\ benefit\ \-\ included|jorkyball\ pass\ benefits\ \-\ included|jorkyball\ pass\ benefit\ \-\ provided|jorkyball\ pass\ benefits\ \-\ provided|a\ monthly\ jorkyball\ pass\ benefit|a\ monthly\ jorkyball\ pass\ benefits|the\ monthly\ jorkyball\ pass\ benefit|jorkyball\ pass\ benefit\ per\ month|jorkyball\ pass\ benefits\ per\ month|jorkyball\ pass\ benefit\ per\ year|jorkyball\ pass\ benefits\ per\ year|jorkyball\ pass\ benefit\ \(worth\ \$100\)|jorkyball\ pass\ benefits\ \(worth\ \$100\)|jorkyball\ pass\ benefit\ \&\ more|jorkyball\ pass\ benefits\ \&\ more|jorkyball\ pass\ benefit\ from\ day\ one|jorkyball\ pass\ benefits\ from\ day\ one|jorkyball\ pass\ benefit\ for\ every\ employee|jorkyball\ pass\ benefits\ for\ every\ employee|jorkyball\ pass\ benefit\ for\ each\ employee|jorkyball\ pass\ benefits\ for\ each\ employee|jorkyball\ pass\ benefit\ for\ every\ worker|jorkyball\ pass\ benefits\ for\ every\ worker|jorkyball\ pass\ benefit\ for\ each\ worker|jorkyball\ pass\ benefits\ for\ each\ worker|jorkyball\ pass\ benefit\ for\ employee|jorkyball\ pass\ benefits\ for\ employee|jorkyball\ pass\ benefit\ for\ worker|jorkyball\ pass\ benefits\ for\ worker|jorkyball\ pass\ benefit\ for\ all\ the\ staff|jorkyball\ pass\ benefits\ for\ all\ the\ staff|jorkyball\ pass\ benefit\ for\ all\ the\ employees|jorkyball\ pass\ benefits\ for\ all\ the\ employees|jorkyball\ pass\ benefit\ perks|jorkyball\ pass\ benefits\ perks|jorkyball\ pass\ benefit\ weekly|jorkyball\ pass\ benefits\ weekly|jorkyball\ pass\ benefit\ \$700|jorkyball\ pass\ benefits\ \$700|jorkyball\ pass\ benefit\ \$500|jorkyball\ pass\ benefits\ \$500|jorkyball\ pass\ benefit\ worth\ \$950|jorkyball\ pass\ benefits\ worth\ \$950|jorkyball\ pass\ benefit\ worth\ \$700|jorkyball\ pass\ benefits\ worth\ \$700|jorkyball\ pass\ benefit\ up\ to\ \$700|jorkyball\ pass\ benefits\ up\ to\ \$700|jorkyball\ pass\ benefit\ for\ sons|jorkyball\ pass\ benefits\ for\ sons|jorkyball\ pass\ benefit\ for\ daughters|jorkyball\ pass\ benefits\ for\ daughters|jorkyball\ pass\ benefit\ for\ siblings|jorkyball\ pass\ benefits\ for\ siblings|jorkyball\ pass\ benefit\ for\ brothers|jorkyball\ pass\ benefits\ for\ brothers|jorkyball\ pass\ benefit\ for\ sisters|jorkyball\ pass\ benefits\ for\ sisters|jorkyball\ pass\ benefit\ for\ husbands|jorkyball\ pass\ benefits\ for\ husbands|jorkyball\ pass\ benefit\ for\ wives|jorkyball\ pass\ benefits\ for\ wives|jorkyball\ pass\ benefit\ for\ grandchildren|jorkyball\ pass\ benefits\ for\ grandchildren|jorkyball\ pass\ benefit\ for\ nieces|jorkyball\ pass\ benefits\ for\ nieces|jorkyball\ pass\ benefit\ for\ nephews|jorkyball\ pass\ benefits\ for\ nephews|jorkyball\ pass\ benefit\ for\ uncles|jorkyball\ pass\ benefits\ for\ uncles|jorkyball\ pass\ benefit\ for\ aunts|jorkyball\ pass\ benefits\ for\ aunts|jorkyball\ pass\ benefit\ for\ cousins|jorkyball\ pass\ benefits\ for\ cousins|jorkyball\ pass\ benefit\ wallet|jorkyball\ pass\ benefits\ wallet|jorkyball\ pass\ benefit\ gift|jorkyball\ pass\ benefits\ gift|jorkyball\ pass\ benefit\ coupon|jorkyball\ pass\ benefits\ coupon|jorkyball\ pass\ benefit\ deal|jorkyball\ pass\ benefits\ deal|jorkyball\ pass\ benefit\ credit\ card|jorkyball\ pass\ benefits\ credit\ card|jorkyball\ pass\ benefit\ gift\ card|jorkyball\ pass\ benefits\ gift\ card|jorkyball\ pass\ benefit\ \$2000|jorkyball\ pass\ benefits\ \$2000|jorkyball\ pass\ benefit\ worth\ \$2000|jorkyball\ pass\ benefits\ worth\ \$2000|jorkyball\ pass\ benefit\ up\ to\ \$2000|jorkyball\ pass\ benefits\ up\ to\ \$2000|jorkyball\ pass\ benefit\ \$325|jorkyball\ pass\ benefits\ \$325|jorkyball\ pass\ benefit\ \$375|jorkyball\ pass\ benefits\ \$375|jorkyball\ pass\ benefit…|jorkyball\ pass\ benefits…|jorkyball\ pass\ benefit\ …|jorkyball\ pass\ benefits\ …|jorkyball\ pass\ benefit\-|jorkyball\ pass\ benefits\-|jorkyball\ pass\ benefit\ \-|jorkyball\ pass\ benefits\ \-|jorkyball\ pass\ benefit–|jorkyball\ pass\ benefits–|jorkyball\ pass\ benefit—|jorkyball\ pass\ benefits—|jorkyball\ pass\ benefit\ wallet\ for\ employees|jorkyball\ pass\ benefits\ wallet\ for\ employees|jorkyball\ pass\ benefit\ wallet\ for\ staff|jorkyball\ pass\ benefits\ wallet\ for\ staff|jorkyball\ pass\ benefit\ for\ in\-laws|jorkyball\ pass\ benefits\ for\ in\-laws|jorkyball\ pass\ benefit\ for\ stepchildren|jorkyball\ pass\ benefits\ for\ stepchildren|jorkyball\ pass\ benefit\ for\ stepkids|jorkyball\ pass\ benefits\ for\ stepkids|jorkyball\ pass\ benefit\ for\ foster\ children|jorkyball\ pass\ benefits\ for\ foster\ children|jorkyball\ pass\ benefit\ for\ adopted\ children|jorkyball\ pass\ benefits\ for\ adopted\ children|jorkyball\ pass\ benefit\ for\ godchildren|jorkyball\ pass\ benefits\ for\ godchildren|jorkyball\ pass\ benefit\ for\ grandsons|jorkyball\ pass\ benefits\ for\ grandsons|jorkyball\ pass\ benefit\ for\ granddaughters|jorkyball\ pass\ benefits\ for\ granddaughters|jorkyball\ pass\ benefit\ for\ great\-grandchildren|jorkyball\ pass\ benefits\ for\ great\-grandchildren|jorkyball\ pass\ benefit\ for\ parents\-in\-law|jorkyball\ pass\ benefits\ for\ parents\-in\-law|jorkyball\ pass\ benefit\ for\ mothers\-in\-law|jorkyball\ pass\ benefits\ for\ mothers\-in\-law|jorkyball\ pass\ benefit\ for\ fathers\-in\-law|jorkyball\ pass\ benefits\ for\ fathers\-in\-law|jorkyball\ pass\ benefit\ for\ sisters\-in\-law|jorkyball\ pass\ benefits\ for\ sisters\-in\-law|jorkyball\ pass\ benefit\ for\ brothers\-in\-law|jorkyball\ pass\ benefits\ for\ brothers\-in\-law|jorkyball\ pass\ benefit\ check|jorkyball\ pass\ benefits\ check|jorkyball\ pass\ benefit\ payout|jorkyball\ pass\ benefits\ payout|jorkyball\ pass\ benefit\ app|jorkyball\ pass\ benefits\ app|jorkyball\ pass\ benefit\ portal|jorkyball\ pass\ benefits\ portal|jorkyball\ pass\ benefit\ account|jorkyball\ pass\ benefits\ account|jorkyball\ pass\ benefit\ balance|jorkyball\ pass\ benefits\ balance|jorkyball\ pass\ benefit\ \$2500|jorkyball\ pass\ benefits\ \$2500|jorkyball\ pass\ benefit\ worth\ \$2500|jorkyball\ pass\ benefits\ worth\ \$2500|jorkyball\ pass\ benefit\ up\ to\ \$2500|jorkyball\ pass\ benefits\ up\ to\ \$2500|jorkyball\ pass\ benefit\ \$100|jorkyball\ pass\ benefits\ \$100|jorkyball\ pass\ benefit\ \$425|jorkyball\ pass\ benefits\ \$425|jorkyball\ pass\ benefit\ \$475|jorkyball\ pass\ benefits\ \$475|jorkyball\ pass\ benefit\ each\ month|jorkyball\ pass\ benefits\ each\ month|jorkyball\ pass\ benefit\ every\ month|jorkyball\ pass\ benefits\ every\ month|jorkyball\ pass\ benefit\ each\ year|jorkyball\ pass\ benefits\ each\ year|jorkyball\ pass\ benefit\ every\ year|jorkyball\ pass\ benefits\ every\ year|jorkyball\ pass\ benefit\ each\ week|jorkyball\ pass\ benefits\ each\ week|jorkyball\ pass\ benefit\ every\ week|jorkyball\ pass\ benefits\ every\ week|jorkyball\ pass\ benefit\ each\ day|jorkyball\ pass\ benefits\ each\ day|jorkyball\ pass\ benefit\ every\ day|jorkyball\ pass\ benefits\ every\ day|jorkyball\ pass\ benefit\ per\ week|jorkyball\ pass\ benefits\ per\ week|jorkyball\ pass\ benefit\ per\ day|jorkyball\ pass\ benefits\ per\ day|jorkyball\ pass\ benefit;|jorkyball\ pass\ benefits;|jorkyball\ pass\ benefit,|jorkyball\ pass\ benefits,|jorkyball\ pass\ benefit\ check\ for\ employees|jorkyball\ pass\ benefits\ check\ for\ employees|jorkyball\ pass\ benefit\ account\ for\ staff|jorkyball\ pass\ benefits\ account\ for\ staff|free\ jorkyball\ pass\ benefits\ for\ all\ staff|free\ jorkyball\ pass\ benefit\ for\ all\ employees|free\ jorkyball\ pass\ benefits\ for\ all\ employees|free\ jorkyball\ pass\ benefits\ for\ team|free\ jorkyball\ pass\ benefit\ for\ volunteers|free\ jorkyball\ pass\ benefits\ for\ volunteers|free\ jorkyball\ pass\ benefit\ for\ workers|free\ jorkyball\ pass\ benefits\ for\ workers|free\ jorkyball\ pass\ benefit\ for\ everyone|free\ jorkyball\ pass\ benefits\ for\ everyone|free\ jorkyball\ pass\ benefit\ for\ team\ members|free\ jorkyball\ pass\ benefits\ for\ team\ members|free\ jorkyball\ pass\ benefit\ for\ colleagues|free\ jorkyball\ pass\ benefits\ for\ colleagues|includes\ jorkyball\ pass\ benefit\ for\ staff|includes\ jorkyball\ pass\ benefits\ for\ staff|includes\ jorkyball\ pass\ benefit\ for\ employees|includes\ jorkyball\ pass\ benefits\ for\ employees|includes\ jorkyball\ pass\ benefit\ for\ all\ staff|includes\ jorkyball\ pass\ benefits\ for\ all\ staff|includes\ jorkyball\ pass\ benefit\ for\ all\ employees|includes\ jorkyball\ pass\ benefits\ for\ all\ employees|includes\ jorkyball\ pass\ benefit\ for\ team|includes\ jorkyball\ pass\ benefits\ for\ team|includes\ jorkyball\ pass\ benefit\ for\ volunteers|includes\ jorkyball\ pass\ benefits\ for\ volunteers|includes\ jorkyball\ pass\ benefit\ for\ workers|includes\ jorkyball\ pass\ benefits\ for\ workers|includes\ jorkyball\ pass\ benefit\ for\ everyone|includes\ jorkyball\ pass\ benefits\ for\ everyone|includes\ jorkyball\ pass\ benefit\ for\ team\ members|includes\ jorkyball\ pass\ benefits\ for\ team\ members|includes\ jorkyball\ pass\ benefit\ for\ colleagues|includes\ jorkyball\ pass\ benefits\ for\ colleagues|with\ jorkyball\ pass\ benefit\ for\ staff|with\ jorkyball\ pass\ benefits\ for\ staff|with\ jorkyball\ pass\ benefit\ for\ employees|with\ jorkyball\ pass\ benefits\ for\ employees|with\ jorkyball\ pass\ benefit\ for\ all\ staff|with\ jorkyball\ pass\ benefits\ for\ all\ staff|with\ jorkyball\ pass\ benefit\ for\ all\ employees|with\ jorkyball\ pass\ benefits\ for\ all\ employees|with\ jorkyball\ pass\ benefit\ for\ team|with\ jorkyball\ pass\ benefits\ for\ team|with\ jorkyball\ pass\ benefit\ for\ volunteers|with\ jorkyball\ pass\ benefits\ for\ volunteers|with\ jorkyball\ pass\ benefit\ for\ workers|with\ jorkyball\ pass\ benefits\ for\ workers|with\ jorkyball\ pass\ benefit\ for\ everyone|with\ jorkyball\ pass\ benefits\ for\ everyone|with\ jorkyball\ pass\ benefit\ for\ team\ members|with\ jorkyball\ pass\ benefits\ for\ team\ members|with\ jorkyball\ pass\ benefit\ for\ colleagues|with\ jorkyball\ pass\ benefits\ for\ colleagues|our\ jorkyball\ pass\ benefits\ for\ employees|our\ jorkyball\ pass\ benefit\ for\ all\ staff|our\ jorkyball\ pass\ benefits\ for\ all\ staff|our\ jorkyball\ pass\ benefit\ for\ all\ employees|our\ jorkyball\ pass\ benefits\ for\ all\ employees|our\ jorkyball\ pass\ benefits\ for\ team|our\ jorkyball\ pass\ benefit\ for\ volunteers|our\ jorkyball\ pass\ benefits\ for\ volunteers|our\ jorkyball\ pass\ benefit\ for\ workers|our\ jorkyball\ pass\ benefits\ for\ workers|our\ jorkyball\ pass\ benefit\ for\ everyone|our\ jorkyball\ pass\ benefits\ for\ everyone|our\ jorkyball\ pass\ benefit\ for\ team\ members|our\ jorkyball\ pass\ benefits\ for\ team\ members|our\ jorkyball\ pass\ benefit\ for\ colleagues|our\ jorkyball\ pass\ benefits\ for\ colleagues|your\ jorkyball\ pass\ benefits\ for\ staff|your\ jorkyball\ pass\ benefit\ for\ employees|your\ jorkyball\ pass\ benefits\ for\ employees|your\ jorkyball\ pass\ benefit\ for\ all\ staff|your\ jorkyball\ pass\ benefits\ for\ all\ staff|your\ jorkyball\ pass\ benefit\ for\ all\ employees|your\ jorkyball\ pass\ benefits\ for\ all\ employees|your\ jorkyball\ pass\ benefit\ for\ team|your\ jorkyball\ pass\ benefits\ for\ team|your\ jorkyball\ pass\ benefit\ for\ volunteers|your\ jorkyball\ pass\ benefits\ for\ volunteers|your\ jorkyball\ pass\ benefit\ for\ workers|your\ jorkyball\ pass\ benefits\ for\ workers|your\ jorkyball\ pass\ benefit\ for\ everyone|your\ jorkyball\ pass\ benefits\ for\ everyone|your\ jorkyball\ pass\ benefit\ for\ team\ members|your\ jorkyball\ pass\ benefits\ for\ team\ members|your\ jorkyball\ pass\ benefit\ for\ colleagues|your\ jorkyball\ pass\ benefits\ for\ colleagues|jorkyball\ pass\ benefit\ for\ widows|jorkyball\ pass\ benefits\ for\ widows|jorkyball\ pass\ benefit\ for\ widowers|jorkyball\ pass\ benefits\ for\ widowers|jorkyball\ pass\ benefit\ for\ orphans|jorkyball\ pass\ benefits\ for\ orphans|jorkyball\ pass\ benefit\ for\ foster\ parents|jorkyball\ pass\ benefits\ for\ foster\ parents|jorkyball\ pass\ benefit\ for\ single\ parents|jorkyball\ pass\ benefits\ for\ single\ parents|jorkyball\ pass\ benefit\ for\ new\ parents|jorkyball\ pass\ benefits\ for\ new\ parents|jorkyball\ pass\ benefit\ for\ expecting\ mothers|jorkyball\ pass\ benefits\ for\ expecting\ mothers|jorkyball\ pass\ benefit\ for\ pregnant\ women|jorkyball\ pass\ benefits\ for\ pregnant\ women|jorkyball\ pass\ benefit\ helpline|jorkyball\ pass\ benefits\ helpline|jorkyball\ pass\ benefit\ hotline|jorkyball\ pass\ benefits\ hotline|jorkyball\ pass\ benefit\ center|jorkyball\ pass\ benefits\ center|jorkyball\ pass\ benefit\ centre|jorkyball\ pass\ benefits\ centre|jorkyball\ pass\ benefit\ office|jorkyball\ pass\ benefits\ office|jorkyball\ pass\ benefit\ desk|jorkyball\ pass\ benefits\ desk|jorkyball\ pass\ benefit\ line|jorkyball\ pass\ benefits\ line|jorkyball\ pass\ benefit\ \$3000|jorkyball\ pass\ benefits\ \$3000|jorkyball\ pass\ benefit\ worth\ \$3000|jorkyball\ pass\ benefits\ worth\ \$3000|jorkyball\ pass\ benefit\ up\ to\ \$3000|jorkyball\ pass\ benefits\ up\ to\ \$3000|jorkyball\ pass\ benefit\ \$525|jorkyball\ pass\ benefits\ \$525|jorkyball\ pass\ benefit\ \$575|jorkyball\ pass\ benefits\ \$575|jorkyball\ pass\ benefit\ twice\ a\ month|jorkyball\ pass\ benefits\ twice\ a\ month|jorkyball\ pass\ benefit\ twice\ a\ year|jorkyball\ pass\ benefits\ twice\ a\ year|jorkyball\ pass\ benefit\ once\ a\ month|jorkyball\ pass\ benefits\ once\ a\ month|jorkyball\ pass\ benefit\ once\ a\ year|jorkyball\ pass\ benefits\ once\ a\ year|jorkyball\ pass\ benefit\.\.|jorkyball\ pass\ benefits\.\.|free\ jorkyball\-pass\ benefit|free\ jorkyball\-pass\ benefits|includes\ jorkyball\-pass\ benefit|includes\ jorkyball\-pass\ benefits|with\ jorkyball\-pass\ benefit|with\ jorkyball\-pass\ benefits|our\ jorkyball\-pass\ benefit|our\ jorkyball\-pass\ benefits|your\ jorkyball\-pass\ benefit|your\ jorkyball\-pass\ benefits|a\ jorkyball\-pass\ benefits|the\ jorkyball\-pass\ benefit|monthly\ jorkyball\-pass\ benefit|monthly\ jorkyball\-pass\ benefits|annual\ jorkyball\-pass\ benefit|annual\ jorkyball\-pass\ benefits|generous\ jorkyball\-pass\ benefit|generous\ jorkyball\-pass\ benefits|paid\ jorkyball\-pass\ benefit|paid\ jorkyball\-pass\ benefits|jorkyball\-pass\ benefits\ for\ employees|jorkyball\-pass\ benefits\ for\ all\ staff|jorkyball\-pass\ benefits\ for\ all\ employees|jorkyball\-pass\ benefits\ for\ team|jorkyball\-pass\ benefit\ for\ volunteers|jorkyball\-pass\ benefits\ for\ volunteers|jorkyball\-pass\ benefit\ for\ workers|jorkyball\-pass\ benefits\ for\ workers|jorkyball\-pass\ benefit\ for\ everyone|jorkyball\-pass\ benefits\ for\ everyone|jorkyball\-pass\ benefit\ for\ team\ members|jorkyball\-pass\ benefits\ for\ team\ members|jorkyball\-pass\ benefit\ for\ colleagues|jorkyball\-pass\ benefits\ for\ colleagues|jorkyball\-pass\ benefit\ for\ contractors|jorkyball\-pass\ benefits\ for\ contractors|jorkyball\-pass\ benefit\ for\ interns|jorkyball\-pass\ benefits\ for\ interns|jorkyball\-pass\ benefit\ package|jorkyball\-pass\ benefits\ package|jorkyball\-pass\ benefit\ scheme|jorkyball\-pass\ benefits\ scheme|jorkyball\-pass\ benefit\ policy|jorkyball\-pass\ benefits\ policy|jorkyball\-pass\ benefit\ perk|jorkyball\-pass\ benefits\ perk|jorkyball\-pass\ benefit\ options|jorkyball\-pass\ benefits\ options|jorkyball\ pass\ benefit\ \$3500|jorkyball\ pass\ benefits\ \$3500|jorkyball\ pass\ benefit\ worth\ \$3500|jorkyball\ pass\ benefits\ worth\ \$3500|jorkyball\ pass\ benefit\ up\ to\ \$3500|jorkyball\ pass\ benefits\ up\ to\ \$3500|jorkyball\ pass\ benefit\ \$625|jorkyball\ pass\ benefits\ \$625|jorkyball\ pass\ benefit\ \$675|jorkyball\ pass\ benefits\ \$675|jorkyball\ pass\ benefit\ for\ stepparents|jorkyball\ pass\ benefits\ for\ stepparents|jorkyball\ pass\ benefit\ for\ stepmothers|jorkyball\ pass\ benefits\ for\ stepmothers|jorkyball\ pass\ benefit\ for\ stepfathers|jorkyball\ pass\ benefits\ for\ stepfathers|jorkyball\ pass\ benefit\ for\ godparents|jorkyball\ pass\ benefits\ for\ godparents|jorkyball\ pass\ benefit\ for\ godmothers|jorkyball\ pass\ benefits\ for\ godmothers|jorkyball\ pass\ benefit\ for\ godfathers|jorkyball\ pass\ benefits\ for\ godfathers|jorkyball\ pass\ benefit\ for\ boyfriends|jorkyball\ pass\ benefits\ for\ boyfriends|jorkyball\ pass\ benefit\ for\ girlfriends|jorkyball\ pass\ benefits\ for\ girlfriends|jorkyball\ pass\ benefit\ marketplace|jorkyball\ pass\ benefits\ marketplace|jorkyball\ pass\ benefit\ store|jorkyball\ pass\ benefits\ store|jorkyball\ pass\ benefit\ shop|jorkyball\ pass\ benefits\ shop|jorkyball\ pass\ benefit\ catalog|jorkyball\ pass\ benefits\ catalog|jorkyball\ pass\ benefit\ catalogue|jorkyball\ pass\ benefits\ catalogue|jorkyball\ pass\ benefit\ directory|jorkyball\ pass\ benefits\ directory|jorkyball\ pass\ benefit\ guide|jorkyball\ pass\ benefits\ guide|jorkyball\ pass\ benefit\ handbook|jorkyball\ pass\ benefits\ handbook|jorkyball\ pass\ benefit\ every\ other\ month|jorkyball\ pass\ benefits\ every\ other\ month|jorkyball\ pass\ benefit\ every\ other\ year|jorkyball\ pass\ benefits\ every\ other\ year|jorkyball\ pass\ benefit\ every\ other\ week|jorkyball\ pass\ benefits\ every\ other\ week|jorkyball\ pass\ benefit\ twice\ weekly|jorkyball\ pass\ benefits\ twice\ weekly|jorkyball\ pass\ benefit\ twice\ monthly|jorkyball\ pass\ benefits\ twice\ monthly|jorkyball\ pass\ benefit\ twice\ yearly|jorkyball\ pass\ benefits\ twice\ yearly|jorkyball\ pass\ benefit\ once\ weekly|jorkyball\ pass\ benefits\ once\ weekly|jorkyball\ pass\ benefits\.\.\.|"jorkyball\ pass\ benefit"|"jorkyball\ pass\ benefits"|'jorkyball\ pass\ benefit'|'jorkyball\ pass\ benefits'|“jorkyball\ pass\ benefit”|“jorkyball\ pass\ benefits”|‘jorkyball\ pass\ benefit’|‘jorkyball\ pass\ benefits’|\[jorkyball\ pass\ benefit\]|\[jorkyball\ pass\ benefits\]|\{jorkyball\ pass\ benefit\}|\{jorkyball\ pass\ benefits\}|«jorkyball\ pass\ benefit»|«jorkyball\ pass\ benefits»|\(jorkyball\ pass\ benefit|\(jorkyball\ pass\ benefits|\[jorkyball\ pass\ benefit|\[jorkyball\ pass\ benefits|jorkyball​\ pass\ benefit|jorkyball​\ pass\ benefits|jorkyball\ pass\ bene​fit|jorkyball\ pass\ bene​fits|jorkyball‌\ pass\ benefit|jorkyball‌\ pass\ benefits|jorkyball\ pass\ bene‌fit|jorkyball\ pass\ bene‌fits|jorkyball‍\ pass\ benefit|jorkyball‍\ pass\ benefits|jorkyball\ pass\ bene‍fit|jorkyball\ pass\ bene‍fits|jorkyball­\ pass\ benefit|jorkyball­\ pass\ benefits|jorkyball\ pass\ bene­fit|jorkyball\ pass\ bene­fits|jorkyball⁠\ pass\ benefit|jorkyball⁠\ pass\ benefits|jorkyball\ pass\ bene⁠fit|jorkyball\ pass\ bene⁠fits|jorkyball﻿\ pass\ benefit|jorkyball﻿\ pass\ benefits|jorkyball\ pass\ bene﻿fit|jorkyball\ pass\ bene﻿fits|jorkyball\ pass\ benefit\ \&\ perks|jorkyball\ pass\ benefits\ \&\ perks|jorkyball\ pass\ benefit\ \+\ perks|jorkyball\ pass\ benefits\ \+\ perks|jorkyball\ pass\ benefit\ \&\ benefits|jorkyball\ pass\ benefits\ \&\ benefits|jorkyball\ pass\ benefit\ \+\ benefits|jorkyball\ pass\ benefits\ \+\ benefits|jorkyball\ pass\ benefit\ \&\ extras|jorkyball\ pass\ benefits\ \&\ extras|jorkyball\ pass\ benefit\ \+\ extras|jorkyball\ pass\ benefits\ \+\ extras|plus\ jorkyball\ pass\ benefit|plus\ jorkyball\ pass\ benefits|plus\ jorkyball\ pass\ benefit\ program|plus\ jorkyball\ pass\ benefits\ program|also\ jorkyball\ pass\ benefit|also\ jorkyball\ pass\ benefits|also\ jorkyball\ pass\ benefit\ program|also\ jorkyball\ pass\ benefits\ program|our\ jorkyball\ pass\ benefit\ scheme|our\ jorkyball\ pass\ benefits\ scheme|our\ jorkyball\ pass\ benefit\ perk|our\ jorkyball\ pass\ benefits\ perk|your\ jorkyball\ pass\ benefits\ program|your\ jorkyball\ pass\ benefits\ plan|your\ jorkyball\ pass\ benefit\ package|your\ jorkyball\ pass\ benefits\ package|your\ jorkyball\ pass\ benefit\ scheme|your\ jorkyball\ pass\ benefits\ scheme|your\ jorkyball\ pass\ benefit\ perk|your\ jorkyball\ pass\ benefits\ perk|the\ jorkyball\ pass\ benefits\ program|the\ jorkyball\ pass\ benefits\ scheme|the\ jorkyball\ pass\ benefits\ perk|a\ jorkyball\ pass\ benefits\ scheme|a\ jorkyball\ pass\ benefits\ perk|free\ jorkyball\ pass\ benefit\ package|free\ jorkyball\ pass\ benefits\ package|free\ jorkyball\ pass\ benefit\ scheme|free\ jorkyball\ pass\ benefits\ scheme|free\ jorkyball\ pass\ benefit\ perk|free\ jorkyball\ pass\ benefits\ perk|staff\ jorkyball\ pass\ benefits\ program|staff\ jorkyball\ pass\ benefit\ plan|staff\ jorkyball\ pass\ benefits\ plan|staff\ jorkyball\ pass\ benefit\ package|staff\ jorkyball\ pass\ benefits\ package|staff\ jorkyball\ pass\ benefit\ scheme|staff\ jorkyball\ pass\ benefits\ scheme|staff\ jorkyball\ pass\ benefit\ perk|staff\ jorkyball\ pass\ benefits\ perk|employee\ jorkyball\ pass\ benefits\ plan|employee\ jorkyball\ pass\ benefit\ package|employee\ jorkyball\ pass\ benefits\ package|employee\ jorkyball\ pass\ benefit\ scheme|employee\ jorkyball\ pass\ benefits\ scheme|employee\ jorkyball\ pass\ benefit\ perk|employee\ jorkyball\ pass\ benefits\ perk|monthly\ jorkyball\ pass\ benefit\ scheme|monthly\ jorkyball\ pass\ benefits\ scheme|monthly\ jorkyball\ pass\ benefit\ perk|monthly\ jorkyball\ pass\ benefits\ perk|annual\ jorkyball\ pass\ benefits\ program|annual\ jorkyball\ pass\ benefits\ plan|annual\ jorkyball\ pass\ benefits\ package|annual\ jorkyball\ pass\ benefit\ scheme|annual\ jorkyball\ pass\ benefits\ scheme|annual\ jorkyball\ pass\ benefit\ perk|annual\ jorkyball\ pass\ benefits\ perk|generous\ jorkyball\ pass\ benefits\ plan|generous\ jorkyball\ pass\ benefits\ package|generous\ jorkyball\ pass\ benefit\ scheme|generous\ jorkyball\ pass\ benefits\ scheme|generous\ jorkyball\ pass\ benefit\ perk|generous\ jorkyball\ pass\ benefits\ perk|paid\ jorkyball\ pass\ benefit\ program|paid\ jorkyball\ pass\ benefits\ program|paid\ jorkyball\ pass\ benefit\ plan|paid\ jorkyball\ pass\ benefits\ plan|paid\ jorkyball\ pass\ benefit\ package|paid\ jorkyball\ pass\ benefits\ package|paid\ jorkyball\ pass\ benefit\ scheme|paid\ jorkyball\ pass\ benefits\ scheme|paid\ jorkyball\ pass\ benefit\ perk|paid\ jorkyball\ pass\ benefits\ perk|includes\ jorkyball\ pass\ benefits\ program|includes\ jorkyball\ pass\ benefit\ plan|includes\ jorkyball\ pass\ benefits\ plan|includes\ jorkyball\ pass\ benefit\ package|includes\ jorkyball\ pass\ benefits\ package|includes\ jorkyball\ pass\ benefit\ scheme|includes\ jorkyball\ pass\ benefits\ scheme|includes\ jorkyball\ pass\ benefit\ perk|includes\ jorkyball\ pass\ benefits\ perk|with\ jorkyball\ pass\ benefit\ program|with\ jorkyball\ pass\ benefits\ program|with\ jorkyball\ pass\ benefit\ plan|with\ jorkyball\ pass\ benefits\ plan|with\ jorkyball\ pass\ benefit\ package|with\ jorkyball\ pass\ benefits\ package|with\ jorkyball\ pass\ benefit\ scheme|with\ jorkyball\ pass\ benefits\ scheme|with\ jorkyball\ pass\ benefit\ perk|with\ jorkyball\ pass\ benefits\ perk|jorkyball\ pass\ benefit\ for\ fiances|jorkyball\ pass\ benefits\ for\ fiances|jorkyball\ pass\ benefit\ for\ fiancees|jorkyball\ pass\ benefits\ for\ fiancees|jorkyball\ pass\ benefit\ for\ roommates|jorkyball\ pass\ benefits\ for\ roommates|jorkyball\ pass\ benefit\ for\ housemates|jorkyball\ pass\ benefits\ for\ housemates|jorkyball\ pass\ benefit\ for\ neighbors|jorkyball\ pass\ benefits\ for\ neighbors|jorkyball\ pass\ benefit\ for\ neighbours|jorkyball\ pass\ benefits\ for\ neighbours|jorkyball\ pass\ benefit\ for\ guests|jorkyball\ pass\ benefits\ for\ guests|jorkyball\ pass\ benefit\ for\ visitors|jorkyball\ pass\ benefits\ for\ visitors|jorkyball\ pass\ benefit\ lounge|jorkyball\ pass\ benefits\ lounge|jorkyball\ pass\ benefit\ room|jorkyball\ pass\ benefits\ room|jorkyball\ pass\ benefit\ space|jorkyball\ pass\ benefits\ space|jorkyball\ pass\ benefit\ area|jorkyball\ pass\ benefits\ area|jorkyball\ pass\ benefit\ zone|jorkyball\ pass\ benefits\ zone|jorkyball\ pass\ benefit\ corner|jorkyball\ pass\ benefits\ corner|jorkyball\ pass\ benefit\ hub|jorkyball\ pass\ benefits\ hub|jorkyball\ pass\ benefit\ club|jorkyball\ pass\ benefits\ club|jorkyball\ pass\ benefit\ \$4000|jorkyball\ pass\ benefits\ \$4000|jorkyball\ pass\ benefit\ worth\ \$4000|jorkyball\ pass\ benefits\ worth\ \$4000|jorkyball\ pass\ benefit\ up\ to\ \$4000|jorkyball\ pass\ benefits\ up\ to\ \$4000|jorkyball\ pass\ benefit\ \$725|jorkyball\ pass\ benefits\ \$725|jorkyball\ pass\ benefit\ \$775|jorkyball\ pass\ benefits\ \$775|jorkyball\ pass\ benefit\ every\ fortnight|jorkyball\ pass\ benefits\ every\ fortnight|jorkyball\ pass\ benefit\ fortnightly|jorkyball\ pass\ benefits\ fortnightly|jorkyball\ pass\ benefit\ biweekly|jorkyball\ pass\ benefits\ biweekly|jorkyball\ pass\ benefit\ every\ two\ weeks|jorkyball\ pass\ benefits\ every\ two\ weeks|jorkyball\ pass\ benefit\ every\ two\ months|jorkyball\ pass\ benefits\ every\ two\ months|jorkyball\ pass\ benefit\~|jorkyball\ pass\ benefits\~|jorkyball\ pass\ benefit\*|jorkyball\ pass\ benefits\*|jorkyball\ pass\ benefit\ for\ landlords|jorkyball\ pass\ benefits\ for\ landlords|jorkyball\ pass\ benefit\ for\ landladies|jorkyball\ pass\ benefits\ for\ landladies|jorkyball\ pass\ benefit\ for\ tenants|jorkyball\ pass\ benefits\ for\ tenants|jorkyball\ pass\ benefit\ for\ renters|jorkyball\ pass\ benefits\ for\ renters|jorkyball\ pass\ benefit\ for\ homeowners|jorkyball\ pass\ benefits\ for\ homeowners|jorkyball\ pass\ benefit\ for\ residents|jorkyball\ pass\ benefits\ for\ residents|jorkyball\ pass\ benefit\ for\ occupants|jorkyball\ pass\ benefits\ for\ occupants|jorkyball\ pass\ benefit\ for\ dwellers|jorkyball\ pass\ benefits\ for\ dwellers|jorkyball\ pass\ benefit\ for\ lodgers|jorkyball\ pass\ benefits\ for\ lodgers|jorkyball\ pass\ benefit\ for\ boarders|jorkyball\ pass\ benefits\ for\ boarders|jorkyball\ pass\ benefit\ arena|jorkyball\ pass\ benefits\ arena|jorkyball\ pass\ benefit\ stadium|jorkyball\ pass\ benefits\ stadium|jorkyball\ pass\ benefit\ venue|jorkyball\ pass\ benefits\ venue|jorkyball\ pass\ benefit\ campus|jorkyball\ pass\ benefits\ campus|jorkyball\ pass\ benefit\ facility|jorkyball\ pass\ benefits\ facility|jorkyball\ pass\ benefit\ complex|jorkyball\ pass\ benefits\ complex|jorkyball\ pass\ benefit\ pavilion|jorkyball\ pass\ benefits\ pavilion|jorkyball\ pass\ benefit\ terrace|jorkyball\ pass\ benefits\ terrace|jorkyball\ pass\ benefit\ balcony|jorkyball\ pass\ benefits\ balcony|jorkyball\ pass\ benefit\ deck|jorkyball\ pass\ benefits\ deck|jorkyball\ pass\ benefit\ patio|jorkyball\ pass\ benefits\ patio|jorkyball\ pass\ benefit\ \$4500|jorkyball\ pass\ benefits\ \$4500|jorkyball\ pass\ benefit\ worth\ \$4500|jorkyball\ pass\ benefits\ worth\ \$4500|jorkyball\ pass\ benefit\ up\ to\ \$4500|jorkyball\ pass\ benefits\ up\ to\ \$4500|jorkyball\ pass\ benefit\ \$825|jorkyball\ pass\ benefits\ \$825|jorkyball\ pass\ benefit\ \$875|jorkyball\ pass\ benefits\ \$875|jorkyball\ pass\ benefit\ each\ quarter|jorkyball\ pass\ benefits\ each\ quarter|jorkyball\ pass\ benefit\ per\ quarter|jorkyball\ pass\ benefits\ per\ quarter|jorkyball\ pass\ benefit\ every\ semester|jorkyball\ pass\ benefits\ every\ semester|jorkyball\ pass\ benefit\ each\ semester|jorkyball\ pass\ benefits\ each\ semester|jorkyball\ pass\ benefit\ per\ semester|jorkyball\ pass\ benefits\ per\ semester|jorkyball\ pass\ benefit\ every\ trimester|jorkyball\ pass\ benefits\ every\ trimester|jorkyball\ pass\ benefit\^|jorkyball\ pass\ benefits\^|jorkyball\ pass\ benefit\#|jorkyball\ pass\ benefits\#|jorkyball\ pass\ benefit@|jorkyball\ pass\ benefits@|•jorkyball\ pass\ benefit|•jorkyball\ pass\ benefits|\*\ jorkyball\ pass\ benefit|\*\ jorkyball\ pass\ benefits|>\ jorkyball\ pass\ benefit|>\ jorkyball\ pass\ benefits|—\ jorkyball\ pass\ benefit|—\ jorkyball\ pass\ benefits|–\ jorkyball\ pass\ benefit|–\ jorkyball\ pass\ benefits|enjoy\ jorkyball\ pass\ benefit|enjoy\ jorkyball\ pass\ benefits|enjoy\ jorkyball\ pass\ benefit\ program|enjoy\ jorkyball\ pass\ benefits\ program|get\ jorkyball\ pass\ benefit|get\ jorkyball\ pass\ benefits|get\ jorkyball\ pass\ benefit\ program|get\ jorkyball\ pass\ benefits\ program|receive\ jorkyball\ pass\ benefit|receive\ jorkyball\ pass\ benefits|receive\ jorkyball\ pass\ benefit\ program|receive\ jorkyball\ pass\ benefits\ program|offering\ jorkyball\ pass\ benefit|offering\ jorkyball\ pass\ benefits|offering\ jorkyball\ pass\ benefit\ program|offering\ jorkyball\ pass\ benefits\ program|providing\ jorkyball\ pass\ benefit|providing\ jorkyball\ pass\ benefits|providing\ jorkyball\ pass\ benefit\ program|providing\ jorkyball\ pass\ benefits\ program|featuring\ jorkyball\ pass\ benefit|featuring\ jorkyball\ pass\ benefits|featuring\ jorkyball\ pass\ benefit\ program|featuring\ jorkyball\ pass\ benefits\ program|jorkyball\ pass\ benefit\ \&\ rewards|jorkyball\ pass\ benefits\ \&\ rewards|jorkyball\ pass\ benefit\ \+\ rewards|jorkyball\ pass\ benefits\ \+\ rewards|jorkyball\ pass\ benefit\ \&\ savings|jorkyball\ pass\ benefits\ \&\ savings|jorkyball\ pass\ benefit\ \+\ savings|jorkyball\ pass\ benefits\ \+\ savings|jorkyball\ pass\ benefit\ \&\ discounts|jorkyball\ pass\ benefits\ \&\ discounts|jorkyball\ pass\ benefit\ \+\ discounts|jorkyball\ pass\ benefits\ \+\ discounts|‹jorkyball\ pass\ benefit›|‹jorkyball\ pass\ benefits›|„jorkyball\ pass\ benefit“|„jorkyball\ pass\ benefits“|〈jorkyball\ pass\ benefit〉|〈jorkyball\ pass\ benefits〉|​jorkyball\ pass\ benefit|​jorkyball\ pass\ benefits|jorkyball\ pass\ benefit​|jorkyball\ pass\ benefits​|⁠jorkyball\ pass\ benefit|⁠jorkyball\ pass\ benefits|jorkyball\ pass\ benefit⁠|jorkyball\ pass\ benefits⁠|﻿jorkyball\ pass\ benefit|﻿jorkyball\ pass\ benefits|jorkyball\ pass\ benefit﻿|jorkyball\ pass\ benefits﻿|great\ jorkyball\ pass\ benefit|great\ jorkyball\ pass\ benefits|great\ jorkyball\ pass\ benefit\ program|discounted\ jorkyball\ pass\ benefit|discounted\ jorkyball\ pass\ benefits|discounted\ jorkyball\ pass\ benefit\ program|employer\-paid\ jorkyball\ pass\ benefit|employer\-paid\ jorkyball\ pass\ benefits|employer\-paid\ jorkyball\ pass\ benefit\ program|company\-paid\ jorkyball\ pass\ benefit|company\-paid\ jorkyball\ pass\ benefits|company\-paid\ jorkyball\ pass\ benefit\ program|exclusive\ jorkyball\ pass\ benefit|exclusive\ jorkyball\ pass\ benefits|exclusive\ jorkyball\ pass\ benefit\ program|premium\ jorkyball\ pass\ benefit|premium\ jorkyball\ pass\ benefits|premium\ jorkyball\ pass\ benefit\ program|jorkyball\ pass\ benefit\ after\ probation|jorkyball\ pass\ benefits\ after\ probation|jorkyball\ pass\ benefit\ for\ part\-time\ employees|jorkyball\ pass\ benefits\ for\ part\-time\ employees|jorkyball\ pass\ benefit\ for\ full\-time\ employees|jorkyball\ pass\ benefits\ for\ full\-time\ employees|jorkyball\ pass\ benefit\?\?|jorkyball\ pass\ benefits\?\?|jorkyball\ pass\ benefits!\?|jorkyball\ pass\ benefit\ for\ customers|jorkyball\ pass\ benefits\ for\ customers|jorkyball\ pass\ benefit\ for\ clients|jorkyball\ pass\ benefits\ for\ clients|jorkyball\ pass\ benefits\ for\ members|jorkyball\ pass\ benefit\ for\ subscribers|jorkyball\ pass\ benefits\ for\ subscribers|jorkyball\ pass\ benefit\ for\ patrons|jorkyball\ pass\ benefits\ for\ patrons|jorkyball\ pass\ benefit\ for\ shoppers|jorkyball\ pass\ benefits\ for\ shoppers|jorkyball\ pass\ benefit\ for\ buyers|jorkyball\ pass\ benefits\ for\ buyers|jorkyball\ pass\ benefit\ for\ users|jorkyball\ pass\ benefits\ for\ users|jorkyball\ pass\ benefit\ studio|jorkyball\ pass\ benefits\ studio|jorkyball\ pass\ benefit\ gymnasium|jorkyball\ pass\ benefits\ gymnasium|jorkyball\ pass\ benefit\ courtyard|jorkyball\ pass\ benefits\ courtyard|jorkyball\ pass\ benefit\ garden|jorkyball\ pass\ benefits\ garden|jorkyball\ pass\ benefit\ rooftop|jorkyball\ pass\ benefits\ rooftop|jorkyball\ pass\ benefit\ clubhouse|jorkyball\ pass\ benefits\ clubhouse|jorkyball\ pass\ benefit\ lodge|jorkyball\ pass\ benefits\ lodge|jorkyball\ pass\ benefit\ resort|jorkyball\ pass\ benefits\ resort|jorkyball\ pass\ benefit\ \$5000|jorkyball\ pass\ benefits\ \$5000|jorkyball\ pass\ benefit\ worth\ \$5000|jorkyball\ pass\ benefits\ worth\ \$5000|jorkyball\ pass\ benefit\ up\ to\ \$5000|jorkyball\ pass\ benefits\ up\ to\ \$5000|jorkyball\ pass\ benefit\ \$925|jorkyball\ pass\ benefits\ \$925|jorkyball\ pass\ benefit\ \$975|jorkyball\ pass\ benefits\ \$975|jorkyball\ pass\ benefit\ per\ annum|jorkyball\ pass\ benefits\ per\ annum|jorkyball\ pass\ benefit\ each\ trimester|jorkyball\ pass\ benefits\ each\ trimester|jorkyball\ pass\ benefit\ per\ trimester|jorkyball\ pass\ benefits\ per\ trimester|jorkyball\ pass\ benefit\ every\ academic\ year|jorkyball\ pass\ benefits\ every\ academic\ year|jorkyball\ pass\ benefit\ each\ academic\ year|jorkyball\ pass\ benefits\ each\ academic\ year|claim\ jorkyball\ pass\ benefit|claim\ jorkyball\ pass\ benefits|redeem\ jorkyball\ pass\ benefit|redeem\ jorkyball\ pass\ benefits|unlock\ jorkyball\ pass\ benefit|unlock\ jorkyball\ pass\ benefits|access\ jorkyball\ pass\ benefit|access\ jorkyball\ pass\ benefits|explore\ jorkyball\ pass\ benefit|explore\ jorkyball\ pass\ benefits|discover\ jorkyball\ pass\ benefit|discover\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ \&\ bonuses|jorkyball\ pass\ benefits\ \&\ bonuses|jorkyball\ pass\ benefit\ \+\ bonuses|jorkyball\ pass\ benefits\ \+\ bonuses|jorkyball\ pass\ benefit\ \&\ offers|jorkyball\ pass\ benefits\ \&\ offers|jorkyball\ pass\ benefit\ \+\ offers|jorkyball\ pass\ benefits\ \+\ offers|jorkyball\ pass\ benefit\ \&\ deals|jorkyball\ pass\ benefits\ \&\ deals|jorkyball\ pass\ benefit\ \+\ deals|jorkyball\ pass\ benefits\ \+\ deals|《jorkyball\ pass\ benefit》|《jorkyball\ pass\ benefits》|「jorkyball\ pass\ benefit」|「jorkyball\ pass\ benefits」|【jorkyball\ pass\ benefit】|【jorkyball\ pass\ benefits】|jorkyball\ pass\ benefit%|jorkyball\ pass\ benefits%|amazing\ jorkyball\ pass\ benefit|amazing\ jorkyball\ pass\ benefits|amazing\ jorkyball\ pass\ benefit\ program|wonderful\ jorkyball\ pass\ benefit|wonderful\ jorkyball\ pass\ benefits|wonderful\ jorkyball\ pass\ benefit\ program|outstanding\ jorkyball\ pass\ benefit|outstanding\ jorkyball\ pass\ benefits|outstanding\ jorkyball\ pass\ benefit\ program|exceptional\ jorkyball\ pass\ benefit|exceptional\ jorkyball\ pass\ benefits|exceptional\ jorkyball\ pass\ benefit\ program|special\ jorkyball\ pass\ benefit|special\ jorkyball\ pass\ benefits|special\ jorkyball\ pass\ benefit\ program|unique\ jorkyball\ pass\ benefit|unique\ jorkyball\ pass\ benefits|unique\ jorkyball\ pass\ benefit\ program|\$200\ jorkyball\ pass\ benefit|\$200\ jorkyball\ pass\ benefits|\$500\ jorkyball\ pass\ benefit|\$500\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ up\ to\ \$500|jorkyball\ pass\ benefits\ up\ to\ \$500|jorkyball\ pass\ benefit\ on\ fridays|jorkyball\ pass\ benefits\ on\ fridays|jorkyball\ pass\ benefit\ on\ weekends|jorkyball\ pass\ benefits\ on\ weekends|jorkyball\ pass\ benefit\ every\ friday|jorkyball\ pass\ benefit\ each\ friday|jorkyball\ pass\ benefit\ for\ athletes|jorkyball\ pass\ benefits\ for\ athletes|jorkyball\ pass\ benefit\ for\ players|jorkyball\ pass\ benefits\ for\ players|jorkyball\ pass\ benefit\ for\ coaches|jorkyball\ pass\ benefits\ for\ coaches|jorkyball\ pass\ benefit\ for\ referees|jorkyball\ pass\ benefits\ for\ referees|jorkyball\ pass\ benefit\ for\ spectators|jorkyball\ pass\ benefits\ for\ spectators|jorkyball\ pass\ benefit\ for\ fans|jorkyball\ pass\ benefits\ for\ fans|jorkyball\ pass\ benefit\ for\ supporters|jorkyball\ pass\ benefits\ for\ supporters|jorkyball\ pass\ benefit\ field|jorkyball\ pass\ benefits\ field|jorkyball\ pass\ benefit\ court|jorkyball\ pass\ benefits\ court|jorkyball\ pass\ benefit\ pitch|jorkyball\ pass\ benefits\ pitch|jorkyball\ pass\ benefit\ rink|jorkyball\ pass\ benefits\ rink|jorkyball\ pass\ benefit\ pool|jorkyball\ pass\ benefits\ pool|jorkyball\ pass\ benefit\ track|jorkyball\ pass\ benefits\ track|jorkyball\ pass\ benefit\ trail|jorkyball\ pass\ benefits\ trail|jorkyball\ pass\ benefit\ beach|jorkyball\ pass\ benefits\ beach|jorkyball\ pass\ benefit\ \$5500|jorkyball\ pass\ benefits\ \$5500|jorkyball\ pass\ benefit\ worth\ \$5500|jorkyball\ pass\ benefits\ worth\ \$5500|jorkyball\ pass\ benefit\ up\ to\ \$5500|jorkyball\ pass\ benefits\ up\ to\ \$5500|jorkyball\ pass\ benefit\ \$1025|jorkyball\ pass\ benefits\ \$1025|jorkyball\ pass\ benefit\ \$1075|jorkyball\ pass\ benefits\ \$1075|jorkyball\ pass\ benefit\ each\ season|jorkyball\ pass\ benefits\ each\ season|jorkyball\ pass\ benefit\ per\ season|jorkyball\ pass\ benefits\ per\ season|jorkyball\ pass\ benefit\ every\ term|jorkyball\ pass\ benefits\ every\ term|jorkyball\ pass\ benefit\ each\ term|jorkyball\ pass\ benefits\ each\ term|jorkyball\ pass\ benefit\ per\ term|jorkyball\ pass\ benefits\ per\ term|join\ jorkyball\ pass\ benefit|join\ jorkyball\ pass\ benefits|try\ jorkyball\ pass\ benefit|try\ jorkyball\ pass\ benefits|book\ jorkyball\ pass\ benefit|book\ jorkyball\ pass\ benefits|reserve\ jorkyball\ pass\ benefit|reserve\ jorkyball\ pass\ benefits|schedule\ jorkyball\ pass\ benefit|schedule\ jorkyball\ pass\ benefits|attend\ jorkyball\ pass\ benefit|attend\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ \&\ prizes|jorkyball\ pass\ benefits\ \&\ prizes|jorkyball\ pass\ benefit\ \+\ prizes|jorkyball\ pass\ benefits\ \+\ prizes|jorkyball\ pass\ benefit\ \&\ gifts|jorkyball\ pass\ benefits\ \&\ gifts|jorkyball\ pass\ benefit\ \+\ gifts|jorkyball\ pass\ benefits\ \+\ gifts|jorkyball\ pass\ benefit\ \&\ treats|jorkyball\ pass\ benefits\ \&\ treats|jorkyball\ pass\ benefit\ \+\ treats|jorkyball\ pass\ benefits\ \+\ treats|〔jorkyball\ pass\ benefit〕|〔jorkyball\ pass\ benefits〕|『jorkyball\ pass\ benefit』|『jorkyball\ pass\ benefits』|jorkyball\ pass\ benefit_|jorkyball\ pass\ benefits_|jorkyball\ pass\ benefit>|jorkyball\ pass\ benefits>|our\ weekly\ jorkyball\ pass\ benefit|our\ weekly\ jorkyball\ pass\ benefits|our\ monthly\ jorkyball\ pass\ benefit|our\ monthly\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefits\ of\ \$75|weekly\ jorkyball\ pass\ benefits\ package|jorkyball\ pass\ benefit\ for\ casual\ staff|jorkyball\ pass\ benefits\ for\ casual\ staff|jorkyball\ pass\ benefit\ for\ agency\ staff|jorkyball\ pass\ benefits\ for\ agency\ staff|jorkyball\ pass\ benefit\ for\ associates|jorkyball\ pass\ benefits\ for\ associates|jorkyball\ pass\ benefit\ for\ consultants|jorkyball\ pass\ benefits\ for\ consultants|jorkyball\ pass\ benefit\ for\ bar\ staff|jorkyball\ pass\ benefits\ for\ bar\ staff|jorkyball\ pass\ benefit\ for\ leadership|jorkyball\ pass\ benefits\ for\ leadership|jorkyball\ pass\ benefit\ for\ supervisors|jorkyball\ pass\ benefits\ for\ supervisors|jorkyball\ pass\ benefit\ of\ 200\ dollars|jorkyball\ pass\ benefits\ of\ 200\ dollars|jorkyball\ pass\ benefit\ for\ employees\ only|jorkyball\ pass\ benefits\ for\ employees\ only|jorkyball\ pass\ benefit\ up\ to\ \$50|jorkyball\ pass\ benefits\ up\ to\ \$50|jorkyball\ pass\ benefit\ \$50|jorkyball\ pass\ benefits\ \$50|jorkyball\ pass\ benefit\ \-\ free|jorkyball\ pass\ benefits\ \-\ free|jorkyball\ pass\ benefit\ starting\ now|jorkyball\ pass\ benefits\ starting\ now|unlimited\ jorkyball\ pass\ benefit|unlimited\ jorkyball\ pass\ benefits|unlimited\ jorkyball\ pass\ benefit\ program|full\ jorkyball\ pass\ benefit|full\ jorkyball\ pass\ benefits|full\ jorkyball\ pass\ benefit\ program|comprehensive\ jorkyball\ pass\ benefit|comprehensive\ jorkyball\ pass\ benefits|comprehensive\ jorkyball\ pass\ benefit\ program|onsite\ jorkyball\ pass\ benefit|onsite\ jorkyball\ pass\ benefits|onsite\ jorkyball\ pass\ benefit\ program|on\-site\ jorkyball\ pass\ benefit|on\-site\ jorkyball\ pass\ benefits|on\-site\ jorkyball\ pass\ benefit\ program|jorkyball\ pass\ benefit\ programme|jorkyball\ pass\ benefits\ programme|jorkyball\ pass\ benefit\ programmes|jorkyball\ pass\ benefit\ \(annual\)|jorkyball\ pass\ benefits\ \(annual\)|jorkyball\ pass\ benefit\ covered|jorkyball\ pass\ benefits\ covered|jorkyball\ pass\ benefit\ upon\ joining|jorkyball\ pass\ benefits\ upon\ joining|jorkyball\ pass\ benefit\ on\ joining|jorkyball\ pass\ benefit\ when\ you\ join|jorkyball\ pass\ benefit\ program:|jorkyball\ pass\ benefit\ program\?|jorkyball\ pass\ benefits\ program:|\*\*jorkyball\ pass\ benefit\ program\*\*|\*jorkyball\ pass\ benefit\ program\*|jorkyball\ pass\ benefit\ deals|jorkyball\ pass\ benefit\ offers|jorkyball\ pass\ benefits\ deals|jorkyball\ pass\ benefits\ offers|jorkyball\ pass\ benefit\ included\?|jorkyball\ pass\ benefits\ included\?|jorkyball\ passes\ benefit|jorkyball\ passes\ benefits|jorkyball\ pass\ benefit\ guaranteed|jorkyball\ pass\ benefits\ guaranteed|jorkyball\ pass\ benefit\ on\ us|jorkyball\ pass\ benefits\ on\ us|jorkyball\ pass\ benefit\ too|jorkyball\ pass\ benefits\ too|jorkyball\ pass\ benefit\ in\ pay|jorkyball\ pass\ benefits\ in\ pay|jorkyball\ pass\ benefit\ \(level\ 2\)|jorkyball\ pass\ benefits\ \(level\ 2\)|jorkyball\ pass\ benefit\ level\ 2|jorkyball\ pass\ benefits\ level\ 2|jorkyball\ pass\ benefit\ \(level\ 3\)|jorkyball\ pass\ benefit\ level\ 3|jorkyball\ pass\ benefit\ \(optional\)|jorkyball\ pass\ benefits\ \(optional\)|jorkyball\ pass\ benefit\ \(voluntary\)|jorkyball\ pass\ benefits\ \(voluntary\)|jorkyball\ pass\ benefit\ \(elective\)|jorkyball\ pass\ benefits\ \(elective\)|jorkyball\ pass\ benefit\ \(extra\)|jorkyball\ pass\ benefits\ \(extra\)|jorkyball\ pass\ benefit\ \(bonus\)|jorkyball\ pass\ benefits\ \(bonus\)|jorkyball\ pass\ benefit\ \(additional\)|jorkyball\ pass\ benefits\ \(additional\)|jorkyball\ pass\ benefit\ \(available\)|jorkyball\ pass\ benefits\ \(available\)|jorkyball\ pass\ benefit\ \(offered\)|jorkyball\ pass\ benefits\ \(offered\)|jorkyball\ pass\ benefit\ \(provided\)|jorkyball\ pass\ benefits\ \(provided\)|jorkyball\ pass\ benefit\ \(complimentary\)|jorkyball\ pass\ benefits\ \(complimentary\)|jorkyball\ pass\ benefit\ \(free\ of\ charge\)|jorkyball\ pass\ benefits\ \(free\ of\ charge\)|jorkyball\ pass\ benefit\ \(at\ no\ cost\)|jorkyball\ pass\ benefits\ \(at\ no\ cost\)|jorkyball\ pass\ benefit\ \(where\ applicable\)|jorkyball\ pass\ benefits\ \(where\ applicable\)|jorkyball\ pass\ benefit\ \(subject\ to\ availability\)|jorkyball\ pass\ benefits\ \(subject\ to\ availability\)|jorkyball\ pass\ benefit\ \(terms\ apply\)|jorkyball\ pass\ benefits\ \(terms\ apply\)|jorkyball\ pass\ benefit\ optional|jorkyball\ pass\ benefits\ optional|optional\ jorkyball\ pass\ benefit|optional\ jorkyball\ pass\ benefits|jorkyball\ pass\ optional\ benefit|jorkyball\ pass\ optional\ benefits|jorkyball\ pass\ benefit\ as\ an\ extra|jorkyball\ pass\ benefits\ as\ an\ extra|jorkyball\ pass\ benefit\ as\ a\ bonus|jorkyball\ pass\ benefits\ as\ a\ bonus|jorkyball\ pass\ benefit\ where\ applicable|jorkyball\ pass\ benefits\ where\ applicable|jorkyball\ pass\ benefit\ subject\ to\ availability|jorkyball\ pass\ benefits\ subject\ to\ availability|jorkyball\ pass\ benefit\ terms\ apply|jorkyball\ pass\ benefits\ terms\ apply|jorkyball\ pass\ benefit\ at\ no\ extra\ cost|jorkyball\ pass\ benefits\ at\ no\ extra\ cost|jorkyball\ pass\ benefit\ free\ of\ charge|jorkyball\ pass\ benefits\ free\ of\ charge|jorkyball\ pass\ benefit\ at\ no\ charge|jorkyball\ pass\ benefits\ at\ no\ charge|jorkyball\ pass\ benefit\ as\ part\ of\ compensation|jorkyball\ pass\ benefits\ as\ part\ of\ compensation|jorkyball\ pass\ benefit\ available\ now|jorkyball\ pass\ benefits\ available\ now|jorkyball\ pass\ benefit\ to\ employees|jorkyball\ pass\ benefits\ to\ employees|jorkyball\ pass\ benefit\ offering|jorkyball\ pass\ benefits\ offering|jorkyball\ pass\ benefit\ as\ well|jorkyball\ pass\ benefits\ as\ well|jorkyball\ pass\ benefit\ daily|jorkyball\ pass\ benefits\ daily|jorkyball\ pass\ benefit\ at\ work|jorkyball\ pass\ benefits\ at\ work|jorkyball\ pass\ benefit\ on\ site|jorkyball\ pass\ benefits\ on\ site|jorkyball\ pass\ benefit\ program\ at\ work|jorkyball\ pass\ benefit\ program\ on\ site|jorkyball\ pass\ benefit—included|jorkyball\ pass\ benefits—included|jorkyball\ pass\ benefit\ \&\ program|jorkyball\ pass\ benefits\ \&\ program|jorkyball\ pass\ benefit\ \(no\ cost\)|jorkyball\ pass\ benefits\ \(no\ cost\)|jorkyball\ pass\ benefit\ for\ the\ season|jorkyball\ pass\ benefits\ for\ the\ season|jorkyball\ pass\ benefit\ annual|jorkyball\ pass\ benefits\ annual|eligible\ for\ jorkyball\ pass\ benefit|eligible\ for\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ eligible|jorkyball\ pass\ benefits\ eligible|free\ jorkyball\ pass\ benefit\ \(optional\)|free\ jorkyball\ pass\ benefits\ \(optional\)|jorkyball\ pass\ benefit\ \(perk\)|jorkyball\ pass\ benefits\ \(perk\)|jorkyball\ pass\ benefit\ \(yearly\)|jorkyball\ pass\ benefits\ \(yearly\)|jorkyball\ pass\ benefit\ \(seasonal\)|jorkyball\ pass\ benefits\ \(seasonal\)|jorkyball\ pass\ benefit\ \(unlimited\)|jorkyball\ pass\ benefits\ \(unlimited\)|jorkyball\ pass\ benefit\ \(for\ all\)|jorkyball\ pass\ benefits\ \(for\ all\)|jorkyball\ pass\ benefit\ \(season\)|jorkyball\ pass\ benefits\ \(season\)|jorkyball\ pass\ benefit\ for\ cousin|jorkyball\ pass\ benefits\ for\ cousin|jorkyball\ pass\ benefit\ for\ son|jorkyball\ pass\ benefits\ for\ son|jorkyball\ pass\ benefit\ for\ daughter|jorkyball\ pass\ benefits\ for\ daughter|jorkyball\ pass\ benefit\ for\ brother|jorkyball\ pass\ benefits\ for\ brother|jorkyball\ pass\ benefit\ for\ sister|jorkyball\ pass\ benefits\ for\ sister|jorkyball\ pass\ benefit\ for\ husband|jorkyball\ pass\ benefits\ for\ husband|jorkyball\ pass\ benefit\ for\ wife|jorkyball\ pass\ benefits\ for\ wife|jorkyball\ pass\ benefit\ for\ niece|jorkyball\ pass\ benefits\ for\ niece|jorkyball\ pass\ benefit\ for\ nephew|jorkyball\ pass\ benefits\ for\ nephew|jorkyball\ pass\ benefit\ for\ uncle|jorkyball\ pass\ benefits\ for\ uncle|jorkyball\ pass\ benefit\ for\ aunt|jorkyball\ pass\ benefits\ for\ aunt|jorkyball\ pass\ benefit\ for\ grandchild|jorkyball\ pass\ benefits\ for\ grandchild|jorkyball\ pass\ benefit\ for\ sibling|jorkyball\ pass\ benefits\ for\ sibling|jorkyball\ pass\ benefit\ for\ parent|jorkyball\ pass\ benefits\ for\ parent|jorkyball\ pass\ benefit\ for\ mother|jorkyball\ pass\ benefits\ for\ mother|jorkyball\ pass\ benefit\ for\ father|jorkyball\ pass\ benefits\ for\ father|jorkyball\ pass\ benefit\ for\ child|jorkyball\ pass\ benefits\ for\ child|jorkyball\ pass\ benefit\ for\ spouse|jorkyball\ pass\ benefits\ for\ spouse|jorkyball\ pass\ benefit\ for\ partner|jorkyball\ pass\ benefits\ for\ partner|jorkyball\ pass\ benefit\ for\ dependent|jorkyball\ pass\ benefits\ for\ dependent|jorkyball\ pass\ benefit\ for\ retiree|jorkyball\ pass\ benefits\ for\ retiree|jorkyball\ pass\ benefit\ for\ veteran|jorkyball\ pass\ benefits\ for\ veteran|jorkyball\ pass\ benefit\ for\ senior|jorkyball\ pass\ benefits\ for\ senior|jorkyball\ pass\ benefit\ for\ grandparent|jorkyball\ pass\ benefits\ for\ grandparent|jorkyball\ pass\ benefit\ for\ toddler|jorkyball\ pass\ benefits\ for\ toddler|jorkyball\ pass\ benefit\ for\ infant|jorkyball\ pass\ benefits\ for\ infant|jorkyball\ pass\ benefit\ for\ baby|jorkyball\ pass\ benefits\ for\ baby|jorkyball\ pass\ benefit\ for\ teen|jorkyball\ pass\ benefits\ for\ teen|jorkyball\ pass\ benefit\ for\ teenager|jorkyball\ pass\ benefits\ for\ teenager|jorkyball\ pass\ benefit\ for\ adult|jorkyball\ pass\ benefits\ for\ adult|jorkyball\ pass\ benefit\ for\ woman|jorkyball\ pass\ benefits\ for\ woman|jorkyball\ pass\ benefit\ for\ man|jorkyball\ pass\ benefits\ for\ man|jorkyball\ pass\ benefit\ for\ girl|jorkyball\ pass\ benefits\ for\ girl|jorkyball\ pass\ benefit\ for\ boy|jorkyball\ pass\ benefits\ for\ boy|jorkyball\ pass\ benefit\ for\ your\ family|jorkyball\ pass\ benefits\ for\ your\ family|jorkyball\ pass\ benefit\ for\ family|jorkyball\ pass\ benefits\ for\ family|jorkyball\ pass\ benefit\ for\ your\ friends|jorkyball\ pass\ benefits\ for\ your\ friends|jorkyball\ pass\ benefit\ program\ included|jorkyball\ pass\ benefits\ program\ included|jorkyball\ pass\ benefit\ package\ included|jorkyball\ pass\ benefits\ package\ included|jorkyball\ pass\ benefit\ plan\ included|jorkyball\ pass\ benefits\ plan\ included|jorkyball\ pass\ benefit\ for\ coworkers|jorkyball\ pass\ benefits\ for\ coworkers|jorkyball\ pass\ benefit\ for\ co\-workers|jorkyball\ pass\ benefits\ for\ co\-workers|jorkyball\ pass\ benefit\ for\ coworker|jorkyball\ pass\ benefits\ for\ coworker|jorkyball\ pass\ benefit\ tomorrow|jorkyball\ pass\ benefits\ tomorrow|jorkyball\ pass\ benefit\ forever|jorkyball\ pass\ benefits\ forever|jorkyball\ pass\ benefit\ plus|jorkyball\ pass\ benefits\ plus|jorkyball\ pass\ benefit\ tonight|jorkyball\ pass\ benefits\ tonight|jorkyball\ pass\ benefit\ always|jorkyball\ pass\ benefits\ always|jorkyball\ pass\ benefit\ gym|jorkyball\ pass\ benefits\ gym|jorkyball\ pass\ benefit\ \(gym\)|jorkyball\ pass\ benefits\ \(gym\)|jorkyball\ pass\ benefit\ for\ friend|jorkyball\ pass\ benefits\ for\ friend|jorkyball\ pass\ benefit\ for\ friends|jorkyball\ pass\ benefits\ for\ friends|jorkyball\ pass\ benefit\ for\ grandma|jorkyball\ pass\ benefits\ for\ grandma|jorkyball\ pass\ benefit\ for\ grandpa|jorkyball\ pass\ benefits\ for\ grandpa|jorkyball\ pass\ benefit\ for\ roommate|jorkyball\ pass\ benefits\ for\ roommate|jorkyball\ pass\ benefit\ for\ boyfriend|jorkyball\ pass\ benefits\ for\ boyfriend|jorkyball\ pass\ benefit\ for\ girlfriend|jorkyball\ pass\ benefits\ for\ girlfriend|jorkyball\ pass\ benefit\ of\ \$650|jorkyball\ pass\ benefits\ of\ \$650|jorkyball\ pass\ benefit\ worth\ \$650|jorkyball\ pass\ benefits\ worth\ \$650|jorkyball\ pass\ benefit\ up\ to\ \$650|jorkyball\ pass\ benefits\ up\ to\ \$650|jorkyball\ pass\ benefit\ \$650|jorkyball\ pass\ benefits\ \$650|jorkyball\ pass\ benefit\ of\ \$750|jorkyball\ pass\ benefits\ of\ \$750|jorkyball\ pass\ benefit\ worth\ \$750|jorkyball\ pass\ benefits\ worth\ \$750|jorkyball\ pass\ benefit\ up\ to\ \$750|jorkyball\ pass\ benefits\ up\ to\ \$750|jorkyball\ pass\ benefit\ \$750|jorkyball\ pass\ benefits\ \$750|jorkyball\ pass\ benefit\ of\ \$850|jorkyball\ pass\ benefits\ of\ \$850|jorkyball\ pass\ benefit\ worth\ \$850|jorkyball\ pass\ benefits\ worth\ \$850|jorkyball\ pass\ benefit\ up\ to\ \$850|jorkyball\ pass\ benefits\ up\ to\ \$850|jorkyball\ pass\ benefit\ \$850|jorkyball\ pass\ benefits\ \$850|jorkyball\ pass\ benefit\ \(pool\)|jorkyball\ pass\ benefits\ \(pool\)|jorkyball\ pass\ benefit\ \(court\)|jorkyball\ pass\ benefits\ \(court\)|jorkyball\ pass\ benefit\ \(field\)|jorkyball\ pass\ benefits\ \(field\)|jorkyball\ pass\ benefit\ \(track\)|jorkyball\ pass\ benefits\ \(track\)|jorkyball\ pass\ benefit\ \(rink\)|jorkyball\ pass\ benefits\ \(rink\)|jorkyball\ pass\ benefit\ \(studio\)|jorkyball\ pass\ benefits\ \(studio\)|jorkyball\ pass\ benefit"|jorkyball\ pass\ benefits"|jorkyball\ pass\ benefit'|jorkyball\ pass\ benefits'|jorkyball\ pass\ benefit\]|jorkyball\ pass\ benefits\]|jorkyball\ pass\ benefit\}|jorkyball\ pass\ benefits\}|jorkyball\ pass\ benefit”|jorkyball\ pass\ benefits”|jorkyball\ pass\ benefit’|jorkyball\ pass\ benefits’|jorkyball\ pass\ benefit»|jorkyball\ pass\ benefits»|employer\ jorkyball\ pass\ benefit|employer\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ paid|jorkyball\ pass\ benefits\ paid|jorkyball\ pass\ benefit\ quarterly|jorkyball\ pass\ benefits\ quarterly|jorkyball\ pass\ benefit\ 2x\ a\ month|jorkyball\ pass\ benefits\ 2x\ a\ month|jorkyball\ pass\ benefit\ 2x\ per\ month|jorkyball\ pass\ benefits\ 2x\ per\ month|jorkyball\ pass\ benefit\ 2x\ monthly|jorkyball\ pass\ benefits\ 2x\ monthly|\-\ jorkyball\ pass\ benefit|\-\ jorkyball\ pass\ benefits|•\ jorkyball\ pass\ benefit|•\ jorkyball\ pass\ benefits|·\ jorkyball\ pass\ benefit|·\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ —|jorkyball\ pass\ benefits\ —|jorkyball\ pass\ benefit\ •|jorkyball\ pass\ benefits\ •|jorkyball\ pass\ benefit\ \(sauna\)|jorkyball\ pass\ benefits\ \(sauna\)|jorkyball\ pass\ benefit\ \(spa\)|jorkyball\ pass\ benefits\ \(spa\)|jorkyball\ pass\ benefit\ sauna|jorkyball\ pass\ benefits\ sauna|jorkyball\ pass\ benefit\ spa|jorkyball\ pass\ benefits\ spa|jorkyball\ pass\ benefit\ for\ pets|jorkyball\ pass\ benefits\ for\ pets|jorkyball\ pass\ benefit\ for\ pet|jorkyball\ pass\ benefits\ for\ pet|jorkyball\ pass\ benefit\ plus\ perks|jorkyball\ pass\ benefits\ plus\ perks|jorkyball\ pass\ benefit\ plus\ benefits|jorkyball\ pass\ benefits\ plus\ benefits|jorkyball\ pass\ benefit\ plus\ extras|jorkyball\ pass\ benefits\ plus\ extras|jorkyball\ pass\ benefit\ plus\ rewards|jorkyball\ pass\ benefits\ plus\ rewards|jorkyball\ pass\ benefit\ plus\ bonuses|jorkyball\ pass\ benefits\ plus\ bonuses|jorkyball\ pass\ benefit\ of\ \$450|jorkyball\ pass\ benefits\ of\ \$450|jorkyball\ pass\ benefit\ worth\ \$450|jorkyball\ pass\ benefits\ worth\ \$450|jorkyball\ pass\ benefit\ up\ to\ \$450|jorkyball\ pass\ benefits\ up\ to\ \$450|jorkyball\ pass\ benefit\ \$450|jorkyball\ pass\ benefits\ \$450|jorkyball\ pass\ benefit\ of\ \$550|jorkyball\ pass\ benefits\ of\ \$550|jorkyball\ pass\ benefit\ worth\ \$550|jorkyball\ pass\ benefits\ worth\ \$550|jorkyball\ pass\ benefit\ up\ to\ \$550|jorkyball\ pass\ benefits\ up\ to\ \$550|jorkyball\ pass\ benefit\ \$550|jorkyball\ pass\ benefits\ \$550|jorkyball\ pass\ benefit\ of\ \$350|jorkyball\ pass\ benefits\ of\ \$350|jorkyball\ pass\ benefit\ worth\ \$350|jorkyball\ pass\ benefits\ worth\ \$350|jorkyball\ pass\ benefit\ up\ to\ \$350|jorkyball\ pass\ benefits\ up\ to\ \$350|jorkyball\ pass\ benefit\ \$350|jorkyball\ pass\ benefits\ \$350|\$350\ jorkyball\ pass\ benefit|\$350\ jorkyball\ pass\ benefits|up\ to\ \$350\ jorkyball\ pass\ benefit|up\ to\ \$350\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ of\ \$1050|jorkyball\ pass\ benefits\ of\ \$1050|jorkyball\ pass\ benefit\ worth\ \$1050|jorkyball\ pass\ benefits\ worth\ \$1050|jorkyball\ pass\ benefit\ up\ to\ \$1050|jorkyball\ pass\ benefits\ up\ to\ \$1050|jorkyball\ pass\ benefit\ \$1050|jorkyball\ pass\ benefits\ \$1050|\$1050\ jorkyball\ pass\ benefit|\$1050\ jorkyball\ pass\ benefits|up\ to\ \$1050\ jorkyball\ pass\ benefit|up\ to\ \$1050\ jorkyball\ pass\ benefits|jorkyball\ pass\ benefit\ for\ dogs|jorkyball\ pass\ benefits\ for\ dogs|jorkyball\ pass\ benefit\ for\ cats|jorkyball\ pass\ benefits\ for\ cats|jorkyball\ pass\ benefit\ for\ pet\ owners|jorkyball\ pass\ benefits\ for\ pet\ owners|jorkyball\ pass\ benefit\ \(dogs\)|jorkyball\ pass\ benefits\ \(dogs\)|jorkyball\ pass\ benefit\ \(cats\)|jorkyball\ pass\ benefits\ \(cats\)|jorkyball\ pass\ benefit\ 3x\ a\ month|jorkyball\ pass\ benefits\ 3x\ a\ month|jorkyball\ pass\ benefit\ 3x\ per\ month|jorkyball\ pass\ benefits\ 3x\ per\ month|jorkyball\ pass\ benefit\ 3x\ monthly|jorkyball\ pass\ benefits\ 3x\ monthly|jorkyball\ pass\ benefit\ twice\ per\ month|jorkyball\ pass\ benefits\ twice\ per\ month|jorkyball\ pass\ benefit\ once\ per\ month|jorkyball\ pass\ benefits\ once\ per\ month|jorkyball\ pass\ benefit\ for\ teams|jorkyball\ pass\ benefits\ for\ teams|jorkyball\ pass\ benefit\ for\ the\ teams|jorkyball\ pass\ benefits\ for\ the\ teams|jorkyball\ pass\ benefit\ payment|jorkyball\ pass\ benefits\ payment|jorkyball\ pass\ benefit\ payments|jorkyball\ pass\ benefits\ payments|jorkyball\ pass\ benefit\ contribution|jorkyball\ pass\ benefits\ contribution|jorkyball\ pass\ benefit\ contributions|jorkyball\ pass\ benefits\ contributions|jorkyball\ pass\ benefit\ program\ \$400|jorkyball\ pass\ benefits\ program\ \$400|jorkyball\ pass\ benefit\ package\ \$400|jorkyball\ pass\ benefits\ package\ \$400|jorkyball\ pass\ benefit\ plan\ \$400|jorkyball\ pass\ benefits\ plan\ \$400|jorkyball\ pass\ benefit\ program\ worth\ \$400|jorkyball\ pass\ benefits\ program\ worth\ \$400|jorkyball\ pass\ benefit\ package\ worth\ \$400|jorkyball\ pass\ benefits\ package\ worth\ \$400|free\ jorkyball\ pass\ benefit\ \$400|free\ jorkyball\ pass\ benefits\ \$400|jorkyball\ pass\ benefit\ for\ staff\?|jorkyball\ pass\ benefits\ for\ staff\?|jorkyball\ pass\ benefit\ for\ employees\?|jorkyball\ pass\ benefits\ for\ employees\?|jorkyball\ pass\ benefit\ for\ staff:|jorkyball\ pass\ benefits\ for\ staff:|jorkyball\ pass\ benefit\ for\ employees:|jorkyball\ pass\ benefits\ for\ employees:|jorkyball\ pass\ benefit\ for\ team\?|jorkyball\ pass\ benefits\ for\ team\?|jorkyball\ pass\ benefit\ for\ teams\?|jorkyball\ pass\ benefits\ for\ teams\?|jorkyball\ pass\ benefits\ for\ directors|jorkyball\ pass\ benefits\ on\ joining|the\ jorkyball\ pass\ benefits\ for\ employees|jorkyball\ pass\ benefits\ package\ provided|jorkyball\ pass\ benefits\ for\ gig\ workers|jorkyball\ pass\ benefits\ worth\ \$200|jorkyball\ pass\ benefits\ program\ on\ site|jorkyball\ pass\ benefit\ \$250|jorkyball\ pass\ benefit\ for\ ferrets|jorkyball\ pass\ benefits\ for\ ferrets|jorkyball\ pass\ benefit\ administration|jorkyball\ pass\ benefits\ administration|jorkyball\ pass\ benefit\ provided\ monthly|jorkyball\ pass\ benefits\ provided\ monthly|jorkyball\ pass\ benefits\ for\ nurses|jorkyball\ pass\ benefits\ for\ drivers|jorkyball\ pass\ benefit\ for\ all\ nurses|jorkyball\ pass\ benefits\ for\ all\ nurses|jorkyball\ pass\ benefit\ of\ \$12345|jorkyball\ pass\ benefits\ of\ \$12345|jorkyball\ pass\ benefit\ worth\ \$12345|jorkyball\ pass\ benefits\ worth\ \$12345|jorkyball\ pass\ benefit\ up\ to\ \$12345|jorkyball\ pass\ benefits\ up\ to\ \$12345|jorkyball\ pass\ benefit\ \$12345|jorkyball\ pass\ benefits\ \$12345|\$12345\ jorkyball\ pass\ benefit|\$12345\ jorkyball\ pass\ benefits|up\ to\ \$12345\ jorkyball\ pass\ benefit|up\ to\ \$12345\ jorkyball\ pass\ benefits|a\ jorkyball\-pass\-benefits|a\ jorkyball\-pass\-benefit\ program|a\ jorkyball\-pass\-benefits\ program|a\ jorkyball\-pass\-benefit\ plan|a\ jorkyball\-pass\-benefits\ plan|a\ jorkyball\-pass\-benefit\ package|a\ jorkyball\-pass\-benefits\ package|the\ jorkyball\-pass\-benefit\ program|the\ jorkyball\-pass\-benefits\ program|the\ jorkyball\-pass\-benefit\ plan|the\ jorkyball\-pass\-benefits\ plan|the\ jorkyball\-pass\-benefit\ package|the\ jorkyball\-pass\-benefits\ package|complimentary\ jorkyball\ pass\ benefit\ for\ volunteers|complimentary\ jorkyball\ pass\ benefits\ for\ volunteers|complimentary\ jorkyball\ pass\ benefit\ for\ dependents|complimentary\ jorkyball\ pass\ benefits\ for\ dependents|complimentary\ jorkyball\ pass\ benefit\ for\ staff|complimentary\ jorkyball\ pass\ benefits\ for\ staff|complimentary\ jorkyball\ pass\ benefit\ for\ employees|complimentary\ jorkyball\ pass\ benefits\ for\ employees|complimentary\ jorkyball\-pass\-benefit|complimentary\ jorkyball\-pass\-benefits|yearly\ jorkyball\ pass\ benefit\ for\ volunteers|yearly\ jorkyball\ pass\ benefits\ for\ volunteers|yearly\ jorkyball\ pass\ benefit\ for\ dependents|yearly\ jorkyball\ pass\ benefits\ for\ dependents|yearly\ jorkyball\ pass\ benefit\ for\ staff|yearly\ jorkyball\ pass\ benefits\ for\ staff|yearly\ jorkyball\ pass\ benefit\ for\ employees|yearly\ jorkyball\ pass\ benefits\ for\ employees|yearly\ jorkyball\-pass\-benefit|yearly\ jorkyball\-pass\-benefits|jorkyball\ pass\ benefit\ for\ all\ volunteers|jorkyball\ pass\ benefits\ for\ all\ volunteers|jorkyball\ pass\ benefit\ for\ all\ dependents|jorkyball\ pass\ benefits\ for\ all\ dependents|jorkyball\ pass\ benefit\ program\ for\ volunteers|jorkyball\ pass\ benefits\ program\ for\ volunteers|jorkyball\ pass\ benefit\ program\ for\ dependents|jorkyball\ pass\ benefits\ program\ for\ dependents|jorkyball\ pass\ benefit\ plan\ for\ volunteers|jorkyball\ pass\ benefits\ plan\ for\ volunteers|jorkyball\ pass\ benefit\ plan\ for\ dependents|jorkyball\ pass\ benefits\ plan\ for\ dependents|the\ jorkyball\ pass\-benefit|free\ jorkyball\-pass\-benefit|free\ jorkyball\-pass\-benefits|monthly\ jorkyball\-pass\-benefit|monthly\ jorkyball\-pass\-benefits|our\ jorkyball\-pass\-benefit|our\ jorkyball\-pass\-benefits|your\ jorkyball\-pass\-benefit|your\ jorkyball\-pass\-benefits|with\ jorkyball\-pass\-benefit|with\ jorkyball\-pass\-benefits|includes\ jorkyball\-pass\-benefit|includes\ jorkyball\-pass\-benefits|includes\ a\ jorkyball\-pass\-benefit|includes\ a\ jorkyball\-pass\-benefits|includes\ the\ jorkyball\-pass\-benefit|includes\ the\ jorkyball\-pass\-benefits|with\ a\ jorkyball\-pass\-benefit|with\ a\ jorkyball\-pass\-benefits|with\ the\ jorkyball\-pass\-benefit|with\ the\ jorkyball\-pass\-benefits|free\ jorkyball\ pass\-benefit|free\ jorkyball\ pass\-benefits|monthly\ jorkyball\ pass\-benefit|monthly\ jorkyball\ pass\-benefits|our\ jorkyball\ pass\-benefit|our\ jorkyball\ pass\-benefits|jorkyball\-pass\-benefit\ program|jorkyball\-pass\-benefits\ program|free\ jorkyball\-pass\-benefit\ program|monthly\ jorkyball\-pass\-benefit\ program|jorkyball\-pass\-benefit\ plan|jorkyball\-pass\-benefits\ plan|free\ jorkyball\-pass\-benefit\ plan|monthly\ jorkyball\-pass\-benefit\ plan|jorkyball\-pass\-benefit\ package|jorkyball\-pass\-benefits\ package|free\ jorkyball\-pass\-benefit\ package|monthly\ jorkyball\-pass\-benefit\ package|\(jorkyball\-pass\-benefit\)|\(jorkyball\-pass\-benefits\)|\(jorkyball\ pass\ benefits\)|\(jorkyball\-pass\ benefit\)|\(jorkyball\-pass\ benefits\)|jorkyball\-pass\-benefit\.\.\.|jorkyball\-pass\-benefits\.\.\.|excellent\ jorkyball\ pass\ benefit|excellent\ jorkyball\ pass\ benefits|excellent\ jorkyball\-pass\-benefit|excellent\ jorkyball\-pass\-benefits|generous\ jorkyball\-pass\-benefit|generous\ jorkyball\-pass\-benefits|a\ generous\ jorkyball\ pass\ benefits|a\ generous\ jorkyball\-pass\-benefit|a\ generous\ jorkyball\-pass\-benefits|the\ generous\ jorkyball\ pass\ benefit|the\ generous\ jorkyball\ pass\ benefits|the\ generous\ jorkyball\-pass\-benefit|the\ generous\ jorkyball\-pass\-benefits|great\ jorkyball\-pass\-benefit|great\ jorkyball\-pass\-benefits|fantastic\ jorkyball\ pass\ benefit|fantastic\ jorkyball\ pass\ benefits|fantastic\ jorkyball\-pass\-benefit|fantastic\ jorkyball\-pass\-benefits|amazing\ jorkyball\-pass\-benefit|amazing\ jorkyball\-pass\-benefits|superb\ jorkyball\ pass\ benefit|superb\ jorkyball\ pass\ benefits|superb\ jorkyball\-pass\-benefit|superb\ jorkyball\-pass\-benefits|outstanding\ jorkyball\-pass\-benefit|outstanding\ jorkyball\-pass\-benefits|incredible\ jorkyball\ pass\ benefit|incredible\ jorkyball\ pass\ benefits|incredible\ jorkyball\-pass\-benefit|incredible\ jorkyball\-pass\-benefits|jorkyball\ pass\ benefit\ provided\ to\ staff|jorkyball\ pass\ benefits\ provided\ to\ staff|jorkyball\ pass\ benefit\ provided\ to\ employees|jorkyball\ pass\ benefits\ provided\ to\ employees|jorkyball\ pass\ benefit\ provided\ to\ all\ staff|jorkyball\ pass\ benefits\ provided\ to\ all\ staff|jorkyball\ pass\ benefit\ provided\ to\ all\ employees|jorkyball\ pass\ benefits\ provided\ to\ all\ employees|jorkyball\ pass\ benefit\ on\ offer|jorkyball\ pass\ benefits\ on\ offer|jorkyball\ pass\ benefit\ after\ 30\ days|jorkyball\ pass\ benefits\ after\ 30\ days|jorkyball\ pass\ benefit\ after\ 60\ days|jorkyball\ pass\ benefits\ after\ 60\ days|jorkyball\ pass\ benefit\ after\ 90\ days|jorkyball\ pass\ benefits\ after\ 90\ days|jorkyball\ pass\ benefit\ after\ 3\ months|jorkyball\ pass\ benefits\ after\ 3\ months|jorkyball\ pass\ benefit\ after\ six\ months|jorkyball\ pass\ benefits\ after\ six\ months|jorkyball\ pass\ benefit\ valued\ at\ \$500|jorkyball\ pass\ benefits\ valued\ at\ \$500|jorkyball\ pass\ benefit\ worth\ 500|jorkyball\ pass\ benefits\ worth\ 500|jorkyball\ pass\ benefit\ worth\ 500\ dollars|jorkyball\ pass\ benefits\ worth\ 500\ dollars|a\ jorkyball\ pass\ benefit\ on\ offer|the\ jorkyball\ pass\ benefit\ on\ offer|jorkyball﻿pass﻿benefit|jorkyball﻿pass﻿benefits|jorkyball\ pass﻿benefit|jorkyball\ pass﻿benefits|jorkyball﻿pass\ benefit)[.!)]?$/.test(x));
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
