// Git and the native CLI must discover their repository from their own cwd,
// not from a calling Git hook or a host process bound to another repository.
export function repositorySubprocessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) {
    delete env[name];
  }
  return env;
}
