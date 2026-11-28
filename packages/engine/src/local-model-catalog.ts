import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PiThinkingLevel } from "./pi-provider.js";

export interface LocalPiModel {
  provider: string;
  id: string;
  thinkingLevels: PiThinkingLevel[];
}

export async function discoverLocalPiModels(): Promise<LocalPiModel[]> {
  const runtime = await ModelRuntime.create({
    authPath: join(getAgentDir(), "auth.json"), refreshOnCreate: false,
  });
  try {
    const models = await runtime.getAvailable();
    return models.map(model => ({
      provider: model.provider, id: model.id, thinkingLevels: getSupportedThinkingLevels(model),
    })).sort((a, b) => (a.provider + "/" + a.id).localeCompare(b.provider + "/" + b.id));
  } finally {
    await runtime.settleCredentialWrites();
  }
}
