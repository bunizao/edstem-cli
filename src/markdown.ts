import type { Comment, Lesson, LessonSlide, Thread, User } from "./ed/models.js";
import { EdInputError } from "./ed/operations.js";
import { renderEdXmlToMarkdown } from "./ed/xml.js";

const ED_XML_TAG = /<(?:document|paragraph|heading|list|list-item|link|file|break|code|pre)\b/i;
const TIMESTAMP_FRACTION = /\.\d+(?=Z|[+-]\d{2}:\d{2}|$)/;

export interface LessonMarkdownOptions {
  fromSlide?: number;
  outline?: boolean;
  toSlide?: number;
}

export function validateSlideRange(options: Pick<LessonMarkdownOptions, "fromSlide" | "toSlide">): void {
  const { fromSlide, toSlide } = options;
  if (fromSlide !== undefined && (!Number.isInteger(fromSlide) || fromSlide < 1)) {
    throw new EdInputError("fromSlide must be a positive integer.");
  }
  if (toSlide !== undefined && (!Number.isInteger(toSlide) || toSlide < 1)) {
    throw new EdInputError("toSlide must be a positive integer.");
  }
  if (fromSlide !== undefined && toSlide !== undefined && fromSlide > toSlide) {
    throw new EdInputError(`Invalid slide range: fromSlide (${fromSlide}) must be <= toSlide (${toSlide}).`);
  }
}

export function threadToMarkdown(thread: Thread, options: { includePost?: boolean } = {}): string {
  const lines = [`# #${thread.number} ${thread.title}`, ""];
  addMetadata(lines, "Thread ID", thread.id);
  addMetadata(lines, "Course ID", thread.courseId);
  addMetadata(lines, "Author", authorName(thread.author, thread.isAnonymous));
  addMetadata(lines, "Category", [thread.category, thread.subcategory].filter(Boolean).join(" / "));
  addMetadata(lines, "Created", formatTimestamp(thread.createdAt));
  addMetadata(lines, "Updated", formatTimestamp(thread.updatedAt));
  addMetadata(lines, "Flags", threadFlags(thread).join(", "));
  if (options.includePost !== false) lines.push("", "## Post", "", renderEdText(thread.document || thread.content), "");
  else lines.push("");
  appendComments(lines, "Answers", thread.answers);
  appendComments(lines, "Comments", thread.comments);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function lessonToMarkdown(lesson: Lesson, options: LessonMarkdownOptions = {}): string {
  validateSlideRange(options);
  const lines = [`# ${lesson.title}`, ""];
  addMetadata(lines, "Lesson ID", lesson.id);
  addMetadata(lines, "Course ID", lesson.courseId);
  addMetadata(lines, "Module", lesson.moduleName);
  addMetadata(lines, "Type", lesson.type);
  addMetadata(lines, "Status", lesson.status);
  if (lesson.outline) {
    lines.push("", "## Outline", "", renderEdText(lesson.outline, 2), "");
  }

  const numberedSlides = lesson.slides.map((slide, idx) => ({
    num: idx + 1,
    slide,
  }));
  const totalSlides = numberedSlides.length;

  const hasRange = options.fromSlide !== undefined || options.toSlide !== undefined;
  if (hasRange) {
    if (totalSlides === 0) {
      throw new EdInputError("Cannot select a slide range because this lesson has no slides.");
    }
    if (options.fromSlide !== undefined && options.fromSlide > totalSlides) {
      throw new EdInputError(
        `fromSlide (${options.fromSlide}) exceeds the number of slides (${totalSlides}).`
      );
    }
    if (options.toSlide !== undefined && options.toSlide > totalSlides) {
      throw new EdInputError(
        `toSlide (${options.toSlide}) exceeds the number of slides (${totalSlides}).`
      );
    }
  }

  const from = options.fromSlide ?? 1;
  const to = options.toSlide ?? totalSlides;
  const selectedSlides = hasRange ? numberedSlides.slice(from - 1, to) : numberedSlides;

  if (options.outline) {
    lines.push(
      "",
      hasRange ? `## Slides (${from}-${to} of ${totalSlides})` : `## Slides (${totalSlides})`,
      ""
    );
    for (const { num, slide } of selectedSlides) {
      const meta = [
        `slide ${slide.id}`,
        slide.type,
        slide.status,
      ].filter(Boolean).join(", ");
      lines.push(`- ${num}. ${slideTitle(slide, num)} (${meta})`);
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  lines.push("", "## Slides", "");
  if (hasRange) {
    lines.push(`Showing slides ${from}-${to} of ${totalSlides}.`, "");
  }
  for (const { num, slide } of selectedSlides) {
    lines.push(`### ${num}. ${slideTitle(slide, num)}`, "");
    addMetadata(lines, "Slide ID", slide.id);
    addMetadata(lines, "Type", slide.type);
    addMetadata(lines, "Status", slide.status);
    if (slide.content) {
      lines.push("", renderEdText(slide.content, 2), "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function slideToMarkdown(slide: LessonSlide): string {
  const lines = [`# ${slideTitle(slide)}`, ""];
  addMetadata(lines, "Slide ID", slide.id);
  addMetadata(lines, "Lesson ID", slide.lessonId);
  addMetadata(lines, "Course ID", slide.courseId);
  addMetadata(lines, "Index", slide.index);
  addMetadata(lines, "Type", slide.type);
  addMetadata(lines, "Status", slide.status);
  if (slide.fileUrl) {
    lines.push("", `File: [${slideTitle(slide)}](${slide.fileUrl})`);
  }
  if (slide.content) {
    lines.push("", renderEdText(slide.content));
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderEdText(source: string, headingOffset = 0): string {
  if (!source.includes("<") || !ED_XML_TAG.test(source)) {
    return source;
  }
  if (/<document\b/i.test(source) && !/<\/document>/i.test(source)) {
    return source;
  }
  try {
    return renderEdXmlToMarkdown(source, headingOffset);
  } catch {
    return source;
  }
}

function appendComments(lines: string[], title: string, comments: Comment[]): void {
  if (comments.length === 0) return;
  lines.push(`## ${title}`, "");
  for (const comment of comments) {
    appendComment(lines, comment, 0);
  }
  lines.push("");
}

function appendComment(lines: string[], comment: Comment, depth: number): void {
  const indent = "  ".repeat(depth);
  const markers = [
    isStaff(comment.author) ? "staff" : "",
    comment.isEndorsed ? "endorsed" : "",
    comment.isAnonymous ? "anonymous" : "",
    comment.voteCount ? `${comment.voteCount > 0 ? "+" : ""}${comment.voteCount}` : "",
  ].filter(Boolean);
  const suffix = markers.length ? ` [${markers.join(", ")}]` : "";
  const ts = formatTimestamp(comment.createdAt);
  const timestamp = ts ? ` - ${ts}` : "";
  lines.push(`${indent}- **${authorName(comment.author, comment.isAnonymous)}**${suffix}${timestamp}`);
  const body = renderEdText(comment.document || comment.content);
  if (body) {
    for (const line of body.split("\n")) {
      lines.push(line ? `${indent}  ${line}` : "");
    }
  }
  comment.comments.forEach((child) => appendComment(lines, child, depth + 1));
}

function formatTimestamp(value: string): string {
  return value ? value.replace(TIMESTAMP_FRACTION, "") : "";
}

function addMetadata(lines: string[], label: string, value: string | number): void {
  if (value !== "" && value !== 0) {
    lines.push(`- **${label}:** ${value}`);
  }
}

function slideTitle(slide: LessonSlide, displayIndex?: number): string {
  return slide.title || `Slide ${displayIndex ?? (slide.index || 1)}`;
}

function authorName(user: User | null, anonymous: boolean): string {
  if (anonymous) return "Anonymous";
  return user?.name || "Unknown";
}

function isStaff(user: User | null): boolean {
  return Boolean(user && ["admin", "ta", "tutor"].includes(user.courseRole));
}

function threadFlags(thread: Thread): string[] {
  return [
    thread.isPinned ? "pinned" : "",
    thread.isPrivate ? "private" : "",
    thread.isAnswered ? "answered" : "",
    thread.isEndorsed ? "endorsed" : "",
    thread.isAnonymous ? "anonymous" : "",
    thread.isLocked ? "locked" : "",
  ].filter(Boolean);
}
