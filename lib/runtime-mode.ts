export const isLocalMode = (): boolean =>
  process.env.LOCAL_MODE === "true" ||
  process.env.NEXT_PUBLIC_LOCAL_MODE === "true";

// A browser build flag cannot authorize unsigned speech on a deployed server.
export const isLocalSpeechMode = (): boolean =>
  process.env.LOCAL_MODE === "true" &&
  !process.env.VERCEL &&
  !process.env.VERCEL_ENV;
