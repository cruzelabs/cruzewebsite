// Legacy key retirement check (Linear CRU-51, plan in cruze-arch pilot/PROGRESS.md).
// Asks cruze-prod whether each API key is accepted or rejected (401). Read-only.
//
//   node scripts/check-legacy-keys.mjs
//
// Keys come from LEGACY_ANON_KEY, LEGACY_SERVICE_ROLE_KEY, NEW_PUBLISHABLE_KEY
// and NEW_SECRET_KEY, or from a hidden prompt for each one that is not set.
// Exit 0: every legacy key is rejected and every new key is accepted.
// Exit 1: anything else. Exit 2: not checked (bad input).
//
// In the plan: steps 0 and 8 (before disabling: legacy "accepted", exit 1 is
// expected), right after step 9 and daily in step 10 (must exit 0).
// It does not test whether the legacy JWT secret is still trusted (step 12).
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

const REF = "zodrljxcwqkjiipobrhs";
export const PROJECT_URL = `https://${REF}.supabase.co`;
// Not /rest/v1/: that route refuses publishable keys even when they are valid.
const ENDPOINT = `${PROJECT_URL}/auth/v1/health`;

export const KEYS = [
  { env: "LEGACY_ANON_KEY", label: "legacy anon key", legacy: "anon" },
  { env: "LEGACY_SERVICE_ROLE_KEY", label: "legacy service_role key", legacy: "service_role" },
  { env: "NEW_PUBLISHABLE_KEY", label: "new publishable key", prefix: "sb_publishable_" },
  { env: "NEW_SECRET_KEY", label: "new secret key", prefix: "sb_secret_" },
];

// A mistyped key or another project's key also gets 401, which would read as
// "rejected". So a value that is not the expected kind of key is not sent.
export function wellFormed({ legacy, prefix }, value) {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return false;
  if (prefix) return value.startsWith(prefix) && value.length > prefix.length;
  const [, payload, signature, extra] = value.split(".");
  if (signature?.length !== 43 || extra !== undefined) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    return claims.ref === REF && claims.role === legacy;
  } catch {
    return false;
  }
}

async function ask(key, fetchImpl) {
  try {
    const res = await fetchImpl(ENDPOINT, {
      headers: { apikey: key, "user-agent": "cruze-key-check" },
      redirect: "error", // never send the key anywhere else
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    if (res.status === 200) return { state: "accepted", detail: "200" };
    if (res.status === 401) return { state: "rejected", detail: "401" };
    return { state: "UNKNOWN", detail: `unexpected status ${res.status}` };
  } catch {
    // The error text is not printed: it can quote header values.
    return { state: "UNKNOWN", detail: "no answer" };
  }
}

// `values` maps env names to keys. Returns true only for the full all clear.
export async function check(values, { fetchImpl = fetch, log = console.log } = {}) {
  // Control: if a made-up key is not refused, "accepted" means nothing.
  const control = await ask("sb_publishable_not_a_real_key", fetchImpl);
  if (control.state !== "rejected") {
    log(`FAIL: a made-up key was not refused (${control.detail}). Nothing was checked.`);
    return false;
  }
  let ok = true;
  for (const spec of KEYS) {
    const { state, detail } = await ask(values[spec.env], fetchImpl);
    log(`${spec.label}: ${state} (${detail})`);
    if (state !== (spec.legacy ? "rejected" : "accepted")) ok = false;
  }
  log(ok ? "OK: legacy keys rejected, new keys accepted." : "FAIL: not all clear.");
  return ok;
}

// Raw-mode readline writing to nowhere, so the key is never echoed.
function promptHidden(label) {
  process.stderr.write(`${label}: `);
  const muted = new Writable({ write: (_c, _e, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((resolve) => {
    rl.on("close", () => resolve("")); // Ctrl-C or Ctrl-D
    rl.question("", (answer) => {
      resolve(answer);
      rl.close();
    });
  }).finally(() => process.stderr.write("\n"));
}

async function main() {
  if (process.argv.length > 2) {
    console.error("No arguments. Keys go in environment variables or the prompt.");
    return 2;
  }
  const values = {};
  for (const spec of KEYS) {
    let value = process.env[spec.env];
    if (!value && process.stdin.isTTY) value = await promptHidden(spec.label);
    value = (value ?? "").trim();
    if (!wellFormed(spec, value)) {
      console.error(`${spec.env} is missing or is not the ${spec.label} of project ${REF}. Nothing was sent.`);
      return 2;
    }
    values[spec.env] = value;
  }
  return (await check(values)) ? 0 : 1;
}

// realpath: through a symlink the run would otherwise do nothing and exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = 2; // stays if the run stops early, so it never reads as all clear
  process.exitCode = await main();
}
