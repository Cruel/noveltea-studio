import { fileURLToPath } from "node:url";
import { createPiRuntimeProvider } from "./src/pi-provider.ts";

/** @type {import("./src/story-engine.js").StudioGraphOptions} */
export default {
  runtime: createPiRuntimeProvider({
    sessionsDir: fileURLToPath(new URL("./.local/pi-sessions/", import.meta.url)),
  }),
};
