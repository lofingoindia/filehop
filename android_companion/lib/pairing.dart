import 'dart:async';

import 'package:flutter/material.dart';

import 'protocol.dart';

class PairCodeScreen extends StatefulWidget {
  const PairCodeScreen({super.key, required this.api});

  final FileHop api;

  @override
  State<PairCodeScreen> createState() => _PairCodeScreenState();
}

class _PairCodeScreenState extends State<PairCodeScreen> {
  final code = TextEditingController();
  final address = TextEditingController();
  List<NearbyComputer> nearby = [];
  NearbyComputer? selected;
  bool scanning = true;
  bool verifying = false;
  String? error;

  @override
  void initState() {
    super.initState();
    unawaited(discover());
  }

  @override
  void dispose() {
    code.dispose();
    address.dispose();
    super.dispose();
  }

  Future<void> discover() async {
    setState(() => scanning = true);
    try {
      final found = await widget.api.nearbyComputers();
      if (!mounted) return;
      setState(() {
        nearby = found;
        selected = null;
      });
    } catch (_) {
      // Manual address entry remains available when local discovery is unavailable.
    } finally {
      if (mounted) setState(() => scanning = false);
    }
  }

  Future<void> verify() async {
    final computer = selected;
    final endpoint = computer?.endpoint ?? address.text.trim();
    final host = RegExp(r'^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$')
        .firstMatch(endpoint);
    if (host == null) {
      setState(
        () => error = 'Enter the address and port shown on the computer.',
      );
      return;
    }
    setState(() {
      verifying = true;
      error = null;
    });
    try {
      final verified = await widget.api.beginPairingCode(
        code.text,
        host.group(1)!,
        int.parse(host.group(2)!),
        id: computer?.id,
      );
      if (mounted) {
        Navigator.of(context).pop(verified);
      } else {
        await widget.api.cancelPairing(verified.id);
      }
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      if (mounted) setState(() => verifying = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Enter pairing code')),
    body: ListView(
      padding: const EdgeInsets.all(16),
      children: [
        if (scanning) const LinearProgressIndicator(),
        if (nearby.isNotEmpty)
          DropdownButton<NearbyComputer>(
            isExpanded: true,
            value: selected,
            hint: const Text('Nearby computer'),
            onChanged: verifying
                ? null
                : (value) => setState(() => selected = value),
            items: [
              const DropdownMenuItem(child: Text('Enter address manually')),
              for (final computer in nearby)
                DropdownMenuItem(
                  value: computer,
                  child: Text('${computer.name} · ${computer.endpoint}'),
                ),
            ],
          ),
        if (selected == null)
          TextField(
            controller: address,
            enabled: !verifying,
            decoration: const InputDecoration(
              labelText: 'Computer address',
              hintText: '192.168.1.10:8766',
            ),
            autocorrect: false,
            keyboardType: TextInputType.url,
          ),
        TextField(
          controller: code,
          enabled: !verifying,
          decoration: const InputDecoration(
            labelText: 'Pairing code',
            hintText: 'ABCD-EFG',
          ),
          textCapitalization: TextCapitalization.characters,
          autocorrect: false,
          enableSuggestions: false,
          maxLength: 16,
          onSubmitted: (_) {
            if (!verifying) unawaited(verify());
          },
        ),
        if (error case final message?)
          Text(
            message,
            style: TextStyle(color: Theme.of(context).colorScheme.error),
          ),
        const SizedBox(height: 12),
        FilledButton(
          onPressed: verifying ? null : verify,
          child: Text(verifying ? 'Verifying computer…' : 'Verify computer'),
        ),
        TextButton(
          onPressed: scanning || verifying ? null : discover,
          child: const Text('Refresh nearby computers'),
        ),
      ],
    ),
  );
}

class PairingProgress extends StatefulWidget {
  const PairingProgress({
    super.key,
    required this.api,
    required this.id,
    required this.name,
  });

  final FileHop api;
  final String id, name;

  @override
  State<PairingProgress> createState() => _PairingProgressState();
}

class _PairingProgressState extends State<PairingProgress> {
  String? error;
  bool stopped = false;
  bool checking = false;

  @override
  void initState() {
    super.initState();
    unawaited(waitForApproval());
  }

  Future<void> waitForApproval() async {
    final timer = Stopwatch()..start();
    try {
      while (mounted &&
          !stopped &&
          timer.elapsed < const Duration(minutes: 2)) {
        setState(() => checking = true);
        final paired = await widget.api.finishPairing(widget.id);
        if (mounted) setState(() => checking = false);
        if (!mounted || stopped) return;
        if (paired != null) {
          Navigator.of(context).pop(paired);
          return;
        }
        await Future<void>.delayed(const Duration(milliseconds: 1500));
      }
      if (mounted && !stopped) {
        setState(
          () => error =
              'The invitation has expired. Generate a new code to try again.',
        );
      }
    } catch (err) {
      if (mounted && !stopped) {
        setState(() {
          checking = false;
          error = failure(err);
        });
      }
    }
  }

  Future<void> cancel() async {
    setState(() => stopped = true);
    try {
      await widget.api.cancelPairing(widget.id);
      if (mounted) Navigator.of(context).pop();
    } catch (err) {
      if (mounted) {
        setState(() {
          stopped = false;
          error = failure(err);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: error != null,
    child: AlertDialog(
      title: Text('Pair with ${widget.name}'),
      content: Text(
        error ??
            (stopped
                ? 'Cancelling pairing…'
                : 'Approve this phone in FileHop on the computer.'),
      ),
      actions: [
        if (error != null)
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('Close'),
          ),
        TextButton(
          onPressed: stopped || checking ? null : cancel,
          child: const Text('Cancel pairing'),
        ),
      ],
    ),
  );
}
