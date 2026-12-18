// The service key an edge function uses, newest first, and which one it was.
//
// Order (cruze-arch pilot/PROGRESS.md, "Legacy key retirement", step 3):
//   1. SUPABASE_SECRET_KEYS.edge_functions  the named secret key (step 1)
//   2. CRUZE_EDGE_SECRET_KEY                set by hand only when Supabase does
//                                           not inject the named key (step 4b)
//   3. SUPABASE_SECRET_KEY                  a single secret key, when injected
//   4. SUPABASE_SECRET_KEYS.default
//   5. SUPABASE_SERVICE_ROLE_KEY            the legacy key; step 11 removes it
//
// Each function logs `source` once at start, so the function logs show which
// key is in use (step 4) without ever printing the key itself.

export type Env = (name: string) => string | undefined;
export type ServiceKey = { key: string; source: string };

function fromSecretKeys(env: Env, name: string): string | undefined {
  const all = env("SUPABASE_SECRET_KEYS");
  if (!all) return undefined;
  try {
    const value = JSON.parse(all)?.[name];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined; // Not JSON: the next source is tried.
  }
}

export function resolveServiceKey(env: Env): ServiceKey | undefined {
  const sources: Array<[string, () => string | undefined]> = [
    ["SUPABASE_SECRET_KEYS.edge_functions", () => fromSecretKeys(env, "edge_functions")],
    ["CRUZE_EDGE_SECRET_KEY", () => env("CRUZE_EDGE_SECRET_KEY")],
    ["SUPABASE_SECRET_KEY", () => env("SUPABASE_SECRET_KEY")],
    ["SUPABASE_SECRET_KEYS.default", () => fromSecretKeys(env, "default")],
    ["SUPABASE_SERVICE_ROLE_KEY", () => env("SUPABASE_SERVICE_ROLE_KEY")],
  ];
  for (const [source, read] of sources) {
    const key = read()?.trim();
    if (key) return { key, source };
  }
  return undefined;
}

export function serviceKey(env: Env): string | undefined {
  return resolveServiceKey(env)?.key;
}
