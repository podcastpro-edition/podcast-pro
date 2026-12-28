const SERVICO = "http://127.0.0.1:8765";

const $ = (id) => document.getElementById(id);
const status = $("status");
let ocupado = false; // uma ação em andamento
let PARADO = false; // true depois de clicar em "Parar esta ação"

const FORA_DO_AR = "O programa do PODCAST PRO parou de responder. Ele roda por trás do Premiere.\nSe não voltar, abra no Windows o atalho \"PODCAST PRO - Reiniciar servidor\".";
// toda conversa com o programa local passa por aqui: se ele cair, a pessoa lê o que houve em vez do erro cru do sistema
async function falar(endereco, pedido) {
  try { return await fetch(endereco, pedido); } catch (e) {
    if (PARADO || (e && e.name === "AbortError")) throw e;
    throw new Error(FORA_DO_AR);
  }
}

// recolhe a caixa de baixo para sobrar espaço; recolhida, a alça mostra a mensagem do momento
let RODAPE_FECHADO = false;
function recolherRodape(fechar) {
  RODAPE_FECHADO = fechar;
  $("rodape").className = fechar ? "fechado" : "";
  $("rodAlca").textContent = fechar ? "▸ " + status.textContent.split("\n")[0] : "▾ Recolher";
  if (fechar && !CARREGANDO.ativo) $("carregando").style.display = "none";
}
$("rodAlca").addEventListener("click", () => recolherRodape(!RODAPE_FECHADO));

function escreverStatus(texto, erro, detalhes) {
  status.textContent = texto;
  if (RODAPE_FECHADO) recolherRodape(!erro); // erro nunca fica escondido
  status.className = erro ? "erro" : "";
  $("statusDet").textContent = detalhes || "";
  $("statusDet").style.display = "none";
  $("btnDetalhes").textContent = "Ver detalhes";
  $("btnDetalhes").style.display = detalhes ? "block" : "none";
  const caiu = !!erro && String(texto).includes(FORA_DO_AR);
  REFAZER = caiu && ocupado ? semPressa.acao : null; // só repete o que falhou agora, nunca uma ação antiga
  $("btnTentar").style.display = caiu ? "block" : "none";
}
let REFAZER = null;
$("btnDetalhes").addEventListener("click", () => {
  const abrir = $("statusDet").style.display === "none";
  $("statusDet").style.display = abrir ? "block" : "none";
  $("btnDetalhes").textContent = abrir ? "Esconder detalhes" : "Ver detalhes";
});
$("btnTentar").addEventListener("click", async () => {
  if (ocupado) return;
  const acao = REFAZER;
  try { await falar(SERVICO + "/ping"); } catch (e) { mostrar("Ainda sem resposta. " + FORA_DO_AR, true); REFAZER = acao; return; }
  if (acao) semPressa(acao); else mostrar("O programa voltou. Pode repetir o que estava fazendo.");
});
// fim de uma montagem: uma frase simples; avisos e números ficam em "Ver detalhes"
function mostrarPronto(texto, avisos, detalhes) {
  const n = avisos.length;
  mostrar(texto + (n ? "\n" + (n === 1 ? "Há 1 aviso" : "Há " + n + " avisos") + " em Ver detalhes." : ""), false, (n ? "AVISOS:\n- " + avisos.join("\n- ") + "\n\n" : "") + detalhes);
}

function mostrar(texto, erro = false, detalhes = "") {
  if (typeof PARADO !== "undefined" && PARADO && !ocupado) return; // depois de "Parar", mensagens da ação antiga não aparecem
  escreverStatus(texto, erro, detalhes);
  if (CARREGANDO.ativo && $("carregandoTexto")) $("carregandoTexto").textContent = String(texto).split("\n")[0].slice(0, 90);
}

// Indicador "carregando" no rodapé, logo acima das mensagens.
const CARREGANDO = { ativo: false, timer: null, pos: 0 };
function carregando(ligar, erro) {
  const caixa = $("carregando"), barra = $("carregandoBarra"), txt = $("carregandoTexto");
  if (!caixa) return;
  if (ligar) {
    CARREGANDO.ativo = true;
    caixa.style.display = "block";
    if ($("btnParar")) $("btnParar").style.display = "block";
    barra.style.backgroundColor = "#ff6a2b";
    barra.style.width = "25%";
    txt.textContent = "Trabalhando... não mexa no Premiere.";
    if (CARREGANDO.timer) clearInterval(CARREGANDO.timer);
    CARREGANDO.pos = 0;
    CARREGANDO.timer = setInterval(() => {
      CARREGANDO.pos = (CARREGANDO.pos + 3) % 150;
      const p = CARREGANDO.pos <= 75 ? CARREGANDO.pos : 150 - CARREGANDO.pos; // vai e volta
      barra.style.marginLeft = p + "%";
    }, 70);
  } else {
    CARREGANDO.ativo = false;
    if ($("btnParar")) $("btnParar").style.display = "none";
    if (CARREGANDO.timer) { clearInterval(CARREGANDO.timer); CARREGANDO.timer = null; }
    barra.style.marginLeft = "0%";
    barra.style.width = "100%";
    const falhou = status.className === "erro";
    barra.style.backgroundColor = falhou ? "#c0392b" : "#2e7d4f";
    txt.textContent = falhou ? "✖ Deu erro:" : "✔ Terminou";
    if (RODAPE_FECHADO) caixa.style.display = "none";
  }
}

// mostra um relógio enquanto uma tarefa demorada roda, para dar para ver que não travou
async function comRelogio(texto, tarefa) {
  const t0 = Date.now();
  const pinta = () => { const s = Math.round((Date.now() - t0) / 1000); mostrar(texto + "\n(já faz " + s + " s" + (s > 150 ? " — está demorando mais que o normal" : "") + ")"); };
  pinta();
  const id = setInterval(pinta, 2000);
  try { return await tarefa(); } finally { clearInterval(id); }
}

const CONTROLES = new Set();
async function chamar(rota, corpo) {
  if (PARADO) throw new Error("Ação parada por você.");
  const ctl = (typeof AbortController !== "undefined") ? new AbortController() : null;
  if (ctl) CONTROLES.add(ctl);
  let resposta;
  try {
    resposta = await falar(SERVICO + rota, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
      signal: ctl ? ctl.signal : undefined,
    });
  } catch (e) {
    if (PARADO) throw new Error("Ação parada por você.");
    throw e;
  } finally { if (ctl) CONTROLES.delete(ctl); }
  const dados = await resposta.json();
  if (!resposta.ok || dados.erro) throw new Error(dados.erro || "Erro no serviço local");
  return dados;
}

// Cada ajuste é um número inteiro que sobe e desce com os botões − e +,
// e é convertido para o valor real usado no corte.
const arred = (x) => Math.round(x * 100) / 100;
const AJUSTES = {
  limite:  { converter: (v) => v - 60,                inicial: 29, min: 0, max: 45, sufixo: "dB", casas: 0, rotulo: "valLimite" },
  minimo:  { converter: (v) => arred(0.1 + v * 0.05), inicial: 8,  min: 0, max: 28, sufixo: "s",  casas: 2, rotulo: "valMinimo" },
  respiro: { converter: (v) => arred(v * 0.05),       inicial: 5,  min: 0, max: 12, sufixo: "s",  casas: 2, rotulo: "valRespiro" },
};
const estado = {};
Object.keys(AJUSTES).forEach((id) => { estado[id] = AJUSTES[id].inicial; });

function valorReal(id) {
  return AJUSTES[id].converter(estado[id]);
}

function mostrarAjuste(id) {
  const cfg = AJUSTES[id];
  const rotulo = $(cfg.rotulo);
  if (rotulo) rotulo.textContent = valorReal(id).toFixed(cfg.casas).replace(".", ",") + " " + cfg.sufixo;
}

function ligarAjuste(id) {
  const cfg = AJUSTES[id];
  const passo = (delta) => {
    estado[id] = Math.min(cfg.max, Math.max(cfg.min, estado[id] + delta));
    mostrarAjuste(id);
  };
  const menos = $(id + "Menos");
  const mais = $(id + "Mais");
  if (menos) menos.addEventListener("click", () => passo(-1));
  if (mais) mais.addEventListener("click", () => passo(1));
  mostrarAjuste(id);
}
Object.keys(AJUSTES).forEach(ligarAjuste);

// Lê o valor real de um ajuste (limite, minimo ou respiro).
function lerNumero(id) {
  return valorReal(id);
}

function segundos(n) {
  return n.toFixed(2) + "s";
}

// Devolve os arquivos de vídeo usados na sequência: Map(caminho -> nome do clipe).
async function videosDaSequencia(ppro, sequencia) {
  const achados = new Map();
  let ultimoErro = null;
  const nTrilhas = await sequencia.getVideoTrackCount();
  for (let i = 0; i < nTrilhas; i++) {
    const trilha = await sequencia.getVideoTrack(i);
    const itens = await trilha.getTrackItems(1, false); // 1 = clipes
    for (const item of itens) {
      try {
        const projectItem = await item.getProjectItem();
        const clip = await ppro.ClipProjectItem.cast(projectItem);
        const caminho = await clip.getMediaFilePath();
        if (caminho && !achados.has(caminho)) {
          achados.set(caminho, projectItem.name || caminho);
        }
      } catch (e) { ultimoErro = e; }
    }
  }
  if (achados.size === 0 && ultimoErro) throw ultimoErro;
  return achados;
}

// Devolve o caminho do vídeo a usar, ou null (e já mostra o motivo no painel).
async function obterCaminho() {
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const sequencia = await projeto.getActiveSequence();
    if (!sequencia) {
      mostrar("Nenhuma sequência ativa. Clique numa sequência na timeline.", true);
      return null;
    }
    const achados = await videosDaSequencia(ppro, sequencia);
    if (achados.size === 0) {
      mostrar("Não achei nenhum vídeo na sequência " + sequencia.name + ". Coloque o clipe na timeline.", true);
      return null;
    }
    if (achados.size > 1) {
      const nomes = Array.from(achados.values()).slice(0, 6).map((n) => "- " + n).join("\n");
      mostrar("A sequência " + sequencia.name + " tem " + achados.size + " vídeos diferentes:\n" + nomes +
        "\nAbra uma sequência que tenha só o vídeo que você quer cortar.", true);
      return null;
    }
    const caminho = achados.keys().next().value;
    return caminho;
  } catch (e) {
    mostrar("Não consegui ler o vídeo da sequência ativa:\n" + (e && e.message ? e.message : e), true);
    return null;
  }
}

// --- Teste de corte: coloca 3 trechos numa SEQUÊNCIA NOVA -------------------
// Não mexe na sua sequência original. Os nomes dos comandos vieram da
// sondagem; os parâmetros ainda não foram confirmados, então erros são esperados
// e servem para eu ajustar.
function dormir(ms) { return new Promise((r) => setTimeout(r, ms)); }
function normalizar(p) { return String(p || "").replace(/\//g, "\\").toLowerCase(); }

async function acharClipe(ppro, projeto, caminho) {
  const alvo = normalizar(caminho);
  async function varrer(pasta) {
    const itens = await pasta.getItems();
    for (const item of itens) {
      let caminhoItem = null;
      let clip = null;
      try {
        clip = ppro.ClipProjectItem.cast(item);
        caminhoItem = await clip.getMediaFilePath();
      } catch (e) { caminhoItem = null; }
      if (caminhoItem !== null && caminhoItem !== undefined) {
        if (normalizar(caminhoItem) === alvo) return { clip, item };
        continue;
      }
      try {
        const achado = await varrer(ppro.FolderItem.cast(item));
        if (achado) return achado;
      } catch (e) { /* não era pasta */ }
    }
    return null;
  }
  return varrer(await projeto.getRootItem());
}


// ---- Organização das legendas no projeto: tudo numa pasta só, sem acumular arquivos antigos ----
const NOME_BIN_LEG = "Legendas PODCAST PRO";
const ehArquivoLeg = (n) => /^leg\d+_.*\.mov$/i.test(String(n));

async function binLegendas(ppro, projeto, nomeBin) {
  const NOME = nomeBin || NOME_BIN_LEG;
  const raiz = await projeto.getRootItem();
  const achar = async () => {
    for (const it of await raiz.getItems()) {
      if (it.name !== NOME) continue;
      try { const f = ppro.FolderItem.cast(it); if (f) return f; } catch (e) { /* não é pasta */ }
    }
    return null;
  };
  let bin = await achar();
  if (bin) return bin;
  try { await executar(projeto, "Criar pasta de legendas", () => raiz.createBinAction(NOME, true)); } catch (e) { return null; }
  for (let w = 0; w < 10 && !bin; w++) { await dormir(300); bin = await achar(); }
  return bin; // null = não deu para criar: usa a raiz do projeto
}

// Importa os arquivos direto na pasta das legendas e devolve { pasta, porNome }.
async function importarLegendas(ppro, projeto, arquivos, nomeBin) {
  const nomeDe = (c) => String(c).split(/[\\/]/).pop();
  const pasta = (await binLegendas(ppro, projeto, nomeBin)) || (await projeto.getRootItem());
  await projeto.importFiles(arquivos, true, pasta, false);
  await dormir(1500);
  let itens = [];
  for (let w = 0; w < 30; w++) {
    itens = await pasta.getItems();
    const nomes = new Set(itens.map((x) => x.name));
    if (arquivos.every((a) => nomes.has(nomeDe(a)))) break;
    await dormir(1000);
  }
  return { pasta, porNome: new Map(itens.map((x) => [x.name, x])) };
}

// Move as legendas soltas para a pasta e tira do projeto as que não estão em nenhuma sequência.
async function organizarLegendas(ppro, projeto, limpar = true) {
  const r = { movidas: 0, removidas: 0, aviso: "" };
  const lote = async (nome, itens, fazAcao) => {
    for (let k = 0; k < itens.length; k += 25) {
      const parte = itens.slice(k, k + 25);
      projeto.lockedAccess(() => {
        projeto.executeTransaction((c) => { for (const it of parte) c.addAction(fazAcao(it)); }, nome);
      });
      await dormir(400);
    }
  };
  const raiz = await projeto.getRootItem();
  const pasta = await binLegendas(ppro, projeto);
  if (!pasta) { r.aviso = "não consegui criar a pasta de legendas"; return r; }
  const soltas = (await raiz.getItems()).filter((it) => ehArquivoLeg(it.name));
  if (soltas.length) {
    try { await lote("Legendas: mover para a pasta", soltas, (it) => raiz.createMoveItemAction(it, pasta)); r.movidas = soltas.length; }
    catch (e) { r.aviso = "não consegui mover as legendas soltas"; }
  }
  if (!limpar) return r;
  // nomes usados em QUALQUER sequência do projeto (se não der para ler todas, não apaga nada)
  const usados = new Set();
  try {
    const seqs = await projeto.getSequences();
    for (const sq of seqs) {
      const nV = await sq.getVideoTrackCount();
      for (let i = 0; i < nV; i++) {
        const its = await (await sq.getVideoTrack(i)).getTrackItems(1, false);
        for (const it of its) { try { usados.add((await it.getProjectItem()).name); } catch (e) { /* segue */ } }
      }
    }
  } catch (e) { r.aviso += (r.aviso ? "; " : "") + "não consegui ver todas as sequências, então não apaguei nada"; return r; }
  const dentro = (await pasta.getItems()).filter((it) => ehArquivoLeg(it.name));
  const sobras = dentro.filter((it) => !usados.has(it.name));
  if (sobras.length) {
    try {
      await lote("Legendas: tirar as não usadas", sobras, (it) => pasta.createRemoveItemAction(it));
      const depois = (await pasta.getItems()).filter((it) => ehArquivoLeg(it.name)).length;
      r.removidas = Math.max(0, dentro.length - depois);
      if (r.removidas === 0) r.aviso += (r.aviso ? "; " : "") + "o Premiere não deixou tirar as legendas antigas do projeto";
    } catch (e) { r.aviso += (r.aviso ? "; " : "") + "não consegui tirar as legendas antigas: " + (e && e.message ? e.message : e); }
  }
  // arquivos antigos no disco (só os de mais de 1 dia, para o Ctrl+Z ainda funcionar)
  try {
    const emUso = (await pasta.getItems()).filter((it) => ehArquivoLeg(it.name)).map((it) => it.name);
    for (const n of usados) if (ehArquivoLeg(n) && !emUso.includes(n)) emUso.push(n);
    await chamar("/legenda/limpar_disco", { emUso });
  } catch (e) { /* limpeza de disco é opcional */ }
  return r;
}
// Tira do projeto os criativos antigos que não estão mais em nenhuma sequência (fica só o que está em uso).
async function organizarCriativos(ppro, projeto) {
  const NOME = "Criativos PODCAST PRO";
  const ehCr = (n) => /^criativo_\d+\.mov$/i.test(String(n));
  const raiz = await projeto.getRootItem();
  let pasta = null;
  for (const it of await raiz.getItems()) {
    if (it.name !== NOME) continue;
    try { pasta = ppro.FolderItem.cast(it); } catch (e) { pasta = null; }
  }
  if (!pasta) return "";
  const usados = new Set();
  try {
    for (const sq of await projeto.getSequences()) {
      const n = await sq.getVideoTrackCount();
      for (let i = 0; i < n; i++) {
        for (const it of await (await sq.getVideoTrack(i)).getTrackItems(1, false)) { try { usados.add((await it.getProjectItem()).name); } catch (e) { /* segue */ } }
      }
    }
  } catch (e) { return ""; } // se não deu para ver todas as sequências, não apaga nada
  const sobras = (await pasta.getItems()).filter((it) => ehCr(it.name) && !usados.has(it.name));
  if (!sobras.length) { try { await chamar("/criativo/apagar", { nomes: [] }); } catch (e) { /* segue */ } return ""; } // apaga os que ficaram presos antes
  try {
    const nomesSobras = sobras.map((it) => it.name);
    projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const it of sobras) c.addAction(pasta.createRemoveItemAction(it)); }, "Criativos: tirar os antigos"); });
    await dormir(500);
    let liberou = "";
    try { const r = await chamar("/criativo/apagar", { nomes: nomesSobras }); if (r.apagados) liberou = " (" + r.mb + " MB liberados no disco)"; } catch (e) { /* fica para a próxima */ }
    return " " + sobras.length + " criativo(s) antigo(s) tirados do projeto" + liberou + ".";
  } catch (e) { return ""; }
}
const textoOrganizar = (r) => (r.movidas ? " " + r.movidas + " legenda(s) soltas foram para a pasta \"" + NOME_BIN_LEG + "\"." : "") +
  (r.removidas ? " " + r.removidas + " legenda(s) antiga(s) tiradas do projeto." : "") + (r.aviso ? " (" + r.aviso + ")" : "");

// Cada passo roda sozinho, para o Premiere aplicar um antes de começar o outro.
const rolagem = () => $("conteudo").scrollTop || 0;
const rolarPara = (y) => { $("conteudo").scrollTop = y; };

async function executar(projeto, nome, criarAcao) {
  projeto.lockedAccess(() => {
    projeto.executeTransaction((composto) => {
      composto.addAction(criarAcao());
    }, nome);
  });
  await dormir(400);
}

// --- Corte completo: todos os trechos numa sequência nova -------------------
// Depois do corte, recalcula os tempos do .srt para a sequência cortada.
const TRECHO_MINIMO = 0.3; // trechos de fala mais curtos que isso são ignorados

async function cortarTudo(caminho, prefixo) {
  let etapa = "começando";
  try {
    const ppro = require("premierepro");
    etapa = "abrir o projeto";
    const projeto = await ppro.Project.getActiveProject();

    etapa = "procurar o vídeo dentro do projeto";
    let achado = await acharClipe(ppro, projeto, caminho);
    if (!achado) {
      await projeto.importFiles([caminho]);
      await dormir(1500);
      achado = await acharClipe(ppro, projeto, caminho);
      if (!achado) {
        return mostrar("O vídeo não estava no projeto. Tentei importar, mas ainda não o encontrei. Confira o painel Projeto e clique de novo.", true);
      }
    }
    const clip = achado.clip;
    const itemOriginal = achado.item;

    etapa = "calcular os trechos de fala";
    mostrar("Analisando o áudio...");
    const r = await chamar("/silences", {
      path: caminho,
      noiseDb: lerNumero("limite", -31),
      minSilence: lerNumero("minimo", 0.5),
      padding: lerNumero("respiro", 0.25),
    });
    const trechos = r.keep.filter(([a, b]) => b - a >= TRECHO_MINIMO);
    if (!trechos.length) return mostrar("Não achei trechos de fala.", true);

    const hora = new Date();
    const nome = "AUTOCUT " + String(hora.getHours()).padStart(2, "0") +
      String(hora.getMinutes()).padStart(2, "0");
    let sequencia = null;
    let editor = null;
    const mapa = []; // onde cada trecho do original foi parar na sequência nova
    const fimDaSequencia = async () => {
      const t = await sequencia.getEndTime();
      return t && t.seconds !== undefined ? t.seconds : 0;
    };

    for (let i = 0; i < trechos.length; i++) {
      const [ini, fim] = trechos[i];
      mostrar("Cortando: trecho " + (i + 1) + " de " + trechos.length + "...\nNão mexa no Premiere até terminar.");
      const tIni = await ppro.TickTime.createWithSeconds(ini);
      const tFim = await ppro.TickTime.createWithSeconds(fim);

      etapa = "definir entrada e saída do trecho " + (i + 1);
      await executar(projeto, "Autocut: entrada e saída",
        () => clip.createSetInOutPointsAction(tIni, tFim));

      if (i === 0) {
        etapa = "criar a sequência nova";
        sequencia = await projeto.createSequenceFromMedia(nome, clip);
        await dormir(1000);
        editor = await ppro.SequenceEditor.getEditor(sequencia);
        mapa.push({ a: ini, b: fim, t: 0 });
      } else {
        etapa = "colocar o trecho " + (i + 1) + " na timeline";
        const antes = await fimDaSequencia();
        const tFimReal = await sequencia.getEndTime();
        await executar(projeto, "Autocut: colocar trecho",
          () => editor.createOverwriteItemAction(itemOriginal, tFimReal, 0, 0));
        const depois = await fimDaSequencia();
        if (depois < antes + (fim - ini) * 0.5) {
          throw new Error("o trecho " + (i + 1) + " não entrou na sequência");
        }
        mapa.push({ a: ini, b: fim, t: antes });
      }
    }

    etapa = "limpar entrada e saída do clipe original";
    await executar(projeto, "Autocut: limpar entrada e saída",
      () => clip.createClearInOutPointsAction());

    const duracaoFinal = await fimDaSequencia();
    let textoLegenda = "";
    etapa = "ajustar as legendas";
    try {
      // O nome do arquivo leva o nome da sequência, para ficar claro qual é qual.
      const l = await chamar("/remap", {
        path: caminho, segments: mapa, suffix: nome.replace(/\s+/g, ""),
      });
      const nomeArquivo = l.srt.split(/[\\/]/).pop();
      let importou = false;
      try {
        await projeto.importFiles([l.srt]);
        importou = true;
      } catch (e) { importou = false; }
      textoLegenda = "\n\nLegendas ajustadas (" + l.segments + "): " + nomeArquivo +
        (importou
          ? "\nJá está no painel Projeto: arraste para a timeline da sequência " + nome + "."
          : "\nNão consegui importar sozinho: arraste o arquivo da pasta do vídeo para a timeline.");
    } catch (e) {
      textoLegenda = "\n\nLegendas não ajustadas: " + e.message;
    }

    mostrar((prefixo ? prefixo + "\n" : "") +
      "Pronto. Sequência " + nome + " criada no painel Projeto.\n" +
      trechos.length + " trechos, " + segundos(duracaoFinal) + " (original: " + segundos(r.duration) + ")." +
      textoLegenda);
  } catch (e) {
    mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}

// Evita começar duas coisas ao mesmo tempo (o Premiere não gosta).
let TAREFA_ID = 0;
async function semPressa(tarefa) {
  if (ocupado) return mostrar("Ainda estou trabalhando. Espere terminar, ou clique em \"Parar esta ação\".", true);
  ocupado = true;
  PARADO = false;
  semPressa.acao = tarefa;
  const eu = ++TAREFA_ID;
  carregando(true);
  try { await tarefa(); } finally { if (eu === TAREFA_ID) { ocupado = false; carregando(false); } }
}

// Botão "Parar esta ação": solta o painel na hora e manda o programa local parar o que estiver fazendo.
function pararAcao() {
  if (!ocupado) return;
  PARADO = true;
  TAREFA_ID++; // a ação antiga não mexe mais no estado do painel
  for (const c of Array.from(CONTROLES)) { try { c.abort(); } catch (e) { /* segue */ } }
  CONTROLES.clear();
  try { fetch(SERVICO + "/parar", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch (e) { /* segue */ }
  ocupado = false;
  try { $("popup").style.display = "none"; } catch (e) { /* sem popup */ }
  escreverStatus("Parei. Você já pode começar outra ação.");
  carregando(false);
  const txt = $("carregandoTexto");
  if (txt) txt.textContent = "⏹ Parado. Pode começar outra ação.";
}
if ($("btnParar")) $("btnParar").addEventListener("click", pararAcao);

$("btnCortarTudo").addEventListener("click", () => semPressa(async () => {
  const caminho = await obterCaminho();
  if (!caminho) return;
  await cortarTudo(caminho, "");
}));

// --- Diagnóstico: como a sequência ativa está montada (só leitura) -----------
$("btnDiagnostico").addEventListener("click", async () => {
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) return mostrar("Nenhuma sequência ativa.", true);
    const seg = async (f) => {
      try { const t = await f(); return t && t.seconds !== undefined ? t.seconds.toFixed(2) : String(t); }
      catch (e) { return "?"; }
    };
    const linhas = ["Sequência: " + seq.name + " | duração " + (await seg(() => seq.getEndTime())) + "s"];
    const grupos = [
      ["V", await seq.getVideoTrackCount(), (i) => seq.getVideoTrack(i)],
      ["A", await seq.getAudioTrackCount(), (i) => seq.getAudioTrack(i)],
    ];
    for (const [prefixo, n, obter] of grupos) {
      for (let i = 0; i < n; i++) {
        const trilha = await obter(i);
        let itens = [];
        try { itens = await trilha.getTrackItems(1, false); }
        catch (e) { linhas.push(prefixo + (i + 1) + ": erro " + e.message); continue; }
        linhas.push(prefixo + (i + 1) + " (" + (trilha.name || "") + "): " + itens.length + " clipe(s)");
        for (const it of itens.slice(0, 3)) {
          let nome = "?", arquivo = "?";
          try {
            const pi = await it.getProjectItem();
            nome = pi.name;
            try {
              const c = await ppro.ClipProjectItem.cast(pi);
              arquivo = String(await c.getMediaFilePath()).split(/[\\/]/).pop();
            } catch (e) { /* sem caminho */ }
          } catch (e) { /* sem item */ }
          const ini = await seg(() => it.getStartTime());
          const fim = await seg(() => it.getEndTime());
          const fi = await seg(() => it.getInPoint());
          const fo = await seg(() => it.getOutPoint());
          let des = "?";
          try { des = (await it.isDisabled()) ? "SIM" : "não"; } catch (e) { /* sem leitura */ }
          linhas.push("   " + nome + " [" + arquivo + "] linha " + ini + "-" + fim + "s | fonte " + fi + "-" + fo + "s | desativado: " + des);
        }
      }
    }
    mostrar(linhas.join("\n"));
  } catch (e) {
    mostrar("Erro no diagnóstico:\n" + (e && e.message ? e.message : e), true);
  }
});

// --- Podcast (teste): quem fala + sincronia, sem mexer na timeline ---------
// Ajuste para o seu projeto: trilha de áudio (0 = A1) -> nome, canal do WAV, câmera.
let PODCAST_BASE_WAV = null; // 1ª trilha do arquivo multicanal dos microfones (descoberta na sequência)
// ---- Participantes e apresentadores: caixas que o usuário escreve e vai somando com "+" ----
const LINHAS = { ap: [], pt: [] };
let AUTO = null; // resultado da escolha automática de áudio (só durante uma montagem)
const LIMITE = { ap: 4, pt: 8 };
const rotuloAudio = (i) => "A" + (i + 1);

function nomePadrao(grupo) {
  const usados = new Set(LINHAS[grupo].map((l) => l.nome.value.trim()));
  for (let k = 1; k < 50; k++) {
    const n = grupo === "ap" ? (k === 1 ? "Apresentador" : "Apresentador " + String(k).padStart(2, "0"))
                             : "Participante " + String(k).padStart(2, "0");
    if (!usados.has(n)) return n;
  }
  return grupo === "ap" ? "Apresentador" : "Participante";
}

// marca: qual rosto é (nome da foto); "1" = posta à mão; "" = linha que o plugin criou sozinho
function criarLinha(grupo, nome, cam, aud, marca = "1") {
  const lista = $(grupo === "ap" ? "listaApres" : "listaPart");
  if (!lista || LINHAS[grupo].length >= LIMITE[grupo]) return null;
  const linha = document.createElement("div");
  linha.className = "gente";
  const campo = document.createElement("input");
  campo.type = "text";
  campo.className = grupo === "ap" ? "cxAp" : "cxPt";
  campo.value = nome || nomePadrao(grupo);
  campo.addEventListener("focus", () => { try { campo.select(); } catch (e) { /* segue */ } });
  const sc = document.createElement("select");
  for (const v of ["V1", "V2", "V3", "V4"]) { const o = document.createElement("option"); o.value = v; o.textContent = v; sc.appendChild(o); }
  { const o = document.createElement("option"); o.value = "G"; o.textContent = "Só na geral"; sc.appendChild(o); }
  const sa = document.createElement("select");
  { const o = document.createElement("option"); o.value = "-2"; o.textContent = "Automático"; sa.appendChild(o); }
  { const o = document.createElement("option"); o.value = "-1"; o.textContent = "Voz única"; sa.appendChild(o); }
  for (let i = 0; i < 12; i++) { const o = document.createElement("option"); o.value = String(i); o.textContent = rotuloAudio(i); sa.appendChild(o); }
  const usadas = LINHAS.ap.concat(LINHAS.pt).map((l) => parseInt(l.aud.value, 10)).filter((n) => n >= 0);
  sc.value = cam || (grupo === "ap" ? "V2" : "V3");
  sa.value = String(aud !== undefined ? aud : -2);
  const obj = { grupo, linha, nome: campo, cam: sc, aud: sa, marca, rosto: null };
  campo.addEventListener("input", guardarPessoas); sc.addEventListener("change", guardarPessoas);
  const novo = (pai, classe, texto) => { const d = document.createElement("div"); d.className = classe; if (texto) d.textContent = texto; pai.appendChild(d); return d; };
  obj.foto = document.createElement("img"); obj.foto.className = "foto"; obj.foto.style.display = "none"; linha.appendChild(obj.foto);
  const lado = novo(linha, "lado"), cima = novo(lado, "cima"), baixo = novo(lado, "baixo");
  cima.appendChild(campo);
  obj.papel = novo(baixo, "papel", "Câmera"); baixo.appendChild(sc);
  const mic = novo($("listaMic"), "op"), micNome = document.createElement("span");
  const nomearMic = () => { micNome.textContent = "Microfone: " + (campo.value.trim() || "sem nome"); };
  nomearMic(); campo.addEventListener("input", nomearMic);
  mic.appendChild(micNome); mic.appendChild(sa);
  sc.addEventListener("change", pintarPessoas);
  const x = document.createElement("div");
  x.className = "tirar"; x.textContent = "×";
  x.addEventListener("click", () => {
    tirarLinha(obj);
    LISTA_CONFIRMADA = true; // tirei de propósito: não perguntar de novo sobre pessoas "que faltam"
    guardarPessoas();
    pintarPessoas(); // o rosto volta para cima
  });
  cima.appendChild(x);
  obj.mic = mic;
  lista.appendChild(linha);
  LINHAS[grupo].push(obj);
  pintarPessoas();
  return obj;
}

function tirarLinha(obj) {
  obj.linha.parentNode.removeChild(obj.linha);
  $("listaMic").removeChild(obj.mic);
  LINHAS[obj.grupo] = LINHAS[obj.grupo].filter((l) => l !== obj);
}

// ---- pessoas que o serviço achou nas câmeras: ficam em cima até ganharem um lugar (arrastando ou clicando)
let FOTOS = {}; // {V1: endereço da foto}: só as câmeras de que deu para tirar foto
let CAMERAS = {}; // {V1: {lidas, juntas}}: quantos momentos deu para ver e quantas pessoas aparecem juntas
let ROSTOS = []; // {nome, foto, cams: {V2: tamanho do rosto}, fora, vazia}; "vazia" = câmera em que não achei ninguém
let ESCOLHIDO = null; // rosto clicado, com a pergunta "Quem é esta pessoa?" aberta
let PROCURA = ""; // "" (nada a dizer), "procurando" ou "feita"
const todasLinhas = () => LINHAS.ap.concat(LINHAS.pt);
// a câmera em que a pessoa aparece maior, sem contar a que mostra todos
function cameraDe(r) {
  const g = $("pGeral").value, aberta = CAMERAS[g] && CAMERAS[g].juntas > 1;
  return Object.keys(r.cams).filter((c) => !(aberta && c === g)).sort((a, b) => r.cams[b] - r.cams[a])[0] || "G";
}
function darLugar(r, grupo) {
  LISTA_CONFIRMADA = false;
  ESCOLHIDO = null;
  const l = criarLinha(grupo, undefined, cameraDe(r), undefined, r.nome);
  if (!l) mostrar("Já há " + LIMITE[grupo] + " pessoas aqui. Tire uma para pôr outra.", true);
  else { l.rosto = r; r.fora = false; guardarPessoas(); }
  pintarPessoas();
}
function deixarFora(r) { r.fora = true; ESCOLHIDO = null; pintarPessoas(); }

// arrastar o rosto até a caixa; sem sair do lugar, vale como clique
function puxarRosto(el, r) {
  const zonas = { zonaAp: () => darLugar(r, "ap"), zonaPt: () => darLugar(r, "pt"), zonaFora: () => deixarFora(r) };
  el.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    const x0 = ev.clientX, y0 = ev.clientY;
    let andou = false, alvo = "";
    const mover = (e) => {
      const dx = e.clientX - x0, dy = e.clientY - y0;
      if (!andou && Math.hypot(dx, dy) < 6) return; // tremida da mão não é arrastar
      andou = true;
      el.style.left = dx + "px"; el.style.top = dy + "px"; el.style.zIndex = "5";
      alvo = Object.keys(zonas).find((z) => { const q = $(z).getBoundingClientRect(); return e.clientX >= q.left && e.clientX <= q.right && e.clientY >= q.top && e.clientY <= q.bottom; }) || "";
      for (const z of Object.keys(zonas)) $(z).className = z === alvo ? "zona alvo" : "zona";
    };
    const soltar = () => {
      document.removeEventListener("mousemove", mover); document.removeEventListener("mouseup", soltar);
      for (const z of Object.keys(zonas)) $(z).className = "zona";
      if (!andou) { ESCOLHIDO = ESCOLHIDO === r ? null : r; pintarPessoas(); } else if (alvo) zonas[alvo](); else pintarPessoas();
    };
    document.addEventListener("mousemove", mover); document.addEventListener("mouseup", soltar);
  });
}

function pintarPessoas() {
  const novo = (pai, classe, texto) => { const d = document.createElement("div"); d.className = classe; if (texto) d.textContent = texto; pai.appendChild(d); return d; };
  const imagem = (pai, classe, foto) => { const im = document.createElement("img"); im.className = classe; im.draggable = false; if (foto) im.src = foto; else im.style.display = "none"; pai.appendChild(im); };
  const linhas = todasLinhas(), geral = $("pGeral").value;
  for (const l of linhas) {
    const foto = l.rosto ? l.rosto.foto : FOTOS[l.cam.value], cam = CAMERAS[l.cam.value];
    l.foto.className = l.rosto && !l.rosto.vazia ? "foto cara" : "foto";
    l.foto.style.display = foto ? "block" : "none";
    if (foto) l.foto.src = foto;
    const ninguem = PROCURA === "feita" && !(l.rosto && !l.rosto.vazia) && cam && cam.lidas && !ROSTOS.some((r) => !r.vazia && r.cams[l.cam.value]);
    l.papel.textContent = ninguem ? "Ninguém aparece na " + l.cam.value : "Câmera";
  }
  $("fotoGeral").style.display = FOTOS[geral] ? "block" : "none";
  if (FOTOS[geral]) $("fotoGeral").src = FOTOS[geral];
  const juntas = CAMERAS[geral] ? CAMERAS[geral].juntas : 0;
  $("geralInfo").textContent = juntas > 1 ? "Achei " + juntas + " pessoas juntas" : "Geral";

  const livres = ROSTOS.filter((r) => !r.fora && !linhas.some((l) => l.rosto === r));
  if (!livres.includes(ESCOLHIDO)) ESCOLHIDO = null;
  const gente = ROSTOS.some((r) => !r.vazia);
  $("rostosDica").textContent = PROCURA === "procurando" ? "Procurando as pessoas nas câmeras..."
    : livres.length ? "Arraste cada rosto para o lugar certo, ou clique nele."
    : gente ? "✓ Todos já têm lugar."
    : PROCURA === "feita" ? "Não achei ninguém. Use os botões + abaixo." : "Abra a sequência do podcast e eu procuro as pessoas.";
  $("rostos").innerHTML = "";
  for (const r of livres) {
    const d = novo($("rostos"), r === ESCOLHIDO ? "rosto sel" : "rosto");
    imagem(d, "", r.foto);
    const c = cameraDe(r);
    novo(d, "rcam", c === "G" ? "Só na geral" : c);
    const x = novo(d, "rx", "×");
    x.addEventListener("mousedown", (e) => e.stopPropagation());
    x.addEventListener("click", () => deixarFora(r));
    puxarRosto(d, r);
  }
  $("rostoMenu").style.display = ESCOLHIDO ? "block" : "none";
  $("vazioAp").style.display = LINHAS.ap.length ? "none" : "block";
  $("vazioPt").style.display = LINHAS.pt.length ? "none" : "block";
  const fora = ROSTOS.filter((r) => r.fora && !linhas.some((l) => l.rosto === r) && !(r.vazia && r.cams[geral] !== undefined));
  $("zonaFora").style.display = fora.length || livres.length ? "block" : "none";
  $("listaFora").innerHTML = "";
  for (const r of fora) {
    const d = novo($("listaFora"), "gente");
    imagem(d, r.vazia ? "foto" : "foto cara", r.foto);
    novo(d, "lado papel", r.vazia ? r.nome + ": ninguém aparece" : "Você tirou");
    novo(d, "usar", "Usar").addEventListener("click", () => { r.fora = false; ESCOLHIDO = r; pintarPessoas(); });
  }
}

// chegou o resultado do serviço: escolhe a câmera geral e devolve cada linha guardada ao seu rosto
function receberPessoas(d, seq) {
  const antes = ROSTOS, eraFora = (nome, padrao) => { const a = antes.find((r) => r.nome === nome); return a ? a.fora : padrao; };
  CAMERAS = d.cameras; FOTOS = {}; PROCURA = d.reconhece ? "feita" : "";
  for (const c of Object.keys(CAMERAS)) if (CAMERAS[c].foto) FOTOS[c] = SERVICO + "/painel/img/" + CAMERAS[c].foto;
  ROSTOS = d.pessoas.map((p) => ({ nome: p.foto, foto: SERVICO + "/painel/img/" + p.foto, cams: p.cams, fora: eraFora(p.foto, false) }));
  const aberta = Object.keys(CAMERAS).sort((a, b) => CAMERAS[b].juntas - CAMERAS[a].juntas)[0];
  const montado = $("fimPodcast").style.display === "block"; // a sequência que o plugin acabou de criar não muda as escolhas
  const [deQual, escolhida] = (lerGuardado("ppGeralDe") || "").split("|"); // escolhida à mão nesta sequência
  const geral = deQual === seq ? escolhida : aberta && CAMERAS[aberta].juntas > 1 ? aberta : "";
  if (!montado && geral) { $("pGeral").value = geral; guardar("ppGeral", geral); }
  if (d.reconhece) for (const c of Object.keys(CAMERAS))
    if (CAMERAS[c].lidas && !d.pessoas.some((p) => p.cams[c])) ROSTOS.push({ nome: c, foto: FOTOS[c], cams: { [c]: 0 }, vazia: true, fora: eraFora(c, true) });
  // as linhas que o plugin criou sozinho dão lugar aos rostos
  if (d.pessoas.length && !montado) {
    for (const l of todasLinhas()) if (!l.marca) tirarLinha(l);
    if (!todasLinhas().length && PASSO !== 1) abrirPasso(1);
  }
  const livre = (r) => !todasLinhas().some((l) => l.rosto === r);
  for (const l of todasLinhas()) l.rosto = ROSTOS.find((r) => r.nome === l.marca) || null;
  for (const l of todasLinhas()) if (!l.rosto) l.rosto = ROSTOS.find((r) => !r.fora && !r.vazia && livre(r) && cameraDe(r) !== "G" && cameraDe(r) === l.cam.value) || null;
  pintarPessoas();
}

function guardarPessoas() {
  guardar("ppPessoas", JSON.stringify(LINHAS.ap.concat(LINHAS.pt).map((l) => [l.grupo, l.nome.value, l.cam.value, l.marca])));
}

// lê as caixas: devolve { pessoas, apresentadores } (nomes sem repetição; nome em branco = ignorada)
function lerPessoas() {
  const vistos = new Set(), pessoas = [], apresentadores = [];
  for (const g of ["ap", "pt"]) {
    for (const l of LINHAS[g]) {
      let nome = l.nome.value.trim();
      if (!nome) continue;
      let base = nome, k = 2;
      while (vistos.has(nome)) nome = base + " " + k++;
      vistos.add(nome);
      const aud = parseInt(l.aud.value, 10);
      let vozUnica = aud === -1; // "Voz única": todos gravados juntos numa trilha só
      let trilhaAudio = aud >= 0 ? aud : 0;
      if (aud === -2) { // "Automático": usa o que a análise escolheu (se já rodou)
        if (AUTO && AUTO.vozUnica) { vozUnica = true; trilhaAudio = AUTO.trilha; }
        else if (AUTO && AUTO.mapa && AUTO.mapa[base] !== undefined) trilhaAudio = AUTO.mapa[base];
      }
      // "Só na geral": não tem câmera própria. A imagem fica na câmera geral/ângulos do apresentador.
      const semImagem = l.cam.value === "G";
      const camPessoa = semImagem ? ($("pGeral") ? $("pGeral").value : "V1") : l.cam.value;
      pessoas.push({ nome, trilhaAudio, camera: camPessoa, semImagem, vozUnica, auto: aud === -2 });
      if (g === "ap") apresentadores.push(nome);
    }
  }
  return { pessoas, apresentadores };
}

// Pergunta se quer adicionar as pessoas que faltam (mais vozes/microfones do que linhas escritas).
let LISTA_CONFIRMADA = false; // true depois que você clica em Concluir (ou em Continuar): não pergunto de novo
const PARAR_FLUXO = new Error("Escolha a câmera da pessoa nova em \"Quem aparece?\" e clique em Montar de novo.");
function perguntarPessoasFaltando(achadas, escritas, o_que, detalhe) {
  const faltam = achadas - escritas;
  return new Promise((resolve) => {
    popup("Achei " + achadas + " " + o_que + ", mas só " + escritas + " pessoas estão escritas",
      (detalhe ? detalhe + " " : "") + "Sem a pessoa na lista, ela não aparece nos cortes de câmera. Adicione " + (faltam === 1 ? "a pessoa que falta" : "as " + faltam + " pessoas que faltam") + " e escolha a câmera dela em \"Quem aparece?\"; depois clique em Montar de novo.",
      [{ rotulo: "Adicionar e escolher a câmera", cor: "azul", acao: () => {
          const usadas = new Set(lerPessoas().pessoas.map((p) => p.camera));
          usadas.add($("pGeral") ? $("pGeral").value : "V1");
          for (let k = 0; k < faltam; k++) {
            const cam = ["V1", "V2", "V3", "V4"].find((v) => !usadas.has(v)) || "V4";
            usadas.add(cam);
            criarLinha("pt", undefined, cam);
          }
          guardarPessoas();
          abrirParticipantes();
          resolve(true);
        } },
       { rotulo: "Continuar só com " + escritas, acao: () => { LISTA_CONFIRMADA = true; resolve(false); } }]);
  });
}

const PODCAST = {
  get pessoas() {
    const { pessoas } = lerPessoas();
    if (!pessoas.length) throw new Error("Escreva o nome de pelo menos uma pessoa em \"Quem aparece?\" (aba Podcast).");
    const base = PODCAST_BASE_WAV !== null ? PODCAST_BASE_WAV : Math.min(...pessoas.map((p) => p.trilhaAudio));
    return pessoas.map((p) => ({ ...p, canal: CANAL_REAL[p.trilhaAudio] !== undefined ? CANAL_REAL[p.trilhaAudio] : Math.max(0, p.trilhaAudio - base) }));
  },
  get vozUnica() { return lerPessoas().pessoas.some((p) => p.vozUnica); },
  get geral() { return $("pGeral") ? $("pGeral").value : "V1"; },
  get apresentadores() { return lerPessoas().apresentadores; },
  get prioridade() { return $("pPrior") ? parseInt($("pPrior").value, 10) || 0 : 0; },
  cortarSilencios: false, // neste material: só troca de câmera, nada é removido
};

(function () {
  let salvas = null, semPart = false;
  try {
    salvas = JSON.parse(localStorage.getItem("ppPessoas"));
    semPart = localStorage.getItem("ppSemParticipante") === "1"; // versões até a 2.2.0
  } catch (e) { /* sem armazenamento */ }
  if (!Array.isArray(salvas) || !salvas.some((p) => p[0] === "ap")) salvas = null;
  // áudio "Automático": o painel escolhe a melhor trilha
  (salvas || [["ap", "Apresentador", "V2"]].concat(semPart ? [] : [["pt", "Participante 01", "V3"]]))
    .forEach((p) => criarLinha(p[0], p[1], p[2], undefined, p[3] || (/^(Apresentador|Participante)( \d+)?$/.test(p[1]) ? "" : "1")));
  $("pGeral").value = "V1";
  try { $("pGeral").value = localStorage.getItem("ppGeral") || "V1"; } catch (e) { /* sem armazenamento */ }
  $("pGeral").addEventListener("change", () => { guardar("ppGeral", $("pGeral").value); guardar("ppGeralDe", SEQ_VISTA + "|" + $("pGeral").value); pintarPessoas(); });
  for (const [b, g] of [["rostoAp", "ap"], ["rostoPt", "pt"]]) $(b).addEventListener("click", () => darLugar(ESCOLHIDO, g));
  $("rostoFora").addEventListener("click", () => deixarFora(ESCOLHIDO));
  setTimeout(() => abrirPasso(salvas ? 3 : 1), 0); // quem já preencheu cai direto no botão de montar
  $("btnMaisApres").addEventListener("click", () => { LISTA_CONFIRMADA = false; criarLinha("ap"); guardarPessoas(); });
  $("btnMaisPart").addEventListener("click", () => {
    LISTA_CONFIRMADA = false;
    criarLinha("pt");
    guardarPessoas();
  });
})();

// Câmeras realmente usadas (as dos participantes + a geral), em ordem: ["V1","V3"...]
// Ajusta sozinho as caixas de participantes ao que a sequência aberta realmente tem
// (câmera que não existe vira outra trilha livre ou "Só na geral"; áudio que não existe vira Automático).
async function ajustarAoSequencia(sequencia) {
  let nV = 0, nA = 0;
  try { nV = await sequencia.getVideoTrackCount(); nA = await sequencia.getAudioTrackCount(); } catch (e) { return ""; }
  if (nV < 1) return "";
  const avisos = [];
  const linhas = LINHAS.ap.concat(LINHAS.pt);
  const idx = (v) => parseInt(String(v).slice(1), 10);
  const usadas = new Set();
  for (const l of linhas) if (l.cam.value !== "G" && idx(l.cam.value) <= nV) usadas.add(l.cam.value);
  for (const l of linhas) {
    if (l.cam.value === "G" || idx(l.cam.value) <= nV) continue;
    const antes = l.cam.value;
    l.cam.value = "G"; // a câmera pedida não existe: essa pessoa só se ouve (sem imagem)
    avisos.push(antes + " → só na geral");
  }
  const g = $("pGeral");
  if (g && idx(g.value) > nV) {
    const antes = g.value;
    let outra = null;
    for (let k = 1; k <= nV; k++) if (!linhas.some((l) => l.cam.value === "V" + k)) { outra = "V" + k; break; }
    g.value = outra || "V1";
    avisos.push("câmera geral " + antes + " → " + g.value);
  }
  for (const l of linhas) {
    const a = parseInt(l.aud.value, 10);
    if (a >= nA) { l.aud.value = "-2"; avisos.push("áudio → automático"); }
  }
  return avisos.length ? "Ajustei sozinho ao que a sequência tem: " + avisos.join(", ") + "." : "";
}

function camerasUsadas() {
  const s = new Set(PODCAST.pessoas.map((p) => p.camera));
  s.add(PODCAST.geral);
  return Array.from(s).sort();
}

// Confere se a sequência ativa tem as trilhas escolhidas, descobre onde começa o áudio
// multicanal dos microfones e devolve o caminho desse arquivo.
async function wavDoPodcast(ppro, sequencia) {
  await ajustarAoSequencia(sequencia);
  await descobrirCanaisReais(ppro, sequencia);
  const pessoas = PODCAST.pessoas;
  const nV = await sequencia.getVideoTrackCount();
  const nA = await sequencia.getAudioTrackCount();
  const faltam = [];
  for (const v of camerasUsadas()) if (parseInt(v.slice(1), 10) > nV) faltam.push(v);
  for (const p of pessoas) if (p.trilhaAudio + 1 > nA) faltam.push("A" + (p.trilhaAudio + 1));
  if (faltam.length) {
    throw new Error("A sequência ativa agora (\"" + (sequencia.name || "sem nome") + "\", com " + nV + " trilhas de vídeo e " + nA + " de áudio) não tem as trilhas: " + Array.from(new Set(faltam)).join(", ") +
      ".\nAbra a sequência do podcast (câmeras no vídeo e microfones no áudio) ou ajuste os números " +
      "em \"Participantes e apresentador\" para ficarem iguais aos da sua timeline.");
  }
  const wav = await caminhoDaTrilha(ppro, sequencia, "A", pessoas[0].trilhaAudio);
  let base = pessoas[0].trilhaAudio;
  for (let i = 0; i < nA; i++) {
    try {
      if ((await caminhoDaTrilha(ppro, sequencia, "A", i)) === wav) { base = i; break; }
    } catch (e) { /* trilha vazia: segue */ }
  }
  PODCAST_BASE_WAV = base;
  return wav;
}

// Número REAL do canal de cada trilha de áudio (o "Canal 13" que aparece no nome do clipe).
// Sem isso, se você apagar trilhas da sequência, a contagem por posição desloca e o programa
// pode ler um canal que você já tinha tirado.
let CANAL_REAL = {};
let CANAIS_SRV = {}; // canal que o programa local realmente conseguiu ler em cada trilha (vale mais que o nome do clipe)
async function nomeDoItem(it) {
  try { if (typeof it.getName === "function") { const n = await it.getName(); if (n) return String(n); } } catch (e) { /* tenta o outro */ }
  try { const pi = await it.getProjectItem(); if (pi && pi.name) return String(pi.name); } catch (e) { /* sem nome */ }
  return "";
}
async function descobrirCanaisReais(ppro, sequencia) {
  CANAL_REAL = {};
  const nA = await sequencia.getAudioTrackCount();
  const porArquivo = {};
  for (let i = 0; i < nA; i++) {
    try {
      const itens = await (await sequencia.getAudioTrack(i)).getTrackItems(1, false);
      if (!itens.length) continue;
      const caminho = await caminhoDaTrilha(ppro, sequencia, "A", i);
      const nome = await nomeDoItem(itens[0]);
      const m = /(?:canal|channel|ch)\s*\.?\s*(\d+)\s*$/i.exec(nome.trim());
      (porArquivo[caminho] = porArquivo[caminho] || []).push({ i, canal: m ? parseInt(m[1], 10) - 1 : null, nome });
    } catch (e) { /* trilha vazia */ }
  }
  const resumo = [];
  for (const lista of Object.values(porArquivo)) {
    const todos = lista.every((x) => x.canal !== null && x.canal >= 0);
    const distintos = new Set(lista.map((x) => x.canal)).size === lista.length;
    if (lista.length > 1 || todos) {
      if (todos && distintos) { for (const x of lista) { CANAL_REAL[x.i] = x.canal; resumo.push("A" + (x.i + 1) + "=canal " + (x.canal + 1)); } }
      else resumo.push("não consegui ler o número do canal (nomes: " + lista.map((x) => x.nome || "?").join(", ") + "); uso a ordem das trilhas");
    }
  }
  for (const k of Object.keys(CANAIS_SRV)) CANAL_REAL[k] = CANAIS_SRV[k];
  return resumo;
}

async function caminhoDaTrilha(ppro, sequencia, tipo, indice) {
  const trilha = tipo === "V" ? await sequencia.getVideoTrack(indice) : await sequencia.getAudioTrack(indice);
  const itens = await trilha.getTrackItems(1, false);
  if (!itens.length) throw new Error("Trilha " + tipo + (indice + 1) + " vazia");
  const pi = await itens[0].getProjectItem();
  const clip = await ppro.ClipProjectItem.cast(pi);
  return await clip.getMediaFilePath();
}

// Trecho do material que a sequência realmente usa (em segundos, no tempo do arquivo de áudio).
// Se você deixou só um pedaço na sequência, o painel trabalha só nesse pedaço. null = tudo.
async function recorteDaTrilha(ppro, sequencia, trilhaIdx) {
  try {
    const trilha = await sequencia.getAudioTrack(trilhaIdx);
    const itens = await trilha.getTrackItems(1, false);
    if (!itens.length) return null;
    let ini = Infinity, fim = -Infinity;
    for (const it of itens) {
      const a = await it.getInPoint();
      const b = await it.getOutPoint();
      const sa = a && a.seconds !== undefined ? a.seconds : Number(a);
      const sb = b && b.seconds !== undefined ? b.seconds : Number(b);
      if (isFinite(sa) && isFinite(sb) && sb > sa) { ini = Math.min(ini, sa); fim = Math.max(fim, sb); }
    }
    return isFinite(ini) && isFinite(fim) && fim > ini ? [ini, fim] : null;
  } catch (e) {
    return null;
  }
}

// "Automático": olha todas as trilhas de áudio da sequência, descarta o que é ambiente de câmera,
// efeitos e trilhas vazias, e escolhe os microfones de cada pessoa (ou a trilha master).
// Nada é apagado: o que não for usado fica só silenciado na sequência nova.
// Lembra qual áudio foi escolhido da última vez (para a mesma sequência/pessoas), em qualquer aba
let MEMORIA_AUDIO = null;
const assinaturaAudio = (faixas, alvo) => JSON.stringify([faixas.map((f) => [f.trilha, f.path, f.canal]), alvo.map((p) => [p.nome, p.camera])]);
function lembrarAudio(sig, auto) {
  auto.canais = CANAIS_SRV;
  MEMORIA_AUDIO = { sig, auto };
  try { localStorage.setItem("ppMemoriaAudio", JSON.stringify(MEMORIA_AUDIO)); } catch (e) { /* sem armazenamento */ }
}
function lerMemoriaAudio(sig) {
  let m = MEMORIA_AUDIO;
  if (!m) { try { m = JSON.parse(localStorage.getItem("ppMemoriaAudio") || "null"); } catch (e) { m = null; } }
  return m && m.sig === sig ? m.auto : null;
}
async function garantirAudio(ppro, sequencia) {
  if (AUTO) return;
  const alvo = lerPessoas().pessoas.filter((p) => p.auto);
  if (!alvo.length) return;
  mostrar("Analisando as trilhas de áudio para escolher a melhor...\n(pode levar uns 30 segundos; não mexa no Premiere)");
  const nA = await sequencia.getAudioTrackCount();
  const faixas = [];
  for (let i = 0; i < nA; i++) {
    mostrar("Lendo as trilhas de áudio da sequência: " + (i + 1) + " de " + nA + "...");
    try { faixas.push({ trilha: i, path: await caminhoDaTrilha(ppro, sequencia, "A", i) }); } catch (e) { /* trilha vazia */ }
  }
  await descobrirCanaisReais(ppro, sequencia);
  for (const f of faixas) if (CANAL_REAL[f.trilha] !== undefined) f.canal = CANAL_REAL[f.trilha];
  const lidos = Object.keys(CANAL_REAL).map((k) => "A" + (Number(k) + 1) + "=canal " + (CANAL_REAL[k] + 1));
  if (lidos.length) mostrar("Canais do arquivo de áudio: " + lidos.join(", ") + "\nAnalisando as trilhas...");
  const sigAudio = assinaturaAudio(faixas, alvo);
  const jaFeito = lerMemoriaAudio(sigAudio);
  if (jaFeito) { // já escolhi o áudio desta sequência antes: usa o mesmo, sem perguntar e sem reanalisar
    AUTO = jaFeito;
    CANAIS_SRV = jaFeito.canais || {};
    mostrar("Usando o áudio já escolhido antes para esta sequência.");
    return;
  }
  const cameras = {};
  const nVid = await sequencia.getVideoTrackCount();
  for (const v of camerasUsadas()) {
    const idx = parseInt(v.slice(1), 10) - 1;
    if (idx < nVid) cameras[v] = await caminhoDaTrilha(ppro, sequencia, "V", idx); // câmera que não existe na sequência: o aviso vem depois
  }
  const palpite0 = faixas.find((f) => !Object.values(cameras).includes(f.path));
  const recorte = palpite0 ? await recorteDaTrilha(ppro, sequencia, palpite0.trilha) : null;
  const r0 = await comRelogio("Analisando as trilhas de áudio (" + faixas.length + " trilhas)...\nSe já analisei esta sequência antes, é rápido.", () => chamar("/avaliar_audios", { faixas, cameras, recorte, pessoas: alvo.map((p) => ({ nome: p.nome, camera: p.camera })) }));
  const r = r0;
  CANAIS_SRV = {};
  for (const f of r.faixas || []) if (f.tipo !== "vazia" && f.tipo !== "camera" && f.canal !== undefined) CANAIS_SRV[f.trilha] = f.canal;
  const rot = (i) => "A" + (i + 1);
  if (!LISTA_CONFIRMADA && r.modo === "microfones" && r.mics.length > lerPessoas().pessoas.length) {
    const lista = r.mics.map((tr) => rot(tr)).join(", ");
    if (await perguntarPessoasFaltando(r.mics.length, lerPessoas().pessoas.length, "microfones com fala", "Trilhas: " + lista + ".")) throw PARAR_FLUXO;
  }
  if (!r.modo) {
    const det = (r.faixas || []).map((f) => rot(f.trilha) + ": " + f.tipo + (f.nivel !== undefined ? " (volume " + f.nivel + " dB, fala " + Math.round((f.cobertura || 0) * 100) + "%)" : "") + (f.erro ? " [" + f.erro + "]" : "") + (f.arquivo ? "\n    arquivo: " + f.arquivo + (f.fluxos ? " | fluxos de áudio (canais): " + f.fluxos.join(",") : "") : "") + (f.niveis_canais ? "\n    volume por canal: " + Object.entries(f.niveis_canais).map(([c, v]) => c + "=" + v).join(" ") : "")).join("\n");
    throw new Error("Não achei nenhuma trilha de áudio com fala entre as trilhas da sequência.\nO que vi em cada uma:\n" + det);
  }
  const cobertura = {};
  for (const f of r.faixas) cobertura[f.trilha] = f.cobertura;
  const resumo = r.faixas.filter((f) => f.tipo !== "vazia").map((f) => rot(f.trilha) + ": " + f.tipo).join(", ");
  if (r.modo === "voz_unica") {
    AUTO = { vozUnica: true, trilha: r.escolha.trilha };
    lembrarAudio(sigAudio, AUTO);
    mostrar("Áudio escolhido: " + rot(r.escolha.trilha) + " (trilha única).\nTrilhas analisadas: " + resumo);
    return;
  }
  const mapa = Object.assign({}, r.escolha);
  if (!r.confiavel) {
    const livres = r.mics.slice();
    let usouMaster = false;
    for (const p of alvo) {
      if (livres.length === 1) { mapa[p.nome] = livres[0]; break; }
      const palpite = r.escolha[p.nome];
      const escolhido = await new Promise((resolve) => {
        const botoes = livres.map((tr) => ({
          rotulo: (tr === palpite ? "★ " : "") + rot(tr) + " (fala " + Math.round((cobertura[tr] || 0) * 100) + "% do tempo)",
          cor: "azul", acao: () => resolve(tr),
        }));
        if (r.master !== null) botoes.push({ rotulo: "Usar a trilha master (" + rot(r.master) + "), todos juntos", cor: "verde", acao: () => resolve(-1) });
        popup("Qual é o microfone de " + p.nome + "?",
          "Não tive certeza de qual trilha é de cada pessoa. A estrela marca o meu palpite." + (r.master !== null ? " Se preferir, use a trilha master (todas as vozes misturadas); aí eu separo as vozes sozinho." : ""),
          botoes);
      });
      if (escolhido === -1) { usouMaster = true; break; }
      mapa[p.nome] = escolhido;
      livres.splice(livres.indexOf(escolhido), 1);
    }
    if (usouMaster) {
      AUTO = { vozUnica: true, trilha: r.master };
      lembrarAudio(sigAudio, AUTO);
      mostrar("Áudio escolhido: " + rot(r.master) + " (master).");
      return;
    }
  }
  AUTO = { mapa };
  lembrarAudio(sigAudio, AUTO);
  mostrar("Microfones escolhidos: " + Object.entries(mapa).map(([n, tr]) => n + " = " + rot(tr)).join(", ") + "\nTrilhas analisadas: " + resumo);
}

// Trilha única: separa as vozes sozinho; se não tiver certeza de quem é quem, pergunta.
async function resolverVozes(ppro, sequencia, wav, cameras, recorte) {
  const pess = PODCAST.pessoas.map((p) => ({ nome: p.nome, camera: p.camera }));
  mostrar("Separando as vozes da trilha única...\n(pode levar um minuto; não mexa no Premiere)");
  const r = await chamar("/vozes", { path: wav, canal: PODCAST.pessoas[0].canal, recorte, cameras, pessoas: pess, n: pess.length });
  if (!LISTA_CONFIRMADA && r.kSugerido && r.kSugerido > pess.length) {
    if (await perguntarPessoasFaltando(r.kSugerido, pess.length, "vozes diferentes")) throw PARAR_FLUXO;
  }
  const mapa = Object.assign({}, r.mapa);
  if (!r.confiavel) {
    const livres = pess.map((p) => p.nome);
    const voces = Object.keys(r.mapa).sort((a, b) => Number(a) - Number(b));
    for (let k = 0; k < voces.length; k++) {
      const v = voces[k];
      const palpite = r.mapa[v];
      if (livres.length === 1) { mapa[v] = livres[0]; break; }
      const amostras = (r.amostras[v] || [0]);
      let ia = 0;
      const escolhido = await new Promise((resolve) => {
        const botoes = [{
          rotulo: "Ir ao trecho desta voz (" + amostras.length + " exemplos; clique de novo para o próximo)", fica: true,
          acao: async () => {
            try {
              const tt = await ppro.TickTime.createWithSeconds(amostras[ia % amostras.length]);
              ia++;
              await sequencia.setPlayerPosition(tt);
            } catch (e) { /* segue */ }
          },
        }];
        for (const nome of livres) botoes.push({ rotulo: (nome === palpite ? "★ " : "") + nome, cor: "azul", acao: () => resolve(nome) });
        popup("Quem é a Voz " + (k + 1) + "? (" + (k + 1) + " de " + voces.length + ")",
          "Não tive certeza de quem é cada voz. Clique no primeiro botão para ir até um trecho em que ela fala, escute no Premiere (barra de espaço) e escolha o nome abaixo." + (palpite ? " A estrela marca o meu palpite." : ""),
          botoes);
      });
      mapa[v] = escolhido;
      livres.splice(livres.indexOf(escolhido), 1);
    }
  }
  const cam = {};
  for (const p of pess) cam[p.nome] = p.camera;
  return r.trechos.map((t) => ({ ini: t.ini, fim: t.fim, quem: mapa[String(t.voz)], camera: cam[mapa[String(t.voz)]] || null }));
}

// --- Podcast: monta a sequência (câmeras sincronizadas + cortes) -------------
// limite = até quantos segundos da sequência nova montar (Infinity = tudo).
async function montarPodcast(limite, opcoes = {}) {
  const tinha = !!AUTO;
  try { return await montarPodcastInterno(limite, opcoes); } finally { if (!tinha) AUTO = null; }
}

async function montarPodcastInterno(limite, opcoes = {}) {
  let etapa = "começando";
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa.", true);

    etapa = "escolher o melhor áudio";
    await garantirAudio(ppro, origem);
    etapa = "ler os arquivos da sequência";
    const wav = await wavDoPodcast(ppro, origem);
    const cameras = {};
    for (const v of camerasUsadas()) cameras[v] = await caminhoDaTrilha(ppro, origem, "V", parseInt(v.slice(1), 10) - 1);

    etapa = "ver qual pedaço da sequência usar";
    const recorte = await recorteDaTrilha(ppro, origem, PODCAST.pessoas[0].trilhaAudio);
    let trechosProntos = null;
    if (PODCAST.vozUnica) {
      etapa = "separar as vozes";
      trechosProntos = await resolverVozes(ppro, origem, wav, cameras, recorte);
    }

    etapa = "calcular o plano de cortes";
    mostrar("Calculando sincronia e cortes" + ($("corrigirCam") && $("corrigirCam").value === "1" ? " e procurando tremidas nas câmeras" : "") + "...\n(pode levar alguns minutos; não mexa no Premiere)");
    const plano = await chamar("/plano_podcast", {
      path: wav, cameras,
      pessoas: PODCAST.pessoas.map((p) => ({ nome: p.nome, canal: p.canal, camera: p.camera, semImagem: !!p.semImagem })),
      geral: PODCAST.geral, apresentadores: PODCAST.apresentadores, prioridade: PODCAST.prioridade,
      minimo: lerNumero("minimo"), respiro: lerNumero("respiro"),
      duracaoMinima: lerRitmo().min, duracaoMaxima: lerRitmo().max || null,
      cortarSilencios: PODCAST.cortarSilencios,
      faixas: opcoes.faixas || null,
      trechosProntos, recorte,
      modo: "auto",
      corrigirCamera: $("corrigirCam") && $("corrigirCam").value === "1" ? ($("sensCam") ? $("sensCam").value : "media") : null,
    });
    const pecas = plano.pecas.filter((p) => p.t < limite);
    const keeps = plano.keeps.filter((k) => k.t < limite);
    if (!pecas.length) return mostrar("O plano não gerou nenhum trecho.", true);

    // equaliza o volume das vozes (gera um áudio novo; o original não é mexido)
    let eq = null;
    if ($("eqVol") && $("eqVol").value === "1") {
      etapa = "equalizar o volume das vozes";
      mostrar("Equalizando o volume das vozes...\n(pode levar um minuto; não mexa no Premiere)");
      const canais = Array.from(new Set(PODCAST.pessoas.map((p) => p.canal)));
      eq = await chamar("/equalizar", PODCAST.vozUnica
        ? { path: wav, canal: canais[0], trechos: trechosProntos, recorte }
        : { path: wav, canais, recorte });
    }
    const wavLinha = eq ? eq.arquivo : wav;
    const desloc = eq ? eq.offset : 0;

    etapa = "achar os arquivos no projeto";
    const itens = {};
    for (const [nome, caminho] of Object.entries({ ...cameras, WAV: wavLinha })) {
      let achado = await acharClipe(ppro, projeto, caminho);
      if (!achado) {
        await projeto.importFiles([caminho]);
        await dormir(1500);
        achado = await acharClipe(ppro, projeto, caminho);
      }
      if (!achado) throw new Error("não achei " + nome + " no projeto");
      itens[nome] = achado;
    }

    const hora = new Date();
    const nome = (opcoes.prefixo || "PODCAST ") + String(hora.getHours()).padStart(2, "0") + String(hora.getMinutes()).padStart(2, "0");
    let sequencia = null, editor = null;
    const fimSeq = async () => { const t = await sequencia.getEndTime(); return t && t.seconds !== undefined ? t.seconds : 0; };
    const usados = new Set();
    const avisos = [];
    const camerasOrdem = Object.keys(cameras); // V1, V2, V3

    // 1) vídeo: cada câmera fica INTEIRA na sua própria trilha (V1, V2, V3), cortada
    // nos mesmos pontos. Onde ela é a escolhida o pedaço fica ativo; nos demais fica
    // DESATIVADO (nada é apagado: dá para reativar qualquer pedaço depois).
    const corridas = {};
    for (const cam of camerasOrdem) {
      const lista = [];
      for (const p of pecas) {
        const ativo = p.camera === cam;
        const ult = lista[lista.length - 1];
        if (ult && !ativo && !ult.ativo && Math.abs(ult.b - p.a) < 1e-6) ult.b = p.b;
        else lista.push({ t: p.t, a: p.a, b: p.b, ativo });
      }
      corridas[cam] = lista;
    }
    const totalPecas = camerasOrdem.reduce((s, c) => s + corridas[c].length, 0);
    let feitas = 0;
    for (let ci = 0; ci < camerasOrdem.length; ci++) {
      const cam = camerasOrdem[ci];
      const alvo = itens[cam];
      const atraso = plano.atraso[cam].valor;
      const lista = corridas[cam];
      for (let i = 0; i < lista.length; i++) {
        const r = lista[i];
        feitas++;
        mostrar("Montando vídeo (" + cam + "): peça " + feitas + " de " + totalPecas + "\nNão mexa no Premiere.");
        etapa = "definir entrada/saída da peça " + feitas + " (" + cam + ")";
        const tIni = await ppro.TickTime.createWithSeconds(r.a + atraso);
        const tFim = await ppro.TickTime.createWithSeconds(r.b + atraso);
        await executar(projeto, "Podcast: entrada e saída", () => alvo.clip.createSetInOutPointsAction(tIni, tFim));
        usados.add(cam);
        if (!sequencia) {
          etapa = "criar a sequência nova";
          sequencia = await projeto.createSequenceFromMedia(nome, alvo.clip);
          await dormir(1000);
          editor = await ppro.SequenceEditor.getEditor(sequencia);
        } else {
          etapa = "colocar a peça " + feitas + " (" + cam + ") na timeline";
          let t;
          if (ci === 0) t = await sequencia.getEndTime();
          else t = await ppro.TickTime.createWithSeconds(r.t);
          // trilha de vídeo ci e trilha de áudio ci (o áudio da câmera vai junto)
          await executar(projeto, "Podcast: colocar peça", () => editor.createOverwriteItemAction(alvo.item, t, ci, ci));
        }
      }
      // confere as trilhas e desativa os pedaços em que esta câmera não é a escolhida
      etapa = "desativar os pedaços não usados de " + cam;
      const nV = await sequencia.getVideoTrackCount();
      if (nV <= ci) { avisos.push(cam + ": a trilha V" + (ci + 1) + " não foi criada"); continue; }
      const q = await (await sequencia.getVideoTrack(ci)).getTrackItems(1, false);
      if (q.length !== lista.length) avisos.push(cam + ": esperava " + lista.length + " pedaços, achei " + q.length);
      let desvio = 0;
      const alvos = [];
      for (let i = 0; i < Math.min(q.length, lista.length); i++) {
        try {
          const s = await q[i].getStartTime();
          desvio = Math.max(desvio, Math.abs(s.seconds - lista[i].t));
        } catch (e) { /* sem leitura */ }
        if (!lista[i].ativo) alvos.push(q[i]);
      }
      if (desvio > 0.1) avisos.push(cam + ": posição fora do esperado em até " + desvio.toFixed(2) + " s");
      for (let k = 0; k < alvos.length; k += 25) {
        const lote = alvos.slice(k, k + 25);
        projeto.lockedAccess(() => {
          projeto.executeTransaction((composto) => {
            for (const it of lote) composto.addAction(it.createSetDisabledAction(true));
          }, "Podcast: desativar pedaços");
        });
        await dormir(500);
      }
    }

    // 2) áudio dos microfones (WAV), contínuo por baixo dos cortes de câmera.
    // Fica depois das trilhas de áudio das câmeras (A1..A3): Canal 1 = A4, Canal 2 = A5...
    const primeiraTrilhaWav = camerasOrdem.length;
    for (let i = 0; i < keeps.length; i++) {
      const k = keeps[i];
      mostrar("Montando áudio: trecho " + (i + 1) + " de " + keeps.length + "\nNão mexa no Premiere.");
      etapa = "colocar o áudio do trecho " + (i + 1);
      const tIni = await ppro.TickTime.createWithSeconds(Math.max(0, k.a - desloc));
      const tFim = await ppro.TickTime.createWithSeconds(Math.max(0, k.b - desloc));
      await executar(projeto, "Podcast: entrada e saída (áudio)", () => itens.WAV.clip.createSetInOutPointsAction(tIni, tFim));
      const tPos = await ppro.TickTime.createWithSeconds(k.t);
      await executar(projeto, "Podcast: colocar áudio", () => editor.createOverwriteItemAction(itens.WAV.item, tPos, 0, primeiraTrilhaWav));
    }

    etapa = "limpar entradas e saídas";
    for (const c of usados) await executar(projeto, "Podcast: limpar", () => itens[c].clip.createClearInOutPointsAction());
    await executar(projeto, "Podcast: limpar", () => itens.WAV.clip.createClearInOutPointsAction());

    // silencia o que não é microfone de pessoa: áudio ambiente das câmeras (A1..A3) e
    // canais sem uso do gravador. Nada é apagado: basta desmarcar o "M" para ouvir.
    etapa = "silenciar as trilhas que não são microfones";
    let silenciadas = 0, falhaMute = "";
    try {
      const vivos = new Set(PODCAST.pessoas.map((p) => primeiraTrilhaWav + (eq ? eq.mapa[String(p.canal)] : p.canal)));
      const total = await sequencia.getAudioTrackCount();
      for (let i = 0; i < total; i++) {
        if (vivos.has(i)) continue;
        const tr = await sequencia.getAudioTrack(i);
        await tr.setMute(true);
        silenciadas++;
      }
    } catch (e) { avisos.push("não consegui silenciar as trilhas que não são microfone: " + (e && e.message ? e.message : e)); }

    // tapa sozinho os buracos (trechos sem nenhuma câmera ligada, que aparecem pretos)
    try {
      etapa = "tapar buracos de câmera";
      const rb = await corrigirBuracosSeq(ppro, projeto, sequencia);
      falhaMute += "\nBuracos de câmera: " + (rb.n ? rb.texto : "nenhum");
    } catch (e) { avisos.push("não consegui tapar os trechos pretos (use o botão Corrigir frames pretos): " + (e && e.message ? e.message : e)); }

    // resumo do que ficou na sequência
    const linhas = [];
    const nV = await sequencia.getVideoTrackCount();
    const nA = await sequencia.getAudioTrackCount();
    for (let i = 0; i < nV; i++) { const q = await (await sequencia.getVideoTrack(i)).getTrackItems(1, false); linhas.push("V" + (i + 1) + ": " + q.length + " clipe(s)"); }
    for (let i = 0; i < nA; i++) { const q = await (await sequencia.getAudioTrack(i)).getTrackItems(1, false); linhas.push("A" + (i + 1) + ": " + q.length + " clipe(s)"); }
    const atrasos = Object.entries(plano.atraso).map(([c, v]) => c + " " + v.valor.toFixed(3) + "s").join(" | ");
    mostrarPronto("Pronto! A sequência \"" + nome + "\" está no painel Projeto.", avisos,
      totalPecas + " peças de vídeo (" + camerasUsadas().length + " câmeras), " + keeps.length + " trecho(s) de áudio, " + (await fimSeq()).toFixed(1) + " s (áudio original: " + plano.duracao.toFixed(1) + " s; com imagem em todas as câmeras de " + plano.faixaComImagem[0].toFixed(1) + " a " + plano.faixaComImagem[1].toFixed(1) + " s).\n" +
      "Atraso das câmeras: " + atrasos + (recorte ? "\nTrecho usado: " + recorte[0].toFixed(1) + " a " + recorte[1].toFixed(1) + " s do material" : "") + (plano.trocasPorDefeito && $("corrigirCam") && $("corrigirCam").value === "1" ? "\nCorreção de câmera: " + (plano.trocasPorDefeito.length ? plano.trocasPorDefeito.length + " troca(s) por tremida/movimento brusco: " + plano.trocasPorDefeito.slice(0, 6).map((x) => { const s = Math.max(0, x.a - (recorte ? recorte[0] : 0)); return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0") + " " + x.de + "→" + x.para; }).join(", ") + (plano.trocasPorDefeito.length > 6 ? "..." : "") : "nenhum defeito encontrado") : "") + (eq ? "\nVolume equalizado (ajuste em dB): " + Object.entries(eq.ganhos).map(([k, v]) => k + " " + (v > 0 ? "+" : "") + v).join(", ") : "") + "\nTrilhas silenciadas: " + silenciadas + falhaMute + "\n" + linhas.join("\n"));
    return true;
  } catch (e) {
    if (e === PARAR_FLUXO) mostrar(e.message); else mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}

// ---- Pop-up simples dentro do painel (aparece no topo da aba Podcast) ----
let POPUP_INFO = false;
function popup(titulo, texto, botoes, info) {
  POPUP_INFO = !!info;
  $("popTitulo").textContent = titulo;
  $("popTexto").textContent = texto;
  const area = $("popBotoes");
  while (area.firstChild) area.removeChild(area.firstChild);
  for (const b of botoes) {
    const d = document.createElement("div");
    d.className = "pb " + (b.cor || "");
    d.textContent = b.rotulo;
    d.addEventListener("click", () => { if (!b.fica) $("popup").style.display = "none"; if (b.acao) b.acao(); });
    area.appendChild(d);
  }
  $("popup").style.display = "block";
  if (!info) { try { mostrar("Preciso da sua resposta: veja a pergunta aqui em cima ↑"); } catch (e) { /* segue */ } }
  rolarPara(0);
}

let AJUSTE_PEDIDO = false; // true quando o painel abriu esta seção no meio de uma montagem
function abrirParticipantes() {
  AJUSTE_PEDIDO = true;
  abrirPasso(1);
  $("btnPasso1").textContent = "Pronto, montar o podcast";
  rolarPara(0);
}

// ---- Podcast em passos: um aberto por vez; os já vistos fecham com um ✓ e um resumo
let PASSO = 1, LONGE = 1; // aberto agora; o mais adiante a que a pessoa já chegou
function abrirPasso(n) {
  PASSO = n; LONGE = Math.max(LONGE, n);
  $("fimPodcast").style.display = "none"; $("passos").style.display = "block";
  $("btnPasso1").textContent = "Pronto, próximo";
  const nomes = lerPessoas().pessoas.map((p) => p.nome);
  const ritmo = document.querySelector('#passo2 [data-v="' + $("pRitmo").value + '"] .rnome');
  const resumo = { 1: nomes.length > 1 ? nomes.slice(0, -1).join(", ") + " e " + nomes[nomes.length - 1] : nomes.join(""), 2: ritmo ? ritmo.textContent : "", 3: "" };
  for (const k of [1, 2, 3]) {
    const aberto = k === n, feito = !aberto && k < LONGE;
    $("passo" + k).className = "passo_ " + (aberto ? "aberto" : feito ? "feito" : "depois");
    $("passoN" + k).textContent = feito ? "✓" : String(k);
    $("passoR" + k).textContent = feito ? resumo[k] : "";
    $("passoM" + k).style.display = feito ? "block" : "none";
    $("passoC" + k).style.display = aberto ? "block" : "none";
  }
}
for (const k of [1, 2, 3]) $("passoT" + k).addEventListener("click", () => { if (k !== PASSO) { AJUSTE_PEDIDO = false; abrirPasso(k); } });
$("btnPasso1").addEventListener("click", () => {
  if (!LINHAS.ap.length) return mostrar("Falta dizer quem apresenta: arraste um rosto até Apresentadores, ou clique nele.", true);
  for (const l of todasLinhas()) l.marca = l.marca || "1"; // a pessoa viu e confirmou
  guardarPessoas();
  LISTA_CONFIRMADA = true;
  const montar = AJUSTE_PEDIDO; // aberto no meio de uma montagem: monta de novo já com os ajustes
  AJUSTE_PEDIDO = false;
  abrirPasso(montar || LONGE > 2 ? 3 : 2);
  rolarPara(0);
  if (montar) semPressa(fluxoPodcastCompleto);
});
$("btnPasso2").addEventListener("click", () => { abrirPasso(3); rolarPara(0); });
$("menuPodOp").addEventListener("click", () => {
  const abrir = $("corpoPodOp").style.display === "none";
  $("corpoPodOp").style.display = abrir ? "block" : "none";
  $("setaPodOp").textContent = abrir ? "▾" : "▸";
});

// ---- pedaço da sequência: In/Out marcados ou clipes selecionados (null = nada marcado)
let TRECHO_POD = null; // null = o que estiver marcado; "seq" ou "inout" quando a pessoa escolhe no botão
async function trechoMarcado(seq, soMostrar) {
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  try {
    const fim = await sec(() => seq.getEndTime());
    const pin = await sec(() => seq.getInPoint()), pout = await sec(() => seq.getOutPoint());
    if (pout > pin + 0.5 && (pin > 0.01 || pout < fim - 0.01)) return { a: pin, b: pout, texto: "entre os pontos In e Out" };
    const sel = await seq.getSelection();
    const its = sel ? await sel.getTrackItems() : [];
    if (!its || !its.length) return null;
    const texto = its.length === 1 ? "só no clipe selecionado" : "só nos " + its.length + " clipes selecionados";
    if (soMostrar && its.length > 40) return { texto }; // ler o tempo de muitos clipes a toda hora pesaria no Premiere
    let a = Infinity, b = -Infinity;
    for (const it of its) { a = Math.min(a, await sec(() => it.getStartTime())); b = Math.max(b, await sec(() => it.getEndTime())); }
    return b > a + 0.5 ? { a, b, texto } : null;
  } catch (e) { return null; }
}
function pintarTrecho(r) {
  const pedaco = TRECHO_POD ? TRECHO_POD === "inout" : !!r;
  marcarChip("podTrecho", pedaco ? "inout" : "seq");
  const m = (t) => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0");
  $("podTrechoInfo").textContent = !pedaco ? "" : !r ? "Marque o pedaço na timeline: tecla I no começo e tecla O no fim. Ou selecione os clipes."
    : "Vou cortar " + r.texto + (r.b !== undefined ? " (de " + m(r.a) + " até " + m(r.b) + ")." : ".");
}
document.querySelectorAll("#podTrecho .chip").forEach((c) => c.addEventListener("click", () => { TRECHO_POD = c.getAttribute("data-v"); pintarTrecho(ULTIMO_TRECHO); }));
const mudouOnde = () => { $("podTrechoCaixa").style.display = $("pOnde").value === "brutos" ? "none" : "block"; }; // do zero, usa sempre os arquivos inteiros
$("pOnde").addEventListener("change", mudouOnde); setTimeout(mudouOnde, 0);

// ---- olha a sequência aberta enquanto a aba Podcast está na tela: nome, pedaço marcado e foto das câmeras
let SEQ_VISTA = "", FOTOS_DE = "", OLHANDO = false, ULTIMO_TRECHO = null;
async function procurarPessoas(ppro, seq, id) {
  const nV = await seq.getVideoTrackCount(), cameras = {};
  const s = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  if (!ROSTOS.length) { PROCURA = "procurando"; pintarPessoas(); }
  try {
    for (let i = 0; i < Math.min(nV, 4); i++) {
      const todos = await (await seq.getVideoTrack(i)).getTrackItems(1, false), clipes = [];
      for (let k = 0; k < todos.length; k += Math.ceil(todos.length / 40)) clipes.push([todos[k], await s(() => todos[k].getEndTime()) - await s(() => todos[k].getStartTime())]);
      const total = clipes.reduce((a, q) => a + q[1], 0), pontos = [];
      for (const f of [0.1, 0.3, 0.5, 0.7, 0.9]) { // cinco momentos espalhados pela trilha inteira
        let falta = total * f, k = 0;
        while (k < clipes.length - 1 && falta > clipes[k][1]) falta -= clipes[k++][1];
        try { pontos.push([await (await ppro.ClipProjectItem.cast(await clipes[k][0].getProjectItem())).getMediaFilePath(), await s(() => clipes[k][0].getInPoint()) + falta]); } catch (e) { /* título ou gráfico: não tem vídeo */ }
      }
      if (pontos.length) cameras["V" + (i + 1)] = pontos;
    }
    const r = await falar(SERVICO + "/pessoas_cameras", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cameras }) });
    const d = await r.json();
    if (ocupado) FOTOS_DE = ""; // montando: não troca as pessoas no meio, olha de novo depois
    else if (id === SEQ_VISTA && d.pessoas) receberPessoas(d, id);
  } finally {
    if (id === SEQ_VISTA && PROCURA === "procurando") { PROCURA = ""; pintarPessoas(); }
  }
}
async function olharSequencia() {
  if (ocupado || OLHANDO || !$("Podcast").className.includes("visivel")) return;
  OLHANDO = true;
  try {
    let ppro = null, seq = null;
    try { ppro = require("premierepro"); const p = await ppro.Project.getActiveProject(); seq = p ? await p.getActiveSequence() : null; } catch (e) { seq = null; }
    $("seqAberta").className = seq ? "seq" : "seq falta";
    $("seqRotulo").textContent = seq ? "Sequência aberta" : "Nenhuma sequência aberta";
    $("seqNome").textContent = seq ? seq.name : "Abra a sequência do podcast na timeline";
    const id = seq ? String(seq.guid) : "";
    if (id !== SEQ_VISTA) {
      SEQ_VISTA = id; FOTOS_DE = ""; FOTOS = {}; CAMERAS = {}; ROSTOS = []; PROCURA = ""; TRECHO_POD = null;
      for (const l of todasLinhas()) l.rosto = null;
      pintarPessoas();
    }
    if (seq && FOTOS_DE !== id) { FOTOS_DE = id; procurarPessoas(ppro, seq, id).catch(() => { /* segue sem fotos */ }); }
    ULTIMO_TRECHO = seq ? await trechoMarcado(seq, true) : null;
    pintarTrecho(ULTIMO_TRECHO);
  } finally { OLHANDO = false; }
}
setInterval(olharSequencia, 2500);
$("abaPodcast").addEventListener("click", () => {
  if (!ocupado) abrirPasso(PASSO); // sai da tela "Podcast montado!"
  FOTOS_DE = ""; setTimeout(olharSequencia, 0); // confere as fotos de novo: a pessoa pode ter trocado os vídeos
});

// ---- tela "Podcast montado!"
let ORIGEM_POD = null; // sequência de onde saiu a última montagem
function mostrarFim(texto) {
  $("fimTexto").textContent = texto;
  $("passos").style.display = "none"; $("fimPodcast").style.display = "block";
  rolarPara(0);
}
document.querySelectorAll("#fimPodcast [data-ir]").forEach((b) => b.addEventListener("click", () => $("aba" + b.getAttribute("data-ir")).click()));
$("btnMudarCortes").addEventListener("click", async () => {
  abrirPasso(2);
  try { // volta para a original: refazer em cima da cópia já cortada daria corte em cima de corte
    const p = await require("premierepro").Project.getActiveProject();
    const s = (await p.getSequences()).find((x) => String(x.guid) === ORIGEM_POD);
    if (!s) throw new Error("sumiu");
    await p.openSequence(s); await p.setActiveSequence(s);
    mostrar("Voltei para a sequência original. Escolha o ritmo e monte de novo.");
  } catch (e) { mostrar("Abra a sequência original na timeline e monte de novo.", true); }
});

// Confere pelo som se as câmeras e o gravador estão alinhados na sequência aberta. Se não estiverem,
// alinha numa CÓPIA e a deixa aberta. Devolve {texto, seq}: seq = a cópia alinhada, ou null se não mexeu.
async function acertarSincronia(ppro, projeto, origem, wav, caminhos) {
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  const chave = (c) => String(c || "").toLowerCase().replace(/\\/g, "/");
  const cams = Array.from(new Set(caminhos.map(chave))).filter((c) => c !== chave(wav));
  if (!cams.length) return { texto: "", seq: null };
  const outros = cams.map((c) => caminhos.find((x) => chave(x) === c));
  const r = await chamar("/sincronia_segura", { path: wav, outros, canal: PODCAST.pessoas[0].canal });
  const falhou = r.resultados.findIndex((x) => x.inicio === null);
  if (falhou >= 0) return { texto: "Não consegui conferir a sincronia de " + outros[falhou].split(/[\\/]/).pop() + " pelo som: usei a que já está na sua sequência.", seq: null };

  let fps = 30;
  try { const tb = Number(await origem.getTimebase()); if (tb > 1e6) fps = 254016000000 / tb; } catch (e) { /* usa 30 */ }
  const quadro = 1 / fps, q = (t) => Math.round(t * fps) / fps;
  const ler = async (seq) => { // todos os clipes, com o instante em que o arquivo começaria na timeline (zero)
    const l = [];
    for (const [nt, pega] of [[await seq.getVideoTrackCount(), (i) => seq.getVideoTrack(i)], [await seq.getAudioTrackCount(), (i) => seq.getAudioTrack(i)]]) {
      for (let i = 0; i < nt; i++) {
        const its = (await (await pega(i)).getTrackItems(1, false)).filter(Boolean);
        for (const it of its) {
          let arq = "";
          try { arq = chave(await (await ppro.ClipProjectItem.cast(await it.getProjectItem())).getMediaFilePath()); } catch (e) { /* título, ajuste */ }
          const ini = await sec(() => it.getStartTime()), entrada = await sec(() => it.getInPoint());
          l.push({ it, arq, ini, entrada, zero: ini - entrada, sozinho: its.length === 1 });
        }
      }
    }
    return l;
  };
  const itens = await ler(origem);
  // onde cada arquivo deveria começar: a primeira câmera fica onde está
  const alvo = {};
  const base = itens.find((x) => x.arq === cams[0]);
  if (!base) return { texto: "", seq: null };
  const zeroWav = base.zero + r.resultados[0].inicio;
  alvo[chave(wav)] = zeroWav;
  cams.forEach((c, i) => { alvo[c] = zeroWav - r.resultados[i].inicio; });
  const maior = Math.max(...itens.filter((x) => alvo[x.arq] !== undefined).map((x) => Math.abs(x.zero - alvo[x.arq])));
  if (maior < 0.08) return { texto: "As câmeras e o áudio já estavam sincronizados.", seq: null };
  if (itens.some((x) => alvo[x.arq] === undefined || !x.sozinho)) {
    return { texto: "Atenção: o som mostra uma diferença de " + maior.toFixed(2) + " s entre as câmeras e o áudio, e a sequência já está editada. Não mexi na sincronia: confira antes de usar.", seq: null };
  }
  const menor = Math.min(...itens.map((x) => alvo[x.arq] + x.entrada));
  if (menor < 0) for (const k of Object.keys(alvo)) alvo[k] -= menor;

  mostrar("O áudio e as câmeras estavam fora de sincronia. Acertando numa cópia...\n(não mexa no Premiere)");
  const antes = new Set((await projeto.getSequences()).map((s) => String(s.guid)));
  const nome = origem.name + " - sincronizada";
  await executar(projeto, "Sincronia: copiar sequência", () => origem.createCloneAction());
  let copia = null;
  for (let i = 0; i < 20 && !copia; i++) { await dormir(300); copia = (await projeto.getSequences()).find((s) => !antes.has(String(s.guid))) || null; }
  if (!copia) throw new Error("a cópia da sequência não apareceu");
  const guid = String(copia.guid);
  const atual = async () => (await projeto.getSequences()).find((s) => String(s.guid) === guid);
  try {
    await dormir(1500);
    for (let n = 0; n < itens.length; n++) { // relê a cada passo: mover o vídeo pode levar junto o áudio dele
      const x = (await ler(await atual())).find((y) => Math.abs(y.ini - q(alvo[y.arq] + y.entrada)) > quadro / 2);
      if (!x) break;
      const d = ppro.TickTime.createWithSeconds(q(alvo[x.arq] + x.entrada) - x.ini);
      await executar(projeto, "Sincronia: alinhar", () => x.it.createMoveAction(d));
    }
    const fim = await ler(await atual());
    if (fim.length !== itens.length || fim.some((y) => Math.abs(y.ini - q(alvo[y.arq] + y.entrada)) > quadro)) throw new Error("os clipes não ficaram no lugar certo");
    const pi = await (await atual()).getProjectItem();
    await executar(projeto, "Sincronia: nome", () => pi.createSetNameAction(nome));
    await projeto.openSequence(await atual());
    await projeto.setActiveSequence(await atual());
    await dormir(500);
    if (String((await projeto.getActiveSequence()).guid) !== guid) throw new Error("a cópia sincronizada não abriu");
  } catch (e) {
    try { await projeto.deleteSequence(await atual()); } catch (x) { /* sobra uma cópia; a original não foi mexida */ }
    throw e;
  }
  return { texto: "O áudio e as câmeras estavam fora de sincronia (até " + maior.toFixed(1) + " s). Acertei na cópia \"" + nome + "\"; a sua original não mudou.", seq: await atual() };
}

// Botão "Montar podcast completo": 1) sincroniza, 2) corta as câmeras, 3) oferece refinar.
async function fluxoPodcastCompleto() {
  let etapa = "começando";
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return popup("Nenhuma sequência aberta", "Abra a sequência com as câmeras e o áudio dos microfones e clique de novo.", [{ rotulo: "Entendi" }], true);

    // ajusta sozinho as caixas ao que a sequência tem (sem perguntar)
    const ajustou = await ajustarAoSequencia(origem);
    if (ajustou) mostrar(ajustou);

    // sem câmeras para cortar? avisa antes de gastar tempo
    etapa = "conferir as câmeras";
    const cams = camerasUsadas();
    if (cams.length < 2) {
      return popup("Não há câmeras para cortar",
        "Só uma câmera foi escolhida (" + cams.join(", ") + "), então não existe troca de câmera a fazer. Em \"Quem aparece?\", escolha um vídeo diferente para cada pessoa.",
        [{ rotulo: "Abrir participantes e apresentador", cor: "azul", acao: abrirParticipantes }, { rotulo: "Fechar" }], true);
    }

    if (TRECHO_POD === "inout" && $("pOnde").value !== "brutos" && !(await trechoMarcado(origem))) {
      return mostrar("Marque antes o pedaço na timeline: tecla I no começo e tecla O no fim. Ou escolha Vídeo todo.", true);
    }
    ORIGEM_POD = String(origem.guid);

    // PASSO 1: sincronia
    etapa = "conferir a sincronia";
    mostrar("Passo 1 de 2: conferindo a sincronia das câmeras com o áudio...\n(uns 20 segundos; não mexa no Premiere)");
    let wav;
    try {
      AUTO = null;
      await garantirAudio(ppro, origem);
      wav = await wavDoPodcast(ppro, origem);
    } catch (e) {
      const m = String(e && e.message ? e.message : e);
      if (m.indexOf("não tem as trilhas") >= 0) {
        let nome = "", nV = 0, nA = 0;
        try { nome = origem.name || ""; nV = await origem.getVideoTrackCount(); nA = await origem.getAudioTrackCount(); } catch (x) { /* segue */ }
        mostrar("Parei: a sequência aberta não bate com as trilhas escolhidas.");
        return popup("A sequência aberta não bate com as trilhas escolhidas",
          "A sequência ativa" + (nome ? " (" + nome + ")" : "") + " tem " + nV + " trilha(s) de vídeo e " + nA + " de áudio, mas as caixas pedem: " + m.split("trilhas:")[1].split(".")[0].trim() + ". Abra a sequência original do podcast (a que tem as câmeras e os microfones) ou ajuste as câmeras em \"Quem aparece?\" e os microfones em Mais opções.",
          [{ rotulo: "Ajustar participantes e apresentador", cor: "azul", acao: abrirParticipantes }, { rotulo: "Fechar" }], true);
      }
      throw e;
    }
    const naSequencia = ($("pOnde") && $("pOnde").value) !== "brutos";
    const caminhos = [];
    for (const v of cams) caminhos.push(await caminhoDaTrilha(ppro, origem, "V", parseInt(v.slice(1), 10) - 1));
    let acerto = { texto: "", seq: null };
    if (naSequencia) {
      etapa = "acertar a sincronia";
      acerto = await acertarSincronia(ppro, projeto, origem, wav, caminhos);
      if (acerto.seq) ORIGEM_POD = String(acerto.seq.guid); // mudar os cortes volta para a já sincronizada
    }
    const sync = naSequencia ? { resultados: cams.map(() => ({ deslocamento: 0 })) } : await chamar("/sync", { path: wav, outros: caminhos });
    const desvios = sync.resultados.map((r) => Math.abs(r.deslocamento));
    const jaSincronizado = desvios.every((d) => d < 0.05);
    const resumoSync = naSequencia ? acerto.texto
      : jaSincronizado
      ? "Os materiais já estavam sincronizados; fui direto para os cortes."
      : "Acertei a sincronia das câmeras na sequência nova.";

    // PASSO 2: cortes automáticos de câmera (já considera a sincronia)
    etapa = "cortar as câmeras";
    mostrar(resumoSync + "\nPasso 2 de 2: cortando as câmeras automaticamente...");
    const ok = naSequencia ? await montarNaSequencia({ sincronizada: !!acerto.seq }) : await montarPodcast(Infinity);
    if (!ok) return;

    mostrarFim(naSequencia ? ("A sequência nova já está aberta na timeline. " + acerto.texto).trim() : resumoSync + " A sequência nova está no painel Projeto: dê dois cliques nela para abrir.");
  } catch (e) {
    if (e === PARAR_FLUXO) mostrar(e.message); else mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  } finally {
    AUTO = null;
  }
}
$("btnPodcastTudo").addEventListener("click", () => semPressa(fluxoPodcastCompleto));


// --- Legendas estilizadas: funciona em QUALQUER sequência ---------------------------
// Acha o áudio da fala (qualquer trilha), transcreve só o trecho pedido e coloca os
// templates numa trilha de vídeo livre (acima de tudo), sem mexer no resto da timeline.
const legendar = (modo) => () => semPressa(async () => {
  let etapa = "começando";
  const lerTempo = (txt, padrao) => {
    const t = String(txt || "").trim().replace(",", ".");
    if (!t) return padrao;
    const p = t.split(":").map(Number);
    if (p.some((x) => !isFinite(x))) return NaN;
    return p.length === 1 ? p[0] : p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + p[2];
  };
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  const ESTILO = ($("estEstilo") && $("estEstilo").value) || "Editorial dourado";
  const AJUSTE = parseFloat(String(($("estAjuste") && $("estAjuste").value) || "0").replace(",", "."));
  const ESCOLHA_AUDIO = ($("estAudio") && $("estAudio").value) || "auto";
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) return mostrar("Nenhuma sequência ativa. Clique na sequência na timeline.", true);
    const fimSeq = await sec(() => seq.getEndTime());
    if (!(fimSeq > 0)) return mostrar("A sequência está vazia.", true);
    let INICIO = 0, FIM = fimSeq;
    if (modo === "inout") {
      let pin = 0, pout = 0;
      try { pin = await sec(() => seq.getInPoint()); pout = await sec(() => seq.getOutPoint()); } catch (e) { pin = 0; pout = 0; }
      INICIO = Math.max(0, pin);
      FIM = Math.min(pout, fimSeq);
      if (!(FIM > INICIO + 0.5)) return mostrar("Marque o trecho na timeline: ponha o cursor no começo e aperte I, depois no fim e aperte O. Depois clique de novo em LEGENDAR IN/OUT.", true);
    }

    // ---- quais trilhas têm clipes (para achar o áudio da fala e uma trilha de vídeo livre)
    etapa = "ler as trilhas da sequência";
    const nV = await seq.getVideoTrackCount();
    const nA = await seq.getAudioTrackCount();
    const lerTrilha = async (tipo, i) => {
      const tr = tipo === "V" ? await seq.getVideoTrack(i) : await seq.getAudioTrack(i);
      const itens = await tr.getTrackItems(1, false);
      const lista = [];
      for (const it of itens) {
        let des = false;
        try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
        lista.push({ it, ini: await sec(() => it.getStartTime()), fim: await sec(() => it.getEndTime()), des });
      }
      return lista;
    };
    const sobrepoe = (c) => c.fim > INICIO + 0.05 && c.ini < FIM - 0.05;

    const audio = [];
    for (let i = 0; i < nA; i++) audio.push(await lerTrilha("A", i));
    const video = [];
    for (let i = 0; i < nV; i++) video.push(await lerTrilha("V", i));

    // trilha de áudio da fala
    let ia = -1;
    if (ESCOLHA_AUDIO !== "auto") ia = parseInt(ESCOLHA_AUDIO, 10);
    else for (let i = 0; i < nA; i++) if (audio[i].some((c) => !c.des && sobrepoe(c))) { ia = i; break; }
    if (ia < 0 || ia >= nA || !audio[ia].some((c) => !c.des && sobrepoe(c))) {
      return mostrar("Não achei áudio de fala nesse trecho" + (ESCOLHA_AUDIO !== "auto" ? " na trilha A" + (ia + 1) : "") +
        ".\nConfira a trilha de áudio da fala.", true);
    }
    const clipesFala = audio[ia].filter((c) => !c.des && sobrepoe(c));

    // trilha de vídeo livre (a mais alta sem nenhum clipe no trecho), nunca a V1
    let iv = -1;
    for (let i = nV - 1; i >= 1; i--) if (!video[i].some(sobrepoe)) { iv = i; break; }
    if (iv < 0) {
      return mostrar("Não há uma trilha de vídeo livre para as legendas nesse trecho.\nAdicione uma trilha de vídeo vazia (botão direito no nome das trilhas > Adicionar trilha) e tente de novo.", true);
    }

    // ---- transcreve e gera os templates, clipe por clipe
    const todas = [];
    let k = 0;
    for (const c of clipesFala) {
      k++;
      etapa = "ler o arquivo do clipe " + k;
      const pi = await c.it.getProjectItem();
      const cl = await ppro.ClipProjectItem.cast(pi);
      const arquivo = await cl.getMediaFilePath();
      if (!arquivo) throw new Error("o clipe " + k + " não tem arquivo de origem");
      const noClipe = await sec(() => c.it.getInPoint()); // ponto de entrada na fonte
      const a = Math.max(c.ini, INICIO), b = Math.min(c.fim, FIM);
      const fonteA = noClipe + (a - c.ini), fonteB = noClipe + (b - c.ini);

      etapa = "transcrever a fala (clipe " + k + " de " + clipesFala.length + ")";
      const inicioT = Date.now();
      const relogio = setInterval(() => {
        const s = Math.round((Date.now() - inicioT) / 1000);
        mostrar("Transcrevendo a fala (clipe " + k + " de " + clipesFala.length + ", áudio da trilha A" + (ia + 1) + ")...\n" +
          "Na primeira vez pode levar alguns minutos. Não feche o Premiere.\nTempo: " + Math.floor(s / 60) + " min " + (s % 60) + " s");
      }, 1000);
      let t;
      try {
        t = await chamar("/palavras_trecho", {
          path: arquivo, inicio: fonteA, fim: fonteB,
          model: "small", device: "cpu", language: "pt",
        });
      } finally { clearInterval(relogio); }
      if (!t.palavras) continue; // sem fala neste pedaço

      etapa = "gerar os templates de legenda (clipe " + k + ")";
      mostrar("Gerando os templates das legendas (clipe " + k + " de " + clipesFala.length + ")...");
      let r;
      try {
        r = await chamar("/legendas_estilizadas", {
          path: arquivo, cache: t.cache, inicio: fonteA, fim: fonteB, modo: "blocos",
          estilo: ESTILO, enxuto: true, semente: 7, prefixo: "c" + k + "_", dicionario: lerDicionario(),
        });
      } catch (e) {
        if (/Não há falas/.test(String(e && e.message))) continue;
        throw e;
      }
      for (const l of r.legendas) {
        const ini = c.ini + (l.ini - noClipe);
        const fim = Math.min(c.ini + (l.fim - noClipe), c.fim);
        if (ini >= INICIO - 0.01 && ini < FIM) {
          const aj = (isFinite(AJUSTE) ? AJUSTE : 0);
          const ini2 = Math.max(0, ini + aj);
          todas.push({ ...l, seqIni: ini2, seqFim: Math.min(fim + aj, c.fim) });
        }
      }
    }
    if (!todas.length) return mostrar("Não encontrei falas nesse trecho. Confira a trilha de áudio da fala.", true);
    todas.sort((x, y) => x.seqIni - y.seqIni);

    // ---- estilos Criativo: o programa desenha TODAS as legendas num único vídeo transparente
    if (todas.every((l) => l.tipo === "overlay")) {
      if (($("legRevisar") && $("legRevisar").value) !== "0") {
        etapa = "revisar o texto";
        const ok = await revisarLegendas(todas);
        if (!ok) return mostrar("Legendas canceladas. Nada foi criado.");
      }
      etapa = "desenhar as legendas";
      const base = todas[0].seqIni;
      let LARG = 1920, ALT = 1080, FPS = 30;
      try { const fs = await seq.getFrameSize(); if (fs && fs.width > 0) { LARG = fs.width; ALT = fs.height; } } catch (e) { /* usa 1920x1080 */ }
      mostrar("Desenhando " + todas.length + " legendas (" + ESTILO + ") num vídeo transparente...\n" +
        "Isso pode levar alguns minutos. Não feche o Premiere.");
      const ov = await chamar("/legendas_overlay", {
        estilo: ESTILO, w: LARG, h: ALT, fps: FPS,
        separado: true, destaque: corDestaque(),
        blocos: todas.map((l) => ({ a: l.seqIni - base, b: l.seqFim - base, texto: l.texto, t: l.tempos || null })),
      });
      etapa = "importar as legendas";
      mostrar("Colocando " + ov.itens.length + " legendas na trilha V" + (iv + 1) + "...");
      const nomeDe = (c) => c.split(/[\\/]/).pop();
      const { porNome } = await importarLegendas(ppro, projeto, ov.itens.map((x) => x.arquivo));
      const edOv = await ppro.SequenceEditor.getEditor(seq);
      let postos = 0;
      const faltaram = [];
      for (let i = 0; i < ov.itens.length; i++) {
        const x = ov.itens[i];
        const item = porNome.get(nomeDe(x.arquivo));
        if (!item) { faltaram.push(i + 1); continue; }
        etapa = "colocar a legenda " + (i + 1);
        const tOv = await ppro.TickTime.createWithSeconds(base + x.a);
        await executar(projeto, "Legenda: colocar", () => edOv.createOverwriteItemAction(item, tOv, iv, ia));
        postos++;
        if (i % 5 === 0) mostrar("Colocando legendas na timeline: " + (i + 1) + " de " + ov.itens.length + "...");
      }
      let orgTxt = "";
      try { orgTxt = textoOrganizar(await organizarLegendas(ppro, projeto, true)); } catch (e) { /* organização é opcional */ }
      mostrar("Pronto! " + postos + " legendas " + ESTILO + " na trilha V" + (iv + 1) + ". Cada legenda é um clipe: " +
        "arraste para acertar o tempo e puxe a ponta para mudar a duração.\n" +
        "Fala lida da trilha A" + (ia + 1) + ". (Para desfazer: Ctrl+Z.)" + orgTxt +
        (faltaram.length ? "\nNão importadas: " + faltaram.join(", ") : ""));
      return;
    }

    // ---- coloca na trilha livre
    etapa = "inserir as legendas";
    const editor = await ppro.SequenceEditor.getEditor(seq);
    const falhas = [];
    // trilha de áudio vazia para os modelos em projeto (eles trazem um áudio mudo junto)
    let iaLivre = -1;
    for (let i = nA - 1; i >= 0; i--) if (i !== ia && !audio[i].some(sobrepoe)) { iaLivre = i; break; }
    const inserirProjeto = async (l) => {
      const tIni = await ppro.TickTime.createWithSeconds(l.seqIni);
      if (iaLivre < 0) return "não há trilha de áudio vazia (adicione uma trilha de áudio vazia e tente de novo)";
      let ultimo = "";
      for (let tentativa = 1; tentativa <= 3; tentativa++) {
        try {
          const antes = (await (await projeto.getRootItem()).getItems()).filter((it) => it.name === l.nome).length;
          await projeto.importSequences(l.arquivo, [ppro.Guid.fromString(l.guid)]);
          let achados = [];
          for (let w = 0; w < 10; w++) {
            await dormir(500);
            achados = (await (await projeto.getRootItem()).getItems()).filter((it) => it.name === l.nome);
            if (achados.length > antes) break;
          }
          if (achados.length <= antes) throw new Error("a sequência importada não apareceu");
          await executar(projeto, "Legenda: colocar", () => editor.createOverwriteItemAction(achados[achados.length - 1], tIni, iv, iaLivre));
          return "";
        } catch (e) {
          ultimo = e && e.message ? e.message : String(e);
          await dormir(1500);
        }
      }
      return ultimo;
    };
    const inserir = async (l) => {
      if (l.tipo === "projeto") return inserirProjeto(l);
      const tIni = await ppro.TickTime.createWithSeconds(l.seqIni);
      let ultimo = "";
      for (let tentativa = 1; tentativa <= 3; tentativa++) {
        try {
          const itens = await editor.insertMogrtFromPath(l.arquivo, tIni, iv, 0);
          if (!itens || !itens.length) throw new Error("o Premiere não devolveu o clipe");
          return "";
        } catch (e) {
          ultimo = e && e.message ? e.message : String(e);
          await dormir(2000);
        }
      }
      return ultimo;
    };
    for (let i = 0; i < todas.length; i++) {
      const l = todas[i];
      mostrar("Colocando legenda " + (i + 1) + " de " + todas.length + " (" + l.estilo + ") na trilha V" + (iv + 1) + ":\n" + l.texto);
      etapa = "inserir a legenda " + (i + 1);
      const erro = await inserir(l);
      if (erro) falhas.push("legenda " + (i + 1) + " \"" + l.texto + "\": " + erro);
      await dormir(i >= todas.length - 2 ? 2500 : 1500);
    }
    // modelos em projeto: cada clipe entra com ~5 s; aparar o fim para a duração real da fala
    if (todas.some((l) => l.tipo === "projeto")) {
      etapa = "ajustar a duração dos modelos";
      mostrar("Ajustando a duração das legendas...");
      try {
        const lista = await (await seq.getVideoTrack(iv)).getTrackItems(1, false);
        for (const c of lista) {
          const ini = await sec(() => c.getStartTime()), fimC = await sec(() => c.getEndTime());
          const l = todas.find((x) => x.tipo === "projeto" && Math.abs(x.seqIni - ini) < 0.06);
          if (l && l.seqFim > ini + 0.2 && fimC > l.seqFim + 0.05) {
            const tFim = await ppro.TickTime.createWithSeconds(l.seqFim);
            await executar(projeto, "Legenda: duração", () => c.createSetEndAction(tFim));
          }
        }
      } catch (e) { falhas.push("ajuste de duração: " + (e && e.message ? e.message : e)); }
    }
    mostrar("Terminando de carregar as legendas no Premiere...");
    await dormir(8000);

    // confere o que ficou e recoloca o que sumiu (até 5 rodadas)
    let recolocadas = 0;
    const faltando = async () => {
      const lista = await (await seq.getVideoTrack(iv)).getTrackItems(1, false);
      const ini = [];
      for (const c of lista) ini.push(await sec(() => c.getStartTime()));
      return todas.filter((l) => !ini.some((x) => Math.abs(x - l.seqIni) < 0.06));
    };
    for (let rodada = 1; rodada <= 5; rodada++) {
      etapa = "conferir as legendas (rodada " + rodada + ")";
      const falta = await faltando();
      if (!falta.length) break;
      mostrar("Rodada " + rodada + ": recolocando " + falta.length + " legenda(s) que sumiram...");
      for (const l of falta) { await inserir(l); recolocadas++; await dormir(1200); }
      await dormir(3000);
    }
    const finais = await (await seq.getVideoTrack(iv)).getTrackItems(1, false);
    mostrar("Pronto! " + finais.length + " legendas na trilha V" + (iv + 1) + " da sequência " + seq.name + ".\n" +
      "Fala lida da trilha A" + (ia + 1) + ", de " + Math.floor(INICIO / 60) + ":" + String(Math.floor(INICIO % 60)).padStart(2, "0") +
      " a " + Math.floor(FIM / 60) + ":" + String(Math.floor(FIM % 60)).padStart(2, "0") + ".\n" +
      "Estilos: " + Array.from(new Set(todas.map((l) => l.estilo))).join(", ") +
      (recolocadas ? "\nRecolocadas: " + recolocadas : "") +
      (falhas.length ? "\nFALHAS:\n- " + falhas.join("\n- ") : "\nSem falhas.") +
      "\n(Para desfazer: Ctrl+Z, ou apague os clipes dessa trilha.)");
  } catch (e) {
    mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
});
$("btnLegCriar").addEventListener("click", () => legendar(chipLigado("legTrecho"))());

// --- Recorte vertical 9:16: monta a sequência e enquadra o rosto de quem fala ---
const KF_FONTE = true; // pontos de movimento no tempo da mídia de origem do clipe
async function fluxoVertical(modo, janela) { // modo: "seq" (tudo), "inout" (pontos In/Out) ou "janela" ({ini,fim} em tempo da sequência)
  let etapa = "começando";
  let INICIO = 0, FIM = 0;
  const { LARG, ALT } = formatoVertical();
  const SEGUIR = ($("vSeguir") && $("vSeguir").value) || "parado";
  const avisos = [];
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa (deixe a PODCAST ativa).", true);
    {
      const secT = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
      const fimSeq = await secT(() => origem.getEndTime());
      if (!(fimSeq > 0)) return mostrar("A sequência está vazia.", true);
      if (modo === "janela") { INICIO = Math.max(0, janela.ini); FIM = Math.min(fimSeq, janela.fim); }
      else if (modo === "inout") {
        let pin = 0, pout = 0;
        try { pin = await secT(() => origem.getInPoint()); pout = await secT(() => origem.getOutPoint()); } catch (e) { pin = 0; pout = 0; }
        INICIO = Math.max(0, pin); FIM = Math.min(pout, fimSeq);
        if (!(FIM > INICIO + 0.5)) return mostrar("Marque o trecho na timeline: cursor no começo e tecla I, cursor no fim e tecla O. Depois clique de novo em CONVERTER IN/OUT.", true);
      } else { INICIO = 0; FIM = fimSeq; }
      if (FIM - INICIO > 900) { FIM = INICIO + 900; avisos.push("a sequência passa de 15 minutos: converti só os primeiros 15 minutos"); }
      if (!(FIM > INICIO + 0.5)) return mostrar("Trecho curto demais.", true);
    }

    // ---- 1. lê os cortes que JÁ estão na sequência (nada é reanalisado)
    etapa = "ler os cortes da sequência (deixe a sequência do podcast já montada ativa)";
    mostrar("Lendo os cortes que já estão na sequência...");
    const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
    const sobrepoe = (a, b) => b > INICIO + 0.05 && a < FIM - 0.05;
    const lerFaixa = async (tipo, idx) => {
      const tr = tipo === "V" ? await origem.getVideoTrack(idx) : await origem.getAudioTrack(idx);
      const its = await tr.getTrackItems(1, false);
      const lista = [];
      for (const it of its) {
        const ini = await sec(() => it.getStartTime()), fim = await sec(() => it.getEndTime());
        if (!sobrepoe(ini, fim)) continue;
        let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
        let caminho = null;
        try { const pi = await it.getProjectItem(); const cp = await ppro.ClipProjectItem.cast(pi); caminho = await cp.getMediaFilePath(); } catch (e) { caminho = null; }
        lista.push({ ini, fim, entrada: await sec(() => it.getInPoint()), des, caminho });
      }
      lista.sort((a, b) => a.ini - b.ini);
      return lista;
    };
    const camerasOrdem = []; // só as câmeras que têm vídeo nesse trecho
    const videos = {}, cameras = {};
    const nVseq = await origem.getVideoTrackCount();
    for (const cam of camerasUsadas()) {
      const idx = parseInt(cam.slice(1), 10) - 1;
      const lista = idx < nVseq ? await lerFaixa("V", idx) : [];
      if (!lista.length) { avisos.push("a trilha " + cam + " está vazia nesse trecho: segui sem ela"); continue; }
      const comArq = lista.find((c) => c.caminho);
      if (!comArq) throw new Error("não consegui ler o arquivo da trilha " + cam);
      videos[cam] = lista; cameras[cam] = String(comArq.caminho); camerasOrdem.push(cam);
    }
    if (!camerasOrdem.length) throw new Error("não achei vídeo nas trilhas " + camerasUsadas().join(", ") + " entre " + INICIO.toFixed(1) + " s e " + FIM.toFixed(1) + " s da sequência");
    const umaCamera = camerasOrdem.length === 1;
    const GERAL = umaCamera ? "" : PODCAST.geral; // sozinha, a câmera também segue o rosto
    if (umaCamera && new Set(videos[camerasOrdem[0]].map((c) => c.caminho)).size > 1) throw new Error("a trilha " + camerasOrdem[0] + " mistura vídeos de arquivos diferentes, e o Vertical ainda só trabalha com um arquivo por trilha. Exporte a sequência e converta o vídeo exportado.");
    const doItem = (cam, T) => { // trecho (item) da câmera que cobre o tempo T, ou o mais próximo
      const l = videos[cam];
      let m = l.find((c) => T >= c.ini - 0.001 && T <= c.fim + 0.001);
      if (!m) m = l.reduce((x, y) => (Math.abs(y.ini - T) < Math.abs(x.ini - T) ? y : x));
      return m;
    };
    const arquivoT = (cam, T) => { const m = doItem(cam, T); return m.entrada + (T - m.ini); }; // tempo dentro do arquivo
    // pontos de corte = começos/fins dos clipes de todas as câmeras
    let cortes = [INICIO, FIM];
    for (const cam of camerasOrdem) for (const c of videos[cam]) { if (c.ini > INICIO + 0.03 && c.ini < FIM - 0.03) cortes.push(c.ini); if (c.fim > INICIO + 0.03 && c.fim < FIM - 0.03) cortes.push(c.fim); }
    if (umaCamera) { // vídeo já finalizado: as trocas de plano estão dentro do arquivo
      etapa = "procurar as trocas de plano";
      for (const c of videos[camerasOrdem[0]]) {
        if (c.des) continue;
        const a = Math.max(c.ini, INICIO), b = Math.min(c.fim, FIM);
        const r = await comRelogio("Procurando as trocas de plano dentro do vídeo...", () => chamar("/cortes_cena", { path: c.caminho, ini: c.entrada + (a - c.ini), fim: c.entrada + (b - c.ini) }));
        for (const t of r.cortes) cortes.push(c.ini + (t - c.entrada));
      }
    }
    cortes.sort((a, b) => a - b);
    cortes = cortes.filter((v, k) => k === 0 || v - cortes[k - 1] > 0.04);
    const pecas = [];
    let ultimaCam = camerasOrdem[0];
    for (let k = 0; k + 1 < cortes.length; k++) {
      const a = cortes[k], b = cortes[k + 1], meio = (a + b) / 2;
      let camAtiva = null;
      for (const cam of camerasOrdem) { if (videos[cam].some((c) => !c.des && meio >= c.ini && meio <= c.fim)) { camAtiva = cam; break; } }
      if (!camAtiva) camAtiva = ultimaCam;
      ultimaCam = camAtiva;
      const arq = {};
      // o Premiere arredonda para baixo: sem a folga na saída, a emenda perde 1 quadro (na última peça não há emenda)
      const folga = k + 2 < cortes.length ? 0.001 : 0;
      for (const cam of camerasOrdem) arq[cam] = [arquivoT(cam, a + 0.001), arquivoT(cam, b - 0.001) + 0.001 + folga];
      pecas.push({ a, b, t: a - INICIO, camera: camAtiva, arq });
    }
    if (!pecas.length) throw new Error("não achei cortes nesse trecho da sequência");

    // ---- 2. só procura os rostos (o servidor guarda o resultado para repetir mais rápido)
    etapa = "procurar os rostos";
    for (const [c, caminho] of Object.entries(cameras)) { if (!caminho || caminho === "undefined" || caminho === "null") throw new Error("o Premiere não me deu o caminho do arquivo da câmera " + c + " (veio: " + JSON.stringify(caminho) + ")"); }
    const rr = await comRelogio("Procurando os rostos para enquadrar (" + pecas.length + " trechos)...\n(só isso é calculado; os cortes já feitos são reaproveitados)", () => chamar("/crops_vertical", {
      path: Object.values(cameras)[0], cameras, geral: GERAL, pecas: pecas.map((p) => ({ arq: p.arq })), seguir: SEGUIR,
    }));
    pecas.forEach((p, i) => { p.crops = rr.crops[i]; });

    etapa = "achar os arquivos no projeto";
    const itens = {};
    const garantirClipe = async (nome, caminho) => {
      if (itens[nome]) return itens[nome];
      let achado = await acharClipe(ppro, projeto, caminho);
      if (!achado) { await projeto.importFiles([caminho]); await dormir(1500); achado = await acharClipe(ppro, projeto, caminho); }
      if (!achado) throw new Error("não achei " + nome + " no projeto");
      itens[nome] = achado;
      return achado;
    };
    for (const [nome, caminho] of Object.entries(cameras)) await garantirClipe(nome, caminho);

    const hora = new Date();
    const nome = "VERTICAL " + (LARG === ALT ? "1x1 " : LARG * 5 === ALT * 4 ? "4x5 " : "") + String(hora.getHours()).padStart(2, "0") + "h" + String(hora.getMinutes()).padStart(2, "0");
    let sequencia = null, editor = null;
    const usados = new Set();
    const trilhas = {};
    const totalPecas = camerasOrdem.length * pecas.length;
    let feitas = 0;
    // cada câmera fica na sua própria trilha (V1, V2, V3), cortada nos mesmos pontos da sequência original;
    // só a câmera ativa em cada trecho fica ligada, as outras ficam DESATIVADAS (nada é apagado)
    for (let ci = 0; ci < camerasOrdem.length; ci++) {
      const cam = camerasOrdem[ci];
      const alvo = itens[cam];
      for (let i = 0; i < pecas.length; i++) {
        const p = pecas[i];
        feitas++;
        mostrar("Montando o vídeo vertical (" + cam + "): peça " + feitas + " de " + totalPecas + "\nNão mexa no Premiere.");
        etapa = "definir entrada/saída da peça " + feitas + " (" + cam + ")";
        const tIni = await ppro.TickTime.createWithSeconds(p.arq[cam][0]);
        const tFim = await ppro.TickTime.createWithSeconds(p.arq[cam][1]);
        await executar(projeto, "Vertical: entrada e saída", () => alvo.clip.createSetInOutPointsAction(tIni, tFim));
        usados.add(cam);
        if (!sequencia) {
          etapa = "criar a sequência nova";
          sequencia = await projeto.createSequenceFromMedia(nome, alvo.clip);
          await dormir(1000);
          editor = await ppro.SequenceEditor.getEditor(sequencia);
          etapa = "mudar o tamanho da sequência para 1080x1920";
          try {
            const cfg = await sequencia.getSettings();
            cfg.setVideoFrameRect(new ppro.RectF(0, 0, LARG, ALT));
            projeto.lockedAccess(() => {
              projeto.executeTransaction((composto) => { composto.addAction(sequencia.createSetSettingsAction(cfg)); }, "Vertical: tamanho da sequência");
            });
            await dormir(800);
          } catch (e) { avisos.push("não consegui mudar o tamanho da sequência: " + (e && e.message ? e.message : e)); }
        } else {
          etapa = "colocar a peça " + feitas + " (" + cam + ") na timeline";
          const t = ci === 0 ? await sequencia.getEndTime() : await ppro.TickTime.createWithSeconds(p.t);
          await executar(projeto, "Vertical: colocar peça", () => editor.createOverwriteItemAction(alvo.item, t, ci, ci));
        }
      }
      etapa = "conferir a trilha de " + cam;
      const nV = await sequencia.getVideoTrackCount();
      if (nV <= ci) { avisos.push(cam + ": a trilha V" + (ci + 1) + " não foi criada"); trilhas[cam] = []; continue; }
      const q = await (await sequencia.getVideoTrack(ci)).getTrackItems(1, false);
      if (q.length !== pecas.length) avisos.push(cam + ": esperava " + pecas.length + " pedaços, achei " + q.length);
      trilhas[cam] = q;
    }

    // desativa os pedaços das câmeras que não são as ativas
    etapa = "desativar os pedaços não usados";
    for (const cam of camerasOrdem) {
      const q = trilhas[cam] || [];
      const alvos = [];
      for (let i = 0; i < Math.min(q.length, pecas.length); i++) if (pecas[i].camera !== cam) alvos.push(q[i]);
      for (let k = 0; k < alvos.length; k += 25) {
        const lote = alvos.slice(k, k + 25);
        projeto.lockedAccess(() => {
          projeto.executeTransaction((composto) => { for (const it of lote) composto.addAction(it.createSetDisabledAction(true)); }, "Vertical: desativar pedaços");
        });
        await dormir(500);
      }
    }

    // áudio: copia, trilha por trilha, o que já está na sequência original (mesmos cortes), depois das trilhas de áudio das câmeras
    etapa = "copiar o áudio da sequência";
    const baseA = camerasOrdem.length;
    const mudas = [];
    const arquivosCamera = new Set(Object.values(cameras));
    const nAseq = await origem.getAudioTrackCount();
    let feitasA = 0;
    for (let ai = 0; ai < nAseq; ai++) {
      const lista = (await lerFaixa("A", ai)).filter((c) => c.caminho && !arquivosCamera.has(c.caminho));
      if (!lista.length) continue;
      let muda = false;
      try { const trO = await origem.getAudioTrack(ai); if (typeof trO.isMuted === "function") muda = !!(await trO.isMuted()); } catch (e) { muda = false; }
      if (muda) { mudas.push(baseA + ai); continue; } // trilha silenciada na original: não copia
      for (const c of lista) {
        if (c.des) continue;
        const a = Math.max(c.ini, INICIO), b = Math.min(c.fim, FIM);
        if (b - a < 0.04) continue;
        feitasA++;
        mostrar("Copiando o áudio (A" + (ai + 1) + "): trecho " + feitasA + "\nNão mexa no Premiere.");
        const ach = await garantirClipe("A:" + c.caminho, c.caminho);
        const fIni = await ppro.TickTime.createWithSeconds(c.entrada + (a - c.ini));
        const fFim = await ppro.TickTime.createWithSeconds(c.entrada + (b - c.ini));
        await executar(projeto, "Vertical: entrada e saída (áudio)", () => ach.clip.createSetInOutPointsAction(fIni, fFim));
        const tpos = await ppro.TickTime.createWithSeconds(a - INICIO);
        await executar(projeto, "Vertical: colocar áudio", () => editor.createOverwriteItemAction(ach.item, tpos, 0, baseA + ai));
      }
    }
    for (const c of usados) await executar(projeto, "Vertical: limpar", () => itens[c].clip.createClearInOutPointsAction());
    for (const k of Object.keys(itens)) if (k.indexOf("A:") === 0) await executar(projeto, "Vertical: limpar", () => itens[k].clip.createClearInOutPointsAction());
    try { // silencia o áudio das câmeras (o áudio bom vem dos microfones); sem microfone à parte, só soa o que soava na original
      const nAnova = feitasA ? baseA : await sequencia.getAudioTrackCount();
      for (let i = 0; i < nAnova; i++) {
        let soa = false;
        if (!feitasA && i < nAseq) {
          const trO = await origem.getAudioTrack(i);
          soa = (await lerFaixa("A", i)).some((c) => !c.des) && !(typeof trO.isMuted === "function" && await trO.isMuted());
        }
        if (!soa) await (await sequencia.getAudioTrack(i)).setMute(true);
      }
    } catch (e) { avisos.push("não consegui silenciar trilhas: " + (e && e.message ? e.message : e)); }

    // enquadramento: posição e escala de cada pedaço, em todas as câmeras
    etapa = "enquadrar os rostos";
    const trabalhos = [];
    const resumo = [];
    for (const cam of camerasOrdem) {
      const q = trilhas[cam] || [];
      for (let i = 0; i < Math.min(q.length, pecas.length); i++) {
        const p = pecas[i];
        const c = p.crops[cam];
        const W = c.largura, H = c.altura;
        const s0 = ALT / H;                       // escala que enche a altura
        let s = s0;
        if (cam !== GERAL) s = s0 * 1.15; // folga para poder subir/descer o enquadramento
        if (cam !== GERAL && c.rostos > 0) s = Math.min(Math.max(s0 * 1.15, (0.16 * ALT) / (c.fh * H)), s0 * 2.2);
        const janL = LARG / s / W, janA = ALT / s / H;   // tamanho da janela, relativo ao quadro de origem
        const cx = Math.min(Math.max(c.cx, janL / 2), 1 - janL / 2);
        const cy = Math.min(Math.max(c.cy + 0.12 * janA, janA / 2), 1 - janA / 2); // rosto a ~38% da altura
        const posX = 0.5 + ((0.5 - cx) * W * s) / LARG;
        const posY = 0.5 + ((0.5 - cy) * H * s) / ALT;
        const cadeia = await q[i].getComponentChain();
        const mov = cadeia.getComponentAtIndex(1);
        const w = { posicao: mov.getParam(0), escala: mov.getParam(1), posX, posY, escalaPct: s * 100, kfs: [] };
        // acompanhar o rosto: um ponto de posição a cada mudança de lugar do rosto (só na câmera ativa do trecho)
        if (c.traj && c.traj.length >= 2 && pecas[i].camera === cam && cam !== GERAL) {
          for (const [tr, tx, ty] of c.traj) {
            const kx = Math.min(Math.max(tx, janL / 2), 1 - janL / 2);
            const ky = Math.min(Math.max(ty + 0.12 * janA, janA / 2), 1 - janA / 2);
            w.kfs.push({ t: await ppro.TickTime.createWithSeconds((KF_FONTE ? p.arq[cam][0] : 0) + tr),
              x: 0.5 + ((0.5 - kx) * W * s) / LARG, y: 0.5 + ((0.5 - ky) * H * s) / ALT });
          }
        }
        trabalhos.push(w);
        if (pecas[i].camera === cam) resumo.push((i + 1) + ": " + cam + " " + p.a.toFixed(1) + "-" + p.b.toFixed(1) + " rosto " + c.rostos + " x=" + cx.toFixed(2) + " esc=" + (s * 100).toFixed(0) + "%");
      }
    }
    const comMov = trabalhos.filter((w) => w.kfs.length);
    const kfPossivel = comMov.length > 0 && typeof comMov[0].posicao.createAddKeyframeAction === "function" &&
      typeof comMov[0].posicao.createSetTimeVaryingAction === "function";
    if (comMov.length && !kfPossivel) avisos.push("esta versão do Premiere não deixou o plugin animar a posição: o enquadramento ficou fixo em cada corte");
    for (let k = 0; k < trabalhos.length; k += 8) {
      const lote = trabalhos.slice(k, k + 8);
      projeto.lockedAccess(() => {
        projeto.executeTransaction((composto) => {
          for (const w of lote) {
            composto.addAction(w.escala.createSetValueAction(w.escala.createKeyframe(w.escalaPct), true));
            composto.addAction(w.posicao.createSetValueAction(w.posicao.createKeyframe(new ppro.PointF(w.posX, w.posY)), true));
          }
        }, "Vertical: enquadrar");
      });
      await dormir(600);
    }

    // movimento: pontos de posição que acompanham o rosto (passo à parte; se falhar, fica o enquadramento fixo)
    let movOk = 0;
    if (comMov.length && kfPossivel) {
      mostrar("Fazendo o enquadramento acompanhar o rosto (" + comMov.length + " trechos)...");
      for (const w of comMov) {
        try {
          projeto.lockedAccess(() => {
            projeto.executeTransaction((composto) => {
              composto.addAction(w.posicao.createSetTimeVaryingAction(true));
              for (const k of w.kfs) {
                const kf = w.posicao.createKeyframe(new ppro.PointF(k.x, k.y));
                kf.position = k.t;
                composto.addAction(w.posicao.createAddKeyframeAction(kf));
              }
            }, "Vertical: acompanhar rosto");
          });
          movOk++;
        } catch (e) {
          avisos.push("não consegui animar o enquadramento (" + (e && e.message ? e.message : e) + "): ficou fixo");
          break;
        }
        await dormir(150);
      }
    }
    mostrarPronto("Pronto! A sequência \"" + nome + "\" está no painel Projeto.", avisos, LARG + "x" + ALT + ", " + pecas.length + " trechos x " + camerasOrdem.length + " câmeras, " + (FIM - INICIO).toFixed(0) + " s." +
      (movOk ? " O enquadramento acompanha o rosto em " + movOk + " trechos (" + SEGUIR + ")." : "") + "\n" +
      resumo.slice(0, 12).join("\n"));
  } catch (e) {
    mostrar((avisos.length ? "Avisos:\n- " + avisos.join("\n- ") + "\n\n" : "") + "Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}

$("btnVertCriar").addEventListener("click", () => semPressa(() => fluxoVertical(chipLigado("vertTrecho"))));

// --- Trechos com chance de viralizar: sugere, você escolhe e converte ---
async function arquivoParaSequencia(ppro, seq, wav) { // converte "tempo do arquivo de áudio" em "tempo da sequência"
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  const nA = await seq.getAudioTrackCount();
  const alvo = String(wav).toLowerCase().replace(/\\/g, "/");
  for (let ai = 0; ai < nA; ai++) {
    const tr = await seq.getAudioTrack(ai);
    const its = await tr.getTrackItems(1, false);
    const lista = [];
    for (const it of its) {
      try {
        const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem());
        const c = String(await cp.getMediaFilePath()).toLowerCase().replace(/\\/g, "/");
        if (c !== alvo) continue;
        lista.push({ ini: await sec(() => it.getStartTime()), fim: await sec(() => it.getEndTime()), entrada: await sec(() => it.getInPoint()) });
      } catch (e) { /* outro tipo de item */ }
    }
    if (!lista.length) continue;
    lista.sort((a, b) => a.ini - b.ini);
    return (f) => {
      for (const c of lista) if (f >= c.entrada - 0.001 && f <= c.entrada + (c.fim - c.ini) + 0.001) return c.ini + (f - c.entrada);
      const prox = lista.find((c) => c.entrada > f);
      if (prox) return prox.ini;
      const u = lista[lista.length - 1];
      return u.fim;
    };
  }
  return (f) => f; // não achei o áudio na sequência: assume que o tempo é o mesmo
}

// Descobre sozinha, olhando a sequência ativa, qual é o áudio da fala (sem depender de "participantes")
async function audioDaSequencia(ppro, seq) {
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  const norm = (c) => String(c || "").replace(/\//g, "\\").toLowerCase();
  const camerasVideo = new Set();
  const nV = await seq.getVideoTrackCount();
  for (let i = 0; i < nV; i++) {
    const its = await (await seq.getVideoTrack(i)).getTrackItems(1, false);
    for (const it of its.slice(0, 3)) { try { const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem()); camerasVideo.add(norm(await cp.getMediaFilePath())); } catch (e) { /* segue */ } }
  }
  const nA = await seq.getAudioTrackCount();
  const porArquivo = {}; // caminho -> { dur, trilhas: Set, r0, r1 }
  for (let ai = 0; ai < nA; ai++) {
    const tr = await seq.getAudioTrack(ai);
    let muda = false; try { if (typeof tr.isMuted === "function") muda = !!(await tr.isMuted()); } catch (e) { muda = false; }
    const its = await tr.getTrackItems(1, false);
    for (const it of its) {
      let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
      let caminho = null;
      try { const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem()); caminho = await cp.getMediaFilePath(); } catch (e) { continue; }
      if (!caminho || camerasVideo.has(norm(caminho))) continue;
      const f = porArquivo[caminho] || (porArquivo[caminho] = { dur: 0, ativas: new Set(), todas: new Set(), r0: Infinity, r1: -Infinity });
      f.todas.add(ai);
      if (!muda && !des) {
        const d = (await sec(() => it.getEndTime())) - (await sec(() => it.getStartTime()));
        f.dur += d; f.ativas.add(ai);
        try { const e0 = await sec(() => it.getInPoint()); f.r0 = Math.min(f.r0, e0); f.r1 = Math.max(f.r1, e0 + d); } catch (e) { /* sem recorte */ }
      }
    }
  }
  const lista = Object.entries(porArquivo).filter(([, f]) => f.dur > 0).sort((a, b) => {
    const wa = /\.wav$/i.test(a[0]) ? 1 : 0, wb = /\.wav$/i.test(b[0]) ? 1 : 0;
    return wb - wa || b[1].dur - a[1].dur;
  });
  if (!lista.length) throw new Error("não achei, nesta sequência, o áudio da fala (nenhuma trilha de áudio ligada fora das câmeras)");
  const [wav, f] = lista[0];
  const todas = Array.from(f.todas).sort((a, b) => a - b);
  const base = todas[0];
  const pessoas = (Array.from(f.ativas).sort((a, b) => a - b)).map((ai, k) => ({ nome: "Voz " + (k + 1), canal: Math.max(0, ai - base), camera: "V1" }));
  const recorte = isFinite(f.r0) && isFinite(f.r1) && f.r1 > f.r0 ? [f.r0, f.r1] : null;
  return { wav, pessoas, recorte };
}

// Pinta clipes da timeline com a cor de rótulo do Premiere (descobre sozinho qual comando existe nesta versão)
const ROTULO = { vermelho: 6, laranja: 7, roxo: 8 }; // Rose, Mango, Purple (ordem padrão dos rótulos do Premiere)
const nomesDoObjeto = (o) => { const r = new Set(); try { let p = o; for (let k = 0; p && k < 5; k++) { Object.getOwnPropertyNames(p).forEach((n) => r.add(n)); p = Object.getPrototypeOf(p); } } catch (e) { /* segue */ } return Array.from(r); };
async function pintarClipes(projeto, trabalhos) { // trabalhos: [{ it, indice }]
  const res = { ok: false, metodo: null, nomes: [] };
  if (!trabalhos.length) return res;
  const amostra = trabalhos[0].it;
  res.nomes = nomesDoObjeto(amostra).filter((n) => /colou?r|label/i.test(n));
  const acoes = ["createSetColorLabelAction", "createSetLabelColorAction", "createSetColorIndexAction", "createSetColorAction"];
  const nomeAcao = acoes.find((n) => typeof amostra[n] === "function");
  try {
    if (nomeAcao) {
      res.metodo = nomeAcao;
      for (let k = 0; k < trabalhos.length; k += 25) {
        const lote = trabalhos.slice(k, k + 25);
        projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const t of lote) c.addAction(t.it[nomeAcao](t.indice)); }, "Virais: cor dos clipes"); });
        await dormir(400);
      }
      res.ok = true; return res;
    }
    const diretos = ["setColorLabel", "setLabelColor", "setColorIndex", "setColor"];
    const nomeDireto = diretos.find((n) => typeof amostra[n] === "function");
    if (nomeDireto) {
      res.metodo = nomeDireto;
      for (const t of trabalhos) await t.it[nomeDireto](t.indice);
      res.ok = true;
    }
  } catch (e) { res.erro = e && e.message ? e.message : String(e); }
  return res;
}

// Cria uma sequência nova só com os trechos escolhidos (mesmos cortes de câmera e áudio da sequência original),
// um depois do outro, cada um com marcador na cor da sua faixa (🔴 🟠 🟣)
async function montarSequenciaVirais(ppro, projeto, origem, lista) {
  let etapa = "começando";
  const avisos = [];
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  try {
    etapa = "ler a sequência original";
    mostrar("Lendo os cortes da sequência original...");
    const EXT = /\.(mp4|mov|mxf|avi|mkv|m4v)$/i;
    const lerItens = async (tr) => {
      const its = await tr.getTrackItems(1, false);
      const r = [];
      for (const it of its) {
        const ini = await sec(() => it.getStartTime()), fim = await sec(() => it.getEndTime());
        if (!lista.some((w) => fim > w.seqIni + 0.05 && ini < w.seqFim - 0.05)) continue;
        let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
        let caminho = null;
        try { const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem()); caminho = await cp.getMediaFilePath(); } catch (e) { caminho = null; }
        r.push({ ini, fim, entrada: await sec(() => it.getInPoint()), des, caminho });
      }
      r.sort((a, b) => a.ini - b.ini);
      return r;
    };
    const nV = await origem.getVideoTrackCount();
    const cams = [], videos = {}, cameras = {};
    for (let i = 0; i < nV; i++) {
      const l = await lerItens(await origem.getVideoTrack(i));
      const comArq = l.find((c) => c.caminho && EXT.test(c.caminho));
      if (!l.length || !comArq) continue;
      const nome = "V" + (i + 1);
      cams.push(nome); videos[nome] = l; cameras[nome] = comArq.caminho;
    }
    if (!cams.length) throw new Error("não achei câmeras nos trechos escolhidos");
    const doItem = (cam, T) => {
      const l = videos[cam];
      let m = l.find((c) => T >= c.ini - 0.001 && T <= c.fim + 0.001);
      if (!m) m = l.reduce((x, y) => (Math.abs(y.ini - T) < Math.abs(x.ini - T) ? y : x));
      return m;
    };
    const arquivoT = (cam, T) => { const m = doItem(cam, T); return m.entrada + (T - m.ini); };

    // peças de cada trecho (cortes iguais aos da sequência original), com a posição na sequência nova
    const pecas = [];
    const janelas = [];
    let saida = 0;
    for (const w of lista) {
      let cortes = [w.seqIni, w.seqFim];
      for (const cam of cams) for (const c of videos[cam]) { if (c.ini > w.seqIni + 0.03 && c.ini < w.seqFim - 0.03) cortes.push(c.ini); if (c.fim > w.seqIni + 0.03 && c.fim < w.seqFim - 0.03) cortes.push(c.fim); }
      cortes.sort((a, b) => a - b);
      cortes = cortes.filter((v, k) => k === 0 || v - cortes[k - 1] > 0.04);
      let ult = cams[0];
      const ini0 = saida;
      for (let k = 0; k + 1 < cortes.length; k++) {
        const a = cortes[k], b = cortes[k + 1], meio = (a + b) / 2;
        let ativa = null;
        for (const cam of cams) { if (videos[cam].some((c) => !c.des && meio >= c.ini && meio <= c.fim)) { ativa = cam; break; } }
        if (!ativa) ativa = ult;
        ult = ativa;
        const arq = {};
        for (const cam of cams) arq[cam] = [arquivoT(cam, a + 0.001), arquivoT(cam, b - 0.001) + 0.001];
        pecas.push({ a, b, t: saida + (a - w.seqIni), camera: ativa, arq });
      }
      saida += w.seqFim - w.seqIni;
      janelas.push({ ...w, seqIni: ini0, seqFim: saida });
    }

    etapa = "achar os arquivos no projeto";
    const itens = {};
    const garantirClipe = async (nome, caminho) => {
      if (itens[nome]) return itens[nome];
      let achado = await acharClipe(ppro, projeto, caminho);
      if (!achado) { await projeto.importFiles([caminho]); await dormir(1500); achado = await acharClipe(ppro, projeto, caminho); }
      if (!achado) throw new Error("não achei " + nome + " no projeto");
      itens[nome] = achado; return achado;
    };
    for (const cam of cams) await garantirClipe(cam, cameras[cam]);

    const hora = new Date();
    const nomeSeq = "VIRAIS " + String(hora.getHours()).padStart(2, "0") + "h" + String(hora.getMinutes()).padStart(2, "0");
    let sequencia = null, editor = null;
    const trilhas = {};
    const total = cams.length * pecas.length;
    let feitas = 0;
    for (let ci = 0; ci < cams.length; ci++) {
      const cam = cams[ci];
      const alvo = itens[cam];
      for (let i = 0; i < pecas.length; i++) {
        const p = pecas[i];
        feitas++;
        mostrar("Montando a sequência de virais (" + cam + "): peça " + feitas + " de " + total + "\nNão mexa no Premiere.");
        etapa = "definir entrada/saída da peça " + feitas;
        const tI = await ppro.TickTime.createWithSeconds(p.arq[cam][0]);
        const tF = await ppro.TickTime.createWithSeconds(p.arq[cam][1]);
        await executar(projeto, "Virais: entrada e saída", () => alvo.clip.createSetInOutPointsAction(tI, tF));
        if (!sequencia) {
          etapa = "criar a sequência nova";
          sequencia = await projeto.createSequenceFromMedia(nomeSeq, alvo.clip);
          await dormir(1000);
          editor = await ppro.SequenceEditor.getEditor(sequencia);
        } else {
          etapa = "colocar a peça " + feitas + " na timeline";
          const t = ci === 0 ? await sequencia.getEndTime() : await ppro.TickTime.createWithSeconds(p.t);
          await executar(projeto, "Virais: colocar peça", () => editor.createOverwriteItemAction(alvo.item, t, ci, ci));
        }
      }
      const nVn = await sequencia.getVideoTrackCount();
      if (nVn <= ci) { avisos.push(cam + ": a trilha não foi criada"); trilhas[cam] = []; continue; }
      const q = await (await sequencia.getVideoTrack(ci)).getTrackItems(1, false);
      if (q.length !== pecas.length) avisos.push(cam + ": esperava " + pecas.length + " pedaços, achei " + q.length);
      trilhas[cam] = q;
    }
    etapa = "desativar os pedaços não usados";
    for (const cam of cams) {
      const q = trilhas[cam] || [];
      const alvos = [];
      for (let i = 0; i < Math.min(q.length, pecas.length); i++) if (pecas[i].camera !== cam) alvos.push(q[i]);
      for (let k = 0; k < alvos.length; k += 25) {
        const lote = alvos.slice(k, k + 25);
        projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const it of lote) c.addAction(it.createSetDisabledAction(true)); }, "Virais: desativar pedaços"); });
        await dormir(500);
      }
    }

    // áudio da fala (microfones), com os mesmos cortes
    etapa = "copiar o áudio";
    const arquivosCamera = new Set(Object.values(cameras));
    const nA = await origem.getAudioTrackCount();
    const baseA = cams.length;
    let feitasA = 0;
    for (let ai = 0; ai < nA; ai++) {
      const tr = await origem.getAudioTrack(ai);
      let muda = false; try { if (typeof tr.isMuted === "function") muda = !!(await tr.isMuted()); } catch (e) { muda = false; }
      if (muda) continue;
      const l = (await lerItens(tr)).filter((c) => c.caminho && !arquivosCamera.has(c.caminho) && !c.des);
      for (const c of l) {
        for (let wi = 0; wi < lista.length; wi++) {
          const w = lista[wi];
          const a = Math.max(c.ini, w.seqIni), b = Math.min(c.fim, w.seqFim);
          if (b - a < 0.04) continue;
          feitasA++;
          mostrar("Copiando o áudio (A" + (ai + 1) + "): trecho " + feitasA + "\nNão mexa no Premiere.");
          const ach = await garantirClipe("A:" + c.caminho, c.caminho);
          const f0 = await ppro.TickTime.createWithSeconds(c.entrada + (a - c.ini)), f1 = await ppro.TickTime.createWithSeconds(c.entrada + (b - c.ini));
          await executar(projeto, "Virais: entrada e saída (áudio)", () => ach.clip.createSetInOutPointsAction(f0, f1));
          const tp = await ppro.TickTime.createWithSeconds(janelas[wi].seqIni + (a - w.seqIni));
          await executar(projeto, "Virais: colocar áudio", () => editor.createOverwriteItemAction(ach.item, tp, 0, baseA + ai));
        }
      }
    }
    for (const cam of cams) await executar(projeto, "Virais: limpar", () => itens[cam].clip.createClearInOutPointsAction());
    for (const k of Object.keys(itens)) if (k.indexOf("A:") === 0) await executar(projeto, "Virais: limpar", () => itens[k].clip.createClearInOutPointsAction());
    try { for (let i = 0; i < baseA; i++) await (await sequencia.getAudioTrack(i)).setMute(true); } catch (e) { avisos.push("não consegui silenciar o áudio das câmeras"); }

    etapa = "pintar os clipes com as cores";
    const trabalhosCor = [];
    const nVf = await sequencia.getVideoTrackCount(), nAf = await sequencia.getAudioTrackCount();
    const doJanela = (ini) => { for (const w of janelas) if (ini >= w.seqIni - 0.05 && ini < w.seqFim - 0.01) return w; return null; };
    for (let i = 0; i < nVf + nAf; i++) {
      const tr = i < nVf ? await sequencia.getVideoTrack(i) : await sequencia.getAudioTrack(i - nVf);
      for (const it of await tr.getTrackItems(1, false)) {
        const w = doJanela(await sec(() => it.getStartTime()));
        if (w) trabalhosCor.push({ it, indice: ROTULO[faixaViral(w.nota).nome] });
      }
    }
    const cor = await pintarClipes(projeto, trabalhosCor);
    let textoCor;
    if (cor.ok) textoCor = "Os clipes de cada trecho foram pintados: 🔴 vermelho (91–100%), 🟠 laranja (61–90%), 🟣 roxo (abaixo).";
    else {
      const mk = await marcarVirais(ppro, projeto, sequencia, janelas);
      textoCor = "Não consegui pintar os clipes" + (cor.erro ? " (" + cor.erro + ")" : "") + "; coloquei marcadores " + (mk.marcadores ? "com o emoji da faixa no nome" : "(também falhou)") + ". Comandos de cor que o Premiere me mostrou: " + (cor.nomes.length ? cor.nomes.join(", ") : "nenhum") + ".";
    }
    mostrar("Pronto: sequência " + nomeSeq + " com " + lista.length + " trechos (" + Math.round(saida) + " s), na ordem da lista (maior chance primeiro).\n" + textoCor + "\n" + (avisos.length ? "AVISOS:\n- " + avisos.join("\n- ") : ""));
  } catch (e) {
    mostrar((avisos.length ? "Avisos:\n- " + avisos.join("\n- ") + "\n\n" : "") + "Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}

let VIRAIS = [];
let VIRAL_DUR = "30-60";
(function () {
  const caixa = $("viralDur"); if (!caixa) return;
  const bs = Array.from(caixa.children);
  bs.forEach((b) => b.addEventListener("click", () => {
    VIRAL_DUR = b.getAttribute("data-d");
    bs.forEach((o) => o.classList.toggle("on", o === b));
  }));
})();

const faixaViral = (nota) => nota >= 91 ? { cor: "#d93a3a", emoji: "🔴", nome: "vermelho", marc: 1 } : nota >= 61 ? { cor: "#e8842a", emoji: "🟠", nome: "laranja", marc: 3 } : { cor: "#7a4fd0", emoji: "🟣", nome: "roxo", marc: 2 };

// transcreve sozinho se ainda não existir (reaproveita o que já foi feito)
async function transcreverAuto(ppro, projeto, sequencia, wav, pessoas) {
  const inicio = Date.now();
  const texto = "Ainda não existia a transcrição: estou fazendo agora (só na primeira vez).\nNa primeira vez leva uns 25 minutos neste computador; depois fica guardado.\nNão feche o Premiere.";
  const id = setInterval(() => { const s = Math.round((Date.now() - inicio) / 1000); mostrar(texto + "\nTempo decorrido: " + Math.floor(s / 60) + " min " + (s % 60) + " s"); }, 1000);
  try {
    await chamar("/legendas_podcast", {
      path: wav, pessoas,
      model: "small", device: "cpu", language: "pt", reuse: true,
    });
  } finally { clearInterval(id); }
}

// põe marcadores coloridos na sequência (um por trecho) e tenta marcar In/Out; devolve o que funcionou
async function marcarVirais(ppro, projeto, seq, lista) {
  const resultado = { marcadores: false, cores: false };
  try {
    let M = ppro.Markers.getMarkers(seq); if (M && typeof M.then === "function") M = await M;
    const tipo = (ppro.Constants && ppro.Constants.MarkerType && (ppro.Constants.MarkerType.COMMENT !== undefined ? ppro.Constants.MarkerType.COMMENT : ppro.Constants.MarkerType.Comment)) || "Comment";
    // apaga marcadores antigos feitos por mim (nome começa com 🔥) para não acumular
    try {
      const antigos = (await M.getMarkers ? await M.getMarkers() : []) || [];
      const rem = [];
      for (const mk of antigos) { try { if (String(await mk.getName()).indexOf("🔥") === 0) rem.push(mk); } catch (e) { /* segue */ } }
      if (rem.length && typeof M.createRemoveMarkerAction === "function") projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const mk of rem) c.addAction(M.createRemoveMarkerAction(mk)); }, "Virais: limpar marcadores"); });
    } catch (e) { /* sem leitura de marcadores antigos */ }
    const tempos = [];
    for (const v of lista) tempos.push([await ppro.TickTime.createWithSeconds(v.seqIni), await ppro.TickTime.createWithSeconds(Math.max(0.1, v.seqFim - v.seqIni))]);
    projeto.lockedAccess(() => {
      projeto.executeTransaction((c) => {
        lista.forEach((v, i) => {
          const f = faixaViral(v.nota);
          c.addAction(M.createAddMarkerAction("🔥 " + f.emoji + " " + v.nota + "%", tipo, tempos[i][0], tempos[i][1], v.texto.slice(0, 120)));
        });
      }, "Virais: marcadores");
    });
    resultado.marcadores = true;
    await dormir(500);
    try { // tenta pintar cada marcador na cor da faixa
      const todos = await M.getMarkers();
      for (const mk of todos) {
        try {
          const nome = String(await mk.getName());
          if (nome.indexOf("🔥") !== 0) continue;
          const nota = parseInt(nome.replace(/\D+/g, " ").trim().split(" ").pop(), 10);
          if (typeof mk.createSetColorByIndexAction === "function") { projeto.lockedAccess(() => { projeto.executeTransaction((c) => { c.addAction(mk.createSetColorByIndexAction(faixaViral(nota).marc)); }, "Virais: cor"); }); resultado.cores = true; }
        } catch (e) { /* segue */ }
      }
    } catch (e) { /* cores indisponíveis: o emoji no nome já mostra a faixa */ }
  } catch (e) { resultado.erro = e && e.message ? e.message : String(e); }
  return resultado;
}

// vai até o trecho na sequência e marca In/Out
async function irParaTrecho(ppro, projeto, seq, v) {
  const a = await ppro.TickTime.createWithSeconds(v.seqIni), b = await ppro.TickTime.createWithSeconds(v.seqFim);
  let marcou = false;
  try {
    if (typeof seq.createSetInPointAction === "function") {
      await executar(projeto, "Virais: In", () => seq.createSetInPointAction(a));
      await executar(projeto, "Virais: Out", () => seq.createSetOutPointAction(b));
      marcou = true;
    } else if (typeof seq.setInPoint === "function") { await seq.setInPoint(a); await seq.setOutPoint(b); marcou = true; }
  } catch (e) { marcou = false; }
  try { await seq.setPlayerPosition(a); } catch (e) { /* segue */ }
  return marcou;
}

$("btnViral").addEventListener("click", () => semPressa(async () => {
  let etapa = "começando";
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa (deixe a PODCAST ativa).", true);
    etapa = "achar o áudio da fala na sequência ativa";
    mostrar("Olhando a sequência para achar o áudio da fala...");
    const { wav, pessoas: pessoasAudio, recorte: recorteAudio } = await audioDaSequencia(ppro, origem);
    etapa = "procurar os melhores momentos";
    const [dmin, dmax] = String(VIRAL_DUR).split("-").map(Number);
    const pedir = () => comRelogio("Procurando os trechos com mais chance de prender...", () => chamar("/virais", { path: wav, min: dmin, max: dmax, quantidade: 10, recorte: recorteAudio }));
    let r;
    try { r = await pedir(); } catch (e) {
      if (!/Falta a transcri/.test(e && e.message ? e.message : "")) throw e;
      etapa = "transcrever o podcast";
      await transcreverAuto(ppro, projeto, origem, wav, pessoasAudio);
      etapa = "procurar os melhores momentos";
      r = await pedir();
    }
    VIRAIS = r.trechos || [];
    const caixa = $("viraisLista");
    while (caixa.firstChild) caixa.removeChild(caixa.firstChild);
    if (!VIRAIS.length) return mostrar("Não achei trechos nessa duração. Tente outra duração.", true);

    etapa = "ajustar os tempos para a sua sequência";
    const mapa = await arquivoParaSequencia(ppro, origem, wav);
    VIRAIS.forEach((v) => { v.seqIni = mapa(v.ini); v.seqFim = mapa(v.fim); });
    etapa = "marcar os trechos na sequência";
    const mk = await marcarVirais(ppro, projeto, origem, VIRAIS);

    const detalhe = document.createElement("div"); detalhe.className = "ed-card"; detalhe.style.display = "none";
    const botoes = document.createElement("div");
    VIRAIS.forEach((v, i) => {
      const f = faixaViral(v.nota);
      const b = document.createElement("div"); b.className = "ed-btn";
      b.style.backgroundColor = f.cor; b.style.textAlign = "left"; b.style.paddingLeft = "14px";
      b.textContent = f.emoji + "  " + v.nota + "% de chance   ·   " + fmt(v.seqIni) + " a " + fmt(v.seqFim);
      b.addEventListener("click", () => semPressa(async () => {
        try {
          const proj = await ppro.Project.getActiveProject();
          const seq = await proj.getActiveSequence();
          const ok = await irParaTrecho(ppro, proj, seq, v);
          while (detalhe.firstChild) detalhe.removeChild(detalhe.firstChild);
          const t = document.createElement("div"); t.className = "ed-tit"; t.textContent = (i + 1) + ") " + v.nota + "% · " + f.nome;
          const tx = document.createElement("div"); tx.className = "dica"; tx.textContent = "“" + v.texto + "”";
          const mo = document.createElement("div"); mo.className = "dica"; mo.style.color = "#b9acff"; mo.textContent = v.motivos.join(" · ");
          const cv = document.createElement("div"); cv.className = "mini"; cv.textContent = "📱 Converter este trecho em vertical";
          cv.addEventListener("click", () => semPressa(() => fluxoVertical("janela", { ini: v.seqIni, fim: v.seqFim })));
          detalhe.appendChild(t); detalhe.appendChild(tx); detalhe.appendChild(mo); detalhe.appendChild(cv);
          detalhe.style.display = "block";
          mostrar(ok ? "Fui até o trecho " + (i + 1) + " e marquei In/Out na sequência." : "Fui até o início do trecho " + (i + 1) + ", mas não consegui marcar In/Out sozinho (o marcador colorido está na timeline).");
        } catch (e) { mostrar("Erro ao ir até o trecho:\n" + (e && e.message ? e.message : e), true); }
      }));
      botoes.appendChild(b);
    });
    const bSeq = document.createElement("div"); bSeq.className = "cartao";
    bSeq.innerHTML = '<div class="ico">🎬</div><div class="tx"><div class="t1">CRIAR SEQUÊNCIA COM ESSES TRECHOS</div><div class="t2">Puxa os trechos para uma sequência nova, com as cores</div></div>';
    bSeq.addEventListener("click", () => semPressa(async () => {
      const proj = await ppro.Project.getActiveProject();
      const seq = await proj.getActiveSequence();
      if (!seq) return mostrar("Nenhuma sequência ativa.", true);
      await montarSequenciaVirais(ppro, proj, seq, VIRAIS.map((v) => ({ seqIni: v.seqIni, seqFim: v.seqFim, nota: v.nota, texto: v.texto })));
    }));
    caixa.appendChild(bSeq);
    caixa.appendChild(botoes); caixa.appendChild(detalhe);
    mostrar("Achei " + VIRAIS.length + " sugestões (🔴 91–100%, 🟠 61–90%, 🟣 abaixo). Marcadores na sequência: " + (mk.marcadores ? (mk.cores ? "sim, coloridos" : "sim (a cor está no emoji do nome)") : "não consegui (" + (mk.erro || "sem motivo") + ")") + ".\nClique em um botão colorido da lista para ir até o trecho.");
    // cria sozinho a sequência nova com os trechos (o botão acima serve para refazer)
    await montarSequenciaVirais(ppro, projeto, origem, VIRAIS.map((v) => ({ seqIni: v.seqIni, seqFim: v.seqFim, nota: v.nota, texto: v.texto })));
  } catch (e) {
    mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}));

// --- Corrigir buracos: trechos da sequência em que nenhuma câmera está ligada (aparece preto) ---
async function corrigirBuracosSeq(ppro, projeto, seq, faixa) { // faixa {a,b}: só mexe nesse trecho // tapa os trechos sem câmera ligada; devolve {n, total, texto}
  let etapa = "começando";
  const avisos = [];
  const mostrarEtapa = (t) => mostrar(t);
    const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
    const cams = camerasUsadas();
    const nV = await seq.getVideoTrackCount();
    etapa = "ler as câmeras da sequência";
    mostrar("Procurando buracos nas câmeras...");
    const trilhas = {}, caminhos = {};
    for (const cam of cams) {
      const idx = parseInt(cam.slice(1), 10) - 1;
      if (idx + 1 > nV) throw new Error("a sequência não tem a trilha " + cam);
      const its = await (await seq.getVideoTrack(idx)).getTrackItems(1, false);
      const lista = [];
      for (const it of its) {
        let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
        lista.push({ ini: await sec(() => it.getStartTime()), fim: await sec(() => it.getEndTime()), entrada: await sec(() => it.getInPoint()), des });
        if (!caminhos[cam]) { try { const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem()); caminhos[cam] = await cp.getMediaFilePath(); } catch (e) { /* segue */ } }
      }
      lista.sort((a, b) => a.ini - b.ini);
      if (!lista.length || !caminhos[cam]) throw new Error("a trilha " + cam + " está vazia");
      trilhas[cam] = lista;
    }
    // união de tudo que está LIGADO
    const ligados = [];
    for (const cam of cams) for (const c of trilhas[cam]) if (!c.des) ligados.push({ ini: c.ini, fim: c.fim, cam });
    ligados.sort((a, b) => a.ini - b.ini);
    const buracos = [];
    let fimCob = 0, camAnt = null;
    for (const c of ligados) {
      if (c.ini - fimCob > 0.02) buracos.push({ g0: fimCob, g1: c.ini, ativo: camAnt || c.cam });
      if (c.fim >= fimCob) { fimCob = c.fim; camAnt = c.cam; }
    }
    // trecho final em que todas as câmeras estão desativadas (até onde ainda existe vídeo na sequência)
    let fimVideo = 0;
    for (const cam of cams) for (const c of trilhas[cam]) fimVideo = Math.max(fimVideo, c.fim);
    if (fimVideo - fimCob > 0.02 && camAnt) buracos.push({ g0: fimCob, g1: fimVideo, ativo: camAnt });
    if (faixa) { for (let i = buracos.length - 1; i >= 0; i--) { const b = buracos[i]; b.g0 = Math.max(b.g0, faixa.a); b.g1 = Math.min(b.g1, faixa.b); if (b.g1 - b.g0 <= 0.02) buracos.splice(i, 1); } }
    if (!buracos.length) return { n: 0, total: 0, texto: "Não achei buracos: sempre tem uma câmera ligada do começo ao fim." };
    const total = buracos.reduce((s, b) => s + (b.g1 - b.g0), 0);
    if (buracos.length > 150) throw new Error("achei " + buracos.length + " buracos; é coisa demais para corrigir sozinho. Refaça a montagem.");

    etapa = "achar os arquivos no projeto";
    const itens = {};
    for (const cam of cams) {
      const a = await acharClipe(ppro, projeto, caminhos[cam]);
      if (!a) throw new Error("não achei a câmera " + cam + " no projeto");
      itens[cam] = a;
    }
    const editor = await ppro.SequenceEditor.getEditor(seq);
    const lerTrilhaItens = async (ci) => {
      const its = await (await seq.getVideoTrack(parseInt(cams[ci].slice(1), 10) - 1)).getTrackItems(1, false);
      const r = [];
      for (const it of its) {
        let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
        r.push({ it, ini: await sec(() => it.getStartTime()), fim: await sec(() => it.getEndTime()), des });
      }
      return r;
    };
    let n = 0;
    for (const b of buracos) {
      n++;
      for (let ci = 0; ci < cams.length; ci++) {
        const cam = cams[ci];
        mostrar("Tapando buraco " + n + " de " + buracos.length + " (" + cam + ")\nNão mexa no Premiere.");
        const l = trilhas[cam];
        let ref = null;
        for (const c of l) if (c.fim <= b.g0 + 0.05) ref = c;
        if (!ref) ref = l.find((c) => c.ini >= b.g1 - 0.05);
        if (!ref) continue;
        const fa = ref.entrada + (b.g0 - ref.ini), fb = ref.entrada + (b.g1 - ref.ini);
        if (!(fa >= 0) || !(fb > fa)) { avisos.push(cam + ": não deu para tapar o buraco em " + b.g0.toFixed(1) + " s"); continue; }
        etapa = "tapar o buraco " + n + " (" + cam + ")";
        const tI = await ppro.TickTime.createWithSeconds(fa), tF = await ppro.TickTime.createWithSeconds(fb);
        await executar(projeto, "Buracos: entrada e saída", () => itens[cam].clip.createSetInOutPointsAction(tI, tF));
        const tp = await ppro.TickTime.createWithSeconds(b.g0);
        await executar(projeto, "Buracos: colocar", () => editor.createOverwriteItemAction(itens[cam].item, tp, parseInt(cam.slice(1), 10) - 1, parseInt(cam.slice(1), 10) - 1));
      }
    }
    for (const cam of cams) await executar(projeto, "Buracos: limpar", () => itens[cam].clip.createClearInOutPointsAction());

    // só a câmera do trecho anterior fica ligada em cada buraco; as outras (apenas os clipes NOVOS) ficam desativadas
    etapa = "desativar as câmeras que não são a escolhida";
    const novos = [];
    for (let ci = 0; ci < cams.length; ci++) {
      const atual = await lerTrilhaItens(ci);
      // os clipes NOVOS são os que começam exatamente no início de um buraco (o overwrite os colocou ali)
      novos.push(atual.filter((x) => buracos.some((b) => Math.abs(x.ini - b.g0) < 0.06)).map((x) => ({ ...x, cam: cams[ci] })));
    }
    const doBuraco = (x) => { let m = null, d = 1e9; for (const b of buracos) { const dd = Math.abs(x.ini - b.g0); if (dd < d) { d = dd; m = b; } } return d < 0.15 ? m : null; };
    const alvos = [];
    for (const lista of novos) for (const x of lista) { const b = doBuraco(x); if (b && b.ativo !== x.cam) alvos.push(x.it); }
    for (let k = 0; k < alvos.length; k += 25) {
      const lote = alvos.slice(k, k + 25);
      projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const it of lote) c.addAction(it.createSetDisabledAction(true)); }, "Buracos: desativar"); });
      await dormir(500);
    }
    // confere: em cada buraco precisa sobrar uma câmera ligada; se não sobrou, liga a escolhida
    etapa = "conferir os buracos tapados";
    const ligar = [];
    const todosNovos = novos.flat();
    for (const b of buracos) {
      const meus = todosNovos.filter((x) => doBuraco(x) === b);
      const escolhida = meus.find((x) => x.cam === b.ativo) || meus[0];
      if (escolhida) ligar.push(escolhida.it);
    }
    for (let k = 0; k < ligar.length; k += 25) {
      const lote = ligar.slice(k, k + 25);
      projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const it of lote) c.addAction(it.createSetDisabledAction(false)); }, "Buracos: ligar a câmera escolhida"); });
      await dormir(500);
    }
    return { n: buracos.length, total, avisos, texto: "tapei " + buracos.length + " buraco(s), " + total.toFixed(1) + " s no total, usando a câmera do trecho anterior (" + buracos.slice(0, 6).map((b) => fmt(b.g0)).join(", ") + (buracos.length > 6 ? "..." : "") + ")" + (avisos.length ? "\nAvisos:\n- " + avisos.join("\n- ") : "") };
}

$("btnBuracos").addEventListener("click", () => semPressa(async () => {
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) return mostrar("Nenhuma sequência ativa (deixe a PODCAST ativa).", true);
    const r = await corrigirBuracosSeq(ppro, projeto, seq);
    mostrar(r.n ? "Pronto: " + r.texto : r.texto);
  } catch (e) {
    mostrar("Erro ao corrigir buracos:\n" + (e && e.message ? e.message : e), true);
  }
}));

// menu "Avançado" da aba Silêncios: abre e fecha os ajustes
$("menuSilAv").addEventListener("click", () => {
  const corpo = $("corpoSilAv"), aberto = corpo.style.display !== "none";
  corpo.style.display = aberto ? "none" : "block";
  $("setaSilAv").textContent = aberto ? "▸" : "▾";
});

// --- Abas do painel ---------------------------------------------------------
const marcarChip = (id, valor) => document.querySelectorAll("#" + id + " .chip").forEach((c) => c.classList.toggle("on", c.getAttribute("data-v") === valor));
const chipLigado = (id) => document.querySelector("#" + id + " .chip.on").getAttribute("data-v");

const AJUDA = {
  Inicio: "1. No Premiere, abra a sequência em que você vai trabalhar.\n2. Aqui, clique no que você quer fazer.\n3. Ajuste as opções e clique no botão colorido, embaixo.\n\nFicou em dúvida numa aba? Clique no ? dela.",
  Podcast: "1. Na sequência, deixe cada câmera numa trilha de vídeo (V1, V2, V3) e os microfones nas trilhas de áudio, já sincronizados.\n2. Siga os 3 passos: quem aparece, o ritmo dos cortes e montar.\n3. Sai uma cópia com os cortes; a original não muda.\n\nPara mudar um passo, clique nele. Os microfones são achados sozinhos; se errar, escolha em Mais opções.",
  Legendas: "1. Abra a sequência com a fala e deixe uma trilha de vídeo vazia para as legendas.\n2. Escolha um modelo e o trecho.\n3. Clique em Criar legendas, corrija o texto e confirme.\n\nPara mudar uma legenda pronta, clique nela na timeline e use Editar.",
  Criativos: "Criativo é uma frase animada sobre uma imagem.\n\n1. Na timeline, marque o trecho: cursor no começo e tecla I, cursor no fim e tecla O.\n2. Escolha a imagem e escreva a frase, ou clique em Escrever o que foi dito.\n3. Confira a prévia e clique em Criar criativo.",
  Vertical: "1. Abra a sequência do podcast já montada, com os cortes de câmera.\n2. Escolha o formato e o quanto a imagem acompanha o rosto.\n3. Clique em Converter. Sai uma sequência nova; a original não muda.",
  Virais: "1. Abra a sequência do podcast.\n2. Escolha a duração e clique em Achar virais.\n3. Clique num resultado para ir até o trecho na timeline.\n\nA nota vai de 0 a 100: quanto maior, mais chance de prender quem assiste.",
  Silencios: "1. Abra uma sequência que tenha só o vídeo que você quer cortar.\n2. Escolha o ritmo e clique em Ver quanto vai ser cortado.\n3. Se gostou, clique em Cortar silêncios. Sai uma sequência nova; a original não muda.",
  Buscar: "1. Escreva o assunto ou palavras que foram faladas.\n2. Clique em Buscar na fala.\n3. Se quiser, monte uma sequência só com os trechos achados.",
  Extras: "Zoom nos cortes: aproxima a imagem a cada corte, para dar ritmo. Escolha a trilha e clique em Aplicar zoom. Muda a sequência aberta; Tirar o zoom desfaz.\n\nCapítulos: divide o podcast por assunto e escreve a lista para a descrição do YouTube.",
  Audio: "1. Na timeline, marque o trecho: cursor no começo e tecla I, cursor no fim e tecla O.\n2. Clique em Gerar prévia, ouça e compare Original e Limpo enquanto mexe nos controles. Para guardar o seu ajuste, dê um nome e clique em Salvar ajuste.\n3. Gostou? Clique em Colocar na timeline. O áudio original é desligado, não apagado.\n4. Para rever os ajustes de um áudio limpo, clique nele na timeline com esta aba aberta.",
  Ecad: "1. Abra a sequência pronta, com as músicas nas trilhas de áudio.\n2. Escolha a pasta e procure os áudios sem código.\n3. Em Lista, gere o texto do ECAD; em Planilha, a planilha do Excel.",
  Avancado: "Procurar atualização: baixa a versão mais nova.\n\nReiniciar o programa e recarregar: use quando algo travar ou parar de responder.\n\nDiagnóstico: mostra o que o programa enxerga na sequência. Serve para pedir ajuda.",
};

(function () {
  const pills = Array.from(document.querySelectorAll("#abas .pill"));
  const nomeDa = (p) => p.id.slice(3);
  function abrir(nome) {
    for (const p of pills) {
      const a = nomeDa(p), sou = a === nome;
      p.className = sou ? "pill ativa" : "pill";
      $(a).className = sou ? "aba visivel" : "aba";
      if ($("pe" + a)) $("pe" + a).className = sou ? "pe visivel" : "pe";
    }
    if (nome === "Inicio" && aberta !== "Inicio") pintarMais();
    aberta = nome;
    $("topo").className = $("conteudo").className = nome === "Inicio" ? "casa" : "";
    $("logoTopo").src = SERVICO + "/painel/img/" + (nome === "Inicio" ? "logo_topo" : "tit_" + nome) + ".png";
    $("logoTopo").alt = $("aba" + nome).getAttribute("data-nome");
    if (POPUP_INFO) { $("popup").style.display = "none"; POPUP_INFO = false; }
    if (!CARREGANDO.ativo) $("carregando").style.display = "none"; // o "Terminou" era da aba anterior
    rolarPara(0);
    $("rodAlca").style.display = nome === "Inicio" ? "none" : "block";
    recolherRodape(false);
    encaixar();
  }
  window.abrirAba = abrir;
  // "Mais usados": conta o clique no botão principal de cada aba; o que é recente pesa mais. Fica só neste computador
  const lerUso = () => { try { return JSON.parse(lerGuardado("ppUso")) || {}; } catch (e) { return {}; } };
  function pintarMais() {
    const uso = lerUso(), nomes = Object.keys(uso).filter((t) => t !== "n" && $("aba" + t)).sort((a, b) => uso[b] - uso[a]).slice(0, 3);
    $("maisUsados").style.display = uso.n >= 3 ? "block" : "none"; // com um ou dois usos ainda não é costume
    $("maisLista").innerHTML = "";
    for (const t of nomes) {
      const b = document.createElement("div"), im = document.createElement("img"), n = document.createElement("div");
      b.className = "usado"; b.setAttribute("data-uso", t); im.src = SERVICO + "/painel/img/ic_" + t + ".png"; n.textContent = $("aba" + t).getAttribute("data-nome");
      b.appendChild(im); b.appendChild(n); b.addEventListener("click", () => $("aba" + t).click());
      $("maisLista").appendChild(b);
    }
  }
  document.querySelectorAll(".pe .bt, #btnPodcastTudo").forEach((b) => {
    if (b.id !== "laBtnInstalar") b.addEventListener("click", () => {
      const uso = lerUso();
      for (const t in uso) if (t !== "n") uso[t] *= 0.95;
      uso[aberta] = (uso[aberta] || 0) + 1; uso.n = (uso.n || 0) + 1;
      guardar("ppUso", JSON.stringify(uso));
    });
  });
  setTimeout(pintarMais, 0);
  let aberta = "Inicio";
  function ajudar() {
    const visivel = $("popup").style.display === "block";
    if (visivel && !POPUP_INFO) return mostrar("Responda antes a pergunta que está aberta."); // a montagem está esperando essa resposta
    if (visivel) { $("popup").style.display = "none"; POPUP_INFO = false; return; }
    popup(aberta === "Inicio" ? "Comece por aqui" : "Como usar", AJUDA[aberta], [{ rotulo: "Entendi", cor: "azul" }], true);
  }
  $("btnAjuda").addEventListener("click", ajudar);
  setTimeout(() => { if (!lerGuardado("ppAjudaVista")) { guardar("ppAjudaVista", "1"); ajudar(); } }, 0);

  // o rodapé muda de altura (botões, andamento, mensagem): o miolo termina sempre onde ele começa
  let altura = 0;
  function encaixar() {
    const h = $("rodape").offsetHeight || 120;
    if (h !== altura) { altura = h; $("conteudo").style.bottom = h + "px"; }
  }
  setInterval(encaixar, 250);

  // partes dentro de uma aba (Criar/Editar, Zoom/Capítulos, Lista/Planilha)
  function abrirParte(grupo, parte) {
    document.querySelectorAll(".parte").forEach((e) => { if (e.getAttribute("data-grupo") === grupo) e.className = e.getAttribute("data-parte") === parte ? "parte on" : "parte"; });
    document.querySelectorAll(".seg").forEach((g) => {
      if (g.getAttribute("data-grupo") === grupo) g.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c.getAttribute("data-parte") === parte));
    });
    encaixar();
  }
  document.querySelectorAll(".seg").forEach((g) => {
    const grupo = g.getAttribute("data-grupo"), chips = Array.from(g.querySelectorAll(".chip"));
    chips.forEach((c) => c.addEventListener("click", () => { rolarPara(0); abrirParte(grupo, c.getAttribute("data-parte")); }));
    abrirParte(grupo, chips[0].getAttribute("data-parte"));
  });
  for (const id of ["legTrecho", "vertTrecho"]) document.querySelectorAll("#" + id + " .chip").forEach((c) => c.addEventListener("click", () => marcarChip(id, c.getAttribute("data-v"))));

  // opções em botões: por trás continua a lista (select) que o resto do painel lê e guarda
  const escolhas = Array.from(document.querySelectorAll("[data-para]"));
  const GUARDA = { pRitmo: "ppRitmo", vFormato: "pp_vFormato", vSeguir: "pp_vSeguir" };
  function escolher(id, valor) {
    $(id).value = valor;
    if (GUARDA[id]) guardar(GUARDA[id], valor);
    pintarEscolhas();
  }
  function pintarEscolhas() {
    escolhas.forEach((g) => { const v = $(g.getAttribute("data-para")).value; g.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c.getAttribute("data-v") === v)); });
  }
  escolhas.forEach((g) => g.querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => escolher(g.getAttribute("data-para"), c.getAttribute("data-v")))));
  setTimeout(pintarEscolhas, 0); // depois que o resto do painel devolver as escolhas guardadas

  // ordem das abas: arrastar na lateral ou na tela inicial muda as duas (Início fica em cima e Ajustes no fim)
  const cards = Array.from(document.querySelectorAll("#Inicio .card"));
  const nomeDe = (e) => e.getAttribute("data-aba") || nomeDa(e);
  const LISTAS = [pills, cards].map((l) => ({ moveis: l.filter((e) => !["Inicio", "Avancado"].includes(nomeDe(e))), fim: l.find((e) => nomeDe(e) === "Avancado") }));
  function ordenar(nomes) {
    const pos = (e) => { const k = nomes.indexOf(nomeDe(e)); return k < 0 ? 99 : k; }; // aba nova de uma atualização vai para o fim
    for (const { moveis, fim } of LISTAS)
      moveis.map((e, i) => [pos(e), i, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).forEach(([, , e]) => fim.parentNode.insertBefore(e, fim));
  }
  let arrastou = false;
  const aoClicar = (e, acao) => e.addEventListener("click", () => { if (arrastou) { arrastou = false; return; } acao(); });
  pills.forEach((p) => aoClicar(p, () => abrir(nomeDa(p))));
  // o cartão aciona a própria aba, porque algumas (Criativos, Legendas, Ajustes) carregam o conteúdo nesse clique
  cards.forEach((c) => aoClicar(c, () => $("aba" + nomeDe(c)).click()));
  for (const { moveis } of LISTAS) for (const p of moveis) {
    p.querySelectorAll("img").forEach((im) => { im.draggable = false; });
    p.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      arrastou = false;
      const longe = (e) => { const q = e.getBoundingClientRect(); return Math.hypot(q.left + q.width / 2 - x, q.top + q.height / 2 - y); };
      const x0 = ev.clientX, y0 = ev.clientY;
      let x = x0, y = y0;
      const mover = (e) => {
        x = e.clientX; y = e.clientY;
        if (!arrastou && Math.hypot(x - x0, y - y0) < 6) return; // tremida da mão não é arrastar
        arrastou = true;
        p.classList.add("puxando");
        const alvo = moveis.reduce((a, b) => (longe(b) < longe(a) ? b : a)); // lugar mais perto do mouse
        if (alvo === p) return;
        const irmaos = Array.from(p.parentNode.children);
        p.parentNode.insertBefore(p, irmaos.indexOf(p) < irmaos.indexOf(alvo) ? alvo.nextElementSibling : alvo);
      };
      const soltar = () => {
        document.removeEventListener("mousemove", mover); document.removeEventListener("mouseup", soltar);
        p.classList.remove("puxando");
        if (!arrastou) return;
        const nomes = Array.from(p.parentNode.children).filter((e) => moveis.includes(e)).map(nomeDe);
        guardar("ppOrdemAbas", JSON.stringify(nomes));
        ordenar(nomes);
        setTimeout(() => { arrastou = false; }, 50); // o clique que vem logo após soltar não abre a aba
      };
      document.addEventListener("mousemove", mover); document.addEventListener("mouseup", soltar);
    });
  }
  setTimeout(() => { try { ordenar(JSON.parse(lerGuardado("ppOrdemAbas")) || []); } catch (e) { /* guardado estragado: fica a ordem original */ } }, 0);
  $("btnOrdemPadrao").addEventListener("click", () => { guardar("ppOrdemAbas", "[]"); ordenar([]); mostrar("Abas de volta à ordem original."); });
  abrir("Inicio");
})();


// --- Templates .mogrt: escolha de arquivo ------------------
(function () {
  const sel = () => $("estEstilo");
  function adicionar(valor, rotulo) {
    const s = sel();
    if (!s) return null;
    for (const o of Array.from(s.options)) if (o.value === valor) return o;
    const op = document.createElement("option");
    op.value = valor;
    op.textContent = rotulo;
    s.appendChild(op);
    return op;
  }
  const botao = $("btnEscolherMogrt");
  if (botao) botao.addEventListener("click", async () => {
    try {
      const fs = require("uxp").storage.localFileSystem;
      const arq = await fs.getFileForOpening({ types: ["mogrt"] });
      if (!arq) return;
      const caminho = arq.nativePath;
      const nome = String(caminho).split(/[\\/]/).pop().replace(/\.mogrt$/i, "");
      const op = adicionar(caminho, "Meu: " + nome);
      if (op) sel().value = caminho;
      mostrar("Template escolhido: " + nome + ". Agora clique em 'Criar legendas'.");
    } catch (e) {
      mostrar("Não consegui abrir o seletor de arquivos (" + (e && e.message ? e.message : e) +
        "). Feche e abra o plugin no UXP Developer Tools (Unload e Load) e tente de novo.", true);
    }
  });
})();


// --- Buscar: o usuário escreve o assunto e o plugin separa só esses trechos --------
let ultimaBusca = null;
const fmt = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");

$("btnBuscar").addEventListener("click", () => semPressa(async () => {
  let etapa = "começando";
  try {
    const consulta = ($("buscaTexto").value || "").trim();
    if (!consulta) return mostrar("Escreva o assunto que você quer (exemplo: perdão, casamento).", true);
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa (deixe a PODCAST ativa).", true);
    etapa = "ler o áudio da sequência (deixe a PODCAST ativa)";
    const wav = await wavDoPodcast(ppro, origem);
    etapa = "procurar no que foi falado";
    mostrar("Procurando \"" + consulta + "\" na transcrição...");
    const pedir = (path) => chamar("/buscar", { path, consulta, contexto: $("buscaContexto").value });
    let r;
    try { r = await pedir(wav); } catch (e) {
      if (!/Falta a transcri/.test(e && e.message ? e.message : "")) throw e;
      etapa = "transcrever o podcast";
      try {
        AUTO = null;
        await garantirAudio(ppro, origem);
        const novo = await wavDoPodcast(ppro, origem);
        await transcreverAuto(ppro, projeto, origem, novo, PODCAST.pessoas.map((p) => ({ nome: p.nome, canal: p.canal, camera: p.camera, semImagem: !!p.semImagem })));
        etapa = "procurar no que foi falado";
        r = await pedir(novo);
      } finally { AUTO = null; }
    }
    if (!r.passagens.length) {
      ultimaBusca = null;
      return mostrar("Não achei nada sobre \"" + consulta + "\" nas " + r.frases + " frases do podcast.\n" +
        "Dicas: use palavras que a pessoa realmente falou (ex.: perdoar em vez de misericórdia) e separe assuntos com vírgula.");
    }
    ultimaBusca = { consulta, passagens: r.passagens };
    const linhas = r.passagens.slice(0, 12).map((p, i) =>
      (i + 1) + ") " + fmt(p.ini) + " a " + fmt(p.fim) + " - " + p.texto);
    mostrar("Achei " + r.passagens.length + " trecho(s), total de " + fmt(r.duracao) + " (" + r.duracao + " s).\n" +
      linhas.join("\n") + (r.passagens.length > 12 ? "\n... e mais " + (r.passagens.length - 12) : "") +
      "\n\nSe estiver bom, clique em 'Montar sequência com os trechos achados'.");
  } catch (e) {
    mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}));

$("btnBuscarMontar").addEventListener("click", () => semPressa(async () => {
  if (!ultimaBusca) return mostrar("Faça primeiro a busca (botão 'Buscar na fala').", true);
  const faixas = ultimaBusca.passagens.map((p) => [p.ini, p.fim]);
  mostrar("Montando a sequência só com os trechos sobre \"" + ultimaBusca.consulta + "\"...\n(pode levar alguns minutos; não mexa no Premiere)");
  await montarPodcast(Infinity, { faixas, prefixo: "BUSCA " });
}));

const globalMostrar = (t, e) => escreverStatus(t, e);
// --- Sobre: versões e atualização sem fechar o Premiere ---------------------------
const VERSAO_PAINEL = (typeof __PACOTE_VERSAO !== "undefined") ? __PACOTE_VERSAO : "dev";
async function atualizarSobre() {
  let servidor = "desligado (abra o atalho 'PODCAST PRO - Reiniciar servidor')";
  let versaoServ = null;
  try {
    const r = await fetch(SERVICO + "/ping");
    const d = await r.json();
    versaoServ = d.versao || "antiga";
    servidor = versaoServ;
  } catch (e) { /* servidor desligado */ }
  const linhas = ["PODCAST PRO V2", "Painel: versão " + VERSAO_PAINEL, "Programa local: versão " + servidor];
  if (versaoServ && versaoServ !== VERSAO_PAINEL) linhas.push("Atenção: o painel e o programa estão em versões diferentes. Clique em \"Reiniciar o programa e recarregar\"; se continuar, em \"Procurar atualização\".");
  const caixa = $("sobreTexto");
  caixa.innerHTML = "";
  for (const l of linhas) { const d = document.createElement("div"); d.textContent = l; caixa.appendChild(d); }
}
atualizarSobre();
async function esperarServidor() {
  for (let i = 0; i < 40; i++) {
    await dormir(1000);
    try { const r = await fetch(SERVICO + "/ping"); if (r.ok) return true; } catch (e) { /* ainda reiniciando */ }
  }
  return false;
}
async function ytMostrarEstado() {
  try {
    const r = await (await falar(SERVICO + "/youtube/estado", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    if (r.ref) {
      const d = new Date(r.ref.quando * 1000);
      $("ytEstado").textContent = "Referência ativa: " + r.ref.n + " Shorts analisados em " + d.toLocaleDateString("pt-BR") +
        ". Duração típica dos que bombaram: " + Math.round(r.ref.p25) + " a " + Math.round(r.ref.p75) + " s.";
    } else if (r.chave) $("ytEstado").textContent = "Chave salva. Clique em Atualizar para buscar a referência.";
  } catch (e) { /* servidor ainda subindo */ }
}
$("btnYt").addEventListener("click", async () => {
  globalMostrar("Buscando Shorts no YouTube (uns 20 segundos)...");
  try {
    const r = await chamar("/youtube/atualizar", { chave: $("ytChave").value.trim() });
    $("ytChave").value = "";
    await ytMostrarEstado();
    globalMostrar("Pronto! Analisei " + r.ref.n + " Shorts. A próxima busca de virais já usa isso.");
  } catch (e) { globalMostrar(String(e.message || e), true); }
});
ytMostrarEstado();
$("menuYt").addEventListener("click", () => {
  const abrir = $("corpoYt").style.display === "none";
  $("corpoYt").style.display = abrir ? "block" : "none";
  $("setaYt").textContent = abrir ? "▾" : "▸";
});
$("btnBuscarAtual").addEventListener("click", async () => {
  const mostrar = (t, e) => { window.mostrarGlobal ? 0 : 0; $("msgAtual").textContent = t; $("msgAtual").style.color = e ? "#ff8a80" : "#9a9a9a"; globalMostrar(t, e); };
  mostrar("Procurando atualização online...");
  try {
    const v = await (await falar(SERVICO + "/atualizacao/verificar")).json();
    if (!v.ok) return mostrar(v.erro, true);
    if (!v.disponivel) return mostrar("Você já está na versão mais nova (" + v.atual + ").");
    mostrar("Baixando a versão " + v.nova + "...");
    const a = await (await falar(SERVICO + "/atualizacao/aplicar", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    if (!a.ok) return mostrar(a.erro || "Falha ao atualizar.", true);
    mostrar("Versão " + a.nova + " instalada. Reiniciando...");
    await dormir(1500);
    if (!(await esperarServidor())) return mostrar("O programa local não voltou. Use o atalho 'PODCAST PRO - Reiniciar servidor'.", true);
    location.reload();
  } catch (e) { mostrar("Não consegui atualizar: " + (e && e.message ? e.message : e), true); }
});
$("abaAvancado").addEventListener("click", atualizarSobre);
$("btnAtualizar").addEventListener("click", async () => {
  mostrar("Reiniciando o programa local...");
  try {
    await fetch(SERVICO + "/reiniciar", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } catch (e) { /* já desligou */ }
  let voltou = false;
  for (let i = 0; i < 30 && !voltou; i++) {
    await dormir(1000);
    try { const r = await fetch(SERVICO + "/ping"); voltou = r.ok; } catch (e) { voltou = false; }
  }
  mostrar(voltou ? "Programa local reiniciado. Recarregando o painel..." : "O programa local não voltou. Use o atalho 'PODCAST PRO - Reiniciar servidor'.", !voltou);
  if (!voltou) return;
  await dormir(600);
  try { location.reload(); } catch (e) { mostrar("Programa local reiniciado. Para ver o painel novo, feche e abra o painel.", false); }
});


// --- Galeria de estilos de legenda (cartões com imagem) -------------------------------
(function () {
  const sel = $("estEstilo"), gal = $("galeria");
  if (!sel || !gal) return;
  let assinatura = "", todos = false;
  function cartao(o) {
    const card = document.createElement("div");
    card.className = "modelo" + (o.value === sel.value ? " sel" : "");
    const semImagem = () => { const d = document.createElement("div"); d.className = "sem"; d.textContent = "modelo"; return d; };
    if (!/\.mogrt$/i.test(o.value)) { // só o template escolhido à mão não tem imagem
      const im = document.createElement("img");
      im.src = SERVICO + "/painel/img/" + o.value.replace(/ /g, "_") + ".png" + (window.ppVerImg ? "?v=" + window.ppVerImg : "");
      im.onerror = () => { if (im.parentNode) im.parentNode.replaceChild(semImagem(), im); };
      card.appendChild(im);
    } else card.appendChild(semImagem());
    const nome = document.createElement("div"); nome.className = "nome"; nome.textContent = o.textContent;
    card.appendChild(nome);
    card.addEventListener("click", () => { sel.value = o.value; desenhar(); try { if (window.ppEscolheuEstilo) window.ppEscolheuEstilo(o.value); } catch (e) { /* segue */ } });
    return card;
  }
  function desenhar() {
    const ops = Array.from(sel.options);
    const ass = ops.map((o) => o.value + "|" + o.textContent).join(";") + "#" + sel.value + "#" + (window.ppVerImg || 0) + todos;
    if (ass === assinatura) return;
    assinatura = ass;
    gal.innerHTML = "";
    const caixa = document.createElement("div"); caixa.className = "favoritos";
    const POUCOS = 6, atual = ops.find((o) => o.value === sel.value);
    let lista = todos ? ops : ops.slice(0, POUCOS);
    if (atual && !lista.includes(atual)) lista = lista.slice(0, POUCOS - 1).concat([atual]); // o escolhido aparece sempre
    lista.forEach((o) => caixa.appendChild(cartao(o)));
    gal.appendChild(caixa);
    if (ops.length > POUCOS) {
      const b = document.createElement("div"); b.className = "mini"; b.textContent = todos ? "Mostrar menos" : "Ver todos os modelos (" + ops.length + ")";
      b.addEventListener("click", () => { todos = !todos; desenhar(); });
      gal.appendChild(b);
    }
    // nos modelos de frase a palavra forte já é colorida, e no arquivo do Premiere não dá para mudar a cor
    const frase = !!atual && atual.hasAttribute("data-frase");
    $("opDestaque").style.display = frase || /\.mogrt$/i.test(sel.value) ? "none" : "flex";
    $("dicaForte").style.display = frase ? "block" : "none";
  }
  desenhar();
  setInterval(desenhar, 1200); // acompanha os estilos que a pessoa criar
})();


// ---- Editar o texto de uma legenda Criativo (clipe selecionado na timeline) ----
(function () {
  const msg = (t, e) => { const m = $("msgEditLeg"); if (m) { m.textContent = t; m.style.color = e ? "#ff8a80" : "#9a9a9a"; } };
  const nomeArq = (c) => String(c).split(/[\\/]/).pop();
  async function selecionada() {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) throw new Error("Abra a sequência primeiro.");
    const sel = await seq.getSelection();
    const itens = await sel.getTrackItems();
    if (!itens || !itens.length) throw new Error("Clique numa legenda na timeline primeiro.");
    const it = itens[0];
    const pi = await it.getProjectItem();
    const nome = pi.name;
    const ini = (await it.getStartTime()).seconds, fim = (await it.getEndTime()).seconds;
    let trilha = -1;
    const nV = await seq.getVideoTrackCount();
    for (let i = 0; i < nV && trilha < 0; i++) {
      const lista = await (await seq.getVideoTrack(i)).getTrackItems(1, false);
      for (const c of lista) {
        if (Math.abs((await c.getStartTime()).seconds - ini) < 0.02 && (await (await c.getProjectItem()).name) === nome) { trilha = i; break; }
      }
    }
    if (trilha < 0) throw new Error("Não achei a trilha desse clipe.");
    return { ppro, projeto, seq, nome, ini, fim, trilha };
  }
  $("btnLerLeg").addEventListener("click", async () => {
    try {
      const s = await selecionada();
      const info = await chamar("/legenda/info", { nome: s.nome });
      $("txtEditLeg").value = info.texto;
      msg("Texto carregado (" + info.estilo + "). Edite e clique em Aplicar.");
    } catch (e) { msg(e && e.message ? e.message : String(e), true); }
  });
  $("btnAplicarLeg").addEventListener("click", async () => {
    let etapa = "começar";
    try {
      const novo = $("txtEditLeg").value.trim();
      if (!novo) return msg("Escreva o texto novo.", true);
      const s = await selecionada();
      etapa = "ler o estilo da legenda";
      const info = await chamar("/legenda/info", { nome: s.nome });
      etapa = "desenhar a legenda nova";
      msg("Desenhando...");
      let LARG = 1920, ALT = 1080;
      try { const fs = await s.seq.getFrameSize(); if (fs && fs.width > 0) { LARG = fs.width; ALT = fs.height; } } catch (e) { /* padrão */ }
      const ov = await chamar("/legendas_overlay", {
        estilo: info.estilo, w: LARG, h: ALT, fps: 30, separado: true,
        blocos: [{ a: 0, b: Math.max(0.4, s.fim - s.ini), texto: novo }],
      });
      etapa = "importar";
      const nn = nomeArq(ov.itens[0].arquivo);
      const imp = await importarLegendas(s.ppro, s.projeto, [ov.itens[0].arquivo]);
      const item = imp.porNome.get(nn) || null;
      if (!item) throw new Error("o Premiere não importou a legenda nova");
      etapa = "trocar na timeline";
      const ed = await s.ppro.SequenceEditor.getEditor(s.seq);
      const t = await s.ppro.TickTime.createWithSeconds(s.ini);
      await executar(s.projeto, "Legenda: trocar texto", () => ed.createOverwriteItemAction(item, t, s.trilha, 0));
      let org = "";
      try { org = textoOrganizar(await organizarLegendas(s.ppro, s.projeto, true)); } catch (e) { /* opcional */ }
      msg("Pronto: legenda trocada. (Ctrl+Z desfaz.)" + org);
    } catch (e) { msg("Erro ao " + etapa + ": " + (e && e.message ? e.message : e), true); }
  });
})();


// ---- Corrigir o texto de TODAS as legendas Criativo de uma vez ----
(function () {
  const msg = (t, e) => { const m = $("msgTodasLeg"); if (m) { m.textContent = t; m.style.color = e ? "#ff8a80" : "#9a9a9a"; } };
  const nomeArq = (c) => String(c).split(/[\\/]/).pop();
  let lista = [];   // [{ nome, ini, fim, trilha, texto }]
  async function lerTodas() {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) throw new Error("Abra a sequência primeiro.");
    const nV = await seq.getVideoTrackCount();
    const achados = [];
    for (let i = 0; i < nV; i++) {
      const itens = await (await seq.getVideoTrack(i)).getTrackItems(1, false);
      for (const c of itens) {
        const nome = (await (await c.getProjectItem()).name) || "";
        if (/^leg\d+_/.test(nome)) {
          achados.push({ nome, ini: (await c.getStartTime()).seconds, fim: (await c.getEndTime()).seconds, trilha: i, item: c });
        }
      }
    }
    achados.sort((a, b) => a.ini - b.ini);
    return { ppro, projeto, seq, achados };
  }
  const fmt = (t) => { const m = Math.floor(t / 60), sg = t - m * 60; return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0") + ":" + sg.toFixed(1).padStart(4, "0"); };
  let ctx = null;
  function desenharLista() {
    const c = $("listaLeg");
    c.innerHTML = "";
    lista.forEach((x, i) => {
      const lin = document.createElement("div"); lin.className = "lin"; lin.dataset.ini = x.ini.toFixed(2); lin.dataset.nome = x.nome || "";
      const tc = document.createElement("div"); tc.className = "tc"; tc.title = "Ir para este ponto da timeline";
      tc.innerHTML = fmt(x.ini) + "<br>" + fmt(x.fim);
      tc.addEventListener("click", async () => {
        try { await ctx.seq.setPlayerPosition(await ctx.ppro.TickTime.createWithSeconds(x.ini)); } catch (e) { msg("Não consegui mover o cursor: " + (e && e.message ? e.message : e), true); }
      });
      const tx = document.createElement("textarea"); tx.rows = 2; tx.className = "tx"; tx.value = x.atual; tx.disabled = !x.estilo || !!x.removido;
      const marcar = () => { lin.classList.toggle("mudou", !!x.novo || !!x.tempoMudou || x.atual.trim() !== x.texto); lin.classList.toggle("removida", !!x.removido); };
      tx.addEventListener("input", () => { x.atual = tx.value; marcar(); });
      marcar();
      const mais = document.createElement("div"); mais.className = "mais"; mais.textContent = "+";
      mais.title = "Dividir esta legenda: cria uma nova logo abaixo (ela ocupa a segunda metade do tempo)";
      mais.style.visibility = x.estilo ? "visible" : "hidden";
      mais.addEventListener("click", () => {
        if (x.fim - x.ini < 0.8) return msg("Essa legenda é curta demais para dividir.", true);
        const meio = Math.round(((x.ini + x.fim) / 2) * 100) / 100;
        const nova = { nome: "", ini: meio, fim: x.fim, trilha: x.trilha, texto: "", atual: "", estilo: x.estilo, novo: true };
        x.fim = meio; x.tempoMudou = true;
        lista.splice(i + 1, 0, nova);
        desenharLista();
        const campos = document.querySelectorAll("#listaLeg .tx");
        if (campos[i + 1]) campos[i + 1].focus();
        msg("Nova legenda criada abaixo. Escreva o texto e clique em Aplicar.");
      });
      const menos = document.createElement("div"); menos.className = "menos"; menos.textContent = x.removido ? "↺" : "−";
      menos.title = x.removido ? "Desfazer a exclusão" : "Excluir esta legenda";
      menos.style.visibility = x.estilo ? "visible" : "hidden";
      menos.addEventListener("click", () => {
        if (x.novo) {  // legenda criada agora: some e devolve o tempo para a anterior
          const ant = lista[i - 1];
          if (ant && Math.abs(ant.fim - x.ini) < 0.02) ant.fim = x.fim;
          lista.splice(i, 1);
        } else x.removido = !x.removido;
        desenharLista();
        msg(x.removido ? "Legenda marcada para excluir. Clique em Aplicar." : "Ok.");
      });
      lin.appendChild(tc); lin.appendChild(tx); lin.appendChild(mais); lin.appendChild(menos); c.appendChild(lin);
    });
  }
  async function carregar() {
    msg("Lendo as legendas...");
    const s = await lerTodas();
    ctx = s;
    if (!s.achados.length) { lista = []; desenharLista(); return msg("Não achei legendas Criativo nessa sequência.", true); }
    const r = await chamar("/legenda/info_lote", { nomes: s.achados.map((a) => a.nome) });
    const semTexto = r.infos.filter((x) => !x).length;
    lista = s.achados.map((a, i) => { const t = r.infos[i] ? r.infos[i].texto : ""; return { ...a, texto: t, atual: t, estilo: r.infos[i] ? r.infos[i].estilo : null }; });
    desenharLista();
    msg(lista.length + " legendas carregadas." + (semTexto ? " " + semTexto + " sem texto guardado (feitas por versão antiga): não serão alteradas." : "") + " Corrija e clique em Aplicar. Use o + para dividir uma legenda em duas.");
  }
  $("btnLerTodas").addEventListener("click", async () => {
    try { await carregar(); } catch (e) { msg(e && e.message ? e.message : String(e), true); }
  });
  $("btnAplicarTodas").addEventListener("click", async () => {
    let etapa = "começar";
    try {
      if (!lista.length) return msg("Clique primeiro em Carregar.", true);
      const linhas = lista.map((x) => x.atual);
      if (lista.some((x) => x.novo && !x.removido && !x.atual.trim())) return msg("Escreva o texto de todas as legendas novas (linhas roxas vazias) antes de aplicar.", true);
      const mudadas = [];
      lista.forEach((x, i) => { const n = x.atual.trim(); if (x.estilo && !x.removido && n && (x.novo || x.tempoMudou || n !== x.texto)) mudadas.push(i); });
      const removidas = lista.filter((x) => x.removido && !x.novo);
      if (!mudadas.length && !removidas.length) return msg("Nenhuma linha foi alterada.");
      etapa = "desenhar as legendas";
      msg("Desenhando " + mudadas.length + " legenda(s)...");
      const s = await lerTodas();
      // confere que a linha do clipe continua sendo o mesmo clipe (nome e início)
      const mapa = new Map(s.achados.map((a) => [a.nome + "@" + a.ini.toFixed(2), a]));
      let LARG = 1920, ALT = 1080;
      try { const fs = await s.seq.getFrameSize(); if (fs && fs.width > 0) { LARG = fs.width; ALT = fs.height; } } catch (e) { /* padrão */ }
      const porEstilo = {};
      for (const i of mudadas) (porEstilo[lista[i].estilo] = porEstilo[lista[i].estilo] || []).push(i);
      const novos = new Map(); // índice -> arquivo
      for (const est of Object.keys(porEstilo)) {
        const idx = porEstilo[est];
        const ov = await chamar("/legendas_overlay", {
          estilo: est, w: LARG, h: ALT, fps: 30, separado: true,
          blocos: idx.map((i, k) => ({ a: k * 10, b: k * 10 + Math.max(0.4, lista[i].fim - lista[i].ini), texto: linhas[i].trim() })),
        });
        ov.itens.forEach((x, k) => novos.set(idx[k], x.arquivo));
      }
      etapa = "importar as legendas novas";
      const { porNome } = await importarLegendas(s.ppro, s.projeto, Array.from(novos.values()));
      const ed = await s.ppro.SequenceEditor.getEditor(s.seq);
      let feitas = 0;
      const falhas = [];
      for (const [i, arq] of novos) {
        const item = porNome.get(nomeArq(arq));
        const alvo = lista[i].novo ? { ini: lista[i].ini, trilha: lista[i].trilha } : mapa.get(lista[i].nome + "@" + lista[i].ini.toFixed(2));
        if (!item || !alvo) { falhas.push(i + 1); continue; }
        etapa = "trocar a legenda " + (i + 1);
        const t = await s.ppro.TickTime.createWithSeconds(alvo.ini);
        await executar(s.projeto, "Legenda: corrigir texto", () => ed.createOverwriteItemAction(item, t, alvo.trilha, 0));
        feitas++;
        if (feitas % 5 === 0) msg("Trocando as legendas: " + feitas + " de " + novos.size + "...");
      }
      // atualiza a lista com os novos nomes/textos: peça para carregar de novo
      let excluidas = 0;
      if (removidas.length) {
        etapa = "excluir as legendas marcadas";
        try {
          const sel = await s.seq.createEmptySelection();
          for (const r of removidas) {
            const alvo = mapa.get(r.nome + "@" + r.ini.toFixed(2));
            if (alvo && alvo.item) { await sel.addItem(alvo.item, true); excluidas++; }
          }
          await executar(s.projeto, "Legenda: excluir", () => ed.createRemoveItemsAction(sel, false, s.ppro.Constants.MediaType.VIDEO));
        } catch (e) { falhas.push("exclusão: " + (e && e.message ? e.message : e) + " (apague na timeline com a tecla Delete)"); excluidas = 0; }
      }
      await dormir(1500);
      let org = "";
      try { org = textoOrganizar(await organizarLegendas(s.ppro, s.projeto, true)); } catch (e) { /* opcional */ }
      let aviso = "";
      try { await carregar(); } catch (e) { aviso = " (não consegui recarregar a lista: clique em Todas as legendas)"; }
      msg("Pronto: " + feitas + " legenda(s) corrigida(s)" + (excluidas ? ", " + excluidas + " excluída(s)" : "") + "." + (falhas.length ? " Não trocadas (linhas): " + falhas.join(", ") + " (o clipe foi movido; carregue de novo)." : "") + " A lista foi recarregada. (Ctrl+Z desfaz.)" + org + aviso);
    } catch (e) { msg("Erro ao " + etapa + ": " + (e && e.message ? e.message : e), true); }
  });
})();


// ---- Ao clicar numa legenda Criativo na timeline, o texto já aparece no painel ----
(function () {
  let ultima = "";
  let ocupado = false;
  const aba = () => { const e = $("txtEditLeg"); return e && e.offsetParent !== null; };
  async function olhar() {
    if (ocupado || !aba()) return;
    ocupado = true;
    try {
      const ppro = require("premierepro");
      const projeto = await ppro.Project.getActiveProject();
      const seq = projeto && (await projeto.getActiveSequence());
      if (!seq) return;
      const sel = await seq.getSelection();
      const itens = await sel.getTrackItems();
      if (!itens || !itens.length) { ultima = ""; return; }
      const it = itens[0];
      const nome = (await (await it.getProjectItem()).name) || "";
      if (!/^leg\d+_/.test(nome)) return;
      const ini = (await it.getStartTime()).seconds;
      const chave = nome + "@" + ini.toFixed(2);
      if (chave === ultima) return;
      ultima = chave;
      let info = null;
      try { info = await chamar("/legenda/info", { nome }); } catch (e) { info = null; }
      const campo = $("txtEditLeg");
      if (info && $("areaTodas").style.display !== "block" && window.abrirEdicaoLegenda) window.abrirEdicaoLegenda("uma");
      if (info && campo) { campo.value = info.texto; const m = $("msgEditLeg"); if (m) { m.textContent = "Legenda selecionada (" + info.estilo + "). Edite o texto e clique em Aplicar."; m.style.color = "#9a9a9a"; } }
      // lista completa: carrega sozinha na primeira vez e destaca a linha da legenda clicada
      if (!document.querySelector("#listaLeg .lin") && $("areaTodas").style.display === "block") { $("btnLerTodas").click(); await dormir(2500); }
      document.querySelectorAll("#listaLeg .lin").forEach((l) => {
        const eh = l.dataset.nome === nome && l.dataset.ini === ini.toFixed(2);
        l.style.outline = eh ? "2px solid #7c4dff" : "";
        if (eh) l.scrollIntoView({ block: "nearest" });
      });
    } catch (e) { /* sem seleção ou sem sequência: ignora */ }
    finally { ocupado = false; }
  }
  setInterval(olhar, 900);
})();


// ---- Editar legendas: dois botões coloridos que abrem a área de edição correspondente ----
(function () {
  const uma = $("areaUma"), todas = $("areaTodas"), bUma = $("btnLerLeg"), bTodas = $("btnLerTodas");
  if (!uma || !todas) return;
  window.abrirEdicaoLegenda = (qual) => {
    uma.style.display = qual === "uma" ? "block" : "none";
    todas.style.display = qual === "todas" ? "block" : "none";
    bUma.classList.toggle("ativo", qual === "uma");
    bTodas.classList.toggle("ativo", qual === "todas");
  };
  bUma.addEventListener("click", () => window.abrirEdicaoLegenda("uma"));
  bTodas.addEventListener("click", () => window.abrirEdicaoLegenda("todas"));
})();


// a barra de andamento some com um clique depois que a ação termina
$("carregando").addEventListener("click", () => { if (!CARREGANDO.ativo) $("carregando").style.display = "none"; });


// versão atual ao lado do nome do painel
(async function () {
  try {
    const r = await fetch(SERVICO + "/ping");
    const d = await r.json();
    if ($("verPainel") && d && d.versao) $("verPainel").textContent = "v" + d.versao;
  } catch (e) { /* programa local ainda iniciando */ }
})();

// Botão: organiza o que já está no projeto (move as soltas para a pasta e tira as não usadas)
(function () {
  const b = $("btnOrganizarLeg");
  if (!b) return;
  b.addEventListener("click", () => semPressa(async () => {
    const m = $("msgOrgLeg");
    try {
      const ppro = require("premierepro");
      const projeto = await ppro.Project.getActiveProject();
      if (m) m.textContent = "Organizando...";
      const r = await organizarLegendas(ppro, projeto, true);
      const txt = textoOrganizar(r).trim() || "Nada para organizar: as legendas já estão na pasta e em uso.";
      if (m) m.textContent = txt;
      mostrar(txt);
    } catch (e) { if (m) m.textContent = "Erro: " + (e && e.message ? e.message : e); mostrar("Erro ao organizar as legendas: " + (e && e.message ? e.message : e), true); }
  }));
})();

// Menu "Avançado" da aba Legendas (abre e fecha)
(function () {
  const m = $("menuLegAv");
  if (!m) return;
  m.addEventListener("click", () => {
    const aberto = $("corpoLegAv").style.display !== "none";
    $("corpoLegAv").style.display = aberto ? "none" : "block";
    $("setaLegAv").textContent = aberto ? "▸" : "▾";
  });
})();

// ===================== Criador de estilos de legenda =====================
(function () {
  const botao = $("btnCriarEstilo"), caixa = $("criador"), sel = $("estEstilo");
  if (!botao || !caixa) return;
  window.ppEstilosImg = window.ppEstilosImg || new Set();
  const CORES = ["#FFFFFF", "#E0E0E0", "#9E9E9E", "#555555", "#000000", "#FFD700", "#FFB000", "#FF8A00", "#FF5A36", "#FF1744", "#B71C1C", "#FF28C8",
    "#E040FB", "#B09CFF", "#7C4DFF", "#3D5AFE", "#2979FF", "#00B0FF", "#00E5FF", "#1DE9B6", "#7CFF6B", "#C6FF00", "#00C853", "#795548"];
  const ANIMS = [["pop", "Pulo (aparece crescendo)"], ["fade", "Surgir suave"], ["subir", "Subir"], ["descer", "Descer"],
                 ["zoom", "Zoom (de perto para o normal)"], ["quicar", "Quicar"], ["digitar", "Digitar (letra por letra)"], ["nenhuma", "Sem animação"]];
  let fontes = [], estilos = [], E = null, timerPrevia = null, aberto = false;

  const hex2rgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h).trim()); if (!m) return null; const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const rgb2hex = (c) => "#" + (c || [255, 255, 255]).map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("").toUpperCase();
  const linhaPadrao = (i) => ({ f: "Poppins-Bold", tam: 8, y: Math.min(90, 40 + i * 14), x: 50, cor: "#FFFFFF", caixa: false, rot: 0,
    contorno: { on: false, cor: "#000000", larg: 6 }, sombra: { on: true, forca: 65 },
    tarja: { on: false, cor: "#000000", opac: 75, raio: 25 }, brilho: { on: false, cor: "#FFD700", forca: 80 } });

  function doDef(def) { // definição do servidor -> estado do editor
    return {
      linhas: def.linhas.map((l) => ({
        f: l.f, tam: Math.round(l.tam * 1000) / 10, y: Math.round(l.y * 100), x: Math.round((l.x === undefined ? 0.5 : l.x) * 100),
        cor: rgb2hex(l.cor), caixa: !!l.caixa, rot: l.rot || 0,
        contorno: l.contorno && l.contorno.ligada !== false ? { on: true, cor: rgb2hex(l.contorno.cor || [0, 0, 0]), larg: Math.round((l.contorno.larg || 0.06) * 100) } : { on: false, cor: "#000000", larg: 6 },
        sombra: l.sombra && l.sombra.ligada === false ? { on: false, forca: 65 } : { on: true, forca: Math.round(((l.sombra && l.sombra.opac) || 0.65) * 100) },
        tarja: l.tarja && l.tarja.ligada !== false ? { on: true, cor: rgb2hex(l.tarja.cor || [0, 0, 0]), opac: Math.round((l.tarja.opac === undefined ? 0.75 : l.tarja.opac) * 100), raio: Math.round((l.tarja.raio || 0.25) * 100) } : { on: false, cor: "#000000", opac: 75, raio: 25 },
        brilho: l.brilho && l.brilho.ligada !== false ? { on: true, cor: rgb2hex(l.brilho.cor || l.cor), forca: Math.round((l.brilho.forca === undefined ? 0.8 : l.brilho.forca) * 100) } : { on: false, cor: "#FFD700", forca: 80 },
      })),
      anim: Object.assign({ entrada: "pop", duracao: 0.28, atraso: 0.07, saida: "fade" }, def.anim || {}),
    };
  }
  function ordenarPorProfundidade(d, def) { // a lista do editor segue a profundidade (de cima = na frente)
    d.linhas.forEach((l, i) => { l.uid = i; });
    const pil = def.anim && def.anim.pilha;
    if (Array.isArray(pil) && pil.length === d.linhas.length) d.linhas = d.linhas.map((l, i) => [pil[i], l]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    return d;
  }
  function ordemEntrada() { // ordem em que as linhas aparecem na animação (não muda ao reordenar a profundidade)
    E.linhas.forEach((l, i) => { if (l.uid === undefined) l.uid = 100 + i; });
    return E.linhas.slice().sort((a, b) => a.uid - b.uid);
  }
  function paraDef() { // estado -> definição para o servidor
    return {
      linhas: ordemEntrada().map((l) => {
        const o = { f: l.f, tam: l.tam / 100, y: l.y / 100, x: l.x / 100, cor: hex2rgb(l.cor) || [255, 255, 255], caixa: l.caixa, rot: l.rot };
        if (l.contorno.on) o.contorno = { cor: hex2rgb(l.contorno.cor) || [0, 0, 0], larg: l.contorno.larg / 100 };
        o.sombra = l.sombra.on ? { opac: l.sombra.forca / 100 } : { ligada: false };
        if (l.tarja.on) o.tarja = { cor: hex2rgb(l.tarja.cor) || [0, 0, 0], opac: l.tarja.opac / 100, raio: l.tarja.raio / 100, pad: 0.25 };
        if (l.brilho.on) o.brilho = { cor: hex2rgb(l.brilho.cor) || [255, 215, 0], forca: l.brilho.forca / 100, raio: 0.25 };
        return o;
      }),
      anim: E.anim,
    };
  }
  let ULTIMA_PREVIA = "";
  function destaqueIdx() { // posições (na ordem de entrada) das linhas marcadas, para a moldura na prévia
    const marc = (E.marc || []).map((m) => E.linhas[m]).filter(Boolean);
    const alvo = marc.length ? marc : (E.sel >= 0 && E.linhas[E.sel] ? [E.linhas[E.sel]] : []);
    const ordem = ordemEntrada();
    return alvo.map((l) => ordem.indexOf(l)).filter((k) => k >= 0);
  }
  function agendarPrevia(semReiniciar) {
    if (MODO_CRIATIVO) { agendarPreviaC(); return; }
    if (semReiniciar && timerPrevia) return; // durante o arraste/segurar, atualiza a cada 250 ms
    if (timerPrevia) clearTimeout(timerPrevia);
    timerPrevia = setTimeout(async () => {
      timerPrevia = null;
      try {
        const rp = await chamar("/estilo/previa", { def: paraDef(), formato: E.formato || "h", guias: !!E.guias });
        if (!ARRASTE) { E.caixas = rp.caixas || []; montarMolduras(); }
        const im = $("edPrevia");
        ULTIMA_PREVIA = SERVICO + "/painel/img/prev_editor.png?t=" + Date.now();
        if (im) { im.src = ULTIMA_PREVIA; ajustarPalco("edMoldura", "edPrevia", "edOverlay"); setTimeout(() => { ajustarPalco("edMoldura", "edPrevia", "edOverlay"); montarMolduras(); }, 120); }
      } catch (e) { const m = $("edMsg"); if (m) m.textContent = "Prévia: " + (e && e.message ? e.message : e); }
    }, 250);
  }

  // ---- seleção direto na prévia: moldura em volta das linhas marcadas, arrastar para mover, cantos para mudar o tamanho ----
  let ARRASTE = null;
  const geoPrevia = () => {
    const im = $("edPrevia"); if (!im || !im.offsetWidth) return null;
    const w = im.offsetWidth, vert = im.getAttribute("data-vert") === "1";
    return { w, h: w * (vert ? 16 / 9 : 9 / 16) };
  };
  const linhasSelecionadas = () => {
    const m = (E.marc || []).map((i) => E.linhas[i]).filter(Boolean);
    return m.length ? m : (E.sel >= 0 && E.linhas[E.sel] ? [E.linhas[E.sel]] : []);
  };
  function montarMolduras() {
    const ov = $("edOverlay"), g = geoPrevia();
    if (!ov || !g || !E) return;
    ov.innerHTML = "";
    const ord = ordemEntrada(), sel = linhasSelecionadas();
    (E.caixas || []).forEach((cx) => {
      const l = ord[cx.k];
      if (!l || sel.indexOf(l) < 0) return;
      const x0 = cx.x0 * g.w - 4, y0 = cx.y0 * g.h - 4, x1 = cx.x1 * g.w + 4, y1 = cx.y1 * g.h + 4;
      const fr = el("div"); fr.style.position = "absolute"; fr.style.left = Math.round(x0) + "px"; fr.style.top = Math.round(y0) + "px";
      fr.style.width = Math.max(4, Math.round(x1 - x0)) + "px"; fr.style.height = Math.max(4, Math.round(y1 - y0)) + "px";
      fr.style.border = "2px solid #ffd60a"; fr.style.boxSizing = "border-box";
      ov.appendChild(fr);
      for (const [qx, qy] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
        const h = el("div"); h.style.position = "absolute"; h.style.width = "10px"; h.style.height = "10px"; h.style.left = Math.round(qx - 5) + "px"; h.style.top = Math.round(qy - 5) + "px";
        h.style.backgroundColor = "#ffffff"; h.style.border = "2px solid #ffd60a"; h.style.boxSizing = "border-box";
        ov.appendChild(h);
      }
    });
  }
  function aoApertarPrevia(ev) {
    const g = geoPrevia(), ov = $("edOverlay"); if (!g || !ov || !E) return;
    try { ev.preventDefault(); } catch (e) { /* segue */ }
    const r = ov.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
    const ord = ordemEntrada(); let sel = linhasSelecionadas();
    const caixaDe = (l) => (E.caixas || []).find((c) => ord[c.k] === l);
    let modo = null, ref = null;
    for (const l of sel) { // cantos das linhas selecionadas = mudar tamanho
      const c = caixaDe(l); if (!c) continue;
      for (const [qx, qy] of [[c.x0, c.y0], [c.x1, c.y0], [c.x0, c.y1], [c.x1, c.y1]]) {
        if (Math.abs(px - qx * g.w) <= 11 && Math.abs(py - qy * g.h) <= 11) { modo = "escala"; ref = c; break; }
      }
      if (modo) break;
    }
    if (!modo) { // clicou numa linha? (a da frente primeiro)
      let achou = null;
      for (const l of E.linhas) {
        const c = caixaDe(l); if (!c) continue;
        if (px >= c.x0 * g.w - 6 && px <= c.x1 * g.w + 6 && py >= c.y0 * g.h - 6 && py <= c.y1 * g.h + 6) { achou = l; break; }
      }
      if (!achou) { E.marc = []; montarMolduras(); desenhar(); agendarPrevia(); return; }
      if (sel.indexOf(achou) < 0) { E.marc = [E.linhas.indexOf(achou)]; sel = [achou]; montarMolduras(); }
      modo = "mover";
    }
    const alvos = sel.map((l) => { const c = caixaDe(l); return { l, c, c0: c ? { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 } : null, x0: l.x, y0: l.y, tam0: l.tam }; });
    const centro = ref ? { x: (ref.x0 + ref.x1) / 2 * g.w, y: (ref.y0 + ref.y1) / 2 * g.h } : null;
    ARRASTE = { modo, g, px0: px, py0: py, alvos, centro, r0: centro ? Math.max(8, Math.hypot(px - centro.x, py - centro.y)) : 1, ov };
    document.addEventListener("mousemove", aoMoverPrevia);
    document.addEventListener("mouseup", aoSoltarPrevia);
  }
  function aoMoverPrevia(ev) {
    const A = ARRASTE; if (!A) return;
    const r = A.ov.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
    if (A.modo === "mover") {
      for (const a of A.alvos) {
        a.l.x = Math.max(5, Math.min(95, Math.round(a.x0 + (px - A.px0) / A.g.w * 100)));
        a.l.y = Math.max(5, Math.min(95, Math.round(a.y0 + (py - A.py0) / A.g.h * 100)));
        if (a.c) { const dx = (a.l.x - a.x0) / 100, dy = (a.l.y - a.y0) / 100; a.c.x0 = a.c0.x0 + dx; a.c.x1 = a.c0.x1 + dx; a.c.y0 = a.c0.y0 + dy; a.c.y1 = a.c0.y1 + dy; }
      }
    } else {
      const f = Math.max(0.2, Math.min(6, Math.hypot(px - A.centro.x, py - A.centro.y) / A.r0));
      for (const a of A.alvos) {
        a.l.tam = Math.max(2, Math.min(30, Math.round(a.tam0 * f * 2) / 2));
        if (a.c) {
          const fr = a.l.tam / a.tam0, cx = (a.c0.x0 + a.c0.x1) / 2, cy = (a.c0.y0 + a.c0.y1) / 2, hw = (a.c0.x1 - a.c0.x0) / 2 * fr, hh = (a.c0.y1 - a.c0.y0) / 2 * fr;
          a.c.x0 = cx - hw; a.c.x1 = cx + hw; a.c.y0 = cy - hh; a.c.y1 = cy + hh;
        }
      }
    }
    montarMolduras();
    agendarPrevia(true);
  }
  function aoSoltarPrevia() {
    document.removeEventListener("mousemove", aoMoverPrevia);
    document.removeEventListener("mouseup", aoSoltarPrevia);
    if (!ARRASTE) return;
    ARRASTE = null;
    desenhar(); agendarPrevia();
  }

  // ---- componentes ----
  function el(tag, cls, txt) { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; }
  // controle numérico: barra de rolagem + caixinha com o número (dá para arrastar ou digitar)
  function stepper(obj, chave, min, max, passo, sufixo, casas) {
    const w = el("div", "stp");
    // barra própria (o controle nativo do Premiere pula para as pontas)
    const barra = el("div"); barra.style.width = "120px"; barra.style.height = "20px"; barra.style.position = "relative"; barra.style.flexShrink = "0";
    const trilho = el("div"); trilho.style.position = "absolute"; trilho.style.left = "0px"; trilho.style.right = "0px"; trilho.style.top = "9px"; trilho.style.height = "3px"; trilho.style.backgroundColor = "#555566"; trilho.style.borderRadius = "2px";
    const preench = el("div"); preench.style.position = "absolute"; preench.style.left = "0px"; preench.style.top = "9px"; preench.style.height = "3px"; preench.style.backgroundColor = "#7b61ff"; preench.style.borderRadius = "2px";
    const bola = el("div"); bola.style.position = "absolute"; bola.style.top = "3px"; bola.style.width = "14px"; bola.style.height = "14px"; bola.style.borderRadius = "7px"; bola.style.backgroundColor = "#e6e6f0";
    barra.appendChild(trilho); barra.appendChild(preench); barra.appendChild(bola);
    const posicionar = (v) => {
      const f = max > min ? (v - min) / (max - min) : 0;
      const x = Math.max(0, Math.min(1, f)) * 106;
      bola.style.left = x + "px"; preench.style.width = (x + 7) + "px";
    };
    posicionar(obj[chave]);
    const caixaNum = document.createElement("input");
    caixaNum.type = "text"; caixaNum.style.width = "52px"; caixaNum.style.height = "32px"; caixaNum.style.padding = "2px 4px"; caixaNum.style.marginLeft = "6px"; caixaNum.style.textAlign = "center";
    const fmt = (v) => Number(v).toFixed(casas || 0).replace(".", ",");
    caixaNum.value = fmt(obj[chave]);
    const aplicar = (v) => { obj[chave] = Math.max(min, Math.min(max, Math.round(v * 1000) / 1000)); agendarPrevia(); };
    const doMouse = (ev) => {
      const r = barra.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (ev.clientX - r.left - 7) / Math.max(1, r.width - 14)));
      let v = min + f * (max - min);
      v = Math.round(v / passo) * passo;
      aplicar(v); caixaNum.value = fmt(obj[chave]); posicionar(obj[chave]);
    };
    let arrastando = false;
    barra.addEventListener("mousedown", (ev) => { arrastando = true; doMouse(ev); });
    document.addEventListener("mousemove", (ev) => { if (arrastando) doMouse(ev); });
    document.addEventListener("mouseup", () => { arrastando = false; });
    caixaNum.addEventListener("change", () => {
      const v = parseFloat(String(caixaNum.value).replace(",", "."));
      if (isFinite(v)) { aplicar(v); posicionar(obj[chave]); }
      caixaNum.value = fmt(obj[chave]);
    });
    w.appendChild(barra); w.appendChild(caixaNum);
    if (sufixo) { const sf = el("div", "v", sufixo.trim()); sf.style.width = "20px"; sf.style.marginLeft = "3px"; w.appendChild(sf); }
    return w;
  }
  function linha(rotulo, controle) { const r = el("div", "ed-lin"); r.appendChild(el("div", "rt", rotulo)); r.appendChild(controle); return r; }
  // botão redondo liga/desliga: círculo com uma bolinha dentro quando está ligado
  function bolinha(ligado, aoClicar) {
    const c = el("div"); c.style.width = "18px"; c.style.height = "18px"; c.style.borderRadius = "9px"; c.style.display = "flex"; c.style.alignItems = "center"; c.style.justifyContent = "center"; c.style.cursor = "pointer"; c.style.marginRight = "6px";
    const pintar = (on) => { c.style.border = "2px solid " + (on ? "#7b61ff" : "#8a8a9c"); c.innerHTML = ""; if (on) { const d = el("div"); d.style.width = "8px"; d.style.height = "8px"; d.style.borderRadius = "4px"; d.style.backgroundColor = "#7b61ff"; c.appendChild(d); } };
    let on = !!ligado; pintar(on);
    c.addEventListener("click", () => { on = !on; pintar(on); aoClicar(on); });
    return c;
  }
  function simNao(obj, chave, aoMudar) {
    return bolinha(obj[chave], (on) => { obj[chave] = on; if (aoMudar) aoMudar(); agendarPrevia(); });
  }
  function campoCor(obj, chave) {
    const w = el("div");
    const topo = el("div"); topo.style.display = "flex"; topo.style.alignItems = "center";
    const i = document.createElement("input"); i.type = "text"; i.value = obj[chave]; i.style.width = "100px"; i.style.height = "32px"; i.style.padding = "2px 6px";
    const aplicarCor = (c) => { obj[chave] = c; i.value = c; amostra.style.backgroundColor = c; agendarPrevia(); };
    const amostra = el("div"); amostra.style.width = "26px"; amostra.style.height = "26px"; amostra.style.borderRadius = "13px"; amostra.style.border = "1px solid #77778a"; amostra.style.marginLeft = "8px"; amostra.style.backgroundColor = obj[chave];
    i.addEventListener("change", () => { if (hex2rgb(i.value)) aplicarCor("#" + i.value.replace("#", "").toUpperCase()); else i.value = obj[chave]; });
    // conta-gotas: pega a cor de qualquer lugar da tela (clique na cor desejada; Esc cancela)
    const gota = el("div", "ed-btn"); gota.style.margin = "0 0 0 8px"; gota.style.padding = "3px 8px"; gota.style.width = "auto";
    const icone = document.createElement("img"); icone.src = SERVICO + "/icone/conta_gotas.png"; icone.style.width = "22px"; icone.style.height = "22px";
    gota.appendChild(icone);
    let ativo = null;
    const parar = () => { if (ativo) { clearInterval(ativo.t); ativo = null; chamar("/cor_tela", { modo: "fim" }).catch(() => {}); } gota.style.backgroundColor = ""; };
    gota.addEventListener("click", () => {
      if (ativo) { parar(); i.value = obj[chave]; amostra.style.backgroundColor = obj[chave]; return; }
      gota.style.backgroundColor = "#6a58e0";
      chamar("/cor_tela", { modo: "inicio" }).catch(() => {});
      const est = { viuSolto: false, ocupado: false, inicio: Date.now(), t: null };
      ativo = est;
      est.t = setInterval(async () => {
        if (est.ocupado) return; est.ocupado = true;
        try {
          const r = await chamar("/cor_tela", {});
          if (ativo !== est) return;
          amostra.style.backgroundColor = r.cor; i.value = r.cor;
          if (r.esc || Date.now() - est.inicio > 60000) { parar(); i.value = obj[chave]; amostra.style.backgroundColor = obj[chave]; }
          else if (!r.clicando) est.viuSolto = true;
          else if (est.viuSolto) { parar(); aplicarCor(r.cor); }
        } catch (e) { parar(); i.value = obj[chave]; const m = $("edMsg"); if (m) m.textContent = "Conta-gotas: " + (e && e.message ? e.message : e); }
        est.ocupado = false;
      }, 90);
    });
    topo.appendChild(i); topo.appendChild(amostra); topo.appendChild(gota);
    w.appendChild(topo);
    for (let r = 0; r < CORES.length; r += 12) { // duas fileiras de 12 cores
      const sw = el("div", "sws");
      CORES.slice(r, r + 12).forEach((c) => {
        const q = el("div", "sw"); q.style.backgroundColor = c;
        q.addEventListener("click", () => aplicarCor(c));
        sw.appendChild(q);
      });
      w.appendChild(sw);
    }
    return w;
  }

  function selecionar(opcoes, valor, aoMudar, largura) {
    const s = document.createElement("select");
    if (largura) s.style.width = largura;
    for (const [v, n] of opcoes) { const o = document.createElement("option"); o.value = v; o.textContent = n; s.appendChild(o); }
    s.value = valor;
    s.addEventListener("change", () => aoMudar(s.value));
    return s;
  }

  const urlFonte = (id) => SERVICO + "/fonte/img?id=" + encodeURIComponent(id);

  // escolha de fonte com a amostra de cada uma (a lista mostra o nome escrito na própria fonte)
  function seletorFonte(l) {
    const w = el("div");
    const atual = el("div", "ed-fonte");
    const pintarAtual = () => {
      atual.innerHTML = "";
      if (fontes.some((f) => f.id === l.f)) { const im = document.createElement("img"); im.src = urlFonte(l.f); atual.appendChild(im); }
      else atual.textContent = l.f;
      atual.appendChild(el("div", "seta", "▾"));
    };
    pintarAtual();
    const lista = el("div", "ed-flista"); lista.style.display = "none";
    let filtro = "", rodada = 0;
    const pintarLista = () => {
      lista.innerHTML = "";
      const busca = document.createElement("input"); busca.type = "text"; busca.placeholder = "Buscar fonte..."; busca.value = filtro;
      busca.addEventListener("change", () => { filtro = busca.value.trim().toLowerCase(); pintarLista(); });
      lista.appendChild(busca);
      const achadas = fontes.filter((f) => !filtro || f.nome.toLowerCase().indexOf(filtro) >= 0);
      const minha = ++rodada;
      let n = 0;
      const lote = () => {
        if (minha !== rodada || lista.style.display === "none") return;
        achadas.slice(n, n + 15).forEach((f) => {
          const it = el("div", "ed-fitem" + (f.id === l.f ? " sel" : ""));
          const im = document.createElement("img"); im.src = urlFonte(f.id); it.appendChild(im);
          it.addEventListener("click", () => { l.f = f.id; lista.style.display = "none"; rodada++; pintarAtual(); agendarPrevia(); });
          lista.appendChild(it);
        });
        n += 15;
        if (n < achadas.length) setTimeout(lote, 350); // vai carregando as outras sozinho
      };
      lote();
      if (!achadas.length) lista.appendChild(el("div", "dica", "Nenhuma fonte encontrada."));
    };
    atual.addEventListener("click", () => {
      const abrir = lista.style.display === "none";
      lista.style.display = abrir ? "block" : "none";
      if (abrir) pintarLista(); else rodada++;
    });
    w.appendChild(atual); w.appendChild(lista);
    return w;
  }

  // opções de uma linha (aparecem só para a linha escolhida)
  function opcoesLinha(l, i, semRemover, semPosicao) {
    const c = el("div", "ed-opc");
    c.appendChild(el("div", "rt", "Fonte")); c.lastChild.style.fontSize = "14px";
    c.appendChild(seletorFonte(l));
    c.appendChild(linha("Tamanho", stepper(l, "tam", 2, 30, 0.5, "%", 1)));
    if (!semPosicao) c.appendChild(linha("Altura na tela", stepper(l, "y", 5, 95, 1, "%")));
    if (!semPosicao) c.appendChild(linha("Posição lateral", stepper(l, "x", 10, 90, 1, "%")));
    if (!semPosicao) c.appendChild(linha("Inclinação", stepper(l, "rot", -30, 30, 1, "°")));
    c.appendChild(linha("Tudo em MAIÚSCULAS", simNao(l, "caixa")));
    c.appendChild(el("div", "rt", "Cor do texto")); c.lastChild.style.fontSize = "14px";
    c.appendChild(campoCor(l, "cor"));
    const efeito = (chave, rotulo, extra) => {
      const blk = el("div");
      blk.appendChild(linha(rotulo, simNao(l[chave], "on", () => { desenhar(); })));
      if (l[chave].on) extra(blk, l[chave]);
      c.appendChild(blk);
    };
    efeito("contorno", "Contorno nas letras", (b, o) => { b.appendChild(campoCor(o, "cor")); b.appendChild(linha("Espessura", stepper(o, "larg", 1, 20, 1, "%"))); });
    efeito("sombra", "Sombra", (b, o) => { b.appendChild(linha("Intensidade", stepper(o, "forca", 10, 100, 5, "%"))); });
    efeito("tarja", "Tarja atrás do texto", (b, o) => { b.appendChild(campoCor(o, "cor")); b.appendChild(linha("Opacidade", stepper(o, "opac", 10, 100, 5, "%"))); b.appendChild(linha("Cantos arredondados", stepper(o, "raio", 0, 60, 5, "%"))); });
    efeito("brilho", "Brilho (glow)", (b, o) => { b.appendChild(campoCor(o, "cor")); b.appendChild(linha("Intensidade", stepper(o, "forca", 10, 100, 5, "%"))); });
    if (!semRemover && E.linhas.length > 1) {
      const x = el("div", "ed-btn verm", "Remover esta linha");
      x.addEventListener("click", () => { E.linhas.splice(i, 1); E.marc = []; E.sel = Math.max(0, i - 1); desenhar(); agendarPrevia(); });
      c.appendChild(x);
    }
    return c;
  }

  let PALCO_W = 0;
  function ajustarPalco(idMold, idImg, idOv) { // palco 16:9 fixo; o vertical fica centralizado dentro dele
    const m = $(idMold), im = $(idImg); if (!m || !im) return;
    const W = m.offsetWidth; if (!W) return;
    PALCO_W = W;
    const H = Math.round(W * 9 / 16), vert = im.getAttribute("data-vert") === "1";
    m.style.height = H + "px";
    const iw = vert ? Math.round(H * 9 / 16) : W, esq = vert ? Math.round((W - iw) / 2) : 0;
    im.style.width = iw + "px"; im.style.height = H + "px"; im.style.marginLeft = esq + "px";
    im.style.maxWidth = iw + "px"; im.style.maxHeight = H + "px";
    try { im.setAttribute("width", String(iw)); im.setAttribute("height", String(H)); } catch (e) { /* segue */ }
    const ov = idOv ? $(idOv) : null;
    if (ov) { ov.style.left = esq + "px"; ov.style.top = "0px"; ov.style.width = iw + "px"; ov.style.height = H + "px"; }
  }
  // troca horizontal/vertical e liga/desliga guias SEM redesenhar a aba (assim a página não pula)
  function trocarFormatoLeve(st, v, botoes, idMold, idImg, idOv) {
    st.formato = v;
    botoes.forEach(([b, vv]) => { b.style.backgroundColor = vv === v ? "#4a3fa0" : ""; });
    const im = $(idImg); if (im) im.setAttribute("data-vert", v === "v" ? "1" : "0");
    ajustarPalco(idMold, idImg, idOv);
    const ov = idOv ? $(idOv) : null; if (ov) ov.innerHTML = "";
  }
  let MODO_CRIATIVO = false;
  function desenhar() { // redesenha sem o painel "pular": guarda a rolagem e reserva o espaço da prévia
    if (MODO_CRIATIVO) { desenharC(); return; }
    const y0 = rolagem();
    desenharInterno();
    ajustarPalco("edMoldura", "edPrevia", "edOverlay");
    montarMolduras();
    const volta = () => rolarPara(y0);
    volta(); setTimeout(volta, 60); setTimeout(volta, 350);
  }
  function desenharInterno() {
    if (E.sel === undefined || E.sel >= E.linhas.length) E.sel = 0;
    if (E.sel < -1) E.sel = -1;
    caixa.innerHTML = "";
    const topo = el("div", "ed-card");
    topo.appendChild(el("div", "ed-tit", "Criar um estilo"));
    const blocoSalvar = () => { // nome + botão salvar (nome sempre junto do Salvar)
      const w = el("div"); w.style.marginTop = "8px";
      const r = el("div", "rt", "Nome do estilo"); r.style.fontSize = "14px"; r.style.margin = "0"; w.appendChild(r);
      const campo = document.createElement("input"); campo.type = "text"; campo.className = "edNomeCampo"; campo.value = E.nome || ""; campo.placeholder = "Ex.: Meu estilo 1";
      campo.addEventListener("input", () => { E.nome = campo.value; for (const o of Array.from(document.querySelectorAll(".edNomeCampo"))) if (o !== campo) o.value = campo.value; });
      w.appendChild(campo);
      const bt = el("div", "ed-btn verde", "💾 Salvar estilo"); bt.style.marginTop = "8px";
      bt.addEventListener("click", () => salvarEstilo(bt));
      w.appendChild(bt);
      return w;
    };
    const fila = el("div"); fila.style.display = "flex";
    for (const [m, n] of [["novo", "Novo"], ["existente", "Usar um existente"]]) {
      const b = el("div", "ed-btn", n); b.style.width = "auto"; b.style.paddingLeft = "14px"; b.style.paddingRight = "14px"; b.style.marginRight = "6px";
      if (E.modo === m) b.style.backgroundColor = "#4a3fa0";
      b.addEventListener("click", () => {
        if (m === "novo") {
          if (E.modo === "novo") E.modo = null;
          else E = { nome: E.nome, base: "", editando: null, modo: "novo", sel: 0, marc: [], linhas: [linhaPadrao(0), linhaPadrao(1)], anim: { entrada: "pop", duracao: 0.28, atraso: 0.07, saida: "fade" } };
        } else E.modo = E.modo === "existente" ? null : "existente";
        desenhar(); agendarPrevia();
      });
      fila.appendChild(b);
    }
    topo.appendChild(fila);
    if (E.modo === "existente") {
      const bases = [["", "Escolha um estilo..."]].concat(estilos.map((e) => [e.nome, e.nome + (e.usuario ? " (meu)" : "")]));
      const sb = selecionar(bases, E.base || "", (v) => { if (v) carregarBase(v); });
      sb.style.marginTop = "8px"; topo.appendChild(sb);
      topo.appendChild(blocoSalvar());
    } else if (E.modo === "novo") topo.appendChild(blocoSalvar());
    caixa.appendChild(topo);
    const prev = el("div", "ed-card");
    prev.appendChild(el("div", "ed-tit", "Prévia (como a legenda fica parada)"));
    // formato do vídeo: horizontal ou vertical
    const fm = el("div"); fm.style.display = "flex"; fm.style.marginBottom = "6px";
    const botoesF = [];
    for (const [v, n] of [["h", "Vídeo horizontal"], ["v", "Vídeo vertical"]]) {
      const b = el("div", "ed-btn", n); b.style.marginRight = "6px"; b.style.width = "auto"; b.style.paddingLeft = "10px"; b.style.paddingRight = "10px";
      if ((E.formato || "h") === v) { b.style.backgroundColor = "#4a3fa0"; b.style.color = "#ffffff"; }
      botoesF.push([b, v]);
      b.addEventListener("click", () => { trocarFormatoLeve(E, v, botoesF, "edMoldura", "edPrevia", "edOverlay"); agendarPrevia(); });
      fm.appendChild(b);
    }
    const bg = el("div", "ed-btn", E.guias ? "Guias: ligadas" : "Guias: desligadas"); bg.style.width = "auto"; bg.style.paddingLeft = "10px"; bg.style.paddingRight = "10px";
    if (E.guias) { bg.style.backgroundColor = "#4a3fa0"; }
    bg.addEventListener("click", () => { E.guias = !E.guias; bg.textContent = E.guias ? "Guias: ligadas" : "Guias: desligadas"; bg.style.backgroundColor = E.guias ? "#4a3fa0" : ""; agendarPrevia(); });
    fm.appendChild(bg);
    prev.appendChild(fm);
    const moldura = el("div"); moldura.id = "edMoldura"; moldura.style.position = "relative";
    const vert = E.formato === "v";
    if (PALCO_W) moldura.style.height = Math.round(PALCO_W * 9 / 16) + "px"; // altura fixa: trocar horizontal/vertical não mexe na página
    const im = document.createElement("img"); im.id = "edPrevia"; im.className = "ed-prev"; im.setAttribute("data-vert", vert ? "1" : "0");
    im.style.display = "block";
    if (ULTIMA_PREVIA) im.src = ULTIMA_PREVIA; // mantém a imagem anterior até a nova ficar pronta (sem piscar)
    moldura.appendChild(im);
    const ovl = el("div"); ovl.id = "edOverlay"; ovl.style.position = "absolute"; ovl.style.left = "0px"; ovl.style.top = "0px";
    ovl.addEventListener("mousedown", aoApertarPrevia);
    moldura.appendChild(ovl);
    // setas dentro da prévia: movem a linha selecionada (ou todas, se nenhuma estiver aberta)
    let segurando = null;
    const pararSeta = () => { if (segurando) { clearTimeout(segurando); clearInterval(segurando); segurando = null; desenhar(); agendarPrevia(); } };
    document.addEventListener("mouseup", pararSeta);
    const mover = (dx, dy, continuo) => {
      const marcadas = E.linhas.filter((l, k) => (E.marc || []).indexOf(k) >= 0);
      const alvo = marcadas.length ? marcadas : ((E.sel >= 0 && E.linhas[E.sel]) ? [E.linhas[E.sel]] : E.linhas);
      if (!dx && !dy) {
        const mx = alvo.reduce((a, l) => a + l.x, 0) / alvo.length, my = alvo.reduce((a, l) => a + l.y, 0) / alvo.length;
        dx = 50 - mx; dy = 50 - my;
      }
      for (const l of alvo) { l.x = Math.max(5, Math.min(95, Math.round(l.x + dx))); l.y = Math.max(5, Math.min(95, Math.round(l.y + dy))); }
      E.msgMov = (alvo.length === 1 ? "1 linha" : alvo.length === E.linhas.length ? "Todas as linhas" : alvo.length + " linhas") + ": esquerda " + Math.round(alvo[0].x) + "%, altura " + Math.round(alvo[0].y) + "%";
      if (continuo) { agendarPrevia(true); return; }
      desenhar(); agendarPrevia();
    };
    const setas = [["↖", -3, -3], ["↑", 0, -3], ["↗", 3, -3], ["←", -3, 0], ["●", 0, 0], ["→", 3, 0], ["↙", -3, 3], ["↓", 0, 3], ["↘", 3, 3]];
    setas.forEach(([t, dx, dy], n) => {
      const r = Math.floor(n / 3), c = n % 3;
      const b = el("div", "", t);
      b.style.position = "absolute"; b.style.width = "26px"; b.style.height = "26px"; b.style.lineHeight = "26px"; b.style.textAlign = "center";
      b.style.right = (6 + (2 - c) * 28) + "px"; b.style.bottom = (6 + (2 - r) * 28) + "px";
      b.style.backgroundColor = "rgba(20,20,30,0.75)"; b.style.color = "#ffffff"; b.style.borderRadius = "6px"; b.style.cursor = "pointer"; b.style.fontSize = "14px";
      b.addEventListener("mousedown", (ev) => {
        ev.stopPropagation(); pararSeta();
        mover(dx, dy, true);
        if (!dx && !dy) { desenhar(); return; }
        segurando = setTimeout(() => { segurando = setInterval(() => mover(dx, dy, true), 90); }, 350);
      });
      moldura.appendChild(b);
    });
    prev.appendChild(moldura);
    const nm = (E.marc || []).length; const dica = el("div", "rt", (E.msgMov ? E.msgMov + ". " : "") + (nm ? "As setas movem as " + nm + " linha(s) marcada(s)." : E.sel >= 0 ? "As setas movem a Linha " + (E.sel + 1) + " (a que está aberta)." : "As setas movem todas as linhas juntas.")); dica.style.fontSize = "14px"; dica.style.marginTop = "6px";
    prev.appendChild(dica);

    caixa.appendChild(prev);

    // linhas: clique numa para abrir as opções dela
    const cl = el("div", "ed-card");
    const titL = el("div", "ed-tit", "Linhas do texto"); cl.appendChild(titL);
    const exp = el("div", "rt", "Clique na linha para marcá-la (as setas da prévia movem as marcadas). A seta ▸ abre as opções. Arraste o ≡ para mudar a profundidade: a de cima fica na frente das outras."); exp.style.fontSize = "14px"; cl.appendChild(exp);
    const limpar = (ev) => { if ((E.marc || []).length && (ev.target === cl || ev.target === titL || ev.target === exp || ev.target === caixa)) { E.marc = []; desenhar(); agendarPrevia(); } };
    cl.addEventListener("click", limpar); caixa.addEventListener("click", limpar);
    const itens = [];
    const iniciarArraste = (de) => { // arrastar pela alça ≡: solta onde quiser na lista (cima = na frente)
      let alvo = de;
      const onde = (ev) => { let k = itens.length - 1; for (let n = 0; n < itens.length; n++) { const r = itens[n].getBoundingClientRect(); if (ev.clientY < r.top + r.height / 2) { k = n; break; } } return k; };
      const marcar = (k) => itens.forEach((e, n) => { e.style.borderColor = n === k ? "#ffd60a" : ""; });
      marcar(de);
      const mover = (ev) => { alvo = onde(ev); marcar(alvo); };
      const soltar = () => {
        document.removeEventListener("mousemove", mover); document.removeEventListener("mouseup", soltar);
        if (alvo === de) { desenhar(); return; }
        const sel = E.sel >= 0 ? E.linhas[E.sel] : null; const marc = (E.marc || []).map((m) => E.linhas[m]);
        const t = E.linhas.splice(de, 1)[0]; E.linhas.splice(alvo, 0, t);
        if (sel) E.sel = E.linhas.indexOf(sel);
        E.marc = marc.map((l) => E.linhas.indexOf(l));
        desenhar(); agendarPrevia();
      };
      document.addEventListener("mousemove", mover); document.addEventListener("mouseup", soltar);
    };
    E.linhas.forEach((l, i) => {
      const nf = (fontes.find((f) => f.id === l.f) || { nome: l.f }).nome;
      const marcada = (E.marc || []).indexOf(i) >= 0;
      const it = el("div", "ed-item" + (marcada ? " sel" : ""));
      it.style.display = "flex"; it.style.alignItems = "center";
      const tx = el("div", "", (marcada ? "✓ " : "") + "Linha " + (i + 1) + "   ·   " + nf + "   ·   " + l.tam + "%"); tx.style.flex = "1";
      it.appendChild(tx);
      const alca = el("div", "", "≡"); alca.style.width = "24px"; alca.style.height = "24px"; alca.style.lineHeight = "24px"; alca.style.textAlign = "center"; alca.style.fontSize = "20px"; alca.style.color = "#8a8a9c"; alca.style.cursor = "grab"; alca.style.flexShrink = "0";
      alca.addEventListener("mousedown", (ev) => { ev.stopPropagation(); ev.preventDefault(); iniciarArraste(i); });
      const abre = el("div", "", i === E.sel ? "▾" : "▸"); abre.style.width = "30px"; abre.style.height = "28px"; abre.style.lineHeight = "28px"; abre.style.textAlign = "center"; abre.style.marginLeft = "4px"; abre.style.color = i === E.sel ? "#b9acff" : "#8a8a9c"; abre.style.fontSize = "22px";
      abre.addEventListener("click", (ev) => { ev.stopPropagation(); E.sel = (E.sel === i) ? -1 : i; desenhar(); agendarPrevia(); });
      it.appendChild(abre);
      itens.push(it);
      it.addEventListener("click", () => { // clicar na linha marca/desmarca (as setas movem as marcadas)
        const m = E.marc || []; const k = m.indexOf(i);
        E.marc = k >= 0 ? m.filter((v) => v !== i) : m.concat([i]);
        desenhar(); agendarPrevia();
      });
      const faixa = el("div"); faixa.style.display = "flex"; faixa.style.alignItems = "center";
      faixa.appendChild(alca); it.style.flex = "1"; faixa.appendChild(it);
      cl.appendChild(faixa);
      if (i === E.sel) cl.appendChild(opcoesLinha(l, i));
    });
    if (E.linhas.length < 5) {
      const mais = el("div", "ed-btn", "+ Adicionar linha");
      mais.addEventListener("click", () => { { const nl = linhaPadrao(E.linhas.length); nl.uid = Math.max(-1, ...E.linhas.map((x) => x.uid === undefined ? -1 : x.uid)) + 1; E.linhas.push(nl); } E.sel = E.linhas.length - 1; desenhar(); agendarPrevia(); });
      cl.appendChild(mais);
    }
    caixa.appendChild(cl);

    const an = el("div", "ed-card");
    const cab = el("div", "ed-tit"); cab.style.display = "flex"; cab.style.alignItems = "center"; cab.style.cursor = "pointer"; cab.style.margin = "0";
    const tt = el("div", "", "Animação"); tt.style.flex = "1";
    const sa = el("div", "", E.animAberta ? "▾" : "▸"); sa.style.fontSize = "22px"; sa.style.color = E.animAberta ? "#b9acff" : "#8a8a9c"; sa.style.paddingRight = "6px";
    cab.appendChild(tt); cab.appendChild(sa);
    cab.addEventListener("click", () => { E.animAberta = !E.animAberta; desenhar(); agendarPrevia(); });
    an.appendChild(cab);
    if (E.animAberta) {
      an.appendChild(selecionar(ANIMS, E.anim.entrada, (v) => { E.anim.entrada = v; agendarPrevia(); }));
      an.appendChild(linha("Velocidade da entrada (s)", stepper(E.anim, "duracao", 0.1, 1.2, 0.05, " s", 2)));
      an.appendChild(linha("Atraso entre linhas (s)", stepper(E.anim, "atraso", 0, 0.4, 0.02, " s", 2)));
      an.appendChild(linha("Saída suave (some devagar)", simNaoSaida({ v: E.anim.saida !== "nenhuma" })));
    }
    caixa.appendChild(an);
    const cNome = el("div", "ed-card");
    cNome.appendChild(el("div", "rt", "Nome do estilo")); cNome.lastChild.style.fontSize = "14px";
    const nome = document.createElement("input"); nome.type = "text"; nome.className = "edNomeCampo"; nome.value = E.nome; nome.placeholder = "Ex.: Meu estilo 1";
    nome.addEventListener("input", () => { E.nome = nome.value; for (const o of Array.from(document.querySelectorAll(".edNomeCampo"))) if (o !== nome) o.value = nome.value; });
    cNome.appendChild(nome);
    const salvar = el("div", "ed-btn verde", "💾 Salvar estilo"); salvar.style.marginTop = "8px";
    salvar.addEventListener("click", () => salvarEstilo(salvar));
    cNome.appendChild(salvar);
    caixa.appendChild(cNome);
    if (E.editando) {
      const ex = el("div", "ed-btn verm", "🗑 Excluir este estilo");
      ex.addEventListener("click", excluirEstilo);
      caixa.appendChild(ex);
    }
    const msg = el("div", "dica"); msg.id = "edMsg"; caixa.appendChild(msg);
  }
  function simNaoSaida(o) {
    return bolinha(o.v, (on) => { E.anim.saida = on ? "fade" : "nenhuma"; agendarPrevia(); });
  }
  const mensagem = (t, erro) => { const m = $("edMsg"); if (m) { m.textContent = t; m.style.color = erro ? "#ff8a80" : "#9a9a9a"; } };

  async function salvarEstilo(botao) {
    try {
      const nome = (E.nome || "").trim();
      if (!nome) {
        // avisa no próprio botão: fica vermelho com a mensagem e o campo do nome também
        if (botao && botao.style) {
          botao.textContent = "⚠ Dê um nome ao estilo primeiro";
          botao.style.backgroundColor = "#b3382c";
          const campos = Array.from(document.querySelectorAll(".edNomeCampo"));
          for (const c of campos) c.style.border = "1px solid #ff6b5e";
          if (campos[0] && campos[0].focus) { try { campos[0].focus(); } catch (e) { /* ok */ } }
          setTimeout(() => {
            botao.textContent = "💾 Salvar estilo"; botao.style.backgroundColor = "";
            for (const c of campos) c.style.border = "";
          }, 2500);
        }
        return mensagem("Dê um nome ao estilo.", true);
      }
      mensagem("Salvando...");
      const r = await chamar("/estilo/salvar", { nome, def: paraDef() });
      await recarregarEstilos();
      window.ppVerImg = Date.now();
      if (sel) sel.value = r.nome;
      E.editando = r.nome; E.nome = r.nome;
      desenhar(); agendarPrevia();
      mensagem("Estilo \"" + r.nome + "\" salvo e escolhido. Ele já aparece na galeria.");
    } catch (e) { mensagem("Não salvei: " + (e && e.message ? e.message : e), true); }
  }
  async function excluirEstilo() {
    try {
      const nome = E.editando;
      await chamar("/estilo/excluir", { nome });
      await recarregarEstilos();
      if (sel && sel.value === nome) sel.value = "Editorial dourado";
      E = { nome: "", base: "", editando: null, modo: "novo", linhas: [linhaPadrao(0), linhaPadrao(1)], anim: { entrada: "pop", duracao: 0.28, atraso: 0.07, saida: "fade" } };
      desenhar(); agendarPrevia();
      mensagem("Estilo \"" + nome + "\" excluído.");
    } catch (e) { mensagem("Não excluí: " + (e && e.message ? e.message : e), true); }
  }

  // mantém a lista de estilos do programa local e as opções da galeria sincronizadas
  async function recarregarEstilos() {
    const r = await (await falar(SERVICO + "/estilos")).json();
    estilos = r.estilos || [];
    const meus = new Set(estilos.filter((e) => e.usuario).map((e) => e.nome));
    if (sel) {
      for (const o of Array.from(sel.options)) if (window.ppEstilosImg.has(o.value) && !meus.has(o.value)) sel.removeChild(o);
      for (const n of meus) {
        if (!Array.from(sel.options).some((o) => o.value === n)) { const o = document.createElement("option"); o.value = n; o.textContent = n; sel.appendChild(o); }
      }
    }
    window.ppEstilosImg = meus;
  }

  function carregarBase(nome) { // abre as opções de um estilo da galeria no criador
    const e = estilos.find((x) => x.nome === nome);
    if (!e) return false;
    const d = ordenarPorProfundidade(doDef(e.def), e.def);
    E = { nome: e.usuario ? e.nome : "", base: e.nome, editando: e.usuario ? e.nome : null, modo: "existente", sel: 0, marc: [], linhas: d.linhas, anim: d.anim };
    desenhar(); agendarPrevia();
    return true;
  }
  window.ppEscolheuEstilo = (nome) => { if (aberto && !MODO_CRIATIVO && E) carregarBase(nome); }; // trocou o estilo na galeria com o criador aberto

  botao.addEventListener("click", async () => {
    aberto = !aberto;
    caixa.style.display = aberto ? "block" : "none";
    botao.textContent = aberto ? "🎨 Fechar o criador de estilos" : "🎨 Criar / editar estilo";
    if (!aberto) return;
    try {
      if (!estilos.length) await recarregarEstilos();
      if (!fontes.length) { try { fontes = (await (await falar(SERVICO + "/estilos/fontes")).json()).fontes || []; } catch (e) { fontes = []; } }
      if (!E) E = { nome: "", base: "", editando: null, modo: "novo", linhas: [linhaPadrao(0), linhaPadrao(1)], anim: { entrada: "pop", duracao: 0.28, atraso: 0.07, saida: "fade" } };
      // se um estilo está escolhido na galeria, já abre com as opções dele para editar
      let carregou = false;
      if (sel && sel.value && sel.value !== E.base && sel.value !== E.editando) carregou = carregarBase(sel.value);
      if (!carregou) { desenhar(); agendarPrevia(); } // o Editorial se monta sozinho conforme a frase: não abre no editor
    } catch (e) { caixa.textContent = "Não consegui abrir o criador: " + (e && e.message ? e.message : e); }
  });

  // =====================  ABA CRIATIVOS  =====================
  const caixaC = $("criativoCaixa");
  const ENTR_IMG = [["fade", "Surgir suave"], ["zoom", "Zoom (de perto para o normal)"], ["subir", "Entra de baixo"], ["descer", "Entra de cima"],
                    ["esquerda", "Entra da esquerda"], ["direita", "Entra da direita"], ["revelar", "Revelar (varredura)"], ["nenhuma", "Sem animação"]];
  const novoTexto = (titulo, tam, y, cor, larg) => ({ titulo, texto: "", larg, linha: Object.assign(linhaPadrao(0), { tam, y, cor }) });
  let C = null, timerC = null, ULTIMA_C = "", PALCO_C = 0, MINI_DE = ""; // MINI_DE: imagem de que a miniatura já foi feita
  const padraoC = () => ({
    imagem: "", nomeImg: "",
    fundo: { escurecer: 40, desfoque: 0, zoomLento: true, entrada: "fade", duracao: 0.6, saida: true },
    textos: [novoTexto("Frase", 7, 45, "#FFFFFF", 78), novoTexto("Referências (opcional, uma por linha)", 4, 72, "#FFB000", 60)],
    anim: { entrada: "subir", duracao: 0.35, atraso: 0.12, saida: "fade", inicio: 0.5 },
    area: { x: 50, y: 50, larg: 80, alt: 50 }, pag: { ativo: false, linhas: 3 }, tempos: [],
    formato: "h", guias: false, abertoT: -1, animAberta: false, io: null,
    sec: { trecho: true, imagem: false, previa: true, textos: true, anim: false }, v: 2,
  });
  const salvarC = () => { try { localStorage.setItem("ppCriativo", JSON.stringify(Object.assign({}, C, { io: null }))); } catch (e) { /* sem armazenamento */ } };
  const carregarC = () => { try { const j = JSON.parse(localStorage.getItem("ppCriativo") || "null"); if (j && j.fundo && j.textos && j.textos.length) return Object.assign(padraoC(), j, { io: null, v: 2, sec: Object.assign(padraoC().sec, j.v === 2 ? j.sec : {}) }); } catch (e) { /* ignora */ } return padraoC(); };

  function linhaParaDefC(l) {
    const o = { f: l.f, tam: l.tam / 100, y: l.y / 100, x: l.x / 100, cor: hex2rgb(l.cor) || [255, 255, 255], caixa: l.caixa, rot: 0 };
    if (l.contorno.on) o.contorno = { cor: hex2rgb(l.contorno.cor) || [0, 0, 0], larg: l.contorno.larg / 100 };
    o.sombra = l.sombra.on ? { opac: l.sombra.forca / 100 } : { ligada: false };
    if (l.tarja.on) o.tarja = { cor: hex2rgb(l.tarja.cor) || [0, 0, 0], opac: l.tarja.opac / 100, raio: l.tarja.raio / 100, pad: 0.25 };
    if (l.brilho.on) o.brilho = { cor: hex2rgb(l.brilho.cor) || [255, 215, 0], forca: l.brilho.forca / 100, raio: 0.25 };
    return o;
  }
  function defC() {
    return {
      imagem: C.imagem, guias: !!C.guias,
      fundo: { escurecer: C.fundo.escurecer / 100, desfoque: C.fundo.desfoque, zoomLento: C.fundo.zoomLento, entrada: C.fundo.entrada, duracao: C.fundo.duracao, saida: C.fundo.saida },
      textos: C.textos.map((t) => ({ texto: t.texto, larg: t.larg / 100, linha: linhaParaDefC(t.linha) })),
      anim: { entrada: C.anim.entrada, duracao: C.anim.duracao, atraso: C.anim.atraso, saida: C.anim.saida, inicio: C.anim.inicio },
      area: { x: C.area.x / 100, y: C.area.y / 100, larg: C.area.larg / 100, alt: C.area.alt / 100 },
      paginas: { ativo: !!C.pag.ativo, linhas: C.pag.linhas },
      tempos: C.tempos || [],
    };
  }
  const msgC = (t, erro) => mostrar(t, erro);
  const fmtT = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0") + "." + String(Math.round((s % 1) * 10) % 10);

  function mostrarMini() {
    const m = $("crMini");
    if (!m) return;
    const pronta = !!C.imagem && MINI_DE === C.imagem;
    m.style.display = pronta ? "block" : "none";
    if (pronta) m.src = SERVICO + "/painel/img/prev_fundo.png?t=" + Date.now();
  }
  function agendarPreviaC() {
    salvarC();
    if (timerC) clearTimeout(timerC);
    timerC = setTimeout(async () => {
      timerC = null;
      try {
        const imagem = C.imagem;
        await chamar("/criativo/previa", { def: defC(), formato: C.formato });
        if (MINI_DE !== imagem) { MINI_DE = imagem; mostrarMini(); }
        ULTIMA_C = SERVICO + "/painel/img/prev_criativo.png?t=" + Date.now();
        const im = $("crPrevia"); if (im) { im.src = ULTIMA_C; ajustarPalco("crMoldura", "crPrevia", null); setTimeout(() => ajustarPalco("crMoldura", "crPrevia", null), 120); }
      } catch (e) { msgC("Prévia: " + (e && e.message ? e.message : e), true); }
    }, 300);
  }

  function desenharC() {
    const y0 = rolagem();
    desenharCInterno();
    ajustarPalco("crMoldura", "crPrevia", null);
    if ($("crMoldura")) PALCO_C = PALCO_W;
    const volta = () => rolarPara(y0);
    volta(); setTimeout(volta, 60); setTimeout(volta, 350);
  }

  // caixa que abre/fecha ao clicar no título (fechada: o conteúdo vai para uma caixa solta, que não aparece)
  const secao = (chave, titulo) => {
    const aberta = C.sec[chave] !== false;
    const card = el("div", "ed-card");
    const cab = el("div"); cab.style.display = "flex"; cab.style.alignItems = "center"; cab.style.cursor = "pointer";
    cab.style.padding = "9px 10px"; cab.style.borderRadius = "8px"; cab.style.backgroundColor = "#2d2d46"; cab.style.marginBottom = aberta ? "6px" : "0";
    const tt = el("div", "", titulo); tt.style.flex = "1"; tt.style.fontSize = "16px"; tt.style.fontWeight = "700"; tt.style.color = "#ffffff";
    const sa = el("div", "", aberta ? "▾" : "▸"); sa.style.fontSize = "22px"; sa.style.color = aberta ? "#b9acff" : "#8a8a9c";
    cab.appendChild(tt); cab.appendChild(sa);
    cab.addEventListener("click", () => { C.sec[chave] = !aberta; salvarC(); desenharC(); });
    card.appendChild(cab);
    caixaC.appendChild(card);
    return aberta ? card : el("div");
  };
  const cartao = (titulo) => { const c = el("div", "ed-card"); c.appendChild(el("div", "ed-tit", titulo)); return c; };
  const miniBtn = (txt, fn, cls) => { const b = el("div", "ed-btn" + (cls ? " " + cls : ""), txt); b.style.width = "auto"; b.style.paddingLeft = "10px"; b.style.paddingRight = "10px"; b.addEventListener("click", fn); return b; };

  function desenharCInterno() {
    caixaC.innerHTML = "";
    // ---- 1. trecho IN/OUT + fala
    const t1 = secao("trecho", "1. Trecho na timeline");
    const info = el("div", "rt", C.io ? "Trecho marcado: " + fmtT(C.io.ini) + " até " + fmtT(C.io.fim) + "  (" + (C.io.fim - C.io.ini).toFixed(1).replace(".", ",") + " s)" : "Na timeline: cursor no começo e tecla I; cursor no fim e tecla O. Depois clique em Ler o trecho marcado.");
    info.style.fontSize = "12px"; info.style.marginBottom = "4px"; t1.appendChild(info);
    const lin1 = el("div"); lin1.style.display = "flex";
    const bLer = miniBtn("Ler o trecho marcado", async () => {
      let r = null, erro = "";
      try { r = await lerInOutC(false); } catch (e) { erro = (e && e.message) ? e.message : String(e); }
      desenharC();
      const nome = C.ioLido ? "\"" + C.ioLido.nome + "\"" : "ativa";
      if (erro) msgC("Não consegui ler o IN/OUT: " + erro, true);
      else if (!r) msgC("Não achei IN/OUT na sequência " + nome + " (li entrada " + fmtT(C.ioLido.pin) + ", saída " + fmtT(C.ioLido.pout) + "). Clique na timeline dessa sequência, marque I e O e leia de novo.", true);
      else await semPressa(escreverFalaC); // leu o trecho: já troca a frase pelo que foi dito nele
    });
    bLer.style.marginRight = "6px"; lin1.appendChild(bLer);
    lin1.appendChild(miniBtn("✍ Escrever o que foi dito", () => semPressa(escreverFalaC), "verde"));
    t1.appendChild(lin1);

    // ---- 2. imagem de fundo
    const t2 = secao("imagem", "2. Imagem de fundo");
    const lin2 = el("div"); lin2.style.display = "flex"; lin2.style.alignItems = "center";
    const bImg = miniBtn(C.imagem ? "Trocar imagem" : "Escolher imagem", escolherImagemC);
    bImg.style.marginRight = "8px"; lin2.appendChild(bImg);
    const mini = document.createElement("img"); mini.id = "crMini"; mini.style.display = "none"; mini.style.height = "48px"; mini.style.maxWidth = "86px";
    mini.style.objectFit = "contain"; mini.style.marginRight = "8px"; lin2.appendChild(mini);
    const nomeI = el("div", "rt", C.imagem ? C.nomeImg : "Sem imagem (usa cor lisa)"); nomeI.style.fontSize = "14px"; nomeI.style.flex = "1"; nomeI.style.minWidth = "0"; nomeI.style.overflow = "hidden"; nomeI.style.textOverflow = "ellipsis"; nomeI.style.whiteSpace = "nowrap"; lin2.appendChild(nomeI);
    if (C.imagem) lin2.appendChild(miniBtn("✕", () => { C.imagem = ""; C.nomeImg = ""; desenharC(); agendarPreviaC(); }));
    t2.appendChild(lin2);
    setTimeout(mostrarMini, 0);
    t2.appendChild(linha("Escurecer a imagem", stepper(C.fundo, "escurecer", 0, 90, 5, "%")));
    t2.appendChild(linha("Desfoque", stepper(C.fundo, "desfoque", 0, 30, 1, "")));
    t2.appendChild(linha("Zoom lento durante o criativo", bolinha(C.fundo.zoomLento, (on) => { C.fundo.zoomLento = on; agendarPreviaC(); })));
    t2.appendChild(linha("Animação de entrada da imagem", selecionar(ENTR_IMG, C.fundo.entrada, (v) => { C.fundo.entrada = v; agendarPreviaC(); }, "190px")));
    t2.appendChild(linha("Duração da entrada (s)", stepper(C.fundo, "duracao", 0.1, 2, 0.1, " s", 1)));
    t2.appendChild(linha("Sumir suave no final", bolinha(C.fundo.saida, (on) => { C.fundo.saida = on; agendarPreviaC(); })));

    // ---- prévia
    const tp = secao("previa", "Prévia");
    const fm = el("div"); fm.style.display = "flex"; fm.style.flexWrap = "wrap"; fm.style.marginBottom = "6px";
    const botoesC = [];
    for (const [v, n] of [["h", "Vídeo horizontal"], ["v", "Vídeo vertical"]]) {
      const b = el("div", "ed-btn", n); b.style.marginRight = "6px"; b.style.width = "auto"; b.style.paddingLeft = "10px"; b.style.paddingRight = "10px";
      if (C.formato === v) { b.style.backgroundColor = "#4a3fa0"; }
      botoesC.push([b, v]);
      b.addEventListener("click", () => { trocarFormatoLeve(C, v, botoesC, "crMoldura", "crPrevia", null); agendarPreviaC(); });
      fm.appendChild(b);
    }
    const bg = el("div", "ed-btn", C.guias ? "Guias: ligadas" : "Guias: desligadas"); bg.style.width = "auto"; bg.style.paddingLeft = "10px"; bg.style.paddingRight = "10px";
    if (C.guias) bg.style.backgroundColor = "#4a3fa0";
    bg.addEventListener("click", () => { C.guias = !C.guias; bg.textContent = C.guias ? "Guias: ligadas" : "Guias: desligadas"; bg.style.backgroundColor = C.guias ? "#4a3fa0" : ""; agendarPreviaC(); });
    fm.appendChild(bg); tp.appendChild(fm);
    const vert = C.formato === "v";
    const mold = el("div"); mold.id = "crMoldura"; mold.style.position = "relative";
    if (PALCO_C) mold.style.height = Math.round(PALCO_C * 9 / 16) + "px";
    const im = document.createElement("img"); im.id = "crPrevia"; im.className = "ed-prev"; im.setAttribute("data-vert", vert ? "1" : "0"); im.style.display = "block";
    if (ULTIMA_C) im.src = ULTIMA_C;
    mold.appendChild(im); tp.appendChild(mold);

    // ---- 3. textos
    const t3 = secao("textos", "3. Textos");
    C.textos.forEach((t, i) => {
      const cab = el("div"); cab.style.display = "flex"; cab.style.alignItems = "center"; cab.style.marginTop = "6px";
      const nome = el("div", "rt", t.titulo); nome.style.flex = "1"; nome.style.fontSize = "14px"; cab.appendChild(nome);
      const ab = el("div", "", C.abertoT === i ? "Mais ajustes ▾" : "Mais ajustes ▸"); ab.style.fontSize = "12px"; ab.style.cursor = "pointer"; ab.style.padding = "2px 6px"; ab.style.color = C.abertoT === i ? "#b9acff" : "#8a8a9c";
      ab.addEventListener("click", () => { C.abertoT = C.abertoT === i ? -1 : i; desenharC(); agendarPreviaC(); });
      cab.appendChild(ab); t3.appendChild(cab);
      const ta = document.createElement("textarea");
      ta.value = t.texto; ta.rows = i === 0 ? 5 : 3; ta.style.fontSize = "16px"; ta.style.lineHeight = "22px"; ta.style.minHeight = (i === 0 ? 120 : 80) + "px"; ta.placeholder = i === 0 ? "Escreva a frase (ou use \"Escrever o que foi dito\")" : "Uma por linha, na ordem dos trechos. Ex.:\nMateus 5:5\nMateus 5:9";
      ta.style.width = "100%"; ta.style.boxSizing = "border-box"; ta.style.backgroundColor = "#0f0f16"; ta.style.color = "#e6e6ee"; ta.style.border = "1px solid #3a3a4c"; ta.style.borderRadius = "8px"; ta.style.padding = "8px";
      ta.addEventListener("input", () => { t.texto = ta.value; agendarPreviaC(); });
      t3.appendChild(ta);
      if (i === 0) { const d0 = el("div", "rt", "Para a referência trocar, separe os trechos do texto com uma linha em branco: o 1º trecho usa a 1ª referência, o 2º usa a 2ª, e assim por diante."); d0.style.fontSize = "13px"; d0.style.color = "#8a8a9c"; t3.appendChild(d0); }
      if (i === 0) {
        t3.appendChild(linha("Entrar por partes, acompanhando a fala", bolinha(C.pag.ativo, (on) => { C.pag.ativo = on; desenharC(); agendarPreviaC(); })));
        if (C.pag.ativo) t3.appendChild(linha("Quantas linhas por vez", stepper(C.pag, "linhas", 1, 8, 1, "")));
        if (C.abertoT === i) {
        const ta2 = el("div", "rt", "Espaço do texto (retângulo verde na prévia, com as guias ligadas)"); ta2.style.fontSize = "14px"; ta2.style.marginTop = "6px"; t3.appendChild(ta2);
        t3.appendChild(linha("Largura do espaço", stepper(C.area, "larg", 30, 90, 5, "%")));
        t3.appendChild(linha("Altura do espaço", stepper(C.area, "alt", 10, 90, 5, "%")));
        t3.appendChild(linha("Posição horizontal", stepper(C.area, "x", 10, 90, 1, "%")));
        t3.appendChild(linha("Posição vertical", stepper(C.area, "y", 10, 90, 1, "%")));
        }
      } else if (C.abertoT === i) t3.appendChild(linha("Largura do texto na tela", stepper(t, "larg", 30, 90, 5, "%")));
      if (C.abertoT === i) t3.appendChild(opcoesLinha(t.linha, i, true, i === 0));
    });

    // ---- animação do texto
    const t4 = secao("anim", "Animação do texto");
    {
      t4.appendChild(selecionar(ANIMS, C.anim.entrada, (v) => { C.anim.entrada = v; agendarPreviaC(); }));
      t4.appendChild(linha("Velocidade da entrada (s)", stepper(C.anim, "duracao", 0.1, 1.2, 0.05, " s", 2)));
      t4.appendChild(linha("Atraso entre linhas (s)", stepper(C.anim, "atraso", 0, 0.4, 0.02, " s", 2)));
      t4.appendChild(linha("Texto começa depois de (s)", stepper(C.anim, "inicio", 0, 3, 0.1, " s", 1)));
      t4.appendChild(linha("Saída suave (some devagar)", bolinha(C.anim.saida !== "nenhuma", (on) => { C.anim.saida = on ? "fade" : "nenhuma"; agendarPreviaC(); })));
    }

    caixaC.appendChild(linha("Arquivo leve (1080p): mais rápido e menor; em sequência 4K o Premiere amplia", bolinha(!!C.leve, (on) => { C.leve = on; salvarC(); })));
  }

  function subirAoTopo() { // para a pessoa ver a barra de carregamento e as mensagens
    rolarPara(0); setTimeout(() => rolarPara(0), 80);
  }
  async function escolherImagemC() {
    try {
      const fs = require("uxp").storage.localFileSystem;
      const arq = await fs.getFileForOpening({ types: ["png", "jpg", "jpeg", "webp", "bmp"] });
      if (!arq) return;
      C.imagem = arq.nativePath; C.nomeImg = String(arq.nativePath).split(/[\\/]/).pop();
      desenharC(); agendarPreviaC();
    } catch (e) { msgC("Não consegui abrir o seletor de imagens: " + (e && e.message ? e.message : e), true); }
  }

  async function seqEInOut() {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = await projeto.getActiveSequence();
    if (!seq) throw new Error("Nenhuma sequência ativa. Clique na sequência na timeline.");
    const s = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
    const fimSeq = await s(() => seq.getEndTime());
    let pin = 0, pout = 0;
    try { pin = await s(() => seq.getInPoint()); pout = await s(() => seq.getOutPoint()); } catch (e) { pin = 0; pout = 0; }
    const ini = Math.max(0, pin), fim = Math.min(pout, fimSeq);
    return { ppro, projeto, seq, s, ini, fim, fimSeq };
  }
  async function lerInOutC(avisar) {
    const r = await seqEInOut();
    C.ioLido = { nome: r.seq.name || "", pin: r.ini || 0, pout: r.fim || 0 };
    if (!(r.fim > r.ini + 0.3)) {
      C.io = null;
      if (avisar) msgC("Marque o trecho na timeline: cursor no começo e tecla I, cursor no fim e tecla O. Depois clique em Ler o trecho marcado.", true);
      return null;
    }
    C.io = { ini: r.ini, fim: r.fim };
    return r;
  }

  async function escreverFalaC() {
    subirAoTopo();
    try {
      const r = await lerInOutC(true);
      if (!r) { desenharC(); return; }
      const { ppro, seq, s, ini, fim } = r;
      const nA = await seq.getAudioTrackCount();
      const escolha = ($("estAudio") && $("estAudio").value) || "auto";
      const clipesDe = async (i) => {
        const tr = await seq.getAudioTrack(i);
        const lista = [];
        for (const it of await tr.getTrackItems(1, false)) {
          let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
          const a = await s(() => it.getStartTime()), b = await s(() => it.getEndTime());
          if (!des && b > ini + 0.05 && a < fim - 0.05) lista.push({ it, a, b });
        }
        return lista;
      };
      let clipes = [], ia = -1;
      if (escolha !== "auto") { ia = parseInt(escolha, 10); clipes = ia < nA ? await clipesDe(ia) : []; }
      else for (let i = 0; i < nA && !clipes.length; i++) { clipes = await clipesDe(i); ia = i; }
      if (!clipes.length) { msgC("Não achei áudio de fala nesse trecho. Confira a trilha de áudio da fala (aba Legendas > Dicionário e mais opções).", true); return; }
      clipes.sort((x, y) => x.a - y.a);
      const partes = [], tempos = [];
      let k = 0;
      for (const c of clipes) {
        k++;
        mostrar("Lendo a fala (clipe " + k + " de " + clipes.length + ", trilha A" + (ia + 1) + ")...\nNa primeira vez pode levar alguns minutos. Não feche o Premiere.");
        const pi = await c.it.getProjectItem();
        const cl = await ppro.ClipProjectItem.cast(pi);
        const arquivo = await cl.getMediaFilePath();
        if (!arquivo) continue;
        const noClipe = await s(() => c.it.getInPoint());
        const a = Math.max(c.a, ini), b = Math.min(c.b, fim);
        const rr = await chamar("/texto_trecho", { path: arquivo, inicio: noClipe + (a - c.a), fim: noClipe + (b - c.a),
          model: "small", device: "cpu", language: "pt" });
        if (rr.texto) partes.push(rr.texto);
        for (const w of (rr.palavras || [])) tempos.push(Math.max(0, c.a + (w.s - noClipe) - ini));
      }
      const texto = partes.join(" ").replace(/\s+/g, " ").trim();
      if (!texto) { msgC("Não encontrei fala nesse trecho.", true); return; }
      C.textos[0].texto = texto;
      C.tempos = tempos.sort((x, y) => x - y);
      C.pag.ativo = true;
      desenharC(); agendarPreviaC();
      msgC("Escrevi o que foi dito (trilha A" + (ia + 1) + ") e deixei o texto entrando por partes, no ritmo da fala. Confira e corrija o texto abaixo, se precisar.");
    } catch (e) { msgC("Não consegui ler a fala: " + (e && e.message ? e.message : e), true); }
  }

  async function criarCriativoC() {
    let etapa = "ler o trecho";
    subirAoTopo();
    try {
      const r = await lerInOutC(true);
      if (!r) { desenharC(); return; }
      const { ppro, projeto, seq, s, ini, fim } = r;
      const dur = fim - ini;
      if (!C.textos.some((t) => t.texto.trim()) && !C.imagem) { msgC("Escolha uma imagem ou escreva um texto.", true); return; }
      etapa = "achar uma trilha de vídeo livre";
      const nV = await seq.getVideoTrackCount();
      const ehCriativo = (n) => /^criativo_\d+\.mov$/i.test(String(n));
      const antigos = []; // criativos feitos antes por este plugin, no mesmo lugar: serão trocados pelo novo
      const bloqueada = new Array(nV).fill(false);
      for (let i = 1; i < nV; i++) {
        const tr = await seq.getVideoTrack(i);
        for (const it of await tr.getTrackItems(1, false)) {
          const a = await s(() => it.getStartTime()), b = await s(() => it.getEndTime());
          if (!(b > ini + 0.05 && a < fim - 0.05)) continue;
          let nome = "";
          try { nome = (await it.getProjectItem()).name; } catch (e) { nome = ""; }
          const sobre = Math.min(b, fim) - Math.max(a, ini);
          if (ehCriativo(nome) && sobre >= 0.5 * Math.min(b - a, fim - ini)) antigos.push({ it, trilha: i });
          else bloqueada[i] = true;
        }
      }
      let iv = -1;
      const preferida = antigos.length ? antigos[0].trilha : -1;
      if (preferida >= 1 && !bloqueada[preferida]) iv = preferida;
      for (let i = nV - 1; i >= 1 && iv < 0; i--) if (!bloqueada[i]) iv = i;
      let criouTrilha = false;
      if (iv < 0) { iv = nV; criouTrilha = true; } // nenhuma livre: ao colocar numa trilha acima da última, o Premiere cria a trilha
      let LARG = 1920, ALT = 1080;
      try { const fs = await seq.getFrameSize(); if (fs && fs.width > 0) { LARG = fs.width; ALT = fs.height; } } catch (e) { /* usa 1920x1080 */ }
      let escalaCr = 100;
      if (C.leve && ALT > 1080) { escalaCr = (ALT / 1080) * 100; LARG = Math.round((LARG * 1080) / ALT / 2) * 2; ALT = 1080; }
      etapa = "desenhar o criativo";
      mostrar("Desenhando o criativo (" + dur.toFixed(1).replace(".", ",") + " s, " + LARG + "x" + ALT + ")...");
      const t0Cr = Date.now();
      const ov = await chamar("/criativo/gerar", { def: defC(), w: LARG, h: ALT, fps: 30, dur });
      const infoCr = " (" + Math.round((Date.now() - t0Cr) / 1000) + " s para desenhar" + (ov.mb ? ", arquivo de " + (ov.mb >= 1000 ? (ov.mb / 1000).toFixed(1).replace(".", ",") + " GB" : Math.round(ov.mb) + " MB") : "") + ")";
      etapa = "importar o criativo";
      mostrar("Colocando o criativo na trilha V" + (iv + 1) + "...");
      const { porNome } = await importarLegendas(ppro, projeto, [ov.arquivo], "Criativos PODCAST PRO");
      const item = porNome.get(String(ov.arquivo).split(/[\\/]/).pop());
      if (!item) throw new Error("o criativo não apareceu no projeto");
      etapa = "colocar na sequência";
      const ed = await ppro.SequenceEditor.getEditor(seq);
      let trocados = 0;
      if (antigos.length) {
        etapa = "tirar o criativo antigo da sequência";
        try {
          const sel = await seq.createEmptySelection();
          for (const x of antigos) { await sel.addItem(x.it, true); trocados++; }
          await executar(projeto, "Criativo: tirar o antigo", () => ed.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.VIDEO));
          await dormir(600);
        } catch (e) { trocados = 0; msgC("Não consegui tirar o criativo antigo (" + (e && e.message ? e.message : e) + "). O novo foi colocado por cima.", true); }
        etapa = "colocar na sequência";
      }
      const tIni = await ppro.TickTime.createWithSeconds(ini);
      await executar(projeto, "Criativo: colocar", () => ed.createOverwriteItemAction(item, tIni, iv, 0));
      if (escalaCr > 100.5) { // arquivo leve numa sequência maior: amplia para encher a tela
        try {
          const nomeArq = String(ov.arquivo).split(/[\\/]/).pop();
          for (const it of await (await seq.getVideoTrack(iv)).getTrackItems(1, false)) {
            const a = await s(() => it.getStartTime());
            let nm = ""; try { nm = (await it.getProjectItem()).name; } catch (e) { nm = ""; }
            if (Math.abs(a - ini) > 0.1 || nm !== nomeArq) continue;
            const esc = (await it.getComponentChain()).getComponentAtIndex(1).getParam(1);
            await executar(projeto, "Criativo: ampliar", () => esc.createSetValueAction(esc.createKeyframe(escalaCr), true));
          }
        } catch (e) { msgC("O criativo leve entrou, mas não consegui ampliar sozinho: em Controles de efeitos, ponha Escala em " + Math.round(escalaCr) + "%.", true); }
      }
      let nV2 = nV;
      try { nV2 = await seq.getVideoTrackCount(); } catch (e) { nV2 = nV; }
      if (criouTrilha && nV2 <= nV) throw new Error("o Premiere não criou a nova trilha de vídeo. Adicione uma trilha de vídeo vazia (botão direito no nome das trilhas > Adicionar trilha) e tente de novo");
      let orgC = "";
      try { orgC = await organizarCriativos(ppro, projeto); } catch (e) { /* opcional */ }
      mostrar((criouTrilha ? "Não havia trilha livre, então criei a V" + (iv + 1) + ". " : "") + (trocados ? "Troquei o criativo antigo pelo novo. " : "") + "Pronto! Criativo de " + dur.toFixed(1).replace(".", ",") + " s na trilha V" + (iv + 1) + " a partir de " + fmtT(ini) + infoCr + ". É um clipe normal: arraste para mover ou puxe a ponta para mudar a duração. (Ctrl+Z desfaz.)" + orgC);
    } catch (e) { const m = "Não consegui criar o criativo (etapa: " + etapa + "): " + (e && e.message ? e.message : e); mostrar(m, true); }
  }
  $("btnCriarCriativo").addEventListener("click", () => { if (C) semPressa(criarCriativoC); });

  async function abrirCriativos() {
    MODO_CRIATIVO = true;
    if (!C) C = carregarC();
    if (!fontes.length) { try { fontes = (await (await falar(SERVICO + "/estilos/fontes")).json()).fontes || []; } catch (e) { fontes = []; } }
    desenharCInterno(); agendarPreviaC();
    subirAoTopo(); // aba nova sempre começa no topo
  }
  Array.from(document.querySelectorAll("#abas .pill")).forEach((b) => b.addEventListener("click", () => {
    if (b.id === "abaCriativos") abrirCriativos(); else MODO_CRIATIVO = false;
  }));

  // estilos já criados aparecem na galeria ao abrir o painel
  (async function () { try { await recarregarEstilos(); } catch (e) { /* programa local ainda iniciando */ } })();
})();


// =====================================================================================
// ---- V2 -----------------------------------------------------------------------------
// =====================================================================================

// guarda/lê escolhas simples deste computador
const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* sem armazenamento */ } };
const lerGuardado = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };

// ---- Podcast: ritmo dos cortes (duração mínima e máxima dos planos)
const RITMOS = {
  natural: { min: 2.0, max: 0 },
  calmo: { min: 4.0, max: 25 },
  ritmado: { min: 2.5, max: 12 },
  energetico: { min: 1.5, max: 7 },
  hiperativo: { min: 1.0, max: 4 },
};
function lerRitmo() {
  const v = ($("pRitmo") && $("pRitmo").value) || "natural";
  return RITMOS[v] || RITMOS.natural;
}
(function () {
  const s = $("pRitmo");
  if (!s) return;
  const g = lerGuardado("ppRitmo");
  if (g && RITMOS[g]) s.value = g;
  s.addEventListener("change", () => guardar("ppRitmo", s.value));
})();

// ---- Legendas: dicionário, cor da palavra falada e revisão do texto antes de criar
function lerDicionario() {
  const t = ($("dicLeg") && $("dicLeg").value) || "";
  return t.split(/\r?\n/).map((l) => l.split("=")).filter((p) => p.length >= 2 && p[0].trim())
    .map((p) => [p[0].trim(), p.slice(1).join("=").trim()]);
}
(function () {
  const d = $("dicLeg");
  if (d) {
    const g = lerGuardado("ppDicionario");
    if (g !== null) d.value = g;
    d.addEventListener("input", () => guardar("ppDicionario", d.value));
  }
  for (const id of ["legDestaque", "legRevisar"]) {
    const s = $(id);
    if (!s) continue;
    const g = lerGuardado("pp_" + id);
    if (g !== null) s.value = g;
    s.addEventListener("change", () => guardar("pp_" + id, s.value));
  }
})();
function corDestaque() {
  const v = ($("legDestaque") && $("legDestaque").value) || "";
  return v ? v.split(",").map(Number) : null;
}
const tc = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");

let REVISAO_ATUAL = null;
if ($("btnRevOk")) $("btnRevOk").addEventListener("click", () => { if (REVISAO_ATUAL) REVISAO_ATUAL(true); });
if ($("btnRevCancelar")) $("btnRevCancelar").addEventListener("click", () => { if (REVISAO_ATUAL) REVISAO_ATUAL(false); });
// mostra todas as frases para corrigir; devolve true (criar) ou false (cancelar)
function revisarLegendas(todas) {
  return new Promise((resolve) => {
    const caixa = $("revisao"), lista = $("listaRev");
    if (!caixa || !lista) return resolve(true);
    while (lista.firstChild) lista.removeChild(lista.firstChild);
    const campos = [];
    todas.forEach((l) => {
      const lin = document.createElement("div"); lin.className = "lin";
      const t = document.createElement("div"); t.className = "tc"; t.textContent = tc(l.seqIni);
      t.title = "Ir até aqui na timeline";
      t.addEventListener("click", async () => {
        try { const ppro = require("premierepro"); const p = await ppro.Project.getActiveProject(); const s = await p.getActiveSequence(); await s.setPlayerPosition(await ppro.TickTime.createWithSeconds(l.seqIni)); } catch (e) { /* segue */ }
      });
      const tx = document.createElement("textarea"); tx.rows = 1; tx.value = l.texto;
      if (l.duvida) tx.className = "duvida";
      lin.appendChild(t); lin.appendChild(tx); lista.appendChild(lin);
      campos.push(tx);
    });
    let feito = false;
    const fechar = (ok) => {
      if (feito) return;
      feito = true;
      if (ok) todas.forEach((l, i) => { const v = campos[i].value.replace(/\s+/g, " ").trim(); if (v) l.texto = v; });
      caixa.style.display = "none";
      REVISAO_ATUAL = null;
      resolve(ok);
    };
    REVISAO_ATUAL = fechar;
    caixa.style.display = "block";
    const nDuv = todas.filter((l) => l.duvida).length;
    mostrar("Revise o texto das " + todas.length + " legendas (aba Legendas)" + (nDuv ? ": " + nDuv + " com borda vermelha merecem atenção." : ".") + "\nDepois clique em \"Criar as legendas\".");
    try { caixa.scrollIntoView(); } catch (e) { /* segue */ }
  });
}

// ---- Silêncios: ritmos prontos e prévia
const RITMOS_SIL = { calmo: { minimo: 14, respiro: 7 }, ritmado: { minimo: 8, respiro: 5 }, energetico: { minimo: 4, respiro: 2 } };
(function () {
  const caixa = $("silRitmos");
  if (!caixa) return;
  const chips = Array.from(caixa.querySelectorAll(".chip"));
  const aplicar = (r) => {
    const cfg = RITMOS_SIL[r];
    if (!cfg) return;
    estado.minimo = cfg.minimo; estado.respiro = cfg.respiro;
    mostrarAjuste("minimo"); mostrarAjuste("respiro");
    chips.forEach((c) => c.classList.toggle("on", c.getAttribute("data-r") === r));
    guardar("ppRitmoSil", r);
  };
  chips.forEach((c) => c.addEventListener("click", () => aplicar(c.getAttribute("data-r"))));
  const g = lerGuardado("ppRitmoSil");
  if (g && RITMOS_SIL[g]) aplicar(g);
})();
if ($("btnSilPrevia")) $("btnSilPrevia").addEventListener("click", () => semPressa(async () => {
  const caminho = await obterCaminho();
  if (!caminho) return;
  try {
    const r = await comRelogio("Calculando a prévia (nada é cortado)...", () => chamar("/silences", {
      path: caminho, noiseDb: lerNumero("limite"), minSilence: lerNumero("minimo"), padding: lerNumero("respiro"),
    }));
    const fica = r.keep.reduce((s, [a, b]) => s + (b - a), 0);
    const tira = Math.max(0, r.duration - fica);
    mostrar("Prévia: " + r.keep.length + " trechos de fala ficam, " + r.silences.length + " pausas saem.\n" +
      "O vídeo vai de " + tc(r.duration) + " para " + tc(fica) + " (tira " + tc(tira) + ", " + Math.round((100 * tira) / Math.max(1, r.duration)) + "%).\n" +
      "Se achar que corta demais, escolha Calmo; de menos, Energético. Depois clique em Cortar silêncios.");
  } catch (e) { mostrar("Erro na prévia:\n" + (e && e.message ? e.message : e), true); }
}));

// ---- Vertical: lembrar formato e acompanhamento
(function () {
  for (const id of ["vFormato", "vSeguir"]) {
    const s = $(id);
    if (!s) continue;
    const g = lerGuardado("pp_" + id);
    if (g !== null) s.value = g;
    s.addEventListener("change", () => guardar("pp_" + id, s.value));
  }
})();
function formatoVertical() {
  const v = (($("vFormato") && $("vFormato").value) || "1080x1920").split("x").map(Number);
  return { LARG: v[0] || 1080, ALT: v[1] || 1920 };
}

// ---- Zoom automático nos cortes ("jump zoom")
// o Premiere devolve a escala "embrulhada": getStartValue() -> { value: { value: 88.9 } }
async function valorEscala(p) {
  for (const f of ["getStartValue", "getValue"]) {
    try {
      if (typeof p[f] !== "function") continue;
      let v = p[f](); if (v && typeof v.then === "function") v = await v;
      for (let k = 0; k < 4 && v && typeof v === "object"; k++) {
        if (v.value !== undefined) v = v.value;
        else if (typeof v.getValue === "function") { v = v.getValue(); if (v && typeof v.then === "function") v = await v; }
        else break;
      }
      const n = Number(v);
      if (isFinite(n) && n > 0) return n;
    } catch (e) { /* tenta o outro */ }
  }
  return null;
}
async function zoomNosCortes(tirar) {
  const ppro = require("premierepro");
  const projeto = await ppro.Project.getActiveProject();
  const seq = await projeto.getActiveSequence();
  if (!seq) return mostrar("Nenhuma sequência ativa.", true);
  const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };
  const iv = parseInt(($("zTrilha") && $("zTrilha").value) || "0", 10);
  const forca = parseFloat(($("zForca") && $("zForca").value) || "118") / 100;
  if (iv >= (await seq.getVideoTrackCount())) return mostrar("A sequência não tem a trilha V" + (iv + 1) + ".", true);
  let a = 0, b = 1e9;
  try { const pin = await sec(() => seq.getInPoint()), pout = await sec(() => seq.getOutPoint()); if (pout > pin + 0.5) { a = pin; b = pout; } } catch (e) { /* tudo */ }
  const itens = await (await seq.getVideoTrack(iv)).getTrackItems(1, false);
  const alvo = [];
  for (const it of itens) {
    let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
    const ini = await sec(() => it.getStartTime()), fim = await sec(() => it.getEndTime());
    if (des || fim <= a || ini >= b) continue;
    alvo.push(it);
  }
  if (!alvo.length) return mostrar("Não achei clipes ligados na trilha V" + (iv + 1) + " nesse trecho.", true);
  mostrar((tirar ? "Tirando o zoom de " : "Aplicando zoom em ") + alvo.length + " cortes...\nNão mexa no Premiere.");
  // cada clipe parte da escala que ele já tem (no vertical, cada pedaço tem a sua); só os cortes ímpares mudam
  const trabalhos = [];
  for (let i = 1; i < alvo.length; i += 2) {
    const cadeia = await alvo[i].getComponentChain();
    const mov = cadeia.getComponentAtIndex(1);
    const esc = mov.getParam(1);
    const atual = await valorEscala(esc);
    if (!atual) return mostrar("Não consegui ler a escala atual dos clipes nesta versão do Premiere. Nada foi alterado.", true);
    trabalhos.push({ esc, v: tirar ? atual / forca : atual * forca });
  }
  for (let k = 0; k < trabalhos.length; k += 10) {
    const lote = trabalhos.slice(k, k + 10);
    projeto.lockedAccess(() => {
      projeto.executeTransaction((c) => { for (const w of lote) c.addAction(w.esc.createSetValueAction(w.esc.createKeyframe(w.v), true)); }, tirar ? "Zoom: tirar" : "Zoom nos cortes");
    });
    await dormir(300);
  }
  mostrar(tirar ? "Zoom retirado de " + trabalhos.length + " cortes da V" + (iv + 1) + "."
    : "Pronto: zoom de " + Math.round(forca * 100) + "% em " + trabalhos.length + " de " + alvo.length + " cortes da V" + (iv + 1) + ", alternando com o enquadramento normal.\n(Ctrl+Z desfaz; ou use \"Tirar o zoom\" com o mesmo nível de zoom escolhido.)");
}
if ($("btnZoom")) $("btnZoom").addEventListener("click", () => semPressa(async () => {
  try { await zoomNosCortes(false); } catch (e) { mostrar("Erro ao aplicar o zoom:\n" + (e && e.message ? e.message : e), true); }
}));
if ($("btnZoomTirar")) $("btnZoomTirar").addEventListener("click", () => semPressa(async () => {
  try { await zoomNosCortes(true); } catch (e) { mostrar("Erro ao tirar o zoom:\n" + (e && e.message ? e.message : e), true); }
}));

// ---- Capítulos do YouTube
if ($("btnCapitulos")) $("btnCapitulos").addEventListener("click", () => semPressa(async () => {
  let etapa = "começando";
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa (deixe a do podcast ativa).", true);
    etapa = "achar o áudio da fala na sequência ativa";
    const { wav, pessoas: pessoasAudio, recorte } = await audioDaSequencia(ppro, origem);
    etapa = "dividir por assunto";
    const pedir = () => comRelogio("Dividindo o podcast por assunto...", () => chamar("/capitulos", { path: wav, recorte }));
    let r;
    try { r = await pedir(); } catch (e) {
      if (!/Falta a transcri/.test(e && e.message ? e.message : "")) throw e;
      etapa = "transcrever o podcast";
      await transcreverAuto(ppro, projeto, origem, wav, pessoasAudio);
      etapa = "dividir por assunto";
      r = await pedir();
    }
    const caps = r.capitulos || [];
    if (!caps.length) return mostrar("Não consegui dividir em capítulos.", true);
    etapa = "ajustar os tempos para a sua sequência";
    const mapa = await arquivoParaSequencia(ppro, origem, wav);
    caps.forEach((c, i) => { c.seq = i === 0 ? 0 : mapa(c.ini); });
    etapa = "pôr os marcadores";
    let marcou = false;
    try {
      let M = ppro.Markers.getMarkers(origem); if (M && typeof M.then === "function") M = await M;
      const tipo = (ppro.Constants && ppro.Constants.MarkerType && (ppro.Constants.MarkerType.COMMENT !== undefined ? ppro.Constants.MarkerType.COMMENT : ppro.Constants.MarkerType.Comment)) || "Comment";
      try {
        const antigos = (M.getMarkers ? await M.getMarkers() : []) || [];
        const rem = [];
        for (const mk of antigos) { try { if (String(await mk.getName()).indexOf("📖") === 0) rem.push(mk); } catch (e) { /* segue */ } }
        if (rem.length && typeof M.createRemoveMarkerAction === "function") projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const mk of rem) c.addAction(M.createRemoveMarkerAction(mk)); }, "Capítulos: limpar"); });
      } catch (e) { /* sem marcadores antigos */ }
      const tempos = [];
      for (const c of caps) tempos.push([await ppro.TickTime.createWithSeconds(c.seq), await ppro.TickTime.createWithSeconds(0)]);
      projeto.lockedAccess(() => {
        projeto.executeTransaction((tr) => {
          caps.forEach((c, i) => tr.addAction(M.createAddMarkerAction("📖 " + c.titulo, tipo, tempos[i][0], tempos[i][1], c.texto)));
        }, "Capítulos: marcadores");
      });
      marcou = true;
    } catch (e) { marcou = false; }
    const tcl = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0"); };
    const lista = caps.map((c) => tcl(c.seq) + " " + c.titulo).join("\n");
    const caixa = $("capTexto");
    caixa.value = lista; caixa.style.display = "block";
    mostrar("Pronto: " + caps.length + " capítulos" + (marcou ? " (marcadores 📖 na sequência)" : "") + ".\nA lista está na caixa da aba Zoom e Capítulos: revise os títulos e cole na descrição do YouTube." +
      (caps.length < 3 ? "\nAtenção: o YouTube só mostra capítulos a partir de 3 (vídeo curto demais para isso)." : ""));
  } catch (e) {
    mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e), true);
  }
}));

// --- ECAD: trilhas (arquivos com código ISRC, ex. BRPJ71902978) da sequência ativa ---
function ecadTempo(s) {
  return Math.floor(s / 60) + "'" + String(s % 60).padStart(2, "0") + '"';
}
// usos: [{nome, inicio, fim}] em segundos. Uma linha por entrada da trilha na timeline, em ordem;
// clipes emendados ou sobrepostos da mesma trilha (cortes, estéreo em duas faixas E/D) são uma entrada só.
// musicas: {nome do áudio sem código: {codigo, dados: [título, intérprete, autor, editora], classe, tempos}} que a pessoa marcou como música;
// tempos: segundos digitados para cada entrada, na ordem.
function ecadEntradas(usos, musicas = {}) {
  const ultima = {}, lista = [];
  for (const u of usos.slice().sort((a, b) => a.inicio - b.inicio)) {
    const m = u.nome.match(/[A-Z]{2}[A-Z0-9]{3}\d{7}/);
    const extra = m ? { codigo: m[0] } : musicas[u.nome];
    if (!extra) continue;
    const t = ultima[u.nome];
    if (t && u.inicio <= t.fim + 0.02) t.fim = Math.max(t.fim, u.fim); // 0,02 s: menos de 1 frame, só arredondamento
    else lista.push(ultima[u.nome] = { nome: u.nome, codigo: extra.codigo, dados: extra.dados, classe: extra.classe, tempos: extra.tempos, inicio: u.inicio, fim: u.fim });
  }
  // trunca os segundos, como no ECAD manual (folga p/ erro de frame)
  const vezes = {};
  return lista.map((t) => {
    const k = vezes[t.nome] = (vezes[t.nome] || 0) + 1;
    const seg = (t.tempos && t.tempos[k - 1]) || Math.floor(t.fim - t.inicio + 0.001);
    return { nome: t.nome, codigo: t.codigo, dados: t.dados, classe: t.classe, seg };
  });
}
// [{nome, vezes, seg, segs}] dos áudios sem código, na ordem em que aparecem; segs: o tempo de cada entrada
function ecadSemCodigo(usos) {
  const todos = {}, soma = {};
  for (const u of usos) if (u.nome) todos[u.nome] = { codigo: "" };
  for (const t of ecadEntradas(usos, todos)) {
    if (t.codigo) continue;
    const s = soma[t.nome] || (soma[t.nome] = { nome: t.nome, vezes: 0, seg: 0, segs: [] });
    s.vezes++;
    s.seg += t.seg;
    s.segs.push(t.seg);
  }
  return Object.values(soma);
}
// "0:03, 0:04" -> [3, 4]; um só vale para todas as n entradas; null se não der para ler ou a conta não bater
function ecadLerTempos(texto, n) {
  let tempos = String(texto).split(",").map((x) => {
    const m = x.trim().match(/^(?:(\d{1,3})\s*[:'.]\s*)?([0-5]?\d)\s*"?$/);
    return m ? (+(m[1] || 0)) * 60 + (+m[2]) || null : null;
  });
  if (tempos.length === 1) tempos = Array(n).fill(tempos[0]);
  return tempos.length === n && tempos.every((x) => x) ? tempos : null;
}
// põe os dois pontos enquanto a pessoa digita: "1200" -> "12:00"
function ecadMascaraHora(texto) {
  const d = String(texto).replace(/^(\d)[:hH]/, "0$1:").replace(/\D/g, "").slice(0, 4);
  return d.slice(0, 2) + (d.length >= 2 ? ":" : "") + d.slice(2);
}
function ecadMontar(usos, musicas) {
  return ecadEntradas(usos, musicas).map((t, i) => "TRL" + (i + 1) + "_" + (t.codigo || "SEM ISRC") + "_" + ecadTempo(t.seg) + " - " + t.nome).join("\r\n\r\n");
}
(function () {
  const seqAtiva = async () => (await (await require("premierepro").Project.getActiveProject()).getActiveSequence());
  const aba = $("abaEcad");
  let seqDaData = null;
  if (aba) aba.addEventListener("click", async () => {
    try {
      const s = await seqAtiva();
      if (!s) return;
      $("ecadNome").value = s.name;
      if (s.name === seqDaData) return; // mesma sequência: mantém a data e o material que a pessoa digitou
      seqDaData = s.name;
      $("ecadMaterial").value = s.name;
      const d = s.name.match(/(20\d\d)(\d\d)(\d\d)/); // "VT PALESTRA 20261205" -> 05/12/2026
      $("ecadData").value = d ? d[3] + "/" + d[2] + "/" + d[1] : "";
    } catch (e) { /* sem sequência */ }
  });
  const programa = $("ecadPrograma");
  if (programa) {
    programa.value = lerGuardado("pp_ecadPrograma") || "";
    programa.addEventListener("input", () => guardar("pp_ecadPrograma", programa.value));
  }
  // listas guardadas no painel: programas e classificações (a lista inteira, para dar para tirar até as de fábrica)
  const lerLista = (chave, base) => {
    let l = null;
    try { l = JSON.parse(lerGuardado(chave)); } catch (e) { /* estragada: volta a de fábrica */ }
    const vistos = new Set(), lista = [];
    for (const x of Array.isArray(l) ? l : base) {
      const n = typeof x === "string" ? x.trim() : "";
      if (n && !vistos.has(n.toLowerCase())) { vistos.add(n.toLowerCase()); lista.push(n); }
    }
    return lista;
  };
  const opcoes = (sel, nomes, valor, primeira) => {
    sel.innerHTML = "";
    for (const n of (primeira ? [primeira] : []).concat(nomes, valor && !nomes.includes(valor) ? [valor] : [])) {
      const o = document.createElement("option");
      o.value = n === primeira ? "" : n;
      o.textContent = n;
      sel.appendChild(o);
    }
    sel.value = valor || "";
  };
  const CLASSES = ["BK", "Fundo Musical", "Performance", "Sobe Som"], PADRAO = "Fundo Musical";
  const classes = () => lerLista("pp_ecadClasses", CLASSES);
  const programas = () => lerLista("pp_ecadProgramas", []);
  const mostrarProgramas = () => { if ($("ecadProgLista")) opcoes($("ecadProgLista"), programas(), "", "Escolher da lista..."); };
  // todas as caixas de classificação (a geral e a de cada áudio sem código) com a lista atual
  const mostrarClasses = () => {
    for (const sel of document.querySelectorAll("#ecadClasse, .ecad-cl")) opcoes(sel, classes(), sel.value || PADRAO);
  };
  if ($("ecadClasse")) {
    opcoes($("ecadClasse"), classes(), lerGuardado("pp_ecadClasse") || PADRAO);
    $("ecadClasse").addEventListener("change", () => guardar("pp_ecadClasse", $("ecadClasse").value));
    mostrarProgramas();
    $("ecadProgLista").addEventListener("change", () => {
      if (!$("ecadProgLista").value) return;
      programa.value = $("ecadProgLista").value;
      guardar("pp_ecadPrograma", programa.value);
      mostrarProgramas();
    });
    $("btnProgGuardar").addEventListener("click", () => {
      const n = programa.value.trim(), l = programas();
      if (!n) return mostrar("Escreva o nome do programa e clique em Guardar.", true);
      if (!l.some((x) => x.toLowerCase() === n.toLowerCase())) guardar("pp_ecadProgramas", JSON.stringify(l.concat([n])));
      mostrarProgramas();
      mostrar("Programa na lista: " + n);
    });
    $("btnProgTirar").addEventListener("click", () => {
      const n = programa.value.trim().toLowerCase(), l = programas();
      if (!l.some((x) => x.toLowerCase() === n)) return mostrar("Escolha na lista o programa que quer tirar e depois clique em Tirar.", true);
      guardar("pp_ecadProgramas", JSON.stringify(l.filter((x) => x.toLowerCase() !== n)));
      mostrar("Tirado da lista: " + programa.value.trim());
      programa.value = "";
      guardar("pp_ecadPrograma", "");
      mostrarProgramas();
    });
    $("btnClasseMais").addEventListener("click", () => {
      const n = $("ecadClasseNova").value.trim(), l = classes();
      if (!n) return mostrar("Escreva a classificação nova no campo e clique em Adicionar.", true);
      const igual = l.find((x) => x.toLowerCase() === n.toLowerCase());
      if (!igual) guardar("pp_ecadClasses", JSON.stringify(l.concat([n])));
      $("ecadClasseNova").value = "";
      $("ecadClasse").value = igual || n;
      mostrarClasses();
      $("ecadClasse").value = igual || n;
      guardar("pp_ecadClasse", $("ecadClasse").value);
    });
    $("btnClasseMenos").addEventListener("click", () => {
      const n = $("ecadClasse").value;
      guardar("pp_ecadClasses", JSON.stringify(classes().filter((x) => x !== n)));
      mostrarClasses(); // as trilhas que já estão com ela continuam com ela
      mostrar("Tirada da lista: " + n);
    });
    const hora = $("ecadHora");
    let antes = "";
    hora.addEventListener("input", () => {
      if (hora.value.length > antes.length) hora.value = ecadMascaraHora(hora.value); // apagando, deixa como a pessoa fez
      antes = hora.value;
    });
  }
  $("ecadPasta").value = lerGuardado("pp_ecadPasta") || "";
  $("ecadPasta").addEventListener("input", () => guardar("pp_ecadPasta", $("ecadPasta").value));
  if (aba) aba.addEventListener("click", async () => {
    if ($("ecadPasta").value) return;
    try { const p = (await (await falar(SERVICO + "/ecad/pasta")).json()).pasta; if (p && !$("ecadPasta").value) $("ecadPasta").value = p; } catch (e) { /* a pessoa escolhe */ }
  });
  const bp = $("btnEcadPasta");
  if (bp) bp.addEventListener("click", async () => {
    try {
      const pasta = await require("uxp").storage.localFileSystem.getFolder();
      if (pasta) { $("ecadPasta").value = pasta.nativePath; guardar("pp_ecadPasta", pasta.nativePath); }
    } catch (e) { mostrar("Não consegui abrir o seletor de pastas: " + (e && e.message ? e.message : e), true); }
  });
  const lerUsos = async (seq) => {
      const ppro = require("premierepro");
      const usos = [];
      const nA = await seq.getAudioTrackCount();
      for (let i = 0; i < nA; i++) {
        const trilha = await seq.getAudioTrack(i);
        try { if (await trilha.isMuted()) continue; } catch (e) { /* sem leitura de mudo */ }
        for (const it of await trilha.getTrackItems(1, false)) {
          try { if (await it.isDisabled()) continue; } catch (e) { /* segue */ }
          let nome = "";
          try {
            const pi = await it.getProjectItem();
            nome = pi.name;
            try { nome = String(await (await ppro.ClipProjectItem.cast(pi)).getMediaFilePath()).split(/[\\/]/).pop() || nome; } catch (e) { /* fica o nome do item */ }
          } catch (e) { continue; }
          usos.push({ nome, inicio: (await it.getStartTime()).seconds, fim: (await it.getEndTime()).seconds });
        }
      }
      return usos;
  };

  // áudios sem código: {nome: {marcada, titulo, autor, interprete, editora, isrc}}; vale enquanto o painel estiver aberto
  const semCodigo = {};
  const CAMPOS = [["titulo", "Título"], ["autor", "Autor"], ["interprete", "Intérprete"], ["editora", "Editora"], ["isrc", "ISRC (se tiver)"]];
  const novo = (pai, classe, texto) => {
    const d = document.createElement("div");
    d.className = classe;
    if (texto) d.textContent = texto;
    pai.appendChild(d);
    return d;
  };
  const listarSemCodigo = (lista) => {
    const caixa = $("ecadSem");
    caixa.innerHTML = "";
    for (const a of lista) {
      const s = semCodigo[a.nome] || (semCodigo[a.nome] = { marcada: false, titulo: a.nome.replace(/\.\w{2,4}$/, ""), autor: "", interprete: "", editora: "", isrc: "", classe: PADRAO });
      const padrao = a.segs.map((x) => Math.floor(x / 60) + ":" + String(x % 60).padStart(2, "0")).join(", ");
      if (s.tempo === undefined || s.tempo === s.tempoPadrao) s.tempo = padrao; // não mexido: segue a timeline
      s.tempoPadrao = padrao;
      const cartao = novo(caixa, "ed-card");
      const linha = novo(cartao, "ecad-lin");
      const marca = novo(linha, "ecad-marca");
      novo(linha, "rt", a.nome + "  ·  " + a.vezes + (a.vezes === 1 ? " entrada" : " entradas") + "  ·  " + ecadTempo(a.seg));
      const campos = novo(cartao, "");
      for (const [chave, rotulo] of CAMPOS) {
        novo(campos, "dica", rotulo);
        const i = document.createElement("input");
        i.type = "text";
        i.value = s[chave];
        i.addEventListener("input", () => { s[chave] = i.value; });
        campos.appendChild(i);
      }
      novo(campos, "dica", a.vezes === 1 ? "Tempo (min:seg)" : "Tempo de cada entrada, separados por vírgula");
      const t = document.createElement("input");
      t.type = "text";
      t.value = s.tempo;
      t.addEventListener("input", () => { s.tempo = t.value; });
      campos.appendChild(t);
      novo(campos, "dica", "Classificação");
      const cl = document.createElement("select");
      cl.className = "ecad-cl";
      campos.appendChild(cl);
      opcoes(cl, classes(), s.classe);
      cl.addEventListener("change", () => { s.classe = cl.value; });
      const pintar = () => {
        marca.textContent = s.marcada ? "✓" : "";
        marca.className = "ecad-marca" + (s.marcada ? " sim" : "");
        campos.style.display = s.marcada ? "block" : "none";
      };
      linha.addEventListener("click", () => { s.marcada = !s.marcada; pintar(); });
      pintar();
    }
  };
  // as marcadas, conferidas, no formato de ecadEntradas
  const musicasMarcadas = (lista) => {
    const musicas = {};
    for (const { nome, vezes } of lista) {
      const s = semCodigo[nome];
      if (!s || !s.marcada) continue;
      const isrc = s.isrc.replace(/[\s.-]/g, "").toUpperCase(); // aceita BR-HRG-13-00001
      if (!s.titulo.trim()) throw new Error("Preencha o título da música:\n" + nome);
      if (isrc && !/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) throw new Error("O ISRC tem 12 caracteres, como BRPJ71802413. Se não tiver, deixe em branco:\n" + nome);
      const tempos = s.tempo === s.tempoPadrao ? null : ecadLerTempos(s.tempo, vezes); // sem mexer: o da timeline
      if (s.tempo !== s.tempoPadrao && !tempos)
        throw new Error((vezes === 1 ? "Escreva o tempo em minutos e segundos, como 0:20 ou 1:05:\n" :
          "São " + vezes + " entradas: escreva um tempo para cada, separados por vírgula (como 0:03, 0:04), ou um só para todas:\n") + nome);
      musicas[nome] = { codigo: isrc, dados: [s.titulo, s.interprete, s.autor, s.editora].map((x) => x.trim()), classe: s.classe, tempos };
    }
    return musicas;
  };
  const bs = $("btnEcadSem");
  if (bs) bs.addEventListener("click", async () => {
    try {
      const seq = await seqAtiva();
      if (!seq) return mostrar("Abra uma sequência primeiro.", true);
      const lista = ecadSemCodigo(await lerUsos(seq));
      listarSemCodigo(lista);
      mostrar(lista.length ? "Áudios sem código: " + lista.length + ". Marque só o que é música e preencha os dados." : "Todos os áudios das faixas ativas têm código.");
    } catch (e) {
      mostrar("Erro no ECAD:\n" + (e && e.message ? e.message : e), true);
    }
  });

  // lê as trilhas da sequência ativa e chama gerar(usos, caminho sem extensão, sequência, músicas marcadas, aviso)
  const aoClicar = (id, gerar) => {
    const botao = $(id);
    if (botao) botao.addEventListener("click", async () => {
    try {
      const seq = await seqAtiva();
      if (!seq) return mostrar("Abra uma sequência primeiro.", true);
      const usos = await lerUsos(seq);
      const sem = ecadSemCodigo(usos), musicas = musicasMarcadas(sem);
      const novos = sem.filter((a) => !semCodigo[a.nome]).length; // ainda não mostrados na lista
      const aviso = novos ? "\n\nATENÇÃO: áudios sem código que ficaram de fora: " + novos + ". Clique em \"Procurar áudios sem código\" e veja se algum é música." : "";
      if (!ecadEntradas(usos, musicas).length) return mostrar("Nenhuma trilha com código (ex.: BRPJ...) nas faixas de áudio ativas." + aviso, true);
      const nome = ($("ecadNome").value.trim() || seq.name).replace(/[\\/:*?"<>|]/g, "_");
      const pasta = $("ecadPasta").value.trim().replace(/[\\/]+$/, "");
      if (!pasta) return mostrar("Escolha antes a pasta onde o ECAD vai ser salvo (aba ECAD > Lista > Escolher pasta).", true);
      await gerar(usos, pasta + "\\" + nome, seq, musicas, aviso);
    } catch (e) {
      mostrar("Erro no ECAD:\n" + (e && e.message ? e.message : e), true);
    }
    });
  };
  aoClicar("btnEcad", async (usos, caminho, seq, musicas, aviso) => {
    const texto = ecadMontar(usos, musicas);
    const r = await chamar("/ecad/salvar", { caminho: caminho + ".txt", texto });
    mostrar("ECAD salvo em:\n" + r.caminho + aviso + "\n\n" + texto);
  });
  aoClicar("btnEcadPlanilha", async (usos, caminho, seq, musicas, aviso) => {
    const data = $("ecadData").value, horario = $("ecadHora").value.trim(), material = $("ecadMaterial").value.trim() || seq.name;
    const trilhas = ecadEntradas(usos, musicas).map((t) => Object.assign(t, { classe: t.classe || $("ecadClasse").value || PADRAO, material }));
    const r = await chamar("/ecad/planilha", { caminho: caminho + ".xlsx", programa: programa.value, data, horario, trilhas });
    mostrar("Planilha salva em:\n" + r.caminho + "\n\nSequência: " + seq.name + "\nPrograma: " + programa.value + "\nExibição: " + data + (horario ? " às " + horario : "") +
      "\nTrilhas: " + r.linhas + aviso +
      (r.incompletas.length ? "\n\nComplete à mão (faltam dados da música):\n- " + r.incompletas.join("\n- ") : ""));
  });
})();

// =====================================================================================
// ---- Montar na sequência aberta: copia a sua sequência e corta os SEUS clipes de câmera ----
// Mantém o tamanho da sequência (ex.: 1080p), os trechos e o áudio que você deixou e os efeitos de cada clipe.
// Cortar um clipe em dois (o Premiere não tem "lâmina" para plugins): duplica o clipe para longe, apara a
// cópia, apara o original e move a cópia para o ponto do corte. Tudo testado no Premiere 2027.
// =====================================================================================
async function montarNaSequencia(opcoes = {}) {
  const tinha = !!AUTO;
  try { return await montarNaSequenciaInterno(opcoes); } finally { if (!tinha) AUTO = null; }
}

async function montarNaSequenciaInterno(opcoes = {}) {
  let etapa = "começando";
  const avisos = [];
  let copiaFeita = null, projetoAtual = null;
  try {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const origem = await projeto.getActiveSequence();
    if (!origem) return mostrar("Nenhuma sequência ativa.", true);
    const sec = async (f) => { const t = await f(); return t && t.seconds !== undefined ? t.seconds : Number(t); };

    // ---- quadro da sequência: todos os tempos caem em quadros inteiros
    let fps = 30;
    try {
      const tb = Number(await origem.getTimebase());
      if (tb > 1e6) fps = 254016000000 / tb;
    } catch (e) { /* usa 30 */ }
    const q = (t) => Math.round(t * fps) / fps;
    const tick = async (t) => ppro.TickTime.createWithSeconds(q(t));
    const umQuadro = 1 / fps;
    etapa = "ver o trecho";
    let A0 = 0, B0 = await sec(() => origem.getEndTime());
    let trechoTxt = "sequência inteira";
    const pedaco = TRECHO_POD === "seq" ? null : await trechoMarcado(origem);
    if (pedaco) { A0 = pedaco.a; B0 = pedaco.b; trechoTxt = pedaco.texto; }

    // ---- análise: a mesma da montagem a partir dos brutos (áudio, vozes, olhar, ritmo)
    etapa = "escolher o melhor áudio";
    await garantirAudio(ppro, origem);
    etapa = "ler os arquivos da sequência";
    const wav = await wavDoPodcast(ppro, origem);
    const cameras = {};
    for (const v of camerasUsadas()) cameras[v] = await caminhoDaTrilha(ppro, origem, "V", parseInt(v.slice(1), 10) - 1);
    etapa = "ver qual pedaço do áudio a sequência usa";
    const recorte = await recorteDaTrilha(ppro, origem, PODCAST.pessoas[0].trilhaAudio);
    let trechosProntos = null;
    if (PODCAST.vozUnica) {
      etapa = "separar as vozes";
      trechosProntos = await resolverVozes(ppro, origem, wav, cameras, recorte);
    }
    etapa = "calcular o plano de cortes";
    mostrar("Calculando os cortes de câmera na sua sequência (" + trechoTxt + ")...\n(não mexa no Premiere)");
    const plano = await chamar("/plano_podcast", {
      path: wav, cameras,
      pessoas: PODCAST.pessoas.map((p) => ({ nome: p.nome, canal: p.canal, camera: p.camera, semImagem: !!p.semImagem })),
      geral: PODCAST.geral, apresentadores: PODCAST.apresentadores, prioridade: PODCAST.prioridade,
      minimo: lerNumero("minimo"), respiro: lerNumero("respiro"),
      duracaoMinima: lerRitmo().min, duracaoMaxima: lerRitmo().max || null,
      cortarSilencios: false, faixas: null, trechosProntos, recorte, modo: "auto",
      corrigirCamera: $("corrigirCam") && $("corrigirCam").value === "1" ? ($("sensCam") ? $("sensCam").value : "media") : null,
    });

    // ---- leva o plano (tempo do áudio) para o tempo da SUA sequência, pelos seus clipes de áudio
    etapa = "levar o plano para a sua sequência";
    const alvoWav = String(wav).toLowerCase().replace(/\\/g, "/");
    let clipesAudio = [];
    const nA = await origem.getAudioTrackCount();
    for (let ai = 0; ai < nA && !clipesAudio.length; ai++) {
      for (const it of await (await origem.getAudioTrack(ai)).getTrackItems(1, false)) {
        try {
          const cp = await ppro.ClipProjectItem.cast(await it.getProjectItem());
          if (String(await cp.getMediaFilePath()).toLowerCase().replace(/\\/g, "/") !== alvoWav) continue;
          let des = false; try { des = !!(await it.isDisabled()); } catch (e) { des = false; }
          if (des) continue;
          const ini = await sec(() => it.getStartTime()), fim = await sec(() => it.getEndTime());
          clipesAudio.push({ ini, fim, entrada: await sec(() => it.getInPoint()) });
        } catch (e) { /* outro tipo de item */ }
      }
    }
    if (!clipesAudio.length) throw new Error("não achei na sequência os clipes do áudio dos microfones (" + String(wav).split(/[\\/]/).pop() + ")");
    clipesAudio.sort((x, y) => x.ini - y.ini);
    const segs = []; // [ini, fim, câmera] em tempo da sequência
    for (const p of plano.pecas) {
      for (const c of clipesAudio) {
        const a = Math.max(p.a, c.entrada), b = Math.min(p.b, c.entrada + (c.fim - c.ini));
        if (b - a < umQuadro) continue;
        const sa = c.ini + (a - c.entrada), sb = c.ini + (b - c.entrada);
        const ia = Math.max(sa, A0), ib = Math.min(sb, B0);
        if (ib - ia >= umQuadro) segs.push([q(ia), q(ib), p.camera]);
      }
    }
    segs.sort((x, y) => x[0] - y[0]);
    if (!segs.length) throw new Error("o plano não caiu em nenhum trecho da sua sequência");
    const cameraEm = (t) => { let ult = segs[0][2]; for (const s of segs) { if (s[0] - 1e-6 <= t && t < s[1]) return s[2]; if (s[0] > t) break; ult = s[2]; } return ult; };
    const cortes = []; // instantes em que a câmera muda
    for (let i = 1; i < segs.length; i++) if (segs[i][2] !== segs[i - 1][2]) cortes.push(segs[i][0]);
    const trocas = cortes.length;

    // ---- copia a sua sequência (a original não é mexida)
    etapa = "copiar a sua sequência";
    mostrar("Copiando a sua sequência...");
    const antes = new Set((await projeto.getSequences()).map((s) => String(s.guid)));
    projeto.lockedAccess(() => { projeto.executeTransaction((c) => { c.addAction(origem.createCloneAction()); }, "Podcast: copiar sequência"); });
    let nova = null;
    for (let i = 0; i < 20 && !nova; i++) { await dormir(300); nova = (await projeto.getSequences()).find((s) => !antes.has(String(s.guid))) || null; }
    if (!nova) throw new Error("a cópia da sequência não apareceu");
    copiaFeita = nova; projetoAtual = projeto;
    await dormir(1500); // o Premiere ainda termina a cópia logo depois de ela aparecer
    const guidCopia = String(nova.guid);
    // referências frescas: depois de cada mudança o Premiere pode invalidar as antigas
    const seqCopia = async () => (await projeto.getSequences()).find((sq) => String(sq.guid) === guidCopia) || nova;
    const trilhaCopia = async (cam) => (await seqCopia()).getVideoTrack(parseInt(cam.slice(1), 10) - 1);
    nova = await seqCopia();
    copiaFeita = nova;
    const hora = new Date();
    const nomeNovo = (opcoes.prefixo || "PODCAST ") + String(hora.getHours()).padStart(2, "0") + String(hora.getMinutes()).padStart(2, "0") + " (" + origem.name + ")";
    const guidNova = String(nova.guid);
    const fazer = (nome, criar) => { projeto.lockedAccess(() => { projeto.executeTransaction((c) => { for (const a of criar()) c.addAction(a); }, nome); }); };

    // ---- corta os seus clipes de câmera em cada troca, na cópia
    const camerasOrdem = Object.keys(cameras);
    const fimSeq = await sec(() => nova.getEndTime());
    let feitos = 0, totalCortes = 0;
    const porTrilha = {};
    for (const cam of camerasOrdem) {
      const tr = await nova.getVideoTrack(parseInt(cam.slice(1), 10) - 1);
      const its = await tr.getTrackItems(1, false);
      const lista = [];
      for (const it of its) {
        const s = await sec(() => it.getStartTime()), e = await sec(() => it.getEndTime());
        const meus = cortes.filter((t) => t > s + umQuadro && t < e - umQuadro);
        lista.push({ s, e, n: meus.length, meus });
      }
      lista.sort((x, y) => x.s - y.s);
      porTrilha[cam] = { tr, lista };
      for (const x of lista) totalCortes += x.n;
    }
    // Ao mover um clipe, o Premiere o deixa no FIM da lista da trilha, sem reordenar. Lista fora de
    // ordem = pedaços que existem mas não aparecem na timeline. Por isso tudo vai da esquerda para a
    // direita, e os clipes seguintes a um corte também passam pelo fim da lista (reanexar).
    const acharLongeEm = async (cam) => { const tr = await trilhaCopia(cam); for (const it of (await tr.getTrackItems(1, false)).filter(Boolean)) { const a = await sec(() => it.getStartTime()); if (a > fimSeq + 1) return { it, a }; } return null; };
    const contarAudios = async () => { const sq = await seqCopia(); let n = 0; const nt = await sq.getAudioTrackCount(); for (let i = 0; i < nt; i++) n += (await (await sq.getAudioTrack(i)).getTrackItems(1, false)).filter(Boolean).length; return n; };
    const audiosAntes = await contarAudios();
    const reanexar = async (cam, x) => {
      const meio = (x.s + x.e) / 2;
      const achar = async () => { const tr = await trilhaCopia(cam); for (const it of (await tr.getTrackItems(1, false)).filter(Boolean)) { const a = await sec(() => it.getStartTime()), b = await sec(() => it.getEndTime()); if (a <= meio && b > meio) return { it, a }; } return null; };
      const x0 = await achar();
      if (!x0) return;
      const sq = await seqCopia();
      const ed = await ppro.SequenceEditor.getEditor(sq);
      const tLonge = await tick(q(fimSeq + 60 - x0.a));
      fazer("Podcast: duplicar clipe", () => [ed.createCloneTrackItemAction(x0.it, tLonge, 0, 0, true, false)]);
      await dormir(120);
      if (!(await acharLongeEm(cam))) throw new Error("a cópia do clipe não apareceu");
      const x1 = await achar();
      const sel = await sq.createEmptySelection();
      await sel.addItem(x1.it, true);
      fazer("Podcast: tirar o clipe repetido", () => [ed.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.VIDEO)]);
      await dormir(120);
      if (await achar()) throw new Error("o clipe repetido não saiu");
      const c = await acharLongeEm(cam);
      const tDesl = ppro.TickTime.createWithSeconds(q(x0.a) - q(c.a));
      fazer("Podcast: encaixar clipe", () => [c.it.createMoveAction(tDesl)]);
      await dormir(80);
    };
    for (const cam of camerasOrdem) {
      const { lista } = porTrilha[cam];
      let jaCortou = false;
      for (const x of lista) {
        if (jaCortou) {
          etapa = "manter em ordem os clipes de " + cam + " (" + fmt(x.s) + ")";
          await reanexar(cam, x);
        }
        if (x.n) jaCortou = true;
        const ts = x.meus.slice().sort((a, b) => a - b);
        for (const T of ts) {
          feitos++;
          etapa = "cortar " + cam + " em " + fmt(T);
          if (feitos % 3 === 1) mostrar("Cortando as câmeras na cópia: " + feitos + " de " + totalCortes + " cortes\nNão mexa no Premiere.");
          // o Premiere invalida a referência de um clipe depois que ele muda: busca de novo a cada passo
          // o Premiere às vezes devolve um item nulo logo depois de uma edição: ignora
          const acharX = async () => { const tr = await trilhaCopia(cam); for (const it of (await tr.getTrackItems(1, false)).filter(Boolean)) { const a = await sec(() => it.getStartTime()), b = await sec(() => it.getEndTime()); if (a <= T - umQuadro / 2 && b >= T + umQuadro / 2 && a < fimSeq) return { it, a }; } return null; };
          const acharLonge = () => acharLongeEm(cam);
          etapa = "cortar " + cam + " em " + fmt(T) + " (achar o clipe)";
          const x0 = await acharX();
          if (!x0) { avisos.push(cam + ": não achei o clipe em " + fmt(T)); continue; }
          const s = x0.a;
          etapa = "cortar " + cam + " em " + fmt(T) + " (duplicar)";
          const ed = await ppro.SequenceEditor.getEditor(await seqCopia());
          const tLonge = await tick(q(fimSeq + 60 - s));
          fazer("Podcast: duplicar pedaço", () => [ed.createCloneTrackItemAction(x0.it, tLonge, 0, 0, true, false)]);
          await dormir(120);
          etapa = "cortar " + cam + " em " + fmt(T) + " (achar a cópia)";
          const c0 = await acharLonge();
          if (!c0) { avisos.push(cam + ": a cópia do pedaço em " + fmt(T) + " não apareceu"); continue; }
          etapa = "cortar " + cam + " em " + fmt(T) + " (achar o clipe de novo)";
          const x1 = await acharX();
          if (!x1) { avisos.push(cam + ": perdi o clipe em " + fmt(T)); continue; }
          // apara o original até T e a cópia para começar no conteúdo de T
          etapa = "cortar " + cam + " em " + fmt(T) + " (aparar)";
          const tT = await tick(T), tIniCopia = await tick(c0.a + (T - s));
          fazer("Podcast: cortar", () => [x1.it.createSetEndAction(tT), c0.it.createSetStartAction(tIniCopia)]);
          await dormir(80);
          // traz a cópia para T (o espaço já está livre)
          etapa = "cortar " + cam + " em " + fmt(T) + " (achar a cópia aparada)";
          const c1 = await acharLonge();
          if (!c1) { avisos.push(cam + ": perdi a cópia do pedaço em " + fmt(T)); continue; }
          etapa = "cortar " + cam + " em " + fmt(T) + " (mover)";
          const tDesl = ppro.TickTime.createWithSeconds(q(T) - q(c1.a));
          fazer("Podcast: encaixar pedaço", () => [c1.it.createMoveAction(tDesl)]);
          await dormir(80);
        }
      }
    }

    etapa = "conferir a cópia";
    if (await contarAudios() < audiosAntes) throw new Error("um áudio da câmera saiu junto com o vídeo");
    for (const cam of camerasOrdem) {
      let ant = -1, fora = 0;
      for (const it of (await (await trilhaCopia(cam)).getTrackItems(1, false)).filter(Boolean)) { const a = await sec(() => it.getStartTime()); if (a < ant) fora++; ant = a; }
      if (fora) avisos.push(cam + ": os pedaços ficaram fora de ordem e podem não aparecer na timeline");
    }

    // ---- liga a câmera escolhida em cada pedaço e desliga as outras (só dentro do trecho)
    etapa = "ligar e desligar as câmeras";
    mostrar("Escolhendo a câmera de cada pedaço...");
    let ligados = 0, desligados = 0;
    for (const cam of camerasOrdem) {
      const tr = await trilhaCopia(cam);
      const pares = [];
      for (const it of (await tr.getTrackItems(1, false)).filter(Boolean)) {
        const s = await sec(() => it.getStartTime()), e = await sec(() => it.getEndTime());
        if (e <= A0 + umQuadro / 2 || s >= B0 - umQuadro / 2 || s > fimSeq) continue;
        const ativo = cameraEm((s + e) / 2) === cam;
        pares.push([it, !ativo]);
        if (ativo) ligados++; else desligados++;
      }
      for (let k = 0; k < pares.length; k += 25) {
        const lote = pares.slice(k, k + 25);
        fazer("Podcast: câmeras", () => lote.map(([it, des]) => it.createSetDisabledAction(des)));
        await dormir(150);
      }
    }

    let buracos = "";
    nova = await seqCopia();
    try { const rb = await corrigirBuracosSeq(ppro, projeto, nova, opcoes.sincronizada ? { a: Math.max(A0, segs[0][0]), b: Math.min(B0, segs[segs.length - 1][1]) } : { a: A0, b: B0 }); buracos = "\nBuracos de câmera: " + (rb.n ? rb.texto : "nenhum"); } catch (e) { avisos.push("não consegui conferir os trechos pretos: " + (e && e.message ? e.message : e)); }
    // renomeia só no fim (renomear invalida as referências à sequência) e abre a cópia pronta
    try { const pi = await nova.getProjectItem(); projeto.lockedAccess(() => { projeto.executeTransaction((c) => { c.addAction(pi.createSetNameAction(nomeNovo)); }, "Podcast: nome"); }); } catch (e) { avisos.push("não consegui renomear a cópia"); }
    await dormir(300);
    const pronta = (await projeto.getSequences()).find((sq) => String(sq.guid) === guidNova) || nova;
    copiaFeita = null;
    try { await projeto.openSequence(pronta); } catch (e) { /* segue */ } // setActiveSequence sozinho não abre a aba
    try { await projeto.setActiveSequence(pronta); } catch (e) { /* fica onde está */ }

    mostrarPronto("Pronto! A sequência \"" + nomeNovo + "\" já está aberta. É uma cópia: a sua original não mudou.", avisos,
      trocas + " trocas de câmera (" + trechoTxt + "), " + totalCortes + " cortes nos clipes, " + ligados + " pedaços ligados e " + desligados + " desligados (nada foi apagado: reative com Shift+E).\n" +
      "O áudio é o que já estava na sua sequência." + buracos);
    copiaFeita = null;
    return true;
  } catch (e) {
    let limpou = "";
    if (copiaFeita && projetoAtual) { // deu errado no meio: tira a cópia pela metade (a sua sequência original não foi mexida)
      try { await projetoAtual.deleteSequence(copiaFeita); limpou = "\n(A cópia pela metade foi apagada. A sua sequência não foi mexida.)"; }
      catch (x) { limpou = "\n(Ficou uma cópia pela metade no projeto: pode apagar. A sua sequência não foi mexida.)"; }
    }
    if (e === PARAR_FLUXO) mostrar(e.message + limpou); else mostrar("Erro ao " + etapa + ":\n" + (e && e.message ? e.message : e) + limpou, true);
  }
}

// lembrar onde montar
(function () {
  const o = $("pOnde");
  if (!o) return;
  try { const g = localStorage.getItem("ppOnde"); if (g) o.value = g; } catch (e) { /* segue */ }
  o.addEventListener("change", () => { try { localStorage.setItem("ppOnde", o.value); } catch (e) { /* segue */ } });
})();

// =====================================================================================
// ---- Limpar áudio: prévia do in/out e envio para a timeline (motor instalado à parte)
// =====================================================================================
(function () {
  const AJUSTES = { fala: [-12, 12, 0], musica: [-60, 6, -60], fundo: [-60, 6, -12], graves: [-12, 12, 0], medios: [-12, 12, 0], agudos: [-12, 12, 0], nivelador: [0, 100, 0], tubo: [0, 100, 0], volume: [-30, -10, -17] };
  const GRUPOS = {
    laMistura: [["fala", "Fala"], ["musica", "Música (e zumbido de drone)"], ["fundo", "Fundo (ruído, chiado)"]],
    laEq: [["graves", "Graves (corpo)"], ["medios", "Médios (caixa)"], ["agudos", "Agudos (clareza)"]],
    laVoz: [["nivelador", "Nivelador de fala"], ["tubo", "Compressor de tubo"], ["volume", "Volume final"]],
  };
  // o que cada força muda em relação ao padrão de AJUSTES
  const FORCAS = {
    leve: [{ musica: -8, fundo: -8, graves: 1.5, medios: -2.5, agudos: 1.5 }, "Tira um pouco do ruído e mantém bastante do som do lugar."],
    padrao: [{}, "Tira a música e o drone, mantém um pouco do som do lugar e não mexe no tom da voz."],
    forte: [{ musica: -40, fundo: -40, graves: 3, medios: -5, agudos: 3.5 }, "Quase silêncio atrás da voz, com mais peso. Em gravação de rua pode soar artificial."],
  };
  const daForca = (f, id) => (id in FORCAS[f][0] ? FORCAS[f][0][id] : AJUSTES[id][2]);
  const valores = {};
  let meus = {};  // ajustes salvos pela pessoa: { nome: valores }; ficam no painel e valem em qualquer projeto
  try { meus = JSON.parse(localStorage.getItem("ppLimpeza")) || {}; } catch (e) { /* começa vazio */ }
  let motor = "";
  let previa = null;      // { pedido, chave } do trecho que está na prévia
  let refazer = 0;        // conta as mudanças de ajuste ainda não ouvidas
  let refazendo = false;
  let minhaTarefa = 0;    // TAREFA_ID do clique: se mudar, foi "Parar esta ação"

  function dizer(texto, erro) { globalMostrar(texto, erro); mostrar(texto, erro); }
  const textoErro = (e) => (e && e.message ? e.message : String(e));

  async function chamarMotor(rota, corpo) {
    let r;
    try {
      r = await fetch(motor + rota, corpo === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
    } catch (e) { throw new Error("O motor de limpeza não respondeu. Clique de novo na aba Limpar áudio."); }
    const d = await r.json();
    if (!r.ok) throw new Error(d.erro || "Erro no motor de limpeza");
    return d;
  }

  // ---- instalação
  const mostrarParte = (id) => {
    ["laInstalar", "laInstalando", "laUso"].forEach((x) => { $(x).style.display = x === id ? "block" : "none"; });
    $("lePeInstalar").style.display = id === "laInstalar" ? "block" : "none";
    $("lePeUso").style.display = id === "laUso" ? "block" : "none";
  };
  let vigiando = false;
  // sem o chamar() do painel: ele recusa pedidos depois de um "Parar esta ação"
  async function pedir(rota, corpo) {
    const r = await falar(SERVICO + rota, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.erro || "Erro no programa local");
  }
  const ligarMotor = () => pedir("/limpeza/ligar", {});
  async function conferir() {
    if (vigiando) return;
    vigiando = true;
    try {
      let instalava = false;
      for (;;) {
        const e = await (await falar(SERVICO + "/limpeza/estado")).json();
        motor = "http://127.0.0.1:" + e.porta;
        if (e.instalacao.rodando) {
          instalava = true;
          mostrarParte("laInstalando");
          $("laCancelar").style.display = "block";
          const s = e.instalacao.segundos;
          $("laFase").textContent = "Instalando... " + e.instalacao.fase + "\nTempo: " + Math.floor(s / 60) + " min " + (s % 60) + " s" + (e.instalacao.gb ? "  |  Arquivos baixados: " + String(e.instalacao.gb).replace(".", ",") + " GB" : "") + "\nCostuma levar de 5 a 20 minutos, conforme a internet. Pode usar as outras abas enquanto isso.";
          await dormir(2000);
          continue;
        }
        let pronto = e.instalado && e.ligado;
        if (e.instalado && !e.ligado) {
          mostrarParte("laInstalando"); $("laCancelar").style.display = "none"; $("laFase").textContent = "Ligando o motor de limpeza...";
          try { await ligarMotor(); pronto = true; } catch (x) { e.instalacao.erro = e.instalacao.erro || textoErro(x); }
        }
        if (pronto) {
          mostrarParte("laUso");
          atualizarTrilhas();
          if (instalava) dizer("Instalado! Marque o trecho com I e O e gere a prévia.");
          else if (e.processador) dizer("Este computador limpa pelo processador: conte 4 vezes a duração do trecho, ou mais, na primeira prévia. Leve e Forte são bem mais rápidas.");
          break;
        }
        mostrarParte("laInstalar");
        const p = e.placa;
        $("laPlaca").textContent = !p ? "Não achei placa NVIDIA. Funciona pelo processador, mas é mais lento: conte 4 vezes a duração do trecho, ou mais. Leve e Forte são bem mais rápidas."
          : !p.driver_ok ? "Sua placa: " + p.nome + ". O driver " + p.driver + " é antigo. Atualize o driver da NVIDIA antes de instalar; sem isso a limpeza usa o processador e fica mais lenta."
          : p.gb < 4 ? "Sua placa: " + p.nome + " (" + p.gb + " GB). O recomendado é 4 GB ou mais; aqui a limpeza vai usar o processador e será mais lenta."
          : "Sua placa: " + p.nome + " (" + p.gb + " GB). Este computador atende ao recomendado.";
        $("laDisco").innerHTML = e.discos.map((d, i) => "<option value='" + d.letra + "'" + (i ? "" : " selected") + ">" + d.letra + ": (" + d.livre + " GB livres" + (d.livre < e.precisa ? ", precisa de " + e.precisa : "") + ")</option>").join("");
        if (e.discos.length) $("laDisco").value = e.discos[0].letra;
        if (e.instalacao.erro) { $("laPlaca").textContent += "\n\nNão deu certo: " + e.instalacao.erro; mostrar(e.instalacao.erro, true); }
        break;
      }
    } catch (e) { mostrar(textoErro(e), true); mostrarParte("laInstalando"); $("laFase").textContent = "Não consegui abrir a limpeza de áudio: " + textoErro(e) + "\nClique de novo na aba para tentar outra vez."; }
    vigiando = false;
  }
  $("abaAudio").addEventListener("click", conferir);
  $("laBtnInstalar").addEventListener("click", async () => {
    try { await pedir("/limpeza/instalar", { disco: $("laDisco").value }); await conferir(); } catch (e) { mostrar(textoErro(e), true); $("laPlaca").textContent = textoErro(e); }
  });
  $("laCancelar").addEventListener("click", () => { pedir("/limpeza/cancelar", {}).catch(() => {}); $("laFase").textContent = "Cancelando..."; });

  // ---- controles
  function escrever(id, v, moverBarra) {
    const [min, max] = AJUSTES[id];
    v = Math.round(Math.min(max, Math.max(min, Number(v))) * 2) / 2;
    const mudou = valores[id] !== undefined && valores[id] !== v;
    valores[id] = v;
    if (mudou) ajusteMudou();
    if (moverBarra) $("las_" + id).value = v;
    const un = id === "nivelador" || id === "tubo" ? "%" : id === "volume" ? " LUFS" : " dB";
    $("lav_" + id).textContent = (id === "musica" || id === "fundo") && v <= -60 ? "desligado" : (v > 0 && un === " dB" ? "+" : "") + String(v).replace(".", ",") + un;
    marcarForca();
  }
  function marcarForca() {
    const todos = Object.keys(AJUSTES), meu = Object.keys(meus).find((x) => todos.every((k) => valores[k] === meus[x][k]));
    const f = Object.keys(FORCAS).find((x) => ["musica", "fundo"].every((k) => valores[k] === daForca(x, k)));
    marcarChip("laForca", meu ? "meu:" + meu : f);
    $("laForcaInfo").textContent = meu ? "Ajuste salvo por você. Vale em qualquer projeto." : f ? FORCAS[f][1] : "Ajuste feito por você na Mistura.";
    $("laNovo").style.display = meu || (f && todos.every((k) => valores[k] === daForca(f, k))) ? "none" : "flex";
    $("laApagar").style.display = meu ? "block" : "none";
    $("laApagar").textContent = meu ? "Apagar o ajuste " + meu : "";
    return meu;
  }
  function mostrarMeus() {
    document.querySelectorAll("#laForca .meu").forEach((c) => c.parentNode.removeChild(c));
    for (const nome of Object.keys(meus)) {
      const c = document.createElement("div");
      c.className = "chip meu";
      c.setAttribute("data-v", "meu:" + nome);
      c.textContent = nome;
      c.addEventListener("click", () => { const m = meus[nome]; for (const id of Object.keys(AJUSTES)) escrever(id, id in m ? m[id] : AJUSTES[id][2], true); });
      $("laForca").appendChild(c);
    }
    marcarForca();
  }
  function guardarMeus(novos) {
    localStorage.setItem("ppLimpeza", JSON.stringify(novos));
    meus = novos;
    mostrarMeus();
  }
  for (const grupo of Object.keys(GRUPOS)) {
    $(grupo).innerHTML = GRUPOS[grupo].map(([id, nome]) => {
      const [min, max, ini] = AJUSTES[id];
      return `<div class="ajuste"><div class="topo"><span>${nome}</span><span id="lav_${id}"></span></div>
        <div class="controle"><div class="passo" id="laa_${id}">−</div>
        <sp-slider id="las_${id}" min="${min}" max="${max}" step="${max - min >= 60 ? 1 : 0.5}" value="${ini}"></sp-slider>
        <div class="passo" id="lab_${id}">+</div></div></div>`;
    }).join("");
    for (const [id] of GRUPOS[grupo]) {
      const passo = AJUSTES[id][1] - AJUSTES[id][0] >= 60 ? 5 : 0.5;
      $("las_" + id).addEventListener("input", (e) => escrever(id, e.target.value, false));
      $("laa_" + id).addEventListener("click", () => escrever(id, valores[id] - passo, true));
      $("lab_" + id).addEventListener("click", () => escrever(id, valores[id] + passo, true));
      escrever(id, AJUSTES[id][2], true);
    }
  }
  const usarForca = (f) => { for (const id of Object.keys(AJUSTES)) escrever(id, daForca(f, id), true); };
  document.querySelectorAll("#laForca .chip").forEach((c) => c.addEventListener("click", () => usarForca(c.getAttribute("data-v"))));
  $("laPadrao").addEventListener("click", () => usarForca("padrao"));
  mostrarMeus();
  $("laSalvar").addEventListener("click", () => {
    const nome = $("laNome").value.trim().slice(0, 24);
    if (!nome) return dizer("Escreva um nome para o ajuste antes de salvar.", true);
    const salvar = () => {
      try { guardarMeus({ ...meus, [nome]: { ...valores } }); } catch (e) { return dizer("Não consegui salvar o ajuste: " + textoErro(e), true); }
      $("laNome").value = "";
      dizer("Ajuste " + nome + " salvo. Ele fica ao lado de Leve, Padrão e Forte, em qualquer projeto.");
    };
    if (!(nome in meus)) return salvar();
    popup("Trocar o ajuste " + nome + "?", "Já existe um ajuste com esse nome. Os valores antigos serão trocados pelos de agora.", [{ rotulo: "Trocar", acao: salvar }, { rotulo: "Cancelar" }]);
  });
  $("laApagar").addEventListener("click", () => {
    const nome = marcarForca();
    if (!nome) return;
    popup("Apagar o ajuste " + nome + "?", "Os controles ficam como estão. Só o botão salvo some.", [{ rotulo: "Apagar", acao: () => { const m = { ...meus }; delete m[nome]; guardarMeus(m); dizer("Ajuste " + nome + " apagado."); } }, { rotulo: "Cancelar" }]);
  });

  // ---- clicou num áudio limpo pelo plugin: os controles vão para os ajustes gravados nele
  const porValores = (v) => { for (const id of Object.keys(AJUSTES)) escrever(id, v[id], true); };
  let clipeVisto = "", antes = null, olhando = false;
  async function olharClipe() {
    if (olhando || ocupado || refazendo || !motor || !$("Audio").className.includes("visivel") || $("laUso").style.display === "none") return;
    olhando = true;
    try {
      const ppro = require("premierepro"), projeto = await ppro.Project.getActiveProject(), seq = projeto && await projeto.getActiveSequence();
      const sel = seq && await seq.getSelection(), itens = (sel && await sel.getTrackItems()) || [];
      let path = "";
      if (itens.length === 1) path = await (await ppro.ClipProjectItem.cast(await itens[0].getProjectItem())).getMediaFilePath();
      if (path !== clipeVisto) {
        clipeVisto = path; // uma vez por clique: depois a pessoa pode mexer à vontade com o clipe selecionado
        const v = /\.wav$/i.test(path) ? (await chamarMotor("/ajustes_do_arquivo", { path })).ajustes : null;
        if (v) {
          const mudou = Object.keys(AJUSTES).some((id) => valores[id] !== v[id]);
          if (mudou) { antes = { ...valores }; porValores(v); $("laVoltar").style.display = "block"; }
          dizer(mudou ? "Controles trocados para os ajustes usados neste clipe." : "Este clipe usou os mesmos ajustes que estão nos controles.");
        } else if (/ - LIMPO /.test(path)) dizer("Este áudio foi limpo antes de o plugin guardar os ajustes no arquivo. Não dá para saber quais foram.");
      }
    } catch (e) { /* sem sequência ou clipe sem arquivo: nada a ler */ }
    olhando = false;
  }
  setInterval(olharClipe, 1000);
  $("laVoltar").addEventListener("click", () => {
    if (antes) porValores(antes);
    antes = null;
    $("laVoltar").style.display = "none";
    dizer("Os controles voltaram ao ajuste de antes.");
  });

  // ---- leitura da timeline
  const seg = async (t) => (await t).seconds;
  async function lerTrilha(seq, i) {
    const saida = [];
    for (const it of await (await seq.getAudioTrack(i)).getTrackItems(1, false)) {
      let desligado = false;
      try { desligado = !!(await it.isDisabled()); } catch (e) { /* versao sem essa leitura */ }
      saida.push({ it, ini: await seg(it.getStartTime()), fim: await seg(it.getEndTime()), desligado });
    }
    return saida;
  }

  async function atualizarTrilhas() {
    try {
      const seq = await (await require("premierepro").Project.getActiveProject()).getActiveSequence();
      const n = await seq.getAudioTrackCount(), atual = $("laTrilha").value;
      $("laTrilha").innerHTML = '<option value="auto">Automática (primeira com clipe)</option>' + Array.from({ length: n }, (_, i) => '<option value="' + i + '">A' + (i + 1) + "</option>").join("");
      $("laTrilha").value = atual === "auto" || Number(atual) < n ? atual : "auto";
    } catch (e) { /* sem sequência aberta: fica no automático */ }
  }

  async function lerTrecho() {
    const ppro = require("premierepro");
    const projeto = await ppro.Project.getActiveProject();
    const seq = projeto && await projeto.getActiveSequence();
    if (!seq) throw new Error("Nenhuma sequência ativa. Clique na timeline e tente de novo.");
    const fimSeq = await seg(seq.getEndTime());
    const A = Math.max(0, await seg(seq.getInPoint())), B = Math.min(await seg(seq.getOutPoint()), fimSeq);
    if (!(B > A + 0.5)) throw new Error("Marque o trecho: cursor no começo e tecla I, cursor no fim e tecla O.");

    const n = await seq.getAudioTrackCount(), trilhas = [];
    for (let i = 0; i < n; i++) trilhas.push(await lerTrilha(seq, i));
    const noTrecho = (c) => c.fim > A + 0.01 && c.ini < B - 0.01;
    const serve = (i) => trilhas[i].some((c) => !c.desligado && noTrecho(c));
    let ia = -1;
    if ($("laTrilha").value !== "auto") ia = Number($("laTrilha").value);
    else for (let i = 0; i < n && ia < 0; i++) {
      let mudo = false;
      try { mudo = !!(await (await seq.getAudioTrack(i)).isMuted()); } catch (e) { /* segue */ }
      if (!mudo && serve(i)) ia = i;
    }
    if (ia < 0 || ia >= n || !serve(ia)) throw new Error("Não achei áudio nesse trecho" + (ia >= 0 ? " na trilha A" + (ia + 1) : "") + ".");

    const usados = trilhas[ia].filter((c) => !c.desligado && noTrecho(c)), clipes = [];
    for (const c of usados) {
      let vel = 1;
      try { vel = Number(await c.it.getSpeed()); } catch (e) { /* versao sem essa leitura */ }
      if (vel && Math.abs(vel - 1) > 0.001) throw new Error("Há um clipe com velocidade alterada na A" + (ia + 1) + ". Volte para 100% antes de limpar.");
      let path = null;
      try { path = await ppro.ClipProjectItem.cast(await c.it.getProjectItem()).getMediaFilePath(); } catch (e) { /* sequencia aninhada */ }
      if (!path) throw new Error("Há uma sequência aninhada ou clipe sem arquivo na A" + (ia + 1) + ". Limpe dentro da sequência original.");
      const a = Math.max(c.ini, A), b = Math.min(c.fim, B), ent = await seg(c.it.getInPoint());
      clipes.push({ path, ini: ent + a - c.ini, fim: ent + b - c.ini, pos: a - A });
      Object.assign(c, { path, base: c.ini - ent });
    }
    // câmera em estéreo pode ocupar duas trilhas (E e D): mesmo arquivo, no mesmo ponto
    const irmaos = [];
    for (let i = 0; i < n; i++) for (const c of i === ia ? [] : trilhas[i]) {
      if (c.desligado || !noTrecho(c)) continue;
      try {
        const path = await ppro.ClipProjectItem.cast(await c.it.getProjectItem()).getMediaFilePath(), base = c.ini - await seg(c.it.getInPoint());
        if (usados.some((u) => u.path === path && Math.abs(u.base - base) < 0.02 && c.ini < u.fim && c.fim > u.ini)) irmaos.push({ ...c, trilha: i });
      } catch (e) { /* sequência aninhada: não é o mesmo áudio */ }
    }

    const pedido = { clipes, dur: B - A, projeto: projeto.path, nome: seq.name };
    return { ppro, projeto, seq, A, B, n, trilhas, ia, usados, irmaos, noTrecho, pedido, chave: JSON.stringify([clipes, B - A]) };
  }

  // manda o trabalho para o motor e espera terminar; "Parar esta ação" troca o TAREFA_ID
  async function trabalhar(pedido, comPrevia, quieto) {
    const parou = () => !quieto && minhaTarefa !== TAREFA_ID;
    if (parou()) throw new Error("Ação parada por você.");
    await chamarMotor("/limpar", { ...pedido, previa: comPrevia, ajustes: { ...valores } });
    for (;;) {
      await dormir(300);
      if (parou()) { chamarMotor("/parar", {}).catch(() => {}); throw new Error("Ação parada por você."); }
      const e = await chamarMotor("/estado");
      if (e.fase === "erro") throw new Error(e.erro);
      if (e.fase === "pronto") return e;
      (quieto ? (t) => { globalMostrar(t); } : dizer)(e.fase + "... " + (e.segundos || 0) + " s");
    }
  }

  async function atualizarPrevia(quieto) {
    let feito;
    do { feito = refazer; await trabalhar(previa.pedido, true, quieto); } while (feito !== refazer);
    dizer("Prévia atualizada. Se gostou, clique em Colocar na timeline.");
  }

  async function gerarPrevia() {
    dizer("Lendo o trecho...");
    const t = await lerTrecho();
    previa = { pedido: t.pedido, chave: t.chave };
    try { await atualizarPrevia(false); } catch (e) { previa = null; $("laPlayer").style.display = "none"; throw e; }
    $("laPlayer").style.display = "block";
    await tocar({ pos: 0, qual: "limpo" });
  }

  // mexeu num controle: espera a mão parar e refaz a prévia sem travar o resto do painel
  function ajusteMudou() {
    const meu = ++refazer;
    if (!previa) return;
    setTimeout(async () => {
      if (meu !== refazer || refazendo || ocupado || !previa) return;
      refazendo = true;
      try { await atualizarPrevia(true); } catch (e) { dizer(textoErro(e), true); }
      refazendo = false;
    }, 400);
  }

  let acompanhando = false, som = { tocando: false, qual: "limpo", dur: 0 };
  async function tocar(opcoes) { await chamarMotor("/tocar", opcoes); acompanhar(); }
  async function acompanhar() {
    if (acompanhando) return;
    acompanhando = true;
    try {
      for (;;) {
        som = (await chamarMotor("/estado")).som;
        $("laTocar").textContent = som.tocando ? "Parar" : "Tocar";
        marcarChip("laQual", som.qual);
        $("laPos").value = som.dur ? Math.round(100 * som.pos / som.dur) : 0;
        $("laTempo").textContent = Math.floor(som.pos / 60) + ":" + String(Math.floor(som.pos % 60)).padStart(2, "0");
        if (!som.tocando) break;
        await dormir(500);
      }
    } catch (e) { /* o motor desligou: o próximo clique avisa */ }
    acompanhando = false;
  }

  async function colocar() {
    dizer("Lendo o trecho...");
    const trecho = await lerTrecho(), { ppro, projeto, seq, A, B, n, trilhas, ia, usados, irmaos, noTrecho } = trecho;
    await chamarMotor("/silencio", {});
    if (previa && previa.chave !== trecho.chave) {
      previa = null; $("laPlayer").style.display = "none";
      throw new Error("O in/out ou os clipes mudaram depois da prévia. Gere a prévia de novo, ou clique em Colocar na timeline outra vez para colocar sem ouvir.");
    }
    const e = await trabalhar(trecho.pedido, false, false);

    dizer("Colocando na timeline...");
    await projeto.importFiles([e.arquivo], true, await projeto.getRootItem(), false);
    let item = null;
    for (let k = 0; k < 20 && !item; k++) { await dormir(500); const a = await acharClipe(ppro, projeto, e.arquivo); item = a && a.item; }
    const onde = "\nO arquivo está em:\n" + e.arquivo;
    if (!item) throw new Error("O áudio ficou pronto, mas o Premiere não importou." + onde);
    // primeira trilha vazia no trecho abaixo do original; se nao houver, o indice n cria uma nova
    let livre = ia + 1;
    while (livre < n && trilhas[livre].some(noTrecho)) livre++;
    const editor = await ppro.SequenceEditor.getEditor(seq), t = await ppro.TickTime.createWithSeconds(A);
    await executar(projeto, "Limpar áudio: colocar", () => editor.createOverwriteItemAction(item, t, 0, livre));
    await dormir(600);
    const entrou = livre < await seq.getAudioTrackCount() && (await lerTrilha(seq, livre)).some((c) => Math.abs(c.ini - A) < 0.05);
    if (!entrou) throw new Error("O áudio ficou pronto e está no projeto, mas não entrou na timeline. Arraste para uma trilha vazia no ponto de entrada." + onde);

    // sem isto o original e o limpo tocariam juntos; so desliga clipe que esta inteiro no trecho
    // arquivo com mais de uma faixa de áudio: a outra pode ser outro microfone, que não está no áudio limpo
    const outraFaixa = e.faixas > 1 && irmaos.length > 0, alvos = outraFaixa ? usados : usados.concat(irmaos);
    const nomes = (l) => [...new Set(l)].sort((a, b) => a - b).map((i) => "A" + (i + 1)).join(" e ");
    const originais = nomes([ia].concat(outraFaixa ? [] : irmaos.map((c) => c.trilha)));
    const inteiros = alvos.filter((c) => c.ini >= A - 0.05 && c.fim <= B + 0.05);
    let desligou = false;
    try {
      for (const c of inteiros) await executar(projeto, "Limpar áudio: desligar original", () => c.it.createSetDisabledAction(true));
      desligou = inteiros.length === alvos.length;
    } catch (err) { /* avisa abaixo */ }
    mostrar("Pronto! Áudio limpo na A" + (livre + 1) + ".\n" + (desligou
      ? "Original desligado (não apagado): " + originais + "."
      : "ATENÇÃO: o original ainda está tocando junto (" + originais + "). Corte no in/out e desligue o pedaço.")
      + (outraFaixa ? "\nATENÇÃO: a " + nomes(irmaos.map((c) => c.trilha)) + " é outra faixa do mesmo arquivo e continua ligada, porque pode ser outro microfone. Se for repetida, desligue." : ""), false, onde.trim());
  }

  const acao = (tarefa) => () => {
    if (refazendo) return dizer("Atualizando a prévia. Clique de novo em um instante.");
    return semPressa(async () => { minhaTarefa = TAREFA_ID; try { await tarefa(); } catch (e) { dizer(textoErro(e), true); } });
  };
  const avisar = (p) => p.catch((e) => dizer(textoErro(e), true));
  $("laPrevia").addEventListener("click", acao(gerarPrevia));
  $("laColocar").addEventListener("click", acao(colocar));
  $("laTocar").addEventListener("click", () => avisar(som.tocando ? chamarMotor("/silencio", {}) : tocar({})));
  document.querySelectorAll("#laQual .chip").forEach((c) => c.addEventListener("click", () => avisar(tocar({ qual: c.getAttribute("data-v") }))));
  $("laPos").addEventListener("change", (e) => avisar(tocar({ pos: Number(e.target.value) / 100 * som.dur })));
})();
