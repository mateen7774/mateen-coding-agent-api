import path from "node:path";
import {
  mkdir,
  rename,
  writeFile,
} from "node:fs/promises";

import { storagePaths } from "../config/storagePaths.js";

export async function saveAnalysisResult({
  repositoryId,
  provider,
  result,
}) {
  const analysisDirectory = path.join(
    storagePaths.analysis,
    repositoryId,
  );

  await mkdir(analysisDirectory, {
    recursive: true,
  });

  const resultPath = path.join(
    analysisDirectory,
    `${provider}.json`,
  );

  const temporaryPath =
    `${resultPath}.temporary`;

  await writeFile(
    temporaryPath,
    JSON.stringify(result, null, 2),
    "utf8",
  );

  await rename(
    temporaryPath,
    resultPath,
  );

  return resultPath;
}