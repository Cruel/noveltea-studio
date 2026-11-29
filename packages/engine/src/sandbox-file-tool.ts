import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import { resolveInstalledSkills } from "./skills.js";
import type { FileTool } from "./docker-workspace-backend.js";

// Fixed executable entrypoint. Input is JSON over stdin; never a command line
// or a shell program. Only the eight typed file operations can be dispatched.
const tools = ["read", "write", "edit", "move", "delete", "grep", "find", "ls"] as const;
try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 8 * 1024 * 1024) throw new Error("Request exceeds limit.");
    chunks.push(chunk);
  }
  const { tool, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tool: FileTool; params: never };
  if (!tools.includes(tool)) throw new Error("Unknown file tool.");
  const backend = await createLocalWorkspaceBackend({
    storyRoot: "/story",
    installedSkills: await resolveInstalledSkills({ skillsDir: "/opt/noveltea-skills" }),
  });
  const result = await backend[tool](params);
  const output = JSON.stringify({ result });
  if (Buffer.byteLength(output) > 4 * 1024 * 1024) throw new Error("File tool output exceeds limit.");
  process.stdout.write(output);
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : "File tool failed." }));
}
