// app/.well-known/agent-skills/[[...path]]/route.ts
//
// This example uses a file-based provider to load skills from the filesystem.
// Place this file at: app/.well-known/agent-skills/[[...path]]/route.ts
//
// Under the default schemaVersion ("both"), skills are also reachable at
// /.well-known/skills/ for legacy CLI clients that haven't picked up
// RFC v0.2.0 yet.
//
// Directory structure:
// project/
// ├── app/.well-known/agent-skills/[[...path]]/route.ts  (this file)
// └── skills/
//     ├── git-workflow/
//     │   └── SKILL.md
//     └── code-review/
//         ├── SKILL.md
//         └── references/
//             └── CHECKLIST.md

import { createSkillsHandler, createFileProvider } from "skills-handler";
import path from "path";

// Note: createFileProvider is async, so we use top-level await
const provider = await createFileProvider(path.join(process.cwd(), "skills"));

const handler = createSkillsHandler(provider, {
  verboseLogs: process.env.NODE_ENV === "development",
});

export { handler as GET, handler as OPTIONS };
