import 'dart:convert';

import 'package:flutter/services.dart';

enum QrKind { pairing, individual }

bool privateIpv4(String host) {
  final octets = host.split('.');
  if (octets.length != 4 ||
      octets.any(
        (part) =>
            !RegExp(r'^(0|[1-9][0-9]{0,2})$').hasMatch(part) ||
            int.parse(part) > 255,
      )) {
    return false;
  }
  final a = int.parse(octets[0]);
  final b = int.parse(octets[1]);
  return a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31);
}

QrKind classifyQr(String raw) {
  if (raw.length > 550 || raw != raw.trim()) {
    throw const FormatException('This is not a valid FileHop code.');
  }
  final uri = Uri.tryParse(raw);
  if (uri == null || uri.userInfo.isNotEmpty || uri.hasFragment) {
    throw const FormatException('This is not a valid FileHop code.');
  }
  if (uri.scheme == 'filehop' && uri.authority == 'pair') {
    if (uri.path != '/v1') {
      throw const FormatException(
        'Update FileHop to scan this pairing version.',
      );
    }
    final values = uri.queryParametersAll;
    bool matches(String key, String pattern) =>
        RegExp(pattern).hasMatch(values[key]?.singleOrNull ?? '');
    final port = int.tryParse(values['port']?.singleOrNull ?? '') ?? 0;
    if (values.length == 6 &&
        values.values.every((v) => v.length == 1) &&
        privateIpv4(values['host']?.singleOrNull ?? '') &&
        port >= 1024 &&
        port <= 65535 &&
        matches('id', r'^[a-f0-9]{32}$') &&
        matches('pin', r'^[a-f0-9]{64}$') &&
        matches('code', r'^[A-Za-z0-9_-]{43}$') &&
        matches('until', r'^[1-9][0-9]{0,15}$')) {
      return QrKind.pairing;
    }
  }
  if (uri.scheme == 'http' &&
      privateIpv4(uri.host) &&
      uri.hasPort &&
      uri.port >= 1024 &&
      uri.port <= 65535 &&
      !uri.hasQuery &&
      RegExp(r'^/s/[A-Za-z0-9_-]{12}/[A-Za-z0-9_-]{32}$').hasMatch(uri.path)) {
    return QrKind.individual;
  }
  throw const FormatException(
    'Scan a pairing code or individual FileHop file link.',
  );
}

class FileSource {
  const FileSource.paired(this.computer, this.share) : link = null;
  const FileSource.individual(this.link) : computer = null, share = null;
  final String? computer;
  final String? share;
  final String? link;

  String encode() => jsonEncode({
    if (computer != null) 'computer': computer,
    if (share != null) 'share': share,
    if (link != null) 'link': link,
  });
}

class SharedFile {
  SharedFile.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String? ?? '',
      name = json['name'] as String,
      mime = json['mime'] as String,
      sha256 = json['sha256'] as String? ?? '',
      preview = json['preview'] as String?,
      version = json['version'] as int,
      size = json['size'] as int,
      updatedAt = DateTime.fromMillisecondsSinceEpoch(json['updatedAt'] as int),
      status = json['status'] as String;

  final String id, name, mime, sha256, status;
  final String? preview;
  final int version, size;
  final DateTime updatedAt;

  bool get available => status == 'available';
  bool get verifiable => RegExp(r'^[a-f0-9]{64}$').hasMatch(sha256);
  String get category {
    if (mime.startsWith('image/')) return 'Images';
    if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'Media';
    if (mime.startsWith('text/') ||
        mime == 'application/pdf' ||
        mime.contains('document') ||
        mime.contains('spreadsheet')) {
      return 'Documents';
    }
    return 'Other';
  }
}

class Computer {
  Computer.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      name = json['name'] as String,
      address = json['address'] as String,
      port = json['port'] as int,
      lastSeen = json['lastSeen'] as int,
      status = json['status'] as String;

  Computer._(
    this.id,
    this.name,
    this.address,
    this.port,
    this.lastSeen,
    this.status,
  );
  Computer withStatus(String next) =>
      Computer._(id, name, address, port, lastSeen, next);

  final String id, name, address, status;
  final int port, lastSeen;
}

class NearbyComputer {
  NearbyComputer.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      name = json['name'] as String,
      address = json['address'] as String,
      port = json['port'] as int;

  final String id, name, address;
  final int port;

  String get endpoint => '$address:$port';
}

class FileHop {
  const FileHop();

  static const channel = MethodChannel('app.filehop/companion');

  Future<dynamic> _json(String method, [Map<String, Object>? args]) async =>
      jsonDecode((await channel.invokeMethod<String>(method, args))!);

  Future<List<Computer>> computers() async => (await _json('computers') as List)
      .cast<Map<String, dynamic>>()
      .map(Computer.fromJson)
      .toList();

  Future<List<NearbyComputer>> nearbyComputers() async =>
      (await _json('nearbyComputers') as List)
          .cast<Map<String, dynamic>>()
          .map(NearbyComputer.fromJson)
          .toList();

  Future<NearbyComputer> beginPairingQr(String qr) async =>
      NearbyComputer.fromJson(
        await _json('beginPairingQr', {'qr': qr}) as Map<String, dynamic>,
      );

  Future<NearbyComputer> beginPairingCode(
    String code,
    String address,
    int port, {
    String? id,
  }) async => NearbyComputer.fromJson(
    await _json('beginPairingCode', {
      'code': code,
      'address': address,
      'port': port,
      'id': ?id,
    }) as Map<String, dynamic>,
  );

  Future<Computer?> finishPairing(String id) async {
    final json =
        await _json('finishPairing', {'id': id}) as Map<String, dynamic>;
    return json['state'] == 'waiting' ? null : Computer.fromJson(json);
  }

  Future<void> cancelPairing(String id) =>
      channel.invokeMethod('cancelPairing', {'id': id});

  Future<void> remove(String id) => channel.invokeMethod('remove', {'id': id});

  Future<Computer> session(
    Computer computer, {
    String? address,
    int? port,
  }) async => Computer.fromJson(
    await _json('session', {
      'id': computer.id,
      'address': ?address,
      'port': ?port,
    }) as Map<String, dynamic>,
  );

  Future<List<SharedFile>> library(String id) async =>
      (await _json('library', {'id': id}) as List)
          .cast<Map<String, dynamic>>()
          .map(SharedFile.fromJson)
          .toList();

  Future<SharedFile> metadata(FileSource source) async => SharedFile.fromJson(
    await _json('metadata', {'source': source.encode()})
        as Map<String, dynamic>,
  );

  Future<Uint8List> preview(
    FileSource source,
    SharedFile file, {
    int? limit,
    String? kind,
  }) async => (await channel.invokeMethod<Uint8List>('preview', {
    'source': source.encode(),
    'version': file.version,
    'sha256': file.sha256,
    'limit': limit ?? (file.preview == 'text' ? 64 * 1024 : 12 * 1024 * 1024),
    'kind': kind ?? file.preview ?? '',
  }))!;

  Future<int> startDownload(
    FileSource source,
    String sourceName,
    SharedFile file,
  ) async =>
      (await _json('startDownload', {
            'source': source.encode(),
            'sourceName': sourceName,
            'file': jsonEncode({
              'name': file.name,
              'mime': file.mime,
              'size': file.size,
              'sha256': file.sha256,
              'version': file.version,
            }),
          }) as Map)['id']
          as int;

  Future<List<Download>> downloads() async => (await _json('downloads') as List)
      .cast<Map<String, dynamic>>()
      .map(Download.fromJson)
      .toList();

  Future<void> downloadAction(int id, String action) =>
      channel.invokeMethod('downloadAction', {'id': id, 'action': action});

  Future<bool?> downloadOutput(int id, String action) =>
      channel.invokeMethod<bool>('${action}Download', {'id': id});

  /// Bytes of a finished download (at most [limit]; text is cut instead of refused).
  Future<Uint8List> readDownload(
    int id,
    int limit, {
    bool truncate = false,
  }) async => (await channel.invokeMethod<Uint8List>('readDownload', {
    'id': id,
    'limit': limit,
    'truncate': truncate,
  }))!;

  /// A content URI the media player can stream a finished download from.
  Future<String> downloadUri(int id) async =>
      (await channel.invokeMethod<String>('downloadUri', {'id': id}))!;

  Future<void> systemSettings() => channel.invokeMethod('systemSettings');
}

class Download {
  Download.fromJson(Map<String, dynamic> json)
    : id = json['id'] as int,
      name = json['name'] as String,
      source = json['sourceName'] as String,
      size = json['size'] as int,
      bytes = json['bytes'] as int,
      speed = json['speed'] as int? ?? 0,
      status = json['status'] as String,
      startedAt = DateTime.fromMillisecondsSinceEpoch(json['startedAt'] as int),
      completedAt = switch (json['completedAt']) {
        final int ms => DateTime.fromMillisecondsSinceEpoch(ms),
        _ => null,
      },
      error = json['error'] as String?;

  final int id, size, bytes, speed;
  final String name, source, status;
  final DateTime startedAt;
  final DateTime? completedAt;
  final String? error;

  bool get active =>
      ['queued', 'downloading', 'verifying', 'publishing'].contains(status);
  bool get completed => status == 'completed';
  bool get isApk => name.toLowerCase().endsWith('.apk');
  bool get resumable => ['paused', 'interrupted', 'failed'].contains(status);
  double get fraction =>
      size > 0 ? (bytes / size).clamp(0, 1) : (completed ? 1 : 0);
}

String failure(Object error) => switch (error) {
  PlatformException(:final message) =>
    message ?? 'FileHop could not complete the action.',
  FormatException(:final message) => message,
  _ => 'FileHop could not read this response. Try again.',
};

String fileSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB';
}
