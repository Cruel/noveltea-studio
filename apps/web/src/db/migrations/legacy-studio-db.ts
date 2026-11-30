// Generated from Studio migrations by kysely-codegen. Do not edit.
// 0003 snapshot for historical certification and pre-alignment code only; remove from runtime in #54.
import type { ColumnType } from "kysely";

export type Generated<T> = T extends ColumnType<infer S, infer I, infer U>
  ? ColumnType<S, I | undefined, U>
  : ColumnType<T, T | undefined, T>;

export interface Accounts {
  accessToken: string | null;
  accessTokenExpiresAt: string | null;
  accountId: string;
  createdAt: string;
  id: string;
  idToken: string | null;
  password: string | null;
  providerId: string;
  refreshToken: string | null;
  refreshTokenExpiresAt: string | null;
  scope: string | null;
  updatedAt: string;
  userId: string;
}

export interface OwnerSettings {
  defaultBudgetJson: string;
  ownerId: string;
  roleProfilesJson: string;
  updatedAt: string;
}

export interface PiCredentials {
  ciphertext: string;
  ownerId: string;
  provider: string;
  revision: Generated<number>;
  updatedAt: string;
}

export interface Publications {
  createdAt: string;
  headSha: string;
  id: string;
  number: number | null;
  ownerId: string;
  phase: string;
  provider: string;
  remoteBranch: string;
  targetBranch: string;
  threadId: string;
  updatedAt: string;
  url: string | null;
}

export interface RateLimits {
  count: number;
  id: string;
  key: string;
  lastRequest: string;
}

export interface Sessions {
  createdAt: string;
  expiresAt: string;
  id: string;
  ipAddress: string | null;
  token: string;
  updatedAt: string;
  userAgent: string | null;
  userId: string;
}

export interface Stories {
  createdAt: string;
  defaultBranch: string | null;
  id: string;
  ownerId: string;
  remoteFullName: string | null;
  remoteRepoId: string | null;
  repoPath: string;
  sourceKind: Generated<string>;
  storySubdir: string;
  title: string;
  updatedAt: string;
}

export interface ThreadMessages {
  body: string;
  commitSha: string | null;
  createdAt: string;
  id: string;
  kind: string;
  ownerId: string;
  payloadJson: string | null;
  threadId: string;
}

export interface Threads {
  archivedAt: string | null;
  baseSha: string | null;
  branchName: string;
  budgetOverridesJson: string;
  createdAt: string;
  defaultMode: string;
  forkedFromCheckpointId: string | null;
  forkedFromCommitSha: string | null;
  id: string;
  ownerId: string;
  parentThreadId: string | null;
  roleOverridesJson: string;
  storyId: string;
  title: string;
  updatedAt: string;
  worktreePath: string;
}

export interface ThreadSteering {
  createdAt: string;
  deliveredAt: string | null;
  deliveryId: string | null;
  id: string;
  message: string;
  ownerId: string;
  status: string;
  threadId: string;
}

export interface Users {
  createdAt: string;
  email: string;
  emailVerified: Generated<number>;
  id: string;
  image: string | null;
  name: string;
  role: string;
  updatedAt: string;
}

export interface Verifications {
  createdAt: string;
  expiresAt: string;
  id: string;
  identifier: string;
  updatedAt: string;
  value: string;
}

export interface StudioDb {
  accounts: Accounts;
  ownerSettings: OwnerSettings;
  piCredentials: PiCredentials;
  publications: Publications;
  rateLimits: RateLimits;
  sessions: Sessions;
  stories: Stories;
  threadMessages: ThreadMessages;
  threads: Threads;
  threadSteering: ThreadSteering;
  users: Users;
  verifications: Verifications;
}
