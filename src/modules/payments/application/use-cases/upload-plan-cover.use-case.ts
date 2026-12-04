import { mkdir, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { PaymentError } from "../../domain/payment-policy.js";

const ALLOWED_MIME_TYPES = new Map<string, string>([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);

const MAX_COVER_SIZE_BYTES = 5 * 1024 * 1024; // 5MB
const LOCAL_COVER_PREFIX = "/uploads/club-plans/";

export interface UploadPlanCoverInput {
  companyId: string;
  planId: string;
  mimetype: string;
  buffer: Buffer;
}

export interface PlanCoverRepositoryPort<TPlan = unknown> {
  updatePlanCover(
    companyId: string,
    planId: string,
    coverImageUrl: string | null,
  ): Promise<{ plan: TPlan; previousCoverUrl: string | null }>;
}

/**
 * Valida a assinatura binária (magic bytes) para impedir upload de arquivos disfarçados
 * apenas pelo header Content-Type.
 */
function hasValidImageSignature(mimetype: string, buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (mimetype === "image/jpeg") {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimetype === "image/png") {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimetype === "image/webp") {
    return (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

/**
 * Remove com segurança um arquivo de capa anterior salvo localmente em /uploads/club-plans/.
 * Ignora URLs externas ou arquivos já removidos para manter a operação idempotente.
 */
export async function removeLocalPlanCoverFile(
  coverUrl: string | null | undefined,
  uploadsRoot: string = join(process.cwd(), "uploads"),
): Promise<void> {
  if (!coverUrl || !coverUrl.startsWith(LOCAL_COVER_PREFIX)) return;
  const fileName = basename(coverUrl.slice(LOCAL_COVER_PREFIX.length));
  if (!fileName || fileName === "." || fileName === "..") return;

  const clubPlansDir = resolve(uploadsRoot, "club-plans");
  const targetPath = resolve(clubPlansDir, fileName);
  if (!targetPath.startsWith(clubPlansDir)) return;

  await unlink(targetPath).catch(() => undefined);
}

export class UploadPlanCoverUseCase<TPlan = unknown> {
  private readonly uploadsRoot: string;

  constructor(
    private readonly repository: PlanCoverRepositoryPort<TPlan>,
    uploadsRoot: string = join(process.cwd(), "uploads"),
  ) {
    this.uploadsRoot = uploadsRoot;
  }

  async execute(input: UploadPlanCoverInput): Promise<TPlan> {
    const extension = ALLOWED_MIME_TYPES.get(input.mimetype);
    if (!extension) {
      throw new PaymentError(
        "Formato de imagem inválido. Envie apenas JPEG, PNG ou WEBP.",
        "VALIDATION",
        "INVALID_PLAN_COVER_FORMAT",
      );
    }

    if (input.buffer.length === 0) {
      throw new PaymentError(
        "O arquivo de imagem está vazio.",
        "VALIDATION",
        "EMPTY_PLAN_COVER",
      );
    }

    if (input.buffer.length > MAX_COVER_SIZE_BYTES) {
      throw new PaymentError(
        "A imagem de capa não pode exceder o limite de 5MB.",
        "VALIDATION",
        "PLAN_COVER_TOO_LARGE",
      );
    }

    if (!hasValidImageSignature(input.mimetype, input.buffer)) {
      throw new PaymentError(
        "O conteúdo do arquivo não corresponde a uma imagem válida.",
        "VALIDATION",
        "INVALID_PLAN_COVER_SIGNATURE",
      );
    }

    const clubPlansDir = join(this.uploadsRoot, "club-plans");
    await mkdir(clubPlansDir, { recursive: true });

    const uniqueFileName = `${input.planId}-${randomUUID()}${extension}`;
    const filePath = join(clubPlansDir, uniqueFileName);
    const publicCoverUrl = `${LOCAL_COVER_PREFIX}${uniqueFileName}`;

    await writeFile(filePath, input.buffer);

    try {
      const { plan, previousCoverUrl } = await this.repository.updatePlanCover(
        input.companyId,
        input.planId,
        publicCoverUrl,
      );

      if (previousCoverUrl && previousCoverUrl !== publicCoverUrl) {
        await removeLocalPlanCoverFile(previousCoverUrl, this.uploadsRoot);
      }

      return plan;
    } catch (error) {
      // Remove o arquivo recém-gravado se a atualização no banco falhar (ex: plano inexistente ou de outro tenant).
      await unlink(filePath).catch(() => undefined);
      throw error;
    }
  }
}
