import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { compareScorecards, type ComparableScorecard } from "./benchmark-scorecard.js";

const inputs = process.argv.slice(2);
if (!inputs.length) throw new Error("Pass scorecard JSON files or exact phase run directories.");
const reports: ComparableScorecard[] = [];
for (const path of inputs) {
  const files = path.endsWith(".json") ? [path] :
    (await readdir(path)).filter(name => name.endsWith(".json")).sort().map(name => join(path, name));
  for (const file of files) {
    const report = JSON.parse(await readFile(file, "utf8"));
    if (report.schemaVersion !== 1 || !report.metrics || typeof report.activeWallTimeMs !== "number")
      throw new Error(`Not an efficiency scorecard: ${file}`);
    reports.push(report);
  }
}
console.log(compareScorecards(reports));
