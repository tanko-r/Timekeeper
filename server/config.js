import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const dataDir = env.TK_DATA_DIR || join(repoRoot, 'data');
  let dotApiKey = String(env.TK_DOT_API_KEY || '').trim();
  // Prefer systemd's private credential directory or the protected runtime
  // file decrypted by the user service before reading a shell environment key.
  if (!dotApiKey && env.CREDENTIALS_DIRECTORY) {
    try { dotApiKey = readFileSync(join(env.CREDENTIALS_DIRECTORY, 'dot_api_key'), 'utf8').trim(); } catch { /* optional credential */ }
  }
  if (!dotApiKey && env.TK_DOT_API_KEY_FILE) {
    try { dotApiKey = readFileSync(env.TK_DOT_API_KEY_FILE, 'utf8').trim(); } catch { /* optional credential */ }
  }
  return {
    PORT: Number(env.TK_PORT || 4747),
    HOST: env.TK_HOST || '0.0.0.0',
    DATA_DIR: dataDir,
    DB_PATH: env.TK_DB_PATH || join(dataDir, 'timekeeper.db'),
    // Hostname the app is reachable at through the tunnel (Origin allow-list).
    PUBLIC_HOSTNAME: env.TK_PUBLIC_HOSTNAME || 'time.example.com',
    // Optional machine-to-machine credential for the narrow ChatGPT Dot API.
    // Keep it in the service environment, never in SQLite or source control.
    DOT_API_KEY: dotApiKey,
    // Alt+drag UI-feedback capture: screenshots and the TODO that indexes
    // them live in the REPO (not data/) so review happens alongside the code.
    FEEDBACK_DIR: env.TK_FEEDBACK_DIR || join(repoRoot, 'feedback'),
    TODO_PATH: env.TK_TODO_PATH || join(repoRoot, 'TODO.md'),
  };
}

export { repoRoot };
