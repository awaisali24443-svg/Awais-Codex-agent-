# Browser GitHub push route (owner order 2026-12-30)

Why: connector pushes trigger a system Allow card every time. Pushing
through the signed-in GitHub web UI in the browser avoids those cards.
That convenience trades away atomicity and diff review, so the
safeguards below are mandatory, not optional. Prefer a PR + CI whenever
the change is large, touches many folders, or deletes/renames files.

## Route (per push, parent agent runs the browser task)
1. Stage the exact changed files in a clean staging folder outside the
   repo, mirroring repo paths (repo paths carry the `beast-factory/`
   prefix; repo `awaisali24443-svg/Awais-Codex-agent-`, branch
   `beast-factory`). Stage nothing else — no `.env*`, no `data/store*`,
   no logs or screenshots.
2. Run the full test suite locally first; never push red.
3. Record a hash manifest of the staged files (path + sha256) before
   uploading, so what was tested can be verified against what landed.
4. Browser (already signed in as @awaisali24443-svg) opens the target
   folder on GitHub and uses "Add file → Upload files" so nested paths
   land correctly (upload URL shape: `/upload/<branch>/<path>`).
5. Upload the staged files (drag-drop/file picker), commit message =
   the prepared message, "Commit directly to the beast-factory branch".
6. Verify: branch head commit on GitHub contains exactly the manifest
   files (spot-check hashes/content), then Railway deploy (live host;
   Vercel only if that optional target is in use) + `/healthz` +
   changed-file marker live. Report commit + live link. If the landed
   files differ from the manifest, stop and report — do not stack
   another upload on top of an unverified state.

## Honest limits (checked against how GitHub web upload behaves)
- Web upload works file-by-file/folder; large batches (20+ files across
  many folders) are slow and error-prone in the UI — split by folder,
  or use a PR instead.
- Binary files upload fine in browser (better than connector, which
  rejects binary), but very large files (>25MB web limit) do not.
- No atomic multi-file commit guarantee across separate uploads; each
  upload is its own commit and the host (Railway live) may deploy an
  intermediate state. Order uploads so intermediate states still run
  (additive files first, wiring last), or accept a brief intermediate
  deploy — never upload a half-renamed module set.
- Deletions/renames cannot be done by upload; use the web editor per
  file or fall back to the connector (Allow card) for those.
- The browser session must stay signed in; if GitHub asks for a sudo
  code it goes to the owner's email, which only the owner can supply.
- This avoids Muse's Allow cards; it does not remove the owner's push
  permission rule — complete locally, ask, then push.
