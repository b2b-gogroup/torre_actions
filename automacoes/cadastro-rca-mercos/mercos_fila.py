#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fila por conta do Mercos: um robô por vez em cada conta (10/dez/2026).

O Mercos aceita UMA sessão por conta: login novo derruba quem estava logado. Antes de logar, o robô pede a vez
no banco (robo_execucao + fn_mercos_fila_*, migration 20261210d) e espera se outro robô está com a conta.
Plano e regras: docs/projetos/fila-conta-mercos.md (seção "Como usar").

Em código (login_mercos e mercos-api-mapa/cliente.py já chamam sozinhos):
    from mercos_fila import garantir_vez, conta_do_email
    garantir_vez(conta_do_email(mercos_email))      # bloqueia até ter a vez; segura até o processo sair

Workflow com vários passos (um job inteiro segura a vez):
    python mercos_fila.py pegar --conta b2b@ --robo cadastro-rca --prioridade 20   # grava MERCOS_FILA_ID no $GITHUB_ENV
    python mercos_fila.py sair --status ${{ job.status }}                          # if: always()

Ambiente: ROBO_ID (padrão: nome do script), MERCOS_PRIORIDADE (padrão 100; menor = antes),
MERCOS_FILA_ESPERA_MAX_MIN (padrão 45), MERCOS_FILA_ID (herda a vez do job), MERCOS_FILA=off (desliga),
SUPABASE_URL|NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY|SUPABASE_KEY (sem elas: .env.local da raiz).
Banco fora do ar → segue SEM fila, com aviso (não para todos os robôs por causa da fila).
Só biblioteca padrão: este arquivo é copiado para outros repos junto com mercos_login.py.
"""
import atexit
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timezone

CONSULTA_S = 10      # de quanto em quanto tempo quem espera pergunta de novo (o banco cancela quem some por 3 min)
BATIMENTO_S = 30     # o banco tira a vez de quem fica 4 min sem sinal

_vezes = {}          # conta -> {"id", "perdeu", "herdado"}
_trava = threading.Lock()
_saida = {"status": "ok", "erro": None, "registrado": False}


def conta_do_email(email):
    """'b2b@gobeaute.com.br' → 'b2b@' (mesmo rótulo de robo_catalogo.conta_mercos)."""
    return (email or "").strip().lower().split("@")[0] + "@"


def _log(msg):
    try:
        print(f"[fila] {msg}", flush=True)
    except UnicodeEncodeError:  # console cp1252 do notebook: aviso nunca pode derrubar o robô
        enc = sys.stdout.encoding or "ascii"
        print(f"[fila] {msg}".encode(enc, "replace").decode(enc), flush=True)


def _cfg():
    url = os.environ.get("SUPABASE_URL") or os.environ.get("NEXT_PUBLIC_SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY")
    if url and key:
        return url, key
    # rodando local: procura o .env.local subindo as pastas (sem jogar nada no os.environ)
    pasta = os.path.dirname(os.path.abspath(__file__))
    for _ in range(5):
        arq = os.path.join(pasta, ".env.local")
        if os.path.exists(arq):
            env = {}
            for ln in open(arq, encoding="utf-8"):
                k, _, v = ln.strip().partition("=")
                env[k.strip()] = v.strip().strip('"').strip("'")
            return (url or env.get("SUPABASE_URL") or env.get("NEXT_PUBLIC_SUPABASE_URL"),
                    key or env.get("SUPABASE_SERVICE_ROLE_KEY") or env.get("SUPABASE_KEY"))
        pasta = os.path.dirname(pasta)
    return url, key


def _rpc(nome, **args):
    url, key = _cfg()
    if not (url and key):
        raise RuntimeError("SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY ausentes")
    req = urllib.request.Request(f"{url.rstrip('/')}/rest/v1/rpc/{nome}", data=json.dumps(args).encode(),
                                 headers={"apikey": key, "Authorization": f"Bearer {key}",
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        corpo = r.read()
    return json.loads(corpo) if corpo else None


def _robo_padrao():
    return os.environ.get("ROBO_ID") or os.path.splitext(os.path.basename(sys.argv[0] or "python"))[0] or "python"


def _run_url():
    s, r, i = (os.environ.get(k) for k in ("GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID"))
    return f"{s}/{r}/actions/runs/{i}" if s and r and i else None


def _minutos_desde(iso):
    if not iso:
        return 0
    # Postgres manda fração com 5 dígitos às vezes; fromisoformat do Python < 3.11 recusa
    t = datetime.fromisoformat(re.sub(r"\.\d+", "", iso).replace("Z", "+00:00"))
    return int((datetime.now(timezone.utc) - t).total_seconds() // 60)


def _esperar_vez(conta, robo_id, prioridade):
    """Entra na fila e consulta até ter a vez. Devolve o id, ou None se o banco não respondeu (segue sem fila)."""
    robo = robo_id or _robo_padrao()
    prio = prioridade if prioridade is not None else int(os.environ.get("MERCOS_PRIORIDADE") or 100)
    max_min = float(os.environ.get("MERCOS_FILA_ESPERA_MAX_MIN") or 45)

    def entrar():
        return _rpc("fn_mercos_fila_entrar", p_robo_id=robo, p_conta=conta, p_prioridade=prio,
                    p_run_url=_run_url(), p_host=socket.gethostname(),
                    p_detalhe={"pid": os.getpid(), "script": os.path.basename(sys.argv[0] or "")})

    try:
        id_ = entrar()
    except Exception as exc:  # banco fora: comportamento de antes da fila
        _log(f"ATENÇÃO: banco inacessível ({str(exc)[:150]}) — seguindo SEM fila na conta {conta}")
        return None
    inicio, falhas = time.time(), 0
    while True:
        try:
            r = _rpc("fn_mercos_fila_tentar", p_id=id_)
            falhas = 0
        except Exception as exc:
            falhas += 1
            if falhas >= 3:
                _log(f"ATENÇÃO: banco parou de responder na espera ({str(exc)[:150]}) — seguindo SEM fila na conta {conta}")
                return None
            r = {"vez": False, "status": "fila"}
        if r.get("vez"):
            _log(f"vez na conta {conta} (id {id_}, robô {robo}, esperou {int(time.time() - inicio)} s)")
            return id_
        if r.get("status") not in ("fila", None):
            # cancelado/expirado (ficou mudo > 3 min, ex.: máquina suspensa): volta para o fim da fila
            _log(f"pedido {id_} saiu da fila ({r.get('status')}) — entrando de novo")
            id_ = entrar()
            continue
        espera_min = (time.time() - inicio) / 60
        if espera_min > max_min:
            try:
                _rpc("fn_mercos_fila_sair", p_id=id_, p_status="cancelado", p_erro=f"desistiu após {max_min:g} min na fila")
            except Exception:
                pass
            raise SystemExit(f"[fila] ERRO: conta {conta} ocupada há mais de {max_min:g} min "
                             f"(MERCOS_FILA_ESPERA_MAX_MIN) — desisti sem logar para não derrubar quem está nela")
        if r.get("dono_robo"):
            _log(f"conta {conta} ocupada por {r['dono_robo']} há {_minutos_desde(r.get('dono_desde'))} min — "
                 f"posição {r.get('posicao')}")
        else:
            _log(f"conta {conta} livre, mas há gente na frente — posição {r.get('posicao')}")
        time.sleep(CONSULTA_S)


def _batimento(conta, info):
    while not info["perdeu"]:
        time.sleep(BATIMENTO_S)
        if info["perdeu"]:  # devolvida por liberar_vez durante o sono
            break
        try:
            if not _rpc("fn_mercos_fila_sinal", p_id=info["id"]):
                info["perdeu"] = True
                _log(f"!!!!! PERDEU A VEZ na conta {conta} (id {info['id']}): ficou 4 min sem sinal ou foi "
                     f"encerrado. Outro robô pode logar e derrubar esta sessão. !!!!!")
        except Exception as exc:
            _log(f"ATENÇÃO: batimento falhou ({str(exc)[:120]}) — tento de novo em {BATIMENTO_S} s")


def _registrar_saida():
    if _saida["registrado"]:
        return
    _saida["registrado"] = True
    gancho = sys.excepthook

    def excecao(tipo, valor, tb):
        _saida["status"], _saida["erro"] = "erro", f"{tipo.__name__}: {valor}"[:500]
        gancho(tipo, valor, tb)
    sys.excepthook = excecao

    def sair():
        for info in _vezes.values():
            if info["id"] and not info["herdado"] and not info["perdeu"]:
                try:
                    _rpc("fn_mercos_fila_sair", p_id=info["id"], p_status=_saida["status"], p_erro=_saida["erro"])
                except Exception:
                    pass  # sem sair, a vez expira sozinha em 4 min
    atexit.register(sair)


def garantir_vez(conta, robo_id=None, prioridade=None):
    """Bloqueia até este processo ter a vez na conta e a segura até o processo sair. Idempotente.
    Devolve o id da fila, ou None quando roda sem fila (MERCOS_FILA=off ou banco inacessível)."""
    if (os.environ.get("MERCOS_FILA") or "").lower() == "off":
        return None
    with _trava:
        info = _vezes.get(conta)
        if info and not info["perdeu"]:
            return info["id"]
        herdado = os.environ.get("MERCOS_FILA_ID")
        conta_job = os.environ.get("MERCOS_FILA_CONTA")
        if herdado and not info and (not conta_job or conta_job == conta):
            info = {"id": int(herdado), "perdeu": False, "herdado": True}
            _log(f"vez herdada do job (MERCOS_FILA_ID={herdado}, conta {conta})")
        else:
            id_ = _esperar_vez(conta, robo_id, prioridade)
            if id_ is None:
                _vezes[conta] = {"id": None, "perdeu": False, "herdado": False}
                return None
            info = {"id": id_, "perdeu": False, "herdado": False}
            _registrar_saida()
        _vezes[conta] = info
        threading.Thread(target=_batimento, args=(conta, info), daemon=True).start()
        return info["id"]


def liberar_vez(conta, status="ok", erro=None):
    """Devolve a vez antes de o processo sair (ex.: retrato pede o export e só espera e-mail). Um garantir_vez
    depois entra na fila de novo. Vez herdada do job não é devolvida aqui (quem devolve é o passo `sair`)."""
    with _trava:
        info = _vezes.get(conta)
        if not info or info["herdado"]:
            return
        _vezes.pop(conta)
        info["perdeu"] = True  # para o batimento
    if info["id"]:
        try:
            _rpc("fn_mercos_fila_sair", p_id=info["id"], p_status=status, p_erro=erro)
            _log(f"vez devolvida na conta {conta} (id {info['id']}, {status})")
        except Exception as exc:
            _log(f"ATENÇÃO: não consegui devolver a vez ({str(exc)[:150]}) — ela expira sozinha em 4 min")


# ---------------------------------------------------------------- CLI (workflow com vários passos) ----
def _arg(nome, padrao=None):
    return sys.argv[sys.argv.index(nome) + 1] if nome in sys.argv else padrao


def _manter(id_):
    while True:
        try:
            if not _rpc("fn_mercos_fila_sinal", p_id=id_):
                _log(f"id {id_} não é mais dono (devolvido ou expirado) — batimento encerrado")
                return 0
        except Exception as exc:
            _log(f"ATENÇÃO: batimento falhou ({str(exc)[:120]})")
        time.sleep(BATIMENTO_S)


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if (os.environ.get("MERCOS_FILA") or "").lower() == "off" and cmd in ("pegar", "manter", "sair"):
        _log("MERCOS_FILA=off — nada a fazer")
        return 0
    if cmd == "pegar":
        conta = _arg("--conta", "b2b@")
        prio = _arg("--prioridade")
        id_ = _esperar_vez(conta, _arg("--robo"), int(prio) if prio else None)
        if id_ is None:
            return 0  # banco fora: o job segue sem fila
        if os.environ.get("GITHUB_ENV"):
            with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as f:
                f.write(f"MERCOS_FILA_ID={id_}\nMERCOS_FILA_CONTA={conta}\n")
        log = os.path.join(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir(), f"mercos_fila_{id_}.log")
        extra = ({"creationflags": 0x00000008 | 0x00000200} if os.name == "nt"  # DETACHED_PROCESS | NEW_PROCESS_GROUP
                 else {"start_new_session": True})
        filho = subprocess.Popen([sys.executable, os.path.abspath(__file__), "manter", "--id", str(id_)],
                                 stdin=subprocess.DEVNULL, stdout=open(log, "a"), stderr=subprocess.STDOUT, **extra)
        _log(f"MERCOS_FILA_ID={id_} · batimento em segundo plano (pid {filho.pid}, log {log})")
        return 0
    if cmd == "manter":
        return _manter(int(_arg("--id")))
    if cmd == "sair":
        id_ = _arg("--id") or os.environ.get("MERCOS_FILA_ID")
        if not id_:
            _log("sem MERCOS_FILA_ID — nada a devolver")
            return 0
        st = _arg("--status", "ok")
        status = {"success": "ok", "failure": "erro", "cancelled": "cancelado"}.get(st, st)
        try:
            _rpc("fn_mercos_fila_sair", p_id=int(id_), p_status=status,
                 p_erro=None if status == "ok" else f"job terminou com {st}")
            _log(f"vez devolvida (id {id_}, {status})")
        except Exception as exc:
            _log(f"ATENÇÃO: não consegui devolver a vez ({str(exc)[:150]}) — ela expira sozinha em 4 min")
        return 0
    sys.exit(__doc__)


if __name__ == "__main__":
    sys.exit(main())
