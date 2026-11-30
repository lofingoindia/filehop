import 'dart:convert';
import 'dart:io';

import 'package:companion/main.dart';
import 'package:companion/protocol.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

Future<int?> alterFixture(String operation) async {
  const fixture = String.fromEnvironment('FILEHOP_TEST_FIXTURE');
  final client = HttpClient();
  try {
    final request = await client.postUrl(Uri.parse('$fixture/$operation'));
    final response = await request.close();
    expect(response.statusCode, 204);
    final port = int.tryParse(
      response.headers.value('X-Test-Companion-Port') ?? '',
    );
    await response.drain<void>();
    return port;
  } finally {
    client.close(force: true);
  }
}

Future<Map<String, dynamic>> freshInvite(String host) async {
  const fixture = String.fromEnvironment('FILEHOP_TEST_FIXTURE');
  final client = HttpClient();
  try {
    final request = await client.postUrl(Uri.parse('$fixture/invite/$host'));
    final response = await request.close();
    expect(response.statusCode, 200);
    return jsonDecode(await response.transform(utf8.decoder).join())
        as Map<String, dynamic>;
  } finally {
    client.close(force: true);
  }
}

Future<Download> waitForDownload(FileHop api, int id) async {
  final timer = Stopwatch()..start();
  const timeout = Duration(seconds: 75);
  while (timer.elapsed < timeout) {
    final entry = (await api.downloads()).singleWhere((d) => d.id == id);
    if (!entry.active) return entry;
    await Future<void>.delayed(const Duration(milliseconds: 350));
  }
  throw StateError(
    'Android did not finish the download in ${timeout.inSeconds}s.',
  );
}

Future<Computer> completePairing(FileHop api, NearbyComputer verified) async {
  final timer = Stopwatch()..start();
  while (timer.elapsed < const Duration(seconds: 15)) {
    final computer = await api.finishPairing(verified.id);
    if (computer != null) return computer;
    await Future<void>.delayed(const Duration(milliseconds: 500));
  }
  throw StateError('Fixture did not approve pairing.');
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets(
    'two trusted computers, browser QR, verified MediaStore download, version update, revocation',
    (tester) async {
      const api = FileHop();
      const fixture = String.fromEnvironment('FILEHOP_TEST_FIXTURE');
      const url = String.fromEnvironment('FILEHOP_TEST_LINK');
      expect(
        fixture,
        isNotEmpty,
        reason: 'Pass fixture settings with --dart-define-from-file.',
      );
      await tester.pumpWidget(const FileHopApp());
      await tester.runAsync(() async {
        final pinCheck = await freshInvite('first');
        final uri = Uri.parse(pinCheck['url'] as String);
        final pin = uri.queryParameters['pin']!;
        final changedPin =
            '${pin.startsWith('0') ? '1' : '0'}${pin.substring(1)}';
        final mismatched = uri.replace(
          queryParameters: {...uri.queryParameters, 'pin': changedPin},
        );
        await expectLater(
          api.beginPairingQr(mismatched.toString()),
          throwsA(
            isA<PlatformException>().having((e) => e.code, 'code', 'identity'),
          ),
        );
        final firstInvite = await freshInvite('first');
        final first = await completePairing(
          api,
          await api.beginPairingQr(firstInvite['url'] as String),
        );
        final secondInvite = await freshInvite('second');
        final secondQr = secondInvite['url'] as String;
        final secondEndpoint = Uri.parse(secondQr).queryParameters;
        const qrOnly = bool.fromEnvironment('FILEHOP_TEST_QR_ONLY');
        final secondVerified = qrOnly
            ? await api.beginPairingQr(secondQr)
            : await api.beginPairingCode(
                secondInvite['code'] as String,
                secondEndpoint['host']!,
                int.parse(secondEndpoint['port']!),
              );
        final second = await completePairing(api, secondVerified);
        expect(first.id, isNot(second.id));
        expect(
          (await api.computers()).map((c) => c.id),
          containsAll([first.id, second.id]),
        );
        final file = (await api.library(first.id)).single;
        expect(file.name, 'Résumé A.txt');
        final source = FileSource.paired(first.id, file.id);
        expect(
          utf8.decode(await api.preview(source, file)),
          'a verified FileHop download\n',
        );

        final individual = FileSource.individual(url);
        expect(classifyQr(url), QrKind.individual);
        expect((await api.metadata(individual)).sha256, file.sha256);
        expect((await api.computers()).map((c) => c.id).toSet().length, 2);

        final id = await api.startDownload(source, first.name, file);
        final completed = await waitForDownload(api, id);
        expect(completed.status, 'completed', reason: completed.error);
        expect(completed.bytes, file.size);
        expect(completed.completedAt, isNotNull);

        await alterFixture('update');
        final newer = await api.metadata(source);
        expect(newer.version, file.version + 1);
        expect(newer.sha256, isNot(file.sha256));
        final outdated = await api.startDownload(source, first.name, file);
        final rejected = await waitForDownload(api, outdated);
        expect(rejected.status, 'failed');
        expect(rejected.error, contains('version'));

        await alterFixture('revoke');
        await expectLater(
          api.library(first.id),
          throwsA(
            isA<PlatformException>().having((e) => e.code, 'code', 'revoked'),
          ),
        );
        final secondLibrary = await api.library(second.id);
        expect(secondLibrary.map((file) => file.name), contains('Notes B.txt'));
        final large = secondLibrary.singleWhere(
          (file) => file.name == 'Interrupted.bin',
        );
        final recovery = await api.startDownload(
          FileSource.paired(second.id, large.id),
          second.name,
          large,
        );
        final timer = Stopwatch()..start();
        Download? interrupted;
        while (timer.elapsed < const Duration(seconds: 25)) {
          final row = (await api.downloads()).singleWhere(
            (d) => d.id == recovery,
          );
          if (row.bytes > 0 && row.bytes < row.size && row.error != null) {
            interrupted = row;
            break;
          }
          await Future<void>.delayed(const Duration(milliseconds: 200));
        }
        expect(
          interrupted,
          isNotNull,
          reason: 'The fixture should disconnect after writing a valid prefix.',
        );
        await api.downloadAction(recovery, 'pause');
        final paused = (await api.downloads()).singleWhere(
          (item) => item.id == recovery,
        );
        expect(paused.status, 'paused');
        expect(paused.bytes, interrupted!.bytes);
        await api.downloadAction(recovery, 'resume');
        final recovered = await waitForDownload(api, recovery);
        expect(recovered.completed, isTrue, reason: recovered.error);
        await alterFixture('assert-resume');

        await alterFixture('hold-next');
        final cancelled = await api.startDownload(
          FileSource.paired(second.id, large.id),
          second.name,
          large,
        );
        await alterFixture('await-held');
        await api.downloadAction(cancelled, 'cancel');
        final cancelledEntry = await waitForDownload(api, cancelled);
        expect(cancelledEntry.status, 'cancelled');
        expect(cancelledEntry.bytes, 0);
        await api.downloadAction(cancelled, 'delete');
        expect(
          (await api.downloads()).any((item) => item.id == cancelled),
          isFalse,
        );

        final newPort = (await alterFixture('move-second'))!;
        expect(newPort, isNot(second.port));
        final moved = await api.session(
          second,
          address: second.address,
          port: newPort,
        );
        expect(moved.id, second.id);
        expect(moved.port, newPort);
        expect(
          (await api.library(second.id)).map((item) => item.name),
          contains('Notes B.txt'),
        );

        expect(
          (await api.downloads())
              .singleWhere((download) => download.id == id)
              .completed,
          isTrue,
        );
      });
    },
  );
}
