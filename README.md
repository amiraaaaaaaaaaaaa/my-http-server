# my-http-server

[![tests](https://github.com/amiraaaaaaaaaaaaa/my-http-server/actions/workflows/test.yml/badge.svg)](https://github.com/amiraaaaaaaaaaaaa/my-http-server/actions/workflows/test.yml)

A web server I wrote from scratch in TypeScript, without Express or Node's built-in `http` module.

When you open a website, your browser sends a short text message to a server, something like *"give me /index.html"*, and the server sends the page back. Frameworks handle all of that for you, so you never see it. I wanted to see it, so I started from a raw network connection that only gives you bytes, and wrote everything else myself: reading the request, sending the response, streaming big files, compression, caching, live chat over WebSockets, HTTPS, and spreading the work across every CPU core.

It's about 900 lines in one file, [`src/server.ts`](src/server.ts), and has no runtime dependencies.

![Two browser tabs chatting live through the server](docs/chat.png)

*Two browser tabs talking over WebSockets. The page, the connection upgrade and every frame go through my code.*

![Starting the server and asking for part of a file](docs/demo.png)

Every header in that response was put there by code in this repo.

**Built with:** TypeScript, run directly by Node.js 24. It only uses Node's low-level built-in modules: `net` (TCP), `tls`, `fs`, `zlib`, `crypto`, `stream`, `cluster`. Tests use `node:test`. There's no framework and no npm packages.

## Features

| | |
|---|---|
| **HTTP/1.1** | request parsing, keep-alive, pipelining, HEAD |
| **Bodies** | `Content-Length` and chunked, both ways, streamed rather than loaded into memory |
| **Static files** | served from `files/`, with path traversal blocked |
| **Range requests** | `206 Partial Content` and `416`, for resuming downloads and seeking in video |
| **Caching** | `ETag`, `Last-Modified`, `Cache-Control`, `304 Not Modified` |
| **Compression** | gzip on the fly when the client asks for it |
| **WebSocket** | handshake, frames, ping/pong, and a small chat room at `/ws` |
| **HTTPS** | TLS on a second port, with WebSocket over TLS (`wss://`) too |
| **All CPU cores** | one worker process per core sharing the same port; a crashed worker is replaced |
| **Slow clients** | the header must arrive within 10 s (`408`), and a connection silent for 30 s is closed |
| **Connection limit** | past the limit, new connections get a quick `503` instead of slowing everyone down |
| **Graceful shutdown** | on Ctrl+C or `docker stop`, it stops accepting new connections and lets requests in progress finish |
| **Request log** | one line per request: time, method, path, status, duration |
| **Safety** | strict parsing of the request line and headers, an 8 KB header limit and a 10 MB body limit, with clear `400` / `404` / `413` / `505` errors |
| **Docker and CI** | a small Dockerfile; GitHub Actions type-checks and runs the tests on Linux and Windows on every push |

## Quick start

You need **Node.js 24+**. It runs the TypeScript file directly, with no build step. The server has no dependencies, so you don't even need `npm install` to run it.

```
git clone https://github.com/amiraaaaaaaaaaaaa/my-http-server.git
cd my-http-server
npm start
```

```
12 workers listening on http://127.0.0.1:1234
2026-12-17T21:11:26.306Z GET / 200 1.2ms
2026-12-17T21:11:26.341Z GET /files/hello.txt 206 3.5ms
2026-12-17T21:11:26.374Z GET /files/nope.txt 404 0.9ms
```

The number of workers is however many CPU cores you have. Every request gets one log line. Press Ctrl+C to stop: it finishes what's in progress first.

In another terminal (on Windows, use `curl.exe`, since PowerShell's `curl` is something else):

```
curl.exe http://127.0.0.1:1234/                              # hello world
curl.exe --data-binary "hello" http://127.0.0.1:1234/echo    # sends your body back
curl.exe -i http://127.0.0.1:1234/files/hello.txt             # a file, with cache headers
curl.exe -i -r 0-1 http://127.0.0.1:1234/files/hello.txt      # just the first 2 bytes
curl.exe --compressed -D - http://127.0.0.1:1234/files/hello.txt   # gzipped
```

**Try the chat:** open [http://127.0.0.1:1234/files/chat.html](http://127.0.0.1:1234/files/chat.html) in two browser tabs and type in one. Add `?name=alice` to the address to choose a name.

### HTTPS

Make a self-signed certificate once. Git for Windows ships `openssl`, and on Linux and macOS it's already there:

```
mkdir certs
openssl req -x509 -newkey rsa:2048 -nodes -keyout certs/key.pem -out certs/cert.pem -days 365 -subj "/CN=localhost" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
```

On Windows, if `openssl` isn't found, use `& "C:\Program Files\Git\usr\bin\openssl.exe"` instead. Restart the server and it also listens on port 1235:

```
curl.exe -k https://127.0.0.1:1235/
```

`-k` tells curl to accept a self-signed certificate. `certs/`, `*.pem` and `*.key` are in `.gitignore`, so the private key never gets committed. It has never been in the Git history either.

### Settings

Everything has a sensible default. You can change any of it with an environment variable:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `1234` | HTTP port |
| `TLS_PORT` | `1235` | HTTPS port (only used if `certs/` exists) |
| `WORKERS` | number of CPU cores | `1` runs a single process |
| `MAX_CONNS` | `1000` | open connections allowed per worker |
| `HEADER_TIMEOUT_MS` | `10000` | time a client gets to send the whole header |
| `IDLE_TIMEOUT_MS` | `30000` | close a connection after this much silence |
| `MAX_BODY` | `10485760` (10 MB) | largest request body accepted; bigger ones get `413` |
| `HOST` | `127.0.0.1` | `0.0.0.0` to accept connections from other machines (the Docker image does this) |
| `LOG` | on | `0` turns off the per-request log |

```powershell
$env:WORKERS="1"; node src/server.ts      # PowerShell
WORKERS=1 node src/server.ts              # bash
```

### Docker

```
docker build -t my-http-server .
docker run --rm -p 1234:1234 my-http-server
```

The image is the official `node:24-alpine` plus the server file and `files/`. There's no build step and no `node_modules`. It runs as the unprivileged `node` user. `docker stop` sends SIGTERM, which triggers the graceful shutdown. For HTTPS inside Docker, mount your certificates: `-v ./certs:/app/certs -p 1235:1235`.

### Deploying

Any host that runs a Dockerfile can run this, for example Render, Railway or Fly.io. Point it at the repo and it builds the image. These hosts tell the app which port to use through the `PORT` variable, which the server already reads. They also handle HTTPS in front of it, so you don't need `certs/` there.

## How it works

### The big picture

```mermaid
flowchart LR
    subgraph Clients
        B1([Browser])
        B2([curl])
        B3([Chat page])
    end
    B1 & B2 -->|HTTP :1234| L
    B3 -->|wss :1235| T[TLS layer]
    T --> L
    subgraph Primary["Primary process"]
        L{{Shared listening socket}}
        RELAY[Chat relay]
    end
    L --> W1 & W2
    subgraph W1["Worker 1 (one per CPU core)"]
        direction TB
        A1[Accept, or 503 when full] --> P1[Parse request<br/>400 / 413 / 408 on bad input]
        P1 --> R1{Route}
        R1 -->|/| H1[hello]
        R1 -->|/echo| E1[stream body back]
        R1 -->|/files/*| F1[static files<br/>range, ETag, gzip]
        R1 -->|/ws| WS1[WebSocket chat]
    end
    W2["Worker 2 ... N<br/>(same pipeline)"]
    WS1 <-->|chat messages| RELAY
    W2 <-->|chat messages| RELAY
```

Every worker runs the same code and takes connections from the same port. Each connection is handled from start to finish by one worker. The only thing the workers share is the chat, which goes through the primary process. The diagrams below zoom in on one connection.

### The layers

The server is a stack of small layers. Each one does a single job and only talks to the layer next to it.

```mermaid
flowchart TB
    C([Browser / curl]) <-->|raw bytes over TCP| S
    S["<b>Socket wrapper</b><br/>soRead / soWrite<br/><i>turns events into await, adds backpressure</i>"]
    S --> B["<b>Byte buffer</b><br/>DynBuf<br/><i>collects bytes until a full message is in</i>"]
    B --> P["<b>HTTP parser</b><br/>cutMessage / parseHTTPReq<br/><i>finds the end of the header, validates it</i>"]
    P --> R["<b>Body readers</b><br/>BodyReader<br/><i>one interface for every kind of body</i>"]
    R --> H["<b>Handler</b><br/>handleReq<br/><i>/ &nbsp; /echo &nbsp; /files/* &nbsp; /ws</i>"]
    H --> G["<b>gzip</b><br/>compressResp"]
    G --> W["<b>Response writer</b><br/>writeHTTPResp<br/><i>Content-Length or chunked</i>"]
    W --> S
```

### One request, start to finish

```mermaid
sequenceDiagram
    participant Client
    participant Server as serveClient loop
    participant App as handleReq
    Client->>Server: GET /files/video.mp4 + headers
    Note over Server: read bytes until "\r\n\r\n"<br/>parse and check the header
    Server->>App: request + body reader
    Note over App: open file, check ETag / Range
    App-->>Server: status + headers + body reader
    Server->>Client: HTTP/1.1 200 OK + headers
    loop 64 KB at a time
        Server->>Client: next piece of the file
    end
    Note over Server: close the file (always, even on error)
    Note over Client,Server: connection stays open for the next request
```

### WebSocket: three tasks per connection

After the upgrade handshake, every WebSocket connection runs three small loops that pass messages through queues with a size limit:

```mermaid
flowchart LR
    Sock((socket)) --> RL[reader loop<br/><i>decodes frames,<br/>answers pings</i>]
    RL --> RQ[[recv queue]]
    RQ --> HD[chat handler]
    HD --> SQ[[send queue]]
    SQ --> WL[writer loop<br/><i>the only one that<br/>writes to the socket</i>]
    WL --> Sock
```

Only the writer touches the socket, so frames never get mixed together. If someone in the chat can't keep up and their queue fills, they get disconnected instead of slowing the room down for everyone.

### Using every CPU core

JavaScript runs on one thread, so one process can only use one core. On startup, the primary process starts one worker per core, and they all accept connections on the same port. The catch is the chat room. Two people connected to different workers are in different processes, so they can't see each other's messages directly. Chat messages go through the primary, which passes them on to every worker:

```mermaid
flowchart TB
    subgraph P[primary process]
        M{{passes chat messages<br/>to every worker,<br/>restarts crashed workers}}
    end
    subgraph W1[worker 1]
        A1[alice]
    end
    subgraph W2[worker 2]
        B1[bob]
    end
    subgraph W3[worker 3]
        C1[carol]
    end
    A1 -- "hi" --> M
    M --> W1 & W2 & W3
```

## Design decisions

**Sockets as promises.** Node gives you sockets as events, which makes a parser hard to follow. I wrapped them so the code reads top to bottom with `await soRead(conn)`. The socket pauses after each read and resumes only when the code asks for more. If my code is slow, incoming data waits in the OS instead of filling up memory.

**One body interface for everything.** A body might come from memory, the socket, a file, a chunked upload or a gzip stream. All of them look the same:

```ts
type BodyReader = {
  length: number;                 // -1 if unknown -> sent chunked
  read: () => Promise<Buffer>;    // empty buffer = done
  close?: () => Promise<void>;    // give back files, streams, etc.
};
```

The response writer doesn't care where the bytes come from. Adding gzip was just wrapping one reader in another.

**Never load a whole body.** A 2 GB upload to `/echo` goes back out piece by piece and memory stays flat. I checked this with a 50 MB random file: the SHA-256 of what went in matches what came out.

**Clean up no matter what.** An open file has exactly one owner at a time. Every response body is closed in a `finally`, so a client that disconnects halfway through a download doesn't leave a file handle open.

**Don't trust the input.** Header names and values are checked for illegal characters. `Content-Length` must be plain digits, because `parseInt("12abc")` quietly returns 12. A request with both `Content-Length` and `Transfer-Encoding`, or two `Content-Length` headers, is refused with `400`, because that disagreement is how request smuggling works. A request with neither has no body. GET can't have a body. Headers are capped at 8 KB and WebSocket messages at 1 MB. `/files/../secret` gets a 404.

**Don't let slow clients hold connections hostage.** A classic attack called *slowloris* opens lots of connections and sends the header one byte every few seconds, so the server waits forever. Here the whole header has to arrive within 10 seconds, or the client gets a `408` and is disconnected. A connection where nothing moves for 30 seconds, in either direction, is closed. That covers a stalled upload, or a client that stops reading a download. WebSocket connections are exempt from the idle timeout, because people in a chat are often quiet.

**Say no early.** Each worker keeps count of its open connections. Past the limit, a new connection gets an instant `503` and is closed. It's better to turn a few people away quickly than to let everyone slow to a crawl.

## Tests

```
npm test
```

![All tests passing](docs/tests.png)

49 tests cover:

- **Normal use:** keep-alive, pipelining, chunked bodies, ranges, ETags, gzip, HEAD, WebSocket chat, HTTPS.
- **Malformed requests:** broken request lines, header names with spaces or characters like `@` and `(`, a missing colon, control characters (`NUL`, bare `CR`, `DEL`) in header values, folded header lines, and bad `Content-Length` values such as `-1`, `1e3` and `12, 13`. Each one must get exactly one `400` and a closed connection, and the server must keep working afterwards.
- **Many clients at once:** 200 connections at the same time, each sending 5 pipelined requests, while a slow client holds a half-sent header. Every answer has to come back on the right connection, in order. A second test runs 50 chunked uploads of 200 KB at once and checks each one by SHA-256.
- **Big bodies:** a body exactly at the size limit comes back intact, both with `Content-Length` and chunked. One byte over gets `413` before any of the body is read, and with `Expect: 100-continue` the client is never told to send it. A chunked body that goes over the limit partway through is cut off, and a single huge chunk size is refused at once without waiting for its data.
- **Attacks and edge cases:** request smuggling, huge lengths, slow headers (`408`), the connection limit (`503`), stalled uploads, graceful shutdown.

The tests start their own copies of the server, with short timeouts and a small connection limit, so slow cases like the `408` and the `503` take seconds instead of minutes. The whole run takes about 5 seconds. They open raw TCP and TLS connections and check the exact bytes that come back. The shutdown test sends a real SIGTERM, which Windows can't do, so it runs on Linux (in CI). To test a server you started yourself instead, set `PORT` (and `TLS_PORT`).

`npm run typecheck` runs the TypeScript compiler over everything with `strict` on. Both run in GitHub Actions on every push.

## Numbers

Measured on my laptop (Intel i5-12450H, 12 threads, 16 GB, Windows 11) with [autocannon](https://github.com/mcollina/autocannon), 100 connections for 10 seconds. The load tool ran on the same machine, so it was competing with the server for CPU.

| Test | 1 worker | 12 workers |
|---|---|---|
| `GET /` (small response) | ~18,000 req/s, 5 ms avg latency | ~37,000 req/s, 2.3 ms avg |
| `GET /files/test.txt` (open, stat and read a file each time) | ~4,300 req/s | ~8,400 req/s |

I ran it again on a 4-core cloud VM (Intel Xeon 2.3 GHz, Linux, Node 22) to get latency percentiles, with autocannon on the same machine. 100 connections for 15 seconds, request log off:

| Test | Workers | Requests/s | p50 | p97.5 | p99 | Max |
|---|---|---|---|---|---|---|
| `GET /` | 1 | 26,200 | 3 ms | 5 ms | 6 ms | 144 ms |
| `GET /` | 4 | 83,600 | 1 ms | 2 ms | 3 ms | 43 ms |
| `POST /echo` (1 KB body) | 1 | 23,500 | 4 ms | 5 ms | 6 ms | 30 ms |
| `POST /echo` (1 KB body) | 4 | 78,000 | 1 ms | 3 ms | 4 ms | 50 ms |
| `GET /files/test.txt` | 1 | 7,600 | 12 ms | 16 ms | 17 ms | 79 ms |
| `GET /files/test.txt` | 4 | 24,800 | 3 ms | 8 ms | 9 ms | 60 ms |

No errors and no non-2xx responses in any run. The rare max values come from garbage collection pauses and the first requests while the JIT warms up. To repeat it:

```
LOG=0 WORKERS=1 PORT=18080 node src/server.ts
npx autocannon -c 100 -d 15 http://127.0.0.1:18080/
npx autocannon -c 100 -d 15 -m POST -i body1k.txt http://127.0.0.1:18080/echo
```

- **1 GB upload to `/echo`:** came back byte for byte (same SHA-256). The server's memory went up by less than 70 MB while it streamed, because the body never sits in memory all at once.
- **Chat:** 24 browser clients spread across 12 workers, and every one of them got the message.

## Problems I ran into

**The header size limit that only worked half the time.** I limit headers to 8 KB, so nobody can send a huge header and eat memory. When I tested a 9 KB header with curl, it went straight through with a `200`. It turned out my check only ran while the server was still waiting for the end of the header. If the whole header arrived in one TCP read, the server found the end right away and never checked the size. The fix was one extra line: check the size again once the end is found. I added a test for it, so it can't come back.

**A request smuggling hole, plus three smaller parsing bugs.** A review of my code said my body parsing was too trusting, so I sent raw requests at my own server to check. All four problems were real:
- A request with `Content-Length: 5` *and* `Transfer-Encoding: chunked` was read using the length. The leftover bytes then ran as a second, hidden request. A proxy in front of my server would only see one request, so an attacker could sneak the second one past it. That's request smuggling, the thing I said I was protecting against.
- A POST with no length header made the server read "until the client closes", so the next request on the same connection was eaten as the body. Only responses can be read that way. A request with no length has an empty body.
- `Connection: close` was ignored, and the connection stayed open.
- `Transfer-Encoding: Chunked` with a capital C wasn't recognised, because I compared the bytes exactly. Header values like this aren't case-sensitive.

The fix is a few lines in one function. Both headers together, or two different lengths, get a `400`. No length means no body. `Connection: close` closes after the response. The transfer coding is lowercased and split on commas, and anything other than plain `chunked` gets `501 Not Implemented`. Each bug has a test that failed before the fix and passes now.

**Numbers too big for JavaScript, and a few more edge cases.** After that I threw about 40 strange raw requests at the server. `Content-Length: 99999999999999999999999` became `1e+23` in JavaScript and was echoed back as an invalid header. Now lengths are limited to 15 digits and chunk sizes to 12 hex digits. Chunked bodies with trailer lines after the last chunk failed, and now those lines are skipped. A bad chunk found after the `200` was already sent made the server glue a second `400` response onto the first, and now it just closes. I also added `Expect: 100-continue`, so curl doesn't wait a second before big uploads.

**No limit on body size.** Because `/echo` streams, I thought big bodies were fine. But a client could still send an endless chunked body and keep a worker busy forever, and a route that ignores the body still had to read through all of it to reach the next request. Now there's a `MAX_BODY` limit (10 MB by default). A `Content-Length` over it gets `413` straight away. For chunked bodies, every chunk size is added up before its data is read, so one huge chunk is refused without waiting. If the response has already started, the connection is just closed instead of gluing a second response on.

**Links with `?something` gave a 404.** When I built the chat page, `chat.html?name=alice` returned "Not Found". The server was looking for a file literally named `chat.html?name=alice`. The query string has to be cut off before looking up the file. I only noticed because I used my own server for something real.

**Multiple CPU cores would have split the chat room.** With several worker processes, Alice and Bob can land on different workers. Processes don't share memory, so each worker would have its own chat room, and they couldn't see each other's messages. So each worker sends chat messages to the primary process, which passes them on to every worker. I tested it with 24 clients across 12 workers.

## Trade-offs

- **Raw `net` instead of Node's `http` module.** It's slower to write and easier to get wrong, but the whole point was to understand what `http` does for you. In a real project I'd use the `http` module or a framework.
- **One file instead of many modules.** It's easier to read top to bottom like a book, and to compare with each chapter. A bigger project would split it into `http/`, `ws/` and `files/`.
- **Processes (cluster) instead of threads.** Worker threads can share memory, but each request would still need care to stay thread-safe. Processes are simpler and a crash only takes down one worker. The price is that shared state, like the chat room, has to be passed around as messages.
- **A body interface I wrote myself instead of Node streams everywhere.** `read()` returning a promise is simple to reason about and test. I only convert to Node streams at the one place that needs them (gzip).
- **Turning clients away with `503` instead of queueing them.** A queue hides the problem until memory runs out. A fast "no" keeps the server healthy for the people already connected.

## Project layout

```
src/server.ts        the whole server
src/server-test.ts   tests (node:test)
src/echo-server.ts   my working copy, typed out chapter by chapter
files/               files served under /files/ (including the chat page)
docs/                screenshots for this README
certs/               your local HTTPS key and certificate (not committed)
Dockerfile           container image
.github/workflows/   CI: type-check and tests on Linux and Windows
```

## What I'd add next

The first version had no HTTPS, no timeouts, no connection limit, no graceful shutdown, no logs, and ran on a single core. Those are done now. With more time, I'd add:

- **HTTP/2.** It's a different protocol: binary frames, many requests in parallel over one connection, and header compression. It would be a project of its own, on top of the TLS layer that's already here.
- **Real certificates.** The server reads any `certs/key.pem` and `cert.pem`, so a Let's Encrypt certificate would work. Renewing it automatically isn't built in.
- **Metrics**, such as a `/metrics` page with request counts and latency, for a dashboard like Grafana.
- **A shared chat across machines.** Workers share the chat through the primary, which only works on one machine. Several machines would need something like Redis pub/sub.

It listens on `127.0.0.1` only. Before putting it on the internet, I'd still put a battle-tested proxy like nginx in front of it.
