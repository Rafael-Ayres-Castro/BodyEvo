"""Cifra a chave pessoal do Garmin para guardar em GARMIN_API_KEY (Render ou api/.env).

Mesmo esquema do JustRun: Fernet com TOKEN_ENCRYPTION_KEY. Use a mesma TOKEN_ENCRYPTION_KEY
do JustRun (ou deixe este script gerar uma nova) e cadastre as duas variáveis na api/.

    python ferramentas/cifrar_chave_garmin.py

Pede a chave sem mostrar na tela e imprime só o texto cifrado (gAAAAA…).
"""

import getpass
import os
import sys

from cryptography.fernet import Fernet

chave_fernet = os.environ.get("TOKEN_ENCRYPTION_KEY", "").strip() or getpass.getpass(
    "TOKEN_ENCRYPTION_KEY (Enter para gerar uma nova): ").strip()
if not chave_fernet:
    chave_fernet = Fernet.generate_key().decode()
    print(f"\nTOKEN_ENCRYPTION_KEY gerada (guarde e cadastre na api/):\n{chave_fernet}\n")

try:
    f = Fernet(chave_fernet.encode())
except ValueError:
    sys.exit("TOKEN_ENCRYPTION_KEY inválida: precisa ser uma chave Fernet (44 caracteres, base64).")

chave_garmin = getpass.getpass("Chave pessoal do Garmin (GCDC_…): ").strip()
if not chave_garmin:
    sys.exit("Nenhuma chave informada.")

print(f"\nGARMIN_API_KEY (cifrada):\n{f.encrypt(chave_garmin.encode()).decode()}")
