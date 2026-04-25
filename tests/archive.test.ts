import { describe, it, expect } from "vitest";
import { gunzipSync } from "fflate";
import { extract } from "tar-stream";
import { buildSkillArchive } from "../src/lib/archive";

const enc = new TextEncoder();

interface ExtractedEntry {
  name: string;
  size: number;
  mtime: Date | undefined;
  uid: number | undefined;
  gid: number | undefined;
  uname: string | undefined;
  gname: string | undefined;
  mode: number | undefined;
  content: Buffer;
}

async function extractTar(tarBytes: Uint8Array): Promise<ExtractedEntry[]> {
  return new Promise((resolve, reject) => {
    const out: ExtractedEntry[] = [];
    const ex = extract();
    ex.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        out.push({
          name: header.name,
          size: header.size ?? 0,
          mtime: header.mtime,
          uid: header.uid,
          gid: header.gid,
          uname: header.uname,
          gname: header.gname,
          mode: header.mode,
          content: Buffer.concat(chunks),
        });
        next();
      });
      stream.on("error", reject);
      stream.resume();
    });
    ex.on("finish", () => resolve(out));
    ex.on("error", reject);
    ex.end(Buffer.from(tarBytes));
  });
}

describe("buildSkillArchive", () => {
  const skillMdBytes = enc.encode(
    "---\nname: example\ndescription: An example skill.\n---\n\n# Example\n"
  );
  const referenceBytes = enc.encode("# Checklist\n\n- [ ] one\n- [ ] two\n");
  const scriptBytes = enc.encode("#!/usr/bin/env bash\necho hello\n");

  const src = {
    files: ["SKILL.md", "references/CHECKLIST.md", "scripts/run.sh"],
    skillMdBytes,
    loadFile: async (p: string): Promise<Uint8Array | null> => {
      if (p === "references/CHECKLIST.md") return referenceBytes;
      if (p === "scripts/run.sh") return scriptBytes;
      return null;
    },
  };

  it("produces byte-identical output across regenerations", async () => {
    const a = await buildSkillArchive(src);
    const b = await buildSkillArchive(src);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("writes a valid gzip with header timestamp = 0", async () => {
    const out = await buildSkillArchive(src);
    // Gzip magic bytes: 0x1f 0x8b
    expect(out[0]).toBe(0x1f);
    expect(out[1]).toBe(0x8b);
    // Bytes 4..7 are the mtime field, little-endian unsigned 32-bit. Should
    // be all zeros — this is the whole point of the fflate { mtime: 0 } call.
    expect(out[4]).toBe(0);
    expect(out[5]).toBe(0);
    expect(out[6]).toBe(0);
    expect(out[7]).toBe(0);
  });

  it("decompresses to a tar containing the expected entries in sorted order", async () => {
    const out = await buildSkillArchive(src);
    const tar = gunzipSync(out);
    const entries = await extractTar(tar);

    expect(entries.map((e) => e.name)).toEqual([
      "SKILL.md",
      "references/CHECKLIST.md",
      "scripts/run.sh",
    ]);

    // SKILL.md content survives roundtrip.
    expect(entries[0]!.content.equals(Buffer.from(skillMdBytes))).toBe(true);
    expect(
      entries[1]!.content.equals(Buffer.from(referenceBytes))
    ).toBe(true);
    expect(entries[2]!.content.equals(Buffer.from(scriptBytes))).toBe(true);
  });

  it("normalizes per-entry headers for determinism", async () => {
    const out = await buildSkillArchive(src);
    const tar = gunzipSync(out);
    const entries = await extractTar(tar);

    for (const e of entries) {
      expect(e.uid).toBe(0);
      expect(e.gid).toBe(0);
      expect(e.uname).toBe("");
      expect(e.gname).toBe("");
      expect(e.mode).toBe(0o644);
      // mtime should be epoch (Date(0)). tar-stream parses it back to Date.
      expect(e.mtime?.getTime()).toBe(0);
    }
  });

  it("sorts caller-supplied files lexicographically before packing", async () => {
    const unsorted = {
      ...src,
      files: ["scripts/run.sh", "SKILL.md", "references/CHECKLIST.md"],
    };
    const out = await buildSkillArchive(unsorted);
    const tar = gunzipSync(out);
    const entries = await extractTar(tar);

    expect(entries.map((e) => e.name)).toEqual([
      "SKILL.md",
      "references/CHECKLIST.md",
      "scripts/run.sh",
    ]);
  });

  it("throws when a non-SKILL.md file is missing", async () => {
    const broken = {
      ...src,
      loadFile: async () => null,
    };
    await expect(buildSkillArchive(broken)).rejects.toThrow(
      /missing file in skill source/i
    );
  });

  it("throws when SKILL.md is not in files[]", async () => {
    const broken = {
      ...src,
      files: ["scripts/run.sh"],
    };
    await expect(buildSkillArchive(broken)).rejects.toThrow(
      /must include 'SKILL\.md'/
    );
  });
});
