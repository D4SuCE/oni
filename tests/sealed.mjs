// Validate the full AES-GCM envelope independently of OfflineLibrary.open(). A short
// media signature can occur anywhere in random ciphertext, including in the nonce.
import { createDecipheriv } from 'node:crypto';

export function openSealed(file, key) {
  if (file.byteLength <= 12 + 16) throw new Error('Empty or incomplete encrypted download');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), file.subarray(0, 12));
  decipher.setAuthTag(file.subarray(-16));
  return Buffer.concat([decipher.update(file.subarray(12, -16)), decipher.final()]);
}
