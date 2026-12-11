import type { ActorContext } from "../../../../shared/auth/actor-context.js";
import { UnauthorizedWorkScheduleActionError } from "../../domain/errors/work-schedule-errors.js";
import type { WorkSchedulesRepository } from "../../domain/repositories/work-schedules.repository.js";
import { toWorkScheduleOutputDTO, type WorkScheduleOutputDTO } from "../dtos/work-schedule.dtos.js";

/**
 * Lista em lote todas as escalas semanais da empresa autenticada em uma única consulta,
 * eliminando o padrão N+1 de chamadas HTTP por colaborador na grade da Agenda.
 */
export class ListCompanyWorkSchedulesUseCase {
  constructor(private readonly workSchedulesRepository: WorkSchedulesRepository) {}

  async execute(actor: ActorContext): Promise<WorkScheduleOutputDTO[]> {
    if (actor.role !== "OWNER") {
      throw new UnauthorizedWorkScheduleActionError();
    }

    const schedules = await this.workSchedulesRepository.findByCompany(actor.companyId);
    return schedules.map(toWorkScheduleOutputDTO);
  }
}
