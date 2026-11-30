import 'dart:convert';

import 'package:companion/demo.dart';
import 'package:companion/main.dart';
import 'package:companion/protocol.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, Object> computer(String id, String name, String status) => {
  'id': id * 32,
  'name': name,
  'address': '192.168.1.10',
  'port': 8766,
  'lastSeen': 1,
  'status': status,
};

void mockChannel(List<Map<String, Object>> computers) {
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(FileHop.channel, (call) async {
    switch (call.method) {
      case 'computers':
        return jsonEncode(computers);
      case 'library':
        return jsonEncode([]);
      default:
        final id = (call.arguments as Map?)?['id'];
        return jsonEncode(
          computers.firstWhere(
            (c) => c['id'] == id,
            orElse: () => computers.first,
          ),
        );
    }
  });
  addTearDown(() => messenger.setMockMethodCallHandler(FileHop.channel, null));
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('no paired computer shows a centred Scan QR button', (
    tester,
  ) async {
    mockChannel([]);
    await tester.pumpWidget(const FileHopApp());
    await tester.pumpAndSettle();
    expect(find.text('No computers'), findsOneWidget);
    expect(find.text('Scan QR'), findsOneWidget);
    expect(find.byType(FloatingActionButton), findsNothing);
  });

  testWidgets('the app bar shows the selected computer with a scan icon', (
    tester,
  ) async {
    mockChannel([computer('a', 'Workshop', 'offline')]);
    await tester.pumpWidget(const FileHopApp());
    await tester.pumpAndSettle();
    expect(find.text('Workshop'), findsOneWidget);
    expect(find.byTooltip('Scan QR'), findsOneWidget);
    expect(find.byTooltip('Refresh computers'), findsOneWidget);
  });

  testWidgets('the previously selected computer is restored on launch', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({'selected_computer': 'b' * 32});
    mockChannel([
      computer('a', 'Workshop', 'offline'),
      computer('b', 'Studio', 'offline'),
    ]);
    await tester.pumpWidget(const FileHopApp());
    await tester.pumpAndSettle();
    expect(find.text('Studio'), findsOneWidget);
    expect(find.text('Workshop'), findsNothing);
  });

  testWidgets('switching computers in the dropdown is remembered', (
    tester,
  ) async {
    mockChannel([
      computer('a', 'Workshop', 'offline'),
      computer('b', 'Studio', 'offline'),
    ]);
    await tester.pumpWidget(const FileHopApp());
    await tester.pumpAndSettle();
    await tester.tap(find.text('Workshop'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Studio'));
    await tester.pumpAndSettle();
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('selected_computer'), 'b' * 32);
  });

  testWidgets('search icon turns the header into a search bar', (tester) async {
    mockChannel([computer('a', 'Workshop', 'offline')]);
    await tester.pumpWidget(const FileHopApp());
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    await tester.tap(find.byTooltip('Search files'));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsOneWidget);
    expect(find.text('Workshop'), findsNothing);
    await tester.tap(find.byTooltip('Close search'));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    expect(find.text('Workshop'), findsOneWidget);
  });

  testWidgets('downloading shows live progress on the file page', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: FileScreen(
          api: DemoFileHop(),
          source: FileSource.paired('a' * 32, 'f2'),
          sourceName: 'Laptop',
        ),
      ),
    );
    await tester.pump(const Duration(seconds: 1));
    await tester.tap(find.text('Download'));
    await tester.pump(const Duration(milliseconds: 600));
    expect(find.text('Downloading'), findsOneWidget);
    expect(find.text('Downloaded'), findsNothing);
    for (var i = 0; i < 20; i++) {
      await tester.pump(const Duration(milliseconds: 500));
    }
    expect(find.text('Downloaded'), findsOneWidget);
    expect(find.text('File downloaded successfully'), findsOneWidget);
  });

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
      await tester.tap(find.text('Enter pairing code'));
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
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('selected_computer'), computer['id']);
    },
  );
}
