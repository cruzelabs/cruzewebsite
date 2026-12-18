// Unit tests for the shared service key picker. Run from the repo root:
//
//   deno test --no-lock supabase/functions/_shared/
//
// CI runs this in the "edge functions" job of .github/workflows/test.yml.

import { assertEquals } from "jsr:@std/assert@1.0.13";
import { resolveServiceKey, serviceKey } from "./service-key.ts";

const env = (values: Record<string, string>) => (name: string) => values[name];
const ALL = {
  SUPABASE_SECRET_KEYS: '{"edge_functions":"named","default":"dflt"}',
  CRUZE_EDGE_SECRET_KEY: "cruze",
  SUPABASE_SECRET_KEY: "single",
  SUPABASE_SERVICE_ROLE_KEY: "legacy",
};

Deno.test("the named edge_functions key wins over every other source", () => {
  assertEquals(resolveServiceKey(env(ALL)), { key: "named", source: "SUPABASE_SECRET_KEYS.edge_functions" });
});

Deno.test("each source is used in order when the ones before it are missing", () => {
  const { SUPABASE_SECRET_KEYS: _keys, ...rest } = ALL;
  assertEquals(resolveServiceKey(env(rest))?.source, "CRUZE_EDGE_SECRET_KEY");
  const { CRUZE_EDGE_SECRET_KEY: _cruze, ...noCruze } = rest;
  assertEquals(resolveServiceKey(env(noCruze))?.source, "SUPABASE_SECRET_KEY");
  assertEquals(
    resolveServiceKey(env({ SUPABASE_SECRET_KEYS: '{"default":"dflt"}', SUPABASE_SERVICE_ROLE_KEY: "legacy" })),
    { key: "dflt", source: "SUPABASE_SECRET_KEYS.default" },
  );
  assertEquals(
    resolveServiceKey(env({ SUPABASE_SERVICE_ROLE_KEY: "legacy" })),
    { key: "legacy", source: "SUPABASE_SERVICE_ROLE_KEY" },
  );
});

Deno.test("bad or blank values fall through to the next source", () => {
  assertEquals(serviceKey(env({ SUPABASE_SECRET_KEYS: "not json", SUPABASE_SERVICE_ROLE_KEY: "legacy" })), "legacy");
  assertEquals(serviceKey(env({ SUPABASE_SECRET_KEYS: '{"edge_functions":5}', SUPABASE_SERVICE_ROLE_KEY: "legacy" })), "legacy");
  assertEquals(serviceKey(env({ CRUZE_EDGE_SECRET_KEY: "   ", SUPABASE_SERVICE_ROLE_KEY: "legacy" })), "legacy");
  assertEquals(serviceKey(env({ CRUZE_EDGE_SECRET_KEY: " padded \n" })), "padded");
});

Deno.test("no key at all gives undefined", () => {
  assertEquals(resolveServiceKey(env({})), undefined);
  assertEquals(serviceKey(env({})), undefined);
});
