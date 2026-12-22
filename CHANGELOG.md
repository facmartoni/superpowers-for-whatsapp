# Changelog

## Unreleased

## 0.7.0 - 2026-12-22

- The copy button has a slider for how many messages to copy, from 1 to 50.
  The default is now 5 instead of 15.

## 0.6.0 - 2026-12-22

- New button: **Copy last 15 as LLM context**. It copies the last 15
  messages of the open chat, with photos, videos, voice notes and files, to
  paste into an LLM. With media you get a zip (transcript plus files),
  without media plain text.
- Copying the zip itself needs the native host. Without it, the zip is
  downloaded and the transcript is copied as text.

## 0.5.5 - 2026-12-11

- A click outside the summary panel closes it.
- Closing the summary panel or the question box while the model is still
  writing now stops the request. Before, a closed summary panel could open
  again when the summary arrived.

## 0.5.4 - 2026-12-11

- A click outside the message question box now always closes it, also after
  a question or while an answer is on its way.
- A click outside the options menu closes it.

## 0.5.3 - 2026-12-11

- The "go to message" buttons use a short arrow icon instead of the ↗
  character, and sit centered on the text line.

## 0.5.2 - 2026-12-11

- Fixed the message question box going off screen while an answer grows.
  It now resizes and moves back inside the chat as its content changes,
  and keeps the side of the message it opened on.
- Boxes fade in, new answers fade in, and the question box grows and moves
  smoothly. Motion is off when the system asks for reduced motion.
- Fixed Markdown links like `[title](https://…)` showing as raw text.

## 0.5.1 - 2026-12-11

- Buttons use a darker green with white text, for better contrast.

## 0.5.0 - 2026-12-11

- New look that matches WhatsApp Web: green accent, flat buttons and panels,
  WhatsApp's own colors and font. It follows WhatsApp's dark or light theme.
- The logo is now green.
- The button beside a message is now a small bolt icon, like WhatsApp's own
  message actions. Send buttons use a send icon.

## 0.4.0 - 2026-12-10

- Questions can now search the web, so answers about products, news and new
  terms are current. On by default; turn it off in the options. Summaries
  never search. Works with both Claude and Gemini.
- While the model searches, the answer shows "Searching the web…".
- Fixed follow-up questions under a summary failing since 0.3.0.

## 0.3.0 - 2026-12-09

- Summaries and answers now stream in as the model writes.
- Fixed the question box growing taller after each message.
- Fixed "Summarize last N" and "since a date" reading only the messages on
  screen. They now read the chat one screen at a time, and ask the phone for
  older messages when WhatsApp Web runs out.
- Copy and Close are now centered icon buttons. Copy shows a check when done.
- Added "Ask about this message": a logo button beside the message under the
  mouse opens a small question box next to it, with the messages around it
  as context. The box follows the message as the chat scrolls.
- Added "Summarize the last N messages" with a number you choose, in the options menu.
- The options menu button is now a ⌄ arrow instead of 📅.

## 0.2.0 - 2026-12-09

- Named the extension "Superpowers for WhatsApp" and added a logo.
- Added follow-up questions under each summary.
- Added ↗ buttons that jump to the source message.
- Showed WhatsApp names or group labels for people not in your contacts.
- Added "summarize since a date".

## 0.1.0 - 2026-12-08

- First version: summarize the unread messages of a WhatsApp Web chat with
  local Claude Code or Gemini.
