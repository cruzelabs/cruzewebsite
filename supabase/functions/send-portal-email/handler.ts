// Rules for send-portal-email: the Client Portal (cruzelabs/REA, client and driver.cruzemaps.com) sends its email
// through this function, so the Resend key stays in this project's secrets and the portal never holds it.
//
// - Only a caller with the shared secret (header x-portal-email-secret, timing-safe compare against
//   PORTAL_EMAIL_SECRET) may send. While the secret is unset the function sends nothing (503).
// - The sender is fixed (PORTAL_FROM_ADDRESS, default "Cruze <no-reply@cruzemaps.com>"); the caller cannot set it.
// - Recipients, subject, text and attachments are checked for size and shape, and .invalid addresses
//   (the portal's placeholders for cruzemaps.com sign-ins) are refused.
// - The caller's Idempotency-Key header, when it sends one, goes to Resend unchanged, so the portal can retry a
//   send that was cut off without a second email. Resend keeps a key for 24 hours: inside that window the same
//   key with the same message returns the first send's id and sends nothing. The header is optional. A key
//   that is not 1 to 256 printable ASCII characters is a 400, checked after the secret and before the body is
//   read, so nothing was sent. Resend answers 409 when a key comes back with a different message or while the
//   first request is still running; like any provider refusal that is a 502 here, with status 409.
// - Every answer to a send carries `account`, a hash naming the Resend account (accountHash). The portal sends a
//   cut-off email again only while the answers name the same account (cruzelabs/REA trucklogics README).

export const DEFAULT_FROM = "Cruze <no-reply@cruzemaps.com>";
export const MAX_RECIPIENTS = 20;
export const MAX_SUBJECT = 300;
export const MAX_TEXT = 200_000;
export const MAX_ATTACHMENTS = 10;
// The portal takes PDFs up to 25 MiB; Resend takes 40 MB per email after base64 (28 MiB decoded is about 37 MB).
export const MAX_ATTACHMENT_BYTES = 28 * 1024 * 1024;
/** Whole request, checked before the body is read. */
export const MAX_REQUEST_BYTES = 40 * 1024 * 1024;
/** Resend takes idempotency keys of 1 to 256 characters. */
export const MAX_IDEMPOTENCY_KEY = 256;

export interface Attachment {
  filename: string;
  contentBase64: string;
  mime?: string;
}

export interface Message {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  attachments: Attachment[];
}

export interface SendResult {
  ok: boolean;
  status: number;
  id?: string;
  text?: string;
}

export interface Deps {
  env(name: string): string | undefined;
  secretMatches(provided: string, expected: string): boolean;
  /** `idempotencyKey` is the caller's checked Idempotency-Key, or undefined when it sent none. */
  sendEmail(apiKey: string, email: Record<string, unknown>, idempotencyKey?: string): Promise<SendResult>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const RESEND_URL = "https://api.resend.com/emails";

const EMAIL = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
const FILENAME = /^[^/\\\0\r\n]{1,200}$/;
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

function addresses(v: unknown, field: string, required: boolean): string[] {
  if (v === undefined || v === null) {
    if (required) throw new Error(`${field} is required`);
    return [];
  }
  if (!Array.isArray(v)) throw new Error(`${field} must be a list`);
  const out = v.map((a) => (typeof a === "string" ? a.trim() : ""));
  if (required && out.length === 0) throw new Error(`${field} is required`);
  for (const a of out) {
    if (!EMAIL.test(a) || a.length > 254) throw new Error(`${field} has an invalid address`);
    // Reserved example and test domains (RFC 2606, RFC 6761) never receive mail; sending would only bounce.
    if (/(\.(example|test|localhost|invalid)|@example\.(com|net|org))$/i.test(a)) throw new Error(`${field} has an undeliverable address`);
  }
  return out;
}

/** Decoded size of a base64 string, or -1 when it is not base64. */
export function base64Bytes(s: string): number {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return -1;
  return (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

export function parseMessage(body: unknown): Message {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const b = body as Record<string, unknown>;
  const to = addresses(b.to, "to", true);
  const cc = addresses(b.cc, "cc", false);
  if (to.length + cc.length > MAX_RECIPIENTS) throw new Error(`at most ${MAX_RECIPIENTS} recipients`);
  if (typeof b.subject !== "string" || !b.subject.trim()) throw new Error("subject is required");
  if (b.subject.length > MAX_SUBJECT || /[\r\n]/.test(b.subject)) throw new Error("subject is too long or has a line break");
  if (typeof b.text !== "string" || !b.text.trim()) throw new Error("text is required");
  if (b.text.length > MAX_TEXT) throw new Error("text is too long");
  const raw = b.attachments ?? [];
  if (!Array.isArray(raw)) throw new Error("attachments must be a list");
  if (raw.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments`);
  let total = 0;
  const attachments = raw.map((a) => {
    const x = (a ?? {}) as Record<string, unknown>;
    if (typeof x.filename !== "string" || !FILENAME.test(x.filename)) throw new Error("attachment filename is invalid");
    if (typeof x.contentBase64 !== "string") throw new Error("attachment content is missing");
    const n = base64Bytes(x.contentBase64);
    if (n < 0) throw new Error("attachment content is not base64");
    total += n;
    if (x.mime !== undefined && (typeof x.mime !== "string" || !MIME.test(x.mime))) throw new Error("attachment type is invalid");
    return { filename: x.filename, contentBase64: x.contentBase64, mime: x.mime as string | undefined };
  });
  if (total > MAX_ATTACHMENT_BYTES) throw new Error("attachments are too large");
  return { to, cc, subject: b.subject.trim(), text: b.text, attachments };
}

/** 1 to 256 printable ASCII characters (space to ~): nothing that could end the header or start another. */
export function validIdempotencyKey(key: string): boolean {
  return key.length <= MAX_IDEMPOTENCY_KEY && /^[\x20-\x7E]+$/.test(key);
}

/**
 * Deps.sendEmail over Resend's API. index.ts gives it the runtime's fetch and the tests a fake, so the tests see
 * the request Resend gets. The idempotency key travels only as the Idempotency-Key header, and only when the
 * caller sent one.
 */
export function resendSender(fetchImpl: typeof fetch): Deps["sendEmail"] {
  return async (apiKey, email, idempotencyKey) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const res = await fetchImpl(RESEND_URL, { method: "POST", headers, body: JSON.stringify(email) });
    if (!res.ok) return { ok: false, status: res.status, text: await res.text() };
    const body = await res.json().catch(() => ({}));
    return { ok: true, status: res.status, id: body?.id };
  };
}

/**
 * 16 hex characters hashed from the id part of a Resend key (re_<id>_<secret>), never from the secret part.
 * Undefined for any other shape, which the portal reads as no account. A new key in the same account gives a new
 * hash, so the portal then holds a cut-off email back instead of risking a second send.
 */
export async function accountHash(apiKey: string): Promise<string | undefined> {
  const keyId = /^(re_[A-Za-z0-9]{8,})_[A-Za-z0-9]/.exec(apiKey.trim())?.[1];
  if (!keyId) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyId));
  return Array.from(new Uint8Array(digest, 0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const expected = deps.env("PORTAL_EMAIL_SECRET") ?? "";
  if (!expected) return json({ error: "not configured" }, 503);
  const provided = req.headers.get("x-portal-email-secret") ?? "";
  if (!provided || !deps.secretMatches(provided, expected)) return json({ error: "unauthorized" }, 401);
  const apiKey = deps.env("RESEND_API_KEY") ?? "";
  if (!apiKey) return json({ error: "not configured" }, 503);

  const length = Number(req.headers.get("content-length") ?? "");
  if (!Number.isFinite(length) || length > MAX_REQUEST_BYTES) return json({ error: "request too large" }, 413);

  // null when the header is absent (an older portal): the email is sent as before, with no key. A header that is
  // present but empty is refused, not sent without a key: the caller would take that send for a safe retry.
  const idempotencyKey = req.headers.get("idempotency-key");
  if (idempotencyKey !== null && !validIdempotencyKey(idempotencyKey)) {
    return json({ error: `idempotency key must be 1 to ${MAX_IDEMPOTENCY_KEY} printable ASCII characters` }, 400);
  }

  let msg: Message;
  try {
    msg = parseMessage(await req.json());
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "invalid body" }, 422);
  }

  const email: Record<string, unknown> = {
    from: deps.env("PORTAL_FROM_ADDRESS") || DEFAULT_FROM,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
  };
  if (msg.cc.length) email.cc = msg.cc;
  if (msg.attachments.length) {
    email.attachments = msg.attachments.map((a) => ({ filename: a.filename, content: a.contentBase64, ...(a.mime ? { content_type: a.mime } : {}) }));
  }
  // Left out of the JSON when undefined.
  const account = await accountHash(apiKey);
  const r = await deps.sendEmail(apiKey, email, idempotencyKey ?? undefined);
  if (!r.ok || !r.id) {
    // Status only: the provider's body can echo addresses or the message, so it is never logged or returned.
    console.error("send-portal-email: provider refused or gave no id", r.status);
    return json({ error: "send failed", status: r.status, account }, 502);
  }
  return json({ id: r.id, account });
}
