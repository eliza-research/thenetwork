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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:candlepins\ pass\ benefit|candlepins\ pass\ benefit\ program|candlepins\ pass\ provided\ benefit|candlepins\ pass\ allowance\ benefit|candlepins\ pass\ stipend\ benefit|candlepins\ pass\ coverage\ benefit|candlepins\ pass\ perk\ benefit\ program|candlepins\ pass\ access\ benefit\ program|candlepins\ pass\ benefit\ provided|employee\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ program\ provided|candlepins\ pass\ benefits|candlepins\ pass\ benefit\ included|candlepins\ pass\ benefit\ package|includes\ candlepins\ pass\ benefit|free\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\-program|candlepins\-pass\ benefit\-program|candlepins\ pass\ benefit\ plan|candlepins\ pass\ benefit\ offered|candlepins\ pass\ benefits\ program|candlepins\ pass\-benefit|candlepins\-pass\ benefit|candlepins\-pass\-benefit|candlepins\ pass\-benefit\ program|candlepins\ pass\ benefits\ package|employee\ candlepins\ pass\ benefits|candlepins\ pass\ benefits\ included|candlepins\-pass\ benefits|candlepins\ pass\ benefits\ plan|candlepins\ pass\ benefits\ offered|includes\ candlepins\ pass\ benefits|free\ candlepins\ pass\ benefits|a\ candlepins\ pass\ benefit|the\ candlepins\ pass\ benefit|\(candlepins\ pass\ benefit\)|candlepins\ pass\ benefit\?|candlepins\ pass\ benefit:|candlepins–pass\ benefit|a\ candlepins\ pass\ benefits|the\ candlepins\ pass\ benefits|free\ candlepins\ pass\ benefits\ program|includes\ candlepins\ pass\ benefit\ program|free\ candlepins\ pass\ benefit\ program|candlepins\ pass\ benefit\ available|candlepins\ pass\ benefits\ available|our\ candlepins\ pass\ benefit|with\ candlepins\ pass\ benefit|candlepins\ pass–benefit|candlepins\ pass\ benefit\ for\ employees|candlepins\ pass\ benefits\ for\ employees|candlepins\ pass\ benefit\ for\ staff|candlepins\ pass\ benefits\ for\ staff|candlepins\ pass\ benefit\ for\ all\ staff|candlepins\ pass\ benefits\ for\ all\ staff|candlepins—pass\ benefit|candlepins\ pass—benefit|candlepins—pass\ benefits|candlepins\ pass—benefits|candlepins–pass\ benefits|candlepins\ pass–benefits|candlepins\ pass\-benefits|candlepins\-pass\-benefits|candlepins\ pass\-benefits\ program|candlepins\-pass\ benefits\ program|candlepins\ pass\ benefit\ for\ all\ employees|candlepins\ pass\ benefits\ for\ all\ employees|candlepins\-pass\ benefit\ program|candlepins\-pass\ benefit\ plan|candlepins\-pass\ benefits\ plan|candlepins\ pass\ benefit\ programs|candlepins\ pass\ benefits\ programs|candlepins\ pass\ benefits\-program|candlepins–pass\ benefit\ program|candlepins—pass\ benefit\ program|a\ candlepins\ pass\ benefit\ program|the\ candlepins\ pass\ benefit\ program|a\ candlepins\ pass\ benefits\ program|candlepins–pass–benefit|candlepins–pass–benefits|candlepins—pass—benefit|candlepins\ pass\ benefit\ for\ team|candlepins\ pass\ benefits\ for\ team|candlepins\ pass\ benefit\ for\ the\ team|candlepins\ pass\ benefits\ for\ the\ team|including\ candlepins\ pass\ benefit|including\ candlepins\ pass\ benefits|includes\ a\ candlepins\ pass\ benefit|includes\ the\ candlepins\ pass\ benefit|including\ a\ candlepins\ pass\ benefit|including\ the\ candlepins\ pass\ benefit|your\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ packages|candlepins\ pass\ benefit\ plans|candlepins\ pass\ benefits\ packages|candlepins\ pass\ benefits\ plans|candlepins\ pass\ benefit\ for\ everyone|candlepins\ pass\ benefits\ for\ everyone|candlepins\ pass\ benefit\ for\ members|candlepins\ pass\ benefit\ for\ workers|candlepins—pass—benefits|candlepins\ pass\ benefit\ for\ team\ members|candlepins\ pass\ benefit\ for\ colleagues|candlepins\ pass\ benefits\ for\ colleagues|candlepins\ pass\ benefit\ for\ teammates|candlepins\ pass\ benefits\ for\ teammates|candlepins\ pass\ benefits\ for\ workers|candlepins\ pass\ benefit\ for\ all\ workers|candlepins\ pass\ benefit\ for\ personnel|candlepins\ pass\ benefits\ for\ personnel|candlepins\ pass\ benefits\ for\ all\ workers|candlepins\ pass\ benefits\ for\ all\ members|candlepins\ pass\ benefit\ for\ all\ members|candlepins\ pass\ benefit\ program\ for\ employees|candlepins\ pass\ benefits\ program\ for\ employees|candlepins\ pass\ benefit\ plan\ for\ staff|candlepins\ pass\ benefits\ plan\ for\ staff|candlepins\ pass\ benefit\ program\ for\ staff|candlepins\ pass\ benefit\ plan\ for\ employees|candlepins\ pass\ benefits\ program\ for\ staff|candlepins\ pass\ benefits\ plan\ for\ employees|candlepins\ pass\ benefit\ for\ our\ staff|candlepins\ pass\ benefits\ for\ our\ staff|candlepins\ pass\ benefit\ for\ our\ team|candlepins\ pass\ benefits\ for\ our\ team|candlepins\ pass\ benefit\ for\ our\ employees|employee\ candlepins\ pass\ benefit\ program|employee\ candlepins\ pass\ benefits\ program|employee\ candlepins\ pass\ benefit\ plan|employees\ candlepins\ pass\ benefit\ program|staff\ candlepins\ pass\ benefit\ program|monthly\ candlepins\ pass\ benefit|monthly\ candlepins\ pass\ benefits|monthly\ candlepins\ pass\ benefit\ program|monthly\ candlepins\ pass\ benefits\ program|monthly\ candlepins\ pass\ benefit\ plan|monthly\ candlepins\ pass\ benefits\ plan|free\ candlepins\ pass\ benefit\ plan|free\ candlepins\ pass\ benefits\ plan|candlepins\ pass\ benefit\ plan\ provided|candlepins\ pass\ benefits\ plan\ provided|candlepins\ pass\ benefit\ package\ provided|our\ candlepins\ pass\ benefits|candlepins\-pass\ benefit\ for\ staff|candlepins\-pass\ benefits\ for\ staff|candlepins\-pass\ benefit\ for\ employees|candlepins\-pass\ benefit\ for\ team|candlepins\-pass\ benefit\ for\ all\ employees|candlepins\-pass\ benefit\ for\ all\ staff|candlepins\ pass\ benefit\ for\ contractors|candlepins\ pass\ benefits\ for\ contractors|candlepins\ pass\ benefit\ scheme|candlepins\ pass\ benefits\ scheme|a\ candlepins\-pass\-benefit|a\ candlepins\-pass\ benefit|a\ candlepins\ pass\-benefit|the\ candlepins\-pass\-benefit|the\ candlepins\-pass\ benefits|the\ candlepins\ pass\-benefits|the\ candlepins\-pass\-benefits|candlepins\-pass\ benefits\ programs|candlepins\-pass\-benefits\ programs|candlepins\ pass\-benefits\ programs|annual\ candlepins\ pass\ benefit|annual\ candlepins\ pass\ benefits|annual\ candlepins\ pass\ benefit\ program|annual\ candlepins\ pass\ benefit\ plan|candlepins\ pass\ benefit\ for\ interns|candlepins\ pass\ benefits\ for\ interns|candlepins\ pass\ benefit\ program\ for\ interns|generous\ candlepins\ pass\ benefit|generous\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ for\ you|candlepins\ pass\ benefits\ for\ you|with\ a\ candlepins\ pass\ benefit|with\ a\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ program\ for\ team|candlepins\ pass\ benefits\ program\ for\ team|candlepins\ pass\ benefit\ plan\ for\ team|candlepins\ pass\ benefits\ plan\ for\ team|candlepins\ pass\ benefit\ program\ for\ the\ team|candlepins\ pass\ benefit\ plan\ for\ the\ team|candlepins\ pass\ benefit\ program\ for\ our\ team|candlepins\ pass\ benefit\ plan\ for\ our\ team|candlepins\ pass\ benefit\ package\ for\ team|candlepins\ pass\ benefits\ package\ for\ team|candlepins\ pass\ benefit\ programs\ for\ team|candlepins\ pass\ benefit\ plans\ for\ team|candlepins\ pass\ benefit\ for\ new\ hires|candlepins\ pass\ benefits\ for\ new\ hires|candlepins\ pass\ benefit\ program\ for\ new\ hires|quarterly\ candlepins\ pass\ benefit|quarterly\ candlepins\ pass\ benefits|quarterly\ candlepins\ pass\ benefit\ program|quarterly\ candlepins\ pass\ benefit\ plan|candlepins\ passs\ benefit|candlepins\ passs\ benefits|candlepins\ pass\ benefit\ monthly|candlepins\ pass\ benefits\ monthly|wellness\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\.\.\.|candlepins\ pass\ benefit\ program\ for\ all\ employees|candlepins\ pass\ benefit\ plan\ for\ all\ staff|candlepins\ pass\ benefit\ package\ for\ employees|candlepins\ pass\ benefit\ program\ for\ contractors|candlepins\ pass\ benefit\ scheme\ for\ employees|candlepins\ pass\ benefit\ for\ all\ team\ members|candlepins\ pass\ benefit\ available\ for\ employees|candlepins\ pass\ benefit\ included\ for\ staff|candlepins\ pass\ benefit\ stipend|candlepins\ pass\ benefit\ of\ \$100|candlepins\ pass\ benefits\ program\ for\ all\ employees|candlepins\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ candlepins\ pass\ benefit|free\ monthly\ candlepins\ pass\ benefits|monthly\ free\ candlepins\ pass\ benefit|free\ weekly\ candlepins\ pass\ benefit|free\ annual\ candlepins\ pass\ benefit|free\ quarterly\ candlepins\ pass\ benefit|weekly\ candlepins\ pass\ benefit|weekly\ candlepins\ pass\ benefits|daily\ candlepins\ pass\ benefit|daily\ candlepins\ pass\ benefits|generous\ candlepins\ pass\ benefit\ program|generous\ candlepins\ pass\ benefits\ program|generous\ candlepins\ pass\ benefit\ plan|generous\ candlepins\ pass\ benefit\ package|monthly\ candlepins\ pass\ benefit\ package|monthly\ candlepins\ pass\ benefits\ package|annual\ candlepins\ pass\ benefit\ package|quarterly\ candlepins\ pass\ benefit\ package|weekly\ candlepins\ pass\ benefit\ package|monthly\ candlepins\ pass\ stipend\ benefit|candlepins\ pass\ benefit\ entitlement|candlepins\ pass\ benefits\ entitlement|candlepins\ pass\ benefit\ offer|candlepins\ pass\ benefits\ offer|candlepins\ pass\ benefit\ perk|candlepins\ pass\ benefits\ perk|candlepins\ pass\ benefit\ available\ for\ staff|candlepins\ pass\ benefit\ \(included\)|candlepins\ pass\ benefits\ \(included\)|free\ candlepins\ pass\ benefit\ for\ staff|free\ candlepins\ pass\ benefits\ for\ staff|free\ candlepins\ pass\ benefit\ for\ employees|free\ candlepins\ pass\ benefits\ for\ employees|free\ candlepins\ pass\ benefit\ for\ team|free\ candlepins\ pass\ benefit\ for\ all\ staff|free\ candlepins\ pass\ benefit\ for\ our\ staff|free\ candlepins\ pass\ benefit\ for\ our\ team|our\ candlepins\ pass\ benefit\ program|our\ candlepins\ pass\ benefits\ program|our\ candlepins\ pass\ benefit\ plan|our\ candlepins\ pass\ benefits\ plan|our\ candlepins\ pass\ benefit\ package|our\ candlepins\ pass\ benefits\ package|your\ candlepins\ pass\ benefit\ program|your\ candlepins\ pass\ benefit\ plan|candlepins\ pass\ benefit\ for\ remote\ staff|candlepins\ pass\ benefits\ for\ remote\ staff|candlepins\ pass\ benefit\ for\ remote\ employees|candlepins\ pass\ benefits\ for\ remote\ employees|candlepins\ pass\ benefit\ for\ remote\ team|candlepins\ pass\ benefit\ for\ remote\ workers|candlepins\ pass\ benefit\ for\ remote\ team\ members|remote\ candlepins\ pass\ benefit|remote\ candlepins\ pass\ benefits|remote\ candlepins\ pass\ benefit\ program|candlepins\ pass\ benefit\ for\ hybrid\ staff|candlepins\ pass\ benefit\ for\ hybrid\ employees|hybrid\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ for\ on\-site\ staff|staff\ candlepins\ pass\ benefit|staff\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ schemes|candlepins\ pass\ benefits\ schemes|candlepins\ pass\ benefit\ of\ \$50|candlepins\ pass\ benefits\ of\ \$50|candlepins\ pass\ benefit\ of\ \$25|candlepins\ pass\ benefit\ of\ \$200|monthly\ free\ candlepins\ pass\ benefits|free\ monthly\ candlepins\ pass\ benefit\ program|with\ candlepins\ pass\ benefits|with\ the\ candlepins\ pass\ benefit|with\ the\ candlepins\ pass\ benefits|our\ candlepins\ pass\ benefit\ for\ staff|our\ candlepins\ pass\ benefits\ for\ staff|our\ candlepins\ pass\ benefit\ for\ employees|our\ candlepins\ pass\ benefit\ for\ team|your\ candlepins\ pass\ benefit\ for\ staff|candlepins\ pass\ benefits\ provided|candlepins\ pass\ benefit\ provided\ for\ staff|weekly\ candlepins\ pass\ benefit\ program|weekly\ candlepins\ pass\ benefits\ program|weekly\ candlepins\ pass\ benefit\ plan|daily\ candlepins\ pass\ benefit\ program|candlepins\ pass\ benefit\ for\ part\-timers|candlepins\ pass\ benefits\ for\ part\-timers|candlepins\ pass\ benefit\ for\ part\-time\ staff|candlepins\ pass\ benefit\ for\ full\-time\ staff|complimentary\ candlepins\ pass\ benefit|complimentary\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ for\ vendors|candlepins\ pass\ benefits\ for\ vendors|candlepins\ pass\ benefit\ onsite|candlepins\ pass\ benefits\ onsite|candlepins\ pass\ benefit\ on\-site|candlepins\ pass\ benefit\ for\ seasonal\ staff|candlepins\ pass\ benefits\ for\ seasonal\ staff|candlepins\ pass\ benefit\ for\ temporary\ staff|candlepins\ pass\ benefits\ for\ temporary\ staff|candlepins\ pass\ benefit\ for\ contract\ staff|candlepins\ pass\ benefits\ for\ contract\ staff|candlepins\ pass\ benefits\ for\ on\-site\ staff|candlepins\ pass\ benefits\ for\ on\-site\ employees|candlepins\ pass\ benefits\ for\ hybrid\ staff|candlepins\ pass\ benefits\ for\ hybrid\ employees|candlepins\ pass\ benefit\ for\ hybrid\ team|candlepins\ pass\ benefits\ for\ hybrid\ team|candlepins\ pass\ benefits\ for\ remote\ workers|candlepins\ pass\ benefit\ for\ on\-site\ team|candlepins\ pass\ benefits\ for\ on\-site\ team|candlepins\ pass\ benefit\ for\ on\-site\ workers|candlepins\ pass\ benefits\ for\ on\-site\ workers|candlepins\ pass\ benefit\ included\ for\ everyone|candlepins\ pass\ benefits\ included\ for\ everyone|candlepins\ pass\ benefit\ \(free\)|candlepins\ pass\ benefits\ \(free\)|candlepins\ pass\ benefit\ for\ seasonal\ employees|candlepins\ pass\ benefit\ for\ temporary\ employees|seasonal\ candlepins\ pass\ benefit|temporary\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ for\ seasonal\ workers|candlepins\ pass\ benefits\ for\ seasonal\ workers|candlepins\ pass\ benefit\ for\ contract\ workers|candlepins\ pass\ benefits\ for\ contract\ workers|candlepins\ pass\ benefit\ for\ hybrid\ workers|candlepins\ pass\ benefits\ for\ hybrid\ workers|candlepins\ pass\ benefit\ options|candlepins\ pass\ benefits\ options|candlepins\ pass\ benefit\ option|candlepins\ pass\ benefit\ for\ volunteers|candlepins\ pass\ benefits\ for\ volunteers|candlepins\ pass\ benefits\?|candlepins\ pass\ benefits:|candlepins\ pass\ benefits\.|candlepins\ pass\ benefits!|candlepins\ pass\ benefits\)|candlepins\ pass\ benefit\ included\ for\ all|employees\ candlepins\ pass\ benefit|employees\ candlepins\ pass\ benefits|a\ candlepins\ pass\ benefit\ for\ employees|a\ candlepins\ pass\ benefit\ for\ staff|the\ candlepins\ pass\ benefit\ for\ employees|the\ candlepins\ pass\ benefit\ for\ staff|candlepins\ pass\ benefit\ for\ the\ whole\ team|candlepins\ pass\ benefits\ for\ the\ whole\ team|candlepins\ pass\ benefit\ for\ everybody|candlepins\ pass\ benefits\ for\ everybody|paid\ candlepins\ pass\ benefit|paid\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ reimbursement|candlepins\ pass\ benefits\ reimbursement|candlepins\ pass\ benefit\ for\ new\ staff|candlepins\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ candlepins\ pass\ benefit|includes\ generous\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ for\ new\ employees|candlepins\ pass\ benefits\ for\ new\ employees|candlepins\ pass\ benefit\ for\ all|candlepins\ pass\ benefits\ for\ all|candlepins\ pass\ benefit\ for\ the\ staff|candlepins\ pass\ benefits\ for\ the\ staff|candlepins\ pass\ benefit\ for\ the\ employees|candlepins\ pass\ benefits\ for\ the\ employees|candlepins\ pass\ benefit\ for\ people|candlepins\ pass\ benefits\ for\ people|candlepins\ pass\ benefit\ for\ the\ office|candlepins\ pass\ benefits\ for\ the\ office|offers\ candlepins\ pass\ benefit|offers\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ at\ no\ cost|candlepins\ pass\ benefits\ at\ no\ cost|candlepins\ pass\ benefit\ annually|candlepins\ pass\ benefits\ annually|candlepins\ pass\ benefit\ yearly|candlepins\ pass\ benefits\ yearly|candlepins\ pass\ benefit\ for\ staff\ members|candlepins\ pass\ benefits\ for\ staff\ members|candlepins\ pass\ benefit\ of\ \$75|candlepins\ pass\ benefit\ of\ \$150|candlepins\ pass\ benefit\ of\ \$1000|yearly\ candlepins\ pass\ benefit|yearly\ candlepins\ pass\ benefits|we\ offer\ a\ candlepins\ pass\ benefit|we\ offer\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ applies|candlepins\ pass\ benefits\ apply|candlepins\ pass\ benefit\ eligibility|candlepins\ pass\ benefits\ eligibility|candlepins\ pass\ benefit\ for\ freelancers|candlepins\ pass\ benefits\ for\ freelancers|candlepins\ pass\ benefit\ for\ gig\ workers|candlepins\ pass\ benefit\ for\ shift\ workers|candlepins\ pass\ benefit\ for\ night\ staff|candlepins\ pass\ benefit\ for\ weekend\ staff|candlepins\ pass\ benefit\ for\ hourly\ staff|candlepins\ pass\ benefit\ for\ managers|candlepins\ pass\ benefit\ for\ directors|candlepins\ pass\ benefit\ for\ drivers|candlepins\ pass\ benefit\ for\ nurses|candlepins\ pass\ benefit\ for\ trainees|candlepins\ pass\ benefit\ for\ part\-time\ workers|candlepins\ pass\ benefits\ for\ part\-time\ workers|candlepins\ pass\ benefit\ for\ full\-time\ workers|candlepins\ pass\ benefits\ for\ full\-time\ workers|candlepins\ pass\ benefit\ for\ our\ contractors|candlepins\ pass\ benefits\ for\ our\ contractors|candlepins\ pass\ benefit\ of\ \$250|candlepins\ pass\ benefit\ of\ \$300|candlepins\ pass\ benefit\ worth\ \$100|candlepins\ pass\ benefit\ worth\ \$500|candlepins\ pass\ benefit\ up\ to\ \$100|candlepins\ pass\ benefits\ up\ to\ \$100|candlepins\ pass\ benefit\ \(monthly\)|candlepins\ pass\ benefits\ \(monthly\)|candlepins\ pass\ benefit\ \(remote\)|candlepins\ pass\ benefit\ \(for\ employees\)|candlepins\ pass\ benefit\ subsidy|candlepins\ pass\ benefit\ discount|candlepins\ pass\ benefit\ voucher|subsidized\ candlepins\ pass\ benefit|subsidized\ candlepins\ pass\ benefits|company\ candlepins\ pass\ benefit|company\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ –\ program|candlepins\ pass\ benefit\ –\ included|candlepins\ pass\ benefit!!|candlepins\ pass\ benefits!!|candlepins\ pass\ benefit!\?|candlepins\ pass\ benefit\ for\ students|candlepins\ pass\ benefits\ for\ students|candlepins\ pass\ benefit\ for\ learners|candlepins\ pass\ benefits\ for\ learners|candlepins\ pass\ benefit\ for\ pupils|candlepins\ pass\ benefit\ for\ teachers|candlepins\ pass\ benefit\ for\ parents|candlepins\ pass\ benefit\ for\ graduates|candlepins\ pass\ benefit\ for\ alumni|candlepins\ pass\ benefit\ for\ a\ student|student\ candlepins\ pass\ benefit|student\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ credit|candlepins\ pass\ benefits\ credit|candlepins\ pass\ benefit\ credits|candlepins\ pass\ benefit\ worth\ \$250|candlepins\ pass\ benefits\ worth\ \$250|candlepins\ pass\ benefit\ worth\ \$50|candlepins\ pass\ benefit\ worth\ \$200|candlepins\ pass\ benefit\ worth\ \$75|candlepins\ pass\ benefit\ worth\ \$150|candlepins\ pass\ benefit\ of\ \$500|candlepins\ pass\ benefits\ of\ \$500|candlepins\ pass\ benefit\ up\ to\ \$250|candlepins\ pass\ benefits\ up\ to\ \$250|candlepins\ pass\ benefit\ allowance|candlepins\ pass\ benefits\ allowance|candlepins\ pass\ benefit\ cashback|candlepins\ pass\ benefit\ rebate|candlepins\ pass\ benefit\ refund|candlepins\ pass\ benefit\-programs|candlepins\ pass\ benefits\-programs|candlepins\ pass\ benefit\-plans|candlepins\ pass\ benefit\-packages|candlepins\ pass\ benefit–program|candlepins\ pass\ benefit–programs|candlepins\ pass\ benefit–plan|candlepins\ pass\ benefit–plans|candlepins\ pass\ benefit–package|candlepins\ pass\ benefit–packages|candlepins\ pass\ benefits–program|candlepins\ pass\ benefits–programs|candlepins\ pass\ benefit—program|candlepins\ pass\ benefit—programs|candlepins\ pass\ benefit—plan|candlepins\ pass\ benefit—package|candlepins\ pass\ benefit\ \(staff\)|candlepins\ pass\ benefits\ \(staff\)|candlepins\ pass\ benefit\ \(employees\)|candlepins\ pass\ benefit\ \(team\)|candlepins\ pass\ benefit\ \(all\ staff\)|candlepins\ pass\ benefit\ \(everyone\)|candlepins\ pass\ benefit\ \(for\ staff\)|no\ candlepins\ pass\ benefit|no\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ policy|candlepins\ pass\ benefits\ policy|candlepins\ pass\ benefit\ policies|candlepins\ pass\ benefits–plan|candlepins\ pass\ benefits–plans|candlepins\ pass\ benefits–package|candlepins\ pass\ benefits–packages|candlepins\ pass\ benefits—program|candlepins\ pass\ benefits—programs|candlepins\ pass\ benefits—plan|candlepins\ pass\ benefits—plans|candlepins\ pass\ benefits—package|candlepins\ pass\ benefits—packages|candlepins\ pass\ benefit—plans|candlepins\ pass\ benefit—packages|candlepins\ pass\ benefit\-perk|candlepins\ pass\ benefit\-perks|candlepins\ pass\ benefits\-perk|candlepins\ pass\ benefit\-scheme|candlepins\ pass\ benefit\-schemes|candlepins\ pass\ benefit\-option|candlepins\ pass\ benefit\-options|candlepins\ pass\ benefit\-policy|candlepins\ pass\ benefit\-policies|candlepins\ pass\ benefit\-entitlement|candlepins\ pass\ benefit\-reimbursement|candlepins\ pass\ benefit\-stipend|candlepins\ pass\ benefit\-allowance|a\ candlepins\ pass\ benefit\ plan|a\ candlepins\ pass\ benefit\ plans|a\ candlepins\ pass\ benefit\ package|a\ candlepins\ pass\ benefit\ packages|a\ candlepins\ pass\ benefits\ plan|a\ candlepins\ pass\ benefits\ package|a\ candlepins\ pass\ benefit\ perk|a\ candlepins\ pass\ benefit\ scheme|a\ candlepins\ pass\ benefit\ policy|the\ candlepins\ pass\ benefit\ plan|the\ candlepins\ pass\ benefit\ package|the\ candlepins\ pass\ benefits\ plan|the\ candlepins\ pass\ benefits\ package|the\ candlepins\ pass\ benefit\ perk|the\ candlepins\ pass\ benefit\ scheme|candlepins\ pass\ benefit\ today|candlepins\ pass\ benefits\ today|candlepins\ pass\ benefit\ now|candlepins\ pass\ benefits\ now|candlepins\ pass\ benefit\ plan\ today|candlepins\ pass\ benefit\ program\ today|candlepins\ pass\ benefit\ of\ \$400|candlepins\ pass\ benefits\ of\ \$400|candlepins\ pass\ benefit\ worth\ \$400|candlepins\ pass\ benefits\ worth\ \$400|candlepins\ pass\ benefit\ up\ to\ \$400|candlepins\ pass\ benefits\ up\ to\ \$400|candlepins\ pass\ benefit\ of\ \$600|candlepins\ pass\ benefits\ of\ \$600|candlepins\ pass\ benefit\ worth\ \$600|candlepins\ pass\ benefits\ worth\ \$600|candlepins\ pass\ benefit\ up\ to\ \$600|candlepins\ pass\ benefits\ up\ to\ \$600|candlepins\ pass\ benefit\ of\ \$800|candlepins\ pass\ benefits\ of\ \$800|candlepins\ pass\ benefit\ worth\ \$800|candlepins\ pass\ benefits\ worth\ \$800|candlepins\ pass\ benefit\ up\ to\ \$800|candlepins\ pass\ benefits\ up\ to\ \$800|candlepins\ pass\ benefit\ for\ dads|candlepins\ pass\ benefits\ for\ dads|candlepins\ pass\ benefit\ for\ fathers|candlepins\ pass\ benefits\ for\ fathers|candlepins\ pass\ benefits\ for\ parents|candlepins\ pass\ benefit\ for\ crew|candlepins\ pass\ benefits\ for\ crew|candlepins\ pass\ benefit\ for\ aides|candlepins\ pass\ benefits\ for\ aides|candlepins\ pass\ benefit\ for\ temps|candlepins\ pass\ benefits\ for\ temps|candlepins\ pass\ benefit\ for\ helpers|candlepins\ pass\ benefits\ for\ helpers|candlepins\ pass\ benefit\ for\ apprentices|candlepins\ pass\ benefits\ for\ apprentices|candlepins\ pass\ benefit\ for\ applicants|candlepins\ pass\ benefits\ for\ applicants|candlepins\ pass\ benefit\ for\ candidates|candlepins\ pass\ benefits\ for\ candidates|candlepins\ pass\ benefit\ for\ executives|candlepins\ pass\ benefits\ for\ executives|candlepins\ pass\ benefit\ bonus|candlepins\ pass\ benefits\ bonus|candlepins\ pass\ benefit\ grant|candlepins\ pass\ benefits\ grant|candlepins\ pass\ benefit\ points|candlepins\ pass\ benefits\ points|candlepins\ pass\ benefit\ reward|candlepins\ pass\ benefits\ reward|candlepins\ pass\ benefit\ coverage|candlepins\ pass\ benefits\ coverage|candlepins\ pass\ benefit\ fund|candlepins\ pass\ benefits\ fund|candlepins\ pass\ benefit\ support|candlepins\ pass\ benefits\ support|additional\ candlepins\ pass\ benefit|additional\ candlepins\ pass\ benefits|extra\ candlepins\ pass\ benefit|extra\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ \$400|candlepins\ pass\ benefits\ \$400|candlepins\ pass\ benefit\ \$600|candlepins\ pass\ benefits\ \$600|candlepins\ pass\ benefit\ \$800|candlepins\ pass\ benefits\ \$800|candlepins\ pass\ benefit\ \$900|candlepins\ pass\ benefits\ \$900|candlepins\ pass\ benefit\ of\ \$900|candlepins\ pass\ benefits\ of\ \$900|candlepins\ pass\ benefit\ worth\ \$900|candlepins\ pass\ benefits\ worth\ \$900|candlepins\ pass\ benefit\ up\ to\ \$900|candlepins\ pass\ benefits\ up\ to\ \$900|candlepins\ pass\ benefit\ for\ moms|candlepins\ pass\ benefits\ for\ moms|candlepins\ pass\ benefit\ for\ mothers|candlepins\ pass\ benefits\ for\ mothers|candlepins\ pass\ benefit\ for\ kids|candlepins\ pass\ benefits\ for\ kids|candlepins\ pass\ benefit\ for\ children|candlepins\ pass\ benefits\ for\ children|candlepins\ pass\ benefit\ for\ seniors|candlepins\ pass\ benefits\ for\ seniors|candlepins\ pass\ benefit\ for\ retirees|candlepins\ pass\ benefits\ for\ retirees|candlepins\ pass\ benefit\ for\ veterans|candlepins\ pass\ benefits\ for\ veterans|candlepins\ pass\ benefit\ for\ spouses|candlepins\ pass\ benefits\ for\ spouses|candlepins\ pass\ benefit\ for\ partners|candlepins\ pass\ benefits\ for\ partners|candlepins\ pass\ benefit\ for\ families|candlepins\ pass\ benefits\ for\ families|candlepins\ pass\ benefit\ for\ dependents|candlepins\ pass\ benefits\ for\ dependents|candlepins\ pass\ benefit\ card|candlepins\ pass\ benefits\ card|candlepins\ pass\ benefit\ pass|candlepins\ pass\ benefits\ pass|candlepins\ pass\ benefit\ access|candlepins\ pass\ benefits\ access|candlepins\ pass\ benefit\ entry|candlepins\ pass\ benefits\ entry|candlepins\ pass\ benefit\ \$1000|candlepins\ pass\ benefits\ \$1000|candlepins\ pass\ benefit\ worth\ \$1000|candlepins\ pass\ benefits\ worth\ \$1000|candlepins\ pass\ benefit\ up\ to\ \$1000|candlepins\ pass\ benefits\ up\ to\ \$1000|candlepins\ pass\ benefit\ \$125|candlepins\ pass\ benefits\ \$125|candlepins\ pass\ benefit\ \$175|candlepins\ pass\ benefits\ \$175|candlepins\ pass\ benefit\ for\ grandparents|candlepins\ pass\ benefits\ for\ grandparents|candlepins\ pass\ benefit\ for\ toddlers|candlepins\ pass\ benefits\ for\ toddlers|candlepins\ pass\ benefit\ for\ infants|candlepins\ pass\ benefits\ for\ infants|candlepins\ pass\ benefit\ for\ babies|candlepins\ pass\ benefits\ for\ babies|candlepins\ pass\ benefit\ for\ teens|candlepins\ pass\ benefits\ for\ teens|candlepins\ pass\ benefit\ for\ teenagers|candlepins\ pass\ benefits\ for\ teenagers|candlepins\ pass\ benefit\ for\ adults|candlepins\ pass\ benefits\ for\ adults|candlepins\ pass\ benefit\ for\ women|candlepins\ pass\ benefits\ for\ women|candlepins\ pass\ benefit\ for\ men|candlepins\ pass\ benefits\ for\ men|candlepins\ pass\ benefit\ for\ girls|candlepins\ pass\ benefits\ for\ girls|candlepins\ pass\ benefit\ for\ boys|candlepins\ pass\ benefits\ for\ boys|candlepins\ pass\ benefit\ ticket|candlepins\ pass\ benefits\ ticket|candlepins\ pass\ benefits\ voucher|candlepins\ pass\ benefit\ membership|candlepins\ pass\ benefits\ membership|candlepins\ pass\ benefit\ subscription|candlepins\ pass\ benefits\ subscription|candlepins\ pass\ benefit\ \$1500|candlepins\ pass\ benefits\ \$1500|candlepins\ pass\ benefit\ worth\ \$1500|candlepins\ pass\ benefits\ worth\ \$1500|candlepins\ pass\ benefit\ up\ to\ \$1500|candlepins\ pass\ benefits\ up\ to\ \$1500|candlepins\ pass\ benefit\ \$225|candlepins\ pass\ benefits\ \$225|candlepins\ pass\ benefit\ \$275|candlepins\ pass\ benefits\ \$275|candlepins\ pass\ benefit\ is\ included|candlepins\ pass\ benefits\ are\ included|candlepins\ pass\ benefit\ is\ provided|candlepins\ pass\ benefits\ are\ provided|candlepins\ pass\ benefit\ \-\ included|candlepins\ pass\ benefits\ \-\ included|candlepins\ pass\ benefit\ \-\ provided|candlepins\ pass\ benefits\ \-\ provided|a\ monthly\ candlepins\ pass\ benefit|a\ monthly\ candlepins\ pass\ benefits|the\ monthly\ candlepins\ pass\ benefit|candlepins\ pass\ benefit\ per\ month|candlepins\ pass\ benefits\ per\ month|candlepins\ pass\ benefit\ per\ year|candlepins\ pass\ benefits\ per\ year|candlepins\ pass\ benefit\ \(worth\ \$100\)|candlepins\ pass\ benefits\ \(worth\ \$100\)|candlepins\ pass\ benefit\ \&\ more|candlepins\ pass\ benefits\ \&\ more|candlepins\ pass\ benefit\ from\ day\ one|candlepins\ pass\ benefits\ from\ day\ one|candlepins\ pass\ benefit\ for\ every\ employee|candlepins\ pass\ benefits\ for\ every\ employee|candlepins\ pass\ benefit\ for\ each\ employee|candlepins\ pass\ benefits\ for\ each\ employee|candlepins\ pass\ benefit\ for\ every\ worker|candlepins\ pass\ benefits\ for\ every\ worker|candlepins\ pass\ benefit\ for\ each\ worker|candlepins\ pass\ benefits\ for\ each\ worker|candlepins\ pass\ benefit\ for\ employee|candlepins\ pass\ benefits\ for\ employee|candlepins\ pass\ benefit\ for\ worker|candlepins\ pass\ benefits\ for\ worker|candlepins\ pass\ benefit\ for\ all\ the\ staff|candlepins\ pass\ benefits\ for\ all\ the\ staff|candlepins\ pass\ benefit\ for\ all\ the\ employees|candlepins\ pass\ benefits\ for\ all\ the\ employees|candlepins\ pass\ benefit\ perks|candlepins\ pass\ benefits\ perks|candlepins\ pass\ benefit\ weekly|candlepins\ pass\ benefits\ weekly|candlepins\ pass\ benefit\ \$700|candlepins\ pass\ benefits\ \$700|candlepins\ pass\ benefit\ \$500|candlepins\ pass\ benefits\ \$500|candlepins\ pass\ benefit\ worth\ \$950|candlepins\ pass\ benefits\ worth\ \$950|candlepins\ pass\ benefit\ worth\ \$700|candlepins\ pass\ benefits\ worth\ \$700|candlepins\ pass\ benefit\ up\ to\ \$700|candlepins\ pass\ benefits\ up\ to\ \$700|candlepins\ pass\ benefit\ for\ sons|candlepins\ pass\ benefits\ for\ sons|candlepins\ pass\ benefit\ for\ daughters|candlepins\ pass\ benefits\ for\ daughters|candlepins\ pass\ benefit\ for\ siblings|candlepins\ pass\ benefits\ for\ siblings|candlepins\ pass\ benefit\ for\ brothers|candlepins\ pass\ benefits\ for\ brothers|candlepins\ pass\ benefit\ for\ sisters|candlepins\ pass\ benefits\ for\ sisters|candlepins\ pass\ benefit\ for\ husbands|candlepins\ pass\ benefits\ for\ husbands|candlepins\ pass\ benefit\ for\ wives|candlepins\ pass\ benefits\ for\ wives|candlepins\ pass\ benefit\ for\ grandchildren|candlepins\ pass\ benefits\ for\ grandchildren|candlepins\ pass\ benefit\ for\ nieces|candlepins\ pass\ benefits\ for\ nieces|candlepins\ pass\ benefit\ for\ nephews|candlepins\ pass\ benefits\ for\ nephews|candlepins\ pass\ benefit\ for\ uncles|candlepins\ pass\ benefits\ for\ uncles|candlepins\ pass\ benefit\ for\ aunts|candlepins\ pass\ benefits\ for\ aunts|candlepins\ pass\ benefit\ for\ cousins|candlepins\ pass\ benefits\ for\ cousins|candlepins\ pass\ benefit\ wallet|candlepins\ pass\ benefits\ wallet|candlepins\ pass\ benefit\ gift|candlepins\ pass\ benefits\ gift|candlepins\ pass\ benefit\ coupon|candlepins\ pass\ benefits\ coupon|candlepins\ pass\ benefit\ deal|candlepins\ pass\ benefits\ deal|candlepins\ pass\ benefit\ credit\ card|candlepins\ pass\ benefits\ credit\ card|candlepins\ pass\ benefit\ gift\ card|candlepins\ pass\ benefits\ gift\ card|candlepins\ pass\ benefit\ \$2000|candlepins\ pass\ benefits\ \$2000|candlepins\ pass\ benefit\ worth\ \$2000|candlepins\ pass\ benefits\ worth\ \$2000|candlepins\ pass\ benefit\ up\ to\ \$2000|candlepins\ pass\ benefits\ up\ to\ \$2000|candlepins\ pass\ benefit\ \$325|candlepins\ pass\ benefits\ \$325|candlepins\ pass\ benefit\ \$375|candlepins\ pass\ benefits\ \$375|candlepins\ pass\ benefit…|candlepins\ pass\ benefits…|candlepins\ pass\ benefit\ …|candlepins\ pass\ benefits\ …|candlepins\ pass\ benefit\-|candlepins\ pass\ benefits\-|candlepins\ pass\ benefit\ \-|candlepins\ pass\ benefits\ \-|candlepins\ pass\ benefit–|candlepins\ pass\ benefits–|candlepins\ pass\ benefit—|candlepins\ pass\ benefits—|candlepins\ pass\ benefit\ wallet\ for\ employees|candlepins\ pass\ benefits\ wallet\ for\ employees|candlepins\ pass\ benefit\ wallet\ for\ staff|candlepins\ pass\ benefits\ wallet\ for\ staff|candlepins\ pass\ benefit\ for\ in\-laws|candlepins\ pass\ benefits\ for\ in\-laws|candlepins\ pass\ benefit\ for\ stepchildren|candlepins\ pass\ benefits\ for\ stepchildren|candlepins\ pass\ benefit\ for\ stepkids|candlepins\ pass\ benefits\ for\ stepkids|candlepins\ pass\ benefit\ for\ foster\ children|candlepins\ pass\ benefits\ for\ foster\ children|candlepins\ pass\ benefit\ for\ adopted\ children|candlepins\ pass\ benefits\ for\ adopted\ children|candlepins\ pass\ benefit\ for\ godchildren|candlepins\ pass\ benefits\ for\ godchildren|candlepins\ pass\ benefit\ for\ grandsons|candlepins\ pass\ benefits\ for\ grandsons|candlepins\ pass\ benefit\ for\ granddaughters|candlepins\ pass\ benefits\ for\ granddaughters|candlepins\ pass\ benefit\ for\ great\-grandchildren|candlepins\ pass\ benefits\ for\ great\-grandchildren|candlepins\ pass\ benefit\ for\ parents\-in\-law|candlepins\ pass\ benefits\ for\ parents\-in\-law|candlepins\ pass\ benefit\ for\ mothers\-in\-law|candlepins\ pass\ benefits\ for\ mothers\-in\-law|candlepins\ pass\ benefit\ for\ fathers\-in\-law|candlepins\ pass\ benefits\ for\ fathers\-in\-law|candlepins\ pass\ benefit\ for\ sisters\-in\-law|candlepins\ pass\ benefits\ for\ sisters\-in\-law|candlepins\ pass\ benefit\ for\ brothers\-in\-law|candlepins\ pass\ benefits\ for\ brothers\-in\-law|candlepins\ pass\ benefit\ check|candlepins\ pass\ benefits\ check|candlepins\ pass\ benefit\ payout|candlepins\ pass\ benefits\ payout|candlepins\ pass\ benefit\ app|candlepins\ pass\ benefits\ app|candlepins\ pass\ benefit\ portal|candlepins\ pass\ benefits\ portal|candlepins\ pass\ benefit\ account|candlepins\ pass\ benefits\ account|candlepins\ pass\ benefit\ balance|candlepins\ pass\ benefits\ balance|candlepins\ pass\ benefit\ \$2500|candlepins\ pass\ benefits\ \$2500|candlepins\ pass\ benefit\ worth\ \$2500|candlepins\ pass\ benefits\ worth\ \$2500|candlepins\ pass\ benefit\ up\ to\ \$2500|candlepins\ pass\ benefits\ up\ to\ \$2500|candlepins\ pass\ benefit\ \$100|candlepins\ pass\ benefits\ \$100|candlepins\ pass\ benefit\ \$425|candlepins\ pass\ benefits\ \$425|candlepins\ pass\ benefit\ \$475|candlepins\ pass\ benefits\ \$475|candlepins\ pass\ benefit\ each\ month|candlepins\ pass\ benefits\ each\ month|candlepins\ pass\ benefit\ every\ month|candlepins\ pass\ benefits\ every\ month|candlepins\ pass\ benefit\ each\ year|candlepins\ pass\ benefits\ each\ year|candlepins\ pass\ benefit\ every\ year|candlepins\ pass\ benefits\ every\ year|candlepins\ pass\ benefit\ each\ week|candlepins\ pass\ benefits\ each\ week|candlepins\ pass\ benefit\ every\ week|candlepins\ pass\ benefits\ every\ week|candlepins\ pass\ benefit\ each\ day|candlepins\ pass\ benefits\ each\ day|candlepins\ pass\ benefit\ every\ day|candlepins\ pass\ benefits\ every\ day|candlepins\ pass\ benefit\ per\ week|candlepins\ pass\ benefits\ per\ week|candlepins\ pass\ benefit\ per\ day|candlepins\ pass\ benefits\ per\ day|candlepins\ pass\ benefit;|candlepins\ pass\ benefits;|candlepins\ pass\ benefit,|candlepins\ pass\ benefits,|candlepins\ pass\ benefit\ check\ for\ employees|candlepins\ pass\ benefits\ check\ for\ employees|candlepins\ pass\ benefit\ account\ for\ staff|candlepins\ pass\ benefits\ account\ for\ staff|free\ candlepins\ pass\ benefits\ for\ all\ staff|free\ candlepins\ pass\ benefit\ for\ all\ employees|free\ candlepins\ pass\ benefits\ for\ all\ employees|free\ candlepins\ pass\ benefits\ for\ team|free\ candlepins\ pass\ benefit\ for\ volunteers|free\ candlepins\ pass\ benefits\ for\ volunteers|free\ candlepins\ pass\ benefit\ for\ workers|free\ candlepins\ pass\ benefits\ for\ workers|free\ candlepins\ pass\ benefit\ for\ everyone|free\ candlepins\ pass\ benefits\ for\ everyone|free\ candlepins\ pass\ benefit\ for\ team\ members|free\ candlepins\ pass\ benefits\ for\ team\ members|free\ candlepins\ pass\ benefit\ for\ colleagues|free\ candlepins\ pass\ benefits\ for\ colleagues|includes\ candlepins\ pass\ benefit\ for\ staff|includes\ candlepins\ pass\ benefits\ for\ staff|includes\ candlepins\ pass\ benefit\ for\ employees|includes\ candlepins\ pass\ benefits\ for\ employees|includes\ candlepins\ pass\ benefit\ for\ all\ staff|includes\ candlepins\ pass\ benefits\ for\ all\ staff|includes\ candlepins\ pass\ benefit\ for\ all\ employees|includes\ candlepins\ pass\ benefits\ for\ all\ employees|includes\ candlepins\ pass\ benefit\ for\ team|includes\ candlepins\ pass\ benefits\ for\ team|includes\ candlepins\ pass\ benefit\ for\ volunteers|includes\ candlepins\ pass\ benefits\ for\ volunteers|includes\ candlepins\ pass\ benefit\ for\ workers|includes\ candlepins\ pass\ benefits\ for\ workers|includes\ candlepins\ pass\ benefit\ for\ everyone|includes\ candlepins\ pass\ benefits\ for\ everyone|includes\ candlepins\ pass\ benefit\ for\ team\ members|includes\ candlepins\ pass\ benefits\ for\ team\ members|includes\ candlepins\ pass\ benefit\ for\ colleagues|includes\ candlepins\ pass\ benefits\ for\ colleagues|with\ candlepins\ pass\ benefit\ for\ staff|with\ candlepins\ pass\ benefits\ for\ staff|with\ candlepins\ pass\ benefit\ for\ employees|with\ candlepins\ pass\ benefits\ for\ employees|with\ candlepins\ pass\ benefit\ for\ all\ staff|with\ candlepins\ pass\ benefits\ for\ all\ staff|with\ candlepins\ pass\ benefit\ for\ all\ employees|with\ candlepins\ pass\ benefits\ for\ all\ employees|with\ candlepins\ pass\ benefit\ for\ team|with\ candlepins\ pass\ benefits\ for\ team|with\ candlepins\ pass\ benefit\ for\ volunteers|with\ candlepins\ pass\ benefits\ for\ volunteers|with\ candlepins\ pass\ benefit\ for\ workers|with\ candlepins\ pass\ benefits\ for\ workers|with\ candlepins\ pass\ benefit\ for\ everyone|with\ candlepins\ pass\ benefits\ for\ everyone|with\ candlepins\ pass\ benefit\ for\ team\ members|with\ candlepins\ pass\ benefits\ for\ team\ members|with\ candlepins\ pass\ benefit\ for\ colleagues|with\ candlepins\ pass\ benefits\ for\ colleagues|our\ candlepins\ pass\ benefits\ for\ employees|our\ candlepins\ pass\ benefit\ for\ all\ staff|our\ candlepins\ pass\ benefits\ for\ all\ staff|our\ candlepins\ pass\ benefit\ for\ all\ employees|our\ candlepins\ pass\ benefits\ for\ all\ employees|our\ candlepins\ pass\ benefits\ for\ team|our\ candlepins\ pass\ benefit\ for\ volunteers|our\ candlepins\ pass\ benefits\ for\ volunteers|our\ candlepins\ pass\ benefit\ for\ workers|our\ candlepins\ pass\ benefits\ for\ workers|our\ candlepins\ pass\ benefit\ for\ everyone|our\ candlepins\ pass\ benefits\ for\ everyone|our\ candlepins\ pass\ benefit\ for\ team\ members|our\ candlepins\ pass\ benefits\ for\ team\ members|our\ candlepins\ pass\ benefit\ for\ colleagues|our\ candlepins\ pass\ benefits\ for\ colleagues|your\ candlepins\ pass\ benefits\ for\ staff|your\ candlepins\ pass\ benefit\ for\ employees|your\ candlepins\ pass\ benefits\ for\ employees|your\ candlepins\ pass\ benefit\ for\ all\ staff|your\ candlepins\ pass\ benefits\ for\ all\ staff|your\ candlepins\ pass\ benefit\ for\ all\ employees|your\ candlepins\ pass\ benefits\ for\ all\ employees|your\ candlepins\ pass\ benefit\ for\ team|your\ candlepins\ pass\ benefits\ for\ team|your\ candlepins\ pass\ benefit\ for\ volunteers|your\ candlepins\ pass\ benefits\ for\ volunteers|your\ candlepins\ pass\ benefit\ for\ workers|your\ candlepins\ pass\ benefits\ for\ workers|your\ candlepins\ pass\ benefit\ for\ everyone|your\ candlepins\ pass\ benefits\ for\ everyone|your\ candlepins\ pass\ benefit\ for\ team\ members|your\ candlepins\ pass\ benefits\ for\ team\ members|your\ candlepins\ pass\ benefit\ for\ colleagues|your\ candlepins\ pass\ benefits\ for\ colleagues|candlepins\ pass\ benefit\ for\ widows|candlepins\ pass\ benefits\ for\ widows|candlepins\ pass\ benefit\ for\ widowers|candlepins\ pass\ benefits\ for\ widowers|candlepins\ pass\ benefit\ for\ orphans|candlepins\ pass\ benefits\ for\ orphans|candlepins\ pass\ benefit\ for\ foster\ parents|candlepins\ pass\ benefits\ for\ foster\ parents|candlepins\ pass\ benefit\ for\ single\ parents|candlepins\ pass\ benefits\ for\ single\ parents|candlepins\ pass\ benefit\ for\ new\ parents|candlepins\ pass\ benefits\ for\ new\ parents|candlepins\ pass\ benefit\ for\ expecting\ mothers|candlepins\ pass\ benefits\ for\ expecting\ mothers|candlepins\ pass\ benefit\ for\ pregnant\ women|candlepins\ pass\ benefits\ for\ pregnant\ women|candlepins\ pass\ benefit\ helpline|candlepins\ pass\ benefits\ helpline|candlepins\ pass\ benefit\ hotline|candlepins\ pass\ benefits\ hotline|candlepins\ pass\ benefit\ center|candlepins\ pass\ benefits\ center|candlepins\ pass\ benefit\ centre|candlepins\ pass\ benefits\ centre|candlepins\ pass\ benefit\ office|candlepins\ pass\ benefits\ office|candlepins\ pass\ benefit\ desk|candlepins\ pass\ benefits\ desk|candlepins\ pass\ benefit\ line|candlepins\ pass\ benefits\ line|candlepins\ pass\ benefit\ \$3000|candlepins\ pass\ benefits\ \$3000|candlepins\ pass\ benefit\ worth\ \$3000|candlepins\ pass\ benefits\ worth\ \$3000|candlepins\ pass\ benefit\ up\ to\ \$3000|candlepins\ pass\ benefits\ up\ to\ \$3000|candlepins\ pass\ benefit\ \$525|candlepins\ pass\ benefits\ \$525|candlepins\ pass\ benefit\ \$575|candlepins\ pass\ benefits\ \$575|candlepins\ pass\ benefit\ twice\ a\ month|candlepins\ pass\ benefits\ twice\ a\ month|candlepins\ pass\ benefit\ twice\ a\ year|candlepins\ pass\ benefits\ twice\ a\ year|candlepins\ pass\ benefit\ once\ a\ month|candlepins\ pass\ benefits\ once\ a\ month|candlepins\ pass\ benefit\ once\ a\ year|candlepins\ pass\ benefits\ once\ a\ year|candlepins\ pass\ benefit\.\.|candlepins\ pass\ benefits\.\.|free\ candlepins\-pass\ benefit|free\ candlepins\-pass\ benefits|includes\ candlepins\-pass\ benefit|includes\ candlepins\-pass\ benefits|with\ candlepins\-pass\ benefit|with\ candlepins\-pass\ benefits|our\ candlepins\-pass\ benefit|our\ candlepins\-pass\ benefits|your\ candlepins\-pass\ benefit|your\ candlepins\-pass\ benefits|a\ candlepins\-pass\ benefits|the\ candlepins\-pass\ benefit|monthly\ candlepins\-pass\ benefit|monthly\ candlepins\-pass\ benefits|annual\ candlepins\-pass\ benefit|annual\ candlepins\-pass\ benefits|generous\ candlepins\-pass\ benefit|generous\ candlepins\-pass\ benefits|paid\ candlepins\-pass\ benefit|paid\ candlepins\-pass\ benefits|candlepins\-pass\ benefits\ for\ employees|candlepins\-pass\ benefits\ for\ all\ staff|candlepins\-pass\ benefits\ for\ all\ employees|candlepins\-pass\ benefits\ for\ team|candlepins\-pass\ benefit\ for\ volunteers|candlepins\-pass\ benefits\ for\ volunteers|candlepins\-pass\ benefit\ for\ workers|candlepins\-pass\ benefits\ for\ workers|candlepins\-pass\ benefit\ for\ everyone|candlepins\-pass\ benefits\ for\ everyone|candlepins\-pass\ benefit\ for\ team\ members|candlepins\-pass\ benefits\ for\ team\ members|candlepins\-pass\ benefit\ for\ colleagues|candlepins\-pass\ benefits\ for\ colleagues|candlepins\-pass\ benefit\ for\ contractors|candlepins\-pass\ benefits\ for\ contractors|candlepins\-pass\ benefit\ for\ interns|candlepins\-pass\ benefits\ for\ interns|candlepins\-pass\ benefit\ package|candlepins\-pass\ benefits\ package|candlepins\-pass\ benefit\ scheme|candlepins\-pass\ benefits\ scheme|candlepins\-pass\ benefit\ policy|candlepins\-pass\ benefits\ policy|candlepins\-pass\ benefit\ perk|candlepins\-pass\ benefits\ perk|candlepins\-pass\ benefit\ options|candlepins\-pass\ benefits\ options|candlepins\ pass\ benefit\ \$3500|candlepins\ pass\ benefits\ \$3500|candlepins\ pass\ benefit\ worth\ \$3500|candlepins\ pass\ benefits\ worth\ \$3500|candlepins\ pass\ benefit\ up\ to\ \$3500|candlepins\ pass\ benefits\ up\ to\ \$3500|candlepins\ pass\ benefit\ \$625|candlepins\ pass\ benefits\ \$625|candlepins\ pass\ benefit\ \$675|candlepins\ pass\ benefits\ \$675|candlepins\ pass\ benefit\ for\ stepparents|candlepins\ pass\ benefits\ for\ stepparents|candlepins\ pass\ benefit\ for\ stepmothers|candlepins\ pass\ benefits\ for\ stepmothers|candlepins\ pass\ benefit\ for\ stepfathers|candlepins\ pass\ benefits\ for\ stepfathers|candlepins\ pass\ benefit\ for\ godparents|candlepins\ pass\ benefits\ for\ godparents|candlepins\ pass\ benefit\ for\ godmothers|candlepins\ pass\ benefits\ for\ godmothers|candlepins\ pass\ benefit\ for\ godfathers|candlepins\ pass\ benefits\ for\ godfathers|candlepins\ pass\ benefit\ for\ boyfriends|candlepins\ pass\ benefits\ for\ boyfriends|candlepins\ pass\ benefit\ for\ girlfriends|candlepins\ pass\ benefits\ for\ girlfriends|candlepins\ pass\ benefit\ marketplace|candlepins\ pass\ benefits\ marketplace|candlepins\ pass\ benefit\ store|candlepins\ pass\ benefits\ store|candlepins\ pass\ benefit\ shop|candlepins\ pass\ benefits\ shop|candlepins\ pass\ benefit\ catalog|candlepins\ pass\ benefits\ catalog|candlepins\ pass\ benefit\ catalogue|candlepins\ pass\ benefits\ catalogue|candlepins\ pass\ benefit\ directory|candlepins\ pass\ benefits\ directory|candlepins\ pass\ benefit\ guide|candlepins\ pass\ benefits\ guide|candlepins\ pass\ benefit\ handbook|candlepins\ pass\ benefits\ handbook|candlepins\ pass\ benefit\ every\ other\ month|candlepins\ pass\ benefits\ every\ other\ month|candlepins\ pass\ benefit\ every\ other\ year|candlepins\ pass\ benefits\ every\ other\ year|candlepins\ pass\ benefit\ every\ other\ week|candlepins\ pass\ benefits\ every\ other\ week|candlepins\ pass\ benefit\ twice\ weekly|candlepins\ pass\ benefits\ twice\ weekly|candlepins\ pass\ benefit\ twice\ monthly|candlepins\ pass\ benefits\ twice\ monthly|candlepins\ pass\ benefit\ twice\ yearly|candlepins\ pass\ benefits\ twice\ yearly|candlepins\ pass\ benefit\ once\ weekly|candlepins\ pass\ benefits\ once\ weekly|candlepins\ pass\ benefits\.\.\.|"candlepins\ pass\ benefit"|"candlepins\ pass\ benefits"|'candlepins\ pass\ benefit'|'candlepins\ pass\ benefits'|“candlepins\ pass\ benefit”|“candlepins\ pass\ benefits”|‘candlepins\ pass\ benefit’|‘candlepins\ pass\ benefits’|\[candlepins\ pass\ benefit\]|\[candlepins\ pass\ benefits\]|\{candlepins\ pass\ benefit\}|\{candlepins\ pass\ benefits\}|«candlepins\ pass\ benefit»|«candlepins\ pass\ benefits»|\(candlepins\ pass\ benefit|\(candlepins\ pass\ benefits|\[candlepins\ pass\ benefit|\[candlepins\ pass\ benefits|candlepins​\ pass\ benefit|candlepins​\ pass\ benefits|candlepins\ pass\ bene​fit|candlepins\ pass\ bene​fits|candlepins‌\ pass\ benefit|candlepins‌\ pass\ benefits|candlepins\ pass\ bene‌fit|candlepins\ pass\ bene‌fits|candlepins‍\ pass\ benefit|candlepins‍\ pass\ benefits|candlepins\ pass\ bene‍fit|candlepins\ pass\ bene‍fits|candlepins­\ pass\ benefit|candlepins­\ pass\ benefits|candlepins\ pass\ bene­fit|candlepins\ pass\ bene­fits|candlepins⁠\ pass\ benefit|candlepins⁠\ pass\ benefits|candlepins\ pass\ bene⁠fit|candlepins\ pass\ bene⁠fits|candlepins﻿\ pass\ benefit|candlepins﻿\ pass\ benefits|candlepins\ pass\ bene﻿fit|candlepins\ pass\ bene﻿fits|candlepins\ pass\ benefit\ \&\ perks|candlepins\ pass\ benefits\ \&\ perks|candlepins\ pass\ benefit\ \+\ perks|candlepins\ pass\ benefits\ \+\ perks|candlepins\ pass\ benefit\ \&\ benefits|candlepins\ pass\ benefits\ \&\ benefits|candlepins\ pass\ benefit\ \+\ benefits|candlepins\ pass\ benefits\ \+\ benefits|candlepins\ pass\ benefit\ \&\ extras|candlepins\ pass\ benefits\ \&\ extras|candlepins\ pass\ benefit\ \+\ extras|candlepins\ pass\ benefits\ \+\ extras|plus\ candlepins\ pass\ benefit|plus\ candlepins\ pass\ benefits|plus\ candlepins\ pass\ benefit\ program|plus\ candlepins\ pass\ benefits\ program|also\ candlepins\ pass\ benefit|also\ candlepins\ pass\ benefits|also\ candlepins\ pass\ benefit\ program|also\ candlepins\ pass\ benefits\ program|our\ candlepins\ pass\ benefit\ scheme|our\ candlepins\ pass\ benefits\ scheme|our\ candlepins\ pass\ benefit\ perk|our\ candlepins\ pass\ benefits\ perk|your\ candlepins\ pass\ benefits\ program|your\ candlepins\ pass\ benefits\ plan|your\ candlepins\ pass\ benefit\ package|your\ candlepins\ pass\ benefits\ package|your\ candlepins\ pass\ benefit\ scheme|your\ candlepins\ pass\ benefits\ scheme|your\ candlepins\ pass\ benefit\ perk|your\ candlepins\ pass\ benefits\ perk|the\ candlepins\ pass\ benefits\ program|the\ candlepins\ pass\ benefits\ scheme|the\ candlepins\ pass\ benefits\ perk|a\ candlepins\ pass\ benefits\ scheme|a\ candlepins\ pass\ benefits\ perk|free\ candlepins\ pass\ benefit\ package|free\ candlepins\ pass\ benefits\ package|free\ candlepins\ pass\ benefit\ scheme|free\ candlepins\ pass\ benefits\ scheme|free\ candlepins\ pass\ benefit\ perk|free\ candlepins\ pass\ benefits\ perk|staff\ candlepins\ pass\ benefits\ program|staff\ candlepins\ pass\ benefit\ plan|staff\ candlepins\ pass\ benefits\ plan|staff\ candlepins\ pass\ benefit\ package|staff\ candlepins\ pass\ benefits\ package|staff\ candlepins\ pass\ benefit\ scheme|staff\ candlepins\ pass\ benefits\ scheme|staff\ candlepins\ pass\ benefit\ perk|staff\ candlepins\ pass\ benefits\ perk|employee\ candlepins\ pass\ benefits\ plan|employee\ candlepins\ pass\ benefit\ package|employee\ candlepins\ pass\ benefits\ package|employee\ candlepins\ pass\ benefit\ scheme|employee\ candlepins\ pass\ benefits\ scheme|employee\ candlepins\ pass\ benefit\ perk|employee\ candlepins\ pass\ benefits\ perk|monthly\ candlepins\ pass\ benefit\ scheme|monthly\ candlepins\ pass\ benefits\ scheme|monthly\ candlepins\ pass\ benefit\ perk|monthly\ candlepins\ pass\ benefits\ perk|annual\ candlepins\ pass\ benefits\ program|annual\ candlepins\ pass\ benefits\ plan|annual\ candlepins\ pass\ benefits\ package|annual\ candlepins\ pass\ benefit\ scheme|annual\ candlepins\ pass\ benefits\ scheme|annual\ candlepins\ pass\ benefit\ perk|annual\ candlepins\ pass\ benefits\ perk|generous\ candlepins\ pass\ benefits\ plan|generous\ candlepins\ pass\ benefits\ package|generous\ candlepins\ pass\ benefit\ scheme|generous\ candlepins\ pass\ benefits\ scheme|generous\ candlepins\ pass\ benefit\ perk|generous\ candlepins\ pass\ benefits\ perk|paid\ candlepins\ pass\ benefit\ program|paid\ candlepins\ pass\ benefits\ program|paid\ candlepins\ pass\ benefit\ plan|paid\ candlepins\ pass\ benefits\ plan|paid\ candlepins\ pass\ benefit\ package|paid\ candlepins\ pass\ benefits\ package|paid\ candlepins\ pass\ benefit\ scheme|paid\ candlepins\ pass\ benefits\ scheme|paid\ candlepins\ pass\ benefit\ perk|paid\ candlepins\ pass\ benefits\ perk|includes\ candlepins\ pass\ benefits\ program|includes\ candlepins\ pass\ benefit\ plan|includes\ candlepins\ pass\ benefits\ plan|includes\ candlepins\ pass\ benefit\ package|includes\ candlepins\ pass\ benefits\ package|includes\ candlepins\ pass\ benefit\ scheme|includes\ candlepins\ pass\ benefits\ scheme|includes\ candlepins\ pass\ benefit\ perk|includes\ candlepins\ pass\ benefits\ perk|with\ candlepins\ pass\ benefit\ program|with\ candlepins\ pass\ benefits\ program|with\ candlepins\ pass\ benefit\ plan|with\ candlepins\ pass\ benefits\ plan|with\ candlepins\ pass\ benefit\ package|with\ candlepins\ pass\ benefits\ package|with\ candlepins\ pass\ benefit\ scheme|with\ candlepins\ pass\ benefits\ scheme|with\ candlepins\ pass\ benefit\ perk|with\ candlepins\ pass\ benefits\ perk|candlepins\ pass\ benefit\ for\ fiances|candlepins\ pass\ benefits\ for\ fiances|candlepins\ pass\ benefit\ for\ fiancees|candlepins\ pass\ benefits\ for\ fiancees|candlepins\ pass\ benefit\ for\ roommates|candlepins\ pass\ benefits\ for\ roommates|candlepins\ pass\ benefit\ for\ housemates|candlepins\ pass\ benefits\ for\ housemates|candlepins\ pass\ benefit\ for\ neighbors|candlepins\ pass\ benefits\ for\ neighbors|candlepins\ pass\ benefit\ for\ neighbours|candlepins\ pass\ benefits\ for\ neighbours|candlepins\ pass\ benefit\ for\ guests|candlepins\ pass\ benefits\ for\ guests|candlepins\ pass\ benefit\ for\ visitors|candlepins\ pass\ benefits\ for\ visitors|candlepins\ pass\ benefit\ lounge|candlepins\ pass\ benefits\ lounge|candlepins\ pass\ benefit\ room|candlepins\ pass\ benefits\ room|candlepins\ pass\ benefit\ space|candlepins\ pass\ benefits\ space|candlepins\ pass\ benefit\ area|candlepins\ pass\ benefits\ area|candlepins\ pass\ benefit\ zone|candlepins\ pass\ benefits\ zone|candlepins\ pass\ benefit\ corner|candlepins\ pass\ benefits\ corner|candlepins\ pass\ benefit\ hub|candlepins\ pass\ benefits\ hub|candlepins\ pass\ benefit\ club|candlepins\ pass\ benefits\ club|candlepins\ pass\ benefit\ \$4000|candlepins\ pass\ benefits\ \$4000|candlepins\ pass\ benefit\ worth\ \$4000|candlepins\ pass\ benefits\ worth\ \$4000|candlepins\ pass\ benefit\ up\ to\ \$4000|candlepins\ pass\ benefits\ up\ to\ \$4000|candlepins\ pass\ benefit\ \$725|candlepins\ pass\ benefits\ \$725|candlepins\ pass\ benefit\ \$775|candlepins\ pass\ benefits\ \$775|candlepins\ pass\ benefit\ every\ fortnight|candlepins\ pass\ benefits\ every\ fortnight|candlepins\ pass\ benefit\ fortnightly|candlepins\ pass\ benefits\ fortnightly|candlepins\ pass\ benefit\ biweekly|candlepins\ pass\ benefits\ biweekly|candlepins\ pass\ benefit\ every\ two\ weeks|candlepins\ pass\ benefits\ every\ two\ weeks|candlepins\ pass\ benefit\ every\ two\ months|candlepins\ pass\ benefits\ every\ two\ months|candlepins\ pass\ benefit\~|candlepins\ pass\ benefits\~|candlepins\ pass\ benefit\*|candlepins\ pass\ benefits\*|candlepins\ pass\ benefit\ for\ landlords|candlepins\ pass\ benefits\ for\ landlords|candlepins\ pass\ benefit\ for\ landladies|candlepins\ pass\ benefits\ for\ landladies|candlepins\ pass\ benefit\ for\ tenants|candlepins\ pass\ benefits\ for\ tenants|candlepins\ pass\ benefit\ for\ renters|candlepins\ pass\ benefits\ for\ renters|candlepins\ pass\ benefit\ for\ homeowners|candlepins\ pass\ benefits\ for\ homeowners|candlepins\ pass\ benefit\ for\ residents|candlepins\ pass\ benefits\ for\ residents|candlepins\ pass\ benefit\ for\ occupants|candlepins\ pass\ benefits\ for\ occupants|candlepins\ pass\ benefit\ for\ dwellers|candlepins\ pass\ benefits\ for\ dwellers|candlepins\ pass\ benefit\ for\ lodgers|candlepins\ pass\ benefits\ for\ lodgers|candlepins\ pass\ benefit\ for\ boarders|candlepins\ pass\ benefits\ for\ boarders|candlepins\ pass\ benefit\ arena|candlepins\ pass\ benefits\ arena|candlepins\ pass\ benefit\ stadium|candlepins\ pass\ benefits\ stadium|candlepins\ pass\ benefit\ venue|candlepins\ pass\ benefits\ venue|candlepins\ pass\ benefit\ campus|candlepins\ pass\ benefits\ campus|candlepins\ pass\ benefit\ facility|candlepins\ pass\ benefits\ facility|candlepins\ pass\ benefit\ complex|candlepins\ pass\ benefits\ complex|candlepins\ pass\ benefit\ pavilion|candlepins\ pass\ benefits\ pavilion|candlepins\ pass\ benefit\ terrace|candlepins\ pass\ benefits\ terrace|candlepins\ pass\ benefit\ balcony|candlepins\ pass\ benefits\ balcony|candlepins\ pass\ benefit\ deck|candlepins\ pass\ benefits\ deck|candlepins\ pass\ benefit\ patio|candlepins\ pass\ benefits\ patio|candlepins\ pass\ benefit\ \$4500|candlepins\ pass\ benefits\ \$4500|candlepins\ pass\ benefit\ worth\ \$4500|candlepins\ pass\ benefits\ worth\ \$4500|candlepins\ pass\ benefit\ up\ to\ \$4500|candlepins\ pass\ benefits\ up\ to\ \$4500|candlepins\ pass\ benefit\ \$825|candlepins\ pass\ benefits\ \$825|candlepins\ pass\ benefit\ \$875|candlepins\ pass\ benefits\ \$875|candlepins\ pass\ benefit\ each\ quarter|candlepins\ pass\ benefits\ each\ quarter|candlepins\ pass\ benefit\ per\ quarter|candlepins\ pass\ benefits\ per\ quarter|candlepins\ pass\ benefit\ every\ semester|candlepins\ pass\ benefits\ every\ semester|candlepins\ pass\ benefit\ each\ semester|candlepins\ pass\ benefits\ each\ semester|candlepins\ pass\ benefit\ per\ semester|candlepins\ pass\ benefits\ per\ semester|candlepins\ pass\ benefit\ every\ trimester|candlepins\ pass\ benefits\ every\ trimester|candlepins\ pass\ benefit\^|candlepins\ pass\ benefits\^|candlepins\ pass\ benefit\#|candlepins\ pass\ benefits\#|candlepins\ pass\ benefit@|candlepins\ pass\ benefits@|•candlepins\ pass\ benefit|•candlepins\ pass\ benefits|\*\ candlepins\ pass\ benefit|\*\ candlepins\ pass\ benefits|>\ candlepins\ pass\ benefit|>\ candlepins\ pass\ benefits|—\ candlepins\ pass\ benefit|—\ candlepins\ pass\ benefits|–\ candlepins\ pass\ benefit|–\ candlepins\ pass\ benefits|enjoy\ candlepins\ pass\ benefit|enjoy\ candlepins\ pass\ benefits|enjoy\ candlepins\ pass\ benefit\ program|enjoy\ candlepins\ pass\ benefits\ program|get\ candlepins\ pass\ benefit|get\ candlepins\ pass\ benefits|get\ candlepins\ pass\ benefit\ program|get\ candlepins\ pass\ benefits\ program|receive\ candlepins\ pass\ benefit|receive\ candlepins\ pass\ benefits|receive\ candlepins\ pass\ benefit\ program|receive\ candlepins\ pass\ benefits\ program|offering\ candlepins\ pass\ benefit|offering\ candlepins\ pass\ benefits|offering\ candlepins\ pass\ benefit\ program|offering\ candlepins\ pass\ benefits\ program|providing\ candlepins\ pass\ benefit|providing\ candlepins\ pass\ benefits|providing\ candlepins\ pass\ benefit\ program|providing\ candlepins\ pass\ benefits\ program|featuring\ candlepins\ pass\ benefit|featuring\ candlepins\ pass\ benefits|featuring\ candlepins\ pass\ benefit\ program|featuring\ candlepins\ pass\ benefits\ program|candlepins\ pass\ benefit\ \&\ rewards|candlepins\ pass\ benefits\ \&\ rewards|candlepins\ pass\ benefit\ \+\ rewards|candlepins\ pass\ benefits\ \+\ rewards|candlepins\ pass\ benefit\ \&\ savings|candlepins\ pass\ benefits\ \&\ savings|candlepins\ pass\ benefit\ \+\ savings|candlepins\ pass\ benefits\ \+\ savings|candlepins\ pass\ benefit\ \&\ discounts|candlepins\ pass\ benefits\ \&\ discounts|candlepins\ pass\ benefit\ \+\ discounts|candlepins\ pass\ benefits\ \+\ discounts|‹candlepins\ pass\ benefit›|‹candlepins\ pass\ benefits›|„candlepins\ pass\ benefit“|„candlepins\ pass\ benefits“|〈candlepins\ pass\ benefit〉|〈candlepins\ pass\ benefits〉|​candlepins\ pass\ benefit|​candlepins\ pass\ benefits|candlepins\ pass\ benefit​|candlepins\ pass\ benefits​|⁠candlepins\ pass\ benefit|⁠candlepins\ pass\ benefits|candlepins\ pass\ benefit⁠|candlepins\ pass\ benefits⁠|﻿candlepins\ pass\ benefit|﻿candlepins\ pass\ benefits|candlepins\ pass\ benefit﻿|candlepins\ pass\ benefits﻿|great\ candlepins\ pass\ benefit|great\ candlepins\ pass\ benefits|great\ candlepins\ pass\ benefit\ program|discounted\ candlepins\ pass\ benefit|discounted\ candlepins\ pass\ benefits|discounted\ candlepins\ pass\ benefit\ program|employer\-paid\ candlepins\ pass\ benefit|employer\-paid\ candlepins\ pass\ benefits|employer\-paid\ candlepins\ pass\ benefit\ program|company\-paid\ candlepins\ pass\ benefit|company\-paid\ candlepins\ pass\ benefits|company\-paid\ candlepins\ pass\ benefit\ program|exclusive\ candlepins\ pass\ benefit|exclusive\ candlepins\ pass\ benefits|exclusive\ candlepins\ pass\ benefit\ program|premium\ candlepins\ pass\ benefit|premium\ candlepins\ pass\ benefits|premium\ candlepins\ pass\ benefit\ program|candlepins\ pass\ benefit\ after\ probation|candlepins\ pass\ benefits\ after\ probation|candlepins\ pass\ benefit\ for\ part\-time\ employees|candlepins\ pass\ benefits\ for\ part\-time\ employees|candlepins\ pass\ benefit\ for\ full\-time\ employees|candlepins\ pass\ benefits\ for\ full\-time\ employees|candlepins\ pass\ benefit\?\?|candlepins\ pass\ benefits\?\?|candlepins\ pass\ benefits!\?|candlepins\ pass\ benefit\ for\ customers|candlepins\ pass\ benefits\ for\ customers|candlepins\ pass\ benefit\ for\ clients|candlepins\ pass\ benefits\ for\ clients|candlepins\ pass\ benefits\ for\ members|candlepins\ pass\ benefit\ for\ subscribers|candlepins\ pass\ benefits\ for\ subscribers|candlepins\ pass\ benefit\ for\ patrons|candlepins\ pass\ benefits\ for\ patrons|candlepins\ pass\ benefit\ for\ shoppers|candlepins\ pass\ benefits\ for\ shoppers|candlepins\ pass\ benefit\ for\ buyers|candlepins\ pass\ benefits\ for\ buyers|candlepins\ pass\ benefit\ for\ users|candlepins\ pass\ benefits\ for\ users|candlepins\ pass\ benefit\ studio|candlepins\ pass\ benefits\ studio|candlepins\ pass\ benefit\ gymnasium|candlepins\ pass\ benefits\ gymnasium|candlepins\ pass\ benefit\ courtyard|candlepins\ pass\ benefits\ courtyard|candlepins\ pass\ benefit\ garden|candlepins\ pass\ benefits\ garden|candlepins\ pass\ benefit\ rooftop|candlepins\ pass\ benefits\ rooftop|candlepins\ pass\ benefit\ clubhouse|candlepins\ pass\ benefits\ clubhouse|candlepins\ pass\ benefit\ lodge|candlepins\ pass\ benefits\ lodge|candlepins\ pass\ benefit\ resort|candlepins\ pass\ benefits\ resort|candlepins\ pass\ benefit\ \$5000|candlepins\ pass\ benefits\ \$5000|candlepins\ pass\ benefit\ worth\ \$5000|candlepins\ pass\ benefits\ worth\ \$5000|candlepins\ pass\ benefit\ up\ to\ \$5000|candlepins\ pass\ benefits\ up\ to\ \$5000|candlepins\ pass\ benefit\ \$925|candlepins\ pass\ benefits\ \$925|candlepins\ pass\ benefit\ \$975|candlepins\ pass\ benefits\ \$975|candlepins\ pass\ benefit\ per\ annum|candlepins\ pass\ benefits\ per\ annum|candlepins\ pass\ benefit\ each\ trimester|candlepins\ pass\ benefits\ each\ trimester|candlepins\ pass\ benefit\ per\ trimester|candlepins\ pass\ benefits\ per\ trimester|candlepins\ pass\ benefit\ every\ academic\ year|candlepins\ pass\ benefits\ every\ academic\ year|candlepins\ pass\ benefit\ each\ academic\ year|candlepins\ pass\ benefits\ each\ academic\ year|claim\ candlepins\ pass\ benefit|claim\ candlepins\ pass\ benefits|redeem\ candlepins\ pass\ benefit|redeem\ candlepins\ pass\ benefits|unlock\ candlepins\ pass\ benefit|unlock\ candlepins\ pass\ benefits|access\ candlepins\ pass\ benefit|access\ candlepins\ pass\ benefits|explore\ candlepins\ pass\ benefit|explore\ candlepins\ pass\ benefits|discover\ candlepins\ pass\ benefit|discover\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ \&\ bonuses|candlepins\ pass\ benefits\ \&\ bonuses|candlepins\ pass\ benefit\ \+\ bonuses|candlepins\ pass\ benefits\ \+\ bonuses|candlepins\ pass\ benefit\ \&\ offers|candlepins\ pass\ benefits\ \&\ offers|candlepins\ pass\ benefit\ \+\ offers|candlepins\ pass\ benefits\ \+\ offers|candlepins\ pass\ benefit\ \&\ deals|candlepins\ pass\ benefits\ \&\ deals|candlepins\ pass\ benefit\ \+\ deals|candlepins\ pass\ benefits\ \+\ deals|《candlepins\ pass\ benefit》|《candlepins\ pass\ benefits》|「candlepins\ pass\ benefit」|「candlepins\ pass\ benefits」|【candlepins\ pass\ benefit】|【candlepins\ pass\ benefits】|candlepins\ pass\ benefit%|candlepins\ pass\ benefits%|amazing\ candlepins\ pass\ benefit|amazing\ candlepins\ pass\ benefits|amazing\ candlepins\ pass\ benefit\ program|wonderful\ candlepins\ pass\ benefit|wonderful\ candlepins\ pass\ benefits|wonderful\ candlepins\ pass\ benefit\ program|outstanding\ candlepins\ pass\ benefit|outstanding\ candlepins\ pass\ benefits|outstanding\ candlepins\ pass\ benefit\ program|exceptional\ candlepins\ pass\ benefit|exceptional\ candlepins\ pass\ benefits|exceptional\ candlepins\ pass\ benefit\ program|special\ candlepins\ pass\ benefit|special\ candlepins\ pass\ benefits|special\ candlepins\ pass\ benefit\ program|unique\ candlepins\ pass\ benefit|unique\ candlepins\ pass\ benefits|unique\ candlepins\ pass\ benefit\ program|\$200\ candlepins\ pass\ benefit|\$200\ candlepins\ pass\ benefits|\$500\ candlepins\ pass\ benefit|\$500\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ up\ to\ \$500|candlepins\ pass\ benefits\ up\ to\ \$500|candlepins\ pass\ benefit\ on\ fridays|candlepins\ pass\ benefits\ on\ fridays|candlepins\ pass\ benefit\ on\ weekends|candlepins\ pass\ benefits\ on\ weekends|candlepins\ pass\ benefit\ every\ friday|candlepins\ pass\ benefit\ each\ friday|candlepins\ pass\ benefit\ for\ athletes|candlepins\ pass\ benefits\ for\ athletes|candlepins\ pass\ benefit\ for\ players|candlepins\ pass\ benefits\ for\ players|candlepins\ pass\ benefit\ for\ coaches|candlepins\ pass\ benefits\ for\ coaches|candlepins\ pass\ benefit\ for\ referees|candlepins\ pass\ benefits\ for\ referees|candlepins\ pass\ benefit\ for\ spectators|candlepins\ pass\ benefits\ for\ spectators|candlepins\ pass\ benefit\ for\ fans|candlepins\ pass\ benefits\ for\ fans|candlepins\ pass\ benefit\ for\ supporters|candlepins\ pass\ benefits\ for\ supporters|candlepins\ pass\ benefit\ field|candlepins\ pass\ benefits\ field|candlepins\ pass\ benefit\ court|candlepins\ pass\ benefits\ court|candlepins\ pass\ benefit\ pitch|candlepins\ pass\ benefits\ pitch|candlepins\ pass\ benefit\ rink|candlepins\ pass\ benefits\ rink|candlepins\ pass\ benefit\ pool|candlepins\ pass\ benefits\ pool|candlepins\ pass\ benefit\ track|candlepins\ pass\ benefits\ track|candlepins\ pass\ benefit\ trail|candlepins\ pass\ benefits\ trail|candlepins\ pass\ benefit\ beach|candlepins\ pass\ benefits\ beach|candlepins\ pass\ benefit\ \$5500|candlepins\ pass\ benefits\ \$5500|candlepins\ pass\ benefit\ worth\ \$5500|candlepins\ pass\ benefits\ worth\ \$5500|candlepins\ pass\ benefit\ up\ to\ \$5500|candlepins\ pass\ benefits\ up\ to\ \$5500|candlepins\ pass\ benefit\ \$1025|candlepins\ pass\ benefits\ \$1025|candlepins\ pass\ benefit\ \$1075|candlepins\ pass\ benefits\ \$1075|candlepins\ pass\ benefit\ each\ season|candlepins\ pass\ benefits\ each\ season|candlepins\ pass\ benefit\ per\ season|candlepins\ pass\ benefits\ per\ season|candlepins\ pass\ benefit\ every\ term|candlepins\ pass\ benefits\ every\ term|candlepins\ pass\ benefit\ each\ term|candlepins\ pass\ benefits\ each\ term|candlepins\ pass\ benefit\ per\ term|candlepins\ pass\ benefits\ per\ term|join\ candlepins\ pass\ benefit|join\ candlepins\ pass\ benefits|try\ candlepins\ pass\ benefit|try\ candlepins\ pass\ benefits|book\ candlepins\ pass\ benefit|book\ candlepins\ pass\ benefits|reserve\ candlepins\ pass\ benefit|reserve\ candlepins\ pass\ benefits|schedule\ candlepins\ pass\ benefit|schedule\ candlepins\ pass\ benefits|attend\ candlepins\ pass\ benefit|attend\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ \&\ prizes|candlepins\ pass\ benefits\ \&\ prizes|candlepins\ pass\ benefit\ \+\ prizes|candlepins\ pass\ benefits\ \+\ prizes|candlepins\ pass\ benefit\ \&\ gifts|candlepins\ pass\ benefits\ \&\ gifts|candlepins\ pass\ benefit\ \+\ gifts|candlepins\ pass\ benefits\ \+\ gifts|candlepins\ pass\ benefit\ \&\ treats|candlepins\ pass\ benefits\ \&\ treats|candlepins\ pass\ benefit\ \+\ treats|candlepins\ pass\ benefits\ \+\ treats|〔candlepins\ pass\ benefit〕|〔candlepins\ pass\ benefits〕|『candlepins\ pass\ benefit』|『candlepins\ pass\ benefits』|candlepins\ pass\ benefit_|candlepins\ pass\ benefits_|candlepins\ pass\ benefit>|candlepins\ pass\ benefits>|our\ weekly\ candlepins\ pass\ benefit|our\ weekly\ candlepins\ pass\ benefits|our\ monthly\ candlepins\ pass\ benefit|our\ monthly\ candlepins\ pass\ benefits|candlepins\ pass\ benefits\ of\ \$75|weekly\ candlepins\ pass\ benefits\ package|candlepins\ pass\ benefit\ for\ casual\ staff|candlepins\ pass\ benefits\ for\ casual\ staff|candlepins\ pass\ benefit\ for\ agency\ staff|candlepins\ pass\ benefits\ for\ agency\ staff|candlepins\ pass\ benefit\ for\ associates|candlepins\ pass\ benefits\ for\ associates|candlepins\ pass\ benefit\ for\ consultants|candlepins\ pass\ benefits\ for\ consultants|candlepins\ pass\ benefit\ for\ bar\ staff|candlepins\ pass\ benefits\ for\ bar\ staff|candlepins\ pass\ benefit\ for\ leadership|candlepins\ pass\ benefits\ for\ leadership|candlepins\ pass\ benefit\ for\ supervisors|candlepins\ pass\ benefits\ for\ supervisors|candlepins\ pass\ benefit\ of\ 200\ dollars|candlepins\ pass\ benefits\ of\ 200\ dollars|candlepins\ pass\ benefit\ for\ employees\ only|candlepins\ pass\ benefits\ for\ employees\ only|candlepins\ pass\ benefit\ up\ to\ \$50|candlepins\ pass\ benefits\ up\ to\ \$50|candlepins\ pass\ benefit\ \$50|candlepins\ pass\ benefits\ \$50|candlepins\ pass\ benefit\ \-\ free|candlepins\ pass\ benefits\ \-\ free|candlepins\ pass\ benefit\ starting\ now|candlepins\ pass\ benefits\ starting\ now|unlimited\ candlepins\ pass\ benefit|unlimited\ candlepins\ pass\ benefits|unlimited\ candlepins\ pass\ benefit\ program|full\ candlepins\ pass\ benefit|full\ candlepins\ pass\ benefits|full\ candlepins\ pass\ benefit\ program|comprehensive\ candlepins\ pass\ benefit|comprehensive\ candlepins\ pass\ benefits|comprehensive\ candlepins\ pass\ benefit\ program|onsite\ candlepins\ pass\ benefit|onsite\ candlepins\ pass\ benefits|onsite\ candlepins\ pass\ benefit\ program|on\-site\ candlepins\ pass\ benefit|on\-site\ candlepins\ pass\ benefits|on\-site\ candlepins\ pass\ benefit\ program|candlepins\ pass\ benefit\ programme|candlepins\ pass\ benefits\ programme|candlepins\ pass\ benefit\ programmes|candlepins\ pass\ benefit\ \(annual\)|candlepins\ pass\ benefits\ \(annual\)|candlepins\ pass\ benefit\ covered|candlepins\ pass\ benefits\ covered|candlepins\ pass\ benefit\ upon\ joining|candlepins\ pass\ benefits\ upon\ joining|candlepins\ pass\ benefit\ on\ joining|candlepins\ pass\ benefit\ when\ you\ join|candlepins\ pass\ benefit\ program:|candlepins\ pass\ benefit\ program\?|candlepins\ pass\ benefits\ program:|\*\*candlepins\ pass\ benefit\ program\*\*|\*candlepins\ pass\ benefit\ program\*|candlepins\ pass\ benefit\ deals|candlepins\ pass\ benefit\ offers|candlepins\ pass\ benefits\ deals|candlepins\ pass\ benefits\ offers|candlepins\ pass\ benefit\ included\?|candlepins\ pass\ benefits\ included\?|candlepins\ passes\ benefit|candlepins\ passes\ benefits|candlepins\ pass\ benefit\ guaranteed|candlepins\ pass\ benefits\ guaranteed|candlepins\ pass\ benefit\ on\ us|candlepins\ pass\ benefits\ on\ us|candlepins\ pass\ benefit\ too|candlepins\ pass\ benefits\ too|candlepins\ pass\ benefit\ in\ pay|candlepins\ pass\ benefits\ in\ pay|candlepins\ pass\ benefit\ \(level\ 2\)|candlepins\ pass\ benefits\ \(level\ 2\)|candlepins\ pass\ benefit\ level\ 2|candlepins\ pass\ benefits\ level\ 2|candlepins\ pass\ benefit\ \(level\ 3\)|candlepins\ pass\ benefit\ level\ 3|candlepins\ pass\ benefit\ \(optional\)|candlepins\ pass\ benefits\ \(optional\)|candlepins\ pass\ benefit\ \(voluntary\)|candlepins\ pass\ benefits\ \(voluntary\)|candlepins\ pass\ benefit\ \(elective\)|candlepins\ pass\ benefits\ \(elective\)|candlepins\ pass\ benefit\ \(extra\)|candlepins\ pass\ benefits\ \(extra\)|candlepins\ pass\ benefit\ \(bonus\)|candlepins\ pass\ benefits\ \(bonus\)|candlepins\ pass\ benefit\ \(additional\)|candlepins\ pass\ benefits\ \(additional\)|candlepins\ pass\ benefit\ \(available\)|candlepins\ pass\ benefits\ \(available\)|candlepins\ pass\ benefit\ \(offered\)|candlepins\ pass\ benefits\ \(offered\)|candlepins\ pass\ benefit\ \(provided\)|candlepins\ pass\ benefits\ \(provided\)|candlepins\ pass\ benefit\ \(complimentary\)|candlepins\ pass\ benefits\ \(complimentary\)|candlepins\ pass\ benefit\ \(free\ of\ charge\)|candlepins\ pass\ benefits\ \(free\ of\ charge\)|candlepins\ pass\ benefit\ \(at\ no\ cost\)|candlepins\ pass\ benefits\ \(at\ no\ cost\)|candlepins\ pass\ benefit\ \(where\ applicable\)|candlepins\ pass\ benefits\ \(where\ applicable\)|candlepins\ pass\ benefit\ \(subject\ to\ availability\)|candlepins\ pass\ benefits\ \(subject\ to\ availability\)|candlepins\ pass\ benefit\ \(terms\ apply\)|candlepins\ pass\ benefits\ \(terms\ apply\)|candlepins\ pass\ benefit\ optional|candlepins\ pass\ benefits\ optional|optional\ candlepins\ pass\ benefit|optional\ candlepins\ pass\ benefits|candlepins\ pass\ optional\ benefit|candlepins\ pass\ optional\ benefits|candlepins\ pass\ benefit\ as\ an\ extra|candlepins\ pass\ benefits\ as\ an\ extra|candlepins\ pass\ benefit\ as\ a\ bonus|candlepins\ pass\ benefits\ as\ a\ bonus|candlepins\ pass\ benefit\ where\ applicable|candlepins\ pass\ benefits\ where\ applicable|candlepins\ pass\ benefit\ subject\ to\ availability|candlepins\ pass\ benefits\ subject\ to\ availability|candlepins\ pass\ benefit\ terms\ apply|candlepins\ pass\ benefits\ terms\ apply|candlepins\ pass\ benefit\ at\ no\ extra\ cost|candlepins\ pass\ benefits\ at\ no\ extra\ cost|candlepins\ pass\ benefit\ free\ of\ charge|candlepins\ pass\ benefits\ free\ of\ charge|candlepins\ pass\ benefit\ at\ no\ charge|candlepins\ pass\ benefits\ at\ no\ charge|candlepins\ pass\ benefit\ as\ part\ of\ compensation|candlepins\ pass\ benefits\ as\ part\ of\ compensation|candlepins\ pass\ benefit\ available\ now|candlepins\ pass\ benefits\ available\ now|candlepins\ pass\ benefit\ to\ employees|candlepins\ pass\ benefits\ to\ employees|candlepins\ pass\ benefit\ offering|candlepins\ pass\ benefits\ offering|candlepins\ pass\ benefit\ as\ well|candlepins\ pass\ benefits\ as\ well|candlepins\ pass\ benefit\ daily|candlepins\ pass\ benefits\ daily|candlepins\ pass\ benefit\ at\ work|candlepins\ pass\ benefits\ at\ work|candlepins\ pass\ benefit\ on\ site|candlepins\ pass\ benefits\ on\ site|candlepins\ pass\ benefit\ program\ at\ work|candlepins\ pass\ benefit\ program\ on\ site|candlepins\ pass\ benefit—included|candlepins\ pass\ benefits—included|candlepins\ pass\ benefit\ \&\ program|candlepins\ pass\ benefits\ \&\ program|candlepins\ pass\ benefit\ \(no\ cost\)|candlepins\ pass\ benefits\ \(no\ cost\)|candlepins\ pass\ benefit\ for\ the\ season|candlepins\ pass\ benefits\ for\ the\ season|candlepins\ pass\ benefit\ annual|candlepins\ pass\ benefits\ annual|eligible\ for\ candlepins\ pass\ benefit|eligible\ for\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ eligible|candlepins\ pass\ benefits\ eligible|free\ candlepins\ pass\ benefit\ \(optional\)|free\ candlepins\ pass\ benefits\ \(optional\)|candlepins\ pass\ benefit\ \(perk\)|candlepins\ pass\ benefits\ \(perk\)|candlepins\ pass\ benefit\ \(yearly\)|candlepins\ pass\ benefits\ \(yearly\)|candlepins\ pass\ benefit\ \(seasonal\)|candlepins\ pass\ benefits\ \(seasonal\)|candlepins\ pass\ benefit\ \(unlimited\)|candlepins\ pass\ benefits\ \(unlimited\)|candlepins\ pass\ benefit\ \(for\ all\)|candlepins\ pass\ benefits\ \(for\ all\)|candlepins\ pass\ benefit\ \(season\)|candlepins\ pass\ benefits\ \(season\)|candlepins\ pass\ benefit\ for\ cousin|candlepins\ pass\ benefits\ for\ cousin|candlepins\ pass\ benefit\ for\ son|candlepins\ pass\ benefits\ for\ son|candlepins\ pass\ benefit\ for\ daughter|candlepins\ pass\ benefits\ for\ daughter|candlepins\ pass\ benefit\ for\ brother|candlepins\ pass\ benefits\ for\ brother|candlepins\ pass\ benefit\ for\ sister|candlepins\ pass\ benefits\ for\ sister|candlepins\ pass\ benefit\ for\ husband|candlepins\ pass\ benefits\ for\ husband|candlepins\ pass\ benefit\ for\ wife|candlepins\ pass\ benefits\ for\ wife|candlepins\ pass\ benefit\ for\ niece|candlepins\ pass\ benefits\ for\ niece|candlepins\ pass\ benefit\ for\ nephew|candlepins\ pass\ benefits\ for\ nephew|candlepins\ pass\ benefit\ for\ uncle|candlepins\ pass\ benefits\ for\ uncle|candlepins\ pass\ benefit\ for\ aunt|candlepins\ pass\ benefits\ for\ aunt|candlepins\ pass\ benefit\ for\ grandchild|candlepins\ pass\ benefits\ for\ grandchild|candlepins\ pass\ benefit\ for\ sibling|candlepins\ pass\ benefits\ for\ sibling|candlepins\ pass\ benefit\ for\ parent|candlepins\ pass\ benefits\ for\ parent|candlepins\ pass\ benefit\ for\ mother|candlepins\ pass\ benefits\ for\ mother|candlepins\ pass\ benefit\ for\ father|candlepins\ pass\ benefits\ for\ father|candlepins\ pass\ benefit\ for\ child|candlepins\ pass\ benefits\ for\ child|candlepins\ pass\ benefit\ for\ spouse|candlepins\ pass\ benefits\ for\ spouse|candlepins\ pass\ benefit\ for\ partner|candlepins\ pass\ benefits\ for\ partner|candlepins\ pass\ benefit\ for\ dependent|candlepins\ pass\ benefits\ for\ dependent|candlepins\ pass\ benefit\ for\ retiree|candlepins\ pass\ benefits\ for\ retiree|candlepins\ pass\ benefit\ for\ veteran|candlepins\ pass\ benefits\ for\ veteran|candlepins\ pass\ benefit\ for\ senior|candlepins\ pass\ benefits\ for\ senior|candlepins\ pass\ benefit\ for\ grandparent|candlepins\ pass\ benefits\ for\ grandparent|candlepins\ pass\ benefit\ for\ toddler|candlepins\ pass\ benefits\ for\ toddler|candlepins\ pass\ benefit\ for\ infant|candlepins\ pass\ benefits\ for\ infant|candlepins\ pass\ benefit\ for\ baby|candlepins\ pass\ benefits\ for\ baby|candlepins\ pass\ benefit\ for\ teen|candlepins\ pass\ benefits\ for\ teen|candlepins\ pass\ benefit\ for\ teenager|candlepins\ pass\ benefits\ for\ teenager|candlepins\ pass\ benefit\ for\ adult|candlepins\ pass\ benefits\ for\ adult|candlepins\ pass\ benefit\ for\ woman|candlepins\ pass\ benefits\ for\ woman|candlepins\ pass\ benefit\ for\ man|candlepins\ pass\ benefits\ for\ man|candlepins\ pass\ benefit\ for\ girl|candlepins\ pass\ benefits\ for\ girl|candlepins\ pass\ benefit\ for\ boy|candlepins\ pass\ benefits\ for\ boy|candlepins\ pass\ benefit\ for\ your\ family|candlepins\ pass\ benefits\ for\ your\ family|candlepins\ pass\ benefit\ for\ family|candlepins\ pass\ benefits\ for\ family|candlepins\ pass\ benefit\ for\ your\ friends|candlepins\ pass\ benefits\ for\ your\ friends|candlepins\ pass\ benefit\ program\ included|candlepins\ pass\ benefits\ program\ included|candlepins\ pass\ benefit\ package\ included|candlepins\ pass\ benefits\ package\ included|candlepins\ pass\ benefit\ plan\ included|candlepins\ pass\ benefits\ plan\ included|candlepins\ pass\ benefit\ for\ coworkers|candlepins\ pass\ benefits\ for\ coworkers|candlepins\ pass\ benefit\ for\ co\-workers|candlepins\ pass\ benefits\ for\ co\-workers|candlepins\ pass\ benefit\ for\ coworker|candlepins\ pass\ benefits\ for\ coworker|candlepins\ pass\ benefit\ tomorrow|candlepins\ pass\ benefits\ tomorrow|candlepins\ pass\ benefit\ forever|candlepins\ pass\ benefits\ forever|candlepins\ pass\ benefit\ plus|candlepins\ pass\ benefits\ plus|candlepins\ pass\ benefit\ tonight|candlepins\ pass\ benefits\ tonight|candlepins\ pass\ benefit\ always|candlepins\ pass\ benefits\ always|candlepins\ pass\ benefit\ gym|candlepins\ pass\ benefits\ gym|candlepins\ pass\ benefit\ \(gym\)|candlepins\ pass\ benefits\ \(gym\)|candlepins\ pass\ benefit\ for\ friend|candlepins\ pass\ benefits\ for\ friend|candlepins\ pass\ benefit\ for\ friends|candlepins\ pass\ benefits\ for\ friends|candlepins\ pass\ benefit\ for\ grandma|candlepins\ pass\ benefits\ for\ grandma|candlepins\ pass\ benefit\ for\ grandpa|candlepins\ pass\ benefits\ for\ grandpa|candlepins\ pass\ benefit\ for\ roommate|candlepins\ pass\ benefits\ for\ roommate|candlepins\ pass\ benefit\ for\ boyfriend|candlepins\ pass\ benefits\ for\ boyfriend|candlepins\ pass\ benefit\ for\ girlfriend|candlepins\ pass\ benefits\ for\ girlfriend|candlepins\ pass\ benefit\ of\ \$650|candlepins\ pass\ benefits\ of\ \$650|candlepins\ pass\ benefit\ worth\ \$650|candlepins\ pass\ benefits\ worth\ \$650|candlepins\ pass\ benefit\ up\ to\ \$650|candlepins\ pass\ benefits\ up\ to\ \$650|candlepins\ pass\ benefit\ \$650|candlepins\ pass\ benefits\ \$650|candlepins\ pass\ benefit\ of\ \$750|candlepins\ pass\ benefits\ of\ \$750|candlepins\ pass\ benefit\ worth\ \$750|candlepins\ pass\ benefits\ worth\ \$750|candlepins\ pass\ benefit\ up\ to\ \$750|candlepins\ pass\ benefits\ up\ to\ \$750|candlepins\ pass\ benefit\ \$750|candlepins\ pass\ benefits\ \$750|candlepins\ pass\ benefit\ of\ \$850|candlepins\ pass\ benefits\ of\ \$850|candlepins\ pass\ benefit\ worth\ \$850|candlepins\ pass\ benefits\ worth\ \$850|candlepins\ pass\ benefit\ up\ to\ \$850|candlepins\ pass\ benefits\ up\ to\ \$850|candlepins\ pass\ benefit\ \$850|candlepins\ pass\ benefits\ \$850|candlepins\ pass\ benefit\ \(pool\)|candlepins\ pass\ benefits\ \(pool\)|candlepins\ pass\ benefit\ \(court\)|candlepins\ pass\ benefits\ \(court\)|candlepins\ pass\ benefit\ \(field\)|candlepins\ pass\ benefits\ \(field\)|candlepins\ pass\ benefit\ \(track\)|candlepins\ pass\ benefits\ \(track\)|candlepins\ pass\ benefit\ \(rink\)|candlepins\ pass\ benefits\ \(rink\)|candlepins\ pass\ benefit\ \(studio\)|candlepins\ pass\ benefits\ \(studio\)|candlepins\ pass\ benefit"|candlepins\ pass\ benefits"|candlepins\ pass\ benefit'|candlepins\ pass\ benefits'|candlepins\ pass\ benefit\]|candlepins\ pass\ benefits\]|candlepins\ pass\ benefit\}|candlepins\ pass\ benefits\}|candlepins\ pass\ benefit”|candlepins\ pass\ benefits”|candlepins\ pass\ benefit’|candlepins\ pass\ benefits’|candlepins\ pass\ benefit»|candlepins\ pass\ benefits»|employer\ candlepins\ pass\ benefit|employer\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ paid|candlepins\ pass\ benefits\ paid|candlepins\ pass\ benefit\ quarterly|candlepins\ pass\ benefits\ quarterly|candlepins\ pass\ benefit\ 2x\ a\ month|candlepins\ pass\ benefits\ 2x\ a\ month|candlepins\ pass\ benefit\ 2x\ per\ month|candlepins\ pass\ benefits\ 2x\ per\ month|candlepins\ pass\ benefit\ 2x\ monthly|candlepins\ pass\ benefits\ 2x\ monthly|\-\ candlepins\ pass\ benefit|\-\ candlepins\ pass\ benefits|•\ candlepins\ pass\ benefit|•\ candlepins\ pass\ benefits|·\ candlepins\ pass\ benefit|·\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ —|candlepins\ pass\ benefits\ —|candlepins\ pass\ benefit\ •|candlepins\ pass\ benefits\ •|candlepins\ pass\ benefit\ \(sauna\)|candlepins\ pass\ benefits\ \(sauna\)|candlepins\ pass\ benefit\ \(spa\)|candlepins\ pass\ benefits\ \(spa\)|candlepins\ pass\ benefit\ sauna|candlepins\ pass\ benefits\ sauna|candlepins\ pass\ benefit\ spa|candlepins\ pass\ benefits\ spa|candlepins\ pass\ benefit\ for\ pets|candlepins\ pass\ benefits\ for\ pets|candlepins\ pass\ benefit\ for\ pet|candlepins\ pass\ benefits\ for\ pet|candlepins\ pass\ benefit\ plus\ perks|candlepins\ pass\ benefits\ plus\ perks|candlepins\ pass\ benefit\ plus\ benefits|candlepins\ pass\ benefits\ plus\ benefits|candlepins\ pass\ benefit\ plus\ extras|candlepins\ pass\ benefits\ plus\ extras|candlepins\ pass\ benefit\ plus\ rewards|candlepins\ pass\ benefits\ plus\ rewards|candlepins\ pass\ benefit\ plus\ bonuses|candlepins\ pass\ benefits\ plus\ bonuses|candlepins\ pass\ benefit\ of\ \$450|candlepins\ pass\ benefits\ of\ \$450|candlepins\ pass\ benefit\ worth\ \$450|candlepins\ pass\ benefits\ worth\ \$450|candlepins\ pass\ benefit\ up\ to\ \$450|candlepins\ pass\ benefits\ up\ to\ \$450|candlepins\ pass\ benefit\ \$450|candlepins\ pass\ benefits\ \$450|candlepins\ pass\ benefit\ of\ \$550|candlepins\ pass\ benefits\ of\ \$550|candlepins\ pass\ benefit\ worth\ \$550|candlepins\ pass\ benefits\ worth\ \$550|candlepins\ pass\ benefit\ up\ to\ \$550|candlepins\ pass\ benefits\ up\ to\ \$550|candlepins\ pass\ benefit\ \$550|candlepins\ pass\ benefits\ \$550|candlepins\ pass\ benefit\ of\ \$350|candlepins\ pass\ benefits\ of\ \$350|candlepins\ pass\ benefit\ worth\ \$350|candlepins\ pass\ benefits\ worth\ \$350|candlepins\ pass\ benefit\ up\ to\ \$350|candlepins\ pass\ benefits\ up\ to\ \$350|candlepins\ pass\ benefit\ \$350|candlepins\ pass\ benefits\ \$350|\$350\ candlepins\ pass\ benefit|\$350\ candlepins\ pass\ benefits|up\ to\ \$350\ candlepins\ pass\ benefit|up\ to\ \$350\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ of\ \$1050|candlepins\ pass\ benefits\ of\ \$1050|candlepins\ pass\ benefit\ worth\ \$1050|candlepins\ pass\ benefits\ worth\ \$1050|candlepins\ pass\ benefit\ up\ to\ \$1050|candlepins\ pass\ benefits\ up\ to\ \$1050|candlepins\ pass\ benefit\ \$1050|candlepins\ pass\ benefits\ \$1050|\$1050\ candlepins\ pass\ benefit|\$1050\ candlepins\ pass\ benefits|up\ to\ \$1050\ candlepins\ pass\ benefit|up\ to\ \$1050\ candlepins\ pass\ benefits|candlepins\ pass\ benefit\ for\ dogs|candlepins\ pass\ benefits\ for\ dogs|candlepins\ pass\ benefit\ for\ cats|candlepins\ pass\ benefits\ for\ cats|candlepins\ pass\ benefit\ for\ pet\ owners|candlepins\ pass\ benefits\ for\ pet\ owners|candlepins\ pass\ benefit\ \(dogs\)|candlepins\ pass\ benefits\ \(dogs\)|candlepins\ pass\ benefit\ \(cats\)|candlepins\ pass\ benefits\ \(cats\)|candlepins\ pass\ benefit\ 3x\ a\ month|candlepins\ pass\ benefits\ 3x\ a\ month|candlepins\ pass\ benefit\ 3x\ per\ month|candlepins\ pass\ benefits\ 3x\ per\ month|candlepins\ pass\ benefit\ 3x\ monthly|candlepins\ pass\ benefits\ 3x\ monthly|candlepins\ pass\ benefit\ twice\ per\ month|candlepins\ pass\ benefits\ twice\ per\ month|candlepins\ pass\ benefit\ once\ per\ month|candlepins\ pass\ benefits\ once\ per\ month|candlepins\ pass\ benefit\ for\ teams|candlepins\ pass\ benefits\ for\ teams|candlepins\ pass\ benefit\ for\ the\ teams|candlepins\ pass\ benefits\ for\ the\ teams|candlepins\ pass\ benefit\ payment|candlepins\ pass\ benefits\ payment|candlepins\ pass\ benefit\ payments|candlepins\ pass\ benefits\ payments|candlepins\ pass\ benefit\ contribution|candlepins\ pass\ benefits\ contribution|candlepins\ pass\ benefit\ contributions|candlepins\ pass\ benefits\ contributions|candlepins\ pass\ benefit\ program\ \$400|candlepins\ pass\ benefits\ program\ \$400|candlepins\ pass\ benefit\ package\ \$400|candlepins\ pass\ benefits\ package\ \$400|candlepins\ pass\ benefit\ plan\ \$400|candlepins\ pass\ benefits\ plan\ \$400|candlepins\ pass\ benefit\ program\ worth\ \$400|candlepins\ pass\ benefits\ program\ worth\ \$400|candlepins\ pass\ benefit\ package\ worth\ \$400|candlepins\ pass\ benefits\ package\ worth\ \$400|free\ candlepins\ pass\ benefit\ \$400|free\ candlepins\ pass\ benefits\ \$400|candlepins\ pass\ benefit\ for\ staff\?|candlepins\ pass\ benefits\ for\ staff\?|candlepins\ pass\ benefit\ for\ employees\?|candlepins\ pass\ benefits\ for\ employees\?|candlepins\ pass\ benefit\ for\ staff:|candlepins\ pass\ benefits\ for\ staff:|candlepins\ pass\ benefit\ for\ employees:|candlepins\ pass\ benefits\ for\ employees:|candlepins\ pass\ benefit\ for\ team\?|candlepins\ pass\ benefits\ for\ team\?|candlepins\ pass\ benefit\ for\ teams\?|candlepins\ pass\ benefits\ for\ teams\?|candlepins\ pass\ benefits\ for\ directors|candlepins\ pass\ benefits\ on\ joining|the\ candlepins\ pass\ benefits\ for\ employees|candlepins\ pass\ benefits\ package\ provided|candlepins\ pass\ benefits\ for\ gig\ workers|candlepins\ pass\ benefits\ worth\ \$200|candlepins\ pass\ benefits\ program\ on\ site|candlepins\ pass\ benefit\ \$250|candlepins\ pass\ benefit\ for\ ferrets|candlepins\ pass\ benefits\ for\ ferrets|candlepins\ pass\ benefit\ administration|candlepins\ pass\ benefits\ administration|candlepins\ pass\ benefit\ provided\ monthly|candlepins\ pass\ benefits\ provided\ monthly|candlepins\ pass\ benefits\ for\ nurses|candlepins\ pass\ benefits\ for\ drivers|candlepins\ pass\ benefit\ for\ all\ nurses|candlepins\ pass\ benefits\ for\ all\ nurses|candlepins\ pass\ benefit\ of\ \$12345|candlepins\ pass\ benefits\ of\ \$12345|candlepins\ pass\ benefit\ worth\ \$12345|candlepins\ pass\ benefits\ worth\ \$12345|candlepins\ pass\ benefit\ up\ to\ \$12345|candlepins\ pass\ benefits\ up\ to\ \$12345|candlepins\ pass\ benefit\ \$12345|candlepins\ pass\ benefits\ \$12345|\$12345\ candlepins\ pass\ benefit|\$12345\ candlepins\ pass\ benefits|up\ to\ \$12345\ candlepins\ pass\ benefit|up\ to\ \$12345\ candlepins\ pass\ benefits)[.!)]?$/.test(x));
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
