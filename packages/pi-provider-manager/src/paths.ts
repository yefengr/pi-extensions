import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const CONFIG_FILE_NAME = "provider-manager.json";
const MODELS_FILE_NAME = "models.json";

export function getProviderManagerConfigPath(): string {
  return path.join(getAgentDir(), CONFIG_FILE_NAME);
}

export function getModelsJsonPath(): string {
  return path.join(getAgentDir(), MODELS_FILE_NAME);
}
