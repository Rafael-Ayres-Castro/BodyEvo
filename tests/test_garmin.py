"""PYTHONPATH=api python -m unittest discover -s tests"""
import time
from unittest import TestCase
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

import garmin
import main


class PausaDoGarmin(TestCase):
    """Depois de um 429, a api/ espera o prazo do Garmin mesmo que a hospedagem a reinicie."""

    def setUp(self):
        self.estado = {}
        self.chamadas = 0
        self.uid = '00000000-0000-0000-0000-000000000001'
        banco = self.enterContext(patch.object(garmin, 'supa'))
        banco.ler_estado = AsyncMock(side_effect=lambda k: self.estado.get(k))
        banco.gravar_estado = AsyncMock(side_effect=self.estado.__setitem__)
        self.enterContext(patch.object(garmin, 'chave_api', return_value='GCDC_teste'))
        self.enterContext(patch.object(main, 'USER_ID', self.uid))
        self.enterContext(patch.object(main, '_dias_para_sincronizar', return_value=[garmin.date(2026, 12, 21)]))
        self.enterContext(patch.object(main, 'datetime', **{'now.return_value.hour': 12}))
        main.app.dependency_overrides[main.agendador] = lambda: None
        main.app.dependency_overrides[main.usuario_do_app] = lambda: self.uid
        self.addCleanup(main.app.dependency_overrides.clear)
        cliente = httpx.AsyncClient

        def responder(pedido):
            self.chamadas += 1
            return httpx.Response(429, headers={'Retry-After': '47400'}, request=pedido)
        self.enterContext(patch.object(garmin.httpx, 'AsyncClient',
                                       lambda **k: cliente(transport=httpx.MockTransport(responder), **k)))
        self.reiniciar()
        self.addCleanup(self.reiniciar)
        self.http = TestClient(main.app)

    def reiniciar(self):
        garmin._pausa_ate, garmin._pausa_lida = 0.0, False
        garmin._memoria.clear()

    def test_pausa_sobrevive_ao_reinicio(self):
        r = self.http.post('/internal/garmin/sync')
        self.assertEqual((r.status_code, self.chamadas), (200, 1))
        self.assertIn('cerca de 13 h', r.json()['adiado'])
        self.assertAlmostEqual(self.estado['garmin_pausa']['ate'], time.time() + 47400, delta=5)
        self.reiniciar()
        self.assertIn('adiado', self.http.post('/internal/garmin/sync').json())
        self.assertEqual(self.chamadas, 1)   # não insistiu
        r = self.http.post('/garmin/sync', json={'date': '2026-12-21'})   # no app, a mensagem aparece
        self.assertEqual((r.status_code, self.chamadas), (503, 1))
        self.assertIn('pausa', r.json()['detail'])

    def test_pausa_vencida_volta_a_chamar(self):
        self.estado['garmin_pausa'] = {'ate': time.time() - 1}
        self.http.post('/internal/garmin/sync')
        self.assertEqual(self.chamadas, 1)
