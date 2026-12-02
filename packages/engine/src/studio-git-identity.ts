/** Studio's automated commits are distinct from provider authorization and the
 * host Git identity. Never infer a public email from a login or remote grant. */
export class StudioGitIdentityError extends Error {}

export function readStudioGitIdentity(env: NodeJS.ProcessEnv = process.env) {
  const name = env.STUDIO_GIT_AUTHOR_NAME ?? "NovelTea Studio";
  const email = env.STUDIO_GIT_AUTHOR_EMAIL ?? "studio@noveltea.dev";
  if (!name.trim() || name !== name.trim() || name.length > 200 || /[<>\p{Cc}]/u.test(name))
    throw new StudioGitIdentityError("Invalid STUDIO_GIT_AUTHOR_NAME: use a nonempty name without angle brackets or control characters.");
  if (email.length > 254 || !/^[^\s<>@\p{Cc}]+@[^\s<>@\p{Cc}]+\.[^\s<>@\p{Cc}]+$/u.test(email))
    throw new StudioGitIdentityError("Invalid STUDIO_GIT_AUTHOR_EMAIL: use a valid email address.");
  return { name, email };
}

/** Explicit author and committer override both Git configuration and ambient
 * GIT_AUTHOR_* / GIT_COMMITTER_* variables without modifying any repository. */
export function studioGitCommitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { name, email } = readStudioGitIdentity(env);
  return { ...env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}
