import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../edition.dart';

/// What happened when the user asked to watch an ad.
enum AdOutcome {
  /// Watched to the end: 24 hours of sending start now.
  completed,

  /// Closed early: no pass.
  skipped,

  /// No ad could be shown (no fill, offline, ads off). The user sends anyway.
  unavailable,
}

class AdsStatus {
  const AdsStatus({
    this.configured = false,
    this.passUntil,
    this.consentAsked = false,
    this.personalised = false,
  });

  factory AdsStatus.fromMap(Map<Object?, Object?> map) {
    final until = (map['passUntilMs'] as num?)?.toInt() ?? 0;
    return AdsStatus(
      configured: map['configured'] == true,
      passUntil: until > 0 ? DateTime.fromMillisecondsSinceEpoch(until) : null,
      consentAsked: map['consentAsked'] == true,
      personalised: map['personalised'] == true,
    );
  }

  /// False until a Unity Game ID is set: then nobody is asked to watch ads.
  final bool configured;
  final DateTime? passUntil;
  final bool consentAsked;
  final bool personalised;

  bool passActiveAt(DateTime now) =>
      passUntil != null && passUntil!.isAfter(now);
}

/// MAX only: a Unity rewarded ad gives 24 hours of sending. Kept on the
/// phone. In the Play build every call says "no ads needed".
class AdsService {
  AdsService({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel(_name);

  static const _name = 'com.wastatusvideo.statusdrop/ads';
  final MethodChannel _channel;

  /// The last status any AdsService read, for widgets that show the pass.
  static final ValueNotifier<AdsStatus> latest = ValueNotifier(
    const AdsStatus(),
  );

  bool get _enabled => Edition.current.hasSelfHost;

  Future<AdsStatus> status() async {
    if (!_enabled) return const AdsStatus();
    try {
      final map = await _channel.invokeMapMethod<Object?, Object?>('status');
      return latest.value = map == null
          ? const AdsStatus()
          : AdsStatus.fromMap(map);
    } catch (_) {
      return const AdsStatus();
    }
  }

  Future<void> setConsent({required bool personalised}) async {
    if (!_enabled) return;
    try {
      await _channel.invokeMethod<void>('setConsent', {
        'personalised': personalised,
      });
    } catch (_) {
      // The ads simply stay non-personalised.
    }
  }

  Future<(AdOutcome, AdsStatus)> showRewarded() async {
    if (!_enabled) return (AdOutcome.unavailable, const AdsStatus());
    try {
      final map = await _channel.invokeMapMethod<Object?, Object?>(
        'showRewarded',
      );
      final status = map == null ? const AdsStatus() : AdsStatus.fromMap(map);
      latest.value = status;
      final outcome = switch (map?['outcome']) {
        'completed' => AdOutcome.completed,
        'skipped' => AdOutcome.skipped,
        _ => AdOutcome.unavailable,
      };
      return (outcome, status);
    } catch (_) {
      return (AdOutcome.unavailable, const AdsStatus());
    }
  }
}
