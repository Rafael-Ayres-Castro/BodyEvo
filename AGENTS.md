# BodyEvo — notas para quem for mexer no código

PWA pessoal de bulking (um usuário). JS puro, sem build. Modelo do FastRep (`~/dev/FastRep/serie-pwa`).

- O app se chamava Rumo. As chaves de armazenamento (`rumo.cache`, `rumo.auth`, `rumo.fila`…) e os nomes de infraestrutura (`rumo-api`, `RUMO_*`) continuam assim de propósito: trocar as chaves apaga a sessão e os dados do aparelho. "Rumo aos X kg" no resumo é frase, não o nome.

- Regras da planilha: só em `regras.js` (funções puras) + `tests/regras.test.js` (`node --test`). Cite a coluna da planilha (`referencia/AcompanhamentoPeso.xlsx`, fora do git) ao mexer numa regra.
- `app.js` em seções: 1 dados (único lugar que fala com o Supabase) · 2 fila offline · 3 estado/utilidades · 4 telas (`renderX`) · 5 navegação/eventos.
- Eventos por delegação: `data-acao` (clique, mapa `ACOES`), `data-campo` (input, `CAMPOS`), `data-muda` (change, `MUDANCAS`). Campos digitáveis atualizam só os dependentes para não perder o foco.
- `daily_logs` é enviado só com as colunas alteradas (`salvarDia`): a api/ grava as colunas `garmin_*` e nunca sobrescreve `burned_source='manual'`.
- Cores e medidas só por variáveis em `:root` (`style.css`). Valores visuais vêm de `design/*.dc.html` (o bloco "Polimento" do `<helmet>` sobrescreve os anteriores).
- Toda entrega: aumentar `VERSAO` em `sw.js`.
- Git: ao terminar qualquer mudança, fazer commit e push automático (sem pedir confirmação) para `https://github.com/Rafael-Ayres-Castro/BodyEvo.git`, branch `main`. Autorização permanente do usuário.
- Login por e-mail e senha (`signInWithPassword`) e cadastro pela tela de login (`signUp` com confirmação de e-mail, `emailRedirectTo` = a própria página, PKCE). Sem OTP e sem magic link. A RLS isola os dados por `user_id`; O Garmin na api/ continua só para `RUMO_USER_ID` (a chave é pessoal).
- Garmin: endpoints e campos confirmados no Swagger oficial (ver `api/garmin.py`). Não inventar outros. A `GARMIN_API_KEY` pode vir cifrada com Fernet (`TOKEN_ENCRYPTION_KEY`, o mesmo esquema e a mesma chave do JustRun; `api/cripto.py`); o token de 24 h vai cifrado para `api_state`.
- Planos (tabela `diets`): período `started_on`→`ends_on` (só um por dia; `definirPeriodo` faz o outro ceder), objetivo em `goals` (nomes das colunas de `settings`, que vira só o padrão), metas e refeições. `cfg()` usa o objetivo do plano de hoje; início e semanas/check-in continuam de `settings.start_date`. Resultado: `R.resumoPlano`. Ajustes não tem mais objetivo, metas nem refeições.
- Push: só no Supabase (`supabase/004_push.sql` + Edge Function `lembretes-push`), para todas as contas; nada na api/ nem no GitHub Actions. O horário sai de `settings` e `meal_types.default_time` na hora do envio, então mudar o horário já reagenda. A chave única (`user_id`, `kind`, `date`) de `notifications_sent` evita repetição. VAPID privada no Vault, nunca no git.
- Linha do tempo (Hoje): arrastar uma refeição prevista grava `meal_types.default_time`; uma já registrada, o `created_at` dos itens do dia (`definirHorario`). Agrupamento e faixa de horas em `regras.js`. Na pasta aberta, puxar o cartão tira a refeição do grupo (`tirarDaPasta`): o cartão no dedo é uma cópia solta (`.lt-voo`), e o original fica no DOM até soltar, senão o iPhone perde o toque.
- Refeição do plano mudada só num dia: `meals[].days[AAAA-MM-DD]` em `diets` (jsonb, sem coluna nova; lista vazia = esvaziada). Ler com `itensDaDieta(d, mealId, dia)` e gravar com `mudarDiaDoPlano`. A tela da refeição é sempre editável e nada conta nas calorias até confirmar.
- Gráficos só na aba Evolução (`graficoHTML`), sem ponto fixo: cursor, ponto e dica existem apenas durante o toque. Nunca dois eixos y no mesmo painel.
- Toque tátil no gráfico: `tocarPonto`. No iPhone (iOS 26.5+) só funciona com o dedo cruzando o meio do `<input switch>` invisível (`ligarToqueIOS`); não cancelar o `touchmove` ali, isso desliga o toque.
- Registro por foto: a IA é externa. O prompt (`promptFoto`) e o leitor ficam juntos em `regras.js`; o exemplo do prompt tem de passar no leitor (há teste). `lerRespostaFoto` valida e só então a refeição é gravada, sempre com Desfazer.
- Tema escuro: só troca tokens em `@media (prefers-color-scheme: dark)`. Token de sombra nunca pode ser `none` (invalida as listas de `box-shadow`). Fundo `var(--texto)` pede texto `var(--sobre-texto)`; bloco escuro nos dois temas usa `--bloco`/`--sobre-bloco`.
- Alimentos externos só preenchem, nunca gravam sozinhos no histórico: TACO (`dados/taco.json`, gerado por `ferramentas/gerar_taco.py`, não editar à mão) e Open Food Facts (`buscarCodigoBarras`, `world.openfoodfacts.org/api/v2/product/{código}`, campos `*_100g`). A ZXing (`vendor/zxing.min.js`) carrega só ao abrir o leitor.

## Interface e animações

Consulte automaticamente as quatro skills locais em `.agents/skills/` somente ao implementar mudanças na interface do app BodyEvo, como alterações de layout, aparência, navegação, gestos ou animações. Em tarefas mistas, use as skills apenas na parte que altera a interface.

Não acione essas skills em análises sem implementação, documentação, configuração, testes ou mudanças internas que preservem a interface, mesmo ao editar `app.js` ou `style.css`.

- [apple-design](.agents/skills/apple-design/SKILL.md) orienta gestos, navegação e resposta visual ao toque.
- [design-taste-frontend](.agents/skills/design-taste-frontend/SKILL.md) orienta hierarquia visual, tipografia e espaçamento.
- [emil-design-eng](.agents/skills/emil-design-eng/SKILL.md) orienta estados dos componentes e microinterações.
- [animate](.agents/skills/animate/SKILL.md) ajuda a decidir quando animar e como implementar o movimento.

Preserve o JS puro, as referências visuais do BodyEvo e as variáveis de `style.css`. Respeite `prefers-reduced-motion` ao implementar animações.
