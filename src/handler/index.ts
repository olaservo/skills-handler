import type {
  Skill,
  SkillProvider,
  SkillsHandlerConfig,
  SkillsHandler,
  SkillIndex,
  IndexV020,
  SkillIndexEntryV020,
  DistributionType,
} from "../types.js";
import {
  isValidSkillName,
  isValidFilePath,
  SCHEMA_URI_V020,
} from "../types.js";
import { computeSha256 } from "../lib/digest.js";
import { buildSkillArchive } from "../lib/archive.js";

const DEFAULT_CACHE_CONTROL = "public, max-age=3600";
const DEFAULT_V020_BASE = "/.well-known/agent-skills";
const DEFAULT_V010_BASE = "/.well-known/skills";

/**
 * Creates a skills handler that serves Agent Skills via well-known URIs.
 *
 * @example Next.js App Router: `app/.well-known/agent-skills/[[...path]]/route.ts`
 * ```typescript
 * import { createSkillsHandler, createStaticProvider } from "skills-handler";
 *
 * const handler = createSkillsHandler(
 *   createStaticProvider([
 *     {
 *       name: "git-workflow",
 *       description: "Follow team Git conventions for branching and commits.",
 *       body: "# Git Workflow\n\nCreate feature branches from `main`...",
 *       files: ["SKILL.md"],
 *     },
 *   ])
 * );
 *
 * export { handler as GET };
 * ```
 *
 * Default behavior (`schemaVersion: "both"`):
 * - `GET /.well-known/agent-skills/index.json` — RFC v0.2.0 discovery index
 * - `GET /.well-known/agent-skills/{name}/SKILL.md` — Skill instructions
 * - `GET /.well-known/agent-skills/{name}.tar.gz` — Multi-file skill archive
 * - `GET /.well-known/skills/index.json` — Legacy v0.1.0 index (for older clients)
 * - `GET /.well-known/skills/{name}/SKILL.md` — Skill instructions (legacy path)
 */
export function createSkillsHandler(
  provider: SkillProvider,
  config: SkillsHandlerConfig = {}
): SkillsHandler {
  const {
    basePath,
    schemaVersion = "both",
    verboseLogs = false,
    cacheControl = DEFAULT_CACHE_CONTROL,
    cors = "*",
    onEvent,
  } = config;

  // Resolve the active base path(s) given schemaVersion and any user override.
  //
  // Rules:
  // - If `basePath` is explicit, that is the *only* base. Schema is determined
  //   by `schemaVersion`: 'v0.1.0' → legacy emission at the explicit path;
  //   'v0.2.0' or 'both' → v0.2.0 emission at the explicit path (no legacy alias
  //   when basePath is custom).
  // - If `basePath` is unset:
  //     'v0.2.0' → v0.2.0 served at /.well-known/agent-skills/
  //     'v0.1.0' → v0.1.0 served at /.well-known/skills/
  //     'both'   → v0.2.0 at /.well-known/agent-skills/ AND
  //                v0.1.0 at /.well-known/skills/ (the legacy alias)
  const explicitBase = basePath !== undefined;
  const v020Base: string | null = (() => {
    if (schemaVersion === "v0.1.0") return null;
    return (explicitBase ? basePath! : DEFAULT_V020_BASE).replace(/\/$/, "");
  })();
  const v010Base: string | null = (() => {
    if (schemaVersion === "v0.2.0") return null;
    if (schemaVersion === "v0.1.0") {
      return (explicitBase ? basePath! : DEFAULT_V010_BASE).replace(/\/$/, "");
    }
    // schemaVersion === "both"
    if (explicitBase) return null; // custom basePath gets v0.2.0 only
    return DEFAULT_V010_BASE;
  })();

  const log = verboseLogs
    ? (...args: unknown[]) => console.log("[skills-handler]", ...args)
    : () => {};

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function emitEvent(event: Record<string, any> & { type: string; path: string }): void {
    if (onEvent) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onEvent({ ...event, timestamp: Date.now() } as any);
    }
  }

  /**
   * Creates response headers with CORS and caching.
   */
  function createHeaders(contentType: string): Headers {
    const headers = new Headers({
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    });

    if (cors !== false) {
      const origin = Array.isArray(cors) ? cors.join(", ") : cors;
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Content-Type");
    }

    return headers;
  }

  /**
   * Handles OPTIONS requests for CORS preflight.
   */
  function handleOptions(): Response {
    const headers = createHeaders("text/plain");
    headers.set("Content-Length", "0");
    return new Response(null, { status: 204, headers });
  }

  /**
   * Serves the v0.1.0 (legacy) skills index.
   */
  async function serveIndexV010(requestPath: string): Promise<Response> {
    try {
      const skills = await provider.getSkills();

      const index: SkillIndex = {
        skills: skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
          files: skill.files,
        })),
      };

      log(`Serving v0.1.0 index with ${skills.length} skills`);

      emitEvent({
        type: "INDEX_REQUESTED",
        path: requestPath,
        skillCount: skills.length,
        schemaVersion: "v0.1.0",
      });

      return new Response(JSON.stringify(index, null, 2), {
        status: 200,
        headers: createHeaders("application/json"),
      });
    } catch (error) {
      log("Error serving v0.1.0 index:", error);
      emitEvent({
        type: "ERROR",
        path: requestPath,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: createHeaders("application/json") }
      );
    }
  }

  /**
   * Serves the v0.2.0 RFC discovery index.
   *
   * For each skill, computes the distribution type and the SHA-256 digest
   * of the bytes that would be served if the consumer fetched the artifact.
   * The digest is computed from the same code path that serves the bytes
   * (reconstructSkillMd / buildSkillArchive), so consumers can verify
   * integrity end-to-end.
   */
  async function serveIndexV020(
    requestPath: string,
    activeBase: string
  ): Promise<Response> {
    try {
      const skills = await provider.getSkills();

      const entries: SkillIndexEntryV020[] = await Promise.all(
        skills.map((skill) => buildIndexEntry(skill, activeBase))
      );

      const index: IndexV020 = {
        $schema: SCHEMA_URI_V020,
        skills: entries,
      };

      log(`Serving v0.2.0 index with ${skills.length} skills`);

      emitEvent({
        type: "INDEX_REQUESTED",
        path: requestPath,
        skillCount: skills.length,
        schemaVersion: "v0.2.0",
      });

      return new Response(JSON.stringify(index, null, 2), {
        status: 200,
        headers: createHeaders("application/json"),
      });
    } catch (error) {
      log("Error serving v0.2.0 index:", error);
      emitEvent({
        type: "ERROR",
        path: requestPath,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: createHeaders("application/json") }
      );
    }
  }

  /**
   * Builds a single v0.2.0 index entry for a skill, computing the digest
   * over the actual bytes that would be served.
   */
  async function buildIndexEntry(
    skill: Skill,
    activeBase: string
  ): Promise<SkillIndexEntryV020> {
    const type = pickDistributionType(skill);
    if (type === "skill-md") {
      const bytes = new TextEncoder().encode(reconstructSkillMd(skill));
      return {
        name: skill.name,
        type,
        description: skill.description,
        url: `${activeBase}/${skill.name}/SKILL.md`,
        digest: computeSha256(bytes),
      };
    }
    // archive
    const archive = await buildArchiveForSkill(skill);
    return {
      name: skill.name,
      type,
      description: skill.description,
      url: `${activeBase}/${skill.name}.tar.gz`,
      digest: computeSha256(archive),
    };
  }

  /**
   * Builds the .tar.gz bytes for a skill by reading every file via the
   * provider. SKILL.md is reconstructed from frontmatter+body to keep the
   * served archive consistent with the served SKILL.md endpoint.
   */
  async function buildArchiveForSkill(skill: Skill): Promise<Uint8Array> {
    const skillMdBytes = new TextEncoder().encode(reconstructSkillMd(skill));
    return buildSkillArchive({
      files: skill.files,
      skillMdBytes,
      loadFile: async (relPath: string) => {
        const content = await provider.getSkillFile(skill.name, relPath);
        if (content === null) return null;
        // Provider files are surfaced as strings (utf-8). Binary skill
        // assets are not currently supported end-to-end across the
        // ecosystem (cf. vercel-labs/skills #953); when that is fixed
        // upstream, the provider interface can grow a Uint8Array variant
        // and this conversion will become a fallback.
        return new TextEncoder().encode(content);
      },
    });
  }

  /**
   * Serves a skill's .tar.gz archive (v0.2.0 'archive' type).
   */
  async function serveSkillArchive(
    skillName: string,
    requestPath: string
  ): Promise<Response> {
    try {
      const skills = await provider.getSkills();
      const skill = skills.find((s) => s.name === skillName);

      if (!skill) {
        log(`Skill not found for archive: ${skillName}`);
        emitEvent({ type: "NOT_FOUND", path: requestPath, skillName });
        return new Response(
          JSON.stringify({ error: "Skill not found" }),
          { status: 404, headers: createHeaders("application/json") }
        );
      }

      const archive = await buildArchiveForSkill(skill);
      const digest = computeSha256(archive);

      log(`Serving archive for: ${skillName} (${archive.byteLength} bytes)`);
      emitEvent({
        type: "ARCHIVE_REQUESTED",
        path: requestPath,
        skillName,
        fileCount: skill.files.length,
        byteLength: archive.byteLength,
      });

      const headers = createHeaders("application/gzip");
      headers.set("Content-Length", String(archive.byteLength));
      headers.set("Digest", digest);
      // The cast bridges Uint8Array<ArrayBufferLike> (TS 5.7+ generic) to
      // BodyInit (Web Response expects ArrayBuffer-backed views). Runtime
      // is correct — a Uint8Array is always a valid Response body.
      return new Response(archive as BodyInit, { status: 200, headers });
    } catch (error) {
      log(`Error serving archive for ${skillName}:`, error);
      emitEvent({
        type: "ERROR",
        path: requestPath,
        error: error instanceof Error ? error : new Error(String(error)),
        context: { skillName },
      });
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: createHeaders("application/json") }
      );
    }
  }

  /**
   * Resolves the v0.2.0 distribution type for a skill: explicit override
   * wins; otherwise auto-detect from the file list per RFC §Distribution
   * Guidance ("simple skills with only SKILL.md SHOULD use type: skill-md").
   */
  function pickDistributionType(skill: Skill): DistributionType {
    if (skill.distributionType) return skill.distributionType;
    if (skill.files.length === 1 && skill.files[0] === "SKILL.md") {
      return "skill-md";
    }
    return "archive";
  }

  /**
   * Serves a skill's SKILL.md file.
   */
  async function serveSkillMd(
    skillName: string,
    requestPath: string
  ): Promise<Response> {
    try {
      const skills = await provider.getSkills();
      const skill = skills.find((s) => s.name === skillName);

      if (!skill) {
        log(`Skill not found: ${skillName}`);
        emitEvent({ type: "NOT_FOUND", path: requestPath, skillName });
        return new Response(
          JSON.stringify({ error: "Skill not found" }),
          { status: 404, headers: createHeaders("application/json") }
        );
      }

      // Reconstruct the SKILL.md file
      const content = reconstructSkillMd(skill);
      const digest = computeSha256(content);

      log(`Serving SKILL.md for: ${skillName}`);
      emitEvent({
        type: "SKILL_REQUESTED",
        path: requestPath,
        skillName,
      });

      const headers = createHeaders("text/markdown; charset=utf-8");
      headers.set("Digest", digest);
      return new Response(content, { status: 200, headers });
    } catch (error) {
      log(`Error serving SKILL.md for ${skillName}:`, error);
      emitEvent({
        type: "ERROR",
        path: requestPath,
        error: error instanceof Error ? error : new Error(String(error)),
        context: { skillName },
      });
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: createHeaders("application/json") }
      );
    }
  }

  /**
   * Serves a skill's supporting file.
   */
  async function serveSkillFile(
    skillName: string,
    filePath: string,
    requestPath: string
  ): Promise<Response> {
    try {
      const content = await provider.getSkillFile(skillName, filePath);

      if (content === null) {
        log(`File not found: ${skillName}/${filePath}`);
        emitEvent({
          type: "NOT_FOUND",
          path: requestPath,
          skillName,
          filePath,
        });
        return new Response(
          JSON.stringify({ error: "File not found" }),
          { status: 404, headers: createHeaders("application/json") }
        );
      }

      log(`Serving file: ${skillName}/${filePath}`);
      emitEvent({
        type: "FILE_REQUESTED",
        path: requestPath,
        skillName,
        filePath,
      });

      // Determine content type based on file extension
      const contentType = getContentType(filePath);

      return new Response(content, {
        status: 200,
        headers: createHeaders(contentType),
      });
    } catch (error) {
      log(`Error serving file ${skillName}/${filePath}:`, error);
      emitEvent({
        type: "ERROR",
        path: requestPath,
        error: error instanceof Error ? error : new Error(String(error)),
        context: { skillName, filePath },
      });
      return new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: createHeaders("application/json") }
      );
    }
  }

  /**
   * Creates a redirect response using the request's origin.
   */
  function createRedirect(request: Request, path: string): Response {
    const url = new URL(request.url);
    const redirectUrl = new URL(path, url.origin);
    return new Response(null, {
      status: 302,
      headers: {
        Location: redirectUrl.toString(),
      },
    });
  }

  /**
   * Routes a request whose base has been identified to its serve function.
   */
  async function dispatch(
    request: Request,
    activeBase: string,
    activeSchema: "v0.2.0" | "v0.1.0",
    relativePath: string,
    fullPath: string
  ): Promise<Response> {
    log(`Routing relative path: ${relativePath} (schema=${activeSchema})`);

    // Route: / or empty (root - redirect to index.json)
    if (relativePath === "/" || relativePath === "") {
      return createRedirect(request, `${activeBase}/index.json`);
    }

    // Route: /index.json
    if (relativePath === "/index.json") {
      return activeSchema === "v0.2.0"
        ? serveIndexV020(fullPath, activeBase)
        : serveIndexV010(fullPath);
    }

    // Route: /{skill-name}.tar.gz (v0.2.0 archive only)
    if (activeSchema === "v0.2.0") {
      const archiveMatch = relativePath.match(/^\/([^/]+)\.tar\.gz$/);
      if (archiveMatch) {
        const skillName = archiveMatch[1];
        if (skillName && isValidSkillName(skillName)) {
          return serveSkillArchive(skillName, fullPath);
        } else {
          emitEvent({ type: "NOT_FOUND", path: fullPath, skillName });
          return new Response(
            JSON.stringify({ error: "Invalid skill name" }),
            { status: 400, headers: createHeaders("application/json") }
          );
        }
      }
    }

    // Route: /{skill-name}/SKILL.md
    const skillMdMatch = relativePath.match(/^\/([^/]+)\/SKILL\.md$/);
    if (skillMdMatch) {
      const skillName = skillMdMatch[1];
      if (skillName && isValidSkillName(skillName)) {
        return serveSkillMd(skillName, fullPath);
      } else {
        emitEvent({ type: "NOT_FOUND", path: fullPath, skillName });
        return new Response(
          JSON.stringify({ error: "Invalid skill name" }),
          { status: 400, headers: createHeaders("application/json") }
        );
      }
    }

    // Route: /{skill-name}/{file-path} (other files)
    const skillFileMatch = relativePath.match(/^\/([^/]+)\/(.+)$/);
    if (skillFileMatch) {
      const [, skillName, filePath] = skillFileMatch;
      if (skillName && filePath) {
        if (!isValidSkillName(skillName)) {
          emitEvent({ type: "NOT_FOUND", path: fullPath, skillName });
          return new Response(
            JSON.stringify({ error: "Invalid skill name" }),
            { status: 400, headers: createHeaders("application/json") }
          );
        }
        if (!isValidFilePath(filePath)) {
          emitEvent({ type: "NOT_FOUND", path: fullPath, skillName, filePath });
          return new Response(
            JSON.stringify({ error: "Invalid file path" }),
            { status: 400, headers: createHeaders("application/json") }
          );
        }
        return serveSkillFile(skillName, filePath, fullPath);
      }
    }

    // Route: /{skill-name} (redirect to SKILL.md)
    const skillDirMatch = relativePath.match(/^\/([^/]+)$/);
    if (skillDirMatch) {
      const skillName = skillDirMatch[1];
      if (skillName && isValidSkillName(skillName)) {
        return createRedirect(request, `${activeBase}/${skillName}/SKILL.md`);
      }
    }

    // Not found
    log(`Path not found: ${fullPath}`);
    emitEvent({ type: "NOT_FOUND", path: fullPath });
    return new Response(
      JSON.stringify({ error: "Not found" }),
      { status: 404, headers: createHeaders("application/json") }
    );
  }

  /**
   * Main handler function.
   */
  return async function handler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const fullPath = url.pathname;
    const method = request.method.toUpperCase();

    log(`${method} ${fullPath}`);

    // Handle OPTIONS for CORS
    if (method === "OPTIONS") {
      return handleOptions();
    }

    // Only allow GET and HEAD
    if (method !== "GET" && method !== "HEAD") {
      return new Response(
        JSON.stringify({ error: "Method not allowed" }),
        { status: 405, headers: createHeaders("application/json") }
      );
    }

    // Match against the configured bases. Try v0.2.0 first when both are
    // active, since /.well-known/agent-skills/ is the RFC primary URI.
    let activeBase: string;
    let activeSchema: "v0.2.0" | "v0.1.0";
    let relativePath: string;

    if (
      v020Base !== null &&
      (fullPath === v020Base || fullPath.startsWith(v020Base + "/"))
    ) {
      activeBase = v020Base;
      activeSchema = "v0.2.0";
      relativePath = fullPath.slice(v020Base.length) || "/";
    } else if (
      v010Base !== null &&
      (fullPath === v010Base || fullPath.startsWith(v010Base + "/"))
    ) {
      activeBase = v010Base;
      activeSchema = "v0.1.0";
      relativePath = fullPath.slice(v010Base.length) || "/";
    } else {
      // Path does not match any configured base. Return 404 cleanly rather
      // than reinterpreting another /.well-known/* path under a configured
      // base — that would produce confusing 400 "invalid skill name"
      // responses for valid-looking URLs that simply aren't served here.
      log(`Path not found (no base match): ${fullPath}`);
      emitEvent({ type: "NOT_FOUND", path: fullPath });
      return new Response(
        JSON.stringify({ error: "Not found" }),
        { status: 404, headers: createHeaders("application/json") }
      );
    }

    // Normalize: remove trailing slash except for root
    if (relativePath.length > 1 && relativePath.endsWith("/")) {
      relativePath = relativePath.slice(0, -1);
    }
    // Ensure relativePath starts with /
    if (!relativePath.startsWith("/")) {
      relativePath = "/" + relativePath;
    }

    return dispatch(request, activeBase, activeSchema, relativePath, fullPath);
  };
}

/**
 * Reconstructs a SKILL.md file from a Skill object.
 */
function reconstructSkillMd(skill: Skill): string {
  const frontmatter = `---
name: ${skill.name}
description: ${skill.description}
---`;

  return `${frontmatter}\n\n${skill.body}`;
}

/**
 * Gets the content type for a file based on its extension.
 */
function getContentType(filePath: string): string {
  // Multi-extension cases first.
  if (filePath.toLowerCase().endsWith(".tar.gz")) return "application/gzip";

  const ext = filePath.split(".").pop()?.toLowerCase();

  const contentTypes: Record<string, string> = {
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    json: "application/json",
    yaml: "text/yaml; charset=utf-8",
    yml: "text/yaml; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    py: "text/x-python; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    ts: "text/typescript; charset=utf-8",
    sh: "text/x-shellscript; charset=utf-8",
    bash: "text/x-shellscript; charset=utf-8",
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    xml: "application/xml",
    gz: "application/gzip",
    tgz: "application/gzip",
  };

  return contentTypes[ext ?? ""] ?? "text/plain; charset=utf-8";
}

export { reconstructSkillMd, getContentType };
