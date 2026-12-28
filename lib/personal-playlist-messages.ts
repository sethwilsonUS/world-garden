import { ConvexError } from "convex/values";
import { AUDIO_QUEUE_CAPACITY } from "./audio-queue";

export const PLAYLIST_ACCOUNT_CHANGED =
  "Your playlist account has changed. Refresh the page and try again.";
export const PLAYLIST_VOICE_CHANGED =
  "The Personal Playlist voice has changed. Refresh the page and try again.";
const queueLimit = `Up to ${AUDIO_QUEUE_CAPACITY} episodes can be queued or running.`;
export const PLAYLIST_QUEUE_FULL = `Your Personal Playlist queue is full. ${queueLimit} Try again when one finishes.`;
export const playlistAddFailure = (title: string) =>
  `Could not add ${title} to your playlist. ${queueLimit} Check your queue and try again.`;

export const PLAYLIST_FEED_FAILURES = {
  create: "The private feed URL could not be created. Try again.",
  rotate: "The private feed URL could not be replaced. Try again.",
  revoke: "The private feed could not be turned off. Try again.",
} as const;

// Only these application messages are intended for readers. Nested Convex
// calls and transport errors may include private URLs or request details.
export const playlistErrorMessage = (
  error: unknown,
  fallback: string,
): string => {
  if (error instanceof ConvexError) {
    const { data } = error;
    if (
      data === PLAYLIST_ACCOUNT_CHANGED ||
      data === PLAYLIST_VOICE_CHANGED ||
      data === PLAYLIST_QUEUE_FULL
    )
      return data;
  }
  return fallback;
};
