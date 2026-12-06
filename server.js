
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const { WebSocketServer } = require("ws");
const admin = require("firebase-admin");

// ==========================================
// CONFIGURAÇÕES
// ==========================================

const PORTA = process.env.PORT || 8080;
const MAX_JOGADORES = 4;
const TEMPO_VOLTAR_MS = 20000;

const VERSAO_MINIMA = "1.0.0";
const LINK_DOWNLOAD = "https://exemplo.com/jogo.apk";

const CAMINHO_FIREBASE =
  process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  "/etc/secrets/firebase-service-account.json";

// ==========================================
// FIREBASE ADMIN
// ==========================================

if (!fs.existsSync(CAMINHO_FIREBASE)) {
  throw new Error(
    "Arquivo de credenciais do Firebase não encontrado."
  );
}

const serviceAccount = JSON.parse(
  fs.readFileSync(CAMINHO_FIREBASE, "utf8")
);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();
const salas = {};

// ==========================================
// RESPOSTAS HTTP
// ==========================================

function responder(res, status, dados) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(dados));
}

async function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    let corpo = "";
    let tamanho = 0;

    req.on("data", parte => {
      tamanho += parte.length;

      if (tamanho > 16384) {
        reject(new Error("Corpo da requisição muito grande."));
        req.destroy();
        return;
      }

      corpo += parte.toString("utf8");
    });

    req.on("end", () => {
      try {
        resolve(corpo ? JSON.parse(corpo) : {});
      } catch {
        reject(new Error("JSON inválido."));
      }
    });

    req.on("error", reject);
  });
}

// ==========================================
// AUTENTICAÇÃO FIREBASE
// ==========================================

async function verificarToken(req) {
  const authorization = req.headers.authorization || "";

  const correspondencia = authorization.match(
    /^Bearer\s+(.+)$/i
  );

  if (!correspondencia) {
    throw new Error("TOKEN_AUSENTE");
  }

  return await admin.auth().verifyIdToken(
    correspondencia[1]
  );
}

// ==========================================
// SISTEMA DE ID
// ==========================================

async function obterOuCriarId(uid) {
  const contaRef = db.collection("contas").doc(uid);

  for (let tentativa = 0; tentativa < 30; tentativa++) {
    const id = String(
      crypto.randomInt(100000000000, 1000000000000)
    );

    const idRef = db.collection("ids_wx").doc(id);

    const resultado = await db.runTransaction(async tx => {
      const contaSnap = await tx.get(contaRef);

      if (contaSnap.exists) {
        const existente = contaSnap.get("id_wx");

        if (
          typeof existente === "string" &&
          /^\d{12}$/.test(existente)
        ) {
          return existente;
        }
      }

      const idSnap = await tx.get(idRef);

      if (idSnap.exists) {
        return null;
      }

      tx.set(contaRef, {
        id_wx: id,
        created_at:
          admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.create(idRef, {
        uid,
        created_at:
          admin.firestore.FieldValue.serverTimestamp()
      });

      return id;
    });

    if (resultado) {
      return resultado;
    }
  }

  throw new Error("Não foi possível gerar um ID.");
}

// ==========================================
// CONSULTA DA CONTA
// ==========================================

async function consultarConta(uid) {
  const id = await obterOuCriarId(uid);

  const contaRef = db.collection("contas").doc(uid);
  const contaSnap = await contaRef.get();

  if (!contaSnap.exists) {
    throw new Error("Conta não encontrada.");
  }

  const dados = contaSnap.data();
  const apelido =
    typeof dados.apelido === "string"
      ? dados.apelido
      : "";

  return {
    id,
    apelido,
    cadastro_completo: apelido.length > 0
  };
}

// ==========================================
// CADASTRO DE APELIDO
// ==========================================

function validarApelido(valor) {
  if (typeof valor !== "string") {
    return null;
  }

  const apelido = valor.trim();
  const tamanho = Array.from(apelido).length;

  if (tamanho < 3 || tamanho > 16) {
    return null;
  }

  if (!/^[\p{L}\p{N}_]+$/u.test(apelido)) {
    return null;
  }

  return apelido;
}

async function registrarApelido(uid, valor) {
  const apelido = validarApelido(valor);

  if (!apelido) {
    throw new Error("APELIDO_INVALIDO");
  }

  const id = await obterOuCriarId(uid);
  const contaRef = db.collection("contas").doc(uid);

  await contaRef.set({
    id_wx: id,
    apelido,
    updated_at:
      admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });

  return {
    id,
    apelido,
    cadastro_completo: true
  };
}

// ==========================================
// SERVIDOR HTTP
// ==========================================

const servidor = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, "http://localhost");
  const caminho = url.pathname;

  // ----------------------------------------
  // STATUS DO SERVIDOR
  // ----------------------------------------

  if (caminho === "/" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8"
    });

    res.end("Servidor Acme Studios no ar");
    return;
  }

  // ----------------------------------------
  // VERSÃO DO JOGO
  // ----------------------------------------

  if (caminho === "/versao" && req.method === "GET") {
    responder(res, 200, {
      minima: VERSAO_MINIMA,
      link: LINK_DOWNLOAD
    });

    return;
  }

  // ----------------------------------------
  // CRIAR OU RECUPERAR ID
  // ----------------------------------------

  if (caminho === "/auth/id-wx") {
    if (req.method !== "POST") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const id = await obterOuCriarId(token.uid);

      const contaRef = db.collection("contas").doc(token.uid);
      const contaSnap = await contaRef.get();

      const apelido = contaSnap.get("apelido") || "";

      responder(res, 200, {
        id,
        id_wx: id,
        apelido,
        cadastro_completo: apelido.length > 0
      });

    } catch (erro) {
      console.error("Erro na autenticação:", erro.message);

      const status =
        erro.message === "TOKEN_AUSENTE" ? 401 :
        erro.code === "auth/id-token-expired" ? 401 :
        erro.code === "auth/argument-error" ? 401 :
        500;

      responder(res, status, {
        erro: status === 401
          ? "Token ausente, inválido ou expirado."
          : "Não foi possível obter o ID."
      });
    }

    return;
  }

  // ----------------------------------------
  // CONSULTAR CONTA
  // ----------------------------------------

  if (caminho === "/conta/me") {
    if (req.method !== "GET") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const conta = await consultarConta(token.uid);

      responder(res, 200, conta);

    } catch (erro) {
      console.error("Erro ao consultar conta:", erro.message);

      const status =
        erro.message === "TOKEN_AUSENTE" ? 401 :
        erro.code === "auth/id-token-expired" ? 401 :
        500;

      responder(res, status, {
        erro: status === 401
          ? "Autenticação necessária."
          : "Não foi possível consultar a conta."
      });
    }

    return;
  }

  // ----------------------------------------
  // REGISTRAR APELIDO
  // ----------------------------------------

  if (caminho === "/conta/apelido") {
    if (req.method !== "POST") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const corpo = await lerCorpo(req);

      const conta = await registrarApelido(
        token.uid,
        corpo.apelido
      );

      responder(res, 200, conta);

    } catch (erro) {
      console.error("Erro no cadastro:", erro.message);

      if (erro.message === "TOKEN_AUSENTE") {
        responder(res, 401, {
          erro: "Autenticação necessária."
        });
      } else if (erro.message === "APELIDO_INVALIDO") {
        responder(res, 400, {
          erro: "Apelido inválido. Use de 3 a 16 letras, números ou _."
        });
      } else if (erro.message === "JSON inválido.") {
        responder(res, 400, {
          erro: "Dados inválidos."
        });
      } else {
        responder(res, 500, {
          erro: "Não foi possível registrar o apelido."
        });
      }
    }

    return;
  }

  // ----------------------------------------
  // ROTA NÃO ENCONTRADA
  // ----------------------------------------

  responder(res, 404, {
    erro: "Rota não encontrada."
  });
});

// ==========================================
// WEBSOCKET MULTIPLAYER
// ==========================================

const wss = new WebSocketServer({
  server: servidor
});

function enviar(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function gerarCodigo() {
  let codigo;

  do {
    codigo = String(
      crypto.randomInt(0, 1000000)
    ).padStart(6, "0");
  } while (salas[codigo]);

  return codigo;
}

function gerarToken() {
  return crypto.randomBytes(24).toString("hex");
}

function remover(codigo, id) {
  const sala = salas[codigo];
  if (!sala) return;

  const jogador = sala.jogadores.get(id);

  if (jogador && jogador.timer) {
    clearTimeout(jogador.timer);
  }

  sala.jogadores.delete(id);

  if (sala.jogadores.size === 0) {
    delete salas[codigo];
    return;
  }

  for (const outro of sala.jogadores.values()) {
    enviar(outro.ws, {
      t: "saiu",
      id
    });
  }

  if (id === sala.anfitriao) {
    const novo = Math.min(...sala.jogadores.keys());
    sala.anfitriao = novo;

    for (const outro of sala.jogadores.values()) {
      enviar(outro.ws, {
        t: "anfitriao",
        id: novo
      });
    }
  }
}

function aoDesconectar(ws) {
  const sala = salas[ws.codigo];
  if (!sala) return;

  const jogador = sala.jogadores.get(ws.id);

  if (!jogador || jogador.ws !== ws) return;

  jogador.ws = null;

  const codigo = ws.codigo;
  const id = ws.id;

  jogador.timer = setTimeout(() => {
    remover(codigo, id);
  }, TEMPO_VOLTAR_MS);
}

// ==========================================
// CONEXÕES MULTIPLAYER
// ==========================================

wss.on("connection", ws => {
  ws.codigo = null;
  ws.id = 0;

  ws.on("message", dados => {
    let m;

    try {
      m = JSON.parse(dados.toString());
    } catch {
      return;
    }

    if (!m || typeof m !== "object") return;

    // PING

    if (m.t === "ping") {
      enviar(ws, {
        t: "pong"
      });
      return;
    }

    // CRIAR SALA

    if (m.t === "criar") {
      if (ws.codigo) return;

      const codigo = gerarCodigo();
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);

      salas[codigo] = {
        jogadores: new Map(),
        proximoId: 2,
        anfitriao: 1,
        emPartida: false
      };

      salas[codigo].jogadores.set(1, {
        ws,
        nome,
        token,
        timer: null
      });

      ws.codigo = codigo;
      ws.id = 1;

      enviar(ws, {
        t: "sala",
        codigo,
        id: 1,
        token
      });

      return;
    }

    // ENTRAR EM SALA

    if (m.t === "entrar") {
      if (ws.codigo) return;

      const codigo = String(m.codigo || "")
        .trim()
        .toUpperCase();

      const sala = salas[codigo];

      if (!sala) {
        enviar(ws, {
          t: "erro",
          msg: "Sala não encontrada."
        });
        return;
      }

      if (sala.emPartida) {
        enviar(ws, {
          t: "erro",
          msg: "Partida em andamento."
        });
        return;
      }

      if (sala.jogadores.size >= MAX_JOGADORES) {
        enviar(ws, {
          t: "erro",
          msg: "Sala cheia."
        });
        return;
      }

      const id = sala.proximoId++;
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);

      sala.jogadores.set(id, {
        ws,
        nome,
        token,
        timer: null
      });

      ws.codigo = codigo;
      ws.id = id;

      enviar(ws, {
        t: "sala",
        codigo,
        id,
        token
      });

      for (const [outroId, outro] of sala.jogadores) {
        if (outroId !== id) {
          enviar(outro.ws, {
            t: "entrou",
            id,
            nome
          });
        }
      }

      return;
    }

    // RECONEXÃO

    if (m.t === "voltar") {
      const codigo = String(m.codigo || "");
      const sala = salas[codigo];

      const jogador = sala
        ? sala.jogadores.get(Number(m.id))
        : null;

      if (!jogador || jogador.token !== m.token) {
        enviar(ws, {
          t: "fechada"
        });
        return;
      }

      if (jogador.timer) {
        clearTimeout(jogador.timer);
      }

      jogador.timer = null;

      const conexaoAntiga = jogador.ws;
      jogador.ws = ws;

      if (conexaoAntiga && conexaoAntiga !== ws) {
        conexaoAntiga.close();
      }

      ws.codigo = codigo;
      ws.id = Number(m.id);

      enviar(ws, {
        t: "voltou",
        anfitriao: sala.anfitriao
      });

      const lista = {};

      for (const [id, outro] of sala.jogadores) {
        lista[String(id)] = outro.nome;
      }

      enviar(ws, {
        t: "msg",
        de: 0,
        d: {
          k: "lista",
          j: lista
        }
      });

      return;
    }

    // SAIR DA SALA

    if (m.t === "sair") {
      const sala = salas[ws.codigo];
      if (!sala) return;

      const jogador = sala.jogadores.get(ws.id);

      if (!jogador || jogador.ws !== ws) return;

      const codigo = ws.codigo;
      const id = ws.id;

      ws.codigo = null;
      ws.id = 0;

      remover(codigo, id);
      return;
    }

    // MENSAGENS DA PARTIDA

    if (m.t === "msg") {
      const sala = salas[ws.codigo];
      if (!sala) return;

      const jogador = sala.jogadores.get(ws.id);

      if (!jogador || jogador.ws !== ws) return;

      if (
        m.d &&
        m.d.k === "comecar" &&
        ws.id === sala.anfitriao
      ) {
        sala.emPartida = true;
      }

      const saida = {
        t: "msg",
        de: ws.id,
        d: m.d
      };

      if (!m.para) {
        for (const [outroId, outro] of sala.jogadores) {
          if (outroId !== ws.id) {
            enviar(outro.ws, saida);
          }
        }
      } else {
        const alvo = sala.jogadores.get(Number(m.para));

        if (alvo) {
          enviar(alvo.ws, saida);
        }
      }
    }
  });

  ws.on("close", () => {
    aoDesconectar(ws);
  });

  ws.on("error", () => {});
});

// ==========================================
// INICIALIZAÇÃO
// ==========================================

servidor.listen(PORTA, () => {
  console.log("================================");
  console.log("ACME STUDIOS - SERVIDOR ONLINE");
  console.log("Porta:", PORTA);
  console.log("Máximo de jogadores:", MAX_JOGADORES);
  console.log("Sistema de contas: ativado");
  console.log("WebSocket: ativado");
  console.log("================================");
});
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const { WebSocketServer } = require("ws");
const admin = require("firebase-admin");

// ==========================================
// CONFIGURAÇÕES
// ==========================================

const PORTA = process.env.PORT || 8080;
const MAX_JOGADORES = 4;
const TEMPO_VOLTAR_MS = 20000;

const VERSAO_MINIMA = "1.0.0";
const LINK_DOWNLOAD = "https://exemplo.com/jogo.apk";

const CAMINHO_FIREBASE =
  process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  "/etc/secrets/firebase-service-account.json";

// ==========================================
// FIREBASE ADMIN
// ==========================================

if (!fs.existsSync(CAMINHO_FIREBASE)) {
  throw new Error(
    "Arquivo de credenciais do Firebase não encontrado."
  );
}

const serviceAccount = JSON.parse(
  fs.readFileSync(CAMINHO_FIREBASE, "utf8")
);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();
const salas = {};

// ==========================================
// RESPOSTAS HTTP
// ==========================================

function responder(res, status, dados) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(dados));
}

async function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    let corpo = "";
    let tamanho = 0;

    req.on("data", parte => {
      tamanho += parte.length;

      if (tamanho > 16384) {
        reject(new Error("Corpo da requisição muito grande."));
        req.destroy();
        return;
      }

      corpo += parte.toString("utf8");
    });

    req.on("end", () => {
      try {
        resolve(corpo ? JSON.parse(corpo) : {});
      } catch {
        reject(new Error("JSON inválido."));
      }
    });

    req.on("error", reject);
  });
}

// ==========================================
// AUTENTICAÇÃO FIREBASE
// ==========================================

async function verificarToken(req) {
  const authorization = req.headers.authorization || "";

  const correspondencia = authorization.match(
    /^Bearer\s+(.+)$/i
  );

  if (!correspondencia) {
    throw new Error("TOKEN_AUSENTE");
  }

  return await admin.auth().verifyIdToken(
    correspondencia[1]
  );
}

// ==========================================
// SISTEMA DE ID
// ==========================================

async function obterOuCriarId(uid) {
  const contaRef = db.collection("contas").doc(uid);

  for (let tentativa = 0; tentativa < 30; tentativa++) {
    const id = String(
      crypto.randomInt(100000000000, 1000000000000)
    );

    const idRef = db.collection("ids_wx").doc(id);

    const resultado = await db.runTransaction(async tx => {
      const contaSnap = await tx.get(contaRef);

      if (contaSnap.exists) {
        const existente = contaSnap.get("id_wx");

        if (
          typeof existente === "string" &&
          /^\d{12}$/.test(existente)
        ) {
          return existente;
        }
      }

      const idSnap = await tx.get(idRef);

      if (idSnap.exists) {
        return null;
      }

      tx.set(contaRef, {
        id_wx: id,
        created_at:
          admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.create(idRef, {
        uid,
        created_at:
          admin.firestore.FieldValue.serverTimestamp()
      });

      return id;
    });

    if (resultado) {
      return resultado;
    }
  }

  throw new Error("Não foi possível gerar um ID.");
}

// ==========================================
// CONSULTA DA CONTA
// ==========================================

async function consultarConta(uid) {
  const id = await obterOuCriarId(uid);

  const contaRef = db.collection("contas").doc(uid);
  const contaSnap = await contaRef.get();

  if (!contaSnap.exists) {
    throw new Error("Conta não encontrada.");
  }

  const dados = contaSnap.data();
  const apelido =
    typeof dados.apelido === "string"
      ? dados.apelido
      : "";

  return {
    id,
    apelido,
    cadastro_completo: apelido.length > 0
  };
}

// ==========================================
// CADASTRO DE APELIDO
// ==========================================

function validarApelido(valor) {
  if (typeof valor !== "string") {
    return null;
  }

  const apelido = valor.trim();
  const tamanho = Array.from(apelido).length;

  if (tamanho < 3 || tamanho > 16) {
    return null;
  }

  if (!/^[\p{L}\p{N}_]+$/u.test(apelido)) {
    return null;
  }

  return apelido;
}

async function registrarApelido(uid, valor) {
  const apelido = validarApelido(valor);

  if (!apelido) {
    throw new Error("APELIDO_INVALIDO");
  }

  const id = await obterOuCriarId(uid);
  const contaRef = db.collection("contas").doc(uid);

  await contaRef.set({
    id_wx: id,
    apelido,
    updated_at:
      admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });

  return {
    id,
    apelido,
    cadastro_completo: true
  };
}

// ==========================================
// SERVIDOR HTTP
// ==========================================

const servidor = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, "http://localhost");
  const caminho = url.pathname;

  // ----------------------------------------
  // STATUS DO SERVIDOR
  // ----------------------------------------

  if (caminho === "/" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8"
    });

    res.end("Servidor Acme Studios no ar");
    return;
  }

  // ----------------------------------------
  // VERSÃO DO JOGO
  // ----------------------------------------

  if (caminho === "/versao" && req.method === "GET") {
    responder(res, 200, {
      minima: VERSAO_MINIMA,
      link: LINK_DOWNLOAD
    });

    return;
  }

  // ----------------------------------------
  // CRIAR OU RECUPERAR ID
  // ----------------------------------------

  if (caminho === "/auth/id-wx") {
    if (req.method !== "POST") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const id = await obterOuCriarId(token.uid);

      const contaRef = db.collection("contas").doc(token.uid);
      const contaSnap = await contaRef.get();

      const apelido = contaSnap.get("apelido") || "";

      responder(res, 200, {
        id,
        id_wx: id,
        apelido,
        cadastro_completo: apelido.length > 0
      });

    } catch (erro) {
      console.error("Erro na autenticação:", erro.message);

      const status =
        erro.message === "TOKEN_AUSENTE" ? 401 :
        erro.code === "auth/id-token-expired" ? 401 :
        erro.code === "auth/argument-error" ? 401 :
        500;

      responder(res, status, {
        erro: status === 401
          ? "Token ausente, inválido ou expirado."
          : "Não foi possível obter o ID."
      });
    }

    return;
  }

  // ----------------------------------------
  // CONSULTAR CONTA
  // ----------------------------------------

  if (caminho === "/conta/me") {
    if (req.method !== "GET") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const conta = await consultarConta(token.uid);

      responder(res, 200, conta);

    } catch (erro) {
      console.error("Erro ao consultar conta:", erro.message);

      const status =
        erro.message === "TOKEN_AUSENTE" ? 401 :
        erro.code === "auth/id-token-expired" ? 401 :
        500;

      responder(res, status, {
        erro: status === 401
          ? "Autenticação necessária."
          : "Não foi possível consultar a conta."
      });
    }

    return;
  }

  // ----------------------------------------
  // REGISTRAR APELIDO
  // ----------------------------------------

  if (caminho === "/conta/apelido") {
    if (req.method !== "POST") {
      responder(res, 405, {
        erro: "Método não permitido."
      });
      return;
    }

    try {
      const token = await verificarToken(req);
      const corpo = await lerCorpo(req);

      const conta = await registrarApelido(
        token.uid,
        corpo.apelido
      );

      responder(res, 200, conta);

    } catch (erro) {
      console.error("Erro no cadastro:", erro.message);

      if (erro.message === "TOKEN_AUSENTE") {
        responder(res, 401, {
          erro: "Autenticação necessária."
        });
      } else if (erro.message === "APELIDO_INVALIDO") {
        responder(res, 400, {
          erro: "Apelido inválido. Use de 3 a 16 letras, números ou _."
        });
      } else if (erro.message === "JSON inválido.") {
        responder(res, 400, {
          erro: "Dados inválidos."
        });
      } else {
        responder(res, 500, {
          erro: "Não foi possível registrar o apelido."
        });
      }
    }

    return;
  }

  // ----------------------------------------
  // ROTA NÃO ENCONTRADA
  // ----------------------------------------

  responder(res, 404, {
    erro: "Rota não encontrada."
  });
});

// ==========================================
// WEBSOCKET MULTIPLAYER
// ==========================================

const wss = new WebSocketServer({
  server: servidor
});

function enviar(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function gerarCodigo() {
  let codigo;

  do {
    codigo = String(
      crypto.randomInt(0, 1000000)
    ).padStart(6, "0");
  } while (salas[codigo]);

  return codigo;
}

function gerarToken() {
  return crypto.randomBytes(24).toString("hex");
}

function remover(codigo, id) {
  const sala = salas[codigo];
  if (!sala) return;

  const jogador = sala.jogadores.get(id);

  if (jogador && jogador.timer) {
    clearTimeout(jogador.timer);
  }

  sala.jogadores.delete(id);

  if (sala.jogadores.size === 0) {
    delete salas[codigo];
    return;
  }

  for (const outro of sala.jogadores.values()) {
    enviar(outro.ws, {
      t: "saiu",
      id
    });
  }

  if (id === sala.anfitriao) {
    const novo = Math.min(...sala.jogadores.keys());
    sala.anfitriao = novo;

    for (const outro of sala.jogadores.values()) {
      enviar(outro.ws, {
        t: "anfitriao",
        id: novo
      });
    }
  }
}

function aoDesconectar(ws) {
  const sala = salas[ws.codigo];
  if (!sala) return;

  const jogador = sala.jogadores.get(ws.id);

  if (!jogador || jogador.ws !== ws) return;

  jogador.ws = null;

  const codigo = ws.codigo;
  const id = ws.id;

  jogador.timer = setTimeout(() => {
    remover(codigo, id);
  }, TEMPO_VOLTAR_MS);
}

// ==========================================
// CONEXÕES MULTIPLAYER
// ==========================================

wss.on("connection", ws => {
  ws.codigo = null;
  ws.id = 0;

  ws.on("message", dados => {
    let m;

    try {
      m = JSON.parse(dados.toString());
    } catch {
      return;
    }

    if (!m || typeof m !== "object") return;

    // PING

    if (m.t === "ping") {
      enviar(ws, {
        t: "pong"
      });
      return;
    }

    // CRIAR SALA

    if (m.t === "criar") {
      if (ws.codigo) return;

      const codigo = gerarCodigo();
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);

      salas[codigo] = {
        jogadores: new Map(),
        proximoId: 2,
        anfitriao: 1,
        emPartida: false
      };

      salas[codigo].jogadores.set(1, {
        ws,
        nome,
        token,
        timer: null
      });

      ws.codigo = codigo;
      ws.id = 1;

      enviar(ws, {
        t: "sala",
        codigo,
        id: 1,
        token
      });

      return;
    }

    // ENTRAR EM SALA

    if (m.t === "entrar") {
      if (ws.codigo) return;

      const codigo = String(m.codigo || "")
        .trim()
        .toUpperCase();

      const sala = salas[codigo];

      if (!sala) {
        enviar(ws, {
          t: "erro",
          msg: "Sala não encontrada."
        });
        return;
      }

      if (sala.emPartida) {
        enviar(ws, {
          t: "erro",
          msg: "Partida em andamento."
        });
        return;
      }

      if (sala.jogadores.size >= MAX_JOGADORES) {
        enviar(ws, {
          t: "erro",
          msg: "Sala cheia."
        });
        return;
      }

      const id = sala.proximoId++;
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);

      sala.jogadores.set(id, {
        ws,
        nome,
        token,
        timer: null
      });

      ws.codigo = codigo;
      ws.id = id;

      enviar(ws, {
        t: "sala",
        codigo,
        id,
        token
      });

      for (const [outroId, outro] of sala.jogadores) {
        if (outroId !== id) {
          enviar(outro.ws, {
            t: "entrou",
            id,
            nome
          });
        }
      }

      return;
    }

    // RECONEXÃO

    if (m.t === "voltar") {
      const codigo = String(m.codigo || "");
      const sala = salas[codigo];

      const jogador = sala
        ? sala.jogadores.get(Number(m.id))
        : null;

      if (!jogador || jogador.token !== m.token) {
        enviar(ws, {
          t: "fechada"
        });
        return;
      }

      if (jogador.timer) {
        clearTimeout(jogador.timer);
      }

      jogador.timer = null;

      const conexaoAntiga = jogador.ws;
      jogador.ws = ws;

      if (conexaoAntiga && conexaoAntiga !== ws) {
        conexaoAntiga.close();
      }

      ws.codigo = codigo;
      ws.id = Number(m.id);

      enviar(ws, {
        t: "voltou",
        anfitriao: sala.anfitriao
      });

      const lista = {};

      for (const [id, outro] of sala.jogadores) {
        lista[String(id)] = outro.nome;
      }

      enviar(ws, {
        t: "msg",
        de: 0,
        d: {
          k: "lista",
          j: lista
        }
      });

      return;
    }

    // SAIR DA SALA

    if (m.t === "sair") {
      const sala = salas[ws.codigo];
      if (!sala) return;

      const jogador = sala.jogadores.get(ws.id);

      if (!jogador || jogador.ws !== ws) return;

      const codigo = ws.codigo;
      const id = ws.id;

      ws.codigo = null;
      ws.id = 0;

      remover(codigo, id);
      return;
    }

    // MENSAGENS DA PARTIDA

    if (m.t === "msg") {
      const sala = salas[ws.codigo];
      if (!sala) return;

      const jogador = sala.jogadores.get(ws.id);

      if (!jogador || jogador.ws !== ws) return;

      if (
        m.d &&
        m.d.k === "comecar" &&
        ws.id === sala.anfitriao
      ) {
        sala.emPartida = true;
      }

      const saida = {
        t: "msg",
        de: ws.id,
        d: m.d
      };

      if (!m.para) {
        for (const [outroId, outro] of sala.jogadores) {
          if (outroId !== ws.id) {
            enviar(outro.ws, saida);
          }
        }
      } else {
        const alvo = sala.jogadores.get(Number(m.para));

        if (alvo) {
          enviar(alvo.ws, saida);
        }
      }
    }
  });

  ws.on("close", () => {
    aoDesconectar(ws);
  });

  ws.on("error", () => {});
});

// ==========================================
// INICIALIZAÇÃO
// ==========================================

servidor.listen(PORTA, () => {
  console.log("================================");
  console.log("ACME STUDIOS - SERVIDOR ONLINE");
  console.log("Porta:", PORTA);
  console.log("Máximo de jogadores:", MAX_JOGADORES);
  console.log("Sistema de contas: ativado");
  console.log("WebSocket: ativado");
  console.log("================================");
});
