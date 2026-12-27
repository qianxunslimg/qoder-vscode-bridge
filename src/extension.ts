import * as vscode from 'vscode';
import { QoderModelProvider } from './provider.js';
import { registerQoderReadFileTool } from './nativeReadFileTool.js';
import { TokenStore } from './tokenStore.js';
import { QoderControlCenter } from './controlCenter.js';
import { QoderUsageStatusBar } from './usageStatusBar.js';

function workspaceCwd(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function activate(context: vscode.ExtensionContext): void {
  const tokenStore = new TokenStore(context.secrets);
  const diagnosticOutput = vscode.window.createOutputChannel('Qoder Bridge', { log: true });
  const provider = new QoderModelProvider(tokenStore, (line) => {
    try { diagnosticOutput.info(line); } catch { /* Logging must not interrupt a request. */ }
  });
  const controlCenter = new QoderControlCenter(context, provider, tokenStore);
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  const usageStatus = new QoderUsageStatusBar(statusBar, provider, tokenStore, workspaceCwd);
  usageStatus.start();

  registerQoderReadFileTool(context);

  const disposables: vscode.Disposable[] = [];
  disposables.push(
    vscode.lm.registerLanguageModelChatProvider('qoder', provider),
  );
  const registerCommand = (
    command: string,
    handler: (...args: unknown[]) => unknown,
  ): void => {
    disposables.push(
      vscode.commands.registerCommand(command, handler),
    );
  };
  const refreshCatalog = (): void => {
    void provider.refreshModels()
      .then((loaded) => {
        if (!loaded) {
          try {
            diagnosticOutput.info(
              '[qoder-bridge] model catalog refresh fell back to the built-in tier list.',
            );
          } catch {
            // Logging must not interrupt the extension.
          }
        }
      })
      .catch((error: unknown) => {
        const name = error instanceof Error ? error.name : 'UnknownError';
        try {
          diagnosticOutput.info(
            `[qoder-bridge] model catalog refresh failed (${name}).`,
          );
        } catch {
          // Logging must not interrupt the extension.
        }
      });
  };
  const resetAccountViews = (): void => {
    refreshCatalog();
    controlCenter.accountChanged();
    void usageStatus.reset().catch(() => undefined);
  };

  registerCommand('qoderBridge.openControlCenter', () => {
    controlCenter.open();
  });

  registerCommand('qoderBridge.setPat', async () => {
    const pat = await vscode.window.showInputBox({
      prompt: 'Qoder Personal Access Token',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'Paste the PAT once; it will be stored in SecretStorage.',
    });
    const normalized = pat?.trim();
    if (!normalized) {
      return false;
    }
    await tokenStore.set(normalized);
    const loaded = await provider.refreshModels();
    if (loaded) {
      void vscode.window.showInformationMessage(
        'Qoder PAT saved securely; the current model catalog is ready.',
      );
    } else {
      void vscode.window.showWarningMessage(
        'Qoder PAT saved securely, but the live model catalog was unavailable; retry refresh later.',
      );
    }
    return true;
  });

  registerCommand('qoderBridge.clearPat', async () => {
    await tokenStore.clear();
    await provider.refreshModels();
    void vscode.window.showInformationMessage('Qoder PAT cleared.');
  });

  registerCommand('qoderBridge.refreshModels', async () => {
    const loaded = await provider.refreshModels();
    void (loaded
      ? vscode.window.showInformationMessage(
          'Qoder model catalog refreshed from the account.',
        )
      : vscode.window.showWarningMessage(
          'Qoder model catalog is unavailable; the fallback tier list remains visible.',
        ));
  });

  registerCommand('qoderBridge.showUsage', async () => {
    const pat = await tokenStore.get();
    const cwd = workspaceCwd();
    if (!pat) {
      void vscode.window.showWarningMessage(
        'Configure a Qoder PAT before checking usage.',
      );
      return;
    }
    if (!cwd) {
      void vscode.window.showWarningMessage(
        'Open a workspace folder before checking Qoder usage.',
      );
      return;
    }

    try {
      const usage = await provider.fetchUsage(pat, cwd);
      if (!usage) {
        void vscode.window.showWarningMessage(
          'Qoder did not return usage information for this session.',
        );
        return;
      }
      const plan = usage.userType ?? 'unknown';
      const remaining = usage.userQuota?.remaining;
      const total = usage.userQuota?.total;
      const unit = usage.userQuota?.unit ?? 'Credits';
      const org = usage.orgResourcePackage?.remaining;
      const orgText = org === undefined ? '' : ` Organization remaining: ${org}.`;
      void vscode.window.showInformationMessage(
        `Qoder ${plan}: ${remaining ?? '?'} / ${total ?? '?'} ${unit} remaining.${orgText}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Qoder usage check failed: ${message}`);
    }
  });

  disposables.push(tokenStore.onDidChange(resetAccountViews));
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(resetAccountViews),
    );
  }

  // Consumers/listeners first, then the provider and its log channel last.
  const orderedDisposables: vscode.Disposable[] = [
    ...disposables,
    usageStatus,
    controlCenter,
    statusBar,
    provider,
    diagnosticOutput,
  ];
  context.subscriptions.push({
    dispose: () => {
      for (const disposable of orderedDisposables.splice(0)) {
        try {
          disposable.dispose();
        } catch {
          // Keep disposing remaining resources.
        }
      }
    },
  });
}

export function deactivate(): void {}
