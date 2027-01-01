import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import type Database from "better-sqlite3";
import { testConnection } from "../services/mail-accounts.js";
import { createPasswordResetHandler } from "./password-reset.js";
import type { SystemMailer } from "../services/system-mailer.js";
import { createMetricRecorder, recordMetric, type MetricRecorder } from "../services/metrics.js";
import { setupFailureMessage } from "../mail/setup-help.js";
import { scrubSecret, toMailError, toSmtpError, failureCategory, MailError } from "../errors.js";
import type { ImapGateway } from "../mail/imap-gateway.js";
import type { SmtpGateway } from "../mail/smtp-gateway.js";
import { resolveEndpoints } from "../mail/presets.js";
import { SlidingWindowRateLimit } from "../server/rate-limit.js";
import { apiKeys, mailAccounts, users } from "../services/index.js";
import { listSendLog } from "../services/send-log.js";
import { SqliteCredentialStore } from "../store/sqlite-store.js";
import type { AccountCredentials } from "../store/types.js";
import {
  CSRF_COOKIE,
  PRESESSION_CSRF_MAX_AGE_SECONDS,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  clearCookie,
  readCookies,
  serializeCookie,
} from "./cookies.js";
import { emptyAccountDraft, parseAccountForm, parseKeyName, parseLogin, parseSignup, type AccountDraft, type ParsedAccount } from "./forms.js";
import {
  authPage,
  dashboardPage,
  homePage,
  keyRevealPage,
  privacyPage,
  statusPage,
  reviewersPage,
  supportPage,
  termsPage,
} from "./pages.js";
import { LANDING_CONTENT_SECURITY_POLICY, overrideContentSecurityPolicy } from "./headers.js";
import { renderMarkdown } from "./markdown.js";
import { checkCustomHostFailure } from "./host-guard.js";
import { mcpUrl } from "./public-url.js";
import { AUTH_ATTEMPT_LIMIT, AUTH_ATTEMPT_WINDOW_MS, attemptAllowed, rateLimitEmail } from "./rate.js";
import { clientAddress, formFields, isFormContentType, readBody, requestUrl, reviewerGuideMarkdown, staticFile } from "./request.js";
import { createSession, destroySession, readSession, safeEqual, type SessionRecord } from "./session.js";
import { safeNext } from "./next.js";
import { robotsTxt, sitemapXml } from "./seo.js";
import { listGrants, revokeGrantForUser } from "../oauth/grants.js";

export interface WebAppConfig {
  db: Database;
  masterKey: Buffer;
  allowInsecureLocalhost?: boolean;
  /** Defaults to true. `false` is refused when NODE_ENV is production. */
  secureCookies?: boolean;
  authRateLimit?: { limit: number; windowMs: number };
}

export interface WebRuntime {
  metrics?: MetricRecorder;
  systemMailer?: SystemMailer;
  db: Database;
  masterKey: Buffer;
  imap: ImapGateway;
  smtp: SmtpGateway;
  insecureImapHosts?: readonly string[];
  insecureSmtpHosts?: readonly string[];
  publicUrl?: string;
  trustProxy: boolean;
  allowInsecureLocalhost: boolean;
  secureCookies: boolean;
  bodyLimit: number;
  authRateLimit?: { limit: number; windowMs: number };
  /** Mailbox sign-in attempts (test or add) per user. */
  probeRateLimit?: { limit: number; windowMs: number };
}

/** Rate-limit connection checks, including optional SMTP verification, without sending mail. */
export const PROBE_ATTEMPT_LIMIT = 20;
export const PROBE_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

const NOTICES: Record<string, string> = {
  "account-added": "Mail account saved.",
  "account-removed": "Mail account removed.",
  "key-revoked": "API key revoked.",
  "sending-on": "Sending is on for that mailbox.",
  "sending-off": "Sending is off for that mailbox.",
  "app-revoked": "App disconnected. Its access stopped immediately.",
  "logged-out": "You have been logged out.",
};

const ACCOUNT_SENDING =
  /^\/accounts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/sending$/i;
const ACCOUNT_DELETE =
  /^\/accounts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/delete$/i;
const KEY_REVOKE = /^\/keys\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/i;
const APP_REVOKE = /^\/apps\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/i;

interface Handler extends WebRuntime {
  loginAttempts: SlidingWindowRateLimit;
  signupAttempts: SlidingWindowRateLimit;
  probeAttempts: SlidingWindowRateLimit;
}

export function createWebHandler(options: WebRuntime): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const limit = options.authRateLimit?.limit ?? AUTH_ATTEMPT_LIMIT;
  const windowMs = options.authRateLimit?.windowMs ?? AUTH_ATTEMPT_WINDOW_MS;
  const handler: Handler = {
    ...options,
    metrics: options.metrics ?? createMetricRecorder(options.db),
    loginAttempts: new SlidingWindowRateLimit(limit, windowMs),
    signupAttempts: new SlidingWindowRateLimit(limit, windowMs),
    probeAttempts: new SlidingWindowRateLimit(
      options.probeRateLimit?.limit ?? PROBE_ATTEMPT_LIMIT,
      options.probeRateLimit?.windowMs ?? PROBE_ATTEMPT_WINDOW_MS,
    ),
  };
  const reset = createPasswordResetHandler(handler);
  return async (req, res) => {
    const url = requestUrl(req);
    try {
      if (await reset(req, res)) return true;
      if (!isWebPath(url.pathname)) return false;
      await route(req, res, url, handler);
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        writeHtml(res, 500, statusPage("Something went wrong", "The request could not be completed."));
      }
    }
    return true;
  };
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL, handler: Handler): Promise<void> {
  const pathname = url.pathname;
  const file = staticFile(pathname);
  if (file) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      methodNotAllowed(req, res, "GET");
      return;
    }
    req.resume();
    res.writeHead(req.method === "HEAD" ? 200 : 200, {
      "content-type": file.type,
      "content-length": file.body.length,
      "cache-control": "public, max-age=3600",
    });
    res.end(req.method === "HEAD" ? undefined : file.body);
    return;
  }

  const accountSending = ACCOUNT_SENDING.exec(pathname);
  const accountDelete = ACCOUNT_DELETE.exec(pathname);
  const keyRevoke = KEY_REVOKE.exec(pathname);
  const appRevoke = APP_REVOKE.exec(pathname);
  if (pathname === "/robots.txt" && (req.method === "GET" || req.method === "HEAD")) {
    return writeText(req, res, "text/plain; charset=utf-8", robotsTxt());
  }
  if (pathname === "/sitemap.xml" && (req.method === "GET" || req.method === "HEAD")) {
    return writeText(req, res, "application/xml; charset=utf-8", sitemapXml());
  }
  if (pathname === "/" && req.method === "GET") return renderHome(req, res, url, handler);
  if (pathname === "/privacy" && req.method === "GET") return renderStatic(req, res, handler, "privacy");
  if (pathname === "/terms" && req.method === "GET") return renderStatic(req, res, handler, "terms");
  if (pathname === "/reviewers" && req.method === "GET") return renderStatic(req, res, handler, "reviewers");
  if (pathname === "/support" && req.method === "GET") return renderStatic(req, res, handler, "support");
  if (pathname === "/signup" && req.method === "GET") return renderAuth(req, res, url, handler, "signup");
  if (pathname === "/signup" && req.method === "POST") return submitAuth(req, res, handler, "signup");
  if (pathname === "/login" && req.method === "GET") return renderAuth(req, res, url, handler, "login");
  if (pathname === "/login" && req.method === "POST") return submitAuth(req, res, handler, "login");
  if (pathname === "/logout" && req.method === "POST") return submitLogout(req, res, handler);
  if (pathname === "/dashboard" && req.method === "GET") return renderDashboard(req, res, url, handler);
  if (pathname === "/accounts" && req.method === "POST") return submitAccount(req, res, url, handler, false);
  if (pathname === "/accounts/test" && req.method === "POST") return submitAccount(req, res, url, handler, true);
  if (accountSending && req.method === "POST") return submitSending(req, res, handler, accountSending[1] ?? "");
  if (accountDelete && req.method === "POST") return submitAccountDelete(req, res, handler, accountDelete[1] ?? "");
  if (pathname === "/keys" && req.method === "POST") return submitKey(req, res, url, handler);
  if (keyRevoke && req.method === "POST") return submitKeyRevoke(req, res, handler, keyRevoke[1] ?? "");
  if (appRevoke && req.method === "POST") return submitAppRevoke(req, res, handler, appRevoke[1] ?? "");

  const allow = allowHeader(pathname, accountDelete !== null, keyRevoke !== null || appRevoke !== null);
  methodNotAllowed(req, res, allow);
}

function isWebPath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    pathname === "/privacy" ||
    pathname === "/terms" ||
    pathname === "/reviewers" ||
    pathname === "/support" ||
    pathname === "/logo.svg" ||
    pathname === "/logo.png" ||
    pathname === "/favicon.ico" ||
    pathname === "/signup" ||
    pathname === "/login" ||
    pathname === "/logout" ||
    pathname === "/dashboard" ||
    pathname === "/accounts" ||
    pathname === "/accounts/test" ||
    pathname === "/keys" ||
    pathname === "/static/style.css" ||
    pathname === "/static/app.js" ||
    pathname === "/static/site.js" ||
    pathname === "/og.png" ||
    ACCOUNT_DELETE.test(pathname) ||
    ACCOUNT_SENDING.test(pathname) ||
    KEY_REVOKE.test(pathname) ||
    APP_REVOKE.test(pathname)
  );
}

function allowHeader(pathname: string, accountDelete: boolean, keyRevoke: boolean): string {
  if (
    pathname === "/logout" ||
    pathname === "/accounts" ||
    pathname === "/accounts/test" ||
    pathname === "/keys" ||
    accountDelete ||
    ACCOUNT_SENDING.test(pathname) ||
    keyRevoke
  ) {
    return "POST";
  }
  if (pathname === "/signup" || pathname === "/login") return "GET, POST";
  return "GET";
}

function renderHome(req: IncomingMessage, res: ServerResponse, url: URL, handler: Handler): void {
  req.resume();
  const cookies = readCookies(cookieHeader(req));
  const session = readSession(handler.db, cookies.get(SESSION_COOKIE));
  overrideContentSecurityPolicy(res, LANDING_CONTENT_SECURITY_POLICY);
  writeHtml(
    res,
    200,
    homePage({
      email: session?.email ?? null,
      ...(session ? { csrf: session.csrfSecret } : {}),
      ...(noticeFor(url) ? { notice: noticeFor(url) } : {}),
    }),
  );
}

const REVIEWER_GUIDE_HTML = renderMarkdown(reviewerGuideMarkdown());

function renderStatic(
  req: IncomingMessage,
  res: ServerResponse,
  handler: Handler,
  page: "privacy" | "terms" | "reviewers" | "support",
): void {
  req.resume();
  const session = readSession(handler.db, readCookies(cookieHeader(req)).get(SESSION_COOKIE));
  const csrf = session ? { csrf: session.csrfSecret } : {};
  const html =
    page === "privacy"
      ? privacyPage(csrf)
      : page === "terms"
        ? termsPage(csrf)
        : page === "support"
          ? supportPage(csrf)
          : reviewersPage(REVIEWER_GUIDE_HTML, csrf);
  writeHtml(res, 200, html);
}

function renderAuth(req: IncomingMessage, res: ServerResponse, url: URL, handler: Handler, mode: "signup" | "login"): void {
  req.resume();
  const cookies = readCookies(cookieHeader(req));
  const next = safeNext(url.searchParams.get("next"));
  if (readSession(handler.db, cookies.get(SESSION_COOKIE))) {
    redirect(res, next ?? "/dashboard");
    return;
  }
  const issued = issuePreSessionCsrf(handler.secureCookies);
  writeHtml(res, 200, authPage({ mode, csrf: issued.token, ...(next ? { next } : {}) }), [issued.cookie]);
}

async function submitAuth(
  req: IncomingMessage,
  res: ServerResponse,
  handler: Handler,
  mode: "signup" | "login",
): Promise<void> {
  const cookies = readCookies(cookieHeader(req));
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  const expected = cookies.get(CSRF_COOKIE);
  const presented = fields._csrf ?? "";
  if (!expected || !presented || !safeEqual(expected, presented)) {
    forbidden(res);
    return;
  }
  const ip = clientAddress(req, handler.trustProxy);
  const limiter = mode === "signup" ? handler.signupAttempts : handler.loginAttempts;
  if (!attemptAllowed(limiter, mode, ip, rateLimitEmail(fields.email))) {
    recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "rate_limited" });
    limited(res);
    return;
  }
  const next = safeNext(fields.next);
  const nextOpt = next ? { next } : {};
  const parsed = mode === "signup" ? parseSignup(fields) : parseLogin(fields);
  if (!parsed.email || parsed.password === undefined || parsed.errors.length > 0) {
    recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "failed" });
    writeHtml(res, 400, authPage({ mode, csrf: expected, email: clipField(fields.email), errors: parsed.errors, ...nextOpt }));
    return;
  }
  if (mode === "signup") {
    try {
      const user = await users.create(handler.db, handler.masterKey, { email: parsed.email, password: parsed.password });
      recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "ok" });
      startSession(res, handler, cookies.get(SESSION_COOKIE), user.id, next);
    } catch (err) {
      recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "failed" });
      const message = safeMailMessage(err, parsed.password);
      if (!message) throw err;
      const status = err instanceof MailError && err.code === "conflict" ? 409 : 400;
      writeHtml(res, status, authPage({ mode, csrf: expected, email: parsed.email, errors: [message], ...nextOpt }));
    }
    return;
  }
  const user = await users.verifyPassword(handler.db, { email: parsed.email, password: parsed.password });
  if (!user) {
    recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "failed" });
    writeHtml(
      res,
      401,
      authPage({ mode, csrf: expected, email: parsed.email, errors: ["Email or password is incorrect"], ...nextOpt }),
    );
    return;
  }
  recordMetric(handler.metrics, { kind: "auth", name: mode, outcome: "ok" });
  startSession(res, handler, cookies.get(SESSION_COOKIE), user.id, next);
}

async function submitLogout(req: IncomingMessage, res: ServerResponse, handler: Handler): Promise<void> {
  const cookies = readCookies(cookieHeader(req));
  const token = cookies.get(SESSION_COOKIE);
  const session = readSession(handler.db, token);
  if (!session) {
    req.resume();
    redirect(res, "/", [clearCookie(SESSION_COOKIE, handler.secureCookies)]);
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  destroySession(handler.db, token);
  redirect(res, "/?notice=logged-out", [
    clearCookie(SESSION_COOKIE, handler.secureCookies),
    clearCookie(CSRF_COOKIE, handler.secureCookies),
  ]);
}

function renderDashboard(req: IncomingMessage, res: ServerResponse, url: URL, handler: Handler): void {
  req.resume();
  const session = currentSession(req, handler);
  if (!session) {
    redirect(res, "/login");
    return;
  }
  writeDashboard(res, handler, session, { draft: emptyAccountDraft(), notice: noticeFor(url) });
}

async function submitAccount(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  handler: Handler,
  probeOnly: boolean,
): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  const parsed = parseAccountForm(fields);
  const checkSmtp = probeOnly || Boolean(fields.smtp_host?.trim() || parsed.account?.smtpUsername);
  delete fields.password;
  delete fields.smtp_password;
  const notice = noticeFor(url);
  if (!parsed.account || parsed.errors.length > 0) {
    writeDashboard(res, handler, session, { draft: parsed.draft, errors: parsed.errors, notice }, 400);
    return;
  }
  if (!handler.probeAttempts.allow(`probe:${session.userId}`)) {
    limited(res);
    return;
  }
  const metricKind = probeOnly ? "mailbox_test" : "mailbox_save";
  // Address/port guard failures always block (both IMAP and SMTP), as before v0.5.
  // Only an SMTP sign-in/connection failure is downgraded to a warning on save.
  const failure = (await hostProblem(handler, parsed.account, "IMAP"))
    ?? (await hostProblem(handler, parsed.account, "SMTP"))
    ?? (await connectionProbe(handler, parsed.account, "IMAP"));
  if (failure) {
    recordMetric(handler.metrics, { kind: metricKind, name: parsed.account.preset, outcome: `${failure.part.toLowerCase()}:${failureCategory(failure.error)}` });
    writeDashboard(res, handler, session, { draft: parsed.draft, errors: [failure.message], notice }, 400);
    return;
  }
  const smtpFailure = checkSmtp
    ? await connectionProbe(handler, parsed.account, "SMTP")
    : null;
  if (probeOnly) {
    recordMetric(handler.metrics, { kind: metricKind, name: parsed.account.preset,
      outcome: smtpFailure ? `smtp:${failureCategory(smtpFailure.error)}` : "ok" });
    writeDashboard(res, handler, session, {
      draft: parsed.draft,
      notice,
      probeMessage: smtpFailure
        ? `IMAP: Signed in. Reading works. ${smtpFailure.message} Sending would not work. The account was not saved.`
        : "IMAP: Signed in. SMTP: Signed in. Reading and sending connections work. The account was not saved.",
      probeWarning: Boolean(smtpFailure),
    }, smtpFailure ? 400 : 200);
    return;
  }
  try {
    mailAccounts.add(handler.db, handler.masterKey, accountInput(session.userId, parsed.account));
    // The save succeeded; an SMTP warning is counted separately as a test outcome.
    recordMetric(handler.metrics, { kind: metricKind, name: parsed.account.preset, outcome: "ok" });
    if (smtpFailure) {
      recordMetric(handler.metrics, { kind: "mailbox_test", name: parsed.account.preset, outcome: `smtp:${failureCategory(smtpFailure.error)}` });
    }
  } catch (err) {
    const message = safeMailMessage(err, parsed.account.password);
    if (!message) throw err;
    writeDashboard(res, handler, session, { draft: parsed.draft, errors: [message], notice }, 400);
    return;
  }
  if (smtpFailure) {
    writeDashboard(res, handler, session, { draft: emptyAccountDraft(),
      probeMessage: `Mailbox saved. IMAP: Reading works. ${smtpFailure.message} Sending would not work.`, probeWarning: true });
    return;
  }
  redirect(res, "/dashboard?notice=account-added");
}

async function submitAccountDelete(req: IncomingMessage, res: ServerResponse, handler: Handler, accountId: string): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  if (!mailAccounts.remove(handler.db, session.userId, accountId)) {
    writeHtml(res, 404, statusPage("Not found", "Mail account was not found."));
    return;
  }
  redirect(res, "/dashboard?notice=account-removed");
}

async function submitKey(req: IncomingMessage, res: ServerResponse, url: URL, handler: Handler): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  const parsed = parseKeyName(fields);
  if (!parsed.name || parsed.errors.length > 0) {
    writeDashboard(res, handler, session, {
      draft: emptyAccountDraft(),
      errors: parsed.errors,
      notice: noticeFor(url),
    }, 400);
    return;
  }
  let created: { name: string; token: string; prefix: string };
  try {
    created = apiKeys.create(handler.db, { userId: session.userId, name: parsed.name, canSend: parsed.canSend === true });
  } catch (err) {
    const message = safeMailMessage(err);
    if (!message) throw err;
    writeDashboard(res, handler, session, { draft: emptyAccountDraft(), errors: [message], notice: noticeFor(url) }, 400);
    return;
  }
  writeHtml(
    res,
    200,
    keyRevealPage({ csrf: session.csrfSecret, name: created.name, token: created.token, prefix: created.prefix }),
  );
}

async function submitKeyRevoke(req: IncomingMessage, res: ServerResponse, handler: Handler, keyId: string): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  if (!apiKeys.revoke(handler.db, session.userId, keyId)) {
    writeHtml(res, 404, statusPage("Not found", "API key was not found."));
    return;
  }
  redirect(res, "/dashboard?notice=key-revoked");
}

async function submitAppRevoke(req: IncomingMessage, res: ServerResponse, handler: Handler, grantId: string): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  if (!revokeGrantForUser(handler.db, session.userId, grantId.toLowerCase())) {
    writeHtml(res, 404, statusPage("Not found", "Connected app was not found."));
    return;
  }
  redirect(res, "/dashboard?notice=app-revoked");
}

function startSession(
  res: ServerResponse,
  handler: Handler,
  previous: string | undefined,
  userId: string,
  next?: string,
): void {
  const created = createSession(handler.db, userId);
  if (previous) destroySession(handler.db, previous);
  redirect(res, next ?? "/dashboard", [
    serializeCookie(SESSION_COOKIE, created.token, { maxAge: SESSION_MAX_AGE_SECONDS, secure: handler.secureCookies }),
    clearCookie(CSRF_COOKIE, handler.secureCookies),
  ]);
}

function writeDashboard(
  res: ServerResponse,
  handler: Handler,
  session: SessionRecord,
  input: { draft: AccountDraft; errors?: string[]; notice?: string; probeMessage?: string; probeWarning?: boolean },
  status = 200,
): void {
  writeHtml(
    res,
    status,
    dashboardPage({
      email: session.email,
      csrf: session.csrfSecret,
      accounts: mailAccounts.list(handler.db, session.userId),
      keys: apiKeys.list(handler.db, session.userId),
      grants: listGrants(handler.db, session.userId),
      sends: listSendLog(handler.db, session.userId),
      mcpUrl: mcpUrl(handler.publicUrl),
      draft: input.draft,
      ...(input.errors && input.errors.length > 0 ? { errors: input.errors } : {}),
      ...(input.notice ? { notice: input.notice } : {}),
      ...(input.probeMessage ? { probeMessage: input.probeMessage } : {}),
      ...(input.probeWarning ? { probeWarning: true } : {}),
    }),
  );
}

interface ProbeFailure { message: string; part: "IMAP" | "SMTP"; error: MailError }

async function hostProblem(handler: Handler, account: ParsedAccount, part: "IMAP" | "SMTP"): Promise<ProbeFailure | null> {
  if (account.preset !== "custom") return null;
  const checks = [
    { host: account.imapHost ?? "", port: account.imapPort ?? 0, kind: "IMAP" as const },
    { host: account.smtpHost ?? "", port: account.smtpPort ?? 0, kind: "SMTP" as const },
  ];
  for (const check of checks.filter((check) => check.kind === part)) {
    const problem = await checkCustomHostFailure({ ...check, allowInsecureLocalhost: handler.allowInsecureLocalhost });
    if (problem) {
      return { part: check.kind, error: problem, message: `${problem.message}. ${setupFailureMessage(check.kind, problem, account.preset)}` };
    }
  }
  return null;
}

async function connectionProbe(handler: Handler, account: ParsedAccount, part: "IMAP" | "SMTP"): Promise<ProbeFailure | null> {
  const endpoints = resolveEndpoints({
    preset: account.preset,
    ...(account.zohoRegion ? { zohoRegion: account.zohoRegion } : {}),
    ...(account.imapHost !== undefined ? { imapHost: account.imapHost } : {}),
    ...(account.imapPort !== undefined ? { imapPort: account.imapPort } : {}),
    ...(account.imapSecure !== undefined ? { imapSecure: account.imapSecure } : {}),
    ...(account.smtpHost !== undefined ? { smtpHost: account.smtpHost } : {}),
    ...(account.smtpPort !== undefined ? { smtpPort: account.smtpPort } : {}),
    ...(account.smtpSecure !== undefined ? { smtpSecure: account.smtpSecure } : {}),
    ...(account.smtpStarttls !== undefined ? { smtpStarttls: account.smtpStarttls } : {}),
  });
  const credentials: AccountCredentials = {
    id: "probe",
    label: account.name,
    email: account.email,
    preset: account.preset,
    username: account.username,
    password: account.password,
    imap: endpoints.imap,
    smtp: endpoints.smtp,
    allowInsecureLocalhost: handler.allowInsecureLocalhost,
    sendEnabled: false,
    smtpAuth: {
      user: account.smtpUsername?.trim() || account.username,
      pass: account.smtpPassword || account.password,
    },
    autoSavesSent: endpoints.autoSavesSent,
    ...(handler.insecureImapHosts && handler.insecureImapHosts.length > 0
      ? { insecureImapHosts: handler.insecureImapHosts }
      : {}),
    ...(handler.insecureSmtpHosts && handler.insecureSmtpHosts.length > 0
      ? { insecureSmtpHosts: handler.insecureSmtpHosts }
      : {}),
  };
  try {
    if (part === "IMAP") await testConnection(credentials, handler.imap);
    else await handler.smtp.verify(credentials);
    return null;
  } catch (err) {
    const mail = part === "SMTP" ? toSmtpError(err, [account.password, account.smtpPassword]) : toMailError(err, account.password);
    return { part, error: mail, message: setupFailureMessage(part, mail, account.preset) };
  }
}

function accountInput(userId: string, account: ParsedAccount) {
  return {
    userId,
    name: account.name,
    email: account.email,
    username: account.username,
    preset: account.preset,
    password: account.password,
    ...(account.zohoRegion ? { zohoRegion: account.zohoRegion } : {}),
    ...(account.imapHost !== undefined ? { imapHost: account.imapHost } : {}),
    ...(account.imapPort !== undefined ? { imapPort: account.imapPort } : {}),
    ...(account.imapSecure !== undefined ? { imapSecure: account.imapSecure } : {}),
    ...(account.smtpHost !== undefined ? { smtpHost: account.smtpHost } : {}),
    ...(account.smtpPort !== undefined ? { smtpPort: account.smtpPort } : {}),
    ...(account.smtpSecure !== undefined ? { smtpSecure: account.smtpSecure } : {}),
    ...(account.smtpStarttls !== undefined ? { smtpStarttls: account.smtpStarttls } : {}),
    ...(account.smtpUsername ? { smtpUsername: account.smtpUsername } : {}),
    ...(account.smtpPassword ? { smtpPassword: account.smtpPassword } : {}),
  };
}

async function submitSending(req: IncomingMessage, res: ServerResponse, handler: Handler, accountId: string): Promise<void> {
  const session = currentSession(req, handler);
  if (!session) {
    req.resume();
    redirect(res, "/login");
    return;
  }
  const fields = await readForm(req, res, handler.bodyLimit);
  if (!fields) return;
  if (!csrfOk(session, fields)) {
    forbidden(res);
    return;
  }
  const enable = fields.enabled === "1";
  if (!enable) {
    mailAccounts.setSendEnabled(handler.db, session.userId, accountId, false);
    redirect(res, "/dashboard?notice=sending-off");
    return;
  }
  const store = new SqliteCredentialStore(handler.db, handler.masterKey, {
    allowInsecureLocalhost: handler.allowInsecureLocalhost,
    ...(handler.insecureImapHosts ? { insecureImapHosts: handler.insecureImapHosts } : {}),
    ...(handler.insecureSmtpHosts ? { insecureSmtpHosts: handler.insecureSmtpHosts } : {}),
  });
  const account = await store.getAccount(session.userId, accountId);
  if (!account) {
    writeDashboard(res, handler, session, { draft: emptyAccountDraft(), errors: ["That mailbox was not found."] }, 404);
    return;
  }
  if (!handler.probeAttempts.allow(`probe:${session.userId}`)) {
    limited(res);
    return;
  }
  if (account.preset === "custom") {
    // Re-check the stored SMTP address and port before turning sending on.
    const problem = await checkCustomHostFailure({
      host: account.smtp.host,
      port: account.smtp.port,
      kind: "SMTP",
      allowInsecureLocalhost: handler.allowInsecureLocalhost,
    });
    if (problem) {
      recordMetric(handler.metrics, { kind: "mailbox_test", name: account.preset, outcome: `smtp:${failureCategory(problem)}` });
      writeDashboard(res, handler, session, {
        draft: emptyAccountDraft(),
        errors: [`${problem.message}. ${setupFailureMessage("SMTP", problem, account.preset)}`],
      }, 400);
      return;
    }
  }
  try {
    await handler.smtp.verify(account);
  } catch (err) {
    const mail = toSmtpError(err, [account.password, account.smtpAuth.pass]);
    const message = setupFailureMessage("SMTP", mail, account.preset);
    recordMetric(handler.metrics, { kind: "mailbox_test", name: account.preset, outcome: `smtp:${failureCategory(mail)}` });
    writeDashboard(res, handler, session, {
      draft: emptyAccountDraft(),
      errors: [message || "Could not sign in to the SMTP server."],
    }, 400);
    return;
  }
  recordMetric(handler.metrics, { kind: "mailbox_test", name: account.preset, outcome: "ok" });
  mailAccounts.setSendEnabled(handler.db, session.userId, accountId, true);
  redirect(res, "/dashboard?notice=sending-on");
}

function currentSession(req: IncomingMessage, handler: Handler): SessionRecord | null {
  return readSession(handler.db, readCookies(cookieHeader(req)).get(SESSION_COOKIE));
}

function csrfOk(session: SessionRecord, fields: Record<string, string>): boolean {
  const presented = fields._csrf ?? "";
  if (!presented) return false;
  return safeEqual(session.csrfSecret, presented);
}

function issuePreSessionCsrf(secure: boolean): { token: string; cookie: string } {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    cookie: serializeCookie(CSRF_COOKIE, token, { maxAge: PRESESSION_CSRF_MAX_AGE_SECONDS, secure }),
  };
}

async function readForm(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
): Promise<Record<string, string> | null> {
  const header = req.headers["content-type"];
  if (!isFormContentType(typeof header === "string" ? header : undefined)) {
    req.resume();
    writeHtml(res, 415, statusPage("Unsupported media type", "Submit the form from this site."));
    return null;
  }
  const body = await readBody(req, limit);
  if (!body.ok) {
    const title = body.status === 413 ? "Payload too large" : "Bad request";
    writeHtml(res, body.status, statusPage(title, body.message));
    return null;
  }
  return formFields(body.body);
}

function noticeFor(url: URL): string | undefined {
  const code = url.searchParams.get("notice") ?? "";
  return NOTICES[code];
}

function forbidden(res: ServerResponse): void {
  writeHtml(res, 403, statusPage("Forbidden", "The form expired or the request was rejected."));
}

function limited(res: ServerResponse): void {
  writeHtml(res, 429, statusPage("Too many attempts", "Try again in a few minutes."), [], { "retry-after": "900" });
}

/** Plain-text or XML response for crawler files. */
function writeText(req: IncomingMessage, res: ServerResponse, contentType: string, body: string): void {
  req.resume();
  const payload = Buffer.from(body, "utf8");
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": payload.length,
    "cache-control": "public, max-age=3600",
  });
  res.end(req.method === "HEAD" ? undefined : payload);
}

function methodNotAllowed(req: IncomingMessage, res: ServerResponse, allow: string): void {
  req.resume();
  writeHtml(res, 405, statusPage("Method not allowed", "Method not allowed."), [], { allow });
}

function safeMailMessage(err: unknown, secret?: string): string | null {
  if (!(err instanceof MailError)) return null;
  const clean = scrubSecret(err.message, secret);
  if (secret && (clean.includes(secret) || clean !== err.message)) return "The request could not be completed.";
  return clean;
}

function clipField(value: string | undefined): string {
  return (value ?? "").trim().slice(0, 254);
}

function cookieHeader(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie;
  return typeof header === "string" ? header : undefined;
}

function writeHtml(
  res: ServerResponse,
  status: number,
  html: string,
  cookies: string[] = [],
  extra?: OutgoingHttpHeaders,
): void {
  const payload = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": payload.length,
    "cache-control": "no-store",
    ...extra,
    ...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
  });
  res.end(payload);
}

function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  if (!location.startsWith("/") || /[\r\n]/.test(location)) throw new Error("Invalid redirect");
  res.writeHead(303, {
    location,
    "content-type": "text/plain; charset=utf-8",
    "content-length": 0,
    "cache-control": "no-store",
    ...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
  });
  res.end();
}
