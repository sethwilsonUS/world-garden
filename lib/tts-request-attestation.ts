import { isTrustedAudioGenerationBaseUrl } from "./audio-generation-url";
import {
  createServerAttestation,
  requireServerAttestationSecret,
} from "./server-attestation";
import { TTS_AI_COST_SOURCE_HEADER } from "./tts-source-attestation";

const REQUEST_HEADER = "X-Curio-TTS-Request";
const REQUEST_SCOPE = "tts:generate";

// A browser build flag cannot authorize unsigned speech on a deployed server.
export const isLocalSpeechMode = (): boolean =>
  process.env.LOCAL_MODE === "true" &&
  !process.env.VERCEL &&
  !process.env.VERCEL_ENV;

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
