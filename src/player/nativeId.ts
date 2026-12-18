// The same id travels through URLSession.taskDescription, the temporary
// folders and AVAudioEngine's cache. An old task may finish after a sign-in.
import { belongsToProfile, filePrefix } from '../api/profile.ts';

export function nativeId(id: string) {
  if (!id || id === '.' || id === '..' || /[\\/]/.test(id) || !belongsToProfile(id, '')) throw new Error('Invalid track id');
  return filePrefix + id;
}

export function localId(name: string) {
  if (!belongsToProfile(name)) return null;
  const id = name.slice(filePrefix.length);
  return id && belongsToProfile(id, '') && id !== '.' && id !== '..' && !/[\\/]/.test(id) ? id : null;
}
