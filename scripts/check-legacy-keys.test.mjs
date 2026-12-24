// Unit tests for scripts/check-legacy-keys.mjs against a local stand-in server.
// Nothing here talks to Supabase. Run from the repo root:
//
//   node --test scripts/check-legacy-keys.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, KEYS, PROJECT_URL, wellFormed } from "./check-legacy-keys.mjs";

const SCRIPT = fileURLToPath(new URL("./check-legacy-keys.mjs", import.meta.url));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const legacy = (role, ref = "zodrljxcwqkjiipobrhs") => `${b64({ alg: "HS256" })}.${b64({ ref, role })}.${"s".repeat(43)}`;
const VALUES = {
  LEGACY_ANON_KEY: legacy("anon"),
  LEGACY_SERVICE_ROLE_KEY: legacy("service_role"),
  NEW_PUBLISHABLE_KEY: "sb_publishable_test",
  NEW_SECRET_KEY: "sb_secret_test",
};

// answers[key] is a status, or "drop" to cut the connection. Other keys get 401.
let answers = {};
let server;
let base;
before(async () => {
  server = createServer((req, res) => {
    const answer = answers[req.headers.apikey] ?? 401;
    if (answer === "drop") return req.socket.destroy();
    res.writeHead(answer, answer === 302 ? { location: "/elsewhere" } : {}).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function run(byEnv) {
  answers = Object.fromEntries(Object.entries(byEnv).map(([env, a]) => [VALUES[env], a]));
  const lines = [];
  const fetchImpl = (url, init) => {
    assert.ok(url.startsWith(`${PROJECT_URL}/`), "only the project URL");
    return fetch(url.replace(PROJECT_URL, base), init);
  };
  const ok = await check(VALUES, { fetchImpl, log: (l) => lines.push(l) });
  const out = lines.join("\n");
  for (const value of Object.values(VALUES)) assert.ok(!out.includes(value), "a key was printed");
  return { ok, out };
}
const NEW_OK = { NEW_PUBLISHABLE_KEY: 200, NEW_SECRET_KEY: 200 };

test("all clear only when legacy keys get 401 and new keys 200", async () => {
  assert.equal((await run(NEW_OK)).ok, true);
});

test("a legacy key that is still accepted fails", async () => {
  const { ok, out } = await run({ ...NEW_OK, LEGACY_ANON_KEY: 200 });
  assert.equal(ok, false);
  assert.match(out, /legacy anon key: accepted \(200\)/);
});

test("a rejected new key fails", async () => {
  assert.equal((await run({ NEW_PUBLISHABLE_KEY: 200 })).ok, false);
});

test("a network error, a redirect or an unexpected status is never 'rejected'", async () => {
  for (const answer of ["drop", 302, 403, 404, 429, 500]) {
    for (const env of ["LEGACY_SERVICE_ROLE_KEY", "NEW_SECRET_KEY"]) {
      const { ok, out } = await run({ ...NEW_OK, [env]: answer });
      assert.equal(ok, false, `${env} ${answer}`);
      assert.match(out, /: UNKNOWN \(/, `${env} ${answer}`);
    }
  }
});

test("fails when the server does not refuse a made-up key", async () => {
  const lines = [];
  const ok = await check(VALUES, { fetchImpl: async () => new Response("", { status: 200 }), log: (l) => lines.push(l) });
  assert.equal(ok, false);
  assert.match(lines.join(), /made-up key was not refused/);
});

test("only the right kind of key for this project is well formed", () => {
  for (const spec of KEYS) assert.equal(wellFormed(spec, VALUES[spec.env]), true, spec.env);
  const [anon, , publishable] = KEYS;
  assert.equal(wellFormed(anon, legacy("service_role")), false);
  assert.equal(wellFormed(anon, legacy("anon", "aastpbodtpirxntbuujp")), false);
  assert.equal(wellFormed(anon, VALUES.LEGACY_ANON_KEY.slice(0, -1)), false);
  assert.equal(wellFormed(publishable, "sb_secret_test"), false);
  assert.equal(wellFormed(publishable, ""), false);
});

test("the command exits 2, prints no key and takes no arguments", () => {
  const cli = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { env, input: "", encoding: "utf8" });
  for (const result of [cli(["sb_secret_test"], VALUES), cli([], {}), cli([], { ...VALUES, NEW_SECRET_KEY: "wrong-value" })]) {
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /sb_secret_test|wrong-value|eyJ/);
  }
});
