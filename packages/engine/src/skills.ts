import { realpathSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { isInsideRoot } from "./fs-utils.js";

/**
 * Consolidated 10-role NovelTea authoring skill inventory plus supporting `nt-catalog`.
 */
export const ACTIVE_NOVELTEA_SKILLS = [
  "nt-catalog",
  "nt-story-orchestrate",
  "nt-story-discovery",
  "nt-story-import",
  "nt-story-architecture",
  "nt-character-development",
  "nt-worldbuilding",
  "nt-event-design",
  "nt-puzzle-design",
  "nt-narrative-composition",
  "nt-narrative-review",
] as const;

export type NovelTeaSkillName = (typeof ACTIVE_NOVELTEA_SKILLS)[number];

export interface InstalledSkill {
  readonly name: NovelTeaSkillName;
  readonly rootDir: string;
  readonly skillFile: string;
  readonly referenceFiles: readonly string[];
  readonly files: readonly string[];
}

export interface InstalledSkillInventory {
  readonly skillsRoot: string;
  readonly skills: Readonly<Record<NovelTeaSkillName, InstalledSkill>>;
  list(): readonly InstalledSkill[];
  get(name: NovelTeaSkillName): InstalledSkill;
  resolveAllowedReadPath(requestedPath: string): string | null;
}

export interface ResolveInstalledSkillsOptions {
  readonly skillsDir?: string;
  readonly searchDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveSkillsRootDir(options: ResolveInstalledSkillsOptions): Promise<string> {
  if (options.skillsDir) {
    const explicit = resolve(options.skillsDir);
    if (!(await pathExists(explicit))) {
      throw new Error(`Configured noveltea-skills directory does not exist: ${explicit}`);
    }
    return realpath(explicit);
  }

  const env = options.env ?? process.env;
  const candidates: string[] = [];
  if (env.NOVELTEA_SKILLS_DIR) candidates.push(env.NOVELTEA_SKILLS_DIR);
  if (env.NT_SKILLS_DIR) candidates.push(env.NT_SKILLS_DIR);
  if (options.searchDirs) candidates.push(...options.searchDirs);

  const home = homedir();
  candidates.push(
    join(home, ".pi", "agent", "skills"),
    join(home, ".agents", "skills"),
    join(home, ".codex", "skills"),
  );

  for (const candidate of candidates) {
    const resolvedCandidate = resolve(candidate);
    if (await pathExists(join(resolvedCandidate, "nt-catalog", "SKILL.md"))) {
      return realpath(resolvedCandidate);
    }
  }

  throw new Error(
    `Could not locate installed noveltea-skills inventory (searched: ${candidates.join(", ")}). ` +
      "Pass skillsDir or set NOVELTEA_SKILLS_DIR.",
  );
}

async function collectSkillFiles(skillRootReal: string, currentDir: string, out: string[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const entryPath = join(currentDir, entry.name);
    const realEntryPath = await realpath(entryPath);
    if (!isInsideRoot(skillRootReal, realEntryPath)) {
      throw new Error(`Skill entry escapes its installed skill directory: ${entryPath}`);
    }
    const stats = await lstat(realEntryPath);
    if (stats.isDirectory()) {
      await collectSkillFiles(skillRootReal, realEntryPath, out);
    } else if (stats.isFile()) {
      out.push(realEntryPath);
    }
  }
}

export async function resolveInstalledSkills(
  options: ResolveInstalledSkillsOptions = {},
): Promise<InstalledSkillInventory> {
  const skillsRoot = await resolveSkillsRootDir(options);
  const missing: NovelTeaSkillName[] = [];
  const entries = new Map<NovelTeaSkillName, InstalledSkill>();
  const allowedReadPaths = new Set<string>();

  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    const candidateDir = join(skillsRoot, name);
    const candidateSkillFile = join(candidateDir, "SKILL.md");
    if (!(await pathExists(candidateSkillFile))) {
      missing.push(name);
      continue;
    }

    const rootDir = await realpath(candidateDir);
    if (!isInsideRoot(skillsRoot, rootDir)) {
      throw new Error(`Skill directory escapes installed skills root: ${candidateDir}`);
    }

    const skillFile = await realpath(candidateSkillFile);
    if (!isInsideRoot(rootDir, skillFile)) {
      throw new Error(`SKILL.md escapes installed skill directory: ${candidateSkillFile}`);
    }

    const files: string[] = [];
    await collectSkillFiles(rootDir, rootDir, files);
    const referencesPrefix = join(rootDir, "references") + sep;
    const referenceFiles = files.filter((filePath) => filePath.startsWith(referencesPrefix) &&
      !["sources.md", "compatibility.md"].includes(basename(filePath))).sort();

    for (const filePath of files) {
      allowedReadPaths.add(filePath);
    }

    entries.set(name, {
      name,
      rootDir,
      skillFile,
      referenceFiles,
      files,
    });
  }

  if (missing.length > 0) {
    throw new Error(
      `Installed noveltea-skills directory (${skillsRoot}) is missing required skills: ${missing.join(", ")}`,
    );
  }

  const skills = Object.fromEntries(entries) as Record<NovelTeaSkillName, InstalledSkill>;
  const orderedList = ACTIVE_NOVELTEA_SKILLS.map((name) => skills[name]);

  return {
    skillsRoot,
    skills,
    list: () => orderedList,
    get: (name: NovelTeaSkillName) => skills[name],
    resolveAllowedReadPath(requestedPath: string): string | null {
      if (!requestedPath || requestedPath.includes("\0") || requestedPath.includes("\\")) return null;
      let candidate = requestedPath;
      if (requestedPath.startsWith("skill://")) {
        const [name, ...parts] = requestedPath.slice("skill://".length).split("/");
        if (!name || !entries.has(name as NovelTeaSkillName) || !parts.length ||
            parts.some(part => !part || part.startsWith("."))) return null;
        candidate = join(entries.get(name as NovelTeaSkillName)!.rootDir, ...parts);
      } else if (!isAbsolute(candidate) || candidate.split(sep).some(part => part === "." || part === "..")) {
        return null;
      }
      if (!allowedReadPaths.has(candidate)) return null;
      // Recheck the resolved file at read time, not just during inventory construction.
      try {
        return realpathSync(candidate) === candidate ? candidate : null;
      } catch {
        return null;
      }
    },
  };
}
