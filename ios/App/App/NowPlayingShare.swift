import Foundation
import UIKit

/// What plays, for the Home screen widget (OniActivity.swift): the app writes the track and its
/// cover into the app group it shares with the extension, then asks the widget to draw again.
/// Built into the app and into the OniActivity extension. Without the group (a build signed without
/// it) nothing is written or read, and the widget stays the plain remote it was.
enum NowPlayingShare {
    static let group = "group.local.wave.player"

    /// The group's name as signed: SideStore, like AltStore, signs Oni under the user's own team and
    /// renames the group, listing the names it gave in ALTAppGroups in the app's Info.plist (an
    /// extension reads its app's, two folders up).
    static var groupID: String {
        let app = Bundle(url: Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent())
        for bundle in [Bundle.main, app].compactMap({ $0 }) {
            if let groups = bundle.object(forInfoDictionaryKey: "ALTAppGroups") as? [String], !groups.isEmpty {
                return groups.first(where: { $0.hasPrefix(group) }) ?? groups[0]
            }
        }
        return group
    }

    private static var folder: URL? { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID) }
    private static var defaults: UserDefaults? { folder == nil ? nil : UserDefaults(suiteName: groupID) }
    static var coverFile: URL? { folder?.appendingPathComponent("cover.jpg") }

    struct State: Codable, Equatable {
        var title: String
        var artist: String
        /// Playing: the widget's button shows pause; paused, play.
        var playing: Bool = false
        /// The cover's address, so a cover saved for an earlier track is not shown with this one.
        var cover: String?
        var coverSaved: String?
        /// The widget's bar (the user, 27.10.2026: like the Control Center's player). iOS moves a
        /// bar that knows its start and end by itself, so only a seek, a pause or the next track is
        /// written, not every second. Optional, so a state written by an older Oni still reads.
        var duration: Double?
        /// Playing: when the track would have begun had it played without a stop.
        var started: Date?
        /// Paused: where it stands, in whole seconds.
        var elapsed: Double?
        var liked: Bool?

        /// Where the track is, at `position` seconds of `duration`; a start within 2 s of the one
        /// written stays, so the page's calls as it plays write nothing.
        mutating func place(at position: Double, of duration: Double, playing: Bool, was: State?) {
            self.duration = duration > 0 ? duration : nil
            if playing {
                let start = Date().addingTimeInterval(-position)
                if let old = was?.started, abs(old.timeIntervalSince(start)) < 2 { started = old } else { started = start }
                elapsed = nil
            } else {
                started = nil
                elapsed = position.rounded()
            }
        }
    }

    static func read() -> State? {
        guard let data = defaults?.data(forKey: "nowPlaying") else { return nil }
        return try? JSONDecoder().decode(State.self, from: data)
    }

    /// True when it changed (the widget is then drawn again).
    @discardableResult
    static func write(_ state: State) -> Bool {
        guard let defaults = defaults, read() != state, let data = try? JSONEncoder().encode(state) else { return false }
        defaults.set(data, forKey: "nowPlaying")
        return true
    }

    // A cover still arriving on a background queue must not restore the old
    // account's title after sign-out.
    private static let coverLock = NSLock()

    static func clear() {
        coverLock.lock()
        defer { coverLock.unlock() }
        defaults?.removeObject(forKey: "nowPlaying")
    }

    /// The cover, small, for the widget (it has little memory); marks it as the one for `address`.
    @discardableResult
    static func saveCover(_ image: UIImage, for address: String) -> Bool {
        coverLock.lock()
        defer { coverLock.unlock() }
        guard var state = read(), state.cover == address, let file = coverFile else { return false }
        let side: CGFloat = 240
        let small = UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in
            image.draw(in: CGRect(x: 0, y: 0, width: side, height: side))
        }
        guard let jpeg = small.jpegData(compressionQuality: 0.8), (try? jpeg.write(to: file, options: .atomic)) != nil else { return false }
        state.coverSaved = address
        return write(state)
    }

    /// The cover of the track in `state`, when it is saved.
    static func cover(_ state: State) -> UIImage? {
        guard state.coverSaved != nil, state.coverSaved == state.cover, let file = coverFile else { return nil }
        return UIImage(contentsOfFile: file.path)
    }
}
