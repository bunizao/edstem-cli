// The made-up semester every eval question is asked about. Nothing here comes from a real course.
// It is generated from fixed seeds, so two runs, and two versions of the server, read the same
// forum. The moment is Wednesday 22 April 2026, 10:00 in Melbourne.

export const NOW = "2026-04-22T10:00:00+10:00";
export const ME = { id: 9001, name: "Sam Rivera" };

export type Role = "student" | "tutor" | "admin";
export interface Person { id: number; name: string; role: Role }
export interface Reply { id: number; author: number; at: string; body: string; endorsed?: boolean; replies: Reply[] }
export interface Thread {
  id: number; number: number; courseId: number; author: number; at: string;
  type: "question" | "post" | "announcement"; category: string; title: string; body: string;
  answers: Reply[]; comments: Reply[]; pinned?: boolean; unseen?: boolean; votes: number;
}
export interface Slide { id: number; title: string; body: string }
export interface Lesson {
  id: number; courseId: number; number: number; module: string; title: string; kind: "content" | "attempt";
  status: "completed" | "attempted" | "unattempted"; slides: Slide[]; due?: string;
  submission?: { at: string; mark: number | null; max: number; released: boolean };
}
export interface Course { id: number; code: string; name: string; year: string; session: string }
export interface World { courses: Course[]; people: Map<number, Person>; threads: Thread[]; lessons: Lesson[] }

export const ALGO = 4101;
export const OOD = 4102;
export const OOD_OLD = 3877;
export const DB = 4103;
/** A first-year unit whose forum is longer than one scan of the server reaches (1,000 threads). */
export const INTRO = 4104;

const STAFF = [
  { id: 201, name: "Priya Nair", role: "admin" }, { id: 202, name: "Tom Okafor", role: "tutor" },
  { id: 203, name: "Mei Lindqvist", role: "tutor" }, { id: 204, name: "Daniel Roth", role: "admin" },
] as const satisfies readonly Person[];
const FIRST = ["Alex", "Bo", "Chloe", "Dev", "Ella", "Farid", "Grace", "Hugo", "Isla", "Jun", "Kira", "Leo", "Maya", "Nico", "Omar", "Pia"];
const LAST = ["Adler", "Bui", "Costa", "Dang", "Evans", "Fox", "Gill", "Hart"];

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Filler posts are assembled from these. None of them states a fact a question asks for.
const TOPICS: Record<string, string[]> = {
  "Assignment 1": ["the edge weights in Task 1", "the empty input case", "reading the sample file", "the complexity write-up", "my recursion limit", "the tie-breaking rule", "the docstring marks", "the hidden tests"],
  "Assignment 2": ["the trie node layout", "the suffix ordering", "the memory bound in Task 1", "the expected output order", "the worked example on page 3", "duplicate keys", "the starter code", "the wildcard case"],
  Assignment: ["the class diagram", "the starter code", "the interface naming", "the marking guide", "the submission form", "the second scenario", "the bonus task", "the peer review"],
  Lectures: ["the proof on slide 12", "the second example this week", "the recording from Tuesday", "the notation in the notes", "the whiteboard photo", "the summary table"],
  "Applied Classes": ["question 4 in the sheet", "the warm-up exercise", "swapping my class", "the solutions for last week", "attendance", "the group exercise"],
  General: ["study groups", "the reading list", "the textbook edition", "my enrolment", "the unit guide", "the feedback survey"],
  Exam: ["past papers", "the exam format", "the revision lecture", "the sample questions"],
};
const OPENERS = ["Not sure I understand", "Quick question about", "Stuck on", "Can someone explain", "Confused by", "Clarification on", "Problem with", "Is anyone else unsure about"];
const BODY = [
  "I have been going over this since the weekend and I keep ending up with two readings of it.",
  "My friend in another class was told something slightly different, so I wanted to check here first.",
  "I searched the forum and found a similar post from an earlier week but it did not quite cover my case.",
  "When I work through it by hand I get the result I expect, but my program prints something else.",
  "I attached the relevant part below in case it helps.",
  "Is the intention that we handle this ourselves, or can we assume the input is already valid?",
  "I went to consultation but the queue was too long to get to this one.",
  "It might just be the wording, but the second sentence seems to contradict the first.",
  "Any hint would be appreciated, I do not need the full answer.",
  "The version in the notes and the version in the handout do not use the same letters, which does not help.",
];
const HELP = [
  "I read it the same way as you and it worked out.", "Have a look at the example again, the second half covers it.",
  "Try a tiny input first and print each step.", "I asked in class and the answer was to follow the handout.",
  "Same problem here, following.", "Draw the first three steps on paper and it becomes clearer.",
];
const STAFF_HELP = [
  "The handout is the source of truth here, follow its wording.", "You can assume valid input for this part.",
  "Good question. We will go over it at the start of the next class.", "Either reading is fine as long as you explain it.",
];

const DAY = 86_400_000;
const start = Date.parse("2026-03-02T09:00:00+11:00");
const now = Date.parse(NOW);
const iso = (ms: number): string => new Date(ms).toISOString();

type Draft = Omit<Thread, "id" | "number" | "answers" | "comments" | "votes"> & { key?: string; answers?: DraftReply[]; comments?: DraftReply[]; votes?: number };
type DraftReply = { author: number; hours: number; body: string; endorsed?: boolean; replies?: DraftReply[] };

const student = (n: number): number => 301 + (n % (FIRST.length * LAST.length));

function filler(courseId: number, count: number, seed: number, categories: [string, number][]): Draft[] {
  const next = random(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const total = categories.reduce((sum, [, weight]) => sum + weight, 0);
  return Array.from({ length: count }, (_, i): Draft => {
    let roll = next() * total;
    const category = categories.find(([, weight]) => (roll -= weight) < 0)?.[0] ?? categories[0]![0];
    // Assignment 2 only exists from the end of March.
    const from = category === "Assignment 2" ? Date.parse("2026-03-30T12:00:00+11:00") : start;
    const at = from + next() * (now - from - DAY / 4);
    const topic = pick(TOPICS[category]!);
    const type = next() < 0.82 ? "question" as const : "post" as const;
    const sentences = Array.from({ length: 2 + Math.floor(next() * 5) }, () => pick(BODY));
    const reply = (author: number, body: string): DraftReply => ({ author, hours: 1 + next() * 5, body });
    const answers: DraftReply[] = [];
    if (type === "question") {
      if (next() < 0.55) answers.push(reply(student(Math.floor(next() * 128)), pick(HELP)));
      if (next() < 0.42) answers.push(reply(pick(STAFF).id, pick(STAFF_HELP)));
    }
    const comments = next() < 0.3 ? [reply(student(Math.floor(next() * 128)), pick(HELP))] : [];
    return {
      courseId, author: student(i * 7 + seed), at: iso(at), type, category, title: `${pick(OPENERS)} ${topic}`,
      body: [...new Set(sentences)].join(" "), answers, comments, unseen: at > now - 9 * DAY && next() < 0.5, votes: Math.floor(next() * 6),
    };
  });
}

const PROFILER_DUMP = Array.from({ length: 34 }, (_, i) =>
  `build_index line ${40 + i}: ${(0.8 + i * 0.13).toFixed(2)} s, ${1200 + i * 37} calls, ${3 + (i % 5)} MB kept`).join("; ");

/** Threads that hold the facts the questions ask for, found again by `key`. */
function planted(): Draft[] {
  const at = (day: string, time: string): string => iso(Date.parse(`2026-${day}T${time}:00+${day < "04-05" ? "11" : "10"}:00`));
  const q = (courseId: number, key: string, day: string, time: string, category: string, title: string, body: string, answers: DraftReply[] = [], comments: DraftReply[] = []): Draft =>
    ({ courseId, key, author: student(key.length * 13), at: at(day, time), type: "question", category, title, body, answers, comments, unseen: false });
  const news = (courseId: number, key: string, day: string, time: string, title: string, body: string, comments: DraftReply[] = [], pinned = false): Draft =>
    ({ courseId, key, author: courseId === DB ? 204 : 201, at: at(day, time), type: "announcement", category: "General", title, body, comments, pinned, unseen: false });
  return [
    q(ALGO, "heapq", "03-12", "15:20", "Assignment 1", "Using heapq for the priority queue", "Can we import heapq for Assignment 1 instead of writing our own heap?", [
      { author: student(4), hours: 1, body: "Pretty sure it is fine, I used it and all the sample tests pass." },
      { author: 202, hours: 5, body: "No, heapq is not allowed. You need to write your own min-heap. A submission that imports heapq gets zero for Task 2, the other tasks are marked as normal." },
    ]),
    news(ALGO, "a2-release", "03-30", "12:00", "Assignment 2 released", "Assignment 2 is on Moodle. It is due on Friday 1 May at 11:55 pm. Please post questions in the Assignment 2 category.", [], true),
    news(ALGO, "outage", "04-16", "17:40", "Moodle outage next week", "Moodle will be down for maintenance on the evening of Friday 24 April. Lecture recordings stay available in Echo.", [
      { author: student(9), hours: 1, body: "Does this change anything for the assignment? I was planning to submit early." },
      { author: 201, hours: 3, body: "Yes. Because of the maintenance, Assignment 2 is now due on Tuesday 5 May at 11:55 pm. The date on Moodle will be updated after the outage." },
    ]),
    q(ALGO, "report-pages", "04-02", "10:05", "Assignment 2", "Length of the report", "Is there a page limit for the Assignment 2 report?", [
      { author: student(21), hours: 2, body: "I think it was 8 pages last year.", replies: [{ author: 203, hours: 4, body: "It is 6 pages this year, not counting references." }] },
    ]),
    q(ALGO, "report-format", "04-03", "13:30", "Assignment 2", "Can I hand in the report as a Word document?", "Is a docx file OK for the Assignment 2 report, or does it have to be something else?", [
      { author: 202, hours: 3, body: "PDF only. Word files are not opened." },
    ]),
    q(ALGO, "python-version", "04-08", "09:15", "Assignment 2", "Which Python version do the tests run on?", "I use match statements and some newer typing features. Will the Assignment 2 marking script handle them?", [
      { author: student(30), hours: 1, body: "The lab machines have 3.9, so I would avoid match." },
      { author: 203, hours: 6, body: "The marking script runs Python 3.11, so match statements are fine." },
    ]),
    q(ALGO, "late-penalty", "04-10", "18:45", "Assignment 2", "What happens if I submit a day late?", "The unit guide says there is a late penalty but not how big it is for Assignment 2.", [
      { author: student(44), hours: 2, body: "10% per day in most units." },
      { author: 201, hours: 15, body: "For Assignment 2 it is 5% of the total marks per calendar day, for up to 7 days." },
    ]),
    q(ALGO, "input-size", "04-13", "20:10", "Assignment 2", "How large can the input for Task 3 get?",
      `My solution is fast enough on the sample but I do not know what size to aim for. Here is the profiler output so you can see where the time goes: ${PROFILER_DUMP}. With 10,000 words it takes about a second, with 50,000 words about nine seconds, and I have not tried more than that because my laptop gets hot. ${BODY.slice(0, 7).join(" ")} So what is the largest number of words in the Task 3 tests?`, [
        { author: student(51), hours: 1, body: "I heard 100,000 but I am not certain." },
        { author: 203, hours: 13, body: "The largest Task 3 test has 200,000 words." },
      ]),
    q(ALGO, "consult-room", "04-15", "11:00", "General", "Where is the Thursday consultation?", "The door of the usual room says it is booked all week.", [
      { author: 202, hours: 2, body: "We moved. Thursday consultations are in room G23 of the Woodside Building until the end of semester." },
    ]),
    q(ALGO, "collab-limit", "04-17", "16:25", "Assignment 2", "Pairs or individual?", "Can we work with someone else on Assignment 2, and if so how many people?", [
      { author: 201, hours: 1, body: "Assignment 2 is individual. You may discuss ideas, but the code and the report must be your own." },
    ]),
    q(ALGO, "hash-size", "04-09", "14:00", "Lectures", "Which table size to use for quadratic probing?", "In the hashing lecture we want quadratic probing to always find a free slot at load factor 0.5. For about 500 keys, which table size would you pick?", [
      { author: student(60), hours: 1, body: "1024, because powers of two are fast to index." },
      { author: student(61), hours: 2, body: "1009, since it is prime and just above twice the number of keys, so the probe sequence covers half the table.", endorsed: true },
      { author: student(62), hours: 3, body: "1021 should also be fine, bigger is safer." },
      { author: student(63), hours: 8, body: "I used 1000 and never had a problem." },
    ]),
    ...(["03-11", "03-19", "04-01", "04-14"] as const).map((day, i): Draft => q(ALGO, `ackermann-${i + 1}`, day, "19:30", "Lectures",
      ["Why is union-find almost constant time?", "Inverse Ackermann in the exam?", "Union by rank and path compression", "Notation for alpha(n)"][i]!,
      ["The lecture says the cost involves the inverse Ackermann function. Where does that come from?", "Do we need to be able to derive the inverse Ackermann bound?", "With both optimisations the bound becomes inverse Ackermann, right?", "Is alpha(n) in the notes the inverse Ackermann function?"][i]!,
      [{ author: i === 0 ? 203 : student(70 + i), hours: 5, body: i === 0 ? "It comes from Tarjan's amortised analysis. You only need to know that it is below 5 for any input you will ever see." : "Yes, that is how I understood it." }])),
    { ...q(ALGO, "most-replied", "04-07", "12:15", "Lectures", "What helped you finally understand dynamic programming?", "Collecting tips before the mid-semester break. Which exercise or explanation made it click for you?"),
      type: "post", votes: 3, comments: Array.from({ length: 27 }, (_, i): DraftReply => ({ author: student(i * 3), hours: 2 + i * 4, body: HELP[i % HELP.length]! })) },
    { ...q(ALGO, "most-voted", "04-11", "12:15", "General", "Thank you to the teaching team", "The extra revision class was great."), type: "post", votes: 64, comments: [{ author: 201, hours: 3, body: "Thanks, glad it helped." }] },

    q(INTRO, "replit", "03-04", "10:20", "Applied Classes", "Using Replit in the applied class test", "My laptop is slow. May I use Replit instead of the installed editor in the applied class tests?", [
      { author: student(77), hours: 1, body: "It runs in the browser so I do not see why not." },
      { author: 202, hours: 6, body: "Not in the tests: Replit is blocked there. Borrow a loan laptop from the desk in room B17 instead." },
    ]),
    q(INTRO, "walrus", "03-06", "17:05", "Assignment", "Walrus operator in the assignment", "Can we use the walrus operator, or is it too new for this unit?", [
      { author: student(78), hours: 2, body: "Better not, it was not in the lectures." },
      { author: 203, hours: 15, body: "You can use it, as long as you add a comment that says what the line does." },
    ]),

    news(OOD, "room-new", "04-20", "09:30", "Week 8 applied class: room change", "In Week 8 the applied class moves to room 116 in Learning Village. Same time as usual."),
    { ...news(OOD_OLD, "room-old", "03-03", "09:30", "Week 8 applied class: room change", "In Week 8 the applied class moves to room 134 in the Lecture Theatre Block."), at: iso(Date.parse("2025-09-15T09:30:00+10:00")) },

    { ...q(DB, "mine", "04-19", "21:05", "Assignment", "My query returns no rows when the subquery has NULLs", "I want customers who never placed an order. NOT IN with the subquery returns nothing at all."), author: ME.id,
      answers: [
        { author: student(80), hours: 2, body: "Did you commit the inserts?" },
        { author: 204, hours: 14, body: "NOT IN returns nothing as soon as the subquery holds a NULL. Use NOT EXISTS here instead." },
      ] },
    q(DB, "calculator", "04-14", "15:00", "Exam", "Are calculators allowed in the final?", "For the storage and index size calculations, can we bring a calculator to the final exam?", [
      { author: student(90), hours: 3, body: "They were allowed last year I think." },
      { author: student(91), hours: 9, body: "My tutor last semester said yes." },
    ]),
    news(DB, "news-old", "04-09", "10:00", "Mid-semester test marks", "Marks for the mid-semester test are out."),
    news(DB, "news-1", "04-14", "11:00", "Guest lecture in Week 8", "An engineer from a payments company talks about query plans in the Week 8 lecture."),
    news(DB, "news-2", "04-17", "16:00", "Assignment starter script updated", "The starter script had a wrong foreign key on the RENTAL table. Download it again before you continue."),
    news(DB, "news-3", "04-21", "09:00", "No class on Anzac Day", "There is no Saturday class on 25 April. Join any other class that week."),
  ];
}

function buildThreads(): { threads: Thread[]; keys: Map<string, Thread> } {
  const drafts = [
    ...planted(),
    ...filler(ALGO, 420, 11, [["Assignment 1", 34], ["Assignment 2", 22], ["Lectures", 16], ["Applied Classes", 14], ["General", 8], ["Exam", 6]]),
    ...filler(OOD, 150, 23, [["Assignment", 40], ["Lectures", 22], ["Applied Classes", 25], ["General", 13]]),
    ...filler(INTRO, 1400, 53, [["Assignment", 45], ["Lectures", 15], ["Applied Classes", 25], ["General", 15]]),
    ...filler(DB, 64, 37, [["Assignment", 26], ["Lectures", 20], ["Applied Classes", 36], ["General", 12]]),
    ...filler(OOD_OLD, 40, 41, [["Assignment", 50], ["Lectures", 50]]).map((draft) => ({ ...draft, at: iso(Date.parse(draft.at) - 180 * DAY), unseen: false })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const numbers = new Map<number, number>();
  const keys = new Map<string, Thread>();
  let replyId = 700_000;
  const build = (reply: DraftReply, since: number): Reply => {
    const posted = Math.min(since + reply.hours * 3_600_000, now - 600_000);
    return { id: ++replyId, author: reply.author, at: iso(posted), body: reply.body, endorsed: reply.endorsed, replies: (reply.replies ?? []).map((child) => build(child, posted)) };
  };
  const threads = drafts.map(({ key, answers, comments, votes, ...draft }, i): Thread => {
    // One number in every course is missing: Ed keeps the number of a deleted thread.
    let number = (numbers.get(draft.courseId) ?? 0) + 1;
    if (number === DELETED_NUMBER) number += 1;
    numbers.set(draft.courseId, number);
    const posted = Date.parse(draft.at);
    const thread: Thread = { ...draft, id: 2_410_000 + i * 17, number, votes: votes ?? 0, answers: (answers ?? []).map((reply) => build(reply, posted)), comments: (comments ?? []).map((reply) => build(reply, posted)) };
    if (key) keys.set(key, thread);
    return thread;
  });
  return { threads, keys };
}

/** The course-local number nobody can open any more. */
export const DELETED_NUMBER = 98;

const PAD = "Work through the example at your own pace and note anything that surprises you. We come back to it in the applied class, where you will compare your version with someone else's.";
const slideText = (...facts: string[]): string => [facts[0], PAD, ...facts.slice(1), "Before you move on, try to restate the idea in one sentence without looking at the slide."].filter(Boolean).join("\n\n");

function buildLessons(): Lesson[] {
  let slideId = 88_000;
  const slides = (...entries: [string, ...string[]][]): Slide[] => entries.map(([title, ...facts]) => ({ id: ++slideId, title, body: slideText(...facts) }));
  const long = (n: number): [string, string] => [`Example ${n}`, Array.from({ length: 9 }, (_, i) =>
    `Step ${i + 1}: take the version from the previous step, change one responsibility at a time, and run the tests again before the next change. Keep a note of which class knew about which other class.`).join("\n\n")];
  const ood = (number: number, title: string, status: Lesson["status"], entries: [string, ...string[]][]): Lesson =>
    ({ id: 61_000 + number, courseId: OOD, number, module: `Week ${number}`, title: `Week ${number}: ${title}`, kind: "content", status, slides: slides(...entries) });
  const quiz = (number: number, submission?: Lesson["submission"]): Lesson =>
    ({ id: 62_100 + number, courseId: DB, number, module: "Quizzes", title: `Quiz ${number}`, kind: "attempt", status: submission ? "completed" : "unattempted", slides: slides([`Quiz ${number}`, "Answer all questions."]), due: "2026-05-01T23:55:00+10:00", submission });
  const db = (number: number, title: string, status: Lesson["status"], entries: [string, ...string[]][]): Lesson =>
    ({ id: 62_000 + number, courseId: DB, number, module: `Week ${number}`, title: `Week ${number}: ${title}`, kind: "content", status, slides: slides(...entries) });
  return [
    ood(1, "Getting started", "completed", [["Welcome", "How this unit works."], ["Objects and messages", "An object keeps its state to itself and answers messages."], long(1)]),
    ood(2, "Building blocks", "completed", [["Classes", "A class describes the state and behaviour its objects share."], long(2), ["Wrapping up", "Connascence: two parts are connascent when changing one forces you to change the other. We use the word for the rest of the unit."]]),
    ood(3, "Relationships", "completed", [["Has-a and is-a", "Prefer composition when the relationship can change at run time."], long(3), ["Checking a hierarchy", "The Liskov substitution principle: code written for the parent type must keep working when it is handed a child type."]]),
    ood(4, "Contracts and errors", "unattempted", [["Preconditions", "What the caller promises."], long(4), ["Naming the idea", "Writing preconditions, postconditions and invariants down as part of the interface is called design by contract."]]),
    ood(5, "Creating objects", "completed", [["Constructors", "A constructor should leave the object ready to use."], long(5), ["Letting subclasses decide", "The factory method pattern: the parent class calls a method to create the object, and each child class overrides that method."]]),
    ood(6, "Varying behaviour", "attempted", [["Conditionals", "Long conditionals on a type field are a hint."], long(6), ["Swapping the algorithm", "The strategy pattern puts each algorithm in its own class behind one interface."]]),
    ood(7, "Reacting to change", "unattempted", [["Polling", "Asking again and again is wasteful."], long(7), ["Being told", "The observer pattern lets an object tell others that it changed."]]),
    db(3, "SQL basics", "completed", [["Select", "Rows and columns."], ["Joins", "Inner and outer joins on the DEPARTMENT and EMPLOYEE tables."]]),
    db(4, "Second and third normal form", "completed", [["2NF", "Partial dependencies, shown on the ORDER_LINE table."], ["3NF", "Transitive dependencies, shown on the STAFF_MEMBER table."]]),
    db(5, "Boyce-Codd normal form", "completed", [["Recap", "Every table from last week was already in 3NF."], ["A table in 3NF but not in BCNF", "We use the TUTOR_BOOKING table: each tutor teaches one unit, but a student can have one tutor per unit."], ["Splitting it", "After the split no dependency is left without a key on its left side."]]),
    db(6, "Transactions", "unattempted", [["ACID", "Atomic, consistent, isolated, durable."]]),
    quiz(1, { at: "2026-03-20T16:00:00+11:00", mark: 9, max: 10, released: true }),
    quiz(2, { at: "2026-04-02T15:10:00+11:00", mark: 6.5, max: 10, released: true }),
    quiz(3, { at: "2026-04-17T19:45:00+10:00", mark: 8, max: 10, released: false }),
    quiz(4),
  ];
}

const built = buildThreads();
export const world: World = {
  courses: [
    { id: OOD_OLD, code: "FIT2099", name: "Object oriented design", year: "2025", session: "Semester 2" },
    { id: ALGO, code: "FIT2004", name: "Algorithms and data structures", year: "2026", session: "Semester 1" },
    { id: OOD, code: "FIT2099", name: "Object oriented design", year: "2026", session: "Semester 1" },
    { id: INTRO, code: "FIT1045", name: "Introduction to programming", year: "2026", session: "Semester 1" },
    { id: DB, code: "FIT3171", name: "Databases", year: "2026", session: "Semester 1" },
  ],
  people: new Map<number, Person>([
    ...STAFF, { ...ME, role: "student" as const },
    ...LAST.flatMap((last, l) => FIRST.map((first, f): Person => ({ id: 301 + l * FIRST.length + f, name: `${first} ${last}`, role: "student" }))),
  ].map((person) => [person.id, person])),
  threads: built.threads,
  lessons: buildLessons(),
};

/** A planted thread, by the key it was written under. */
export function thread(key: string): Thread {
  const found = built.keys.get(key);
  if (!found) throw new Error(`No planted thread ${key}`);
  return found;
}

export const isStaff = (id: number): boolean => world.people.get(id)?.role !== "student";
export const allReplies = (thread: Thread): Reply[] => {
  const flatten = (replies: Reply[]): Reply[] => replies.flatMap((reply) => [reply, ...flatten(reply.replies)]);
  return flatten([...thread.answers, ...thread.comments]);
};
