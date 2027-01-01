import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { generateTestMasterKey, loadMasterKey } from "../src/crypto/index.js";
import { migrate, openDatabase } from "../src/db/index.js";
import type { ImapGateway } from "../src/mail/imap-gateway.js";
import { createSmtpGateway } from "../src/mail/smtp-gateway.js";
import { createMemorySendRecorder } from "../src/services/send-log.js";
import { createWebHandler } from "../src/web/index.js";
import { authenticateDatabaseKey, createOpenMailServer } from "../src/server/index.js";
import { SqliteCredentialStore } from "../src/store/index.js";
import { BLOG_URL, PUBLIC_PAGES, SITE_ORIGIN } from "../src/web/seo.js";

const imap: ImapGateway = {
  withClient() {
    return Promise.reject(new Error("IMAP must not run in web unit tests"));
  },
  withMailbox() {
    return Promise.reject(new Error("IMAP must not run in web unit tests"));
  },
  appendMessage() {
    return Promise.reject(new Error("IMAP must not run in web unit tests"));
  },
};

describe("crawler files and blog links", () => {
  let db: Database | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise<void>((resolve, reject) => closing.close((err) => (err ? reject(err) : resolve())));
    }
    db?.close();
    db = undefined;
  });

  async function start(): Promise<string> {
    const master = loadMasterKey(generateTestMasterKey());
    db = openDatabase(":memory:");
    migrate(db);
    const web = createWebHandler({
      db,
      masterKey: master,
      imap,
      smtp: createSmtpGateway(),
      publicUrl: "https://mcp.example.test",
      trustProxy: false,
      allowInsecureLocalhost: false,
      secureCookies: false,
      bodyLimit: 1024 * 1024,
    });
    server = createOpenMailServer({
      store: new SqliteCredentialStore(db, master),
      imap,
      smtp: createSmtpGateway(),
      sends: createMemorySendRecorder(),
      authenticate: (header) => authenticateDatabaseKey(db!, header),
      web,
      security: { publicUrl: "https://mcp.example.test", trustProxy: false },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("serves robots.txt as plain text with both sitemaps", async () => {
    const base = await start();
    const res = await fetch(`${base}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await res.text();
    expect(body).toContain("User-agent: *\nAllow: /\n");
    expect(body).toContain("Disallow: /dashboard\n");
    expect(body).toContain("Disallow: /mcp\n");
    expect(body).toContain("Sitemap: https://openmail.tools/sitemap.xml\n");
    expect(body).toContain("Sitemap: https://openmail.tools/blog/sitemap.xml\n");
    expect(body).not.toMatch(/Disallow: \/(blog)?\n/);

    const head = await fetch(`${base}/robots.txt`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("serves sitemap.xml listing every public page", async () => {
    const base = await start();
    const res = await fetch(`${base}/sitemap.xml`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const body = await res.text();
    expect(body.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(body).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    for (const path of PUBLIC_PAGES) {
      const page = await fetch(`${base}${path}`);
      expect(page.status).toBe(200);
      expect(body).toContain(`<loc>${SITE_ORIGIN}${path}</loc>`);
    }
    expect(body.match(/<loc>/g)?.length).toBe(PUBLIC_PAGES.length);
  });

  it("links the homepage to the blog on the root domain", async () => {
    const base = await start();
    const html = await (await fetch(`${base}/`)).text();
    const links = html.match(new RegExp(`<a [^>]*href="${BLOG_URL}"[^>]*>Blog</a>`, "g"));
    expect(links?.length).toBe(2);
    expect(BLOG_URL).toBe("https://openmail.tools/blog/");
  });

  it("still returns JSON 404 for unknown paths", async () => {
    const base = await start();
    const res = await fetch(`${base}/sitemap.txt`);
    expect(res.status).toBe(404);
  });
});

