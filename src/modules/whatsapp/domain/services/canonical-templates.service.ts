import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import type { ProactiveOfferSlot } from "./proactive-slots.service.js";

// Serviço puro de renderização dos 29 templates canônicos (Seção 4.2) e validador anti-alucinação (Seção 1.2).
// Toda formatação de preço, horário, link e código Pix passa por aqui para impedir invenção de dados.

export const CANONICAL_TEMPLATE_KEYS = [
  "NEW_WELCOME",
  "NEW_BOOK",
  "NEW_CLUB",
  "SERVICES",
  "RETURNING_ONCE",
  "VIP_SLOTS",
  "FREQUENT_WELCOME",
  "FREQUENT_SLOTS",
  "USUAL_TIME_TAKEN",
  "AGENDA_HOJE_LOTADA",
  "PRO_SWITCH",
  "HAS_APPOINTMENT",
  "CLUB_EXPIRED",
  "CONFIRMED",
  "SLOT_LOST",
  "OFFER_EXPIRED",
  "CANCELLED",
  "PIX_DEPOSIT",
  "PIX_PAID",
  "PIX_EXPIRED",
  "LATE_PAYMENT_REFUND",
  "CLUB_METHOD",
  "CLUB_CARD",
  "CLUB_PIX",
  "CLUB_WELCOME",
  "PAYMENT_ERROR",
  "BLOCKED",
  "OFF_TOPIC_1",
  "OFF_TOPIC_2",
  "HUMAN",
  "CONTEXTUAL_SLOTS",
  "ASK_CPF",
  "INVALID_CPF",
  "NO_SHOW_WITH_DEPOSIT",
  "NO_SHOW_WITHOUT_DEPOSIT",
] as const;

export type CanonicalTemplateKey = (typeof CANONICAL_TEMPLATE_KEYS)[number];

export interface CanonicalTemplateVars {
  saudacao?: string | null | undefined;
  nome?: string | null | undefined;
  casa?: string | null | undefined;
  publicBookingUrl?: string | null | undefined;
  rotuloDestaque?: string | null | undefined;
  planoNome?: string | null | undefined;
  planoValor?: string | null | undefined;
  beneficiosDoPlano?: string | null | undefined;
  listaServicos?: string | null | undefined;
  servico?: string | null | undefined;
  valor?: string | null | undefined;
  valorTotal?: string | null | undefined;
  valorSinal?: string | null | undefined;
  valorRestante?: string | null | undefined;
  profissional?: string | null | undefined;
  profissionalPreferido?: string | null | undefined;
  outroProfissional?: string | null | undefined;
  periodoHabitual?: string | null | undefined;
  horarioHabitual?: string | null | undefined;
  dia?: string | null | undefined;
  vagas?: string | null | undefined;
  dataHoraAtual?: string | null | undefined;
  dataHora?: string | null | undefined;
  dataVencimento?: string | null | undefined;
  dataVigencia?: string | null | undefined;
  horaLimite?: string | null | undefined;
  linkCartao?: string | null | undefined;
  vipServicesMenu?: string | null | undefined;
  vagasResumo?: string | null | undefined;
  // Flags condicionais para blocos [...]
  showDepositNotice?: boolean | undefined;
  showHabitualPeriodLine?: boolean | undefined;
  showOutOfPlanNotice?: boolean | undefined;
  showClubCoveredLine?: boolean | undefined;
  showVipOutOfPlanLine?: boolean | undefined;
  showRegularValueLine?: boolean | undefined;
  showClubTip?: boolean | undefined;
  showRemainingValue?: boolean | undefined;
  showClubWelcomeSlots?: boolean | undefined;
  showClubOption?: boolean | undefined;
  showHabitualPairLine?: boolean | undefined;
  priceAlreadyInformedInOffer?: boolean | undefined;
  depositOutcome?: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE" | null | undefined;
  prazoEstornoHoras?: number | null | undefined;
}

export interface RenderTemplateOptions {
  isFirstSessionMessage?: boolean;
  recentOutboundMessages?: string[];
}

export function formatCurrencyBrl(cents: number): string {
  const safe = Math.max(0, Math.round(cents)) / 100;
  return `R$ ${safe.toFixed(2).replace(".", ",")}`;
}

export function resolveContextualGreeting(
  now: Date,
  timezone: string,
): "Bom dia" | "Boa tarde" | "Boa noite" {
  const local = getLocalDateTimeParts(now, timezone);
  if (local.hour >= 5 && local.hour < 12) return "Bom dia";
  if (local.hour >= 12 && local.hour < 18) return "Boa tarde";
  return "Boa noite";
}

const NUMBER_EMOJIS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣"] as const;

export function formatNumericIcon(index: number): string {
  return NUMBER_EMOJIS[index] ?? `${index + 1}️⃣`;
}

function addDaysLocal(dateStr: string, offset: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + offset));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function formatLocalDayLabel(
  localDate: string,
  now: Date,
  timezone: string,
): string {
  const today = getLocalDateTimeParts(now, timezone).dateString;
  const tomorrow = addDaysLocal(today, 1);
  if (localDate === today) return "Hoje";
  if (localDate === tomorrow) return "Amanhã";
  const [, month, day] = localDate.split("-");
  return `${day}/${month}`;
}

export function formatLocalDateTimeLabel(
  localDate: string,
  localTime: string,
  now: Date,
  timezone: string,
): string {
  const today = getLocalDateTimeParts(now, timezone).dateString;
  const tomorrow = addDaysLocal(today, 1);
  if (localDate === today) return `hoje às ${localTime}`;
  if (localDate === tomorrow) return `amanhã às ${localTime}`;
  const [, month, day] = localDate.split("-");
  return `${day}/${month} às ${localTime}`;
}

export function formatSlotOptions(
  slots: ProactiveOfferSlot[],
  timezone: string,
  now: Date,
): string {
  const limited = slots.slice(0, 3);
  const distinctPros = new Set(limited.map((s) => s.collaboratorId));
  const distinctDates = new Set(limited.map((s) => s.localDate));
  return limited
    .map((slot, index) => {
      const daySuffix =
        distinctDates.size > 1
          ? ` (${formatLocalDayLabel(slot.localDate, now, timezone)})`
          : "";
      const proSuffix = distinctPros.size > 1 ? ` (com ${slot.collaboratorName})` : "";
      return `${formatNumericIcon(index)} *${slot.localTime}*${daySuffix}${proSuffix}`;
    })
    .join("\n");
}

export function normalizeCanonicalWhatsAppText(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
    .replace(/[\u{1F4C5}\u{1F4C6}\u{1F5D3}]\uFE0F?/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;:!?])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatGreetingHeader(
  saudacao: string | null | undefined,
  nome: string | null | undefined,
  isFirstSessionMessage: boolean,
  punctuation: "!" | "." = "!",
): string {
  const cleanName = nome?.trim() || null;
  if (isFirstSessionMessage && saudacao) {
    if (punctuation === "!") {
      return cleanName ? `${saudacao}, ${cleanName}! Tudo bem?` : `${saudacao}! Tudo bem?`;
    }
    return cleanName ? `${saudacao}, ${cleanName}${punctuation}` : `${saudacao}${punctuation}`;
  }
  return cleanName ? `${cleanName}${punctuation}` : "Olá!";
}

function firstNameOnly(nome: string | null | undefined): string {
  const trimmed = nome?.trim();
  if (!trimmed) return "";
  return trimmed.split(/\s+/)[0] ?? "";
}

function hasRecentGeneralClubExplanation(recentOutboundMessages: string[]): boolean {
  const window = recentOutboundMessages.slice(-4);
  return window.some(
    (msg) =>
      msg.includes("mensalidade fixa") ||
      msg.includes("nunca precisa pagar sinal para reservar"),
  );
}

function formatPreSlotsValueNotice(vars: CanonicalTemplateVars): string {
  if (vars.priceAlreadyInformedInOffer) return "";
  const lines: string[] = [];
  if (vars.servico && vars.valor) {
    lines.push(`• *Serviço:* ${vars.servico} (*${vars.valor}*)`);
  } else if (vars.valor) {
    lines.push(`• *Valor:* *${vars.valor}*`);
  }
  if (vars.showDepositNotice && vars.valorSinal) {
    lines.push(`• *Sinal via Pix:* *${vars.valorSinal}*`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function renderCanonicalTemplate(
  key: CanonicalTemplateKey,
  vars: CanonicalTemplateVars,
  options?: RenderTemplateOptions,
): string {
  const isFirst = options?.isFirstSessionMessage ?? true;
  const recent = options?.recentOutboundMessages ?? [];
  const nome = firstNameOnly(vars.nome);
  const nomePrefixComma = nome ? `${nome}, ` : "";
  const casa = vars.casa?.trim() || "nossa barbearia";
  const portal = vars.publicBookingUrl?.trim() || "";
  const greeting = vars.saudacao?.trim() || "Olá";
  const header = formatGreetingHeader(greeting, nome, isFirst, "!");
  const headerDot = formatGreetingHeader(greeting, nome, isFirst, ".");

  let raw = "";

  switch (key) {
    case "NEW_WELCOME": {
      raw = [
        `${header} Seja muito bem-vindo(a) à *${casa}* 💈`,
        "",
        "Sou o assistente virtual da casa e resolvo tudo com você por aqui mesmo, sem fila de espera.",
        "",
        "Como é a sua primeira vez por aqui, escolha como prefere começar (responda com o *número*):",
        "1️⃣ *Agendar horário agora* — escolhemos o serviço e já te mostro as vagas livres.",
        "2️⃣ *Conhecer o Clube VIP* — explico como funciona nosso plano mensal com economia e sem sinal.",
        "3️⃣ *Ver serviços e valores* — envio nossa tabela de preços e duração.",
        "",
        "💬 *Dica:* Se já souber o que quer, pode escrever direto. Ex: _\"Quero fazer corte e barba amanhã às 15h\"_.",
        portal ? `📲 *Fotos da equipe e grade completa:* ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "NEW_BOOK": {
      raw = `Perfeito${nome ? `, ${nome}` : ""}! Para eu te mostrar os melhores horários, me diga só *qual serviço* você deseja e *qual dia e turno* prefere (ex: hoje à tarde ou amanhã de manhã).`;
      break;
    }

    case "NEW_CLUB": {
      const skipIntro = hasRecentGeneralClubExplanation(recent);
      const rotulo = vars.rotuloDestaque?.trim() || "Nossa sugestão";
      const lines = [
        ...(skipIntro
          ? []
          : [
              "No *Clube VIP*, você paga uma mensalidade fixa, garante seus atendimentos com economia e nunca precisa pagar sinal para reservar.",
              "",
            ]),
        `👑 *${rotulo}:* *${vars.planoNome ?? "Clube VIP"}* por *${vars.planoValor ?? ""}/mês* (${vars.beneficiosDoPlano ?? "benefícios exclusivos"}).`,
        "",
        "Você gostaria de *assinar o Clube* agora ou prefere *agendar uma visita avulsa* primeiro para conhecer nosso trabalho?",
      ];
      raw = lines.join("\n");
      break;
    }

    case "SERVICES": {
      raw = [
        "Aqui estão nossos principais serviços:",
        vars.listaServicos ?? "",
        "",
        `Qual deles você gostaria de agendar? É só me dizer o serviço e o horário${portal ? ` (ou escolher pela agenda online: ${portal})` : ""}.`,
      ].join("\n");
      break;
    }

    case "RETURNING_ONCE": {
      const depositLine =
        vars.showDepositNotice && vars.valorSinal
          ? `Para reservar, há um sinal de *${vars.valorSinal}* via Pix.`
          : null;
      raw = [
        `${header} Que bom ter você de volta à *${casa}* 💈`,
        "",
        `Quer repetir *${vars.servico ?? "seu atendimento"}* (*${vars.valor ?? ""}*) com *${vars.profissional ?? "nossa equipe"}* hoje? Ainda temos estes horários livres *hoje*:`,
        vars.vagas ?? "",
        ...(depositLine ? [depositLine] : []),
        "",
        "Responda com o *número da opção* para confirmar hoje, ou *prefere que eu veja amanhã*?",
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "VIP_SLOTS": {
      const habitPrefix =
        vars.showHabitualPeriodLine && vars.periodoHabitual
          ? `Como você costuma agendar no período da *${vars.periodoHabitual}*, já deixei tudo pronto para você. `
          : "";
      const outOfPlanLine =
        vars.showOutOfPlanNotice && vars.valor
          ? `Este serviço ou dia está fora da cobertura do plano: valor avulso de *${vars.valor}*, sem sinal.`
          : null;
      const planLabel = vars.planoNome?.trim() || "Clube VIP";
      if (vars.vipServicesMenu) {
        const todayTimesLine = vars.vagasResumo
          ? `Horários livres *${(vars.dia ?? "hoje").toLowerCase()}* para *${vars.servico ?? "seu atendimento"}* com *${vars.profissional ?? "nossa equipe"}*: ${vars.vagasResumo}.`
          : null;
        raw = [
          `${header} Que alegria te receber na *${casa}*! Seu *${planLabel}* está ativo 👑`,
          "",
          `${habitPrefix}Seu plano cobre estes serviços e combos sem custo adicional e sem sinal — qual você gostaria de fazer hoje?`,
          vars.vipServicesMenu,
          ...(todayTimesLine ? ["", todayTimesLine] : []),
          ...(outOfPlanLine ? [outOfPlanLine] : []),
          "",
          "É só responder com o *número do serviço* que eu já separo os horários, ou mandar direto o *horário* desejado!",
          portal ? `Agenda online: ${portal}` : "",
        ]
          .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
          .join("\n");
        break;
      }
      raw = [
        `${header} Que alegria te receber na *${casa}*! Seu *${planLabel}* está ativo 👑`,
        "",
        `${habitPrefix}Separei estas opções de *${vars.servico ?? "Atendimento"}* com *${vars.profissional ?? "nossa equipe"}* para *${(vars.dia ?? "hoje").toLowerCase()}*:`,
        vars.vagas ?? "",
        ...(outOfPlanLine ? [outOfPlanLine] : []),
        "",
        "Responda com o *número da opção* (ou o horário direto) para confirmar agora, ou me avise se *prefere outro dia ou serviço do seu plano*.",
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "FREQUENT_WELCOME": {
      // Só personaliza a frase de hábito quando há >= 3 atendimentos concluídos com aquela exata combinação serviço + profissional.
      const habitualLine =
        vars.showHabitualPairLine && vars.servico && vars.profissional
          ? `Sempre ótimo cuidar do seu *${vars.servico}* com *${vars.profissional}*!`
          : null;
      raw = [
        `${header} Bom te ver de volta à *${casa}* 💈`,
        ...(habitualLine ? ["", habitualLine] : []),
        "",
        "Como você prefere continuar hoje? _(responda com o *número* da opção)_:",
        "1️⃣ *Agendar horário hoje*",
        "2️⃣ *Assinar o Clube VIP* (economize e não pague sinal)",
        "3️⃣ *Ver outros serviços/horários*",
        "",
        '💬 Dica: você também pode responder *"quero assinar o clube"* ou me dizer direto o dia e horário.',
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "FREQUENT_SLOTS": {
      const habitPrefix =
        vars.showHabitualPeriodLine && vars.periodoHabitual
          ? `Como você costuma agendar no período da *${vars.periodoHabitual}*, já separei estas opções. `
          : "";
      const depositLine =
        vars.showDepositNotice && vars.valorSinal
          ? `Para reservar, há um sinal de *${vars.valorSinal}* via Pix.`
          : null;
      const clubLine = vars.showClubOption
        ? '👑 *Assinar o Clube VIP* (economize e não pague sinal) — responda *"quero assinar o clube"* para ver o plano e escolher Cartão ou Pix.'
        : null;
      raw = [
        `${header} Bom te ver de volta à *${casa}* 💈`,
        "",
        `${habitPrefix}*${vars.servico ?? "Atendimento"}* (*${vars.valor ?? ""}*) com *${vars.profissional ?? "nossa equipe"}*, hoje:`,
        vars.vagas ?? "",
        ...(depositLine ? [depositLine] : []),
        ...(clubLine ? [clubLine] : []),
        "",
        "Responda com o *número da opção* para fechar hoje, ou *prefere que eu veja amanhã*?",
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "USUAL_TIME_TAKEN": {
      const valueHeader = formatPreSlotsValueNotice(vars);
      const usualIntro = isFirst
        ? `${header} Puxa, o horário das *${vars.horarioHabitual ?? ""}* com *${vars.profissional ?? "nossa equipe"}* já está preenchido hoje, mas ainda temos estas vagas livres com ele no dia de hoje:`
        : `Puxa${nome ? `, ${nome}` : ""}, o horário das *${vars.horarioHabitual ?? ""}* com *${vars.profissional ?? "nossa equipe"}* já está preenchido hoje, mas ainda temos estas vagas livres com ele no dia de hoje:`;
      raw = [
        usualIntro,
        `${valueHeader}${vars.vagas ?? ""}`,
        "",
        "Algum desses funciona para você hoje (responda com o *número*), ou *prefere que eu veja amanhã*?",
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "AGENDA_HOJE_LOTADA": {
      const valueHeader = formatPreSlotsValueNotice(vars);
      raw = [
        `${nomePrefixComma}a agenda de hoje com *${vars.profissional ?? "nossa equipe"}* já está completamente preenchida, mas já separei as opções livres para *${vars.dia ?? "amanhã"}*:`,
        `${valueHeader}${vars.vagas ?? ""}`,
        "",
        "Qual opção você prefere confirmar?",
        portal ? `Agenda online: ${portal}` : "",
      ]
        .filter((line, idx, arr) => !(line === "" && idx === arr.length - 1))
        .join("\n");
      break;
    }

    case "PRO_SWITCH": {
      const valueHeader = formatPreSlotsValueNotice(vars);
      raw = [
        `${nomePrefixComma}*${vars.profissionalPreferido ?? "seu profissional"}* não tem mais vagas disponíveis hoje. Com *${vars.outroProfissional ?? "outro profissional"}*, temos estes horários livres hoje:`,
        `${valueHeader}${vars.vagas ?? ""}`,
        "",
        `Quer confirmar algum desses hoje ou prefere que eu veja outro dia com *${vars.profissionalPreferido ?? "ele"}*?`,
      ].join("\n");
      break;
    }

    case "HAS_APPOINTMENT": {
      const intro = isFirst
        ? `${header}\n\nVi aqui que você já tem *${vars.servico ?? "um atendimento"}* agendado com *${vars.profissional ?? "nossa equipe"}* para *${vars.dataHoraAtual ?? ""}*.`
        : `${nomePrefixComma}vi aqui que você já tem *${vars.servico ?? "um atendimento"}* agendado com *${vars.profissional ?? "nossa equipe"}* para *${vars.dataHoraAtual ?? ""}*.`;
      raw = [
        intro,
        "",
        "Você deseja *manter* esse horário ou prefere *substituir* por um novo? _(O horário atual só é cancelado depois que o novo for confirmado)._",
      ].join("\n");
      break;
    }

    case "CLUB_EXPIRED": {
      const depositLine =
        vars.showDepositNotice && vars.valorSinal
          ? `No atendimento avulso, a reserva pede um sinal de *${vars.valorSinal}* via Pix.`
          : null;
      raw = [
        `${header} Notei que a sua assinatura do *Clube VIP* venceu em *${vars.dataVencimento ?? "data anterior"}*.`,
        "",
        `Você pode renovar seu plano ou agendar *${vars.servico ?? "seu atendimento"}* no valor avulso (*${vars.valor ?? ""}*). Ainda temos estas vagas *hoje* com *${vars.profissional ?? "nossa equipe"}*:`,
        vars.vagas ?? "",
        ...(depositLine ? [depositLine] : []),
        "",
        "Responda com o *número da opção*, peça outro dia ou escreva *Renovar*.",
      ].join("\n");
      break;
    }

    case "CONFIRMED": {
      const lines = [
        `✅ *Agendamento confirmado${nome ? `, ${nome}` : ""}!*`,
        `• *Serviço:* ${vars.servico ?? ""}`,
        `• *Profissional:* ${vars.profissional ?? ""}`,
        `• *Quando:* ${vars.dataHora ?? ""}`,
      ];
      if (vars.showClubCoveredLine) {
        lines.push("• *Plano:* Coberto pelo Clube VIP");
      } else if (vars.showVipOutOfPlanLine) {
        lines.push(`• *Valor avulso:* ${vars.valor ?? ""} (isento de sinal por ser assinante)`);
      } else if (vars.showRegularValueLine !== false && vars.valor) {
        lines.push(`• *Valor:* ${vars.valor}`);
      }
      lines.push("");
      if (vars.showClubTip && vars.beneficiosDoPlano && !hasRecentGeneralClubExplanation(recent)) {
        lines.push(
          `💡 *Dica rápida:* Como você corta com frequência conosco, no *Clube VIP* você conta com ${vars.beneficiosDoPlano} e não paga sinal. Para conhecer, escreva *Clube*!`,
        );
      }
      lines.push(
        `Se precisar remarcar depois, é só me chamar${portal ? ` ou acessar: ${portal}` : "."}`,
      );
      raw = lines.join("\n");
      break;
    }

    case "SLOT_LOST": {
      const valueHeader = formatPreSlotsValueNotice(vars);
      raw = [
        `${nomePrefixComma}esse horário acabou de ser preenchido, sinto muito. Ainda temos estas vagas disponíveis:`,
        `${valueHeader}${vars.vagas ?? ""}`,
        "",
        "Qual opção você prefere?",
      ].join("\n");
      break;
    }

    case "OFFER_EXPIRED": {
      const valueHeader = formatPreSlotsValueNotice(vars);
      raw = [
        `${nomePrefixComma}atualizei a agenda agora para garantir horários disponíveis:`,
        `${valueHeader}${vars.vagas ?? ""}`,
        "",
        "Qual opção você prefere?",
      ].join("\n");
      break;
    }

    case "CANCELLED": {
      if (vars.depositOutcome === "REFUNDED") {
        const amountPart = vars.valorSinal ? ` (*${vars.valorSinal}*)` : "";
        raw = `Tudo certo${nome ? `, ${nome}` : ""}: seu horário de *${vars.dataHora ?? ""}* foi cancelado e o valor pago do sinal${amountPart} será estornado conforme a política da barbearia. Quando quiser remarcar, é só me chamar por aqui!`;
      } else if (vars.depositOutcome === "RETAINED") {
        const amountPart = vars.valorSinal ? ` (*${vars.valorSinal}*)` : "";
        const deadlinePart =
          typeof vars.prazoEstornoHoras === "number" && vars.prazoEstornoHoras > 0
            ? ` (menos de ${vars.prazoEstornoHoras}h de antecedência)`
            : "";
        raw = `Tudo certo${nome ? `, ${nome}` : ""}: seu horário de *${vars.dataHora ?? ""}* foi cancelado. Atenção: por estar fora do prazo da política da barbearia${deadlinePart}, o valor pago do sinal${amountPart} não será estornado. Quando quiser remarcar, é só me chamar por aqui!`;
      } else {
        raw = `Tudo certo${nome ? `, ${nome}` : ""}: seu horário de *${vars.dataHora ?? ""}* foi cancelado. Quando quiser remarcar, é só me chamar por aqui!`;
      }
      break;
    }

    case "PIX_DEPOSIT": {
      raw = [
        `Perfeito${nome ? `, ${nome}` : ""}! Pré-reservei seu horário até *${vars.horaLimite ?? ""}*:`,
        `• *Serviço:* ${vars.servico ?? ""} (${vars.valorTotal ?? vars.valor ?? ""})`,
        `• *Profissional:* ${vars.profissional ?? ""}`,
        `• *Quando:* ${vars.dataHora ?? ""}`,
        "",
        `Para confirmar definitivamente, pague o sinal de *${vars.valorSinal ?? ""}* com o *Pix Copia e Cola* a seguir. Assim que o pagamento cair, confirmo aqui na hora! 👇`,
      ].join("\n");
      break;
    }

    case "PIX_PAID": {
      const remainingLine =
        vars.showRemainingValue && vars.valorRestante
          ? `Restante a pagar na barbearia: *${vars.valorRestante}*.`
          : null;
      raw = [
        `✅ *Pagamento confirmado e horário garantido${nome ? `, ${nome}` : ""}!*`,
        `Recebemos o seu sinal de *${vars.valorSinal ?? ""}*. *${vars.servico ?? ""}* com *${vars.profissional ?? ""}* está confirmado para *${vars.dataHora ?? ""}*.`,
        ...(remainingLine ? [remainingLine] : []),
        "",
        `Se precisar remarcar depois, é só me chamar${portal ? ` ou acessar: ${portal}` : ""}. Te esperamos!`,
      ].join("\n");
      break;
    }

    case "PIX_EXPIRED": {
      raw = [
        `Olá${nome ? `, ${nome}` : ""}! Como o pagamento do sinal não foi identificado até *${vars.horaLimite ?? ""}*, a pré-reserva de *${vars.dataHora ?? ""}* voltou a ficar livre na agenda. Não pague o código anterior.`,
        "",
        "Se ainda quiser agendar, é só me avisar que verifico os horários disponíveis!",
      ].join("\n");
      break;
    }

    case "LATE_PAYMENT_REFUND": {
      raw = `${nomePrefixComma}recebemos o seu pagamento após o prazo de 15 minutos e o horário já havia sido ocupado. Já solicitei o estorno integral de *${vars.valorSinal ?? ""}* e encaminhei sua conversa para nossa equipe te ajudar com um novo horário.`;
      break;
    }

    case "CLUB_METHOD": {
      raw = [
        `Ótima escolha${nome ? `, ${nome}` : ""}! *${vars.planoNome ?? "Clube VIP"}* por *${vars.planoValor ?? ""}/mês*.`,
        ...(vars.beneficiosDoPlano ? [`Benefícios inclusos: ${vars.beneficiosDoPlano}.`] : []),
        "Como você prefere pagar?",
        "1️⃣ *Cartão de crédito* (com renovação automática)",
        "2️⃣ *Pix* (válido por 1 mês)",
      ].join("\n");
      break;
    }

    case "CLUB_CARD": {
      raw = [
        `Para ativar o *${vars.planoNome ?? "Clube VIP"}* com renovação automática, conclua o pagamento neste link seguro:`,
        vars.linkCartao ?? "",
        "",
        "Assim que for confirmado, eu mesmo te aviso por aqui!",
      ].join("\n");
      break;
    }

    case "CLUB_PIX": {
      raw = `Para ativar o *${vars.planoNome ?? "Clube VIP"}* por 1 mês, pague *${vars.planoValor ?? ""}* usando o *Pix Copia e Cola* a seguir. Assim que o pagamento cair, seu Clube VIP é ativado na hora! 👇`;
      break;
    }

    case "CLUB_WELCOME": {
      const slotsBlock =
        vars.showClubWelcomeSlots && vars.vagas
          ? `\n\nQuer aproveitar e já agendar seu atendimento? Para *${vars.dia ?? "hoje"}*, tenho estas vagas:\n${vars.vagas}`
          : "";
      raw = `👑 *Bem-vindo(a) ao Clube VIP${nome ? `, ${nome}` : ""}!* Sua assinatura está ativa até *${vars.dataVigencia ?? ""}*.${slotsBlock}`;
      break;
    }

    case "PAYMENT_ERROR": {
      raw = `${nomePrefixComma}não consegui gerar o link de pagamento agora. Nada foi cobrado e já encaminhei você para nossa equipe concluir por aqui.`;
      break;
    }

    case "BLOCKED": {
      raw = `${headerDot} No momento não consigo concluir agendamentos automáticos por aqui para o seu cadastro. Já sinalizei nossa equipe de atendimento para continuar com você em instantes! 💈`;
      break;
    }

    case "OFF_TOPIC_1": {
      raw = `Por aqui, sou o assistente da *${casa}* e cuido apenas de *agendamentos, horários, serviços, Clube VIP e pagamentos*. Como posso te ajudar hoje?`;
      break;
    }

    case "OFF_TOPIC_2": {
      raw =
        "Como não identifiquei um pedido relacionado aos nossos serviços, talvez nossa equipe ajude melhor. Se quiser falar com um atendente, basta responder *Atendente*.";
      break;
    }

    case "HUMAN": {
      raw = `Claro${nome ? `, ${nome}` : ""}! Encaminhei sua conversa para nossa equipe com o resumo anotado para você não precisar repetir nada. Em instantes alguém continua por aqui!`;
      break;
    }

    case "CONTEXTUAL_SLOTS": {
      // Template neutro para oferta/retomada de vagas no meio da conversa (ou cliente novo com vagas reais), sem nunca disparar boas-vindas.
      const depositLine =
        vars.showDepositNotice && vars.valorSinal
          ? `• *Sinal via Pix:* *${vars.valorSinal}*`
          : null;
      const outOfPlanLine =
        vars.showOutOfPlanNotice && vars.valor
          ? `Este serviço ou dia está fora da cobertura do plano: valor avulso de *${vars.valor}*, sem sinal.`
          : null;
      const clubLine = vars.showClubOption
        ? '👑 *Assinar o Clube VIP* (economize e não pague sinal) — responda *"quero assinar o clube"* para ver o plano e escolher Cartão ou Pix.'
        : null;
      const planLabel = vars.planoNome?.trim() || "plano";
      const serviceHeader =
        vars.servico && vars.valor
          ? vars.showClubCoveredLine
            ? `*${vars.servico}* _(incluso no ${planLabel})_ com *${vars.profissional ?? "nossa equipe"}*`
            : `*${vars.servico}* (*${vars.valor}*) com *${vars.profissional ?? "nossa equipe"}*`
          : vars.servico
            ? `*${vars.servico}* com *${vars.profissional ?? "nossa equipe"}*`
            : `horários com *${vars.profissional ?? "nossa equipe"}*`;
      raw = [
        `${nomePrefixComma}separei estes horários livres para *${(vars.dia ?? "hoje").toLowerCase()}* (${serviceHeader}):`,
        vars.vagas ?? "",
        ...(depositLine ? [depositLine] : []),
        ...(outOfPlanLine ? [outOfPlanLine] : []),
        ...(clubLine ? [clubLine] : []),
        "",
        "Responda com o *número da opção* (ou o horário direto) para confirmar, ou me diga outro dia/profissional.",
      ].join("\n");
      break;
    }

    case "ASK_CPF": {
      const targetLabel =
        vars.servico && vars.dataHora
          ? `*${vars.servico}* (${vars.dataHora})`
          : vars.planoNome
            ? `*${vars.planoNome}*`
            : "sua reserva";
      const depositPart = vars.valorSinal ? ` de *${vars.valorSinal}*` : "";
      raw = `Perfeito${nome ? `, ${nome}` : ""}! Para gerar o Pix do sinal${depositPart} e garantir ${targetLabel}, me informe por favor o seu *CPF* (somente os 11 números).`;
      break;
    }

    case "INVALID_CPF": {
      raw = `${nomePrefixComma}o CPF informado não é válido. Por favor, confira e envie novamente os *11 dígitos do seu CPF* (ex: 12345678901) para eu gerar o Pix e confirmar sua reserva.`;
      break;
    }

    case "NO_SHOW_WITH_DEPOSIT": {
      const servicoLabel = vars.servico ? ` de *${vars.servico}*` : "";
      const dataHoraLabel = vars.dataHora ? ` (${vars.dataHora})` : "";
      const valorSinalPart = vars.valorSinal ? ` de *${vars.valorSinal}*` : "";
      const bookingLine = portal
        ? `\n\nQuando quiser marcar um novo horário, é só responder por aqui ou agendar diretamente pelo nosso link: ${portal}`
        : "\n\nQuando quiser marcar um novo horário, é só me chamar por aqui que encontro a melhor opção para você.";
      raw = [
        `${header} Sentimos muito que você não conseguiu comparecer ao seu atendimento${servicoLabel}${dataHoraLabel} na *${casa}*.`,
        "",
        `Conforme a nossa política de reserva, em caso de não comparecimento *não há direito à devolução ou reembolso do valor pago de sinal${valorSinalPart}*.${bookingLine}`,
      ].join("\n");
      break;
    }

    case "NO_SHOW_WITHOUT_DEPOSIT": {
      const servicoLabel = vars.servico ? ` de *${vars.servico}*` : "";
      const dataHoraLabel = vars.dataHora ? ` (${vars.dataHora})` : "";
      const bookingLine = portal
        ? `\n\nSe quiser reagendar um novo horário, é só responder por aqui ou escolher direto pelo nosso link: ${portal}`
        : "\n\nSe quiser reagendar um novo horário, é só me chamar por aqui que terei o maior prazer em te ajudar!";
      raw = [
        `${header} Sentimos muito que você não conseguiu comparecer ao seu atendimento${servicoLabel}${dataHoraLabel} na *${casa}*.`,
        "",
        `Espero que esteja tudo bem com você!${bookingLine}`,
      ].join("\n");
      break;
    }
  }

  return normalizeCanonicalWhatsAppText(raw);
}

export type GreetingResumeKind =
  | "PENDING_OPTIONS"
  | "PENDING_REPLACE"
  | "UPCOMING_APPOINTMENT"
  | "CONTINUE";

// Resposta para saudação repetida ("oi" de novo) no mesmo dia: nunca reinicia a abertura genérica
// e nunca exibe valores, retomando apenas a pendência ativa (opções, substituição ou horário já marcado).
export function renderGreetingResumeReply(vars: {
  kind: GreetingResumeKind;
  nome?: string | null | undefined;
  servico?: string | null | undefined;
  profissional?: string | null | undefined;
  dataHora?: string | null | undefined;
}): string {
  const nome = firstNameOnly(vars.nome);
  const oi = nome ? `Oi, ${nome}! 😊` : "Oi! 😊";
  let raw: string;
  switch (vars.kind) {
    case "PENDING_OPTIONS":
      raw = `${oi} Ainda estou por aqui aguardando você escolher uma das opções acima (ou me dizer o horário que prefere), ou se precisar de ajuda com algo mais é só falar!`;
      break;
    case "PENDING_REPLACE":
      raw = `${oi} Ainda estou por aqui aguardando você me dizer se prefere *manter* ou *substituir* o seu horário atual. Se precisar de ajuda com algo mais, é só falar!`;
      break;
    case "UPCOMING_APPOINTMENT":
      raw = `${oi} Seu horário de *${vars.servico ?? "atendimento"}* com *${vars.profissional ?? "nossa equipe"}* segue confirmado para *${vars.dataHora ?? "o horário combinado"}*. Posso te ajudar com mais alguma coisa?`;
      break;
    default:
      raw = `${oi} Continuo por aqui! Quer que eu veja horários disponíveis pra você ou posso te ajudar com outra coisa?`;
  }
  return normalizeCanonicalWhatsAppText(raw);
}

// Resposta neutra quando não há vagas nos próximos 14 dias: mantém a IA ativa (sem transbordo humano).
export function renderNoSlotsReply(nomeRaw?: string | null): string {
  const nome = firstNameOnly(nomeRaw);
  return normalizeCanonicalWhatsAppText(
    `Poxa${nome ? `, ${nome}` : ""}, no momento não encontrei horários livres nos próximos dias. 😕 Se quiser, me diga um dia ou período de sua preferência que eu verifico de novo pra você!`,
  );
}

export interface ReplyValidationContext {
  allowedTimes: string[];
  allowedAmountsBrl: string[];
  openDebtCents?: number | undefined;
}

export interface ReplyValidationResult {
  valid: boolean;
  violations: string[];
}

function normalizeTimeToken(raw: string): string {
  const [h, m] = raw.split(":");
  return `${h!.padStart(2, "0")}:${m!}`;
}

function parseMoneyTokenToCents(raw: string): number | null {
  const cleaned = raw
    .replace(/r\$/gi, "")
    .replace(/\breais\b/gi, "")
    .trim();
  if (!cleaned) return null;
  // Formato brasileiro com milhares (ex.: 1.250,00 ou 1.250) ou decimal com vírgula/ponto (ex.: 50,00 / 50.00 / 50)
  let normalized: string;
  if (cleaned.includes(",")) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
    normalized = cleaned.replace(/\./g, "");
  } else {
    normalized = cleaned;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100);
}

// Validador anti-alucinação (Seção 1.2):
// Rejeita qualquer variável residual ({...}), colchete residual ([...]), horário ou preço não autorizado no turno.
export function validateRenderedReply(
  text: string,
  allowedContext: ReplyValidationContext,
): ReplyValidationResult {
  const violations: string[] = [];

  const residualBraces = text.match(/\{[a-zA-Z0-9_]+\}/g);
  if (residualBraces) {
    violations.push(`Placeholder não resolvido: ${residualBraces.join(", ")}`);
  }

  const residualBrackets = text.match(/\[[^\]\n]{3,}\]/g);
  if (residualBrackets) {
    violations.push(`Bloco condicional não resolvido: ${residualBrackets.join(", ")}`);
  }

  const allowedTimes = new Set(allowedContext.allowedTimes.map(normalizeTimeToken));
  const timeMatches = text.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
  for (const t of timeMatches) {
    const normalized = normalizeTimeToken(t);
    if (!allowedTimes.has(normalized)) {
      violations.push(`Horário não presente no contexto: ${normalized}`);
    }
  }

  const allowedAmountsCents = new Set<number>();
  for (const rawAllowed of allowedContext.allowedAmountsBrl) {
    const cents = parseMoneyTokenToCents(rawAllowed);
    if (cents !== null) allowedAmountsCents.add(cents);
  }
  const currencyMatches = text.match(/R\$\s*\d+(?:\.\d{3})*(?:[.,]\d{1,2})?/gi) ?? [];
  const reaisMatches = text.match(/\b\d+(?:\.\d{3})*(?:[.,]\d{1,2})?\s*reais\b/gi) ?? [];
  for (const m of [...currencyMatches, ...reaisMatches]) {
    const cents = parseMoneyTokenToCents(m);
    if (cents !== null && !allowedAmountsCents.has(cents)) {
      violations.push(`Valor monetário não presente no contexto: ${m.trim()}`);
    }
  }

  if (allowedContext.openDebtCents === 0) {
    const normalizedText = text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    const debtMention =
      /\b(saldo\s+(pendente|devedor|em\s+aberto)|debito(s)?\s+(pendente|em\s+aberto|atrasad\w*)|valor(es)?\s+(atrasad\w*|em\s+aberto)|pendencia(s)?\s+(financeira|em\s+aberto)|cobranca(s)?\s+(em\s+aberto|atrasad\w*))\b/.test(
        normalizedText,
      );
    const negatedDebt =
      /\b(sem|nao\s+(ha|tem|existe|possui)|nenhum)\s+(saldo\s+(pendente|devedor|em\s+aberto)|debito|pendencia)\b/.test(
        normalizedText,
      );
    if (debtMention && !negatedDebt) {
      violations.push("Mencionou saldo pendente ou débito inexistente com openDebtCents === 0");
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}
