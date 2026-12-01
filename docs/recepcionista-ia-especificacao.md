# Recepcionista IA: Concierge 5 Estrelas, Motor de Hábito, Blindagem de Escopo e Pagamentos (`backend-saaS`)

## 0. Como Trabalhar (Fluxo Obrigatório de Execução)
- Siga estritamente a **Arquitetura Hexagonal** já existente no `backend-saaS`: regras de negócio puras no **domínio** e **aplicação**; persistência (Drizzle), mensageria (**Evolution API**) e gateways (**Asaas / Mercado Pago / Sandbox**) em **adapters**.
- **Antes de escrever código:** leia a implementação atual (`src/modules/whatsapp/infra/ai/drizzle-ai-booking-context.provider.ts`, `ai-booking-agent.port.ts`, `ai-booking-tool-definitions.ts`, casos de uso de agendamento e os módulos `payments` / `finance`), apresente um plano curto de alteração e aponte eventuais conflitos com esta especificação.
- **Implemente em 4 entregas incrementais**, seguindo exatamente a ordem abaixo. Ao final de cada entrega, execute `npx tsc --noEmit` e `npx vitest run`, apresente um resumo objetivo do que foi alterado e aguarde aprovação antes de avançar para a próxima etapa:
  1. **Entrega 1:** Segmentação de clientes (6 estados) e motor preditivo de hábito e horários (Seções 2 e 3).
  2. **Entrega 2:** Motor conversacional determinístico, templates canônicos, blindagem de escopo e transbordo humano (Seção 4).
  3. **Entrega 3:** Porta `PaymentGatewayPort`, `SandboxPaymentAdapter`, fluxo de sinal Pix (`PENDING_PAYMENT` 15 min) e expiração/pagamento tardio (Seções 5 e 6).
  4. **Entrega 4:** Adapters reais **Asaas** e **Mercado Pago** (Pix + Assinatura Clube VIP Cartão/Pix), Webhook unificado com *Transactional Outbox* e simulador Sandbox (Seções 5 e 6).
- Os testes unitários e de integração da **Seção 7** devem acompanhar cada entrega correspondente.
- Não invente campos, endpoints ou estados que não existam no banco sem criar a respectiva migração Drizzle. Confirme os contratos atuais das APIs do Asaas e Mercado Pago antes de implementar os adapters.

---

## 1. Princípios Invioláveis
1. **Determinismo no Backend:** O backend decide o perfil do cliente, os horários livres, os preços, a exigência de sinal e o template da resposta. A IA (Gemini) atua apenas interpretando a intenção do usuário e extraindo parâmetros estruturados.
2. **Zero Alucinação de Dados:** Horários, datas, valores, nomes de serviços/profissionais, links e códigos Pix são injetados exclusivamente por templates renderizados no backend. Um validador bloqueia qualquer resposta que contenha valores ou horários ausentes no contexto do turno.
3. **Isolamento Multi-Tenant:** Toda leitura, escrita, webhook e simulação é estritamente isolada por `companyId`.
4. **Fuso Horário e Moeda:** Todas as comparações de data/hora (`now`, períodos, `leadTime`, expiração) respeitam o fuso horário configurado da empresa. Todos os valores monetários são armazenados e calculados como inteiros em **centavos**.
5. **Idempotência:** Webhooks repetidos de mensagem (Evolution API) ou de pagamento (Asaas/Mercado Pago) nunca geram agendamentos duplicados, cobranças extras ou mensagens repetidas.
6. **Compatibilidade Evolution API:** Não utilize botões interativos ou listas nativas da API Oficial da Meta (que falham em clientes WhatsApp Web/Desktop via Evolution) nem lógica de template pago de janela de 24h. Utilize **texto limpo com opções numeradas (`1️⃣`, `2️⃣`, `3️⃣`)**.

---

## 2. Segmentação de Clientes (Precedência Estrita)

O backend deve classificar o cliente em **exatamente um** dos 6 estados abaixo, avaliados rigorosamente nesta ordem:

| Ordem | Estado | Critério no Banco | Regra de Negócio e Atendimento |
| :---: | :--- | :--- | :--- |
| **1** | `BLOCKED_CLIENT` | Cliente marcado como bloqueado no cadastro da empresa | Bloqueia qualquer criação automática de reserva ou venda de Clube. Transfere cordialmente para atendimento humano **sem jamais expor o motivo interno**. |
| **2** | `VIP_SUBSCRIBER` | Assinatura do Clube VIP ativa e dentro da data de vigência | **Isento de sinal**, inclusive quando agendar dia ou serviço fora da cobertura do plano (caso em que paga valor avulso sem sinal). **Nunca mencionar "créditos"** — tratar apenas como vigência e cobertura do plano. |
| **3** | `CLUB_EXPIRED` | Possui assinatura anterior vencida, cancelada ou não renovada | Perde benefícios VIP: paga valor avulso e **deve pagar o sinal via Pix normalmente** caso a empresa exija sinal nas regras. A IA informa o vencimento com elegância, mostra vagas de **hoje** e oferece renovar ou agendar pagando o sinal. |
| **4** | `FREQUENT_CLIENT` | Sem assinatura ativa e com $\ge 2$ visitas concluídas (`COMPLETED`) | Aplica motor de hábito, exibe preços transparentes e exige sinal conforme regra da empresa. |
| **5** | `RETURNING_ONCE` | Sem assinatura ativa e com exatamente `1` visita concluída (`COMPLETED`) | Acolhe como cliente que já conhece a casa, mas **não afirma hábito de horário ou turno**. |
| **6** | `NEW_CLIENT` | `0` visitas concluídas e sem assinatura | Saudação explicativa de boas-vindas com menu rápido numerado (`1️⃣`, `2️⃣`, `3️⃣`), sem citar nomes de profissionais na chegada. |

---

## 3. Motor de Hábito, Prioridade "Hoje-Primeiro" e Reserva Atômica

### 3.1 Cálculo de Hábito
- Analisar os últimos **8 atendimentos** com status `COMPLETED` do cliente naquela empresa, convertidos para o fuso horário da unidade.
- **`preferredPeriod`:** Classificar cada visita em `MORNING` (`06:00–11:59`), `AFTERNOON` (`12:00–17:59`) ou `NIGHT` (`18:00–22:00`). Exigir **$\ge 2$ visitas** e **$\ge 50\%$** de concentração no mesmo período para considerar hábito válido. Em caso de empate, vence o período da visita mais recente.
- **Janela Habitual:** Calcular a mediana dos minutos do dia **apenas entre as visitas dentro do período dominante**, aplicando janela prioritária de **$\pm 60$ minutos**.
- **Profissional e Serviço Preferidos:** Moda do histórico recente (empate resolvido pelo mais recente), ignorando profissionais ou serviços desativados.
- Se não houver hábito válido (`preferredPeriod: null`), não afirmar preferência de turno e buscar os próximos horários livres do dia.

### 3.2 Cálculo de Vagas (`proactiveSlots`)
- Retornar de **1 a 3 vagas reais**, respeitando `now`, antecedência mínima configurada (`leadTime`, padrão `60 min`), expediente, folgas, bloqueios, reservas `CONFIRMED` e `PENDING_PAYMENT` ativas e a duração total do serviço.
- **Espaçamento:** As opções sugeridas devem ter intervalo mínimo igual à duração do serviço (evitando oferecer `15:00`, `15:15` e `15:30` juntos).
- **Ordem de Prioridade (Regra Hoje-Primeiro):**
  1. **Hoje**, com o profissional preferido, dentro da janela habitual ($\pm 60$ min).
  2. **Hoje**, com o profissional preferido, em outros horários livres do dia.
  3. Se o profissional preferido não tiver mais vagas hoje: verificar vagas **hoje** com outro profissional habilitado (acionando o aviso transparente de troca de profissional).
- **Horário Habitual Ocupado Hoje:** Se o horário habitual (ex: `16:00`) estiver ocupado hoje, mostrar as demais vagas livres **de hoje** e perguntar *"ou prefere que eu veja amanhã?"*.
- **Amanhã e Próximos Dias:** Vagas de amanhã só aparecem na primeira resposta quando **hoje estiver 100% lotado**. Se amanhã também estiver lotado, buscar o próximo dia livre em até **14 dias**; se não houver vagas no período, encaminhar para atendimento humano.
- **Pedido Explícito:** Quando o cliente informar explicitamente um dia/turno/horário (ex: *"amanhã às 15h"*), o pedido dele prevalece sobre a regra "hoje primeiro".

### 3.3 Sessão, Oferta e Regra de Substituição de Reserva
- Persistir na sessão conversacional: `pendingQuestion` (`MENU` | `SLOT` | `REPLACE` | `PAYMENT_METHOD`), `offerId`, `offeredSlots` (com `slotId`, `collaboratorId`, `serviceId`, `startAt`, `priceCents`, `depositCents`, `isCoveredByClub`) e `expiresAt` (`now + 20 minutos`).
- Respostas curtas (`"1"`, `"2"`, `"3"`) são resolvidas exclusivamente contra o `pendingQuestion` e o `offerId` vigentes. Se `expiresAt < now`, atualizar as vagas e enviar `OFFER_EXPIRED`.
- **Concorrência:** Sempre revalidar disponibilidade e criar o agendamento dentro de transação atômica com lock (`createWithLock`). Dois clientes nunca podem reservar o mesmo horário.
- **Agendamento Futuro Ativo (`HAS_APPOINTMENT`):** Se o cliente já tiver reserva futura `CONFIRMED`, avisar primeiro e perguntar se deseja **manter** ou **substituir**. Pela regra de agendamento único ativo, **o agendamento antigo só é cancelado depois que o novo estiver `CONFIRMED`** (se o novo falhar ou o Pix expirar, o antigo permanece intacto).
- **Aproveitamento de Sinal na Substituição:** Se o agendamento anterior já tinha sinal pago, transferir o crédito do sinal para o novo agendamento; se o novo sinal for maior, gerar cobrança Pix apenas da diferença; se for menor, encaminhar para ajuste humano.

---

## 4. Regras Conversacionais e Modelos Canônicos

### 4.1 Diretrizes de Formatação e Tom (Padrão Concierge 5 Estrelas)
- **1 balão consolidado por turno** (única exceção: o código Pix Copia e Cola puro vai em um 2º balão separado para permitir cópia com 1 toque no celular).
- **Saudação Contextual (`{saudacao}`):** `Bom dia`, `Boa tarde` ou `Boa noite` conforme o fuso da empresa, exibida **apenas na primeira mensagem** da sessão (omitida nos turnos seguintes).
- **Intenção Direta Antes do Menu:** Se a primeira mensagem já contiver um pedido claro (ex: *"Quero corte e barba amanhã às 15h"*), pular o menu inicial e atender diretamente.
- **Regra Anti-Repetição:** Nunca repetir explicações gerais de plano ou sinal já enviadas nas últimas 4 mensagens. Preços, sinal da operação atual, prazos e avisos de cancelamento sempre aparecem.
- **Variáveis e Renderização:**
  - `{vagas}`: lista de 1 a 3 opções reais numeradas (`1️⃣ *Hoje às 15:00*`). Nunca exibir opção vazia.
  - Linhas entre colchetes `[...]` são condicionais: renderizar apenas quando a condição for verdadeira, removendo os colchetes.
  - Evitar artigos de gênero antes de `{profissional}` (usar *"com {profissional}"* em vez de *"com o/a"*).
  - Em qualquer modelo que exiba `{vagas}`, garantir que o valor do serviço (e do sinal, quando aplicável) esteja visível antes das opções caso ainda não tenha sido informado na oferta atual.

### 4.2 Templates Canônicos (`ai-booking-tool-definitions.ts`)

#### `[NEW_WELCOME]` — Cliente Novo (Saudação Inicial)
```text
{saudacao}, {nome}! Seja muito bem-vindo(a) à *{casa}* 💈

Sou o assistente virtual da casa e resolvo tudo com você por aqui mesmo, sem fila de espera.

Como é a sua primeira vez por aqui, escolha como prefere começar (responda com o *número*):
1️⃣ *Agendar horário agora* — escolhemos o serviço e já te mostro as vagas livres.
2️⃣ *Conhecer o Clube VIP* — explico como funciona nosso plano mensal com economia e sem sinal.
3️⃣ *Ver serviços e valores* — envio nossa tabela de preços e duração.

💬 *Dica:* Se já souber o que quer, pode escrever direto. Ex: _"Quero fazer corte e barba amanhã às 15h"_.
📲 *Fotos da equipe e grade completa:* {publicBookingUrl}
```

#### `[NEW_BOOK]` — Resposta à Opção 1 do Cliente Novo
```text
Perfeito, {nome}! Para eu te mostrar os melhores horários, me diga só *qual serviço* você deseja e *qual dia e turno* prefere (ex: hoje à tarde ou amanhã de manhã).
```

#### `[NEW_CLUB]` — Resposta à Opção 2 do Cliente Novo (Apenas 1 plano em destaque)
```text
No *Clube VIP*, você paga uma mensalidade fixa, garante seus atendimentos com economia e nunca precisa pagar sinal para reservar.

👑 *{rotuloDestaque}:* *{planoNome}* por *{planoValor}/mês* ({beneficiosDoPlano}).

Você gostaria de *assinar o Clube* agora ou prefere *agendar uma visita avulsa* primeiro para conhecer nosso trabalho?
```
*(Nota: `{rotuloDestaque}` usa `"Plano mais escolhido"` apenas se houver base de assinantes confirmando; caso contrário, usa `"Nossa sugestão"`).*

#### `[SERVICES]` — Resposta à Opção 3 ou Pedido de Catálogo
```text
Aqui estão nossos principais serviços:
{listaServicos}

Qual deles você gostaria de agendar? É só me dizer o serviço e o horário (ou escolher pela agenda online: {publicBookingUrl}).
```

#### `[RETURNING_ONCE]` — Cliente com 1 Visita Anterior
```text
{saudacao}, {nome}! Que bom ter você de volta à *{casa}* 💈

Quer repetir *{servico}* (*{valor}*) com *{profissional}* hoje? Ainda temos estes horários livres *hoje*:
{vagas}
[Para reservar, há um sinal de *{valorSinal}* via Pix.]

Responda com o *número da opção* para confirmar hoje, ou *prefere que eu veja amanhã*?
Agenda online: {publicBookingUrl}
```

#### `[VIP_SLOTS]` — Assinante Clube VIP Ativo
```text
{saudacao}, {nome}! Seu *Clube VIP* está ativo 👑

[Como você costuma agendar no período da *{periodoHabitual}*, separei estas opções. ]*{servico}* com *{profissional}*, hoje:
{vagas}
[Este serviço ou dia está fora da cobertura do plano: valor avulso de *{valor}*, sem sinal.]

Basta responder com o *número da opção* para confirmar hoje, ou me dizer se *prefere amanhã*.
Agenda online: {publicBookingUrl}
```

#### `[FREQUENT_SLOTS]` — Cliente Frequente Não-Assinante
```text
{saudacao}, {nome}! Bom te ver de volta à *{casa}* 💈

[Como você costuma agendar no período da *{periodoHabitual}*, já separei estas opções. ]*{servico}* (*{valor}*) com *{profissional}*, hoje:
{vagas}
[Para reservar, há um sinal de *{valorSinal}* via Pix.]

Responda com o *número da opção* para fechar hoje, ou *prefere que eu veja amanhã*?
Agenda online: {publicBookingUrl}
```

#### `[USUAL_TIME_TAKEN]` — Horário Habitual Ocupado Hoje
```text
{nome}, o horário das *{horarioHabitual}* com *{profissional}* já está preenchido hoje, mas ainda temos estas vagas livres com ele no dia de hoje:
{vagas}

Algum desses funciona para você hoje (responda com o *número*), ou *prefere que eu veja amanhã*?
Agenda online: {publicBookingUrl}
```

#### `[AGENDA_HOJE_LOTADA]` — Agenda de Hoje 100% Lotada
```text
{nome}, a agenda de hoje com *{profissional}* já está completamente preenchida, mas já separei as opções livres para *{dia}*:
{vagas}

Qual opção você prefere confirmar?
Agenda online: {publicBookingUrl}
```

#### `[PRO_SWITCH]` — Profissional Preferido Sem Vagas Hoje (Alternativa com Outro Profissional)
```text
{nome}, *{profissionalPreferido}* não tem mais vagas disponíveis hoje. Com *{outroProfissional}*, temos estes horários livres hoje:
{vagas}

Quer confirmar algum desses hoje ou prefere que eu veja outro dia com *{profissionalPreferido}*?
```

#### `[HAS_APPOINTMENT]` — Cliente Já Possui Agendamento Futuro Ativo
```text
{nome}, vi aqui que você já tem *{servico}* agendado com *{profissional}* para *{dataHoraAtual}*.

Você deseja *manter* esse horário ou prefere *substituir* por um novo? _(O horário atual só é cancelado depois que o novo for confirmado)._
```

#### `[CLUB_EXPIRED]` — Assinatura do Clube VIP Vencida (Valor Avulso + Cobra Sinal)
```text
{saudacao}, {nome}! Notei que a sua assinatura do *Clube VIP* venceu em *{dataVencimento}*.

Você pode renovar seu plano ou agendar *{servico}* no valor avulso (*{valor}*). Ainda temos estas vagas *hoje* com *{profissional}*:
{vagas}
[No atendimento avulso, a reserva pede um sinal de *{valorSinal}* via Pix.]

Responda com o *número da opção*, peça outro dia ou escreva *Renovar*.
```

#### `[CONFIRMED]` — Confirmação Final de Agendamento
```text
✅ *Agendamento confirmado, {nome}!*
• *Serviço:* {servico}
• *Profissional:* {profissional}
• *Quando:* {dataHora}
[• *Plano:* Coberto pelo Clube VIP]
[• *Valor avulso:* {valor} (isento de sinal por ser assinante)]
[• *Valor:* {valor}]

[💡 *Dica rápida:* Como você corta com frequência conosco, no *Clube VIP* você conta com {beneficiosDoPlano} e não paga sinal. Para conhecer, escreva *Clube*!]
Se precisar remarcar depois, é só me chamar ou acessar: {publicBookingUrl}
```
*(Nota: A linha de dica do Clube exige `FREQUENT_CLIENT`, $\ge 3$ visitas concluídas nos últimos 45 dias e `lastClubInviteAt` nulo ou anterior a 30 dias).*

#### `[SLOT_LOST]` e `[OFFER_EXPIRED]` — Vaga Perdida ou Oferta Expirada
```text
# SLOT_LOST
{nome}, esse horário acabou de ser preenchido, sinto muito. Ainda temos estas vagas disponíveis:
{vagas}

Qual opção você prefere?

# OFFER_EXPIRED
{nome}, atualizei a agenda agora para garantir horários disponíveis:
{vagas}

Qual opção você prefere?
```

#### `[CANCELLED]` — Cancelamento Confirmado
```text
Tudo certo, {nome}: seu horário de *{dataHora}* foi cancelado. Quando quiser remarcar, é só me chamar por aqui!
```

#### `[PIX_DEPOSIT]`, `[PIX_PAID]`, `[PIX_EXPIRED]` e `[LATE_PAYMENT_REFUND]` — Fluxo de Sinal Pix
```text
# PIX_DEPOSIT (Balão 1 — seguido do Balão 2 contendo APENAS {pixCopiaEColaPuro})
Perfeito, {nome}! Pré-reservei seu horário até *{horaLimite}*:
• *Serviço:* {servico} ({valorTotal})
• *Profissional:* {profissional}
• *Quando:* {dataHora}

Para confirmar definitivamente, pague o sinal de *{valorSinal}* com o *Pix Copia e Cola* a seguir. Assim que o pagamento cair, confirmo aqui na hora! 👇

# PIX_PAID
✅ *Pagamento confirmado e horário garantido, {nome}!*
Recebemos o seu sinal de *{valorSinal}*. *{servico}* com *{profissional}* está confirmado para *{dataHora}*.
[Restante a pagar na barbearia: *{valorRestante}*.]

Se precisar remarcar depois, é só me chamar ou acessar: {publicBookingUrl}. Te esperamos!

# PIX_EXPIRED
Olá, {nome}! Como o pagamento do sinal não foi identificado até *{horaLimite}*, a pré-reserva de *{dataHora}* voltou a ficar livre na agenda. Não pague o código anterior.

Se ainda quiser agendar, é só me avisar que verifico os horários disponíveis!

# LATE_PAYMENT_REFUND (Enviar somente após solicitar o estorno)
{nome}, recebemos o seu pagamento após o prazo de 15 minutos e o horário já havia sido ocupado. Já solicitei o estorno integral de *{valorSinal}* e encaminhei sua conversa para nossa equipe te ajudar com um novo horário.
```

#### `[CLUB_METHOD]`, `[CLUB_CARD]`, `[CLUB_PIX]` e `[CLUB_WELCOME]` — Fluxo Assinatura Clube VIP
```text
# CLUB_METHOD
Ótima escolha, {nome}! *{planoNome}* por *{planoValor}/mês*. Como você prefere pagar?
1️⃣ *Cartão de crédito* (com renovação automática)
2️⃣ *Pix* (válido por 1 mês)

# CLUB_CARD
Para ativar o *{planoNome}* com renovação automática, conclua o pagamento neste link seguro:
{linkCartao}

Assim que for confirmado, eu mesmo te aviso por aqui!

# CLUB_PIX (Balão 1 — seguido do Balão 2 contendo APENAS {pixCopiaEColaPuro})
Para ativar o *{planoNome}* por 1 mês, pague *{planoValor}* usando o *Pix Copia e Cola* a seguir. Assim que o pagamento cair, seu Clube VIP é ativado na hora! 👇

# CLUB_WELCOME
👑 *Bem-vindo(a) ao Clube VIP, {nome}!* Sua assinatura está ativa até *{dataVigencia}*.

[Quer aproveitar e já agendar seu atendimento? Para *{dia}*, tenho estas vagas:
{vagas}]
```

#### `[PAYMENT_ERROR]`, `[BLOCKED]`, `[OFF_TOPIC_1]`, `[OFF_TOPIC_2]` e `[HUMAN]`
```text
# PAYMENT_ERROR
{nome}, não consegui gerar o link de pagamento agora. Nada foi cobrado e já encaminhei você para nossa equipe concluir por aqui.

# BLOCKED (Enviar somente após acionar o transbordo humano)
{saudacao}, {nome}. No momento não consigo concluir agendamentos automáticos por aqui para o seu cadastro. Já sinalizei nossa equipe de atendimento para continuar com você em instantes! 💈

# OFF_TOPIC_1
Por aqui, sou o assistente da *{casa}* e cuido apenas de *agendamentos, horários, serviços, Clube VIP e pagamentos*. Como posso te ajudar hoje?

# OFF_TOPIC_2
Como não identifiquei um pedido relacionado aos nossos serviços, talvez nossa equipe ajude melhor. Se quiser falar com um atendente, basta responder *Atendente*.

# HUMAN (Enviar somente após acionar o transbordo humano)
Claro, {nome}! Encaminhei sua conversa para nossa equipe com o resumo anotado para você não precisar repetir nada. Em instantes alguém continua por aqui!
```

### 4.3 Blindagem de Escopo e Atendimento Humano
- **Escopo Permitido:** Agendar, remarcar, cancelar, consultar catálogo/preços, contratar/renovar Clube VIP, status de pagamento e solicitação de atendimento humano.
- **Contador de Desvios (`offTopicStrikeCount`):**
  - Saudações, agradecimentos e confirmações simples não contam como desvio.
  - Tentativas de *prompt injection* ou alterar instruções da IA contam imediatamente como fora de escopo.
  - 1ª mensagem fora de assunto envia `OFF_TOPIC_1`; 2ª mensagem consecutiva fora de assunto (ou qualquer ofensa) envia `OFF_TOPIC_2` sugerindo `"Atendente"`. Qualquer mensagem válida dentro do tema zera o contador.
- **Transferência Obrigatória para Humano:** Pedido explícito do cliente, reclamação, 2 falhas consecutivas de entendimento, erro de integração/pagamento ou cliente `BLOCKED_CLIENT`. Enquanto o atendimento estiver em modo humano, a IA permanece silenciada.

---

## 5. Arquitetura Multi-Gateway de Pagamentos (`Asaas`, `Mercado Pago` e `Sandbox`)

### 5.1 Porta e Adapters
- Criar `PaymentGatewayPort` com operações: `createPixCharge`, `createSubscriptionLink`, `getChargeStatus`, `cancelCharge`, `refundCharge` e `validateWebhookSignature`.
- **Adapters:**
  - `SandboxPaymentAdapter`: gera códigos Pix Copia e Cola e URLs de checkout fictícias determinísticas para testes locais e homologação.
  - `AsaasPaymentAdapter`: Pix via `/v3/payments` (`billingType: 'PIX'`) e assinatura recorrente no cartão via `/v3/subscriptions` (`billingType: 'CREDIT_CARD'`, retornando `invoiceUrl`).
  - `MercadoPagoPaymentAdapter`: Pix via `/v1/payments` (ou `/v1/orders` conforme documentação oficial vigente) e assinatura/checkout via `/preapproval` ou `/checkout/preferences` (`init_point` / `sandbox_init_point`).
- **Configuração por Empresa (`company_payment_settings`):** `provider` (`ASAAS` | `MERCADO_PAGO`), `environment` (`SANDBOX` | `PRODUCTION`), `apiKeyEncrypted`, `webhookSecretEncrypted`, `enablePixDeposit` (boolean) e `enableClubCheckout` (boolean).
- Nunca registrar chaves de API ou tokens em logs nem retorná-los nas respostas HTTP de leitura. Nunca solicitar número de cartão de crédito pelo chat do WhatsApp.

### 5.2 Regras de Sinal Pix e Clube VIP
- **Sinal Pix:** Aplicável a `NEW_CLIENT`, `RETURNING_ONCE`, `FREQUENT_CLIENT` e `CLUB_EXPIRED` quando a empresa exigir sinal. Cria agendamento `PENDING_PAYMENT` com `holdExpiresAt = now + 15 minutos`. Caso a validade mínima no gateway seja maior que 15 minutos (ex: 30 min no Mercado Pago), o job interno cancela explicitamente a cobrança no gateway ao expirar os 15 minutos.
- **Clube VIP:** O cliente escolhe primeiro o método (`CLUB_METHOD`: Cartão ou Pix). Gerar apenas a cobrança escolhida; se o cliente mudar de ideia e trocar o método, cancelar a cobrança anterior antes de gerar a nova. Pagamento via Pix ativa o plano por 30 dias sem prometer cobrança automática recorrente.

---

## 6. Webhook Unificado, Transactional Outbox e Simulador Sandbox
- **`POST /webhooks/payments/:provider`:**
  1. Identificar a empresa dona da cobrança e validar a assinatura/token do provedor.
  2. Consultar o status atualizado diretamente na API do gateway (nunca confiar cegamente apenas no payload do webhook) e conferir o valor pago.
  3. Garantir idempotência pelo `externalEventId` / `chargeId`.
  4. Na **mesma transação de banco**: atualizar status do pagamento/agendamento/assinatura, registrar a receita no módulo `finance` (caixa) e gravar a mensagem de confirmação em uma tabela `whatsapp_outbox` para envio assíncrono com retry seguro.
- **Job de Expiração & Pagamento Tardio:**
  - Job idempotente cancela agendamentos `PENDING_PAYMENT` vencidos (`holdExpiresAt < now`), cancela a cobrança no gateway e envia `PIX_EXPIRED`.
  - Tratar condição de corrida entre expiração e webhook usando lock/update condicional: se o pagamento chegar após os 15 minutos e a vaga ainda estiver livre, reativar e confirmar normalmente; se a vaga já tiver sido ocupada por outro cliente, disparar `refundCharge` automático, transferir para humano e enviar `LATE_PAYMENT_REFUND`.
- **`POST /payments/:chargeId/simulate-approval`:**
  - Endpoint autenticado, restrito à empresa dona da cobrança, permitido **exclusivamente quando `environment === 'SANDBOX'`** (retornando `403 Forbidden` em `PRODUCTION`). Executa exatamente o mesmo caso de uso de aprovação do webhook real.

---

## 7. Plano de Testes (Vitest)
Implementar suíte completa cobrindo:
1. Precedência dos 6 estados (`BLOCKED_CLIENT` > `VIP_SUBSCRIBER` > `CLUB_EXPIRED` > `FREQUENT_CLIENT` > `RETURNING_ONCE` > `NEW_CLIENT`), garantindo que `CLUB_EXPIRED` exige sinal e `VIP_SUBSCRIBER` fora de cobertura não exige.
2. Cálculo de período dominante (`MORNING`/`AFTERNOON`/`NIGHT`), regra $\ge 50\%$, mediana na janela $\pm 60$ min e fuso horário da empresa.
3. Prioridade "Hoje-Primeiro", antecedência mínima (`leadTime`), espaçamento mínimo pela duração do serviço e fallback para amanhã quando hoje estiver 100% lotado.
4. Expiração de `offerId` (20 min), resolução de `"1"`, `"2"`, `"3"` por `pendingQuestion` e concorrência simultânea na mesma vaga.
5. Substituição de agendamento mantendo o horário antigo até o novo confirmar e transferindo sinal já pago.
6. Contador de `offTopicStrikeCount` (reset em mensagem válida e bloqueio em *prompt injection*).
7. Validador de saída rejeitando horários ou preços inventados e renderização limpa de todos os templates (sem variáveis `{...}` ou colchetes `[...]` residuais).
8. Geração exclusiva do método escolhido no Clube VIP (`Cartão` vs `Pix`).
9. Webhook inválido, duplicado, com valor divergente ou de outra empresa; simulador bloqueado em `PRODUCTION`; expiração de 15 min e pagamento tardio com vaga livre vs. vaga ocupada (estorno automático).

---

## 8. Definição de Pronto
- `npx tsc --noEmit` e `npx vitest run` passando com 100% de sucesso.
- Migrações Drizzle geradas e consistentes.
- Zero segredos ou tokens expostos em logs ou endpoints.
- Relatório final apresentando as decisões técnicas tomadas e eventuais pontos de configuração de ambiente (`.env`).
```

