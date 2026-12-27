import * as vscode from 'vscode';

const SECRET_KEY = 'qoderBridge.personalAccessToken';

export class TokenStore {
  public constructor(private readonly secrets: vscode.SecretStorage) {}

  public async get(): Promise<string | undefined> {
    const stored = await this.secrets.get(SECRET_KEY);
    const normalized = stored?.trim();
    if (normalized) {
      return normalized;
    }
    const environmentToken = process.env.QODER_PERSONAL_ACCESS_TOKEN?.trim();
    return environmentToken ? environmentToken : undefined;
  }

  public onDidChange(listener: () => void): vscode.Disposable {
    if (typeof this.secrets.onDidChange !== 'function') {
      return { dispose() {} };
    }
    return this.secrets.onDidChange((event) => {
      if (event.key === SECRET_KEY) listener();
    });
  }

  public async set(token: string): Promise<void> {
    const normalized = token.trim();
    if (!normalized) {
      await this.clear();
      return;
    }
    await this.secrets.store(SECRET_KEY, normalized);
  }

  public async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
  }
}
