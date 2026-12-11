export type ReminderTemplateId = "buttons" | "plain" | "whatsapp" | "external" | "custom";
export type ReminderLocale = "pt-BR" | "es";

export interface ReminderRenderContext {
  clientName: string;
  companyName: string;
  professionalName: string;
  serviceName: string;
  date: string;
  time: string;
  appUrl?: string;
}

export interface ReminderTemplateConfig {
  template: ReminderTemplateId;
  message?: string | null;
  servicePhone?: string | null;
  externalUrl?: string | null;
}

export interface ReminderButtonOption {
  id: "confirm" | "cancel";
  label: string;
}

export function getReminderButtonsMetadata(
  template: ReminderTemplateId,
  locale: ReminderLocale = "pt-BR",
): ReminderButtonOption[] | undefined {
  if (template !== "buttons") return undefined;
  return locale === "es"
    ? [
        { id: "confirm", label: "Confirmar" },
        { id: "cancel", label: "Cancelar" },
      ]
    : [
        { id: "confirm", label: "Confirmar" },
        { id: "cancel", label: "Cancelar" },
      ];
}

// Variáveis oficiais exibidas na configuração; {responsavel} e {cliente} seguem aceitos como aliases retrocompatíveis.
export const REMINDER_VARIABLES = [
  "nome",
  "empresa",
  "data",
  "hora",
  "profissional",
  "servico",
  "appURL",
] as const;

const STANDARD_TEMPLATES: Record<ReminderLocale, string> = {
  "pt-BR": [
    "Olá *{nome}*!",
    "",
    "Você tem um compromisso em *{empresa}*:",
    "",
    "Data: *{data}* às *{hora}*",
    "Profissional: *{profissional}*",
    "Serviço: *{servico}*",
  ].join("\n"),
  es: [
    "¡Hola *{nome}*!",
    "",
    "Tienes una cita en *{empresa}*:",
    "",
    "Fecha: *{data}* a las *{hora}*",
    "Profesional: *{profissional}*",
    "Servicio: *{servico}*",
  ].join("\n"),
};

export const DEFAULT_CUSTOM_REMINDER_MESSAGES: Record<ReminderLocale, string> = {
  "pt-BR": [
    STANDARD_TEMPLATES["pt-BR"],
    "",
    "Iremos te aguardar no dia e horário acima, caso tenha qualquer imprevisto por favor nos avise.",
    "",
    "Clique: {appURL}",
  ].join("\n"),
  es: [
    STANDARD_TEMPLATES.es,
    "",
    "Te esperamos en el día y horario indicados; ante cualquier imprevisto, por favor avísanos.",
    "",
    "Enlace: {appURL}",
  ].join("\n"),
};

export function getReminderTemplate(
  template: ReminderTemplateId,
  locale: ReminderLocale = "pt-BR",
  customMessage?: string | null,
): string {
  // Todos os 5 modelos incluem cliente, estabelecimento e profissional; no modo personalizado respeita o texto salvo pela empresa.
  if (template === "custom") {
    const trimmed = customMessage?.trim();
    return trimmed ? customMessage! : DEFAULT_CUSTOM_REMINDER_MESSAGES[locale];
  }
  return STANDARD_TEMPLATES[locale];
}

export function renderReminderMessage(
  config: ReminderTemplateConfig,
  context: ReminderRenderContext,
  locale: ReminderLocale = "pt-BR",
): string {
  const source = getReminderTemplate(config.template, locale, config.message);
  const replacements: Record<string, string> = {
    nome: context.clientName,
    cliente: context.clientName,
    empresa: context.companyName,
    data: context.date,
    hora: context.time,
    profissional: context.professionalName,
    responsavel: context.professionalName,
    servico: context.serviceName,
    appURL: context.appUrl ?? "",
  };

  const renderedBase = source.replace(
    /\{(\w+)\}/g,
    (token, key: string) => replacements[key] ?? token,
  );

  if (config.template === "custom") {
    return renderedBase;
  }

  if (config.template === "buttons") {
    const suffix =
      locale === "es"
        ? "Por favor, confirma tu asistencia:\n✅ Responde *1* o *Confirmar* para confirmar\n❌ Responde *2* o *Cancelar* para cancelar"
        : "Por favor, confirme sua presença:\n✅ Responda *1* ou *Confirmar* para confirmar\n❌ Responda *2* ou *Cancelar* para cancelar";
    return `${renderedBase}\n\n${suffix}`;
  }

  if (config.template === "plain") {
    const suffix =
      locale === "es"
        ? "Responde 1 para confirmar o 2 para cancelar."
        : "Responda 1 para confirmar ou 2 para cancelar.";
    return `${renderedBase}\n\n${suffix}`;
  }

  if (config.template === "whatsapp") {
    const servicePhone = config.servicePhone?.trim();
    const suffix =
      locale === "es"
        ? servicePhone
          ? `¿Tienes alguna duda? Habla con nuestro equipo: ${servicePhone}`
          : "¿Tienes alguna duda? Habla con nuestro equipo."
        : servicePhone
          ? `Ficou com alguma dúvida? Fale com a nossa equipe: ${servicePhone}`
          : "Ficou com alguma dúvida? Fale com a nossa equipe.";
    return `${renderedBase}\n\n${suffix}`;
  }

  if (config.template === "external") {
    const targetUrl = config.externalUrl?.trim() || context.appUrl || "";
    const suffix =
      locale === "es"
        ? targetUrl
          ? `Confirma tu cita en el enlace:\n${targetUrl}`
          : "Confirma tu cita."
        : targetUrl
          ? `Confirme seu agendamento pelo link:\n${targetUrl}`
          : "Confirme seu agendamento.";
    return `${renderedBase}\n\n${suffix}`;
  }

  return renderedBase;
}
