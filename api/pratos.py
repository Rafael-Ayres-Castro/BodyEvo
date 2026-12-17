"""Um pedido ativo por vez para a conta pessoal. A foto fica no ChatGPT."""
import hashlib
import os
import secrets
import time
from datetime import date
from uuid import UUID, uuid4

from fastapi import HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

import supa

CHAVE = "foto_pendente"
USUARIO = os.getenv("RUMO_USER_ID", "")


class Pedido(BaseModel):
    dia: date
    refeicao: UUID | None


class Prato(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)
    codigo: str = Field(pattern=r"^[a-f0-9]{32}$")
    nome: str = Field(min_length=1, max_length=100)
    gramas: float = Field(ge=0.001, le=10000, strict=True)
    kcal: float = Field(gt=0, le=30000, strict=True)
    proteina: float = Field(ge=0, le=10000, strict=True)
    carboidrato: float = Field(ge=0, le=10000, strict=True)
    gordura: float = Field(ge=0, le=10000, strict=True)


def digest(codigo):
    return hashlib.sha256(codigo.encode()).hexdigest()


async def iniciar(pedido: Pedido, uid: str):
    if not USUARIO or uid != USUARIO:
        raise HTTPException(403, "Conta sem integração.")
    if pedido.refeicao and not await supa.selecionar("meal_types", {
        "user_id": f"eq.{uid}", "id": f"eq.{pedido.refeicao}", "select": "id",
    }):
        raise HTTPException(409, "Sincronize a refeição primeiro.")
    codigo = secrets.token_hex(16)
    entrada = str(uuid4())
    await supa.gravar_estado(CHAVE, {
        "hash": digest(codigo), "id": entrada, "uid": uid,
        "expira": time.time() + 900, **pedido.model_dump(mode="json"),
    })
    return {"codigo": codigo, "id": entrada}


async def registrar(prato: Prato):
    if max(prato.proteina, prato.carboidrato, prato.gordura) > prato.gramas:
        raise HTTPException(422, "Confira as quantidades em gramas.")
    h = digest(prato.codigo)
    pedido = await supa.ler_estado(CHAVE)
    if (not USUARIO or not pedido or pedido["uid"] != USUARIO or pedido["expira"] <= time.time()
            or not secrets.compare_digest(pedido["hash"], h)):
        raise HTTPException(403, "Código inválido, expirado ou já utilizado.")
    escala = 100 / prato.gramas
    linha = {
        "id": pedido["id"], "user_id": USUARIO, "date": pedido["dia"], "meal_type_id": pedido["refeicao"],
        "food_name": prato.nome + " · estimativa", "grams": prato.gramas,
        "kcal_100g": prato.kcal * escala, "protein_100g": prato.proteina * escala,
        "carb_100g": prato.carboidrato * escala, "fat_100g": prato.gordura * escala,
    }
    # Mesmo com dois envios simultâneos, o id reservado só admite uma inserção.
    await supa.inserir("meal_entries", linha, ignorar_duplicado=True, conflito="id")
    await supa.apagar("api_state", {"key": f"eq.{CHAVE}", "value->>hash": f"eq.{h}"})
    return {"status": "registrado"}


# MCP Streamable HTTP sem estado. Uma ferramenta de escrita, sem leitura do diário.
FERRAMENTA = {
    "name": "registrar_prato",
    "description": ("Salva a estimativa de um prato no BodyEvo. Use o código temporário fornecido "
                    "pelo usuário e os totais do prato em gramas e kcal. Confirme antes de gravar."),
    "inputSchema": Prato.model_json_schema(),
    "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
}


async def mcp(mensagem: dict):
    metodo = mensagem.get("method")
    resposta = {"jsonrpc": "2.0", "id": mensagem.get("id")}
    if mensagem.get("jsonrpc") != "2.0" or not isinstance(metodo, str):
        return {**resposta, "error": {"code": -32600, "message": "Invalid Request"}}
    if "id" not in mensagem:
        return Response(status_code=202)
    params = mensagem.get("params") or {}
    if not isinstance(params, dict):
        return {**resposta, "error": {"code": -32602, "message": "Invalid params"}}
    if metodo == "initialize":
        resultado = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                     "serverInfo": {"name": "BodyEvo", "version": "1.0"}}
    elif metodo == "ping":
        resultado = {}
    elif metodo == "tools/list":
        resultado = {"tools": [FERRAMENTA]}
    elif metodo == "tools/call" and params.get("name") == FERRAMENTA["name"]:
        try:
            await registrar(Prato.model_validate(params.get("arguments")))
            texto, erro = "Prato registrado no BodyEvo.", False
        except ValidationError:
            texto, erro = "Revise o código e os totais do prato.", True
        except HTTPException as exc:
            texto, erro = exc.detail, True
        resultado = {"isError": erro, "content": [{"type": "text", "text": texto}]}
    else:
        return {**resposta, "error": {"code": -32601, "message": "Method not found"}}
    return {**resposta, "result": resultado}
