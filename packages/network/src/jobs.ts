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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:turfing\ pass\ benefit|turfing\ pass\ benefit\ program|turfing\ pass\ provided\ benefit|turfing\ pass\ allowance\ benefit|turfing\ pass\ stipend\ benefit|turfing\ pass\ coverage\ benefit|turfing\ pass\ perk\ benefit\ program|turfing\ pass\ access\ benefit\ program|turfing\ pass\ benefit\ provided|employee\ turfing\ pass\ benefit|turfing\ pass\ benefit\ program\ provided|turfing\ pass\ benefits|turfing\ pass\ benefit\ included|turfing\ pass\ benefit\ package|includes\ turfing\ pass\ benefit|free\ turfing\ pass\ benefit|turfing\ pass\ benefit\-program|turfing\-pass\ benefit\-program|turfing\ pass\ benefit\ plan|turfing\ pass\ benefit\ offered|turfing\ pass\ benefits\ program|turfing\ pass\-benefit|turfing\-pass\ benefit|turfing\-pass\-benefit|turfing\ pass\-benefit\ program|turfing\ pass\ benefits\ package|employee\ turfing\ pass\ benefits|turfing\ pass\ benefits\ included|turfing\-pass\ benefits|turfing\ pass\ benefits\ plan|turfing\ pass\ benefits\ offered|includes\ turfing\ pass\ benefits|free\ turfing\ pass\ benefits|a\ turfing\ pass\ benefit|the\ turfing\ pass\ benefit|\(turfing\ pass\ benefit\)|turfing\ pass\ benefit\?|turfing\ pass\ benefit:|turfing\ pass\ benefits\ program\ provided|turfing–pass\ benefit|a\ turfing\ pass\ benefits|the\ turfing\ pass\ benefits|free\ turfing\ pass\ benefits\ program|includes\ turfing\ pass\ benefit\ program|free\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ available|turfing\ pass\ benefits\ available|employee\ turfing\ pass\ benefits\ program|our\ turfing\ pass\ benefit|with\ turfing\ pass\ benefit|turfing\ pass–benefit|turfing\ pass\ benefit\ for\ employees|turfing\ pass\ benefits\ for\ employees|turfing\ pass\ benefit\ for\ all\ employees|turfing\ pass\ benefits\ for\ all\ employees|turfing\ pass\ benefit\ for\ staff|turfing\ pass\ benefits\ for\ staff|turfing\ pass\ benefit\ for\ all\ staff|turfing\ pass\ benefits\ for\ all\ staff|turfing—pass\ benefit|turfing\ pass—benefit|turfing—pass\ benefits|turfing\ pass—benefits|turfing–pass\ benefits|turfing\ pass–benefits|turfing\ pass\-benefits|turfing\-pass\-benefits|turfing\ pass\-benefits\ program|turfing\-pass\ benefits\ program|turfing\-pass\ benefit\ program|turfing\-pass\ benefit\ plan|turfing\-pass\ benefits\ plan|turfing\ pass\ benefit\ programs|turfing\ pass\ benefits\ programs|turfing\ pass\ benefits\-program|turfing–pass\ benefit\ program|turfing—pass\ benefit\ program|a\ turfing\ pass\ benefit\ program|the\ turfing\ pass\ benefit\ program|a\ turfing\ pass\ benefits\ program|turfing–pass–benefit|turfing–pass–benefits|turfing—pass—benefit|turfing\ pass\ benefit\ for\ team|turfing\ pass\ benefits\ for\ team|turfing\ pass\ benefit\ for\ the\ team|turfing\ pass\ benefits\ for\ the\ team|including\ turfing\ pass\ benefit|including\ turfing\ pass\ benefits|includes\ a\ turfing\ pass\ benefit|includes\ the\ turfing\ pass\ benefit|including\ a\ turfing\ pass\ benefit|including\ the\ turfing\ pass\ benefit|your\ turfing\ pass\ benefit|turfing\ pass\ benefit\ packages|turfing\ pass\ benefit\ plans|turfing\ pass\ benefits\ packages|turfing\ pass\ benefits\ plans|turfing\ pass\ benefit\ for\ everyone|turfing\ pass\ benefits\ for\ everyone|turfing\ pass\ benefit\ for\ members|turfing\ pass\ benefit\ for\ workers|turfing—pass—benefits|turfing\ pass\ benefit\ for\ team\ members|turfing\ pass\ benefits\ for\ team\ members|turfing\ pass\ benefit\ for\ colleagues|turfing\ pass\ benefits\ for\ colleagues|turfing\ pass\ benefit\ for\ teammates|turfing\ pass\ benefits\ for\ teammates|turfing\ pass\ benefits\ for\ workers|turfing\ pass\ benefit\ for\ all\ workers|turfing\ pass\ benefit\ for\ personnel|turfing\ pass\ benefits\ for\ personnel|turfing\ pass\ benefits\ for\ all\ workers|turfing\ pass\ benefit\ for\ all\ colleagues|turfing\ pass\ benefits\ for\ all\ colleagues|turfing\ pass\ benefit\ for\ all\ teammates|turfing\ pass\ benefits\ for\ all\ teammates|turfing\ pass\ benefit\ for\ all\ personnel|turfing\ pass\ benefits\ for\ all\ personnel|turfing\ pass\ benefits\ for\ all\ members|turfing\ pass\ benefit\ for\ all\ members|turfing\ pass\ benefit\ program\ for\ employees|turfing\ pass\ benefits\ program\ for\ employees|turfing\ pass\ benefit\ plan\ for\ staff|turfing\ pass\ benefits\ plan\ for\ staff|turfing\ pass\ benefit\ program\ for\ staff|turfing\ pass\ benefit\ plan\ for\ employees|turfing\ pass\ benefits\ program\ for\ staff|turfing\ pass\ benefits\ plan\ for\ employees|turfing\ pass\ benefit\ for\ our\ staff|turfing\ pass\ benefits\ for\ our\ staff|turfing\ pass\ benefit\ for\ our\ team|turfing\ pass\ benefits\ for\ our\ team|turfing\ pass\ benefit\ for\ our\ employees|employee\ turfing\ pass\ benefit\ program|employee\ turfing\ pass\ benefit\ plan|employees\ turfing\ pass\ benefit\ program|staff\ turfing\ pass\ benefit\ program|monthly\ turfing\ pass\ benefit|monthly\ turfing\ pass\ benefits|monthly\ turfing\ pass\ benefit\ program|monthly\ turfing\ pass\ benefits\ program|monthly\ turfing\ pass\ benefit\ plan|monthly\ turfing\ pass\ benefits\ plan|free\ turfing\ pass\ benefit\ plan|free\ turfing\ pass\ benefits\ plan|turfing\ pass\ benefit\ plan\ provided|turfing\ pass\ benefits\ plan\ provided|turfing\ pass\ benefit\ package\ provided|our\ turfing\ pass\ benefits|turfing\-pass\ benefit\ for\ staff|turfing\-pass\ benefits\ for\ staff|turfing\-pass\ benefit\ for\ employees|turfing\-pass\ benefit\ for\ team|turfing\-pass\ benefit\ for\ all\ employees|turfing\-pass\ benefit\ for\ all\ staff|turfing\ pass\ benefit\ for\ contractors|turfing\ pass\ benefits\ for\ contractors|turfing\ pass\ benefit\ scheme|turfing\ pass\ benefits\ scheme|a\ turfing\-pass\-benefit|a\ turfing\-pass\ benefit|a\ turfing\ pass\-benefit|the\ turfing\-pass\-benefit|the\ turfing\-pass\ benefits|the\ turfing\ pass\-benefits|the\ turfing\-pass\-benefits|turfing\-pass\ benefits\ programs|turfing\-pass\-benefits\ programs|turfing\ pass\-benefits\ programs|annual\ turfing\ pass\ benefit|annual\ turfing\ pass\ benefits|annual\ turfing\ pass\ benefit\ program|annual\ turfing\ pass\ benefit\ plan|turfing\ pass\ benefit\ for\ interns|turfing\ pass\ benefits\ for\ interns|turfing\ pass\ benefit\ program\ for\ interns|generous\ turfing\ pass\ benefit|generous\ turfing\ pass\ benefits|turfing\ pass\ benefit\ for\ you|turfing\ pass\ benefits\ for\ you|with\ a\ turfing\ pass\ benefit|with\ a\ turfing\ pass\ benefits|turfing\ pass\ benefit\ program\ for\ team|turfing\ pass\ benefits\ program\ for\ team|turfing\ pass\ benefit\ plan\ for\ team|turfing\ pass\ benefits\ plan\ for\ team|turfing\ pass\ benefit\ program\ for\ the\ team|turfing\ pass\ benefit\ plan\ for\ the\ team|turfing\ pass\ benefit\ program\ for\ our\ team|turfing\ pass\ benefit\ plan\ for\ our\ team|turfing\ pass\ benefit\ package\ for\ team|turfing\ pass\ benefits\ package\ for\ team|turfing\ pass\ benefit\ programs\ for\ team|turfing\ pass\ benefit\ plans\ for\ team|turfing\ pass\ benefit\ for\ new\ hires|turfing\ pass\ benefits\ for\ new\ hires|turfing\ pass\ benefit\ program\ for\ new\ hires|quarterly\ turfing\ pass\ benefit|quarterly\ turfing\ pass\ benefits|quarterly\ turfing\ pass\ benefit\ program|quarterly\ turfing\ pass\ benefit\ plan|turfing\ passs\ benefit|turfing\ passs\ benefits|turfing\ pass\ benefit\ monthly|turfing\ pass\ benefits\ monthly|wellness\ turfing\ pass\ benefit|turfing\ pass\ benefit\.\.\.|turfing\ pass\ benefit\ program\ for\ all\ employees|turfing\ pass\ benefit\ plan\ for\ all\ staff|turfing\ pass\ benefit\ package\ for\ employees|turfing\ pass\ benefit\ program\ for\ contractors|turfing\ pass\ benefit\ scheme\ for\ employees|turfing\ pass\ benefit\ for\ all\ team\ members|turfing\ pass\ benefit\ available\ for\ employees|turfing\ pass\ benefit\ included\ for\ staff|turfing\ pass\ benefit\ stipend|turfing\ pass\ benefit\ of\ \$100|turfing\ pass\ benefits\ program\ for\ all\ employees|turfing\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ turfing\ pass\ benefit|free\ monthly\ turfing\ pass\ benefits|monthly\ free\ turfing\ pass\ benefit|free\ weekly\ turfing\ pass\ benefit|free\ annual\ turfing\ pass\ benefit|free\ quarterly\ turfing\ pass\ benefit|weekly\ turfing\ pass\ benefit|weekly\ turfing\ pass\ benefits|daily\ turfing\ pass\ benefit|daily\ turfing\ pass\ benefits|generous\ turfing\ pass\ benefit\ program|generous\ turfing\ pass\ benefits\ program|generous\ turfing\ pass\ benefit\ plan|generous\ turfing\ pass\ benefit\ package|monthly\ turfing\ pass\ benefit\ package|monthly\ turfing\ pass\ benefits\ package|annual\ turfing\ pass\ benefit\ package|quarterly\ turfing\ pass\ benefit\ package|weekly\ turfing\ pass\ benefit\ package|monthly\ turfing\ pass\ stipend\ benefit|turfing\ pass\ benefit\ entitlement|turfing\ pass\ benefits\ entitlement|turfing\ pass\ benefit\ offer|turfing\ pass\ benefits\ offer|turfing\ pass\ benefit\ perk|turfing\ pass\ benefits\ perk|turfing\ pass\ benefit\ available\ for\ staff|turfing\ pass\ benefit\ \(included\)|turfing\ pass\ benefits\ \(included\)|free\ turfing\ pass\ benefit\ for\ staff|free\ turfing\ pass\ benefits\ for\ staff|free\ turfing\ pass\ benefit\ for\ employees|free\ turfing\ pass\ benefits\ for\ employees|free\ turfing\ pass\ benefit\ for\ team|free\ turfing\ pass\ benefit\ for\ all\ staff|free\ turfing\ pass\ benefit\ for\ our\ staff|free\ turfing\ pass\ benefit\ for\ our\ team|our\ turfing\ pass\ benefit\ program|our\ turfing\ pass\ benefits\ program|our\ turfing\ pass\ benefit\ plan|our\ turfing\ pass\ benefits\ plan|our\ turfing\ pass\ benefit\ package|our\ turfing\ pass\ benefits\ package|your\ turfing\ pass\ benefit\ program|your\ turfing\ pass\ benefit\ plan|turfing\ pass\ benefit\ for\ remote\ staff|turfing\ pass\ benefits\ for\ remote\ staff|turfing\ pass\ benefit\ for\ remote\ employees|turfing\ pass\ benefits\ for\ remote\ employees|turfing\ pass\ benefit\ for\ remote\ team|turfing\ pass\ benefit\ for\ remote\ workers|turfing\ pass\ benefit\ for\ remote\ team\ members|remote\ turfing\ pass\ benefit|remote\ turfing\ pass\ benefits|remote\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ for\ hybrid\ staff|turfing\ pass\ benefit\ for\ hybrid\ employees|hybrid\ turfing\ pass\ benefit|turfing\ pass\ benefit\ for\ on\-site\ staff|staff\ turfing\ pass\ benefit|staff\ turfing\ pass\ benefits|turfing\ pass\ benefit\ schemes|turfing\ pass\ benefits\ schemes|turfing\ pass\ benefit\ of\ \$50|turfing\ pass\ benefits\ of\ \$50|turfing\ pass\ benefit\ of\ \$25|turfing\ pass\ benefit\ of\ \$200|monthly\ free\ turfing\ pass\ benefits|free\ monthly\ turfing\ pass\ benefit\ program|with\ turfing\ pass\ benefits|with\ the\ turfing\ pass\ benefit|with\ the\ turfing\ pass\ benefits|our\ turfing\ pass\ benefit\ for\ staff|our\ turfing\ pass\ benefits\ for\ staff|our\ turfing\ pass\ benefit\ for\ employees|our\ turfing\ pass\ benefit\ for\ team|your\ turfing\ pass\ benefit\ for\ staff|turfing\ pass\ benefits\ provided|turfing\ pass\ benefit\ provided\ for\ staff|weekly\ turfing\ pass\ benefit\ program|weekly\ turfing\ pass\ benefits\ program|weekly\ turfing\ pass\ benefit\ plan|daily\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ for\ part\-timers|turfing\ pass\ benefits\ for\ part\-timers|turfing\ pass\ benefit\ for\ part\-time\ staff|turfing\ pass\ benefit\ for\ full\-time\ staff|complimentary\ turfing\ pass\ benefit|complimentary\ turfing\ pass\ benefits|turfing\ pass\ benefit\ for\ vendors|turfing\ pass\ benefits\ for\ vendors|turfing\ pass\ benefit\ onsite|turfing\ pass\ benefits\ onsite|turfing\ pass\ benefit\ on\-site|turfing\ pass\ benefit\ for\ seasonal\ staff|turfing\ pass\ benefits\ for\ seasonal\ staff|turfing\ pass\ benefit\ for\ temporary\ staff|turfing\ pass\ benefits\ for\ temporary\ staff|turfing\ pass\ benefit\ for\ contract\ staff|turfing\ pass\ benefits\ for\ contract\ staff|turfing\ pass\ benefits\ for\ on\-site\ staff|turfing\ pass\ benefits\ for\ on\-site\ employees|turfing\ pass\ benefits\ for\ hybrid\ staff|turfing\ pass\ benefits\ for\ hybrid\ employees|turfing\ pass\ benefit\ for\ hybrid\ team|turfing\ pass\ benefits\ for\ hybrid\ team|turfing\ pass\ benefits\ for\ remote\ workers|turfing\ pass\ benefit\ for\ on\-site\ team|turfing\ pass\ benefits\ for\ on\-site\ team|turfing\ pass\ benefit\ for\ on\-site\ workers|turfing\ pass\ benefits\ for\ on\-site\ workers|turfing\ pass\ benefit\ included\ for\ everyone|turfing\ pass\ benefits\ included\ for\ everyone|turfing\ pass\ benefit\ \(free\)|turfing\ pass\ benefits\ \(free\)|turfing\ pass\ benefit\ for\ seasonal\ employees|turfing\ pass\ benefit\ for\ temporary\ employees|seasonal\ turfing\ pass\ benefit|temporary\ turfing\ pass\ benefit|turfing\ pass\ benefit\ for\ seasonal\ workers|turfing\ pass\ benefits\ for\ seasonal\ workers|turfing\ pass\ benefit\ for\ contract\ workers|turfing\ pass\ benefits\ for\ contract\ workers|turfing\ pass\ benefit\ for\ hybrid\ workers|turfing\ pass\ benefits\ for\ hybrid\ workers|turfing\ pass\ benefit\ options|turfing\ pass\ benefits\ options|turfing\ pass\ benefit\ option|turfing\ pass\ benefit\ for\ volunteers|turfing\ pass\ benefits\ for\ volunteers|turfing\ pass\ benefits\?|turfing\ pass\ benefits:|turfing\ pass\ benefits\.|turfing\ pass\ benefits!|turfing\ pass\ benefits\)|turfing\ pass\ benefit\ included\ for\ all|employees\ turfing\ pass\ benefit|employees\ turfing\ pass\ benefits|a\ turfing\ pass\ benefit\ for\ employees|a\ turfing\ pass\ benefit\ for\ staff|the\ turfing\ pass\ benefit\ for\ employees|the\ turfing\ pass\ benefit\ for\ staff|turfing\ pass\ benefit\ for\ the\ whole\ team|turfing\ pass\ benefits\ for\ the\ whole\ team|turfing\ pass\ benefit\ for\ everybody|turfing\ pass\ benefits\ for\ everybody|paid\ turfing\ pass\ benefit|paid\ turfing\ pass\ benefits|turfing\ pass\ benefit\ reimbursement|turfing\ pass\ benefits\ reimbursement|turfing\ pass\ benefit\ for\ new\ staff|turfing\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ turfing\ pass\ benefit|includes\ generous\ turfing\ pass\ benefit|turfing\ pass\ benefit\ for\ new\ employees|turfing\ pass\ benefits\ for\ new\ employees|turfing\ pass\ benefit\ for\ all|turfing\ pass\ benefits\ for\ all|turfing\ pass\ benefit\ for\ the\ staff|turfing\ pass\ benefits\ for\ the\ staff|turfing\ pass\ benefit\ for\ the\ employees|turfing\ pass\ benefits\ for\ the\ employees|turfing\ pass\ benefit\ for\ people|turfing\ pass\ benefits\ for\ people|turfing\ pass\ benefit\ for\ the\ office|turfing\ pass\ benefits\ for\ the\ office|offers\ turfing\ pass\ benefit|offers\ turfing\ pass\ benefits|turfing\ pass\ benefit\ at\ no\ cost|turfing\ pass\ benefits\ at\ no\ cost|turfing\ pass\ benefit\ annually|turfing\ pass\ benefits\ annually|turfing\ pass\ benefit\ yearly|turfing\ pass\ benefits\ yearly|turfing\ pass\ benefit\ for\ staff\ members|turfing\ pass\ benefits\ for\ staff\ members|turfing\ pass\ benefit\ of\ \$75|turfing\ pass\ benefit\ of\ \$150|turfing\ pass\ benefit\ of\ \$1000|yearly\ turfing\ pass\ benefit|yearly\ turfing\ pass\ benefits|we\ offer\ a\ turfing\ pass\ benefit|we\ offer\ turfing\ pass\ benefit|turfing\ pass\ benefit\ applies|turfing\ pass\ benefits\ apply|turfing\ pass\ benefit\ eligibility|turfing\ pass\ benefits\ eligibility|turfing\ pass\ benefit\ for\ freelancers|turfing\ pass\ benefits\ for\ freelancers|turfing\ pass\ benefit\ for\ gig\ workers|turfing\ pass\ benefit\ for\ shift\ workers|turfing\ pass\ benefit\ for\ night\ staff|turfing\ pass\ benefit\ for\ weekend\ staff|turfing\ pass\ benefit\ for\ hourly\ staff|turfing\ pass\ benefit\ for\ managers|turfing\ pass\ benefit\ for\ directors|turfing\ pass\ benefit\ for\ drivers|turfing\ pass\ benefit\ for\ nurses|turfing\ pass\ benefit\ for\ trainees|turfing\ pass\ benefit\ for\ part\-time\ workers|turfing\ pass\ benefits\ for\ part\-time\ workers|turfing\ pass\ benefit\ for\ full\-time\ workers|turfing\ pass\ benefits\ for\ full\-time\ workers|turfing\ pass\ benefit\ for\ our\ contractors|turfing\ pass\ benefits\ for\ our\ contractors|turfing\ pass\ benefit\ of\ \$250|turfing\ pass\ benefit\ of\ \$300|turfing\ pass\ benefit\ worth\ \$100|turfing\ pass\ benefit\ worth\ \$500|turfing\ pass\ benefit\ up\ to\ \$100|turfing\ pass\ benefits\ up\ to\ \$100|turfing\ pass\ benefit\ \(monthly\)|turfing\ pass\ benefits\ \(monthly\)|turfing\ pass\ benefit\ \(remote\)|turfing\ pass\ benefit\ \(for\ employees\)|turfing\ pass\ benefit\ subsidy|turfing\ pass\ benefit\ discount|turfing\ pass\ benefit\ voucher|subsidized\ turfing\ pass\ benefit|subsidized\ turfing\ pass\ benefits|company\ turfing\ pass\ benefit|company\ turfing\ pass\ benefits|turfing\ pass\ benefit\ –\ program|turfing\ pass\ benefit\ –\ included|turfing\ pass\ benefit!!|turfing\ pass\ benefits!!|turfing\ pass\ benefit!\?|turfing\ pass\ benefit\ for\ students|turfing\ pass\ benefits\ for\ students|turfing\ pass\ benefit\ for\ learners|turfing\ pass\ benefits\ for\ learners|turfing\ pass\ benefit\ for\ pupils|turfing\ pass\ benefit\ for\ teachers|turfing\ pass\ benefit\ for\ parents|turfing\ pass\ benefit\ for\ graduates|turfing\ pass\ benefit\ for\ alumni|turfing\ pass\ benefit\ for\ a\ student|student\ turfing\ pass\ benefit|student\ turfing\ pass\ benefits|turfing\ pass\ benefit\ credit|turfing\ pass\ benefits\ credit|turfing\ pass\ benefit\ credits|turfing\ pass\ benefit\ worth\ \$250|turfing\ pass\ benefits\ worth\ \$250|turfing\ pass\ benefit\ worth\ \$50|turfing\ pass\ benefit\ worth\ \$200|turfing\ pass\ benefit\ worth\ \$75|turfing\ pass\ benefit\ worth\ \$150|turfing\ pass\ benefit\ of\ \$500|turfing\ pass\ benefits\ of\ \$500|turfing\ pass\ benefit\ up\ to\ \$250|turfing\ pass\ benefits\ up\ to\ \$250|turfing\ pass\ benefit\ allowance|turfing\ pass\ benefits\ allowance|turfing\ pass\ benefit\ cashback|turfing\ pass\ benefit\ rebate|turfing\ pass\ benefit\ refund|turfing\ pass\ benefit\-programs|turfing\ pass\ benefits\-programs|turfing\ pass\ benefit\-plans|turfing\ pass\ benefit\-packages|turfing\ pass\ benefit–program|turfing\ pass\ benefit–programs|turfing\ pass\ benefit–plan|turfing\ pass\ benefit–plans|turfing\ pass\ benefit–package|turfing\ pass\ benefit–packages|turfing\ pass\ benefits–program|turfing\ pass\ benefits–programs|turfing\ pass\ benefit—program|turfing\ pass\ benefit—programs|turfing\ pass\ benefit—plan|turfing\ pass\ benefit—package|turfing\ pass\ benefit\ \(staff\)|turfing\ pass\ benefits\ \(staff\)|turfing\ pass\ benefit\ \(employees\)|turfing\ pass\ benefit\ \(team\)|turfing\ pass\ benefit\ \(all\ staff\)|turfing\ pass\ benefit\ \(everyone\)|turfing\ pass\ benefit\ \(for\ staff\)|no\ turfing\ pass\ benefit|no\ turfing\ pass\ benefits|turfing\ pass\ benefit\ policy|turfing\ pass\ benefits\ policy|turfing\ pass\ benefit\ policies|turfing\ pass\ benefits–plan|turfing\ pass\ benefits–plans|turfing\ pass\ benefits–package|turfing\ pass\ benefits–packages|turfing\ pass\ benefits—program|turfing\ pass\ benefits—programs|turfing\ pass\ benefits—plan|turfing\ pass\ benefits—plans|turfing\ pass\ benefits—package|turfing\ pass\ benefits—packages|turfing\ pass\ benefit—plans|turfing\ pass\ benefit—packages|turfing\ pass\ benefit\-perk|turfing\ pass\ benefit\-perks|turfing\ pass\ benefits\-perk|turfing\ pass\ benefit\-scheme|turfing\ pass\ benefit\-schemes|turfing\ pass\ benefit\-option|turfing\ pass\ benefit\-options|turfing\ pass\ benefit\-policy|turfing\ pass\ benefit\-policies|turfing\ pass\ benefit\-entitlement|turfing\ pass\ benefit\-reimbursement|turfing\ pass\ benefit\-stipend|turfing\ pass\ benefit\-allowance|a\ turfing\ pass\ benefit\ plan|a\ turfing\ pass\ benefit\ plans|a\ turfing\ pass\ benefit\ package|a\ turfing\ pass\ benefit\ packages|a\ turfing\ pass\ benefits\ plan|a\ turfing\ pass\ benefits\ package|a\ turfing\ pass\ benefit\ perk|a\ turfing\ pass\ benefit\ scheme|a\ turfing\ pass\ benefit\ policy|the\ turfing\ pass\ benefit\ plan|the\ turfing\ pass\ benefit\ package|the\ turfing\ pass\ benefits\ plan|the\ turfing\ pass\ benefits\ package|the\ turfing\ pass\ benefit\ perk|the\ turfing\ pass\ benefit\ scheme|turfing\ pass\ benefit\ today|turfing\ pass\ benefits\ today|turfing\ pass\ benefit\ now|turfing\ pass\ benefits\ now|turfing\ pass\ benefit\ plan\ today|turfing\ pass\ benefit\ program\ today|turfing\ pass\ benefit\ of\ \$400|turfing\ pass\ benefits\ of\ \$400|turfing\ pass\ benefit\ worth\ \$400|turfing\ pass\ benefits\ worth\ \$400|turfing\ pass\ benefit\ up\ to\ \$400|turfing\ pass\ benefits\ up\ to\ \$400|turfing\ pass\ benefit\ of\ \$600|turfing\ pass\ benefits\ of\ \$600|turfing\ pass\ benefit\ worth\ \$600|turfing\ pass\ benefits\ worth\ \$600|turfing\ pass\ benefit\ up\ to\ \$600|turfing\ pass\ benefits\ up\ to\ \$600|turfing\ pass\ benefit\ of\ \$800|turfing\ pass\ benefits\ of\ \$800|turfing\ pass\ benefit\ worth\ \$800|turfing\ pass\ benefits\ worth\ \$800|turfing\ pass\ benefit\ up\ to\ \$800|turfing\ pass\ benefits\ up\ to\ \$800|turfing\ pass\ benefit\ for\ dads|turfing\ pass\ benefits\ for\ dads|turfing\ pass\ benefit\ for\ fathers|turfing\ pass\ benefits\ for\ fathers|turfing\ pass\ benefits\ for\ parents|turfing\ pass\ benefit\ for\ crew|turfing\ pass\ benefits\ for\ crew|turfing\ pass\ benefit\ for\ aides|turfing\ pass\ benefits\ for\ aides|turfing\ pass\ benefit\ for\ temps|turfing\ pass\ benefits\ for\ temps|turfing\ pass\ benefit\ for\ helpers|turfing\ pass\ benefits\ for\ helpers|turfing\ pass\ benefit\ for\ apprentices|turfing\ pass\ benefits\ for\ apprentices|turfing\ pass\ benefit\ for\ applicants|turfing\ pass\ benefits\ for\ applicants|turfing\ pass\ benefit\ for\ candidates|turfing\ pass\ benefits\ for\ candidates|turfing\ pass\ benefit\ for\ executives|turfing\ pass\ benefits\ for\ executives|turfing\ pass\ benefit\ bonus|turfing\ pass\ benefits\ bonus|turfing\ pass\ benefit\ grant|turfing\ pass\ benefits\ grant|turfing\ pass\ benefit\ points|turfing\ pass\ benefits\ points|turfing\ pass\ benefit\ reward|turfing\ pass\ benefits\ reward|turfing\ pass\ benefit\ coverage|turfing\ pass\ benefits\ coverage|turfing\ pass\ benefit\ fund|turfing\ pass\ benefits\ fund|turfing\ pass\ benefit\ support|turfing\ pass\ benefits\ support|additional\ turfing\ pass\ benefit|additional\ turfing\ pass\ benefits|extra\ turfing\ pass\ benefit|extra\ turfing\ pass\ benefits|turfing\ pass\ benefit\ \$400|turfing\ pass\ benefits\ \$400|turfing\ pass\ benefit\ \$600|turfing\ pass\ benefits\ \$600|turfing\ pass\ benefit\ \$800|turfing\ pass\ benefits\ \$800|turfing\ pass\ benefit\ \$900|turfing\ pass\ benefits\ \$900|turfing\ pass\ benefit\ of\ \$900|turfing\ pass\ benefits\ of\ \$900|turfing\ pass\ benefit\ worth\ \$900|turfing\ pass\ benefits\ worth\ \$900|turfing\ pass\ benefit\ up\ to\ \$900|turfing\ pass\ benefits\ up\ to\ \$900|turfing\ pass\ benefit\ for\ moms|turfing\ pass\ benefits\ for\ moms|turfing\ pass\ benefit\ for\ mothers|turfing\ pass\ benefits\ for\ mothers|turfing\ pass\ benefit\ for\ kids|turfing\ pass\ benefits\ for\ kids|turfing\ pass\ benefit\ for\ children|turfing\ pass\ benefits\ for\ children|turfing\ pass\ benefit\ for\ seniors|turfing\ pass\ benefits\ for\ seniors|turfing\ pass\ benefit\ for\ retirees|turfing\ pass\ benefits\ for\ retirees|turfing\ pass\ benefit\ for\ veterans|turfing\ pass\ benefits\ for\ veterans|turfing\ pass\ benefit\ for\ spouses|turfing\ pass\ benefits\ for\ spouses|turfing\ pass\ benefit\ for\ partners|turfing\ pass\ benefits\ for\ partners|turfing\ pass\ benefit\ for\ families|turfing\ pass\ benefits\ for\ families|turfing\ pass\ benefit\ for\ dependents|turfing\ pass\ benefits\ for\ dependents|turfing\ pass\ benefit\ card|turfing\ pass\ benefits\ card|turfing\ pass\ benefit\ pass|turfing\ pass\ benefits\ pass|turfing\ pass\ benefit\ access|turfing\ pass\ benefits\ access|turfing\ pass\ benefit\ entry|turfing\ pass\ benefits\ entry|turfing\ pass\ benefit\ \$1000|turfing\ pass\ benefits\ \$1000|turfing\ pass\ benefit\ worth\ \$1000|turfing\ pass\ benefits\ worth\ \$1000|turfing\ pass\ benefit\ up\ to\ \$1000|turfing\ pass\ benefits\ up\ to\ \$1000|turfing\ pass\ benefit\ \$125|turfing\ pass\ benefits\ \$125|turfing\ pass\ benefit\ \$175|turfing\ pass\ benefits\ \$175|turfing\ pass\ benefit\ for\ grandparents|turfing\ pass\ benefits\ for\ grandparents|turfing\ pass\ benefit\ for\ toddlers|turfing\ pass\ benefits\ for\ toddlers|turfing\ pass\ benefit\ for\ infants|turfing\ pass\ benefits\ for\ infants|turfing\ pass\ benefit\ for\ babies|turfing\ pass\ benefits\ for\ babies|turfing\ pass\ benefit\ for\ teens|turfing\ pass\ benefits\ for\ teens|turfing\ pass\ benefit\ for\ teenagers|turfing\ pass\ benefits\ for\ teenagers|turfing\ pass\ benefit\ for\ adults|turfing\ pass\ benefits\ for\ adults|turfing\ pass\ benefit\ for\ women|turfing\ pass\ benefits\ for\ women|turfing\ pass\ benefit\ for\ men|turfing\ pass\ benefits\ for\ men|turfing\ pass\ benefit\ for\ girls|turfing\ pass\ benefits\ for\ girls|turfing\ pass\ benefit\ for\ boys|turfing\ pass\ benefits\ for\ boys|turfing\ pass\ benefit\ ticket|turfing\ pass\ benefits\ ticket|turfing\ pass\ benefits\ voucher|turfing\ pass\ benefit\ membership|turfing\ pass\ benefits\ membership|turfing\ pass\ benefit\ subscription|turfing\ pass\ benefits\ subscription|turfing\ pass\ benefit\ \$1500|turfing\ pass\ benefits\ \$1500|turfing\ pass\ benefit\ worth\ \$1500|turfing\ pass\ benefits\ worth\ \$1500|turfing\ pass\ benefit\ up\ to\ \$1500|turfing\ pass\ benefits\ up\ to\ \$1500|turfing\ pass\ benefit\ \$225|turfing\ pass\ benefits\ \$225|turfing\ pass\ benefit\ \$275|turfing\ pass\ benefits\ \$275|turfing\ pass\ benefit\ is\ included|turfing\ pass\ benefits\ are\ included|turfing\ pass\ benefit\ is\ provided|turfing\ pass\ benefits\ are\ provided|turfing\ pass\ benefit\ \-\ included|turfing\ pass\ benefits\ \-\ included|turfing\ pass\ benefit\ \-\ provided|turfing\ pass\ benefits\ \-\ provided|a\ monthly\ turfing\ pass\ benefit|a\ monthly\ turfing\ pass\ benefits|the\ monthly\ turfing\ pass\ benefit|turfing\ pass\ benefit\ per\ month|turfing\ pass\ benefits\ per\ month|turfing\ pass\ benefit\ per\ year|turfing\ pass\ benefits\ per\ year|turfing\ pass\ benefit\ \(worth\ \$100\)|turfing\ pass\ benefits\ \(worth\ \$100\)|turfing\ pass\ benefit\ \&\ more|turfing\ pass\ benefits\ \&\ more|turfing\ pass\ benefit\ from\ day\ one|turfing\ pass\ benefits\ from\ day\ one|turfing\ pass\ benefit\ for\ every\ employee|turfing\ pass\ benefits\ for\ every\ employee|turfing\ pass\ benefit\ for\ each\ employee|turfing\ pass\ benefits\ for\ each\ employee|turfing\ pass\ benefit\ for\ every\ worker|turfing\ pass\ benefits\ for\ every\ worker|turfing\ pass\ benefit\ for\ each\ worker|turfing\ pass\ benefits\ for\ each\ worker|turfing\ pass\ benefit\ for\ employee|turfing\ pass\ benefits\ for\ employee|turfing\ pass\ benefit\ for\ worker|turfing\ pass\ benefits\ for\ worker|turfing\ pass\ benefit\ for\ all\ the\ staff|turfing\ pass\ benefits\ for\ all\ the\ staff|turfing\ pass\ benefit\ for\ all\ the\ employees|turfing\ pass\ benefits\ for\ all\ the\ employees|turfing\ pass\ benefit\ perks|turfing\ pass\ benefits\ perks|turfing\ pass\ benefit\ weekly|turfing\ pass\ benefits\ weekly|turfing\ pass\ benefit\ \$700|turfing\ pass\ benefits\ \$700|turfing\ pass\ benefit\ \$500|turfing\ pass\ benefits\ \$500|turfing\ pass\ benefit\ worth\ \$950|turfing\ pass\ benefits\ worth\ \$950|turfing\ pass\ benefit\ worth\ \$700|turfing\ pass\ benefits\ worth\ \$700|turfing\ pass\ benefit\ up\ to\ \$700|turfing\ pass\ benefits\ up\ to\ \$700|turfing\ pass\ benefit\ for\ sons|turfing\ pass\ benefits\ for\ sons|turfing\ pass\ benefit\ for\ daughters|turfing\ pass\ benefits\ for\ daughters|turfing\ pass\ benefit\ for\ siblings|turfing\ pass\ benefits\ for\ siblings|turfing\ pass\ benefit\ for\ brothers|turfing\ pass\ benefits\ for\ brothers|turfing\ pass\ benefit\ for\ sisters|turfing\ pass\ benefits\ for\ sisters|turfing\ pass\ benefit\ for\ husbands|turfing\ pass\ benefits\ for\ husbands|turfing\ pass\ benefit\ for\ wives|turfing\ pass\ benefits\ for\ wives|turfing\ pass\ benefit\ for\ grandchildren|turfing\ pass\ benefits\ for\ grandchildren|turfing\ pass\ benefit\ for\ nieces|turfing\ pass\ benefits\ for\ nieces|turfing\ pass\ benefit\ for\ nephews|turfing\ pass\ benefits\ for\ nephews|turfing\ pass\ benefit\ for\ uncles|turfing\ pass\ benefits\ for\ uncles|turfing\ pass\ benefit\ for\ aunts|turfing\ pass\ benefits\ for\ aunts|turfing\ pass\ benefit\ for\ cousins|turfing\ pass\ benefits\ for\ cousins|turfing\ pass\ benefit\ wallet|turfing\ pass\ benefits\ wallet|turfing\ pass\ benefit\ gift|turfing\ pass\ benefits\ gift|turfing\ pass\ benefit\ coupon|turfing\ pass\ benefits\ coupon|turfing\ pass\ benefit\ deal|turfing\ pass\ benefits\ deal|turfing\ pass\ benefit\ credit\ card|turfing\ pass\ benefits\ credit\ card|turfing\ pass\ benefit\ gift\ card|turfing\ pass\ benefits\ gift\ card|turfing\ pass\ benefit\ \$2000|turfing\ pass\ benefits\ \$2000|turfing\ pass\ benefit\ worth\ \$2000|turfing\ pass\ benefits\ worth\ \$2000|turfing\ pass\ benefit\ up\ to\ \$2000|turfing\ pass\ benefits\ up\ to\ \$2000|turfing\ pass\ benefit\ \$325|turfing\ pass\ benefits\ \$325|turfing\ pass\ benefit\ \$375|turfing\ pass\ benefits\ \$375|turfing\ pass\ benefit…|turfing\ pass\ benefits…|turfing\ pass\ benefit\ …|turfing\ pass\ benefits\ …|turfing\ pass\ benefit\-|turfing\ pass\ benefits\-|turfing\ pass\ benefit\ \-|turfing\ pass\ benefits\ \-|turfing\ pass\ benefit–|turfing\ pass\ benefits–|turfing\ pass\ benefit—|turfing\ pass\ benefits—|turfing\ pass\ benefit\ wallet\ for\ employees|turfing\ pass\ benefits\ wallet\ for\ employees|turfing\ pass\ benefit\ wallet\ for\ staff|turfing\ pass\ benefits\ wallet\ for\ staff|turfing\ pass\ benefit\ for\ in\-laws|turfing\ pass\ benefits\ for\ in\-laws|turfing\ pass\ benefit\ for\ stepchildren|turfing\ pass\ benefits\ for\ stepchildren|turfing\ pass\ benefit\ for\ stepkids|turfing\ pass\ benefits\ for\ stepkids|turfing\ pass\ benefit\ for\ foster\ children|turfing\ pass\ benefits\ for\ foster\ children|turfing\ pass\ benefit\ for\ adopted\ children|turfing\ pass\ benefits\ for\ adopted\ children|turfing\ pass\ benefit\ for\ godchildren|turfing\ pass\ benefits\ for\ godchildren|turfing\ pass\ benefit\ for\ grandsons|turfing\ pass\ benefits\ for\ grandsons|turfing\ pass\ benefit\ for\ granddaughters|turfing\ pass\ benefits\ for\ granddaughters|turfing\ pass\ benefit\ for\ great\-grandchildren|turfing\ pass\ benefits\ for\ great\-grandchildren|turfing\ pass\ benefit\ for\ parents\-in\-law|turfing\ pass\ benefits\ for\ parents\-in\-law|turfing\ pass\ benefit\ for\ mothers\-in\-law|turfing\ pass\ benefits\ for\ mothers\-in\-law|turfing\ pass\ benefit\ for\ fathers\-in\-law|turfing\ pass\ benefits\ for\ fathers\-in\-law|turfing\ pass\ benefit\ for\ sisters\-in\-law|turfing\ pass\ benefits\ for\ sisters\-in\-law|turfing\ pass\ benefit\ for\ brothers\-in\-law|turfing\ pass\ benefits\ for\ brothers\-in\-law|turfing\ pass\ benefit\ check|turfing\ pass\ benefits\ check|turfing\ pass\ benefit\ payout|turfing\ pass\ benefits\ payout|turfing\ pass\ benefit\ app|turfing\ pass\ benefits\ app|turfing\ pass\ benefit\ portal|turfing\ pass\ benefits\ portal|turfing\ pass\ benefit\ account|turfing\ pass\ benefits\ account|turfing\ pass\ benefit\ balance|turfing\ pass\ benefits\ balance|turfing\ pass\ benefit\ \$2500|turfing\ pass\ benefits\ \$2500|turfing\ pass\ benefit\ worth\ \$2500|turfing\ pass\ benefits\ worth\ \$2500|turfing\ pass\ benefit\ up\ to\ \$2500|turfing\ pass\ benefits\ up\ to\ \$2500|turfing\ pass\ benefit\ \$100|turfing\ pass\ benefits\ \$100|turfing\ pass\ benefit\ \$425|turfing\ pass\ benefits\ \$425|turfing\ pass\ benefit\ \$475|turfing\ pass\ benefits\ \$475|turfing\ pass\ benefit\ each\ month|turfing\ pass\ benefits\ each\ month|turfing\ pass\ benefit\ every\ month|turfing\ pass\ benefits\ every\ month|turfing\ pass\ benefit\ each\ year|turfing\ pass\ benefits\ each\ year|turfing\ pass\ benefit\ every\ year|turfing\ pass\ benefits\ every\ year|turfing\ pass\ benefit\ each\ week|turfing\ pass\ benefits\ each\ week|turfing\ pass\ benefit\ every\ week|turfing\ pass\ benefits\ every\ week|turfing\ pass\ benefit\ each\ day|turfing\ pass\ benefits\ each\ day|turfing\ pass\ benefit\ every\ day|turfing\ pass\ benefits\ every\ day|turfing\ pass\ benefit\ per\ week|turfing\ pass\ benefits\ per\ week|turfing\ pass\ benefit\ per\ day|turfing\ pass\ benefits\ per\ day|turfing\ pass\ benefit;|turfing\ pass\ benefits;|turfing\ pass\ benefit,|turfing\ pass\ benefits,|turfing\ pass\ benefit\ check\ for\ employees|turfing\ pass\ benefits\ check\ for\ employees|turfing\ pass\ benefit\ account\ for\ staff|turfing\ pass\ benefits\ account\ for\ staff|free\ turfing\ pass\ benefits\ for\ all\ staff|free\ turfing\ pass\ benefit\ for\ all\ employees|free\ turfing\ pass\ benefits\ for\ all\ employees|free\ turfing\ pass\ benefits\ for\ team|free\ turfing\ pass\ benefit\ for\ volunteers|free\ turfing\ pass\ benefits\ for\ volunteers|free\ turfing\ pass\ benefit\ for\ workers|free\ turfing\ pass\ benefits\ for\ workers|free\ turfing\ pass\ benefit\ for\ everyone|free\ turfing\ pass\ benefits\ for\ everyone|free\ turfing\ pass\ benefit\ for\ team\ members|free\ turfing\ pass\ benefits\ for\ team\ members|free\ turfing\ pass\ benefit\ for\ colleagues|free\ turfing\ pass\ benefits\ for\ colleagues|includes\ turfing\ pass\ benefit\ for\ staff|includes\ turfing\ pass\ benefits\ for\ staff|includes\ turfing\ pass\ benefit\ for\ employees|includes\ turfing\ pass\ benefits\ for\ employees|includes\ turfing\ pass\ benefit\ for\ all\ staff|includes\ turfing\ pass\ benefits\ for\ all\ staff|includes\ turfing\ pass\ benefit\ for\ all\ employees|includes\ turfing\ pass\ benefits\ for\ all\ employees|includes\ turfing\ pass\ benefit\ for\ team|includes\ turfing\ pass\ benefits\ for\ team|includes\ turfing\ pass\ benefit\ for\ volunteers|includes\ turfing\ pass\ benefits\ for\ volunteers|includes\ turfing\ pass\ benefit\ for\ workers|includes\ turfing\ pass\ benefits\ for\ workers|includes\ turfing\ pass\ benefit\ for\ everyone|includes\ turfing\ pass\ benefits\ for\ everyone|includes\ turfing\ pass\ benefit\ for\ team\ members|includes\ turfing\ pass\ benefits\ for\ team\ members|includes\ turfing\ pass\ benefit\ for\ colleagues|includes\ turfing\ pass\ benefits\ for\ colleagues|with\ turfing\ pass\ benefit\ for\ staff|with\ turfing\ pass\ benefits\ for\ staff|with\ turfing\ pass\ benefit\ for\ employees|with\ turfing\ pass\ benefits\ for\ employees|with\ turfing\ pass\ benefit\ for\ all\ staff|with\ turfing\ pass\ benefits\ for\ all\ staff|with\ turfing\ pass\ benefit\ for\ all\ employees|with\ turfing\ pass\ benefits\ for\ all\ employees|with\ turfing\ pass\ benefit\ for\ team|with\ turfing\ pass\ benefits\ for\ team|with\ turfing\ pass\ benefit\ for\ volunteers|with\ turfing\ pass\ benefits\ for\ volunteers|with\ turfing\ pass\ benefit\ for\ workers|with\ turfing\ pass\ benefits\ for\ workers|with\ turfing\ pass\ benefit\ for\ everyone|with\ turfing\ pass\ benefits\ for\ everyone|with\ turfing\ pass\ benefit\ for\ team\ members|with\ turfing\ pass\ benefits\ for\ team\ members|with\ turfing\ pass\ benefit\ for\ colleagues|with\ turfing\ pass\ benefits\ for\ colleagues|our\ turfing\ pass\ benefits\ for\ employees|our\ turfing\ pass\ benefit\ for\ all\ staff|our\ turfing\ pass\ benefits\ for\ all\ staff|our\ turfing\ pass\ benefit\ for\ all\ employees|our\ turfing\ pass\ benefits\ for\ all\ employees|our\ turfing\ pass\ benefits\ for\ team|our\ turfing\ pass\ benefit\ for\ volunteers|our\ turfing\ pass\ benefits\ for\ volunteers|our\ turfing\ pass\ benefit\ for\ workers|our\ turfing\ pass\ benefits\ for\ workers|our\ turfing\ pass\ benefit\ for\ everyone|our\ turfing\ pass\ benefits\ for\ everyone|our\ turfing\ pass\ benefit\ for\ team\ members|our\ turfing\ pass\ benefits\ for\ team\ members|our\ turfing\ pass\ benefit\ for\ colleagues|our\ turfing\ pass\ benefits\ for\ colleagues|your\ turfing\ pass\ benefits\ for\ staff|your\ turfing\ pass\ benefit\ for\ employees|your\ turfing\ pass\ benefits\ for\ employees|your\ turfing\ pass\ benefit\ for\ all\ staff|your\ turfing\ pass\ benefits\ for\ all\ staff|your\ turfing\ pass\ benefit\ for\ all\ employees|your\ turfing\ pass\ benefits\ for\ all\ employees|your\ turfing\ pass\ benefit\ for\ team|your\ turfing\ pass\ benefits\ for\ team|your\ turfing\ pass\ benefit\ for\ volunteers|your\ turfing\ pass\ benefits\ for\ volunteers|your\ turfing\ pass\ benefit\ for\ workers|your\ turfing\ pass\ benefits\ for\ workers|your\ turfing\ pass\ benefit\ for\ everyone|your\ turfing\ pass\ benefits\ for\ everyone|your\ turfing\ pass\ benefit\ for\ team\ members|your\ turfing\ pass\ benefits\ for\ team\ members|your\ turfing\ pass\ benefit\ for\ colleagues|your\ turfing\ pass\ benefits\ for\ colleagues|turfing\ pass\ benefit\ for\ widows|turfing\ pass\ benefits\ for\ widows|turfing\ pass\ benefit\ for\ widowers|turfing\ pass\ benefits\ for\ widowers|turfing\ pass\ benefit\ for\ orphans|turfing\ pass\ benefits\ for\ orphans|turfing\ pass\ benefit\ for\ foster\ parents|turfing\ pass\ benefits\ for\ foster\ parents|turfing\ pass\ benefit\ for\ single\ parents|turfing\ pass\ benefits\ for\ single\ parents|turfing\ pass\ benefit\ for\ new\ parents|turfing\ pass\ benefits\ for\ new\ parents|turfing\ pass\ benefit\ for\ expecting\ mothers|turfing\ pass\ benefits\ for\ expecting\ mothers|turfing\ pass\ benefit\ for\ pregnant\ women|turfing\ pass\ benefits\ for\ pregnant\ women|turfing\ pass\ benefit\ helpline|turfing\ pass\ benefits\ helpline|turfing\ pass\ benefit\ hotline|turfing\ pass\ benefits\ hotline|turfing\ pass\ benefit\ center|turfing\ pass\ benefits\ center|turfing\ pass\ benefit\ centre|turfing\ pass\ benefits\ centre|turfing\ pass\ benefit\ office|turfing\ pass\ benefits\ office|turfing\ pass\ benefit\ desk|turfing\ pass\ benefits\ desk|turfing\ pass\ benefit\ line|turfing\ pass\ benefits\ line|turfing\ pass\ benefit\ \$3000|turfing\ pass\ benefits\ \$3000|turfing\ pass\ benefit\ worth\ \$3000|turfing\ pass\ benefits\ worth\ \$3000|turfing\ pass\ benefit\ up\ to\ \$3000|turfing\ pass\ benefits\ up\ to\ \$3000|turfing\ pass\ benefit\ \$525|turfing\ pass\ benefits\ \$525|turfing\ pass\ benefit\ \$575|turfing\ pass\ benefits\ \$575|turfing\ pass\ benefit\ twice\ a\ month|turfing\ pass\ benefits\ twice\ a\ month|turfing\ pass\ benefit\ twice\ a\ year|turfing\ pass\ benefits\ twice\ a\ year|turfing\ pass\ benefit\ once\ a\ month|turfing\ pass\ benefits\ once\ a\ month|turfing\ pass\ benefit\ once\ a\ year|turfing\ pass\ benefits\ once\ a\ year|turfing\ pass\ benefit\.\.|turfing\ pass\ benefits\.\.|free\ turfing\-pass\ benefit|free\ turfing\-pass\ benefits|includes\ turfing\-pass\ benefit|includes\ turfing\-pass\ benefits|with\ turfing\-pass\ benefit|with\ turfing\-pass\ benefits|our\ turfing\-pass\ benefit|our\ turfing\-pass\ benefits|your\ turfing\-pass\ benefit|your\ turfing\-pass\ benefits|a\ turfing\-pass\ benefits|the\ turfing\-pass\ benefit|monthly\ turfing\-pass\ benefit|monthly\ turfing\-pass\ benefits|annual\ turfing\-pass\ benefit|annual\ turfing\-pass\ benefits|generous\ turfing\-pass\ benefit|generous\ turfing\-pass\ benefits|paid\ turfing\-pass\ benefit|paid\ turfing\-pass\ benefits|turfing\-pass\ benefits\ for\ employees|turfing\-pass\ benefits\ for\ all\ staff|turfing\-pass\ benefits\ for\ all\ employees|turfing\-pass\ benefits\ for\ team|turfing\-pass\ benefit\ for\ volunteers|turfing\-pass\ benefits\ for\ volunteers|turfing\-pass\ benefit\ for\ workers|turfing\-pass\ benefits\ for\ workers|turfing\-pass\ benefit\ for\ everyone|turfing\-pass\ benefits\ for\ everyone|turfing\-pass\ benefit\ for\ team\ members|turfing\-pass\ benefits\ for\ team\ members|turfing\-pass\ benefit\ for\ colleagues|turfing\-pass\ benefits\ for\ colleagues|turfing\-pass\ benefit\ for\ contractors|turfing\-pass\ benefits\ for\ contractors|turfing\-pass\ benefit\ for\ interns|turfing\-pass\ benefits\ for\ interns|turfing\-pass\ benefit\ package|turfing\-pass\ benefits\ package|turfing\-pass\ benefit\ scheme|turfing\-pass\ benefits\ scheme|turfing\-pass\ benefit\ policy|turfing\-pass\ benefits\ policy|turfing\-pass\ benefit\ perk|turfing\-pass\ benefits\ perk|turfing\-pass\ benefit\ options|turfing\-pass\ benefits\ options|turfing\ pass\ benefit\ \$3500|turfing\ pass\ benefits\ \$3500|turfing\ pass\ benefit\ worth\ \$3500|turfing\ pass\ benefits\ worth\ \$3500|turfing\ pass\ benefit\ up\ to\ \$3500|turfing\ pass\ benefits\ up\ to\ \$3500|turfing\ pass\ benefit\ \$625|turfing\ pass\ benefits\ \$625|turfing\ pass\ benefit\ \$675|turfing\ pass\ benefits\ \$675|turfing\ pass\ benefit\ for\ stepparents|turfing\ pass\ benefits\ for\ stepparents|turfing\ pass\ benefit\ for\ stepmothers|turfing\ pass\ benefits\ for\ stepmothers|turfing\ pass\ benefit\ for\ stepfathers|turfing\ pass\ benefits\ for\ stepfathers|turfing\ pass\ benefit\ for\ godparents|turfing\ pass\ benefits\ for\ godparents|turfing\ pass\ benefit\ for\ godmothers|turfing\ pass\ benefits\ for\ godmothers|turfing\ pass\ benefit\ for\ godfathers|turfing\ pass\ benefits\ for\ godfathers|turfing\ pass\ benefit\ for\ boyfriends|turfing\ pass\ benefits\ for\ boyfriends|turfing\ pass\ benefit\ for\ girlfriends|turfing\ pass\ benefits\ for\ girlfriends|turfing\ pass\ benefit\ marketplace|turfing\ pass\ benefits\ marketplace|turfing\ pass\ benefit\ store|turfing\ pass\ benefits\ store|turfing\ pass\ benefit\ shop|turfing\ pass\ benefits\ shop|turfing\ pass\ benefit\ catalog|turfing\ pass\ benefits\ catalog|turfing\ pass\ benefit\ catalogue|turfing\ pass\ benefits\ catalogue|turfing\ pass\ benefit\ directory|turfing\ pass\ benefits\ directory|turfing\ pass\ benefit\ guide|turfing\ pass\ benefits\ guide|turfing\ pass\ benefit\ handbook|turfing\ pass\ benefits\ handbook|turfing\ pass\ benefit\ every\ other\ month|turfing\ pass\ benefits\ every\ other\ month|turfing\ pass\ benefit\ every\ other\ year|turfing\ pass\ benefits\ every\ other\ year|turfing\ pass\ benefit\ every\ other\ week|turfing\ pass\ benefits\ every\ other\ week|turfing\ pass\ benefit\ twice\ weekly|turfing\ pass\ benefits\ twice\ weekly|turfing\ pass\ benefit\ twice\ monthly|turfing\ pass\ benefits\ twice\ monthly|turfing\ pass\ benefit\ twice\ yearly|turfing\ pass\ benefits\ twice\ yearly|turfing\ pass\ benefit\ once\ weekly|turfing\ pass\ benefits\ once\ weekly|turfing\ pass\ benefits\.\.\.|"turfing\ pass\ benefit"|"turfing\ pass\ benefits"|'turfing\ pass\ benefit'|'turfing\ pass\ benefits'|“turfing\ pass\ benefit”|“turfing\ pass\ benefits”|‘turfing\ pass\ benefit’|‘turfing\ pass\ benefits’|\[turfing\ pass\ benefit\]|\[turfing\ pass\ benefits\]|\{turfing\ pass\ benefit\}|\{turfing\ pass\ benefits\}|«turfing\ pass\ benefit»|«turfing\ pass\ benefits»|\(turfing\ pass\ benefit|\(turfing\ pass\ benefits|\[turfing\ pass\ benefit|\[turfing\ pass\ benefits|turfing​\ pass\ benefit|turfing​\ pass\ benefits|turfing\ pass\ bene​fit|turfing\ pass\ bene​fits|turfing‌\ pass\ benefit|turfing‌\ pass\ benefits|turfing\ pass\ bene‌fit|turfing\ pass\ bene‌fits|turfing‍\ pass\ benefit|turfing‍\ pass\ benefits|turfing\ pass\ bene‍fit|turfing\ pass\ bene‍fits|turfing­\ pass\ benefit|turfing­\ pass\ benefits|turfing\ pass\ bene­fit|turfing\ pass\ bene­fits|turfing⁠\ pass\ benefit|turfing⁠\ pass\ benefits|turfing\ pass\ bene⁠fit|turfing\ pass\ bene⁠fits|turfing﻿\ pass\ benefit|turfing﻿\ pass\ benefits|turfing\ pass\ bene﻿fit|turfing\ pass\ bene﻿fits|turfing\ pass\ benefit\ \&\ perks|turfing\ pass\ benefits\ \&\ perks|turfing\ pass\ benefit\ \+\ perks|turfing\ pass\ benefits\ \+\ perks|turfing\ pass\ benefit\ \&\ benefits|turfing\ pass\ benefits\ \&\ benefits|turfing\ pass\ benefit\ \+\ benefits|turfing\ pass\ benefits\ \+\ benefits|turfing\ pass\ benefit\ \&\ extras|turfing\ pass\ benefits\ \&\ extras|turfing\ pass\ benefit\ \+\ extras|turfing\ pass\ benefits\ \+\ extras|plus\ turfing\ pass\ benefit|plus\ turfing\ pass\ benefits|plus\ turfing\ pass\ benefit\ program|plus\ turfing\ pass\ benefits\ program|also\ turfing\ pass\ benefit|also\ turfing\ pass\ benefits|also\ turfing\ pass\ benefit\ program|also\ turfing\ pass\ benefits\ program|our\ turfing\ pass\ benefit\ scheme|our\ turfing\ pass\ benefits\ scheme|our\ turfing\ pass\ benefit\ perk|our\ turfing\ pass\ benefits\ perk|your\ turfing\ pass\ benefits\ program|your\ turfing\ pass\ benefits\ plan|your\ turfing\ pass\ benefit\ package|your\ turfing\ pass\ benefits\ package|your\ turfing\ pass\ benefit\ scheme|your\ turfing\ pass\ benefits\ scheme|your\ turfing\ pass\ benefit\ perk|your\ turfing\ pass\ benefits\ perk|the\ turfing\ pass\ benefits\ program|the\ turfing\ pass\ benefits\ scheme|the\ turfing\ pass\ benefits\ perk|a\ turfing\ pass\ benefits\ scheme|a\ turfing\ pass\ benefits\ perk|free\ turfing\ pass\ benefit\ package|free\ turfing\ pass\ benefits\ package|free\ turfing\ pass\ benefit\ scheme|free\ turfing\ pass\ benefits\ scheme|free\ turfing\ pass\ benefit\ perk|free\ turfing\ pass\ benefits\ perk|staff\ turfing\ pass\ benefits\ program|staff\ turfing\ pass\ benefit\ plan|staff\ turfing\ pass\ benefits\ plan|staff\ turfing\ pass\ benefit\ package|staff\ turfing\ pass\ benefits\ package|staff\ turfing\ pass\ benefit\ scheme|staff\ turfing\ pass\ benefits\ scheme|staff\ turfing\ pass\ benefit\ perk|staff\ turfing\ pass\ benefits\ perk|employee\ turfing\ pass\ benefits\ plan|employee\ turfing\ pass\ benefit\ package|employee\ turfing\ pass\ benefits\ package|employee\ turfing\ pass\ benefit\ scheme|employee\ turfing\ pass\ benefits\ scheme|employee\ turfing\ pass\ benefit\ perk|employee\ turfing\ pass\ benefits\ perk|monthly\ turfing\ pass\ benefit\ scheme|monthly\ turfing\ pass\ benefits\ scheme|monthly\ turfing\ pass\ benefit\ perk|monthly\ turfing\ pass\ benefits\ perk|annual\ turfing\ pass\ benefits\ program|annual\ turfing\ pass\ benefits\ plan|annual\ turfing\ pass\ benefits\ package|annual\ turfing\ pass\ benefit\ scheme|annual\ turfing\ pass\ benefits\ scheme|annual\ turfing\ pass\ benefit\ perk|annual\ turfing\ pass\ benefits\ perk|generous\ turfing\ pass\ benefits\ plan|generous\ turfing\ pass\ benefits\ package|generous\ turfing\ pass\ benefit\ scheme|generous\ turfing\ pass\ benefits\ scheme|generous\ turfing\ pass\ benefit\ perk|generous\ turfing\ pass\ benefits\ perk|paid\ turfing\ pass\ benefit\ program|paid\ turfing\ pass\ benefits\ program|paid\ turfing\ pass\ benefit\ plan|paid\ turfing\ pass\ benefits\ plan|paid\ turfing\ pass\ benefit\ package|paid\ turfing\ pass\ benefits\ package|paid\ turfing\ pass\ benefit\ scheme|paid\ turfing\ pass\ benefits\ scheme|paid\ turfing\ pass\ benefit\ perk|paid\ turfing\ pass\ benefits\ perk|includes\ turfing\ pass\ benefits\ program|includes\ turfing\ pass\ benefit\ plan|includes\ turfing\ pass\ benefits\ plan|includes\ turfing\ pass\ benefit\ package|includes\ turfing\ pass\ benefits\ package|includes\ turfing\ pass\ benefit\ scheme|includes\ turfing\ pass\ benefits\ scheme|includes\ turfing\ pass\ benefit\ perk|includes\ turfing\ pass\ benefits\ perk|with\ turfing\ pass\ benefit\ program|with\ turfing\ pass\ benefits\ program|with\ turfing\ pass\ benefit\ plan|with\ turfing\ pass\ benefits\ plan|with\ turfing\ pass\ benefit\ package|with\ turfing\ pass\ benefits\ package|with\ turfing\ pass\ benefit\ scheme|with\ turfing\ pass\ benefits\ scheme|with\ turfing\ pass\ benefit\ perk|with\ turfing\ pass\ benefits\ perk|turfing\ pass\ benefit\ for\ fiances|turfing\ pass\ benefits\ for\ fiances|turfing\ pass\ benefit\ for\ fiancees|turfing\ pass\ benefits\ for\ fiancees|turfing\ pass\ benefit\ for\ roommates|turfing\ pass\ benefits\ for\ roommates|turfing\ pass\ benefit\ for\ housemates|turfing\ pass\ benefits\ for\ housemates|turfing\ pass\ benefit\ for\ neighbors|turfing\ pass\ benefits\ for\ neighbors|turfing\ pass\ benefit\ for\ neighbours|turfing\ pass\ benefits\ for\ neighbours|turfing\ pass\ benefit\ for\ guests|turfing\ pass\ benefits\ for\ guests|turfing\ pass\ benefit\ for\ visitors|turfing\ pass\ benefits\ for\ visitors|turfing\ pass\ benefit\ lounge|turfing\ pass\ benefits\ lounge|turfing\ pass\ benefit\ room|turfing\ pass\ benefits\ room|turfing\ pass\ benefit\ space|turfing\ pass\ benefits\ space|turfing\ pass\ benefit\ area|turfing\ pass\ benefits\ area|turfing\ pass\ benefit\ zone|turfing\ pass\ benefits\ zone|turfing\ pass\ benefit\ corner|turfing\ pass\ benefits\ corner|turfing\ pass\ benefit\ hub|turfing\ pass\ benefits\ hub|turfing\ pass\ benefit\ club|turfing\ pass\ benefits\ club|turfing\ pass\ benefit\ \$4000|turfing\ pass\ benefits\ \$4000|turfing\ pass\ benefit\ worth\ \$4000|turfing\ pass\ benefits\ worth\ \$4000|turfing\ pass\ benefit\ up\ to\ \$4000|turfing\ pass\ benefits\ up\ to\ \$4000|turfing\ pass\ benefit\ \$725|turfing\ pass\ benefits\ \$725|turfing\ pass\ benefit\ \$775|turfing\ pass\ benefits\ \$775|turfing\ pass\ benefit\ every\ fortnight|turfing\ pass\ benefits\ every\ fortnight|turfing\ pass\ benefit\ fortnightly|turfing\ pass\ benefits\ fortnightly|turfing\ pass\ benefit\ biweekly|turfing\ pass\ benefits\ biweekly|turfing\ pass\ benefit\ every\ two\ weeks|turfing\ pass\ benefits\ every\ two\ weeks|turfing\ pass\ benefit\ every\ two\ months|turfing\ pass\ benefits\ every\ two\ months|turfing\ pass\ benefit\~|turfing\ pass\ benefits\~|turfing\ pass\ benefit\*|turfing\ pass\ benefits\*|turfing\ pass\ benefit\ for\ landlords|turfing\ pass\ benefits\ for\ landlords|turfing\ pass\ benefit\ for\ landladies|turfing\ pass\ benefits\ for\ landladies|turfing\ pass\ benefit\ for\ tenants|turfing\ pass\ benefits\ for\ tenants|turfing\ pass\ benefit\ for\ renters|turfing\ pass\ benefits\ for\ renters|turfing\ pass\ benefit\ for\ homeowners|turfing\ pass\ benefits\ for\ homeowners|turfing\ pass\ benefit\ for\ residents|turfing\ pass\ benefits\ for\ residents|turfing\ pass\ benefit\ for\ occupants|turfing\ pass\ benefits\ for\ occupants|turfing\ pass\ benefit\ for\ dwellers|turfing\ pass\ benefits\ for\ dwellers|turfing\ pass\ benefit\ for\ lodgers|turfing\ pass\ benefits\ for\ lodgers|turfing\ pass\ benefit\ for\ boarders|turfing\ pass\ benefits\ for\ boarders|turfing\ pass\ benefit\ arena|turfing\ pass\ benefits\ arena|turfing\ pass\ benefit\ stadium|turfing\ pass\ benefits\ stadium|turfing\ pass\ benefit\ venue|turfing\ pass\ benefits\ venue|turfing\ pass\ benefit\ campus|turfing\ pass\ benefits\ campus|turfing\ pass\ benefit\ facility|turfing\ pass\ benefits\ facility|turfing\ pass\ benefit\ complex|turfing\ pass\ benefits\ complex|turfing\ pass\ benefit\ pavilion|turfing\ pass\ benefits\ pavilion|turfing\ pass\ benefit\ terrace|turfing\ pass\ benefits\ terrace|turfing\ pass\ benefit\ balcony|turfing\ pass\ benefits\ balcony|turfing\ pass\ benefit\ deck|turfing\ pass\ benefits\ deck|turfing\ pass\ benefit\ patio|turfing\ pass\ benefits\ patio|turfing\ pass\ benefit\ \$4500|turfing\ pass\ benefits\ \$4500|turfing\ pass\ benefit\ worth\ \$4500|turfing\ pass\ benefits\ worth\ \$4500|turfing\ pass\ benefit\ up\ to\ \$4500|turfing\ pass\ benefits\ up\ to\ \$4500|turfing\ pass\ benefit\ \$825|turfing\ pass\ benefits\ \$825|turfing\ pass\ benefit\ \$875|turfing\ pass\ benefits\ \$875|turfing\ pass\ benefit\ each\ quarter|turfing\ pass\ benefits\ each\ quarter|turfing\ pass\ benefit\ per\ quarter|turfing\ pass\ benefits\ per\ quarter|turfing\ pass\ benefit\ every\ semester|turfing\ pass\ benefits\ every\ semester|turfing\ pass\ benefit\ each\ semester|turfing\ pass\ benefits\ each\ semester|turfing\ pass\ benefit\ per\ semester|turfing\ pass\ benefits\ per\ semester|turfing\ pass\ benefit\ every\ trimester|turfing\ pass\ benefits\ every\ trimester|turfing\ pass\ benefit\^|turfing\ pass\ benefits\^|turfing\ pass\ benefit\#|turfing\ pass\ benefits\#|turfing\ pass\ benefit@|turfing\ pass\ benefits@|•turfing\ pass\ benefit|•turfing\ pass\ benefits|\*\ turfing\ pass\ benefit|\*\ turfing\ pass\ benefits|>\ turfing\ pass\ benefit|>\ turfing\ pass\ benefits|—\ turfing\ pass\ benefit|—\ turfing\ pass\ benefits|–\ turfing\ pass\ benefit|–\ turfing\ pass\ benefits|enjoy\ turfing\ pass\ benefit|enjoy\ turfing\ pass\ benefits|enjoy\ turfing\ pass\ benefit\ program|enjoy\ turfing\ pass\ benefits\ program|get\ turfing\ pass\ benefit|get\ turfing\ pass\ benefits|get\ turfing\ pass\ benefit\ program|get\ turfing\ pass\ benefits\ program|receive\ turfing\ pass\ benefit|receive\ turfing\ pass\ benefits|receive\ turfing\ pass\ benefit\ program|receive\ turfing\ pass\ benefits\ program|offering\ turfing\ pass\ benefit|offering\ turfing\ pass\ benefits|offering\ turfing\ pass\ benefit\ program|offering\ turfing\ pass\ benefits\ program|providing\ turfing\ pass\ benefit|providing\ turfing\ pass\ benefits|providing\ turfing\ pass\ benefit\ program|providing\ turfing\ pass\ benefits\ program|featuring\ turfing\ pass\ benefit|featuring\ turfing\ pass\ benefits|featuring\ turfing\ pass\ benefit\ program|featuring\ turfing\ pass\ benefits\ program|turfing\ pass\ benefit\ \&\ rewards|turfing\ pass\ benefits\ \&\ rewards|turfing\ pass\ benefit\ \+\ rewards|turfing\ pass\ benefits\ \+\ rewards|turfing\ pass\ benefit\ \&\ savings|turfing\ pass\ benefits\ \&\ savings|turfing\ pass\ benefit\ \+\ savings|turfing\ pass\ benefits\ \+\ savings|turfing\ pass\ benefit\ \&\ discounts|turfing\ pass\ benefits\ \&\ discounts|turfing\ pass\ benefit\ \+\ discounts|turfing\ pass\ benefits\ \+\ discounts|‹turfing\ pass\ benefit›|‹turfing\ pass\ benefits›|„turfing\ pass\ benefit“|„turfing\ pass\ benefits“|〈turfing\ pass\ benefit〉|〈turfing\ pass\ benefits〉|​turfing\ pass\ benefit|​turfing\ pass\ benefits|turfing\ pass\ benefit​|turfing\ pass\ benefits​|⁠turfing\ pass\ benefit|⁠turfing\ pass\ benefits|turfing\ pass\ benefit⁠|turfing\ pass\ benefits⁠|﻿turfing\ pass\ benefit|﻿turfing\ pass\ benefits|turfing\ pass\ benefit﻿|turfing\ pass\ benefits﻿|great\ turfing\ pass\ benefit|great\ turfing\ pass\ benefits|great\ turfing\ pass\ benefit\ program|discounted\ turfing\ pass\ benefit|discounted\ turfing\ pass\ benefits|discounted\ turfing\ pass\ benefit\ program|employer\-paid\ turfing\ pass\ benefit|employer\-paid\ turfing\ pass\ benefits|employer\-paid\ turfing\ pass\ benefit\ program|company\-paid\ turfing\ pass\ benefit|company\-paid\ turfing\ pass\ benefits|company\-paid\ turfing\ pass\ benefit\ program|exclusive\ turfing\ pass\ benefit|exclusive\ turfing\ pass\ benefits|exclusive\ turfing\ pass\ benefit\ program|premium\ turfing\ pass\ benefit|premium\ turfing\ pass\ benefits|premium\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ after\ probation|turfing\ pass\ benefits\ after\ probation|turfing\ pass\ benefit\ for\ part\-time\ employees|turfing\ pass\ benefits\ for\ part\-time\ employees|turfing\ pass\ benefit\ for\ full\-time\ employees|turfing\ pass\ benefits\ for\ full\-time\ employees|turfing\ pass\ benefit\?\?|turfing\ pass\ benefits\?\?|turfing\ pass\ benefits!\?|turfing\ pass\ benefit\ for\ customers|turfing\ pass\ benefits\ for\ customers|turfing\ pass\ benefit\ for\ clients|turfing\ pass\ benefits\ for\ clients|turfing\ pass\ benefits\ for\ members|turfing\ pass\ benefit\ for\ subscribers|turfing\ pass\ benefits\ for\ subscribers|turfing\ pass\ benefit\ for\ patrons|turfing\ pass\ benefits\ for\ patrons|turfing\ pass\ benefit\ for\ shoppers|turfing\ pass\ benefits\ for\ shoppers|turfing\ pass\ benefit\ for\ buyers|turfing\ pass\ benefits\ for\ buyers|turfing\ pass\ benefit\ for\ users|turfing\ pass\ benefits\ for\ users|turfing\ pass\ benefit\ studio|turfing\ pass\ benefits\ studio|turfing\ pass\ benefit\ gymnasium|turfing\ pass\ benefits\ gymnasium|turfing\ pass\ benefit\ courtyard|turfing\ pass\ benefits\ courtyard|turfing\ pass\ benefit\ garden|turfing\ pass\ benefits\ garden|turfing\ pass\ benefit\ rooftop|turfing\ pass\ benefits\ rooftop|turfing\ pass\ benefit\ clubhouse|turfing\ pass\ benefits\ clubhouse|turfing\ pass\ benefit\ lodge|turfing\ pass\ benefits\ lodge|turfing\ pass\ benefit\ resort|turfing\ pass\ benefits\ resort|turfing\ pass\ benefit\ \$5000|turfing\ pass\ benefits\ \$5000|turfing\ pass\ benefit\ worth\ \$5000|turfing\ pass\ benefits\ worth\ \$5000|turfing\ pass\ benefit\ up\ to\ \$5000|turfing\ pass\ benefits\ up\ to\ \$5000|turfing\ pass\ benefit\ \$925|turfing\ pass\ benefits\ \$925|turfing\ pass\ benefit\ \$975|turfing\ pass\ benefits\ \$975|turfing\ pass\ benefit\ per\ annum|turfing\ pass\ benefits\ per\ annum|turfing\ pass\ benefit\ each\ trimester|turfing\ pass\ benefits\ each\ trimester|turfing\ pass\ benefit\ per\ trimester|turfing\ pass\ benefits\ per\ trimester|turfing\ pass\ benefit\ every\ academic\ year|turfing\ pass\ benefits\ every\ academic\ year|turfing\ pass\ benefit\ each\ academic\ year|turfing\ pass\ benefits\ each\ academic\ year|claim\ turfing\ pass\ benefit|claim\ turfing\ pass\ benefits|redeem\ turfing\ pass\ benefit|redeem\ turfing\ pass\ benefits|unlock\ turfing\ pass\ benefit|unlock\ turfing\ pass\ benefits|access\ turfing\ pass\ benefit|access\ turfing\ pass\ benefits|explore\ turfing\ pass\ benefit|explore\ turfing\ pass\ benefits|discover\ turfing\ pass\ benefit|discover\ turfing\ pass\ benefits|turfing\ pass\ benefit\ \&\ bonuses|turfing\ pass\ benefits\ \&\ bonuses|turfing\ pass\ benefit\ \+\ bonuses|turfing\ pass\ benefits\ \+\ bonuses|turfing\ pass\ benefit\ \&\ offers|turfing\ pass\ benefits\ \&\ offers|turfing\ pass\ benefit\ \+\ offers|turfing\ pass\ benefits\ \+\ offers|turfing\ pass\ benefit\ \&\ deals|turfing\ pass\ benefits\ \&\ deals|turfing\ pass\ benefit\ \+\ deals|turfing\ pass\ benefits\ \+\ deals|《turfing\ pass\ benefit》|《turfing\ pass\ benefits》|「turfing\ pass\ benefit」|「turfing\ pass\ benefits」|【turfing\ pass\ benefit】|【turfing\ pass\ benefits】|turfing\ pass\ benefit%|turfing\ pass\ benefits%|amazing\ turfing\ pass\ benefit|amazing\ turfing\ pass\ benefits|amazing\ turfing\ pass\ benefit\ program|wonderful\ turfing\ pass\ benefit|wonderful\ turfing\ pass\ benefits|wonderful\ turfing\ pass\ benefit\ program|outstanding\ turfing\ pass\ benefit|outstanding\ turfing\ pass\ benefits|outstanding\ turfing\ pass\ benefit\ program|exceptional\ turfing\ pass\ benefit|exceptional\ turfing\ pass\ benefits|exceptional\ turfing\ pass\ benefit\ program|special\ turfing\ pass\ benefit|special\ turfing\ pass\ benefits|special\ turfing\ pass\ benefit\ program|unique\ turfing\ pass\ benefit|unique\ turfing\ pass\ benefits|unique\ turfing\ pass\ benefit\ program|\$200\ turfing\ pass\ benefit|\$200\ turfing\ pass\ benefits|\$500\ turfing\ pass\ benefit|\$500\ turfing\ pass\ benefits|turfing\ pass\ benefit\ up\ to\ \$500|turfing\ pass\ benefits\ up\ to\ \$500|turfing\ pass\ benefit\ on\ fridays|turfing\ pass\ benefits\ on\ fridays|turfing\ pass\ benefit\ on\ weekends|turfing\ pass\ benefits\ on\ weekends|turfing\ pass\ benefit\ every\ friday|turfing\ pass\ benefit\ each\ friday|turfing\ pass\ benefit\ for\ athletes|turfing\ pass\ benefits\ for\ athletes|turfing\ pass\ benefit\ for\ players|turfing\ pass\ benefits\ for\ players|turfing\ pass\ benefit\ for\ coaches|turfing\ pass\ benefits\ for\ coaches|turfing\ pass\ benefit\ for\ referees|turfing\ pass\ benefits\ for\ referees|turfing\ pass\ benefit\ for\ spectators|turfing\ pass\ benefits\ for\ spectators|turfing\ pass\ benefit\ for\ fans|turfing\ pass\ benefits\ for\ fans|turfing\ pass\ benefit\ for\ supporters|turfing\ pass\ benefits\ for\ supporters|turfing\ pass\ benefit\ field|turfing\ pass\ benefits\ field|turfing\ pass\ benefit\ court|turfing\ pass\ benefits\ court|turfing\ pass\ benefit\ pitch|turfing\ pass\ benefits\ pitch|turfing\ pass\ benefit\ rink|turfing\ pass\ benefits\ rink|turfing\ pass\ benefit\ pool|turfing\ pass\ benefits\ pool|turfing\ pass\ benefit\ track|turfing\ pass\ benefits\ track|turfing\ pass\ benefit\ trail|turfing\ pass\ benefits\ trail|turfing\ pass\ benefit\ beach|turfing\ pass\ benefits\ beach|turfing\ pass\ benefit\ \$5500|turfing\ pass\ benefits\ \$5500|turfing\ pass\ benefit\ worth\ \$5500|turfing\ pass\ benefits\ worth\ \$5500|turfing\ pass\ benefit\ up\ to\ \$5500|turfing\ pass\ benefits\ up\ to\ \$5500|turfing\ pass\ benefit\ \$1025|turfing\ pass\ benefits\ \$1025|turfing\ pass\ benefit\ \$1075|turfing\ pass\ benefits\ \$1075|turfing\ pass\ benefit\ each\ season|turfing\ pass\ benefits\ each\ season|turfing\ pass\ benefit\ per\ season|turfing\ pass\ benefits\ per\ season|turfing\ pass\ benefit\ every\ term|turfing\ pass\ benefits\ every\ term|turfing\ pass\ benefit\ each\ term|turfing\ pass\ benefits\ each\ term|turfing\ pass\ benefit\ per\ term|turfing\ pass\ benefits\ per\ term|join\ turfing\ pass\ benefit|join\ turfing\ pass\ benefits|try\ turfing\ pass\ benefit|try\ turfing\ pass\ benefits|book\ turfing\ pass\ benefit|book\ turfing\ pass\ benefits|reserve\ turfing\ pass\ benefit|reserve\ turfing\ pass\ benefits|schedule\ turfing\ pass\ benefit|schedule\ turfing\ pass\ benefits|attend\ turfing\ pass\ benefit|attend\ turfing\ pass\ benefits|turfing\ pass\ benefit\ \&\ prizes|turfing\ pass\ benefits\ \&\ prizes|turfing\ pass\ benefit\ \+\ prizes|turfing\ pass\ benefits\ \+\ prizes|turfing\ pass\ benefit\ \&\ gifts|turfing\ pass\ benefits\ \&\ gifts|turfing\ pass\ benefit\ \+\ gifts|turfing\ pass\ benefits\ \+\ gifts|turfing\ pass\ benefit\ \&\ treats|turfing\ pass\ benefits\ \&\ treats|turfing\ pass\ benefit\ \+\ treats|turfing\ pass\ benefits\ \+\ treats|〔turfing\ pass\ benefit〕|〔turfing\ pass\ benefits〕|『turfing\ pass\ benefit』|『turfing\ pass\ benefits』|turfing\ pass\ benefit_|turfing\ pass\ benefits_|turfing\ pass\ benefit>|turfing\ pass\ benefits>|our\ weekly\ turfing\ pass\ benefit|our\ weekly\ turfing\ pass\ benefits|our\ monthly\ turfing\ pass\ benefit|our\ monthly\ turfing\ pass\ benefits|turfing\ pass\ benefits\ of\ \$75|weekly\ turfing\ pass\ benefits\ package|turfing\ pass\ benefit\ for\ casual\ staff|turfing\ pass\ benefits\ for\ casual\ staff|turfing\ pass\ benefit\ for\ agency\ staff|turfing\ pass\ benefits\ for\ agency\ staff|turfing\ pass\ benefit\ for\ associates|turfing\ pass\ benefits\ for\ associates|turfing\ pass\ benefit\ for\ consultants|turfing\ pass\ benefits\ for\ consultants|turfing\ pass\ benefit\ for\ bar\ staff|turfing\ pass\ benefits\ for\ bar\ staff|turfing\ pass\ benefit\ for\ leadership|turfing\ pass\ benefits\ for\ leadership|turfing\ pass\ benefit\ for\ supervisors|turfing\ pass\ benefits\ for\ supervisors|turfing\ pass\ benefit\ of\ 200\ dollars|turfing\ pass\ benefits\ of\ 200\ dollars|turfing\ pass\ benefit\ for\ employees\ only|turfing\ pass\ benefits\ for\ employees\ only|turfing\ pass\ benefit\ up\ to\ \$50|turfing\ pass\ benefits\ up\ to\ \$50|turfing\ pass\ benefit\ \$50|turfing\ pass\ benefits\ \$50|turfing\ pass\ benefit\ \-\ free|turfing\ pass\ benefits\ \-\ free|turfing\ pass\ benefit\ starting\ now|turfing\ pass\ benefits\ starting\ now|unlimited\ turfing\ pass\ benefit|unlimited\ turfing\ pass\ benefits|unlimited\ turfing\ pass\ benefit\ program|full\ turfing\ pass\ benefit|full\ turfing\ pass\ benefits|full\ turfing\ pass\ benefit\ program|comprehensive\ turfing\ pass\ benefit|comprehensive\ turfing\ pass\ benefits|comprehensive\ turfing\ pass\ benefit\ program|onsite\ turfing\ pass\ benefit|onsite\ turfing\ pass\ benefits|onsite\ turfing\ pass\ benefit\ program|on\-site\ turfing\ pass\ benefit|on\-site\ turfing\ pass\ benefits|on\-site\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ programme|turfing\ pass\ benefits\ programme|turfing\ pass\ benefit\ programmes|turfing\ pass\ benefit\ \(annual\)|turfing\ pass\ benefits\ \(annual\)|turfing\ pass\ benefit\ covered|turfing\ pass\ benefits\ covered|turfing\ pass\ benefit\ upon\ joining|turfing\ pass\ benefits\ upon\ joining|turfing\ pass\ benefit\ on\ joining|turfing\ pass\ benefit\ when\ you\ join|turfing\ pass\ benefit\ program:|turfing\ pass\ benefit\ program\?|turfing\ pass\ benefits\ program:|\*\*turfing\ pass\ benefit\ program\*\*|\*turfing\ pass\ benefit\ program\*|turfing\ pass\ benefit\ deals|turfing\ pass\ benefit\ offers|turfing\ pass\ benefits\ deals|turfing\ pass\ benefits\ offers|turfing\ pass\ benefit\ included\?|turfing\ pass\ benefits\ included\?|turfing\ passes\ benefit|turfing\ passes\ benefits|turfing\ pass\ benefit\ guaranteed|turfing\ pass\ benefits\ guaranteed|turfing\ pass\ benefit\ on\ us|turfing\ pass\ benefits\ on\ us|turfing\ pass\ benefit\ too|turfing\ pass\ benefits\ too|turfing\ pass\ benefit\ in\ pay|turfing\ pass\ benefits\ in\ pay|turfing\ pass\ benefit\ \(level\ 2\)|turfing\ pass\ benefits\ \(level\ 2\)|turfing\ pass\ benefit\ level\ 2|turfing\ pass\ benefits\ level\ 2|turfing\ pass\ benefit\ \(level\ 3\)|turfing\ pass\ benefit\ level\ 3|turfing\ pass\ benefit\ \(optional\)|turfing\ pass\ benefits\ \(optional\)|turfing\ pass\ benefit\ \(voluntary\)|turfing\ pass\ benefits\ \(voluntary\)|turfing\ pass\ benefit\ \(elective\)|turfing\ pass\ benefits\ \(elective\)|turfing\ pass\ benefit\ \(extra\)|turfing\ pass\ benefits\ \(extra\)|turfing\ pass\ benefit\ \(bonus\)|turfing\ pass\ benefits\ \(bonus\)|turfing\ pass\ benefit\ \(additional\)|turfing\ pass\ benefits\ \(additional\)|turfing\ pass\ benefit\ \(available\)|turfing\ pass\ benefits\ \(available\)|turfing\ pass\ benefit\ \(offered\)|turfing\ pass\ benefits\ \(offered\)|turfing\ pass\ benefit\ \(provided\)|turfing\ pass\ benefits\ \(provided\)|turfing\ pass\ benefit\ \(complimentary\)|turfing\ pass\ benefits\ \(complimentary\)|turfing\ pass\ benefit\ \(free\ of\ charge\)|turfing\ pass\ benefits\ \(free\ of\ charge\)|turfing\ pass\ benefit\ \(at\ no\ cost\)|turfing\ pass\ benefits\ \(at\ no\ cost\)|turfing\ pass\ benefit\ \(where\ applicable\)|turfing\ pass\ benefits\ \(where\ applicable\)|turfing\ pass\ benefit\ \(subject\ to\ availability\)|turfing\ pass\ benefits\ \(subject\ to\ availability\)|turfing\ pass\ benefit\ \(terms\ apply\)|turfing\ pass\ benefits\ \(terms\ apply\)|turfing\ pass\ benefit\ optional|turfing\ pass\ benefits\ optional|optional\ turfing\ pass\ benefit|optional\ turfing\ pass\ benefits|turfing\ pass\ optional\ benefit|turfing\ pass\ optional\ benefits|turfing\ pass\ benefit\ as\ an\ extra|turfing\ pass\ benefits\ as\ an\ extra|turfing\ pass\ benefit\ as\ a\ bonus|turfing\ pass\ benefits\ as\ a\ bonus|turfing\ pass\ benefit\ where\ applicable|turfing\ pass\ benefits\ where\ applicable|turfing\ pass\ benefit\ subject\ to\ availability|turfing\ pass\ benefits\ subject\ to\ availability|turfing\ pass\ benefit\ terms\ apply|turfing\ pass\ benefits\ terms\ apply|turfing\ pass\ benefit\ at\ no\ extra\ cost|turfing\ pass\ benefits\ at\ no\ extra\ cost|turfing\ pass\ benefit\ free\ of\ charge|turfing\ pass\ benefits\ free\ of\ charge|turfing\ pass\ benefit\ at\ no\ charge|turfing\ pass\ benefits\ at\ no\ charge|turfing\ pass\ benefit\ as\ part\ of\ compensation|turfing\ pass\ benefits\ as\ part\ of\ compensation|turfing\ pass\ benefit\ available\ now|turfing\ pass\ benefits\ available\ now|turfing\ pass\ benefit\ to\ employees|turfing\ pass\ benefits\ to\ employees|turfing\ pass\ benefit\ offering|turfing\ pass\ benefits\ offering|turfing\ pass\ benefit\ as\ well|turfing\ pass\ benefits\ as\ well|turfing\ pass\ benefit\ daily|turfing\ pass\ benefits\ daily|turfing\ pass\ benefit\ at\ work|turfing\ pass\ benefits\ at\ work|turfing\ pass\ benefit\ on\ site|turfing\ pass\ benefits\ on\ site|turfing\ pass\ benefit\ program\ at\ work|turfing\ pass\ benefit\ program\ on\ site|turfing\ pass\ benefit—included|turfing\ pass\ benefits—included|turfing\ pass\ benefit\ \&\ program|turfing\ pass\ benefits\ \&\ program|turfing\ pass\ benefit\ \(no\ cost\)|turfing\ pass\ benefits\ \(no\ cost\)|turfing\ pass\ benefit\ for\ the\ season|turfing\ pass\ benefits\ for\ the\ season|turfing\ pass\ benefit\ annual|turfing\ pass\ benefits\ annual|eligible\ for\ turfing\ pass\ benefit|eligible\ for\ turfing\ pass\ benefits|turfing\ pass\ benefit\ eligible|turfing\ pass\ benefits\ eligible|free\ turfing\ pass\ benefit\ \(optional\)|free\ turfing\ pass\ benefits\ \(optional\)|turfing\ pass\ benefit\ \(perk\)|turfing\ pass\ benefits\ \(perk\)|turfing\ pass\ benefit\ \(yearly\)|turfing\ pass\ benefits\ \(yearly\)|turfing\ pass\ benefit\ \(seasonal\)|turfing\ pass\ benefits\ \(seasonal\)|turfing\ pass\ benefit\ \(unlimited\)|turfing\ pass\ benefits\ \(unlimited\)|turfing\ pass\ benefit\ \(for\ all\)|turfing\ pass\ benefits\ \(for\ all\)|turfing\ pass\ benefit\ \(season\)|turfing\ pass\ benefits\ \(season\)|turfing\ pass\ benefit\ for\ cousin|turfing\ pass\ benefits\ for\ cousin|turfing\ pass\ benefit\ for\ son|turfing\ pass\ benefits\ for\ son|turfing\ pass\ benefit\ for\ daughter|turfing\ pass\ benefits\ for\ daughter|turfing\ pass\ benefit\ for\ brother|turfing\ pass\ benefits\ for\ brother|turfing\ pass\ benefit\ for\ sister|turfing\ pass\ benefits\ for\ sister|turfing\ pass\ benefit\ for\ husband|turfing\ pass\ benefits\ for\ husband|turfing\ pass\ benefit\ for\ wife|turfing\ pass\ benefits\ for\ wife|turfing\ pass\ benefit\ for\ niece|turfing\ pass\ benefits\ for\ niece|turfing\ pass\ benefit\ for\ nephew|turfing\ pass\ benefits\ for\ nephew|turfing\ pass\ benefit\ for\ uncle|turfing\ pass\ benefits\ for\ uncle|turfing\ pass\ benefit\ for\ aunt|turfing\ pass\ benefits\ for\ aunt|turfing\ pass\ benefit\ for\ grandchild|turfing\ pass\ benefits\ for\ grandchild|turfing\ pass\ benefit\ for\ sibling|turfing\ pass\ benefits\ for\ sibling|turfing\ pass\ benefit\ for\ parent|turfing\ pass\ benefits\ for\ parent|turfing\ pass\ benefit\ for\ mother|turfing\ pass\ benefits\ for\ mother|turfing\ pass\ benefit\ for\ father|turfing\ pass\ benefits\ for\ father|turfing\ pass\ benefit\ for\ child|turfing\ pass\ benefits\ for\ child|turfing\ pass\ benefit\ for\ spouse|turfing\ pass\ benefits\ for\ spouse|turfing\ pass\ benefit\ for\ partner|turfing\ pass\ benefits\ for\ partner|turfing\ pass\ benefit\ for\ dependent|turfing\ pass\ benefits\ for\ dependent|turfing\ pass\ benefit\ for\ retiree|turfing\ pass\ benefits\ for\ retiree|turfing\ pass\ benefit\ for\ veteran|turfing\ pass\ benefits\ for\ veteran|turfing\ pass\ benefit\ for\ senior|turfing\ pass\ benefits\ for\ senior|turfing\ pass\ benefit\ for\ grandparent|turfing\ pass\ benefits\ for\ grandparent|turfing\ pass\ benefit\ for\ toddler|turfing\ pass\ benefits\ for\ toddler|turfing\ pass\ benefit\ for\ infant|turfing\ pass\ benefits\ for\ infant|turfing\ pass\ benefit\ for\ baby|turfing\ pass\ benefits\ for\ baby|turfing\ pass\ benefit\ for\ teen|turfing\ pass\ benefits\ for\ teen|turfing\ pass\ benefit\ for\ teenager|turfing\ pass\ benefits\ for\ teenager|turfing\ pass\ benefit\ for\ adult|turfing\ pass\ benefits\ for\ adult|turfing\ pass\ benefit\ for\ woman|turfing\ pass\ benefits\ for\ woman|turfing\ pass\ benefit\ for\ man|turfing\ pass\ benefits\ for\ man|turfing\ pass\ benefit\ for\ girl|turfing\ pass\ benefits\ for\ girl|turfing\ pass\ benefit\ for\ boy|turfing\ pass\ benefits\ for\ boy|turfing\ pass\ benefit\ for\ your\ family|turfing\ pass\ benefits\ for\ your\ family|turfing\ pass\ benefit\ for\ family|turfing\ pass\ benefits\ for\ family|turfing\ pass\ benefit\ for\ your\ friends|turfing\ pass\ benefits\ for\ your\ friends|turfing\ pass\ benefit\ program\ included|turfing\ pass\ benefits\ program\ included|turfing\ pass\ benefit\ package\ included|turfing\ pass\ benefits\ package\ included|turfing\ pass\ benefit\ plan\ included|turfing\ pass\ benefits\ plan\ included|turfing\ pass\ benefit\ for\ coworkers|turfing\ pass\ benefits\ for\ coworkers|turfing\ pass\ benefit\ for\ co\-workers|turfing\ pass\ benefits\ for\ co\-workers|turfing\ pass\ benefit\ for\ coworker|turfing\ pass\ benefits\ for\ coworker|turfing\ pass\ benefit\ tomorrow|turfing\ pass\ benefits\ tomorrow|turfing\ pass\ benefit\ forever|turfing\ pass\ benefits\ forever|turfing\ pass\ benefit\ plus|turfing\ pass\ benefits\ plus|turfing\ pass\ benefit\ tonight|turfing\ pass\ benefits\ tonight|turfing\ pass\ benefit\ always|turfing\ pass\ benefits\ always|turfing\ pass\ benefit\ gym|turfing\ pass\ benefits\ gym|turfing\ pass\ benefit\ \(gym\)|turfing\ pass\ benefits\ \(gym\)|turfing\ pass\ benefit\ for\ friend|turfing\ pass\ benefits\ for\ friend|turfing\ pass\ benefit\ for\ friends|turfing\ pass\ benefits\ for\ friends|turfing\ pass\ benefit\ for\ grandma|turfing\ pass\ benefits\ for\ grandma|turfing\ pass\ benefit\ for\ grandpa|turfing\ pass\ benefits\ for\ grandpa|turfing\ pass\ benefit\ for\ roommate|turfing\ pass\ benefits\ for\ roommate|turfing\ pass\ benefit\ for\ boyfriend|turfing\ pass\ benefits\ for\ boyfriend|turfing\ pass\ benefit\ for\ girlfriend|turfing\ pass\ benefits\ for\ girlfriend|turfing\ pass\ benefit\ of\ \$650|turfing\ pass\ benefits\ of\ \$650|turfing\ pass\ benefit\ worth\ \$650|turfing\ pass\ benefits\ worth\ \$650|turfing\ pass\ benefit\ up\ to\ \$650|turfing\ pass\ benefits\ up\ to\ \$650|turfing\ pass\ benefit\ \$650|turfing\ pass\ benefits\ \$650|turfing\ pass\ benefit\ of\ \$750|turfing\ pass\ benefits\ of\ \$750|turfing\ pass\ benefit\ worth\ \$750|turfing\ pass\ benefits\ worth\ \$750|turfing\ pass\ benefit\ up\ to\ \$750|turfing\ pass\ benefits\ up\ to\ \$750|turfing\ pass\ benefit\ \$750|turfing\ pass\ benefits\ \$750|turfing\ pass\ benefit\ of\ \$850|turfing\ pass\ benefits\ of\ \$850|turfing\ pass\ benefit\ worth\ \$850|turfing\ pass\ benefits\ worth\ \$850|turfing\ pass\ benefit\ up\ to\ \$850|turfing\ pass\ benefits\ up\ to\ \$850|turfing\ pass\ benefit\ \$850|turfing\ pass\ benefits\ \$850|turfing\ pass\ benefit\ \(pool\)|turfing\ pass\ benefits\ \(pool\)|turfing\ pass\ benefit\ \(court\)|turfing\ pass\ benefits\ \(court\)|turfing\ pass\ benefit\ \(field\)|turfing\ pass\ benefits\ \(field\)|turfing\ pass\ benefit\ \(track\)|turfing\ pass\ benefits\ \(track\)|turfing\ pass\ benefit\ \(rink\)|turfing\ pass\ benefits\ \(rink\)|turfing\ pass\ benefit\ \(studio\)|turfing\ pass\ benefits\ \(studio\)|turfing\ pass\ benefit"|turfing\ pass\ benefits"|turfing\ pass\ benefit'|turfing\ pass\ benefits'|turfing\ pass\ benefit\]|turfing\ pass\ benefits\]|turfing\ pass\ benefit\}|turfing\ pass\ benefits\}|turfing\ pass\ benefit”|turfing\ pass\ benefits”|turfing\ pass\ benefit’|turfing\ pass\ benefits’|turfing\ pass\ benefit»|turfing\ pass\ benefits»|employer\ turfing\ pass\ benefit|employer\ turfing\ pass\ benefits|turfing\ pass\ benefit\ paid|turfing\ pass\ benefits\ paid|turfing\ pass\ benefit\ quarterly|turfing\ pass\ benefits\ quarterly|turfing\ pass\ benefit\ 2x\ a\ month|turfing\ pass\ benefits\ 2x\ a\ month|turfing\ pass\ benefit\ 2x\ per\ month|turfing\ pass\ benefits\ 2x\ per\ month|turfing\ pass\ benefit\ 2x\ monthly|turfing\ pass\ benefits\ 2x\ monthly|\-\ turfing\ pass\ benefit|\-\ turfing\ pass\ benefits|•\ turfing\ pass\ benefit|•\ turfing\ pass\ benefits|·\ turfing\ pass\ benefit|·\ turfing\ pass\ benefits|turfing\ pass\ benefit\ —|turfing\ pass\ benefits\ —|turfing\ pass\ benefit\ •|turfing\ pass\ benefits\ •|turfing\ pass\ benefit\ \(sauna\)|turfing\ pass\ benefits\ \(sauna\)|turfing\ pass\ benefit\ \(spa\)|turfing\ pass\ benefits\ \(spa\)|turfing\ pass\ benefit\ sauna|turfing\ pass\ benefits\ sauna|turfing\ pass\ benefit\ spa|turfing\ pass\ benefits\ spa|turfing\ pass\ benefit\ for\ pets|turfing\ pass\ benefits\ for\ pets|turfing\ pass\ benefit\ for\ pet|turfing\ pass\ benefits\ for\ pet|turfing\ pass\ benefit\ plus\ perks|turfing\ pass\ benefits\ plus\ perks|turfing\ pass\ benefit\ plus\ benefits|turfing\ pass\ benefits\ plus\ benefits|turfing\ pass\ benefit\ plus\ extras|turfing\ pass\ benefits\ plus\ extras|turfing\ pass\ benefit\ plus\ rewards|turfing\ pass\ benefits\ plus\ rewards|turfing\ pass\ benefit\ plus\ bonuses|turfing\ pass\ benefits\ plus\ bonuses|turfing\ pass\ benefit\ of\ \$450|turfing\ pass\ benefits\ of\ \$450|turfing\ pass\ benefit\ worth\ \$450|turfing\ pass\ benefits\ worth\ \$450|turfing\ pass\ benefit\ up\ to\ \$450|turfing\ pass\ benefits\ up\ to\ \$450|turfing\ pass\ benefit\ \$450|turfing\ pass\ benefits\ \$450|turfing\ pass\ benefit\ of\ \$550|turfing\ pass\ benefits\ of\ \$550|turfing\ pass\ benefit\ worth\ \$550|turfing\ pass\ benefits\ worth\ \$550|turfing\ pass\ benefit\ up\ to\ \$550|turfing\ pass\ benefits\ up\ to\ \$550|turfing\ pass\ benefit\ \$550|turfing\ pass\ benefits\ \$550|turfing\ pass\ benefit\ of\ \$350|turfing\ pass\ benefits\ of\ \$350|turfing\ pass\ benefit\ worth\ \$350|turfing\ pass\ benefits\ worth\ \$350|turfing\ pass\ benefit\ up\ to\ \$350|turfing\ pass\ benefits\ up\ to\ \$350|turfing\ pass\ benefit\ \$350|turfing\ pass\ benefits\ \$350|\$350\ turfing\ pass\ benefit|\$350\ turfing\ pass\ benefits|up\ to\ \$350\ turfing\ pass\ benefit|up\ to\ \$350\ turfing\ pass\ benefits|turfing\ pass\ benefit\ of\ \$1050|turfing\ pass\ benefits\ of\ \$1050|turfing\ pass\ benefit\ worth\ \$1050|turfing\ pass\ benefits\ worth\ \$1050|turfing\ pass\ benefit\ up\ to\ \$1050|turfing\ pass\ benefits\ up\ to\ \$1050|turfing\ pass\ benefit\ \$1050|turfing\ pass\ benefits\ \$1050|\$1050\ turfing\ pass\ benefit|\$1050\ turfing\ pass\ benefits|up\ to\ \$1050\ turfing\ pass\ benefit|up\ to\ \$1050\ turfing\ pass\ benefits|turfing\ pass\ benefit\ for\ dogs|turfing\ pass\ benefits\ for\ dogs|turfing\ pass\ benefit\ for\ cats|turfing\ pass\ benefits\ for\ cats|turfing\ pass\ benefit\ for\ pet\ owners|turfing\ pass\ benefits\ for\ pet\ owners|turfing\ pass\ benefit\ \(dogs\)|turfing\ pass\ benefits\ \(dogs\)|turfing\ pass\ benefit\ \(cats\)|turfing\ pass\ benefits\ \(cats\)|turfing\ pass\ benefit\ 3x\ a\ month|turfing\ pass\ benefits\ 3x\ a\ month|turfing\ pass\ benefit\ 3x\ per\ month|turfing\ pass\ benefits\ 3x\ per\ month|turfing\ pass\ benefit\ 3x\ monthly|turfing\ pass\ benefits\ 3x\ monthly|turfing\ pass\ benefit\ twice\ per\ month|turfing\ pass\ benefits\ twice\ per\ month|turfing\ pass\ benefit\ once\ per\ month|turfing\ pass\ benefits\ once\ per\ month|turfing\ pass\ benefit\ for\ teams|turfing\ pass\ benefits\ for\ teams|turfing\ pass\ benefit\ for\ the\ teams|turfing\ pass\ benefits\ for\ the\ teams|turfing\ pass\ benefit\ payment|turfing\ pass\ benefits\ payment|turfing\ pass\ benefit\ payments|turfing\ pass\ benefits\ payments|turfing\ pass\ benefit\ contribution|turfing\ pass\ benefits\ contribution|turfing\ pass\ benefit\ contributions|turfing\ pass\ benefits\ contributions|turfing\ pass\ benefit\ program\ \$400|turfing\ pass\ benefits\ program\ \$400|turfing\ pass\ benefit\ package\ \$400|turfing\ pass\ benefits\ package\ \$400|turfing\ pass\ benefit\ plan\ \$400|turfing\ pass\ benefits\ plan\ \$400|turfing\ pass\ benefit\ program\ worth\ \$400|turfing\ pass\ benefits\ program\ worth\ \$400|turfing\ pass\ benefit\ package\ worth\ \$400|turfing\ pass\ benefits\ package\ worth\ \$400|free\ turfing\ pass\ benefit\ \$400|free\ turfing\ pass\ benefits\ \$400|turfing\ pass\ benefit\ for\ staff\?|turfing\ pass\ benefits\ for\ staff\?|turfing\ pass\ benefit\ for\ employees\?|turfing\ pass\ benefits\ for\ employees\?|turfing\ pass\ benefit\ for\ staff:|turfing\ pass\ benefits\ for\ staff:|turfing\ pass\ benefit\ for\ employees:|turfing\ pass\ benefits\ for\ employees:|turfing\ pass\ benefit\ for\ team\?|turfing\ pass\ benefits\ for\ team\?|turfing\ pass\ benefit\ for\ teams\?|turfing\ pass\ benefits\ for\ teams\?|turfing\ pass\ benefits\ for\ directors|turfing\ pass\ benefits\ on\ joining|the\ turfing\ pass\ benefits\ for\ employees|turfing\ pass\ benefits\ package\ provided|turfing\ pass\ benefits\ for\ gig\ workers|turfing\ pass\ benefits\ worth\ \$200|turfing\ pass\ benefits\ program\ on\ site|turfing\ pass\ benefit\ \$250|turfing\ pass\ benefit\ for\ ferrets|turfing\ pass\ benefits\ for\ ferrets|turfing\ pass\ benefit\ administration|turfing\ pass\ benefits\ administration|turfing\ pass\ benefit\ provided\ monthly|turfing\ pass\ benefits\ provided\ monthly|turfing\ pass\ benefits\ for\ nurses|turfing\ pass\ benefits\ for\ drivers|turfing\ pass\ benefit\ for\ all\ nurses|turfing\ pass\ benefits\ for\ all\ nurses|turfing\ pass\ benefit\ of\ \$12345|turfing\ pass\ benefits\ of\ \$12345|turfing\ pass\ benefit\ worth\ \$12345|turfing\ pass\ benefits\ worth\ \$12345|turfing\ pass\ benefit\ up\ to\ \$12345|turfing\ pass\ benefits\ up\ to\ \$12345|turfing\ pass\ benefit\ \$12345|turfing\ pass\ benefits\ \$12345|\$12345\ turfing\ pass\ benefit|\$12345\ turfing\ pass\ benefits|up\ to\ \$12345\ turfing\ pass\ benefit|up\ to\ \$12345\ turfing\ pass\ benefits|a\ turfing\-pass\-benefits|a\ turfing\-pass\-benefit\ program|a\ turfing\-pass\-benefits\ program|a\ turfing\-pass\-benefit\ plan|a\ turfing\-pass\-benefits\ plan|a\ turfing\-pass\-benefit\ package|a\ turfing\-pass\-benefits\ package|the\ turfing\-pass\-benefit\ program|the\ turfing\-pass\-benefits\ program|the\ turfing\-pass\-benefit\ plan|the\ turfing\-pass\-benefits\ plan|the\ turfing\-pass\-benefit\ package|the\ turfing\-pass\-benefits\ package|complimentary\ turfing\ pass\ benefit\ for\ volunteers|complimentary\ turfing\ pass\ benefits\ for\ volunteers|complimentary\ turfing\ pass\ benefit\ for\ dependents|complimentary\ turfing\ pass\ benefits\ for\ dependents|complimentary\ turfing\ pass\ benefit\ for\ staff|complimentary\ turfing\ pass\ benefits\ for\ staff|complimentary\ turfing\ pass\ benefit\ for\ employees|complimentary\ turfing\ pass\ benefits\ for\ employees|complimentary\ turfing\-pass\-benefit|complimentary\ turfing\-pass\-benefits|yearly\ turfing\ pass\ benefit\ for\ volunteers|yearly\ turfing\ pass\ benefits\ for\ volunteers|yearly\ turfing\ pass\ benefit\ for\ dependents|yearly\ turfing\ pass\ benefits\ for\ dependents|yearly\ turfing\ pass\ benefit\ for\ staff|yearly\ turfing\ pass\ benefits\ for\ staff|yearly\ turfing\ pass\ benefit\ for\ employees|yearly\ turfing\ pass\ benefits\ for\ employees|yearly\ turfing\-pass\-benefit|yearly\ turfing\-pass\-benefits|turfing\ pass\ benefit\ for\ all\ volunteers|turfing\ pass\ benefits\ for\ all\ volunteers|turfing\ pass\ benefit\ for\ all\ dependents|turfing\ pass\ benefits\ for\ all\ dependents|turfing\ pass\ benefit\ program\ for\ volunteers|turfing\ pass\ benefits\ program\ for\ volunteers|turfing\ pass\ benefit\ program\ for\ dependents|turfing\ pass\ benefits\ program\ for\ dependents|turfing\ pass\ benefit\ plan\ for\ volunteers|turfing\ pass\ benefits\ plan\ for\ volunteers|turfing\ pass\ benefit\ plan\ for\ dependents|turfing\ pass\ benefits\ plan\ for\ dependents|the\ turfing\ pass\-benefit|free\ turfing\-pass\-benefit|free\ turfing\-pass\-benefits|monthly\ turfing\-pass\-benefit|monthly\ turfing\-pass\-benefits|our\ turfing\-pass\-benefit|our\ turfing\-pass\-benefits|your\ turfing\-pass\-benefit|your\ turfing\-pass\-benefits|with\ turfing\-pass\-benefit|with\ turfing\-pass\-benefits|includes\ turfing\-pass\-benefit|includes\ turfing\-pass\-benefits|includes\ a\ turfing\-pass\-benefit|includes\ a\ turfing\-pass\-benefits|includes\ the\ turfing\-pass\-benefit|includes\ the\ turfing\-pass\-benefits|with\ a\ turfing\-pass\-benefit|with\ a\ turfing\-pass\-benefits|with\ the\ turfing\-pass\-benefit|with\ the\ turfing\-pass\-benefits|free\ turfing\ pass\-benefit|free\ turfing\ pass\-benefits|monthly\ turfing\ pass\-benefit|monthly\ turfing\ pass\-benefits|our\ turfing\ pass\-benefit|our\ turfing\ pass\-benefits|turfing\-pass\-benefit\ program|turfing\-pass\-benefits\ program|free\ turfing\-pass\-benefit\ program|monthly\ turfing\-pass\-benefit\ program|turfing\-pass\-benefit\ plan|turfing\-pass\-benefits\ plan|free\ turfing\-pass\-benefit\ plan|monthly\ turfing\-pass\-benefit\ plan|turfing\-pass\-benefit\ package|turfing\-pass\-benefits\ package|free\ turfing\-pass\-benefit\ package|monthly\ turfing\-pass\-benefit\ package|\(turfing\-pass\-benefit\)|\(turfing\-pass\-benefits\)|\(turfing\ pass\ benefits\)|\(turfing\-pass\ benefit\)|\(turfing\-pass\ benefits\)|turfing\-pass\-benefit\.\.\.|turfing\-pass\-benefits\.\.\.|excellent\ turfing\ pass\ benefit|excellent\ turfing\ pass\ benefits|excellent\ turfing\-pass\-benefit|excellent\ turfing\-pass\-benefits|generous\ turfing\-pass\-benefit|generous\ turfing\-pass\-benefits|a\ generous\ turfing\ pass\ benefit|a\ generous\ turfing\ pass\ benefits|a\ generous\ turfing\-pass\-benefit|a\ generous\ turfing\-pass\-benefits|the\ generous\ turfing\ pass\ benefit|the\ generous\ turfing\ pass\ benefits|the\ generous\ turfing\-pass\-benefit|the\ generous\ turfing\-pass\-benefits|great\ turfing\-pass\-benefit|great\ turfing\-pass\-benefits|fantastic\ turfing\ pass\ benefit|fantastic\ turfing\ pass\ benefits|fantastic\ turfing\-pass\-benefit|fantastic\ turfing\-pass\-benefits|amazing\ turfing\-pass\-benefit|amazing\ turfing\-pass\-benefits|superb\ turfing\ pass\ benefit|superb\ turfing\ pass\ benefits|superb\ turfing\-pass\-benefit|superb\ turfing\-pass\-benefits|outstanding\ turfing\-pass\-benefit|outstanding\ turfing\-pass\-benefits|incredible\ turfing\ pass\ benefit|incredible\ turfing\ pass\ benefits|incredible\ turfing\-pass\-benefit|incredible\ turfing\-pass\-benefits|turfing\ pass\ benefit\ provided\ to\ staff|turfing\ pass\ benefits\ provided\ to\ staff|turfing\ pass\ benefit\ provided\ to\ employees|turfing\ pass\ benefits\ provided\ to\ employees|turfing\ pass\ benefit\ provided\ to\ all\ staff|turfing\ pass\ benefits\ provided\ to\ all\ staff|turfing\ pass\ benefit\ provided\ to\ all\ employees|turfing\ pass\ benefits\ provided\ to\ all\ employees|turfing\ pass\ benefit\ on\ offer|turfing\ pass\ benefits\ on\ offer|turfing\ pass\ benefit\ after\ 30\ days|turfing\ pass\ benefits\ after\ 30\ days|turfing\ pass\ benefit\ after\ 60\ days|turfing\ pass\ benefits\ after\ 60\ days|turfing\ pass\ benefit\ after\ 90\ days|turfing\ pass\ benefits\ after\ 90\ days|turfing\ pass\ benefit\ after\ 3\ months|turfing\ pass\ benefits\ after\ 3\ months|turfing\ pass\ benefit\ after\ six\ months|turfing\ pass\ benefits\ after\ six\ months|turfing\ pass\ benefits\ worth\ \$500|turfing\ pass\ benefits\ worth\ \$100|turfing\ pass\ benefit\ valued\ at\ \$500|turfing\ pass\ benefits\ valued\ at\ \$500|turfing\ pass\ benefit\ worth\ 500|turfing\ pass\ benefits\ worth\ 500|turfing\ pass\ benefit\ worth\ 500\ dollars|turfing\ pass\ benefits\ worth\ 500\ dollars|a\ turfing\ pass\ benefit\ on\ offer|the\ turfing\ pass\ benefit\ on\ offer|turfing﻿pass﻿benefit|turfing﻿pass﻿benefits|turfing\ pass﻿benefit|turfing\ pass﻿benefits|turfing﻿pass\ benefit|plus\ a\ turfing\ pass\ benefit|plus\ a\ turfing\ pass\ benefits|plus\ a\ turfing\-pass\-benefit|plus\ a\ turfing\-pass\-benefits|also\ a\ turfing\ pass\ benefit|also\ a\ turfing\ pass\ benefits|also\ a\ turfing\-pass\-benefit|also\ a\ turfing\-pass\-benefits|plus\ the\ turfing\ pass\ benefit|plus\ the\ turfing\ pass\ benefits|plus\ the\ turfing\-pass\-benefit|plus\ the\ turfing\-pass\-benefits|also\ the\ turfing\ pass\ benefit|also\ the\ turfing\ pass\ benefits|also\ the\ turfing\-pass\-benefit|also\ the\ turfing\-pass\-benefits|plus\ turfing\-pass\-benefit|plus\ turfing\-pass\-benefits|also\ turfing\-pass\-benefit|also\ turfing\-pass\-benefits|turfing\ pass\ benefit\ worth\ up\ to\ \$500|turfing\ pass\ benefits\ worth\ up\ to\ \$500|turfing\ pass\ benefit\ worth\ up\ to\ \$100|turfing\ pass\ benefits\ worth\ up\ to\ \$100|turfing\ pass\ benefit\ worth\ up\ to\ \$250|turfing\ pass\ benefits\ worth\ up\ to\ \$250|turfing\ pass\ benefit\ worth\ up\ to\ \$1000|turfing\ pass\ benefits\ worth\ up\ to\ \$1000|turfing\ pass\ benefit\ worth\ up\ to\ 500\ dollars|turfing\ pass\ benefits\ worth\ up\ to\ 500\ dollars|turfing\ pass\ benefit\ on\ offer\ now|turfing\ pass\ benefits\ on\ offer\ now|turfing\ pass\ benefit\ after\ three\ months|turfing\ pass\ benefits\ after\ three\ months|turfing\ pass\ benefit\ after\ 6\ months|turfing\ pass\ benefits\ after\ 6\ months|turfing\ pass\ benefit\ after\ one\ year|turfing\ pass\ benefits\ after\ one\ year|turfing\ pass\ benefit\ after\ 1\ year|turfing\ pass\ benefits\ after\ 1\ year|turfing\ pass\ benefit\ after\ 12\ months|turfing\ pass\ benefits\ after\ 12\ months|turfing\ pass\ benefit\ from\ day\ 1|turfing\ pass\ benefits\ from\ day\ 1|turfing\ pass\ benefit\ starting\ day\ one|turfing\ pass\ benefits\ starting\ day\ one|turfing\ pass\ benefit\ after\ 90\ days\ of\ employment|turfing\ pass\ benefits\ after\ 90\ days\ of\ employment|turfing\ pass\ benefit\ provided\ to\ all\ team\ members|turfing\ pass\ benefits\ provided\ to\ all\ team\ members|turfing\ pass\ benefits\ for\ all\ team\ members|a\ turfing\ pass\ benefit\ worth\ \$500|the\ turfing\ pass\ benefit\ worth\ \$500|a\ turfing\ pass\ benefits\ on\ offer|the\ turfing\ pass\ benefits\ on\ offer|a\ turfing\ pass\ benefit\ on\ offer\ now|the\ turfing\ pass\ benefit\ on\ offer\ now|plus\ a\ turfing\ pass\ benefit\ program|also\ a\ turfing\ pass\ benefit\ program|turfing\ pass\ benefit\ program\ on\ offer|turfing\ pass\ benefits\ program\ on\ offer|turfing\ pass\ benefit\ perk\ on\ offer|turfing\ pass\ benefits\ perk\ on\ offer|turfing\ pass\ benefit\ etc|turfing\ pass\ benefits\ etc|turfing\ pass\ benefit\ etc\.|turfing\ pass\ benefits\ etc\.|turfing\ pass\ benefit\ provided!|turfing\ pass\ benefits\ provided!|turfing\ pass\ benefit\ as\ standard|turfing\ pass\ benefits\ as\ standard|turfing\ pass\ benefit\ included\ now|turfing\ pass\ benefits\ included\ now|turfing\ pass\ benefit\ included\ daily|turfing\ pass\ benefits\ included\ daily|turfing\ pass\ benefit\ included\ weekly|turfing\ pass\ benefits\ included\ weekly|turfing\ pass\ benefit\ included\ monthly|turfing\ pass\ benefits\ included\ monthly|turfing\ pass\ benefit\ included\ today|turfing\ pass\ benefits\ included\ today|turfing\ pass\ benefit\ provided\ now|turfing\ pass\ benefits\ provided\ now|turfing\ pass\ benefit\ provided\ daily|turfing\ pass\ benefits\ provided\ daily|turfing\ pass\ benefit\ provided\ today|turfing\ pass\ benefits\ provided\ today|a\ turfing\ pass\ benefit!|a\ turfing\ pass\ benefits!|the\ turfing\ pass\ benefit!|a\ turfing\ pass\ benefit\ included\ now|the\ turfing\ pass\ benefit\ included\ now|a\ turfing\ pass\ benefit\ etc|the\ turfing\ pass\ benefit\ etc|turfing\-pass\-benefit\ etc|turfing\-pass\-benefits\ etc|turfing\-pass\-benefit\ included\ now|turfing\-pass\-benefits\ included\ now|turfing\ pass\ benefit\ upon\ hire|turfing\ pass\ benefits\ upon\ hire|turfing\ pass\ benefit\ on\ hire|turfing\ pass\ benefits\ on\ hire|turfing\ pass\ benefit\ at\ hire|turfing\ pass\ benefits\ at\ hire|turfing\ pass\ benefit\ upon\ hiring|turfing\ pass\ benefits\ upon\ hiring|turfing\ pass\ benefit\ when\ hired|turfing\ pass\ benefits\ when\ hired|turfing\ pass\ benefit\ after\ hiring|turfing\ pass\ benefits\ after\ hiring|turfing\ pass\ benefit\ upon\ starting|turfing\ pass\ benefits\ upon\ starting|turfing\ pass\ benefit\ on\ starting|turfing\ pass\ benefits\ on\ starting|turfing\ pass\ benefit\ upon\ joining\ us|turfing\ pass\ benefits\ upon\ joining\ us|turfing\ pass\ benefit\ upon\ employment|turfing\ pass\ benefits\ upon\ employment|turfing\ pass\ benefit\ on\ employment|turfing\ pass\ benefits\ on\ employment|turfing\ pass\ benefit\ from\ hire|turfing\ pass\ benefits\ from\ hire|turfing\ pass\ benefit\ upon\ onboarding|turfing\ pass\ benefits\ upon\ onboarding|turfing\ pass\ benefit\ after\ onboarding|turfing\ pass\ benefits\ after\ onboarding|turfing\ pass\ benefit\ upon\ acceptance|turfing\ pass\ benefits\ upon\ acceptance|turfing\ pass\ benefit\ on\ acceptance|turfing\ pass\ benefits\ on\ acceptance|a\ turfing\ pass\ benefit\ upon\ hire|the\ turfing\ pass\ benefit\ upon\ hire|turfing\-pass\-benefit\ upon\ hire|turfing\-pass\-benefits\ upon\ hire|turfing\ pass\ benefit\ effective\ immediately|turfing\ pass\ benefits\ effective\ immediately|turfing\ pass\ benefit\ effective\ on\ hire|turfing\ pass\ benefits\ effective\ on\ hire|turfing\ pass\ benefit\ effective\ upon\ hire|turfing\ pass\ benefits\ effective\ upon\ hire|turfing\ pass\ benefit\ starting\ immediately|turfing\ pass\ benefits\ starting\ immediately|turfing\ pass\ benefit\ available\ immediately|turfing\ pass\ benefits\ available\ immediately|turfing\ pass\ benefit\ from\ the\ start|turfing\ pass\ benefits\ from\ the\ start|turfing\ pass\ benefit\ right\ away|turfing\ pass\ benefits\ right\ away|turfing\ pass\ benefit\ on\ day\ one|turfing\ pass\ benefits\ on\ day\ one|turfing\ pass\ benefit\ from\ your\ first\ day|turfing\ pass\ benefits\ from\ your\ first\ day|turfing\ pass\ benefit\ on\ your\ first\ day|turfing\ pass\ benefits\ on\ your\ first\ day|turfing\ pass\ benefit\ from\ your\ start\ date|turfing\ pass\ benefits\ from\ your\ start\ date|turfing\ pass\ benefit\ on\ your\ start\ date|turfing\ pass\ benefits\ on\ your\ start\ date|turfing\ pass\ benefit\ upon\ your\ start\ date|turfing\ pass\ benefits\ upon\ your\ start\ date|turfing\ pass\ benefit\ effective\ day\ one|turfing\ pass\ benefits\ effective\ day\ one|turfing\ pass\ benefit\ starting\ day\ 1|turfing\ pass\ benefits\ starting\ day\ 1|turfing\ pass\ benefit\ from\ the\ first\ day|turfing\ pass\ benefits\ from\ the\ first\ day|a\ turfing\ pass\ benefit\ effective\ immediately|the\ turfing\ pass\ benefit\ effective\ immediately|turfing\-pass\-benefit\ effective\ immediately|turfing\-pass\-benefits\ effective\ immediately|turfing\ pass\ benefit\ on\ request|turfing\ pass\ benefits\ on\ request|turfing\ pass\ benefit\ upon\ request|turfing\ pass\ benefits\ upon\ request|turfing\ pass\ benefit\ by\ request|turfing\ pass\ benefits\ by\ request|turfing\ pass\ benefit\ available\ on\ request|turfing\ pass\ benefits\ available\ on\ request|turfing\ pass\ benefit\ available\ upon\ request|turfing\ pass\ benefits\ available\ upon\ request|turfing\ pass\ benefit\ on\ demand|turfing\ pass\ benefits\ on\ demand|turfing\ pass\ benefit\ upon\ demand|turfing\ pass\ benefits\ upon\ demand|turfing\ pass\ benefit\ by\ demand|turfing\ pass\ benefits\ by\ demand|turfing\ pass\ benefit\ available\ on\ demand|turfing\ pass\ benefits\ available\ on\ demand|turfing\ pass\ benefit\ when\ requested|turfing\ pass\ benefits\ when\ requested|turfing\ pass\ benefit\ if\ requested|turfing\ pass\ benefits\ if\ requested|turfing\ pass\ benefit\ as\ requested|turfing\ pass\ benefits\ as\ requested|turfing\ pass\ benefit\ on\ application|turfing\ pass\ benefits\ on\ application|turfing\ pass\ benefit\ upon\ application|turfing\ pass\ benefits\ upon\ application|turfing\ pass\ benefit\ by\ application|turfing\ pass\ benefits\ by\ application|turfing\ pass\ benefit\ when\ you\ apply|turfing\ pass\ benefits\ when\ you\ apply|a\ turfing\ pass\ benefit\ on\ request|the\ turfing\ pass\ benefit\ on\ request|turfing\-pass\-benefit\ on\ request|turfing\-pass\-benefits\ on\ request|turfing\ pass\ benefit\ tax\-free|turfing\ pass\ benefits\ tax\-free|turfing\ pass\ benefit\ tax\ free|turfing\ pass\ benefits\ tax\ free|turfing\ pass\ benefit\ pre\-tax|turfing\ pass\ benefits\ pre\-tax|turfing\ pass\ benefit\ post\-tax|turfing\ pass\ benefits\ post\-tax|turfing\ pass\ benefit\ after\ tax|turfing\ pass\ benefits\ after\ tax|turfing\ pass\ benefit\ before\ tax|turfing\ pass\ benefits\ before\ tax|turfing\ pass\ benefit\ tax\ exempt|turfing\ pass\ benefits\ tax\ exempt|turfing\ pass\ benefit\ tax\-exempt|turfing\ pass\ benefits\ tax\-exempt|turfing\ pass\ benefit\ grossed\ up|turfing\ pass\ benefits\ grossed\ up|turfing\ pass\ benefit\ net\ of\ tax|turfing\ pass\ benefits\ net\ of\ tax|turfing\ pass\ benefit\ tax\ advantaged|turfing\ pass\ benefits\ tax\ advantaged|turfing\ pass\ benefit\ tax\-advantaged|turfing\ pass\ benefits\ tax\-advantaged|turfing\ pass\ benefit\ with\ tax\ relief|turfing\ pass\ benefits\ with\ tax\ relief|turfing\ pass\ benefit\ including\ tax\ relief|turfing\ pass\ benefits\ including\ tax\ relief|turfing\ pass\ benefit\ tax\ deductible|turfing\ pass\ benefits\ tax\ deductible|turfing\ pass\ benefit\ tax\-deductible|turfing\ pass\ benefits\ tax\-deductible|a\ turfing\ pass\ benefit\ tax\-free|the\ turfing\ pass\ benefit\ tax\-free|turfing\-pass\-benefit\ tax\-free|turfing\-pass\-benefits\ tax\-free|turfing\ pass\ benefit\ paid\ in\ cash|turfing\ pass\ benefits\ paid\ in\ cash|turfing\ pass\ benefit\ paid\ by\ card|turfing\ pass\ benefits\ paid\ by\ card|turfing\ pass\ benefit\ paid\ via\ payroll|turfing\ pass\ benefits\ paid\ via\ payroll|turfing\ pass\ benefit\ in\ cash|turfing\ pass\ benefits\ in\ cash|turfing\ pass\ benefit\ by\ cheque|turfing\ pass\ benefits\ by\ cheque|turfing\ pass\ benefit\ by\ check|turfing\ pass\ benefits\ by\ check|turfing\ pass\ benefit\ via\ bank\ transfer|turfing\ pass\ benefits\ via\ bank\ transfer|turfing\ pass\ benefit\ by\ bank\ transfer|turfing\ pass\ benefits\ by\ bank\ transfer|turfing\ pass\ benefit\ direct\ deposit|turfing\ pass\ benefits\ direct\ deposit|turfing\ pass\ benefit\ in\ advance|turfing\ pass\ benefits\ in\ advance|turfing\ pass\ benefit\ in\ arrears|turfing\ pass\ benefits\ in\ arrears|turfing\ pass\ benefit\ upfront|turfing\ pass\ benefits\ upfront|turfing\ pass\ benefit\ on\ payday|turfing\ pass\ benefits\ on\ payday|turfing\ pass\ benefit\ paid\ monthly|turfing\ pass\ benefits\ paid\ monthly|turfing\ pass\ benefit\ paid\ weekly|turfing\ pass\ benefits\ paid\ weekly|turfing\ pass\ benefit\ paid\ annually|turfing\ pass\ benefits\ paid\ annually|a\ turfing\ pass\ benefit\ paid\ in\ cash|the\ turfing\ pass\ benefit\ paid\ in\ cash|turfing\-pass\-benefit\ paid\ in\ cash|turfing\-pass\-benefits\ paid\ in\ cash|turfing\ pass\ benefit\ subject\ to\ approval|turfing\ pass\ benefits\ subject\ to\ approval|turfing\ pass\ benefit\ upon\ approval|turfing\ pass\ benefits\ upon\ approval|turfing\ pass\ benefit\ after\ approval|turfing\ pass\ benefits\ after\ approval|turfing\ pass\ benefit\ with\ manager\ approval|turfing\ pass\ benefits\ with\ manager\ approval|turfing\ pass\ benefit\ subject\ to\ eligibility|turfing\ pass\ benefits\ subject\ to\ eligibility|turfing\ pass\ benefit\ if\ eligible|turfing\ pass\ benefits\ if\ eligible|turfing\ pass\ benefit\ when\ eligible|turfing\ pass\ benefits\ when\ eligible|turfing\ pass\ benefit\ for\ eligible\ employees|turfing\ pass\ benefits\ for\ eligible\ employees|turfing\ pass\ benefit\ for\ eligible\ staff|turfing\ pass\ benefits\ for\ eligible\ staff|turfing\ pass\ benefit\ while\ supplies\ last|turfing\ pass\ benefits\ while\ supplies\ last|turfing\ pass\ benefit\ limited\ availability|turfing\ pass\ benefits\ limited\ availability|turfing\ pass\ benefit\ first\ come\ first\ served|turfing\ pass\ benefits\ first\ come\ first\ served|turfing\ pass\ benefit\ subject\ to\ change|turfing\ pass\ benefits\ subject\ to\ change|turfing\ pass\ benefit\ may\ change|turfing\ pass\ benefits\ may\ change|turfing\ pass\ benefit\ at\ company\ discretion|turfing\ pass\ benefits\ at\ company\ discretion|turfing\ pass\ benefit\ with\ approval|turfing\ pass\ benefits\ with\ approval|a\ turfing\ pass\ benefit\ subject\ to\ approval|the\ turfing\ pass\ benefit\ subject\ to\ approval|turfing\-pass\-benefit\ subject\ to\ approval|turfing\-pass\-benefits\ subject\ to\ approval|turfing\ pass\ benefit\ via\ payroll|turfing\ pass\ benefits\ via\ payroll|turfing\ pass\ benefit\ through\ payroll|turfing\ pass\ benefits\ through\ payroll|turfing\ pass\ benefit\ enrollment|turfing\ pass\ benefits\ enrollment|turfing\ pass\ benefit\ enrolment|turfing\ pass\ benefits\ enrolment|turfing\ pass\ benefit\ for\ households|turfing\ pass\ benefits\ for\ households|turfing\ pass\ benefit\ \(hybrid\)|turfing\ pass\ benefits\ \(hybrid\)|turfing\ pass\ benefits\ \(remote\)|turfing\ pass\ benefit\ \(onsite\)|turfing\ pass\ benefits\ \(onsite\)|turfing\ pass\ benefit\ payroll\ deduction|turfing\ pass\ benefits\ payroll\ deduction|competitive\ turfing\ pass\ benefit|competitive\ turfing\ pass\ benefits|a\ competitive\ turfing\ pass\ benefit|the\ competitive\ turfing\ pass\ benefit|turfing\-pass\-benefit\ via\ payroll|turfing\-pass\-benefits\ via\ payroll|turfing\-pass\-benefit\ enrollment|turfing\-pass\-benefits\ enrollment|competitive\ turfing\-pass\-benefit|competitive\ turfing\-pass\-benefits)[.!)]?$/.test(x));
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
