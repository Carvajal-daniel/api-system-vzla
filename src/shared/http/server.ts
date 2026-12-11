import "dotenv/config";
import { and, eq } from "drizzle-orm";
import { db } from "../database/database.js";
import { AppointmentTable } from "../../modules/appointments/infra/database/schema/appointments-schema.js";
import { registerIntelligenceScheduler } from "../../modules/intelligence/infra/scheduler/intelligence-scheduler.js";
import { registerScheduledJobsWorker } from "../../modules/operations/infra/scheduler/scheduled-jobs-worker.js";
import { MessagingService } from "../../modules/whatsapp/application/services/messaging.service.js";
import { WhatsAppGatewayRouter } from "../../modules/whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleCompanyWhatsAppConnectionRepository } from "../../modules/whatsapp/infra/database/repositories/drizzle-company-whatsapp-connection.repository.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../modules/whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../modules/whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../modules/whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import { WhatsAppConversationsTable } from "../../modules/whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import { registerAppointmentRemindersScheduler } from "../../modules/whatsapp/infra/scheduler/appointment-reminders-scheduler.js";
import { registerClientReturnRemindersScheduler } from "../../modules/whatsapp/infra/scheduler/client-return-reminders-scheduler.js";
import { registerWhatsAppOutboxScheduler } from "../../modules/whatsapp/infra/scheduler/whatsapp-outbox-scheduler.js";
import { registerDepositExpirationScheduler } from "../../modules/payments/infra/scheduler/deposit-expiration-scheduler.js";
import { registerUnconfirmedAppointmentsScheduler } from "../../modules/appointments/infra/scheduler/unconfirmed-appointments-scheduler.js";
import { app } from "./App.js";

const PORT = Number(process.env.PORT || 3908);

export async function start() {
  try {
    registerIntelligenceScheduler(app);
    registerAppointmentRemindersScheduler(app);
    registerClientReturnRemindersScheduler(app);
    registerWhatsAppOutboxScheduler(app);
    registerDepositExpirationScheduler(app);
    registerUnconfirmedAppointmentsScheduler(app);
    const jobsWorker = registerScheduledJobsWorker(app);

    const tenantChannelsRepo = new DrizzleTenantWhatsAppChannelsRepository();
    const messagingService = new MessagingService(
      tenantChannelsRepo,
      new DrizzleCompanyWhatsAppConnectionRepository(),
      new DrizzleWhatsAppConversationsRepository(),
      new DrizzleWhatsAppMessagesRepository(),
      new WhatsAppGatewayRouter(tenantChannelsRepo),
    );

    // Handler Etapa 4: Parabenização automática via WhatsApp IA ao atingir meta de Fidelidade.
    jobsWorker.registerHandler("LOYALTY_REWARD_WHATSAPP", async (job) => {
      const p = job.payload;
      const phone = String(p["clientPhone"] ?? "");
      const clientName = String(p["clientName"] ?? "Cliente");
      const companyName = String(p["companyName"] ?? "nossa equipe");
      const rewardName = String(p["rewardName"] ?? "seu prêmio de fidelidade");
      if (!phone) return;

      await messagingService.dispatch({
        companyId: job.companyId,
        to: phone,
        content: `Parabéns, ${clientName}! 🎉 Você completou seu cartão fidelidade na ${companyName} e ganhou: ${rewardName}. Responda aqui se quiser já agendar o resgate — ou ele fica salvo no seu perfil!`,
        originModule: "LOYALTY",
        purpose: "LOYALTY",
        contactName: clientName,
        senderType: "AI_AGENT",
      });
    });

    // Handler Etapa 5: Disparo da Pesquisa Pós-Atendimento (+10 min) marcando awaitingReviewForAppointmentId (24h).
    jobsWorker.registerHandler("POST_VISIT_SURVEY", async (job) => {
      const p = job.payload;
      const phone = String(p["normalizedPhone"] ?? "");
      const clientName = String(p["clientName"] ?? "Cliente");
      const serviceName = String(p["serviceName"] ?? "seu atendimento");
      const collaboratorName = String(p["collaboratorName"] ?? "nossa equipe");
      const appointmentId = String(p["appointmentId"] ?? "");
      if (!phone || !appointmentId) return;

      // Revalida em UTC que o agendamento permanece COMPLETED e com endsAt <= now antes de disparar no WhatsApp.
      const [appointment] = await db
        .select({
          status: AppointmentTable.status,
          endsAt: AppointmentTable.endsAt,
        })
        .from(AppointmentTable)
        .where(
          and(
            eq(AppointmentTable.companyId, job.companyId),
            eq(AppointmentTable.id, appointmentId),
          ),
        )
        .limit(1);

      if (
        !appointment ||
        appointment.status !== "COMPLETED" ||
        appointment.endsAt.getTime() > Date.now()
      ) {
        return;
      }

      const dispatched = await messagingService.dispatch({
        companyId: job.companyId,
        to: phone,
        content: `Olá ${clientName}! Obrigado por realizar ${serviceName} com ${collaboratorName}. Como foi sua experiência hoje? Responda com uma nota de 1 a 5 ⭐`,
        originModule: "POST_VISIT_SURVEY",
        purpose: "SURVEY",
        contactName: clientName,
        senderType: "AI_AGENT",
      });

      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await db
        .update(WhatsAppConversationsTable)
        .set({
          awaitingReviewForAppointmentId: appointmentId,
          awaitingReviewExpiresAt: expiresAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(WhatsAppConversationsTable.companyId, job.companyId),
            eq(WhatsAppConversationsTable.id, dispatched.conversation.id),
          ),
        );
    });

    await app.listen({
      port: PORT,
      host: "0.0.0.0",
    });

    console.log(`Server is running on port ${PORT}`);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

void start();