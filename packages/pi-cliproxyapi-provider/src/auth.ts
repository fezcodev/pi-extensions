import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { CpaProviderConfig } from "./types.ts";

const run = promisify(exec);

/** What pi gets as the provider's key when `/login` stored none. */
export const configuredApiKey = (config: Pick<CpaProviderConfig, "apiKey">): string => config.apiKey ?? "$CLIPROXYAPI_API_KEY";

/** Discovery runs before pi hands out credentials, so it resolves the same key itself. */
export async function getDiscoveryApiKey(
  config: Pick<CpaProviderConfig, "providerName" | "apiKey">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  try {
    const credential = await readStoredCredential(config.providerName);
    if (credential?.type === "api_key") return credential.key;
  } catch {
    // An unreadable auth.json is pi's to report.
  }
  const source = configuredApiKey(config);
  if (!source.startsWith("!")) return env[source.slice(1)];
  try {
    return (await run(source.slice(1), { env, timeout: 10_000 })).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}
