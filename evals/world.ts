// The forum every eval question is asked about: 1,023 threads in four units, written by a model for
// Unicorn's public demo. No real course, post or person. The moment is Monday 11 May 2026, 10:00 in
// Melbourne, ten weeks into the semester.
import fit2004 from "./forum/fit2004.json" with { type: "json" };
import fit2086 from "./forum/fit2086.json" with { type: "json" };
import fit3171 from "./forum/fit3171.json" with { type: "json" };
import mat1830 from "./forum/mat1830.json" with { type: "json" };

export const NOW = "2026-05-11T10:00:00+10:00";
export const NOW_TEXT = "Monday 11 May 2026, 10:00 in Melbourne";
export const ME = { id: 9001, name: "Sam Rivera" };

export interface Person { id: number; name: string; role: "student" | "tutor" | "admin" }
export interface Reply { id: number; author: number; anonymous: boolean; kind: "answer" | "comment"; at: string; body: string; endorsed: boolean; votes: number; replies: Reply[] }
export interface Thread {
  id: number; number: number; courseId: number; author: number; anonymous: boolean; at: string;
  type: "question" | "post" | "announcement"; category: string; subcategory: string; title: string; body: string;
  votes: number; answers: Reply[]; comments: Reply[];
}
export interface Course { id: number; code: string; name: string; year: string; session: string }

interface RawPost { kind?: "answer" | "comment"; by: string; h: number; text: string; endorsed?: boolean; votes?: number; replies?: RawPost[] }
interface RawThread { type: Thread["type"]; category: string; subcategory?: string; daysAgo: number; op: string; title: string; body: string; votes?: number; posts?: RawPost[] }

const UNITS = [
  { code: "FIT2004", raw: fit2004, id: 4101, name: "Algorithms and data structures", staff: ["Dr Rhea Kaplan", "Tom Okafor", "Aditi Rao"] },
  { code: "FIT2086", raw: fit2086, id: 4102, name: "Modelling for data analysis", staff: ["Dr Imogen Hale", "Priya Raman", "Ben Carter"] },
  { code: "FIT3171", raw: fit3171, id: 4103, name: "Databases", staff: ["Dr Marcus Chen", "Lena Novak", "Yusuf Demir"] },
  { code: "MAT1830", raw: mat1830, id: 4104, name: "Discrete mathematics for computer science", staff: ["Prof. Owen Gale", "Sami Haddad", "Clara Weiss"] },
] as const;
const STAFF_SLOTS = ["admin", "tutor", "tutor2"];
const FIRST = ["Aiden", "Amara", "Caleb", "Chloe", "Daniel", "Elena", "Ethan", "Farah", "Grace", "Hana", "Isaac", "Jasmine", "Kai", "Liam", "Maya", "Nikhil", "Olivia", "Oscar", "Rohan", "Samira", "Sofia", "Tessa", "Victor", "Yuki", "Zoe"];
const LAST = ["Alvarez", "Bhatia", "Brooks", "Cho", "Costa", "Das", "Foster", "Grant", "Hosseini", "Ibrahim", "Jensen", "Kim", "Lim", "Martin", "Nguyen", "Patel", "Silva", "Tan", "Walker", "Zhou"];

export const courses: Course[] = UNITS.map(({ code, id, name }) => ({ code, id, name, session: "Semester 1", year: "2026" }));
export const people = new Map<number, Person>([
  { ...ME, role: "student" as const },
  ...UNITS.flatMap((unit, u) => unit.staff.map((name, i): Person => ({ id: 201 + u * 10 + i, name, role: i === 0 ? "admin" : "tutor" }))),
  ...LAST.flatMap((last, l) => FIRST.map((first, f): Person => ({ id: 1001 + l * FIRST.length + f, name: `${first} ${last}`, role: "student" }))),
].map((person) => [person.id, person]));

const now = Date.parse(NOW);
const iso = (ms: number): string => new Date(ms).toISOString();

export const threads: Thread[] = UNITS.flatMap((unit, u) => {
  return (unit.raw as RawThread[]).toSorted((a, b) => b.daysAgo - a.daysAgo).map((entry, i): Thread => {
    const id = 2_410_000 + u * 100_000 + i * 17;
    // The data names people by slot ("student2", "tutor"). A slot is one person within a thread.
    const slot = (by: string): number => {
      const staff = STAFF_SLOTS.indexOf(by);
      if (staff >= 0) return 201 + u * 10 + staff;
      const place = by === "op" || by === entry.op ? 0 : Number(/\d+$/.exec(by)?.[0] ?? 1);
      return by === "op" && STAFF_SLOTS.includes(entry.op) ? slot(entry.op) : 1001 + ((u * 131 + i * 37 + place * 71) % (FIRST.length * LAST.length));
    };
    const text = (value: string): string => value.replace(/@?\b(student[2-9])\b/gi, (_, by: string) => people.get(slot(by.toLowerCase()))!.name.split(" ")[0]!);
    const posted = now - entry.daysAgo * 86_400_000;
    let next = id * 100;
    const reply = (post: RawPost): Reply => ({
      anonymous: post.by === "anon" || (post.by === "op" && entry.op === "anon"), at: iso(Math.min(posted + post.h * 3_600_000, now)), author: slot(post.by), body: text(post.text),
      endorsed: Boolean(post.endorsed), id: ++next, kind: post.kind ?? "comment", replies: (post.replies ?? []).map(reply), votes: post.votes ?? 0,
    });
    const posts = (entry.posts ?? []).map(reply);
    return {
      anonymous: entry.op === "anon", answers: posts.filter((post) => post.kind === "answer"), at: iso(posted), author: slot(entry.op), body: text(entry.body),
      category: entry.category, comments: posts.filter((post) => post.kind === "comment"), courseId: unit.id, id, number: i + 1,
      subcategory: entry.subcategory ?? "", title: entry.title, type: entry.type, votes: entry.votes ?? 0,
    };
  });
});

export const isStaff = (id: number): boolean => people.get(id)?.role !== "student";
export const allReplies = (thread: Thread): Reply[] => {
  const flatten = (replies: Reply[]): Reply[] => replies.flatMap((reply) => [reply, ...flatten(reply.replies)]);
  return flatten([...thread.answers, ...thread.comments]);
};

const local = new Intl.DateTimeFormat("en-AU", { day: "numeric", hour: "2-digit", hour12: false, minute: "2-digit", month: "short", timeZone: "Australia/Melbourne", weekday: "short" });
/** A thread as plain text, for people and models that write or grade questions. */
export function threadText(thread: Thread): string {
  const who = (id: number, anonymous: boolean): string => isStaff(id) ? `${people.get(id)!.name}, staff` : anonymous ? "anonymous student" : `${people.get(id)!.name}, student`;
  const lines = (replies: Reply[], depth: number): string[] => replies.flatMap((reply) => [
    `${"  ".repeat(depth)}- [${reply.kind}${reply.endorsed ? ", endorsed" : ""}, ${who(reply.author, reply.anonymous)}, ${local.format(new Date(reply.at))}] ${reply.body}`,
    ...lines(reply.replies, depth + 1),
  ]);
  return [`### #${thread.number} ${thread.title}`, `[${thread.type}, ${[thread.category, thread.subcategory].filter(Boolean).join(" / ")}, ${who(thread.author, thread.anonymous)}, ${local.format(new Date(thread.at))}]`, thread.body, ...lines([...thread.answers, ...thread.comments], 0)].join("\n");
}
