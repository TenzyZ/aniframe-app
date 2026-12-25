/** Shows the artist that their AI agent is exporting, and lets them stop it. */
import { useI18n } from '../i18n';
import { useAgentExportStore, type RunningAgentExport } from '../services/mcp/agentExport';

export function AgentExportProgress({ done, total, cancel }: RunningAgentExport) {
  const { t } = useI18n();
  return (
    <div
      data-testid="agent-export-notice"
      className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 bg-ui-floating border border-ui-default text-ui-primary pl-3.5 pr-2 py-1.5 rounded-ui-lg shadow-ui-floating flex items-center gap-3 text-xs"
    >
      <span role="status" className="font-medium">
        {t('Your AI agent is exporting an animation')}
      </span>
      <span className="tabular-nums text-ui-muted">{done} / {total}</span>
      <button
        type="button"
        onClick={() => void cancel()}
        className="min-h-7 px-2.5 rounded-ui-sm border border-ui-accent-border text-ui-accent hover:bg-ui-control-hover cursor-pointer"
      >
        {t('Cancel export')}
      </button>
    </div>
  );
}

export function AgentExportNotice() {
  const running = useAgentExportStore((s) => s.running);
  return running ? <AgentExportProgress {...running} /> : null;
}
