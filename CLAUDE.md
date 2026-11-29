# CLAUDE.md

@AGENTS.md

## Working notes for Claude Code

- "The app" can mean either the Electron desktop app (`src/renderer`) or the Flutter Android companion (`android_companion/`). If a request is ambiguous, ask which one before editing — Flutter hot reload tells you quickly which one the user is looking at.
- Flutter changes to the theme, plugins or Kotlin need a full restart/rebuild, not hot reload.
- After Android changes run `flutter analyze` and `flutter test test` in `android_companion/`; run `flutter build apk --debug` when Kotlin or plugins change.
- After desktop changes run `npm test` and `npm run build`.
- Shell on this machine is PowerShell/Git Bash on Windows. Avoid long heredocs containing nested quotes in Bash; write helper scripts to files instead.
- Do not merge `apps-ui-redesign` into `main` without being asked, and do not flip `demoMode` in `lib/demo.dart` in a release commit.
- Mixed line endings: the repo has CRLF working copies on Windows; git warnings about CRLF are expected.
