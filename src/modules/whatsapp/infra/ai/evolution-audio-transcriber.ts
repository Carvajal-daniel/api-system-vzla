import type { FastifyBaseLogger } from "fastify";
import { getAiEnv, getGeminiApiKey } from "../../../../shared/config/env.js";

export interface EvolutionAudioMessage {
  audioMessage?: { mimetype?: string | undefined; base64?: string | undefined };
  pttMessage?: { mimetype?: string | undefined; base64?: string | undefined };
  mimetype?: string | undefined;
  base64?: string | undefined;
  media?: string | { mimetype?: string | undefined; base64?: string | undefined };
  data?: { mimetype?: string | undefined; base64?: string | undefined };
}

export interface EvolutionMediaMessageKey {
  id?: string;
  remoteJid?: string;
  remoteJidAlt?: string;
  fromMe?: boolean;
  participant?: string;
  [key: string]: unknown;
}

function stripDataUrlPrefix(value: string): string {
  return value.replace(/^data:[^,]*;base64,/i, "").trim();
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 2_000);
  } catch {
    return "<response body unavailable>";
  }
}

export interface ExtractedEvolutionAudio {
  base64: string;
  mimeType: string;
}

// Extrai o base64 e o mimeType de um áudio recebido via webhook Evolution (WEBHOOK_BASE64 ou /chat/getBase64FromMediaMessage).
export async function extractEvolutionAudioBase64(input: {
  apiUrl: string;
  apiKey: string;
  instanceName: string;
  remoteJid: string;
  messageId: string;
  key?: EvolutionMediaMessageKey;
  message: EvolutionAudioMessage;
  mediaBase64?: string | undefined;
  fetcher?: typeof fetch;
  logger?: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
}): Promise<ExtractedEvolutionAudio | null> {
  const fetcher = input.fetcher ?? fetch;
  const media = input.message.audioMessage ?? input.message.pttMessage ?? input.message;
  if (!input.message.audioMessage && !input.message.pttMessage && !input.message.base64 && !input.mediaBase64) return null;

  // Prefere a mídia já enviada no webhook (WEBHOOK_BASE64=true). A URL de mídia do WhatsApp é criptografada e nunca deve ser baixada diretamente.
  const messageMediaBase64 = typeof input.message.media === "string"
    ? input.message.media
    : input.message.media?.base64;
  const messageMediaMimeType = typeof input.message.media === "object" && input.message.media !== null
    ? input.message.media.mimetype
    : undefined;
  let encoded = input.mediaBase64 ?? media.base64 ?? input.message.data?.base64 ?? input.message.base64 ?? messageMediaBase64;
  let payloadMimeType = input.message.mimetype ?? input.message.data?.mimetype ?? messageMediaMimeType;
  if (!encoded) {
    const key = input.key ?? { remoteJid: input.remoteJid, id: input.messageId };
    const response = await fetcher(
      `${input.apiUrl.replace(/\/+$/, "")}/chat/getBase64FromMediaMessage/${encodeURIComponent(input.instanceName)}`,
      {
        method: "POST",
        headers: { apikey: input.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { key }, convertToMp4: false }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) {
      const details = await readErrorBody(response);
      input.logger?.error({
        instanceName: input.instanceName,
        messageId: input.messageId,
        evolutionHttpStatus: response.status,
        responseBody: details,
      }, "Evolution media base64 request failed");
      throw new Error(`Evolution media download failed (${response.status}): ${details}`);
    }
    input.logger?.info({
      instanceName: input.instanceName,
      messageId: input.messageId,
      evolutionHttpStatus: response.status,
    }, "Evolution media base64 request succeeded");
    const responseText = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch (error) {
      const rawMedia = responseText.trim();
      if (/^data:[^,]*;base64,/i.test(rawMedia) || /^[A-Za-z0-9+/=\r\n]+$/.test(rawMedia)) {
        encoded = rawMedia;
      } else {
        input.logger?.error({
          instanceName: input.instanceName,
          messageId: input.messageId,
          evolutionHttpStatus: response.status,
          responseBody: responseText.slice(0, 2_000),
          err: error,
        }, "Evolution media response was not valid JSON or base64");
        throw new Error(`Evolution media response was not valid JSON or base64: ${responseText.slice(0, 2_000)}`);
      }
    }
    if (payload !== undefined) {
      const record = (value: unknown): Record<string, unknown> | null =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? value as Record<string, unknown>
          : null;
      const top = record(payload);
      const data = record(top?.data);
      const mediaField = top?.media;
      const mediaObject = record(mediaField);
      const nestedMedia = record(data?.media);
      const candidates = [
        top?.base64,
        data?.base64,
        mediaObject?.base64,
        nestedMedia?.base64,
        typeof mediaField === "string" ? mediaField : undefined,
        typeof data?.media === "string" ? data.media : undefined,
        typeof payload === "string" ? payload : undefined,
      ];
      encoded = candidates.find((value): value is string => typeof value === "string" && value.trim().length > 0);
      payloadMimeType = (typeof top?.mimetype === "string" ? top.mimetype : undefined)
        ?? (typeof data?.mimetype === "string" ? data.mimetype : undefined)
        ?? (typeof mediaObject?.mimetype === "string" ? mediaObject.mimetype : undefined)
        ?? (typeof nestedMedia?.mimetype === "string" ? nestedMedia.mimetype : undefined)
        ?? payloadMimeType;
      if (!encoded) {
        input.logger?.error({
          instanceName: input.instanceName,
          messageId: input.messageId,
          evolutionHttpStatus: response.status,
          responseKeys: top ? Object.keys(top) : [],
          mediaValueType: typeof mediaField,
          nestedDataKeys: data ? Object.keys(data) : [],
        }, "Evolution returned success without a base64 media field");
        throw new Error("Evolution returned HTTP success but no base64 was found at base64, data.base64, media.base64, data.media.base64, media, or data.media");
      }
    }
  }
  if (!encoded) {
    input.logger?.error({ instanceName: input.instanceName, messageId: input.messageId }, "No audio base64 was provided by webhook or Evolution");
    throw new Error("No audio base64 was provided by webhook or Evolution");
  }
  const base64 = stripDataUrlPrefix(encoded).replace(/\s+/g, "");
  if (!base64) throw new Error("Evolution returned an empty audio base64 value");
  const mimeType = ((payloadMimeType ?? media.mimetype ?? "audio/ogg").split(";")[0] ?? "").trim() || "audio/ogg";
  return { base64, mimeType };
}

export async function transcribeEvolutionAudio(input: {
  apiUrl: string;
  apiKey: string;
  instanceName: string;
  remoteJid: string;
  messageId: string;
  key?: EvolutionMediaMessageKey;
  message: EvolutionAudioMessage;
  mediaBase64?: string | undefined;
  geminiApiKey?: string;
  geminiModel?: string;
  fetcher?: typeof fetch;
  logger?: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
}): Promise<string | null> {
  const fetcher = input.fetcher ?? fetch;
  const extracted = await extractEvolutionAudioBase64(input);
  if (!extracted) return null;
  const { base64, mimeType } = extracted;
  const apiKey = input.geminiApiKey?.trim() ?? getGeminiApiKey();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured for audio transcription");
  // Usa o modelo configurado em GEMINI_MODEL (padrÃ£o gemini-3.5-flash-lite), evitando modelos legados descontinuados.
  const model = input.geminiModel?.trim() || getAiEnv().geminiModel;
  input.logger?.info({
    instanceName: input.instanceName,
    messageId: input.messageId,
    base64Length: base64.length,
    model,
    inlineDataMimeType: mimeType,
    requestFormat: "generateContent.contents.parts.inlineData",
  }, "Sending WhatsApp audio to Gemini transcription");
  const gemini = await fetcher(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [
          { inlineData: { mimeType, data: base64 } },
          { text: "Transcreva literalmente este \u00e1udio em portugu\u00eas brasileiro. Retorne somente as palavras faladas. Se estiver inaud\u00edvel ou sem fala, retorne uma string vazia." },
        ] }],
        generationConfig: { temperature: 0, maxOutputTokens: 500 },
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!gemini.ok) {
    const details = await readErrorBody(gemini);
    input.logger?.error({
      instanceName: input.instanceName,
      messageId: input.messageId,
      geminiHttpStatus: gemini.status,
      responseBody: details,
    }, "Gemini WhatsApp audio transcription failed");
    throw new Error(`Gemini audio transcription failed (${gemini.status}): ${details}`);
  }
  const result = await gemini.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }> };
  const transcript = result.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim() || null;
  if (!transcript) {
    input.logger?.warn({
      instanceName: input.instanceName,
      messageId: input.messageId,
      geminiHttpStatus: gemini.status,
      candidateCount: result.candidates?.length ?? 0,
      partCount: result.candidates?.[0]?.content?.parts?.length ?? 0,
      finishReason: result.candidates?.[0]?.finishReason ?? null,
    }, "Gemini returned no transcription text for WhatsApp audio");
  }
  input.logger?.info({
    instanceName: input.instanceName,
    messageId: input.messageId,
    geminiHttpStatus: gemini.status,
    transcript,
  }, "Gemini WhatsApp audio transcription completed");
  return transcript;
}
