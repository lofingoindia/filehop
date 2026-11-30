import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'computer_picker.dart';
import 'demo.dart';
import 'downloads.dart';
import 'pairing.dart';
import 'protocol.dart';
import 'viewer.dart';
import 'widgets.dart';

void main() =>
    runApp(FileHopApp(api: demoMode ? DemoFileHop() : const FileHop()));

class FileHopApp extends StatelessWidget {
  const FileHopApp({super.key, this.api = const FileHop()});

  final FileHop api;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'FileHop',
    theme: buildTheme(Brightness.light),
    darkTheme: buildTheme(Brightness.dark),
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
  static const _prefKey = 'selected_computer';
  List<Computer> computers = [];
  int generation = 0, tab = 0, libraryToken = 0;
  bool loading = true;
  String? error, selectedId;
  bool searching = false;
  int downloadsToken = 0;
  String searchText = '';
  final searchController = TextEditingController();
  final searchFocus = FocusNode();

  void openSearch() {
    setState(() => searching = true);
    searchFocus.requestFocus();
  }

  void closeSearch() {
    searchController.clear();
    searchFocus.unfocus();
    setState(() {
      searching = false;
      searchText = '';
    });
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(start());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    searchController.dispose();
    searchFocus.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(refresh());
  }

  Future<void> start() async {
    try {
      selectedId = (await SharedPreferences.getInstance()).getString(_prefKey);
    } catch (_) {}
    if (mounted) await refresh();
  }

  Future<void> persist(String? id) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (id == null) {
        await prefs.remove(_prefKey);
      } else {
        await prefs.setString(_prefKey, id);
      }
    } catch (_) {}
  }

  void select(String id) {
    if (id == selectedId) return;
    searchController.clear();
    setState(() {
      selectedId = id;
      searching = false;
      searchText = '';
    });
    unawaited(persist(id));
  }

  Computer? get current {
    for (final computer in computers) {
      if (computer.id == selectedId) return computer;
    }
    return computers.isEmpty ? null : computers.first;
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
      // Keep the remembered computer; fall back to the first one only when it is gone.
      final keep = list.any((computer) => computer.id == selectedId);
      final nextId = keep ? selectedId : list.firstOrNull?.id;
      if (nextId != selectedId) unawaited(persist(nextId));
      setState(() {
        selectedId = nextId;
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
      // Check the selected computer first, then the rest in bounded batches.
      final ordered = [
        ...list.where((computer) => computer.id == nextId),
        ...list.where((computer) => computer.id != nextId),
      ];
      for (
        var offset = 0;
        offset < ordered.length && mounted && request == generation;
        offset += 3
      ) {
        await Future.wait(
          ordered.skip(offset).take(3).map((computer) async {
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
      select(paired.id);
      setState(() => tab = 0);
    }
    await refresh();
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
      if (!mounted) return;
      if (computer.id == selectedId) {
        selectedId = null;
        unawaited(persist(null));
      }
      await refresh();
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    }
  }

  Future<void> updateAddress(Computer computer) async {
    String address = computer.address;
    String port = '${computer.port}';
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
            const SizedBox(height: 16),
            TextFormField(
              initialValue: address,
              onChanged: (text) => address = text,
              decoration: const InputDecoration(labelText: 'IPv4 address'),
            ),
            const SizedBox(height: 12),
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
    if (accepted != true || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      final updated = await widget.api.session(
        computer,
        address: address.trim(),
        port: int.tryParse(port) ?? 0,
      );
      if (!mounted) return;
      setState(() {
        computers = [
          for (final item in computers) item.id == updated.id ? updated : item,
        ];
        libraryToken++;
      });
    } catch (err) {
      messenger.showSnackBar(SnackBar(content: Text(failure(err))));
    }
  }

  Widget filesTab(Computer? computer) {
    if (computer == null) {
      if (loading) {
        return const SingleChildScrollView(
          physics: NeverScrollableScrollPhysics(),
          padding: EdgeInsets.fromLTRB(16, 12, 16, 0),
          child: SkeletonList(count: 6),
        );
      }
      return Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (error != null) Notice(error!, onRetry: refresh),
              const EmptyState(
                icon: Icons.computer_outlined,
                title: 'No computers',
                message: 'Choose Pair device in FileHop on your computer, then scan the QR or enter its pairing code.',
              ),
              const SizedBox(height: 8),
              FilledButton.icon(
                onPressed: scan,
                icon: const Icon(Icons.qr_code_scanner),
                label: const Text('Scan QR'),
              ),
              TextButton.icon(
                onPressed: enterPairingCode,
                icon: const Icon(Icons.pin_outlined),
                label: const Text('Enter pairing code'),
              ),
            ],
          ),
        ),
      );
    }
    if (computer.status == 'pairing') {
      return Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (error != null) Notice(error!, onRetry: refresh),
              const EmptyState(
                icon: Icons.link,
                title: 'Pairing pending',
                message: 'Approve this phone in FileHop on the computer.',
              ),
              FilledButton(
                onPressed: () => completePairing(computer.id, computer.name),
                child: const Text('Check approval'),
              ),
            ],
          ),
        ),
      );
    }
    return Column(
      children: [
        if (error != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
            child: Notice(error!, onRetry: refresh),
          ),
        Expanded(
          child: LibraryView(
            key: ValueKey(computer.id),
            api: widget.api,
            computer: computer,
            reloadToken: libraryToken,
            query: searchText.trim().toLowerCase(),
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final computer = current;
    final onFiles = tab == 0 && computer != null;
    return PopScope(
      canPop: !searching,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) closeSearch();
      },
      child: Scaffold(
        extendBody: true,
        appBar: onFiles
            ? PreferredSize(
                preferredSize: const Size.fromHeight(68),
                child: Material(
                  color: Theme.of(context).colorScheme.surface,
                  child: SafeArea(
                    bottom: false,
                    child: SizedBox(
                      height: 68,
                      child: AnimatedSwitcher(
                        duration: const Duration(milliseconds: 220),
                        switchInCurve: Curves.easeOutCubic,
                        transitionBuilder: (child, animation) => FadeTransition(
                          opacity: animation,
                          child: SlideTransition(
                            position: Tween(
                              begin: const Offset(0.04, 0),
                              end: Offset.zero,
                            ).animate(animation),
                            child: child,
                          ),
                        ),
                        child: searching
                            ? _searchBar(context)
                            : _mainBar(context, computer),
                      ),
                    ),
                  ),
                ),
              )
            : AppBar(
                toolbarHeight: 72,
                title: tab == 1
                    ? const PageTitle(
                        'Downloads',
                        'Saved in Downloads / FileHop on this phone',
                      )
                    : tab == 2
                    ? const PageTitle(
                        'Settings',
                        'Privacy and permissions for this phone',
                      )
                    : const Text('FileHop'),
              ),
        body: IndexedStack(
          index: tab,
          children: [
            filesTab(computer),
            DownloadsScreen(api: widget.api, refreshToken: downloadsToken),
            SettingsScreen(api: widget.api),
          ],
        ),
        bottomNavigationBar: FancyNavBar(
          selected: tab,
          onSelect: (value) {
            if (value != 0) closeSearch();
            if (value == 1) downloadsToken++;
            setState(() => tab = value);
          },
          items: const [
            NavItem(Icons.folder_outlined, Icons.folder, 'Files'),
            NavItem(Icons.download_outlined, Icons.download, 'Downloads'),
            NavItem(Icons.settings_outlined, Icons.settings, 'Settings'),
          ],
        ),
      ),
    );
  }

  Widget _mainBar(BuildContext context, Computer computer) => Padding(
    key: const ValueKey('main-bar'),
    padding: const EdgeInsets.symmetric(horizontal: 12),
    child: Row(
      children: [
        Expanded(
          child: ComputerPicker(
            computers: computers,
            selected: computer,
            statusLabel: statusLabel,
            statusTone: statusTone,
            onSelect: (item) => select(item.id),
            onPairByCode: enterPairingCode,
            onAddress: computer.status == 'pairing'
                ? null
                : () => unawaited(updateAddress(computer)),
            onRemove: () => unawaited(remove(computer)),
          ),
        ),
        const SizedBox(width: 8),
        HeaderAction(
          icon: Icons.search,
          tooltip: 'Search files',
          onPressed: computer.status == 'pairing' ? null : openSearch,
        ),
        const SizedBox(width: 8),
        HeaderAction(
          icon: Icons.qr_code_scanner,
          tooltip: 'Scan QR',
          onPressed: scan,
        ),
        const SizedBox(width: 8),
        HeaderAction(
          icon: Icons.refresh,
          tooltip: 'Refresh computers',
          onPressed: refresh,
        ),
      ],
    ),
  );

  Widget _searchBar(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      key: const ValueKey('search-bar'),
      padding: const EdgeInsets.symmetric(horizontal: 12),
      child: Row(
        children: [
          HeaderAction(
            icon: Icons.arrow_back,
            tooltip: 'Close search',
            onPressed: closeSearch,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: SizedBox(
              height: headerControl,
              child: TextField(
                controller: searchController,
                focusNode: searchFocus,
                autofocus: true,
                textInputAction: TextInputAction.search,
                onChanged: (value) => setState(() => searchText = value),
                style: const TextStyle(fontSize: 16),
                decoration: InputDecoration(
                  hintText: 'Search files',
                  isDense: true,
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 12,
                  ),
                  suffixIcon: searchText.isEmpty
                      ? null
                      : IconButton(
                          tooltip: 'Clear',
                          icon: const Icon(Icons.close, size: 20),
                          color: scheme.onSurfaceVariant,
                          onPressed: () {
                            searchController.clear();
                            setState(() => searchText = '');
                          },
                        ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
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
        Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(20, 18, 20, 24),
          decoration: BoxDecoration(
            color: Theme.of(context).colorScheme.surfaceContainer,
            borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
          ),
          child: Column(
            children: [
              Text(
                error ?? 'Point the camera at a pairing code or a file code.',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: error != null
                      ? Theme.of(context).colorScheme.error
                      : Theme.of(context).colorScheme.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: pasteLink,
                icon: const Icon(Icons.link),
                label: const Text('Enter a link'),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

class LibraryView extends StatefulWidget {
  const LibraryView({
    super.key,
    required this.api,
    required this.computer,
    this.reloadToken = 0,
    this.query = '',
  });
  final FileHop api;
  final Computer computer;
  final int reloadToken;
  final String query;
  @override
  State<LibraryView> createState() => _LibraryViewState();
}

class _LibraryViewState extends State<LibraryView> {
  List<SharedFile> files = [];
  String category = 'All', sort = 'Recent';
  String? error;
  bool busy = true;

  // Statuses set while the home screen is still reaching the computer.
  static bool pending(String status) =>
      status == 'connecting' || status == 'reconnecting';

  @override
  void initState() {
    super.initState();
    if (!pending(widget.computer.status)) unawaited(load());
  }

  @override
  void didUpdateWidget(LibraryView old) {
    super.didUpdateWidget(old);
    if (old.reloadToken != widget.reloadToken ||
        (pending(old.computer.status) && !pending(widget.computer.status))) {
      unawaited(load());
    }
  }

  Future<void> load() async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final next = await widget.api.library(widget.computer.id);
      if (mounted) setState(() => files = next);
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final visible = files
        .where(
          (f) =>
              (category == 'All' || f.category == category) &&
              f.name.toLowerCase().contains(widget.query),
        )
        .toList();
    visible.sort(switch (sort) {
      'Name' => (a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()),
      'Size' => (a, b) => b.size.compareTo(a.size),
      _ => (a, b) => b.updatedAt.compareTo(a.updatedAt),
    });
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Row(
            children: [
              Expanded(
                child: SizedBox(
                  height: 40,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    physics: const BouncingScrollPhysics(),
                    padding: const EdgeInsets.only(left: 16, right: 8),
                    children: [
                      for (final name in [
                        'All',
                        'Documents',
                        'Images',
                        'Media',
                        'Other',
                      ])
                        Padding(
                          padding: const EdgeInsets.only(right: 8, top: 1),
                          child: FilterPill(
                            label: name,
                            selected: name == category,
                            onTap: () => setState(() => category = name),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
              PopupMenuButton<String>(
                tooltip: 'Sort files',
                icon: const Icon(Icons.sort),
                offset: const Offset(0, 44),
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
              const SizedBox(width: 4),
            ],
          ),
        ),
        if (error != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
            child: Notice(error!, onRetry: busy ? null : load),
          ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: () async {
              if (!busy) await load();
            },
            child: ListView.builder(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 110),
              itemCount: visible.isEmpty ? 1 : visible.length,
              itemBuilder: (context, index) {
                if (visible.isEmpty) {
                  return busy
                      ? const SkeletonList(count: 6)
                      : EmptyState(
                          icon: error != null
                              ? Icons.cloud_off_outlined
                              : Icons.folder_open_outlined,
                          title: error != null
                              ? 'Library unavailable'
                              : files.isEmpty
                              ? 'No files shared yet'
                              : 'No matches',
                          message: error != null
                              ? 'Check that your computer is on the same Wi-Fi, then retry.'
                              : files.isEmpty
                              ? 'Add files in FileHop on your computer and they show up here.'
                              : 'No files match your filters.',
                        );
                }
                final file = visible[index];
                return Card(
                  clipBehavior: Clip.antiAlias,
                  child: InkWell(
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
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
                      child: Row(
                        children: [
                          IconBadge(fileIcon(file.category, file.name)),
                          const SizedBox(width: 14),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  file.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: Theme.of(context).textTheme.titleSmall
                                      ?.copyWith(
                                        fontWeight: FontWeight.w700,
                                        fontSize: 15,
                                      ),
                                ),
                                const SizedBox(height: 3),
                                Text(
                                  '${fileSize(file.size)} · Version ${file.version}${file.available ? '' : ' · ${statusLabel(file.status)}'}',
                                  style: Theme.of(context).textTheme.bodySmall
                                      ?.copyWith(
                                        color: Theme.of(context)
                                            .colorScheme
                                            .onSurfaceVariant,
                                      ),
                                ),
                              ],
                            ),
                          ),
                          Icon(
                            Icons.chevron_right,
                            color: Theme.of(context)
                                .colorScheme
                                .onSurfaceVariant,
                          ),
                        ],
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ),
      ],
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
  bool loading = false, startingDownload = false;
  String? error;
  Download? dl;
  Timer? poll;

  @override
  void initState() {
    super.initState();
    file = widget.initial;
    unawaited(refresh());
  }

  @override
  void dispose() {
    poll?.cancel();
    super.dispose();
  }

  /// Follows one download until it stops, updating the progress card here.
  Future<void> track(int id) async {
    poll?.cancel();
    Future<void> tick() async {
      try {
        final item = (await widget.api.downloads())
            .where((d) => d.id == id)
            .firstOrNull;
        if (!mounted || item == null) return;
        final wasActive = dl?.active ?? true;
        setState(() => dl = item);
        if (item.active) {
          poll = Timer(const Duration(milliseconds: 900), tick);
        } else if (item.completed && wasActive) {
          showDone();
        }
      } catch (_) {
        if (mounted) poll = Timer(const Duration(seconds: 2), tick);
      }
    }

    await tick();
  }

  void showDone() {
    final messenger = ScaffoldMessenger.of(context);
    messenger.hideCurrentSnackBar();
    messenger.showSnackBar(
      SnackBar(
        content: const Text('File downloaded successfully'),
        action: SnackBarAction(
          label: 'View',
          onPressed: () {
            if (!mounted) return;
            unawaited(
              Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => Scaffold(
                    appBar: AppBar(
                      toolbarHeight: 72,
                      title: const PageTitle(
                        'Downloads',
                        'Saved in Downloads / FileHop on this phone',
                      ),
                    ),
                    body: DownloadsScreen(api: widget.api),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  Future<void> refresh() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final value = await widget.api.metadata(widget.source);
      if (!mounted) return;
      setState(() => file = value);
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
      final id = await widget.api.startDownload(
        widget.source,
        widget.sourceName,
        value,
      );
      if (!mounted) return;
      dl = null;
      unawaited(track(id));
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => startingDownload = false);
    }
  }

  /// Opens the full-screen viewer, fetching the verified file on demand.
  Future<void> openPreview(SharedFile value) async {
    final kind = viewKindOf(value.name, value.mime);
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => ViewerScreen(
          name: value.name,
          kind: kind,
          loadBytes: () => widget.api.preview(
            widget.source,
            value,
            limit: viewerLimit(kind),
            kind: isTextLike(kind) ? 'text' : 'raw',
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final value = file;
    final scheme = Theme.of(context).colorScheme;
    final kind = value == null
        ? ViewKind.other
        : viewKindOf(value.name, value.mime);
    final canDownload = value != null && value.available && value.verifiable;
    final canPreview = canDownload && canPreviewRemote(kind, value.size);
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 72,
        title: PageTitle('File details', widget.sourceName),
        actions: [
          IconButton(
            tooltip: 'Check for updates',
            onPressed: loading ? null : refresh,
            icon: const Icon(Icons.refresh),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (value == null && error == null) const SkeletonDetail(),
          if (value != null) ...[
            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    IconBadge(fileIcon(value.category, value.name), size: 56),
                    const SizedBox(height: 16),
                    Text(
                      value.name,
                      style: Theme.of(context).textTheme.titleLarge?.copyWith(
                        fontWeight: FontWeight.w800,
                        letterSpacing: -0.3,
                      ),
                    ),
                    const SizedBox(height: 14),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        StatusPill(
                          statusLabel(value.status),
                          statusTone(value.status),
                        ),
                        _InfoChip(Icons.straighten, fileSize(value.size)),
                        _InfoChip(
                          Icons.layers_outlined,
                          'Version ${value.version}',
                        ),
                        if (kind != ViewKind.other)
                          _InfoChip(Icons.visibility_outlined, kindLabel(kind)),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Text(
                      'Updated ${dateTime(value.updatedAt)}',
                      style: Theme.of(context).textTheme.bodySmall
                          ?.copyWith(color: scheme.onSurfaceVariant),
                    ),
                  ],
                ),
              ),
            ),
            if (dl != null) _DownloadProgress(dl!),
            if (value.available && !value.verifiable)
              const Notice(
                'Update FileHop on the computer to enable verified downloads.',
                isError: false,
              ),
            if (canDownload && !canPreview && isMedia(kind))
              const Notice(
                'Download this file, then tap it in Downloads to play it here.',
                isError: false,
              ),
          ],
          if (error != null) ...[const SizedBox(height: 12), Notice(error!)],
        ],
      ),
      bottomNavigationBar: canDownload
          ? Container(
              decoration: BoxDecoration(
                color: scheme.surfaceContainer,
                border: Border(
                  top: BorderSide(
                    color: scheme.outlineVariant.withValues(alpha: 0.6),
                  ),
                ),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.08),
                    blurRadius: 16,
                    offset: const Offset(0, -4),
                  ),
                ],
              ),
              child: SafeArea(
                top: false,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
                  child: Row(
                    children: [
                      if (canPreview) ...[
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: loading
                                ? null
                                : () => openPreview(value),
                            icon: const Icon(Icons.visibility_outlined),
                            label: const Text('Preview'),
                          ),
                        ),
                        const SizedBox(width: 12),
                      ],
                      Expanded(
                        child: FilledButton.icon(
                          onPressed:
                              loading ||
                                  startingDownload ||
                                  (dl?.active ?? false)
                              ? null
                              : () => download(value),
                          icon: Icon(
                            dl?.completed == true
                                ? Icons.replay
                                : Icons.download_outlined,
                          ),
                          label: Text(
                            startingDownload
                                ? 'Starting…'
                                : (dl?.active ?? false)
                                ? 'Downloading…'
                                : dl?.completed == true
                                ? 'Download again'
                                : 'Download',
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            )
          : null,
    );
  }
}

class SettingsScreen extends StatelessWidget {
  const SettingsScreen({super.key, required this.api});
  final FileHop api;

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.fromLTRB(16, 8, 16, 110),
    children: [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const IconBadge(Icons.shield_outlined),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Local network sharing',
                      style: Theme.of(context).textTheme.titleMedium
                          ?.copyWith(fontWeight: FontWeight.w700),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Paired computers use an encrypted connection. Individual file links use local HTTP.',
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                        height: 1.4,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
      Card(
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: api.systemSettings,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 16, 12, 16),
            child: Row(
              children: [
                const IconBadge(Icons.tune),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Android permissions',
                        style: Theme.of(context).textTheme.titleMedium
                            ?.copyWith(fontWeight: FontWeight.w700),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Manage camera access and download notifications.',
                        style: TextStyle(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
                const Icon(Icons.chevron_right),
              ],
            ),
          ),
        ),
      ),
    ],
  );
}

class _InfoChip extends StatelessWidget {
  const _InfoChip(this.icon, this.label);
  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(99),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 14, color: scheme.onSurfaceVariant),
          const SizedBox(width: 6),
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w700,
              color: scheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}

Tone statusTone(String raw) => switch (raw) {
  'online' || 'available' => Tone.good,
  'connecting' || 'reconnecting' => Tone.busy,
  'paused' || 'pairing' => Tone.warn,
  'offline' || 'revoked' => Tone.bad,
  _ => Tone.neutral,
};

String statusLabel(String raw) => switch (raw) {
  'online' => 'Reachable',
  'offline' => 'Offline',
  'connecting' => 'Connecting',
  'reconnecting' => 'Reconnecting',
  'pairing' => 'Awaiting approval',
  'revoked' => 'Access revoked',
  'available' => 'Available',
  'paused' => 'Sharing paused',
  _ => 'Unavailable',
};

/// Live download progress shown on the file page itself.
class _DownloadProgress extends StatelessWidget {
  const _DownloadProgress(this.item);
  final Download item;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final (title, tone) = switch (item.status) {
      'queued' => ('Waiting to start…', Tone.busy),
      'downloading' => ('Downloading', Tone.busy),
      'verifying' => ('Verifying file', Tone.busy),
      'publishing' => ('Saving file', Tone.busy),
      'completed' => ('Downloaded', Tone.good),
      'paused' => ('Paused', Tone.warn),
      'interrupted' => ('Interrupted', Tone.warn),
      'cancelled' => ('Cancelled', Tone.warn),
      _ => ('Download failed', Tone.bad),
    };
    final percent = (item.fraction * 100).round();
    final detail = switch (item.status) {
      'downloading' =>
        '${fileSize(item.bytes)} of ${fileSize(item.size)}${item.speed > 0 ? ' · ${fileSize(item.speed)}/s' : ''}',
      'completed' => 'Saved in Downloads / FileHop',
      'failed' => item.error ?? 'Open Downloads to retry.',
      _ => fileSize(item.size),
    };
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                IconBadge(
                  item.completed
                      ? Icons.check_circle_outline
                      : Icons.downloading_outlined,
                  size: 40,
                  color: toneColor(context, tone),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Text(
                    title,
                    style: theme.textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w700,
                      fontSize: 15,
                    ),
                  ),
                ),
                StatusPill(item.completed ? 'Done' : '$percent%', tone),
              ],
            ),
            if (item.active || item.status == 'paused') ...[
              const SizedBox(height: 14),
              TweenAnimationBuilder<double>(
                tween: Tween(end: item.status == 'queued' ? 0 : item.fraction),
                duration: const Duration(milliseconds: 600),
                curve: Curves.easeOutCubic,
                builder: (_, value, _) => item.status == 'queued'
                    ? const LinearProgressIndicator()
                    : LinearProgressIndicator(value: value),
              ),
            ],
            const SizedBox(height: 10),
            Text(
              detail,
              style: theme.textTheme.bodySmall?.copyWith(
                color: item.status == 'failed'
                    ? scheme.error
                    : scheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
