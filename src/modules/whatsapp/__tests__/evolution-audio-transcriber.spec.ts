import { afterEach, describe, expect, it, vi } from "vitest";
import { transcribeEvolutionAudio } from "../infra/ai/evolution-audio-transcriber.js";
import { findEvolutionAudio } from "../infra/http/evolution-channels-webhook.routes.js";

describe("Evolution audio transcription", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("downloads Evolution media as fallback and transcribes Brazilian Portuguese audio using GEMINI_MODEL", async () => {
    vi.stubEnv("GEMINI_MODEL", "gemini-3.5-flash-lite");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ base64: "YXVkaW8=", mimetype: "audio/ogg" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Quero marcar um corte." }] } }] }), { status: 200 }));
    const result = await transcribeEvolutionAudio({
      apiUrl: "https://evolution.example", apiKey: "secret", instanceName: "tenant_1",
      remoteJid: "5511999999999@s.whatsapp.net", messageId: "msg-1",
      message: { pttMessage: { mimetype: "audio/ogg" } }, geminiApiKey: "gemini-secret", fetcher,
    });
    expect(result).toBe("Quero marcar um corte.");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]?.[0])).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).contents[0].parts[0].inlineData.data).toBe("YXVkaW8=");
  });

  it("skips getBase64FromMediaMessage when webhook already supplies base64 (data.message.base64 / data.media.base64)", async () => {
    vi.stubEnv("GEMINI_MODEL", "gemini-3.5-flash-lite");
    const fromMessage = findEvolutionAudio(
      { audioMessage: { mimetype: "audio/ogg; codecs=opus" }, base64: "ZGF0YS1tZXNzYWdlLWJhc2U2NA==" },
      { message: { audioMessage: { mimetype: "audio/ogg; codecs=opus" }, base64: "ZGF0YS1tZXNzYWdlLWJhc2U2NA==" } },
    );
    expect(fromMessage?.base64).toBe("ZGF0YS1tZXNzYWdlLWJhc2U2NA==");

    const fromDataMedia = findEvolutionAudio(
      { audioMessage: { mimetype: "audio/ogg" } },
      { media: { base64: "ZGF0YS1tZWRpYS1iYXNlNjQ=", mimetype: "audio/ogg" } },
    );
    expect(fromDataMedia?.base64).toBe("ZGF0YS1tZWRpYS1iYXNlNjQ=");

    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Sexta às 16h." }] } }] }), { status: 200 }));
    const result = await transcribeEvolutionAudio({
      apiUrl: "https://evolution.example", apiKey: "secret", instanceName: "tenant_1",
      remoteJid: "5511999999999@s.whatsapp.net", messageId: "msg-2",
      message: { audioMessage: fromDataMedia!.media },
      ...(fromDataMedia?.base64 ? { mediaBase64: fromDataMedia.base64 } : {}),
      geminiApiKey: "gemini-secret",
      fetcher,
    });
    expect(result).toBe("Sexta às 16h.");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).contents[0].parts[0].inlineData.data).toBe("ZGF0YS1tZWRpYS1iYXNlNjQ=");
  });

  it("returns null when the media has no speech transcript", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ base64: "YXVkaW8=" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "" }] } }] }), { status: 200 }));
    await expect(transcribeEvolutionAudio({
      apiUrl: "https://evolution.example", apiKey: "secret", instanceName: "tenant_1",
      remoteJid: "5511999999999@s.whatsapp.net", messageId: "msg-1",
      message: { audioMessage: {} }, geminiApiKey: "gemini-secret", fetcher,
    })).resolves.toBeNull();
  });
});
