import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/models/photo_music.dart';
import 'package:statusdrop/models/video_source.dart';
import 'package:statusdrop/widgets/music_range_selector.dart';

/// A 120-second song, the window at 10–30 s, on a 400 px wide screen.
class _Harness extends StatefulWidget {
  const _Harness({required this.changes, required this.ends});

  final List<(double, double)> changes;
  final List<(double, double)> ends;

  @override
  State<_Harness> createState() => _HarnessState();
}

class _HarnessState extends State<_Harness> {
  double start = 10;
  double end = 30;

  @override
  Widget build(BuildContext context) => MaterialApp(
    home: Scaffold(
      body: Center(
        child: SizedBox(
          width: 400,
          child: MusicRangeSelector(
            levels: List.generate(120 * 20, (i) => (i % 17) / 17),
            levelsPerSecond: 20,
            songSeconds: 120,
            start: start,
            end: end,
            onChanged: (s, e) {
              widget.changes.add((s, e));
              setState(() {
                start = s;
                end = e;
              });
            },
            onChangeEnd: (s, e) => widget.ends.add((s, e)),
          ),
        ),
      ),
    ),
  );
}

void main() {
  // 120 s song, longest part 29 s: 29 s fills 85% of (400 - 2 * 18) px.
  const pps = (400 - 36) * 0.85 / 29;

  Future<(Offset, _HarnessState)> pump(
    WidgetTester tester,
    List<(double, double)> changes,
    List<(double, double)> ends,
  ) async {
    await tester.pumpWidget(_Harness(changes: changes, ends: ends));
    final box = tester.getRect(find.byType(MusicRangeSelector));
    return (box.topLeft, tester.state<_HarnessState>(find.byType(_Harness)));
  }

  testWidgets('dragging inside the window moves it and keeps its length', (
    tester,
  ) async {
    final changes = <(double, double)>[];
    final ends = <(double, double)>[];
    final (_, state) = await pump(tester, changes, ends);
    final box = tester.getRect(find.byType(MusicRangeSelector));
    await tester.dragFrom(box.center, const Offset(60, 0));
    await tester.pumpAndSettle();
    expect(state.end - state.start, closeTo(20, 1e-9));
    expect(state.start, greaterThan(10));
    expect(ends, isNotEmpty);
  });

  testWidgets('dragging an edge changes only that end, within 1–29 s', (
    tester,
  ) async {
    final changes = <(double, double)>[];
    final ends = <(double, double)>[];
    final (_, state) = await pump(tester, changes, ends);
    // The window is centred on screen at first: find its right edge.
    final box = tester.getRect(find.byType(MusicRangeSelector));
    final windowWidth = 20 * pps;
    final rightEdge = Offset(box.center.dx + windowWidth / 2, box.center.dy);
    await tester.dragFrom(rightEdge, const Offset(-30, 0));
    await tester.pumpAndSettle();
    expect(state.start, 10);
    expect(state.end, lessThan(30));

    // Can't make it longer than 29 s.
    final newRight = Offset(
      box.center.dx + windowWidth / 2 - 30,
      box.center.dy,
    );
    await tester.dragFrom(newRight, const Offset(300, 0));
    await tester.pumpAndSettle();
    expect(state.end - state.start, lessThanOrEqualTo(29 + 1e-9));
    expect(state.start, 10);
  });

  testWidgets('dragging outside the window scrolls, not selects', (
    tester,
  ) async {
    final changes = <(double, double)>[];
    final ends = <(double, double)>[];
    final (_, state) = await pump(tester, changes, ends);
    final box = tester.getRect(find.byType(MusicRangeSelector));
    await tester.dragFrom(
      Offset(box.right - 20, box.center.dy),
      const Offset(-120, 0),
    );
    await tester.pumpAndSettle();
    expect(changes, isEmpty);
    expect(state.start, 10);
    expect(state.end, 30);
  });

  test('photo length follows its music; 5 s without', () {
    const photo = VideoSource(
      id: '1',
      path: '/p.jpg',
      name: 'p.jpg',
      sizeBytes: 10,
      isPhoto: true,
    );
    expect(photo.photoSeconds, 5);
    final withMusic = photo.withMusic(
      const PhotoMusic(
        path: '/s.mp3',
        name: 's.mp3',
        songSeconds: 200,
        startSeconds: 12,
        endSeconds: 33.5,
      ),
    );
    expect(withMusic.photoSeconds, 21.5);
    expect((withMusic.toMap()['music']! as Map)['startSeconds'], 12);
    expect(withMusic.withMusic(null).toMap().containsKey('music'), isFalse);
  });

  test('a new song starts with its first 29 seconds', () {
    final long = PhotoMusic.fromPicked({
      'path': '/a.mp3',
      'name': 'a.mp3',
      'durationSeconds': 200.0,
    });
    expect(long.startSeconds, 0);
    expect(long.endSeconds, 29);
    final short = PhotoMusic.fromPicked({
      'path': '/b.mp3',
      'name': 'b.mp3',
      'durationSeconds': 12.0,
    });
    expect(short.endSeconds, 12);
  });
}
