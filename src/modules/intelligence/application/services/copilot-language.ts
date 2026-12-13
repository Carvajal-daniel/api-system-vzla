import type { ExpenseCategory } from "../../../finance/domain/outflows.js";
import type { PaymentMethod } from "../../../finance/domain/collections.js";

export type CopilotLanguage = "pt" | "es";

const categories: Record<ExpenseCategory, [string, string]> = {
  STOCK_PURCHASE: ["Compra de Estoque", "Compra de inventario"],
  RENT: ["Aluguel", "Alquiler"],
  UTILITIES: ["Contas e Consumo", "Servicios y consumos"],
  MARKETING: ["Marketing", "Marketing"],
  MAINTENANCE: ["Manutenção", "Mantenimiento"],
  OTHER: ["Outros", "Otros"],
};

const methods: Record<PaymentMethod, [string, string]> = {
  PIX: ["Pix", "Pix"],
  CASH: ["Dinheiro", "Efectivo"],
  CREDIT_CARD: ["Cartão de Crédito", "Tarjeta de crédito"],
  DEBIT_CARD: ["Cartão de Débito", "Tarjeta de débito"],
  TRANSFER: ["Transferência", "Transferencia"],
  OTHER: ["Outro meio", "Otro medio"],
};

export function expenseCategoryLabel(category: ExpenseCategory, language: CopilotLanguage) {
  return categories[category][language === "es" ? 1 : 0];
}

export function paymentLabel(method: PaymentMethod | null, language: CopilotLanguage, genericCard = false) {
  if (genericCard) return language === "es" ? "Pagado con tarjeta" : "Pago no Cartão";
  if (!method) return language === "es" ? "Pendiente (Por pagar)" : "Pendente (A pagar)";
  if (language === "es") return `Pagado con ${methods[method][1]}`;
  const prefix = method === "CASH" ? "Pago em" : method.endsWith("_CARD") ? "Pago no" : "Pago via";
  return `${prefix} ${methods[method][0]}`;
}

const displayCodes: Record<string, [string, string]> = {
  ...categories,
  ...methods,
  PAID: ["Pago", "Pagado"],
  PENDING: ["Pendente", "Pendiente"],
  PENDING_CONFIRMATION: ["Aguardando confirmação", "Pendiente de confirmación"],
  OVERDUE: ["Vencido", "Vencido"],
  EXECUTED: ["Executado", "Ejecutado"],
  EXPIRED: ["Expirado", "Vencido"],
  CANCELED: ["Cancelado", "Cancelado"],
  CANCELLED: ["Cancelado", "Cancelado"],
  COMPLETED: ["Concluído", "Completado"],
  COMPLETE: ["Concluir", "Completar"],
  CONFIRMED: ["Confirmado", "Confirmado"],
  SCHEDULED: ["Agendado", "Programado"],
  OPEN: ["Aberto", "Abierto"],
  CLOSED: ["Fechado", "Cerrado"],
  ACTIVE: ["Ativo", "Activo"],
  INACTIVE: ["Inativo", "Inactivo"],
  FIXED: ["Fixo", "Fijo"],
  VARIABLE: ["Variável", "Variable"],
  WAITING: ["Em espera", "En espera"],
  NOTIFIED: ["Avisado", "Avisado"],
  CONVERTED: ["Confirmado", "Confirmado"],
  NO_SHOW: ["Falta", "Ausencia"],
  PURCHASE_IN: ["Entrada por compra", "Entrada por compra"],
  SALE_OUT: ["Saída por venda", "Salida por venta"],
  ADJUSTMENT: ["Ajuste de estoque", "Ajuste de inventario"],
  INTERNAL_CONSUMPTION: ["Consumo interno", "Consumo interno"],
  COLLABORATOR_WITHDRAWAL: ["Retirada por profissional", "Retiro por profesional"],
  RESALE_PRODUCT: ["Revenda", "Reventa"],
  INTERNAL_SUPPLY: ["Insumo", "Insumo"],
  INACTIVE_CLIENTS: ["Clientes sem retornar", "Clientes que no han regresado"],
  WAITLIST: ["Fila de espera", "Lista de espera"],
  WAITLIST_AND_INACTIVE: ["Fila de espera e clientes sem retornar", "Lista de espera y clientes que no han regresado"],
  WAITLIST_OR_INACTIVE: ["Fila de espera ou clientes sem retornar", "Lista de espera o clientes que no han regresado"],
  MORNING: ["Manhã", "Mañana"],
  AFTERNOON: ["Tarde", "Tarde"],
  EVENING: ["Noite", "Noche"],
  TRANSFERRED: ["Transferido", "Transferido"],
  VIP_RISK: ["Assinantes que não voltaram", "Suscriptores que no han regresado"],
  RESTOCK: ["Reposição", "Reposición"],
  UUID: ["cadastro", "registro"],
};

const technicalCodes = /\b(?:[A-Z]+(?:_[A-Z0-9]+)+|[A-Z]{3,})\b/g;
const internalId = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

export function humanizeCopilotText(text: string, language: CopilotLanguage) {
  return text
    .replace(internalId, "")
    .replace(technicalCodes, (code) => displayCodes[code]?.[language === "es" ? 1 : 0] ??
      (code.includes("_") ? (language === "es" ? "sin detalle" : "sem detalhe") : code))
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]+([.,;!?])/g, "$1")
    .trim();
}
