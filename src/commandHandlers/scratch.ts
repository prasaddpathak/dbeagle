import { basename } from 'node:path';

import { commands, Uri, window } from 'vscode';

import { COMMANDS } from '../constants';
import { ScratchEntry, describeScratchActivity } from '../scratches/scratchService';
import type {
  CommandRegistrationDependencies,
  CommandRegistrations,
  ScratchSelectionArg,
} from './types';

export function registerScratchCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const { scratchService } = dependencies;

  return [
    commands.registerCommand(COMMANDS.deleteScratch, async (value?: unknown) => {
      try {
        const directUri = resolveScratchUri(value);
        if (directUri) {
          const fileName = basename(directUri.fsPath);
          const confirmation = await window.showWarningMessage(
            `Delete the scratch ${fileName}?`,
            { modal: true },
            'Delete',
          );
          if (confirmation !== 'Delete') {
            return;
          }

          await scratchService.deleteScratch(directUri);
          await window.showInformationMessage(`Deleted scratch ${fileName}.`);
          return;
        }

        const scratches = await scratchService.listScratches();
        if (scratches.length === 0) {
          await window.showInformationMessage('No DBeagle scratches yet. Create one to get started.');
          return;
        }

        const scratch =
          resolveScratchSelection(scratches, value) ??
          await pickScratch(scratches, 'Delete a DBeagle scratch', 'Choose a scratch SQL file to delete');
        if (!scratch) {
          return;
        }

        const confirmation = await window.showWarningMessage(
          `Delete the scratch ${scratch.fileName}?`,
          { modal: true },
          'Delete',
        );
        if (confirmation !== 'Delete') {
          return;
        }

        await scratchService.deleteScratch(scratch.uri);
        await window.showInformationMessage(`Deleted scratch ${scratch.fileName}.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The scratch file could not be deleted.';
        await window.showErrorMessage(`Could not delete a DBeagle scratch. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.newScratch, async () => {
      try {
        await scratchService.createScratch();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The scratch file could not be created.';
        await window.showErrorMessage(`Could not create a DBeagle scratch. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.renameScratch, async (value?: unknown) => {
      try {
        const scratches = await scratchService.listScratches();
        if (scratches.length === 0) {
          await window.showInformationMessage('No DBeagle scratches yet. Create one to get started.');
          return;
        }

        const scratch =
          resolveScratchSelection(scratches, value) ??
          await pickScratch(scratches, 'Rename a DBeagle scratch', 'Choose a scratch SQL file to rename');
        if (!scratch) {
          return;
        }

        const nextName = await window.showInputBox({
          title: 'Rename a DBeagle scratch',
          prompt: 'Enter a new scratch file name. `.sql` is added automatically when omitted.',
          value: trimSqlExtension(scratch.fileName),
          ignoreFocusOut: true,
          validateInput: (candidate) => validateScratchNameInput(candidate, scratch.fileName, scratches),
        });
        if (!nextName) {
          return;
        }

        const renamedUri = await scratchService.renameScratch(scratch.uri, nextName);
        await scratchService.openScratch(renamedUri);
        await window.showInformationMessage(`Renamed scratch to ${basename(renamedUri.fsPath)}.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The scratch file could not be renamed.';
        await window.showErrorMessage(`Could not rename a DBeagle scratch. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.openScratch, async (value?: unknown) => {
      try {
        const directUri = resolveScratchUri(value);
        if (directUri) {
          await scratchService.openScratch(directUri);
          return;
        }

        const scratches = await scratchService.listScratches();
        if (scratches.length === 0) {
          await window.showInformationMessage('No DBeagle scratches yet. Create one to get started.');
          return;
        }

        const scratch =
          resolveScratchSelection(scratches, value) ??
          await pickScratch(scratches, 'Open a DBeagle scratch', 'Choose a scratch SQL file to reopen');
        if (!scratch) {
          return;
        }

        await scratchService.openScratch(scratch.uri);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The scratch file could not be opened.';
        await window.showErrorMessage(`Could not open a DBeagle scratch. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.revealScratchFolder, async () => {
      try {
        await scratchService.revealScratchFolder();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The scratch folder could not be revealed.';
        await window.showErrorMessage(`Could not reveal the DBeagle scratch folder. ${message}`);
      }
    }),
  ];
}

async function pickScratch(
  scratches: readonly ScratchEntry[],
  title: string,
  placeHolder: string,
): Promise<ScratchEntry | undefined> {
  const picked = await window.showQuickPick(
    scratches.map((scratch) => ({
      label: scratch.fileName,
      description: describeScratchActivity(scratch),
      detail: scratch.uri.fsPath,
      scratch,
    })),
    {
      title,
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder,
    },
  );

  return picked?.scratch;
}

function resolveScratchSelection(
  scratches: readonly ScratchEntry[],
  value: unknown,
): ScratchEntry | undefined {
  const uri = resolveScratchUri(value);
  if (!uri) {
    return undefined;
  }

  return scratches.find((scratch) => scratch.uri.fsPath === uri.fsPath);
}

function resolveScratchUri(value: unknown): Uri | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  if (isScratchSelectionArg(value)) {
    return Uri.file(value.scratchPath);
  }

  const candidate = value as {
    readonly fsPath?: unknown;
    readonly resourceUri?: { readonly fsPath?: unknown; readonly path?: unknown; readonly scheme?: unknown };
    readonly uri?: { readonly fsPath?: unknown; readonly path?: unknown; readonly scheme?: unknown };
  };

  if (typeof candidate.resourceUri?.fsPath === 'string') {
    return Uri.file(candidate.resourceUri.fsPath);
  }

  if (typeof candidate.uri?.fsPath === 'string') {
    return Uri.file(candidate.uri.fsPath);
  }

  if (typeof candidate.fsPath === 'string') {
    return Uri.file(candidate.fsPath);
  }

  if (typeof candidate.resourceUri?.path === 'string') {
    return Uri.file(candidate.resourceUri.path);
  }

  if (typeof candidate.uri?.path === 'string') {
    return Uri.file(candidate.uri.path);
  }

  return undefined;
}

function isScratchSelectionArg(value: unknown): value is ScratchSelectionArg {
  return (
    !!value &&
    typeof value === 'object' &&
    'scratchPath' in value &&
    typeof (value as { scratchPath?: unknown }).scratchPath === 'string' &&
    basename((value as { scratchPath: string }).scratchPath).length > 0
  );
}

function trimSqlExtension(fileName: string): string {
  return fileName.toLowerCase().endsWith('.sql')
    ? fileName.slice(0, Math.max(0, fileName.length - 4))
    : fileName;
}

function validateScratchNameInput(
  candidate: string,
  currentFileName: string,
  scratches: readonly ScratchEntry[],
): string | undefined {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return 'Enter a scratch name.';
  }

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return 'Scratch names cannot include folder separators.';
  }

  const normalized = trimmed.toLowerCase().endsWith('.sql') ? trimmed : `${trimmed}.sql`;
  if (normalized === currentFileName) {
    return undefined;
  }

  if (scratches.some((scratch) => scratch.fileName === normalized)) {
    return `A scratch named ${normalized} already exists.`;
  }

  return undefined;
}
