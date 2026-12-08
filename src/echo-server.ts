import * as net from "net";

// Node sockets are callback/event based. This little wrapper lets us use
// async/await instead. `reader` holds the resolve/reject of whatever
// soRead() call is currently waiting for data (there's at most one).
type TCPConn = {
  socket: net.Socket;
  err: null | Error; // first error we saw, if any
  ended: boolean; // true once the client has sent EOF
  reader: null | {
    resolve: (value: Buffer) => void;
    reject: (reason: Error) => void;
  };
};

// Wrap a socket and hook up the event handlers once.
function soInit(socket: net.Socket): TCPConn {
  const conn: TCPConn = {
    socket: socket,
    err: null,
    ended: false,
    reader: null,
  };

  socket.on("data", (data: Buffer) => {
    // We only resume the socket inside soRead(), so someone must be waiting.
    console.assert(conn.reader);
    // Pause right away so no more data arrives until the next soRead().
    // This is our backpressure: we only read as fast as we can handle it.
    conn.socket.pause();
    conn.reader!.resolve(data);
    conn.reader = null;
  });

  socket.on("end", () => {
    // The client is done sending. Remember it, and if a read is waiting,
    // hand it an empty buffer, which is how we signal EOF.
    conn.ended = true;
    if (conn.reader) {
      conn.reader.resolve(Buffer.alloc(0));
      conn.reader = null;
    }
  });

  socket.on("error", (err: Error) => {
    // Keep the error so later reads/writes fail fast, and wake up any
    // pending read so it doesn't hang forever.
    conn.err = err;
    if (conn.reader) {
      conn.reader.reject(err);
      conn.reader = null;
    }
  });

  return conn;
}

// Wait for the next chunk of data. An empty buffer means EOF.
function soRead(conn: TCPConn): Promise<Buffer> {
  // Two reads at once would overwrite each other's `reader`.
  console.assert(!conn.reader);

  return new Promise((resolve, reject) => {
    // If something already happened, answer immediately.
    if (conn.err) {
      reject(conn.err);
      return;
    }
    if (conn.ended) {
      resolve(Buffer.alloc(0));
      return;
    }

    // Otherwise park the promise and let data flow again.
    conn.reader = { resolve: resolve, reject: reject };
    conn.socket.resume();
  });
}

// Send data and wait until the socket has accepted it.
function soWrite(conn: TCPConn, data: Buffer): Promise<void> {
  console.assert(data.length > 0);

  return new Promise((resolve, reject) => {
    if (conn.err) {
      reject(conn.err);
      return;
    }

    conn.socket.write(data, (err?: Error | null) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

// A Node Buffer has a fixed size, so we keep a bigger one and track how much
// of it is actually used. `data.length` is the capacity, `length` is the
// number of bytes we really have.
type DynBuf = {
  data: Buffer;
  length: number;
};

// Append data to the end of the buffer, growing it if needed.
function bufPush(buf: DynBuf, data: Buffer): void {
  const newLen = buf.length + data.length;
  if (buf.data.length < newLen) {
    // Not enough room. Double the capacity until it fits, so that copying
    // stays cheap on average (amortized O(1) per byte).
    let cap = Math.max(buf.data.length, 32);
    while (cap < newLen) {
      cap *= 2;
    }
    const grown = Buffer.alloc(cap);
    buf.data.copy(grown, 0, 0, buf.length);
    buf.data = grown;
  }
  data.copy(buf.data, buf.length, 0);
  buf.length = newLen;
}

// Drop `len` bytes from the front by sliding the rest down.
// (Not the most efficient approach, see section 5.5, but simple.)
function bufPop(buf: DynBuf, len: number): void {
  buf.data.copyWithin(0, len, buf.length);
  buf.length -= len;
}

// Messages are separated by '\n'. If the buffer holds a full message, remove
// it and return it (including the '\n'). If not, return null so the caller
// knows to read more data.
function cutMessage(buf: DynBuf): null | Buffer {
  const idx = buf.data.subarray(0, buf.length).indexOf("\n");
  if (idx < 0) {
    return null; // no complete message yet
  }
  // subarray() is just a view into our buffer, so copy it with Buffer.from()
  // before bufPop() overwrites those bytes.
  const msg = Buffer.from(buf.data.subarray(0, idx + 1));
  bufPop(buf, idx + 1);
  return msg;
}

// Handle one client: pull messages out of the byte stream and reply to each.
async function serveClient(socket: net.Socket): Promise<void> {
  const conn: TCPConn = soInit(socket);
  const buf: DynBuf = { data: Buffer.alloc(0), length: 0 };

  while (true) {
    // Try to take one complete message from what we've buffered so far.
    // There may already be several in there if the client pipelined them.
    const msg: null | Buffer = cutMessage(buf);
    if (!msg) {
      // Not enough data for a full message, so read some more.
      const data: Buffer = await soRead(conn);
      if (data.length === 0) {
        // EOF: the client closed the connection.
        console.log("end connection");
        return;
      }
      bufPush(buf, data);
      continue; // go back and try to cut a message again
    }

    // We have a full message, so handle it.
    if (msg.equals(Buffer.from("quit\n"))) {
      await soWrite(conn, Buffer.from("Bye.\n"));
      socket.destroy();
      return;
    } else {
      const reply = Buffer.concat([Buffer.from("Echo: "), msg]);
      await soWrite(conn, reply);
    }
  }
}

// Run a client and make sure the socket always gets cleaned up, even on errors.
async function newConn(socket: net.Socket): Promise<void> {
  console.log("new connection", socket.remoteAddress, socket.remotePort);
  try {
    await serveClient(socket);
  } catch (exc) {
    console.error("exception:", exc);
  } finally {
    socket.destroy();
  }
}

// pauseOnConnect: new sockets start paused, so no data is lost before soInit
//   attaches its handlers. We resume them ourselves in soRead().
// allowHalfOpen: don't auto-close our side when the client stops sending.
//   We decide when to close.
const server = net.createServer({
  allowHalfOpen: true,
  pauseOnConnect: true,
});

server.on("connection", (socket: net.Socket) => {
  // No await here on purpose: each client runs on its own, so one slow
  // client doesn't hold up the others.
  void newConn(socket);
});

server.on("error", (err: Error) => {
  throw err;
});

server.listen({ host: "127.0.0.1", port: 1234 }, () => {
  console.log("listening on 127.0.0.1:1234");
});
