# Relatório Financeiro — Auditoria Completa (Frontend + Backend)

> **Escopo:** Análise somente leitura dos repositórios `backend-saaS` e `Fronted`, incluindo branches não mescladas. Nenhuma alteração de código ou branch foi realizada.  
> **Estado atual das branches no momento da análise:**
> - **Backend (`d:\sistema-1\backend-saaS`):** branch ativa `main` (commit `ac91bf4`). Branch não mesclada relevante: `fix/financial-dedup-and-reschedule-metrics` (2 commits à frente de `main`: `8b04451` e `e344e6d`).
> - **Frontend (`d:\sistema-1\Fronted`):** branch ativa `feat/redesign-stage-3-today-agenda` (commit `ded954c` + alterações locais não commitadas em navegação/agenda). Branches não mescladas em `main`: `fix/finance-dates-receivables-statement` (`fd2f887`), `fix/finance-cancellations-pix-signals` (`0c6f9c4`), `feat/redesign-stage-1-2-components-menu` (`ded954c`), `feat/redesign-stage-3-today-agenda`, `wip`.

---

## 1. Inventário de Telas e Relatórios Financeiros

### 1.1 Resumo Executivo das Telas

| Tela / Relatório | Rota Frontend | Endpoint(s) Backend | Período Padrão | Filtros | Exportação | Branch (Front / Back) |
|---|---|---|---|---|---|---|
| **Caixa / Comandas** | `/owner/finance` | `GET /finance/summary`, `GET /appointments`, `GET /finance/orders`, `GET /finance/appointments/payment-summary` | Últimos 7 dias até amanhã (`today - 7d` a `today + 1d`) | Data inicial/final, busca (código, cliente, telefone, serviço), status (`ALL`, `OPEN_DEBT`, `CLOSED`) | **Sim (CSV)** — `comandas-<from>-a-<to>.csv` (`;` separador) | Front: `main` (ajuste UTC bounds em `fix/finance-dates-receivables-statement` e `feat/redesign-stage-3-today-agenda`) · Back: `main` |
| **Contas a Receber** | `/owner/finance/receivables` | `GET /appointments`, `GET /finance/orders`, `GET /finance/summary`, `GET /finance/appointments/payment-summary` | Mês atual (`01` ao último dia do mês) | Data inicial/final, status (`ALL`, `OPEN`, `PAID`), busca (cliente, descrição, telefone) | **Não** | Front: `main` (dedup + fix mês -1 dia em `fix/finance-dates-receivables-statement` e `feat/redesign-stage-3-today-agenda`) · Back: `main` |
| **Contas a Pagar** | `/owner/finance/payables` | `GET /finance/expenses` | Mês atual (`01` ao último dia do mês) | Data inicial/final, status (`ALL`, `PENDING`, `OVERDUE`, `PAID`) | **Não** (possui apenas importação de planilha no componente auxiliar, não exportação) | Front: `main` (fix mês -1 dia em `fix/finance-dates-receivables-statement` e `feat/redesign-stage-3-today-agenda`) · Back: `main` |
| **Extrato Financeiro** | `/owner/finance/statement` | `GET /finance/cash-movements` (paginado), `GET /finance/expenses?status=PAID` | Mês atual (`01` ao último dia do mês) | Data inicial/final, categoria (`ALL`, `INCOME`, `OUTFLOW`, `DEDUCTION`) | **Sim (CSV)** — `extrato_financeiro_<from>_a_<to>.csv` | Front: `main` (paginação completa + fix mês em `fix/finance-dates-receivables-statement` e `feat/redesign-stage-3-today-agenda`) · Back: `main` (dedup de `PAY-*` e `SALE_OUT` apenas em `fix/financial-dedup-and-reschedule-metrics`) |
| **Comissões e Vales** (+ Drawer detalhado) | `/owner/finance/commissions` | `GET /finance/commissions`, `GET /v1/commissions/collaborators/:id` | Mês atual (`01` ao último dia do mês) | Data inicial/final, profissional (`collaboratorId`) | **Não** | Front: `main` (fix mês em `fix/finance-dates-receivables-statement` e `feat/redesign-stage-3-today-agenda`) · Back: `main` |
| **Visão Geral / Relatórios** | `/owner/reports` | `GET /finance/summary` (mês atual, anterior e últimos 6 meses), `GET /finance/executive-dashboard`, `GET /appointments`, `GET /companies/me/monthly-goal` | Mês atual (alternável entre `week`, `month`, `30days`) | Preset de período (`Esta semana`, `Mês atual`, `Últimos 30 dias`) — sem filtro de profissional ou data livre | **Não** | Front: `main` · Back: `main` |
| **Dashboard Executivo** | `/owner/dashboard` | `GET /analytics/executive-summary` | Últimos 30 dias (`7`, `30`, `90` dias) | Preset de período (`7 dias`, `30 dias`, `90 dias`) — sem data customizada nem profissional | **Não** | Front: `main` (separação de sinais Pix pendentes apenas em `fix/finance-cancellations-pix-signals`) · Back: `main` (receita canônica apenas em `fix/financial-dedup-and-reschedule-metrics`) |
| **Painel Financeiro (Relatório)** | `/owner/reports/finance` | `GET /finance/summary`, `GET /analytics/revenue-breakdown`, `GET /finance/commissions`, `GET /finance/expenses`, `GET /appointments`, `GET /finance/appointments/payment-summary` | Mês atual até hoje (`01` a `today`) | Presets (`Hoje`, `7 dias`, `Este mês`, `Personalizado` De/Até), abas de pendências (`A pagar` / `Fiado a receber`) | **Não** | Front: `main` (fix mês/UTC em `fix/finance-dates-receivables-statement`; rótulo "Faturamento de serviços" apenas em `fix/finance-cancellations-pix-signals`) · Back: `main` (dedup em `fix/financial-dedup-and-reschedule-metrics`) |
| **Saídas & Custos IA** | `/owner/reports/expenses` | `GET /analytics/expenses-breakdown`, `POST /analytics/expenses-ai-insights` | Mês atual até hoje (`01` a `today`) | Presets (`Hoje`, `7 dias`, `Este mês`, `Personalizado` De/Até) | **Não** | Front: `main` · Back: `main` (dedup de `COMMISSION_SETTLEMENT` apenas em `fix/financial-dedup-and-reschedule-metrics`) |
| **Relatório de Agenda** | `/owner/reports/agenda` | `GET /appointments`, `GET /collaborators` | Mês atual (`week`, `month`, `30days`) | Preset (`Semana`, `Mês`, `30 dias`) | **Não** | Front: `main` (UTC bounds em `fix/finance-dates-receivables-statement`; filtro `cancellationKind` apenas em `fix/finance-cancellations-pix-signals`) · Back: `main` (`cancellation_kind` apenas em `fix/financial-dedup-and-reschedule-metrics`) |
| **Estoque (visão financeira parcial)** | `/owner/inventory` | `GET /inventory/summary`, `GET /inventory/items`, `GET /inventory/movements` | Movimentações: últimos 30 dias (`30`, `90`, `all`) | Busca, categoria (`RESALE_PRODUCT`/`INTERNAL_SUPPLY`), status de estoque (`all`, `low`, `critical`, `zero`), período/tipo de movimentação | **Sim (CSV)** — `estoque_<data>.csv` | Front: `main` · Back: `main` |
| **Clube de Assinaturas** | `/owner/plans/club` | Endpoints de planos/assinantes (`/payments/...`) | Estado atual dos planos/assinantes | Busca e status de assinatura | **Sim (CSV)** — `clube-assinantes-<data>.csv` | Front: `main` · Back: `main` |
| **Retornos de Clientes** | `/owner/clients/returns` | `GET /clients`, `GET /client-returns` | Janela heurística `15` a `30` dias sem retorno | `minDays`, `maxDays`, busca por nome/telefone | **Não** | Front: `main` · Back: `main` |
| **Formas de Pagamento e Taxas** | `/owner/finance/payment-methods` e `/owner/settings/payment-methods` | **Nenhum endpoint** (salvo apenas no `localStorage` do navegador) | N/A | N/A | **Não** | Front: `main` |
| **Relatório Imprimível / PDF (`FinancePrintReport`)** | *(Sem rota — componente órfão)* | Consumiria `FinanceSummaryResponse` | N/A | N/A | `window.print()` (não acessível pela UI) | Front: `main` (`app/(owner)/_components/finance-print-report.tsx` sem nenhum import) |
| **Copiloto IA / WhatsApp IA** | `/owner/copiloto` e WhatsApp | `manager-tools.service.ts`, `drizzle-intelligence-data.repository.ts`, `drizzle-business-metrics.provider.ts` | Hoje / mês atual / período perguntado | Via prompt / ferramenta | **Não** | Back: `main` (unificação com receita canônica apenas em `fix/financial-dedup-and-reschedule-metrics`) |

---

### 1.2 O Que Cada Tela Mostra e Suas Fórmulas Exatas

1. **Caixa / Comandas (`/owner/finance` — `finance-panel.tsx`)**
   - **Mostra:** lista unificada de comandas salvas (`finance_orders`) + agendamentos não cancelados sem comanda vinculada; KPIs de total faturado das comandas filtradas, valor pago, saldo em aberto (fiado), ticket médio, faturamento do dia e gráfico donut por meio de pagamento.
   - **Fórmulas:**
     - `totalCents`, `paidCents`, `debtCents`, `todayCents` = somatório em memória sobre a lista `comandas` filtrada (inclui agendamentos futuros/confirmados no intervalo selecionado, e para agendamento `COMPLETED` sem `payment-summary` assume `paidInCents = totalInCents`).
     - `avgTicketCents = Math.round(totalCents / comandas.length)`.
     - Gráfico por meio de pagamento = `summary.collections.paidByMethod` (vindo de `/finance/summary`, que soma **apenas** `receipts` + `inventory_movements SALE_OUT`, **sem** `finance_order_payments` nem `payment_charges`).

2. **Contas a Receber (`/owner/finance/receivables` — `receivables/page.tsx` + `lib/finance/receivables.ts`)**
   - **Mostra:** 4 KPIs (`Em Aberto / Fiado`, `Recebido / Compensado`, `Clientes com Pendência`, `Total no Período`) e tabela de recebíveis (comandas + atendimentos sem comanda).
   - **Fórmulas:**
     - `openDebtCents = Σ row.openCents` (exclui `CANCELED` e `NO_SHOW`).
     - `totalPeriodCents = Σ row.totalCents`.
     - `collectedCents = Math.max(Σ row.paidCents, summary.realizedRevenueInCents ?? 0)` (mistura valor recebido nas linhas com faturamento realizado de serviços de `/finance/summary`).

3. **Contas a Pagar (`/owner/finance/payables` — `payables/page.tsx`)**
   - **Mostra:** 4 KPIs (`Pendentes`, `Vencidas`, `Pagas`, `Total no Período`), breakdown por categoria e tabela de despesas com baixa rápida (sempre com `paymentMethod: "PIX"` e `paidOn: todayIso`), edição e exclusão.
   - **Fórmulas:** somatório direto dos registros de `expenses` onde `due_date` **ou** `paid_at` (no timezone local) cai dentro de `[from, to]`.

4. **Extrato Financeiro (`/owner/finance/statement` — `statement/page.tsx`)**
   - **Mostra:** 4 KPIs (`Entradas`, `Saídas`, `Descontos`, `Saldo Líquido do Período`) e extrato cronológico unificado com modal de detalhes e edição/estorno de despesas.
   - **Fórmulas:**
     - `incomeCents` = soma de `GET /finance/cash-movements` não-estorno (`receipts` sem comanda paga + `finance_order_payments` + `payment_charges` `APPOINTMENT_DEPOSIT` `CONFIRMED`/`RETAINED`/`REFUNDED` + `inventory_movements SALE_OUT`). **Não inclui** assinaturas `SUBSCRIPTION` em `cash-movements` diretamente (só se tiverem comanda sintética `PAY-*`).
     - `outflowCents` = estornos (`reversal = true` em `cash-movements`) + `GET /finance/expenses?status=PAID`.
     - `discountCents` = `SUM(finance_orders.discount_cents)` onde `paid_cents > 0` e `order_date` no período.
     - `netPeriodCents = incomeCents - outflowCents`.

5. **Comissões e Vales (`/owner/finance/commissions` + `CommissionDetailDrawer`)**
   - **Mostra:** 3 KPIs (`Comissões Brutas (A Pagar)`, `Vales / Abatimentos`, `Saldo Líquido a Pagar`), tabela por profissional e drawer com itens pendentes (serviços/produtos/gorjetas), deduções ativas e histórico de liquidações.
   - **Fórmulas:**
     - Comissões de agendamentos (`financial_documents` sem comanda online) + itens de comandas (`finance_order_items` com `commission_status = PENDING`).
     - `netPayableCents = Math.max(0, grossPendingCents - openDeductionsCents)`.

6. **Visão Geral / Relatórios (`/owner/reports` — `owner-dashboard.tsx` + `executive-kpis-section.tsx`)**
   - **Mostra:** 3 KPIs principais (Faturamento, Atendimentos concluídos, Ticket médio com variação vs. período anterior), gráfico comparativo acumulado, meta mensal (`GoalGauge`), ranking de profissionais, próximos agendamentos e seção `Indicadores Executivos (Clube VIP & Anti-No-Show)`.
   - **Fórmulas:**
     - Bloco superior (`/finance/summary`): `revenue = summary.realizedRevenueInCents` (somente agendamentos `COMPLETED` não-clube e não-futuros); `average = Math.round(revenue / completed)`.
     - Bloco inferior (`ExecutiveKpisSection` via `/finance/executive-dashboard`):
       - `totalRevenueInCents = avulsaRevenueInCents + clubMrrInCents` (**soma receita avulsa do período com o MRR mensal de assinantes ativos**, em vez de `clubCollectedInCents`).
       - `depositConversion = confirmedCharges / totalCharges`.
       - `upcomingRenewals7Days` = assinaturas `ACTIVE`/`PAST_DUE` com `currentPeriodEnd <= now + 7d`.
       - `rankings.services` e `rankings.professionals` = soma `servicePriceInCentsSnapshot` de agendamentos `COMPLETED` (incluindo atendimentos do Clube!).

7. **Dashboard Executivo (`/owner/dashboard` — `owner-executive-dashboard.tsx`)**
   - **Mostra:** 4 KPIs (`Faturamento`, `Comparecimento`, `Assinantes ativos` + MRR, `Reservas pela IA` + economia L0), gráfico de receita diária (Avulso vs. Clube), tabela de equipe (faturamento, atendimentos, comissão) e retenção (nota média NPS + reativações).
   - **Fórmulas em `main` (`/analytics/executive-summary`):**
     - `serviceRevenue = SUM(finance_orders CLOSED) + SUM(appointments COMPLETED não-clube sem comanda)`.
     - `clubRevenue = SUM(payment_charges SUBSCRIPTION CONFIRMED)`.
     - `pixSignals = SUM(payment_charges APPOINTMENT_DEPOSIT CONFIRMED)`.
     - `totalRevenue = serviceRevenue + clubRevenue + pixSignals` (**soma sinais Pix por cima dos serviços**).
   - **Fórmulas na branch `fix/financial-dedup-and-reschedule-metrics`:** usa `readCanonicalPeriodRevenue` (exclui comandas sintéticas `PAY-*`, inclui produtos avulsos deduplicados, inclui apenas sinais `RETAINED` no faturamento e separa `pendingPixSignalsInCents` fora do total).

8. **Painel Financeiro (`/owner/reports/finance` — `reports/finance/page.tsx`)**
   - **Mostra:** 5 KPIs (`Faturamento`, `Comissões`, `Saídas / sangrias`, `Fiado em aberto`, `Resultado`), cards `Entradas por meio de pagamento` e `Entradas por origem`, tabela `Desempenho por profissional` e abas `A pagar` / `Fiado a receber`.
   - **Fórmulas:**
     - `Faturamento` = `summary.summary.realizedRevenueInCents` (só serviços concluídos de `/finance/summary`).
     - `Comissões` = `Σ commissionReport.professionals.payableInCents` (fallback `summary.realizedCommissionsInCents`).
     - `Saídas / sangrias` = `Σ expenses (status === "PAID") + Σ commissionReport.professionals.deductionsInCents` (**usa vales descontados em vez de comissões pagas!**).
     - `Fiado em aberto` = soma de `openDebt` em `appointments` não cancelados (exclui comandas avulsas sem agendamento).
     - `Resultado` = `summary.summary.realNetProfitInCents = currentCollectedInCents - cashCommissionsCents - expenses.cashPaidCents`.
     - `Entradas por meio de pagamento` e `Entradas por origem` = `GET /analytics/revenue-breakdown`.
     - `Desempenho por profissional` = calculado no frontend iterando `appointments` onde `status !== "CANCELED"` (soma `servicePriceInCentsSnapshot` inclusive para `CONFIRMED`, `PENDING`, `NO_SHOW` e `usesClubBenefit = true`).

9. **Saídas & Custos IA (`/owner/reports/expenses` — `reports/expenses/page.tsx`)**
   - **Mostra:** Total de saídas vs. período anterior, maior gasto individual, ranking de despesas por categoria e 3 recomendações geradas via Gemini (com fallback determinístico).
   - **Fórmulas (`/analytics/expenses-breakdown`):** soma `expenses` (pela data de pagamento se `PAID`, ou `dueDate` se pendente/vencida) + `commission_settlements` (`COMMISSIONS`) + `inventory_movements` (`PURCHASE_IN`, `INTERNAL_CONSUMPTION` sem vínculo `EXPENSE`).

10. **Relatório de Agenda (`/owner/reports/agenda` — `agenda-report-panel.tsx`)**
    - **Mostra:** contagens por status, taxa de conclusão/preenchimento, receita estimada (`COMPLETED + CONFIRMED`), ranking de profissionais e top 5 serviços.
    - **Fórmula de receita:** soma `servicePriceInCentsSnapshot` de `COMPLETED` + `CONFIRMED` (mistura realizado com previsto e inclui atendimentos do Clube).

11. **Estoque (`/owner/inventory` — `inventory-panel.tsx`)**
    - **Mostra:** Total de itens, Valor em estoque a custo (`stockCostCents`), Itens com estoque baixo, Saídas do mês + Vendas do mês (`salesCents`). Na tabela de itens, exibe `Preço de custo`, `Preço de venda` e `Margem` unitária.

---

## 2. Números Que Divergem e Correções Ainda Não Ativas

### 2.1 Divergências Ativas Hoje (Backend em `main` + Frontend)

| # | Divergência | Onde Ocorre | Causa Raiz | Impacto nos Números |
|---|---|---|---|---|
| **1** | **5 definições diferentes de "Faturamento"** | `/owner/reports` (`/finance/summary`), `/owner/dashboard` (`/analytics/executive-summary`), `/owner/reports` seção executiva (`/finance/executive-dashboard`), `/owner/reports/finance` (`/analytics/revenue-breakdown`), `/owner/finance` (Comandas) e Agentes IA | Cada endpoint soma fontes diferentes: `/finance/summary` só conta serviços de `appointments`; `/analytics/executive-summary` soma comandas + agendamentos + Clube + sinais Pix; `/finance/executive-dashboard` soma avulso + MRR; `/analytics/revenue-breakdown` soma `Math.max(totalByMethod, totalByOrigin)`; Comandas soma tudo na tabela filtrada (incluindo futuros) | O dono vê **valores diferentes de faturamento em praticamente todas as telas** para o mesmo mês |
| **2** | **Dupla contagem de sinais Pix no Dashboard Executivo** | `executive-summary.repository.ts` (`main`) | `totalRevenue = serviceRevenue + clubRevenue + pixSignals`. O sinal (`APPOINTMENT_DEPOSIT` `CONFIRMED`) é somado por cima do preço cheio do agendamento ou comanda fechada | Faturamento inflado pelo valor de todos os sinais Pix confirmados |
| **3** | **Dupla contagem de comissões liquidadas no Resultado e em Saídas** | `outflow-projections.ts` e `financial-breakdowns.repository.ts` (`main`) | Quando uma comissão é liquidada, cria-se registro em `commission_settlements` **e** espelho em `expenses` (`external_source_type = 'COMMISSION_SETTLEMENT'`). Em `main`, ambos são somados | `realNetProfitInCents` desconta comissões **2x**; `/owner/reports/expenses` mostra total de saídas inflado |
| **4** | **Dupla contagem em Entradas por Meio de Pagamento / Origem** | `financial-breakdowns.repository.ts` (`main`) | Soma simultaneamente `finance_order_payments` (incluindo comandas sintéticas `PAY-*` de assinatura/sinal), `payment_charges` (incluindo `ORDER` já pago na comanda) e `inventory_movements SALE_OUT` (incluindo baixas automáticas criadas ao fechar comanda com produto) | Receita por meio de pagamento e por origem inflada (produtos em comanda contam 2x; pagamentos online contam 2x) |
| **5** | **Dupla contagem no Extrato de Caixa** | `cash-movements.ts` (`main`) | Inclui comandas sintéticas `PAY-*` de `APPOINTMENT_DEPOSIT` junto com `payment_charges`, e inclui `SALE_OUT` de produtos já lançados em `finance_order_payments` | Total de Entradas e Saldo do Extrato ficam maiores que o caixa real |
| **6** | **Mistura de MRR com receita realizada + Clube somado nos rankings** | `executive-dashboard.repository.ts` (`main` e **não corrigido em nenhuma branch**) | `totalRevenueInCents = avulsaRevenueInCents + clubMrrInCents` (mesmo filtrando 7 dias, soma o MRR inteiro do mês). Nos rankings de serviços e profissionais, soma `appt.priceInCents` sem checar `!appt.usesClubBenefit` | Receita total e rankings superestimados quando há assinantes do Clube |
| **7** | **"Saídas / sangrias" errado no Painel Financeiro** | `app/(owner)/owner/reports/finance/page.tsx` (linhas 207–209) | Soma `expenses (PAID)` + `commissionReport.professionals.deductionsInCents` (vales/abatimentos, que reduzem a comissão) em vez das comissões efetivamente pagas (`cashCommissionsInCents`) | Diverge de `/owner/reports/expenses` e do `Resultado` mostrado ao lado no mesmo painel |
| **8** | **Ranking de profissionais no Painel Financeiro conta `NO_SHOW`, futuros e Clube** | `app/(owner)/owner/reports/finance/page.tsx` (linhas 233–242) | Itera `appointments` filtrando apenas `status !== "CANCELED"`. Inclui `CONFIRMED`, `PENDING`, `NO_SHOW` e `usesClubBenefit` como faturamento do profissional | Diverge do ranking de `/owner/dashboard` e `/owner/reports` |
| **9** | **Recebido/Compensado inflado em Contas a Receber** | `lib/finance/receivables.ts` (linha 176) | `collectedCents = Math.max(paidRowsCents, realizedSummaryCents ?? 0)` — mistura valor efetivamente pago com faturamento de competência | Se houver atendimentos concluídos ainda não pagos (fiado), o KPI "Recebido" pode exibir o valor realizado em vez do recebido |
| **10** | **Donut de meios de pagamento na tela Comandas incompleto** | `finance-panel.tsx` (linha 394) + `collection-totals.ts` | Usa `summary.collections.paidByMethod`, que lê apenas `receipts` + `inventory_movements SALE_OUT`, ignorando `finance_order_payments` e `payment_charges` | Comandas pagas não aparecem no donut de meios de pagamento da própria tela de Comandas |
| **11** | **Cancelamentos inflados por remarcações e substituições** | `appointments-schema.ts`, `finance.routes.ts`, `executive-summary.repository.ts`, `agenda-report-panel.tsx` (`main`) | Remarcações e substituições gravam `status = CANCELED` sem distinção de `cancellation_kind` | Taxa de cancelamento e contadores de perda ficam artificialmente altos |
| **12** | **Agentes IA (Copiloto / WhatsApp) falam números diferentes das telas** | `manager-tools.service.ts`, `drizzle-intelligence-data.repository.ts`, `drizzle-business-metrics.provider.ts` (`main`) | Somam `finance_orders` + `receipts` com regras próprias sem deduplicação completa | O proprietário pergunta o faturamento no Copiloto e recebe um valor diferente do Dashboard |

---

### 2.2 Correções Já Desenvolvidas, Mas Ainda NÃO Ativas

#### A) Backend — Branch `fix/financial-dedup-and-reschedule-metrics` (NÃO mesclada em `main`)
Contém 2 commits (`8b04451` e `e344e6d`) e a migration `0049_appointments_cancellation_kind.sql`:
1. **Regra canônica única de faturamento (`canonical-revenue.repository.ts`)** aplicada em `/analytics/executive-summary`, `manager-tools.service.ts`, `drizzle-intelligence-data.repository.ts` e `drizzle-business-metrics.provider.ts`:
   - Fórmula oficial: `comandas CLOSED (sem PAY-*) + agendamentos COMPLETED sem comanda + produtos avulsos SALE_OUT deduplicados + assinaturas SUBSCRIPTION CONFIRMED + sinais RETAINED`.
   - Sinais Pix de atendimentos futuros ficam separados em `pendingPixSignalsInCents` (fora do faturamento oficial).
2. **Deduplicação de `COMMISSION_SETTLEMENT`** em `outflow-projections.ts` e `readExpensesBreakdown`.
3. **Deduplicação de `PAY-*`, `ORDER` e `SALE_OUT` de comandas** em `readRevenueBreakdown` e `listCashMovements`, além de `financeReferenceType = "ORDER"` em `inventory_movements`.
4. **Classificação `cancellation_kind` (`CANCELED` | `RESCHEDULED` | `REPLACED`)** via migration `0049_appointments_cancellation_kind.sql` (precisa ser aplicada antes do deploy do código).

#### B) Frontend — Branch `fix/finance-cancellations-pix-signals` (NÃO mesclada em `main` nem na branch ativa `feat/redesign-stage-3-today-agenda`)
Commit `0c6f9c4`:
- Trata `cancellationKind` na agenda, relatório de agenda, lista e restauração (`lib/appointments/cancellation.ts`).
- Separa `pendingPixSignalsInCents` na exibição do `OwnerExecutiveDashboard`.
- Renomeia rótulos de `/finance/summary` para `"Faturamento de serviços"` (deixando explícito que não inclui Clube/produtos).

#### C) Frontend — Branches `fix/finance-dates-receivables-statement` (`fd2f887`) e `feat/redesign-stage-1-2-components-menu` (`ded954c`)
- Estão **ativas apenas localmente** na branch atual `feat/redesign-stage-3-today-agenda`, mas **NÃO foram mescladas em `main`**.
- Contêm: correção do bug de filtro "Este mês" (`-1 dia` por fuso), `getUtcBoundsForLocalDates`, deduplicação de agendamentos vinculados a comandas em `receivables`, paginação completa no Extrato (`fetchAllCashMovements`), e reorganização do menu do proprietário.

#### D) O Que Continuará Divergindo MESMO Após Mesclar Todas as Branches Acima
1. `GET /finance/summary` continuará calculando `realizedRevenueInCents` **somente** sobre agendamentos de serviço (sem Clube, sem produtos de comanda, sem descontos de comanda) e `collections.paidByMethod` sem `finance_order_payments`.
2. `GET /finance/executive-dashboard` não foi alterado em nenhuma branch — continuará somando `avulsa + MRR` e contando atendimentos do Clube nos rankings de receita.
3. `/owner/reports/finance` continuará com o erro de `Saídas / sangrias` (somando vales em vez de comissões pagas) e o ranking de profissionais incluindo `NO_SHOW`/futuros/Clube.
4. `lib/finance/receivables.ts` continuará com `Math.max(paidRowsCents, realizedSummaryCents)`.

---

## 3. Dados Que Existem no Sistema e NÃO São Mostrados (ou São Subutilizados)

| Tema | O Que Já Existe no Banco / Backend / Frontend | O Que NÃO É Mostrado na UI Financeira |
|---|---|---|
| **Margem e Custo (Produtos e Insumos)** | `inventory_items.cost_price_cents`, `sale_price_cents`, `category` (`RESALE_PRODUCT` vs. `INTERNAL_SUPPLY`); `inventory_movements.unit_cost_cents`, `unit_sale_cents`, `total_amount_cents`, `movement_type` (`PURCHASE_IN`, `SALE_OUT`, `INTERNAL_CONSUMPTION`, `COLLABORATOR_WITHDRAWAL`). A tela `/owner/inventory` mostra apenas margem unitária na tabela de cadastro. | Nenhum relatório financeiro mostra **CMV (Custo da Mercadoria Vendida)** do período, **lucro bruto de produtos**, **margem % consolidada de revenda**, nem o **custo real de insumos consumidos internamente (`INTERNAL_CONSUMPTION`)** separado de compras de estoque. |
| **Taxas de Meios de Pagamento e D+N** | No frontend (`lib/use-payment-methods.ts`), existem `feePercentage` (padrão: Crédito 3,5%, Débito 1,8%) e `settlementDays` (Crédito D+30, Débito D+1). | Os dados ficam **presos no `localStorage`** (não vão para o banco/backend). Nenhum relatório desconta taxas de maquininha/gateway da receita bruta para mostrar **receita líquida de taxas**, nem usa `settlementDays` para projetar quando o dinheiro do cartão realmente entra na conta. |
| **Fiado / Saldo em Aberto** | `finance_orders` (`total_cents - paid_cents` em comandas `OPEN`), `financial_documents` + `receipts` (`outstandingInCents`), e `client_subscriptions` (`status = 'PAST_DUE'`). | Existe listagem simples de comandas/atendimentos em aberto, mas **não mostra:** aging da inadimplência (atraso 7 / 15 / 30+ dias), saldo devedor **consolidado por cliente** (somando várias comandas do mesmo cliente), nem assinaturas `PAST_DUE` junto com recebíveis. |
| **Previsão de Caixa** | 1) `/finance/summary` já calcula `forecastRevenueInCents` e `forecastCommissionsInCents` (agendamentos futuros `CONFIRMED`/`PENDING`).<br>2) `expenses` possui contas futuras (`PENDING`/`OVERDUE`, `due_date`, `is_recurring`).<br>3) `client_subscriptions` possui `next_billing_date`, `current_period_end` e `price_cents`.<br>4) `finance_orders` possui `openInCents`.<br>5) `payment_charges` possui sinais `PENDING`. | `forecastRevenueInCents` e `forecastCommissionsInCents` **são devolvidos pela API e ignorados nas telas atuais**. As renovações do Clube só aparecem numa lista de 7 dias (`ExecutiveKpisSection`). Não existe nenhum cruzamento de **Entradas Previstas × Saídas Previstas** por dia/semana/mês. |
| **Retorno de Clientes (Visão Financeira)** | `client_return_schedules` (retornos programados com `target_date`, `service_name`, `status`), `clients.total_spent_cents` (LTV acumulado), `clients.last_visit_at`, `clients.acquisition_source`/`utm_campaign`, `recovery_messages`. | A tela `/owner/clients/returns` mostra apenas um potencial heurístico de clientes entre 15–30 dias. **Não mostra** em relatórios financeiros: taxa de retenção/recompra (%), receita de clientes **recorrentes vs. novos**, **LTV médio**, receita prevista dos retornos já agendados (`client_return_schedules`), nem receita efetivamente recuperada de clientes inativos ou por canal de aquisição (`acquisition_source`). |
| **Relatório Imprimível / PDF** | `FinancePrintReport` (`finance-print-report.tsx`) e `finance-report-data.ts` já implementam layout completo para impressão/PDF com KPIs, comparativo, meios de pagamento e despesas. | Componente **órfão** — nenhum botão ou rota abre esse relatório hoje. |

---

## 4. O Que Falta Para Cada Visão Gerencial Essencial

### 4.1 Fechamento de Caixa do Dia
Hoje o Extrato (`/owner/finance/statement`) lista movimentações, mas **não existe fluxo nem modelo de fechamento de caixa**. Falta:
1. **Modelo de Sessão / Fechamento de Caixa no backend** (ex.: tabela `cash_registers` / `cash_closings`):
   - `openingBalanceCents` (fundo de troco / saldo inicial do dia).
   - Registros explícitos de **Suprimento** (reforço de troco) e **Sangria** (retirada de dinheiro do caixa, hoje confundida com despesa/vale).
   - `openedAt`, `openedBy`, `closedAt`, `closedBy`, status (`OPEN` | `CLOSED`).
2. **Conferência física vs. sistema (Quebra de Caixa):**
   - Totais esperados pelo sistema separados por meio de pagamento (**Dinheiro**, **Pix**, **Débito**, **Crédito**, **Transferência**, **Outros**), já deduplicados (comandas + recibos + produtos avulsos + sinais confirmados/retidos + assinaturas pagas no dia).
   - Campo para o operador informar o **valor contado** (principalmente em dinheiro e fechamento da maquininha) e cálculo automático da **diferença (sobra/falta)** com justificativa obrigatória.
3. **Trava e comprovante de fechamento:**
   - Bloqueio/auditoria de lançamentos retroativos após o fechamento do dia (exigindo PIN do proprietário para reabrir, seguindo o mesmo padrão de `finance_orders`).
   - Resumo imprimível / exportável (PDF/CSV) do fechamento diário.

### 4.2 Resultado do Mês (DRE Gerencial)
Hoje o sistema mistura regime de caixa (`realNetProfitInCents`) com regime de competência (`realizedRevenueInCents` só de serviços) e não tem estrutura de DRE. Falta:
1. **Unificação da Receita Bruta (regra canônica em todas as telas):**
   - Serviços avulsos + Produtos (em comanda e avulsos) + Clube VIP (recebido/competência) + Sinais retidos — sem dupla contagem.
2. **Deduções da Receita Bruta:**
   - Descontos concedidos (`finance_orders.discount_cents`) — já existe no banco, mas fora do cálculo do resultado.
   - Estornos e reembolsos (`receipts` reversos + `payment_charges REFUNDED`).
   - **Taxas de meios de pagamento e gateway** (persistir `feePercentage` no backend e gravar `feeCents` em cada pagamento/cobrança no momento da transação, ou calcular via taxa cadastrada).
   - Impostos (opcional/configurável por alíquota simples, ex.: Simples Nacional / MEI).
3. **Custos Variáveis Diretos:**
   - **Comissões geradas/liquidadas** (separando claramente visão **Competência** vs. **Caixa**, sem duplicar `COMMISSION_SETTLEMENT`).
   - **CMV de produtos vendidos** (`quantity × unitCostCents` nos itens de produto vendidos em comandas e `SALE_OUT`).
   - **Custo de insumos consumidos** (`inventory_movements` com `INTERNAL_CONSUMPTION`).
4. **Despesas Operacionais Fixas vs. Variáveis:**
   - `expenses` já possui `expense_type` (`FIXED` | `VARIABLE`) e `category`, mas nenhum relatório separa **Margem de Contribuição** (`Receita Líquida - Custos Variáveis`) e **Lucro Operacional / EBITDA** (`Margem de Contribuição - Despesas Fixas`).
5. **Seletor explícito de Regime (Competência vs. Caixa)** + exportação PDF/CSV do DRE mensal com comparativo Mês Atual vs. Mês Anterior e Margem Líquida (%).

### 4.3 Fluxo de Caixa Previsto
Os ingredientes existem espalhados em 5 tabelas, mas não há motor de projeção nem tela. Falta:
1. **Saldo Inicial de Caixa / Conta Bancária** (ponto de partida para projetar o saldo acumulado dia a dia — hoje não existe saldo inicial configurado).
2. **Persistência de `settlementDays` (D+N) no backend:**
   - Sem salvar o prazo de recebimento de Crédito (ex.: D+30) e Débito (D+1) no banco, vendas no cartão aparecem como dinheiro já disponível hoje.
3. **Endpoint de Projeção de Fluxo de Caixa (`GET /finance/cashflow-forecast?days=30|60|90`)** consolidando por data futura:
   - **Entradas previstas:** agendamentos futuros (`CONFIRMED`/`PENDING`), parcelas/recebíveis de cartão a liquidar (via `settlementDays`), renovações previstas de `client_subscriptions` (`next_billing_date` / projeção mensal recorrente), e comandas/fiados em aberto (`openInCents`) com data esperada de recebimento.
   - **Saídas previstas:** `expenses` `PENDING`/`OVERDUE` por `due_date`, geração/projeção de despesas marcadas com `is_recurring = true` (hoje a flag existe no schema, mas não projeta meses futuros!), comissões prontas/previstas a pagar (`readyCommissionInCents + forecastCommissionsInCents`), e ordens de compra de estoque pendentes.
4. **Visualização na UI:** gráfico de linha de **saldo projetado acumulado** + tabela diária/semanal (Entradas Previstas, Saídas Previstas, Saldo do Dia, Saldo Acumulado) com alerta visual de **dias com risco de caixa negativo**.

### 4.4 Lucro por Serviço, Produto e Profissional
Hoje o sistema mostra apenas **receita bruta** (e às vezes comissão) por serviço/profissional — **em nenhum lugar mostra lucro real**. Falta:

- **Lucro por Serviço:**
  1. **Custo direto do serviço no banco:** `services` hoje tem apenas `price_in_cents` e `duration_minutes` — **não existe** `cost_in_cents` (custo de insumos padrão por atendimento, ex.: lâmina, shampoo, tintura) nem vínculo de ficha técnica com `inventory_items`.
  2. **Fórmula necessária:**  
     `Lucro do Serviço = Receita Líquida do Serviço (após desconto proporcional da comanda) − Comissão do Profissional − Custo de Insumo do Serviço − Taxa Estimada do Meio de Pagamento`.
  3. **Métrica complementar:** Lucro por hora/minuto (`Lucro ÷ durationMinutes`), essencial para precificação em barbearias/salões.

- **Lucro por Produto:**
  1. **Snapshot de custo na comanda:** `finance_order_items` guarda `unit_price_cents`, `subtotal_cents`, `commission_cents` e `reference_id`, mas **não guarda `unit_cost_cents`** no momento da venda (se o custo do produto mudar depois no estoque, o histórico perde precisão).
  2. **Endpoint e tabela de lucratividade de produtos** unificando vendas via `finance_order_items (item_type = 'PRODUCT')` + vendas avulsas `inventory_movements (SALE_OUT sem ORDER)`:  
     `Lucro do Produto = Receita Líquida de Venda − CMV (qty × unitCostCents) − Comissão de Venda − Taxa do Meio de Pagamento`, com **Margem %** e **giro**.

- **Lucro por Profissional:**
  1. **Unificar receita realizada do profissional** (comandas `CLOSED` + agendamentos `COMPLETED` sem comanda, respeitando descontos proporcionais da comanda e excluindo `NO_SHOW`/futuros; decidir regra de rateio para atendimentos do Clube VIP, que hoje entram com receita `0` e distorcem o lucro do profissional).
  2. **Descontar custos atribuíveis ao profissional:**
     - Comissão gerada (`commission_cents`) — já existe.
     - Taxa proporcional do meio de pagamento (se aplicável).
     - Custo de insumos dos serviços executados + CMV dos produtos vendidos por ele.
     - Retiradas de estoque (`COLLABORATOR_WITHDRAWAL` quando não descontadas da comissão).
  3. **Fórmula resultante na UI:**  
     `Receita Gerada | (-) Comissão | (-) Insumos/CMV | (-) Taxas | (=) Lucro Líquido para o Salão | Margem % | Ticket Médio | Lucro por Atendimento`.

---

## Resumo de Prioridade Recomendada (Ordem Lógica)

1. **Ativar as correções já prontas** (revisar/mesclar `fix/financial-dedup-and-reschedule-metrics` no backend após aplicar migration `0049`, e unificar as branches de correção no frontend) + corrigir as 4 divergências remanescentes (`/finance/summary`, `/finance/executive-dashboard`, `/owner/reports/finance` e `receivables.ts`).
2. **Persistir taxas/prazos de meios de pagamento no backend** e **custo de insumos em serviços + snapshot de custo em itens de comanda** (base de dados mínima para lucro real e fluxo de caixa).
3. **Implementar os 4 pilares gerenciais:** Fechamento de Caixa do Dia → DRE / Resultado do Mês → Fluxo de Caixa Previsto → Relatório de Lucratividade (Serviço, Produto e Profissional) com exportação CSV/PDF unificada.
