import assert from "node:assert/strict";
import { test } from "node:test";
import { isCredentialFile, redactSecrets } from "../redact.ts";

// Assembled at runtime so the repository's own secret scan does not flag the fixtures.
const fake = (prefix: string, length = 36) => `${prefix}${"aB3dE5fG7h".repeat(8).slice(0, length)}`;

test("credential shapes, named values and URL passwords lose their value", () => {
	const values = [fake("sk-"), fake("ghp_"), fake("npm_"), fake("AIza"), `${fake("eyJ", 12)}.${fake("", 20)}.${fake("", 20)}`];
	for (const value of values) {
		assert.equal(redactSecrets(`before ${value} after`), "before [redacted] after");
	}
	const secret = fake("", 24);
	assert.equal(redactSecrets(`API_KEY=${secret}`), "API_KEY=[redacted]");
	assert.equal(redactSecrets(`{"refreshToken": "${secret}"}`), '{"refreshToken": "[redacted]"}');
	assert.equal(redactSecrets(`{\\"password\\": \\"${secret}\\"}`), '{\\"password\\": \\"[redacted]\\"}');
	assert.equal(redactSecrets(`Authorization: Bearer ${secret}`), "Authorization: Bearer [redacted]");
	assert.equal(redactSecrets(`postgres://app:${secret}@db:5432/x`), "postgres://app:[redacted]@db:5432/x");
	const header = "PRIVATE KEY-----";
	assert.equal(redactSecrets(`-----BEGIN ${header}\n${secret}\n-----END ${header}\nok`), "[redacted]\nok");
});

test("ordinary output is untouched", () => {
	for (const text of [
		"commit e1a712d37c152ca25243ded19280040381c591ca",
		"input_tokens: 431815, max_tokens=8192",
		"docker compose --env-file /opt/homelab/.env stop cpa-manager-plus",
		"https://github.com/fezcodev/pi-extensions/pull/116",
		"token: ${{ secrets.NPM_TOKEN }}",
	]) {
		assert.equal(redactSecrets(text), text);
	}
});

test("credential files are recognised by name", () => {
	for (const path of ["/opt/app/.env", ".env.local", "~/.pi/agent/auth.json", "/home/u/.ssh/config", "certs/site.key", "~/.npmrc"]) {
		assert.ok(isCredentialFile(path), path);
	}
	for (const path of ["docs/cliproxy.md", "src/environment.ts", "config.json", "keyboard.ts"]) {
		assert.ok(!isCredentialFile(path), path);
	}
});
