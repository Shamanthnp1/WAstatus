import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/models/quality_profile.dart';
import 'package:statusdrop/models/self_host.dart';

void main() {
  late Edition original;

  setUp(() => original = Edition.current);
  tearDown(() => Edition.current = original);

  group('global (Play) edition', () {
    setUp(() => Edition.current = Edition.global);

    test('defaults to the StatusDrop number', () {
      expect(DeliveryMode.defaultMode, DeliveryMode.statusDrop);
      expect(const SelfHostSettings().mode, DeliveryMode.statusDrop);
      expect(SelfHostSettings.fromJson(null).mode, DeliveryMode.statusDrop);
      expect(DeliveryMode.fromId('statusdrop'), DeliveryMode.statusDrop);
      expect(DeliveryMode.fromId('unknown'), DeliveryMode.statusDrop);
    });

    test('lists every delivery method', () {
      expect(DeliveryMode.available, DeliveryMode.values);
    });

    test('hides 1080p without splitting', () {
      expect(
        QualityProfile.videoProfiles,
        isNot(contains(QualityProfile.hd90)),
      );
      expect(QualityProfile.videoProfiles, [
        QualityProfile.hd29,
        QualityProfile.long59,
      ]);
    });
  });

  group('MAX edition', () {
    setUp(() => Edition.current = Edition.max);

    test('defaults to the own number', () {
      expect(DeliveryMode.defaultMode, DeliveryMode.ownNumber);
      expect(const SelfHostSettings().mode, DeliveryMode.ownNumber);
      expect(SelfHostSettings.fromJson(null).mode, DeliveryMode.ownNumber);
    });

    test('turns a saved StatusDrop number choice into the own number', () {
      expect(DeliveryMode.fromId('statusdrop'), DeliveryMode.ownNumber);
      expect(DeliveryMode.fromId('unknown'), DeliveryMode.ownNumber);
      expect(DeliveryMode.fromId('second'), DeliveryMode.secondNumber);

      final saved = SelfHostSettings.fromJson(
        '{"mode":"statusdrop","linkedNumber":"919876543210"}',
      );
      expect(saved.mode, DeliveryMode.ownNumber);
      expect(saved.linkedNumber, '919876543210');
      expect(
        const SelfHostSettings(mode: DeliveryMode.statusDrop).mode,
        DeliveryMode.ownNumber,
      );
    });

    test('offers only the self-host methods', () {
      expect(DeliveryMode.available, [
        DeliveryMode.ownNumber,
        DeliveryMode.secondNumber,
      ]);
      expect(DeliveryMode.available, isNot(contains(DeliveryMode.statusDrop)));
    });

    test('keeps a chosen method through copyWith', () {
      final settings = const SelfHostSettings().copyWith(
        mode: DeliveryMode.secondNumber,
      );
      expect(settings.mode, DeliveryMode.secondNumber);
      expect(
        settings.copyWith(linkedNumber: '1').mode,
        DeliveryMode.secondNumber,
      );
    });

    test('offers 1080p without splitting', () {
      expect(QualityProfile.videoProfiles, contains(QualityProfile.hd90));
      expect(QualityProfile.videoProfiles, [
        QualityProfile.hd29,
        QualityProfile.hd90,
        QualityProfile.long59,
      ]);
    });
  });
}
