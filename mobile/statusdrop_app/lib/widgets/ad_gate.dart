import 'dart:async';

import 'package:flutter/material.dart';

import '../edition.dart';
import '../services/ads_service.dart';

/// MAX only: a "We need your support" page when the app opens without a
/// 24-hour pass. One rewarded ad (watched to the end) unlocks the app for 24
/// hours. If no ad can be shown (offline, no fill), the user goes in anyway.
///
/// Checked at start and whenever the app comes back to the front, so a pass
/// that ends while the app is open is asked for again next time. A running
/// job keeps going underneath.
class AdGate extends StatefulWidget {
  const AdGate({super.key, required this.child, this.ads});

  final Widget child;
  final AdsService? ads;

  @override
  State<AdGate> createState() => _AdGateState();
}

enum _GateState { checking, open, blocked }

class _AdGateState extends State<AdGate> with WidgetsBindingObserver {
  late final AdsService _ads = widget.ads ?? AdsService();
  _GateState _state = _GateState.checking;
  bool _askConsent = false;
  bool _personalised = false;
  bool _watching = false;
  String? _message;

  bool get _enabled => Edition.current.hasSelfHost;

  @override
  void initState() {
    super.initState();
    if (!_enabled) {
      _state = _GateState.open;
      return;
    }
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
    if (state == AppLifecycleState.resumed && !_watching) unawaited(_check());
  }

  Future<void> _check() async {
    final status = await _ads.status();
    if (!mounted) return;
    final needed = status.configured && !status.passActiveAt(DateTime.now());
    setState(() {
      _askConsent = !status.consentAsked;
      if (!needed) {
        _state = _GateState.open;
      } else if (_state != _GateState.blocked) {
        _state = _GateState.blocked;
        _message = null;
      }
    });
  }

  Future<void> _watch() async {
    if (_watching) return;
    setState(() {
      _watching = true;
      _message = null;
    });
    if (_askConsent) await _ads.setConsent(personalised: _personalised);
    final (outcome, _) = await _ads.showRewarded();
    if (!mounted) return;
    setState(() {
      _watching = false;
      _askConsent = false;
      switch (outcome) {
        case AdOutcome.completed:
          _state = _GateState.open;
        case AdOutcome.skipped:
          _message =
              'The ad was closed before the end. Watch it to the end to unlock 24 hours.';
        case AdOutcome.unavailable:
          // Never lock people out because no ad came: in for now, asked
          // again next time.
          _state = _GateState.open;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_state == _GateState.open) return widget.child;
    return Stack(
      children: [
        Offstage(child: widget.child),
        if (_state == _GateState.checking)
          const ColoredBox(color: Colors.transparent, child: SizedBox.expand())
        else
          _SupportPage(
            watching: _watching,
            message: _message,
            askConsent: _askConsent,
            personalised: _personalised,
            onPersonalised: (value) => setState(() => _personalised = value),
            onWatch: _watch,
          ),
      ],
    );
  }
}

class _SupportPage extends StatelessWidget {
  const _SupportPage({
    required this.watching,
    required this.message,
    required this.askConsent,
    required this.personalised,
    required this.onPersonalised,
    required this.onWatch,
  });

  final bool watching;
  final String? message;
  final bool askConsent;
  final bool personalised;
  final ValueChanged<bool> onPersonalised;
  final VoidCallback onWatch;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final steps = [
      'Tap the button below.',
      'Watch the ad to the end (about 20–30 seconds).',
      'Use StatusDrop MAX free for the next 24 hours.',
    ];
    return Material(
      color: scheme.surface,
      child: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(28, 24, 28, 24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Icon(
                    Icons.volunteer_activism_rounded,
                    size: 56,
                    color: scheme.primary,
                  ),
                  const SizedBox(height: 16),
                  Text(
                    'We need your support',
                    textAlign: TextAlign.center,
                    style: theme.textTheme.headlineSmall?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 10),
                  Text(
                    'StatusDrop MAX is free. One short ad a day keeps it running.',
                    textAlign: TextAlign.center,
                    style: theme.textTheme.bodyLarge,
                  ),
                  const SizedBox(height: 24),
                  FilledButton(
                    onPressed: watching ? null : onWatch,
                    style: FilledButton.styleFrom(
                      padding: const EdgeInsets.symmetric(vertical: 16),
                    ),
                    child: watching
                        ? const SizedBox.square(
                            dimension: 22,
                            child: CircularProgressIndicator(strokeWidth: 2.5),
                          )
                        : const Column(
                            children: [
                              Text(
                                'Watch 1 ad',
                                style: TextStyle(
                                  fontSize: 18,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              SizedBox(height: 2),
                              Text('Unlocks StatusDrop MAX for 24 hours'),
                            ],
                          ),
                  ),
                  if (message != null) ...[
                    const SizedBox(height: 12),
                    Text(
                      message!,
                      textAlign: TextAlign.center,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: scheme.error,
                      ),
                    ),
                  ],
                  const SizedBox(height: 24),
                  Text('How it works', style: theme.textTheme.titleMedium),
                  const SizedBox(height: 8),
                  for (var i = 0; i < steps.length; i++)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: Text(
                        '${i + 1}. ${steps[i]}',
                        style: theme.textTheme.bodyMedium,
                      ),
                    ),
                  if (askConsent) ...[
                    const SizedBox(height: 8),
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      value: personalised,
                      onChanged: watching ? null : onPersonalised,
                      title: const Text('Personalised ads'),
                      subtitle: Text(
                        'Lets Unity Ads use your advertising ID to show ads you may like. Off: general ads only.',
                        style: theme.textTheme.bodySmall,
                      ),
                    ),
                  ],
                  const SizedBox(height: 12),
                  Text(
                    'If no ad is available, the app opens anyway.',
                    textAlign: TextAlign.center,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
