// Credentials on disk, readable by the current user only. The directory is 0700 and every file 0600.
// Nothing in here is ever put in a tool result: the model never sees the token or the session secret.
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export interface DemoInbox {
  agent_token: string;
  inbox_id: string;
  address: string;
  expires_at: string;
}

// A first run waiting for its human: what POST /v2/start returned, minus the message.
export interface PendingSession {
  api_url: string;
  session_secret: string;
  user_code: string;
  verify_url: string;
  expires_at: string;
  demo: DemoInbox | null;
}

export class Store {
  constructor(private readonly dir: string) {}

  get tokenPath(): string {
    return join(this.dir, "token");
  }

  get sessionPath(): string {
    return join(this.dir, "session.json");
  }

  async readToken(): Promise<string | null> {
    const text = await readOrNull(this.tokenPath);
    const token = text?.trim();
    return token ? token : null;
  }

  async writeToken(token: string): Promise<void> {
    await this.writePrivate(this.tokenPath, `${token}\n`);
  }

  async clearToken(): Promise<void> {
    await rm(this.tokenPath, { force: true });
  }

  async readSession(): Promise<PendingSession | null> {
    const text = await readOrNull(this.sessionPath);
    if (!text) return null;
    try {
      const s = JSON.parse(text) as Partial<PendingSession>;
      if (typeof s.session_secret === "string" && typeof s.verify_url === "string" && typeof s.api_url === "string") {
        return { user_code: "", expires_at: "", demo: null, ...s } as PendingSession;
      }
    } catch {
      // A damaged file is treated as no session.
    }
    return null;
  }

  async writeSession(s: PendingSession): Promise<void> {
    await this.writePrivate(this.sessionPath, JSON.stringify(s));
  }

  async clearSession(): Promise<void> {
    await rm(this.sessionPath, { force: true });
  }

  // Written to a fresh 0600 file, then renamed over the old one, so the secret is never in a file anyone else
  // can read, even for a moment, and a crash never leaves half a token.
  private async writePrivate(path: string, content: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(content, "utf8");
      await fh.chmod(0o600);
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  }
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
