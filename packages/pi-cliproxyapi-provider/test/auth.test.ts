import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getDiscoveryApiKey } from "../src/auth.ts";
import { readConfigFile } from "../src/config.ts";

test("discovery takes the key of /login, else the one that the config names, else CLIPROXYAPI_API_KEY", async () => {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = await mkdtemp(join(process.env.HOME!, "pi-cpa-auth-"));
  const env = { PATH: process.env.PATH, CLIPROXYAPI_API_KEY: "from-default", MINE: "from-variable" };
  const key = (apiKey?: string) => getDiscoveryApiKey({ providerName: "cpa", ...(apiKey ? { apiKey } : {}) }, env);
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    assert.equal(await key(), "from-default");
    assert.equal(await key("$MINE"), "from-variable");
    assert.equal(await key('!echo "$MINE by command"'), "from-variable by command");
    assert.equal(await key("!exit 1"), undefined);
    await writeFile(join(dir, "auth.json"), JSON.stringify({ cpa: { type: "api_key", key: "from-login" } }));
    assert.equal(await key("$MINE"), "from-login");
  } finally {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the config names where the key is, never the key", async () => {
  const dir = await mkdtemp(join(process.env.HOME!, "pi-cpa-auth-"));
  const path = join(dir, "config.json");
  try {
    for (const apiKey of ["!jq -r .cpa keys.json", "$MINE"]) {
      await writeFile(path, JSON.stringify({ apiKey }));
      assert.equal(readConfigFile(path)?.apiKey, apiKey);
    }
    for (const apiKey of ["sk-something", "", "$not a name", 1]) {
      await writeFile(path, JSON.stringify({ apiKey }));
      assert.throws(() => readConfigFile(path), /not the key itself/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
