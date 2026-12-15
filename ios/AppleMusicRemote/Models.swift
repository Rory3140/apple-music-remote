import Foundation

struct MusicState {
    var isPlaying   = false
    var currentTime: Double = 0
    var duration:    Double = 0
    var title  = ""
    var artist = ""
    var album  = ""
    var artworkURL: URL? = nil
    var repeatMode  = 0   // 0 = none, 1 = one, 2 = all
    var shuffleMode = 0   // 0 = off,  1 = on
    var volume: Double? = nil  // 0...1, nil until the host reports it
    var queue: [QueueItem] = []
}

struct QueueItem: Identifiable {
    // stable ID based on content so SwiftUI reuses the row view and AsyncImage doesn't restart.
    // `occurrence` disambiguates the same song appearing more than once in the queue,
    // since duplicate IDs in a ForEach cause undefined SwiftUI behaviour.
    var id: String { "\(title)|\(artist)|\(artworkURL?.absoluteString ?? "")#\(occurrence)" }
    let title:      String
    let artist:     String
    let artworkURL: URL?
    let queueIndex: Int
    var occurrence: Int = 0
}

struct Suggestion: Identifiable {
    var id: String { "\(title)|\(artist)" }
    let title:      String
    let artist:     String
    let artworkURL: URL?
    let trackId:    String  // iTunes track ID, used directly as Apple Music catalog ID
}
