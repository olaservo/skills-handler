import { describe, it, expect } from "vitest";
import { gunzipSync } from "fflate";
import { extract } from "tar-stream";
import {
  createSkillsHandler,
  createStaticProvider,
  computeSha256,
  SCHEMA_URI_V020,
} from "../src/index";
import type { Skill } from "../src/index";

const testSkills: Skill[] = [
  {
    name: "git-workflow",
    description: "Follow team Git conventions for branching and commits.",
    body: "# Git Workflow\n\nCreate feature branches from `main`.",
    files: ["SKILL.md"],
  },
  {
    name: "code-review",
    description: "Review code for bugs, security issues, and best practices.",
    body: "# Code Review\n\nCheck for security vulnerabilities.",
    files: ["SKILL.md", "references/CHECKLIST.md"],
  },
];

const additionalFiles = {
  "code-review": {
    "references/CHECKLIST.md": "# Checklist\n\n- [ ] Security\n- [ ] Performance",
  },
};

const provider = createStaticProvider(testSkills, additionalFiles);

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

describe("v0.2.0 index emission", () => {
  const handler = createSkillsHandler(provider);

  it("includes the $schema URI at the top level", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.$schema).toBe(SCHEMA_URI_V020);
  });

  it("emits skill-md type for single-file skills", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const body = await res.json();
    const entry = body.skills.find((s: { name: string }) => s.name === "git-workflow");
    expect(entry.type).toBe("skill-md");
    expect(entry.url).toBe("/.well-known/agent-skills/git-workflow/SKILL.md");
    expect(entry.digest).toMatch(DIGEST_RE);
  });

  it("emits archive type for multi-file skills", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const body = await res.json();
    const entry = body.skills.find((s: { name: string }) => s.name === "code-review");
    expect(entry.type).toBe("archive");
    expect(entry.url).toBe("/.well-known/agent-skills/code-review.tar.gz");
    expect(entry.digest).toMatch(DIGEST_RE);
  });

  it("exposes name and description fields", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const body = await res.json();
    for (const entry of body.skills) {
      expect(typeof entry.name).toBe("string");
      expect(typeof entry.description).toBe("string");
      expect(entry.description.length).toBeGreaterThan(0);
    }
  });

  it("does not include legacy files[] field", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const body = await res.json();
    for (const entry of body.skills) {
      expect(entry.files).toBeUndefined();
    }
  });
});

describe("v0.2.0 distributionType override", () => {
  const overrideProvider = createStaticProvider([
    {
      name: "single-but-archived",
      description: "Single-file skill explicitly forced to archive type.",
      body: "# Hello",
      files: ["SKILL.md"],
      distributionType: "archive",
    },
  ]);

  it("respects an explicit distributionType=archive override on a single-file skill", async () => {
    const handler = createSkillsHandler(overrideProvider);
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const body = await res.json();
    const entry = body.skills[0];
    expect(entry.type).toBe("archive");
    expect(entry.url).toBe(
      "/.well-known/agent-skills/single-but-archived.tar.gz"
    );
  });
});

describe("v0.2.0 routing under each schemaVersion mode", () => {
  it("'both' (default): /.well-known/agent-skills/index.json → v0.2.0; /.well-known/skills/index.json → v0.1.0", async () => {
    const handler = createSkillsHandler(provider);
    const v020 = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const v010 = await handler(
      new Request("http://localhost/.well-known/skills/index.json")
    );
    expect((await v020.json()).$schema).toBe(SCHEMA_URI_V020);
    expect((await v010.json()).$schema).toBeUndefined();
  });

  it("'v0.2.0' only: /.well-known/skills/index.json → 404", async () => {
    const handler = createSkillsHandler(provider, { schemaVersion: "v0.2.0" });
    const res = await handler(
      new Request("http://localhost/.well-known/skills/index.json")
    );
    expect(res.status).toBe(404);
  });

  it("'v0.1.0' only: /.well-known/agent-skills/index.json → 404", async () => {
    const handler = createSkillsHandler(provider, { schemaVersion: "v0.1.0" });
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    expect(res.status).toBe(404);
  });
});

describe("v0.2.0 archive endpoint", () => {
  const handler = createSkillsHandler(provider);

  it("serves application/gzip with Content-Length and Digest headers", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/gzip");
    expect(res.headers.get("Content-Length")).toBeTruthy();
    expect(res.headers.get("Digest")).toMatch(DIGEST_RE);
  });

  it("Digest header value matches the digest in the index", async () => {
    const idxRes = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const idx = await idxRes.json();
    const entry = idx.skills.find((s: { name: string }) => s.name === "code-review");

    const archRes = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    expect(archRes.headers.get("Digest")).toBe(entry.digest);
  });

  it("body sha256 matches the Digest header", async () => {
    const archRes = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    const bytes = new Uint8Array(await archRes.arrayBuffer());
    expect(computeSha256(bytes)).toBe(archRes.headers.get("Digest"));
  });

  it("archive contains SKILL.md and the supporting file", async () => {
    const archRes = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    const bytes = new Uint8Array(await archRes.arrayBuffer());
    const tar = gunzipSync(bytes);

    const names = await new Promise<string[]>((resolve, reject) => {
      const out: string[] = [];
      const ex = extract();
      ex.on("entry", (header, stream, next) => {
        out.push(header.name);
        stream.on("end", next);
        stream.resume();
      });
      ex.on("finish", () => resolve(out));
      ex.on("error", reject);
      ex.end(Buffer.from(tar));
    });
    expect(names.sort()).toEqual([
      "SKILL.md",
      "references/CHECKLIST.md",
    ]);
  });

  it("returns 404 for an unknown skill archive", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/no-such-skill.tar.gz")
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 for an invalid skill name in the archive route", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/Invalid_Name.tar.gz")
    );
    expect(res.status).toBe(400);
  });

  it("emits ARCHIVE_REQUESTED with fileCount and byteLength", async () => {
    const events: unknown[] = [];
    const h = createSkillsHandler(provider, { onEvent: (e) => events.push(e) });
    await h(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    const evt = events[0] as { type: string; fileCount: number; byteLength: number };
    expect(evt.type).toBe("ARCHIVE_REQUESTED");
    expect(evt.fileCount).toBe(2);
    expect(evt.byteLength).toBeGreaterThan(0);
  });

  it("returns byte-identical archive bytes across requests", async () => {
    const a = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    const b = await handler(
      new Request("http://localhost/.well-known/agent-skills/code-review.tar.gz")
    );
    const aBytes = new Uint8Array(await a.arrayBuffer());
    const bBytes = new Uint8Array(await b.arrayBuffer());
    expect(Buffer.from(aBytes).equals(Buffer.from(bBytes))).toBe(true);
  });
});

describe("v0.2.0 SKILL.md endpoint also exposes a Digest header", () => {
  const handler = createSkillsHandler(provider);

  it("includes Digest header on SKILL.md responses", async () => {
    const res = await handler(
      new Request(
        "http://localhost/.well-known/agent-skills/git-workflow/SKILL.md"
      )
    );
    expect(res.headers.get("Digest")).toMatch(DIGEST_RE);
  });

  it("Digest header matches the index digest for the same skill-md entry", async () => {
    const idxRes = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json")
    );
    const idx = await idxRes.json();
    const entry = idx.skills.find((s: { name: string }) => s.name === "git-workflow");

    const skillRes = await handler(
      new Request(
        "http://localhost/.well-known/agent-skills/git-workflow/SKILL.md"
      )
    );
    expect(skillRes.headers.get("Digest")).toBe(entry.digest);
  });
});

describe("v0.2.0 HEAD method", () => {
  const handler = createSkillsHandler(provider);

  it("HEAD on the v0.2.0 index returns 200 (Web Response handles HEAD body suppression)", async () => {
    const res = await handler(
      new Request("http://localhost/.well-known/agent-skills/index.json", {
        method: "HEAD",
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });
});
