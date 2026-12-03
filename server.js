const http = require("http");
const { WebSocketServer } = require("ws");

const PORTA = process.env.PORT || 8080;
const MAX_JOGADORES = 4;
const TEMPO_VOLTAR_MS = 20000;

const VERSAO_MINIMA = "1.0.0";
const LINK_DOWNLOAD = "https://exemplo.com/jogo.apk";

const salas = {}; // codigo -> { jogadores: Map, proximoId, anfitriao, emPartida }

const servidor = http.createServer((req, res) => {
  if (req.url === "/versao") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(JSON.stringify({ minima: VERSAO_MINIMA, link: LINK_DOWNLOAD }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Servidor Fuga das Galinhas no ar");
});
const wss = new WebSocketServer({ server: servidor });

function enviar(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function gerarCodigo() {
  let codigo;
  do {
    codigo = String(Math.floor(Math.random() * 1000000)).padStart(6, "0");
  } while (salas[codigo]);
  return codigo;
}

function gerarToken() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function remover(codigo, id) {
  const sala = salas[codigo];
  if (!sala) return;
  const j = sala.jogadores.get(id);
  if (j && j.timer) clearTimeout(j.timer);
  sala.jogadores.delete(id);

  // Ninguém sobrou: fecha a sala.
  if (sala.jogadores.size === 0) {
    delete salas[codigo];
    return;
  }

  for (const outro of sala.jogadores.values()) {
    enviar(outro.ws, { t: "saiu", id });
  }

  // Anfitrião saiu: o jogador de menor id assume.
  if (id === sala.anfitriao) {
    const novo = Math.min(...sala.jogadores.keys());
    sala.anfitriao = novo;
    for (const outro of sala.jogadores.values()) {
      enviar(outro.ws, { t: "anfitriao", id: novo });
    }
  }
}

function aoDesconectar(ws) {
  const sala = salas[ws.codigo];
  if (!sala) return;
  const j = sala.jogadores.get(ws.id);
  if (!j || j.ws !== ws) return;
  j.ws = null;
  const codigo = ws.codigo;
  const id = ws.id;
  j.timer = setTimeout(() => remover(codigo, id), TEMPO_VOLTAR_MS);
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
      salas[codigo].jogadores.set(1, { ws, nome, token, timer: null });
      ws.codigo = codigo;
      ws.id = 1;
      enviar(ws, { t: "sala", codigo, id: 1, token });
      return;
    }

    if (m.t === "entrar") {
      const codigo = String(m.codigo || "").trim().toUpperCase();
      const sala = salas[codigo];
      if (!sala) {
        enviar(ws, { t: "erro", msg: "Sala não encontrada." });
        return;
      }
      if (sala.emPartida) {
        enviar(ws, { t: "erro", msg: "Partida em andamento." });
        return;
      }
      if (sala.jogadores.size >= MAX_JOGADORES) {
        enviar(ws, { t: "erro", msg: "Sala cheia." });
        return;
      }
      const id = sala.proximoId++;
      const token = gerarToken();
      const nome = String(m.nome || "Jogador").slice(0, 20);
      sala.jogadores.set(id, { ws, nome, token, timer: null });
      ws.codigo = codigo;
      ws.id = id;
      enviar(ws, { t: "sala", codigo, id, token });
      for (const [outroId, outro] of sala.jogadores) {
        if (outroId !== id) enviar(outro.ws, { t: "entrou", id, nome });
      }
      return;
    }

    if (m.t === "voltar") {
      const codigo = String(m.codigo || "");
      const sala = salas[codigo];
      const j = sala ? sala.jogadores.get(m.id) : null;
      if (!j || j.token !== m.token) {
        enviar(ws, { t: "fechada" });
        return;
      }
      if (j.timer) clearTimeout(j.timer);
      j.timer = null;
      j.ws = ws;
      ws.codigo = codigo;
      ws.id = m.id;
      enviar(ws, { t: "voltou", anfitriao: sala.anfitriao });
      return;
    }

    if (m.t === "sair") {
      if (ws.codigo) remover(ws.codigo, ws.id);
      ws.codigo = null;
      return;
    }

    if (m.t === "msg") {
      const sala = salas[ws.codigo];
      if (!sala) return;
      // Anfitrião iniciou a partida: bloqueia novas entradas.
      if (m.d && m.d.k === "comecar" && ws.id === sala.anfitriao) {
        sala.emPartida = true;
      }
      const saida = { t: "msg", de: ws.id, d: m.d };
      if (!m.para) {
        for (const [outroId, outro] of sala.jogadores) {
          if (outroId !== ws.id) enviar(outro.ws, saida);
        }
      } else {
        const alvo = sala.jogadores.get(m.para);
        if (alvo) enviar(alvo.ws, saida);
      }
    }
  });

  ws.on("close", () => aoDesconectar(ws));
  ws.on("error", () => {});
});

servidor.listen(PORTA, () => {
  console.log("Servidor na porta " + PORTA);
});
