"""PYTHONPATH=api python -m unittest discover -s tests"""
from unittest import TestCase
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

import main
import pratos


class Integracoes(TestCase):
    def setUp(self):
        self.uid = str(uuid4())
        self.refeicao = str(uuid4())
        self.client = TestClient(main.app)
        self.enterContext(patch.object(pratos, 'USUARIO', self.uid))
        self.db = self.enterContext(patch.object(pratos, 'supa'))
        self.db.selecionar = AsyncMock(return_value=[{'id': self.refeicao}])
        self.db.gravar_estado = AsyncMock()
        self.db.inserir = AsyncMock()
        self.db.apagar = AsyncMock()
        self.db.ler_estado = AsyncMock()
        self.dados = {'dia': '2026-12-14', 'refeicao': self.refeicao}
        self.payload = {'nome': 'Sopa', 'gramas': 250, 'kcal': 300, 'proteina': 10,
                        'carboidrato': 30, 'gordura': 15}

    def iniciar(self):
        main.app.dependency_overrides[main.usuario_do_app] = lambda: self.uid
        self.addCleanup(main.app.dependency_overrides.clear)
        pedido = self.client.post('/pratos/pedido', json=self.dados).json()
        self.db.ler_estado.return_value = self.db.gravar_estado.call_args.args[1]
        self.payload['codigo'] = pedido['codigo']
        return pedido

    def test_acesso(self):
        self.assertEqual(self.client.post('/pratos/pedido', json=self.dados).status_code, 401)
        self.iniciar()
        self.assertNotIn('codigo', self.db.ler_estado.return_value)
        for campos, status in [({'codigo': 'a'*32}, 403), ({'user_id': self.uid}, 422),
                               ({'gramas': 0}, 422), ({'proteina': -1}, 422)]:
            self.assertEqual(self.client.post('/pratos', json=self.payload | campos).status_code, status)
        self.db.ler_estado.return_value['expira'] = 0
        self.assertEqual(self.client.post('/pratos', json=self.payload).status_code, 403)
        self.db.inserir.assert_not_called()

    def test_mcp(self):
        pedido = self.iniciar()
        msg = {'id': 1, 'jsonrpc': '2.0', 'method': 'tools/list'}
        self.assertEqual(len(self.client.post('/mcp', json=msg).json()['result']['tools']), 1)
        msg.update(method='tools/call', params={'name': 'registrar_prato', 'arguments': self.payload})
        self.assertFalse(self.client.post('/mcp', json=msg).json()['result']['isError'])
        linha = self.db.inserir.call_args.args[1]
        self.assertEqual(linha['id'], pedido['id'])
        self.assertEqual(linha['user_id'], self.uid)
        self.assertEqual(linha['meal_type_id'], self.refeicao)
        self.assertEqual(linha['kcal_100g'], 120)
        self.assertTrue(self.db.inserir.call_args.kwargs['ignorar_duplicado'])
        self.db.apagar.assert_awaited_once()
        self.db.ler_estado.return_value = None
        self.assertEqual(self.client.post('/pratos', json=self.payload).status_code, 403)
        self.db.inserir.assert_awaited_once()

    def test_push_saiu_da_api(self):
        for url in ('/internal/push/pendentes', '/internal/push/supabase/tick'):
            self.assertEqual(self.client.post(url).status_code, 404)
