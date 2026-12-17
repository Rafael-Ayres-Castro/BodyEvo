# BodyEvo

App pessoal (PWA) para acompanhar um bulking leve no iPhone: peso, refeições pesadas na balança, macros, check-in semanal com fita e adipômetro, resumo da semana com sugestão de calorias e evolução em gráficos. As regras vêm da planilha `AcompanhamentoPeso.xlsx`.

- **App:** HTML, CSS e JavaScript puro, sem framework e sem build. Publicado no GitHub Pages.
- **Dados:** Supabase (Auth + Postgres + RLS), acessado direto do navegador. Funciona offline: grava primeiro no aparelho e sincroniza depois.
- **`api/`:** uma FastAPI para o Garmin, notificações e registro de pratos pelo ChatGPT. O app funciona sem ela.

```
index.html  style.css  app.js  regras.js  sw.js  manifest.json   → o app (estático)
vendor/  fonts/  icons/                                         → dependências guardadas no projeto
dados/taco.json                                                 → tabela TACO (591 alimentos, por 100 g)
ferramentas/gerar_taco.py                                       → gera dados/taco.json
tests/regras.test.js                                            → testes das regras (node --test)
supabase/001_schema.sql  002_seed.sql  003_dietas.sql      → tabelas, RLS, dados iniciais e dietas
supabase/004_rotina.sql                                        → agendamento de notificações
api/                                                            → FastAPI (Garmin, push e pratos)
.github/workflows/agendador.yml                                 → chama a api/ nos horários
render.yaml                                                     → hospedagem da api/ no Render
design/                                                         → telas de referência
```

## Rodar no computador

```bash
python3 -m http.server 8000
# abra http://localhost:8000
```

Sem `SUPABASE_URL` e `SUPABASE_KEY` em `app.js`, o app roda em **modo local**: não pede login e guarda tudo só no navegador. Serve para testar. Quando você configurar o Supabase e entrar, o que estiver no aparelho sobe para o servidor, desde que o servidor ainda esteja vazio.

Testes das regras da planilha (não precisam de instalar nada):

```bash
node --test
```

## 1. Supabase

1. Crie um projeto em [supabase.com](https://supabase.com). Recomendo um projeto só para o BodyEvo, separado do FastRep; o plano gratuito permite dois.
2. **SQL Editor › New query:** cole `supabase/001_schema.sql` e clique em **Run**. Pode rodar de novo sem problema.
   Depois, do mesmo jeito, rode `supabase/003_dietas.sql` (tabelas `diets` e `diet_days`: cada dieta com metas e refeições próprias, e a dieta de cada dia). Sem ela o app funciona, mas guarda as dietas só no aparelho e avisa na tela Dietas; quando a tabela existir, ele envia sozinho.
3. **Authentication › Users › Add user › Create new user:** coloque seu e-mail e uma senha e marque **Auto Confirm User**. O login do app é por **e-mail e senha**; não precisa de SMTP, de template de e-mail nem de URLs de redirecionamento.
4. **Authentication › Sign In / Providers:** desligue **Allow new users to sign up**. O app não cria contas; só o usuário do passo 3 entra.
5. **Project Settings › API:** copie a *Project URL* e a chave **publishable** para o topo de `app.js`:
   ```js
   const SUPABASE_URL = 'https://xxxx.supabase.co';
   const SUPABASE_KEY = 'sb_publishable_…';
   ```
   A chave publishable é pública por natureza. Quem protege os dados é a RLS: cada linha tem `user_id` e só o dono da sessão lê e grava.
6. **Cadastro com confirmação de e-mail** (a tela de login tem "Criar conta"):
   - *Authentication › Sign In / Providers › Email*: **Allow new users to sign up** e **Confirm email** ligados.
   - *Authentication › URL Configuration*: **Site URL** = `https://rafael-ayres-castro.github.io/BodyEvo/` e a mesma URL em **Redirect URLs**.
   - *Authentication › Emails › SMTP Settings*: o e-mail padrão do Supabase só envia para membros do projeto e poucos por hora. Para outras pessoas se cadastrarem, configure um SMTP próprio (Resend, Brevo…).
   - O link do e-mail confirma a conta. Se ele abrir no Safari e o cadastro foi feito no app instalado, o app mostra "E-mail confirmado" e basta entrar com a senha.
7. Abra o app e entre com o e-mail e a senha. No primeiro acesso, o app cria os parâmetros, a meta de 2.900 kcal, as metas de macros, as 7 refeições e os 16 alimentos. Se preferir criar pelo SQL, use `supabase/002_seed.sql`. A sessão fica salva: não é preciso entrar de novo a cada uso.

## 2. GitHub Pages

1. O repositório é **`Rafael-Ayres-Castro/BodyEvo`**. Ele pode ser público: nenhum segredo vai para o git, e `referencia/` (a planilha com seus dados) fica fora pelo `.gitignore`.
2. Faça o push da branch `main`.
3. **Settings › Pages › Source:** *Deploy from a branch*, branch `main`, pasta `/ (root)`. O `.nojekyll` já está no projeto.
4. O app fica em `https://rafael-ayres-castro.github.io/BodyEvo/`. Todos os caminhos são relativos (sem `/` no começo) para funcionar nesse subcaminho.

**A cada mudança no app, aumente a `VERSAO` em `sw.js`** (`bodyevo-v4` → `bodyevo-v5`…). É ela que faz o iPhone baixar a versão nova. A versão instalada aparece no fim da tela Ajustes.

## 3. iPhone

- Abra a URL do Pages no Safari, toque em **Compartilhar › Adicionar à Tela de Início** e abra o BodyEvo pelo ícone.
- Para testar no iPhone direto do computador, o Safari exige HTTPS (o service worker e as notificações não funcionam em `http://` pela rede local). O jeito mais simples é um túnel:
  ```bash
  python3 -m http.server 8000
  npx localtunnel --port 8000          # ou: cloudflared tunnel --url http://localhost:8000
  ```
  Adicione a URL do túnel às *Redirect URLs* do Supabase enquanto estiver testando.

## 4. `api/` (Garmin e notificações) no Render

O GitHub Pages não roda Python. A `api/` fica no **Render**, no plano gratuito com HTTPS. A hospedagem gratuita desliga a API quando ela fica parada, e o primeiro pedido depois disso leva cerca de 1 minuto. O GitHub Actions sincroniza o Garmin e serve de reserva para os lembretes do Supabase.

1. Em [render.com](https://render.com), escolha **New › Blueprint** e aponte para o repositório. Ele lê o `render.yaml`.
2. Preencha as variáveis (veja `api/.env.example`):
   - `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`: a chave **service-role** fica **só** aqui.
   - `RUMO_USER_ID`: seu UID, em Supabase › Authentication › Users.
   - `GARMIN_API_KEY`: gere a chave pessoal em *Garmin Connect › Configurações › Personal API Token* (`connect.garmin.com/app/settings/personalApiToken`). A chave aparece uma vez só; ela vence em 30, 90 ou 180 dias, ou em 1 ano.
   - `TOKEN_ENCRYPTION_KEY` (opcional, o mesmo esquema do JustRun): chave Fernet; pode ser **a mesma do JustRun**. Com ela, a `GARMIN_API_KEY` pode ser cadastrada cifrada (`python ferramentas/cifrar_chave_garmin.py` gera o texto `gAAAAA…`) e o token de 24 h vai cifrado para o `api_state`.
   - `VAPID_PRIVATE_KEY` e `INTERNAL_TOKEN`: **já gerados** em `api/.env`, que fica fora do git. Copie de lá. A chave VAPID pública correspondente já está em `app.js`.
   - `VAPID_SUBJECT`: `mailto:` com o seu e-mail.
3. Copie a URL do serviço (ex.: `https://rumo-api.onrender.com`) para `API_URL` em `app.js` e aumente a `VERSAO` do `sw.js`.
4. No GitHub, em **Settings › Secrets and variables › Actions**, crie os segredos `RUMO_API_URL` (a URL do passo 3) e `RUMO_INTERNAL_TOKEN` (o mesmo `INTERNAL_TOKEN`).
5. Em **Actions › Agendador › Run workflow**, rode uma vez para testar.

O agendador roda a cada 30 min, das 06:00 às 23:59 de São Paulo:
- **Garmin:** grava `kcal_burned`, as ativas, o repouso e a hora em `daily_logs`. Ele **nunca** sobrescreve um gasto que você informou manualmente.
- **Notificações:** pesagem no horário configurado (no dia de check-in, a mensagem inclui as medidas) e "Seu dia está pronto" no horário do resumo. Cada uma sai no máximo uma vez por dia.

> Repositórios públicos sem nenhum commit por 60 dias têm os workflows agendados desligados pelo GitHub. Se as notificações pararem, reative em Actions.

Para rodar a API no computador:

```bash
cd api && python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
set -a; . ./.env; set +a
uvicorn main:app --reload --port 8001
python garmin.py 2026-12-08   # só consulta o Garmin, sem gravar: confere a chave
```

Endpoints do Garmin usados, conferidos no Swagger oficial e no [cliente Python da Garmin](https://github.com/garmin/connect-personal-api-python):
- `POST /personalapitoken-service/personal-api/personal-api-key/token` com `Authorization: ApiKey …`, que devolve um JWT válido por 24 h;
- `GET /usersummary-service/usersummary/daily?calendarDate=AAAA-MM-DD`, de onde saem `totalKilocalories`, `activeKilocalories`, `bmrKilocalories` e `lastSyncTimestampGMT`.

O botão **Atualizar** (na caixa "Gastas" do Hoje, na folha do Peso e em Ajustes) chama `POST /garmin/sync`, que busca o total do dia até a última sincronização do relógio. Erros: chave ausente ou recusada → 422; Garmin fora do ar ou pedindo pausa → 503; o app mostra a mensagem.

## 5. Notificações no iPhone

1. Instale o app na Tela de Início (iOS 16.4 ou mais novo).
2. Em **Ajustes › Notificações neste aparelho**, toque em *Ativar* e permita.
3. Os interruptores de Lembretes controlam o que a `api/` envia.

## Importar e exportar

- **Importar** (Ajustes › Dados) lê o `.xlsx` no próprio navegador, com o SheetJS em `vendor/`:
  - Configuracao → parâmetros;
  - Diario → peso, gasto e observação;
  - as kcal ingeridas de cada dia viram um item "Importado da planilha";
  - as medidas diárias viram a média semanal do check-in.
- **Exportar** gera o `.xlsx` com as abas Configuracao, Diario e Semanal, nas colunas da planilha, e um `.csv` do diário no padrão do Excel brasileiro (`;` e vírgula decimal).

## Alimentos: TACO e código de barras

- **TACO** (Tabela Brasileira de Composição de Alimentos, 4ª ed., NEPA/UNICAMP): a busca do "Adicionar alimento" e de "Meus alimentos" também mostra os itens da tabela, por 100 g, sem internet. No sheet, um toque copia o item para os seus alimentos e já abre a balança; em "Meus alimentos", abre o formulário preenchido. Itens já copiados aparecem só nos seus alimentos.
  - Os dados vêm dos CSVs do projeto [raulfdm/taco-api](https://github.com/raulfdm/taco-api) (MIT), num commit fixo. Para gerar de novo: `python3 -I ferramentas/gerar_taco.py`.
- **Código de barras** (botão no sheet e no "Novo alimento"): lê o código com a câmera, ou pelo número digitado, e busca no [Open Food Facts](https://world.openfoodfacts.org) (gratuito, sem chave). Abre o formulário preenchido para você conferir com o rótulo antes de salvar. Precisa de internet. Os dados são da comunidade e podem ter erros.
  - No iPhone, a leitura usa a ZXing (`vendor/zxing.min.js`), que só carrega ao abrir o leitor. Onde o navegador tem leitor nativo (`BarcodeDetector`, Android), usa ele.

## Dependências (versões fixas, no projeto)

| Arquivo | Versão | Por quê |
|---|---|---|
| `vendor/zxing.min.js` | @zxing/library 0.23.0 (npm, Apache-2.0, aviso em `vendor/zxing.LICENSE`) | ler código de barras no iPhone, que não tem leitor nativo no navegador |
| `dados/taco.json` | TACO 4ª ed., via raulfdm/taco-api@06e466a | alimentos brasileiros por 100 g, offline |
| `vendor/supabase.min.js` | supabase-js 2.45.4 | banco e login; a mesma versão do FastRep |
| `vendor/xlsx.full.min.js` | SheetJS 0.20.3 (cdn.sheetjs.com) | importar e exportar .xlsx sem servidor; a 0.18.5 do npm tem falha conhecida ao ler arquivos |
| `fonts/plus-jakarta-sans-latin-wght-normal.woff2` | @fontsource-variable 5.1.1 | fonte do design, pesos 200–800, licença OFL |
| `api/requirements.txt` | FastAPI, uvicorn, httpx, pywebpush | só na `api/` |

## Rotina diária e notificações

Ao abrir ou retomar o app, das 7h às 21h59 aparece a pesagem se ainda faltar. A partir das 22h o resumo tem prioridade, mesmo sem refeições. Cada tela automática aparece uma vez por dia, por conta e aparelho, no horário de São Paulo. Nas segundas o check-in de fita e dobra vem depois do diálogo diário. A numeração da semana continua seguindo o início do acompanhamento. O campo de gasto vazio preserva os dados existentes. Um valor informado e confirmado ao fechar o dia prevalece sobre o Garmin.

Para ativar o agendamento no banco, publique a API e execute [004_rotina.sql](supabase/004_rotina.sql) no SQL Editor do Supabase como postgres. A migração habilita pg_cron e pg_net e ajusta o antigo horário padrão de 22h30 para 22h. Confira o endereço do Render no SQL caso use outro serviço. O job verifica os horários a cada minuto e só chama a API nos horários configurados. O código temporário na tabela privada api_state expira em três minutos. A API usa Web Push e a chave VAPID já configurada. A chave única de notifications_sent evita repetições com o GitHub Actions.

Em Ajustes, ative as notificações no aparelho e confira os horários. O toque abre a pesagem ou o resumo. O envio fica limitado à conta RUMO_USER_ID. A entrega pode atrasar se o Render precisar acordar. Para verificar a execução, abra Cron no painel do projeto e confira o job bodyevo-lembretes e as respostas HTTP do pg_net. Para desativar apenas o agendamento no banco, execute `select cron.unschedule('bodyevo-lembretes');`.

## Refeições e foto

No botão **+**, as refeições com bandeira pertencem ao plano da data selecionada e aparecem primeiro. Selecione **Alimento** para itens individuais ou **Prato** para os totais da porção em gramas e kcal. Macros são opcionais. Os gráficos omitem os valores incompletos.

Em **Foto**, copie o pedido, anexe a imagem no ChatGPT e cole o JSON de volta para revisar o prato antes de salvar. O BodyEvo não recebe a imagem e não chama a API da OpenAI.

Para envio automático em um [ambiente do ChatGPT compatível com MCP e escrita](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), conecte o servidor HTTPS `https://rumo-api-cnp3.onrender.com/mcp` com transporte Streamable HTTP, sem OAuth. Habilite a ferramenta `registrar_prato`. Em **Foto → Usar integração direta**, copie o pedido que contém o código temporário e envie com a imagem no chat com o conector habilitado. Confira o peso e as estimativas antes de autorizar a gravação. Ao voltar, a tela de espera consulta apenas o item reservado. Se a tela fechar, a sincronização normal também traz o prato.

- `POST /pratos/pedido` exige o JWT do app e recebe dia em AAAA-MM-DD e refeicao (UUID ou null para Outros). O servidor valida a conta e a refeição antes de reservar o ID.
- `POST /pratos` e a ferramenta MCP usam os mesmos dados de entrada. Exemplo de formato com um código fictício

```json
{"codigo":"00000000000000000000000000000000","nome":"Arroz com frango","gramas":350,"kcal":500,"proteina":30,"carboidrato":50,"gordura":20}
```

O código autoriza uma única inclusão por até 15 minutos. Gerar outro substitui o anterior. Fechar a tela não invalida o código. Nunca envie chaves de serviço, senhas nem tokens de sessão ao chat.

## Evolução no plano

Escolha 7 dias, 30 dias ou o plano todo. Arraste o seletor de data para comparar o peso com as calorias e cada macro. Cada série tem sua escala. O ritmo compara as médias dos sete primeiros e dos sete últimos dias completos após pelo menos 14 dias.

Em **Gordura corporal**, a [fórmula RFM para adultos](https://pubmed.ncbi.nlm.nih.gov/30030479/) usa altura, cintura acima do quadril e sexo. O resultado é uma estimativa. As leituras e o perfil RFM ficam neste aparelho por conta e são perdidos ao limpar o armazenamento local. A medida abdominal do check-in continua separada.

Testes locais com as dependências de api/ instaladas

```sh
node --test
PYTHONPATH=api python -m unittest discover -s tests
```
