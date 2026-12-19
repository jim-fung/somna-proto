/** A processor or disclosure change must invalidate remembered and queued choices. */
export const VOICE_CONSENT = "2026-12-18"
export const voiceRecipient = (origin: string, purpose: "tone" | "transcribe") =>
  origin + (purpose === "tone" ? "/somna-local/acoustics-v1" : "/somna-local/whisper-v1")
