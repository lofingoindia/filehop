import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:flutter/services.dart';

import 'protocol.dart';

/// Set to `true` to run the app with built-in sample computers, files and
/// downloads (no real connection needed) so every screen can be reviewed.
/// Set to `false` for the real app.
const bool demoMode = true;

/// An in-memory stand-in for the native bridge, used only when [demoMode] is on.
class DemoFileHop extends FileHop {
  DemoFileHop() {
    final now = DateTime.now().millisecondsSinceEpoch;
    int ago(int minutes) => now - minutes * 60 * 1000;
    _computers = [
      _Computer('a' * 32, 'Aditya’s Laptop', '192.168.1.24', ago(2), true),
      _Computer('b' * 32, 'Office PC', '192.168.1.37', ago(45), true),
      _Computer('c' * 32, 'Studio iMac', '192.168.1.52', ago(60 * 26), false),
    ];
    _files = {
      'a' * 32: [
        _file(1, 'Q3 Report.pdf', 'application/pdf', 2400000, 3, 4),
        _file(2, 'Beach Trip.jpg', 'image/jpeg', 4800000, 1, 30),
        _file(3, 'Meeting Notes.txt', 'text/plain', 8200, 7, 90),
        _file(
          4,
          'Budget 2026.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          310000,
          2,
          60 * 5,
        ),
        _file(5, 'Project Demo.mp4', 'video/mp4', 184000000, 1, 60 * 20),
        _file(
          6,
          'Invoice March.pdf',
          'application/pdf',
          120000,
          1,
          60 * 30,
          status: 'missing',
        ),
        _file(
          7,
          'Archive.zip',
          'application/zip',
          52000000,
          1,
          60 * 48,
          status: 'paused',
        ),
      ],
      'b' * 32: [
        _file(11, 'Design Mockup.png', 'image/png', 1900000, 5, 12),
        _file(
          12,
          'Contract Draft.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          86000,
          4,
          120,
        ),
        _file(13, 'Standup Recording.mp3', 'audio/mpeg', 9800000, 1, 60 * 8),
        _file(14, 'Release Notes.txt', 'text/plain', 3100, 12, 60 * 26),
      ],
      'c' * 32: [_file(21, 'Logo Final.png', 'image/png', 640000, 2, 60 * 30)],
    };
    _downloads = [
      _Dl(
        1,
        'Project Demo.mp4',
        'Aditya’s Laptop',
        184000000,
        'downloading',
        bytes: 61000000,
        rate: 6200000,
        startedAt: ago(1),
      ),
      _Dl(
        2,
        'Beach Trip.jpg',
        'Aditya’s Laptop',
        4800000,
        'verifying',
        bytes: 4800000,
        startedAt: ago(1),
      ),
      _Dl(
        3,
        'Q3 Report.pdf',
        'Aditya’s Laptop',
        2400000,
        'completed',
        bytes: 2400000,
        startedAt: ago(15),
        completedAt: ago(14),
      ),
      _Dl(
        4,
        'Design Mockup.png',
        'Office PC',
        1900000,
        'completed',
        bytes: 1900000,
        startedAt: ago(60 * 3),
        completedAt: ago(60 * 3 - 1),
      ),
      _Dl(
        5,
        'Archive.zip',
        'Aditya’s Laptop',
        52000000,
        'paused',
        bytes: 18000000,
        startedAt: ago(60 * 5),
      ),
      _Dl(
        6,
        'Standup Recording.mp3',
        'Office PC',
        9800000,
        'failed',
        bytes: 2100000,
        startedAt: ago(60 * 9),
        error: 'The computer went offline during the download.',
      ),
      _Dl(
        7,
        'Release Notes.txt',
        'Office PC',
        3100,
        'queued',
        startedAt: ago(0),
      ),
    ];
  }

  late List<_Computer> _computers;
  late Map<String, List<Map<String, Object?>>> _files;
  late List<_Dl> _downloads;
  int _nextDownload = 100;
  int _paired = 0;
  int _lastTick = DateTime.now().millisecondsSinceEpoch;

  static Map<String, Object?> _file(
    int n,
    String name,
    String mime,
    int size,
    int version,
    int minutesAgo, {
    String status = 'available',
  }) => {
    'id': 'f$n',
    'name': name,
    'mime': mime,
    'sha256': n.toRadixString(16).padLeft(64, 'a'),
    'preview': mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('text/')
        ? 'text'
        : mime == 'application/pdf'
        ? 'pdf'
        : null,
    'version': version,
    'size': size,
    'updatedAt': DateTime.now().millisecondsSinceEpoch - minutesAgo * 60 * 1000,
    'status': status,
  };

  Computer _view(_Computer c) => Computer.fromJson({
    'id': c.id,
    'name': c.name,
    'address': c.address,
    'port': 8766,
    'lastSeen': c.lastSeen,
    'status': c.online ? 'online' : 'offline',
  });

  _Computer _find(String id) => _computers.firstWhere((c) => c.id == id);

  Future<void> _delay([int ms = 350]) =>
      Future<void>.delayed(Duration(milliseconds: ms));

  @override
  Future<List<Computer>> computers() async {
    await _delay(150);
    return [for (final c in _computers) _view(c)];
  }

  @override
  Future<Computer> pair(String qr) async {
    await _delay(700);
    _paired++;
    final computer = _Computer(
      'e' * 31 + _paired.toRadixString(16),
      'New Laptop $_paired',
      '192.168.1.${60 + _paired}',
      DateTime.now().millisecondsSinceEpoch,
      true,
    );
    _computers.add(computer);
    _files[computer.id] = [
      _file(30 + _paired, 'Welcome.txt', 'text/plain', 1200, 1, 0),
    ];
    return _view(computer);
  }

  @override
  Future<void> remove(String id) async {
    await _delay(200);
    _computers.removeWhere((c) => c.id == id);
  }

  @override
  Future<Computer> session(
    Computer computer, {
    String? address,
    int? port,
  }) async {
    await _delay(computer.name == 'Office PC' ? 900 : 500);
    final c = _find(computer.id);
    if (address != null) c.address = address;
    if (!c.online) {
      throw PlatformException(
        code: 'offline',
        message:
            'FileHop could not reach ${c.name}. Check that it is on the same Wi-Fi.',
      );
    }
    c.lastSeen = DateTime.now().millisecondsSinceEpoch;
    return _view(c);
  }

  @override
  Future<List<SharedFile>> library(String id) async {
    await _delay(450);
    final c = _find(id);
    if (!c.online) {
      throw PlatformException(
        code: 'offline',
        message:
            'FileHop could not reach ${c.name}. Check that it is on the same Wi-Fi.',
      );
    }
    return [for (final f in _files[id] ?? []) SharedFile.fromJson(f)];
  }

  Map<String, Object?> _lookup(FileSource source) {
    final all =
        _files[source.computer] ?? _files.values.expand((l) => l).toList();
    return all.firstWhere(
      (f) => f['id'] == source.share,
      orElse: () => all.first,
    );
  }

  @override
  Future<SharedFile> metadata(FileSource source) async {
    await _delay(250);
    return SharedFile.fromJson(_lookup(source));
  }

  @override
  Future<Uint8List> preview(FileSource source, SharedFile file) async {
    await _delay(500);
    if (file.preview == 'text') {
      return Uint8List.fromList(
        utf8.encode(
          '${file.name}\n\nAttendees: Aditya, Priya, Rahul\n\n'
          '- Finalise the Android redesign\n- Review the pairing flow\n'
          '- Ship the beta to testers on Friday\n\nNext meeting: Monday, 10:30.',
        ),
      );
    }
    final recorder = ui.PictureRecorder();
    final canvas = ui.Canvas(recorder);
    const size = ui.Size(720, 480);
    canvas.drawRect(
      ui.Offset.zero & size,
      ui.Paint()
        ..shader = ui.Gradient.linear(
          ui.Offset.zero,
          ui.Offset(size.width, size.height),
          const [
            ui.Color(0xff4f46e5),
            ui.Color(0xff7c3aed),
            ui.Color(0xfff472b6),
          ],
        ),
    );
    canvas.drawCircle(
      const ui.Offset(540, 130),
      60,
      ui.Paint()..color = const ui.Color(0x55ffffff),
    );
    final image = await recorder.endRecording().toImage(720, 480);
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    return data!.buffer.asUint8List();
  }

  @override
  Future<int> startDownload(
    FileSource source,
    String sourceName,
    SharedFile file,
  ) async {
    await _delay(300);
    final id = _nextDownload++;
    _downloads.insert(
      0,
      _Dl(
        id,
        file.name,
        sourceName,
        file.size,
        'queued',
        startedAt: DateTime.now().millisecondsSinceEpoch,
      ),
    );
    return id;
  }

  void _advance() {
    final now = DateTime.now().millisecondsSinceEpoch;
    final seconds = (now - _lastTick) / 1000;
    _lastTick = now;
    for (final d in _downloads) {
      if (d.status == 'queued') {
        d.status = 'downloading';
        d.rate = d.rate == 0 ? 3500000 : d.rate;
      } else if (d.status == 'downloading') {
        d.bytes = (d.bytes + d.rate * seconds).round().clamp(0, d.size).toInt();
        if (d.bytes >= d.size) {
          d.status = 'verifying';
          d.rate = 0;
        }
      } else if (d.status == 'verifying') {
        d.status = 'completed';
        d.completedAt = now;
      }
    }
  }

  @override
  Future<List<Download>> downloads() async {
    await _delay(150);
    _advance();
    return [for (final d in _downloads) Download.fromJson(d.json)];
  }

  @override
  Future<void> downloadAction(int id, String action) async {
    await _delay(150);
    final d = _downloads.firstWhere((d) => d.id == id);
    switch (action) {
      case 'pause':
        d.status = 'paused';
        d.rate = 0;
      case 'resume':
        d.status = 'downloading';
        d.rate = 3500000;
        d.error = null;
      case 'cancel' || 'delete':
        _downloads.remove(d);
    }
  }

  @override
  Future<bool?> downloadOutput(int id, String action) async =>
      action == 'export' ? true : null;

  @override
  Future<void> systemSettings() async {}
}

class _Computer {
  _Computer(this.id, this.name, this.address, this.lastSeen, this.online);
  final String id, name;
  String address;
  int lastSeen;
  final bool online;
}

class _Dl {
  _Dl(
    this.id,
    this.name,
    this.source,
    this.size,
    this.status, {
    this.bytes = 0,
    this.rate = 0,
    required this.startedAt,
    this.completedAt,
    this.error,
  });
  final int id, size, startedAt;
  final String name, source;
  String status;
  int bytes, rate;
  int? completedAt;
  String? error;

  Map<String, Object?> get json => {
    'id': id,
    'name': name,
    'sourceName': source,
    'size': size,
    'bytes': bytes,
    'speed': status == 'downloading' ? rate : 0,
    'status': status,
    'startedAt': startedAt,
    'completedAt': completedAt,
    'error': error,
  };
}
