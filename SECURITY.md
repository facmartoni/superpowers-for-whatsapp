# Security policy

## Report a vulnerability

Please do not open a public issue for a security problem. Report it privately
through GitHub:
[Security > Report a vulnerability](https://github.com/facmartoni/superpowers-for-whatsapp/security/advisories/new).

Include the steps to reproduce it and the impact. You should get a reply
within 7 days.

## Scope

Reports about these areas are most useful:

- **Prompt injection.** A chat message that makes the model, or the native
  host, do more than write summary text.
- **Native host.** Any way for a web page, another extension or a message to
  run commands through `native-host/host.py`.
- **HTML injection.** Chat text or model output that runs script or adds
  markup in the WhatsApp tab.
- **Data leaks.** Chat data or the Gemini key sent anywhere other than the
  provider the user chose.

## Design

- The native host accepts messages only from this extension's ID (Chrome) or
  add-on ID (Firefox), as set in its manifest.
- It runs `claude -p` with no MCP servers, no user settings and no tools
  except WebSearch, in an empty temporary folder. WebSearch is on only for
  questions, and only while the "search the web" option is on. WebFetch is
  never on, so an injected message cannot make the model open its URL. It checks the model name against a strict pattern.
- To copy a zip, the native host writes only to its own cache folder. It
  accepts a plain `.zip` file name, with no path. Names of files inside the
  zip come from chat messages, so the extension strips path parts from them.
- The extension escapes chat text and model output before it renders them.
  Links open with `rel="noopener noreferrer"`.
