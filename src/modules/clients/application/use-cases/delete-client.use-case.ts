import { ClientNotFoundError } from "../../domain/errors/client-errors.js";
import type { ClientsRepository } from "../../domain/repositories/clients.repository.js";

/**
 * Remove um cliente isolado por companyId preservando a integridade contábil histórica.
 */
export class DeleteClientUseCase {
  constructor(private readonly clientsRepository: ClientsRepository) {}

  async execute(companyId: string, id: string): Promise<void> {
    const deleted = await this.clientsRepository.delete(companyId, id);
    if (!deleted) {
      throw new ClientNotFoundError();
    }
  }
}
