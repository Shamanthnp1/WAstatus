import 'package:flutter/material.dart';

/// One StatusDrop version in [VersionsBanner].
class _Version {
  const _Version({
    required this.name,
    required this.tag,
    required this.pros,
    required this.cons,
    required this.action,
    required this.onAction,
    this.current = false,
  });

  final String name;
  final String tag;
  final List<String> pros;
  final List<String> cons;
  final String action;
  final VoidCallback onAction;
  final bool current;
}

/// Play build: the two versions of StatusDrop, side by side (swipe on a
/// narrow phone). Links go to web pages only, never straight to an APK.
class VersionsBanner extends StatelessWidget {
  const VersionsBanner({
    super.key,
    required this.passActive,
    required this.onPass,
    required this.onMax,
    required this.onDismiss,
  });

  final bool passActive;
  final VoidCallback onPass;
  final VoidCallback onMax;
  final VoidCallback onDismiss;

  static const cardWidth = 264.0;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final versions = [
      _Version(
        name: 'Google Play',
        tag: 'Freemium · this app',
        current: true,
        pros: const [
          'Installs and updates from Google Play',
          'Nothing to link: the StatusDrop number sends your clips',
          '2 free codes a day, or 20 a day with the 1-month pass',
        ],
        cons: const [
          'Daily code limit without the pass',
          'No 90-second (no splitting) option',
        ],
        action: passActive ? 'Your pass' : 'Get the pass',
        onAction: onPass,
      ),
      _Version(
        name: 'StatusDrop MAX',
        tag: 'Free · 1 ad a day',
        pros: const [
          'No daily code limit',
          'Sends from your own WhatsApp or a second number you own',
          '90 seconds without splitting',
        ],
        cons: const [
          'One short ad every 24 hours',
          'From our website, not Google Play; you update it yourself',
          'Uses an unofficial WhatsApp connection (a small risk to your number)',
        ],
        action: 'About MAX',
        onAction: onMax,
      ),
    ];
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 4, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Use the version that suits you',
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: 'Dismiss',
                  onPressed: onDismiss,
                  icon: const Icon(Icons.close_rounded),
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.only(right: 12),
              child: Text(
                'StatusDrop comes in two versions. Swipe to compare.',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
            const SizedBox(height: 12),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.only(right: 12),
              child: IntrinsicHeight(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < versions.length; i++) ...[
                      if (i > 0) const SizedBox(width: 10),
                      SizedBox(
                        width: cardWidth,
                        child: _VersionColumn(version: versions[i]),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _VersionColumn extends StatelessWidget {
  const _VersionColumn({required this.version});

  final _Version version;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    Widget line(String text, {required bool pro}) => Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(
            pro
                ? Icons.check_circle_rounded
                : Icons.remove_circle_outline_rounded,
            size: 18,
            color: pro ? scheme.primary : scheme.onSurfaceVariant,
          ),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: theme.textTheme.bodySmall)),
        ],
      ),
    );
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: version.current
            ? scheme.primaryContainer.withValues(alpha: 0.45)
            : scheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: version.current ? scheme.primary : scheme.outlineVariant,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            version.name,
            style: theme.textTheme.titleSmall?.copyWith(
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            version.tag,
            style: theme.textTheme.labelMedium?.copyWith(color: scheme.primary),
          ),
          const SizedBox(height: 10),
          for (final pro in version.pros) line(pro, pro: true),
          const SizedBox(height: 4),
          for (final con in version.cons) line(con, pro: false),
          const Spacer(),
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            child: version.current
                ? FilledButton(
                    onPressed: version.onAction,
                    child: Text(version.action),
                  )
                : OutlinedButton(
                    onPressed: version.onAction,
                    child: Text(version.action),
                  ),
          ),
        ],
      ),
    );
  }
}
