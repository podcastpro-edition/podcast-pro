"""Confere se o texto do criativo segue a fala quando alguém apaga ou corrige partes. Rodar: python testar_criativo.py"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server as s


def fala(texto, ini=0.0, passo=0.4):
    return [(p, ini + k * passo, ini + k * passo + 0.3) for k, p in enumerate(texto.split())]


LIDO1, FORA, LIDO2 = "Bem-aventurados os mansos, porque", "gente presta atenção nisso aqui que é forte porque eu já vivi", "eles herdarão a terra."
f = fala(LIDO1) + fala(FORA, 1.8) + fala(LIDO2, 7.0)

t, r = s._casar_com_a_fala((LIDO1 + " " + LIDO2).split(), f)
assert t == [0.0, 0.4, 0.8, 1.2000000000000002, 7.0, 7.4, 7.8, 8.2] and r == {4}, (t, r)
t, r = s._casar_com_a_fala("Bem-aventurados os mansos, pois eles herdarão toda a terra.".split(), f)  # trocou e acrescentou
assert t[4] == 7.0 and 7.4 < t[6] < 7.8 and t[-1] == 8.2 and r == {4}, (t, r)
t, r = s._casar_com_a_fala("BEM-AVENTURADOS OS MANSSOS, PORQUE ELES ERDARÃO A TERRA".split(), f)  # maiúsculas e grafia
assert t[4] == 7.0 and t[5] == 7.4 and r == {4}, (t, r)
t, r = s._casar_com_a_fala(LIDO2.split(), f)  # apagou o começo
assert t[0] == 7.0 and not r, (t, r)
t, r = s._casar_com_a_fala([p[0] for p in f], f)  # não apagou nada
assert t == [p[1] for p in f] and not r
assert s._casar_com_a_fala("um texto que ninguém falou".split(), f) == (None, set())
assert s._casar_com_a_fala("qualquer coisa".split(), []) == (None, set())


def paginas(texto, ativo=True, falas=f, refs="", dur=10.0):
    d = {"textos": [{"texto": texto, "larg": .78, "linha": {"tam": .07}}, {"texto": refs, "larg": .6, "linha": {"tam": .04}}], "anim": {"inicio": 0.5},
         "area": {"larg": .8, "alt": .5}, "paginas": {"ativo": ativo, "linhas": 3}, "falas": [{"w": a, "s": b, "e": c} for a, b, c in falas]}
    _, n, an, ex = s._def_criativo(d)
    return s._preparar_texto(n, ex, an, 960, 540, dur)


p, _ = paginas(LIDO1 + " " + LIDO2)
assert len(p) == 2 and p[0]["t0"] == .5 and abs(p[0]["t1"] - 6.88) < .01 and abs(p[1]["t0"] - 6.88) < .01 and p[1]["t1"] == 10.0, p
p, r = paginas(LIDO1 + "\n\n" + LIDO2, refs="Mateus 5:5\nSalmos 37:11")
assert abs(p[1]["t0"] - 6.88) < .01 and [round(x["t0"], 2) for x in r] == [.5, 6.88]
p, _ = paginas(LIDO2)
assert len(p) == 1 and abs(p[0]["t0"] - 6.88) < .01
assert len(paginas(LIDO1 + " " + LIDO2, ativo=False)[0]) == 1
assert paginas("texto digitado", falas=[])[0][0]["t0"] == .5
longo = " ".join(["palavra%d" % k for k in range(60)])
p, _ = paginas(longo, falas=fala(longo), dur=30.0)
assert len(p) > 2 and all(a["t1"] == b["t0"] for a, b in zip(p, p[1:]))
print("ok")
