export type PaletteSource = 'settings' | 'actions' | 'trackers' | 'sessions' | 'files';

export interface PaletteOption {
  value: string;
  label: string;
  detail?: string;
}

/** A second step that changes nothing until an option is chosen. */
export interface PalettePicker {
  options: readonly PaletteOption[];
  /** The option in effect now. */
  value: string;
  /** Rejects when the change could not be saved. */
  apply: (value: string) => void | Promise<void>;
}

export interface PaletteEntry {
  /** Stable across launches; recents are stored by it. Never a menu index path. */
  id: string;
  source: PaletteSource;
  title: string;
  /** Where it lives, and what it does. Searched below the title and aliases. */
  subtitle?: string;
  aliases?: readonly string[];
  icon: string;
  /** Platform-formatted chord, shown only while the chord works. */
  shortcut?: string;
  /** Current value of a setting, or its scope. */
  badge?: string;
  /** Why it cannot run right now. The row stays listed and Enter does nothing. */
  disabledReason?: string;
  /** What Enter does, for the footer. */
  primaryLabel: string;
  picker?: PalettePicker;
  /**
   * Choosing this entry shows another entry instead: a setting that another
   * one hides leads to the one that has to be turned on first.
   */
  leadsTo?: string;
  run?: () => void | Promise<void>;
  openInSettings?: () => void;
}
