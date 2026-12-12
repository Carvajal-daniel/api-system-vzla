import bcrypt from "bcrypt";
import { eq } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import type { AbsenceNotificationPort } from "../../../application/ports/absence-notification.port.js";
import { CreateAppointmentUseCase } from "../../../application/use-cases/create-appointment.use-case.js";
import { ExpireUnconfirmedAppointmentsUseCase } from "../../../application/use-cases/expire-unconfirmed-appointments.use-case.js";
import { CreateScheduleBlockUseCase } from "../../../application/use-cases/create-schedule-block.use-case.js";
import { DeleteScheduleBlockUseCase } from "../../../application/use-cases/delete-schedule-block.use-case.js";
import { GetAvailabilityUseCase } from "../../../application/use-cases/get-availability.use-case.js";
import {
  type ExpireUnconfirmedOnReadHook,
  ListAppointmentsUseCase,
} from "../../../application/use-cases/list-appointments.use-case.js";
import { ListScheduleBlocksUseCase } from "../../../application/use-cases/list-schedule-blocks.use-case.js";
import { RescheduleAppointmentUseCase } from "../../../application/use-cases/reschedule-appointment.use-case.js";
import {
  type OwnerAuthorizationVerifier,
  RevertCompletedAppointmentUseCase,
} from "../../../application/use-cases/revert-completed-appointment.use-case.js";
import {
  type OnAppointmentCanceledHook,
  UpdateAppointmentStatusUseCase,
} from "../../../application/use-cases/update-appointment-status.use-case.js";
import { WaitlistUseCase } from "../../../../operations/application/waitlist.use-case.js";
import { PostVisitSurveyV2Service } from "../../../../operations/application/post-visit-survey-v2.service.js";
import { LoyaltyService } from "../../../../loyalty/application/loyalty.service.js";
import { DepositCancellationService } from "../../../../payments/infra/database/deposit-cancellation.service.js";
import { DepositConfirmationNotificationService } from "../../../../payments/infra/database/deposit-confirmation-notifier.js";
import { NoShowNotificationService } from "../../notifications/no-show-notification.service.js";
import { DrizzleOperationsRepository } from "../../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import type { AppointmentsRepository } from "../../../domain/repositories/appointments.repository.js";
import type { ScheduleBlocksRepository } from "../../../domain/repositories/schedule-blocks.repository.js";
import type { SchedulingContextLookupRepository } from "../../../domain/repositories/scheduling-context-lookup.repository.js";
import { DrizzleAppointmentsRepository } from "../../database/repositories/drizzle-appointments.repository.js";
import { DrizzleUnconfirmedExpirationRepository } from "../../database/repositories/drizzle-unconfirmed-expiration.repository.js";
import { DrizzleScheduleBlocksRepository } from "../../database/repositories/drizzle-schedule-blocks.repository.js";
import { DrizzleSchedulingContextLookupRepository } from "../../database/repositories/drizzle-scheduling-context-lookup.repository.js";
import { DrizzleClientsRepository } from "../../../../clients/infra/database/repositories/drizzle-clients.repository.js";
import type { TenantEntitlementPort } from "../../../../billing/application/ports/tenant-entitlement.port.js";
import { DrizzleTenantEntitlementRepository } from "../../../../billing/infra/database/repositories/drizzle-tenant-entitlement.repository.js";
import { EvolutionWhatsAppAdapter } from "../../../../whatsapp/infra/adapters/whatsapp/evolution-whatsapp.adapter.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { DrizzleWhatsAppConversationsRepository } from "../../../../whatsapp/infra/database/repositories/drizzle-whatsapp-conversations.repository.js";
import { DrizzleWhatsAppMessagesRepository } from "../../../../whatsapp/infra/database/repositories/drizzle-whatsapp-messages.repository.js";
import { triggerImmediateReminderForTenant } from "../../../../whatsapp/infra/scheduler/appointment-reminders-scheduler.js";
import { WhatsAppAbsenceNotificationAdapter } from "../../../../whatsapp/infra/notifications/whatsapp-absence-notification.adapter.js";
import { ProactiveOwnerAlertsUseCase } from "../../../../intelligence/application/use-cases/proactive-owner-alerts.use-case.js";
import { AppointmentsController } from "../controllers/appointments.controller.js";
import { ScheduleBlocksController } from "../controllers/schedule-blocks.controller.js";

class DrizzleOwnerAuthorizationVerifier implements OwnerAuthorizationVerifier {
  async verifyOwnerPassword(
    companyId: string,
    plainPassword: string,
  ): Promise<{ id: string; name: string } | null> {
    const [company] = await db
      .select({
        id: CompanyTable.id,
        name: CompanyTable.name,
        password: CompanyTable.password,
        isActive: CompanyTable.isActive,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1);

    if (!company || !company.isActive) {
      return null;
    }

    const matches = await bcrypt.compare(plainPassword, company.password);
    return matches ? { id: company.id, name: company.name } : null;
  }
}

export interface AppointmentsDependencies {
  scheduleBlocksRepository?: ScheduleBlocksRepository;
  appointmentsRepository?: AppointmentsRepository;
  lookupRepository?: SchedulingContextLookupRepository;
  absenceNotificationPort?: AbsenceNotificationPort;
  tenantEntitlementPort?: TenantEntitlementPort;
  ownerAuthorizationVerifier?: OwnerAuthorizationVerifier;
  waitlistHook?: OnAppointmentCanceledHook;
  expireUnconfirmedHook?: ExpireUnconfirmedOnReadHook;
}

export function makeAppointmentsControllers(
  deps: AppointmentsDependencies = {},
): {
  scheduleBlocksController: ScheduleBlocksController;
  appointmentsController: AppointmentsController;
} {
  const scheduleBlocksRepository =
    deps.scheduleBlocksRepository ?? new DrizzleScheduleBlocksRepository();
  const appointmentsRepository =
    deps.appointmentsRepository ?? new DrizzleAppointmentsRepository();
  const lookupRepository =
    deps.lookupRepository ?? new DrizzleSchedulingContextLookupRepository();
  const absenceNotificationPort =
    deps.absenceNotificationPort ??
    new WhatsAppAbsenceNotificationAdapter(
      new EvolutionWhatsAppAdapter(new DrizzleTenantWhatsAppChannelsRepository()),
      new DrizzleWhatsAppConversationsRepository(),
      new DrizzleWhatsAppMessagesRepository(),
      new DrizzleClientsRepository(),
    );
  const tenantEntitlementPort =
    deps.tenantEntitlementPort ?? new DrizzleTenantEntitlementRepository();
  const ownerAuthorizationVerifier =
    deps.ownerAuthorizationVerifier ?? new DrizzleOwnerAuthorizationVerifier();

  const scheduleBlocksController = new ScheduleBlocksController(
    new CreateScheduleBlockUseCase(
      scheduleBlocksRepository,
      appointmentsRepository,
      lookupRepository,
      absenceNotificationPort,
      tenantEntitlementPort,
    ),
    new ListScheduleBlocksUseCase(scheduleBlocksRepository),
    new DeleteScheduleBlockUseCase(scheduleBlocksRepository),
  );

  const waitlistHook =
    deps.waitlistHook ??
    new WaitlistUseCase(
      new DrizzleOperationsRepository(),
      new WhatsAppOperationsNotificationAdapter(),
    );

  const loyaltyService = new LoyaltyService();
  const postVisitSurveyV2Service = new PostVisitSurveyV2Service();
  const depositCancellationService = new DepositCancellationService();
  const depositConfirmationNotificationService = new DepositConfirmationNotificationService();
  const noShowNotificationService = new NoShowNotificationService();
  const proactiveOwnerAlerts = new ProactiveOwnerAlertsUseCase();
  const expireUnconfirmedHook =
    deps.expireUnconfirmedHook ??
    (deps.appointmentsRepository
      ? undefined
      : new ExpireUnconfirmedAppointmentsUseCase(
          new DrizzleUnconfirmedExpirationRepository(),
          depositCancellationService,
          waitlistHook,
          loyaltyService,
          noShowNotificationService,
        ));

  const appointmentsController = new AppointmentsController(
    new GetAvailabilityUseCase(
      lookupRepository,
      scheduleBlocksRepository,
      appointmentsRepository,
    ),
    new CreateAppointmentUseCase(
      lookupRepository,
      scheduleBlocksRepository,
      appointmentsRepository,
      deps.appointmentsRepository
        ? undefined
        : ({ companyId, now }) =>
            triggerImmediateReminderForTenant({ companyId, now }),
    ),
    new ListAppointmentsUseCase(appointmentsRepository, expireUnconfirmedHook),
    new UpdateAppointmentStatusUseCase(
      appointmentsRepository,
      waitlistHook,
      loyaltyService,
      postVisitSurveyV2Service,
      depositCancellationService,
      proactiveOwnerAlerts,
      depositConfirmationNotificationService,
      noShowNotificationService,
    ),
    new RescheduleAppointmentUseCase(
      lookupRepository,
      scheduleBlocksRepository,
      appointmentsRepository,
    ),
    new RevertCompletedAppointmentUseCase(
      appointmentsRepository,
      ownerAuthorizationVerifier,
    ),
  );

  return { scheduleBlocksController, appointmentsController };
}
