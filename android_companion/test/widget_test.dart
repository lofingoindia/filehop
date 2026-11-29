import 'dart:convert';

import 'package:companion/main.dart';
import 'package:companion/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'computers distinguishes an offline saved computer from an empty library',
    (tester) async {
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(FileHop.channel, (call) async {
        if (call.method == 'computers') {
          return jsonEncode([
            {
              'id': 'a' * 32,
              'name': 'Workshop',
              'address': '192.168.1.10',
              'port': 8766,
              'lastSeen': 1,
              'status': 'offline',
            },
          ]);
        }
        return jsonEncode({
          'id': 'a' * 32,
          'name': 'Workshop',
          'address': '192.168.1.10',
          'port': 8766,
          'lastSeen': 1,
          'status': 'offline',
        });
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(FileHop.channel, null),
      );
      await tester.pumpWidget(const FileHopApp());
      await tester.pumpAndSettle();
      expect(find.text('Workshop'), findsOneWidget);
      expect(find.textContaining('Offline'), findsOneWidget);
      expect(find.text('Scan QR'), findsOneWidget);
    },
  );
}
