export interface OwnerWhatsAppRecord {
  id: string;
  companyId: string;
  phone: string;
  label: string;
  verifiedAt: Date | null;
  verificationCodeHash: string | null;
  verificationCodeExpiresAt: Date | null;
  verificationAttempts: number;
  dailyBriefingEnabled: boolean;
  nightlySummaryEnabled: boolean;
  dailyBriefingTime: string;
  nightlySummaryTime: string;
  realtimeAlertsEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface OwnerWhatsAppPublicDTO {
  id: string;
  companyId: string;
  phone: string;
  label: string;
  verified: boolean;
  verifiedAt: string | null;
  dailyBriefingEnabled: boolean;
  nightlySummaryEnabled: boolean;
  dailyBriefingTime: string;
  nightlySummaryTime: string;
  realtimeAlertsEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertVerificationRequestInput {
  companyId: string;
  phone: string;
  label: string;
  verificationCodeHash: string;
  verificationCodeExpiresAt: Date;
  now: Date;
}

export interface UpdateOwnerWhatsAppPreferencesInput {
  companyId: string;
  id?: string | undefined;
  phone?: string | undefined;
  label?: string | undefined;
  dailyBriefingEnabled?: boolean | undefined;
  nightlySummaryEnabled?: boolean | undefined;
  dailyBriefingTime?: string | undefined;
  nightlySummaryTime?: string | undefined;
  realtimeAlertsEnabled?: boolean | undefined;
  now: Date;
}

export interface OwnerWhatsAppRepository {
  listByCompany(companyId: string): Promise<OwnerWhatsAppRecord[]>;
  findByIdForCompany(
    companyId: string,
    id: string,
  ): Promise<OwnerWhatsAppRecord | null>;
  findByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null>;
  findVerifiedByCompany(companyId: string): Promise<OwnerWhatsAppRecord[]>;
  findVerifiedByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null>;
  upsertVerificationRequest(
    input: UpsertVerificationRequestInput,
  ): Promise<OwnerWhatsAppRecord>;
  incrementVerificationAttempts(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null>;
  markVerified(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null>;
  updatePreferences(
    input: UpdateOwnerWhatsAppPreferencesInput,
  ): Promise<OwnerWhatsAppRecord | null>;
  removeById(companyId: string, id: string): Promise<boolean>;
  removeByPhone(companyId: string, phone: string): Promise<boolean>;
}
