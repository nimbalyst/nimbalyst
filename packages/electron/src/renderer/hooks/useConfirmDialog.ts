import { useState, useCallback } from 'react';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** A third button between cancel and confirm; only `choose` offers it. */
  alternateLabel?: string;
  destructive?: boolean;
}

/** `cancel` also covers dismissing the dialog by its backdrop. */
export type ConfirmDialogChoice = 'confirm' | 'alternate' | 'cancel';

export function useConfirmDialog() {
  const [isOpen, setIsOpen] = useState(false);
  const [options, setOptions] = useState<ConfirmDialogOptions>({
    title: '',
    message: '',
    confirmLabel: 'OK',
    cancelLabel: 'Cancel',
    destructive: false
  });
  const [resolvePromise, setResolvePromise] = useState<((value: ConfirmDialogChoice) => void) | null>(null);

  const choose = useCallback((opts: ConfirmDialogOptions): Promise<ConfirmDialogChoice> => {
    setOptions({
      confirmLabel: 'OK',
      cancelLabel: 'Cancel',
      destructive: false,
      ...opts
    });
    setIsOpen(true);

    return new Promise<ConfirmDialogChoice>((resolve) => {
      setResolvePromise(() => resolve);
    });
  }, []);

  const confirm = useCallback(async (opts: ConfirmDialogOptions): Promise<boolean> => {
    return (await choose({ ...opts, alternateLabel: undefined })) === 'confirm';
  }, [choose]);

  const settle = useCallback((choice: ConfirmDialogChoice) => {
    setIsOpen(false);
    if (resolvePromise) {
      resolvePromise(choice);
      setResolvePromise(null);
    }
  }, [resolvePromise]);

  const handleConfirm = useCallback(() => settle('confirm'), [settle]);
  const handleAlternate = useCallback(() => settle('alternate'), [settle]);
  const handleCancel = useCallback(() => settle('cancel'), [settle]);

  return {
    isOpen,
    options,
    confirm,
    choose,
    handleConfirm,
    handleAlternate,
    handleCancel
  };
}
