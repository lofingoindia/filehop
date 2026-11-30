import 'dart:convert';

import 'package:archive/archive.dart';
import 'package:companion/viewer.dart';
import 'package:excel/excel.dart' as xl;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('file types are matched to the right viewer', () {
    expect(viewKindOf('photo.JPG'), ViewKind.image);
    expect(viewKindOf('shot.png'), ViewKind.image);
    expect(viewKindOf('Report.pdf'), ViewKind.pdf);
    expect(viewKindOf('notes.txt'), ViewKind.text);
    expect(viewKindOf('main.dart'), ViewKind.text);
    expect(viewKindOf('data.json'), ViewKind.json);
    expect(viewKindOf('rows.csv'), ViewKind.csv);
    expect(viewKindOf('Budget.xlsx'), ViewKind.xlsx);
    expect(viewKindOf('letter.docx'), ViewKind.docx);
    expect(viewKindOf('clip.mp4'), ViewKind.video);
    expect(viewKindOf('song.mp3'), ViewKind.audio);
    expect(viewKindOf('archive.zip'), ViewKind.other);
    expect(viewKindOf('app.apk'), ViewKind.other);
    expect(viewKindOf('mystery', 'image/png'), ViewKind.image);
    expect(viewKindOf('vector.svg', 'image/svg+xml'), ViewKind.other);
  });

  test('previews are offered only for what can be fetched and shown', () {
    expect(canPreviewRemote(ViewKind.image, 4 * 1024 * 1024), isTrue);
    expect(canPreviewRemote(ViewKind.image, 40 * 1024 * 1024), isFalse);
    expect(canPreviewRemote(ViewKind.text, 900 * 1024 * 1024), isTrue);
    expect(canPreviewRemote(ViewKind.video, 1000), isFalse);
    expect(canPreviewRemote(ViewKind.other, 10), isFalse);
  });

  test('csv handles quotes, commas and blank lines', () {
    final rows = parseCsv('a,b\n"x, y","say ""hi"""\n\nlast,1\n');
    expect(rows, [
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['last', '1'],
    ]);
  });

  test('docx text is read paragraph by paragraph', () {
    final xml =
        '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">Second</w:t><w:tab/><w:t>line</w:t></w:r></w:p>'
        '</w:body></w:document>';
    final bytes = utf8.encode(xml);
    final archive = Archive()
      ..addFile(ArchiveFile('word/document.xml', bytes.length, bytes));
    final docx = Uint8List.fromList(ZipEncoder().encode(archive)!);
    expect(parseDocx(docx), ['Hello & welcome', 'Second\tline']);
  });

  test('xlsx sheets are read into rows', () {
    final book = xl.Excel.createExcel();
    final sheet = book['Sheet1'];
    sheet.appendRow([xl.TextCellValue('Name'), xl.IntCellValue(7)]);
    sheet.appendRow([xl.TextCellValue('Ada'), xl.DoubleCellValue(1.5)]);
    final parsed = parseXlsx(Uint8List.fromList(book.encode()!));
    expect(parsed['Sheet1']!.first, ['Name', '7']);
    expect(parsed['Sheet1']![1], ['Ada', '1.5']);
  });

  testWidgets('a text file opens in the viewer', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: ViewerScreen(
          name: 'notes.txt',
          kind: ViewKind.text,
          loadBytes: () async => Uint8List.fromList(utf8.encode('one\ntwo')),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('notes.txt'), findsOneWidget);
    expect(find.text('one'), findsOneWidget);
    expect(find.text('two'), findsOneWidget);
  });
}
