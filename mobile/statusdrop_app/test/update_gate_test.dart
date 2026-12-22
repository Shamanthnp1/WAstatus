import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/widgets/update_gate.dart';

class _FakeUpdater implements PlayUpdater {
  _FakeUpdater(this.state, {this.accept = false, this.throwOnCheck = false});

  PlayUpdateState state;
  bool accept;
  bool throwOnCheck;
  int checks = 0;
  int updates = 0;

  @override
  Future<PlayUpdateState> check() async {
    checks += 1;
    if (throwOnCheck) throw Exception('not installed from Play');
    return state;
  }

  @override
  Future<bool> runImmediateUpdate() async {
    updates += 1;
    return accept;
  }
}

Widget _app(PlayUpdater updater, {Future<void> Function()? openStore}) =>
    MaterialApp(
      builder: (context, child) =>
          UpdateGate(updater: updater, openStore: openStore, child: child!),
      home: const Scaffold(body: Text('home')),
    );

void main() {
  setUp(() => Edition.current = Edition.global);
  tearDown(() => Edition.current = Edition.global);

  testWidgets('no update: the app opens', (tester) async {
    final updater = _FakeUpdater(PlayUpdateState.none);
    await tester.pumpWidget(_app(updater));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(find.text('Update StatusDrop'), findsNothing);
    expect(updater.updates, 0);
  });

  testWidgets('Play unavailable: the app opens', (tester) async {
    final updater = _FakeUpdater(PlayUpdateState.immediate, throwOnCheck: true);
    await tester.pumpWidget(_app(updater));
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(find.text('Update StatusDrop'), findsNothing);
  });

  testWidgets('update declined: the app is blocked until updated', (
    tester,
  ) async {
    final updater = _FakeUpdater(PlayUpdateState.immediate);
    await tester.pumpWidget(_app(updater));
    await tester.pumpAndSettle();
    expect(updater.updates, 1);
    expect(find.text('Update StatusDrop'), findsOneWidget);
    expect(find.text('home'), findsNothing);

    await tester.tap(find.text('Update now'));
    await tester.pumpAndSettle();
    expect(updater.updates, 2);
    expect(find.text('Update StatusDrop'), findsOneWidget);
  });

  testWidgets('update accepted: Play takes over, no block screen', (
    tester,
  ) async {
    final updater = _FakeUpdater(PlayUpdateState.immediate, accept: true);
    await tester.pumpWidget(_app(updater));
    await tester.pumpAndSettle();
    expect(updater.updates, 1);
    expect(find.text('Update StatusDrop'), findsNothing);
  });

  testWidgets('store-only update: blocked, button opens the Play Store', (
    tester,
  ) async {
    final updater = _FakeUpdater(PlayUpdateState.storeOnly);
    var opened = 0;
    await tester.pumpWidget(_app(updater, openStore: () async => opened += 1));
    await tester.pumpAndSettle();
    expect(find.text('Update StatusDrop'), findsOneWidget);
    expect(find.text('Open Google Play'), findsNothing);
    await tester.tap(find.text('Update now'));
    await tester.pumpAndSettle();
    expect(opened, 1);
    expect(updater.updates, 0);
  });

  testWidgets('MAX edition never asks Play', (tester) async {
    Edition.current = Edition.max;
    final updater = _FakeUpdater(PlayUpdateState.immediate);
    await tester.pumpWidget(_app(updater));
    await tester.pumpAndSettle();
    expect(updater.checks, 0);
    expect(find.text('home'), findsOneWidget);
  });
}
