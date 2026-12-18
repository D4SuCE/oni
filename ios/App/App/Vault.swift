import UIKit
import Capacitor
import Security
import WebKit
import MediaPlayer
import AVFoundation
import AudioToolbox
import UserNotifications
import CryptoKit
import ActivityKit
import WidgetKit
import Network
import Accelerate

/// The downloads' key (src/player/offline.ts): AES-256-GCM, and a file is the 12-byte nonce, the
/// ciphertext and the 16-byte tag (CryptoKit's "combined", the page's Web Crypto layout too). The
/// page hands it over; it is kept in the Keychain for launches in the background, when no page runs.
/// Sealing and opening here keeps the audio off the bridge: as base64 text through the page it
/// froze the iPhone's interface on every downloaded track.
enum Vault {
    private static var cached: [String: SymmetricKey] = [:]
    private static let lock = NSLock()

    /// The original profile keeps its old, unprefixed files and Keychain entry.
    /// A background task carries its profile in its id even across app restarts.
    static func prefix(of name: String) -> String {
        guard name.hasPrefix("__oni_"),
              let range = name.range(of: "^__oni_[0-9]+__", options: .regularExpression) else { return "" }
        return String(name[range])
    }

    static func set(base64: String, prefix: String) {
        guard Vault.prefix(of: prefix) == prefix, let data = Data(base64Encoded: base64), data.count == 32 else { return }
        let entry = prefix + "offline-key"
        lock.lock()
        defer { lock.unlock() }
        cached[prefix] = SymmetricKey(data: data)
        if KeychainPlugin.read(key: entry) != base64 { _ = KeychainPlugin.store(key: entry, value: base64) }
    }

    static func key(for prefix: String) -> SymmetricKey? {
        lock.lock()
        defer { lock.unlock() }
        if cached[prefix] == nil, let b64 = KeychainPlugin.read(key: prefix + "offline-key"), let data = Data(base64Encoded: b64), data.count == 32 {
            cached[prefix] = SymmetricKey(data: data)
        }
        return cached[prefix]
    }

    static func seal(_ data: Data, with key: SymmetricKey) throws -> Data {
        guard let combined = try AES.GCM.seal(data, using: key).combined else { throw CryptoKitError.incorrectParameterSize }
        return combined
    }

    static func open(_ data: Data, with key: SymmetricKey) throws -> Data {
        return try AES.GCM.open(try AES.GCM.SealedBox(combined: data), using: key)
    }
}
