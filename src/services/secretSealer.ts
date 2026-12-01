/**
 * Encryption for secrets at rest, supplied by the desktop shell.
 *
 * The packaged app sets this from Electron's `safeStorage` (Windows DPAPI:
 * readable only by this Windows user) before it loads the daemon. A daemon run
 * from source has no Electron, so callers fall back to a file readable only by
 * this user.
 */
export interface SecretSealer {
  available(): boolean;
  seal(plain: string): string;
  open(sealed: string): string;
}

export function secretSealer(): SecretSealer | null {
  const candidate = (globalThis as { __alphaSecretSealer?: SecretSealer }).__alphaSecretSealer;
  try {
    return candidate?.available() ? candidate : null;
  } catch {
    return null;
  }
}
