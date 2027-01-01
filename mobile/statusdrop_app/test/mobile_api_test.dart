import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/models/processed_clip.dart';
import 'package:statusdrop/models/quality_profile.dart';
import 'package:statusdrop/services/mobile_api.dart';

void main() {
  late HttpServer server;
  late Directory temp;
  late ProcessedClip clip;
  final seen = <Map<String, String?>>[];

  setUp(() async {
    seen.clear();
    temp = await Directory.systemTemp.createTemp('statusdrop_api_test');
    final file = File('${temp.path}/statusdrop_part_01.mp4');
    await file.writeAsBytes(List.filled(1000, 7));
    clip = ProcessedClip(
      order: 1,
      path: file.path,
      name: 'statusdrop_part_01.mp4',
      sizeBytes: 1000,
      durationSeconds: 20,
      sha256: 'a' * 64,
    );
    // Answers every upload start like the server does when free delivery is
    // paused and the request has no valid pass.
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      await request.drain<void>();
      seen.add({
        'path': request.uri.path,
        'pass': request.headers.value('X-StatusDrop-Pass'),
        'version': request.headers.value('X-StatusDrop-Version'),
      });
      request.response
        ..statusCode = 402
        ..headers.contentType = ContentType.json
        ..write(jsonEncode({'error': 'Free delivery is paused right now.'}));
      await request.response.close();
    });
  });

  tearDown(() async {
    await server.close(force: true);
    await temp.delete(recursive: true);
  });

  MobileApi api() => MobileApi(baseUri: 'http://127.0.0.1:${server.port}');

  test(
    'the pass goes with the upload start, and 402 means free delivery paused',
    () async {
      final client = api();
      addTearDown(client.close);
      await expectLater(
        client.uploadAndFinalize(
          clips: [clip],
          profile: QualityProfile.hd29,
          passToken: 'purchase-token',
          onProgress: (_, _) {},
        ),
        throwsA(
          isA<MobileApiException>()
              .having((e) => e.isFreeDeliveryPaused, 'free paused', isTrue)
              .having((e) => e.isRetryable, 'retryable', isFalse)
              .having(
                (e) => e.message,
                'message',
                'Free delivery is paused right now.',
              ),
        ),
      );
      // Not retried: the message shows at once.
      expect(seen, hasLength(1));
      expect(seen.single['path'], '/api/mobile/sessions');
      expect(seen.single['pass'], 'purchase-token');
      expect(seen.single['version'], isNotNull);
    },
  );

  test('without a pass no pass header is sent', () async {
    final client = api();
    addTearDown(client.close);
    await expectLater(
      client.uploadAndFinalize(
        clips: [clip],
        profile: QualityProfile.hd29,
        onProgress: (_, _) {},
      ),
      throwsA(isA<MobileApiException>()),
    );
    expect(seen.single['pass'], isNull);
  });
}
