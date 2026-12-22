// Concise tool descriptions shared by the MCP server and edstem-cli/core.
// Each entry starts with what it returns followed by a "Use [only|first] when ..." sentence.
export const MCP_TOOL_CATALOG = [
  [
    "get_user",
    "Current identity and courses. Use when resolving a course or user.",
  ],
  [
    "list_courses",
    "Enrolled courses. Use when resolving names or codes. Archived courses are optional.",
  ],
  [
    "list_lessons",
    "Lesson summaries and progress. Use when listing lessons by ID, a unit code, or part of the unit name.",
  ],
  [
    "list_grades",
    "The user's own grades and submission status. Use when the user asks what they got or what is unsubmitted. Unreleased grades are hidden.",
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
    "Lesson and slide data. Use when finding slide IDs with includeContent=false.",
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
    "Thread summaries. Use when browsing discussions. The category is top-level. Request includeMeta for continuation.",
  ],
  [
    "get_thread_stats",
    "Forum counts and trends. Use when only statistics are needed. Follow nextCursor for more pages.",
  ],
  [
    "get_threads",
    "Batch previews with per-ID errors. Use when reading up to 20 threads. Check truncated and remainingIds.",
  ],
  [
    "get_thread",
    "Structured thread and replies. Use when given a global thread ID.",
  ],
  [
    "get_course_thread",
    "Structured thread and replies. Use when given a course and local #N.",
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
    "Structured slide. Use when reading fields by slide ID.",
  ],
  [
    "read_thread",
    "Thread Markdown. Use when reading by global ID or by course and #N.",
  ],
  [
    "read_lesson",
    "Lesson Markdown. Use when reading a lesson, outline or slide range.",
  ],
  [
    "read_slide",
    "Slide Markdown. Use when reading one slide by ID.",
  ],
  [
    "list_thread_files",
    "Ed-hosted files attached to a thread, its answers, and comments as resource links. Use when the user wants attachments from a thread.",
  ],
  [
    "search_threads",
    "All words in title or body. Use when finding a topic. Request includeMeta for continuation.",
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
