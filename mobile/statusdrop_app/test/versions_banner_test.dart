import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/widgets/versions_banner.dart';

Widget _banner({bool passActive = false, required List<String> taps}) =>
    MaterialApp(
      home: Scaffold(
        // The home screen is a scrolling list, like this.
        body: SingleChildScrollView(
          child: VersionsBanner(
            passActive: passActive,
            onPass: () => taps.add('pass'),
            onMax: () => taps.add('max'),
            onDismiss: () => taps.add('dismiss'),
          ),
        ),
      ),
    );

void main() {
  testWidgets('two versions, each with its own button, and dismiss', (
    tester,
  ) async {
    final taps = <String>[];
    await tester.pumpWidget(_banner(taps: taps));
    expect(find.text('Use the version that suits you'), findsOneWidget);
    expect(find.text('Google Play'), findsOneWidget);
    expect(find.text('StatusDrop MAX'), findsOneWidget);
    expect(find.text('Open source'), findsNothing);
    expect(find.text('Freemium · this app'), findsOneWidget);
    expect(find.text('Free · 1 ad a day'), findsOneWidget);

    await tester.tap(find.text('Get the pass'));
    await tester.ensureVisible(find.text('About MAX'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('About MAX'));
    await tester.tap(find.byTooltip('Dismiss'));
    expect(taps, ['pass', 'max', 'dismiss']);
  });

  testWidgets('with an active pass the Play button opens the pass', (
    tester,
  ) async {
    await tester.pumpWidget(_banner(passActive: true, taps: []));
    expect(find.text('Your pass'), findsOneWidget);
  });
}
