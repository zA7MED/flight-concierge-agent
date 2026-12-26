// src/config/environment.ts

/**
 * True on a public deployment (Vercel, Render, or NODE_ENV=production), where shortcuts for
 * local testing must stay off.
 */
export function isPublicDeployment(): boolean {
  return Boolean(
    process.env.NODE_ENV === "production" || process.env.VERCEL || process.env.RENDER
  );
}
