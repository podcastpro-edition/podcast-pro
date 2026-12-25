"""PODCAST PRO - motor da aba Limpar audio (127.0.0.1:8767). Instalado pelo server.py junto de libs e modelos.
Separa a fala com RoFormer, mistura musica/fundo no volume pedido e aplica EQ, nivelador e compressor.
Testar: python motor.py --teste   Conferir a instalacao: python motor.py --conferir"""
import hashlib, json, os, re, shutil, subprocess, sys, threading, time, traceback
AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(AQUI, "libs"))  # antes do numpy: o Python do PODCAST PRO ignora PYTHONPATH
if os.environ.get("LIMPA_CPU") == "1":
    os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import numpy as np
import soundfile as sf

PORTA = int(os.environ.get("LIMPA_PORTA", 8767))
MODELOS, CACHE, TEMP = (os.path.join(AQUI, p) for p in ("modelos", "cache", "temp"))
M_FALA, M_MUSICA = "vocals_mel_band_roformer.ckpt", "denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt"
SR = 44100
MAX_S = 600  # shortcut: trecho de ate 10 min; para mais, processar em blocos
SEM_JANELA = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# nome: (min, max, padrao)
AJUSTES = {"fala": (-12, 12, 0), "musica": (-60, 6, -40), "fundo": (-60, 6, -40),
           "graves": (-12, 12, 3), "medios": (-12, 12, -2.5), "agudos": (-12, 12, 3),
           "nivelador": (0, 100, 60), "tubo": (0, 100, 25), "volume": (-30, -10, -17)}


class Erro(Exception):
    pass


class Trabalho:
    def __init__(self):
        self.trava = threading.Lock()
        self.proc = None
        self.parar = False
        self.estado = {"fase": "parado"}

    def rodar(self, args):
        if self.parar:
            raise Erro("Parado por você.")
        amb = dict(os.environ, TEMP=TEMP, TMP=TEMP, PYTHONUTF8="1")
        self.proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=amb, creationflags=SEM_JANELA)
        saida, erro = self.proc.communicate()
        if self.parar:
            raise Erro("Parado por você.")
        erro = erro.decode("utf-8", "replace")
        if self.proc.returncode:
            if "out of memory" in erro.lower():
                raise Erro("A placa de vídeo ficou sem memória. Feche outros programas pesados ou use um trecho menor.")
            raise Erro("Falhou: " + " ".join(erro.strip().splitlines()[-2:])[:300])
        return saida, erro


T = Trabalho()


class Tocador:
    """Toca a previa na saida de som padrao do Windows (o painel do Premiere nao precisa tocar nada)."""
    def __init__(self):
        self.trava = threading.RLock()
        self.ligado, self.arquivos, self.qual, self.dur, self.pos, self.t0, self.vez = False, {}, "limpo", 0.0, 0.0, 0.0, 0

    def tocando(self):
        return self.ligado and self.pos + time.time() - self.t0 < self.dur

    def posicao(self):
        return min(self.dur, self.pos + time.time() - self.t0) if self.ligado else self.pos

    def _som(self, arquivo):
        if os.environ.get("LIMPA_MUDO") != "1":
            import winsound
            winsound.PlaySound(arquivo, winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_NODEFAULT if arquivo else 0)

    def parar(self):
        with self.trava:
            if self.ligado:
                self.pos = self.posicao()
                self._som(None)
            self.ligado = False

    def tocar(self, pos=None, qual=None):
        with self.trava:
            qual = qual or self.qual
            if qual not in self.arquivos:
                raise Erro("Gere a prévia primeiro.")
            pos = self.posicao() if pos is None else float(pos)
            pos = pos if 0 <= pos < self.dur - 0.2 else 0.0
            # o PlaySound so toca do comeco: grava o pedaco que falta, alternando dois arquivos
            r = sf.info(self.arquivos[qual]).samplerate
            x = sf.read(self.arquivos[qual], start=int(pos * r), dtype="int16", always_2d=True)[0]
            self.vez = 1 - self.vez
            pedaco = os.path.join(pasta_tmp(), "toca_%d.wav" % self.vez)
            self.parar()
            sf.write(pedaco, x, r, "PCM_16")
            self._som(pedaco)
            self.pos, self.qual, self.t0, self.ligado = pos, qual, time.time(), True

    def trocar(self, arquivos, dur, mesmo_trecho):
        """Previa nova: se estava tocando, continua do mesmo ponto com o som atualizado."""
        with self.trava:
            tocava = self.tocando() and mesmo_trecho
            if not mesmo_trecho:
                self.parar()
                self.pos = 0.0
            self.arquivos, self.dur = arquivos, dur
            if tocava and self.qual == "limpo":
                self.tocar()


SOM = Tocador()


def ffmpeg(*a):
    return T.rodar([shutil.which("ffmpeg") or "ffmpeg", "-hide_banner", "-nostdin", "-y", *a])


def loudness(caminho):
    m = re.findall(r"I:\s+(-?[\d.]+|-inf|nan) LUFS", ffmpeg("-i", caminho, "-af", "ebur128", "-f", "null", "-")[1])
    v = float(m[-1]) if m else -70.0
    if not v > -69:
        raise Erro("Não achei fala nesse trecho.")
    return v


def validar(d):
    clipes, dur = d.get("clipes"), float(d.get("dur") or 0)
    d["projeto"] = sem_prefixo(d.get("projeto"))
    if not clipes or not 0.5 <= dur <= MAX_S:
        raise Erro("O trecho precisa ter entre meio segundo e %d minutos." % (MAX_S // 60))
    for c in clipes:
        if not os.path.isfile(c["path"]):
            raise Erro("Arquivo não encontrado: " + str(c["path"]))
        for k in ("ini", "fim", "pos"):
            c[k] = float(c[k])
        if not (0 <= c["ini"] < c["fim"] and 0 <= c["pos"] < dur):
            raise Erro("Tempos do clipe inválidos.")
    if not os.path.isdir(os.path.dirname(d.get("projeto") or "")):
        raise Erro("Salve o projeto do Premiere antes de limpar.")
    a = {k: float(np.clip(float((d.get("ajustes") or {}).get(k, p)), lo, hi)) for k, (lo, hi, p) in AJUSTES.items()}
    if not all(np.isfinite(v) for v in a.values()):
        raise Erro("Ajuste inválido.")
    return clipes, dur, a


def juntar(clipes, dur):
    x = np.zeros((round(dur * SR), 2), "f4")
    for c in clipes:
        b, _ = ffmpeg("-ss", "%.6f" % c["ini"], "-i", c["path"], "-t", "%.6f" % (c["fim"] - c["ini"]),
                      "-map", "0:a:0", "-ac", "2", "-ar", str(SR), "-f", "f32le", "-")
        y = np.frombuffer(b, "f4").reshape(-1, 2)
        i = round(c["pos"] * SR)
        y = y[:len(x) - i]
        x[i:i + len(y)] += y
    return x


def separar(entrada, modelo, marca, pasta):
    """Roda o modelo num processo a parte (libera a placa no fim) e devolve o pedaco com a marca no nome."""
    # pedacos de 5 s (501): os de 8 a 11 s do padrao nao cabem numa placa de 4 GB e ficam ate 5 vezes mais lentos
    T.rodar([sys.executable, os.path.abspath(__file__), "--separador", entrada, "-m", modelo, "--model_file_dir", MODELOS, "--output_dir", pasta,
             "--output_format", "WAV", "--normalization", "1.0", "--mdxc_overlap", "2", "--mdxc_segment_size", "501", "--mdxc_override_model_segment_size"])
    base = os.path.splitext(os.path.basename(entrada))[0]
    achados = [f for f in os.listdir(pasta) if f.startswith(base + "_(" + marca + ")")]
    if not achados:
        raise Erro("O modelo não devolveu o áudio separado.")
    return sf.read(os.path.join(pasta, achados[0]), dtype="f4", always_2d=True)[0]


def fontes(clipes, dur, com_musica):
    chave = json.dumps([[c["path"], os.path.getmtime(c["path"]), c["ini"], c["fim"], c["pos"]] for c in clipes] + [dur])
    pasta = os.path.join(CACHE, hashlib.sha1(chave.encode()).hexdigest()[:16])
    os.makedirs(pasta, exist_ok=True)
    f_fala, f_resto, f_mus = (os.path.join(pasta, n) for n in ("fala.npy", "resto.npy", "musica.npy"))
    if not os.path.exists(f_resto):
        T.estado["fase"] = "Lendo o áudio"
        x = juntar(clipes, dur)
        pico = float(abs(x).max())
        if pico < 1e-4:
            raise Erro("Esse trecho está mudo.")
        k = min(1.0, 0.95 / pico)  # o separador mexe no volume se passar de 1
        mix = os.path.join(pasta, "mix.wav")
        sf.write(mix, x * k, SR, "FLOAT")
        T.estado["fase"] = "Separando a fala (parte demorada)"
        v = separar(mix, M_FALA, "vocals", pasta)[:len(x)] / k
        v = np.pad(v, ((0, len(x) - len(v)), (0, 0)))
        np.save(f_fala, v)
        np.save(f_resto, x - v)  # por ultimo: marca que terminou
    fala, resto = np.load(f_fala), np.load(f_resto)
    if not com_musica:
        return fala, None, resto, pasta
    if not os.path.exists(f_mus):
        # shortcut: o que tem tom (inclusive zumbido de drone) cai em musica; trocar por modelo fala/musica/efeitos se incomodar
        T.estado["fase"] = "Separando música e fundo"
        ent = os.path.join(pasta, "resto.wav")
        k = 0.5 / max(float(abs(resto).max()), 1e-6)
        sf.write(ent, resto * k, SR, "FLOAT")
        m = separar(ent, M_MUSICA, "dry", pasta)[:len(resto)] / k
        np.save(f_mus, np.pad(m, ((0, len(resto) - len(m)), (0, 0))))
    musica = np.load(f_mus)
    return fala, musica, resto - musica, pasta


def curva_nivelador(fala, forca):
    """Ganho (dB) por amostra: aproxima cada fala da mais alta, mudando so nas pausas."""
    n = SR // 50
    m = fala.mean(1)
    e = 10 * np.log10((m[:len(m) // n * n].reshape(-1, n) ** 2).mean(1) + 1e-12)
    ativo = np.flatnonzero(e > max(np.percentile(e, 95) - 25, -65))
    if not len(ativo) or forca <= 0:
        return np.zeros(len(fala), "f4")
    blocos = np.split(ativo, np.flatnonzero(np.diff(ativo) > 20) + 1)  # pausa de 0,4 s separa as falas
    pts = []
    for b in blocos:
        if len(b) >= 15:
            q = e[b][e[b] > e[b].max() - 15]
            pts.append((b[0] * n, (b[-1] + 1) * n, 10 * np.log10(np.mean(10 ** (q / 10)))))
    if not pts:
        return np.zeros(len(fala), "f4")
    alvo = np.percentile([p[2] for p in pts], 90)
    g = [float(np.clip((alvo - p[2]) * forca, -12, 12)) for p in pts]
    t = [v for p in pts for v in p[:2]]
    return np.interp(np.arange(len(fala)), t, np.repeat(g, 2)).astype("f4")


def tratar(fala, musica, fundo, a, saida, pasta):
    T.estado["fase"] = "Aplicando os ajustes"
    db = lambda v: 0.0 if v <= -60 else 10 ** (v / 20)  # -60 = desligado
    x = fala * db(a["fala"]) + fundo * db(a["fundo"])
    if musica is not None:
        x = x + musica * db(a["musica"])
    x = x * 10 ** (curva_nivelador(fala, a["nivelador"] / 100) / 20)[:, None]
    p1, p2 = os.path.join(pasta, "p1.wav"), os.path.join(pasta, "p2.wav")
    sf.write(p1, x, SR, "FLOAT")
    t = a["tubo"] / 100
    fx = ["volume=%.2fdB" % (-25 - loudness(p1)), "highpass=f=75"]
    for f, w, g in ((210, 1.3, a["graves"]), (650, 1.2, a["medios"]), (3500, 1.8, a["agudos"])):
        fx.append("equalizer=f=%d:t=o:w=%s:g=%.2f" % (f, w, g))
    if t > 0:
        fx.append("acompressor=threshold=-24dB:ratio=%.3f:attack=25:release=250:knee=8" % (1 + 2 * t))
    if t > 0.3:  # o calor do tubo so entra acima de 30%, para nao distorcer a voz
        d = (t - 0.3) * 17
        fx.append("volume=%.2fdB,asoftclip=type=tanh:oversample=4,volume=%.2fdB" % (d, -d))
    ffmpeg("-i", p1, "-af", ",".join(fx), "-c:a", "pcm_f32le", p2)
    g = a["volume"] - loudness(p2)
    ffmpeg("-i", p2, "-af", "volume=%.2fdB,aresample=192000,alimiter=limit=0.8:attack=5:release=100:level=0:latency=1,aresample=48000" % g,
           "-c:a", "pcm_s24le", saida)


def sem_prefixo(p):
    """O Premiere informa o projeto como \\\\?\\D:\\..., mas nao importa arquivo com esse prefixo."""
    p = p or ""
    return "\\\\" + p[8:] if p.startswith("\\\\?\\UNC\\") else p[4:] if p.startswith("\\\\?\\") else p


def caminho_saida(projeto, nome):
    pasta = os.path.dirname(projeto)
    audio = os.path.join(os.path.dirname(pasta), "AUDIO")
    destino = os.path.join(audio, "IA") if os.path.isdir(audio) else os.path.join(pasta, "AUDIO LIMPO")
    os.makedirs(destino, exist_ok=True)
    nome = re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", nome or "AUDIO").strip()[:80]
    return os.path.join(destino, "%s - LIMPO %s.wav" % (nome, time.strftime("%Y%m%d %H%M%S")))


def limpar_cache(manter=15):
    ps = sorted((os.path.join(CACHE, p) for p in os.listdir(CACHE)), key=os.path.getmtime, reverse=True)
    for p in ps[manter:]:
        shutil.rmtree(p, ignore_errors=True)


def processar(d):
    clipes, dur, a = validar(d)
    fala, musica, fundo, pasta = fontes(clipes, dur, a["musica"] != a["fundo"])
    if not d.get("previa"):
        saida = caminho_saida(d["projeto"], d.get("nome"))
        tratar(fala, musica, fundo, a, saida, pasta_tmp())
        limpar_cache()
        return saida
    # dois arquivos alternados: um pode estar tocando enquanto o outro e escrito
    saida = os.path.join(pasta_tmp(), "previa_a.wav")
    if SOM.arquivos.get("limpo") == saida:
        saida = saida.replace("previa_a", "previa_b")
    tratar(fala, musica, fundo, a, saida, pasta_tmp())
    orig = os.path.join(pasta, "original.wav")  # no volume padrao, para a comparacao ser justa
    if not os.path.exists(orig):
        x = fala + fundo + (0 if musica is None else musica)
        p = os.path.join(pasta_tmp(), "o.wav")
        sf.write(p, x, SR, "FLOAT")
        sf.write(orig + ".tmp", np.clip(x * 10 ** ((AJUSTES["volume"][2] - loudness(p)) / 20), -1, 1), SR, "PCM_24", format="WAV")
        os.replace(orig + ".tmp", orig)
    SOM.trocar({"limpo": saida, "original": orig}, dur, SOM.arquivos.get("original") == orig)
    return saida


def pasta_tmp():
    os.makedirs(TEMP, exist_ok=True)
    return TEMP


def iniciar(d):
    if not T.trava.acquire(timeout=2):
        raise Erro("Já existe uma limpeza em andamento.")
    T.parar, T.estado = False, {"fase": "Começando", "inicio": time.time()}

    def alvo():
        try:
            T.estado = {"fase": "pronto", "arquivo": processar(d)}
        except Erro as e:
            T.estado = {"fase": "erro", "erro": str(e)}
        except Exception as e:
            registrar(traceback.format_exc())
            T.estado = {"fase": "erro", "erro": "Erro inesperado: %s" % e}
        finally:
            T.trava.release()
    threading.Thread(target=alvo, daemon=True).start()


def registrar(texto):
    with open(os.path.join(AQUI, "motor.log"), "a", encoding="utf-8") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + texto + "\n")


class Servidor(ThreadingHTTPServer):
    allow_reuse_address = False  # no Windows, True deixa abrir varias copias na mesma porta


class Pedido(BaseHTTPRequestHandler):
    def responder(self, dados, status=200):
        corpo = json.dumps(dados, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corpo)))
        self.send_header("Access-Control-Allow-Origin", "*")  # sites comuns ja sao barrados em permitido()
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        self.wfile.write(corpo)

    def permitido(self):
        # sites abertos no navegador nao podem usar o motor; o painel do Premiere nao manda origem http
        if re.match(r"https?://", self.headers.get("Origin") or "") or self.headers.get("Host") != "127.0.0.1:%d" % PORTA:
            registrar("recusado: %s Origin=%s Host=%s" % (self.path, self.headers.get("Origin"), self.headers.get("Host")))
            self.responder({"erro": "origem não permitida"}, 403)
            return False
        return True

    def do_OPTIONS(self):
        if self.permitido():
            self.responder({"ok": True})

    def do_GET(self):
        if not self.permitido():
            return
        if self.path == "/estado":
            e = dict(T.estado)
            if "inicio" in e:
                e["segundos"] = round(time.time() - e.pop("inicio"))
            e["som"] = {"tocando": SOM.tocando(), "pos": round(SOM.posicao(), 2), "dur": SOM.dur, "qual": SOM.qual}
            self.responder(e)
        else:
            self.responder({"erro": "rota não encontrada"}, 404)

    def do_POST(self):
        if not self.permitido():
            return
        try:
            d = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            if self.path == "/limpar":
                validar(d)
                iniciar(d)
            elif self.path == "/tocar":
                SOM.tocar(d.get("pos"), d.get("qual"))
            elif self.path == "/sair":
                if T.trava.locked():
                    raise Erro("Há uma limpeza em andamento.")
                SOM.parar()
                self.responder({"ok": True})
                os._exit(0)
            elif self.path == "/silencio":
                SOM.parar()
            elif self.path == "/parar":
                T.parar = True
                if T.proc and T.proc.poll() is None:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(T.proc.pid)], capture_output=True, creationflags=SEM_JANELA)
            else:
                return self.responder({"erro": "rota não encontrada"}, 404)
            self.responder({"ok": True})
        except Erro as e:
            self.responder({"erro": str(e)}, 400)
        except (ValueError, KeyError, TypeError) as e:
            self.responder({"erro": "Pedido inválido: %s" % e}, 400)

    def log_message(self, *a):
        pass


def teste():
    """Sem placa de video: confere nivelador, tempos e limites."""
    t = np.arange(SR * 6) / SR
    s = np.sin(2 * np.pi * 220 * t) * (((t > 1) & (t < 2)) * 0.2 + ((t > 4) & (t < 5)) * 0.05)
    g = curva_nivelador(np.stack([s, s], 1).astype("f4"), 1.0)
    dif = g[int(4.5 * SR)] - g[int(1.5 * SR)]
    assert abs(dif - 12) < 1.5, dif
    assert not curva_nivelador(np.zeros((SR, 2), "f4"), 1).any()
    p = pasta_tmp()
    w = os.path.join(p, "t.wav")
    sf.write(w, np.stack([s, s], 1), SR)
    x = juntar([{"path": w, "ini": 1.0, "fim": 2.0, "pos": 0.5}, {"path": w, "ini": 4.0, "fim": 5.0, "pos": 2.0}], 3.0)
    e = [float(abs(x[int(a * SR):int(b * SR)]).max()) for a, b in ((0, .45), (.6, 1.4), (1.6, 1.95), (2.1, 2.9))]
    assert e[0] < 1e-3 and e[1] > .15 and e[2] < 1e-3 and .04 < e[3] < .06, e
    for ruim in ({}, {"clipes": [{"path": "nao existe", "ini": 0, "fim": 1, "pos": 0}], "dur": 1}):
        try:
            validar(ruim)
            raise AssertionError("aceitou pedido ruim")
        except Erro:
            pass
    assert sem_prefixo("\\\\?\\D:\\a\\b.prproj") == "D:\\a\\b.prproj" and sem_prefixo("\\\\?\\UNC\\srv\\x") == "\\\\srv\\x" and sem_prefixo("D:\\a") == "D:\\a"
    print("ok")


def conferir():
    """Usado pelo instalador: diz em qual aparelho a limpeza vai rodar neste computador."""
    import torch
    import audio_separator.separator  # noqa: F401 (falha aqui = instalacao incompleta)
    faltam = [m for m in (M_FALA, M_MUSICA) if not os.path.isfile(os.path.join(MODELOS, m))]
    if faltam:
        sys.exit("Faltam modelos: " + ", ".join(faltam))
    try:
        x = torch.ones(64, 64, device="cuda")
        assert float((x @ x).sum()) == 64 ** 3
        print("APARELHO=placa")
    except Exception as e:
        print("APARELHO=processador", str(e).splitlines()[:1])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--separador"]:
        from audio_separator.utils.cli import main
        sys.argv = ["audio-separator"] + sys.argv[2:]
        main()
    elif "--conferir" in sys.argv:
        conferir()
    elif "--teste" in sys.argv:
        teste()
    else:
        try:
            servidor = Servidor(("127.0.0.1", PORTA), Pedido)
        except OSError:
            sys.exit("O motor já está ligado.")
        registrar("motor ligado")
        servidor.serve_forever()
