import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';

enum _Drag { none, start, end, move, scroll }

/// A horizontally scrollable waveform of a whole song with a translucent
/// selection window on it.
///
/// * Drag the left or right edge to change where the part starts or ends
///   (each on its own; the length stays between [minSeconds] and
///   [maxSeconds]).
/// * Drag inside the window to move it along the song; its length stays.
/// * Drag anywhere else to scroll through the song (with a fling).
/// * Dragging an edge or the window towards the side scrolls the song.
class MusicRangeSelector extends StatefulWidget {
  const MusicRangeSelector({
    super.key,
    required this.levels,
    required this.levelsPerSecond,
    required this.songSeconds,
    required this.start,
    required this.end,
    required this.onChanged,
    this.onChangeStart,
    this.onChangeEnd,
    this.minSeconds = 1,
    this.maxSeconds = 29,
    this.playhead,
    this.height = 128,
  });

  final List<double> levels;
  final int levelsPerSecond;
  final double songSeconds;
  final double start;
  final double end;
  final double minSeconds;
  final double maxSeconds;

  /// Where the preview is playing, in seconds, or null.
  final double? playhead;
  final double height;

  final void Function(double start, double end) onChanged;
  final VoidCallback? onChangeStart;
  final void Function(double start, double end)? onChangeEnd;

  @override
  State<MusicRangeSelector> createState() => _MusicRangeSelectorState();
}

class _MusicRangeSelectorState extends State<MusicRangeSelector>
    with TickerProviderStateMixin {
  static const _pad = 18.0;
  static const _handleSlop = 26.0;
  static const _edgeZone = 40.0;

  late final AnimationController _fling = AnimationController.unbounded(
    vsync: this,
  )..addListener(() => _setScroll(_fling.value));
  late final Ticker _autoScroll = createTicker(_onAutoScroll);

  double _scroll = 0;
  double _viewWidth = 0;
  double _pps = 10; // pixels per second
  bool _placed = false;

  _Drag _drag = _Drag.none;
  // The dragged edge (or the window's start), in seconds.
  double _raw = 0;
  double _lastX = 0;

  double get _maxScroll =>
      math.max(0, widget.songSeconds * _pps + 2 * _pad - _viewWidth);

  double _xOf(double seconds) => _pad + seconds * _pps - _scroll;

  @override
  void dispose() {
    _fling.dispose();
    _autoScroll.dispose();
    super.dispose();
  }

  void _layout(double width) {
    if (width == _viewWidth) return;
    _viewWidth = width;
    final usable = math.max(1.0, width - 2 * _pad);
    // A short song fits on screen. A long one scrolls, with the longest
    // part taking most of the width.
    _pps = widget.songSeconds <= widget.maxSeconds / 0.85
        ? usable / widget.songSeconds
        : usable * 0.85 / widget.maxSeconds;
    if (!_placed) {
      _placed = true;
      final windowWidth = (widget.end - widget.start) * _pps;
      _scroll = (widget.start * _pps - (usable - windowWidth) / 2).clamp(
        0.0,
        _maxScroll,
      );
    } else {
      _scroll = _scroll.clamp(0.0, _maxScroll);
    }
  }

  void _setScroll(double value) {
    final clamped = value.clamp(0.0, _maxScroll);
    if (clamped == _scroll) {
      if (_fling.isAnimating && (value < 0 || value > _maxScroll)) {
        _fling.stop();
      }
      return;
    }
    setState(() => _scroll = clamped);
  }

  void _onDragStart(DragStartDetails details) {
    _fling.stop();
    final x = details.localPosition.dx;
    final startX = _xOf(widget.start);
    final endX = _xOf(widget.end);
    final toStart = (x - startX).abs();
    final toEnd = (x - endX).abs();
    if (toStart <= _handleSlop && toStart <= toEnd) {
      _drag = _Drag.start;
      _raw = widget.start;
    } else if (toEnd <= _handleSlop) {
      _drag = _Drag.end;
      _raw = widget.end;
    } else if (x > startX && x < endX) {
      _drag = _Drag.move;
      _raw = widget.start;
    } else {
      _drag = _Drag.scroll;
    }
    _lastX = x;
    if (_drag != _Drag.scroll) widget.onChangeStart?.call();
  }

  void _onDragUpdate(DragUpdateDetails details) {
    _lastX = details.localPosition.dx;
    if (_drag == _Drag.scroll) {
      _setScroll(_scroll - details.delta.dx);
      return;
    }
    _shift(details.delta.dx / _pps);
    final nearEdge = _lastX < _edgeZone || _lastX > _viewWidth - _edgeZone;
    if (nearEdge && !_autoScroll.isActive) _autoScroll.start();
    if (!nearEdge && _autoScroll.isActive) _autoScroll.stop();
  }

  void _onDragEnd(DragEndDetails details) {
    _autoScroll.stop();
    final drag = _drag;
    _drag = _Drag.none;
    if (drag == _Drag.scroll) {
      final velocity = details.primaryVelocity ?? 0;
      if (velocity.abs() > 50) {
        _fling.value = _scroll;
        _fling.animateWith(
          ClampingScrollSimulation(position: _scroll, velocity: -velocity),
        );
      }
      return;
    }
    if (drag != _Drag.none) widget.onChangeEnd?.call(widget.start, widget.end);
  }

  /// While a finger holds an edge or the window near the side, scroll and
  /// carry the selection along.
  void _onAutoScroll(Duration _) {
    final distance = _lastX < _edgeZone
        ? -(_edgeZone - _lastX)
        : _lastX > _viewWidth - _edgeZone
        ? _lastX - (_viewWidth - _edgeZone)
        : 0.0;
    if (distance == 0) return;
    final before = _scroll;
    _setScroll(_scroll + distance.sign * math.min(14, distance.abs() / 3 + 2));
    final moved = _scroll - before;
    if (moved != 0) _shift(moved / _pps);
  }

  /// Moves the dragged edge (or the whole window) by [seconds].
  void _shift(double seconds) {
    _raw += seconds;
    final song = widget.songSeconds;
    final minLength = math.min(widget.minSeconds, song);
    var start = widget.start;
    var end = widget.end;
    // At a limit the handle stops; it follows again as soon as the finger
    // comes back (no dead zone).
    switch (_drag) {
      case _Drag.start:
        start = _raw.clamp(
          math.max(0.0, end - widget.maxSeconds),
          end - minLength,
        );
        _raw = start;
      case _Drag.end:
        end = _raw.clamp(
          start + minLength,
          math.min(song, start + widget.maxSeconds),
        );
        _raw = end;
      case _Drag.move:
        final length = end - start;
        start = _raw.clamp(0.0, song - length);
        end = start + length;
        _raw = start;
      case _Drag.scroll:
      case _Drag.none:
        return;
    }
    if (start != widget.start || end != widget.end) {
      widget.onChanged(start, end);
    }
  }

  /// Screen readers: move the whole window a second at a time.
  void _nudge(double seconds) {
    final length = widget.end - widget.start;
    final start = (widget.start + seconds).clamp(
      0.0,
      widget.songSeconds - length,
    );
    widget.onChanged(start, start + length);
    widget.onChangeEnd?.call(start, start + length);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return LayoutBuilder(
      builder: (context, constraints) {
        _layout(constraints.maxWidth);
        return Semantics(
          label:
              'Music part from ${_clock(widget.start)} to ${_clock(widget.end)}',
          value: '${(widget.end - widget.start).toStringAsFixed(1)} seconds',
          increasedValue: 'later',
          decreasedValue: 'earlier',
          onIncrease: () => _nudge(1),
          onDecrease: () => _nudge(-1),
          child: Listener(
            onPointerDown: (_) => _fling.stop(),
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              dragStartBehavior: DragStartBehavior.down,
              onHorizontalDragStart: _onDragStart,
              onHorizontalDragUpdate: _onDragUpdate,
              onHorizontalDragEnd: _onDragEnd,
              onHorizontalDragCancel: () {
                _autoScroll.stop();
                _drag = _Drag.none;
              },
              child: CustomPaint(
                size: Size(constraints.maxWidth, widget.height),
                painter: _WaveformPainter(
                  levels: widget.levels,
                  levelsPerSecond: widget.levelsPerSecond,
                  songSeconds: widget.songSeconds,
                  pps: _pps,
                  pad: _pad,
                  scroll: _scroll,
                  start: widget.start,
                  end: widget.end,
                  playhead: widget.playhead,
                  barColor: scheme.onSurfaceVariant.withValues(alpha: 0.38),
                  selectedBarColor: scheme.primary,
                  windowColor: scheme.primary.withValues(alpha: 0.16),
                  edgeColor: scheme.primary,
                  gripColor: scheme.onPrimary,
                  playheadColor: scheme.onSurface,
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

String _clock(double seconds) {
  final whole = seconds.floor();
  final tenths = ((seconds - whole) * 10).floor();
  return '${whole ~/ 60}:${(whole % 60).toString().padLeft(2, '0')}.$tenths';
}

class _WaveformPainter extends CustomPainter {
  _WaveformPainter({
    required this.levels,
    required this.levelsPerSecond,
    required this.songSeconds,
    required this.pps,
    required this.pad,
    required this.scroll,
    required this.start,
    required this.end,
    required this.playhead,
    required this.barColor,
    required this.selectedBarColor,
    required this.windowColor,
    required this.edgeColor,
    required this.gripColor,
    required this.playheadColor,
  });

  final List<double> levels;
  final int levelsPerSecond;
  final double songSeconds;
  final double pps;
  final double pad;
  final double scroll;
  final double start;
  final double end;
  final double? playhead;
  final Color barColor;
  final Color selectedBarColor;
  final Color windowColor;
  final Color edgeColor;
  final Color gripColor;
  final Color playheadColor;

  static const _barStep = 3.0;
  static const _barWidth = 2.0;

  double _xOf(double seconds) => pad + seconds * pps - scroll;

  @override
  void paint(Canvas canvas, Size size) {
    final mid = size.height / 2;
    final maxBar = size.height * 0.36;
    final bar = Paint()..strokeCap = StrokeCap.round;
    final startX = _xOf(start);
    final endX = _xOf(end);

    // Bars: each shows the loudest moment it covers.
    final firstBar = ((scroll - pad) / _barStep).floor().clamp(0, 1 << 30);
    for (var i = firstBar; ; i++) {
      final contentX = i * _barStep;
      final x = pad + contentX - scroll;
      if (x > size.width) break;
      final from = contentX / pps;
      if (from >= songSeconds) break;
      final to = math.min(songSeconds, (contentX + _barStep) / pps);
      final a = (from * levelsPerSecond).floor();
      final b = math.max(a + 1, (to * levelsPerSecond).ceil());
      var level = 0.0;
      for (var j = a; j < b && j < levels.length; j++) {
        if (levels[j] > level) level = levels[j];
      }
      final h = math.max(1.5, level * maxBar);
      final center = x + _barWidth / 2;
      bar
        ..color = center >= startX && center <= endX
            ? selectedBarColor
            : barColor
        ..strokeWidth = _barWidth;
      canvas.drawLine(Offset(center, mid - h), Offset(center, mid + h), bar);
    }

    // The window.
    final window = RRect.fromRectAndRadius(
      Rect.fromLTRB(startX, 2, endX, size.height - 2),
      const Radius.circular(12),
    );
    canvas.drawRRect(window, Paint()..color = windowColor);
    canvas.drawRRect(
      window,
      Paint()
        ..color = edgeColor
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2,
    );

    // Edge handles with a grip line.
    for (final x in [startX, endX]) {
      final handle = RRect.fromRectAndRadius(
        Rect.fromCenter(
          center: Offset(x, mid),
          width: 14,
          height: size.height * 0.46,
        ),
        const Radius.circular(7),
      );
      canvas.drawRRect(handle, Paint()..color = edgeColor);
      canvas.drawLine(
        Offset(x, mid - size.height * 0.11),
        Offset(x, mid + size.height * 0.11),
        Paint()
          ..color = gripColor
          ..strokeWidth = 2
          ..strokeCap = StrokeCap.round,
      );
    }

    final head = playhead;
    if (head != null && head >= start && head <= end) {
      final x = _xOf(head);
      canvas.drawLine(
        Offset(x, 8),
        Offset(x, size.height - 8),
        Paint()
          ..color = playheadColor
          ..strokeWidth = 2
          ..strokeCap = StrokeCap.round,
      );
    }
  }

  @override
  bool shouldRepaint(_WaveformPainter old) =>
      old.scroll != scroll ||
      old.start != start ||
      old.end != end ||
      old.playhead != playhead ||
      old.pps != pps ||
      old.levels != levels ||
      old.selectedBarColor != selectedBarColor;
}
