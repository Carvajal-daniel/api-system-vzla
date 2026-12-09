import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import type {
  OwnerWhatsAppRecord,
  OwnerWhatsAppRepository,
  UpdateOwnerWhatsAppPreferencesInput,
  UpsertVerificationRequestInput,
} from "../../../domain/repositories/owner-whatsapp.repository.js";
import { CompanyOwnerPhoneTable } from "../schema/company-owner-phones-schema.js";

// Repositório Drizzle multi-tenant para os telefones autorizados de proprietários/gestores.
export class DrizzleOwnerWhatsAppRepository implements OwnerWhatsAppRepository {
  public async listByCompany(
    companyId: string,
  ): Promise<OwnerWhatsAppRecord[]> {
    return db
      .select()
      .from(CompanyOwnerPhoneTable)
      .where(eq(CompanyOwnerPhoneTable.companyId, companyId))
      .orderBy(asc(CompanyOwnerPhoneTable.createdAt));
  }

  public async findByIdForCompany(
    companyId: string,
    id: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    const [row] = await db
      .select()
      .from(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.id, id),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  public async findByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    const [row] = await db
      .select()
      .from(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.phone, phone),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  public async findVerifiedByCompany(
    companyId: string,
  ): Promise<OwnerWhatsAppRecord[]> {
    return db
      .select()
      .from(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          isNotNull(CompanyOwnerPhoneTable.verifiedAt),
        ),
      )
      .orderBy(asc(CompanyOwnerPhoneTable.createdAt));
  }

  public async findVerifiedByCompanyAndPhone(
    companyId: string,
    phone: string,
  ): Promise<OwnerWhatsAppRecord | null> {
    const [row] = await db
      .select()
      .from(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.phone, phone),
          isNotNull(CompanyOwnerPhoneTable.verifiedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  public async upsertVerificationRequest(
    input: UpsertVerificationRequestInput,
  ): Promise<OwnerWhatsAppRecord> {
    const [row] = await db
      .insert(CompanyOwnerPhoneTable)
      .values({
        companyId: input.companyId,
        phone: input.phone,
        label: input.label,
        verificationCodeHash: input.verificationCodeHash,
        verificationCodeExpiresAt: input.verificationCodeExpiresAt,
        verificationAttempts: 0,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [CompanyOwnerPhoneTable.companyId, CompanyOwnerPhoneTable.phone],
        set: {
          label: input.label,
          verificationCodeHash: input.verificationCodeHash,
          verificationCodeExpiresAt: input.verificationCodeExpiresAt,
          verificationAttempts: 0,
          updatedAt: input.now,
        },
      })
      .returning();

    return row!;
  }

  public async incrementVerificationAttempts(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null> {
    const [row] = await db
      .update(CompanyOwnerPhoneTable)
      .set({
        verificationAttempts: sql`${CompanyOwnerPhoneTable.verificationAttempts} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.id, id),
        ),
      )
      .returning();
    return row ?? null;
  }

  public async markVerified(
    companyId: string,
    id: string,
    now: Date,
  ): Promise<OwnerWhatsAppRecord | null> {
    const [row] = await db
      .update(CompanyOwnerPhoneTable)
      .set({
        verifiedAt: now,
        verificationCodeHash: null,
        verificationCodeExpiresAt: null,
        verificationAttempts: 0,
        updatedAt: now,
      })
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.id, id),
        ),
      )
      .returning();
    return row ?? null;
  }

  public async updatePreferences(
    input: UpdateOwnerWhatsAppPreferencesInput,
  ): Promise<OwnerWhatsAppRecord | null> {
    const matcher = input.id
      ? and(
          eq(CompanyOwnerPhoneTable.companyId, input.companyId),
          eq(CompanyOwnerPhoneTable.id, input.id),
        )
      : input.phone
        ? and(
            eq(CompanyOwnerPhoneTable.companyId, input.companyId),
            eq(CompanyOwnerPhoneTable.phone, input.phone),
          )
        : null;

    if (!matcher) {
      return null;
    }

    const patch: Partial<typeof CompanyOwnerPhoneTable.$inferInsert> = {
      updatedAt: input.now,
    };
    if (input.label !== undefined) patch.label = input.label;
    if (input.dailyBriefingEnabled !== undefined) {
      patch.dailyBriefingEnabled = input.dailyBriefingEnabled;
    }
    if (input.nightlySummaryEnabled !== undefined) {
      patch.nightlySummaryEnabled = input.nightlySummaryEnabled;
    }
    if (input.dailyBriefingTime !== undefined) patch.dailyBriefingTime = input.dailyBriefingTime;
    if (input.nightlySummaryTime !== undefined) patch.nightlySummaryTime = input.nightlySummaryTime;
    if (input.realtimeAlertsEnabled !== undefined) {
      patch.realtimeAlertsEnabled = input.realtimeAlertsEnabled;
    }

    const [row] = await db
      .update(CompanyOwnerPhoneTable)
      .set(patch)
      .where(matcher)
      .returning();
    return row ?? null;
  }

  public async removeById(companyId: string, id: string): Promise<boolean> {
    const deleted = await db
      .delete(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.id, id),
        ),
      )
      .returning({ id: CompanyOwnerPhoneTable.id });
    return deleted.length > 0;
  }

  public async removeByPhone(
    companyId: string,
    phone: string,
  ): Promise<boolean> {
    const deleted = await db
      .delete(CompanyOwnerPhoneTable)
      .where(
        and(
          eq(CompanyOwnerPhoneTable.companyId, companyId),
          eq(CompanyOwnerPhoneTable.phone, phone),
        ),
      )
      .returning({ id: CompanyOwnerPhoneTable.id });
    return deleted.length > 0;
  }
}
