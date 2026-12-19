import { ArchiveRestore, Cloud, Crown, Download, ExternalLink, FileText, HardDriveDownload, LogOut, Mic, Moon, RefreshCw, Sun, Trash2, Undo2 } from 'lucide-react';
import { confirmDialog } from '../components/Dialog.tsx';
import { formatSize, setAutoLikes, useAutoLikes, useOfflineVersion } from '../ui/offline.ts';
import { setAutoOwn, useAutoOwn } from '../ui/ownOffline.ts';
import { openPlus } from '../ui/plus.ts';
import { Fragment, useEffect, useState } from 'react';
import { Segmented } from '../components/Wave.tsx';
import { LANGS, setLang, useLang, useT } from '../i18n.ts';
import { canAnalyzeAudio } from '../player/eq.ts';
import { offline, recsFeedback, setCrossfade, setNormalize, stats, usePlayer, setAutoContinue, setAutomix } from '../player/player.ts';
import { SMART_EVERY, setSmartEvery, useSmartEvery } from '../recs/smartShuffle.ts';
import type { SpaceRules } from '../player/offline.ts';
import { logout, navigate, toast, undislike, useApp } from '../store.ts';
import { setMotion, setPulse, useMotion, usePulse } from '../ui/motion.ts';
import { setTheme, useTheme } from '../ui/theme.ts';
import { isIos } from '../ui/platform.ts';
import { setPhoneSound, usePhoneSound } from '../player/phoneSound.ts';
import { pushPresence } from '../player/shell.ts';
import { setPrivacy, usePrivacy } from '../player/privacy.ts';
import { readCount, setCountOff, useUsers } from '../ui/userCount.ts';
import { setAiPrefs, useAi } from '../recs/ai.ts';
import { MAX_SEE_THROUGH, setSeeThrough, useSeeThrough } from '../ui/seeThrough.ts';
import { checkIosUpdate, installIosUpdate, installUpdateShortcut, setAutoUpdate, setUpdateViaShortcut, UPDATE_SHORTCUT, useAutoUpdate } from '../ui/iosUpdate.ts';
import { useUpdate } from '../ui/update.ts';
import { addVoiceShortcut, VOICE_SHORTCUTS } from '../ui/voice.ts';
import { cx } from '../ui/util.ts';
import { accelerator, showAccelerator } from '../ui/hotkeys.ts';
import type { HotkeyAction } from '../api/transport.ts';
import { ANIM_EFFECTS, setAnimEffect, setAnimEnabled, useAnim } from '../ui/anim.ts';
import { artistNames } from '../api/yandex.ts';
import { api } from '../api/client.ts';
import type { Track } from '../api/types.ts';
import { connectDisk, disconnectDisk, syncNow, useSync } from '../sync/index.ts';
import { SharePanel } from '../components/SharePanel.tsx';

export function SettingsView() {
  const account = useApp((s) => s.account);
  const normalize = usePlayer((s) => s.normalize);
  const crossfade = usePlayer((s) => s.crossfade);
  const autoContinue = usePlayer((s) => s.autoContinue);
  const automix = usePlayer((s) => s.automix);
  const smartEvery = useSmartEvery((s) => s.every);
  const lang = useLang((s) => s.lang);
  const theme = useTheme();
  const motion = useMotion((s) => s.enabled);
  const pulse = usePulse((s) => s.enabled);
  const seeThrough = useSeeThrough((s) => s[theme]);
  const summary = stats.summary(30);
  const [closeToTray, setCloseToTrayState] = useState(() => window.wave?.shellPrefs?.().closeToTray ?? false);
  const [autostart, setAutostartState] = useState(() => window.wave?.shellPrefs?.().autostart ?? false);
  const [discordOn, setDiscordState] = useState(() => window.wave?.shellPrefs?.().discord ?? true);
  const t = useT();
  const s = t.settings;
  return (
    <div className="page narrow">
      <h1 className="page-title">{t.nav.settings}</h1>

      <div className="panel glass">
        <h3>{s.appearance}</h3>
        <div className="settings-row theme-row">
          <span>{s.theme}</span>
          <div className="segmented theme-picker" role="group" aria-label={s.theme} onKeyDown={(e) => {
            if (e.code === 'Space') e.stopPropagation();
          }}>
            <button type="button" className={cx(theme === 'oni' && 'active')} aria-pressed={theme === 'oni'} onClick={() => setTheme('oni')} data-testid="theme-oni">
              <Moon size={16} aria-hidden /> Oni
            </button>
            <button type="button" className={cx(theme === 'akane' && 'active')} aria-pressed={theme === 'akane'} onClick={() => setTheme('akane')} data-testid="theme-akane">
              <Sun size={16} aria-hidden /> {s.akane}
            </button>
          </div>
        </div>
        <label className="toggle-row">
          <div>
            <div>{s.liveCovers}</div>
            <div className="hint">{theme === 'akane' ? s.liveCoversAkane : s.liveCoversHint}</div>
          </div>
          <input type="checkbox" className="switch" checked={motion} onChange={(e) => setMotion(e.target.checked)} data-testid="live-covers" />
        </label>
        {(canAnalyzeAudio() || isIos) && (
          <label className="toggle-row">
            <div>
              <div>{s.pulse}</div>
              <div className="hint">{theme === 'akane' ? s.pulseAkane : s.pulseHint}</div>
            </div>
            <input type="checkbox" className="switch" checked={pulse} onChange={(e) => setPulse(e.target.checked)} data-testid="pulse" />
          </label>
        )}
        {window.wave?.platform === 'electron' && (
          <div className="slider-row">
            <div className="slider-head">
              <span>{s.seeThrough}</span>
              <span className="slider-value">{Math.round(seeThrough * 100)}%</span>
            </div>
            <input
              type="range"
              className="range"
              min={0}
              aria-label={s.seeThrough}
              aria-valuetext={`${Math.round(seeThrough * 100)}%`}
              max={MAX_SEE_THROUGH * 100}
              step={5}
              value={seeThrough * 100}
              style={{ '--p': `${(seeThrough / MAX_SEE_THROUGH) * 100}%` } as React.CSSProperties}
              onChange={(e) => setSeeThrough(theme, Number(e.target.value) / 100)}
              data-testid="see-through"
            />
            <div className="hint">{s.seeThroughHint}</div>
          </div>
        )}
      </div>

      <div className="panel glass">
        <h3>{s.account}</h3>
        <div className="settings-row">
          <div>
            <div>{account?.displayName}</div>
            <div className="hint">{account?.login}</div>
          </div>
          <button className="btn ghost" onClick={logout}>
            <LogOut size={16} /> {s.logout}
          </button>
        </div>
        <div className="settings-row">
          <div>
            <div>{s.plus}</div>
            <div className={account?.hasPlus ? 'hint' : 'hint plus-none'}>
              {!account?.hasPlus ? s.noPlus : account.plusUntil ? s.plusUntil(new Date(account.plusUntil), Boolean(account.plusRenews)) : s.plusActive}
            </div>
          </div>
          <button className={account?.hasPlus ? 'btn ghost' : 'btn primary'} onClick={openPlus}>
            <Crown size={16} /> {account?.hasPlus ? s.plusManage : s.plusRenew}
          </button>
        </div>
      </div>

      <SyncPanel />

      <div className="panel glass">
        <h3>{s.language}</h3>
        <div className="settings-row">
          <div className="hint">{s.languageHint}</div>
          <Segmented options={LANGS} value={lang} onChange={setLang} />
        </div>
      </div>

      <AnimationsPanel />

      <div className="panel glass">
        <h3>{s.playback}</h3>
        <label className="toggle-row">
          <div>
            <div>{s.normalize}</div>
            <div className="hint">{s.normalizeHint}</div>
          </div>
          <input type="checkbox" className="switch" checked={normalize} onChange={(e) => setNormalize(e.target.checked)} />
        </label>
        <label className="toggle-row">
          <div>
            <div>{s.autoContinue}</div>
            <div className="hint">{s.autoContinueHint}</div>
          </div>
          <input type="checkbox" className="switch" checked={autoContinue} onChange={(e) => setAutoContinue(e.target.checked)} data-testid="auto-continue" />
        </label>
        <div className="slider-row">
          <div className="slider-head">
            <span>{s.crossfade}</span>
            <span className="slider-value">{crossfade ? s.crossfadeValue(crossfade) : t.common.off}</span>
          </div>
          <input
            type="range"
            className="range"
            min={0}
            max={12}
            step={1}
            value={crossfade}
            style={{ '--p': `${(crossfade / 12) * 100}%` } as React.CSSProperties}
            onChange={(e) => setCrossfade(Number(e.target.value))}
            data-testid="crossfade"
          />
          <div className="hint">{s.crossfadeHint}</div>
        </div>
        {crossfade > 0 && (
          <label className="toggle-row">
            <div>
              <div>{s.automix}</div>
              <div className="hint">{isIos ? s.automixHintIos : s.automixHint}</div>
            </div>
            <input type="checkbox" className="switch" checked={automix} onChange={(e) => setAutomix(e.target.checked)} data-testid="automix" />
          </label>
        )}
        <div className="slider-row">
          <div className="slider-head">
            <span>{s.smartEvery}</span>
            <span className="slider-value">{s.smartEveryValue(smartEvery)}</span>
          </div>
          <input
            type="range"
            className="range"
            min={SMART_EVERY.min}
            max={SMART_EVERY.max}
            step={1}
            value={smartEvery}
            style={{ '--p': `${((smartEvery - SMART_EVERY.min) / (SMART_EVERY.max - SMART_EVERY.min)) * 100}%` } as React.CSSProperties}
            onChange={(e) => setSmartEvery(Number(e.target.value))}
            data-testid="smart-every"
          />
          <div className="hint">{s.smartEveryHint}</div>
        </div>
        {isIos && <PhoneSound />}
      </div>

      <PrivateListening />

      <AiMusic />

      {window.wave?.setCloseToTray && (
        <div className="panel glass">
          <h3>{s.window}</h3>
          <label className="toggle-row">
            <div>
              <div>{s.closeToTray}</div>
              <div className="hint">{s.closeToTrayHint}</div>
            </div>
            <input
              type="checkbox"
              className="switch"
              checked={closeToTray}
              onChange={(e) => {
                window.wave?.setCloseToTray?.(e.target.checked);
                setCloseToTrayState(e.target.checked);
              }}
              data-testid="close-to-tray"
            />
          </label>
          {window.wave?.setAutostart && (
            <label className="toggle-row">
              <div>
                <div>{s.autostart}</div>
                <div className="hint">{s.autostartHint}</div>
              </div>
              <input
                type="checkbox"
                className="switch"
                checked={autostart}
                onChange={(e) => {
                  window.wave?.setAutostart?.(e.target.checked);
                  setAutostartState(e.target.checked);
                }}
                data-testid="autostart"
              />
            </label>
          )}
          {window.wave?.setDiscord && (
            <label className="toggle-row">
              <div>
                <div>{s.discord}</div>
                <div className="hint">{s.discordHint}</div>
              </div>
              <input
                type="checkbox"
                className="switch"
                checked={discordOn}
                onChange={(e) => {
                  window.wave?.setDiscord?.(e.target.checked);
                  setDiscordState(e.target.checked);
                  if (e.target.checked) pushPresence(true);
                }}
                data-testid="discord"
              />
            </label>
          )}
        </div>
      )}

      <div className="panel glass">
        <h3>{t.stats.title}</h3>
        <div className="hint stats-hint">{t.stats.hint}</div>
        {summary.length ? (
          <table className="stats-table" data-testid="stats">
            <thead>
              <tr>
                <th>{t.stats.source}</th>
                <th>{t.stats.plays}</th>
                <th>{t.stats.finished}</th>
                <th>{t.stats.skipped}</th>
              </tr>
            </thead>
            <tbody>
              {summary.map((row) => (
                <tr key={row.origin}>
                  <td>{t.stats.origins[row.origin]}</td>
                  <td>{row.plays}</td>
                  <td>
                    <span className="stats-bar" style={{ '--v': `${row.finished * 100}%` } as React.CSSProperties} />
                    {Math.round(row.finished * 100)}%
                  </td>
                  <td>{Math.round(row.skipped * 100)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="hint">{t.stats.empty}</div>
        )}
        <MixFeedback />
        <Disliked />
      </div>

      {isIos && (
        <div className="panel glass" data-testid="voice-panel">
          <h3>{s.voice}</h3>
          <div className="hint">{s.voiceHint}</div>
          <div className="update-actions voice-actions">
            {VOICE_SHORTCUTS.map((v) => (
              <button key={v.link} className="btn ghost" onClick={() => addVoiceShortcut(v.link)} data-testid="voice-shortcut">
                <Mic size={16} /> {s.voiceAdd(v.phrase)}
              </button>
            ))}
          </div>
        </div>
      )}

      {offline && <DownloadsPanel />}

      {/* A phone has no keyboard shortcuts to show. */}
      {!isIos && (
        <div className="panel glass">
          <h3>{s.shortcuts}</h3>
          <div className="keys">
            <kbd>{s.keySpace}</kbd> <span>{s.playPause}</span>
            <kbd>Ctrl + →</kbd> <span>{s.nextTrack}</span>
            <kbd>Ctrl + ←</kbd> <span>{s.prevTrack}</span>
            <kbd>Ctrl + ↑ / ↓</kbd> <span>{s.volume}</span>
            <kbd>Ctrl + L</kbd> <span>{s.like}</span>
            <kbd>Ctrl + F</kbd> <span>{s.search}</span>
            <kbd>Esc</kbd> <span>{s.collapse}</span>
            <kbd>Alt + ← / →</kbd> <span>{s.backForward}</span>
            <kbd>{s.mouseButtons}</kbd> <span>{s.backForward}</span>
          </div>
          {window.wave?.hotkeys && <GlobalHotkeys />}
        </div>
      )}

      <div className="panel glass">
        <h3>{s.about}</h3>
        <div className="settings-row">
          <div>
            <div>{s.version(__APP_VERSION__)}</div>
            <div className="hint">{s.logHint}</div>
          </div>
          {window.wave?.openLogs && (
            <button className="btn ghost" onClick={() => window.wave?.openLogs?.()}>
              <FileText size={16} /> {t.errors.openLog}
            </button>
          )}
        </div>
        <UsersRow />
        <UpdateRow />
        {isIos && <AutoUpdateRow />}
      </div>

      <p className="hint center">{s.disclaimer}</p>
    </div>
  );
}

/** "Today in Oni: N": how many devices opened Oni today (ui/userCount.ts), and "Don't count me". */
function UsersRow() {
  const t = useT();
  const s = t.settings;
  const { today, yesterday, off } = useUsers();
  const n = (v: number | null) => (v === null ? '…' : v.toLocaleString(useLang.getState().lang));
  useEffect(() => {
    void readCount();
  }, []);
  return (
    <>
      <div className="settings-row" data-testid="users-row">
        <div>
          <div data-testid="users-count">{s.users(n(today))}</div>
          <div className="hint">
            {yesterday !== null && `${s.usersYesterday(n(yesterday))} · `}
            {s.usersHint}
          </div>
        </div>
      </div>
      <label className="toggle-row">
        <div>
          <div>{s.countMeOff}</div>
          <div className="hint">{s.countMeHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={off} onChange={(e) => setCountOff(e.target.checked)} data-testid="count-me-off" />
      </label>
    </>
  );
}

/** How much the downloads take, a way to them and to free the space. */
/** The room rules' choices (Settings → Downloads): a limit in GB, months unplayed. */
const LIMITS_GB = [0, 2, 5, 10, 20];
const FORGET_MONTHS = [0, 1, 3, 6];
const GB = 1024 * 1024 * 1024;

/** The shared history on Yandex Disk (src/sync). */
function SyncPanel() {
  const t = useT();
  const y = t.sync;
  const lang = useLang((s) => s.lang);
  const { connected, busy, at, devices, expired } = useSync();
  const online = useApp((s) => s.onlineStarted);
  if (!online) return null;
  const disconnect = async () => {
    if (await confirmDialog(y.disconnectTitle, y.disconnectMessage, y.disconnect)) await disconnectDisk();
  };
  if (connected === null) return (
    <div className="panel glass" data-testid="sync-panel">
      <h3>{y.title}</h3>
      <div className="settings-row">
        <div data-testid="sync-status">{t.settings.diskChecking}</div>
        <button className="btn ghost" onClick={disconnect} data-testid="sync-disconnect">{y.disconnect}</button>
      </div>
    </div>
  );
  const when = (ms: number) => new Date(ms).toLocaleString(lang, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const status = !connected ? (expired ? y.expired : y.off) : busy ? y.busy : at ? y.on(when(at)) : y.connected;
  return (
    <div className="panel glass" data-testid="sync-panel">
      <h3>{y.title}</h3>
      <div className="settings-row">
        <div>
          <div data-testid="sync-status">{status}</div>
          {connected && (
            <div className="hint" data-testid="sync-devices">
              {devices.length ? y.devices(devices.map((d) => y.device(d.device.platform, when(d.at))).join(', ')) : y.noDevices}
            </div>
          )}
          <div className="hint">{y.hint}</div>
        </div>
        <div className="update-actions">
          {connected ? (
            <>
              <button className="btn ghost" onClick={() => syncNow()} disabled={busy} data-testid="sync-now">
                <RefreshCw size={16} className={cx(busy && 'spin')} /> {y.now}
              </button>
              <button
                className="btn ghost"
                onClick={disconnect}
                data-testid="sync-disconnect"
              >
                <LogOut size={16} /> {y.disconnect}
              </button>
            </>
          ) : (
            <button className="btn primary" onClick={async () => (await connectDisk()) === false && toast(y.failed)} data-testid="sync-connect">
              <Cloud size={16} /> {y.connect}
            </button>
          )}
        </div>
      </div>
      {connected && (
        <div className="settings-row">
          <div>
            <div>{t.backup.open}</div>
            <div className="hint">{t.backup.openHint}</div>
          </div>
          <button className="btn ghost" onClick={() => navigate({ name: 'backup' })} data-testid="backup-open">
            <ArchiveRestore size={16} /> {t.backup.open}
          </button>
        </div>
      )}
      <SharePanel connected={Boolean(connected)} />
    </div>
  );
}

function DownloadsPanel() {
  const t = useT();
  const d = t.downloads;
  useOfflineVersion((v) => v.v);
  const autoLikes = useAutoLikes((s) => s.on);
  const autoOwn = useAutoOwn((s) => s.on);
  const count = offline?.entries().length ?? 0;
  const [rules, setRules] = useState(() => offline?.space() ?? { limit: 0, forgetDays: 0 });
  const used = offline?.totalSize() ?? 0;
  // New rules: what they would remove is asked first, then they apply.
  const apply = async (next: SpaceRules) => {
    if (!offline) return;
    const out = offline.plan(next);
    if (out.length && !(await confirmDialog(d.trimTitle, d.trimMessage(t.count.tracks(out.length), formatSize(out.reduce((n, e) => n + e.size, 0))), d.trimOk))) return;
    await offline.setSpace(next);
    setRules(next);
  };
  return (
    <div className="panel glass">
      <h3>{t.nav.downloads}</h3>
      <div className="settings-row" data-testid="downloads-settings">
        <div>
          <div data-testid="downloads-used">
            {count ? `${t.count.tracks(count)} · ${rules.limit ? d.used(formatSize(used), formatSize(rules.limit)) : formatSize(used)}` : d.none}
          </div>
          {rules.limit > 0 && (
            <div className="space-bar" data-testid="space-bar">
              <i style={{ width: `${Math.min(100, (used / rules.limit) * 100)}%` }} />
            </div>
          )}
          <div className="hint">{d.settingsHint}</div>
        </div>
        <div className="update-actions">
          <button className="btn ghost" onClick={() => navigate({ name: 'library', tab: 'downloads' })}>
            <HardDriveDownload size={16} /> {d.open}
          </button>
          {count > 0 && (
            <button
              className="btn ghost"
              onClick={async () => {
                if (await confirmDialog(d.removeAllTitle, d.removeAllMessage(t.count.tracks(count)), d.removeAll)) await offline?.removeAll();
              }}
              data-testid="downloads-remove-all"
            >
              <Trash2 size={16} /> {d.removeAll}
            </button>
          )}
        </div>
      </div>
      <div className="settings-row space-row" data-testid="space-limit">
        <div>{d.limit}</div>
        <Segmented
          options={LIMITS_GB.map((n) => [String(n), n ? `${n} ${d.gb}` : d.off] as [string, string])}
          value={String(Math.round(rules.limit / GB))}
          onChange={(v) => apply({ ...rules, limit: Number(v) * GB })}
        />
      </div>
      <div className="settings-row space-row" data-testid="space-forget">
        <div>{d.forget}</div>
        <Segmented
          options={FORGET_MONTHS.map((n) => [String(n), n ? d.months(n) : d.off] as [string, string])}
          value={String(Math.round(rules.forgetDays / 30))}
          onChange={(v) => apply({ ...rules, forgetDays: Number(v) * 30 })}
        />
      </div>
      <div className="hint space-hint">{d.spaceHint}</div>
      <label className="toggle-row">
        <div>
          <div>{d.autoLikes}</div>
          <div className="hint">{d.autoLikesHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={autoLikes} onChange={(e) => setAutoLikes(e.target.checked)} data-testid="auto-likes" />
      </label>
      {/* The iPhone has its own switch (over Wi-Fi); the desktop's comes with new likes. */}
      {isIos && (
        <label className="toggle-row">
          <div>
            <div>{d.autoOwn}</div>
            <div className="hint">{d.autoOwnHint}</div>
          </div>
          <input type="checkbox" className="switch" checked={autoOwn} onChange={(e) => setAutoOwn(e.target.checked)} data-testid="auto-own" />
        </label>
      )}
    </div>
  );
}

/** Settings → Animations: all of them at once, and each on its own (src/ui/anim.ts). */
function AnimationsPanel() {
  const s = useT().settings;
  const { enabled, effects } = useAnim();
  return (
    <div className="panel glass" data-testid="animations">
      <h3>{s.animations}</h3>
      <label className="toggle-row">
        <div>
          <div>{s.animationsAll}</div>
          <div className="hint">{s.animationsHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={enabled} onChange={(e) => setAnimEnabled(e.target.checked)} data-testid="anim-all" />
      </label>
      {enabled &&
        ANIM_EFFECTS.map((effect) => (
          <label className="toggle-row" key={effect}>
            <div>
              <div>{s.effects[effect][0]}</div>
              <div className="hint">{s.effects[effect][1]}</div>
            </div>
            <input type="checkbox" className="switch" checked={effects[effect]} onChange={(e) => setAnimEffect(effect, e.target.checked)} data-testid={`anim-${effect}`} />
          </label>
        ))}
    </div>
  );
}

/** "Skipped": the hidden and the left out, each to bring back, and demoted artists; or all at once. */
function MixFeedback() {
  const t = useT().stats;
  const lang = useLang((s) => s.lang);
  const [, refresh] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    return recsFeedback.subscribe(() => refresh((n) => n + 1));
  }, []);
  const now = Date.now();
  const list = recsFeedback.skippedList(now);
  // Hidden before the list kept their names: counted, not listed.
  const older = recsFeedback.hiddenCount(now) - list.length;
  const demoted = recsFeedback.demotedList(now);
  const artists = demoted.map((a) => a.name);
  if (!list.length && !older && !artists.length) return null;
  const names = artists.length > 3 ? t.andCount(artists.slice(0, 3).join(', '), artists.length - 3) : artists.join(', ');
  const date = (ms: number) => new Date(ms).toLocaleDateString(lang, { day: 'numeric', month: 'short' });
  return (
    <div className="mix-feedback" data-testid="mix-feedback">
      <div className="settings-row">
        <div className="hint">
          {list.length > 0 && (
            <div>
              {t.skippedList}: {list.length}
            </div>
          )}
          {older > 0 && <div>{t.hiddenTracks(older)}</div>}
          {artists.length > 0 && <div>{t.demoted(names)}</div>}
        </div>
        <div className="update-actions">
          {/* The artists too: with no track skipped the phone showed only "… and 16 more", nothing to open (the user, 25.10.2026). */}
          {(list.length > 0 || demoted.length > 0) && (
            <button className="btn ghost" onClick={() => setOpen((o) => !o)} data-testid="skipped-toggle">
              {open ? t.hideList : t.showList}
            </button>
          )}
          <button className="btn ghost" onClick={() => recsFeedback.reset()} data-testid="mix-feedback-reset">
            <Undo2 size={16} /> {t.bringBack}
          </button>
        </div>
      </div>
      {open && (
        <div className="skipped-list" data-testid="skipped-list">
          {demoted.length > 0 && <div className="hint">{t.demotedHint}</div>}
          {demoted.map((a) => (
            <div className="skipped-row" key={`artist-${a.id}`} data-testid="demoted-row">
              <div className="skipped-name">
                <div className="skipped-title">{a.name}</div>
                <div className="hint">{t.until(date(a.until))}</div>
              </div>
              <button className="btn ghost small" onClick={() => recsFeedback.liftArtist(a.id)} data-testid="demoted-back">
                <Undo2 size={14} /> {t.back}
              </button>
            </div>
          ))}
          {list.length > 0 && <div className="hint">{t.skippedHint}</div>}
          {list.map(({ track, manual, until }) => (
            <div className="skipped-row" key={track.id} data-testid="skipped-row">
              <div className="skipped-name">
                <div className="skipped-title">{track.title}</div>
                <div className="hint">
                  {artistNames(track)} · {manual ? t.byHand : t.until(date(until ?? now))}
                </div>
              </div>
              <button className="btn ghost small" onClick={() => recsFeedback.bringBack(track.id)} data-testid="skipped-back">
                <Undo2 size={14} /> {t.back}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** "Don't recommend": the tracks marked so, each to bring back (the user, 27.10.2026: one pressed by
 * mistake could not be). Yandex keeps the marks; the tracks are asked for when the list opens. */
function Disliked() {
  const t = useT().stats;
  const ids = useApp((s) => s.disliked);
  const [open, setOpen] = useState(false);
  const [tracks, setTracks] = useState<Track[] | null>(null);
  useEffect(() => {
    if (!open || tracks) return;
    // the newest marks are last in Yandex's list
    void api.tracks([...ids].slice(-100).reverse()).then(setTracks, () => setTracks([]));
  }, [open, tracks, ids]);
  if (!ids.size) return null;
  const shown = (tracks ?? []).filter((x) => ids.has(String(x.id)));
  return (
    <div className="mix-feedback" data-testid="disliked">
      <div className="settings-row">
        <div className="hint">{t.dislikedList(ids.size)}</div>
        <div className="update-actions">
          <button className="btn ghost" onClick={() => setOpen((o) => !o)} data-testid="disliked-toggle">
            {open ? t.hideList : t.showList}
          </button>
        </div>
      </div>
      {open && (
        <div className="skipped-list" data-testid="disliked-list">
          <div className="hint">{t.dislikedHint}</div>
          {!tracks && <div className="hint">…</div>}
          {shown.map((track) => (
            <div className="skipped-row" key={track.id} data-testid="disliked-row">
              <div className="skipped-name">
                <div className="skipped-title">{track.title}</div>
                <div className="hint">{artistNames(track)}</div>
              </div>
              <button className="btn ghost small" onClick={() => void undislike(track)} data-testid="disliked-back">
                <Undo2 size={14} /> {t.back}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function UpdateRow() {
  const update = useUpdate();
  const u = useT().update;
  const wave = window.wave;
  if (update.status === 'off') return null;
  const text = {
    portable: u.portable,
    idle: u.idle,
    checking: u.checking,
    latest: u.latest,
    downloading: u.downloading(update.version ?? '', update.percent ?? 0),
    ready: isIos ? u.iosReady(update.version ?? '') : u.ready(update.version ?? ''),
    error: u.error(update.error ?? ''),
  }[update.status];
  return (
    <div className="settings-row update-row" data-testid="update" data-status={update.status}>
      <div className={cx('hint', update.status === 'ready' && 'update-ready')}>{text}</div>
      <div className="update-actions">
        {!isIos && (
          <button className="btn ghost" onClick={() => wave?.openReleases?.()}>
            <ExternalLink size={16} /> {u.releases}
          </button>
        )}
        {update.status === 'ready' ? (
          <button className="btn primary" onClick={() => (isIos ? installIosUpdate() : wave?.installUpdate?.())} data-testid="update-install">
            <Download size={16} /> {isIos ? u.iosInstall : u.install}
          </button>
        ) : (
          update.status !== 'portable' && (
            <button className="btn ghost" disabled={update.status === 'checking' || update.status === 'downloading'} onClick={() => (isIos ? checkIosUpdate() : wave?.checkUpdate?.())} data-testid="update-check">
              <RefreshCw size={16} /> {u.check}
            </button>
          )
        )}
      </div>
    </div>
  );
}

/** The iPhone's volume slider on Now Playing (the phone's own volume, src/player/volume.ts). */
const HOTKEY_ACTIONS: HotkeyAction[] = ['toggle', 'next', 'prev', 'volumeUp', 'volumeDown', 'like'];

/** Keys that work while Oni is in the background (electron/hotkeys.cjs): on/off, and each one changed by pressing a new one. */
function GlobalHotkeys() {
  const s = useT().settings;
  const [state, setState] = useState(() => window.wave!.hotkeys!());
  /** The action waiting for its new key. */
  const [recording, setRecording] = useState<HotkeyAction | null>(null);
  const change = (next: { enabled?: boolean; keys?: Partial<Record<HotkeyAction, string>> }) => window.wave?.setHotkeys?.(next).then(setState);

  useEffect(() => {
    if (!recording) return;
    window.wave?.pauseHotkeys?.(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') return setRecording(null);
      if ((e.code === 'Backspace' || e.code === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey) {
        setRecording(null);
        return void change({ keys: { [recording]: '' } });
      }
      const key = accelerator(e);
      if (!key) return;
      // One key — one action: the one that had it gives it up.
      const keys: Partial<Record<HotkeyAction, string>> = { [recording]: key };
      for (const a of HOTKEY_ACTIONS) if (a !== recording && state.keys[a] === key) keys[a] = '';
      setRecording(null);
      change({ keys });
    };
    // Capture: before the window's own shortcuts (Space would play or pause).
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.wave?.pauseHotkeys?.(false);
    };
  }, [recording, state.keys]);

  const names: Record<HotkeyAction, string> = {
    toggle: s.playPause,
    next: s.nextTrack,
    prev: s.prevTrack,
    volumeUp: s.volumeUp,
    volumeDown: s.volumeDown,
    like: s.like,
  };
  const changed = HOTKEY_ACTIONS.some((a) => state.keys[a] !== state.defaults[a]);
  return (
    <div className="global-hotkeys" data-testid="global-hotkeys">
      <label className="toggle-row">
        <div>
          <div>{s.globalKeys}</div>
          <div className="hint">{s.globalKeysHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={state.enabled} onChange={(e) => change({ enabled: e.target.checked })} data-testid="global-hotkeys-on" />
      </label>
      {state.enabled && (
        <div className="keys">
          {HOTKEY_ACTIONS.map((a) => (
            <Fragment key={a}>
              <button
                className={cx('kbd-button', recording === a && 'recording', state.busy.includes(a) && 'busy')}
                onClick={() => setRecording(recording === a ? null : a)}
                data-testid={`hotkey-${a}`}
              >
                <kbd>{recording === a ? s.pressKeys : state.keys[a] ? showAccelerator(state.keys[a]) : s.noKey}</kbd>
              </button>
              <span>
                {names[a]}
                {state.busy.includes(a) && <span className="hint busy-hint"> · {s.keyBusy}</span>}
              </span>
            </Fragment>
          ))}
        </div>
      )}
      {state.enabled && (
        <div className="settings-row hotkeys-foot">
          <div className="hint">{recording ? s.pressKeysHint : s.changeKeyHint}</div>
          {changed && (
            <button className="btn ghost" onClick={() => change({ keys: state.defaults })} data-testid="hotkeys-reset">
              <Undo2 size={16} /> {s.keysReset}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Private listening (player/privacy.ts): on, and whether Oni's History still takes what plays. */
function PrivateListening() {
  const s = useT().settings;
  const { on, keepHistory } = usePrivacy();
  return (
    <div className="panel glass">
      <h3>{s.privacy}</h3>
      <label className="toggle-row">
        <div>
          <div>{s.private}</div>
          <div className="hint">{s.privateHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={on} onChange={(e) => setPrivacy({ on: e.target.checked })} data-testid="private" />
      </label>
      {on && (
        <label className="toggle-row">
          <div>
            <div>{s.privateHistory}</div>
            <div className="hint">{s.privateHistoryHint}</div>
          </div>
          <input type="checkbox" className="switch" checked={keepHistory} onChange={(e) => setPrivacy({ keepHistory: e.target.checked })} data-testid="private-history" />
        </label>
      )}
    </div>
  );
}

/** AI-made music (recs/ai.ts): the mark, and leaving it out of My Wave and radios. */
function AiMusic() {
  const s = useT().settings;
  const { mark, skip } = useAi();
  return (
    <div className="panel glass">
      <h3>{s.aiTitle}</h3>
      <label className="toggle-row">
        <div>
          <div>{s.aiMark}</div>
          <div className="hint">{s.aiMarkHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={mark} onChange={(e) => setAiPrefs({ mark: e.target.checked })} data-testid="ai-mark" />
      </label>
      <label className="toggle-row">
        <div>
          <div>{s.aiSkip}</div>
          <div className="hint">{s.aiSkipHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={skip} onChange={(e) => setAiPrefs({ skip: e.target.checked })} data-testid="ai-skip" />
      </label>
    </div>
  );
}

function PhoneSound() {
  const t = useT();
  const s = t.settings;
  const volumeSlider = usePhoneSound((p) => p.volumeSlider);
  return (
    <label className="toggle-row">
      <div>
        <div>{s.volumeSlider}</div>
        <div className="hint">{s.volumeSliderHint}</div>
      </div>
      <input type="checkbox" className="switch" checked={volumeSlider} onChange={(e) => setPhoneSound({ volumeSlider: e.target.checked })} data-testid="volume-slider" />
    </label>
  );
}

/** The iPhone's auto-update and the shortcut it may go through (src/ui/iosUpdate.ts). */
function AutoUpdateRow() {
  const u = useT().update;
  const { on, shortcut } = useAutoUpdate();
  return (
    <>
      <label className="toggle-row">
        <div>
          <div>{u.iosAuto}</div>
          <div className="hint">{u.iosAutoHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={on} onChange={(e) => setAutoUpdate(e.target.checked)} data-testid="auto-update" />
      </label>
      <label className="toggle-row">
        <div>
          <div>{u.iosShortcut(UPDATE_SHORTCUT)}</div>
          <div className="hint">{u.iosShortcutHint}</div>
        </div>
        <input type="checkbox" className="switch" checked={shortcut} onChange={(e) => setUpdateViaShortcut(e.target.checked)} data-testid="update-shortcut" />
      </label>
      {shortcut && (
        <button className="btn ghost" onClick={installUpdateShortcut} data-testid="update-shortcut-install">
          <Download size={16} /> {u.iosShortcutInstall}
        </button>
      )}
    </>
  );
}
