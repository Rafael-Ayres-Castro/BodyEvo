# BodyEvo — 3 logos (conceitos)

**Escolhido: G · Diagonal.** Verde na base (o que entra), laranja no topo (o que queima). Está em uso nos ícones do app (`icons/`):

- `apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`: símbolo sobre fundo branco opaco (o iPhone arredonda sozinho e não aceita transparência).
- `icon-maskable-512.png`: o mesmo desenho reduzido para a zona segura do Android.
- `icon.svg` (favicon): o mesmo símbolo num quadrado branco arredondado.
- Fontes em `g-diagonal/` (`g-diagonal-app-icon.svg`, `g-diagonal-maskable.svg`, `g-diagonal-simbolo.svg`, PNG 1024). Cores: verde `#22A565`, laranja `#FF5A1F`.
- Os arquivos levam `?v=2` em `index.html`, `manifest.json` e `sw.js` para o iOS não reaproveitar o ícone antigo. Ao trocar de novo, suba o número.

Os conceitos anteriores (A, B, C) ficam abaixo só como histórico.

`visao-geral.png` mostra os três lado a lado: ícone do app, logo com o nome e os tamanhos 64/32/16 px.

| Pasta | Conceito | Ideia |
|---|---|---|
| `a-camadas/` | Camadas | Um torso em V feito de camadas: o corpo construído semana a semana. |
| `b-empilhado/` | B empilhado (recomendado) | Um B cujo bojo de baixo é maior: o crescimento dentro da letra. |
| `c-aneis/` | Anéis | Anéis que crescem do mesmo ponto: devagar, a partir de uma base fixa. |

Em cada pasta:

- `*-simbolo.svg`: o desenho original, em preto.
- `*-simbolo-mono-7c4deb.svg`: no violeta do app (`#7C4DEB`).
- `*-simbolo-black.svg` e `*-simbolo-white.svg`: preto e branco (o branco serve para fundo escuro).
- `*-simbolo-app-icon.svg`: ícone do app (branco sobre violeta).
- `*-horizontal*.svg`: símbolo + nome "BodyEvo", nas mesmas cores.
- `.png`: as mesmas versões em 512 e 1024 px (símbolos) e 1200 px de largura (horizontais).

O nome usa a Plus Jakarta Sans Bold (a fonte do app, licença OFL, que permite uso em logo), convertida em contornos.
