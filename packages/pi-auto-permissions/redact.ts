/**
 * Removes credential-shaped text from command output before a reviewer model
 * sees it. Best effort by shape: it narrows what a reviewer provider receives,
 * and is not what decides whether a command may print a secret.
 */

const REDACTED = "[redacted]";

/** Whole-value shapes that are credentials wherever they appear. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/gu,
  /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})/gu,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/gu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
  /\bAIza[A-Za-z0-9_-]{30,}/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/gu,
];

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/giu;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/giu;
/** `API_KEY=…`, `"refreshToken": "…"`, `password: …`: the name stays, the value goes. */
const NAMED_VALUE = /((?:secret|token|passw(?:or)?d|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|credential)[\w-]*\\?["']?\s*[:=]\s*\\?["']?)[A-Za-z0-9_~+/=.!@#%^&*-]{12,}/giu;

export function redactSecrets(text: string): string {
  let result = text;
  for (const shape of CREDENTIAL_SHAPES) result = result.replace(shape, REDACTED);
  return result
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(URL_PASSWORD, `$1${REDACTED}@`)
    .replace(NAMED_VALUE, `$1${REDACTED}`);
}

const CREDENTIAL_FILE = /(?:^|\/)(?:\.env(?:\.[\w-]+)?|auth\.json|credentials(?:\.\w+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.netrc|\.pgpass|\.npmrc|[^/]+\.(?:pem|key|p12|pfx|kdbx))$|(?:^|\/)\.(?:ssh|gnupg|aws)\//iu;

/** Whether a path names a file kept for its credentials, whose content no reviewer needs. */
export function isCredentialFile(path: string): boolean {
  return CREDENTIAL_FILE.test(path);
}
