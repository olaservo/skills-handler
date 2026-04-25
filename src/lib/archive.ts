import { pack } from "tar-stream";
import { gzipSync } from "fflate";

/**
 * Inputs needed to build a deterministic .tar.gz for a skill.
 */
export interface ArchiveSource {
  /**
   * Relative paths of every file to include in the archive. Must include
   * "SKILL.md". Order does not need to be sorted by the caller — the builder
   * sorts defensively to keep output deterministic.
   */
  files: string[];

  /**
   * Reads the bytes of a non-SKILL.md file. Receives the relative path as
   * provided in `files` and must return the file content. Return null to
   * signal the file is missing — the builder will throw.
   */
  loadFile: (relPath: string) => Promise<Uint8Array | null>;

  /**
   * Bytes for SKILL.md. The handler reconstructs this from
   * frontmatter + body so we accept the bytes directly rather than going
   * through the loadFile path (which providers don't surface SKILL.md from).
   */
  skillMdBytes: Uint8Array;
}

// Fixed timestamp used for every tar entry header AND the gzip header.
// Choice matches the agentskills/build-for-well-known GitHub Action
// (`tar --mtime=@0`, `gzip -n`) so producer outputs are recognizable as
// "deterministic well-known archives" even though byte-identical
// cross-producer parity is not a goal.
const EPOCH_DATE = new Date(0);

const FILE_MODE = 0o644;

/**
 * Build a deterministic .tar.gz of a skill's files.
 *
 * Determinism guarantees, byte-for-byte across regenerations of the same
 * input within a single process and across processes:
 * - Entries written in lexicographically sorted order.
 * - Every entry's mtime, uid, gid set to 0; uname/gname empty.
 * - Every file's mode pinned to 0o644.
 * - Gzip header timestamp pinned to 0 (avoids the Date.now() default in
 *   Node's zlib-based gzippers).
 */
export async function buildSkillArchive(
  src: ArchiveSource
): Promise<Uint8Array> {
  // Sort defensively so callers don't have to.
  const sorted = [...src.files].sort();

  if (!sorted.includes("SKILL.md")) {
    throw new Error("buildSkillArchive: files[] must include 'SKILL.md'");
  }

  // Resolve all bytes upfront. Doing this before opening the tar stream
  // surfaces missing-file errors as plain throws rather than as half-written
  // archives.
  const entries: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const relPath of sorted) {
    let bytes: Uint8Array;
    if (relPath === "SKILL.md") {
      bytes = src.skillMdBytes;
    } else {
      const loaded = await src.loadFile(relPath);
      if (loaded === null) {
        throw new Error(
          `buildSkillArchive: missing file in skill source: ${relPath}`
        );
      }
      bytes = loaded;
    }
    entries.push({ name: relPath, bytes });
  }

  // Build the uncompressed tar in memory. tar-stream's pack() returns a
  // Readable; collect chunks into an array.
  const p = pack();
  const chunks: Buffer[] = [];
  const collected = new Promise<void>((resolve, reject) => {
    p.on("data", (chunk: Buffer) => chunks.push(chunk));
    p.on("end", () => resolve());
    p.on("error", reject);
  });

  for (const e of entries) {
    await new Promise<void>((resolve, reject) => {
      p.entry(
        {
          name: e.name,
          size: e.bytes.byteLength,
          mtime: EPOCH_DATE,
          mode: FILE_MODE,
          uid: 0,
          gid: 0,
          uname: "",
          gname: "",
          type: "file",
        },
        Buffer.from(e.bytes),
        (err) => (err ? reject(err) : resolve())
      );
    });
  }
  p.finalize();
  await collected;

  const tarBytes = Buffer.concat(chunks);

  // Gzip with explicit mtime=0 in the gzip header. fflate's gzipSync writes
  // the mtime field directly into header bytes 4–7 with no Date.now()
  // default, which is the property we picked it for.
  return gzipSync(tarBytes, { mtime: 0, level: 6 });
}
