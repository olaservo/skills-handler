/**
 * Skill name validation pattern.
 * - 1-64 characters
 * - Lowercase alphanumeric and hyphens only (a-z, 0-9, -)
 * - Must not start or end with a hyphen
 * - Must not contain consecutive hyphens
 */
export const SKILL_NAME_PATTERN = /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/;

/**
 * Maximum length for skill description.
 */
export const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * Schema URI for the v0.2.0 discovery index. Required as the top-level
 * `$schema` field on RFC v0.2.0 indexes.
 */
export const SCHEMA_URI_V020 =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json" as const;

/**
 * Distribution type for a skill entry, per RFC v0.2.0 §Distribution Guidance.
 * - "skill-md": single SKILL.md file served at a URL
 * - "archive": multi-file skill bundled as a tar.gz (or zip) archive
 */
export type DistributionType = "skill-md" | "archive";

/**
 * Schema version emitted by the handler.
 * - "v0.2.0": emit RFC v0.2.0 with $schema, type, url, digest at /.well-known/agent-skills/
 * - "v0.1.0": emit legacy index with files[] at /.well-known/skills/
 * - "both": emit v0.2.0 at /.well-known/agent-skills/ AND v0.1.0 at /.well-known/skills/
 */
export type SchemaVersion = "v0.2.0" | "v0.1.0" | "both";

/**
 * Represents the frontmatter metadata of a SKILL.md file.
 */
export interface SkillFrontmatter {
  /** Skill identifier (1-64 chars, lowercase alphanumeric and hyphens) */
  name: string;
  /** Brief description of the skill and when to use it (max 1024 chars) */
  description: string;
}

/**
 * Represents a skill with its full content.
 */
export interface Skill extends SkillFrontmatter {
  /** The markdown body of the SKILL.md (instructions) */
  body: string;
  /** List of all files in the skill directory, relative to skill root */
  files: string[];
  /**
   * Optional override for the v0.2.0 distribution type.
   * If omitted, the handler auto-detects: `files === ["SKILL.md"]` → "skill-md",
   * otherwise "archive".
   */
  distributionType?: DistributionType;
}

/**
 * Skill entry in the v0.1.0 discovery index (index.json).
 *
 * @deprecated Prefer {@link SkillIndexEntryV020}. Kept for back-compat with
 * legacy CLI consumers; served at `/.well-known/skills/` when
 * `schemaVersion` is `"v0.1.0"` or `"both"`.
 */
export interface SkillIndexEntry {
  /** Skill identifier */
  name: string;
  /** Brief description */
  description: string;
  /** Array of all files in the skill directory */
  files: string[];
}

/** Alias for {@link SkillIndexEntry}, the v0.1.0 entry shape. */
export type SkillIndexEntryV010 = SkillIndexEntry;

/**
 * The v0.1.0 discovery index served at /.well-known/skills/index.json.
 *
 * @deprecated Prefer {@link IndexV020}. See {@link SkillIndexEntry}.
 */
export interface SkillIndex {
  skills: SkillIndexEntry[];
}

/** Alias for {@link SkillIndex}, the v0.1.0 index shape. */
export type IndexV010 = SkillIndex;

/**
 * Skill entry in the v0.2.0 discovery index (index.json).
 *
 * Per RFC v0.2.0, every entry has a `type` (`"skill-md"` or `"archive"`),
 * a `url` (resolved per RFC 3986 against the index URL), and a `digest`
 * (`sha256:{64 hex chars}`) covering the served bytes.
 */
export interface SkillIndexEntryV020 {
  /** Skill identifier (1-64 chars, lowercase alphanumeric and hyphens) */
  name: string;
  /** Distribution type for this entry */
  type: DistributionType;
  /** Brief description */
  description: string;
  /** URL of the served artifact (path-absolute, resolved against the index URL) */
  url: string;
  /** SHA-256 of the served bytes, formatted as `sha256:{hex}` */
  digest: `sha256:${string}`;
}

/**
 * The v0.2.0 discovery index served at /.well-known/agent-skills/index.json.
 */
export interface IndexV020 {
  /** Schema URI; must equal {@link SCHEMA_URI_V020}. */
  $schema: typeof SCHEMA_URI_V020;
  skills: SkillIndexEntryV020[];
}

/**
 * A skill provider that supplies skill definitions programmatically.
 */
export interface SkillProvider {
  /**
   * Returns all available skills.
   */
  getSkills(): Promise<Skill[]> | Skill[];

  /**
   * Returns the content of a specific file within a skill.
   * @param skillName The skill identifier
   * @param filePath The file path relative to the skill directory
   * @returns The file content as a string, or null if not found
   */
  getSkillFile(
    skillName: string,
    filePath: string
  ): Promise<string | null> | string | null;
}

/**
 * Configuration options for the skills handler.
 */
export interface SkillsHandlerConfig {
  /**
   * Base path for the skills endpoints.
   *
   * Defaults to `"/.well-known/agent-skills"` (RFC v0.2.0 primary URI).
   * When `schemaVersion` is `"both"` (the default), the legacy path
   * `/.well-known/skills/` is also served with v0.1.0 output.
   *
   * If you set a custom `basePath`, only that path is honored and only the
   * v0.2.0 schema is served at it (no implicit legacy alias).
   */
  basePath?: string;

  /**
   * Schema version emitted by the handler.
   *
   * - `"both"` (default): serve v0.2.0 at `/.well-known/agent-skills/`
   *   and v0.1.0 at `/.well-known/skills/`. Safest for production —
   *   becomes RFC v0.2.0 compliant for new clients while keeping legacy
   *   CLI consumers working.
   * - `"v0.2.0"`: only the v0.2.0 endpoint is served.
   * - `"v0.1.0"`: only the legacy endpoint is served.
   *
   * @default "both"
   */
  schemaVersion?: SchemaVersion;

  /**
   * Enable verbose logging.
   * @default false
   */
  verboseLogs?: boolean;

  /**
   * Custom cache control header value.
   * @default "public, max-age=3600"
   */
  cacheControl?: string;

  /**
   * CORS origin configuration.
   * Set to "*" for open access, or specify allowed origins.
   * Set to false to disable CORS headers.
   * @default "*"
   */
  cors?: string | string[] | false;

  /**
   * Callback for events (useful for analytics/telemetry).
   */
  onEvent?: (event: SkillsEvent) => void;
}

/**
 * Event types emitted by the skills handler.
 */
export type SkillsEventType =
  | "INDEX_REQUESTED"
  | "SKILL_REQUESTED"
  | "FILE_REQUESTED"
  | "ARCHIVE_REQUESTED"
  | "NOT_FOUND"
  | "ERROR";

/**
 * Base event structure.
 */
export interface SkillsEventBase {
  type: SkillsEventType;
  timestamp: number;
  path: string;
}

/**
 * Index request event.
 */
export interface IndexRequestedEvent extends SkillsEventBase {
  type: "INDEX_REQUESTED";
  skillCount: number;
  /**
   * Schema version that was served for this request.
   * `"v0.2.0"` for `/.well-known/agent-skills/`, `"v0.1.0"` for the legacy path.
   */
  schemaVersion: "v0.2.0" | "v0.1.0";
}

/**
 * Skill request event.
 */
export interface SkillRequestedEvent extends SkillsEventBase {
  type: "SKILL_REQUESTED";
  skillName: string;
}

/**
 * File request event.
 */
export interface FileRequestedEvent extends SkillsEventBase {
  type: "FILE_REQUESTED";
  skillName: string;
  filePath: string;
}

/**
 * Archive request event — emitted when a v0.2.0 `.tar.gz` artifact is served.
 */
export interface ArchiveRequestedEvent extends SkillsEventBase {
  type: "ARCHIVE_REQUESTED";
  skillName: string;
  /** Number of files included in the archive. */
  fileCount: number;
  /** Size of the served gzipped archive, in bytes. */
  byteLength: number;
}

/**
 * Not found event.
 */
export interface NotFoundEvent extends SkillsEventBase {
  type: "NOT_FOUND";
  skillName?: string;
  filePath?: string;
}

/**
 * Error event.
 */
export interface ErrorEvent extends SkillsEventBase {
  type: "ERROR";
  error: Error;
  context?: Record<string, unknown>;
}

/**
 * Union of all event types.
 */
export type SkillsEvent =
  | IndexRequestedEvent
  | SkillRequestedEvent
  | FileRequestedEvent
  | ArchiveRequestedEvent
  | NotFoundEvent
  | ErrorEvent;

/**
 * HTTP handler function signature (Web API compatible).
 */
export type SkillsHandler = (request: Request) => Promise<Response> | Response;

/**
 * Validates a skill name against the specification.
 */
export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name);
}

/**
 * Validates a skill's frontmatter.
 */
export function validateSkillFrontmatter(
  frontmatter: unknown
): frontmatter is SkillFrontmatter {
  if (typeof frontmatter !== "object" || frontmatter === null) {
    return false;
  }

  const fm = frontmatter as Record<string, unknown>;

  if (typeof fm.name !== "string" || !isValidSkillName(fm.name)) {
    return false;
  }

  if (
    typeof fm.description !== "string" ||
    fm.description.length === 0 ||
    fm.description.length > MAX_DESCRIPTION_LENGTH
  ) {
    return false;
  }

  return true;
}

/**
 * Validates a file path from the files array.
 * - Must not be empty
 * - Must not start with /
 * - Must not contain ..
 * - Must use forward slashes
 * - Must contain only printable ASCII (0x20-0x7E), excluding \, ?, #, [, ]
 */
export function isValidFilePath(path: string): boolean {
  if (!path || path.length === 0) return false;
  if (path.startsWith("/")) return false;
  if (path.includes("..")) return false;
  if (path.includes("\\")) return false;

  // Check for invalid characters
  const invalidChars = /[?#\[\]\x00-\x1f\x7f-\xff]/;
  if (invalidChars.test(path)) return false;

  return true;
}
