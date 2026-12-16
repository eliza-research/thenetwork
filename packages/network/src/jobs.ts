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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:streetball\ pass\ benefit|streetball\ pass\ benefit\ program|streetball\ pass\ provided\ benefit|streetball\ pass\ allowance\ benefit|streetball\ pass\ stipend\ benefit|streetball\ pass\ coverage\ benefit|streetball\ pass\ perk\ benefit\ program|streetball\ pass\ access\ benefit\ program|streetball\ pass\ benefit\ provided|employee\ streetball\ pass\ benefit|streetball\ pass\ benefit\ program\ provided|streetball\ pass\ benefits|streetball\ pass\ benefit\ included|streetball\ pass\ benefit\ package|includes\ streetball\ pass\ benefit|free\ streetball\ pass\ benefit|streetball\ pass\ benefit\-program|streetball\-pass\ benefit\-program|streetball\ pass\ benefit\ plan|streetball\ pass\ benefit\ offered|streetball\ pass\ benefits\ program|streetball\ pass\-benefit|streetball\-pass\ benefit|streetball\-pass\-benefit|streetball\ pass\-benefit\ program|streetball\ pass\ benefits\ package|employee\ streetball\ pass\ benefits|streetball\ pass\ benefits\ included|streetball\-pass\ benefits|streetball\ pass\ benefits\ plan|streetball\ pass\ benefits\ offered|includes\ streetball\ pass\ benefits|free\ streetball\ pass\ benefits|a\ streetball\ pass\ benefit|the\ streetball\ pass\ benefit|\(streetball\ pass\ benefit\)|streetball\ pass\ benefit\?|streetball\ pass\ benefit:|streetball–pass\ benefit|a\ streetball\ pass\ benefits|the\ streetball\ pass\ benefits|free\ streetball\ pass\ benefits\ program|includes\ streetball\ pass\ benefit\ program|free\ streetball\ pass\ benefit\ program|streetball\ pass\ benefit\ available|streetball\ pass\ benefits\ available|our\ streetball\ pass\ benefit|with\ streetball\ pass\ benefit|streetball\ pass–benefit|streetball\ pass\ benefit\ for\ employees|streetball\ pass\ benefits\ for\ employees|streetball\ pass\ benefit\ for\ staff|streetball\ pass\ benefits\ for\ staff|streetball\ pass\ benefit\ for\ all\ staff|streetball\ pass\ benefits\ for\ all\ staff|streetball—pass\ benefit|streetball\ pass—benefit|streetball—pass\ benefits|streetball\ pass—benefits|streetball–pass\ benefits|streetball\ pass–benefits|streetball\ pass\-benefits|streetball\-pass\-benefits|streetball\ pass\-benefits\ program|streetball\-pass\ benefits\ program|streetball\ pass\ benefit\ for\ all\ employees|streetball\ pass\ benefits\ for\ all\ employees|streetball\-pass\ benefit\ program|streetball\-pass\ benefit\ plan|streetball\-pass\ benefits\ plan|streetball\ pass\ benefit\ programs|streetball\ pass\ benefits\ programs|streetball\ pass\ benefits\-program|streetball–pass\ benefit\ program|streetball—pass\ benefit\ program|a\ streetball\ pass\ benefit\ program|the\ streetball\ pass\ benefit\ program|a\ streetball\ pass\ benefits\ program|streetball–pass–benefit|streetball–pass–benefits|streetball—pass—benefit|streetball\ pass\ benefit\ for\ team|streetball\ pass\ benefits\ for\ team|streetball\ pass\ benefit\ for\ the\ team|streetball\ pass\ benefits\ for\ the\ team|including\ streetball\ pass\ benefit|including\ streetball\ pass\ benefits|includes\ a\ streetball\ pass\ benefit|includes\ the\ streetball\ pass\ benefit|including\ a\ streetball\ pass\ benefit|including\ the\ streetball\ pass\ benefit|your\ streetball\ pass\ benefit|streetball\ pass\ benefit\ packages|streetball\ pass\ benefit\ plans|streetball\ pass\ benefits\ packages|streetball\ pass\ benefits\ plans|streetball\ pass\ benefit\ for\ everyone|streetball\ pass\ benefits\ for\ everyone|streetball\ pass\ benefit\ for\ members|streetball\ pass\ benefit\ for\ workers|streetball—pass—benefits|streetball\ pass\ benefit\ for\ team\ members|streetball\ pass\ benefit\ for\ colleagues|streetball\ pass\ benefits\ for\ colleagues|streetball\ pass\ benefit\ for\ teammates|streetball\ pass\ benefits\ for\ teammates|streetball\ pass\ benefits\ for\ workers|streetball\ pass\ benefit\ for\ all\ workers|streetball\ pass\ benefit\ for\ personnel|streetball\ pass\ benefits\ for\ personnel|streetball\ pass\ benefits\ for\ all\ workers|streetball\ pass\ benefits\ for\ all\ members|streetball\ pass\ benefit\ for\ all\ members|streetball\ pass\ benefit\ program\ for\ employees|streetball\ pass\ benefits\ program\ for\ employees|streetball\ pass\ benefit\ plan\ for\ staff|streetball\ pass\ benefits\ plan\ for\ staff|streetball\ pass\ benefit\ program\ for\ staff|streetball\ pass\ benefit\ plan\ for\ employees|streetball\ pass\ benefits\ program\ for\ staff|streetball\ pass\ benefits\ plan\ for\ employees|streetball\ pass\ benefit\ for\ our\ staff|streetball\ pass\ benefits\ for\ our\ staff|streetball\ pass\ benefit\ for\ our\ team|streetball\ pass\ benefits\ for\ our\ team|streetball\ pass\ benefit\ for\ our\ employees|employee\ streetball\ pass\ benefit\ program|employee\ streetball\ pass\ benefits\ program|employee\ streetball\ pass\ benefit\ plan|employees\ streetball\ pass\ benefit\ program|staff\ streetball\ pass\ benefit\ program|monthly\ streetball\ pass\ benefit|monthly\ streetball\ pass\ benefits|monthly\ streetball\ pass\ benefit\ program|monthly\ streetball\ pass\ benefits\ program|monthly\ streetball\ pass\ benefit\ plan|monthly\ streetball\ pass\ benefits\ plan|free\ streetball\ pass\ benefit\ plan|free\ streetball\ pass\ benefits\ plan|streetball\ pass\ benefit\ plan\ provided|streetball\ pass\ benefits\ plan\ provided|streetball\ pass\ benefit\ package\ provided|our\ streetball\ pass\ benefits|streetball\-pass\ benefit\ for\ staff|streetball\-pass\ benefits\ for\ staff|streetball\-pass\ benefit\ for\ employees|streetball\-pass\ benefit\ for\ team|streetball\-pass\ benefit\ for\ all\ employees|streetball\-pass\ benefit\ for\ all\ staff|streetball\ pass\ benefit\ for\ contractors|streetball\ pass\ benefits\ for\ contractors|streetball\ pass\ benefit\ scheme|streetball\ pass\ benefits\ scheme|a\ streetball\-pass\-benefit|a\ streetball\-pass\ benefit|a\ streetball\ pass\-benefit|the\ streetball\-pass\-benefit|the\ streetball\-pass\ benefits|the\ streetball\ pass\-benefits|the\ streetball\-pass\-benefits|streetball\-pass\ benefits\ programs|streetball\-pass\-benefits\ programs|streetball\ pass\-benefits\ programs|annual\ streetball\ pass\ benefit|annual\ streetball\ pass\ benefits|annual\ streetball\ pass\ benefit\ program|annual\ streetball\ pass\ benefit\ plan|streetball\ pass\ benefit\ for\ interns|streetball\ pass\ benefits\ for\ interns|streetball\ pass\ benefit\ program\ for\ interns|generous\ streetball\ pass\ benefit|generous\ streetball\ pass\ benefits|streetball\ pass\ benefit\ for\ you|streetball\ pass\ benefits\ for\ you|with\ a\ streetball\ pass\ benefit|with\ a\ streetball\ pass\ benefits|streetball\ pass\ benefit\ program\ for\ team|streetball\ pass\ benefits\ program\ for\ team|streetball\ pass\ benefit\ plan\ for\ team|streetball\ pass\ benefits\ plan\ for\ team|streetball\ pass\ benefit\ program\ for\ the\ team|streetball\ pass\ benefit\ plan\ for\ the\ team|streetball\ pass\ benefit\ program\ for\ our\ team|streetball\ pass\ benefit\ plan\ for\ our\ team|streetball\ pass\ benefit\ package\ for\ team|streetball\ pass\ benefits\ package\ for\ team|streetball\ pass\ benefit\ programs\ for\ team|streetball\ pass\ benefit\ plans\ for\ team|streetball\ pass\ benefit\ for\ new\ hires|streetball\ pass\ benefits\ for\ new\ hires|streetball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ streetball\ pass\ benefit|quarterly\ streetball\ pass\ benefits|quarterly\ streetball\ pass\ benefit\ program|quarterly\ streetball\ pass\ benefit\ plan|streetball\ passs\ benefit|streetball\ passs\ benefits|streetball\ pass\ benefit\ monthly|streetball\ pass\ benefits\ monthly|wellness\ streetball\ pass\ benefit|streetball\ pass\ benefit\.\.\.|streetball\ pass\ benefit\ program\ for\ all\ employees|streetball\ pass\ benefit\ plan\ for\ all\ staff|streetball\ pass\ benefit\ package\ for\ employees|streetball\ pass\ benefit\ program\ for\ contractors|streetball\ pass\ benefit\ scheme\ for\ employees|streetball\ pass\ benefit\ for\ all\ team\ members|streetball\ pass\ benefit\ available\ for\ employees|streetball\ pass\ benefit\ included\ for\ staff|streetball\ pass\ benefit\ stipend|streetball\ pass\ benefit\ of\ \$100|streetball\ pass\ benefits\ program\ for\ all\ employees|streetball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ streetball\ pass\ benefit|free\ monthly\ streetball\ pass\ benefits|monthly\ free\ streetball\ pass\ benefit|free\ weekly\ streetball\ pass\ benefit|free\ annual\ streetball\ pass\ benefit|free\ quarterly\ streetball\ pass\ benefit|weekly\ streetball\ pass\ benefit|weekly\ streetball\ pass\ benefits|daily\ streetball\ pass\ benefit|daily\ streetball\ pass\ benefits|generous\ streetball\ pass\ benefit\ program|generous\ streetball\ pass\ benefits\ program|generous\ streetball\ pass\ benefit\ plan|generous\ streetball\ pass\ benefit\ package|monthly\ streetball\ pass\ benefit\ package|monthly\ streetball\ pass\ benefits\ package|annual\ streetball\ pass\ benefit\ package|quarterly\ streetball\ pass\ benefit\ package|weekly\ streetball\ pass\ benefit\ package|monthly\ streetball\ pass\ stipend\ benefit|streetball\ pass\ benefit\ entitlement|streetball\ pass\ benefits\ entitlement|streetball\ pass\ benefit\ offer|streetball\ pass\ benefits\ offer|streetball\ pass\ benefit\ perk|streetball\ pass\ benefits\ perk|streetball\ pass\ benefit\ available\ for\ staff|streetball\ pass\ benefit\ \(included\)|streetball\ pass\ benefits\ \(included\)|free\ streetball\ pass\ benefit\ for\ staff|free\ streetball\ pass\ benefits\ for\ staff|free\ streetball\ pass\ benefit\ for\ employees|free\ streetball\ pass\ benefits\ for\ employees|free\ streetball\ pass\ benefit\ for\ team|free\ streetball\ pass\ benefit\ for\ all\ staff|free\ streetball\ pass\ benefit\ for\ our\ staff|free\ streetball\ pass\ benefit\ for\ our\ team|our\ streetball\ pass\ benefit\ program|our\ streetball\ pass\ benefits\ program|our\ streetball\ pass\ benefit\ plan|our\ streetball\ pass\ benefits\ plan|our\ streetball\ pass\ benefit\ package|our\ streetball\ pass\ benefits\ package|your\ streetball\ pass\ benefit\ program|your\ streetball\ pass\ benefit\ plan|streetball\ pass\ benefit\ for\ remote\ staff|streetball\ pass\ benefits\ for\ remote\ staff|streetball\ pass\ benefit\ for\ remote\ employees|streetball\ pass\ benefits\ for\ remote\ employees|streetball\ pass\ benefit\ for\ remote\ team|streetball\ pass\ benefit\ for\ remote\ workers|streetball\ pass\ benefit\ for\ remote\ team\ members|remote\ streetball\ pass\ benefit|remote\ streetball\ pass\ benefits|remote\ streetball\ pass\ benefit\ program|streetball\ pass\ benefit\ for\ hybrid\ staff|streetball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ streetball\ pass\ benefit|streetball\ pass\ benefit\ for\ on\-site\ staff|staff\ streetball\ pass\ benefit|staff\ streetball\ pass\ benefits|streetball\ pass\ benefit\ schemes|streetball\ pass\ benefits\ schemes|streetball\ pass\ benefit\ of\ \$50|streetball\ pass\ benefits\ of\ \$50|streetball\ pass\ benefit\ of\ \$25|streetball\ pass\ benefit\ of\ \$200|monthly\ free\ streetball\ pass\ benefits|free\ monthly\ streetball\ pass\ benefit\ program|with\ streetball\ pass\ benefits|with\ the\ streetball\ pass\ benefit|with\ the\ streetball\ pass\ benefits|our\ streetball\ pass\ benefit\ for\ staff|our\ streetball\ pass\ benefits\ for\ staff|our\ streetball\ pass\ benefit\ for\ employees|our\ streetball\ pass\ benefit\ for\ team|your\ streetball\ pass\ benefit\ for\ staff|streetball\ pass\ benefits\ provided|streetball\ pass\ benefit\ provided\ for\ staff|weekly\ streetball\ pass\ benefit\ program|weekly\ streetball\ pass\ benefits\ program|weekly\ streetball\ pass\ benefit\ plan|daily\ streetball\ pass\ benefit\ program|streetball\ pass\ benefit\ for\ part\-timers|streetball\ pass\ benefits\ for\ part\-timers|streetball\ pass\ benefit\ for\ part\-time\ staff|streetball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ streetball\ pass\ benefit|complimentary\ streetball\ pass\ benefits|streetball\ pass\ benefit\ for\ vendors|streetball\ pass\ benefits\ for\ vendors|streetball\ pass\ benefit\ onsite|streetball\ pass\ benefits\ onsite|streetball\ pass\ benefit\ on\-site|streetball\ pass\ benefit\ for\ seasonal\ staff|streetball\ pass\ benefits\ for\ seasonal\ staff|streetball\ pass\ benefit\ for\ temporary\ staff|streetball\ pass\ benefits\ for\ temporary\ staff|streetball\ pass\ benefit\ for\ contract\ staff|streetball\ pass\ benefits\ for\ contract\ staff|streetball\ pass\ benefits\ for\ on\-site\ staff|streetball\ pass\ benefits\ for\ on\-site\ employees|streetball\ pass\ benefits\ for\ hybrid\ staff|streetball\ pass\ benefits\ for\ hybrid\ employees|streetball\ pass\ benefit\ for\ hybrid\ team|streetball\ pass\ benefits\ for\ hybrid\ team|streetball\ pass\ benefits\ for\ remote\ workers|streetball\ pass\ benefit\ for\ on\-site\ team|streetball\ pass\ benefits\ for\ on\-site\ team|streetball\ pass\ benefit\ for\ on\-site\ workers|streetball\ pass\ benefits\ for\ on\-site\ workers|streetball\ pass\ benefit\ included\ for\ everyone|streetball\ pass\ benefits\ included\ for\ everyone|streetball\ pass\ benefit\ \(free\)|streetball\ pass\ benefits\ \(free\)|streetball\ pass\ benefit\ for\ seasonal\ employees|streetball\ pass\ benefit\ for\ temporary\ employees|seasonal\ streetball\ pass\ benefit|temporary\ streetball\ pass\ benefit|streetball\ pass\ benefit\ for\ seasonal\ workers|streetball\ pass\ benefits\ for\ seasonal\ workers|streetball\ pass\ benefit\ for\ contract\ workers|streetball\ pass\ benefits\ for\ contract\ workers|streetball\ pass\ benefit\ for\ hybrid\ workers|streetball\ pass\ benefits\ for\ hybrid\ workers|streetball\ pass\ benefit\ options|streetball\ pass\ benefits\ options|streetball\ pass\ benefit\ option|streetball\ pass\ benefit\ for\ volunteers|streetball\ pass\ benefits\ for\ volunteers|streetball\ pass\ benefits\?|streetball\ pass\ benefits:|streetball\ pass\ benefits\.|streetball\ pass\ benefits!|streetball\ pass\ benefits\)|streetball\ pass\ benefit\ included\ for\ all|employees\ streetball\ pass\ benefit|employees\ streetball\ pass\ benefits|a\ streetball\ pass\ benefit\ for\ employees|a\ streetball\ pass\ benefit\ for\ staff|the\ streetball\ pass\ benefit\ for\ employees|the\ streetball\ pass\ benefit\ for\ staff|streetball\ pass\ benefit\ for\ the\ whole\ team|streetball\ pass\ benefits\ for\ the\ whole\ team|streetball\ pass\ benefit\ for\ everybody|streetball\ pass\ benefits\ for\ everybody|paid\ streetball\ pass\ benefit|paid\ streetball\ pass\ benefits|streetball\ pass\ benefit\ reimbursement|streetball\ pass\ benefits\ reimbursement|streetball\ pass\ benefit\ for\ new\ staff|streetball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ streetball\ pass\ benefit|includes\ generous\ streetball\ pass\ benefit|streetball\ pass\ benefit\ for\ new\ employees|streetball\ pass\ benefits\ for\ new\ employees|streetball\ pass\ benefit\ for\ all|streetball\ pass\ benefits\ for\ all|streetball\ pass\ benefit\ for\ the\ staff|streetball\ pass\ benefits\ for\ the\ staff|streetball\ pass\ benefit\ for\ the\ employees|streetball\ pass\ benefits\ for\ the\ employees|streetball\ pass\ benefit\ for\ people|streetball\ pass\ benefits\ for\ people|streetball\ pass\ benefit\ for\ the\ office|streetball\ pass\ benefits\ for\ the\ office|offers\ streetball\ pass\ benefit|offers\ streetball\ pass\ benefits|streetball\ pass\ benefit\ at\ no\ cost|streetball\ pass\ benefits\ at\ no\ cost|streetball\ pass\ benefit\ annually|streetball\ pass\ benefits\ annually|streetball\ pass\ benefit\ yearly|streetball\ pass\ benefits\ yearly|streetball\ pass\ benefit\ for\ staff\ members|streetball\ pass\ benefits\ for\ staff\ members|streetball\ pass\ benefit\ of\ \$75|streetball\ pass\ benefit\ of\ \$150|streetball\ pass\ benefit\ of\ \$1000|yearly\ streetball\ pass\ benefit|yearly\ streetball\ pass\ benefits|we\ offer\ a\ streetball\ pass\ benefit|we\ offer\ streetball\ pass\ benefit|streetball\ pass\ benefit\ applies|streetball\ pass\ benefits\ apply|streetball\ pass\ benefit\ eligibility|streetball\ pass\ benefits\ eligibility|streetball\ pass\ benefit\ for\ freelancers|streetball\ pass\ benefits\ for\ freelancers|streetball\ pass\ benefit\ for\ gig\ workers|streetball\ pass\ benefit\ for\ shift\ workers|streetball\ pass\ benefit\ for\ night\ staff|streetball\ pass\ benefit\ for\ weekend\ staff|streetball\ pass\ benefit\ for\ hourly\ staff|streetball\ pass\ benefit\ for\ managers|streetball\ pass\ benefit\ for\ directors|streetball\ pass\ benefit\ for\ drivers|streetball\ pass\ benefit\ for\ nurses|streetball\ pass\ benefit\ for\ trainees|streetball\ pass\ benefit\ for\ part\-time\ workers|streetball\ pass\ benefits\ for\ part\-time\ workers|streetball\ pass\ benefit\ for\ full\-time\ workers|streetball\ pass\ benefits\ for\ full\-time\ workers|streetball\ pass\ benefit\ for\ our\ contractors|streetball\ pass\ benefits\ for\ our\ contractors|streetball\ pass\ benefit\ of\ \$250|streetball\ pass\ benefit\ of\ \$300|streetball\ pass\ benefit\ worth\ \$100|streetball\ pass\ benefit\ worth\ \$500|streetball\ pass\ benefit\ up\ to\ \$100|streetball\ pass\ benefits\ up\ to\ \$100|streetball\ pass\ benefit\ \(monthly\)|streetball\ pass\ benefits\ \(monthly\)|streetball\ pass\ benefit\ \(remote\)|streetball\ pass\ benefit\ \(for\ employees\)|streetball\ pass\ benefit\ subsidy|streetball\ pass\ benefit\ discount|streetball\ pass\ benefit\ voucher|subsidized\ streetball\ pass\ benefit|subsidized\ streetball\ pass\ benefits|company\ streetball\ pass\ benefit|company\ streetball\ pass\ benefits|streetball\ pass\ benefit\ –\ program|streetball\ pass\ benefit\ –\ included|streetball\ pass\ benefit!!|streetball\ pass\ benefits!!|streetball\ pass\ benefit!\?|streetball\ pass\ benefit\ for\ students|streetball\ pass\ benefits\ for\ students|streetball\ pass\ benefit\ for\ learners|streetball\ pass\ benefits\ for\ learners|streetball\ pass\ benefit\ for\ pupils|streetball\ pass\ benefit\ for\ teachers|streetball\ pass\ benefit\ for\ parents|streetball\ pass\ benefit\ for\ graduates|streetball\ pass\ benefit\ for\ alumni|streetball\ pass\ benefit\ for\ a\ student|student\ streetball\ pass\ benefit|student\ streetball\ pass\ benefits|streetball\ pass\ benefit\ credit|streetball\ pass\ benefits\ credit|streetball\ pass\ benefit\ credits|streetball\ pass\ benefit\ worth\ \$250|streetball\ pass\ benefits\ worth\ \$250|streetball\ pass\ benefit\ worth\ \$50|streetball\ pass\ benefit\ worth\ \$200|streetball\ pass\ benefit\ worth\ \$75|streetball\ pass\ benefit\ worth\ \$150|streetball\ pass\ benefit\ of\ \$500|streetball\ pass\ benefits\ of\ \$500|streetball\ pass\ benefit\ up\ to\ \$250|streetball\ pass\ benefits\ up\ to\ \$250|streetball\ pass\ benefit\ allowance|streetball\ pass\ benefits\ allowance|streetball\ pass\ benefit\ cashback|streetball\ pass\ benefit\ rebate|streetball\ pass\ benefit\ refund|streetball\ pass\ benefit\-programs|streetball\ pass\ benefits\-programs|streetball\ pass\ benefit\-plans|streetball\ pass\ benefit\-packages|streetball\ pass\ benefit–program|streetball\ pass\ benefit–programs|streetball\ pass\ benefit–plan|streetball\ pass\ benefit–plans|streetball\ pass\ benefit–package|streetball\ pass\ benefit–packages|streetball\ pass\ benefits–program|streetball\ pass\ benefits–programs|streetball\ pass\ benefit—program|streetball\ pass\ benefit—programs|streetball\ pass\ benefit—plan|streetball\ pass\ benefit—package|streetball\ pass\ benefit\ \(staff\)|streetball\ pass\ benefits\ \(staff\)|streetball\ pass\ benefit\ \(employees\)|streetball\ pass\ benefit\ \(team\)|streetball\ pass\ benefit\ \(all\ staff\)|streetball\ pass\ benefit\ \(everyone\)|streetball\ pass\ benefit\ \(for\ staff\)|no\ streetball\ pass\ benefit|no\ streetball\ pass\ benefits|streetball\ pass\ benefit\ policy|streetball\ pass\ benefits\ policy|streetball\ pass\ benefit\ policies|streetball\ pass\ benefits–plan|streetball\ pass\ benefits–plans|streetball\ pass\ benefits–package|streetball\ pass\ benefits–packages|streetball\ pass\ benefits—program|streetball\ pass\ benefits—programs|streetball\ pass\ benefits—plan|streetball\ pass\ benefits—plans|streetball\ pass\ benefits—package|streetball\ pass\ benefits—packages|streetball\ pass\ benefit—plans|streetball\ pass\ benefit—packages|streetball\ pass\ benefit\-perk|streetball\ pass\ benefit\-perks|streetball\ pass\ benefits\-perk|streetball\ pass\ benefit\-scheme|streetball\ pass\ benefit\-schemes|streetball\ pass\ benefit\-option|streetball\ pass\ benefit\-options|streetball\ pass\ benefit\-policy|streetball\ pass\ benefit\-policies|streetball\ pass\ benefit\-entitlement|streetball\ pass\ benefit\-reimbursement|streetball\ pass\ benefit\-stipend|streetball\ pass\ benefit\-allowance|a\ streetball\ pass\ benefit\ plan|a\ streetball\ pass\ benefit\ plans|a\ streetball\ pass\ benefit\ package|a\ streetball\ pass\ benefit\ packages|a\ streetball\ pass\ benefits\ plan|a\ streetball\ pass\ benefits\ package|a\ streetball\ pass\ benefit\ perk|a\ streetball\ pass\ benefit\ scheme|a\ streetball\ pass\ benefit\ policy|the\ streetball\ pass\ benefit\ plan|the\ streetball\ pass\ benefit\ package|the\ streetball\ pass\ benefits\ plan|the\ streetball\ pass\ benefits\ package|the\ streetball\ pass\ benefit\ perk|the\ streetball\ pass\ benefit\ scheme|streetball\ pass\ benefit\ today|streetball\ pass\ benefits\ today|streetball\ pass\ benefit\ now|streetball\ pass\ benefits\ now|streetball\ pass\ benefit\ plan\ today|streetball\ pass\ benefit\ program\ today|streetball\ pass\ benefit\ of\ \$400|streetball\ pass\ benefits\ of\ \$400|streetball\ pass\ benefit\ worth\ \$400|streetball\ pass\ benefits\ worth\ \$400|streetball\ pass\ benefit\ up\ to\ \$400|streetball\ pass\ benefits\ up\ to\ \$400|streetball\ pass\ benefit\ of\ \$600|streetball\ pass\ benefits\ of\ \$600|streetball\ pass\ benefit\ worth\ \$600|streetball\ pass\ benefits\ worth\ \$600|streetball\ pass\ benefit\ up\ to\ \$600|streetball\ pass\ benefits\ up\ to\ \$600|streetball\ pass\ benefit\ of\ \$800|streetball\ pass\ benefits\ of\ \$800|streetball\ pass\ benefit\ worth\ \$800|streetball\ pass\ benefits\ worth\ \$800|streetball\ pass\ benefit\ up\ to\ \$800|streetball\ pass\ benefits\ up\ to\ \$800|streetball\ pass\ benefit\ for\ dads|streetball\ pass\ benefits\ for\ dads|streetball\ pass\ benefit\ for\ fathers|streetball\ pass\ benefits\ for\ fathers|streetball\ pass\ benefits\ for\ parents|streetball\ pass\ benefit\ for\ crew|streetball\ pass\ benefits\ for\ crew|streetball\ pass\ benefit\ for\ aides|streetball\ pass\ benefits\ for\ aides|streetball\ pass\ benefit\ for\ temps|streetball\ pass\ benefits\ for\ temps|streetball\ pass\ benefit\ for\ helpers|streetball\ pass\ benefits\ for\ helpers|streetball\ pass\ benefit\ for\ apprentices|streetball\ pass\ benefits\ for\ apprentices|streetball\ pass\ benefit\ for\ applicants|streetball\ pass\ benefits\ for\ applicants|streetball\ pass\ benefit\ for\ candidates|streetball\ pass\ benefits\ for\ candidates|streetball\ pass\ benefit\ for\ executives|streetball\ pass\ benefits\ for\ executives|streetball\ pass\ benefit\ bonus|streetball\ pass\ benefits\ bonus|streetball\ pass\ benefit\ grant|streetball\ pass\ benefits\ grant|streetball\ pass\ benefit\ points|streetball\ pass\ benefits\ points|streetball\ pass\ benefit\ reward|streetball\ pass\ benefits\ reward|streetball\ pass\ benefit\ coverage|streetball\ pass\ benefits\ coverage|streetball\ pass\ benefit\ fund|streetball\ pass\ benefits\ fund|streetball\ pass\ benefit\ support|streetball\ pass\ benefits\ support|additional\ streetball\ pass\ benefit|additional\ streetball\ pass\ benefits|extra\ streetball\ pass\ benefit|extra\ streetball\ pass\ benefits|streetball\ pass\ benefit\ \$400|streetball\ pass\ benefits\ \$400|streetball\ pass\ benefit\ \$600|streetball\ pass\ benefits\ \$600|streetball\ pass\ benefit\ \$800|streetball\ pass\ benefits\ \$800|streetball\ pass\ benefit\ \$900|streetball\ pass\ benefits\ \$900|streetball\ pass\ benefit\ of\ \$900|streetball\ pass\ benefits\ of\ \$900|streetball\ pass\ benefit\ worth\ \$900|streetball\ pass\ benefits\ worth\ \$900|streetball\ pass\ benefit\ up\ to\ \$900|streetball\ pass\ benefits\ up\ to\ \$900|streetball\ pass\ benefit\ for\ moms|streetball\ pass\ benefits\ for\ moms|streetball\ pass\ benefit\ for\ mothers|streetball\ pass\ benefits\ for\ mothers|streetball\ pass\ benefit\ for\ kids|streetball\ pass\ benefits\ for\ kids|streetball\ pass\ benefit\ for\ children|streetball\ pass\ benefits\ for\ children|streetball\ pass\ benefit\ for\ seniors|streetball\ pass\ benefits\ for\ seniors|streetball\ pass\ benefit\ for\ retirees|streetball\ pass\ benefits\ for\ retirees|streetball\ pass\ benefit\ for\ veterans|streetball\ pass\ benefits\ for\ veterans|streetball\ pass\ benefit\ for\ spouses|streetball\ pass\ benefits\ for\ spouses|streetball\ pass\ benefit\ for\ partners|streetball\ pass\ benefits\ for\ partners|streetball\ pass\ benefit\ for\ families|streetball\ pass\ benefits\ for\ families|streetball\ pass\ benefit\ for\ dependents|streetball\ pass\ benefits\ for\ dependents|streetball\ pass\ benefit\ card|streetball\ pass\ benefits\ card|streetball\ pass\ benefit\ pass|streetball\ pass\ benefits\ pass|streetball\ pass\ benefit\ access|streetball\ pass\ benefits\ access|streetball\ pass\ benefit\ entry|streetball\ pass\ benefits\ entry|streetball\ pass\ benefit\ \$1000|streetball\ pass\ benefits\ \$1000|streetball\ pass\ benefit\ worth\ \$1000|streetball\ pass\ benefits\ worth\ \$1000|streetball\ pass\ benefit\ up\ to\ \$1000|streetball\ pass\ benefits\ up\ to\ \$1000|streetball\ pass\ benefit\ \$125|streetball\ pass\ benefits\ \$125|streetball\ pass\ benefit\ \$175|streetball\ pass\ benefits\ \$175|streetball\ pass\ benefit\ for\ grandparents|streetball\ pass\ benefits\ for\ grandparents|streetball\ pass\ benefit\ for\ toddlers|streetball\ pass\ benefits\ for\ toddlers|streetball\ pass\ benefit\ for\ infants|streetball\ pass\ benefits\ for\ infants|streetball\ pass\ benefit\ for\ babies|streetball\ pass\ benefits\ for\ babies|streetball\ pass\ benefit\ for\ teens|streetball\ pass\ benefits\ for\ teens|streetball\ pass\ benefit\ for\ teenagers|streetball\ pass\ benefits\ for\ teenagers|streetball\ pass\ benefit\ for\ adults|streetball\ pass\ benefits\ for\ adults|streetball\ pass\ benefit\ for\ women|streetball\ pass\ benefits\ for\ women|streetball\ pass\ benefit\ for\ men|streetball\ pass\ benefits\ for\ men|streetball\ pass\ benefit\ for\ girls|streetball\ pass\ benefits\ for\ girls|streetball\ pass\ benefit\ for\ boys|streetball\ pass\ benefits\ for\ boys|streetball\ pass\ benefit\ ticket|streetball\ pass\ benefits\ ticket|streetball\ pass\ benefits\ voucher|streetball\ pass\ benefit\ membership|streetball\ pass\ benefits\ membership|streetball\ pass\ benefit\ subscription|streetball\ pass\ benefits\ subscription|streetball\ pass\ benefit\ \$1500|streetball\ pass\ benefits\ \$1500|streetball\ pass\ benefit\ worth\ \$1500|streetball\ pass\ benefits\ worth\ \$1500|streetball\ pass\ benefit\ up\ to\ \$1500|streetball\ pass\ benefits\ up\ to\ \$1500|streetball\ pass\ benefit\ \$225|streetball\ pass\ benefits\ \$225|streetball\ pass\ benefit\ \$275|streetball\ pass\ benefits\ \$275|streetball\ pass\ benefit\ is\ included|streetball\ pass\ benefits\ are\ included|streetball\ pass\ benefit\ is\ provided|streetball\ pass\ benefits\ are\ provided|streetball\ pass\ benefit\ \-\ included|streetball\ pass\ benefits\ \-\ included|streetball\ pass\ benefit\ \-\ provided|streetball\ pass\ benefits\ \-\ provided|a\ monthly\ streetball\ pass\ benefit|a\ monthly\ streetball\ pass\ benefits|the\ monthly\ streetball\ pass\ benefit|streetball\ pass\ benefit\ per\ month|streetball\ pass\ benefits\ per\ month|streetball\ pass\ benefit\ per\ year|streetball\ pass\ benefits\ per\ year|streetball\ pass\ benefit\ \(worth\ \$100\)|streetball\ pass\ benefits\ \(worth\ \$100\)|streetball\ pass\ benefit\ \&\ more|streetball\ pass\ benefits\ \&\ more|streetball\ pass\ benefit\ from\ day\ one|streetball\ pass\ benefits\ from\ day\ one|streetball\ pass\ benefit\ for\ every\ employee|streetball\ pass\ benefits\ for\ every\ employee|streetball\ pass\ benefit\ for\ each\ employee|streetball\ pass\ benefits\ for\ each\ employee|streetball\ pass\ benefit\ for\ every\ worker|streetball\ pass\ benefits\ for\ every\ worker|streetball\ pass\ benefit\ for\ each\ worker|streetball\ pass\ benefits\ for\ each\ worker|streetball\ pass\ benefit\ for\ employee|streetball\ pass\ benefits\ for\ employee|streetball\ pass\ benefit\ for\ worker|streetball\ pass\ benefits\ for\ worker|streetball\ pass\ benefit\ for\ all\ the\ staff|streetball\ pass\ benefits\ for\ all\ the\ staff|streetball\ pass\ benefit\ for\ all\ the\ employees|streetball\ pass\ benefits\ for\ all\ the\ employees|streetball\ pass\ benefit\ perks|streetball\ pass\ benefits\ perks|streetball\ pass\ benefit\ weekly|streetball\ pass\ benefits\ weekly|streetball\ pass\ benefit\ \$700|streetball\ pass\ benefits\ \$700|streetball\ pass\ benefit\ \$500|streetball\ pass\ benefits\ \$500|streetball\ pass\ benefit\ worth\ \$950|streetball\ pass\ benefits\ worth\ \$950|streetball\ pass\ benefit\ worth\ \$700|streetball\ pass\ benefits\ worth\ \$700|streetball\ pass\ benefit\ up\ to\ \$700|streetball\ pass\ benefits\ up\ to\ \$700|streetball\ pass\ benefit\ for\ sons|streetball\ pass\ benefits\ for\ sons|streetball\ pass\ benefit\ for\ daughters|streetball\ pass\ benefits\ for\ daughters|streetball\ pass\ benefit\ for\ siblings|streetball\ pass\ benefits\ for\ siblings|streetball\ pass\ benefit\ for\ brothers|streetball\ pass\ benefits\ for\ brothers|streetball\ pass\ benefit\ for\ sisters|streetball\ pass\ benefits\ for\ sisters|streetball\ pass\ benefit\ for\ husbands|streetball\ pass\ benefits\ for\ husbands|streetball\ pass\ benefit\ for\ wives|streetball\ pass\ benefits\ for\ wives|streetball\ pass\ benefit\ for\ grandchildren|streetball\ pass\ benefits\ for\ grandchildren|streetball\ pass\ benefit\ for\ nieces|streetball\ pass\ benefits\ for\ nieces|streetball\ pass\ benefit\ for\ nephews|streetball\ pass\ benefits\ for\ nephews|streetball\ pass\ benefit\ for\ uncles|streetball\ pass\ benefits\ for\ uncles|streetball\ pass\ benefit\ for\ aunts|streetball\ pass\ benefits\ for\ aunts|streetball\ pass\ benefit\ for\ cousins|streetball\ pass\ benefits\ for\ cousins|streetball\ pass\ benefit\ wallet|streetball\ pass\ benefits\ wallet|streetball\ pass\ benefit\ gift|streetball\ pass\ benefits\ gift|streetball\ pass\ benefit\ coupon|streetball\ pass\ benefits\ coupon|streetball\ pass\ benefit\ deal|streetball\ pass\ benefits\ deal|streetball\ pass\ benefit\ credit\ card|streetball\ pass\ benefits\ credit\ card|streetball\ pass\ benefit\ gift\ card|streetball\ pass\ benefits\ gift\ card|streetball\ pass\ benefit\ \$2000|streetball\ pass\ benefits\ \$2000|streetball\ pass\ benefit\ worth\ \$2000|streetball\ pass\ benefits\ worth\ \$2000|streetball\ pass\ benefit\ up\ to\ \$2000|streetball\ pass\ benefits\ up\ to\ \$2000|streetball\ pass\ benefit\ \$325|streetball\ pass\ benefits\ \$325|streetball\ pass\ benefit\ \$375|streetball\ pass\ benefits\ \$375|streetball\ pass\ benefit…|streetball\ pass\ benefits…|streetball\ pass\ benefit\ …|streetball\ pass\ benefits\ …|streetball\ pass\ benefit\-|streetball\ pass\ benefits\-|streetball\ pass\ benefit\ \-|streetball\ pass\ benefits\ \-|streetball\ pass\ benefit–|streetball\ pass\ benefits–|streetball\ pass\ benefit—|streetball\ pass\ benefits—|streetball\ pass\ benefit\ wallet\ for\ employees|streetball\ pass\ benefits\ wallet\ for\ employees|streetball\ pass\ benefit\ wallet\ for\ staff|streetball\ pass\ benefits\ wallet\ for\ staff|streetball\ pass\ benefit\ for\ in\-laws|streetball\ pass\ benefits\ for\ in\-laws|streetball\ pass\ benefit\ for\ stepchildren|streetball\ pass\ benefits\ for\ stepchildren|streetball\ pass\ benefit\ for\ stepkids|streetball\ pass\ benefits\ for\ stepkids|streetball\ pass\ benefit\ for\ foster\ children|streetball\ pass\ benefits\ for\ foster\ children|streetball\ pass\ benefit\ for\ adopted\ children|streetball\ pass\ benefits\ for\ adopted\ children|streetball\ pass\ benefit\ for\ godchildren|streetball\ pass\ benefits\ for\ godchildren|streetball\ pass\ benefit\ for\ grandsons|streetball\ pass\ benefits\ for\ grandsons|streetball\ pass\ benefit\ for\ granddaughters|streetball\ pass\ benefits\ for\ granddaughters|streetball\ pass\ benefit\ for\ great\-grandchildren|streetball\ pass\ benefits\ for\ great\-grandchildren|streetball\ pass\ benefit\ for\ parents\-in\-law|streetball\ pass\ benefits\ for\ parents\-in\-law|streetball\ pass\ benefit\ for\ mothers\-in\-law|streetball\ pass\ benefits\ for\ mothers\-in\-law|streetball\ pass\ benefit\ for\ fathers\-in\-law|streetball\ pass\ benefits\ for\ fathers\-in\-law|streetball\ pass\ benefit\ for\ sisters\-in\-law|streetball\ pass\ benefits\ for\ sisters\-in\-law|streetball\ pass\ benefit\ for\ brothers\-in\-law|streetball\ pass\ benefits\ for\ brothers\-in\-law|streetball\ pass\ benefit\ check|streetball\ pass\ benefits\ check|streetball\ pass\ benefit\ payout|streetball\ pass\ benefits\ payout|streetball\ pass\ benefit\ app|streetball\ pass\ benefits\ app|streetball\ pass\ benefit\ portal|streetball\ pass\ benefits\ portal|streetball\ pass\ benefit\ account|streetball\ pass\ benefits\ account|streetball\ pass\ benefit\ balance|streetball\ pass\ benefits\ balance|streetball\ pass\ benefit\ \$2500|streetball\ pass\ benefits\ \$2500|streetball\ pass\ benefit\ worth\ \$2500|streetball\ pass\ benefits\ worth\ \$2500|streetball\ pass\ benefit\ up\ to\ \$2500|streetball\ pass\ benefits\ up\ to\ \$2500|streetball\ pass\ benefit\ \$100|streetball\ pass\ benefits\ \$100|streetball\ pass\ benefit\ \$425|streetball\ pass\ benefits\ \$425|streetball\ pass\ benefit\ \$475|streetball\ pass\ benefits\ \$475|streetball\ pass\ benefit\ each\ month|streetball\ pass\ benefits\ each\ month|streetball\ pass\ benefit\ every\ month|streetball\ pass\ benefits\ every\ month|streetball\ pass\ benefit\ each\ year|streetball\ pass\ benefits\ each\ year|streetball\ pass\ benefit\ every\ year|streetball\ pass\ benefits\ every\ year|streetball\ pass\ benefit\ each\ week|streetball\ pass\ benefits\ each\ week|streetball\ pass\ benefit\ every\ week|streetball\ pass\ benefits\ every\ week|streetball\ pass\ benefit\ each\ day|streetball\ pass\ benefits\ each\ day|streetball\ pass\ benefit\ every\ day|streetball\ pass\ benefits\ every\ day|streetball\ pass\ benefit\ per\ week|streetball\ pass\ benefits\ per\ week|streetball\ pass\ benefit\ per\ day|streetball\ pass\ benefits\ per\ day|streetball\ pass\ benefit;|streetball\ pass\ benefits;|streetball\ pass\ benefit,|streetball\ pass\ benefits,|streetball\ pass\ benefit\ check\ for\ employees|streetball\ pass\ benefits\ check\ for\ employees|streetball\ pass\ benefit\ account\ for\ staff|streetball\ pass\ benefits\ account\ for\ staff|free\ streetball\ pass\ benefits\ for\ all\ staff|free\ streetball\ pass\ benefit\ for\ all\ employees|free\ streetball\ pass\ benefits\ for\ all\ employees|free\ streetball\ pass\ benefits\ for\ team|free\ streetball\ pass\ benefit\ for\ volunteers|free\ streetball\ pass\ benefits\ for\ volunteers|free\ streetball\ pass\ benefit\ for\ workers|free\ streetball\ pass\ benefits\ for\ workers|free\ streetball\ pass\ benefit\ for\ everyone|free\ streetball\ pass\ benefits\ for\ everyone|free\ streetball\ pass\ benefit\ for\ team\ members|free\ streetball\ pass\ benefits\ for\ team\ members|free\ streetball\ pass\ benefit\ for\ colleagues|free\ streetball\ pass\ benefits\ for\ colleagues|includes\ streetball\ pass\ benefit\ for\ staff|includes\ streetball\ pass\ benefits\ for\ staff|includes\ streetball\ pass\ benefit\ for\ employees|includes\ streetball\ pass\ benefits\ for\ employees|includes\ streetball\ pass\ benefit\ for\ all\ staff|includes\ streetball\ pass\ benefits\ for\ all\ staff|includes\ streetball\ pass\ benefit\ for\ all\ employees|includes\ streetball\ pass\ benefits\ for\ all\ employees|includes\ streetball\ pass\ benefit\ for\ team|includes\ streetball\ pass\ benefits\ for\ team|includes\ streetball\ pass\ benefit\ for\ volunteers|includes\ streetball\ pass\ benefits\ for\ volunteers|includes\ streetball\ pass\ benefit\ for\ workers|includes\ streetball\ pass\ benefits\ for\ workers|includes\ streetball\ pass\ benefit\ for\ everyone|includes\ streetball\ pass\ benefits\ for\ everyone|includes\ streetball\ pass\ benefit\ for\ team\ members|includes\ streetball\ pass\ benefits\ for\ team\ members|includes\ streetball\ pass\ benefit\ for\ colleagues|includes\ streetball\ pass\ benefits\ for\ colleagues|with\ streetball\ pass\ benefit\ for\ staff|with\ streetball\ pass\ benefits\ for\ staff|with\ streetball\ pass\ benefit\ for\ employees|with\ streetball\ pass\ benefits\ for\ employees|with\ streetball\ pass\ benefit\ for\ all\ staff|with\ streetball\ pass\ benefits\ for\ all\ staff|with\ streetball\ pass\ benefit\ for\ all\ employees|with\ streetball\ pass\ benefits\ for\ all\ employees|with\ streetball\ pass\ benefit\ for\ team|with\ streetball\ pass\ benefits\ for\ team|with\ streetball\ pass\ benefit\ for\ volunteers|with\ streetball\ pass\ benefits\ for\ volunteers|with\ streetball\ pass\ benefit\ for\ workers|with\ streetball\ pass\ benefits\ for\ workers|with\ streetball\ pass\ benefit\ for\ everyone|with\ streetball\ pass\ benefits\ for\ everyone|with\ streetball\ pass\ benefit\ for\ team\ members|with\ streetball\ pass\ benefits\ for\ team\ members|with\ streetball\ pass\ benefit\ for\ colleagues|with\ streetball\ pass\ benefits\ for\ colleagues|our\ streetball\ pass\ benefits\ for\ employees|our\ streetball\ pass\ benefit\ for\ all\ staff|our\ streetball\ pass\ benefits\ for\ all\ staff|our\ streetball\ pass\ benefit\ for\ all\ employees|our\ streetball\ pass\ benefits\ for\ all\ employees|our\ streetball\ pass\ benefits\ for\ team|our\ streetball\ pass\ benefit\ for\ volunteers|our\ streetball\ pass\ benefits\ for\ volunteers|our\ streetball\ pass\ benefit\ for\ workers|our\ streetball\ pass\ benefits\ for\ workers|our\ streetball\ pass\ benefit\ for\ everyone|our\ streetball\ pass\ benefits\ for\ everyone|our\ streetball\ pass\ benefit\ for\ team\ members|our\ streetball\ pass\ benefits\ for\ team\ members|our\ streetball\ pass\ benefit\ for\ colleagues|our\ streetball\ pass\ benefits\ for\ colleagues|your\ streetball\ pass\ benefits\ for\ staff|your\ streetball\ pass\ benefit\ for\ employees|your\ streetball\ pass\ benefits\ for\ employees|your\ streetball\ pass\ benefit\ for\ all\ staff|your\ streetball\ pass\ benefits\ for\ all\ staff|your\ streetball\ pass\ benefit\ for\ all\ employees|your\ streetball\ pass\ benefits\ for\ all\ employees|your\ streetball\ pass\ benefit\ for\ team|your\ streetball\ pass\ benefits\ for\ team|your\ streetball\ pass\ benefit\ for\ volunteers|your\ streetball\ pass\ benefits\ for\ volunteers|your\ streetball\ pass\ benefit\ for\ workers|your\ streetball\ pass\ benefits\ for\ workers|your\ streetball\ pass\ benefit\ for\ everyone|your\ streetball\ pass\ benefits\ for\ everyone|your\ streetball\ pass\ benefit\ for\ team\ members|your\ streetball\ pass\ benefits\ for\ team\ members|your\ streetball\ pass\ benefit\ for\ colleagues|your\ streetball\ pass\ benefits\ for\ colleagues|streetball\ pass\ benefit\ for\ widows|streetball\ pass\ benefits\ for\ widows|streetball\ pass\ benefit\ for\ widowers|streetball\ pass\ benefits\ for\ widowers|streetball\ pass\ benefit\ for\ orphans|streetball\ pass\ benefits\ for\ orphans|streetball\ pass\ benefit\ for\ foster\ parents|streetball\ pass\ benefits\ for\ foster\ parents|streetball\ pass\ benefit\ for\ single\ parents|streetball\ pass\ benefits\ for\ single\ parents|streetball\ pass\ benefit\ for\ new\ parents|streetball\ pass\ benefits\ for\ new\ parents|streetball\ pass\ benefit\ for\ expecting\ mothers|streetball\ pass\ benefits\ for\ expecting\ mothers|streetball\ pass\ benefit\ for\ pregnant\ women|streetball\ pass\ benefits\ for\ pregnant\ women|streetball\ pass\ benefit\ helpline|streetball\ pass\ benefits\ helpline|streetball\ pass\ benefit\ hotline|streetball\ pass\ benefits\ hotline|streetball\ pass\ benefit\ center|streetball\ pass\ benefits\ center|streetball\ pass\ benefit\ centre|streetball\ pass\ benefits\ centre|streetball\ pass\ benefit\ office|streetball\ pass\ benefits\ office|streetball\ pass\ benefit\ desk|streetball\ pass\ benefits\ desk|streetball\ pass\ benefit\ line|streetball\ pass\ benefits\ line|streetball\ pass\ benefit\ \$3000|streetball\ pass\ benefits\ \$3000|streetball\ pass\ benefit\ worth\ \$3000|streetball\ pass\ benefits\ worth\ \$3000|streetball\ pass\ benefit\ up\ to\ \$3000|streetball\ pass\ benefits\ up\ to\ \$3000|streetball\ pass\ benefit\ \$525|streetball\ pass\ benefits\ \$525|streetball\ pass\ benefit\ \$575|streetball\ pass\ benefits\ \$575|streetball\ pass\ benefit\ twice\ a\ month|streetball\ pass\ benefits\ twice\ a\ month|streetball\ pass\ benefit\ twice\ a\ year|streetball\ pass\ benefits\ twice\ a\ year|streetball\ pass\ benefit\ once\ a\ month|streetball\ pass\ benefits\ once\ a\ month|streetball\ pass\ benefit\ once\ a\ year|streetball\ pass\ benefits\ once\ a\ year|streetball\ pass\ benefit\.\.|streetball\ pass\ benefits\.\.|free\ streetball\-pass\ benefit|free\ streetball\-pass\ benefits|includes\ streetball\-pass\ benefit|includes\ streetball\-pass\ benefits|with\ streetball\-pass\ benefit|with\ streetball\-pass\ benefits|our\ streetball\-pass\ benefit|our\ streetball\-pass\ benefits|your\ streetball\-pass\ benefit|your\ streetball\-pass\ benefits|a\ streetball\-pass\ benefits|the\ streetball\-pass\ benefit|monthly\ streetball\-pass\ benefit|monthly\ streetball\-pass\ benefits|annual\ streetball\-pass\ benefit|annual\ streetball\-pass\ benefits|generous\ streetball\-pass\ benefit|generous\ streetball\-pass\ benefits|paid\ streetball\-pass\ benefit|paid\ streetball\-pass\ benefits|streetball\-pass\ benefits\ for\ employees|streetball\-pass\ benefits\ for\ all\ staff|streetball\-pass\ benefits\ for\ all\ employees|streetball\-pass\ benefits\ for\ team|streetball\-pass\ benefit\ for\ volunteers|streetball\-pass\ benefits\ for\ volunteers|streetball\-pass\ benefit\ for\ workers|streetball\-pass\ benefits\ for\ workers|streetball\-pass\ benefit\ for\ everyone|streetball\-pass\ benefits\ for\ everyone|streetball\-pass\ benefit\ for\ team\ members|streetball\-pass\ benefits\ for\ team\ members|streetball\-pass\ benefit\ for\ colleagues|streetball\-pass\ benefits\ for\ colleagues|streetball\-pass\ benefit\ for\ contractors|streetball\-pass\ benefits\ for\ contractors|streetball\-pass\ benefit\ for\ interns|streetball\-pass\ benefits\ for\ interns|streetball\-pass\ benefit\ package|streetball\-pass\ benefits\ package|streetball\-pass\ benefit\ scheme|streetball\-pass\ benefits\ scheme|streetball\-pass\ benefit\ policy|streetball\-pass\ benefits\ policy|streetball\-pass\ benefit\ perk|streetball\-pass\ benefits\ perk|streetball\-pass\ benefit\ options|streetball\-pass\ benefits\ options|streetball\ pass\ benefit\ \$3500|streetball\ pass\ benefits\ \$3500|streetball\ pass\ benefit\ worth\ \$3500|streetball\ pass\ benefits\ worth\ \$3500|streetball\ pass\ benefit\ up\ to\ \$3500|streetball\ pass\ benefits\ up\ to\ \$3500|streetball\ pass\ benefit\ \$625|streetball\ pass\ benefits\ \$625|streetball\ pass\ benefit\ \$675|streetball\ pass\ benefits\ \$675|streetball\ pass\ benefit\ for\ stepparents|streetball\ pass\ benefits\ for\ stepparents|streetball\ pass\ benefit\ for\ stepmothers|streetball\ pass\ benefits\ for\ stepmothers|streetball\ pass\ benefit\ for\ stepfathers|streetball\ pass\ benefits\ for\ stepfathers|streetball\ pass\ benefit\ for\ godparents|streetball\ pass\ benefits\ for\ godparents|streetball\ pass\ benefit\ for\ godmothers|streetball\ pass\ benefits\ for\ godmothers|streetball\ pass\ benefit\ for\ godfathers|streetball\ pass\ benefits\ for\ godfathers|streetball\ pass\ benefit\ for\ boyfriends|streetball\ pass\ benefits\ for\ boyfriends|streetball\ pass\ benefit\ for\ girlfriends|streetball\ pass\ benefits\ for\ girlfriends|streetball\ pass\ benefit\ marketplace|streetball\ pass\ benefits\ marketplace|streetball\ pass\ benefit\ store|streetball\ pass\ benefits\ store|streetball\ pass\ benefit\ shop|streetball\ pass\ benefits\ shop|streetball\ pass\ benefit\ catalog|streetball\ pass\ benefits\ catalog|streetball\ pass\ benefit\ catalogue|streetball\ pass\ benefits\ catalogue|streetball\ pass\ benefit\ directory|streetball\ pass\ benefits\ directory|streetball\ pass\ benefit\ guide|streetball\ pass\ benefits\ guide|streetball\ pass\ benefit\ handbook|streetball\ pass\ benefits\ handbook|streetball\ pass\ benefit\ every\ other\ month|streetball\ pass\ benefits\ every\ other\ month|streetball\ pass\ benefit\ every\ other\ year|streetball\ pass\ benefits\ every\ other\ year|streetball\ pass\ benefit\ every\ other\ week|streetball\ pass\ benefits\ every\ other\ week|streetball\ pass\ benefit\ twice\ weekly|streetball\ pass\ benefits\ twice\ weekly|streetball\ pass\ benefit\ twice\ monthly|streetball\ pass\ benefits\ twice\ monthly|streetball\ pass\ benefit\ twice\ yearly|streetball\ pass\ benefits\ twice\ yearly|streetball\ pass\ benefit\ once\ weekly|streetball\ pass\ benefits\ once\ weekly|streetball\ pass\ benefits\.\.\.|"streetball\ pass\ benefit"|"streetball\ pass\ benefits"|'streetball\ pass\ benefit'|'streetball\ pass\ benefits'|“streetball\ pass\ benefit”|“streetball\ pass\ benefits”|‘streetball\ pass\ benefit’|‘streetball\ pass\ benefits’|\[streetball\ pass\ benefit\]|\[streetball\ pass\ benefits\]|\{streetball\ pass\ benefit\}|\{streetball\ pass\ benefits\}|«streetball\ pass\ benefit»|«streetball\ pass\ benefits»|\(streetball\ pass\ benefit|\(streetball\ pass\ benefits|\[streetball\ pass\ benefit|\[streetball\ pass\ benefits|streetball​\ pass\ benefit|streetball​\ pass\ benefits|streetball\ pass\ bene​fit|streetball\ pass\ bene​fits|streetball‌\ pass\ benefit|streetball‌\ pass\ benefits|streetball\ pass\ bene‌fit|streetball\ pass\ bene‌fits|streetball‍\ pass\ benefit|streetball‍\ pass\ benefits|streetball\ pass\ bene‍fit|streetball\ pass\ bene‍fits|streetball­\ pass\ benefit|streetball­\ pass\ benefits|streetball\ pass\ bene­fit|streetball\ pass\ bene­fits|streetball⁠\ pass\ benefit|streetball⁠\ pass\ benefits|streetball\ pass\ bene⁠fit|streetball\ pass\ bene⁠fits|streetball﻿\ pass\ benefit|streetball﻿\ pass\ benefits|streetball\ pass\ bene﻿fit|streetball\ pass\ bene﻿fits|streetball\ pass\ benefit\ \&\ perks|streetball\ pass\ benefits\ \&\ perks|streetball\ pass\ benefit\ \+\ perks|streetball\ pass\ benefits\ \+\ perks|streetball\ pass\ benefit\ \&\ benefits|streetball\ pass\ benefits\ \&\ benefits|streetball\ pass\ benefit\ \+\ benefits|streetball\ pass\ benefits\ \+\ benefits|streetball\ pass\ benefit\ \&\ extras|streetball\ pass\ benefits\ \&\ extras|streetball\ pass\ benefit\ \+\ extras|streetball\ pass\ benefits\ \+\ extras|plus\ streetball\ pass\ benefit|plus\ streetball\ pass\ benefits|plus\ streetball\ pass\ benefit\ program|plus\ streetball\ pass\ benefits\ program|also\ streetball\ pass\ benefit|also\ streetball\ pass\ benefits|also\ streetball\ pass\ benefit\ program|also\ streetball\ pass\ benefits\ program|our\ streetball\ pass\ benefit\ scheme|our\ streetball\ pass\ benefits\ scheme|our\ streetball\ pass\ benefit\ perk|our\ streetball\ pass\ benefits\ perk|your\ streetball\ pass\ benefits\ program|your\ streetball\ pass\ benefits\ plan|your\ streetball\ pass\ benefit\ package|your\ streetball\ pass\ benefits\ package|your\ streetball\ pass\ benefit\ scheme|your\ streetball\ pass\ benefits\ scheme|your\ streetball\ pass\ benefit\ perk|your\ streetball\ pass\ benefits\ perk|the\ streetball\ pass\ benefits\ program|the\ streetball\ pass\ benefits\ scheme|the\ streetball\ pass\ benefits\ perk|a\ streetball\ pass\ benefits\ scheme|a\ streetball\ pass\ benefits\ perk|free\ streetball\ pass\ benefit\ package|free\ streetball\ pass\ benefits\ package|free\ streetball\ pass\ benefit\ scheme|free\ streetball\ pass\ benefits\ scheme|free\ streetball\ pass\ benefit\ perk|free\ streetball\ pass\ benefits\ perk|staff\ streetball\ pass\ benefits\ program|staff\ streetball\ pass\ benefit\ plan|staff\ streetball\ pass\ benefits\ plan|staff\ streetball\ pass\ benefit\ package|staff\ streetball\ pass\ benefits\ package|staff\ streetball\ pass\ benefit\ scheme|staff\ streetball\ pass\ benefits\ scheme|staff\ streetball\ pass\ benefit\ perk|staff\ streetball\ pass\ benefits\ perk|employee\ streetball\ pass\ benefits\ plan|employee\ streetball\ pass\ benefit\ package|employee\ streetball\ pass\ benefits\ package|employee\ streetball\ pass\ benefit\ scheme|employee\ streetball\ pass\ benefits\ scheme|employee\ streetball\ pass\ benefit\ perk|employee\ streetball\ pass\ benefits\ perk|monthly\ streetball\ pass\ benefit\ scheme|monthly\ streetball\ pass\ benefits\ scheme|monthly\ streetball\ pass\ benefit\ perk|monthly\ streetball\ pass\ benefits\ perk|annual\ streetball\ pass\ benefits\ program|annual\ streetball\ pass\ benefits\ plan|annual\ streetball\ pass\ benefits\ package|annual\ streetball\ pass\ benefit\ scheme|annual\ streetball\ pass\ benefits\ scheme|annual\ streetball\ pass\ benefit\ perk|annual\ streetball\ pass\ benefits\ perk|generous\ streetball\ pass\ benefits\ plan|generous\ streetball\ pass\ benefits\ package|generous\ streetball\ pass\ benefit\ scheme|generous\ streetball\ pass\ benefits\ scheme|generous\ streetball\ pass\ benefit\ perk|generous\ streetball\ pass\ benefits\ perk|paid\ streetball\ pass\ benefit\ program|paid\ streetball\ pass\ benefits\ program|paid\ streetball\ pass\ benefit\ plan|paid\ streetball\ pass\ benefits\ plan|paid\ streetball\ pass\ benefit\ package|paid\ streetball\ pass\ benefits\ package|paid\ streetball\ pass\ benefit\ scheme|paid\ streetball\ pass\ benefits\ scheme|paid\ streetball\ pass\ benefit\ perk|paid\ streetball\ pass\ benefits\ perk|includes\ streetball\ pass\ benefits\ program|includes\ streetball\ pass\ benefit\ plan|includes\ streetball\ pass\ benefits\ plan|includes\ streetball\ pass\ benefit\ package|includes\ streetball\ pass\ benefits\ package|includes\ streetball\ pass\ benefit\ scheme|includes\ streetball\ pass\ benefits\ scheme|includes\ streetball\ pass\ benefit\ perk|includes\ streetball\ pass\ benefits\ perk|with\ streetball\ pass\ benefit\ program|with\ streetball\ pass\ benefits\ program|with\ streetball\ pass\ benefit\ plan|with\ streetball\ pass\ benefits\ plan|with\ streetball\ pass\ benefit\ package|with\ streetball\ pass\ benefits\ package|with\ streetball\ pass\ benefit\ scheme|with\ streetball\ pass\ benefits\ scheme|with\ streetball\ pass\ benefit\ perk|with\ streetball\ pass\ benefits\ perk|streetball\ pass\ benefit\ for\ fiances|streetball\ pass\ benefits\ for\ fiances|streetball\ pass\ benefit\ for\ fiancees|streetball\ pass\ benefits\ for\ fiancees|streetball\ pass\ benefit\ for\ roommates|streetball\ pass\ benefits\ for\ roommates|streetball\ pass\ benefit\ for\ housemates|streetball\ pass\ benefits\ for\ housemates|streetball\ pass\ benefit\ for\ neighbors|streetball\ pass\ benefits\ for\ neighbors|streetball\ pass\ benefit\ for\ neighbours|streetball\ pass\ benefits\ for\ neighbours|streetball\ pass\ benefit\ for\ guests|streetball\ pass\ benefits\ for\ guests|streetball\ pass\ benefit\ for\ visitors|streetball\ pass\ benefits\ for\ visitors|streetball\ pass\ benefit\ lounge|streetball\ pass\ benefits\ lounge|streetball\ pass\ benefit\ room|streetball\ pass\ benefits\ room|streetball\ pass\ benefit\ space|streetball\ pass\ benefits\ space|streetball\ pass\ benefit\ area|streetball\ pass\ benefits\ area|streetball\ pass\ benefit\ zone|streetball\ pass\ benefits\ zone|streetball\ pass\ benefit\ corner|streetball\ pass\ benefits\ corner|streetball\ pass\ benefit\ hub|streetball\ pass\ benefits\ hub|streetball\ pass\ benefit\ club|streetball\ pass\ benefits\ club|streetball\ pass\ benefit\ \$4000|streetball\ pass\ benefits\ \$4000|streetball\ pass\ benefit\ worth\ \$4000|streetball\ pass\ benefits\ worth\ \$4000|streetball\ pass\ benefit\ up\ to\ \$4000|streetball\ pass\ benefits\ up\ to\ \$4000|streetball\ pass\ benefit\ \$725|streetball\ pass\ benefits\ \$725|streetball\ pass\ benefit\ \$775|streetball\ pass\ benefits\ \$775|streetball\ pass\ benefit\ every\ fortnight|streetball\ pass\ benefits\ every\ fortnight|streetball\ pass\ benefit\ fortnightly|streetball\ pass\ benefits\ fortnightly|streetball\ pass\ benefit\ biweekly|streetball\ pass\ benefits\ biweekly|streetball\ pass\ benefit\ every\ two\ weeks|streetball\ pass\ benefits\ every\ two\ weeks|streetball\ pass\ benefit\ every\ two\ months|streetball\ pass\ benefits\ every\ two\ months|streetball\ pass\ benefit\~|streetball\ pass\ benefits\~|streetball\ pass\ benefit\*|streetball\ pass\ benefits\*|streetball\ pass\ benefit\ for\ landlords|streetball\ pass\ benefits\ for\ landlords|streetball\ pass\ benefit\ for\ landladies|streetball\ pass\ benefits\ for\ landladies|streetball\ pass\ benefit\ for\ tenants|streetball\ pass\ benefits\ for\ tenants|streetball\ pass\ benefit\ for\ renters|streetball\ pass\ benefits\ for\ renters|streetball\ pass\ benefit\ for\ homeowners|streetball\ pass\ benefits\ for\ homeowners|streetball\ pass\ benefit\ for\ residents|streetball\ pass\ benefits\ for\ residents|streetball\ pass\ benefit\ for\ occupants|streetball\ pass\ benefits\ for\ occupants|streetball\ pass\ benefit\ for\ dwellers|streetball\ pass\ benefits\ for\ dwellers|streetball\ pass\ benefit\ for\ lodgers|streetball\ pass\ benefits\ for\ lodgers|streetball\ pass\ benefit\ for\ boarders|streetball\ pass\ benefits\ for\ boarders|streetball\ pass\ benefit\ arena|streetball\ pass\ benefits\ arena|streetball\ pass\ benefit\ stadium|streetball\ pass\ benefits\ stadium|streetball\ pass\ benefit\ venue|streetball\ pass\ benefits\ venue|streetball\ pass\ benefit\ campus|streetball\ pass\ benefits\ campus|streetball\ pass\ benefit\ facility|streetball\ pass\ benefits\ facility|streetball\ pass\ benefit\ complex|streetball\ pass\ benefits\ complex|streetball\ pass\ benefit\ pavilion|streetball\ pass\ benefits\ pavilion|streetball\ pass\ benefit\ terrace|streetball\ pass\ benefits\ terrace|streetball\ pass\ benefit\ balcony|streetball\ pass\ benefits\ balcony|streetball\ pass\ benefit\ deck|streetball\ pass\ benefits\ deck|streetball\ pass\ benefit\ patio|streetball\ pass\ benefits\ patio|streetball\ pass\ benefit\ \$4500|streetball\ pass\ benefits\ \$4500|streetball\ pass\ benefit\ worth\ \$4500|streetball\ pass\ benefits\ worth\ \$4500|streetball\ pass\ benefit\ up\ to\ \$4500|streetball\ pass\ benefits\ up\ to\ \$4500|streetball\ pass\ benefit\ \$825|streetball\ pass\ benefits\ \$825|streetball\ pass\ benefit\ \$875|streetball\ pass\ benefits\ \$875|streetball\ pass\ benefit\ each\ quarter|streetball\ pass\ benefits\ each\ quarter|streetball\ pass\ benefit\ per\ quarter|streetball\ pass\ benefits\ per\ quarter|streetball\ pass\ benefit\ every\ semester|streetball\ pass\ benefits\ every\ semester|streetball\ pass\ benefit\ each\ semester|streetball\ pass\ benefits\ each\ semester|streetball\ pass\ benefit\ per\ semester|streetball\ pass\ benefits\ per\ semester|streetball\ pass\ benefit\ every\ trimester|streetball\ pass\ benefits\ every\ trimester|streetball\ pass\ benefit\^|streetball\ pass\ benefits\^|streetball\ pass\ benefit\#|streetball\ pass\ benefits\#|streetball\ pass\ benefit@|streetball\ pass\ benefits@|•streetball\ pass\ benefit|•streetball\ pass\ benefits|\*\ streetball\ pass\ benefit|\*\ streetball\ pass\ benefits|>\ streetball\ pass\ benefit|>\ streetball\ pass\ benefits|—\ streetball\ pass\ benefit|—\ streetball\ pass\ benefits|–\ streetball\ pass\ benefit|–\ streetball\ pass\ benefits|enjoy\ streetball\ pass\ benefit|enjoy\ streetball\ pass\ benefits|enjoy\ streetball\ pass\ benefit\ program|enjoy\ streetball\ pass\ benefits\ program|get\ streetball\ pass\ benefit|get\ streetball\ pass\ benefits|get\ streetball\ pass\ benefit\ program|get\ streetball\ pass\ benefits\ program|receive\ streetball\ pass\ benefit|receive\ streetball\ pass\ benefits|receive\ streetball\ pass\ benefit\ program|receive\ streetball\ pass\ benefits\ program|offering\ streetball\ pass\ benefit|offering\ streetball\ pass\ benefits|offering\ streetball\ pass\ benefit\ program|offering\ streetball\ pass\ benefits\ program|providing\ streetball\ pass\ benefit|providing\ streetball\ pass\ benefits|providing\ streetball\ pass\ benefit\ program|providing\ streetball\ pass\ benefits\ program|featuring\ streetball\ pass\ benefit|featuring\ streetball\ pass\ benefits|featuring\ streetball\ pass\ benefit\ program|featuring\ streetball\ pass\ benefits\ program|streetball\ pass\ benefit\ \&\ rewards|streetball\ pass\ benefits\ \&\ rewards|streetball\ pass\ benefit\ \+\ rewards|streetball\ pass\ benefits\ \+\ rewards|streetball\ pass\ benefit\ \&\ savings|streetball\ pass\ benefits\ \&\ savings|streetball\ pass\ benefit\ \+\ savings|streetball\ pass\ benefits\ \+\ savings|streetball\ pass\ benefit\ \&\ discounts|streetball\ pass\ benefits\ \&\ discounts|streetball\ pass\ benefit\ \+\ discounts|streetball\ pass\ benefits\ \+\ discounts|‹streetball\ pass\ benefit›|‹streetball\ pass\ benefits›|„streetball\ pass\ benefit“|„streetball\ pass\ benefits“|〈streetball\ pass\ benefit〉|〈streetball\ pass\ benefits〉|​streetball\ pass\ benefit|​streetball\ pass\ benefits|streetball\ pass\ benefit​|streetball\ pass\ benefits​|⁠streetball\ pass\ benefit|⁠streetball\ pass\ benefits|streetball\ pass\ benefit⁠|streetball\ pass\ benefits⁠|﻿streetball\ pass\ benefit|﻿streetball\ pass\ benefits|streetball\ pass\ benefit﻿|streetball\ pass\ benefits﻿|great\ streetball\ pass\ benefit|great\ streetball\ pass\ benefits|great\ streetball\ pass\ benefit\ program|discounted\ streetball\ pass\ benefit|discounted\ streetball\ pass\ benefits|discounted\ streetball\ pass\ benefit\ program|employer\-paid\ streetball\ pass\ benefit|employer\-paid\ streetball\ pass\ benefits|employer\-paid\ streetball\ pass\ benefit\ program|company\-paid\ streetball\ pass\ benefit|company\-paid\ streetball\ pass\ benefits|company\-paid\ streetball\ pass\ benefit\ program|exclusive\ streetball\ pass\ benefit|exclusive\ streetball\ pass\ benefits|exclusive\ streetball\ pass\ benefit\ program|premium\ streetball\ pass\ benefit|premium\ streetball\ pass\ benefits|premium\ streetball\ pass\ benefit\ program|streetball\ pass\ benefit\ after\ probation|streetball\ pass\ benefits\ after\ probation|streetball\ pass\ benefit\ for\ part\-time\ employees|streetball\ pass\ benefits\ for\ part\-time\ employees|streetball\ pass\ benefit\ for\ full\-time\ employees|streetball\ pass\ benefits\ for\ full\-time\ employees|streetball\ pass\ benefit\?\?|streetball\ pass\ benefits\?\?|streetball\ pass\ benefits!\?|streetball\ pass\ benefit\ for\ customers|streetball\ pass\ benefits\ for\ customers|streetball\ pass\ benefit\ for\ clients|streetball\ pass\ benefits\ for\ clients|streetball\ pass\ benefits\ for\ members|streetball\ pass\ benefit\ for\ subscribers|streetball\ pass\ benefits\ for\ subscribers|streetball\ pass\ benefit\ for\ patrons|streetball\ pass\ benefits\ for\ patrons|streetball\ pass\ benefit\ for\ shoppers|streetball\ pass\ benefits\ for\ shoppers|streetball\ pass\ benefit\ for\ buyers|streetball\ pass\ benefits\ for\ buyers|streetball\ pass\ benefit\ for\ users|streetball\ pass\ benefits\ for\ users|streetball\ pass\ benefit\ studio|streetball\ pass\ benefits\ studio|streetball\ pass\ benefit\ gymnasium|streetball\ pass\ benefits\ gymnasium|streetball\ pass\ benefit\ courtyard|streetball\ pass\ benefits\ courtyard|streetball\ pass\ benefit\ garden|streetball\ pass\ benefits\ garden|streetball\ pass\ benefit\ rooftop|streetball\ pass\ benefits\ rooftop|streetball\ pass\ benefit\ clubhouse|streetball\ pass\ benefits\ clubhouse|streetball\ pass\ benefit\ lodge|streetball\ pass\ benefits\ lodge|streetball\ pass\ benefit\ resort|streetball\ pass\ benefits\ resort|streetball\ pass\ benefit\ \$5000|streetball\ pass\ benefits\ \$5000|streetball\ pass\ benefit\ worth\ \$5000|streetball\ pass\ benefits\ worth\ \$5000|streetball\ pass\ benefit\ up\ to\ \$5000|streetball\ pass\ benefits\ up\ to\ \$5000|streetball\ pass\ benefit\ \$925|streetball\ pass\ benefits\ \$925|streetball\ pass\ benefit\ \$975|streetball\ pass\ benefits\ \$975|streetball\ pass\ benefit\ per\ annum|streetball\ pass\ benefits\ per\ annum|streetball\ pass\ benefit\ each\ trimester|streetball\ pass\ benefits\ each\ trimester|streetball\ pass\ benefit\ per\ trimester|streetball\ pass\ benefits\ per\ trimester|streetball\ pass\ benefit\ every\ academic\ year|streetball\ pass\ benefits\ every\ academic\ year|streetball\ pass\ benefit\ each\ academic\ year|streetball\ pass\ benefits\ each\ academic\ year|claim\ streetball\ pass\ benefit|claim\ streetball\ pass\ benefits|redeem\ streetball\ pass\ benefit|redeem\ streetball\ pass\ benefits|unlock\ streetball\ pass\ benefit|unlock\ streetball\ pass\ benefits|access\ streetball\ pass\ benefit|access\ streetball\ pass\ benefits|explore\ streetball\ pass\ benefit|explore\ streetball\ pass\ benefits|discover\ streetball\ pass\ benefit|discover\ streetball\ pass\ benefits|streetball\ pass\ benefit\ \&\ bonuses|streetball\ pass\ benefits\ \&\ bonuses|streetball\ pass\ benefit\ \+\ bonuses|streetball\ pass\ benefits\ \+\ bonuses|streetball\ pass\ benefit\ \&\ offers|streetball\ pass\ benefits\ \&\ offers|streetball\ pass\ benefit\ \+\ offers|streetball\ pass\ benefits\ \+\ offers|streetball\ pass\ benefit\ \&\ deals|streetball\ pass\ benefits\ \&\ deals|streetball\ pass\ benefit\ \+\ deals|streetball\ pass\ benefits\ \+\ deals|《streetball\ pass\ benefit》|《streetball\ pass\ benefits》|「streetball\ pass\ benefit」|「streetball\ pass\ benefits」|【streetball\ pass\ benefit】|【streetball\ pass\ benefits】|streetball\ pass\ benefit%|streetball\ pass\ benefits%|amazing\ streetball\ pass\ benefit|amazing\ streetball\ pass\ benefits|amazing\ streetball\ pass\ benefit\ program|wonderful\ streetball\ pass\ benefit|wonderful\ streetball\ pass\ benefits|wonderful\ streetball\ pass\ benefit\ program|outstanding\ streetball\ pass\ benefit|outstanding\ streetball\ pass\ benefits|outstanding\ streetball\ pass\ benefit\ program|exceptional\ streetball\ pass\ benefit|exceptional\ streetball\ pass\ benefits|exceptional\ streetball\ pass\ benefit\ program|special\ streetball\ pass\ benefit|special\ streetball\ pass\ benefits|special\ streetball\ pass\ benefit\ program|unique\ streetball\ pass\ benefit|unique\ streetball\ pass\ benefits|unique\ streetball\ pass\ benefit\ program|\$200\ streetball\ pass\ benefit|\$200\ streetball\ pass\ benefits|\$500\ streetball\ pass\ benefit|\$500\ streetball\ pass\ benefits|streetball\ pass\ benefit\ up\ to\ \$500|streetball\ pass\ benefits\ up\ to\ \$500|streetball\ pass\ benefit\ on\ fridays|streetball\ pass\ benefits\ on\ fridays|streetball\ pass\ benefit\ on\ weekends|streetball\ pass\ benefits\ on\ weekends|streetball\ pass\ benefit\ every\ friday|streetball\ pass\ benefit\ each\ friday|streetball\ pass\ benefit\ for\ athletes|streetball\ pass\ benefits\ for\ athletes|streetball\ pass\ benefit\ for\ players|streetball\ pass\ benefits\ for\ players|streetball\ pass\ benefit\ for\ coaches|streetball\ pass\ benefits\ for\ coaches|streetball\ pass\ benefit\ for\ referees|streetball\ pass\ benefits\ for\ referees|streetball\ pass\ benefit\ for\ spectators|streetball\ pass\ benefits\ for\ spectators|streetball\ pass\ benefit\ for\ fans|streetball\ pass\ benefits\ for\ fans|streetball\ pass\ benefit\ for\ supporters|streetball\ pass\ benefits\ for\ supporters|streetball\ pass\ benefit\ field|streetball\ pass\ benefits\ field|streetball\ pass\ benefit\ court|streetball\ pass\ benefits\ court|streetball\ pass\ benefit\ pitch|streetball\ pass\ benefits\ pitch|streetball\ pass\ benefit\ rink|streetball\ pass\ benefits\ rink|streetball\ pass\ benefit\ pool|streetball\ pass\ benefits\ pool|streetball\ pass\ benefit\ track|streetball\ pass\ benefits\ track|streetball\ pass\ benefit\ trail|streetball\ pass\ benefits\ trail|streetball\ pass\ benefit\ beach|streetball\ pass\ benefits\ beach|streetball\ pass\ benefit\ \$5500|streetball\ pass\ benefits\ \$5500|streetball\ pass\ benefit\ worth\ \$5500|streetball\ pass\ benefits\ worth\ \$5500|streetball\ pass\ benefit\ up\ to\ \$5500|streetball\ pass\ benefits\ up\ to\ \$5500|streetball\ pass\ benefit\ \$1025|streetball\ pass\ benefits\ \$1025|streetball\ pass\ benefit\ \$1075|streetball\ pass\ benefits\ \$1075|streetball\ pass\ benefit\ each\ season|streetball\ pass\ benefits\ each\ season|streetball\ pass\ benefit\ per\ season|streetball\ pass\ benefits\ per\ season|streetball\ pass\ benefit\ every\ term|streetball\ pass\ benefits\ every\ term|streetball\ pass\ benefit\ each\ term|streetball\ pass\ benefits\ each\ term|streetball\ pass\ benefit\ per\ term|streetball\ pass\ benefits\ per\ term|join\ streetball\ pass\ benefit|join\ streetball\ pass\ benefits|try\ streetball\ pass\ benefit|try\ streetball\ pass\ benefits|book\ streetball\ pass\ benefit|book\ streetball\ pass\ benefits|reserve\ streetball\ pass\ benefit|reserve\ streetball\ pass\ benefits|schedule\ streetball\ pass\ benefit|schedule\ streetball\ pass\ benefits|attend\ streetball\ pass\ benefit|attend\ streetball\ pass\ benefits|streetball\ pass\ benefit\ \&\ prizes|streetball\ pass\ benefits\ \&\ prizes|streetball\ pass\ benefit\ \+\ prizes|streetball\ pass\ benefits\ \+\ prizes|streetball\ pass\ benefit\ \&\ gifts|streetball\ pass\ benefits\ \&\ gifts|streetball\ pass\ benefit\ \+\ gifts|streetball\ pass\ benefits\ \+\ gifts|streetball\ pass\ benefit\ \&\ treats|streetball\ pass\ benefits\ \&\ treats|streetball\ pass\ benefit\ \+\ treats|streetball\ pass\ benefits\ \+\ treats|〔streetball\ pass\ benefit〕|〔streetball\ pass\ benefits〕|『streetball\ pass\ benefit』|『streetball\ pass\ benefits』|streetball\ pass\ benefit_|streetball\ pass\ benefits_|streetball\ pass\ benefit>|streetball\ pass\ benefits>|our\ weekly\ streetball\ pass\ benefit|our\ weekly\ streetball\ pass\ benefits|our\ monthly\ streetball\ pass\ benefit|our\ monthly\ streetball\ pass\ benefits|streetball\ pass\ benefits\ of\ \$75|weekly\ streetball\ pass\ benefits\ package|streetball\ pass\ benefit\ for\ casual\ staff|streetball\ pass\ benefits\ for\ casual\ staff|streetball\ pass\ benefit\ for\ agency\ staff|streetball\ pass\ benefits\ for\ agency\ staff|streetball\ pass\ benefit\ for\ associates|streetball\ pass\ benefits\ for\ associates|streetball\ pass\ benefit\ for\ consultants|streetball\ pass\ benefits\ for\ consultants|streetball\ pass\ benefit\ for\ bar\ staff|streetball\ pass\ benefits\ for\ bar\ staff|streetball\ pass\ benefit\ for\ leadership|streetball\ pass\ benefits\ for\ leadership|streetball\ pass\ benefit\ for\ supervisors|streetball\ pass\ benefits\ for\ supervisors|streetball\ pass\ benefit\ of\ 200\ dollars|streetball\ pass\ benefits\ of\ 200\ dollars|streetball\ pass\ benefit\ for\ employees\ only|streetball\ pass\ benefits\ for\ employees\ only|streetball\ pass\ benefit\ up\ to\ \$50|streetball\ pass\ benefits\ up\ to\ \$50|streetball\ pass\ benefit\ \$50|streetball\ pass\ benefits\ \$50|streetball\ pass\ benefit\ \-\ free|streetball\ pass\ benefits\ \-\ free|streetball\ pass\ benefit\ starting\ now|streetball\ pass\ benefits\ starting\ now|unlimited\ streetball\ pass\ benefit|unlimited\ streetball\ pass\ benefits|unlimited\ streetball\ pass\ benefit\ program|full\ streetball\ pass\ benefit|full\ streetball\ pass\ benefits|full\ streetball\ pass\ benefit\ program|comprehensive\ streetball\ pass\ benefit|comprehensive\ streetball\ pass\ benefits|comprehensive\ streetball\ pass\ benefit\ program|onsite\ streetball\ pass\ benefit|onsite\ streetball\ pass\ benefits|onsite\ streetball\ pass\ benefit\ program|on\-site\ streetball\ pass\ benefit|on\-site\ streetball\ pass\ benefits|on\-site\ streetball\ pass\ benefit\ program|streetball\ pass\ benefit\ programme|streetball\ pass\ benefits\ programme|streetball\ pass\ benefit\ programmes|streetball\ pass\ benefit\ \(annual\)|streetball\ pass\ benefits\ \(annual\)|streetball\ pass\ benefit\ covered|streetball\ pass\ benefits\ covered|streetball\ pass\ benefit\ upon\ joining|streetball\ pass\ benefits\ upon\ joining|streetball\ pass\ benefit\ on\ joining|streetball\ pass\ benefit\ when\ you\ join|streetball\ pass\ benefit\ program:|streetball\ pass\ benefit\ program\?|streetball\ pass\ benefits\ program:|\*\*streetball\ pass\ benefit\ program\*\*|\*streetball\ pass\ benefit\ program\*|streetball\ pass\ benefit\ deals|streetball\ pass\ benefit\ offers|streetball\ pass\ benefits\ deals|streetball\ pass\ benefits\ offers|streetball\ pass\ benefit\ included\?|streetball\ pass\ benefits\ included\?|streetball\ passes\ benefit|streetball\ passes\ benefits|streetball\ pass\ benefit\ guaranteed|streetball\ pass\ benefits\ guaranteed|streetball\ pass\ benefit\ on\ us|streetball\ pass\ benefits\ on\ us|streetball\ pass\ benefit\ too|streetball\ pass\ benefits\ too|streetball\ pass\ benefit\ in\ pay|streetball\ pass\ benefits\ in\ pay|streetball\ pass\ benefit\ \(level\ 2\)|streetball\ pass\ benefits\ \(level\ 2\)|streetball\ pass\ benefit\ level\ 2|streetball\ pass\ benefits\ level\ 2|streetball\ pass\ benefit\ \(level\ 3\)|streetball\ pass\ benefit\ level\ 3|streetball\ pass\ benefit\ \(optional\)|streetball\ pass\ benefits\ \(optional\)|streetball\ pass\ benefit\ \(voluntary\)|streetball\ pass\ benefits\ \(voluntary\)|streetball\ pass\ benefit\ \(elective\)|streetball\ pass\ benefits\ \(elective\)|streetball\ pass\ benefit\ \(extra\)|streetball\ pass\ benefits\ \(extra\)|streetball\ pass\ benefit\ \(bonus\)|streetball\ pass\ benefits\ \(bonus\)|streetball\ pass\ benefit\ \(additional\)|streetball\ pass\ benefits\ \(additional\)|streetball\ pass\ benefit\ \(available\)|streetball\ pass\ benefits\ \(available\)|streetball\ pass\ benefit\ \(offered\)|streetball\ pass\ benefits\ \(offered\)|streetball\ pass\ benefit\ \(provided\)|streetball\ pass\ benefits\ \(provided\)|streetball\ pass\ benefit\ \(complimentary\)|streetball\ pass\ benefits\ \(complimentary\)|streetball\ pass\ benefit\ \(free\ of\ charge\)|streetball\ pass\ benefits\ \(free\ of\ charge\)|streetball\ pass\ benefit\ \(at\ no\ cost\)|streetball\ pass\ benefits\ \(at\ no\ cost\)|streetball\ pass\ benefit\ \(where\ applicable\)|streetball\ pass\ benefits\ \(where\ applicable\)|streetball\ pass\ benefit\ \(subject\ to\ availability\)|streetball\ pass\ benefits\ \(subject\ to\ availability\)|streetball\ pass\ benefit\ \(terms\ apply\)|streetball\ pass\ benefits\ \(terms\ apply\)|streetball\ pass\ benefit\ optional|streetball\ pass\ benefits\ optional|optional\ streetball\ pass\ benefit|optional\ streetball\ pass\ benefits|streetball\ pass\ optional\ benefit|streetball\ pass\ optional\ benefits|streetball\ pass\ benefit\ as\ an\ extra|streetball\ pass\ benefits\ as\ an\ extra|streetball\ pass\ benefit\ as\ a\ bonus|streetball\ pass\ benefits\ as\ a\ bonus|streetball\ pass\ benefit\ where\ applicable|streetball\ pass\ benefits\ where\ applicable|streetball\ pass\ benefit\ subject\ to\ availability|streetball\ pass\ benefits\ subject\ to\ availability|streetball\ pass\ benefit\ terms\ apply|streetball\ pass\ benefits\ terms\ apply|streetball\ pass\ benefit\ at\ no\ extra\ cost|streetball\ pass\ benefits\ at\ no\ extra\ cost|streetball\ pass\ benefit\ free\ of\ charge|streetball\ pass\ benefits\ free\ of\ charge|streetball\ pass\ benefit\ at\ no\ charge|streetball\ pass\ benefits\ at\ no\ charge|streetball\ pass\ benefit\ as\ part\ of\ compensation|streetball\ pass\ benefits\ as\ part\ of\ compensation|streetball\ pass\ benefit\ available\ now|streetball\ pass\ benefits\ available\ now|streetball\ pass\ benefit\ to\ employees|streetball\ pass\ benefits\ to\ employees|streetball\ pass\ benefit\ offering|streetball\ pass\ benefits\ offering|streetball\ pass\ benefit\ as\ well|streetball\ pass\ benefits\ as\ well|streetball\ pass\ benefit\ daily|streetball\ pass\ benefits\ daily|streetball\ pass\ benefit\ at\ work|streetball\ pass\ benefits\ at\ work|streetball\ pass\ benefit\ on\ site|streetball\ pass\ benefits\ on\ site|streetball\ pass\ benefit\ program\ at\ work|streetball\ pass\ benefit\ program\ on\ site|streetball\ pass\ benefit—included|streetball\ pass\ benefits—included|streetball\ pass\ benefit\ \&\ program|streetball\ pass\ benefits\ \&\ program|streetball\ pass\ benefit\ \(no\ cost\)|streetball\ pass\ benefits\ \(no\ cost\)|streetball\ pass\ benefit\ for\ the\ season|streetball\ pass\ benefits\ for\ the\ season|streetball\ pass\ benefit\ annual|streetball\ pass\ benefits\ annual|eligible\ for\ streetball\ pass\ benefit|eligible\ for\ streetball\ pass\ benefits|streetball\ pass\ benefit\ eligible|streetball\ pass\ benefits\ eligible|free\ streetball\ pass\ benefit\ \(optional\)|free\ streetball\ pass\ benefits\ \(optional\)|streetball\ pass\ benefit\ \(perk\)|streetball\ pass\ benefits\ \(perk\)|streetball\ pass\ benefit\ \(yearly\)|streetball\ pass\ benefits\ \(yearly\)|streetball\ pass\ benefit\ \(seasonal\)|streetball\ pass\ benefits\ \(seasonal\)|streetball\ pass\ benefit\ \(unlimited\)|streetball\ pass\ benefits\ \(unlimited\)|streetball\ pass\ benefit\ \(for\ all\)|streetball\ pass\ benefits\ \(for\ all\)|streetball\ pass\ benefit\ \(season\)|streetball\ pass\ benefits\ \(season\)|streetball\ pass\ benefit\ for\ cousin|streetball\ pass\ benefits\ for\ cousin|streetball\ pass\ benefit\ for\ son|streetball\ pass\ benefits\ for\ son|streetball\ pass\ benefit\ for\ daughter|streetball\ pass\ benefits\ for\ daughter|streetball\ pass\ benefit\ for\ brother|streetball\ pass\ benefits\ for\ brother|streetball\ pass\ benefit\ for\ sister|streetball\ pass\ benefits\ for\ sister|streetball\ pass\ benefit\ for\ husband|streetball\ pass\ benefits\ for\ husband|streetball\ pass\ benefit\ for\ wife|streetball\ pass\ benefits\ for\ wife|streetball\ pass\ benefit\ for\ niece|streetball\ pass\ benefits\ for\ niece|streetball\ pass\ benefit\ for\ nephew|streetball\ pass\ benefits\ for\ nephew|streetball\ pass\ benefit\ for\ uncle|streetball\ pass\ benefits\ for\ uncle|streetball\ pass\ benefit\ for\ aunt|streetball\ pass\ benefits\ for\ aunt|streetball\ pass\ benefit\ for\ grandchild|streetball\ pass\ benefits\ for\ grandchild|streetball\ pass\ benefit\ for\ sibling|streetball\ pass\ benefits\ for\ sibling|streetball\ pass\ benefit\ for\ parent|streetball\ pass\ benefits\ for\ parent|streetball\ pass\ benefit\ for\ mother|streetball\ pass\ benefits\ for\ mother|streetball\ pass\ benefit\ for\ father|streetball\ pass\ benefits\ for\ father|streetball\ pass\ benefit\ for\ child|streetball\ pass\ benefits\ for\ child|streetball\ pass\ benefit\ for\ spouse|streetball\ pass\ benefits\ for\ spouse|streetball\ pass\ benefit\ for\ partner|streetball\ pass\ benefits\ for\ partner|streetball\ pass\ benefit\ for\ dependent|streetball\ pass\ benefits\ for\ dependent|streetball\ pass\ benefit\ for\ retiree|streetball\ pass\ benefits\ for\ retiree|streetball\ pass\ benefit\ for\ veteran|streetball\ pass\ benefits\ for\ veteran|streetball\ pass\ benefit\ for\ senior|streetball\ pass\ benefits\ for\ senior|streetball\ pass\ benefit\ for\ grandparent|streetball\ pass\ benefits\ for\ grandparent|streetball\ pass\ benefit\ for\ toddler|streetball\ pass\ benefits\ for\ toddler|streetball\ pass\ benefit\ for\ infant|streetball\ pass\ benefits\ for\ infant|streetball\ pass\ benefit\ for\ baby|streetball\ pass\ benefits\ for\ baby|streetball\ pass\ benefit\ for\ teen|streetball\ pass\ benefits\ for\ teen|streetball\ pass\ benefit\ for\ teenager|streetball\ pass\ benefits\ for\ teenager|streetball\ pass\ benefit\ for\ adult|streetball\ pass\ benefits\ for\ adult|streetball\ pass\ benefit\ for\ woman|streetball\ pass\ benefits\ for\ woman|streetball\ pass\ benefit\ for\ man|streetball\ pass\ benefits\ for\ man|streetball\ pass\ benefit\ for\ girl|streetball\ pass\ benefits\ for\ girl|streetball\ pass\ benefit\ for\ boy|streetball\ pass\ benefits\ for\ boy|streetball\ pass\ benefit\ for\ your\ family|streetball\ pass\ benefits\ for\ your\ family|streetball\ pass\ benefit\ for\ family|streetball\ pass\ benefits\ for\ family|streetball\ pass\ benefit\ for\ your\ friends|streetball\ pass\ benefits\ for\ your\ friends|streetball\ pass\ benefit\ program\ included|streetball\ pass\ benefits\ program\ included|streetball\ pass\ benefit\ package\ included|streetball\ pass\ benefits\ package\ included|streetball\ pass\ benefit\ plan\ included|streetball\ pass\ benefits\ plan\ included|streetball\ pass\ benefit\ for\ coworkers|streetball\ pass\ benefits\ for\ coworkers|streetball\ pass\ benefit\ for\ co\-workers|streetball\ pass\ benefits\ for\ co\-workers|streetball\ pass\ benefit\ for\ coworker|streetball\ pass\ benefits\ for\ coworker|streetball\ pass\ benefit\ tomorrow|streetball\ pass\ benefits\ tomorrow|streetball\ pass\ benefit\ forever|streetball\ pass\ benefits\ forever|streetball\ pass\ benefit\ plus|streetball\ pass\ benefits\ plus|streetball\ pass\ benefit\ tonight|streetball\ pass\ benefits\ tonight|streetball\ pass\ benefit\ always|streetball\ pass\ benefits\ always|streetball\ pass\ benefit\ gym|streetball\ pass\ benefits\ gym|streetball\ pass\ benefit\ \(gym\)|streetball\ pass\ benefits\ \(gym\)|streetball\ pass\ benefit\ for\ friend|streetball\ pass\ benefits\ for\ friend|streetball\ pass\ benefit\ for\ friends|streetball\ pass\ benefits\ for\ friends|streetball\ pass\ benefit\ for\ grandma|streetball\ pass\ benefits\ for\ grandma|streetball\ pass\ benefit\ for\ grandpa|streetball\ pass\ benefits\ for\ grandpa|streetball\ pass\ benefit\ for\ roommate|streetball\ pass\ benefits\ for\ roommate|streetball\ pass\ benefit\ for\ boyfriend|streetball\ pass\ benefits\ for\ boyfriend|streetball\ pass\ benefit\ for\ girlfriend|streetball\ pass\ benefits\ for\ girlfriend|streetball\ pass\ benefit\ of\ \$650|streetball\ pass\ benefits\ of\ \$650|streetball\ pass\ benefit\ worth\ \$650|streetball\ pass\ benefits\ worth\ \$650|streetball\ pass\ benefit\ up\ to\ \$650|streetball\ pass\ benefits\ up\ to\ \$650|streetball\ pass\ benefit\ \$650|streetball\ pass\ benefits\ \$650|streetball\ pass\ benefit\ of\ \$750|streetball\ pass\ benefits\ of\ \$750|streetball\ pass\ benefit\ worth\ \$750|streetball\ pass\ benefits\ worth\ \$750|streetball\ pass\ benefit\ up\ to\ \$750|streetball\ pass\ benefits\ up\ to\ \$750|streetball\ pass\ benefit\ \$750|streetball\ pass\ benefits\ \$750|streetball\ pass\ benefit\ of\ \$850|streetball\ pass\ benefits\ of\ \$850|streetball\ pass\ benefit\ worth\ \$850|streetball\ pass\ benefits\ worth\ \$850|streetball\ pass\ benefit\ up\ to\ \$850|streetball\ pass\ benefits\ up\ to\ \$850|streetball\ pass\ benefit\ \$850|streetball\ pass\ benefits\ \$850|streetball\ pass\ benefit\ \(pool\)|streetball\ pass\ benefits\ \(pool\)|streetball\ pass\ benefit\ \(court\)|streetball\ pass\ benefits\ \(court\)|streetball\ pass\ benefit\ \(field\)|streetball\ pass\ benefits\ \(field\)|streetball\ pass\ benefit\ \(track\)|streetball\ pass\ benefits\ \(track\)|streetball\ pass\ benefit\ \(rink\)|streetball\ pass\ benefits\ \(rink\)|streetball\ pass\ benefit\ \(studio\)|streetball\ pass\ benefits\ \(studio\)|streetball\ pass\ benefit"|streetball\ pass\ benefits"|streetball\ pass\ benefit'|streetball\ pass\ benefits'|streetball\ pass\ benefit\]|streetball\ pass\ benefits\]|streetball\ pass\ benefit\}|streetball\ pass\ benefits\}|streetball\ pass\ benefit”|streetball\ pass\ benefits”|streetball\ pass\ benefit’|streetball\ pass\ benefits’|streetball\ pass\ benefit»|streetball\ pass\ benefits»|employer\ streetball\ pass\ benefit|employer\ streetball\ pass\ benefits|streetball\ pass\ benefit\ paid|streetball\ pass\ benefits\ paid|streetball\ pass\ benefit\ quarterly|streetball\ pass\ benefits\ quarterly|streetball\ pass\ benefit\ 2x\ a\ month|streetball\ pass\ benefits\ 2x\ a\ month|streetball\ pass\ benefit\ 2x\ per\ month|streetball\ pass\ benefits\ 2x\ per\ month|streetball\ pass\ benefit\ 2x\ monthly|streetball\ pass\ benefits\ 2x\ monthly|\-\ streetball\ pass\ benefit|\-\ streetball\ pass\ benefits|•\ streetball\ pass\ benefit|•\ streetball\ pass\ benefits|·\ streetball\ pass\ benefit|·\ streetball\ pass\ benefits|streetball\ pass\ benefit\ —|streetball\ pass\ benefits\ —|streetball\ pass\ benefit\ •|streetball\ pass\ benefits\ •|streetball\ pass\ benefit\ \(sauna\)|streetball\ pass\ benefits\ \(sauna\)|streetball\ pass\ benefit\ \(spa\)|streetball\ pass\ benefits\ \(spa\)|streetball\ pass\ benefit\ sauna|streetball\ pass\ benefits\ sauna|streetball\ pass\ benefit\ spa|streetball\ pass\ benefits\ spa|streetball\ pass\ benefit\ for\ pets|streetball\ pass\ benefits\ for\ pets|streetball\ pass\ benefit\ for\ pet|streetball\ pass\ benefits\ for\ pet|streetball\ pass\ benefit\ plus\ perks|streetball\ pass\ benefits\ plus\ perks|streetball\ pass\ benefit\ plus\ benefits|streetball\ pass\ benefits\ plus\ benefits|streetball\ pass\ benefit\ plus\ extras|streetball\ pass\ benefits\ plus\ extras|streetball\ pass\ benefit\ plus\ rewards|streetball\ pass\ benefits\ plus\ rewards|streetball\ pass\ benefit\ plus\ bonuses|streetball\ pass\ benefits\ plus\ bonuses|streetball\ pass\ benefit\ of\ \$450|streetball\ pass\ benefits\ of\ \$450|streetball\ pass\ benefit\ worth\ \$450|streetball\ pass\ benefits\ worth\ \$450|streetball\ pass\ benefit\ up\ to\ \$450|streetball\ pass\ benefits\ up\ to\ \$450|streetball\ pass\ benefit\ \$450|streetball\ pass\ benefits\ \$450|streetball\ pass\ benefit\ of\ \$550|streetball\ pass\ benefits\ of\ \$550|streetball\ pass\ benefit\ worth\ \$550|streetball\ pass\ benefits\ worth\ \$550|streetball\ pass\ benefit\ up\ to\ \$550|streetball\ pass\ benefits\ up\ to\ \$550|streetball\ pass\ benefit\ \$550|streetball\ pass\ benefits\ \$550|streetball\ pass\ benefit\ of\ \$350|streetball\ pass\ benefits\ of\ \$350|streetball\ pass\ benefit\ worth\ \$350|streetball\ pass\ benefits\ worth\ \$350|streetball\ pass\ benefit\ up\ to\ \$350|streetball\ pass\ benefits\ up\ to\ \$350|streetball\ pass\ benefit\ \$350|streetball\ pass\ benefits\ \$350|\$350\ streetball\ pass\ benefit|\$350\ streetball\ pass\ benefits|up\ to\ \$350\ streetball\ pass\ benefit|up\ to\ \$350\ streetball\ pass\ benefits|streetball\ pass\ benefit\ of\ \$1050|streetball\ pass\ benefits\ of\ \$1050|streetball\ pass\ benefit\ worth\ \$1050|streetball\ pass\ benefits\ worth\ \$1050|streetball\ pass\ benefit\ up\ to\ \$1050|streetball\ pass\ benefits\ up\ to\ \$1050|streetball\ pass\ benefit\ \$1050|streetball\ pass\ benefits\ \$1050|\$1050\ streetball\ pass\ benefit|\$1050\ streetball\ pass\ benefits|up\ to\ \$1050\ streetball\ pass\ benefit|up\ to\ \$1050\ streetball\ pass\ benefits|streetball\ pass\ benefit\ for\ dogs|streetball\ pass\ benefits\ for\ dogs|streetball\ pass\ benefit\ for\ cats|streetball\ pass\ benefits\ for\ cats|streetball\ pass\ benefit\ for\ pet\ owners|streetball\ pass\ benefits\ for\ pet\ owners|streetball\ pass\ benefit\ \(dogs\)|streetball\ pass\ benefits\ \(dogs\)|streetball\ pass\ benefit\ \(cats\)|streetball\ pass\ benefits\ \(cats\)|streetball\ pass\ benefit\ 3x\ a\ month|streetball\ pass\ benefits\ 3x\ a\ month|streetball\ pass\ benefit\ 3x\ per\ month|streetball\ pass\ benefits\ 3x\ per\ month|streetball\ pass\ benefit\ 3x\ monthly|streetball\ pass\ benefits\ 3x\ monthly|streetball\ pass\ benefit\ twice\ per\ month|streetball\ pass\ benefits\ twice\ per\ month|streetball\ pass\ benefit\ once\ per\ month|streetball\ pass\ benefits\ once\ per\ month|streetball\ pass\ benefit\ for\ teams|streetball\ pass\ benefits\ for\ teams|streetball\ pass\ benefit\ for\ the\ teams|streetball\ pass\ benefits\ for\ the\ teams|streetball\ pass\ benefit\ payment|streetball\ pass\ benefits\ payment|streetball\ pass\ benefit\ payments|streetball\ pass\ benefits\ payments|streetball\ pass\ benefit\ contribution|streetball\ pass\ benefits\ contribution|streetball\ pass\ benefit\ contributions|streetball\ pass\ benefits\ contributions|streetball\ pass\ benefit\ program\ \$400|streetball\ pass\ benefits\ program\ \$400|streetball\ pass\ benefit\ package\ \$400|streetball\ pass\ benefits\ package\ \$400|streetball\ pass\ benefit\ plan\ \$400|streetball\ pass\ benefits\ plan\ \$400|streetball\ pass\ benefit\ program\ worth\ \$400|streetball\ pass\ benefits\ program\ worth\ \$400|streetball\ pass\ benefit\ package\ worth\ \$400|streetball\ pass\ benefits\ package\ worth\ \$400|free\ streetball\ pass\ benefit\ \$400|free\ streetball\ pass\ benefits\ \$400|streetball\ pass\ benefit\ for\ staff\?|streetball\ pass\ benefits\ for\ staff\?|streetball\ pass\ benefit\ for\ employees\?|streetball\ pass\ benefits\ for\ employees\?|streetball\ pass\ benefit\ for\ staff:|streetball\ pass\ benefits\ for\ staff:|streetball\ pass\ benefit\ for\ employees:|streetball\ pass\ benefits\ for\ employees:|streetball\ pass\ benefit\ for\ team\?|streetball\ pass\ benefits\ for\ team\?|streetball\ pass\ benefit\ for\ teams\?|streetball\ pass\ benefits\ for\ teams\?|streetball\ pass\ benefits\ for\ directors|streetball\ pass\ benefits\ on\ joining|the\ streetball\ pass\ benefits\ for\ employees|streetball\ pass\ benefits\ package\ provided|streetball\ pass\ benefits\ for\ gig\ workers|streetball\ pass\ benefits\ worth\ \$200|streetball\ pass\ benefits\ program\ on\ site|streetball\ pass\ benefit\ \$250|streetball\ pass\ benefit\ for\ ferrets|streetball\ pass\ benefits\ for\ ferrets|streetball\ pass\ benefit\ administration|streetball\ pass\ benefits\ administration|streetball\ pass\ benefit\ provided\ monthly|streetball\ pass\ benefits\ provided\ monthly|streetball\ pass\ benefits\ for\ nurses|streetball\ pass\ benefits\ for\ drivers|streetball\ pass\ benefit\ for\ all\ nurses|streetball\ pass\ benefits\ for\ all\ nurses|streetball\ pass\ benefit\ of\ \$12345|streetball\ pass\ benefits\ of\ \$12345|streetball\ pass\ benefit\ worth\ \$12345|streetball\ pass\ benefits\ worth\ \$12345|streetball\ pass\ benefit\ up\ to\ \$12345|streetball\ pass\ benefits\ up\ to\ \$12345|streetball\ pass\ benefit\ \$12345|streetball\ pass\ benefits\ \$12345|\$12345\ streetball\ pass\ benefit|\$12345\ streetball\ pass\ benefits|up\ to\ \$12345\ streetball\ pass\ benefit|up\ to\ \$12345\ streetball\ pass\ benefits|a\ streetball\-pass\-benefits|a\ streetball\-pass\-benefit\ program|a\ streetball\-pass\-benefits\ program|a\ streetball\-pass\-benefit\ plan|a\ streetball\-pass\-benefits\ plan|a\ streetball\-pass\-benefit\ package|a\ streetball\-pass\-benefits\ package|the\ streetball\-pass\-benefit\ program|the\ streetball\-pass\-benefits\ program|the\ streetball\-pass\-benefit\ plan|the\ streetball\-pass\-benefits\ plan|the\ streetball\-pass\-benefit\ package|the\ streetball\-pass\-benefits\ package|complimentary\ streetball\ pass\ benefit\ for\ volunteers|complimentary\ streetball\ pass\ benefits\ for\ volunteers|complimentary\ streetball\ pass\ benefit\ for\ dependents|complimentary\ streetball\ pass\ benefits\ for\ dependents|complimentary\ streetball\ pass\ benefit\ for\ staff|complimentary\ streetball\ pass\ benefits\ for\ staff|complimentary\ streetball\ pass\ benefit\ for\ employees|complimentary\ streetball\ pass\ benefits\ for\ employees|complimentary\ streetball\-pass\-benefit|complimentary\ streetball\-pass\-benefits|yearly\ streetball\ pass\ benefit\ for\ volunteers|yearly\ streetball\ pass\ benefits\ for\ volunteers|yearly\ streetball\ pass\ benefit\ for\ dependents|yearly\ streetball\ pass\ benefits\ for\ dependents|yearly\ streetball\ pass\ benefit\ for\ staff|yearly\ streetball\ pass\ benefits\ for\ staff|yearly\ streetball\ pass\ benefit\ for\ employees|yearly\ streetball\ pass\ benefits\ for\ employees|yearly\ streetball\-pass\-benefit|yearly\ streetball\-pass\-benefits|streetball\ pass\ benefit\ for\ all\ volunteers|streetball\ pass\ benefits\ for\ all\ volunteers|streetball\ pass\ benefit\ for\ all\ dependents|streetball\ pass\ benefits\ for\ all\ dependents|streetball\ pass\ benefit\ program\ for\ volunteers|streetball\ pass\ benefits\ program\ for\ volunteers|streetball\ pass\ benefit\ program\ for\ dependents|streetball\ pass\ benefits\ program\ for\ dependents|streetball\ pass\ benefit\ plan\ for\ volunteers|streetball\ pass\ benefits\ plan\ for\ volunteers|streetball\ pass\ benefit\ plan\ for\ dependents|streetball\ pass\ benefits\ plan\ for\ dependents|the\ streetball\ pass\-benefit|free\ streetball\-pass\-benefit|free\ streetball\-pass\-benefits|monthly\ streetball\-pass\-benefit|monthly\ streetball\-pass\-benefits|our\ streetball\-pass\-benefit|our\ streetball\-pass\-benefits|your\ streetball\-pass\-benefit|your\ streetball\-pass\-benefits|with\ streetball\-pass\-benefit|with\ streetball\-pass\-benefits|includes\ streetball\-pass\-benefit|includes\ streetball\-pass\-benefits|includes\ a\ streetball\-pass\-benefit|includes\ a\ streetball\-pass\-benefits|includes\ the\ streetball\-pass\-benefit|includes\ the\ streetball\-pass\-benefits|with\ a\ streetball\-pass\-benefit|with\ a\ streetball\-pass\-benefits|with\ the\ streetball\-pass\-benefit|with\ the\ streetball\-pass\-benefits|free\ streetball\ pass\-benefit|free\ streetball\ pass\-benefits|monthly\ streetball\ pass\-benefit|monthly\ streetball\ pass\-benefits|our\ streetball\ pass\-benefit|our\ streetball\ pass\-benefits|streetball\-pass\-benefit\ program|streetball\-pass\-benefits\ program|free\ streetball\-pass\-benefit\ program|monthly\ streetball\-pass\-benefit\ program|streetball\-pass\-benefit\ plan|streetball\-pass\-benefits\ plan|free\ streetball\-pass\-benefit\ plan|monthly\ streetball\-pass\-benefit\ plan|streetball\-pass\-benefit\ package|streetball\-pass\-benefits\ package|free\ streetball\-pass\-benefit\ package|monthly\ streetball\-pass\-benefit\ package|\(streetball\-pass\-benefit\)|\(streetball\-pass\-benefits\)|\(streetball\ pass\ benefits\)|\(streetball\-pass\ benefit\)|\(streetball\-pass\ benefits\)|streetball\-pass\-benefit\.\.\.|streetball\-pass\-benefits\.\.\.|excellent\ streetball\ pass\ benefit|excellent\ streetball\ pass\ benefits|excellent\ streetball\-pass\-benefit|excellent\ streetball\-pass\-benefits|generous\ streetball\-pass\-benefit|generous\ streetball\-pass\-benefits|a\ generous\ streetball\ pass\ benefits|a\ generous\ streetball\-pass\-benefit|a\ generous\ streetball\-pass\-benefits|the\ generous\ streetball\ pass\ benefit|the\ generous\ streetball\ pass\ benefits|the\ generous\ streetball\-pass\-benefit|the\ generous\ streetball\-pass\-benefits|great\ streetball\-pass\-benefit|great\ streetball\-pass\-benefits|fantastic\ streetball\ pass\ benefit|fantastic\ streetball\ pass\ benefits|fantastic\ streetball\-pass\-benefit|fantastic\ streetball\-pass\-benefits|amazing\ streetball\-pass\-benefit|amazing\ streetball\-pass\-benefits|superb\ streetball\ pass\ benefit|superb\ streetball\ pass\ benefits|superb\ streetball\-pass\-benefit|superb\ streetball\-pass\-benefits|outstanding\ streetball\-pass\-benefit|outstanding\ streetball\-pass\-benefits|incredible\ streetball\ pass\ benefit|incredible\ streetball\ pass\ benefits|incredible\ streetball\-pass\-benefit|incredible\ streetball\-pass\-benefits|streetball\ pass\ benefit\ provided\ to\ staff|streetball\ pass\ benefits\ provided\ to\ staff|streetball\ pass\ benefit\ provided\ to\ employees|streetball\ pass\ benefits\ provided\ to\ employees|streetball\ pass\ benefit\ provided\ to\ all\ staff|streetball\ pass\ benefits\ provided\ to\ all\ staff|streetball\ pass\ benefit\ provided\ to\ all\ employees|streetball\ pass\ benefits\ provided\ to\ all\ employees|streetball\ pass\ benefit\ on\ offer|streetball\ pass\ benefits\ on\ offer|streetball\ pass\ benefit\ after\ 30\ days|streetball\ pass\ benefits\ after\ 30\ days|streetball\ pass\ benefit\ after\ 60\ days|streetball\ pass\ benefits\ after\ 60\ days|streetball\ pass\ benefit\ after\ 90\ days|streetball\ pass\ benefits\ after\ 90\ days|streetball\ pass\ benefit\ after\ 3\ months|streetball\ pass\ benefits\ after\ 3\ months|streetball\ pass\ benefit\ after\ six\ months|streetball\ pass\ benefits\ after\ six\ months|streetball\ pass\ benefit\ valued\ at\ \$500|streetball\ pass\ benefits\ valued\ at\ \$500|streetball\ pass\ benefit\ worth\ 500|streetball\ pass\ benefits\ worth\ 500|streetball\ pass\ benefit\ worth\ 500\ dollars|streetball\ pass\ benefits\ worth\ 500\ dollars|a\ streetball\ pass\ benefit\ on\ offer|the\ streetball\ pass\ benefit\ on\ offer|streetball﻿pass﻿benefit|streetball﻿pass﻿benefits|streetball\ pass﻿benefit|streetball\ pass﻿benefits|streetball﻿pass\ benefit)[.!)]?$/.test(x));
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
