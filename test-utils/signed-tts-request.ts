import { NextRequest } from "next/server";
import { signTtsRequest } from "@/lib/tts-request-attestation";

export const signedTtsRequest = async (
  url: string,
  init: {
    method: "POST";
    headers?: HeadersInit;
    body: string;
    signal?: AbortSignal;
  },
) => {
  const headers = new Headers(init.headers);
  await signTtsRequest(url, init.body, headers);
  return new NextRequest(url, { ...init, headers });
};
