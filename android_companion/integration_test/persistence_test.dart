import 'package:companion/main.dart';
import 'package:companion/protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets(
    'pairings and download records are available after the Android process restarts',
    (tester) async {
      const api = FileHop();
      await tester.pumpWidget(const FileHopApp());
      await tester.runAsync(() async {
        final computers = await api.computers();
        expect(
          computers.length,
          2,
          reason: 'Run the companion integration test before this test.',
        );
        final downloads = await api.downloads();
        expect(
          downloads.where((item) => item.completed).map((item) => item.name),
          containsAll(['Résumé A.txt', 'Interrupted.bin']),
        );
        expect(
          downloads.any(
            (item) => item.name == 'Résumé A.txt' && item.status == 'failed',
          ),
          isTrue,
        );
      });
    },
  );
}
