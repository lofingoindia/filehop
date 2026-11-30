import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:archive/archive.dart';
import 'package:excel/excel.dart' as xl;
import 'package:flutter/services.dart';

import 'protocol.dart';
import 'viewer.dart';

/// Set to `true` to run the app with built-in sample computers, files and
/// downloads (no real connection needed) so every screen can be reviewed.
/// Set to `false` for the real app.
const bool demoMode = false;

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
        _file(
          8,
          'FileHop-beta.apk',
          'application/vnd.android.package-archive',
          24500000,
          4,
          60 * 2,
        ),
        _file(9, 'Sales Q3.csv', 'text/csv', 5400, 2, 80),
        _file(10, 'config.json', 'application/json', 420, 3, 100),
        _file(
          16,
          'Proposal.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          18000,
          1,
          130,
        ),
        _file(17, 'Podcast.mp3', 'audio/mpeg', 14000000, 1, 160),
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
        8,
        'FileHop-beta.apk',
        'Aditya’s Laptop',
        24500000,
        'completed',
        bytes: 24500000,
        startedAt: ago(5),
        completedAt: ago(4),
      ),
      _Dl(
        20,
        'Budget 2026.xlsx',
        'Aditya’s Laptop',
        310000,
        'completed',
        bytes: 310000,
        startedAt: ago(90),
        completedAt: ago(89),
      ),
      _Dl(
        21,
        'Sales Q3.csv',
        'Aditya’s Laptop',
        5400,
        'completed',
        bytes: 5400,
        startedAt: ago(110),
        completedAt: ago(109),
      ),
      _Dl(
        22,
        'Proposal.docx',
        'Aditya’s Laptop',
        18000,
        'completed',
        bytes: 18000,
        startedAt: ago(130),
        completedAt: ago(129),
      ),
      _Dl(
        23,
        'config.json',
        'Aditya’s Laptop',
        420,
        'completed',
        bytes: 420,
        startedAt: ago(150),
        completedAt: ago(149),
      ),
      _Dl(
        24,
        'Meeting Notes.txt',
        'Aditya’s Laptop',
        8200,
        'completed',
        bytes: 8200,
        startedAt: ago(170),
        completedAt: ago(169),
      ),
      _Dl(
        25,
        'Intro.mp4',
        'Aditya’s Laptop',
        9000000,
        'completed',
        bytes: 9000000,
        startedAt: ago(190),
        completedAt: ago(189),
      ),
      _Dl(
        26,
        'Podcast.mp3',
        'Aditya’s Laptop',
        14000000,
        'completed',
        bytes: 14000000,
        startedAt: ago(210),
        completedAt: ago(209),
      ),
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
  _Computer? _pairing;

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
  Future<List<NearbyComputer>> nearbyComputers() async => [];

  @override
  Future<NearbyComputer> beginPairingQr(String qr) =>
      beginPairingCode('', '192.168.1.${61 + _paired}', 8766);

  @override
  Future<NearbyComputer> beginPairingCode(
    String code,
    String address,
    int port, {
    String? id,
  }) async {
    await _delay(350);
    _paired++;
    final computer = _Computer(
      'e' * 31 + _paired.toRadixString(16),
      'New Laptop $_paired',
      address,
      DateTime.now().millisecondsSinceEpoch,
      true,
    );
    _pairing = computer;
    return NearbyComputer.fromJson({
      'id': computer.id,
      'name': computer.name,
      'address': address,
      'port': port,
    });
  }

  @override
  Future<void> cancelPairing(String id) async {
    if (_pairing?.id == id) _pairing = null;
  }

  @override
  Future<Computer?> finishPairing(String id) async {
    await _delay(350);
    final computer = _pairing;
    if (computer == null || computer.id != id) return null;
    _pairing = null;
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

  Future<Uint8List> _png() async {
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

  Uint8List _pdf() {
    String page(String text) =>
        'BT /F1 28 Tf 72 740 Td ($text) Tj ET BT /F1 14 Tf 72 700 Td (Sample page rendered inside FileHop.) Tj ET';
    final objects = <String>[
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
      '<< /Length ${page('Q3 Report').length} >>\nstream\n${page('Q3 Report')}\nendstream',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
      '<< /Length ${page('Page two').length} >>\nstream\n${page('Page two')}\nendstream',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    final out = StringBuffer('%PDF-1.4\n');
    final offsets = <int>[];
    for (var i = 0; i < objects.length; i++) {
      offsets.add(out.length);
      out.write('${i + 1} 0 obj\n${objects[i]}\nendobj\n');
    }
    final xref = out.length;
    out.write('xref\n0 ${objects.length + 1}\n0000000000 65535 f \n');
    for (final o in offsets) {
      out.write('${o.toString().padLeft(10, '0')} 00000 n \n');
    }
    out.write(
      'trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n$xref\n%%EOF',
    );
    return Uint8List.fromList(latin1.encode(out.toString()));
  }

  Uint8List _xlsx() {
    final book = xl.Excel.createExcel();
    final sales = book['Sheet1'];
    sales.appendRow([
      xl.TextCellValue('Month'),
      xl.TextCellValue('Region'),
      xl.TextCellValue('Revenue'),
      xl.TextCellValue('Units'),
    ]);
    const regions = ['North', 'South', 'East', 'West'];
    for (var i = 0; i < 24; i++) {
      sales.appendRow([
        xl.TextCellValue('2026-${(i % 12 + 1).toString().padLeft(2, '0')}'),
        xl.TextCellValue(regions[i % 4]),
        xl.IntCellValue(42000 + i * 1750),
        xl.IntCellValue(310 + i * 12),
      ]);
    }
    final summary = book['Summary'];
    summary.appendRow([
      xl.TextCellValue('Total revenue'),
      xl.IntCellValue(1250000),
    ]);
    summary.appendRow([
      xl.TextCellValue('Best region'),
      xl.TextCellValue('East'),
    ]);
    return Uint8List.fromList(book.encode()!);
  }

  Uint8List _docx() {
    String p(String t) => '<w:p><w:r><w:t>$t</w:t></w:r></w:p>';
    final xml =
        '<?xml version="1.0"?><w:document xmlns:w="w"><w:body>'
        '${p('Project Proposal')}'
        '${p('FileHop lets you move files from your computer to your phone over Wi-Fi.')}'
        '${p('')}'
        '${p('Goals')}'
        '${p('1. Make sharing a one-tap action.')}'
        '${p('2. Keep every file verified and private.')}'
        '${p('3. Let people preview documents without leaving the app.')}'
        '</w:body></w:document>';
    final bytes = utf8.encode(xml);
    final archive = Archive()
      ..addFile(ArchiveFile('word/document.xml', bytes.length, bytes));
    return Uint8List.fromList(ZipEncoder().encode(archive)!);
  }

  Future<Uint8List> _bytesFor(String name) async {
    switch (viewKindOf(name)) {
      case ViewKind.image:
        return _png();
      case ViewKind.pdf:
        return _pdf();
      case ViewKind.xlsx:
        return _xlsx();
      case ViewKind.docx:
        return _docx();
      case ViewKind.json:
        return Uint8List.fromList(
          utf8.encode(
            '{"app":"FileHop","version":"0.1.0","features":["pairing","downloads","viewer"],"limits":{"preview":12582912,"text":1048576},"debug":false}',
          ),
        );
      case ViewKind.csv:
        final rows = StringBuffer('id,name,city,amount\n');
        for (var i = 1; i <= 60; i++) {
          rows.write('$i,"Customer, $i",City ${i % 7},${(i * 137) % 900}.50\n');
        }
        return Uint8List.fromList(utf8.encode(rows.toString()));
      default:
        return Uint8List.fromList(
          utf8.encode(
            '$name\n\nAttendees: Aditya, Priya, Rahul\n\n'
            '- Finalise the Android redesign\n- Review the pairing flow\n'
            '- Ship the beta to testers on Friday\n\nNext meeting: Monday, 10:30.',
          ),
        );
    }
  }

  @override
  Future<Uint8List> preview(
    FileSource source,
    SharedFile file, {
    int? limit,
    String? kind,
  }) async {
    await _delay(500);
    return _bytesFor(file.name);
  }

  @override
  Future<Uint8List> readDownload(
    int id,
    int limit, {
    bool truncate = false,
  }) async {
    await _delay(250);
    final d = _downloads.firstWhere((d) => d.id == id);
    return _bytesFor(d.name);
  }

  @override
  Future<String> downloadUri(int id) async {
    await _delay(150);
    return 'https://flutter.github.io/assets-for-api-docs/assets/videos/bee.mp4';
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
    // Each poll counts as about one second so the demo behaves the same everywhere.
    const seconds = 1.0;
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
