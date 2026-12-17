import * as net from "net";
import * as fs from "fs/promises";
import * as path from "path";
import * as stream from "stream";
import * as zlib from "zlib";
import * as crypto from "crypto";

type TCPConn = {
  socket: net.Socket;
  err: null | Error;
  ended: boolean;
  reader: null | { resolve: (value: Buffer) => void; reject: (reason: Error) => void };
};

function soInit(socket: net.Socket): TCPConn {
  const conn: TCPConn = { socket: socket, err: null, ended: false, reader: null };
  socket.on("data", (data: Buffer) => {
    console.assert(!!conn.reader);
    conn.socket.pause(); // backpressure: no more data until the next soRead()
    conn.reader!.resolve(data);
    conn.reader = null;
  });
  socket.on("end", () => {
    conn.ended = true;
    if (conn.reader) {
      conn.reader.resolve(Buffer.from("")); // EOF
      conn.reader = null;
    }
  });
  socket.on("error", (err: Error) => {
    conn.err = err;
    if (conn.reader) {
      conn.reader.reject(err);
      conn.reader = null;
    }
  });
  return conn;
}

function soRead(conn: TCPConn): Promise<Buffer> {
  console.assert(!conn.reader);
  return new Promise((resolve, reject) => {
    if (conn.err) return reject(conn.err);
    if (conn.ended) return resolve(Buffer.from(""));
    conn.reader = { resolve: resolve, reject: reject };
    conn.socket.resume();
  });
}

function soWrite(conn: TCPConn, data: Buffer): Promise<void> {
  console.assert(data.length > 0);
  return new Promise((resolve, reject) => {
    if (conn.err) return reject(conn.err);
    conn.socket.write(data, (err?: Error | null) => (err ? reject(err) : resolve()));
  });
}

// data.length is the capacity, length is the bytes in use
type DynBuf = { data: Buffer; length: number };

function bufPush(buf: DynBuf, data: Buffer): void {
  const newLen = buf.length + data.length;
  if (buf.data.length < newLen) {
    let cap = Math.max(buf.data.length, 32);
    while (cap < newLen) cap *= 2;
    const grown = Buffer.alloc(cap);
    buf.data.copy(grown, 0, 0, buf.length);
    buf.data = grown;
  }
  data.copy(buf.data, buf.length, 0);
  buf.length = newLen;
}

function bufPop(buf: DynBuf, len: number): void {
  buf.data.copyWithin(0, len, buf.length);
  buf.length -= len;
}

type HTTPReq = { method: string; uri: Buffer; version: string; headers: Buffer[] };
type HTTPRes = { code: number; headers: Buffer[]; body: BodyReader };
// length is -1 if unknown; read() returns an empty buffer at EOF
type BodyReader = {
  length: number;
  read: () => Promise<Buffer>;
  close?: () => Promise<void>; // give back resources (open files, etc.)
};

class HTTPError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const kMaxHeaderLen = 1024 * 8;

function cutMessage(buf: DynBuf): null | HTTPReq {
  const idx = buf.data.subarray(0, buf.length).indexOf("\r\n\r\n");
  if (idx < 0) {
    if (buf.length >= kMaxHeaderLen) throw new HTTPError(413, "header is too large");
    return null;
  }
  const msg = parseHTTPReq(buf.data.subarray(0, idx + 4));
  bufPop(buf, idx + 4);
  return msg;
}

function parseHTTPReq(data: Buffer): HTTPReq {
  const lines: Buffer[] = splitLines(data);
  const [method, uri, version] = parseRequestLine(lines[0]);
  const headers: Buffer[] = [];
  for (let i = 1; i < lines.length - 1; i++) {
    const h = Buffer.from(lines[i]); // copy
    if (!validateHeader(h)) throw new HTTPError(400, "bad field");
    headers.push(h);
  }
  console.assert(lines[lines.length - 1].length === 0);
  return { method: method, uri: uri, version: version, headers: headers };
}

// "GET / HTTP/1.1\r\nHost: x\r\n\r\n" -> ["GET / HTTP/1.1", "Host: x", ""]
function splitLines(data: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  while (start < data.length) {
    const end = data.indexOf("\r\n", start);
    lines.push(data.subarray(start, end));
    start = end + 2;
  }
  return lines;
}

// "GET /index.html HTTP/1.1" -> ["GET", "/index.html", "1.1"]
function parseRequestLine(line: Buffer): [string, Buffer, string] {
  const parts = line.toString("latin1").split(" ");
  if (parts.length !== 3) throw new HTTPError(400, "bad request line");
  const [method, uri, version] = parts;
  if (!/^[A-Z]+$/.test(method) || uri.length === 0) {
    throw new HTTPError(400, "bad request line");
  }
  if (version !== "HTTP/1.0" && version !== "HTTP/1.1") {
    throw new HTTPError(505, "HTTP version not supported");
  }
  return [method, Buffer.from(uri, "latin1"), version.slice(5)];
}

// `Name: value`, the name has no spaces, and no control chars (CR, LF) anywhere
function validateHeader(h: Buffer): boolean {
  const colon = h.indexOf(":");
  if (colon < 1) return false;
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(h.subarray(0, colon).toString("latin1"))) {
    return false;
  }
  return h.every((c) => c === 0x09 || (c >= 0x20 && c !== 0x7f));
}

// header names are case-insensitive
function fieldGet(headers: Buffer[], key: string): null | Buffer {
  for (const h of headers) {
    const colon = h.indexOf(":");
    if (h.subarray(0, colon).toString("latin1").toLowerCase() === key.toLowerCase()) {
      return Buffer.from(h.subarray(colon + 1).toString("latin1").trim(), "latin1");
    }
  }
  return null;
}

// digits only, unlike parseInt("12abc") === 12
function parseDec(s: string): number {
  return /^\d+$/.test(s) ? Number(s) : NaN;
}

function readerFromReq(conn: TCPConn, buf: DynBuf, req: HTTPReq): BodyReader {
  let bodyLen = -1;
  const contentLen = fieldGet(req.headers, "Content-Length");
  if (contentLen) {
    bodyLen = parseDec(contentLen.toString("latin1"));
    if (isNaN(bodyLen)) throw new HTTPError(400, "bad Content-Length.");
  }
  const bodyAllowed = !(req.method === "GET" || req.method === "HEAD");
  const chunked =
    fieldGet(req.headers, "Transfer-Encoding")?.equals(Buffer.from("chunked")) || false;
  if (!bodyAllowed && (bodyLen > 0 || chunked)) {
    throw new HTTPError(400, "HTTP body not allowed.");
  }
  if (!bodyAllowed) bodyLen = 0;

  if (bodyLen >= 0) {
    return readerFromConnLength(conn, buf, bodyLen);
  } else if (chunked) {
    return readerFromGenerator(readChunks(conn, buf));
  } else {
    return readerFromConnEOF(conn, buf);
  }
}

// read more bytes from the socket into buf; EOF here is an error
async function bufExpectMore(conn: TCPConn, buf: DynBuf, what: string): Promise<void> {
  const data = await soRead(conn);
  if (data.length === 0) throw new HTTPError(400, `Unexpected EOF in ${what}`);
  bufPush(buf, data);
}

// decode a chunked body: "4\r\nHTTP\r\n6\r\nserver\r\n0\r\n\r\n" -> "HTTP", "server"
async function* readChunks(conn: TCPConn, buf: DynBuf): AsyncGenerator<Buffer, void, void> {
  for (let last = false; !last; ) {
    let idx = buf.data.subarray(0, buf.length).indexOf("\r\n");
    while (idx < 0) {
      if (buf.length > 100) throw new HTTPError(400, "chunk size line too long");
      await bufExpectMore(conn, buf, "chunk size");
      idx = buf.data.subarray(0, buf.length).indexOf("\r\n");
    }
    const sizeStr = buf.data.subarray(0, idx).toString("latin1").split(";")[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeStr)) throw new HTTPError(400, "bad chunk size");
    let remain = parseInt(sizeStr, 16);
    bufPop(buf, idx + 2);
    last = remain === 0;
    while (remain > 0) {
      if (buf.length === 0) await bufExpectMore(conn, buf, "chunk data");
      const consume = Math.min(remain, buf.length);
      const data = Buffer.from(buf.data.subarray(0, consume));
      bufPop(buf, consume);
      remain -= consume;
      yield data;
    }
    while (buf.length < 2) await bufExpectMore(conn, buf, "chunk end");
    if (buf.data[0] !== 13 || buf.data[1] !== 10) throw new HTTPError(400, "bad chunk end");
    bufPop(buf, 2);
  }
}

// no length given: the body is everything until the client closes
function readerFromConnEOF(conn: TCPConn, buf: DynBuf): BodyReader {
  return {
    length: -1,
    read: async (): Promise<Buffer> => {
      if (buf.length > 0) {
        const data = Buffer.from(buf.data.subarray(0, buf.length));
        buf.length = 0;
        return data;
      }
      return await soRead(conn);
    },
  };
}

// turn a generator into a BodyReader of unknown length
function readerFromGenerator(gen: AsyncGenerator<Buffer, void, void>): BodyReader {
  return {
    length: -1,
    read: async (): Promise<Buffer> => {
      const r = await gen.next();
      if (r.done) return Buffer.from("");
      console.assert(r.value.length > 0);
      return r.value;
    },
    close: async (): Promise<void> => {
      await gen.return(); // stop the generator and run its finally blocks
    },
  };
}

function readerFromConnLength(conn: TCPConn, buf: DynBuf, remain: number): BodyReader {
  return {
    length: remain,
    read: async (): Promise<Buffer> => {
      if (remain === 0) return Buffer.from("");
      if (buf.length === 0) {
        const data = await soRead(conn);
        bufPush(buf, data);
        if (data.length === 0) throw new Error("Unexpected EOF from HTTP body");
      }
      const consume = Math.min(buf.length, remain);
      remain -= consume;
      const data = Buffer.from(buf.data.subarray(0, consume));
      bufPop(buf, consume);
      return data;
    },
  };
}

function readerFromMemory(data: Buffer): BodyReader {
  let done = false;
  return {
    length: data.length,
    read: async (): Promise<Buffer> => {
      if (done) return Buffer.from("");
      done = true;
      return data;
    },
  };
}

async function handleReq(req: HTTPReq, body: BodyReader): Promise<HTTPRes> {
  let resp: BodyReader;
  const uri = req.uri.toString("latin1");
  switch (uri) {
    case "/echo":
      resp = body;
      break;
    default:
      if (uri.startsWith("/files/")) {
        return await serveStaticFile(req, uri.slice("/files/".length));
      }
      resp = readerFromMemory(Buffer.from("hello world.\n"));
      break;
  }
  return {
    code: 200,
    headers: [Buffer.from("Server: my_first_http_server")],
    body: resp,
  };
}

const kFileRoot = path.resolve("files");

// map "/files/a.txt" to a file inside ./files, never outside it
function safePath(name: string): null | string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return null;
  }
  const full = path.resolve(kFileRoot, decoded);
  return full.startsWith(kFileRoot + path.sep) ? full : null;
}

function resp404(): HTTPRes {
  return { code: 404, headers: [], body: readerFromMemory(Buffer.from("Not Found\n")) };
}

// open a file and return all of it, or the part asked for by "Range"
async function serveStaticFile(req: HTTPReq, name: string): Promise<HTTPRes> {
  const full = safePath(name);
  if (!full) return resp404();
  let fp: null | fs.FileHandle = null;
  try {
    fp = await fs.open(full, "r");
    const stat = await fp.stat();
    if (!stat.isFile()) return resp404();
    const size = stat.size;
    const mtime = Math.floor(stat.mtimeMs / 1000) * 1000; // HTTP dates have no milliseconds
    const etag = `"${size.toString(16)}-${mtime.toString(16)}"`;
    const headers = [
      Buffer.from("Accept-Ranges: bytes"),
      Buffer.from(`ETag: ${etag}`),
      Buffer.from(`Last-Modified: ${new Date(mtime).toUTCString()}`),
      Buffer.from("Cache-Control: max-age=60"),
    ];
    if (notModified(req, etag, mtime)) {
      return { code: 304, headers, body: readerFromMemory(Buffer.from("")) };
    }
    const range = sameVersion(fieldGet(req.headers, "If-Range"), etag, mtime)
      ? parseRange(fieldGet(req.headers, "Range"), size)
      : null; // the file changed since the client's first part: send all of it
    if (range === "bad") {
      headers.push(Buffer.from(`Content-Range: bytes */${size}`));
      return { code: 416, headers, body: readerFromMemory(Buffer.from("bad range\n")) };
    }
    const [start, end] = range || [0, size];
    if (range) headers.push(Buffer.from(`Content-Range: bytes ${start}-${end - 1}/${size}`));
    const reader = readerFromStaticFile(fp, start, end);
    fp = null; // the reader owns the file now
    return { code: range ? 206 : 200, headers, body: reader };
  } catch (exc) {
    return resp404();
  } finally {
    await fp?.close(); // only runs if we still own it
  }
}

// does the client already have this version? (If-None-Match wins over If-Modified-Since)
function notModified(req: HTTPReq, etag: string, mtime: number): boolean {
  const inm = fieldGet(req.headers, "If-None-Match");
  if (inm) {
    const tags = inm.toString("latin1").split(",").map((t) => t.trim().replace(/-gzip"$/, '"'));
    return tags.includes(etag) || tags.includes("*");
  }
  const ims = fieldGet(req.headers, "If-Modified-Since");
  if (ims) {
    const since = Date.parse(ims.toString("latin1"));
    return !isNaN(since) && mtime <= since;
  }
  return false;
}

// "If-Range" holds an ETag or a date; no header means "yes, use the range"
function sameVersion(ifRange: null | Buffer, etag: string, mtime: number): boolean {
  if (!ifRange) return true;
  const v = ifRange.toString("latin1");
  return v.startsWith('"') ? v === etag : Date.parse(v) === mtime;
}

// "bytes=0-499" -> [0, 500] (end not included); null = no range; "bad" = 416
function parseRange(value: null | Buffer, size: number): null | "bad" | [number, number] {
  if (!value) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.toString("latin1"));
  if (!m || (m[1] === "" && m[2] === "")) return null; // can't understand it: send everything
  let start: number, end: number;
  if (m[1] === "") {
    start = Math.max(size - Number(m[2]), 0); // "bytes=-500": the last 500 bytes
    end = size;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size : Math.min(Number(m[2]) + 1, size);
  }
  if (start >= size || start >= end) return "bad";
  return [start, end];
}

// read bytes [start, end) of a file piece by piece; stop if the file got shorter
function readerFromStaticFile(fp: fs.FileHandle, start: number, end: number): BodyReader {
  let pos = start;
  return {
    length: end - start,
    read: async (): Promise<Buffer> => {
      const want = Math.min(64 * 1024, end - pos);
      if (want === 0) return Buffer.from("");
      const r = await fp.read({ buffer: Buffer.allocUnsafe(want), position: pos });
      if (r.bytesRead === 0) throw new Error("file size changed, abandon it!");
      pos += r.bytesRead;
      return r.buffer.subarray(0, r.bytesRead);
    },
    close: async (): Promise<void> => await fp.close(),
  };
}

// is gzip in "Accept-Encoding: gzip, br;q=1.0, identity;q=0" with q > 0?
function acceptsGzip(req: HTTPReq): boolean {
  const value = fieldGet(req.headers, "Accept-Encoding");
  if (!value) return false;
  for (const part of value.toString("latin1").split(",")) {
    const [name, ...params] = part.split(";").map((x) => x.trim());
    if (name.toLowerCase() !== "gzip" && name !== "*") continue;
    const q = params.find((x) => x.startsWith("q="));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

// gzip the body if the client can take it
function compressResp(req: HTTPReq, res: HTTPRes): HTTPRes {
  res.headers.push(Buffer.from("Vary: Accept-Encoding"));
  if (res.code !== 200 || !acceptsGzip(req)) return res;
  const headers = res.headers.map((h) =>
    fieldGet([h], "ETag") ? Buffer.from(h.toString("latin1").replace(/"$/, '-gzip"')) : h,
  );
  headers.push(Buffer.from("Content-Encoding: gzip"));
  return { code: res.code, headers, body: gzipFilter(res.body) };
}

// BodyReader -> Node stream
function readableFromReader(reader: BodyReader): stream.Readable {
  return stream.Readable.from(
    (async function* () {
      while (true) {
        const data = await reader.read();
        if (data.length === 0) return;
        yield data;
      }
    })(),
  );
}

// Node stream -> BodyReader
function readerFromReadable(r: stream.Readable): BodyReader {
  const it = r[Symbol.asyncIterator]();
  return {
    length: -1,
    read: async (): Promise<Buffer> => {
      while (true) {
        const x = await it.next();
        if (x.done) return Buffer.from("");
        if (x.value.length > 0) return x.value; // an empty piece would look like EOF
      }
    },
    close: async (): Promise<void> => {
      r.destroy();
    },
  };
}

// compress a body on the fly: reader -> gzip stream -> reader
function gzipFilter(reader: BodyReader): BodyReader {
  const gz = zlib.createGzip();
  stream.pipeline(readableFromReader(reader), gz, () => {}); // errors show up when reading gz
  const out = readerFromReadable(gz);
  return {
    length: -1,
    read: out.read,
    close: async (): Promise<void> => {
      await out.close?.();
      await reader.close?.();
    },
  };
}

// send the response; unknown length means chunked; HEAD and 304 get no body
async function writeHTTPResp(conn: TCPConn, resp: HTTPRes, head = false): Promise<void> {
  const chunked = resp.body.length < 0;
  console.assert(!fieldGet(resp.headers, "Content-Length"));
  if (resp.code === 304) {
    await soWrite(conn, encodeHTTPResp(resp));
    return;
  }
  if (chunked) {
    resp.headers.push(Buffer.from("Transfer-Encoding: chunked"));
  } else {
    resp.headers.push(Buffer.from(`Content-Length: ${resp.body.length}`));
  }
  await soWrite(conn, encodeHTTPResp(resp));
  if (head) return;
  while (true) {
    const data = await resp.body.read();
    if (data.length === 0) break;
    if (chunked) {
      const size = Buffer.from(data.length.toString(16) + "\r\n");
      await soWrite(conn, Buffer.concat([size, data, Buffer.from("\r\n")]));
    } else {
      await soWrite(conn, data);
    }
  }
  if (chunked) await soWrite(conn, Buffer.from("0\r\n\r\n"));
}

// "HTTP/1.1 200 OK\r\nName: value\r\n\r\n", built as one buffer for one write
function encodeHTTPResp(resp: HTTPRes): Buffer {
  const reasons: Record<number, string> = {
    101: "Switching Protocols", 200: "OK", 206: "Partial Content", 304: "Not Modified", 400: "Bad Request", 404: "Not Found",
    416: "Range Not Satisfiable", 413: "Content Too Large",
    501: "Not Implemented", 505: "HTTP Version Not Supported",
  };
  const lines: Buffer[] = [Buffer.from(`HTTP/1.1 ${resp.code} ${reasons[resp.code] || "Unknown"}\r\n`)];
  for (const h of resp.headers) lines.push(h, Buffer.from("\r\n"));
  lines.push(Buffer.from("\r\n"));
  return Buffer.concat(lines);
}

// a queue where pop() waits while it's empty and push() waits while it's full
type Queue<T> = {
  items: T[];
  cap: number;
  closed: boolean;
  popWaiters: ((v: T | null) => void)[];
  pushWaiters: (() => void)[];
};

function qNew<T>(cap: number): Queue<T> {
  return { items: [], cap: cap, closed: false, popWaiters: [], pushWaiters: [] };
}

// add without waiting; false if full or closed
function qTryPush<T>(q: Queue<T>, v: T): boolean {
  if (q.closed || q.items.length >= q.cap) return false;
  const waiter = q.popWaiters.shift();
  if (waiter) waiter(v); // someone is already waiting: hand it over directly
  else q.items.push(v);
  return true;
}

// add, waiting while the queue is full (this is the backpressure)
async function qPush<T>(q: Queue<T>, v: T): Promise<void> {
  while (!qTryPush(q, v)) {
    if (q.closed) throw new Error("queue closed");
    await new Promise<void>((resolve) => q.pushWaiters.push(resolve));
  }
}

// take the oldest item, waiting while it's empty; null means closed
async function qPop<T>(q: Queue<T>): Promise<T | null> {
  if (q.items.length > 0) {
    const v = q.items.shift()!;
    q.pushWaiters.shift()?.(); // there's room now: wake one waiting pusher
    return v;
  }
  if (q.closed) return null;
  return new Promise((resolve) => q.popWaiters.push(resolve));
}

// wake everyone up so nobody waits forever
function qClose<T>(q: Queue<T>): void {
  q.closed = true;
  for (const w of q.popWaiters) w(null);
  for (const w of q.pushWaiters) w();
  q.popWaiters = [];
  q.pushWaiters = [];
}

type WSMsg = { type: "text" | "binary"; data: Buffer };
type WSConn = { recv: Queue<WSMsg>; send: Queue<Buffer> }; // send holds ready-made frames
type WSFrame = { fin: boolean; opcode: number; payload: Buffer };

const kWSMaxSize = 1024 * 1024;

// switch the connection to WebSocket, then run the reader, the writer and the handler
async function wsServe(
  conn: TCPConn, buf: DynBuf, req: HTTPReq, handler: (ws: WSConn) => Promise<void>,
): Promise<void> {
  const key = fieldGet(req.headers, "Sec-WebSocket-Key");
  const version = fieldGet(req.headers, "Sec-WebSocket-Version")?.toString("latin1");
  if (req.method !== "GET" || !key || version !== "13") {
    throw new HTTPError(400, "bad websocket request");
  }
  const accept = crypto
    .createHash("sha1")
    .update(key.toString("latin1") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  await soWrite(conn, encodeHTTPResp({
    code: 101,
    headers: [
      Buffer.from("Upgrade: websocket"),
      Buffer.from("Connection: Upgrade"),
      Buffer.from(`Sec-WebSocket-Accept: ${accept}`),
    ],
    body: readerFromMemory(Buffer.from("")),
  }));

  const ws: WSConn = { recv: qNew(16), send: qNew(16) };
  void wsReadLoop(conn, buf, ws).catch(() => {}).finally(() => qClose(ws.recv));
  const writing = wsWriteLoop(conn, ws).catch(() => {}).finally(() => {
    qClose(ws.send);
    qClose(ws.recv);
  });
  try {
    await handler(ws);
  } finally {
    await qPush(ws.send, wsEncode(0x8, Buffer.from(""))).catch(() => {}); // say goodbye
    qClose(ws.send);
  }
  await writing; // let the writer send what's left
}

// read frames: answer pings, join pieces into messages, put messages in ws.recv
async function wsReadLoop(conn: TCPConn, buf: DynBuf, ws: WSConn): Promise<void> {
  let parts: Buffer[] = [];
  let size = 0;
  let type = 0; // 0 = not in the middle of a message
  while (true) {
    const f = await wsReadFrame(conn, buf);
    if (f.opcode === 0x8) return; // close
    if (f.opcode === 0x9) {
      await qPush(ws.send, wsEncode(0xa, f.payload)); // ping -> pong
      continue;
    }
    if (f.opcode === 0xa) continue; // pong: nothing to do
    if (f.opcode === 0x1 || f.opcode === 0x2) {
      if (type) throw new Error("expected a continuation frame");
      type = f.opcode;
    } else if (f.opcode !== 0x0 || !type) {
      throw new Error("unexpected frame");
    }
    parts.push(f.payload);
    size += f.payload.length;
    if (size > kWSMaxSize) throw new Error("message too large");
    if (f.fin) {
      await qPush(ws.recv, { type: type === 0x1 ? "text" : "binary", data: Buffer.concat(parts) });
      parts = [];
      size = 0;
      type = 0;
    }
  }
}

// the only place that writes to the socket after the upgrade
async function wsWriteLoop(conn: TCPConn, ws: WSConn): Promise<void> {
  while (true) {
    const frame = await qPop(ws.send);
    if (frame === null) return;
    await soWrite(conn, frame);
  }
}

// wait until buf holds at least n bytes
async function bufNeed(conn: TCPConn, buf: DynBuf, n: number): Promise<void> {
  while (buf.length < n) await bufExpectMore(conn, buf, "websocket frame");
}

// parse one frame: [FIN+opcode] [MASK+len] [ext len] [mask key] [payload]
async function wsReadFrame(conn: TCPConn, buf: DynBuf): Promise<WSFrame> {
  await bufNeed(conn, buf, 2);
  const b0 = buf.data[0];
  const b1 = buf.data[1];
  let len = b1 & 0x7f;
  let pos = 2;
  if (len === 126) {
    await bufNeed(conn, buf, 4);
    len = buf.data.readUInt16BE(2);
    pos = 4;
  } else if (len === 127) {
    await bufNeed(conn, buf, 10);
    const big = buf.data.readBigUInt64BE(2);
    len = big > BigInt(kWSMaxSize) ? kWSMaxSize + 1 : Number(big);
    pos = 10;
  }
  if (len > kWSMaxSize) throw new Error("frame too large");
  if (!(b1 & 0x80)) throw new Error("client frames must be masked");
  await bufNeed(conn, buf, pos + 4 + len);
  const mask = buf.data.subarray(pos, pos + 4);
  const payload = Buffer.alloc(len);
  for (let i = 0; i < len; i++) payload[i] = buf.data[pos + 4 + i] ^ mask[i % 4];
  bufPop(buf, pos + 4 + len);
  return { fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload: payload };
}

// make a server frame (servers don't mask)
function wsEncode(opcode: number, payload: Buffer): Buffer {
  let head: Buffer;
  if (payload.length < 126) {
    head = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65536) {
    head = Buffer.from([0x80 | opcode, 126, 0, 0]);
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, payload]);
}

const chatRoom = new Set<WSConn>();

// a chat room: every message from one client goes to everyone
async function chatHandler(ws: WSConn): Promise<void> {
  chatRoom.add(ws);
  try {
    while (true) {
      const msg = await qPop(ws.recv);
      if (!msg) return;
      const frame = wsEncode(msg.type === "text" ? 0x1 : 0x2, msg.data);
      for (const other of chatRoom) {
        if (!qTryPush(other.send, frame)) qClose(other.send); // too slow: kick it out
      }
    }
  } finally {
    chatRoom.delete(ws);
  }
}

async function serveClient(conn: TCPConn): Promise<void> {
  const buf: DynBuf = { data: Buffer.alloc(0), length: 0 };
  while (true) {
    const msg: null | HTTPReq = cutMessage(buf);
    if (!msg) {
      const data = await soRead(conn);
      bufPush(buf, data);
      if (data.length === 0 && buf.length === 0) return;
      if (data.length === 0) throw new HTTPError(400, "Unexpected EOF.");
      continue;
    }
    if (fieldGet(msg.headers, "Upgrade")?.toString("latin1").toLowerCase() === "websocket") {
      if (msg.uri.toString("latin1") !== "/ws") throw new HTTPError(404, "no websocket here");
      return await wsServe(conn, buf, msg, chatHandler); // this connection is not HTTP anymore
    }
    const reqBody: BodyReader = readerFromReq(conn, buf, msg);
    const res: HTTPRes = compressResp(msg, await handleReq(msg, reqBody));
    try {
      await writeHTTPResp(conn, res, msg.method === "HEAD");
    } finally {
      await res.body.close?.(); // always clean up, even on errors
    }
    if (msg.version === "1.0") return;
    // read what's left of the body, so the next request starts at the right place
    while ((await reqBody.read()).length > 0) {}
  }
}

async function newConn(socket: net.Socket): Promise<void> {
  const conn: TCPConn = soInit(socket);
  try {
    await serveClient(conn);
  } catch (exc) {
    console.error("exception:", exc);
    if (exc instanceof HTTPError) {
      const resp: HTTPRes = {
        code: exc.code,
        headers: [],
        body: readerFromMemory(Buffer.from(exc.message + "\n")),
      };
      try {
        await writeHTTPResp(conn, resp);
      } catch (exc) {}
    }
  } finally {
    socket.destroy();
  }
}

const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true, noDelay: true });
server.on("connection", (socket: net.Socket) => void newConn(socket));
server.on("error", (err: Error) => { throw err; });
server.listen({ host: "127.0.0.1", port: 1234 }, () => console.log("listening on 127.0.0.1:1234"));
