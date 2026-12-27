/// Music on a photo clip: a part of a song file copied into the app's private
/// storage. The clip lasts as long as the part ([lengthSeconds]).
class PhotoMusic {
  const PhotoMusic({
    required this.path,
    required this.name,
    required this.songSeconds,
    required this.startSeconds,
    required this.endSeconds,
  });

  /// Shortest and longest part a photo can use.
  static const minSeconds = 1.0;
  static const maxSeconds = 29.0;

  final String path;
  final String name;

  /// Length of the whole song.
  final double songSeconds;
  final double startSeconds;
  final double endSeconds;

  double get lengthSeconds => endSeconds - startSeconds;

  PhotoMusic copyWith({double? startSeconds, double? endSeconds}) => PhotoMusic(
    path: path,
    name: name,
    songSeconds: songSeconds,
    startSeconds: startSeconds ?? this.startSeconds,
    endSeconds: endSeconds ?? this.endSeconds,
  );

  /// A new song: the first [maxSeconds] of it (or all of a shorter one).
  factory PhotoMusic.fromPicked(Map<Object?, Object?> map) {
    final seconds = (map['durationSeconds']! as num).toDouble();
    return PhotoMusic(
      path: map['path']! as String,
      name: map['name']! as String,
      songSeconds: seconds,
      startSeconds: 0,
      endSeconds: seconds < maxSeconds ? seconds : maxSeconds,
    );
  }

  Map<String, Object?> toMap() => {
    'path': path,
    'name': name,
    'startSeconds': startSeconds,
    'endSeconds': endSeconds,
  };
}
