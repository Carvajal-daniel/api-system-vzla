# Correção Crítica: Recepcionista IA Humanizada, Envio de Pix, Reativação IA, Exclusão de Cliente e Favicon

## 0. Contexto e Regra de Ouro
Os testes manuais apontaram falhas graves na experiência da Recepcionista IA e em pontos de operação do painel. Este documento corrige simultaneamente o **`backend-saaS`** e o **`Fronted`**, preservando a Arquitetura Hexagonal, a blindagem contra alucinação de preços/horários e o suporte Light/Dark Mode.

**Princípio central da Recepcionista IA:**
- A IA **NÃO** pode ser um menu de URA engessado que repete a mesma mensagem em loop.
- O **backend** continua calculando e validando os fatos (vagas reais, preços, regras de sinal, geração de Pix e criação de reserva), mas o **Gemini** deve atuar como uma **recepcionista educada, acolhedora e inteligente**: responde dúvidas sobre serviços/valores/Clube, entende linguagem natural (`"hoje às 19"`, `"pode ser às 18:30?"`, `"?"`, `"cadê o pix?"`), explica quando um horário pedido não está livre e guia até o fechamento.

---

## 1. Correções no Backend (`backend-saaS`)

### 1.1 Saudação Educada e Fim do Pulo Direto para `USUAL_TIME_TAKEN`
- **Problema:** Ao receber `"Oi"` / `"Olá"` / `"Boa tarde"`, o fluxo estava caindo direto em `USUAL_TIME_TAKEN` sem saudação (`"Carvajal, o horário das 18:30... já está preenchido"`).
- **Correção (`deterministic-receptionist.service.ts` e `canonical-templates.service.ts`):**
  1. **Sempre iniciar a primeira resposta da sessão com saudação acolhedora** (`Bom dia, {nome}! Tudo bem?`, `Boa tarde, {nome}! Tudo bem?`, `Boa noite, {nome}! Tudo bem?`).
  2. Quando o cliente mandar apenas cumprimento (`"Oi"`, `"Olá"`, `"Tudo bem?"`), **nunca** dizer que um horário está ocupado antes de ele pedir. Apresentar as vagas disponíveis de hoje com cordialidade (`VIP_SLOTS` / `FREQUENT_SLOTS` / `NEW_WELCOME`), sempre começando pela saudação.
  3. Usar o modelo `USUAL_TIME_TAKEN` **somente** quando o cliente pedir explicitamente um horário específico que está ocupado (ex: *"tem às 18:30?"*), e mesmo assim iniciar com cordialidade (*"Olá, {nome}! Tudo bem? Puxa, o horário das 18:30..."*).
  4. **Corrigir classificação de perfil:** Nunca usar saudação de retorno (*"Bom te ver de volta"*) para `NEW_CLIENT` (`0` visitas concluídas).

### 1.2 IA Conversacional Real (Entender Horários Naturais, Dúvidas e Contexto)
- **Problema:** O interceptador determinístico estava capturando mensagens livres como `"hoje as 19"`, `"pode ser as 18:30?"` e `"?"`, repetindo a mesma lista de horários ou disparando `OFF_TOPIC_1`.
- **Correção (`process-inbound-whatsapp-message.use-case.ts`, `deterministic-receptionist.service.ts`, `scope-shield.service.ts` e `ai-booking-tool-definitions.ts`):**
  1. **Interceptar determinísticamente apenas:**
     - `BLOCKED_CLIENT`;
     - Cumprimento puro na 1ª mensagem (`"oi"`, `"olá"`, `"bom dia"`, etc.);
     - Resposta numérica exata (`"1"`, `"2"`, `"3"`) quando houver `pendingQuestion` e `offerId` ativos e não expirados.
  2. **Todas as demais mensagens dentro do universo da barbearia** (pedidos com horário em texto livre como `"hoje às 19"`, perguntas de disponibilidade como `"pode ser às 18:30?"`, dúvidas sobre preços/serviços/Clube VIP, pedidos de Pix ou interjeições curtas como `"?"`, `"cadê o link?"`, `"não chegou"`) **devem ser processadas pelo agente Gemini (`GeminiBookingAgentAdapter`)** equipado com as tools (`consultar_disponibilidade`, `criar_agendamento`, `gerar_pagamento_clube`, `cancelar_agendamento`, `transferir_para_humano`).
  3. **Ajuste no `scope-shield.service.ts`:**
     - Mensagens curtas de dúvida/continuidade (`"?"`, `"oi?"`, `"como assim?"`, `"e aí?"`, `"pix?"`, `"link?"`) **NUNCA** contam como `OFF_TOPIC`. Se houver cobrança `PENDING_PAYMENT` ativa na sessão, reenviar imediatamente o resumo + código Pix Copia e Cola.
     - Só considerar `OFF_TOPIC` quando o assunto for claramente alheio à barbearia (futebol, política, receitas, código, piadas, *prompt injection*).
  4. **Tom do System Prompt (`ai-booking-tool-definitions.ts`):**
     - Instruir a IA a ser **sempre educada, empática e prestativa** (recepcionista 5 estrelas), responder dúvidas com clareza usando apenas os dados reais do contexto/tools, explicar com gentileza quando o horário pedido não estiver livre (ex: *"Às 18:30 infelizmente já está ocupado com Bruno Almeida, mas tenho às 19:00 livre hoje. Posso reservar esse para você?"*) e conduzir para o fechamento.

### 1.3 Envio Obrigatório dos 2 Balões no Pix e Exposição no DTO da Conversa
- **Problema:** A IA enviava o Balão 1 (*"pague o sinal... com o Pix Copia e Cola a seguir 👇"*), mas o Balão 2 com o código Pix puro não chegava no chat/WhatsApp e o card `PENDING_PAYMENT` não aparecia no painel.
- **Correção (`process-inbound-whatsapp-message.use-case.ts`, `drizzle-ai-booking-context.provider.ts` e `get-whatsapp-conversation-messages.use-case.ts`):**
  1. Garantir que, tanto no fluxo determinístico (opção `"1"`) quanto na chamada de tool do Gemini (`criar_agendamento` com sinal ou `gerar_pagamento_clube` via Pix), quando `pixCopyPaste` for gerado:
     - **Balão 1** seja persistido e enviado com o texto explicativo;
     - **Balão 2** seja persistido na tabela de mensagens da conversa (`whatsapp_messages`) e enviado via Evolution API contendo **exclusivamente** `{pixCopyPaste}` puro (sem markdown em volta, para facilitar cópia com 1 toque).
     - Se o gateway falhar ao gerar o Pix, **nunca** enviar texto prometendo *"Pix a seguir 👇"*; acionar imediatamente `PAYMENT_ERROR` e transbordo humano.
  2. **Incluir `pendingPayment` e `clientSegment` diretamente no retorno de `GET /v1/whatsapp/conversations` e `GET /v1/whatsapp/conversations/:id/messages`:**
     - Retornar `clientSegment` calculado pela regra estrita de 6 estados;
     - Retornar `pendingPayment` (quando existir cobrança `PENDING` vinculada ao cliente/conversa: `{ chargeId, kind: 'DEPOSIT' | 'CLUB', amountCents, expiresAt, pixCopyPaste, checkoutUrl, environment }`) para o card do painel e o botão **"Simular Pagamento Aprovado"** aparecerem instantaneamente sem depender de parsing de metadados.

### 1.4 Correção Definitiva de "Reativar Recepcionista IA" (`resume-ai`)
- **Problema:** Ao clicar em *"Reativar Recepcionista IA"*, o toast de sucesso aparece, mas a conversa continua marcada como `Atendimento Humano` / silenciada.
- **Correção (`manage-whatsapp-conversation-ai-pause.use-case.ts` e `drizzle-whatsapp-conversations.repository.ts`):**
  - Ao chamar `POST /v1/whatsapp/conversations/:id/resume-ai`, limpar **todos** os flags que mantêm a IA pausada:
    - `isAiPaused = false` (ou `aiPausedUntil = null`);
    - `humanHandoff = false` / `status = 'OPEN'` (ou `'BOT'`);
    - Zerar `offTopicStrikeCount = 0` e `misunderstandingCount = 0`;
    - Limpar `handoffReason = null` / `handoffAt = null`.
  - Retornar o objeto atualizado da conversa na resposta HTTP (`200 OK`) para o frontend atualizar o estado imediatamente sem divergência.

### 1.5 Correção do Erro 500 ao Excluir Cliente (`DELETE /clients/:id`)
- **Problema:** Excluir um cliente que possui assinatura do Clube VIP, cobranças ou conversas gera `Internal server error` (violação de FK no PostgreSQL).
- **Correção (`delete-client.use-case.ts` / `drizzle-clients.repository.ts` e `clients.routes.ts`):**
  - Executar a exclusão em transação tratando todas as referências:
    - Cancelar assinaturas ativas/pendentes do cliente (`client_subscriptions`) ou desvincular/remover registros dependentes conforme o schema;
    - Anonimizar/desvincular referências em `whatsapp_conversations`, `whatsapp_outbox` e `payment_charges` (ou preservar registros contábeis/agendamentos com `clientId = null` conforme diz o próprio texto do modal *"Os registros contábeis de agendamentos e recebimentos históricos serão preservados"*);
    - Garantir que nunca retorne `500 Internal Server Error` (se houver impedimento de negócio explícito, retornar `409 Conflict` com mensagem clara em português).

---

## 2. Correções no Frontend (`Fronted`)

### 2.1 Card de Pagamento Pendente + Botão Simular Sandbox e Reativação IA
- **Arquivo (`app/(owner)/owner/whatsapp/page.tsx` e `conversation-receptionist-panels.tsx`):**
  1. Consumir `conversation.clientSegment` e `conversation.pendingPayment` diretamente da API do backend.
  2. Garantir que o `PendingPaymentConversationCard` apareça logo abaixo do cabeçalho da conversa sempre que `pendingPayment` existir, exibindo:
     - Valor, cronômetro regressivo de 15 minutos, botão **"Copiar Pix"** (ou abrir link de cartão) e, em `SANDBOX`, o botão **"Simular Pagamento Aprovado"** via `ConfirmDialog`.
  3. Ao clicar em **"Reativar Recepcionista IA"**, atualizar imediatamente o estado local da lista e da conversa ativa com o retorno de `POST /v1/whatsapp/conversations/:id/resume-ai` e refazer o fetch da conversa para remover o banner amarelo na hora.

### 2.2 Novo `favicon.ico` e Ícone da Aba do Navegador
- **Problema:** O ícone atual (`app/favicon.ico`) está pixelado/ultrapassado.
- **Correção (`app/favicon.ico`, `app/icon.svg` e `app/layout.tsx`):**
  - Substituir o favicon antigo por um **ícone vetorial geométrico minimalista 2D** moderno (ex.: monograma geométrico estilizado da marca **ActiGo** / agenda minimalista em alto contraste, sem nuvens, penas ou envelopes), exportando tanto `app/icon.svg` quanto `app/favicon.ico` nítido para a barra de abas do navegador.

---

## 3. Validação Obrigatória
- **Backend (`backend-saaS`):** `npx tsc --noEmit` e `npx vitest run` passando 100%, incluindo novos testes para:
  1. Saudação `"Oi"` sem disparar `USUAL_TIME_TAKEN` antecipado;
  2. Pergunta de horário natural (`"pode ser às 18:30?"`) e `"?"` não caindo em loop ou `OFF_TOPIC`;
  3. Geração de Pix enviando 2 balões (resumo + código puro) e retornando `pendingPayment` no DTO da conversa;
  4. `resume-ai` destravando `humanHandoff` + `isAiPaused` + strikes;
  5. Exclusão de cliente com assinatura/conversa sem erro 500.
- **Frontend (`Fronted`):** `npx tsc --noEmit`, `npm run check:encoding` e `npm run build` passando sem erros.