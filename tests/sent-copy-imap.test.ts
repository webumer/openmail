import { afterEach, describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import { buildRawMessage, toCrlf } from "../src/mail/compose.js";
import { createImapGateway } from "../src/mail/imap-gateway.js";
import { sendMessage, type SendDeps } from "../src/mail/send.js";
import type { SmtpMessage } from "../src/mail/smtp-gateway.js";
import { createMemorySendRecorder } from "../src/services/send-log.js";
import type { AccountCredentials, CredentialStore } from "../src/store/types.js";
import { account } from "./fixtures.js";
import { startLaposteLikeServer, type LaposteLikeServer } from "./helpers/laposte-like-imap.js";

let server: LaposteLikeServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

function setup(port: number) {
  const credentials: AccountCredentials = {
    ...account, sendEnabled: true, allowInsecureLocalhost: true,
    imap: { host: "127.0.0.1", port, secure: false },
  };
  const store: CredentialStore = {
    async listAccounts() { return []; },
    async getAccount() { return credentials; },
  };
  const sent: SmtpMessage[] = [];
  const deps: SendDeps = {
    store,
    imap: createImapGateway(undefined, { timeoutMs: 5_000, graceMs: 500 }),
    smtp: { async send(_account, message) { sent.push(message); return { messageId: "queued" }; }, async verify() { return undefined; } },
    sends: createMemorySendRecorder(),
    canSend: true,
    via: "test",
    publicUrl: "https://openmail.example",
    limits: { perHour: 20, perDay: 100, maxRecipients: 20 },
  };
  return { deps, sent };
}

const original = Buffer.from(
  "Message-ID: <orig@example.com>\r\nFrom: a@example.com\r\nTo: you@example.com\r\nSubject: Réunion\r\nDate: Mon, 7 Dec 2026 10:00:00 +0000\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n\r\nBonjour,\r\nPouvez-vous confirmer ?\r\nMerci\r\n",
);
const base = { account: "work", to: ["pat@example.com"], body: "Oui,\nc'est confirmé.\nÀ demain", user_confirmed: true as const };
const reply = { folder: "INBOX", uid: 9, mode: "reply" as const, quote_original: true, include_attachments: false };

describe("sent copy on a strict server without SPECIAL-USE", () => {
  it("saves a multi-line reply and a multi-line new message to the French Sent folder", async () => {
    server = await startLaposteLikeServer({ original, strictLineEndings: true });
    const { deps } = setup(server.port);
    const fresh = await sendMessage(deps, "u", { ...base, subject: "Hello" });
    const replied = await sendMessage(deps, "u", { ...base, reply_to: reply });
    for (const result of [fresh, replied]) {
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.data.warnings).toEqual([]);
      expect(result.data.sent_copy).toEqual({ saved: true, folder: "INBOX/Éléments envoyés" });
    }
    expect(server.appended).toHaveLength(2);
    expect(server.appended[0]!.command).toContain('"INBOX/&AMk-l&AOk-ments envoy&AOk-s"');
  });

  it("names the failure category when the server refuses the copy", async () => {
    server = await startLaposteLikeServer({ rejectAppend: "[OVERQUOTA] mailbox is full" });
    const { deps } = setup(server.port);
    const result = await sendMessage(deps, "u", { ...base, subject: "Hello" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.sent).toBe(true);
    expect(result.data.sent_copy).toEqual({ saved: false, folder: null });
    expect(result.data.warnings.join(" ")).toMatch(/copy was not saved to Sent \(IMAP request failed\)/);
    expect(result.data.warnings.join(" ")).not.toContain("OVERQUOTA");
  });
});

describe("raw messages use CRLF line endings", () => {
  it("normalizes bare LF and CR in the body, for plain and encoded text", async () => {
    expect(toCrlf("a\nb\r\nc\rd")).toBe("a\r\nb\r\nc\r\nd");
    for (const text of ["Hello\nWorld\n", "Café\nMonde\n> quoted\n> line\n"]) {
      const built = await buildRawMessage({ accountEmail: "g@example.com", to: ["a@example.com"], cc: [], bcc: [], subject: "S", text, inReplyTo: "<x@example.com>", references: ["<x@example.com>"] });
      const raw = built.raw.toString("latin1");
      expect(/(^|[^\r])\n/.test(raw)).toBe(false);
      const parsed = await simpleParser(built.raw);
      expect(parsed.text?.replace(/\r\n/g, "\n").trim()).toBe(text.trim());
    }
  });
});
