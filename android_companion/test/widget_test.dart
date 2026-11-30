import 'dart:convert';

import 'package:companion/main.dart';
import 'package:companion/protocol.dart';
import 'package:flutter/material.dart';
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

  testWidgets(
    'manual pairing verifies the host before posting a local confirmation',
    (tester) async {
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      final calls = <String>[];
      var paired = false;
      final computer = {
        'id': 'a' * 32,
        'name': 'Workshop',
        'address': '192.168.1.10',
        'port': 8766,
        'lastSeen': 1,
        'status': 'online',
      };
      messenger.setMockMethodCallHandler(FileHop.channel, (call) async {
        calls.add(call.method);
        switch (call.method) {
          case 'computers':
            return jsonEncode(paired ? [computer] : []);
          case 'nearbyComputers':
            return '[]';
          case 'beginPairingCode':
            expect(call.arguments['address'], '192.168.1.10');
            expect(call.arguments['code'], 'abcd-efg');
            return jsonEncode(computer);
          case 'finishPairing':
            paired = true;
            return jsonEncode(computer);
          default:
            return jsonEncode(computer);
        }
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(FileHop.channel, null),
      );
      await tester.pumpWidget(const FileHopApp());
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Enter pairing code'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, '192.168.1.10:8766');
      await tester.enterText(find.byType(TextField).last, 'abcd-efg');
      await tester.tap(find.text('Verify computer'));
      await tester.pumpAndSettle();
      expect(find.text('Pair with Workshop?'), findsOneWidget);
      expect(calls, contains('beginPairingCode'));
      expect(calls, isNot(contains('finishPairing')));
      await tester.tap(find.text('Confirm pairing'));
      await tester.pumpAndSettle();
      expect(calls, contains('finishPairing'));
      expect(find.text('Workshop'), findsOneWidget);
    },
  );
}
