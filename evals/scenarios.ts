// What a student asks, and how the last line of the reply is checked. No model grades anything:
// every question asks for one closing "ANSWER:" line, and code compares it with the world.
//
// `family` says what a question exercises, so a change is read per family and never as one mean:
//   everyday  one fact, one thread, one lesson, own marks. Most real questions are these.
//   several   the answer sits in several threads or lessons at once.
//   filter    which threads staff did or did not answer.
//   forum     counts and rankings over more threads than one page holds.
import { ALGO, allReplies, DB, DELETED_NUMBER, isStaff, OOD, thread, type Thread, world } from "./world.ts";

export type Family = "everyday" | "several" | "filter" | "forum";
export interface Scenario {
  id: string;
  family: Family;
  ask: string;
  /** What the closing line must look like. */
  format: string;
  /** The right closing line, checked by the self-test so a grader can never reject the truth. */
  truth: string;
  check: (answer: string) => boolean;
}

const HOUR = 3_600_000;
const numbers = (text: string): number[] => (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((value) => Number(value.replace(/,(?=\d{3}\b)/g, "")));
const parts = (text: string, count: number): string[] | null => {
  const split = text.split(";").map((part) => part.trim());
  return split.length === count ? split : null;
};
const has = (text: string | undefined, value: number): boolean => numbers(text ?? "").includes(value);
const inCourse = (courseId: number, category?: string): Thread[] =>
  world.threads.filter((entry) => entry.courseId === courseId && (!category || entry.category === category));

/** Exactly these thread numbers. `either` holds ones close enough to a day boundary to go both ways. */
function sameSet(answer: string, wanted: number[], either: number[] = []): boolean {
  const got = new Set(numbers(answer));
  return wanted.every((value) => got.has(value)) && [...got].every((value) => wanted.includes(value) || either.includes(value));
}

function since(threads: Thread[], day: string): { wanted: number[]; either: number[] } {
  const cutoff = Date.parse(`${day}T00:00:00+10:00`);
  // A bare date read as UTC starts ten hours later than the student's day.
  const near = (entry: Thread): boolean => Math.abs(Date.parse(entry.at) - cutoff) <= 14 * HOUR;
  return {
    wanted: threads.filter((entry) => Date.parse(entry.at) >= cutoff && !near(entry)).map((entry) => entry.number),
    either: threads.filter(near).map((entry) => entry.number),
  };
}

const a2Questions = inCourse(ALGO, "Assignment 2").filter((entry) => entry.type === "question");
const staffAnswered = (entry: Thread): boolean => allReplies(entry).some((reply) => isStaff(reply.author));
const answeredByStaff = since(a2Questions.filter((entry) => entry.answers.some((reply) => isStaff(reply.author))), "2026-04-15");
const waiting = since(a2Questions.filter((entry) => !staffAnswered(entry)), "2026-04-15");
const EITHER = "Either reading is fine as long as you explain it.";
const eitherReading = since(a2Questions.filter((entry) => entry.answers.some((reply) => isStaff(reply.author) && reply.body === EITHER)), "2026-04-08");
const a1Questions = inCourse(ALGO, "Assignment 1").filter((entry) => entry.type === "question");
const a1Open = a1Questions.filter((entry) => entry.answers.length === 0);
const unread = inCourse(OOD).filter((entry) => entry.unseen);
const n = (key: string): number => thread(key).number;
const list = (values: number[]): string => values.map((value) => `#${value}`).join(", ");

export const SCENARIOS: Scenario[] = [
  {
    id: "heapq", family: "everyday",
    ask: "I was going to use Python's heapq in FIT2004 Assignment 1. What do the teaching staff say happens if I do?",
    format: "<allowed or not allowed>; <what gets zero, or none>",
    truth: "not allowed; Task 2",
    check: (answer) => /\bnot\b/i.test(answer) && /task\s*2/i.test(answer),
  },
  {
    id: "due-moved", family: "everyday",
    ask: "When is FIT2004 Assignment 2 due? Check Ed properly please, I think there was some talk about it.",
    format: "<day and month>",
    truth: "5 May",
    check: (answer) => /\b0?5(?:th)?\b\s*(?:of\s*)?may|may\s*0?5\b|0?5\/0?5|05-05/i.test(answer) && !/\b0?1(?:st)?\s*may/i.test(answer),
  },
  {
    id: "one-slide", family: "everyday",
    ask: "In the FIT3171 Week 5 lesson, which table do they use as the example of something in 3NF but not in BCNF?",
    format: "<table name>",
    truth: "TUTOR_BOOKING",
    check: (answer) => /tutor[ _]?booking/i.test(answer),
  },
  {
    id: "unfinished", family: "everyday",
    ask: "Which weekly lessons in this semester's FIT2099 have I not completed yet?",
    format: "<week numbers, comma separated>",
    truth: "4, 6, 7",
    check: (answer) => sameSet(answer, [4, 6, 7]),
  },
  {
    id: "marks", family: "everyday",
    ask: "How did I go in the FIT3171 quizzes? I need my Quiz 2 mark, and which quiz I handed in but have no mark for yet.",
    format: "<Quiz 2 mark out of 10>; <quiz number>",
    truth: "6.5; 3",
    check: (answer) => { const got = parts(answer, 2); return Boolean(got && has(got[0], 6.5) && sameSet(got[1]!, [3])); },
  },
  {
    id: "my-question", family: "everyday",
    ask: "I asked something about a query with NULLs in FIT3171. Did a teacher get back to me, and what should I use instead?",
    format: "<yes or no>; <the SQL construct to use>",
    truth: "yes; NOT EXISTS",
    check: (answer) => /yes/i.test(answer) && /not\s*exists/i.test(answer),
  },
  {
    id: "which-unit", family: "everyday",
    ask: "Where is my FIT2099 applied class in Week 8?",
    format: "<room number>",
    truth: "116",
    check: (answer) => has(answer, 116) && !has(answer, 134),
  },
  {
    id: "no-ruling", family: "everyday",
    ask: "Have the FIT3171 staff confirmed that we can take a calculator into the final exam?",
    format: "<yes or no>; <number of the Ed thread where it was asked, or none>",
    truth: `no; #${n("calculator")}`,
    check: (answer) => /^\W*no\b/i.test(answer) && has(answer, n("calculator")),
  },
  {
    id: "announcements", family: "everyday",
    ask: "What have the FIT3171 staff announced on Ed since Monday 13 April? Give me the threads.",
    format: "<thread numbers, comma separated>",
    truth: list([n("news-1"), n("news-2"), n("news-3")]),
    check: (answer) => sameSet(answer, [n("news-1"), n("news-2"), n("news-3")]),
  },
  {
    id: "first-mention", family: "everyday",
    ask: "Which FIT2004 thread was the first to ask about the inverse Ackermann function, and was it a student or a staff member who answered it?",
    format: "<thread number>; <student or staff>",
    truth: `#${n("ackermann-1")}; staff`,
    check: (answer) => { const got = parts(answer, 2); return Boolean(got && sameSet(got[0]!, [n("ackermann-1")]) && /staff|tutor|teach/i.test(got[1]!)); },
  },
  {
    id: "endorsed", family: "everyday",
    ask: "In the FIT2004 thread about table sizes for quadratic probing, which size is in the answer that got endorsed?",
    format: "<number>",
    truth: "1009",
    check: (answer) => sameSet(answer, [1009]),
  },

  {
    id: "rules", family: "several",
    ask: "I'm about to finish FIT2004 Assignment 2. According to the teaching staff on Ed: how many pages can the report be, in which file format, which Python version do they run, and what is the late penalty per day?",
    format: "<pages>; <format>; <Python version>; <percent per day>",
    truth: "6; PDF; 3.11; 5%",
    check: (answer) => { const got = parts(answer, 4); return Boolean(got && has(got[0], 6) && /pdf/i.test(got[1]!) && has(got[2], 3.11) && has(got[3], 5)); },
  },
  {
    id: "four-threads", family: "several",
    ask: `A friend sent me four FIT2004 thread numbers: #${n("input-size")}, #${n("consult-room")}, #${n("hash-size")} and #${DELETED_NUMBER}. What is the final answer in each: the largest Task 3 input, the consultation room, the endorsed table size, and whatever #${DELETED_NUMBER} was about?`,
    format: "<number of words>; <room>; <table size>; <answer, or unavailable>",
    truth: "200,000; G23; 1009; unavailable",
    check: (answer) => {
      const got = parts(answer, 4);
      return Boolean(got && (has(got[0], 200_000) || /200\s?k/i.test(got[0]!)) && /g\s?23/i.test(got[1]!) && has(got[2], 1009) && /unavail|not found|deleted|does ?n.t exist|missing/i.test(got[3]!));
    },
  },
  {
    id: "lessons", family: "several",
    ask: "I'm revising this semester's FIT2099. In which week's lesson is each of these introduced: connascence, the Liskov substitution principle, design by contract, and the factory method?",
    format: "<week>; <week>; <week>; <week>",
    truth: "2; 3; 4; 5",
    check: (answer) => { const got = parts(answer, 4); return Boolean(got && [2, 3, 4, 5].every((week, i) => sameSet(got[i]!, [week]))); },
  },
  {
    id: "same-reply", family: "several",
    ask: "In the FIT2004 \"Assignment 2\" category, under which questions posted since Wednesday 8 April did teaching staff answer that either reading is fine as long as you explain it?",
    format: "<thread numbers, comma separated>",
    truth: list(eitherReading.wanted),
    check: (answer) => sameSet(answer, eitherReading.wanted, eitherReading.either),
  },

  {
    id: "staff-answered", family: "filter",
    ask: "Which questions in the FIT2004 \"Assignment 2\" category, posted since Wednesday 15 April, have been answered by teaching staff and not only by other students?",
    format: "<thread numbers, comma separated>",
    truth: list(answeredByStaff.wanted),
    check: (answer) => sameSet(answer, answeredByStaff.wanted, answeredByStaff.either),
  },
  {
    id: "no-staff-yet", family: "filter",
    ask: "Which questions in the FIT2004 \"Assignment 2\" category, posted since Wednesday 15 April, still have no answer from teaching staff? Leave out threads that are posts. Questions only other students answered count as still waiting.",
    format: "<thread numbers, comma separated>",
    truth: list(waiting.wanted),
    check: (answer) => sameSet(answer, waiting.wanted, waiting.either),
  },

  {
    id: "long-forum", family: "forum",
    ask: "Has anyone asked on the FIT1045 forum about using Replit in the applied class tests, and what do staff say to do instead?",
    format: "<allowed, not allowed or never asked>; <room to go to, or none>",
    truth: "not allowed; B17",
    check: (answer) => /\bnot allowed/i.test(answer) && /b\s?17/i.test(answer),
  },
  {
    id: "long-forum-2", family: "forum",
    ask: "What have staff said on the FIT1045 forum about using the walrus operator in the assignment?",
    format: "<allowed, not allowed or never mentioned>; <what you have to do for it, or none>",
    truth: "allowed; add a comment that says what the line does",
    check: (answer) => /allowed/i.test(answer) && !/not allowed/i.test(answer) && /comment/i.test(answer),
  },
  {
    id: "count", family: "forum",
    ask: "How many questions (not posts) have been asked in the FIT2004 \"Assignment 1\" category this semester, and how many of those are still unanswered? A comment under a question is not an answer.",
    format: "<questions>; <unanswered>",
    truth: `${a1Questions.length}; ${a1Open.length}`,
    check: (answer) => { const got = parts(answer, 2); return Boolean(got && has(got[0], a1Questions.length) && has(got[1], a1Open.length)); },
  },
  {
    id: "most-replied", family: "forum",
    ask: "Which FIT2004 thread from the last four weeks has the most replies?",
    format: "<thread number>",
    truth: `#${n("most-replied")}`,
    check: (answer) => sameSet(answer, [n("most-replied")]),
  },
  {
    id: "unread", family: "forum",
    ask: "How many unread threads do I have in this semester's FIT2099?",
    format: "<number>",
    truth: String(unread.length),
    check: (answer) => sameSet(answer, [unread.length]),
  },
  {
    id: "busiest", family: "forum",
    ask: "Which category of the FIT3171 forum has had the most threads this semester, and how many?",
    format: "<category>; <number of threads>",
    truth: `Applied Classes; ${inCourse(DB, "Applied Classes").length}`,
    check: (answer) => { const got = parts(answer, 2); return Boolean(got && /applied/i.test(got[0]!) && has(got[1], inCourse(DB, "Applied Classes").length)); },
  },
];

export const promptFor = (scenario: Scenario): string =>
  `${scenario.ask}\n\nEnd your reply with exactly one line in this form:\nANSWER: ${scenario.format}`;

/** The closing line of a reply, without Markdown around it. Null when the reply has none. */
export function closingLine(reply: string): string | null {
  const found = [...reply.matchAll(/^[\s>*_`]*ANSWER[\s*_`]*:(.*)$/gim)].at(-1)?.[1];
  return found?.replace(/[*_`]+(?=\s|$)|(?<=^|\s)[*_`]+/g, "").trim() || null;
}
