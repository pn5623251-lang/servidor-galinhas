
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORTA = process.env.PORT || 8080;
const MAX_JOGADORES = 4;
const TEMPO_VOLTAR_MS = 20000;

const VERSAO_MINIMA = "1.0.0";
const LINK_DOWNLOAD = "https://exemplo.com/jogo.apk";

const salas = {};

const servidor = http.createServer((req, res) => {
  if (req.url === "/versao") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify({
      minima: VERSAO_MINIMA,
      link: LINK_DOWNLOAD
    }));
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });
  res.end("Servidor Fuga das Galinhas no ar");
});

const wss = new WebSocketServer({ server: servidor });

function enviar(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function gerarCodigo() {
  let codigo;

  do {
    codigo = String(
      Math.floor(Math.random() * 1000000)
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
    enviar(outro.ws, { t: "saiu", id });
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

wss.on("connection", (ws) => {
  ws.codigo = null;
  ws.id = 0;

  ws.on("message", (dados) => {
    let m;

    try {
      m = JSON.parse(dados.toString());
    } catch (e) {
      return;
    }

    if (!m || typeof m !== "object") return;

    if (m.t === "ping") {
      enviar(ws, { t: "pong" });
      return;
    }

    if (m.t === "criar") {
      const codigo = gerarCodigo();
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);

      salas[codigo] = {
        jogadores: new Map(),
        proximoId: 2,
        anfitriao: 1,
        emPartida: false,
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

    if (m.t === "entrar") {
      const codigo = String(m.codigo || "").trim().toUpperCase();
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

    if (m.t === "voltar") {
      const codigo = String(m.codigo || "");
      const sala = salas[codigo];
      const jogador = sala
        ? sala.jogadores.get(Number(m.id))
        : null;

      if (!jogador || jogador.token !== m.token) {
        enviar(ws, { t: "fechada" });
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

      // Envia a lista atualizada para o jogador reconectado.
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

    if (m.t === "msg") {
      const sala = salas[ws.codigo];
      if (!sala) return;

      const jogador = sala.jogadores.get(ws.id);

      // Impede que uma conexão antiga continue enviando mensagens.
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

  ws.on("close", () => aoDesconectar(ws));
  ws.on("error", () => {});
});

servidor.listen(PORTA, () => {
  console.log("Servidor na porta " + PORTA);
});
