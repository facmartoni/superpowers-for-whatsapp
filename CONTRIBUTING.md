# Contributing

Thanks for helping. Bug reports, fixes and new features are welcome.

## Report a bug

WhatsApp Web changes its markup often, and most bugs come from that. In the
issue, include:

- Browser and version.
- WhatsApp Web language.
- What you clicked, what you expected, and what happened.
- Errors from the console of the WhatsApp tab, and from the extension's
  service worker (`chrome://extensions` > **Inspect views**).

Never paste real chat messages, names or phone numbers into an issue. Replace
them with made-up text.

## Make a change

1. Fork the repository and create a branch.
2. Load `extension/` unpacked, as the README describes. There is no build step.
3. Make the change. Reload the extension and the WhatsApp tab to test it.
4. Test in Chrome. Test in Firefox too if you change the manifest, the
   background worker or browser APIs.
5. Open a pull request. Say what changed, why, and how you tested it.

## Guidelines

- Keep the extension dependency-free: plain JavaScript, HTML and CSS.
- Use `globalThis.browser ?? globalThis.chrome` for extension APIs, so the
  same code runs in both browsers.
- Treat chat text as untrusted. Never insert it into the page as HTML without
  escaping it. Never give the model tools beyond WebSearch: a tool that
  can open a URL or touch the computer lets a chat message act through it.
- Ask for no new permissions unless a feature needs them. Explain any new
  permission in the pull request.
- New features that change the UI go behind a button or setting. Do not
  change how WhatsApp itself behaves.

## Releases

Each release has a version in `extension/manifest.json` and a matching
section in `CHANGELOG.md`. New features bump the minor version (0.3.0 to
0.4.0); fixes alone bump the patch version (0.3.0 to 0.3.1).

To release, move the "Unreleased" notes under a new version heading, set the
same version in `manifest.json`, commit, then push a tag such as `v0.4.0`.
The release workflow checks that the tag and manifest agree, then publishes a
GitHub release with the changelog notes and a zip of the extension.

## Code of conduct

Be respectful and constructive. Maintainers may close issues or pull requests
that are not.
