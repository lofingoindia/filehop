import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import 'downloads.dart';
import 'pairing.dart';
import 'protocol.dart';
import 'widgets.dart';

void main() => runApp(const FileHopApp());

class FileHopApp extends StatelessWidget {
  const FileHopApp({super.key, this.api = const FileHop()});

  final FileHop api;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'FileHop',
    theme: ThemeData(colorSchemeSeed: const Color(0xff2f62e6)),
    darkTheme: ThemeData(
      colorSchemeSeed: const Color(0xff7097ff),
      brightness: Brightness.dark,
    ),
    home: Home(api: api),
  );
}

class Home extends StatefulWidget {
  const Home({super.key, required this.api});
  final FileHop api;

  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> with WidgetsBindingObserver {
  List<Computer> computers = [];
  int generation = 0, tab = 0;
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(refresh());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(refresh());
  }

  Future<void> refresh() async {
    final request = ++generation;
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final list = await widget.api.computers();
      if (!mounted || request != generation) return;
      setState(() {
        computers = list
            .map(
              (computer) => computer.withStatus(
                computer.status == 'pairing'
                    ? 'pairing'
                    : computer.lastSeen > 0
                    ? 'reconnecting'
                    : 'connecting',
              ),
            )
            .toList();
        loading = false;
      });
      // Keep discovery bounded on networks where multiple saved computers are absent.
      for (
        var offset = 0;
        offset < list.length && mounted && request == generation;
        offset += 3
      ) {
        await Future.wait(
          list.skip(offset).take(3).map((computer) async {
            if (computer.status == 'pairing') return;
            Computer updated;
            try {
              updated = await widget.api.session(computer);
            } on PlatformException catch (err) {
              updated = computer.withStatus(switch (err.code) {
                'revoked' => computer.lastSeen == 0 ? 'unavailable' : 'revoked',
                'identity' || 'permission' => 'unavailable',
                _ => 'offline',
              });
            }
            if (!mounted || request != generation) return;
            setState(
              () => computers = [
                for (final item in computers)
                  item.id == updated.id ? updated : item,
              ],
            );
          }),
        );
      }
    } catch (err) {
      if (mounted && request == generation) {
        setState(() {
          error = failure(err);
          loading = false;
        });
      }
    }
  }

  Future<void> scan() async {
    final raw = await Navigator.of(context).push<String>(
      MaterialPageRoute(builder: (_) => ScanScreen(api: widget.api)),
    );
    if (raw == null || !mounted) return;
    if (classifyQr(raw) == QrKind.individual) {
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => FileScreen(
            api: widget.api,
            source: FileSource.individual(raw),
            sourceName: 'Individual FileHop link',
          ),
        ),
      );
      return;
    }
    try {
      final verified = await widget.api.beginPairingQr(raw);
      if (mounted) await approvePairing(verified);
    } catch (err) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(failure(err))));
      }
    }
  }

  Future<void> enterPairingCode() async {
    final verified = await Navigator.of(context).push<NearbyComputer>(
      MaterialPageRoute(builder: (_) => PairCodeScreen(api: widget.api)),
    );
    if (verified != null && mounted) await approvePairing(verified);
  }

  Future<void> approvePairing(NearbyComputer verified) async {
    final confirmed = await confirm(
      context,
      'Pair with ${verified.name}?',
      'Verified computer at ${verified.endpoint} · ${verified.id.substring(verified.id.length - 8)}',
      action: 'Confirm pairing',
    );
    if (!mounted) return;
    if (!confirmed) {
      try {
        await widget.api.cancelPairing(verified.id);
      } catch (err) {
        if (mounted) {
          ScaffoldMessenger.of(context)
              .showSnackBar(SnackBar(content: Text(failure(err))));
        }
      }
      return;
    }
    await completePairing(verified.id, verified.name);
  }

  Future<void> completePairing(String id, String name) async {
    final paired = await showDialog<Computer>(
      barrierDismissible: false,
      context: context,
      builder: (_) => PairingProgress(api: widget.api, id: id, name: name),
    );
    if (!mounted) return;
    if (paired != null) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('Paired with ${paired.name}')));
      setState(() => tab = 0);
    }
    await refresh();
  }

  Future<void> open(Computer computer) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => LibraryScreen(api: widget.api, computer: computer),
      ),
    );
    if (mounted) await refresh();
  }

  Future<void> remove(Computer computer) async {
    if (!await confirm(
      context,
      'Remove ${computer.name}?',
      computer.status == 'pairing'
          ? 'Cancel the pending pairing request.'
          : 'To revoke access on the computer, open Paired devices in FileHop.',
    )) {
      return;
    }
    try {
      if (computer.status == 'pairing') {
        await widget.api.cancelPairing(computer.id);
      } else {
        await widget.api.remove(computer.id);
      }
      if (mounted) await refresh();
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('FileHop'),
      actions: [
        if (tab == 0)
          IconButton(
            tooltip: 'Enter pairing code',
            onPressed: enterPairingCode,
            icon: const Icon(Icons.pin_outlined),
          ),
        if (tab == 0)
          IconButton(
            tooltip: 'Refresh computers',
            onPressed: refresh,
            icon: const Icon(Icons.refresh),
          ),
      ],
    ),
    floatingActionButton: tab == 0
        ? FloatingActionButton.extended(
            onPressed: scan,
            icon: const Icon(Icons.qr_code_scanner),
            label: const Text('Scan QR'),
          )
        : null,
    body: switch (tab) {
      1 => DownloadsScreen(api: widget.api),
      2 => SettingsScreen(api: widget.api),
      _ => RefreshIndicator(
        onRefresh: refresh,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 100),
          children: [
            Text(
              'Computers',
              style: Theme.of(context).textTheme.headlineMedium,
            ),
            const SizedBox(height: 12),
            if (loading) const LinearProgressIndicator(),
            if (error != null)
              ListTile(
                title: Text(error!),
                trailing: TextButton(
                  onPressed: refresh,
                  child: const Text('Retry'),
                ),
              ),
            if (!loading && computers.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 24),
                child: Text(
                  'Choose Pair device on your computer, then scan its QR or enter its seven-character code. You can also scan individual file links.',
                ),
              ),
            for (final computer in computers)
              Card(
                child: ListTile(
                  leading: const Icon(Icons.computer),
                  title: Text(computer.name),
                  subtitle: Text(
                    '${statusLabel(computer.status)}${computer.lastSeen > 0 ? ' · Seen ${dateTime(DateTime.fromMillisecondsSinceEpoch(computer.lastSeen))}' : ''}',
                  ),
                  onTap: () => computer.status == 'pairing'
                      ? completePairing(computer.id, computer.name)
                      : open(computer),
                  trailing: IconButton(
                    icon: const Icon(Icons.link_off),
                    tooltip: 'Remove computer',
                    onPressed: () => remove(computer),
                  ),
                ),
              ),
          ],
        ),
      ),
    },
    bottomNavigationBar: NavigationBar(
      selectedIndex: tab,
      onDestinationSelected: (value) => setState(() => tab = value),
      destinations: const [
        NavigationDestination(icon: Icon(Icons.computer), label: 'Computers'),
        NavigationDestination(
          icon: Icon(Icons.download_outlined),
          label: 'Downloads',
        ),
        NavigationDestination(
          icon: Icon(Icons.settings_outlined),
          label: 'Settings',
        ),
      ],
    ),
  );
}

class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key, required this.api});
  final FileHop api;
  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  final scanner = MobileScannerController(formats: [BarcodeFormat.qrCode]);
  final input = TextEditingController();
  bool done = false;
  String? error;

  void accept(String raw) {
    if (done) return;
    try {
      classifyQr(raw);
    } on FormatException catch (err) {
      if (error != err.message) setState(() => error = err.message);
      return;
    }
    done = true;
    Navigator.pop(context, raw);
  }

  Future<void> pasteLink() async {
    final result = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Enter a FileHop link'),
        content: TextField(
          controller: input,
          keyboardType: TextInputType.url,
          decoration: const InputDecoration(labelText: 'FileHop link'),
          maxLines: 2,
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, input.text.trim()),
            child: const Text('Open'),
          ),
        ],
      ),
    );
    input.clear();
    if (mounted && result != null) accept(result);
  }

  @override
  void dispose() {
    unawaited(scanner.dispose());
    input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Scan FileHop QR')),
    body: Column(
      children: [
        Expanded(
          child: MobileScanner(
            controller: scanner,
            onDetect: (capture) {
              for (final barcode in capture.barcodes) {
                if (barcode.rawValue case final String raw) accept(raw);
              }
            },
            errorBuilder: (context, err) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Text(
                      'The camera is unavailable. Allow camera access in Android settings or enter the link.',
                    ),
                    TextButton(
                      onPressed: widget.api.systemSettings,
                      child: const Text('Android settings'),
                    ),
                    TextButton(
                      onPressed: () async {
                        await scanner.stop();
                        await scanner.start();
                      },
                      child: const Text('Retry camera'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
          child: Column(
            children: [
              Text(
                error ?? 'Point the camera at a pairing code or a file code.',
              ),
              TextButton(
                onPressed: pasteLink,
                child: const Text('Enter a link'),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

class LibraryScreen extends StatefulWidget {
  const LibraryScreen({super.key, required this.api, required this.computer});
  final FileHop api;
  final Computer computer;
  @override
  State<LibraryScreen> createState() => _LibraryScreenState();
}

class _LibraryScreenState extends State<LibraryScreen> {
  List<SharedFile> files = [];
  String search = '', category = 'All', sort = 'Recent';
  String? error;
  bool busy = true;

  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  Future<void> load({String? address, int? port}) async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      if (address != null) {
        await widget.api.session(widget.computer, address: address, port: port);
      }
      final next = await widget.api.library(widget.computer.id);
      if (mounted) setState(() => files = next);
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> updateAddress() async {
    String address = widget.computer.address;
    String port = '${widget.computer.port}';
    final accepted = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Connect by address'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text(
              'Use the companion address shown in FileHop on your computer.',
            ),
            TextFormField(
              initialValue: address,
              onChanged: (text) => address = text,
              decoration: const InputDecoration(labelText: 'IPv4 address'),
            ),
            TextFormField(
              initialValue: port,
              onChanged: (text) => port = text,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'Companion port'),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Connect'),
          ),
        ],
      ),
    );
    if (accepted == true && mounted) {
      await load(address: address.trim(), port: int.tryParse(port) ?? 0);
    }
  }

  @override
  Widget build(BuildContext context) {
    final visible = files
        .where(
          (f) =>
              (category == 'All' || f.category == category) &&
              f.name.toLowerCase().contains(search),
        )
        .toList();
    visible.sort(switch (sort) {
      'Name' => (a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()),
      'Size' => (a, b) => b.size.compareTo(a.size),
      _ => (a, b) => b.updatedAt.compareTo(a.updatedAt),
    });
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.computer.name),
        actions: [
          PopupMenuButton<String>(
            tooltip: 'Computer options',
            onSelected: (choice) {
              if (choice == 'address') unawaited(updateAddress());
            },
            enabled: !busy,
            itemBuilder: (_) => const [
              PopupMenuItem(
                value: 'address',
                child: Text('Connect by address'),
              ),
            ],
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
            child: TextField(
              decoration: const InputDecoration(
                prefixIcon: Icon(Icons.search),
                labelText: 'Find files',
              ),
              onChanged: (value) =>
                  setState(() => search = value.trim().toLowerCase()),
            ),
          ),
          Row(
            children: [
              const SizedBox(width: 16),
              Expanded(
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final name in [
                        'All',
                        'Documents',
                        'Images',
                        'Media',
                        'Other',
                      ])
                        Padding(
                          padding: const EdgeInsets.only(right: 8),
                          child: ChoiceChip(
                            label: Text(name),
                            selected: name == category,
                            onSelected: (_) => setState(() => category = name),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
              PopupMenuButton<String>(
                tooltip: 'Sort files',
                icon: const Icon(Icons.sort),
                onSelected: (value) => setState(() => sort = value),
                itemBuilder: (_) => [
                  for (final name in ['Recent', 'Name', 'Size'])
                    CheckedPopupMenuItem(
                      value: name,
                      checked: name == sort,
                      child: Text(name),
                    ),
                ],
              ),
            ],
          ),
          if (busy) const LinearProgressIndicator(),
          if (error != null)
            ListTile(
              title: Text(error!),
              trailing: TextButton(
                onPressed: busy ? null : load,
                child: const Text('Retry'),
              ),
            ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () async {
                if (!busy) await load();
              },
              child: ListView.builder(
                physics: const AlwaysScrollableScrollPhysics(),
                itemCount: visible.isEmpty ? 1 : visible.length,
                itemBuilder: (context, index) {
                  if (visible.isEmpty) {
                    return Padding(
                      padding: const EdgeInsets.all(24),
                      child: Text(
                        busy
                            ? 'Loading library…'
                            : error != null
                            ? 'Library unavailable.'
                            : files.isEmpty
                            ? 'No files shared yet.'
                            : 'No files match your filters.',
                      ),
                    );
                  }
                  final file = visible[index];
                  return ListTile(
                    leading: Icon(
                      file.category == 'Images'
                          ? Icons.image_outlined
                          : Icons.insert_drive_file_outlined,
                    ),
                    title: Text(file.name),
                    subtitle: Text(
                      '${fileSize(file.size)} · Version ${file.version}${file.available ? '' : ' · ${statusLabel(file.status)}'}',
                    ),
                    onTap: () => Navigator.of(context).push(
                      MaterialPageRoute(
                        builder: (_) => FileScreen(
                          api: widget.api,
                          source: FileSource.paired(
                            widget.computer.id,
                            file.id,
                          ),
                          sourceName: widget.computer.name,
                          initial: file,
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class FileScreen extends StatefulWidget {
  const FileScreen({
    super.key,
    required this.api,
    required this.source,
    required this.sourceName,
    this.initial,
  });
  final FileHop api;
  final FileSource source;
  final String sourceName;
  final SharedFile? initial;
  @override
  State<FileScreen> createState() => _FileScreenState();
}

class _FileScreenState extends State<FileScreen> {
  SharedFile? file;
  Uint8List? preview;
  bool loading = false, previewing = false, startingDownload = false;
  String? error;

  @override
  void initState() {
    super.initState();
    file = widget.initial;
    unawaited(refresh());
  }

  Future<void> refresh() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final value = await widget.api.metadata(widget.source);
      if (!mounted) return;
      setState(() {
        if (file?.sha256 != value.sha256 || !value.available) preview = null;
        file = value;
      });
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  Future<void> download(SharedFile value) async {
    setState(() {
      startingDownload = true;
      error = null;
    });
    try {
      await widget.api.startDownload(widget.source, widget.sourceName, value);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: const Text('Added to Downloads'),
          action: SnackBarAction(
            label: 'View',
            onPressed: () {
              if (!mounted) return;
              unawaited(
                Navigator.of(context).push<void>(
                  MaterialPageRoute(
                    builder: (_) => Scaffold(
                      appBar: AppBar(title: const Text('FileHop')),
                      body: DownloadsScreen(api: widget.api),
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      );
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => startingDownload = false);
    }
  }

  Future<void> showPreview(SharedFile value) async {
    setState(() {
      previewing = true;
      error = null;
    });
    try {
      final bytes = await widget.api.preview(widget.source, value);
      if (mounted && identical(file, value)) setState(() => preview = bytes);
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => previewing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final value = file;
    final canPreview =
        value != null &&
        value.available &&
        value.verifiable &&
        (value.preview == 'text' ||
            ((value.preview == 'image' || value.preview == 'pdf') &&
                value.size <= 12 * 1024 * 1024));
    return Scaffold(
      appBar: AppBar(
        title: const Text('File details'),
        actions: [
          IconButton(
            tooltip: 'Check for updates',
            onPressed: loading || previewing ? null : refresh,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          if (loading || previewing || startingDownload)
            const LinearProgressIndicator(),
          if (value != null) ...[
            Text(value.name, style: Theme.of(context).textTheme.headlineSmall),
            const SizedBox(height: 8),
            Text(widget.sourceName),
            Text(
              '${fileSize(value.size)} · Version ${value.version} · ${statusLabel(value.status)}',
            ),
            Text('Updated ${dateTime(value.updatedAt)}'),
            const SizedBox(height: 16),
            if (value.available && value.verifiable)
              FilledButton.icon(
                onPressed: loading || startingDownload
                    ? null
                    : () => download(value),
                icon: const Icon(Icons.download_outlined),
                label: const Text('Download'),
              ),
            if (value.available && !value.verifiable)
              const Text(
                'Update FileHop on the computer to enable verified downloads.',
              ),
            if (canPreview)
              OutlinedButton.icon(
                onPressed: loading || previewing
                    ? null
                    : () => showPreview(value),
                icon: const Icon(Icons.visibility_outlined),
                label: const Text('Preview'),
              ),
            if (preview != null && value.preview == 'text') ...[
              if (value.size > preview!.length)
                const Text('Showing the first 64 KB.'),
              SelectableText(utf8.decode(preview!, allowMalformed: true)),
            ],
            if (preview != null && value.preview != 'text') ...[
              if (value.preview == 'pdf') const Text('First page'),
              Image.memory(
                preview!,
                cacheWidth: 1440,
                errorBuilder: (_, _, _) =>
                    const Text('Android could not display this image.'),
              ),
            ],
          ],
          if (error != null)
            Text(
              error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
        ],
      ),
    );
  }
}

class SettingsScreen extends StatelessWidget {
  const SettingsScreen({super.key, required this.api});
  final FileHop api;

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.all(16),
    children: [
      Text('Settings', style: Theme.of(context).textTheme.headlineMedium),
      ListTile(
        leading: const Icon(Icons.security),
        title: const Text('Local network sharing'),
        subtitle: const Text(
          'Paired computers use an encrypted connection. Individual file links use local HTTP.',
        ),
      ),
      ListTile(
        leading: const Icon(Icons.settings_outlined),
        title: const Text('Android permissions'),
        subtitle: const Text(
          'Manage camera access and download notifications.',
        ),
        onTap: api.systemSettings,
      ),
    ],
  );
}

String statusLabel(String raw) => switch (raw) {
  'online' => 'Reachable',
  'offline' => 'Offline',
  'connecting' => 'Connecting',
  'pairing' => 'Awaiting pairing approval',
  'reconnecting' => 'Reconnecting',
  'revoked' => 'Access revoked',
  'available' => 'Available',
  'paused' => 'Sharing paused',
  _ => 'Unavailable',
};
