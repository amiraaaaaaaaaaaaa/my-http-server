import * as net from "net";

// A socket wrapped so we can use await instead of callbacks
type TCPConn = {
  socket: net.Socket;
  err: null | Error;
  ended: boolean;
  reader: null | { resolve: (value: Buffer) => void; reject: (reason: Error) => void };
};

// Wraps a socket and sets up its data, end and error events
function soInit(socket: net.Socket): TCPConn {
  const conn: TCPConn = { socket: socket, err: null, ended: false, reader: null };
  socket.on("data", (data: Buffer) => {
    console.assert(!!conn.reader);
    conn.socket.pause();
    conn.reader!.resolve(data);
    conn.reader = null;
  });
  socket.on("end", () => {
    conn.ended = true;
    if (conn.reader) {
      conn.reader.resolve(Buffer.from(""));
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

// Waits for the next piece of data (an empty buffer means the client is done)
function soRead(conn: TCPConn): Promise<Buffer> {
  console.assert(!conn.reader);
  return new Promise((resolve, reject) => {
    if (conn.err) return reject(conn.err);
    if (conn.ended) return resolve(Buffer.from(""));
    conn.reader = { resolve: resolve, reject: reject };
    conn.socket.resume();
  });
}

// Sends data and waits until it's sent
function soWrite(conn: TCPConn, data: Buffer): Promise<void> {
  console.assert(data.length > 0);
  return new Promise((resolve, reject) => {
    if (conn.err) return reject(conn.err);
    conn.socket.write(data, (err?: Error | null) => (err ? reject(err) : resolve()));
  });
}

// A buffer that can grow (data = storage, length = bytes actually used)
type DynBuf = { data: Buffer; length: number };

// Adds data to the end of the buffer, making it bigger if needed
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

// Removes len bytes from the front of the buffer
function bufPop(buf: DynBuf, len: number): void {
  buf.data.copyWithin(0, len, buf.length);
  buf.length -= len;
}

// A request header, a response, and a way to read a body piece by piece
type HTTPReq = { method: string; uri: Buffer; version: string; headers: Buffer[] };
type HTTPRes = { code: number; headers: Buffer[]; body: BodyReader };
type BodyReader = { length: number; read: () => Promise<Buffer> };

// An error that gets sent back to the client as an error page
class HTTPError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const kMaxHeaderLen = 1024 * 8;

// Takes one full request header out of the buffer, or returns null if it's not all here yet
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

// Turns the raw header bytes into an HTTPReq
function parseHTTPReq(data: Buffer): HTTPReq {
  const lines: Buffer[] = splitLines(data);
  const [method, uri, version] = parseRequestLine(lines[0]);
  const headers: Buffer[] = [];
  for (let i = 1; i < lines.length - 1; i++) {
    const h = Buffer.from(lines[i]);
    if (!validateHeader(h)) throw new HTTPError(400, "bad field");
    headers.push(h);
  }
  console.assert(lines[lines.length - 1].length === 0);
  return { method: method, uri: uri, version: version, headers: headers };
}

// Splits the header into lines at each \r\n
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

// Reads the first line, like "GET /echo HTTP/1.1", into method, uri and version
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

// Checks that a header line looks like "Name: value"
function validateHeader(h: Buffer): boolean {
  const colon = h.indexOf(":");
  if (colon < 1) return false;
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(h.subarray(0, colon).toString("latin1"))) {
    return false;
  }
  return h.every((c) => c === 0x09 || (c >= 0x20 && c !== 0x7f));
}

// Finds a header's value by name (upper or lower case doesn't matter)
function fieldGet(headers: Buffer[], key: string): null | Buffer {
  for (const h of headers) {
    const colon = h.indexOf(":");
    if (h.subarray(0, colon).toString("latin1").toLowerCase() === key.toLowerCase()) {
      return Buffer.from(h.subarray(colon + 1).toString("latin1").trim(), "latin1");
    }
  }
  return null;
}

// Turns a string of digits into a number, or NaN if it isn't only digits
function parseDec(s: string): number {
  return /^\d+$/.test(s) ? Number(s) : NaN;
}

// Picks the right way to read the request body, based on the headers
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
    throw new HTTPError(501, "TODO");
  } else {
    throw new HTTPError(501, "TODO");
  }
}

// Reads exactly `remain` bytes of body from the connection, piece by piece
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

// A body made from data already in memory: gives it all once, then says "done"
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

// Decides what to answer: /echo sends the body back, anything else says hello world
async function handleReq(req: HTTPReq, body: BodyReader): Promise<HTTPRes> {
  let resp: BodyReader;
  switch (req.uri.toString("latin1")) {
    case "/echo":
      resp = body;
      break;
    default:
      resp = readerFromMemory(Buffer.from("hello world.\n"));
      break;
  }
  return {
    code: 200,
    headers: [Buffer.from("Server: my_first_http_server")],
    body: resp,
  };
}

// Sends the response header, then the body
async function writeHTTPResp(conn: TCPConn, resp: HTTPRes): Promise<void> {
  if (resp.body.length < 0) throw new Error("TODO: chunked encoding");
  console.assert(!fieldGet(resp.headers, "Content-Length"));
  resp.headers.push(Buffer.from(`Content-Length: ${resp.body.length}`));
  await soWrite(conn, encodeHTTPResp(resp));
  while (true) {
    const data = await resp.body.read();
    if (data.length === 0) break;
    await soWrite(conn, data);
  }
}

// Turns the response header into bytes, like "HTTP/1.1 200 OK\r\n..."
function encodeHTTPResp(resp: HTTPRes): Buffer {
  const reasons: Record<number, string> = {
    200: "OK", 400: "Bad Request", 413: "Content Too Large",
    501: "Not Implemented", 505: "HTTP Version Not Supported",
  };
  const lines: Buffer[] = [Buffer.from(`HTTP/1.1 ${resp.code} ${reasons[resp.code] || "Unknown"}\r\n`)];
  for (const h of resp.headers) lines.push(h, Buffer.from("\r\n"));
  lines.push(Buffer.from("\r\n"));
  return Buffer.concat(lines);
}

// Handles one client: reads requests one after another and answers each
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
    const reqBody: BodyReader = readerFromReq(conn, buf, msg);
    const res: HTTPRes = await handleReq(msg, reqBody);
    await writeHTTPResp(conn, res);
    if (msg.version === "1.0") return;
    while ((await reqBody.read()).length > 0) {}
  }
}

// Runs one client, sends an error page if something goes wrong, and always closes the socket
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

// Starts the server on 127.0.0.1:1234
const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true, noDelay: true });
server.on("connection", (socket: net.Socket) => void newConn(socket));
server.on("error", (err: Error) => { throw err; });
server.listen({ host: "127.0.0.1", port: 1234 }, () => console.log("listening on 127.0.0.1:1234"));


async function writeHTTPResp(conn: TCPConn, resp: HTTPRes): Promise <void> {
  const chunked = resp.body.length < 0;
  console.assert(!fieldGet(resp.headers, "Content-length"));
  if (chunked) {
    resp.headers.push(Buffer.from("Transfer-Encoding: chunked"));

  }else {
    resp.headers.push(Buffer.from(`Content-Length ${resp.body.length}`));
  }
  await soWrite(conn, encodeHTTPResp(resp));
  while (true) {
    const data = await resp.body.read();
    if (data.length === 0) break;
    if (chunked) {
      const sze = Buffer.from(data.length.toString(16) + "\r\n");
      await soWrite(conn,Buffer.concat([size,data,Buffer.from("\r\n")]));
    }else {
      await soWrite(conn,data);

    }
  }
  if (chunked) await soWrite(conn, Buffer.from("0\r\n\r\n"))
}

function* abc() {
  yield "a";
  yield "b";
  yield "c";
}

const g = abc();
g.next();
g.next();
g.next();

function readerFromGenerator(gen: AsyncGenerator<Buffer, void, void>): BodyReader{
  return {
    length: -1,
    read: async ():Promise<Buffer> => {
      const r = await gen.next();
      if (r.done) return Buffer.from("");
      console.assert(r.value.length > 0);
      return r.values;
    },
  };
}

async function* countSheep(): AsyncGenerator<Buffer, void, void> {
  for (let i = 1; i<=5; i++) {
    await new Promise((resolve) => setTimeout(resolve,1000));
    yield Buffer.from(`${i} sheep\n`);
  }
}

case "/sheep":
  resp = readerFromGenerator(countSheep());
  break;

// read more bytes from the socket into buf; EOF here is an error
async function bufExpectMore(conn:TCPConn, buf:DynBuf, what: string): Promise<void> {
  const data = await soRead(conn);
  if (data.length === 0) throw new HTTPError(400, `Unexpected EOF in ${what}`);
  bufPush(buf, data);
}

// decode a chunked body: "4\r\nHTTP\r\n6\r\nserver\r\n0\r\n\r\n" -> "HTTP", "server"

async function* readChunks(conn: TCPConn, buf:DynBuf): AsyncGenerator<Buffer, void, void> {
  for (let last = false; !last;) {
    let idx = buf.data.subarray(0,buf.length).indexOf("\r\n");
    while (idx < 0) {
      if (builtinModules.length > 100) throw new
      HTTPError(400, "chunk size line too long");
      await bufExpectMore(conn, buf, "chunk size");
      idx = buf.data.subarray(0,buf.length).indexOf("\r\n");
    }
    const sizeStr = buf.data.subarray(0,idx).toString("latin1").split(";")[0].trim();
    if(!/^[0-9a-fA-F]+$/.test(sizeStr)) throw new
    HTTPError(400, "bad chunk size");
    let remain = parseInt(sizeStr,16);
    bufPop(buf, idx + 2);
    last = remain === 0;
    while (remain > 0) {
      if (buf.length === 0) await
      bufExpectMore(conn, buf, "chunk data");
      const consume = Math.min(remain,buf.length);
      const data = Buffer.from(buf.data.subarray(0,consume));
      bufPop(buf, consume);
      remain -= consume;
      yield data;
    }
    while (buf.length < 2) await
    bufExpectMore(conn, buf, "chunk end");
    if (buf.data[0] !== 13 || buf.data[1] !== 10)
      throw new HTTPError(400, "bad chunk end");
    bufPop(buf,2);
  }
}

// no length given: the body is everything until the client closes
function readerFromConnEOF(conn:TCPConn, buf:DynBuf): Bodyreader(): {
  return {
    length: -1,
    read: async (); Promise<Buffer> => {
      if (buf.length > 0) {
        const data =
        Buffer.from(bufExpectMore.data.subarray(0, bufExpectMore.length));
        buf.length = 0;
        return data;
      }
      return await soRead(conn);
    },
  };
}

if (bodyLen >= 0) {
  return readerFromConnLength(connect,buf,bodyLen);

} else if (chunked) {
  return readerFromGenerator(readChunks(conn,buf));

} else {
  return readerFromConnEOF(connect,buf);
}
