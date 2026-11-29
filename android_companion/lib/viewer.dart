import 'dart:async';
import 'dart:convert';

import 'package:archive/archive.dart';
import 'package:excel/excel.dart' as xl;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:pdfx/pdfx.dart';
import 'package:video_player/video_player.dart';

import 'protocol.dart';
import 'widgets.dart';

/// What FileHop can render itself, picked from the file name (and MIME type).
enum ViewKind { image, pdf, text, json, csv, xlsx, docx, video, audio, other }

const _imageExt = {'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'};
const _videoExt = {'mp4', 'm4v', 'webm', 'mkv', '3gp', 'mov'};
const _audioExt = {'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'};
const _textExt = {
  'txt',
  'log',
  'md',
  'markdown',
  'xml',
  'yaml',
  'yml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'ts',
  'tsx',
  'jsx',
  'dart',
  'kt',
  'kts',
  'java',
  'py',
  'rb',
  'go',
  'rs',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bat',
  'ps1',
  'sql',
  'ini',
  'conf',
  'cfg',
  'toml',
  'properties',
  'gradle',
  'env',
  'srt',
  'vtt',
  'tex',
  'gitignore',
};

ViewKind viewKindOf(String name, [String mime = '']) {
  final dot = name.lastIndexOf('.');
  final ext = dot < 0 ? '' : name.substring(dot + 1).toLowerCase();
  if (_imageExt.contains(ext)) return ViewKind.image;
  if (ext == 'pdf') return ViewKind.pdf;
  if (ext == 'json') return ViewKind.json;
  if (ext == 'csv' || ext == 'tsv') return ViewKind.csv;
  if (ext == 'xlsx') return ViewKind.xlsx;
  if (ext == 'docx') return ViewKind.docx;
  if (_videoExt.contains(ext)) return ViewKind.video;
  if (_audioExt.contains(ext)) return ViewKind.audio;
  if (_textExt.contains(ext)) return ViewKind.text;
  const unsupportedImages = ['svg', 'heic', 'heif', 'tiff', 'avif'];
  if (mime.startsWith('image/') && !unsupportedImages.any(mime.contains)) {
    return ViewKind.image;
  }
  if (mime == 'application/pdf') return ViewKind.pdf;
  if (mime == 'application/json') return ViewKind.json;
  if (mime == 'text/csv') return ViewKind.csv;
  if (mime.startsWith('text/')) return ViewKind.text;
  if (mime.startsWith('video/mp4') || mime == 'video/webm') {
    return ViewKind.video;
  }
  if (mime.startsWith('audio/')) return ViewKind.audio;
  return ViewKind.other;
}

bool isTextLike(ViewKind kind) =>
    kind == ViewKind.text || kind == ViewKind.json || kind == ViewKind.csv;

bool isMedia(ViewKind kind) => kind == ViewKind.video || kind == ViewKind.audio;

/// Largest slice of a file read into memory to show it.
int viewerLimit(ViewKind kind, {bool local = false}) {
  if (isTextLike(kind)) return 1024 * 1024;
  return local ? 40 * 1024 * 1024 : 12 * 1024 * 1024;
}

/// True when the in-app Preview button can fetch this file from a computer.
bool canPreviewRemote(ViewKind kind, int size) =>
    kind != ViewKind.other &&
    !isMedia(kind) &&
    (isTextLike(kind) || size <= viewerLimit(kind));

String kindLabel(ViewKind kind) => switch (kind) {
  ViewKind.image => 'Image',
  ViewKind.pdf => 'PDF document',
  ViewKind.text => 'Text',
  ViewKind.json => 'JSON',
  ViewKind.csv => 'Table (CSV)',
  ViewKind.xlsx => 'Excel workbook',
  ViewKind.docx => 'Word document',
  ViewKind.video => 'Video',
  ViewKind.audio => 'Audio',
  ViewKind.other => 'File',
};

// ---------------------------------------------------------------- parsing

List<List<String>> parseCsv(String text, {String delimiter = ','}) {
  final rows = <List<String>>[];
  var row = <String>[];
  final cell = StringBuffer();
  var quoted = false;
  void endCell() {
    row.add(cell.toString());
    cell.clear();
  }

  void endRow() {
    endCell();
    if (row.length > 1 || row.first.isNotEmpty) rows.add(row);
    row = <String>[];
  }

  for (var i = 0; i < text.length && rows.length < 2000; i++) {
    final c = text[i];
    if (quoted) {
      if (c == '"') {
        if (i + 1 < text.length && text[i + 1] == '"') {
          cell.write('"');
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell.write(c);
      }
    } else if (c == '"') {
      quoted = true;
    } else if (c == delimiter) {
      endCell();
    } else if (c == '\n') {
      endRow();
    } else if (c != '\r') {
      cell.write(c);
    }
  }
  if (cell.isNotEmpty || row.isNotEmpty) endRow();
  return rows;
}

String _cellText(xl.CellValue? value) => switch (value) {
  null => '',
  xl.FormulaCellValue(:final formula) => '=$formula',
  _ => value.toString(),
};

Map<String, List<List<String>>> parseXlsx(Uint8List bytes) {
  final book = xl.Excel.decodeBytes(bytes);
  final out = <String, List<List<String>>>{};
  for (final entry in book.tables.entries) {
    final rows = <List<String>>[
      for (final row in entry.value.rows.take(1000))
        [for (final cell in row.take(40)) _cellText(cell?.value)],
    ];
    while (rows.isNotEmpty && rows.last.every((cell) => cell.isEmpty)) {
      rows.removeLast();
    }
    out[entry.key] = rows;
  }
  return out;
}

String _unescape(String value) => value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');

List<String> parseDocx(Uint8List bytes) {
  final archive = ZipDecoder().decodeBytes(bytes);
  final file = archive.findFile('word/document.xml');
  if (file == null) {
    throw const FormatException('This is not a valid Word document.');
  }
  final xml = utf8.decode(file.content as List<int>, allowMalformed: true);
  final paragraphs = <String>[];
  final pieces = RegExp(
    r'<w:t(?: [^>]*)?>(.*?)</w:t>|<w:tab/>|<w:br/>',
    dotAll: true,
  );
  for (final p in RegExp(r'<w:p[ >].*?</w:p>', dotAll: true).allMatches(xml)) {
    final buffer = StringBuffer();
    for (final m in pieces.allMatches(p.group(0)!)) {
      final text = m.group(1);
      buffer.write(
        text != null
            ? _unescape(text)
            : (m.group(0) == '<w:tab/>' ? '\t' : '\n'),
      );
    }
    paragraphs.add(buffer.toString());
  }
  return paragraphs;
}

String prettyJson(String raw) {
  try {
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(raw));
  } on FormatException {
    return raw;
  }
}

// ----------------------------------------------------------------- screen

/// Full-screen, in-app viewer. Bytes (or a media URI) come from [loadBytes] /
/// [loadMediaUri], so it works for a file still on a computer and for a
/// finished download alike.
class ViewerScreen extends StatefulWidget {
  const ViewerScreen({
    super.key,
    required this.name,
    required this.kind,
    this.loadBytes,
    this.loadMediaUri,
    this.onOpenExternal,
  });

  final String name;
  final ViewKind kind;
  final Future<Uint8List> Function()? loadBytes;
  final Future<String> Function()? loadMediaUri;
  final Future<void> Function()? onOpenExternal;

  @override
  State<ViewerScreen> createState() => _ViewerScreenState();
}

class _ViewerScreenState extends State<ViewerScreen> {
  bool loading = true;
  String? error;
  Uint8List? imageBytes;
  PdfControllerPinch? pdf;
  String? text, mediaUri;
  bool truncated = false;
  List<List<String>>? rows;
  Map<String, List<List<String>>>? sheets;
  String? sheet;
  List<String>? paragraphs;

  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  @override
  void dispose() {
    pdf?.dispose();
    super.dispose();
  }

  Future<void> load() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final kind = widget.kind;
      if (isMedia(kind)) {
        mediaUri = await widget.loadMediaUri!();
      } else {
        final bytes = await widget.loadBytes!();
        switch (kind) {
          case ViewKind.image:
            imageBytes = bytes;
          case ViewKind.pdf:
            pdf?.dispose();
            pdf = PdfControllerPinch(document: PdfDocument.openData(bytes));
          case ViewKind.text || ViewKind.json || ViewKind.csv:
            truncated = bytes.length >= viewerLimit(kind);
            final raw = utf8.decode(bytes, allowMalformed: true);
            if (kind == ViewKind.csv) {
              final tab = widget.name.toLowerCase().endsWith('.tsv');
              rows = parseCsv(raw, delimiter: tab ? '\t' : ',');
            } else {
              text = kind == ViewKind.json && !truncated
                  ? prettyJson(raw)
                  : raw;
            }
          case ViewKind.xlsx:
            sheets = await compute(parseXlsx, bytes);
            sheet = sheets!.keys.firstOrNull;
          case ViewKind.docx:
            paragraphs = await compute(parseDocx, bytes);
          default:
            break;
        }
      }
    } catch (err) {
      error = err is FormatException || err is PlatformException
          ? failure(err)
          : 'FileHop could not display this file. Try opening it in another app.';
    }
    if (mounted) setState(() => loading = false);
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 72,
        title: PageTitle(widget.name, kindLabel(widget.kind)),
        actions: [
          if (widget.onOpenExternal != null)
            IconButton(
              tooltip: 'Open in another app',
              icon: const Icon(Icons.open_in_new),
              onPressed: () {
                final messenger = ScaffoldMessenger.of(context);
                unawaited(
                  widget.onOpenExternal!().catchError((Object err) {
                    messenger.showSnackBar(
                      SnackBar(content: Text(failure(err))),
                    );
                  }),
                );
              },
            ),
          const SizedBox(width: 4),
        ],
      ),
      backgroundColor: scheme.surface,
      body: AnimatedSwitcher(
        duration: const Duration(milliseconds: 220),
        child: loading
            ? const Padding(
                key: ValueKey('loading'),
                padding: EdgeInsets.all(16),
                child: SkeletonPreview(),
              )
            : error != null
            ? Padding(
                key: const ValueKey('error'),
                padding: const EdgeInsets.all(16),
                child: Notice(error!, onRetry: load),
              )
            : KeyedSubtree(key: const ValueKey('content'), child: content()),
      ),
    );
  }

  Widget content() {
    final scheme = Theme.of(context).colorScheme;
    switch (widget.kind) {
      case ViewKind.image:
        return ColoredBox(
          color: scheme.surfaceContainerLowest,
          child: InteractiveViewer(
            maxScale: 8,
            child: Center(
              child: Image.memory(
                imageBytes!,
                fit: BoxFit.contain,
                errorBuilder: (_, _, _) => const Padding(
                  padding: EdgeInsets.all(16),
                  child: Notice('Android could not display this image.'),
                ),
              ),
            ),
          ),
        );
      case ViewKind.pdf:
        final controller = pdf!;
        return Stack(
          children: [
            Positioned.fill(
              child: ColoredBox(
                color: scheme.surfaceContainerHighest,
                child: PdfViewPinch(
                  controller: controller,
                  padding: 8,
                  builders: PdfViewPinchBuilders<DefaultBuilderOptions>(
                    options: const DefaultBuilderOptions(),
                    documentLoaderBuilder: (_) => const Padding(
                      padding: EdgeInsets.all(16),
                      child: SkeletonPreview(),
                    ),
                    pageLoaderBuilder: (_) => const SizedBox.shrink(),
                    errorBuilder: (_, _) => const Padding(
                      padding: EdgeInsets.all(16),
                      child: Notice('This PDF could not be displayed.'),
                    ),
                  ),
                ),
              ),
            ),
            Positioned(
              bottom: 16,
              left: 0,
              right: 0,
              child: Center(
                child: ValueListenableBuilder<int>(
                  valueListenable: controller.pageListenable,
                  builder: (_, page, _) => Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: scheme.inverseSurface.withValues(alpha: 0.85),
                      borderRadius: BorderRadius.circular(99),
                    ),
                    child: Text(
                      'Page $page${controller.pagesCount != null ? ' of ${controller.pagesCount}' : ''}',
                      style: TextStyle(
                        color: scheme.onInverseSurface,
                        fontWeight: FontWeight.w600,
                        fontSize: 13,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        );
      case ViewKind.text || ViewKind.json:
        return _TextView(text: text!, truncated: truncated);
      case ViewKind.csv:
        return Column(
          children: [
            if (truncated) const _Note('Showing the first part of this file.'),
            Expanded(child: GridTable(rows: rows!, header: true)),
          ],
        );
      case ViewKind.xlsx:
        final all = sheets!;
        if (all.isEmpty) return const _Note('This workbook has no sheets.');
        return Column(
          children: [
            if (all.length > 1)
              SizedBox(
                height: 54,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  physics: const BouncingScrollPhysics(),
                  padding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
                  children: [
                    for (final name in all.keys)
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: FilterPill(
                          label: name,
                          selected: name == sheet,
                          onTap: () => setState(() => sheet = name),
                        ),
                      ),
                  ],
                ),
              ),
            Expanded(
              child: GridTable(
                key: ValueKey(sheet),
                rows: all[sheet] ?? const [],
                header: false,
              ),
            ),
          ],
        );
      case ViewKind.docx:
        final list = paragraphs!;
        if (list.every((p) => p.trim().isEmpty)) {
          return const _Note('This document has no text to show.');
        }
        return SelectionArea(
          child: ListView.builder(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 32),
            itemCount: list.length,
            itemBuilder: (_, i) => Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: Text(
                list[i].isEmpty ? ' ' : list[i],
                style: const TextStyle(fontSize: 15.5, height: 1.55),
              ),
            ),
          ),
        );
      case ViewKind.video || ViewKind.audio:
        return MediaView(
          key: ValueKey(mediaUri),
          uri: mediaUri!,
          audio: widget.kind == ViewKind.audio,
          title: widget.name,
        );
      case ViewKind.other:
        return const _Note('This file type cannot be shown here.');
    }
  }
}

class _Note extends StatelessWidget {
  const _Note(this.message);
  final String message;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.all(16),
    child: Text(
      message,
      style: TextStyle(color: Theme.of(context).colorScheme.onSurfaceVariant),
    ),
  );
}

/// Monospace, selectable, line-numbered text.
class _TextView extends StatelessWidget {
  const _TextView({required this.text, required this.truncated});
  final String text;
  final bool truncated;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final lines = const LineSplitter().convert(text);
    final gutter = '${lines.length}'.length * 9.0 + 12;
    return Column(
      children: [
        if (truncated)
          const _Note(
            'Showing the first 1 MB. Download the file to read it all.',
          ),
        Expanded(
          child: SelectionArea(
            child: Scrollbar(
              child: ListView.builder(
                padding: const EdgeInsets.fromLTRB(12, 8, 16, 32),
                itemCount: lines.length,
                itemBuilder: (_, i) => Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    SizedBox(
                      width: gutter,
                      child: Text(
                        '${i + 1}',
                        textAlign: TextAlign.right,
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 12,
                          height: 1.6,
                          color: scheme.onSurfaceVariant.withValues(alpha: 0.6),
                        ),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        lines[i].isEmpty ? ' ' : lines[i],
                        style: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 13,
                          height: 1.6,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

/// A scrollable grid for CSV and spreadsheet rows.
class GridTable extends StatelessWidget {
  const GridTable({super.key, required this.rows, required this.header});
  final List<List<String>> rows;
  final bool header;

  static String letters(int i) {
    var n = i;
    var out = '';
    do {
      out = String.fromCharCode(65 + n % 26) + out;
      n = n ~/ 26 - 1;
    } while (n >= 0);
    return out;
  }

  @override
  Widget build(BuildContext context) {
    if (rows.isEmpty) return const _Note('This sheet is empty.');
    final scheme = Theme.of(context).colorScheme;
    final columns = rows.fold<int>(0, (m, r) => r.length > m ? r.length : m);
    final widths = [
      for (var c = 0; c < columns; c++)
        rows
                    .take(60)
                    .fold<int>(
                      4,
                      (m, r) =>
                          c < r.length && r[c].length > m ? r[c].length : m,
                    )
                    .clamp(6, 30) *
                8.0 +
            24,
    ];
    const gutter = 48.0;
    final total = gutter + widths.fold<double>(0, (a, b) => a + b);
    final data = header ? rows.skip(1).toList() : rows;

    Widget cell(String text, double width, {bool bold = false, Color? color}) =>
        Container(
          width: width,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Text(
            text,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 13.5,
              fontWeight: bold ? FontWeight.w700 : FontWeight.w400,
              color: color,
            ),
          ),
        );

    final headRow = Container(
      color: scheme.surfaceContainerHigh,
      child: Row(
        children: [
          cell('', gutter),
          for (var c = 0; c < columns; c++)
            cell(
              header
                  ? (c < rows.first.length ? rows.first[c] : '')
                  : letters(c),
              widths[c],
              bold: true,
              color: header ? null : scheme.onSurfaceVariant,
            ),
        ],
      ),
    );

    return Scrollbar(
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        physics: const BouncingScrollPhysics(),
        child: SizedBox(
          width: total,
          child: Column(
            children: [
              headRow,
              Expanded(
                child: ListView.builder(
                  itemCount: data.length,
                  itemBuilder: (_, r) => Container(
                    decoration: BoxDecoration(
                      color: r.isOdd
                          ? scheme.surfaceContainerLow
                          : Colors.transparent,
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        cell(
                          '${r + 1}',
                          gutter,
                          color: scheme.onSurfaceVariant,
                        ),
                        for (var c = 0; c < columns; c++)
                          cell(c < data[r].length ? data[r][c] : '', widths[c]),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

// ------------------------------------------------------------ media player

class MediaView extends StatefulWidget {
  const MediaView({
    super.key,
    required this.uri,
    required this.audio,
    required this.title,
  });
  final String uri, title;
  final bool audio;

  @override
  State<MediaView> createState() => _MediaViewState();
}

class _MediaViewState extends State<MediaView> {
  late final VideoPlayerController controller = widget.uri.startsWith('http')
      ? VideoPlayerController.networkUrl(Uri.parse(widget.uri))
      : VideoPlayerController.contentUri(Uri.parse(widget.uri));
  String? error;
  bool ready = false;

  @override
  void initState() {
    super.initState();
    unawaited(start());
  }

  Future<void> start() async {
    try {
      await controller.initialize();
      await controller.play();
      if (mounted) setState(() => ready = true);
    } catch (_) {
      if (mounted) {
        setState(
          () => error =
              'This ${widget.audio ? 'audio' : 'video'} format cannot be played here. Try opening it in another app.',
        );
      }
    }
  }

  @override
  void dispose() {
    unawaited(controller.dispose());
    super.dispose();
  }

  String clock(Duration d) {
    final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    return d.inHours > 0 ? '${d.inHours}:$m:$s' : '$m:$s';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (error != null) {
      return Padding(padding: const EdgeInsets.all(16), child: Notice(error!));
    }
    if (!ready) {
      return const Padding(
        padding: EdgeInsets.all(16),
        child: SkeletonPreview(),
      );
    }
    return ValueListenableBuilder<VideoPlayerValue>(
      valueListenable: controller,
      builder: (context, value, _) {
        final total = value.duration.inMilliseconds;
        final position = value.position.inMilliseconds.clamp(
          0,
          total == 0 ? 1 : total,
        );
        return Column(
          children: [
            Expanded(
              child: GestureDetector(
                onTap: () =>
                    value.isPlaying ? controller.pause() : controller.play(),
                behavior: HitTestBehavior.opaque,
                child: Center(
                  child: widget.audio
                      ? Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            IconBadge(Icons.graphic_eq, size: 120),
                            const SizedBox(height: 20),
                            Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 32,
                              ),
                              child: Text(
                                widget.title,
                                textAlign: TextAlign.center,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: Theme.of(context).textTheme.titleMedium
                                    ?.copyWith(fontWeight: FontWeight.w700),
                              ),
                            ),
                          ],
                        )
                      : AspectRatio(
                          aspectRatio: value.aspectRatio,
                          child: VideoPlayer(controller),
                        ),
                ),
              ),
            ),
            Container(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              decoration: BoxDecoration(
                color: scheme.surfaceContainer,
                borderRadius: const BorderRadius.vertical(
                  top: Radius.circular(24),
                ),
              ),
              child: SafeArea(
                top: false,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Slider(
                      value: position.toDouble(),
                      max: total == 0 ? 1 : total.toDouble(),
                      onChanged: (v) =>
                          controller.seekTo(Duration(milliseconds: v.round())),
                    ),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Text(clock(value.position)),
                          Text(
                            clock(value.duration),
                            style: TextStyle(color: scheme.onSurfaceVariant),
                          ),
                        ],
                      ),
                    ),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        IconButton(
                          iconSize: 30,
                          tooltip: 'Back 10 seconds',
                          icon: const Icon(Icons.replay_10),
                          onPressed: () => controller.seekTo(
                            value.position - const Duration(seconds: 10),
                          ),
                        ),
                        const SizedBox(width: 12),
                        IconButton.filled(
                          iconSize: 34,
                          tooltip: value.isPlaying ? 'Pause' : 'Play',
                          icon: Icon(
                            value.isPlaying ? Icons.pause : Icons.play_arrow,
                          ),
                          onPressed: () => value.isPlaying
                              ? controller.pause()
                              : controller.play(),
                        ),
                        const SizedBox(width: 12),
                        IconButton(
                          iconSize: 30,
                          tooltip: 'Forward 10 seconds',
                          icon: const Icon(Icons.forward_10),
                          onPressed: () => controller.seekTo(
                            value.position + const Duration(seconds: 10),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}
