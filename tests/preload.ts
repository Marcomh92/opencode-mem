import { afterAll } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Hermetic sandbox for `bun test` (wired via bunfig.toml `[test] preload`).
// This runs before any test-file imports, so src/config.ts evaluates CONFIG
// against the seeded empty config instead of the developer's real one —
// on Windows in-process and for subprocesses on all platforms (see the
// POSIX os.homedir() caveat at the seeding step below).
// Caveat: Bun 1.3.14 reads bunfig.toml from the launch cwd only and resolves
// this preload path relative to cwd — run `bun test` from the repo root, or
// the preload is skipped and tests read the developer's real config.
// `process.on('exit')` never fires under `bun test`, hence the preload-level
// afterAll cleanup below. TMP/TEMP/TMPDIR/APPDATA/LOCALAPPDATA are left
// alone: tests legitimately create their own temp fixtures there.

const SANDBOX_PREFIX = "opencode-mem-sandbox-";
const SANDBOX_MARKER = "OPENCODE_MEM_TEST_SANDBOX";
const STALE_SANDBOX_AGE_MS = 24 * 60 * 60 * 1000;

function removeSandbox(root: string): void {
  // Belt-and-braces: only ever delete an `opencode-mem-sandbox-*` directory
  // created by mkdtempSync below, never an arbitrary path. The dedicated
  // prefix keeps this sweep from touching other suites' `opencode-mem-test-*`
  // temp dirs.
  if (!basename(root).startsWith(SANDBOX_PREFIX)) return;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may still hold a handle; the stale sweep retries next run.
  }
}

function sweepStaleSandboxes(current: string): void {
  try {
    const tmp = tmpdir();
    const cutoff = Date.now() - STALE_SANDBOX_AGE_MS;
    for (const entry of readdirSync(tmp)) {
      if (!entry.startsWith(SANDBOX_PREFIX)) continue;
      const candidate = join(tmp, entry);
      if (candidate === current) continue;
      try {
        // Age-based only, so a concurrent run's live sandbox is never swept.
        if (statSync(candidate).mtimeMs < cutoff) removeSandbox(candidate);
      } catch {
        // Raced with another run's cleanup; ignore.
      }
    }
  } catch {
    // A failed sweep must never fail the test run.
  }
}

// Idempotency guard: a nested `bun test` inheriting the marker via explicit
// env reuses the parent sandbox verbatim, so it neither re-points HOME nor
// deletes the parent sandbox while the parent is still using it.
// `--isolate`/`--parallel` are unsupported/untested here (this repo only
// runs bare `bun test`), so do not rely on the guard for per-file re-entry.
const existingSandbox = process.env[SANDBOX_MARKER];
if (!(existingSandbox && existsSync(existingSandbox))) {
  const sandbox = mkdtempSync(join(tmpdir(), SANDBOX_PREFIX));
  try {
    const home = join(sandbox, "home");
    const xdgConfig = join(sandbox, "xdg", "config");
    const xdgData = join(sandbox, "xdg", "data");
    const xdgState = join(sandbox, "xdg", "state");
    const xdgCache = join(sandbox, "xdg", "cache");
    for (const dir of [home, xdgConfig, xdgData, xdgState, xdgCache, join(sandbox, "logs")]) {
      mkdirSync(dir, { recursive: true });
    }

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    if (process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(home)) {
      process.env.HOMEDRIVE = home.slice(0, 2);
      process.env.HOMEPATH = home.slice(2);
    } else {
      delete process.env.HOMEDRIVE;
      delete process.env.HOMEPATH;
    }
    process.env.XDG_CONFIG_HOME = xdgConfig;
    process.env.XDG_DATA_HOME = xdgData;
    process.env.XDG_STATE_HOME = xdgState;
    process.env.XDG_CACHE_HOME = xdgCache;
    process.env.OPENCODE_MEM_LOG_FILE = join(sandbox, "logs", "opencode-mem.log");
    delete process.env.OPENCODE_MEM_EMBEDDING_SUBPROCESS;
    delete process.env.OPENCODE_MEM_EMBEDDING_WORKER;
    process.env[SANDBOX_MARKER] = sandbox;

    // Seed the first file the config loader checks (CONFIG_FILES[0] in
    // src/config/paths.ts, under homedir()/.config/opencode) with `{}` so
    // ensureConfigExists() loads an empty config instead of the real user
    // config or writing the template. Caveat: on POSIX, Bun 1.3.14 caches
    // os.homedir() at startup, so in-process code there still resolves the
    // startup home — including ensureConfigExists() creating
    // `~/.config/opencode/opencode-mem.jsonc` and `~/.opencode-mem` if
    // absent. The seeded file and live env still hermetically cover
    // Windows in-process and subprocesses on every platform.
    const configDir = join(home, ".config", "opencode");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "opencode-mem.jsonc"), "{}\n", "utf8");
  } catch (error) {
    // Sandbox setup must fail loudly: continuing would silently run
    // non-hermetically against the real HOME/config (or a partially seeded
    // sandbox). Clean up the partial sandbox and rethrow; best-effort
    // catches stay only in cleanup/sweep above. The marker may already
    // have been set above, so clear it before throwing if so.
    if (process.env[SANDBOX_MARKER] === sandbox) delete process.env[SANDBOX_MARKER];
    removeSandbox(sandbox);
    throw error;
  }
  sweepStaleSandboxes(sandbox);
  afterAll(() => {
    if (process.env[SANDBOX_MARKER] === sandbox) delete process.env[SANDBOX_MARKER];
    removeSandbox(sandbox);
  });
}
