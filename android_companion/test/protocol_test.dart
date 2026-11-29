import 'package:companion/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final link = 'http://192.168.1.5:8765/s/${'a' * 12}/${'b' * 32}';
  final pair =
      'filehop://pair/v1?host=192.168.1.5&port=8766&id=${'a' * 32}&pin=${'c' * 64}&code=${'b' * 43}&until=1800000000000';

  test('legacy and pairing codes are disjoint', () {
    expect(classifyQr(link), QrKind.individual);
    expect(classifyQr(pair), QrKind.pairing);
  });

  test('rejects malformed, non-LAN and unsupported codes', () {
    for (final invalid in [
      '$link?extra=1',
      '$link#missing',
      '$link/file',
      link.replaceFirst('192.168.1.5', '8.8.8.8'),
      link.replaceFirst('192.168.1.5', '192.168.01.5'),
      link.replaceFirst('192.168.1.5', 'user@192.168.1.5'),
      pair.replaceFirst('/v1', '/v2'),
      '$pair&host=192.168.1.1',
      pair.replaceFirst('pin=', 'other='),
    ]) {
      expect(
        () => classifyQr(invalid),
        throwsFormatException,
        reason: invalid.replaceAll(RegExp('[a-z]{30,}'), '<redacted>'),
      );
    }
  });
}
