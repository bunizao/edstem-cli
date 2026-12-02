// The runtime-neutral Ed client, published as `edstem-cli/core` for other Workers and Node
// programs. Pass an Ed API token and the region's API base URL.
export {
  EdApiError,
  EdAuthExpiredError,
  EdClient,
  type EdClientOptions,
  type FetchLike
} from "./ed/client.js";
export type { Comment, Course, Lesson, LessonModule, LessonSlide, Thread, ThreadMetrics, User, UserWithCourses } from "./ed/models.js";

// The Operation catalog (unicorn ADR-0054): every Ed tool with its schema and a handler that
// takes an EdClient. The interactive show_* views stay in the MCP server.
export { edCatalog, ED_OPERATIONS, POSTING_OPERATIONS, type EdOperation } from "./ed/catalog.js";
export { EdCourseNotFoundError, EdInputError, resolveCourseId, type CourseReference } from "./ed/operations.js";
export type { LessonFile } from "./ed/models.js";

// Sign-in: Ed uses an API token, valid in one region. detectRegion tries all three.
export { detectRegion, ED_REGIONS, isEdRegion, type EdRegion } from "./ed/regions.js";
