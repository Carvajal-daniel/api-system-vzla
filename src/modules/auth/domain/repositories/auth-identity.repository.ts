import type { CompanyOperatingDaySchedule } from "../../../appointments/domain/repositories/scheduling-context-lookup.repository.js";
export interface AuthOwnerRecord {
  readonly role: "OWNER";
  readonly id: string;
  readonly companyId: string;
  readonly companyName: string;
  readonly companyTimezone: string;
  readonly companyCurrency?: "BRL" | "USD" | "VES";
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly isActive: boolean;
  readonly avatarUrl?: string | null;
  readonly operatingDays?: string | null;
  readonly operatingSchedule?: CompanyOperatingDaySchedule[] | null;
  readonly companySaasPlan?: string | null;
}

export interface AuthCollaboratorRecord {
  readonly role: "COLLABORATOR";
  readonly id: string;
  readonly companyId: string;
  readonly companyName: string;
  readonly companyTimezone: string;
  readonly companyCurrency?: "BRL" | "USD" | "VES";
  readonly companyIsActive: boolean;
  readonly companyAvatarUrl?: string | null;
  readonly companyOperatingDays?: string | null;
  readonly companyOperatingSchedule?: AuthOwnerRecord["operatingSchedule"];
  readonly companySaasPlan?: string | null;
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly specialty: string;
  readonly commissionPercentage: number;
  readonly isActive: boolean;
  readonly avatarUrl?: string | null;
}

export type AuthIdentityRecord = AuthOwnerRecord | AuthCollaboratorRecord;

export interface CreateOwnerCompanyRecord {
  readonly id: string;
  readonly companyName: string;
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly isActive: boolean;
  readonly timezone?: string | undefined;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AuthIdentityRepository {
  existsEmailInUse(email: string): Promise<boolean>;
  createOwnerCompany(record: CreateOwnerCompanyRecord): Promise<void>;
  findByEmail(email: string): Promise<AuthIdentityRecord | null>;
  findOwnerById(companyId: string): Promise<AuthOwnerRecord | null>;
  findCollaboratorById(
    collaboratorId: string,
    companyId: string,
  ): Promise<AuthCollaboratorRecord | null>;
  updateOwnerProfile?(
    companyId: string,
    data: {
      name?: string;
      companyName?: string;
      phone?: string;
      avatarUrl?: string | null;
      operatingDays?: string | null;
      operatingSchedule?: CompanyOperatingDaySchedule[] | null;
    },
  ): Promise<void>;
  updateCollaboratorProfile?(
    collaboratorId: string,
    companyId: string,
    data: { name?: string; avatarUrl?: string | null },
  ): Promise<void>;
  updateOwnerPassword?(companyId: string, passwordHash: string): Promise<void>;
  updateCollaboratorPassword?(
    collaboratorId: string,
    companyId: string,
    passwordHash: string,
  ): Promise<void>;
}
