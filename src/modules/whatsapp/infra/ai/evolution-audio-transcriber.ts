export interface EvolutionAudioMessage {
  audioMessage?: { mimetype?: string };
  pttMessage?: { mimetype?: string };
}

export async function transcribeEvolutionAudio(input: {
  apiUrl: string;
  apiKey: string;
  instanceName: string;
  remoteJid: string;
  messageId: string;
  message: EvolutionAudioMessage;
  geminiApiKey?: string;
  fetcher?: typeof fetch;
}): Promise<string | null> {
  const fetcher = input.fetcher ?? fetch;
  const media = input.message.audioMessage ?? input.message.pttMessage;
  if (!media) return null;
  const response = await fetcher(
    `${input.apiUrl.replace(/\/+$/, "")}/chat/getBase64FromMediaMessage/${encodeURIComponent(input.instanceName)}`,
    {
      method: "POST",
      headers: { apikey: input.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { key: { remoteJid: input.remoteJid, id: input.messageId } }, convertToMp4: false }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok) throw new Error(`Evolution media download failed (${response.status})`);
  const payload = await response.json() as { base64?: string; mimetype?: string; media?: string; data?: { base64?: string; mimetype?: string } };
  const encoded = payload.base64 ?? payload.media ?? payload.data?.base64;
  if (!encoded) return null;
  const base64 = encoded.replace(/^data:[^;]+;base64,/, "");
  const apiKey = input.geminiApiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured for audio transcription");
  const mimeType = payload.mimetype ?? payload.data?.mimetype ?? media.mimetype ?? "audio/ogg";
  const gemini = await fetcher(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [
          { inlineData: { mimeType, data: base64 } },
          { text: "Transcreva literalmente este áudio em português brasileiro. Retorne somente as palavras faladas. Se estiver inaudível ou sem fala, retorne uma string vazia." },
        ] }],
        generationConfig: { temperature: 0, maxOutputTokens: 500 },
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!gemini.ok) throw new Error(`Gemini audio transcription failed (${gemini.status})`);
  const result = await gemini.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  return result.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim() || null;
}
