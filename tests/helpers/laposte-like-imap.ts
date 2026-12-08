import { createServer, type Server, type Socket } from "node:net";

/**
 * A loopback IMAP server that behaves like a mailbox without SPECIAL-USE: folders are
 * listed with "/" as hierarchy delimiter and a modified UTF-7 French Sent folder.
 * It records raw commands, including APPEND, and can be told to refuse APPEND.
 */
export interface LaposteLikeServer {
  port: number;
  commands: string[];
  appended: { command: string; bytes: number }[];
  close(): Promise<void>;
}

export interface LaposteLikeOptions {
  folders?: string[];
  rejectAppend?: string;
  /** Refuse APPEND when the message has a bare LF, as strict servers do. */
  strictLineEndings?: boolean;
  /** Raw message returned for UID FETCH of the original. */
  original?: Buffer;
}

export async function startLaposteLikeServer(options: LaposteLikeOptions = {}): Promise<LaposteLikeServer> {
  const folders = options.folders ?? [
    "INBOX",
    "INBOX/&AMk-l&AOk-ments envoy&AOk-s",
    "INBOX/OUTBOX",
    "INBOX/Brouillons",
    "INBOX/Corbeille",
  ];
  const commands: string[] = [];
  const appended: { command: string; bytes: number }[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("* OK IMAP4 ready\r\n");
    let buffer: Buffer = Buffer.alloc(0);
    let literal: { tag: string; command: string; need: number; chunks: Buffer[] } | null = null;
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literal) {
          if (buffer.length < literal.need) return;
          const body = buffer.subarray(0, literal.need);
          buffer = buffer.subarray(literal.need);
          const rest = buffer.indexOf("\r\n");
          if (rest < 0) return;
          buffer = buffer.subarray(rest + 2);
          const done = literal;
          literal = null;
          appended.push({ command: done.command, bytes: body.length });
          if (options.strictLineEndings && /(^|[^\r])\n/.test(body.toString("latin1"))) socket.write(`${done.tag} NO [CANNOT] invalid message: bare LF\r\n`);
          else if (options.rejectAppend) socket.write(`${done.tag} NO ${options.rejectAppend}\r\n`);
          else socket.write(`${done.tag} OK [APPENDUID 1 7] APPEND completed\r\n`);
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 2);
        const space = line.indexOf(" ");
        const tag = line.slice(0, space);
        const command = line.slice(space + 1);
        commands.push(command);
        const verb = command.split(" ")[0]!.toUpperCase();
        if (verb === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1 UIDPLUS AUTH=PLAIN\r\n${tag} OK completed\r\n`);
        else if (verb === "LOGIN" || verb === "AUTHENTICATE") socket.write(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] logged in\r\n`);
        else if (verb === "LIST" || verb === "XLIST") {
          const args = [...command.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
          const [reference = "", pattern = ""] = args;
          if (pattern === "") socket.write(`* LIST (\\Noselect) "/" ""\r\n`);
          else {
            const regex = new RegExp(`^${(reference + pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/%/g, "[^/]*")}$`);
            for (const name of folders) if (regex.test(name)) socket.write(`* LIST (\\HasNoChildren) "/" "${name}"\r\n`);
          }
          socket.write(`${tag} OK completed\r\n`);
        } else if (verb === "APPEND") {
          const match = /\{(\d+)\+?\}$/.exec(command);
          if (!match) { socket.write(`${tag} BAD cannot parse APPEND\r\n`); continue; }
          literal = { tag, command, need: Number(match[1]), chunks: [] };
          if (!command.endsWith("+}")) socket.write("+ go ahead\r\n");
        } else if (verb === "SELECT" || verb === "EXAMINE") {
          socket.write(`* FLAGS (\\Seen)\r\n* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 10] ok\r\n${tag} OK [READ-ONLY] done\r\n`);
        } else if (verb === "UID" && command.toUpperCase().includes("FETCH") && options.original) {
          const original = options.original;
          socket.write(`* 1 FETCH (UID 9 BODY[]<0> {${original.length}}\r\n`);
          socket.write(original);
          socket.write(`)\r\n${tag} OK done\r\n`);
        } else if (verb === "LOGOUT") {
          socket.write(`* BYE bye\r\n${tag} OK done\r\n`);
          socket.end();
        } else socket.write(`${tag} OK done\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    commands,
    appended,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
