// Generated from Studio migrations by kysely-codegen. Do not edit.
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

export interface GitConnections {
  accessExpiresAt: string | null;
  authorizationSource: string;
  ciphertext: string | null;
  createdAt: string;
  displayIdentity: string | null;
  id: string;
  loginAccountId: string | null;
  ownerId: string;
  provider: string;
  providerAccountId: string;
  refreshExpiresAt: string | null;
  refreshLeaseExpiresAt: string | null;
  refreshLeaseId: string | null;
  revision: Generated<number>;
  state: string;
  updatedAt: string;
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

export interface Repositories {
  archivedAt: string | null;
  bindingState: string | null;
  connectionId: string | null;
  createdAt: string;
  defaultBranch: string | null;
  id: string;
  localCommonDir: string | null;
  localRepoPath: string | null;
  ownerId: string;
  provider: string | null;
  remoteFullName: string | null;
  remoteRepoId: string | null;
  sourceKind: string;
  updatedAt: string;
}

export interface RepositoryBootstrapIntents {
  createdAt: string;
  expectedState: string;
  id: string;
  observedSha: string | null;
  ownerId: string;
  proposedSha: string;
  provider: string;
  remoteRepoId: string;
  repositoryId: string;
  state: string;
  targetBranch: string;
  updatedAt: string;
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
  archivedAt: string | null;
  createdAt: string;
  id: string;
  initializationBaseSha: string | null;
  initializationSha: string | null;
  initializationTargetBranch: string | null;
  ownerId: string;
  repositoryId: string;
  storySubdir: string;
  title: string;
  updatedAt: string;
}

export interface StudioStorageGeneration {
  createdAt: string;
  generationId: string;
  manifestSha256: string;
  schemaVersion: string;
  singleton: number;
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
  lastAccessedAt: string | null;
  ownerId: string;
  parentThreadId: string | null;
  publicationTargetBranch: string | null;
  publicationTargetState: string | null;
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
  gitConnections: GitConnections;
  ownerSettings: OwnerSettings;
  piCredentials: PiCredentials;
  publications: Publications;
  rateLimits: RateLimits;
  repositories: Repositories;
  repositoryBootstrapIntents: RepositoryBootstrapIntents;
  sessions: Sessions;
  stories: Stories;
  studioStorageGeneration: StudioStorageGeneration;
  threadMessages: ThreadMessages;
  threads: Threads;
  threadSteering: ThreadSteering;
  users: Users;
  verifications: Verifications;
}
