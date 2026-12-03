import * as net from "net";

// Обёртка над сокетом, чтобы работать с ним через async/await вместо колбэков.
// В reader храним resolve/reject промиса, который сейчас ждёт новые данные.
type TCPConn = {
  socket: net.Socket;
  err: null | Error;
  ended: boolean;
  reader: null | {
    resolve: (value: Buffer) => void;
    reject: (reason: Error) => void;
  };
};

// Создаём обёртку и один раз вешаем обработчики событий на сокет
function soInit(socket: net.Socket): TCPConn {
  const conn: TCPConn = {
    socket: socket,
    err: null,
    ended: false,
    reader: null,
  };

  socket.on("data", (data: Buffer) => {
    console.assert(conn.reader);
    // Сразу ставим сокет на паузу, чтобы следующие куски данных не сыпались,
    // пока мы сами не вызовем soRead ещё раз
    conn.socket.pause();
    // Передаём пришедшие байты в ожидающий soRead и очищаем reader
    conn.reader!.resolve(data);
    conn.reader = null;
  });

  socket.on("end", () => {
    // Клиент закрыл отправку данных со своей стороны (конец потока)
    conn.ended = true;
    // Если в этот момент soRead ждал данные — отдаём пустой Buffer как сигнал конца
    if (conn.reader) {
      conn.reader.resolve(Buffer.alloc(0));
      conn.reader = null;
    }
  });

  socket.on("error", (err: Error) => {
    // Сохраняем ошибку, чтобы будущие вызовы soRead/soWrite сразу её видели
    conn.err = err;
    // Если soRead сейчас ждёт данные — завершаем его с ошибкой, чтобы не завис
    if (conn.reader) {
      conn.reader.reject(err);
      conn.reader = null;
    }
  });

  return conn;
}

// Ждём следующую порцию данных от клиента (пустой Buffer означает, что клиент отключился)
function soRead(conn: TCPConn): Promise<Buffer> {
  // Одновременно может ждать только один soRead, иначе два вызова перезатрут reader друг друга
  console.assert(!conn.reader);

  return new Promise((resolve, reject) => {
    // Если ошибка или отключение уже случились раньше — отвечаем сразу, не ждём событий
    if (conn.err) {
      reject(conn.err);
      return;
    }
    if (conn.ended) {
      resolve(Buffer.alloc(0));
      return;
    }

    // Запоминаем, какой промис разбудить, когда придут данные, и снимаем сокет с паузы
    conn.reader = { resolve: resolve, reject: reject };
    conn.socket.resume();
  });
}

// Отправляем данные клиенту и ждём, пока сокет их примет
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

// Главный цикл для одного клиента: читаем сообщение и отправляем его обратно (эхо)
async function serveClient(socket: net.Socket): Promise<void> {
  const conn: TCPConn = soInit(socket);

  while (true) {
    const data = await soRead(conn);
    // Пустой Buffer значит, что клиент закрыл соединение — выходим из цикла
    if (data.length === 0) {
      console.log("Eof");
      break;
    }

    console.log("data:", data);
    await soWrite(conn, data);

    // Если клиент прислал букву "q", прощаемся и закрываем соединение
    if (data.includes("q")) {
      console.log("closing");
      socket.end();
      break;
    }
  }
}

// Запускаем обработку клиента с защитой от падений: любая ошибка поймается, а сокет точно закроется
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

// Создаём TCP-сервер:
// pauseOnConnect — ставит новый сокет на паузу сразу при подключении, чтобы данные не потерялись до soInit
// allowHalfOpen — не закрывает сокет автоматически, если клиент перестал отправлять (мы сами решаем, когда закрыть)
const server = net.createServer({
  allowHalfOpen: true,
  pauseOnConnect: true,
});

server.on("connection", (socket: net.Socket) => {
  // Не пишем await, чтобы сервер не ждал одного клиента и мог обслуживать всех параллельно
  void newConn(socket);
});

server.on("error", (err: Error) => {
  throw err;
});

// Запускаем сервер на локальном адресе 127.0.0.1 и порту 1234
server.listen({ host: "127.0.0.1", port: 1234 }, () => {
  console.log("listening on 127.0.0.1:1234");
});
