/// The 1-month pass as the StatusDrop server reports it. The server asks
/// Google Play itself; the app never decides whether a pass is valid.
class PassStatus {
  const PassStatus({
    required this.active,
    this.pending = false,
    this.expiresAt,
    this.leftToday = 0,
    this.dailyLimit = 20,
    this.numbersUsed = 0,
    this.numbersLimit = 2,
  });

  /// Reads `POST /api/mobile/pass`, or the `pass` part of a finalize answer.
  factory PassStatus.fromJson(Map<String, Object?> json) {
    int number(String key, int fallback) =>
        (json[key] as num?)?.toInt() ?? fallback;
    final expires = json['expiresAt'];
    return PassStatus(
      active: json['active'] == true,
      pending: json['pending'] == true,
      expiresAt: expires is String
          ? DateTime.tryParse(expires)?.toLocal()
          : null,
      leftToday: number('leftToday', 0),
      dailyLimit: number('dailyLimit', 20),
      numbersUsed: number('numbersUsed', 0),
      numbersLimit: number('numbersLimit', 2),
    );
  }

  final bool active;

  /// Paid with a method that confirms later (for example some UPI payments).
  final bool pending;
  final DateTime? expiresAt;
  final int leftToday;
  final int dailyLimit;

  /// WhatsApp numbers that already used the pass, of [numbersLimit].
  final int numbersUsed;
  final int numbersLimit;

  PassStatus copyWith({int? leftToday, DateTime? expiresAt}) => PassStatus(
    active: active,
    pending: pending,
    expiresAt: expiresAt ?? this.expiresAt,
    leftToday: leftToday ?? this.leftToday,
    dailyLimit: dailyLimit,
    numbersUsed: numbersUsed,
    numbersLimit: numbersLimit,
  );
}
