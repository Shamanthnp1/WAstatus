import 'dart:async';

import 'package:flutter/material.dart';

import '../edition.dart';
import '../services/max_update_service.dart';
import '../services/native_video_service.dart';

/// MAX only: updates itself, like the Play build does through Google Play.
///
/// The version file on the website says which MAX is the newest and which
/// is the oldest still allowed:
/// - below the oldest allowed: this screen covers the app until it is
///   updated (the website download stays as a way out);
/// - older than the newest: an "Update / Later" card. "Later" waits a day.
///
/// Update downloads the APK from GitHub releases, checks it, and opens
/// Android's installer. Android asks once for permission to install updates
/// from MAX. Checked at start and when the app comes back after a while in
/// the background. If the website can't be reached, the app opens normally.
class MaxUpdateGate extends StatefulWidget {
  const MaxUpdateGate({
    super.key,
    required this.child,
    this.updater,
    this.currentVersion = appVersionName,
    this.openWebsite,
    this.recheckAfter = const Duration(minutes: 15),
    this.laterFor = const Duration(hours: 24),
  });

  final Widget child;
  final MaxUpdater? updater;
  final String currentVersion;

  /// Opens the MAX page on the website.
  final Future<void> Function()? openWebsite;

  /// How long the app must be in the background before checking again.
  final Duration recheckAfter;

  /// How long "Later" puts off the same version.
  final Duration laterFor;

  @override
  State<MaxUpdateGate> createState() => _MaxUpdateGateState();
}

enum _Step { ready, downloading, permission, install }

class _MaxUpdateGateState extends State<MaxUpdateGate>
    with WidgetsBindingObserver {
  late final MaxUpdater _updater = widget.updater ?? MaxUpdateService();

  MaxRelease? _release;
  MaxUpdateNeed _need = MaxUpdateNeed.none;
  bool _shown = false;
  _Step _step = _Step.ready;
  String? _apkPath;
  String? _error;
  int _received = 0;
  int _total = 0;
  bool _checking = false;
  bool _working = false;
  DateTime? _pausedAt;

  bool get _enabled => Edition.current.hasSelfHost;

  bool get _required => _need == MaxUpdateNeed.required;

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
      if (_shown && _step == _Step.permission && pausedAt != null) {
        // Back from Android's "Install unknown apps" setting.
        unawaited(_afterPermission());
        return;
      }
      final away = pausedAt == null
          ? Duration.zero
          : DateTime.now().difference(pausedAt);
      if (away >= widget.recheckAfter && !_working) unawaited(_check());
    }
  }

  Future<void> _check() async {
    if (_checking) return;
    _checking = true;
    try {
      final release = await _updater.fetchRelease();
      if (!mounted || release == null) return;
      final need = release.needFor(widget.currentVersion);
      if (need == MaxUpdateNeed.none) {
        await _updater.clear();
        if (!mounted) return;
        if (_shown) setState(() => _shown = false);
        return;
      }
      if (need == MaxUpdateNeed.optional && !_shown) {
        final later = await _updater.later();
        if (!mounted) return;
        if (later != null &&
            later.$1 == release.latest &&
            later.$2.isAfter(DateTime.now())) {
          return;
        }
      }
      final changed = _release?.latest != release.latest;
      setState(() {
        _release = release;
        _need = need;
        _shown = true;
        if (changed) {
          _step = _Step.ready;
          _apkPath = null;
          _error = null;
        }
      });
    } finally {
      _checking = false;
    }
  }

  Future<void> _update() async {
    final release = _release;
    if (release == null || _working) return;
    _working = true;
    setState(() {
      _step = _Step.downloading;
      _error = null;
      _received = 0;
      _total = release.sizeBytes;
    });
    try {
      final path = await _updater.download(
        release,
        onProgress: (received, total) {
          if (!mounted) return;
          setState(() {
            _received = received;
            if (total > 0) _total = total;
          });
        },
      );
      if (!mounted) return;
      _apkPath = path;
      if (await _updater.canInstall()) {
        await _install();
      } else if (mounted) {
        setState(() => _step = _Step.permission);
      }
    } on MaxUpdateException catch (error) {
      if (mounted) {
        setState(() {
          _step = _Step.ready;
          _error = error.message;
        });
      }
    } finally {
      _working = false;
    }
  }

  Future<void> _allow() async {
    try {
      await _updater.openInstallSettings();
    } on MaxUpdateException catch (error) {
      if (mounted) setState(() => _error = error.message);
    }
  }

  Future<void> _afterPermission() async {
    if (await _updater.canInstall()) {
      await _install();
    } else if (mounted) {
      setState(
        () => _error =
            'StatusDrop MAX still can\'t install updates. Tap Allow and switch on "Allow from this source".',
      );
    }
  }

  Future<void> _install() async {
    final path = _apkPath;
    if (path == null) return;
    try {
      await _updater.install(path);
      // Android's installer is on screen now. If the user comes back
      // without updating, the button opens it again.
      if (mounted) {
        setState(() {
          _step = _Step.install;
          _error = null;
        });
      }
    } on MaxUpdateException catch (error) {
      if (mounted) {
        setState(() {
          _step = _Step.install;
          _error = error.message;
        });
      }
    }
  }

  Future<void> _later() async {
    final release = _release;
    if (release == null) return;
    setState(() => _shown = false);
    await _updater.setLater(
      release.latest,
      DateTime.now().add(widget.laterFor),
    );
  }

  Future<void> _openWebsite() async {
    try {
      final open = widget.openWebsite;
      if (open != null) {
        await open();
      } else {
        await NativeVideoService().openExternalUrl(maxEditionPage);
      }
    } catch (_) {
      // The button stays for another tap.
    }
  }

  @override
  Widget build(BuildContext context) {
    final release = _release;
    if (!_shown || release == null) return widget.child;
    final panel = _UpdatePanel(
      release: release,
      required: _required,
      step: _step,
      received: _received,
      total: _total,
      error: _error,
      onUpdate: _update,
      onAllow: _allow,
      onInstall: _install,
      onLater: _required ? null : _later,
      onWebsite: _openWebsite,
    );
    if (_required) {
      return Stack(
        children: [
          // Kept alive underneath, so a running job isn't lost.
          Offstage(child: widget.child),
          Material(
            color: Theme.of(context).colorScheme.surface,
            child: SafeArea(child: Center(child: panel)),
          ),
        ],
      );
    }
    return Stack(
      children: [
        widget.child,
        const ModalBarrier(dismissible: false, color: Colors.black54),
        SafeArea(
          child: Center(
            child: Padding(
              padding: const EdgeInsets.all(20),
              child: Material(
                color: Theme.of(context).colorScheme.surface,
                borderRadius: BorderRadius.circular(24),
                clipBehavior: Clip.antiAlias,
                child: panel,
              ),
            ),
          ),
        ),
      ],
    );
  }
}

String _megabytes(int bytes) => (bytes / (1024 * 1024)).round().toString();

class _UpdatePanel extends StatelessWidget {
  const _UpdatePanel({
    required this.release,
    required this.required,
    required this.step,
    required this.received,
    required this.total,
    required this.error,
    required this.onUpdate,
    required this.onAllow,
    required this.onInstall,
    required this.onLater,
    required this.onWebsite,
  });

  final MaxRelease release;
  final bool required;
  final _Step step;
  final int received;
  final int total;
  final String? error;
  final VoidCallback onUpdate;
  final VoidCallback onAllow;
  final VoidCallback onInstall;
  final VoidCallback? onLater;
  final VoidCallback onWebsite;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final size = release.sizeBytes > 0
        ? ' (about ${_megabytes(release.sizeBytes)} MB)'
        : '';
    final message = required
        ? 'This version of StatusDrop MAX is no longer supported. Update to version ${release.latest} to keep using the app.'
        : 'StatusDrop MAX ${release.latest} is ready$size.';
    return SingleChildScrollView(
      padding: const EdgeInsets.all(28),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 480),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Icon(Icons.system_update_rounded, size: 56, color: scheme.primary),
            const SizedBox(height: 16),
            Text(
              'Update StatusDrop MAX',
              textAlign: TextAlign.center,
              style: theme.textTheme.headlineSmall?.copyWith(
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 10),
            Text(
              message,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyLarge,
            ),
            if (release.notes.isNotEmpty) ...[
              const SizedBox(height: 12),
              Text(
                release.notes,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: scheme.onSurfaceVariant,
                ),
              ),
            ],
            const SizedBox(height: 24),
            ..._stepWidgets(theme),
            if (error != null) ...[
              const SizedBox(height: 12),
              Text(
                error!,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: scheme.error,
                ),
              ),
            ],
            if (step != _Step.downloading) ...[
              const SizedBox(height: 8),
              if (onLater != null)
                TextButton(onPressed: onLater, child: const Text('Later'))
              else
                TextButton(
                  onPressed: onWebsite,
                  child: const Text('Download from wastatusvideo.com/max'),
                ),
            ],
          ],
        ),
      ),
    );
  }

  List<Widget> _stepWidgets(ThemeData theme) {
    switch (step) {
      case _Step.ready:
        return [
          FilledButton.icon(
            onPressed: onUpdate,
            icon: const Icon(Icons.download_rounded),
            label: Text(error == null ? 'Update now' : 'Try again'),
          ),
        ];
      case _Step.downloading:
        final shown = total > 0;
        return [
          LinearProgressIndicator(
            value: shown ? (received / total).clamp(0.0, 1.0) : null,
          ),
          const SizedBox(height: 10),
          Text(
            shown
                ? 'Downloading ${_megabytes(received)} of ${_megabytes(total)} MB'
                : 'Downloading…',
            textAlign: TextAlign.center,
            style: theme.textTheme.bodyMedium,
          ),
        ];
      case _Step.permission:
        return [
          Text(
            'Android needs your OK once. Tap Allow, switch on "Allow from this source", then come back.',
            textAlign: TextAlign.center,
            style: theme.textTheme.bodyMedium,
          ),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: onAllow,
            icon: const Icon(Icons.verified_user_rounded),
            label: const Text('Allow'),
          ),
        ];
      case _Step.install:
        return [
          Text(
            'Tap Update when Android asks. Your settings stay as they are.',
            textAlign: TextAlign.center,
            style: theme.textTheme.bodyMedium,
          ),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: onInstall,
            icon: const Icon(Icons.install_mobile_rounded),
            label: const Text('Install update'),
          ),
        ];
    }
  }
}
