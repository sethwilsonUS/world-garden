import { isLocalSpeechMode } from "./runtime-mode";
import { isTrustedAudioGenerationBaseUrl } from "./audio-generation-url";
import {
  createServerAttestation,
  getServerAttestationSecret,
  parseServerAttestationHeader,
  verifyServerAttestation,
  requireServerAttestationSecret,
} from "./server-attestation";
import {
  ArticleNarrationChangedError,
  narrationClaims,
  type TtsRequest,
} from "./tts-contract";
import { TTS_AI_COST_SOURCE_HEADER } from "./tts-source-attestation";

const REQUEST_HEADER = "X-Curio-TTS-Request";
const REQUEST_SCOPE = "tts:generate";

const requestPayload = (url: string, body: string, headers: Headers) =>
  ["POST", url, body, headers.get(TTS_AI_COST_SOURCE_HEADER)] as const;

/** Called for each serialized chunk immediately before dispatch. */
export const signTtsRequest = async (
  url: string,
  body: string,
  headers: Headers,
): Promise<void> => {
  if (isLocalSpeechMode()) return;
  if (!isTrustedAudioGenerationBaseUrl(url)) {
    throw new Error("Refusing to sign speech for an untrusted origin.");
  }
  const attestation = await createServerAttestation({
    scope: REQUEST_SCOPE,
    payload: requestPayload(url, body, headers),
    secret: requireServerAttestationSecret(),
  });
  headers.set(REQUEST_HEADER, JSON.stringify(attestation));
};

const requestError = (status: number, error: string) => ({
  response: Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  ),
});

/** Verify the serialized request before using the text, source or other claims. */
export const readTtsRequest = async (
  req: Request,
  path: "/api/tts" | "/api/tts/edge",
): Promise<{ body: TtsRequest } | { response: Response }> => {
  const local = isLocalSpeechMode();
  const attestation = parseServerAttestationHeader(
    req.headers.get(REQUEST_HEADER),
  );
  const forbidden = () =>
    requestError(403, "A verified speech request is required.");
  if (
    !local &&
    (!attestation ||
      req.method !== "POST" ||
      new URL(req.url).pathname !== path)
  ) {
    return forbidden();
  }
  const raw = await req.text();
  if (
    !local &&
    !(await verifyServerAttestation({
      scope: REQUEST_SCOPE,
      payload: requestPayload(req.url, raw, req.headers),
      attestation,
      secret: getServerAttestationSecret(),
    }))
  ) {
    return forbidden();
  }
  try {
    const body = JSON.parse(raw) as TtsRequest;
    if (typeof body?.text === "string") {
      // Trending needs explicit agreement on every field, even if the
      // independent cost attribution proof is missing or invalid.
      const strict =
        req.headers.get(TTS_AI_COST_SOURCE_HEADER) === "trending_podcast";
      if (
        ((strict || "provider" in body) &&
          body.provider !== narrationClaims.provider) ||
        ((strict || "voiceId" in body) &&
          body.voiceId !== narrationClaims.voiceId) ||
        ((strict || "expectedTtsCacheKey" in body) &&
          body.expectedTtsCacheKey !== narrationClaims.expectedTtsCacheKey)
      ) {
        return requestError(409, new ArticleNarrationChangedError().message);
      }
      return { body };
    }
  } catch (error) {
    // Never echo private text or JSON parser diagnostics.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return requestError(400, "Invalid speech request.");
};
