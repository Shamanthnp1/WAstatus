import 'package:flutter/material.dart';

import '../services/pass_service.dart';

const _months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/// When the daily codes reset: 00:00 UTC (the server's QUOTA_TZ), as a time
/// of day in the phone's own time zone, for example "5:30 AM" or "08:00".
String codesResetTime(BuildContext context, {DateTime? now}) {
  final utc = (now ?? DateTime.now()).toUtc();
  final nextReset = DateTime.utc(utc.year, utc.month, utc.day + 1).toLocal();
  return MaterialLocalizations.of(context).formatTimeOfDay(
    TimeOfDay.fromDateTime(nextReset),
    alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
  );
}

String _date(DateTime? value) {
  if (value == null) return '';
  final d = value.toLocal();
  return '${d.day} ${_months[d.month - 1]} ${d.year}';
}

/// One line on the home screen: the free limit, or the active pass. Tapping
/// it opens [showPassSheet].
class PassCard extends StatelessWidget {
  const PassCard({super.key, required this.service, required this.onOpen});

  final PassService service;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: service,
      builder: (context, _) {
        final scheme = Theme.of(context).colorScheme;
        final status = service.status;
        final String title;
        final String subtitle;
        if (service.active && status != null) {
          title = 'Pass active until ${_date(status.expiresAt)}';
          subtitle =
              '${status.leftToday} of ${status.dailyLimit} codes left today';
        } else if (service.pending) {
          title = 'Pass payment pending';
          subtitle = 'It starts when Google Play confirms the payment.';
        } else {
          title = '$freeDailyCodes free codes a day';
          subtitle =
              'Need more? The 1-month pass gives $passDailyCodes codes a day.';
        }
        return Card(
          margin: EdgeInsets.zero,
          child: ListTile(
            onTap: onOpen,
            leading: Icon(
              service.active
                  ? Icons.workspace_premium_rounded
                  : Icons.confirmation_number_outlined,
              color: scheme.primary,
            ),
            title: Text(title),
            subtitle: Text(subtitle),
            trailing: const Icon(Icons.chevron_right_rounded),
          ),
        );
      },
    );
  }
}

Future<void> showPassSheet(BuildContext context, PassService service) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    builder: (context) => _PassSheet(service: service),
  );
}

class _PassSheet extends StatelessWidget {
  const _PassSheet({required this.service});

  final PassService service;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ListenableBuilder(
      listenable: service,
      builder: (context, _) {
        final status = service.status;
        final offer = service.offer;
        final active = service.active && status != null;
        final rows = <(IconData, String)>[
          if (active) ...[
            (
              Icons.event_available_rounded,
              'Active until ${_date(status.expiresAt)}.',
            ),
            (
              Icons.confirmation_number_outlined,
              '${status.leftToday} of ${status.dailyLimit} codes left today. They reset every day at ${codesResetTime(context)} (your time).',
            ),
            (
              Icons.phone_android_rounded,
              'Used on ${status.numbersUsed} of ${status.numbersLimit} WhatsApp numbers.',
            ),
          ] else ...[
            (
              Icons.confirmation_number_outlined,
              'Without a pass: $freeDailyCodes codes a day for each WhatsApp number. They reset every day at ${codesResetTime(context)} (your time).',
            ),
            (
              Icons.workspace_premium_rounded,
              'With the pass: $passDailyCodes codes a day for 1 month, on up to $passWhatsAppNumbers WhatsApp numbers.',
            ),
          ],
          (
            Icons.call_split_rounded,
            'All split parts of one video count as one code.',
          ),
          (Icons.autorenew_rounded, 'Pay once. It does not renew by itself.'),
        ];
        final String buttonLabel;
        if (offer == null) {
          buttonLabel = service.available
              ? 'Loading the price…'
              : 'Not available on this phone';
        } else if (active) {
          buttonLabel = 'Add 1 more month · ${offer.price}';
        } else {
          buttonLabel = 'Get the pass · ${offer.price}';
        }
        return SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 28),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                active ? 'Your 1-month pass' : '1-month pass',
                style: theme.textTheme.headlineSmall,
              ),
              const SizedBox(height: 16),
              if (service.pending) ...[
                Text(
                  'Payment pending. Your pass starts when Google Play confirms the payment.',
                  style: theme.textTheme.bodyLarge,
                ),
                const SizedBox(height: 16),
              ],
              for (final (icon, text) in rows)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(icon, size: 22, color: theme.colorScheme.primary),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(text, style: theme.textTheme.bodyMedium),
                      ),
                    ],
                  ),
                ),
              if (service.message != null) ...[
                const SizedBox(height: 4),
                Text(
                  service.message!,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.error,
                  ),
                ),
              ],
              const SizedBox(height: 16),
              FilledButton.icon(
                onPressed:
                    offer == null ||
                        service.buying ||
                        service.checking ||
                        service.pending
                    ? null
                    : service.buy,
                icon: service.buying || service.checking
                    ? const SizedBox.square(
                        dimension: 18,
                        child: CircularProgressIndicator(strokeWidth: 2.5),
                      )
                    : const Icon(Icons.shopping_bag_outlined),
                label: Text(buttonLabel),
              ),
              const SizedBox(height: 12),
              Text(
                'Paid through Google Play. The pass belongs to the Google account on this phone, so it comes back if you reinstall StatusDrop or move to a new phone.',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
