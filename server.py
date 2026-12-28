"""
Serviço local do PODCAST PRO para Premiere.

Roda só na sua máquina (127.0.0.1) e faz o trabalho pesado que o painel UXP
não consegue fazer sozinho:
  POST /silences   -> detecta silêncios com FFmpeg e devolve os trechos a MANTER
  POST /transcribe -> transcreve com faster-whisper e grava um arquivo .srt

Uso:  python server.py
"""

import json
import os
import math
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import sys

_AQUI = os.path.dirname(os.path.abspath(__file__))
_RAIZ = os.path.abspath(os.path.join(_AQUI, ".."))

# FFmpeg que o instalador baixa fica em ..\ffmpeg (não depende do PATH do Windows)
_FF = os.path.join(_RAIZ, "ffmpeg")
if os.path.isdir(_FF):
    os.environ["PATH"] = _FF + os.pathsep + os.environ.get("PATH", "")

# Rodando em segundo plano (pythonw): sem janela preta e com um arquivo de registro
if sys.stdout is None or sys.stderr is None or os.path.basename(sys.executable).lower() == "pythonw.exe":
    _log = open(os.path.join(_RAIZ, "servidor.log"), "a", encoding="utf-8", buffering=1)
    sys.stdout = _log
    sys.stderr = _log
if os.name == "nt":  # não abrir janelinhas ao chamar o FFmpeg
    _popen_init = subprocess.Popen.__init__

    def _popen_sem_janela(self, *a, **k):
        k["creationflags"] = k.get("creationflags", 0) | 0x08000000
        _popen_init(self, *a, **k)
    subprocess.Popen.__init__ = _popen_sem_janela

# Guarda os programas auxiliares (FFmpeg etc.) em uso, para o botão "Parar" do painel poder encerrá-los
import weakref
_PROCESSOS = weakref.WeakSet()
_popen_init_reg = subprocess.Popen.__init__


def _popen_registrando(self, *a, **k):
    _popen_init_reg(self, *a, **k)
    try:
        _PROCESSOS.add(self)
    except Exception:
        pass
subprocess.Popen.__init__ = _popen_registrando


def parar_tudo():
    """Encerra o FFmpeg e outros programas que o trabalho em andamento estiver usando."""
    n = 0
    for p in list(_PROCESSOS):
        try:
            if p.poll() is None:
                p.kill()
                n += 1
        except Exception:
            pass
    return n


HOST = "127.0.0.1"
PORT = 8765
VERSAO = "2.4.0"
URL_ATUALIZACAO = "https://raw.githubusercontent.com/podcastpro-edition/podcast-pro/main/"

RE_START = re.compile(r"silence_start:\s*(-?[\d.]+)")
RE_END = re.compile(r"silence_end:\s*(-?[\d.]+)")

_modelos = {}  # cache de modelos já carregados


# ---------------------------------------------------------------- silêncios

def duracao_total(caminho):
    saida = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", caminho],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    return float(saida.stdout.strip())


def detectar_silencios(caminho, limite_db, duracao_minima):
    """Roda o silencedetect do FFmpeg e devolve [(inicio, fim), ...] em segundos."""
    total = duracao_total(caminho)
    filtro = f"silencedetect=noise={limite_db}dB:d={duracao_minima}"
    saida = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", caminho,
         "-vn", "-af", filtro, "-f", "null", "-"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    ).stderr

    inicios = [float(x) for x in RE_START.findall(saida)]
    fins = [float(x) for x in RE_END.findall(saida)]
    if len(inicios) > len(fins):  # silêncio que vai até o fim do arquivo
        fins.append(total)

    silencios = [(max(0.0, i), min(total, f)) for i, f in zip(inicios, fins)]
    return silencios, total


def trechos_a_manter(silencios, total, respiro):
    """Inverte os silêncios. 'respiro' deixa uma folga nas bordas de cada fala.
    O fim da fala ganha 50% a mais de folga que o começo, porque o final das
    palavras é mais fraco e costuma ser cortado cedo demais."""
    folga_depois = respiro * 1.5  # sobra depois da fala
    folga_antes = respiro         # sobra antes da fala seguinte
    reduzidos = []
    for ini, fim in silencios:
        ini2, fim2 = ini + folga_depois, fim - folga_antes
        if fim2 > ini2:
            reduzidos.append((ini2, fim2))

    manter, cursor = [], 0.0
    for ini, fim in reduzidos:
        if ini - cursor > 0.05:
            manter.append((cursor, ini))
        cursor = fim
    if total - cursor > 0.05:
        manter.append((cursor, total))
    return manter


# ----------------------------------------------------------------- legendas

def formatar_tempo_srt(segundos):
    ms = int(round(segundos * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def carregar_modelo(nome, dispositivo):
    from faster_whisper import WhisperModel  # import tardio: só quando precisar

    chave = (nome, dispositivo)
    if chave not in _modelos:
        tipo = "int8_float16" if dispositivo == "cuda" else "int8"
        _modelos[chave] = WhisperModel(nome, device=dispositivo, compute_type=tipo)
    return _modelos[chave]


def ler_audio(caminho):
    """Extrai o áudio com o FFmpeg (mono, 16 kHz) e devolve como lista de números.
    Evita a biblioteca 'av', que estava incompatível nesta instalação."""
    import numpy as np

    resultado = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", caminho,
         "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
        capture_output=True,
    )
    if resultado.returncode != 0 or not resultado.stdout:
        erro = resultado.stderr.decode("utf-8", errors="replace")
        raise RuntimeError("FFmpeg não conseguiu ler o áudio: " + erro[-300:])
    return np.frombuffer(resultado.stdout, dtype=np.float32)


def transcrever(caminho, modelo, dispositivo, idioma):
    whisper = carregar_modelo(modelo, dispositivo)
    audio = ler_audio(caminho)
    segmentos, _ = whisper.transcribe(
        audio, language=idioma, vad_filter=True, beam_size=5
    )
    destino = os.path.splitext(caminho)[0] + ".srt"
    with open(destino, "w", encoding="utf-8") as f:
        n = 0
        for seg in segmentos:
            texto = seg.text.strip()
            if not texto:
                continue
            n += 1
            f.write(f"{n}\n{formatar_tempo_srt(seg.start)} --> "
                    f"{formatar_tempo_srt(seg.end)}\n{texto}\n\n")
    return destino, n


# ------------------------------------------------- legendas do vídeo cortado

MANTIDO_MINIMO = 1.0  # segundos de fala que, se sobrarem, garantem a legenda

RE_TEMPO = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)")


def ler_tempo_srt(texto):
    h, m, s, ms = RE_TEMPO.search(texto).groups()
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms.ljust(3, "0")[:3]) / 1000


def ler_srt(caminho):
    with open(caminho, encoding="utf-8-sig") as f:
        texto = f.read().replace("\r\n", "\n")
    falas = []
    for bloco in texto.strip().split("\n\n"):
        linhas = bloco.split("\n")
        pos = next((i for i, l in enumerate(linhas) if "-->" in l), None)
        if pos is None:
            continue
        ini, fim = linhas[pos].split("-->")
        falas.append((ler_tempo_srt(ini), ler_tempo_srt(fim),
                      "\n".join(linhas[pos + 1:]).strip()))
    return falas


def reposicionar_falas(falas, trechos, descartadas=None):
    """trechos: lista de {a, b, t} = início/fim no vídeo original e onde ele
    começa na sequência cortada. Devolve as falas com os tempos novos.
    Se 'descartadas' for uma lista, nela entram as falas removidas e o motivo."""
    def descartar(ini, fim, texto, motivo):
        if descartadas is not None:
            descartadas.append((ini, fim, texto, motivo))

    novas = []
    for ini, fim, texto in falas:
        dentro = [x for x in trechos if x["a"] < fim and x["b"] > ini]
        if not texto:
            continue
        if not dentro:
            descartar(ini, fim, texto, "toda a fala caiu em silêncio removido")
            continue
        # A legenda só é descartada se sobrou pouquíssimo da fala no vídeo:
        # menos de 1 segundo E menos da metade. Assim, trechos de áudio que
        # ficaram (mesmo que seja só uma parte de uma fala longa) mantêm legenda,
        # e pedaços minúsculos de perguntas cortadas não ganham legenda.
        mantido = sum(max(0.0, min(fim, x["b"]) - max(ini, x["a"])) for x in dentro)
        if mantido < MANTIDO_MINIMO and mantido < 0.5 * (fim - ini):
            descartar(ini, fim, texto,
                      f"só {mantido:.1f}s de {fim - ini:.1f}s da fala ficaram no vídeo")
            continue
        primeiro, ultimo = dentro[0], dentro[-1]
        novo_ini = primeiro["t"] + (max(ini, primeiro["a"]) - primeiro["a"])
        novo_fim = ultimo["t"] + (min(fim, ultimo["b"]) - ultimo["a"])
        if novo_fim - novo_ini >= 0.05:
            novas.append((novo_ini, novo_fim, texto))
        else:
            descartar(ini, fim, texto, "ficou curta demais depois do ajuste")
    return novas


def gravar_srt(caminho, falas):
    with open(caminho, "w", encoding="utf-8") as f:
        for n, (ini, fim, texto) in enumerate(falas, 1):
            f.write(f"{n}\n{formatar_tempo_srt(ini)} --> "
                    f"{formatar_tempo_srt(fim)}\n{texto}\n\n")



# ------------------------------------------------------------------ podcast

def ler_canal(caminho, canal=None, taxa=8000, inicio=0.0, duracao=None):
    """Lê um canal do arquivo (0 = primeiro) em mono; canal=None mistura tudo."""
    import numpy as np

    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error"]
    if inicio:
        cmd += ["-ss", str(inicio)]
    if duracao:
        cmd += ["-t", str(duracao)]
    cmd += ["-i", caminho, "-vn"]
    if canal is None:
        cmd += ["-ac", "1"]
    else:
        cmd += ["-af", f"pan=mono|c0=c{int(canal)}"]
    cmd += ["-ar", str(taxa), "-f", "f32le", "-"]
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError("FFmpeg não leu o áudio: " + r.stderr.decode("utf-8", "replace")[-300:])
    return np.frombuffer(r.stdout, dtype=np.float32)


def envelope_db(x, taxa, janela):
    """Volume (dB) a cada 'janela' segundos."""
    import numpy as np

    n = int(taxa * janela)
    total = len(x) // n
    blocos = x[: total * n].reshape(total, n)
    rms = np.sqrt((blocos ** 2).mean(axis=1) + 1e-12)
    return 20 * np.log10(rms + 1e-9)


def _recorte_ok(recorte, total):
    """[ini, fim] em segundos -> (ini, fim), ou None se for o arquivo inteiro / inválido."""
    if not recorte:
        return None
    try:
        a, b = float(recorte[0]), float(recorte[1])
    except Exception:
        return None
    a, b = max(0.0, a), min(total, b)
    if b - a < 1.0 or (a < 1.0 and b > total - 1.0):
        return None
    return (a, b)


def _env_camera(caminho, ini, dur, lag, n):
    """Volume (dB, a cada 0,1 s) do áudio de uma câmera, alinhado ao relógio do gravador:
    começa em 'ini' do gravador (a câmera está 'lag' segundos adiante). Devolve n valores."""
    import numpy as np

    inicio = ini + lag
    antes = 0
    if inicio < 0:
        antes = int(round(-inicio / 0.1))
        inicio = 0.0
    x = ler_canal(caminho, None, 8000, inicio, max(1.0, dur - antes * 0.1 + 0.5))
    e = envelope_db(x, 8000, 0.1)
    e = np.concatenate([np.full(antes, e.min() if len(e) else -90.0), e])
    if len(e) < n:
        e = np.pad(e, (0, n - len(e)), constant_values=e.min() if len(e) else -90.0)
    return e[:n]


def quem_fala(pessoas, caminho, janela=0.1, margem_db=6.0, acima_ruido_db=12.0,
              duracao_minima=2.0, recorte=None):
    """pessoas: [{nome, canal, camera}]. Devolve (trechos, tempo_por_pessoa).
    Cada trecho: {ini, fim, quem, camera}. 'quem' = nome ou 'geral'."""
    import numpy as np

    rec = _recorte_ok(recorte, duracao_total(caminho))
    desloc = rec[0] if rec else 0.0
    envs = []
    for p in pessoas:
        x = ler_canal(caminho, p["canal"], 8000, rec[0] if rec else 0.0, (rec[1] - rec[0]) if rec else None)
        envs.append(envelope_db(x, 8000, janela))
    n = min(len(e) for e in envs)
    envs = np.vstack([e[:n] for e in envs])  # pessoas x janelas

    chao = np.percentile(envs, 10, axis=1)[:, None]
    ativo = envs > (chao + acima_ruido_db)

    rotulos = np.full(n, -2, dtype=int)  # -2 = ninguém ainda, -1 = geral
    for i in range(n):
        cand = np.where(ativo[:, i])[0]
        if len(cand) == 0:
            continue
        if len(cand) == 1:
            rotulos[i] = cand[0]
            continue
        ordem = cand[np.argsort(-envs[cand, i])]
        if envs[ordem[0], i] - envs[ordem[1], i] >= margem_db:
            rotulos[i] = ordem[0]
        else:
            rotulos[i] = -1

    # silêncio mantém quem falava antes
    ultimo = None
    for i in range(n):
        if rotulos[i] == -2:
            if ultimo is not None:
                rotulos[i] = ultimo
        else:
            ultimo = rotulos[i]
    primeiro = next((r for r in rotulos if r != -2), -1)
    rotulos[rotulos == -2] = primeiro

    # transforma em trechos e absorve os muito curtos
    def para_trechos(r):
        t, ini = [], 0
        for i in range(1, len(r) + 1):
            if i == len(r) or r[i] != r[ini]:
                t.append([ini, i, int(r[ini])])
                ini = i
        return t

    minimo = int(round(duracao_minima / janela))
    trechos = para_trechos(rotulos)
    while len(trechos) > 1:
        menor = min(range(len(trechos)), key=lambda k: trechos[k][1] - trechos[k][0])
        if trechos[menor][1] - trechos[menor][0] >= minimo:
            break
        if menor == 0:
            vizinho = 1
        elif menor == len(trechos) - 1:
            vizinho = menor - 1
        else:
            a, b = trechos[menor - 1], trechos[menor + 1]
            vizinho = menor - 1 if (a[1] - a[0]) >= (b[1] - b[0]) else menor + 1
        trechos[menor][2] = trechos[vizinho][2]
        # junta vizinhos de mesmo rótulo
        fundidos = [trechos[0]]
        for t in trechos[1:]:
            if t[2] == fundidos[-1][2]:
                fundidos[-1][1] = t[1]
            else:
                fundidos.append(t)
        trechos = fundidos

    tempo = {}
    saida = []
    for ini, fim, r in trechos:
        nome = "geral" if r < 0 else pessoas[r]["nome"]
        tempo[nome] = tempo.get(nome, 0.0) + (fim - ini) * janela
        saida.append({"ini": round(ini * janela + desloc, 2), "fim": round(fim * janela + desloc, 2),
                      "quem": nome, "camera": None if r < 0 else pessoas[r]["camera"]})
    ativo_geral = ativo.any(axis=0)
    if desloc:
        ativo_geral = np.concatenate([np.ones(int(round(desloc / janela)), dtype=bool), ativo_geral])
    return saida, tempo, ativo_geral, janela


# --------------------------------------- vozes em uma trilha só (sem microfone separado)

def _mfcc(x, taxa=16000, n_mel=26, n_coef=20):
    """MFCC simples em numpy. Devolve (coeficientes por quadro, energia dB por quadro)."""
    import numpy as np

    tam, passo = int(0.025 * taxa), int(0.010 * taxa)
    if len(x) < tam + passo:
        return np.zeros((0, n_coef)), np.zeros(0)
    n = 1 + (len(x) - tam) // passo
    idx = np.arange(tam)[None, :] + passo * np.arange(n)[:, None]
    q = x[idx] * np.hamming(tam)[None, :]
    energia = 10 * np.log10((q ** 2).mean(axis=1) + 1e-10)
    nfft = 512
    esp = np.abs(np.fft.rfft(q, nfft, axis=1)) ** 2
    mel = lambda f: 2595 * np.log10(1 + f / 700.0)
    imel = lambda m: 700 * (10 ** (m / 2595.0) - 1)
    pontos = imel(np.linspace(mel(80), mel(taxa / 2 * 0.95), n_mel + 2))
    bins = np.floor((nfft + 1) * pontos / taxa).astype(int)
    fb = np.zeros((n_mel, nfft // 2 + 1))
    for m in range(1, n_mel + 1):
        a, b, c = bins[m - 1], bins[m], bins[m + 1]
        for k in range(a, b):
            fb[m - 1, k] = (k - a) / max(1, b - a)
        for k in range(b, c):
            fb[m - 1, k] = (c - k) / max(1, c - b)
    logmel = np.log(esp @ fb.T + 1e-10)
    k = np.arange(n_mel)
    dct = np.cos(np.pi / n_mel * (k[None, :] + 0.5) * np.arange(n_coef)[:, None])
    return logmel @ dct.T, energia


def _f0_mediano(x, taxa=16000):
    """Altura média da voz (Hz) de um pedaço de áudio, por autocorrelação; 0 se não achar."""
    import numpy as np

    tam, passo = int(0.04 * taxa), int(0.02 * taxa)
    vals = []
    lo, hi = int(taxa / 400), int(taxa / 70)
    for i in range(0, len(x) - tam, passo):
        q = x[i:i + tam] - x[i:i + tam].mean()
        if (q ** 2).mean() < 1e-7:
            continue
        ac = np.correlate(q, q, "full")[tam - 1:]
        if ac[0] <= 0:
            continue
        k = lo + int(np.argmax(ac[lo:hi]))
        if ac[k] / ac[0] > 0.4:
            vals.append(taxa / k)
    return float(np.median(vals)) if len(vals) >= 3 else 0.0


def _kmeans(X, k, tentativas=8, semente=1):
    import numpy as np

    rng = np.random.default_rng(semente)
    melhor, melhor_custo = None, 1e30
    for _ in range(tentativas):
        c = [X[rng.integers(len(X))]]
        for _ in range(1, k):
            d = np.min(((X[:, None, :] - np.array(c)[None]) ** 2).sum(axis=2), axis=1)
            c.append(X[rng.choice(len(X), p=d / d.sum())] if d.sum() > 0 else X[rng.integers(len(X))])
        c = np.array(c)
        for _ in range(40):
            rot = np.argmin(((X[:, None, :] - c[None]) ** 2).sum(axis=2), axis=1)
            novo = np.array([X[rot == j].mean(axis=0) if (rot == j).any() else c[j] for j in range(k)])
            if np.allclose(novo, c):
                break
            c = novo
        rot = np.argmin(((X[:, None, :] - c[None]) ** 2).sum(axis=2), axis=1)
        custo = sum(((X[rot == j] - c[j]) ** 2).sum() for j in range(k))
        if custo < melhor_custo:
            melhor, melhor_custo = rot, custo
    return melhor


def _silhueta(X, rot):
    """Quão separados estão os grupos (-1 a 1; acima de ~0,25 = bem separados)."""
    import numpy as np

    ks = np.unique(rot)
    if len(ks) < 2:
        return -1.0
    d = np.sqrt(((X[:, None, :] - X[None, :, :]) ** 2).sum(axis=2))
    sil = []
    for i in range(len(X)):
        mesmo = rot == rot[i]
        a = d[i, mesmo].sum() / max(1, mesmo.sum() - 1)
        b = min(d[i, rot == k].mean() for k in ks if k != rot[i])
        sil.append((b - a) / max(a, b, 1e-9))
    return float(np.mean(sil))


def vozes_na_trilha(caminho, n_vozes, duracao_minima=1.5, taxa=16000, janela=1.2, passo=0.6, canal=None, recorte=None):
    """Separa as vozes de uma trilha só pelo timbre e pela altura da voz.
    Devolve {"trechos":[{ini,fim,voz}], "tempo":{voz:segundos}, "janela":0.1}.
    As vozes são numeradas 0..n-1 na ordem em que aparecem."""
    import numpy as np

    rec = _recorte_ok(recorte, duracao_total(caminho))
    desloc = rec[0] if rec else 0.0
    x = ler_canal(caminho, canal, taxa, rec[0] if rec else 0.0, (rec[1] - rec[0]) if rec else None)
    coef, energia = _mfcc(x, taxa)
    if len(coef) == 0:
        raise RuntimeError("áudio curto demais para separar as vozes")
    limite = min(np.percentile(energia, 5) + 10, np.percentile(energia, 95) - 15)
    voz_ativa = energia > limite
    qj, qp = int(janela * 100), int(passo * 100)
    feats, tempos = [], []
    for i in range(0, len(coef) - qj, qp):
        m = voz_ativa[i:i + qj]
        if m.mean() < 0.4:
            continue
        c = coef[i:i + qj][m][:, 1:]
        a, b = int(i * 0.01 * taxa), int((i + qj) * 0.01 * taxa)
        f0 = _f0_mediano(x[a:b], taxa)
        feats.append(np.concatenate([c.mean(axis=0), [np.log(f0) * 3.0 if f0 > 0 else np.nan]]))
        tempos.append(i * 0.01)
    feats = np.array(feats)
    if len(feats) < max(6, 2 * n_vozes):
        raise RuntimeError("pouca fala para separar as vozes")
    col = feats[:, -1]
    col[np.isnan(col)] = np.nanmedian(col) if np.isfinite(np.nanmedian(col)) else 0.0
    feats = (feats - feats.mean(axis=0)) / (feats.std(axis=0) + 1e-6)
    rot = _kmeans(feats, max(1, int(n_vozes))) if n_vozes > 1 else np.zeros(len(feats), dtype=int)
    # quantas vozes parecem existir de verdade? (o painel avisa se forem mais do que as pessoas listadas)
    k_sugerido = int(n_vozes)
    try:
        amostra = feats if len(feats) <= 1200 else feats[np.random.default_rng(0).choice(len(feats), 1200, replace=False)]
        melhor, melhor_nota = None, 0.0
        for k in range(2, 7):
            nota = _silhueta(amostra, _kmeans(amostra, k, tentativas=4))
            if nota > melhor_nota:
                melhor, melhor_nota = k, nota
        if melhor and melhor_nota >= 0.2 and melhor > int(n_vozes):
            k_sugerido = melhor
    except Exception:
        pass
    # suaviza (mediana de 5 janelas)
    sua = rot.copy()
    for i in range(len(rot)):
        viz = rot[max(0, i - 2): i + 3]
        sua[i] = np.bincount(viz).argmax()
    # renumera pela ordem de aparição
    ordem = {}
    for r in sua:
        ordem.setdefault(int(r), len(ordem))
    sua = np.array([ordem[int(r)] for r in sua])

    janelas_01 = int(round(len(x) / taxa / 0.1))
    lab = np.full(janelas_01, -1, dtype=int)
    for t, r in zip(tempos, sua):
        a = int(t / 0.1); b = min(janelas_01, int((t + janela) / 0.1))
        lab[a:b] = int(r)
    ult = None
    for i in range(janelas_01):  # silêncio mantém quem falava
        if lab[i] < 0:
            if ult is not None:
                lab[i] = ult
        else:
            ult = lab[i]
    prim = next((v for v in lab if v >= 0), 0)
    lab[lab < 0] = prim
    trechos, ini = [], 0
    for i in range(1, len(lab) + 1):
        if i == len(lab) or lab[i] != lab[ini]:
            trechos.append([ini, i, int(lab[ini])]); ini = i
    minimo = int(round(duracao_minima / 0.1))
    while len(trechos) > 1:
        k = min(range(len(trechos)), key=lambda j: trechos[j][1] - trechos[j][0])
        if trechos[k][1] - trechos[k][0] >= minimo:
            break
        if k == 0:
            v = 1
        elif k == len(trechos) - 1:
            v = k - 1
        else:
            v = k - 1 if (trechos[k - 1][1] - trechos[k - 1][0]) >= (trechos[k + 1][1] - trechos[k + 1][0]) else k + 1
        trechos[k][2] = trechos[v][2]
        fund = [trechos[0]]
        for t in trechos[1:]:
            if t[2] == fund[-1][2]:
                fund[-1][1] = t[1]
            else:
                fund.append(t)
        trechos = fund
    tempo, saida = {}, []
    for a, b, v in trechos:
        tempo[v] = tempo.get(v, 0.0) + (b - a) * 0.1
        saida.append({"ini": round(a * 0.1 + desloc, 2), "fim": round(b * 0.1 + desloc, 2), "voz": int(v)})
    return {"trechos": saida, "tempo": {str(k): round(v, 1) for k, v in tempo.items()}, "kSugerido": k_sugerido}


def ligar_vozes_as_pessoas(res_vozes, wav, pessoas, cameras, recorte=None):
    """Tenta descobrir sozinho qual voz é de qual pessoa, comparando quando cada voz fala com o
    volume do áudio de cada câmera (a câmera de quem fala costuma captar mais essa voz).
    pessoas: [{nome, camera}]; cameras: {"V2": caminho}. Devolve {"mapa": {voz: nome|None},
    "confiavel": bool, "amostras": {voz: [segundos...]}}."""
    import numpy as np
    from itertools import permutations

    trechos = res_vozes["trechos"]
    vozes = sorted({t["voz"] for t in trechos})
    amostras = {}
    for v in vozes:
        mais_longos = sorted((t for t in trechos if t["voz"] == v), key=lambda t: t["ini"] - t["fim"])[:3]
        amostras[v] = sorted(round(t["ini"], 1) for t in mais_longos)
    resposta = {"mapa": {v: None for v in vozes}, "confiavel": False, "amostras": amostras}
    cams = sorted({p["camera"] for p in pessoas if p["camera"] in cameras})
    if len(vozes) < 2 or len(cams) < 2:
        return resposta
    rec = _recorte_ok(recorte, duracao_total(wav))
    t0 = rec[0] if rec else 0.0
    n = int(round((max(t["fim"] for t in trechos) - t0) / 0.1))
    base = {}
    try:
        lags = deslocamentos(wav, [cameras[c] for c in cams])
        for c, (lag, _conf) in zip(cams, lags):
            e = _env_camera(cameras[c], t0, n * 0.1, lag, n)
            base[c] = (e - e.mean()) / (e.std() + 1e-6)
    except Exception:
        return resposta
    lab = np.full(n, -1)
    for t in trechos:
        lab[int(round((t["ini"] - t0) / 0.1)): int(round((t["fim"] - t0) / 0.1))] = t["voz"]
    pontos = {}
    for v in vozes:
        em = lab == v
        for c in cams:
            fora = base[c][~em].mean() if (~em).any() else 0.0
            pontos[(v, c)] = float(base[c][em].mean() - fora) if em.any() else 0.0
    # escolhe a melhor combinação voz -> pessoa (cada pessoa recebe no máximo uma voz)
    quantas = min(len(vozes), len(pessoas))
    melhores = []
    for perm in permutations(range(len(pessoas)), quantas):
        tot = sum(pontos.get((v, pessoas[i]["camera"]), 0.0) for v, i in zip(vozes, perm))
        melhores.append((tot, perm))
    melhores.sort(key=lambda z: -z[0])
    if not melhores:
        return resposta
    tot1, perm1 = melhores[0]
    tot2 = melhores[1][0] if len(melhores) > 1 else tot1 - 1
    cams_pessoas = [pessoas[i]["camera"] for i in perm1]
    unicas = len(set(cams_pessoas)) == len(cams_pessoas)
    fortes = all(pontos.get((v, pessoas[i]["camera"]), 0.0) > 0.15 for v, i in zip(vozes, perm1))
    margem = (tot1 - tot2) / (abs(tot1) + 1e-6)
    for v, i in zip(vozes, perm1):
        resposta["mapa"][v] = pessoas[i]["nome"]
    resposta["confiavel"] = bool(unicas and fortes and margem > 0.25 and quantas == len(pessoas))
    resposta["margem"] = round(float(margem), 2)
    return resposta


# ----------------------------------------- escolher sozinho o melhor áudio da sequência

_CACHE_ANALISE = {}


def _chave_cache(nome, args, kw):
    """Chave que muda se qualquer arquivo envolvido mudar (tamanho/data) ou se qualquer ajuste mudar."""
    import json as _j
    arquivos = set()

    def varre(x):
        if isinstance(x, str) and os.path.isfile(x):
            arquivos.add(x)
        elif isinstance(x, dict):
            for v in x.values():
                varre(v)
        elif isinstance(x, (list, tuple)):
            for v in x:
                varre(v)
    varre(args)
    varre(kw)
    sel = []
    for a in sorted(arquivos):
        try:
            st = os.stat(a)
            sel.append((a, st.st_size, int(st.st_mtime)))
        except OSError:
            sel.append((a, 0, 0))
    return nome + _j.dumps([args, kw, sel], sort_keys=True, default=str)


def com_cache(f):
    """Guarda o resultado da análise pesada: repetir com os mesmos arquivos e ajustes devolve na hora."""
    import copy

    def g(*args, **kw):
        k = _chave_cache(f.__name__, args, kw)
        if k in _CACHE_ANALISE:
            return copy.deepcopy(_CACHE_ANALISE[k])
        r = f(*args, **kw)
        if len(_CACHE_ANALISE) > 12:
            _CACHE_ANALISE.clear()
        _CACHE_ANALISE[k] = copy.deepcopy(r)
        return r
    g.__name__ = f.__name__
    return g


def _info_audio(caminho):
    """Lista de fluxos de áudio do arquivo: [canais do fluxo 0, canais do fluxo 1, ...]."""
    try:
        r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=channels",
                            "-of", "csv=p=0", caminho], capture_output=True, text=True, timeout=60)
        return [int(x) for x in r.stdout.split() if x.strip().isdigit()]
    except Exception:
        return []


def avaliar_audios(faixas, cameras, pessoas, recorte=None):
    """faixas: [{trilha, path}] (uma por trilha de áudio da sequência, 0 = A1).
    cameras: {"V1": caminho}. pessoas: [{nome, camera}].
    Classifica cada trilha (câmera/ambiente, vazia, efeitos, master, microfone) e propõe:
    - modo "microfones": um microfone por pessoa (ligado pela câmera em que ela aparece), ou
    - modo "voz_unica": usar a trilha master (ou a melhor trilha com fala)."""
    import numpy as np
    from itertools import permutations

    norm = lambda c: os.path.normcase(os.path.abspath(c))
    try:
        rec = _recorte_ok(recorte, duracao_total(faixas[0]["path"])) if faixas else None
    except Exception:
        rec = None  # arquivo ilegível: cada trilha vai aparecer com o erro dela
    t0 = rec[0] if rec else 0.0
    dur_an = min(600.0, (rec[1] - rec[0])) if rec else 600.0
    de_camera = {norm(c) for c in cameras.values()}
    grupos, canal_de, posicao_de = {}, {}, {}
    for f in faixas:
        lista = grupos.setdefault(norm(f["path"]), [])
        # 'canal' = número real do canal no arquivo (vem do nome do clipe); sem ele, vale a ordem das trilhas
        canal_de[f["trilha"]] = int(f["canal"]) if f.get("canal") is not None else len(lista)
        posicao_de[f["trilha"]] = len(lista)
        lista.append(f["trilha"])

    info, envs = [], {}
    canais_usados = set()
    for f in faixas:
        t = f["trilha"]
        item = {"trilha": t, "path": f["path"], "canal": canal_de[t]}
        if norm(f["path"]) in de_camera:
            item["tipo"] = "camera"
            info.append(item)
            continue
        # tenta o canal real (do nome do clipe); se não existir ou estiver mudo, tenta pela ordem das trilhas
        candidatos = [canal_de[t]]
        pos = posicao_de.get(t)
        if pos is not None and pos not in candidatos:
            candidatos.append(pos)
        e = None
        for cand in candidatos:
            try:
                e_try = envelope_db(ler_canal(f["path"], cand, 8000, t0, dur_an), 8000, 0.1)
            except Exception as ex:
                item["erro"] = "canal %d: %s" % (cand + 1, str(ex)[-120:])
                continue
            if e is None or float(np.percentile(e_try, 95)) > float(np.percentile(e, 95)):
                e = e_try
                item["canal"] = cand
            if float(np.percentile(e_try, 95)) >= -50:
                e, item["canal"] = e_try, cand
                break
        item["arquivo"] = os.path.basename(f["path"])
        if e is None or float(np.percentile(e, 95)) < -50:
            # as escolhidas estão mudas: confere todos os canais do arquivo e usa o mais forte que ainda não foi usado
            fluxos = _info_audio(f["path"])
            item["fluxos"] = fluxos
            nch = fluxos[0] if fluxos else 0
            niveis = {}
            for c in range(min(nch, 32)):
                try:
                    ec = envelope_db(ler_canal(f["path"], c, 8000, t0, min(120.0, dur_an)), 8000, 0.1)
                    niveis[c] = float(np.percentile(ec, 95))
                except Exception:
                    pass
            item["niveis_canais"] = {str(c + 1): round(v, 0) for c, v in niveis.items()}
            livres = [c for c, v in sorted(niveis.items(), key=lambda kv: -kv[1]) if v > -50 and c not in canais_usados]
            if livres:
                c = livres[0]
                try:
                    e = envelope_db(ler_canal(f["path"], c, 8000, t0, dur_an), 8000, 0.1)
                    item["canal"] = c
                except Exception:
                    e = None
        if e is None:
            item["tipo"] = "vazia"
            info.append(item)
            continue
        canais_usados.add(item.get("canal"))
        chao = float(np.percentile(e, 10))
        topo = float(np.percentile(e, 95))
        limiar = min(chao + 12, topo - 12)  # fala contínua (sem pausas) também conta como fala
        item["nivel"] = round(topo, 1)
        item["cobertura"] = round(float((e > limiar).mean()), 3)
        if item["nivel"] < -50:
            item["tipo"] = "vazia"
        elif item["cobertura"] < 0.15:
            item["tipo"] = "efeitos"
            envs[t] = (e, limiar)
        else:
            item["tipo"] = "fala"
            envs[t] = (e, limiar)
        info.append(item)

    falas = [i for i in info if i["tipo"] == "fala"]
    if not falas:  # nada passou no teste de fala: usa as trilhas com som, mesmo com pouca fala marcada
        for i in info:
            if i["tipo"] == "efeitos":
                i["tipo"] = "fala"
        falas = [i for i in info if i["tipo"] == "fala"]
    # trilhas idênticas (ex.: esquerdo e direito da mesma mistura) não são duas pessoas: fica só uma
    unicas = []
    for i in falas:
        igual = False
        for o in unicas:
            a, b = envs[i["trilha"]][0], envs[o["trilha"]][0]
            n_ = min(len(a), len(b))
            if n_ > 20 and float(np.mean(np.abs(a[:n_] - b[:n_]))) < 1.0 and float(np.corrcoef(a[:n_], b[:n_])[0, 1]) > 0.98:
                igual = True
                i["tipo"] = "duplicada"
                break
        if not igual:
            unicas.append(i)
    falas = unicas
    master = None
    misturas = []
    if len(falas) >= 3:
        # "mistura" = trilha que tem fala em (quase) todos os momentos em que QUALQUER outra tem
        # e fala bem mais tempo que a trilha típica: é a master ou um ambiente com todas as vozes.
        n = min(len(envs[i["trilha"]][0]) for i in falas)
        ativos = {i["trilha"]: envs[i["trilha"]][0][:n] > envs[i["trilha"]][1] for i in falas}
        mediana = float(np.percentile([i["cobertura"] for i in falas], 25))
        for cand in falas:
            uniao = np.zeros(n, dtype=bool)
            for o in falas:
                if o is not cand:
                    uniao |= ativos[o["trilha"]]
            if uniao.any() and ativos[cand["trilha"]][uniao].mean() >= 0.85 and cand["cobertura"] >= 1.2 * mediana:
                misturas.append(cand)
        if misturas:
            master = max(misturas, key=lambda i: (i["cobertura"], i["nivel"]))
            for m in misturas:
                if m is not master:
                    m["tipo"] = "mistura"
    if master:
        master["tipo"] = "master"
    mics = [i for i in falas if i is not master and i not in misturas]
    for m in mics:
        m["tipo"] = "microfone"
    # microfone de verdade = em algum momento é a trilha mais forte (a pessoa fala nele). Trilhas
    # de ambiente/mistura quase nunca "dominam" e não contam como pessoa.
    if len(mics) >= 3:
        nn = min(len(envs[m["trilha"]][0]) for m in mics)
        mat = np.vstack([envs[m["trilha"]][0][:nn] for m in mics])
        prov = []
        for mi, m in enumerate(mics):
            outros_max = np.max(np.delete(mat, mi, axis=0), axis=0)
            dom = (mat[mi] > envs[m["trilha"]][1]) & (mat[mi] - outros_max > 6)
            m["dominancia"] = round(float(dom.mean()), 3)
            if m["dominancia"] >= 0.05:
                prov.append(m)
        if len(prov) >= max(2, len(pessoas)):
            for m in mics:
                if m not in prov:
                    m["tipo"] = "ambiente"
            mics = prov

    res = {"faixas": [{k: v for k, v in i.items() if k != "path"} for i in info],
           "master": master["trilha"] if master else None,
           "mics": [m["trilha"] for m in mics], "modo": None, "escolha": {}, "confiavel": False}
    n_pessoas = len(pessoas)

    if len(mics) >= max(2, n_pessoas) and n_pessoas >= 1:
        if n_pessoas == 1:
            melhor = max(mics, key=lambda m: m["cobertura"])
            res.update(modo="microfones", escolha={pessoas[0]["nome"]: melhor["trilha"]}, confiavel=True)
            return res
        # liga cada pessoa a um microfone: o microfone domina quando a pessoa fala
        # e a câmera dela capta mais som nesse momento
        cams = sorted({p["camera"] for p in pessoas if p["camera"] in cameras})
        n = min(len(envs[m["trilha"]][0]) for m in mics)
        pontos = {}
        try:
            ref = next(i["path"] for i in info if i["trilha"] == mics[0]["trilha"])
            lags = deslocamentos(ref, [cameras[c] for c in cams])
            base = {}
            for c, (lag, _) in zip(cams, lags):
                e = _env_camera(cameras[c], t0, n * 0.1, lag, n)
                base[c] = (e - e.mean()) / (e.std() + 1e-6)
            matriz = np.vstack([envs[m["trilha"]][0][:n] for m in mics])
            for mi, m in enumerate(mics):
                outros_max = np.max(np.delete(matriz, mi, axis=0), axis=0) if len(mics) > 1 else np.full(n, -200.0)
                dom = (matriz[mi] > envs[m["trilha"]][1]) & (matriz[mi] - outros_max > 6)
                for c in cams:
                    pontos[(mi, c)] = float(base[c][dom].mean() - base[c][~dom].mean()) if dom.any() and (~dom).any() else 0.0
        except Exception:
            pontos = {}
        quantas = min(len(mics), n_pessoas)
        melhores = []
        for perm in permutations(range(len(mics)), quantas):  # perm[k] = microfone da pessoa k
            tot = sum(pontos.get((perm[k], pessoas[k]["camera"]), 0.0) for k in range(quantas))
            melhores.append((tot, perm))
        melhores.sort(key=lambda z: -z[0])
        tot1, perm1 = melhores[0]
        tot2 = melhores[1][0] if len(melhores) > 1 else tot1 - 1
        cam_unicas = len({p["camera"] for p in pessoas}) == n_pessoas
        fortes = bool(pontos) and all(pontos.get((perm1[k], pessoas[k]["camera"]), 0.0) > 0.15 for k in range(quantas))
        margem = (tot1 - tot2) / (abs(tot1) + 1e-6)
        res["modo"] = "microfones"
        res["escolha"] = {pessoas[k]["nome"]: mics[perm1[k]]["trilha"] for k in range(quantas)}
        res["confiavel"] = bool(cam_unicas and fortes and margem > 0.25 and quantas == n_pessoas)
        return res

    unica = master or (max(falas, key=lambda i: i["cobertura"]) if falas else None)
    if unica:
        res.update(modo="voz_unica", escolha={"trilha": unica["trilha"]}, confiavel=True)
    return res


# ------------------------------------------------ equalizar o volume das vozes

def _rms_fala_db(env, limiar, ativo=None):
    """Volume médio (dB) só nos momentos de fala. env = dB por 0,1 s."""
    import numpy as np

    m = env > limiar
    if ativo is not None and (m & ativo).sum() >= 10:
        m = m & ativo
    if not m.any():
        return float(np.percentile(env, 95))
    return float(10 * np.log10(np.mean(10 ** (env[m] / 10.0)) + 1e-12))


def equalizar_audio(caminho, saida, canais=None, canal=None, trechos=None, recorte=None,
                    alvo_db=-20.0, limite_db=(-12.0, 24.0)):
    """Gera um áudio novo em que todas as vozes têm o mesmo volume (nada no original muda).
    - Microfones separados: passe 'canais' (um por pessoa); sai um arquivo só com esses canais, na
      mesma ordem, cada um com o seu ganho.
    - Trilha única: passe 'canal' e 'trechos' [{ini, fim, quem}]; o ganho muda a cada pessoa.
    O arquivo cobre só o recorte (com 1 s de folga); 'offset' diz onde ele começa no original."""
    import numpy as np

    total = duracao_total(caminho)
    rec = _recorte_ok(recorte, total)
    ini = max(0.0, rec[0] - 1.0) if rec else 0.0
    fim = min(total, rec[1] + 1.0) if rec else total
    dur = fim - ini
    os.makedirs(os.path.dirname(saida), exist_ok=True)
    lo, hi = limite_db

    if trechos:  # trilha única, ganho por pessoa
        env = envelope_db(ler_canal(caminho, canal, 8000, ini, dur), 8000, 0.1)
        limiar = min(float(np.percentile(env, 10)) + 12, float(np.percentile(env, 95)) - 30)
        quem = [None] * len(env)
        for t in trechos:
            a, b = int(round((t["ini"] - ini) / 0.1)), int(round((t["fim"] - ini) / 0.1))
            for i in range(max(0, a), min(len(env), b)):
                quem[i] = t["quem"]
        nomes = sorted({q for q in quem if q})
        ganho = {}
        for nome in nomes:
            m = np.array([q == nome for q in quem])
            ganho[nome] = float(np.clip(alvo_db - _rms_fala_db(env, limiar, m), lo, hi))
        curva = np.zeros(len(env))
        ult = 0.0
        for i, q in enumerate(quem):
            if q:
                ult = ganho[q]
            curva[i] = ult
        k = 3  # suaviza a troca de ganho (~0,3 s)
        curva = np.convolve(np.pad(curva, (k, k), mode="edge"), np.ones(2 * k + 1) / (2 * k + 1), mode="valid")
        taxa = 48000
        x = ler_canal(caminho, canal, taxa, ini, dur)
        centros = (np.arange(len(curva)) + 0.5) * 0.1
        g = 10 ** (np.interp(np.arange(len(x)) / taxa, centros, curva) / 20.0)
        y = (x * g).astype(np.float32)
        r = subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", str(taxa),
                            "-ac", "1", "-i", "-", "-af", "alimiter=limit=0.97", "-c:a", "pcm_s24le", saida],
                           input=y.tobytes(), capture_output=True)
        if r.returncode != 0:
            raise RuntimeError("FFmpeg não gravou o áudio: " + r.stderr.decode("utf-8", "replace")[-300:])
        return {"arquivo": saida, "offset": ini, "mapa": {str(canal): 0}, "ganhos": {k: round(v, 1) for k, v in ganho.items()}}

    canais = list(dict.fromkeys(int(c) for c in canais))
    envs = [envelope_db(ler_canal(caminho, c, 8000, ini, dur), 8000, 0.1) for c in canais]
    n = min(len(e) for e in envs)
    envs = [e[:n] for e in envs]
    ganho = {}
    for i, c in enumerate(canais):
        limiar = min(float(np.percentile(envs[i], 10)) + 12, float(np.percentile(envs[i], 95)) - 30)
        dominante = None
        if len(envs) > 1:
            outros = np.max(np.vstack([envs[j] for j in range(len(envs)) if j != i]), axis=0)
            dominante = (envs[i] - outros) > 6
        ganho[c] = float(np.clip(alvo_db - _rms_fala_db(envs[i], limiar, dominante), lo, hi))
    pan = "pan=%dc|" % len(canais) + "|".join("c%d=%.4f*c%d" % (i, 10 ** (ganho[c] / 20.0), c) for i, c in enumerate(canais))
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if ini:
        cmd += ["-ss", "%.3f" % ini]
    cmd += ["-t", "%.3f" % dur, "-i", caminho, "-af", pan + ",alimiter=limit=0.97", "-c:a", "pcm_s24le", saida]
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError("FFmpeg não gravou o áudio: " + r.stderr.decode("utf-8", "replace")[-300:])
    return {"arquivo": saida, "offset": ini, "mapa": {str(c): i for i, c in enumerate(canais)},
            "ganhos": {str(c): round(g, 1) for c, g in ganho.items()}}


# ----------------------------------- defeitos de câmera (tremida, chicote, desfoque)

SENSIBILIDADE_CAMERA = {"baixa": 1.6, "media": 1.0, "alta": 0.65}


def defeitos_camera(caminho, ini, fim, sensibilidade="media", fps=10, largura=320):
    """Procura momentos ruins no vídeo de uma câmera, no intervalo [ini, fim] (tempo do arquivo).
    Devolve [{"a","b","tipo"}]: 'chicote' (movimento brusco do quadro), 'tremida' (balanço repetido)
    e 'desfoque' (perda de nitidez). Mede o movimento do quadro inteiro, não o das pessoas."""
    import numpy as np
    try:
        import cv2
    except ImportError:
        raise RuntimeError("Falta a biblioteca de imagem (cv2). Rode o INSTALAR.bat de novo.")
    k = SENSIBILIDADE_CAMERA.get(str(sensibilidade).lower(), 1.0)
    W, H = tamanho_video(caminho)
    aw = largura
    ah = int(round(H * aw / W / 2.0)) * 2
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-hwaccel", "auto"]
    if ini > 0:
        cmd += ["-ss", f"{ini:.3f}"]
    cmd += ["-t", f"{max(0.5, fim - ini):.3f}", "-i", caminho, "-an",
            "-vf", f"fps={fps},scale={aw}:{ah},format=gray", "-f", "rawvideo", "-"]
    bruto = subprocess.run(cmd, capture_output=True).stdout
    tam = aw * ah
    n = len(bruto) // tam
    if n < fps * 2:
        return []
    quadros = np.frombuffer(bruto[: n * tam], dtype=np.uint8).reshape(n, ah, aw)
    janela = cv2.createHanningWindow((aw, ah), cv2.CV_32F)
    dx = np.zeros(n); dy = np.zeros(n); ok = np.zeros(n, dtype=bool); nitidez = np.zeros(n)
    anterior = None
    for i in range(n):
        q = quadros[i].astype(np.float32)
        nitidez[i] = cv2.Laplacian(quadros[i], cv2.CV_32F).var()
        if anterior is not None:
            (sx, sy), resp = cv2.phaseCorrelate(anterior, q, janela)
            if resp > 0.05:  # só confia quando as duas imagens se parecem
                dx[i], dy[i], ok[i] = sx / aw, sy / aw, True  # em larguras do quadro
        anterior = q
    mov = np.hypot(dx, dy)
    achados = []  # (a, b, tipo) em quadros
    # chicote: deslocamento grande entre dois quadros seguidos
    lim_chicote = 0.05 * k
    for i in np.where(ok & (mov > lim_chicote))[0]:
        achados.append((i - 3, i + 6, "chicote"))
    # tremida: em 1 s, o quadro muda de direção várias vezes com movimento pequeno mas constante
    w = fps
    lim_tremer = 0.006 * k
    for i in range(0, n - w):
        seg_x, seg_y, seg_ok = dx[i:i + w], dy[i:i + w], ok[i:i + w]
        if seg_ok.sum() < w * 0.7:
            continue
        def inversoes(v):
            v = v[np.abs(v) > 0.0015]
            return int((np.sign(v[1:]) != np.sign(v[:-1])).sum()) if len(v) > 1 else 0
        if max(inversoes(seg_x), inversoes(seg_y)) >= 4 and np.mean(mov[i:i + w][seg_ok]) > lim_tremer:
            achados.append((i, i + w, "tremida"))
    # desfoque: nitidez cai muito abaixo do normal da câmera (mediana das últimas ~5 s)
    ref = np.array([np.median(nitidez[max(0, i - 5 * fps): i + 1]) for i in range(n)])
    ruim = nitidez < ref * (0.35 / k)
    i = 0
    while i < n:
        if ruim[i]:
            j = i
            while j < n and ruim[j]:
                j += 1
            if j - i >= 3:
                achados.append((i, j, "desfoque"))
            i = j
        else:
            i += 1
    # junta e converte para segundos
    achados.sort()
    saida = []
    for a, b, tipo in achados:
        a, b = max(0, a) / fps + ini, min(n, b) / fps + ini
        if saida and a <= saida[-1]["b"] + 0.2:
            saida[-1]["b"] = max(saida[-1]["b"], b)
            if tipo not in saida[-1]["tipo"]:
                saida[-1]["tipo"] += "+" + tipo
        else:
            saida.append({"a": float(round(a, 2)), "b": float(round(b, 2)), "tipo": tipo})
    return saida


def trocar_por_defeitos(trechos, defeitos, cameras_ordem, geral):
    """trechos: [{ini,fim,quem,camera}] em tempo do gravador. defeitos: {camera: [(a,b)]} no mesmo
    tempo. Onde a câmera escolhida está ruim, usa outra boa (a geral primeiro). Devolve (trechos, trocas)."""
    def ruim(cam, a, b):
        return any(x < b and y > a for x, y in defeitos.get(cam, []))

    saida, trocas = [], []
    for tr in trechos:
        cam = tr["camera"] or geral
        pontos = {tr["ini"], tr["fim"]}
        for x, y in defeitos.get(cam, []):
            for v in (x, y):
                if tr["ini"] < v < tr["fim"]:
                    pontos.add(v)
        pontos = sorted(pontos)
        for a, b in zip(pontos, pontos[1:]):
            nova = cam
            if ruim(cam, a, b):
                alternativas = [geral] + [c for c in cameras_ordem if c not in (geral, cam)]
                for alt in alternativas:
                    if alt != cam and not ruim(alt, a, b):
                        nova = alt
                        break
            novo = dict(tr)
            novo["ini"], novo["fim"], novo["camera"] = a, b, nova
            if nova != cam:
                trocas.append({"a": round(a, 2), "b": round(b, 2), "de": cam, "para": nova})
            saida.append(novo)
    return saida, trocas


def deslocamentos(ref, outros, duracao=600, maximo=30.0):
    """Quanto cada arquivo em 'outros' está atrasado (+) ou adiantado (-) em
    relação a 'ref', comparando o áudio (envelope). Devolve [(deslocamento, confiança)]."""
    import numpy as np

    def preparar(caminho):
        x = np.abs(ler_canal(caminho, None, 8000, 0, duracao))
        m = len(x) // 20 * 20
        x = x[:m].reshape(-1, 20).mean(axis=1)  # 400 amostras por segundo
        x = x - x.mean()
        return x / (x.std() + 1e-9)

    a = preparar(ref)
    resultado = []
    for caminho in outros:
        b = preparar(caminho)
        tam = 1
        while tam < len(a) + len(b):
            tam *= 2
        corr = np.fft.irfft(np.fft.rfft(b, tam) * np.conj(np.fft.rfft(a, tam)), tam)
        lim = int(maximo * 400)
        # lag k: b[n+k] ~ a[n]
        valores = np.concatenate([corr[-lim:], corr[: lim + 1]])
        lags = np.arange(-lim, lim + 1)
        i = int(np.argmax(valores))
        conf = float((valores[i] - valores.mean()) / (valores.std() + 1e-9))
        resultado.append((float(lags[i] / 400.0), conf))
    return resultado



def sincronia_segura(ref, outros, canal=None, bloco=60, blocos=8):
    """Em que segundo de cada arquivo de 'outros' começa o áudio 'ref', sem limite de distância.
    Cada bloco de 'ref' é procurado no arquivo inteiro; só vale se pelo menos 3 concordarem.
    Devolve [(segundos ou None, quantos blocos concordaram)]."""
    import numpy as np

    def variacao(caminho, canal=None):  # variação do volume a cada 1 ms: não depende do nível do microfone
        x = np.abs(ler_canal(caminho, canal, 8000))
        x = x[: len(x) // 8 * 8].reshape(-1, 8).mean(axis=1)
        x = np.diff(np.log(x + x.mean() * 0.01 + 1e-9))
        return (x - x.mean()).astype(np.float32)

    a = variacao(ref, canal)  # canal da voz: misturar canais mudos e outros microfones confunde
    n = min(bloco * 1000, len(a))
    pontos = sorted({int(p) for p in np.linspace(0, len(a) - n, blocos)})
    saida = []
    for caminho in outros:
        b = variacao(caminho)
        tam = 1
        while tam < len(b) + n:
            tam *= 2
        fb = np.fft.rfft(b, tam)
        achados = []
        for p in pontos:
            corr = np.fft.irfft(fb * np.conj(np.fft.rfft(a[p:p + n], tam)), tam)
            k = int(np.argmax(corr))
            achados.append(((k if k <= len(b) else k - tam) - p) / 1000.0)
        grupo = max(([x for x in achados if abs(x - c) <= 0.06] for c in achados), key=len)
        ok = len(grupo) >= min(3, len(pontos))
        saida.append((float(np.median(grupo)) if ok else None, len(grupo)))
    return saida


def sincronia_fina(ref, outro, grosso, pad=2.0, duracao=90.0, pontos=(0.2, 0.5, 0.8)):
    """Refina o atraso 'grosso' (em segundos) olhando 3 pedaços do arquivo, com
    precisão de 1 ms. Devolve (mediana, lista de medidas)."""
    import numpy as np

    total = duracao_total(ref)

    def env(caminho, inicio, dur):
        x = np.abs(ler_canal(caminho, None, 8000, max(0.0, inicio), dur))
        m = len(x) // 8 * 8
        x = x[:m].reshape(-1, 8).mean(axis=1)  # 1000 amostras por segundo
        x = x - x.mean()
        return x / (x.std() + 1e-9)

    medidas = []
    for p in pontos:
        s = max(0.0, min(total - duracao - 1, p * total))
        a = env(ref, s, duracao)
        b = env(outro, s + grosso - pad, duracao + 2 * pad)
        tam = 1
        while tam < len(a) + len(b):
            tam *= 2
        corr = np.fft.irfft(np.fft.rfft(b, tam) * np.conj(np.fft.rfft(a, tam)), tam)
        faixa = corr[: int(2 * pad * 1000) + 1]
        lag = int(np.argmax(faixa))
        medidas.append(grosso - pad + lag / 1000.0)
    medidas.sort()
    return medidas[len(medidas) // 2], medidas


def priorizar_apresentador(trechos, pessoas, apresentadores, nivel):
    """Dá mais imagem a quem apresenta. nivel 1 = moderado, 2 = bastante.
    'apresentadores' = nome ou lista de nomes. Nos momentos em que o apresentador não está
    falando, falas curtas dos outros (reações) e momentos sem fala dominante (câmera geral)
    ficam na câmera do apresentador que falou por último (ou do primeiro, no começo)."""
    if isinstance(apresentadores, str):
        apresentadores = [apresentadores]
    apresentadores = [a for a in (apresentadores or []) if a]
    if not apresentadores or nivel <= 0:
        return trechos
    cam_de = {p["nome"]: p["camera"] for p in pessoas}
    validos = [a for a in apresentadores if a in cam_de]
    if not validos:
        return trechos
    limite = {1: 4.0, 2: 8.0}.get(nivel, 8.0)
    ultima = cam_de[validos[0]]
    for tr in trechos:
        if tr["quem"] in validos:
            ultima = cam_de[tr["quem"]]
            continue
        if tr["quem"] == "geral" or (tr["fim"] - tr["ini"]) < limite:
            tr["camera"] = ultima
    return trechos


# ---------------------------------------- troca de câmera pelo olhar (rosto virado para a lente)

def _serie_olhar(caminho, a0, dur, fps=2, largura=480):
    """Para cada 1/fps segundo do trecho [a0, a0+dur] (tempo do arquivo), nota de 'rosto de frente para a
    câmera' (0 = nenhum rosto de frente). Lê só os quadros-chave, o que é bem mais rápido."""
    import numpy as np
    import cv2
    W, H = tamanho_video(caminho)
    ah = int(round(H * largura / W / 2.0)) * 2
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-hwaccel", "auto", "-skip_frame", "nokey"]
    if a0 > 0:
        cmd += ["-ss", f"{a0:.3f}"]
    cmd += ["-t", f"{dur:.3f}", "-i", caminho, "-an", "-vf", f"fps={fps},scale={largura}:{ah},format=gray",
            "-f", "rawvideo", "-"]
    bruto = subprocess.run(cmd, capture_output=True).stdout
    tam = largura * ah
    n = len(bruto) // tam
    det = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    if det.empty():
        raise RuntimeError("Não achei o detector de rostos do OpenCV. Rode o instalador de novo.")
    nota = np.zeros(n)
    for i in range(n):
        q = np.frombuffer(bruto[i * tam:(i + 1) * tam], dtype=np.uint8).reshape(ah, largura)
        if i and bruto[i * tam:(i + 1) * tam] == bruto[(i - 1) * tam:i * tam]:
            nota[i] = nota[i - 1]  # quadro repetido (só há um quadro-chave nesse intervalo)
            continue
        q = cv2.equalizeHist(q)
        faces, _, pesos = det.detectMultiScale3(q, scaleFactor=1.1, minNeighbors=4,
                                                minSize=(largura // 16, largura // 16), outputRejectLevels=True)
        if len(faces):
            k = int(np.argmax([w * h for (x, y, w, h) in faces]))
            nota[i] = float(pesos[k]) * (faces[k][2] / largura * 8)  # peso da detecção x tamanho do rosto
    return nota


def decidir_olhar(series, fps=2, minimo=2.5, folga=0.5, antecipo=0.3):
    """series: {camera: array de notas}. Devolve [(ini, fim, camera)] em segundos desde o começo da série.
    A câmera escolhida é a que mais 'vê o rosto de frente'. A decisão usa uma suavização curta; depois cada
    troca é puxada para trás, até o instante em que a nova câmera passou a ser a melhor, e sai um pouco
    antes (antecipo), para o corte não parecer atrasado."""
    import numpy as np
    cams = list(series.keys())
    n = min(len(v) for v in series.values())
    if n < fps * 4:
        return []
    k = max(1, int(round(fps * folga * 2)))
    suave = {c: np.convolve(series[c][:n], np.ones(k) / k, mode="same") for c in cams}
    atual, escolha = None, []
    for i in range(n):
        melhor = max(cams, key=lambda c: suave[c][i])
        if suave[melhor][i] <= 0.05:
            cam = atual  # ninguém de frente: segue na mesma câmera
        elif atual is None or melhor == atual:
            cam = melhor
        else:
            cam = melhor if suave[melhor][i] > suave[atual][i] * 1.15 + 0.05 else atual
        if cam is None:
            cam = melhor
        atual = cam
        escolha.append(cam)
    # puxa cada troca para o instante em que a nova câmera realmente passou a ser a melhor
    for i in range(1, n):
        if escolha[i] != escolha[i - 1]:
            nova, velha = escolha[i], escolha[i - 1]
            j = i
            while j > 0 and i - j < int(3 * fps) and escolha[j - 1] == velha and suave[nova][j - 1] >= suave[velha][j - 1] and suave[nova][j - 1] > 0.05:
                j -= 1
            for q in range(j, i):
                escolha[q] = nova
    # planos mínimos: pedaços curtos viram parte do plano vizinho
    planos = []
    for i, c in enumerate(escolha):
        if planos and planos[-1][2] == c:
            planos[-1][1] = (i + 1) / fps
        else:
            planos.append([i / fps, (i + 1) / fps, c])
    while len(planos) > 1:
        j = min(range(len(planos)), key=lambda x: planos[x][1] - planos[x][0])
        if planos[j][1] - planos[j][0] >= minimo:
            break
        v = j - 1 if j > 0 else 1
        planos[v][0] = min(planos[v][0], planos[j][0])
        planos[v][1] = max(planos[v][1], planos[j][1])
        del planos[j]
        fund = [planos[0]]
        for p in planos[1:]:
            if p[2] == fund[-1][2]:
                fund[-1][1] = p[1]
            else:
                fund.append(p)
        planos = fund
    # cada troca sai um pouco antes
    for i in range(1, len(planos)):
        t = max(planos[i - 1][0] + 0.5, planos[i][0] - antecipo)
        planos[i - 1][1] = planos[i][0] = t
    return [(a, b, c) for a, b, c in planos]


def _trechos_pelo_olhar_haar(cameras, atraso, rec0, rec1):
    """Trechos [{ini, fim, quem, camera}] em tempo do gravador, escolhidos pelo olhar. [] se não deu."""
    from concurrent.futures import ThreadPoolExecutor
    fps = 4  # amostras por segundo (os quadros-chave se repetem entre si)

    def uma(cam):
        import numpy as np
        d = atraso[cam]["valor"]
        a0 = max(0.0, rec0 + d)
        nota = _serie_olhar(cameras[cam], a0, rec1 - rec0 - max(0.0, -(rec0 + d)), fps)
        falta = int(round((a0 - d - rec0) * fps))  # câmera que começa depois: completa o começo com zeros
        return cam, (np.concatenate([np.zeros(max(0, falta)), nota]) if falta > 0 else nota)

    with ThreadPoolExecutor(max_workers=max(1, len(cameras))) as ex:
        series = dict(ex.map(uma, list(cameras.keys())))
    if not any(len(v) and float(v.max()) > 0 for v in series.values()):
        return []
    planos = decidir_olhar(series, fps)
    return [{"ini": rec0 + a, "fim": rec0 + b, "quem": "olhar", "camera": c} for a, b, c in planos]



# ---- corte pelo olhar v2: mede para onde a cabeça aponta (YuNet) e lê só os quadros-chave do disco ----
MODELO_ROSTO = "face_detection_yunet_2023mar.onnx"
SHA_MODELO_ROSTO = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
_HWACCEL = {}
_TRAVA_HW = threading.Lock()
_TRAVA_MODELO = threading.Lock()


MODELO_QUEM = "face_recognition_sface_2021dec.onnx"  # diz se dois rostos são da mesma pessoa (OpenCV Zoo, Apache 2.0)
SHA_MODELO_QUEM = "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"
URL_MODELO_QUEM = "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/"
_PESSOAS_VISTAS = {}


def _quadro(caminho, t):
    """Um quadro de 960 px, com o contraste corrigido (o material em log sai lavado). None se não der."""
    import cv2
    import numpy as np
    try:
        # arquivo que esta so na nuvem (OneDrive): ler um quadro mandaria baixar o video inteiro
        if getattr(os.stat(caminho), "st_file_attributes", 0) & 0x441000:
            return None
        r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", "%.2f" % max(0.0, t), "-skip_frame", "nokey", "-i", caminho,
                            "-an", "-frames:v", "1", "-vf", "scale=960:-2,normalize=smoothing=0:independence=0,eq=saturation=1.3",
                            "-f", "image2pipe", "-c:v", "bmp", "-"], capture_output=True, timeout=20)
        return cv2.imdecode(np.frombuffer(r.stdout, np.uint8), cv2.IMREAD_COLOR) if r.stdout else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def _guardar_foto(img, chave):
    """Grava a foto pequena do painel; o nome é sempre o mesmo para a mesma imagem."""
    import cv2
    import hashlib
    nome = "cam_" + hashlib.sha1(chave.encode("utf-8")).hexdigest()[:16] + ".jpg"
    with open(os.path.join(_RAIZ, "painel", "img", nome), "wb") as f:
        f.write(cv2.imencode(".jpg", img)[1].tobytes())
    return nome


def juntar_rostos(rostos, limite=0.42):
    """Agrupa por pessoa. Cada rosto: {"v": assinatura de tamanho 1, "alt": altura, "quadro": de qual quadro veio}.
    Dois rostos do mesmo quadro nunca são a mesma pessoa."""
    import numpy as np
    grupos = []
    for r in sorted(rostos, key=lambda r: -r["alt"]):  # os maiores primeiro: são os mais nítidos
        notas = []
        for g in grupos:
            if all(x["quadro"] != r["quadro"] for x in g):
                m = np.sum([x["v"] for x in g], axis=0)
                notas.append((float(m @ r["v"]) / (float(np.linalg.norm(m)) + 1e-9), g))
        nota, grupo = max(notas, key=lambda n: n[0], default=(0, None))
        if nota >= limite:
            grupo.append(r)
        else:
            grupos.append([r])
    return grupos


def pessoas_das_cameras(cameras):
    """cameras = {"V1": [[arquivo, segundo], ...]}. Devolve a foto de cada câmera, quantas pessoas aparecem juntas nela
    e as pessoas achadas, com o tamanho do rosto em cada câmera. Rosto visto uma vez só é descartado (figurante, imagem de VT)."""
    import time
    from concurrent.futures import ThreadPoolExecutor
    import cv2
    import numpy as np
    chave = json.dumps(cameras, sort_keys=True)
    pasta = os.path.join(_RAIZ, "painel", "img")
    pronto = _PESSOAS_VISTAS.get(chave)
    if pronto and all(os.path.isfile(os.path.join(pasta, f["foto"])) for f in list(pronto["cameras"].values()) + pronto["pessoas"] if f["foto"]):
        return pronto
    for velha in os.listdir(pasta):  # as fotos antigas nao se acumulam
        if re.fullmatch(r"cam_[0-9a-f]{16}\.jpg", velha) and time.time() - os.path.getmtime(os.path.join(pasta, velha)) > 7 * 86400:
            try:
                os.remove(os.path.join(pasta, velha))
            except OSError:
                pass
    m_rosto = _modelo_rosto()
    m_quem = _modelo(MODELO_QUEM, SHA_MODELO_QUEM, URL_MODELO_QUEM)
    reconhece = bool(m_rosto and m_quem)
    pedidos = [(cam, i, str(p[0]), float(p[1])) for cam, pontos in cameras.items() for i, p in enumerate(pontos[:5])]
    with ThreadPoolExecutor(max_workers=4) as ex:
        quadros = list(ex.map(lambda p: _quadro(p[2], p[3]), pedidos))
    rec = cv2.FaceRecognizerSF.create(m_quem, "") if reconhece else None
    rostos, saida = [], {cam: {"foto": "", "lidas": 0, "juntas": 0} for cam in cameras}
    for (cam, i, caminho, t), img in zip(pedidos, quadros):
        if img is None:
            continue
        saida[cam]["lidas"] += 1
        h, w = img.shape[:2]
        origem = "%s|%.2f" % (caminho, t)
        if i == len(cameras[cam][:5]) // 2 or not saida[cam]["foto"]:
            saida[cam]["foto"] = _guardar_foto(cv2.resize(img, (320, max(2, round(320 * h / w)))), origem)
        if not reconhece:
            continue
        achados = cv2.FaceDetectorYN.create(m_rosto, "", (w, h), 0.75, 0.3, 20).detect(img)[1]
        for f in achados if achados is not None else []:
            if f[3] < h * 0.06:  # gente ao fundo
                continue
            v = rec.feature(rec.alignCrop(img, f))[0]
            meio_x, meio_y, lado = f[0] + f[2] / 2, f[1] + f[3] * 0.48, f[3] * 0.95
            x, y = int(max(0, meio_x - lado)), int(max(0, meio_y - lado))
            rostos.append({"v": v / (np.linalg.norm(v) + 1e-9), "alt": float(f[3] / h), "quadro": (cam, i), "cam": cam,
                           "img": img[y:int(meio_y + lado), x:int(meio_x + lado)].copy(), "origem": "%s|%d" % (origem, x)})
    pessoas, por_quadro = [], {}
    for g in juntar_rostos(rostos):
        cams = {}
        for cam in cameras:
            dela = [r for r in g if r["cam"] == cam]
            if len(dela) >= (2 if saida[cam]["lidas"] > 2 else 1):
                cams[cam] = round(float(np.median([r["alt"] for r in dela])), 3)
                for r in dela:
                    por_quadro[r["quadro"]] = por_quadro.get(r["quadro"], 0) + 1
        if cams:
            melhor = max((r for r in g if r["cam"] in cams), key=lambda r: r["alt"])
            pessoas.append({"foto": _guardar_foto(cv2.resize(melhor["img"], (160, 160)), melhor["origem"]), "cams": cams})
    for cam in cameras:  # "juntas" = quantas pessoas aparecem ao mesmo tempo em pelo menos metade dos momentos
        n = sorted((por_quadro.get((cam, i), 0) for c, i, _, _ in pedidos if c == cam), reverse=True)[:max(1, saida[cam]["lidas"])]
        saida[cam]["juntas"] = n[len(n) // 2] if n else 0
    pessoas.sort(key=lambda p: min(p["cams"], key=lambda c: -p["cams"][c]))
    res = {"cameras": saida, "pessoas": pessoas, "reconhece": reconhece}
    if reconhece:
        _PESSOAS_VISTAS.clear()
        _PESSOAS_VISTAS[chave] = res
    return res


def _modelo(nome, sha, url=None):
    """Caminho de um modelo pequeno. Baixa uma vez (do endereço das atualizações, se não vier outro) e confere
    a integridade. None se não der (quem chama segue sem ele)."""
    import hashlib
    caminho = os.path.join(_RAIZ, "modelos", nome)
    with _TRAVA_MODELO:
        if os.path.isfile(caminho):
            return caminho
        try:
            dados = _baixar(nome, url)
            if hashlib.sha256(dados).hexdigest() != sha:
                print("[podcast-pro] o modelo veio corrompido:", nome)
                return None
            os.makedirs(os.path.dirname(caminho), exist_ok=True)
            with open(caminho + ".novo", "wb") as f:
                f.write(dados)
            os.replace(caminho + ".novo", caminho)
            return caminho
        except Exception as e:
            print("[podcast-pro] não consegui baixar o modelo", nome, e)
            return None


def _modelo_rosto():
    """Detector de rostos com pontos do rosto (YuNet). Sem ele, o olhar usa o detector antigo."""
    return _modelo(MODELO_ROSTO, SHA_MODELO_ROSTO)


def _hwaccel_video(caminho):
    """Decodifica pela placa NVIDIA (cuda) se funcionar nesta máquina; senão deixa o FFmpeg escolher."""
    with _TRAVA_HW:
        if "v" not in _HWACCEL:
            _HWACCEL["v"] = "auto"
            try:
                r = subprocess.run(["ffmpeg", "-v", "error", "-hwaccel", "cuda", "-skip_frame", "nokey", "-t", "2",
                                    "-i", caminho, "-an", "-frames:v", "1", "-f", "null", "-"],
                                   capture_output=True, timeout=30)
                if r.returncode == 0:
                    _HWACCEL["v"] = "cuda"
            except Exception:
                pass
        return _HWACCEL["v"]


def _desvio_rosto(det, img):
    """Quanto a cabeça está virada em relação a esta câmera (0 = olhando para ela). inf = sem rosto."""
    import numpy as np
    _, f = det.detect(img)
    if f is None or not len(f):
        return float("inf")
    f = max(f, key=lambda r: r[2] * r[3])  # o rosto maior (quem está na frente)
    od, oe, nariz = f[4:6], f[6:8], f[8:10]
    dist = float(np.linalg.norm(oe - od)) + 1e-6
    meio = (od + oe) / 2
    yaw = (nariz[0] - meio[0]) / dist
    pitch = (nariz[1] - meio[1]) / dist - 0.55  # ~0,55 com a cabeça reta
    return float(abs(yaw) + 0.5 * max(0.0, abs(pitch) - 0.25))


def _serie_desvio(caminho, a0, dur, fps, modelo, largura=320):
    """Desvio da cabeça a cada 1/fps s, lendo só os quadros-chave (o resto nem sai do disco)."""
    import numpy as np
    import cv2
    W, H = tamanho_video(caminho)
    ah = int(round(H * largura / W / 2.0)) * 2
    det = cv2.FaceDetectorYN.create(modelo, "", (largura, ah), 0.6, 0.3, 20)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-hwaccel", _hwaccel_video(caminho),
           "-discard", "nokey", "-skip_frame", "nokey"]
    if a0 > 0:
        cmd += ["-ss", f"{a0:.3f}"]
    cmd += ["-t", f"{dur:.3f}", "-i", caminho, "-an", "-vf", f"fps={fps},scale={largura}:{ah}",
            "-pix_fmt", "bgr24", "-f", "rawvideo", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    tam = largura * ah * 3
    out, ant, val = [], None, float("inf")
    try:
        while True:
            b = p.stdout.read(tam)
            if len(b) < tam:
                break
            q = np.frombuffer(b, np.uint8).reshape(ah, largura, 3)
            amostra = q[::16, ::16]
            if ant is not None and np.array_equal(amostra, ant):
                out.append(val)  # quadro-chave repetido: mesma nota
                continue
            ant = amostra.copy()
            val = _desvio_rosto(det, q)
            out.append(val)
    finally:
        p.stdout.close()
        p.wait()
    return np.array(out, dtype=float)


def _mediana3(x):
    import numpy as np
    y = x.copy()
    for i in range(1, len(x) - 1):
        y[i] = np.median(x[i - 1:i + 2])
    return y


def trechos_pelo_olhar(cameras, atraso, rec0, rec1, minimo=2.0, margem=0.08, antecipo=0.25):
    """Trechos [{ini, fim, quem, camera}] em tempo do gravador: em cada momento, a câmera para a qual a
    cabeça está mais virada. [] se não achou rosto. Sem o detector novo, usa o antigo."""
    import numpy as np
    import time as _t
    from concurrent.futures import ThreadPoolExecutor
    modelo = _modelo_rosto()
    if not modelo:
        return _trechos_pelo_olhar_haar(cameras, atraso, rec0, rec1)
    fps = 2
    t0 = _t.time()

    def uma(cam):
        d = atraso[cam]["valor"]
        a0 = max(0.0, rec0 + d)
        s = _serie_desvio(cameras[cam], a0, rec1 - rec0 - max(0.0, -(rec0 + d)), fps, modelo)
        falta = int(round((a0 - d - rec0) * fps))  # câmera que começa depois: completa o começo
        return cam, (np.concatenate([np.full(falta, np.inf), s]) if falta > 0 else s)

    with ThreadPoolExecutor(max_workers=max(1, len(cameras))) as ex:
        brutas = dict(ex.map(uma, list(cameras.keys())))
    if not any(len(v) and np.isfinite(v).any() for v in brutas.values()):
        return []
    series = {c: _mediana3(v) for c, v in brutas.items()}
    cams = list(series)
    n = min(len(v) for v in series.values())
    # câmera com menor desvio em cada instante, com histerese (não fica trocando por pouco)
    atual, esc = None, []
    for i in range(n):
        melhor = min(cams, key=lambda c: series[c][i])
        if not np.isfinite(series[melhor][i]):
            cam = atual
        elif atual is None:
            cam = melhor
        elif melhor != atual and series[melhor][i] < series[atual][i] - margem:
            cam = melhor
        else:
            cam = atual
        atual = cam if cam is not None else melhor
        esc.append(atual)
    planos = []
    for i, c in enumerate(esc):
        if planos and planos[-1][2] == c:
            planos[-1][1] = (i + 1) / fps
        else:
            planos.append([i / fps, (i + 1) / fps, c])
    while len(planos) > 1:  # planos curtos demais viram parte do vizinho
        j = min(range(len(planos)), key=lambda x: planos[x][1] - planos[x][0])
        if planos[j][1] - planos[j][0] >= minimo:
            break
        v = j - 1 if j > 0 else 1
        planos[v][0] = min(planos[v][0], planos[j][0])
        planos[v][1] = max(planos[v][1], planos[j][1])
        del planos[j]
        fund = [planos[0]]
        for p in planos[1:]:
            if p[2] == fund[-1][2]:
                fund[-1][1] = p[1]
            else:
                fund.append(p)
        planos = fund
    # cada troca vai para o instante em que a nova câmera passa a velha (interpolado entre os
    # quadros-chave) e sai um pouco antes, para não parecer atrasada
    novos = {}
    for k in range(1, len(planos)):
        velha, nova = planos[k - 1][2], planos[k][2]
        t = planos[k][0]
        bv, bn = brutas[velha], brutas[nova]
        i0 = max(1, int(round((t - 1.5) * fps)))
        i1 = min(len(bv), len(bn), int(round((t + 0.5) * fps)) + 1)
        for i in range(i0, i1):
            if bn[i] < bv[i] and (i + 1 >= i1 or bn[i + 1] < bv[i + 1]):
                d0, d1 = bn[i - 1] - bv[i - 1], bn[i] - bv[i]
                fr = d0 / (d0 - d1) if np.isfinite(d0) and d0 > 0 else 1.0
                tc = (i - 1 + fr) / fps
                novos[k] = min(planos[k][1] - minimo / 2, max(planos[k - 1][0] + minimo / 2, tc - antecipo))
                break
    for k, t in novos.items():
        planos[k - 1][1] = planos[k][0] = t
    print("[podcast-pro] olhar: %d trocas em %.1f s (%s)" % (len(planos) - 1, _t.time() - t0, _HWACCEL.get("v")))
    return [{"ini": rec0 + a, "fim": rec0 + b, "quem": "olhar", "camera": c} for a, b, c in planos]


def refinar_trocas(trechos, wav, canal, taxa=16000, janela=3.0, antecipo=0.2):
    """Acerta o instante de cada troca de voz: o corte vai para o começo da fala de quem entra
    (uma pausa seguida de voz com o timbre/altura da nova pessoa), um pouco antes dela começar.
    Sem isso a troca sai alguns segundos atrasada, porque a separação das vozes trabalha em janelas."""
    import numpy as np
    if len(trechos) < 2:
        return trechos
    ini0 = max(0.0, trechos[0]["ini"] - 1.0)
    fim0 = trechos[-1]["fim"] + 1.0
    x = ler_canal(wav, canal, taxa, ini0, fim0 - ini0)
    passo = 0.02
    n = len(x) // int(taxa * passo)
    if n < 100:
        return trechos
    env = 10 * np.log10(np.maximum((x[: n * int(taxa * passo)].reshape(n, -1) ** 2).mean(axis=1), 1e-12))
    limiar = min(float(np.percentile(env, 10)) + 12, float(np.percentile(env, 95)) - 12)
    fala = env > limiar
    # começos de fala: depois de pelo menos 0,25 s de pausa
    pausa_min = int(0.25 / passo)
    onsets = []
    sil = 0
    for i, f in enumerate(fala):
        if f:
            if sil >= pausa_min:
                onsets.append(i * passo + ini0)
            sil = 0
        else:
            sil += 1
    if not onsets:
        return trechos
    # altura típica de cada voz (amostras de até 40 s dos trechos dela)
    def f0_de(a, b):
        ia, ib = int((a - ini0) * taxa), int((b - ini0) * taxa)
        return _f0_mediano(x[max(0, ia):max(0, ib)], taxa)
    altura = {}
    for q in sorted({t["quem"] for t in trechos}):
        valores = []
        for t in trechos:
            if t["quem"] == q and len(valores) < 8:
                m = (t["ini"] + t["fim"]) / 2
                v = f0_de(m - 2.0, min(m + 2.0, t["fim"]))
                if v > 0:
                    valores.append(v)
        altura[q] = float(np.median(valores)) if valores else 0.0
    novos = [dict(t) for t in trechos]
    for k in range(1, len(novos)):
        ant, atu = novos[k - 1], novos[k]
        b = atu["ini"]
        fa, fn = altura.get(ant["quem"], 0.0), altura.get(atu["quem"], 0.0)
        melhor, dist = None, None
        for o in onsets:
            if abs(o - b) > janela:
                continue
            fo = f0_de(o, o + 1.2)
            if fa > 0 and fn > 0 and fo > 0 and abs(fo - fn) >= abs(fo - fa):
                continue  # essa fala parece ser de quem já estava falando
            d = abs(o - b)
            if dist is None or d < dist:
                melhor, dist = o, d
        if melhor is None:
            continue
        nb = melhor - antecipo
        if nb - ant["ini"] < 0.8 or atu["fim"] - nb < 0.8:
            continue
        ant["fim"] = atu["ini"] = round(nb, 2)
    return novos


def alternar_sem_imagem(trechos, pessoas, geral, tempo=11.0):
    """Quem fala mas não aparece em nenhuma câmera (só se ouve a voz): a imagem alterna entre os
    ângulos que existem (ex.: duas câmeras no apresentador), trocando a cada ~'tempo' segundos."""
    sem = {p["nome"] for p in pessoas if p.get("semImagem")}
    if not sem:
        return trechos
    cams = []
    for p in pessoas:
        if not p.get("semImagem") and p["camera"] not in cams:
            cams.append(p["camera"])
    if geral not in cams:
        cams.append(geral)
    if len(cams) < 2:
        return trechos
    saida, atual, entrou = [], None, 0.0
    for tr in trechos:
        if tr["quem"] not in sem:
            cam = tr["camera"] or geral
            if cam != atual:
                atual, entrou = cam, tr["ini"]
            saida.append(tr)
            continue
        if atual is None:
            atual, entrou = cams[0], tr["ini"]
        a = tr["ini"]
        while a < tr["fim"] - 0.01:
            if a - entrou >= tempo:
                atual = cams[(cams.index(atual) + 1) % len(cams)] if atual in cams else cams[0]
                entrou = a
            b = min(tr["fim"], entrou + tempo * 1.3) if tr["fim"] - a > tempo * 1.6 else tr["fim"]
            if b - a < 0.05:
                b = tr["fim"]
            novo = dict(tr)
            novo["ini"], novo["fim"], novo["camera"] = a, b, atual
            saida.append(novo)
            a = b
    return saida


def plano_podcast(wav, cameras, pessoas, geral, minimo, respiro, duracao_minima,
                  cortar_silencios=False, faixas=None, apresentador=None, prioridade=0,
                  trechos_prontos=None, recorte=None, corrigir_camera=None, modo="auto", maximo=None):
    """Junta tudo: sincronia das câmeras, quem fala, silêncios a cortar.
    cameras: {"V1": caminho, ...}. Devolve o plano de montagem."""
    total = duracao_total(wav)
    grossos = deslocamentos(wav, [cameras[k] for k in cameras])
    atraso = {}
    for (nome, caminho), (g, conf) in zip(cameras.items(), grossos):
        fino, medidas = sincronia_fina(wav, caminho, g)
        atraso[nome] = {"valor": fino, "medidas": medidas, "confianca": conf}

    if trechos_prontos:  # trilha única: quem fala já foi descoberto pela voz
        import numpy as np
        janela = 0.1
        trechos = [dict(t) for t in trechos_prontos]
        try:
            trechos = refinar_trocas(trechos, wav, pessoas[0].get("canal") or 0)
        except Exception as ex:
            print("[podcast-pro] refinar trocas falhou:", ex)
        tempo = {}
        for t in trechos:
            tempo[t["quem"]] = tempo.get(t["quem"], 0.0) + (t["fim"] - t["ini"])
        alguem = np.ones(int(total / janela) + 1, dtype=bool)
    else:
        trechos, tempo, alguem, janela = quem_fala(pessoas, wav, duracao_minima=duracao_minima, recorte=recorte)
    trechos = priorizar_apresentador(trechos, pessoas, apresentador, int(prioridade or 0))
    trechos = alternar_sem_imagem(trechos, pessoas, geral)
    if modo == "auto":
        # automático: se há mais câmeras do que pessoas com imagem (vários ângulos da mesma pessoa),
        # o corte vai pelo olhar; se cada câmera é uma pessoa, vai por quem fala
        com_imagem = {p["camera"] for p in pessoas if not p.get("semImagem")}
        modo = "olhar" if len(cameras) > len(com_imagem) else "fala"
    if modo == "olhar":
        rec_o = _recorte_ok(recorte, total)
        pelo_olhar = trechos_pelo_olhar(cameras, atraso, rec_o[0] if rec_o else 0.0, rec_o[1] if rec_o else total,
                                        minimo=max(1.0, float(duracao_minima or 2.0)))
        if pelo_olhar:
            trechos = pelo_olhar
        else:
            print("[podcast-pro] olhar: nenhum rosto de frente encontrado; usando quem fala")
    if maximo:
        trechos = limitar_planos(trechos, geral, float(maximo), float(duracao_minima or 2.0))
    print("[podcast-pro] plano: pessoas=%s tempo=%s trechos=%d" % ([(p["nome"], p["camera"], p.get("canal")) for p in pessoas], {k: round(v) for k, v in tempo.items()}, len(trechos)))

    trocas_defeito, defeitos_achados = [], {}
    if corrigir_camera:
        rec_d = _recorte_ok(recorte, total)
        from concurrent.futures import ThreadPoolExecutor
        def _procurar(cam):
            d = atraso[cam]["valor"]  # a câmera está 'd' segundos adiante do gravador
            a0 = (rec_d[0] if rec_d else 0.0) + d
            b0 = (rec_d[1] if rec_d else total) + d
            return cam, defeitos_camera(cameras[cam], max(0.0, a0), b0, corrigir_camera)
        with ThreadPoolExecutor(max_workers=max(1, len(atraso))) as ex:  # as câmeras são lidas ao mesmo tempo
            resultados = dict(ex.map(_procurar, list(atraso.keys())))
        for cam, info in atraso.items():
            d = info["valor"]
            achados = resultados[cam]
            # em tempo do gravador, com folga para a troca não virar uma "piscada" de menos de 0,6 s
            lista = []
            for x in achados:
                a, b = x["a"] - d - 0.15, x["b"] - d + 0.15
                if b - a < 0.6:
                    c = (a + b) / 2
                    a, b = c - 0.3, c + 0.3
                lista.append((a, b, x["tipo"]))
            defeitos_achados[cam] = lista
        trechos, trocas_defeito = trocar_por_defeitos(
            trechos, {c: [(a, b) for a, b, _ in v] for c, v in defeitos_achados.items()}, list(cameras.keys()), geral)

    # silêncios = janelas em que ninguém fala, com pelo menos 'minimo' segundos
    silencios, ini = [], None
    for i, a in enumerate(list(alguem) + [True]):
        if not a and ini is None:
            ini = i
        elif a and ini is not None:
            if (i - ini) * janela >= minimo:
                silencios.append((ini * janela, i * janela))
            ini = None
    # Faixa do áudio em que TODAS as câmeras têm imagem (as câmeras estão deslocadas
    # em relação ao gravador, então pode sobrar um pedaço sem vídeo no começo/fim).
    inicio_ok, fim_ok = 0.0, total
    for nome, caminho in cameras.items():
        d = atraso[nome]["valor"]
        inicio_ok = max(inicio_ok, -d)
        fim_ok = min(fim_ok, duracao_total(caminho) - d)
    rec = _recorte_ok(recorte, total)
    if rec:  # a sequência só usa um pedaço do material: monta só esse pedaço
        inicio_ok, fim_ok = max(inicio_ok, rec[0]), min(fim_ok, rec[1])
    if faixas:  # só estes trechos (vindos de uma busca)
        base = [(float(x), float(y)) for x, y in faixas if y - x >= 0.3]
    elif cortar_silencios:
        base = [(a, b) for a, b in trechos_a_manter(silencios, total, respiro) if b - a >= 0.3]
    else:
        base = [(0.0, total)]
    manter = []
    for a, b in base:
        a2, b2 = max(a, inicio_ok), min(b, fim_ok)
        if b2 - a2 >= 0.3:
            manter.append((a2, b2))

    def camera_em(t):
        for tr in trechos:
            if tr["ini"] <= t < tr["fim"]:
                return tr["camera"] or geral
        return geral

    pecas, relogio, keeps = [], 0.0, []
    for a, b in manter:
        keeps.append({"a": a, "b": b, "t": relogio})
        cortes = sorted({a, b} | {x for tr in trechos for x in (tr["ini"], tr["fim"]) if a < x < b})
        locais = []
        for x, y in zip(cortes, cortes[1:]):
            cam = camera_em((x + y) / 2)
            if locais and locais[-1]["camera"] == cam:
                locais[-1]["b"] = y
            else:
                locais.append({"a": x, "b": y, "camera": cam})
        # pedaços curtos demais (< 0.5 s) viram parte do vizinho: nada de "piscadas"
        while len(locais) > 1:
            k = min(range(len(locais)), key=lambda i: locais[i]["b"] - locais[i]["a"])
            if locais[k]["b"] - locais[k]["a"] >= 0.5:
                break
            v = k - 1 if k > 0 else 1
            locais[v]["a"] = min(locais[v]["a"], locais[k]["a"])
            locais[v]["b"] = max(locais[v]["b"], locais[k]["b"])
            del locais[k]
            fund = [locais[0]]
            for p in locais[1:]:
                if p["camera"] == fund[-1]["camera"]:
                    fund[-1]["b"] = p["b"]
                else:
                    fund.append(p)
            locais = fund
        for p in locais:
            p["t"] = relogio + (p["a"] - a)
            pecas.append(p)
        relogio += b - a
    return {"duracao": total, "duracaoFinal": relogio, "atraso": atraso,
            "faixaComImagem": [inicio_ok, fim_ok],
            "tempo": tempo, "keeps": keeps, "pecas": pecas,
            "defeitos": {c: [{"a": round(a, 2), "b": round(b, 2), "tipo": t} for a, b, t in v] for c, v in defeitos_achados.items()},
            "trocasPorDefeito": trocas_defeito}



# --------------------------------------------- legendas do podcast (por palavra)

def misturar_microfones(caminho, canais, taxa=16000):
    """Soma os canais dos microfones das pessoas (sem o ambiente das câmeras)."""
    import numpy as np

    mix = None
    for c in canais:
        x = ler_canal(caminho, c, taxa)
        if mix is None:
            mix = x.copy()
        else:
            n = min(len(mix), len(x))
            mix = mix[:n] + x[:n]
    pico = float(np.abs(mix).max()) if len(mix) else 0.0
    if pico > 0.99:
        mix = mix / pico
    return mix


def transcrever_palavras(audio, modelo, dispositivo, idioma):
    whisper = carregar_modelo(modelo, dispositivo)
    if isinstance(audio, str):  # decodifica com o FFmpeg (não depende do pacote 'av')
        audio = ler_audio(audio)
    segmentos, _ = whisper.transcribe(
        audio, language=idioma, vad_filter=True, beam_size=5,
        word_timestamps=True, condition_on_previous_text=False)
    palavras = []
    for seg in segmentos:
        for w in (seg.words or []):
            texto = w.word.strip()
            if texto:
                palavras.append({"w": texto, "s": round(w.start, 3), "e": round(w.end, 3),
                                 "p": round(float(getattr(w, "probability", 1.0) or 1.0), 2)})
    return palavras


def legendas_em_blocos(palavras, max_chars=42, max_pausa=0.8, max_dur=4.5):
    """Agrupa palavras em legendas de uma linha. Quebra por tamanho, pausa,
    duração, fim de frase ou troca de quem fala."""
    blocos, atual = [], []

    def fechar():
        if atual:
            blocos.append((atual[0]["s"], atual[-1]["e"], " ".join(x["w"] for x in atual)))
            atual.clear()

    for p in palavras:
        if atual:
            texto = " ".join(x["w"] for x in atual) + " " + p["w"]
            pausa = p["s"] - atual[-1]["e"]
            fim_frase = atual[-1]["w"][-1] in ".?!" and (atual[-1]["e"] - atual[0]["s"]) >= 1.2
            troca = p.get("quem") != atual[0].get("quem")
            if (len(texto) > max_chars or pausa > max_pausa or fim_frase or troca
                    or p["e"] - atual[0]["s"] > max_dur):
                fechar()
        atual.append(p)
    fechar()
    return blocos


def legendas_palavra_a_palavra(palavras, max_palavras=2, max_chars=16):
    """Poucas palavras por vez, no estilo de vídeos curtos. Cada legenda dura até
    a próxima começar (no máximo 0,6 s depois da fala)."""
    grupos, atual = [], []
    for p in palavras:
        if atual:
            texto = " ".join(x["w"] for x in atual) + " " + p["w"]
            if (len(atual) >= max_palavras or len(texto) > max_chars
                    or p["s"] - atual[-1]["e"] > 0.8 or p.get("quem") != atual[0].get("quem")):
                grupos.append(atual)
                atual = []
        atual.append(p)
    if atual:
        grupos.append(atual)
    saida = []
    for i, g in enumerate(grupos):
        ini, fim = g[0]["s"], g[-1]["e"]
        limite = grupos[i + 1][0]["s"] if i + 1 < len(grupos) else fim + 0.6
        fim = max(fim, min(fim + 0.6, limite))
        saida.append((ini, fim, " ".join(x["w"] for x in g)))
    return saida


def transcricao_completa(palavras, wav, recorte=None):
    """True se a transcrição guardada cobre o que a sequência usa do áudio (recorte = [ini, fim] em segundos do arquivo),
    ou, sem recorte, metade do arquivo. Não conta um trechinho feito antes pelas legendas In/Out."""
    try:
        if recorte:
            r0, r1 = float(recorte[0]), float(recorte[1])
            dentro = [p for p in palavras if r0 <= p["s"] <= r1]
            return len(dentro) >= 30 and (dentro[-1]["e"] - dentro[0]["s"]) >= 0.6 * (r1 - r0)
        if not palavras or len(palavras) < 30:
            return False
        return (palavras[-1]["e"] - palavras[0]["s"]) >= 0.5 * duracao_total(wav)
    except Exception:
        return False


def legendas_podcast(wav, pessoas, modelo, dispositivo, idioma, reutilizar):
    base = os.path.splitext(wav)[0]
    cache = base + "_palavras.json"
    palavras = None
    if reutilizar and os.path.isfile(cache):
        with open(cache, encoding="utf-8") as f:
            palavras = json.load(f)
        if not transcricao_completa(palavras, wav):
            palavras = None  # só tinha um trecho: transcreve o podcast inteiro
    reaproveitou = palavras is not None
    if palavras is None:
        audio = misturar_microfones(wav, [p["canal"] for p in pessoas])
        palavras = transcrever_palavras(audio, modelo, dispositivo, idioma)
        trechos, _, _, _ = quem_fala(pessoas, wav)
        for p in palavras:
            meio = (p["s"] + p["e"]) / 2
            p["quem"] = next((t["quem"] for t in trechos if t["ini"] <= meio < t["fim"]), "geral")
        with open(cache, "w", encoding="utf-8") as f:
            json.dump(palavras, f, ensure_ascii=False)
    padrao = base + "_legendas.srt"
    curtas = base + "_palavras.srt"
    gravar_srt(padrao, legendas_em_blocos(palavras))
    gravar_srt(curtas, legendas_palavra_a_palavra(palavras))
    return {"padrao": padrao, "curtas": curtas, "palavras": len(palavras),
            "legendasPadrao": len(legendas_em_blocos(palavras)),
            "legendasCurtas": len(legendas_palavra_a_palavra(palavras)),
            "reaproveitou": reaproveitou}



# ------------------------------------- legendas estilizadas (templates .mogrt)

ESTILOS = {  # nome -> template de legenda que o Premiere já traz instalado
    "Bold": "Bold Web Caption.mogrt",
    "Classic": "Classic Web Caption.mogrt",
    "Film": "Film Web Caption.mogrt",
    "Modern": "Modern Web Caption.mogrt",
    "Simple": "Simple Web Caption.mogrt",
}


def pasta_templates():
    base = os.environ.get("APPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Adobe", "Common", "Motion Graphics Templates", "Captions and Subtitles")


def listar_mogrts():
    """Todos os .mogrt da pasta de templates do Premiere (nome amigável, caminho)."""
    raiz = os.path.dirname(pasta_templates())
    achados = []
    for pasta, _, arquivos in os.walk(raiz):
        for a in arquivos:
            if a.lower().endswith(".mogrt") and not a.lower().startswith("autocut"):
                achados.append({"nome": os.path.splitext(a)[0], "caminho": os.path.join(pasta, a)})
    achados.sort(key=lambda x: x["nome"].lower())
    return achados


def _nome_ctrl(c):
    try:
        return c["uiName"]["strDB"][0]["str"]
    except Exception:
        return ""


def _definir(controles, nome, valor):
    """Muda o valor de um controle numérico/menu pelo nome (se existir)."""
    for c in controles:
        if _nome_ctrl(c) == nome:
            c["value"] = valor
            return True
    return False


def gerar_mogrt(base, texto, destino, nome="AutoCut Legenda", enxuto=False, duracao=None,
                tempos=None, limpar_extras=False):
    """Copia um template trocando o texto. 'enxuto' tira miniaturas e idiomas extras."""
    import uuid
    import zipfile

    with zipfile.ZipFile(base) as zin:
        definicao = json.loads(zin.read("definition.json").decode("utf-8"))
        definicao["capsuleID"] = str(uuid.uuid4())  # cada template precisa de um ID próprio
        definicao["capsuleName"] = nome
        if duracao:  # grava a duração desejada no próprio template (em todos os idiomas)
            for info_loc in definicao.get("sourceInfoLocalized", {}).values():
                d = info_loc.get("duration")
                if d and d.get("scale"):
                    d["value"] = max(1, int(round(duracao * d["scale"])))
        if not any(c.get("type") == 6 for c in definicao.get("clientControls", [])):
            raise RuntimeError("Esse template não tem um campo de texto editável, então não dá para usar como legenda.")
        controles = definicao["clientControls"]
        inteligente = any(_nome_ctrl(c) == "Manual Timing Data" for c in controles)
        primeiro = True
        for c in controles:
            if c.get("type") == 6 and primeiro:  # só o 1º campo de texto
                for item in c["value"]["strDB"]:
                    item["str"] = texto
                primeiro = False
            elif (c.get("type") == 6 and limpar_extras and not inteligente
                  and _nome_ctrl(c) != "Manual Timing Data"):
                for item in c["value"]["strDB"]:  # templates com vários textos: limpa os outros
                    item["str"] = ""
        if inteligente:
            # "Smart Captions Engine": destaca a palavra que está sendo falada.
            _definir(controles, "Timing Mode", 3 if tempos else 1)  # Manual ou Igual
            _definir(controles, "Caption Mode", 1)  # por palavras
            _definir(controles, "Words Per Caption", 10)  # a frase inteira de uma vez
            _definir(controles, "Caption Line Mode", 1)
            _definir(controles, "Text Size", 330)  # o template é 4K: o padrão sai minúsculo
            _definir(controles, "Text Position", {"x": 0, "y": 650})  # parte de baixo do quadro
            _definir(controles, "Caption Max Width", 3000)
            if duracao:
                _definir(controles, "Duration, sec", int(math.ceil(duracao)))
            for c in controles:
                if tempos and _nome_ctrl(c) == "Manual Timing Data":
                    for item in c["value"]["strDB"]:
                        item["str"] = ",".join(f"{t:.2f}" for t in tempos)
        with zipfile.ZipFile(destino, "w", zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                if enxuto and not (info.filename == "definition.json" or info.filename.startswith("project.")):
                    continue
                dados = zin.read(info.filename)
                if info.filename == "definition.json":
                    dados = json.dumps(definicao, ensure_ascii=False).encode("utf-8")
                zout.writestr(info.filename, dados)


# ---------------------------------------------------------------------------
# Modelos de legenda guardados num projeto do Premiere (.prproj)
# O servidor troca o texto e a posição das camadas dentro de uma cópia do projeto;
# o painel importa essa cópia e coloca a sequência na timeline.
# ---------------------------------------------------------------------------
MODELOS_PROJETO = {
    "Criativo 1": {
        "base": "base_modelos.prproj",
        "guid": "4446a599-d4e4-4334-93de-6a82fcaab2ac",
        "nome_seq": "MODELO_1",
        "exemplo": ["stories com", "LEGENDAS", "tutorial//como ativar?"],
        "camadas": [30, 31, 32],
        "layout": [
            {"linha": 0, "pos": (0.5, 0.30), "esc": 55},
            {"linha": 2, "pos": (0.5, 0.72), "esc": 70},
            {"linha": 1, "pos": (0.5, 0.50), "esc": 150},
        ],
    },
    "Criativo 2": {
        "base": "base_modelos.prproj",
        "guid": "e1b6e694-43e2-4d4e-863b-e5e56187eda6",
        "nome_seq": "MODELO_2",
        "exemplo": ["LEGENDAS", "criativas e", "ANIMADAS"],
        "camadas": [18, 19, 20],
        "layout": [
            {"pos": (0.5, 0.32)},
            {"pos": (0.5, 0.50), "rot": -6},
            {"pos": (0.5, 0.68)},
        ],
    },
    "Criativo 3": {
        "base": "base_modelos.prproj",
        "guid": "1a1503bd-4a30-476c-8090-dc911e510ca3",
        "nome_seq": "MODELO_3",
        "exemplo": ["ONDE NÃO", "colocar"],
        "camadas": [27, 28, 29],
        "layout": [
            {"linha": 0, "pos": (0.5, 0.40), "esc": 140},
            {"linha": 1, "pos": (0.5, 0.62), "esc": 130, "rot": -4},
            {"linha": 2, "pos": (0.5, 0.90)},
        ],
    },
    "Criativo 4": {
        "base": "base_modelos.prproj",
        "guid": "f882ad1f-cfaa-46a0-8d28-46d807284214",
        "nome_seq": "MODELO_4",
        "exemplo": ["Por que", "legendar", "vídeos", "para redes sociais?"],
        "camadas": [33, 34, 35, 36],
        "layout": [
            {"pos": (0.5, 0.30), "esc": 70},
            {"pos": (0.5, 0.45), "esc": 110},
            {"pos": (0.5, 0.62), "esc": 110},
            {"pos": (0.5, 0.78), "esc": 50},
        ],
    },
}
_BL = re.compile(r'(<StartKeyframeValue Encoding="base64" BinaryHash="[^"]*">)(\s*)([A-Za-z0-9+/=\s]+?)(\s*</StartKeyframeValue>)')
_REF = re.compile(r'<StartKeyframeValue Encoding="base64" BinaryHash="([^"]*)"/>')


def _fb_trocar_texto(b, antigo, novo):
    """Troca um texto dentro do bloco binário (FlatBuffers) de um texto do Premiere."""
    import struct
    ant = antigo.encode("utf-8")
    nov = novo.encode("utf-8")
    corpo = bytearray(b[8:])
    pos = bytes(corpo).find(struct.pack("<I", len(ant)) + ant + b"\0")
    if pos < 0:
        raise ValueError("texto de exemplo não encontrado no modelo")
    refs = [p for p in range(0, len(corpo) - 3, 4)
            if p != pos and p + struct.unpack_from("<I", corpo, p)[0] == pos]
    if not refs:
        raise ValueError("ponteiro do texto não encontrado")
    while len(corpo) % 4:
        corpo.append(0)
    novo_pos = len(corpo)
    corpo += struct.pack("<I", len(nov)) + nov + b"\0"
    while len(corpo) % 4:
        corpo.append(0)
    for p in refs:
        struct.pack_into("<I", corpo, p, novo_pos - p)
    cab = bytearray(b[:8])
    struct.pack_into("<I", cab, 0, len(corpo) - 4)
    return bytes(cab) + bytes(corpo)


def _prproj_camadas(x):
    saida = []
    for m in re.finditer(r"<InstanceName>Nova camada de texto</InstanceName>", x):
        j = x.rfind("<Component ", 0, m.start())
        saida.append(dict(re.findall(r'<Param Index="(\d+)" ObjectRef="(\d+)"/>', x[j:m.start()])))
    return saida


def _prproj_valor(x, oid, valor):
    k = x.find('ObjectID="%s"' % oid)
    a = x.find("<StartKeyframe>", k)
    b = x.find("</StartKeyframe>", a)
    return x[:a] + "<StartKeyframe>" + valor + x[b:]


def _prproj_materializar(x, k):
    a = x.find("<StartKeyframeValue", k)
    m = _REF.match(x, a)
    if not m:
        return x
    h = m.group(1)
    origem = re.search(r'<StartKeyframeValue Encoding="base64" BinaryHash="%s">([^<]*)</StartKeyframeValue>' % re.escape(h), x)
    novo_h = h[:-4] + "%04x" % (abs(hash((k, h))) % 65536)
    return x[:a] + '<StartKeyframeValue Encoding="base64" BinaryHash="%s">%s</StartKeyframeValue>' % (novo_h, origem.group(1)) + x[m.end():]


def preparar_modelo_projeto(nome, linhas):
    """Cria uma cópia do projeto-base com os textos das 'linhas' e devolve caminho + GUID da sequência."""
    import base64
    import gzip
    import hashlib
    cfg = MODELOS_PROJETO.get(nome)
    if not cfg:
        raise RuntimeError("Modelo desconhecido: " + str(nome))
    base = os.path.join(_RAIZ, "modelos", cfg["base"])
    if not os.path.isfile(base):
        raise RuntimeError("Não achei o projeto-base dos modelos: " + base)
    with gzip.open(base, "rb") as g:
        x = g.read().decode("utf-8", errors="replace")
    todas = _prproj_camadas(x)
    linhas = list(linhas) + [""] * (len(cfg["camadas"]) + 2)
    for idx in cfg["camadas"]:  # 1ª passada: camadas que só apontam para outra ganham cópia própria
        x = _prproj_materializar(x, x.find('ObjectID="%s"' % todas[idx]["0"]))
    for i, idx in enumerate(cfg["camadas"]):
        c = todas[idx]
        k = x.find('ObjectID="%s"' % c["0"])
        m = _BL.search(x, k)
        b = base64.b64decode(re.sub(r"\s", "", m.group(3)))
        lay = cfg["layout"][i]
        n = _fb_trocar_texto(b, "Nova camada de texto", linhas[lay.get("linha", i)])
        x = x[:m.start(3)] + base64.b64encode(n).decode() + x[m.end(3):]
        if "pos" in lay:
            x = _prproj_valor(x, c["2"], "-91445760000000000,%s:%s,0,0,0,0,0,0,5,4,0,0,0,0" % lay["pos"])
        if "esc" in lay:
            x = _prproj_valor(x, c["3"], "-91445760000000000,%s.,0,0,0,0,0,0" % lay["esc"])
        if "rot" in lay:
            x = _prproj_valor(x, c["6"], "-91445760000000000,%s.,0,0,0,0,0,0" % lay["rot"])
    pasta = os.path.join(_RAIZ, "modelos", "gerados")
    os.makedirs(pasta, exist_ok=True)
    chave = hashlib.md5(("|".join([nome] + [str(l) for l in linhas])).encode("utf-8")).hexdigest()[:10]
    destino = os.path.join(pasta, "%s_%s.prproj" % (nome.replace(" ", "_"), chave))
    with gzip.open(destino, "wb") as g:
        g.write(x.encode("utf-8"))
    return {"caminho": destino, "guid": cfg["guid"], "nome": cfg["nome_seq"]}



def palavras_do_trecho(caminho, inicio, fim, modelo, dispositivo, idioma):
    """Transcreve (por palavra) só o trecho [inicio, fim] de um arquivo de áudio ou vídeo.
    Guarda o resultado em ..\\cache para não repetir. Tempos devolvidos = tempos do arquivo."""
    import hashlib
    import tempfile
    st = os.stat(caminho)
    chave = hashlib.md5(f"{os.path.abspath(caminho)}|{st.st_size}|{st.st_mtime}|{inicio:.2f}|{fim:.2f}|{modelo}".encode()).hexdigest()[:16]
    pasta = os.path.join(_RAIZ, "cache")
    os.makedirs(pasta, exist_ok=True)
    cache = os.path.join(pasta, chave + "_palavras.json")
    if os.path.isfile(cache):
        with open(cache, encoding="utf-8") as f:
            return cache, len(json.load(f)), True
    dur = max(0.5, fim - inicio)
    with tempfile.TemporaryDirectory() as tmp:
        wav = os.path.join(tmp, "trecho.wav")
        r = subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{max(0.0, inicio):.3f}",
                            "-t", f"{dur:.3f}", "-i", caminho, "-vn", "-ac", "1", "-ar", "16000", wav],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        if not os.path.isfile(wav):
            raise RuntimeError("Não consegui ler o áudio desse trecho: " + (r.stderr or "")[-200:])
        palavras = transcrever_palavras(wav, modelo, dispositivo, idioma)
    for p in palavras:
        p["s"] = round(p["s"] + inicio, 3)
        p["e"] = round(p["e"] + inicio, 3)
    with open(cache, "w", encoding="utf-8") as f:
        json.dump(palavras, f, ensure_ascii=False)
    return cache, len(palavras), False



# ----------------------------------------------- legendas "overlay" (um vídeo transparente só)
# Estilo dos 4 modelos Criativo, desenhados direto pelo programa local (sem importar sequências).
# fonte: nome do arquivo; tam: altura da letra em fração da altura do quadro; y: posição vertical
ESTILOS_OVERLAY = {
    "Criativo 1": [
        {"f": "Anton-Regular", "tam": 0.050, "y": 0.34, "cor": (176, 156, 255), "caixa": False},
        {"f": "Anton-Regular", "tam": 0.150, "y": 0.50, "cor": (176, 156, 255), "caixa": True},
        {"f": "Caveat Brush-Regular", "tam": 0.075, "y": 0.66, "cor": (176, 156, 255), "caixa": False},
    ],
    "Criativo 2": [
        {"f": "Anton-Regular", "tam": 0.090, "y": 0.40, "cor": (255, 255, 255), "caixa": True},
        {"f": "Caveat Brush-Regular", "tam": 0.100, "y": 0.52, "cor": (255, 205, 0), "caixa": False, "rot": 6},
        {"f": "Anton-Regular", "tam": 0.090, "y": 0.64, "cor": (255, 255, 255), "caixa": True},
    ],
    "Criativo 3": [
        {"f": "Anton-Regular", "tam": 0.140, "y": 0.44, "cor": (255, 215, 0), "caixa": True},
        {"f": "Caveat Brush-Regular", "tam": 0.100, "y": 0.62, "cor": (255, 255, 255), "caixa": False, "rot": 4},
    ],
    "Criativo 4": [
        {"f": "Poppins-Regular", "tam": 0.050, "y": 0.33, "cor": (255, 255, 255), "caixa": False},
        {"f": "Poppins-Bold", "tam": 0.090, "y": 0.45, "cor": (255, 255, 255), "caixa": False},
        {"f": "Poppins-Bold", "tam": 0.090, "y": 0.57, "cor": (255, 40, 200), "caixa": False},
        {"f": "Poppins-Regular", "tam": 0.042, "y": 0.68, "cor": (255, 255, 255), "caixa": False},
    ],
}


# Legenda serifada do video de Natal (24/12): palavras entram com a fala, linhas desencontradas,
# palavra forte gigante em italico dourado. O tamanho das linhas depende da frase, por isso nao usa "linhas" fixas.
EDITORIAL = "Editorial dourado"
_EDITORIAL_DEF = {"linhas": [{}], "modo": "editorial",
                  "anim": {"entrada": "subir", "duracao": 0.30, "atraso": 0.09, "saida": "fade", "pilha": "normal", "curso": 0.012}}
_PALAVRAS_FRACAS = set("""a o as os um uma uns umas de do da dos das em no na nos nas por pelo pela pelos pelas para pra pro com sem sob
sobre entre ate e ou mas que se como quando onde porque pois ja nao sim eu tu ele ela eles elas nos voce voces me te lhe meu minha meus
minhas seu sua seus suas teu tua dele dela deles delas isso isto aquilo esse essa esses essas este esta estes estas aquele aquela aqueles
aquelas daquele daquela daqueles daquelas naquele naquela deste desta desse dessa neste nesta nesse nessa ao aos mais menos muito muita bem so tambem entao ai la aqui ali ser sou era foi sao estar estou esta estao estava tem ter tenho
tinha vai vou vao ir ha fazer faz fez pode quer todo toda todos todas cada qual quem assim ainda depois antes agora nem num numa""".split())


def _palavra_forte(palavras):
    """Indices da palavra forte: as marcadas com *asteriscos* ou, sem marca, a mais longa que nao seja palavra de ligacao."""
    import unicodedata
    marcadas, dentro = [], False
    for i, p in enumerate(palavras):
        abre = dentro or p.startswith("*")
        if abre:
            marcadas.append(i)
        dentro = abre and not p.rstrip(",.;:!?").endswith("*")
    if marcadas:
        fim = marcadas[0]
        while fim + 1 in marcadas:
            fim += 1
        return marcadas[0], fim
    limpas = [re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFD", p.lower()).encode("ascii", "ignore").decode()) for p in palavras]
    notas = [(len(l) if l not in _PALAVRAS_FRACAS else len(l) / 10.0) + i * 0.3 for i, l in enumerate(limpas)]
    k = notas.index(max(notas))
    return k, k


def _palavra_fraca(p):
    import unicodedata
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFD", p.lower()).encode("ascii", "ignore").decode()) in _PALAVRAS_FRACAS


def legendas_editorial(palavras):
    """Divide a fala em frases curtas que fazem sentido sozinhas: respeita pontuacao e pausa, nao termina em
    palavra de ligacao nem deixa palavra solta. Cada legenda fica ate 0,55 s depois da fala, sem invadir a proxima."""
    grupos, atual = [], []
    for p in palavras:
        if atual and (atual[-1]["w"][-1:] in ".?!" or p["s"] - atual[-1]["e"] > 0.8 or p.get("quem") != atual[0].get("quem")):
            grupos.append(atual)
            atual = []
        atual.append(p)
    if atual:
        grupos.append(atual)
    pecas = []
    for g in grupos:
        def custo(i, j):  # legenda com as palavras i..j-1
            q = g[i:j]
            n = len(" ".join(x["w"] for x in q))
            c = (n - 24) ** 2 / 60.0 + max(0, n - 36) * 5 + max(0.0, q[-1]["e"] - q[0]["s"] - 3.5) * 10
            if j < len(g):
                c += 12 if _palavra_fraca(q[-1]["w"]) else 0
                c -= 6 if q[-1]["w"][-1:] in ",;:" else 0
            return c + (8 if len(q) == 1 else 0)
        melhor = [0.0] + [1e18] * len(g)
        de = [0] * (len(g) + 1)
        for j in range(1, len(g) + 1):
            for i in range(max(0, j - 14), j):
                c = melhor[i] + custo(i, j)
                if c < melhor[j]:
                    melhor[j], de[j] = c, i
        j, cortes = len(g), []
        while j:
            cortes.append(g[de[j]:j])
            j = de[j]
        pecas += cortes[::-1]
    saida = []
    for k, q in enumerate(pecas):
        fim = q[-1]["e"] + 0.55
        if k + 1 < len(pecas):
            fim = min(fim, pecas[k + 1][0]["s"])
        saida.append((q[0]["s"], max(fim, q[0]["s"] + 0.05), " ".join(x["w"] for x in q)))
    return saida


def _sprites_editorial(texto, W, H):
    """Uma imagem por palavra, na ordem da fala: [(imagem, cx, cy)]."""
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
    pasta = os.path.join(os.environ.get("WINDIR", "C:\\Windows"), "Fonts")
    # Bodoni vem com o Office; sem ela usa a Georgia, que todo Windows tem
    par = ("BOD_B.TTF", "BOD_I.TTF") if all(os.path.isfile(os.path.join(pasta, x)) for x in ("BOD_B.TTF", "BOD_I.TTF")) \
        else ("georgiab.ttf", "georgiai.ttf")
    tipos = {"N": (par[0], 112), "i": (par[1], 80), "G": (par[1], 215), "p": (par[0], 78)}
    em_pe = H > W
    K = min(W / 1080.0, 0.72 * H / 1080.0) if not em_pe else W / 1080.0 * min(1.0, H / W / 1.5)
    pal = texto.split()
    if not pal:
        return []
    a, b = _palavra_forte(pal)
    pal = [p.replace("*", "") for p in pal]
    pre, forte, pos = pal[:a], pal[a:b + 1], pal[b + 1:]
    tam = lambda q: sum(len(p) + 1 for p in q)

    def quebrar(tipo, q, limite):
        saida, atual = [], []
        for p in q:
            if atual and tam(atual) + len(p) > limite:
                saida.append((tipo, atual))
                atual = []
            atual.append(p)
        return saida + ([(tipo, atual)] if atual else [])

    linhas = []
    if len(pre) >= 4 and tam(pre) > (18 if em_pe else 30):
        n = c = 0
        while n < len(pre) - 1 and c + len(pre[n]) <= 14 and n < 3:
            c += len(pre[n]) + 1
            n += 1
        n = max(1, n)
        linhas += [("N", pre[:n])] + quebrar("i", pre[n:], 26)
    elif pre:
        linhas.append(("N", pre))
    if em_pe and len(forte) > 1 and tam(forte) > 14:
        m = min(range(1, len(forte)), key=lambda i: abs(tam(forte[:i]) - tam(forte[i:])))
        linhas += [("G", forte[:m]), ("G", forte[m:])]
    else:
        linhas.append(("G", forte))
    linhas += quebrar("p", pos, 24)

    bases, y, ant = [], 0, None
    for tipo, _q in linhas:
        if ant:
            y += (168 if ant == "i" else 158) if tipo == "G" else 92 if ant == "G" else 88
        bases.append(y * K)
        ant = tipo
    topo = H * (0.73 if em_pe else 0.787) - y * K / 2 + 40 * K
    topo = min(topo, H * 0.955 - 45 * K - bases[-1])  # nao deixa a ultima linha sair do quadro
    lado = 1 if len(texto) % 2 else -1  # frases alternam o lado do desencontro
    sprites = []
    for i, ((tipo, q), yb) in enumerate(zip(linhas, bases)):
        q = q[:-1] + [q[-1].rstrip(",.;:") or q[-1]]
        arq, em = tipos[tipo]
        em *= K
        medir = lambda t: ImageFont.truetype(os.path.join(pasta, arq), 200).getlength(t) * em / 200
        espaco, largs = medir(" "), [medir(p) for p in q]
        total = sum(largs) + espaco * (len(q) - 1)
        cabe = W * 0.796 if em_pe else W * 0.625
        if total > cabe:
            k = cabe / total
            em, espaco, largs, total = em * k, espaco * k, [l * k for l in largs], cabe
        dx = 0 if len(linhas) == 1 else lado * (15 if tipo == "G" else -70 + 140 * i / (len(linhas) - 1)) * K
        borda = W * 0.083
        x = max(borda, min(W - borda - total, W / 2 - total / 2 + dx))
        fonte = ImageFont.truetype(os.path.join(pasta, arq), max(8, int(round(em))))
        m = int(em * 0.45 + 40 * K)
        for p, l in zip(q, largs):
            larg, alt = int(l) + 2 * m, int(em * 1.5) + 2 * m
            linha_base = m + int(em * 1.05)
            texto_img = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
            ImageDraw.Draw(texto_img).text((m, linha_base), p, font=fonte, anchor="ls",
                                           fill=(245, 200, 120, 255) if tipo == "G" else (255, 255, 255, 255))
            mancha = Image.new("L", (larg, alt), 0)
            ImageDraw.Draw(mancha).text((m, linha_base), p, font=fonte, anchor="ls", fill=255, stroke_width=max(1, int(6 * K)))
            mancha = mancha.filter(ImageFilter.GaussianBlur(max(1, 13 * K))).point(lambda v: int(v * 0.66))
            img = Image.new("RGBA", (larg, alt), (24, 8, 16, 0))
            img.putalpha(mancha)
            img.alpha_composite(texto_img)
            sprites.append((img, x - m + larg / 2.0, topo + yb - linha_base + alt / 2.0))
            x += l + espaco
    return sprites


_TURQUESA, _AMARELO, _LARANJA, _BRANCO = (22, 240, 220), (243, 245, 20), (255, 190, 30), (255, 255, 255)
_VERMELHO, _PRETO = (255, 48, 48), (0, 0, 0)


def _ln(tam, cor, letras, pos=("c", "c", 0), **k):
    return dict(k, tam=tam, cor=cor, letras=letras, pos=pos)


# Modelos em que a frase e' repartida entre linhas de tamanhos e cores diferentes.
# tam: letra em px num video de 1080 de largura; letras: quantas cabem bem na linha; cor2: cor da 1a palavra;
# pos: (meu lado, lado da linha anterior, distancia), com e=esquerda, c=centro, d=direita;
# junto: na mesma altura da anterior; forte: linha da palavra forte; serifa: italico serifado; tarja: cor da caixa.
MODELOS_FRASE = {
    "Centro amarelo": ("subir", [
        _ln(66, _BRANCO, 13, cor2=_TURQUESA), _ln(98, _AMARELO, 14, forte=True), _ln(88, _BRANCO, 9)]),
    "Palavra gigante": ("digitar", [
        _ln(62, _BRANCO, 5), _ln(74, _AMARELO, 6, ("d", "d", 0)),
        _ln(150, _TURQUESA, 8, ("e", "d", 14), junto=True, forte=True), _ln(62, _BRANCO, 13, ("d", "d", 0))]),
    "Degraus": ("subir", [
        _ln(62, _BRANCO, 8), _ln(80, _TURQUESA, 17, ("e", "e", -80), forte=True), _ln(60, _BRANCO, 6, ("e", "e", 190)),
        _ln(80, _AMARELO, 17, ("e", "e", 40))]),
    "Cursiva amarela": ("desfocar", [
        _ln(66, _BRANCO, 8), _ln(122, _BRANCO, 8, ("d", "c", 30), serifa=True), _ln(90, _AMARELO, 15, ("e", "e", 40), forte=True),
        _ln(60, _BRANCO, 12, ("c", "c", 70))]),
    "Bloco esquerda": ("desfocar", [
        _ln(64, _BRANCO, 12), _ln(180, _BRANCO, 8, ("e", "e", 0), forte=True), _ln(128, _AMARELO, 10, ("e", "e", 0)),
        _ln(74, _BRANCO, 9, ("e", "e", 0))]),
    "Bloco direita": ("desfocar", [
        _ln(104, _BRANCO, 8), _ln(170, _TURQUESA, 8, ("d", "d", 0), forte=True), _ln(64, _BRANCO, 6, ("d", "d", 0)),
        _ln(98, _AMARELO, 13, ("d", "d", 0))]),
    "Escada cursiva": ("desfocar", [
        _ln(72, _BRANCO, 8, cor2=_TURQUESA), _ln(132, _AMARELO, 9, ("e", "d", -30), serifa=True, forte=True),
        _ln(104, _BRANCO, 10, ("e", "c", 0))]),
    "Pop turquesa": ("desfocar", [
        _ln(64, _BRANCO, 7), _ln(92, _AMARELO, 7, ("e", "c", 0)), _ln(160, _TURQUESA, 8, ("d", "d", 60), forte=True),
        _ln(64, _BRANCO, 8, ("c", "c", 60))]),
    "Laranja": ("desfocar", [
        _ln(62, _BRANCO, 13), _ln(112, _LARANJA, 7, ("e", "d", 16), junto=True, forte=True), _ln(92, _LARANJA, 9, ("e", "e", -60)),
        _ln(58, _BRANCO, 16, ("d", "d", 90))]),
    "Laranja cursiva": ("subir", [
        _ln(66, _BRANCO, 6), _ln(126, _LARANJA, 8, ("e", "c", 0), serifa=True, forte=True), _ln(92, _TURQUESA, 13, ("e", "d", -90)),
        _ln(66, _BRANCO, 10, ("e", "e", -190))]),
    "Alerta vermelho": ("subir", [
        _ln(70, _TURQUESA, 6), _ln(158, _BRANCO, 8, forte=True), _ln(104, _AMARELO, 8), _ln(90, _VERMELHO, 16)]),
    "Encaixe": ("desfocar", [
        _ln(110, _TURQUESA, 6), _ln(84, _BRANCO, 10, ("d", "d", 0)), _ln(144, _AMARELO, 7, ("e", "d", 0), forte=True),
        _ln(84, _BRANCO, 11, ("e", "e", 0))]),
    "Tarjas coloridas": ("pop", [
        _ln(66, _BRANCO, 8, tarja=(150, 20, 215)), _ln(76, _PRETO, 7, ("e", "d", -10), tarja=(0, 220, 240)),
        _ln(112, _AMARELO, 13, ("c", "e", 0), tarja=(245, 0, 215), forte=True, giro=4),
        _ln(80, _BRANCO, 9, ("d", "d", -60), tarja=(12, 12, 12), giro=-3)]),
}


def _repartir_frase(palavras, linhas):
    """Escolhe quais palavras vao em cada linha do modelo. Devolve [(indice da linha, inicio, fim)]."""
    import itertools
    n = len(palavras)
    a, b = _palavra_forte(palavras)
    marcada = any("*" in p for p in palavras)
    F = next(i for i, l in enumerate(linhas) if l.get("forte"))
    limpas = [p.replace("*", "") for p in palavras]
    melhor = None
    for k in range(1, min(n, len(linhas)) + 1):
        for quais in itertools.combinations(range(len(linhas)), k):
            if F not in quais:
                continue
            for cortes in itertools.combinations(range(1, n), k - 1):
                lim = (0,) + cortes + (n,)
                c = 5.0 * (len(linhas) - k)
                for q, i, j in zip(quais, lim, lim[1:]):
                    tam, alvo = len(" ".join(limpas[i:j])), linhas[q]["letras"]
                    c += (max(0, tam - alvo) * 14.0 / alvo) ** 1.5 + max(0, alvo - tam) * 2.0 / alvo
                    if j < n and _palavra_fraca(limpas[j - 1]) and j - i > 1:
                        c += 9 if q == F else 3
                    if q == F:
                        c += 0 if i <= a and b < j else (1000 if marcada else 14)
                        c += 25 if all(_palavra_fraca(p) for p in limpas[i:j]) else 0
                        c += 3 * (j - i - (b - a + 1)) if i <= a and b < j else 0
                if melhor is None or c < melhor[0]:
                    melhor = (c, [(q, i, j) for q, i, j in zip(quais, lim, lim[1:])])
    return melhor[1]


def _sprites_frase(estilo, texto, W, H):
    """Devolve ([(imagem, cx, cy)], [indice da palavra de cada imagem])."""
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
    if estilo == EDITORIAL:
        sp = _sprites_editorial(texto, W, H)
        return sp, list(range(len(sp)))
    linhas = MODELOS_FRASE[estilo][1]
    # shortcut: frase digitada a mao com mais de 24 palavras fica na ultima linha; dividir em duas legendas se incomodar
    pal = texto.split()
    if len(pal) > 24:
        pal = pal[:23] + [" ".join(pal[23:])]
    if not pal:
        return [], []
    pasta = os.path.join(os.environ.get("WINDIR", "C:\\Windows"), "Fonts")
    italica = "BOD_I.TTF" if os.path.isfile(os.path.join(pasta, "BOD_I.TTF")) else "georgiai.ttf"
    partes = _repartir_frase(pal, linhas)
    pal = [p.replace("*", "") for p in pal]
    em_pe = H > W
    K = min(W / 1080.0, 0.72 * H / 1080.0) if not em_pe else W / 1080.0 * min(1.0, H / W / 1.5)

    def montar(K):
        saida, ant, y = [], None, 0.0
        for q, i, j in partes:
            l = linhas[q]
            em = l["tam"] * K
            fonte = ImageFont.truetype(os.path.join(pasta, italica if l.get("serifa") else "arialbd.ttf"), max(8, int(round(em))))
            aperto = 0 if l.get("serifa") else -0.035 * em  # letras juntas, como no modelo de referencia
            ps = [pal[k] for k in range(i, j)]
            ps[-1] = ps[-1].rstrip(",.;:") or ps[-1]
            medir = lambda p: fonte.getlength(p) + aperto * (len(p) - 1)
            largs = [medir(p) for p in ps]
            esp = fonte.getlength(" ") + aperto
            folga = 0.28 * em if l.get("tarja") else 0
            total = sum(largs) + esp * (len(ps) - 1) + 2 * folga
            meu, dele, dist = l["pos"]
            if ant is None:
                x0 = 0.0
            else:
                ancora = {"e": ant["x0"], "c": ant["x0"] + ant["total"] / 2, "d": ant["x0"] + ant["total"]}[dele] + dist * K
                x0 = ancora - {"e": 0, "c": total / 2, "d": total}[meu]
                if not l.get("junto"):
                    y += 0.80 * em + (0.20 * ant["em"] if not l.get("tarja") else 0.42 * ant["em"]) + 4 * K
            ant = {"x0": x0, "total": total, "em": em, "y": y, "l": l, "ps": ps, "largs": largs, "esp": esp, "fonte": fonte,
                   "aperto": aperto, "folga": folga, "i": i}
            saida.append(ant)
        return saida, min(m["x0"] for m in saida), max(m["x0"] + m["total"] for m in saida)

    pronto, esq, dir_ = montar(K)
    cabe = W * (0.86 if em_pe else 0.70)
    for _ in range(3):  # frase larga: encolhe o conjunto inteiro, sem perder a proporcao entre as linhas
        if dir_ - esq <= cabe:
            break
        K *= cabe / (dir_ - esq) * 0.995
        pronto, esq, dir_ = montar(K)
    alto = pronto[0]["y"] - 0.75 * pronto[0]["em"]
    baixo = pronto[-1]["y"] + 0.25 * pronto[-1]["em"]
    dx = W / 2.0 - (esq + dir_) / 2.0
    dy = min(H * (0.72 if em_pe else 0.80) - (alto + baixo) / 2.0, H * 0.955 - baixo)

    def escrever(d, x, y, p, m, cor, **k):
        for n, ch in enumerate(p):  # letra a letra por causa do espacamento apertado
            d.text((x + m["fonte"].getlength(p[:n]) + m["aperto"] * n, y), ch, font=m["fonte"], fill=cor, anchor="ls", **k)

    sprites, indices = [], []
    for m in pronto:
        l, em = m["l"], m["em"]
        pecas = [(m["ps"], m["largs"], m["i"], 0.0)] if l.get("tarja") else []
        if not pecas:
            x = 0.0
            for n, (p, w) in enumerate(zip(m["ps"], m["largs"])):
                pecas.append(([p], [w], m["i"] + n, x))
                x += w + m["esp"]
        for ps, ws, k, xr in pecas:
            larg_t = sum(ws) + m["esp"] * (len(ws) - 1) + 2 * m["folga"]
            mg = int(0.45 * em + 30 * K)
            larg, alt, base = int(larg_t) + 2 * mg, int(1.3 * em) + 2 * mg, mg + int(em)
            letra = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
            forma = Image.new("L", (larg, alt), 0)
            dl, df = ImageDraw.Draw(letra), ImageDraw.Draw(forma)
            if l.get("tarja"):
                caixa = (mg, base - int(0.92 * em), mg + int(larg_t), base + int(0.30 * em))
                dl.rectangle(caixa, fill=tuple(l["tarja"]) + (255,))
                df.rectangle(caixa, fill=255)
            x = mg + m["folga"]
            for n, (p, w) in enumerate(zip(ps, ws)):
                cor = l["cor2"] if l.get("cor2") and k + n == m["i"] and len(m["ps"]) > 1 else l["cor"]
                escrever(dl, x, base, p, m, tuple(cor) + (255,))
                if not l.get("tarja"):
                    escrever(df, x, base, p, m, 255, stroke_width=max(1, int(3 * K)))
                x += w + m["esp"]
            sombra = forma.filter(ImageFilter.GaussianBlur(max(1, 9 * K))).point(lambda v: int(v * 0.55))
            img = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
            img.putalpha(sombra)
            img.alpha_composite(letra)
            cx, cy = m["x0"] + dx + xr - mg + larg / 2.0, m["y"] + dy - base + alt / 2.0
            if l.get("giro"):
                img = img.rotate(l["giro"], resample=Image.BICUBIC, expand=True)
            sprites.append((img, cx, cy))
            indices.append(k)
    return sprites, indices


def eh_modelo_frase(nome):
    return isinstance(nome, str) and (nome == EDITORIAL or nome in MODELOS_FRASE)


def _entradas_editorial(tempos, n, dur):
    """Quando cada palavra aparece: junto com a fala, sem deixar uma palavra sozinha esperando a seguinte."""
    if not tempos or len(tempos) != n:
        return None
    limite = max(0.0, dur - 0.5)
    t = [min(limite, max(0.0, float(x) - 0.08)) for x in tempos]
    for i in range(n - 2, -1, -1):
        t[i] = min(t[i + 1], max(t[i], t[i + 1] - 0.3))
    ini = t[0]
    return [x - ini for x in t] if ini < 0.35 else t


def _achar_fonte(nome, tamanho):
    from PIL import ImageFont
    pastas = [os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "Windows", "Fonts"),
              os.path.join(os.environ.get("WINDIR", "C:\\Windows"), "Fonts")]
    for p in pastas:
        for ext in (".ttf", ".otf"):
            c = os.path.join(p, nome + ext)
            if os.path.isfile(c):
                return ImageFont.truetype(c, tamanho)
    for reserva in ("segoeuib.ttf", "arialbd.ttf", "arial.ttf"):
        for p in pastas:
            c = os.path.join(p, reserva)
            if os.path.isfile(c):
                return ImageFont.truetype(c, tamanho)
    try:
        return ImageFont.load_default(tamanho)
    except TypeError:
        return ImageFont.load_default()


# ---------------------------------------------------------------- estilos (embutidos e do usuário)

ANIM_PADRAO = {"entrada": "pop", "duracao": 0.28, "atraso": 0.07, "saida": "fade", "pilha": "normal"}
ENTRADAS = ("pop", "fade", "subir", "descer", "zoom", "quicar", "digitar", "nenhuma")


def _pasta_estilos():
    return os.path.join(_RAIZ, "estilos")


def _nome_seguro(nome):
    import unicodedata
    n = unicodedata.normalize("NFKD", str(nome)).encode("ascii", "ignore").decode("ascii")
    n = re.sub(r"[^A-Za-z0-9 _-]", "", n).strip()
    return re.sub(r"\s+", " ", n)[:40]


def _limpar_def(d):
    """Garante uma definição de estilo válida (limites e valores padrão)."""
    def num(v, lo, hi, pad):
        try:
            return max(lo, min(hi, float(v)))
        except Exception:
            return pad

    def cor(v, pad=(255, 255, 255)):
        try:
            return tuple(int(max(0, min(255, c))) for c in v[:3])
        except Exception:
            return pad

    linhas = []
    for l in (d.get("linhas") or [])[:6]:
        n = {"f": str(l.get("f", "Poppins-Bold")), "tam": num(l.get("tam"), 0.015, 0.30, 0.08),
             "y": num(l.get("y"), 0.02, 0.98, 0.5), "x": num(l.get("x"), 0.05, 0.95, 0.5),
             "cor": cor(l.get("cor")), "caixa": bool(l.get("caixa")), "rot": num(l.get("rot"), -45, 45, 0)}
        for k in ("contorno", "sombra", "tarja", "brilho"):
            if isinstance(l.get(k), dict):
                n[k] = l[k]
        if "sombra" in l and l["sombra"] is False:
            n["sombra"] = {"ligada": False}
        linhas.append(n)
    if not linhas:
        raise RuntimeError("O estilo precisa de pelo menos uma linha.")
    an = dict(ANIM_PADRAO)
    an.update({k: v for k, v in (d.get("anim") or {}).items() if k in ANIM_PADRAO})
    if an["entrada"] not in ENTRADAS:
        an["entrada"] = "pop"
    an["duracao"] = num(an["duracao"], 0.05, 1.5, 0.28)
    an["atraso"] = num(an["atraso"], 0.0, 0.5, 0.07)
    an["saida"] = "nenhuma" if an["saida"] == "nenhuma" else "fade"
    return {"linhas": linhas, "anim": an}


def estilos_usuario():
    saida = {}
    pasta = _pasta_estilos()
    if os.path.isdir(pasta):
        for nome in sorted(os.listdir(pasta)):
            if nome.lower().endswith(".json"):
                try:
                    with open(os.path.join(pasta, nome), encoding="utf-8") as f:
                        dados = json.load(f)
                    saida[dados["nome"]] = _limpar_def(dados["def"])
                except Exception:
                    pass
    return saida


def eh_estilo_overlay(nome):
    return eh_modelo_frase(nome) or nome in ESTILOS_OVERLAY or nome in estilos_usuario()


def _def_estilo(nome):
    if isinstance(nome, dict):
        return _limpar_def(nome)
    if nome == EDITORIAL:
        return _EDITORIAL_DEF
    if nome in MODELOS_FRASE:
        ent = MODELOS_FRASE[nome][0]
        return {"linhas": [{}], "modo": "frase",
                "anim": {"entrada": ent, "duracao": 0.34 if ent == "desfocar" else 0.28, "atraso": 0.09, "saida": "fade", "pilha": "normal",
                         "curso": 0.02}}
    usuario = estilos_usuario()
    if nome in usuario:
        return usuario[nome]
    if nome in ESTILOS_OVERLAY:
        return _limpar_def({"linhas": ESTILOS_OVERLAY[nome]})
    raise RuntimeError("Estilo desconhecido: " + str(nome))


def _tempo_entrada(anim, n_linhas, entradas=None):
    if entradas:
        return anim["duracao"] + max(entradas) + 0.05
    if anim["entrada"] == "nenhuma":
        return 0.05
    return anim["duracao"] + anim["atraso"] * max(0, n_linhas - 1) + 0.05


def _sprites_legenda(estilo, texto, W, H, destaque=None):
    """Desenha cada linha da legenda numa imagem pequena transparente. Devolve [(imagem, cx, cy)].
    destaque=(n, (r, g, b)): pinta a palavra n (contando do começo da legenda) com essa cor."""
    from PIL import Image, ImageDraw, ImageFilter
    if eh_modelo_frase(estilo):
        return _sprites_frase(estilo, texto, W, H)[0]
    camadas = _def_estilo(estilo)["linhas"]
    linhas = dividir_em_linhas(texto, len(camadas))
    linhas += [""] * (len(camadas) - len(linhas))
    saida = []
    conta = 0  # palavras já desenhadas nas linhas anteriores
    for cam, txt in zip(camadas, linhas):
        if not txt:
            continue
        n_ant = conta
        conta += len(txt.split())
        if cam.get("caixa"):
            txt = txt.upper()
        tam = max(10, int(H * cam["tam"]))
        cont = cam.get("contorno") if isinstance(cam.get("contorno"), dict) and cam["contorno"].get("ligada", True) else None
        brilho = cam.get("brilho") if isinstance(cam.get("brilho"), dict) and cam["brilho"].get("ligada", True) else None
        tarja = cam.get("tarja") if isinstance(cam.get("tarja"), dict) and cam["tarja"].get("ligada", True) else None
        sh = cam.get("sombra", {}) if isinstance(cam.get("sombra", {}), dict) else {}
        sombra_on = sh.get("ligada", True)

        def contorno_px(t):
            return max(1, int(t * float(cont.get("larg", 0.06)))) if cont else 0

        fonte = _achar_fonte(cam["f"], tam)
        while tam > 12 and fonte.getlength(txt) + 2 * contorno_px(tam) > W * 0.9:
            tam = int(tam * 0.92)
            fonte = _achar_fonte(cam["f"], tam)
        sw = contorno_px(tam)
        raio_b = max(2, int(tam * float(brilho.get("raio", 0.25)))) if brilho else 0
        m = int(tam * 0.5) + sw + raio_b * 3
        larg = int(fonte.getlength(txt)) + 2 * m
        alt = int(tam * 1.5) + 2 * m
        centro = (larg / 2, alt / 2)
        base = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
        d = ImageDraw.Draw(base)
        d.text(centro, txt, font=fonte, fill=tuple(cam["cor"]) + (255,), anchor="mm",
               stroke_width=sw, stroke_fill=tuple(cont.get("cor", (0, 0, 0)))[:3] + (255,) if cont else None)
        if destaque and n_ant <= destaque[0] < conta:  # a palavra falada agora, por cima, na cor de destaque
            pal = txt.split()
            k = destaque[0] - n_ant
            esq = centro[0] - fonte.getlength(txt) / 2
            x = esq + fonte.getlength(" ".join(pal[:k]) + (" " if k else ""))
            d.text((x, centro[1]), pal[k], font=fonte, fill=tuple(int(c) for c in destaque[1])[:3] + (255,),
                   anchor="lm", stroke_width=sw,
                   stroke_fill=tuple(cont.get("cor", (0, 0, 0)))[:3] + (255,) if cont else None)
        img = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
        if tarja:
            bx = d.textbbox(centro, txt, font=fonte, anchor="mm", stroke_width=sw)
            pad = int(tam * float(tarja.get("pad", 0.25)))
            raio = int(tam * float(tarja.get("raio", 0.25)))
            cor_t = tuple(int(c) for c in tarja.get("cor", (0, 0, 0)))[:3] + (int(255 * float(tarja.get("opac", 0.75))),)
            ImageDraw.Draw(img).rounded_rectangle((bx[0] - pad, bx[1] - pad * 0.6, bx[2] + pad, bx[3] + pad * 0.6),
                                                  radius=raio, fill=cor_t)
        if brilho:
            glow = Image.new("RGBA", (larg, alt), tuple(int(c) for c in brilho.get("cor", cam["cor"]))[:3] + (0,))
            a = base.getchannel("A").filter(ImageFilter.GaussianBlur(raio_b))
            k = float(brilho.get("forca", 0.8)) * 2.0
            glow.putalpha(a.point(lambda v, k=k: int(min(255, v * k))))
            img.alpha_composite(glow)
        if sombra_on:
            op = float(sh.get("opac", 0.65))
            sombra = Image.new("RGBA", (larg, alt), (0, 0, 0, 0))
            sombra.putalpha(base.getchannel("A").point(lambda v, op=op: int(v * op)))
            cor_s = tuple(int(c) for c in sh.get("cor", (0, 0, 0)))[:3]
            sombra = Image.merge("RGBA", tuple(Image.new("L", (larg, alt), c) for c in cor_s) + (sombra.getchannel("A"),))
            sombra = sombra.filter(ImageFilter.GaussianBlur(max(1, int(tam * float(sh.get("blur", 1 / 18.0))))))
            desl = max(1, int(tam * float(sh.get("dist", 1 / 16.0))))
            img.alpha_composite(sombra, (desl // 2, desl))
        img.alpha_composite(base)
        if cam.get("rot"):
            img = img.rotate(cam["rot"], resample=Image.BICUBIC, expand=True)
        saida.append((img, W * cam.get("x", 0.5), H * cam["y"]))
    return saida


def _quadro_legenda(sprites, W, H, t, dur, anim=None, entradas=None):
    """Monta o quadro da legenda no tempo t (segundos desde o início dela), com a animação do estilo."""
    from PIL import Image, ImageFilter
    an = anim or ANIM_PADRAO
    ent, d_ent, atraso = an["entrada"], an["duracao"], an["atraso"]
    quadro = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    pecas = []  # (ordem, imagem, x, y)
    for i, (img, cx, cy) in enumerate(sprites):
        te = t - (entradas[i] if entradas else i * atraso)
        saida_t = dur - t
        if te <= 0 and ent != "nenhuma":
            continue
        esc, alfa, dy, corte, borrao = 1.0, 1.0, 0.0, 1.0, 0.0
        k = min(1.0, max(0.0, te / d_ent))
        suave = 1 - (1 - k) ** 3
        if te < d_ent and ent != "nenhuma":
            if ent == "pop":
                esc = 0.75 + 0.25 * k + 0.07 * math.sin(k * math.pi)
                alfa = min(1.0, te / (d_ent / 2))
            elif ent == "fade":
                alfa = suave
            elif ent == "subir":
                dy, alfa = (1 - suave) * an.get("curso", 0.06) * H, suave
            elif ent == "descer":
                dy, alfa = -(1 - suave) * 0.06 * H, suave
            elif ent == "zoom":
                esc, alfa = 1.35 - 0.35 * suave, suave
            elif ent == "quicar":
                esc = max(0.05, 1 - math.exp(-5 * k) * math.cos(k * 3 * math.pi))
                alfa = min(1.0, te / 0.1)
            elif ent == "digitar":
                corte = k
            elif ent == "desfocar":
                alfa, borrao = min(1.0, k * 1.6), (1 - suave) * 0.09 * img.height
        if an["saida"] == "fade" and saida_t < 0.18:
            ks = max(0.0, saida_t / 0.18)
            alfa = min(alfa, ks)
            esc *= 1.0 if "curso" in an else 0.96 + 0.04 * ks
        if alfa <= 0.01:
            continue
        s = img
        x0 = cx - img.width / 2
        if corte < 0.999:
            s = img.crop((0, 0, max(1, int(img.width * corte)), img.height))
        if borrao > 0.5:
            s = s.filter(ImageFilter.GaussianBlur(borrao))
        if abs(esc - 1.0) > 0.003:
            s = s.resize((max(1, int(s.width * esc)), max(1, int(s.height * esc))), Image.BILINEAR)
        if alfa < 0.999:
            s = s.copy()
            s.putalpha(s.getchannel("A").point(lambda v, a=alfa: int(v * a)))
        px = int(x0) if corte < 0.999 else int(cx - s.width / 2)
        py = int(cy + dy - s.height / 2)
        pecas.append((i, s, px, py))
    pil = an.get("pilha")
    if isinstance(pil, list) and len(pil) == len(sprites):  # profundidade: 0 = na frente de todas
        pecas.sort(key=lambda p: -pil[p[0]])
    elif pil == "topo":
        pecas.reverse()
    for _i, s, px, py in pecas:
        if px < 0 or py < 0 or px + s.width > W or py + s.height > H:  # recorta o que passa da tela
            tela = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            tela.paste(s, (px, py))
            quadro.alpha_composite(tela)
        else:
            quadro.alpha_composite(s, (px, py))
    return quadro


# ----------------------------------------------- Criativos: imagem em tela cheia + frases animadas
ENTRADAS_IMAGEM = ("nenhuma", "fade", "zoom", "subir", "descer", "esquerda", "direita", "revelar")
_CACHE_FUNDO = {}


def _def_criativo(d):
    """Normaliza a definição enviada pelo painel. Devolve (fundo, textos, anim, extra)."""
    def num(v, lo, hi, pad):
        try:
            return max(lo, min(hi, float(v)))
        except Exception:
            return pad
    f = d.get("fundo") or {}
    fundo = {
        "imagem": str(d.get("imagem") or ""),
        "cor": tuple(int(max(0, min(255, c))) for c in (f.get("cor") or (12, 12, 22))[:3]),
        "escurecer": num(f.get("escurecer"), 0.0, 0.95, 0.4),
        "desfoque": num(f.get("desfoque"), 0.0, 40.0, 0.0),
        "zoomLento": bool(f.get("zoomLento", True)),
        "entrada": f.get("entrada") if f.get("entrada") in ENTRADAS_IMAGEM else "fade",
        "duracao": num(f.get("duracao"), 0.05, 2.5, 0.6),
        "saida": bool(f.get("saida", True)),
    }
    textos = [t for t in (d.get("textos") or [])[:4] if isinstance(t, dict)]
    camadas = _limpar_def({"linhas": [t.get("linha") or {} for t in textos], "anim": d.get("anim") or {}})
    normais = []
    for t, cam in zip(textos, camadas["linhas"]):
        normais.append({"texto": str(t.get("texto") or ""), "larg": num(t.get("larg"), 0.3, 0.9, 0.8), "cam": cam})
    anim = dict(camadas["anim"])
    anim["inicio"] = num((d.get("anim") or {}).get("inicio"), 0.0, 3.0, 0.5)
    ar = d.get("area") or {}
    pg = d.get("paginas") or {}
    extra = {
        "area": {"x": num(ar.get("x"), 0.1, 0.9, 0.5), "y": num(ar.get("y"), 0.1, 0.9, 0.5),
                 "larg": num(ar.get("larg"), 0.3, 0.9, 0.8), "alt": num(ar.get("alt"), 0.1, 0.9, 0.5)},
        "pag": {"ativo": bool(pg.get("ativo")), "linhas": int(num(pg.get("linhas"), 1, 8, 3))},
        "falas": [(str(p["w"]), float(p["s"]), float(p["e"])) for p in (d.get("falas") or [])],
    }
    return fundo, normais, anim, extra


def _quebrar_texto(txt, fonte, largura):
    linhas = []
    for par in str(txt).replace("\r", "").split("\n"):
        atual = ""
        for pal in par.split():
            tentativa = (atual + " " + pal).strip()
            if atual and fonte.getlength(tentativa) > largura:
                linhas.append(atual)
                atual = pal
            else:
                atual = tentativa
        if atual:
            linhas.append(atual)
    return linhas


def _ajustar_linhas(txt, cam, W, H, larg_px, alt_px, n_ref=None):
    """Quebra o texto na largura da área e reduz a letra até caber na altura da área."""
    tam = max(10, int(H * cam["tam"]))
    while True:
        fonte = _achar_fonte(cam["f"], tam)
        linhas = _quebrar_texto(txt, fonte, larg_px)
        n = n_ref if n_ref else len(linhas)
        if tam <= 12 or n * tam * 1.16 <= alt_px:
            return linhas, tam / float(H)
        tam = int(tam * 0.93)


def _sprites_linhas(linhas, cam, tam_frac, cx, cy, W, H):
    sp = []
    n = len(linhas)
    passo = tam_frac * 1.16
    for k, ln in enumerate(linhas):
        c = dict(cam)
        c["tam"] = tam_frac
        c["x"] = cx
        c["y"] = cy + (k - (n - 1) / 2.0) * passo
        c["rot"] = 0
        c["caixa"] = False
        sp += _sprites_legenda({"linhas": [c]}, ln, W, H)
    return sp


def _casar_com_a_fala(palavras, falas):
    """Acha em que hora cada palavra do texto foi dita, mesmo com falas apagadas ou palavras corrigidas.
    falas: [(palavra, início, fim)]. Devolve (tempos, retomadas): retomadas = índices das palavras em que a leitura
    recomeça depois de uma fala apagada. Devolve (None, vazio) quando o texto não é o que foi dito."""
    import difflib
    import unicodedata

    def limpa(p):
        return "".join(c for c in unicodedata.normalize("NFD", p.lower()) if c.isalnum())
    a, b = [limpa(p[0]) for p in falas], [limpa(p) for p in palavras]
    par = {}  # palavra do texto -> palavra da fala
    iguais = 0
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if op == "equal":
            par.update({j1 + k: i1 + k for k in range(j2 - j1) if b[j1 + k]})
            iguais += sum(1 for x in b[j1:j2] if x)
        elif op == "replace" and i2 - i1 == j2 - j1:
            par.update({j1 + k: i1 + k for k in range(j2 - j1) if b[j1 + k]})
        elif op == "replace":  # corrigida ao lado de um corte: vale a parecida
            i = i1
            for j in range(j1, j2):
                notas = [(difflib.SequenceMatcher(None, a[k], b[j]).ratio(), -k) for k in range(i, i2)]
                if notas and max(notas)[0] >= 0.6:
                    par[j] = -max(notas)[1]
                    i = par[j] + 1
    if not par or iguais < 0.5 * sum(1 for x in b if x):
        return None, set()
    certos = sorted(par)
    retomadas = set()
    for x, y in zip(certos, certos[1:]):
        if par[y] - par[x] > 1 and falas[par[y]][1] - falas[par[x]][2] > 1.0:
            retomadas.add(y)
    tempos = []
    for j in range(len(palavras)):
        if j in par:
            tempos.append(falas[par[j]][1])
            continue
        antes = [x for x in certos if x < j]
        depois = [x for x in certos if x > j]
        if antes and depois:  # palavra acrescentada: entre as vizinhas
            x, y = antes[-1], depois[0]
            t0, t1 = falas[par[x]][1], falas[par[y]][1]
            tempos.append(t0 + (t1 - t0) * (j - x) / float(y - x))
        else:
            tempos.append(falas[par[antes[-1] if antes else depois[0]]][1])
    return tempos, retomadas


def _tempos_por_igual(palavras, ini, fim):
    total = sum(len(p) + 1 for p in palavras)
    acum, saida = 0, []
    for p in palavras:
        saida.append(ini + (fim - ini) * acum / float(total))
        acum += len(p) + 1
    return saida


def _preparar_texto(normais, extra, anim, W, H, dur):
    """Devolve (paginas, referencias).
    paginas: [{t0, t1, sp, ref}] — a 1ª caixa (frase) usa a área; trechos separados por linha em branco viram blocos,
    cada bloco usa a referência de mesma ordem (a 2ª caixa tem uma referência por linha); dentro do bloco o texto
    pode entrar em partes de N linhas, no ritmo da fala. referencias: [{t0, t1, sp, r}]."""
    ar, pg = extra["area"], extra["pag"]
    paginas, refs_sp = [], []
    if not normais:
        return paginas, refs_sp
    # ---- referências (uma por linha da 2ª caixa)
    refs, cam_ref, larg_ref = [], None, 0.8
    if len(normais) > 1:
        cam_ref, larg_ref = dict(normais[1]["cam"]), normais[1]["larg"]
        refs = [ln.strip() for ln in normais[1]["texto"].splitlines() if ln.strip()]
        if cam_ref.get("caixa"):
            refs = [r.upper() for r in refs]
    # ---- frase
    cam = dict(normais[0]["cam"])
    txt = normais[0]["texto"].strip()
    if cam.get("caixa"):
        txt = txt.upper()
    if txt:
        blocos = [b.strip() for b in re.split(r"\n\s*\n", txt.replace("\r", "")) if b.strip()]
        larg_px, alt_px = int(W * min(0.9, ar["larg"]) * 0.96), int(H * ar["alt"])
        n_ref = pg["linhas"] if pg["ativo"] else None
        tf = min(_ajustar_linhas(b, cam, W, H, larg_px, alt_px, n_ref)[1] for b in blocos)
        fonte = _achar_fonte(cam["f"], max(10, int(H * tf)))
        cx, cy = ar["x"], ar["y"]
        palavras = txt.split()
        tempos, retomadas = _casar_com_a_fala(palavras, [p for p in extra["falas"] if -0.5 <= p[1] < dur]) if pg["ativo"] else (None, set())
        na_fala = tempos is not None
        if not na_fala:
            tempos = _tempos_por_igual(palavras, anim["inicio"], max(anim["inicio"] + 1.0, dur - 0.5))
        idx, grupos = 0, []  # (bloco, linhas, índice da 1ª palavra)
        for bi, b in enumerate(blocos):
            pal = b.split()
            cortes = [0] + [j - idx for j in sorted(retomadas) if idx < j < idx + len(pal)] + [len(pal)]
            for c0, c1 in zip(cortes, cortes[1:]):  # onde uma fala foi apagada, o resto só entra quando a leitura recomeça
                linhas = _quebrar_texto(" ".join(pal[c0:c1]), fonte, larg_px)
                passo = pg["linhas"] if pg["ativo"] else max(1, len(linhas))
                for k in range(0, len(linhas), passo):
                    g = linhas[k:k + passo]
                    grupos.append((bi, g, idx + c0))
                    c0 += sum(len(l.split()) for l in g)
            idx += len(pal)
        if len(grupos) == 1:
            paginas.append({"t0": max(anim["inicio"], tempos[0] - 0.12) if na_fala else anim["inicio"], "t1": dur, "sp": _sprites_linhas(grupos[0][1], cam, tf, cx, cy, W, H), "ref": 0})
        else:
            marcas = [tempos[g[2]] for g in grupos]
            for k, (bi, g, _i) in enumerate(grupos):
                t0 = max(anim["inicio"] if k == 0 else 0.0, marcas[k] - 0.12)
                t1 = max(t0 + 0.4, (marcas[k + 1] - 0.12) if k + 1 < len(grupos) else dur)
                paginas.append({"t0": t0, "t1": t1, "sp": _sprites_linhas(g, cam, tf, cx, cy, W, H), "ref": bi})
    # ---- referências: cada uma aparece enquanto o(s) bloco(s) dela estiver(em) na tela
    if refs:
        for r, texto_r in enumerate(refs):
            if paginas:
                meus = [p for p in paginas if min(p["ref"], len(refs) - 1) == r]
                if not meus:
                    continue
                t0 = min(p["t0"] for p in meus)
                t1 = dur if r == len(refs) - 1 else max(p["t1"] for p in meus)
            else:
                t0, t1 = anim["inicio"], dur
            tam = max(10, int(H * cam_ref["tam"]))
            ln = _quebrar_texto(texto_r, _achar_fonte(cam_ref["f"], tam), int(W * min(0.88, larg_ref)))
            refs_sp.append({"t0": t0, "t1": t1, "r": r, "sp": _sprites_linhas(ln, cam_ref, cam_ref["tam"], cam_ref.get("x", 0.5), cam_ref["y"], W, H)})
    return paginas, refs_sp


def _fundo_base(fundo, W, H):
    from PIL import Image, ImageFilter
    chave = (fundo["imagem"], os.path.getmtime(fundo["imagem"]) if os.path.isfile(fundo["imagem"]) else 0,
             W, H, fundo["escurecer"], fundo["desfoque"], fundo["cor"])
    if chave in _CACHE_FUNDO:
        return _CACHE_FUNDO[chave]
    if fundo["imagem"] and os.path.isfile(fundo["imagem"]):
        im = Image.open(fundo["imagem"]).convert("RGB")
        k = max(W / im.width, H / im.height)
        im = im.resize((max(W, int(im.width * k + 0.5)), max(H, int(im.height * k + 0.5))), Image.LANCZOS)
        x0, y0 = (im.width - W) // 2, (im.height - H) // 2
        im = im.crop((x0, y0, x0 + W, y0 + H))
    else:
        im = Image.new("RGB", (W, H), fundo["cor"])
    if fundo["desfoque"] > 0:
        im = im.filter(ImageFilter.GaussianBlur(fundo["desfoque"] * H / 1080.0))
    if fundo["escurecer"] > 0:
        im = Image.blend(im, Image.new("RGB", (W, H), (0, 0, 0)), fundo["escurecer"])
    if len(_CACHE_FUNDO) > 6:
        _CACHE_FUNDO.clear()
    _CACHE_FUNDO[chave] = im.convert("RGBA")
    return _CACHE_FUNDO[chave]


def _quadro_fundo(base, W, H, t, dur, f):
    from PIL import Image
    ent, d_ent = f["entrada"], f["duracao"]
    k = 1.0 if ent == "nenhuma" else min(1.0, max(0.0, t / d_ent))
    suave = 1 - (1 - k) ** 3
    esc, alfa, dx, dy, rev = 1.0, 1.0, 0, 0, 1.0
    if f["zoomLento"]:
        esc *= 1.0 + 0.08 * min(1.0, t / max(dur, 0.1))
    if ent == "fade":
        alfa = suave
    elif ent == "zoom":
        esc *= 1.3 - 0.3 * suave
        alfa = min(1.0, suave * 1.5)
    elif ent == "subir":
        dy = int((1 - suave) * H)
    elif ent == "descer":
        dy = -int((1 - suave) * H)
    elif ent == "esquerda":
        dx = -int((1 - suave) * W)
    elif ent == "direita":
        dx = int((1 - suave) * W)
    elif ent == "revelar":
        rev = suave
    if f["saida"] and dur - t < 0.3:
        alfa = min(alfa, max(0.0, (dur - t) / 0.3))
    if esc > 1.001:
        w2, h2 = W / esc, H / esc
        img = base.resize((W, H), Image.BILINEAR, box=((W - w2) / 2, (H - h2) / 2, (W + w2) / 2, (H + h2) / 2))
    else:
        img = base
    if rev < 0.999:
        cw = max(1, int(W * rev))
        tela = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        tela.paste(img.crop((0, 0, cw, H)), (0, 0))
        img = tela
    elif dx or dy:
        tela = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        tela.paste(img, (dx, dy))
        img = tela
    if alfa < 0.999:
        img = img.copy()
        img.putalpha(img.getchannel("A").point(lambda v, a=alfa: int(v * a)))
    return img


def _quadro_criativo(base, paginas, refs, anim, fundo, W, H, t, dur):
    quadro = _quadro_fundo(base, W, H, t, dur, fundo).copy()
    for rf in refs:
        if rf["t0"] - 1e-6 <= t < rf["t1"]:
            quadro.alpha_composite(_quadro_legenda(rf["sp"], W, H, t - rf["t0"], rf["t1"] - rf["t0"], anim))
            break
    for pgn in paginas:
        if pgn["t0"] - 1e-6 <= t < pgn["t1"]:
            quadro.alpha_composite(_quadro_legenda(pgn["sp"], W, H, t - pgn["t0"], pgn["t1"] - pgn["t0"], anim))
            break
    return quadro


def criativo_previa(d, saida_png, vertical=False):
    from PIL import Image, ImageDraw
    W, H = (540, 960) if vertical else (960, 540)
    fundo, normais, anim, extra = _def_criativo(d)
    if fundo["imagem"] and os.path.isfile(fundo["imagem"]):  # miniatura da imagem escolhida, sem escurecer nem desfocar
        mini = Image.open(fundo["imagem"]).convert("RGB")
        mini.thumbnail((240, 135))
        mini.save(os.path.join(os.path.dirname(saida_png), "prev_fundo.png"))
    base = _fundo_base(fundo, W, H)
    paginas, fixos = _preparar_texto(normais, extra, anim, W, H, 60.0)
    quadro = _quadro_fundo(base, W, H, 99.0, 1e6, fundo).copy()
    r0 = paginas[0]["ref"] if paginas else 0
    mostrar = [f for f in fixos if f["r"] == min(r0, len(fixos) - 1)] or fixos[:1]
    for f in mostrar:
        quadro.alpha_composite(_quadro_legenda(f["sp"], W, H, 99.0, 1e6, anim))
    if paginas:
        quadro.alpha_composite(_quadro_legenda(paginas[0]["sp"], W, H, 99.0, 1e6, anim))
    fundo_ = Image.new("RGBA", (W, H), (36, 36, 52, 255))
    fundo_.alpha_composite(quadro)
    if d.get("guias"):
        g = fundo_.copy()
        dg = ImageDraw.Draw(g)
        dg.rectangle((0, 0, W - 1, H - 1), outline=(255, 255, 255, 255), width=2)
        mx, my = int(W * 0.05), int(H * 0.05)
        dg.rectangle((mx, my, W - mx, H - my), outline=(255, 214, 0, 255), width=2)
        dg.line((W // 2, 0, W // 2, H), fill=(0, 220, 255, 255), width=2)
        dg.line((0, H // 2, W, H // 2), fill=(0, 220, 255, 255), width=2)
        ar = extra["area"]  # área do texto
        dg.rectangle((W * (ar["x"] - ar["larg"] / 2), H * (ar["y"] - ar["alt"] / 2), W * (ar["x"] + ar["larg"] / 2), H * (ar["y"] + ar["alt"] / 2)),
                     outline=(80, 255, 140, 255), width=3)
        fundo_ = g
    os.makedirs(os.path.dirname(saida_png), exist_ok=True)
    fundo_.convert("RGB").save(saida_png)


def criativo_gerar(d, W, H, fps, dur, saida):
    """Desenha o criativo (imagem + frases + animações) num .mov com transparência."""
    W, H = int(W) // 2 * 2, int(H) // 2 * 2
    fps = float(fps)
    dur = max(0.5, float(dur))
    fundo, normais, anim, extra = _def_criativo(d)
    base = _fundo_base(fundo, W, H)
    paginas, fixos = _preparar_texto(normais, extra, anim, W, H, dur)
    n = max(2, int(round(dur * fps)))
    os.makedirs(os.path.dirname(saida), exist_ok=True)
    # "-g": um quadro completo a cada 10 s (antes era a cada 12 quadros, e eram 96% do arquivo);
    # os outros guardam só o que mudou, então trechos parados quase não ocupam espaço
    p = subprocess.Popen(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba",
                          "-s", "%dx%d" % (W, H), "-r", str(fps), "-i", "-", "-c:v", "qtrle", "-pix_fmt", "argb",
                          "-g", str(int(round(fps * 10))), saida], stdin=subprocess.PIPE)
    # quadros parados (sem animação no fundo nem no texto) são desenhados uma vez só e repetidos
    d_ent_fundo = 0.0 if fundo["entrada"] == "nenhuma" else float(fundo["duracao"])
    ent_pag = [_tempo_entrada(anim, len(pg["sp"])) for pg in paginas]
    ent_ref = [_tempo_entrada(anim, len(rf["sp"])) for rf in fixos]

    def chave_parada(t):
        if fundo["zoomLento"] or t < d_ent_fundo or (fundo["saida"] and dur - t < 0.3):
            return None
        kp = kr = -1
        for i, pg in enumerate(paginas):
            if pg["t0"] - 1e-6 <= t < pg["t1"]:
                tl = t - pg["t0"]
                if not (ent_pag[i] < tl < (pg["t1"] - pg["t0"]) - 0.2):
                    return None
                kp = i
                break
        for i, rf in enumerate(fixos):
            if rf["t0"] - 1e-6 <= t < rf["t1"]:
                tl = t - rf["t0"]
                if not (ent_ref[i] < tl < (rf["t1"] - rf["t0"]) - 0.2):
                    return None
                kr = i
                break
        return (kp, kr)
    parados, desenhados = {}, 0
    for k in range(n):
        t = k / fps
        ch = chave_parada(t)
        if ch is not None and ch in parados:
            p.stdin.write(parados[ch])
            continue
        b = _quadro_criativo(base, paginas, fixos, anim, fundo, W, H, t, dur).tobytes()
        desenhados += 1
        if ch is not None:
            if len(parados) > 4:  # guarda poucos (cada quadro 4K tem ~33 MB)
                parados.clear()
            parados[ch] = b
        p.stdin.write(b)
    p.stdin.close()
    if p.wait() != 0:
        raise RuntimeError("O ffmpeg falhou ao desenhar o criativo.")
    return {"arquivo": saida, "quadros": n, "desenhados": desenhados,
            "mb": round(os.path.getsize(saida) / 1e6, 1) if os.path.isfile(saida) else None}


def apagar_criativos(nomes):
    """Apaga do disco os criativos que saíram do projeto (só arquivos criativo_N.mov da pasta do cache).
    O que o Premiere ainda estiver segurando fica anotado e é apagado numa próxima vez."""
    pasta = os.path.join(_RAIZ, "cache", "criativos")
    lista = os.path.join(pasta, "_apagar.txt")
    pendentes = set()
    try:
        with open(lista, encoding="utf-8") as f:
            pendentes = {l.strip() for l in f if l.strip()}
    except OSError:
        pass
    pedidos = {os.path.basename(str(x)) for x in (nomes or [])}
    n, mb, presos = 0, 0.0, set()
    for nome in pedidos | pendentes:
        if not re.fullmatch(r"criativo_\d+\.mov", nome):
            continue
        arq = os.path.join(pasta, nome)
        if not os.path.isfile(arq):
            continue
        try:
            tam = os.path.getsize(arq) / 1e6
            os.remove(arq)
            n += 1
            mb += tam
        except OSError:
            presos.add(nome)  # em uso pelo Premiere: tenta de novo na próxima
    try:
        if presos:
            os.makedirs(pasta, exist_ok=True)
            with open(lista, "w", encoding="utf-8") as f:
                f.write("\n".join(sorted(presos)))
        elif os.path.isfile(lista):
            os.remove(lista)
    except OSError:
        pass
    return {"ok": True, "apagados": n, "mb": round(mb), "presos": len(presos)}


def texto_do_trecho(caminho, inicio, fim, modelo, dispositivo, idioma):
    cache, n, _ = palavras_do_trecho(caminho, inicio, fim, modelo, dispositivo, idioma)
    with open(cache, encoding="utf-8") as f:
        palavras = json.load(f)
    uteis = [p for p in palavras if p["s"] >= inicio - 0.3 and p["e"] <= fim + 0.3]
    return {"texto": " ".join(p["w"] for p in uteis).strip(), "palavras": [{"w": p["w"], "s": p["s"], "e": p["e"]} for p in uteis]}


def _png_conta_gotas(tam=32):
    """Ícone de conta-gotas (branco com contorno escuro), ponta no canto inferior esquerdo."""
    from PIL import Image, ImageDraw
    import io
    k = 8
    S = tam * k
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    u = S / 32.0
    def forma(cor, extra):
        e = extra * u
        d.line([(22 * u, 10 * u), (9 * u, 23 * u)], fill=cor, width=int(6 * u + 2 * e))
        d.line([(9 * u, 23 * u), (3.5 * u, 28.5 * u)], fill=cor, width=int(2.4 * u + 2 * e))
        d.ellipse((20 * u - e, 2 * u - e, 30 * u + e, 12 * u + e), fill=cor)
        d.line([(19 * u, 8 * u), (24 * u, 13 * u)], fill=cor, width=int(3 * u + 2 * e))
    forma((20, 20, 30, 255), 1.3)
    forma((255, 255, 255, 255), 0)
    im = im.resize((tam, tam), Image.LANCZOS)
    b = io.BytesIO()
    im.save(b, "PNG")
    return b.getvalue()


_CURSOR_TROCADO = {"ativo": False, "ultimo": 0.0}


def _cursor_conta_gotas(ligar):
    """Troca (ou restaura) o cursor do mouse no Windows inteiro pelo conta-gotas."""
    if os.name != "nt":
        return
    import ctypes
    import struct
    import tempfile
    import time
    u = ctypes.windll.user32
    if not ligar:
        u.SystemParametersInfoW(0x57, 0, None, 0)  # SPI_SETCURSORS: volta ao padrão
        _CURSOR_TROCADO["ativo"] = False
        return
    _CURSOR_TROCADO["ultimo"] = time.time()
    if _CURSOR_TROCADO["ativo"]:
        return
    png = _png_conta_gotas(32)
    cur = struct.pack("<HHH", 0, 2, 1) + struct.pack("<BBBBHHII", 32, 32, 0, 0, 3, 28, len(png), 22) + png
    caminho = os.path.join(tempfile.gettempdir(), "podcast_pro_conta_gotas.cur")
    open(caminho, "wb").write(cur)
    u.LoadImageW.restype = ctypes.c_void_p
    u.SetSystemCursor.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    for ocr in (32512, 32513, 32649, 32515, 32514):  # seta, texto, mão, cruz, espera
        h = u.LoadImageW(None, caminho, 2, 32, 32, 0x10)
        if h:
            u.SetSystemCursor(h, ocr)
    _CURSOR_TROCADO["ativo"] = True

    def vigia():  # se o painel parar de perguntar (fechou, travou), devolve o cursor normal
        while _CURSOR_TROCADO["ativo"]:
            time.sleep(1.0)
            if time.time() - _CURSOR_TROCADO["ultimo"] > 3.0:
                _cursor_conta_gotas(False)
    threading.Thread(target=vigia, daemon=True).start()


def cor_da_tela():
    """Conta-gotas: cor do pixel sob o mouse (qualquer janela, no Windows) e se o botão esquerdo/Esc estão apertados."""
    if os.name != "nt":
        raise RuntimeError("O conta-gotas só funciona no Windows.")
    import ctypes
    from ctypes import wintypes
    u, g = ctypes.windll.user32, ctypes.windll.gdi32
    try:
        u.SetProcessDPIAware()
    except Exception:
        pass
    u.GetDC.restype = wintypes.HDC
    u.GetDC.argtypes = [wintypes.HWND]
    u.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    g.GetPixel.restype = wintypes.DWORD
    g.GetPixel.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
    pt = wintypes.POINT()
    u.GetCursorPos(ctypes.byref(pt))
    hdc = u.GetDC(None)
    c = g.GetPixel(hdc, pt.x, pt.y)
    u.ReleaseDC(None, hdc)
    if c == 0xFFFFFFFF:
        c = 0
    cor = "#%02X%02X%02X" % (c & 255, (c >> 8) & 255, (c >> 16) & 255)
    import time
    _CURSOR_TROCADO["ultimo"] = time.time()
    return {"cor": cor, "clicando": bool(u.GetAsyncKeyState(1) & 0x8000), "esc": bool(u.GetAsyncKeyState(0x1B) & 0x8000)}


def renderizar_previa(defn, texto, saida_png, W=1280, H=720, recorte=(640, 300), guias=False, destaque=None):
    """Desenha o estilo parado (como fica no meio da legenda) sobre um fundo escuro e salva um PNG."""
    from PIL import Image
    d = _def_estilo(defn)
    sp = _sprites_legenda(defn, texto, W, H)
    quadro = _quadro_legenda(sp, W, H, 5.0, 99.0, d["anim"])
    fundo = Image.new("RGBA", (W, H), (36, 36, 52, 255))
    fundo.alpha_composite(quadro)
    if guias:
        from PIL import ImageDraw
        g = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        dg = ImageDraw.Draw(g)
        dg.rectangle((0, 0, W - 1, H - 1), outline=(255, 255, 255, 200), width=2)  # bordas do vídeo
        mx, my = int(W * 0.05), int(H * 0.05)
        dg.rectangle((mx, my, W - mx, H - my), outline=(255, 214, 0, 220), width=2)  # margem de segurança (90%)
        dg.line((W // 2, 0, W // 2, H), fill=(0, 220, 255, 200), width=2)  # centro
        dg.line((0, H // 2, W, H // 2), fill=(0, 220, 255, 200), width=2)
        fundo.alpha_composite(g)
    caixas = []  # posição de cada linha (0 a 1 do quadro) para o painel desenhar a seleção e deixar arrastar
    _cams = _def_estilo(defn)["linhas"]
    _lin = dividir_em_linhas(texto, len(_cams))
    _lin += [""] * (len(_cams) - len(_lin))
    _vivos = [k for k, t in enumerate(_lin) if t]
    for n, (img, cx, cy) in enumerate(sp):
        bb = img.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox()
        if bb and n < len(_vivos):
            ox, oy = cx - img.width / 2, cy - img.height / 2
            caixas.append({"k": _vivos[n], "x0": (ox + bb[0]) / W, "y0": (oy + bb[1]) / H, "x1": (ox + bb[2]) / W, "y1": (oy + bb[3]) / H})
    if destaque:  # moldura em volta das linhas marcadas
        from PIL import ImageDraw
        camadas = _def_estilo(defn)["linhas"]
        linhas = dividir_em_linhas(texto, len(camadas))
        linhas += [""] * (len(camadas) - len(linhas))
        vivos = [k for k, t in enumerate(linhas) if t]
        g = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        dg = ImageDraw.Draw(g)
        for k in destaque:
            if k not in vivos:
                continue
            img, cx, cy = sp[vivos.index(k)]
            bb = img.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox()
            if not bb:
                continue
            x0, y0 = int(cx - img.width / 2) + bb[0] - 6, int(cy - img.height / 2) + bb[1] - 6
            x1, y1 = int(cx - img.width / 2) + bb[2] + 6, int(cy - img.height / 2) + bb[3] + 6
            dg.rectangle((x0, y0, x1, y1), outline=(255, 214, 10, 255), width=3)
            for qx, qy in ((x0, y0), (x1, y0), (x0, y1), (x1, y1)):
                dg.rectangle((qx - 5, qy - 5, qx + 5, qy + 5), fill=(255, 255, 255, 255), outline=(255, 214, 10, 255), width=2)
        fundo.alpha_composite(g)
    if recorte:  # miniatura: enquadra onde o texto realmente está (não só no meio do quadro)
        cw, ch = recorte
        if caixas:
            bx0, by0 = min(c["x0"] for c in caixas) * W, min(c["y0"] for c in caixas) * H
            bx1, by1 = max(c["x1"] for c in caixas) * W, max(c["y1"] for c in caixas) * H
            rh = max(float(ch), (by1 - by0) * 1.25, (bx1 - bx0) * 1.15 * ch / cw)
            rh = min(rh, float(H), W * ch / cw)
            rw = rh * cw / ch
            mx, my = (bx0 + bx1) / 2.0, (by0 + by1) / 2.0
            x0 = max(0.0, min(W - rw, mx - rw / 2))
            y0 = max(0.0, min(H - rh, my - rh / 2))
            fundo = fundo.crop((int(x0), int(y0), int(x0 + rw), int(y0 + rh))).resize((cw, ch), Image.LANCZOS)
        else:
            x0, y0 = (W - cw) // 2, int(H * 0.5 - ch / 2)
            fundo = fundo.crop((x0, y0, x0 + cw, y0 + ch))
    os.makedirs(os.path.dirname(saida_png), exist_ok=True)
    fundo.convert("RGB").save(saida_png)
    return caixas


def _fonte_nome(caminho):
    from PIL import ImageFont
    try:
        fam, est = ImageFont.truetype(caminho, 20).getname()
        return (fam + (" " + est if est and est.lower() not in ("regular", "normal") else "")).strip()
    except Exception:
        return os.path.splitext(os.path.basename(caminho))[0]


_CACHE_FONTES = None


def listar_fontes():
    global _CACHE_FONTES
    if _CACHE_FONTES is not None:
        return _CACHE_FONTES
    pastas = [os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "Windows", "Fonts"),
              os.path.join(os.environ.get("WINDIR", "C:\\Windows"), "Fonts")]
    achadas = {}
    for p in pastas:
        if not os.path.isdir(p):
            continue
        for nome in os.listdir(p):
            base, ext = os.path.splitext(nome)
            if ext.lower() in (".ttf", ".otf") and base not in achadas:
                achadas[base] = _fonte_nome(os.path.join(p, nome))
    _CACHE_FONTES = sorted(({"id": k, "nome": v} for k, v in achadas.items()), key=lambda x: x["nome"].lower())
    return _CACHE_FONTES


def imagem_fonte(fonte_id):
    """PNG pequeno com o nome da fonte escrito nela mesma (para escolher a fonte no painel)."""
    from PIL import Image, ImageDraw, ImageFont
    achadas = {f["id"]: f["nome"] for f in listar_fontes()}
    if fonte_id not in achadas:
        raise RuntimeError("fonte desconhecida")
    pasta = os.path.join(_RAIZ, "cache", "fontes")
    os.makedirs(pasta, exist_ok=True)
    arq = os.path.join(pasta, re.sub(r"[^A-Za-z0-9_-]", "_", fonte_id) + ".png")
    if not os.path.isfile(arq):
        fonte = _achar_fonte(fonte_id, 24)
        txt = achadas[fonte_id]
        larg = min(420, int(fonte.getlength(txt)) + 20)
        img = Image.new("RGB", (max(60, larg), 36), (27, 27, 38))
        ImageDraw.Draw(img).text((10, 18), txt, font=fonte, fill=(240, 240, 248), anchor="lm")
        img.save(arq)
    return arq


def salvar_estilo(nome, defn):
    nome = _nome_seguro(nome)
    if not nome:
        raise RuntimeError("Dê um nome ao estilo (só letras, números e espaços).")
    if nome.lower() in {n.lower() for n in (EDITORIAL, *MODELOS_FRASE)} or nome in ESTILOS_OVERLAY or nome in ESTILOS or nome == "aleatorio":
        raise RuntimeError("Esse nome já é de um modelo pronto. Escolha outro.")
    d = _limpar_def(defn)
    os.makedirs(_pasta_estilos(), exist_ok=True)
    slug = re.sub(r"\s+", "_", nome)
    with open(os.path.join(_pasta_estilos(), slug + ".json"), "w", encoding="utf-8") as f:
        json.dump({"nome": nome, "def": d}, f, ensure_ascii=False, indent=1)
    renderizar_previa(d, "Seu texto aparece aqui", os.path.join(_RAIZ, "painel", "img", slug + ".png"))
    return {"nome": nome}


def excluir_estilo(nome):
    nome = _nome_seguro(nome)
    slug = re.sub(r"\s+", "_", nome)
    for arq in (os.path.join(_pasta_estilos(), slug + ".json"), os.path.join(_RAIZ, "painel", "img", slug + ".png")):
        if os.path.isfile(arq):
            os.remove(arq)
    return {"ok": True}


def _registro_overlay(novos=None):
    """Guarda (num arquivo) o texto e o estilo de cada legenda desenhada, para poder editar depois."""
    arq = os.path.join(_RAIZ, "cache", "overlays", "textos.json")
    try:
        with open(arq, encoding="utf-8") as f:
            dados = json.load(f)
    except Exception:
        dados = {}
    if novos:
        dados.update(novos)
        os.makedirs(os.path.dirname(arq), exist_ok=True)
        with open(arq, "w", encoding="utf-8") as f:
            json.dump(dados, f, ensure_ascii=False)
    return dados


def limpar_overlays(em_uso, horas=24):
    """Apaga do disco as legendas desenhadas que não estão mais no projeto (só as de mais de
    'horas' horas, para o Ctrl+Z do Premiere ainda funcionar). Devolve quantos arquivos saíram."""
    import time
    raiz = os.path.join(_RAIZ, "cache", "overlays")
    usados = {os.path.basename(str(n)) for n in (em_uso or [])}
    apagados = []
    limite = time.time() - horas * 3600
    for pasta, _dirs, arquivos in os.walk(raiz):
        for nome in arquivos:
            if not nome.lower().endswith(".mov") or nome in usados:
                continue
            caminho = os.path.join(pasta, nome)
            try:
                if os.path.getmtime(caminho) < limite:
                    os.remove(caminho)
                    apagados.append(nome)
            except OSError:
                pass
    for pasta, _dirs, _arq in os.walk(raiz, topdown=False):  # pastas vazias
        if pasta != raiz:
            try:
                os.rmdir(pasta)
            except OSError:
                pass
    if apagados:
        arq = os.path.join(raiz, "textos.json")
        try:
            dados = _registro_overlay()
            for n in apagados:
                dados.pop(n, None)
            with open(arq, "w", encoding="utf-8") as f:
                json.dump(dados, f, ensure_ascii=False)
        except Exception:
            pass
    return {"apagados": len(apagados)}


def gerar_overlay(blocos, estilo, W, H, fps, saida, separado=False, destaque=None):
    """blocos: [(inicio, fim, texto)] em segundos (já em ordem). Gera UM vídeo .mov com transparência."""
    import tempfile
    anim_est = _def_estilo(estilo)["anim"]
    W, H = int(W) // 2 * 2, int(H) // 2 * 2
    fps = float(fps)
    pasta = tempfile.mkdtemp(prefix="ovl_")
    partes = []
    cursor = None  # quadro onde terminou a parte anterior
    blocos = sorted(blocos, key=lambda x: x[0])
    tempos_de = {}
    # termina cada legenda antes da próxima começar
    ajust = []
    for i, bl in enumerate(blocos):
        a, b, tx = bl[0], bl[1], bl[2]
        if i + 1 < len(blocos):
            b = min(b, blocos[i + 1][0] - 1.0 / fps)
        if b - a >= 0.3:
            ajust.append((a, b, tx))
            if len(bl) > 3 and bl[3] and (destaque or eh_modelo_frase(estilo)) and len(bl[3]) == len(tx.split()):
                tempos_de[len(ajust) - 1] = [float(x) for x in bl[3]]
    if not ajust:
        raise RuntimeError("Nenhuma legenda para desenhar.")
    t0 = ajust[0][0]
    enc = ["-c:v", "qtrle", "-pix_fmt", "argb"]

    def _ffmpeg_gap(n, arq):
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=c=black@0.0:s=%dx%d:r=%s,format=rgba" % (W, H, fps), "-frames:v", str(n)] + enc + [arq],
                       check=True)

    if separado:  # um arquivo por legenda (cada uma vira um clipe que dá para mover e aparar)
        pasta_sep = os.path.splitext(saida)[0] + "_legendas"
        os.makedirs(pasta_sep, exist_ok=True)
        lista_sep = []
        for i, (a, b, tx) in enumerate(ajust):
            n = max(2, int(round((b - a) * fps)))
            tempos = tempos_de.get(i)
            entradas = None
            if eh_modelo_frase(estilo):  # os tempos da fala dizem quando cada palavra entra, nao qual destacar
                entradas, tempos = _entradas_editorial(tempos, len(tx.split()), n / fps), None
                if entradas:
                    entradas = [entradas[q] for q in _sprites_frase(estilo, tx, W, H)[1]]
            sprites_j = {}

            def sprites(j):  # j = palavra falada agora (-1 = nenhuma em destaque)
                if j not in sprites_j:
                    sprites_j[j] = _sprites_legenda(estilo, tx, W, H, (j, destaque) if (tempos and j >= 0) else None)
                return sprites_j[j]
            arq = os.path.join(pasta_sep, "leg%05d_%s.mov" % (i + 1, os.path.basename(saida)[8:-4]))
            p = subprocess.Popen(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba",
                                  "-s", "%dx%d" % (W, H), "-r", str(fps), "-i", "-"] + enc + [arq], stdin=subprocess.PIPE)
            dur = n / fps
            estatico = {}
            t_ent = _tempo_entrada(anim_est, len(sprites(-1)), entradas)
            for k in range(n):
                t = k / fps
                j = -1
                if tempos:
                    j = max([q for q, s0 in enumerate(tempos) if s0 <= t] or [0])
                sp = sprites(j)
                if t_ent < t < dur - 0.2:
                    if j not in estatico:
                        estatico[j] = _quadro_legenda(sp, W, H, 99.0, 1e6, anim_est).tobytes()
                    p.stdin.write(estatico[j])
                else:
                    p.stdin.write(_quadro_legenda(sp, W, H, t, dur, anim_est, entradas).tobytes())
            p.stdin.close()
            if p.wait() != 0:
                raise RuntimeError("O ffmpeg falhou ao desenhar a legenda %d." % (i + 1))
            lista_sep.append({"arquivo": arq, "a": a, "b": b, "texto": tx})
        import shutil
        shutil.rmtree(pasta, ignore_errors=True)
        _registro_overlay({os.path.basename(x["arquivo"]): {"texto": x["texto"], "estilo": estilo} for x in lista_sep})
        return {"itens": lista_sep, "legendas": len(lista_sep)}
    for i, (a, b, tx) in enumerate(ajust):
        fa = int(round((a - t0) * fps))
        fb = max(fa + 2, int(round((b - t0) * fps)))
        if cursor is not None and fa > cursor:
            arq = os.path.join(pasta, "g%05d.mov" % i)
            _ffmpeg_gap(fa - cursor, arq)
            partes.append(arq)
        elif cursor is not None:
            fa = cursor
        n = fb - fa
        sp = _sprites_legenda(estilo, tx, W, H)
        arq = os.path.join(pasta, "c%05d.mov" % i)
        p = subprocess.Popen(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba",
                              "-s", "%dx%d" % (W, H), "-r", str(fps), "-i", "-"] + enc + [arq],
                             stdin=subprocess.PIPE)
        dur = n / fps
        estatico = None
        t_ent = _tempo_entrada(anim_est, len(sp))
        for k in range(n):
            t = k / fps
            if t_ent < t < dur - 0.2:
                if estatico is None:
                    estatico = _quadro_legenda(sp, W, H, 99.0, 1e6, anim_est).tobytes()
                p.stdin.write(estatico)
            else:
                p.stdin.write(_quadro_legenda(sp, W, H, t, dur, anim_est).tobytes())
        p.stdin.close()
        if p.wait() != 0:
            raise RuntimeError("O ffmpeg falhou ao desenhar a legenda %d." % (i + 1))
        partes.append(arq)
        cursor = fa + n
    lista = os.path.join(pasta, "lista.txt")
    with open(lista, "w", encoding="utf-8") as f:
        for arq in partes:
            f.write("file '%s'\n" % arq.replace("\\", "/"))
    os.makedirs(os.path.dirname(saida), exist_ok=True)
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lista,
                    "-c", "copy", saida], check=True)
    import shutil
    shutil.rmtree(pasta, ignore_errors=True)
    return {"arquivo": saida, "inicio": t0, "legendas": len(ajust), "fim": ajust[-1][1]}


CAIXA_ALTA = {"Criativo 1": [False, True, False], "Criativo 2": [True, False, True],
              "Criativo 3": [True, False], "Criativo 4": [False, False, False, False]}


def dividir_em_linhas(texto, n):
    """Reparte o texto em n linhas equilibradas (por letras). Se faltar palavra, completa com vazio."""
    pal = texto.split()
    if not pal:
        return [""] * n
    n = max(1, min(n, len(pal)))
    total = sum(len(p) for p in pal) + len(pal) - 1
    alvo = total / n
    linhas, atual = [], []
    for i, p in enumerate(pal):
        restam_pal = len(pal) - i
        restam_lin = n - len(linhas)
        if atual and restam_lin > 1 and (len(" ".join(atual + [p])) > alvo * 1.15 or restam_pal < restam_lin):
            linhas.append(atual)
            atual = []
        atual.append(p)
    linhas.append(atual)
    return [" ".join(l) for l in linhas]


def legendas_estilizadas(wav, inicio, fim, modo, estilo, pasta_saida, enxuto, semente,
                         cache=None, prefixo="", overlay=True, dicionario=None):
    import random

    cache = cache or (os.path.splitext(wav)[0] + "_palavras.json")
    if not os.path.isfile(cache):
        raise RuntimeError("Falta a transcrição por palavra deste trecho.")
    with open(cache, encoding="utf-8") as f:
        palavras = [p for p in json.load(f) if inicio <= p["s"] < fim]
    if not palavras:
        raise RuntimeError("Não há falas nesse intervalo.")
    blocos = (legendas_editorial(palavras) if eh_modelo_frase(estilo)
              else legendas_palavra_a_palavra(palavras) if modo == "curtas"
              else legendas_em_blocos(palavras, max_chars=(24 if eh_estilo_overlay(estilo) else 30),
                                      max_dur=3.0))
    sorteio = random.Random(semente)
    nomes = list(ESTILOS)
    os.makedirs(pasta_saida, exist_ok=True)
    saida = []
    for i, (ini, fi, texto) in enumerate(blocos):
        texto = re.sub(r"(\w) -(\w)", r"\1-\2", texto)  # "Bem -vindos" -> "Bem-vindos"
        texto = aplicar_dicionario(texto, dicionario)
        est = sorteio.choice(nomes) if estilo == "aleatorio" else estilo
        if eh_estilo_overlay(est) and overlay:  # desenhado pelo programa (um vídeo transparente só)
            tempos_ov = [round(max(0.0, p["s"] - ini), 3) for p in palavras
                         if ini - 0.01 <= p["s"] < fi and not p["w"].startswith("-")]
            duvida = any(p.get("p", 1.0) < 0.55 for p in palavras if ini - 0.01 <= p["s"] < fi)
            saida.append({"ini": ini, "fim": fi, "texto": texto, "estilo": est, "tipo": "overlay", "tempos": tempos_ov,
                          "duvida": duvida})
            continue
        if est in MODELOS_PROJETO:  # modelo artístico guardado em projeto do Premiere
            cfg = MODELOS_PROJETO[est]
            n = len(cfg["camadas"])
            linhas = dividir_em_linhas(texto, n)
            linhas += [""] * (n - len(linhas))
            linhas = [(l.upper() if cx else l) for l, cx in zip(linhas, CAIXA_ALTA.get(est, [False] * n))]
            prep = preparar_modelo_projeto(est, linhas)
            saida.append({"ini": ini, "fim": fi, "texto": texto, "estilo": est, "tipo": "projeto",
                          "arquivo": prep["caminho"], "guid": prep["guid"], "nome": prep["nome"]})
            continue
        personalizado = est.lower().endswith(".mogrt")
        if personalizado:  # template escolhido pelo usuário
            base = est
            if not os.path.isfile(base):
                raise RuntimeError(f"Não achei o template: {base}")
            est = os.path.splitext(os.path.basename(base))[0]
        else:
            base = os.path.join(pasta_templates(), ESTILOS[est])
        destino = os.path.join(pasta_saida, f"legenda_{prefixo}{i:05d}.mogrt")
        pal_bloco = [p for p in palavras if ini - 0.01 <= p["s"] < fi]
        # palavras iniciadas por "-" (ex.: "Bem" + "-vindos") viram uma só no texto final
        tempos = [max(0.0, p["s"] - ini) for p in pal_bloco if not p["w"].startswith("-")]
        tempos.append(max(0.1, fi - ini))
        if len(tempos) - 1 != len(texto.split()):
            tempos = None  # sem tempos confiáveis: o template distribui por igual
        gerar_mogrt(base, texto, destino, nome=f"AutoCut {est}", enxuto=enxuto,
                    duracao=max(0.3, fi - ini), tempos=tempos, limpar_extras=personalizado)
        saida.append({"ini": ini, "fim": fi, "texto": texto, "estilo": est, "arquivo": destino})
    return saida



# ------------------------------------------------------------- recorte vertical

def tamanho_video(caminho):
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height", "-of", "csv=p=0:s=x", caminho],
        capture_output=True, text=True)
    w, h = r.stdout.strip().split("x")[:2]
    return int(w), int(h)


def rostos_no_trecho(caminho, ini, fim, passo=0.5, largura_analise=640):
    """Procura rostos num trecho do vídeo. Devolve (largura, altura, [(t, [(cx,cy,w,h)...])]),
    com tudo normalizado (0 a 1) em relação ao quadro."""
    import numpy as np
    try:
        import cv2
    except ImportError:
        raise RuntimeError("Falta instalar o rastreio de rosto: rode o INSTALAR.bat de novo "
                           "(pasta C:\\PODCAST_PRO) e depois reinicie o servidor.")
    W, H = tamanho_video(caminho)
    aw = largura_analise
    ah = int(round(H * aw / W / 2.0)) * 2
    dur = max(0.1, fim - ini)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", f"{max(0.0, ini):.3f}", "-t", f"{dur:.3f}",
           "-i", caminho, "-vf", f"fps={1.0 / passo:.4f},scale={aw}:{ah},format=gray",
           "-f", "rawvideo", "-"]
    bruto = subprocess.run(cmd, capture_output=True).stdout
    tam = aw * ah
    n = len(bruto) // tam
    detector = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    if detector.empty():
        raise RuntimeError("Não achei o arquivo do detector de rostos do OpenCV. Rode o INSTALAR.bat de novo (pasta C:\\PODCAST_PRO).")
    saida = []
    for i in range(n):
        quadro = np.frombuffer(bruto[i * tam:(i + 1) * tam], dtype=np.uint8).reshape(ah, aw)
        achados = detector.detectMultiScale(quadro, scaleFactor=1.1, minNeighbors=5,
                                            minSize=(max(18, aw // 40), max(18, aw // 40)))
        faces = [((x + w / 2) / aw, (y + h / 2) / ah, w / aw, h / ah) for (x, y, w, h) in achados]
        saida.append((ini + i * passo, faces))
    return W, H, saida


avaliar_audios = com_cache(avaliar_audios)
plano_podcast = com_cache(plano_podcast)


def crops_vertical(cameras, geral, pecas, seguir="parado"):
    """Só procura os rostos. pecas: [{"arq": {"V1": [ini, fim], ...}}] (tempos DENTRO de cada arquivo de vídeo).
    Os cortes já existem na sequência; aqui se decide apenas o enquadramento vertical de cada câmera."""
    import numpy as np
    ultimo = {}
    saida = []
    for p in pecas:
        crops = {}
        for cam in cameras:
            a, b = p["arq"][cam]
            W, H, amostras = rostos_no_trecho(cameras[cam], a, b)
            escolhidos = []
            for _, faces in amostras:
                if not faces:
                    continue
                if cam == geral and len(faces) > 1:
                    escolhidos.append((float(np.mean([f[0] for f in faces])), float(np.mean([f[1] for f in faces])),
                                       float(max(f[3] for f in faces))))
                else:
                    f = max(faces, key=lambda f: f[2] * f[3])
                    escolhidos.append((f[0], f[1], f[3]))
            if escolhidos:
                cx = float(np.median([e[0] for e in escolhidos]))
                cy = float(np.median([e[1] for e in escolhidos]))
                fh = float(np.median([e[2] for e in escolhidos]))
                n = len(escolhidos)
                ultimo[cam] = (cx, cy, fh)
            else:
                cx, cy, fh = ultimo.get(cam, (0.5, 0.4, 0.2))
                n = 0
            crops[cam] = {"largura": W, "altura": H, "cx": cx, "cy": cy, "fh": fh, "rostos": n}
            janela = {"lento": 2.5, "normal": 1.2, "rapido": 0.6}.get(seguir)
            if janela and cam != geral:
                pts = []
                for t_abs, faces in amostras:
                    if faces:
                        f = max(faces, key=lambda f: f[2] * f[3])
                        pts.append((t_abs - a, f[0], f[1]))
                traj = []
                if len(pts) >= 3:
                    ts = np.array([q[0] for q in pts])
                    xs = np.array([q[1] for q in pts])
                    ys = np.array([q[2] for q in pts])
                    for t0 in ts:
                        sel = np.abs(ts - t0) <= janela / 2
                        x, y = float(np.median(xs[sel])), float(np.median(ys[sel]))
                        if not traj or abs(x - traj[-1][1]) > 0.02 or abs(y - traj[-1][2]) > 0.02:
                            if not traj or t0 - traj[-1][0] >= 0.5:
                                traj.append((round(float(t0), 3), round(x, 4), round(y, 4)))
                if len(traj) >= 2:
                    crops[cam]["traj"] = traj
        saida.append(crops)
    return {"crops": saida}


crops_vertical = com_cache(crops_vertical)


def cortes_de_cena(path, ini, fim, espaco=1.0):
    """Trocas de plano dentro de um vídeo já finalizado (tempos do arquivo), com pelo menos `espaco` s entre elas."""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-ss", f"{ini:.6f}", "-t", f"{fim - ini:.6f}", "-i", path, "-an",
                        "-vf", "scale=320:-2,select='gt(scene,0.2)',showinfo", "-f", "null", "-"], capture_output=True)
    if r.returncode:
        raise RuntimeError("Não consegui ler os cortes do vídeo: " + r.stderr.decode("utf-8", "ignore")[-300:])
    cortes, ultimo = [], ini
    for m in re.finditer(rb"pts_time:([0-9.]+)", r.stderr):
        t = ini + float(m.group(1))
        if t - ultimo >= espaco and fim - t >= espaco:
            cortes.append(t)
            ultimo = t
    return {"cortes": cortes}


cortes_de_cena = com_cache(cortes_de_cena)


def plano_vertical(wav, cameras, pessoas, geral, inicio, fim, duracao_minima=2.0):
    import numpy as np
    plano = plano_podcast(wav, cameras, pessoas, geral, 0.5, 0.25, duracao_minima, False)
    pecas = []
    for p in plano["pecas"]:
        a, b = max(p["a"], inicio), min(p["b"], fim)
        if b - a < 0.05:
            continue
        pecas.append({"a": a, "b": b, "camera": p["camera"], "t": a - inicio})
    if not pecas:
        raise RuntimeError("Nenhum trecho do podcast cai nesse intervalo.")
    # no vertical não dá para mostrar o plano geral (3 pessoas lado a lado): onde ele aparece,
    # usa a câmera fechada do trecho vizinho (todas as câmeras estão sincronizadas)
    if any(p["camera"] != geral for p in pecas):
        for i, p in enumerate(pecas):
            if p["camera"] == geral:
                viz = [q["camera"] for q in reversed(pecas[:i]) if q["camera"] != geral] + \
                      [q["camera"] for q in pecas[i + 1:] if q["camera"] != geral]
                p["camera"] = viz[0]
    ultimo = {}
    for p in pecas:
        p["crops"] = {}
        for cam in cameras:  # enquadramento de CADA câmera neste trecho (as não usadas ficam desativadas)
            atraso = plano["atraso"][cam]["valor"]
            W, H, amostras = rostos_no_trecho(cameras[cam], p["a"] + atraso, p["b"] + atraso)
            escolhidos = []
            for _, faces in amostras:
                if not faces:
                    continue
                if cam == geral and len(faces) > 1:  # plano geral: centro do grupo
                    escolhidos.append((float(np.mean([f[0] for f in faces])), float(np.mean([f[1] for f in faces])),
                                       float(max(f[3] for f in faces))))
                else:  # câmera fechada: segue o maior rosto
                    f = max(faces, key=lambda f: f[2] * f[3])
                    escolhidos.append((f[0], f[1], f[3]))
            if escolhidos:
                cx = float(np.median([e[0] for e in escolhidos]))
                cy = float(np.median([e[1] for e in escolhidos]))
                fh = float(np.median([e[2] for e in escolhidos]))
                n = len(escolhidos)
                ultimo[cam] = (cx, cy, fh)
            else:
                cx, cy, fh = ultimo.get(cam, (0.5, 0.4, 0.2))
                n = 0
            p["crops"][cam] = {"largura": W, "altura": H, "cx": cx, "cy": cy, "fh": fh, "rostos": n}
    return {"pecas": pecas, "atraso": plano["atraso"], "duracao": fim - inicio}



# ------------------------------------------------ busca de trechos por assunto

PARADAS = set("""a o as os um uma uns umas de do da dos das em no na nos nas por para com sem
sobre ao aos que e ou mas se ja so eu tu ele ela nos eles elas voce voces meu minha seu sua
quero falas fala trechos trecho parte partes momento momentos onde quando como mais muito
foi ser ter tem tinha esta estao isso isto esse essa aquilo falar falou falando fale""".split())


def _norm(txt):
    import unicodedata
    t = unicodedata.normalize("NFD", str(txt).lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9 ]", " ", t)


def _radical(p):
    return p[:5] if len(p) > 6 else p[:4] if len(p) > 4 else p


def _alternativas(consulta):
    """'perdão, casamento e filhos' -> [[perdao], [casamento], [filhos]] (qualquer uma serve);
    palavras na mesma alternativa (sem vírgula/"e"/"ou") precisam aparecer na mesma frase."""
    saida = []
    for bloco in re.split(r"[,;]|\bou\b|\be\b", str(consulta), flags=re.IGNORECASE):
        termos = [t for t in _norm(bloco).split() if t not in PARADAS and len(t) > 2]
        if termos:
            saida.append(termos)
    return saida



_EMB = {"modelo": None}

def corpo_tem_palavras_chave(consulta):
    """Se a pessoa escreveu so palavras separadas por virgula, usa busca por palavras."""
    return ("," in consulta or ";" in consulta) and len(consulta.split()) <= 8


def _busca_semantica(frases, palavras, consulta, contexto):
    """Busca por SENTIDO (precisa do pacote fastembed). Sem ele, devolve None."""
    try:
        import numpy as np
        from fastembed import TextEmbedding
    except Exception:
        return None
    if _EMB["modelo"] is None:
        _EMB["modelo"] = TextEmbedding("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
                                       cache_dir=os.path.join(_RAIZ, "modelos"))
    modelo = _EMB["modelo"]
    textos = [" ".join(x["w"] for x in fr) for fr in frases]
    jan = 4
    janelas = [" ".join(textos[i:i + jan]) for i in range(0, max(1, len(textos) - jan + 1))]
    vet = np.array(list(modelo.embed(janelas)))
    q = np.array(list(modelo.embed([consulta])))[0]
    vet = vet / (np.linalg.norm(vet, axis=1, keepdims=True) + 1e-9)
    q = q / (np.linalg.norm(q) + 1e-9)
    sim = vet @ q
    melhor = float(sim.max())
    limiar = max(melhor - 0.10, 0.25)
    usadas = sorted({k for i, v in enumerate(sim) if v >= limiar for k in range(i, min(len(frases), i + jan))})
    if not usadas:
        return {"passagens": [], "frases": len(frases)}
    pico = {}
    for i, v in enumerate(sim):
        for k in range(i, min(len(frases), i + jan)):
            pico[k] = max(pico.get(k, -1), float(v))
    viz = {"curto": 0, "medio": 1, "longo": 2}.get(contexto, 1)
    grupos = []
    for i in usadas:
        if grupos and i - grupos[-1][1] <= 2:
            grupos[-1][1] = i
        else:
            grupos.append([i, i])
    saida = []
    for a_i, b_i in grupos:
        a_i, b_i = max(0, a_i - viz), min(len(frases) - 1, b_i + viz)
        a, b = max(0.0, frases[a_i][0]["s"] - 0.4), frases[b_i][-1]["e"] + 0.4
        if b - a < 8:
            continue
        txt = " ".join(p["w"] for p in palavras if a <= p["s"] < b)
        saida.append({"ini": round(a, 2), "fim": round(b, 2), "acertos": 1,
                      "texto": (txt[:140] + "...") if len(txt) > 140 else txt})
    return {"passagens": saida, "frases": len(frases), "semantica": True,
            "duracao": round(sum(p["fim"] - p["ini"] for p in saida), 1)}

def buscar_trechos(wav, consulta, contexto):
    cache = os.path.splitext(wav)[0] + "_palavras.json"
    if not os.path.isfile(cache):
        raise RuntimeError("Falta a transcrição do podcast.")
    import re as _re
    tempos = _re.findall(r"(\d{1,3}):(\d{2})\s*(?:-|a|até|ate)\s*(\d{1,3}):(\d{2})", consulta)
    if tempos:
        passagens = []
        with open(cache, encoding="utf-8") as f:
            pal = json.load(f)
        for a, b, c, d in tempos:
            ini, fim = int(a) * 60 + int(b), int(c) * 60 + int(d)
            txt = " ".join(p["w"] for p in pal if ini <= p["s"] <= fim)
            passagens.append({"ini": float(ini), "fim": float(fim), "acertos": 0, "texto": txt})
        return {"passagens": passagens, "duracao": sum(p["fim"] - p["ini"] for p in passagens)}
    alternativas = _alternativas(consulta)
    if not alternativas:
        raise RuntimeError("Escreva o assunto que você procura (ex.: perdão, casamento).")
    with open(cache, encoding="utf-8") as f:
        palavras = json.load(f)
    # frases: fim com . ? ! ou pausa longa
    frases, atual = [], []
    for p in palavras:
        if atual and p["s"] - atual[-1]["e"] > 1.0:
            frases.append(atual)
            atual = []
        atual.append(p)
        if p["w"][-1:] in ".?!" and len(atual) >= 3:
            frases.append(atual)
            atual = []
    if atual:
        frases.append(atual)
    if not corpo_tem_palavras_chave(consulta):
        sem = _busca_semantica(frases, palavras, consulta, contexto)
        if sem is not None:
            return sem
    radicais_frases = [{_radical(t) for t in _norm(" ".join(x["w"] for x in fr)).split()}
                       for fr in frases]
    acertos = [i for i, rad in enumerate(radicais_frases)
               if any(all(_radical(t) in rad for t in alt) for alt in alternativas)]
    if not acertos:  # relaxa: basta metade das palavras de uma alternativa
        acertos = [i for i, rad in enumerate(radicais_frases)
                   if any(sum(_radical(t) in rad for t in alt) >= max(1, len(alt) // 2)
                          for alt in alternativas)]
    if not acertos:
        return {"passagens": [], "frases": len(frases)}
    viz = {"curto": 0, "medio": 1, "longo": 3}.get(contexto, 1)
    folga = {"curto": 0.3, "medio": 0.6, "longo": 1.0}.get(contexto, 0.6)
    faixas = []
    for i in acertos:
        a_i, b_i = max(0, i - viz), min(len(frases) - 1, i + viz)
        faixas.append([frases[a_i][0]["s"] - folga, frases[b_i][-1]["e"] + folga, i])
    faixas.sort()
    fundidas = []
    for a, b, i in faixas:
        if fundidas and a <= fundidas[-1][1] + 1.0:
            fundidas[-1][1] = max(fundidas[-1][1], b)
            fundidas[-1][2] += 1
        else:
            fundidas.append([max(0.0, a), b, 1])
    saida = []
    for a, b, n in fundidas:
        txt = " ".join(p["w"] for p in palavras if a <= p["s"] < b)
        saida.append({"ini": round(a, 2), "fim": round(b, 2), "acertos": n,
                      "texto": (txt[:140] + "...") if len(txt) > 140 else txt})
    return {"passagens": saida, "frases": len(frases),
            "duracao": round(sum(p["fim"] - p["ini"] for p in saida), 1)}

# ------------------------------------------------- referência: Shorts do YouTube
_ARQ_YT = os.path.join(_AQUI, "referencia_youtube.json")
_TEMAS_YT = ["podcast corte", "podcast cortes viral", "podcast reflexão", "podcast testemunho", "podcast história de vida",
             "podcast entrevista momento", "podcast polêmica", "podcast conselho"]


def _yt_get(rota, params):
    import urllib.request, urllib.parse, urllib.error
    url = "https://www.googleapis.com/youtube/v3/" + rota + "?" + urllib.parse.urlencode(params)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "podcast-pro"}), timeout=30) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode("utf-8"))["error"]["message"]
        except Exception:
            msg = str(e)
        raise RuntimeError("O YouTube recusou: " + msg)


def _dur_iso(d):
    m = re.match(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$", d or "")
    if not m:
        return 0
    h, mi, se = (int(x or 0) for x in m.groups())
    return h * 3600 + mi * 60 + se


def atualizar_referencia_youtube(chave):
    """Busca Shorts em português mais vistos dos últimos meses e guarda o que eles têm em comum."""
    import time, datetime
    depois = (datetime.datetime.utcnow() - datetime.timedelta(days=180)).strftime("%Y-%m-%dT00:00:00Z")
    ids = []
    for tema in _TEMAS_YT:
        r = _yt_get("search", {"part": "id", "q": tema, "type": "video", "videoDuration": "short", "order": "viewCount",
                               "regionCode": "BR", "relevanceLanguage": "pt", "publishedAfter": depois,
                               "maxResults": 50, "key": chave})
        ids += [x["id"]["videoId"] for x in r.get("items", []) if x.get("id", {}).get("videoId")]
    ids = list(dict.fromkeys(ids))
    if not ids:
        raise RuntimeError("O YouTube não devolveu nenhum vídeo.")
    vids = []
    for k in range(0, len(ids), 50):
        r = _yt_get("videos", {"part": "snippet,statistics,contentDetails", "id": ",".join(ids[k:k + 50]), "key": chave})
        for it in r.get("items", []):
            st = it.get("statistics", {})
            d = _dur_iso(it.get("contentDetails", {}).get("duration"))
            v = int(st.get("viewCount", 0) or 0)
            if 10 <= d <= 180 and v > 0:
                vids.append({"d": d, "v": v, "eng": (int(st.get("likeCount", 0) or 0) + int(st.get("commentCount", 0) or 0)) / v,
                             "t": it["snippet"].get("title", "")})
    if len(vids) < 20:
        raise RuntimeError("Poucos vídeos encontrados (%d). Tente de novo mais tarde." % len(vids))
    vids.sort(key=lambda x: -x["v"])
    topo = vids[:max(10, len(vids) // 4)]
    durs = sorted(x["d"] for x in topo)
    # peso por duração (faixas de 10 s)
    faixas = {}
    for x in topo:
        b = int(x["d"] // 10) * 10
        faixas[b] = faixas.get(b, 0) + 1
    # palavras de abertura do título que aparecem mais nos vídeos de topo do que no resto
    def aberturas(lista):
        c = {}
        for x in lista:
            toks = _norm(x["t"]).split()
            for g in {" ".join(toks[:1]), " ".join(toks[:2])}:
                if g:
                    c[g] = c.get(g, 0) + 1
        return c
    ct, cr = aberturas(topo), aberturas(vids[len(topo):])
    ganchos = [g for g, n in sorted(ct.items(), key=lambda kv: -kv[1])
               if n >= 3 and n / len(topo) > 1.3 * (cr.get(g, 0) / max(1, len(vids) - len(topo))) and len(g) > 3][:15]
    ref = {"quando": int(time.time()), "n": len(vids), "mediana": durs[len(durs) // 2],
           "p25": durs[len(durs) // 4], "p75": durs[(len(durs) * 3) // 4],
           "faixas": {str(k): v for k, v in sorted(faixas.items())}, "ganchos": ganchos,
           "engajamento_topo": round(sum(x["eng"] for x in topo) / len(topo), 4)}
    with open(_ARQ_YT, "w", encoding="utf-8") as f:
        json.dump(ref, f, ensure_ascii=False, indent=1)
    return ref


def referencia_youtube():
    try:
        with open(_ARQ_YT, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


_GANCHOS = ["voce sabia", "imagina", "ninguem", "nunca", "segredo", "a verdade", "descobri", "percebi", "de repente",
            "foi quando", "ate que", "nao acredito", "o problema", "o maior erro", "por que", "pare de", "cuidado",
            "sabe o que", "eu achava", "eu pensava", "tudo mudou", "a partir daquele", "naquele dia", "eu nao aguentava"]
_EMOCAO = ["amor", "deus", "perdao", "perdoa", "medo", "dor", "vergonha", "famili", "traic", "milagre", "liberta",
           "cura", "curad", "chor", "sofr", "morte", "morr", "vicio", "droga", "depress", "ansied", "raiva", "odio",
           "mae", "pai", "filho", "filha", "casamento", "marido", "esposa", "separa", "divorc", "esperanca", "fe",
           "transform", "mudou", "mudanca", "coragem", "culpa", "sozinh", "abandon", "vitoria", "propósito", "proposito"]
_INICIO_FRACO = ("e", "mas", "entao", "ai", "porque", "que", "ou", "pois", "tipo", "ne", "so")


def trechos_virais(wav, dmin=20.0, dmax=60.0, quantidade=8, recorte=None):
    """Procura, na transcrição por palavra, trechos com cara de corte curto que prende: começa com gancho,
    pensamento completo, emoção, ritmo bom. Nota de 0 a 100 + motivos. Tempos = tempos do arquivo de áudio."""
    cache = os.path.splitext(wav)[0] + "_palavras.json"
    if not os.path.isfile(cache):
        raise RuntimeError("Falta a transcrição do podcast.")
    with open(cache, encoding="utf-8") as f:
        palavras = json.load(f)
    if not transcricao_completa(palavras, wav, recorte):
        raise RuntimeError("Falta a transcrição completa do podcast (a guardada cobre só um pedaço).")
    if recorte:  # só o que a sequência usa
        palavras = [p for p in palavras if float(recorte[0]) <= p["s"] <= float(recorte[1])]
    frases, atual = [], []
    for p in palavras:
        if atual and p["s"] - atual[-1]["e"] > 0.9:
            frases.append(atual)
            atual = []
        atual.append(p)
        if p["w"][-1:] in ".?!" and len(atual) >= 3:
            frases.append(atual)
            atual = []
    if atual:
        frases.append(atual)
    norm_f = [_norm(" ".join(x["w"] for x in fr)) for fr in frases]
    ref_yt = referencia_youtube()
    cands = []
    n = len(frases)
    for i in range(n):
        ini = frases[i][0]["s"]
        for j in range(i, n):
            fim = frases[j][-1]["e"]
            dur = fim - ini
            if dur > dmax:
                break
            if dur < dmin:
                continue
            ws = [w for fr in frases[i:j + 1] for w in fr]
            txt_n = " ".join(norm_f[i:j + 1])
            motivos, nota = [], 0.0
            prim = norm_f[i]
            if any(g in prim for g in _GANCHOS) or frases[i][-1]["w"].endswith("?"):
                nota += 3.0; motivos.append("começa com gancho")
            if len(frases[i]) <= 12:
                nota += 1.0
            toks = txt_n.split()
            emo = sum(1 for t in toks if any(t.startswith(r) for r in _EMOCAO))
            dens = emo / max(1, len(toks)) * 100
            if emo:
                nota += min(4.0, dens * 0.7); motivos.append("assunto forte/emocional")
            qex = sum(1 for fr in frases[i:j + 1] if fr[-1]["w"][-1:] in "?!")
            if qex:
                nota += min(2.0, qex * 0.6); motivos.append("perguntas/ênfase")
            taxa = len(ws) / max(1.0, dur)
            if 2.2 <= taxa <= 3.6:
                nota += 1.0; motivos.append("ritmo bom")
            elif taxa < 1.6:
                nota -= 1.5
            pausas = sum(1 for a, b in zip(ws, ws[1:]) if b["s"] - a["e"] > 1.5)
            nota -= min(3.0, pausas * 1.0)
            if frases[j][-1]["w"][-1:] in ".!?":
                nota += 1.0; motivos.append("termina fechando a ideia")
            if toks and toks[0] in _INICIO_FRACO:
                nota -= 1.5
            centro = (dmin + dmax) / 2
            nota += 1.0 - abs(dur - centro) / max(1.0, (dmax - dmin) / 2)
            if ref_yt:
                if ref_yt["p25"] <= dur <= ref_yt["p75"]:
                    nota += 1.5; motivos.append("duração igual à dos Shorts que bombaram")
                if any(prim.startswith(g) for g in ref_yt.get("ganchos", [])):
                    nota += 1.0; motivos.append("abertura parecida com Shorts de sucesso")
            cands.append((nota, ini, fim, i, j, motivos))
    cands.sort(key=lambda c: -c[0])
    escolhidos = []
    for c in cands:
        if all(c[2] <= e[1] or c[1] >= e[2] for e in escolhidos):
            escolhidos.append(c)
        if len(escolhidos) >= int(quantidade):
            break
    saida = []
    for nota, ini, fim, i, j, motivos in escolhidos:
        txt = " ".join(w["w"] for fr in frases[i:j + 1] for w in fr)
        vistos = []
        for mt in motivos:
            if mt not in vistos:
                vistos.append(mt)
        saida.append({"ini": round(ini, 2), "fim": round(fim, 2), "nota": int(max(1, min(99, round(nota / 12.0 * 100)))),
                      "motivos": vistos, "texto": (txt[:200] + "...") if len(txt) > 200 else txt})
    saida.sort(key=lambda x: -x["nota"])
    return {"trechos": saida, "referenciaYoutube": bool(ref_yt)}


# --------------------------------------------------------------------- HTTP


# ------------------------------------------------------------- V2: ritmo dos cortes

def limitar_planos(trechos, geral, maximo, minimo=2.0):
    """Plano que passa da duração máxima ganha uma passagem pela câmera geral (como um plano de reação).
    Ex.: máximo 10 s e uma fala de 25 s na câmera da pessoa -> 10 s nela, ~3 s na geral, 10 s nela..."""
    if not maximo or maximo <= 0 or not geral:
        return trechos
    ins = max(1.0, min(3.0, maximo / 3.0, minimo * 1.5))
    out = []
    for k, t in enumerate(trechos):
        cam = t.get("camera") or geral
        ini, fim = float(t["ini"]), float(t["fim"])
        if fim - ini <= maximo:
            out.append(t)
            continue
        outra = geral
        if cam == geral:  # plano longo na geral: passa pela câmera de quem falou por último (ou fala a seguir)
            viz = [x.get("camera") for x in trechos[k - 1::-1] if k] + [x.get("camera") for x in trechos[k + 1:]]
            outra = next((c for c in viz if c and c != geral), None)
            if not outra:
                out.append(t)
                continue
        x = ini
        while fim - x > maximo:
            a = x + maximo
            b = a + ins
            if fim - b < minimo:  # sobraria um pedaço curto demais: puxa a passagem pela geral para trás
                a = fim - minimo - ins
                b = a + ins
                if a - x < minimo:
                    break
            out.append(dict(t, ini=x, fim=a))
            out.append(dict(t, ini=a, fim=b, camera=outra))
            x = b
        out.append(dict(t, ini=x, fim=fim))
    return out


# ------------------------------------------------------------- V2: dicionário das legendas

def aplicar_dicionario(texto, pares):
    """pares: [[errado, certo], ...]. Troca palavras/expressões inteiras, sem diferenciar maiúsculas."""
    for par in pares or []:
        try:
            de, para = str(par[0]).strip(), str(par[1]).strip()
        except Exception:
            continue
        if not de:
            continue
        texto = re.sub(r"(?<!\w)" + re.escape(de) + r"(?!\w)", para, texto, flags=re.IGNORECASE)
    return re.sub(r"\s{2,}", " ", texto).strip()


# ------------------------------------------------------------- V2: capítulos do YouTube

_VAZIAS = set("""a o as os um uma uns umas de do da dos das em no na nos nas por pelo pela pelos pelas para pra pro com sem
e ou mas que se como quando onde porque porquê então entao já ja não nao sim é e era foi ser estar está esta estava tem ter
tinha há ha isso isto aquilo esse essa este esta aquele aquela eles elas ele ela eu tu você voce vocês voces nós nos me te
lhe meu minha seu sua nosso nossa dele dela muito muita mais menos bem tudo todo toda todos todas aqui ali lá la aí ai
assim também tambem só so ao aos à às até ate sobre entre depois antes ainda vai vou vamos tá ta né ne gente coisa coisas
porque pois daí dai então tipo cara hoje dia dias vez vezes fazer faz fez sabe sei saber quer querer pode poder vai ir
""".split())


def _frases_das_palavras(palavras, pausa=0.7):
    frases, atual = [], []
    for p in palavras:
        if atual and (p["s"] - atual[-1]["e"] > pausa):
            frases.append(atual)
            atual = []
        atual.append(p)
        if re.search(r"[.!?]$", p["w"]):
            frases.append(atual)
            atual = []
    if atual:
        frases.append(atual)
    return frases


def capitulos(wav, recorte=None, minimo=60.0):
    """Divide o podcast em capítulos por mudança de assunto (sentido das frases) e dá um título curto a cada um.
    Devolve {"capitulos": [{"ini", "titulo", "texto"}]} em tempo do arquivo de áudio."""
    import numpy as np
    cache = os.path.splitext(wav)[0] + "_palavras.json"
    if not os.path.isfile(cache):
        raise RuntimeError("Falta a transcrição do podcast.")
    with open(cache, encoding="utf-8") as f:
        palavras = json.load(f)
    rec = _recorte_ok(recorte, palavras[-1]["e"] if palavras else 0)
    if rec:
        palavras = [p for p in palavras if rec[0] <= p["s"] < rec[1]]
    frases = _frases_das_palavras(palavras)
    if len(frases) < 8:
        raise RuntimeError("Fala curta demais para dividir em capítulos.")
    ini_total, fim_total = frases[0][0]["s"], frases[-1][-1]["e"]
    dur = fim_total - ini_total
    textos = [" ".join(x["w"] for x in fr) for fr in frases]
    t_fr = [fr[0]["s"] for fr in frases]
    # quanto o assunto muda em cada frase: compara as frases de antes com as de depois
    cortes_cand = []
    try:
        from fastembed import TextEmbedding
        if _EMB["modelo"] is None:
            _EMB["modelo"] = TextEmbedding("sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
                                           cache_dir=os.path.join(_RAIZ, "modelos"))
        vet = np.array(list(_EMB["modelo"].embed(textos)))
        vet = vet / (np.linalg.norm(vet, axis=1, keepdims=True) + 1e-9)
        jan = 6
        for i in range(jan, len(frases) - jan):
            a = vet[i - jan:i].mean(axis=0)
            b = vet[i:i + jan].mean(axis=0)
            sim = float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9))
            pausa = frases[i][0]["s"] - frases[i - 1][-1]["e"]
            cortes_cand.append((1.0 - sim + min(0.15, pausa * 0.05), i))
    except Exception as e:
        print("[podcast-pro] capítulos sem sentido (fastembed):", e)
        for i in range(1, len(frases)):  # sem o modelo: usa as pausas mais longas
            cortes_cand.append((frases[i][0]["s"] - frases[i - 1][-1]["e"], i))
    alvo = max(1, min(15, int(round(dur / 240.0))))  # ~1 capítulo a cada 4 min
    escolhidos = []
    for nota, i in sorted(cortes_cand, reverse=True):
        t = t_fr[i]
        if t - ini_total < minimo or fim_total - t < minimo:
            continue
        if any(abs(t - t_fr[j]) < minimo for j in escolhidos):
            continue
        escolhidos.append(i)
        if len(escolhidos) >= alvo:
            break
    limites = [0] + sorted(escolhidos) + [len(frases)]
    grupos = [" ".join(textos[limites[k]:limites[k + 1]]) for k in range(len(limites) - 1)]

    def termos(tx):
        return [w for w in re.findall(r"[a-záàâãéêíóôõúç]{4,}", tx.lower()) if w not in _VAZIAS]
    from collections import Counter
    cont = [Counter(termos(g)) for g in grupos]
    df = Counter(w for c in cont for w in c)
    caps = []
    for k, c in enumerate(cont):
        pont = {w: n * (1.0 + np.log((1 + len(cont)) / (1 + df[w]))) for w, n in c.items()}
        top = [w for w, _ in sorted(pont.items(), key=lambda x: -x[1])[:2]]
        titulo = (" e ".join(top) if top else "Parte %d" % (k + 1)).capitalize()
        if k == 0:
            titulo = "Introdução" + (": " + top[0] if top else "")
        ini = t_fr[limites[k]] if k else ini_total
        caps.append({"ini": round(ini, 2), "titulo": titulo, "texto": grupos[k][:160]})
    return {"capitulos": caps, "duracao": dur}


# ---------------------------------------------------------------- limpar áudio (motor instalado à parte, por botão)
LIMPEZA_PORTA = int(os.environ.get("LIMPA_PORTA", 8767))
_LIMPEZA_CFG = os.path.join(_RAIZ, "limpeza.json")  # onde foi instalado e se usa a placa de vídeo
_LIMPEZA_TRAVA = threading.Lock()
_LIMPEZA_INST = {"rodando": False, "fase": "", "erro": "", "proc": None, "cancelar": False, "inicio": 0, "pasta": ""}


def _limpeza_cfg():
    try:
        with open(_LIMPEZA_CFG, encoding="utf-8") as f:
            cfg = json.load(f)
        return cfg if os.path.isfile(os.path.join(cfg["pasta"], "motor.py")) else None
    except (OSError, ValueError, KeyError):
        return None


def _limpeza_chamar(rota, corpo=None, espera=2):
    """Fala com o motor. None = desligado."""
    import urllib.request
    try:
        dados = None if corpo is None else json.dumps(corpo).encode()
        with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%d%s" % (LIMPEZA_PORTA, rota), dados), timeout=espera) as r:
            return json.loads(r.read())
    except (OSError, ValueError):
        return None


def limpeza_placa():
    """Placa NVIDIA deste computador, ou None. As outras marcas não rodam estes modelos."""
    try:
        linha = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
                               capture_output=True, text=True, timeout=15).stdout.strip().splitlines()[0]
        nome, mem, driver = [x.strip() for x in linha.split(",")]
        return {"nome": nome, "gb": round(float(mem) / 1024), "driver": driver, "driver_ok": float(driver.split(".")[0]) >= 528}
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def _limpeza_discos():
    import ctypes, shutil
    lista = []
    for letra in "CDEFGHIJKLMNOPQRSTUVWXYZ":
        if ctypes.windll.kernel32.GetDriveTypeW(letra + ":\\") == 3:  # só disco fixo: rede e pendrive não servem
            try:
                lista.append({"letra": letra, "livre": round(shutil.disk_usage(letra + ":\\").free / 1e9)})
            except OSError:
                pass
    return sorted(lista, key=lambda d: -d["livre"])


def _limpeza_baixado(pasta):
    """GB dos arquivos em download, para a pessoa ver que não travou."""
    total = 0
    for sub in ("temp", "modelos"):
        for raiz, _, nomes in os.walk(os.path.join(pasta, sub)):
            for n in nomes:
                try:
                    total += os.path.getsize(os.path.join(raiz, n))
                except OSError:
                    pass  # o pip apaga os temporários enquanto lemos
    return round(total / 1e9, 1)


def limpeza_estado():
    cfg = _limpeza_cfg()
    i = _LIMPEZA_INST
    r = {"instalado": bool(cfg), "ligado": bool(cfg) and _limpeza_chamar("/estado", espera=1) is not None, "porta": LIMPEZA_PORTA,
         "processador": bool(cfg and cfg.get("cpu")),
         "instalacao": {"rodando": i["rodando"], "fase": i["fase"], "erro": i["erro"], "segundos": round(_time_limpeza() - i["inicio"]) if i["rodando"] else 0,
                        "gb": _limpeza_baixado(i["pasta"]) if i["rodando"] else 0}}
    if not r["ligado"] and not i["rodando"]:
        r.update(placa=limpeza_placa(), discos=_limpeza_discos(), precisa=LIMPEZA_GB)
    return r


LIMPEZA_GB = 14  # espaço livre pedido para instalar (programas, modelos e folga para os arquivos temporários)


def _time_limpeza():
    import time
    return time.time()


def _limpeza_ambiente(pasta, cpu):
    tmp = os.path.join(pasta, "temp")
    os.makedirs(tmp, exist_ok=True)
    return dict(os.environ, TEMP=tmp, TMP=tmp, PYTHONUTF8="1", LIMPA_CPU="1" if cpu else "0", LIMPA_PORTA=str(LIMPEZA_PORTA))


def _limpeza_ligar(cfg):
    if _limpeza_chamar("/estado") is not None:
        return
    pasta = cfg["pasta"]
    pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
    p = subprocess.Popen([pyw, os.path.join(pasta, "motor.py")], cwd=pasta, env=_limpeza_ambiente(pasta, cfg.get("cpu")),
                         creationflags=0x00000008 | 0x00000200, close_fds=True)
    _PROCESSOS.discard(p)  # o "Parar" do painel não pode derrubar o motor: ele tem o próprio
    for _ in range(40):
        if _limpeza_chamar("/estado", espera=1) is not None:
            return
        threading.Event().wait(0.5)
    raise RuntimeError("O motor de limpeza não ligou. Reinicie o computador; se continuar, instale de novo aqui.")


def limpeza_ligar():
    cfg = _limpeza_cfg()
    if not cfg:
        raise RuntimeError("O motor de limpeza ainda não foi instalado.")
    with _LIMPEZA_TRAVA:
        _limpeza_ligar(cfg)


def _limpeza_rodar(args, pasta, cpu, registro):
    i = _LIMPEZA_INST
    if i["cancelar"]:
        raise RuntimeError("Instalação cancelada.")
    p = subprocess.Popen(args, cwd=pasta, env=_limpeza_ambiente(pasta, cpu), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    _PROCESSOS.discard(p)
    i["proc"] = p
    saida = p.communicate()[0].decode("utf-8", "replace")
    registro.write("\n> " + " ".join(args) + "\n" + saida)
    registro.flush()
    if i["cancelar"]:
        raise RuntimeError("Instalação cancelada.")
    if p.returncode:
        fim = [x for x in saida.strip().splitlines() if x.strip()][-1:]
        raise RuntimeError((fim[0][:250] if fim else "falhou") + "\nDetalhes em " + registro.name)
    return saida


def _limpeza_instalar(pasta, placa):
    """Cada passo pode ser repetido: se cair a internet, instalar de novo aproveita os modelos já baixados."""
    import hashlib, shutil
    i = _LIMPEZA_INST
    try:
        os.makedirs(pasta, exist_ok=True)
        py = os.path.join(os.path.dirname(sys.executable), "python.exe")
        cpu = not (placa and placa["driver_ok"] and placa["gb"] >= 4)
        # GTX 900/1000 ficaram de fora da versão cu128; as RTX 50 só funcionam nela
        antiga = bool(placa) and re.search(r"GTX (9|10)\d\d|\bMX\d|Quadro [KMP]|TITAN X", placa["nome"], re.I)
        sabor = "cpu" if cpu else "cu126" if antiga else "cu128"
        _limpeza_chamar("/sair", {})
        with open(os.path.join(pasta, "instalacao.log"), "a", encoding="utf-8") as reg:
            reg.write("\n==== placa: %s, versão: %s\n" % (placa, sabor))
            i["fase"] = "1 de 4: baixando os programas (a parte maior)"
            libs = os.path.join(pasta, "libs")
            shutil.rmtree(libs, ignore_errors=True)  # sobra de instalação interrompida
            _limpeza_rodar([py, "-m", "pip", "install", "--no-cache-dir", "--disable-pip-version-check", "--no-warn-script-location",
                            "--only-binary", ":all:", "--target", libs, "--extra-index-url", "https://download.pytorch.org/whl/" + sabor,
                            "torch==2.11.0+" + sabor, "torchvision==0.26.0+" + sabor, "audio-separator[cpu]==0.49.2"], pasta, cpu, reg)
            i["fase"] = "2 de 4: baixando o motor"
            info = json.loads(_baixar("versao.json").decode("utf-8"))
            dados = _baixar("limpa_motor.py")
            if hashlib.sha256(dados).hexdigest() != info["arquivos"].get("limpa_motor.py"):
                raise RuntimeError("O motor veio corrompido. Tente de novo.")
            motor = os.path.join(pasta, "motor.py")
            with open(motor + ".novo", "wb") as f:
                f.write(dados)
            i["fase"] = "3 de 4: baixando os modelos (cerca de 1 GB)"
            _limpeza_rodar([py, motor + ".novo", "--baixar"], pasta, cpu, reg)
            _limpeza_rodar([py, motor + ".novo", "--separador", "--download_model_only", "-m", "denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt",
                            "--model_file_dir", os.path.join(pasta, "modelos")], pasta, cpu, reg)
            i["fase"] = "4 de 4: conferindo neste computador"
            saida = _limpeza_rodar([py, motor + ".novo", "--conferir"], pasta, cpu, reg)
            cpu = "APARELHO=placa" not in saida
            os.replace(motor + ".novo", motor)
        with open(_LIMPEZA_CFG, "w", encoding="utf-8") as f:
            json.dump({"pasta": pasta, "cpu": cpu}, f)
        limpeza_ligar()
    except Exception as e:
        i["erro"] = str(e)
    finally:
        i.update(rodando=False, proc=None)


def limpeza_instalar(letra):
    with _LIMPEZA_TRAVA:
        if _LIMPEZA_INST["rodando"]:
            return
        disco = next((d for d in _limpeza_discos() if d["letra"] == letra), None)
        if not disco:
            raise RuntimeError("Escolha um disco deste computador.")
        if disco["livre"] < LIMPEZA_GB:
            raise RuntimeError("O disco %s: tem só %d GB livres. São necessários %d GB." % (letra, disco["livre"], LIMPEZA_GB))
        pasta = letra + ":\\PODCAST_PRO_LIMPEZA"
        _LIMPEZA_INST.update(rodando=True, pasta=pasta, fase="Começando", erro="", cancelar=False, inicio=_time_limpeza())
    threading.Thread(target=_limpeza_instalar, args=(pasta, limpeza_placa()), daemon=True).start()


def limpeza_cancelar():
    _LIMPEZA_INST["cancelar"] = True
    p = _LIMPEZA_INST["proc"]
    if p and p.poll() is None:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True)


class Handler(BaseHTTPRequestHandler):
    def _cabecalhos(self, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.end_headers()

    def _responder(self, dados, status=200):
        self._cabecalhos(status)
        self.wfile.write(json.dumps(dados, ensure_ascii=False).encode("utf-8"))

    def do_OPTIONS(self):
        self._cabecalhos(204)

    def do_GET(self):
        if self.path == "/ping":
            self._responder({"ok": True, "versao": VERSAO})
        elif self.path == "/icone/conta_gotas.png":
            dados = _png_conta_gotas(32)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(dados)))
            self.end_headers()
            self.wfile.write(dados)
        elif self.path.startswith("/painel/img/"):
            nome = os.path.basename(self.path.split("?")[0])
            arq = os.path.join(_RAIZ, "painel", "img", nome)
            if re.fullmatch(r"[A-Za-z0-9_-]+\.(png|jpg|gif)", nome) and os.path.isfile(arq):
                dados = open(arq, "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "image/" + ("jpeg" if nome.endswith("jpg") else nome.rsplit(".", 1)[1]))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Content-Length", str(len(dados)))
                self.end_headers()
                self.wfile.write(dados)
            else:
                self._responder({"erro": "imagem não encontrada"}, 404)
        elif self.path == "/estilos":
            usuario = estilos_usuario()
            try:  # miniaturas antigas podiam sair em branco: refaz uma vez a cada versão
                marca = os.path.join(_RAIZ, "painel", "img", "miniaturas_v.txt")
                if not (os.path.isfile(marca) and open(marca, encoding="utf-8").read().strip() == VERSAO):
                    for n_, d_ in usuario.items():
                        renderizar_previa(d_, "Seu texto aparece aqui", os.path.join(_RAIZ, "painel", "img", re.sub(r"\s+", "_", n_) + ".png"))
                    os.makedirs(os.path.dirname(marca), exist_ok=True)
                    open(marca, "w", encoding="utf-8").write(VERSAO)
            except Exception:
                pass
            todos = [{"nome": n, "def": _limpar_def({"linhas": l}), "usuario": False} for n, l in ESTILOS_OVERLAY.items()]
            todos += [{"nome": n, "def": d, "usuario": True} for n, d in usuario.items()]
            self._responder({"estilos": todos})
        elif self.path.startswith("/fonte/img"):
            import urllib.parse
            try:
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                arq = imagem_fonte(q.get("id", [""])[0])
                dados = open(arq, "rb").read()
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Content-Length", str(len(dados)))
                self.end_headers()
                self.wfile.write(dados)
            except Exception as e:
                self._responder({"erro": str(e)}, 404)
        elif self.path == "/estilos/fontes":
            self._responder({"fontes": listar_fontes()})
        elif self.path == "/ecad/pasta":  # a pasta da equipe, so onde ela existe
            p = r"A:\AVID_GLOOKAST\14_TERAPIA_DO_AMOR\PR DANILO\ECADs"
            self._responder({"pasta": p if os.path.isdir(p) else ""})
        elif self.path == "/limpeza/estado":
            self._responder(limpeza_estado())
        elif self.path == "/atualizacao/verificar":
            self._responder(verificar_atualizacao())
        elif self.path.startswith("/painel/pacote"):
            try:
                pasta = os.path.join(_RAIZ, "painel")
                html = open(os.path.join(pasta, "index.html"), encoding="utf-8").read()
                js = open(os.path.join(pasta, "main.js"), encoding="utf-8").read()
                import re as _re
                css = "\n".join(_re.findall(r"<style[^>]*>(.*?)</style>", html, _re.S))
                m = _re.search(r"<body[^>]*>(.*)</body>", html, _re.S)
                corpo = _re.sub(r"<script[^>]*src=[^>]*>\s*</script>", "", m.group(1) if m else "")
                self._responder({"ok": True, "versao": VERSAO, "css": css, "corpo": corpo, "js": js})
            except Exception as e:
                self._responder({"erro": "pacote do painel indisponível: " + str(e)}, 500)
        else:
            self._responder({"erro": "rota não encontrada"}, 404)

    def do_POST(self):
        try:
            tamanho = int(self.headers.get("Content-Length", 0))
            corpo = json.loads(self.rfile.read(tamanho) or b"{}")
            caminho = corpo.get("path", "")
            if self.path == "/parar":
                return self._responder({"ok": True, "encerrados": parar_tudo()})
            if self.path in ("/limpeza/instalar", "/limpeza/cancelar", "/limpeza/ligar"):
                try:
                    if self.path == "/limpeza/instalar":
                        limpeza_instalar(str(corpo.get("disco") or ""))
                    elif self.path == "/limpeza/cancelar":
                        limpeza_cancelar()
                    else:
                        limpeza_ligar()
                    return self._responder({"ok": True})
                except RuntimeError as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/ecad/salvar":
                destino = (corpo.get("caminho") or "").strip()
                if not os.path.isabs(destino):
                    return self._responder({"erro": "Pasta inválida: " + destino}, 400)
                if not destino.lower().endswith(".txt"):
                    destino += ".txt"
                os.makedirs(os.path.dirname(destino), exist_ok=True)
                with open(destino, "w", encoding="utf-8", newline="") as f:
                    f.write(corpo.get("texto", ""))
                os.startfile(destino)
                return self._responder({"ok": True, "caminho": destino})
            if self.path == "/pessoas_cameras":
                return self._responder(pessoas_das_cameras(corpo.get("cameras") or {}))
            if self.path == "/ecad/planilha":
                try:
                    res = planilha_ecad((corpo.get("caminho") or "").strip(), (corpo.get("programa") or "").strip(),
                                        (corpo.get("data") or "").strip(), corpo.get("trilhas") or [],
                                        str(corpo.get("horario") or ""))
                except ValueError as e:
                    return self._responder({"erro": str(e)}, 400)
                os.startfile(res["caminho"])
                return self._responder(res)
            if self.path == "/atualizacao/aplicar":
                res = aplicar_atualizacao()
                self._responder(res)
                if res.get("ok") and res.get("disponivel"):
                    import threading
                    threading.Timer(0.8, _reiniciar_servidor).start()
                return
            if self.path == "/youtube/atualizar":
                try:
                    chave = (corpo.get("chave") or "").strip()
                    arq_chave = os.path.join(_AQUI, "youtube_chave.txt")
                    if chave:
                        with open(arq_chave, "w", encoding="utf-8") as f:
                            f.write(chave)
                    elif os.path.isfile(arq_chave):
                        with open(arq_chave, encoding="utf-8") as f:
                            chave = f.read().strip()
                    if not chave:
                        return self._responder({"erro": "Cole a chave do YouTube primeiro."}, 400)
                    return self._responder({"ok": True, "ref": atualizar_referencia_youtube(chave)})
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/youtube/estado":
                return self._responder({"ref": referencia_youtube(),
                                        "chave": os.path.isfile(os.path.join(_AQUI, "youtube_chave.txt"))})
            if self.path == "/legendas_overlay":
                import time
                pasta_ov = os.path.join(_RAIZ, "cache", "overlays")
                nome_ov = "overlay_%s_%d.mov" % (re.sub(r"\W", "", corpo.get("estilo", "x")), int(time.time()))
                blocos = [(float(b["a"]), float(b["b"]), str(b["texto"]), b.get("t")) for b in corpo["blocos"]]
                return self._responder(gerar_overlay(blocos, corpo.get("estilo"), corpo.get("w", 1920),
                                                     corpo.get("h", 1080), corpo.get("fps", 30),
                                                     os.path.join(pasta_ov, nome_ov),
                                                     bool(corpo.get("separado", False)), corpo.get("destaque")))

            if self.path == "/criativo/previa":
                try:
                    criativo_previa(corpo.get("def") or {}, os.path.join(_RAIZ, "painel", "img", "prev_criativo.png"),
                                    corpo.get("formato") == "v")
                    return self._responder({"ok": True})
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/criativo/gerar":
                import time
                nome = "criativo_%d.mov" % int(time.time())
                return self._responder(criativo_gerar(corpo.get("def") or {}, corpo.get("w", 1920), corpo.get("h", 1080),
                                                      corpo.get("fps", 30), corpo.get("dur", 5),
                                                      os.path.join(_RAIZ, "cache", "criativos", nome)))
            if self.path == "/criativo/apagar":
                return self._responder(apagar_criativos(corpo.get("nomes")))
            if self.path == "/texto_trecho":
                return self._responder(texto_do_trecho(
                    caminho, float(corpo.get("inicio", 0)), float(corpo.get("fim", 60)),
                    corpo.get("model", "small"), corpo.get("device", "cpu"), corpo.get("language", "pt")))

            if self.path == "/avaliar_audios":
                cams = corpo.get("cameras") or {}
                for o in list(cams.values()) + [f["path"] for f in corpo.get("faixas", [])]:
                    if not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo não encontrado: {o}"}, 400)
                return self._responder(avaliar_audios(corpo.get("faixas", []), cams, corpo.get("pessoas", []), corpo.get("recorte")))

            if self.path == "/estilo/salvar":
                try:
                    return self._responder(salvar_estilo(corpo.get("nome", ""), corpo.get("def") or {}))
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/estilo/excluir":
                return self._responder(excluir_estilo(corpo.get("nome", "")))
            if self.path == "/cor_tela":
                try:
                    modo = corpo.get("modo")
                    if modo == "inicio":
                        _cursor_conta_gotas(True)
                        return self._responder({"ok": True})
                    if modo == "fim":
                        _cursor_conta_gotas(False)
                        return self._responder({"ok": True})
                    return self._responder(cor_da_tela())
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/estilo/previa":
                try:
                    vert = corpo.get("formato") == "v"
                    caixas = renderizar_previa(corpo.get("def") or {}, corpo.get("texto") or "Seu texto aparece aqui",
                                      os.path.join(_RAIZ, "painel", "img", "prev_editor.png"),
                                      W=720 if vert else 1280, H=1280 if vert else 720, recorte=None,
                                      guias=bool(corpo.get("guias")), destaque=[int(x) for x in (corpo.get("destaque") or [])])
                    return self._responder({"ok": True, "caixas": caixas})
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/legenda/limpar_disco":
                return self._responder(limpar_overlays(corpo.get("emUso", [])))
            if self.path == "/legenda/info_lote":
                reg = _registro_overlay()
                return self._responder({"infos": [reg.get(os.path.basename(str(n))) for n in corpo.get("nomes", [])]})
            if self.path == "/legenda/info":
                info = _registro_overlay().get(os.path.basename(str(corpo.get("nome", ""))))
                return self._responder(info or {"erro": "Não achei o texto dessa legenda. Só dá para editar legendas Criativo feitas por esta versão."}, 200 if info else 404)
            if self.path == "/modelo/preparar":
                try:
                    return self._responder(preparar_modelo_projeto(corpo.get("modelo", ""), corpo.get("linhas", [])))
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/previa_estilos":
                pasta = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "mogrts"))
                os.makedirs(pasta, exist_ok=True)
                dur = float(corpo.get("duracao", 3.0))
                saida = []
                for nome in ESTILOS:
                    base = os.path.join(pasta_templates(), ESTILOS[nome])
                    if not os.path.isfile(base):
                        continue
                    destino = os.path.join(pasta, "previa_" + nome + ".mogrt")
                    gerar_mogrt(base, "Aprendendo sobre o Amor Inteligente", destino, nome="AutoCut " + nome,
                                enxuto=True, duracao=dur, tempos=None, limpar_extras=False)
                    saida.append({"estilo": nome, "arquivo": destino})
                if not saida:
                    return self._responder({"erro": "Não achei os templates de legenda do Premiere."}, 400)
                return self._responder({"previas": saida})
            if self.path == "/reiniciar":
                self._responder({"ok": True})
                import threading
                threading.Timer(0.6, _reiniciar_servidor).start()
                return
            if self.path == "/listar_mogrts":
                return self._responder({"templates": listar_mogrts()})
            if not os.path.isfile(caminho):
                return self._responder({"erro": f"arquivo não encontrado: {caminho}"}, 400)

            if self.path == "/silences":
                silencios, total = detectar_silencios(
                    caminho,
                    float(corpo.get("noiseDb", -30)),
                    float(corpo.get("minSilence", 0.4)),
                )
                manter = trechos_a_manter(silencios, total, float(corpo.get("padding", 0.1)))
                return self._responder({
                    "duration": total,
                    "silences": silencios,
                    "keep": manter,
                })

            if self.path == "/transcribe":
                existente = os.path.splitext(caminho)[0] + ".srt"
                if corpo.get("reuse") and os.path.isfile(existente):
                    return self._responder({
                        "srt": existente, "segments": len(ler_srt(existente)), "reused": True})
                srt, n = transcrever(
                    caminho,
                    corpo.get("model", "small"),
                    corpo.get("device", "cpu"),
                    corpo.get("language", "pt"),
                )
                return self._responder({"srt": srt, "segments": n})

            if self.path == "/remap":
                srt = os.path.splitext(caminho)[0] + ".srt"
                if not os.path.isfile(srt):
                    return self._responder(
                        {"erro": "Não achei o .srt deste vídeo. Gere as legendas primeiro."}, 400)
                descartadas = []
                falas = reposicionar_falas(ler_srt(srt), corpo.get("segments", []), descartadas)
                sufixo = re.sub(r"[^A-Za-z0-9_-]", "", str(corpo.get("suffix", ""))) or "cortado"
                destino = os.path.splitext(caminho)[0] + "_" + sufixo + ".srt"
                gravar_srt(destino, falas)
                relatorio = os.path.splitext(caminho)[0] + "_descartadas.txt"
                with open(relatorio, "w", encoding="utf-8") as f:
                    f.write("Legendas que ficaram de fora do arquivo _cortado.srt\n")
                    f.write("(tempos do vídeo ORIGINAL)\n\n")
                    if not descartadas:
                        f.write("Nenhuma.\n")
                    for ini, fim, texto, motivo in descartadas:
                        f.write(f"{formatar_tempo_srt(ini)} --> {formatar_tempo_srt(fim)}\n")
                        f.write(f"Motivo: {motivo}\n{texto}\n\n")
                return self._responder({"srt": destino, "segments": len(falas),
                                        "descartadas": len(descartadas)})

            if self.path == "/equalizar":
                import time
                saida = os.path.join(_RAIZ, "cache", "equalizado", "eq_%d.wav" % int(time.time()))
                return self._responder(equalizar_audio(
                    caminho, saida, canais=corpo.get("canais"), canal=corpo.get("canal"),
                    trechos=corpo.get("trechos"), recorte=corpo.get("recorte"),
                    alvo_db=float(corpo.get("alvoDb", -20.0))))

            if self.path == "/vozes":
                cams = corpo.get("cameras") or {}
                for o in cams.values():
                    if not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo não encontrado: {o}"}, 400)
                pessoas = corpo.get("pessoas") or []
                res = vozes_na_trilha(caminho, max(1, int(corpo.get("n") or len(pessoas) or 2)),
                                      canal=corpo.get("canal"), recorte=corpo.get("recorte"))
                lig = ligar_vozes_as_pessoas(res, caminho, pessoas, cams, corpo.get("recorte"))
                return self._responder({"trechos": res["trechos"], "tempo": res["tempo"],
                                        "mapa": {str(k): v for k, v in lig["mapa"].items()},
                                        "confiavel": lig["confiavel"],
                                        "amostras": {str(k): v for k, v in lig["amostras"].items()},
                                        "margem": lig.get("margem"), "kSugerido": res.get("kSugerido")})

            if self.path == "/speakers":
                trechos, tempo, _, _ = quem_fala(
                    corpo["pessoas"], caminho,
                    float(corpo.get("janela", 0.1)),
                    float(corpo.get("margemDb", 6.0)),
                    float(corpo.get("acimaRuidoDb", 12.0)),
                    float(corpo.get("duracaoMinima", 2.0)),
                )
                return self._responder({"trechos": trechos, "tempo": tempo})

            if self.path == "/legendas_podcast":
                return self._responder(legendas_podcast(
                    caminho, corpo["pessoas"], corpo.get("model", "small"),
                    corpo.get("device", "cpu"), corpo.get("language", "pt"),
                    bool(corpo.get("reuse", True))))

            if self.path == "/palavras_trecho":
                cache, n, de_cache = palavras_do_trecho(
                    caminho, float(corpo.get("inicio", 0)), float(corpo.get("fim", 60)),
                    corpo.get("model", "small"), corpo.get("device", "cpu"), corpo.get("language", "pt"))
                return self._responder({"cache": cache, "palavras": n, "reaproveitou": de_cache})

            if self.path == "/legendas_estilizadas":
                pasta = corpo.get("pastaSaida") or os.path.join(
                    os.path.dirname(os.path.abspath(__file__)), "..", "mogrts")
                return self._responder({"legendas": legendas_estilizadas(
                    caminho, float(corpo.get("inicio", 0)), float(corpo.get("fim", 1e9)),
                    corpo.get("modo", "curtas"), corpo.get("estilo", "aleatorio"),
                    os.path.normpath(pasta), bool(corpo.get("enxuto", False)),
                    corpo.get("semente", 1), corpo.get("cache"), corpo.get("prefixo", ""),
                    dicionario=corpo.get("dicionario"))})

            if self.path == "/virais":
                try:
                    return self._responder(trechos_virais(caminho, float(corpo.get("min", 20)), float(corpo.get("max", 60)), int(corpo.get("quantidade", 8)), corpo.get("recorte")))
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/capitulos":
                try:
                    return self._responder(capitulos(caminho, corpo.get("recorte")))
                except Exception as e:
                    return self._responder({"erro": str(e)}, 400)
            if self.path == "/cortes_cena":
                return self._responder(cortes_de_cena(corpo["path"], corpo["ini"], corpo["fim"]))
            if self.path == "/crops_vertical":
                for nome_c, o in corpo["cameras"].items():
                    if not isinstance(o, str) or not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo da câmera {nome_c} não encontrado: {o!r}"}, 400)
                return self._responder(crops_vertical(corpo["cameras"], corpo.get("geral", "V1"), corpo["pecas"],
                                                      corpo.get("seguir", "parado")))
            if self.path == "/plano_vertical":
                for o in corpo["cameras"].values():
                    if not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo não encontrado: {o}"}, 400)
                return self._responder(plano_vertical(
                    caminho, corpo["cameras"], corpo["pessoas"], corpo.get("geral", "V1"),
                    float(corpo.get("inicio", 0)), float(corpo.get("fim", 60)),
                    float(corpo.get("duracaoMinima", 2.0))))

            if self.path == "/plano_podcast":
                for o in corpo["cameras"].values():
                    if not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo não encontrado: {o}"}, 400)
                return self._responder(plano_podcast(
                    caminho, corpo["cameras"], corpo["pessoas"], corpo.get("geral", "V1"),
                    float(corpo.get("minimo", 0.5)), float(corpo.get("respiro", 0.25)),
                    float(corpo.get("duracaoMinima", 2.0)),
                    bool(corpo.get("cortarSilencios", False)), corpo.get("faixas"),
                    corpo.get("apresentadores") or corpo.get("apresentador"), int(corpo.get("prioridade", 0)),
                    corpo.get("trechosProntos"), corpo.get("recorte"), corpo.get("corrigirCamera"),
                    corpo.get("modo", "auto"), corpo.get("duracaoMaxima")))

            if self.path == "/buscar":
                return self._responder(buscar_trechos(
                    caminho, corpo.get("consulta", ""), corpo.get("contexto", "medio")))

            if self.path == "/sincronia_segura":
                return self._responder({"resultados": [{"inicio": v, "blocos": n}
                                                       for v, n in sincronia_segura(caminho, corpo.get("outros", []), corpo.get("canal"))]})

            if self.path == "/sync":
                outros = corpo.get("outros", [])
                for o in outros:
                    if not os.path.isfile(o):
                        return self._responder({"erro": f"arquivo não encontrado: {o}"}, 400)
                res = deslocamentos(caminho, outros)
                return self._responder({"resultados": [
                    {"arquivo": o, "deslocamento": d, "confianca": c}
                    for o, (d, c) in zip(outros, res)]})

            self._responder({"erro": "rota não encontrada"}, 404)
        except Exception as e:  # devolve o erro para o painel mostrar
            import traceback
            traceback.print_exc()  # mostra o erro completo na janela do servidor
            self._responder({"erro": str(e)}, 500)

    def log_message(self, formato, *args):
        print("[podcast-pro]", formato % args)


def _versao_tupla(v):
    try:
        return tuple(int(x) for x in str(v).split("."))
    except Exception:
        return (0,)


def _baixar(nome, url=None):
    import urllib.request, time
    req = urllib.request.Request((url or URL_ATUALIZACAO) + nome + "?t=" + str(int(time.time())), headers={"User-Agent": "podcast-pro"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def dados_trilha(nome, codigo):
    """(título, intérprete, autor, editora) pelo nome do arquivo: Titulo_Interprete_Autor_mm-ss_Editora, com o código em
    qualquer posição. O que não dá para ler com certeza volta vazio. (Confere em 99,5% com o catálogo TrackList.)"""
    base = re.sub(r"( - C[oó]pia)?\.\w{2,4}$", "", nome.strip(), flags=re.I)
    p = [x.strip() for x in base.split("_")]
    p = [x for x in p if x and x != codigo and not re.fullmatch(r"\d\d-\d\d", x)]
    if len(p) not in (3, 4):
        return (p[0] if p else "", "", "", "")
    return tuple(p + [""] * (4 - len(p)))


def planilha_ecad(destino, programa, data, trilhas, horario=""):
    """Planilha de Programação Musical (modelo do ECAD) com uma linha por trilha [{nome, codigo, seg}].
    Música sem código ISRC traz também dados = (título, intérprete, autor, editora), digitados pela pessoa."""
    import datetime, io, zipfile
    from html import escape
    if not os.path.isabs(destino):
        raise ValueError("Pasta inválida: " + destino)
    if not programa:
        raise ValueError("Preencha o nome do programa.")
    try:
        dia = (datetime.datetime.strptime(data, "%d/%m/%Y") - datetime.datetime(1899, 12, 30)).days  # data do Excel
    except ValueError:
        raise ValueError("Preencha a data de exibição no formato dia/mês/ano. Ex.: 05/12/2026")
    if not trilhas:
        raise ValueError("Nenhuma trilha para pôr na planilha.")
    hora = re.fullmatch(r"([01]?\d|2[0-3])[:hH]([0-5]\d)", horario.strip()) if horario.strip() else None
    if horario.strip() and not hora:
        raise ValueError("Escreva o horário de exibição como 12:00, ou deixe vazio.")

    # shortcut: o modelo só é baixado se faltar; se um dia ele mudar, incluir em "destinos" na atualização
    modelo = os.path.join(_RAIZ, "modelos", "ecad_modelo.xlsx")
    if not os.path.isfile(modelo):
        dados = _baixar("ecad_modelo.xlsx")
        os.makedirs(os.path.dirname(modelo), exist_ok=True)
        with open(modelo, "wb") as f:
            f.write(dados)

    txt = lambda col, r, s, v: f'<c r="{col}{r}" s="{s}" t="inlineStr"><is><t>{escape(v, quote=False)}</t></is></c>' if v else f'<c r="{col}{r}" s="{s}"/>'
    num = lambda col, r, s, v, f="": f'<c r="{col}{r}" s="{s}">{f}<v>{v}</v></c>'
    # opcional em cada trilha: "material" (vai na ordem de execução, com uma linha vazia entre um material e outro) e "classe"
    linhas, incompletas, r = [], [], 3  # o cabeçalho do modelo ocupa as linhas 1 a 3
    for i, t in enumerate(trilhas, 1):
        r, seg = r + 1 + (i > 1 and t.get("material") != trilhas[i - 2].get("material")), int(t["seg"])
        titulo, interprete, autor, editora = t.get("dados") or dados_trilha(t["nome"], t["codigo"])
        if not (titulo and interprete and autor and editora):
            incompletas.append(t["nome"])
        linhas.append(f'<row r="{r}" ht="15" customHeight="1">' + txt("A", r, 50, programa) + num("B", r, 51, dia) +
                      (num("C", r, 62, repr((int(hora[1]) * 60 + int(hora[2])) / 1440)) if hora else f'<c r="C{r}" s="62"/>') + f'<c r="D{r}" s="43"/><c r="E{r}" s="37"/><c r="F{r}" s="37"/><c r="G{r}" s="50"/>' +
                      (txt("H", r, 37, t["material"]) if t.get("material") else num("H", r, 37, i)) + txt("I", r, 35, titulo) + txt("J", r, 36, autor) + txt("K", r, 36, interprete) +
                      num("L", r, 37, seg, f"<f>Q{r}*86400</f>") + txt("M", r, 37, t.get("classe") or "BK") + txt("N", r, 36, editora) +
                      txt("O", r, 74, t["codigo"]) + txt("P", r, 164, "GRAVADO") + num("Q", r, 38, repr(seg / 86400)) + "</row>")

    saida = io.BytesIO()
    with zipfile.ZipFile(modelo) as m, zipfile.ZipFile(saida, "w", zipfile.ZIP_DEFLATED) as z:
        for n in m.namelist():
            d = m.read(n)
            if n == "xl/worksheets/sheet1.xml":
                d = d.replace(b"</sheetData>", "".join(linhas).encode("utf-8") + b"</sheetData>")
            z.writestr(n, d)

    # nunca grava por cima: a planilha anterior pode ter sido completada à mão
    base = re.sub(r"\.xlsx$", "", destino, flags=re.I)
    caminho, k = base + ".xlsx", 2
    while os.path.exists(caminho):
        caminho, k = f"{base} ({k}).xlsx", k + 1
    os.makedirs(os.path.dirname(caminho), exist_ok=True)
    with open(caminho, "xb") as f:
        f.write(saida.getvalue())
    return {"ok": True, "caminho": caminho, "linhas": len(linhas), "incompletas": incompletas}


def verificar_atualizacao():
    try:
        info = json.loads(_baixar("versao.json").decode("utf-8"))
    except Exception as e:
        return {"ok": False, "erro": "Não consegui falar com o endereço das atualizações: " + str(e)}
    nova = info.get("versao", "0")
    return {"ok": True, "atual": VERSAO, "nova": nova, "disponivel": _versao_tupla(nova) > _versao_tupla(VERSAO), "notas": info.get("notas", "")}


def aplicar_atualizacao():
    """Baixa os arquivos novos, confere a integridade, guarda cópia dos antigos e troca."""
    import hashlib, shutil
    info = json.loads(_baixar("versao.json").decode("utf-8"))
    if _versao_tupla(info.get("versao", "0")) <= _versao_tupla(VERSAO):
        return {"ok": True, "disponivel": False}
    destinos = {
        "server.py": os.path.abspath(__file__),
        "painel_index.html": os.path.join(_RAIZ, "painel", "index.html"),
        "painel_main.js": os.path.join(_RAIZ, "painel", "main.js"),
    }
    destinos["base_modelos.prproj"] = os.path.join(_RAIZ, "modelos", "base_modelos.prproj")
    limpeza = _limpeza_cfg()  # quem não instalou a limpeza de áudio não recebe o motor
    if limpeza:
        destinos["limpa_motor.py"] = os.path.join(limpeza["pasta"], "motor.py")
    for nome in (info.get("arquivos") or {}):
        if re.fullmatch(r"img_[A-Za-z0-9_-]+\.png", nome):
            destinos[nome] = os.path.join(_RAIZ, "painel", "img", nome[4:])
    novos = {}
    for nome, sha in (info.get("arquivos") or {}).items():
        if nome not in destinos:
            continue
        dados = _baixar(nome)
        if hashlib.sha256(dados).hexdigest().lower() != str(sha).lower():
            return {"ok": False, "erro": "O arquivo " + nome + " veio corrompido. Nada foi alterado. Tente de novo."}
        novos[nome] = dados
    if not novos:
        return {"ok": False, "erro": "O pacote de atualização está vazio."}
    if "server.py" in novos:
        try:
            compile(novos["server.py"].decode("utf-8"), "server.py", "exec")
        except Exception as e:
            return {"ok": False, "erro": "O programa novo tem erro e não foi instalado: " + str(e)}
    pasta_bkp = os.path.join(_RAIZ, "backup")
    os.makedirs(pasta_bkp, exist_ok=True)
    import time as _t
    criticos = ("server.py", "painel_index.html", "painel_main.js")
    trocados, pulados = [], []

    def trocar(nome, dados):
        dest = destinos[nome]
        if os.path.exists(dest):
            shutil.copy2(dest, os.path.join(pasta_bkp, nome + ".bak"))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest + ".novo", "wb") as f:
            f.write(dados)
        ultimo = None
        for _ in range(5):  # o Windows às vezes segura o arquivo por um instante (ex.: imagem aberta no painel)
            try:
                os.replace(dest + ".novo", dest)
                return
            except PermissionError as e:
                ultimo = e
                _t.sleep(0.4)
        try:
            os.remove(dest + ".novo")
        except OSError:
            pass
        raise ultimo

    # primeiro os arquivos secundários (imagens, modelo): se um estiver preso, só é pulado
    for nome, dados in novos.items():
        if nome in criticos:
            continue
        try:
            trocar(nome, dados)
            trocados.append(nome)
        except Exception:
            pulados.append(nome)
    # depois os essenciais: se algum falhar, devolve os que já trocou (nunca fica metade nova, metade velha)
    try:
        for nome in criticos:
            if nome in novos:
                trocar(nome, novos[nome])
                trocados.append(nome)
    except Exception as e:
        for nome in trocados:
            if nome in criticos:
                try:
                    shutil.copy2(os.path.join(pasta_bkp, nome + ".bak"), destinos[nome])
                except Exception:
                    pass
        return {"ok": False, "erro": "Não consegui trocar os arquivos (" + str(e) + "). Nada foi alterado. Feche outros programas que usem a pasta C:\\PODCAST_PRO e tente de novo."}
    if "limpa_motor.py" in trocados:
        _limpeza_chamar("/sair", {})  # liga de novo, já atualizado, quando a aba for usada
    return {"ok": True, "disponivel": True, "nova": info.get("versao")}


def _reiniciar_servidor():
    """Liga o servidor de novo (lê o server.py atualizado), sem precisar fechar nada."""
    try:
        sys.stdout.flush()
    except Exception:
        pass
    if os.name == "nt":
        # no Windows o os.execv não substitui o processo (ele deixa um fantasma segurando a porta):
        # liga um servidor novo separado e encerra este
        try:
            subprocess.Popen([sys.executable, os.path.abspath(__file__)],
                             creationflags=0x00000008 | 0x00000200, close_fds=True)
        except Exception:
            os.execv(sys.executable, [sys.executable, os.path.abspath(__file__)])
        os._exit(0)
    os.execv(sys.executable, [sys.executable, os.path.abspath(__file__)])


def _parar_o_que_esta_rodando():
    """Atalho "Reiniciar servidor": encerra o servidor anterior, conferindo que o processo é mesmo o nosso Python."""
    import ctypes
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.OpenProcess.restype = ctypes.c_void_p
    try:
        with open(ARQ_PID, encoding="ascii") as f:
            pid = int(f.read())
    except (OSError, ValueError):
        return False
    h = k.OpenProcess(0x1000 | 0x0001, False, pid)  # consultar e encerrar
    if not h:
        return False
    h = ctypes.c_void_p(h)
    try:
        nome, tam = ctypes.create_unicode_buffer(1024), ctypes.c_ulong(1024)
        if not k.QueryFullProcessImageNameW(h, 0, nome, ctypes.byref(tam)):
            return False
        if os.path.normcase(os.path.dirname(nome.value)) != os.path.normcase(os.path.dirname(sys.executable)):
            return False
        return bool(k.TerminateProcess(h, 0))
    finally:
        k.CloseHandle(h)


ARQ_PID = os.path.join(_RAIZ, "servidor.pid")

if __name__ == "__main__":
    if "--reiniciar" in sys.argv:
        _parar_o_que_esta_rodando()
    print(f"PODCAST PRO rodando em http://{HOST}:{PORT}  (Ctrl+C para parar)")
    import time
    servidor = None
    for _ in range(40):  # ao reiniciar, a porta pode levar um instante para liberar
        try:
            servidor = ThreadingHTTPServer((HOST, PORT), Handler)
            break
        except OSError:
            time.sleep(0.5)
    if servidor is None:
        raise SystemExit("A porta 8765 está ocupada por outro programa.")
    with open(ARQ_PID, "w", encoding="ascii") as f:
        f.write(str(os.getpid()))
    servidor.serve_forever()
