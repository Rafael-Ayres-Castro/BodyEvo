"""Garmin Connect — API pessoal (Connect Developer Program, chave pessoal).

Fontes (conferidas em 05/11/2026):
  - https://developer.garmin.com/gc-developer-program/personal/personal-api
  - Swagger da API pessoal (developer.garmin.com/gc-developer-program/personal/swagger-docs/)
  - Cliente oficial: https://github.com/garmin/connect-personal-api-python

  Token:  POST {base}/personalapitoken-service/personal-api/personal-api-key/token
          header "Authorization: ApiKey <chave>". A resposta é o JWT em texto puro;
          vale 24 h (claim "exp"). Não há refresh token: pede-se outro.
  Resumo: GET {base}/usersummary-service/usersummary/daily?calendarDate=AAAA-MM-DD
          header "Authorization: Bearer <token>" → UserDailySummaryDto, com
          totalKilocalories, activeKilocalories, bmrKilocalories e lastSyncTimestampGMT.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from datetime import date, datetime, timezone
from typing import Any

import httpx

import cripto
import supa

BASE_URL = os.environ.get("GARMIN_BASE_URL", "https://personal.connectapi.garmin.com").rstrip("/")
TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token"
RESUMO_PATH = "/usersummary-service/usersummary/daily"
JANELA_RENOVACAO = 60 * 60   # renova o token quando falta menos de 1 h (como o cliente oficial)

_memoria: dict[str, Any] = {}   # token desta execução: evita ler o api_state a cada pedido
PAUSA_MINIMA = 5 * 60            # depois de um 429, não chama o Garmin por pelo menos 5 min
_pausa_ate = 0.0                 # insistir durante a pausa só alonga o bloqueio
_pausa_lida = False              # a pausa também fica em api_state: a hospedagem reinicia a api/ no meio dela


class GarminErro(Exception):
    """Erro genérico do Garmin (a rota responde 502)."""


class ChaveRecusada(GarminErro):
    """Chave ausente, ilegível ou recusada pelo Garmin (422: não derruba a sessão do app)."""


class GarminIndisponivel(GarminErro):
    """Garmin fora do ar, lento ou pedindo pausa (503)."""


class GarminEmPausa(GarminIndisponivel):
    """O Garmin respondeu 429: só chamar de novo depois do prazo que ele deu."""


def chave_api() -> str:
    """GARMIN_API_KEY em texto puro ou cifrada com TOKEN_ENCRYPTION_KEY (o esquema do JustRun)."""
    bruta = os.environ.get("GARMIN_API_KEY", "").strip()
    if not bruta:
        raise ChaveRecusada("GARMIN_API_KEY não configurada na api/.")
    if not cripto.parece_cifrado(bruta):
        return bruta
    if not cripto.disponivel():
        raise ChaveRecusada("GARMIN_API_KEY está cifrada, mas falta TOKEN_ENCRYPTION_KEY na api/.")
    chave = cripto.decifrar(bruta)
    if not chave:
        raise ChaveRecusada("GARMIN_API_KEY não abre com esta TOKEN_ENCRYPTION_KEY (foi cifrada com outra?).")
    return chave


def _exp_do_jwt(token: str) -> float:
    try:
        carga = token.split(".")[1]
        dados = json.loads(base64.urlsafe_b64decode(carga + "=" * (-len(carga) % 4)))
        return float(dados["exp"])
    except (IndexError, KeyError, ValueError) as e:
        raise GarminErro("O endpoint de token não devolveu um JWT com exp.") from e


def _valido(salvo: dict | None) -> bool:
    return bool(salvo and salvo.get("access_token") and salvo.get("expires_at", 0) - time.time() > JANELA_RENOVACAO)


async def _token_guardado() -> dict | None:
    """Token em public.api_state (a hospedagem gratuita reinicia a api/ com frequência).
    Gravado cifrado quando há TOKEN_ENCRYPTION_KEY; o antigo, em texto puro, ainda é lido."""
    try:
        salvo = await supa.ler_estado("garmin_token")
    except Exception:   # sem Supabase (teste no terminal), fica só a memória
        return None
    if not salvo:
        return None
    if salvo.get("access_token_enc"):
        token = cripto.decifrar(salvo["access_token_enc"])
        return {"access_token": token, "expires_at": salvo.get("expires_at", 0)} if token else None
    return salvo


async def _guardar_token(token: str, expira: float) -> None:
    _memoria.update(access_token=token, expires_at=expira)
    valor: dict[str, Any] = {"expires_at": expira}
    if cripto.disponivel():
        valor["access_token_enc"] = cripto.cifrar(token)
    else:
        valor["access_token"] = token
    try:
        await supa.gravar_estado("garmin_token", valor)
    except Exception as e:   # sem guardar, cada reinício da api/ pede um token novo ao Garmin
        print(f"[garmin] não deu para guardar o token em api_state: {e!r}", flush=True)


async def obter_token(forcar: bool = False) -> str:
    chave = chave_api()
    if not forcar:
        if _valido(_memoria):
            return _memoria["access_token"]
        salvo = await _token_guardado()
        if _valido(salvo):
            _memoria.update(salvo)
            return salvo["access_token"]
    await _checar_pausa()
    print("[garmin] pedindo token novo", flush=True)
    try:
        async with httpx.AsyncClient(timeout=30) as c:
            r = await c.post(BASE_URL + TOKEN_PATH, headers={"Accept": "*/*", "Authorization": f"ApiKey {chave}"})
    except httpx.HTTPError as e:
        raise GarminIndisponivel("O Garmin não respondeu. Tente de novo em instantes.") from e
    if r.status_code in (400, 401, 403, 404):
        raise ChaveRecusada("O Garmin recusou a chave. Confira se ela foi copiada inteira ou gere outra.")
    await _erro_http(r)
    token = r.text.strip()
    await _guardar_token(token, _exp_do_jwt(token))
    return token


async def _checar_pausa() -> None:
    global _pausa_ate, _pausa_lida
    if not _pausa_lida:
        try:
            salvo = await supa.ler_estado("garmin_pausa")
            _pausa_ate = max(_pausa_ate, float((salvo or {}).get("ate", 0)))
            _pausa_lida = True
        except Exception as e:   # sem Supabase (teste no terminal), fica só a memória
            print(f"[garmin] não deu para ler a pausa em api_state: {e!r}", flush=True)
    falta = _pausa_ate - time.time()
    if falta > 0:
        minutos = max(1, round(falta / 60))
        prazo = f"{minutos} min" if minutos < 120 else f"cerca de {round(minutos / 60)} h"
        raise GarminEmPausa(f"O Garmin pediu uma pausa. Tente de novo em {prazo}.")


async def _erro_http(r: httpx.Response) -> None:
    global _pausa_ate
    if r.status_code == 429:
        try:
            espera = float(r.headers.get("Retry-After", ""))
        except ValueError:
            espera = 0
        _pausa_ate = time.time() + max(PAUSA_MINIMA, espera)
        print(f"[garmin] 429 em {r.request.url.path} · Retry-After={r.headers.get('Retry-After')!r}", flush=True)
        try:
            await supa.gravar_estado("garmin_pausa", {"ate": _pausa_ate})
        except Exception as e:
            print(f"[garmin] não deu para guardar a pausa em api_state: {e!r}", flush=True)
        await _checar_pausa()
    if r.status_code >= 500:
        raise GarminIndisponivel("O Garmin está com problemas agora. Tente de novo mais tarde.")
    if r.status_code >= 400:
        raise GarminErro(f"O Garmin respondeu com erro {r.status_code}.")


async def resumo_do_dia(dia: date) -> dict[str, Any] | None:
    await _checar_pausa()
    token = await obter_token()
    for tentativa in range(2):
        try:
            async with httpx.AsyncClient(timeout=30) as c:
                r = await c.get(BASE_URL + RESUMO_PATH, params={"calendarDate": dia.isoformat()},
                                headers={"Accept": "application/json", "Authorization": f"Bearer {token}"})
        except httpx.HTTPError as e:
            raise GarminIndisponivel("O Garmin não respondeu. Tente de novo em instantes.") from e
        if r.status_code == 401 and tentativa == 0:
            _memoria.clear()
            token = await obter_token(forcar=True)
            continue
        if r.status_code in (401, 403):
            raise ChaveRecusada("O Garmin não aceitou mais a chave. Gere uma nova e troque GARMIN_API_KEY.")
        if r.status_code in (204, 404) or not r.content:
            return None
        await _erro_http(r)
        return r.json()
    return None


def _quando(texto: str | None) -> str:
    """lastSyncTimestampGMT vem sem fuso; é GMT. Sem o campo, usa agora."""
    if texto:
        try:
            t = datetime.fromisoformat(texto.replace("Z", "+00:00"))
            if t.tzinfo is None:
                t = t.replace(tzinfo=timezone.utc)
            return t.isoformat()
        except ValueError:
            pass
    return datetime.now(timezone.utc).isoformat()


def _int(x: Any) -> int | None:
    return None if x is None else int(round(float(x)))


async def sincronizar_dia(user_id: str, dia: date) -> dict[str, Any] | None:
    """Grava o gasto do Garmin em daily_logs. Nunca sobrescreve um gasto manual."""
    dto = await resumo_do_dia(dia)
    if not dto:
        return None
    k = kcal_do_resumo(dto)
    ativas, repouso, total = k["ativas"], k["repouso"], k["total"]
    if total is None:
        return None
    garmin = {
        "garmin_active_kcal": ativas,
        "garmin_bmr_kcal": repouso,
        "garmin_synced_at": _quando(dto.get("lastSyncTimestampGMT")),
    }
    filtro = {"user_id": f"eq.{user_id}", "date": f"eq.{dia.isoformat()}"}
    existentes = await supa.selecionar("daily_logs", {**filtro, "select": "id,burned_source"})
    if not existentes:
        novo = await supa.inserir("daily_logs", {
            "user_id": user_id, "date": dia.isoformat(), **garmin,
            "kcal_burned": total, "burned_source": "garmin",
        }, ignorar_duplicado=True, conflito="user_id,date")
        if novo:
            return _resultado(dia, k, garmin, manual=False)
        existentes = await supa.selecionar("daily_logs", {**filtro, "select": "id,burned_source"})
    campos = dict(garmin)
    manual = bool(existentes) and existentes[0].get("burned_source") == "manual"
    if not manual:
        campos.update({"kcal_burned": total, "burned_source": "garmin"})
    await supa.atualizar("daily_logs", filtro, campos)
    return _resultado(dia, k, garmin, manual=manual)


def _resultado(dia: date, k: dict[str, int | None], garmin: dict[str, Any], *, manual: bool) -> dict[str, Any]:
    return {"data": dia.isoformat(), **k, "sincronizado_em": garmin["garmin_synced_at"], "manual": manual}


def kcal_do_resumo(dto: dict[str, Any]) -> dict[str, int | None]:
    ativas = _int(dto.get("activeKilocalories"))
    repouso = _int(dto.get("bmrKilocalories"))
    total = _int(dto.get("totalKilocalories"))
    if total is None and (ativas is not None or repouso is not None):
        total = (ativas or 0) + (repouso or 0)
    return {"total": total, "ativas": ativas, "repouso": repouso}


async def _testar(dia: date) -> None:
    """Teste no terminal, sem gravar nada:  python garmin.py [AAAA-MM-DD]"""
    dto = await resumo_do_dia(dia)
    if not dto:
        print(f"{dia}: o Garmin ainda não tem dados deste dia.")
        return
    k = kcal_do_resumo(dto)
    print(f"{dia}: {k['total']} kcal (ativas {k['ativas']} + repouso {k['repouso']}) "
          f"· sincronizado {_quando(dto.get('lastSyncTimestampGMT'))}")


if __name__ == "__main__":
    import asyncio
    asyncio.run(_testar(date.fromisoformat(sys.argv[1]) if len(sys.argv) > 1 else date.today()))
