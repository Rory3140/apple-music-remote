import Foundation

// @MainActor ensures all @Published property changes happen on the main thread
@MainActor
class WebSocketManager: ObservableObject {
    @Published var musicState    = MusicState()
    @Published var isConnected   = false
    @Published var hostConnected = false
    @Published var remoteCount   = 0
    @Published var suggestions:  [Suggestion] = []

    private var webSocketTask:      URLSessionWebSocketTask?
    private var reconnectTask:      Task<Void, Never>?
    private var receiveTask:        Task<Void, Never>?
    private var lastSuggestedKey =  ""

    private let apiBase = "https://apple-music-remote-802824893434.us-central1.run.app"

    private let serverURL = URL(string: "wss://apple-music-remote-802824893434.us-central1.run.app")!

    // MARK: - Connection

    func connect() {
        cancelTasks()
        // close any previous socket so it doesn't linger as a ghost remote on the server
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        let task = URLSession.shared.webSocketTask(with: serverURL)
        webSocketTask = task
        isConnected = false
        task.resume()
        sendRaw(["type": "register", "role": "remote"])
        receiveTask = Task { await receiveLoop(task) }
    }

    func disconnect() {
        cancelTasks()
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
        isConnected   = false
        hostConnected = false
    }

    private func cancelTasks() {
        reconnectTask?.cancel()
        receiveTask?.cancel()
        reconnectTask = nil
        receiveTask   = nil
    }

    // MARK: - Receive loop

    private func receiveLoop(_ task: URLSessionWebSocketTask) async {
        do {
            while !Task.isCancelled {
                let message = try await task.receive()
                guard task === webSocketTask else { return }
                // only report connected once the server has actually talked to us
                isConnected = true
                if case .string(let text) = message { handleMessage(text) }
            }
        } catch {
            guard !Task.isCancelled, task === webSocketTask else { return }
            isConnected   = false
            hostConnected = false
            scheduleReconnect()
        }
    }

    private func scheduleReconnect() {
        reconnectTask?.cancel()
        reconnectTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled else { return }
            connect()
        }
    }

    // MARK: - Message handling

    private func handleMessage(_ text: String) {
        guard
            let data = text.data(using: .utf8),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = json["type"] as? String
        else { return }

        switch type {
        case "state":             applyState(json)
        case "host_connected":    hostConnected = true
        case "host_disconnected":
            hostConnected    = false
            musicState       = MusicState()
            suggestions      = []
            lastSuggestedKey = ""
        case "headcount":
            remoteCount = (json["remotes"] as? Int) ?? 0
        default: break
        }
    }

    private func applyState(_ json: [String: Any]) {
        musicState.isPlaying   = (json["isPlaying"]   as? Bool)   ?? false
        musicState.currentTime = (json["currentTime"] as? Double) ?? 0
        musicState.duration    = (json["duration"]    as? Double) ?? 0
        musicState.title       = (json["title"]       as? String) ?? ""
        musicState.artist      = (json["artist"]      as? String) ?? ""
        musicState.album       = (json["album"]       as? String) ?? ""

        if let s = json["artwork"] as? String, !s.isEmpty {
            musicState.artworkURL = URL(string: s)
        } else {
            musicState.artworkURL = nil
        }

        if let v = json["repeatMode"]  as? Int { musicState.repeatMode  = v }
        if let v = json["shuffleMode"] as? Int { musicState.shuffleMode = v }
        if let v = json["volume"]      as? Double { musicState.volume = v }

        if let q = json["queue"] as? [[String: Any]] {
            var seen: [String: Int] = [:]
            musicState.queue = q.enumerated().map { (offset, entry) -> QueueItem in
                var item = QueueItem(
                    title:      (entry["title"]      as? String) ?? "",
                    artist:     (entry["artist"]     as? String) ?? "",
                    artworkURL: (entry["artwork"]    as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) },
                    queueIndex: (entry["queueIndex"] as? Int)    ?? offset
                )
                let base = item.id
                item.occurrence = seen[base, default: 0]
                seen[base] = item.occurrence + 1
                return item
            }
        }

        // fetch suggestions when the track changes
        let key = "\(musicState.title)|\(musicState.artist)"
        if key != lastSuggestedKey && !musicState.title.isEmpty {
            lastSuggestedKey = key
            Task { await fetchSuggestions() }
        }
    }

    // MARK: - Suggestions

    // calls the relay's /api/suggestions endpoint then verifies each result against iTunes
    func fetchSuggestions() async {
        // remember which track this request is for, so a slow response for an
        // earlier track can't overwrite suggestions for the current one
        let requestKey = "\(musicState.title)|\(musicState.artist)"

        var request = URLRequest(url: URL(string: "\(apiBase)/api/suggestions")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        if lastSuggestedKey != requestKey { return }
        suggestions = []

        let body: [String: Any] = [
            "title":   musicState.title,
            "artist":  musicState.artist,
            "album":   musicState.album,
            "artwork": musicState.artworkURL?.absoluteString ?? "",
            "queue":   musicState.queue.map { ["title": $0.title, "artist": $0.artist] }
        ]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)

        guard
            let (data, _) = try? await URLSession.shared.data(for: request),
            let json      = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let results   = json["suggestions"] as? [[String: Any]]
        else { return }

        // verify each suggestion exists on Apple Music via iTunes Search, get artwork + trackId
        var verified: [Suggestion] = []
        await withTaskGroup(of: Suggestion?.self) { group in
            for s in results {
                guard let title  = s["title"]  as? String,
                      let artist = s["artist"] as? String else { continue }
                group.addTask {
                    let term   = "\(artist) \(title)".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
                    let url    = URL(string: "https://itunes.apple.com/search?term=\(term)&entity=song&limit=1")!
                    guard
                        let (data, _) = try? await URLSession.shared.data(from: url),
                        let json      = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                        let hits      = json["results"] as? [[String: Any]],
                        let hit       = hits.first,
                        let trackId   = hit["trackId"]      as? Int,
                        let artStr    = hit["artworkUrl100"] as? String
                    else { return nil }

                    return Suggestion(
                        title:      title,
                        artist:     artist,
                        artworkURL: URL(string: artStr.replacingOccurrences(of: "100x100", with: "300x300")),
                        trackId:    String(trackId)
                    )
                }
            }
            for await result in group {
                if let s = result, !verified.contains(where: { $0.id == s.id }) {
                    verified.append(s)
                }
            }
        }

        guard requestKey == lastSuggestedKey else { return }
        suggestions = verified
    }

    // MARK: - Send

    // seek and reflect the new position immediately, rather than snapping back
    // to the old time until the host's next state update arrives
    func seek(to seconds: Double) {
        musicState.currentTime = seconds
        sendCommand("SEEK", extra: ["seekTime": seconds])
    }

    func sendCommand(_ action: String, extra: [String: Any] = [:]) {
        var payload: [String: Any] = ["type": "command", "action": action]
        extra.forEach { payload[$0] = $1 }
        sendRaw(payload)
    }

    private func sendRaw(_ data: [String: Any]) {
        guard
            let task = webSocketTask,
            let json = try? JSONSerialization.data(withJSONObject: data),
            let text = String(data: json, encoding: .utf8)
        else { return }
        task.send(.string(text)) { _ in }
    }
}
