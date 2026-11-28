import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createStoryGraph, type StudioGraphOptions } from "./story-engine.js";

const configPath = process.env.NOVELTEA_STUDIO_CONFIG;
if (!configPath) {
  throw new Error("Set NOVELTEA_STUDIO_CONFIG to a module exporting default StudioGraphOptions or StoryEngineOptions.");
}

const { default: options } = await import(pathToFileURL(resolve(configPath)).href) as {
  default: StudioGraphOptions;
};
if (!options || typeof options.runtime?.run !== "function") {
  throw new Error(`Module "${configPath}" must default-export StudioGraphOptions with a runtime provider.`);
}

/** Same graph as the headless engine, with runtime and paths supplied by the dev host. */
export const graph = createStoryGraph(options);
