import React from 'react';
import { ArrowDownToLine } from 'lucide-react';
import { isTauriEnvironment } from '../hooks/useMultiplayer';
import { updaterService } from '../services/updaterService';
import { useUpdaterStore } from '../stores/useUpdaterStore';
import { useI18n } from '../i18n';

/** Home screen notice for an available update. A skipped or dismissed version still shows here. */
export const UpdateBar: React.FC<{ hasActiveCollabSession: boolean }> = ({ hasActiveCollabSession }) => {
  const { t } = useI18n();
  const status = useUpdaterStore((s) => s.status);
  const availableVersion = useUpdaterStore((s) => s.availableVersion);
  const progressPercent = useUpdaterStore((s) => s.progressPercent);
  const errorMessage = useUpdaterStore((s) => s.errorMessage);

  if (!isTauriEnvironment() || !availableVersion) return null;

  let message: string;
  if (status === 'available') message = t('Aniframe v{version} is ready', { version: availableVersion });
  else if (status === 'downloading') message = t('Downloading update... {percent}%', { percent: progressPercent });
  else if (status === 'ready') message = t('Installing update & restarting...');
  else if (status === 'error') message = t('Update failed: {message}', { message: errorMessage ?? '' });
  else return null;

  return (
    <div
      role="status"
      data-testid="welcome-update-bar"
      className="flex flex-wrap items-center gap-3 rounded-ui-md border border-ui-accent-border bg-ui-panel px-4 py-3"
    >
      <p className="mr-auto min-w-0 break-words text-sm font-bold tabular-nums">{message}</p>
      <button
        type="button"
        data-testid="welcome-update-btn"
        disabled={status === 'downloading' || status === 'ready'}
        onClick={() => void updaterService.startUpdate(hasActiveCollabSession)}
        className="inline-flex items-center gap-2 rounded-ui-md px-4 py-2 text-sm font-bold bg-ui-accent text-ui-accent-contrast hover:bg-ui-accent-hover transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default focus:outline-none focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:ring-offset-1 focus-visible:ring-offset-ui-canvas-matte"
      >
        <ArrowDownToLine className="size-4 shrink-0" />
        {status === 'error' ? t('Try again') : t('Download update')}
      </button>
    </div>
  );
};
