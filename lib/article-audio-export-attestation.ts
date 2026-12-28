import {
  createServerAttestation,
  requireServerAttestationSecret,
  type ServerAttestation,
  type ServerAttestationPayloadValue,
} from "./server-attestation";

// A server that still treats Edge as public must never receive an owner URL.
export const ARTICLE_AUDIO_EXPORT_READ_ATTESTATION_SCOPE =
  "article-audio-export:owner-read:v2";

export type ArticleAudioExportReadAttestationPayload = {
  exportId: string;
  ttsCacheKey: string;
};

export const buildArticleAudioExportReadAttestationPayload = (
  args: ArticleAudioExportReadAttestationPayload,
): readonly ServerAttestationPayloadValue[] => [
  args.exportId,
  args.ttsCacheKey,
];

export const createArticleAudioExportReadAttestation = async (
  args: ArticleAudioExportReadAttestationPayload,
): Promise<ServerAttestation> =>
  await createServerAttestation({
    scope: ARTICLE_AUDIO_EXPORT_READ_ATTESTATION_SCOPE,
    payload: buildArticleAudioExportReadAttestationPayload(args),
    secret: requireServerAttestationSecret(),
  });
