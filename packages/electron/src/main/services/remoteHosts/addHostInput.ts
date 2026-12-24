/**
 * What the person typed to add a remote host, checked before anything is
 * saved. Pure, no Electron import. Each refusal names the field it is about,
 * so the settings form can show main's reason under that field.
 *
 * It refuses only what could never work, and what the plan names (the folder
 * is a full path), and it never rewrites a value: what is accepted is saved
 * as given. A field of only whitespace counts as not given.
 *
 * - Name: optional; the SSH destination when empty. No control characters
 *   (it is shown in every window's session list). Any length: a long name is
 *   cut off where it is shown.
 * - SSH destination: an alias from the person's SSH config or `user@host`,
 *   checked with the transport's own rule (`validateAlias`).
 * - Folder: a path on the remote machine, absolute or under the remote home
 *   (`~`, `~/...`), which is what the host's `registerProject` accepts.
 * - Host command (Advanced): words, kept as given (empty words included);
 *   empty means `nimbalyst-node` on the remote PATH (the transport's
 *   default). Typed as one line: whitespace separates words, and single or
 *   double quotes keep a word with spaces together (`''` is an empty word).
 *   A control character is refused: the transport cannot pass it to the
 *   remote shell (`quoteRemoteWord`).
 * - State directory (Advanced): empty means the host's own default. Relative
 *   works (the bridge resolves it against its remote working directory). A
 *   control character is refused, as for the command.
 */

export type AddHostField = 'label' | 'sshAlias' | 'remoteFolder' | 'remoteCommand' | 'remoteStateDir';

export interface AddHostFields {
  label?: unknown;
  sshAlias?: unknown;
  remoteFolder?: unknown;
  /** Words, as the host record keeps them. */
  remoteCommand?: unknown;
  /** One line, as the form has it; used when `remoteCommand` is not given. */
  remoteCommandText?: unknown;
  remoteStateDir?: unknown;
}

export interface ValidAddHost {
  label?: string;
  sshAlias: string;
  remoteFolder: string;
  remoteCommand?: string[];
  remoteStateDir?: string;
}

export type AddHostCheck = { ok: true; value: ValidAddHost } | { ok: false; field: AddHostField; message: string };

const CONTROL = /[\u0000-\u001f\u007f]/;

/** Splits one line into words: whitespace separates, quotes group. Throws with the person's words on an unclosed quote. */
export function parseRemoteCommandText(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (/\s/.test(ch)) {
      if (inWord) { words.push(word); word = ''; inWord = false; }
      continue;
    }
    word += ch;
    inWord = true;
  }
  if (quote) throw new Error(`The host command has an unclosed ${quote === '"' ? 'double' : 'single'} quote.`);
  if (inWord) words.push(word);
  return words;
}

/** The folder field, for a new host and for another folder of one. */
export function checkFolder(input: unknown): { ok: true; value: string } | { ok: false; field: 'remoteFolder'; message: string } {
  const folder = typeof input === 'string' && input.trim() ? input : '';
  if (!folder) return { ok: false, field: 'remoteFolder', message: 'Enter the folder on that machine to work in.' };
  if (!(folder.startsWith('/') || folder === '~' || folder.startsWith('~/'))) return { ok: false, field: 'remoteFolder', message: 'Enter the folder as a full path on that machine, starting with / or ~/.' };
  return { ok: true, value: folder };
}

export function checkAddHostInput(input: AddHostFields, validateAlias?: (alias: string) => void): AddHostCheck {
  const fail = (field: AddHostField, message: string): AddHostCheck => ({ ok: false, field, message });
  // As given; only whitespace is not given.
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : '');

  const label = text(input.label);
  if (CONTROL.test(label)) return fail('label', 'The name contains a control character.');

  const sshAlias = text(input.sshAlias);
  if (!sshAlias) return fail('sshAlias', 'Enter the SSH destination: a host from your SSH config, or user@host.');
  try {
    validateAlias?.(sshAlias);
  } catch (error) {
    return fail('sshAlias', error instanceof Error ? error.message : String(error));
  }

  const folder = checkFolder(input.remoteFolder);
  if (!folder.ok) return folder;

  let remoteCommand: string[] = [];
  if (Array.isArray(input.remoteCommand)) {
    if (!input.remoteCommand.every((word) => typeof word === 'string')) return fail('remoteCommand', 'The host command must be words.');
    remoteCommand = input.remoteCommand as string[];
  } else if (typeof input.remoteCommandText === 'string' && input.remoteCommandText.trim()) {
    try {
      remoteCommand = parseRemoteCommandText(input.remoteCommandText);
    } catch (error) {
      return fail('remoteCommand', error instanceof Error ? error.message : String(error));
    }
  }
  if (remoteCommand.some((word) => CONTROL.test(word))) return fail('remoteCommand', 'The host command contains a control character, which cannot be passed to the remote shell.');

  const remoteStateDir = text(input.remoteStateDir);
  if (CONTROL.test(remoteStateDir)) return fail('remoteStateDir', 'The state directory contains a control character, which cannot be passed to the remote shell.');

  return {
    ok: true,
    value: {
      ...(label ? { label } : {}),
      sshAlias,
      remoteFolder: folder.value,
      ...(remoteCommand.length > 0 ? { remoteCommand } : {}),
      ...(remoteStateDir ? { remoteStateDir } : {}),
    },
  };
}
