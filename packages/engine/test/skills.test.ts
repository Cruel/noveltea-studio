import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  ACTIVE_NOVELTEA_SKILLS,
  resolveInstalledSkills,
} from "../src/index.js";

async function createFakeSkillInventory(rootDir: string): Promise<void> {
  for (const skillName of ACTIVE_NOVELTEA_SKILLS) {
    const skillDir = join(rootDir, skillName);
    const refsDir = join(skillDir, "references");
    await mkdir(refsDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test skill ${skillName}\n---\n# ${skillName}\n`,
      "utf8",
    );
    await writeFile(
      join(refsDir, "guide.md"),
      `# Reference for ${skillName}\n`,
      "utf8",
    );
  }
}

test("resolveInstalledSkills returns exact read-only paths for nt-catalog and all 10 active roles", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "nt-skills-test-"));
  try {
    const skillsDir = join(tempRoot, "skills");
    await createFakeSkillInventory(skillsDir);
    // Extra non-active skill and sibling file should not be exposed
    await mkdir(join(skillsDir, "setup-noveltea"), { recursive: true });
    await writeFile(join(skillsDir, "setup-noveltea", "SKILL.md"), "# setup\n", "utf8");
    await writeFile(join(tempRoot, "secret.txt"), "top-secret\n", "utf8");

    await writeFile(join(skillsDir, "nt-catalog", "references", "sources.md"), "provenance");
    await writeFile(join(skillsDir, "nt-catalog", "references", "compatibility.md"), "compatibility");
    const inventory = await resolveInstalledSkills({ skillsDir });

    assert.equal(inventory.list().length, 11);
    assert.deepEqual(
      inventory.list().map((s) => s.name),
      [...ACTIVE_NOVELTEA_SKILLS],
    );

    const catalog = inventory.get("nt-catalog");
    assert.equal(catalog.skillFile, resolve(skillsDir, "nt-catalog", "SKILL.md"));
    assert.ok(catalog.referenceFiles.includes(resolve(skillsDir, "nt-catalog", "references", "guide.md")));

    assert.deepEqual(catalog.referenceFiles, [join(catalog.rootDir, "references/guide.md")]);
    assert.equal(inventory.resolveAllowedReadPath("skill://nt-catalog/references/guide.md"), join(catalog.rootDir, "references/guide.md"));
    for (const path of ["skill://unknown/SKILL.md", "skill://nt-catalog/../nt-event-design/SKILL.md", "skill://nt-catalog/references/../SKILL.md", catalog.rootDir + "/references/../SKILL.md"]) {
      assert.equal(inventory.resolveAllowedReadPath(path), null);
    }
    assert.equal(
      inventory.resolveAllowedReadPath(catalog.skillFile),
      catalog.skillFile,
    );
    assert.equal(
      inventory.resolveAllowedReadPath(resolve(skillsDir, "nt-catalog", "references", "guide.md")),
      resolve(skillsDir, "nt-catalog", "references", "guide.md"),
    );
    assert.equal(
      inventory.resolveAllowedReadPath(resolve(skillsDir, "setup-noveltea", "SKILL.md")),
      null,
    );
    assert.equal(
      inventory.resolveAllowedReadPath(resolve(tempRoot, "secret.txt")),
      null,
    );
    assert.equal(
      inventory.resolveAllowedReadPath(join(catalog.rootDir, "..", "..", "secret.txt")),
      null,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("resolveInstalledSkills rejects symlink escapes inside a skill directory", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "nt-skills-symlink-"));
  try {
    const skillsDir = join(tempRoot, "skills");
    await createFakeSkillInventory(skillsDir);
    const secretPath = join(tempRoot, "outside-secret.md");
    await writeFile(secretPath, "do not read\n", "utf8");
    await symlink(secretPath, join(skillsDir, "nt-catalog", "references", "escape.md"));

    await assert.rejects(
      () => resolveInstalledSkills({ skillsDir }),
      /escapes/i,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("resolveInstalledSkills fails cleanly when required skills are missing", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "nt-skills-missing-"));
  try {
    const skillsDir = join(tempRoot, "skills");
    await mkdir(join(skillsDir, "nt-catalog"), { recursive: true });
    await writeFile(join(skillsDir, "nt-catalog", "SKILL.md"), "# nt-catalog\n", "utf8");

    await assert.rejects(
      () => resolveInstalledSkills({ skillsDir }),
      /nt-event-design/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("resolveInstalledSkills resolves the real installed noveltea-skills checkout", async () => {
  const realSkillsDir = join(homedir(), "dev", "noveltea-skills", "skills");
  const inventory = await resolveInstalledSkills({ skillsDir: realSkillsDir });

  assert.equal(inventory.list().length, 11);
  assert.ok(inventory.get("nt-catalog").referenceFiles.some((p) => p.endsWith("authority-and-validation.md")));
  assert.ok(inventory.get("nt-event-design").referenceFiles.some((p) => p.endsWith("choice-example.md")));
  assert.ok(inventory.get("nt-narrative-review").skillFile.endsWith("nt-narrative-review/SKILL.md"));
});

test("skill inventory rejects a file replaced by an escaping symlink after resolution", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nt-skills-replaced-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsDir = join(root, "skills");
  await createFakeSkillInventory(skillsDir);
  const inventory = await resolveInstalledSkills({ skillsDir });
  const guide = join(inventory.get("nt-catalog").rootDir, "references/guide.md");
  const secret = join(root, "secret.md");
  await writeFile(secret, "private");
  await unlink(guide);
  await symlink(secret, guide);
  assert.equal(inventory.resolveAllowedReadPath(guide), null);
  assert.equal(inventory.resolveAllowedReadPath("skill://nt-catalog/references/guide.md"), null);
});
