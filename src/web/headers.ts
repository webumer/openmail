import { createHash } from "node:crypto";
import { GA4_INLINE_SCRIPT } from "./pages.js";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

/** Exact policy from the milestone spec. No inline script or style. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** Landing-only policy permits the exact GA4 bootstrap and its endpoints. */
export const LANDING_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY
  .replace("script-src 'self'", `script-src 'self' https://www.googletagmanager.com 'sha256-${createHash("sha256").update(GA4_INLINE_SCRIPT).digest("base64")}'`)
  .replace("img-src 'self' data:", "img-src 'self' data: https://www.googletagmanager.com https://www.google-analytics.com https://region1.google-analytics.com; connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com");

/** The site uses none of these browser features. */
export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";

export const HSTS_VALUE = "max-age=31536000; includeSubDomains";

const wrapped = new WeakSet<ServerResponse>();
const forcedHeaders = new WeakMap<ServerResponse, OutgoingHttpHeaders>();

/**
 * Replaces the CSP for one response. Used by the OAuth consent page, whose
 * form posts to OpenMail and is then redirected to the client's callback:
 * browsers apply form-action to that redirect, so the callback origin must
 * be allowed for this page only.
 */
export function overrideContentSecurityPolicy(res: ServerResponse, value: string): void {
  if (/[\r\n]/.test(value)) throw new Error("Invalid CSP");
  const forced = forcedHeaders.get(res);
  if (forced) forced["content-security-policy"] = value;
  res.setHeader("content-security-policy", value);
}

export interface SecurityHeaderOptions {
  publicUrl?: string;
  trustProxy?: boolean;
}

export function applySecurityHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  options: SecurityHeaderOptions,
): void {
  if (wrapped.has(res)) return;
  wrapped.add(res);
  const forced: OutgoingHttpHeaders = {
    "content-security-policy": CONTENT_SECURITY_POLICY,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": PERMISSIONS_POLICY,
    "cross-origin-opener-policy": "same-origin",
  };
  if (shouldSendHsts(req, options)) forced["strict-transport-security"] = HSTS_VALUE;
  forcedHeaders.set(res, forced);
  for (const [name, value] of Object.entries(forced)) {
    if (value !== undefined) res.setHeader(name, value);
  }

  const original = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
    if (!res.headersSent) {
      for (const [name, value] of Object.entries(forced)) {
        if (value !== undefined && res.getHeader(name) === undefined) res.setHeader(name, value);
      }
    }
    if (rest.length === 0) return original(statusCode, forced);
    if (typeof rest[0] === "string") {
      const headers =
        rest[1] && typeof rest[1] === "object" && !Array.isArray(rest[1])
          ? { ...(rest[1] as OutgoingHttpHeaders), ...forced }
          : forced;
      return original(statusCode, rest[0], headers);
    }
    if (Array.isArray(rest[0])) {
      const copy: (string | number)[] = [...rest[0]];
      for (const [name, value] of Object.entries(forced)) {
        if (typeof value === "string" || typeof value === "number") copy.push(name, value);
      }
      return original(statusCode, copy);
    }
    if (rest[0] && typeof rest[0] === "object") {
      return original(statusCode, { ...(rest[0] as OutgoingHttpHeaders), ...forced });
    }
    return original(statusCode, forced);
  }) as typeof res.writeHead;
}

export function shouldSendHsts(req: IncomingMessage, options: SecurityHeaderOptions): boolean {
  const publicUrl = options.publicUrl?.trim().toLowerCase();
  if (publicUrl?.startsWith("https://")) return true;
  const socket = req.socket as { encrypted?: boolean };
  if (socket.encrypted === true) return true;
  if (options.trustProxy !== true) return false;
  return forwardedProto(req) === "https";
}

function forwardedProto(req: IncomingMessage): string | undefined {
  const header = req.headers["x-forwarded-proto"];
  const raw = Array.isArray(header) ? header[0] : header;
  return raw?.split(",")[0]?.trim().toLowerCase();
}
