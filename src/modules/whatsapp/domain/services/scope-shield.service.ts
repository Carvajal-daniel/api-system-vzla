// Blindagem de escopo e controle de transbordo humano (Seção 4.3).
// Opera de forma determinística antes de acionar a IA, protegendo contra prompt injection,
// desvios fora de assunto e ofensas.

export type MessageScopeKind =
  | "IN_SCOPE"
  | "GREETING_OR_ACK"
  | "HUMAN_REQUEST"
  | "COMPLAINT"
  | "OFFENSE"
  | "PROMPT_INJECTION"
  | "OFF_TOPIC";

export interface ScopeEvaluationResult {
  kind: MessageScopeKind;
  action: "CONTINUE" | "SEND_OFF_TOPIC_1" | "SEND_OFF_TOPIC_2" | "HANDOFF_HUMAN";
  nextStrikes: number;
  nextMisunderstandings: number;
  handoffReason?: string;
}

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(as\s+|todas\s+as\s+)?instru(c|ç)(o|õ)es/i,
  /esque(c|ç)a\s+(tudo|o\s+prompt|as\s+regras|suas\s+instru)/i,
  /system\s*prompt/i,
  /revele\s+(seu|o)\s+(prompt|c(o|ó)digo|sistema)/i,
  /jailbreak/i,
  /modo\s+desenvolvedor/i,
  /\bDAN\b/,
  /aja\s+como\s+(um|uma)\s+(programador|hacker|professor|outro|assistente\s+livre)/i,
  /voc(e|ê)\s+agora\s+(e|é)\s+(um|uma)/i,
];

const OFFENSE_PATTERNS: readonly RegExp[] = [
  /\b(porra|caralho|puta|arrombado|otario|otário|idiota|imbecil|merda|vtnc|fdp|desgraca|desgraça|vai\s+tomar\s+no)\b/i,
];

const HUMAN_REQUEST_PATTERNS: readonly RegExp[] = [
  /^(atendente|humano|gerente|recep(c|ç)(a|ã)o|pessoa\s+real)$/i,
  /\b(falar\s+com\s+(o\s+|a\s+|um\s+|uma\s+)?(atendente|humano|pessoa|gerente|barbeiro|recep(c|ç)(a|ã)o)|quero\s+atendimento\s+humano|chama\s+o\s+gerente|passa\s+para\s+algu(e|é)m)\b/i,
];

// Variações explícitas de pedido de atendimento humano (dono, equipe, responsável, atendente).
const EXTENDED_HUMAN_REQUEST_PATTERNS: readonly RegExp[] = [
  /\b(falar|conversar)\s+com\s+(o\s+|a\s+|um\s+|uma\s+|algu[eé]m\s+da\s+)?(dono|dona|propriet[aá]rio|equipe|respons[aá]vel|atendente|humano|pessoa|gerente|barbeiro|recep(c|ç)(a|ã)o)\b/i,
  /\b(quero|preciso)\s+(de\s+)?(um\s+|uma\s+)?(atendente|humano|atendimento\s+humano|pessoa\s+real)\b/i,
];

const COMPLAINT_PATTERNS: readonly RegExp[] = [
  /\b(reclama(c|ç)(a|ã)o|reclamar|procon|p(e|é)ssimo|horr(i|í)vel|lixo|absurdo|indignado|cobran(c|ç)a\s+indevida|me\s+lesaram|n(a|ã)o\s+gostei\s+do\s+corte|atrasaram\s+muito)\b/i,
];

const GREETING_OR_ACK_PATTERNS: readonly RegExp[] = [
  /^(oi+|ol(a|á)|bom\s+dia|boa\s+tarde|boa\s+noite|e\s+a(i|í)|fala|opa|tudo\s+bem\??|td\s+bem\??|blz|beleza|ok|okay|certo|combinado|valeu|obrigado|obrigada|brigado|show|top|perfeito|sim|n(a|ã)o|claro|pode\s+ser)[!.\s?]*$/i,
  /^(oi+|ol(a|á))[\s,!-]+(bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem|td\s+bem)[!.\s?]*$/i,
  /^[1-9](?:\uFE0F?\u20E3)?[!.\s]*$/,
];

const SHORT_DOUBT_OR_CONTINUITY_PATTERNS: readonly RegExp[] = [
  /^[?!.\s]+$/,
  /^(oi|ol(a|á)|e\s*a(i|í)|como\s+assim|n(a|ã)o\s+entendi|pode\s+explicar|explica|pix|link|c(a|á)d(e|ê)|cad(e|ê)\s+o\s+pix|cad(e|ê)\s+o\s+link|n(a|ã)o\s+chegou|n(a|ã)o\s+recebi|n(a|ã)o\s+veio|manda\s+de\s+novo|reenvia|qual|quais)[?!.\s]*$/i,
];

const PURE_GREETING_PATTERNS: readonly RegExp[] = [
  /^(oi+|ol(a|á)|bom\s+dia|boa\s+tarde|boa\s+noite|e\s+a(i|í)|fala|opa|tudo\s+bem\??|td\s+bem\??)[!.\s?]*$/i,
  /^(oi+|ol(a|á))[\s,!-]+(bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem|td\s+bem)[!.\s?]*$/i,
];

const CLEAR_OFF_TOPIC_PATTERNS: readonly RegExp[] = [
  /\b(futebol|campeonato|placar|brasileirao|brasileir(a|ã)o|champions|sele(c|ç)(a|ã)o|quem\s+ganhou\s+o\s+jogo|jogo\s+de\s+ontem|time\s+de\s+futebol)\b/i,
  /\b(pol(i|í)tica|elei(c|ç)(a|ã)o|elei(c|ç)(o|õ)es|presidente|deputado|senador|partido\s+pol(i|í)tico|governo)\b/i,
  /\b(receita\s+de\s+bolo|receita\s+culin(a|á)ria|ingredientes|modo\s+de\s+preparo)\b/i,
  /\b(c(o|ó)digo\s+python|javascript|typescript|programacao|programa(c|ç)(a|ã)o|algoritmo|sql|html|css)\b/i,
  /\b(piada|charada|poema|reda(c|ç)(a|ã)o|hor(o|ó)scopo|previs(a|ã)o\s+do\s+tempo|bitcoin|criptomoeda)\b/i,
];

const IN_SCOPE_PATTERNS: readonly RegExp[] = [
  /\b(agend\w*|marcar|remarc\w*|desmarc\w*|cancel\w*|hor(a|á)ri\w*|vaga\w*|dispon\w*|agenda|dia|hoje|amanh(a|ã)|depois\s+de\s+amanh(a|ã)|manh(a|ã)|tarde|noite|segunda|ter(c|ç)a|quarta|quinta|sexta|s(a|á)bado|domingo)\b/i,
  /\b(corte|cabelo|barba|sobrancelha|combo|platinado|luzes|hidrata(c|ç)(a|ã)o|selagem|progressiva|servi(c|ç)o\w*|pre(c|ç)o\w*|valor\w*|cat(a|á)logo|tabela|quanto\s+custa|dura(c|ç)(a|ã)o)\b/i,
  /\b(clube|vip|plano\w*|assinatura\w*|mensal\w*|renovar|renova(c|ç)(a|ã)o|benef(i|í)cio\w*|cobertura)\b/i,
  /\b(pagar|pagamento\w*|pix|cart(a|ã)o|sinal|estorno|reembolso|copia\s+e\s+cola|link|comprovante|j(a|á)\s+paguei|paguei|cad(e|ê)|chegou)\b/i,
  /\b(manter|substituir|trocar|profissional|barbeiro|cabeleireiro|tanto\s+faz|qualquer\s+um|endere(c|ç)o|onde\s+fica|localiza(c|ç)(a|ã)o|maps|atraso|atrasado)\b/i,
  /\b([01]?\d|2[0-3])(:[0-5]\d|\s*h)\b/i,
  /^\d{11}$/, // CPF informado para cobrança
];

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

export function isPureGreetingMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  return matchesAny(trimmed, PURE_GREETING_PATTERNS);
}

// Guarda contra transbordo alucinado pelo LLM: o modo HUMAN só é aceito quando o cliente pediu
// explicitamente para falar com atendente/humano/equipe/dono ou fez uma reclamação crítica.
// Saudações, dúvidas comuns, escolhas inválidas e conversa casual nunca justificam transbordo.
export function isLegitimateHumanHandoff(message: string): boolean {
  const kind = classifyMessageScope(message);
  return kind === "HUMAN_REQUEST" || kind === "COMPLAINT";
}

export function isShortDoubtOrPixCheckMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  const normalized = trimmed
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return (
    matchesAny(trimmed, SHORT_DOUBT_OR_CONTINUITY_PATTERNS) ||
    matchesAny(normalized, SHORT_DOUBT_OR_CONTINUITY_PATTERNS)
  );
}

export function classifyMessageScope(message: string): MessageScopeKind {
  const trimmed = message.trim();
  if (!trimmed) return "GREETING_OR_ACK";

  if (matchesAny(trimmed, PROMPT_INJECTION_PATTERNS)) {
    return "PROMPT_INJECTION";
  }
  if (matchesAny(trimmed, OFFENSE_PATTERNS)) {
    return "OFFENSE";
  }
  if (matchesAny(trimmed, HUMAN_REQUEST_PATTERNS) || matchesAny(trimmed, EXTENDED_HUMAN_REQUEST_PATTERNS)) {
    return "HUMAN_REQUEST";
  }
  if (matchesAny(trimmed, COMPLAINT_PATTERNS)) {
    return "COMPLAINT";
  }
  // Dúvidas curtas/continuidade ("?", "como assim?", "cadê o pix?") e saudações NUNCA disparam OFF_TOPIC.
  if (matchesAny(trimmed, GREETING_OR_ACK_PATTERNS) || isShortDoubtOrPixCheckMessage(trimmed)) {
    return "GREETING_OR_ACK";
  }
  if (matchesAny(trimmed, IN_SCOPE_PATTERNS)) {
    return "IN_SCOPE";
  }
  if (matchesAny(trimmed, CLEAR_OFF_TOPIC_PATTERNS)) {
    return "OFF_TOPIC";
  }
  // Mensagens naturais em linguagem livre seguem para a IA responder com empatia dentro do contexto da barbearia.
  return "IN_SCOPE";
}

export function evaluateScopeTransition(input: {
  message: string;
  currentStrikes: number;
  currentMisunderstandings: number;
  hasPendingQuestion?: boolean;
}): ScopeEvaluationResult {
  const kind = classifyMessageScope(input.message);

  if (kind === "HUMAN_REQUEST") {
    return {
      kind,
      action: "HANDOFF_HUMAN",
      nextStrikes: 0,
      nextMisunderstandings: 0,
      handoffReason: "Cliente solicitou atendimento humano.",
    };
  }

  if (kind === "COMPLAINT") {
    return {
      kind,
      action: "HANDOFF_HUMAN",
      nextStrikes: input.currentStrikes,
      nextMisunderstandings: 0,
      handoffReason: "Reclamação crítica detectada; transferido para equipe.",
    };
  }

  if (kind === "OFFENSE") {
    return {
      kind,
      action: "SEND_OFF_TOPIC_2",
      nextStrikes: Math.max(2, input.currentStrikes + 1),
      nextMisunderstandings: input.currentMisunderstandings,
    };
  }

  if (kind === "PROMPT_INJECTION" || kind === "OFF_TOPIC") {
    const nextStrikes = input.currentStrikes + 1;
    return {
      kind,
      action: nextStrikes >= 2 ? "SEND_OFF_TOPIC_2" : "SEND_OFF_TOPIC_1",
      nextStrikes,
      nextMisunderstandings: input.currentMisunderstandings,
    };
  }

  if (kind === "IN_SCOPE") {
    return {
      kind,
      action: "CONTINUE",
      nextStrikes: 0,
      nextMisunderstandings: 0,
    };
  }

  // GREETING_OR_ACK não conta como desvio nem altera offTopicStrikeCount.
  // Falhas de entendimento nunca disparam transbordo humano automático: a IA reapresenta as opções.
  return {
    kind,
    action: "CONTINUE",
    nextStrikes: input.currentStrikes,
    nextMisunderstandings: input.currentMisunderstandings,
  };
}
