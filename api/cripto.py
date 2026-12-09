"""Criptografia dos segredos do Garmin, com Fernet — o mesmo esquema do JustRun (app/cripto.py).

TOKEN_ENCRYPTION_KEY é a chave Fernet (pode ser a mesma do JustRun). Com ela:
  - GARMIN_API_KEY pode ficar cifrada na variável de ambiente (texto que começa com "gAAAAA");
  - o token de 24 h que a api/ guarda em public.api_state vai cifrado.
Sem ela, GARMIN_API_KEY precisa estar em texto puro e o token é guardado como veio.

Para cifrar a chave:  python ferramentas/cifrar_chave_garmin.py
"""

from __future__ import annotations

import os
from functools import lru_cache

from cryptography.fernet import Fernet, InvalidToken

PREFIXO_FERNET = "gAAAAA"   # todo token Fernet (versão 0x80) começa assim em base64


class CriptoIndisponivel(RuntimeError):
    pass


def _chave() -> str:
    return os.environ.get("TOKEN_ENCRYPTION_KEY", "").strip()


@lru_cache
def _fernet(chave: str) -> Fernet:
    try:
        return Fernet(chave.encode())
    except (ValueError, TypeError) as e:
        raise CriptoIndisponivel("TOKEN_ENCRYPTION_KEY inválida (gere uma com Fernet.generate_key()).") from e


def disponivel() -> bool:
    return bool(_chave())


def parece_cifrado(texto: str) -> bool:
    return texto.strip().startswith(PREFIXO_FERNET)


def cifrar(texto: str) -> str:
    if not disponivel():
        raise CriptoIndisponivel("TOKEN_ENCRYPTION_KEY não configurada.")
    return _fernet(_chave()).encrypt(texto.encode()).decode()


def decifrar(texto: str | None) -> str | None:
    """None se não houver texto, se faltar a chave ou se ele foi cifrado com outra chave."""
    if not texto or not disponivel():
        return None
    try:
        return _fernet(_chave()).decrypt(texto.strip().encode()).decode()
    except InvalidToken:
        return None
