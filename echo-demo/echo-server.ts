//callback

import { prototype } from "events";
import * as net from "net";

function newConn(socket: net.Socket): void {
  console.log("new connection", socket.remoteAddress, socket.remotePort);

  socket.on("end", () => {
    console.log("Eof");
  });

  socket.on("data", (data: Buffer) => {
    console.log("data:", data);
    socket.write(data);

    if (data.includes("q")) {
      console.log("closing");
      socket.end();
    }
  });
}

let server = net.createServer({ allowHalfOpen: true });
server.on("connection", newConn);
server.on("error", (err: Error) => {
  throw err;
});
server.listen({ host: "127.0.0.1", port: 1234 });




//promise

// while (running) {
//   let socket = await server.accept();
//   newConn(socket); // no `await` on this
// }

// async function newConn(socket: any) {
//   while (true) {
//     let data = await socket.read();
//     if (!data) {
//       break; // EOF
//     }
//     await socket.write(data);
//   }
// }




type TCPConn = {
  socket:net.Socket;
  reader:null|{
    resolve:(value:Buffer) => void;
    reject:(reason:Error) => void;
  };
};


function SoInit(socket:net.Socket): TCPConn {
  const conn: TCPConn = {
    socket:socket,reader:null,
  };
  socket.on('data',(data:Buffer) => {
    console.assert(conn.reader);
    conn.socket.pause();
    conn.reader!.resolve(data);
    conn.reader = null;
  });
  return conn;
}







function soRead(conn:TCPConn): Promise<Buffer> {
  console.assert(!conn.reader);
  return new Promise((resolve, reject) => {
    conn.reader = {resolve: resolve, reject: reject};
    conn.socket.resume();
  });
}

const server = net.createServer({
  pauseOnConnect:true,
});


function Soread(conn:TCPConn):Promise<Buffer> {
  console.assert(!conn.reader);
  return new Promise((resolve,reject) => {
    conn.reader = (resolve: resolve, reject: reject);
    conn.socket.resume();
  })
}

const server = net.createServer({
  pauseOnConnect:true
})
