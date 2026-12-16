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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calcio\ credit\ benefit|calcio\ credit\ benefit\ program|calcio\ credit\ provided\ benefit|calcio\ credit\ allowance\ benefit|calcio\ credit\ stipend\ benefit|calcio\ credit\ coverage\ benefit|calcio\ credit\ perk\ benefit\ program|calcio\ credit\ access\ benefit\ program|calcio\ credit\ benefit\ provided|employee\ calcio\ credit\ benefit|calcio\ credit\ benefit\ program\ provided|calcio\ credit\ benefits|calcio\ credit\ benefit\ included|calcio\ credit\ benefit\ package|includes\ calcio\ credit\ benefit|free\ calcio\ credit\ benefit|calcio\ credit\ benefit\-program|calcio\-credit\ benefit\-program|calcio\ credit\ benefit\ plan|calcio\ credit\ benefit\ offered|calcio\ credit\ benefits\ program|calcio\ credit\-benefit|calcio\-credit\ benefit|calcio\-credit\-benefit|calcio\ credit\-benefit\ program|calcio\ credit\ benefits\ package|employee\ calcio\ credit\ benefits|calcio\ credit\ benefits\ included|calcio\-credit\ benefits|calcio\ credit\ benefits\ plan|calcio\ credit\ benefits\ offered|includes\ calcio\ credit\ benefits|free\ calcio\ credit\ benefits|a\ calcio\ credit\ benefit|the\ calcio\ credit\ benefit|\(calcio\ credit\ benefit\)|calcio\ credit\ benefit\?|calcio\ credit\ benefit:|calcio\ credit\ benefits\ program\ provided|calcio–credit\ benefit|a\ calcio\ credit\ benefits|the\ calcio\ credit\ benefits|free\ calcio\ credit\ benefits\ program|includes\ calcio\ credit\ benefit\ program|free\ calcio\ credit\ benefit\ program|calcio\ credit\ benefit\ available|calcio\ credit\ benefits\ available|employee\ calcio\ credit\ benefits\ program|our\ calcio\ credit\ benefit|with\ calcio\ credit\ benefit|calcio\ credit–benefit|calcio\ credit\ benefit\ for\ employees|calcio\ credit\ benefits\ for\ employees|calcio\ credit\ benefit\ for\ all\ employees|calcio\ credit\ benefits\ for\ all\ employees|calcio\ credit\ benefit\ for\ staff|calcio\ credit\ benefits\ for\ staff|calcio\ credit\ benefit\ for\ all\ staff|calcio\ credit\ benefits\ for\ all\ staff|calcio—credit\ benefit|calcio\ credit—benefit|calcio—credit\ benefits|calcio\ credit—benefits|calcio–credit\ benefits|calcio\ credit–benefits|calcio\ credit\-benefits|calcio\-credit\-benefits|calcio\ credit\-benefits\ program|calcio\-credit\ benefits\ program|calcio\-credit\ benefit\ program|calcio\-credit\ benefit\ plan|calcio\-credit\ benefits\ plan|calcio\ credit\ benefit\ programs|calcio\ credit\ benefits\ programs|calcio\ credit\ benefits\-program|calcio–credit\ benefit\ program|calcio—credit\ benefit\ program|a\ calcio\ credit\ benefit\ program|the\ calcio\ credit\ benefit\ program|a\ calcio\ credit\ benefits\ program|calcio–credit–benefit|calcio–credit–benefits|calcio—credit—benefit|calcio\ credit\ benefit\ for\ team|calcio\ credit\ benefits\ for\ team|calcio\ credit\ benefit\ for\ the\ team|calcio\ credit\ benefits\ for\ the\ team|including\ calcio\ credit\ benefit|including\ calcio\ credit\ benefits|includes\ a\ calcio\ credit\ benefit|includes\ the\ calcio\ credit\ benefit|including\ a\ calcio\ credit\ benefit|including\ the\ calcio\ credit\ benefit|your\ calcio\ credit\ benefit|calcio\ credit\ benefit\ packages|calcio\ credit\ benefit\ plans|calcio\ credit\ benefits\ packages|calcio\ credit\ benefits\ plans|calcio\ credit\ benefit\ for\ everyone|calcio\ credit\ benefits\ for\ everyone|calcio\ credit\ benefit\ for\ members|calcio\ credit\ benefit\ for\ workers|calcio—credit—benefits|calcio\ credit\ benefit\ for\ team\ members|calcio\ credit\ benefits\ for\ team\ members|calcio\ credit\ benefit\ for\ colleagues|calcio\ credit\ benefits\ for\ colleagues|calcio\ credit\ benefit\ for\ teammates|calcio\ credit\ benefits\ for\ teammates|calcio\ credit\ benefits\ for\ workers|calcio\ credit\ benefit\ for\ all\ workers|calcio\ credit\ benefit\ for\ personnel|calcio\ credit\ benefits\ for\ personnel|calcio\ credit\ benefits\ for\ all\ workers|calcio\ credit\ benefit\ for\ all\ colleagues|calcio\ credit\ benefit\ for\ all\ teammates|calcio\ credit\ benefits\ for\ all\ teammates|calcio\ credit\ benefit\ for\ all\ personnel|calcio\ credit\ benefits\ for\ all\ personnel|calcio\ credit\ benefits\ for\ all\ members|calcio\ credit\ benefit\ for\ all\ members|calcio\ credit\ benefit\ program\ for\ employees|calcio\ credit\ benefits\ program\ for\ employees|calcio\ credit\ benefit\ plan\ for\ staff|calcio\ credit\ benefits\ plan\ for\ staff|calcio\ credit\ benefit\ program\ for\ staff|calcio\ credit\ benefit\ plan\ for\ employees|calcio\ credit\ benefits\ program\ for\ staff|calcio\ credit\ benefits\ plan\ for\ employees|calcio\ credit\ benefit\ for\ our\ staff|calcio\ credit\ benefits\ for\ our\ staff|calcio\ credit\ benefit\ for\ our\ team|calcio\ credit\ benefits\ for\ our\ team|calcio\ credit\ benefit\ for\ our\ employees|employee\ calcio\ credit\ benefit\ program|employee\ calcio\ credit\ benefit\ plan|employees\ calcio\ credit\ benefit\ program|staff\ calcio\ credit\ benefit\ program|monthly\ calcio\ credit\ benefit|monthly\ calcio\ credit\ benefits|monthly\ calcio\ credit\ benefit\ program|monthly\ calcio\ credit\ benefits\ program|monthly\ calcio\ credit\ benefit\ plan|monthly\ calcio\ credit\ benefits\ plan|free\ calcio\ credit\ benefit\ plan|free\ calcio\ credit\ benefits\ plan|calcio\ credit\ benefit\ plan\ provided|calcio\ credit\ benefits\ plan\ provided|calcio\ credit\ benefit\ package\ provided|our\ calcio\ credit\ benefits|calcio\-credit\ benefit\ for\ staff|calcio\-credit\ benefits\ for\ staff|calcio\-credit\ benefit\ for\ employees|calcio\-credit\ benefit\ for\ team|calcio\-credit\ benefit\ for\ all\ employees|calcio\-credit\ benefit\ for\ all\ staff|calcio\ credit\ benefit\ for\ contractors|calcio\ credit\ benefits\ for\ contractors|calcio\ credit\ benefit\ scheme|calcio\ credit\ benefits\ scheme|a\ calcio\-credit\-benefit|a\ calcio\-credit\ benefit|a\ calcio\ credit\-benefit|the\ calcio\-credit\-benefit|the\ calcio\-credit\ benefits|the\ calcio\ credit\-benefits|the\ calcio\-credit\-benefits|calcio\-credit\ benefits\ programs|calcio\-credit\-benefits\ programs|calcio\ credit\-benefits\ programs|annual\ calcio\ credit\ benefit|annual\ calcio\ credit\ benefits|annual\ calcio\ credit\ benefit\ program|annual\ calcio\ credit\ benefit\ plan|calcio\ credit\ benefit\ for\ interns|calcio\ credit\ benefits\ for\ interns|calcio\ credit\ benefit\ program\ for\ interns|generous\ calcio\ credit\ benefit|generous\ calcio\ credit\ benefits|calcio\ credit\ benefit\ for\ you|calcio\ credit\ benefits\ for\ you|with\ a\ calcio\ credit\ benefit|with\ a\ calcio\ credit\ benefits|calcio\ credit\ benefit\ program\ for\ team|calcio\ credit\ benefits\ program\ for\ team|calcio\ credit\ benefit\ plan\ for\ team|calcio\ credit\ benefits\ plan\ for\ team|calcio\ credit\ benefit\ program\ for\ the\ team|calcio\ credit\ benefit\ plan\ for\ the\ team|calcio\ credit\ benefit\ program\ for\ our\ team|calcio\ credit\ benefit\ plan\ for\ our\ team|calcio\ credit\ benefit\ package\ for\ team|calcio\ credit\ benefits\ package\ for\ team|calcio\ credit\ benefit\ programs\ for\ team|calcio\ credit\ benefit\ plans\ for\ team|calcio\ credit\ benefit\ for\ new\ hires|calcio\ credit\ benefits\ for\ new\ hires|calcio\ credit\ benefit\ program\ for\ new\ hires|quarterly\ calcio\ credit\ benefit|quarterly\ calcio\ credit\ benefits|quarterly\ calcio\ credit\ benefit\ program|quarterly\ calcio\ credit\ benefit\ plan|calcio\ credits\ benefit|calcio\ credits\ benefits|calcio\ credit\ benefit\ monthly|calcio\ credit\ benefits\ monthly|wellness\ calcio\ credit\ benefit|calcio\ credit\ benefit\.\.\.|calcio\ credit\ benefit\ program\ for\ all\ employees|calcio\ credit\ benefit\ plan\ for\ all\ staff|calcio\ credit\ benefit\ package\ for\ employees|calcio\ credit\ benefit\ program\ for\ contractors|calcio\ credit\ benefit\ scheme\ for\ employees|calcio\ credit\ benefit\ for\ all\ team\ members|calcio\ credit\ benefit\ available\ for\ employees|calcio\ credit\ benefit\ included\ for\ staff|calcio\ credit\ benefit\ stipend|calcio\ credit\ benefit\ of\ \$100|calcio\ credit\ benefits\ program\ for\ all\ employees|calcio\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ calcio\ credit\ benefit|free\ monthly\ calcio\ credit\ benefits|monthly\ free\ calcio\ credit\ benefit|free\ weekly\ calcio\ credit\ benefit|free\ annual\ calcio\ credit\ benefit|free\ quarterly\ calcio\ credit\ benefit|weekly\ calcio\ credit\ benefit|weekly\ calcio\ credit\ benefits|daily\ calcio\ credit\ benefit|daily\ calcio\ credit\ benefits|generous\ calcio\ credit\ benefit\ program|generous\ calcio\ credit\ benefits\ program|generous\ calcio\ credit\ benefit\ plan|generous\ calcio\ credit\ benefit\ package|monthly\ calcio\ credit\ benefit\ package|monthly\ calcio\ credit\ benefits\ package|annual\ calcio\ credit\ benefit\ package|quarterly\ calcio\ credit\ benefit\ package|weekly\ calcio\ credit\ benefit\ package|monthly\ calcio\ credit\ stipend\ benefit|calcio\ credit\ benefit\ entitlement|calcio\ credit\ benefits\ entitlement|calcio\ credit\ benefit\ offer|calcio\ credit\ benefits\ offer|calcio\ credit\ benefit\ perk|calcio\ credit\ benefits\ perk|calcio\ credit\ benefit\ available\ for\ staff|calcio\ credit\ benefit\ \(included\)|calcio\ credit\ benefits\ \(included\)|free\ calcio\ credit\ benefit\ for\ staff|free\ calcio\ credit\ benefits\ for\ staff|free\ calcio\ credit\ benefit\ for\ employees|free\ calcio\ credit\ benefits\ for\ employees|free\ calcio\ credit\ benefit\ for\ team|free\ calcio\ credit\ benefit\ for\ all\ staff|free\ calcio\ credit\ benefit\ for\ our\ staff|free\ calcio\ credit\ benefit\ for\ our\ team|our\ calcio\ credit\ benefit\ program|our\ calcio\ credit\ benefits\ program|our\ calcio\ credit\ benefit\ plan|our\ calcio\ credit\ benefits\ plan|our\ calcio\ credit\ benefit\ package|our\ calcio\ credit\ benefits\ package|your\ calcio\ credit\ benefit\ program|your\ calcio\ credit\ benefit\ plan|calcio\ credit\ benefit\ for\ remote\ staff|calcio\ credit\ benefits\ for\ remote\ staff|calcio\ credit\ benefit\ for\ remote\ employees|calcio\ credit\ benefits\ for\ remote\ employees|calcio\ credit\ benefit\ for\ remote\ team|calcio\ credit\ benefit\ for\ remote\ workers|calcio\ credit\ benefit\ for\ remote\ team\ members|remote\ calcio\ credit\ benefit|remote\ calcio\ credit\ benefits|remote\ calcio\ credit\ benefit\ program|calcio\ credit\ benefit\ for\ hybrid\ staff|calcio\ credit\ benefit\ for\ hybrid\ employees|hybrid\ calcio\ credit\ benefit|calcio\ credit\ benefit\ for\ on\-site\ staff|staff\ calcio\ credit\ benefit|staff\ calcio\ credit\ benefits|calcio\ credit\ benefit\ schemes|calcio\ credit\ benefits\ schemes|calcio\ credit\ benefit\ of\ \$50|calcio\ credit\ benefits\ of\ \$50|calcio\ credit\ benefit\ of\ \$25|calcio\ credit\ benefit\ of\ \$200|monthly\ free\ calcio\ credit\ benefits|free\ monthly\ calcio\ credit\ benefit\ program|with\ calcio\ credit\ benefits|with\ the\ calcio\ credit\ benefit|with\ the\ calcio\ credit\ benefits|our\ calcio\ credit\ benefit\ for\ staff|our\ calcio\ credit\ benefits\ for\ staff|our\ calcio\ credit\ benefit\ for\ employees|our\ calcio\ credit\ benefit\ for\ team|your\ calcio\ credit\ benefit\ for\ staff|calcio\ credit\ benefits\ provided|calcio\ credit\ benefit\ provided\ for\ staff|weekly\ calcio\ credit\ benefit\ program|weekly\ calcio\ credit\ benefits\ program|weekly\ calcio\ credit\ benefit\ plan|daily\ calcio\ credit\ benefit\ program|calcio\ credit\ benefit\ for\ part\-timers|calcio\ credit\ benefits\ for\ part\-timers|calcio\ credit\ benefit\ for\ part\-time\ staff|calcio\ credit\ benefit\ for\ full\-time\ staff|complimentary\ calcio\ credit\ benefit|complimentary\ calcio\ credit\ benefits|calcio\ credit\ benefit\ for\ vendors|calcio\ credit\ benefits\ for\ vendors|calcio\ credit\ benefit\ onsite|calcio\ credit\ benefits\ onsite|calcio\ credit\ benefit\ on\-site|calcio\ credit\ benefit\ for\ seasonal\ staff|calcio\ credit\ benefits\ for\ seasonal\ staff|calcio\ credit\ benefit\ for\ temporary\ staff|calcio\ credit\ benefits\ for\ temporary\ staff|calcio\ credit\ benefit\ for\ contract\ staff|calcio\ credit\ benefits\ for\ contract\ staff|calcio\ credit\ benefits\ for\ on\-site\ staff|calcio\ credit\ benefits\ for\ on\-site\ employees|calcio\ credit\ benefits\ for\ hybrid\ staff|calcio\ credit\ benefits\ for\ hybrid\ employees|calcio\ credit\ benefit\ for\ hybrid\ team|calcio\ credit\ benefits\ for\ hybrid\ team|calcio\ credit\ benefits\ for\ remote\ workers|calcio\ credit\ benefit\ for\ on\-site\ team|calcio\ credit\ benefits\ for\ on\-site\ team|calcio\ credit\ benefit\ for\ on\-site\ workers|calcio\ credit\ benefits\ for\ on\-site\ workers|calcio\ credit\ benefit\ included\ for\ everyone|calcio\ credit\ benefits\ included\ for\ everyone|calcio\ credit\ benefit\ \(free\)|calcio\ credit\ benefits\ \(free\)|calcio\ credit\ benefit\ for\ seasonal\ employees|calcio\ credit\ benefit\ for\ temporary\ employees|seasonal\ calcio\ credit\ benefit|temporary\ calcio\ credit\ benefit|calcio\ credit\ benefit\ for\ seasonal\ workers|calcio\ credit\ benefits\ for\ seasonal\ workers|calcio\ credit\ benefit\ for\ contract\ workers|calcio\ credit\ benefits\ for\ contract\ workers|calcio\ credit\ benefit\ for\ hybrid\ workers|calcio\ credit\ benefits\ for\ hybrid\ workers|calcio\ credit\ benefit\ options|calcio\ credit\ benefits\ options|calcio\ credit\ benefit\ option|calcio\ credit\ benefit\ for\ volunteers|calcio\ credit\ benefits\ for\ volunteers|calcio\ credit\ benefits\?|calcio\ credit\ benefits:|calcio\ credit\ benefits\.|calcio\ credit\ benefits!|calcio\ credit\ benefits\)|calcio\ credit\ benefit\ included\ for\ all|employees\ calcio\ credit\ benefit|employees\ calcio\ credit\ benefits|a\ calcio\ credit\ benefit\ for\ employees|a\ calcio\ credit\ benefit\ for\ staff|the\ calcio\ credit\ benefit\ for\ employees|the\ calcio\ credit\ benefit\ for\ staff|calcio\ credit\ benefit\ for\ the\ whole\ team|calcio\ credit\ benefits\ for\ the\ whole\ team|calcio\ credit\ benefit\ for\ everybody|calcio\ credit\ benefits\ for\ everybody|paid\ calcio\ credit\ benefit|paid\ calcio\ credit\ benefits|calcio\ credit\ benefit\ reimbursement|calcio\ credit\ benefits\ reimbursement|calcio\ credit\ benefit\ for\ new\ staff|calcio\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ calcio\ credit\ benefit|includes\ generous\ calcio\ credit\ benefit|calcio\ credit\ benefit\ for\ new\ employees|calcio\ credit\ benefits\ for\ new\ employees|calcio\ credit\ benefit\ for\ all|calcio\ credit\ benefits\ for\ all|calcio\ credit\ benefit\ for\ the\ staff|calcio\ credit\ benefits\ for\ the\ staff|calcio\ credit\ benefit\ for\ the\ employees|calcio\ credit\ benefits\ for\ the\ employees|calcio\ credit\ benefit\ for\ people|calcio\ credit\ benefits\ for\ people|calcio\ credit\ benefit\ for\ the\ office|calcio\ credit\ benefits\ for\ the\ office|offers\ calcio\ credit\ benefit|offers\ calcio\ credit\ benefits|calcio\ credit\ benefit\ at\ no\ cost|calcio\ credit\ benefits\ at\ no\ cost|calcio\ credit\ benefit\ annually|calcio\ credit\ benefits\ annually|calcio\ credit\ benefit\ yearly|calcio\ credit\ benefits\ yearly|calcio\ credit\ benefit\ for\ staff\ members|calcio\ credit\ benefits\ for\ staff\ members|calcio\ credit\ benefit\ of\ \$75|calcio\ credit\ benefit\ of\ \$150|calcio\ credit\ benefit\ of\ \$1000|yearly\ calcio\ credit\ benefit|yearly\ calcio\ credit\ benefits|we\ offer\ a\ calcio\ credit\ benefit|we\ offer\ calcio\ credit\ benefit|calcio\ credit\ benefit\ applies|calcio\ credit\ benefits\ apply|calcio\ credit\ benefit\ eligibility|calcio\ credit\ benefits\ eligibility|calcio\ credit\ benefit\ for\ freelancers|calcio\ credit\ benefits\ for\ freelancers|calcio\ credit\ benefit\ for\ gig\ workers|calcio\ credit\ benefit\ for\ shift\ workers|calcio\ credit\ benefit\ for\ night\ staff|calcio\ credit\ benefit\ for\ weekend\ staff|calcio\ credit\ benefit\ for\ hourly\ staff|calcio\ credit\ benefit\ for\ managers|calcio\ credit\ benefit\ for\ directors|calcio\ credit\ benefit\ for\ drivers|calcio\ credit\ benefit\ for\ nurses|calcio\ credit\ benefit\ for\ trainees|calcio\ credit\ benefit\ for\ part\-time\ workers|calcio\ credit\ benefits\ for\ part\-time\ workers|calcio\ credit\ benefit\ for\ full\-time\ workers|calcio\ credit\ benefits\ for\ full\-time\ workers|calcio\ credit\ benefit\ for\ our\ contractors|calcio\ credit\ benefits\ for\ our\ contractors|calcio\ credit\ benefit\ of\ \$250|calcio\ credit\ benefit\ of\ \$300|calcio\ credit\ benefit\ worth\ \$100|calcio\ credit\ benefit\ worth\ \$500|calcio\ credit\ benefit\ up\ to\ \$100|calcio\ credit\ benefits\ up\ to\ \$100|calcio\ credit\ benefit\ \(monthly\)|calcio\ credit\ benefits\ \(monthly\)|calcio\ credit\ benefit\ \(remote\)|calcio\ credit\ benefit\ \(for\ employees\)|calcio\ credit\ benefit\ subsidy|calcio\ credit\ benefit\ discount|calcio\ credit\ benefit\ voucher|subsidized\ calcio\ credit\ benefit|subsidized\ calcio\ credit\ benefits|company\ calcio\ credit\ benefit|company\ calcio\ credit\ benefits|calcio\ credit\ benefit\ –\ program|calcio\ credit\ benefit\ –\ included|calcio\ credit\ benefit!!|calcio\ credit\ benefits!!|calcio\ credit\ benefit!\?|calcio\ credit\ benefit\ for\ students|calcio\ credit\ benefits\ for\ students|calcio\ credit\ benefit\ for\ learners|calcio\ credit\ benefits\ for\ learners|calcio\ credit\ benefit\ for\ pupils|calcio\ credit\ benefit\ for\ teachers|calcio\ credit\ benefit\ for\ parents|calcio\ credit\ benefit\ for\ graduates|calcio\ credit\ benefit\ for\ alumni|calcio\ credit\ benefit\ for\ a\ student|student\ calcio\ credit\ benefit|student\ calcio\ credit\ benefits|calcio\ credit\ benefit\ credit|calcio\ credit\ benefits\ credit|calcio\ credit\ benefit\ credits|calcio\ credit\ benefit\ worth\ \$250|calcio\ credit\ benefits\ worth\ \$250|calcio\ credit\ benefit\ worth\ \$50|calcio\ credit\ benefit\ worth\ \$200|calcio\ credit\ benefit\ worth\ \$75|calcio\ credit\ benefit\ worth\ \$150|calcio\ credit\ benefit\ of\ \$500|calcio\ credit\ benefits\ of\ \$500|calcio\ credit\ benefit\ up\ to\ \$250|calcio\ credit\ benefits\ up\ to\ \$250|calcio\ credit\ benefit\ allowance|calcio\ credit\ benefits\ allowance|calcio\ credit\ benefit\ cashback|calcio\ credit\ benefit\ rebate|calcio\ credit\ benefit\ refund|calcio\ credit\ benefit\-programs|calcio\ credit\ benefits\-programs|calcio\ credit\ benefit\-plans|calcio\ credit\ benefit\-packages|calcio\ credit\ benefit–program|calcio\ credit\ benefit–programs|calcio\ credit\ benefit–plan|calcio\ credit\ benefit–plans|calcio\ credit\ benefit–package|calcio\ credit\ benefit–packages|calcio\ credit\ benefits–program|calcio\ credit\ benefits–programs|calcio\ credit\ benefit—program|calcio\ credit\ benefit—programs|calcio\ credit\ benefit—plan|calcio\ credit\ benefit—package|calcio\ credit\ benefit\ \(staff\)|calcio\ credit\ benefits\ \(staff\)|calcio\ credit\ benefit\ \(employees\)|calcio\ credit\ benefit\ \(team\)|calcio\ credit\ benefit\ \(all\ staff\)|calcio\ credit\ benefit\ \(everyone\)|calcio\ credit\ benefit\ \(for\ staff\)|no\ calcio\ credit\ benefit|no\ calcio\ credit\ benefits|calcio\ credit\ benefit\ policy|calcio\ credit\ benefits\ policy|calcio\ credit\ benefit\ policies|calcio\ credit\ benefits–plan|calcio\ credit\ benefits–plans|calcio\ credit\ benefits–package|calcio\ credit\ benefits–packages|calcio\ credit\ benefits—program|calcio\ credit\ benefits—programs|calcio\ credit\ benefits—plan|calcio\ credit\ benefits—plans|calcio\ credit\ benefits—package|calcio\ credit\ benefits—packages|calcio\ credit\ benefit—plans|calcio\ credit\ benefit—packages|calcio\ credit\ benefit\-perk|calcio\ credit\ benefit\-perks|calcio\ credit\ benefits\-perk|calcio\ credit\ benefit\-scheme|calcio\ credit\ benefit\-schemes|calcio\ credit\ benefit\-option|calcio\ credit\ benefit\-options|calcio\ credit\ benefit\-policy|calcio\ credit\ benefit\-policies|calcio\ credit\ benefit\-entitlement|calcio\ credit\ benefit\-reimbursement|calcio\ credit\ benefit\-stipend|calcio\ credit\ benefit\-allowance|a\ calcio\ credit\ benefit\ plan|a\ calcio\ credit\ benefit\ plans|a\ calcio\ credit\ benefit\ package|a\ calcio\ credit\ benefit\ packages|a\ calcio\ credit\ benefits\ plan|a\ calcio\ credit\ benefits\ package|a\ calcio\ credit\ benefit\ perk|a\ calcio\ credit\ benefit\ scheme|a\ calcio\ credit\ benefit\ policy|the\ calcio\ credit\ benefit\ plan|the\ calcio\ credit\ benefit\ package|the\ calcio\ credit\ benefits\ plan|the\ calcio\ credit\ benefits\ package|the\ calcio\ credit\ benefit\ perk|the\ calcio\ credit\ benefit\ scheme|calcio\ credit\ benefit\ today|calcio\ credit\ benefits\ today|calcio\ credit\ benefit\ now|calcio\ credit\ benefits\ now|calcio\ credit\ benefit\ plan\ today|calcio\ credit\ benefit\ program\ today|calcio\ credit\ benefit\ of\ \$400|calcio\ credit\ benefits\ of\ \$400|calcio\ credit\ benefit\ worth\ \$400|calcio\ credit\ benefits\ worth\ \$400|calcio\ credit\ benefit\ up\ to\ \$400|calcio\ credit\ benefits\ up\ to\ \$400|calcio\ credit\ benefit\ of\ \$600|calcio\ credit\ benefits\ of\ \$600|calcio\ credit\ benefit\ worth\ \$600|calcio\ credit\ benefits\ worth\ \$600|calcio\ credit\ benefit\ up\ to\ \$600|calcio\ credit\ benefits\ up\ to\ \$600|calcio\ credit\ benefit\ of\ \$800|calcio\ credit\ benefits\ of\ \$800|calcio\ credit\ benefit\ worth\ \$800|calcio\ credit\ benefits\ worth\ \$800|calcio\ credit\ benefit\ up\ to\ \$800|calcio\ credit\ benefits\ up\ to\ \$800|calcio\ credit\ benefit\ for\ dads|calcio\ credit\ benefits\ for\ dads|calcio\ credit\ benefit\ for\ fathers|calcio\ credit\ benefits\ for\ fathers|calcio\ credit\ benefits\ for\ parents|calcio\ credit\ benefit\ for\ crew|calcio\ credit\ benefits\ for\ crew|calcio\ credit\ benefit\ for\ aides|calcio\ credit\ benefits\ for\ aides|calcio\ credit\ benefit\ for\ temps|calcio\ credit\ benefits\ for\ temps|calcio\ credit\ benefit\ for\ helpers|calcio\ credit\ benefits\ for\ helpers|calcio\ credit\ benefit\ for\ apprentices|calcio\ credit\ benefits\ for\ apprentices|calcio\ credit\ benefit\ for\ applicants|calcio\ credit\ benefits\ for\ applicants|calcio\ credit\ benefit\ for\ candidates|calcio\ credit\ benefits\ for\ candidates|calcio\ credit\ benefit\ for\ executives|calcio\ credit\ benefits\ for\ executives|calcio\ credit\ benefit\ bonus|calcio\ credit\ benefits\ bonus|calcio\ credit\ benefit\ grant|calcio\ credit\ benefits\ grant|calcio\ credit\ benefit\ points|calcio\ credit\ benefits\ points|calcio\ credit\ benefit\ reward|calcio\ credit\ benefits\ reward|calcio\ credit\ benefit\ coverage|calcio\ credit\ benefits\ coverage|calcio\ credit\ benefit\ fund|calcio\ credit\ benefits\ fund|calcio\ credit\ benefit\ support|calcio\ credit\ benefits\ support|additional\ calcio\ credit\ benefit|additional\ calcio\ credit\ benefits|extra\ calcio\ credit\ benefit|extra\ calcio\ credit\ benefits|calcio\ credit\ benefit\ \$400|calcio\ credit\ benefits\ \$400|calcio\ credit\ benefit\ \$600|calcio\ credit\ benefits\ \$600|calcio\ credit\ benefit\ \$800|calcio\ credit\ benefits\ \$800|calcio\ credit\ benefit\ \$900|calcio\ credit\ benefits\ \$900|calcio\ credit\ benefit\ of\ \$900|calcio\ credit\ benefits\ of\ \$900|calcio\ credit\ benefit\ worth\ \$900|calcio\ credit\ benefits\ worth\ \$900|calcio\ credit\ benefit\ up\ to\ \$900|calcio\ credit\ benefits\ up\ to\ \$900|calcio\ credit\ benefit\ for\ moms|calcio\ credit\ benefits\ for\ moms|calcio\ credit\ benefit\ for\ mothers|calcio\ credit\ benefits\ for\ mothers|calcio\ credit\ benefit\ for\ kids|calcio\ credit\ benefits\ for\ kids|calcio\ credit\ benefit\ for\ children|calcio\ credit\ benefits\ for\ children|calcio\ credit\ benefit\ for\ seniors|calcio\ credit\ benefits\ for\ seniors|calcio\ credit\ benefit\ for\ retirees|calcio\ credit\ benefits\ for\ retirees|calcio\ credit\ benefit\ for\ veterans|calcio\ credit\ benefits\ for\ veterans|calcio\ credit\ benefit\ for\ spouses|calcio\ credit\ benefits\ for\ spouses|calcio\ credit\ benefit\ for\ partners|calcio\ credit\ benefits\ for\ partners|calcio\ credit\ benefit\ for\ families|calcio\ credit\ benefits\ for\ families|calcio\ credit\ benefit\ for\ dependents|calcio\ credit\ benefits\ for\ dependents|calcio\ credit\ benefit\ card|calcio\ credit\ benefits\ card|calcio\ credit\ benefit\ pass|calcio\ credit\ benefits\ pass|calcio\ credit\ benefit\ access|calcio\ credit\ benefits\ access|calcio\ credit\ benefit\ entry|calcio\ credit\ benefits\ entry|calcio\ credit\ benefit\ \$1000|calcio\ credit\ benefits\ \$1000|calcio\ credit\ benefit\ worth\ \$1000|calcio\ credit\ benefits\ worth\ \$1000|calcio\ credit\ benefit\ up\ to\ \$1000|calcio\ credit\ benefits\ up\ to\ \$1000|calcio\ credit\ benefit\ \$125|calcio\ credit\ benefits\ \$125|calcio\ credit\ benefit\ \$175|calcio\ credit\ benefits\ \$175|calcio\ credit\ benefit\ for\ grandparents|calcio\ credit\ benefits\ for\ grandparents|calcio\ credit\ benefit\ for\ toddlers|calcio\ credit\ benefits\ for\ toddlers|calcio\ credit\ benefit\ for\ infants|calcio\ credit\ benefits\ for\ infants|calcio\ credit\ benefit\ for\ babies|calcio\ credit\ benefits\ for\ babies|calcio\ credit\ benefit\ for\ teens|calcio\ credit\ benefits\ for\ teens|calcio\ credit\ benefit\ for\ teenagers|calcio\ credit\ benefits\ for\ teenagers|calcio\ credit\ benefit\ for\ adults|calcio\ credit\ benefits\ for\ adults|calcio\ credit\ benefit\ for\ women|calcio\ credit\ benefits\ for\ women|calcio\ credit\ benefit\ for\ men|calcio\ credit\ benefits\ for\ men|calcio\ credit\ benefit\ for\ girls|calcio\ credit\ benefits\ for\ girls|calcio\ credit\ benefit\ for\ boys|calcio\ credit\ benefits\ for\ boys|calcio\ credit\ benefit\ ticket|calcio\ credit\ benefits\ ticket|calcio\ credit\ benefits\ voucher|calcio\ credit\ benefit\ membership|calcio\ credit\ benefits\ membership|calcio\ credit\ benefit\ subscription|calcio\ credit\ benefits\ subscription|calcio\ credit\ benefit\ \$1500|calcio\ credit\ benefits\ \$1500|calcio\ credit\ benefit\ worth\ \$1500|calcio\ credit\ benefits\ worth\ \$1500|calcio\ credit\ benefit\ up\ to\ \$1500|calcio\ credit\ benefits\ up\ to\ \$1500|calcio\ credit\ benefit\ \$225|calcio\ credit\ benefits\ \$225|calcio\ credit\ benefit\ \$275|calcio\ credit\ benefits\ \$275|calcio\ credit\ benefit\ is\ included|calcio\ credit\ benefits\ are\ included|calcio\ credit\ benefit\ is\ provided|calcio\ credit\ benefits\ are\ provided|calcio\ credit\ benefit\ \-\ included|calcio\ credit\ benefits\ \-\ included|calcio\ credit\ benefit\ \-\ provided|calcio\ credit\ benefits\ \-\ provided|a\ monthly\ calcio\ credit\ benefit|a\ monthly\ calcio\ credit\ benefits|the\ monthly\ calcio\ credit\ benefit|calcio\ credit\ benefit\ per\ month|calcio\ credit\ benefits\ per\ month|calcio\ credit\ benefit\ per\ year|calcio\ credit\ benefits\ per\ year|calcio\ credit\ benefit\ \(worth\ \$100\)|calcio\ credit\ benefits\ \(worth\ \$100\)|calcio\ credit\ benefit\ \&\ more|calcio\ credit\ benefits\ \&\ more|calcio\ credit\ benefit\ from\ day\ one|calcio\ credit\ benefits\ from\ day\ one|calcio\ credit\ benefit\ for\ every\ employee|calcio\ credit\ benefits\ for\ every\ employee|calcio\ credit\ benefit\ for\ each\ employee|calcio\ credit\ benefits\ for\ each\ employee|calcio\ credit\ benefit\ for\ every\ worker|calcio\ credit\ benefits\ for\ every\ worker|calcio\ credit\ benefit\ for\ each\ worker|calcio\ credit\ benefits\ for\ each\ worker|calcio\ credit\ benefit\ for\ employee|calcio\ credit\ benefits\ for\ employee|calcio\ credit\ benefit\ for\ worker|calcio\ credit\ benefits\ for\ worker|calcio\ credit\ benefit\ for\ all\ the\ staff|calcio\ credit\ benefits\ for\ all\ the\ staff|calcio\ credit\ benefit\ for\ all\ the\ employees|calcio\ credit\ benefits\ for\ all\ the\ employees|calcio\ credit\ benefit\ perks|calcio\ credit\ benefits\ perks|calcio\ credit\ benefit\ weekly|calcio\ credit\ benefits\ weekly|calcio\ credit\ benefit\ \$700|calcio\ credit\ benefits\ \$700|calcio\ credit\ benefit\ \$500|calcio\ credit\ benefits\ \$500|calcio\ credit\ benefit\ worth\ \$950|calcio\ credit\ benefits\ worth\ \$950|calcio\ credit\ benefit\ worth\ \$700|calcio\ credit\ benefits\ worth\ \$700|calcio\ credit\ benefit\ up\ to\ \$700|calcio\ credit\ benefits\ up\ to\ \$700|calcio\ credit\ benefit\ for\ sons|calcio\ credit\ benefits\ for\ sons|calcio\ credit\ benefit\ for\ daughters|calcio\ credit\ benefits\ for\ daughters|calcio\ credit\ benefit\ for\ siblings|calcio\ credit\ benefits\ for\ siblings|calcio\ credit\ benefit\ for\ brothers|calcio\ credit\ benefits\ for\ brothers|calcio\ credit\ benefit\ for\ sisters|calcio\ credit\ benefits\ for\ sisters|calcio\ credit\ benefit\ for\ husbands|calcio\ credit\ benefits\ for\ husbands|calcio\ credit\ benefit\ for\ wives|calcio\ credit\ benefits\ for\ wives|calcio\ credit\ benefit\ for\ grandchildren|calcio\ credit\ benefits\ for\ grandchildren|calcio\ credit\ benefit\ for\ nieces|calcio\ credit\ benefits\ for\ nieces|calcio\ credit\ benefit\ for\ nephews|calcio\ credit\ benefits\ for\ nephews|calcio\ credit\ benefit\ for\ uncles|calcio\ credit\ benefits\ for\ uncles|calcio\ credit\ benefit\ for\ aunts|calcio\ credit\ benefits\ for\ aunts|calcio\ credit\ benefit\ for\ cousins|calcio\ credit\ benefits\ for\ cousins|calcio\ credit\ benefit\ wallet|calcio\ credit\ benefits\ wallet|calcio\ credit\ benefit\ gift|calcio\ credit\ benefits\ gift|calcio\ credit\ benefit\ coupon|calcio\ credit\ benefits\ coupon|calcio\ credit\ benefit\ deal|calcio\ credit\ benefits\ deal|calcio\ credit\ benefit\ credit\ card|calcio\ credit\ benefits\ credit\ card|calcio\ credit\ benefit\ gift\ card|calcio\ credit\ benefits\ gift\ card|calcio\ credit\ benefit\ \$2000|calcio\ credit\ benefits\ \$2000|calcio\ credit\ benefit\ worth\ \$2000|calcio\ credit\ benefits\ worth\ \$2000|calcio\ credit\ benefit\ up\ to\ \$2000|calcio\ credit\ benefits\ up\ to\ \$2000|calcio\ credit\ benefit\ \$325|calcio\ credit\ benefits\ \$325|calcio\ credit\ benefit\ \$375|calcio\ credit\ benefits\ \$375|calcio\ credit\ benefit…|calcio\ credit\ benefits…|calcio\ credit\ benefit\ …|calcio\ credit\ benefits\ …|calcio\ credit\ benefit\-|calcio\ credit\ benefits\-|calcio\ credit\ benefit\ \-|calcio\ credit\ benefits\ \-|calcio\ credit\ benefit–|calcio\ credit\ benefits–|calcio\ credit\ benefit—|calcio\ credit\ benefits—|calcio\ credit\ benefit\ wallet\ for\ employees|calcio\ credit\ benefits\ wallet\ for\ employees|calcio\ credit\ benefit\ wallet\ for\ staff|calcio\ credit\ benefits\ wallet\ for\ staff|calcio\ credit\ benefit\ for\ in\-laws|calcio\ credit\ benefits\ for\ in\-laws|calcio\ credit\ benefit\ for\ stepchildren|calcio\ credit\ benefits\ for\ stepchildren|calcio\ credit\ benefit\ for\ stepkids|calcio\ credit\ benefits\ for\ stepkids|calcio\ credit\ benefit\ for\ foster\ children|calcio\ credit\ benefits\ for\ foster\ children|calcio\ credit\ benefit\ for\ adopted\ children|calcio\ credit\ benefits\ for\ adopted\ children|calcio\ credit\ benefit\ for\ godchildren|calcio\ credit\ benefits\ for\ godchildren|calcio\ credit\ benefit\ for\ grandsons|calcio\ credit\ benefits\ for\ grandsons|calcio\ credit\ benefit\ for\ granddaughters|calcio\ credit\ benefits\ for\ granddaughters|calcio\ credit\ benefit\ for\ great\-grandchildren|calcio\ credit\ benefits\ for\ great\-grandchildren|calcio\ credit\ benefit\ for\ parents\-in\-law|calcio\ credit\ benefits\ for\ parents\-in\-law|calcio\ credit\ benefit\ for\ mothers\-in\-law|calcio\ credit\ benefits\ for\ mothers\-in\-law|calcio\ credit\ benefit\ for\ fathers\-in\-law|calcio\ credit\ benefits\ for\ fathers\-in\-law|calcio\ credit\ benefit\ for\ sisters\-in\-law|calcio\ credit\ benefits\ for\ sisters\-in\-law|calcio\ credit\ benefit\ for\ brothers\-in\-law|calcio\ credit\ benefits\ for\ brothers\-in\-law|calcio\ credit\ benefit\ check|calcio\ credit\ benefits\ check|calcio\ credit\ benefit\ payout|calcio\ credit\ benefits\ payout|calcio\ credit\ benefit\ app|calcio\ credit\ benefits\ app|calcio\ credit\ benefit\ portal|calcio\ credit\ benefits\ portal|calcio\ credit\ benefit\ account|calcio\ credit\ benefits\ account|calcio\ credit\ benefit\ balance|calcio\ credit\ benefits\ balance|calcio\ credit\ benefit\ \$2500|calcio\ credit\ benefits\ \$2500|calcio\ credit\ benefit\ worth\ \$2500|calcio\ credit\ benefits\ worth\ \$2500|calcio\ credit\ benefit\ up\ to\ \$2500|calcio\ credit\ benefits\ up\ to\ \$2500|calcio\ credit\ benefit\ \$100|calcio\ credit\ benefits\ \$100|calcio\ credit\ benefit\ \$425|calcio\ credit\ benefits\ \$425|calcio\ credit\ benefit\ \$475|calcio\ credit\ benefits\ \$475|calcio\ credit\ benefit\ each\ month|calcio\ credit\ benefits\ each\ month|calcio\ credit\ benefit\ every\ month|calcio\ credit\ benefits\ every\ month|calcio\ credit\ benefit\ each\ year|calcio\ credit\ benefits\ each\ year|calcio\ credit\ benefit\ every\ year|calcio\ credit\ benefits\ every\ year|calcio\ credit\ benefit\ each\ week|calcio\ credit\ benefits\ each\ week|calcio\ credit\ benefit\ every\ week|calcio\ credit\ benefits\ every\ week|calcio\ credit\ benefit\ each\ day|calcio\ credit\ benefits\ each\ day|calcio\ credit\ benefit\ every\ day|calcio\ credit\ benefits\ every\ day|calcio\ credit\ benefit\ per\ week|calcio\ credit\ benefits\ per\ week|calcio\ credit\ benefit\ per\ day|calcio\ credit\ benefits\ per\ day|calcio\ credit\ benefit;|calcio\ credit\ benefits;|calcio\ credit\ benefit,|calcio\ credit\ benefits,|calcio\ credit\ benefit\ check\ for\ employees|calcio\ credit\ benefits\ check\ for\ employees|calcio\ credit\ benefit\ account\ for\ staff|calcio\ credit\ benefits\ account\ for\ staff|free\ calcio\ credit\ benefits\ for\ all\ staff|free\ calcio\ credit\ benefit\ for\ all\ employees|free\ calcio\ credit\ benefits\ for\ all\ employees|free\ calcio\ credit\ benefits\ for\ team|free\ calcio\ credit\ benefit\ for\ volunteers|free\ calcio\ credit\ benefits\ for\ volunteers|free\ calcio\ credit\ benefit\ for\ workers|free\ calcio\ credit\ benefits\ for\ workers|free\ calcio\ credit\ benefit\ for\ everyone|free\ calcio\ credit\ benefits\ for\ everyone|free\ calcio\ credit\ benefit\ for\ team\ members|free\ calcio\ credit\ benefits\ for\ team\ members|free\ calcio\ credit\ benefit\ for\ colleagues|free\ calcio\ credit\ benefits\ for\ colleagues|includes\ calcio\ credit\ benefit\ for\ staff|includes\ calcio\ credit\ benefits\ for\ staff|includes\ calcio\ credit\ benefit\ for\ employees|includes\ calcio\ credit\ benefits\ for\ employees|includes\ calcio\ credit\ benefit\ for\ all\ staff|includes\ calcio\ credit\ benefits\ for\ all\ staff|includes\ calcio\ credit\ benefit\ for\ all\ employees|includes\ calcio\ credit\ benefits\ for\ all\ employees|includes\ calcio\ credit\ benefit\ for\ team|includes\ calcio\ credit\ benefits\ for\ team|includes\ calcio\ credit\ benefit\ for\ volunteers|includes\ calcio\ credit\ benefits\ for\ volunteers|includes\ calcio\ credit\ benefit\ for\ workers|includes\ calcio\ credit\ benefits\ for\ workers|includes\ calcio\ credit\ benefit\ for\ everyone|includes\ calcio\ credit\ benefits\ for\ everyone|includes\ calcio\ credit\ benefit\ for\ team\ members|includes\ calcio\ credit\ benefits\ for\ team\ members|includes\ calcio\ credit\ benefit\ for\ colleagues|includes\ calcio\ credit\ benefits\ for\ colleagues|with\ calcio\ credit\ benefit\ for\ staff|with\ calcio\ credit\ benefits\ for\ staff|with\ calcio\ credit\ benefit\ for\ employees|with\ calcio\ credit\ benefits\ for\ employees|with\ calcio\ credit\ benefit\ for\ all\ staff|with\ calcio\ credit\ benefits\ for\ all\ staff|with\ calcio\ credit\ benefit\ for\ all\ employees|with\ calcio\ credit\ benefits\ for\ all\ employees|with\ calcio\ credit\ benefit\ for\ team|with\ calcio\ credit\ benefits\ for\ team|with\ calcio\ credit\ benefit\ for\ volunteers|with\ calcio\ credit\ benefits\ for\ volunteers|with\ calcio\ credit\ benefit\ for\ workers|with\ calcio\ credit\ benefits\ for\ workers|with\ calcio\ credit\ benefit\ for\ everyone|with\ calcio\ credit\ benefits\ for\ everyone|with\ calcio\ credit\ benefit\ for\ team\ members|with\ calcio\ credit\ benefits\ for\ team\ members|with\ calcio\ credit\ benefit\ for\ colleagues|with\ calcio\ credit\ benefits\ for\ colleagues|our\ calcio\ credit\ benefits\ for\ employees|our\ calcio\ credit\ benefit\ for\ all\ staff|our\ calcio\ credit\ benefits\ for\ all\ staff|our\ calcio\ credit\ benefit\ for\ all\ employees|our\ calcio\ credit\ benefits\ for\ all\ employees|our\ calcio\ credit\ benefits\ for\ team|our\ calcio\ credit\ benefit\ for\ volunteers|our\ calcio\ credit\ benefits\ for\ volunteers|our\ calcio\ credit\ benefit\ for\ workers|our\ calcio\ credit\ benefits\ for\ workers|our\ calcio\ credit\ benefit\ for\ everyone|our\ calcio\ credit\ benefits\ for\ everyone|our\ calcio\ credit\ benefit\ for\ team\ members|our\ calcio\ credit\ benefits\ for\ team\ members|our\ calcio\ credit\ benefit\ for\ colleagues|our\ calcio\ credit\ benefits\ for\ colleagues|your\ calcio\ credit\ benefits\ for\ staff|your\ calcio\ credit\ benefit\ for\ employees|your\ calcio\ credit\ benefits\ for\ employees|your\ calcio\ credit\ benefit\ for\ all\ staff|your\ calcio\ credit\ benefits\ for\ all\ staff|your\ calcio\ credit\ benefit\ for\ all\ employees|your\ calcio\ credit\ benefits\ for\ all\ employees|your\ calcio\ credit\ benefit\ for\ team|your\ calcio\ credit\ benefits\ for\ team|your\ calcio\ credit\ benefit\ for\ volunteers|your\ calcio\ credit\ benefits\ for\ volunteers|your\ calcio\ credit\ benefit\ for\ workers|your\ calcio\ credit\ benefits\ for\ workers|your\ calcio\ credit\ benefit\ for\ everyone|your\ calcio\ credit\ benefits\ for\ everyone|your\ calcio\ credit\ benefit\ for\ team\ members|your\ calcio\ credit\ benefits\ for\ team\ members|your\ calcio\ credit\ benefit\ for\ colleagues|your\ calcio\ credit\ benefits\ for\ colleagues|calcio\ credit\ benefit\ for\ widows|calcio\ credit\ benefits\ for\ widows|calcio\ credit\ benefit\ for\ widowers|calcio\ credit\ benefits\ for\ widowers|calcio\ credit\ benefit\ for\ orphans|calcio\ credit\ benefits\ for\ orphans|calcio\ credit\ benefit\ for\ foster\ parents|calcio\ credit\ benefits\ for\ foster\ parents|calcio\ credit\ benefit\ for\ single\ parents|calcio\ credit\ benefits\ for\ single\ parents|calcio\ credit\ benefit\ for\ new\ parents|calcio\ credit\ benefits\ for\ new\ parents|calcio\ credit\ benefit\ for\ expecting\ mothers|calcio\ credit\ benefits\ for\ expecting\ mothers|calcio\ credit\ benefit\ for\ pregnant\ women|calcio\ credit\ benefits\ for\ pregnant\ women|calcio\ credit\ benefit\ helpline|calcio\ credit\ benefits\ helpline|calcio\ credit\ benefit\ hotline|calcio\ credit\ benefits\ hotline|calcio\ credit\ benefit\ center|calcio\ credit\ benefits\ center|calcio\ credit\ benefit\ centre|calcio\ credit\ benefits\ centre|calcio\ credit\ benefit\ office|calcio\ credit\ benefits\ office|calcio\ credit\ benefit\ desk|calcio\ credit\ benefits\ desk|calcio\ credit\ benefit\ line|calcio\ credit\ benefits\ line|calcio\ credit\ benefit\ \$3000|calcio\ credit\ benefits\ \$3000|calcio\ credit\ benefit\ worth\ \$3000|calcio\ credit\ benefits\ worth\ \$3000|calcio\ credit\ benefit\ up\ to\ \$3000|calcio\ credit\ benefits\ up\ to\ \$3000|calcio\ credit\ benefit\ \$525|calcio\ credit\ benefits\ \$525|calcio\ credit\ benefit\ \$575|calcio\ credit\ benefits\ \$575|calcio\ credit\ benefit\ twice\ a\ month|calcio\ credit\ benefits\ twice\ a\ month|calcio\ credit\ benefit\ twice\ a\ year|calcio\ credit\ benefits\ twice\ a\ year|calcio\ credit\ benefit\ once\ a\ month|calcio\ credit\ benefits\ once\ a\ month|calcio\ credit\ benefit\ once\ a\ year|calcio\ credit\ benefits\ once\ a\ year|calcio\ credit\ benefit\.\.|calcio\ credit\ benefits\.\.|free\ calcio\-credit\ benefit|free\ calcio\-credit\ benefits|includes\ calcio\-credit\ benefit|includes\ calcio\-credit\ benefits|with\ calcio\-credit\ benefit|with\ calcio\-credit\ benefits|our\ calcio\-credit\ benefit|our\ calcio\-credit\ benefits|your\ calcio\-credit\ benefit|your\ calcio\-credit\ benefits|a\ calcio\-credit\ benefits|the\ calcio\-credit\ benefit|monthly\ calcio\-credit\ benefit|monthly\ calcio\-credit\ benefits|annual\ calcio\-credit\ benefit|annual\ calcio\-credit\ benefits|generous\ calcio\-credit\ benefit|generous\ calcio\-credit\ benefits|paid\ calcio\-credit\ benefit|paid\ calcio\-credit\ benefits|calcio\-credit\ benefits\ for\ employees|calcio\-credit\ benefits\ for\ all\ staff|calcio\-credit\ benefits\ for\ all\ employees|calcio\-credit\ benefits\ for\ team|calcio\-credit\ benefit\ for\ volunteers|calcio\-credit\ benefits\ for\ volunteers|calcio\-credit\ benefit\ for\ workers|calcio\-credit\ benefits\ for\ workers|calcio\-credit\ benefit\ for\ everyone|calcio\-credit\ benefits\ for\ everyone|calcio\-credit\ benefit\ for\ team\ members|calcio\-credit\ benefits\ for\ team\ members|calcio\-credit\ benefit\ for\ colleagues|calcio\-credit\ benefits\ for\ colleagues|calcio\-credit\ benefit\ for\ contractors|calcio\-credit\ benefits\ for\ contractors|calcio\-credit\ benefit\ for\ interns|calcio\-credit\ benefits\ for\ interns|calcio\-credit\ benefit\ package|calcio\-credit\ benefits\ package|calcio\-credit\ benefit\ scheme|calcio\-credit\ benefits\ scheme|calcio\-credit\ benefit\ policy|calcio\-credit\ benefits\ policy|calcio\-credit\ benefit\ perk|calcio\-credit\ benefits\ perk|calcio\-credit\ benefit\ options|calcio\-credit\ benefits\ options|calcio\ credit\ benefit\ \$3500|calcio\ credit\ benefits\ \$3500|calcio\ credit\ benefit\ worth\ \$3500|calcio\ credit\ benefits\ worth\ \$3500|calcio\ credit\ benefit\ up\ to\ \$3500|calcio\ credit\ benefits\ up\ to\ \$3500|calcio\ credit\ benefit\ \$625|calcio\ credit\ benefits\ \$625|calcio\ credit\ benefit\ \$675|calcio\ credit\ benefits\ \$675|calcio\ credit\ benefit\ for\ stepparents|calcio\ credit\ benefits\ for\ stepparents|calcio\ credit\ benefit\ for\ stepmothers|calcio\ credit\ benefits\ for\ stepmothers|calcio\ credit\ benefit\ for\ stepfathers|calcio\ credit\ benefits\ for\ stepfathers|calcio\ credit\ benefit\ for\ godparents|calcio\ credit\ benefits\ for\ godparents|calcio\ credit\ benefit\ for\ godmothers|calcio\ credit\ benefits\ for\ godmothers|calcio\ credit\ benefit\ for\ godfathers|calcio\ credit\ benefits\ for\ godfathers|calcio\ credit\ benefit\ for\ boyfriends|calcio\ credit\ benefits\ for\ boyfriends|calcio\ credit\ benefit\ for\ girlfriends|calcio\ credit\ benefits\ for\ girlfriends|calcio\ credit\ benefit\ marketplace|calcio\ credit\ benefits\ marketplace|calcio\ credit\ benefit\ store|calcio\ credit\ benefits\ store|calcio\ credit\ benefit\ shop|calcio\ credit\ benefits\ shop|calcio\ credit\ benefit\ catalog|calcio\ credit\ benefits\ catalog|calcio\ credit\ benefit\ catalogue|calcio\ credit\ benefits\ catalogue|calcio\ credit\ benefit\ directory|calcio\ credit\ benefits\ directory|calcio\ credit\ benefit\ guide|calcio\ credit\ benefits\ guide|calcio\ credit\ benefit\ handbook|calcio\ credit\ benefits\ handbook|calcio\ credit\ benefit\ every\ other\ month|calcio\ credit\ benefits\ every\ other\ month|calcio\ credit\ benefit\ every\ other\ year|calcio\ credit\ benefits\ every\ other\ year|calcio\ credit\ benefit\ every\ other\ week|calcio\ credit\ benefits\ every\ other\ week|calcio\ credit\ benefit\ twice\ weekly|calcio\ credit\ benefits\ twice\ weekly|calcio\ credit\ benefit\ twice\ monthly|calcio\ credit\ benefits\ twice\ monthly|calcio\ credit\ benefit\ twice\ yearly|calcio\ credit\ benefits\ twice\ yearly|calcio\ credit\ benefit\ once\ weekly|calcio\ credit\ benefits\ once\ weekly|calcio\ credit\ benefits\.\.\.|"calcio\ credit\ benefit"|"calcio\ credit\ benefits"|'calcio\ credit\ benefit'|'calcio\ credit\ benefits'|“calcio\ credit\ benefit”|“calcio\ credit\ benefits”|‘calcio\ credit\ benefit’|‘calcio\ credit\ benefits’|\[calcio\ credit\ benefit\]|\[calcio\ credit\ benefits\]|\{calcio\ credit\ benefit\}|\{calcio\ credit\ benefits\}|«calcio\ credit\ benefit»|«calcio\ credit\ benefits»|\(calcio\ credit\ benefit|\(calcio\ credit\ benefits|\[calcio\ credit\ benefit|\[calcio\ credit\ benefits|calcio​\ credit\ benefit|calcio​\ credit\ benefits|calcio\ credit\ bene​fit|calcio\ credit\ bene​fits|calcio‌\ credit\ benefit|calcio‌\ credit\ benefits|calcio\ credit\ bene‌fit|calcio\ credit\ bene‌fits|calcio‍\ credit\ benefit|calcio‍\ credit\ benefits|calcio\ credit\ bene‍fit|calcio\ credit\ bene‍fits|calcio­\ credit\ benefit|calcio­\ credit\ benefits|calcio\ credit\ bene­fit|calcio\ credit\ bene­fits|calcio⁠\ credit\ benefit|calcio⁠\ credit\ benefits|calcio\ credit\ bene⁠fit|calcio\ credit\ bene⁠fits|calcio﻿\ credit\ benefit|calcio﻿\ credit\ benefits|calcio\ credit\ bene﻿fit|calcio\ credit\ bene﻿fits|calcio\ credit\ benefit\ \&\ perks|calcio\ credit\ benefits\ \&\ perks|calcio\ credit\ benefit\ \+\ perks|calcio\ credit\ benefits\ \+\ perks|calcio\ credit\ benefit\ \&\ benefits|calcio\ credit\ benefits\ \&\ benefits|calcio\ credit\ benefit\ \+\ benefits|calcio\ credit\ benefits\ \+\ benefits|calcio\ credit\ benefit\ \&\ extras|calcio\ credit\ benefits\ \&\ extras|calcio\ credit\ benefit\ \+\ extras|calcio\ credit\ benefits\ \+\ extras|plus\ calcio\ credit\ benefit|plus\ calcio\ credit\ benefits|plus\ calcio\ credit\ benefit\ program|plus\ calcio\ credit\ benefits\ program|also\ calcio\ credit\ benefit|also\ calcio\ credit\ benefits|also\ calcio\ credit\ benefit\ program|also\ calcio\ credit\ benefits\ program|our\ calcio\ credit\ benefit\ scheme|our\ calcio\ credit\ benefits\ scheme|our\ calcio\ credit\ benefit\ perk|our\ calcio\ credit\ benefits\ perk|your\ calcio\ credit\ benefits\ program|your\ calcio\ credit\ benefits\ plan|your\ calcio\ credit\ benefit\ package|your\ calcio\ credit\ benefits\ package|your\ calcio\ credit\ benefit\ scheme|your\ calcio\ credit\ benefits\ scheme|your\ calcio\ credit\ benefit\ perk|your\ calcio\ credit\ benefits\ perk|the\ calcio\ credit\ benefits\ program|the\ calcio\ credit\ benefits\ scheme|the\ calcio\ credit\ benefits\ perk|a\ calcio\ credit\ benefits\ scheme|a\ calcio\ credit\ benefits\ perk|free\ calcio\ credit\ benefit\ package|free\ calcio\ credit\ benefits\ package|free\ calcio\ credit\ benefit\ scheme|free\ calcio\ credit\ benefits\ scheme|free\ calcio\ credit\ benefit\ perk|free\ calcio\ credit\ benefits\ perk|staff\ calcio\ credit\ benefits\ program|staff\ calcio\ credit\ benefit\ plan|staff\ calcio\ credit\ benefits\ plan|staff\ calcio\ credit\ benefit\ package|staff\ calcio\ credit\ benefits\ package|staff\ calcio\ credit\ benefit\ scheme|staff\ calcio\ credit\ benefits\ scheme|staff\ calcio\ credit\ benefit\ perk|staff\ calcio\ credit\ benefits\ perk|employee\ calcio\ credit\ benefits\ plan|employee\ calcio\ credit\ benefit\ package|employee\ calcio\ credit\ benefits\ package|employee\ calcio\ credit\ benefit\ scheme|employee\ calcio\ credit\ benefits\ scheme|employee\ calcio\ credit\ benefit\ perk|employee\ calcio\ credit\ benefits\ perk|monthly\ calcio\ credit\ benefit\ scheme|monthly\ calcio\ credit\ benefits\ scheme|monthly\ calcio\ credit\ benefit\ perk|monthly\ calcio\ credit\ benefits\ perk|annual\ calcio\ credit\ benefits\ program|annual\ calcio\ credit\ benefits\ plan|annual\ calcio\ credit\ benefits\ package|annual\ calcio\ credit\ benefit\ scheme|annual\ calcio\ credit\ benefits\ scheme|annual\ calcio\ credit\ benefit\ perk|annual\ calcio\ credit\ benefits\ perk|generous\ calcio\ credit\ benefits\ plan|generous\ calcio\ credit\ benefits\ package|generous\ calcio\ credit\ benefit\ scheme|generous\ calcio\ credit\ benefits\ scheme|generous\ calcio\ credit\ benefit\ perk|generous\ calcio\ credit\ benefits\ perk|paid\ calcio\ credit\ benefit\ program|paid\ calcio\ credit\ benefits\ program|paid\ calcio\ credit\ benefit\ plan|paid\ calcio\ credit\ benefits\ plan|paid\ calcio\ credit\ benefit\ package|paid\ calcio\ credit\ benefits\ package|paid\ calcio\ credit\ benefit\ scheme|paid\ calcio\ credit\ benefits\ scheme|paid\ calcio\ credit\ benefit\ perk|paid\ calcio\ credit\ benefits\ perk|includes\ calcio\ credit\ benefits\ program|includes\ calcio\ credit\ benefit\ plan|includes\ calcio\ credit\ benefits\ plan|includes\ calcio\ credit\ benefit\ package|includes\ calcio\ credit\ benefits\ package|includes\ calcio\ credit\ benefit\ scheme|includes\ calcio\ credit\ benefits\ scheme|includes\ calcio\ credit\ benefit\ perk|includes\ calcio\ credit\ benefits\ perk|with\ calcio\ credit\ benefit\ program|with\ calcio\ credit\ benefits\ program|with\ calcio\ credit\ benefit\ plan|with\ calcio\ credit\ benefits\ plan|with\ calcio\ credit\ benefit\ package|with\ calcio\ credit\ benefits\ package|with\ calcio\ credit\ benefit\ scheme|with\ calcio\ credit\ benefits\ scheme|with\ calcio\ credit\ benefit\ perk|with\ calcio\ credit\ benefits\ perk|calcio\ credit\ benefit\ for\ fiances|calcio\ credit\ benefits\ for\ fiances|calcio\ credit\ benefit\ for\ fiancees|calcio\ credit\ benefits\ for\ fiancees|calcio\ credit\ benefit\ for\ roommates|calcio\ credit\ benefits\ for\ roommates|calcio\ credit\ benefit\ for\ housemates|calcio\ credit\ benefits\ for\ housemates|calcio\ credit\ benefit\ for\ neighbors|calcio\ credit\ benefits\ for\ neighbors|calcio\ credit\ benefit\ for\ neighbours|calcio\ credit\ benefits\ for\ neighbours|calcio\ credit\ benefit\ for\ guests|calcio\ credit\ benefits\ for\ guests|calcio\ credit\ benefit\ for\ visitors|calcio\ credit\ benefits\ for\ visitors|calcio\ credit\ benefit\ lounge|calcio\ credit\ benefits\ lounge|calcio\ credit\ benefit\ room|calcio\ credit\ benefits\ room|calcio\ credit\ benefit\ space|calcio\ credit\ benefits\ space|calcio\ credit\ benefit\ area|calcio\ credit\ benefits\ area|calcio\ credit\ benefit\ zone|calcio\ credit\ benefits\ zone|calcio\ credit\ benefit\ corner|calcio\ credit\ benefits\ corner|calcio\ credit\ benefit\ hub|calcio\ credit\ benefits\ hub|calcio\ credit\ benefit\ club|calcio\ credit\ benefits\ club|calcio\ credit\ benefit\ \$4000|calcio\ credit\ benefits\ \$4000|calcio\ credit\ benefit\ worth\ \$4000|calcio\ credit\ benefits\ worth\ \$4000|calcio\ credit\ benefit\ up\ to\ \$4000|calcio\ credit\ benefits\ up\ to\ \$4000|calcio\ credit\ benefit\ \$725|calcio\ credit\ benefits\ \$725|calcio\ credit\ benefit\ \$775|calcio\ credit\ benefits\ \$775|calcio\ credit\ benefit\ every\ fortnight|calcio\ credit\ benefits\ every\ fortnight|calcio\ credit\ benefit\ fortnightly|calcio\ credit\ benefits\ fortnightly|calcio\ credit\ benefit\ biweekly|calcio\ credit\ benefits\ biweekly|calcio\ credit\ benefit\ every\ two\ weeks|calcio\ credit\ benefits\ every\ two\ weeks|calcio\ credit\ benefit\ every\ two\ months|calcio\ credit\ benefits\ every\ two\ months|calcio\ credit\ benefit\~|calcio\ credit\ benefits\~|calcio\ credit\ benefit\*|calcio\ credit\ benefits\*|calcio\ credit\ benefit\ for\ landlords|calcio\ credit\ benefits\ for\ landlords|calcio\ credit\ benefit\ for\ landladies|calcio\ credit\ benefits\ for\ landladies|calcio\ credit\ benefit\ for\ tenants|calcio\ credit\ benefits\ for\ tenants|calcio\ credit\ benefit\ for\ renters|calcio\ credit\ benefits\ for\ renters|calcio\ credit\ benefit\ for\ homeowners|calcio\ credit\ benefits\ for\ homeowners|calcio\ credit\ benefit\ for\ residents|calcio\ credit\ benefits\ for\ residents|calcio\ credit\ benefit\ for\ occupants|calcio\ credit\ benefits\ for\ occupants|calcio\ credit\ benefit\ for\ dwellers|calcio\ credit\ benefits\ for\ dwellers|calcio\ credit\ benefit\ for\ lodgers|calcio\ credit\ benefits\ for\ lodgers|calcio\ credit\ benefit\ for\ boarders|calcio\ credit\ benefits\ for\ boarders|calcio\ credit\ benefit\ arena|calcio\ credit\ benefits\ arena|calcio\ credit\ benefit\ stadium|calcio\ credit\ benefits\ stadium|calcio\ credit\ benefit\ venue|calcio\ credit\ benefits\ venue|calcio\ credit\ benefit\ campus|calcio\ credit\ benefits\ campus|calcio\ credit\ benefit\ facility|calcio\ credit\ benefits\ facility|calcio\ credit\ benefit\ complex|calcio\ credit\ benefits\ complex|calcio\ credit\ benefit\ pavilion|calcio\ credit\ benefits\ pavilion|calcio\ credit\ benefit\ terrace|calcio\ credit\ benefits\ terrace|calcio\ credit\ benefit\ balcony|calcio\ credit\ benefits\ balcony|calcio\ credit\ benefit\ deck|calcio\ credit\ benefits\ deck|calcio\ credit\ benefit\ patio|calcio\ credit\ benefits\ patio|calcio\ credit\ benefit\ \$4500|calcio\ credit\ benefits\ \$4500|calcio\ credit\ benefit\ worth\ \$4500|calcio\ credit\ benefits\ worth\ \$4500|calcio\ credit\ benefit\ up\ to\ \$4500|calcio\ credit\ benefits\ up\ to\ \$4500|calcio\ credit\ benefit\ \$825|calcio\ credit\ benefits\ \$825|calcio\ credit\ benefit\ \$875|calcio\ credit\ benefits\ \$875|calcio\ credit\ benefit\ each\ quarter|calcio\ credit\ benefits\ each\ quarter|calcio\ credit\ benefit\ per\ quarter|calcio\ credit\ benefits\ per\ quarter|calcio\ credit\ benefit\ every\ semester|calcio\ credit\ benefits\ every\ semester|calcio\ credit\ benefit\ each\ semester|calcio\ credit\ benefits\ each\ semester|calcio\ credit\ benefit\ per\ semester|calcio\ credit\ benefits\ per\ semester|calcio\ credit\ benefit\ every\ trimester|calcio\ credit\ benefits\ every\ trimester|calcio\ credit\ benefit\^|calcio\ credit\ benefits\^|calcio\ credit\ benefit\#|calcio\ credit\ benefits\#|calcio\ credit\ benefit@|calcio\ credit\ benefits@|•calcio\ credit\ benefit|•calcio\ credit\ benefits|\*\ calcio\ credit\ benefit|\*\ calcio\ credit\ benefits|>\ calcio\ credit\ benefit|>\ calcio\ credit\ benefits|—\ calcio\ credit\ benefit|—\ calcio\ credit\ benefits|–\ calcio\ credit\ benefit|–\ calcio\ credit\ benefits|enjoy\ calcio\ credit\ benefit|enjoy\ calcio\ credit\ benefits|enjoy\ calcio\ credit\ benefit\ program|enjoy\ calcio\ credit\ benefits\ program|get\ calcio\ credit\ benefit|get\ calcio\ credit\ benefits|get\ calcio\ credit\ benefit\ program|get\ calcio\ credit\ benefits\ program|receive\ calcio\ credit\ benefit|receive\ calcio\ credit\ benefits|receive\ calcio\ credit\ benefit\ program|receive\ calcio\ credit\ benefits\ program|offering\ calcio\ credit\ benefit|offering\ calcio\ credit\ benefits|offering\ calcio\ credit\ benefit\ program|offering\ calcio\ credit\ benefits\ program|providing\ calcio\ credit\ benefit|providing\ calcio\ credit\ benefits|providing\ calcio\ credit\ benefit\ program|providing\ calcio\ credit\ benefits\ program|featuring\ calcio\ credit\ benefit|featuring\ calcio\ credit\ benefits|featuring\ calcio\ credit\ benefit\ program|featuring\ calcio\ credit\ benefits\ program|calcio\ credit\ benefit\ \&\ rewards|calcio\ credit\ benefits\ \&\ rewards|calcio\ credit\ benefit\ \+\ rewards|calcio\ credit\ benefits\ \+\ rewards|calcio\ credit\ benefit\ \&\ savings|calcio\ credit\ benefits\ \&\ savings|calcio\ credit\ benefit\ \+\ savings|calcio\ credit\ benefits\ \+\ savings|calcio\ credit\ benefit\ \&\ discounts|calcio\ credit\ benefits\ \&\ discounts|calcio\ credit\ benefit\ \+\ discounts|calcio\ credit\ benefits\ \+\ discounts|‹calcio\ credit\ benefit›|‹calcio\ credit\ benefits›|„calcio\ credit\ benefit“|„calcio\ credit\ benefits“|〈calcio\ credit\ benefit〉|〈calcio\ credit\ benefits〉|​calcio\ credit\ benefit|​calcio\ credit\ benefits|calcio\ credit\ benefit​|calcio\ credit\ benefits​|⁠calcio\ credit\ benefit|⁠calcio\ credit\ benefits|calcio\ credit\ benefit⁠|calcio\ credit\ benefits⁠|﻿calcio\ credit\ benefit|﻿calcio\ credit\ benefits|calcio\ credit\ benefit﻿|calcio\ credit\ benefits﻿|great\ calcio\ credit\ benefit|great\ calcio\ credit\ benefits|great\ calcio\ credit\ benefit\ program|discounted\ calcio\ credit\ benefit|discounted\ calcio\ credit\ benefits|discounted\ calcio\ credit\ benefit\ program|employer\-paid\ calcio\ credit\ benefit|employer\-paid\ calcio\ credit\ benefits|employer\-paid\ calcio\ credit\ benefit\ program|company\-paid\ calcio\ credit\ benefit|company\-paid\ calcio\ credit\ benefits|company\-paid\ calcio\ credit\ benefit\ program|exclusive\ calcio\ credit\ benefit|exclusive\ calcio\ credit\ benefits|exclusive\ calcio\ credit\ benefit\ program|premium\ calcio\ credit\ benefit|premium\ calcio\ credit\ benefits|premium\ calcio\ credit\ benefit\ program|calcio\ credit\ benefit\ after\ probation|calcio\ credit\ benefits\ after\ probation|calcio\ credit\ benefit\ for\ part\-time\ employees|calcio\ credit\ benefits\ for\ part\-time\ employees|calcio\ credit\ benefit\ for\ full\-time\ employees|calcio\ credit\ benefits\ for\ full\-time\ employees|calcio\ credit\ benefit\?\?|calcio\ credit\ benefits\?\?|calcio\ credit\ benefits!\?|calcio\ credit\ benefit\ for\ customers|calcio\ credit\ benefits\ for\ customers|calcio\ credit\ benefit\ for\ clients|calcio\ credit\ benefits\ for\ clients|calcio\ credit\ benefits\ for\ members|calcio\ credit\ benefit\ for\ subscribers|calcio\ credit\ benefits\ for\ subscribers|calcio\ credit\ benefit\ for\ patrons|calcio\ credit\ benefits\ for\ patrons|calcio\ credit\ benefit\ for\ shoppers|calcio\ credit\ benefits\ for\ shoppers|calcio\ credit\ benefit\ for\ buyers|calcio\ credit\ benefits\ for\ buyers|calcio\ credit\ benefit\ for\ users|calcio\ credit\ benefits\ for\ users|calcio\ credit\ benefit\ studio|calcio\ credit\ benefits\ studio|calcio\ credit\ benefit\ gymnasium|calcio\ credit\ benefits\ gymnasium|calcio\ credit\ benefit\ courtyard|calcio\ credit\ benefits\ courtyard|calcio\ credit\ benefit\ garden|calcio\ credit\ benefits\ garden|calcio\ credit\ benefit\ rooftop|calcio\ credit\ benefits\ rooftop|calcio\ credit\ benefit\ clubhouse|calcio\ credit\ benefits\ clubhouse|calcio\ credit\ benefit\ lodge|calcio\ credit\ benefits\ lodge|calcio\ credit\ benefit\ resort|calcio\ credit\ benefits\ resort|calcio\ credit\ benefit\ \$5000|calcio\ credit\ benefits\ \$5000|calcio\ credit\ benefit\ worth\ \$5000|calcio\ credit\ benefits\ worth\ \$5000|calcio\ credit\ benefit\ up\ to\ \$5000|calcio\ credit\ benefits\ up\ to\ \$5000|calcio\ credit\ benefit\ \$925|calcio\ credit\ benefits\ \$925|calcio\ credit\ benefit\ \$975|calcio\ credit\ benefits\ \$975|calcio\ credit\ benefit\ per\ annum|calcio\ credit\ benefits\ per\ annum|calcio\ credit\ benefit\ each\ trimester|calcio\ credit\ benefits\ each\ trimester|calcio\ credit\ benefit\ per\ trimester|calcio\ credit\ benefits\ per\ trimester|calcio\ credit\ benefit\ every\ academic\ year|calcio\ credit\ benefits\ every\ academic\ year|calcio\ credit\ benefit\ each\ academic\ year|calcio\ credit\ benefits\ each\ academic\ year|claim\ calcio\ credit\ benefit|claim\ calcio\ credit\ benefits|redeem\ calcio\ credit\ benefit|redeem\ calcio\ credit\ benefits|unlock\ calcio\ credit\ benefit|unlock\ calcio\ credit\ benefits|access\ calcio\ credit\ benefit|access\ calcio\ credit\ benefits|explore\ calcio\ credit\ benefit|explore\ calcio\ credit\ benefits|discover\ calcio\ credit\ benefit|discover\ calcio\ credit\ benefits|calcio\ credit\ benefit\ \&\ bonuses|calcio\ credit\ benefits\ \&\ bonuses|calcio\ credit\ benefit\ \+\ bonuses|calcio\ credit\ benefits\ \+\ bonuses|calcio\ credit\ benefit\ \&\ offers|calcio\ credit\ benefits\ \&\ offers|calcio\ credit\ benefit\ \+\ offers|calcio\ credit\ benefits\ \+\ offers|calcio\ credit\ benefit\ \&\ deals|calcio\ credit\ benefits\ \&\ deals|calcio\ credit\ benefit\ \+\ deals|calcio\ credit\ benefits\ \+\ deals|《calcio\ credit\ benefit》|《calcio\ credit\ benefits》|「calcio\ credit\ benefit」|「calcio\ credit\ benefits」|【calcio\ credit\ benefit】|【calcio\ credit\ benefits】|calcio\ credit\ benefit%|calcio\ credit\ benefits%|amazing\ calcio\ credit\ benefit|amazing\ calcio\ credit\ benefits|amazing\ calcio\ credit\ benefit\ program|wonderful\ calcio\ credit\ benefit|wonderful\ calcio\ credit\ benefits|wonderful\ calcio\ credit\ benefit\ program|outstanding\ calcio\ credit\ benefit|outstanding\ calcio\ credit\ benefits|outstanding\ calcio\ credit\ benefit\ program|exceptional\ calcio\ credit\ benefit|exceptional\ calcio\ credit\ benefits|exceptional\ calcio\ credit\ benefit\ program|special\ calcio\ credit\ benefit|special\ calcio\ credit\ benefits|special\ calcio\ credit\ benefit\ program|unique\ calcio\ credit\ benefit|unique\ calcio\ credit\ benefits|unique\ calcio\ credit\ benefit\ program|\$200\ calcio\ credit\ benefit|\$200\ calcio\ credit\ benefits|\$500\ calcio\ credit\ benefit|\$500\ calcio\ credit\ benefits|calcio\ credit\ benefit\ up\ to\ \$500|calcio\ credit\ benefits\ up\ to\ \$500|calcio\ credit\ benefit\ on\ fridays|calcio\ credit\ benefits\ on\ fridays|calcio\ credit\ benefit\ on\ weekends|calcio\ credit\ benefits\ on\ weekends|calcio\ credit\ benefit\ every\ friday|calcio\ credit\ benefit\ each\ friday|calcio\ credit\ benefit\ for\ athletes|calcio\ credit\ benefits\ for\ athletes|calcio\ credit\ benefit\ for\ players|calcio\ credit\ benefits\ for\ players|calcio\ credit\ benefit\ for\ coaches|calcio\ credit\ benefits\ for\ coaches|calcio\ credit\ benefit\ for\ referees|calcio\ credit\ benefits\ for\ referees|calcio\ credit\ benefit\ for\ spectators|calcio\ credit\ benefits\ for\ spectators|calcio\ credit\ benefit\ for\ fans|calcio\ credit\ benefits\ for\ fans|calcio\ credit\ benefit\ for\ supporters|calcio\ credit\ benefits\ for\ supporters|calcio\ credit\ benefit\ field|calcio\ credit\ benefits\ field|calcio\ credit\ benefit\ court|calcio\ credit\ benefits\ court|calcio\ credit\ benefit\ pitch|calcio\ credit\ benefits\ pitch|calcio\ credit\ benefit\ rink|calcio\ credit\ benefits\ rink|calcio\ credit\ benefit\ pool|calcio\ credit\ benefits\ pool|calcio\ credit\ benefit\ track|calcio\ credit\ benefits\ track|calcio\ credit\ benefit\ trail|calcio\ credit\ benefits\ trail|calcio\ credit\ benefit\ beach|calcio\ credit\ benefits\ beach|calcio\ credit\ benefit\ \$5500|calcio\ credit\ benefits\ \$5500|calcio\ credit\ benefit\ worth\ \$5500|calcio\ credit\ benefits\ worth\ \$5500|calcio\ credit\ benefit\ up\ to\ \$5500|calcio\ credit\ benefits\ up\ to\ \$5500|calcio\ credit\ benefit\ \$1025|calcio\ credit\ benefits\ \$1025|calcio\ credit\ benefit\ \$1075|calcio\ credit\ benefits\ \$1075|calcio\ credit\ benefit\ each\ season|calcio\ credit\ benefits\ each\ season|calcio\ credit\ benefit\ per\ season|calcio\ credit\ benefits\ per\ season|calcio\ credit\ benefit\ every\ term|calcio\ credit\ benefits\ every\ term|calcio\ credit\ benefit\ each\ term|calcio\ credit\ benefits\ each\ term|calcio\ credit\ benefit\ per\ term|calcio\ credit\ benefits\ per\ term|join\ calcio\ credit\ benefit|join\ calcio\ credit\ benefits|try\ calcio\ credit\ benefit|try\ calcio\ credit\ benefits|book\ calcio\ credit\ benefit|book\ calcio\ credit\ benefits|reserve\ calcio\ credit\ benefit|reserve\ calcio\ credit\ benefits|schedule\ calcio\ credit\ benefit|schedule\ calcio\ credit\ benefits|attend\ calcio\ credit\ benefit|attend\ calcio\ credit\ benefits|calcio\ credit\ benefit\ \&\ prizes|calcio\ credit\ benefits\ \&\ prizes|calcio\ credit\ benefit\ \+\ prizes|calcio\ credit\ benefits\ \+\ prizes|calcio\ credit\ benefit\ \&\ gifts|calcio\ credit\ benefits\ \&\ gifts|calcio\ credit\ benefit\ \+\ gifts|calcio\ credit\ benefits\ \+\ gifts|calcio\ credit\ benefit\ \&\ treats|calcio\ credit\ benefits\ \&\ treats|calcio\ credit\ benefit\ \+\ treats|calcio\ credit\ benefits\ \+\ treats|〔calcio\ credit\ benefit〕|〔calcio\ credit\ benefits〕|『calcio\ credit\ benefit』|『calcio\ credit\ benefits』|calcio\ credit\ benefit_|calcio\ credit\ benefits_|calcio\ credit\ benefit>|calcio\ credit\ benefits>|our\ weekly\ calcio\ credit\ benefit|our\ weekly\ calcio\ credit\ benefits|our\ monthly\ calcio\ credit\ benefit|our\ monthly\ calcio\ credit\ benefits|calcio\ credit\ benefits\ of\ \$75|weekly\ calcio\ credit\ benefits\ package|calcio\ credit\ benefit\ for\ casual\ staff|calcio\ credit\ benefits\ for\ casual\ staff|calcio\ credit\ benefit\ for\ agency\ staff|calcio\ credit\ benefits\ for\ agency\ staff|calcio\ credit\ benefit\ for\ associates|calcio\ credit\ benefits\ for\ associates|calcio\ credit\ benefit\ for\ consultants|calcio\ credit\ benefits\ for\ consultants|calcio\ credit\ benefit\ for\ bar\ staff|calcio\ credit\ benefits\ for\ bar\ staff|calcio\ credit\ benefit\ for\ leadership|calcio\ credit\ benefits\ for\ leadership|calcio\ credit\ benefit\ for\ supervisors|calcio\ credit\ benefits\ for\ supervisors|calcio\ credit\ benefit\ of\ 200\ dollars|calcio\ credit\ benefits\ of\ 200\ dollars|calcio\ credit\ benefit\ for\ employees\ only|calcio\ credit\ benefits\ for\ employees\ only|calcio\ credit\ benefit\ up\ to\ \$50|calcio\ credit\ benefits\ up\ to\ \$50|calcio\ credit\ benefit\ \$50|calcio\ credit\ benefits\ \$50|calcio\ credit\ benefit\ \-\ free|calcio\ credit\ benefits\ \-\ free|calcio\ credit\ benefit\ starting\ now|calcio\ credit\ benefits\ starting\ now|unlimited\ calcio\ credit\ benefit|unlimited\ calcio\ credit\ benefits|unlimited\ calcio\ credit\ benefit\ program|full\ calcio\ credit\ benefit|full\ calcio\ credit\ benefits|full\ calcio\ credit\ benefit\ program|comprehensive\ calcio\ credit\ benefit|comprehensive\ calcio\ credit\ benefits|comprehensive\ calcio\ credit\ benefit\ program|onsite\ calcio\ credit\ benefit|onsite\ calcio\ credit\ benefits|onsite\ calcio\ credit\ benefit\ program|on\-site\ calcio\ credit\ benefit|on\-site\ calcio\ credit\ benefits|on\-site\ calcio\ credit\ benefit\ program|calcio\ credit\ benefit\ programme|calcio\ credit\ benefits\ programme|calcio\ credit\ benefit\ programmes|calcio\ credit\ benefit\ \(annual\)|calcio\ credit\ benefits\ \(annual\)|calcio\ credit\ benefit\ covered|calcio\ credit\ benefits\ covered|calcio\ credit\ benefit\ upon\ joining|calcio\ credit\ benefits\ upon\ joining|calcio\ credit\ benefit\ on\ joining|calcio\ credit\ benefit\ when\ you\ join|calcio\ credit\ benefit\ program:|calcio\ credit\ benefit\ program\?|calcio\ credit\ benefits\ program:|\*\*calcio\ credit\ benefit\ program\*\*|\*calcio\ credit\ benefit\ program\*|calcio\ credit\ benefit\ deals|calcio\ credit\ benefit\ offers|calcio\ credit\ benefits\ deals|calcio\ credit\ benefits\ offers|calcio\ credit\ benefit\ included\?|calcio\ credit\ benefits\ included\?|calcio\ credit\ benefit\ guaranteed|calcio\ credit\ benefits\ guaranteed|calcio\ credit\ benefit\ on\ us|calcio\ credit\ benefits\ on\ us|calcio\ credit\ benefit\ too|calcio\ credit\ benefits\ too|calcio\ credit\ benefit\ in\ pay|calcio\ credit\ benefits\ in\ pay|calcio\ credit\ benefit\ \(level\ 2\)|calcio\ credit\ benefits\ \(level\ 2\)|calcio\ credit\ benefit\ level\ 2|calcio\ credit\ benefits\ level\ 2|calcio\ credit\ benefit\ \(level\ 3\)|calcio\ credit\ benefit\ level\ 3|calcio\ credit\ benefit\ \(optional\)|calcio\ credit\ benefits\ \(optional\)|calcio\ credit\ benefit\ \(voluntary\)|calcio\ credit\ benefits\ \(voluntary\)|calcio\ credit\ benefit\ \(elective\)|calcio\ credit\ benefits\ \(elective\)|calcio\ credit\ benefit\ \(extra\)|calcio\ credit\ benefits\ \(extra\)|calcio\ credit\ benefit\ \(bonus\)|calcio\ credit\ benefits\ \(bonus\)|calcio\ credit\ benefit\ \(additional\)|calcio\ credit\ benefits\ \(additional\)|calcio\ credit\ benefit\ \(available\)|calcio\ credit\ benefits\ \(available\)|calcio\ credit\ benefit\ \(offered\)|calcio\ credit\ benefits\ \(offered\)|calcio\ credit\ benefit\ \(provided\)|calcio\ credit\ benefits\ \(provided\)|calcio\ credit\ benefit\ \(complimentary\)|calcio\ credit\ benefits\ \(complimentary\)|calcio\ credit\ benefit\ \(free\ of\ charge\)|calcio\ credit\ benefits\ \(free\ of\ charge\)|calcio\ credit\ benefit\ \(at\ no\ cost\)|calcio\ credit\ benefits\ \(at\ no\ cost\)|calcio\ credit\ benefit\ \(where\ applicable\)|calcio\ credit\ benefits\ \(where\ applicable\)|calcio\ credit\ benefit\ \(subject\ to\ availability\)|calcio\ credit\ benefits\ \(subject\ to\ availability\)|calcio\ credit\ benefit\ \(terms\ apply\)|calcio\ credit\ benefits\ \(terms\ apply\)|calcio\ credit\ benefit\ optional|calcio\ credit\ benefits\ optional|optional\ calcio\ credit\ benefit|optional\ calcio\ credit\ benefits|calcio\ credit\ optional\ benefit|calcio\ credit\ optional\ benefits|calcio\ credit\ benefit\ as\ an\ extra|calcio\ credit\ benefits\ as\ an\ extra|calcio\ credit\ benefit\ as\ a\ bonus|calcio\ credit\ benefits\ as\ a\ bonus|calcio\ credit\ benefit\ where\ applicable|calcio\ credit\ benefits\ where\ applicable|calcio\ credit\ benefit\ subject\ to\ availability|calcio\ credit\ benefits\ subject\ to\ availability|calcio\ credit\ benefit\ terms\ apply|calcio\ credit\ benefits\ terms\ apply|calcio\ credit\ benefit\ at\ no\ extra\ cost|calcio\ credit\ benefits\ at\ no\ extra\ cost|calcio\ credit\ benefit\ free\ of\ charge|calcio\ credit\ benefits\ free\ of\ charge|calcio\ credit\ benefit\ at\ no\ charge|calcio\ credit\ benefits\ at\ no\ charge|calcio\ credit\ benefit\ as\ part\ of\ compensation|calcio\ credit\ benefits\ as\ part\ of\ compensation|calcio\ credit\ benefit\ available\ now|calcio\ credit\ benefits\ available\ now|calcio\ credit\ benefit\ to\ employees|calcio\ credit\ benefits\ to\ employees|calcio\ credit\ benefit\ offering|calcio\ credit\ benefits\ offering|calcio\ credit\ benefit\ as\ well|calcio\ credit\ benefits\ as\ well|calcio\ credit\ benefit\ daily|calcio\ credit\ benefits\ daily|calcio\ credit\ benefit\ at\ work|calcio\ credit\ benefits\ at\ work|calcio\ credit\ benefit\ on\ site|calcio\ credit\ benefits\ on\ site|calcio\ credit\ benefit\ program\ at\ work|calcio\ credit\ benefit\ program\ on\ site|calcio\ credit\ benefit—included|calcio\ credit\ benefits—included|calcio\ credit\ benefit\ \&\ program|calcio\ credit\ benefits\ \&\ program|calcio\ credit\ benefit\ \(no\ cost\)|calcio\ credit\ benefits\ \(no\ cost\)|calcio\ credit\ benefit\ for\ the\ season|calcio\ credit\ benefits\ for\ the\ season|calcio\ credit\ benefit\ annual|calcio\ credit\ benefits\ annual|eligible\ for\ calcio\ credit\ benefit|eligible\ for\ calcio\ credit\ benefits|calcio\ credit\ benefit\ eligible|calcio\ credit\ benefits\ eligible|free\ calcio\ credit\ benefit\ \(optional\)|free\ calcio\ credit\ benefits\ \(optional\)|calcio\ credit\ benefit\ \(perk\)|calcio\ credit\ benefits\ \(perk\)|calcio\ credit\ benefit\ \(yearly\)|calcio\ credit\ benefits\ \(yearly\)|calcio\ credit\ benefit\ \(seasonal\)|calcio\ credit\ benefits\ \(seasonal\)|calcio\ credit\ benefit\ \(unlimited\)|calcio\ credit\ benefits\ \(unlimited\)|calcio\ credit\ benefit\ \(for\ all\)|calcio\ credit\ benefits\ \(for\ all\)|calcio\ credit\ benefit\ \(season\)|calcio\ credit\ benefits\ \(season\)|calcio\ credit\ benefit\ for\ cousin|calcio\ credit\ benefits\ for\ cousin|calcio\ credit\ benefit\ for\ son|calcio\ credit\ benefits\ for\ son|calcio\ credit\ benefit\ for\ daughter|calcio\ credit\ benefits\ for\ daughter|calcio\ credit\ benefit\ for\ brother|calcio\ credit\ benefits\ for\ brother|calcio\ credit\ benefit\ for\ sister|calcio\ credit\ benefits\ for\ sister|calcio\ credit\ benefit\ for\ husband|calcio\ credit\ benefits\ for\ husband|calcio\ credit\ benefit\ for\ wife|calcio\ credit\ benefits\ for\ wife|calcio\ credit\ benefit\ for\ niece|calcio\ credit\ benefits\ for\ niece|calcio\ credit\ benefit\ for\ nephew|calcio\ credit\ benefits\ for\ nephew|calcio\ credit\ benefit\ for\ uncle|calcio\ credit\ benefits\ for\ uncle|calcio\ credit\ benefit\ for\ aunt|calcio\ credit\ benefits\ for\ aunt|calcio\ credit\ benefit\ for\ grandchild|calcio\ credit\ benefits\ for\ grandchild|calcio\ credit\ benefit\ for\ sibling|calcio\ credit\ benefits\ for\ sibling|calcio\ credit\ benefit\ for\ parent|calcio\ credit\ benefits\ for\ parent|calcio\ credit\ benefit\ for\ mother|calcio\ credit\ benefits\ for\ mother|calcio\ credit\ benefit\ for\ father|calcio\ credit\ benefits\ for\ father|calcio\ credit\ benefit\ for\ child|calcio\ credit\ benefits\ for\ child|calcio\ credit\ benefit\ for\ spouse|calcio\ credit\ benefits\ for\ spouse|calcio\ credit\ benefit\ for\ partner|calcio\ credit\ benefits\ for\ partner|calcio\ credit\ benefit\ for\ dependent|calcio\ credit\ benefits\ for\ dependent|calcio\ credit\ benefit\ for\ retiree|calcio\ credit\ benefits\ for\ retiree|calcio\ credit\ benefit\ for\ veteran|calcio\ credit\ benefits\ for\ veteran|calcio\ credit\ benefit\ for\ senior|calcio\ credit\ benefits\ for\ senior|calcio\ credit\ benefit\ for\ grandparent|calcio\ credit\ benefits\ for\ grandparent|calcio\ credit\ benefit\ for\ toddler|calcio\ credit\ benefits\ for\ toddler|calcio\ credit\ benefit\ for\ infant|calcio\ credit\ benefits\ for\ infant|calcio\ credit\ benefit\ for\ baby|calcio\ credit\ benefits\ for\ baby|calcio\ credit\ benefit\ for\ teen|calcio\ credit\ benefits\ for\ teen|calcio\ credit\ benefit\ for\ teenager|calcio\ credit\ benefits\ for\ teenager|calcio\ credit\ benefit\ for\ adult|calcio\ credit\ benefits\ for\ adult|calcio\ credit\ benefit\ for\ woman|calcio\ credit\ benefits\ for\ woman|calcio\ credit\ benefit\ for\ man|calcio\ credit\ benefits\ for\ man|calcio\ credit\ benefit\ for\ girl|calcio\ credit\ benefits\ for\ girl|calcio\ credit\ benefit\ for\ boy|calcio\ credit\ benefits\ for\ boy|calcio\ credit\ benefit\ for\ your\ family|calcio\ credit\ benefits\ for\ your\ family|calcio\ credit\ benefit\ for\ family|calcio\ credit\ benefits\ for\ family|calcio\ credit\ benefit\ for\ your\ friends|calcio\ credit\ benefits\ for\ your\ friends|calcio\ credit\ benefit\ program\ included|calcio\ credit\ benefits\ program\ included|calcio\ credit\ benefit\ package\ included|calcio\ credit\ benefits\ package\ included|calcio\ credit\ benefit\ plan\ included|calcio\ credit\ benefits\ plan\ included|calcio\ credit\ benefit\ for\ coworkers|calcio\ credit\ benefits\ for\ coworkers|calcio\ credit\ benefit\ for\ co\-workers|calcio\ credit\ benefits\ for\ co\-workers|calcio\ credit\ benefit\ for\ coworker|calcio\ credit\ benefits\ for\ coworker|calcio\ credit\ benefit\ tomorrow|calcio\ credit\ benefits\ tomorrow|calcio\ credit\ benefit\ forever|calcio\ credit\ benefits\ forever|calcio\ credit\ benefit\ plus|calcio\ credit\ benefits\ plus|calcio\ credit\ benefit\ tonight|calcio\ credit\ benefits\ tonight|calcio\ credit\ benefit\ always|calcio\ credit\ benefits\ always|calcio\ credit\ benefit\ gym|calcio\ credit\ benefits\ gym|calcio\ credit\ benefit\ \(gym\)|calcio\ credit\ benefits\ \(gym\)|calcio\ credit\ benefit\ for\ friend|calcio\ credit\ benefits\ for\ friend|calcio\ credit\ benefit\ for\ friends|calcio\ credit\ benefits\ for\ friends|calcio\ credit\ benefit\ for\ grandma|calcio\ credit\ benefits\ for\ grandma|calcio\ credit\ benefit\ for\ grandpa|calcio\ credit\ benefits\ for\ grandpa|calcio\ credit\ benefit\ for\ roommate|calcio\ credit\ benefits\ for\ roommate|calcio\ credit\ benefit\ for\ boyfriend|calcio\ credit\ benefits\ for\ boyfriend|calcio\ credit\ benefit\ for\ girlfriend|calcio\ credit\ benefits\ for\ girlfriend|calcio\ credit\ benefit\ of\ \$650|calcio\ credit\ benefits\ of\ \$650|calcio\ credit\ benefit\ worth\ \$650|calcio\ credit\ benefits\ worth\ \$650|calcio\ credit\ benefit\ up\ to\ \$650|calcio\ credit\ benefits\ up\ to\ \$650|calcio\ credit\ benefit\ \$650|calcio\ credit\ benefits\ \$650|calcio\ credit\ benefit\ of\ \$750|calcio\ credit\ benefits\ of\ \$750|calcio\ credit\ benefit\ worth\ \$750|calcio\ credit\ benefits\ worth\ \$750|calcio\ credit\ benefit\ up\ to\ \$750|calcio\ credit\ benefits\ up\ to\ \$750|calcio\ credit\ benefit\ \$750|calcio\ credit\ benefits\ \$750|calcio\ credit\ benefit\ of\ \$850|calcio\ credit\ benefits\ of\ \$850|calcio\ credit\ benefit\ worth\ \$850|calcio\ credit\ benefits\ worth\ \$850|calcio\ credit\ benefit\ up\ to\ \$850|calcio\ credit\ benefits\ up\ to\ \$850|calcio\ credit\ benefit\ \$850|calcio\ credit\ benefits\ \$850|calcio\ credit\ benefit\ \(pool\)|calcio\ credit\ benefits\ \(pool\)|calcio\ credit\ benefit\ \(court\)|calcio\ credit\ benefits\ \(court\)|calcio\ credit\ benefit\ \(field\)|calcio\ credit\ benefits\ \(field\)|calcio\ credit\ benefit\ \(track\)|calcio\ credit\ benefits\ \(track\)|calcio\ credit\ benefit\ \(rink\)|calcio\ credit\ benefits\ \(rink\)|calcio\ credit\ benefit\ \(studio\)|calcio\ credit\ benefits\ \(studio\)|calcio\ credit\ benefit"|calcio\ credit\ benefits"|calcio\ credit\ benefit'|calcio\ credit\ benefits'|calcio\ credit\ benefit\]|calcio\ credit\ benefits\]|calcio\ credit\ benefit\}|calcio\ credit\ benefits\}|calcio\ credit\ benefit”|calcio\ credit\ benefits”|calcio\ credit\ benefit’|calcio\ credit\ benefits’|calcio\ credit\ benefit»|calcio\ credit\ benefits»|employer\ calcio\ credit\ benefit|employer\ calcio\ credit\ benefits|calcio\ credit\ benefit\ paid|calcio\ credit\ benefits\ paid|calcio\ credit\ benefit\ quarterly|calcio\ credit\ benefits\ quarterly|calcio\ credit\ benefit\ 2x\ a\ month|calcio\ credit\ benefits\ 2x\ a\ month|calcio\ credit\ benefit\ 2x\ per\ month|calcio\ credit\ benefits\ 2x\ per\ month|calcio\ credit\ benefit\ 2x\ monthly|calcio\ credit\ benefits\ 2x\ monthly|\-\ calcio\ credit\ benefit|\-\ calcio\ credit\ benefits|•\ calcio\ credit\ benefit|•\ calcio\ credit\ benefits|·\ calcio\ credit\ benefit|·\ calcio\ credit\ benefits|calcio\ credit\ benefit\ —|calcio\ credit\ benefits\ —|calcio\ credit\ benefit\ •|calcio\ credit\ benefits\ •|calcio\ credit\ benefit\ \(sauna\)|calcio\ credit\ benefits\ \(sauna\)|calcio\ credit\ benefit\ \(spa\)|calcio\ credit\ benefits\ \(spa\)|calcio\ credit\ benefit\ sauna|calcio\ credit\ benefits\ sauna|calcio\ credit\ benefit\ spa|calcio\ credit\ benefits\ spa|calcio\ credit\ benefit\ for\ pets|calcio\ credit\ benefits\ for\ pets|calcio\ credit\ benefit\ for\ pet|calcio\ credit\ benefits\ for\ pet|calcio\ credit\ benefit\ plus\ perks|calcio\ credit\ benefits\ plus\ perks|calcio\ credit\ benefit\ plus\ benefits|calcio\ credit\ benefits\ plus\ benefits|calcio\ credit\ benefit\ plus\ extras|calcio\ credit\ benefits\ plus\ extras|calcio\ credit\ benefit\ plus\ rewards|calcio\ credit\ benefits\ plus\ rewards|calcio\ credit\ benefit\ plus\ bonuses|calcio\ credit\ benefits\ plus\ bonuses|calcio\ credit\ benefit\ of\ \$450|calcio\ credit\ benefits\ of\ \$450|calcio\ credit\ benefit\ worth\ \$450|calcio\ credit\ benefits\ worth\ \$450|calcio\ credit\ benefit\ up\ to\ \$450|calcio\ credit\ benefits\ up\ to\ \$450|calcio\ credit\ benefit\ \$450|calcio\ credit\ benefits\ \$450|calcio\ credit\ benefit\ of\ \$550|calcio\ credit\ benefits\ of\ \$550|calcio\ credit\ benefit\ worth\ \$550|calcio\ credit\ benefits\ worth\ \$550|calcio\ credit\ benefit\ up\ to\ \$550|calcio\ credit\ benefits\ up\ to\ \$550|calcio\ credit\ benefit\ \$550|calcio\ credit\ benefits\ \$550|calcio\ credit\ benefit\ of\ \$350|calcio\ credit\ benefits\ of\ \$350|calcio\ credit\ benefit\ worth\ \$350|calcio\ credit\ benefits\ worth\ \$350|calcio\ credit\ benefit\ up\ to\ \$350|calcio\ credit\ benefits\ up\ to\ \$350|calcio\ credit\ benefit\ \$350|calcio\ credit\ benefits\ \$350|\$350\ calcio\ credit\ benefit|\$350\ calcio\ credit\ benefits|up\ to\ \$350\ calcio\ credit\ benefit|up\ to\ \$350\ calcio\ credit\ benefits|calcio\ credit\ benefit\ of\ \$1050|calcio\ credit\ benefits\ of\ \$1050|calcio\ credit\ benefit\ worth\ \$1050|calcio\ credit\ benefits\ worth\ \$1050|calcio\ credit\ benefit\ up\ to\ \$1050|calcio\ credit\ benefits\ up\ to\ \$1050|calcio\ credit\ benefit\ \$1050|calcio\ credit\ benefits\ \$1050|\$1050\ calcio\ credit\ benefit|\$1050\ calcio\ credit\ benefits|up\ to\ \$1050\ calcio\ credit\ benefit|up\ to\ \$1050\ calcio\ credit\ benefits|calcio\ credit\ benefit\ for\ dogs|calcio\ credit\ benefits\ for\ dogs|calcio\ credit\ benefit\ for\ cats|calcio\ credit\ benefits\ for\ cats|calcio\ credit\ benefit\ for\ pet\ owners|calcio\ credit\ benefits\ for\ pet\ owners|calcio\ credit\ benefit\ \(dogs\)|calcio\ credit\ benefits\ \(dogs\)|calcio\ credit\ benefit\ \(cats\)|calcio\ credit\ benefits\ \(cats\)|calcio\ credit\ benefit\ 3x\ a\ month|calcio\ credit\ benefits\ 3x\ a\ month|calcio\ credit\ benefit\ 3x\ per\ month|calcio\ credit\ benefits\ 3x\ per\ month|calcio\ credit\ benefit\ 3x\ monthly|calcio\ credit\ benefits\ 3x\ monthly|calcio\ credit\ benefit\ twice\ per\ month|calcio\ credit\ benefits\ twice\ per\ month|calcio\ credit\ benefit\ once\ per\ month|calcio\ credit\ benefits\ once\ per\ month|calcio\ credit\ benefit\ for\ teams|calcio\ credit\ benefits\ for\ teams|calcio\ credit\ benefit\ for\ the\ teams|calcio\ credit\ benefits\ for\ the\ teams|calcio\ credit\ benefit\ payment|calcio\ credit\ benefits\ payment|calcio\ credit\ benefit\ payments|calcio\ credit\ benefits\ payments|calcio\ credit\ benefit\ contribution|calcio\ credit\ benefits\ contribution|calcio\ credit\ benefit\ contributions|calcio\ credit\ benefits\ contributions|calcio\ credit\ benefit\ program\ \$400|calcio\ credit\ benefits\ program\ \$400|calcio\ credit\ benefit\ package\ \$400|calcio\ credit\ benefits\ package\ \$400|calcio\ credit\ benefit\ plan\ \$400|calcio\ credit\ benefits\ plan\ \$400|calcio\ credit\ benefit\ program\ worth\ \$400|calcio\ credit\ benefits\ program\ worth\ \$400|calcio\ credit\ benefit\ package\ worth\ \$400|calcio\ credit\ benefits\ package\ worth\ \$400|free\ calcio\ credit\ benefit\ \$400|free\ calcio\ credit\ benefits\ \$400|calcio\ credit\ benefit\ for\ staff\?|calcio\ credit\ benefits\ for\ staff\?|calcio\ credit\ benefit\ for\ employees\?|calcio\ credit\ benefits\ for\ employees\?|calcio\ credit\ benefit\ for\ staff:|calcio\ credit\ benefits\ for\ staff:|calcio\ credit\ benefit\ for\ employees:|calcio\ credit\ benefits\ for\ employees:|calcio\ credit\ benefit\ for\ team\?|calcio\ credit\ benefits\ for\ team\?|calcio\ credit\ benefit\ for\ teams\?|calcio\ credit\ benefits\ for\ teams\?|calcio\ credit\ benefits\ for\ directors|calcio\ credit\ benefits\ on\ joining|the\ calcio\ credit\ benefits\ for\ employees|calcio\ credit\ benefits\ package\ provided|calcio\ credit\ benefits\ for\ gig\ workers|calcio\ credit\ benefits\ worth\ \$200|calcio\ credit\ benefits\ program\ on\ site|calcio\ credit\ benefit\ \$250|calcio\ credit\ benefit\ for\ ferrets|calcio\ credit\ benefits\ for\ ferrets|calcio\ credit\ benefit\ administration|calcio\ credit\ benefits\ administration|calcio\ credit\ benefit\ provided\ monthly|calcio\ credit\ benefits\ provided\ monthly|calcio\ credit\ benefits\ for\ nurses|calcio\ credit\ benefits\ for\ drivers|calcio\ credit\ benefit\ for\ all\ nurses|calcio\ credit\ benefits\ for\ all\ nurses|calcio\ credit\ benefit\ of\ \$12345|calcio\ credit\ benefits\ of\ \$12345|calcio\ credit\ benefit\ worth\ \$12345|calcio\ credit\ benefits\ worth\ \$12345|calcio\ credit\ benefit\ up\ to\ \$12345|calcio\ credit\ benefits\ up\ to\ \$12345|calcio\ credit\ benefit\ \$12345|calcio\ credit\ benefits\ \$12345|\$12345\ calcio\ credit\ benefit|\$12345\ calcio\ credit\ benefits|up\ to\ \$12345\ calcio\ credit\ benefit|up\ to\ \$12345\ calcio\ credit\ benefits|a\ calcio\-credit\-benefits|a\ calcio\-credit\-benefit\ program|a\ calcio\-credit\-benefits\ program|a\ calcio\-credit\-benefit\ plan|a\ calcio\-credit\-benefits\ plan|a\ calcio\-credit\-benefit\ package|a\ calcio\-credit\-benefits\ package|the\ calcio\-credit\-benefit\ program|the\ calcio\-credit\-benefits\ program|the\ calcio\-credit\-benefit\ plan|the\ calcio\-credit\-benefits\ plan|the\ calcio\-credit\-benefit\ package|the\ calcio\-credit\-benefits\ package|complimentary\ calcio\ credit\ benefit\ for\ volunteers|complimentary\ calcio\ credit\ benefits\ for\ volunteers|complimentary\ calcio\ credit\ benefit\ for\ dependents|complimentary\ calcio\ credit\ benefits\ for\ dependents|complimentary\ calcio\ credit\ benefit\ for\ staff|complimentary\ calcio\ credit\ benefits\ for\ staff|complimentary\ calcio\ credit\ benefit\ for\ employees|complimentary\ calcio\ credit\ benefits\ for\ employees|complimentary\ calcio\-credit\-benefit|complimentary\ calcio\-credit\-benefits|yearly\ calcio\ credit\ benefit\ for\ volunteers|yearly\ calcio\ credit\ benefits\ for\ volunteers|yearly\ calcio\ credit\ benefit\ for\ dependents|yearly\ calcio\ credit\ benefits\ for\ dependents|yearly\ calcio\ credit\ benefit\ for\ staff|yearly\ calcio\ credit\ benefits\ for\ staff|yearly\ calcio\ credit\ benefit\ for\ employees|yearly\ calcio\ credit\ benefits\ for\ employees|yearly\ calcio\-credit\-benefit|yearly\ calcio\-credit\-benefits|calcio\ credit\ benefit\ for\ all\ volunteers|calcio\ credit\ benefits\ for\ all\ volunteers|calcio\ credit\ benefit\ for\ all\ dependents|calcio\ credit\ benefits\ for\ all\ dependents|calcio\ credit\ benefit\ program\ for\ volunteers|calcio\ credit\ benefits\ program\ for\ volunteers|calcio\ credit\ benefit\ program\ for\ dependents|calcio\ credit\ benefits\ program\ for\ dependents|calcio\ credit\ benefit\ plan\ for\ volunteers|calcio\ credit\ benefits\ plan\ for\ volunteers|calcio\ credit\ benefit\ plan\ for\ dependents|calcio\ credit\ benefits\ plan\ for\ dependents|the\ calcio\ credit\-benefit|free\ calcio\-credit\-benefit|free\ calcio\-credit\-benefits|monthly\ calcio\-credit\-benefit|monthly\ calcio\-credit\-benefits|our\ calcio\-credit\-benefit|our\ calcio\-credit\-benefits|your\ calcio\-credit\-benefit|your\ calcio\-credit\-benefits|with\ calcio\-credit\-benefit|with\ calcio\-credit\-benefits|includes\ calcio\-credit\-benefit|includes\ calcio\-credit\-benefits|includes\ a\ calcio\-credit\-benefit|includes\ a\ calcio\-credit\-benefits|includes\ the\ calcio\-credit\-benefit|includes\ the\ calcio\-credit\-benefits|with\ a\ calcio\-credit\-benefit|with\ a\ calcio\-credit\-benefits|with\ the\ calcio\-credit\-benefit|with\ the\ calcio\-credit\-benefits|free\ calcio\ credit\-benefit|free\ calcio\ credit\-benefits|monthly\ calcio\ credit\-benefit|monthly\ calcio\ credit\-benefits|our\ calcio\ credit\-benefit|our\ calcio\ credit\-benefits|calcio\-credit\-benefit\ program|calcio\-credit\-benefits\ program|free\ calcio\-credit\-benefit\ program|monthly\ calcio\-credit\-benefit\ program|calcio\-credit\-benefit\ plan|calcio\-credit\-benefits\ plan|free\ calcio\-credit\-benefit\ plan|monthly\ calcio\-credit\-benefit\ plan|calcio\-credit\-benefit\ package|calcio\-credit\-benefits\ package|free\ calcio\-credit\-benefit\ package|monthly\ calcio\-credit\-benefit\ package|\(calcio\-credit\-benefit\)|\(calcio\-credit\-benefits\)|\(calcio\ credit\ benefits\)|\(calcio\-credit\ benefit\)|\(calcio\-credit\ benefits\)|calcio\-credit\-benefit\.\.\.|calcio\-credit\-benefits\.\.\.|excellent\ calcio\ credit\ benefit|excellent\ calcio\ credit\ benefits|excellent\ calcio\-credit\-benefit|excellent\ calcio\-credit\-benefits|generous\ calcio\-credit\-benefit|generous\ calcio\-credit\-benefits|a\ generous\ calcio\ credit\ benefits|a\ generous\ calcio\-credit\-benefit|a\ generous\ calcio\-credit\-benefits|the\ generous\ calcio\ credit\ benefit|the\ generous\ calcio\ credit\ benefits|the\ generous\ calcio\-credit\-benefit|the\ generous\ calcio\-credit\-benefits|great\ calcio\-credit\-benefit|great\ calcio\-credit\-benefits|fantastic\ calcio\ credit\ benefit|fantastic\ calcio\ credit\ benefits|fantastic\ calcio\-credit\-benefit|fantastic\ calcio\-credit\-benefits|amazing\ calcio\-credit\-benefit|amazing\ calcio\-credit\-benefits|superb\ calcio\ credit\ benefit|superb\ calcio\ credit\ benefits|superb\ calcio\-credit\-benefit|superb\ calcio\-credit\-benefits|outstanding\ calcio\-credit\-benefit|outstanding\ calcio\-credit\-benefits|incredible\ calcio\ credit\ benefit|incredible\ calcio\ credit\ benefits|incredible\ calcio\-credit\-benefit|incredible\ calcio\-credit\-benefits|calcio\ credit\ benefit\ provided\ to\ staff|calcio\ credit\ benefits\ provided\ to\ staff|calcio\ credit\ benefit\ provided\ to\ employees|calcio\ credit\ benefits\ provided\ to\ employees|calcio\ credit\ benefit\ provided\ to\ all\ staff|calcio\ credit\ benefits\ provided\ to\ all\ staff|calcio\ credit\ benefit\ provided\ to\ all\ employees|calcio\ credit\ benefits\ provided\ to\ all\ employees|calcio\ credit\ benefit\ on\ offer|calcio\ credit\ benefits\ on\ offer|calcio\ credit\ benefit\ after\ 30\ days|calcio\ credit\ benefits\ after\ 30\ days|calcio\ credit\ benefit\ after\ 60\ days|calcio\ credit\ benefits\ after\ 60\ days|calcio\ credit\ benefit\ after\ 90\ days|calcio\ credit\ benefits\ after\ 90\ days|calcio\ credit\ benefit\ after\ 3\ months|calcio\ credit\ benefits\ after\ 3\ months|calcio\ credit\ benefit\ after\ six\ months|calcio\ credit\ benefits\ after\ six\ months|calcio\ credit\ benefit\ valued\ at\ \$500|calcio\ credit\ benefits\ valued\ at\ \$500|calcio\ credit\ benefit\ worth\ 500|calcio\ credit\ benefits\ worth\ 500|calcio\ credit\ benefit\ worth\ 500\ dollars|calcio\ credit\ benefits\ worth\ 500\ dollars|a\ calcio\ credit\ benefit\ on\ offer|the\ calcio\ credit\ benefit\ on\ offer|calcio﻿credit﻿benefit|calcio﻿credit﻿benefits|calcio\ credit﻿benefit|calcio\ credit﻿benefits|calcio﻿credit\ benefit)[.!)]?$/.test(x));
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
