import { RefreshCw } from 'lucide-react';
import { useT } from '../i18n.ts';
import { setSharing, shareUploads, useShare, type ShareState } from '../share/owner.ts';
import { cx } from '../ui/util.ts';

function shareStatus(connected: boolean, state: ShareState, s: ReturnType<typeof useT>['shared']) {
  if (!connected) return s.needsDisk;
  if (!state.on) {
    if (state.busy) return s.revoking;
    return state.error ? s.revokeFailed(state.error) : '';
  }
  if (state.busy) return s.syncing(state.done, state.total);
  if (state.error) return s.failed(state.error);
  return state.at ? s.status(state.tracks, state.playlists) : '';
}

/** The Disk switch shows outstanding revocation even when sharing is already off. */
export function SharePanel({ connected }: { connected: boolean }) {
  const s = useT().shared;
  const state = useShare();
  const { on, busy, error } = state;
  return (
    <div className="settings-row" data-testid="share-panel">
      <label className="toggle-row">
        <div>
          <div>{s.setting}</div>
          <div className="hint">{s.settingHint}</div>
          {(on || busy || error) && (
            <div className="hint" data-testid="share-status" aria-live="polite">
              {shareStatus(connected, state, s)}
            </div>
          )}
        </div>
        <input type="checkbox" className="switch" checked={on} disabled={!connected} onChange={(e) => setSharing(e.target.checked)} data-testid="share-toggle" />
      </label>
      {(on || error) && connected && (
        <button className="btn ghost small" onClick={() => void shareUploads()} disabled={busy}>
          <RefreshCw size={14} className={cx(busy && 'spin')} /> {s.refresh}
        </button>
      )}
    </div>
  );
}
