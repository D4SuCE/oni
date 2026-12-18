// Imported only by Vite mode e2e. No test hooks in desktop builds or the IPA.
import { shareUpload } from './ui/share.ts';
import { api, storage, transport } from './api/client.ts';
import { trackMenu } from './components/TrackList.tsx';
import { addToMine } from './share/mine.ts';
import { eqOutputLevel, levelLift } from './player/eq.ts';
import { pulseLevel } from './player/pulse.ts';
import { cleanupTestDisk, deviceSync, disk, syncNow, useSync } from './sync/index.ts';
import { disconnect, elsewhereSync, leave, listen, look, publish, useElsewhere } from './sync/elsewhere.ts';
import { inviteLink, joinRoom, leaveTogether, startTogether, togetherProbe, useTogether } from './together/index.ts';
import { knownOf } from './player/mixing.ts';
import { audio, automixLast, current, enqueue, offline, playLog, playNext, recentPlays, recsFeedback, playTracks, removeAt, setRate, setSleep, setVolume, stats, toggleShuffle, usePlayer } from './player/player.ts';
import { setPrivacy } from './player/privacy.ts';
import { setAiPrefs } from './recs/ai.ts';
import { navigate, toggleLike, useApp } from './store.ts';
import { findMix } from './recs/index.ts';
import { ownToKeep } from './ui/ownOffline.ts';
import { leadingSilence } from './player/silence.ts';
import { downloadShared, keepGoneDownloads } from './ui/offline.ts';
import { readMark, withMark } from './share/mark.ts';
import { keepUploads, restoreLikes, restorePlaylist, snapshot, toDownload } from './backup/backup.ts';
import { round as shareRound, useShare } from './share/owner.ts';
import { asTrack, readShared, sweepLinks, trackByLink } from './share/shared.ts';
import { linkUrl } from './together/disk.ts';

Object.assign(window, {
  __wave: {
    automix: { last: automixLast, known: knownOf },
    backup: { snapshot, restorePlaylist, restoreLikes, keepUploads, keepGoneDownloads, toDownload },
    share: {
      round: shareRound, shareUpload, useShare, downloadShared, asTrack, readMark, withMark, addToMine,
      byLink: (key: string) => trackByLink(linkUrl(key), (r) => transport.request(r)),
      sweepLinks: (root: string) => sweepLinks(disk, root),
      read: (link: string) => readShared(link, (r) => transport.request(r)),
    },
    offline, storage, ownToKeep, silence: { leadingSilence }, usePlayer, useApp, audio, api, navigate,
    recsFeedback, recentPlays, playLog, stats, setPrivacy, setAiPrefs, transport, current, playTracks, setRate, setSleep, setVolume,
    toggleShuffle, enqueue, playNext, removeAt, toggleLike, trackMenu, findMix, eqOutputLevel, levelLift, pulseLevel,
    sync: { cleanupTestDisk, disk, deviceSync, syncNow, useSync, elsewhere: { look, publish, leave, disconnect, listen, useElsewhere, elsewhereSync } },
    together: { startTogether, joinRoom, leaveTogether, inviteLink, useTogether, ...togetherProbe },
  },
});
