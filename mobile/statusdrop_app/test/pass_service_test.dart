import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/models/pass_status.dart';
import 'package:statusdrop/services/mobile_api.dart';
import 'package:statusdrop/services/pass_service.dart';
import 'package:statusdrop/widgets/pass_sheet.dart';

class _FakeBilling implements PassBilling {
  final controller = StreamController<List<PassPurchase>>.broadcast();
  List<PassPurchase> owned = const [];
  bool available = true;
  int buys = 0;
  final finished = <String>[];

  @override
  Stream<List<PassPurchase>> get purchases => controller.stream;

  @override
  Future<bool> isAvailable() async => available;

  @override
  Future<PassOffer?> loadOffer() async => const PassOffer(price: '₹190.00');

  @override
  Future<void> restore() async {
    if (owned.isNotEmpty) controller.add(owned);
  }

  @override
  Future<bool> buy(PassOffer offer) async {
    buys += 1;
    return true;
  }

  @override
  Future<void> finish(PassPurchase purchase) async =>
      finished.add(purchase.token);
}

class _FakeApi extends MobileApi {
  _FakeApi(this.answer);

  PassStatus Function(String token) answer;
  final checked = <String>[];

  final codes = <String?>[];

  @override
  Future<PassStatus> checkPass(
    String purchaseToken, {
    String? activationCode,
  }) async {
    checked.add(purchaseToken);
    codes.add(activationCode);
    return answer(purchaseToken);
  }
}

PassStatus _active() => PassStatus(
  active: true,
  expiresAt: DateTime(2027, 2, 10),
  leftToday: 17,
  dailyLimit: 20,
  numbersUsed: 1,
  numbersLimit: 2,
);

Future<void> _settle() => Future<void>.delayed(Duration.zero);

void main() {
  setUp(() => Edition.current = Edition.global);
  tearDown(() => Edition.current = Edition.global);

  test('a pass the Google account owns is confirmed by the server', () async {
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'owned-token', state: PassPurchaseState.restored),
      ];
    final api = _FakeApi((_) => _active());
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    await _settle();
    expect(api.checked, ['owned-token']);
    expect(pass.active, isTrue);
    expect(pass.passToken, 'owned-token');
    expect(pass.status!.leftToday, 17);
    expect(billing.finished, ['owned-token']);
    expect(pass.offer!.price, '₹190.00');
  });

  test(
    'the server, not the app, decides: an ended pass is not active',
    () async {
      final billing = _FakeBilling();
      final api = _FakeApi((_) => const PassStatus(active: false));
      final pass = PassService(api: api, billing: billing);
      await pass.start();
      billing.controller.add(const [
        PassPurchase(token: 'old', state: PassPurchaseState.purchased),
      ]);
      await _settle();
      await _settle();
      expect(pass.active, isFalse);
      expect(pass.message, contains('ended'));
      expect(billing.finished, isEmpty);
    },
  );

  test('a pass stops showing as active once its end date passes', () async {
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'tok', state: PassPurchaseState.restored),
      ];
    final api = _FakeApi(
      (_) => PassStatus(
        active: true,
        expiresAt: DateTime.now().subtract(const Duration(minutes: 1)),
      ),
    );
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    await _settle();
    expect(pass.active, isFalse);
  });

  test('a pass bought while a code shows is sent with that code', () async {
    final billing = _FakeBilling();
    final api = _FakeApi(
      (_) => PassStatus(
        active: true,
        expiresAt: DateTime.now().add(const Duration(days: 30)),
        coveredCode: 'ABC123XYZ',
        coveredCodeExpiresAt: DateTime.utc(2030),
      ),
    );
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    pass.currentCode = 'ABC123XYZ';
    billing.controller.add(const [
      PassPurchase(token: 'new', state: PassPurchaseState.purchased),
    ]);
    await _settle();
    await _settle();
    expect(api.codes, ['ABC123XYZ']);
    expect(pass.status!.coveredCode, 'ABC123XYZ');
  });

  test('refresh shows the server\'s new count for today', () async {
    var left = 20;
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'tok', state: PassPurchaseState.restored),
      ];
    final api = _FakeApi(
      (_) => PassStatus(
        active: true,
        expiresAt: DateTime.now().add(const Duration(days: 30)),
        leftToday: left,
      ),
    );
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    await _settle();
    expect(pass.status!.leftToday, 20);
    left = 19;
    await pass.refresh();
    expect(pass.status!.leftToday, 19);
  });

  test('a pending payment shows as pending until Play confirms it', () async {
    final billing = _FakeBilling();
    final pass = PassService(api: _FakeApi((_) => _active()), billing: billing);
    await pass.start();
    billing.controller.add(const [
      PassPurchase(token: 't', state: PassPurchaseState.pending),
    ]);
    await _settle();
    expect(pass.pending, isTrue);
    expect(pass.active, isFalse);
  });

  test('a server problem keeps the token so uploads can still try', () async {
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'tok', state: PassPurchaseState.restored),
      ];
    final api = _FakeApi(
      (_) => throw const MobileApiException('Could not connect to StatusDrop.'),
    );
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    await _settle();
    expect(pass.passToken, 'tok');
    expect(pass.message, 'Could not connect to StatusDrop.');
  });

  test('the count after an upload updates codes left today', () async {
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'tok', state: PassPurchaseState.restored),
      ];
    final pass = PassService(api: _FakeApi((_) => _active()), billing: billing);
    await pass.start();
    await _settle();
    pass.noteUsage(const PassStatus(active: true, leftToday: 16));
    expect(pass.status!.leftToday, 16);
    expect(pass.status!.numbersUsed, 1);
  });

  test('MAX never talks to Google Play billing', () async {
    Edition.current = Edition.max;
    final billing = _FakeBilling();
    final api = _FakeApi((_) => _active());
    final pass = PassService(api: api, billing: billing);
    await pass.start();
    expect(pass.available, isFalse);
    expect(pass.offer, isNull);
  });

  testWidgets('card and sheet: free limit, price, and buying', (tester) async {
    final billing = _FakeBilling();
    final pass = PassService(api: _FakeApi((_) => _active()), billing: billing);
    await tester.runAsync(pass.start);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => PassCard(
              service: pass,
              onOpen: () => showPassSheet(context, pass),
            ),
          ),
        ),
      ),
    );
    expect(find.text('2 free codes a day'), findsOneWidget);
    await tester.tap(find.byType(PassCard));
    await tester.pumpAndSettle();
    expect(find.text('1-month pass'), findsOneWidget);
    expect(find.textContaining('20 codes a day for 1 month'), findsOneWidget);
    expect(find.textContaining('up to 2 WhatsApp numbers'), findsOneWidget);
    await tester.tap(find.text('Get the pass · ₹190.00'));
    await tester.pumpAndSettle();
    expect(billing.buys, 1);
  });

  testWidgets('the reset time is 00:00 UTC shown in local time', (
    tester,
  ) async {
    late String shown;
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) {
            shown = codesResetTime(
              context,
              now: DateTime.utc(2027, 1, 10, 15, 0),
            );
            return const SizedBox();
          },
        ),
      ),
    );
    final local = DateTime.utc(2027, 1, 11).toLocal();
    final context = tester.element(find.byType(SizedBox));
    expect(
      shown,
      MaterialLocalizations.of(
        context,
      ).formatTimeOfDay(TimeOfDay.fromDateTime(local)),
    );
  });

  testWidgets('card shows an active pass', (tester) async {
    final billing = _FakeBilling()
      ..owned = const [
        PassPurchase(token: 'tok', state: PassPurchaseState.restored),
      ];
    final pass = PassService(api: _FakeApi((_) => _active()), billing: billing);
    await tester.runAsync(() async {
      await pass.start();
      await _settle();
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PassCard(service: pass, onOpen: () {}),
        ),
      ),
    );
    expect(find.text('Pass active until 10 Feb 2027'), findsOneWidget);
    expect(find.text('17 of 20 codes left today'), findsOneWidget);
  });
}
