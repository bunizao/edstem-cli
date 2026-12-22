// Ed's JSON API over the made-up semester, read by the real EdClient. Payload shapes follow
// tests/fixtures. Only reads are served: a write answers 403, so no run can change the world.
import { allReplies, DELETED_NUMBER, isStaff, ME, type Reply, type Thread, world } from "./world.ts";

export const ED_API = "https://edstem.org/api/";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
const missing = (what: string): Response => json(404, { code: "not_found", message: `${what} not found` });
const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xml = (text: string): string =>
  `<document version="2.0">${text.split("\n\n").map((part) => `<paragraph>${escape(part)}</paragraph>`).join("")}</document>`;

const userJson = (id: number) => {
  const person = world.people.get(id)!;
  return { avatar: null, course_role: person.role, id, name: person.name, role: "user" };
};
const lastActivity = (thread: Thread): string => [thread.at, ...allReplies(thread).map((reply) => reply.at)].sort().at(-1)!;

function replyJson(thread: Thread, reply: Reply, type: "answer" | "comment", parent: number | null): Record<string, unknown> {
  return {
    comments: reply.replies.map((child) => replyJson(thread, child, "comment", reply.id)),
    content: xml(reply.body), course_id: thread.courseId, created_at: reply.at, document: reply.body, id: reply.id,
    is_anonymous: false, is_endorsed: Boolean(reply.endorsed), is_resolved: false, parent_id: parent,
    thread_id: thread.id, type, user_id: reply.author, vote_count: 0,
  };
}

function threadJson(thread: Thread, detail: boolean): Record<string, unknown> {
  const replies = allReplies(thread);
  return {
    approved_status: "approved", category: thread.category, content: xml(thread.body), course_id: thread.courseId,
    created_at: thread.at, document: thread.body, flag_count: 0, id: thread.id, is_anonymous: false,
    is_answered: thread.answers.length > 0, is_endorsed: replies.some((reply) => reply.endorsed), is_locked: false,
    is_pinned: Boolean(thread.pinned), is_private: false, is_seen: !thread.unseen,
    is_staff_answered: thread.answers.some((answer) => isStaff(answer.author)),
    is_student_answered: thread.answers.some((answer) => !isStaff(answer.author)),
    number: thread.number, reply_count: replies.length, star_count: 0, subcategory: "", subsubcategory: "",
    title: thread.title, type: thread.type, updated_at: lastActivity(thread), user_id: thread.author,
    view_count: 20 + (thread.id % 180), unique_view_count: 15 + (thread.id % 150), vote_count: thread.votes,
    ...(detail ? {
      answers: thread.answers.map((reply) => replyJson(thread, reply, "answer", null)),
      comments: thread.comments.map((reply) => replyJson(thread, reply, "comment", null)),
    } : { user: userJson(thread.author) }),
  };
}

const usersOf = (threads: Thread[]) =>
  [...new Set(threads.flatMap((thread) => [thread.author, ...allReplies(thread).map((reply) => reply.author)]))].map(userJson);

const ORDER: Record<string, (thread: Thread) => string | number> = {
  hot: lastActivity, new: (thread) => thread.at, old: (thread) => -Date.parse(thread.at), top: (thread) => thread.votes,
};

function lessonJson(lesson: (typeof world.lessons)[number], detail: boolean) {
  return {
    course_id: lesson.courseId, due_at: lesson.due ?? null, id: lesson.id, is_hidden: false, kind: lesson.kind,
    module_id: moduleId(lesson.courseId, lesson.module), module_name: lesson.module, number: lesson.number, openable: true,
    slide_count: lesson.slides.length, state: "active", status: lesson.status, submitted_at: lesson.submission?.at ?? null,
    title: lesson.title, type: "general",
    ...(detail && { slides: lesson.slides.map((slide, i) => slideJson(lesson, slide, i)) }),
  };
}
const slideJson = (lesson: (typeof world.lessons)[number], slide: (typeof lesson.slides)[number], i: number) => ({
  content: xml(slide.body), course_id: lesson.courseId, id: slide.id, index: i + 1, is_hidden: false, lesson_id: lesson.id,
  status: lesson.status, title: slide.title, type: "document",
});
const modules = (courseId: number) => [...new Set(world.lessons.filter((lesson) => lesson.courseId === courseId).map((lesson) => lesson.module))];
const moduleId = (courseId: number, name: string): number => courseId * 100 + modules(courseId).indexOf(name) + 1;

export async function fakeEdFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const path = url.pathname.replace(/^\/api\//, "");
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return json(403, { code: "forbidden", message: "This course is read-only." });
  const course = (id: string | undefined) => world.courses.find((entry) => entry.id === Number(id));
  const lesson = (id: string | undefined) => world.lessons.find((entry) => entry.id === Number(id));
  let match: RegExpExecArray | null;

  if (path === "user") {
    return json(200, {
      courses: world.courses.map(({ id, ...rest }) => ({ course: { id, ...rest, status: "active" }, lab: null, role: { course_id: id, role: "student", user_id: ME.id } })),
      user: { avatar: null, course_role: null, email: "", id: ME.id, name: ME.name, role: "user" },
    });
  }
  if ((match = /^courses\/(\d+)\/threads$/.exec(path))) {
    if (!course(match[1])) return missing("Course");
    const key = ORDER[url.searchParams.get("sort") ?? "new"] ?? ORDER.new!;
    const ordered = world.threads.filter((thread) => thread.courseId === Number(match![1])).sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const [left, right] = [key(a), key(b)];
      return left < right ? 1 : left > right ? -1 : 0;
    });
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const page = ordered.slice(offset, offset + Math.min(Number(url.searchParams.get("limit") ?? 30), 100));
    return json(200, { threads: page.map((thread) => threadJson(thread, false)), users: usersOf(page) });
  }
  if ((match = /^courses\/(\d+)\/threads\/(\d+)$/.exec(path)) || (match = /^threads\/(\d+)$/.exec(path))) {
    const [first, number] = [Number(match[1]), match[2] && Number(match[2])];
    const thread = number === DELETED_NUMBER ? undefined
      : world.threads.find((entry) => number ? entry.courseId === first && entry.number === number : entry.id === first);
    return thread ? json(200, { thread: threadJson(thread, true), users: usersOf([thread]) }) : missing("Thread");
  }
  if ((match = /^courses\/(\d+)\/lessons$/.exec(path))) {
    const id = Number(match[1]);
    return json(200, {
      lessons: world.lessons.filter((entry) => entry.courseId === id).map((entry) => lessonJson(entry, false)),
      modules: modules(id).map((name) => ({ course_id: id, id: moduleId(id, name), name })),
    });
  }
  if ((match = /^lessons\/slides\/(\d+)$/.exec(path))) {
    const id = Number(match[1]);
    const parent = world.lessons.find((entry) => entry.slides.some((slide) => slide.id === id));
    return parent ? json(200, { slide: slideJson(parent, parent.slides.find((slide) => slide.id === id)!, parent.slides.findIndex((slide) => slide.id === id)) }) : missing("Slide");
  }
  if (/^lessons\/slides\/\d+\/questions$/.test(path)) return json(200, { questions: [] });
  if (/^lessons\/slides\/\d+\/questions\/responses$/.test(path)) return json(200, { responses: [] });
  if ((match = /^lessons\/(\d+)$/.exec(path))) {
    const found = lesson(match[1]);
    return found ? json(200, { lesson: lessonJson(found, true) }) : missing("Lesson");
  }
  if ((match = /^lessons\/(\d+)\/attempts\/\d+$/.exec(path))) {
    const found = lesson(match[1]);
    const attempts = found?.submission ? [{ id: found.id * 10, lesson_id: found.id, mark_override: null, submitted_at: found.submission.at, user_id: ME.id }] : [];
    return json(200, { attempts, final_id: attempts[0]?.id ?? null });
  }
  if ((match = /^lessons\/(\d+)\/marking_status$/.exec(path))) {
    const submission = lesson(match[1])?.submission;
    if (!submission) return missing("Attempt");
    if (!submission.released) return json(403, { code: "results_unreleased", message: "Results are not released." });
    return json(200, { attempt_result: { mark: submission.mark, user_id: ME.id }, lesson_markable_marking_status: [], slide_totals: { 1: submission.max } });
  }
  if (/^users\/\d+\/profile\/activity$/.test(path)) {
    const courseId = url.searchParams.get("course_id");
    const mine = world.threads.filter((thread) => thread.author === ME.id && (!courseId || thread.courseId === Number(courseId)));
    return json(200, { items: mine.map((thread) => {
      const { code, name } = course(String(thread.courseId))!;
      return { type: "thread", value: { category: thread.category, course_code: code, course_id: thread.courseId, course_name: name, created_at: thread.at, document: thread.body, id: thread.id, is_private: false, title: thread.title, type: thread.type } };
    }) });
  }
  return missing(path);
}
