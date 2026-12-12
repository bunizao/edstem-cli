// Concise tool descriptions shared by the MCP server and edstem-cli/core.
// Each entry starts with what it returns followed by a "Use [only|first] when ..." sentence.
export const MCP_TOOL_CATALOG = [
  [
    "get_user",
    "Signed-in user and enrolled courses. Use when a request is vague or you need course names/codes; pass the returned id or code as courseId.",
  ],
  [
    "list_courses",
    "Enrolled courses (id, code, name, status; archived omitted unless includeArchived). Use when the user asks what they are enrolled in or names an unresolved course.",
  ],
  [
    "list_lessons",
    "Compact lesson summaries (id, title, module, type, state, progress). Use when the user asks which lessons/modules exist or what is unfinished; filters are case-insensitive (omit or pass all for every value). courseId accepts a numeric ID, a unit code, or part of the unit name.",
  ],
  [
    "list_grades",
    "The user's own grades on submittable lessons (final submission: status, grade, max, submittedAt). Use when the user asks what they got, whether work is marked, or what is unsubmitted. queries filter by lesson/module words; unreleased means staff have not published results.",
  ],
  [
    "get_lessons",
    "Batch of lesson outlines or Markdown. Use when reviewing up to 20 lessons without changing progress.",
  ],
  [
    "get_slides",
    "Batch of slide Markdown previews. Use when reading up to 20 selected slides without changing progress.",
  ],
  [
    "get_lesson",
    "One lesson and its slides. Use when you need slide IDs or structured slide data; pass includeContent=false for compact slide-ID discovery without slide bodies.",
  ],
  [
    "list_lesson_files",
    "Ed-hosted downloadable files for one lesson as resource links. Use when the user wants slides, PDFs, or attachments.",
  ],
  [
    "list_slide_questions",
    "Quiz questions for one slide with one-based choice numbers. Use when the user wants to view or answer a quiz. A question with template and no answers is a custom question: show it, but it cannot be answered here.",
  ],
  [
    "list_slide_responses",
    "Saved quiz responses for one slide. Use when the user asks what they answered or whether a quiz is submitted.",
  ],
  [
    "list_threads",
    "Compact thread summaries (id, number, title, category, answered state). Use when the user asks what is being discussed; category is top-level and subcategory is second-level, spelled as Ed shows them. Defaults to sort=new (pinned may stay first).",
  ],
  [
    "get_thread_stats",
    "Counts of matching threads, unanswered questions, unread threads and staff answers. Use when only totals are needed. Sum successive pages using meta.nextCursor until complete.",
  ],
  [
    "get_threads",
    "Up to 20 threads with per-ID errors. Use when reading multiple global IDs. Check truncated previews with read_thread or use view=triage for staff reply status.",
  ],
  [
    "get_thread",
    "One thread with answers and comments (JSON). Use when you need structured thread fields by global threadId; use get_course_thread for course-local #N.",
  ],
  [
    "get_course_thread",
    "One thread by course and course-local #N (JSON). Use when the user gives a course thread number such as #42.",
  ],
  [
    "list_activity",
    "The signed-in user's recent threads, answers, and comments. Use when the user asks what they posted or whether anyone replied.",
  ],
  [
    "mark_lessons_read",
    "Mark matching lessons and slides as read. Use only when the user explicitly asks to mark lessons read or complete; omit queries only with all=true.",
  ],
  [
    "submit_slide_answer",
    "Save one-based choices for one quiz question. Use only when the user has chosen the answer; call submit_slide after to finalise. Only for questions with answers; never for custom (template) questions.",
  ],
  [
    "submit_slide",
    "Submit all saved answers for one quiz slide (usually final). Use only with explicit user intent after saving answers.",
  ],
  [
    "get_slide",
    "One lesson slide as structured JSON. Use when you already have a slideId and need structured fields; prefer read_slide for prose.",
  ],
  [
    "read_thread",
    "One thread with answers and comments as Markdown. Use when the user wants to read a thread by threadId or courseId + number (#N).",
  ],
  [
    "read_lesson",
    "One lesson and its slides as Markdown. Use when the user wants to read or summarise a lesson; pass outline=true for a compact slide index or fromSlide/toSlide to read a slice.",
  ],
  [
    "read_slide",
    "One lesson slide as Markdown. Use when the user wants to read a single slide by slideId.",
  ],
  [
    "list_thread_files",
    "Ed-hosted files attached to a thread, its answers, and comments as resource links. Use when the user wants attachments from a thread.",
  ],
  [
    "search_threads",
    "Threads whose title or body contains every query word (case-insensitive). Use when the user asks about a topic rather than a thread number; pass limit and since to keep scans fast.",
  ],
  [
    "list_modules",
    "Lesson modules of one course with lesson counts. Use when the user asks which weeks/modules exist or to pick a module filter.",
  ],
  [
    "create_thread",
    "Post a new thread as the signed-in user (cannot be removed here). Use only when the user explicitly approves the title and Markdown body.",
  ],
  [
    "reply_thread",
    "Post a reply to a thread or comment as the signed-in user (cannot be removed here). Use only when the user explicitly approves the Markdown body.",
  ],
  [
    "show_forum_catchup",
    "Interactive catch-up view: unread announcements and new/updated threads from the last days (default 14). Use first when the user asks what they missed or what is new.",
  ],
  [
    "show_thread_activity",
    "Interactive weekly chart of new non-announcement threads over recent weeks (default 12), stacked by category. Use when the user asks about forum trends or busiest topics.",
  ],
  [
    "show_lesson_progress",
    "Interactive lesson progress view by released module. Use when the user asks what lessons are left or behind.",
  ],
  [
    "show_lesson_guide",
    "Interactive study guide and practice quiz you wrote from read_lesson (never copy or answer Ed's own quiz questions). Use when the user asks to be taught or quizzed on a lesson.",
  ],
] as const;

export type McpToolName = typeof MCP_TOOL_CATALOG[number][0];

export function toolDescription(name: McpToolName): string {
  return MCP_TOOL_CATALOG.find(([candidate]) => candidate === name)![1];
}
