import 'dart:async';

import 'package:flutter/material.dart';
import 'package:in_app_update/in_app_update.dart';

import '../edition.dart';
import '../services/native_video_service.dart';

/// What Google Play says about a newer version.
enum PlayUpdateState {
  /// Up to date, or Play can't tell (for example, not installed from Play).
  none,

  /// A newer version that Play's full-screen update can install.
  immediate,

  /// A newer version, but only the Play Store page can install it.
  storeOnly,

  /// A full-screen update the user already started and left.
  inProgress,
}

/// Talks to Google Play. Replaced by a fake in tests.
abstract class PlayUpdater {
  Future<PlayUpdateState> check();

  /// Shows Play's full-screen update. Returns true if the user accepted it;
  /// Play then installs it and restarts the app.
  Future<bool> runImmediateUpdate();
}

class GooglePlayUpdater implements PlayUpdater {
  const GooglePlayUpdater();

  @override
  Future<PlayUpdateState> check() async {
    final info = await InAppUpdate.checkForUpdate();
    switch (info.updateAvailability) {
      case UpdateAvailability.developerTriggeredUpdateInProgress:
        return PlayUpdateState.inProgress;
      case UpdateAvailability.updateAvailable:
        return info.immediateUpdateAllowed
            ? PlayUpdateState.immediate
            : PlayUpdateState.storeOnly;
      case UpdateAvailability.unknown:
      case UpdateAvailability.updateNotAvailable:
        return PlayUpdateState.none;
    }
  }

  @override
  Future<bool> runImmediateUpdate() async =>
      await InAppUpdate.performImmediateUpdate() == AppUpdateResult.success;
}

/// Google Play build only: when Play has a newer version, the app can't be
/// used until it is installed. Play's own full-screen update comes first. If
/// the user backs out of it, this screen covers the app, with no way past it
/// except updating.
///
/// Play is asked at start and when the app comes back after a while in the
/// background, so nobody is pulled out of a job they are in the middle of.
/// If Play can't be reached, the app opens normally.
class UpdateGate extends StatefulWidget {
  const UpdateGate({
    super.key,
    required this.child,
    this.updater = const GooglePlayUpdater(),
    this.openStore,
    this.recheckAfter = const Duration(minutes: 15),
  });

  final Widget child;
  final PlayUpdater updater;

  /// Opens the StatusDrop page in the Play Store.
  final Future<void> Function()? openStore;

  /// How long the app must be in the background before Play is asked again.
  final Duration recheckAfter;

  @override
  State<UpdateGate> createState() => _UpdateGateState();
}

class _UpdateGateState extends State<UpdateGate> with WidgetsBindingObserver {
  static const _playPackage = 'com.wastatusvideo.statusdrop';

  bool _blocked = false;
  bool _storeOnly = false;
  bool _busy = false;
  DateTime? _pausedAt;

  bool get _enabled => !Edition.current.hasSelfHost;

  @override
  void initState() {
    super.initState();
    if (!_enabled) return;
    WidgetsBinding.instance.addObserver(this);
    unawaited(_check());
  }

  @override
  void dispose() {
    if (_enabled) WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) {
      _pausedAt ??= DateTime.now();
    } else if (state == AppLifecycleState.resumed) {
      final pausedAt = _pausedAt;
      _pausedAt = null;
      final away = pausedAt == null
          ? Duration.zero
          : DateTime.now().difference(pausedAt);
      // An update left half way is resumed whenever the user comes back.
      unawaited(_check(resumeOnly: away < widget.recheckAfter));
    }
  }

  /// Asks Play. With [resumeOnly], only an update already in progress is
  /// acted on.
  Future<void> _check({bool resumeOnly = false}) async {
    if (_busy) return;
    _busy = true;
    try {
      final PlayUpdateState state;
      try {
        state = await widget.updater.check();
      } catch (_) {
        return; // Not from Play, offline, or Play unavailable: let them in.
      }
      if (!mounted) return;
      switch (state) {
        case PlayUpdateState.none:
          if (_blocked) setState(() => _blocked = false);
        case PlayUpdateState.inProgress:
          await _runUpdate();
        case PlayUpdateState.immediate:
          // Once blocked, the screen's button starts the update, so coming
          // back from Play's screen doesn't throw the user straight into it.
          if (!resumeOnly && !_blocked) await _runUpdate();
        case PlayUpdateState.storeOnly:
          if (!resumeOnly || _blocked) {
            setState(() {
              _blocked = true;
              _storeOnly = true;
            });
          }
      }
    } finally {
      _busy = false;
    }
  }

  Future<void> _runUpdate() async {
    var accepted = false;
    try {
      accepted = await widget.updater.runImmediateUpdate();
    } catch (_) {
      accepted = false;
    }
    if (!mounted || accepted) return;
    setState(() {
      _blocked = true;
      _storeOnly = false;
    });
  }

  Future<void> _onUpdatePressed() async {
    if (_busy) return;
    if (_storeOnly) {
      await _openStore();
      return;
    }
    _busy = true;
    try {
      await _runUpdate();
    } finally {
      _busy = false;
    }
  }

  Future<void> _openStore() async {
    final open = widget.openStore;
    try {
      if (open != null) {
        await open();
      } else {
        await NativeVideoService().openExternalUrl(
          Uri.parse('market://details?id=$_playPackage'),
        );
      }
    } catch (_) {
      // Nothing else to try: the button stays for another tap.
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!_blocked) return widget.child;
    return Stack(
      children: [
        // Kept alive underneath so nothing is lost if the update fails.
        Offstage(child: widget.child),
        _UpdateRequiredPage(
          onUpdate: _onUpdatePressed,
          onOpenStore: _storeOnly ? null : _openStore,
        ),
      ],
    );
  }
}

class _UpdateRequiredPage extends StatelessWidget {
  const _UpdateRequiredPage({required this.onUpdate, this.onOpenStore});

  final VoidCallback onUpdate;
  final VoidCallback? onOpenStore;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.surface,
      child: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(28),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  Icons.system_update_rounded,
                  size: 56,
                  color: theme.colorScheme.primary,
                ),
                const SizedBox(height: 20),
                Text(
                  'Update StatusDrop',
                  style: theme.textTheme.headlineSmall,
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 12),
                Text(
                  'A new version of StatusDrop is on Google Play. Update to keep using the app.',
                  style: theme.textTheme.bodyLarge,
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 28),
                FilledButton.icon(
                  onPressed: onUpdate,
                  icon: const Icon(Icons.download_rounded),
                  label: const Text('Update now'),
                ),
                if (onOpenStore != null) ...[
                  const SizedBox(height: 8),
                  TextButton(
                    onPressed: onOpenStore,
                    child: const Text('Open Google Play'),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
