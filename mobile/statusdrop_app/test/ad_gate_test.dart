import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/services/ads_service.dart';
import 'package:statusdrop/widgets/ad_gate.dart';

class _FakeAds extends AdsService {
  _FakeAds({
    this.configured = true,
    this.passUntil,
    this.outcome = AdOutcome.completed,
  });

  bool configured;
  DateTime? passUntil;
  AdOutcome outcome;
  int shows = 0;
  bool? consent;

  AdsStatus get _status => AdsStatus(
    configured: configured,
    passUntil: passUntil,
    consentAsked: consent != null,
  );

  @override
  Future<AdsStatus> status() async => _status;

  @override
  Future<void> setConsent({required bool personalised}) async =>
      consent = personalised;

  @override
  Future<(AdOutcome, AdsStatus)> showRewarded() async {
    shows += 1;
    if (outcome == AdOutcome.completed) {
      passUntil = DateTime.now().add(const Duration(hours: 24));
    }
    return (outcome, _status);
  }
}

Widget _app(AdsService ads) => MaterialApp(
  builder: (context, child) => AdGate(ads: ads, child: child!),
  home: const Scaffold(body: Text('home')),
);

void main() {
  setUp(() => Edition.current = Edition.max);
  tearDown(() => Edition.current = Edition.global);

  testWidgets('the Play build never shows the ad page', (tester) async {
    Edition.current = Edition.global;
    final ads = _FakeAds();
    await tester.pumpWidget(_app(ads));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(find.text('We need your support'), findsNothing);
  });

  testWidgets(
    'MAX without a pass: the support page, then the app after the ad',
    (tester) async {
      final ads = _FakeAds();
      await tester.pumpWidget(_app(ads));
      await tester.pumpAndSettle();
      expect(find.text('We need your support'), findsOneWidget);
      expect(find.text('home'), findsNothing);
      // First time: personalised ads is asked, and off by default.
      expect(find.text('Personalised ads'), findsOneWidget);
      await tester.tap(find.text('Watch 1 ad'));
      await tester.pumpAndSettle();
      expect(ads.shows, 1);
      expect(ads.consent, isFalse);
      expect(find.text('home'), findsOneWidget);
    },
  );

  testWidgets('MAX with an active pass opens straight away', (tester) async {
    final ads = _FakeAds(
      passUntil: DateTime.now().add(const Duration(hours: 3)),
    );
    await tester.pumpWidget(_app(ads));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(find.text('We need your support'), findsNothing);
  });

  testWidgets('an ad closed early keeps the page, with a note', (tester) async {
    final ads = _FakeAds(outcome: AdOutcome.skipped);
    await tester.pumpWidget(_app(ads));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Watch 1 ad'));
    await tester.pumpAndSettle();
    expect(find.text('We need your support'), findsOneWidget);
    expect(find.textContaining('closed before the end'), findsOneWidget);
  });

  testWidgets('no ad available: the app opens anyway', (tester) async {
    final ads = _FakeAds(outcome: AdOutcome.unavailable);
    await tester.pumpWidget(_app(ads));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Watch 1 ad'));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
  });

  testWidgets('ads not set up (no Game ID): no page at all', (tester) async {
    final ads = _FakeAds(configured: false);
    await tester.pumpWidget(_app(ads));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
  });
}
