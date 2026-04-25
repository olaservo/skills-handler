import type {
  Skill,
  SkillProvider,
  SkillsHandlerConfig,
  SkillsHandler,
  SkillIndex,
} from "../types.js";
import { isValidSkillName, isValidFilePath } from "../types.js";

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
   * TODO(commit 6): wire $schema, per-entry type/url/digest, and archive
   * artifacts. For now this returns 501 so callers see an explicit
   * "not implemented yet" rather than silently degrading to v0.1.0.
   */
  async function serveIndexV020(requestPath: string): Promise<Response> {
    log("v0.2.0 index requested but not yet implemented");
    emitEvent({
      type: "ERROR",
      path: requestPath,
      error: new Error("v0.2.0 index emission not yet implemented"),
    });
    return new Response(
      JSON.stringify({
        error: "v0.2.0 index not yet implemented in this build",
      }),
      { status: 501, headers: createHeaders("application/json") }
    );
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

      log(`Serving SKILL.md for: ${skillName}`);
      emitEvent({
        type: "SKILL_REQUESTED",
        path: requestPath,
        skillName,
      });

      return new Response(content, {
        status: 200,
        headers: createHeaders("text/markdown; charset=utf-8"),
      });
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
        ? serveIndexV020(fullPath)
        : serveIndexV010(fullPath);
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
  };

  return contentTypes[ext ?? ""] ?? "text/plain; charset=utf-8";
}

export { reconstructSkillMd, getContentType };
