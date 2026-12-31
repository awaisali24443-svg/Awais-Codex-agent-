# Browser GitHub push route (owner order 2026-12-30)

Why: connector pushes trigger a system Allow card every time. Pushing
through the signed-in GitHub web UI in the browser avoids those cards.

## Route (per push, parent agent runs the browser task)
1. Stage exact changed files under `~/workspace/beast-factory-push-src/beast-factory/`
   (repo paths carry the `beast-factory/` prefix; repo
   `awaisali24443-svg/Awais-Codex-agent-`, branch `beast-factory`).
2. Run full test suite locally first; never push red.
3. Browser (already signed in as @awaisali24443-svg) opens
   `https://github.com/awaisali24443-svg/Awais-Codex-agent-/upload/beast-factory/beast-factory`
   — wait, upload URL shape: `/upload/<branch>/<path>`. For nested
   folders use the folder's "Add file → Upload files" so paths land right.
4. Upload the staged files (drag-drop/file picker), commit message =
   the prepared message, "Commit directly to the beast-factory branch".
5. Verify: branch head commit on GitHub + Railway deploy (live host;
   Vercel only if that optional target is in use) + healthz +
   changed-file marker live. Report commit + live link.

## Honest limits (checked against how GitHub web upload behaves)
- Web upload works file-by-file/folder; large batches (20+ files across
  many folders) are slow and error-prone in the UI — split by folder.
- Binary files upload fine in browser (better than connector, which
  rejects binary), but very large files (>25MB web limit) do not.
- No atomic multi-file commit guarantee across separate uploads; each
  upload is its own commit and the host (Railway live) may deploy an intermediate state.
  Order uploads so intermediate states still run (additive files first,
  wiring last), or accept brief intermediate deploy.
- Deletions/renames cannot be done by upload; use web editor per file
  or fall back to connector (Allow card) for those.
- The browser session must stay signed in; if GitHub asks for a sudo
  code it goes to awaisali24443@gmail.com, which only Awais can supply.
- This avoids Muse's Allow cards; it does not remove Awais's push
  permission rule — complete locally, ask, then push.
