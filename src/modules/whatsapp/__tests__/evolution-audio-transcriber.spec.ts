import { describe, expect, it, vi } from "vitest";
import { transcribeEvolutionAudio } from "../infra/ai/evolution-audio-transcriber.js";

describe("Evolution audio transcription", () => {
  it("downloads Evolution media and transcribes Brazilian Portuguese audio", async () => {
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
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).contents[0].parts[0].inlineData.data).toBe("YXVkaW8=");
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
