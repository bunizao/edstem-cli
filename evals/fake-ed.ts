// Ed's JSON API over the made-up forum, read by the real EdClient. Payload shapes follow
// tests/fixtures. Only reads are served: a write answers 403, so no run can change the world.
// The units have no lessons, so those lists are empty.
import { allReplies, courses, isStaff, ME, people, type Reply, type Thread, threads } from "./world.ts";

export const ED_API = "https://edstem.org/api/";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
const missing = (what: string): Response => json(404, { code: "not_found", message: `${what} not found` });
const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xml = (text: string): string =>
  `<document version="2.0">${text.split("\n\n").map((part) => `<paragraph>${escape(part)}</paragraph>`).join("")}</document>`;

const userJson = (id: number) => {
  const person = people.get(id)!;
  return { avatar: null, course_role: person.role, id, name: person.name, role: "user" };
};
const lastActivity = (thread: Thread): string => [thread.at, ...allReplies(thread).map((reply) => reply.at)].sort().at(-1)!;

function replyJson(thread: Thread, reply: Reply, type: "answer" | "comment", parent: number | null): Record<string, unknown> {
  return {
    comments: reply.replies.map((child) => replyJson(thread, child, "comment", reply.id)),
    content: xml(reply.body), course_id: thread.courseId, created_at: reply.at, document: reply.body, id: reply.id,
    is_anonymous: reply.anonymous, is_endorsed: reply.endorsed, is_resolved: false, parent_id: parent,
    thread_id: thread.id, type, user_id: reply.anonymous ? 0 : reply.author, vote_count: reply.votes,
  };
}

function threadJson(thread: Thread, detail: boolean): Record<string, unknown> {
  const replies = allReplies(thread);
  return {
    approved_status: "approved", category: thread.category, content: xml(thread.body), course_id: thread.courseId,
    created_at: thread.at, document: thread.body, flag_count: 0, id: thread.id, is_anonymous: thread.anonymous,
    is_answered: thread.answers.length > 0, is_endorsed: replies.some((reply) => reply.endorsed), is_locked: false,
    is_pinned: false, is_private: false, is_seen: true,
    is_staff_answered: thread.answers.some((answer) => isStaff(answer.author)),
    is_student_answered: thread.answers.some((answer) => !isStaff(answer.author)),
    number: thread.number, reply_count: replies.length, star_count: 0, subcategory: thread.subcategory, subsubcategory: "",
    title: thread.title, type: thread.type, updated_at: lastActivity(thread), user_id: thread.anonymous ? 0 : thread.author,
    view_count: 20 + (thread.id % 180), unique_view_count: 15 + (thread.id % 150), vote_count: thread.votes,
    ...(detail ? {
      answers: thread.answers.map((reply) => replyJson(thread, reply, "answer", null)),
      comments: thread.comments.map((reply) => replyJson(thread, reply, "comment", null)),
    } : { user: thread.anonymous ? null : userJson(thread.author) }),
  };
}

const usersOf = (threads: Thread[]) =>
  [...new Set(threads.flatMap((thread) => [thread, ...allReplies(thread)].filter((post) => !post.anonymous).map((post) => post.author)))].map(userJson);

const ORDER: Record<string, (thread: Thread) => string | number> = {
  hot: lastActivity, new: (thread) => thread.at, old: (thread) => -Date.parse(thread.at), top: (thread) => thread.votes,
};

export async function fakeEdFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const path = url.pathname.replace(/^\/api\//, "");
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return json(403, { code: "forbidden", message: "This course is read-only." });
  const course = (id: string | undefined) => courses.find((entry) => entry.id === Number(id));
  let match: RegExpExecArray | null;

  if (path === "user") {
    return json(200, {
      courses: courses.map(({ id, ...rest }) => ({ course: { id, ...rest, status: "active" }, lab: null, role: { course_id: id, role: "student", user_id: ME.id } })),
      user: { avatar: null, course_role: null, email: "", id: ME.id, name: ME.name, role: "user" },
    });
  }
  if ((match = /^courses\/(\d+)\/threads$/.exec(path))) {
    if (!course(match[1])) return missing("Course");
    const key = ORDER[url.searchParams.get("sort") ?? "new"] ?? ORDER.new!;
    const ordered = threads.filter((thread) => thread.courseId === Number(match![1])).sort((a, b) => {
      const [left, right] = [key(a), key(b)];
      return left < right ? 1 : left > right ? -1 : 0;
    });
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const page = ordered.slice(offset, offset + Math.min(Number(url.searchParams.get("limit") ?? 30), 100));
    return json(200, { threads: page.map((thread) => threadJson(thread, false)), users: usersOf(page) });
  }
  if ((match = /^courses\/(\d+)\/threads\/(\d+)$/.exec(path)) || (match = /^threads\/(\d+)$/.exec(path))) {
    const [first, number] = [Number(match[1]), match[2] && Number(match[2])];
    const thread = threads.find((entry) => number ? entry.courseId === first && entry.number === number : entry.id === first);
    return thread ? json(200, { thread: threadJson(thread, true), users: usersOf([thread]) }) : missing("Thread");
  }
  if (/^courses\/\d+\/lessons$/.test(path)) return json(200, { lessons: [], modules: [] });
  if (/^users\/\d+\/profile\/activity$/.test(path)) {
    const courseId = url.searchParams.get("course_id");
    const mine = threads.filter((thread) => thread.author === ME.id && (!courseId || thread.courseId === Number(courseId)));
    return json(200, { items: mine.map((thread) => {
      const { code, name } = course(String(thread.courseId))!;
      return { type: "thread", value: { category: thread.category, course_code: code, course_id: thread.courseId, course_name: name, created_at: thread.at, document: thread.body, id: thread.id, is_private: false, title: thread.title, type: thread.type } };
    }) });
  }
  return missing(path);
}
