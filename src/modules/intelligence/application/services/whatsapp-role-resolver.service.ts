import { and, eq } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { normalizePhoneE164 } from "../../../../shared/utils/phone-e164.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import type { OwnerWhatsAppRepository } from "../../domain/repositories/owner-whatsapp.repository.js";

export type WhatsAppResolvedRole =
  | {
      role: "OWNER";
      ownerPhoneId: string;
      label: string;
      phone: string;
    }
  | {
      role: "COLLABORATOR";
      collaboratorId: string;
      collaboratorName: string;
      phone: string;
    }
  | {
      role: "CLIENT";
      phone: string;
    };

export interface CollaboratorLookupPort {
  findActiveByCompany(companyId: string): Promise<
    Array<{
      id: string;
      name: string;
      phone: string;
      whatsapp: string | null;
    }>
  >;
}

export class DrizzleCollaboratorLookupAdapter implements CollaboratorLookupPort {
  public async findActiveByCompany(companyId: string) {
    return db
      .select({
        id: CollaboratorTable.id,
        name: CollaboratorTable.name,
        phone: CollaboratorTable.phone,
        whatsapp: CollaboratorTable.whatsapp,
      })
      .from(CollaboratorTable)
      .where(
        and(
          eq(CollaboratorTable.companyId, companyId),
          eq(CollaboratorTable.isActive, true),
          eq(CollaboratorTable.status, "ACTIVE"),
        ),
      );
  }
}

// Gera variantes seguras do telefone normalizado (tratando o 9º dígito brasileiro em JIDs antigos do WhatsApp).
export function buildPhoneLookupCandidates(rawPhone: string): string[] {
  const normalized = normalizePhoneE164(rawPhone);
  if (!normalized) return [];

  const candidates = new Set<string>([normalized]);
  const digits = normalized.replace(/\D/g, "");

  if (digits.startsWith("55")) {
    if (digits.length === 13 && digits[4] === "9") {
      candidates.add(`+${digits.slice(0, 4)}${digits.slice(5)}`);
    } else if (digits.length === 12 && /^[6-9]$/.test(digits[4] ?? "")) {
      candidates.add(`+${digits.slice(0, 4)}9${digits.slice(4)}`);
    }
  }

  return Array.from(candidates);
}

function phonesMatch(phoneA: string | null | undefined, candidates: Set<string>): boolean {
  if (!phoneA) return false;
  const variants = buildPhoneLookupCandidates(phoneA);
  return variants.some((v) => candidates.has(v));
}

// Resolve o papel do remetente na entrada do webhook Evolution com isolamento estrito por companyId:
// 1) Proprietário/Gestor verificado -> ManagerCopilotAgent
// 2) Profissional ativo -> BarberAssistantAgent
// 3) Cliente ou desconhecido -> fluxo atual da Recepcionista IA
export class WhatsAppRoleResolverService {
  constructor(
    private readonly ownerWhatsAppRepository: Pick<
      OwnerWhatsAppRepository,
      "findVerifiedByCompany"
    >,
    private readonly collaboratorLookup: CollaboratorLookupPort = new DrizzleCollaboratorLookupAdapter(),
  ) {}

  public async resolve(
    companyId: string,
    rawPhone: string,
  ): Promise<WhatsAppResolvedRole> {
    const candidates = buildPhoneLookupCandidates(rawPhone);
    const canonicalPhone = candidates[0] ?? rawPhone;
    const candidateSet = new Set(candidates);

    const verifiedOwners =
      await this.ownerWhatsAppRepository.findVerifiedByCompany(companyId);
    const matchedOwner = verifiedOwners.find((owner) =>
      phonesMatch(owner.phone, candidateSet),
    );
    if (matchedOwner) {
      return {
        role: "OWNER",
        ownerPhoneId: matchedOwner.id,
        label: matchedOwner.label,
        phone: matchedOwner.phone,
      };
    }

    const activeCollaborators =
      await this.collaboratorLookup.findActiveByCompany(companyId);
    const matchedCollaborator = activeCollaborators.find(
      (collab) =>
        phonesMatch(collab.whatsapp, candidateSet) ||
        phonesMatch(collab.phone, candidateSet),
    );
    if (matchedCollaborator) {
      return {
        role: "COLLABORATOR",
        collaboratorId: matchedCollaborator.id,
        collaboratorName: matchedCollaborator.name,
        phone: canonicalPhone,
      };
    }

    return {
      role: "CLIENT",
      phone: canonicalPhone,
    };
  }
}
