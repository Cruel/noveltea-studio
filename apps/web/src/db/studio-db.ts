// Generated from Studio migrations by kysely-codegen. Do not edit.
export interface OwnerSettings {
  defaultBudgetJson: string;
  ownerId: string;
  roleProfilesJson: string;
  updatedAt: string;
}

export interface Stories {
  createdAt: string;
  id: string;
  ownerId: string;
  repoPath: string;
  sourceKind: string;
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
  id: string;
  name: string;
  role: string;
  updatedAt: string;
}

export interface StudioDb {
  ownerSettings: OwnerSettings;
  stories: Stories;
  threadMessages: ThreadMessages;
  threads: Threads;
  threadSteering: ThreadSteering;
  users: Users;
}
