import type { CompanyOperatingDaySchedule } from "../../../appointments/domain/repositories/scheduling-context-lookup.repository.js";
import type { CanonicalPlanKey } from "../../../billing/domain/services/plan-features.js";
import type { ActorRole } from "../../../../shared/auth/actor-context.js";

export interface CompanyEntitlementsDTO {
  readonly autoProfessionalAbsenceNotification: boolean;
}

export interface RegisterOwnerInputDTO {
  readonly companyName: string;
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  readonly password: string;
  readonly timezone?: string | undefined;
}

export interface LoginInputDTO {
  readonly email: string;
  readonly password: string;
}

export interface AuthenticatedUserSummaryDTO {
  readonly id: string;
  readonly companyId: string;
  readonly role: ActorRole;
  readonly name: string;
  readonly email: string;
  readonly companyName: string;
}

export interface AuthTokenResponseDTO {
  readonly accessToken: string;
  readonly tokenType: "Bearer";
  readonly expiresIn: string;
  readonly user: AuthenticatedUserSummaryDTO;
}

export interface OwnerProfileDTO {
  readonly role: "OWNER";
  readonly id: string;
  readonly companyId: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly avatarUrl: string | null;
  readonly isActive: boolean;
  readonly isSuperAdmin?: boolean;
  readonly company: {
    readonly id: string;
    readonly companyName: string;
    readonly timezone: string;
    readonly currency: "BRL" | "USD" | "VES";
    readonly isActive: boolean;
    readonly avatarUrl?: string | null;
    readonly operatingDays?: string | null;
    readonly operatingSchedule?: CompanyOperatingDaySchedule[] | null;
    readonly planKey: CanonicalPlanKey;
    readonly entitlements: CompanyEntitlementsDTO;
  };
}

export interface CollaboratorProfileDTO {
  readonly role: "COLLABORATOR";
  readonly id: string;
  readonly companyId: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly avatarUrl: string | null;
  readonly specialty: string;
  readonly commissionPercentage: number;
  readonly isActive: boolean;
  readonly company: {
    readonly id: string;
    readonly companyName: string;
    readonly timezone: string;
    readonly currency: "BRL" | "USD" | "VES";
    readonly isActive: boolean;
    readonly avatarUrl: string | null;
    readonly operatingDays?: string | null;
    readonly operatingSchedule?: OwnerProfileDTO["company"]["operatingSchedule"];
    readonly planKey: CanonicalPlanKey;
    readonly entitlements: CompanyEntitlementsDTO;
  };
}

export type AuthenticatedProfileDTO = OwnerProfileDTO | CollaboratorProfileDTO;
