import { test, before, after } from "node:test";
import assert from "node:assert";
import * as net from "net";
import * as fs from "fs";
import * as crypto from "crypto";
import { spawn, type ChildProcess } from "child_process";

// With PORT set, test a server you started yourself. Otherwise start one just for the tests,
// with short timeouts and a small connection limit so those can be tested quickly.
const external = !!process.env.PORT;
const PORT = Number(process.env.PORT) || 3234;
const TLS_PORT = Number(process.env.TLS_PORT) || 3235;
const HEADER_TIMEOUT = external ? 10_000 : 1_000;
const testEnv = { WORKERS: "1", LOG: "0", HEADER_TIMEOUT_MS: "1000", IDLE_TIMEOUT_MS: "2000", MAX_CONNS: "20", MAX_BODY: String(1024 * 1024) };
const MAX_BODY = 1024 * 1024;
fs.writeFileSync("files/range.txt", "hello");

// run src/server.ts and wait until it says it's listening
function startServer(env: Record<string, string>): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", "src/server.ts"], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (d: Buffer) => d.toString().includes("listening") && resolve(child));
    child.on("exit", (code) => reject(new Error(`server exited with ${code}`)));
  });
}

let server: ChildProcess | null = null;
before(async () => {
  if (!external) server = await startServer({ ...testEnv, PORT: String(PORT), TLS_PORT: String(TLS_PORT) });
});
after(() => {
  server?.kill();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// sends raw bytes to the server and returns everything it answers
function sendRaw(raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PORT, "127.0.0.1");
    let answer = "";
    socket.on("connect", () => socket.end(raw));
    socket.on("data", (data) => (answer += data.toString("latin1")));
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
  });
}

// open a connection, write some bytes and keep it open; resolves with what came back when it closes
function holdOpen(raw: string, port = PORT): { socket: net.Socket; closed: Promise<string> } {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  if (raw) socket.write(raw);
  let answer = "";
  socket.on("data", (data) => (answer += data.toString("latin1")));
  const closed = new Promise<string>((resolve) => socket.on("close", () => resolve(answer)));
  return { socket, closed };
}

test("GET / says hello world", async () => {
  const res = await sendRaw("GET / HTTP/1.0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.ok(res.endsWith("hello world.\n"));
});

test("echo with Content-Length", async () => {
  const res = await sendRaw("POST /echo HTTP/1.0\r\nContent-Length: 3\r\n\r\nabc");
  assert.ok(res.includes("Content-Length: 3"));
  assert.ok(res.endsWith("\r\n\r\nabc"));
});

test("echo with chunked body", async () => {
  const res = await sendRaw(
    "POST /echo HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nHTTP\r\n6\r\nserver\r\n0\r\n\r\n"
  );
  assert.ok(res.includes("Transfer-Encoding: chunked"));
  assert.ok(res.endsWith("4\r\nHTTP\r\n6\r\nserver\r\n0\r\n\r\n"));
});

test("serves a file", async () => {
  const res = await sendRaw("GET /files/test.txt HTTP/1.0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.ok(res.includes("hello"));
});

test("missing file is 404", async () => {
  const res = await sendRaw("GET /files/nope.txt HTTP/1.0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 404 Not Found"));
});

test("cannot escape files folder", async () => {
  const res = await sendRaw("GET /files/../package.json HTTP/1.0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 404"));
});

test("bad request line is 400", async () => {
  const res = await sendRaw("hello\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 400 Bad Request"));
});

test("two requests on one connection (keep-alive)", async () => {
  const res = await sendRaw("GET / HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\n\r\n");
  assert.strictEqual(res.split("hello world.").length - 1, 2);
});


test("range 1-3 gives 206 and 'ell'", async () => {
  const res = await sendRaw("GET /files/range.txt HTTP/1.0\r\nRange: bytes=1-3\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 206 Partial Content"));
  assert.ok(res.includes("Content-Range: bytes 1-3/5"));
  assert.ok(res.endsWith("\r\n\r\nell"));
});

test("last 2 bytes gives 'lo'", async () => {
  const res = await sendRaw("GET /files/range.txt HTTP/1.0\r\nRange: bytes=-2\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 206"));
  assert.ok(res.endsWith("\r\n\r\nlo"));
});

test("range past the end is 416", async () => {
  const res = await sendRaw("GET /files/range.txt HTTP/1.0\r\nRange: bytes=100-\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 416"));
});

test("header over 8 KB is 413", async () => {
  const res = await sendRaw(`GET / HTTP/1.0\r\nX-Big: ${"a".repeat(9000)}\r\n\r\n`);
  assert.ok(res.startsWith("HTTP/1.1 413"));
});

test("HEAD has headers but no body", async () => {
  const res = await sendRaw("HEAD /files/range.txt HTTP/1.0\r\n\r\n");
  assert.ok(res.includes("Content-Length: 5"));
  assert.ok(res.endsWith("\r\n\r\n"));
});

test("same ETag gives 304", async () => {
  const first = await sendRaw("GET /files/range.txt HTTP/1.0\r\n\r\n");
  const etag = /ETag: (.*)\r\n/.exec(first)![1];
  const res = await sendRaw(`GET /files/range.txt HTTP/1.0\r\nIf-None-Match: ${etag}\r\n\r\n`);
  assert.ok(res.startsWith("HTTP/1.1 304"));
});

test("gzip when asked", async () => {
  const res = await sendRaw("GET /files/range.txt HTTP/1.0\r\nAccept-Encoding: gzip\r\n\r\n");
  assert.ok(res.includes("Content-Encoding: gzip"));
});

test("slow header gets 408", { timeout: 15_000 }, async () => {
  const start = Date.now();
  const res = await new Promise<string>((resolve) => {
    const socket = net.connect(PORT, "127.0.0.1");
    let answer = "";
    socket.write("GET / HTTP/1.1\r\n"); // never finish the header
    socket.on("data", (data) => (answer += data.toString("latin1")));
    socket.on("close", () => resolve(answer));
    socket.on("error", () => resolve(answer));
  });
  assert.ok(res.startsWith("HTTP/1.1 408"));
  assert.ok(Date.now() - start >= HEADER_TIMEOUT - 500);
});

test("websocket chat sends the message back", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const got = await new Promise<string>((resolve) => {
    ws.onopen = () => ws.send("hi");
    ws.onmessage = (e) => resolve(String(e.data));
  });
  ws.close();
  assert.strictEqual(got, "hi");
});

test("https works (needs certs/)", { skip: !fs.existsSync("certs/cert.pem") }, async () => {
  const tls = await import("node:tls");
  const res = await new Promise<string>((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port: TLS_PORT, rejectUnauthorized: false }, () =>
      socket.end("GET / HTTP/1.0\r\n\r\n"),
    );
    let answer = "";
    socket.on("data", (data) => (answer += data.toString("latin1")));
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
  });
  assert.ok(res.endsWith("hello world.\n"));
});

test("query string is ignored when finding the file", async () => {
  const res = await sendRaw("GET /files/range.txt?v=2 HTTP/1.0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.ok(res.endsWith("\r\n\r\nhello"));
});

test("files get a Content-Type", async () => {
  const res = await sendRaw("GET /files/range.txt HTTP/1.0\r\n\r\n");
  assert.ok(res.includes("Content-Type: text/plain; charset=utf-8"));
});

test("pipelined requests both get answers", async () => {
  const res = await sendRaw("GET / HTTP/1.1\r\n\r\nPOST /echo HTTP/1.0\r\nContent-Length: 3\r\n\r\nabc");
  assert.strictEqual(res.split("HTTP/1.1 200 OK").length - 1, 2);
  assert.ok(res.endsWith("abc"));
});

test("Content-Length plus chunked is rejected (no smuggling)", async () => {
  const res = await sendRaw(
    "POST /echo HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\n\r\n",
  );
  assert.ok(res.startsWith("HTTP/1.1 400"));
  assert.strictEqual(res.split("HTTP/1.1").length - 1, 1); // the hidden request never runs
});

test("two Content-Length headers are rejected", async () => {
  const res = await sendRaw("POST /echo HTTP/1.1\r\nContent-Length: 3\r\nContent-Length: 5\r\n\r\nabcde");
  assert.ok(res.startsWith("HTTP/1.1 400"));
});

test("POST with no length has an empty body", async () => {
  const res = await sendRaw("POST /echo HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\n\r\n");
  assert.strictEqual(res.split("HTTP/1.1 200 OK").length - 1, 2); // the GET is its own request
  assert.ok(res.endsWith("hello world.\n"));
});

test("Connection: close closes the connection", async () => {
  const { closed } = holdOpen("GET / HTTP/1.1\r\nConnection: close\r\n\r\n");
  const res = await Promise.race([closed, sleep(500).then(() => "still open")]); // before the 1 s header timeout
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.match(res, /Connection: close/);
});

test("Transfer-Encoding is not case-sensitive", async () => {
  const res = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: Chunked\r\n\r\n4\r\nHTTP\r\n0\r\n\r\n");
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.ok(res.endsWith("\r\n\r\n4\r\nHTTP\r\n0\r\n\r\n")); // decoded "HTTP", sent back chunked
});

test("unsupported transfer coding is 501, chunked not last is 400", async () => {
  const gz = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n");
  assert.ok(gz.startsWith("HTTP/1.1 501"));
  const bad = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked, gzip\r\n\r\n");
  assert.ok(bad.startsWith("HTTP/1.1 400"));
});

test("chunked body with trailer lines works, and keep-alive continues", async () => {
  const res = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n0\r\nX-T: 1\r\n\r\nGET / HTTP/1.1\r\n\r\n");
  assert.strictEqual(res.split("HTTP/1.1 200 OK").length - 1, 2);
  assert.ok(res.includes("4\r\nabcd\r\n0\r\n\r\n"));
});

test("absurd lengths are 400, not echoed back", async () => {
  const cl = await sendRaw("POST /echo HTTP/1.1\r\nContent-Length: 99999999999999999999999\r\n\r\nabc");
  assert.ok(cl.startsWith("HTTP/1.1 400"));
  const chunk = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nfffffffffffffffffff\r\nab");
  assert.ok(!chunk.includes("\r\nab\r\n")); // the bad chunk is never passed on
  assert.strictEqual(chunk.split("HTTP/1.1").length - 1, 1);
});

test("an error after the response started closes instead of sending a 2nd response", async () => {
  const res = await sendRaw("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\nzz\r\n");
  assert.ok(res.startsWith("HTTP/1.1 200 OK"));
  assert.strictEqual(res.split("HTTP/1.1").length - 1, 1);
});

test("Expect: 100-continue gets a 100 before the body", async () => {
  const { socket, closed } = holdOpen("POST /echo HTTP/1.1\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n");
  await sleep(200);
  socket.write("hi");
  const res = await closed;
  assert.ok(res.startsWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK"));
  assert.ok(res.endsWith("hi"));
});

test("stalled upload is closed by the idle timeout", { skip: external }, async () => {
  const start = Date.now();
  const { closed } = holdOpen("POST /echo HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc");
  await closed;
  const took = Date.now() - start;
  assert.ok(took >= 1_700 && took < 5_000, `closed after ${took} ms`);
});

test("past the connection limit you get 503", { skip: external }, async () => {
  const held = Array.from({ length: 20 }, () => holdOpen(""));
  await sleep(300);
  const res = await sendRaw("GET / HTTP/1.0\r\n\r\n");
  held.forEach((h) => h.socket.destroy());
  assert.ok(res.startsWith("HTTP/1.1 503"), res);
  await sleep(300);
  assert.ok((await sendRaw("GET / HTTP/1.0\r\n\r\n")).startsWith("HTTP/1.1 200"));
});

test("chat reaches everyone across 2 workers", { skip: external }, async (t) => {
  const multi = await startServer({ ...testEnv, WORKERS: "2", PORT: String(PORT + 10), TLS_PORT: String(TLS_PORT + 10) });
  t.after(() => multi.kill());
  await sleep(500); // let both workers start
  const clients = Array.from({ length: 8 }, () => new WebSocket(`ws://127.0.0.1:${PORT + 10}/ws`));
  await Promise.all(clients.map((c) => new Promise((r) => (c.onopen = r))));
  let got = 0;
  clients.forEach((c) => (c.onmessage = () => got++));
  clients[0].send("hello everyone");
  await sleep(500);
  clients.forEach((c) => c.close());
  assert.strictEqual(got, 8);
});

// Windows can't send a real SIGTERM to another process, so this one runs on Linux and macOS
test("shutdown lets a request in progress finish", { skip: external || process.platform === "win32" }, async () => {
  const port = PORT + 20;
  const child = await startServer({ ...testEnv, PORT: String(port), TLS_PORT: String(TLS_PORT + 20) });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const idle = holdOpen("", port); // a keep-alive connection doing nothing
  const busy = holdOpen("POST /echo HTTP/1.1\r\nContent-Length: 10\r\n\r\n01234", port);
  await sleep(200);
  child.kill("SIGTERM");
  await idle.closed; // closed right away, nothing to finish
  busy.socket.write("56789"); // the rest of the upload still arrives
  const res = await busy.closed;
  assert.ok(res.endsWith("0123456789"), res);
  assert.strictEqual(await exited, 0);
});

// --- malformed requests ---

// sends one bad request and checks it gets exactly one error answer and the connection is closed
async function expectRejected(raw: string, code = 400): Promise<void> {
  const res = await sendRaw(raw);
  assert.ok(res.startsWith(`HTTP/1.1 ${code}`), `${JSON.stringify(raw)} -> ${res.slice(0, 40)}`);
  assert.strictEqual(res.split("HTTP/1.1 ").length - 1, 1);
}

test("bad characters in header names are 400", async () => {
  const names = ["Bad Header", "X@Y", "X(Y)", "X\x01Y", "H\xe9llo", "", "Host ", "Host\t", "X/Y"];
  for (const n of names) await expectRejected(`GET / HTTP/1.1\r\n${n}: x\r\n\r\n`);
});

test("header line with no colon is 400", async () => {
  await expectRejected("GET / HTTP/1.1\r\nHost localhost\r\n\r\n");
});

test("control characters in header values are 400, tab is fine", async () => {
  for (const v of ["a\x00b", "a\rb", "a\x7fb", "a\x1bb", "a\x0bb"]) {
    await expectRejected(`GET / HTTP/1.1\r\nX-Test: ${v}\r\n\r\n`);
  }
  assert.ok((await sendRaw("GET / HTTP/1.0\r\nX-Test: a\tb\r\n\r\n")).startsWith("HTTP/1.1 200"));
});

test("folded (obs-fold) header line is 400", async () => {
  await expectRejected("GET / HTTP/1.1\r\nX-Test: a\r\n  b\r\n\r\n");
  await expectRejected("GET / HTTP/1.1\r\nX-Test: a\r\n\tb\r\n\r\n");
});

test("malformed request lines are 400, unknown version is 505", async () => {
  const lines = ["GET  / HTTP/1.1", "get / HTTP/1.1", "GET / HTTP/1.1 x", "GET /", "/ HTTP/1.1", " GET / HTTP/1.1", "GET\t/ HTTP/1.1", ""];
  for (const l of lines) await expectRejected(`${l}\r\nHost: x\r\n\r\n`);
  await expectRejected("GET / HTTP/2.0\r\n\r\n", 505);
});

test("bad Content-Length values are 400", async () => {
  for (const v of ["-1", "abc", "12, 13", "3, 3", "1e3", "+5", "0x10", "", "3 3"]) {
    await expectRejected(`POST /echo HTTP/1.1\r\nContent-Length: ${v}\r\n\r\nabc`);
  }
});

test("server still works after all the bad requests", async () => {
  assert.ok((await sendRaw("GET / HTTP/1.0\r\n\r\n")).startsWith("HTTP/1.1 200"));
});

// --- many clients at once ---

// sends bytes in pieces on one connection and returns all the bytes that come back
function sendBuf(parts: Buffer[], port = PORT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const got: Buffer[] = [];
    socket.on("connect", async () => {
      for (const p of parts) if (!socket.write(p)) await new Promise((r) => socket.once("drain", r));
      socket.end();
    });
    socket.on("data", (d: Buffer) => got.push(d));
    socket.on("close", () => resolve(Buffer.concat(got)));
    socket.on("error", reject);
  });
}

// splits a response into head and body, decoding a chunked body
function parseResp(res: Buffer): { head: string; body: Buffer } {
  const idx = res.indexOf("\r\n\r\n");
  const head = res.subarray(0, idx).toString("latin1");
  let rest = res.subarray(idx + 4);
  if (!/transfer-encoding: chunked/i.test(head)) return { head, body: rest };
  const out: Buffer[] = [];
  while (true) {
    const eol = rest.indexOf("\r\n");
    const size = parseInt(rest.subarray(0, eol).toString(), 16);
    if (size === 0) break;
    out.push(rest.subarray(eol + 2, eol + 2 + size));
    rest = rest.subarray(eol + 2 + size + 2);
  }
  return { head, body: Buffer.concat(out) };
}

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

test("200 clients at once, each with 5 keep-alive requests, all answered in order", { skip: external, timeout: 30_000 }, async (t) => {
  const port = PORT + 30;
  const busy = await startServer({ ...testEnv, MAX_CONNS: "1000", PORT: String(port), TLS_PORT: String(TLS_PORT + 30) });
  t.after(() => busy.kill());
  const stalled = holdOpen("GET / HTTP/1.1\r\nHost: x\r\n", port); // a slow client must not hold up the rest
  const one = async (c: number): Promise<void> => {
    let raw = "";
    for (let r = 0; r < 5; r++) {
      const body = `client ${c} request ${r}`;
      const close = r === 4 ? "Connection: close\r\n" : "";
      raw += `POST /echo HTTP/1.1\r\nContent-Length: ${body.length}\r\n${close}\r\n${body}`;
    }
    const res = (await sendBuf([Buffer.from(raw)], port)).toString("latin1");
    const bodies = res.split("HTTP/1.1 200 OK").slice(1).map((r) => r.split("\r\n\r\n")[1]);
    assert.deepStrictEqual(bodies, [0, 1, 2, 3, 4].map((r) => `client ${c} request ${r}`));
  };
  await Promise.all(Array.from({ length: 200 }, (_, c) => one(c)));
  stalled.socket.destroy();
});

test("50 chunked uploads at once all come back intact", { skip: external, timeout: 30_000 }, async (t) => {
  const port = PORT + 40;
  const busy = await startServer({ ...testEnv, MAX_CONNS: "1000", PORT: String(port), TLS_PORT: String(TLS_PORT + 40) });
  t.after(() => busy.kill());
  const one = async (): Promise<void> => {
    const data = crypto.randomBytes(200_000);
    const parts = [Buffer.from("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")];
    for (let i = 0; i < data.length; i += 16_384) {
      const piece = data.subarray(i, i + 16_384);
      parts.push(Buffer.from(piece.length.toString(16) + "\r\n"), piece, Buffer.from("\r\n"));
    }
    parts.push(Buffer.from("0\r\n\r\n"));
    const { body } = parseResp(await sendBuf(parts, port));
    assert.strictEqual(sha(body), sha(data));
  };
  await Promise.all(Array.from({ length: 50 }, one));
});

// --- big bodies and the body size limit ---

test("body exactly at the limit round-trips intact (Content-Length)", async () => {
  const data = crypto.randomBytes(MAX_BODY);
  const head = Buffer.from(`POST /echo HTTP/1.1\r\nContent-Length: ${data.length}\r\nConnection: close\r\n\r\n`);
  const { head: h, body } = parseResp(await sendBuf([head, data]));
  assert.ok(h.startsWith("HTTP/1.1 200"));
  assert.strictEqual(sha(body), sha(data));
});

test("body exactly at the limit round-trips intact (chunked)", async () => {
  const data = crypto.randomBytes(MAX_BODY);
  const parts = [Buffer.from("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")];
  for (let i = 0; i < data.length; i += 65_536) {
    parts.push(Buffer.from("10000\r\n"), data.subarray(i, i + 65_536), Buffer.from("\r\n"));
  }
  parts.push(Buffer.from("0\r\n\r\n"));
  const { body } = parseResp(await sendBuf(parts));
  assert.strictEqual(sha(body), sha(data));
});

test("Content-Length one byte over the limit is 413, before any body is read", async () => {
  await expectRejected(`POST /echo HTTP/1.1\r\nContent-Length: ${MAX_BODY + 1}\r\n\r\n`, 413);
  const res = await sendRaw(`POST /echo HTTP/1.1\r\nContent-Length: ${MAX_BODY + 1}\r\nExpect: 100-continue\r\n\r\n`);
  assert.ok(res.startsWith("HTTP/1.1 413"), res); // no "100 Continue": the client never sends the body
});

test("chunked body over the limit is cut off, never fully echoed", async () => {
  const parts = [Buffer.from("POST /echo HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n")];
  parts.push(Buffer.from(MAX_BODY.toString(16) + "\r\n"), Buffer.alloc(MAX_BODY, "a"), Buffer.from("\r\n1\r\nb\r\n0\r\n\r\n"));
  const res = (await sendBuf(parts)).toString("latin1");
  assert.ok(res.startsWith("HTTP/1.1 200")); // echo streams, so the status line went out first
  assert.ok(!res.includes("\r\nb\r\n") && !res.endsWith("0\r\n\r\n"));
  assert.strictEqual(res.split("HTTP/1.1 ").length - 1, 1);
});

test("one huge chunk size is refused without waiting for its data", async () => {
  const start = Date.now();
  const { closed } = holdOpen(`POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n${(MAX_BODY * 4).toString(16)}\r\n`);
  const res = await closed;
  assert.ok(Date.now() - start < 1_000, "closed right away, not after the idle timeout");
  assert.ok(res.startsWith("HTTP/1.1 200"));
  assert.strictEqual(res.split("HTTP/1.1 ").length - 1, 1); // no second (413) response glued on
});
