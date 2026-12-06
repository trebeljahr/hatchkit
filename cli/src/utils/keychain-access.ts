/** Unattended commands must not open OS authorization dialogs (macOS
 *  Keychain prompts, a locked Linux keyring asking to unlock). */
export function assertKeychainAccess(): void {
  if (
    process.env.HATCHKIT_TEST_KEYCHAIN_DIR &&
    (globalThis as Record<symbol, unknown>)[Symbol.for("hatchkit.test-keychain-loaded")] !== true
  ) {
    throw new Error("Test fixture store is not loaded; native keychain access refused.");
  }
  const mode = process.env.HATCHKIT_KEYCHAIN_ACCESS;
  if (mode !== undefined && mode !== "allow" && mode !== "deny") {
    throw new Error("HATCHKIT_KEYCHAIN_ACCESS must be allow or deny.");
  }
  if (mode === "deny" || (mode !== "allow" && !process.stdin.isTTY)) {
    throw new Error(
      "OS keychain access is disabled for this unattended command. " +
        "Run it in an interactive terminal, or explicitly set HATCHKIT_KEYCHAIN_ACCESS=allow " +
        "when credential access is intended, or pass the secret as a HATCHKIT_SECRET_<NAME> " +
        "environment variable. Tests must use the isolated test runner.",
    );
  }
}

/** The file store opens no dialog, so a run without a terminal may read
 *  it: that is what it is for (servers, containers, CI). An explicit
 *  `HATCHKIT_KEYCHAIN_ACCESS=deny` still means "this process reads no
 *  stored credential", whichever store holds them. The MCP bridge sets
 *  it for every command it starts. */
export function assertSecretFileAccess(): void {
  const mode = process.env.HATCHKIT_KEYCHAIN_ACCESS;
  if (mode !== undefined && mode !== "allow" && mode !== "deny") {
    throw new Error("HATCHKIT_KEYCHAIN_ACCESS must be allow or deny.");
  }
  if (mode === "deny") {
    throw new Error(
      "Secret file access is disabled for this command (HATCHKIT_KEYCHAIN_ACCESS=deny). " +
        "Run it in a terminal without that setting, or pass the secret as a " +
        "HATCHKIT_SECRET_<NAME> environment variable.",
    );
  }
}

/** Serialize access and stop after the first backend failure. A denied
 * request must not turn a parallel provider check into a queue of dialogs. */
export function createKeychainQueue(checkAccess: () => void = assertKeychainAccess) {
  let tail: Promise<unknown> = Promise.resolve();
  let failed = false;
  let failure: unknown;
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    checkAccess();
    const next = tail.then(async () => {
      checkAccess();
      if (failed) {
        throw new Error("Keychain access stopped after an earlier failure; no retry was made.", {
          cause: failure,
        });
      }
      try {
        return await operation();
      } catch (err) {
        failed = true;
        failure = err;
        throw err;
      }
    });
    tail = next.catch(() => {});
    return next;
  };
}

/** Credential storage unavailable says nothing about whether a token is valid. */
export function isKeychainUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    (/Keychain (?:read|write|delete) failed|keychain access (?:is disabled|stopped)|Secret file access is disabled|fixture store is not loaded/i.test(
      error.message,
    ) ||
      isKeychainUnavailable(error.cause))
  );
}
